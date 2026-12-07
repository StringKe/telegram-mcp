import { describe, expect, test } from 'bun:test';

import { buildInstructions, localTimeZone } from './instructions.ts';

describe('localTimeZone', () => {
    test('带上 IANA 名字与当前 UTC 偏移', () => {
        expect(localTimeZone(new Date('2026-12-07T08:00:00Z'), 'Asia/Dubai')).toEqual({ zone: 'Asia/Dubai', offset: 'UTC+04:00' });
        expect(localTimeZone(new Date('2026-12-07T08:00:00Z'), 'UTC')).toEqual({ zone: 'UTC', offset: 'UTC+00:00' });
        expect(localTimeZone(new Date('2026-12-07T08:00:00Z'), 'Asia/Kolkata').offset).toBe('UTC+05:30');
    });

    test('夏令时跟着日期变', () => {
        expect(localTimeZone(new Date('2026-01-15T12:00:00Z'), 'America/New_York').offset).toBe('UTC-05:00');
        expect(localTimeZone(new Date('2026-07-15T12:00:00Z'), 'America/New_York').offset).toBe('UTC-04:00');
    });

    test('不传时区时用本机的', () => {
        expect(localTimeZone().zone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
        expect(localTimeZone().offset).toMatch(/^UTC[+-]\d{2}:\d{2}$/);
    });
});

describe('buildInstructions', () => {
    const file = '/Users/someone/.config/telegram-mcp/voice.md';

    test('含 voice.md 路径、本机时区与偏移，以及 date 是 UTC 的说明', () => {
        const text = buildInstructions(file, new Date('2026-12-07T08:00:00Z'), 'Asia/Dubai');

        expect(text).toContain(file);
        expect(text).toContain('Asia/Dubai（UTC+04:00）');
        expect(text).toContain('date 都是 UTC');
    });

    test('写明最硬的几条与 style_warnings、60 秒重复拦截', () => {
        const text = buildInstructions(file);

        for (const keyword of ['每个会话第一次发送前', '不写主语', '「我们这边」', '「我这边」', '「我方」', '「你好」', '一条一件事', '连发', 'UTC、括号、冒号小标题', 'style_warnings', '60 秒']) {
            expect(text).toContain(keyword);
        }
    });

    test('每次调用现取时区，换时区后内容跟着变', () => {
        const at = new Date('2026-12-07T08:00:00Z');

        expect(buildInstructions(file, at, 'Asia/Dubai')).not.toBe(buildInstructions(file, at, 'Asia/Shanghai'));
        expect(buildInstructions(file, at, 'Asia/Shanghai')).toContain('UTC+08:00');
    });
});
