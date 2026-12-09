import stillFilm from "@/assets/still-film.jpg";
import coverDoc from "@/assets/cover-doc.jpg";
import { videoSiteName, isYouTubePlaylistUrl } from "./maglev/videoHosts";
import {
  formatBytes as maglevFormatBytes,
  formatDuration as maglevFormatDuration,
} from "./maglev/format";

export type Platform =
  | "youtube"
  | "instagram"
  | "tiktok"
  | "x"
  | "reddit"
  | "vimeo"
  | "facebook"
  | "twitch"
  | "streamable"
  | "tumblr"
  | "linkedin"
  | "rumble"
  | "bilibili"
  | "jiosaavn"
  | "snapchat"
  | "pinterest"
  | "bluesky"
  | "flickr"
  | "stream"
  | "direct"
  | "unknown";

export type FormatKind = "video" | "audio";
export type DownloadMode = "all" | "video" | "audio" | "photo";

export interface MediaFormat {
  id: string;
  kind: FormatKind;
  label: string; // "1080p" | "1080p HDR" | "320 kbps"
  height?: number | undefined;
  hdr?: boolean | undefined;
  codec?: string | undefined;
  kbps?: number | undefined;
  language?: string | null | undefined;
  isOriginal?: boolean | undefined;
  sizeBytes?: number | undefined;
  sizeExact?: boolean | undefined;
  ext: string;
  directUrl?: string | undefined;
  streamKind?: "hls" | "dash" | undefined;
  audioUrl?: string | undefined;
}

export interface MediaPhoto {
  id: string;
  url: string;
  preview?: string | undefined;
  width?: number | undefined;
  height?: number | undefined;
  ext: string;
  position: number;
}

export interface MediaPlaylistEntry {
  id: string;
  title: string;
  url: string;
  durationSec?: number | undefined;
  thumbnail?: string | undefined;
}

export interface MediaPlaylist {
  id: string;
  title: string;
  total?: number | undefined;
  entries: MediaPlaylistEntry[];
}

export type MediaErrorCode =
  | "SITE_NOT_SUPPORTED"
  | "SITE_NEEDS_LOGIN"
  | "SITE_UNAVAILABLE"
  | "SITE_PROTECTED"
  | "SITE_NO_VIDEO"
  | "SITE_NO_FORMAT"
  | "STREAM_LIVE"
  | "STREAM_PROTECTED"
  | "STREAM_UNSUPPORTED"
  | "PLAYLIST_EMPTY"
  | "LAN_ADDRESS"
  | "READ_TIMEOUT"
  | "SITE_FAILED";

export interface MediaInfo {
  url: string;
  platform: Platform;
  siteName?: string | undefined;
  title: string;
  author?: string | undefined;
  thumbnail: string;
  durationSec: number;
  formats: MediaFormat[];
  photos?: MediaPhoto[] | undefined;
  playlist?: MediaPlaylist | undefined;
  isStream?: boolean | undefined;
  errorCode?: MediaErrorCode | undefined;
  errorMessage?: string | undefined;
  demo: boolean;
}

export const PLATFORM_LABEL: Record<Platform, string> = {
  youtube: "YouTube",
  instagram: "Instagram",
  tiktok: "TikTok",
  x: "X",
  reddit: "Reddit",
  vimeo: "Vimeo",
  facebook: "Facebook",
  twitch: "Twitch",
  streamable: "Streamable",
  tumblr: "Tumblr",
  linkedin: "LinkedIn",
  rumble: "Rumble",
  bilibili: "Bilibili",
  jiosaavn: "JioSaavn",
  snapchat: "Snapchat",
  pinterest: "Pinterest",
  bluesky: "Bluesky",
  flickr: "Flickr",
  stream: "Stream",
  direct: "Direct",
  unknown: "Link",
};

const NAME_TO_PLATFORM: Record<string, Platform> = {
  YouTube: "youtube",
  Instagram: "instagram",
  TikTok: "tiktok",
  X: "x",
  Reddit: "reddit",
  Vimeo: "vimeo",
  Facebook: "facebook",
  Twitch: "twitch",
  Streamable: "streamable",
  Tumblr: "tumblr",
  LinkedIn: "linkedin",
  Rumble: "rumble",
  Bilibili: "bilibili",
  JioSaavn: "jiosaavn",
  Snapchat: "snapchat",
  Pinterest: "pinterest",
  Bluesky: "bluesky",
  Flickr: "flickr",
};

