import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Config, Effect, Option } from 'effect';

import { Settings } from './config.ts';
import { HEALTH_PATH } from './server.ts';

export const LABEL = 'io.github.stringke.telegram-mcp';

const PLIST = join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);

const APP_ROOT = resolve(import.meta.dir, '..');

export type PlistInput = Readonly<{ bun: string; workingDirectory: string; logPath: string; path: string; env: Readonly<Record<string, string>> }>;

/** 安装时 shell 里设了的这些开关写进 plist；API 凭据不写进 plist（明文且常被备份），daemon 启动时自己从环境变量或配置文件读。 */
const SERVICE_ENV = ['TELEGRAM_STATE_DIR', 'TELEGRAM_CONFIG_DIR', 'TELEGRAM_DOWNLOAD_DIR', 'TELEGRAM_MCP_PORT', 'TELEGRAM_INBOX_RETENTION_DAYS'] as const;

const escapeXml = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function renderPlist(input: PlistInput): string {
    const string = (value: string): string => `<string>${escapeXml(value)}</string>`;

    return [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        '<dict>',
        `    <key>Label</key>${string(LABEL)}`,
        `    <key>ProgramArguments</key><array>${string(input.bun)}${string('src/main.ts')}</array>`,
        `    <key>WorkingDirectory</key>${string(input.workingDirectory)}`,
        `    <key>EnvironmentVariables</key><dict><key>PATH</key>${string(input.path)}${Object.entries(input.env)
            .map(([key, value]) => `<key>${escapeXml(key)}</key>${string(value)}`)
            .join('')}</dict>`,
        '    <key>RunAtLoad</key><true/>',
        '    <key>KeepAlive</key><true/>',
        `    <key>StandardOutPath</key>${string(input.logPath)}`,
        `    <key>StandardErrorPath</key>${string(input.logPath)}`,
        '</dict>',
        '</plist>',
        '',
    ].join('\n');
}

const launchdPath = (): string => [...new Set([dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(':');

const serviceEnv = Effect.gen(function* () {
    const env: Record<string, string> = {};

    for (const key of SERVICE_ENV) {
        const value = yield* Config.option(Config.String(key));

        if (Option.isSome(value)) {
            env[key] = value.value;
        }
    }

    return env;
});

function launchctl(...args: string[]): { ok: boolean; output: string } {
    const result = Bun.spawnSync(['launchctl', ...args], { stdout: 'pipe', stderr: 'pipe' });

    return { ok: result.exitCode === 0, output: `${result.stdout.toString()}${result.stderr.toString()}`.trim() };
}

const domain = (): string => `gui/${process.getuid?.() ?? 0}`;

const loaded = (): boolean => launchctl('print', `${domain()}/${LABEL}`).ok;

async function bootout(): Promise<void> {
    if (!loaded()) {
        return;
    }

    const result = launchctl('bootout', `${domain()}/${LABEL}`);

    if (!result.ok) {
        throw new Error(`launchctl bootout 失败：${result.output}`);
    }

    // bootout 返回时旧进程可能还在处理 SIGTERM，作业没卸干净就 bootstrap 会报 5: Input/output error。
    for (let attempt = 0; attempt < 40 && loaded(); attempt++) {
        await Bun.sleep(250);
    }

    if (loaded()) {
        throw new Error(`launchctl bootout 之后 10 秒 ${LABEL} 仍未卸载`);
    }
}

const health = (port: number): Promise<string | null> =>
    fetch(`http://127.0.0.1:${port}${HEALTH_PATH}`, { signal: AbortSignal.timeout(1000) }).then(
        (response) => response.text(),
        () => null,
    );

async function waitHealthy(port: number): Promise<string | null> {
    for (let attempt = 0; attempt < 20; attempt++) {
        const body = await health(port);

        if (body !== null) {
            return body;
        }

        await Bun.sleep(500);
    }

    return null;
}

async function install(): Promise<number> {
    const settings = await Effect.runPromise(Settings.make);
    const path = launchdPath();
    const workingDirectory = APP_ROOT;

    mkdirSync(settings.paths.stateDir, { recursive: true });
    mkdirSync(dirname(PLIST), { recursive: true });
    await bootout();

    if ((await health(settings.port)) !== null) {
        console.error(`127.0.0.1:${settings.port} 上已有进程在响应（多半是前台的 bun run serve），先停掉它再安装，同一个会话不能被两个进程同时打开。`);

        return 1;
    }

    const env = await Effect.runPromise(serviceEnv);

    await Bun.write(PLIST, renderPlist({ bun: process.execPath, workingDirectory, logPath: settings.paths.log, path, env }));

    const result = launchctl('bootstrap', domain(), PLIST);

    if (!result.ok) {
        console.error(`launchctl bootstrap 失败：${result.output}`);

        return 1;
    }

    console.log(`已安装 ${PLIST}，从 ${workingDirectory} 运行，日志在 ${settings.paths.log}${Object.keys(env).length === 0 ? '' : `，带上环境变量 ${Object.keys(env).join('、')}`}`);

    const body = await waitHealthy(settings.port);

    console.log(body === null ? `30 秒内 http://127.0.0.1:${settings.port}${HEALTH_PATH} 没有响应，看日志排查` : `health：${body}`);

    return body === null ? 1 : 0;
}

async function uninstall(): Promise<number> {
    await bootout();

    if (existsSync(PLIST)) {
        unlinkSync(PLIST);
    }

    console.log(`已停止并移除 ${LABEL}`);

    return 0;
}

if (import.meta.main) {
    const command = process.argv[2];

    if (process.platform !== 'darwin') {
        console.error('常驻服务目前只支持 macOS（launchd）；其他系统用 bun run serve 前台运行，或自己写 systemd --user 单元执行它。');
        process.exit(2);
    }

    if (command === 'install') {
        process.exit(await install());
    } else if (command === 'uninstall') {
        process.exit(await uninstall());
    } else {
        console.error('用法：bun src/service.ts install|uninstall');
        process.exit(2);
    }
}
