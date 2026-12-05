import { tl, type Chat, type FullChat, type InputPeerLike, type TelegramClient } from '@mtcute/bun';
import { Effect } from 'effect';
import { z } from 'zod';

import { parseChat } from '../chat.ts';
import { InvalidInput } from '../errors.ts';
import { toPeer } from '../format.ts';
import { chatArg, respond, withChat, type Register } from './common.ts';
import { applySteps, type Step } from './profile.ts';

/** 群类型：基础群、超级群（含 gigagroup）、广播频道；monoforum、community 等不在管理范围内。 */
export type ChatKind = 'group' | 'supergroup' | 'channel';

export function chatKind(chat: Pick<Chat, 'chatType'>): ChatKind | null {
    switch (chat.chatType) {
        case 'group':
            return 'group';
        case 'supergroup':
        case 'gigagroup':
            return 'supergroup';
        case 'channel':
            return 'channel';
        default:
            return null;
    }
}

const KIND_NAMES: Readonly<Record<ChatKind, string>> = { group: '普通群', supergroup: '超级群', channel: '频道' };

/** 取出群或频道：个人账号和不在管理范围内的会话类型直接拒绝。 */
export async function groupTarget(tg: TelegramClient, peer: InputPeerLike): Promise<{ target: Chat; kind: ChatKind }> {
    const target = await tg.getPeer(peer);

    if (target.type === 'user') {
        throw new InvalidInput({ detail: '这是个人账号，不是群或频道' });
    }

    const kind = chatKind(target);

    if (kind === null) {
        throw new InvalidInput({ detail: '这种会话不支持这项操作，只支持普通群、超级群和频道' });
    }

    return { target, kind };
}

/** channels.* 请求要 inputChannel，mtcute 没有从 @mtcute/bun 导出转换函数。 */
export function toChannel(input: tl.TypeInputPeer): tl.TypeInputChannel {
    switch (input._) {
        case 'inputPeerChannel':
            return { _: 'inputChannel', channelId: input.channelId, accessHash: input.accessHash };
        case 'inputPeerChannelFromMessage':
            return { _: 'inputChannelFromMessage', channelId: input.channelId, msgId: input.msgId, peer: input.peer };
        default:
            throw new InvalidInput({ detail: '这个操作只能用在超级群和频道上' });
    }
}

// ---- 权限：对外是「允许」语义，Telegram 的 bannedRights 是「禁止」语义 ----

/**
 * 对外字段到 bannedRights 字段。发文字和发媒体除了旧的总开关，还有官方客户端设置的细项，
 * 放开或禁止时要整组一起改，否则细项里留下的限制不会解除。
 */
export const PERMISSION_FLAGS = {
    can_send_messages: ['sendMessages', 'sendPlain'],
    can_send_media: ['sendMedia', 'sendPhotos', 'sendVideos', 'sendRoundvideos', 'sendAudios', 'sendVoices', 'sendDocs'],
    can_send_stickers: ['sendStickers'],
    can_send_gifs: ['sendGifs'],
    can_send_polls: ['sendPolls'],
    can_add_web_previews: ['embedLinks'],
    can_invite_users: ['inviteUsers'],
    can_pin_messages: ['pinMessages'],
    can_change_info: ['changeInfo'],
    can_manage_topics: ['manageTopics'],
} as const satisfies Readonly<Record<string, readonly (keyof tl.RawChatBannedRights)[]>>;

export type PermissionName = keyof typeof PERMISSION_FLAGS;

export type Restrictions = Omit<tl.RawChatBannedRights, '_' | 'untilDate'>;

const permissionField = (what: string) => z.boolean().optional().describe(`${what}；true 允许，false 禁止，不传保持原状`);

export const permissionsArg = z.object({
    can_send_messages: permissionField('发文字消息'),
    can_send_media: permissionField('发媒体（图片、视频、文件、语音等）'),
    can_send_stickers: permissionField('发贴纸和表情'),
    can_send_gifs: permissionField('发 GIF'),
    can_send_polls: permissionField('发投票'),
    can_add_web_previews: permissionField('消息里带链接预览'),
    can_invite_users: permissionField('邀请新成员'),
    can_pin_messages: permissionField('置顶消息'),
    can_change_info: permissionField('修改群资料'),
    can_manage_topics: permissionField('管理话题'),
});

