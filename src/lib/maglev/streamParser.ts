import type { MediaErrorCode, MediaFormat } from "../media";

export interface HlsVariant {
  index: number;
  uri: string;
  bandwidth: number;
  width?: number | undefined;
  height?: number | undefined;
  codecs?: string | undefined;
  audioGroup?: string | undefined;
}

export interface HlsSegment {
  uri: string;
  duration: number;
  keyMethod?: "NONE" | "AES-128" | undefined;
  keyUri?: string | undefined;
  iv?: Uint8Array | undefined;
}

export interface StreamProbeResult {
  ok: true;
  kind: "hls" | "dash";
  variants: MediaFormat[];
  durationSec: number;
}

export interface StreamProbeError {
  ok: false;
  code: MediaErrorCode;
  message: string;
}

function resolveUrl(base: string, rel: string): string {
  try {
    return new URL(rel, base).toString();
  } catch {
    return rel;
  }
}

function parseAttrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < s.length) {
    while (i < s.length && (s[i] === "," || s[i] === " ")) i++;
    const eq = s.indexOf("=", i);
    if (eq < 0) break;
    const key = s.slice(i, eq).trim().toUpperCase();
    i = eq + 1;
    let val = "";
    if (s[i] === '"') {
      i++;
      const end = s.indexOf('"', i);
      if (end < 0) {
        val = s.slice(i);
        i = s.length;
      } else {
        val = s.slice(i, end);
        i = end + 1;
      }
    } else {
      const comma = s.indexOf(",", i);
      if (comma < 0) {
        val = s.slice(i).trim();
        i = s.length;
      } else {
        val = s.slice(i, comma).trim();
        i = comma + 1;
      }
    }
    if (key) out[key] = val;
  }
  return out;
}

function parseIv(hex: string): Uint8Array | undefined {
  const clean = hex.trim().replace(/^0x/i, "");
  if (!clean || clean.length > 32 || !/^[0-9a-f]+$/i.test(clean)) return undefined;
  const padded = clean.padStart(32, "0");
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    bytes[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function ivFromSequence(seq: number): Uint8Array {
  const bytes = new Uint8Array(16);
  let n = BigInt(seq);
  for (let i = 15; i >= 0; i--) {
    bytes[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return bytes;
}

export async function probeHlsOrDash(
  url: string,
  headers: Record<string, string> = {},
): Promise<StreamProbeResult | StreamProbeError> {
  let body = "";
  let finalUrl = url;
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
        Accept: "*/*",
        ...headers,
      },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) {
      return { ok: false, code: "SITE_FAILED", message: `Stream returned HTTP ${res.status}` };
    }
    finalUrl = res.url || url;
    body = await res.text();
  } catch (e) {
    return {
      ok: false,
      code: "READ_TIMEOUT",
      message: e instanceof Error ? e.message : "Failed to load stream",
    };
  }

  if (body.includes("<MPD") || finalUrl.toLowerCase().includes(".mpd")) {
    return parseDashManifest(body, finalUrl);
  }
  return parseHlsManifest(body, finalUrl);
}

function parseHlsManifest(text: string, baseUrl: string): StreamProbeResult | StreamProbeError {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  if (!lines[0]?.startsWith("#EXTM3U")) {
    return { ok: false, code: "STREAM_UNSUPPORTED", message: "Not a valid M3U8 playlist." };
  }

  if (text.includes("#EXT-X-STREAM-INF")) {
    const variants: MediaFormat[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
      const attrs = parseAttrs(line.slice("#EXT-X-STREAM-INF:".length));
      let nextUri = "";
      for (let j = i + 1; j < lines.length; j++) {
        const candidate = lines[j] ?? "";
        if (!candidate || candidate.startsWith("#")) continue;
        nextUri = resolveUrl(baseUrl, candidate);
        break;
      }
      if (!nextUri) continue;
      const res = attrs["RESOLUTION"];
      let height: number | undefined;
      if (res) {
        const [wStr, hStr] = res.split("x");
        const w = Number(wStr);
        const h = Number(hStr);
        if (w > 0 && h > 0) height = Math.min(w, h);
      }
      const bw = Number(attrs["AVERAGE-BANDWIDTH"] || attrs["BANDWIDTH"] || 0);
      const label = height
        ? `${height}p (HLS)`
        : bw
          ? `${Math.round(bw / 1000)} kbps`
          : `Stream ${variants.length + 1}`;
      variants.push({
        id: `hls-v-${variants.length}`,
        kind: "video",
        label,
        height,
        kbps: bw ? Math.round(bw / 1000) : undefined,
        codec: attrs["CODECS"],
        ext: "ts",
        directUrl: nextUri,
        streamKind: "hls",
      });
    }
    variants.sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.kbps ?? 0) - (a.kbps ?? 0));
    if (variants.length === 0) {
      return { ok: false, code: "STREAM_UNSUPPORTED", message: "No playable HLS variants found." };
    }
    return { ok: true, kind: "hls", variants, durationSec: 0 };
  }

  if (!lines.some((l) => l === "#EXT-X-ENDLIST")) {
    return {
      ok: false,
      code: "STREAM_LIVE",
      message: "Live HLS streams cannot be saved until they end.",
    };
  }
  for (const l of lines) {
    if (l.startsWith("#EXT-X-KEY:")) {
      const attrs = parseAttrs(l.slice("#EXT-X-KEY:".length));
      const method = (attrs["METHOD"] || "NONE").toUpperCase();
      if (method !== "NONE" && method !== "AES-128") {
        return {
          ok: false,
          code: "STREAM_PROTECTED",
          message: `Unsupported HLS encryption: ${method}`,
        };
      }
    }
  }

  let totalSec = 0;
  for (const l of lines) {
    if (l.startsWith("#EXTINF:")) {
      const dur = parseFloat(l.slice("#EXTINF:".length).split(",")[0] ?? "0");
      if (Number.isFinite(dur)) totalSec += dur;
    }
  }
  return {
    ok: true,
    kind: "hls",
    durationSec: Math.round(totalSec),
    variants: [
      {
        id: "hls-media",
        kind: "video",
        label: "HLS Stream",
        ext: "ts",
        directUrl: baseUrl,
        streamKind: "hls",
      },
    ],
  };
}

