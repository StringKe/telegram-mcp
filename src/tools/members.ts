import { tl, type ChatMember, type InputPeerLike, type TelegramClient, type User } from '@mtcute/bun';
import { Effect } from 'effect';
import { z } from 'zod';

import { parseChat } from '../chat.ts';
import { InvalidInput } from '../errors.ts';
import { toPeer } from '../format.ts';
import { groupTarget, givenPermissions, permissionsArg, permissionsView, PERMISSION_FLAGS, toRestrictions, type ChatKind, type PermissionsInput, type Restrictions } from './channels.ts';
import { chatArg, respond, withChat, type Register } from './common.ts';
import { applySteps } from './profile.ts';

export const MEMBER_ACTIONS = ['ban', 'unban', 'kick', 'restrict', 'promote', 'demote', 'set_rank'] as const;

export type MemberAction = (typeof MEMBER_ACTIONS)[number];

/** 对外字段到 chatAdminRights 字段。 */
export const ADMIN_FLAGS = {
    change_info: 'changeInfo',
    post_messages: 'postMessages',
    edit_messages: 'editMessages',
    delete_messages: 'deleteMessages',
    ban_users: 'banUsers',
    invite_users: 'inviteUsers',
    pin_messages: 'pinMessages',
    add_admins: 'addAdmins',
    anonymous: 'anonymous',
    manage_call: 'manageCall',
    manage_topics: 'manageTopics',
    post_stories: 'postStories',
    edit_stories: 'editStories',
    delete_stories: 'deleteStories',
} as const satisfies Readonly<Record<string, keyof tl.RawChatAdminRights>>;

export type AdminRightName = keyof typeof ADMIN_FLAGS;

export type AdminRights = Omit<tl.RawChatAdminRights, '_'>;

const rightField = (what: string) => z.boolean().optional().describe(`${what}；true 授予，false 收回，不传保持原状`);

export const adminRightsArg = z.object({
    change_info: rightField('修改群或频道资料'),
    post_messages: rightField('在频道里发消息（只对频道有意义）'),
    edit_messages: rightField('编辑别人在频道里发的消息（只对频道有意义）'),
    delete_messages: rightField('删除别人的消息'),
    ban_users: rightField('封禁和限制成员'),
    invite_users: rightField('邀请成员、管理邀请链接'),
    pin_messages: rightField('置顶消息'),
    add_admins: rightField('任命其他管理员'),
    anonymous: rightField('匿名发言'),
    manage_call: rightField('管理语音聊天'),
    manage_topics: rightField('管理话题'),
    post_stories: rightField('发布频道动态'),
    edit_stories: rightField('编辑频道动态'),
    delete_stories: rightField('删除频道动态'),
});

export type AdminRightsInput = z.infer<typeof adminRightsArg>;

const givenRights = (given: AdminRightsInput): AdminRightName[] => (Object.keys(ADMIN_FLAGS) as AdminRightName[]).filter((name) => given[name] !== undefined);

/**
 * 在现有管理员权限上改：Telegram 的请求整体覆盖原权限，所以先保留现有的每一项，再按用户给出的字段覆盖。
 * 丢掉 `_`；只保留为 true 的项，全部收回时得到空对象。
 */
export function mergeAdminRights(current: Readonly<tl.RawChatAdminRights> | null | undefined, given: AdminRightsInput): AdminRights {
    const result: Record<string, boolean> = {};

    for (const [key, value] of Object.entries(current ?? {})) {
        if (key !== '_' && value === true) {
            result[key] = true;
        }
    }

    for (const name of givenRights(given)) {
        if (given[name] === true) {
            result[ADMIN_FLAGS[name]] = true;
        } else {
            delete result[ADMIN_FLAGS[name]];
        }
    }

    return result as AdminRights;
}

/** 已授予的权限，用对外字段名。 */
export const adminRightsView = (rights: Readonly<tl.RawChatAdminRights> | null | undefined): AdminRightName[] => (rights === null || rights === undefined ? [] : (Object.keys(ADMIN_FLAGS) as AdminRightName[]).filter((name) => rights[ADMIN_FLAGS[name]] === true));

