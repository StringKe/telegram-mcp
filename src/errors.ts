import { MtArgumentError, MtInvalidPeerTypeError, MtPeerNotFoundError, tl } from '@mtcute/bun';
import { Predicate, Schema } from 'effect';

export const LOGIN_HINT = '先在 telegram-mcp 目录运行 bun run login 登录';

export class NotLoggedIn extends Schema.TaggedError<NotLoggedIn>()('NotLoggedIn', {}) {}

export class InvalidInput extends Schema.TaggedError<InvalidInput>()('InvalidInput', { detail: Schema.String }) {}

/** code 是 Telegram 给的真实码（SLOWMODE_WAIT_30 等），缺省按 FLOOD_WAIT_秒数。 */
export class FloodWait extends Schema.TaggedError<FloodWait>()('FloodWait', { seconds: Schema.Int, code: Schema.optional(Schema.String) }) {}

export class TelegramRejected extends Schema.TaggedError<TelegramRejected>()('TelegramRejected', { code: Schema.String, detail: Schema.String }) {}

export class TelegramUnreachable extends Schema.TaggedError<TelegramUnreachable>()('TelegramUnreachable', { detail: Schema.String }) {}

export class OutcomeUnknown extends Schema.TaggedError<OutcomeUnknown>()('OutcomeUnknown', { detail: Schema.String }) {}

export type StepError = NotLoggedIn | InvalidInput | FloodWait | TelegramRejected | TelegramUnreachable | OutcomeUnknown;

/** 分几步改的操作在中途失败：前面几步已经生效，cause 是失败那一步的错误。 */
export class PartiallyApplied {
    readonly _tag = 'PartiallyApplied';

    constructor(
        readonly applied: readonly string[],
        readonly failed: string,
        readonly cause: StepError,
    ) {}
}

export type ToolError = StepError | PartiallyApplied;

export type Intent = 'read' | 'write';

export const SESSION_GONE: ReadonlySet<string> = new Set(['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED', 'SESSION_EXPIRED', 'AUTH_KEY_DUPLICATED', 'USER_DEACTIVATED', 'USER_DEACTIVATED_BAN']);

/** mtcute 把带秒数的限流码改写成 XXX_%d 并填 seconds。 */
const FLOOD_TEXTS: ReadonlySet<string> = new Set(['FLOOD_WAIT_%d', 'SLOWMODE_WAIT_%d', 'FLOOD_PREMIUM_WAIT_%d', 'FLOOD_TEST_PHONE_WAIT_%d']);

