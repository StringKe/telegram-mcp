import { describe, expect, test } from 'bun:test';

import { styleWarnings } from './style-lint.ts';

const CASUAL_WORDS = [
    '看下记录 你自己判断',
    '你再试一下',
    '都加一下',
    '有没有别的',
    '这个要换的哦',
    '所以才说要用新的',
    '他那边有没有收到不太清楚，因为现在是不知道是否送达的',
    '注意看看最近仓库的 CI 有没有突然被执行',
    '我再看看，剩下的啥时候到期，要换就一起换掉了。',
    '你们有 标准码 么 能给一个规范么',
    '你们这边能区分吗？',
    '这边的短信最近也不稳定吗？',
    '我记得你们是有验证码接口的吧',
    '给出 API 调用的请求 IP 谢谢。',
    '麻烦发下地址',
    '然后你们名字叫什么，我们对接要用。',
    '测试没什么问题，我要拉群走正式流程了。',
    '项目这边后续我会继续加，然后就是 日常使用的反馈， 和新功能的反馈。',
    '投放先暂停，有较大调整，调整后再开。',
    '总体有提升，目前数据还是不太够。',
    '目前余额 500 多',
    'okok',
    '对',
    '是的',
    '可以',
    '好的',
    '嗯嗯',
    '怎么了',
    '？？？',
    '我看看啊',
    '我不知道啊',
    '我确认一下',
];

const hit = (text: string, keyword: string): boolean => styleWarnings(text).some((warning) => warning.includes(keyword));

describe('随口的短句', () => {
    test.each(CASUAL_WORDS)('不触发主语、UTC、markdown、冒号小标题这类警告：%s', (text) => {
        const warnings = styleWarnings(text).filter((warning) => !warning.startsWith('太长'));

        expect(warnings).toEqual([]);
    });
});

describe('长度与句数', () => {
    test('去空白后超过 40 字提醒拆开，正好 40 字不提醒', () => {
        expect(hit('字'.repeat(41), '太长')).toBe(true);
        expect(hit('字'.repeat(40), '太长')).toBe(false);
        expect(hit('一 二 三 四 五 六 七 八 九 十 '.repeat(4), '太长')).toBe(false);
    });

    test('超过 3 句提醒', () => {
        expect(hit('好了。改了。试试。再看。', '4 句')).toBe(true);
        expect(hit('好了。改了。试试。', '句')).toBe(false);
    });

    test('「1.」这类列表序号不算句子', () => {
        expect(styleWarnings('回调收到了，验签通过。还有三点：\n1. 代付费率是多少\n2. 有没有单日上限\n3. 失败原因能不能在回调里带上').filter((warning) => warning.includes('句'))).toEqual([]);
    });

    test('链接、反引号和 html 标签不计入', () => {
        expect(styleWarnings('看下这个 https://example.com/' + 'a'.repeat(80))).toEqual([]);
        expect(styleWarnings('看下 `' + 'x'.repeat(80) + '`')).toEqual([]);
        expect(styleWarnings('<b>好了</b> <a href="https://example.com/' + 'a'.repeat(80) + '">这里</a>')).toEqual([]);
    });
});

describe('主语', () => {
    test.each(['我们这边排查了', '我这边好了', '我方已确认', '贵方看下', '技术那边在改'])('书面说法 %s 被提醒', (text) => {
        expect(hit(text, '本人不这么说')).toBe(true);
    });

    test('「我方便」「你们这边」「项目这边」不算', () => {
        expect(hit('我方便的时候看下', '本人不这么说')).toBe(false);
        expect(hit('你们这边能区分吗', '本人不这么说')).toBe(false);
        expect(hit('项目这边后续我会继续加', '本人不这么说')).toBe(false);
    });

    test('同一条里「我们」和独立的「我」混用被提醒', () => {
        expect(hit('我们对接要用，我先看看', '换着用')).toBe(true);
        expect(hit('我们对接要用', '换着用')).toBe(false);
        expect(hit('我先看看', '换着用')).toBe(false);
    });

    test('「我们」出现 2 次以上被提醒', () => {
        expect(hit('我们改了，我们也测了', '「我们」出现 2 次')).toBe(true);
        expect(hit('我们改了', '「我们」出现')).toBe(false);
    });
});

