import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { searchSubtitles, downloadAndPrepare } from "./maglev/subtitles/search.ts";
import {
  FREE_SUBTITLE_PROVIDERS,
  selectSubtitleProviders,
} from "./maglev/subtitles/providers/index.ts";
import { base64ToBytes, bytesToBase64 } from "./maglev/subtitles/payload.ts";
import { languageName } from "./maglev/subtitles/languages.ts";
import type { SubtitleCandidate } from "./maglev/subtitles/types.ts";

/**
 * Minimal zero-dependency ZIP archive reader using Web standard DecompressionStream("deflate-raw").
 * Supports method 0 (stored) and method 8 (deflate).
 */
async function inflateRaw(compressed: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  await writer.write(copy);
  await writer.close();
  const ab = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(ab);
}

async function unzipSubtitleArchive(base64: string): Promise<{ name: string; base64: string }[]> {
  const data = base64ToBytes(base64);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  // Locate End of Central Directory (0x06054b50)
  let eocdOffset = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("Not a valid ZIP archive");

  const cdCount = view.getUint16(eocdOffset + 10, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder();
  const entries: { name: string; base64: string }[] = [];

  for (let i = 0; i < cdCount && cdOffset + 46 <= data.length; i++) {
    if (view.getUint32(cdOffset, true) !== 0x02014b50) break;
    const method = view.getUint16(cdOffset + 10, true);
    const compSize = view.getUint32(cdOffset + 20, true);
    const nameLen = view.getUint16(cdOffset + 28, true);
    const extraLen = view.getUint16(cdOffset + 30, true);
    const commentLen = view.getUint16(cdOffset + 32, true);
    const localHeaderOffset = view.getUint32(cdOffset + 42, true);
    const name = decoder.decode(data.subarray(cdOffset + 46, cdOffset + 46 + nameLen));
    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/") || localHeaderOffset + 30 > data.length) continue;
    if (view.getUint32(localHeaderOffset, true) !== 0x04034b50) continue;

    const lhNameLen = view.getUint16(localHeaderOffset + 26, true);
    const lhExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const slice = data.subarray(dataStart, dataStart + compSize);

    if (method === 0) {
      entries.push({ name, base64: bytesToBase64(slice) });
    } else if (method === 8) {
      const inflated = await inflateRaw(slice);
      entries.push({ name, base64: bytesToBase64(inflated) });
    }
  }
  return entries;
}

export interface SubtitleSearchItem {
  providerId: string;
  providerName: string;
  id: string;
  language: string;
  languageLabel: string;
  releaseName: string;
  hearingImpaired: boolean;
  format?: string | undefined;
  matchedBy: "hash" | "release" | "title";
  group: "fits" | "probably" | "maybe";
  downloads?: number | undefined;
}

export const searchMediaSubtitles = createServerFn({ method: "POST" })
  .validator(
    (input: {
      fileName: string;
      searchName?: string | undefined;
      languages?: string[] | undefined;
      includeAll?: boolean | undefined;
    }) =>
      z
        .object({
          fileName: z.string().min(1).max(300),
          searchName: z.string().max(200).optional(),
          languages: z.array(z.string().min(2).max(12)).max(6).optional(),
          includeAll: z.boolean().optional(),
        })
        .parse(input),
  )
  .handler(async ({ data }) => {
    const languages = data.languages && data.languages.length > 0 ? data.languages : ["en"];
    const providers = selectSubtitleProviders(data.includeAll ?? false);
    const nameMap = new Map(FREE_SUBTITLE_PROVIDERS.map((p) => [p.id, p.name]));

    const result = await searchSubtitles(
      {
        fileName: data.fileName,
        videoBytes: 0,
        ...(data.searchName ? { searchName: data.searchName } : {}),
      },
      {
        providers,
        languages,
        hearingImpaired: "avoid",
        waitSeconds: 6,
      },
    );

    const items: SubtitleSearchItem[] = result.ranked.slice(0, 40).map((r) => ({
      providerId: r.candidate.providerId,
      providerName: nameMap.get(r.candidate.providerId) ?? r.candidate.providerId,
      id: r.candidate.id,
      language: r.candidate.language,
      languageLabel: languageName(r.candidate.language),
      releaseName: r.candidate.releaseName,
      hearingImpaired: Boolean(r.candidate.hearingImpaired),
      format: r.candidate.format,
      matchedBy: r.candidate.matchedBy,
      group: r.group,
      downloads: r.candidate.downloads,
    }));

    return {
      items,
      sourcesChecked: result.sources.length,
      sourcesWithHits: result.sources.filter((s) => s.state === "done").length,
    };
  });

export const downloadMediaSubtitle = createServerFn({ method: "POST" })
  .validator(
    (input: {
      providerId: string;
      id: string;
      language: string;
      releaseName: string;
      fileName: string;
      hearingImpaired?: boolean | undefined;
    }) =>
      z
        .object({
          providerId: z.string().min(1),
          id: z.string().min(1),
          language: z.string().min(2),
          releaseName: z.string().min(1),
          fileName: z.string().min(1),
          hearingImpaired: z.boolean().optional(),
        })
        .parse(input),
  )
  .handler(async ({ data }) => {
    const provider = FREE_SUBTITLE_PROVIDERS.find((p) => p.id === data.providerId);
    if (!provider) throw new Error("Subtitle provider not found.");

    const candidate: SubtitleCandidate = {
      providerId: data.providerId,
      id: data.id,
      language: data.language,
      releaseName: data.releaseName,
      hearingImpaired: Boolean(data.hearingImpaired),
      matchedBy: "title",
    };

    return await downloadAndPrepare(candidate, {
      provider,
      query: { fileName: data.fileName },
      unzip: unzipSubtitleArchive,
      waitSeconds: 12,
    });
  });
