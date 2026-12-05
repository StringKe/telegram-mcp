import { describe, expect, test } from 'bun:test';
import { Long, tl, type TelegramClient } from '@mtcute/bun';

import { Effect } from 'effect';

import { classify, errorBody, InvalidInput } from '../errors.ts';
import { applySettings, checkCreateChat, checkDeleteChat, checkSettings, deleteChat, forumMode, memberPeers, permissionsView, registerChannelTools, settingsSchema, signatureFlags, toChannel, toRestrictions, unsupportedSettings } from './channels.ts';

/** 任何调用都说明联网前的检查漏了。 */
const untouched = new Proxy({} as TelegramClient, {
    get: (_target, name) => {
        throw new Error(`不该碰 tg.${String(name)}`);
    },
});

/** 只回答 getPeer，其余调用记下来。 */
function fakeTg(chat: Record<string, unknown>, calls: string[] = []): TelegramClient {
    return new Proxy({} as TelegramClient, {
        get: (_target, name) => {
            if (name === 'getPeer') {
                return async () => chat;
            }

            return async (...args: unknown[]) => {
                calls.push(`${String(name)}:${args.length}`);
            };
        },
    });
}

const channel = (extra: Record<string, unknown> = {}) => ({ type: 'chat', chatType: 'channel', displayName: '我的频道', isCreator: true, inputPeer: { _: 'inputPeerChannel', channelId: 7, accessHash: 1n }, id: 1, username: null, ...extra });

describe('权限的合并', () => {
    test('只传一项时保留现有的其他限制', () => {
        const current: tl.RawChatBannedRights = { _: 'chatBannedRights', untilDate: 0, sendStickers: true, pinMessages: true };

        expect(toRestrictions(current, { can_send_media: false })).toEqual({ sendStickers: true, pinMessages: true, sendMedia: true, sendPhotos: true, sendVideos: true, sendRoundvideos: true, sendAudios: true, sendVoices: true, sendDocs: true });
    });

    test('允许语义取反：true 解除禁止，false 加上禁止', () => {
        const current: tl.RawChatBannedRights = { _: 'chatBannedRights', untilDate: 0, sendStickers: true, embedLinks: true };

        expect(toRestrictions(current, { can_send_stickers: true, can_send_polls: false })).toEqual({ embedLinks: true, sendPolls: true });
    });

    test('丢掉 _ 与 untilDate，false 的项也不留', () => {
        const current: tl.RawChatBannedRights = { _: 'chatBannedRights', untilDate: 1_900_000_000, sendGifs: false, changeInfo: true };
        const result = toRestrictions(current, { can_invite_users: true });

        expect(result).toEqual({ changeInfo: true });
        expect('_' in result).toBe(false);
        expect('untilDate' in result).toBe(false);
    });

    test('全部放开时得到空对象，没有现有限制时从空开始', () => {
        expect(toRestrictions({ _: 'chatBannedRights', untilDate: 0, sendMessages: true }, { can_send_messages: true })).toEqual({});
        expect(toRestrictions(null, { can_pin_messages: false })).toEqual({ pinMessages: true });
        expect(toRestrictions(undefined, {})).toEqual({});
    });

    test('每个对外字段映射到各自的 bannedRights 字段', () => {
        const all = toRestrictions(null, { can_send_messages: false, can_send_media: false, can_send_stickers: false, can_send_gifs: false, can_send_polls: false, can_add_web_previews: false, can_invite_users: false, can_pin_messages: false, can_change_info: false, can_manage_topics: false });

        expect(Object.keys(all).toSorted()).toEqual(['changeInfo', 'embedLinks', 'inviteUsers', 'manageTopics', 'pinMessages', 'sendAudios', 'sendDocs', 'sendGifs', 'sendMedia', 'sendMessages', 'sendPhotos', 'sendPlain', 'sendPolls', 'sendRoundvideos', 'sendStickers', 'sendVideos', 'sendVoices']);
    });

    test('放开发媒体时连同细项一起解除，禁止时整组加上', () => {
        const current: tl.RawChatBannedRights = { _: 'chatBannedRights', untilDate: 0, sendPhotos: true, sendVideos: true, sendDocs: true, pinMessages: true };

        expect(toRestrictions(current, { can_send_media: true })).toEqual({ pinMessages: true });
        expect(Object.keys(toRestrictions(null, { can_send_media: false })).toSorted()).toEqual(['sendAudios', 'sendDocs', 'sendMedia', 'sendPhotos', 'sendRoundvideos', 'sendVideos', 'sendVoices']);
    });

    test('放开发文字时连同 sendPlain 一起解除', () => {
        expect(toRestrictions({ _: 'chatBannedRights', untilDate: 0, sendPlain: true, sendMessages: true }, { can_send_messages: true })).toEqual({});
        expect(Object.keys(toRestrictions(null, { can_send_messages: false })).toSorted()).toEqual(['sendMessages', 'sendPlain']);
    });

    test('读回时细项被禁也算不允许', () => {
        expect(permissionsView({ _: 'chatBannedRights', untilDate: 0, sendPhotos: true })).toMatchObject({ can_send_media: false, can_send_messages: true });
        expect(permissionsView({ _: 'chatBannedRights', untilDate: 0, sendPlain: true })).toMatchObject({ can_send_messages: false, can_send_media: true });
    });

    test('读回时翻成允许语义', () => {
        expect(permissionsView({ _: 'chatBannedRights', untilDate: 0, sendMessages: true })).toMatchObject({ can_send_messages: false, can_send_media: true });
        expect(permissionsView(null)).toBeNull();
    });
});

