import type { Message, TelegramClient } from '@mtcute/bun';
import { Effect } from 'effect';
import { z } from 'zod';

import { parseChat } from '../chat.ts';
import { InvalidInput } from '../errors.ts';
import { folderMatchers, hasUnread, toDialog, type DialogView } from '../format.ts';
import { toHtml } from '../rich-text.ts';
import type { NamedMessage } from '../topics.ts';
import { chatArg, chatIdOf, limitArg, messageIdArg, messageIdsArg, respond, toId, topicIdArg, withChat, withTopics, type Register, type ToolContext } from './common.ts';
import { forumId } from './topics.ts';

const MESSAGE_FIELDS = '有 id、发送者、时刻（UTC）、文本、回复的消息 id、转发来源、媒体类型与文件名大小、是否编辑过、是否我发的，开了话题的群里另有话题 id（topic_id）与话题名（topic_name）';

export const registerReadTools: Register = (server, context) => {
    server.registerTool(
        'get_me',
        { description: '当前登录的 Telegram 账号：id、显示名、用户名、手机号、是否 Premium', inputSchema: z.object({}) },
        async () =>
            respond(
                context.session.call('read', async (tg) => {
                    const me = await tg.getMe();

                    return { id: String(me.id), name: me.displayName, username: me.username, phone: me.phoneNumber, is_premium: me.isPremium };
                }),
            ),
    );

    server.registerTool(
        'list_dialogs',
        {
            description:
                '会话列表，按最近消息从新到旧，含归档。每项有类型（private 私聊、bot 机器人、group 群、supergroup 超级群、channel 频道）、标题、用户名、未读数、最后一条消息摘要与时刻、是否置顶、是否静音与静音到何时（UTC）、是否归档、所在文件夹的 id（folder_ids，对应 list_folders）',
            inputSchema: z.object({
                limit: limitArg(50, 500),
                unread_only: z.boolean().default(false).describe('只要有未读的会话'),
                folder: z.union([z.string(), z.number().int()]).optional().describe('文件夹的 id 或名称，不传就是全部会话'),
            }),
        },
        async ({ limit, unread_only, folder }) =>
            respond(
                context.session.call('read', async (tg) => {
                    const dialogs: DialogView[] = [];
                    const folders = folderMatchers((await tg.getFolders()).filters);

                    for await (const dialog of tg.iterDialogs({ archived: 'keep', ...(folder === undefined ? {} : { folder }), ...(unread_only ? {} : { limit }) })) {
                        if (unread_only && !hasUnread(dialog)) {
                            continue;
                        }

                        dialogs.push(toDialog(dialog, folders));

                        if (dialogs.length >= limit) {
                            break;
                        }
                    }

                    return { dialogs };
                }),
            ),
    );

    server.registerTool(
        'get_history',
        {
            description: `一个会话的历史消息，按时间从新到旧。每条${MESSAGE_FIELDS}。传 topic_id 只要这个话题里的消息。翻更早的页传 before_id 为上一页最小的 id`,
            inputSchema: z.object({
                chat: chatArg,
                topic_id: topicIdArg.optional(),
                limit: limitArg(30, 100),
                before_id: messageIdArg.optional().describe('只要 id 小于它的消息'),
                after_id: messageIdArg.optional().describe('只要 id 大于它的消息'),
                text_format: textFormatArg,
            }),
        },
        async ({ chat, topic_id, limit, before_id, after_id, text_format }) =>
            respond(
                withChat(context, 'read', chat, async (tg, peer) => {
                    const after = after_id === undefined ? {} : { minId: toId(after_id) };

                    if (topic_id === undefined) {
                        return { messages: await readable(context, tg, await tg.getHistory(peer, { limit, ...after, ...(before_id === undefined ? {} : { maxId: toId(before_id) }) }), text_format) };
                    }

                    await forumId(tg, peer);
                    // 按话题取走 messages.search，它的 max_id 不按 id 截断，翻页用 offset_id。
                    const messages = await tg.searchMessages({ chatId: peer, threadId: Number(topic_id), limit, ...after, ...(before_id === undefined ? {} : { offset: toId(before_id) }) });

                    return { messages: await readable(context, tg, messages, text_format) };
                }),
            ),
    );

    server.registerTool(
        'get_messages',
        { description: '按 id 取一个会话里的消息，取不到的 id 列在 missing_ids', inputSchema: z.object({ chat: chatArg, ids: messageIdsArg, text_format: textFormatArg }) },
        async ({ chat, ids, text_format }) =>
            respond(
                withChat(context, 'read', chat, async (tg, peer) => {
                    const found = await tg.getMessages(peer, ids.map(toId));

                    return { messages: await readable(context, tg, present(found), text_format), missing_ids: ids.filter((_, index) => (found[index] ?? null) === null) };
                }),
            ),
    );

    server.registerTool(
        'search_messages',
        {
            description: '按关键词搜消息，从新到旧。传 chat 只搜这个会话，再传 topic_id 只搜这个话题；不传 chat 时：带 from_user 在私聊与普通群里搜这个人发的，不带就全局搜（含频道与超级群）',
            inputSchema: z.object({
                query: z.string().describe('关键词，只按 from_user 筛时可为空字符串'),
                chat: chatArg.optional(),
                topic_id: topicIdArg.optional().describe('只搜这个话题，要同时传 chat'),
                limit: limitArg(20, 100),
                from_user: chatArg.optional().describe('只要这个人发的：@用户名、数字 id 或 "me"'),
            }),
        },
        async ({ query, chat, topic_id, limit, from_user }) => {
            const sender = from_user === undefined ? null : parseChat(from_user);

            if (sender !== null && '_tag' in sender) {
                return respond(Effect.fail(sender));
            }

            if (sender !== null && sender.kind !== 'peer') {
                return respond(Effect.fail(new InvalidInput({ detail: 'from_user 只接受 @用户名、数字 id 或 "me"' })));
            }

            const fromUser = sender === null ? {} : { fromUser: sender.peer };
            const thread = topic_id === undefined ? {} : { threadId: Number(topic_id) };

            if (chat !== undefined) {
                return respond(
                    withChat(context, 'read', chat, async (tg, peer) => {
                        if (topic_id !== undefined) {
                            await forumId(tg, peer);
                        }

                        return { messages: await withTopics(context, tg, await tg.searchMessages({ query, chatId: peer, limit, ...fromUser, ...thread })) };
                    }),
                );
            }

            if (topic_id !== undefined) {
                return respond(Effect.fail(new InvalidInput({ detail: 'topic_id 要和 chat 一起传' })));
            }

            return respond(context.session.call('read', async (tg) => ({ messages: await withTopics(context, tg, sender === null ? await tg.searchGlobal({ query, limit }) : await tg.searchMessages({ query, limit, ...fromUser })) })));
        },
    );

    server.registerTool(
        'get_new_messages',
        {
            description:
                'daemon 收到的新消息、编辑与删除事件，按 cursor 从旧到新。不传 since_cursor 时返回最近 limit 条；之后把返回的 next_cursor 作为 since_cursor 传回来，只拿之后的事件。source 为 live 是实时收到的，catchup 是断线或休眠后从历史补进来的（补收的消息可能比之前已返回的实时消息更早）。删除事件在私聊与普通群里拿不到 chat_id。传 topic_id 只要这个话题里的新消息与编辑，不含删除事件',
            inputSchema: z.object({
                since_cursor: z.string().regex(/^\d+$/).optional().describe('上次返回的 next_cursor'),
                limit: limitArg(50, 500),
                chat: chatArg.optional().describe('只要这个会话的事件'),
                topic_id: topicIdArg.optional().describe('只要这个话题的事件，要同时传 chat'),
            }),
        },
        async ({ since_cursor, limit, chat, topic_id }) => {
            if (topic_id !== undefined && chat === undefined) {
                return respond(Effect.fail(new InvalidInput({ detail: 'topic_id 要和 chat 一起传' })));
            }

            const chatId = chat !== undefined && topic_id !== undefined ? withChat(context, 'read', chat, forumId) : chatIdOf(context, chat);

            return respond(
                Effect.flatMap(chatId, (id) =>
                    Effect.promise(async () => {
                        const page = context.inbox.read({ since: since_cursor === undefined ? null : Number(since_cursor), limit, chatId: id, ...(topic_id === undefined ? {} : { topicId: topic_id }) });

                        await context.session.fillTopics(page.events.flatMap((event) => (event.kind === 'delete' ? [] : [event.message])));

                        return { ...page, events: page.events.map((event) => (event.kind === 'delete' ? event : { ...event, message: context.session.topics.named(event.message) })) };
                    }),
                ),
            );
        },
    );
};

const textFormatArg = z
    .enum(['plain', 'html'])
    .default('plain')
    .describe('text 的写法：plain 是纯文字；html 带上粗体、链接地址、引用、会员表情等格式（Telegram Bot API 写法），可以改完后用 parse_mode: html 原样发回');

async function readable(context: ToolContext, tg: TelegramClient, messages: readonly Message[], format: 'plain' | 'html'): Promise<NamedMessage[]> {
    const views = await withTopics(context, tg, messages);

    return format === 'plain' ? views : views.map((view, index) => ({ ...view, text: toHtml(messages[index]?.textWithEntities ?? { text: view.text }) }));
}

function present(messages: readonly (Message | null)[]): Message[] {
    return messages.filter((message): message is Message => message !== null);
}
