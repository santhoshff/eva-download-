import { useMemo, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { getMediaInfo } from "@/lib/extractor.functions";
import { addToLibrary, findSavedByUrl } from "@/lib/library";
import { extractLinks, type FoundLink } from "@/lib/maglev/linkBatch";
import { PLATFORM_LABEL, detectPlatform } from "@/lib/media";
import { saveBlob } from "@/lib/saveFile";
import {
  downloadMuxedNatively,
  downloadUrlNatively,
  extractInstagramOnDevice,
  extractYouTubeOnDevice,
  hasNativeDirectDownloader,
  hasNativeHttp,
  hasNativeMuxer,
} from "@/lib/androidNative";

interface Props {
  initialText: string;
  onClose: () => void;
  onOpenSingle: (url: string) => void;
}

type ItemStatus = "idle" | "reading" | "downloading" | "saved" | "error";

function safeFileName(title: string, ext: string) {
  const base =
    title
      .replace(/[\\/:*?"<>|]+/g, "")
      .trim()
      .slice(0, 80) || "eva-download";
  return `${base}.${ext}`;
}

async function triggerBlobDownload(blob: Blob, fileName: string) {
  await saveBlob(blob, fileName);
}

export function BatchSheet({ initialText, onClose, onOpenSingle }: Props) {
  const fetchInfo = useServerFn(getMediaInfo);
  const [rawText, setRawText] = useState(initialText);
  const links = useMemo(() => extractLinks(rawText), [rawText]);

  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const l of extractLinks(initialText)) {
      if (l.ticked && !findSavedByUrl(l.url)) initial.add(l.key);
    }
    return initial;
  });

  const [kindPref, setKindPref] = useState<"video" | "audio">("video");
  const [statuses, setStatuses] = useState<Record<string, { state: ItemStatus; note?: string }>>(
    {},
  );
  const [running, setRunning] = useState(false);
  const cancelRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);

  const toggleKey = (l: FoundLink) => {
    if (l.kind === "own_network" || l.kind === "unsupported" || l.kind === "playlist") return;
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(l.key)) next.delete(l.key);
      else next.add(l.key);
      return next;
    });
  };

  const reparse = (text: string) => {
    setRawText(text);
    const nextLinks = extractLinks(text);
    const nextSet = new Set<string>();
    for (const l of nextLinks) {
      if (l.ticked && !findSavedByUrl(l.url)) nextSet.add(l.key);
    }
    setSelectedKeys(nextSet);
  };

  const runBatch = async () => {
    const queue = links.filter((l) => selectedKeys.has(l.key));
    if (queue.length === 0) return;
    cancelRef.current = false;
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    const canMux = hasNativeMuxer();

    for (const item of queue) {
      if (cancelRef.current || controller.signal.aborted) break;
      setStatuses((s) => ({ ...s, [item.key]: { state: "reading", note: "Reading link…" } }));
      try {
        const platform = detectPlatform(item.url);
        const onDevice = hasNativeHttp()
          ? platform === "youtube"
            ? await extractYouTubeOnDevice(item.url).catch(() => null)
            : platform === "instagram"
              ? await extractInstagramOnDevice(item.url).catch(() => null)
              : null
          : null;
        const media = onDevice ?? (await fetchInfo({ data: { url: item.url } }));
        if (cancelRef.current || controller.signal.aborted) break;

        if (
          media.errorMessage ||
          (media.formats.length === 0 && (!media.photos || media.photos.length === 0))
        ) {
          setStatuses((s) => ({
            ...s,
            [item.key]: { state: "error", note: media.errorMessage || "No downloadable format" },
          }));
          continue;
        }

        const photo = media.photos?.[0];
        let chosen = media.formats[0];
        if (kindPref === "audio") {
          chosen = media.formats.find((f) => f.kind === "audio") ?? media.formats[0];
        } else {
          const videos = media.formats.filter((f) => f.kind === "video");
          const playable = canMux ? videos : videos.filter((f) => !f.audioUrl);
          const pool = playable.length > 0 ? playable : videos;
          chosen =
            pool.find((f) => (f.height ?? 0) > 0 && (f.height ?? 0) <= 1080) ??
            pool[0] ??
            media.formats[0];
        }

        if (!chosen && photo) {
          setStatuses((s) => ({
            ...s,
            [item.key]: { state: "downloading", note: "Saving photo…" },
          }));
          const res = await fetch(
            `/api/download?url=${encodeURIComponent(media.url)}&format=photo&directUrl=${encodeURIComponent(photo.url)}`,
            { signal: controller.signal },
          );
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const blob = await res.blob();
          const fileName = safeFileName(media.title, photo.ext);
          await triggerBlobDownload(blob, fileName);
          addToLibrary({
            url: media.url,
            title: media.title,
            thumbnail: media.thumbnail || photo.url,
            platform: media.platform,
            kind: "photo",
            formatLabel: `${media.photos?.length ?? 1} photo`,
            durationSec: 0,
            sizeBytes: blob.size,
            fileName,
            demo: false,
          });
          setStatuses((s) => ({ ...s, [item.key]: { state: "saved", note: "Saved" } }));
          continue;
        }

        if (!chosen) {
          setStatuses((s) => ({
            ...s,
            [item.key]: { state: "error", note: "No format available" },
          }));
          continue;
        }

        setStatuses((s) => ({
          ...s,
          [item.key]: { state: "downloading", note: `Downloading ${chosen.label}…` },
        }));

        const fileName = safeFileName(media.title, chosen.ext);
        let savedSize = chosen.sizeBytes;
        let savedByNative = false;
        if (chosen.directUrl && !chosen.streamKind && hasNativeDirectDownloader()) {
          try {
            const mimeType =
              chosen.kind === "audio"
                ? chosen.ext === "webm"
                  ? "audio/webm"
                  : chosen.ext === "mp3"
                    ? "audio/mpeg"
                    : "audio/mp4"
                : "video/mp4";
            const out =
              chosen.audioUrl && chosen.kind === "video" && canMux
                ? await downloadMuxedNatively(
                    chosen.directUrl,
                    chosen.audioUrl,
                    media.url,
                    fileName,
                    mimeType,
                    () => {},
                    controller.signal,
                  )
                : await downloadUrlNatively(
                    chosen.directUrl,
                    media.url,
                    fileName,
                    mimeType,
                    () => {},
                    controller.signal,
                  );
            savedSize = out.sizeBytes || savedSize;
            savedByNative = true;
          } catch (nativeErr) {
            if ((nativeErr as Error).name === "AbortError") throw nativeErr;
            // Fall through to server proxy
          }
        }
        if (!savedByNative) {
          const directParam = chosen.directUrl
            ? `&directUrl=${encodeURIComponent(chosen.directUrl)}`
            : "";
          const streamParam = chosen.streamKind
            ? `&streamKind=${encodeURIComponent(chosen.streamKind)}`
            : "";
          const res = await fetch(
            `/api/download?url=${encodeURIComponent(media.url)}&format=${encodeURIComponent(chosen.id)}${directParam}${streamParam}`,
            { signal: controller.signal },
          );
          if (!res.ok) {
            const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
            throw new Error(body.error || `HTTP ${res.status}`);
          }
          const blob = await res.blob();
          savedSize = blob.size || savedSize;
          await triggerBlobDownload(blob, fileName);
        }
        addToLibrary({
          url: media.url,
          title: media.title,
          thumbnail: media.thumbnail,
          platform: media.platform,
          kind: chosen.kind,
          formatLabel: chosen.label,
          durationSec: media.durationSec,
          sizeBytes: savedSize,
          fileName,
          demo: false,
        });
        setStatuses((s) => ({ ...s, [item.key]: { state: "saved", note: chosen.label } }));
      } catch (e) {
        const err = e as Error;
        setStatuses((s) => ({
          ...s,
          [item.key]: {
            state: "error",
            note: err.name === "AbortError" ? "Stopped" : err.message || "Failed",
          },
        }));
        if (err.name === "AbortError") break;
      }
    }
    abortRef.current = null;
    setRunning(false);
  };

  const countSelected = links.filter((l) => selectedKeys.has(l.key)).length;

  return (
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label="Batch download">
      <button
        aria-label="Dismiss"
        onClick={() => !running && onClose()}
        className="absolute inset-0 bg-ink/45 animate-fade-in"
      />
      <div className="absolute inset-x-0 bottom-0 mx-auto flex max-h-[88dvh] max-w-[430px] flex-col animate-sheet-up rounded-t-[2rem] border-t border-line/15 bg-paper px-5 pt-3 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
        <div className="mx-auto h-1 w-10 shrink-0 rounded-full bg-ink/15" />

        <div className="mt-4 flex items-center justify-between">
          <div>
            <span className="eyebrow">Maglev Batch</span>
            <h2 className="mt-0.5 font-display text-[20px] leading-tight text-ink">
              {links.length} {links.length === 1 ? "link" : "links"} found
            </h2>
          </div>
          <button
            onClick={() => {
              if (running) {
                cancelRef.current = true;
                abortRef.current?.abort();
              } else {
                onClose();
              }
            }}
            className="eyebrow rounded-full border border-line/20 px-3 py-1.5 hover:text-ink"
          >
            {running ? "Stop" : "Close"}
          </button>
        </div>

        <textarea
          value={rawText}
          disabled={running}
          onChange={(e) => reparse(e.target.value)}
          placeholder="Paste links or any text containing multiple URLs…"
          rows={3}
          className="mt-3 w-full shrink-0 resize-none rounded-xl border border-line/20 bg-card/70 px-3 py-2 font-mono text-[11px] text-ink placeholder:text-ink/35 focus:border-ink/40 focus:outline-none"
        />

        <div className="mt-3 flex shrink-0 items-center justify-between gap-2">
          <div className="flex rounded-full border border-line/20 bg-ink/[0.03] p-0.5">
            {(["video", "audio"] as const).map((k) => (
              <button
                key={k}
                disabled={running}
                onClick={() => setKindPref(k)}
                className={
                  "rounded-full px-3 py-1 text-[11px] capitalize transition-colors " +
                  (kindPref === k ? "bg-ink font-semibold text-paper" : "text-ink/60")
                }
              >
                {k === "audio" ? "Audio only" : "Video"}
              </button>
            ))}
          </div>
          <button
            type="button"
            disabled={running}
            onClick={() => {
              const all = new Set<string>();
              if (countSelected === 0) {
                for (const l of links) if (l.ticked) all.add(l.key);
              }
              setSelectedKeys(all);
            }}
            className="eyebrow hover:text-ink"
          >
            {countSelected > 0 ? "Clear all" : "Select all"}
          </button>
        </div>

        <ul className="mt-3 min-h-0 flex-1 divide-y divide-line/10 overflow-y-auto pr-1">
          {links.map((l) => {
            const checked = selectedKeys.has(l.key);
            const st = statuses[l.key];
            const savedBefore = findSavedByUrl(l.url);
            const platform = PLATFORM_LABEL[detectPlatform(l.url)];
            const disabled =
              running ||
              l.kind === "own_network" ||
              l.kind === "unsupported" ||
              l.kind === "playlist";

            return (
              <li key={l.key} className="flex items-center gap-2.5 py-2.5">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={disabled}
                  onChange={() => toggleKey(l)}
                  aria-label={`Select ${l.url}`}
                  className="size-4 accent-ink"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="platform-badge">{platform}</span>
                    <span className="font-mono text-[9px] uppercase text-ink/45">{l.kind}</span>
                    {l.times > 1 && (
                      <span className="font-mono text-[9px] text-ink/40">×{l.times}</span>
                    )}
                    {savedBefore && !st && (
                      <span className="rounded bg-ink/10 px-1.5 py-0.5 font-mono text-[9px] text-ink/65">
                        Saved before
                      </span>
                    )}
                  </div>
                  <div className="mt-1 truncate font-mono text-[11px] text-ink/80">
                    {l.name || l.url}
                  </div>
                  {st?.note && (
                    <div
                      className={
                        "mt-0.5 font-mono text-[10px] " +
                        (st.state === "error"
                          ? "text-destructive"
                          : st.state === "saved"
                            ? "text-ink"
                            : "text-ink/55")
                      }
                    >
                      {st.note}
                    </div>
                  )}
                </div>
                {l.kind === "playlist" && (
                  <button
                    type="button"
                    disabled={running}
                    onClick={() => onOpenSingle(l.url)}
                    className="rounded-full border border-line/20 px-2.5 py-1 font-mono text-[10px] text-ink hover:bg-ink/5"
                  >
                    Open
                  </button>
                )}
              </li>
            );
          })}
        </ul>

        <button
          onClick={runBatch}
          disabled={running || countSelected === 0}
          className="mt-4 w-full shrink-0 rounded-full bg-accent px-4 py-3.5 font-display text-[15px] tracking-tight text-on-accent transition-transform active:scale-[0.99] disabled:opacity-50"
        >
          {running
            ? "Downloading queue…"
            : `Download ${countSelected} ${countSelected === 1 ? "item" : "items"}`}
        </button>
      </div>
    </div>
  );
}
