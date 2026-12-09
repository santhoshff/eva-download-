const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

export function formatBytes(bytes?: number | null): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 1) return "0 B";
  let i = Math.min(
    Math.max(Math.floor(Math.log(bytes) / Math.log(1024)), 0),
    BYTE_UNITS.length - 1,
  );
  let val = bytes / Math.pow(1024, i);
  if (val >= 1023.5 && i < BYTE_UNITS.length - 1) {
    i += 1;
    val /= 1024;
  }
  const unit = BYTE_UNITS[i] ?? "B";
  return `${val.toFixed(i === 0 || val >= 99.95 ? 0 : 1)} ${unit}`;
}

export function sizeLabel(bytes?: number | null, exact = false): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 1) return "—";
  return `${exact ? "" : "~"}${formatBytes(bytes)}`;
}

export function formatSpeed(bytesPerSec: number): string {
  const b =
    typeof bytesPerSec === "number" && Number.isFinite(bytesPerSec) && bytesPerSec >= 1
      ? bytesPerSec
      : 0;
  let i = 0;
  let val = b;
  while (i < BYTE_UNITS.length - 1 && Number(val.toFixed(0)) >= 1000) {
    i += 1;
    val /= 1024;
  }
  if (i === 0) return `${Math.round(val)} B/s`;
  const two = val.toFixed(2);
  const one = val.toFixed(1);
  const shown = Number(two) < 10 ? two : Number(one) < 100 ? one : val.toFixed(0);
  const unit = BYTE_UNITS[i] ?? "B";
  return `${shown} ${unit}/s`;
}

export function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "—";
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m < 60) return `${m}m ${s}s`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `${h}h ${remM}m`;
}

export function formatDuration(sec?: number | null): string {
  if (typeof sec !== "number" || !Number.isFinite(sec) || sec <= 0) return "0:00";
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`
    : `${m}:${String(r).padStart(2, "0")}`;
}
