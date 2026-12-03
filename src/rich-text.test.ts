import { describe, expect, test } from 'bun:test';
import { thtml } from '@mtcute/bun';

import type { TextWithEntities, tl } from '@mtcute/bun';

import { htmlProblem, prepareText, replaceInText, toHtml, toText } from './rich-text.ts';

const POST = thtml('<b>OKCall 上线了</b> 🎉\n\n🔗 https://okcall5.com\n📢 <a href="https://okcall5.com/?c=old">点这里注册</a>');

describe('toText', () => {
    test('html 保留缩进与代码块里的空格，不做模板缩进处理', () => {
        expect(toText('标题\n  - a\n  - b', 'html')).toEqual({ text: '标题\n  - a\n  - b', entities: [] });
        expect(toText('<pre>x\n    a</pre>', 'html')).toEqual({ text: 'x\n    a', entities: [{ _: 'messageEntityPre', offset: 0, length: 7, language: '' }] });
    });

    test('html 保留换行，和 Bot API 一致', () => {
        expect(toText('a\n\n<b>b</b>\n🔗 c', 'html')).toEqual({ text: 'a\n\nb\n🔗 c', entities: [{ _: 'messageEntityBold', offset: 3, length: 1 }] });
    });
});

describe('toHtml', () => {
    test('代码块里的 < > & 被转义，能原样解析回去', () => {
        for (const message of [
            { text: 'if a<b && c>d', entities: [{ _: 'messageEntityPre' as const, offset: 0, length: 13, language: 'ts' }] },
            { text: '<div>a</div> &amp; <a href="x">', entities: [{ _: 'messageEntityPre' as const, offset: 0, length: 31, language: '' }] },
        ]) {
            expect(toText(toHtml(message), 'html')).toEqual(message);
        }
    });

    test('地址本来就是 tg://emoji 的链接保持是链接', () => {
        const message = { text: 'real', entities: [{ _: 'messageEntityTextUrl' as const, offset: 0, length: 4, url: 'tg://emoji?id=77' }] };

        expect(toHtml(message)).toBe('<a href="tg://emoji?id=77">real</a>');
    });

    test('格式、换行与链接地址都写回 html，能原样解析回去', () => {
        const source = toHtml(POST);

        expect(source).toBe('<b>OKCall 上线了</b> 🎉\n\n🔗 https://okcall5.com\n📢 <a href="https://okcall5.com/?c=old">点这里注册</a>');
        expect(thtml(source)).toEqual(POST);
    });

    test('会员表情写成 tg-emoji，不被丢掉', () => {
        const text = thtml('<a href="https://x.com">链接</a> <tg-emoji emoji-id="5368324170671202286">👍</tg-emoji> <b><tg-emoji emoji-id="-1">🔥</tg-emoji></b>');

        const source = toHtml(text);

        expect(source).toBe('<a href="https://x.com">链接</a> <tg-emoji emoji-id="5368324170671202286">👍</tg-emoji> <tg-emoji emoji-id="-1"><b>🔥</b></tg-emoji>');
        expect(thtml(source).entities?.map((entity) => entity._).toSorted()).toEqual(text.entities?.map((entity) => entity._).toSorted());
    });
});

