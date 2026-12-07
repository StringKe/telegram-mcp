import { type InputPeerLike, type InputText, type Message, type TelegramClient } from '@mtcute/bun';
import { Effect } from 'effect';
import { z } from 'zod';

import { parseChat, resolveChat } from '../chat.ts';
import { TRANSFER } from '../client.ts';
import { classifyStep, InvalidInput, PartiallyApplied } from '../errors.ts';
import { EDIT_STYLE_POINTER, STYLE_POINTER } from '../instructions.ts';
import { sendPlace } from '../recent-sends.ts';
import { prepareText, replaceInText, SOURCE_LIMIT, type Replacement } from '../rich-text.ts';
import { chatArg, messageIdArg, messageIdsArg, parseModeArg, respond, toId, topicIdArg, withChat, withStyleWarnings, withTopics, type Register } from './common.ts';
import { buildMedia, CAPTION_LIMIT, expandHome, prepareFile, PREMIUM_CAPTION_LIMIT, renderedLength } from './files.ts';
import { copyBatches, effectId, forwardOptions, forwardScheduleArg, keepLineBreaksArg, lineBreakProblem, replyProblem, scheduleArg, scheduleParams, silentArg, uncopyable } from './send-options.ts';
import { sendTarget } from './topics.ts';

const replacementsArg = z
    .array(z.object({ find: z.string().min(1).describe('原消息里要换掉的文字或链接地址'), replace: z.string().describe('换成什么，空串表示删掉') }))
    .min(1)
    .max(20);

