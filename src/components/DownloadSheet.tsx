import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { getMediaInfo } from "@/lib/extractor.functions";
import { suggestName } from "@/lib/naming.functions";
import { addToLibrary, findSavedByUrl, updateLibraryItem } from "@/lib/library";
import { formatEta, formatSpeed, sizeLabel } from "@/lib/maglev/format";
import {
  PLATFORM_LABEL,
  detectPlatform,
  formatBytes,
  formatDuration,
  isPlaylistRequest,
  type DownloadMode,
  type MediaFormat,
  type MediaInfo,
  type MediaPhoto,
} from "@/lib/media";
import { SubtitlePanel } from "./SubtitlePanel";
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

type Stage =
  | { kind: "ready" }
  | {
      kind: "downloading";
      pct: number;
      received: number;
      total?: number | undefined;
      speedBps?: number | undefined;
      etaSec?: number | undefined;
      note?: string | undefined;
    }
  | { kind: "saved"; fileName: string; itemId: string }
  | { kind: "error"; message: string };

interface Props {
  url: string;
  onClose: () => void;
}

function safeFileName(title: string, ext: string) {
  const base =
    title
      .replace(/[\\/:*?"<>|]+/g, "")
      .trim()
      .slice(0, 80) || "eva-download";
  return `${base}.${ext}`;
}

export function DownloadSheet({ url, onClose }: Props) {
  const fetchInfo = useServerFn(getMediaInfo);
  const info = useQuery({
    queryKey: ["media-info", url],
    queryFn: async () => {
      if (hasNativeHttp()) {
        const platform = detectPlatform(url);
        if (platform === "youtube" && !isPlaylistRequest(url)) {
          const onDevice = await extractYouTubeOnDevice(url).catch(() => null);
          if (onDevice) return onDevice;
        } else if (platform === "instagram") {
          const onDevice = await extractInstagramOnDevice(url).catch(() => null);
          if (onDevice) return onDevice;
        }
      }
      return fetchInfo({ data: { url } });
    },
    retry: false,
    staleTime: 5 * 60_000,
  });

  const savedBefore = useMemo(() => findSavedByUrl(url), [url]);

  const [modePicked, setModePicked] = useState<DownloadMode | null>(null);
  const [formatId, setFormatId] = useState<string | null>(null);
  const [canMuxOnDevice, setCanMuxOnDevice] = useState(false);

  useEffect(() => {
    setCanMuxOnDevice(hasNativeMuxer());
  }, []);
  const [selectedPhotos, setSelectedPhotos] = useState<Set<string> | null>(null);
  const [selectedPlaylistIds, setSelectedPlaylistIds] = useState<Set<string> | null>(null);
  const [playlistPref, setPlaylistPref] = useState<"video" | "audio">("video");
  const [stage, setStage] = useState<Stage>({ kind: "ready" });
  const abortRef = useRef<AbortController | null>(null);

  const modes = useMemo<DownloadMode[]>(() => {
    const d = info.data;
    if (!d) return ["video", "audio"];
    const hasVideo = d.formats.some((f) => f.kind === "video");
    const hasAudio = d.formats.some((f) => f.kind === "audio");
    const hasPhoto = (d.photos?.length ?? 0) > 0;
    const hasAll = hasVideo && hasPhoto;
    const out: DownloadMode[] = [];
    if (hasAll) out.push("all");
    if (hasVideo) out.push("video");
    if (hasAudio) out.push("audio");
    if (hasPhoto) out.push("photo");
    return out.length > 0 ? out : ["video"];
  }, [info.data]);

  const activeMode: DownloadMode = useMemo(() => {
    if (modePicked && modes.includes(modePicked)) return modePicked;
    return modes[0] ?? "video";
  }, [modePicked, modes]);

  const formats = useMemo(() => {
    const all = info.data?.formats ?? [];
    if (activeMode === "audio") return all.filter((f) => f.kind === "audio");
    if (activeMode === "video" || activeMode === "all")
      return all.filter((f) => f.kind === "video");
    return [];
  }, [info.data, activeMode]);

  // Prefer highest playable quality up to 1080p Full HD (and progressive Video+Audio when device cannot mux)
  const defaultFormat = useMemo(() => {
    if (activeMode === "video" || activeMode === "all") {
      const pool = canMuxOnDevice ? formats : formats.filter((f) => !f.audioUrl);
      const candidates = pool.length > 0 ? pool : formats;
      return (
        candidates.find((f) => (f.height ?? 0) > 0 && (f.height ?? 0) <= 1080) ?? candidates[0]
      );
    }
    return formats[0];
  }, [formats, activeMode, canMuxOnDevice]);

  const selected: MediaFormat | undefined = formats.find((f) => f.id === formatId) ?? defaultFormat;

  const photos: MediaPhoto[] = useMemo(() => info.data?.photos ?? [], [info.data?.photos]);
  const activePhotoIds = useMemo(() => {
    if (selectedPhotos) return selectedPhotos;
    return new Set(photos.map((p) => p.id));
  }, [selectedPhotos, photos]);

  const playlistEntries = useMemo(
    () => info.data?.playlist?.entries ?? [],
    [info.data?.playlist?.entries],
  );
  const activePlaylistIds = useMemo(() => {
    if (selectedPlaylistIds) return selectedPlaylistIds;
    return new Set(playlistEntries.map((e) => e.id));
  }, [selectedPlaylistIds, playlistEntries]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) =>
      e.key === "Escape" && stage.kind !== "downloading" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, stage.kind]);

  const commit = (
    media: MediaInfo,
    kind: "video" | "audio" | "photo",
    formatLabel: string,
    fileName: string,
    sizeBytes?: number,
  ) => {
    const item = addToLibrary({
      url: media.url,
      title: media.title,
      thumbnail: media.thumbnail || media.photos?.[0]?.url || "",
      platform: media.platform,
      kind,
      formatLabel,
      durationSec: media.durationSec,
      sizeBytes,
      fileName,
      demo: media.demo,
    });
    setStage({ kind: "saved", fileName, itemId: item.id });
  };

  const downloadOneFormat = async (
    media: MediaInfo,
    fmt: MediaFormat,
    controller: AbortController,
    notePrefix?: string,
  ) => {
    const fileName = safeFileName(media.title, fmt.ext);

    // 1. Inside Android APK: stream direct CDN URL (and mux HD video+audio natively if adaptive)
    let nativeReason = "";
    if (fmt.directUrl && !fmt.streamKind && hasNativeDirectDownloader()) {
      const mimeType =
        fmt.kind === "audio"
          ? fmt.ext === "webm"
            ? "audio/webm"
            : fmt.ext === "mp3"
              ? "audio/mpeg"
              : "audio/mp4"
          : "video/mp4";
      try {
        const res =
          fmt.audioUrl && fmt.kind === "video" && hasNativeMuxer()
            ? await downloadMuxedNatively(
                fmt.directUrl,
                fmt.audioUrl,
                media.url,
                fileName,
                mimeType,
                (received, totalBytes, speedBps) => {
                  const total = totalBytes || fmt.sizeBytes;
                  const etaSec =
                    total && total > received && speedBps > 0
                      ? (total - received) / speedBps
                      : undefined;
                  setStage({
                    kind: "downloading",
                    received,
                    total,
                    pct: total ? Math.min(99, (received / total) * 100) : 0,
                    speedBps,
                    etaSec,
                    note:
                      notePrefix ||
                      (total && received >= total * 0.9 ? "Merging audio…" : undefined),
                  });
                },
                controller.signal,
              )
            : await downloadUrlNatively(
                fmt.directUrl,
                media.url,
                fileName,
                mimeType,
                (received, totalBytes, speedBps) => {
                  const total = totalBytes || fmt.sizeBytes;
                  const etaSec =
                    total && total > received && speedBps > 0
                      ? (total - received) / speedBps
                      : undefined;
                  setStage({
                    kind: "downloading",
                    received,
                    total,
                    pct: total ? Math.min(99, (received / total) * 100) : 0,
                    speedBps,
                    etaSec,
                    note: notePrefix,
                  });
                },
                controller.signal,
              );
        return { fileName: res.fileName, sizeBytes: res.sizeBytes };
      } catch (nativeErr) {
        if ((nativeErr as Error).name === "AbortError") throw nativeErr;
        nativeReason = nativeErr instanceof Error ? nativeErr.message : String(nativeErr);
        if (nativeReason.includes("Unsupported device mux codec")) {
          throw nativeErr;
        }
        // Fall through to server proxy if direct CDN rejected or needed server fallback
      }
    }

    const directParam = fmt.directUrl ? `&directUrl=${encodeURIComponent(fmt.directUrl)}` : "";
    const streamParam = fmt.streamKind ? `&streamKind=${encodeURIComponent(fmt.streamKind)}` : "";

    const res = await fetch(
      `/api/download?url=${encodeURIComponent(media.url)}&format=${encodeURIComponent(fmt.id)}${directParam}${streamParam}`,
      { signal: controller.signal },
    );
    if (!res.ok || !res.body) {
      const body = await res.json().catch(() => ({ error: `Download failed (${res.status})` }));
      const baseError = body.error ?? `Download failed (${res.status})`;
      throw new Error(nativeReason ? `${baseError} (On-device: ${nativeReason})` : baseError);
    }
    const total = Number(res.headers.get("content-length")) || fmt.sizeBytes;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    const started = performance.now();

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.byteLength;
      const elapsedSec = Math.max(0.2, (performance.now() - started) / 1000);
      const speedBps = received / elapsedSec;
      const etaSec =
        total && total > received && speedBps > 0 ? (total - received) / speedBps : undefined;
      setStage({
        kind: "downloading",
        received,
        total,
        pct: total ? Math.min(99, (received / total) * 100) : 0,
        speedBps,
        etaSec,
        note: notePrefix,
      });
    }
    const blob = new Blob(chunks as BlobPart[], {
      type: res.headers.get("content-type") ?? "application/octet-stream",
    });
    await saveBlob(blob, fileName);
    return { fileName, sizeBytes: blob.size || total };
  };

  const downloadPhotos = async (
    media: MediaInfo,
    chosenPhotos: MediaPhoto[],
    controller: AbortController,
  ) => {
    const useNative = hasNativeDirectDownloader();
    let lastFile = safeFileName(media.title, chosenPhotos[0]?.ext || "jpg");
    let totalBytes = 0;
    for (let i = 0; i < chosenPhotos.length; i++) {
      const photo = chosenPhotos[i];
      if (!photo) continue;
      const suffix = chosenPhotos.length > 1 ? `-${i + 1}` : "";
      const ext = photo.ext || "jpg";
      lastFile = safeFileName(`${media.title}${suffix}`, ext);
      const note = `Photo ${i + 1} of ${chosenPhotos.length}`;
      setStage({
        kind: "downloading",
        pct: Math.round((i / chosenPhotos.length) * 100),
        received: totalBytes,
        note,
      });

      if (useNative && photo.url.startsWith("http")) {
        try {
          const mime = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
          const res = await downloadUrlNatively(
            photo.url,
            media.url,
            lastFile,
            mime,
            (received) => {
              setStage({
                kind: "downloading",
                pct: Math.round(((i + 0.5) / chosenPhotos.length) * 100),
                received: totalBytes + received,
                note,
              });
            },
            controller.signal,
          );
          lastFile = res.fileName;
          totalBytes += res.sizeBytes;
          continue;
        } catch (nativeErr) {
          if ((nativeErr as Error).name === "AbortError") throw nativeErr;
        }
      }

      const res = await fetch(
        `/api/download?url=${encodeURIComponent(media.url)}&format=photo&directUrl=${encodeURIComponent(photo.url)}`,
        { signal: controller.signal },
      );
      if (!res.ok) throw new Error(`Photo ${i + 1} failed (${res.status})`);
      const blob = await res.blob();
      totalBytes += blob.size;
      await saveBlob(blob, lastFile);
    }
    return { fileName: lastFile, totalBytes };
  };

  const startDownload = async () => {
    const media = info.data;
    if (!media) return;
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      setStage({ kind: "downloading", pct: 0, received: 0 });

      // Playlist queue download
      if (media.playlist) {
        const picked = media.playlist.entries.filter((e) => activePlaylistIds.has(e.id));
        if (picked.length === 0) return;
        let lastFile = safeFileName(media.playlist.title, playlistPref === "audio" ? "m4a" : "mp4");
        let sumBytes = 0;
        let savedCount = 0;
        for (let i = 0; i < picked.length; i++) {
          if (controller.signal.aborted) {
            const abortErr = new Error("Download cancelled.");
            abortErr.name = "AbortError";
            throw abortErr;
          }
          const entry = picked[i];
          if (!entry) continue;
          setStage({
            kind: "downloading",
            pct: Math.round((i / picked.length) * 100),
            received: sumBytes,
            note: `Item ${i + 1}/${picked.length}: ${entry.title}`,
          });
          const itemMedia = hasNativeHttp()
            ? ((await extractYouTubeOnDevice(entry.url).catch(() => null)) ??
              (await fetchInfo({ data: { url: entry.url } })))
            : await fetchInfo({ data: { url: entry.url } });
          if (controller.signal.aborted) {
            const abortErr = new Error("Download cancelled.");
            abortErr.name = "AbortError";
            throw abortErr;
          }
          const videoFormats = itemMedia.formats.filter((f) => f.kind === "video");
          const playableVideos = canMuxOnDevice
            ? videoFormats
            : videoFormats.filter((f) => !f.audioUrl);
          const videoPool = playableVideos.length > 0 ? playableVideos : videoFormats;
          const fmt =
            playlistPref === "video"
              ? (videoPool.find((f) => (f.height ?? 0) > 0 && (f.height ?? 0) <= 1080) ??
                videoPool[0] ??
                itemMedia.formats[0])
              : (itemMedia.formats.find((f) => f.kind === "audio") ?? itemMedia.formats[0]);
          if (!fmt) continue;
          const out = await downloadOneFormat(
            itemMedia,
            fmt,
            controller,
            `Item ${i + 1}/${picked.length}`,
          );
          lastFile = out.fileName;
          sumBytes += out.sizeBytes ?? 0;
          savedCount++;
          addToLibrary({
            url: itemMedia.url,
            title: itemMedia.title,
            thumbnail: itemMedia.thumbnail,
            platform: itemMedia.platform,
            kind: fmt.kind,
            formatLabel: fmt.label,
            durationSec: itemMedia.durationSec,
            sizeBytes: out.sizeBytes,
            fileName: out.fileName,
            demo: false,
          });
        }
        if (savedCount === 0) {
          throw new Error("No downloadable items were found in this playlist.");
        }
        setStage({ kind: "saved", fileName: lastFile, itemId: crypto.randomUUID() });
        return;
      }

      // Photo or All mode
      const chosenPhotos = photos.filter((p) => activePhotoIds.has(p.id));
      if (activeMode === "photo") {
        if (chosenPhotos.length === 0) return;
        const { fileName, totalBytes } = await downloadPhotos(media, chosenPhotos, controller);
        commit(
          media,
          "photo",
          `${chosenPhotos.length} ${chosenPhotos.length === 1 ? "photo" : "photos"}`,
          fileName,
          totalBytes,
        );
        return;
      }

      if (activeMode === "all") {
        let lastFile = "";
        let sumBytes = 0;
        if (chosenPhotos.length > 0) {
          const out = await downloadPhotos(media, chosenPhotos, controller);
          lastFile = out.fileName;
          sumBytes += out.totalBytes;
        }
        if (selected) {
          const out = await downloadOneFormat(media, selected, controller, "Video");
          lastFile = out.fileName;
          sumBytes += out.sizeBytes ?? 0;
        }
        commit(
          media,
          selected ? selected.kind : "photo",
          `${chosenPhotos.length} photos + ${selected?.label ?? "video"}`,
          lastFile || safeFileName(media.title, "mp4"),
          sumBytes,
        );
        return;
      }

      // Standard Video / Audio download
      if (!selected) return;
      const out = await downloadOneFormat(media, selected, controller);
      commit(media, selected.kind, selected.label, out.fileName, out.sizeBytes);
    } catch (e) {
      const err = e as Error;
      setStage({
        kind: "error",
        message:
          err.name === "AbortError"
            ? "Download cancelled."
            : err.message || "Something went wrong.",
      });
    } finally {
      abortRef.current = null;
    }
  };

  const busy = stage.kind === "downloading";

  const youllGetText = useMemo(() => {
    const media = info.data;
    if (!media) return "";
    if (media.playlist) {
      const count = activePlaylistIds.size;
      return `${count} ${count === 1 ? "video" : "videos"} · ${playlistPref === "audio" ? "Audio only" : "Best MP4"}`;
    }
    const pCount = activePhotoIds.size;
    if (activeMode === "photo") {
      return `${pCount} full-size ${pCount === 1 ? "photo" : "photos"}`;
    }
    if (activeMode === "all") {
      return `${pCount} ${pCount === 1 ? "photo" : "photos"} + ${selected?.label ?? "video"}`;
    }
    if (!selected) return "";
    const sz = selected.sizeBytes
      ? sizeLabel(selected.sizeBytes, Boolean(selected.sizeExact))
      : "size unknown";
    return `${selected.label} ${selected.kind === "audio" ? "audio" : "video"} · ${sz}`;
  }, [info.data, activeMode, activePhotoIds.size, activePlaylistIds.size, playlistPref, selected]);

  const hasReadError = Boolean(
    info.data &&
    info.data.errorMessage &&
    info.data.formats.length === 0 &&
    !info.data.photos?.length &&
    !info.data.playlist,
  );

  return (
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label="Download">
      <button
        aria-label="Dismiss"
        onClick={() => !busy && onClose()}
        className="absolute inset-0 bg-ink/45 animate-fade-in"
      />
      <div className="absolute inset-x-0 bottom-0 mx-auto flex max-h-[90dvh] max-w-[430px] flex-col animate-sheet-up rounded-t-[2rem] border-t border-line/15 bg-paper px-5 pt-3 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
        <div className="mx-auto h-1 w-10 shrink-0 rounded-full bg-ink/15" />

        <div className="min-h-0 flex-1 overflow-y-auto pr-0.5">
          {info.isPending && <PendingBody url={url} />}

          {info.isError && (
            <ErrorBody
              title="Couldn't read that link"
              message={(info.error as Error).message}
              url={url}
              onRetry={() => info.refetch()}
              onClose={onClose}
            />
          )}

          {hasReadError && info.data && (
            <ErrorBody
              title={`Couldn't read ${info.data.siteName || PLATFORM_LABEL[info.data.platform]}`}
              message={info.data.errorMessage!}
              url={url}
              onRetry={() => info.refetch()}
              onClose={onClose}
            />
          )}

          {info.data && !hasReadError && stage.kind === "error" && (
            <ErrorBody
              title="Download failed"
              message={stage.message}
              url={url}
              onRetry={() => setStage({ kind: "ready" })}
              onClose={onClose}
            />
          )}

          {info.data && !hasReadError && stage.kind === "saved" && (
            <SavedBody
              media={info.data}
              fileName={stage.fileName}
              itemId={stage.itemId}
              onClose={onClose}
            />
          )}

          {info.data &&
            !hasReadError &&
            (stage.kind === "ready" || stage.kind === "downloading") && (
              <>
                <MediaHeader
                  media={info.data}
                  selected={selected}
                  savedBefore={savedBefore?.formatLabel}
                />

                {/* Playlist mode */}
                {info.data.playlist ? (
                  <div className="mt-4">
                    <div className="flex items-center justify-between">
                      <div className="flex rounded-full border border-line/20 bg-ink/[0.03] p-0.5">
                        {(["video", "audio"] as const).map((k) => (
                          <button
                            key={k}
                            disabled={busy}
                            onClick={() => setPlaylistPref(k)}
                            className={
                              "rounded-full px-3 py-1 text-[11px] capitalize transition-colors " +
                              (playlistPref === k
                                ? "bg-ink font-semibold text-paper"
                                : "text-ink/55")
                            }
                          >
                            {k === "audio" ? "Audio only" : "Video"}
                          </button>
                        ))}
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          if (activePlaylistIds.size > 0) setSelectedPlaylistIds(new Set());
                          else setSelectedPlaylistIds(new Set(playlistEntries.map((e) => e.id)));
                        }}
                        className="eyebrow hover:text-ink"
                      >
                        {activePlaylistIds.size > 0 ? "Clear all" : "Select all"}
                      </button>
                    </div>

                    <ul className="mt-3 max-h-56 divide-y divide-line/10 overflow-y-auto rounded-xl border border-line/15 bg-card/40 px-2">
                      {playlistEntries.map((entry) => {
                        const checked = activePlaylistIds.has(entry.id);
                        return (
                          <li key={entry.id} className="flex items-center gap-2.5 py-2">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={busy}
                              onChange={() => {
                                const next = new Set(activePlaylistIds);
                                if (checked) next.delete(entry.id);
                                else next.add(entry.id);
                                setSelectedPlaylistIds(next);
                              }}
                              className="size-4 accent-ink"
                            />
                            {entry.thumbnail && (
                              <img
                                src={entry.thumbnail}
                                alt=""
                                width={40}
                                height={28}
                                className="h-7 w-10 shrink-0 rounded object-cover"
                              />
                            )}
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-[12px] font-medium text-ink">
                                {entry.title}
                              </div>
                              {entry.durationSec && (
                                <div className="font-mono text-[10px] text-ink/45">
                                  {formatDuration(entry.durationSec)}
                                </div>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ) : (
                  <>
                    {/* Mode switcher: All / Video / Audio / Photo */}
                    {modes.length > 1 && (
                      <div className="mt-5 flex rounded-full border border-line/20 bg-ink/[0.03] p-1">
                        {modes.map((m) => (
                          <button
                            key={m}
                            disabled={busy}
                            onClick={() => {
                              setModePicked(m);
                              setFormatId(null);
                            }}
                            className={
                              "flex-1 rounded-full px-2.5 py-2 text-[12px] capitalize transition-colors " +
                              (activeMode === m
                                ? "bg-ink font-semibold text-paper"
                                : "font-medium text-ink/55")
                            }
                          >
                            {m === "audio"
                              ? "Audio"
                              : m === "photo"
                                ? `Photos (${photos.length})`
                                : m === "all"
                                  ? "All"
                                  : "Video"}
                          </button>
                        ))}
                      </div>
                    )}

                    {/* Photo carousel picker */}
                    {(activeMode === "photo" || activeMode === "all") && photos.length > 0 && (
                      <div className="mt-3">
                        <div className="flex items-center justify-between">
                          <span className="eyebrow">
                            {activePhotoIds.size} of {photos.length} photos selected
                          </span>
                          {photos.length > 1 && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                if (activePhotoIds.size === photos.length)
                                  setSelectedPhotos(new Set());
                                else setSelectedPhotos(new Set(photos.map((p) => p.id)));
                              }}
                              className="eyebrow hover:text-ink"
                            >
                              {activePhotoIds.size === photos.length ? "Clear" : "Select all"}
                            </button>
                          )}
                        </div>
                        <div className="mt-2 grid grid-cols-3 gap-2">
                          {photos.map((p) => {
                            const ticked = activePhotoIds.has(p.id);
                            return (
                              <button
                                key={p.id}
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  const next = new Set(activePhotoIds);
                                  if (ticked) next.delete(p.id);
                                  else next.add(p.id);
                                  setSelectedPhotos(next);
                                }}
                                className={
                                  "relative overflow-hidden rounded-xl border transition-all " +
                                  (ticked
                                    ? "border-accent ring-2 ring-accent/50"
                                    : "border-line/20 opacity-55")
                                }
                              >
                                <img
                                  src={p.preview || p.url}
                                  alt={`Photo ${p.position}`}
                                  className="aspect-square w-full object-cover"
                                />
                                <span className="absolute right-1.5 top-1.5 rounded-full bg-ink/80 px-1.5 py-0.5 font-mono text-[9px] text-paper">
                                  {ticked ? "✓" : p.position}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* Format selector */}
                    {(activeMode === "video" || activeMode === "audio" || activeMode === "all") &&
                      formats.length > 0 && (
                        <div className="mt-3 space-y-px rounded-xl border border-line/15 bg-line/5 p-1">
                          {formats.map((f) => {
                            const active = f.id === selected?.id;
                            return (
                              <button
                                key={f.id}
                                disabled={busy}
                                onClick={() => setFormatId(f.id)}
                                className={
                                  "flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-left transition-colors " +
                                  (active ? "bg-accent" : "hover:bg-ink/[0.04]")
                                }
                              >
                                <span className="flex items-center gap-1.5">
                                  <span
                                    className={
                                      "text-[13px] " +
                                      (active
                                        ? "font-semibold text-on-accent"
                                        : "font-medium text-ink/80")
                                    }
                                  >
                                    {f.audioUrl && !canMuxOnDevice
                                      ? f.label.replace(
                                          "Video + Audio",
                                          "Video only · Audio in APK",
                                        )
                                      : f.label}
                                  </span>
                                  {f.hdr && (
                                    <span className="rounded bg-ink/15 px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase text-ink">
                                      HDR
                                    </span>
                                  )}
                                  {f.streamKind && (
                                    <span className="rounded bg-ink/15 px-1.5 py-0.5 font-mono text-[9px] uppercase text-ink/80">
                                      {f.streamKind}
                                    </span>
                                  )}
                                </span>
                                <span
                                  className={
                                    "font-mono text-[11px] " +
                                    (active ? "text-on-accent" : "text-ink/45")
                                  }
                                >
                                  {f.sizeBytes ? sizeLabel(f.sizeBytes, Boolean(f.sizeExact)) : "—"}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                  </>
                )}

                {/* Maglev "You'll get" summary & progress */}
                <div className="mt-4">
                  <div className="flex items-center justify-between eyebrow">
                    <span>
                      {stage.kind === "downloading"
                        ? stage.note || (stage.pct >= 99 ? "Saving…" : "Downloading")
                        : youllGetText || "Ready"}
                    </span>
                    <span>
                      {stage.kind === "downloading"
                        ? [
                            stage.pct > 0
                              ? `${Math.round(stage.pct)}%`
                              : formatBytes(stage.received),
                            stage.speedBps ? formatSpeed(stage.speedBps) : null,
                            stage.etaSec ? formatEta(stage.etaSec) : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")
                        : formatBytes(selected?.sizeBytes)}
                    </span>
                  </div>
                  <div className="mt-2 h-[3px] w-full overflow-hidden rounded-full bg-ink/10">
                    {stage.kind === "downloading" && stage.pct <= 0 ? (
                      <div className="h-full w-2/5 animate-pulse rounded-full bg-ink" />
                    ) : (
                      <div
                        className="h-full rounded-full bg-ink transition-[width] duration-100 ease-linear"
                        style={{ width: stage.kind === "downloading" ? `${stage.pct}%` : "0%" }}
                      />
                    )}
                  </div>
                </div>

                <div className="mt-4 flex gap-2">
                  {busy && (
                    <button
                      type="button"
                      onClick={() => abortRef.current?.abort()}
                      className="rounded-full border border-line/25 px-5 py-3.5 font-display text-[14px] text-ink"
                    >
                      Cancel
                    </button>
                  )}
                  <button
                    onClick={startDownload}
                    disabled={
                      busy ||
                      (info.data.playlist
                        ? activePlaylistIds.size === 0
                        : activeMode === "photo"
                          ? activePhotoIds.size === 0
                          : activeMode === "all"
                            ? activePhotoIds.size === 0 && !selected
                            : !selected)
                    }
                    className="flex-1 rounded-full bg-accent px-4 py-3.5 font-display text-[15px] tracking-tight text-on-accent transition-transform active:scale-[0.99] disabled:opacity-60"
                  >
                    {busy ? "Saving…" : "Download"}
                  </button>
                </div>
              </>
            )}
        </div>
      </div>
    </div>
  );
}

function MediaHeader({
  media,
  selected,
  savedBefore,
}: {
  media: MediaInfo;
  selected?: MediaFormat | undefined;
  savedBefore?: string | undefined;
}) {
  return (
    <div className="mt-4 flex gap-4">
      {media.thumbnail ? (
        <img
          src={media.thumbnail}
          alt=""
          width={80}
          height={80}
          className="size-20 shrink-0 rounded-xl object-cover outline-1 -outline-offset-1 outline-ink/10"
        />
      ) : (
        <div className="flex size-20 shrink-0 items-center justify-center rounded-xl bg-ink/10 font-mono text-[11px] uppercase text-ink/45">
          {media.siteName || PLATFORM_LABEL[media.platform]}
        </div>
      )}
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="platform-badge">{media.siteName || PLATFORM_LABEL[media.platform]}</span>
          <span className="font-mono text-[10px] text-ink/45">
            {media.durationSec > 0 ? `${formatDuration(media.durationSec)} · ` : ""}
            {selected?.sizeBytes ? sizeLabel(selected.sizeBytes, Boolean(selected.sizeExact)) : ""}
          </span>
          {savedBefore && (
            <span className="rounded-full bg-ink/10 px-2 py-0.5 font-mono text-[9px] text-ink/70">
              Saved ({savedBefore})
            </span>
          )}
        </div>
        <h2 className="mt-2 font-display text-[20px] leading-[1.05] tracking-tight text-ink text-balance">
          {media.title}
        </h2>
        {media.author && <div className="mt-1 text-[12px] text-ink/55">{media.author}</div>}
      </div>
    </div>
  );
}

function PendingBody({ url }: { url: string }) {
  let host = url;
  try {
    host = new URL(url).hostname.replace(/^www\./, "");
  } catch {
    /* keep raw */
  }
  return (
    <div className="py-6">
      <div className="mt-2 flex gap-4">
        <div className="size-20 shrink-0 animate-pulse rounded-xl bg-ink/10" />
        <div className="flex-1 space-y-2 pt-1">
          <div className="h-3 w-24 animate-pulse rounded bg-ink/10" />
          <div className="h-5 w-4/5 animate-pulse rounded bg-ink/10" />
          <div className="h-3 w-1/2 animate-pulse rounded bg-ink/10" />
        </div>
      </div>
      <div className="mt-6 flex items-center justify-between eyebrow">
        <span>Reading {host}</span>
      </div>
      <div className="mt-2 h-[3px] w-full overflow-hidden rounded-full bg-ink/10">
        <div className="h-full animate-rule-fill rounded-full bg-ink" />
      </div>
    </div>
  );
}

function SavedBody({
  media,
  fileName,
  itemId,
  onClose,
}: {
  media: MediaInfo;
  fileName: string;
  itemId: string;
  onClose: () => void;
}) {
  const ask = useServerFn(suggestName);
  const [description, setDescription] = useState("");
  const [title, setTitle] = useState(media.title);
  const [name, setName] = useState(fileName);
  const [tags, setTags] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ext = fileName.split(".").pop() ?? "mp4";

  const generate = async () => {
    setBusy(true);
    setError(null);
    try {
      const out = await ask({
        data: {
          title: title.trim() || media.title,
          description: description.trim(),
          kind: ext === "mp3" || ext === "m4a" ? "audio" : "video",
          ext,
        },
      });
      setName(out.fileName);
      setTags(out.tags);
      updateLibraryItem(itemId, { fileName: out.fileName, tags: out.tags });
    } catch (e) {
      setError((e as Error).message || "Couldn't name that file.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="pt-4">
      <span className="eyebrow">Saved</span>
      <div className="mt-3 flex gap-4">
        {media.thumbnail ? (
          <img
            src={media.thumbnail}
            alt=""
            width={80}
            height={80}
            className="size-20 shrink-0 rounded-xl object-cover"
          />
        ) : (
          <div className="flex size-20 shrink-0 items-center justify-center rounded-xl bg-ink/10 font-mono text-[10px] uppercase text-ink/50">
            {ext}
          </div>
        )}
        <div className="min-w-0">
          <h2 className="font-display text-[20px] leading-[1.05] tracking-tight text-ink text-balance">
            {media.title}
          </h2>
          <div
            className="mt-2 truncate font-mono text-[11px] text-ink/50"
            data-testid="saved-filename"
          >
            {name}
          </div>
          <div className="mt-1 text-[12px] text-ink/55">Saved to your device's Downloads.</div>
        </div>
      </div>

      {/* Maglev 21-Source Subtitle Lookup */}
      <SubtitlePanel defaultTitle={media.title} />

      <div className="mt-4 border-t border-line/15 pt-4">
        <div className="eyebrow">Name it with AI</div>
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          aria-label="Video title"
          placeholder="Title"
          className="mt-2 w-full rounded-xl border border-line/20 bg-card/60 px-3 py-2 text-[13px] text-ink placeholder:text-ink/30 focus:border-ink/40 focus:outline-none"
        />
        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          aria-label="Video description"
          placeholder="Paste the description — Eva turns it into a clear file name and search tags."
          rows={2}
          className="mt-2 w-full resize-none rounded-xl border border-line/20 bg-card/60 px-3 py-2 text-[13px] leading-relaxed text-ink placeholder:text-ink/30 focus:border-ink/40 focus:outline-none"
        />
        <button
          onClick={generate}
          disabled={busy}
          data-testid="suggest-name"
          className="mt-2 w-full rounded-full border border-ink/25 px-4 py-2.5 font-display text-[13px] tracking-tight text-ink disabled:opacity-60"
        >
          {busy ? "Thinking…" : "Suggest name & tags"}
        </button>
        {error && <p className="mt-2 text-[12px] text-ink/60">{error}</p>}
        {tags.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-1.5" data-testid="ai-tags">
            {tags.map((t) => (
              <span
                key={t}
                className="rounded-full bg-ink/[0.06] px-2.5 py-1 font-mono text-[10px] text-ink/65"
              >
                {t}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="mt-5 h-[3px] w-full rounded-full bg-accent" />
      <button
        onClick={onClose}
        className="mt-4 w-full rounded-full bg-ink px-4 py-3.5 font-display text-[15px] tracking-tight text-paper active:scale-[0.99]"
      >
        Done
      </button>
    </div>
  );
}

function ErrorBody({
  title,
  message,
  url,
  onRetry,
  onClose,
}: {
  title: string;
  message: string;
  url: string;
  onRetry: () => void;
  onClose: () => void;
}) {
  return (
    <div className="pt-4">
      <span className="eyebrow">Couldn't finish</span>
      <h2 className="mt-2 font-display text-[20px] leading-[1.05] tracking-tight text-ink">
        {title}
      </h2>
      <p className="mt-2 text-[13px] leading-relaxed text-ink/65">{message}</p>
      <p className="mt-2 font-mono text-[10px] text-ink/40">
        Private, removed, geo-blocked or DRM-protected media can't be saved.
      </p>
      <div className="mt-5 flex gap-2">
        <button
          onClick={onClose}
          className="flex-1 rounded-full border border-line/20 px-4 py-3 text-[13px] font-medium text-ink/70"
        >
          Close
        </button>
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="flex-1 rounded-full border border-line/20 px-4 py-3 text-center text-[13px] font-medium text-ink/70"
        >
          Open page
        </a>
        <button
          onClick={onRetry}
          className="flex-1 rounded-full bg-ink px-4 py-3 font-display text-[14px] text-paper"
        >
          Try again
        </button>
      </div>
    </div>
  );
}