describe('replaceInText', () => {
    test('换掉正文和链接地址里的旧链接，其余文字和格式不动', () => {
        const outcome = replaceInText(POST, [{ find: 'https://okcall5.com', replace: 'https://t.me/okcall?start=pd7q438' }]);

        expect(outcome).not.toHaveProperty('_tag');
        expect('text' in outcome && toHtml(outcome.text)).toBe('<b>OKCall 上线了</b> 🎉\n\n🔗 https://t.me/okcall?start=pd7q438\n📢 <a href="https://t.me/okcall?start=pd7q438/?c=old">点这里注册</a>');
        expect('replaced' in outcome && outcome.replaced).toBe(2);
    });

    test('被替换文字后面的实体跟着挪，完整盖住它的实体跟着伸缩', () => {
        const text = thtml('前 <b>粗体 abc 粗体</b> 后 <i>斜体</i>');
        const outcome = replaceInText(text, [{ find: 'abc', replace: 'abcdef' }]);

        expect('text' in outcome && toHtml(outcome.text)).toBe('前 <b>粗体 abcdef 粗体</b> 后 <i>斜体</i>');
    });

    test('替换成空串等于删掉，同一处出现多次都换', () => {
        const outcome = replaceInText(thtml('x <b>x</b> y x'), [{ find: 'x', replace: '' }]);

        expect('text' in outcome && outcome.text).toEqual({ text: '  y ', entities: [] });
    });

    test('新文字里含有 find 时不会无限替换', () => {
        const outcome = replaceInText({ text: 'a a' }, [{ find: 'a', replace: 'aa' }]);

        expect('text' in outcome && outcome.text.text).toBe('aa aa');
    });

    test('实体只盖住 find 的一部分时拒绝', () => {
        expect(replaceInText(thtml('<b>OK</b>Call'), [{ find: 'OKCall', replace: 'X' }])).toMatchObject({ _tag: 'InvalidInput' });
    });

    test('碰到会员表情的替换被拒', () => {
        const message = thtml('<tg-emoji emoji-id="1">😀</tg-emoji>ab');

        expect(replaceInText(message, [{ find: '😀', replace: 'x' }])).toMatchObject({ _tag: 'InvalidInput' });
        expect('text' in replaceInText(message, [{ find: 'ab', replace: 'cd' }])).toBe(true);
    });

    test('find 一处都没有时拒绝', () => {
        expect(replaceInText(POST, [{ find: 'okcall6', replace: 'x' }])).toMatchObject({ _tag: 'InvalidInput', detail: '原消息里没有「okcall6」' });
    });
});

/** 每个字符上叠了哪些格式，用来比较拆分前后的实体是不是同一套格式。 */
function coverage(message: TextWithEntities): string[] {
    const marks = Array.from({ length: message.text.length }, () => new Set<string>());

    for (const entity of message.entities ?? []) {
        const key = entity._ === 'messageEntityTextUrl' ? `url:${entity.url}` : entity._ === 'messageEntityPre' ? `pre:${entity.language}` : entity._ === 'messageEntityCustomEmoji' ? `emoji:${entity.documentId.toString()}` : entity._;

        for (let index = entity.offset; index < entity.offset + entity.length; index++) {
            marks[index]?.add(key);
        }
    }

    return marks.map((mark) => [...mark].toSorted().join(','));
}

