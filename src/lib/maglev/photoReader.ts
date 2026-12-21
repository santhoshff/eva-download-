import type { MediaFormat, MediaInfo, MediaPhoto } from "../media";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function titleOf(text: string | null | undefined, fallback: string): string {
  const line =
    (text ?? "")
      .replace(/https?:\/\/\S+/g, " ")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find((s) => s.length > 0) ?? "";
  const clean = line.replace(/\s+/g, " ").trim();
  if (!clean) return fallback;
  return clean.length > 80 ? `${clean.slice(0, 77).trimEnd()}...` : clean;
}

function extFromUrl(url: string, fallback = "jpg"): string {
  try {
    const u = new URL(url);
    const fmt = u.searchParams.get("format");
    if (fmt && /^[a-z0-9]{2,5}$/i.test(fmt)) return fmt.toLowerCase();
    if (u.hash.startsWith("#format=")) {
      const hFmt = u.hash.slice("#format=".length).toLowerCase();
      if (/^[a-z0-9]{2,5}$/.test(hFmt)) return hFmt;
    }
    const m = /\.([a-z0-9]{2,5})$/i.exec(u.pathname);
    if (m?.[1]) return m[1].toLowerCase();
  } catch {
    // ignore
  }
  return fallback;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fetchJson(url: string, headers: Record<string, string> = {}): Promise<any | null> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "application/json", ...headers },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function fetchText(
  url: string,
  headers: Record<string, string> = {},
): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9", ...headers },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

/**
 * Maglev's X embed syndication token: ((id / 1e15) * pi).toString(36) with "0" and "." stripped.
 */
export function xSyndicationToken(id: string): string {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/[0.]/g, "");
}

interface XMediaItem {
  type?: string;
  media_url_https?: string;
  original_info?: { width?: number; height?: number };
  video_info?: {
    duration_millis?: number;
    variants?: Array<{ content_type?: string; url?: string; bitrate?: number }>;
  };
}

/**
 * X / Twitter extractor ported from Maglev's PhotoReader.kt (photos + videos + mixed posts).
 */
