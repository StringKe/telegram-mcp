import { Dialog, getMarkedPeerId, Long, type ChatPermissions, type Message, type Peer, type PeerSender, type tl } from '@mtcute/bun';

import { toMarkup, type MarkupView } from './markup.ts';

export type PeerView = Readonly<{ id: string; type: string; name: string; username: string | null }>;

export type PollView = Readonly<{
    question: string;
    answers: readonly Readonly<{ text: string; voters: number; chosen: boolean }>[];
    total_voters: number;
    is_closed: boolean;
    is_quiz: boolean;
    is_public: boolean;
    multiple_choice: boolean;
}>;

/** 按媒体种类给能读出的字段，没有的字段整个省略；早于这些字段入库的事件只有前四个。 */
export type MediaView = Readonly<{
    type: string;
    file_name: string | null;
    mime_type: string | null;
    file_size: number | null;
    /** 骰子类动画表情的结果，只有 type 为 dice 时有。 */
    dice?: Readonly<{ emoji: string; value: number }>;
    /** photo、video、sticker 的像素尺寸。 */
    width?: number;
    height?: number;
    /** video、video_note、animation、audio、voice 的时长（秒）。 */
    duration?: number;
    /** photo、video 是否带剧透遮罩。 */
    has_spoiler?: boolean;
    /** audio 的曲名与演唱者；webpage 的页面标题。 */
    title?: string | null;
    performer?: string | null;
    /** sticker 对应的 emoji。 */
    emoji?: string;
    /** webpage 的链接、描述与站点名。 */
    url?: string;
    description?: string | null;
    site_name?: string | null;
    poll?: PollView;
    contact?: Readonly<{ phone_number: string; first_name: string; last_name: string; user_id: string | null }>;
    /** location、live_location、venue 的坐标。 */
    location?: Readonly<{ latitude: number; longitude: number }>;
    /** venue 的名称与地址。 */
    venue?: Readonly<{ title: string; address: string }>;
}>;

type ActionField = 'title' | 'user_id' | 'inviter_id' | 'chat_id' | 'duration' | 'period_seconds' | 'closed' | 'hidden' | 'emoji' | 'amount' | 'currency' | 'domain' | 'score' | 'count' | 'text';

/** 服务消息（有人加入、改名、置顶、话题关闭等）：type 是 mtcute 的动作名，description 是一句中文描述，其余是这个动作的关键字段。 */
export type ActionView = Readonly<{ type: string; description: string; user_ids?: readonly string[] } & Partial<Record<ActionField, string | number | boolean>>>;

export type ForwardView = Readonly<{
    from: string;
    from_id: string | null;
    date: string;
    from_message_id: string | null;
    /** 原帖所在的会话 id：频道帖子转发时是那个频道，转到收藏夹时是原会话；其余是 null。早于这个字段入库的事件没有它。 */
    from_chat_id?: string | null;
}>;

export type MessageView = Readonly<{
    id: string;
    chat_id: string;
    date: string;
    edited: boolean;
    edit_date: string | null;
    outgoing: boolean;
    /** Telegram 的 mentioned 标记：@了本人，或回复的是本人的消息。早于这个字段入库的事件没有它。 */
    mentions_me?: boolean;
    sender: PeerView;
    text: string;
    /** 回复的是本会话里的哪条消息；话题里的普通消息（不是真回复）与回复别的会话的消息都是 null。 */
    reply_to_id: string | null;
    /** 回复的是别的会话里的消息时，那个会话的 id（此时 reply_to_id 是 null）。 */
    reply_to_chat_id?: string;
    /** 论坛话题群里消息所在话题的根消息 id，只是发在话题里时等于 reply_to_id。早于这个字段入库的事件没有它。 */
    thread_id?: string | null;
    /** 开了话题的群里消息所在的话题 id，General 话题是 "1"；不是话题群为 null。早于这个字段入库的事件没有它。 */
    topic_id?: string | null;
    forward: ForwardView | null;
    media: MediaView | null;
    /** 服务消息的动作；普通消息没有这个字段。 */
    action?: ActionView;
    /** 相册里的消息共用一个 grouped_id。 */
    grouped_id?: string;
    /** 经内联机器人发出的消息，这是那个机器人。 */
    via_bot?: PeerView;
    /** 频道帖子的浏览数与转发数，拿得到时才有。 */
    views?: number;
    forwards?: number;
    /** 按钮（内联键盘、回复键盘）；没有键盘时整个字段省略。键盘可能已被机器人改过，按之前重新读这条消息。 */
    markup?: MarkupView;
    /** 还没发出的定时消息：id 属于定时消息队列，用 list_scheduled、delete_scheduled 管理，不能拿去 edit_message 或 delete_messages。 */
    scheduled?: true;
}>;

