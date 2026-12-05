import type { ForumTopic, TelegramClient } from '@mtcute/bun';

import type { MessageView } from './format.ts';
import { describe, log } from './log.ts';

const REFRESH_MS = 24 * 60 * 60_000;

export type NamedMessage = MessageView & Readonly<{ topic_name: string | null }>;

type Entry = Readonly<{ title: string; at: number }>;

const key = (chatId: string, topicId: string): string => `${chatId}:${topicId}`;

/** 早于 topic_id 入库的事件没有这个键，只有 thread_id，非 General 话题里两者相同。 */
export const topicIdOf = (message: MessageView): string | null => (message.topic_id === undefined ? (message.thread_id ?? null) : message.topic_id);

/** 话题名缓存在 daemon 进程里，重启后用到时再取；超过一天的在下次用到时重取。 */
export class Topics {
    readonly #names = new Map<string, Entry>();
    readonly #fetching = new Map<string, Promise<void>>();
    readonly #generation = new Map<string, number>();
    readonly #now: () => number;

    constructor(now: () => number = Date.now) {
        this.#now = now;
    }

    name(chatId: string, topicId: string | null): string | null {
        return topicId === null ? null : (this.#names.get(key(chatId, topicId))?.title ?? null);
    }

    remember(chatId: string, topics: readonly Pick<ForumTopic, 'id' | 'title'>[]): void {
        for (const topic of topics) {
            this.rename(chatId, String(topic.id), topic.title);
        }
    }

    rename(chatId: string, topicId: string, title: string): void {
        this.#names.set(key(chatId, topicId), { title, at: this.#now() });
    }

    /** 话题被删后丢掉它的名字，也不再等正在取的结果，下次用到时重取。 */
    forget(chatId: string, topicId: string): void {
        const entry = key(chatId, topicId);

        this.#names.delete(entry);
        this.#fetching.delete(entry);
        this.#generation.set(entry, (this.#generation.get(entry) ?? 0) + 1);
    }

    named(message: MessageView): NamedMessage {
        return { ...message, topic_name: this.name(message.chat_id, topicIdOf(message)) };
    }

    /** 补齐这些消息所在话题的名字，正在取的等它取完。名字只是附带信息，取不到时记一行警告，消息照常返回。 */
    async fill(tg: Pick<TelegramClient, 'getForumTopicsById'>, messages: readonly MessageView[]): Promise<void> {
        const wanted = new Map<string, Set<string>>();
        const pending = new Set<Promise<void>>();

        for (const message of messages) {
            const topicId = topicIdOf(message);

            if (topicId === null) {
                continue;
            }

            const running = this.#fetching.get(key(message.chat_id, topicId));
            const cached = this.#names.get(key(message.chat_id, topicId));

            if (running !== undefined) {
                pending.add(running);
            } else if (cached === undefined || this.#now() - cached.at >= REFRESH_MS) {
                wanted.set(message.chat_id, (wanted.get(message.chat_id) ?? new Set()).add(topicId));
            }
        }

        for (const [chatId, ids] of wanted) {
            pending.add(this.#fetch(tg, chatId, [...ids]));
        }

        await Promise.all(pending);
    }

    #fetch(tg: Pick<TelegramClient, 'getForumTopicsById'>, chatId: string, ids: readonly string[]): Promise<void> {
        const keys = ids.map((id) => key(chatId, id));
        const started = new Map(keys.map((entry) => [entry, this.#generation.get(entry) ?? 0]));
        const request: Promise<void> = Promise.resolve()
            .then(() => tg.getForumTopicsById(Number(chatId), ids.map(Number)))
            .then(
                (topics) =>
                    this.remember(
                        chatId,
                        topics.filter((topic): topic is ForumTopic => topic !== null && (started.get(key(chatId, String(topic.id))) ?? -1) === (this.#generation.get(key(chatId, String(topic.id))) ?? 0)),
                    ),
                (error: unknown) => log('warning', '取话题名失败', { chat_id: chatId, topic_ids: ids, detail: describe(error) }),
            )
            .finally(() =>
                keys.forEach((entry) => {
                    if (this.#fetching.get(entry) === request) {
                        this.#fetching.delete(entry);
                    }
                }),
            );

        keys.forEach((entry) => this.#fetching.set(entry, request));

        return request;
    }
}
