import { describe, expect, test } from 'bun:test';

import { Message, PeersIndex, type tl } from '@mtcute/bun';

import { InvalidInput } from '../errors.ts';
import { toButton, type RawButton } from '../markup.ts';
import { planPress, runPress, staleButton, type PressOptions } from './buttons.ts';

const none: PressOptions = { confirmSharePhone: false, confirmSharePeers: false, location: undefined, peers: undefined };

const inlineBtn = (text: string, type: Extract<RawButton, { _: 'keyboardInlineButton' }>['type']): RawButton => ({ _: 'keyboardInlineButton', text, type });
const replyBtn = (text: string, type: Extract<RawButton, { _: 'keyboardButton' }>['type']): RawButton => ({ _: 'keyboardButton', text, type });

const plan = (raw: RawButton, options: PressOptions = none) => planPress(toButton(raw, 0, 0), raw, options);

describe('planPress', () => {
    test('callback 带原始字节，不是 data_text', () => {
        const data = new Uint8Array([0xff, 0x01]);

        expect(plan(inlineBtn('x', { _: 'inlineButtonTypeCallback', data }))).toEqual({ do: 'callback', data });
    });

    test('game 打 game 标志', () => {
        expect(plan(inlineBtn('g', { _: 'inlineButtonTypeGame' }))).toEqual({ do: 'game' });
    });

    test('要密码的回调不发请求', () => {
        expect(plan(inlineBtn('x', { _: 'inlineButtonTypeCallback', data: new Uint8Array([1]), requiresPassword: true }))).toEqual({ do: 'password_required' });
    });

    test('url、web_app、url_auth、switch_inline、copy、user_profile 只返回信息', () => {
        const cases: [RawButton, string][] = [
            [inlineBtn('u', { _: 'inlineButtonTypeUrl', url: 'https://a' }), 'url'],
            [inlineBtn('w', { _: 'inlineButtonTypeWebView', url: 'https://w' }), 'web_app'],
            [inlineBtn('a', { _: 'inlineButtonTypeUrlAuth', url: 'https://x', buttonId: 1 }), 'url_auth'],
            [inlineBtn('s', { _: 'inlineButtonTypeSwitchInline', query: 'q' }), 'switch_inline'],
            [inlineBtn('c', { _: 'inlineButtonTypeCopy', copyText: 'c' }), 'copy'],
            [inlineBtn('p', { _: 'inlineButtonTypeUserProfile', userId: 9 }), 'user_profile'],
        ];

        for (const [raw, action] of cases) {
            expect(plan(raw)).toMatchObject({ do: 'info', result: { action } });
        }
    });

    test('付款、禁用、发起投票、未知类型被拒', () => {
        for (const raw of [
            inlineBtn('b', { _: 'inlineButtonTypeBuy' }),
            inlineBtn('d', { _: 'inlineButtonTypeDisabled' }),
            replyBtn('p', { _: 'buttonTypeRequestPoll' }),
            inlineBtn('?', { _: 'inlineButtonTypeFuture' } as never),
        ]) {
            expect(plan(raw)).toBeInstanceOf(InvalidInput);
        }
    });

    test('回复键盘文字按钮发出按钮文字', () => {
        expect(plan(replyBtn('是', { _: 'buttonTypeDefault' }))).toEqual({ do: 'text', text: '是' });
    });

    test('request_phone 没确认就拒绝，确认后才发', () => {
        const raw = replyBtn('手机', { _: 'buttonTypeRequestPhone' });

        expect(plan(raw)).toBeInstanceOf(InvalidInput);
        expect(plan(raw, { ...none, confirmSharePhone: true })).toEqual({ do: 'phone' });
    });

    test('request_geo 要 location', () => {
        const raw = replyBtn('位置', { _: 'buttonTypeRequestGeoLocation' });

        expect(plan(raw)).toBeInstanceOf(InvalidInput);
        expect(plan(raw, { ...none, location: { latitude: 1, longitude: 2 } })).toEqual({ do: 'geo', latitude: 1, longitude: 2 });
    });

    test('request_peer 要 peers 且不超过 max_quantity', () => {
        const raw = replyBtn('选人', { _: 'buttonTypeRequestPeer', buttonId: 7, maxQuantity: 1, peerType: { _: 'requestPeerTypeUser' } });

        expect(plan(raw)).toBeInstanceOf(InvalidInput);
        expect(plan(raw, { ...none, peers: ['@a', '@b'] })).toBeInstanceOf(InvalidInput);
        expect(plan(raw, { ...none, peers: ['@a'], confirmSharePeers: true })).toEqual({ do: 'peer', buttonId: 7, peers: ['@a'] });
    });

    test('request_peer 没确认分享就拒绝，提示里列出会话', () => {
        const raw = replyBtn('选人', { _: 'buttonTypeRequestPeer', buttonId: 7, maxQuantity: 1, peerType: { _: 'requestPeerTypeUser' } });
        const result = plan(raw, { ...none, peers: ['@a'] });

        expect(result).toBeInstanceOf(InvalidInput);
        expect((result as InvalidInput).detail).toContain('@a');
        expect((result as InvalidInput).detail).toContain('confirm_share_peers');
    });
});

