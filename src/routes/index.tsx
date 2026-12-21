import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type FormEvent,
} from "react";
import { z } from "zod";
import { DownloadSheet } from "@/components/DownloadSheet";
import { BatchSheet } from "@/components/BatchSheet";
import { SubtitlePanel } from "@/components/SubtitlePanel";
import { BrandMark } from "@/components/BrandMark";
import { getExtractorStatus } from "@/lib/extractor.functions";
import {
  exportBackupJson,
  importBackupJson,
  readLibrary,
  readPrefs,
  removeFromLibrary,
  subscribeLibrary,
  subscribePrefs,
  writePrefs,
  type AccentTone,
  type EvaPrefs,
  type LibraryItem,
  type ThemeMode,
} from "@/lib/library";
import { PLATFORM_LABEL, extractUrl, formatDuration } from "@/lib/media";
import { recognisedLink, cleanShareUrl } from "@/lib/maglev/videoHosts";
import { extractLinks } from "@/lib/maglev/linkBatch";
import {
  canDrawOverlays,
  getAndroidSdkInt,
  hasFloatingBubbleSupport,
  hasNativeHttp,
  isFloatingBubbleActive,
  readNativeClipboard,
  startFloatingBubble,
  stopFloatingBubble,
} from "@/lib/androidNative";
import { useClipboardLink } from "@/hooks/use-clipboard-link";

const searchSchema = z.object({
  url: z.string().optional(),
  text: z.string().optional(),
  title: z.string().optional(),
});

export const Route = createFileRoute("/")({
  validateSearch: searchSchema,
  head: () => ({
    meta: [
      { title: "Eva Download — share a link, save the file" },
      {
        name: "description",
        content:
          "Share a video, photo post, playlist or stream from YouTube, Instagram, TikTok, X, Bluesky, Reddit and more to Eva, pick a format, and save it.",
      },
      { property: "og:title", content: "Eva Download" },
      {
        property: "og:description",
        content: "Share a link, pick a format, save it to your device.",
      },
    ],
  }),
  component: Home,
});

const EMPTY: LibraryItem[] = [];
let cache: LibraryItem[] = EMPTY;
let cacheRaw = "";
function snapshotLibrary() {
  try {
    const raw =
      typeof window === "undefined" ? "" : (window.localStorage?.getItem("eva.library.v1") ?? "");
    if (raw !== cacheRaw) {
      cacheRaw = raw;
      cache = readLibrary();
    }
    return cache;
  } catch {
    return EMPTY;
  }
}

const SERVER_PREFS: EvaPrefs = {
  theme: "paper",
  accent: "orange",
  subtitleLang: "en",
  autoClipboard: true,
};
let prefsCache: EvaPrefs = SERVER_PREFS;
let prefsRaw = "";
function snapshotPrefs() {
  try {
    const raw =
      typeof window === "undefined" ? "" : (window.localStorage?.getItem("eva.prefs.v1") ?? "");
    if (raw !== prefsRaw) {
      prefsRaw = raw;
      prefsCache = readPrefs();
    }
    return prefsCache;
  } catch {
    return SERVER_PREFS;
  }
}

