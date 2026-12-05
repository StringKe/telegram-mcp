import { ForumTopic, Long, type InputPeerLike, type TelegramClient } from '@mtcute/bun';
import { Effect } from 'effect';
import { z } from 'zod';

import { InvalidInput } from '../errors.ts';
import { GENERAL_TOPIC } from '../format.ts';
import { chatArg, respond, topicIdArg, withChat, type Register, type ToolContext } from './common.ts';
import { forumId } from './topics.ts';

export const TOPIC_ACTIONS = ['create', 'edit', 'close', 'reopen', 'pin', 'unpin', 'hide_general', 'show_general', 'delete'] as const;

export type TopicAction = (typeof TOPIC_ACTIONS)[number];

/** Telegram 只允许这六种话题图标颜色。 */
export const TOPIC_COLORS = {
    blue: ForumTopic.COLOR_BLUE,
    yellow: ForumTopic.COLOR_YELLOW,
    purple: ForumTopic.COLOR_PURPLE,
    green: ForumTopic.COLOR_GREEN,
    pink: ForumTopic.COLOR_PINK,
    red: ForumTopic.COLOR_RED,
} as const;

export type TopicColor = keyof typeof TOPIC_COLORS;

export type TopicInput = Readonly<{
    action: TopicAction;
    topic_id?: string | undefined;
    title?: string | undefined;
    icon_color?: TopicColor | undefined;
    icon_emoji_id?: string | null | undefined;
    confirm: boolean;
    confirm_title?: string | undefined;
}>;

export type TopicPlan = Readonly<
    | { action: 'create'; title: string; icon?: number | Long }
    | { action: 'edit'; topicId: number; title?: string; icon?: Long | null }
    | { action: 'close' | 'reopen' | 'pin' | 'unpin'; topicId: number }
    | { action: 'hide_general' | 'show_general' }
    | { action: 'delete'; topicId: number; confirmTitle: string }
>;

const FIELDS = ['topic_id', 'title', 'icon_color', 'icon_emoji_id', 'confirm_title'] as const;

const ALLOWED: Readonly<Record<TopicAction, readonly (typeof FIELDS)[number][]>> = {
    create: ['title', 'icon_color', 'icon_emoji_id'],
    edit: ['topic_id', 'title', 'icon_emoji_id'],
    close: ['topic_id'],
    reopen: ['topic_id'],
    pin: ['topic_id'],
    unpin: ['topic_id'],
    hide_general: [],
    show_general: [],
    delete: ['topic_id', 'confirm_title'],
};

/** 自定义 emoji id 是 64 位整数，转不回原样的拒绝。 */
export function emojiId(value: string): Long | InvalidInput {
    const id = Long.fromString(value);

    return id.toString() === value && !id.isZero() ? id : new InvalidInput({ detail: `icon_emoji_id 不是合法的自定义 emoji id：${value}` });
}

/** topic_id 是 1 到 int32 上限的整数，"01"、"0"、超范围的在联网前拒绝。 */
export function parseTopicId(value: string): number | InvalidInput {
    const id = Number(value);

    return Number.isSafeInteger(id) && id >= 1 && id <= 2147483647 && String(id) === value ? id : new InvalidInput({ detail: `topic_id 要在 1 到 2147483647 之间：${value}` });
}

