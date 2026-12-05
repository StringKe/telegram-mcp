import type { Dialog, InputPeerLike, Message, TelegramClient } from '@mtcute/bun';
import { Effect } from 'effect';
import { z } from 'zod';

import { parseChat } from '../chat.ts';
import { InvalidInput } from '../errors.ts';
import { decodeCursor, fetchSize, findFolder, folderMatcher, folderMatchers, globalSearchPaging, hasUnread, pageAfter, pageBefore, toDialog, type DialogView, type Page, type SearchOffset } from '../format.ts';
import { toHtml } from '../rich-text.ts';
import type { NamedMessage } from '../topics.ts';
import { chatArg, chatIdOf, limitArg, messageIdArg, messageIdsArg, respond, toId, topicIdArg, withChat, withTopics, type Register, type ToolContext } from './common.ts';
import { forumId } from './topics.ts';

const MESSAGE_FIELDS =
    '有 id、发送者、时刻（UTC）、文本、回复的消息 id、转发来源、媒体（类型、文件名大小，另按种类给尺寸、时长、网页标题与链接、投票、联系人、位置等）、是否编辑过、是否我发的，开了话题的群里另有话题 id（topic_id）与话题名（topic_name）；服务消息（有人加入、改名、置顶等）没有文本，改看 action；带按钮的有 markup；相册里的消息有同一个 grouped_id';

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
                folder: z.union([z.string(), z.number().int()]).optional().describe('文件夹的 id（数字或数字字符串）或名称，不传就是全部会话；0 也是全部'),
            }),
        },
        async ({ limit, unread_only, folder }) => respond(context.session.call('read', (tg) => listDialogs(tg, { limit, unread_only, folder }))),
    );

    server.registerTool(
        'get_history',
        {
            description: `一个会话的历史消息。默认按时间从新到旧；传 after_id 时改为从 after_id 之后最旧的一条起、按时间从旧到新，一页一页往后追。每条${MESSAGE_FIELDS}。传 topic_id 只要这个话题里的消息。往更早翻传 before_id 为上一页最小的 id；往更新追传 after_id 为上一页最大的 id。has_more 为 true 表示这一方向上可能还有更多`,
            inputSchema: z.object({
                chat: chatArg,
                topic_id: topicIdArg.optional(),
                limit: limitArg(30, 100),
                before_id: messageIdArg.optional().describe('只要 id 小于它的消息'),
                after_id: messageIdArg.optional().describe('只要 id 大于它的消息，结果从 after_id 之后最旧的一条开始、从旧到新'),
                text_format: textFormatArg,
            }),
        },
        async ({ chat, topic_id, limit, before_id, after_id, text_format }) =>
            respond(
                withChat(context, 'read', chat, async (tg, peer) => {
                    const page = await fetchHistory(tg, peer, { limit, topic_id, before_id, after_id });

                    return { messages: await readable(context, tg, page.items, text_format), has_more: page.hasMore };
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
            description:
                '按关键词搜消息，从新到旧。传 chat 只搜这个会话，再传 topic_id 只搜这个话题；不传 chat 时：带 from_user 在私聊与普通群里搜这个人发的，不带就全局搜（含频道与超级群）。翻页：搜单个会话时 before_id 传上一页最小的 id；全局搜索传上一页返回的 next_cursor 给 cursor。has_more 为 true 表示可能还有更早的命中',
            inputSchema: z.object({
                query: z.string().describe('关键词，只按 from_user 筛时可为空字符串'),
                chat: chatArg.optional(),
                topic_id: topicIdArg.optional().describe('只搜这个话题，要同时传 chat'),
                limit: limitArg(20, 100),
                from_user: chatArg.optional().describe('只要这个人发的：@用户名、数字 id 或 "me"'),
                before_id: messageIdArg.optional().describe('翻页：只要 id 小于它的命中，要同时传 chat'),
                cursor: z.string().min(1).optional().describe('全局搜索（不传 chat 也不传 from_user）翻页用，传上一页返回的 next_cursor'),
            }),
        },
        async ({ query, chat, topic_id, limit, from_user, before_id, cursor }) => {
            const plan = planSearch({ chat, topic_id, from_user, before_id, cursor });

            if ('_tag' in plan) {
                return respond(Effect.fail(plan));
            }

            if (plan.kind === 'chat' && chat !== undefined) {
                return respond(
                    withChat(context, 'read', chat, async (tg, peer) => {
                        if (topic_id !== undefined) {
                            await forumId(tg, peer);
                        }

                        const page = await searchChat(tg, peer, { query, limit, topic_id, from: plan.from, before_id });

                        return { messages: await withTopics(context, tg, page.items), has_more: page.hasMore };
                    }),
                );
            }

            if (plan.kind === 'sender') {
                return respond(
                    context.session.call('read', async (tg) => {
                        const requested = fetchSize(limit);
                        const page = pageBefore(await tg.searchMessages({ query, limit: requested, fromUser: plan.from }), limit, requested);

                        return { messages: await withTopics(context, tg, page.items), has_more: page.hasMore };
                    }),
                );
            }

            return respond(
                context.session.call('read', async (tg) => {
                    const raw = await tg.searchGlobal({ query, limit, ...(plan.kind === 'global' && plan.offset !== null ? { offset: plan.offset } : {}) });
                    const paging = globalSearchPaging(raw.length, limit, await cursorOffset(tg, raw));

                    return { messages: await withTopics(context, tg, raw), ...paging };
                }),
            );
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

export type DialogsArgs = Readonly<{ limit: number; unread_only: boolean; folder: string | number | undefined }>;

/**
 * 列会话。指定文件夹时自己按 folderMatcher 过滤：交给 mtcute 的 folder 参数会在含「收藏夹」时抛错，所以要扫全部会话才凑得满。
 * mtcute 的 iterDialogs(folder) 会先取文件夹置顶的会话排在最前，这里也这么做：用 getPeerDialogs 取 pinnedPeers（收藏夹换成本人的 inputPeerUser 取），先输出并标为置顶，之后扫描时按会话 id 去重。
 */
export async function listDialogs(tg: TelegramClient, { limit, unread_only, folder }: DialogsArgs): Promise<{ dialogs: DialogView[] }> {
    const filters = (await tg.getFolders()).filters;
    const folders = folderMatchers(filters);
    const target = folder === undefined ? 'all' : findFolder(filters, folder);

    if (target === null) {
        throw new InvalidInput({ detail: `没有 id 或名称为「${folder}」的文件夹，用 list_folders 看现有的` });
    }

    const matcher = target === 'all' ? null : folderMatcher(target);
    const dialogs: DialogView[] = [];
    const seen = new Set<number>();
    // 返回 true 表示已凑满。
    const add = (dialog: Dialog): boolean => {
        if (seen.has(dialog.peer.id) || (matcher !== null && !matcher.matches(dialog)) || (unread_only && !hasUnread(dialog))) {
            return false;
        }

        seen.add(dialog.peer.id);
        dialogs.push(toDialog(dialog, folders, matcher === null ? dialog.isPinned : matcher.isPinned(dialog)));

        return dialogs.length >= limit;
    };

    if (target !== 'all' && target.pinnedPeers.length > 0) {
        // getPeerDialogs 传数组时对每项算 getMarkedPeerId，遇到 inputPeerSelf（收藏夹）会抛错；'me' 也会解析回 inputPeerSelf，所以换成本人带 accessHash 的 inputPeerUser。
        const self = target.pinnedPeers.some((peer) => peer._ === 'inputPeerSelf') ? (await tg.getMe()).inputPeer : null;
        const pinned = target.pinnedPeers.map((peer) => (peer._ === 'inputPeerSelf' && self !== null ? self : peer));

        for (const dialog of await tg.getPeerDialogs(pinned)) {
            if (dialog !== null && add(dialog)) {
                return { dialogs };
            }
        }
    }

    for await (const dialog of tg.iterDialogs({ archived: 'keep', ...(unread_only || matcher !== null ? {} : { limit }) })) {
        if (add(dialog)) {
            break;
        }
    }

    return { dialogs };
}

export type HistoryArgs = Readonly<{ limit: number; topic_id?: string | undefined; before_id?: string | undefined; after_id?: string | undefined }>;

/** 一页历史消息。传 topic_id 时先确认是话题群。 */
export async function fetchHistory(tg: TelegramClient, peer: InputPeerLike, { limit, topic_id, before_id, after_id }: HistoryArgs): Promise<Page<Message>> {
    const requested = fetchSize(limit);
    const before = before_id === undefined ? undefined : toId(before_id);

    if (topic_id !== undefined) {
        await forumId(tg, peer);
    }

    if (after_id !== undefined) {
        // 服务端的 min_id 只截断不改方向，会从最新往回取；要连续的页得从 after_id 处往新的一侧偏移。
        const after = toId(after_id);
        const raw =
            topic_id === undefined
                ? await tg.getHistory(peer, { limit: requested, reverse: true, offset: { id: after + 1, date: 0 } })
                : await tg.searchMessages({ chatId: peer, threadId: Number(topic_id), limit: requested, offset: after + 1, addOffset: -requested });

        return pageAfter(raw, after, before, limit, requested);
    }

    const raw =
        topic_id === undefined
            ? await tg.getHistory(peer, { limit: requested, ...(before === undefined ? {} : { maxId: before }) })
            : // 按话题取走 messages.search，它的 max_id 不按 id 截断，翻页用 offset_id。
              await tg.searchMessages({ chatId: peer, threadId: Number(topic_id), limit: requested, ...(before === undefined ? {} : { offset: before }) });

    return pageBefore(raw, limit, requested);
}

export type SearchPlan = Readonly<{ kind: 'chat'; from: { fromUser: InputPeerLike } | Record<never, never> } | { kind: 'sender'; from: InputPeerLike } | { kind: 'global'; offset: SearchOffset | null }>;

export type SearchArgs = Readonly<{ chat?: string | undefined; topic_id?: string | undefined; from_user?: string | undefined; before_id?: string | undefined; cursor?: string | undefined }>;

/** search_messages 的参数组合校验，不打网络：单会话、按人、全局三种互斥的搜法。 */
export function planSearch({ chat, topic_id, from_user, before_id, cursor }: SearchArgs): SearchPlan | InvalidInput {
    const sender = from_user === undefined ? null : parseChat(from_user);

    if (sender !== null && '_tag' in sender) {
        return sender;
    }

    if (sender !== null && sender.kind !== 'peer') {
        return new InvalidInput({ detail: 'from_user 只接受 @用户名、数字 id 或 "me"' });
    }

    if (chat !== undefined) {
        return cursor === undefined ? { kind: 'chat', from: sender === null ? {} : { fromUser: sender.peer } } : new InvalidInput({ detail: 'cursor 只用于不带 chat 的全局搜索，搜单个会话翻页用 before_id' });
    }

    if (topic_id !== undefined) {
        return new InvalidInput({ detail: 'topic_id 要和 chat 一起传' });
    }

    if (before_id !== undefined) {
        return new InvalidInput({ detail: 'before_id 要和 chat 一起传；全局搜索翻页用 cursor' });
    }

    if (sender !== null) {
        return cursor === undefined ? { kind: 'sender', from: sender.peer } : new InvalidInput({ detail: '带 from_user 又不带 chat 的搜索不支持翻页；加上 chat 后用 before_id 翻页' });
    }

    const offset = cursor === undefined ? null : decodeCursor(cursor);

    return cursor !== undefined && offset === null ? new InvalidInput({ detail: 'cursor 不对，传上一页返回的 next_cursor 原值' }) : { kind: 'global', offset };
}

export type ChatSearchArgs = Readonly<{ query: string; limit: number; topic_id?: string | undefined; before_id?: string | undefined; from: { fromUser: InputPeerLike } | Record<never, never> }>;

export async function searchChat(tg: TelegramClient, peer: InputPeerLike, { query, limit, topic_id, before_id, from }: ChatSearchArgs): Promise<Page<Message>> {
    const requested = fetchSize(limit);
    const raw = await tg.searchMessages({
        query,
        chatId: peer,
        limit: requested,
        ...from,
        ...(topic_id === undefined ? {} : { threadId: Number(topic_id) }),
        ...(before_id === undefined ? {} : { offset: toId(before_id) }),
    });

    return pageBefore(raw, limit, requested);
}

/**
 * 全局搜索下一页的位置：最后一条所在的会话若是 min 会话（mtcute 给出的 dummy 占位），没有 accessHash，
 * 用本机缓存里的完整 peer 换掉；缓存里也没有就原样给，由 globalSearchPaging 报告编不出游标。
 */
export async function cursorOffset(tg: TelegramClient, raw: Awaited<ReturnType<TelegramClient['searchGlobal']>>): Promise<SearchOffset | undefined> {
    const next = raw.next;
    const last = raw[raw.length - 1];

    if (next === undefined || last === undefined || !next.peer._.startsWith('mtcute.')) {
        return next;
    }

    try {
        return { ...next, peer: await tg.resolvePeer(last.chat.id) };
    } catch {
        return next;
    }
}
