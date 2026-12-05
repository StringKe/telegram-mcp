import { Long, Message, PeersIndex, type tl, type TelegramClient } from '@mtcute/bun';
import { Effect } from 'effect';
import { z } from 'zod';

import { parseChat, resolveChat } from '../chat.ts';
import { InvalidInput } from '../errors.ts';
import { chatArg, messageIdArg, respond, topicIdArg, withChat, withTopics, type Register } from './common.ts';
import { silentArg } from './send-options.ts';
import { sendTarget, type SendTarget } from './topics.ts';

export type InlineResultView = Readonly<{ id: string; type: string; title: string | null; description: string | null; url: string | null; text: string | null }>;

const PREVIEW_LIMIT = 200;

const preview = (text: string): string => (text.length > PREVIEW_LIMIT ? `${text.slice(0, PREVIEW_LIMIT)}…` : text);

/** 选中这条结果会发出的文字；媒体结果可能没有。 */
function resultText(message: tl.TypeBotInlineMessage | undefined): string | null {
    if (message === undefined || !('message' in message) || typeof message.message !== 'string' || message.message === '') {
        return null;
    }

    return preview(message.message);
}

export function toInlineResult(result: tl.TypeBotInlineResult): InlineResultView {
    return {
        id: result.id,
        type: result.type,
        title: result.title ?? null,
        description: result.description ?? null,
        url: result._ === 'botInlineResult' ? (result.url ?? null) : null,
        text: resultText(result.sendMessage),
    };
}

export function toInlineResults(answer: tl.messages.TypeBotResults) {
    return {
        query_id: answer.queryId.toString(),
        next_offset: answer.nextOffset ?? null,
        gallery: answer.gallery === true,
        ...(answer.switchPm === undefined ? {} : { switch_pm: { text: answer.switchPm.text, start_param: answer.switchPm.startParam } }),
        results: answer.results.map(toInlineResult),
    };
}

/** 按 updateMessageID 的 randomId 找本次发出的消息；不是整包 updates（如 updateShortSentMessage）、没有对应 randomId 或找不到时 null，不猜别的消息。 */
export function messageFromUpdates(updates: tl.TypeUpdates, randomId: Long): Message | null {
    if (updates._ !== 'updates' && updates._ !== 'updatesCombined') {
        return null;
    }

    const ourId = updates.updates.find((update) => update._ === 'updateMessageID' && update.randomId.eq(randomId));

    if (ourId?._ !== 'updateMessageID') {
        return null;
    }

    for (const update of updates.updates) {
        if (update._ !== 'updateNewMessage' && update._ !== 'updateNewChannelMessage' && update._ !== 'updateNewScheduledMessage') {
            continue;
        }

        if (update.message.id === ourId.id) {
            return new Message(update.message, PeersIndex.from(updates), update._ === 'updateNewScheduledMessage');
        }
    }

    return null;
}

/** sendTarget 给出的 replyTo 与 threadId 转成 TL 的回复头；发到话题时回复头指向话题。 */
export function replyHeader(target: SendTarget): tl.TypeInputReplyTo | undefined {
    const root = target.replyTo ?? target.threadId;

    if (root === undefined) {
        return undefined;
    }

    return { _: 'inputReplyToMessage', replyToMsgId: root, ...(target.threadId === undefined ? {} : { topMsgId: target.threadId }) };
}

export function randomId(): Long {
    const [high = 0, low = 0] = crypto.getRandomValues(new Int32Array(2));

    return Long.fromBits(low, high, false);
}

const QUERY_ID = /^-?\d+$/;

export function parseQueryId(value: string): Long | InvalidInput {
    return QUERY_ID.test(value) ? Long.fromString(value) : new InvalidInput({ detail: 'query_id 是 inline_query 返回的数字字符串' });
}

async function resolveBot(tg: TelegramClient, bot: string) {
    const ref = parseChat(bot);

    if ('_tag' in ref) {
        throw ref;
    }

    return tg.resolveUser(await resolveChat(tg, ref));
}

const botArg = z.string().min(1).describe('bot 的 @用户名（或 t.me 链接、数字 id）');