const PREVIEW_LENGTH = 200;

export function peerType(peer: Peer): string {
    if (peer.type === 'user') {
        return peer.isBot ? 'bot' : 'private';
    }

    return peer.chatType === 'gigagroup' ? 'supergroup' : peer.chatType;
}

export function toPeer(peer: Peer): PeerView {
    return { id: String(peer.id), type: peerType(peer), name: peer.displayName, username: peer.username };
}

export function toMessage(message: Message): MessageView {
    const reply = replyOf(message);
    const thread = message.replyToMessage?.threadId ?? null;
    const action = toAction(message);
    const markup = toMarkup(message);
    const groupedId = message.groupedId;
    const viaBot = safely(() => message.viaBot);
    const views = message.views;
    const forwards = message.forwards;

    return {
        id: String(message.id),
        chat_id: String(message.chat.id),
        date: message.date.toISOString(),
        edited: message.editDate !== null,
        edit_date: message.editDate?.toISOString() ?? null,
        outgoing: message.isOutgoing,
        mentions_me: message.isMention,
        sender: toPeer(message.sender),
        text: message.text,
        reply_to_id: reply.id,
        ...(reply.chatId === undefined ? {} : { reply_to_chat_id: reply.chatId }),
        thread_id: thread === null ? null : String(thread),
        topic_id: topicOf(message, thread),
        forward: toForward(message),
        media: toMedia(message),
        ...(action === undefined ? {} : { action }),
        ...(groupedId === null || groupedId === undefined ? {} : { grouped_id: String(groupedId) }),
        ...(viaBot === null || viaBot === undefined ? {} : { via_bot: toPeer(viaBot) }),
        ...(views === null || views === undefined ? {} : { views }),
        ...(forwards === null || forwards === undefined ? {} : { forwards }),
        ...(markup === undefined ? {} : { markup }),
        ...(message.isScheduled ? { scheduled: true as const } : {}),
    };
}

/** 一条消息里某个附带信息解析失败，不该拖垮整页。 */
function safely<A>(read: () => A): A | undefined {
    try {
        return read();
    } catch {
        return undefined;
    }
}

/**
 * 只有回复本会话里的一条消息才有 reply_to_id。回复别的会话的消息时 id 属于那个会话，改给 reply_to_chat_id；
 * 话题里的普通消息在协议里也带着指向话题根的回复头（没有 reply_to_top_id，或指回话题根自己），不算回复。
 */
export function replyOf(message: Message): Readonly<{ id: string | null; chatId?: string }> {
    const info = message.replyToMessage;

    if (info === null || info.id === null) {
        return { id: null };
    }

    if (info.origin === 'other_chat') {
        const peer = info.raw.replyToPeerId;

        return peer === undefined ? { id: null } : { id: null, chatId: String(getMarkedPeerId(peer)) };
    }

    const top = info.raw.replyToTopId;

    if (info.isForumTopic && (top === undefined || top === info.id)) {
        return { id: null };
    }

    return { id: String(info.id) };
}

