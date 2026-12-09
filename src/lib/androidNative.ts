import type { MediaFormat, MediaInfo } from "./media";
import {
  ANDROID_VR_UA,
  ANDROID_YT_UA,
  extractYouTubeId,
  getGoogleVideoHeaders,
} from "./youtubeConstants";

interface AndroidBridge {
  isEvaNative?: () => boolean;
  httpRequestAsync?: (
    reqId: string,
    url: string,
    method: string,
    headersJson: string,
    body: string,
  ) => void;
  downloadUrlDirect?: (
    jobId: string,
    url: string,
    headersJson: string,
    fileName: string,
    mimeType: string,
  ) => void;
  cancelNativeDownload?: (jobId: string) => void;
}

type NativeEvent =
  | { type: "http"; reqId: string; ok: boolean; status: number; body?: string; error?: string }
  | { type: "dl_progress"; jobId: string; received: number; total: number; speedBps: number }
  | { type: "dl_done"; jobId: string; fileName: string; sizeBytes: number }
  | { type: "dl_error"; jobId: string; aborted?: boolean; error: string };

const httpWaiters = new Map<
  string,
  (ev: Extract<NativeEvent, { type: "http" }>) => void
>();
const dlWaiters = new Map<
  string,
  {
    onProgress: (received: number, total: number, speedBps: number) => void;
    resolve: (res: { fileName: string; sizeBytes: number }) => void;
    reject: (err: Error) => void;
  }
>();

function ensureDispatcher() {
  if (typeof window === "undefined") return;
  const w = window as Window & {
    __evaNativeEvent?: (rawJson: string) => void;
    AndroidEvaBridge?: AndroidBridge;
  };
  if (!w.__evaNativeEvent) {
    w.__evaNativeEvent = (rawJson: string) => {
      try {
        const ev = JSON.parse(rawJson) as NativeEvent;
        if (ev.type === "http") {
          const cb = httpWaiters.get(ev.reqId);
          if (cb) {
            httpWaiters.delete(ev.reqId);
            cb(ev);
          }
        } else if (ev.type === "dl_progress") {
          dlWaiters.get(ev.jobId)?.onProgress(ev.received, ev.total, ev.speedBps);
        } else if (ev.type === "dl_done") {
          const d = dlWaiters.get(ev.jobId);
          if (d) {
            dlWaiters.delete(ev.jobId);
            d.resolve({ fileName: ev.fileName, sizeBytes: ev.sizeBytes });
          }
        } else if (ev.type === "dl_error") {
          const d = dlWaiters.get(ev.jobId);
          if (d) {
            dlWaiters.delete(ev.jobId);
            const err = new Error(ev.aborted ? "Download cancelled." : ev.error);
            if (ev.aborted) err.name = "AbortError";
            d.reject(err);
          }
        }
      } catch {
        // ignore malformed bridge event
      }
    };
  }
}

function getBridge(): AndroidBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { AndroidEvaBridge?: AndroidBridge }).AndroidEvaBridge;
}

export function hasNativeHttp(): boolean {
  return Boolean(getBridge()?.httpRequestAsync);
}

export function hasNativeDirectDownloader(): boolean {
  return Boolean(getBridge()?.downloadUrlDirect);
}

export function nativeHttpRequest(
  url: string,
  opts: { method?: "GET" | "POST"; headers?: Record<string, string>; body?: string } = {},
): Promise<{ ok: boolean; status: number; body: string }> {
  const bridge = getBridge();
  if (!bridge?.httpRequestAsync) {
    return Promise.reject(new Error("Native HTTP bridge unavailable"));
  }
  ensureDispatcher();
  const reqId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      httpWaiters.delete(reqId);
      reject(new Error("Native HTTP request timed out"));
    }, 15_000);
    httpWaiters.set(reqId, (ev) => {
      window.clearTimeout(timer);
      if (ev.error && !ev.status) {
        reject(new Error(ev.error));
      } else {
        resolve({ ok: ev.ok, status: ev.status, body: ev.body || "" });
      }
    });
    bridge.httpRequestAsync!(
      reqId,
      url,
      opts.method ?? "GET",
      JSON.stringify(opts.headers ?? {}),
      opts.body ?? "",
    );
  });
}

let cachedVisitor: { value: string; expiresAt: number } | null = null;

