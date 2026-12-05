import { describe, expect, test } from 'bun:test';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseProbe, photoProblem, probeMedia } from './probe.ts';

describe('parseProbe', () => {
    test('视频取时长、宽高和编码，竖屏旋转后宽高对调', () => {
        const info = parseProbe({
            streams: [
                { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, side_data_list: [{ rotation: -90 }] },
                { codec_type: 'audio', codec_name: 'aac' },
            ],
            format: { duration: '12.3456' },
        });

        expect(info).toMatchObject({ hasVideo: true, hasAudio: true, width: 1080, height: 1920, duration: 12.346, videoCodec: 'h264' });
    });

    test('旧写法的 rotate 标签同样处理', () => {
        const info = parseProbe({ streams: [{ codec_type: 'video', width: 640, height: 360, tags: { rotate: '90' } }], format: { duration: '1' } });

        expect(info).toMatchObject({ width: 360, height: 640 });
    });

    test('音乐取标题和歌手，标签键大小写不论，封面图不算视频', () => {
        const info = parseProbe({
            streams: [
                { codec_type: 'audio', codec_name: 'mp3' },
                { codec_type: 'video', codec_name: 'mjpeg', width: 500, height: 500, disposition: { attached_pic: 1 } },
            ],
            format: { duration: '181.2', tags: { TITLE: ' 歌名 ', ARTIST: '歌手' } },
        });

        expect(info).toMatchObject({ hasVideo: false, hasAudio: true, duration: 181.2, title: '歌名', performer: '歌手' });
        expect(info?.width).toBeUndefined();
    });

    test('缺字段时不编造，结构不对时返回 null', () => {
        expect(parseProbe({ streams: [], format: {} })).toMatchObject({ hasVideo: false, hasAudio: false });
        expect(parseProbe({ streams: [] })?.duration).toBeUndefined();
        expect(parseProbe('x')).toBeNull();
        expect(parseProbe({ streams: 3 })).toBeNull();
    });
});

describe('photoProblem', () => {
    test('常见尺寸通过，边界值通过', () => {
        expect(photoProblem(1280, 1280)).toBeUndefined();
        expect(photoProblem(5000, 5000)).toBeUndefined();
        expect(photoProblem(2000, 100)).toBeUndefined();
        expect(photoProblem(0, 0)).toBeUndefined();
    });

    test('宽加高超过 10000 或长宽比超过 20 被拒', () => {
        expect(photoProblem(5001, 5000)).toContain('10000');
        expect(photoProblem(2001, 100)).toContain('长宽比');
        expect(photoProblem(100, 2001)).toContain('长宽比');
    });
});

describe('probeMedia', () => {
    /** 写一个忽略所有参数的假 ffprobe，body 是脚本正文。 */
    async function fakeBinary(dir: string, name: string, body: string): Promise<string> {
        const path = join(dir, name);

        await writeFile(path, `#!/bin/sh\n${body}\n`);
        await chmod(path, 0o755);

        return path;
    }

    async function withDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
        const dir = await mkdtemp(join(tmpdir(), 'probe-test-'));

        try {
            return await run(dir);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    }

    test('没有这个程序时返回 null 而不抛错', async () => {
        expect(await probeMedia('/tmp/none.mp4', { binary: '/nonexistent/ffprobe' })).toBeNull();
    });

    test('程序以非零状态退出时返回 null，即使输出了合法 JSON', async () => {
        await withDir(async (dir) => {
            const binary = await fakeBinary(dir, 'fail', `echo '{"streams":[],"format":{"duration":"1"}}'\nexit 1`);

            expect(await probeMedia('x', { binary })).toBeNull();
        });
    });

    test('程序输出不是 JSON 时返回 null', async () => {
        await withDir(async (dir) => {
            const binary = await fakeBinary(dir, 'garbage', 'echo not-json');

            expect(await probeMedia('x', { binary })).toBeNull();
        });
    });

    test('程序正常输出 JSON 时解析成媒体信息，并且只放行 file 协议', async () => {
        await withDir(async (dir) => {
            const argsFile = join(dir, 'args.txt');
            const json = '{"streams":[{"codec_type":"video","codec_name":"vp9","width":512,"height":256},{"codec_type":"audio"}],"format":{"duration":"2.5"}}';
            const binary = await fakeBinary(dir, 'ok', `printf '%s\\n' "$@" > '${argsFile}'\necho '${json}'`);

            expect(await probeMedia('/some/file.webm', { binary })).toMatchObject({ hasVideo: true, hasAudio: true, duration: 2.5, width: 512, height: 256, videoCodec: 'vp9' });

            const args = (await Bun.file(argsFile).text()).split('\n');

            expect(args[args.indexOf('-protocol_whitelist') + 1]).toBe('file');
            expect(args).toContain('/some/file.webm');
        });
    });

    test('程序挂住时到点杀掉并返回 null', async () => {
        await withDir(async (dir) => {
            const binary = await fakeBinary(dir, 'hang', 'exec sleep 30');
            const started = Date.now();

            expect(await probeMedia('x', { binary, timeoutMs: 200 })).toBeNull();
            expect(Date.now() - started).toBeLessThan(5000);
        });
    });
});
