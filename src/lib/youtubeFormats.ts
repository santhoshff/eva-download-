import type { MediaFormat } from "./media";

export interface RawYouTubeFormat {
  itag?: number | undefined;
  url?: string | undefined;
  mimeType?: string | undefined;
  height?: number | undefined;
  qualityLabel?: string | undefined;
  fps?: number | undefined;
  bitrate?: number | undefined;
  contentLength?: string | number | undefined;
}

function effectiveResolution(rawHeight: unknown, rawLabel?: unknown): number {
  const m = /^(\d{3,4})p/i.exec(String(rawLabel || "").trim());
  if (m?.[1]) {
    const parsed = Number(m[1]);
    if (parsed >= 144) return parsed;
  }
  return Number(rawHeight || 0);
}

function qualityTagForHeight(height: number, rawLabel?: unknown): string {
  const base =
    typeof rawLabel === "string" && /^\d{3,4}p/i.test(rawLabel)
      ? rawLabel.replace(/\s.*$/, "")
      : `${height}p`;
  if (height >= 2160) return `${base} 4K`;
  if (height >= 1440) return `${base} 2K`;
  if (height === 1080) return `${base} Full HD`;
  if (height === 720) return `${base} HD`;
  return base;
}

function scoreAdaptiveVideoCandidate(f: RawYouTubeFormat): number {
  const mime = String(f.mimeType || "").toLowerCase();
  const fps = Number(f.fps || 30);
  const bitrate = Number(f.bitrate || 0);
  // Universal H.264 (avc1) plays and muxes everywhere across Android MediaMuxer
  const codecScore = mime.includes("avc1") ? 10_000_000 : mime.includes("av01") ? 100_000 : 1_000;
  const fpsScore = fps >= 50 ? 50_000 : fps * 100;
  return codecScore + fpsScore + Math.min(bitrate / 1000, 49_999);
}

/**
 * Builds deduplicated, sorted YouTube video qualities (2160p -> 144p) + audio tracks.
 * Attaches best AAC audioUrl onto adaptive MP4 video tracks so Android MediaMuxer can mux Video+Audio.
 */
