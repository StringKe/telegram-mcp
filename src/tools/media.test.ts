import { describe, expect, test } from 'bun:test';

import type { MediaInfo } from '../probe.ts';
import { videoStickerProblem } from './media.ts';

const good: MediaInfo = { hasVideo: true, hasAudio: false, duration: 2.5, width: 512, height: 288, videoCodec: 'vp9' };

describe('videoStickerProblem', () => {
    test('符合要求的 WebM 通过，竖屏和正方形也通过', () => {
        expect(videoStickerProblem(100 * 1024, good)).toBeUndefined();
        expect(videoStickerProblem(100 * 1024, { ...good, width: 288, height: 512 })).toBeUndefined();
        expect(videoStickerProblem(256 * 1024, { ...good, width: 512, height: 512, duration: 3 })).toBeUndefined();
    });

    test('超过 256 KB 被拒，没有 ffprobe 信息时只查大小', () => {
        expect(videoStickerProblem(256 * 1024 + 1, good)).toContain('256 KB');
        expect(videoStickerProblem(256 * 1024 + 1, null)).toContain('256 KB');
        expect(videoStickerProblem(1024, null)).toBeUndefined();
    });

    test('超过 3 秒被拒', () => {
        expect(videoStickerProblem(1024, { ...good, duration: 3.5 })).toContain('3 秒');
    });

    test('不是 VP9 被拒，读不出编码时不查', () => {
        expect(videoStickerProblem(1024, { ...good, videoCodec: 'h264' })).toContain('VP9');
        expect(videoStickerProblem(1024, { hasVideo: true, hasAudio: false })).toBeUndefined();
    });

    test('带音轨被拒', () => {
        expect(videoStickerProblem(1024, { ...good, hasAudio: true })).toContain('音轨');
    });

    test('尺寸必须一边正好 512、另一边不超过 512', () => {
        expect(videoStickerProblem(1024, { ...good, width: 1920, height: 1080 })).toContain('1920x1080');
        expect(videoStickerProblem(1024, { ...good, width: 400, height: 300 })).toContain('400x300');
        expect(videoStickerProblem(1024, { ...good, width: 512, height: 600 })).toContain('512');
    });
});
