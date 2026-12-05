import type { ChatInviteLink, ChatInviteLinkMember } from '@mtcute/bun';
import { Effect } from 'effect';
import { z } from 'zod';

import { parseChat, resolveChat, type ChatRef } from '../chat.ts';
import { InvalidInput } from '../errors.ts';
import { toPeer } from '../format.ts';
import { chatArg, limitArg, respond, withChat, type Register } from './common.ts';

/** 过期时刻必须带时区且在未来。 */
export function expiryAt(value: string, now = Date.now()): Date | InvalidInput {
    const at = /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? Date.parse(value) : Number.NaN;

    if (Number.isNaN(at)) {
        return new InvalidInput({ detail: `expires_at 要是带时区的 ISO 8601 时刻（如 2026-12-24T09:00:00+08:00），收到的是 ${value}` });
    }

    if (at <= now) {
        return new InvalidInput({ detail: `expires_at 必须是未来的时刻：${value}` });
    }

    return new Date(at);
}

type LinkParams = Readonly<{ expires?: Date; usageLimit?: number; withApproval?: boolean }>;

export type InviteLinkInput = Readonly<{ action: 'create' | 'edit' | 'revoke' | 'reset_primary'; link?: string | undefined; expires_at?: string | undefined; usage_limit?: number | undefined; with_approval?: boolean | undefined; confirm: boolean }>;

export type InviteLinkPlan = Readonly<{ action: 'create'; params: LinkParams } | { action: 'edit'; link: string; params: LinkParams } | { action: 'revoke'; link: string } | { action: 'reset_primary' }>;

/** 联网前校验 action 与字段的组合：用不到的字段拒绝，破坏性动作要 confirm。 */
export function planInviteLink(input: InviteLinkInput, now = Date.now()): InviteLinkPlan | InvalidInput {
    const link = input.link?.trim();
    const hasSettings = input.expires_at !== undefined || input.usage_limit !== undefined || input.with_approval !== undefined;

    if (input.action === 'revoke' || input.action === 'reset_primary') {
        if (hasSettings) {
            return new InvalidInput({ detail: `${input.action} 不接受 expires_at、usage_limit、with_approval` });
        }

        if (!input.confirm) {
            return new InvalidInput({ detail: input.action === 'revoke' ? '撤销后这条链接立即失效，先向用户确认，再传 confirm: true' : '重置后旧的主链接立即失效，先向用户确认，再传 confirm: true' });
        }

        if (input.action === 'reset_primary') {
            return link === undefined ? { action: 'reset_primary' } : new InvalidInput({ detail: 'reset_primary 不需要 link，它重置的是自己的主链接' });
        }

        return link === undefined || link === '' ? new InvalidInput({ detail: 'revoke 要传 link' }) : { action: 'revoke', link };
    }

    if (input.confirm) {
        return new InvalidInput({ detail: `${input.action} 不需要 confirm` });
    }

    const expires = input.expires_at === undefined ? undefined : expiryAt(input.expires_at, now);

    if (expires instanceof InvalidInput) {
        return expires;
    }

    const params: LinkParams = {
        ...(expires === undefined ? {} : { expires }),
        ...(input.usage_limit === undefined ? {} : { usageLimit: input.usage_limit }),
        ...(input.with_approval === undefined ? {} : { withApproval: input.with_approval }),
    };

    if (input.action === 'create') {
        return link === undefined ? { action: 'create', params } : new InvalidInput({ detail: 'create 不需要 link' });
    }

    if (link === undefined || link === '') {
        return new InvalidInput({ detail: 'edit 要传 link' });
    }

    return hasSettings ? { action: 'edit', link, params } : new InvalidInput({ detail: 'edit 至少要改 expires_at、usage_limit、with_approval 之一' });
}

export type JoinRequestInput = Readonly<{ action: 'approve' | 'decline'; user?: string | undefined; all: boolean; link?: string | undefined; confirm: boolean }>;

export type JoinRequestPlan = Readonly<{ scope: 'user'; user: ChatRef } | { scope: 'all'; link?: string }>;

/** user 与 all 二选一；批量处理（批准或拒绝都算）要 confirm。 */
export function planJoinRequests(input: JoinRequestInput): JoinRequestPlan | InvalidInput {
    if (input.all === (input.user !== undefined)) {
        return new InvalidInput({ detail: 'user 和 all 要二选一：处理单个人传 user，处理全部申请传 all: true' });
    }

    if (input.user !== undefined) {
        if (input.link !== undefined) {
            return new InvalidInput({ detail: 'link 只能和 all: true 一起用' });
        }

        const ref = parseChat(input.user);

        if ('_tag' in ref) {
            return ref;
        }

        return ref.kind === 'invite' ? new InvalidInput({ detail: 'user 要是用户，不能是邀请链接' }) : { scope: 'user', user: ref };
    }

    if (!input.confirm) {
        return new InvalidInput({ detail: `批量${input.action === 'approve' ? '批准' : '拒绝'}所有入群申请不可撤回，先用 list_invite_links 的 kind: join_requests 看一遍并向用户确认，再传 confirm: true` });
    }

    const link = input.link?.trim();

    return link === undefined || link === '' ? { scope: 'all' } : { scope: 'all', link };
}

