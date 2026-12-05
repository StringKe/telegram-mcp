import type { TelegramClient } from '@mtcute/bun';

import { floodOf, isSessionGone } from './errors.ts';
import { hasUnread, toMessage, type MessageView } from './format.ts';
import type { InboxStore } from './inbox.ts';
import { describe, log } from './log.ts';

export const TICK_MS = 30_000;

const PAGE_SIZE = 100;
const MAX_FLOOD_WAIT_SECONDS = 60;
const MAX_RETRY_MS = 3_600_000;

/** 补收里每个 RPC 的超时：断网时请求只会排队，不设超时一轮补收能挂几十分钟。 */
export const CATCHUP_RPC_TIMEOUT_MS = 60_000;

export type Limits = Readonly<{ messagesPerRun: number; pauseMs: number }>;

const DEFAULT_LIMITS: Limits = { messagesPerRun: 5000, pauseMs: 300 };

/** 补收看到的一个会话：idle 是已归档且没有未读（没有进度记录时直接记基线，有记录仍按普通会话补收）；after 按从旧到新取某 id 之后的消息；lastIdBefore 取某时刻之前最后一条的 id，没有为 0。 */
export type DialogHead = Readonly<{
    chatId: string;
    lastId: number;
    idle: boolean;
    after: (id: number, limit: number) => Promise<readonly MessageView[]>;
    lastIdBefore: (at: string) => Promise<number>;
}>;

export type CatchupStats = Readonly<{
    started_at: string;
    duration_ms: number;
    dialogs_checked: number;
    chats_caught_up: number;
    messages_added: number;
    failed_chats: readonly Readonly<{ chat_id: string; error: string }>[];
    pending_chats: number;
    error: string | null;
    retry_at: string | null;
}>;

export type SyncResult = Readonly<{ status: 'running'; started_at: string } | ({ status: 'finished' } & CatchupStats)>;

/** 定时器本该隔 expectedMs 跳一次，实际隔了远不止（多出一个周期以上）就是进程被挂起过，系统刚从休眠里醒来。 */
export const wokeUp = (expectedMs: number, elapsedMs: number): boolean => elapsedMs - expectedMs > Math.max(expectedMs, 30_000);

const floodSeconds = (error: unknown): number | null => floodOf(error)?.seconds ?? null;

export async function* dialogHeads(client: TelegramClient): AsyncGenerator<DialogHead> {
    const tg = client.withParams({ timeout: CATCHUP_RPC_TIMEOUT_MS });

    for await (const dialog of tg.iterDialogs({ archived: 'keep' })) {
        yield {
            chatId: String(dialog.peer.id),
            lastId: dialog.lastMessage?.id ?? 0,
            idle: dialog.isArchived && !hasUnread(dialog),
            after: async (id, limit) => (await tg.getHistory(dialog.peer, { reverse: true, offset: { id: id + 1, date: 0 }, minId: id, limit })).map(toMessage),
            lastIdBefore: async (at) => (await tg.getHistory(dialog.peer, { offset: { id: 0, date: Math.floor(Date.parse(at) / 1000) }, limit: 1 }))[0]?.id ?? 0,
        };
    }
}

/**
 * 把断线、休眠或停机期间漏掉的新消息从历史里补进 inbox。
 * 实时消息只在补收确认过这个会话之后才推进 chat_progress：否则实时先把进度推到最新，中间缺的那段就再也补不回来。
 * 水位是最近一次确认全部会话都已入库的时刻，没有进度记录的新会话从水位之前的最后一条往后补；没有水位就是第一次运行，只记基线。
 */
export class Catchup {
    readonly #inbox: InboxStore;
    readonly #limits: Limits;
    #running: Promise<CatchupStats> | null = null;
    #runningSince: string | null = null;
    #steady = false;
    #disruptions = 0;
    #pending = new Set<string>();
    #unsettled = new Set<string>();
    #retryAt: number | null = null;
    #failures = 0;
    #stopped = false;

    constructor(inbox: InboxStore, limits: Limits = DEFAULT_LIMITS) {
        this.#inbox = inbox;
        this.#limits = limits;
    }

    get steady(): boolean {
        return this.#steady;
    }

    get runningSince(): string | null {
        return this.#runningSince;
    }

    due(now: number): boolean {
        return this.#running === null && !this.#stopped && this.#retryAt !== null && now >= this.#retryAt;
    }

    disrupted(): void {
        this.#steady = false;
        this.#disruptions++;
    }

    stop(): void {
        this.#stopped = true;
        // 停掉之后不能再推进水位：会话失效期间的消息要留给重新登录后的补收。
        this.#steady = false;
    }

    live(chatId: string, messageId: number): void {
        if (this.#steady && !this.#pending.has(chatId)) {
            this.#inbox.advance(chatId, messageId);
        } else {
            this.#unsettled.add(chatId);
        }
    }

    heartbeat(at: string): void {
        if (this.#steady) {
            this.#inbox.setWatermark(at);
        }
    }

