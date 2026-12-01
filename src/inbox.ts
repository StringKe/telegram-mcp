import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Context, Effect, Layer } from 'effect';

import { Settings } from './config.ts';
import type { MessageView } from './format.ts';

export type Source = 'live' | 'catchup';

export type InboxEvent = Readonly<
    | { cursor: string; kind: 'new' | 'edit'; source: Source; chat_id: string; received_at: string; message: MessageView }
    | { cursor: string; kind: 'delete'; source: Source; chat_id: string | null; received_at: string; message_ids: readonly string[] }
>;

export type InboxPage = Readonly<{ events: readonly InboxEvent[]; next_cursor: string; has_more: boolean }>;

export type InboxQuery = Readonly<{ since: number | null; limit: number; chatId: string | null; topicId?: string }>;

type Row = Readonly<{ cursor: number; kind: string; source: string; chat_id: string | null; received_at: string; payload: string }>;

export type NewMessageListener = (message: MessageView, source: Source) => void;

export class InboxStore {
    readonly #db: Database;
    readonly #listeners = new Set<NewMessageListener>();

    constructor(path: string) {
        if (path !== ':memory:') {
            mkdirSync(dirname(path), { recursive: true });
        }

        this.#db = new Database(path, { create: true });
        this.#db.run('PRAGMA journal_mode = WAL');
        this.#db.run('CREATE TABLE IF NOT EXISTS events (cursor INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, chat_id TEXT, received_at TEXT NOT NULL, payload TEXT NOT NULL)');
        this.#addColumn('message_id', 'INTEGER');
        this.#addColumn('source', "TEXT NOT NULL DEFAULT 'live'");
        this.#db.run('CREATE INDEX IF NOT EXISTS events_chat ON events (chat_id, cursor)');
        this.#db.run('CREATE INDEX IF NOT EXISTS events_received ON events (received_at)');
        this.#db.run("CREATE UNIQUE INDEX IF NOT EXISTS events_new_message ON events (chat_id, message_id) WHERE kind = 'new'");
        this.#db.run('CREATE TABLE IF NOT EXISTS chat_progress (chat_id TEXT PRIMARY KEY, max_message_id INTEGER NOT NULL)');
        this.#db.run('CREATE TABLE IF NOT EXISTS catchup_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    }

    /** 最近一次确认全部会话都已入库的时刻（UTC ISO）；为空表示还没建立过基线。 */
    watermark(): string | null {
        return this.#db.query<{ value: string }, []>("SELECT value FROM catchup_state WHERE key = 'watermark'").get()?.value ?? null;
    }

    setWatermark(at: string): void {
        this.#db.query("INSERT INTO catchup_state (key, value) VALUES ('watermark', $at) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run({ $at: at });
    }

    /** 同一会话的同一条新消息只入一次，返回这次是否真的写入。 */
    recordMessage(kind: 'new' | 'edit', message: MessageView, source: Source = 'live'): boolean {
        const recorded = this.#insert(kind, source, message.chat_id, Number(message.id), JSON.stringify(message));

        if (recorded && kind === 'new') {
            this.#listeners.forEach((listener) => listener(message, source));
        }

        return recorded;
    }

    /** 每条第一次入库的新消息（实时收到与补收）通知一次，返回取消订阅。 */
    onNewMessage(listener: NewMessageListener): () => void {
        this.#listeners.add(listener);

        return () => this.#listeners.delete(listener);
    }

    recordDelete(chatId: string | null, messageIds: readonly string[]): void {
        this.#insert('delete', 'live', chatId, null, JSON.stringify(messageIds));
    }

    progress(chatId: string): number | null {
        return this.#db.query<{ max_message_id: number }, [string]>('SELECT max_message_id FROM chat_progress WHERE chat_id = ?').get(chatId)?.max_message_id ?? null;
    }

    advance(chatId: string, messageId: number): void {
        this.#db
            .query('INSERT INTO chat_progress (chat_id, max_message_id) VALUES ($chat, $id) ON CONFLICT (chat_id) DO UPDATE SET max_message_id = MAX(max_message_id, excluded.max_message_id)')
            .run({ $chat: chatId, $id: messageId });
    }

    /** 只删事件，chat_progress 留着，补收不会把删掉的旧消息再灌回来。 */
    prune(before: string): number {
        return this.#db.query('DELETE FROM events WHERE received_at < $before').run({ $before: before }).changes;
    }

    /** 不带 since 时取最近 limit 条，带 since 时从它之后往新的方向翻页；两种都按 cursor 升序返回。按话题过滤时早于 topic_id 入库的事件按 thread_id 认，删除事件不在其中。 */
    read(query: InboxQuery): InboxPage {
        const chatFilter = `${query.chatId === null ? '' : ' AND chat_id = $chat'}${query.topicId === undefined ? '' : " AND COALESCE(json_extract(payload, '$.topic_id'), json_extract(payload, '$.thread_id')) = $topic"}`;
        const params = { $since: query.since ?? 0, $limit: query.limit + 1, ...(query.chatId === null ? {} : { $chat: query.chatId }), ...(query.topicId === undefined ? {} : { $topic: query.topicId }) };
        const sql =
            query.since === null
                ? `SELECT * FROM (SELECT * FROM events WHERE cursor > $since${chatFilter} ORDER BY cursor DESC LIMIT $limit) ORDER BY cursor ASC`
                : `SELECT * FROM events WHERE cursor > $since${chatFilter} ORDER BY cursor ASC LIMIT $limit`;
        const rows = this.#db.query<Row, Record<string, string | number>>(sql).all(params);
        const hasMore = rows.length > query.limit;
        const page = query.since === null ? rows.slice(hasMore ? 1 : 0) : rows.slice(0, query.limit);
        const last = page.at(-1)?.cursor ?? query.since ?? this.#maxCursor();

        return { events: page.map((row) => toEvent(row)), next_cursor: String(last), has_more: query.since === null ? false : hasMore };
    }

    close(): void {
        this.#db.close();
    }

    #insert(kind: string, source: Source, chatId: string | null, messageId: number | null, payload: string): boolean {
        return (
            this.#db
                .query('INSERT OR IGNORE INTO events (kind, source, chat_id, message_id, received_at, payload) VALUES ($kind, $source, $chat, $message, $at, $payload)')
                .run({ $kind: kind, $source: source, $chat: chatId, $message: messageId, $at: new Date().toISOString(), $payload: payload }).changes > 0
        );
    }

