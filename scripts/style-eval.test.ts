import { describe, expect, test } from 'bun:test';

import { blindSet, burstRate, renderTable, statsOf, type Sample } from './style-eval.ts';

const at = (seconds: number): string => new Date(Date.UTC(2026, 11, 7, 8, 0, seconds)).toISOString();

describe('statsOf', () => {
    test('按条统计各项占比与中位字数', () => {
        const samples: Sample[] = [{ text: '好了' }, { text: '你好，麻烦看下，谢谢。我们这边已修复' }, { text: '第一行\n第二行' }, { text: '我看看' }];
        const stats = statsOf(samples);

        expect(stats.count).toBe(4);
        expect(stats.median).toBe(4.5);
        expect(stats.polite).toBe(0.25);
        expect(stats.thanks).toBe(0.25);
        expect(stats.hello).toBe(0.25);
        expect(stats.we).toBe(0.25);
        expect(stats.me).toBe(0.5);
        expect(stats.newline).toBe(0.25);
        expect(stats.burst).toBeNull();
        expect(stats.hits).toBeGreaterThan(0);
    });
});

describe('burstRate', () => {
    test('同会话上一条 60 秒内算连发，不同会话不算', () => {
        const samples: Sample[] = [
            { text: 'a', chat: '1', ts: at(0) },
            { text: 'b', chat: '1', ts: at(30) },
            { text: 'c', chat: '1', ts: at(200) },
            { text: 'd', chat: '2', ts: at(210) },
        ];

        expect(burstRate(samples)).toBe(0.25);
    });

    test('兼容 date 字段', () => {
        expect(burstRate([{ text: 'a', chat: '1', date: at(0) }, { text: 'b', chat: '1', date: at(10) }])).toBe(0.5);
    });
});

describe('blindSet', () => {
    test('各取 30 条打乱，答案与表一一对应，同一种子结果一致', () => {
        const mcp = Array.from({ length: 50 }, (_, index) => ({ text: `mcp 消息 ${index}` }));
        const manual = Array.from({ length: 50 }, (_, index) => ({ text: `本人 消息 ${index}` }));
        const first = blindSet(mcp, manual, 30, 7);

        expect(first.table.split('\n')).toHaveLength(60);
        expect(first.key.split('\n').filter((line) => line.endsWith('MCP'))).toHaveLength(30);
        expect(first.table).not.toContain('MCP');
        expect(blindSet(mcp, manual, 30, 7)).toEqual(first);
    });
});

describe('renderTable', () => {
    test('每项指标一行，没有时间字段时写明', () => {
        const table = renderTable([['A', statsOf([{ text: '好了' }])]]);

        expect(table).toContain('中位字数');
        expect(table).toContain('无时间字段');
    });
});