export const registerInlineTools: Register = (server, context) => {
    server.registerTool(
        'inline_query',
        {
            description:
                '以本人账号向一个 bot 发内联查询（相当于在输入框里打「@bot 查询词」），返回 query_id 与候选结果（id、type、title、description、url、选中后会发出的文字 text）和翻页用的 next_offset。bot 会看到查询词与 chat。不会发出任何消息；挑好结果后用 send_inline_result 发到 chat。switch_inline 按钮的落地也用它',
            inputSchema: z.object({
                chat: chatArg.describe('结果打算发到的会话，部分 bot 按会话类型返回不同结果'),
                bot: botArg,
                query: z.string().max(512).default('').describe('查询词，可以为空串'),
                offset: z.string().default('').describe('翻页偏移，用上一页的 next_offset，第一页留空'),
            }),
        },
        async ({ chat, bot, query, offset }) =>
            respond(
                withChat(context, 'read', chat, async (tg, peer) => {
                    const answer = await tg.call({ _: 'messages.getInlineBotResults', bot: await resolveBot(tg, bot), peer: await tg.resolvePeer(peer), query, offset });

                    return toInlineResults(answer);
                }),
            ),
    );

    server.registerTool(
        'send_inline_result',
        {
            description:
                '把 inline_query 的一条结果发到会话里，返回发出的消息。以本人账号发出，消息会带「via @bot」，hide_via 可隐藏（只对个别 bot 有效）。query_id 有时效，过期（QUERY_ID_INVALID）要重新 inline_query。开了话题的群里传 topic_id；同时传 reply_to_id 时回复那条消息，它必须在这个话题里',
            inputSchema: z.object({
                chat: chatArg,
                query_id: z.string().min(1).describe('inline_query 返回的 query_id（字符串）'),
                result_id: z.string().min(1).describe('inline_query 结果里的 id'),
                topic_id: topicIdArg.optional().describe('发到这个话题'),
                reply_to_id: messageIdArg.optional().describe('回复这条消息'),
                silent: silentArg,
                hide_via: z.boolean().default(false).describe('隐藏「via @bot」'),
            }),
        },
        async ({ chat, query_id, result_id, topic_id, reply_to_id, silent, hide_via }) => {
            const queryId = parseQueryId(query_id);

            if (queryId instanceof InvalidInput) {
                return respond(Effect.fail(queryId));
            }

            return respond(
                withChat(context, 'write', chat, async (tg, peer) => {
                    const target = await sendTarget(context, tg, peer, topic_id, reply_to_id);
                    const id = randomId();
                    const replyTo = replyHeader(target);
                    const updates = await tg.call({
                        _: 'messages.sendInlineBotResult',
                        peer: await tg.resolvePeer(peer),
                        randomId: id,
                        queryId,
                        id: result_id,
                        ...(silent ? { silent: true } : {}),
                        ...(hide_via ? { hideVia: true } : {}),
                        ...(replyTo === undefined ? {} : { replyTo }),
                    });

                    tg.handleClientUpdate(updates);

                    const sent = messageFromUpdates(updates, id);

                    if (sent === null) {
                        return { sent: true, message: null, note: 'Telegram 没有返回发出的消息内容，用 get_history 查看' };
                    }

                    const [view] = await withTopics(context, tg, [sent]);

                    return { sent: true, message: view };
                }),
            );
        },
    );

    server.registerTool(
        'start_bot',
        {
            description:
                '以本人账号向一个 bot 发 /start（相当于点 bot 页面上的「开始」，或打开 t.me/bot?start=参数 的深链接），在和这个 bot 的私聊里发出一条 /start 消息。start_param 是深链接里的参数，不传就是普通 /start。发的是真实消息，bot 可能据此建立订阅、绑定账号等；返回发出的消息，之后用 get_new_messages 或 get_history 看 bot 的回复',
            inputSchema: z.object({
                bot: botArg,
                start_param: z
                    .string()
                    .regex(/^[A-Za-z0-9_-]{1,64}$/, 'start_param 只能含字母、数字、下划线、连字符，最多 64 个')
                    .optional()
                    .describe('深链接的 start 参数'),
            }),
        },
        async ({ bot, start_param }) => {
            const ref = parseChat(bot);

            if ('_tag' in ref) {
                return respond(Effect.fail(ref));
            }

            return respond(
                withChat(context, 'write', bot, async (tg, peer) => {
                    const id = randomId();
                    const updates = await tg.call({ _: 'messages.startBot', bot: await tg.resolveUser(peer), peer: await tg.resolvePeer(peer), randomId: id, startParam: start_param ?? '' });

                    tg.handleClientUpdate(updates);

                    const sent = messageFromUpdates(updates, id);

                    if (sent === null) {
                        return { started: true, message: null };
                    }

                    const [view] = await withTopics(context, tg, [sent]);

                    return { started: true, message: view };
                }),
            );
        },
    );
};
