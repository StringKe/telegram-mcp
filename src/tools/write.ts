import { html, md, type InputText } from '@mtcute/bun';
import { Effect } from 'effect';
import { z } from 'zod';

import { parseChat, resolveChat } from '../chat.ts';
import { InvalidInput } from '../errors.ts';
import { manualBreak } from '../line-breaks.ts';
import { chatArg, messageIdArg, messageIdsArg, parseModeArg, respond, toId, topicIdArg, withChat, withTopics, type Register } from './common.ts';
import { sendTarget } from './topics.ts';

export function toText(text: string, mode: 'plain' | 'markdown' | 'html'): InputText {
    switch (mode) {
        case 'plain':
            return text;
        case 'markdown':
            return md(text);
        case 'html':
            return html(text);
    }
}

export const registerWriteTools: Register = (server, context) => {
    server.registerTool(
        'send_message',
        {
            description: '以本人账号发一条文本消息，返回发出的消息。对方看到的就是本人发的，发之前确认内容与会话。开了话题的群里传 topic_id 发到这个话题；同时传 reply_to_id 时回复那条消息，它必须在这个话题里',
            inputSchema: z.object({
                chat: chatArg,
                text: z.string().min(1).max(4096).describe('消息文本'),
                topic_id: topicIdArg.optional().describe('发到这个话题'),
                reply_to_id: messageIdArg.optional().describe('回复这条消息'),
                parse_mode: parseModeArg,
                silent: z.boolean().default(false).describe('静默发送，对方不响提示音'),
                link_preview: z.boolean().default(true).describe('是否显示链接预览'),
            }),
        },
        async ({ chat, text, topic_id, reply_to_id, parse_mode, silent, link_preview }) => {
            const problem = manualBreak(text);

            if (problem !== undefined) {
                return respond(Effect.fail(new InvalidInput({ detail: problem })));
            }

            return respond(
                withChat(context, 'write', chat, async (tg, peer) => {
                    const target = await sendTarget(context, tg, peer, topic_id, reply_to_id);
                    const [sent] = await withTopics(context, tg, [await tg.sendText(peer, toText(text, parse_mode), { silent, disableWebPreview: !link_preview, ...target })]);

                    return sent;
                }),
            );
        },
    );

    server.registerTool(
        'edit_message',
        {
            description: '改一条自己发的消息的文本，返回改后的消息',
            inputSchema: z.object({ chat: chatArg, id: messageIdArg, text: z.string().min(1).max(4096).describe('新的文本'), parse_mode: parseModeArg }),
        },
        async ({ chat, id, text, parse_mode }) => {
            const problem = manualBreak(text);

            if (problem !== undefined) {
                return respond(Effect.fail(new InvalidInput({ detail: problem })));
            }

            return respond(
                withChat(context, 'write', chat, async (tg, peer) => {
                    const [edited] = await withTopics(context, tg, [await tg.editMessage({ chatId: peer, message: toId(id), text: toText(text, parse_mode) })]);

                    return edited;
                }),
            );
        },
    );

    server.registerTool(
        'delete_messages',
        {
            description: '删除消息。revoke 为 true 时对所有人删除（默认），false 只从自己这边删',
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
