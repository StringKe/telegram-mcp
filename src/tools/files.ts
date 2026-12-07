import { constants, createReadStream, type ReadStream } from 'node:fs';
import { access, mkdir, open, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { FileLocation, InputMedia, type InputMediaLike, type InputText, type MessageMedia, type TelegramClient } from '@mtcute/bun';
import { Effect } from 'effect';
import { z } from 'zod';

import { TRANSFER } from '../client.ts';
import { InvalidInput } from '../errors.ts';
import { STYLE_POINTER } from '../instructions.ts';
import { describe } from '../log.ts';
import { photoProblem, probeMedia, type MediaInfo } from '../probe.ts';
import { prepareText, SOURCE_LIMIT } from '../rich-text.ts';
import { chatArg, messageIdArg, parseModeArg, respond, toId, topicIdArg, withChat, withStyleWarnings, withTopics, type Register } from './common.ts';
import { effectId, scheduleArg, scheduleParams, silentArg } from './send-options.ts';
import { sendTarget } from './topics.ts';

export const expandHome = (path: string): string => resolve(path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);

/** 说明文字去掉格式标记后的字数上限：普通账号 1024，Premium 4096。 */
export const CAPTION_LIMIT = 1024;
export const PREMIUM_CAPTION_LIMIT = 4096;

export const renderedLength = (text: InputText): number => [...(typeof text === 'string' ? text : text.text)].length;

/** 本地存的账号信息里 Premium 可能过期（刚开通或刚到期），只在说明文字超过 1024 字时才向 Telegram 确认一次。 */
async function isPremium(tg: TelegramClient): Promise<boolean> {
    return (await tg.storage.self.fetch())?.isPremium === true || (await tg.getMe()).isPremium;
}

/** 说明文字要在上传之前查完长度，不然大文件传完才被 Telegram 以 MEDIA_CAPTION_TOO_LONG 拒绝。 */
async function checkedCaption(tg: TelegramClient, caption: string, mode: Parameters<typeof prepareText>[1], wide: InputText): Promise<InputText> {
    if (renderedLength(wide) <= CAPTION_LIMIT || (await isPremium(tg))) {
        return wide;
    }

    const narrow = prepareText(caption, mode, CAPTION_LIMIT);

    if (narrow instanceof InvalidInput) {
        throw new InvalidInput({ detail: `${narrow.detail}。普通账号的说明文字最多 ${CAPTION_LIMIT} 字，Premium 账号 ${PREMIUM_CAPTION_LIMIT} 字` });
    }

    return narrow;
}

const VOICE_FILES: ReadonlySet<string> = new Set(['.ogg', '.opus', '.m4a']);
const VIDEO_NOTE_FILES: ReadonlySet<string> = new Set(['.mp4', '.mov', '.m4v']);
/** 圆形视频最长 1 分钟。 */
const VIDEO_NOTE_MAX_SECONDS = 60;

export const registerFileTools: Register = (server, context) => {
    server.registerTool(
        'send_file',
        {
            description:
                '以本人账号发送本机文件。path 发一个，paths 发 2 到 10 个组成相册（说明文字挂在第一个上）。按扩展名决定怎么发：jpg、png、webp 发成图片（显示成大图，最大 10 MB，宽加高不超过 10000、长宽比不超过 20，超限时报错，改传 as_document），mp4、mov 等发成视频，gif 发成动画，mp3、m4a、flac 等发成音乐，其余发成文件；as_document 为 true 时全部按原文件发。装了 ffprobe 时会读出视频的时长和宽高、音乐的时长和标题歌手一起带上，没装就不带。voice 为 true 时把 .ogg、.opus、.m4a 发成语音消息，video_note 为 true 时把 .mp4、.mov 发成圆形视频（要求正方形、不超过 60 秒、不能带说明文字），这两项都只能发一个文件。说明文字可用 parse_mode 带格式。开了话题的群里传 topic_id 发到这个话题；同时传 reply_to_id 时回复那条消息，它必须在这个话题里。说明文字只写一句短的，' + STYLE_POINTER,
            inputSchema: z.object({
                chat: chatArg,
                path: z.string().min(1).optional().describe('本机文件的绝对路径，可用 ~/ 开头'),
                paths: z.array(z.string().min(1)).min(2).max(10).optional().describe('相册：2 到 10 个本机文件；图片和视频可以混在一起，按文件发时要全是文件'),
                caption: z.string().max(SOURCE_LIMIT).optional().describe('说明文字，去掉格式标记后普通账号最多 1024 字，Premium 4096 字，发之前就检查'),
                parse_mode: parseModeArg.describe('caption 的格式，写法同 send_message'),
                caption_above: z.boolean().default(false).describe('说明文字显示在图片或视频上方'),
                topic_id: topicIdArg.optional().describe('发到这个话题'),
                reply_to_id: messageIdArg.optional().describe('回复这条消息'),
                as_document: z.boolean().default(false).describe('按文件发送，不压缩'),
                spoiler: z.boolean().default(false).describe('图片或视频打上剧透遮罩，点开才看得到；不能和 as_document 一起用'),
                voice: z.boolean().default(false).describe('发成语音消息：只能是一个 .ogg、.opus 或 .m4a 文件，不能和 as_document、spoiler、video_note 一起用'),
                video_note: z.boolean().default(false).describe('发成圆形视频：只能是一个 .mp4、.mov 文件，要正方形、不超过 60 秒，不能带 caption，不能和 as_document、spoiler、voice 一起用'),
                silent: silentArg,
                schedule: scheduleArg.optional(),
                effect: z.string().min(1).optional().describe('消息特效，传对应的 emoji，只能用在私聊里，相册不支持'),
            }),
        },
        async ({ chat, path, paths, caption, parse_mode, caption_above, topic_id, reply_to_id, as_document, spoiler, voice, video_note, silent, schedule, effect }) => {
            if ((path === undefined) === (paths === undefined)) {
                return respond(Effect.fail(new InvalidInput({ detail: 'path 与 paths 要传且只传一个' })));
            }

            if (spoiler && as_document) {
                return respond(Effect.fail(new InvalidInput({ detail: '剧透遮罩不能用在按文件发送上，去掉 as_document 或 spoiler' })));
            }

            if (effect !== undefined && paths !== undefined) {
                return respond(Effect.fail(new InvalidInput({ detail: '相册不支持消息特效' })));
            }

            if (voice && video_note) {
                return respond(Effect.fail(new InvalidInput({ detail: 'voice 与 video_note 只能传一个' })));
            }

            const role: Role | undefined = voice ? 'voice' : video_note ? 'video_note' : undefined;
            const roleError = role === undefined ? undefined : roleArgsProblem(role, { paths: paths !== undefined, as_document, spoiler, caption: caption !== undefined && caption !== '' });

            if (roleError !== undefined) {
                return respond(Effect.fail(roleError));
            }

            const files = (paths ?? [path ?? '']).map(expandHome);
            const timing = scheduleParams(schedule);

            if (timing instanceof InvalidInput) {
                return respond(Effect.fail(timing));
            }

            const album = files.length > 1 ? albumProblem(files, as_document) : undefined;

            if (album !== undefined) {
                return respond(Effect.fail(album));
            }

            const results = await Promise.all(files.map((file) => prepareFile(file, { as_document, spoiler, ...(role === undefined ? {} : { role }) })));
            const failed = results.find((item): item is InvalidInput => item instanceof InvalidInput);

            if (failed !== undefined) {
                return respond(Effect.fail(failed));
            }

            const prepared = results.filter((item): item is Prepared => !(item instanceof InvalidInput));

            // 先用 Premium 的上限解析：html 标签错、超过 4096 字这类问题不需要联网就能报。
            const wide = caption === undefined || caption === '' ? undefined : prepareText(caption, parse_mode, PREMIUM_CAPTION_LIMIT);

            if (wide instanceof InvalidInput) {
                return respond(Effect.fail(wide));
            }

            return respond(
                withStyleWarnings(
                    withChat(context, 'write', chat, async (tg, peer) => {
                        const text = wide === undefined ? undefined : await checkedCaption(tg, caption ?? '', parse_mode, wide);
                        const target = await sendTarget(context, tg, peer, topic_id, reply_to_id);
                        // 交给 mtcute 的是流而不是路径：路径会原样成为对方看到的文件名，暴露本机目录。
                        const streams: ReadStream[] = [];

                        try {
                            const medias = prepared.map((item, index) => {
                                const stream = createReadStream(item.file);

                                streams.push(stream);

                                return toMedia(item, stream, { spoiler, caption: index === 0 ? text : undefined });
                            });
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
                    }, TRANSFER),
                    caption,
                ),
            );
        },
    );

    server.registerTool(
        'download_media',
        {
            description: `把一条消息里的文件下载到本机，返回保存路径。默认目录 ${context.downloads}，文件名前面加会话 id 和消息 id（不同频道的消息 id 会重复），目标文件已存在时在扩展名前加 (2)、(3)，不会覆盖；贴纸按实际格式存成 .webp、.tgs 或 .webm`,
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

                    const destination = await freePath(join(target, downloadName(message.chat.id, id, media)));

                    try {
                        await tg.downloadToFile(destination, media);

                        return { path: destination, size: (await stat(destination)).size };
                    } catch (error) {
                        // freePath 已占住这个文件名，下载失败时留下的空文件或半截文件要删掉，不然重试只会得到 name(2)、name(3)。
                        await rm(destination, { force: true });

                        throw error;
                    }
                }, TRANSFER),
            );
        },
    );
};

