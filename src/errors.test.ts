import { describe, expect, test } from 'bun:test';
import { MtPeerNotFoundError, tl } from '@mtcute/bun';

import { classify, errorBody, InvalidInput, NotLoggedIn } from './errors.ts';

describe('classify -> errorBody', () => {
    test('FLOOD_WAIT 带秒数与原始码', () => {
        const body = errorBody(classify(tl.RpcError.fromTl({ _: 'rpc_error', errorCode: 420, errorMessage: 'FLOOD_WAIT_37' }), 'write'));

        expect(body).toEqual({ code: 'FLOOD_WAIT_37', message: 'Telegram 限流，37 秒后再试', retry_after_seconds: 37 });
    });

    test.each(['PEER_ID_INVALID', 'CHAT_WRITE_FORBIDDEN', 'MESSAGE_ID_INVALID', 'AUTH_KEY_UNREGISTERED'])('%s 保留原始码并给中文说明', (code) => {
        const body = errorBody(classify(new tl.RpcError(400, code), 'write'));

        expect(body.code).toBe(code);
        expect(body.message).not.toContain('Telegram 拒绝了这次请求');
    });

    test('未登记的拒绝码照原样带出', () => {
        expect(errorBody(classify(new tl.RpcError(400, 'SOME_NEW_ERROR'), 'read')).code).toBe('SOME_NEW_ERROR');
    });

    test('传输失败：读可重试，写结果不明', () => {
        expect(errorBody(classify(new Error('socket closed'), 'read')).code).toBe('TELEGRAM_UNREACHABLE');
        expect(errorBody(classify(new Error('socket closed'), 'write')).code).toBe('OUTCOME_UNKNOWN');
        expect(errorBody(classify(new tl.RpcError(500, 'INTERNAL'), 'write')).code).toBe('OUTCOME_UNKNOWN');
    });

    test('本地拒绝与自己的错误不经网络分类', () => {
        expect(errorBody(classify(new MtPeerNotFoundError('nope'), 'write')).code).toBe('PEER_NOT_FOUND');
        expect(errorBody(classify(new InvalidInput({ detail: '这条消息没有可下载的文件' }), 'read'))).toEqual({ code: 'INVALID_INPUT', message: '这条消息没有可下载的文件' });
        expect(errorBody(new NotLoggedIn()).message).toContain('bun run login');
    });
});