describe('staleButton', () => {
    const view = toButton(inlineBtn('删除', { _: 'inlineButtonTypeGame' }), 0, 0);

    test('文字不符就拒绝并带最新键盘，相符或没传则放行', () => {
        const markup = { type: 'inline', rows: [[view]] } as const;

        expect(staleButton(view, '保留', markup)).toBeInstanceOf(InvalidInput);
        expect(staleButton(view, '删除', markup)).toBeUndefined();
        expect(staleButton(view, undefined, markup)).toBeUndefined();
        expect((staleButton(view, '保留', markup) as InvalidInput).detail).toContain('删除');
    });
});

describe('runPress', () => {
    const user = { _: 'user', id: 1, firstName: 'U' } as tl.TypeUser;
    const group: tl.TypeChat = { _: 'chat', id: 2, title: 'G', photo: { _: 'chatPhotoEmpty' }, participantsCount: 2, date: 1, version: 1 };

    const inlineMarkup = (...buttons: tl.TypeKeyboardInlineButton[]): tl.TypeReplyMarkup => ({ _: 'replyInlineMarkup', rows: [{ _: 'keyboardInlineButtonRow', buttons }] });
    const replyMarkup = (...buttons: tl.TypeKeyboardButton[]): tl.TypeReplyMarkup => ({ _: 'replyKeyboardMarkup', rows: [{ _: 'keyboardButtonRow', buttons }] });

    const message = (inGroup: boolean, markup: tl.TypeReplyMarkup | undefined): Message =>
        new Message(
            { _: 'message', id: 7, peerId: inGroup ? { _: 'peerChat', chatId: 2 } : { _: 'peerUser', userId: 1 }, date: 1_700_000_000, message: 'hi', ...(markup === undefined ? {} : { replyMarkup: markup }) },
            PeersIndex.from({ _: 'messages.messages', messages: [], users: [user], chats: [group] } as never),
        );

    const calls: { name: string; args: unknown[] }[] = [];
    const record = <A>(name: string, result: A) => async (...args: unknown[]): Promise<A> => {
        calls.push({ name, args });

        return result;
    };

    const fakeContext = { session: { topics: { fill: async () => undefined, named: (view: unknown) => view, remember: () => undefined } } } as never;

    const fakeTg = (found: Message | null) =>
        ({
            getMessages: record('getMessages', [found]),
            getCallbackAnswer: record('getCallbackAnswer', { alert: true, message: 'ok', cacheTime: 5 }),
            call: record('call', { _: 'messages.botCallbackAnswer', url: 'https://game', cacheTime: 0 }),
            resolvePeer: record('resolvePeer', { _: 'inputPeerSelf' }),
            sendText: async (...args: unknown[]) => {
                calls.push({ name: 'sendText', args });

                return message(false, undefined);
            },
        }) as never;

    const run = (tg: never, overrides: Partial<Parameters<typeof runPress>[3]> = {}) =>
        runPress(fakeContext, tg, 'peer' as never, { id: '7', row: 0, col: 0, expect_text: undefined, topic_id: undefined, reply: undefined, timeout_ms: 5000, options: none, ...overrides });

    const sendTextArgs = () => calls.find((call) => call.name === 'sendText')?.args;

    test('callback 按行列取按钮，把原始 data 与超时交给 getCallbackAnswer', async () => {
        calls.length = 0;
        const data = new Uint8Array([0xff]);
        const markup = inlineMarkup({ _: 'keyboardInlineButton', text: 'a', type: { _: 'inlineButtonTypeDisabled' } }, { _: 'keyboardInlineButton', text: 'b', type: { _: 'inlineButtonTypeCallback', data } });
        const result = await run(fakeTg(message(true, markup)), { col: 1 });

        expect(result).toEqual({ kind: 'callback', action: 'callback', answer: { alert: true, message: 'ok', url: null, native_ui: false, cache_time: 5 } });
        expect(calls.find((call) => call.name === 'getCallbackAnswer')?.args).toEqual([{ chatId: 'peer', message: 7, data, timeout: 5000 }]);
    });

    test('game 直接发不带 data 的 TL 请求', async () => {
        calls.length = 0;
        const result = await run(fakeTg(message(true, inlineMarkup({ _: 'keyboardInlineButton', text: 'g', type: { _: 'inlineButtonTypeGame' } }))));
        const request = calls.find((call) => call.name === 'call');

        expect(result).toEqual({ kind: 'game', action: 'game', url: 'https://game' });
        expect(request?.args[0]).toEqual({ _: 'messages.getBotCallbackAnswer', peer: { _: 'inputPeerSelf' }, msgId: 7, game: true });
        expect(request?.args[0]).not.toHaveProperty('data');
        expect(request?.args[1]).toEqual({ timeout: 5000, throw503: true });
        expect(calls.some((call) => call.name === 'getCallbackAnswer')).toBe(false);
    });

    test('文字按钮：群里缺省回复挂键盘的消息，私聊不回复，reply 可覆盖', async () => {
        const markup = replyMarkup({ _: 'keyboardButton', text: '是', type: { _: 'buttonTypeDefault' } });
        const cases: [boolean, boolean | undefined, object][] = [
            [true, undefined, { replyTo: 7 }],
            [false, undefined, {}],
            [true, false, {}],
            [false, true, { replyTo: 7 }],
        ];

        for (const [inGroup, reply, target] of cases) {
            calls.length = 0;
            const result = (await run(fakeTg(message(inGroup, markup)), { reply })) as { action: string };

            expect(result.action).toBe('sent');
            expect(sendTextArgs()).toEqual(['peer', '是', target]);
        }
    });

    test('消息不存在、没有键盘、行列越界、文字不符都拒绝且不发请求', async () => {
        calls.length = 0;
        const button = inlineMarkup({ _: 'keyboardInlineButton', text: 'a', type: { _: 'inlineButtonTypeCallback', data: new Uint8Array([1]) } });

        await expect(run(fakeTg(null))).rejects.toBeInstanceOf(InvalidInput);
        await expect(run(fakeTg(message(true, undefined)))).rejects.toBeInstanceOf(InvalidInput);
        await expect(run(fakeTg(message(true, button)), { row: 1 })).rejects.toBeInstanceOf(InvalidInput);
        await expect(run(fakeTg(message(true, button)), { col: 1 })).rejects.toBeInstanceOf(InvalidInput);
        await expect(run(fakeTg(message(true, button)), { expect_text: 'b' })).rejects.toBeInstanceOf(InvalidInput);
        expect(calls.filter((call) => call.name !== 'getMessages')).toEqual([]);
    });

    test('request_phone 没确认不取手机号也不发消息', async () => {
        calls.length = 0;
        const markup = replyMarkup({ _: 'keyboardButton', text: '手机', type: { _: 'buttonTypeRequestPhone' } });

        await expect(run(fakeTg(message(false, markup)))).rejects.toBeInstanceOf(InvalidInput);
        expect(calls.map((call) => call.name)).toEqual(['getMessages']);
    });

    test('request_phone 确认后账号没有手机号时拒绝', async () => {
        const markup = replyMarkup({ _: 'keyboardButton', text: '手机', type: { _: 'buttonTypeRequestPhone' } });
        const tg = { ...(fakeTg(message(false, markup)) as object), getMe: async () => ({ phoneNumber: null, firstName: 'U', lastName: null }) } as never;

        await expect(run(tg, { options: { ...none, confirmSharePhone: true } })).rejects.toBeInstanceOf(InvalidInput);
    });
});