/** 按图片发的格式。HEIC 和 GIF 不在里面：Telegram 不把 HEIC 转成图片，GIF 按动画发。 */
export const IMAGE = new Set(['.jpg', '.jpeg', '.png', '.webp']);
export const VIDEO = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv']);
const STREAMABLE = new Set(['.mp4', '.mov', '.m4v']);
const AUDIO = new Set(['.mp3', '.m4a', '.flac', '.wav', '.aac']);

/** Telegram 对图片的上限是 10 MB，超过就只能按文件发。 */
export const PHOTO_MAX_BYTES = 10 * 1024 * 1024;

export type Role = 'voice' | 'video_note';
export type MediaKind = 'photo' | 'video' | 'animation' | 'audio' | 'document' | Role;

/**
 * mtcute 的 InputMedia.auto 一律上传成 inputMediaUploadedDocument，对方看到的是文件附件而不是大图，
 * 所以要按扩展名显式选图片、视频、动画或音频。role 是调用方明确要求的语音或圆形视频。
 */
export function mediaKind(file: string, as_document: boolean, role?: Role): MediaKind {
    const extension = extname(file).toLowerCase();

    if (as_document) {
        return 'document';
    }

    if (role !== undefined) {
        return role;
    }

    if (IMAGE.has(extension)) {
        return 'photo';
    }

    if (VIDEO.has(extension)) {
        return 'video';
    }

    if (extension === '.gif') {
        return 'animation';
    }

    return AUDIO.has(extension) ? 'audio' : 'document';
}