describe('toHtml 往返', () => {
    test('自动识别的链接和邮箱不写进 html，外层格式照常保留', () => {
        expect(toHtml({ text: 'https://a.com', entities: [{ _: 'messageEntityUrl', offset: 0, length: 13 }, { _: 'messageEntityBold', offset: 0, length: 13 }] })).toBe('<b>https://a.com</b>');
        expect(toHtml({ text: 'a@b.com', entities: [{ _: 'messageEntityEmail', offset: 0, length: 7 }] })).toBe('a@b.com');
    });

    test('依次交叉的格式拆成嵌套，文字不重复', () => {
        const message = { text: 'b /start😀', entities: [{ _: 'messageEntityBold' as const, offset: 3, length: 4 }, { _: 'messageEntityCode' as const, offset: 5, length: 3 }, { _: 'messageEntityItalic' as const, offset: 7, length: 3 }] };
        const back = toText(toHtml(message), 'html');

        expect(typeof back !== 'string' && back.text).toBe(message.text);
        expect(typeof back !== 'string' && coverage(back)).toEqual(coverage(message));
    });

    test('剧透和可折叠引用写成 Bot API 的标签', () => {
        const message = { text: 'a b', entities: [{ _: 'messageEntitySpoiler' as const, offset: 0, length: 1 }, { _: 'messageEntityBlockquote' as const, offset: 2, length: 1, collapsed: true }] };

        expect(toHtml(message)).toBe('<tg-spoiler>a</tg-spoiler> <blockquote expandable>b</blockquote>');
        expect(toText(toHtml(message), 'html')).toEqual(message);
    });

    test('代码块的语言名被转义', () => {
        const message = { text: 'x', entities: [{ _: 'messageEntityPre' as const, offset: 0, length: 1, language: 'a"b<c' }] };

        expect(toHtml(message)).toBe('<pre language="a&quot;b&lt;c">x</pre>');
    });

    test('随机格式组合往返后文字和格式不变', () => {
        const TYPES = ['messageEntityBold', 'messageEntityItalic', 'messageEntityUnderline', 'messageEntityStrike', 'messageEntitySpoiler', 'messageEntityCode'] as const;
        const ALPHABET = ['a', 'b', ' ', '\n', '<', '&', '😀', '中', '"', '~', '\u00A0'];
        let seed = 7;
        const random = (n: number): number => {
            seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;

            return seed % n;
        };

        for (let round = 0; round < 2000; round++) {
            const text = Array.from({ length: 1 + random(12) }, () => ALPHABET[random(ALPHABET.length)] ?? 'a').join('');
            const entities: tl.TypeMessageEntity[] = Array.from({ length: random(4) }, () => {
                const offset = random(text.length);
                const length = 1 + random(text.length - offset);
                const pick = random(TYPES.length + 2);

                if (pick === TYPES.length) {
                    return { _: 'messageEntityTextUrl', offset, length, url: 'https://x.com/?a=1&b="2"' };
                }

                if (pick === TYPES.length + 1) {
                    return { _: 'messageEntityPre', offset, length, language: random(2) === 0 ? '' : 'ts' };
                }

                return { _: TYPES[pick] ?? 'messageEntityBold', offset, length };
            });
            // pre 和 code 里不能再套别的格式，Telegram 也不会给出这种组合。
            const usable = entities.some((entity) => entity._ === 'messageEntityPre' || entity._ === 'messageEntityCode') ? entities.filter((entity) => entity._ === 'messageEntityPre' || entity._ === 'messageEntityCode').slice(0, 1) : entities;
            const message = { text, entities: usable };
            const source = toHtml(message);
            const back = toText(source, 'html');

            expect(htmlProblem(source)).toBeUndefined();
            expect(typeof back === 'string' ? back : back.text).toBe(text);
            expect(typeof back === 'string' ? [] : coverage(back)).toEqual(coverage(message));
        }
    });
});