export type PermissionsInput = z.infer<typeof permissionsArg>;

/** 用户给出的字段名（值不是 undefined 的）。 */
export const givenPermissions = (allow: PermissionsInput): PermissionName[] => (Object.keys(PERMISSION_FLAGS) as PermissionName[]).filter((name) => allow[name] !== undefined);

/**
 * 在现有限制上改：Telegram 的请求整体覆盖原限制，所以先保留现有的每一项禁止，再按「允许」语义覆盖用户给出的字段。
 * 丢掉 `_` 与 `untilDate`；只保留为 true 的项，全部放开时得到空对象。
 */
export function toRestrictions(current: Readonly<tl.RawChatBannedRights> | null | undefined, allow: PermissionsInput): Restrictions {
    const result: Record<string, boolean> = {};

    for (const [key, value] of Object.entries(current ?? {})) {
        if (key !== '_' && key !== 'untilDate' && value === true) {
            result[key] = true;
        }
    }

    for (const name of givenPermissions(allow)) {
        for (const flag of PERMISSION_FLAGS[name]) {
            if (allow[name] === true) {
                delete result[flag];
            } else {
                result[flag] = true;
            }
        }
    }

    return result as Restrictions;
}

/** 把 bannedRights 读成「允许」语义的字段，null 表示没有限制信息。 */
export function permissionsView(rights: Readonly<tl.RawChatBannedRights> | null | undefined): Record<PermissionName, boolean> | null {
    if (rights === null || rights === undefined) {
        return null;
    }

    return Object.fromEntries((Object.keys(PERMISSION_FLAGS) as PermissionName[]).map((name) => [name, PERMISSION_FLAGS[name].every((flag) => rights[flag] !== true)])) as Record<PermissionName, boolean>;
}

// ---- create_chat ----

export const CREATE_TYPES = ['broadcast', 'supergroup', 'group'] as const;

export type CreateType = (typeof CREATE_TYPES)[number];

export type CreateArgs = Readonly<{ type: CreateType; title: string; description?: string | undefined; forum: boolean; users?: readonly string[] | undefined }>;

/** 联网前检查类型与字段的组合。 */
export function checkCreateChat(args: CreateArgs): InvalidInput | null {
    if (args.forum && args.type !== 'supergroup') {
        return new InvalidInput({ detail: 'forum（话题模式）只能用在 type 为 supergroup 的群上' });
    }

    if (args.type === 'group') {
        if (args.users === undefined || args.users.length === 0) {
            return new InvalidInput({ detail: '普通群至少要带一个其他成员，users 必填' });
        }

        if (args.description !== undefined) {
            return new InvalidInput({ detail: '普通群创建时不能带简介，建好后用 update_chat_profile 改' });
        }
    } else if (args.users !== undefined) {
        return new InvalidInput({ detail: '频道和超级群创建时不能带成员，建好后用 add_chat_members 加' });
    }

    return null;
}

/** users 一律先经 parseChat：数字 id 要转成 number，mtcute 把数字字符串当用户名。 */
export function memberPeers(users: readonly string[]): (number | string)[] | InvalidInput {
    const peers: (number | string)[] = [];

    for (const user of users) {
        const ref = parseChat(user);

        if ('_tag' in ref) {
            return ref;
        }

        if (ref.kind !== 'peer') {
            return new InvalidInput({ detail: `users 里要传 @用户名或数字 id，不能传手机号或邀请链接：${user}` });
        }

        peers.push(ref.peer);
    }

    return peers;
}

// ---- delete_chat ----

export type DeleteArgs = Readonly<{ confirm: boolean; confirm_title: string }>;

