import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { HEALTH_PATH } from './server.ts';
import { testApp } from './test-app.ts';

const TOOLS = [
    'add_chat_members',
    'archive_chats',
    'copy_messages',
    'create_chat',
    'create_folder',
    'delete_chat',
    'delete_folder',
    'delete_messages',
    'delete_scheduled',
    'download_media',
    'edit_message',
    'forward_messages',
    'get_chat',
    'get_chat_members',
    'get_history',
    'get_me',
    'get_messages',
    'get_new_messages',
    'handle_join_requests',
    'inline_query',
    'join_chat',
    'leave_chat',
    'list_dialogs',
    'list_folders',
    'list_invite_links',
    'list_scheduled',
    'list_topics',
    'manage_invite_link',
    'manage_topic',
    'mark_read',
    'mark_unread',
    'mute_chat',
    'pin_dialog',
    'pin_message',
    'press_button',
    'reorder_folders',
    'resolve',
    'search_messages',
    'send_dice',
    'send_file',
    'send_inline_result',
    'send_message',
    'send_poll',
    'send_reaction',
    'send_sticker',
    'start_bot',
    'sync_now',
    'unarchive_chats',
    'unmute_chat',
    'update_chat_member',
    'update_chat_profile',
    'update_chat_settings',
    'update_folder',
    'update_my_profile',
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
        expect(JSON.parse(content[0]?.text ?? '{}')).toEqual({ error: { code: 'INVALID_INPUT', message: '段内不手动换行，分段用空行，并列几点一点一行；频道帖、公告这类每行一项的排版传 keep_line_breaks: true' } });
    });

    test.each(['send_message', 'edit_message'])('%s 传 keep_line_breaks 时放过段内换行，走到登录检查', async (name) => {
        const call = await rpc('tools/call', { name, arguments: { chat: 'me', id: '1', text: '第一句\n🔗 https://example.com', keep_line_breaks: true } }, { 'mcp-protocol-version': '2025-06-18' });
        const content: { text: string }[] = Array.isArray(call.body.result?.['content']) ? call.body.result['content'] : [];

        expect(JSON.parse(content[0]?.text ?? '{}')).toMatchObject({ error: { code: 'NOT_LOGGED_IN' } });
    });

    test.each([
        ['edit_message', { chat: 'me', id: '1' }, 'text 与 replace 要传且只传一个'],
        ['edit_message', { chat: 'me', id: '1', text: 'a', replace: [{ find: 'a', replace: 'b' }] }, 'text 与 replace 要传且只传一个'],
        ['send_message', { chat: 'me', text: 'a', quote: 'b' }, 'quote 要和 reply_to_id 一起传'],
        ['send_message', { chat: 'me', text: 'a', schedule: '2000-01-01T00:00:00Z' }, 'schedule 必须是未来的时刻：2000-01-01T00:00:00Z'],
        ['send_file', { chat: 'me' }, 'path 与 paths 要传且只传一个'],
        ['send_file', { chat: 'me', path: '/tmp/a.jpg', spoiler: true, as_document: true }, '剧透遮罩不能用在按文件发送上，去掉 as_document 或 spoiler'],
        ['send_file', { chat: 'me', paths: ['/tmp/a.jpg', '/tmp/b.jpg'], effect: '🎉' }, '相册不支持消息特效'],
        ['send_message', { chat: 'me', text: '<div>x</div>', parse_mode: 'html' }, '不支持 <div> 标签，支持的有 b i u s tg-spoiler code pre blockquote a tg-emoji tg-time br；要显示字面的 < 写成 &lt;'],
        ['send_message', { chat: 'me', text: 'a'.repeat(4097) }, '去掉格式标记后有 4097 字，超过 4096 字的上限'],
        ['send_file', { chat: 'me', path: '/nonexistent/telegram-mcp.png' }, '本机没有这个文件：/nonexistent/telegram-mcp.png'],
        ['send_sticker', { chat: 'me' }, 'path 与 set 要传且只传一个'],
        ['send_sticker', { chat: 'me', path: '/tmp/a.gif' }, '贴纸文件只支持 .webp（静态）、.tgs（动画）和 .webm（视频）：/tmp/a.gif'],
        ['send_sticker', { chat: 'me', set: 'HotCherry', emoji: '😀', index: 0 }, 'emoji 与 index 只传一个'],
        ['send_poll', { chat: 'me', question: 'q', options: ['a', 'b'], correct: 2 }, 'correct 是 2，但只有 2 个选项'],
        ['send_poll', { chat: 'me', question: 'q', options: ['a', 'a'] }, '选项不能重复'],
    ])('%s 的参数问题在连 Telegram 之前拒绝：%j', async (name, args, message) => {
        const call = await rpc('tools/call', { name, arguments: args }, { 'mcp-protocol-version': '2025-06-18' });
        const content: { text: string }[] = Array.isArray(call.body.result?.['content']) ? call.body.result['content'] : [];

        expect(JSON.parse(content[0]?.text ?? '{}')).toEqual({ error: { code: 'INVALID_INPUT', message } });
    });

    test.each([
        ['update_chat_profile', { chat: 'me' }, '至少传一个要改的字段'],
        ['update_my_profile', {}, '至少传一个要改的字段'],
        ['update_my_profile', { photo: '/tmp/a.jpg', remove_photo: true }, 'photo 与 remove_photo 只能传一个'],
        ['update_chat_profile', { chat: 'me', photo: '/nonexistent/telegram-mcp-avatar.jpg' }, '本机没有这个文件：/nonexistent/telegram-mcp-avatar.jpg'],
    ])('%s 的参数问题在连 Telegram 之前拒绝：%j', async (name, args, message) => {
        const call = await rpc('tools/call', { name, arguments: args }, { 'mcp-protocol-version': '2025-06-18' });
        const content: { text: string }[] = Array.isArray(call.body.result?.['content']) ? call.body.result['content'] : [];

        expect(call.body.result?.['isError']).toBe(true);
        expect(JSON.parse(content[0]?.text ?? '{}')).toEqual({ error: { code: 'INVALID_INPUT', message } });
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