export async function extractXPost(url: string): Promise<MediaInfo | null> {
  const m = /\/status(?:es)?\/(\d{5,25})/.exec(url);
  const id = m?.[1];
  if (!id) return null;

  const t = await fetchJson(
    `https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=${xSyndicationToken(id)}&lang=en`,
  );
  if (!t || typeof t !== "object") return null;

  const media: XMediaItem[] = Array.isArray(t.mediaDetails) ? (t.mediaDetails as XMediaItem[]) : [];
  const photos: MediaPhoto[] = [];
  const formats: MediaFormat[] = [];
  let durationSec = 0;

  for (let i = 0; i < media.length; i++) {
    const item = media[i];
    if (!item) continue;
    const link = typeof item.media_url_https === "string" ? item.media_url_https : "";
    if (item.type === "photo" && link.startsWith("https://")) {
      const ext = link.split(".").pop()?.split("?")[0] || "jpg";
      const base = link.slice(0, link.lastIndexOf("."));
      const origUrl = `${base}?format=${ext}&name=orig`;
      photos.push({
        id: `x-photo-${i + 1}`,
        url: origUrl,
        preview: link,
        width: typeof item.original_info?.width === "number" ? item.original_info.width : undefined,
        height:
          typeof item.original_info?.height === "number" ? item.original_info.height : undefined,
        ext,
        position: i + 1,
      });
    } else if (item.video_info) {
      const dur = Math.round(Number(item.video_info.duration_millis || 0) / 1000);
      if (dur > durationSec) durationSec = dur;
      const variants = Array.isArray(item.video_info.variants) ? item.video_info.variants : [];
      const mp4s = variants
        .filter(
          (v): v is { content_type?: string; url: string; bitrate?: number } =>
            v?.content_type === "video/mp4" && typeof v.url === "string",
        )
        .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0));

      const seen = new Set<string>();
      for (const v of mp4s) {
        const resMatch = /\/(\d+)x(\d+)\//.exec(v.url);
        const w = resMatch?.[1] ? Number(resMatch[1]) : 0;
        const h = resMatch?.[2] ? Number(resMatch[2]) : 0;
        const shortEdge = w && h ? Math.min(w, h) : h;
        const label = shortEdge ? `${shortEdge}p` : `Variant ${formats.length + 1}`;
        if (seen.has(label)) continue;
        seen.add(label);
        const bitrate = Number(v.bitrate || 0);
        const estBytes = bitrate && dur ? Math.round((bitrate * dur) / 8) : undefined;
        formats.push({
          id: `x-v-${i}-${formats.length}`,
          kind: "video",
          label,
          height: shortEdge || undefined,
          sizeBytes: estBytes,
          sizeExact: false,
          ext: "mp4",
          directUrl: v.url,
        });
      }

      if (mp4s[0]?.url && !formats.some((f) => f.kind === "audio")) {
        formats.push({
          id: `x-audio-${i}`,
          kind: "audio",
          label: "Original Audio",
          sizeBytes: dur ? Math.round((128 * 1000 * dur) / 8) : undefined,
          sizeExact: false,
          ext: "mp4",
          directUrl: mp4s[0].url,
        });
      }
    }
  }

  if (photos.length === 0 && formats.length === 0) return null;

  const handle = typeof t.user?.screen_name === "string" ? `@${t.user.screen_name}` : "@x";
  const thumb =
    photos[0]?.preview ||
    photos[0]?.url ||
    (typeof media[0]?.media_url_https === "string" ? media[0].media_url_https : "");

  return {
    url,
    platform: "x",
    siteName: "X",
    title: titleOf(t.text, handle !== "@x" ? `Post by ${handle}` : "Post on X"),
    author: handle,
    thumbnail: thumb,
    durationSec,
    formats,
    photos: photos.length > 0 ? photos : undefined,
    demo: false,
  };
}

/**
 * Bluesky extractor ported from Maglev's PhotoReader.kt (ATProto XRPC + original PDS blob).
 */
export async function extractBlueskyPost(url: string): Promise<MediaInfo | null> {
  let path = "";
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  const m = /^\/profile\/([^/]+)\/post\/([\w]+)/.exec(path);
  if (!m?.[1] || !m[2]) return null;
  const actor = m[1];
  const rkey = m[2];
  const api = "https://public.api.bsky.app/xrpc";

  let did = actor.startsWith("did:") ? actor : "";
  if (!did) {
    const resolved = await fetchJson(
      `${api}/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(actor)}`,
    );
    did = typeof resolved?.did === "string" ? resolved.did : "";
  }
  if (!did) return null;

  const uri = `at://${did}/app.bsky.feed.post/${rkey}`;
  const thread = await fetchJson(
    `${api}/app.bsky.feed.getPostThread?uri=${encodeURIComponent(uri)}&depth=0&parentHeight=0`,
  );
  const post = thread?.thread?.post;
  if (!post) return null;

  let embed = post.embed;
  if (embed?.$type?.startsWith("app.bsky.embed.recordWithMedia")) {
    embed = embed.media;
  }

  const photos: MediaPhoto[] = [];
  const formats: MediaFormat[] = [];

  if (embed?.$type?.startsWith("app.bsky.embed.images") && Array.isArray(embed.images)) {
    for (let i = 0; i < embed.images.length; i++) {
      const img = embed.images[i];
      const fullsize = typeof img?.fullsize === "string" ? img.fullsize : "";
      if (!fullsize.startsWith("https://")) continue;
      photos.push({
        id: `bsky-photo-${i + 1}`,
        url: fullsize,
        preview: typeof img?.thumb === "string" ? img.thumb : fullsize,
        width: typeof img?.aspectRatio?.width === "number" ? img.aspectRatio.width : undefined,
        height: typeof img?.aspectRatio?.height === "number" ? img.aspectRatio.height : undefined,
        ext: extFromUrl(fullsize, "jpg"),
        position: i + 1,
      });
    }
  } else if (
    embed?.$type?.startsWith("app.bsky.embed.video") &&
    typeof embed.playlist === "string"
  ) {
    formats.push({
      id: "bsky-hls",
      kind: "video",
      label: "HLS Video",
      ext: "mp4",
      directUrl: embed.playlist,
      streamKind: "hls",
    });
  }

  if (photos.length === 0 && formats.length === 0) return null;
  const handle = typeof post.author?.handle === "string" ? `@${post.author.handle}` : "@bluesky";
  const thumb =
    photos[0]?.preview ||
    photos[0]?.url ||
    (typeof embed?.thumbnail === "string" ? embed.thumbnail : "");

  return {
    url,
    platform: "bluesky",
    siteName: "Bluesky",
    title: titleOf(post.record?.text, `Post by ${handle}`),
    author: handle,
    thumbnail: thumb,
    durationSec: 0,
    formats,
    photos: photos.length > 0 ? photos : undefined,
    isStream: formats.some((f) => Boolean(f.streamKind)),
    demo: false,
  };
}