export function checkDeleteChat(args: DeleteArgs): InvalidInput | null {
    if (args.confirm !== true) {
        return new InvalidInput({ detail: '删除群或频道不可恢复，会为所有成员删掉它和全部历史。必须先得到用户明确确认，再传 confirm: true 和 confirm_title' });
    }

    if (args.confirm_title === '') {
        return new InvalidInput({ detail: 'confirm_title 要填这个群或频道现在的完整名称' });
    }

    return null;
}

/** 删除一个群或频道。名称对不上、不是创建者、类型不对时在发出删除请求之前拒绝。 */
export async function deleteChat(tg: TelegramClient, peer: InputPeerLike, confirmTitle: string): Promise<{ ok: true; deleted: ReturnType<typeof toPeer> }> {
    const { target, kind } = await groupTarget(tg, peer);

    if (confirmTitle !== target.displayName) {
        throw new InvalidInput({ detail: `confirm_title 与现在的名称不一致，没有删除。现在的名称是「${target.displayName}」，要原样填写` });
    }

    if (!target.isCreator) {
        throw new InvalidInput({ detail: '只有创建者能删除群或频道；只想自己离开用 leave_chat' });
    }

    if (kind === 'group') {
        const input = target.inputPeer;

        if (input._ !== 'inputPeerChat') {
            throw new InvalidInput({ detail: '这个普通群的地址不对，先用 resolve 重新拿一次' });
        }

        // mtcute 的 deleteGroup 先让账号退出再删群，两步之间失败时账号已经不在群里，所以拆开执行，好把「已退出」告诉调用方。
        await applySteps([
            { fields: ['退出群'], run: async () => (await tg.call({ _: 'messages.deleteChatUser', revokeHistory: true, chatId: input.chatId, userId: { _: 'inputUserSelf' } }), true) },
            { fields: ['删除群'], run: async () => (await tg.call({ _: 'messages.deleteChat', chatId: input.chatId }), true) },
        ]);
    } else {
        await tg.deleteChannel(target.inputPeer);
    }

    return { ok: true, deleted: toPeer(target) };
}

// ---- update_chat_settings ----

export const SLOW_MODE_VALUES = [0, 10, 30, 60, 300, 900, 3600] as const;

const slowModeArg = z.union([z.literal(0), z.literal(10), z.literal(30), z.literal(60), z.literal(300), z.literal(900), z.literal(3600)]);

const ttlArg = z.union([z.literal(0), z.literal(86400), z.literal(604800), z.literal(2678400)]);

const forumArg = z.object({ enabled: z.boolean().describe('开启或关闭话题模式'), mode: z.enum(['list', 'tabs', 'sidebar']).optional().describe('话题的显示方式，默认 list；只在开启时有意义') });

export const settingsSchema = z.object({
    chat: chatArg,
    slow_mode_seconds: slowModeArg.optional().describe('慢速模式：每人两条消息的最短间隔秒数，只有 0（关）、10、30、60、300、900、3600 能用；只有超级群能设'),
    content_protection: z.boolean().optional().describe('禁止转发和保存消息内容（群和频道都能设）'),
    join_requests: z.boolean().optional().describe('加入需要管理员批准（超级群和频道）'),
    apply_to_invite_links: z.boolean().optional().describe('配合 join_requests：同时改已有邀请链接的审批开关，默认只改主链接'),
    join_to_send: z.boolean().optional().describe('必须先加入才能在讨论群里发言（超级群）'),
    forum: forumArg.optional().describe('超级群的话题模式，只有群主能改。关闭话题模式后话题入口消失，要 confirm: true'),
    ttl_seconds: ttlArg.optional().describe('新消息的自毁时长（秒），0 关闭。只有 0、86400（1 天）、604800（1 周）、2678400（1 个月）能用'),
    signatures: z.boolean().optional().describe('频道消息署名管理员（只有频道能设）；已开启的头像链接设置会保留'),
    hide_history_for_new_members: z.boolean().optional().describe('新成员看不到加入之前的历史消息（超级群）'),
    anti_spam: z.boolean().optional().describe('Telegram 自带的反垃圾（超级群）'),
    hide_members: z.boolean().optional().describe('隐藏成员列表（超级群）'),
    discussion_group: z.string().optional().describe('频道的讨论群：在频道上传讨论群的 @用户名或数字 id 来关联，传空串解除；在超级群上只能传空串解除关联'),
    default_permissions: permissionsArg.optional().describe('全体成员的默认权限，只传要改的项，其余保持原状（普通群和超级群）'),
    confirm: z.boolean().default(false).describe('关闭话题模式时必须为 true，其余改动不需要'),
});

