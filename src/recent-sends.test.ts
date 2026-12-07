import { describe, expect, test } from 'bun:test';

import { RecentSends, sendPlace } from './recent-sends.ts';

const TEXT = '这通其实接通了，是页面显示错了，我在改';

function clock(start = 1_000_000) {
    const state = { at: start };

    return { state, now: () => state.at, advance: (seconds: number) => void (state.at += seconds * 1000) };
}

describe('RecentSends', () => {
    test('59 秒内同一会话再发同样的内容被拦', () => {
        const time = clock();
        const recent = new RecentSends(time.now);

        expect(recent.claim('123', undefined, TEXT).duplicate).toBe(false);
        time.advance(59);
        expect(recent.claim('123', undefined, TEXT).duplicate).toBe(true);
    });

    test('61 秒后放行，放行后重新计时', () => {
        const time = clock();
        const recent = new RecentSends(time.now);

        recent.claim('123', undefined, TEXT);
        time.advance(61);
        expect(recent.claim('123', undefined, TEXT).duplicate).toBe(false);
        time.advance(30);
        expect(recent.claim('123', undefined, TEXT).duplicate).toBe(true);
    });

    test('不同会话、不同话题放行', () => {
        const recent = new RecentSends(clock().now);

        recent.claim('123', undefined, TEXT);
        expect(recent.claim('456', undefined, TEXT).duplicate).toBe(false);
        expect(recent.claim('123', '7', TEXT).duplicate).toBe(false);
        expect(recent.claim('123', '7', TEXT).duplicate).toBe(true);
        expect(recent.claim('123', sendPlace('7', '100', undefined), TEXT).duplicate).toBe(false);
        expect(recent.claim('123', sendPlace('7', '101', undefined), TEXT).duplicate).toBe(false);
        expect(recent.claim('123', sendPlace('7', '101', undefined), TEXT).duplicate).toBe(true);
    });

    test('比较时去掉空白，会话标识不分大小写与首尾空格', () => {
        const recent = new RecentSends(clock().now);

        recent.claim('@Someone', undefined, '这通其实接通了，是页面显示错了，我在改');
        expect(recent.claim(' @someone ', undefined, '这通其实接通了，\n是页面显示错了， 我在改').duplicate).toBe(true);
    });

    test('去空白后不到 15 字的短文本放行', () => {
        const recent = new RecentSends(clock().now);

        recent.claim('123', undefined, '好了，改好了');
        expect(recent.claim('123', undefined, '好了，改好了').duplicate).toBe(false);
        recent.claim('123', undefined, '一二三四五六七八九十一二三四');
        expect(recent.claim('123', undefined, '一二三四五六七八九十一二三四').duplicate).toBe(false);
        recent.claim('123', undefined, '一二三四五六七八九十一二三四五');
        expect(recent.claim('123', undefined, '一二三四五六七八九十一二三四五').duplicate).toBe(true);
    });

    test('发送失败时撤掉占位，可以重发', () => {
        const recent = new RecentSends(clock().now);
        const first = recent.claim('123', undefined, TEXT);

        if (first.duplicate) {
            throw new Error('第一次不该被拦');
        }

        first.release();
        expect(recent.claim('123', undefined, TEXT).duplicate).toBe(false);
    });

    test('过期的记录被清掉', () => {
        const time = clock();
        const recent = new RecentSends(time.now);

        for (let index = 0; index < 50; index += 1) {
            recent.claim('123', undefined, `${TEXT}${index}`);
        }

        time.advance(120);
        recent.claim('123', undefined, TEXT);
        expect(recent.size).toBe(1);
    });
});
