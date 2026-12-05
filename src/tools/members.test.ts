import { describe, expect, test } from 'bun:test';
import { tl, type TelegramClient } from '@mtcute/bun';
import { Effect } from 'effect';

import { classify, errorBody, InvalidInput } from '../errors.ts';
import { adminRightsView, checkMemberAction, GROUP_BAN_NOTE, kickMember, kindProblem, memberArgs, mergeAdminRights, parseUntil, registerMemberTools, restrictUntilProblem, runMemberAction, type MemberArgs } from './members.ts';

const rights = (extra: Partial<tl.RawChatAdminRights> = {}): tl.RawChatAdminRights => ({ _: 'chatAdminRights', ...extra });

const args = (extra: Partial<MemberArgs>): MemberArgs => ({ chat: '1', user: '@someone', action: 'ban', confirm: false, ...extra });

describe('管理员权限的合并', () => {
    test('保留没提到的字段，覆盖提到的', () => {
        expect(mergeAdminRights(rights({ deleteMessages: true, banUsers: true, pinMessages: true }), { ban_users: false, invite_users: true })).toEqual({ deleteMessages: true, pinMessages: true, inviteUsers: true });
    });

    test('丢掉 _，没有现有权限时从空开始', () => {
        const result = mergeAdminRights(null, { change_info: true });

        expect(result).toEqual({ changeInfo: true });
        expect('_' in result).toBe(false);
    });

    test('全部收回得到空对象', () => {
        expect(mergeAdminRights(rights({ postMessages: true }), { post_messages: false })).toEqual({});
    });

    test('其他字段（如 other、manageRanks）原样保留', () => {
        expect(mergeAdminRights(rights({ other: true, manageRanks: true }), { anonymous: true })).toEqual({ other: true, manageRanks: true, anonymous: true });
    });

    test('读回成对外字段名', () => {
        expect(adminRightsView(rights({ changeInfo: true, banUsers: false, manageCall: true }))).toEqual(['change_info', 'manage_call']);
        expect(adminRightsView(null)).toEqual([]);
    });
});

