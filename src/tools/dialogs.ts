import { Effect } from 'effect';
import { z } from 'zod';

import { parseChat } from '../chat.ts';
import { InvalidInput } from '../errors.ts';
import { toPeer } from '../format.ts';
import { chatArg, chatsArg, respond, withChat, withChats, type Register } from './common.ts';

const MUTE_FOREVER = 2_147_483_647;

/** 返回 Telegram 要的 unix 秒；时刻必须带时区且在未来，mute_until 是 int32，超出的按 forever。 */
export function muteUntil(until: string): number | InvalidInput {
    if (until === 'forever') {
        return MUTE_FOREVER;
    }

    const at = /(?:Z|[+-]\d{2}:\d{2})$/i.test(until) ? Date.parse(until) : Number.NaN;

    if (Number.isNaN(at)) {
        return new InvalidInput({ detail: `until 要是带时区的 ISO 8601 时刻（如 2026-10-14T08:00:00Z）或 "forever"，收到的是 ${until}` });
    }

    if (at <= Date.now()) {
        return new InvalidInput({ detail: `until 必须是未来的时刻：${until}` });
    }

    return Math.min(Math.floor(at / 1000), MUTE_FOREVER);
}

/** users 里的数字 id 要先变成 number，字符串形式的数字 mtcute 当用户名会报错；只认用户，不认邀请链接和手机号。 */
export function parseUsers(users: readonly string[]): (number | string)[] | InvalidInput {
    const parsed: (number | string)[] = [];

    for (const user of users) {
        const ref = parseChat(user);

        if ('_tag' in ref) {
            return ref;
        }

        if (ref.kind !== 'peer') {
            return new InvalidInput({ detail: `users 只接受 @用户名、数字 id 或 "me"：${user}` });
        }

        parsed.push(ref.peer);
    }

    return parsed;
}

