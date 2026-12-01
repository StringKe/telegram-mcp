const LIST_ITEM = /^(- |\d+\. |\d+、)/;

/** Telegram 客户端自己折行，段内手动换行读起来是断句：send_message 与 edit_message 的文本带这种换行时拒绝。 */
export const manualBreak = (text: string): string | undefined => {
    const lines = text.split('\n');
    for (let i = 1; i < lines.length; i++) {
        const previous = lines[i - 1] ?? '';
        const current = lines[i] ?? '';
        if (previous.trim() !== '' && current.trim() !== '' && !LIST_ITEM.test(current)) return '段内不手动换行，分段用空行，并列几点一点一行';
    }
    return undefined;
};