describe('套话与书面腔', () => {
    test('「你好」「您好」开头被提醒，中间出现不算', () => {
        expect(hit('你好，想确认一下', '「你好」')).toBe(true);
        expect(hit('您好', '「你好」')).toBe(true);
        expect(hit('好的，你好', '「你好」')).toBe(false);
        expect(hit('你好慢啊', '「你好」')).toBe(false);
        expect(hit('你好像没发', '「你好」')).toBe(false);
    });

    test('「麻烦」「谢谢」「请」合计 2 次以上被提醒，「请求」「申请」不算', () => {
        expect(hit('麻烦看下，谢谢', '套话叠加')).toBe(true);
        expect(hit('请核对，谢谢', '套话叠加')).toBe(true);
        expect(hit('麻烦发下地址', '套话叠加')).toBe(false);
        expect(hit('给出 API 调用的请求 IP 谢谢', '套话叠加')).toBe(false);
        expect(hit('申请通过了，谢谢', '套话叠加')).toBe(false);
    });

    test('括号补充、分号被提醒', () => {
        expect(hit('掉线后一直计费（437）', '括号')).toBe(true);
        expect(hit('done (437)', '括号')).toBe(false);
        expect(hit('查了日志(437)', '括号')).toBe(true);
        expect(hit('先改这个；再改那个', '分号')).toBe(true);
    });

    test.each(['已修复', '已处理，你再试下', '好了。已上线', '已于 09:58 修复上线'])('无人书面完成体 %s 被提醒', (text) => {
        expect(hit(text, '书面完成体')).toBe(true);
    });

    test('「已经」说在句中、「好了」不算书面完成体', () => {
        expect(hit('好了', '书面完成体')).toBe(false);
        expect(hit('我看下他已经处理了没', '书面完成体')).toBe(false);
    });

    test('把本人称作用户被提醒，业务里的「用户」不算', () => {
        expect(hit('用户让我先发给你', '用户')).toBe(true);
        expect(hit('用户说这个先不改', '用户')).toBe(true);
        expect(hit('这个用户有没有收到不太清楚', '用户')).toBe(false);
    });
});

describe('时间与排版', () => {
    test.each(['UTC 14:00 发布', '2026-12-07T08:00:00Z', '2026-12-07T08:00:00+00:00', '08:00:00+04:00', '14:00Z', '时间 +00:00'])('UTC 与 ISO 时刻 %s 被提醒', (text) => {
        expect(hit(text, 'UTC')).toBe(true);
    });

    test('普通时刻与时间段不算 UTC', () => {
        expect(hit('明天 14:30 发', 'UTC')).toBe(false);
        expect(hit('下午 9-10:30 都行', 'UTC')).toBe(false);
        expect(hit('2026-12-07 08:00 那通', 'UTC')).toBe(false);
    });

    test('冒号小标题被提醒', () => {
        expect(hit('查过了：\n日志里没有', '冒号小标题')).toBe(true);
        expect(hit('原因：pixel 填错了', '冒号小标题')).toBe(true);
        expect(hit('样本：两通', '冒号小标题')).toBe(true);
        expect(hit('想确认：', '冒号小标题')).toBe(true);
        expect(hit('Result:\nfine', '冒号小标题')).toBe(false);
    });

    test('一句话后面带冒号再列点不算小标题，时间里的冒号不算', () => {
        expect(hit('回调收到了，验签通过。还有三点：\n1. 费率多少\n2. 有没有上限', '冒号小标题')).toBe(false);
        expect(hit('明天 14:30 发', '冒号小标题')).toBe(false);
    });

    test('markdown 痕迹被提醒', () => {
        expect(hit('**好了**', 'markdown')).toBe(true);
        expect(hit('- 第一点\n- 第二点', 'markdown')).toBe(true);
        expect(hit('* 第一点', 'markdown')).toBe(true);
        expect(hit('# 标题\n内容', 'markdown')).toBe(true);
        expect(hit('1. 第一点\n2. 第二点', 'markdown')).toBe(false);
        expect(hit('A - B 都行', 'markdown')).toBe(false);
    });

    test('同一句话重复被提醒', () => {
        expect(hit('我看看。我看看。', '重复')).toBe(true);
        expect(hit('我看看。好了。', '重复')).toBe(false);
    });
});

describe('中文以外的语言只跑与语言无关的规则', () => {
    const english = 'Got it, I will check it now. Sorry about the delay; it is (mostly) fine. 麻烦 thanks';

    test('英文里的分号、括号、「麻烦」不提醒', () => {
        expect(styleWarnings('Sorry about the delay; it is (mostly) fine, thanks, please check')).toEqual([]);
        expect(hit(english, '括号')).toBe(false);
    });

    test('长度按单词数', () => {
        expect(hit(Array.from({ length: 41 }, () => 'word').join(' '), '41 个词')).toBe(true);
        expect(hit(Array.from({ length: 40 }, () => 'word').join(' '), '太长')).toBe(false);
        expect(hit('a long message in english '.repeat(7), '太长')).toBe(false);
    });

    test('UTC、markdown 照常提醒', () => {
        expect(hit('Deployed at 14:00 UTC', 'UTC')).toBe(true);
        expect(hit('**done**', 'markdown')).toBe(true);
    });

    test('汉字占比低于 30% 按其他语言，达到 30% 按中文', () => {
        expect(hit('Please check this one right now 好的；', '分号')).toBe(false);
        expect(hit('ok 一下；', '分号')).toBe(true);
    });
});

describe('合并', () => {
    test('典型的 AI 腔一次命中多条，说明命中了什么', () => {
        const warnings = styleWarnings('你好，我们这边排查了，已修复：\n原因：UTC 14:00 发布触发 client_lost（技术那边处理的）。麻烦确认，谢谢。**请知悉**');

        expect(warnings.length).toBeGreaterThanOrEqual(7);
        expect(warnings.every((warning) => warning.length < 80)).toBe(true);
    });

    test('空文本与只有链接的文本没有警告', () => {
        expect(styleWarnings('')).toEqual([]);
        expect(styleWarnings('https://example.com/a')).toEqual([]);
    });
});
