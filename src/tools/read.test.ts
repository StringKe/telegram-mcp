import { describe, expect, test } from 'bun:test';
import type { McpServer } from '@modelcontextprotocol/server';
import { Dialog, Long, Message, PeersIndex, type TelegramClient, type tl } from '@mtcute/bun';
import { Effect } from 'effect';

import { InvalidInput } from '../errors.ts';
import type { ToolContext } from './common.ts';
import { fetchHistory, listDialogs, planSearch, registerReadTools } from './read.ts';

const users = [1, 2, 3, 4].map((id): tl.RawUser => ({ _: 'user', id, accessHash: Long.ZERO, firstName: `用户${id}`, self: id === 4 }));
const peers = () => PeersIndex.from({ chats: [], users });
const title = (text: string): tl.RawTextWithEntities => ({ _: 'textWithEntities', text, entities: [] });
const input = (userId: number): tl.TypeInputPeer => ({ _: 'inputPeerUser', userId, accessHash: Long.ZERO });

function dialog(userId: number, pinned = false): Dialog {
    const raw: tl.RawDialog = {
        _: 'dialog',
        pinned,
        peer: { _: 'peerUser', userId },
        topMessage: 0,
        readInboxMaxId: 0,
        readOutboxMaxId: 0,
        unreadCount: 0,
        unreadMentionsCount: 0,
        unreadReactionsCount: 0,
        unreadPollVotesCount: 0,
        notifySettings: { _: 'peerNotifySettings' },
    };

    return new Dialog(raw, peers(), new Map());
}

const message = (id: number): Message => new Message({ _: 'message', id, peerId: { _: 'peerUser', userId: 1 }, fromId: { _: 'peerUser', userId: 1 }, date: 1_700_000_000, message: `m${id}` }, peers());

describe('list_dialogs 的文件夹', () => {
    // 文件夹「工作」：置顶 4（收藏夹，id 4 是自己），包含 1、2、3；主列表（最近在前）里只有 2、3、1，文件夹置顶的 4 不在其中。
    const folder: tl.RawDialogFilter = { _: 'dialogFilter', id: 5, title: title('工作'), pinnedPeers: [{ _: 'inputPeerSelf' }, input(3)], includePeers: [input(1), input(2)], excludePeers: [] };

    const fakeTg = (calls: string[]) =>
        ({
            getFolders: async () => ({ filters: [{ _: 'dialogFilterDefault' }, folder] }),
            getMe: async () => ({ inputPeer: { _: 'inputPeerUser', userId: 777, accessHash: 1n } }),
            getPeerDialogs: async (requested: tl.TypeInputPeer[]) => {
                // 真实的 mtcute 对数组里的 inputPeerSelf 会抛「Invalid peer」。
                if (requested.some((peer) => peer._ === 'inputPeerSelf')) {
                    throw new Error('Invalid peer: inputPeerSelf');
                }

                calls.push(`getPeerDialogs:${requested.map((peer) => peer._).join(',')}`);

                return [dialog(4), dialog(3)];
            },
            iterDialogs: async function* (params: Record<string, unknown>) {
                calls.push(`iterDialogs:${JSON.stringify(params)}`);
                yield* [dialog(2), dialog(3), dialog(1)];
            },
        }) as unknown as TelegramClient;

    test('文件夹里置顶的会话排在最前并标为置顶，扫描时不重复；主列表里的顺序保持', async () => {
        const calls: string[] = [];
        const { dialogs } = await listDialogs(fakeTg(calls), { limit: 10, unread_only: false, folder: '工作' });

        expect(dialogs.map((view) => [view.chat.id, view.is_pinned])).toEqual([
            ['4', true],
            ['3', true],
            ['2', false],
            ['1', false],
        ]);
        expect(calls[0]).toBe('getPeerDialogs:inputPeerUser,inputPeerUser');
        expect(calls[1]).toContain('"archived":"keep"');
        expect(calls[1]).not.toContain('folder');
    });

    test('limit 小时置顶的先占位，不被主列表挤掉', async () => {
        const { dialogs } = await listDialogs(fakeTg([]), { limit: 1, unread_only: false, folder: 5 });

        expect(dialogs.map((view) => view.chat.id)).toEqual(['4']);
    });

    test('不指定文件夹时按主列表的置顶状态，只传 limit，不取文件夹置顶', async () => {
        const calls: string[] = [];
        const tg = { ...fakeTg(calls), iterDialogs: async function* () { yield* [dialog(1, true), dialog(2)]; } } as unknown as TelegramClient;
        const { dialogs } = await listDialogs(tg, { limit: 10, unread_only: false, folder: undefined });

        expect(dialogs.map((view) => [view.chat.id, view.is_pinned])).toEqual([['1', true], ['2', false]]);
        expect(calls).toEqual([]);
    });

    test('文件夹不存在时在取会话之前就报错', async () => {
        const calls: string[] = [];

        await expect(listDialogs(fakeTg(calls), { limit: 10, unread_only: false, folder: '没有' })).rejects.toBeInstanceOf(InvalidInput);
        expect(calls).toEqual([]);
    });
});

