import { describe, expect, test } from 'bun:test';
import { ChatPermissions, Long, Message, PeersIndex, type tl } from '@mtcute/bun';

import { decodeCursor, describeAction, encodeCursor, fetchSize, findFolder, globalSearchPaging, pageAfter, pageBefore, permissionsView, replyOf, toLastMessage, toMessage } from './format.ts';

const user: tl.RawUser = { _: 'user', id: 1, accessHash: Long.ZERO, firstName: '小明', self: false };
const channel: tl.RawChannel = { _: 'channel', id: 500, accessHash: Long.ZERO, title: '频道', date: 0, photo: { _: 'chatPhotoEmpty' }, megagroup: false, broadcast: true };
const forum: tl.RawChannel = { _: 'channel', id: 600, accessHash: Long.ZERO, title: '话题群', date: 0, photo: { _: 'chatPhotoEmpty' }, megagroup: true, forum: true };

const peers = () => PeersIndex.from({ chats: [channel, forum], users: [user] });

function message(extra: Partial<tl.RawMessage> = {}): Message {
    return new Message({ _: 'message', id: 7, peerId: { _: 'peerUser', userId: 1 }, fromId: { _: 'peerUser', userId: 1 }, date: 1_700_000_000, message: '你好', ...extra }, peers());
}

function service(action: tl.TypeMessageAction): Message {
    return new Message({ _: 'messageService', id: 8, peerId: { _: 'peerUser', userId: 1 }, fromId: { _: 'peerUser', userId: 1 }, date: 1_700_000_000, action }, peers());
}

describe('回复', () => {
    test('回复本会话的消息给 reply_to_id', () => {
        const view = toMessage(message({ replyTo: { _: 'messageReplyHeader', replyToMsgId: 3 } }));

        expect(view.reply_to_id).toBe('3');
        expect(view.reply_to_chat_id).toBeUndefined();
    });

    test('回复别的会话的消息时 reply_to_id 是 null，另给来源会话', () => {
        const reply = message({
            replyTo: { _: 'messageReplyHeader', replyToMsgId: 57, replyToPeerId: { _: 'peerChannel', channelId: 500 }, replyFrom: { _: 'messageFwdHeader', date: 1, fromId: { _: 'peerChannel', channelId: 500 } } },
        });

        expect(replyOf(reply)).toEqual({ id: null, chatId: '-1000000000500' });
        expect(toMessage(reply)).toMatchObject({ reply_to_id: null, reply_to_chat_id: '-1000000000500' });
    });

    test('话题里的普通消息（回复头只指向话题根）不算回复，话题里的真回复保留', () => {
        const plain = message({ peerId: { _: 'peerChannel', channelId: 600 }, replyTo: { _: 'messageReplyHeader', forumTopic: true, replyToMsgId: 40 } });
        const real = message({ peerId: { _: 'peerChannel', channelId: 600 }, replyTo: { _: 'messageReplyHeader', forumTopic: true, replyToMsgId: 55, replyToTopId: 40 } });

        expect(toMessage(plain)).toMatchObject({ reply_to_id: null, thread_id: '40', topic_id: '40' });
        expect(toMessage(real)).toMatchObject({ reply_to_id: '55', thread_id: '40', topic_id: '40' });
    });
});

describe('转发', () => {
    test('频道帖子转发取 channelPost 作原帖 id，并给原频道 id', () => {
        const forward = toMessage(message({ fwdFrom: { _: 'messageFwdHeader', date: 1_600_000_000, fromId: { _: 'peerChannel', channelId: 500 }, channelPost: 321 } })).forward;

        expect(forward).toMatchObject({ from: '频道', from_id: '-1000000000500', from_message_id: '321', from_chat_id: '-1000000000500' });
    });

    test('既没有 fromId 也没有 fromName 的转发头不抛错', () => {
        const forward = toMessage(message({ fwdFrom: { _: 'messageFwdHeader', date: 1_600_000_000 } })).forward;

        expect(forward).toMatchObject({ from: 'unknown', from_id: null, from_message_id: null, from_chat_id: null });
    });

    test('隐藏身份的转发按名字给 from', () => {
        const forward = toMessage(message({ fwdFrom: { _: 'messageFwdHeader', date: 1_600_000_000, fromName: '隐身人' } })).forward;

        expect(forward).toMatchObject({ from: '隐身人', from_id: null });
    });
});