describe('html 解析的边界', () => {
    test('空串、开头换行和源文里的不间断空格原样保留', () => {
        expect(toText('', 'html')).toEqual({ text: '', entities: [] });
        expect(toText('\nhi', 'html')).toEqual({ text: '\nhi', entities: [] });
        expect(toText('a\u00A0b', 'html')).toEqual({ text: 'a\u00A0b', entities: [] });
        expect(toText('<b>x</b>', 'html')).toEqual({ text: 'x', entities: [{ _: 'messageEntityBold', offset: 0, length: 1 }] });
    });

    test.each([
        ['<div>x</div>', '不支持 <div> 标签'],
        ['<b>x', '<b> 没有闭合'],
        ['<b><i>x</b></i>', '</b> 没有对应的开标签'],
        ['<a>x</a>', '<a> 要带 href'],
        ['<tg-emoji>👍</tg-emoji>', '<tg-emoji> 要带数字 emoji-id'],
        ['<span>x</span>', '<span> 只支持'],
        ['价格 x<y 时买入', '第 5 个字符的 < 不是完整的标签'],
        ['if a<b && c>d then', '第 5 个字符的 < 不是完整的标签'],
        ['<tg-time unix="abc">x</tg-time>', '<tg-time> 要带数字 unix 时刻'],
        ['<a title="see href=x">l</a>', '<a> 要带 href'],
        ['<tg-emoji id="abc" emoji-id="1">👍</tg-emoji>', '<tg-emoji> 要带数字 emoji-id'],
    ])('写错的 html 被拒：%s', (source, message) => {
        expect(htmlProblem(source)).toStartWith(message);
    });

    test('大写标签和属性名、单引号、自闭合 br 放行', () => {
        for (const source of ['<B>x</B>', '<a HREF="http://x">l</a>', "<a href='x'>l</a>", 'a<br/>b<br />c', '<tg-time unix="1">t</tg-time>', '<pre><code class="language-ts">x</code></pre>']) {
            expect(htmlProblem(source)).toBeUndefined();
        }
    });

    test('支持的标签、br 和转义写法放行', () => {
        expect(htmlProblem('<b>a</b><br><a href="https://x.com">l</a> &lt;div&gt; <tg-emoji emoji-id="1">👍</tg-emoji> <span class="tg-spoiler">s</span> <blockquote expandable>q</blockquote>')).toBeUndefined();
    });

    test('长度按去掉格式标记后的字数算', () => {
        expect(prepareText(`<b>${'a'.repeat(4096)}</b>`, 'html')).not.toHaveProperty('_tag');
        expect(prepareText('a'.repeat(4097), 'plain')).toMatchObject({ _tag: 'InvalidInput' });
        expect(prepareText('😀'.repeat(4096), 'plain')).toBe('😀'.repeat(4096));
        expect(prepareText('<b></b>', 'html')).toMatchObject({ _tag: 'InvalidInput', detail: '去掉格式标记后没有文字' });
    });
});

describe('占位字符不和原文冲突', () => {
    test('链接地址和语言名里的不间断空格保留，原文里的私用区字符不变', () => {
        const parsed = toText('<a href="http://x/a\u00A0b">l</a><pre language="a\u00A0b">c</pre>\uE000', 'html');

        expect(parsed).toEqual({
            text: 'lc\uE000',
            entities: [
                { _: 'messageEntityTextUrl', offset: 0, length: 1, url: 'http://x/a\u00A0b' },
                { _: 'messageEntityPre', offset: 1, length: 1, language: 'a\u00A0b' },
            ],
        });
    });

    test('正文里字面的占位写法不被改动', () => {
        expect(toHtml({ text: 'x language="x-telegram-mcp-lang-0" y', entities: [] })).toBe('x language="x-telegram-mcp-lang-0" y');
        expect(toHtml({ text: 'ab', entities: [{ _: 'messageEntityTextUrl', offset: 0, length: 2, url: 'x-telegram-mcp-emoji-0:5' }] })).toBe('<a href="x-telegram-mcp-emoji-0:5">ab</a>');
    });

    test('和 pre 同范围的格式不论顺序都保留', () => {
        for (const entities of [
            [{ _: 'messageEntityPre' as const, offset: 0, length: 3, language: '' }, { _: 'messageEntityBold' as const, offset: 0, length: 3 }],
            [{ _: 'messageEntityBold' as const, offset: 0, length: 3 }, { _: 'messageEntityPre' as const, offset: 0, length: 3, language: '' }],
        ]) {
            expect(toHtml({ text: 'abc', entities })).toBe('<b><pre>abc</pre></b>');
        }
    });
});

describe('replaceInText 与自动识别的实体', () => {
    test('被替换的链接文字上的 Url 实体去掉，交给 Telegram 重新识别', () => {
        const outcome = replaceInText({ text: '🔗 https://okcall5.com', entities: [{ _: 'messageEntityUrl', offset: 3, length: 19 }] }, [{ find: 'https://okcall5.com', replace: '点这里' }]);

        expect('text' in outcome && outcome.text).toEqual({ text: '🔗 点这里', entities: [] });
    });
});