function toForward(message: Message): ForwardView | null {
    const forward = message.forward;

    if (forward === null) {
        return null;
    }

    const sender = safely(() => forward.sender);
    const post = forward.raw.channelPost ?? forward.fromMessageId;
    const saved = safely(() => forward.fromChat());
    const fromChat = saved ?? (post !== null && post !== undefined && sender !== undefined && sender.type === 'chat' ? sender : null);

    return {
        from: sender?.displayName ?? 'unknown',
        from_id: sender === undefined ? null : senderId(sender),
        date: forward.date.toISOString(),
        from_message_id: post === null || post === undefined ? null : String(post),
        from_chat_id: fromChat === null ? null : String(fromChat.id),
    };
}

export const GENERAL_TOPIC = '1';

/** 不是话题消息的都在 General，它们的 thread 是回复串的根而不是话题；建话题的那条服务消息自己就是话题根。 */
function topicOf(message: Message, thread: number | null): string | null {
    if (message.chat.type !== 'chat' || !message.chat.isForum) {
        return null;
    }

    if (message.isTopicMessage && thread !== null) {
        return String(thread);
    }

    return message.action?.type === 'topic_created' ? String(message.id) : GENERAL_TOPIC;
}

function senderId(sender: PeerSender): string | null {
    return sender.type === 'anonymous' ? null : String(sender.id);
}

function toMedia(message: Message): MediaView | null {
    const media = message.media;

    if (media === null) {
        return null;
    }

    return {
        type: media.type === 'video' ? (media.isRound ? 'video_note' : media.isAnimation ? 'animation' : 'video') : media.type,
        file_name: 'fileName' in media ? media.fileName : null,
        mime_type: 'mimeType' in media ? media.mimeType : null,
        file_size: 'fileSize' in media ? (media.fileSize ?? null) : null,
        ...(safely(() => mediaDetails(media)) ?? {}),
    };
}

type MediaDetails = Partial<Omit<MediaView, 'type' | 'file_name' | 'mime_type' | 'file_size'>>;

function mediaDetails(media: NonNullable<Message['media']>): MediaDetails {
    switch (media.type) {
        case 'dice':
            return { dice: { emoji: media.emoji, value: media.value } };
        case 'photo':
            return { width: media.width, height: media.height, has_spoiler: media.hasSpoiler };
        case 'video':
            return { width: media.width, height: media.height, duration: media.duration, has_spoiler: media.hasSpoiler };
        case 'audio':
            return { duration: media.duration, title: media.title, performer: media.performer };
        case 'voice':
            return { duration: media.duration };
        case 'sticker':
            return { emoji: media.emoji, width: media.width, height: media.height };
        case 'webpage': {
            const page = media.preview;

            return { url: page.url, title: page.title, description: page.description, site_name: page.siteName };
        }
        case 'poll':
            return {
                poll: {
                    question: media.question,
                    answers: media.answers.map((answer) => ({ text: answer.text, voters: answer.voters, chosen: answer.chosen })),
                    total_voters: media.voters,
                    is_closed: media.isClosed,
                    is_quiz: media.isQuiz,
                    is_public: media.isPublic,
                    multiple_choice: media.isMultiple,
                },
            };
        case 'contact':
            return { contact: { phone_number: media.phoneNumber, first_name: media.firstName, last_name: media.lastName, user_id: media.userId === 0 ? null : String(media.userId) } };
        case 'location':
        case 'live_location':
            return { location: { latitude: media.latitude, longitude: media.longitude } };
        case 'venue':
            return { location: { latitude: media.location.latitude, longitude: media.location.longitude }, venue: { title: media.title, address: media.address } };
        default:
            return {};
    }
}

function toAction(message: Message): ActionView | undefined {
    const action = safely(() => message.action);

    return action === null || action === undefined ? undefined : describeAction(action);
}

type Action = NonNullable<Message['action']>;

