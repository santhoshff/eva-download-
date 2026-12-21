import { getInnertube } from "../youtube";
import type { MediaInfo, MediaPlaylist, MediaPlaylistEntry } from "../media";

const UNAVAILABLE_TITLES = new Set(["[Private video]", "[Deleted video]", "[Unavailable video]"]);

function extractListId(url: string): string | null {
  try {
    const parsed = new URL(url);
    const list = parsed.searchParams.get("list")?.trim() || "";
    if (!list || /^RD/i.test(list)) return null;
    return list;
  } catch {
    return null;
  }
}

export async function extractYouTubePlaylist(url: string): Promise<MediaInfo | null> {
  const listId = extractListId(url);
  if (!listId) return null;

  const entries: MediaPlaylistEntry[] = [];
  let title = `Playlist (${listId})`;
  let author = "YouTube";
  let thumbnail = "";

  // 1. Try Innertube getPlaylist
  try {
    const yt = await getInnertube();
    const pl = (await yt.getPlaylist(listId)) as unknown as {
      info?: { title?: unknown; author?: { name?: unknown } };
      items?: unknown[];
      videos?: unknown[];
    };
    if (pl?.info?.title) title = String(pl.info.title);
    if (pl?.info?.author?.name) author = String(pl.info.author.name);
    const items = Array.isArray(pl?.items) ? pl.items : Array.isArray(pl?.videos) ? pl.videos : [];
    for (const rawItem of items) {
      const item = rawItem as {
        id?: unknown;
        title?: { text?: unknown } | string;
        duration?: { seconds?: unknown };
        length_seconds?: unknown;
        thumbnails?: Array<{ url?: string }>;
        thumbnail?: Array<{ url?: string }>;
      };
      const vid = typeof item?.id === "string" ? item.id : "";
      if (!vid) continue;
      const rawTitle = typeof item?.title === "object" ? item.title?.text : item?.title;
      const itemTitle = String(rawTitle ?? "").trim();
      if (!itemTitle || UNAVAILABLE_TITLES.has(itemTitle)) continue;
      const dur =
        typeof item?.duration?.seconds === "number"
          ? item.duration.seconds
          : typeof item?.length_seconds === "number"
            ? item.length_seconds
            : undefined;
      const thumb =
        item?.thumbnails?.[0]?.url ||
        item?.thumbnail?.[0]?.url ||
        `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`;
      if (!thumbnail && typeof thumb === "string") thumbnail = thumb;
      entries.push({
        id: vid,
        title: itemTitle,
        url: `https://www.youtube.com/watch?v=${vid}`,
        durationSec: dur,
        thumbnail: thumb,
      });
    }
  } catch (err) {
    console.warn("[Playlist] Innertube playlist read warning:", err);
  }

  // 2. Fallback: scrape playlist page ytInitialData
  if (entries.length === 0) {
    try {
      const res = await fetch(
        `https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}`,
        {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            "Accept-Language": "en-US,en;q=0.9",
          },
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (res.ok) {
        const html = await res.text();
        const m = /var ytInitialData\s*=\s*(\{[\s\S]*?\});<\/script>/i.exec(html);
        if (m?.[1]) {
          const data = JSON.parse(m[1]) as {
            metadata?: { playlistMetadataRenderer?: { title?: unknown } };
            contents?: {
              twoColumnBrowseResultsRenderer?: {
                tabs?: Array<{
                  tabRenderer?: {
                    content?: {
                      sectionListRenderer?: {
                        contents?: Array<{
                          itemSectionRenderer?: {
                            contents?: Array<{
                              playlistVideoListRenderer?: {
                                contents?: Array<{
                                  playlistVideoRenderer?: {
                                    videoId?: unknown;
                                    title?: {
                                      runs?: Array<{ text?: string }>;
                                      simpleText?: string;
                                    };
                                    lengthSeconds?: unknown;
                                  };
                                }>;
                              };
                            }>;
                          };
                        }>;
                      };
                    };
                  };
                }>;
              };
            };
          };
          const meta = data?.metadata?.playlistMetadataRenderer;
          if (typeof meta?.title === "string") title = meta.title;
          const contents =
            data?.contents?.twoColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content
              ?.sectionListRenderer?.contents?.[0]?.itemSectionRenderer?.contents?.[0]
              ?.playlistVideoListRenderer?.contents ?? [];
          for (const c of contents) {
            const v = c?.playlistVideoRenderer;
            const vid = typeof v?.videoId === "string" ? v.videoId : "";
            if (!vid) continue;
            const vTitle =
              v?.title?.runs?.[0]?.text || v?.title?.simpleText || `Video ${entries.length + 1}`;
            if (UNAVAILABLE_TITLES.has(vTitle)) continue;
            const dur = Number(v?.lengthSeconds || 0) || undefined;
            const thumb = `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`;
            if (!thumbnail) thumbnail = thumb;
            entries.push({
              id: vid,
              title: vTitle,
              url: `https://www.youtube.com/watch?v=${vid}`,
              durationSec: dur,
              thumbnail: thumb,
            });
          }
        }
      }
    } catch (err) {
      console.warn("[Playlist] Scrape fallback error:", err);
    }
  }

  if (entries.length === 0) return null;

  const playlist: MediaPlaylist = {
    id: listId,
    title,
    total: entries.length,
    entries,
  };

  return {
    url,
    platform: "youtube",
    siteName: "YouTube Playlist",
    title,
    author,
    thumbnail: thumbnail || `https://i.ytimg.com/vi/${entries[0]?.id}/hqdefault.jpg`,
    durationSec: entries.reduce((acc, e) => acc + (e.durationSec ?? 0), 0),
    formats: [],
    playlist,
    demo: false,
  };
}
