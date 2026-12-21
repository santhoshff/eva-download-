import type { MediaFormat, MediaInfo } from "./media";
import { buildYouTubeFormatList, type RawYouTubeFormat } from "./youtubeFormats";
import {
  ANDROID_VR_UA,
  ANDROID_YT_UA,
  IOS_YT_UA,
  extractYouTubeId,
  getGoogleVideoHeaders,
} from "./youtubeConstants";
import { extractInstagramWithHttp, instagramMediaToMediaInfo } from "./instagram";

const VISIONOS_UA = "com.google.ios.youtube/1.0 (Apple Vision; U; CPU visionOS 1_0 like Mac OS X)";

interface AndroidBridge {
  isEvaNative?: () => boolean;
  hasNativeMuxer?: () => boolean;
  getAndroidSdkInt?: () => number;
  canDrawOverlays?: () => boolean;
  requestOverlayPermission?: () => void;
  isFloatingBubbleActive?: () => boolean;
  startFloatingBubble?: () => string;
  stopFloatingBubble?: () => void;
  readNativeClipboard?: () => string;
  consumePendingNativeEvents?: () => string;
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
  downloadMuxedDirect?: (
    jobId: string,
    videoUrl: string,
    videoHeadersJson: string,
    audioUrl: string,
    audioHeadersJson: string,
    fileName: string,
    mimeType: string,
  ) => void;
  cancelNativeDownload?: (jobId: string) => void;
}

type NativeEvent =
  | {
      type: "http";
      reqId: string;
      ok: boolean;
      status: number;
      url?: string;
      setCookies?: string[];
      body?: string;
      error?: string;
    }
  | { type: "dl_progress"; jobId: string; received: number; total: number; speedBps: number }
  | { type: "dl_done"; jobId: string; fileName: string; sizeBytes: number }
  | { type: "dl_error"; jobId: string; aborted?: boolean; error: string }
  | { type: "clipboard_url"; url: string; fromBubble?: boolean };

const clipListeners = new Set<(url: string, fromBubble: boolean) => void>();

const httpWaiters = new Map<string, (ev: Extract<NativeEvent, { type: "http" }>) => void>();
const dlWaiters = new Map<
  string,
  {
    onProgress: (received: number, total: number, speedBps: number) => void;
    resolve: (res: { fileName: string; sizeBytes: number }) => void;
    reject: (err: Error) => void;
  }
>();

function dispatchNativeEventJson(rawJson: string) {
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
    } else if (ev.type === "clipboard_url" && ev.url) {
      for (const listener of clipListeners) {
        listener(ev.url, Boolean(ev.fromBubble));
      }
    }
  } catch {
    // ignore malformed bridge event
  }
}

