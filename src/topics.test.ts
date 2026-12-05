import { describe, expect, test } from 'bun:test';

import type { MessageView } from './format.ts';
import { InboxStore } from './inbox.ts';
import { targetParams } from './tools/topics.ts';
import { Topics } from './topics.ts';

const FORUM = '-1001234567890';

const message = (id: string, fields: Partial<MessageView> = {}): MessageView => ({
    id,
    chat_id: FORUM,
    date: '2026-10-30T06:44:40.000Z',
    edited: false,
    edit_date: null,
    outgoing: false,
    sender: { id: '42', type: 'private', name: 'Alice', username: null },
    text: `m${id}`,
    reply_to_id: null,
    forward: null,
    media: null,
    ...fields,
});

const fakeTelegram = (titles: Readonly<Record<string, string>>) => {
    const calls: number[][] = [];

    return {
        calls,
        tg: {
            getForumTopicsById: async (_chat: unknown, ids: number | number[]) => {
                const list = Array.isArray(ids) ? ids : [ids];

                calls.push(list);

                return list.map((id) => (titles[String(id)] === undefined ? null : { id, title: titles[String(id)] }));
            },
        } as never,
    };
};

describe('话题名缓存', () => {
    test('按话题 id 补名字，同一话题只取一次，早于 topic_id 入库的消息按 thread_id 认', async () => {
        const topics = new Topics();
        const { tg, calls } = fakeTelegram({ '361': '客服', '1': '通用' });

        await topics.fill(tg, [message('917', { topic_id: '361', thread_id: '361' }), message('918', { topic_id: '361', thread_id: '361' }), message('1', { topic_id: '1' })]);
        await topics.fill(tg, [message('919', { topic_id: '361', thread_id: '361' })]);

        expect(calls).toEqual([[361, 1]]);
        expect(topics.named(message('919', { topic_id: '361' })).topic_name).toBe('客服');
        expect(topics.named(message('2', { topic_id: '1' })).topic_name).toBe('通用');
        expect(topics.named(message('3', { thread_id: '361' })).topic_name).toBe('客服');
        expect(topics.named(message('4', { chat_id: '-100999', topic_id: null })).topic_name).toBeNull();
    });

    test('同一话题正在取时，后来的调用等这次取完再返回，不重复取', async () => {
        const topics = new Topics();
        const { tg, calls } = fakeTelegram({ '361': '客服' });
        const first = topics.fill(tg, [message('917', { topic_id: '361' })]);

        await topics.fill(tg, [message('918', { topic_id: '361' })]);

        expect(topics.name(FORUM, '361')).toBe('客服');
        expect(calls).toEqual([[361]]);
        await first;
    });

    test('早于 topic_id 入库、只有 thread_id 的消息也补名字', async () => {
        const topics = new Topics();
        const { tg, calls } = fakeTelegram({ '361': '客服' });
        const legacy = message('921', { thread_id: '361' });

        await topics.fill(tg, [legacy]);

        expect(calls).toEqual([[361]]);
        expect(topics.named(legacy).topic_name).toBe('客服');
    });

    test('超过一天的名字在下次用到时重取，改名立即生效', async () => {
        let now = 0;
        const topics = new Topics(() => now);
        const { tg, calls } = fakeTelegram({ '88': '产品反馈' });

        await topics.fill(tg, [message('905', { topic_id: '88' })]);
        now = 24 * 60 * 60_000;
        await topics.fill(tg, [message('906', { topic_id: '88' })]);
        topics.rename(FORUM, '88', '反馈');

        expect(calls).toEqual([[88], [88]]);
        expect(topics.name(FORUM, '88')).toBe('反馈');
    });

    test('话题被删后忘掉名字，改名后覆盖旧名字', async () => {
        const topics = new Topics();
        const { tg, calls } = fakeTelegram({ '361': '客服' });

        topics.remember(FORUM, [{ id: 361, title: '客服' }]);
        topics.rename(FORUM, '361', '售后');
        expect(topics.name(FORUM, '361')).toBe('售后');

        topics.forget(FORUM, '361');
        topics.forget(FORUM, '999');
        expect(topics.name(FORUM, '361')).toBeNull();

        await topics.fill(tg, [message('917', { topic_id: '361' })]);

        expect(calls).toEqual([[361]]);
        expect(topics.name(FORUM, '361')).toBe('客服');
    });

    test('forget 时还在取的结果不会把已删话题的名字写回缓存', async () => {
        const topics = new Topics();
        let release: (value: { id: number; title: string }[]) => void = () => undefined;
        const tg = { getForumTopicsById: () => new Promise((resolve) => (release = resolve as typeof release)) } as never;
        const running = topics.fill(tg, [message('917', { topic_id: '361' })]);

        await Promise.resolve();
        topics.forget(FORUM, '361');
        release([{ id: 361, title: '客服' }]);
        await running;

        expect(topics.name(FORUM, '361')).toBeNull();
    });

    test('forget 后新发起的取数不被旧请求结束时清掉，也不被旧结果覆盖', async () => {
        const topics = new Topics();
        const releases: ((value: { id: number; title: string }[]) => void)[] = [];
        const tg = { getForumTopicsById: () => new Promise((resolve) => releases.push(resolve as (typeof releases)[number])) } as never;
        const stale = topics.fill(tg, [message('917', { topic_id: '361' })]);

        await Promise.resolve();
        topics.forget(FORUM, '361');

        const fresh = topics.fill(tg, [message('918', { topic_id: '361' })]);
        const joined = topics.fill(tg, [message('919', { topic_id: '361' })]);

        await Promise.resolve();
        expect(releases).toHaveLength(2);
        releases[0]?.([{ id: 361, title: '旧名' }]);
        await stale;
        expect(topics.name(FORUM, '361')).toBeNull();

        releases[1]?.([{ id: 361, title: '新名' }]);
        await Promise.all([fresh, joined]);
        expect(topics.name(FORUM, '361')).toBe('新名');
        expect(releases).toHaveLength(2);
    });

    test('取名字失败时消息照常返回，话题名为 null', async () => {
        const topics = new Topics();
        const tg = { getForumTopicsById: async () => Promise.reject(new Error('FLOOD_WAIT_30')) } as never;

        await topics.fill(tg, [message('917', { topic_id: '361' })]);

        expect(topics.named(message('917', { topic_id: '361' }))).toMatchObject({ id: '917', topic_name: null });
    });
});