/** 一条服务消息的动作变成 type、关键字段与一句中文描述；没专门写的动作只给 type。 */
export function describeAction(action: Action): ActionView {
    const type = action.type;

    switch (action.type) {
        case 'chat_created':
            return { type, description: `创建了群「${action.title}」`, title: action.title, user_ids: action.users.map(String) };
        case 'channel_created':
            return { type, description: `创建了频道或超级群「${action.title}」`, title: action.title };
        case 'chat_migrate_to':
            return { type, description: '这个群升级成了超级群', chat_id: String(action.id) };
        case 'channel_migrate_from':
            return { type, description: `由普通群「${action.title}」升级而来`, title: action.title, chat_id: String(action.id) };
        case 'message_pinned':
            return { type, description: '置顶了一条消息（就是这条消息回复的那条）' };
        case 'history_cleared':
            return { type, description: '清空了聊天记录' };
        case 'game_score':
            return { type, description: `在游戏里得了 ${action.score} 分`, score: action.score };
        case 'contact_joined':
            return { type, description: '加入了 Telegram' };
        case 'title_changed':
            return { type, description: `把名称改成了「${action.title}」`, title: action.title };
        case 'photo_changed':
            return { type, description: '更换了头像' };
        case 'photo_deleted':
            return { type, description: '删除了头像' };
        case 'users_added':
            return { type, description: `添加了 ${action.users.length} 位成员`, user_ids: action.users.map(String) };
        case 'user_left':
            return { type, description: '退出了群' };
        case 'user_removed':
            return { type, description: `移出了成员 ${action.user}`, user_id: String(action.user) };
        case 'user_joined_link':
            return { type, description: '通过邀请链接加入', inviter_id: String(action.inviter) };
        case 'user_joined_approved':
            return { type, description: '入群申请获批后加入' };
        case 'user_joined_community':
            return { type, description: '通过社群加入' };
        case 'payment_received':
            return { type, description: `收到一笔付款 ${String(action.amount)}（${action.currency} 的最小单位）`, amount: String(action.amount), currency: action.currency };
        case 'payment_sent':
            return { type, description: `付了一笔款 ${String(action.amount)}（${action.currency} 的最小单位）`, amount: String(action.amount), currency: action.currency };
        case 'call':
            return { type, description: `${action.isVideo ? '视频通话' : '语音通话'}，时长 ${action.duration} 秒`, duration: action.duration };
        case 'screenshot_taken':
            return { type, description: '截了屏' };
        case 'bot_allowed':
            return action.domain === undefined ? { type, description: '允许了机器人给自己发消息' } : { type, description: `授权了在 ${action.domain} 登录`, domain: action.domain };
        case 'group_call_started':
            return { type, description: '开始了语音聊天' };
        case 'group_call_ended':
            return { type, description: `结束了语音聊天，时长 ${action.duration} 秒`, duration: action.duration };
        case 'group_call_scheduled':
            return { type, description: `预约了 ${action.date.toISOString()} 的语音聊天` };
        case 'group_call_invite':
            return { type, description: `邀请 ${action.userIds.length} 人加入语音聊天`, user_ids: action.userIds.map(String) };
        case 'ttl_changed':
            return { type, description: action.period === 0 ? '关闭了消息自动删除' : `把消息自动删除时间设为 ${action.period} 秒`, period_seconds: action.period };
        case 'topic_created':
            return { type, description: `创建了话题「${action.title}」`, title: action.title };
        case 'topic_edited': {
            const parts = [
                ...(action.title === undefined ? [] : [`改名为「${action.title}」`]),
                ...(action.closed === undefined ? [] : [action.closed ? '关闭了话题' : '重新打开了话题']),
                ...(action.hidden === undefined ? [] : [action.hidden ? '隐藏了 General 话题' : '显示了 General 话题']),
                ...(action.iconCustomEmoji === undefined ? [] : ['更换了话题图标']),
            ];

            return {
                type,
                description: parts.length === 0 ? '修改了话题' : parts.join('，'),
                ...(action.title === undefined ? {} : { title: action.title }),
                ...(action.closed === undefined ? {} : { closed: action.closed }),
                ...(action.hidden === undefined ? {} : { hidden: action.hidden }),
            };
        }
        case 'custom':
            return { type, description: action.action, text: action.action };
        case 'theme_changed':
            return { type, description: `把聊天主题改成了 ${action.emoji}`, emoji: action.emoji };
        case 'no_forwards_toggle':
            return { type, description: action.newValue ? '开启了内容保护（禁止转发与保存）' : '关闭了内容保护' };
        case 'boost_apply':
            return { type, description: `为群助推了 ${action.count} 次`, count: action.count };
        case 'giveaway_started':
            return { type, description: '开始了一场抽奖' };
        case 'giveaway_ended':
            return { type, description: `抽奖结束，${action.winners} 位中奖者`, count: action.winners };
        case 'webview_sent':
            return { type, description: `通过网页应用发送了数据（按钮「${action.text}」）`, text: action.text };
        case 'webview_received':
            return { type, description: `收到网页应用的数据（按钮「${action.text}」）`, text: action.text };
        default:
            return { type, description: `服务消息：${type}` };
    }
}