function ensureDispatcher() {
  if (typeof window === "undefined") return;
  const w = window as Window & {
    __evaNativeEvent?: (rawJson: string) => void;
    AndroidEvaBridge?: AndroidBridge;
  };
  if (!w.__evaNativeEvent) {
    w.__evaNativeEvent = dispatchNativeEventJson;
    try {
      const rawPending = w.AndroidEvaBridge?.consumePendingNativeEvents?.();
      if (rawPending) {
        const list = JSON.parse(rawPending) as unknown;
        if (Array.isArray(list)) {
          queueMicrotask(() => {
            for (const item of list) {
              if (typeof item === "string") dispatchNativeEventJson(item);
            }
          });
        }
      }
    } catch {
      // ignore pending event parse error
    }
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

export function hasNativeMuxer(): boolean {
  return Boolean(getBridge()?.hasNativeMuxer?.() && getBridge()?.downloadMuxedDirect);
}

export function hasFloatingBubbleSupport(): boolean {
  return Boolean(getBridge()?.startFloatingBubble && getBridge()?.stopFloatingBubble);
}

export function canDrawOverlays(): boolean {
  return Boolean(getBridge()?.canDrawOverlays?.());
}

export function isFloatingBubbleActive(): boolean {
  return Boolean(getBridge()?.isFloatingBubbleActive?.());
}

export function getAndroidSdkInt(): number {
  return Number(getBridge()?.getAndroidSdkInt?.() ?? 0);
}

export function startFloatingBubble(): "started" | "needs_overlay_permission" | "unavailable" {
  const b = getBridge();
  if (!b?.startFloatingBubble) return "unavailable";
  const res = b.startFloatingBubble();
  if (res === "needs_overlay_permission") return "needs_overlay_permission";
  if (res === "started") return "started";
  return "unavailable";
}

export function stopFloatingBubble(): void {
  getBridge()?.stopFloatingBubble?.();
}

export function readNativeClipboard(): string {
  try {
    return getBridge()?.readNativeClipboard?.() ?? "";
  } catch {
    return "";
  }
}

export function onNativeClipboardUrl(cb: (url: string, fromBubble: boolean) => void): () => void {
  ensureDispatcher();
  clipListeners.add(cb);
  return () => {
    clipListeners.delete(cb);
  };
}

export function nativeHttpRequest(
  url: string,
  opts: { method?: "GET" | "POST"; headers?: Record<string, string>; body?: string } = {},
): Promise<{ ok: boolean; status: number; url: string; setCookies: string[]; body: string }> {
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
        resolve({
          ok: ev.ok,
          status: ev.status,
          url: ev.url || url,
          setCookies: Array.isArray(ev.setCookies) ? ev.setCookies : [],
          body: ev.body || "",
        });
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

interface NativeInnertubeResponse {
  playabilityStatus?: { status?: string };
  videoDetails?: {
    title?: string;
    author?: string;
    lengthSeconds?: string | number;
    thumbnail?: { thumbnails?: Array<{ url?: string }> };
  };
  streamingData?: {
    formats?: RawYouTubeFormat[];
    adaptiveFormats?: RawYouTubeFormat[];
  };
}

/**
 * Extracts YouTube & Shorts directly on the Android device's own IP (bypassing cloud datacenter bot-checks).
 * Uses ANDROID 21.03.36, ANDROID_VR 1.65.10 (with visitorData), VISIONOS 0.1, and IOS 20.10.4 fallback.
 */
export async function extractYouTubeOnDevice(url: string): Promise<MediaInfo | null> {
  if (!hasNativeHttp()) return null;
  const videoId = extractYouTubeId(url);
  if (!videoId) return null;

  const visitorData = await fetchNativeVisitorData();

  const hasDirectStreamUrls = (resp: NativeInnertubeResponse | null): boolean => {
    if (resp?.playabilityStatus?.status !== "OK") return false;
    const prog = Array.isArray(resp.streamingData?.formats) ? resp.streamingData.formats : [];
    const adp = Array.isArray(resp.streamingData?.adaptiveFormats)
      ? resp.streamingData.adaptiveFormats
      : [];
    return [...prog, ...adp].some((f) => typeof f?.url === "string" && f.url.length > 0);
  };

  const callAndroidPlayer = async (): Promise<NativeInnertubeResponse | null> => {
    try {
      const res = await nativeHttpRequest(
        "https://www.youtube.com/youtubei/v1/player?prettyPrint=false&alt=json",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "User-Agent": ANDROID_YT_UA,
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
      return JSON.parse(res.body) as NativeInnertubeResponse;
    } catch {
      return null;
    }
  };

  const callVrPlayer = async (): Promise<NativeInnertubeResponse | null> => {
    try {
      const res = await nativeHttpRequest(
        "https://www.youtube.com/youtubei/v1/player?prettyPrint=false&alt=json",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "User-Agent": ANDROID_VR_UA,
            "X-Goog-Api-Format-Version": "2",
            ...(visitorData ? { "X-Goog-Visitor-Id": visitorData } : {}),
            "X-YouTube-Client-Name": "28",
            "X-YouTube-Client-Version": "1.65.10",
          },
          body: JSON.stringify({
            context: {
              client: {
                clientName: "ANDROID_VR",
                clientVersion: "1.65.10",
                ...(visitorData ? { visitorData } : {}),
                deviceMake: "Oculus",
                deviceModel: "Quest 3",
                androidSdkVersion: 32,
                osName: "Android",
                osVersion: "12L",
                hl: "en",
                gl: "US",
              },
              user: { enableSafetyMode: false, lockedSafetyMode: false },
            },
            videoId,
            contentCheckOk: true,
            racyCheckOk: true,
          }),
        },
      );
      if (!res.ok) return null;
      return JSON.parse(res.body) as NativeInnertubeResponse;
    } catch {
      return null;
    }
  };

  const callVisionOsPlayer = async (): Promise<NativeInnertubeResponse | null> => {
    try {
      const res = await nativeHttpRequest(
        "https://www.youtube.com/youtubei/v1/player?prettyPrint=false&alt=json",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "User-Agent": VISIONOS_UA,
            ...(visitorData ? { "X-Goog-Visitor-Id": visitorData } : {}),
          },
          body: JSON.stringify({
            context: {
              client: {
                clientName: "VISIONOS",
                clientVersion: "0.1",
                ...(visitorData ? { visitorData } : {}),
                osName: "visionOS",
                osVersion: "1.0",
                deviceMake: "Apple",
                deviceModel: "RealityDevice14,1",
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
      return JSON.parse(res.body) as NativeInnertubeResponse;
    } catch {
      return null;
    }
  };

  const callIosPlayer = async (): Promise<NativeInnertubeResponse | null> => {
    try {
      const res = await nativeHttpRequest(
        "https://www.youtube.com/youtubei/v1/player?prettyPrint=false&alt=json",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "User-Agent": IOS_YT_UA,
            "X-Goog-Api-Format-Version": "2",
            ...(visitorData ? { "X-Goog-Visitor-Id": visitorData } : {}),
            "X-YouTube-Client-Name": "5",
            "X-YouTube-Client-Version": "20.10.4",
          },
          body: JSON.stringify({
            context: {
              client: {
                clientName: "IOS",
                clientVersion: "20.10.4",
                ...(visitorData ? { visitorData } : {}),
                deviceMake: "Apple",
                deviceModel: "iPhone16,2",
                osName: "iPhone",
                osVersion: "18.3.2",
                hl: "en",
                gl: "US",
              },
              user: { enableSafetyMode: false, lockedSafetyMode: false },
            },
            videoId,
            contentCheckOk: true,
            racyCheckOk: true,
          }),
        },
      );
      if (!res.ok) return null;
      return JSON.parse(res.body) as NativeInnertubeResponse;
    } catch {
      return null;
    }
  };

  const [iosJson, androidJson, vrJson] = await Promise.all([
    callIosPlayer(),
    callAndroidPlayer(),
    callVrPlayer(),
  ]);

  const iosOk = hasDirectStreamUrls(iosJson) ? iosJson : null;
  const vrOk = hasDirectStreamUrls(vrJson) ? vrJson : null;
  const androidOk = hasDirectStreamUrls(androidJson) ? androidJson : null;
  const hasAdaptiveFromPrimary =
    Boolean(iosOk?.streamingData?.adaptiveFormats?.some((f) => typeof f?.url === "string")) ||
    Boolean(vrOk?.streamingData?.adaptiveFormats?.some((f) => typeof f?.url === "string"));

  // Query VISIONOS only if IOS and ANDROID_VR did not return adaptive HD streams
  const visionJson = hasAdaptiveFromPrimary ? null : await callVisionOsPlayer();
  const visionOk = hasDirectStreamUrls(visionJson) ? visionJson : null;

  const active = iosOk || androidOk || vrOk || visionOk;
  if (!active) return null;

  const details =
    active.videoDetails ||
    iosJson?.videoDetails ||
    androidJson?.videoDetails ||
    vrJson?.videoDetails ||
    visionJson?.videoDetails ||
    {};
  const title =
    typeof details.title === "string" && details.title.trim() ? details.title : "YouTube Video";
  const author =
    typeof details.author === "string" && details.author.trim()
      ? details.author
      : "YouTube Creator";
  const durationSec = Math.round(Number(details.lengthSeconds) || 0);
  const thumbs = details.thumbnail?.thumbnails || [];
  const thumbnail =
    (typeof thumbs[thumbs.length - 1]?.url === "string" ? thumbs[thumbs.length - 1]?.url : "") ||
    `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

  // Only include ANDROID_VR progressive itag 18 when IOS/ANDROID produced no streams (VR itag 18 can 403 past 2-6 MB)
  const progList: RawYouTubeFormat[] = [
    ...(Array.isArray(iosOk?.streamingData?.formats) ? iosOk.streamingData.formats : []),
    ...(Array.isArray(androidOk?.streamingData?.formats) ? androidOk.streamingData.formats : []),
    ...(Array.isArray(visionOk?.streamingData?.formats) ? visionOk.streamingData.formats : []),
    ...(!iosOk && !androidOk && Array.isArray(vrOk?.streamingData?.formats)
      ? vrOk.streamingData.formats
      : []),
  ];

  const allAdaptive: RawYouTubeFormat[] = [
    ...(Array.isArray(iosOk?.streamingData?.adaptiveFormats)
      ? iosOk.streamingData.adaptiveFormats
      : []),
    ...(Array.isArray(androidOk?.streamingData?.adaptiveFormats)
      ? androidOk.streamingData.adaptiveFormats
      : []),
    ...(Array.isArray(visionOk?.streamingData?.adaptiveFormats)
      ? visionOk.streamingData.adaptiveFormats
      : []),
    ...(Array.isArray(vrOk?.streamingData?.adaptiveFormats)
      ? vrOk.streamingData.adaptiveFormats
      : []),
  ];

  const formats: MediaFormat[] = buildYouTubeFormatList({
    progList,
    allAdaptive,
    durationSec,
  });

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

/**
 * Extracts Instagram reels, posts, carousels, and /share/ links directly on the Android device's own IP
 * via AndroidEvaBridge.httpRequestAsync (avoiding cloud datacenter IP 429/login gates).
 */
export async function extractInstagramOnDevice(url: string): Promise<MediaInfo | null> {
  if (!hasNativeHttp()) return null;
  try {
    const insta = await extractInstagramWithHttp(url, (targetUrl, opts) =>
      nativeHttpRequest(targetUrl, opts),
    );
    if (!insta) return null;
    return instagramMediaToMediaInfo(url, insta);
  } catch {
    return null;
  }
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

export function downloadMuxedNatively(
  videoUrl: string,
  audioUrl: string,
  pageUrl: string,
  fileName: string,
  mimeType: string,
  onProgress: (received: number, total: number, speedBps: number) => void,
  signal?: AbortSignal,
): Promise<{ fileName: string; sizeBytes: number }> {
  const bridge = getBridge();
  if (!bridge?.downloadMuxedDirect) {
    return Promise.reject(new Error("Native HD muxer unavailable"));
  }
  ensureDispatcher();
  const jobId = `mux-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const buildHdrs = (u: string) =>
    u.includes("googlevideo.com")
      ? getGoogleVideoHeaders(u)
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
    bridge.downloadMuxedDirect!(
      jobId,
      videoUrl,
      JSON.stringify(buildHdrs(videoUrl)),
      audioUrl,
      JSON.stringify(buildHdrs(audioUrl)),
      fileName,
      mimeType,
    );
  });
}