/** 联网前校验 action 与字段的组合：用不到的字段拒绝，删除要 confirm 与 confirm_title。 */
export function planTopic(input: TopicInput): TopicPlan | InvalidInput {
    const { action } = input;

    for (const field of FIELDS) {
        if (input[field] !== undefined && !ALLOWED[action].includes(field)) {
            return new InvalidInput({ detail: `${action} 不接受 ${field}${field === 'icon_color' ? '，话题图标颜色只能在创建时设' : ''}` });
        }
    }

    if (input.confirm && action !== 'delete') {
        return new InvalidInput({ detail: `${action} 不需要 confirm` });
    }

    const topicId = input.topic_id === undefined ? undefined : parseTopicId(input.topic_id);

    if (topicId instanceof InvalidInput) {
        return topicId;
    }

    switch (action) {
        case 'create': {
            if (input.title === undefined) {
                return new InvalidInput({ detail: 'create 要传 title' });
            }

            if (input.icon_color !== undefined && input.icon_emoji_id !== undefined && input.icon_emoji_id !== null) {
                return new InvalidInput({ detail: 'icon_color 和 icon_emoji_id 只能传一个' });
            }

            if (input.icon_emoji_id === null) {
                return new InvalidInput({ detail: 'create 的 icon_emoji_id 不能是 null' });
            }

            const emoji = input.icon_emoji_id === undefined ? undefined : emojiId(input.icon_emoji_id);

            if (emoji instanceof InvalidInput) {
                return emoji;
            }

            const icon = emoji ?? (input.icon_color === undefined ? undefined : TOPIC_COLORS[input.icon_color]);

            return icon === undefined ? { action, title: input.title } : { action, title: input.title, icon };
        }
        case 'edit': {
            if (topicId === undefined) {
                return new InvalidInput({ detail: 'edit 要传 topic_id' });
            }

            if (input.title === undefined && input.icon_emoji_id === undefined) {
                return new InvalidInput({ detail: 'edit 至少要改 title 或 icon_emoji_id' });
            }

            const emoji = input.icon_emoji_id === undefined || input.icon_emoji_id === null ? input.icon_emoji_id : emojiId(input.icon_emoji_id);

            if (emoji instanceof InvalidInput) {
                return emoji;
            }

            return { action, topicId, ...(input.title === undefined ? {} : { title: input.title }), ...(emoji === undefined ? {} : { icon: emoji }) };
        }
        case 'close':
        case 'reopen':
        case 'pin':
        case 'unpin':
            return topicId === undefined ? new InvalidInput({ detail: `${action} 要传 topic_id` }) : { action, topicId };
        case 'hide_general':
        case 'show_general':
            return { action };
        case 'delete': {
            if (topicId === undefined) {
                return new InvalidInput({ detail: 'delete 要传 topic_id' });
            }

            if (topicId === Number(GENERAL_TOPIC)) {
                return new InvalidInput({ detail: 'General 话题不能删除，想藏起来用 hide_general' });
            }

            if (!input.confirm || input.confirm_title === undefined || input.confirm_title === '') {
                return new InvalidInput({ detail: '删除话题会删掉话题里的全部消息且不可恢复，先向用户确认，再传 confirm: true 和与话题名称一字不差的 confirm_title' });
            }

            return { action, topicId, confirmTitle: input.confirm_title };
        }
    }
}

/** 删除前核对：confirm_title 要与话题现在的名称一字不差。 */
export function checkConfirmTitle(actual: string, given: string): InvalidInput | null {
    return actual === given ? null : new InvalidInput({ detail: `confirm_title 与话题名称不符：话题现在叫「${actual}」，传入的是「${given}」，没有删除` });
}

const hexColor = (color: number | null): string | null => (color === null ? null : `#${color.toString(16).padStart(6, '0').toUpperCase()}`);

function topicView(topic: ForumTopic) {
    return {
        id: String(topic.id),
        title: topic.title,
        icon_color: hexColor(topic.iconColor),
        icon_emoji_id: topic.iconCustomEmoji === null ? null : String(topic.iconCustomEmoji),
        is_closed: topic.isClosed,
        is_pinned: topic.isPinned,
        is_hidden: topic.raw.hidden === true,
        created_at: topic.date.toISOString(),
    };
}

async function fetchTopic(context: ToolContext, tg: TelegramClient, peer: Parameters<TelegramClient['getForumTopicsById']>[0], chatId: string, topicId: number): Promise<ForumTopic | null> {
    const [topic] = await tg.getForumTopicsById(peer, [topicId]);

    if (topic === null || topic === undefined) {
        return null;
    }

    context.session.topics.remember(chatId, [topic]);

    return topic;
}

/** 改完读回现状；读回失败不影响已生效的改动。 */
async function readBack(context: ToolContext, tg: TelegramClient, peer: Parameters<TelegramClient['getForumTopicsById']>[0], chatId: string, topicId: number) {
    try {
        const topic = await fetchTopic(context, tg, peer, chatId, topicId);

        return topic === null ? null : topicView(topic);
    } catch {
        return null;
    }
}