/** voice、video_note 和其他参数的搭配，发之前不联网就能判断。 */
export function roleArgsProblem(role: Role, args: Readonly<{ paths: boolean; as_document: boolean; spoiler: boolean; caption: boolean }>): InvalidInput | undefined {
    const name = role === 'voice' ? 'voice' : 'video_note';
    const problem = args.paths
        ? `${name} 只能发一个文件，不能和 paths 一起用`
        : args.as_document
          ? `${name} 不能和 as_document 一起用`
          : args.spoiler
            ? `${name} 不能打剧透遮罩`
            : role === 'video_note' && args.caption
              ? '圆形视频不能带说明文字，去掉 caption 或 video_note'
              : undefined;

    return problem === undefined ? undefined : new InvalidInput({ detail: problem });
}

/** 文件已读出的信息，toMedia 据此挑 InputMedia 并填元数据。info 为 null 表示没装 ffprobe 或读不出来。 */
export type Prepared = Readonly<{ file: string; kind: MediaKind; size: number; info: MediaInfo | null }>;

type PrepareOptions = Readonly<{ as_document: boolean; spoiler: boolean; role?: Role }>;

/** 读文件大小、用 ffprobe 取元数据，并在上传之前拒绝 Telegram 一定不收的文件。 */
export async function prepareFile(file: string, { as_document, spoiler, role }: PrepareOptions): Promise<Prepared | InvalidInput> {
    const unreadableReason = await unreadable(file);

    if (unreadableReason !== null) {
        return new InvalidInput({ detail: unreadableReason });
    }

    const kind = mediaKind(file, as_document, role);
    const size = (await stat(file)).size;
    const info = kind === 'document' ? null : await probeMedia(file);
    const problem = fileProblem(file, kind, size, info, spoiler);

    return problem ?? { file, kind, size, info };
}

