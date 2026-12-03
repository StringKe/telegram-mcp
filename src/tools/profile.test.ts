import { describe, expect, test } from 'bun:test';
import { tl } from '@mtcute/bun';

import { classify, errorBody } from '../errors.ts';
import { applySteps, usernameArg, type Step } from './profile.ts';

const ok = (field: string): Step => ({ fields: [field], run: async () => true });
const fail = (field: string, error: unknown): Step => ({ fields: [field], run: async () => Promise.reject(error) });

describe('分步改资料', () => {
    test('全部成功时列出 changed，返回 false 或 Telegram 说没变化的进 unchanged', async () => {
        const outcome = await applySteps([ok('title'), { fields: ['photo'], run: async () => false }, fail('username', new tl.RpcError(400, 'USERNAME_NOT_MODIFIED')), { fields: ['first_name', 'bio'], run: async () => true }]);

        expect(outcome).toEqual({ changed: ['title', 'first_name', 'bio'], unchanged: ['photo', 'username'] });
    });

    test('第一步就失败时原样抛出，错误码不变', async () => {
        const error = new tl.RpcError(400, 'CHAT_ADMIN_REQUIRED');

        await expect(applySteps([fail('title', error), ok('description')])).rejects.toBe(error);
    });

    test('中途失败时错误带上已生效的字段，后面的步骤不再执行', async () => {
        let ran = false;
        const caught = await applySteps([ok('title'), fail('username', new tl.RpcError(400, 'USERNAME_OCCUPIED')), { fields: ['photo'], run: async () => (ran = true) }]).catch((error: unknown) => error);
        const body = errorBody(classify(caught, 'write'));

        expect(ran).toBe(false);
        expect(body).toEqual({ code: 'USERNAME_OCCUPIED', message: 'title 已经改好，username 没改成：这个用户名已被占用', applied: ['title'] });
    });

    test('中途限流时保留 retry_after_seconds', async () => {
        const caught = await applySteps([ok('title'), fail('photo', tl.RpcError.fromTl({ _: 'rpc_error', errorCode: 420, errorMessage: 'FLOOD_WAIT_30' }))]).catch((error: unknown) => error);

        expect(errorBody(classify(caught, 'write'))).toMatchObject({ code: 'FLOOD_WAIT_30', retry_after_seconds: 30, applied: ['title'] });
    });

    test('中途结果未知时不说没改成', async () => {
        const caught = await applySteps([ok('title'), fail('photo', new Error('timeout'))]).catch((error: unknown) => error);

        expect(errorBody(classify(caught, 'write'))).toMatchObject({ code: 'OUTCOME_UNKNOWN', message: expect.stringMatching(/^title 已经改好，photo 不确定有没有生效：/), applied: ['title'] });
    });

    test('会话失效的错误即使在中途也原样抛出', async () => {
        const error = new tl.RpcError(401, 'AUTH_KEY_UNREGISTERED');

        await expect(applySteps([ok('title'), fail('description', error)])).rejects.toBe(error);
    });
});

describe('用户名参数', () => {
    test('去掉开头的 @，空串保留表示去掉用户名', () => {
        expect(usernameArg.parse('@my_channel')).toBe('my_channel');
        expect(usernameArg.parse('Abc12')).toBe('Abc12');
        expect(usernameArg.parse('')).toBe('');
    });

    test('太短、数字开头、下划线结尾或含非法字符的被拒', () => {
        for (const value of ['abcd', '1abcde', 'abcde_', 'abc-de', '@', `a${'b'.repeat(32)}`]) {
            expect(usernameArg.safeParse(value).success).toBe(false);
        }
    });
});
