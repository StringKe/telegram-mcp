/** 本机时区：IANA 名字与当前 UTC 偏移，每次调用时现取，夏令时也跟着变。 */
export function localTimeZone(now: Date = new Date(), zone: string = Intl.DateTimeFormat().resolvedOptions().timeZone): { zone: string; offset: string } {
    const part = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' }).formatToParts(now).find((item) => item.type === 'timeZoneName')?.value ?? 'GMT';
    const offset = part === 'GMT' ? 'UTC+00:00' : part.replace('GMT', 'UTC');

    return { zone, offset };
}

export const STYLE_POINTER = '写法按 voice.md，发送结果里的 style_warnings 命中就改了再发（已发出的用 edit_message 改）';

export const EDIT_STYLE_POINTER = '写法按 voice.md，结果里的 style_warnings 命中就再改一次';

/** MCP server 的 instructions：以本人身份发消息的最硬几条、voice.md 的位置和本机时区。 */
export function buildInstructions(voiceFile: string, now: Date = new Date(), zone?: string): string {
    const { zone: name, offset } = localTimeZone(now, zone);

    return [
        '这个服务用本人的 Telegram 账号发消息，对方看到的就是本人亲手发的。',
        `发任何消息（send_message、send_file、edit_message）之前，每个会话第一次发送前先读 ${voiceFile}，按它写；文件不存在就按 telegram skill 里的 voice.md。`,
        '最硬的几条：默认不写主语，需要时一个「我」，不写「我们这边」「我这边」「我方」；不写「你好」，「麻烦」「谢谢」不叠加；一条一件事，短，能拆就连发几条；不写 UTC、括号、冒号小标题。',
        `本机时区：${name}（${offset}），写时间按这个时区。工具返回的 date 都是 UTC，写给人看时换成本机时区，不带 UTC。`,
        '发送结果里有 style_warnings 就是命中了口吻检查，改了再发，已发出的用 edit_message 改。60 秒内同一会话发同样的内容会被拒，不要重发。',
    ].join('\n');
}
