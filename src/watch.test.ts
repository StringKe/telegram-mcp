import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';

import { InvalidInput } from './errors.ts';
import type { MessageView } from './format.ts';
import { InboxStore } from './inbox.ts';
import { testApp } from './test-app.ts';
import { Topics } from './topics.ts';
import type { NamedMessage } from './topics.ts';
import { createWatch, watchLine, WATCH_PATH, type WatchSocket } from './watch.ts';

const FORUM = '-1001234567890';

const message = (id: string, fields: Partial<MessageView> = {}): MessageView => ({
    id,
    chat_id: FORUM,
    date: '2026-10-30T06:44:40.000Z',
    edited: false,
    edit_date: null,
    outgoing: false,
    sender: { id: '1000001', type: 'private', name: 'Alice', username: 'alice' },
    text: `m${id}`,
    reply_to_id: null,
    topic_id: '361',
    thread_id: '361',
    forward: null,
    media: null,
    ...fields,
});

const socket = (id: string) => {
    const frames: string[] = [];
    const closed: (number | undefined)[] = [];
    const ws: WatchSocket = {
        id,
        send: (text) => frames.push(text),
        close: (code) => closed.push(code),
    };

    return { ws, frames, closed };
};

const setup = (delays: Readonly<Record<string, number>> = {}, resolveDelay = 0) => {
    const inbox = new InboxStore(':memory:');
    const topics = new Topics();

    topics.rename(FORUM, '361', '客服');

    const watch = createWatch({
        inbox,
        topics,
        resolve: (chat, topicId) =>
            Effect.andThen(
                Effect.sleep(resolveDelay),
                chat === FORUM ? Effect.succeed({ chatId: FORUM, chatName: '示例群', topicId, topicName: topicId === null ? null : (topics.name(FORUM, topicId) ?? '未知') }) : Effect.fail(new InvalidInput({ detail: `找不到 ${chat}` })),
            ),
        fill: (entry) => Bun.sleep(delays[entry.id] ?? 0),
    });

    return { inbox, watch };
};

describe('盯新消息', () => {
    test('连上先发一帧确认，之后只推这个话题里别人发的新消息，按入库顺序；编辑不推，断开后不再推', async () => {
        const { inbox, watch } = setup({ '913': 30 });
        const { ws, frames } = socket('a');

        await watch.open(ws, { chat: FORUM, topic_id: '361' });
        inbox.recordMessage(
            'new',
            message('913', {
                media: { type: 'photo', file_name: null, mime_type: null, file_size: 57563 },
                text: '',
            }),
        );
        inbox.recordMessage('new', message('914', { text: '页面打不开', reply_to_id: '913' }));
        inbox.recordMessage('new', message('905', { topic_id: '88', thread_id: '88' }));
        inbox.recordMessage('new', message('916', { outgoing: true }));
        inbox.recordMessage('edit', message('914', { text: '改过' }));
        inbox.recordMessage('new', message('917'), 'catchup');
        await Bun.sleep(60);
        watch.close('a');
        inbox.recordMessage('new', message('918'));
        await Bun.sleep(10);

        expect(frames).toEqual(['开始盯 示例群 / 客服 的新消息，不含我发的', '示例群 / 客服 | Alice： [photo]（消息 913，话题 361）', '示例群 / 客服 | Alice：页面打不开（消息 914，回复 913，话题 361）', '示例群 / 客服 | Alice：m917（消息 917，话题 361，补收）']);
        expect(watch.watching()).toBe(0);
    });

    test('include_mine=true 时也推我发的；不限话题时推整个会话', async () => {
        const { inbox, watch } = setup();
        const { ws, frames } = socket('b');

        await watch.open(ws, { chat: FORUM, include_mine: 'true' });
        inbox.recordMessage('new', message('916', { outgoing: true, text: '照常用就行' }));
        inbox.recordMessage('new', message('905', { topic_id: '88', thread_id: '88', text: 'token 填错了' }));
        await Bun.sleep(10);

        expect(frames).toEqual(['开始盯 示例群 的新消息', '示例群 / 客服 | 我：照常用就行（消息 916，话题 361）', '示例群 | Alice：token 填错了（消息 905，话题 88）']);
    });

    test('解析会话期间就断开的连接不再订阅', async () => {
        const { inbox, watch } = setup({}, 20);
        const { ws, frames } = socket('d');
        const opened = watch.open(ws, { chat: FORUM });

        watch.close('d');
        await opened;
        inbox.recordMessage('new', message('919'));
        await Bun.sleep(10);

        expect(frames).toEqual([]);
        expect(watch.watching()).toBe(0);
    });

    test('参数不对或会话解析失败时发一帧原因并以 1008 断开', async () => {
        const { watch } = setup();
        const cases = [{}, { chat: FORUM, topic_id: 'abc' }, { chat: '@nobody' }];
        const results = [];

        for (const [index, query] of cases.entries()) {
            const { ws, frames, closed } = socket(`c${index}`);

            await watch.open(ws, query);
            results.push([frames[0], closed[0]]);
        }

        expect(results).toEqual([
            ['没有给 chat：/watch?chat=<会话>，可选 topic_id=<话题 id> 与 include_mine=true', 1008],
            ['topic_id 是数字字符串', 1008],
            ['开始盯消息失败：找不到 @nobody', 1008],
        ]);
        expect(watch.watching()).toBe(0);
    });
});

