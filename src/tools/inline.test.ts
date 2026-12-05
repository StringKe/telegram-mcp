import { describe, expect, test } from 'bun:test';
import { Long, type tl } from '@mtcute/bun';

import { InvalidInput } from '../errors.ts';
import { messageFromUpdates, parseQueryId, replyHeader, toInlineResults } from './inline.ts';

describe('toInlineResults', () => {
    test('query_id 是字符串，结果字段齐全，缺省为 null', () => {
        const answer: tl.messages.TypeBotResults = {
            _: 'messages.botResults',
            queryId: Long.fromString('9007199254740993'),
            cacheTime: 0,
            nextOffset: '20',
            users: [],
            results: [
                { _: 'botInlineResult', id: 'a', type: 'article', title: 'T', url: 'https://x', sendMessage: { _: 'botInlineMessageText', message: 'hello' } },
                { _: 'botInlineMediaResult', id: 'b', type: 'photo', sendMessage: { _: 'botInlineMessageMediaAuto', message: '' } },
            ],
        };

        expect(toInlineResults(answer)).toEqual({
            query_id: '9007199254740993',
            next_offset: '20',
            gallery: false,
            results: [
                { id: 'a', type: 'article', title: 'T', description: null, url: 'https://x', text: 'hello' },
                { id: 'b', type: 'photo', title: null, description: null, url: null, text: null },
            ],
        });
    });
});

describe('messageFromUpdates', () => {
    const raw = (id: number): tl.TypeMessage => ({ _: 'message', id, peerId: { _: 'peerUser', userId: 1 }, date: 1, message: `m${id}` });
    const rid = Long.fromNumber(77);

    test('按 updateMessageID 的 randomId 挑出自己发的那条', () => {
        const updates: tl.TypeUpdates = {
            _: 'updates',
            seq: 0,
            date: 1,
            users: [],
            chats: [],
            updates: [
                { _: 'updateNewMessage', message: raw(5), pts: 1, ptsCount: 1 },
                { _: 'updateMessageID', id: 6, randomId: rid },
                { _: 'updateNewMessage', message: raw(6), pts: 2, ptsCount: 1 },
            ],
        };

        expect(messageFromUpdates(updates, rid)?.id).toBe(6);
    });

    test('没有对应 randomId 的 updateMessageID 时不猜别的消息', () => {
        const base = { _: 'updates' as const, seq: 0, date: 1, users: [], chats: [] };

        expect(messageFromUpdates({ ...base, updates: [{ _: 'updateNewMessage' as const, message: raw(5), pts: 1, ptsCount: 1 }] }, rid)).toBeNull();
        expect(
            messageFromUpdates(
                { ...base, updates: [{ _: 'updateMessageID' as const, id: 6, randomId: Long.fromNumber(1) }, { _: 'updateNewMessage' as const, message: raw(5), pts: 1, ptsCount: 1 }] },
                rid,
            ),
        ).toBeNull();
    });

    test('找不到或不是整包 updates 时 null', () => {
        expect(messageFromUpdates({ _: 'updatesTooLong' }, rid)).toBeNull();
        expect(messageFromUpdates({ _: 'updates', seq: 0, date: 1, users: [], chats: [], updates: [] }, rid)).toBeNull();
    });
});

describe('参数', () => {
    test('query_id 只收数字', () => {
        expect(parseQueryId('123')).toEqual(Long.fromNumber(123));
        expect(parseQueryId('abc')).toBeInstanceOf(InvalidInput);
    });

    test('回复头：话题里带 topMsgId，没有回复时用话题根', () => {
        expect(replyHeader({})).toBeUndefined();
        expect(replyHeader({ replyTo: 5 })).toEqual({ _: 'inputReplyToMessage', replyToMsgId: 5 });
        expect(replyHeader({ threadId: 3 })).toEqual({ _: 'inputReplyToMessage', replyToMsgId: 3, topMsgId: 3 });
        expect(replyHeader({ replyTo: 5, threadId: 3 })).toEqual({ _: 'inputReplyToMessage', replyToMsgId: 5, topMsgId: 3 });
    });
});
