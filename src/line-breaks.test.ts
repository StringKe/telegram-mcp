import { describe, expect, test } from 'bun:test';

import { manualBreak } from './line-breaks.ts';

describe('manualBreak', () => {
    test.each(['一段话里不换行', '第一段。\n\n第二段。', '第一段。\n \n第二段。'])('放行 %p', (text) => {
        expect(manualBreak(text)).toBeUndefined();
    });

    test.each(['第一句\n第二句', '- 第一点\n接着说一句', '第一段。\n\n第二段\n还是第二段'])('拦 %p', (text) => {
        expect(manualBreak(text)).toBe('段内不手动换行，分段用空行，并列几点一点一行');
    });

    test.each(['有三点：\n- 一\n- 二\n- 三', '1. 一\n2. 二', '1、一\n2、二\n\n结尾一段'])('并列点放行 %p', (text) => {
        expect(manualBreak(text)).toBeUndefined();
    });
});
