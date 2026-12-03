import { Dialog, getMarkedPeerId, type Message, type Peer, type PeerSender, type tl } from '@mtcute/bun';

export type PeerView = Readonly<{ id: string; type: string; name: string; username: string | null }>;

export type MediaView = Readonly<{
    type: string;
    file_name: string | null;
    mime_type: string | null;
    file_size: number | null;
    /** 骰子类动画表情的结果，只有 type 为 dice 时有。 */
    dice?: Readonly<{ emoji: string; value: number }>;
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
    reply_to_id: string | null;
    /** 论坛话题群里消息所在话题的根消息 id，只是发在话题里时等于 reply_to_id。早于这个字段入库的事件没有它。 */
    thread_id?: string | null;
    /** 开了话题的群里消息所在的话题 id，General 话题是 "1"；不是话题群为 null。早于这个字段入库的事件没有它。 */
    topic_id?: string | null;
    forward: Readonly<{ from: string; from_id: string | null; date: string; from_message_id: string | null }> | null;
    media: MediaView | null;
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
    const forward = message.forward;
    const reply = message.replyToMessage?.id ?? null;
    const thread = message.replyToMessage?.threadId ?? null;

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
        reply_to_id: reply === null ? null : String(reply),
        thread_id: thread === null ? null : String(thread),
        topic_id: topicOf(message, thread),
        forward: forward === null ? null : { from: forward.sender.displayName, from_id: senderId(forward.sender), date: forward.date.toISOString(), from_message_id: forward.fromMessageId === null ? null : String(forward.fromMessageId) },
        media: toMedia(message),
        ...(message.isScheduled ? { scheduled: true as const } : {}),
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
        ...(media.type === 'dice' ? { dice: { emoji: media.emoji, value: media.value } } : {}),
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
    preview: preview(last.text),
    media_type: toMedia(last)?.type ?? null,
});

/** mtcute 的 isUnread 要求未读数大于 1，只有一条未读的会话会被它漏掉。 */
export const hasUnread = (dialog: Dialog): boolean => dialog.unreadCount > 0 || dialog.isManuallyUnread;

export const isFolder =(filter: tl.TypeDialogFilter): filter is Folder => filter._ !== 'dialogFilterDefault';

export type FolderMatcher = Readonly<{ id: string; matches: (dialog: Dialog) => boolean }>;

const isSelfPeer = (peer: tl.TypeInputPeer): boolean => peer._ === 'inputPeerSelf';

/**
 * 「收藏夹」在文件夹里是 inputPeerSelf，mtcute 的 filterFolder 遇到它会抛错，先摘出来单独判断。
 * 排除已读也自己判：filterFolder 用的 isUnread 会把只有一条未读的会话当成已读。
 */
export function folderMatcher(folder: Folder): FolderMatcher {
    const others = (peers: readonly tl.TypeInputPeer[]) => peers.filter((peer) => !isSelfPeer(peer));
    const listed = new Set([...others(folder.pinnedPeers), ...others(folder.includePeers)].map((peer) => getMarkedPeerId(peer)));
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
    };
}

export const folderMatchers = (filters: readonly tl.TypeDialogFilter[]): FolderMatcher[] => filters.filter(isFolder).map(folderMatcher);

export function toDialog(dialog: Dialog, folders: readonly FolderMatcher[]): DialogView {
    const last = dialog.lastMessage;
    const mutedUntil = dialog.raw.notifySettings.muteUntil ?? 0;

    return {
        chat: toPeer(dialog.peer),
        unread_count: dialog.unreadCount,
        is_pinned: dialog.isPinned,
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
