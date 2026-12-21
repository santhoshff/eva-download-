import { Innertube, ClientType, Platform } from "youtubei.js";
import { spawn } from "node:child_process";
import {
  ANDROID_VR_UA,
  ANDROID_YT_UA,
  IOS_YT_UA,
  WEB_YT_UA,
  extractYouTubeId,
  getGoogleVideoHeaders,
} from "./youtubeConstants";
import { buildYouTubeFormatList, type RawYouTubeFormat } from "./youtubeFormats";
export {
  ANDROID_VR_UA,
  ANDROID_YT_UA,
  IOS_YT_UA,
  WEB_YT_UA,
  extractYouTubeId,
  getGoogleVideoHeaders,
};

// Enable JavaScript evaluator on Platform shim so signature ciphers can be deciphered if needed
if (typeof Platform !== "undefined" && Platform?.shim) {
  try {
    Platform.shim.eval = (data: { output?: string } | string, env: Record<string, unknown>) => {
      const code = typeof data === "string" ? data : data?.output || "";
      const fn = new Function(...Object.keys(env || {}), code);
      return fn(...Object.values(env || {}));
    };
  } catch (e) {
    console.warn("[Platform.shim.eval] Could not set custom evaluator:", e);
  }
}

export interface PoTokenResult {
  poToken: string;
  visitorData?: string | undefined;
}

// In-memory cache for PoToken
let cachedPoToken: { data: PoTokenResult; expiresAt: number } | null = null;

export async function resolvePoToken(): Promise<PoTokenResult | null> {
  if (cachedPoToken && cachedPoToken.expiresAt > Date.now()) {
    return cachedPoToken.data;
  }

  const envPoToken =
    typeof process !== "undefined"
      ? process.env?.["YOUTUBE_PO_TOKEN"] || process.env?.["YT_PO_TOKEN"]
      : undefined;
  const envVisitorData =
    typeof process !== "undefined"
      ? process.env?.["YOUTUBE_VISITOR_DATA"] || process.env?.["YT_VISITOR_DATA"]
      : undefined;

  if (envPoToken) {
    const result: PoTokenResult = {
      poToken: envPoToken.trim(),
      visitorData: envVisitorData?.trim(),
    };
    cachedPoToken = { data: result, expiresAt: Date.now() + 6 * 3600 * 1000 };
    return result;
  }

  const potProviderUrl =
    typeof process !== "undefined"
      ? process.env?.["POT_PROVIDER_URL"] || process.env?.["PO_TOKEN_SERVER_URL"]
      : undefined;

  if (potProviderUrl) {
    try {
      const res = await fetch(potProviderUrl, {
        signal: AbortSignal.timeout(5000),
        headers: { Accept: "application/json" },
      });
      if (res.ok) {
        const json = (await res.json()) as {
          poToken?: string;
          po_token?: string;
          token?: string;
          visitorData?: string;
          visitor_data?: string;
        };
        const poToken = json?.poToken || json?.po_token || json?.token;
        const visitorData = json?.visitorData || json?.visitor_data;
        if (poToken) {
          const result: PoTokenResult = { poToken, visitorData };
          cachedPoToken = { data: result, expiresAt: Date.now() + 6 * 3600 * 1000 };
          return result;
        }
      }
    } catch (err) {
      console.warn("[PoToken] Failed to reach remote PoToken provider:", err);
    }
  }

  return null;
}

// Cached Innertube clients for Android (progressive video with sound), iOS (HQ audio & HD video), and TV (bot-check bypass)
let androidClientInstance: Innertube | null = null;
let androidClientPromise: Promise<Innertube> | null = null;

let iosClientInstance: Innertube | null = null;
let iosClientPromise: Promise<Innertube> | null = null;

let tvClientInstance: Innertube | null = null;
let tvClientPromise: Promise<Innertube> | null = null;

function buildSessionOptions(client_type: ClientType, pot: PoTokenResult | null) {
  const opts: {
    client_type: ClientType;
    generate_session_locally: boolean;
    po_token?: string;
    visitor_data?: string;
  } = {
    client_type,
    generate_session_locally: true,
  };
  if (pot?.poToken) opts.po_token = pot.poToken;
  if (pot?.visitorData) opts.visitor_data = pot.visitorData;
  return opts;
}

export async function getAndroidInnertube(): Promise<Innertube> {
  if (androidClientInstance) return androidClientInstance;
  if (!androidClientPromise) {
    const pot = await resolvePoToken().catch(() => null);
    androidClientPromise = Innertube.create(buildSessionOptions(ClientType.ANDROID, pot))
      .then((yt) => {
        androidClientInstance = yt;
        return yt;
      })
      .catch((err) => {
        androidClientPromise = null;
        console.error("[YouTube Android Innertube Error]:", err);
        throw err;
      });
  }
  return androidClientPromise;
}