describe('新建群的参数组合', () => {
    const base = { title: '名称', forum: false } as const;

    test('合法组合通过', () => {
        expect(checkCreateChat({ ...base, type: 'broadcast', description: '简介' })).toBeNull();
        expect(checkCreateChat({ ...base, type: 'supergroup', forum: true })).toBeNull();
        expect(checkCreateChat({ ...base, type: 'group', users: ['@someone'] })).toBeNull();
    });

    test('forum 只能用在超级群', () => {
        expect(checkCreateChat({ ...base, type: 'broadcast', forum: true })).toBeInstanceOf(InvalidInput);
        expect(checkCreateChat({ ...base, type: 'group', forum: true, users: ['1'] })).toBeInstanceOf(InvalidInput);
    });

    test('普通群必须带成员且不能带简介', () => {
        expect(checkCreateChat({ ...base, type: 'group' })).toBeInstanceOf(InvalidInput);
        expect(checkCreateChat({ ...base, type: 'group', users: ['1'], description: 'x' })).toBeInstanceOf(InvalidInput);
    });

    test('频道和超级群不能带成员', () => {
        expect(checkCreateChat({ ...base, type: 'broadcast', users: ['1'] })).toBeInstanceOf(InvalidInput);
        expect(checkCreateChat({ ...base, type: 'supergroup', users: ['1'] })).toBeInstanceOf(InvalidInput);
    });

    test('成员的数字 id 转成 number，手机号和邀请链接被拒', () => {
        expect(memberPeers(['123', '@some_user', 'https://t.me/some_user'])).toEqual([123, 'some_user', 'some_user']);
        expect(memberPeers(['+8613800000000'])).toBeInstanceOf(InvalidInput);
        expect(memberPeers(['https://t.me/+AbCdEf12345'])).toBeInstanceOf(InvalidInput);
        expect(memberPeers(['???'])).toBeInstanceOf(InvalidInput);
    });
});