function Home() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const [active, setActive] = useState<string | null>(null);
  const [batchText, setBatchText] = useState<string | null>(null);
  const [showSubtitlesTool, setShowSubtitlesTool] = useState(false);
  const [showThemeBar, setShowThemeBar] = useState(false);

  const [input, setInput] = useState("");
  const [invalid, setInvalid] = useState(false);

  const [libQuery, setLibQuery] = useState("");
  const [libFilter, setLibFilter] = useState<"all" | "video" | "audio" | "photo">("all");
  const [backupMsg, setBackupMsg] = useState<string | null>(null);
  const [isNativeApk, setIsNativeApk] = useState(false);
  const [canBubble, setCanBubble] = useState(false);
  const [bubbleOn, setBubbleOn] = useState(false);
  const [bubbleHint, setBubbleHint] = useState<string | null>(null);
  const [androidSdk, setAndroidSdk] = useState(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const native = hasNativeHttp();
    setIsNativeApk(native);
    if (native) {
      setCanBubble(hasFloatingBubbleSupport());
      setBubbleOn(isFloatingBubbleActive());
      setAndroidSdk(getAndroidSdkInt());
    }
    const syncBubble = () => {
      if (hasNativeHttp()) {
        setBubbleOn(isFloatingBubbleActive());
        if (canDrawOverlays()) {
          setBubbleHint((prev) =>
            prev?.includes("Display over other apps")
              ? "Overlay allowed — tap Enable to float the round icon."
              : prev,
          );
        }
      }
    };
    window.addEventListener("focus", syncBubble);
    return () => window.removeEventListener("focus", syncBubble);
  }, []);

  const toggleBubble = () => {
    if (!hasFloatingBubbleSupport()) return;
    if (bubbleOn) {
      stopFloatingBubble();
      setBubbleOn(false);
      setBubbleHint("Floating round icon turned off.");
      return;
    }
    const res = startFloatingBubble();
    if (res === "needs_overlay_permission") {
      setBubbleHint('Allow "Display over other apps" in Settings, then return and tap Enable.');
      setBubbleOn(false);
    } else if (res === "started") {
      setBubbleOn(true);
      setBubbleHint(
        androidSdk > 0 && androidSdk < 29
          ? "Round icon active — pulses automatically whenever you copy a link."
          : "Round icon active over other apps — copy any link, then tap the floating circle.",
      );
    } else {
      setBubbleHint("Update to the latest Eva APK to enable the floating bubble.");
    }
  };

  const library = useSyncExternalStore(subscribeLibrary, snapshotLibrary, () => EMPTY);
  const prefs = useSyncExternalStore(subscribePrefs, snapshotPrefs, () => SERVER_PREFS);
  const { clipboardUrl, clearClipboardUrl } = useClipboardLink();

  const fetchStatus = useServerFn(getExtractorStatus);
  const status = useQuery({
    queryKey: ["extractor-status"],
    queryFn: () => fetchStatus(),
    staleTime: Infinity,
  });

  // Web Share Target lands here with ?url / ?text / ?title.
  useEffect(() => {
    const rawShared = search.text || search.url || search.title || "";
    const found = extractLinks(rawShared);
    if (found.length >= 2) {
      setBatchText(rawShared);
      navigate({ to: "/", search: {}, replace: true });
      return;
    }
    const shared = extractUrl(search.url) ?? extractUrl(search.text) ?? extractUrl(search.title);
    if (shared) {
      setActive(cleanShareUrl(shared));
      navigate({ to: "/", search: {}, replace: true });
    }
  }, [search.url, search.text, search.title, navigate]);

  // Auto-open the sheet when a supported link is detected in the clipboard.
  useEffect(() => {
    if (prefs.autoClipboard && clipboardUrl && !active && !batchText) {
      setActive(cleanShareUrl(clipboardUrl));
    }
  }, [clipboardUrl, active, batchText, prefs.autoClipboard]);

  const detectedLinks = useMemo(() => extractLinks(input), [input]);
  const liveLabel = useMemo(() => {
    if (detectedLinks.length > 1) return `${detectedLinks.length} links detected — Batch ready`;
    return recognisedLink(input);
  }, [input, detectedLinks.length]);

  const open = (raw: string) => {
    const found = extractLinks(raw);
    if (found.length >= 2) {
      setInvalid(false);
      setBatchText(raw);
      return;
    }
    const url = extractUrl(raw);
    if (!url) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setActive(cleanShareUrl(url));
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    open(input);
  };

  const handleClose = useCallback(() => {
    setActive(null);
    clearClipboardUrl();
  }, [clearClipboardUrl]);

  const paste = async () => {
    try {
      const nativeText = isNativeApk ? readNativeClipboard() : "";
      const text = nativeText || (await navigator.clipboard.readText());
      setInput(text);
      open(text);
    } catch {
      setInvalid(true);
    }
  };

  const filteredLibrary = useMemo(() => {
    const q = libQuery.trim().toLowerCase();
    return library.filter((item) => {
      if (libFilter !== "all" && item.kind !== libFilter) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.fileName.toLowerCase().includes(q) ||
        PLATFORM_LABEL[item.platform].toLowerCase().includes(q) ||
        (item.tags ?? []).some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [library, libQuery, libFilter]);

  const exportBackup = () => {
    const json = exportBackupJson();
    const blob = new Blob([json], { type: "application/json" });
    const href = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = href;
    a.download = `eva-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 10_000);
    setBackupMsg(`Exported ${library.length} items`);
  };

  const importBackup = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const { imported } = importBackupJson(text);
      setBackupMsg(`Restored ${imported} new ${imported === 1 ? "item" : "items"}`);
    } catch {
      setBackupMsg("Invalid backup file");
    } finally {
      e.target.value = "";
    }
  };

  return (
    <main className="mx-auto min-h-dvh max-w-[430px] px-5 pb-12 pt-[max(1.25rem,env(safe-area-inset-top))]">
      <header className="flex items-center justify-between">
        <BrandMark compact />
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => setShowThemeBar((v) => !v)}
            className="eyebrow hover:text-ink"
          >
            Theme
          </button>
          <Link to="/about" className="eyebrow hover:text-ink">
            About
          </Link>
        </div>
      </header>

      {showThemeBar && (
        <section className="mt-4 rounded-2xl border border-line/15 bg-card/70 p-3 animate-fade-in">
          <div className="flex items-center justify-between">
            <span className="eyebrow">Surface</span>
            <div className="flex gap-1">
              {(["paper", "oled", "dim"] as ThemeMode[]).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => writePrefs({ ...prefs, theme: t })}
                  className={
                    "rounded-full px-2.5 py-1 font-mono text-[10px] uppercase transition-colors " +
                    (prefs.theme === t ? "bg-ink text-paper" : "border border-line/20 text-ink/65")
                  }
                >
                  {t}
                </button>
              ))}
            </div>
          </div>
          <div className="mt-2.5 flex items-center justify-between">
            <span className="eyebrow">Accent</span>
            <div className="flex gap-1.5">
              {(
                [
                  { id: "orange", dot: "bg-[#f97316]" },
                  { id: "lime", dot: "bg-[#ccff00]" },
                  { id: "cyan", dot: "bg-[#00e5ff]" },
                  { id: "violet", dot: "bg-[#a855f7]" },
                ] as { id: AccentTone; dot: string }[]
              ).map((a) => (
                <button
                  key={a.id}
                  type="button"
                  aria-label={`Accent ${a.id}`}
                  onClick={() => writePrefs({ ...prefs, accent: a.id })}
                  className={
                    "flex items-center gap-1 rounded-full px-2 py-1 font-mono text-[10px] capitalize " +
                    (prefs.accent === a.id
                      ? "border border-ink text-ink"
                      : "border border-line/15 text-ink/55")
                  }
                >
                  <span className={`size-2 rounded-full ${a.dot}`} />
                  {a.id}
                </button>
              ))}
            </div>
          </div>
        </section>
      )}

      <section className="mt-8">
        <div className="flex items-center justify-between">
          <div className="eyebrow">Paste a link</div>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => setBatchText(input)}
              className="eyebrow hover:text-ink"
            >
              Batch
            </button>
            <button
              type="button"
              onClick={() => setShowSubtitlesTool((v) => !v)}
              className="eyebrow hover:text-ink"
            >
              Subtitles
            </button>
          </div>
        </div>

        <form
          onSubmit={submit}
          className="mt-2 flex items-center gap-2 rounded-full border border-line/20 bg-card/60 px-4 py-2 focus-within:border-ink/40"
        >
          <input
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              setInvalid(false);
            }}
            placeholder="YouTube, IG, TikTok, X, Bluesky, .m3u8…"
            inputMode="url"
            autoComplete="off"
            aria-label="Media link"
            className="min-w-0 flex-1 bg-transparent py-1 font-mono text-[13px] text-ink placeholder:text-ink/30 focus:outline-none"
          />
          {input ? (
            <button
              type="submit"
              className="rounded-full bg-accent px-3 py-1.5 font-display text-[11px] text-on-accent"
            >
              {detectedLinks.length > 1 ? `Batch (${detectedLinks.length})` : "Go"}
            </button>
          ) : (
            <button type="button" onClick={paste} className="eyebrow py-1.5 hover:text-ink">
              Paste
            </button>
          )}
        </form>
        <p
          className={"mt-2 font-mono text-[10px] " + (invalid ? "text-destructive" : "text-ink/45")}
        >
          {invalid
            ? "That doesn't look like a supported HTTP(S) link."
            : liveLabel || "Videos · Photos · Playlists · HLS/DASH · 18+ sites"}
        </p>

        {isNativeApk && canBubble && (
          <div className="mt-3 flex items-center justify-between gap-3 rounded-2xl border border-line/15 bg-card/60 px-3.5 py-2.5">
            <div className="min-w-0 flex-1">
              <div className="font-mono text-[11px] font-semibold text-ink">
                Floating Quick Bubble
              </div>
              <p className="mt-0.5 font-mono text-[10px] leading-snug text-ink/55">
                {bubbleHint ??
                  (bubbleOn
                    ? androidSdk > 0 && androidSdk < 29
                      ? "Active over other apps — detects copied links automatically."
                      : "Active over other apps — copy any link and tap the round Eva icon."
                    : canDrawOverlays()
                      ? "Show a small round Eva icon over YouTube, IG, TikTok & browsers."
                      : "Enable to float a small round Eva icon over other apps.")}
              </p>
            </div>
            <button
              type="button"
              onClick={toggleBubble}
              className={
                "shrink-0 rounded-full px-3 py-1.5 font-mono text-[10px] font-semibold uppercase tracking-wide transition-colors " +
                (bubbleOn
                  ? "bg-accent text-on-accent"
                  : "border border-line/25 bg-ink/5 text-ink hover:bg-ink/10")
              }
            >
              {bubbleOn ? "On" : "Enable"}
            </button>
          </div>
        )}
      </section>

      {showSubtitlesTool && (
        <section className="mt-5 rounded-2xl border border-line/15 bg-card/50 px-4 pb-4 pt-1">
          <SubtitlePanel defaultTitle={library[0]?.title || "Movie or Show"} />
        </section>
      )}

      <section className="mt-8">
        <div className="flex items-center justify-between">
          <div className="eyebrow">Library</div>
          <div className="eyebrow">{library.length ? `${library.length} saved` : ""}</div>
        </div>

        {library.length > 0 && (
          <div className="mt-3 space-y-2">
            <input
              value={libQuery}
              onChange={(e) => setLibQuery(e.target.value)}
              placeholder="Search saved files, tags, platforms…"
              aria-label="Search library"
              className="w-full rounded-xl border border-line/15 bg-card/50 px-3 py-1.5 font-mono text-[11px] text-ink placeholder:text-ink/35 focus:border-ink/35 focus:outline-none"
            />
            <div className="flex items-center justify-between gap-2">
              <div className="flex gap-1">
                {(["all", "video", "audio", "photo"] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setLibFilter(k)}
                    className={
                      "rounded-full px-2.5 py-1 font-mono text-[10px] capitalize transition-colors " +
                      (libFilter === k ? "bg-ink text-paper" : "border border-line/15 text-ink/55")
                    }
                  >
                    {k}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-2">
                <button type="button" onClick={exportBackup} className="eyebrow hover:text-ink">
                  Export
                </button>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="eyebrow hover:text-ink"
                >
                  Import
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="application/json,.json"
                  onChange={importBackup}
                  className="hidden"
                />
              </div>
            </div>
            {backupMsg && <p className="font-mono text-[10px] text-ink/55">{backupMsg}</p>}
          </div>
        )}

        {library.length === 0 ? (
          <div className="mt-3 rounded-2xl border border-dashed border-line/20 px-5 py-8">
            <p className="font-display text-[18px] leading-tight text-ink">Nothing saved yet.</p>
            <p className="mt-2 text-[13px] leading-relaxed text-ink/55">
              Share a video, photo post, or playlist to Eva from any app, or paste links above.
              Everything you save stays on this device.
            </p>
            <div className="mt-4">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="rounded-full border border-line/20 px-3 py-1.5 font-mono text-[10px] text-ink/70 hover:text-ink"
              >
                Restore backup JSON
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="application/json,.json"
                onChange={importBackup}
                className="hidden"
              />
            </div>
          </div>
        ) : filteredLibrary.length === 0 ? (
          <p className="mt-4 font-mono text-[11px] text-ink/45">
            No saved items match that filter.
          </p>
        ) : (
          <ul className="mt-3 divide-y divide-line/10">
            {filteredLibrary.map((item) => (
              <li key={item.id} className="flex items-center gap-3 py-3">
                <button
                  onClick={() => setActive(item.url)}
                  className="flex min-w-0 flex-1 items-center gap-3 text-left"
                >
                  {item.thumbnail ? (
                    <img
                      src={item.thumbnail}
                      alt=""
                      width={44}
                      height={44}
                      loading="lazy"
                      className="size-11 shrink-0 rounded-lg object-cover outline-1 -outline-offset-1 outline-ink/10"
                    />
                  ) : (
                    <div className="flex size-11 shrink-0 items-center justify-center rounded-lg bg-ink/10 font-mono text-[9px] uppercase text-ink/50">
                      {item.kind}
                    </div>
                  )}
                  <div className="min-w-0">
                    <div className="truncate text-[13px] font-medium text-ink">{item.title}</div>
                    <div className="font-mono text-[10px] text-ink/45">
                      {item.kind === "audio" ? "Audio" : item.kind === "photo" ? "Photo" : "Video"}{" "}
                      · {item.formatLabel}
                      {item.durationSec > 0 ? ` · ${formatDuration(item.durationSec)}` : ""} ·{" "}
                      {PLATFORM_LABEL[item.platform]}
                    </div>
                    {item.tags && item.tags.length > 0 && (
                      <div className="mt-1 truncate font-mono text-[10px] text-ink/35">
                        {item.tags.slice(0, 4).join(" · ")}
                      </div>
                    )}
                  </div>
                </button>
                <button
                  onClick={() => removeFromLibrary(item.id)}
                  aria-label={`Remove ${item.title}`}
                  className="eyebrow px-1 py-2 hover:text-destructive"
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <footer className="mt-10 border-t border-line/10 pt-4">
        <p className="font-mono text-[10px] leading-relaxed text-ink/45">
          {isNativeApk
            ? "Android on-device engine active · saving to Downloads/Eva."
            : status.data?.connected
              ? "Dedicated yt-dlp extractor connected."
              : "Maglev multi-engine cloud extractor active."}{" "}
          <Link to="/about" className="underline underline-offset-2 hover:text-ink">
            How it works
          </Link>
        </p>
      </footer>

      {active && <DownloadSheet key={active} url={active} onClose={handleClose} />}
      {batchText !== null && (
        <BatchSheet
          initialText={batchText}
          onClose={() => setBatchText(null)}
          onOpenSingle={(url) => {
            setBatchText(null);
            setActive(url);
          }}
        />
      )}
    </main>
  );
}
