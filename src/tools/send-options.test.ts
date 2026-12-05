import { describe, expect, test } from 'bun:test';

import { pickByEmoji, stickerSetName } from './media.ts';
import { bareEmoji, copyBatches, forwardOptions, forwardScheduleArg, lineBreakProblem, replyProblem, scheduleArg, scheduleAt, uncopyable } from './send-options.ts';

const NOW = Date.parse('2026-12-03T00:00:00Z');

describe('定时发送时刻', () => {
    test('带时区的未来时刻与 online 放行', () => {
        expect(scheduleAt('2026-12-24T09:00:00+08:00', NOW)).toEqual(new Date('2026-12-24T01:00:00Z'));
        expect(scheduleAt('online', NOW)).toBe('online');
    });

    test('不带时区、已过去或超过一年的被拒', () => {
        for (const value of ['2026-12-24T09:00:00', '2026-12-01T00:00:00Z', '2028-01-01T00:00:00Z', 'tomorrow', '2027-02-30T09:00:00Z', '2026-12-32T09:00:00+08:00']) {
            expect(scheduleAt(value, NOW)).toMatchObject({ _tag: 'InvalidInput' });
        }
    });
});

describe('段内换行检查', () => {
    test('默认拦，keep_line_breaks 放行，没有文字时不查', () => {
        expect(lineBreakProblem('🔗 链接\n📢 说明', false)).toMatchObject({ _tag: 'InvalidInput' });
        expect(lineBreakProblem('🔗 链接\n📢 说明', true)).toBeUndefined();
        expect(lineBreakProblem(undefined, false)).toBeUndefined();
    });
});

describe('贴纸包名', () => {
    test('接受短名和 addstickers 链接', () => {
        expect(stickerSetName('HotCherry')).toBe('HotCherry');
        expect(stickerSetName('https://t.me/addstickers/HotCherry')).toBe('HotCherry');
        expect(stickerSetName('t.me/addstickers/HotCherry?x=1')).toBe('HotCherry');
    });
});

describe('emoji 比较', () => {
    test('带不带 U+FE0F 视为同一个', () => {
        expect(bareEmoji('❤️')).toBe(bareEmoji('❤'));
    });
});

describe('按 emoji 选贴纸', () => {
    test('整个 emoji 比较，主 emoji 优先，不选中含有它的组合 emoji', () => {
        const stickers = [{ alt: '❤️‍🔥', emoji: '❤️‍🔥' }, { alt: '😀', emoji: '😀❤️' }, { alt: '❤', emoji: '❤️' }];

        expect(pickByEmoji(stickers, '❤️')).toBe(stickers[2]);
        expect(pickByEmoji(stickers.slice(0, 2), '❤️')).toBe(stickers[1]);
        expect(pickByEmoji(stickers.slice(0, 1), '❤️')).toBeUndefined();
    });
});

describe('回复、引用、评论的搭配', () => {
    test('合法搭配放行', () => {
        expect(replyProblem({})).toBeUndefined();
        expect(replyProblem({ reply_to_id: '5', quote: '原文', quote_offset: 3, topic_id: '9' })).toBeUndefined();
        expect(replyProblem({ comment_to: '7' })).toBeUndefined();
    });

    test.each([{ quote: '原文' }, { reply_to_id: '5', quote_offset: 3 }, { comment_to: '7', reply_to_id: '5' }, { comment_to: '7', topic_id: '9' }, { comment_to: '7', quote: 'x' }])('不合法搭配被拒 %p', (args) => {
        expect(replyProblem(args)).toMatchObject({ _tag: 'InvalidInput' });
    });
});

describe('转发选项', () => {
    test('默认值', () => {
        expect(forwardOptions({ silent: false, hide_author: false, hide_caption: false })).toEqual({ silent: false, noAuthor: false, noCaption: false });
    });

    test('隐藏说明文字一定也隐藏作者', () => {
        expect(forwardOptions({ silent: true, hide_author: false, hide_caption: true })).toEqual({ silent: true, noAuthor: true, noCaption: true });
    });

    test('定时换成 Date，online 与过去的时刻被拒', () => {
        const at = new Date(Date.now() + 24 * 3600 * 1000);

        expect(forwardOptions({ silent: false, schedule: at.toISOString(), hide_author: false, hide_caption: false })).toMatchObject({ schedule: at });
        expect(forwardOptions({ silent: false, schedule: 'online', hide_author: false, hide_caption: false })).toMatchObject({ _tag: 'InvalidInput' });
        expect(forwardOptions({ silent: false, schedule: '2020-01-01T00:00:00Z', hide_author: false, hide_caption: false })).toMatchObject({ _tag: 'InvalidInput' });
    });
});

describe('复制消息的分批', () => {
    const message = (id: number, group: string | null, extra: { type?: string; service?: boolean } = {}) => ({
        id,
        groupedId: group === null ? null : { toString: () => group },
        raw: { _: extra.service === true ? 'messageService' : 'message' },
        media: extra.type === undefined ? null : { type: extra.type },
    });

    test('同一相册里相邻的合成一批，其余各自一批', () => {
        const batches = copyBatches([message(1, null), message(2, 'a'), message(3, 'a'), message(4, 'b'), message(5, null), message(6, 'a')]);

        expect(batches.map((batch) => batch.map((item) => item.id))).toEqual([[1], [2, 3], [4], [5], [6]]);
    });

    test('一个相册超过 10 条时拆开', () => {
        const batches = copyBatches(Array.from({ length: 12 }, (_, index) => message(index + 1, 'a')));

        expect(batches.map((batch) => batch.length)).toEqual([10, 2]);
    });

    test('服务消息与带发票的消息不能复制', () => {
        expect(uncopyable(message(1, null, { service: true }))).toContain('服务消息');
        expect(uncopyable(message(2, null, { type: 'invoice' }))).toContain('发票');
        expect(uncopyable(message(3, null, { type: 'photo' }))).toBeUndefined();
        expect(uncopyable(message(4, null))).toBeUndefined();
    });
});

describe('定时参数的说明', () => {
    test('转发的 schedule 说明不再提供 online', () => {
        expect(scheduleArg.description).toContain('online');
        expect(forwardScheduleArg.description).toContain('不支持 "online"');
        expect(forwardScheduleArg.description).not.toContain('等对方上线');
    });
});