describe('成员动作的参数检查', () => {
    test('会影响成员的动作缺 confirm 时在联网前拒绝', () => {
        for (const extra of [{ action: 'ban' }, { action: 'kick' }, { action: 'restrict', permissions: { can_send_media: false } }, { action: 'promote', admin_rights: { delete_messages: true } }, { action: 'demote' }] as const) {
            expect(checkMemberAction(args(extra))).toBeInstanceOf(InvalidInput);
            expect(checkMemberAction(args({ ...extra, confirm: true }))).toBeNull();
        }
    });

    test('unban 和 set_rank 不需要 confirm', () => {
        expect(checkMemberAction(args({ action: 'unban' }))).toBeNull();
        expect(checkMemberAction(args({ action: 'set_rank', rank: '管理' }))).toBeNull();
    });

    test('字段只能用在对应的动作上', () => {
        expect(checkMemberAction(args({ action: 'ban', confirm: true, permissions: { can_send_media: false } }))).toBeInstanceOf(InvalidInput);
        expect(checkMemberAction(args({ action: 'restrict', confirm: true, permissions: { can_send_media: false }, admin_rights: { change_info: true } }))).toBeInstanceOf(InvalidInput);
        expect(checkMemberAction(args({ action: 'kick', confirm: true, until: '2999-01-01T00:00:00Z' }))).toBeInstanceOf(InvalidInput);
        expect(checkMemberAction(args({ action: 'demote', confirm: true, rank: 'x' }))).toBeInstanceOf(InvalidInput);
    });

    test('restrict 必须带 permissions，promote 必须带权限或头衔，set_rank 必须带 rank', () => {
        expect(checkMemberAction(args({ action: 'restrict', confirm: true }))).toBeInstanceOf(InvalidInput);
        expect(checkMemberAction(args({ action: 'restrict', confirm: true, permissions: {} }))).toBeInstanceOf(InvalidInput);
        expect(checkMemberAction(args({ action: 'promote', confirm: true }))).toBeInstanceOf(InvalidInput);
        expect(checkMemberAction(args({ action: 'promote', confirm: true, rank: '版主' }))).toBeNull();
        expect(checkMemberAction(args({ action: 'set_rank' }))).toBeInstanceOf(InvalidInput);
        expect(checkMemberAction(args({ action: 'set_rank', rank: '' }))).toBeNull();
    });

    test('user 要是 @用户名或数字 id', () => {
        expect(checkMemberAction(args({ action: 'unban', user: '+8613800000000' }))).toBeInstanceOf(InvalidInput);
        expect(checkMemberAction(args({ action: 'unban', user: '???' }))).toBeInstanceOf(InvalidInput);
        expect(checkMemberAction(args({ action: 'unban', user: '12345' }))).toBeNull();
    });

    test('rank 最长 16 字', () => {
        expect(memberArgs.safeParse({ chat: '1', user: '2', action: 'set_rank', rank: 'x'.repeat(17) }).success).toBe(false);
    });

    test('until 要带时区且在未来', () => {
        expect(parseUntil(undefined)).toBeUndefined();
        expect(parseUntil('2999-01-01T00:00:00Z')).toEqual(new Date('2999-01-01T00:00:00Z'));
        expect(parseUntil('2999-01-01T00:00:00')).toBeInstanceOf(InvalidInput);
        expect(parseUntil('2000-01-01T00:00:00Z')).toBeInstanceOf(InvalidInput);
        expect(checkMemberAction(args({ action: 'ban', confirm: true, until: 'tomorrow' }))).toBeInstanceOf(InvalidInput);
    });

    test('会话类型限制：restrict 只能超级群，promote、demote 不能普通群，普通群封禁不能定时', () => {
        expect(kindProblem('restrict', 'supergroup', false)).toBeNull();
        expect(kindProblem('restrict', 'channel', false)).not.toBeNull();
        expect(kindProblem('restrict', 'group', false)).not.toBeNull();
        expect(kindProblem('promote', 'group', false)).not.toBeNull();
        expect(kindProblem('promote', 'channel', false)).toBeNull();
        expect(kindProblem('demote', 'channel', false)).toBeNull();
        expect(kindProblem('ban', 'group', true)).not.toBeNull();
        expect(kindProblem('ban', 'group', false)).toBeNull();
    });
});

describe('踢出的两步', () => {
    const fakeTg = (unban: () => Promise<void>, calls: string[]) =>
        ({
            banChatMember: async () => void calls.push('ban'),
            unbanChatMember: async () => (calls.push('unban'), unban()),
        }) as unknown as TelegramClient;
    const target = (tg: TelegramClient, kind: 'group' | 'supergroup' | 'channel') => ({ tg, chat: 1, user: 2, kind });
    const noSleep = async () => {};

    test('频道和超级群先封禁再解封', async () => {
        const calls: string[] = [];

        await kickMember(target(fakeTg(async () => {}, calls), 'supergroup'), noSleep);
        expect(calls).toEqual(['ban', 'unban']);
    });

    test('普通群只需要移出，不解封', async () => {
        const calls: string[] = [];

        await kickMember(target(fakeTg(async () => {}, calls), 'group'), noSleep);
        expect(calls).toEqual(['ban']);
    });

    test('封禁成功、解封失败时得到 PartiallyApplied，applied 里有封禁', async () => {
        const calls: string[] = [];
        const caught = await kickMember(
            target(
                fakeTg(async () => Promise.reject(new tl.RpcError(400, 'CHAT_ADMIN_REQUIRED')), calls),
                'channel',
            ),
            noSleep,
        ).catch((error: unknown) => error);
        const body = errorBody(classify(caught, 'write'));

        expect(calls).toEqual(['ban', 'unban']);
        expect(body).toMatchObject({ code: 'CHAT_ADMIN_REQUIRED', applied: ['封禁'] });
        expect(body.message).toContain('封禁 已经改好');
    });

    test('封禁失败时原样抛出，不解封', async () => {
        const calls: string[] = [];
        const tg = { banChatMember: async () => Promise.reject(new tl.RpcError(400, 'USER_ADMIN_INVALID')), unbanChatMember: async () => void calls.push('unban') } as unknown as TelegramClient;

        await expect(kickMember(target(tg, 'channel'), noSleep)).rejects.toMatchObject({ text: 'USER_ADMIN_INVALID' });
        expect(calls).toEqual([]);
    });
});

