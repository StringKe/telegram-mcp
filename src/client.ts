import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SqliteStorage, TelegramClient, type Message } from '@mtcute/bun';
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
/** 每个 RPC 的超时。断网或休眠时请求只会排队，不设超时调用方会一直挂着。上传下载是很多个短 RPC，所以不受总时长限制。 */
export const READ_TIMEOUT_MS = 60_000;
export const WRITE_TIMEOUT_MS = 120_000;
/** 会话在服务端被撤销时 mtcute 只静默停掉更新循环，靠定期探测发现。 */
const AUTH_CHECK_MS = 300_000;
const AUTH_CHECK_TIMEOUT_MS = 30_000;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 300_000;

/** timeoutMs：每个 RPC 的超时，缺省读 60 秒、写 120 秒；null 表示不设超时。 */
export type CallOptions = Readonly<{ timeoutMs?: number | null }>;

/** 上传、下载这类一次发很多个分片的调用用它：分片在连接队列里排队的时间也算进单个 RPC 的超时，慢网下 2 分钟会被误判超时；放宽到 10 分钟，断网时仍不会永远挂着。 */
export const TRANSFER: CallOptions = { timeoutMs: 600_000 };

export type Account = Readonly<{ id: string; name: string; username: string | null }>;

type State = Readonly<{ kind: 'logged_out' } | { kind: 'connecting' } | { kind: 'ready'; account: Account } | { kind: 'failed'; detail: string }>;

/** connected：已登录且 Telegram 连接在线。休眠或断网时 logged_in 仍为 true，connected 为 false。 */
export type Health = Readonly<{ ok: true; logged_in: boolean; connected: boolean; state: State['kind']; account: Account | null; detail: string | null }>;

export function createClient(paths: Paths, creds: Credentials): TelegramClient {
    mkdirSync(paths.stateDir, { recursive: true });

    return new TelegramClient({ apiId: creds.apiId, apiHash: creds.apiHash, storage: new SqliteStorage(paths.session), platform: new ServicePlatform() });
}

/** 存储里的 self 只在登录成功时写入、注销时清空。prepare 只读本地库，不连网。 */
export async function hasSelf(client: TelegramClient): Promise<boolean> {
    await client.prepare();

    return (await client.storage.self.fetch()) !== null;
}

/** 会话文件的指纹（主库与 WAL 的修改时间和大小）；文件不存在返回 null。登录完成或换了文件它就会变。 */
export function sessionSignature(paths: Paths): string | null {
    if (!existsSync(paths.session)) {
        return null;
    }

    return [paths.session, `${paths.session}-wal`]
        .map((file) => {
            try {
                const stat = statSync(file);

                return `${stat.mtimeMs}:${stat.size}`;
            } catch {
                return '-';
            }
        })
        .join('|');
}

const loginLockPath = (paths: Paths): string => join(paths.stateDir, 'login.lock');

