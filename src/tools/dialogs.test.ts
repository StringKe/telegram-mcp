import { describe, expect, test } from 'bun:test';

import { muteUntil, parseUsers } from './dialogs.ts';

describe('免打扰时刻', () => {
    test('forever 与带时区的未来时刻换成 unix 秒', () => {
        expect(muteUntil('forever')).toBe(2_147_483_647);
        expect(muteUntil('2037-01-01T00:00:00Z')).toBe(Date.parse('2037-01-01T00:00:00Z') / 1000);
        expect(muteUntil('2037-01-01T08:00:00+08:00')).toBe(Date.parse('2037-01-01T00:00:00Z') / 1000);
    });

    test('超出 int32 的时刻按 forever', () => {
        expect(muteUntil('2100-01-01T00:00:00Z')).toBe(2_147_483_647);
    });

    test('不带时区、格式不对或已过去的时刻被拒', () => {
        for (const value of ['2999-01-01T00:00:00', 'tomorrow', '2000-01-01T00:00:00Z']) {
            expect(muteUntil(value)).toMatchObject({ _tag: 'InvalidInput' });
        }
    });
});

describe('add_chat_members 的 users', () => {
    test('数字 id 变成 number，用户名与 me 原样给', () => {
        expect(parseUsers(['123456789', '@alice_bob', 'me', 'https://t.me/some_user'])).toEqual([123456789, 'alice_bob', 'me', 'some_user']);
    });

    test('邀请链接、手机号与认不出的写法被拒，不打网络', () => {
        for (const value of ['https://t.me/+AbCdEf', '+8613800000000', '???']) {
            expect(parseUsers([value])).toMatchObject({ _tag: 'InvalidInput' });
        }
    });
});
