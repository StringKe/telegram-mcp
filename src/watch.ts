import { Effect } from 'effect';

import { errorBody, InvalidInput, type ToolError } from './errors.ts';
import type { MessageView } from './format.ts';
import { buttonCount } from './markup.ts';
import type { InboxStore, Source } from './inbox.ts';
import { describe, log } from './log.ts';
import { topicIdOf, type NamedMessage, type Topics } from './topics.ts';
import { withChat, type ToolContext } from './tools/common.ts';
import { forumId } from './tools/topics.ts';

export const WATCH_PATH = '/watch';

const TEXT_LIMIT = 1000;
const POLICY_VIOLATION = 1008;

export type WatchQuery = Readonly<{ chat?: string | undefined; topic_id?: string | undefined; include_mine?: string | undefined }>;

export type WatchSocket = Readonly<{ id: string; send: (text: string) => unknown; close: (code?: number, reason?: string) => void }>;

export type WatchTarget = Readonly<{ chatId: string; chatName: string; topicId: string | null; topicName: string | null }>;

type Deps = Readonly<{
    inbox: InboxStore;
    topics: Topics;
    resolve: (chat: string, topicId: string | null) => Effect.Effect<WatchTarget, ToolError>;
    fill: (message: MessageView) => Promise<void>;
}>;

/** 键盘按钮的提示，只给内联键盘与回复键盘；要点按钮先用 get_messages 读这条消息。 */
function buttonLabel(message: MessageView): string[] {
    const count = buttonCount(message.markup);

    return count === 0 ? [] : [`按钮 ${count} 个`];
}

function mediaLabel(message: MessageView): string {
    const media = message.media;

    return media === null ? '' : ` [${media.type}${media.file_name === null ? '' : ` ${media.file_name}`}]`;
}

/** 一条新消息一帧：来源、发送者、正文，括号里是回复与发到话题要用的 id。 */
export function watchLine(chatLabel: string, message: NamedMessage, source: Source): string {
    const body = message.text === '' && message.action !== undefined ? `（${message.action.description}）` : message.text;
    const text = body.length > TEXT_LIMIT ? `${body.slice(0, TEXT_LIMIT)}...` : body;
    const where = message.topic_name === null ? chatLabel : `${chatLabel} / ${message.topic_name}`;
    const sender = message.outgoing ? '我' : message.sender.type === 'bot' ? `${message.sender.name}（机器人）` : message.sender.name;
    const ids = [`消息 ${message.id}`, ...(message.reply_to_id === null ? [] : [`回复 ${message.reply_to_id}`]), ...(message.topic_id === null || message.topic_id === undefined ? [] : [`话题 ${message.topic_id}`]), ...buttonLabel(message), ...(source === 'catchup' ? ['补收'] : [])];

    return `${where} | ${sender}：${text}${mediaLabel(message)}（${ids.join('，')}）`;
}

/** 盯一个会话（或其中一个话题）的新消息：连上时发一帧确认，之后每条新消息一帧，按入库顺序发。 */
export function createWatch(deps: Deps) {
    const unsubscribes = new Map<string, () => void>();
    const opening = new Set<string>();

    const open = async (socket: WatchSocket, query: WatchQuery): Promise<void> => {
        if (query.chat === undefined || query.chat === '') {
            socket.send('没有给 chat：/watch?chat=<会话>，可选 topic_id=<话题 id> 与 include_mine=true');
            socket.close(POLICY_VIOLATION, 'chat required');

            return;
        }

        if (query.topic_id !== undefined && !/^\d+$/.test(query.topic_id)) {
            socket.send('topic_id 是数字字符串');
            socket.close(POLICY_VIOLATION, 'invalid topic_id');

            return;
        }

        opening.add(socket.id);

        const outcome = await Effect.runPromise(Effect.result(deps.resolve(query.chat, query.topic_id ?? null)));

        if (!opening.delete(socket.id)) {
            return;
        }

        if (outcome._tag === 'Failure') {
            const error = errorBody(outcome.failure);

            socket.send(`开始盯消息失败：${error.message}`);
            socket.close(POLICY_VIOLATION, error.code);

            return;
        }

        const target = outcome.success;
        const includeMine = query.include_mine === 'true';
        let queue = Promise.resolve();

        socket.send(`开始盯 ${target.topicName === null ? target.chatName : `${target.chatName} / ${target.topicName}`} 的新消息${includeMine ? '' : '，不含我发的'}`);
        unsubscribes.set(
            socket.id,
            deps.inbox.onNewMessage((message, source) => {
                if (message.chat_id !== target.chatId || (target.topicId !== null && topicIdOf(message) !== target.topicId) || (!includeMine && message.outgoing)) {
                    return;
                }

                queue = queue
                    .then(() => deps.fill(message))
                    .then(() => {
                        socket.send(watchLine(target.chatName, deps.topics.named(message), source));
                    })
                    .catch((error: unknown) => log('warning', '推送新消息失败', { chat_id: message.chat_id, message_id: message.id, detail: describe(error) }));
            }),
        );
    };

    const close = (id: string): void => {
        opening.delete(id);
        unsubscribes.get(id)?.();
        unsubscribes.delete(id);
    };

    return { open, close, watching: () => unsubscribes.size };
}

/** 盯消息用的会话解析与话题名补取，走同一份 Telegram 会话。 */
export function telegramWatch(context: ToolContext) {
    const topics = context.session.topics;

    return createWatch({
        inbox: context.inbox,
        topics,
        resolve: (chat, topicId) =>
            withChat(context, 'read', chat, async (tg, peer) => {
                const resolved = await tg.getPeer(peer);
                const chatId = String(resolved.id);

                if (topicId === null) {
                    return { chatId, chatName: resolved.displayName, topicId: null, topicName: null };
                }

                await forumId(tg, peer);

                const [topic] = await tg.getForumTopicsById(peer, [Number(topicId)]);

                if (topic === null || topic === undefined) {
                    throw new InvalidInput({ detail: `${resolved.displayName} 里没有 id 为 ${topicId} 的话题` });
                }

                topics.remember(chatId, [topic]);

                return { chatId, chatName: resolved.displayName, topicId, topicName: topic.title };
            }),
        fill: (message) => context.session.fillTopics([message]),
    });
}
