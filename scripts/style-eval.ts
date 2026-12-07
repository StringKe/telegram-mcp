import { styleWarnings } from '../src/style-lint.ts';

export type Sample = Readonly<{ text: string; chat?: string; topic_id?: string | null; ts?: string; date?: string; tool?: string }>;

export type Stats = Readonly<{
    count: number;
    median: number;
    over40: number;
    period: number;
    polite: number;
    thanks: number;
    hello: number;
    we: number;
    me: number;
    newline: number;
    burst: number | null;
    hits: number;
}>;

const compactLength = (text: string): number => [...text.replaceAll(/\s+/g, '')].length;

const rate = (samples: readonly Sample[], test: (text: string) => boolean): number => (samples.length === 0 ? 0 : samples.filter((sample) => test(sample.text)).length / samples.length);

function median(values: readonly number[]): number {
    const sorted = values.toSorted((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);

    return sorted.length === 0 ? 0 : sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

const timeOf = (sample: Sample): number => Date.parse(sample.ts ?? sample.date ?? '');

/** 与同会话上一条间隔不超过 60 秒的占比；没有时间字段时返回 null。 */
export function burstRate(samples: readonly Sample[]): number | null {
    const timed = samples.filter((sample) => !Number.isNaN(timeOf(sample)) && sample.chat !== undefined);

    if (timed.length === 0) {
        return null;
    }

    const last = new Map<string, number>();
    let close = 0;

    for (const sample of timed.toSorted((a, b) => timeOf(a) - timeOf(b))) {
        const key = `${sample.chat}\u0000${sample.topic_id ?? ''}`;
        const before = last.get(key);

        if (before !== undefined && timeOf(sample) - before <= 60_000) {
            close += 1;
        }

        last.set(key, timeOf(sample));
    }

    return close / timed.length;
}

export function statsOf(samples: readonly Sample[]): Stats {
    return {
        count: samples.length,
        median: median(samples.map((sample) => compactLength(sample.text))),
        over40: rate(samples, (text) => compactLength(text) > 40),
        period: rate(samples, (text) => /[。.]\s*$/.test(text.trim())),
        polite: rate(samples, (text) => text.includes('麻烦')),
        thanks: rate(samples, (text) => text.includes('谢谢')),
        hello: rate(samples, (text) => /你好|您好/.test(text)),
        we: rate(samples, (text) => text.includes('我们')),
        me: rate(samples, (text) => text.includes('我')),
        newline: rate(samples, (text) => text.includes('\n')),
        burst: burstRate(samples),
        hits: samples.length === 0 ? 0 : samples.reduce((sum, sample) => sum + styleWarnings(sample.text).length, 0) / samples.length,
    };
}

const percent = (value: number | null): string => (value === null ? '无时间字段' : `${(value * 100).toFixed(1)}%`);

export function renderTable(rows: readonly [string, Stats][]): string {
    const lines: [string, (stats: Stats) => string][] = [
        ['条数', (stats) => String(stats.count)],
        ['中位字数（去空白）', (stats) => String(stats.median)],
        ['超过 40 字', (stats) => percent(stats.over40)],
        ['句号结尾', (stats) => percent(stats.period)],
        ['含「麻烦」', (stats) => percent(stats.polite)],
        ['含「谢谢」', (stats) => percent(stats.thanks)],
        ['含「你好/您好」', (stats) => percent(stats.hello)],
        ['含「我们」', (stats) => percent(stats.we)],
        ['含「我」', (stats) => percent(stats.me)],
        ['含换行', (stats) => percent(stats.newline)],
        ['60 秒内连发', (stats) => percent(stats.burst)],
        ['style-lint 平均命中数', (stats) => stats.hits.toFixed(2)],
    ];
    const row = (cells: readonly string[]): string => `| ${cells.join(' | ')} |`;

    return [row(['指标', ...rows.map(([name]) => name)]), row(['---', ...rows.map(() => '---')]), ...lines.map(([label, format]) => row([label, ...rows.map(([, stats]) => format(stats))]))].join('\n');
}

function shuffled<A>(items: readonly A[], seed: number): A[] {
    const result = [...items];
    let state = seed >>> 0 || 1;
    const next = (): number => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;

        return state / 2 ** 32;
    };

    for (let index = result.length - 1; index > 0; index -= 1) {
        const other = Math.floor(next() * (index + 1));

        [result[index], result[other]] = [result[other] as A, result[index] as A];
    }

    return result;
}

/** 各取 count 条打乱成一张盲测表：表里只有序号和文本，来源另给答案。 */
export function blindSet(mcp: readonly Sample[], manual: readonly Sample[], count: number, seed: number): { table: string; key: string } {
    const picked = shuffled([...shuffled(mcp, seed).slice(0, count).map((sample) => ({ sample, source: 'MCP' })), ...shuffled(manual, seed + 1).slice(0, count).map((sample) => ({ sample, source: '本人' }))], seed + 2);
    const show = (text: string): string => text.replaceAll('\n', '⏎');

    return {
        table: picked.map((item, index) => `${String(index + 1).padStart(2)}. ${show(item.sample.text)}`).join('\n'),
        key: picked.map((item, index) => `${String(index + 1).padStart(2)}. ${item.source}`).join('\n'),
    };
}

async function load(path: string): Promise<Sample[]> {
    const data: unknown = await Bun.file(path).json();

    if (!Array.isArray(data)) {
        throw new Error(`${path} 不是 JSON 数组`);
    }

    return data.filter((item): item is Sample => typeof item === 'object' && item !== null && typeof (item as { text?: unknown }).text === 'string');
}

if (import.meta.main) {
    const args = process.argv.slice(2);
    const blind = args.includes('--blind');
    const [mcpPath, manualPath] = args.filter((arg) => !arg.startsWith('--'));

    if (mcpPath === undefined || manualPath === undefined) {
        console.error('用法：bun scripts/style-eval.ts <代发消息.json> <本人消息.json> [--blind]，两个文件都是带 text 字段的对象数组');
        process.exit(2);
    }

    const all = await load(mcpPath);
    const mcp = all.filter((sample) => sample.tool !== 'edit_message');
    const manual = await load(manualPath);

    if (blind) {
        const { table, key } = blindSet(mcp, manual, 30, 20261207);

        console.log(table);
        console.error(`\n答案（只在 stderr）：\n${key}`);
    } else {
        console.log(`MCP：${mcpPath}（去掉 ${all.length - mcp.length} 条 edit_message）\n本人：${manualPath}\n`);
        console.log(renderTable([['MCP 代发', statsOf(mcp)], ['本人手打', statsOf(manual)]]));
    }
}
