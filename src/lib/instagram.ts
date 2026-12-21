import type { MediaFormat, MediaInfo, MediaPhoto } from "./media";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export interface IgHttpResponse {
  ok: boolean;
  status: number;
  url?: string | undefined;
  setCookies?: string[] | undefined;
  body: string;
}

export type IgHttpFn = (
  url: string,
  opts?: { method?: "GET" | "POST"; headers?: Record<string, string>; body?: string },
) => Promise<IgHttpResponse>;

export function shortcodeToMediaId(shortcode: string): string {
  let mediaId = 0n;
  for (const char of shortcode) {
    const idx = ALPHABET.indexOf(char);
    if (idx === -1) break;
    mediaId = mediaId * 64n + BigInt(idx);
  }
  return mediaId.toString();
}

export function extractShortcode(url: string): string | null {
  const match = url.match(/(?:^|\/)(?:reel|p|tv|reels)\/([a-zA-Z0-9_-]+)/i);
  return match && match[1] ? match[1] : null;
}

export function isInstagramShareUrl(url: string): boolean {
  return /(?:instagram\.com|instagr\.am)\/(?:[^/]+\/)?share\/(?:(?:reel|p|tv)\/)?[a-zA-Z0-9_-]+/i.test(
    url,
  );
}

function extractLsdToken(webpage: string): string | null {
  const patterns = [/\["LSD",\[\],\{"token":"([^"]+)"/, /"LSD",\[\],\{"token":"([^"]+)"/];
  for (const p of patterns) {
    const m = webpage.match(p);
    if (m?.[1]) return m[1];
  }
  const eqmc = webpage.match(/<script\b[^>]*\bid=["']__eqmc["'][^>]*>(.*?)<\/script>/s);
  if (eqmc?.[1]) {
    try {
      const data = JSON.parse(eqmc[1]) as { l?: unknown };
      if (typeof data?.l === "string") return data.l;
    } catch {
      // ignore invalid __eqmc JSON
    }
  }
  return null;
}

export interface InstagramPhoto {
  id: string;
  url: string;
  preview?: string | undefined;
  width?: number | undefined;
  height?: number | undefined;
  position: number;
}

export interface InstagramMedia {
  id: string;
  title: string;
  uploader: string;
  thumbnail: string;
  videoUrl?: string | undefined;
  videoVersions: Array<{
    url: string;
    width?: number;
    height?: number;
  }>;
  photos?: InstagramPhoto[] | undefined;
  duration?: number | undefined;
}

interface IgVideoVersion {
  url: string;
  width?: number;
  height?: number;
}

interface IgImageCandidate {
  url: string;
  width?: number;
  height?: number;
}

interface IgCarouselItem {
  video_versions?: IgVideoVersion[];
  image_versions2?: { candidates?: IgImageCandidate[] };
}

interface IgPolarisMedia {
  user?: { username?: string };
  caption?: { text?: string };
  video_versions?: IgVideoVersion[];
  carousel_media?: IgCarouselItem[];
  image_versions2?: { candidates?: IgImageCandidate[] };
  display_url?: string;
  video_duration?: number;
}

function unescapeIgJsonUrl(raw: string): string {
  try {
    return JSON.parse(`"${raw.replace(/"/g, '\\"')}"`) as string;
  } catch {
    return raw.replace(/\\\//g, "/").replace(/\\u0026/g, "&");
  }
}

async function resolveInstagramShare(
  url: string,
  httpCall: IgHttpFn,
): Promise<{ shortcode: string | null; mediaId: string | null; resolvedUrl: string }> {
  // Instagram serves an un-redirected SPA shell for browser UAs on /share/... URLs,
  // whereas CLI/crawler UAs (curl, facebookexternalhit) receive the 302 redirect to /reel/<sc>/ or /p/<sc>/.
  const shareAgents = [
    "curl/8.5.0",
    "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
  ];

  for (const ua of shareAgents) {
    try {
      const res = await httpCall(url, {
        method: "GET",
        headers: {
          "User-Agent": ua,
          Accept: "*/*",
        },
      });
      const finalUrl = res.url || url;
      const scFromUrl = extractShortcode(finalUrl);
      if (scFromUrl) {
        return {
          shortcode: scFromUrl,
          mediaId: shortcodeToMediaId(scFromUrl),
          resolvedUrl: finalUrl,
        };
      }

      const html = res.body || "";
      const canonicalMatch =
        html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i) ||
        html.match(/<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)["']/i);
      if (canonicalMatch?.[1]) {
        const scFromMeta = extractShortcode(canonicalMatch[1]);
        if (scFromMeta) {
          return {
            shortcode: scFromMeta,
            mediaId: shortcodeToMediaId(scFromMeta),
            resolvedUrl: canonicalMatch[1],
          };
        }
      }

      const scFromJson = html.match(/"shortcode"\s*:\s*"([a-zA-Z0-9_-]{5,})"/);
      if (scFromJson?.[1]) {
        return {
          shortcode: scFromJson[1],
          mediaId: shortcodeToMediaId(scFromJson[1]),
          resolvedUrl: `https://www.instagram.com/p/${scFromJson[1]}/`,
        };
      }

      const mediaIdMatch =
        html.match(/"media_id"\s*:\s*"(\d+)"/) || html.match(/"media_pk"\s*:\s*"(\d+)"/);
      if (mediaIdMatch?.[1]) {
        return { shortcode: null, mediaId: mediaIdMatch[1], resolvedUrl: finalUrl };
      }
    } catch {
      // try next UA
    }
  }
  return { shortcode: null, mediaId: null, resolvedUrl: url };
}

export async function extractInstagramWithHttp(
  url: string,
  httpCall: IgHttpFn,
): Promise<InstagramMedia | null> {
  let shortcode = extractShortcode(url);
  let resolvedMediaId: string | null = shortcode ? shortcodeToMediaId(shortcode) : null;
  let resolvedUrl = url;

  if (!shortcode && isInstagramShareUrl(url)) {
    const shareRes = await resolveInstagramShare(url, httpCall);
    shortcode = shareRes.shortcode;
    resolvedMediaId = shareRes.mediaId;
    resolvedUrl = shareRes.resolvedUrl;
  }

  if (!shortcode && !resolvedMediaId) return null;
  const targetMediaId = resolvedMediaId || (shortcode ? shortcodeToMediaId(shortcode) : "");
  const displayId = shortcode || targetMediaId;

  // 1. Primary: Polaris logged-out GraphQL
  try {
    const cookies = new Map<string, string>();

    const saveCookies = (setCookies?: string[]) => {
      if (!setCookies) return;
      for (const header of setCookies) {
        if (!header) continue;
        const firstPair = header.split(";")[0]?.trim();
        if (!firstPair) continue;
        const eqIdx = firstPair.indexOf("=");
        if (eqIdx <= 0) continue;
        const k = firstPair.slice(0, eqIdx).trim();
        const v = firstPair.slice(eqIdx + 1).trim();
        if (k && v) {
          cookies.set(k, v);
        }
      }
    };

    const getCookieHeader = () =>
      Array.from(cookies.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join("; ");

    const baseHeaders = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      Accept: "*/*",
      "Accept-Language": "en-US,en;q=0.9",
      Origin: "https://www.instagram.com",
      Referer: "https://www.instagram.com/",
      "Sec-Fetch-Dest": "empty",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Site": "same-site",
    };

    const apiHeaders = {
      "X-IG-App-ID": "936619743392459",
      "X-ASBD-ID": "198387",
      "X-IG-WWW-Claim": "0",
    };

    const homeRes = await httpCall("https://www.instagram.com/", {
      method: "GET",
      headers: { ...baseHeaders },
    });
    saveCookies(homeRes.setCookies);
    const lsdToken = extractLsdToken(homeRes.body);

    if (lsdToken && targetMediaId) {
      const rulingUrl = `https://i.instagram.com/api/v1/web/get_ruling_for_content/?content_type=MEDIA&target_id=${targetMediaId}`;
      const rulingRes = await httpCall(rulingUrl, {
        method: "GET",
        headers: {
          ...baseHeaders,
          ...apiHeaders,
          ...(getCookieHeader() ? { Cookie: getCookieHeader() } : {}),
        },
      });
      saveCookies(rulingRes.setCookies);

      const csrfToken = cookies.get("csrftoken") || "";
      const postHeaders: Record<string, string> = {
        ...baseHeaders,
        ...apiHeaders,
        "X-FB-Friendly-Name": "PolarisLoggedOutDesktopWWWPostRootContentQuery",
        "X-CSRFToken": csrfToken,
        "X-FB-LSD": lsdToken,
        "X-Requested-With": "XMLHttpRequest",
        Referer: shortcode ? `https://www.instagram.com/reel/${shortcode}/` : resolvedUrl,
        "Content-Type": "application/x-www-form-urlencoded",
      };
      if (getCookieHeader()) postHeaders["Cookie"] = getCookieHeader();

      const body = new URLSearchParams({
        lsd: lsdToken,
        fb_api_caller_class: "RelayModern",
        fb_api_req_friendly_name: "PolarisLoggedOutDesktopWWWPostRootContentQuery",
        server_timestamps: "true",
        variables: JSON.stringify({ media_id: targetMediaId }),
        doc_id: "27130156389949648",
      });

      const gqlRes = await httpCall("https://www.instagram.com/api/graphql", {
        method: "POST",
        headers: postHeaders,
        body: body.toString(),
      });
      saveCookies(gqlRes.setCookies);

      const gqlJson = JSON.parse(gqlRes.body) as {
        data?: { xig_polaris_media?: { if_not_gated_logged_out?: IgPolarisMedia } };
      };
      const media = gqlJson?.data?.xig_polaris_media?.if_not_gated_logged_out;

      if (media) {
        const uploader = media.user?.username ? `@${media.user.username}` : "@instagram";
        const captionRaw = media.caption?.text || "";
        const title =
          captionRaw.length > 80
            ? `${captionRaw.slice(0, 80).trim()}...`
            : captionRaw || `Instagram Reel (${displayId})`;

        const videoVersions: Array<{ url: string; width?: number; height?: number }> =
          Array.isArray(media.video_versions)
            ? media.video_versions.map((v) => ({
                url: v.url,
                width: v.width,
                height: v.height,
              }))
            : [];

        const photos: InstagramPhoto[] = [];
        const carousel = Array.isArray(media.carousel_media) ? media.carousel_media : [];
        if (carousel.length > 0) {
          carousel.forEach((item, idx) => {
            if (
              Array.isArray(item?.video_versions) &&
              item.video_versions[0]?.url &&
              videoVersions.length === 0
            ) {
              for (const v of item.video_versions) {
                videoVersions.push({ url: v.url, width: v.width, height: v.height });
              }
            } else {
              const cand = item?.image_versions2?.candidates?.[0];
              if (cand?.url) {
                photos.push({
                  id: `ig-photo-${idx + 1}`,
                  url: cand.url,
                  preview: item?.image_versions2?.candidates?.[1]?.url || cand.url,
                  width: cand.width,
                  height: cand.height,
                  position: idx + 1,
                });
              }
            }
          });
        } else if (videoVersions.length === 0) {
          const cand = media.image_versions2?.candidates?.[0];
          const singleUrl = cand?.url || media.display_url;
          if (singleUrl) {
            photos.push({
              id: "ig-photo-1",
              url: singleUrl,
              preview: media.image_versions2?.candidates?.[1]?.url || singleUrl,
              width: cand?.width,
              height: cand?.height,
              position: 1,
            });
          }
        }

        const imageVersions = media.image_versions2?.candidates || [];
        const thumbnail = imageVersions[0]?.url || media.display_url || photos[0]?.preview || "";

        if (videoVersions.length > 0 || photos.length > 0) {
          return {
            id: displayId,
            title,
            uploader,
            thumbnail,
            videoUrl: videoVersions[0]?.url,
            videoVersions,
            photos: photos.length > 0 ? photos : undefined,
            duration: Math.round(Number(media.video_duration) || 30),
          };
        }
      }
    }
  } catch (err) {
    console.warn("Instagram Polaris extraction error:", err);
  }

  // 1.5 Secondary GraphQL: xdt_shortcode_media query (used by mobile/residential clients)
  if (shortcode) {
    try {
      const homeRes = await httpCall("https://www.instagram.com/", {
        method: "GET",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
      });
      const csrfCookie = (homeRes.setCookies || [])
        .map((c) => c.split(";")[0]?.trim() || "")
        .find((c) => c.startsWith("csrftoken="));
      const csrfToken = csrfCookie ? csrfCookie.slice("csrftoken=".length) : "";
      const cookieStr = (homeRes.setCookies || [])
        .map((c) => c.split(";")[0]?.trim())
        .filter(Boolean)
        .join("; ");

      const gqlRes = await httpCall("https://www.instagram.com/graphql/query", {
        method: "POST",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          "X-CSRFToken": csrfToken,
          "X-IG-App-ID": "936619743392459",
          "Content-Type": "application/x-www-form-urlencoded",
          Referer: `https://www.instagram.com/reel/${shortcode}/`,
          ...(cookieStr ? { Cookie: cookieStr } : {}),
        },
        body: new URLSearchParams({
          variables: JSON.stringify({
            shortcode,
            fetch_tagged_user_count: null,
            hoisted_comment_id: null,
            hoisted_reply_id: null,
          }),
          doc_id: "9510064595728286",
        }).toString(),
      });

      interface XdtNode {
        __typename?: string;
        is_video?: boolean;
        video_url?: string;
        display_url?: string;
        video_duration?: number;
        dimensions?: { width?: number; height?: number };
        owner?: { username?: string };
        edge_media_to_caption?: { edges?: Array<{ node?: { text?: string } }> };
        edge_sidecar_to_children?: { edges?: Array<{ node?: XdtNode }> };
      }

      const parsed = JSON.parse(gqlRes.body) as { data?: { xdt_shortcode_media?: XdtNode } };
      const xdt = parsed?.data?.xdt_shortcode_media;
      if (xdt) {
        const uploader = xdt.owner?.username ? `@${xdt.owner.username}` : "@instagram";
        const capText = xdt.edge_media_to_caption?.edges?.[0]?.node?.text || "";
        const title =
          capText.length > 80
            ? `${capText.slice(0, 80).trim()}...`
            : capText || `Instagram Post (${displayId})`;
        const videoVersions: Array<{ url: string; width?: number; height?: number }> = [];
        const photos: InstagramPhoto[] = [];

        if (xdt.__typename === "XDTGraphSidecar" && xdt.edge_sidecar_to_children?.edges) {
          xdt.edge_sidecar_to_children.edges.forEach((edge, idx) => {
            const node = edge?.node;
            if (!node) return;
            if (node.is_video && node.video_url) {
              videoVersions.push({
                url: node.video_url,
                width: node.dimensions?.width,
                height: node.dimensions?.height,
              });
            } else if (node.display_url) {
              photos.push({
                id: `ig-photo-${idx + 1}`,
                url: node.display_url,
                preview: node.display_url,
                width: node.dimensions?.width,
                height: node.dimensions?.height,
                position: idx + 1,
              });
            }
          });
        } else if (xdt.is_video && xdt.video_url) {
          videoVersions.push({
            url: xdt.video_url,
            width: xdt.dimensions?.width,
            height: xdt.dimensions?.height,
          });
        } else if (xdt.display_url) {
          photos.push({
            id: "ig-photo-1",
            url: xdt.display_url,
            preview: xdt.display_url,
            width: xdt.dimensions?.width,
            height: xdt.dimensions?.height,
            position: 1,
          });
        }

        if (videoVersions.length > 0 || photos.length > 0) {
          return {
            id: displayId,
            title,
            uploader,
            thumbnail: xdt.display_url || photos[0]?.preview || "",
            videoUrl: videoVersions[0]?.url,
            videoVersions,
            photos: photos.length > 0 ? photos : undefined,
            duration: Math.round(Number(xdt.video_duration) || 30),
          };
        }
      }
    } catch {
      // continue to embed fallback
    }
  }

  // 2. Secondary fallback: Embed page scraping (works cleanly on mobile/residential IPs)
  if (shortcode) {
    try {
      const embedRes = await httpCall(`https://www.instagram.com/p/${shortcode}/embed/captioned/`, {
        method: "GET",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          Referer: "https://www.instagram.com/",
        },
      });

      if (embedRes.ok && embedRes.body) {
        const html = embedRes.body;
        const isErrorShell =
          html.includes("show_lox_redesigned_404_page") || html.includes("PolarisErrorRoot");

        if (!isErrorShell) {
          const videoMatches = Array.from(html.matchAll(/"video_url"\s*:\s*"((?:\\.|[^"\\])+)"/g))
            .map((m) => (m[1] ? unescapeIgJsonUrl(m[1]) : ""))
            .filter((u) => /^https?:\/\//i.test(u));

          const displayMatches = Array.from(
            html.matchAll(/"display_url"\s*:\s*"((?:\\.|[^"\\])+)"/g),
          )
            .map((m) => (m[1] ? unescapeIgJsonUrl(m[1]) : ""))
            .filter((u) => /^https?:\/\//i.test(u));

          const imgMatch =
            html.match(/class="EmbeddedMediaImage"[^>]*src="([^"]+)"/i) ||
            html.match(/src="([^"]+cdninstagram[^"]+)"/i);

          const userMatch =
            html.match(/class="Username"[^>]*>([^<]+)</i) ||
            html.match(/class="UsernameText"[^>]*>([^<]+)</i) ||
            html.match(/"username"\s*:\s*"([^"]+)"/);

          const capMatch = html.match(/class="Caption"[^>]*>([\s\S]*?)<\/div>/i);
          const caption = capMatch?.[1] ? capMatch[1].replace(/<[^>]+>/g, "").trim() : "";

          const thumbUrl =
            displayMatches[0] || (imgMatch?.[1] ? imgMatch[1].replace(/&amp;/g, "&") : "");

          const uniqueVideos = Array.from(new Set(videoMatches));
          const uniquePhotos = Array.from(new Set(displayMatches));

          if (uniqueVideos.length > 0) {
            return {
              id: displayId,
              title: caption
                ? caption.length > 80
                  ? `${caption.slice(0, 80).trim()}...`
                  : caption
                : `Instagram Reel (${displayId})`,
              uploader: userMatch?.[1] ? `@${userMatch[1].trim()}` : "@instagram",
              thumbnail: thumbUrl,
              videoUrl: uniqueVideos[0],
              videoVersions: uniqueVideos.map((u) => ({ url: u })),
            };
          }

          if (thumbUrl) {
            const photoList: InstagramPhoto[] = (
              uniquePhotos.length > 0 ? uniquePhotos : [thumbUrl]
            ).map((u, idx) => ({
              id: `ig-embed-${idx + 1}`,
              url: u,
              preview: u,
              position: idx + 1,
            }));
            return {
              id: displayId,
              title: caption
                ? caption.length > 80
                  ? `${caption.slice(0, 80).trim()}...`
                  : caption
                : `Instagram Post (${displayId})`,
              uploader: userMatch?.[1] ? `@${userMatch[1].trim()}` : "@instagram",
              thumbnail: thumbUrl,
              videoVersions: [],
              photos: photoList,
            };
          }
        }
      }
    } catch (err) {
      console.warn("Instagram embed fallback error:", err);
    }
  }

  return null;
}

