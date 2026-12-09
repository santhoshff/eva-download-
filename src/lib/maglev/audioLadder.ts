import { sizeLabel } from "./format";

export type AudioFormatPref = "best" | "original" | "opus" | "m4a" | "mp3";
export const AUDIO_FORMATS: readonly AudioFormatPref[] = ["best", "original", "opus", "m4a", "mp3"];

export type AudioQualityPref = "best" | "160" | "128" | "96" | "64" | "smallest";
export const AUDIO_QUALITIES: readonly AudioQualityPref[] = [
  "best",
  "160",
  "128",
  "96",
  "64",
  "smallest",
];

export type Mp3BitratePref = "variable" | "320" | "256" | "192" | "128" | "96";
export const MP3_BITRATES: readonly Mp3BitratePref[] = [
  "variable",
  "320",
  "256",
  "192",
  "128",
  "96",
];

export type AudioCodec = "opus" | "aac" | "mp3" | "flac" | "wav";

export interface AudioSource {
  id: string;
  codec: AudioCodec;
  kbps: number | null;
  ext: string;
  estBytes: number | null;
  sizeExact: boolean;
  directUrl?: string | undefined;
  language?: string | null | undefined;
  isOriginal?: boolean | undefined;
  stream?: "hls" | "dash" | undefined;
}

export interface AudioRung {
  kbps: number | null;
  lossless: boolean;
  sources: AudioSource[];
  best: boolean;
  smallest: boolean;
}

export const OPUS_NOTE = "Some car stereos and older players can't play Opus.";

const CODEC_ORDER: readonly AudioCodec[] = ["flac", "wav", "opus", "aac", "mp3"];
const isLossless = (s: AudioSource): boolean => s.codec === "flac" || s.codec === "wav";

function canSave(s: AudioSource, format: AudioFormatPref): boolean {
  if (format === "opus") return s.codec === "opus";
  if (format === "m4a") return s.codec === "aac";
  return true;
}

function inRung(a: AudioSource, b: AudioSource): number {
  const stream = Number(Boolean(a.stream)) - Number(Boolean(b.stream));
  if (stream) return stream;
  const codec = CODEC_ORDER.indexOf(a.codec) - CODEC_ORDER.indexOf(b.codec);
  if (codec) return codec;
  const rate = (b.kbps ?? -1) - (a.kbps ?? -1);
  if (rate) return rate;
  return Number(b.sizeExact) - Number(a.sizeExact);
}

/**
 * Ported from Kaos599/Maglev utils/audioLadder.ts.
 * Groups audio streams into bitrate rungs (within 8 kbps or 10% share a rung).
 */
export function audioLadder(sources: readonly AudioSource[], format: AudioFormatPref): AudioRung[] {
  const kept = sources.filter((s) => canSave(s, format));
  const rungs: AudioRung[] = [];
  const lossless = kept.filter(isLossless);
  if (lossless.length > 0) {
    const rates = lossless.map((s) => s.kbps).filter((k): k is number => k !== null);
    rungs.push({
      kbps: rates.length > 0 ? Math.max(...rates) : null,
      lossless: true,
      sources: [...lossless].sort(inRung),
      best: false,
      smallest: false,
    });
  }
  const lossy = kept.filter((s) => !isLossless(s));
  const known = lossy
    .filter((s) => s.kbps !== null)
    .sort((a, b) => (b.kbps as number) - (a.kbps as number));
  let current: AudioRung | null = null;
  for (const s of known) {
    const k = s.kbps as number;
    if (
      current &&
      (current.kbps as number) - k <= Math.max(8, Math.round((current.kbps as number) * 0.1))
    ) {
      current.sources.push(s);
    } else {
      current = { kbps: k, lossless: false, sources: [s], best: false, smallest: false };
      rungs.push(current);
    }
  }
  const unknown = lossy.filter((s) => s.kbps === null);
  if (unknown.length > 0)
    rungs.push({ kbps: null, lossless: false, sources: unknown, best: false, smallest: false });
  for (const r of rungs) r.sources.sort(inRung);
  if (rungs.length >= 2) {
    const first = rungs[0];
    const last = rungs[rungs.length - 1];
    if (first) first.best = true;
    if (last) last.smallest = true;
  }
  return rungs;
}

export function formatsOffered(sources: readonly AudioSource[]): AudioFormatPref[] {
  if (sources.length === 0) return [];
  const out: AudioFormatPref[] = ["best", "original"];
  if (sources.some((s) => s.codec === "opus")) out.push("opus");
  if (sources.some((s) => s.codec === "aac")) out.push("m4a");
  out.push("mp3");
  return out;
}

export function mp3Kbps(p: Mp3BitratePref): number {
  return p === "variable" ? 0 : Number(p);
}

export function rungEstimate(
  rung: AudioRung,
  format: AudioFormatPref,
  mp3: Mp3BitratePref,
  durationSec: number | null,
): { bytes: number | null; exact: boolean } {
  const s = rung.sources[0];
  if (format === "mp3") {
    const fixed = mp3Kbps(mp3);
    const kbps = fixed > 0 ? fixed : Math.min(190, s?.kbps ?? rung.kbps ?? 190);
    return {
      bytes: durationSec && durationSec > 0 ? Math.round((kbps * 1000 * durationSec) / 8) : null,
      exact: false,
    };
  }
  if (!s) return { bytes: null, exact: false };
  return { bytes: s.estBytes, exact: s.estBytes !== null && s.sizeExact };
}

export function rungLabel(
  rung: AudioRung,
  format: AudioFormatPref,
  mp3: Mp3BitratePref,
  durationSec: number | null,
): string {
  const first = rung.sources[0];
  const head = rung.lossless
    ? `Lossless (${first?.codec === "wav" ? "WAV" : "FLAC"})`
    : rung.kbps !== null
      ? `${rung.kbps} kbps`
      : "Audio";
  const est = rungEstimate(rung, format, mp3, durationSec);
  const parts = [head];
  if (rung.best) parts.push("Best");
  if (rung.smallest) parts.push("Smallest");
  parts.push(est.bytes ? sizeLabel(est.bytes, est.exact) : "—");
  return parts.join(" · ");
}

export function mp3AboveSourceNote(rung: AudioRung, mp3: Mp3BitratePref): string | null {
  const fixed = mp3Kbps(mp3);
  if (fixed > 0 && !rung.lossless && rung.kbps !== null && fixed > rung.kbps) {
    return `Higher than the source (${rung.kbps} kbps): bigger, not better`;
  }
  return null;
}

export function inferAudioCodec(
  ext?: string | null,
  codecHint?: string | null,
  label?: string | null,
): AudioCodec {
  const c = `${codecHint ?? ""} ${label ?? ""} ${ext ?? ""}`.toLowerCase();
  if (c.includes("flac")) return "flac";
  if (c.includes("wav")) return "wav";
  if (c.includes("opus") || c.includes("webm")) return "opus";
  if (c.includes("mp3") || c.includes("mpeg")) return "mp3";
  return "aac";
}

export function inferKbps(
  label?: string | null,
  sizeBytes?: number | null,
  durationSec?: number | null,
): number | null {
  if (label) {
    const m = /(\d{2,4})\s*kbps/i.exec(label);
    if (m?.[1]) return Number(m[1]);
  }
  if (sizeBytes && durationSec && durationSec > 0) {
    return Math.round((sizeBytes * 8) / (durationSec * 1000));
  }
  return null;
}
