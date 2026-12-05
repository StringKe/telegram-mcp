import { z } from 'zod';

/** ffprobe 读出的媒体信息。每一项都可能缺：文件没有对应的流、或 ffprobe 没给出。 */
export type MediaInfo = Readonly<{
    /** 秒，视频保留三位小数。 */
    duration?: number;
    /** 已按旋转角度换算成播放时看到的宽高。 */
    width?: number;
    height?: number;
    hasVideo: boolean;
    hasAudio: boolean;
    videoCodec?: string;
    title?: string;
    performer?: string;
}>;

const PROBE_TIMEOUT_MS = 8000;

/** daemon 由 launchd 或 systemd 拉起时 PATH 往往很短，PATH 里找不到再试常见的安装位置。 */
const FALLBACK_BINARIES = ['/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe', '/usr/bin/ffprobe'];

export function findFfprobe(): string {
    return Bun.which('ffprobe') ?? FALLBACK_BINARIES.find((candidate) => Bun.file(candidate).size > 0) ?? 'ffprobe';
}

const Tags = z.record(z.string(), z.unknown());

const Stream = z.object({
    codec_type: z.string().optional(),
    codec_name: z.string().optional(),
    width: z.number().optional(),
    height: z.number().optional(),
    duration: z.string().optional(),
    tags: Tags.optional(),
    disposition: z.object({ attached_pic: z.number().optional() }).optional(),
    side_data_list: z.array(z.record(z.string(), z.unknown())).optional(),
});

const Probe = z.object({
    streams: z.array(Stream).default([]),
    format: z.object({ duration: z.string().optional(), tags: Tags.optional() }).optional(),
});

type StreamInfo = z.infer<typeof Stream>;

function seconds(value: string | undefined): number | undefined {
    const parsed = value === undefined ? Number.NaN : Number(value);

    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/** 标签的键大小写不一（TITLE、title），按小写匹配；取第一个非空值。 */
function tag(sources: readonly (Readonly<Record<string, unknown>> | undefined)[], ...names: readonly string[]): string | undefined {
    for (const name of names) {
        for (const source of sources) {
            for (const [key, value] of Object.entries(source ?? {})) {
                if (key.toLowerCase() === name && typeof value === 'string' && value.trim() !== '') {
                    return value.trim();
                }
            }
        }
    }

    return undefined;
}

/** 手机拍的竖屏视频常存成横向像素加 90 度旋转，Telegram 要的是播放时的宽高。 */
function rotation(stream: StreamInfo): number {
    const fromTag = Number(stream.tags?.['rotate']);
    const fromSideData = stream.side_data_list?.map((item) => Number(item['rotation'])).find((value) => Number.isFinite(value));
    const degrees = Number.isFinite(fromTag) && stream.tags?.['rotate'] !== undefined ? fromTag : (fromSideData ?? 0);

    return Math.abs(Math.round(degrees)) % 180;
}

const rounded = (value: number): number => Math.round(value * 1000) / 1000;

/** 解析 ffprobe -print_format json 的输出。不是预期的结构时返回 null。 */
export function parseProbe(raw: unknown): MediaInfo | null {
    const parsed = Probe.safeParse(raw);

    if (!parsed.success) {
        return null;
    }

    const { streams, format } = parsed.data;
    // 封面图在 ffprobe 里是一路 attached_pic 视频流，音乐文件不能把它当视频。
    const video = streams.find((stream) => stream.codec_type === 'video' && stream.disposition?.attached_pic !== 1 && stream.width !== undefined && stream.height !== undefined);
    const audio = streams.find((stream) => stream.codec_type === 'audio');
    const swap = video !== undefined && rotation(video) === 90;
    const duration = seconds(format?.duration) ?? seconds(video?.duration) ?? seconds(audio?.duration);
    const tags = [format?.tags, audio?.tags];
    const title = tag(tags, 'title');
    const performer = tag(tags, 'artist', 'album_artist', 'performer');

    return {
        hasVideo: video !== undefined,
        hasAudio: audio !== undefined,
        ...(duration === undefined ? {} : { duration: rounded(duration) }),
        ...(video?.width === undefined || video.height === undefined ? {} : { width: swap ? video.height : video.width, height: swap ? video.width : video.height }),
        ...(video?.codec_name === undefined ? {} : { videoCodec: video.codec_name }),
        ...(title === undefined ? {} : { title }),
        ...(performer === undefined ? {} : { performer }),
    };
}

/** binary 和 timeoutMs 给测试用。 */
export type ProbeOptions = Readonly<{ binary?: string; timeoutMs?: number }>;

/**
 * 用 ffprobe 读文件的时长、宽高和标签。没装 ffprobe、超时、文件读不出来都返回 null，调用方照常发送。
 * 参数用数组传，不经过 shell；只放行 file 协议，免得恶意的播放列表文件让 ffprobe 去访问网络。
 */
export async function probeMedia(file: string, { binary = findFfprobe(), timeoutMs = PROBE_TIMEOUT_MS }: ProbeOptions = {}): Promise<MediaInfo | null> {
    let child: ReturnType<typeof Bun.spawn>;

    try {
        child = Bun.spawn([binary, '-v', 'error', '-protocol_whitelist', 'file', '-print_format', 'json', '-show_format', '-show_streams', file], {
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'ignore',
        });
    } catch {
        return null;
    }

    const timer = setTimeout(() => child.kill(), timeoutMs);

    try {
        const [output, code] = await Promise.all([new Response(child.stdout as ReadableStream).text(), child.exited]);

        return code === 0 ? parseProbe(JSON.parse(output)) : null;
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

/** Telegram 对图片的限制：宽加高不超过 10000，长边不超过短边的 20 倍。符合时返回 undefined。 */
export function photoProblem(width: number, height: number): string | undefined {
    if (width <= 0 || height <= 0) {
        return undefined;
    }

    if (width + height > 10_000) {
        return `图片尺寸 ${width}x${height} 的宽加高超过 10000`;
    }

    const ratio = Math.max(width, height) / Math.min(width, height);

    return ratio > 20 ? `图片尺寸 ${width}x${height} 的长宽比超过 20` : undefined;
}