export const registerDialogTools: Register = (server, context) => {
    server.registerTool(
        'mute_chat',
        {
            description: '会话免打扰。until 传带时区的 ISO 8601 时刻表示静音到那时，传 "forever" 或不传表示一直静音',
            inputSchema: z.object({ chat: chatArg, until: z.string().min(1).default('forever').describe('静音到何时：ISO 8601 时刻（UTC，如 2026-10-14T08:00:00Z）或 "forever"') }),
        },
        async ({ chat, until }) => {
            const seconds = muteUntil(until);

            if (typeof seconds !== 'number') {
                return respond(Effect.fail(seconds));
            }

            return respond(
                withChat(context, 'write', chat, async (tg, peer) => {
                    await tg.call({ _: 'account.updateNotifySettings', peer: { _: 'inputNotifyPeer', peer: await tg.resolvePeer(peer) }, settings: { _: 'inputPeerNotifySettings', muteUntil: seconds } });

                    return { ok: true, muted_until: seconds === MUTE_FOREVER ? 'forever' : new Date(seconds * 1000).toISOString() };
                }),
            );
        },
    );

    server.registerTool('unmute_chat', { description: '取消会话的免打扰', inputSchema: z.object({ chat: chatArg }) }, async ({ chat }) =>
        respond(
            withChat(context, 'write', chat, async (tg, peer) => {
                await tg.call({ _: 'account.updateNotifySettings', peer: { _: 'inputNotifyPeer', peer: await tg.resolvePeer(peer) }, settings: { _: 'inputPeerNotifySettings', muteUntil: 0 } });

                return { ok: true };
            }),
        ),
    );

    server.registerTool('archive_chats', { description: '把会话移进归档', inputSchema: z.object({ chats: chatsArg.min(1) }) }, async ({ chats }) =>
        respond(
            withChats(context, 'write', chats, async (tg, peers) => {
                await tg.archiveChats(peers);

                return { ok: true, count: peers.length };
            }),
        ),
    );

    server.registerTool('unarchive_chats', { description: '把会话移出归档', inputSchema: z.object({ chats: chatsArg.min(1) }) }, async ({ chats }) =>
        respond(
            withChats(context, 'write', chats, async (tg, peers) => {
                await tg.unarchiveChats(peers);

                return { ok: true, count: peers.length };
            }),
        ),
    );

    server.registerTool(
        'pin_dialog',
        { description: '在会话列表里置顶一个会话，unpin 为 true 时取消置顶。置顶会话里的某条消息用 pin_message', inputSchema: z.object({ chat: chatArg, unpin: z.boolean().default(false).describe('取消置顶') }) },
        async ({ chat, unpin }) =>
            respond(
                withChat(context, 'write', chat, async (tg, peer) => {
                    await tg.call({ _: 'messages.toggleDialogPin', peer: { _: 'inputDialogPeer', peer: await tg.resolvePeer(peer) }, ...(unpin ? {} : { pinned: true }) });

                    return { ok: true, pinned: !unpin };
                }),
            ),
    );

    server.registerTool(
        'mark_unread',
        { description: '给会话打上或去掉「未读」标记，不改动具体消息的已读状态。把消息真正标成已读用 mark_read', inputSchema: z.object({ chat: chatArg, unread: z.boolean().describe('true 标为未读，false 去掉未读标记') }) },
        async ({ chat, unread }) =>
            respond(
                withChat(context, 'write', chat, async (tg, peer) => {
                    await tg.call({ _: 'messages.markDialogUnread', peer: { _: 'inputDialogPeer', peer: await tg.resolvePeer(peer) }, ...(unread ? { unread: true } : {}) });

                    return { ok: true, unread };
                }),
            ),
    );

    server.registerTool(
        'join_chat',
        {
            description: '以本人身份加入群或频道：传 @用户名、t.me 公开链接或邀请链接（t.me/+xxx、t.me/joinchat/xxx）。status 为 ok 是已加入，request_sent 是已发出申请等管理员批准，webview 是群要求先在 Telegram 客户端里完成验证',
            inputSchema: z.object({ chat: chatArg }),
        },
        async ({ chat }) => {
            const ref = parseChat(chat);

            if ('_tag' in ref) {
                return respond(Effect.fail(ref));
            }

            if (ref.kind === 'phone') {
                return respond(Effect.fail(new InvalidInput({ detail: '手机号对应的是个人账号，不能加入' })));
            }

            return respond(
                context.session.call('write', async (tg) => {
                    const result = await tg.joinChat(ref.kind === 'invite' ? ref.link : ref.peer);

                    switch (result.status) {
                        case 'ok':
                            return { status: result.status, chat: toPeer(result.chat) };
                        case 'request_sent':
                            return { status: result.status };
                        case 'webview':
                            return { status: result.status, bot: toPeer(result.bot) };
                    }
                }),
            );
        },
    );

    server.registerTool('leave_chat', { description: '以本人身份退出群或频道，调用前必须先得到用户确认', inputSchema: z.object({ chat: chatArg }) }, async ({ chat }) =>
        respond(
            withChat(context, 'write', chat, async (tg, peer) => {
                await tg.leaveChat(peer);

                return { ok: true };
            }),
        ),
    );

    server.registerTool(
        'add_chat_members',
        {
            description: '以本人身份把用户或机器人加进群或超级群，返回没能加进去的成员（对方隐私设置不允许、机器人未开 Allow Groups 等）。只加普通成员，不给管理员权限；调用前必须先得到用户确认',
            inputSchema: z.object({ chat: chatArg, users: z.array(chatArg).min(1).max(20).describe('要加的 @用户名或数字 id') }),
        },
        async ({ chat, users }) => {
            const invitees = parseUsers(users);

            if ('_tag' in invitees) {
                return respond(Effect.fail(invitees));
            }

            return respond(
                withChat(context, 'write', chat, async (tg, peer) => {
                    const missing = await tg.addChatMembers(peer, invitees, { forwardCount: 0 });

                    return { ok: missing.length === 0, missing: missing.map((invitee) => ({ user_id: String(invitee.userId), premium_would_allow_invite: invitee.premiumWouldAllowInvite ?? false, premium_required_for_pm: invitee.premiumRequiredForPm ?? false })) };
                }),
            );
        },
    );

    server.registerTool(
        'sync_now',
        {
            description:
                '立即对账一次：遍历会话，把断线、休眠或停机期间漏掉的新消息从历史补进 get_new_messages。已有一轮在跑时直接返回 status: running 与开始时刻；否则跑完返回 status: finished 与补收统计（检查的会话数、补收的会话数与条数、失败的会话、耗时）。pending_chats 大于 0 表示还有会话没补完（到了上限或失败），error 不为空表示这一轮中途停下（如长时间限流），daemon 会在 retry_at 自动接着补',
            inputSchema: z.object({}),
        },
        async () => respond(context.session.call('read', (tg) => context.session.catchUp(tg))),
    );
};