describe('删除群的确认关卡', () => {
    test('缺 confirm 或 confirm_title 时在联网前拒绝', () => {
        expect(checkDeleteChat({ confirm: false, confirm_title: '我的频道' })).toBeInstanceOf(InvalidInput);
        expect(checkDeleteChat({ confirm: true, confirm_title: '' })).toBeInstanceOf(InvalidInput);
        expect(checkDeleteChat({ confirm: true, confirm_title: '我的频道' })).toBeNull();
    });

    test('名称对不上时拒绝，且没有发出任何删除请求', async () => {
        const calls: string[] = [];

        await expect(deleteChat(fakeTg(channel(), calls), 1, '别的名称')).rejects.toMatchObject({ _tag: 'InvalidInput' });
        expect(calls).toEqual([]);
    });

    test('不是创建者时拒绝，没有删除请求', async () => {
        const calls: string[] = [];

        await expect(deleteChat(fakeTg(channel({ isCreator: false }), calls), 1, '我的频道')).rejects.toMatchObject({ _tag: 'InvalidInput' });
        expect(calls).toEqual([]);
    });

    test('个人账号和不支持的会话类型拒绝', async () => {
        await expect(deleteChat(fakeTg({ type: 'user', displayName: '某人' }), 1, '某人')).rejects.toMatchObject({ _tag: 'InvalidInput' });
        await expect(deleteChat(fakeTg(channel({ chatType: 'monoforum' })), 1, '我的频道')).rejects.toMatchObject({ _tag: 'InvalidInput' });
    });

    test('频道名称一致且是创建者时删除频道', async () => {
        const calls: string[] = [];

        await expect(deleteChat(fakeTg(channel(), calls), 1, '我的频道')).resolves.toMatchObject({ ok: true, deleted: { name: '我的频道' } });
        expect(calls).toHaveLength(1);
        expect(calls[0]).toStartWith('deleteChannel:');
    });

    test('普通群第二步失败时说明已经退出', async () => {
        const group = { type: 'chat', chatType: 'group', displayName: '老群', isCreator: true, inputPeer: { _: 'inputPeerChat', chatId: 5 }, id: 5, username: null };
        const tg = new Proxy({} as TelegramClient, {
            get: (_target, name) => {
                if (name === 'getPeer') {
                    return async () => group;
                }

                return async (request: { _: string }) => {
                    if (request._ === 'messages.deleteChat') {
                        throw new tl.RpcError(400, 'CHAT_ADMIN_REQUIRED');
                    }
                };
            },
        });
        const caught = await deleteChat(tg, 5, '老群').catch((error: unknown) => error);

        expect(errorBody(classify(caught, 'write'))).toMatchObject({ code: 'CHAT_ADMIN_REQUIRED', applied: ['退出群'] });
    });
});

