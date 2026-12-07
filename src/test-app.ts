import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Session } from './client.ts';
import { pathsFor } from './config.ts';
import { InboxStore } from './inbox.ts';
import { RecentSends } from './recent-sends.ts';
import { createApp, MCP_PATH } from './server.ts';

export type RpcReply = { status: number; body: { result?: Record<string, unknown>; error?: unknown } };

/** 起在真实端口上的 daemon HTTP 层：内存 inbox、未登录的会话。 */
export function testApp() {
    const stateDir = join(tmpdir(), 'telegram-mcp-never-created');
    const inbox = new InboxStore(':memory:');
    const voiceFile = join(stateDir, 'voice.md');
    const recent = new RecentSends();
    const app = createApp({ session: new Session(pathsFor(stateDir, join(stateDir, 'downloads')), inbox, 30), inbox, downloads: join(stateDir, 'downloads'), voiceFile, recent });
    const state = { base: '', port: 0 };

    const start = (): void => {
        app.listen({ hostname: '127.0.0.1', port: 0 });
        state.port = app.server?.port ?? 0;
        state.base = `http://127.0.0.1:${state.port}`;
    };

    const stop = async (): Promise<void> => {
        await app.stop();
        inbox.close();
    };

    const rpc = async (method: string, params: Record<string, unknown>, headers: Record<string, string> = {}): Promise<RpcReply> => {
        const response = await fetch(`${state.base}${MCP_PATH}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        });
        const text = await response.text();
        const data = response.headers.get('content-type')?.includes('text/event-stream') ? text.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : text;

        return { status: response.status, body: JSON.parse(data ?? 'null') };
    };

    const tool = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const call = await rpc('tools/call', { name, arguments: args }, { 'mcp-protocol-version': '2025-06-18' });
        const content: { text: string }[] = Array.isArray(call.body.result?.['content']) ? call.body.result['content'] : [];

        return JSON.parse(content[0]?.text ?? '{}');
    };

    return { inbox, recent, voiceFile, state, start, stop, rpc, tool };
}
