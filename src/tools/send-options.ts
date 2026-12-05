import type { TelegramClient, tl } from '@mtcute/bun';
import { z } from 'zod';

import { InvalidInput } from '../errors.ts';
import { manualBreak } from '../line-breaks.ts';

/** Telegram 只接受一年内的定时消息。 */
const SCHEDULE_LIMIT_MS = 366 * 24 * 3600 * 1000;

export const scheduleArg = z.string().min(1).describe('定时发送的时刻：带时区的 ISO 8601（如 2026-12-24T09:00:00+08:00），一年以内；"online" 表示等对方上线时发（只限私聊）。发出前可在 Telegram 的「定时消息」里改');

/** 转发的定时不支持 online，描述里去掉这一句。 */
export const forwardScheduleArg = z.string().min(1).describe('定时发送的时刻：带时区的 ISO 8601（如 2026-12-24T09:00:00+08:00），一年以内，不支持 "online"。发出前可在 Telegram 的「定时消息」里改');

export const silentArg = z.boolean().default(false).describe('静默发送，对方不响提示音');

export const keepLineBreaksArg = z.boolean().default(false).describe('原样保留段内换行。频道帖、公告这类每行一项（如「🔗 链接」）的排版传 true；聊天消息不传');

export type Schedule = Date | 'online';

/** Date.parse 会把 2 月 30 日这类不存在的日子顺延到下个月，这里按年月日核一遍。 */
function realDate(value: string): boolean {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);

    if (match === null) {
        return false;
    }

    const [year, month, day] = match.slice(1).map(Number) as [number, number, number];
    const date = new Date(Date.UTC(year, month - 1, day));

    return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** emoji 带不带 U+FE0F 变体选择符看起来一样（❤ 与 ❤️），比较前去掉。 */
export const bareEmoji = (emoji: string): string => emoji.replaceAll('\uFE0F', '');

/** 定时时刻必须带时区、在未来且一年以内。 */
export function scheduleAt(value: string, now = Date.now()): Schedule | InvalidInput {
    if (value === 'online') {
        return value;
    }

    const at = /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? Date.parse(value) : Number.NaN;

    if (Number.isNaN(at) || !realDate(value)) {
        return new InvalidInput({ detail: `schedule 要是带时区的 ISO 8601 时刻（如 2026-12-24T09:00:00+08:00）或 "online"，收到的是 ${value}` });
    }

    if (at <= now) {
        return new InvalidInput({ detail: `schedule 必须是未来的时刻：${value}` });
    }

    if (at - now > SCHEDULE_LIMIT_MS) {
        return new InvalidInput({ detail: `schedule 最多定到一年以内：${value}` });
    }

    return new Date(at);
}

/** 段内换行检查只看纯文本；keep 为 true 时跳过。 */
export function lineBreakProblem(text: string | undefined, keep: boolean): InvalidInput | undefined {
    if (text === undefined || keep) {
        return undefined;
    }

    const problem = manualBreak(text);

    return problem === undefined ? undefined : new InvalidInput({ detail: `${problem}；频道帖、公告这类每行一项的排版传 keep_line_breaks: true` });
}

/** 可选的 schedule 参数换成 mtcute 的发送参数。 */
export function scheduleParams(value: string | undefined): { schedule?: Schedule } | InvalidInput {
    if (value === undefined) {
        return {};
    }

    const at = scheduleAt(value);

    return at instanceof InvalidInput ? at : { schedule: at };
}

type ReplyArgs = Readonly<{ reply_to_id?: string | undefined; topic_id?: string | undefined; quote?: string | undefined; quote_offset?: number | undefined; comment_to?: string | undefined }>;

/** 回复、引用、评论三组参数的搭配规则；发出前检查，不碰网络。 */
export function replyProblem({ reply_to_id, topic_id, quote, quote_offset, comment_to }: ReplyArgs): InvalidInput | undefined {
    if (comment_to !== undefined && (reply_to_id !== undefined || topic_id !== undefined || quote !== undefined || quote_offset !== undefined)) {
        return new InvalidInput({ detail: 'comment_to 是在频道帖下发评论，不能和 reply_to_id、topic_id、quote、quote_offset 一起传' });
    }

    if (quote !== undefined && reply_to_id === undefined) {
        return new InvalidInput({ detail: 'quote 要和 reply_to_id 一起传' });
    }

    if (quote_offset !== undefined && quote === undefined) {
        return new InvalidInput({ detail: 'quote_offset 要和 quote 一起传' });
    }

    return undefined;
}

export type ForwardArgs = Readonly<{ silent: boolean; schedule?: string | undefined; hide_author: boolean; hide_caption: boolean }>;

export type ForwardOptions = Readonly<{ silent: boolean; schedule?: Date; noAuthor: boolean; noCaption: boolean }>;

/** 转发的选项：隐藏说明文字时一定也隐藏作者（Telegram 的规则）；转发的定时不支持 online。 */
export function forwardOptions({ silent, schedule, hide_author, hide_caption }: ForwardArgs): ForwardOptions | InvalidInput {
    const timing = scheduleParams(schedule);

    if (timing instanceof InvalidInput) {
        return timing;
    }

    if (timing.schedule === 'online') {
        return new InvalidInput({ detail: '转发的 schedule 要给具体时刻，不支持 "online"' });
    }

    return { silent, noAuthor: hide_author || hide_caption, noCaption: hide_caption, ...(timing.schedule === undefined ? {} : { schedule: timing.schedule }) };
}

/** 复制分批与检查所需的消息字段。 */
export type Copyable = Readonly<{ id: number; groupedId: { toString(): string } | null; raw: { _: string }; media: { type: string } | null }>;

const ALBUM_MAX = 10;

/** 把要复制的消息按相册分批（一个相册最多 10 条，更多的拆开）：连续且同属一个相册的合成一批（整册复制），其余各自一批。 */
export function copyBatches<T extends Copyable>(messages: readonly T[]): T[][] {
    const batches: T[][] = [];
    let current: T[] = [];
    let currentGroup: string | null = null;

    for (const message of messages) {
        const group = message.groupedId === null ? null : message.groupedId.toString();

        if (group !== null && group === currentGroup && current.length < ALBUM_MAX) {
            current.push(message);
            continue;
        }

        current = [message];
        currentGroup = group;
        batches.push(current);
    }

    return batches;
}

/** 复制不了的消息：服务消息，以及带发票的消息（mtcute 会把它当文本处理，这里直接说清楚）。 */
export function uncopyable(message: Copyable): string | undefined {
    if (message.raw._ === 'messageService') {
        return `消息 ${message.id} 是服务消息（入群、改名、置顶这类），不能复制`;
    }

    return message.media?.type === 'invoice' ? `消息 ${message.id} 带发票，不能复制` : undefined;
}

/** 按 emoji 找消息特效的 id；特效只能用在私聊里。 */
export async function effectId(tg: TelegramClient, emoji: string): Promise<tl.Long> {
    const effects = await tg.getAvailableMessageEffects();
    const effect = effects.find((candidate) => bareEmoji(candidate.emoji) === bareEmoji(emoji));

    if (effect === undefined) {
        throw new InvalidInput({ detail: `没有「${emoji}」这个消息特效，可用的有：${effects.map((candidate) => candidate.emoji).join(' ')}` });
    }

    return effect.id;
}