export const registerForumTools: Register = (server, context) => {
    server.registerTool(
        'manage_topic',
        {
            description:
                '开了话题的超级群里创建、改名、关闭、置顶、隐藏或删除话题，需要管理员的「管理话题」权限（话题创建者可管理自己的）。action: create 新建，要 title，可选 icon_color（blue、yellow、purple、green、pink、red，只能创建时设）或 icon_emoji_id（自定义 emoji id，二选一）；edit 改 title 或 icon_emoji_id（null 去掉图标）；close 与 reopen 关闭与重新打开；pin 与 unpin 置顶与取消置顶；hide_general 与 show_general 隐藏与显示 General 话题；delete 删除话题以及话题里的全部消息，不可恢复，不能删 General。除 create、hide_general、show_general 外都要传 topic_id（list_topics 给出）。delete 必须先向用户确认，再传 confirm: true 和与话题现名一字不差的 confirm_title，缺了或不符会在改动前被拒。返回改动后的话题（delete 没有）',
            inputSchema: z.object({
                chat: chatArg,
                action: z.enum(TOPIC_ACTIONS),
                topic_id: topicIdArg.optional(),
                title: z.string().min(1).max(128).optional().describe('create 与 edit 用，话题名称'),
                icon_color: z.enum(['blue', 'yellow', 'purple', 'green', 'pink', 'red']).optional().describe('create 用，图标颜色'),
                icon_emoji_id: z
                    .string()
                    .regex(/^\d+$/, '自定义 emoji id 是数字字符串')
                    .nullable()
                    .optional()
                    .describe('create 与 edit 用，话题图标的自定义 emoji id；edit 传 null 去掉图标'),
                confirm: z.boolean().default(false).describe('delete 必须传 true，且要先得到用户确认'),
                confirm_title: z.string().optional().describe('delete 用，话题现在的名称，要一字不差'),
            }),
        },
        async (input) => {
            const plan = planTopic(input);

            if (plan instanceof InvalidInput) {
                return respond(Effect.fail(plan));
            }

            return respond(
                withChat(context, 'write', input.chat, async (tg, peer) => {
                    const chatId = await forumId(tg, peer);
                    const done = (topicId: number) => readBack(context, tg, peer, chatId, topicId);

                    switch (plan.action) {
                        case 'create': {
                            const message = await tg.createForumTopic({ chatId: peer, title: plan.title, ...(plan.icon === undefined ? {} : { icon: plan.icon }) });

                            return { ok: true, action: plan.action, topic_id: String(message.id), topic: await done(message.id) };
                        }
                        case 'edit': {
                            await tg.editForumTopic({ chatId: peer, topicId: plan.topicId, ...(plan.title === undefined ? {} : { title: plan.title }), ...(plan.icon === undefined ? {} : { icon: plan.icon }) });

                            if (plan.title !== undefined) {
                                context.session.topics.rename(chatId, String(plan.topicId), plan.title);
                            }

                            return { ok: true, action: plan.action, topic_id: String(plan.topicId), topic: await done(plan.topicId) };
                        }
                        case 'close':
                        case 'reopen':
                            await tg.toggleForumTopicClosed({ chatId: peer, topicId: plan.topicId, closed: plan.action === 'close' });

                            return { ok: true, action: plan.action, topic_id: String(plan.topicId), topic: await done(plan.topicId) };
                        case 'pin':
                        case 'unpin':
                            await tg.toggleForumTopicPinned({ chatId: peer, topicId: plan.topicId, pinned: plan.action === 'pin' });

                            return { ok: true, action: plan.action, topic_id: String(plan.topicId), topic: await done(plan.topicId) };
                        case 'hide_general':
                        case 'show_general':
                            await tg.toggleGeneralTopicHidden({ chatId: peer, hidden: plan.action === 'hide_general' });

                            return { ok: true, action: plan.action, topic_id: GENERAL_TOPIC, topic: await done(Number(GENERAL_TOPIC)) };
                        case 'delete': {
                            const topic = await fetchTopic(context, tg, peer, chatId, plan.topicId);

                            if (topic === null) {
                                throw new InvalidInput({ detail: `这个群里没有 id 为 ${plan.topicId} 的话题` });
                            }

                            const mismatch = checkConfirmTitle(topic.title, plan.confirmTitle);

                            if (mismatch !== null) {
                                throw mismatch;
                            }

                            await deleteTopic(tg, peer, plan.topicId);
                            context.session.topics.forget(chatId, String(plan.topicId));

                            return { ok: true, action: plan.action, deleted: { id: String(plan.topicId), title: topic.title } };
                        }
                    }
                }),
            );
        },
    );
};

/** 删话题时一次删不完：messages.deleteTopicHistory 返回的 offset 大于 0 就要用同样的参数再调，直到为 0。mtcute 的 deleteForumTopicHistory 只调一次，所以这里自己循环。 */
export async function deleteTopic(tg: Pick<TelegramClient, 'resolvePeer' | 'call' | 'handleClientUpdate'>, chat: InputPeerLike, topicId: number, maxRounds = 1000): Promise<void> {
    const peer = await tg.resolvePeer(chat);

    for (let round = 0; round < maxRounds; round++) {
        const res = await tg.call({ _: 'messages.deleteTopicHistory', peer, topMsgId: topicId });

        // 与 mtcute 一样交给更新管理器，pts 不会因此出现缺口。
        tg.handleClientUpdate({ _: 'updates', seq: 0, date: 0, chats: [], users: [], updates: [{ _: 'mtcute.dummyUpdate', channelId: peer._ === 'inputPeerChannel' ? peer.channelId : 0, pts: res.pts, ptsCount: res.ptsCount }] } as never);

        if (res.offset <= 0) {
            return;
        }
    }

    throw new InvalidInput({ detail: `话题 ${topicId} 删了 ${maxRounds} 轮仍没删完，稍后再调一次 manage_topic delete` });
}