describe('执行成员动作的前置检查', () => {
    const peers: Record<string, unknown> = {
        chat: { type: 'chat', chatType: 'group', displayName: '老群', inputPeer: { _: 'inputPeerChat', chatId: 1 }, id: 1, username: null },
        user: { type: 'user', displayName: '某人', isSelf: false, inputPeer: { _: 'inputPeerUser', userId: 2, accessHash: 1n }, id: 2, username: null, isBot: false },
        me: { type: 'user', displayName: '我', isSelf: true, inputPeer: { _: 'inputPeerSelf' }, id: 3, username: null, isBot: false },
    };

    const fakeTg = (chat: string, user: string, calls: string[]) =>
        new Proxy({} as TelegramClient, {
            get: (_target, name) => {
                if (name === 'getPeer') {
                    return async (peer: unknown) => peers[peer === 1 ? chat : user];
                }

                return async () => void calls.push(String(name));
            },
        });

    test('普通群上的 restrict 在发出任何修改前拒绝', async () => {
        const calls: string[] = [];

        await expect(runMemberAction(fakeTg('chat', 'user', calls), 1, args({ action: 'restrict', user: '2', confirm: true, permissions: { can_send_media: false } }))).rejects.toMatchObject({ _tag: 'InvalidInput' });
        expect(calls).toEqual([]);
    });

    test('对方其实是群或频道时拒绝', async () => {
        const calls: string[] = [];

        await expect(runMemberAction(fakeTg('chat', 'chat', calls), 1, args({ action: 'unban', user: '2' }))).rejects.toMatchObject({ _tag: 'InvalidInput' });
        expect(calls).toEqual([]);
    });

    test('对自己的账号封禁或踢出时拒绝', async () => {
        const calls: string[] = [];

        await expect(runMemberAction(fakeTg('chat', 'me', calls), 1, args({ action: 'ban', user: '2', confirm: true }))).rejects.toMatchObject({ _tag: 'InvalidInput' });
        expect(calls).toEqual([]);
    });

    test('普通群里 unban 是空操作，不发请求', async () => {
        const calls: string[] = [];
        const result = await runMemberAction(fakeTg('chat', 'user', calls), 1, args({ action: 'unban', user: '2' }));

        expect(result).toMatchObject({ ok: true, action: 'unban', noop: true });
        expect(calls).not.toContain('unbanChatMember');
    });
});