/** can_* 是「允许」语义，和 Telegram bannedRights 的「禁止」相反；没有限制信息时是 null。 */
export function permissionsView(permissions: ChatPermissions | null): Readonly<Record<string, boolean>> | null {
    if (permissions === null) {
        return null;
    }

    return {
        can_send_messages: permissions.canSendMessages,
        can_send_text: permissions.canSendText,
        can_send_media: permissions.canSendMedia,
        can_send_stickers: permissions.canSendStickers,
        can_send_gifs: permissions.canSendGifs,
        can_send_polls: permissions.canSendPolls,
        can_add_web_previews: permissions.canAddWebPreviews,
        can_invite_users: permissions.canInviteUsers,
        can_pin_messages: permissions.canPinMessages,
        can_change_info: permissions.canChangeInfo,
        can_manage_topics: permissions.canManageTopics,
    };
}

export type Folder = tl.RawDialogFilter | tl.RawDialogFilterChatlist;

export type DialogView = Readonly<{
    chat: PeerView;
    unread_count: number;
    is_pinned: boolean;
    is_muted: boolean;
    muted_until: string | null;
    is_archived: boolean;
    folder_ids: readonly string[];
    last_message: LastMessageView | null;
}>;

export type LastMessageView = Readonly<{ id: string; date: string; sender_name: string; outgoing: boolean; preview: string; media_type: string | null }>;

export const toLastMessage = (last: Message): LastMessageView => ({
    id: String(last.id),
    date: last.date.toISOString(),
    sender_name: last.sender.displayName,
    outgoing: last.isOutgoing,
    preview: preview(last.text === '' ? (toAction(last)?.description ?? '') : last.text),
    media_type: toMedia(last)?.type ?? null,
});

/** mtcute 的 isUnread 要求未读数大于 1，只有一条未读的会话会被它漏掉。 */
export const hasUnread = (dialog: Dialog): boolean => dialog.unreadCount > 0 || dialog.isManuallyUnread;

export const isFolder =(filter: tl.TypeDialogFilter): filter is Folder => filter._ !== 'dialogFilterDefault';

export type FolderMatcher = Readonly<{ id: string; matches: (dialog: Dialog) => boolean; isPinned: (dialog: Dialog) => boolean }>;

const isSelfPeer = (peer: tl.TypeInputPeer): boolean => peer._ === 'inputPeerSelf';

/**
 * 「收藏夹」在文件夹里是 inputPeerSelf，mtcute 的 filterFolder 遇到它会抛错，先摘出来单独判断。
 * 排除已读也自己判：filterFolder 用的 isUnread 会把只有一条未读的会话当成已读。
 */
