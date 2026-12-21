export const ANDROID_VR_UA =
  "com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip";
export const IOS_YT_UA =
  "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X)";
export const ANDROID_YT_UA =
  "com.google.android.youtube/21.03.36(Linux; U; Android 16; en_US; SM-S908E Build/TP1A.220624.014) gzip";
export const WEB_YT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export function extractYouTubeId(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.includes("youtu.be")) {
      return parsed.pathname.slice(1).split("?")[0]?.split("/")[0] || null;
    }
    if (parsed.pathname.includes("/shorts/")) {
      return parsed.pathname.split("/shorts/")[1]?.split("?")[0]?.split("/")[0] || null;
    }
    if (parsed.pathname.includes("/embed/")) {
      return parsed.pathname.split("/embed/")[1]?.split("?")[0]?.split("/")[0] || null;
    }
    if (parsed.pathname.includes("/live/")) {
      return parsed.pathname.split("/live/")[1]?.split("?")[0]?.split("/")[0] || null;
    }
    if (parsed.searchParams.has("v")) {
      return parsed.searchParams.get("v");
    }
  } catch {
    // ignore
  }
  const match = url.match(
    /(?:youtu\.be\/|watch\?v=|shorts\/|embed\/|live\/)([a-zA-Z0-9_-]{6,12})/i,
  );
  return match && match[1] ? match[1] : null;
}

export function getGoogleVideoHeaders(
  directUrl: string,
  range?: string | null,
): Record<string, string> {
  let client = "";
  try {
    client = new URL(directUrl).searchParams.get("c") || "";
  } catch {
    // ignore
  }
  const headers: Record<string, string> = { Accept: "*/*" };
  if (client === "IOS") {
    headers["User-Agent"] = IOS_YT_UA;
  } else if (client === "ANDROID_VR") {
    headers["User-Agent"] = ANDROID_VR_UA;
  } else if (client === "ANDROID") {
    headers["User-Agent"] = ANDROID_YT_UA;
  } else {
    headers["User-Agent"] = WEB_YT_UA;
    if (directUrl.includes("googlevideo.com")) {
      headers["Origin"] = "https://www.youtube.com";
      headers["Referer"] = "https://www.youtube.com/";
    }
  }
  if (range) headers["Range"] = range;
  return headers;
}
