import { describe, expect, test } from 'bun:test';

import { checkListArgs, expiryAt, planInviteLink, planJoinRequests, toInviteLink, type InviteLinkInput } from './invites.ts';

const NOW = Date.parse('2026-12-01T00:00:00Z');

const link = (input: Partial<InviteLinkInput> & Pick<InviteLinkInput, 'action'>) => planInviteLink({ confirm: false, ...input }, NOW);

describe('邀请链接的过期时刻', () => {
    test('带时区的未来时刻通过，不带时区、格式不对或已过去的被拒', () => {
        expect(expiryAt('2026-12-24T09:00:00+08:00', NOW)).toEqual(new Date('2026-12-24T01:00:00Z'));

        for (const value of ['2026-12-24T09:00:00', 'tomorrow', '2026-11-01T00:00:00Z']) {
            expect(expiryAt(value, NOW)).toMatchObject({ _tag: 'InvalidInput' });
        }
    });
});

describe('manage_invite_link 的参数组合', () => {
    test('create 与 edit 带上设置，edit 必须有 link 和至少一项改动', () => {
        expect(link({ action: 'create', usage_limit: 10, with_approval: false })).toEqual({ action: 'create', params: { usageLimit: 10, withApproval: false } });
        expect(link({ action: 'create' })).toEqual({ action: 'create', params: {} });
        expect(link({ action: 'edit', link: 'https://t.me/+Ab', expires_at: '2026-12-24T00:00:00Z' })).toEqual({ action: 'edit', link: 'https://t.me/+Ab', params: { expires: new Date('2026-12-24T00:00:00Z') } });
        expect(link({ action: 'edit', link: 'https://t.me/+Ab' })).toMatchObject({ _tag: 'InvalidInput' });
        expect(link({ action: 'edit', usage_limit: 5 })).toMatchObject({ _tag: 'InvalidInput' });
        expect(link({ action: 'create', link: 'https://t.me/+Ab' })).toMatchObject({ _tag: 'InvalidInput' });
        expect(link({ action: 'create', expires_at: 'tomorrow' })).toMatchObject({ _tag: 'InvalidInput' });
    });

    test('revoke 与 reset_primary 缺 confirm 被拒，带 confirm 才通过', () => {
        expect(link({ action: 'revoke', link: 'https://t.me/+Ab' })).toMatchObject({ _tag: 'InvalidInput' });
        expect(link({ action: 'reset_primary' })).toMatchObject({ _tag: 'InvalidInput' });
        expect(link({ action: 'revoke', link: 'https://t.me/+Ab', confirm: true })).toEqual({ action: 'revoke', link: 'https://t.me/+Ab' });
        expect(link({ action: 'reset_primary', confirm: true })).toEqual({ action: 'reset_primary' });
        expect(link({ action: 'revoke', confirm: true })).toMatchObject({ _tag: 'InvalidInput' });
        expect(link({ action: 'revoke', link: 'https://t.me/+Ab', confirm: true, usage_limit: 3 })).toMatchObject({ _tag: 'InvalidInput' });
        expect(link({ action: 'reset_primary', link: 'https://t.me/+Ab', confirm: true })).toMatchObject({ _tag: 'InvalidInput' });
    });

    test('不破坏的动作不收 confirm', () => {
        expect(link({ action: 'create', confirm: true })).toMatchObject({ _tag: 'InvalidInput' });
    });
});

describe('handle_join_requests 的参数组合', () => {
    const plan = (input: Partial<Parameters<typeof planJoinRequests>[0]>) => planJoinRequests({ action: 'approve', all: false, confirm: false, ...input });

    test('user 与 all 二选一', () => {
        expect(plan({})).toMatchObject({ _tag: 'InvalidInput' });
        expect(plan({ user: '@alice_bob', all: true, confirm: true })).toMatchObject({ _tag: 'InvalidInput' });
        expect(plan({ user: '@alice_bob' })).toEqual({ scope: 'user', user: { kind: 'peer', peer: 'alice_bob' } });
        expect(plan({ user: '12345' })).toEqual({ scope: 'user', user: { kind: 'peer', peer: 12345 } });
    });

    test('user 不能是邀请链接，也不能带 link', () => {
        expect(plan({ user: 'https://t.me/+AbCdEf' })).toMatchObject({ _tag: 'InvalidInput' });
        expect(plan({ user: '@alice_bob', link: 'https://t.me/+Ab' })).toMatchObject({ _tag: 'InvalidInput' });
    });

    test('批量批准与批量拒绝都要 confirm', () => {
        expect(plan({ all: true })).toMatchObject({ _tag: 'InvalidInput' });
        expect(plan({ all: true, action: 'decline' })).toMatchObject({ _tag: 'InvalidInput', detail: expect.stringContaining('拒绝') });
        expect(plan({ all: true, confirm: true })).toEqual({ scope: 'all' });
        expect(plan({ all: true, confirm: true, link: 'https://t.me/+Ab' })).toEqual({ scope: 'all', link: 'https://t.me/+Ab' });
    });
});

describe('list_invite_links 的参数组合', () => {
    const check = (input: Partial<Parameters<typeof checkListArgs>[0]>) => checkListArgs({ kind: 'links', revoked: false, ...input });

    test('各 kind 用不到的参数被拒', () => {
        expect(check({})).toBeNull();
        expect(check({ kind: 'primary' })).toBeNull();
        expect(check({ kind: 'primary', revoked: true })).toMatchObject({ _tag: 'InvalidInput' });
        expect(check({ kind: 'primary', link: 'x' })).toMatchObject({ _tag: 'InvalidInput' });
        expect(check({ kind: 'links', search: 'a' })).toMatchObject({ _tag: 'InvalidInput' });
        expect(check({ kind: 'links', link: 'x', revoked: true })).toMatchObject({ _tag: 'InvalidInput' });
        expect(check({ kind: 'join_requests', admin: '@a_bcd' })).toMatchObject({ _tag: 'InvalidInput' });
    });

    test('入群申请的 search 与 link 不能同时用', () => {
        expect(check({ kind: 'join_requests', search: 'a' })).toBeNull();
        expect(check({ kind: 'join_requests', link: 'x' })).toBeNull();
        expect(check({ kind: 'join_requests', search: 'a', link: 'x' })).toMatchObject({ _tag: 'InvalidInput' });
    });
});

describe('邀请链接视图', () => {
    test('人数不限时 usage_limit 为 null，没有创建者信息时 creator 为 null', () => {
        const fake = { link: 'https://t.me/+Ab', isPrimary: false, isRevoked: true, creator: null, date: new Date('2026-12-01T00:00:00Z'), startDate: null, endDate: new Date('2026-12-24T00:00:00Z'), usageLimit: Infinity, usage: 2, approvalNeeded: true, pendingApprovals: 1 };

        expect(toInviteLink(fake as never)).toEqual({
            link: 'https://t.me/+Ab',
            is_primary: false,
            is_revoked: true,
            creator: null,
            created_at: '2026-12-01T00:00:00.000Z',
            start_at: null,
            expires_at: '2026-12-24T00:00:00.000Z',
            usage_limit: null,
            usage: 2,
            approval_needed: true,
            pending_approvals: 1,
        });
        expect(toInviteLink({ ...fake, usageLimit: 50 } as never).usage_limit).toBe(50);
    });
});
