import type { Message, tl } from '@mtcute/bun';

/**
 * 消息上的按钮键盘。mtcute 0.32 的 message.markup.buttons 里是原始 TL 按钮：
 * 回复键盘 {_:'keyboardButton', text, style?, type}，内联键盘 {_:'keyboardInlineButton', text, style?, type}，
 * 按钮种类要读嵌套的 type._，回调数据是 Uint8Array。
 */

export type ButtonKind =
    | 'text'
    | 'request_phone'
    | 'request_geo'
    | 'request_poll'
    | 'request_peer'
    | 'web_app'
    | 'url'
    | 'url_auth'
    | 'callback'
    | 'game'
    | 'pay'
    | 'switch_inline'
    | 'user_profile'
    | 'copy'
    | 'disabled'
    | 'unknown';

export type ButtonStyle = 'primary' | 'danger' | 'success';

export type ButtonView = Readonly<{
    row: number;
    col: number;
    text: string;
    kind: ButtonKind;
    style?: ButtonStyle;
    url?: string;
    /** callback：回调数据的 base64，按下时用它。 */
    data_base64?: string;
    /** callback：数据恰好是合法 UTF-8 时给出可读文本，仅供阅读。 */
    data_text?: string;
    requires_password?: true;
    button_id?: number;
    fwd_text?: string;
    query?: string;
    same_chat?: boolean;
    peer_types?: readonly string[];
    user_id?: string;
    copy_text?: string;
    quiz?: boolean;
    max_quantity?: number;
    peer_type?: string;
    /** unknown：原样的 TL 类型名。 */
    raw_type?: string;
}>;

export type MarkupView = Readonly<
    | { type: 'inline'; rows: readonly (readonly ButtonView[])[] }
    | { type: 'reply'; rows: readonly (readonly ButtonView[])[]; resize?: true; single_use?: true; selective?: true; persistent?: true; placeholder?: string }
    | { type: 'reply_hide'; selective?: true }
    | { type: 'force_reply'; single_use?: true; selective?: true; placeholder?: string }
>;

export type RawButton = tl.TypeKeyboardButton | tl.TypeKeyboardInlineButton;

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** 字节恰好是合法 UTF-8 时返回文本，否则 undefined。 */
export function utf8Text(bytes: Uint8Array): string | undefined {
    try {
        return utf8.decode(bytes);
    } catch {
        return undefined;
    }
}

export const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');

const flag = (value: boolean | undefined): true | undefined => (value === true ? true : undefined);

function styleOf(style: tl.TypeKeyboardButtonStyle | undefined): ButtonStyle | undefined {
    if (style === undefined || style === null) {
        return undefined;
    }

    if (style.bgDanger === true) {
        return 'danger';
    }

    if (style.bgSuccess === true) {
        return 'success';
    }

    return style.bgPrimary === true ? 'primary' : undefined;
}

type Detail = Partial<Omit<ButtonView, 'row' | 'col' | 'text' | 'style'>> & { kind: ButtonKind };

/** 值是 undefined 的键整个去掉，保证 JSON 干净。 */
function compact(value: { kind: ButtonKind } & { [key: string]: unknown }): Detail {
    return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as Detail;
}

function inputUserId(user: tl.TypeInputUser): string | undefined {
    return 'userId' in user && typeof user.userId === 'number' ? String(user.userId) : undefined;
}

/** 按钮 type 的种类与附带字段；TL 里将来新增的类型落到 unknown，不抛错。 */
export function describeType(type: tl.TypeButtonType | tl.TypeInlineButtonType): Detail {
    switch (type._) {
        case 'buttonTypeDefault':
            return { kind: 'text' };
        case 'buttonTypeRequestPhone':
            return { kind: 'request_phone' };
        case 'buttonTypeRequestGeoLocation':
            return { kind: 'request_geo' };
        case 'buttonTypeRequestPoll':
            return { kind: 'request_poll', ...(type.quiz === undefined ? {} : { quiz: type.quiz }) };
        case 'buttonTypeRequestPeer':
        case 'inputButtonTypeRequestPeer':
            return { kind: 'request_peer', button_id: type.buttonId, max_quantity: type.maxQuantity, peer_type: type.peerType._ };
        case 'buttonTypeSimpleWebView':
        case 'inlineButtonTypeWebView':
            return { kind: 'web_app', url: type.url };
        case 'inlineButtonTypeUrl':
            return { kind: 'url', url: type.url };
        case 'inlineButtonTypeUrlAuth':
            return compact({ kind: 'url_auth' as const, url: type.url, button_id: type.buttonId, fwd_text: type.fwdText });
        case 'inputInlineButtonTypeUrlAuth':
            return compact({ kind: 'url_auth' as const, url: type.url, fwd_text: type.fwdText });
        case 'inlineButtonTypeCallback': {
            const text = utf8Text(type.data);

            return compact({ kind: 'callback' as const, data_base64: toBase64(type.data), data_text: text, requires_password: flag(type.requiresPassword) });
        }
        case 'inlineButtonTypeGame':
            return { kind: 'game' };
        case 'inlineButtonTypeBuy':
            return { kind: 'pay' };
        case 'inlineButtonTypeSwitchInline':
            return compact({ kind: 'switch_inline' as const, query: type.query, same_chat: type.samePeer === true, peer_types: type.peerTypes?.map((item) => item._) });
        case 'inlineButtonTypeUserProfile':
            return { kind: 'user_profile', user_id: String(type.userId) };
        case 'inputInlineButtonTypeUserProfile':
            return compact({ kind: 'user_profile' as const, user_id: inputUserId(type.userId) });
        case 'inlineButtonTypeCopy':
            return { kind: 'copy', copy_text: type.copyText };
        case 'inlineButtonTypeDisabled':
            return { kind: 'disabled' };
        default:
            return { kind: 'unknown', raw_type: (type as { _?: unknown })._ === undefined ? 'unknown' : String((type as { _: unknown })._) };
    }
}

