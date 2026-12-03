import { describe, expect, test } from 'bun:test';

import { pickByEmoji, stickerSetName } from './media.ts';
import { bareEmoji, lineBreakProblem, scheduleAt } from './send-options.ts';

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
