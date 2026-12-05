import { createReadStream, type ReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { InputMedia, type InputMediaLike, type TelegramClient, type tl } from '@mtcute/bun';
import { Effect } from 'effect';
import { z } from 'zod';

import { TRANSFER, type CallOptions } from '../client.ts';
import { InvalidInput } from '../errors.ts';
import { probeMedia, type MediaInfo } from '../probe.ts';
import { chatArg, messageIdArg, respond, topicIdArg, withChat, withTopics, type Register, type ToolContext } from './common.ts';
import { expandHome, unreadable } from './files.ts';
import { bareEmoji, scheduleArg, scheduleParams, silentArg } from './send-options.ts';
import { sendTarget } from './topics.ts';

const STICKER_FILES: ReadonlySet<string> = new Set(['.webp', '.tgs', '.webm']);

/**
 * 视频贴纸的限制：WebM 不超过 256 KB、不超过 3 秒、VP9 编码、不带音轨、一边正好 512 像素且另一边不超过 512。
 * info 为 null（没装 ffprobe 或读不出）时只查大小；info 里缺的项不查，交给 Telegram 判断。
 */
export function videoStickerProblem(size: number, info: MediaInfo | null): string | undefined {
    if (size > 256 * 1024) {
        return `视频贴纸不能超过 256 KB，这个有 ${Math.ceil(size / 1024)} KB`;
    }

    if (info === null) {
        return undefined;
    }

    if (info.duration !== undefined && info.duration > 3) {
        return `视频贴纸最长 3 秒，这个有 ${info.duration} 秒`;
    }

    if (info.videoCodec !== undefined && info.videoCodec !== 'vp9') {
        return `视频贴纸要用 VP9 编码，这个是 ${info.videoCodec}`;
    }

    if (info.hasAudio) {
        return '视频贴纸不能带音轨，先去掉音频';
    }

    const { width, height } = info;

    if (width !== undefined && height !== undefined && (Math.max(width, height) !== 512 || Math.min(width, height) > 512)) {
        return `视频贴纸的尺寸要有一边正好 512 像素、另一边不超过 512，这个是 ${width}x${height}`;
    }

    return undefined;
}

export const DICE = ['🎲', '🎯', '🏀', '⚽', '🎳', '🎰'] as const;

/** 贴纸包可以传短名，也可以传 t.me/addstickers/ 链接。 */
export function stickerSetName(value: string): string {
    return value.replace(/^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/addstickers\//i, '').replace(/[/?#].*$/, '');
}

const sendCommon = {
    chat: chatArg,
    topic_id: topicIdArg.optional().describe('发到这个话题'),
    reply_to_id: messageIdArg.optional().describe('回复这条消息'),
    silent: silentArg,
    schedule: scheduleArg.optional(),
};

type SendCommon = Readonly<{ chat: string; topic_id?: string | undefined; reply_to_id?: string | undefined; silent: boolean; schedule?: string | undefined }>;

/** 先校验定时参数，再解析会话、话题与回复目标，最后发一条媒体消息。 */
function sendOne(context: ToolContext, args: SendCommon, build: (tg: TelegramClient) => Promise<InputMediaLike>, cleanup: () => void = () => undefined, options: CallOptions = {}) {
    const timing = scheduleParams(args.schedule);

    if (timing instanceof InvalidInput) {
        return respond(Effect.fail(timing));
    }

    return respond(
        withChat(context, 'write', args.chat, async (tg, peer) => {
            try {
                const target = await sendTarget(context, tg, peer, args.topic_id, args.reply_to_id);
                const sent = await tg.sendMedia(peer, await build(tg), { silent: args.silent, ...target, ...timing });
                const [view] = await withTopics(context, tg, [sent]);

                return view;
            } finally {
                cleanup();
            }
        }, options),
    );
}

const graphemes = (text: string): string[] => [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].map((part) => bareEmoji(part.segment));

/** 先找主 emoji 正好是它的贴纸，再找对应 emoji 里有它的；按整个 emoji 比，❤️ 不会选中 ❤️‍🔥。 */
export function pickByEmoji<T extends Readonly<{ alt: string; emoji: string }>>(stickers: readonly T[], emoji: string): T | undefined {
    const wanted = bareEmoji(emoji);

    return stickers.find((sticker) => bareEmoji(sticker.alt) === wanted) ?? stickers.find((sticker) => graphemes(sticker.emoji).includes(wanted));
}

export const registerMediaTools: Register = (server, context) => {
    server.registerTool(
        'send_sticker',
        {
            description:
                '以本人账号发一张贴纸。两种来源二选一：path 是本机的贴纸文件（.webp 静态、.tgs 动画、.webm 视频贴纸）；set 是贴纸包短名或 t.me/addstickers/ 链接，再用 emoji 或 index 选一张。只传 set 时报错并列出这个包里每张贴纸的 index 与 emoji',
            inputSchema: z.object({
                ...sendCommon,
                path: z.string().min(1).optional().describe('本机贴纸文件的绝对路径，可用 ~/ 开头；.webp 静态、.tgs 动画或 .webm 视频'),
                set: z.string().min(1).optional().describe('贴纸包短名（如 HotCherry）或 https://t.me/addstickers/<短名>'),
                emoji: z.string().min(1).optional().describe('在贴纸包里选第一张对应这个 emoji 的贴纸'),
                index: z.number().int().min(0).optional().describe('在贴纸包里按序号选，从 0 开始'),
            }),
        },
        async (args) => {
            const { path, set, emoji, index } = args;

            if ((path === undefined) === (set === undefined)) {
                return respond(Effect.fail(new InvalidInput({ detail: 'path 与 set 要传且只传一个' })));
            }

            if (path !== undefined) {
                const file = expandHome(path);
                const extension = extname(file).toLowerCase();
                const problem = STICKER_FILES.has(extension) ? await unreadable(file) : `贴纸文件只支持 .webp（静态）、.tgs（动画）和 .webm（视频）：${file}`;

                if (problem !== null) {
                    return respond(Effect.fail(new InvalidInput({ detail: problem })));
                }

                const info = extension === '.webm' ? await probeMedia(file) : null;
                const size = (await stat(file)).size;
                const videoProblem = extension === '.webm' ? videoStickerProblem(size, info) : undefined;

                if (videoProblem !== undefined) {
                    return respond(Effect.fail(new InvalidInput({ detail: `${videoProblem}：${file}` })));
                }

                let stream: ReadStream | null = null;

                return sendOne(
                    context,
                    args,
                    async (tg) => {
                        stream = createReadStream(file);

                        const name = basename(file);

                        if (extension !== '.webm') {
                            return InputMedia.sticker(stream, { fileName: name, fileSize: size, isAnimated: extension === '.tgs' });
                        }

                        // mtcute 的贴纸一律标成 image/webp 或 tgsticker，视频贴纸要自己上传、写明 video/webm 和视频属性。
                        const uploaded = await tg.uploadFile({ file: stream, fileName: name, fileSize: size, fileMime: 'video/webm' });
                        const video: tl.TypeDocumentAttribute[] =
                            info?.width === undefined || info.height === undefined ? [] : [{ _: 'documentAttributeVideo', duration: info.duration ?? 0, w: info.width, h: info.height, supportsStreaming: true }];

                        return {
                            _: 'inputMediaUploadedDocument',
                            file: uploaded.inputFile,
                            mimeType: uploaded.mime,
                            attributes: [{ _: 'documentAttributeFilename', fileName: name }, { _: 'documentAttributeSticker', alt: '', stickerset: { _: 'inputStickerSetEmpty' } }, ...video],
                        };
                    },
                    () => stream?.destroy(),
                    TRANSFER,
                );
            }

            if (emoji !== undefined && index !== undefined) {
                return respond(Effect.fail(new InvalidInput({ detail: 'emoji 与 index 只传一个' })));
            }

            return sendOne(context, args, async (tg) => {
                const pack = await tg.getStickerSet({ _: 'inputStickerSetShortName', shortName: stickerSetName(set ?? '') });
                const stickers = pack.stickers;
                const picked = index !== undefined ? stickers[index] : emoji !== undefined ? pickByEmoji(stickers, emoji) : undefined;

                if (picked === undefined) {
                    const listing = stickers.map((sticker, position) => `${position} ${sticker.alt}`).join('，');

                    throw new InvalidInput({ detail: `${emoji === undefined && index === undefined ? '要用 emoji 或 index 选一张' : '这个包里没有对应的贴纸'}。「${pack.title}」共 ${stickers.length} 张：${listing}` });
                }

                return picked.sticker.inputDocument;
            });
        },
    );

    server.registerTool(
        'send_dice',
        {
            description: `以本人账号发一个随机动画表情，结果由 Telegram 随机给出，在返回消息的 media 里。可选：${DICE.join(' ')}（骰子、飞镖、篮球、足球、保龄球、老虎机）`,
            inputSchema: z.object({ ...sendCommon, emoji: z.enum(DICE).default('🎲').describe('哪一种，默认骰子') }),
        },
        async (args) => sendOne(context, args, async () => InputMedia.dice(args.emoji, {})),
    );

    server.registerTool(
        'send_poll',
        {
            description:
                '以本人账号在群或频道里发投票，个人账号不能在私聊里发。传 correct 时是测验（quiz）：只能单选，答错会显示 explanation。题目和选项都是纯文本',
            inputSchema: z.object({
                ...sendCommon,
                question: z.string().trim().min(1).max(255).describe('问题，最多 255 字'),
                options: z.array(z.string().trim().min(1).max(100)).min(2).max(12).describe('选项，2 到 12 个，每个最多 100 字'),
                multiple: z.boolean().default(false).describe('允许多选，测验不能多选'),
                anonymous: z.boolean().default(true).describe('匿名投票；false 时大家能看到谁投了什么，频道里只能匿名'),
                correct: z.number().int().min(0).optional().describe('测验的正确选项序号，从 0 开始'),
                explanation: z.string().max(200).optional().describe('测验答错时显示的解释，最多 200 字'),
                close_in_seconds: z.number().int().min(5).max(600).optional().describe('多少秒后自动结束，5 到 600'),
            }),
        },
        async (args) => {
            const { question, options, multiple, anonymous, correct, explanation, close_in_seconds } = args;
            const problem =
                correct !== undefined && correct >= options.length
                    ? `correct 是 ${correct}，但只有 ${options.length} 个选项`
                    : correct !== undefined && multiple
                      ? '测验不能多选'
                      : correct === undefined && explanation !== undefined
                        ? 'explanation 只用在测验里，要同时传 correct'
                        : new Set(options).size !== options.length
                          ? '选项不能重复'
                          : null;

            if (problem !== null) {
                return respond(Effect.fail(new InvalidInput({ detail: problem })));
            }

            const base = { question, answers: options, public: !anonymous, ...(close_in_seconds === undefined ? {} : { closePeriod: close_in_seconds }) };

            return sendOne(context, args, async () =>
                correct === undefined ? InputMedia.poll({ ...base, multiple }) : InputMedia.quiz({ ...base, correct, ...(explanation === undefined ? {} : { solution: explanation }) }),
            );
        },
    );
};