export const memberArgs = z.object({
    chat: chatArg,
    user: chatArg.describe('要操作的成员：@用户名或数字 id'),
    action: z.enum(MEMBER_ACTIONS).describe('ban 封禁（超级群和频道里移出并禁止再加入；普通群没有封禁，只是移出，对方可以被再次拉入）；unban 解除封禁；kick 踢出（先封禁再解封，对方可以再加入）；restrict 限制成员权限；promote 设为或调整管理员；demote 撤销管理员；set_rank 只改头衔'),
    until: z.string().min(1).optional().describe('ban 或 restrict 持续到何时：带时区的 ISO 8601 时刻（如 2026-10-14T08:00:00Z），不传是永久。少于 30 秒或超过 366 天 Telegram 按永久处理；普通群的封禁不支持定时。restrict 时 until 作用于这个成员合并后的全部限制，已有的其他限制不会保留自己的到期时间，所以对方已有限制且到期时间与 until 不同时会被拒绝'),
    permissions: permissionsArg.optional().describe('restrict 用：这个成员的权限，只传要改的项，true 允许、false 禁止，没传的保持他现在的状态'),
    admin_rights: adminRightsArg.optional().describe('promote 用：只传要改的项，没传的保持现在的状态'),
    rank: z.string().max(16).optional().describe('管理员或成员的头衔，最多 16 字；set_rank 必填，空串清除；promote 时不传则保留原头衔'),
    confirm: z.boolean().default(false).describe('ban、kick、restrict、promote、demote 必须为 true，表示用户已明确确认'),
});

export type MemberArgs = z.infer<typeof memberArgs>;

const NEEDS_CONFIRM: ReadonlySet<MemberAction> = new Set(['ban', 'kick', 'restrict', 'promote', 'demote']);

/** until 要带时区；返回 undefined 表示永久。 */
export function parseUntil(until: string | undefined): Date | undefined | InvalidInput {
    if (until === undefined) {
        return undefined;
    }

    const at = /(?:Z|[+-]\d{2}:\d{2})$/i.test(until) ? Date.parse(until) : Number.NaN;

    if (Number.isNaN(at)) {
        return new InvalidInput({ detail: `until 要是带时区的 ISO 8601 时刻（如 2026-10-14T08:00:00Z），收到的是 ${until}` });
    }

    if (at <= Date.now()) {
        return new InvalidInput({ detail: `until 必须是未来的时刻：${until}` });
    }

    return new Date(at);
}

const CONFIRM_TEXT: Readonly<Record<string, string>> = {
    ban: '封禁会把对方移出并禁止再加入（普通群没有封禁，只是移出，对方可以被再次拉入）',
    kick: '踢出会先封禁再解封，解封会清掉对方现有的限制，中途失败对方会留在封禁状态',
    restrict: '限制会改变对方在群里的权限',
    promote: '会给对方管理权限',
    demote: '会收回对方的全部管理权限',
};

