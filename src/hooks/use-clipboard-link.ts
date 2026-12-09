import { useCallback, useEffect, useRef, useState } from "react";
import { extractUrl } from "@/lib/media";
import {
  hasNativeHttp,
  onNativeClipboardUrl,
  readNativeClipboard,
} from "@/lib/androidNative";

/**
 * Monitors the system clipboard for a supported video/audio link.
 *
 * Inside the Android APK, uses MainActivity's focused ClipboardManager bridge
 * plus events fired when tapping the Floating Bubble overlay.
 * In web browsers, falls back to navigator.clipboard.readText().
 */
export function useClipboardLink() {
  const [clipboardUrl, setClipboardUrl] = useState<string | null>(null);
  const surfacedRef = useRef<string | null>(null);
  const dismissedRef = useRef<string | null>(null);

  const surfaceUrl = useCallback((rawText: string, force = false) => {
    const url = extractUrl(rawText);
    if (!url) return;
    if (force) {
      dismissedRef.current = null;
    }
    if (force || (url !== surfacedRef.current && url !== dismissedRef.current)) {
      surfacedRef.current = url;
      setClipboardUrl(url);
    }
  }, []);

  const check = useCallback(async () => {
    if (typeof document === "undefined" || document.visibilityState !== "visible") {
      return;
    }

    if (hasNativeHttp()) {
      const nativeText = readNativeClipboard();
      if (nativeText) {
        surfaceUrl(nativeText, false);
        return;
      }
    }

    if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
      return;
    }

    try {
      const text = await navigator.clipboard.readText();
      surfaceUrl(text, false);
    } catch {
      // NotAllowedError on iOS < 17 or when permission is denied — ignore silently.
    }
  }, [surfaceUrl]);

  useEffect(() => {
    void check();

    const unsubNative = onNativeClipboardUrl((url, fromBubble) => {
      surfaceUrl(url, fromBubble);
    });

    const onVisibility = () => {
      if (document.visibilityState === "visible") void check();
    };
    const onFocus = () => void check();

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);

    return () => {
      unsubNative();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onFocus);
    };
  }, [check, surfaceUrl]);

  /** Remember the dismissed URL so closing the sheet doesn't re-open it until a new URL is copied. */
  const clearClipboardUrl = useCallback(() => {
    if (surfacedRef.current) dismissedRef.current = surfacedRef.current;
    surfacedRef.current = null;
    setClipboardUrl(null);
  }, []);

  return { clipboardUrl, clearClipboardUrl };
}
