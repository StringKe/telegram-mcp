import { MtArgumentError, MtInvalidPeerTypeError, MtPeerNotFoundError, tl } from '@mtcute/bun';
import { Predicate, Schema } from 'effect';

export const LOGIN_HINT = '先在 telegram-mcp 目录运行 bun run login 登录';

export class NotLoggedIn extends Schema.TaggedError<NotLoggedIn>()('NotLoggedIn', {}) {}

export class InvalidInput extends Schema.TaggedError<InvalidInput>()('InvalidInput', { detail: Schema.String }) {}

export class FloodWait extends Schema.TaggedError<FloodWait>()('FloodWait', { seconds: Schema.Int }) {}

export class TelegramRejected extends Schema.TaggedError<TelegramRejected>()('TelegramRejected', { code: Schema.String, detail: Schema.String }) {}

export class TelegramUnreachable extends Schema.TaggedError<TelegramUnreachable>()('TelegramUnreachable', { detail: Schema.String }) {}

export class OutcomeUnknown extends Schema.TaggedError<OutcomeUnknown>()('OutcomeUnknown', { detail: Schema.String }) {}

export type ToolError = NotLoggedIn | InvalidInput | FloodWait | TelegramRejected | TelegramUnreachable | OutcomeUnknown;

export type Intent = 'read' | 'write';

export const SESSION_GONE: ReadonlySet<string> = new Set(['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED', 'SESSION_EXPIRED', 'AUTH_KEY_DUPLICATED', 'USER_DEACTIVATED', 'USER_DEACTIVATED_BAN']);

export const isSessionGone = (error: unknown): boolean => tl.RpcError.is(error) && SESSION_GONE.has(error.text);

const KNOWN: Readonly<Record<string, string>> = {
    PEER_ID_INVALID: '找不到这个会话，检查 chat 参数，或先用 resolve 或 list_dialogs 拿到它',
    PEER_NOT_FOUND: '本机缓存里没有这个会话，先用 list_dialogs 或 resolve 让账号见过它',
    INVALID_ARGUMENT: '参数不合法',
    CHANNEL_INVALID: '找不到这个频道或超级群',
    CHANNEL_PRIVATE: '这个频道或群是私有的，或者账号已经不在里面',
    CHAT_WRITE_FORBIDDEN: '账号在这个会话里没有发言权限',
    CHAT_ADMIN_REQUIRED: '这个操作需要管理员权限',
    CHAT_SEND_MEDIA_FORBIDDEN: '账号在这个会话里不能发媒体',
    USER_BANNED_IN_CHANNEL: '账号在这个频道或群里被禁言',
    MESSAGE_ID_INVALID: '消息 id 不存在或不属于这个会话',
    MESSAGE_NOT_MODIFIED: '新内容与原消息相同，没有改动',
    MESSAGE_AUTHOR_REQUIRED: '只能编辑自己发的消息',
    MESSAGE_EDIT_TIME_EXPIRED: '消息已超过可编辑的时限',
    MESSAGE_EMPTY: '消息内容为空',
    MESSAGE_TOO_LONG: '消息超过 4096 字的上限',
    MESSAGE_DELETE_FORBIDDEN: '没有删除这条消息的权限',
    USERNAME_NOT_OCCUPIED: '这个用户名不存在',
    USERNAME_INVALID: '用户名格式不对',
    REACTION_INVALID: '这个会话不允许这个表情回应',
    INVITE_HASH_EXPIRED: '邀请链接已过期',
    INVITE_HASH_INVALID: '邀请链接无效',
    INVITE_REQUEST_SENT: '已发出入群申请，等管理员批准',
    USER_ALREADY_PARTICIPANT: '账号已经在这个群或频道里',
    USER_NOT_PARTICIPANT: '账号不在这个群或频道里',
    CHANNELS_TOO_MUCH: '账号加入的群和频道已达上限',
    FILTER_ID_INVALID: '没有这个 id 的文件夹',
    FILTER_INCLUDE_EMPTY: '文件夹至少要包含一个会话或一种会话类型',
    FILTER_TITLE_EMPTY: '文件夹名称不能为空',
    FILTER_NOT_SUPPORTED: '这个文件夹不支持这项操作',
    DIALOG_FILTERS_TOO_MUCH: '文件夹数量已达上限',
    PINNED_DIALOGS_TOO_MUCH: '置顶会话数量已达上限',
    PEER_FLOOD: '账号被 Telegram 反垃圾限制，要去 @SpamBot 申诉，不要重试',
    AUTH_KEY_UNREGISTERED: `会话已失效，${LOGIN_HINT}`,
    SESSION_REVOKED: `会话已在别的设备上被注销，${LOGIN_HINT}`,
    SESSION_EXPIRED: `会话已过期，${LOGIN_HINT}`,
    AUTH_KEY_DUPLICATED: `同一个会话被两个进程同时使用，被 Telegram 一起踢掉，确认只剩一个 daemon 后${LOGIN_HINT}`,
    USER_DEACTIVATED: '这个 Telegram 账号已被注销',
    USER_DEACTIVATED_BAN: '这个 Telegram 账号已被封禁',
};

export function classify(error: unknown, intent: Intent): ToolError {
    if (Predicate.isTagged(error, 'InvalidInput') && Predicate.hasProperty(error, 'detail') && typeof error.detail === 'string') {
        return new InvalidInput({ detail: error.detail });
    }

    if (error instanceof MtPeerNotFoundError) {
        return new TelegramRejected({ code: 'PEER_NOT_FOUND', detail: error.message });
    }

    if (error instanceof MtInvalidPeerTypeError || error instanceof MtArgumentError) {
        return new TelegramRejected({ code: 'INVALID_ARGUMENT', detail: error.message });
    }

    if (!tl.RpcError.is(error)) {
        const detail = error instanceof Error ? error.message : String(error);

        return intent === 'read' ? new TelegramUnreachable({ detail }) : new OutcomeUnknown({ detail });
    }

    if (error.is('FLOOD_WAIT_%d')) {
        return new FloodWait({ seconds: error.seconds });
    }

    if (error.code >= 500) {
        return intent === 'read' ? new TelegramUnreachable({ detail: error.text }) : new OutcomeUnknown({ detail: error.text });
    }

    return new TelegramRejected({ code: error.text, detail: error.message });
}

export type ErrorBody = Readonly<{ code: string; message: string; retry_after_seconds?: number }>;

export function errorBody(error: ToolError): ErrorBody {
    switch (error._tag) {
        case 'NotLoggedIn':
            return { code: 'NOT_LOGGED_IN', message: `未登录，${LOGIN_HINT}` };
        case 'InvalidInput':
            return { code: 'INVALID_INPUT', message: error.detail };
        case 'FloodWait':
            return { code: `FLOOD_WAIT_${error.seconds}`, message: `Telegram 限流，${error.seconds} 秒后再试`, retry_after_seconds: error.seconds };
        case 'TelegramRejected':
            return { code: error.code, message: KNOWN[error.code] ?? `Telegram 拒绝了这次请求${error.detail === '' ? '' : `：${error.detail}`}` };
        case 'TelegramUnreachable':
            return { code: 'TELEGRAM_UNREACHABLE', message: `连不上 Telegram，可以重试：${error.detail}` };
        case 'OutcomeUnknown':
            return { code: 'OUTCOME_UNKNOWN', message: `请求已发出但没收到结果，可能已经生效，先查一下再决定是否重发：${error.detail}` };
    }
}
