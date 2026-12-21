import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import {
  detectPlatform,
  isPlaylistRequest,
  MAGLEV_ERROR_COPY,
  PLATFORM_LABEL,
  type MediaErrorCode,
  type MediaFormat,
  type MediaInfo,
  type MediaPhoto,
} from "./media";
import { isOwnNetworkHost } from "./maglev/videoHosts";
import {
  extractBlueskyPost,
  extractFlickrPhoto,
  extractPinterestPin,
  extractRedditPost,
  extractStreamable,
  extractTumblrPost,
  extractXPost,
} from "./maglev/photoReader";
import { extractYouTubePlaylist } from "./maglev/playlistReader";
import { probeHlsOrDash } from "./maglev/streamParser";
import { extractInstagram, instagramMediaToMediaInfo } from "./instagram";
import { extractYouTube, getExtractorHeaders } from "./youtube";

export const getExtractorStatus = createServerFn({ method: "GET" }).handler(async () => {
  const extractorUrl =
    typeof process !== "undefined" ? process.env?.["EVA_EXTRACTOR_URL"] : undefined;
  if (!extractorUrl) {
    return {
      connected: false,
      dedicated: false,
      message: "Maglev multi-engine cloud extractor active",
    };
  }
  try {
    const res = await fetch(`${extractorUrl.replace(/\/$/, "")}/health`, {
      signal: AbortSignal.timeout(3000),
      headers: getExtractorHeaders(),
    });
    return {
      connected: res.ok,
      dedicated: true,
      message: res.ok
        ? "Dedicated yt-dlp microservice connected"
        : "Dedicated microservice unreachable",
    };
  } catch {
    return {
      connected: false,
      dedicated: true,
      message: "Dedicated microservice unreachable",
    };
  }
});

function errorInfo(url: string, code: MediaErrorCode, message?: string): MediaInfo {
  const platform = detectPlatform(url);
  return {
    url,
    platform,
    siteName: PLATFORM_LABEL[platform],
    title: "Couldn't read this link",
    thumbnail: "",
    durationSec: 0,
    formats: [],
    errorCode: code,
    errorMessage: message ?? MAGLEV_ERROR_COPY[code],
    demo: false,
  };
}

interface TikwmResponse {
  code?: number;
  data?: {
    play?: string;
    wmplay?: string;
    music?: string;
    size?: number;
    wm_size?: number;
    title?: string;
    cover?: string;
    origin_cover?: string;
    duration?: number | string;
    author?: { nickname?: string; unique_id?: string };
    images?: unknown[];
  };
}