    /** 同一时刻只跑一轮，期间的请求共用这一轮；这一轮里又断过线，结束后自动再跑一轮。 */
    run(source: () => AsyncIterable<DialogHead>): Promise<CatchupStats> {
        if (this.#running !== null) {
            return this.#running;
        }

        const disruptions = this.#disruptions;
        const running = this.#once(source(), disruptions).finally(() => {
            this.#running = null;
            this.#runningSince = null;

            if (!this.#stopped && disruptions !== this.#disruptions) {
                this.run(source).catch((error: unknown) => log('error', '补收失败', { detail: describe(error) }));
            }
        });

        this.#running = running;
        this.#runningSince = new Date().toISOString();

        return running;
    }

    async #once(heads: AsyncIterable<DialogHead>, disruptions: number): Promise<CatchupStats> {
        const started = new Date();
        const watermark = this.#inbox.watermark();
        const visited = new Set<string>();
        const pending = new Set<string>();
        const failed: { chat_id: string; error: string }[] = [];
        let checked = 0;
        let caughtUp = 0;
        let fetched = 0;
        let added = 0;
        let error: string | null = null;
        let waitMs = 0;

        try {
            for await (const head of heads) {
                if (this.#stopped) {
                    break;
                }

                checked++;
                visited.add(head.chatId);

                // 已归档且已读的会话只有在没有进度记录时才直接记基线；有记录的照常补收，
                // 别的设备上期间发的、读过的消息才不会被跳过去。
                if (head.idle && this.#inbox.progress(head.chatId) === null) {
                    this.#inbox.advance(head.chatId, head.lastId);
                    continue;
                }

                try {
                    const recorded = await this.#recorded(head, watermark);

                    if (recorded === null || head.lastId <= recorded) {
                        continue;
                    }

                    if (fetched >= this.#limits.messagesPerRun) {
                        pending.add(head.chatId);
                        continue;
                    }

                    const result = await this.#fill(head, recorded, this.#limits.messagesPerRun - fetched);

                    fetched += result.fetched;
                    added += result.added;
                    caughtUp += result.added > 0 ? 1 : 0;

                    if (result.truncated) {
                        pending.add(head.chatId);
                    }
                } catch (failure) {
                    if (isSessionGone(failure)) {
                        throw failure;
                    }

                    pending.add(head.chatId);

                    const seconds = floodSeconds(failure);

                    if (seconds !== null) {
                        error = describe(failure);
                        waitMs = seconds * 1000;
                        break;
                    }

                    failed.push({ chat_id: head.chatId, error: describe(failure) });
                    log('warning', '补收一个会话失败，稍后重试', { chat_id: head.chatId, detail: describe(failure) });
                }
            }
        } catch (failure) {
            if (isSessionGone(failure)) {
                throw failure;
            }

            error = describe(failure);
            waitMs = (floodSeconds(failure) ?? 0) * 1000;
        }

        const carried = [...this.#pending, ...this.#unsettled].filter((chatId) => !visited.has(chatId));

        this.#pending = new Set([...pending, ...carried]);
        this.#unsettled.clear();

        if (error === null && !this.#stopped && disruptions === this.#disruptions) {
            this.#steady = true;
            this.#inbox.setWatermark(started.toISOString());
        }

        this.#schedule(error !== null || failed.length > 0, waitMs);

        const stats = {
            started_at: started.toISOString(),
            duration_ms: Date.now() - started.getTime(),
            dialogs_checked: checked,
            chats_caught_up: caughtUp,
            messages_added: added,
            failed_chats: failed,
            pending_chats: this.#pending.size,
            error,
            retry_at: this.#retryAt === null ? null : new Date(this.#retryAt).toISOString(),
        };

        log(error === null ? 'info' : 'warning', error === null ? '补收完成' : '补收中断，稍后重试', stats);

        return stats;
    }

    /** 失败按次数退避；只是到了上限的，下一跳接着补。 */
    #schedule(failedAny: boolean, waitMs: number): void {
        const now = Date.now();

        if (failedAny) {
            this.#failures++;
            this.#retryAt = now + Math.max(waitMs, Math.min(TICK_MS * 2 ** (this.#failures - 1), MAX_RETRY_MS));

            return;
        }

        this.#failures = 0;
        this.#retryAt = this.#pending.size > 0 ? now : null;
    }

    async #recorded(head: DialogHead, watermark: string | null): Promise<number | null> {
        const recorded = this.#inbox.progress(head.chatId);

        if (recorded !== null) {
            return recorded;
        }

        if (watermark === null) {
            this.#inbox.advance(head.chatId, head.lastId);

            return null;
        }

        const before = await this.#patient(() => head.lastIdBefore(watermark));

        this.#inbox.advance(head.chatId, before);

        return before;
    }

    /** 从记录值之后按从旧到新翻页，每存一条就推进进度，被预算截断时下一轮从断点接着补。 */
    async #fill(head: DialogHead, recorded: number, budget: number): Promise<{ fetched: number; added: number; truncated: boolean }> {
        let after = recorded;
        let fetched = 0;
        let added = 0;

        while (fetched < budget && !this.#stopped) {
            const limit = Math.min(PAGE_SIZE, budget - fetched);
            const page = await this.#patient(() => head.after(after, limit));

            for (const message of page) {
                added += this.#inbox.recordMessage('new', message, 'catchup') ? 1 : 0;
                this.#inbox.advance(head.chatId, Number(message.id));
            }

            fetched += page.length;

            const tail = page.at(-1);

            if (tail === undefined || page.length < limit) {
                return { fetched, added, truncated: false };
            }

            after = Number(tail.id);
            await Bun.sleep(this.#limits.pauseMs);
        }

        return { fetched, added, truncated: true };
    }

    /** 短的限流原地等完再取；长的抛出去结束这一轮，按秒数排到下一轮，不让 sync_now 与停机跟着挂住。 */
    async #patient<A>(request: () => Promise<A>): Promise<A> {
        for (;;) {
            try {
                return await request();
            } catch (error) {
                const seconds = floodSeconds(error);

                if (seconds === null || seconds > MAX_FLOOD_WAIT_SECONDS || this.#stopped) {
                    throw error;
                }

                log('warning', '补收遇到 Telegram 限流，等待后继续', { seconds });
                await Bun.sleep(seconds * 1000);
            }
        }
    }
}
