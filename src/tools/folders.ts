import { getMarkedPeerId, type TelegramClient, type tl } from '@mtcute/bun';
import { z } from 'zod';

import { InvalidInput } from '../errors.ts';
import { isFolder, type Folder } from '../format.ts';
import { chatsArg, respond, withChats, type Register, type ToolContext } from './common.ts';

type RuleName = 'contacts' | 'non_contacts' | 'groups' | 'channels' | 'bots' | 'exclude_muted' | 'exclude_read' | 'exclude_archived';

type RuleKey = 'contacts' | 'nonContacts' | 'groups' | 'broadcasts' | 'bots' | 'excludeMuted' | 'excludeRead' | 'excludeArchived';

type Rules = { readonly [K in RuleName]?: boolean | undefined };

const RULES: readonly (readonly [RuleName, RuleKey, 'include' | 'exclude'])[] = [
    ['contacts', 'contacts', 'include'],
    ['non_contacts', 'nonContacts', 'include'],
    ['groups', 'groups', 'include'],
    ['channels', 'broadcasts', 'include'],
    ['bots', 'bots', 'include'],
    ['exclude_muted', 'excludeMuted', 'exclude'],
    ['exclude_read', 'excludeRead', 'exclude'],
    ['exclude_archived', 'excludeArchived', 'exclude'],
];

const FIRST_FOLDER_ID = 2;
const LAST_FOLDER_ID = 255;

const folderIdArg = z.string().regex(/^\d+$/, '文件夹 id 是数字字符串').describe('文件夹 id（字符串，来自 list_folders）');

const rulesShape = {
    contacts: z.boolean().optional().describe('包含全部联系人'),
    non_contacts: z.boolean().optional().describe('包含全部非联系人'),
    groups: z.boolean().optional().describe('包含全部群'),
    channels: z.boolean().optional().describe('包含全部频道'),
    bots: z.boolean().optional().describe('包含全部机器人'),
    exclude_muted: z.boolean().optional().describe('排除已静音的会话'),
    exclude_read: z.boolean().optional().describe('排除已读的会话'),
    exclude_archived: z.boolean().optional().describe('排除已归档的会话'),
};

const titleArg = z.string().min(1).max(12).describe('文件夹名称，最多 12 个字');
const emojiArg = z.string().min(1).optional().describe('文件夹图标，一个 emoji');

export const peerId = (peer: tl.TypeInputPeer): string => (peer._ === 'inputPeerSelf' ? 'me' : String(getMarkedPeerId(peer)));

function toFolder(folder: Folder) {
    const plain = folder._ === 'dialogFilter' ? folder : null;

    return {
        id: String(folder.id),
        title: folder.title.text,
        emoji: folder.emoticon ?? null,
        is_shared: folder._ === 'dialogFilterChatlist',
        pinned_chats: folder.pinnedPeers.map(peerId),
        include_chats: folder.includePeers.map(peerId),
        exclude_chats: plain?.excludePeers.map(peerId) ?? [],
        rules: Object.fromEntries(RULES.map(([name, key]) => [name, plain?.[key] === true])),
    };
}

function ruleFields(rules: Rules): Partial<Record<RuleKey, boolean>> {
    const fields: Partial<Record<RuleKey, boolean>> = {};

    for (const [name, key] of RULES) {
        const value = rules[name];

        if (value !== undefined) {
            fields[key] = value;
        }
    }

    return fields;
}

const merge = (peers: readonly tl.TypeInputPeer[], extra: readonly tl.TypeInputPeer[]): tl.TypeInputPeer[] => [...peers, ...extra.filter((peer) => !peers.some((existing) => peerId(existing) === peerId(peer)))];

const without = (peers: readonly tl.TypeInputPeer[], removed: readonly tl.TypeInputPeer[]): tl.TypeInputPeer[] => peers.filter((peer) => !removed.some((gone) => peerId(gone) === peerId(peer)));

async function findFolder(tg: TelegramClient, id: string): Promise<Folder> {
    const folder = (await tg.getFolders()).filters.filter(isFolder).find((candidate) => String(candidate.id) === id);

    if (folder === undefined) {
        throw new InvalidInput({ detail: `没有 id 为 ${id} 的文件夹，先用 list_folders 查看` });
    }

    return folder;
}

/** 普通与共享文件夹共用一套 id，mtcute 自己算新 id 时只看普通文件夹，会撞上共享文件夹。 */
async function nextFolderId(tg: TelegramClient): Promise<number> {
    const id = Math.max(FIRST_FOLDER_ID - 1, ...(await tg.getFolders()).filters.filter(isFolder).map((folder) => folder.id)) + 1;

    if (id > LAST_FOLDER_ID) {
        throw new InvalidInput({ detail: '文件夹 id 已用到上限，先删掉不用的文件夹' });
    }

    return id;
}

/** 几组会话一次解析成 InputPeer，按各组长度切回去。 */
function withPeerGroups<A>(context: ToolContext, groups: readonly (readonly string[])[], run: (tg: TelegramClient, peers: tl.TypeInputPeer[][]) => Promise<A>) {
    return withChats(context, 'write', groups.flat(), async (tg, flat) => {
        const resolved = await Promise.all(flat.map((peer) => tg.resolvePeer(peer)));
        let offset = 0;

        return run(
            tg,
            groups.map((group) => {
                offset += group.length;

                return resolved.slice(offset - group.length, offset);
            }),
        );
    });
}