describe('群设置的参数检查', () => {
    test('一项都没传时拒绝', () => {
        expect(checkSettings({})).toMatchObject({ detail: '至少传一个要改的字段' });
        expect(checkSettings({ confirm: true, apply_to_invite_links: true })).toBeInstanceOf(InvalidInput);
    });

    test('关闭话题模式没有 confirm 时拒绝，开启不需要', () => {
        expect(checkSettings({ forum: { enabled: false } })).toBeInstanceOf(InvalidInput);
        expect(checkSettings({ forum: { enabled: false }, confirm: true })).toBeNull();
        expect(checkSettings({ forum: { enabled: true, mode: 'tabs' } })).toBeNull();
        expect(checkSettings({ forum: { enabled: false, mode: 'tabs' }, confirm: true })).toBeInstanceOf(InvalidInput);
    });

    test('default_permissions 不能是空对象，apply_to_invite_links 要配合 join_requests', () => {
        expect(checkSettings({ default_permissions: {} })).toBeInstanceOf(InvalidInput);
        expect(checkSettings({ default_permissions: { can_send_media: false } })).toBeNull();
        expect(checkSettings({ apply_to_invite_links: true })).toBeInstanceOf(InvalidInput);
        expect(checkSettings({ join_requests: true, apply_to_invite_links: true })).toBeNull();
    });

    test('讨论群要是 @用户名或数字 id，空串表示解除', () => {
        expect(checkSettings({ discussion_group: '' })).toBeNull();
        expect(checkSettings({ discussion_group: '@my_discuss' })).toBeNull();
        expect(checkSettings({ discussion_group: 'https://t.me/+AbCdEf12345' })).toBeInstanceOf(InvalidInput);
    });

    test('慢速模式只接受 Telegram 认的几个值', () => {
        expect(settingsSchema.safeParse({ chat: '1', slow_mode_seconds: 30 }).success).toBe(true);
        expect(settingsSchema.safeParse({ chat: '1', slow_mode_seconds: 0 }).success).toBe(true);
        expect(settingsSchema.safeParse({ chat: '1', slow_mode_seconds: 45 }).success).toBe(false);
    });

    test('自毁时长只接受 Telegram 认的几个值', () => {
        for (const seconds of [0, 86400, 604800, 2678400]) {
            expect(settingsSchema.safeParse({ chat: '1', ttl_seconds: seconds }).success).toBe(true);
        }

        expect(settingsSchema.safeParse({ chat: '1', ttl_seconds: 100 }).success).toBe(false);
    });

    test('字段不适用于这种会话时给出原因', () => {
        expect(unsupportedSettings('channel', { slow_mode_seconds: 10 })).toContain('slow_mode_seconds');
        expect(unsupportedSettings('group', { signatures: true })).toContain('频道');
        expect(unsupportedSettings('supergroup', { signatures: true })).not.toBeNull();
        expect(unsupportedSettings('supergroup', { slow_mode_seconds: 10, anti_spam: true })).toBeNull();
        expect(unsupportedSettings('channel', { discussion_group: '@x' })).toBeNull();
        expect(unsupportedSettings('supergroup', { discussion_group: '@x' })).not.toBeNull();
        expect(unsupportedSettings('supergroup', { discussion_group: '' })).toBeNull();
    });

    test('字段不适用时在发出任何修改之前拒绝', async () => {
        const calls: string[] = [];
        const args = settingsSchema.parse({ chat: '1', content_protection: true, slow_mode_seconds: 10 });

        await expect(applySettings(fakeTg(channel(), calls), 1, args)).rejects.toMatchObject({ _tag: 'InvalidInput' });
        expect(calls).toEqual([]);
    });

    test('只有群主能开关话题模式', async () => {
        const calls: string[] = [];
        const args = settingsSchema.parse({ chat: '1', forum: { enabled: true } });

        await expect(applySettings(fakeTg(channel({ chatType: 'supergroup', isCreator: false }), calls), 1, args)).rejects.toMatchObject({ _tag: 'InvalidInput' });
        expect(calls).toEqual([]);
    });

    test('个人账号拒绝且不碰网络之外的东西', async () => {
        const args = settingsSchema.parse({ chat: '1', content_protection: true });

        await expect(applySettings(fakeTg({ type: 'user', displayName: '某人' }), 1, args)).rejects.toMatchObject({ _tag: 'InvalidInput' });
        await expect(applySettings(untouched, 1, args)).rejects.toThrow('不该碰 tg.getPeer');
    });
});

describe('署名与话题的辅助', () => {
    test('开启署名保留头像链接设置，关闭时不带任何标志', () => {
        expect(signatureFlags(true, true)).toEqual({ signaturesEnabled: true, profilesEnabled: true });
        expect(signatureFlags(true, false)).toEqual({ signaturesEnabled: true });
        expect(signatureFlags(false, true)).toEqual({});
    });

    test('话题显示方式：指定的优先，否则保持现状，原来不是话题群用 list', () => {
        expect(forumMode('sidebar', { isForum: false, hasForumTabs: false, hasForumSidebar: false })).toBe('sidebar');
        expect(forumMode(undefined, { isForum: true, hasForumTabs: true, hasForumSidebar: false })).toBe('tabs');
        expect(forumMode(undefined, { isForum: true, hasForumTabs: true, hasForumSidebar: true })).toBe('sidebar');
        expect(forumMode(undefined, { isForum: false, hasForumTabs: true, hasForumSidebar: false })).toBe('list');
    });

    test('peer 转 inputChannel，普通群和用户拒绝', () => {
        const accessHash = Long.fromNumber(1);

        expect(toChannel({ _: 'inputPeerChannel', channelId: 7, accessHash })).toEqual({ _: 'inputChannel', channelId: 7, accessHash });
        expect(() => toChannel({ _: 'inputPeerChat', chatId: 1 })).toThrow();
    });
});

