import { constants, createReadStream, type ReadStream } from 'node:fs';
import { access, mkdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { FileLocation, InputMedia, type InputMediaLike, type InputText, type MessageMedia } from '@mtcute/bun';
import { Effect } from 'effect';
import { z } from 'zod';

import { InvalidInput } from '../errors.ts';
import { describe } from '../log.ts';
import { prepareText, SOURCE_LIMIT } from '../rich-text.ts';
import { chatArg, messageIdArg, parseModeArg, respond, toId, topicIdArg, withChat, withTopics, type Register } from './common.ts';
import { effectId, scheduleArg, scheduleParams, silentArg } from './send-options.ts';
import { sendTarget } from './topics.ts';

export const expandHome = (path: string): string => resolve(path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);

const EXTENSIONS: Readonly<Record<string, string>> = { photo: '.jpg', voice: '.ogg', video: '.mp4', sticker: '.webp', audio: '.mp3' };

export const registerFileTools: Register = (server, context) => {
    server.registerTool(
        'send_file',
        {
            description:
                '以本人账号发送本机文件。path 发一个，paths 发 2 到 10 个组成相册（说明文字挂在第一个上）。图片与视频默认按相册媒体发，as_document 为 true 时按原文件发。说明文字可用 parse_mode 带格式。开了话题的群里传 topic_id 发到这个话题；同时传 reply_to_id 时回复那条消息，它必须在这个话题里',
            inputSchema: z.object({
                chat: chatArg,
                path: z.string().min(1).optional().describe('本机文件的绝对路径，可用 ~/ 开头'),
                paths: z.array(z.string().min(1)).min(2).max(10).optional().describe('相册：2 到 10 个本机文件；图片和视频可以混在一起，按文件发时要全是文件'),
                caption: z.string().max(SOURCE_LIMIT).optional().describe('说明文字，去掉格式标记后普通账号最多 1024 字，Premium 4096 字'),
                parse_mode: parseModeArg.describe('caption 的格式，写法同 send_message'),
                caption_above: z.boolean().default(false).describe('说明文字显示在图片或视频上方'),
                topic_id: topicIdArg.optional().describe('发到这个话题'),
                reply_to_id: messageIdArg.optional().describe('回复这条消息'),
                as_document: z.boolean().default(false).describe('按文件发送，不压缩'),
                spoiler: z.boolean().default(false).describe('图片或视频打上剧透遮罩，点开才看得到；不能和 as_document 一起用'),
                silent: silentArg,
                schedule: scheduleArg.optional(),
                effect: z.string().min(1).optional().describe('消息特效，传对应的 emoji，只能用在私聊里，相册不支持'),
            }),
        },
        async ({ chat, path, paths, caption, parse_mode, caption_above, topic_id, reply_to_id, as_document, spoiler, silent, schedule, effect }) => {
            if ((path === undefined) === (paths === undefined)) {
                return respond(Effect.fail(new InvalidInput({ detail: 'path 与 paths 要传且只传一个' })));
            }

            if (spoiler && as_document) {
                return respond(Effect.fail(new InvalidInput({ detail: '剧透遮罩不能用在按文件发送上，去掉 as_document 或 spoiler' })));
            }

            if (effect !== undefined && paths !== undefined) {
                return respond(Effect.fail(new InvalidInput({ detail: '相册不支持消息特效' })));
            }

            const files = (paths ?? [path ?? '']).map(expandHome);
            const timing = scheduleParams(schedule);

            if (timing instanceof InvalidInput) {
                return respond(Effect.fail(timing));
            }

            const problem = await firstProblem(files, spoiler);

            if (problem !== undefined) {
                return respond(Effect.fail(problem));
            }

            const text = caption === undefined || caption === '' ? undefined : prepareText(caption, parse_mode);

            if (text instanceof InvalidInput) {
                return respond(Effect.fail(text));
            }

            return respond(
                withChat(context, 'write', chat, async (tg, peer) => {
                    const target = await sendTarget(context, tg, peer, topic_id, reply_to_id);
                    // 交给 mtcute 的是流而不是路径：路径会原样成为对方看到的文件名，暴露本机目录。
                    const streams = files.map((file) => createReadStream(file));
                    const medias = streams.map((stream, index) => toMedia(stream, files[index] ?? '', { as_document, spoiler, caption: index === 0 ? text : undefined }));

                    try {
                        const options = { silent, ...target, ...timing };
                        const sent =
                            medias.length === 1 && medias[0] !== undefined
                                ? [await tg.sendMedia(peer, medias[0], { ...options, invert: caption_above, ...(effect === undefined ? {} : { effect: await effectId(tg, effect) }) })]
                                : await tg.sendMediaGroup(peer, medias, { ...options, invertMedia: caption_above });
                        const views = await withTopics(context, tg, sent);

                        return paths === undefined ? views[0] : { messages: views };
                    } finally {
                        for (const stream of streams) {
                            stream.destroy();
                        }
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

/** 能打剧透遮罩的图片；GIF 按动画发，打不了遮罩。 */
const IMAGE = new Set(['.jpg', '.jpeg', '.png', '.webp', '.heic']);
const VIDEO = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv']);

type MediaOptions = Readonly<{ as_document: boolean; spoiler: boolean; caption: InputText | undefined }>;

function toMedia(stream: ReadStream, file: string, { as_document, spoiler, caption }: MediaOptions): InputMediaLike {
    const params = caption === undefined ? {} : { caption };
    const extension = extname(file).toLowerCase();

    if (as_document) {
        return InputMedia.document(stream, params);
    }

    if (spoiler && IMAGE.has(extension)) {
        return InputMedia.photo(stream, { ...params, spoiler });
    }

    if (spoiler && VIDEO.has(extension)) {
        return InputMedia.video(stream, { ...params, spoiler });
    }

    return InputMedia.auto(stream, params);
}

/** 发之前把每个文件检查一遍；要打剧透遮罩时只接受图片和视频。 */
async function firstProblem(files: readonly string[], spoiler: boolean): Promise<InvalidInput | undefined> {
    for (const file of files) {
        const problem = await unreadable(file);

        if (problem !== null) {
            return new InvalidInput({ detail: problem });
        }

        const extension = extname(file).toLowerCase();

        if (spoiler && !IMAGE.has(extension) && !VIDEO.has(extension)) {
            return new InvalidInput({ detail: `剧透遮罩只能打在图片（jpg、png、webp、heic）或视频上：${file}` });
        }
    }

    return undefined;
}

export async function unreadable(file: string): Promise<string | null> {
    try {
        if (!(await stat(file)).isFile()) {
            return `这不是一个文件：${file}`;
        }

        await access(file, constants.R_OK);

        return null;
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
