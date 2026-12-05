import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { albumProblem, buildMedia, downloadName, fileProblem, freePath, mediaKind, PHOTO_MAX_BYTES, prepareFile, roleArgsProblem } from './files.ts';

describe('mediaKind', () => {
    test('jpg、png、webp 按图片发，大小写不论', () => {
        expect(mediaKind('/tmp/a.jpg', false)).toBe('photo');
        expect(mediaKind('/tmp/a.JPEG', false)).toBe('photo');
        expect(mediaKind('/tmp/a.png', false)).toBe('photo');
        expect(mediaKind('/tmp/a.webp', false)).toBe('photo');
    });

    test('视频、GIF、音乐各走各的类型，其余按文件', () => {
        expect(mediaKind('/tmp/a.mp4', false)).toBe('video');
        expect(mediaKind('/tmp/a.gif', false)).toBe('animation');
        expect(mediaKind('/tmp/a.mp3', false)).toBe('audio');
        expect(mediaKind('/tmp/a.heic', false)).toBe('document');
        expect(mediaKind('/tmp/a.pdf', false)).toBe('document');
    });

    test('as_document 时一律按文件', () => {
        expect(mediaKind('/tmp/a.jpg', true)).toBe('document');
        expect(mediaKind('/tmp/a.mp4', true)).toBe('document');
    });

    test('role 优先于扩展名，as_document 优先于 role', () => {
        expect(mediaKind('/tmp/a.ogg', false, 'voice')).toBe('voice');
        expect(mediaKind('/tmp/a.mp4', false, 'video_note')).toBe('video_note');
        expect(mediaKind('/tmp/a.ogg', true, 'voice')).toBe('document');
    });
});

describe('albumProblem', () => {
    test('图片和视频可以混排', () => {
        expect(albumProblem(['/tmp/a.jpg', '/tmp/b.mp4'], false)).toBeUndefined();
    });

    test('图片和文件混发被拒，全按文件发时放行', () => {
        expect(albumProblem(['/tmp/a.jpg', '/tmp/b.pdf'], false)?.detail).toContain('不能混在一起');
        expect(albumProblem(['/tmp/a.jpg', '/tmp/b.pdf'], true)).toBeUndefined();
    });

    test('GIF 不能进相册', () => {
        expect(albumProblem(['/tmp/a.jpg', '/tmp/b.gif'], false)?.detail).toContain('GIF');
    });
});

describe('roleArgsProblem', () => {
    const base = { paths: false, as_document: false, spoiler: false, caption: false };

    test('单个文件、没有冲突参数时通过', () => {
        expect(roleArgsProblem('voice', base)).toBeUndefined();
        expect(roleArgsProblem('voice', { ...base, caption: true })).toBeUndefined();
        expect(roleArgsProblem('video_note', base)).toBeUndefined();
    });

    test('相册、as_document、剧透遮罩都被拒；圆形视频不能带说明文字', () => {
        expect(roleArgsProblem('voice', { ...base, paths: true })?.detail).toContain('paths');
        expect(roleArgsProblem('voice', { ...base, as_document: true })?.detail).toContain('as_document');
        expect(roleArgsProblem('video_note', { ...base, spoiler: true })?.detail).toContain('剧透');
        expect(roleArgsProblem('video_note', { ...base, caption: true })?.detail).toContain('说明文字');
    });
});

describe('fileProblem', () => {
    const video = { hasVideo: true, hasAudio: true } as const;

    test('图片尺寸超限被拒并提示 as_document，没有元数据时放行', () => {
        expect(fileProblem('/tmp/a.png', 'photo', 100, { ...video, width: 6000, height: 5000 }, false)?.detail).toContain('as_document');
        expect(fileProblem('/tmp/a.png', 'photo', 100, { ...video, width: 4000, height: 100 }, false)?.detail).toContain('长宽比');
        expect(fileProblem('/tmp/a.png', 'photo', 100, { ...video, width: 1280, height: 1280 }, false)).toBeUndefined();
        expect(fileProblem('/tmp/a.png', 'photo', 100, null, false)).toBeUndefined();
    });

    test('图片超过 10 MB、空文件、非图片视频的剧透遮罩被拒', () => {
        expect(fileProblem('/tmp/a.png', 'photo', PHOTO_MAX_BYTES + 1, null, false)?.detail).toContain('10 MB');
        expect(fileProblem('/tmp/a.mp4', 'video', 0, null, false)?.detail).toContain('空');
        expect(fileProblem('/tmp/a.mp3', 'audio', 10, null, true)?.detail).toContain('剧透');
    });

    test('语音只收 ogg、opus、m4a，且文件里要有音频', () => {
        expect(fileProblem('/tmp/a.flac', 'voice', 10, null, false)?.detail).toContain('.ogg');
        expect(fileProblem('/tmp/a.ogg', 'voice', 10, { hasVideo: false, hasAudio: false }, false)?.detail).toContain('没有音频');
        expect(fileProblem('/tmp/a.ogg', 'voice', 10, { hasVideo: false, hasAudio: true }, false)).toBeUndefined();
    });

    test('圆形视频要正方形、不超过 60 秒', () => {
        expect(fileProblem('/tmp/a.mp4', 'video_note', 10, { ...video, width: 640, height: 480, duration: 5 }, false)?.detail).toContain('正方形');
        expect(fileProblem('/tmp/a.mp4', 'video_note', 10, { ...video, width: 480, height: 480, duration: 61 }, false)?.detail).toContain('60');
        expect(fileProblem('/tmp/a.mp4', 'video_note', 10, { ...video, width: 480, height: 480, duration: 60 }, false)).toBeUndefined();
        expect(fileProblem('/tmp/a.webm', 'video_note', 10, null, false)?.detail).toContain('.mp4');
    });
});