const named = (fields: Partial<MessageView>): NamedMessage => ({ ...message('1', { topic_id: null, thread_id: null, ...fields }), topic_name: null });

describe('按钮提示', () => {
    const button = (row: number, col: number) => ({ row, col, text: `b${row}${col}`, kind: 'callback' as const });

    test('带内联键盘或回复键盘的消息在括号里写按钮个数，没有键盘不写', () => {
        const inline: MessageView['markup'] = { type: 'inline', rows: [[button(0, 0), button(0, 1)], [button(1, 0)]] };
        const reply: MessageView['markup'] = { type: 'reply', rows: [[button(0, 0)]] };

        expect(watchLine('示例群', named({ markup: inline }), 'live')).toBe('示例群 | Alice：m1（消息 1，按钮 3 个）');
        expect(watchLine('示例群', named({ markup: reply }), 'catchup')).toBe('示例群 | Alice：m1（消息 1，按钮 1 个，补收）');
        expect(watchLine('示例群', named({ markup: { type: 'reply_hide' } }), 'live')).toBe('示例群 | Alice：m1（消息 1）');
        expect(watchLine('示例群', named({}), 'live')).toBe('示例群 | Alice：m1（消息 1）');
    });
});

describe('/watch 路由', () => {
    const daemon = testApp();

    beforeAll(() => daemon.start());
    afterAll(() => daemon.stop());

    test('真实端口上升级成 WebSocket；未登录时发一帧原因并断开', async () => {
        const ws = new WebSocket(`ws://127.0.0.1:${daemon.state.port}${WATCH_PATH}?chat=${FORUM}`);
        const frames: string[] = [];
        const code = await new Promise<number>((resolve) => {
            ws.onmessage = (event) => frames.push(String(event.data));
            ws.onclose = (event) => resolve(event.code);
        });

        expect(frames).toEqual(['开始盯消息失败：未登录，先在 telegram-mcp 目录运行 bun run login 登录']);
        expect(code).toBe(1008);
    });

    test('Host 不是本机回环地址的升级请求被拒', async () => {
        const response = await fetch(`${daemon.state.base}${WATCH_PATH}?chat=${FORUM}`, {
            headers: {
                host: 'evil.example',
                upgrade: 'websocket',
                connection: 'Upgrade',
                'sec-websocket-key': Buffer.from('the sample nonce').toString('base64'),
                'sec-websocket-version': '13',
            },
        });

        expect(response.status).toBe(403);
    });
});
