import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import type { InputPeerLike, Message, TelegramClient } from '@mtcute/bun';
import { Effect } from 'effect';
import { z } from 'zod';

import { CHAT_HINT, parseChat, resolveChat, type ChatRef } from '../chat.ts';
import type { Session } from '../client.ts';
import { errorBody, type Intent, type ToolError } from '../errors.ts';
import { toMessage } from '../format.ts';
import type { InboxStore } from '../inbox.ts';
import { describe, log } from '../log.ts';
import type { NamedMessage } from '../topics.ts';

export type ToolContext = Readonly<{ session: Session; inbox: InboxStore; downloads: string }>;

export type Register = (server: McpServer, context: ToolContext) => void;

export const chatArg = z.string().min(1).describe(`会话：${CHAT_HINT}`);

export const messageIdArg = z.string().regex(/^\d+$/, '消息 id 是数字字符串').describe('消息 id（字符串）');

export const messageIdsArg = z.array(messageIdArg).min(1).max(100).describe('消息 id 列表（字符串），最多 100 个');

export const limitArg = (fallback: number, max: number) => z.number().int().min(1).max(max).default(fallback).describe(`条数，默认 ${fallback}，最多 ${max}`);

export const parseModeArg = z.enum(['plain', 'markdown', 'html']).default('plain').describe('文本格式：plain 原样发送，markdown 或 html 按 Telegram 的写法解析');

export const toId = (id: string): number => Number(id);

export const topicIdArg = z.string().regex(/^\d+$/, '话题 id 是数字字符串').describe('开了话题的群里的话题 id（字符串，list_topics 给出），General 话题是 "1"');

/** 消息结果带上话题名，缓存里没有的先向 Telegram 补。 */
export async function withTopics(context: ToolContext, tg: TelegramClient, messages: readonly Message[]): Promise<NamedMessage[]> {
    const views = messages.map((message) => toMessage(message));

    await context.session.topics.fill(tg, views);

    return views.map((view) => context.session.topics.named(view));
}

/** 先解析 chat 参数再调 Telegram，参数不合法时不打网络。 */
export function withChat<A>(context: ToolContext, intent: Intent, chat: string, run: (tg: TelegramClient, peer: InputPeerLike) => Promise<A>): Effect.Effect<A, ToolError> {
    const ref = parseChat(chat);

    if ('_tag' in ref) {
        return Effect.fail(ref);
    }

    return context.session.call(intent, async (tg) => run(tg, await resolveChat(tg, ref)));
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

export function withChats<A>(context: ToolContext, intent: Intent, chats: readonly string[], run: (tg: TelegramClient, peers: InputPeerLike[]) => Promise<A>): Effect.Effect<A, ToolError> {
    const refs: ChatRef[] = [];

    for (const chat of chats) {
        const ref = parseChat(chat);

        if ('_tag' in ref) {
            return Effect.fail(ref);
        }

        refs.push(ref);
    }

    return context.session.call(intent, async (tg) => run(tg, await Promise.all(refs.map((ref) => resolveChat(tg, ref)))));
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