describe('downloadName', () => {
    test('文件名前带会话 id 和消息 id，不同频道的同一消息 id 不撞名', () => {
        const media = { type: 'document', fileName: 'report.pdf' } as never;

        expect(downloadName(-1001, '100', media)).toBe('-1001_100_report.pdf');
        expect(downloadName(-1002, '100', media)).toBe('-1002_100_report.pdf');
    });

    test('文件名里的路径被去掉，没有文件名时按类型给扩展名', () => {
        expect(downloadName(5, '1', { type: 'document', fileName: '../../etc/x.txt' } as never)).toBe('5_1_x.txt');
        expect(downloadName(5, '1', { type: 'photo', fileName: null } as never)).toBe('5_1.jpg');
        expect(downloadName(5, '1', { type: 'voice' } as never)).toBe('5_1.ogg');
    });

    test('贴纸按实际类型命名', () => {
        expect(downloadName(5, '1', { type: 'sticker', sourceType: 'video', fileName: 'sticker.webp' } as never)).toBe('5_1_sticker.webm');
        expect(downloadName(5, '1', { type: 'sticker', sourceType: 'animated', fileName: 'AnimatedSticker.tgs' } as never)).toBe('5_1_AnimatedSticker.tgs');
        expect(downloadName(5, '1', { type: 'sticker', sourceType: 'static', fileName: null } as never)).toBe('5_1_sticker.webp');
    });
});

describe('freePath', () => {
    test('不存在时原样返回，存在时依次加 (2)、(3)', async () => {
        const taken = new Set(['/d/a.pdf', '/d/a(2).pdf']);
        const reserve = async (path: string) => !taken.has(path) && !!taken.add(path);

        expect(await freePath('/d/b.pdf', reserve)).toBe('/d/b.pdf');
        expect(await freePath('/d/a.pdf', reserve)).toBe('/d/a(3).pdf');
    });

    test('真实目录里当场占住文件，同时发起的调用拿到不同的名字，已有文件不被截断', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'freepath-test-'));

        try {
            await writeFile(join(dir, 'a.pdf'), 'keep');

            const names = await Promise.all([freePath(join(dir, 'a.pdf')), freePath(join(dir, 'a.pdf')), freePath(join(dir, 'a.pdf'))]);

            expect(new Set(names).size).toBe(3);
            expect(names).not.toContain(join(dir, 'a.pdf'));
            expect(await Bun.file(join(dir, 'a.pdf')).text()).toBe('keep');
            expect(await Promise.all(names.map((name) => Bun.file(name).exists()))).toEqual([true, true, true]);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });
});

describe('prepareFile 与 buildMedia（真实文件）', () => {
    test('读不到的文件返回 InvalidInput', async () => {
        const result = await prepareFile('/tmp/definitely-missing.png', { as_document: false, spoiler: false });

        expect(result instanceof Error && result.detail).toContain('没有这个文件');
    });

    test('文本按文件发并带上文件大小，语音扩展名不对时报错', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'files-test-'));
        const file = join(dir, 'a.txt');

        try {
            await writeFile(file, 'hello');

            const { media, cleanup } = await buildMedia(file);

            cleanup();
            expect(media).toMatchObject({ type: 'document', fileName: 'a.txt', fileSize: 5 });
            await expect(buildMedia(file, { role: 'voice' })).rejects.toMatchObject({ detail: expect.stringContaining('.ogg') });
        } finally {
            await rm(dir, { recursive: true });
        }
    });
});
