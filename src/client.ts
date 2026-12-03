import { existsSync, mkdirSync } from 'node:fs';
import { SqliteStorage, TelegramClient } from '@mtcute/bun';
import { Context, Effect, Layer } from 'effect';

import { Catchup, dialogHeads, TICK_MS, wokeUp, type SyncResult } from './catchup.ts';
import { Settings, type Credentials, type Paths } from './config.ts';
import { classify, isSessionGone, NotLoggedIn, TelegramUnreachable, type Intent, type ToolError } from './errors.ts';
import { toMessage, type MessageView } from './format.ts';
import { Inbox, type InboxStore } from './inbox.ts';
import { describe, log } from './log.ts';
import { ServicePlatform } from './platform.ts';
import { Topics } from './topics.ts';

const DAY_MS = 86_400_000;
const RECONNECT_SETTLE_MS = 5000;

export type Account = Readonly<{ id: string; name: string; username: string | null }>;

type State = Readonly<{ kind: 'logged_out' } | { kind: 'connecting' } | { kind: 'ready'; account: Account } | { kind: 'failed'; detail: string }>;

export type Health = Readonly<{ ok: true; logged_in: boolean; state: State['kind']; account: Account | null; detail: string | null }>;

export function createClient(paths: Paths, creds: Credentials): TelegramClient {
    mkdirSync(paths.stateDir, { recursive: true });

    return new TelegramClient({ apiId: creds.apiId, apiHash: creds.apiHash, storage: new SqliteStorage(paths.session), platform: new ServicePlatform() });
}

/** 存储里的 self 只在登录成功时写入、注销时清空。prepare 只读本地库，不连网。 */
export async function hasSelf(client: TelegramClient): Promise<boolean> {
    await client.prepare();

    return (await client.storage.self.fetch()) !== null;
}

/** 持有唯一一份 Telegram 会话。未登录时不打开会话文件，登录命令才能独占它。 */
export class Session {
    readonly topics = new Topics();
    readonly #paths: Paths;
    readonly #inbox: InboxStore;
    readonly #retentionDays: number;
    readonly #catchup: Catchup;
    #client: TelegramClient | null = null;
    #closed = false;
    #state: State = { kind: 'logged_out' };
    #ticker: ReturnType<typeof setInterval> | null = null;
    #settle: ReturnType<typeof setTimeout> | null = null;
    #lastTick = 0;
    #lastPrune = 0;

    constructor(paths: Paths, inbox: InboxStore, retentionDays: number) {
        this.#paths = paths;
        this.#inbox = inbox;
        this.#retentionDays = retentionDays;
        this.#catchup = new Catchup(inbox);
    }

    health(): Health {
        const state = this.#state;

        return {
            ok: true,
            logged_in: state.kind === 'ready',
            state: state.kind,
            account: state.kind === 'ready' ? state.account : null,
            detail: state.kind === 'failed' ? state.detail : null,
        };
    }

    /** 改了自己的资料后刷新 /health 里的账号名与用户名。 */
    refreshAccount(me: Readonly<{ id: number; displayName: string; username: string | null }>): void {
        if (this.#state.kind === 'ready') {
            this.#state = { kind: 'ready', account: { id: String(me.id), name: me.displayName, username: me.username } };
        }
    }

    /** 已连上且补收追平：inbox 里没有还在路上的旧消息。 */
    get steady(): boolean {
        return this.#state.kind === 'ready' && this.#catchup.steady;
    }