export function buildYouTubeFormatList(params: {
  progList: RawYouTubeFormat[];
  allAdaptive: RawYouTubeFormat[];
  durationSec: number;
}): MediaFormat[] {
  const { progList, allAdaptive, durationSec } = params;

  // 1. Gather adaptive audio streams (sorted best bitrate first)
  const audioCandidates = allAdaptive
    .filter(
      (f): f is RawYouTubeFormat & { url: string } =>
        typeof f?.url === "string" &&
        f.url.startsWith("http") &&
        String(f?.mimeType || "")
          .toLowerCase()
          .startsWith("audio/"),
    )
    .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0));

  // Best M4A (AAC) stream for MP4 + Audio muxing
  const aacAudioList = audioCandidates.filter((af) =>
    String(af.mimeType || "")
      .toLowerCase()
      .includes("audio/mp4"),
  );
  const bestAacAudio = aacAudioList[0];

  const audioFormats: MediaFormat[] = [];
  const seenAudio = new Set<string>();
  for (const af of audioCandidates) {
    const mime = String(af.mimeType || "").toLowerCase();
    const isOpus = mime.includes("opus") || mime.includes("webm");
    const kbps = Math.round(Number(af.bitrate || 0) / 1000) || (isOpus ? 160 : 128);
    const ext = isOpus ? "webm" : "m4a";
    const key = `${ext}-${Math.round(kbps / 16)}`;
    if (seenAudio.has(key)) continue;
    seenAudio.add(key);
    const sizeNum = Number(af.contentLength) || 0;
    audioFormats.push({
      id: `yt-audio-${af.itag || key}`,
      kind: "audio",
      label: `${kbps} kbps (${ext.toUpperCase()})`,
      kbps,
      codec: isOpus ? "opus" : "aac",
      sizeBytes: sizeNum || (durationSec ? Math.round((kbps * 1000 * durationSec) / 8) : undefined),
      sizeExact: sizeNum > 0,
      ext,
      directUrl: af.url,
    });
    if (audioFormats.length >= 3) break;
  }

  // 2. Collect progressive (single-file Video + Audio) MP4 streams by resolution
  const progByHeight = new Map<number, MediaFormat>();
  for (const f of progList) {
    if (typeof f?.url !== "string" || !f.url.startsWith("http")) continue;
    const h = effectiveResolution(f.height || 360, f.qualityLabel);
    if (h < 144 || progByHeight.has(h)) continue;
    const tag = qualityTagForHeight(h, f.qualityLabel);
    const sizeNum = Number(f.contentLength) || 0;
    progByHeight.set(h, {
      id: `yt-prog-${f.itag || h}`,
      kind: "video",
      label: `${tag} (MP4 · Video + Audio)`,
      height: h,
      codec: "h264",
      sizeBytes:
        sizeNum || (durationSec ? Math.round((durationSec / 60) * 10 * 1024 * 1024) : undefined),
      sizeExact: sizeNum > 0,
      ext: "mp4",
      directUrl: f.url,
    });
  }

  // 3. Collect ALL adaptive MP4 video streams (2160p, 1440p, 1080p, 720p, 480p, 360p, 240p, 144p)
  const bestAdaptiveByHeight = new Map<number, RawYouTubeFormat & { url: string }>();
  for (const vf of allAdaptive) {
    if (typeof vf?.url !== "string" || !vf.url.startsWith("http")) continue;
    const mime = String(vf.mimeType || "").toLowerCase();
    if (!mime.startsWith("video/mp4")) continue;
    const h = effectiveResolution(vf.height, vf.qualityLabel);
    if (h < 144) continue;
    const current = bestAdaptiveByHeight.get(h);
    if (!current || scoreAdaptiveVideoCandidate(vf) > scoreAdaptiveVideoCandidate(current)) {
      bestAdaptiveByHeight.set(h, vf as RawYouTubeFormat & { url: string });
    }
  }

  const videoFormats: MediaFormat[] = [...progByHeight.values()];
  const audioSize = bestAacAudio ? Number(bestAacAudio.contentLength) || 0 : 0;

  for (const [h, vf] of bestAdaptiveByHeight.entries()) {
    // Prefer single-file progressive MP4 if this resolution already has one
    if (progByHeight.has(h)) continue;
    const tag = qualityTagForHeight(h, vf.qualityLabel);
    const mime = String(vf.mimeType || "").toLowerCase();
    const codec = mime.includes("avc1") ? "h264" : mime.includes("av01") ? "av1" : "mp4";
    const vSize = Number(vf.contentLength) || 0;
    const combinedSize = vSize > 0 ? vSize + audioSize : undefined;
    videoFormats.push({
      id: `yt-hd-${vf.itag || h}`,
      kind: "video",
      label: bestAacAudio ? `${tag} (MP4 · Video + Audio)` : `${tag} (Video only · No audio)`,
      height: h,
      codec,
      sizeBytes: combinedSize,
      sizeExact: vSize > 0 && (!bestAacAudio || audioSize > 0),
      ext: "mp4",
      directUrl: vf.url,
      audioUrl: bestAacAudio?.url,
    });
  }

  // Sort video options descending by resolution: 2160p 4K -> 1440p 2K -> 1080p -> 720p -> 480p -> 360p -> 240p -> 144p
  videoFormats.sort((a, b) => (b.height ?? 0) - (a.height ?? 0));

  const out: MediaFormat[] = [...videoFormats, ...audioFormats];

  // 4. Fallback audio from progressive stream if no adaptive audio was present
  if (!out.some((f) => f.kind === "audio") && videoFormats[0]?.directUrl) {
    out.push({
      id: "yt-audio-prog",
      kind: "audio",
      label: "Original Audio (M4A)",
      codec: "aac",
      sizeBytes: durationSec ? Math.round((durationSec / 60) * 1.5 * 1024 * 1024) : undefined,
      sizeExact: false,
      ext: "m4a",
      directUrl: videoFormats[0].directUrl,
    });
  }

  return out;
}