export type SettingsArgs = z.infer<typeof settingsSchema>;

/** 去掉 chat 与 confirm 后真正要改的字段名。 */
const SETTING_FIELDS = ['slow_mode_seconds', 'content_protection', 'join_requests', 'join_to_send', 'forum', 'ttl_seconds', 'signatures', 'hide_history_for_new_members', 'anti_spam', 'hide_members', 'discussion_group', 'default_permissions'] as const;

type SettingField = (typeof SETTING_FIELDS)[number];

/** 每个字段能用在哪些类型的会话上。 */
const FIELD_KINDS: Readonly<Record<SettingField, readonly ChatKind[]>> = {
    slow_mode_seconds: ['supergroup'],
    content_protection: ['group', 'supergroup', 'channel'],
    join_requests: ['supergroup', 'channel'],
    join_to_send: ['supergroup'],
    forum: ['supergroup'],
    ttl_seconds: ['group', 'supergroup', 'channel'],
    signatures: ['channel'],
    hide_history_for_new_members: ['supergroup'],
    anti_spam: ['supergroup'],
    hide_members: ['supergroup'],
    discussion_group: ['channel', 'supergroup'],
    default_permissions: ['group', 'supergroup'],
};

export const givenSettings = (args: Partial<Pick<SettingsArgs, SettingField>>): SettingField[] => SETTING_FIELDS.filter((field) => args[field] !== undefined);

/** 联网前检查：至少改一项、字段之间不矛盾、危险改动有确认。 */
export function checkSettings(args: Partial<Pick<SettingsArgs, SettingField | 'apply_to_invite_links' | 'confirm'>>): InvalidInput | null {
    if (givenSettings(args).length === 0) {
        return new InvalidInput({ detail: '至少传一个要改的字段' });
    }

    if (args.apply_to_invite_links !== undefined && args.join_requests === undefined) {
        return new InvalidInput({ detail: 'apply_to_invite_links 要和 join_requests 一起传' });
    }

    if (args.default_permissions !== undefined && givenPermissions(args.default_permissions).length === 0) {
        return new InvalidInput({ detail: 'default_permissions 里至少要有一项 can_*' });
    }

    if (args.forum !== undefined && !args.forum.enabled && args.confirm !== true) {
        return new InvalidInput({ detail: '关闭话题模式会让所有话题入口消失。必须先得到用户明确确认，再传 confirm: true' });
    }

    if (args.forum?.enabled === false && args.forum.mode !== undefined) {
        return new InvalidInput({ detail: 'forum.mode 只在开启话题模式时有意义' });
    }

    if (args.discussion_group !== undefined && args.discussion_group !== '') {
        const ref = parseChat(args.discussion_group);

        if ('_tag' in ref) {
            return ref;
        }

        if (ref.kind !== 'peer') {
            return new InvalidInput({ detail: 'discussion_group 要传讨论群的 @用户名或数字 id，不能传手机号或邀请链接' });
        }
    }

    return null;
}

/** 这些字段在这种会话上不能用时，给出第一条原因。 */
export function unsupportedSettings(kind: ChatKind, args: Partial<Pick<SettingsArgs, SettingField>>): string | null {
    for (const field of givenSettings(args)) {
        if (!FIELD_KINDS[field].includes(kind)) {
            return `${field} 不能用在${KIND_NAMES[kind]}上，只有${FIELD_KINDS[field].map((allowed) => KIND_NAMES[allowed]).join('、')}可以`;
        }
    }

    if (kind === 'supergroup' && args.discussion_group !== undefined && args.discussion_group !== '') {
        return '要关联讨论群，请在频道上调用并把讨论群传给 discussion_group；在超级群上只能传空串解除关联';
    }

    return null;
}