describe('get_history 的翻页参数', () => {
    const chatPeer = { _: 'inputPeerChat', chatId: 1 } as const;
    const forumTg = (record: (name: string, params: unknown) => void, reply: Message[]) =>
        ({
            getHistory: async (_peer: unknown, params: unknown) => {
                record('getHistory', params);

                return reply;
            },
            searchMessages: async (params: unknown) => {
                record('searchMessages', params);

                return reply;
            },
            getPeer: async () => ({ type: 'chat', isForum: true, id: 600, displayName: '话题群' }),
        }) as unknown as TelegramClient;

    test('after_id：getHistory 从 after_id+1 往新的一侧取，结果从旧到新', async () => {
        const seen: [string, unknown][] = [];
        const page = await fetchHistory(forumTg((name, params) => seen.push([name, params]), [message(103), message(102), message(101)]), chatPeer, { limit: 2, after_id: '100' });

        expect(seen).toEqual([['getHistory', { limit: 3, reverse: true, offset: { id: 101, date: 0 } }]]);
        expect(page.items.map((item) => item.id)).toEqual([101, 102]);
        expect(page.hasMore).toBe(true);
    });

    test('after_id 追到最新：窗口里混进 after_id 及更旧的消息，has_more 为 false', async () => {
        const page = await fetchHistory(forumTg(() => {}, [message(99), message(100), message(101)]), chatPeer, { limit: 2, after_id: '100' });

        expect(page).toMatchObject({ hasMore: false });
        expect(page.items.map((item) => item.id)).toEqual([101]);
    });

    test('话题里的 after_id：searchMessages 带负的 addOffset', async () => {
        const seen: [string, unknown][] = [];

        await fetchHistory(forumTg((name, params) => seen.push([name, params]), []), chatPeer, { limit: 2, after_id: '100', topic_id: '40' });

        expect(seen).toEqual([['searchMessages', { chatId: chatPeer, threadId: 40, limit: 3, offset: 101, addOffset: -3 }]]);
    });

    test('before_id：普通会话用 maxId，话题用 offset', async () => {
        const seen: [string, unknown][] = [];

        await fetchHistory(forumTg((name, params) => seen.push([name, params]), []), chatPeer, { limit: 2, before_id: '50' });
        await fetchHistory(forumTg((name, params) => seen.push([name, params]), []), chatPeer, { limit: 2, before_id: '50', topic_id: '40' });

        expect(seen).toEqual([
            ['getHistory', { limit: 3, maxId: 50 }],
            ['searchMessages', { chatId: chatPeer, threadId: 40, limit: 3, offset: 50 }],
        ]);
    });
});

