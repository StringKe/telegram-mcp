import { describe, expect, test } from 'bun:test';
import { MtPeerNotFoundError, tl } from '@mtcute/bun';

import { classify, errorBody, floodOf, InvalidInput, NotLoggedIn } from './errors.ts';

describe('classify -> errorBody', () => {
    test('FLOOD_WAIT 带秒数与原始码', () => {
        const body = errorBody(classify(tl.RpcError.fromTl({ _: 'rpc_error', errorCode: 420, errorMessage: 'FLOOD_WAIT_37' }), 'write'));

        expect(body).toEqual({ code: 'FLOOD_WAIT_37', message: 'Telegram 限流，37 秒后再试', retry_after_seconds: 37 });
    });

    test.each(['SLOWMODE_WAIT_30', 'FLOOD_PREMIUM_WAIT_12', 'FLOOD_TEST_PHONE_WAIT_5'])('%s 是限流：带真实码与等待秒数', (text) => {
        const seconds = Number(text.split('_').at(-1));
        const error = tl.RpcError.fromTl({ _: 'rpc_error', errorCode: 420, errorMessage: text });
        const body = errorBody(classify(error, 'write'));

        expect(floodOf(error)).toEqual({ seconds, code: text });
        expect(body).toMatchObject({ code: text, retry_after_seconds: seconds });
        expect(body.code).not.toContain('%d');
    });

    test('慢速模式的提示说清是慢速模式', () => {
        const body = errorBody(classify(tl.RpcError.fromTl({ _: 'rpc_error', errorCode: 420, errorMessage: 'SLOWMODE_WAIT_30' }), 'write'));

        expect(body.message).toContain('慢速模式');
    });

    test('其他拒绝不是限流', () => {
        expect(floodOf(new tl.RpcError(400, 'PEER_ID_INVALID'))).toBeNull();
        expect(floodOf(new Error('FLOOD_WAIT_3'))).toBeNull();
    });

    test('单次请求超时（TIMEOUT）读归连不上、写归结果不明', () => {
        const timeout = tl.RpcError.fromTl({ _: 'rpc_error', errorCode: 400, errorMessage: 'TIMEOUT' });

        expect(errorBody(classify(timeout, 'read')).code).toBe('TELEGRAM_UNREACHABLE');
        expect(errorBody(classify(timeout, 'write')).code).toBe('OUTCOME_UNKNOWN');
    });

    test.each([
        'BOT_RESPONSE_TIMEOUT',
        'DATA_INVALID',
        'MESSAGE_ID_INVALID',
        'BUTTON_DATA_INVALID',
        'USER_ADMIN_INVALID',
        'USER_NOT_MUTUAL_CONTACT',
        'USER_PRIVACY_RESTRICTED',
        'CHAT_NOT_MODIFIED',
        'CHANNEL_NOT_MODIFIED',
        'USAGE_LIMIT_INVALID',
        'CHAT_ID_INVALID',
        'TOPIC_ID_INVALID',
        'TOPIC_NOT_MODIFIED',
        'CHANNELS_TOO_MUCH',
        'CHAT_ADMIN_REQUIRED',
        'RIGHT_FORBIDDEN',
        'ADMIN_RANK_INVALID',
        'INVITE_HASH_EXPIRED',
        'HIDE_REQUESTER_MISSING',
        'BOT_INLINE_DISABLED',
        'QUERY_ID_INVALID',
        'RESULT_ID_INVALID',
        'MEDIA_CAPTION_TOO_LONG',
        'PHOTO_INVALID_DIMENSIONS',
        'MEDIA_INVALID',
    ])('%s 有中文说明', (code) => {
        const body = errorBody(classify(new tl.RpcError(400, code), 'write'));

        expect(body.code).toBe(code);
        expect(body.message).not.toContain('Telegram 拒绝了这次请求');
    });

    test('MEDIA_INVALID 的说明不只讲投票', () => {
        expect(errorBody(classify(new tl.RpcError(400, 'MEDIA_INVALID'), 'write')).message).toContain('格式');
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
