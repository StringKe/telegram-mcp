import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tl, type Message, type TelegramClient } from '@mtcute/bun';
import { Effect } from 'effect';

import { acquireLoginLock, loginInProgress, READ_TIMEOUT_MS, recordIncoming, Session, sessionSignature, WRITE_TIMEOUT_MS } from './client.ts';
import { pathsFor, type Credentials } from './config.ts';
import { InboxStore } from './inbox.ts';

const dir = mkdtempSync(join(tmpdir(), 'telegram-client-'));
let opened = 0;

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const fresh = () => pathsFor(join(dir, String(++opened)), join(dir, 'downloads'));

describe('定时消息', () => {
    test('onNewMessage 里的定时消息不入库、不推进补收进度', () => {
        const explode = () => {
            throw new Error('定时消息不该走到这里');
        };
        const view = recordIncoming({ isScheduled: true } as Message, { recordMessage: explode }, { live: explode }, { rename: explode });

        expect(view).toBeNull();
    });
});

describe('会话文件指纹', () => {
    test('没有文件是 null，写入后有值，内容变了指纹也变', async () => {
        const paths = fresh();

        expect(sessionSignature(paths)).toBeNull();

        mkdirSync(paths.stateDir, { recursive: true });
        writeFileSync(paths.session, 'a');

        const first = sessionSignature(paths);

        expect(first).not.toBeNull();

        await Bun.sleep(10);
        writeFileSync(paths.session, 'abc');
        expect(sessionSignature(paths)).not.toBe(first);
    });
});

describe('登录锁', () => {
    test('持有期间 loginInProgress 为真，释放后为假', () => {
        const paths = fresh();

        expect(loginInProgress(paths)).toBe(false);

        const release = acquireLoginLock(paths);

        expect(loginInProgress(paths)).toBe(true);
        release();
        expect(loginInProgress(paths)).toBe(false);
    });

    test('锁里的进程已经不在就算过期', () => {
        const paths = fresh();
        const release = acquireLoginLock(paths);

        writeFileSync(join(paths.stateDir, 'login.lock'), '2147483646');
        expect(loginInProgress(paths)).toBe(false);
        release();
    });
});

describe('Session 未登录', () => {
    test('/health 有 connected 字段，未登录时为 false，原有字段不变', async () => {
        const paths = fresh();
        const inbox = new InboxStore(':memory:');
        const session = new Session(paths, inbox, 30);

        await session.start(() => Promise.reject(new Error('不该读凭据')));

        expect(session.health()).toEqual({ ok: true, logged_in: false, connected: false, state: 'logged_out', account: null, detail: null });

        await session.close();
        inbox.close();
    });
});

type FakeClient = Readonly<{
    client: TelegramClient;
    params: unknown[];
    destroyed: () => boolean;
    connection: (state: string) => void;
}>;

type FakeOptions = Readonly<{ probe?: () => Promise<unknown>; onDestroy?: () => Promise<void> }>;

const hook = <A>(handlers: ((value: A) => void)[]) => ({ add: (handler: (value: A) => void) => void handlers.push(handler) });

const sessionGone = () => tl.RpcError.fromTl({ _: 'rpc_error', errorCode: 401, errorMessage: 'AUTH_KEY_UNREGISTERED' });

function fake(options: FakeOptions = {}): FakeClient {
    const params: unknown[] = [];
    const connection: ((state: string) => void)[] = [];
    let destroyed = false;
    const client: Record<string, unknown> = {
        prepare: async () => undefined,
        storage: { self: { fetch: async () => ({ userId: 1 }) } },
        onNewMessage: hook([]),
        onEditMessage: hook([]),
        onDeleteMessage: hook([]),
        onError: hook([]),
        onConnectionState: hook(connection),
        connect: async () => undefined,
        getMe: async () => ({ id: 1, displayName: 'Me', username: 'me' }),
        startUpdatesLoop: async () => undefined,
        call: options.probe ?? (async () => ({})),
        iterDialogs: async function* () {},
        destroy: async () => {
            await options.onDestroy?.();
            destroyed = true;
        },
    };

    client.withParams = (value: unknown) => {
        params.push(value);

        return client;
    };

    return { client: client as unknown as TelegramClient, params, destroyed: () => destroyed, connection: (state) => connection.forEach((handler) => handler(state)) };
}

const credentials = async (): Promise<Credentials> => ({ apiId: 1, apiHash: 'x' });

async function until(condition: () => boolean, ms = 2000): Promise<void> {
    const start = Date.now();

    while (!condition()) {
        if (Date.now() - start > ms) {
            throw new Error('等待条件超时');
        }

        await Bun.sleep(5);
    }
}

/** 已有会话文件的 Session；每次打开都从 make 拿一个新的假客户端。 */
function logged(clients: FakeClient[], make: () => FakeClient = fake) {
    const paths = fresh();
    const inbox = new InboxStore(':memory:');
    const session = new Session(paths, inbox, 30, () => {
        const next = make();

        clients.push(next);

        return next.client;
    });

    mkdirSync(paths.stateDir, { recursive: true });
    writeFileSync(paths.session, 'a');

    return {
        paths,
        session,
        done: async () => {
            await session.close();
            inbox.close();
        },
    };
}

