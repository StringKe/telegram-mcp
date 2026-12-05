import type { InputPeerLike, Message, TelegramClient } from '@mtcute/bun';
import { Effect } from 'effect';
import { z } from 'zod';

import { parseChat, resolveChat } from '../chat.ts';
import { InvalidInput } from '../errors.ts';
import { findButton, type ButtonView, type MarkupView, type RawButton } from '../markup.ts';
import { chatArg, messageIdArg, respond, toId, topicIdArg, withChat, withTopics, type Register, type ToolContext } from './common.ts';
import { sendTarget } from './topics.ts';

export type PressOptions = Readonly<{
    confirmSharePhone: boolean;
    confirmSharePeers: boolean;
    location: Readonly<{ latitude: number; longitude: number }> | undefined;
    peers: readonly string[] | undefined;
}>;

/** 按下一个按钮要做的事；需要网络的由 press_button 执行，其余直接是结果。 */
export type PressPlan =
    | Readonly<{ do: 'callback'; data: Uint8Array }>
    | Readonly<{ do: 'game' }>
    | Readonly<{ do: 'password_required' }>
    | Readonly<{ do: 'text'; text: string }>
    | Readonly<{ do: 'phone' }>
    | Readonly<{ do: 'geo'; latitude: number; longitude: number }>
    | Readonly<{ do: 'peer'; buttonId: number; peers: readonly string[] }>
    | Readonly<{ do: 'info'; result: Readonly<Record<string, unknown>> }>;

const reject = (detail: string): InvalidInput => new InvalidInput({ detail });

/** 按钮视图加上调用参数，决定怎么按。纯函数，不碰网络，参数不够或不允许时返回 InvalidInput。 */
export function planPress(view: ButtonView, raw: RawButton, options: PressOptions): PressPlan | InvalidInput {
    const kind = view.kind;

    switch (kind) {
        case 'callback': {
            if (view.requires_password === true) {
                return { do: 'password_required' };
            }

            const type = raw.type;

            if (type._ !== 'inlineButtonTypeCallback') {
                return reject('这个按钮没有回调数据');
            }

            return { do: 'callback', data: type.data };
        }
        case 'game':
            return { do: 'game' };
        case 'url':
            return { do: 'info', result: { kind, action: 'url', url: view.url, note: '没有打开这个链接；确认过再让用户自己打开' } };
        case 'web_app':
            return { do: 'info', result: { kind, action: 'web_app', url: view.url, note: '小程序需要在 Telegram 客户端里打开，这里没有执行' } };
        case 'url_auth':
            return { do: 'info', result: { kind, action: 'url_auth', url: view.url, ...(view.fwd_text === undefined ? {} : { fwd_text: view.fwd_text }), note: '这个按钮会让网站拿到本人账号信息，不会自动授权，请用户在 Telegram 客户端里确认' } };
        case 'switch_inline':
            return { do: 'info', result: { kind, action: 'switch_inline', query: view.query ?? '', same_chat: view.same_chat ?? false, note: '要用这个 bot 的内联模式，调 inline_query（bot 填发这条消息的 bot），再用 send_inline_result 发出' } };
        case 'copy':
            return { do: 'info', result: { kind, action: 'copy', copy_text: view.copy_text ?? '' } };
        case 'user_profile':
            return { do: 'info', result: { kind, action: 'user_profile', user_id: view.user_id ?? null } };
        case 'pay':
            return reject('付款按钮不能在这里按，请在 Telegram 客户端里完成付款');
        case 'disabled':
            return reject('这个按钮是禁用的，按了也没有效果');
        case 'request_poll':
            return reject('这个按钮要求发一个投票，请用 send_poll 发送');
        case 'text':
            return { do: 'text', text: view.text };
        case 'request_phone':
            return options.confirmSharePhone
                ? { do: 'phone' }
                : reject('这个按钮要求把本人手机号发给对方。确认要分享后，带 confirm_share_phone: true 再按一次');
        case 'request_geo':
            return options.location === undefined ? reject('这个按钮要求发送位置，请传 location（latitude 与 longitude）') : { do: 'geo', ...options.location };
        case 'request_peer': {
            const peers = options.peers ?? [];
            const max = view.max_quantity ?? 1;

            if (peers.length === 0) {
                return reject(`这个按钮要求选择会话（类型 ${view.peer_type ?? '未知'}，最多 ${max} 个），请传 peers`);
            }

            if (peers.length > max) {
                return reject(`这个按钮最多选 ${max} 个会话，传了 ${peers.length} 个`);
            }

            if (!options.confirmSharePeers) {
                return reject(`这个按钮要求把所选会话的身份发给 bot（${peers.join('、')}）。请先把按钮文字和这些会话讲给用户确认，确认后带 confirm_share_peers: true 再按一次`);
            }

            return { do: 'peer', buttonId: view.button_id ?? 0, peers };
        }
        case 'unknown':
            return reject(`不认识的按钮类型${view.raw_type === undefined ? '' : `（${view.raw_type}）`}，没有按`);
    }
}