describe('服务消息', () => {
    test('视图带 action，预览用中文描述', () => {
        const pinned = service({ _: 'messageActionPinMessage' });

        expect(toMessage(pinned)).toMatchObject({ text: '', action: { type: 'message_pinned', description: '置顶了一条消息（就是这条消息回复的那条）' } });
        expect(toLastMessage(pinned).preview).toBe('置顶了一条消息（就是这条消息回复的那条）');
    });

    test('话题改动、改名、拉人带关键字段', () => {
        expect(toMessage(service({ _: 'messageActionTopicEdit', closed: true })).action).toMatchObject({ type: 'topic_edited', closed: true, description: '关闭了话题' });
        expect(toMessage(service({ _: 'messageActionChatEditTitle', title: '新名字' })).action).toMatchObject({ type: 'title_changed', title: '新名字' });
        expect(toMessage(service({ _: 'messageActionChatAddUser', users: [11, 12] })).action).toMatchObject({ type: 'users_added', user_ids: ['11', '12'] });
    });

    test('没专门写的动作只给 type 与通用描述；普通消息没有 action 字段', () => {
        expect(describeAction({ type: 'poll_delete_answer' } as never)).toEqual({ type: 'poll_delete_answer', description: '服务消息：poll_delete_answer' });
        expect('action' in toMessage(message())).toBe(false);
    });

    test('有正文的消息预览仍是正文', () => {
        expect(toLastMessage(message()).preview).toBe('你好');
    });
});

describe('可选字段', () => {
    test('没有的字段整个省略，旧入库格式不变', () => {
        const view = toMessage(message());

        for (const key of ['markup', 'action', 'grouped_id', 'via_bot', 'views', 'forwards', 'reply_to_chat_id']) {
            expect(key in view).toBe(false);
        }
    });

    test('相册、浏览数与转发数有就给', () => {
        const view = toMessage(message({ groupedId: Long.fromNumber(99), views: 1200, forwards: 8 }));

        expect(view).toMatchObject({ grouped_id: '99', views: 1200, forwards: 8 });
    });
});

describe('媒体', () => {
    const media = (value: tl.TypeMessageMedia) => toMessage(message({ media: value })).media;

    test('网页给链接、标题、描述、站点名', () => {
        const webpage = { _: 'webPage', id: Long.ZERO, url: 'https://example.com/a', displayUrl: 'example.com/a', hash: 0, siteName: 'Example', title: '标题', description: '描述' } as tl.RawWebPage;

        expect(media({ _: 'messageMediaWebPage', webpage })).toMatchObject({ type: 'webpage', url: 'https://example.com/a', title: '标题', description: '描述', site_name: 'Example' });
    });

    test('联系人与位置', () => {
        expect(media({ _: 'messageMediaContact', phoneNumber: '123', firstName: '张', lastName: '三', vcard: '', userId: 0 })).toMatchObject({ type: 'contact', contact: { phone_number: '123', first_name: '张', last_name: '三', user_id: null } });
        expect(media({ _: 'messageMediaGeo', geo: { _: 'geoPoint', long: 121.5, lat: 31.2, accessHash: Long.ZERO } })).toMatchObject({ type: 'location', location: { latitude: 31.2, longitude: 121.5 } });
    });

    test('投票给问题、选项与票数', () => {
        const poll = {
            _: 'poll',
            id: Long.ZERO,
            question: { _: 'textWithEntities', text: '吃什么', entities: [] },
            answers: [
                { _: 'pollAnswer', text: { _: 'textWithEntities', text: '面', entities: [] }, option: new Uint8Array([0]) },
                { _: 'pollAnswer', text: { _: 'textWithEntities', text: '饭', entities: [] }, option: new Uint8Array([1]) },
            ],
        } as unknown as tl.RawPoll;
        const results = { _: 'pollResults', totalVoters: 3, results: [{ _: 'pollAnswerVoters', option: new Uint8Array([0]), voters: 2, chosen: true }] } as unknown as tl.RawPollResults;

        expect(media({ _: 'messageMediaPoll', poll, results })).toMatchObject({
            type: 'poll',
            poll: { question: '吃什么', total_voters: 3, answers: [{ text: '面', voters: 2, chosen: true }, { text: '饭', voters: 0, chosen: false }] },
        });
    });
});

describe('权限视图', () => {
    test('can_* 是允许语义，bannedRights 为 true 的字段是 false', () => {
        const view = permissionsView(new ChatPermissions({ _: 'chatBannedRights', untilDate: 0, sendMessages: true, sendStickers: true }));

        expect(view).toMatchObject({ can_send_messages: false, can_send_stickers: false, can_send_media: true, can_invite_users: true });
        expect(permissionsView(null)).toBeNull();
    });
});