/** 逐项检查，全是纯逻辑。info 为 null 时跳过需要元数据的检查，交给 Telegram 判断。 */
export function fileProblem(file: string, kind: MediaKind, size: number, info: MediaInfo | null, spoiler: boolean): InvalidInput | undefined {
    const extension = extname(file).toLowerCase();
    const reject = (detail: string) => new InvalidInput({ detail: `${detail}：${file}` });

    if (size === 0) {
        return reject('文件是空的');
    }

    if (spoiler && kind !== 'photo' && kind !== 'video') {
        return reject('剧透遮罩只能打在图片（jpg、png、webp）或视频上');
    }

    switch (kind) {
        case 'photo': {
            if (size > PHOTO_MAX_BYTES) {
                return reject('图片超过 10 MB，Telegram 只能按文件发，传 as_document: true 或先压缩');
            }

            const problem = info?.width === undefined || info.height === undefined ? undefined : photoProblem(info.width, info.height);

            return problem === undefined ? undefined : reject(`${problem}，Telegram 不收这样的图片，传 as_document: true 按文件发`);
        }
        case 'voice':
            if (!VOICE_FILES.has(extension)) {
                return reject('语音只支持 .ogg、.opus、.m4a 文件');
            }

            return info !== null && !info.hasAudio ? reject('这个文件里没有音频') : undefined;
        case 'video_note': {
            if (!VIDEO_NOTE_FILES.has(extension)) {
                return reject('圆形视频只支持 .mp4、.mov 文件');
            }

            if (info === null) {
                return undefined;
            }

            if (!info.hasVideo) {
                return reject('这个文件里没有视频');
            }

            if (info.width !== undefined && info.height !== undefined && info.width !== info.height) {
                return reject(`圆形视频必须是正方形，这个是 ${info.width}x${info.height}，先用视频工具裁成正方形`);
            }

            return info.duration !== undefined && info.duration > VIDEO_NOTE_MAX_SECONDS ? reject(`圆形视频最长 ${VIDEO_NOTE_MAX_SECONDS} 秒，这个有 ${Math.round(info.duration)} 秒`) : undefined;
        }
        default:
            return undefined;
    }
}

const opt = <K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } => (value === undefined ? {} : ({ [key]: value } as { [P in K]?: V }));

/** 音频时长在协议里是整数秒，视频是小数；不到 1 秒的算 1 秒，免得显示 0:00。 */
const wholeSeconds = (value: number | undefined): number | undefined => (value === undefined ? undefined : Math.max(1, Math.round(value)));

/** 部分格式 mtcute 靠文件头猜不准（ogg 里装的 opus 可能被当成视频），语音这种必须对的明确写出。 */
const MIME: Readonly<Record<string, string>> = { '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.m4a': 'audio/mp4' };

type MediaOptions = Readonly<{ spoiler: boolean; caption: InputText | undefined }>;

export function toMedia({ file, kind, size, info }: Prepared, stream: ReadStream, { spoiler, caption }: MediaOptions): InputMediaLike {
    // 只给文件名不给路径，对方看不到本机目录；mtcute 也靠扩展名判断图片格式。fileSize 让 mtcute 不用把整个流读进内存，也能正确选择大文件上传。
    const extension = extname(file).toLowerCase();
    const params = { fileName: basename(file), fileSize: size, ...opt('caption', caption) };
    const dimensions = { ...opt('width', info?.width), ...opt('height', info?.height), ...opt('duration', info?.duration) };

    switch (kind) {
        case 'photo':
            return InputMedia.photo(stream, { ...params, spoiler });
        case 'video':
            return InputMedia.video(stream, { ...params, ...dimensions, spoiler, supportsStreaming: STREAMABLE.has(extension) });
        case 'video_note':
            return InputMedia.video(stream, { ...params, ...dimensions, isRound: true, supportsStreaming: true });
        case 'animation':
            return InputMedia.animation(stream, { ...params, ...dimensions });
        case 'audio':
            return InputMedia.audio(stream, { ...params, ...opt('duration', wholeSeconds(info?.duration)), ...opt('title', info?.title), ...opt('performer', info?.performer) });
        case 'voice':
            return InputMedia.voice(stream, { ...params, ...opt('fileMime', MIME[extension]), ...opt('duration', wholeSeconds(info?.duration)) });
        case 'document':
            return InputMedia.document(stream, params);
    }
}