function parseOgImages(html: string): string[] {
  const out: string[] = [];
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    if (!/(?:property|name)\s*=\s*["']og:image(?::url|:secure_url)?["']/i.test(tag)) continue;
    const c = /content\s*=\s*"([^"]*)"|content\s*=\s*'([^']*)'/i.exec(tag);
    const val = (c?.[1] || c?.[2] || "").replace(/&amp;/g, "&").trim();
    if (val.startsWith("https://") && !out.includes(val)) out.push(val);
  }
  return out;
}

function parseOgTitle(html: string): string {
  const tag = /<meta\b[^>]*og:title[^>]*>/i.exec(html)?.[0] ?? "";
  const c = /content\s*=\s*"([^"]*)"|content\s*=\s*'([^']*)'/i.exec(tag);
  return (c?.[1] || c?.[2] || "")
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .trim();
}

/**
 * Tumblr photo extractor ported from Maglev's PhotoReader.kt.
 */
export async function extractTumblrPost(url: string): Promise<MediaInfo | null> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const h = parsed.hostname.toLowerCase();
  let blog = "";
  let id = "";
  if (h === "tumblr.com" || h === "www.tumblr.com") {
    const m = /^\/([\w-]+)\/(\d+)/.exec(parsed.pathname);
    if (!m?.[1] || !m[2]) return null;
    blog = m[1];
    id = m[2];
  } else if (h.endsWith(".tumblr.com")) {
    const m = /^\/post\/(\d+)/.exec(parsed.pathname);
    if (!m?.[1]) return null;
    blog = h.replace(/\.tumblr\.com$/, "");
    id = m[1];
  } else {
    return null;
  }

  const html = await fetchText(`https://${blog}.tumblr.com/post/${id}`, {
    "User-Agent": "WhatsApp/2.0",
  });
  if (!html) return null;

  const photos = parseOgImages(html)
    .filter((img) => !img.toLowerCase().includes("avatar"))
    .map((img, idx): MediaPhoto => {
      const big = /^https:\/\/\d*\.?media\.tumblr\.com\//.test(img)
        ? img.replace(/\/s\d+x\d+(\/|$)/, "/s2048x3072$1")
        : img;
      return {
        id: `tumblr-${idx + 1}`,
        url: big,
        preview: img,
        ext: extFromUrl(big, "jpg"),
        position: idx + 1,
      };
    });

  if (photos.length === 0) return null;
  return {
    url,
    platform: "tumblr",
    siteName: "Tumblr",
    title: parseOgTitle(html) || `Post by ${blog}`,
    author: `@${blog}`,
    thumbnail: photos[0]?.preview || photos[0]?.url || "",
    durationSec: 0,
    formats: [],
    photos,
    demo: false,
  };
}