/** 开话题模式时的显示方式：没指定就保持现状，原来不是话题群则用 list。 */
export function forumMode(requested: 'list' | 'tabs' | 'sidebar' | undefined, current: Pick<Chat, 'isForum' | 'hasForumTabs' | 'hasForumSidebar'>): 'list' | 'tabs' | 'sidebar' {
    if (requested !== undefined) {
        return requested;
    }

    if (!current.isForum) {
        return 'list';
    }

    return current.hasForumSidebar ? 'sidebar' : current.hasForumTabs ? 'tabs' : 'list';
}

/** toggleSignatures 的两个标志：关闭时都不带，开启时保留原来的「署名链接到管理员资料」设置。 */
export function signatureFlags(enabled: boolean, keepProfiles: boolean): Pick<tl.channels.RawToggleSignaturesRequest, 'signaturesEnabled' | 'profilesEnabled'> {
    return enabled ? { signaturesEnabled: true, ...(keepProfiles ? { profilesEnabled: true } : {}) } : {};
}

/** Telegram 说「值没变」的各种错误码（CHAT_NOT_MODIFIED、LINK_NOT_MODIFIED…）都当作没变化。 */
const unmodified = (run: () => Promise<unknown>): (() => Promise<boolean>) => async () => {
    try {
        return (await run(), true);
    } catch (error) {
        if (tl.RpcError.is(error) && error.text.endsWith('_NOT_MODIFIED')) {
            return false;
        }

        throw error;
    }
};

const toggleStep = (field: string, run: () => Promise<unknown>): Step => ({ fields: [field], run: unmodified(run) });

/** 按字段逐项改，返回 changed / unchanged；中途失败时错误里带着已生效的字段。 */
export async function applySettings(tg: TelegramClient, peer: InputPeerLike, args: SettingsArgs) {
    const { target, kind } = await groupTarget(tg, peer);
    const unsupported = unsupportedSettings(kind, args);

    if (unsupported !== null) {
        throw new InvalidInput({ detail: unsupported });
    }

    if (args.forum !== undefined && !target.isCreator) {
        throw new InvalidInput({ detail: '只有群主能开关话题模式' });
    }

    // 讨论群在任何修改之前先解析和校验，写错时整个请求都不生效。
    const discussion = args.discussion_group !== undefined && kind === 'channel' && args.discussion_group !== '' ? await discussionChannel(tg, args.discussion_group) : null;
    // 后面一律用解析好的会话，不再按用户传的 @用户名 重新查找。
    const input = target.inputPeer;
    const steps: Step[] = [];

    if (args.slow_mode_seconds !== undefined) {
        const seconds = args.slow_mode_seconds;

        steps.push(toggleStep('slow_mode_seconds', () => tg.setSlowMode(input, seconds)));
    }

    if (args.content_protection !== undefined) {
        const enabled = args.content_protection;

        steps.push(toggleStep('content_protection', () => tg.toggleContentProtection(input, enabled)));
    }

    if (args.join_requests !== undefined) {
        const enabled = args.join_requests;

        steps.push(toggleStep('join_requests', () => tg.toggleJoinRequests(input, enabled, args.apply_to_invite_links === undefined ? {} : { applyToInviteLinks: args.apply_to_invite_links })));
    }

    if (args.join_to_send !== undefined) {
        const enabled = args.join_to_send;

        steps.push(toggleStep('join_to_send', () => tg.toggleJoinToSend(input, enabled)));
    }

    if (args.forum !== undefined) {
        const forum = args.forum;

        steps.push(toggleStep('forum', () => tg.updateForumSettings(input, { isForum: forum.enabled, threadsMode: forumMode(forum.mode, target) })));
    }

    if (args.ttl_seconds !== undefined) {
        const seconds = args.ttl_seconds;

        steps.push(toggleStep('ttl_seconds', () => tg.setChatTtl(input, seconds)));
    }

    if (args.signatures !== undefined) {
        const flags = signatureFlags(args.signatures, target.hasProfileSignatures);

        steps.push(toggleStep('signatures', () => tg.call({ _: 'channels.toggleSignatures', channel: toChannel(input), ...flags })));
    }

    if (args.hide_history_for_new_members !== undefined) {
        const enabled = args.hide_history_for_new_members;

        steps.push(toggleStep('hide_history_for_new_members', () => tg.call({ _: 'channels.togglePreHistoryHidden', channel: toChannel(input), enabled })));
    }

    if (args.anti_spam !== undefined) {
        const enabled = args.anti_spam;

        steps.push(toggleStep('anti_spam', () => tg.call({ _: 'channels.toggleAntiSpam', channel: toChannel(input), enabled })));
    }

    if (args.hide_members !== undefined) {
        const enabled = args.hide_members;

        steps.push(toggleStep('hide_members', () => tg.call({ _: 'channels.toggleParticipantsHidden', channel: toChannel(input), enabled })));
    }

    if (args.discussion_group !== undefined) {
        const group: tl.TypeInputChannel = discussion ?? { _: 'inputChannelEmpty' };

        steps.push(
            toggleStep('discussion_group', async () => {
                if (kind === 'supergroup') {
                    // 在讨论群一侧解除关联：broadcast 留空，group 填自己。
                    return tg.call({ _: 'channels.setDiscussionGroup', broadcast: { _: 'inputChannelEmpty' }, group: toChannel(input) });
                }

                return tg.call({ _: 'channels.setDiscussionGroup', broadcast: toChannel(input), group });
            }),
        );
    }

    if (args.default_permissions !== undefined) {
        const allow = args.default_permissions;

        steps.push(toggleStep('default_permissions', () => tg.setChatDefaultPermissions(input, toRestrictions(target.defaultPermissions?.raw, allow))));
    }

    return { ...(await applySteps(steps)), chat: await settingsView(tg, input) };
}