export type BuildOptions = Readonly<{ as_document?: boolean; spoiler?: boolean; role?: Role; caption?: InputText }>;

/**
 * 给其他工具（比如 edit_message 换媒体）复用：和 send_file 同一套选类型、读元数据和校验。
 * 文件有问题时抛 InvalidInput，调用方要在 finally 里调用 cleanup 关掉读文件的流。
 * 不检查 role 与 caption 等参数搭配，那是 roleArgsProblem 的事。
 */
export async function buildMedia(file: string, options: BuildOptions = {}): Promise<{ media: InputMediaLike; cleanup: () => void }> {
    const { as_document = false, spoiler = false, role, caption } = options;
    const path = expandHome(file);
    const prepared = await prepareFile(path, { as_document, spoiler, ...(role === undefined ? {} : { role }) });

    if (prepared instanceof InvalidInput) {
        throw prepared;
    }

    const stream = createReadStream(path);

    return { media: toMedia(prepared, stream, { spoiler, caption }), cleanup: () => stream.destroy() };
}

/** Telegram 的相册只能是图片和视频混排、全是音频或全是文件三种之一。 */
export function albumProblem(files: readonly string[], as_document: boolean): InvalidInput | undefined {
    const group = (kind: MediaKind) => (kind === 'photo' || kind === 'video' ? 'visual' : kind);
    const groups = new Set(files.map((file) => group(mediaKind(file, as_document))));

    if (groups.has('animation')) {
        return new InvalidInput({ detail: 'GIF 不能放进相册，单独发，或传 as_document: true 全部按文件发' });
    }

    return groups.size > 1 ? new InvalidInput({ detail: '相册里图片视频、音频、其他文件不能混在一起；全部按文件发就传 as_document: true' }) : undefined;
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


const STICKER_EXTENSIONS: Readonly<Record<string, string>> = { static: '.webp', animated: '.tgs', video: '.webm' };
const EXTENSIONS: Readonly<Record<string, string>> = { photo: '.jpg', voice: '.ogg', video: '.mp4', audio: '.mp3' };

/** 会话 id、消息 id 都进文件名：频道和超级群各有自己的 id 序列，只用消息 id 会撞名。 */
export function downloadName(chatId: number, id: string, media: NonNullable<MessageMedia>): string {
    const prefix = `${chatId}_${id}`;
    const named = 'fileName' in media && media.fileName !== null && media.fileName !== '' ? basename(media.fileName) : null;

    if (media.type === 'sticker') {
        const extension = STICKER_EXTENSIONS[media.sourceType] ?? '.webp';

        // 贴纸的原始文件名没有可靠的扩展名，按实际类型改成对应的。
        return `${prefix}_${named === null ? 'sticker' : named.slice(0, named.length - extname(named).length) || 'sticker'}${extension}`;
    }

    return named === null ? `${prefix}${EXTENSIONS[media.type] ?? ''}` : `${prefix}_${named}`;
}

/**
 * 目标文件已存在时在扩展名前加 (2)、(3)，不覆盖已有的文件。
 * 选中的名字当场用独占方式建好空文件占住（reserve 返回 false 表示已被占），同时发起的两次下载不会选到同一个名字。
 */
export async function freePath(path: string, reserve: (candidate: string) => Promise<boolean> = reserveFile): Promise<string> {
    const extension = extname(path);
    const stem = join(dirname(path), basename(path, extension));

    for (let attempt = 1; attempt < 10_000; attempt++) {
        const candidate = attempt === 1 ? path : `${stem}(${attempt})${extension}`;

        if (await reserve(candidate)) {
            return candidate;
        }
    }

    throw new InvalidInput({ detail: `下载目录里同名文件太多：${path}` });
}

/** 用 wx 建空文件：文件已存在时失败，不会截断别人的文件。 */
async function reserveFile(path: string): Promise<boolean> {
    try {
        await (await open(path, 'wx')).close();

        return true;
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
            return false;
        }

        throw error;
    }
}
