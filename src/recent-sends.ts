export const DUPLICATE_WINDOW_MS = 60_000;
export const DUPLICATE_MIN_LENGTH = 15;

export type Claim = Readonly<{ duplicate: true }> | Readonly<{ duplicate: false; release: () => void }>;

const NOOP = (): void => {};

export const sendPlace = (...parts: ReadonlyArray<string | undefined>): string | undefined => (parts.every((part) => part === undefined) ? undefined : parts.map((part) => part ?? '').join('/'));

/** 近 60 秒经 MCP 发出的文本：同一会话、同一话题与回复对象里去掉空白后完全相同、不少于 15 字的再发一遍就算重复。 */
export class RecentSends {
    readonly #sent = new Map<string, number>();

    constructor(
        private readonly now: () => number = Date.now,
        private readonly windowMs = DUPLICATE_WINDOW_MS,
        private readonly minLength = DUPLICATE_MIN_LENGTH,
    ) {}

    get size(): number {
        return this.#sent.size;
    }

    /** 先占位再发：并发的两次相同调用也只放过一次。发送失败时调 release 撤掉占位。 */
    claim(chat: string, place: string | undefined, text: string): Claim {
        const body = text.replaceAll(/\s+/g, '');

        if ([...body].length < this.minLength) {
            return { duplicate: false, release: NOOP };
        }

        const at = this.now();

        for (const [key, sentAt] of this.#sent) {
            if (at - sentAt >= this.windowMs) {
                this.#sent.delete(key);
            }
        }

        const key = `${chat.trim().toLowerCase()}\u0000${place ?? ''}\u0000${body}`;

        if (this.#sent.has(key)) {
            return { duplicate: true };
        }

        this.#sent.set(key, at);

        return { duplicate: false, release: () => void this.#sent.delete(key) };
    }
}