export const registerWriteTools: Register = (server, context) => {
    server.registerTool(
        'send_message',
        {
            description:
                '以本人账号发一条文本消息，返回发出的消息。对方看到的就是本人发的，发之前确认内容与会话。富文本用 parse_mode（粗体、链接、引用、剧透、会员表情等）。开了话题的群里传 topic_id 发到这个话题；同时传 reply_to_id 时回复那条消息，它必须在这个话题里。传 quote_offset 指定引用的是原文里的第几处。传 comment_to（频道帖的 id，chat 是那个频道）会把消息发成这条帖子下的评论，评论落在频道绑定的讨论群里，返回的是讨论群里的那条消息。传 schedule 时成为定时消息，到点才发，返回的消息带 scheduled: true，用 list_scheduled、delete_scheduled 管理。' + STYLE_POINTER + '；60 秒内同一会话发同样的内容（不少于 15 字）会被拒，要改用 edit_message',
            inputSchema: z.object({
                chat: chatArg,
                text: z.string().min(1).max(SOURCE_LIMIT).describe('消息文本，去掉格式标记后最多 4096 字'),
                topic_id: topicIdArg.optional().describe('发到这个话题'),
                reply_to_id: messageIdArg.optional().describe('回复这条消息'),
                quote: z.string().min(1).max(1024).optional().describe('回复时引用对方原文里的一段，必须和原文一字不差；要同时传 reply_to_id'),
                quote_offset: z.number().int().min(0).optional().describe('引用的那段在原文里的起始位置（从 0 数的字符偏移），原文里同一段文字出现多次时用来指定哪一处；要同时传 quote'),
                comment_to: messageIdArg.optional().describe('在这条频道帖下发评论（chat 是频道，需要频道开了评论）；不能和 reply_to_id、topic_id、quote 一起传'),
                parse_mode: parseModeArg,
                keep_line_breaks: keepLineBreaksArg,
                silent: silentArg,
                link_preview: z.boolean().default(true).describe('是否显示链接预览'),
                link_preview_above: z.boolean().default(false).describe('链接预览显示在文字上方'),
                schedule: scheduleArg.optional(),
                effect: z.string().min(1).optional().describe('消息特效，传对应的 emoji（如 🎉 👍 ❤️ 🔥 💩 👎），只能用在私聊里'),
            }),
        },
        async ({ chat, text, topic_id, reply_to_id, quote, quote_offset, comment_to, parse_mode, keep_line_breaks, silent, link_preview, link_preview_above, schedule, effect }) => {
            const timing = scheduleParams(schedule);

            if (timing instanceof InvalidInput) {
                return respond(Effect.fail(timing));
            }

            const problem = lineBreakProblem(text, keep_line_breaks) ?? replyProblem({ reply_to_id, topic_id, quote, quote_offset, comment_to });

            if (problem !== undefined) {
                return respond(Effect.fail(problem));
            }

            const content = prepareText(text, parse_mode);

            if (content instanceof InvalidInput) {
                return respond(Effect.fail(content));
            }

            const claim = schedule === undefined ? context.recent.claim(chat, sendPlace(topic_id, reply_to_id, comment_to), text) : undefined;

            if (claim?.duplicate === true) {
                return respond(Effect.fail(new InvalidInput({ detail: '60 秒内已发过同样的内容，要改就用 edit_message' })));
            }

            const release = claim?.duplicate === false ? claim.release : undefined;

            return respond(
                withStyleWarnings(
                    Effect.tapError(
                        withChat(context, 'write', chat, async (tg, peer) => {
                            const target = await sendTarget(context, tg, peer, topic_id, reply_to_id);
                            const sent = await tg.sendText(peer, content, {
                                silent,
                                disableWebPreview: !link_preview,
                                invertMedia: link_preview_above,
                                ...target,
                                ...timing,
                                ...(quote === undefined ? {} : { quote: { text: quote } }),
                                ...(quote_offset === undefined ? {} : { quoteOffset: quote_offset }),
                                ...(comment_to === undefined ? {} : { commentTo: toId(comment_to) }),
                                ...(effect === undefined ? {} : { effect: await effectId(tg, effect) }),
                            });
                            const [view] = await withTopics(context, tg, [sent]);

                            return view;
                        }),
                        (error) => Effect.sync(() => (error._tag === 'OutcomeUnknown' ? undefined : release?.())),
                    ),
                    text,
                ),
            );
        },
    );

    server.registerTool(
        'edit_message',
        {
            description:
                '改一条自己发的已发出消息的文本，或媒体消息的说明文字，返回改后的消息；还没发出的定时消息不能用它改。两种改法二选一：text 整条换成新内容（格式按 parse_mode）；replace 只把原消息里的指定文字或链接地址换掉，其余文字、emoji、换行和格式原样保留，改旧帖里的链接用这个。传 path 会把媒体消息的图片、视频或文件换成本机文件（消息 id、浏览数、回应保留），这时 text 或 replace 改的是说明文字，都不传则说明文字保持原样；文本消息不能换成媒体，相册里的某一条可以单独换。' + EDIT_STYLE_POINTER,
            inputSchema: z.object({
                chat: chatArg,
                id: messageIdArg,
                text: z.string().min(1).max(SOURCE_LIMIT).optional().describe('新的完整文本，去掉格式标记后最多 4096 字（媒体说明普通账号 1024 字）'),
                replace: replacementsArg.optional().describe('逐项替换：正文里每处 find 都换成 replace，链接背后的地址里出现的也换；find 一处都没有时报错'),
                parse_mode: parseModeArg.describe('text 的格式，replace 时不用'),
                keep_line_breaks: keepLineBreaksArg,
                link_preview: z.boolean().optional().describe('是否显示链接预览；不传时 text 改法显示，replace 改法保持原样'),
                link_preview_above: z.boolean().optional().describe('链接预览或媒体显示在文字上方；不传时保持原样'),
                path: z.string().min(1).optional().describe('换成这个本机文件，绝对路径，可用 ~/ 开头；类型按扩展名选，规则同 send_file；只能用在媒体消息上'),
                as_document: z.boolean().default(false).describe('path 按文件发送，不压缩；没传 path 时无效'),
                spoiler: z.boolean().default(false).describe('path 的图片或视频打上剧透遮罩；不能和 as_document 一起用，没传 path 时无效'),
            }),
        },
        async ({ chat, id, text, replace, parse_mode, keep_line_breaks, link_preview, link_preview_above, path, as_document, spoiler }) => {
            if (path === undefined ? (text === undefined) === (replace === undefined) : text !== undefined && replace !== undefined) {
                return respond(Effect.fail(new InvalidInput({ detail: path === undefined ? 'text 与 replace 要传且只传一个' : 'text 与 replace 最多传一个' })));
            }

            if (path === undefined && (as_document || spoiler)) {
                return respond(Effect.fail(new InvalidInput({ detail: 'as_document 与 spoiler 要和 path 一起传' })));
            }

            if (spoiler && as_document) {
                return respond(Effect.fail(new InvalidInput({ detail: '剧透遮罩不能用在按文件发送上，去掉 as_document 或 spoiler' })));
            }

            const file = path === undefined ? undefined : expandHome(path);
            const checked = file === undefined ? undefined : await prepareFile(file, { as_document, spoiler });
            const fileProblem = checked instanceof InvalidInput ? checked : undefined;

            if (fileProblem !== undefined) {
                return respond(Effect.fail(fileProblem));
            }

            const problem = lineBreakProblem(text, keep_line_breaks);

            if (problem !== undefined) {
                return respond(Effect.fail(problem));
            }

            const content = text === undefined ? undefined : prepareText(text, parse_mode);

            if (content instanceof InvalidInput) {
                return respond(Effect.fail(content));
            }

            return respond(
                withStyleWarnings(
                    withChat(context, 'write', chat, async (tg, peer) => {
                        const original = await ownMessage(tg, peer, id);
                        // 只换媒体（没给 text 与 replace）时说明文字保持原样。
                        const next = content !== undefined ? { content, preview: true } : replace === undefined ? { content: original.textWithEntities, preview: original.media?.type === 'webpage' } : replacedText(original, replace);
                        const preview = link_preview ?? next.preview;
                        // 不传 invertMedia 时 Telegram 会把「预览在上方」清掉，所以默认带上原消息的设置。
                        const above = link_preview_above ?? original.invertMedia;

                        if (file === undefined) {
                            const [edited] = await withTopics(context, tg, [await tg.editMessage({ chatId: peer, message: toId(id), text: next.content, disableWebPreview: !preview, invertMedia: above })]);

                            return edited;
                        }

                        if (original.media === null || original.media.type === 'webpage') {
                            throw new InvalidInput({ detail: '这条消息不是媒体消息，不能换成媒体；删掉重发，或用 send_file 另发一条' });
                        }

                        await captionFits(tg, next.content);

                        // 与 send_file 同一套规则：按扩展名选类型、探测尺寸时长、检查图片上限。
                        const { media, cleanup } = await buildMedia(file, { as_document, spoiler, caption: next.content });

                        try {
                            const [edited] = await withTopics(context, tg, [await tg.editMessage({ chatId: peer, message: toId(id), media, invertMedia: above })]);

                            return edited;
                        } finally {
                            cleanup();
                        }
                    }, file === undefined ? {} : TRANSFER),
                    text,
                ),
            );
        },
    );

    server.registerTool(
        'list_scheduled',
        { description: '一个会话里还没发出的定时消息，按发送时刻先后排；每条的 date 是预定的发送时刻', inputSchema: z.object({ chat: chatArg }) },
        async ({ chat }) =>
            respond(
                withChat(context, 'read', chat, async (tg, peer) => {
                    const messages = (await tg.getAllScheduledMessages(peer)).toSorted((a, b) => a.date.getTime() - b.date.getTime());

                    return { messages: await withTopics(context, tg, messages) };
                }),
            ),
    );

    server.registerTool(
        'delete_scheduled',
        { description: '取消定时消息，id 来自 list_scheduled 或定时发送的返回值；调用前必须先得到用户确认', inputSchema: z.object({ chat: chatArg, ids: messageIdsArg }) },
        async ({ chat, ids }) =>
            respond(
                withChat(context, 'write', chat, async (tg, peer) => {
                    await tg.deleteScheduledMessages(peer, ids.map(toId));

                    return { deleted_ids: ids };
                }),
            ),
    );

    server.registerTool(
        'delete_messages',
        {
            description: '删除消息。revoke 为 true 时对所有人删除（默认），false 只从自己这边删。还没发出的定时消息用 delete_scheduled',
            inputSchema: z.object({ chat: chatArg, ids: messageIdsArg, revoke: z.boolean().default(true).describe('对所有人删除') }),
        },
        async ({ chat, ids, revoke }) =>
            respond(
                withChat(context, 'write', chat, async (tg, peer) => {
                    await tg.deleteMessagesById(peer, ids.map(toId), { revoke });

                    return { deleted_ids: ids };
                }),
            ),
    );

    server.registerTool(
        'forward_messages',
        {
            description:
                '把一个会话里的消息转发到另一个会话，返回目标会话里新产生的消息。默认带原作者署名并立刻通知；hide_author 去掉署名（不显示来源），hide_caption 连说明文字也去掉。目标是开了话题的群时传 topic_id 转进这个话题，不传进 General。silent 静默，schedule 定时（用 list_scheduled、delete_scheduled 管理）。要原样复制成新消息、不留转发标记，用 copy_messages',
            inputSchema: z.object({
                from_chat: chatArg.describe('来源会话'),
                ids: messageIdsArg,
                to_chat: chatArg.describe('目标会话'),
                topic_id: topicIdArg.optional().describe('目标群里的话题 id，转发进这个话题'),
                silent: silentArg,
                schedule: forwardScheduleArg.optional(),
                hide_author: z.boolean().default(false).describe('隐藏原作者署名，不显示消息来源'),
                hide_caption: z.boolean().default(false).describe('去掉媒体消息的说明文字，同时隐藏作者'),
            }),
        },
        async ({ from_chat, ids, to_chat, topic_id, silent, schedule, hide_author, hide_caption }) => {
            const source = parseChat(from_chat);

            if ('_tag' in source) {
                return respond(Effect.fail(source));
            }

            const options = forwardOptions({ silent, schedule, hide_author, hide_caption });

            if (options instanceof InvalidInput) {
                return respond(Effect.fail(options));
            }

            return respond(
                withChat(context, 'write', to_chat, async (tg, target) => {
                    const { threadId } = await sendTarget(context, tg, target, topic_id, undefined);
                    const forwarded = await tg.forwardMessagesById({
                        toChatId: target,
                        fromChatId: await resolveChat(tg, source),
                        messages: ids.map(toId),
                        ...options,
                        ...(threadId === undefined ? {} : { toThreadId: threadId }),
                    });

                    return { messages: await withTopics(context, tg, forwarded) };
                }),
            );
        },
    );

    server.registerTool(
        'copy_messages',
        {
            description:
                '把一个会话里的 1 到 100 条消息复制成目标会话里的新消息：内容相同，但没有「转发自」标记，看起来就是本人发的。按消息 id 从小到大发出；同一个相册的消息整组复制。复制的限制：带链接预览的消息只复制文字，预览由 Telegram 重新生成；带发票的消息、服务消息（入群、改名、置顶这类）不能复制。caption 只能用在单条带媒体的消息上，用来换掉原说明文字。目标是开了话题的群时传 topic_id；reply_to_id 回复目标会话里的消息。中途失败时已复制出去的不会撤回，错误里会列出已发出的批次。返回目标会话里新产生的消息',
            inputSchema: z.object({
                from_chat: chatArg.describe('来源会话'),
                ids: messageIdsArg,
                to_chat: chatArg.describe('目标会话'),
                topic_id: topicIdArg.optional().describe('目标群里的话题 id'),
                reply_to_id: messageIdArg.optional().describe('回复目标会话里的这条消息'),
                caption: z.string().min(1).max(SOURCE_LIMIT).optional().describe('新的说明文字，只用于单条带媒体的消息，会换掉原说明；格式按 parse_mode'),
                parse_mode: parseModeArg.describe('caption 的格式'),
                silent: silentArg,
                schedule: scheduleArg.optional(),
            }),
        },
        async ({ from_chat, ids, to_chat, topic_id, reply_to_id, caption, parse_mode, silent, schedule }) => {
            const source = parseChat(from_chat);

            if ('_tag' in source) {
                return respond(Effect.fail(source));
            }

            const timing = scheduleParams(schedule);

            if (timing instanceof InvalidInput) {
                return respond(Effect.fail(timing));
            }

            if (caption !== undefined && ids.length !== 1) {
                return respond(Effect.fail(new InvalidInput({ detail: 'caption 只能在复制单条消息时用' })));
            }

            const content = caption === undefined ? undefined : prepareText(caption, parse_mode);

            if (content instanceof InvalidInput) {
                return respond(Effect.fail(content));
            }

            const wanted = [...new Set(ids.map(toId))].toSorted((a, b) => a - b);

            return respond(
                withChat(context, 'write', to_chat, async (tg, peer) => {
                    const from = await resolveChat(tg, source);
                    const found = await tg.getMessages(from, wanted);
                    const missing = wanted.filter((_, index) => found[index] === null || found[index] === undefined);

                    if (missing.length > 0) {
                        throw new InvalidInput({ detail: `来源会话里没有这些 id 的消息：${missing.join('、')}` });
                    }

                    const messages = found.filter((message): message is Message => message !== null);
                    const blocked = messages.map(uncopyable).find((reason) => reason !== undefined);

                    if (blocked !== undefined) {
                        throw new InvalidInput({ detail: blocked });
                    }

                    if (content !== undefined && (messages[0]?.media === null || messages[0]?.media.type === 'webpage')) {
                        throw new InvalidInput({ detail: 'caption 只能用在带媒体的消息上，纯文字消息请用 send_message 重发' });
                    }

                    const target = await sendTarget(context, tg, peer, topic_id, reply_to_id);
                    const options = { silent, ...target, ...timing };
                    const sent: Message[] = [];

                    for (const batch of copyBatches(messages)) {
                        try {
                            if (batch.length > 1) {
                                sent.push(...(await tg.sendCopyGroup({ toChatId: peer, messages: batch, ...options })));
                            } else if (batch[0] !== undefined) {
                                sent.push(await tg.sendCopy({ toChatId: peer, message: batch[0], ...options, ...(content === undefined ? {} : { caption: content }) }));
                            }
                        } catch (error) {
                            if (sent.length === 0) {
                                throw error;
                            }

                            const done = messages.slice(0, messages.indexOf(batch[0] as Message)).map((message) => message.id);

                            throw new PartiallyApplied([`已复制消息 ${done.join('、')}`], `消息 ${batch.map((message) => message.id).join('、')}`, classifyStep(error, 'write'));
                        }
                    }

                    return { messages: await withTopics(context, tg, sent) };
                }),
            );
        },
    );

    server.registerTool('mark_read', { description: '把一个会话标成已读（含 @ 提及）', inputSchema: z.object({ chat: chatArg }) }, async ({ chat }) =>
        respond(
            withChat(context, 'write', chat, async (tg, peer) => {
                await tg.readHistory(peer, { clearMentions: true });

                return { ok: true };
            }),
        ),
    );

    server.registerTool(
        'send_reaction',
        { description: '给一条消息加表情回应，emoji 传空字符串表示撤掉自己的回应', inputSchema: z.object({ chat: chatArg, id: messageIdArg, emoji: z.string().describe('一个 emoji 字符') }) },
        async ({ chat, id, emoji }) =>
            respond(
                withChat(context, 'write', chat, async (tg, peer) => {
                    await tg.sendReaction({ chatId: peer, message: toId(id), emoji: emoji === '' ? null : emoji });

                    return { ok: true };
                }),
            ),
    );

    server.registerTool(
        'pin_message',
        { description: '置顶一条消息，unpin 为 true 时取消置顶', inputSchema: z.object({ chat: chatArg, id: messageIdArg, unpin: z.boolean().default(false).describe('取消置顶') }) },
        async ({ chat, id, unpin }) =>
            respond(
                withChat(context, 'write', chat, async (tg, peer) => {
                    await (unpin ? tg.unpinMessage({ chatId: peer, message: toId(id) }) : tg.pinMessage({ chatId: peer, message: toId(id) }));

                    return { ok: true, pinned: !unpin };
                }),
            ),
    );
};