/** 记录每个调用的方法名和参数；getPeer 按传入的 id 取会话，getFullChat 失败（读回得 null）。 */
function recordingTg(peers: Record<string, unknown>, calls: { name: string; args: unknown[] }[]): TelegramClient {
    return new Proxy({} as TelegramClient, {
        get: (_target, name) => {
            if (name === 'getPeer') {
                return async (peer: unknown) => peers[String(peer)];
            }

            if (name === 'getFullChat') {
                return async () => {
                    throw new Error('读回失败');
                };
            }

            return async (...args: unknown[]) => {
                calls.push({ name: String(name), args });
            };
        },
    });
}

const supergroup = (extra: Record<string, unknown> = {}) => ({ type: 'chat', chatType: 'supergroup', displayName: '某超级群', isCreator: true, inputPeer: { _: 'inputPeerChannel', channelId: 8, accessHash: 2n }, id: 8, username: null, ...extra });

describe('applySettings 发出的请求', () => {
    test('开启署名保留已有的头像链接设置', async () => {
        const calls: { name: string; args: unknown[] }[] = [];
        const args = settingsSchema.parse({ chat: '1', signatures: true });

        await applySettings(recordingTg({ '1': channel({ hasProfileSignatures: true }) }, calls), 1, args);
        expect(calls).toEqual([{ name: 'call', args: [{ _: 'channels.toggleSignatures', channel: { _: 'inputChannel', channelId: 7, accessHash: 1n }, signaturesEnabled: true, profilesEnabled: true }] }]);
    });

    test('关闭话题模式带 isForum: false 和保持现状的显示方式', async () => {
        const calls: { name: string; args: unknown[] }[] = [];
        const args = settingsSchema.parse({ chat: '1', forum: { enabled: false }, confirm: true });

        await applySettings(recordingTg({ '1': supergroup({ isForum: true, hasForumTabs: true, hasForumSidebar: false }) }, calls), 1, args);
        expect(calls).toEqual([{ name: 'updateForumSettings', args: [{ _: 'inputPeerChannel', channelId: 8, accessHash: 2n }, { isForum: false, threadsMode: 'tabs' }] }]);
    });

    test('在超级群上传空串解除讨论群关联', async () => {
        const calls: { name: string; args: unknown[] }[] = [];
        const args = settingsSchema.parse({ chat: '1', discussion_group: '' });

        await applySettings(recordingTg({ '1': supergroup() }, calls), 1, args);
        expect(calls).toEqual([{ name: 'call', args: [{ _: 'channels.setDiscussionGroup', broadcast: { _: 'inputChannelEmpty' }, group: { _: 'inputChannel', channelId: 8, accessHash: 2n } }] }]);
    });

    test('在频道上关联讨论群时用解析出的超级群', async () => {
        const calls: { name: string; args: unknown[] }[] = [];
        const args = settingsSchema.parse({ chat: '1', discussion_group: '@my_discuss' });

        await applySettings(recordingTg({ '1': channel(), my_discuss: supergroup() }, calls), 1, args);
        expect(calls).toEqual([{ name: 'call', args: [{ _: 'channels.setDiscussionGroup', broadcast: { _: 'inputChannel', channelId: 7, accessHash: 1n }, group: { _: 'inputChannel', channelId: 8, accessHash: 2n } }] }]);
    });

    test('讨论群不是超级群时在任何修改之前拒绝', async () => {
        const calls: { name: string; args: unknown[] }[] = [];
        const args = settingsSchema.parse({ chat: '1', content_protection: true, discussion_group: '@some_channel' });

        await expect(applySettings(recordingTg({ '1': channel(), some_channel: channel({ displayName: '另一个频道' }) }, calls), 1, args)).rejects.toMatchObject({ _tag: 'InvalidInput' });
        expect(calls).toEqual([]);
    });

    test('default_permissions 与群现有的默认权限合并，细项一起处理', async () => {
        const calls: { name: string; args: unknown[] }[] = [];
        const args = settingsSchema.parse({ chat: '1', default_permissions: { can_send_media: true, can_invite_users: false } });
        const defaultPermissions = { raw: { _: 'chatBannedRights', untilDate: 0, sendPhotos: true, sendMedia: true, pinMessages: true } };

        await applySettings(recordingTg({ '1': supergroup({ defaultPermissions }) }, calls), 1, args);
        expect(calls).toEqual([{ name: 'setChatDefaultPermissions', args: [{ _: 'inputPeerChannel', channelId: 8, accessHash: 2n }, { pinMessages: true, inviteUsers: true }] }]);
    });

    test('值没变（*_NOT_MODIFIED）归入 unchanged', async () => {
        const tg = new Proxy({} as TelegramClient, {
            get: (_target, name) => {
                if (name === 'getPeer') {
                    return async () => channel();
                }

                if (name === 'getFullChat') {
                    return async () => {
                        throw new Error('读回失败');
                    };
                }

                return async () => {
                    throw new tl.RpcError(400, 'CHAT_NOT_MODIFIED');
                };
            },
        });

        await expect(applySettings(tg, 1, settingsSchema.parse({ chat: '1', content_protection: true }))).resolves.toMatchObject({ changed: [], unchanged: ['content_protection'], chat: null });
    });
});