/** 联网前检查动作与字段的组合、危险动作的确认。 */
export function checkMemberAction(args: Pick<MemberArgs, 'user' | 'action' | 'until' | 'permissions' | 'admin_rights' | 'rank' | 'confirm'>): InvalidInput | null {
    const { action } = args;
    const ref = parseChat(args.user);

    if ('_tag' in ref) {
        return ref;
    }

    if (ref.kind !== 'peer') {
        return new InvalidInput({ detail: 'user 要传 @用户名或数字 id，不能传手机号或邀请链接' });
    }

    if (NEEDS_CONFIRM.has(action) && args.confirm !== true) {
        return new InvalidInput({ detail: `${CONFIRM_TEXT[action] ?? '这个操作影响成员权限'}。必须先得到用户明确确认，再传 confirm: true` });
    }

    if (args.until !== undefined && action !== 'ban' && action !== 'restrict') {
        return new InvalidInput({ detail: 'until 只能用在 ban 和 restrict 上' });
    }

    if (args.permissions !== undefined && action !== 'restrict') {
        return new InvalidInput({ detail: 'permissions 只能用在 restrict 上' });
    }

    if (args.admin_rights !== undefined && action !== 'promote') {
        return new InvalidInput({ detail: 'admin_rights 只能用在 promote 上' });
    }

    if (args.rank !== undefined && action !== 'promote' && action !== 'set_rank') {
        return new InvalidInput({ detail: 'rank 只能用在 promote 和 set_rank 上' });
    }

    if (action === 'restrict' && (args.permissions === undefined || givenPermissions(args.permissions).length === 0)) {
        return new InvalidInput({ detail: 'restrict 要在 permissions 里至少传一项 can_*；解除限制用 unban' });
    }

    if (action === 'promote' && args.rank === undefined && (args.admin_rights === undefined || givenRights(args.admin_rights).length === 0)) {
        return new InvalidInput({ detail: 'promote 要在 admin_rights 里至少传一项权限，或者传 rank' });
    }

    if (action === 'set_rank' && args.rank === undefined) {
        return new InvalidInput({ detail: 'set_rank 要传 rank，空串表示清除头衔' });
    }

    return parseUntilError(args.until);
}

const parseUntilError = (until: string | undefined): InvalidInput | null => {
    const parsed = parseUntil(until);

    return parsed instanceof InvalidInput ? parsed : null;
};

/** 这个动作能用在哪种会话上，null 表示可以。 */
export function kindProblem(action: MemberAction, kind: ChatKind, until: boolean): string | null {
    if (action === 'restrict' && kind !== 'supergroup') {
        return kind === 'group' ? 'restrict 不能用在普通群上，要先在 Telegram 客户端把它升级成超级群' : 'restrict 只能用在超级群上，频道里用 ban';
    }

    if ((action === 'promote' || action === 'demote') && kind === 'group') {
        return `${action} 不能用在普通群上，要先在 Telegram 客户端把它升级成超级群`;
    }

    if (action === 'ban' && kind === 'group' && until) {
        return '普通群的封禁不支持定时，去掉 until';
    }

    return null;
}

/** 普通群没有封禁状态，ban 只是移出。 */
export const GROUP_BAN_NOTE = '普通群没有封禁，只是移出，对方可以被再次拉入';

/**
 * restrict 把新旧限制合并成一次请求，请求里只有一个到期时间。
 * 保留下来的旧限制若到期时间与新的 until 不同，合并后会被悄悄延长或缩短，这时拒绝。
 */
export function restrictUntilProblem(current: Readonly<tl.RawChatBannedRights> | null | undefined, merged: Restrictions, allow: PermissionsInput, until: Date | undefined): string | null {
    if (current === null || current === undefined) {
        return null;
    }

    const touched = new Set<string>(givenPermissions(allow).flatMap((name) => PERMISSION_FLAGS[name]));
    const kept = Object.keys(merged).filter((flag) => !touched.has(flag) && (current as Readonly<Record<string, unknown>>)[flag] === true);

    if (kept.length === 0) {
        return null;
    }

    const oldSeconds = current.untilDate;
    const newSeconds = until === undefined ? 0 : Math.floor(until.getTime() / 1000);

    if (oldSeconds === newSeconds) {
        return null;
    }

    const describeUntil = (seconds: number) => (seconds === 0 ? '永久' : `到 ${new Date(seconds * 1000).toISOString()}`);

    return `对方已有的其他限制是${describeUntil(oldSeconds)}，而这次的 until 是${describeUntil(newSeconds)}。一次请求只有一个到期时间，合并后旧限制会被改成新的到期时间。要让到期时间一致，把 until ${oldSeconds === 0 ? '去掉' : `填成 ${new Date(oldSeconds * 1000).toISOString()}`}；要重置全部限制先 unban 再 restrict`;
}

type Targets = Readonly<{ tg: TelegramClient; chat: InputPeerLike; user: InputPeerLike; kind: ChatKind }>;

