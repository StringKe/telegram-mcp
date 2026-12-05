import { MtPeerNotFoundError, type Chat, type ChatMember, type ChatPermissions, type FullChat, type FullUser, type InputPeerLike, type TelegramClient, type tl } from '@mtcute/bun';
import { Effect } from 'effect';
import { z } from 'zod';

import { parseChat, resolveChat } from '../chat.ts';
import { toPeer, permissionsView } from '../format.ts';
import { chatArg, limitArg, respond, withChat, type Register } from './common.ts';

export const registerChatTools: Register = (server, context) => {
    server.registerTool(
        'get_chat',
        { description:
                '会话详情：私聊给对方的简介、手机号、共同群数；群与频道给简介、成员数与在线数（拿不到时是 null，不是 0）、公开链接或邀请链接、我在里面的身份与权限，以及设置：慢速模式秒数、消息自动删除秒数、关联的讨论群或频道、待审批的入群申请数、是否隐藏成员、是否开启反垃圾、内容保护、入群审批、入群要先加入频道、频道签名、是否话题群、成员默认权限（default_permissions，允许语义，true 是允许）。chat 传还没加入的邀请链接时，返回邀请预览（标题、类型、成员数、是否要审批、部分成员），joined 为 false',
            inputSchema: z.object({ chat: chatArg }),
        },
        async ({ chat }) => {
            const ref = parseChat(chat);

            if ('_tag' in ref) {
                return respond(Effect.fail(ref));
            }

            return respond(
                context.session.call('read', async (tg) => {
                    const preview = ref.kind === 'invite' ? await invitePreview(tg, ref.link) : null;

                    if (preview !== null) {
                        return preview;
                    }

                    const target = await tg.getPeer(await resolveChat(tg, ref));

                    return target.type === 'user' ? userDetail(await tg.getFullUser(target)) : chatDetail(await tg.getFullChat(target));
                }),
            );
        },
    );

    server.registerTool(
        'get_chat_members',
        {
            description: '群或频道的成员，含身份（creator、admin、member、restricted、banned、left）与头衔。不传 query 时给最近活跃的成员；Telegram 每次最多给 200 个，频道只有管理员能看成员',
            inputSchema: z.object({ chat: chatArg, limit: limitArg(50, 200), query: z.string().min(1).optional().describe('按名字或用户名筛选') }),
        },
        async ({ chat, limit, query }) =>
            respond(
                withChat(context, 'read', chat, async (tg, peer) => {
                    const members = await fetchMembers(tg, peer, limit, query);

                    return {
                        total: members.total,
                        members: members.list.map((member) => ({ ...toPeer(member.user), status: member.status, title: member.title, joined_at: member.joinedDate?.toISOString() ?? null })),
                    };
                }),
            ),
    );

    server.registerTool(
        'resolve',
        {
            description:
                '把 @用户名、+国家码手机号、t.me 链接（含邀请链接）或数字 id 解析成会话，返回 id、类型、名称、用户名。后续工具的 chat 参数可以直接传这里返回的 id。还没加入的邀请链接没有会话 id，返回邀请预览（joined 为 false，含标题、类型、成员数、是否要审批）',
            inputSchema: z.object({ query: z.string().min(1).describe('@用户名、+手机号、t.me 链接或数字 id') }),
        },
        async ({ query }) => {
            const ref = parseChat(query);

            if ('_tag' in ref) {
                return respond(Effect.fail(ref));
            }

            return respond(context.session.call('read', async (tg) => (ref.kind === 'invite' ? await invitePreview(tg, ref.link) : null) ?? toPeer(await tg.getPeer(await resolveChat(tg, ref)))));
        },
    );
};

/** 普通群的成员一次全给且服务端不支持搜索，mtcute 在这条路径上会忽略 query，只能在本地筛。 */
async function fetchMembers(tg: TelegramClient, peer: InputPeerLike, limit: number, query: string | undefined): Promise<{ total: number; list: ChatMember[] }> {
    if ((await tg.resolvePeer(peer))._ !== 'inputPeerChat') {
        const members = await tg.getChatMembers(peer, { limit, ...(query === undefined ? {} : { query, type: 'all' as const }) });

        return { total: members.total, list: [...members] };
    }

    const needle = query?.toLowerCase();
    const matched = (await tg.getChatMembers(peer, { limit: 0 })).filter((member) => needle === undefined || member.user.displayName.toLowerCase().includes(needle) || (member.user.username?.toLowerCase().includes(needle) ?? false));

    return { total: matched.length, list: matched.slice(0, limit) };
}