export function folderMatcher(folder: Folder): FolderMatcher {
    const others = (peers: readonly tl.TypeInputPeer[]) => peers.filter((peer) => !isSelfPeer(peer));
    const listed = new Set([...others(folder.pinnedPeers), ...others(folder.includePeers)].map((peer) => getMarkedPeerId(peer)));
    const pinnedIds = new Set(others(folder.pinnedPeers).map((peer) => getMarkedPeerId(peer)));
    const selfPinned = folder.pinnedPeers.some(isSelfPeer);
    const selfIncluded = folder.pinnedPeers.some(isSelfPeer) || folder.includePeers.some(isSelfPeer);
    const selfExcluded = folder._ === 'dialogFilter' && folder.excludePeers.some(isSelfPeer);
    const excludeRead = folder._ === 'dialogFilter' && folder.excludeRead === true;
    const rest = Dialog.filterFolder(
        folder._ === 'dialogFilter'
            ? { ...folder, excludeRead: false, pinnedPeers: [], includePeers: [], excludePeers: others(folder.excludePeers) }
            : { ...folder, pinnedPeers: [], includePeers: [] },
        false,
    );

    return {
        id: String(folder.id),
        matches: (dialog) => {
            if (dialog.peer.type === 'user' && dialog.peer.isSelf && (selfIncluded || selfExcluded)) {
                return selfIncluded;
            }

            if (listed.has(dialog.peer.id)) {
                return true;
            }

            return rest(dialog) && !(excludeRead && !hasUnread(dialog));
        },
        isPinned: (dialog) => pinnedIds.has(dialog.peer.id) || (selfPinned && dialog.peer.type === 'user' && dialog.peer.isSelf),
    };
}

export const folderMatchers = (filters: readonly tl.TypeDialogFilter[]): FolderMatcher[] => filters.filter(isFolder).map(folderMatcher);

/**
 * 按 id 或名称找文件夹。id 可以是数字，也可以是 list_folders 给的数字字符串；
 * 0 是「全部会话」，返回 'all'；找不到返回 null。
 */
export function findFolder(filters: readonly tl.TypeDialogFilter[], folder: string | number): Folder | 'all' | null {
    const id = typeof folder === 'number' ? folder : /^\d+$/.test(folder.trim()) ? Number(folder.trim()) : null;

    if (id === 0) {
        return 'all';
    }

    return filters.filter(isFolder).find((filter) => (id !== null && filter.id === id) || filter.title.text === folder) ?? null;
}

/** pinned 不传时用会话在主列表里的置顶状态；按文件夹列时传文件夹自己的置顶状态。 */
export function toDialog(dialog: Dialog, folders: readonly FolderMatcher[], pinned: boolean = dialog.isPinned): DialogView {
    const last = dialog.lastMessage;
    const mutedUntil = dialog.raw.notifySettings.muteUntil ?? 0;

    return {
        chat: toPeer(dialog.peer),
        unread_count: dialog.unreadCount,
        is_pinned: pinned,
        is_muted: dialog.isMuted === true,
        muted_until: mutedUntil * 1000 > Date.now() ? new Date(mutedUntil * 1000).toISOString() : null,
        is_archived: dialog.isArchived,
        folder_ids: folders.filter((folder) => folder.matches(dialog)).map((folder) => folder.id),
        last_message: last === null ? null : toLastMessage(last),
    };
}

function preview(text: string): string {
    return text.length > PREVIEW_LENGTH ? `${text.slice(0, PREVIEW_LENGTH)}...` : text;
}

/** 翻页多取一条，用来判断后面还有没有；Telegram 单次最多给 100 条。 */
export const fetchSize = (limit: number): number => Math.min(limit + 1, 100);

export type Page<T> = Readonly<{ items: T[]; hasMore: boolean }>;

/** 从新到旧的一页：raw 已是从新到旧，取前 limit 条；取回的条数达到请求数就说明后面可能还有。 */
export function pageBefore<T>(raw: readonly T[], limit: number, requested: number): Page<T> {
    return { items: raw.slice(0, limit), hasMore: raw.length >= requested };
}

