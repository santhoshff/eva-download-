import type { SubtitleProvider } from "../types.ts";
import { BATCH_1 } from "./batch1.ts";
import { BATCH_2 } from "./batch2.ts";
import { BATCH_3 } from "./batch3.ts";
import { BATCH_4 } from "./batch4.ts";
import { BATCH_5 } from "./batch5.ts";

export const FREE_SUBTITLE_PROVIDERS: SubtitleProvider[] = [
  ...BATCH_1,
  ...BATCH_2,
  ...BATCH_3,
  ...BATCH_4,
  ...BATCH_5,
];

export function selectSubtitleProviders(includeAll = false): SubtitleProvider[] {
  if (includeAll) return FREE_SUBTITLE_PROVIDERS;
  // Default: fast broad-coverage providers + popular movie/show/anime sources
  const fastIds = new Set([
    "gestdown",
    "subtis",
    "yifysubtitles",
    "subf2m",
    "subtitlecat",
    "moviesubtitles",
    "tvsubtitles",
    "kitsunekko",
    "napisy24",
    "supersubtitles",
  ]);
  return FREE_SUBTITLE_PROVIDERS.filter((p) => p.enabledByDefault || fastIds.has(p.id));
}
