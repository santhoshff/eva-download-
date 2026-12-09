import { isPlaylistUrl, isVideoLink, isOwnNetworkHost, linkKey } from "./videoHosts";

export type FoundKind =
  "video" | "stream" | "file" | "link" | "playlist" | "own_network" | "unsupported";

export interface FoundLink {
  url: string;
  key: string;
  kind: FoundKind;
  name: string | null;
  times: number;
  ticked: boolean;
}

export const MAX_BATCH_LINKS = 100;

const FINDER = /(?:https?|ftp):\/\/[^\s"'<>]+/gi;

function trimLink(raw: string): string {
  let opens = 0;
  let closes = 0;
  for (const ch of raw) {
    if (ch === "(") opens++;
    else if (ch === ")") closes++;
  }
  let end = raw.length;
  while (end > 0) {
    const last = raw[end - 1] ?? "";
    if (".,;:!?'\" ]}".includes(last)) {
      end--;
    } else if (last === ")" && closes > opens) {
      closes--;
      end--;
    } else {
      break;
    }
  }
  return raw.slice(0, end);
}

function lastSegment(url: string): string {
  try {
    const path = new URL(url).pathname;
    const seg = path.slice(path.lastIndexOf("/") + 1);
    return decodeURIComponent(seg);
  } catch {
    return "";
  }
}

function describe(raw: string): Omit<FoundLink, "times"> | null {
  const url = trimLink(raw);
  if (/^ftp:/i.test(url)) {
    return { url, key: url.toLowerCase(), kind: "unsupported", name: null, ticked: false };
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const key = linkKey(url) || url.toLowerCase();
  const path = parsed.pathname;
  const file = lastSegment(url);

  if (isOwnNetworkHost(parsed.hostname)) {
    return { url, key, kind: "own_network", name: null, ticked: false };
  }
  if (isPlaylistUrl(url)) {
    return { url, key, kind: "playlist", name: null, ticked: false };
  }
  if (/\.(?:m3u8|mpd)$/i.test(path)) {
    return { url, key, kind: "stream", name: file || null, ticked: true };
  }
  if (isVideoLink(url)) {
    return { url, key, kind: "video", name: null, ticked: true };
  }
  if (
    /\.(?:mp4|webm|mkv|mov|avi|mp3|m4a|opus|flac|wav|ogg|jpg|jpeg|png|webp|zip|pdf)$/i.test(file)
  ) {
    return { url, key, kind: "file", name: file, ticked: true };
  }
  return { url, key, kind: "link", name: null, ticked: true };
}

/**
 * Extract and deduplicate every URL in a block of text (ported from Maglev's utils/linkBatch.ts).
 */
export function extractLinks(text: string): FoundLink[] {
  const out: FoundLink[] = [];
  const at = new Map<string, number>();
  for (const line of (text ?? "").split(/\r\n|\r|\n/)) {
    for (const m of line.matchAll(FINDER)) {
      const d = describe(m[0]);
      if (!d) continue;
      const seen = at.get(d.key);
      if (seen !== undefined) {
        const existing = out[seen];
        if (existing) existing.times++;
        continue;
      }
      if (out.length >= MAX_BATCH_LINKS) break;
      at.set(d.key, out.length);
      out.push({ ...d, times: 1 });
    }
  }
  return out;
}
