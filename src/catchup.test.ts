import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tl } from '@mtcute/bun';

import { Catchup, TICK_MS, wokeUp, type DialogHead } from './catchup.ts';
import type { MessageView } from './format.ts';
import { InboxStore } from './inbox.ts';

type FakeChat = Readonly<{ id: string; messages: readonly Readonly<{ id: number; date: string }>[]; idle?: boolean; fail?: unknown }>;

const AFTER = '2026-10-13T09:00:00.000Z';
const BEFORE = '2026-10-13T07:00:00.000Z';
const WATERMARK = '2026-10-13T08:00:00.000Z';

const view = (chatId: string, id: number, date: string): MessageView => ({
    id: String(id),
    chat_id: chatId,
    date,
    edited: false,
    edit_date: null,
    outgoing: false,
    sender: { id: '42', type: 'private', name: 'Alice', username: null },
    text: `m${id}`,
    reply_to_id: null,
    forward: null,
    media: null,
});

const range = (from: number, to: number, date = AFTER) => Array.from({ length: to - from + 1 }, (_, index) => ({ id: from + index, date }));

function head(chat: FakeChat): DialogHead {
    return {
        chatId: chat.id,
        lastId: chat.messages.at(-1)?.id ?? 0,
        idle: chat.idle ?? false,
        after: async (id, limit) => {
            if (chat.fail !== undefined) {
                throw chat.fail;
            }

            return chat.messages
                .filter((message) => message.id > id)
                .slice(0, limit)
                .map((message) => view(chat.id, message.id, message.date));
        },
        lastIdBefore: async (at) => chat.messages.filter((message) => message.date < at).at(-1)?.id ?? 0,
    };
}

const world = (chats: readonly FakeChat[]) =>
    async function* (): AsyncGenerator<DialogHead> {
        for (const chat of chats) {
            yield head(chat);
        }
    };

const dir = mkdtempSync(join(tmpdir(), 'telegram-catchup-'));
let opened = 0;

afterAll(() => rmSync(dir, { recursive: true }));

function store(watermark: string | null = WATERMARK): InboxStore {
    const inbox = new InboxStore(join(dir, `${++opened}.sqlite`));

    if (watermark !== null) {
        inbox.setWatermark(watermark);
    }

    return inbox;
}

const ids = (inbox: InboxStore, chatId: string): (readonly [number, string] | null)[] =>
    inbox.read({ since: 0, limit: 1000, chatId }).events.map((event) => ('message' in event ? [Number(event.message.id), event.source] : null));

describe('休眠检测', () => {
    test('定时器按时或稍晚跳动不算醒来', () => {
        expect(wokeUp(TICK_MS, TICK_MS)).toBe(false);
        expect(wokeUp(TICK_MS, TICK_MS + 5_000)).toBe(false);
        expect(wokeUp(TICK_MS, TICK_MS * 2)).toBe(false);
    });

    test('间隔比预期多出一个周期以上就是刚醒来', () => {
        expect(wokeUp(TICK_MS, TICK_MS * 2 + 1)).toBe(true);
        expect(wokeUp(TICK_MS, 8 * 3_600_000)).toBe(true);
    });
});