describe('Session 已登录', () => {
    test('call 按读写意图和 timeoutMs 选每个 RPC 的超时；null 不设超时', async () => {
        const clients: FakeClient[] = [];
        const { session, done } = logged(clients);

        await session.start(credentials);
        await Bun.sleep(20);

        const [first] = clients;
        const timeouts = async (intent: 'read' | 'write', options?: { timeoutMs?: number | null }): Promise<unknown[]> => {
            const before = first?.params.length ?? 0;

            await Effect.runPromise(session.call(intent, async () => 1, options));

            return first?.params.slice(before) ?? [];
        };

        expect(session.health()).toMatchObject({ logged_in: true, connected: true, state: 'ready' });
        expect(await timeouts('read')).toEqual([{ timeout: READ_TIMEOUT_MS }]);
        expect(await timeouts('write')).toEqual([{ timeout: WRITE_TIMEOUT_MS }]);
        expect(await timeouts('write', { timeoutMs: 5000 })).toEqual([{ timeout: 5000 }]);
        expect(await timeouts('write', { timeoutMs: null })).toEqual([]);

        await done();
    });

    test('connected 跟着连接状态事件变化', async () => {
        const clients: FakeClient[] = [];
        const { session, done } = logged(clients);

        await session.start(credentials);

        const [first] = clients;

        expect(session.health().connected).toBe(true);
        first?.connection('offline');
        expect(session.health()).toMatchObject({ logged_in: true, connected: false });
        first?.connection('updating');
        expect(session.health().connected).toBe(true);
        first?.connection('connecting');
        expect(session.health().connected).toBe(false);

        await done();
    });

    test('探测发现会话被撤销：转为 logged_out，会话文件变了才重开', async () => {
        const clients: FakeClient[] = [];
        let revoked = true;
        const { paths, session, done } = logged(clients, () => fake({ probe: async () => (revoked ? Promise.reject(sessionGone()) : {}) }));

        await session.start(credentials);
        expect(clients).toHaveLength(1);

        session.tick(Date.now() + 400_000);
        await until(() => session.health().state === 'logged_out');
        expect(clients[0]?.destroyed()).toBe(true);
        expect(session.health()).toMatchObject({ logged_in: false, connected: false });

        // 文件没变就不重试
        session.tick(Date.now() + 500_000);
        await Bun.sleep(30);
        expect(clients).toHaveLength(1);

        revoked = false;
        writeFileSync(paths.session, 'new-session-file');
        session.tick(Date.now() + 600_000);
        await until(() => session.health().state === 'ready');
        expect(clients).toHaveLength(2);

        await done();
    });

    test('销毁旧连接期间会话文件被写动，也不会提前重开', async () => {
        const clients: FakeClient[] = [];
        let target = '';
        const { paths, session, done } = logged(clients, () =>
            fake({
                probe: () => Promise.reject(sessionGone()),
                onDestroy: async () => {
                    await Bun.sleep(40);
                    writeFileSync(target, 'written-while-closing');
                    await Bun.sleep(40);
                },
            }),
        );

        target = paths.session;
        await session.start(credentials);
        session.tick(Date.now() + 400_000);
        await Bun.sleep(60);
        // 销毁还没结束，文件已经变了
        session.tick(Date.now() + 500_000);
        await until(() => clients[0]?.destroyed() === true);
        session.tick(Date.now() + 600_000);
        await Bun.sleep(30);
        expect(clients).toHaveLength(1);
        expect(session.health().state).toBe('logged_out');

        await done();
    });

    test('启动失败后按退避重试', async () => {
        const clients: FakeClient[] = [];
        const { session, done } = logged(clients);
        let attempts = 0;

        await session.start(async () => {
            if (++attempts === 1) {
                throw new Error('读不到凭据');
            }

            return credentials();
        });
        expect(session.health()).toMatchObject({ state: 'failed', detail: '读不到凭据' });

        session.tick(Date.now() + 10_000);
        await Bun.sleep(20);
        expect(attempts).toBe(1);

        session.tick(Date.now() + 400_000);
        await until(() => session.health().state === 'ready');
        expect(attempts).toBe(2);

        await done();
    });

    test('登录进程持有锁时，启动不打开会话文件，锁放掉后才打开', async () => {
        const clients: FakeClient[] = [];
        const { paths, session, done } = logged(clients);
        const release = acquireLoginLock(paths);

        await session.start(credentials);
        expect(clients).toHaveLength(0);
        expect(session.health().state).toBe('logged_out');

        session.tick(Date.now() + 1000);
        await Bun.sleep(20);
        expect(clients).toHaveLength(0);

        release();
        session.tick(Date.now() + 2000);
        await until(() => session.health().state === 'ready');
        expect(clients).toHaveLength(1);

        await done();
    });
});