function creatorOf(link: ChatInviteLink) {
    try {
        const creator = link.creator;

        return creator === null ? null : toPeer(creator);
    } catch {
        return null;
    }
}

export function toInviteLink(link: ChatInviteLink) {
    return {
        link: link.link,
        is_primary: link.isPrimary,
        is_revoked: link.isRevoked,
        creator: creatorOf(link),
        created_at: link.date.toISOString(),
        start_at: link.startDate?.toISOString() ?? null,
        expires_at: link.endDate?.toISOString() ?? null,
        usage_limit: Number.isFinite(link.usageLimit) ? link.usageLimit : null,
        usage: link.usage,
        approval_needed: link.approvalNeeded,
        pending_approvals: link.pendingApprovals,
    };
}

function toJoinRequest(member: ChatInviteLinkMember) {
    return {
        user: toPeer(member.user),
        date: member.date.toISOString(),
        is_pending_request: member.isPendingRequest,
        bio: member.bio,
        approved_by: member.approvedBy === null ? null : toPeer(member.approvedBy),
    };
}

/** 各 kind 用不到的参数拒绝，免得调用方以为生效了。 */
export function checkListArgs(input: Readonly<{ kind: 'links' | 'primary' | 'join_requests'; link?: string | undefined; revoked: boolean; admin?: string | undefined; search?: string | undefined }>): InvalidInput | null {
    if (input.kind !== 'links' && (input.revoked || input.admin !== undefined)) {
        return new InvalidInput({ detail: 'revoked 和 admin 只用于 kind: links' });
    }

    if (input.kind !== 'join_requests' && input.search !== undefined) {
        return new InvalidInput({ detail: 'search 只用于 kind: join_requests' });
    }

    if (input.kind === 'primary' && input.link !== undefined) {
        return new InvalidInput({ detail: 'kind: primary 不接受 link' });
    }

    if (input.kind === 'join_requests' && input.search !== undefined && input.link !== undefined) {
        return new InvalidInput({ detail: 'Telegram 不允许 search 和 link 同时用，二选一' });
    }

    if (input.kind === 'links' && input.link !== undefined && (input.revoked || input.admin !== undefined)) {
        return new InvalidInput({ detail: '按 link 查单条时不用 revoked 和 admin' });
    }

    return null;
}

const linkArg = z.string().min(1).describe('邀请链接，如 https://t.me/+AbCdEf');

const confirmArg = z.boolean().default(false);

