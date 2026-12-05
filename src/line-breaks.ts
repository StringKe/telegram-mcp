const LIST_ITEM = /^[ \t]*(?:[-*] |[•·]\s?|\d+\. |\d+\) |\d+、|>)/;

/** 代码块、引用里的换行本来就是排版：围栏代码块和 pre、code、blockquote 标签的范围。 */
const PROTECTED = [/```[\s\S]*?```/g, /<(pre|code|blockquote)\b[^>]*>[\s\S]*?<\/\1\s*>/gi];

type Span = readonly [start: number, end: number, block: boolean];

/** block 为 true 的范围（围栏、pre、blockquote，以及本身带换行的 code）连前后紧挨着的换行也算排版；行内的 code 只放过自己里面的换行。 */
function protectedSpans(text: string): readonly Span[] {
    return PROTECTED.flatMap((pattern) =>
        [...text.matchAll(pattern)].map((match): Span => {
            const inline = match[1]?.toLowerCase() === 'code' && !match[0].includes('\n');

            return [match.index, match.index + match[0].length, !inline];
        }),
    );
}

/** Telegram 客户端自己折行，段内手动换行读起来是断句：send_message 与 edit_message 的文本带这种换行时拒绝。 */
export const manualBreak = (text: string): string | undefined => {
    const lines = text.split('\n');
    const spans = protectedSpans(text);
    let offset = 0;
    for (let i = 1; i < lines.length; i++) {
        const previous = lines[i - 1] ?? '';
        const current = lines[i] ?? '';
        // 第 i 行前面那个换行符的位置
        const newline = offset + previous.length;
        offset = newline + 1;
        // 范围里面的换行是排版；块级范围前后紧挨着的换行也是
        if (spans.some(([start, end, block]) => (newline >= start && newline < end) || (block && (newline === start - 1 || newline === end)))) continue;
        if (previous.trim() !== '' && current.trim() !== '' && !LIST_ITEM.test(current)) return '段内不手动换行，分段用空行，并列几点一点一行';
    }
    return undefined;
};
