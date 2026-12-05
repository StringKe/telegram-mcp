import { existsSync, renameSync } from 'node:fs';
import { tl, type TelegramClient, type User } from '@mtcute/bun';
import { Effect } from 'effect';
import { renderUnicodeCompact } from 'uqr';

import { acquireLoginLock, createClient, hasSelf, loginInProgress } from './client.ts';
import { credentials, Settings, type Paths } from './config.ts';
import { classify, errorBody, isSessionGone } from './errors.ts';
import { describe } from './log.ts';
import { HEALTH_PATH } from './server.ts';

const say = (line: string): void => console.log(line);

function report(user: User): void {
    say(`已登录：${user.displayName}${user.username === null ? '' : ` (@${user.username})`}，id ${user.id}`);
}

/** 端口上没有响应是 null；daemon 的 /health 里有 state，认不出的响应按「有进程在用」处理。 */
async function daemonState(port: number): Promise<{ state: string | null } | null> {
    return fetch(`http://127.0.0.1:${port}${HEALTH_PATH}`, { signal: AbortSignal.timeout(1000) }).then(
        async (response) => {
            const body: unknown = await response.json().catch(() => null);
            const state = typeof body === 'object' && body !== null && 'state' in body && typeof body.state === 'string' ? body.state : null;

            return { state };
        },
        () => null,
    );
}

/** 会话被撤销后旧 auth key 不能再用，把会话文件改名成 .revoked 再扫码。 */
function discardSession(paths: Paths): void {
    for (const file of [paths.session, `${paths.session}-wal`, `${paths.session}-shm`].filter((file) => existsSync(file))) {
        renameSync(file, `${file}.revoked`);
    }
}

async function existingLogin(client: TelegramClient): Promise<User | null> {
    if (!(await hasSelf(client))) {
        return null;
    }

    try {
        await client.connect();

        return await client.getMe();
    } catch (error) {
        if (!isSessionGone(error)) {
            throw error;
        }

        return null;
    }
}

/** 密码不回显；输入结束或 Ctrl-C 时报错退出，否则 mtcute 会拿空密码无限重试。 */
function readHidden(question: string): Promise<string> {
    const stdin = process.stdin;

    if (!stdin.isTTY) {
        return Promise.reject(new Error('两步验证密码要在终端里输入，当前 stdin 不是终端'));
    }

    process.stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();

    return new Promise((resolve, reject) => {
        let chars: string[] = [];

        const finish = (error: Error | null): void => {
            stdin.off('data', onData);
            stdin.off('end', onEnd);
            stdin.setRawMode(false);
            stdin.pause();
            process.stdout.write('\n');

            if (error === null) {
                resolve(chars.join(''));
            } else {
                reject(error);
            }
        };

        const onEnd = (): void => finish(new Error('输入已结束，没有拿到两步验证密码'));

        const onData = (chunk: Buffer): void => {
            for (const char of chunk.toString('utf8')) {
                if (char === '\r' || char === '\n') {
                    finish(null);

                    return;
                }

                if (char === '\u0003' || char === '\u0004') {
                    finish(new Error('已取消输入两步验证密码'));

                    return;
                }

                chars = char === '\u007f' || char === '\b' ? chars.slice(0, -1) : [...chars, char];
            }
        };

        stdin.on('data', onData);
        stdin.on('end', onEnd);
    });
}

async function scan(client: TelegramClient): Promise<User> {
    await client.connect();

    return client.signInQr({
        onUrlUpdated: (url) => {
            say('');
            say(renderUnicodeCompact(url));
            say('用手机上的 Telegram 扫码：设置 -> 设备 -> 连接桌面设备。码过期会自动换新码。');
        },
        onQrScanned: () => say('已扫码，请在手机上确认登录。'),
        password: () => readHidden('这个账号开了两步验证，输入密码（不回显）：'),
        invalidPasswordCallback: () => say('密码不对，再输一次。'),
    });
}

async function main(): Promise<number> {
    const settings = await Effect.runPromise(Settings.make);

    if (loginInProgress(settings.paths)) {
        say('已经有另一个 bun run login 在运行，先完成或结束它。');

        return 1;
    }

    // 先占锁再看 daemon：daemon 看到锁就不会去打开会话文件。
    const release = acquireLoginLock(settings.paths);

    try {
        return await login(settings.port, settings.paths);
    } finally {
        release();
    }
}

async function login(port: number, paths: Paths): Promise<number> {
    const daemon = await daemonState(port);

    // 已登出的 daemon 没有打开会话文件，登录完成后它会自己重新连上；其他状态下它占着会话。
    if (daemon !== null && daemon.state !== 'logged_out') {
        say(`daemon 正在 127.0.0.1:${port} 上运行，同一个会话不能被两个进程同时打开。`);
        say('先停掉它：前台运行的按 Ctrl-C，常驻服务运行 bun run service:uninstall；登录后再启动。');

        return 1;
    }

    if (daemon !== null) {
        say(`daemon 在 127.0.0.1:${port} 上处于未登录状态，没有占用会话文件；登录完成后它会自动连上，不用重启。`);
    }

    const creds = await Effect.runPromise(credentials);
    let client = createClient(paths, creds);

    try {
        const current = await existingLogin(client);

        if (current !== null) {
            report(current);

            return 0;
        }

        if (await hasSelf(client)) {
            say('原来的会话已失效，重新扫码登录。');
            await client.destroy();
            discardSession(paths);
            client = createClient(paths, creds);
        }

        report(await scan(client));
        say(`会话保存在 ${paths.session}`);

        return 0;
    } finally {
        await client.destroy();
    }
}

try {
    process.exit(await main());
} catch (error) {
    if (tl.RpcError.is(error)) {
        const body = errorBody(classify(error, 'read'));

        console.error(`登录失败（${body.code}）：${body.message}`);
    } else {
        console.error(`登录失败：${describe(error)}`);
    }

    process.exit(1);
}
