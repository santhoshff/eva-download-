import type { FormatKind, Platform } from "./media";
import { linkKey } from "./maglev/videoHosts";

export interface LibraryItem {
  id: string;
  url: string;
  title: string;
  thumbnail: string;
  platform: Platform;
  kind: FormatKind | "photo";
  formatLabel: string;
  durationSec: number;
  sizeBytes?: number | undefined;
  fileName: string;
  savedAt: number;
  demo: boolean;
  tags?: string[] | undefined;
}

export type ThemeMode = "paper" | "oled" | "dim";
export type AccentTone = "orange" | "lime" | "cyan" | "violet";

export interface EvaPrefs {
  theme: ThemeMode;
  accent: AccentTone;
  subtitleLang: string;
  autoClipboard: boolean;
}

const KEY = "eva.library.v1";
const EVENT = "eva:library";
const PREFS_KEY = "eva.prefs.v1";
const PREFS_EVENT = "eva:prefs";

const DEFAULT_PREFS: EvaPrefs = {
  theme: "paper",
  accent: "orange",
  subtitleLang: "en",
  autoClipboard: true,
};

export function readLibrary(): LibraryItem[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as LibraryItem[]) : [];
  } catch {
    return [];
  }
}

function write(items: LibraryItem[]) {
  window.localStorage.setItem(KEY, JSON.stringify(items.slice(0, 500)));
  window.dispatchEvent(new Event(EVENT));
}

export function addToLibrary(item: Omit<LibraryItem, "id" | "savedAt">): LibraryItem {
  const full: LibraryItem = { ...item, id: crypto.randomUUID(), savedAt: Date.now() };
  write([full, ...readLibrary()]);
  return full;
}

export function updateLibraryItem(id: string, patch: Partial<Omit<LibraryItem, "id">>) {
  write(readLibrary().map((i) => (i.id === id ? { ...i, ...patch } : i)));
}

export function removeFromLibrary(id: string) {
  write(readLibrary().filter((i) => i.id !== id));
}

export function clearLibrary() {
  write([]);
}

export function findSavedByUrl(
  url: string,
  items: readonly LibraryItem[] = readLibrary(),
): LibraryItem | null {
  const k = linkKey(url);
  if (!k) return null;
  return items.find((i) => linkKey(i.url) === k) ?? null;
}

export function exportBackupJson(): string {
  return JSON.stringify(
    {
      version: 1,
      app: "eva-download",
      exportedAt: new Date().toISOString(),
      prefs: readPrefs(),
      library: readLibrary(),
    },
    null,
    2,
  );
}

export function importBackupJson(raw: string): { imported: number } {
  const parsed = JSON.parse(raw) as { library?: unknown; prefs?: unknown };
  const incoming = Array.isArray(parsed?.library) ? (parsed.library as LibraryItem[]) : [];
  const existing = readLibrary();
  const seen = new Set(existing.map((i) => i.id));
  const merged = [...existing];
  let imported = 0;
  for (const item of incoming) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.url !== "string" ||
      typeof item.title !== "string"
    )
      continue;
    const id = typeof item.id === "string" && item.id ? item.id : crypto.randomUUID();
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push({ ...item, id });
    imported++;
  }
  merged.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  write(merged);
  if (parsed?.prefs && typeof parsed.prefs === "object") {
    writePrefs({ ...readPrefs(), ...(parsed.prefs as Partial<EvaPrefs>) });
  }
  return { imported };
}

export function subscribeLibrary(cb: () => void) {
  if (typeof window === "undefined") return () => {};
  try {
    window.addEventListener(EVENT, cb);
    window.addEventListener("storage", cb);
    return () => {
      try {
        window.removeEventListener(EVENT, cb);
        window.removeEventListener("storage", cb);
      } catch {
        // ignore listener cleanup errors
      }
    };
  } catch {
    return () => {};
  }
}

export function readPrefs(): EvaPrefs {
  if (typeof window === "undefined") return DEFAULT_PREFS;
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    if (!raw) return DEFAULT_PREFS;
    return { ...DEFAULT_PREFS, ...(JSON.parse(raw) as Partial<EvaPrefs>) };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function writePrefs(next: EvaPrefs) {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(PREFS_KEY, JSON.stringify(next));
  applyThemeToDocument(next);
  window.dispatchEvent(new Event(PREFS_EVENT));
}

export function subscribePrefs(cb: () => void) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(PREFS_EVENT, cb);
  window.addEventListener("storage", cb);
  return () => {
    window.removeEventListener(PREFS_EVENT, cb);
    window.removeEventListener("storage", cb);
  };
}

export function applyThemeToDocument(prefs: EvaPrefs) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset["theme"] = prefs.theme;
  root.dataset["accent"] = prefs.accent;
  if (prefs.theme === "oled" || prefs.theme === "dim") {
    root.classList.add("dark");
  } else {
    root.classList.remove("dark");
  }
}
