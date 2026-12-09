import { useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import {
  downloadMediaSubtitle,
  searchMediaSubtitles,
  type SubtitleSearchItem,
} from "@/lib/subtitle.functions";
import { readPrefs } from "@/lib/library";

interface Props {
  defaultTitle: string;
}

const SUBTITLE_LANGS = [
  { code: "en", label: "English" },
  { code: "es", label: "Spanish" },
  { code: "fr", label: "French" },
  { code: "de", label: "German" },
  { code: "pt-BR", label: "Portuguese (BR)" },
  { code: "it", label: "Italian" },
  { code: "ja", label: "Japanese" },
  { code: "ko", label: "Korean" },
  { code: "ar", label: "Arabic" },
  { code: "hi", label: "Hindi" },
  { code: "ru", label: "Russian" },
  { code: "zh-CN", label: "Chinese" },
];

const GROUP_LABEL: Record<SubtitleSearchItem["group"], string> = {
  fits: "Fits this release",
  probably: "Probable match",
  maybe: "Other results",
};

function saveTextFile(text: string, fileName: string) {
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const href = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = href;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

export function SubtitlePanel({ defaultTitle }: Props) {
  const searchFn = useServerFn(searchMediaSubtitles);
  const downloadFn = useServerFn(downloadMediaSubtitle);

  const [queryText, setQueryText] = useState(defaultTitle);
  const [lang, setLang] = useState(() => readPrefs().subtitleLang || "en");
  const [searching, setSearching] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [results, setResults] = useState<SubtitleSearchItem[] | null>(null);
  const [stats, setStats] = useState<{ checked: number; hits: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedSub, setSavedSub] = useState<string | null>(null);

  const runSearch = async () => {
    const clean = queryText.trim();
    if (!clean) return;
    setSearching(true);
    setError(null);
    setSavedSub(null);
    try {
      const res = await searchFn({
        data: {
          fileName: `${defaultTitle}.mp4`,
          searchName: clean,
          languages: [lang, "en"],
        },
      });
      setResults(res.items);
      setStats({ checked: res.sourcesChecked, hits: res.sourcesWithHits });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Subtitle search failed.");
    } finally {
      setSearching(false);
    }
  };

  const handleDownload = async (item: SubtitleSearchItem) => {
    const key = `${item.providerId}:${item.id}`;
    setDownloadingId(key);
    setError(null);
    try {
      const prepared = await downloadFn({
        data: {
          providerId: item.providerId,
          id: item.id,
          language: item.language,
          releaseName: item.releaseName,
          fileName: `${defaultTitle}.mp4`,
          hearingImpaired: item.hearingImpaired,
        },
      });
      saveTextFile(prepared.text, prepared.suggestedName);
      setSavedSub(prepared.suggestedName);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't download subtitle.");
    } finally {
      setDownloadingId(null);
    }
  };

  return (
    <div className="mt-4 border-t border-line/15 pt-4">
      <div className="flex items-center justify-between">
        <span className="eyebrow">Maglev Subtitles (21 sources)</span>
        {stats && (
          <span className="font-mono text-[10px] text-ink/45">
            {stats.hits}/{stats.checked} sources
          </span>
        )}
      </div>

      <div className="mt-2 flex gap-2">
        <input
          value={queryText}
          onChange={(e) => setQueryText(e.target.value)}
          placeholder="Movie, show S01E01, or video title…"
          aria-label="Subtitle search query"
          className="min-w-0 flex-1 rounded-xl border border-line/20 bg-card/70 px-3 py-2 text-[12px] text-ink placeholder:text-ink/35 focus:border-ink/40 focus:outline-none"
        />
        <select
          value={lang}
          onChange={(e) => setLang(e.target.value)}
          aria-label="Subtitle language"
          className="rounded-xl border border-line/20 bg-card/70 px-2.5 py-2 font-mono text-[11px] text-ink focus:border-ink/40 focus:outline-none"
        >
          {SUBTITLE_LANGS.map((l) => (
            <option key={l.code} value={l.code}>
              {l.label}
            </option>
          ))}
        </select>
      </div>

      <button
        type="button"
        onClick={runSearch}
        disabled={searching || !queryText.trim()}
        className="mt-2 w-full rounded-full border border-ink/25 px-4 py-2 font-display text-[12px] tracking-tight text-ink hover:bg-ink/5 disabled:opacity-50"
      >
        {searching ? "Searching subtitle providers…" : "Find subtitles"}
      </button>

      {error && <p className="mt-2 font-mono text-[11px] text-destructive">{error}</p>}
      {savedSub && <p className="mt-2 font-mono text-[11px] text-ink">Saved {savedSub}</p>}

      {results && results.length === 0 && !searching && (
        <p className="mt-2 font-mono text-[11px] text-ink/50">
          No matching subtitles found. Try a shorter title or add S01E01.
        </p>
      )}

      {results && results.length > 0 && (
        <ul className="mt-3 max-h-44 divide-y divide-line/10 overflow-y-auto rounded-xl border border-line/15 bg-card/40 px-2">
          {results.slice(0, 12).map((item) => {
            const key = `${item.providerId}:${item.id}`;
            const busy = downloadingId === key;
            return (
              <li key={key} className="flex items-center justify-between gap-2 py-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12px] font-medium text-ink">
                    {item.releaseName}
                  </div>
                  <div className="font-mono text-[10px] text-ink/45">
                    {item.providerName} · {item.languageLabel}
                    {item.hearingImpaired ? " · HI" : ""}
                    {" · "}
                    {GROUP_LABEL[item.group]}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleDownload(item)}
                  className="shrink-0 rounded-full bg-ink px-3 py-1 font-mono text-[10px] text-paper disabled:opacity-50"
                >
                  {busy ? "Saving…" : item.format?.toUpperCase() || "SRT"}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