describe('文件夹查找', () => {
    const title = (text: string): tl.RawTextWithEntities => ({ _: 'textWithEntities', text, entities: [] });
    const filters: tl.TypeDialogFilter[] = [
        { _: 'dialogFilterDefault' },
        { _: 'dialogFilter', id: 5, title: title('工作'), pinnedPeers: [], includePeers: [], excludePeers: [] },
        { _: 'dialogFilter', id: 6, title: title('2024'), pinnedPeers: [], includePeers: [], excludePeers: [] },
    ];

    test('数字字符串按 id 找，数字按 id 找，名称按标题找', () => {
        expect(findFolder(filters, '5')).toMatchObject({ id: 5 });
        expect(findFolder(filters, 5)).toMatchObject({ id: 5 });
        expect(findFolder(filters, '工作')).toMatchObject({ id: 5 });
    });

    test('0 是全部会话，找不到是 null；数字名称的文件夹按标题也能找到', () => {
        expect(findFolder(filters, '0')).toBe('all');
        expect(findFolder(filters, 9)).toBeNull();
        expect(findFolder(filters, '2024')).toMatchObject({ id: 6 });
    });
});

describe('翻页', () => {
    const ids = (...values: number[]) => values.map((id) => ({ id }));

    test('往更早翻：多取一条判断后面还有没有', () => {
        expect(fetchSize(30)).toBe(31);
        expect(fetchSize(100)).toBe(100);
        expect(pageBefore(ids(9, 8, 7), 2, 3)).toEqual({ items: ids(9, 8), hasMore: true });
        expect(pageBefore(ids(9, 8), 2, 3)).toEqual({ items: ids(9, 8), hasMore: false });
    });

    test('after_id 给连续的、从旧到新的一页，窗口里 after_id 及更旧的不要', () => {
        expect(pageAfter(ids(101, 102, 103), 100, undefined, 2, 3)).toEqual({ items: ids(101, 102), hasMore: true });
        expect(pageAfter(ids(100, 101, 102, 103), 100, undefined, 2, 4)).toEqual({ items: ids(101, 102), hasMore: true });
        expect(pageAfter(ids(101, 102), 100, undefined, 2, 3)).toEqual({ items: ids(101, 102), hasMore: false });
    });

    test('追到最新：窗口被压缩、用 after_id 及更旧的消息补满时，没有更多', () => {
        expect(pageAfter(ids(99, 100, 101), 100, undefined, 2, 3)).toEqual({ items: ids(101), hasMore: false });
        expect(pageAfter(ids(100, 101, 102), 100, undefined, 2, 3)).toEqual({ items: ids(101, 102), hasMore: false });
        expect(pageAfter(ids(98, 99, 100), 100, undefined, 2, 3)).toEqual({ items: [], hasMore: false });
    });

    test('after_id 与 before_id 一起用时截在 before_id 之前，碰到 before_id 就没有更多', () => {
        expect(pageAfter(ids(101, 102, 103), 100, 103, 5, 6)).toEqual({ items: ids(101, 102), hasMore: false });
    });

    test('乱序的窗口也按 id 升序给', () => {
        expect(pageAfter(ids(103, 102, 101), 100, undefined, 2, 3).items).toEqual(ids(101, 102));
    });
});

describe('全局搜索游标', () => {
    test('频道、用户、普通群、空位置都能往返', () => {
        const inputs: tl.TypeInputPeer[] = [
            { _: 'inputPeerChannel', channelId: 500, accessHash: Long.fromString('-123456789012') },
            { _: 'inputPeerUser', userId: 1, accessHash: Long.fromString('987654321098') },
            { _: 'inputPeerChat', chatId: 77 },
            { _: 'inputPeerEmpty' },
        ];

        for (const peer of inputs) {
            const cursor = encodeCursor({ rate: 42, id: 9, peer });

            expect(cursor).not.toBeNull();
            expect(decodeCursor(cursor ?? '')).toEqual({ rate: 42, id: 9, peer });
        }
    });

    test('不满一页没有更多；满页给游标', () => {
        const next = { rate: 1, id: 9, peer: { _: 'inputPeerChat', chatId: 77 } } as const;

        expect(globalSearchPaging(1, 2, next)).toEqual({ has_more: false });
        expect(globalSearchPaging(2, 2, next)).toEqual({ has_more: true, next_cursor: '1.9.c.77.' });
    });

    test('满页但游标编不出来时仍是 has_more，不带 next_cursor，另给说明', () => {
        const dummy = { rate: 1, id: 9, peer: { _: 'mtcute.dummyInputPeerMinUser', userId: 5 } } as unknown as tl.TypeInputPeer;
        const paging = globalSearchPaging(2, 2, { rate: 1, id: 9, peer: dummy });

        expect(paging).toMatchObject({ has_more: true });
        expect('next_cursor' in paging).toBe(false);
        expect(paging.note).toContain('游标');
    });

    test('格式不对的游标返回 null', () => {
        expect(decodeCursor('abc')).toBeNull();
        expect(decodeCursor('1.2.u..')).toBeNull();
    });
});