describe('补收', () => {
    test('到上限的会话下一轮从断点续补，补齐后不重复也不再排队', async () => {
        const inbox = store();
        const catchup = new Catchup(inbox, { messagesPerRun: 150, pauseMs: 0 });
        const source = world([{ id: 'a', messages: range(1, 250) }]);

        inbox.advance('a', 10);

        const first = await catchup.run(source);

        expect(first).toMatchObject({ messages_added: 150, pending_chats: 1 });
        expect(catchup.due(Date.now())).toBe(true);
        expect(inbox.progress('a')).toBe(160);

        const second = await catchup.run(source);

        expect(second).toMatchObject({ messages_added: 90, pending_chats: 0, retry_at: null });
        expect(ids(inbox, 'a')).toEqual(range(11, 250).map((message) => [message.id, 'catchup'] as const));
        expect(inbox.progress('a')).toBe(250);
    });

    test('补收完成前实时消息不推进进度；补收期间又断线会自动再跑一轮', async () => {
        const inbox = store();
        const catchup = new Catchup(inbox, { messagesPerRun: 5000, pauseMs: 0 });
        const source = world([{ id: 'a', messages: range(1, 20) }]);

        inbox.advance('a', 10);
        inbox.recordMessage('new', view('a', 20, AFTER));
        catchup.live('a', 20);
        expect(inbox.progress('a')).toBe(10);

        const first = catchup.run(source);

        catchup.disrupted();
        await first;

        expect(catchup.steady).toBe(false);
        expect(catchup.runningSince).not.toBeNull();

        await catchup.run(source);

        expect(catchup.steady).toBe(true);
        expect(ids(inbox, 'a')).toEqual([[20, 'live'], ...range(11, 19).map((message) => [message.id, 'catchup'] as const)]);

        catchup.live('a', 21);
        expect(inbox.progress('a')).toBe(21);
    });

    test('第一次运行只记基线；之后新出现的会话从水位之后补', async () => {
        const fresh = store(null);

        await new Catchup(fresh, { messagesPerRun: 5000, pauseMs: 0 }).run(world([{ id: 'b', messages: range(1, 5) }]));

        expect(fresh.progress('b')).toBe(5);
        expect(ids(fresh, 'b')).toEqual([]);
        expect(fresh.watermark()).not.toBeNull();

        const inbox = store();

        await new Catchup(inbox, { messagesPerRun: 5000, pauseMs: 0 }).run(world([{ id: 'c', messages: [...range(1, 3, BEFORE), ...range(4, 6)] }]));

        expect(ids(inbox, 'c')).toEqual([
            [4, 'catchup'],
            [5, 'catchup'],
            [6, 'catchup'],
        ]);
        expect(inbox.progress('c')).toBe(6);
    });

    test('一个会话失败不影响其他会话，失败的会话不让实时消息推进并退避重试', async () => {
        const inbox = store();
        const catchup = new Catchup(inbox, { messagesPerRun: 5000, pauseMs: 0 });

        inbox.advance('x', 1);
        inbox.advance('y', 1);

        const stats = await catchup.run(
            world([
                { id: 'x', messages: range(1, 3), fail: new Error('timeout') },
                { id: 'y', messages: range(1, 3) },
            ]),
        );

        expect(stats).toMatchObject({ messages_added: 2, failed_chats: [{ chat_id: 'x', error: 'timeout' }], pending_chats: 1 });
        expect(catchup.due(Date.now())).toBe(false);
        expect(catchup.due(Date.now() + TICK_MS)).toBe(true);

        catchup.live('x', 4);
        catchup.live('y', 4);
        expect([inbox.progress('x'), inbox.progress('y')]).toEqual([1, 4]);
    });

    test('长时间限流不原地等，结束这一轮并按秒数排到之后', async () => {
        const inbox = store();
        const catchup = new Catchup(inbox, { messagesPerRun: 5000, pauseMs: 0 });

        inbox.advance('f', 1);
        inbox.advance('g', 1);

        const stats = await catchup.run(
            world([
                { id: 'f', messages: range(1, 3), fail: tl.RpcError.fromTl({ _: 'rpc_error', errorCode: 420, errorMessage: 'FLOOD_WAIT_600' }) },
                { id: 'g', messages: range(1, 3) },
            ]),
        );

        expect(stats).toMatchObject({ dialogs_checked: 1, messages_added: 0 });
        expect(stats.error).not.toBeNull();
        expect(Date.parse(stats.retry_at ?? '')).toBeGreaterThanOrEqual(Date.now() + 599_000);
        expect(catchup.steady).toBe(false);
    });

    test('已归档且已读的会话：有进度记录照常补收，没有记录只记基线', async () => {
        const inbox = store();
        const catchup = new Catchup(inbox, { messagesPerRun: 5000, pauseMs: 0 });

        inbox.advance('known', 2);

        await catchup.run(
            world([
                { id: 'known', messages: range(1, 5), idle: true },
                { id: 'unknown', messages: range(1, 5), idle: true },
            ]),
        );

        expect(ids(inbox, 'known')).toEqual(range(3, 5).map((message) => [message.id, 'catchup'] as const));
        expect(inbox.progress('known')).toBe(5);
        expect(ids(inbox, 'unknown')).toEqual([]);
        expect(inbox.progress('unknown')).toBe(5);
    });

    test('SLOWMODE_WAIT 与 FLOOD_PREMIUM_WAIT 同样按限流处理：会话保留待补，排到之后重试', async () => {
        for (const text of ['SLOWMODE_WAIT_600', 'FLOOD_PREMIUM_WAIT_600']) {
            const inbox = store();
            const catchup = new Catchup(inbox, { messagesPerRun: 5000, pauseMs: 0 });

            inbox.advance('s', 1);

            const stats = await catchup.run(world([{ id: 's', messages: range(1, 3), fail: tl.RpcError.fromTl({ _: 'rpc_error', errorCode: 420, errorMessage: text }) }]));

            expect(stats).toMatchObject({ pending_chats: 1, failed_chats: [] });
            expect(stats.error).not.toBeNull();
            expect(Date.parse(stats.retry_at ?? '')).toBeGreaterThanOrEqual(Date.now() + 599_000);
            expect(inbox.progress('s')).toBe(1);
        }
    });

    test('stop 之后实时消息不推进进度，也不再排队重试', async () => {
        const inbox = store();
        const catchup = new Catchup(inbox, { messagesPerRun: 5000, pauseMs: 0 });

        inbox.advance('a', 1);
        await catchup.run(world([{ id: 'a', messages: range(1, 3) }]));
        expect(catchup.steady).toBe(true);

        catchup.stop();
        expect(catchup.steady).toBe(false);
        catchup.live('a', 9);
        expect(inbox.progress('a')).toBe(3);
        expect(catchup.due(Date.now() + 10 * 3_600_000)).toBe(false);
    });
});