function userDetail(user: FullUser) {
    return {
        ...toPeer(user),
        bio: user.bio,
        phone: user.phoneNumber,
        is_contact: user.isContact,
        is_premium: user.isPremium,
        common_chats_count: user.commonChatsCount,
        link: user.username === null ? null : `https://t.me/${user.username}`,
    };
}

/** 还没加入的邀请链接的预览；已经加入时返回 null，调用方改走正常的会话解析。 */
export async function invitePreview(tg: TelegramClient, link: string) {
    try {
        const preview = await tg.getChatPreview(link);

        return {
            joined: false as const,
            title: preview.title,
            type: preview.type,
            is_public: preview.public,
            members_count: preview.memberCount,
            requires_approval: preview.withApproval,
            invite_link: preview.link,
            some_members: preview.someMembers.map((member) => toPeer(member)),
        };
    } catch (error) {
        if (error instanceof MtPeerNotFoundError) {
            return null;
        }

        throw error;
    }
}

/** 普通群的人数在 full.participants 里，超级群与频道在 participantsCount；拿不到是 null，不是 0。 */
export function membersCountOf(chat: FullChat): number | null {
    const full = chat.full;

    if (full._ === 'channelFull') {
        return full.participantsCount ?? null;
    }

    if (full._ === 'chatFull') {
        return full.participants._ === 'chatParticipants' ? full.participants.participants.length : 'participantsCount' in chat.raw ? (chat.raw.participantsCount ?? null) : null;
    }

    return null;
}

function chatDetail(chat: FullChat) {
    const linked = chat.linkedChat;

    return {
        ...toPeer(chat),
        description: chat.bio,
        members_count: membersCountOf(chat),
        online_count: chat.full._ === 'channelFull' ? (chat.full.onlineCount ?? null) : null,
        link: chat.username === null ? null : `https://t.me/${chat.username}`,
        invite_link: chat.inviteLink?.link ?? null,
        me: {
            is_member: chat.isMember,
            is_creator: chat.isCreator,
            is_admin: chat.isAdmin,
            can_send_messages: canSend(chat),
            admin_rights: chat.adminRights === null ? [] : grantedRights(chat.adminRights),
        },
        slowmode_seconds: chat.slowmodeSeconds,
        ttl_seconds: chat.ttlPeriod,
        linked_chat: linked === null ? null : toPeer(linked),
        pending_join_requests: chat.pendingJoinRequests,
        has_hidden_participants: chat.hasHiddenParticipants,
        has_native_antispam: chat.hasNativeAntispam,
        has_content_protection: chat.hasContentProtection,
        has_join_requests: chat.hasJoinRequests,
        has_join_to_send: chat.hasJoinToSend,
        has_signatures: chat.hasSignatures,
        is_forum: chat.isForum,
        default_permissions: permissionsView(chat.defaultPermissions),
    };
}

/** 成员个人限制与群默认限制叠加，任何一层禁了发言（sendMessages）或纯文本（sendPlain）就发不了。 */
export function canSend(chat: Chat): boolean {
    if (!chat.isMember || chat.isBanned) {
        return false;
    }

    if (chat.chatType === 'channel') {
        return chat.isCreator || chat.adminRights?.postMessages === true;
    }

    // 普通群的创建者靠 creator 标志，不一定带 adminRights。
    return chat.isCreator || chat.isAdmin || (allowsText(chat.permissions) && allowsText(chat.defaultPermissions));
}

function allowsText(permissions: ChatPermissions | null): boolean {
    return permissions === null || (permissions.canSendMessages && permissions.canSendText);
}

function grantedRights(rights: tl.RawChatAdminRights): string[] {
    return Object.entries(rights)
        .filter(([key, value]) => key !== '_' && value === true)
        .map(([key]) => key);
}
