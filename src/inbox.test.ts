import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { MessageView } from './format.ts';
import { InboxStore } from './inbox.ts';

const message = (chatId: string, id: string): MessageView => ({
    id,
    chat_id: chatId,
    date: '2026-10-13T08:00:00.000Z',
    edited: false,
    edit_date: null,
    outgoing: false,
    sender: { id: '42', type: 'private', name: 'Alice', username: null },
    text: `m${id}`,
    reply_to_id: null,
    forward: null,
    media: null,
});

function seeded(): InboxStore {
    const store = new InboxStore(':memory:');

    store.recordMessage('new', message('100', '1'));
    store.recordMessage('new', message('200', '1'));
    store.recordMessage('edit', message('100', '1'));
    store.recordDelete('-1003', ['7', '8']);
    store.recordMessage('new', message('100', '2'));

    return store;
}

describe('InboxStore', () => {
    test('从 cursor 之后按升序翻页，next_cursor 接得上', () => {
        const store = seeded();
        const first = store.read({ since: 0, limit: 2, chatId: null });

        expect(first.events.map((event) => event.cursor)).toEqual(['1', '2']);
        expect(first).toMatchObject({ next_cursor: '2', has_more: true });

        const second = store.read({ since: Number(first.next_cursor), limit: 10, chatId: null });

        expect(second.events.map((event) => event.kind)).toEqual(['edit', 'delete', 'new']);
        expect(second.events[1]).toMatchObject({ kind: 'delete', chat_id: '-1003', message_ids: ['7', '8'] });
        expect(second).toMatchObject({ next_cursor: '5', has_more: false });

        expect(store.read({ since: 5, limit: 10, chatId: null })).toEqual({ events: [], next_cursor: '5', has_more: false });
    });

    test('不带 cursor 时给最近 limit 条，按会话过滤', () => {
        const store = seeded();
        const latest = store.read({ since: null, limit: 2, chatId: '100' });

        expect(latest.events.map((event) => [event.cursor, event.kind])).toEqual([
            ['3', 'edit'],
            ['5', 'new'],
        ]);
        expect(latest.next_cursor).toBe('5');
    });

    test('空库不带 cursor 时 next_cursor 为 0', () => {
        expect(new InboxStore(':memory:').read({ since: null, limit: 5, chatId: null })).toEqual({ events: [], next_cursor: '0', has_more: false });
    });
});

describe('补收的去重与进度', () => {
    const dir = mkdtempSync(join(tmpdir(), 'telegram-inbox-'));

    afterAll(() => rmSync(dir, { recursive: true }));

    test('实时已收的消息补收时不重复入库，编辑事件不受影响，source 标明来源', () => {
        const store = new InboxStore(join(dir, 'dedupe.sqlite'));

        expect(store.recordMessage('new', message('100', '5'))).toBe(true);
        expect(store.recordMessage('new', message('100', '5'), 'catchup')).toBe(false);
        expect(store.recordMessage('new', message('200', '5'), 'catchup')).toBe(true);
        expect(store.recordMessage('edit', message('100', '5'))).toBe(true);

        expect(store.read({ since: 0, limit: 10, chatId: null }).events.map((event) => [event.kind, event.chat_id, event.source])).toEqual([
            ['new', '100', 'live'],
            ['new', '200', 'catchup'],
            ['edit', '100', 'live'],
        ]);
        store.close();
    });

    test('进度首次为空，只前进不后退', () => {
        const store = new InboxStore(join(dir, 'progress.sqlite'));

        expect(store.progress('100')).toBeNull();
        store.advance('100', 40);
        store.advance('100', 12);
        store.advance('200', 7);

        expect([store.progress('100'), store.progress('200')]).toEqual([40, 7]);
        store.close();
    });

    test('早期结构的库打开后补上新列，旧事件按实时读出', () => {
        const path = join(dir, 'legacy.sqlite');
        const legacy = new Database(path, { create: true });

        legacy.run('CREATE TABLE events (cursor INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, chat_id TEXT, received_at TEXT NOT NULL, payload TEXT NOT NULL)');
        legacy.query('INSERT INTO events (kind, chat_id, received_at, payload) VALUES (?, ?, ?, ?)').run('new', '100', '2026-10-13T08:00:00.000Z', JSON.stringify(message('100', '1')));
        legacy.close();

        const store = new InboxStore(path);

        expect(store.recordMessage('new', message('100', '2'), 'catchup')).toBe(true);
        expect(store.read({ since: 0, limit: 10, chatId: null }).events.map((event) => ['message' in event ? event.message.id : null, event.source])).toEqual([
            ['1', 'live'],
            ['2', 'catchup'],
        ]);
        store.close();
    });

    test('过期清理只删事件，进度保留', () => {
        const store = new InboxStore(join(dir, 'prune.sqlite'));

        store.recordMessage('new', message('100', '9'));
        store.advance('100', 9);

        expect(store.prune('2000-01-01T00:00:00.000Z')).toBe(0);
        expect(store.prune('2999-01-01T00:00:00.000Z')).toBe(1);
        expect(store.read({ since: 0, limit: 10, chatId: null }).events).toEqual([]);
        expect(store.progress('100')).toBe(9);
        store.close();
    });
});