/** 讨论群必须是超级群；不是就拒绝，免得 Telegram 回一个看不懂的错。 */
async function discussionChannel(tg: TelegramClient, group: string): Promise<tl.TypeInputChannel> {
    const ref = parseChat(group);

    if ('_tag' in ref || ref.kind !== 'peer') {
        throw new InvalidInput({ detail: 'discussion_group 要传讨论群的 @用户名或数字 id' });
    }

    const { target, kind } = await groupTarget(tg, ref.peer);

    if (kind !== 'supergroup') {
        throw new InvalidInput({ detail: `讨论群必须是超级群，「${target.displayName}」是${KIND_NAMES[kind]}` });
    }

    return toChannel(target.inputPeer);
}

/** 改完后读回现状；读回失败不影响已经生效的改动，返回 null。 */
export async function settingsView(tg: TelegramClient, peer: InputPeerLike) {
    try {
        return chatSettings(await tg.getFullChat(peer));
    } catch {
        return null;
    }
}

export function chatSettings(chat: FullChat) {
    return {
        ...toPeer(chat),
        slowmode_seconds: chat.slowmodeSeconds,
        ttl_seconds: chat.ttlPeriod,
        linked_chat: chat.linkedChat === null ? null : toPeer(chat.linkedChat),
        pending_join_requests: chat.pendingJoinRequests,
        has_hidden_participants: chat.hasHiddenParticipants,
        has_hidden_history: chat.hasHiddenHistory,
        has_native_antispam: chat.hasNativeAntispam,
        has_content_protection: chat.hasContentProtection,
        has_join_requests: chat.hasJoinRequests,
        has_join_to_send: chat.hasJoinToSend,
        has_signatures: chat.hasSignatures,
        has_profile_signatures: chat.hasProfileSignatures,
        is_forum: chat.isForum,
        has_forum_tabs: chat.hasForumTabs,
        has_forum_sidebar: chat.hasForumSidebar,
        default_permissions: permissionsView(chat.defaultPermissions?.raw),
    };
}

// ---- 注册 ----

