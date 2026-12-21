export interface VideoHostRule {
  host: string;
  name: string;
  path: string;
}

/**
 * Ported from Kaos599/Maglev constants/videoHosts.generated.ts.
 * Longest host is checked first so clips.twitch.tv beats twitch.tv.
 */
export const VIDEO_HOST_RULES: readonly VideoHostRule[] = [
  {
    host: "youtube.com",
    name: "YouTube",
    path: "^/(?:watch/?$|shorts/[\\w-]+|live/[\\w-]+|playlist/?$)",
  },
  { host: "youtu.be", name: "YouTube", path: "^/[\\w-]{6,}" },
  { host: "x.com", name: "X", path: "^/[^/]+/status/\\d+" },
  { host: "twitter.com", name: "X", path: "^/[^/]+/status/\\d+" },
  {
    host: "instagram.com",
    name: "Instagram",
    path: "^/(?:[^/]+/)?(?:reels?|p|tv|share)/(?:(?:reel|p|tv)/)?[\\w-]+",
  },
  {
    host: "instagr.am",
    name: "Instagram",
    path: "^/(?:reels?|p|tv|share)/(?:(?:reel|p|tv)/)?[\\w-]+",
  },
  { host: "reddit.com", name: "Reddit", path: "^/r/[^/]+/comments/\\w+" },
  { host: "vimeo.com", name: "Vimeo", path: "^/(?:[^/]+/)*\\d{5,}" },
  { host: "tiktok.com", name: "TikTok", path: "^/@[^/]+/video/\\d+" },
  {
    host: "facebook.com",
    name: "Facebook",
    path: "^/(?:watch/?$|reel/\\d+|share/[vr]/[\\w-]+|[^/]+/videos/(?:[^/]+/)?\\d+|video\\.php$)",
  },
  { host: "fb.watch", name: "Facebook", path: "^/[\\w-]+" },
  { host: "clips.twitch.tv", name: "Twitch", path: "^/[\\w-]+" },
  { host: "twitch.tv", name: "Twitch", path: "^/[^/]+/clip/[\\w-]+" },
  { host: "streamable.com", name: "Streamable", path: "^/(?:e/)?[A-Za-z0-9]+/?$" },
  { host: "tumblr.com", name: "Tumblr", path: "^/(?:post/\\d+|[\\w-]+/\\d+)" },
  { host: "linkedin.com", name: "LinkedIn", path: "^/(?:posts/[^/]+|feed/update/[^/]+)" },
  { host: "rumble.com", name: "Rumble", path: "^/(?:v[A-Za-z0-9]+-[^/]*\\.html$|embed/[\\w.-]+)" },
  { host: "bilibili.com", name: "Bilibili", path: "^/video/(?:BV\\w+|av\\d+)" },
  { host: "b23.tv", name: "Bilibili", path: "^/[\\w-]+" },
  {
    host: "jiosaavn.com",
    name: "JioSaavn",
    path: "^/(?:song|s/song|album|artist|featured|s/playlist)/[^/]+",
  },
  {
    host: "saavn.com",
    name: "JioSaavn",
    path: "^/(?:song|s/song|album|artist|featured|s/playlist)/[^/]+",
  },
  {
    host: "snapchat.com",
    name: "Snapchat",
    path: "^/(?:(?:@[^/]+/)?spotlight/[\\w-]+|t/[\\w-]+|add/[^/]+|@[^/]+)",
  },
  { host: "story.snapchat.com", name: "Snapchat", path: "^/[^/]+" },
  { host: "pinterest.com", name: "Pinterest", path: "^/pin/\\d+" },
  { host: "pin.it", name: "Pinterest", path: "^/\\w+/?$" },
  { host: "bsky.app", name: "Bluesky", path: "^/profile/[^/]+/post/\\w+" },
  { host: "flickr.com", name: "Flickr", path: "^/photos/[^/]+/\\d+" },
];

const RULES = [...VIDEO_HOST_RULES].sort((a, b) => b.host.length - a.host.length);
const PAGE_PATHS: Record<string, RegExp> = Object.fromEntries(
  VIDEO_HOST_RULES.map((h) => [h.host, new RegExp(h.path)]),
);

const POST_SITES = new Set([
  "Instagram",
  "X",
  "Reddit",
  "Tumblr",
  "LinkedIn",
  "Bluesky",
  "Pinterest",
  "Flickr",
]);

