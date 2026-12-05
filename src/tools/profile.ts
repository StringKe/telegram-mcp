import { createReadStream } from 'node:fs';
import { extname } from 'node:path';
import { tl, type InputPeerLike, type TelegramClient, type User } from '@mtcute/bun';
import { Effect } from 'effect';
import { z } from 'zod';

import { classifyStep, InvalidInput, isSessionGone, PartiallyApplied } from '../errors.ts';
import { toPeer } from '../format.ts';
import { TRANSFER } from '../client.ts';
import { chatArg, respond, withChat, type Register } from './common.ts';
import { expandHome, unreadable } from './files.ts';

export type Step = Readonly<{ fields: readonly string[]; run: () => Promise<boolean> }>;

export type StepsOutcome = { changed: string[]; unchanged: string[] };

/** Telegram 对「新值和旧值一样」回的错误，当成没变化而不是失败。 */
const NOT_MODIFIED: ReadonlySet<string> = new Set(['CHAT_NOT_MODIFIED', 'CHAT_ABOUT_NOT_MODIFIED', 'USERNAME_NOT_MODIFIED']);

/** 按顺序一步步改；run 返回 false 或 Telegram 说没变化时记为 unchanged。中途失败时把已生效的字段带进错误，会话失效的错误原样抛出好让 daemon 下线。 */
export async function applySteps(steps: readonly Step[]): Promise<StepsOutcome> {
    const outcome: StepsOutcome = { changed: [], unchanged: [] };

    for (const step of steps) {
        try {
            (await step.run() ? outcome.changed : outcome.unchanged).push(...step.fields);
        } catch (error) {
            if (tl.RpcError.is(error) && NOT_MODIFIED.has(error.text)) {
                outcome.unchanged.push(...step.fields);
                continue;
            }

            if (outcome.changed.length === 0 || isSessionGone(error)) {
                throw error;
            }

            throw new PartiallyApplied(outcome.changed, step.fields.join('、'), classifyStep(error, 'write'));
        }
    }

    return outcome;
}

/** 去掉开头的 @；空串表示去掉用户名。 */
export const usernameArg = z
    .string()
    .regex(/^$|^@?[A-Za-z][A-Za-z0-9_]{3,30}[A-Za-z0-9]$/, '用户名 5 到 32 位，字母开头，只含字母、数字和下划线，不以下划线结尾')
    .transform((value) => value.replace(/^@/, ''));

const photoArg = z.string().min(1).describe('新头像：本机图片的绝对路径，可用 ~/ 开头；.mp4 按动态头像上传（方形，最长 10 秒）');

const removePhotoArg = z.boolean().default(false);

type PhotoUpload = Readonly<{ type: 'photo' | 'video'; file: string }>;

/** 在连 Telegram 之前检查头像参数：二者只能选一个，文件要可读。 */
async function photoPlan(photo: string | undefined, remove: boolean): Promise<PhotoUpload | null | InvalidInput> {
    if (photo === undefined) {
        return null;
    }

    if (remove) {
        return new InvalidInput({ detail: 'photo 与 remove_photo 只能传一个' });
    }

    const file = expandHome(photo);
    const problem = await unreadable(file);

    if (problem !== null) {
        return new InvalidInput({ detail: problem });
    }

    return { type: extname(file).toLowerCase() === '.mp4' ? 'video' : 'photo', file };
}

/** 交给 mtcute 的是流而不是路径字符串，免得字符串被当成 file id 或 URL。 */
async function withUpload<A>(upload: PhotoUpload, run: (media: ReturnType<typeof createReadStream>) => Promise<A>): Promise<A> {
    const stream = createReadStream(upload.file);

    try {
        return await run(stream);
    } finally {
        stream.destroy();
    }
}

/** 能设公开用户名的会话类型。 */
const PUBLIC_CAPABLE: ReadonlySet<string> = new Set(['supergroup', 'channel', 'gigagroup']);

const nothingToChange = (): InvalidInput => new InvalidInput({ detail: '至少传一个要改的字段' });