/** 限流类错误的等待秒数与真实码；不是限流返回 null。 */
export function floodOf(error: unknown): { seconds: number; code: string } | null {
    if (!tl.RpcError.is(error) || !FLOOD_TEXTS.has(error.text)) {
        return null;
    }

    const seconds = (error as unknown as { seconds?: unknown }).seconds;

    return typeof seconds === 'number' && Number.isInteger(seconds) ? { seconds, code: error.text.replace('%d', String(seconds)) } : null;
}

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
    BOT_RESPONSE_TIMEOUT: '机器人没有在时限内回应这次按钮点击',
    DATA_INVALID: '按钮数据不合法或已过期，重新读一次这条消息再点',
    BUTTON_DATA_INVALID: '按钮数据不合法，callback 数据最长 64 字节',
    USER_ADMIN_INVALID: '这个用户不是管理员，或不能对他做这项操作',
    USER_NOT_MUTUAL_CONTACT: '对方不是互相联系人，不能直接拉进群，改发邀请链接',
    USER_PRIVACY_RESTRICTED: '对方的隐私设置不允许这样做（例如不让别人拉他进群）',
    CHAT_NOT_MODIFIED: '没有变化：设置已经是这个值',
    CHANNEL_NOT_MODIFIED: '没有变化：设置已经是这个值',
    TOPIC_NOT_MODIFIED: '没有变化：话题已经是这个状态',
    USAGE_LIMIT_INVALID: '邀请链接的使用次数上限不合法',
    CHAT_ID_INVALID: '这个群 id 不合法，或不是普通群',
    TOPIC_ID_INVALID: '找不到这个话题，用 list_topics 确认话题 id',
    RIGHT_FORBIDDEN: '账号没有授予这项权限的资格，管理员只能授予自己拥有的权限',
    ADMIN_RANK_INVALID: '管理员头衔不合法，最多 16 个字符且不能含表情',
    HIDE_REQUESTER_MISSING: '这个邀请链接没有设置入群审批，不能操作申请人',
    BOT_INLINE_DISABLED: '这个机器人没有开启内联模式',
    QUERY_ID_INVALID: '内联查询已过期，重新搜索一次',
    RESULT_ID_INVALID: '内联结果 id 已失效，重新搜索一次',
    MESSAGE_NOT_MODIFIED: '新内容与原消息相同，没有改动',
    MESSAGE_AUTHOR_REQUIRED: '只能编辑自己发的消息',
    MESSAGE_EDIT_TIME_EXPIRED: '消息已超过可编辑的时限',
    MESSAGE_EMPTY: '消息内容为空',
    MESSAGE_TOO_LONG: '消息超过 4096 字的上限',
    MESSAGE_DELETE_FORBIDDEN: '没有删除这条消息的权限',
    USERNAME_NOT_OCCUPIED: '这个用户名不存在',
    USERNAME_INVALID: '用户名格式不对',
    REACTION_INVALID: '这个会话不允许这个表情回应',
    INVITE_HASH_EXPIRED: '邀请链接已过期或已被撤销',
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
    CHAT_TITLE_EMPTY: '名称不能为空',
    CHAT_ABOUT_TOO_LONG: '简介超过 255 字的上限',
    ABOUT_TOO_LONG: '个人简介超过上限（普通账号 70 字，Premium 140 字）',
    FIRSTNAME_INVALID: '名字不合法，不能为空且最多 64 字',
    LASTNAME_INVALID: '姓氏不合法，最多 64 字',
    USERNAME_OCCUPIED: '这个用户名已被占用',
    USERNAME_PURCHASE_AVAILABLE: '这个用户名要在 Fragment 上购买',
    CHANNELS_ADMIN_PUBLIC_TOO_MUCH: '账号名下的公开群和频道已达上限，先把别的改成私有',
    PHOTO_CROP_SIZE_SMALL: '图片太小，至少 160×160',
    PHOTO_INVALID_DIMENSIONS: '图片尺寸不合法：宽加高不超过 10000，长宽比不超过 20，否则按文件发',
    PHOTO_EXT_INVALID: '不支持这种图片格式，用 jpg 或 png',
    IMAGE_PROCESS_FAILED: 'Telegram 处理不了这张图片',
    VIDEO_FILE_INVALID: 'Telegram 处理不了这个视频，动态头像要用方形 mp4，最长 10 秒',
    MEDIA_CAPTION_TOO_LONG: '说明文字太长，普通账号最多 1024 字，Premium 4096 字',
    STICKERSET_INVALID: '没有这个贴纸包，检查短名或链接',
    SCHEDULE_DATE_TOO_LATE: '定时时刻太远，最多一年以内',
    SCHEDULE_DATE_INVALID: '定时时刻不合法',
    SCHEDULE_STATUS_PRIVATE: '对方隐藏了在线状态，不能用 online 定时',
    SCHEDULE_TOO_MUCH: '这个会话的定时消息数量已达上限',
    POLL_OPTION_DUPLICATE: '投票选项不能重复',
    POLL_ANSWERS_INVALID: '投票选项数量不对，要 2 到 12 个',
    POLL_QUESTION_INVALID: '投票问题不合法',
    QUIZ_CORRECT_ANSWER_INVALID: '测验的正确选项不对',
    MEDIA_INVALID: 'Telegram 不接受这个媒体：文件格式、大小或尺寸不合要求，或这个会话不允许发这类内容（例如个人账号不能在私聊里发投票）',
    EFFECT_CHAT_INVALID: '消息特效只能用在私聊里',
    EFFECT_ID_INVALID: '这个消息特效用不了',
    ENTITY_BOUNDS_INVALID: '格式范围和文字对不上',
    PREMIUM_ACCOUNT_REQUIRED: '这个操作要 Telegram Premium',
    PEER_FLOOD: '账号被 Telegram 反垃圾限制，要去 @SpamBot 申诉，不要重试',
    AUTH_KEY_UNREGISTERED: `会话已失效，${LOGIN_HINT}`,
    SESSION_REVOKED: `会话已在别的设备上被注销，${LOGIN_HINT}`,
    SESSION_EXPIRED: `会话已过期，${LOGIN_HINT}`,
    AUTH_KEY_DUPLICATED: `同一个会话被两个进程同时使用，被 Telegram 一起踢掉，确认只剩一个 daemon 后${LOGIN_HINT}`,
    USER_DEACTIVATED: '这个 Telegram 账号已被注销',
    USER_DEACTIVATED_BAN: '这个 Telegram 账号已被封禁',
};

