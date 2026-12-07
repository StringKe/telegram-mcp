import { createMcpHandler, hostHeaderValidationResponse, localhostAllowedHostnames, localhostAllowedOrigins, McpServer, originValidationResponse } from '@modelcontextprotocol/server';
import { Elysia } from 'elysia';

import { buildInstructions } from './instructions.ts';
import { describe, log } from './log.ts';
import { registerButtonTools } from './tools/buttons.ts';
import { registerChannelTools } from './tools/channels.ts';
import { registerChatTools } from './tools/chats.ts';
import type { ToolContext } from './tools/common.ts';
import { registerDialogTools } from './tools/dialogs.ts';
import { registerFileTools } from './tools/files.ts';
import { registerFolderTools } from './tools/folders.ts';
import { registerForumTools } from './tools/forum.ts';
import { registerInlineTools } from './tools/inline.ts';
import { registerInviteTools } from './tools/invites.ts';
import { registerMediaTools } from './tools/media.ts';
import { registerMemberTools } from './tools/members.ts';
import { registerProfileTools } from './tools/profile.ts';
import { registerReadTools } from './tools/read.ts';
import { registerTopicTools } from './tools/topics.ts';
import { registerWriteTools } from './tools/write.ts';
import { telegramWatch, WATCH_PATH } from './watch.ts';

export const HEALTH_PATH = '/health';
export const MCP_PATH = '/mcp';

const notFound = (): Response => Response.json({ error: { code: 'NOT_FOUND', message: `只有 ${HEALTH_PATH}、${MCP_PATH} 与 ${WATCH_PATH}（WebSocket）` } }, { status: 404 });

export function buildMcpServer(context: ToolContext): McpServer {
    const server = new McpServer({ name: 'telegram', version: '0.4.0' }, { instructions: buildInstructions(context.voiceFile) });

    for (const register of [registerReadTools, registerTopicTools, registerChatTools, registerWriteTools, registerFileTools, registerFolderTools, registerDialogTools, registerProfileTools, registerMediaTools, registerChannelTools, registerMemberTools, registerInviteTools, registerForumTools, registerButtonTools, registerInlineTools]) {
        register(server, context);
    }

    return server;
}

export function createApp(context: ToolContext) {
    const mcp = createMcpHandler(() => buildMcpServer(context), { onerror: (error) => log('warning', 'MCP 请求被拒或出错', { detail: error.message }) });
    const watch = telegramWatch(context);

    return new Elysia()
        .onError(({ code, error, set }) => {
            if (code === 'NOT_FOUND') {
                set.status = 404;

                return notFound();
            }

            if (code === 'PARSE') {
                set.status = 400;

                return Response.json({ error: { code: 'PARSE_ERROR', message: '请求体不是合法的 JSON' } });
            }

            log('error', 'HTTP 处理出错', { detail: describe(error) });
            set.status = 500;

            return Response.json({ error: { code: 'INTERNAL_ERROR', message: describe(error) } });
        })
        .onBeforeHandle(({ request }) => hostHeaderValidationResponse(request, localhostAllowedHostnames()) ?? originValidationResponse(request, localhostAllowedOrigins()))
        .get(HEALTH_PATH, () => Response.json(context.session.health()))
        .all(MCP_PATH, ({ request }) => mcp.fetch(request), { parse: 'none' })
        .ws(WATCH_PATH, { open: (ws) => watch.open(ws, ws.data.query), close: (ws) => watch.close(ws.id) });
}