export const registerProfileTools: Register = (server, context) => {
    server.registerTool(
        'update_chat_profile',
        {
            description:
                '修改群、超级群或频道的资料：名称、简介、公开用户名（t.me 链接）、头像。只传要改的字段，需要对应的管理员权限。改动所有成员都看得到，调用前必须先跟用户确认改成什么；去掉公开用户名会让群或频道变成私有，旧用户名可能被别人抢注。改自己的资料用 update_my_profile',
            inputSchema: z.object({
                chat: chatArg,
                title: z.string().trim().min(1).max(128).optional().describe('新名称，1 到 128 字'),
                description: z.string().max(255).optional().describe('新简介，最多 255 字，空串清空'),
                username: usernameArg.optional().describe('新公开用户名（不带 @ 也行），空串去掉用户名变成私有；只有超级群和频道能设'),
                photo: photoArg.optional(),
                remove_photo: removePhotoArg.describe('删除现在的头像'),
            }),
        },
        async ({ chat, title, description, username, photo, remove_photo }) => {
            const upload = await photoPlan(photo, remove_photo);

            if (upload instanceof InvalidInput) {
                return respond(Effect.fail(upload));
            }

            if (title === undefined && description === undefined && username === undefined && upload === null && !remove_photo) {
                return respond(Effect.fail(nothingToChange()));
            }

            return respond(
                withChat(context, 'write', chat, async (tg, given) => {
                    const target = await tg.getPeer(given);

                    if (target.type === 'user') {
                        throw new InvalidInput({ detail: '这是个人账号，不是群或频道；改自己的资料用 update_my_profile' });
                    }

                    if (username !== undefined && !PUBLIC_CAPABLE.has(target.chatType)) {
                        throw new InvalidInput({ detail: target.chatType === 'group' ? '普通群不能设公开用户名，要先升级成超级群' : '这种会话不能设公开用户名，只有超级群和频道可以' });
                    }

                    // 后面一律用解析好的会话：改了用户名之后，按旧 @用户名 再找会找不到或找错。
                    const peer = target.inputPeer;

                    const steps: Step[] = [];

                    // 头像上传最容易失败，放在第一步：失败时别的字段还没动。
                    if (upload !== null) {
                        steps.push({ fields: ['photo'], run: () => withUpload(upload, async (media) => (await tg.setChatPhoto({ chatId: peer, type: upload.type, media }), true)) });
                    }

                    if (remove_photo) {
                        steps.push({ fields: ['photo'], run: async () => target.photo !== null && (await tg.deleteChatPhoto(peer), true) });
                    }

                    if (title !== undefined) {
                        steps.push({ fields: ['title'], run: async () => (await tg.setChatTitle(peer, title), true) });
                    }

                    if (description !== undefined) {
                        steps.push({ fields: ['description'], run: async () => (await tg.setChatDescription(peer, description), true) });
                    }

                    if (username !== undefined) {
                        steps.push({ fields: ['username'], run: async () => (await tg.setChatUsername(peer, username === '' ? null : username), true) });
                    }

                    return { ...(await applySteps(steps)), chat: await chatProfile(tg, peer) };
                }, upload === null ? {} : TRANSFER),
            );
        },
    );

    server.registerTool(
        'update_my_profile',
        {
            description:
                '修改当前登录账号自己的资料：名字、姓氏、个人简介、用户名、头像。只传要改的字段。改动所有人都看得到，调用前必须先跟用户确认改成什么；去掉或换掉用户名后旧用户名可能被别人抢注。remove_photo 只删最新的一张头像，之后显示的是上一张',
            inputSchema: z.object({
                first_name: z.string().trim().min(1).max(64).optional().describe('名字，1 到 64 字'),
                last_name: z.string().trim().max(64).optional().describe('姓氏，最多 64 字，空串清空'),
                bio: z.string().max(140).optional().describe('个人简介，普通账号最多 70 字，Premium 140 字，空串清空'),
                username: usernameArg.optional().describe('新用户名（不带 @ 也行），空串去掉用户名'),
                photo: photoArg.optional(),
                remove_photo: removePhotoArg.describe('删除最新的一张头像'),
            }),
        },
        async ({ first_name, last_name, bio, username, photo, remove_photo }) => {
            const upload = await photoPlan(photo, remove_photo);

            if (upload instanceof InvalidInput) {
                return respond(Effect.fail(upload));
            }

            const names = { ...(first_name === undefined ? {} : { firstName: first_name }), ...(last_name === undefined ? {} : { lastName: last_name }), ...(bio === undefined ? {} : { bio }) };
            const nameFields = [...(first_name === undefined ? [] : ['first_name']), ...(last_name === undefined ? [] : ['last_name']), ...(bio === undefined ? [] : ['bio'])];

            if (nameFields.length === 0 && username === undefined && upload === null && !remove_photo) {
                return respond(Effect.fail(nothingToChange()));
            }

            return respond(
                context.session.call('write', async (tg) => {
                    const steps: Step[] = [];
                    let latest: User | null = null;

                    if (upload !== null) {
                        steps.push({ fields: ['photo'], run: () => withUpload(upload, async (media) => (await tg.setMyProfilePhoto({ type: upload.type, media }), true)) });
                    }

                    if (remove_photo) {
                        steps.push({ fields: ['photo'], run: () => removeLatestPhoto(tg) });
                    }

                    if (nameFields.length > 0) {
                        // updateProfile 一次请求改完名字、姓氏和简介，要么都生效要么都不生效。
                        steps.push({ fields: nameFields, run: async () => ((latest = await tg.updateProfile(names)), true) });
                    }

                    if (username !== undefined) {
                        steps.push({ fields: ['username'], run: async () => ((latest = await tg.setMyUsername(username === '' ? null : username)), true) });
                    }

                    try {
                        return { ...(await applySteps(steps)), me: await myProfile(tg) };
                    } finally {
                        // 中途失败时前面的改动也已生效，/health 里的账号名照样要更新。
                        if (latest !== null) {
                            context.session.refreshAccount(latest);
                        }
                    }
                }, upload === null ? {} : TRANSFER),
            );
        },
    );
};

async function removeLatestPhoto(tg: TelegramClient): Promise<boolean> {
    const [latest] = await tg.getProfilePhotos('me', { limit: 1 });

    if (latest === undefined) {
        return false;
    }

    await tg.deleteProfilePhotos(latest.inputPhoto);

    return true;
}

/** 改完后回读一次给出现状；回读失败不影响已经生效的改动，返回 null。 */
async function chatProfile(tg: TelegramClient, peer: InputPeerLike) {
    try {
        const chat = await tg.getFullChat(peer);

        return { ...toPeer(chat), description: chat.bio, has_photo: chat.photo !== null };
    } catch {
        return null;
    }
}

async function myProfile(tg: TelegramClient) {
    try {
        const me = await tg.getFullUser('me');

        return { ...toPeer(me), first_name: me.firstName, last_name: me.lastName, bio: me.bio, has_photo: me.photo !== null };
    } catch {
        return null;
    }
}
