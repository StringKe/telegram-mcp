import { describe, expect, test } from 'bun:test';
import { Long } from '@mtcute/bun';

import { checkConfirmTitle, deleteTopic, emojiId, planTopic, TOPIC_COLORS, type TopicInput } from './forum.ts';

const topic = (input: Partial<TopicInput> & Pick<TopicInput, 'action'>) => planTopic({ confirm: false, ...input });

describe('manage_topic 的参数组合', () => {
    test('create 要 title，图标颜色与自定义 emoji 二选一', () => {
        expect(topic({ action: 'create', title: '客服' })).toEqual({ action: 'create', title: '客服' });
        expect(topic({ action: 'create', title: '客服', icon_color: 'green' })).toEqual({ action: 'create', title: '客服', icon: TOPIC_COLORS.green });
        expect(topic({ action: 'create', title: '客服', icon_emoji_id: '5368324170671202286' })).toEqual({ action: 'create', title: '客服', icon: Long.fromString('5368324170671202286') });
        expect(topic({ action: 'create' })).toMatchObject({ _tag: 'InvalidInput' });
        expect(topic({ action: 'create', title: 'a', icon_color: 'red', icon_emoji_id: '5368324170671202286' })).toMatchObject({ _tag: 'InvalidInput' });
        expect(topic({ action: 'create', title: 'a', icon_emoji_id: null })).toMatchObject({ _tag: 'InvalidInput' });
        expect(topic({ action: 'create', title: 'a', topic_id: '5' })).toMatchObject({ _tag: 'InvalidInput' });
    });

    test('edit 要 topic_id 和至少一项改动，颜色不能改，icon_emoji_id 为 null 表示去掉图标', () => {
        expect(topic({ action: 'edit', topic_id: '361', title: '售后' })).toEqual({ action: 'edit', topicId: 361, title: '售后' });
        expect(topic({ action: 'edit', topic_id: '361', icon_emoji_id: null })).toEqual({ action: 'edit', topicId: 361, icon: null });
        expect(topic({ action: 'edit', title: '售后' })).toMatchObject({ _tag: 'InvalidInput' });
        expect(topic({ action: 'edit', topic_id: '361' })).toMatchObject({ _tag: 'InvalidInput' });
        expect(topic({ action: 'edit', topic_id: '361', icon_color: 'red' })).toMatchObject({ _tag: 'InvalidInput', detail: expect.stringContaining('只能在创建时设') });
    });

    test('close、reopen、pin、unpin 要 topic_id，hide_general 与 show_general 不收 topic_id', () => {
        for (const action of ['close', 'reopen', 'pin', 'unpin'] as const) {
            expect(topic({ action, topic_id: '361' })).toEqual({ action, topicId: 361 });
            expect(topic({ action })).toMatchObject({ _tag: 'InvalidInput' });
        }

        expect(topic({ action: 'hide_general' })).toEqual({ action: 'hide_general' });
        expect(topic({ action: 'show_general', topic_id: '1' })).toMatchObject({ _tag: 'InvalidInput' });
        expect(topic({ action: 'pin', topic_id: '361', title: 'x' })).toMatchObject({ _tag: 'InvalidInput' });
    });

    test('delete 缺 confirm 或 confirm_title 在联网前被拒，General 不能删', () => {
        expect(topic({ action: 'delete', topic_id: '361' })).toMatchObject({ _tag: 'InvalidInput' });
        expect(topic({ action: 'delete', topic_id: '361', confirm: true })).toMatchObject({ _tag: 'InvalidInput' });
        expect(topic({ action: 'delete', topic_id: '361', confirm_title: '客服' })).toMatchObject({ _tag: 'InvalidInput' });
        expect(topic({ action: 'delete', topic_id: '361', confirm: true, confirm_title: '' })).toMatchObject({ _tag: 'InvalidInput' });
        expect(topic({ action: 'delete', topic_id: '1', confirm: true, confirm_title: 'General' })).toMatchObject({ _tag: 'InvalidInput' });
        expect(topic({ action: 'delete', confirm: true, confirm_title: '客服' })).toMatchObject({ _tag: 'InvalidInput' });
        expect(topic({ action: 'delete', topic_id: '361', confirm: true, confirm_title: '客服' })).toEqual({ action: 'delete', topicId: 361, confirmTitle: '客服' });
    });

    test('topic_id 要是 1 到 int32 上限的整数，"01" 不能绕过 General 保护', () => {
        for (const topic_id of ['01', '001', '0', '2147483648', '99999999999999999999']) {
            expect(topic({ action: 'delete', topic_id, confirm: true, confirm_title: 'General' })).toMatchObject({ _tag: 'InvalidInput' });
            expect(topic({ action: 'close', topic_id })).toMatchObject({ _tag: 'InvalidInput' });
            expect(topic({ action: 'edit', topic_id, title: 'x' })).toMatchObject({ _tag: 'InvalidInput' });
        }

        expect(topic({ action: 'close', topic_id: '2147483647' })).toEqual({ action: 'close', topicId: 2147483647 });
    });

    test('只有 delete 收 confirm', () => {
        expect(topic({ action: 'close', topic_id: '361', confirm: true })).toMatchObject({ _tag: 'InvalidInput' });
    });
});

describe('删除前核对话题名', () => {
    test('必须一字不差', () => {
        expect(checkConfirmTitle('客服', '客服')).toBeNull();
        expect(checkConfirmTitle('客服', '客服 ')).toMatchObject({ _tag: 'InvalidInput' });
        expect(checkConfirmTitle('客服', '客')).toMatchObject({ _tag: 'InvalidInput', detail: expect.stringContaining('「客服」') });
    });
});

describe('自定义 emoji id', () => {
    test('64 位整数通过，溢出或为 0 的被拒', () => {
        expect(emojiId('5368324170671202286')).toEqual(Long.fromString('5368324170671202286'));
        expect(emojiId('0')).toMatchObject({ _tag: 'InvalidInput' });
        expect(emojiId('99999999999999999999999')).toMatchObject({ _tag: 'InvalidInput' });
    });
});

describe('deleteTopic', () => {
    test('offset 大于 0 时用同样参数重调，直到 offset 为 0，每轮都交给更新管理器', async () => {
        const offsets = [100, 50, 0];
        const calls: unknown[] = [];
        const updates: unknown[] = [];
        const tg = {
            resolvePeer: async () => ({ _: 'inputPeerChannel', channelId: 9, accessHash: 1n }),
            call: async (request: unknown) => {
                calls.push(request);

                return { _: 'messages.affectedHistory', pts: 10 + calls.length, ptsCount: 1, offset: offsets[calls.length - 1] };
            },
            handleClientUpdate: (update: unknown) => updates.push(update),
        };

        await deleteTopic(tg as never, -1009, 42);

        expect(calls).toHaveLength(3);
        expect(calls[2]).toMatchObject({ _: 'messages.deleteTopicHistory', topMsgId: 42 });
        expect(updates).toHaveLength(3);
        expect(updates[0]).toMatchObject({ updates: [{ _: 'mtcute.dummyUpdate', channelId: 9, pts: 11 }] });
    });

    test('轮数到上限仍没删完时报错，不报成功', async () => {
        const tg = { resolvePeer: async () => ({ _: 'inputPeerChannel', channelId: 9, accessHash: 1n }), call: async () => ({ pts: 1, ptsCount: 1, offset: 5 }), handleClientUpdate: () => undefined };

        await expect(deleteTopic(tg as never, -1009, 42, 3)).rejects.toThrow();
    });
});