describe('search_messages 的参数组合', () => {
    test('cursor 与 chat 同传被拒', () => {
        expect(planSearch({ chat: '@a', cursor: '1.2.e..' })).toMatchObject({ _tag: 'InvalidInput' });
    });

    test('before_id、topic_id 缺 chat 被拒', () => {
        expect(planSearch({ before_id: '5' })).toMatchObject({ _tag: 'InvalidInput' });
        expect(planSearch({ topic_id: '5' })).toMatchObject({ _tag: 'InvalidInput' });
    });

    test('from_user 不带 chat 时不能翻页；邀请链接当 from_user 被拒', () => {
        expect(planSearch({ from_user: '@bobby', cursor: '1.2.e..' })).toMatchObject({ _tag: 'InvalidInput' });
        expect(planSearch({ from_user: 'https://t.me/+abc' })).toMatchObject({ _tag: 'InvalidInput' });
    });

    test('坏游标被拒，好游标解出位置', () => {
        expect(planSearch({ cursor: 'abc' })).toMatchObject({ _tag: 'InvalidInput' });
        expect(planSearch({ cursor: '1.2.c.77.' })).toEqual({ kind: 'global', offset: { rate: 1, id: 2, peer: { _: 'inputPeerChat', chatId: 77 } } });
    });

    test('三种搜法各自归类', () => {
        expect(planSearch({ chat: '@a', before_id: '5' })).toMatchObject({ kind: 'chat' });
        expect(planSearch({ from_user: '@bobby' })).toEqual({ kind: 'sender', from: 'bobby' });
        expect(planSearch({})).toEqual({ kind: 'global', offset: null });
    });
});

describe('工具入口', () => {
    type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text: string }[] }>;

    function register(tg: unknown) {
        const handlers = new Map<string, Handler>();
        const server = { registerTool: (name: string, _config: unknown, handler: Handler) => void handlers.set(name, handler) } as unknown as McpServer;
        const context = {
            session: {
                call: (_intent: string, run: (tg: unknown) => Promise<unknown>) => Effect.promise(() => run(tg)),
                topics: { fill: async () => {}, named: (view: unknown) => view },
            },
        } as unknown as ToolContext;

        registerReadTools(server, context);

        return async (name: string, args: Record<string, unknown>) => JSON.parse((await handlers.get(name)?.(args))?.content[0]?.text ?? '{}') as Record<string, unknown>;
    }

    test('search_messages：cursor+chat、缺 chat 的 before_id 在打网络之前被拒', async () => {
        const calls: string[] = [];
        const call = register(new Proxy({}, { get: (_target, key) => () => void calls.push(String(key)) }));

        expect(await call('search_messages', { query: 'x', chat: '@a', cursor: '1.2.e..', limit: 20 })).toMatchObject({ error: { code: 'INVALID_INPUT' } });
        expect(await call('search_messages', { query: 'x', before_id: '5', limit: 20 })).toMatchObject({ error: { code: 'INVALID_INPUT' } });
        expect(calls).toEqual([]);
    });

    test('search_messages 全局：满页给 next_cursor；最后一条的会话编不出游标时仍 has_more 并给说明', async () => {
        const page = (peer: tl.TypeInputPeer) => Object.assign([message(11), message(10)], { next: { rate: 1, id: 10, peer } });
        const ok = register({ searchGlobal: async () => page({ _: 'inputPeerChat', chatId: 77 }) });
        const broken = register({
            searchGlobal: async () => page({ _: 'mtcute.dummyInputPeerMinUser', userId: 1 } as never),
            resolvePeer: async () => Promise.reject(new Error('没缓存')),
        });

        expect(await ok('search_messages', { query: 'x', limit: 2 })).toMatchObject({ has_more: true, next_cursor: '1.10.c.77.' });

        const result = await broken('search_messages', { query: 'x', limit: 2 });

        expect(result).toMatchObject({ has_more: true });
        expect('next_cursor' in result).toBe(false);
        expect(typeof result['note']).toBe('string');
    });
});