async function ownMessage(tg: TelegramClient, peer: InputPeerLike, id: string): Promise<Message> {
    const [message] = await tg.getMessages(peer, [toId(id)]);

    if (message === null || message === undefined) {
        throw new InvalidInput({ detail: `这个会话里没有 id 为 ${id} 的消息` });
    }

    return message;
}

/** 换媒体的说明文字要在上传之前查完长度：普通账号 1024 字，Premium 4096 字，超了上传完才会被 Telegram 拒绝。 */
async function captionFits(tg: TelegramClient, caption: InputText): Promise<void> {
    const length = renderedLength(caption);

    if (length <= CAPTION_LIMIT) {
        return;
    }

    // 本地存的账号信息里 Premium 可能过期，超过 1024 字时才向 Telegram 确认一次。
    const premium = (await tg.storage.self.fetch())?.isPremium === true || (await tg.getMe()).isPremium;

    if (!premium || length > PREMIUM_CAPTION_LIMIT) {
        throw new InvalidInput({ detail: `说明文字 ${length} 字，超出上限：普通账号最多 ${CAPTION_LIMIT} 字，Premium 账号 ${PREMIUM_CAPTION_LIMIT} 字` });
    }
}

/** 在原消息的文字和格式上做替换；链接预览默认保持原来的状态。 */
function replacedText(message: Message, replacements: readonly Replacement[]): { content: InputText; preview: boolean } {
    const outcome = replaceInText(message.textWithEntities, replacements);

    if (outcome instanceof InvalidInput) {
        throw outcome;
    }

    return { content: outcome.text, preview: message.media?.type === 'webpage' };
}

