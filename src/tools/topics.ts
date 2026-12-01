import type { ForumTopic, InputPeerLike, TelegramClient } from '@mtcute/bun';
import { z } from 'zod';

import { InvalidInput } from '../errors.ts';
import { GENERAL_TOPIC, toLastMessage, toMessage } from '../format.ts';
import { chatArg, limitArg, respond, toId, withChat, type Register, type ToolContext } from './common.ts';

export type SendTarget = Readonly<{ replyTo?: number; threadId?: number }>;

/** 发到 General 不带回复头；回复时 reply_to_id 那条消息必须在这个话题里。 */
export function targetParams(topicId: string, replyTo: number | null, replyTopic: string | null): SendTarget {
    const thread = topicId === GENERAL_TOPIC ? {} : { threadId: Number(topicId) };

    if (replyTo === null) {
        return thread;
    }

    if (replyTopic !== topicId) {
        throw new InvalidInput({ detail: `消息 ${replyTo} 在${replyTopic === null ? '话题之外' : `话题 ${replyTopic} 里`}，不在话题 ${topicId} 里` });
    }

    return { replyTo, ...thread };
}

export async function forumId(tg: TelegramClient, peer: InputPeerLike): Promise<string> {
    const chat = await tg.getPeer(peer);

    if (chat.type !== 'chat' || !chat.isForum) {
        throw new InvalidInput({ detail: `${chat.displayName} 没有开话题` });
    }

    return String(chat.id);
}

/** send_message 与 send_file 的回复与话题参数：不给话题时照旧只按 reply_to_id 回复。 */
export async function sendTarget(context: ToolContext, tg: TelegramClient, peer: InputPeerLike, topicId: string | undefined, replyTo: string | undefined): Promise<SendTarget> {
    if (topicId === undefined) {
        return replyTo === undefined ? {} : { replyTo: toId(replyTo) };
    }

    const chatId = await forumId(tg, peer);
    const [topic] = await tg.getForumTopicsById(peer, [Number(topicId)]);

    if (topic === null || topic === undefined) {
        throw new InvalidInput({ detail: `这个群里没有 id 为 ${topicId} 的话题` });
    }

    context.session.topics.remember(chatId, [topic]);

    if (replyTo === undefined) {
        return targetParams(topicId, null, null);
    }

    const [target] = await tg.getMessages(peer, [toId(replyTo)]);

    if (target === null || target === undefined) {
        throw new InvalidInput({ detail: `这个会话里没有 id 为 ${replyTo} 的消息` });
    }

    return targetParams(topicId, toId(replyTo), toMessage(target).topic_id ?? null);
}

const hexColor = (color: number | null): string | null => (color === null ? null : `#${color.toString(16).padStart(6, '0').toUpperCase()}`);

function toTopic(topic: ForumTopic) {
    const last = topic._messages?.has(topic.raw.topMessage) === true ? toLastMessage(topic.lastMessage) : null;

    return {
        id: String(topic.id),
        title: topic.title,
        icon_color: hexColor(topic.iconColor),
        icon_emoji_id: topic.iconCustomEmoji === null ? null : String(topic.iconCustomEmoji),
        is_closed: topic.isClosed,
        is_pinned: topic.isPinned,
        is_hidden: topic.raw.hidden === true,
        created_at: topic.date.toISOString(),
        unread_count: topic.unreadCount,
        unread_mentions_count: topic.unreadMentionsCount,
        last_message: last,
    };
}

export const registerTopicTools: Register = (server, context) => {
    server.registerTool(
        'list_topics',
        {
            description:
                '开了话题的超级群里的话题列表，按最近消息从新到旧。每项有话题 id（General 是 "1"）、名称、图标颜色与自定义 emoji id、是否关闭、是否置顶、是否隐藏（只有 General 能隐藏）、创建时刻、未读数与未读 @ 数、最后一条消息摘要与时刻。按话题读、搜、发时把 id 传给 get_history、search_messages、get_new_messages、send_message、send_file 的 topic_id',
            inputSchema: z.object({ chat: chatArg, query: z.string().min(1).optional().describe('只要名称里有这个词的话题'), limit: limitArg(100, 500) }),
        },
        async ({ chat, query, limit }) =>
            respond(
                withChat(context, 'read', chat, async (tg, peer) => {
                    const chatId = await forumId(tg, peer);
                    const topics: ForumTopic[] = [];

                    for await (const topic of tg.iterForumTopics(peer, { limit, ...(query === undefined ? {} : { query }) })) {
                        topics.push(topic);
                    }

                    context.session.topics.remember(chatId, topics);

                    return { chat_id: chatId, topics: topics.map(toTopic) };
                }),
            ),
    );
};