const alive = (pid: number): boolean => {
    try {
        process.kill(pid, 0);

        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
};

/** bun run login 正在占用会话文件。锁里是登录进程的 pid，进程不在了就算过期。 */
export function loginInProgress(paths: Paths): boolean {
    try {
        const pid = Number(readFileSync(loginLockPath(paths), 'utf8').trim());

        return Number.isInteger(pid) && pid > 0 && alive(pid);
    } catch {
        return false;
    }
}

/** 登录进程开始前调用；返回释放函数。daemon 看到锁就不会去打开会话文件。 */
export function acquireLoginLock(paths: Paths): () => void {
    mkdirSync(paths.stateDir, { recursive: true });
    writeFileSync(loginLockPath(paths), String(process.pid));

    return () => {
        try {
            unlinkSync(loginLockPath(paths));
        } catch {
            // 锁文件已经没了
        }
    };
}

/** 把新消息记进 inbox 并推进补收进度；定时消息返回 null，什么都不记。 */
export function recordIncoming(message: Message, inbox: Pick<InboxStore, 'recordMessage'>, catchup: Pick<Catchup, 'live'>, topics: Pick<Topics, 'rename'>): MessageView | null {
    // 定时消息的 id 是另一套编号：入库会占掉同 id 的真实消息，也不能拿它推进补收进度。
    if (message.isScheduled) {
        return null;
    }

    const view = toMessage(message);
    const action = message.action;
    const title = action?.type === 'topic_created' || action?.type === 'topic_edited' ? action.title : undefined;

    if (view.topic_id !== null && view.topic_id !== undefined && title !== undefined) {
        topics.rename(view.chat_id, view.topic_id, title);
    }

    inbox.recordMessage('new', view);
    catchup.live(view.chat_id, message.id);

    return view;
}

/** 持有唯一一份 Telegram 会话。未登录时不打开会话文件，登录命令才能独占它。 */
export class Session {
    readonly topics = new Topics();
    readonly #paths: Paths;
    readonly #inbox: InboxStore;
    readonly #retentionDays: number;
    #catchup: Catchup;
    #load: (() => Promise<Credentials>) | null = null;
    #opening = false;
    /** 正在销毁旧连接的次数：销毁期间 #client 已是 null，但会话文件还没放手，#recover 不能重开。 */
    #releasing = 0;
    readonly #openClient: (paths: Paths, creds: Credentials) => TelegramClient;
    #online = false;
    /** 上一次尝试打开时的会话文件指纹：已登出的 daemon 只在它变了之后才重试。 */
    #seen: string | null = null;
    #retries = 0;
    #retryAt = 0;
    #lastAuthCheck = 0;
    #client: TelegramClient | null = null;
    #closed = false;
    #state: State = { kind: 'logged_out' };
    #ticker: ReturnType<typeof setInterval> | null = null;
    #settle: ReturnType<typeof setTimeout> | null = null;
    #lastTick = 0;
    #lastPrune = 0;

    constructor(paths: Paths, inbox: InboxStore, retentionDays: number, open: (paths: Paths, creds: Credentials) => TelegramClient = createClient) {
        this.#openClient = open;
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
            connected: state.kind === 'ready' && this.#online,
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
        this.#load = load;
        this.#lastTick = Date.now();
        this.#prune();
        this.#ticker = setInterval(() => this.tick(), TICK_MS);
        await this.#open();
    }

    /** 打开会话并连接。失败后由 #recover 按条件再调，所以可以重复执行。 */
    async #open(): Promise<void> {
        const load = this.#load;

        if (load === null || this.#opening || this.#closed) {
            return;
        }

        // bun run login 正在独占会话文件：不打开，也别记指纹，锁放掉后下一跳再来。
        if (loginInProgress(this.#paths)) {
            this.#state = { kind: 'logged_out' };
            this.#seen = null;
            log('info', '登录进程正在使用会话文件，稍后再打开');

            return;
        }

        this.#opening = true;
        this.#seen = sessionSignature(this.#paths);

        let client: TelegramClient | null = null;

        try {
            if (this.#seen === null) {
                this.#state = { kind: 'logged_out' };
                log('info', '还没有登录过，等待 bun run login');

                return;
            }

            this.#state = { kind: 'connecting' };

            const creds = await load();

            if (this.#closed) {
                return;
            }

            client = this.#openClient(this.#paths, creds);

            const loggedIn = await hasSelf(client);

            if (this.#closed || !loggedIn) {
                await client.destroy();
                client = null;

                if (!loggedIn) {
                    this.#state = { kind: 'logged_out' };
                    this.#seen = sessionSignature(this.#paths);
                    log('info', '会话文件里没有已登录的账号，等待 bun run login');
                }

                return;
            }

            this.#catchup = new Catchup(this.#inbox);
            this.#client = client;
            this.#listen(client);
            await this.#connect(client);
            this.#retries = 0;
        } catch (error) {
            // 还没交给 #client 的 client 不会被 #release 销毁，会一直占着会话库句柄。
            if (client !== null && this.#client !== client) {
                await client.destroy().catch(() => undefined);
            }

            await this.#fail(error);
        } finally {
            this.#opening = false;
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
                this.#online = true;
                this.#lastAuthCheck = Date.now();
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

    /** 第三个参数可选：timeoutMs 改每个 RPC 的超时，null 表示不设。 */
    call<A>(intent: Intent, run: (tg: TelegramClient) => Promise<A>, options: CallOptions = {}): Effect.Effect<A, ToolError> {
        return Effect.suspend((): Effect.Effect<A, ToolError> => {
            const client = this.#client;

            switch (this.#state.kind) {
                case 'logged_out':
                    return Effect.fail(new NotLoggedIn());
                case 'connecting':
                    return Effect.fail(new TelegramUnreachable({ detail: '正在连接 Telegram，稍后再试' }));
                case 'failed':
                    return Effect.fail(new TelegramUnreachable({ detail: this.#state.detail }));
                case 'ready': {
                    if (client === null) {
                        return Effect.fail(new NotLoggedIn());
                    }

                    const timeout = options.timeoutMs === undefined ? (intent === 'read' ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS) : options.timeoutMs;

                    return Effect.tryPromise({
                        try: () => run(timeout === null ? client : client.withParams({ timeout })),
                        catch: (error) => {
                            if (isSessionGone(error)) {
                                void this.#fail(error);
                            }

                            return classify(error, intent);
                        },
                    });
                }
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
        this.#closed = true;
        clearInterval(this.#ticker ?? undefined);
        await this.#release();
    }

    /** 放掉当前连接但保留 daemon：会话失效或启动失败后还能重新打开。 */
    async #release(): Promise<void> {
        const client = this.#client;

        this.#client = null;
        this.#online = false;
        this.#catchup.stop();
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

    /** 定时器每跳调用一次；now 供测试推进时间。 */
    tick(now: number = Date.now()): void {
        const elapsed = now - this.#lastTick;

        this.#lastTick = now;

        if (now - this.#lastPrune >= DAY_MS) {
            this.#prune();
        }

        this.#recover(now);
        this.#checkAuth(now);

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

    /** 没有连接时（还没登录、会话失效、启动失败）按条件重新打开，登录完成后不用重启 daemon。 */
    #recover(now: number): void {
        if (this.#closed || this.#opening || this.#releasing > 0 || this.#client !== null || this.#load === null || loginInProgress(this.#paths)) {
            return;
        }

        if (this.#state.kind === 'failed') {
            if (now < this.#retryAt) {
                return;
            }
        } else if (this.#state.kind === 'logged_out') {
            const signature = sessionSignature(this.#paths);

            if (signature === null || signature === this.#seen) {
                return;
            }
        } else {
            return;
        }

        log('info', '重新尝试打开会话', { state: this.#state.kind });
        void this.#open();
    }

    /** 撤销会话时 mtcute 只停更新循环不报错，定期发一个轻量请求才能发现。 */
    #checkAuth(now: number): void {
        const client = this.#client;

        if (client === null || this.#state.kind !== 'ready' || !this.#online || now - this.#lastAuthCheck < AUTH_CHECK_MS) {
            return;
        }

        this.#lastAuthCheck = now;
        client.call({ _: 'updates.getState' }, { timeout: AUTH_CHECK_TIMEOUT_MS }).catch((error: unknown) => {
            if (this.#client !== client) {
                return;
            }

            if (isSessionGone(error)) {
                void this.#fail(error);
            } else {
                log('warning', '会话探测失败', { detail: describe(error) });
            }
        });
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
                const view = recordIncoming(message, this.#inbox, this.#catchup, this.topics);

                if (view !== null) {
                    void this.topics.fill(client, [view]);
                }
            }),
        );
        client.onConnectionState.add((state) => {
            clearTimeout(this.#settle ?? undefined);
            this.#online = state === 'connected' || state === 'updating';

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
            await this.#teardown();
            // 销毁连接时可能还会写会话文件，指纹放在它之后取：只有重新登录造成的变化才触发重开。
            this.#seen = sessionSignature(this.#paths);

            return;
        }

        this.#state = { kind: 'failed', detail: describe(error) };
        this.#retries++;
        this.#retryAt = Date.now() + Math.min(RETRY_BASE_MS * 2 ** (this.#retries - 1), RETRY_MAX_MS);
        log('error', '连接 Telegram 失败，稍后重试', { detail: describe(error), retry_at: new Date(this.#retryAt).toISOString() });
        await this.#teardown();
    }

    async #teardown(): Promise<void> {
        this.#releasing++;

        try {
            await this.#release();
        } finally {
            this.#releasing--;
        }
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