export function detectPlatform(url: string): Platform {
  const site = videoSiteName(url);
  if (site && NAME_TO_PLATFORM[site]) {
    return NAME_TO_PLATFORM[site] as Platform;
  }
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.toLowerCase();
    if (path.endsWith(".m3u8") || path.endsWith(".mpd")) return "stream";
    if (/\.(mp4|webm|mkv|mov|mp3|m4a|opus|flac|wav|ogg|jpg|jpeg|png|webp|zip|pdf)$/i.test(path)) {
      return "direct";
    }
    const host = parsed.hostname.replace(/^www\./, "").replace(/^m\./, "");
    if (host === "youtu.be" || host.endsWith("youtube.com")) return "youtube";
    if (host.endsWith("instagram.com")) return "instagram";
    if (host.endsWith("tiktok.com")) return "tiktok";
    if (host === "x.com" || host.endsWith(".x.com") || host.endsWith("twitter.com")) return "x";
    if (host.endsWith("bsky.app")) return "bluesky";
    if (host.endsWith("reddit.com")) return "reddit";
    if (host.endsWith("vimeo.com")) return "vimeo";
    if (host.endsWith("pinterest.com") || host === "pin.it") return "pinterest";
    if (host.endsWith("tumblr.com")) return "tumblr";
    if (host.endsWith("flickr.com")) return "flickr";
  } catch {
    return "unknown";
  }
  return "unknown";
}

export function isPlaylistRequest(url: string): boolean {
  return isYouTubePlaylistUrl(url);
}