/** 按钮当前文字与调用方期望的不一致，说明键盘被改过。 */
export const staleButton = (view: ButtonView, expectText: string | undefined, markup: MarkupView): InvalidInput | undefined =>
    expectText === undefined || expectText === view.text ? undefined : reject(`按钮文字已经变成「${view.text}」，与期望的「${expectText}」不符，键盘可能被改过，没有按。当前键盘：${JSON.stringify(markup)}`);

const lookupProblem = (message: Message | null | undefined, row: number, col: number, id: string): InvalidInput | { view: ButtonView; raw: RawButton; markup: MarkupView } => {
    if (message === null || message === undefined) {
        return reject(`这个会话里没有 id 为 ${id} 的消息`);
    }

    const found = findButton(message, row, col);

    if (found.ok) {
        return { view: found.view, raw: found.button, markup: found.markup };
    }

    const latest = found.markup === undefined ? '' : `。当前键盘：${JSON.stringify(found.markup)}`;

    switch (found.reason) {
        case 'no_markup':
            return reject(`消息 ${id} 上没有按钮`);
        case 'not_keyboard':
            return reject(`消息 ${id} 的键盘不是按钮键盘（收起键盘或强制回复）${latest}`);
        case 'out_of_range':
            return reject(`消息 ${id} 上没有第 ${row} 行第 ${col} 列的按钮（都从 0 数起）${latest}`);
    }
};

async function resolvePeers(tg: TelegramClient, peers: readonly string[]) {
    const resolved = [];

    for (const chat of peers) {
        const ref = parseChat(chat);

        if ('_tag' in ref) {
            throw ref;
        }

        resolved.push(await tg.resolvePeer(await resolveChat(tg, ref)));
    }

    return resolved;
}

type PressArgs = Readonly<{
    id: string;
    row: number;
    col: number;
    expect_text: string | undefined;
    topic_id: string | undefined;
    reply: boolean | undefined;
    timeout_ms: number;
    options: PressOptions;
}>;

/** 取消息、核对按钮、决定并执行。 */
export async function runPress(context: ToolContext, tg: TelegramClient, peer: InputPeerLike, args: PressArgs) {
    const [message] = await tg.getMessages(peer, [toId(args.id)]);
    const found = lookupProblem(message, args.row, args.col, args.id);

    if (found instanceof InvalidInput) {
        throw found;
    }

    const stale = staleButton(found.view, args.expect_text, found.markup);

    if (stale !== undefined) {
        throw stale;
    }

    const plan = planPress(found.view, found.raw, args.options);

    if (plan instanceof InvalidInput) {
        throw plan;
    }

    return execute(context, tg, peer, message as Message, found.view, plan, args);
}

async function execute(context: ToolContext, tg: TelegramClient, peer: InputPeerLike, message: Message, view: ButtonView, plan: PressPlan, args: PressArgs) {
    const kind = view.kind;

    const sent = async (send: (target: Awaited<ReturnType<typeof sendTarget>>) => Promise<Message>) => {
        const reply = args.reply ?? message.chat.type !== 'user';
        const target = await sendTarget(context, tg, peer, args.topic_id, reply ? args.id : undefined);
        const [created] = await withTopics(context, tg, [await send(target)]);

        return { kind, action: 'sent', message: created };
    };

    switch (plan.do) {
        case 'info':
            return plan.result;
        case 'password_required':
            return { kind, action: 'password_required', note: '这个按钮要求输入 2FA 密码，这里不接收密码，请在 Telegram 客户端里按' };
        case 'callback': {
            const answer = await tg.getCallbackAnswer({ chatId: peer, message: toId(args.id), data: plan.data, timeout: args.timeout_ms });

            return { kind, action: 'callback', answer: { alert: answer.alert === true, message: answer.message ?? null, url: answer.url ?? null, native_ui: answer.nativeUi === true, cache_time: answer.cacheTime } };
        }
        case 'game': {
            // 游戏按钮的请求不带 data 字段（mtcute 的 getCallbackAnswer 必带 data），所以直接发 TL 请求
            const answer = await tg.call({ _: 'messages.getBotCallbackAnswer', peer: await tg.resolvePeer(peer), msgId: toId(args.id), game: true }, { timeout: args.timeout_ms, throw503: true });

            return { kind, action: 'game', url: answer.url ?? null };
        }
        case 'text':
            return sent((target) => tg.sendText(peer, plan.text, target));
        case 'phone': {
            const me = await tg.getMe();

            if (me.phoneNumber === null) {
                throw reject('本人账号没有可分享的手机号');
            }

            return sent((target) => tg.sendMedia(peer, { type: 'contact', phone: me.phoneNumber ?? '', firstName: me.firstName, ...(me.lastName === null ? {} : { lastName: me.lastName }) }, target));
        }
        case 'geo':
            return sent((target) => tg.sendMedia(peer, { type: 'geo', latitude: plan.latitude, longitude: plan.longitude }, target));
        case 'peer': {
            const requestedPeers = await resolvePeers(tg, plan.peers);

            tg.handleClientUpdate(await tg.call({ _: 'messages.sendBotRequestedPeer', peer: await tg.resolvePeer(peer), msgId: toId(args.id), buttonId: plan.buttonId, requestedPeers }));

            return { kind, action: 'peer_sent', peers: plan.peers.length };
        }
    }
}