export async function getIOSInnertube(): Promise<Innertube> {
  if (iosClientInstance) return iosClientInstance;
  if (!iosClientPromise) {
    const pot = await resolvePoToken().catch(() => null);
    iosClientPromise = Innertube.create(buildSessionOptions(ClientType.IOS, pot))
      .then((yt) => {
        iosClientInstance = yt;
        return yt;
      })
      .catch((err) => {
        iosClientPromise = null;
        console.error("[YouTube iOS Innertube Error]:", err);
        throw err;
      });
  }
  return iosClientPromise;
}

export async function getTvInnertube(): Promise<Innertube> {
  if (tvClientInstance) return tvClientInstance;
  if (!tvClientPromise) {
    const pot = await resolvePoToken().catch(() => null);
    tvClientPromise = Innertube.create(buildSessionOptions(ClientType.TV_EMBEDDED, pot))
      .then((yt) => {
        tvClientInstance = yt;
        return yt;
      })
      .catch((err) => {
        tvClientPromise = null;
        console.warn("[YouTube TV Innertube Error]:", err);
        throw err;
      });
  }
  return tvClientPromise;
}

let liveWebClientInstance: Innertube | null = null;
let liveWebClientPromise: Promise<Innertube> | null = null;

export async function getLiveWebInnertube(): Promise<Innertube> {
  if (liveWebClientInstance) return liveWebClientInstance;
  if (!liveWebClientPromise) {
    const pot = await resolvePoToken().catch(() => null);
    liveWebClientPromise = Innertube.create({
      retrieve_player: true,
      ...(pot?.poToken ? { po_token: pot.poToken } : {}),
      ...(pot?.visitorData ? { visitor_data: pot.visitorData } : {}),
    })
      .then((yt) => {
        liveWebClientInstance = yt;
        return yt;
      })
      .catch((err) => {
        liveWebClientPromise = null;
        console.warn("[YouTube Live Innertube Error]:", err);
        throw err;
      });
  }
  return liveWebClientPromise;
}

export async function getInnertube(): Promise<Innertube> {
  return getTvInnertube().catch(() => getAndroidInnertube());
}

export interface YouTubeFormat {
  id: string;
  kind: "video" | "audio";
  label: string;
  sizeBytes?: number | undefined;
  sizeExact?: boolean | undefined;
  height?: number | undefined;
  codec?: string | undefined;
  ext: string;
  directUrl?: string | undefined;
  audioUrl?: string | undefined;
  streamKind?: "hls" | "dash" | undefined;
}

export interface YouTubeMedia {
  id: string;
  title: string;
  author: string;
  thumbnail: string;
  durationSec: number;
  formats: YouTubeFormat[];
  directVideoUrl?: string | undefined;
  directAudioUrl?: string | undefined;
}

interface InnertubeFormatLike {
  itag?: number;
  url?: string;
  mime_type?: string;
  mimeType?: string;
  height?: number;
  quality_label?: string;
  fps?: number;
  bitrate?: number;
  content_length?: number | string;
  contentLength?: number | string;
  decipher?: (player: unknown) => Promise<string> | string;
}

/** Decipher format URL if encrypted signature cipher is present */
async function decipherFormatUrl(
  f: InnertubeFormatLike,
  player: unknown,
): Promise<string | undefined> {
  if (typeof f?.url === "string" && f.url.startsWith("http")) {
    return f.url;
  }
  if (typeof f?.decipher === "function" && player) {
    try {
      const url = await f.decipher(player);
      if (typeof url === "string" && url.startsWith("http")) {
        return url;
      }
    } catch {
      // decipher failed
    }
  }
  return undefined;
}

/** Piped API instances */
const PIPED_INSTANCES = [
  "https://pipedapi.kavin.rocks",
  "https://api.piped.privacydev.net",
  "https://piped-api.lunar.icu",
  "https://pipedapi.leptons.xyz",
  "https://ytapi.bluss.me",
];

interface PipedVideoStream {
  url?: string;
  quality?: string;
  format?: string;
  itag?: number | string;
  size?: number | string;
}

interface PipedAudioStream {
  url?: string;
  quality?: string;
  format?: string;
  itag?: number | string;
  size?: number | string;
}

interface PipedResponse {
  title?: string;
  uploader?: string;
  thumbnailUrl?: string;
  duration?: number | string;
  videoStreams?: PipedVideoStream[];
  audioStreams?: PipedAudioStream[];
}