/** Pull the first http(s) URL out of shared text. */
export function extractUrl(text: string | undefined | null): string | null {
  if (!text) return null;
  const m = text.match(/https?:\/\/[^\s<>"']+/i);
  if (!m) return null;
  try {
    return new URL(m[0]).toString();
  } catch {
    return null;
  }
}

export function formatBytes(bytes?: number): string {
  if (!bytes) return "—";
  return maglevFormatBytes(bytes);
}

export function formatDuration(sec: number): string {
  return maglevFormatDuration(sec);
}

export const MAGLEV_ERROR_COPY: Record<MediaErrorCode, string> = {
  SITE_NOT_SUPPORTED: "No readable video or photo was found at this link.",
  SITE_NEEDS_LOGIN: "This site only shows this media to people who are signed in.",
  SITE_UNAVAILABLE: "It may be private, removed, or geo-blocked where you are.",
  SITE_PROTECTED: "The site protects this media with DRM, so it can't be saved.",
  SITE_NO_VIDEO: "There's no video in this post.",
  SITE_NO_FORMAT: "No downloadable file format could be extracted from this page.",
  STREAM_LIVE: "Live streams can't be saved until the broadcast has ended.",
  STREAM_PROTECTED: "This stream uses DRM encryption and can't be saved.",
  STREAM_UNSUPPORTED: "This stream manifest format isn't supported yet.",
  PLAYLIST_EMPTY: "This playlist is empty, or every video in it is private or removed.",
  LAN_ADDRESS: "Eva doesn't fetch media from local or private network addresses.",
  READ_TIMEOUT: "The site didn't answer in time. Try again.",
  SITE_FAILED: "Couldn't read this link. Check the URL or connect an extractor service.",
};

const MB = 1024 * 1024;

function buildFormats(durationSec: number): MediaFormat[] {
  const min = durationSec / 60;
  return [
    {
      id: "v1080",
      kind: "video",
      label: "1080p",
      height: 1080,
      sizeBytes: Math.round(min * 19 * MB),
      ext: "mp4",
    },
    {
      id: "v720",
      kind: "video",
      label: "720p",
      height: 720,
      sizeBytes: Math.round(min * 9.3 * MB),
      ext: "mp4",
    },
    {
      id: "v480",
      kind: "video",
      label: "480p",
      height: 480,
      sizeBytes: Math.round(min * 4 * MB),
      ext: "mp4",
    },
    {
      id: "a320",
      kind: "audio",
      label: "320 kbps",
      kbps: 320,
      codec: "mp3",
      sizeBytes: Math.round(min * 2.4 * MB),
      ext: "mp3",
    },
    {
      id: "a192",
      kind: "audio",
      label: "192 kbps",
      kbps: 192,
      codec: "mp3",
      sizeBytes: Math.round(min * 1.44 * MB),
      ext: "mp3",
    },
    {
      id: "a128",
      kind: "audio",
      label: "128 kbps",
      kbps: 128,
      codec: "mp3",
      sizeBytes: Math.round(min * 0.96 * MB),
      ext: "mp3",
    },
  ];
}

export function mockMediaInfo(url: string): MediaInfo {
  const platform = detectPlatform(url);
  let title = "Shared Media";
  let author = "Online Media";
  let durationSec = 120;

  try {
    const parsed = new URL(url);
    if (platform === "instagram") {
      const match = url.match(/(?:reel|p|tv)\/([a-zA-Z0-9_-]+)/i);
      const shortcode = match ? match[1] : "";
      title = shortcode ? `Instagram Reel (${shortcode})` : "Instagram Reel";
      author = "@instagram";
      durationSec = 60;
    } else if (platform === "youtube") {
      let videoId = "";
      if (parsed.hostname.includes("youtu.be")) {
        videoId = parsed.pathname.slice(1).split("?")[0] || "";
      } else if (parsed.pathname.includes("/shorts/")) {
        videoId = parsed.pathname.split("/shorts/")[1]?.split("?")[0]?.split("/")[0] || "";
      } else {
        videoId = parsed.searchParams.get("v") || "";
      }
      title = videoId
        ? parsed.pathname.includes("/shorts/")
          ? `YouTube Short (${videoId})`
          : `YouTube Video (${videoId})`
        : "YouTube Video";
      author = "YouTube Channel";
      durationSec = parsed.pathname.includes("/shorts/") ? 45 : 240;
    } else if (platform === "tiktok") {
      const match = url.match(/video\/([0-9]+)/i);
      const id = match ? match[1] : "";
      title = id ? `TikTok Video (${id})` : "TikTok Video";
      author = "@tiktok";
      durationSec = 45;
    } else if (platform === "x") {
      const match = url.match(/status\/([0-9]+)/i);
      const id = match ? match[1] : "";
      title = id ? `Post on X (${id})` : "Post on X";
      author = "@x";
      durationSec = 90;
    } else {
      title = parsed.hostname.replace(/^www\./, "");
      author = "Web Media";
      durationSec = 120;
    }
  } catch {
    // fallback defaults
  }

  const INSTAGRAM_FALLBACK_THUMB = `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600" viewBox="0 0 600 600">
      <defs>
        <linearGradient id="ig" x1="0%" y1="100%" x2="100%" y2="0%">
          <stop offset="0%" stop-color="#fdf497" />
          <stop offset="5%" stop-color="#fdf497" />
          <stop offset="45%" stop-color="#fd5949" />
          <stop offset="60%" stop-color="#d6249f" />
          <stop offset="90%" stop-color="#285AEB" />
        </linearGradient>
      </defs>
      <rect width="600" height="600" rx="40" fill="url(#ig)" />
      <rect x="170" y="170" width="260" height="260" rx="60" fill="none" stroke="#ffffff" stroke-width="26" />
      <circle cx="300" cy="300" r="65" fill="none" stroke="#ffffff" stroke-width="26" />
      <circle cx="370" cy="230" r="18" fill="#ffffff" />
    </svg>`,
  )}`;

  const thumb =
    platform === "youtube"
      ? stillFilm
      : platform === "instagram"
        ? INSTAGRAM_FALLBACK_THUMB
        : coverDoc;
  return {
    url,
    platform,
    siteName: PLATFORM_LABEL[platform],
    title,
    author,
    thumbnail: thumb,
    durationSec,
    formats: buildFormats(durationSec),
    demo: true,
  };
}