describe('发到话题的参数', () => {
    test('只给话题时发到话题，General 不带回复头', () => {
        expect(targetParams('361', null, null)).toEqual({ threadId: 361 });
        expect(targetParams('1', null, null)).toEqual({});
    });

    test('同时回复时以回复为准并带上话题，回复的消息不在这个话题里就拒绝', () => {
        expect(targetParams('361', 913, '361')).toEqual({ replyTo: 913, threadId: 361 });
        expect(targetParams('1', 40, '1')).toEqual({ replyTo: 40 });
        const rejection = (run: () => unknown): unknown => {
            try {
                run();
            } catch (error) {
                return error;
            }

            return null;
        };

        expect(rejection(() => targetParams('361', 905, '88'))).toMatchObject({ _tag: 'InvalidInput', detail: '消息 905 在话题 88 里，不在话题 361 里' });
        expect(rejection(() => targetParams('361', 905, null))).toMatchObject({ _tag: 'InvalidInput', detail: '消息 905 在话题之外，不在话题 361 里' });
    });
});

describe('inbox 按话题过滤', () => {
    test('只给这个话题的新消息与编辑，早于 topic_id 入库的按 thread_id 认，删除事件不在其中', () => {
        const inbox = new InboxStore(':memory:');

        inbox.recordMessage('new', message('905', { topic_id: '88', thread_id: '88' }));
        inbox.recordMessage('new', message('913', { topic_id: '361', thread_id: '361' }));
        inbox.recordMessage('new', message('700', { thread_id: '361' }));
        inbox.recordMessage('edit', message('913', { topic_id: '361', thread_id: '361', text: '改过' }));
        inbox.recordMessage('new', message('2', { topic_id: '1' }));
        inbox.recordDelete(FORUM, ['913']);

        const ids = (topicId: string) => inbox.read({ since: 0, limit: 10, chatId: FORUM, topicId }).events.map((event) => [event.kind, 'message' in event ? event.message.id : null]);

        expect(ids('361')).toEqual([
            ['new', '913'],
            ['new', '700'],
            ['edit', '913'],
        ]);
        expect(ids('1')).toEqual([['new', '2']]);
        inbox.close();
    });
});