/**
 * Flickr extractor ported from Maglev's PhotoReader.kt (oEmbed up to 4096px).
 */
export async function extractFlickrPhoto(url: string): Promise<MediaInfo | null> {
  const m = /\/photos\/([^/]+)\/(\d+)/.exec(url);
  if (!m?.[1] || !m[2]) return null;
  const page = `https://www.flickr.com/photos/${m[1]}/${m[2]}/`;
  const o = await fetchJson(
    `https://www.flickr.com/services/oembed/?format=json&maxwidth=4096&maxheight=4096&url=${encodeURIComponent(page)}`,
  );
  if (!o || o.type !== "photo" || typeof o.url !== "string") return null;
  const photo: MediaPhoto = {
    id: `flickr-${m[2]}`,
    url: o.url,
    preview: typeof o.thumbnail_url === "string" ? o.thumbnail_url : o.url,
    width: typeof o.width === "number" ? o.width : undefined,
    height: typeof o.height === "number" ? o.height : undefined,
    ext: extFromUrl(o.url, "jpg"),
    position: 1,
  };
  return {
    url,
    platform: "flickr",
    siteName: "Flickr",
    title: typeof o.title === "string" && o.title.trim() ? o.title.trim() : "Photo on Flickr",
    author: typeof o.author_name === "string" ? o.author_name : m[1],
    thumbnail: photo.preview || photo.url,
    durationSec: 0,
    formats: [],
    photos: [photo],
    demo: false,
  };
}

/**
 * Streamable extractor (public JSON API).
 */
export async function extractStreamable(url: string): Promise<MediaInfo | null> {
  const m = /streamable\.com\/(?:e\/)?([A-Za-z0-9]+)/i.exec(url);
  const code = m?.[1];
  if (!code) return null;
  const data = await fetchJson(`https://api.streamable.com/videos/${code}`);
  if (!data || data.status !== 2) return null;

  const formats: MediaFormat[] = [];
  const files = data.files && typeof data.files === "object" ? Object.entries(data.files) : [];
  for (const [key, raw] of files) {
    const f = raw as { url?: unknown; height?: unknown; size?: unknown };
    if (typeof f?.url !== "string") continue;
    const direct = f.url.startsWith("//") ? `https:${f.url}` : f.url;
    const h = typeof f.height === "number" ? f.height : undefined;
    formats.push({
      id: `streamable-${key}`,
      kind: "video",
      label: h ? `${h}p` : key,
      height: h,
      sizeBytes: typeof f.size === "number" ? f.size : undefined,
      sizeExact: typeof f.size === "number",
      ext: "mp4",
      directUrl: direct,
    });
  }
  formats.sort((a, b) => (b.height ?? 0) - (a.height ?? 0));
  if (formats.length === 0) return null;
  const thumb =
    typeof data.thumbnail_url === "string"
      ? data.thumbnail_url.startsWith("//")
        ? `https:${data.thumbnail_url}`
        : data.thumbnail_url
      : "";
  return {
    url,
    platform: "streamable",
    siteName: "Streamable",
    title:
      typeof data.title === "string" && data.title.trim()
        ? data.title.trim()
        : `Streamable (${code})`,
    thumbnail: thumb,
    durationSec: Math.round(Number(data.files?.mp4?.duration || 0)),
    formats,
    demo: false,
  };
}

/**
 * Reddit public post JSON extractor (v.redd.it video + gallery photos).
 */