/**
 * 从 afterId 往后的一页，从旧到新：只留 id 在 (afterId, beforeId) 之间的，取最旧的 limit 条。
 * 服务端给的窗口可能带上 afterId 自己或更新的一端，所以本地再筛一遍并按 id 排序。
 */
export function pageAfter<T extends { id: number }>(raw: readonly T[], afterId: number, beforeId: number | undefined, limit: number, requested: number): Page<T> {
    const items = raw.filter((message) => message.id > afterId && (beforeId === undefined || message.id < beforeId)).toSorted((left, right) => left.id - right.id);
    const reachedBefore = beforeId !== undefined && raw.some((message) => message.id >= beforeId);
    // 新消息不足一页时，服务端会把窗口压到最新一端，用 afterId 及更旧的消息补满；窗口里出现它们，说明已经追到末尾。
    const clamped = raw.some((message) => message.id <= afterId);

    return { items: items.slice(0, limit), hasMore: items.length > limit || (!clamped && raw.length >= requested && !reachedBefore) };
}

export type GlobalSearchPaging = Readonly<{ has_more: boolean; next_cursor?: string; note?: string }>;

/**
 * 全局搜索一页的翻页字段。取满一页才可能还有；游标编不出来（最后一条所在会话是 min 会话，没有 accessHash）时
 * 不能谎称没有更多，has_more 仍为 true，另给 note 说明为什么没有 next_cursor。
 */
export function globalSearchPaging(count: number, limit: number, next: SearchOffset | undefined): GlobalSearchPaging {
    if (count < limit) {
        return { has_more: false };
    }

    const cursor = next === undefined ? null : encodeCursor(next);

    return cursor === null ? { has_more: true, note: '后面可能还有命中，但这一页最后一条所在的会话缺少访问凭据，编不出翻页游标；换更具体的关键词，或带 chat 只搜单个会话后用 before_id 翻页' } : { has_more: true, next_cursor: cursor };
}

export type SearchOffset = Readonly<{ rate: number; peer: tl.TypeInputPeer; id: number }>;

/**
 * 全局搜索的翻页游标：rate.消息 id.会话种类.会话 id.accessHash，是上一页最后一条的位置。
 * 带着 accessHash，下一页不用依赖本机缓存里有没有这个会话。认不得的会话种类编不出游标，返回 null。
 */
export function encodeCursor(offset: SearchOffset): string | null {
    const peer = offset.peer;
    const tail = ((): string | null => {
        switch (peer._) {
            case 'inputPeerEmpty':
                return 'e..';
            case 'inputPeerSelf':
                return 's..';
            case 'inputPeerChat':
                return `c.${peer.chatId}.`;
            case 'inputPeerUser':
                return `u.${peer.userId}.${peer.accessHash.toString()}`;
            case 'inputPeerChannel':
                return `h.${peer.channelId}.${peer.accessHash.toString()}`;
            default:
                return null;
        }
    })();

    return tail === null ? null : `${offset.rate}.${offset.id}.${tail}`;
}

export function decodeCursor(text: string): SearchOffset | null {
    const match = /^(\d+)\.(\d+)\.([esuch])\.(\d*)\.(-?\d*)$/.exec(text);

    if (match === null) {
        return null;
    }

    const [, rate, id, kind, peerId, hash] = match;
    const base = { rate: Number(rate), id: Number(id) };

    switch (kind) {
        case 'e':
            return { ...base, peer: { _: 'inputPeerEmpty' } };
        case 's':
            return { ...base, peer: { _: 'inputPeerSelf' } };
        case 'c':
            return peerId === '' ? null : { ...base, peer: { _: 'inputPeerChat', chatId: Number(peerId) } };
        case 'u':
            return peerId === '' || hash === '' ? null : { ...base, peer: { _: 'inputPeerUser', userId: Number(peerId), accessHash: Long.fromString(hash ?? '0') } };
        default:
            return peerId === '' || hash === '' ? null : { ...base, peer: { _: 'inputPeerChannel', channelId: Number(peerId), accessHash: Long.fromString(hash ?? '0') } };
    }
}