export async function extractViaPiped(videoId: string): Promise<YouTubeMedia | null> {
  try {
    return await Promise.any(
      PIPED_INSTANCES.map(async (instance): Promise<YouTubeMedia> => {
        const res = await fetch(`${instance}/streams/${videoId}`, {
          headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" },
          signal: AbortSignal.timeout(3500),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as PipedResponse | null;
        if (!data || !data.title) throw new Error("Empty Piped payload");

        const formats: YouTubeFormat[] = [];
        const seenLabels = new Set<string>();

        const videoStreams = Array.isArray(data.videoStreams) ? data.videoStreams : [];
        for (const vs of videoStreams) {
          if (!vs.url) continue;
          const quality = vs.quality || "720p";
          const label = `${quality} (${vs.format || "MP4 Video"})`;
          if (seenLabels.has(quality)) continue;
          seenLabels.add(quality);

          formats.push({
            id: `piped-${vs.itag || quality}`,
            kind: "video",
            label,
            sizeBytes: Number(vs.size) || undefined,
            ext: "mp4",
            directUrl: vs.url,
          });
          if (formats.length >= 3) break;
        }

        const audioStreams = Array.isArray(data.audioStreams) ? data.audioStreams : [];
        for (const as of audioStreams) {
          if (!as.url) continue;
          const label = `Audio (${as.quality || as.format || "M4A"})`;
          if (seenLabels.has("audio")) continue;
          seenLabels.add("audio");

          formats.push({
            id: `piped-audio-${as.itag || "default"}`,
            kind: "audio",
            label,
            sizeBytes: Number(as.size) || undefined,
            ext: as.format?.toLowerCase() === "opus" ? "opus" : "m4a",
            directUrl: as.url,
          });
          break;
        }

        if (formats.length === 0) throw new Error("No Piped formats");
        console.log(`[YouTube Extraction] Piped (${instance}) succeeded for ${videoId}`);
        return {
          id: videoId,
          title: data.title || "YouTube Video",
          author: data.uploader || "YouTube Creator",
          thumbnail: data.thumbnailUrl || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
          durationSec: Number(data.duration) || 180,
          formats,
          directVideoUrl: formats.find((f) => f.kind === "video")?.directUrl,
          directAudioUrl: formats.find((f) => f.kind === "audio")?.directUrl,
        };
      }),
    );
  } catch {
    return null;
  }
}

/** Invidious API instances */
const INVIDIOUS_INSTANCES = [
  "https://invidious.privacydev.net",
  "https://iv.melmac.space",
  "https://invidious.protokolla.fi",
  "https://inv.tux.pizza",
  "https://invidious.drgns.space",
];

interface InvidiousFormatStream {
  url?: string;
  resolution?: string;
  quality?: string;
  itag?: number | string;
  size?: number | string;
}

interface InvidiousAdaptiveFormat {
  url?: string;
  type?: string;
  itag?: number | string;
  contentLength?: number | string;
}

interface InvidiousResponse {
  title?: string;
  author?: string;
  lengthSeconds?: number | string;
  videoThumbnails?: Array<{ url?: string }>;
  formatStreams?: InvidiousFormatStream[];
  adaptiveFormats?: InvidiousAdaptiveFormat[];
}

export async function extractViaInvidious(videoId: string): Promise<YouTubeMedia | null> {
  try {
    return await Promise.any(
      INVIDIOUS_INSTANCES.map(async (instance): Promise<YouTubeMedia> => {
        const res = await fetch(`${instance}/api/v1/videos/${videoId}`, {
          headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" },
          signal: AbortSignal.timeout(3500),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as InvidiousResponse | null;
        if (!data || !data.title) throw new Error("Empty Invidious payload");

        const formats: YouTubeFormat[] = [];
        const seenLabels = new Set<string>();

        const formatStreams = Array.isArray(data.formatStreams) ? data.formatStreams : [];
        for (const fs of formatStreams) {
          if (!fs.url) continue;
          const resLabel = fs.resolution || fs.quality || "720p";
          const label = `${resLabel} (MP4 Video)`;
          if (seenLabels.has(resLabel)) continue;
          seenLabels.add(resLabel);

          formats.push({
            id: `invidious-${fs.itag || resLabel}`,
            kind: "video",
            label,
            sizeBytes: Number(fs.size) || undefined,
            ext: "mp4",
            directUrl: fs.url,
          });
        }

        const adaptiveFormats = Array.isArray(data.adaptiveFormats) ? data.adaptiveFormats : [];
        for (const af of adaptiveFormats.filter((a) => a.type?.includes("audio") && a.url)) {
          const label = "HQ Audio (M4A)";
          if (!seenLabels.has("audio")) {
            seenLabels.add("audio");
            formats.push({
              id: `invidious-audio-${af.itag || "default"}`,
              kind: "audio",
              label,
              sizeBytes: Number(af.contentLength) || undefined,
              ext: "m4a",
              directUrl: af.url,
            });
          }
        }

        if (formats.length === 0) throw new Error("No Invidious formats");
        console.log(`[YouTube Extraction] Invidious (${instance}) succeeded for ${videoId}`);
        return {
          id: videoId,
          title: data.title || "YouTube Video",
          author: data.author || "YouTube Creator",
          thumbnail:
            (Array.isArray(data.videoThumbnails) && data.videoThumbnails[0]?.url) ||
            `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
          durationSec: Number(data.lengthSeconds) || 180,
          formats,
          directVideoUrl: formats.find((f) => f.kind === "video")?.directUrl,
          directAudioUrl: formats.find((f) => f.kind === "audio")?.directUrl,
        };
      }),
    );
  } catch {
    return null;
  }
}

/** Cobalt API instances */
const COBALT_INSTANCES = [
  "https://cobalt-api.kwiatekm.pl",
  "https://api.server.artemislena.eu",
  "https://cobalt-backend.canine.tools",
  "https://api.cobalt.tools",
];

export async function extractViaCobalt(url: string, videoId: string): Promise<YouTubeMedia | null> {
  try {
    return await Promise.any(
      COBALT_INSTANCES.map(async (instance): Promise<YouTubeMedia> => {
        const res = await fetch(`${instance.replace(/\/$/, "")}/`, {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "User-Agent": "Mozilla/5.0",
          },
          body: JSON.stringify({
            url,
            videoQuality: "720",
          }),
          signal: AbortSignal.timeout(3500),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { url?: unknown; filename?: string } | null;
        const streamUrl = data?.url;
        if (!streamUrl || typeof streamUrl !== "string") {
          throw new Error("No Cobalt stream URL");
        }
        console.log(`[YouTube Extraction] Cobalt (${instance}) succeeded for ${videoId}`);
        return {
          id: videoId,
          title: data.filename?.replace(/\.[^/.]+$/, "") || "YouTube Video",
          author: "YouTube Creator",
          thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
          durationSec: 180,
          formats: [
            {
              id: "cobalt-video",
              kind: "video",
              label: "HD Video (MP4)",
              ext: "mp4",
              directUrl: streamUrl,
            },
            {
              id: "cobalt-audio",
              kind: "audio",
              label: "Audio (MP3)",
              ext: "mp3",
              directUrl: streamUrl,
            },
          ],
          directVideoUrl: streamUrl,
          directAudioUrl: streamUrl,
        };
      }),
    );
  } catch {
    return null;
  }
}

interface YtDlpDumpFormat {
  format_id?: string | number;
  vcodec?: string;
  acodec?: string;
  url?: string;
  height?: number;
  filesize?: number;
  filesize_approx?: number;
}

interface YtDlpDump {
  title?: string;
  uploader?: string;
  channel?: string;
  duration?: number;
  thumbnail?: string;
  thumbnails?: Array<{ url?: string }>;
  formats?: YtDlpDumpFormat[];
}

/**
 * Fallback to python3 yt-dlp if installed on the host
 */
async function extractViaLocalYtDlp(url: string, videoId: string): Promise<YouTubeMedia | null> {
  return new Promise((resolve) => {
    try {
      const child = spawn("python3", [
        "-m",
        "yt_dlp",
        "--js-runtimes",
        "node:node",
        "--dump-json",
        "--no-playlist",
        "--no-warnings",
        url,
      ]);

      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }, 15_000);

      let stdout = "";
      child.stdout.on("data", (c) => {
        stdout += c.toString();
      });

      child.on("close", (code) => {
        clearTimeout(killTimer);
        if (code !== 0 || !stdout) {
          return resolve(null);
        }
        try {
          const raw = JSON.parse(stdout) as YtDlpDump;
          const title = raw.title || "YouTube Video";
          const author = raw.uploader || raw.channel || "YouTube Creator";
          const durationSec = Math.round(Number(raw.duration) || 180);
          const thumbnail =
            raw.thumbnail ||
            (Array.isArray(raw.thumbnails) && raw.thumbnails[raw.thumbnails.length - 1]?.url) ||
            `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

          const rawFormats = Array.isArray(raw.formats) ? raw.formats : [];
          const formats: YouTubeFormat[] = [];
          const seen = new Set<string>();

          // Progressive formats first
          for (const f of rawFormats.filter(
            (f) => f.vcodec && f.vcodec !== "none" && f.acodec && f.acodec !== "none" && f.url,
          )) {
            const h = f.height || 360;
            const label = `${h}p (MP4 Video)`;
            if (!seen.has(label)) {
              seen.add(label);
              formats.push({
                id: `yt-ytdlp-${f.format_id}`,
                kind: "video",
                label,
                height: h,
                sizeBytes: f.filesize || f.filesize_approx,
                ext: "mp4",
                directUrl: f.url,
              });
            }
          }

          // Audio formats
          for (const f of rawFormats.filter((f) => (!f.vcodec || f.vcodec === "none") && f.url)) {
            const label = "HQ Audio (M4A · 128 kbps)";
            if (!seen.has("audio")) {
              seen.add("audio");
              formats.push({
                id: `yt-ytdlp-audio-${f.format_id}`,
                kind: "audio",
                label,
                sizeBytes: f.filesize || f.filesize_approx,
                ext: "m4a",
                directUrl: f.url,
              });
            }
          }

          if (formats.length > 0) {
            return resolve({
              id: videoId,
              title,
              author,
              thumbnail,
              durationSec,
              formats,
              directVideoUrl: formats.find((f) => f.kind === "video")?.directUrl,
              directAudioUrl: formats.find((f) => f.kind === "audio")?.directUrl,
            });
          }
        } catch {
          // ignore parse error
        }
        resolve(null);
      });

      child.on("error", () => {
        clearTimeout(killTimer);
        resolve(null);
      });
    } catch {
      resolve(null);
    }
  });
}

let cachedVisitorData: { value: string; expiresAt: number } | null = null;

async function resolveVisitorData(): Promise<string | undefined> {
  if (cachedVisitorData && cachedVisitorData.expiresAt > Date.now()) {
    return cachedVisitorData.value;
  }
  const pot = await resolvePoToken().catch(() => null);
  if (pot?.visitorData) {
    cachedVisitorData = { value: pot.visitorData, expiresAt: Date.now() + 30 * 60 * 1000 };
    return pot.visitorData;
  }
  try {
    const res = await fetch("https://www.youtube.com/sw.js_data", {
      headers: {
        "User-Agent": ANDROID_YT_UA,
        Accept: "*/*",
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return undefined;
    const text = await res.text();
    const match = /"(Cg[a-zA-Z0-9_%-]+)"/.exec(text);
    if (match?.[1]) {
      const value = decodeURIComponent(match[1]);
      cachedVisitorData = { value, expiresAt: Date.now() + 30 * 60 * 1000 };
      return value;
    }
  } catch {
    // fallback without visitorData
  }
  return undefined;
}

interface DirectInnertubePlayerResponse {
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

interface DedicatedExtractorFormat {
  formatId?: string;
  id?: string;
  kind?: "video" | "audio";
  resolution?: string;
  label?: string;
  ext?: string;
  vcodec?: string;
  acodec?: string;
  filesize?: number;
  abr?: number;
}

interface DedicatedExtractorInfo {
  id?: string;
  title?: string;
  uploader?: string;
  thumbnail?: string;
  duration?: number;
  formats?: DedicatedExtractorFormat[];
}

export function getExtractorHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const secret =
    typeof process !== "undefined"
      ? process.env?.["EVA_EXTRACTOR_SECRET"] || process.env?.["EXTRACTOR_SECRET"]
      : undefined;
  return secret ? { ...extra, Authorization: `Bearer ${secret}` } : extra;
}

async function extractViaDirectInnertube(videoId: string): Promise<YouTubeMedia | null> {
  const visitorData = await resolveVisitorData();

  const hasDirectStreamUrls = (resp: DirectInnertubePlayerResponse | null): boolean => {
    if (resp?.playabilityStatus?.status !== "OK") return false;
    const prog = Array.isArray(resp.streamingData?.formats) ? resp.streamingData.formats : [];
    const adp = Array.isArray(resp.streamingData?.adaptiveFormats)
      ? resp.streamingData.adaptiveFormats
      : [];
    return [...prog, ...adp].some((f) => typeof f?.url === "string" && f.url.length > 0);
  };

  const fetchPlayer = async (
    body: Record<string, unknown>,
    ua: string,
    clientNameId: string,
    clientVersion: string,
  ): Promise<DirectInnertubePlayerResponse | null> => {
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "User-Agent": ua,
        "X-Goog-Api-Format-Version": "2",
        "X-YouTube-Client-Name": clientNameId,
        "X-YouTube-Client-Version": clientVersion,
      };
      if (visitorData) headers["X-Goog-Visitor-Id"] = visitorData;

      const res = await fetch(
        "https://www.youtube.com/youtubei/v1/player?prettyPrint=false&alt=json",
        {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(8000),
        },
      );
      if (!res.ok) return null;
      return (await res.json()) as DirectInnertubePlayerResponse;
    } catch {
      return null;
    }
  };

  // Query IOS (20.10.4), ANDROID (21.03.36), and ANDROID_VR (1.65.10) in parallel.
  // IOS 20.10.4 with visitorData avoids ANDROID_VR's 2-6 MB HTTP 403 cutoff on multi-chunk downloads.
  const [iosJson, androidJson, vrJson] = await Promise.all([
    fetchPlayer(
      {
        videoId,
        racyCheckOk: true,
        contentCheckOk: true,
        context: {
          client: {
            hl: "en",
            gl: "US",
            ...(visitorData ? { visitorData } : {}),
            clientName: "IOS",
            clientVersion: "20.10.4",
            deviceMake: "Apple",
            deviceModel: "iPhone16,2",
            osName: "iPhone",
            osVersion: "18.3.2",
          },
          user: { enableSafetyMode: false, lockedSafetyMode: false },
        },
      },
      IOS_YT_UA,
      "5",
      "20.10.4",
    ),
    fetchPlayer(
      {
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
      },
      ANDROID_YT_UA,
      "3",
      "21.03.36",
    ),
    fetchPlayer(
      {
        videoId,
        racyCheckOk: true,
        contentCheckOk: true,
        context: {
          client: {
            hl: "en",
            gl: "US",
            ...(visitorData ? { visitorData } : {}),
            clientName: "ANDROID_VR",
            clientVersion: "1.65.10",
            deviceMake: "Oculus",
            deviceModel: "Quest 3",
            androidSdkVersion: 32,
            osName: "Android",
            osVersion: "12L",
          },
          user: { enableSafetyMode: false, lockedSafetyMode: false },
        },
      },
      ANDROID_VR_UA,
      "28",
      "1.65.10",
    ),
  ]);

  const iosOk = hasDirectStreamUrls(iosJson) ? iosJson : null;
  const androidOk = hasDirectStreamUrls(androidJson) ? androidJson : null;
  const vrOk = hasDirectStreamUrls(vrJson) ? vrJson : null;
  const hasAdaptiveFromPrimary =
    Boolean(iosOk?.streamingData?.adaptiveFormats?.some((f) => typeof f?.url === "string")) ||
    Boolean(vrOk?.streamingData?.adaptiveFormats?.some((f) => typeof f?.url === "string"));

  // Try VISIONOS 0.1 only when IOS and ANDROID_VR returned no adaptive video/audio URLs
  const visionJson = hasAdaptiveFromPrimary
    ? null
    : await fetchPlayer(
        {
          videoId,
          racyCheckOk: true,
          contentCheckOk: true,
          context: {
            client: {
              hl: "en",
              gl: "US",
              ...(visitorData ? { visitorData } : {}),
              clientName: "VISIONOS",
              clientVersion: "0.1",
              osName: "visionOS",
              osVersion: "1.0",
              deviceMake: "Apple",
              deviceModel: "RealityDevice14,1",
            },
          },
        },
        "com.google.ios.youtube/1.0 (Apple Vision; U; CPU visionOS 1_0 like Mac OS X)",
        "101",
        "0.1",
      );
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

  const formats: YouTubeFormat[] = buildYouTubeFormatList({
    progList,
    allAdaptive,
    durationSec,
  });

  if (formats.length === 0) return null;

  return {
    id: videoId,
    title,
    author,
    thumbnail,
    durationSec: durationSec || 60,
    formats,
    directVideoUrl: formats.find((f) => f.kind === "video")?.directUrl,
    directAudioUrl: formats.find((f) => f.kind === "audio")?.directUrl,
  };
}

export async function extractYouTube(url: string): Promise<YouTubeMedia | null> {
  const videoId = extractYouTubeId(url);
  if (!videoId) {
    console.warn("[YouTube] Could not extract video ID from URL:", url);
    return null;
  }

  // 1. If self-hosted extractor microservice is configured, query it first
  const selfHostedExtractor =
    typeof process !== "undefined" ? process.env?.["EVA_EXTRACTOR_URL"] : undefined;
  if (selfHostedExtractor) {
    try {
      const base = selfHostedExtractor.replace(/\/$/, "");
      const res = await fetch(`${base}/info?url=${encodeURIComponent(url)}`, {
        signal: AbortSignal.timeout(8000),
        headers: getExtractorHeaders({ Accept: "application/json" }),
      });
      if (res.ok) {
        const info = (await res.json()) as DedicatedExtractorInfo;
        if (info?.title && Array.isArray(info?.formats)) {
          console.log(`[YouTube Extraction] Dedicated extractor succeeded for ${videoId}`);
          const formats: YouTubeFormat[] = [];
          const seen = new Set<string>();
          for (const f of info.formats) {
            if (f.ext === "mhtml" || (f.vcodec === "none" && f.acodec === "none")) continue;
            const isVideo = f.vcodec ? f.vcodec !== "none" : !f.resolution?.includes("audio");
            const isAudio = !isVideo && (f.acodec ? f.acodec !== "none" : true);
            const id = String(f.formatId || f.id || "best");
            const resMatch = /(\d+)x(\d+)/.exec(String(f.resolution || ""));
            const height = resMatch?.[2] ? Number(resMatch[2]) : undefined;
            const label = isAudio
              ? `${f.abr ? `${Math.round(f.abr)} kbps` : "Audio"} (${(f.ext || "mp3").toUpperCase()})`
              : height
                ? `${height}p (MP4)`
                : f.resolution || f.label || "MP4 Video";
            const dedupKey = `${isAudio ? "a" : "v"}-${label}`;
            if (seen.has(dedupKey)) continue;
            seen.add(dedupKey);
            formats.push({
              id,
              kind: f.kind ?? (isAudio ? "audio" : "video"),
              label,
              height,
              sizeBytes: f.filesize,
              ext: isAudio ? f.ext || "mp3" : "mp4",
              directUrl: `${base}/download?url=${encodeURIComponent(url)}&format=${encodeURIComponent(id)}`,
            });
          }
          formats.sort((a, b) => {
            if (a.kind !== b.kind) return a.kind === "video" ? -1 : 1;
            return (b.height ?? 0) - (a.height ?? 0);
          });
          if (formats.length > 0) {
            return {
              id: info.id || videoId,
              title: info.title,
              author: info.uploader || "YouTube Creator",
              thumbnail: info.thumbnail || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
              durationSec: Number(info.duration) || 180,
              formats,
              directVideoUrl: formats.find((f) => f.kind === "video")?.directUrl,
              directAudioUrl: formats.find((f) => f.kind === "audio")?.directUrl,
            };
          }
        }
      }
    } catch (e) {
      console.warn(
        "[YouTube Extraction] Dedicated extractor unreachable, continuing with fallbacks:",
        e,
      );
    }
  }

  // 2. Fast Direct Innertube (ANDROID_VR + ANDROID + VISIONOS) — avoids signature cipher & handles Shorts
  try {
    const directResult = await extractViaDirectInnertube(videoId);
    if (directResult && directResult.formats.some((f) => f.directUrl)) {
      return directResult;
    }
  } catch (err) {
    console.warn("[YouTube Extraction] Direct Innertube warning:", err);
  }

  // 3. Innertube.js Multi-Client Extraction (Live IOS + MWEB + ANDROID_VR + Android + TV_EMBEDDED)
  try {
    const pot = await resolvePoToken().catch(() => null);
    const hasPoToken = Boolean(pot?.poToken);

    const [liveYt, androidYt, tvYt, iosYt] = await Promise.all([
      getLiveWebInnertube().catch(() => null),
      getAndroidInnertube().catch(() => null),
      getTvInnertube().catch(() => null),
      hasPoToken ? getIOSInnertube().catch(() => null) : Promise.resolve(null),
    ]);

    const [iosLiveInfo, mwebInfo, vrInfo, androidInfo, tvInfo, iosInfo] = await Promise.all([
      liveYt ? liveYt.getBasicInfo(videoId, { client: "IOS" }).catch(() => null) : null,
      liveYt ? liveYt.getBasicInfo(videoId, { client: "MWEB" }).catch(() => null) : null,
      liveYt ? liveYt.getBasicInfo(videoId, { client: "ANDROID_VR" }).catch(() => null) : null,
      androidYt ? androidYt.getBasicInfo(videoId).catch(() => null) : null,
      tvYt ? tvYt.getBasicInfo(videoId).catch(() => null) : null,
      iosYt ? iosYt.getBasicInfo(videoId).catch(() => null) : null,
    ]);

    interface InnertubeBasicInfoLike {
      basic_info?: {
        title?: string;
        author?: string;
        duration?: number;
        thumbnail?: Array<{ url?: string }>;
      };
      streaming_data?: {
        formats?: InnertubeFormatLike[];
        adaptive_formats?: InnertubeFormatLike[];
      };
    }

    const hasUsableStreams = (info: InnertubeBasicInfoLike | null) =>
      Boolean(
        info?.streaming_data?.formats?.length || info?.streaming_data?.adaptive_formats?.length,
      );

    const iosLiveUsable = hasUsableStreams(iosLiveInfo as InnertubeBasicInfoLike | null)
      ? (iosLiveInfo as InnertubeBasicInfoLike)
      : null;
    const mwebUsable = hasUsableStreams(mwebInfo as InnertubeBasicInfoLike | null)
      ? (mwebInfo as InnertubeBasicInfoLike)
      : null;
    const vrUsable = hasUsableStreams(vrInfo as InnertubeBasicInfoLike | null)
      ? (vrInfo as InnertubeBasicInfoLike)
      : null;
    const androidUsable = hasUsableStreams(androidInfo as InnertubeBasicInfoLike | null)
      ? (androidInfo as InnertubeBasicInfoLike)
      : null;
    const tvUsable = hasUsableStreams(tvInfo as InnertubeBasicInfoLike | null)
      ? (tvInfo as InnertubeBasicInfoLike)
      : null;
    const iosUsable = hasUsableStreams(iosInfo as InnertubeBasicInfoLike | null)
      ? (iosInfo as InnertubeBasicInfoLike)
      : null;

    const activeInfo =
      iosLiveUsable || mwebUsable || androidUsable || tvUsable || iosUsable || vrUsable;
    const activeYt = iosLiveUsable
      ? liveYt
      : mwebUsable
        ? liveYt
        : androidUsable
          ? androidYt
          : tvUsable
            ? tvYt
            : iosUsable
              ? iosYt
              : liveYt;

    if (activeInfo && activeYt) {
      const basic = activeInfo.basic_info;
      const title = basic?.title || "YouTube Video";
      const author = basic?.author || "YouTube Creator";
      const durationSec = Number(basic?.duration) || 180;

      const thumbs = basic?.thumbnail || [];
      const thumbnail =
        thumbs[thumbs.length - 1]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

      const toRawFormat = async (
        f: InnertubeFormatLike,
        player: unknown,
      ): Promise<RawYouTubeFormat | null> => {
        const directUrl = await decipherFormatUrl(f, player);
        if (!directUrl) return null;
        return {
          itag: Number(f.itag) || undefined,
          url: directUrl,
          mimeType:
            typeof f.mime_type === "string"
              ? f.mime_type
              : typeof f.mimeType === "string"
                ? f.mimeType
                : undefined,
          height: f.height || (f.quality_label ? parseInt(String(f.quality_label), 10) : undefined),
          qualityLabel: typeof f.quality_label === "string" ? f.quality_label : undefined,
          fps: Number(f.fps) || undefined,
          bitrate: Number(f.bitrate) || undefined,
          contentLength: f.content_length ?? f.contentLength,
        };
      };

      const progPairs: Array<{ f: InnertubeFormatLike; player: unknown }> = [
        ...(mwebUsable?.streaming_data?.formats || []).map((f) => ({
          f,
          player: liveYt?.session?.player,
        })),
        ...(androidUsable?.streaming_data?.formats || []).map((f) => ({
          f,
          player: androidYt?.session?.player,
        })),
        ...(tvUsable?.streaming_data?.formats || []).map((f) => ({
          f,
          player: tvYt?.session?.player,
        })),
        ...(!mwebUsable && !androidUsable && !iosLiveUsable
          ? (vrUsable?.streaming_data?.formats || []).map((f) => ({
              f,
              player: liveYt?.session?.player,
            }))
          : []),
      ];

      const adapPairs: Array<{ f: InnertubeFormatLike; player: unknown }> = [
        ...(iosLiveUsable?.streaming_data?.adaptive_formats || []).map((f) => ({
          f,
          player: liveYt?.session?.player,
        })),
        ...(iosUsable?.streaming_data?.adaptive_formats || []).map((f) => ({
          f,
          player: iosYt?.session?.player,
        })),
        ...(androidUsable?.streaming_data?.adaptive_formats || []).map((f) => ({
          f,
          player: androidYt?.session?.player,
        })),
        ...(tvUsable?.streaming_data?.adaptive_formats || []).map((f) => ({
          f,
          player: tvYt?.session?.player,
        })),
        ...(vrUsable?.streaming_data?.adaptive_formats || []).map((f) => ({
          f,
          player: liveYt?.session?.player,
        })),
      ];

      const [progRaw, adapRaw] = await Promise.all([
        Promise.all(progPairs.map(({ f, player }) => toRawFormat(f, player))),
        Promise.all(adapPairs.map(({ f, player }) => toRawFormat(f, player))),
      ]);

      const formats: YouTubeFormat[] = buildYouTubeFormatList({
        progList: progRaw.filter((x): x is RawYouTubeFormat => x !== null),
        allAdaptive: adapRaw.filter((x): x is RawYouTubeFormat => x !== null),
        durationSec,
      });

      if (formats.some((f) => f.directUrl)) {
        return {
          id: videoId,
          title,
          author,
          thumbnail,
          durationSec,
          formats,
          directVideoUrl: formats.find((f) => f.kind === "video")?.directUrl,
          directAudioUrl: formats.find((f) => f.kind === "audio")?.directUrl,
        };
      }
    }
  } catch (err) {
    console.warn("[YouTube Extraction] Innertube extraction warning:", err);
  }

  // 4. Fallback: Piped API multi-instance network
  try {
    const pipedResult = await extractViaPiped(videoId);
    if (pipedResult && pipedResult.formats.some((f) => f.directUrl)) return pipedResult;
  } catch {
    // ignore Piped error
  }

  // 5. Fallback: Invidious API multi-instance network
  try {
    const invidiousResult = await extractViaInvidious(videoId);
    if (invidiousResult && invidiousResult.formats.some((f) => f.directUrl)) return invidiousResult;
  } catch {
    // ignore Invidious error
  }

  // 6. Fallback: Cobalt API network
  try {
    const cobaltResult = await extractViaCobalt(url, videoId);
    if (cobaltResult && cobaltResult.formats.some((f) => f.directUrl)) return cobaltResult;
  } catch {
    // ignore Cobalt error
  }

  // 7. Fallback: Local python3 yt-dlp if available
  try {
    const ytdlpResult = await extractViaLocalYtDlp(url, videoId);
    if (ytdlpResult && ytdlpResult.formats.some((f) => f.directUrl)) return ytdlpResult;
  } catch {
    // ignore local yt-dlp error
  }

  return null;
}
