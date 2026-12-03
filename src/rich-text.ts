import { md, thtml, type InputText, type TextWithEntities, type tl } from '@mtcute/bun';

import { InvalidInput } from './errors.ts';

export type ParseMode = 'plain' | 'markdown' | 'html';

/** 一条消息正文按渲染后的字数算，最多 4096。 */
export const TEXT_LIMIT = 4096;

/** 源文本身的上限：带标签的 html 比渲染后的文字长，留足余量。 */
export const SOURCE_LIMIT = 32_768;

/** html 按 Bot API 的写法解析：换行与缩进原样保留，不像网页那样把换行折成空格。 */
export function toText(text: string, mode: ParseMode): InputText {
    switch (mode) {
        case 'plain':
            return text;
        case 'markdown':
            return md(text);
        case 'html':
            return parseHtml(text);
    }
}

/** 解析并检查文本：html 标签要认得且成对，渲染后的字数不超过 limit。连 Telegram 之前调用。 */
export function prepareText(source: string, mode: ParseMode, limit = TEXT_LIMIT): InputText | InvalidInput {
    if (mode === 'html') {
        const problem = htmlProblem(source);

        if (problem !== undefined) {
            return new InvalidInput({ detail: problem });
        }
    }

    const parsed = toText(source, mode);
    const length = [...(typeof parsed === 'string' ? parsed : parsed.text)].length;

    if (length === 0) {
        return new InvalidInput({ detail: '去掉格式标记后没有文字' });
    }

    return length > limit ? new InvalidInput({ detail: `去掉格式标记后有 ${length} 字，超过 ${limit} 字的上限` }) : parsed;
}

/** 源文里本来就有的不间断空格先换成占位，免得被 thtml 换成普通空格。 */
const NBSP = '\u00A0';

/** 在私用区里挑一个源文没用到的字符当占位。 */
function freeChar(source: string): string {
    for (let code = 0xe000; code <= 0xf8ff; code++) {
        const candidate = String.fromCharCode(code);

        if (!source.includes(candidate)) {
            return candidate;
        }
    }

    return '\uE000';
}

/**
 * thtml 是给模板字符串用的，会去掉各行的公共缩进、开头一个换行和末尾的换行。
 * 前后各垫一个顶格的 ~，让这些处理落空，解析完再切掉。
 */
function parseHtml(source: string): TextWithEntities {
    if (source === '') {
        return { text: '', entities: [] };
    }

    const hold = freeChar(source);
    const restore = (value: string): string => value.replaceAll(hold, NBSP);
    const parsed = thtml(`~${source.replaceAll(NBSP, hold)}\n~`);
    const body = parsed.text.slice(1);
    const text = restore(body.endsWith('\n~') ? body.slice(0, -2) : body);
    const entities = (parsed.entities ?? [])
        .map((entity) => ({ ...entity, offset: entity.offset - 1 }))
        .map((entity) => (entity._ === 'messageEntityTextUrl' ? { ...entity, url: restore(entity.url) } : entity._ === 'messageEntityPre' ? { ...entity, language: restore(entity.language) } : entity))
        .map((entity) => ({ ...entity, length: Math.min(entity.length, text.length - entity.offset) }))
        .filter((entity) => entity.offset >= 0 && entity.length > 0);

    return { text, entities };
}