export const registerChannelTools: Register = (server, context) => {
    server.registerTool(
        'create_chat',
        {
            description:
                '新建群或频道。type：broadcast 频道、supergroup 超级群（forum 为 true 时开话题模式）、group 普通群。创建者是当前账号，新建的是私有的，要公开请随后用 update_chat_profile 设用户名。普通群必须在 users 里带至少一个其他成员（@用户名或数字 id），且不能带简介；频道和超级群不能带成员，建好后用 add_chat_members 加。普通群里加不进去的成员在 missing 里。调用前必须先跟用户确认名称和类型；Telegram 对建群数量有限频',
            inputSchema: z.object({
                type: z.enum(CREATE_TYPES).describe('broadcast 频道，supergroup 超级群，group 普通群'),
                title: z.string().trim().min(1).max(128).describe('名称，1 到 128 字'),
                description: z.string().max(255).optional().describe('简介，最多 255 字；普通群不能带'),
                forum: z.boolean().default(false).describe('开话题模式，只能用在 supergroup 上'),
                users: z.array(chatArg).min(1).max(20).optional().describe('普通群的初始成员（@用户名或数字 id），只有 group 可以带'),
            }),
        },
        async (args) => {
            const problem = checkCreateChat(args);

            if (problem !== null) {
                return respond(Effect.fail(problem));
            }

            const peers = args.users === undefined ? [] : memberPeers(args.users);

            if (peers instanceof InvalidInput) {
                return respond(Effect.fail(peers));
            }

            return respond(
                context.session.call('write', async (tg) => {
                    switch (args.type) {
                        case 'broadcast':
                            return { chat: toPeer(await tg.createChannel({ title: args.title, ...(args.description === undefined ? {} : { description: args.description }) })) };
                        case 'supergroup':
                            return { chat: toPeer(await tg.createSupergroup({ title: args.title, ...(args.description === undefined ? {} : { description: args.description }), ...(args.forum ? { forum: true } : {}) })) };
                        case 'group': {
                            const { chat, missing } = await tg.createGroup({ title: args.title, users: peers });

                            return { chat: toPeer(chat), missing: missing.map((invitee) => ({ user_id: String(invitee.userId), premium_would_allow_invite: invitee.premiumWouldAllowInvite ?? false, premium_required_for_pm: invitee.premiumRequiredForPm ?? false })) };
                        }
                    }
                }),
            );
        },
    );

    server.registerTool(
        'delete_chat',
        {
            description:
                '永久删除一个群或频道：为所有成员删掉它和全部历史，无法恢复，只有创建者能做。只想自己离开用 leave_chat。调用前必须先把名称和后果告诉用户并得到明确确认，再传 confirm: true，confirm_title 要与现在的完整名称一字不差，对不上就拒绝。普通群分两步（先退出再删除），第二步失败时账号已经退出但群还在，错误里会写明',
            inputSchema: z.object({
                chat: chatArg,
                confirm: z.boolean().default(false).describe('必须为 true，表示用户已明确确认删除'),
                confirm_title: z.string().default('').describe('这个群或频道现在的完整名称，要一字不差'),
            }),
        },
        async ({ chat, confirm, confirm_title }) => {
            const problem = checkDeleteChat({ confirm, confirm_title });

            if (problem !== null) {
                return respond(Effect.fail(problem));
            }

            return respond(withChat(context, 'write', chat, async (tg, peer) => deleteChat(tg, peer, confirm_title)));
        },
    );

    server.registerTool(
        'update_chat_settings',
        {
            description:
                '修改群或频道的设置：慢速模式、禁止转发、加入审批、话题模式、自毁时长、署名、讨论群、全员默认权限等。名称、简介、用户名、头像用 update_chat_profile。只传要改的字段，至少一个，需要对应的管理员权限；每个字段能用在哪种会话上见字段说明，用错了会在联网前拒绝。改动对所有成员可见，调用前必须先跟用户确认改成什么；关闭话题模式要 confirm: true。default_permissions 只传要改的项，没传的保持原状。返回 changed、unchanged 和读回的现状',
            inputSchema: settingsSchema,
        },
        async (args) => {
            const problem = checkSettings(args);

            if (problem !== null) {
                return respond(Effect.fail(problem));
            }

            return respond(withChat(context, 'write', args.chat, async (tg, peer) => applySettings(tg, peer, args)));
        },
    );
};
