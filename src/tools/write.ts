import type { InputPeerLike, InputText, Message, TelegramClient } from '@mtcute/bun';
import { Effect } from 'effect';
import { z } from 'zod';

import { parseChat, resolveChat } from '../chat.ts';
import { InvalidInput } from '../errors.ts';
import { prepareText, replaceInText, SOURCE_LIMIT, type Replacement } from '../rich-text.ts';
import { chatArg, messageIdArg, messageIdsArg, parseModeArg, respond, toId, topicIdArg, withChat, withTopics, type Register } from './common.ts';
import { effectId, keepLineBreaksArg, lineBreakProblem, scheduleArg, scheduleParams, silentArg } from './send-options.ts';
import { sendTarget } from './topics.ts';

const replacementsArg = z
    .array(z.object({ find: z.string().min(1).describe('原消息里要换掉的文字或链接地址'), replace: z.string().describe('换成什么，空串表示删掉') }))
    .min(1)
    .max(20);

export const registerWriteTools: Register = (server, context) => {
    server.registerTool(
        'send_message',
        {
            description:
                '以本人账号发一条文本消息，返回发出的消息。对方看到的就是本人发的，发之前确认内容与会话。富文本用 parse_mode（粗体、链接、引用、剧透、会员表情等）。开了话题的群里传 topic_id 发到这个话题；同时传 reply_to_id 时回复那条消息，它必须在这个话题里。传 schedule 时成为定时消息，到点才发，返回的消息带 scheduled: true，用 list_scheduled、delete_scheduled 管理',
            inputSchema: z.object({
                chat: chatArg,
                text: z.string().min(1).max(SOURCE_LIMIT).describe('消息文本，去掉格式标记后最多 4096 字'),
                topic_id: topicIdArg.optional().describe('发到这个话题'),
                reply_to_id: messageIdArg.optional().describe('回复这条消息'),
                quote: z.string().min(1).max(1024).optional().describe('回复时引用对方原文里的一段，必须和原文一字不差；要同时传 reply_to_id'),
                parse_mode: parseModeArg,
                keep_line_breaks: keepLineBreaksArg,
                silent: silentArg,
                link_preview: z.boolean().default(true).describe('是否显示链接预览'),
                link_preview_above: z.boolean().default(false).describe('链接预览显示在文字上方'),
                schedule: scheduleArg.optional(),
                effect: z.string().min(1).optional().describe('消息特效，传对应的 emoji（如 🎉 👍 ❤️ 🔥 💩 👎），只能用在私聊里'),
            }),
        },
        async ({ chat, text, topic_id, reply_to_id, quote, parse_mode, keep_line_breaks, silent, link_preview, link_preview_above, schedule, effect }) => {
            const timing = scheduleParams(schedule);

            if (timing instanceof InvalidInput) {
                return respond(Effect.fail(timing));
            }

            const problem = lineBreakProblem(text, keep_line_breaks) ?? (quote !== undefined && reply_to_id === undefined ? new InvalidInput({ detail: 'quote 要和 reply_to_id 一起传' }) : undefined);

            if (problem !== undefined) {
                return respond(Effect.fail(problem));
            }

            const content = prepareText(text, parse_mode);

            if (content instanceof InvalidInput) {
                return respond(Effect.fail(content));
            }

            return respond(
                withChat(context, 'write', chat, async (tg, peer) => {
                    const target = await sendTarget(context, tg, peer, topic_id, reply_to_id);
                    const sent = await tg.sendText(peer, content, {
                        silent,
                        disableWebPreview: !link_preview,
                        invertMedia: link_preview_above,
                        ...target,
                        ...timing,
                        ...(quote === undefined ? {} : { quote: { text: quote } }),
                        ...(effect === undefined ? {} : { effect: await effectId(tg, effect) }),
                    });
                    const [view] = await withTopics(context, tg, [sent]);

                    return view;
                }),
            );
        },
    );

    server.registerTool(
        'edit_message',
        {
            description:
                '改一条自己发的已发出消息的文本，或媒体消息的说明文字，返回改后的消息；还没发出的定时消息不能用它改。两种改法二选一：text 整条换成新内容（格式按 parse_mode）；replace 只把原消息里的指定文字或链接地址换掉，其余文字、emoji、换行和格式原样保留，改旧帖里的链接用这个',
            inputSchema: z.object({
                chat: chatArg,
                id: messageIdArg,
                text: z.string().min(1).max(SOURCE_LIMIT).optional().describe('新的完整文本，去掉格式标记后最多 4096 字（媒体说明普通账号 1024 字）'),
                replace: replacementsArg.optional().describe('逐项替换：正文里每处 find 都换成 replace，链接背后的地址里出现的也换；find 一处都没有时报错'),
                parse_mode: parseModeArg.describe('text 的格式，replace 时不用'),
                keep_line_breaks: keepLineBreaksArg,
                link_preview: z.boolean().optional().describe('是否显示链接预览；不传时 text 改法显示，replace 改法保持原样'),
                link_preview_above: z.boolean().optional().describe('链接预览或媒体显示在文字上方；不传时保持原样'),
            }),
        },
        async ({ chat, id, text, replace, parse_mode, keep_line_breaks, link_preview, link_preview_above }) => {
            if ((text === undefined) === (replace === undefined)) {
                return respond(Effect.fail(new InvalidInput({ detail: 'text 与 replace 要传且只传一个' })));
            }

            const problem = lineBreakProblem(text, keep_line_breaks);

            if (problem !== undefined) {
                return respond(Effect.fail(problem));
            }

            const content = text === undefined ? undefined : prepareText(text, parse_mode);

            if (content instanceof InvalidInput) {
                return respond(Effect.fail(content));
            }

            return respond(
                withChat(context, 'write', chat, async (tg, peer) => {
                    const original = await ownMessage(tg, peer, id);
                    const next = content === undefined ? replacedText(original, replace ?? []) : { content, preview: true };
                    const preview = link_preview ?? next.preview;
                    // 不传 invertMedia 时 Telegram 会把「预览在上方」清掉，所以默认带上原消息的设置。
                    const above = link_preview_above ?? original.invertMedia;
                    const [edited] = await withTopics(context, tg, [await tg.editMessage({ chatId: peer, message: toId(id), text: next.content, disableWebPreview: !preview, invertMedia: above })]);

                    return edited;
                }),
            );
        },
    );

    server.registerTool(
        'list_scheduled',
        { description: '一个会话里还没发出的定时消息，按发送时刻先后排；每条的 date 是预定的发送时刻', inputSchema: z.object({ chat: chatArg }) },
        async ({ chat }) =>
            respond(
                withChat(context, 'read', chat, async (tg, peer) => {
                    const messages = (await tg.getAllScheduledMessages(peer)).toSorted((a, b) => a.date.getTime() - b.date.getTime());

                    return { messages: await withTopics(context, tg, messages) };
                }),
            ),
    );

    server.registerTool(
        'delete_scheduled',
        { description: '取消定时消息，id 来自 list_scheduled 或定时发送的返回值；调用前必须先得到用户确认', inputSchema: z.object({ chat: chatArg, ids: messageIdsArg }) },
        async ({ chat, ids }) =>
            respond(
                withChat(context, 'write', chat, async (tg, peer) => {
                    await tg.deleteScheduledMessages(peer, ids.map(toId));

                    return { deleted_ids: ids };
                }),
            ),
    );

    server.registerTool(
        'delete_messages',
        {
            description: '删除消息。revoke 为 true 时对所有人删除（默认），false 只从自己这边删。还没发出的定时消息用 delete_scheduled',
            inputSchema: z.object({ chat: chatArg, ids: messageIdsArg, revoke: z.boolean().default(true).describe('对所有人删除') }),
        },
        async ({ chat, ids, revoke }) =>
            respond(
                withChat(context, 'write', chat, async (tg, peer) => {
                    await tg.deleteMessagesById(peer, ids.map(toId), { revoke });

                    return { deleted_ids: ids };
                }),
            ),
    );

    server.registerTool(
        'forward_messages',
        {
            description: '把一个会话里的消息转发到另一个会话（带原作者署名），返回目标会话里新产生的消息',
            inputSchema: z.object({ from_chat: chatArg.describe('来源会话'), ids: messageIdsArg, to_chat: chatArg.describe('目标会话') }),
        },
        async ({ from_chat, ids, to_chat }) => {
            const source = parseChat(from_chat);

            if ('_tag' in source) {
                return respond(Effect.fail(source));
            }

            return respond(
                withChat(context, 'write', to_chat, async (tg, target) => {
                    const forwarded = await tg.forwardMessagesById({ toChatId: target, fromChatId: await resolveChat(tg, source), messages: ids.map(toId) });

                    return { messages: await withTopics(context, tg, forwarded) };
                }),
            );
        },
    );

    server.registerTool('mark_read', { description: '把一个会话标成已读（含 @ 提及）', inputSchema: z.object({ chat: chatArg }) }, async ({ chat }) =>
        respond(
            withChat(context, 'write', chat, async (tg, peer) => {
                await tg.readHistory(peer, { clearMentions: true });

                return { ok: true };
            }),
        ),
    );

    server.registerTool(
        'send_reaction',
        { description: '给一条消息加表情回应，emoji 传空字符串表示撤掉自己的回应', inputSchema: z.object({ chat: chatArg, id: messageIdArg, emoji: z.string().describe('一个 emoji 字符') }) },
        async ({ chat, id, emoji }) =>
            respond(
                withChat(context, 'write', chat, async (tg, peer) => {
                    await tg.sendReaction({ chatId: peer, message: toId(id), emoji: emoji === '' ? null : emoji });

                    return { ok: true };
                }),
            ),
    );

    server.registerTool(
        'pin_message',
        { description: '置顶一条消息，unpin 为 true 时取消置顶', inputSchema: z.object({ chat: chatArg, id: messageIdArg, unpin: z.boolean().default(false).describe('取消置顶') }) },
        async ({ chat, id, unpin }) =>
            respond(
                withChat(context, 'write', chat, async (tg, peer) => {
                    await (unpin ? tg.unpinMessage({ chatId: peer, message: toId(id) }) : tg.pinMessage({ chatId: peer, message: toId(id) }));

                    return { ok: true, pinned: !unpin };
                }),
            ),
    );
};

async function ownMessage(tg: TelegramClient, peer: InputPeerLike, id: string): Promise<Message> {
    const [message] = await tg.getMessages(peer, [toId(id)]);

    if (message === null || message === undefined) {
        throw new InvalidInput({ detail: `这个会话里没有 id 为 ${id} 的消息` });
    }

    return message;
}

/** 在原消息的文字和格式上做替换；链接预览默认保持原来的状态。 */
function replacedText(message: Message, replacements: readonly Replacement[]): { content: InputText; preview: boolean } {
    const outcome = replaceInText(message.textWithEntities, replacements);

    if (outcome instanceof InvalidInput) {
        throw outcome;
    }

    return { content: outcome.text, preview: message.media?.type === 'webpage' };
}
