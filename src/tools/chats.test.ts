import { describe, expect, test } from 'bun:test';
import { Chat, FullChat, Long, type tl } from '@mtcute/bun';

import { canSend, membersCountOf } from './chats.ts';

const rights = (extra: Partial<tl.RawChatBannedRights> = {}): tl.RawChatBannedRights => ({ _: 'chatBannedRights', untilDate: 0, ...extra });

function supergroup(extra: Partial<tl.RawChannel> = {}): Chat {
    return new Chat({ _: 'channel', id: 600, accessHash: Long.ZERO, title: '群', date: 0, photo: { _: 'chatPhotoEmpty' }, megagroup: true, ...extra });
}

describe('can_send_messages', () => {
    test('没有任何限制可以发', () => {
        expect(canSend(supergroup())).toBe(true);
    });

    test('群默认禁言，成员个人限制只是不能发贴纸时，仍然不能发', () => {
        expect(canSend(supergroup({ defaultBannedRights: rights({ sendMessages: true }), bannedRights: rights({ sendStickers: true }) }))).toBe(false);
    });

    test('只禁纯文本（sendPlain）也算不能发文字', () => {
        expect(canSend(supergroup({ defaultBannedRights: rights({ sendPlain: true }) }))).toBe(false);
        expect(canSend(supergroup({ bannedRights: rights({ sendPlain: true }) }))).toBe(false);
    });

    test('管理员不受默认限制；退群的不能发；频道要有发帖权', () => {
        expect(canSend(supergroup({ defaultBannedRights: rights({ sendMessages: true }), adminRights: { _: 'chatAdminRights' } }))).toBe(true);
        expect(canSend(supergroup({ left: true }))).toBe(false);
        expect(canSend(supergroup({ megagroup: false, broadcast: true }))).toBe(false);
        expect(canSend(supergroup({ megagroup: false, broadcast: true, adminRights: { _: 'chatAdminRights', postMessages: true } }))).toBe(true);
    });
});

describe('成员数', () => {
    const full = (chat: tl.TypeChat, fullChat: tl.TypeChatFull) => new FullChat({ _: 'messages.chatFull', fullChat, chats: [chat], users: [] } as unknown as tl.messages.RawChatFull);

    test('普通群数 full.participants，不再是 0', () => {
        const group: tl.RawChat = { _: 'chat', id: 9, title: '小群', photo: { _: 'chatPhotoEmpty' }, participantsCount: 3, date: 0, version: 1 };
        const fullGroup = {
            _: 'chatFull',
            id: 9,
            about: '',
            participants: { _: 'chatParticipants', chatId: 9, version: 1, participants: [{ _: 'chatParticipantCreator', userId: 1 }, { _: 'chatParticipant', userId: 2, inviterId: 1, date: 0 }] },
            notifySettings: { _: 'peerNotifySettings' },
        } as unknown as tl.RawChatFull;

        expect(membersCountOf(full(group, fullGroup))).toBe(2);
    });

    test('超级群给 participantsCount，缺失是 null', () => {
        const base = { _: 'channelFull', id: 600, about: '' } as unknown as tl.RawChannelFull;
        const chat: tl.RawChannel = { _: 'channel', id: 600, accessHash: Long.ZERO, title: '群', date: 0, photo: { _: 'chatPhotoEmpty' }, megagroup: true };

        expect(membersCountOf(full(chat, { ...base, participantsCount: 120 }))).toBe(120);
        expect(membersCountOf(full(chat, base))).toBeNull();
    });
});
