import { createReadStream } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { FileLocation, InputMedia, type MessageMedia } from '@mtcute/bun';
import { Effect } from 'effect';
import { z } from 'zod';

import { InvalidInput } from '../errors.ts';
import { describe } from '../log.ts';
import { chatArg, messageIdArg, respond, toId, topicIdArg, withChat, withTopics, type Register } from './common.ts';
import { sendTarget } from './topics.ts';

const expandHome = (path: string): string => resolve(path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);

const EXTENSIONS: Readonly<Record<string, string>> = { photo: '.jpg', voice: '.ogg', video: '.mp4', sticker: '.webp', audio: '.mp3' };

export const registerFileTools: Register = (server, context) => {
    server.registerTool(
        'send_file',
        {
            description: '以本人账号发送本机的一个文件。图片与视频默认按相册媒体发，as_document 为 true 时按原文件发。开了话题的群里传 topic_id 发到这个话题；同时传 reply_to_id 时回复那条消息，它必须在这个话题里',
            inputSchema: z.object({
                chat: chatArg,
                path: z.string().min(1).describe('本机文件的绝对路径，可用 ~/ 开头'),
                caption: z.string().max(1024).optional().describe('说明文字（纯文本）'),
                topic_id: topicIdArg.optional().describe('发到这个话题'),
                reply_to_id: messageIdArg.optional().describe('回复这条消息'),
                as_document: z.boolean().default(false).describe('按文件发送，不压缩'),
            }),
        },
        async ({ chat, path, caption, topic_id, reply_to_id, as_document }) => {
            const file = expandHome(path);
            const problem = await unreadable(file);

            if (problem !== null) {
                return respond(Effect.fail(new InvalidInput({ detail: problem })));
            }

            const params = caption === undefined ? {} : { caption };

            return respond(
                withChat(context, 'write', chat, async (tg, peer) => {
                    const target = await sendTarget(context, tg, peer, topic_id, reply_to_id);
                    // 交给 mtcute 的是流而不是路径：路径会原样成为对方看到的文件名，暴露本机目录。
                    const stream = createReadStream(file);
                    const media = as_document ? InputMedia.document(stream, params) : InputMedia.auto(stream, params);

                    try {
                        const [sent] = await withTopics(context, tg, [await tg.sendMedia(peer, media, target)]);

                        return sent;
                    } finally {
                        stream.destroy();
                    }
                }),
            );
        },
    );

    server.registerTool(
        'download_media',
        {
            description: `把一条消息里的文件下载到本机，返回保存路径。默认目录 ${context.downloads}，文件名前面加消息 id 防止重名`,
            inputSchema: z.object({ chat: chatArg, id: messageIdArg, dir: z.string().min(1).optional().describe('保存目录，不存在会新建') }),
        },
        async ({ chat, id, dir }) => {
            const target = expandHome(dir ?? context.downloads);

            return respond(
                withChat(context, 'read', chat, async (tg, peer) => {
                    const [message] = await tg.getMessages(peer, [toId(id)]);

                    if (message === null || message === undefined) {
                        throw new InvalidInput({ detail: `这个会话里没有 id 为 ${id} 的消息` });
                    }

                    const media = message.media;

                    if (!(media instanceof FileLocation)) {
                        throw new InvalidInput({ detail: '这条消息没有可下载的文件' });
                    }

                    await mkdir(target, { recursive: true });

                    const destination = join(target, fileName(media, id));

                    await tg.downloadToFile(destination, media);

                    return { path: destination, size: (await stat(destination)).size };
                }),
            );
        },
    );
};

async function unreadable(file: string): Promise<string | null> {
    try {
        return (await stat(file)).isFile() ? null : `这不是一个文件：${file}`;
    } catch (error) {
        const code = error instanceof Error && 'code' in error ? error.code : null;

        return code === 'ENOENT' || code === 'ENOTDIR' ? `本机没有这个文件：${file}` : `读不了这个文件：${describe(error)}`;
    }
}

function fileName(media: NonNullable<MessageMedia>, id: string): string {
    if ('fileName' in media && media.fileName !== null && media.fileName !== '') {
        return `${id}_${basename(media.fileName)}`;
    }

    return `${id}${EXTENSIONS[media.type] ?? ''}`;
}