function parseIsoDuration(s: string): number {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/i.exec(s.trim());
  if (!m) return 0;
  const d = Number(m[1] || 0);
  const h = Number(m[2] || 0);
  const min = Number(m[3] || 0);
  const sec = Number(m[4] || 0);
  return Math.round(d * 86400 + h * 3600 + min * 60 + sec);
}

function parseDashManifest(xml: string, baseUrl: string): StreamProbeResult | StreamProbeError {
  if (/type\s*=\s*["']dynamic["']/i.test(xml)) {
    return {
      ok: false,
      code: "STREAM_LIVE",
      message: "Live DASH streams cannot be saved until they end.",
    };
  }
  if (/<ContentProtection\b/i.test(xml)) {
    return { ok: false, code: "STREAM_PROTECTED", message: "This DASH stream is DRM-protected." };
  }
  const durMatch = /mediaPresentationDuration\s*=\s*["']([^"']+)["']/i.exec(xml);
  const durationSec = durMatch?.[1] ? parseIsoDuration(durMatch[1]) : 0;
  const variants: MediaFormat[] = [];

  for (const rep of xml.matchAll(/<Representation\b([^>]*)>([\s\S]*?)<\/Representation>/gi)) {
    const attrs = rep[1] ?? "";
    const inner = rep[2] ?? "";
    const bw = Number(/bandwidth\s*=\s*["'](\d+)["']/i.exec(attrs)?.[1] || 0);
    const height = Number(/height\s*=\s*["'](\d+)["']/i.exec(attrs)?.[1] || 0);
    const width = Number(/width\s*=\s*["'](\d+)["']/i.exec(attrs)?.[1] || 0);
    const mime = /mimeType\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1] || "";
    const baseTag = /<BaseURL[^>]*>([^<]+)<\/BaseURL>/i.exec(inner)?.[1];
    if (!baseTag) continue;
    const directUrl = resolveUrl(baseUrl, baseTag.trim());
    const isAudio = mime.startsWith("audio/");
    const shortEdge = width && height ? Math.min(width, height) : height;
    variants.push({
      id: `dash-${variants.length}`,
      kind: isAudio ? "audio" : "video",
      label: isAudio
        ? `${Math.round(bw / 1000)} kbps`
        : shortEdge
          ? `${shortEdge}p (DASH)`
          : `DASH ${variants.length + 1}`,
      height: shortEdge || undefined,
      kbps: bw ? Math.round(bw / 1000) : undefined,
      sizeBytes: bw && durationSec ? Math.round((bw * durationSec) / 8) : undefined,
      ext: isAudio ? "m4a" : "mp4",
      directUrl,
    });
  }

  if (variants.length === 0) {
    return {
      ok: false,
      code: "STREAM_UNSUPPORTED",
      message: "Segmented DASH manifests require an external ffmpeg/yt-dlp extractor.",
    };
  }
  return { ok: true, kind: "dash", variants, durationSec };
}

/**
 * Fetch and stitch a VOD HLS media playlist (including AES-128 decryption via WebCrypto).
 */
export async function streamHlsToReadable(
  playlistUrl: string,
  headers: Record<string, string> = {},
): Promise<{ stream: ReadableStream<Uint8Array>; contentType: string; ext: string }> {
  const res = await fetch(playlistUrl, { headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HLS playlist returned HTTP ${res.status}`);
  const text = await res.text();
  const baseUrl = res.url || playlistUrl;
  const lines = text.split(/\r?\n/).map((l) => l.trim());

  // If caller handed a master playlist, automatically pick highest-bandwidth variant
  if (text.includes("#EXT-X-STREAM-INF")) {
    const parsed = parseHlsManifest(text, baseUrl);
    if (!parsed.ok) throw new Error(parsed.message);
    const best = parsed.variants[0]?.directUrl;
    if (!best) throw new Error("No HLS variant found");
    return streamHlsToReadable(best, headers);
  }

  if (!lines.some((l) => l === "#EXT-X-ENDLIST")) {
    throw new Error("Live HLS streams cannot be saved.");
  }

  let seq = 0;
  let keyMethod: "NONE" | "AES-128" = "NONE";
  let keyUri: string | undefined;
  let keyIv: Uint8Array | undefined;
  let initMapUrl: string | undefined;
  const segments: HlsSegment[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      seq = Number(line.slice("#EXT-X-MEDIA-SEQUENCE:".length)) || 0;
    } else if (line.startsWith("#EXT-X-MAP:")) {
      const attrs = parseAttrs(line.slice("#EXT-X-MAP:".length));
      if (attrs["URI"]) initMapUrl = resolveUrl(baseUrl, attrs["URI"]);
    } else if (line.startsWith("#EXT-X-KEY:")) {
      const attrs = parseAttrs(line.slice("#EXT-X-KEY:".length));
      const m = (attrs["METHOD"] || "NONE").toUpperCase();
      if (m === "NONE") {
        keyMethod = "NONE";
        keyUri = undefined;
        keyIv = undefined;
      } else if (m === "AES-128") {
        keyMethod = "AES-128";
        keyUri = attrs["URI"] ? resolveUrl(baseUrl, attrs["URI"]) : undefined;
        keyIv = attrs["IV"] ? parseIv(attrs["IV"]) : undefined;
      } else {
        throw new Error(`Protected HLS stream (${m}) cannot be decrypted.`);
      }
    } else if (line.startsWith("#EXTINF:")) {
      const dur = parseFloat(line.slice("#EXTINF:".length).split(",")[0] ?? "0") || 0;
      let segUri = "";
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j] ?? "";
        if (!next || next.startsWith("#")) continue;
        segUri = resolveUrl(baseUrl, next);
        i = j;
        break;
      }
      if (segUri) {
        segments.push({
          uri: segUri,
          duration: dur,
          keyMethod,
          keyUri,
          iv: keyIv ?? ivFromSequence(seq),
        });
        seq++;
      }
    }
  }

  if (segments.length === 0) throw new Error("HLS playlist has no media segments.");

  const keyCache = new Map<string, CryptoKey>();
  async function getKey(uri: string): Promise<CryptoKey> {
    const cached = keyCache.get(uri);
    if (cached) return cached;
    const kr = await fetch(uri, { headers, signal: AbortSignal.timeout(10_000) });
    if (!kr.ok) throw new Error(`Failed to fetch AES-128 key (${kr.status})`);
    const rawKey = await kr.arrayBuffer();
    const imported = await crypto.subtle.importKey("raw", rawKey, { name: "AES-CBC" }, false, [
      "decrypt",
    ]);
    keyCache.set(uri, imported);
    return imported;
  }

  const isFmp4 = Boolean(initMapUrl);
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        if (initMapUrl) {
          const mr = await fetch(initMapUrl, { headers, signal: AbortSignal.timeout(15_000) });
          if (mr.ok) controller.enqueue(new Uint8Array(await mr.arrayBuffer()));
        }
        // Fetch in small batches of 4 for speed while preserving exact segment order
        const BATCH = 4;
        for (let i = 0; i < segments.length; i += BATCH) {
          const slice = segments.slice(i, i + BATCH);
          const bufs = await Promise.all(
            slice.map(async (seg) => {
              const sr = await fetch(seg.uri, { headers, signal: AbortSignal.timeout(20_000) });
              if (!sr.ok) throw new Error(`Segment failed (${sr.status})`);
              const raw = await sr.arrayBuffer();
              if (seg.keyMethod === "AES-128" && seg.keyUri) {
                const key = await getKey(seg.keyUri);
                const iv = new Uint8Array(seg.iv ?? ivFromSequence(0));
                const plain = await crypto.subtle.decrypt({ name: "AES-CBC", iv }, key, raw);
                return new Uint8Array(plain);
              }
              return new Uint8Array(raw);
            }),
          );
          for (const b of bufs) controller.enqueue(b);
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });

  return {
    stream,
    contentType: isFmp4 ? "video/mp4" : "video/mp2t",
    ext: isFmp4 ? "mp4" : "ts",
  };
}