describe('restrict 的到期时间', () => {
    const until = new Date('2999-01-01T00:00:00Z');
    const seconds = Math.floor(until.getTime() / 1000);
    const current = (untilDate: number, extra: Partial<tl.RawChatBannedRights> = {}): tl.RawChatBannedRights => ({ _: 'chatBannedRights', untilDate, sendStickers: true, ...extra });

    test('没有现有限制或没有保留的旧限制时不冲突', () => {
        expect(restrictUntilProblem(null, { sendMedia: true }, { can_send_media: false }, until)).toBeNull();
        expect(restrictUntilProblem(current(0), { sendMedia: true }, { can_send_stickers: true, can_send_media: false }, until)).toBeNull();
    });

    test('旧限制永久、新的有 until 时拒绝，旧限制定时、新的没传 until 时也拒绝', () => {
        const merged = { sendStickers: true, sendMedia: true };

        expect(restrictUntilProblem(current(0), merged, { can_send_media: false }, until)).toContain('去掉');
        expect(restrictUntilProblem(current(seconds), merged, { can_send_media: false }, undefined)).toContain('2999-01-01T00:00:00.000Z');
    });

    test('到期时间一致时放行', () => {
        expect(restrictUntilProblem(current(seconds), { sendStickers: true, sendMedia: true }, { can_send_media: false }, until)).toBeNull();
        expect(restrictUntilProblem(current(0), { sendStickers: true, sendMedia: true }, { can_send_media: false }, undefined)).toBeNull();
    });

    test('只有被这次改动覆盖的旧项不算保留', () => {
        expect(restrictUntilProblem(current(0, { sendPhotos: true }), { sendStickers: true }, { can_send_media: true }, until)).toContain('永久');
        expect(restrictUntilProblem(current(0, { sendPhotos: true }), {}, { can_send_media: true, can_send_stickers: true }, until)).toBeNull();
    });
});

type Call = { name: string; args: unknown[] };

