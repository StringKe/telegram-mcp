import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import type { InputPeerLike, Message, TelegramClient } from '@mtcute/bun';
import { Effect } from 'effect';
import { z } from 'zod';

import { CHAT_HINT, parseChat, resolveChat, type ChatRef } from '../chat.ts';
import type { CallOptions, Session } from '../client.ts';
import { errorBody, type Intent, type ToolError } from '../errors.ts';
import { toMessage } from '../format.ts';
import type { InboxStore } from '../inbox.ts';
import { describe, log } from '../log.ts';
import type { RecentSends } from '../recent-sends.ts';
import { styleWarnings } from '../style-lint.ts';
import type { NamedMessage } from '../topics.ts';

export type ToolContext = Readonly<{ session: Session; inbox: InboxStore; downloads: string; voiceFile: string; recent: RecentSends }>;

export type Register = (server: McpServer, context: ToolContext) => void;

export const chatArg = z.string().min(1).describe(`会话：${CHAT_HINT}`);

export const messageIdArg = z.string().regex(/^\d+$/, '消息 id 是数字字符串').describe('消息 id（字符串）');

export const messageIdsArg = z.array(messageIdArg).min(1).max(100).describe('消息 id 列表（字符串），最多 100 个');

export const limitArg = (fallback: number, max: number) => z.number().int().min(1).max(max).default(fallback).describe(`条数，默认 ${fallback}，最多 ${max}`);

export const parseModeArg = z
    .enum(['plain', 'markdown', 'html'])
    .default('plain')
    .describe(
        '文本格式。plain 原样发送，普通 emoji 直接写在文本里。html 按 Telegram Bot API 的写法，换行原样保留：<b>粗体</b> <i>斜体</i> <u>下划线</u> <s>删除线</s> <tg-spoiler>剧透</tg-spoiler> <code>代码</code> <pre language="ts">代码块</pre> <blockquote>引用</blockquote> <blockquote expandable>可折叠引用</blockquote> <a href="https://…">链接</a> <a href="tg://user?id=123">提及</a> <tg-emoji emoji-id="5368324170671202286">👍</tg-emoji>（会员自定义表情，要账号有 Premium）。标签写错、没闭合或不认得时拒绝，字面的 < 写成 &lt;。markdown：**粗体** __斜体__ --下划线-- ~~删除线~~ ||剧透|| `代码` [链接](https://…) [👍](tg://emoji?id=5368324170671202286)，行首缩进会被去掉，要缩进用 html。get_messages 传 text_format: html 能拿到现有消息的这种写法',
    );

export const toId = (id: string): number => Number(id);

export const topicIdArg = z.string().regex(/^\d+$/, '话题 id 是数字字符串').describe('开了话题的群里的话题 id（字符串，list_topics 给出），General 话题是 "1"');

/** 消息结果带上话题名，缓存里没有的先向 Telegram 补。 */
export async function withTopics(context: ToolContext, tg: TelegramClient, messages: readonly Message[]): Promise<NamedMessage[]> {
    const views = messages.map((message) => toMessage(message));

    await context.session.topics.fill(tg, views);

    return views.map((view) => context.session.topics.named(view));
}

/** 先解析 chat 参数再调 Telegram，参数不合法时不打网络。 */
/** 上传下载文件时传 TRANSFER，不受普通请求的超时限制。 */
export function withChat<A>(context: ToolContext, intent: Intent, chat: string, run: (tg: TelegramClient, peer: InputPeerLike) => Promise<A>, options: CallOptions = {}): Effect.Effect<A, ToolError> {
    const ref = parseChat(chat);

    if ('_tag' in ref) {
        return Effect.fail(ref);
    }

    return context.session.call(intent, async (tg) => run(tg, await resolveChat(tg, ref)), options);
}

/** 把 chat 参数变成会话 id；数字 id 直接用，不打网络。 */
export function chatIdOf(context: ToolContext, chat: string): Effect.Effect<string, ToolError>;
export function chatIdOf(context: ToolContext, chat: string | undefined): Effect.Effect<string | null, ToolError>;
export function chatIdOf(context: ToolContext, chat: string | undefined): Effect.Effect<string | null, ToolError> {
    if (chat === undefined) {
        return Effect.succeed(null);
    }

    const ref = parseChat(chat);

    if ('_tag' in ref) {
        return Effect.fail(ref);
    }

    if (ref.kind === 'peer' && typeof ref.peer === 'number') {
        return Effect.succeed(String(ref.peer));
    }

    return withChat(context, 'read', chat, async (tg, peer) => String((await tg.getPeer(peer)).id));
}

export const chatsArg = z.array(chatArg).max(100).describe(`会话列表，每项是${CHAT_HINT}`);

export function withChats<A>(context: ToolContext, intent: Intent, chats: readonly string[], run: (tg: TelegramClient, peers: InputPeerLike[]) => Promise<A>, options: CallOptions = {}): Effect.Effect<A, ToolError> {
    const refs: ChatRef[] = [];

    for (const chat of chats) {
        const ref = parseChat(chat);

        if ('_tag' in ref) {
            return Effect.fail(ref);
        }

        refs.push(ref);
    }

    return context.session.call(intent, async (tg) => run(tg, await Promise.all(refs.map((ref) => resolveChat(tg, ref)))), options);
}

/** 口吻检查只提醒：命中时在返回的对象里加 style_warnings，没命中不加；不改变其他字段。 */
export function withStyleWarnings(effect: Effect.Effect<unknown, ToolError>, text: string | undefined): Effect.Effect<unknown, ToolError> {
    const warnings = text === undefined ? [] : styleWarnings(text);

    return warnings.length === 0 ? effect : Effect.map(effect, (result) => (typeof result === 'object' && result !== null && !Array.isArray(result) ? { ...result, style_warnings: warnings } : result));
}

export async function respond(effect: Effect.Effect<unknown, ToolError>): Promise<CallToolResult> {
    try {
        const outcome = await Effect.runPromise(Effect.result(effect));

        if (outcome._tag === 'Success') {
            return { content: [{ type: 'text', text: JSON.stringify(outcome.success) }] };
        }

        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: errorBody(outcome.failure) }) }] };
    } catch (error) {
        log('error', 'MCP 工具内部错误', { detail: describe(error) });

        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: `daemon 内部错误：${describe(error)}` } }) }] };
    }
}