type Handler = (args: unknown) => Promise<{ isError?: boolean; content: { text: string }[] }>;

/** 注册工具并取出处理函数；session.call 直接用给定的 tg 跑。 */
function registered(tg: TelegramClient): (name: string, args: unknown) => ReturnType<Handler> {
    const handlers = new Map<string, { schema: { parse: (args: unknown) => unknown }; handler: Handler }>();
    const server = { registerTool: (name: string, config: { inputSchema: { parse: (args: unknown) => unknown } }, handler: Handler) => void handlers.set(name, { schema: config.inputSchema, handler }) };
    const context = { session: { call: (intent: Parameters<typeof classify>[1], run: (tg: TelegramClient) => Promise<unknown>) => Effect.tryPromise({ try: async () => run(tg), catch: (error) => classify(error, intent) }) } };

    registerChannelTools(server as never, context as never);

    return async (name, args) => {
        const entry = handlers.get(name);

        if (entry === undefined) {
            throw new Error(`没有注册 ${name}`);
        }

        return entry.handler(entry.schema.parse(args));
    };
}

describe('注册的处理函数里的确认关卡', () => {
    const rejectedBeforeNetwork = async (name: string, args: unknown) => {
        const result = await registered(untouched)(name, args);

        expect(result.isError).toBe(true);
        expect(JSON.parse(result.content[0]?.text ?? '{}')).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    };

    test('delete_chat 缺 confirm 或 confirm_title 时不碰网络', async () => {
        await rejectedBeforeNetwork('delete_chat', { chat: '1' });
        await rejectedBeforeNetwork('delete_chat', { chat: '1', confirm: true });
    });

    test('update_chat_settings 关闭话题模式缺 confirm 时不碰网络', async () => {
        await rejectedBeforeNetwork('update_chat_settings', { chat: '1', forum: { enabled: false } });
    });

    test('update_chat_settings 一项都没传时不碰网络', async () => {
        await rejectedBeforeNetwork('update_chat_settings', { chat: '1' });
    });

    test('create_chat 参数组合不对时不碰网络', async () => {
        await rejectedBeforeNetwork('create_chat', { type: 'group', title: '群' });
    });

    test('确认齐全时 delete_chat 走到删除', async () => {
        const calls: { name: string; args: unknown[] }[] = [];
        const result = await registered(recordingTg({ '1': channel() }, calls))('delete_chat', { chat: '1', confirm: true, confirm_title: '我的频道' });

        expect(result.isError).toBeUndefined();
        expect(calls.map((call) => call.name)).toEqual(['deleteChannel']);
    });
});