const fetchIgHttp: IgHttpFn = async (targetUrl, opts = {}) => {
  const res = await fetch(targetUrl, {
    method: opts.method ?? "GET",
    headers: opts.headers,
    body: opts.body,
    signal: AbortSignal.timeout(10_000),
  });
  const setCookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie")].filter((x): x is string => Boolean(x));
  return {
    ok: res.ok,
    status: res.status,
    url: res.url,
    setCookies,
    body: await res.text(),
  };
};

export async function extractInstagram(url: string): Promise<InstagramMedia | null> {
  return extractInstagramWithHttp(url, fetchIgHttp);
}

export function instagramMediaToMediaInfo(
  url: string,
  instaData: InstagramMedia,
): MediaInfo | null {
  const formats: MediaFormat[] = [];
  if (instaData.videoVersions && instaData.videoVersions.length > 0) {
    for (let i = 0; i < instaData.videoVersions.length; i++) {
      const v = instaData.videoVersions[i];
      if (!v) continue;
      const label = v.height
        ? `${v.height}p`
        : i === 0
          ? "1080p"
          : `${Math.max(480, 1080 - i * 360)}p`;
      formats.push({
        id: `insta-${v.height || i}`,
        kind: "video",
        label,
        height: v.height,
        ext: "mp4",
        directUrl: v.url,
      });
    }
  } else if (instaData.videoUrl) {
    formats.push({
      id: "insta-hd",
      kind: "video",
      label: "1080p",
      height: 1080,
      ext: "mp4",
      directUrl: instaData.videoUrl,
    });
  }

  if (formats.length > 0 && (instaData.videoUrl || formats[0]?.directUrl)) {
    formats.push({
      id: "insta-audio",
      kind: "audio",
      label: "Original Audio",
      codec: "aac",
      ext: "m4a",
      directUrl: instaData.videoUrl || formats[0]?.directUrl,
    });
  }

  const photos: MediaPhoto[] | undefined = instaData.photos?.map((p) => ({
    id: p.id,
    url: p.url,
    preview: p.preview,
    width: p.width,
    height: p.height,
    ext: "jpg",
    position: p.position,
  }));

  if (formats.length === 0 && (!photos || photos.length === 0)) {
    return null;
  }

  return {
    url,
    platform: "instagram",
    siteName: "Instagram",
    title: instaData.title,
    author: instaData.uploader,
    thumbnail: instaData.thumbnail,
    durationSec: instaData.duration || 0,
    formats,
    photos,
    demo: false,
  };
}
