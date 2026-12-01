import type { Chat, ChatMember, ChatPermissions, FullChat, FullUser, InputPeerLike, TelegramClient, tl } from '@mtcute/bun';
import { z } from 'zod';

import { toPeer } from '../format.ts';
import { chatArg, limitArg, respond, withChat, type Register } from './common.ts';

export const registerChatTools: Register = (server, context) => {
    server.registerTool(
        'get_chat',
        { description: '会话详情：私聊给对方的简介、手机号、共同群数；群与频道给简介、成员数、在线数、公开链接或邀请链接、我在里面的身份与权限', inputSchema: z.object({ chat: chatArg }) },
        async ({ chat }) =>
            respond(
                withChat(context, 'read', chat, async (tg, peer) => {
                    const target = await tg.getPeer(peer);

                    return target.type === 'user' ? userDetail(await tg.getFullUser(target)) : chatDetail(await tg.getFullChat(target));
                }),
            ),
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
            description: '把 @用户名、+国家码手机号、t.me 链接（含邀请链接）或数字 id 解析成会话，返回 id、类型、名称、用户名。后续工具的 chat 参数可以直接传这里返回的 id',
            inputSchema: z.object({ query: z.string().min(1).describe('@用户名、+手机号、t.me 链接或数字 id') }),
        },
        async ({ query }) => respond(withChat(context, 'read', query, async (tg, peer) => toPeer(await tg.getPeer(peer)))),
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

function chatDetail(chat: FullChat) {
    return {
        ...toPeer(chat),
        description: chat.bio,
        members_count: chat.membersCount,
        online_count: chat.onlineCount,
        link: chat.username === null ? null : `https://t.me/${chat.username}`,
        invite_link: chat.inviteLink?.link ?? null,
        me: {
            is_member: chat.isMember,
            is_creator: chat.isCreator,
            is_admin: chat.isAdmin,
            can_send_messages: canSend(chat),
            admin_rights: chat.adminRights === null ? [] : grantedRights(chat.adminRights),
        },
    };
}

function canSend(chat: Chat): boolean {
    if (!chat.isMember || chat.isBanned) {
        return false;
    }

    if (chat.chatType === 'channel') {
        return chat.isCreator || chat.adminRights?.postMessages === true;
    }

    return chat.isAdmin || allowsText(chat.permissions ?? chat.defaultPermissions);
}

function allowsText(permissions: ChatPermissions | null): boolean {
    return permissions?.canSendMessages ?? true;
}

function grantedRights(rights: tl.RawChatAdminRights): string[] {
    return Object.entries(rights)
        .filter(([key, value]) => key !== '_' && value === true)
        .map(([key]) => key);
}