const DEFAULT_SLEEP = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 踢出 = 先封禁再解封。mtcute 的 kickChatMember 中途失败时看不出到底停在哪，所以拆开执行；解封失败时对方仍处于封禁状态。 */
export async function kickMember({ tg, chat, user, kind }: Targets, sleep: (ms: number) => Promise<void> = DEFAULT_SLEEP): Promise<void> {
    await applySteps([
        { fields: ['封禁'], run: async () => (await tg.banChatMember({ chatId: chat, participantId: user }), true) },
        ...(kind === 'group'
            ? []
            : [
                  {
                      fields: ['解封（对方现在还是封禁状态，用 unban 再解一次）'],
                      run: async () => (await sleep(1000), await tg.unbanChatMember({ chatId: chat, participantId: user }), true),
                  },
              ]),
    ]);
}

async function currentMember(tg: TelegramClient, chat: InputPeerLike, user: InputPeerLike): Promise<ChatMember | null> {
    return tg.getChatMember({ chatId: chat, userId: user });
}

function memberView(member: ChatMember | null) {
    if (member === null) {
        return null;
    }

    return {
        status: member.status,
        title: member.title,
        is_member: member.isMember,
        admin_rights: member.status === 'admin' || member.status === 'creator' ? adminRightsView(member.permissions) : null,
        permissions: permissionsView(member.restrictions?.raw),
        until: member.restrictions?.untilDate?.toISOString() ?? null,
    };
}

/** 读回成员现状；失败不影响已经生效的动作，返回 null。 */
async function readBack(tg: TelegramClient, chat: InputPeerLike, user: InputPeerLike) {
    try {
        return memberView(await currentMember(tg, chat, user));
    } catch {
        return null;
    }
}

async function memberTarget(tg: TelegramClient, user: string): Promise<User> {
    const ref = parseChat(user);

    if ('_tag' in ref) {
        throw ref;
    }

    if (ref.kind !== 'peer') {
        throw new InvalidInput({ detail: 'user 要传 @用户名或数字 id，不能传手机号或邀请链接' });
    }

    const target = await tg.getPeer(ref.peer);

    if (target.type !== 'user') {
        throw new InvalidInput({ detail: `user 要是个人账号，「${target.displayName}」是群或频道` });
    }

    return target;
}

