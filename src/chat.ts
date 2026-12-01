import type { InputPeerLike, TelegramClient } from '@mtcute/bun';

import { InvalidInput } from './errors.ts';

export type ChatRef = Readonly<{ kind: 'peer'; peer: number | string } | { kind: 'phone'; phone: string } | { kind: 'invite'; link: string }>;

const USERNAME = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;
const LINK = /^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/([^?#]+)/i;

export const CHAT_HINT = '@用户名、t.me 链接、数字 id 或 "me"';

export function parseChat(input: string): ChatRef | InvalidInput {
    const value = input.trim();

    if (value === 'me' || value === 'self') {
        return { kind: 'peer', peer: 'me' };
    }

    if (/^-?\d+$/.test(value)) {
        const id = Number(value);

        return Number.isSafeInteger(id) ? { kind: 'peer', peer: id } : invalid(input);
    }

    if (/^\+\d{6,15}$/.test(value)) {
        return { kind: 'phone', phone: value.slice(1) };
    }

    const username = value.startsWith('@') ? value.slice(1) : value;

    if (USERNAME.test(username)) {
        return { kind: 'peer', peer: username };
    }

    const link = LINK.exec(value);

    return link?.[1] === undefined ? invalid(input) : fromLinkPath(link[1], input);
}

function fromLinkPath(path: string, input: string): ChatRef | InvalidInput {
    const [first = '', second = ''] = path.split('/');

    if (first.startsWith('+') || first === 'joinchat') {
        return { kind: 'invite', link: `https://t.me/${first === 'joinchat' ? `joinchat/${second}` : first}` };
    }

    if (first === 'c' && /^\d+$/.test(second)) {
        return { kind: 'peer', peer: Number(`-100${second}`) };
    }

    const name = first === 's' ? second : first;

    return USERNAME.test(name) ? { kind: 'peer', peer: name } : invalid(input);
}

function invalid(input: string): InvalidInput {
    return new InvalidInput({ detail: `认不出这个会话：${input}。可以传 ${CHAT_HINT}` });
}

export async function resolveChat(tg: TelegramClient, ref: ChatRef): Promise<InputPeerLike> {
    switch (ref.kind) {
        case 'peer':
            return ref.peer;
        case 'phone':
            return tg.resolvePhoneNumber(ref.phone);
        case 'invite':
            return tg.getChat(ref.link);
    }
}