describe('runMemberAction 发出的请求', () => {
    const chatPeer = (chatType: string) => ({ type: 'chat', chatType, displayName: '某群', inputPeer: chatType === 'group' ? { _: 'inputPeerChat', chatId: 1 } : { _: 'inputPeerChannel', channelId: 1, accessHash: 1n }, id: 1, username: null });
    const userPeer = { type: 'user', displayName: '某人', isSelf: false, inputPeer: { _: 'inputPeerUser', userId: 2, accessHash: 1n }, id: 2, username: null, isBot: false };
    const noSleep = async () => {};

    const member = (extra: Record<string, unknown>) => ({ status: 'member', title: null, isMember: true, permissions: null, restrictions: null, ...extra });
    const restricted = (raw: Record<string, unknown>) => member({ status: 'restricted', restrictions: { raw: { _: 'chatBannedRights', untilDate: 0, ...raw }, untilDate: null } });
    const banned = () => member({ status: 'banned', restrictions: { raw: { _: 'chatBannedRights', untilDate: 0, viewMessages: true }, untilDate: null } });

    function tgWith(chatType: string, current: unknown, calls: Call[]): TelegramClient {
        return new Proxy({} as TelegramClient, {
            get: (_target, name) => {
                if (name === 'getPeer') {
                    return async (peer: unknown) => (peer === 1 ? chatPeer(chatType) : userPeer);
                }

                if (name === 'getChatMember') {
                    return async () => current;
                }

                return async (...args: unknown[]) => void calls.push({ name: String(name), args });
            },
        });
    }

    test('promote 合并现有权限并保留头衔', async () => {
        const calls: Call[] = [];
        const current = member({ status: 'admin', title: '版主', permissions: { _: 'chatAdminRights', deleteMessages: true, banUsers: true } });
        const result = await runMemberAction(tgWith('supergroup', current, calls), 1, args({ action: 'promote', user: '2', confirm: true, admin_rights: { ban_users: false, pin_messages: true } }), noSleep);

        expect(calls).toEqual([{ name: 'editAdminRights', args: [{ chatId: { _: 'inputPeerChannel', channelId: 1, accessHash: 1n }, userId: { _: 'inputPeerUser', userId: 2, accessHash: 1n }, rights: { deleteMessages: true, pinMessages: true }, rank: '版主' }] }]);
        expect(result).toMatchObject({ ok: true, action: 'promote', member: { status: 'admin', title: '版主' } });
    });

    test('promote 传 rank 时覆盖原头衔', async () => {
        const calls: Call[] = [];
        const current = member({ status: 'admin', title: '版主', permissions: { _: 'chatAdminRights', deleteMessages: true } });

        await runMemberAction(tgWith('channel', current, calls), 1, args({ action: 'promote', user: '2', confirm: true, rank: '编辑' }), noSleep);
        expect(calls[0]?.args[0]).toMatchObject({ rights: { deleteMessages: true }, rank: '编辑' });
    });

    test('promote 拒绝群主，也拒绝合并后一项权限都没有', async () => {
        const calls: Call[] = [];

        await expect(runMemberAction(tgWith('supergroup', member({ status: 'creator' }), calls), 1, args({ action: 'promote', user: '2', confirm: true, admin_rights: { change_info: true } }), noSleep)).rejects.toMatchObject({ _tag: 'InvalidInput' });
        await expect(runMemberAction(tgWith('supergroup', member({ status: 'admin', permissions: { _: 'chatAdminRights', pinMessages: true } }), calls), 1, args({ action: 'promote', user: '2', confirm: true, admin_rights: { pin_messages: false } }), noSleep)).rejects.toMatchObject({ _tag: 'InvalidInput' });
        expect(calls).toEqual([]);
    });

    test('restrict 把新权限并入现有限制并传给 restrictChatMember', async () => {
        const calls: Call[] = [];
        const current = restricted({ sendStickers: true, sendPhotos: true });

        await runMemberAction(tgWith('supergroup', current, calls), 1, args({ action: 'restrict', user: '2', confirm: true, permissions: { can_send_media: true, can_pin_messages: false } }), noSleep);
        expect(calls).toEqual([{ name: 'restrictChatMember', args: [{ chatId: { _: 'inputPeerChannel', channelId: 1, accessHash: 1n }, userId: { _: 'inputPeerUser', userId: 2, accessHash: 1n }, restrictions: { sendStickers: true, pinMessages: true } }] }]);
    });

    test('restrict 带 until 时传给 restrictChatMember', async () => {
        const calls: Call[] = [];

        await runMemberAction(tgWith('supergroup', member({}), calls), 1, args({ action: 'restrict', user: '2', confirm: true, until: '2999-01-01T00:00:00Z', permissions: { can_send_media: false } }), noSleep);
        expect(calls[0]?.args[0]).toMatchObject({ until: new Date('2999-01-01T00:00:00Z') });
    });

    test('restrict 与旧限制的到期时间不同时拒绝，不发请求', async () => {
        const calls: Call[] = [];

        await expect(runMemberAction(tgWith('supergroup', restricted({ sendStickers: true }), calls), 1, args({ action: 'restrict', user: '2', confirm: true, until: '2999-01-01T00:00:00Z', permissions: { can_send_media: false } }), noSleep)).rejects.toMatchObject({ _tag: 'InvalidInput' });
        expect(calls).toEqual([]);
    });

    test('restrict 拒绝群主和已被封禁的成员', async () => {
        const calls: Call[] = [];
        const permissions = { can_send_media: false };

        await expect(runMemberAction(tgWith('supergroup', member({ status: 'creator' }), calls), 1, args({ action: 'restrict', user: '2', confirm: true, permissions }), noSleep)).rejects.toMatchObject({ _tag: 'InvalidInput' });
        await expect(runMemberAction(tgWith('supergroup', banned(), calls), 1, args({ action: 'restrict', user: '2', confirm: true, permissions }), noSleep)).rejects.toMatchObject({ _tag: 'InvalidInput' });
        expect(calls).toEqual([]);
    });

    test('demote 清空权限和头衔', async () => {
        const calls: Call[] = [];

        await runMemberAction(tgWith('channel', member({ status: 'admin' }), calls), 1, args({ action: 'demote', user: '2', confirm: true }), noSleep);
        expect(calls[0]).toMatchObject({ name: 'editAdminRights', args: [{ rights: {}, rank: '' }] });
    });

    test('set_rank 空串变成 null，非空原样', async () => {
        const calls: Call[] = [];
        const tg = tgWith('supergroup', member({}), calls);

        await runMemberAction(tg, 1, args({ action: 'set_rank', user: '2', rank: '' }), noSleep);
        await runMemberAction(tg, 1, args({ action: 'set_rank', user: '2', rank: '管理' }), noSleep);
        expect(calls.map((call) => (call.args[0] as { rank: unknown }).rank)).toEqual([null, '管理']);
    });

    test('kick 拒绝已被封禁或已有限制的成员，不发请求', async () => {
        const calls: Call[] = [];

        await expect(runMemberAction(tgWith('supergroup', banned(), calls), 1, args({ action: 'kick', user: '2', confirm: true }), noSleep)).rejects.toMatchObject({ _tag: 'InvalidInput' });
        await expect(runMemberAction(tgWith('channel', restricted({ sendStickers: true }), calls), 1, args({ action: 'kick', user: '2', confirm: true }), noSleep)).rejects.toMatchObject({ _tag: 'InvalidInput' });
        expect(calls).toEqual([]);
    });

    test('kick 普通成员时先封禁再解封', async () => {
        const calls: Call[] = [];

        await runMemberAction(tgWith('supergroup', member({}), calls), 1, args({ action: 'kick', user: '2', confirm: true }), noSleep);
        expect(calls.map((call) => call.name)).toEqual(['banChatMember', 'unbanChatMember']);
    });

    test('普通群的 ban 只是移出，结果里带说明', async () => {
        const calls: Call[] = [];
        const result = await runMemberAction(tgWith('group', null, calls), 1, args({ action: 'ban', user: '2', confirm: true }), noSleep);

        expect(result).toMatchObject({ ok: true, action: 'ban', note: GROUP_BAN_NOTE, member: null });
    });

    test('超级群的 ban 没有说明，读回里是封禁状态', async () => {
        const calls: Call[] = [];
        const result = await runMemberAction(tgWith('supergroup', banned(), calls), 1, args({ action: 'ban', user: '2', confirm: true }), noSleep);

        expect(result).not.toHaveProperty('note');
        expect(result).toMatchObject({ member: { status: 'banned' } });
    });

    test('读回成员失败时结果里 member 是 null', async () => {
        const tg = new Proxy({} as TelegramClient, {
            get: (_target, name) => {
                if (name === 'getPeer') {
                    return async (peer: unknown) => (peer === 1 ? chatPeer('supergroup') : userPeer);
                }

                if (name === 'getChatMember') {
                    return async () => {
                        throw new Error('读回失败');
                    };
                }

                return async () => undefined;
            },
        });

        await expect(runMemberAction(tg, 1, args({ action: 'unban', user: '2' }), noSleep)).resolves.toMatchObject({ ok: true, member: null });
    });
});

describe('注册的处理函数里的确认关卡', () => {
    test('update_chat_member 的 ban 缺 confirm 时不碰网络', async () => {
        const untouched = new Proxy({} as TelegramClient, {
            get: (_target, name) => {
                throw new Error(`不该碰 tg.${String(name)}`);
            },
        });
        const handlers = new Map<string, { schema: { parse: (input: unknown) => unknown }; handler: (input: unknown) => Promise<{ isError?: boolean; content: { text: string }[] }> }>();
        const server = { registerTool: (name: string, config: { inputSchema: { parse: (input: unknown) => unknown } }, handler: never) => void handlers.set(name, { schema: config.inputSchema, handler }) };
        const context = { session: { call: (intent: Parameters<typeof classify>[1], run: (tg: TelegramClient) => Promise<unknown>) => Effect.tryPromise({ try: async () => run(untouched), catch: (error) => classify(error, intent) }) } };

        registerMemberTools(server as never, context as never);

        const entry = handlers.get('update_chat_member');
        const result = await entry?.handler(entry.schema.parse({ chat: '1', user: '2', action: 'ban' }));

        expect(result?.isError).toBe(true);
        expect(JSON.parse(result?.content[0]?.text ?? '{}')).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    });
});
