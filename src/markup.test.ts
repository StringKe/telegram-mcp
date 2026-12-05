import { describe, expect, test } from 'bun:test';
import { Message, PeersIndex, type tl } from '@mtcute/bun';

import { buttonCount, findButton, toMarkup, utf8Text } from './markup.ts';

const message = (replyMarkup: tl.TypeReplyMarkup | undefined): Message =>
    new Message({ _: 'message', id: 7, peerId: { _: 'peerUser', userId: 1 }, date: 1_700_000_000, message: 'hi', ...(replyMarkup === undefined ? {} : { replyMarkup }) }, new PeersIndex());

const inline = (...rows: tl.TypeKeyboardInlineButton[][]): tl.TypeReplyMarkup => ({ _: 'replyInlineMarkup', rows: rows.map((buttons) => ({ _: 'keyboardInlineButtonRow', buttons })) });

const ib = (text: string, type: tl.TypeInlineButtonType, style?: tl.TypeKeyboardButtonStyle): tl.TypeKeyboardInlineButton => ({ _: 'keyboardInlineButton', text, type, ...(style === undefined ? {} : { style }) });

describe('toMarkup', () => {
    test('没有键盘是 undefined', () => {
        expect(toMarkup(message(undefined))).toBeUndefined();
    });

    test('内联按钮按种类映射，row 与 col 是下标', () => {
        const view = toMarkup(
            message(
                inline(
                    [ib('确认', { _: 'inlineButtonTypeCallback', data: new TextEncoder().encode('ok:1') }, { _: 'keyboardButtonStyle', bgDanger: true }), ib('官网', { _: 'inlineButtonTypeUrl', url: 'https://a.b' })],
                    [ib('复制', { _: 'inlineButtonTypeCopy', copyText: 'abc' })],
                ),
            ),
        );

        expect(view).toEqual({
            type: 'inline',
            rows: [
                [
                    { row: 0, col: 0, text: '确认', kind: 'callback', style: 'danger', data_base64: Buffer.from('ok:1').toString('base64'), data_text: 'ok:1' },
                    { row: 0, col: 1, text: '官网', kind: 'url', url: 'https://a.b' },
                ],
                [{ row: 1, col: 0, text: '复制', kind: 'copy', copy_text: 'abc' }],
            ],
        });
        expect(buttonCount(view)).toBe(3);
    });

    test('非 UTF-8 的回调数据没有 data_text，只有 base64', () => {
        const view = toMarkup(message(inline([ib('x', { _: 'inlineButtonTypeCallback', data: new Uint8Array([0xff, 0xfe, 0x00]) })])));

        expect(view).toMatchObject({ rows: [[{ data_base64: '//4A' }]] });
        expect(JSON.stringify(view)).not.toContain('data_text');
        expect(utf8Text(new Uint8Array([0xff]))).toBeUndefined();
    });

    test('输出能 JSON 往返，不含 Uint8Array 的对象形态', () => {
        const view = toMarkup(message(inline([ib('x', { _: 'inlineButtonTypeCallback', data: new Uint8Array([1, 2, 3]), requiresPassword: true })])));

        expect(JSON.parse(JSON.stringify(view))).toEqual(view);
        expect(JSON.stringify(view)).not.toContain('"0":');
        expect(view).toMatchObject({ rows: [[{ requires_password: true }]] });
    });

    test('其余内联种类', () => {
        const kinds = [
            ib('g', { _: 'inlineButtonTypeGame' }),
            ib('b', { _: 'inlineButtonTypeBuy' }),
            ib('d', { _: 'inlineButtonTypeDisabled' }),
            ib('w', { _: 'inlineButtonTypeWebView', url: 'https://w' }),
            ib('u', { _: 'inlineButtonTypeUserProfile', userId: 42 }),
            ib('a', { _: 'inlineButtonTypeUrlAuth', url: 'https://x', buttonId: 3, fwdText: 'f' }),
            ib('s', { _: 'inlineButtonTypeSwitchInline', samePeer: true, query: 'q', peerTypes: [{ _: 'inlineQueryPeerTypePM' }] }),
        ];
        const view = toMarkup(message(inline(kinds)));

        expect(view).toMatchObject({
            rows: [
                [
                    { kind: 'game' },
                    { kind: 'pay' },
                    { kind: 'disabled' },
                    { kind: 'web_app', url: 'https://w' },
                    { kind: 'user_profile', user_id: '42' },
                    { kind: 'url_auth', url: 'https://x', button_id: 3, fwd_text: 'f' },
                    { kind: 'switch_inline', query: 'q', same_chat: true, peer_types: ['inlineQueryPeerTypePM'] },
                ],
            ],
        });
    });

    test('未知种类落到 unknown 并保留 raw_type', () => {
        const odd = ib('?', { _: 'inlineButtonTypeFuture' } as unknown as tl.TypeInlineButtonType);

        expect(toMarkup(message(inline([odd])))).toMatchObject({ rows: [[{ text: '?', kind: 'unknown', raw_type: 'inlineButtonTypeFuture' }]] });
    });

    test('回复键盘带标志位与各种按钮', () => {
        const view = toMarkup(
            message({
                _: 'replyKeyboardMarkup',
                resize: true,
                singleUse: true,
                placeholder: '选一个',
                rows: [
                    {
                        _: 'keyboardButtonRow',
                        buttons: [
                            { _: 'keyboardButton', text: '是', type: { _: 'buttonTypeDefault' } },
                            { _: 'keyboardButton', text: '手机', type: { _: 'buttonTypeRequestPhone' } },
                            { _: 'keyboardButton', text: '位置', type: { _: 'buttonTypeRequestGeoLocation' } },
                            { _: 'keyboardButton', text: '投票', type: { _: 'buttonTypeRequestPoll', quiz: true } },
                            { _: 'keyboardButton', text: '选人', type: { _: 'buttonTypeRequestPeer', buttonId: 5, maxQuantity: 2, peerType: { _: 'requestPeerTypeUser' } } },
                            { _: 'keyboardButton', text: '应用', type: { _: 'buttonTypeSimpleWebView', url: 'https://app' } },
                        ],
                    },
                ],
            }),
        );

        expect(view).toEqual({
            type: 'reply',
            resize: true,
            single_use: true,
            placeholder: '选一个',
            rows: [
                [
                    { row: 0, col: 0, text: '是', kind: 'text' },
                    { row: 0, col: 1, text: '手机', kind: 'request_phone' },
                    { row: 0, col: 2, text: '位置', kind: 'request_geo' },
                    { row: 0, col: 3, text: '投票', kind: 'request_poll', quiz: true },
                    { row: 0, col: 4, text: '选人', kind: 'request_peer', button_id: 5, max_quantity: 2, peer_type: 'requestPeerTypeUser' },
                    { row: 0, col: 5, text: '应用', kind: 'web_app', url: 'https://app' },
                ],
            ],
        });
    });

    test('收起与强制回复', () => {
        expect(toMarkup(message({ _: 'replyKeyboardHide' }))).toEqual({ type: 'reply_hide' });
        expect(toMarkup(message({ _: 'replyKeyboardForceReply', singleUse: true, placeholder: 'p' }))).toEqual({ type: 'force_reply', single_use: true, placeholder: 'p' });
    });
});

describe('findButton', () => {
    const live = message(inline([ib('A', { _: 'inlineButtonTypeUrl', url: 'u' }), ib('B', { _: 'inlineButtonTypeGame' })], [ib('C', { _: 'inlineButtonTypeDisabled' })]));

    test('按 row 与 col 找，行列不能对调', () => {
        expect(findButton(live, 0, 1)).toMatchObject({ ok: true, view: { text: 'B', row: 0, col: 1 } });
        expect(findButton(live, 1, 0)).toMatchObject({ ok: true, view: { text: 'C' } });
        expect(findButton(live, 1, 1)).toMatchObject({ ok: false, reason: 'out_of_range' });
    });

    test('没有键盘与收起键盘', () => {
        expect(findButton(message(undefined), 0, 0)).toEqual({ ok: false, reason: 'no_markup' });
        expect(findButton(message({ _: 'replyKeyboardHide' }), 0, 0)).toMatchObject({ ok: false, reason: 'not_keyboard' });
    });
});
