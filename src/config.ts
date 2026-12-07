import { homedir } from 'node:os';
import { join } from 'node:path';
import { Config, Context, Effect, Layer, Option, Redacted, Schema } from 'effect';

export const DEFAULT_PORT = 47101;

export class CredentialsInvalid extends Schema.TaggedError<CredentialsInvalid>()('CredentialsInvalid', { message: Schema.String }) {}

export type Credentials = Readonly<{ apiId: number; apiHash: string }>;

export const configDirectory: Config.Config<string> = Config.String('TELEGRAM_CONFIG_DIR').pipe(Config.withDefault(join(homedir(), '.config', 'telegram-mcp')));

export type Paths = Readonly<{ stateDir: string; session: string; inbox: string; log: string; downloads: string }>;

export const pathsFor = (stateDir: string, downloads: string): Paths => ({
    stateDir,
    session: join(stateDir, 'user.session'),
    inbox: join(stateDir, 'inbox.sqlite'),
    log: join(stateDir, 'daemon.log'),
    downloads,
});

export class Settings extends Context.Service<Settings>()('telegram/Settings', {
    make: Effect.gen(function* () {
        const port = yield* Config.Int('TELEGRAM_MCP_PORT').pipe(Config.withDefault(DEFAULT_PORT));
        const stateDir = yield* Config.String('TELEGRAM_STATE_DIR').pipe(Config.withDefault(join(homedir(), '.local', 'state', 'telegram-mcp')));
        const downloads = yield* Config.String('TELEGRAM_DOWNLOAD_DIR').pipe(Config.withDefault(join(homedir(), 'Downloads', 'telegram')));
        const retentionDays = yield* Config.schema(Schema.Int.check(Schema.isGreaterThan(0)), 'TELEGRAM_INBOX_RETENTION_DAYS').pipe(Config.withDefault(30));

        const configDir = yield* configDirectory;

        return { port, paths: pathsFor(stateDir, downloads), retentionDays, voiceFile: join(configDir, 'voice.md') } as const;
    }),
}) {
    static readonly layer = Layer.effect(this, this.make);
}

export const credentialsFile: Effect.Effect<string, Config.ConfigError> = Effect.gen(function* () {
    const dir = yield* configDirectory;

    return join(dir, 'config.json');
});

const readStored = (file: string): Effect.Effect<{ api_id?: unknown; api_hash?: unknown } | null, CredentialsInvalid> =>
    Effect.tryPromise({
        try: async () => {
            const handle = Bun.file(file);

            return (await handle.exists()) ? ((await handle.json()) as { api_id?: unknown; api_hash?: unknown }) : null;
        },
        catch: (error) => new CredentialsInvalid({ message: `读不了 ${file}：${error instanceof Error ? error.message : String(error)}` }),
    });

export const credentials: Effect.Effect<Credentials, Config.ConfigError | CredentialsInvalid> = Effect.gen(function* () {
    const envId = yield* Config.option(Config.Redacted('TELEGRAM_API_ID'));
    const envHash = yield* Config.option(Config.Redacted('TELEGRAM_API_HASH'));
    let rawId: string;
    let apiHash: string;

    if (Option.isSome(envId) && Option.isSome(envHash)) {
        rawId = Redacted.value(envId.value);
        apiHash = Redacted.value(envHash.value);
    } else {
        const file = yield* credentialsFile;
        const stored = yield* readStored(file);

        if (stored === null) {
            return yield* new CredentialsInvalid({ message: `没有 Telegram API 凭据：设环境变量 TELEGRAM_API_ID 与 TELEGRAM_API_HASH，或运行 bun run configure 写进 ${file}` });
        }

        rawId = String(stored.api_id ?? '');
        apiHash = typeof stored.api_hash === 'string' ? stored.api_hash : '';
    }

    const apiId = Number(rawId);

    if (!Number.isSafeInteger(apiId) || apiId <= 0) {
        return yield* new CredentialsInvalid({ message: 'TELEGRAM_API_ID 不是正整数' });
    }

    if (apiHash === '') {
        return yield* new CredentialsInvalid({ message: 'TELEGRAM_API_HASH 是空的' });
    }

    return { apiId, apiHash };
});
