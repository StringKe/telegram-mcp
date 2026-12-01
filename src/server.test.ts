import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { HEALTH_PATH } from './server.ts';
import { testApp } from './test-app.ts';

const TOOLS = [
    'add_chat_members',
    'archive_chats',
    'create_folder',
    'delete_folder',
    'delete_messages',
    'download_media',
    'edit_message',
    'forward_messages',
    'get_chat',
    'get_chat_members',
    'get_history',
    'get_me',
    'get_messages',
    'get_new_messages',
    'join_chat',
    'leave_chat',
    'list_dialogs',
    'list_folders',
    'list_topics',
    'mark_read',
    'mark_unread',
    'mute_chat',
    'pin_dialog',
    'pin_message',
    'reorder_folders',
    'resolve',
    'search_messages',
    'send_file',
    'send_message',
    'send_reaction',
    'sync_now',
    'unarchive_chats',
    'unmute_chat',
    'update_folder',
];

const daemon = testApp();
const { rpc } = daemon;
let base = '';
let port = 0;

beforeAll(() => {
    daemon.start();
    ({ base, port } = daemon.state);
});

afterAll(() => daemon.stop());

describe('MCP over HTTP', () => {
    test(`initialize 后 tools/list 列出全部 ${TOOLS.length} 个工具`, async () => {
        const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });

        expect(init.status).toBe(200);

        const version = String(init.body.result?.['protocolVersion']);
        const list = await rpc('tools/list', {}, { 'mcp-protocol-version': version });
        const tools: { name: string }[] = Array.isArray(list.body.result?.['tools']) ? list.body.result['tools'] : [];

        expect(tools.map((tool) => tool.name).toSorted()).toEqual(TOOLS);
    });

    test('未登录时工具回 isError 与登录提示，不崩', async () => {
        const call = await rpc('tools/call', { name: 'get_me', arguments: {} }, { 'mcp-protocol-version': '2025-06-18' });
        const content: { text: string }[] = Array.isArray(call.body.result?.['content']) ? call.body.result['content'] : [];

        expect(call.body.result?.['isError']).toBe(true);
        expect(JSON.parse(content[0]?.text ?? '{}')).toEqual({ error: { code: 'NOT_LOGGED_IN', message: '未登录，先在 telegram-mcp 目录运行 bun run login 登录' } });
    });

    test.each(['send_message', 'edit_message'])('%s 的文本段内手动换行时在连 Telegram 之前拒绝', async (name) => {
        const call = await rpc('tools/call', { name, arguments: { chat: 'me', id: '1', text: '第一句\n第二句' } }, { 'mcp-protocol-version': '2025-06-18' });
        const content: { text: string }[] = Array.isArray(call.body.result?.['content']) ? call.body.result['content'] : [];

        expect(call.body.result?.['isError']).toBe(true);
        expect(JSON.parse(content[0]?.text ?? '{}')).toEqual({ error: { code: 'INVALID_INPUT', message: '段内不手动换行，分段用空行，并列几点一点一行' } });
    });

    test('/health 报未登录', async () => {
        expect(await (await fetch(`${base}${HEALTH_PATH}`)).json()).toMatchObject({ ok: true, logged_in: false, state: 'logged_out' });
    });

    test('Host 不是本机回环地址的请求被拒', async () => {
        const rejected = await rpc('tools/list', {}, { host: `evil.example:${port}` });
        const localhost = await rpc('tools/list', {}, { host: `localhost:${port}`, 'mcp-protocol-version': '2025-06-18' });

        expect(rejected.status).toBe(403);
        expect(localhost.status).toBe(200);
    });

    test('来自非本机网页的 Origin 被拒', async () => {
        const rejected = await rpc('tools/call', { name: 'get_me', arguments: {} }, { origin: 'https://evil.example', 'mcp-protocol-version': '2025-06-18' });
        const local = await rpc('tools/list', {}, { origin: `http://localhost:${port}`, 'mcp-protocol-version': '2025-06-18' });

        expect(rejected.status).toBe(403);
        expect(local.status).toBe(200);
    });

    test('未知路径回 404 与错误信封', async () => {
        const response = await fetch(`${base}/cards`);

        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
    });
});