async function extractTikTok(url: string): Promise<MediaInfo | null> {
  try {
    const res = await fetch(`https://tikwm.com/api/?url=${encodeURIComponent(url)}`, {
      headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as TikwmResponse;
    if (json.code !== 0 || !json.data) return null;
    const d = json.data;

    const formats: MediaFormat[] = [];
    if (d.play) {
      formats.push({
        id: "tiktok-hd",
        kind: "video",
        label: "HD Video (No Watermark)",
        height: 1080,
        sizeBytes: d.size || undefined,
        sizeExact: Boolean(d.size),
        ext: "mp4",
        directUrl: d.play,
      });
    }
    if (d.wmplay) {
      formats.push({
        id: "tiktok-wm",
        kind: "video",
        label: "Standard Video",
        height: 720,
        sizeBytes: d.wm_size || undefined,
        sizeExact: Boolean(d.wm_size),
        ext: "mp4",
        directUrl: d.wmplay,
      });
    }
    if (d.music) {
      formats.push({
        id: "tiktok-audio",
        kind: "audio",
        label: "Original Audio",
        codec: "mp3",
        ext: "mp3",
        directUrl: d.music,
      });
    }

    const photos: MediaPhoto[] = Array.isArray(d.images)
      ? d.images
          .filter(
            (img: unknown): img is string => typeof img === "string" && img.startsWith("https://"),
          )
          .map((img: string, idx: number) => ({
            id: `tiktok-photo-${idx + 1}`,
            url: img,
            preview: img,
            ext: "jpg",
            position: idx + 1,
          }))
      : [];

    if (formats.length === 0 && photos.length === 0) return null;

    return {
      url,
      platform: "tiktok",
      siteName: "TikTok",
      title: d.title || "TikTok Video",
      author: d.author?.nickname || d.author?.unique_id || "@tiktok",
      thumbnail: d.cover || d.origin_cover || photos[0]?.url || "",
      durationSec: Math.round(Number(d.duration) || 0),
      formats,
      photos: photos.length > 0 ? photos : undefined,
      demo: false,
    };
  } catch (e) {
    console.warn("TikTok extraction error:", e);
    return null;
  }
}

async function probeDirectFile(url: string): Promise<MediaInfo | null> {
  try {
    const res = await fetch(url, {
      method: "HEAD",
      signal: AbortSignal.timeout(8_000),
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    if (!res.ok) return null;
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    const len = Number(res.headers.get("content-length") || 0) || undefined;
    const isMedia =
      ct.startsWith("video/") ||
      ct.startsWith("audio/") ||
      ct.startsWith("image/") ||
      ct === "application/octet-stream";
    if (!isMedia) return null;
    const parsed = new URL(url);
    const seg = decodeURIComponent(parsed.pathname.split("/").pop() || "download");
    const ext = seg.includes(".")
      ? seg.split(".").pop()!.toLowerCase()
      : ct.split("/")[1]?.split(";")[0] || "mp4";
    const isAudio =
      ct.startsWith("audio/") || ["mp3", "m4a", "opus", "flac", "wav", "ogg"].includes(ext);
    return {
      url,
      platform: "direct",
      siteName: parsed.hostname.replace(/^www\./, ""),
      title: seg || "Direct File",
      author: parsed.hostname.replace(/^www\./, ""),
      thumbnail: ct.startsWith("image/") ? url : "",
      durationSec: 0,
      formats: [
        {
          id: "direct-file",
          kind: isAudio ? "audio" : "video",
          label: isAudio
            ? `Original Audio (${ext.toUpperCase()})`
            : `Direct File (${ext.toUpperCase()})`,
          sizeBytes: len,
          sizeExact: Boolean(len),
          ext,
          directUrl: url,
        },
      ],
      demo: false,
    };
  } catch {
    return null;
  }
}

export const getMediaInfo = createServerFn({ method: "POST" })
  .validator((input: { url: string }) => z.object({ url: z.string().url() }).parse(input))
  .handler(async ({ data }): Promise<MediaInfo> => {
    try {
      const parsed = new URL(data.url);
      if (isOwnNetworkHost(parsed.hostname)) {
        return errorInfo(data.url, "LAN_ADDRESS");
      }
    } catch {
      return errorInfo(data.url, "SITE_FAILED");
    }

    const platform = detectPlatform(data.url);

    // 0. YouTube Playlist
    if (isPlaylistRequest(data.url)) {
      const pl = await extractYouTubePlaylist(data.url);
      if (pl) return pl;
      return errorInfo(data.url, "PLAYLIST_EMPTY");
    }

    // 1. Direct HLS/DASH stream manifest
    if (platform === "stream" || /\.(?:m3u8|mpd)(?:[?#]|$)/i.test(data.url)) {
      const probed = await probeHlsOrDash(data.url);
      if (!probed.ok) {
        return errorInfo(data.url, probed.code, probed.message);
      }
      const host = new URL(data.url).hostname.replace(/^www\./, "");
      return {
        url: data.url,
        platform: "stream",
        siteName: `${probed.kind.toUpperCase()} Stream`,
        title: decodeURIComponent(new URL(data.url).pathname.split("/").pop() || "Stream"),
        author: host,
        thumbnail: "",
        durationSec: probed.durationSec,
        formats: probed.variants,
        isStream: true,
        demo: false,
      };
    }

    // 2. Platform-specific cloud extractors
    if (platform === "tiktok") {
      const tiktokData = await extractTikTok(data.url);
      if (tiktokData) return tiktokData;
    }

    if (platform === "youtube") {
      try {
        const ytData = await extractYouTube(data.url);
        if (ytData) {
          return {
            url: data.url,
            platform: "youtube",
            siteName: "YouTube",
            title: ytData.title,
            author: ytData.author,
            thumbnail: ytData.thumbnail,
            durationSec: ytData.durationSec,
            formats: ytData.formats.map((f) => ({
              id: f.id,
              kind: f.kind,
              label: f.label,
              height:
                f.height ??
                (/(\d{3,4})p/.exec(f.label)?.[1]
                  ? Number(/(\d{3,4})p/.exec(f.label)?.[1])
                  : undefined),
              hdr: /hdr/i.test(f.label) || undefined,
              codec: f.codec ?? (f.ext === "m4a" ? "aac" : f.ext),
              sizeBytes: f.sizeBytes,
              sizeExact: f.sizeExact ?? false,
              ext: f.ext,
              directUrl: f.directUrl,
              audioUrl: f.audioUrl,
            })),
            demo: false,
          };
        }
      } catch (err) {
        console.warn("YouTube extractor error:", err);
      }
    }

    if (platform === "instagram") {
      try {
        const instaData = await extractInstagram(data.url);
        const mapped = instaData ? instagramMediaToMediaInfo(data.url, instaData) : null;
        if (mapped) return mapped;
      } catch (err) {
        console.warn("Instagram extractor failed:", err);
      }
    }

    if (platform === "x") {
      const xData = await extractXPost(data.url);
      if (xData) return xData;
    }

    if (platform === "bluesky") {
      const bskyData = await extractBlueskyPost(data.url);
      if (bskyData) return bskyData;
    }

    if (platform === "tumblr") {
      const tumblrData = await extractTumblrPost(data.url);
      if (tumblrData) return tumblrData;
    }

    if (platform === "flickr") {
      const flickrData = await extractFlickrPhoto(data.url);
      if (flickrData) return flickrData;
    }

    if (platform === "reddit") {
      const redditData = await extractRedditPost(data.url);
      if (redditData) return redditData;
    }

    if (platform === "streamable") {
      const streamableData = await extractStreamable(data.url);
      if (streamableData) return streamableData;
    }

    if (platform === "pinterest") {
      const pinData = await extractPinterestPin(data.url);
      if (pinData) return pinData;
    }

    // 3. Direct media file check
    if (platform === "direct") {
      const direct = await probeDirectFile(data.url);
      if (direct) return direct;
    }

    // 4. External microservice if configured (supports all 1000+ yt-dlp sites!)
    const extractorUrl =
      typeof process !== "undefined" ? process.env?.["EVA_EXTRACTOR_URL"] : undefined;
    if (extractorUrl) {
      try {
        const res = await fetch(
          `${extractorUrl.replace(/\/$/, "")}/info?url=${encodeURIComponent(data.url)}`,
          {
            headers: getExtractorHeaders({ Accept: "application/json" }),
            signal: AbortSignal.timeout(15_000),
          },
        );
        if (res.ok) {
          const parsed = (await res.json()) as {
            title?: string;
            author?: string;
            uploader?: string;
            thumbnail?: string;
            duration?: number;
            formats?: Array<{
              id?: string | number;
              formatId?: string | number;
              kind?: "video" | "audio";
              label?: string;
              resolution?: string;
              format_note?: string;
              vcodec?: string;
              acodec?: string;
              size?: number;
              filesize?: number;
              ext?: string;
              directUrl?: string;
            }>;
          };
          const formats: MediaFormat[] = [];
          const seen = new Set<string>();
          for (const f of Array.isArray(parsed.formats) ? parsed.formats : []) {
            if (f.ext === "mhtml") continue;
            const isVideo = Boolean(f.vcodec && f.vcodec !== "none");
            const isAudio = !isVideo && Boolean(f.acodec && f.acodec !== "none");
            if (!isVideo && !isAudio) continue;
            const id = String(f.id ?? f.formatId ?? formats.length);
            const resMatch = /(\d+)x(\d+)/.exec(String(f.resolution || ""));
            const height = resMatch?.[2] ? Number(resMatch[2]) : undefined;
            const label = String(
              f.label ??
                (height
                  ? `${height}p`
                  : f.resolution || f.format_note || (isAudio ? "Audio" : "Video")),
            );
            if (seen.has(`${isAudio ? "a" : "v"}-${label}`)) continue;
            seen.add(`${isAudio ? "a" : "v"}-${label}`);
            formats.push({
              id,
              kind: f.kind ?? (isAudio ? "audio" : "video"),
              label,
              height,
              sizeBytes: f.size ?? f.filesize,
              sizeExact: Boolean(f.size ?? f.filesize),
              ext: f.ext || (isAudio ? "mp3" : "mp4"),
              directUrl: f.directUrl,
            });
          }
          formats.sort((a, b) => {
            if (a.kind !== b.kind) return a.kind === "video" ? -1 : 1;
            return (b.height ?? 0) - (a.height ?? 0);
          });
          if (formats.length > 0) {
            return {
              url: data.url,
              platform,
              siteName: PLATFORM_LABEL[platform],
              title: parsed.title || "Media",
              author: parsed.author ?? parsed.uploader,
              thumbnail: parsed.thumbnail || "",
              durationSec: Math.round(Number(parsed.duration) || 0),
              formats,
              demo: false,
            };
          }
        }
      } catch {
        // Fall through
      }
    }

    // 5. Try local yt-dlp if available (Node runtime)
    try {
      const ytdlModule = (await import("yt-dlp-exec").catch(() => null)) as
        | {
            default?: (url: string, flags: Record<string, unknown>) => Promise<unknown>;
          }
        | ((url: string, flags: Record<string, unknown>) => Promise<unknown>)
        | null;
      if (ytdlModule) {
        const ytdl = typeof ytdlModule === "function" ? ytdlModule : ytdlModule.default;
        if (typeof ytdl === "function") {
          const raw = (await ytdl(data.url, {
            dumpSingleJson: true,
            noWarnings: true,
            preferFreeFormats: true,
          })) as {
            title?: string;
            uploader?: string;
            channel?: string;
            creator?: string;
            uploader_id?: string;
            thumbnail?: string;
            thumbnails?: Array<{ url?: string }>;
            duration?: number;
            formats?: Array<{
              format_id?: string | number;
              vcodec?: string;
              acodec?: string;
              height?: number;
              resolution?: string;
              format_note?: string;
              dynamic_range?: string;
              filesize?: number;
              filesize_approx?: number;
              ext?: string;
              url?: string;
              abr?: number;
              language?: string;
            }>;
          };

          if (raw && raw.title) {
            const title: string = raw.title;
            const author: string | undefined =
              raw.uploader || raw.channel || raw.creator || raw.uploader_id;
            const thumbnail: string =
              raw.thumbnail || (Array.isArray(raw.thumbnails) && raw.thumbnails[0]?.url) || "";
            const durationSec: number = Math.round(Number(raw.duration) || 0);

            const formats: MediaFormat[] = [];
            const seenLabels = new Set<string>();
            const rawFormats = Array.isArray(raw.formats) ? raw.formats : [];

            for (const f of rawFormats.filter((f) => f.vcodec && f.vcodec !== "none")) {
              const height =
                f.height || (f.resolution ? parseInt(f.resolution.split("x")[1] || "0", 10) : 0);
              const label = height ? `${height}p` : f.format_note || "Video";
              if (seenLabels.has(label)) continue;
              seenLabels.add(label);
              formats.push({
                id: String(f.format_id),
                kind: "video",
                label,
                height: height || undefined,
                hdr: Boolean(f.dynamic_range && f.dynamic_range !== "SDR"),
                sizeBytes: f.filesize || f.filesize_approx,
                sizeExact: Boolean(f.filesize),
                ext: f.ext || "mp4",
                directUrl: typeof f.url === "string" ? f.url : undefined,
              });
              if (formats.length >= 8) break;
            }

            for (const f of rawFormats.filter(
              (f) => f.vcodec === "none" && f.acodec && f.acodec !== "none",
            )) {
              const abr = f.abr ? `${Math.round(f.abr)} kbps` : "Audio";
              if (seenLabels.has(`a-${abr}`)) continue;
              seenLabels.add(`a-${abr}`);
              formats.push({
                id: String(f.format_id),
                kind: "audio",
                label: abr,
                kbps: f.abr ? Math.round(f.abr) : undefined,
                codec: f.acodec,
                language: f.language ?? null,
                sizeBytes: f.filesize || f.filesize_approx,
                sizeExact: Boolean(f.filesize),
                ext: f.ext || "m4a",
                directUrl: typeof f.url === "string" ? f.url : undefined,
              });
              if (formats.filter((x) => x.kind === "audio").length >= 4) break;
            }

            if (formats.length > 0) {
              return {
                url: data.url,
                platform,
                siteName: PLATFORM_LABEL[platform],
                title,
                author,
                thumbnail,
                durationSec,
                formats,
                demo: false,
              };
            }
          }
        }
      }
    } catch {
      // Local yt-dlp not available
    }

    // 6. Check YouTube oEmbed status for clearer error reporting when all extractors failed
    if (platform === "youtube") {
      try {
        const oe = await fetch(
          `https://www.youtube.com/oembed?url=${encodeURIComponent(data.url)}&format=json`,
          { signal: AbortSignal.timeout(4000) },
        );
        if (oe.status === 404 || oe.status === 401 || oe.status === 403) {
          return {
            url: data.url,
            platform: "youtube",
            siteName: "YouTube",
            title: "Unavailable YouTube video",
            thumbnail: "",
            durationSec: 0,
            formats: [],
            errorCode: "SITE_UNAVAILABLE",
            errorMessage: "This YouTube video appears private, deleted, or unavailable.",
            demo: false,
          };
        }
        if (oe.ok) {
          const j = (await oe.json()) as {
            title?: unknown;
            author_name?: unknown;
            thumbnail_url?: unknown;
          };
          return {
            url: data.url,
            platform: "youtube",
            siteName: "YouTube",
            title: typeof j?.title === "string" ? j.title : "YouTube Video",
            author: typeof j?.author_name === "string" ? j.author_name : undefined,
            thumbnail: typeof j?.thumbnail_url === "string" ? j.thumbnail_url : "",
            durationSec: 0,
            formats: [],
            errorCode: "SITE_NEEDS_LOGIN",
            errorMessage:
              "YouTube asked for bot verification on the cloud server. Try again or use an external extractor.",
            demo: false,
          };
        }
      } catch {
        // ignore oEmbed check errors
      }
    }

    // 7. Try generic direct file probe if URL wasn't already probed
    if (platform === "unknown") {
      const direct = await probeDirectFile(data.url);
      if (direct) return direct;
    }

    // 8. Honest Maglev error instead of silent fake media
    return errorInfo(
      data.url,
      platform === "unknown" ? "SITE_NOT_SUPPORTED" : "SITE_FAILED",
      platform === "instagram"
        ? "Instagram didn't expose this post publicly — it may be private or require sign-in."
        : MAGLEV_ERROR_COPY[platform === "unknown" ? "SITE_NOT_SUPPORTED" : "SITE_FAILED"],
    );
  });
