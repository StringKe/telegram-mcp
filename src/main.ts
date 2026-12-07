import { Effect, Layer, ManagedRuntime } from 'effect';

import { Telegram } from './client.ts';
import { credentials, Settings } from './config.ts';
import { Inbox } from './inbox.ts';
import { describe, log } from './log.ts';
import { RecentSends } from './recent-sends.ts';
import { createApp } from './server.ts';

const STOP_DEADLINE_MS = 8000;

const runtime = ManagedRuntime.make(Telegram.layer.pipe(Layer.provideMerge(Inbox.layer), Layer.provideMerge(Settings.layer)));

try {
    const { settings, session, inbox } = await runtime.runPromise(Effect.all({ settings: Settings, session: Telegram, inbox: Inbox }));
    // 端口兼作单实例锁：先占住端口再打开会话。Elysia 默认 reusePort，会让第二个 daemon 也绑上同一端口，必须关掉。
    const app = createApp({ session, inbox, downloads: settings.paths.downloads, voiceFile: settings.voiceFile, recent: new RecentSends() }).listen({ hostname: '127.0.0.1', port: settings.port, reusePort: false });

    log('info', 'daemon 已启动', { url: `http://127.0.0.1:${settings.port}`, state_dir: settings.paths.stateDir });
    void session.start(() => runtime.runPromise(credentials));

    let stopping = false;

    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        process.on(signal, () => {
            if (stopping) {
                return;
            }

            stopping = true;
            log('info', '收到停机信号', { signal });
            // dispose 卡住时硬退出：launchd 的 ExitTimeOut 默认 20 秒，之后会直接 SIGKILL。
            setTimeout(() => {
                log('error', '停机超时，强制退出', { timeout_ms: STOP_DEADLINE_MS });
                process.exit(1);
            }, STOP_DEADLINE_MS);
            // 带着 /watch 的 WebSocket 时不加 true，stop 永远不返回，后面的收尾也就不会执行。
            void Promise.resolve()
                .then(() => app.stop(true))
                .catch((error: unknown) => log('warning', '停止 HTTP 服务失败', { detail: describe(error) }))
                .finally(() => runtime.dispose())
                .catch((error: unknown) => log('warning', '释放 Telegram 会话失败', { detail: describe(error) }))
                .finally(() => process.exit(0));
        });
    }
} catch (error) {
    log('error', '启动失败', { detail: describe(error) });
    await runtime.dispose();
    process.exit(1);
}