    /** 早期版本建的 events 表没有这两列。 */
    #addColumn(name: string, definition: string): void {
        const columns = this.#db.query<{ name: string }, []>('PRAGMA table_info(events)').all();

        if (!columns.some((column) => column.name === name)) {
            this.#db.run(`ALTER TABLE events ADD COLUMN ${name} ${definition}`);
        }
    }

    #maxCursor(): number {
        return this.#db.query<{ cursor: number | null }, []>('SELECT MAX(cursor) AS cursor FROM events').get()?.cursor ?? 0;
    }
}

function toEvent(row: Row): InboxEvent {
    const base = { cursor: String(row.cursor), source: row.source === 'catchup' ? ('catchup' as const) : ('live' as const), received_at: row.received_at };

    if (row.kind === 'delete') {
        const messageIds: string[] = JSON.parse(row.payload);

        return { ...base, kind: 'delete', chat_id: row.chat_id, message_ids: messageIds };
    }

    const message: MessageView = JSON.parse(row.payload);

    return { ...base, kind: row.kind === 'edit' ? 'edit' : 'new', chat_id: message.chat_id, message };
}

export class Inbox extends Context.Service<Inbox>()('telegram/Inbox', {
    make: Effect.gen(function* () {
        const settings = yield* Settings;

        return yield* Effect.acquireRelease(
            Effect.sync(() => new InboxStore(settings.paths.inbox)),
            (store) => Effect.sync(() => store.close()),
        );
    }),
}) {
    static readonly layer = Layer.effect(this, this.make);
}