function hostOf(url: string): string {
  const m = /^https?:\/\/(?:[^/?#@]*@)?(\[[^\]]+\]|[^/?#:]+)/i.exec((url ?? "").trim());
  return m?.[1] ? m[1].toLowerCase().replace(/\.$/, "") : "";
}

function pathOf(url: string): string {
  const m = /^https?:\/\/[^/?#]+(\/[^?#]*)?/i.exec((url ?? "").trim());
  return m?.[1] || "/";
}

export function videoSiteHost(url: string): string | null {
  const host = hostOf(url);
  if (!host) return null;
  const hit = RULES.find((h) => host === h.host || host.endsWith(`.${h.host}`));
  return hit?.host ?? null;
}

export function videoSiteName(url: string): string | null {
  const host = videoSiteHost(url);
  if (!host) return null;
  return RULES.find((h) => h.host === host)?.name ?? null;
}

export function isVideoLink(url: string): boolean {
  const host = videoSiteHost(url);
  if (!host) return false;
  return PAGE_PATHS[host]?.test(pathOf(url)) ?? false;
}

export function isYouTubePlaylistUrl(url: string): boolean {
  try {
    const parsed = new URL(url.trim());
    const host = parsed.hostname.toLowerCase();
    if (!host.endsWith("youtube.com")) return false;
    const list = parsed.searchParams.get("list")?.trim() || "";
    if (!list || /^RD/i.test(list)) return false;
    const isPlaylistPath = /^\/playlist\/?$/i.test(parsed.pathname);
    const isWatchWithoutVideo =
      /^\/watch\/?$/i.test(parsed.pathname) && !parsed.searchParams.get("v");
    return isPlaylistPath || isWatchWithoutVideo;
  } catch {
    return false;
  }
}

export function extractYouTubePlaylistUrl(url: string): string | null {
  try {
    const parsed = new URL(url.trim());
    const host = parsed.hostname.toLowerCase();
    if (!host.endsWith("youtube.com") && host !== "youtu.be") return null;
    const list = parsed.searchParams.get("list")?.trim() || "";
    if (!list || /^RD/i.test(list)) return null;
    return `https://www.youtube.com/playlist?list=${encodeURIComponent(list)}`;
  } catch {
    return null;
  }
}

export function isPlaylistUrl(url: string): boolean {
  return isYouTubePlaylistUrl(url);
}

/**
 * Live recognition badge copy (ported from Maglev's utils/linkRecognised.ts).
 */
export function recognisedLink(text: string): string | null {
  let u = (text ?? "").trim();
  if (!u || /\s/.test(u) || /^magnet:/i.test(u)) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) u = `https://${u}`;
  if (!/^https?:\/\//i.test(u)) return null;
  const host = hostOf(u).replace(/^(?:www|m|music)\./, "");
  if (!/\.[a-z]{2,}$/i.test(host)) return null;

  if (isYouTubePlaylistUrl(u)) return "YouTube playlist";
  if (/\.(?:m3u8)(?:[?#]|$)/i.test(u)) return "HLS stream (.m3u8)";
  if (/\.(?:mpd)(?:[?#]|$)/i.test(u)) return "DASH stream (.mpd)";
  if (/\.(?:mp4|webm|mkv|mov|mp3|m4a|opus|flac|wav|zip|pdf|apk)(?:[?#]|$)/i.test(u)) {
    return `Direct file on ${host}`;
  }
  if (host === "jiosaavn.com" || host.endsWith(".jiosaavn.com")) return "JioSaavn song";
  if (isVideoLink(u)) {
    const site = videoSiteName(u);
    if (site) return POST_SITES.has(site) ? `${site} post` : `${site} video`;
  }
  return `Link to ${host}`;
}

const TRACKING_PARAMS = /^(utm_.*|si|s|t|feature|ref|ref_src|ref_url|fbclid|igsh|igshid|pp)$/i;

/** Strip tracking parameters and normalize host for deduplication & already-downloaded detection. */
export function linkKey(url: string): string {
  const m = /^https?:\/\/([^/?#]+)([^?#]*)(\?[^#]*)?/i.exec((url ?? "").trim());
  if (!m || !m[1]) return "";
  let host = m[1].toLowerCase().replace(/^(www|m|mobile)\./, "");
  let path = m[2] === "/" ? "" : (m[2] ?? "").replace(/\/+$/, "");
  const params = (m[3] ?? "").replace(/^\?/, "").split("&").filter(Boolean);
  if (host === "twitter.com") host = "x.com";
  if (host === "youtu.be") {
    params.unshift(`v=${path.replace(/^\//, "")}`);
    host = "youtube.com";
    path = "/watch";
  }
  const kept = params.filter((p) => !TRACKING_PARAMS.test(p.split("=")[0] ?? "")).sort();
  return `${host}${path}${kept.length ? `?${kept.join("&")}` : ""}`;
}

export function cleanShareUrl(url: string): string {
  try {
    const parsed = new URL(url.trim());
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (TRACKING_PARAMS.test(key)) parsed.searchParams.delete(key);
    }
    return parsed.toString();
  } catch {
    return url.trim();
  }
}

export function isOwnNetworkHost(hostInput: string): boolean {
  const h = hostInput
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (!h) return false;
  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".lan") ||
    h.endsWith(".home.arpa") ||
    h.endsWith(".localdomain")
  ) {
    return true;
  }
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h)) return true;
  const m172 = /^172\.(\d+)\./.exec(h);
  if (m172?.[1]) {
    const b = Number(m172[1]);
    if (b >= 16 && b <= 31) return true;
  }
  if (h === "::1" || h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd")) return true;
  return !h.includes(".");
}