export const registerFolderTools: Register = (server, context) => {
    server.registerTool(
        'list_folders',
        {
            description:
                '聊天文件夹（Telegram 的会话分组）。每个有 id、名称、emoji 图标、置顶的会话、包含的会话、排除的会话（会话给 id，名称用 list_dialogs 或 get_chat 查）、按类型的包含规则（rules：contacts 联系人、non_contacts 非联系人、groups 群、channels 频道、bots 机器人、exclude_muted 排除静音、exclude_read 排除已读、exclude_archived 排除归档）、是否经链接共享的文件夹（is_shared）',
            inputSchema: z.object({}),
        },
        async () => respond(context.session.call('read', async (tg) => ({ folders: (await tg.getFolders()).filters.filter(isFolder).map(toFolder) }))),
    );

    server.registerTool(
        'create_folder',
        {
            description: '新建聊天文件夹，返回新文件夹。至少要包含一个会话或打开一种类型规则',
            inputSchema: z.object({
                title: titleArg,
                emoji: emojiArg,
                include_chats: chatsArg.default([]).describe('包含的会话'),
                exclude_chats: chatsArg.default([]).describe('排除的会话'),
                pinned_chats: chatsArg.default([]).describe('在文件夹里置顶的会话'),
                ...rulesShape,
            }),
        },
        async ({ title, emoji, include_chats, exclude_chats, pinned_chats, ...rules }) =>
            respond(
                withPeerGroups(context, [include_chats, exclude_chats, pinned_chats], async (tg, [includePeers = [], excludePeers = [], pinnedPeers = []]) =>
                    toFolder(await tg.createFolder({ id: await nextFolderId(tg), title: { _: 'textWithEntities', text: title, entities: [] }, ...(emoji === undefined ? {} : { emoticon: emoji }), includePeers, excludePeers, pinnedPeers, ...ruleFields(rules) })),
                ),
            ),
    );

    server.registerTool(
        'update_folder',
        {
            description:
                '修改聊天文件夹，返回改后的文件夹。只改传了的字段；include_chats、exclude_chats、pinned_chats 是整组替换；add_chats 把会话加进文件夹（同时移出排除列表），remove_chats 把会话从包含与置顶里移出，文件夹开着类型规则时同时加进排除列表。共享文件夹（is_shared）不能在这里改',
            inputSchema: z.object({
                id: folderIdArg,
                title: titleArg.optional(),
                emoji: emojiArg,
                include_chats: chatsArg.optional().describe('包含的会话（整组替换）'),
                exclude_chats: chatsArg.optional().describe('排除的会话（整组替换）'),
                pinned_chats: chatsArg.optional().describe('置顶的会话（整组替换）'),
                add_chats: chatsArg.default([]).describe('加进文件夹的会话'),
                remove_chats: chatsArg.default([]).describe('移出文件夹的会话'),
                ...rulesShape,
            }),
        },
        async ({ id, title, emoji, include_chats, exclude_chats, pinned_chats, add_chats, remove_chats, ...rules }) =>
            respond(
                withPeerGroups(context, [include_chats ?? [], exclude_chats ?? [], pinned_chats ?? [], add_chats, remove_chats], async (tg, [include = [], exclude = [], pinned = [], added = [], removed = []]) => {
                    const folder = await findFolder(tg, id);

                    if (folder._ !== 'dialogFilter') {
                        throw new InvalidInput({ detail: '这是经链接共享的文件夹，只能在 Telegram 客户端里改' });
                    }

                    const next = { ...folder, ...ruleFields(rules) };
                    const byType = RULES.some(([, key, role]) => role === 'include' && next[key] === true);
                    const includePeers = without(merge(include_chats === undefined ? folder.includePeers : include, added), removed);
                    const excludePeers = merge(without(exclude_chats === undefined ? folder.excludePeers : exclude, added), byType ? removed : []);
                    const pinnedPeers = without(pinned_chats === undefined ? folder.pinnedPeers : pinned, removed);

                    return toFolder(
                        await tg.editFolder({
                            folder,
                            modification: {
                                ...ruleFields(rules),
                                ...(title === undefined ? {} : { title: { _: 'textWithEntities', text: title, entities: [] } }),
                                ...(emoji === undefined ? {} : { emoticon: emoji }),
                                includePeers,
                                excludePeers,
                                pinnedPeers,
                            },
                        }),
                    );
                }),
            ),
    );

    server.registerTool('delete_folder', { description: '删除聊天文件夹。只删分组，里面的会话不受影响；共享文件夹删除后也不会退出其中的群和频道', inputSchema: z.object({ id: folderIdArg }) }, async ({ id }) =>
        respond(
            context.session.call('write', async (tg) => {
                const folder = await findFolder(tg, id);

                if (folder._ === 'dialogFilterChatlist') {
                    tg.handleClientUpdate(await tg.call({ _: 'chatlists.leaveChatlist', chatlist: { _: 'inputChatlistDialogFilter', filterId: folder.id }, peers: [] }));
                } else {
                    await tg.deleteFolder(folder.id);
                }

                return { ok: true, deleted_id: id };
            }),
        ),
    );

    server.registerTool(
        'reorder_folders',
        {
            description: '调整文件夹的顺序。ids 按新顺序列出文件夹 id，"0" 代表「全部会话」页；没列出的文件夹排在后面',
            inputSchema: z.object({ ids: z.array(z.string().regex(/^\d+$/)).min(1).max(100).describe('文件夹 id（字符串），按新顺序') }),
        },
        async ({ ids }) =>
            respond(
                context.session.call('write', async (tg) => {
                    await tg.setFoldersOrder(ids.map(Number));

                    return { ok: true, order: ids };
                }),
            ),
    );
};