async function fetchNativeVisitorData(): Promise<string> {
  if (cachedVisitor && cachedVisitor.expiresAt > Date.now()) {
    return cachedVisitor.value;
  }
  try {
    const res = await nativeHttpRequest("https://www.youtube.com/sw.js_data", {
      method: "GET",
      headers: { "User-Agent": ANDROID_YT_UA },
    });
    const m = /"(Cg[a-zA-Z0-9_%-]+)"/.exec(res.body);
    if (m?.[1]) {
      const val = decodeURIComponent(m[1]);
      cachedVisitor = { value: val, expiresAt: Date.now() + 30 * 60_000 };
      return val;
    }
  } catch {
    // ignore
  }
  return "";
}

/**
 * Extracts YouTube & Shorts directly on the Android device's own IP (bypassing cloud datacenter bot-checks).
 * Uses ANDROID 21.03.36 (which works for Shorts + full MP4 downloads) and ANDROID_VR 1.60.19.
 */
export async function extractYouTubeOnDevice(url: string): Promise<MediaInfo | null> {
  if (!hasNativeHttp()) return null;
  const videoId = extractYouTubeId(url);
  if (!videoId) return null;

  const visitorData = await fetchNativeVisitorData();

  const callAndroidPlayer = async () => {
    try {
      const res = await nativeHttpRequest(
        "https://www.youtube.com/youtubei/v1/player?prettyPrint=false&alt=json",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "User-Agent": ANDROID_YT_UA,
            Origin: "https://www.youtube.com",
            "X-Goog-Api-Format-Version": "2",
            ...(visitorData ? { "X-Goog-Visitor-Id": visitorData } : {}),
            "X-YouTube-Client-Name": "3",
            "X-YouTube-Client-Version": "21.03.36",
          },
          body: JSON.stringify({
            videoId,
            racyCheckOk: true,
            contentCheckOk: true,
            playbackContext: {
              contentPlaybackContext: {
                vis: 0,
                splay: false,
                lactMilliseconds: "-1",
                signatureTimestamp: 20793,
              },
            },
            context: {
              client: {
                hl: "en",
                gl: "US",
                ...(visitorData ? { visitorData } : {}),
                clientName: "ANDROID",
                clientVersion: "21.03.36",
                osName: "Android",
                osVersion: "16",
                androidSdkVersion: 35,
                deviceMake: "Samsung",
                deviceModel: "SM-S908E",
              },
              user: { enableSafetyMode: false, lockedSafetyMode: false },
            },
          }),
        },
      );
      if (!res.ok) return null;
      return JSON.parse(res.body) as any;
    } catch {
      return null;
    }
  };

  const callVrPlayer = async () => {
    try {
      const res = await nativeHttpRequest(
        "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "User-Agent": ANDROID_VR_UA },
          body: JSON.stringify({
            context: {
              client: {
                clientName: "ANDROID_VR",
                clientVersion: "1.60.19",
                deviceMake: "Oculus",
                deviceModel: "Quest 3",
                androidSdkVersion: 32,
                osName: "Android",
                osVersion: "12L",
                hl: "en",
                gl: "US",
              },
            },
            videoId,
            contentCheckOk: true,
            racyCheckOk: true,
          }),
        },
      );
      if (!res.ok) return null;
      return JSON.parse(res.body) as any;
    } catch {
      return null;
    }
  };

  const [androidJson, vrJson] = await Promise.all([callAndroidPlayer(), callVrPlayer()]);

  const active =
    androidJson?.playabilityStatus?.status === "OK"
      ? androidJson
      : vrJson?.playabilityStatus?.status === "OK"
        ? vrJson
        : null;
  if (!active) return null;

  const details = active.videoDetails || androidJson?.videoDetails || vrJson?.videoDetails || {};
  const title =
    typeof details.title === "string" && details.title.trim() ? details.title : "YouTube Video";
  const author =
    typeof details.author === "string" && details.author.trim()
      ? details.author
      : "YouTube Creator";
  const durationSec = Math.round(Number(details.lengthSeconds) || 0);
  const thumbs: any[] = details.thumbnail?.thumbnails || [];
  const thumbnail =
    (typeof thumbs[thumbs.length - 1]?.url === "string" ? thumbs[thumbs.length - 1].url : "") ||
    `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

  const formats: MediaFormat[] = [];
  const seen = new Set<string>();

  const progList: any[] = [
    ...(Array.isArray(androidJson?.streamingData?.formats) ? androidJson.streamingData.formats : []),
    ...(Array.isArray(vrJson?.streamingData?.formats) ? vrJson.streamingData.formats : []),
  ];

  for (const f of progList) {
    if (typeof f?.url !== "string") continue;
    const h = Number(f.height || 360);
    const qLabel = typeof f.qualityLabel === "string" ? f.qualityLabel : `${h}p`;
    if (seen.has(`prog-${qLabel}`)) continue;
    seen.add(`prog-${qLabel}`);
    formats.push({
      id: `yt-prog-${f.itag || qLabel}`,
      kind: "video",
      label: `${qLabel} (MP4 · Video + Audio)`,
      height: h,
      codec: "h264",
      sizeBytes:
        Number(f.contentLength) ||
        (durationSec ? Math.round((durationSec / 60) * 10 * 1024 * 1024) : undefined),
      sizeExact: Boolean(f.contentLength),
      ext: "mp4",
      directUrl: f.url,
    });
  }

  // Adaptive formats from ANDROID_VR (direct URLs that allow full download)
  const vrAdaptive: any[] = Array.isArray(vrJson?.streamingData?.adaptiveFormats)
    ? vrJson.streamingData.adaptiveFormats
    : [];

  const audioSorted = vrAdaptive
    .filter((f) => typeof f?.url === "string" && String(f?.mimeType || "").startsWith("audio/"))
    .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0));
  const seenAudio = new Set<string>();
  for (const af of audioSorted) {
    const mime = String(af.mimeType || "").toLowerCase();
    const isOpus = mime.includes("opus") || mime.includes("webm");
    const kbps = Math.round(Number(af.bitrate || 0) / 1000) || (isOpus ? 160 : 128);
    const ext = isOpus ? "webm" : "m4a";
    const key = `${ext}-${Math.round(kbps / 16)}`;
    if (seenAudio.has(key)) continue;
    seenAudio.add(key);
    formats.push({
      id: `yt-audio-${af.itag || key}`,
      kind: "audio",
      label: `${kbps} kbps (${ext.toUpperCase()})`,
      kbps,
      codec: isOpus ? "opus" : "aac",
      sizeBytes:
        Number(af.contentLength) ||
        (durationSec ? Math.round((kbps * 1000 * durationSec) / 8) : undefined),
      sizeExact: Boolean(af.contentLength),
      ext,
      directUrl: af.url,
    });
    if (seenAudio.size >= 3) break;
  }

  const videoOnly = vrAdaptive
    .filter((f) => typeof f?.url === "string" && String(f?.mimeType || "").startsWith("video/mp4"))
    .sort((a, b) => Number(b.height || 0) - Number(a.height || 0));
  for (const vf of videoOnly) {
    const h = Number(vf.height || 0);
    if (h < 720) continue;
    const qLabel = typeof vf.qualityLabel === "string" ? vf.qualityLabel : `${h}p`;
    if (seen.has(`vo-${h}`)) continue;
    seen.add(`vo-${h}`);
    formats.push({
      id: `yt-hd-${vf.itag || h}`,
      kind: "video",
      label: `${qLabel} (Video only · No audio)`,
      height: h,
      codec: "h264",
      sizeBytes: Number(vf.contentLength) || undefined,
      sizeExact: Boolean(vf.contentLength),
      ext: "mp4",
      directUrl: vf.url,
    });
    if (seen.size >= 5) break;
  }

  if (!formats.some((f) => f.kind === "audio") && formats[0]?.directUrl) {
    formats.push({
      id: "yt-audio-prog",
      kind: "audio",
      label: "Original Audio (M4A)",
      codec: "aac",
      ext: "m4a",
      directUrl: formats[0].directUrl,
    });
  }

  if (formats.length === 0) return null;

  return {
    url,
    platform: "youtube",
    siteName: "YouTube",
    title,
    author,
    thumbnail,
    durationSec: durationSec || 60,
    formats,
    demo: false,
  };
}

export function downloadUrlNatively(
  directUrl: string,
  pageUrl: string,
  fileName: string,
  mimeType: string,
  onProgress: (received: number, total: number, speedBps: number) => void,
  signal?: AbortSignal,
): Promise<{ fileName: string; sizeBytes: number }> {
  const bridge = getBridge();
  if (!bridge?.downloadUrlDirect) {
    return Promise.reject(new Error("Native direct downloader unavailable"));
  }
  ensureDispatcher();
  const jobId = `dl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const headers = directUrl.includes("googlevideo.com")
    ? getGoogleVideoHeaders(directUrl)
    : {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "*/*",
        Referer: pageUrl,
      };

  return new Promise((resolve, reject) => {
    const onAbort = () => bridge.cancelNativeDownload?.(jobId);
    if (signal) {
      if (signal.aborted) {
        onAbort();
        const err = new Error("Download cancelled.");
        err.name = "AbortError";
        reject(err);
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    dlWaiters.set(jobId, {
      onProgress,
      resolve: (res) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(res);
      },
      reject: (err) => {
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      },
    });
    bridge.downloadUrlDirect!(jobId, directUrl, JSON.stringify(headers), fileName, mimeType);
  });
}