const PAIRED = new Set(['b', 'strong', 'i', 'em', 'u', 'ins', 's', 'strike', 'del', 'span', 'tg-spoiler', 'spoiler', 'code', 'pre', 'blockquote', 'a', 'tg-emoji', 'emoji', 'tg-time']);
const TAG = /<(\/?)([a-zA-Z][\w-]*)((?:\s+[\w:.-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*(\/?)>/g;
const ATTRIBUTE = /([\w:.-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

/** 按 HTML 的规矩读属性：名字不分大小写，同名的取第一个。 */
function attributesOf(source: string): Map<string, string> {
    const map = new Map<string, string>();

    for (const [, name = '', ...values] of source.matchAll(ATTRIBUTE)) {
        const key = name.toLowerCase();

        if (!map.has(key)) {
            map.set(key, values.find((value) => value !== undefined) ?? '');
        }
    }

    return map;
}

/** thtml 遇到认不得或写错的标签时悄悄丢掉，发出去的格式就和预想的不一样；这里先找出来报错。 */
export function htmlProblem(source: string): string | undefined {
    const open: string[] = [];
    const tags = [...source.matchAll(TAG)];
    const starts = new Set(tags.map((tag) => tag.index));
    // 没写完的 <标签 会让 thtml 把后面的文字整段吞掉。
    const stray = [...source.matchAll(/<[/a-zA-Z]/g)].find((match) => !starts.has(match.index));

    if (stray !== undefined) {
        return `第 ${stray.index + 1} 个字符的 < 不是完整的标签；要显示字面的 < 写成 &lt;`;
    }

    for (const match of tags) {
        const [, closing, rawName = '', rawAttributes = '', selfClosing] = match;
        const name = rawName.toLowerCase();
        const attributes = attributesOf(rawAttributes);

        if (name === 'br') {
            continue;
        }

        if (!PAIRED.has(name)) {
            return `不支持 <${name}> 标签，支持的有 b i u s tg-spoiler code pre blockquote a tg-emoji tg-time br；要显示字面的 < 写成 &lt;`;
        }

        if (closing === '/') {
            if (open.pop() !== name) {
                return `</${name}> 没有对应的开标签，或者标签交叉嵌套了`;
            }

            continue;
        }

        if (selfClosing === '/') {
            return `<${name}/> 不能自闭合，要写成成对的标签`;
        }

        if (name === 'a' && (attributes.get('href') ?? '') === '') {
            return '<a> 要带 href';
        }

        // thtml 先认 id 再认 emoji-id。
        if ((name === 'tg-emoji' || name === 'emoji') && !/^-?\d+$/.test(attributes.get('id') || attributes.get('emoji-id') || '')) {
            return '<tg-emoji> 要带数字 emoji-id';
        }

        if (name === 'tg-time' && !/^\d+$/.test(attributes.get('unix') ?? '')) {
            return '<tg-time> 要带数字 unix 时刻';
        }

        if (name === 'span' && attributes.get('class') !== 'tg-spoiler') {
            return '<span> 只支持 class="tg-spoiler"';
        }

        open.push(name);
    }

    return open.length === 0 ? undefined : `<${open.at(-1) ?? ''}> 没有闭合`;
}

/** 代码块的语言名先换成占位，好让 unparse 一律走 syntaxHighlighter 转义，语言名本身也在最后转义写回。占位里的 < 在正文和链接地址里都会被转义，不会撞上。 */
const LANGUAGE_LINK = / language="<lang:(\d+)>"/g;

/** 借来带出会员表情的链接地址：挑一个原消息里哪都没出现的前缀。 */
function emojiScheme(message: TextWithEntities): string {
    const urls = (message.entities ?? []).flatMap((entity) => (entity._ === 'messageEntityTextUrl' ? [entity.url] : []));

    for (let index = 0; ; index++) {
        const scheme = `x-telegram-mcp-emoji-${index}:`;

        if (!message.text.includes(scheme) && !urls.some((url) => url.includes(scheme))) {
            return scheme;
        }
    }
}

/** 服务端按文字自动识别的实体，写回 html 时不用带，带了反而会被 unparse 写坏。 */
const DETECTED: ReadonlySet<string> = new Set([
    'messageEntityUrl',
    'messageEntityEmail',
    'messageEntityMention',
    'messageEntityHashtag',
    'messageEntityCashtag',
    'messageEntityBotCommand',
    'messageEntityPhone',
    'messageEntityBankCard',
]);

/**
 * 消息转成 Bot API 写法的 html，可以原样传回 parse_mode: html。
 * mtcute 的 unparse 会丢掉会员表情、不转义代码块、遇到交叉的实体会重复文字，这里逐项绕开。
 */
export function toHtml(message: TextWithEntities): string {
    const languages: string[] = [];
    const scheme = emojiScheme(message);
    const entities = nest((message.entities ?? []).filter((entity) => !DETECTED.has(entity._))).map((entity): tl.TypeMessageEntity => {
        if (entity._ === 'messageEntityCustomEmoji') {
            return { _: 'messageEntityTextUrl', offset: entity.offset, length: entity.length, url: `${scheme}${entity.documentId.toString()}` };
        }

        if (entity._ === 'messageEntityPre') {
            languages.push(entity.language);

            return { ...entity, language: `<lang:${languages.length - 1}>` };
        }

        return entity;
    });
    const source = thtml
        .unparse({ text: message.text, entities }, { syntaxHighlighter: (code) => thtml.escape(code) })
        .replace(LANGUAGE_LINK, (_, index: string) => {
            const language = languages[Number(index)] ?? '';

            return language === '' ? '' : ` language="${thtml.escape(language, true)}"`;
        })
        .replace(new RegExp(`<a href="${scheme}(-?\\d+)">`, 'g'), '<tg-emoji emoji-id="$1">')
        .replaceAll('<spoiler>', '<tg-spoiler>')
        .replaceAll('</spoiler>', '</tg-spoiler>')
        .replaceAll('<blockquote collapsible>', '<blockquote expandable>');

    return restoreEmojiClosers(source);
}

/** 把交叉的实体拆成严格嵌套：越过外层结尾的部分切出来，放回队列另算。结果按 offset 升序、同起点长的在前。 */
export function nest(entities: readonly tl.TypeMessageEntity[]): tl.TypeMessageEntity[] {
    // 同一段文字上 pre 和 code 放最里层：unparse 不展开它们里面的实体，放外层会丢掉别的格式。
    const inner = (entity: tl.TypeMessageEntity): number => (entity._ === 'messageEntityPre' || entity._ === 'messageEntityCode' ? 1 : 0);
    const order = (a: tl.TypeMessageEntity, b: tl.TypeMessageEntity): number => a.offset - b.offset || b.length - a.length || inner(a) - inner(b);
    const queue = entities.filter((entity) => entity.length > 0).toSorted(order);
    const result: tl.TypeMessageEntity[] = [];
    const ends: number[] = [];

    while (queue.length > 0) {
        const entity = queue.shift();

        if (entity === undefined) {
            break;
        }

        while (ends.length > 0 && (ends.at(-1) ?? 0) <= entity.offset) {
            ends.pop();
        }

        const limit = ends.at(-1);
        const end = entity.offset + entity.length;

        if (limit !== undefined && end > limit) {
            const rest = { ...entity, offset: limit, length: end - limit };
            const at = queue.findIndex((other) => order(rest, other) < 0);

            queue.splice(at === -1 ? queue.length : at, 0, rest);
            result.push({ ...entity, length: limit - entity.offset });
            ends.push(limit);
        } else {
            result.push(entity);
            ends.push(end);
        }
    }

    return result;
}

/** 把被借用的 </a> 换回 </tg-emoji>：按嵌套顺序配对，只动 tg-emoji 打开的那几个。 */
function restoreEmojiClosers(source: string): string {
    const stack: boolean[] = [];

    return source.replace(/<tg-emoji emoji-id="-?\d+">|<a\b[^>]*>|<\/a>/g, (tag) => {
        if (tag !== '</a>') {
            stack.push(tag.startsWith('<tg-emoji'));

            return tag;
        }

        return stack.pop() === true ? '</tg-emoji>' : tag;
    });
}

export type Replacement = Readonly<{ find: string; replace: string }>;

export type ReplaceOutcome = Readonly<{ text: TextWithEntities; replaced: number }>;

/**
 * 在原消息文本和链接地址里逐处替换，其余文字和格式不动。
 * 正文里的替换跟着挪动后面的实体；格式实体只盖住被替换文字的一部分时没法判断新格式该落在哪，直接拒绝。
 * 链接、@ 提及这类按文字自动识别的实体碰到替换时去掉，由 Telegram 按新文字重新识别。
 * find 一处都没找到时也拒绝，免得以为改了。
 */
export function replaceInText(original: TextWithEntities, replacements: readonly Replacement[]): ReplaceOutcome | InvalidInput {
    let text = original.text;
    let entities = (original.entities ?? []).map((entity) => ({ ...entity }));
    let replaced = 0;

    for (const { find, replace } of replacements) {
        let found = 0;

        for (const entity of entities) {
            if (entity._ === 'messageEntityTextUrl' && entity.url.includes(find)) {
                entity.url = entity.url.split(find).join(replace);
                found++;
            }
        }

        for (let at = text.indexOf(find); at !== -1; at = text.indexOf(find, at + replace.length)) {
            const end = at + find.length;
            const delta = replace.length - find.length;
            const next: typeof entities = [];

            for (const entity of entities) {
                const entityEnd = entity.offset + entity.length;

                if (entityEnd <= at) {
                    next.push(entity);
                } else if (entity.offset >= end) {
                    next.push({ ...entity, offset: entity.offset + delta });
                } else if (DETECTED.has(entity._)) {
                    continue;
                } else if (entity._ === 'messageEntityCustomEmoji') {
                    return new InvalidInput({ detail: `「${find}」碰到了会员表情，会员表情不能替换，find 避开它` });
                } else if (entity.offset <= at && entityEnd >= end) {
                    next.push({ ...entity, length: entity.length + delta });
                } else {
                    return new InvalidInput({ detail: `「${find}」只有一部分带格式（${entity._.replace('messageEntity', '')}），没法确定替换后的格式，把 find 扩大到整段带格式的文字` });
                }
            }

            text = text.slice(0, at) + replace + text.slice(end);
            entities = next.filter((entity) => entity.length > 0);
            found++;
        }

        if (found === 0) {
            return new InvalidInput({ detail: `原消息里没有「${find}」` });
        }

        replaced += found;
    }

    if ([...text].length > TEXT_LIMIT) {
        return new InvalidInput({ detail: `替换后有 ${[...text].length} 字，超过 ${TEXT_LIMIT} 字的上限` });
    }

    return { text: { text, entities }, replaced };
}