/** 一个原始按钮转成视图；形状不认得时 kind 为 unknown，text 尽量保留。 */
export function toButton(button: RawButton, row: number, col: number): ButtonView {
    const raw = button as { text?: unknown; style?: tl.TypeKeyboardButtonStyle; type?: tl.TypeButtonType | tl.TypeInlineButtonType };
    const text = typeof raw.text === 'string' ? raw.text : '';
    const detail = raw.type === undefined || raw.type === null ? ({ kind: 'unknown', raw_type: String((button as { _?: unknown })._ ?? 'unknown') } as const) : describeType(raw.type);
    const style = styleOf(raw.style);

    return { row, col, text, ...(style === undefined ? {} : { style }), ...detail };
}

function toRows(rows: readonly (readonly RawButton[])[]): ButtonView[][] {
    return rows.map((buttons, row) => buttons.map((button, col) => toButton(button, row, col)));
}

type LiveMarkup = NonNullable<Message['markup']>;

export function viewOfMarkup(markup: LiveMarkup): MarkupView {
    switch (markup.type) {
        case 'inline':
            return { type: 'inline', rows: toRows(markup.buttons) };
        case 'reply': {
            const placeholder = markup.placeholder;

            return {
                type: 'reply',
                rows: toRows(markup.buttons),
                ...(flag(markup.resize) === undefined ? {} : { resize: true as const }),
                ...(flag(markup.singleUse) === undefined ? {} : { single_use: true as const }),
                ...(flag(markup.selective) === undefined ? {} : { selective: true as const }),
                ...(flag(markup.persistent) === undefined ? {} : { persistent: true as const }),
                ...(placeholder === undefined || placeholder === '' ? {} : { placeholder }),
            };
        }
        case 'reply_hide':
            return { type: 'reply_hide', ...(flag(markup.selective) === undefined ? {} : { selective: true as const }) };
        case 'force_reply':
            return {
                type: 'force_reply',
                ...(flag(markup.singleUse) === undefined ? {} : { single_use: true as const }),
                ...(flag(markup.selective) === undefined ? {} : { selective: true as const }),
                ...(markup.placeholder === undefined || markup.placeholder === '' ? {} : { placeholder: markup.placeholder }),
            };
    }
}

/** 消息上的键盘视图；没有键盘（或是服务消息）时 undefined，调用方据此省略字段。 */
export function toMarkup(message: Message): MarkupView | undefined {
    const markup = message.markup;

    return markup === null || markup === undefined ? undefined : viewOfMarkup(markup);
}

export type ButtonLookup =
    | Readonly<{ ok: true; markupType: 'inline' | 'reply'; button: RawButton; view: ButtonView; markup: MarkupView }>
    | Readonly<{ ok: false; reason: 'no_markup' | 'not_keyboard' | 'out_of_range'; markup?: MarkupView }>;

/** 按 (row, col)（都从 0 数起）在活的消息上找按钮。 */
export function findButton(message: Message, row: number, col: number): ButtonLookup {
    const markup = message.markup;

    if (markup === null || markup === undefined) {
        return { ok: false, reason: 'no_markup' };
    }

    if (markup.type !== 'inline' && markup.type !== 'reply') {
        return { ok: false, reason: 'not_keyboard', markup: viewOfMarkup(markup) };
    }

    const rows: readonly (readonly RawButton[])[] = markup.buttons;
    const button = rows[row]?.[col];

    if (button === undefined) {
        return { ok: false, reason: 'out_of_range', markup: viewOfMarkup(markup) };
    }

    return { ok: true, markupType: markup.type, button, view: toButton(button, row, col), markup: viewOfMarkup(markup) };
}

/** watch 提示用：按钮总数，没有键盘是 0。 */
export function buttonCount(view: MarkupView | undefined): number {
    return view === undefined || !('rows' in view) ? 0 : view.rows.reduce((sum, row) => sum + row.length, 0);
}