export const registerButtonTools: Register = (server, context) => {
    server.registerTool(
        'press_button',
        {
            description:
                '按一条消息上的按钮（get_messages、get_history 等返回的 markup 里列出了按钮，row 与 col 都从 0 数起）。按下前会重新取这条消息，键盘被 bot 改过时用 expect_text 传按钮文字可以拒绝点错。按钮由 bot 定义，可能触发删除、付款前置、授权等副作用：按之前先把按钮文字和所在消息讲给用户确认，尤其是 danger 样式或含「删除」「确认」「购买」「重置」字样的按钮。callback 按钮向 bot 发回调并返回 bot 的应答（answer.message、alert、url），bot 不应答会超时；game 返回游戏链接；回复键盘的 text 按钮把按钮文字作为消息发出（reply 缺省群里回复挂键盘的那条，私聊不回复，开话题的群传 topic_id）。request_phone 按钮要求 confirm_share_phone: true 才会把本人手机号发给对方；request_geo 要传 location；request_peer 要传 peers，并且要先把按钮文字和要分享的会话逐一讲给用户确认，确认后带 confirm_share_peers: true（分享不能撤回）。url、web_app、url_auth、switch_inline、copy、user_profile 按钮不请求网络，只返回信息（url_auth 不会自动授权网站）；付款、禁用、发起投票的按钮拒绝；要输入 2FA 密码的按钮返回 password_required，密码不经过这里',
            inputSchema: z.object({
                chat: chatArg,
                message_id: messageIdArg,
                row: z.number().int().min(0).describe('按钮所在行，从 0 数起'),
                col: z.number().int().min(0).describe('按钮所在列，从 0 数起'),
                expect_text: z.string().optional().describe('按钮当前文字，与实际不符就拒绝并返回最新键盘'),
                topic_id: topicIdArg.optional().describe('仅 text、request_phone、request_geo 按钮发消息时用，发到这个话题'),
                reply: z.boolean().optional().describe('仅发消息的按钮用：是否回复挂键盘的那条消息；缺省群里回复，私聊不回复'),
                timeout_ms: z.number().int().min(1000).max(60000).default(10000).describe('callback 按钮等 bot 应答的毫秒数'),
                confirm_share_phone: z.boolean().optional().describe('request_phone 按钮：确认把本人手机号发给对方'),
                confirm_share_peers: z.boolean().optional().describe('request_peer 按钮：确认把 peers 里的会话分享给 bot（bot 会得知这些会话的身份，不能撤回）'),
                location: z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) }).optional().describe('request_geo 按钮：要发送的位置'),
                peers: z.array(chatArg).min(1).max(10).optional().describe('request_peer 按钮：要分享给 bot 的会话'),
            }),
        },
        async ({ chat, message_id, row, col, expect_text, topic_id, reply, timeout_ms, confirm_share_phone, confirm_share_peers, location, peers }) => {
            for (const item of peers ?? []) {
                const ref = parseChat(item);

                if ('_tag' in ref) {
                    return respond(Effect.fail(ref));
                }
            }

            return respond(
                withChat(context, 'write', chat, (tg, peer) =>
                    runPress(context, tg, peer, {
                        id: message_id,
                        row,
                        col,
                        expect_text,
                        topic_id,
                        reply,
                        timeout_ms,
                        options: { confirmSharePhone: confirm_share_phone === true, confirmSharePeers: confirm_share_peers === true, location, peers },
                    }),
                ),
            );
        },
    );
};