export function classify(error: unknown, intent: Intent): ToolError {
    return error instanceof PartiallyApplied ? error : classifyStep(error, intent);
}

/** 单步的错误；分步操作用它包进 PartiallyApplied。 */
export function classifyStep(error: unknown, intent: Intent): StepError {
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

    const flood = floodOf(error);

    if (flood !== null) {
        return new FloodWait(flood);
    }

    // mtcute 的单次请求超时（RpcCallOptions.timeout）以 400 TIMEOUT 返回，不是 Telegram 的拒绝。
    if (error.code === 400 && error.text === 'TIMEOUT') {
        const detail = '请求超时，没有收到 Telegram 的回应';

        return intent === 'read' ? new TelegramUnreachable({ detail }) : new OutcomeUnknown({ detail });
    }

    if (error.code >= 500) {
        return intent === 'read' ? new TelegramUnreachable({ detail: error.text }) : new OutcomeUnknown({ detail: error.text });
    }

    return new TelegramRejected({ code: error.text, detail: error.message });
}

export type ErrorBody = Readonly<{ code: string; message: string; retry_after_seconds?: number; applied?: readonly string[] }>;

export function errorBody(error: ToolError): ErrorBody {
    switch (error._tag) {
        case 'NotLoggedIn':
            return { code: 'NOT_LOGGED_IN', message: `未登录，${LOGIN_HINT}` };
        case 'InvalidInput':
            return { code: 'INVALID_INPUT', message: error.detail };
        case 'FloodWait':
            return {
                code: error.code ?? `FLOOD_WAIT_${error.seconds}`,
                message: error.code?.startsWith('SLOWMODE_WAIT_') === true ? `这个群开了慢速模式，${error.seconds} 秒后才能再发` : `Telegram 限流，${error.seconds} 秒后再试`,
                retry_after_seconds: error.seconds,
            };
        case 'TelegramRejected':
            return { code: error.code, message: KNOWN[error.code] ?? `Telegram 拒绝了这次请求${error.detail === '' ? '' : `：${error.detail}`}` };
        case 'TelegramUnreachable':
            return { code: 'TELEGRAM_UNREACHABLE', message: `连不上 Telegram，可以重试：${error.detail}` };
        case 'OutcomeUnknown':
            return { code: 'OUTCOME_UNKNOWN', message: `请求已发出但没收到结果，可能已经生效，先查一下再决定是否重发：${error.detail}` };
        case 'PartiallyApplied': {
            const cause = errorBody(error.cause);

            const result = error.cause._tag === 'OutcomeUnknown' ? '不确定有没有生效' : '没改成';

            return { ...cause, message: `${error.applied.join('、')} 已经改好，${error.failed} ${result}：${cause.message}`, applied: error.applied };
        }
    }
}
