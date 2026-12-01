import { describe, expect, test } from 'bun:test';

import { parseChat, type ChatRef } from './chat.ts';

const VALID: readonly [string, ChatRef][] = [
    ['me', { kind: 'peer', peer: 'me' }],
    ['@durov', { kind: 'peer', peer: 'durov' }],
    ['durov', { kind: 'peer', peer: 'durov' }],
    ['-1001234567890', { kind: 'peer', peer: -1001234567890 }],
    ['777000', { kind: 'peer', peer: 777000 }],
    ['+8613800138000', { kind: 'phone', phone: '8613800138000' }],
    ['https://t.me/durov', { kind: 'peer', peer: 'durov' }],
    ['t.me/durov/123', { kind: 'peer', peer: 'durov' }],
    ['https://t.me/s/durov', { kind: 'peer', peer: 'durov' }],
    ['https://t.me/c/1234567890/55', { kind: 'peer', peer: -1001234567890 }],
    ['https://t.me/+AbCdEf123', { kind: 'invite', link: 'https://t.me/+AbCdEf123' }],
    ['https://t.me/joinchat/AbCdEf123', { kind: 'invite', link: 'https://t.me/joinchat/AbCdEf123' }],
];

describe('parseChat', () => {
    test.each(VALID)('%s', (input, expected) => {
        expect(parseChat(input)).toEqual(expected);
    });

    test.each(['', '@ab', 'not a chat', 'https://example.com/durov', '99999999999999999999'])('拒绝 %p', (input) => {
        const parsed = parseChat(input);

        expect('_tag' in parsed && parsed._tag).toBe('InvalidInput');
    });
});
