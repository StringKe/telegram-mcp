const MAX_CHARS = 40;
const MAX_SENTENCES = 3;
const CHINESE_SHARE = 0.3;

const HEADING_LABELS = '原因|处理|结论|样本|查过了|想确认|情况|结果|方案|问题|现象|补充|说明|备注|总结|更新|进展|排查';

/** 去掉不算口吻的部分：代码块、反引号内容、链接地址、html 标签。 */
export function stripMarkup(text: string): string {
    return text
        .replaceAll(/```[\s\S]*?```/g, ' ')
        .replaceAll(/`[^`\n]*`/g, ' ')
        .replaceAll(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ')
        .replaceAll(/\bwww\.\S+/gi, ' ')
        .replaceAll(/<\/?[a-zA-Z][^>]*>/g, '');
}

const compact = (text: string): string => text.replaceAll(/\s+/g, '');

const count = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0;

function isChinese(text: string): boolean {
    const letters = count(text, /\p{L}/gu);

    return letters > 0 && count(text, /\p{Script=Han}/gu) / letters >= CHINESE_SHARE;
}

function sentencesOf(text: string): string[] {
    return text
        .replaceAll(/^\s*\d+[.、)）]\s*/gm, '')
        .split(/[。！？!?]+|\.(?=\s|$)/u)
        .map((part) => part.trim())
        .filter((part) => /[\p{L}\p{N}]/u.test(part));
}

function repeated(text: string): string | undefined {
    const seen = new Set<string>();

    for (const sentence of sentencesOf(text)) {
        const key = compact(sentence).toLowerCase();

        if (key.length < 3) {
            continue;
        }

        if (seen.has(key)) {
            return sentence;
        }

        seen.add(key);
    }

    return undefined;
}

const unique = (items: readonly string[]): string[] => [...new Set(items)];

const matches = (text: string, pattern: RegExp): string[] => unique([...text.matchAll(pattern)].map((match) => match[0]));

const UTC_TIME = /\bUTC\b|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}|\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s?Z\b|[+-]\d{2}:?\d{2})|(?<![\d:])[+-]00:00\b/i;

const MARKDOWN = /\*\*|^\s*[-*•]\s+\S|^\s*#{1,6}\s+\S/m;

const HEADING_LINE = new RegExp(`^\\s*[^，。！？,.!?\\n]{1,12}[：:]\\s*$|^\\s*(?:${HEADING_LABELS})\\s*[：:]|^\\s*[^\\s，。！？,.!?：:]{1,6}：\\s*\\S`, 'm');

const FORMAL_DONE = /(?:^|[。！？\n])\s*已(?:于|经于|修复|修好|处理|上线|解决|完成|恢复|定位|排查|更新|同步|调整|发布|部署|提交|加白)/;

const SELF_AS_USER = /用户(?:让|说|希望|同意|授权|叫|要求|指示)/;

/** 写给人看的消息口吻检查，只给提醒不拦截。返回的每条都是中文短句，说明命中了什么、怎么改。 */
export function styleWarnings(source: string): string[] {
    const text = stripMarkup(source).trim();

    if (text === '') {
        return [];
    }

    const warnings: string[] = [];
    const chinese = isChinese(text);
    const length = [...compact(text)].length;
    const words = text.split(/\s+/).filter(Boolean).length;

    if (chinese ? length > MAX_CHARS : words > MAX_CHARS) {
        warnings.push(chinese ? `太长（${length} 字），能拆就拆成几条连发，一条一个意思` : `太长（${words} 个词），能拆就拆成几条连发`);
    }

    if (chinese) {
        const sentences = sentencesOf(text).length;

        if (sentences > MAX_SENTENCES) {
            warnings.push(`有 ${sentences} 句，超过 ${MAX_SENTENCES} 句，砍到最要紧的几句，或拆成几条连发`);
        }

        const stiff = matches(text, /我们这边|我这边|我方(?!便)|贵方|技术那边/g);

        if (stiff.length > 0) {
            warnings.push(`含${stiff.map((word) => `「${word}」`).join('')}，本人不这么说，删掉主语，或只用一个「我」`);
        }

        const we = count(text, /我们/g);
        const alone = count(text.replaceAll('我们', ''), /(?<!自)我(?!方)/g);

        if (we > 0 && alone > 0) {
            warnings.push('同一条里「我们」和「我」换着用，统一成不写主语，或只用一个「我」');
        }

        if (we >= 2) {
            warnings.push(`「我们」出现 ${we} 次，一条最多一次，多数时候直接说动作`);
        }

        if (/^(?:你好|您好)(?:$|[\s，,。.！!？?～~])/.test(text)) {
            warnings.push('以「你好」「您好」开头，去掉，直接说事');
        }

        const polite = count(text, /麻烦|谢谢|(?<![申邀])请(?![求假])/g);

        if (polite >= 2) {
            warnings.push(`「麻烦」「谢谢」「请」共 ${polite} 次，套话叠加了，一条最多一次，多数时候直接说动作`);
        }

        if (/[（(][^）)]*[）)]/.test(text)) {
            warnings.push('有括号补充，删掉，或拆成单独一句');
        }

        if (/[；;]/.test(text)) {
            warnings.push('有分号串句，拆成几句或几条');
        }

        if (HEADING_LINE.test(text)) {
            warnings.push('有冒号小标题（「原因：」「查过了：」这类），去掉标题直接说内容');
        }

        if (FORMAL_DONE.test(text)) {
            warnings.push('以「已修复」「已处理」这类没人做事的书面完成体开头，改成「好了」「我改好了」');
        }

        if (SELF_AS_USER.test(text)) {
            warnings.push('把本人称作「用户」，对方看到的是本人自己在说话，改成「我」或不写主语');
        }
    }

    if (UTC_TIME.test(text)) {
        warnings.push('写了 UTC 或 ISO 时刻，换成本机时区的说法（「下午 3 点」「12 点半」），不带 UTC');
    }

    if (MARKDOWN.test(text)) {
        warnings.push('有 markdown 痕迹（加粗、圆点、标题），聊天里不用，改成直白的句子');
    }

    const again = repeated(text);

    if (again !== undefined) {
        warnings.push(`同一句话重复了：「${again.slice(0, 20)}」，删掉一遍`);
    }

    return warnings;
}