export async function extractRedditPost(url: string): Promise<MediaInfo | null> {
  let clean = url.split("?")[0] ?? url;
  clean = clean.replace(/\/+$/, "");
  const json = await fetchJson(`${clean}.json`);
  const post = Array.isArray(json) ? json[0]?.data?.children?.[0]?.data : null;
  if (!post) return null;

  const formats: MediaFormat[] = [];
  const photos: MediaPhoto[] = [];

  const redditVideo = post.secure_media?.reddit_video || post.media?.reddit_video;
  if (redditVideo && typeof redditVideo.fallback_url === "string") {
    const h = typeof redditVideo.height === "number" ? redditVideo.height : undefined;
    formats.push({
      id: "reddit-mp4",
      kind: "video",
      label: h ? `${h}p` : "Video",
      height: h,
      ext: "mp4",
      directUrl: redditVideo.fallback_url.replace(/&amp;/g, "&"),
    });
    if (typeof redditVideo.hls_url === "string") {
      formats.push({
        id: "reddit-hls",
        kind: "video",
        label: h ? `${h}p (HLS with Audio)` : "HLS with Audio",
        height: h,
        ext: "mp4",
        directUrl: redditVideo.hls_url.replace(/&amp;/g, "&"),
        streamKind: "hls",
      });
    }
  }

  if (post.is_gallery && post.media_metadata && typeof post.media_metadata === "object") {
    const items = Array.isArray(post.gallery_data?.items)
      ? (post.gallery_data.items as Array<{ media_id?: string }>)
      : [];
    const orderedIds =
      items.length > 0 ? items.map((i) => i.media_id) : Object.keys(post.media_metadata);
    orderedIds.forEach((id, idx) => {
      if (!id) return;
      const meta = post.media_metadata[id];
      const u = meta?.s?.u;
      if (typeof u === "string") {
        const cleanUrl = u.replace(/&amp;/g, "&");
        photos.push({
          id: `reddit-photo-${idx + 1}`,
          url: cleanUrl,
          preview: cleanUrl,
          width: typeof meta?.s?.x === "number" ? meta.s.x : undefined,
          height: typeof meta?.s?.y === "number" ? meta.s.y : undefined,
          ext: extFromUrl(cleanUrl, "jpg"),
          position: idx + 1,
        });
      }
    });
  } else if (
    typeof post.url_overridden_by_dest === "string" &&
    /\.(jpg|jpeg|png|webp)(\?|$)/i.test(post.url_overridden_by_dest)
  ) {
    photos.push({
      id: "reddit-photo-1",
      url: post.url_overridden_by_dest,
      preview: post.url_overridden_by_dest,
      ext: extFromUrl(post.url_overridden_by_dest, "jpg"),
      position: 1,
    });
  }

  if (formats.length === 0 && photos.length === 0) return null;
  const thumb =
    (typeof post.thumbnail === "string" && post.thumbnail.startsWith("https://")
      ? post.thumbnail
      : "") ||
    photos[0]?.preview ||
    "";

  return {
    url,
    platform: "reddit",
    siteName: "Reddit",
    title: typeof post.title === "string" ? post.title : "Reddit Post",
    author: typeof post.author === "string" ? `u/${post.author}` : undefined,
    thumbnail: thumb,
    durationSec: Math.round(Number(redditVideo?.duration || 0)),
    formats,
    photos: photos.length > 0 ? photos : undefined,
    demo: false,
  };
}

/**
 * Pinterest pin photo extractor (reads public og:image & pin metadata).
 */
export async function extractPinterestPin(url: string): Promise<MediaInfo | null> {
  const html = await fetchText(url);
  if (!html) return null;
  const imgs = parseOgImages(html).filter((u) => u.includes("pinimg.com"));
  if (imgs.length === 0) return null;
  const photos: MediaPhoto[] = imgs.map((u, i) => {
    const orig = u.replace(/\/(?:236x|474x|564x|736x)\//, "/originals/");
    return {
      id: `pin-${i + 1}`,
      url: orig,
      preview: u,
      ext: extFromUrl(orig, "jpg"),
      position: i + 1,
    };
  });
  return {
    url,
    platform: "pinterest",
    siteName: "Pinterest",
    title: parseOgTitle(html) || "Pinterest Pin",
    thumbnail: photos[0]?.preview || photos[0]?.url || "",
    durationSec: 0,
    formats: [],
    photos,
    demo: false,
  };
}