/** 执行一个成员动作。所有会拒绝的检查都在发出修改请求之前。 */
export async function runMemberAction(tg: TelegramClient, peer: InputPeerLike, args: MemberArgs, sleep: (ms: number) => Promise<void> = DEFAULT_SLEEP) {
    const { target, kind } = await groupTarget(tg, peer);
    const problem = kindProblem(args.action, kind, args.until !== undefined);

    if (problem !== null) {
        throw new InvalidInput({ detail: problem });
    }

    const user = await memberTarget(tg, args.user);

    if (user.isSelf && args.action !== 'set_rank' && args.action !== 'promote') {
        throw new InvalidInput({ detail: '不能对自己的账号做这个操作；想离开用 leave_chat' });
    }

    const chat = target.inputPeer;
    const who = user.inputPeer;
    const until = parseUntil(args.until);

    if (until instanceof InvalidInput) {
        throw until;
    }

    const context: Targets = { tg, chat, user: who, kind };
    let noop = false;
    let note: string | undefined;

    switch (args.action) {
        case 'ban':
            await tg.banChatMember({ chatId: chat, participantId: who, ...(until === undefined ? {} : { untilDate: until }) });
            note = kind === 'group' ? GROUP_BAN_NOTE : undefined;
            break;
        case 'unban':
            if (kind === 'group') {
                // 普通群里踢出就是移出，没有封禁状态可解除。
                noop = true;
            } else {
                await tg.unbanChatMember({ chatId: chat, participantId: who });
            }

            break;
        case 'kick': {
            if (kind !== 'group') {
                // 解封会清空对方的整条限制记录，所以已被封禁或限制的成员不能走 kick，否则封禁或限制会被悄悄解除。
                const member = await currentMember(tg, chat, who);

                if (member?.status === 'banned') {
                    throw new InvalidInput({ detail: '这个成员已被封禁，kick 会在最后解封，等于解除封禁。要保持封禁就不用动，要解除用 unban' });
                }

                if (member?.status === 'restricted') {
                    throw new InvalidInput({ detail: '这个成员有权限限制，kick 的解封会清掉这些限制。要永久移出用 ban，要先解除限制再踢出用 unban 后再 kick' });
                }
            }

            await kickMember(context, sleep);
            break;
        }

        case 'restrict': {
            const member = await currentMember(tg, chat, who);

            if (member?.status === 'creator') {
                throw new InvalidInput({ detail: '不能限制群主' });
            }

            if (member?.restrictions?.raw.viewMessages === true) {
                throw new InvalidInput({ detail: '这个成员已被封禁，先 unban 再限制' });
            }

            const allow = args.permissions ?? {};
            const restrictions = toRestrictions(member?.restrictions?.raw, allow);
            const conflict = restrictUntilProblem(member?.restrictions?.raw, restrictions, allow, until);

            if (conflict !== null) {
                throw new InvalidInput({ detail: conflict });
            }

            await tg.restrictChatMember({ chatId: chat, userId: who, restrictions, ...(until === undefined ? {} : { until }) });
            break;
        }

        case 'promote': {
            const member = await currentMember(tg, chat, who);

            if (member?.status === 'creator') {
                throw new InvalidInput({ detail: '群主的权限不能改' });
            }

            const rights = mergeAdminRights(member?.permissions, args.admin_rights ?? {});

            if (Object.keys(rights).length === 0) {
                throw new InvalidInput({ detail: '这样一项管理权限都没有，等于不是管理员；要撤销管理员用 demote' });
            }

            await tg.editAdminRights({ chatId: chat, userId: who, rights, rank: args.rank ?? member?.title ?? '' });
            break;
        }

        case 'demote':
            await tg.editAdminRights({ chatId: chat, userId: who, rights: {}, rank: '' });
            break;
        case 'set_rank':
            await tg.editChatMemberRank({ chatId: chat, participantId: who, rank: args.rank === undefined || args.rank === '' ? null : args.rank });
            break;
    }

    return { ok: true, action: args.action, ...(noop ? { noop: true } : {}), ...(note === undefined ? {} : { note }), user: toPeer(user), member: await readBack(tg, chat, who) };
}

export const registerMemberTools: Register = (server, context) => {
    server.registerTool(
        'update_chat_member',
        {
            description:
                '管理群或频道里的一个成员：封禁、解封、踢出、限制权限、设为或撤销管理员、改头衔。需要对应的管理员权限。ban、kick、restrict、promote、demote 会直接影响对方，调用前必须先把对象和后果告诉用户并得到明确确认，再传 confirm: true，缺了会在联网前拒绝。kick 是先封禁再解封，两步之间失败时对方会留在封禁状态，错误里会写明，用 unban 补上；已被封禁或已有限制的成员不能 kick（解封会清掉整条记录），会被拒绝。普通群没有封禁，ban 只是把人移出，对方可以被再次拉入（结果里有 note）。restrict 的 until 作用于合并后的全部限制：对方已有其他限制且到期时间与 until 不同时拒绝，避免旧限制被悄悄延长或缩短。restrict 和 promote 的 permissions、admin_rights 只传要改的项，没传的保持对方现状；restrict 只能用在超级群，promote 用在超级群和频道，普通群不支持。unban 在普通群里是空操作（返回 noop）。返回读回的成员现状',
            inputSchema: memberArgs,
        },
        async (args) => {
            const problem = checkMemberAction(args);

            if (problem !== null) {
                return respond(Effect.fail(problem));
            }

            return respond(withChat(context, 'write', args.chat, async (tg, peer) => runMemberAction(tg, peer, args)));
        },
    );
};