    async start(load: () => Promise<Credentials>): Promise<void> {
        this.#lastTick = Date.now();
        this.#prune();
        this.#ticker = setInterval(() => this.#tick(), TICK_MS);

        if (!existsSync(this.#paths.session)) {
            log('info', '还没有登录过，等待 bun run login');

            return;
        }

        this.#state = { kind: 'connecting' };

        try {
            const creds = await load();

            if (this.#closed) {
                return;
            }

            const client = createClient(this.#paths, creds);
            const loggedIn = await hasSelf(client);

            if (this.#closed || !loggedIn) {
                await client.destroy();

                if (!loggedIn) {
                    this.#state = { kind: 'logged_out' };
                    log('info', '会话文件里没有已登录的账号，等待 bun run login');
                }

                return;
            }

            this.#client = client;
            this.#listen(client);
            await this.#connect(client);
        } catch (error) {
            await this.#fail(error);
        }
    }

    /** daemon 常驻，开机时网络未就绪是常态：连不上就退避重试，会话失效才停。 */
    async #connect(client: TelegramClient): Promise<void> {
        for (let attempt = 0; !this.#closed && this.#client === client; attempt++) {
            try {
                await client.connect();

                const me = await client.getMe();

                await client.startUpdatesLoop();
                this.#state = { kind: 'ready', account: { id: String(me.id), name: me.displayName, username: me.username } };
                log('info', '已连上 Telegram', { account: this.#state.account });
                this.#sync('启动');

                return;
            } catch (error) {
                if (isSessionGone(error)) {
                    throw error;
                }

                const delay = Math.min(1000 * 2 ** attempt, 60_000);

                this.#state = { kind: 'failed', detail: describe(error) };
                log('warning', '连接 Telegram 失败，稍后重试', { detail: describe(error), retry_in_ms: delay });
                await Bun.sleep(delay);
            }
        }
    }

    /** 补齐 inbox 里消息的话题名；没连上时只能用缓存里已有的。 */
    async fillTopics(messages: readonly MessageView[]): Promise<void> {
        if (this.#client !== null && this.#state.kind === 'ready') {
            await this.topics.fill(this.#client, messages);
        }
    }

    call<A>(intent: Intent, run: (tg: TelegramClient) => Promise<A>): Effect.Effect<A, ToolError> {
        return Effect.suspend((): Effect.Effect<A, ToolError> => {
            const client = this.#client;

            switch (this.#state.kind) {
                case 'logged_out':
                    return Effect.fail(new NotLoggedIn());
                case 'connecting':
                    return Effect.fail(new TelegramUnreachable({ detail: '正在连接 Telegram，稍后再试' }));
                case 'failed':
                    return Effect.fail(new TelegramUnreachable({ detail: this.#state.detail }));
                case 'ready':
                    return client === null
                        ? Effect.fail(new NotLoggedIn())
                        : Effect.tryPromise({
                              try: () => run(client),
                              catch: (error) => {
                                  if (isSessionGone(error)) {
                                      void this.#fail(error);
                                  }

                                  return classify(error, intent);
                              },
                          });
            }
        });
    }

    /** 已有一轮在跑就直接回「正在补收」，不跟着它等。 */
    async catchUp(tg: TelegramClient): Promise<SyncResult> {
        const since = this.#catchup.runningSince;

        if (since !== null) {
            return { status: 'running', started_at: since };
        }

        return { status: 'finished', ...(await this.#catchup.run(() => dialogHeads(tg))) };
    }

    /** 停机后不能再复活：start 可能还卡在 await 上，醒来时看到 #closed 就放弃。 */
    async close(): Promise<void> {
        const client = this.#client;

        this.#closed = true;
        this.#client = null;
        this.#catchup.stop();
        clearInterval(this.#ticker ?? undefined);
        clearTimeout(this.#settle ?? undefined);
        await client?.destroy();
    }

    #sync(reason: string): void {
        const client = this.#client;

        if (client === null || this.#state.kind !== 'ready') {
            return;
        }

        log('info', '开始补收', { reason });
        this.#catchup.run(() => dialogHeads(client)).catch((error: unknown) => {
            log('error', '补收失败', { reason, detail: describe(error) });

            if (isSessionGone(error)) {
                void this.#fail(error);
            }
        });
    }

    #tick(): void {
        const now = Date.now();
        const elapsed = now - this.#lastTick;

        this.#lastTick = now;

        if (now - this.#lastPrune >= DAY_MS) {
            this.#prune();
        }

        if (wokeUp(TICK_MS, elapsed)) {
            log('info', '系统刚从休眠中恢复', { elapsed_ms: elapsed });
            this.#catchup.disrupted();
            this.#sync('休眠恢复');
        } else {
            this.#catchup.heartbeat(new Date(now).toISOString());

            if (this.#catchup.due(now)) {
                this.#sync('上一轮没补完，继续');
            }
        }
    }

    #prune(): void {
        this.#lastPrune = Date.now();

        try {
            const removed = this.#inbox.prune(new Date(this.#lastPrune - this.#retentionDays * DAY_MS).toISOString());

            log('info', '清理过期的 inbox 事件', { removed, retention_days: this.#retentionDays });
        } catch (error) {
            log('error', '清理 inbox 失败', { detail: describe(error) });
        }
    }

    #listen(client: TelegramClient): void {
        const guard = (what: string, record: () => void): void => {
            try {
                record();
            } catch (error) {
                log('error', '写入 inbox 失败', { event: what, detail: describe(error) });
            }
        };

        client.onNewMessage.add((message) =>
            guard('new', () => {
                const view = toMessage(message);
                const action = message.action;
                const title = action?.type === 'topic_created' || action?.type === 'topic_edited' ? action.title : undefined;

                if (view.topic_id !== null && view.topic_id !== undefined && title !== undefined) {
                    this.topics.rename(view.chat_id, view.topic_id, title);
                }

                this.#inbox.recordMessage('new', view);
                this.#catchup.live(view.chat_id, message.id);
                void this.topics.fill(client, [view]);
            }),
        );
        client.onConnectionState.add((state) => {
            clearTimeout(this.#settle ?? undefined);

            if (state !== 'connected') {
                this.#catchup.disrupted();

                return;
            }

            if (this.#state.kind === 'ready' && !this.#catchup.steady) {
                this.#settle = setTimeout(() => this.#sync('重新连上'), RECONNECT_SETTLE_MS);
            }
        });
        client.onEditMessage.add((message) => guard('edit', () => this.#inbox.recordMessage('edit', toMessage(message))));
        client.onDeleteMessage.add((update) => guard('delete', () => this.#inbox.recordDelete(update.channelId === null ? null : String(update.channelId), update.messageIds.map(String))));
        client.onError.add((error) => {
            log('warning', 'Telegram 连接出错', { detail: describe(error) });

            if (isSessionGone(error)) {
                void this.#fail(error);
            }
        });
    }

    async #fail(error: unknown): Promise<void> {
        if (isSessionGone(error)) {
            this.#state = { kind: 'logged_out' };
            log('error', '会话已失效，需要重新登录', { detail: describe(error) });
            await this.close();

            return;
        }

        this.#state = { kind: 'failed', detail: describe(error) };
        log('error', '连接 Telegram 失败', { detail: describe(error) });
    }
}

export class Telegram extends Context.Service<Telegram>()('telegram/Telegram', {
    make: Effect.gen(function* () {
        const settings = yield* Settings;
        const inbox = yield* Inbox;

        return yield* Effect.acquireRelease(
            Effect.sync(() => new Session(settings.paths, inbox, settings.retentionDays)),
            (session) => Effect.promise(() => session.close()),
        );
    }),
}) {
    static readonly layer = Layer.effect(this, this.make);
}