export const registerInviteTools: Register = (server, context) => {
    server.registerTool(
        'list_invite_links',
        {
            description:
                '群或频道的邀请链接与入群申请，只读，需要管理员权限（邀请用户权限即可看自己的链接）。kind: links（默认）列出邀请链接，默认是自己创建的，revoked: true 看已撤销的，admin 看别的管理员创建的（只有群主能看），link 查单条；kind: primary 只取自己的主链接；kind: join_requests 列出待处理的入群申请，link 限定某条邀请链接，search 按名字或用户名搜（与 link 不能同时用）。链接字段：link、is_primary、is_revoked、creator、created_at、start_at、expires_at、usage_limit（null 表示不限）、usage、approval_needed、pending_approvals。入群申请字段：user、date、is_pending_request、bio、approved_by。处理申请用 handle_join_requests',
            inputSchema: z.object({
                chat: chatArg,
                kind: z.enum(['links', 'primary', 'join_requests']).default('links').describe('links 邀请链接，primary 自己的主链接，join_requests 待处理的入群申请'),
                link: linkArg.optional().describe('kind: links 时查这一条；kind: join_requests 时只看经由这条链接的申请'),
                revoked: z.boolean().default(false).describe('kind: links 时列出已撤销的链接'),
                admin: chatArg.optional().describe('kind: links 时看这位管理员创建的链接，默认是自己；只有群主能看别人的'),
                search: z.string().min(1).optional().describe('kind: join_requests 时按名字或用户名搜'),
                limit: limitArg(50, 100),
            }),
        },
        async ({ chat, kind, link, revoked, admin, search, limit }) => {
            const problem = checkListArgs({ kind, link, revoked, admin, search });

            if (problem !== null) {
                return respond(Effect.fail(problem));
            }

            const adminRef = admin === undefined ? undefined : parseChat(admin);

            if (adminRef !== undefined && '_tag' in adminRef) {
                return respond(Effect.fail(adminRef));
            }

            return respond(
                withChat(context, 'read', chat, async (tg, peer) => {
                    switch (kind) {
                        case 'primary':
                            return { links: [toInviteLink(await tg.getPrimaryInviteLink(peer))] };
                        case 'join_requests': {
                            const requests = await tg.getInviteLinkMembers(peer, { requested: true, limit, ...(link === undefined ? {} : { link }), ...(search === undefined ? {} : { requestedSearch: search }) });

                            return { total: requests.total, requests: requests.map(toJoinRequest) };
                        }
                        case 'links': {
                            if (link !== undefined) {
                                return { links: [toInviteLink(await tg.getInviteLink(peer, link))] };
                            }

                            const links = await tg.getInviteLinks(peer, { revoked, limit, ...(adminRef === undefined ? {} : { admin: await resolveChat(tg, adminRef) }) });

                            return { total: links.total, links: links.map(toInviteLink) };
                        }
                    }
                }),
            );
        },
    );

    server.registerTool(
        'manage_invite_link',
        {
            description:
                '创建、修改、撤销邀请链接，或重置自己的主链接，需要管理员的「邀请用户」权限。action: create 新建（可选 expires_at 过期时刻、usage_limit 人数上限、with_approval 加入要管理员批准；Telegram 一般不允许人数上限与批准同时设）；edit 修改非主链接，传 link 与要改的字段（至少一个，不能清除已设的过期时刻与人数上限）；revoke 撤销 link，撤销后立即失效，撤销主链接时 Telegram 会自动生成新的主链接并返回它（replaced_by_new_link 为 true）；reset_primary 生成新的主链接，旧的主链接立即失效。revoke 和 reset_primary 不可撤回，必须先向用户确认再传 confirm: true，缺了会在联网前被拒。返回改动后的链接',
            inputSchema: z.object({
                chat: chatArg,
                action: z.enum(['create', 'edit', 'revoke', 'reset_primary']),
                link: linkArg.optional().describe('edit 与 revoke 用，要操作的链接'),
                expires_at: z.string().min(1).optional().describe('create 与 edit 用，过期时刻：带时区的 ISO 8601（如 2026-12-24T09:00:00+08:00），要在未来'),
                usage_limit: z.number().int().min(1).max(99999).optional().describe('create 与 edit 用，最多能有多少人经这条链接加入'),
                with_approval: z.boolean().optional().describe('create 与 edit 用，经这条链接加入要管理员批准'),
                confirm: confirmArg.describe('revoke 与 reset_primary 必须传 true，且要先得到用户确认'),
            }),
        },
        async (input) => {
            const plan = planInviteLink(input);

            if (plan instanceof InvalidInput) {
                return respond(Effect.fail(plan));
            }

            return respond(
                withChat(context, 'write', input.chat, async (tg, peer) => {
                    switch (plan.action) {
                        case 'create':
                            return { ok: true, action: plan.action, link: toInviteLink(await tg.createInviteLink(peer, plan.params)) };
                        case 'edit':
                            return { ok: true, action: plan.action, link: toInviteLink(await tg.editInviteLink({ chatId: peer, link: plan.link, ...plan.params })) };
                        case 'revoke': {
                            const result = await tg.revokeInviteLink(peer, plan.link);

                            return { ok: true, action: plan.action, replaced_by_new_link: !result.isRevoked, link: toInviteLink(result) };
                        }
                        case 'reset_primary':
                            return { ok: true, action: plan.action, link: toInviteLink(await tg.exportInviteLink(peer)) };
                    }
                }),
            );
        },
    );

    server.registerTool(
        'handle_join_requests',
        {
            description:
                '批准或拒绝群或频道的入群申请，需要管理员的「邀请用户」权限。处理单个人传 user；处理全部待处理申请传 all: true，可用 link 限定经某条邀请链接来的申请。批量处理不可撤回，必须先用 list_invite_links 的 kind: join_requests 看一遍，向用户确认后再传 confirm: true，缺了会在联网前被拒。user 与 all 二选一',
            inputSchema: z.object({
                chat: chatArg,
                action: z.enum(['approve', 'decline']).describe('approve 批准，decline 拒绝'),
                user: chatArg.optional().describe('要处理的申请人：@用户名或数字 id'),
                all: z.boolean().default(false).describe('处理全部待处理申请'),
                link: linkArg.optional().describe('all 时只处理经这条邀请链接来的申请'),
                confirm: confirmArg.describe('all: true 时必须传 true，且要先得到用户确认'),
            }),
        },
        async (input) => {
            const plan = planJoinRequests(input);

            if (plan instanceof InvalidInput) {
                return respond(Effect.fail(plan));
            }

            return respond(
                withChat(context, 'write', input.chat, async (tg, peer) => {
                    if (plan.scope === 'user') {
                        await tg.hideJoinRequest({ chatId: peer, user: await resolveChat(tg, plan.user), action: input.action });
                    } else {
                        await tg.hideAllJoinRequests({ chatId: peer, action: input.action, ...(plan.link === undefined ? {} : { link: plan.link }) });
                    }

                    return { ok: true, action: input.action, scope: plan.scope };
                }),
            );
        },
    );
};
