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

    test.each(['有三点：\n* 一\n* 二', '有三点：\n• 一\n• 二', '1) 一\n2) 二', '要点：\n  - 缩进的一点', '原话：\n> 引用一句\n> 引用二'])('常见列表符号与引用放行 %p', (text) => {
        expect(manualBreak(text)).toBeUndefined();
    });

    test.each(['<pre>line1\nline2</pre>', '看代码：\n```\nline1\nline2\n```', '<blockquote>第一句\n第二句</blockquote>', '<code>a\nb</code>'])('代码块与引用里的换行放行 %p', (text) => {
        expect(manualBreak(text)).toBeUndefined();
    });

    test('代码块之外的手动换行照样拦', () => {
        expect(manualBreak('<pre>a\nb</pre>\n第一句\n第二句')).toBe('段内不手动换行，分段用空行，并列几点一点一行');
        expect(manualBreak('```\na\n```\n接着说\n还有')).toBe('段内不手动换行，分段用空行，并列几点一点一行');
    });

    test('行内代码不让它前后的手动换行逃过检查', () => {
        const message = '段内不手动换行，分段用空行，并列几点一点一行';

        expect(manualBreak('请运行 <code>make</code>\n然后重启这个服务')).toBe(message);
        expect(manualBreak('先说一句\n<code>make</code> 之后重启')).toBe(message);
        expect(manualBreak('看 <CODE>make</CODE>\n再看别的')).toBe(message);
    });

    test('带换行的 code 与块级范围前后的换行放行', () => {
        expect(manualBreak('说明：\n<code>a\nb</code>\n结束了')).toBeUndefined();
        expect(manualBreak('先说一句\n<blockquote>引文</blockquote>\n后面一句')).toBeUndefined();
    });
});
