import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { Readable } from "node:stream";
import { extractInstagram } from "../../lib/instagram";
import {
  extractYouTube,
  extractYouTubeId,
  extractViaPiped,
  extractViaCobalt,
  getGoogleVideoHeaders,
} from "../../lib/youtube";
import { streamHlsToReadable } from "../../lib/maglev/streamParser";
import { isOwnNetworkHost } from "../../lib/maglev/videoHosts";

const query = z.object({
  url: z.string().url(),
  format: z.string().min(1),
  directUrl: z.string().url().optional().or(z.literal("")),
  streamKind: z.enum(["hls", "dash"]).optional(),
});

export const Route = createFileRoute("/api/download")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const params = Object.fromEntries(new URL(request.url).searchParams);
        const parsed = query.safeParse(params);
        if (!parsed.success) {
          return Response.json({ error: "Invalid request parameters" }, { status: 400 });
        }
        const { url, format, directUrl, streamKind } = parsed.data;

        try {
          if (isOwnNetworkHost(new URL(url).hostname)) {
            return Response.json(
              { error: "Private or local network addresses are blocked.", code: "LAN_ADDRESS" },
              { status: 403 },
            );
          }
          if (directUrl && isOwnNetworkHost(new URL(directUrl).hostname)) {
            return Response.json(
              { error: "Private or local network addresses are blocked.", code: "LAN_ADDRESS" },
              { status: 403 },
            );
          }
        } catch {
          return Response.json({ error: "Invalid URL" }, { status: 400 });
        }

        const isAudio =
          format.startsWith("a") ||
          format.includes("audio") ||
          format === "140" ||
          format === "251" ||
          format === "139";

        // 0. HLS Stream (.m3u8) segment stitching + AES-128 decryption
        const hlsTarget =
          streamKind === "hls" && directUrl
            ? directUrl
            : /\.m3u8(?:[?#]|$)/i.test(directUrl || "")
              ? directUrl
              : /\.m3u8(?:[?#]|$)/i.test(url)
                ? url
                : null;

        if (hlsTarget) {
          try {
            const { stream, contentType, ext } = await streamHlsToReadable(hlsTarget, {
              Referer: url,
              "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            });
            return new Response(stream, {
              status: 200,
              headers: {
                "content-type": contentType,
                "content-disposition": `attachment; filename="stream.${ext}"`,
                "cache-control": "no-store",
              },
            });
          } catch (e) {
            return Response.json(
              {
                error: e instanceof Error ? e.message : "HLS stream download failed.",
                code: "STREAM_UNSUPPORTED",
              },
              { status: 502 },
            );
          }
        }

        // 1. Self-hosted microservice if configured
        const base =
          typeof process !== "undefined" ? process.env?.["EVA_EXTRACTOR_URL"] : undefined;
        if (base) {
          try {
            const upstream = await fetch(
              `${base.replace(/\/$/, "")}/download?url=${encodeURIComponent(url)}&format=${encodeURIComponent(format)}`,
            );
            if (upstream.ok && upstream.body) {
              const headers = new Headers();
              for (const h of ["content-type", "content-length", "content-disposition"]) {
                const v = upstream.headers.get(h);
                if (v) headers.set(h, v);
              }
              headers.set("cache-control", "no-store");
              return new Response(upstream.body, { status: 200, headers });
            }
          } catch {
            // Fall back
          }
        }

        // 2. Direct URL streaming (CDN media, photos, MP4, audio)
        if (directUrl && directUrl.startsWith("http")) {
          const isGoogleVideo = directUrl.includes("googlevideo.com");
          try {
            const reqRange = request.headers.get("range");
            const CHUNK_SIZE = 2 * 1024 * 1024;
            const buildHeaders = (rangeValue?: string | null): Record<string, string> =>
              isGoogleVideo
                ? getGoogleVideoHeaders(directUrl, rangeValue)
                : {
                    "User-Agent":
                      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                    Accept: "*/*",
                    Referer: url,
                    ...(rangeValue ? { Range: rangeValue } : {}),
                  };

            const initialRange =
              isGoogleVideo && !reqRange ? `bytes=0-${CHUNK_SIZE - 1}` : reqRange;
            const upstream = await fetch(directUrl, {
              headers: buildHeaders(initialRange),
              signal: request.signal,
            });
            if (upstream.ok && upstream.body) {
              const ct = upstream.headers.get("content-type");
              const cl = upstream.headers.get("content-length");
              const cr = upstream.headers.get("content-range");

              let ext = isAudio
                ? ct?.includes("audio/mp4")
                  ? "m4a"
                  : ct?.includes("audio/webm")
                    ? "webm"
                    : "mp3"
                : "mp4";
              if (ct?.includes("image/png")) ext = "png";
              else if (ct?.includes("image/webp")) ext = "webp";
              else if (ct?.includes("image/jpeg")) ext = "jpg";

              const crMatch = cr ? /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(cr.trim()) : null;
              const rangeEnd = crMatch ? Number(crMatch[2]) : -1;
              const rangeTotal = crMatch ? Number(crMatch[3]) : -1;

              // For un-ranged GoogleVideo requests: stream in 2 MB Range chunks to bypass single-connection throttling
              if (isGoogleVideo && !reqRange && upstream.status === 206 && rangeTotal > 0) {
                const headers = new Headers();
                if (ct) headers.set("content-type", ct);
                headers.set("content-length", String(rangeTotal));
                headers.set("content-disposition", `attachment; filename="download.${ext}"`);
                headers.set("cache-control", "no-store");

                let offset = 0;
                let currentReader: ReadableStreamDefaultReader<Uint8Array> | null =
                  upstream.body.getReader();

                const bodyStream = new ReadableStream<Uint8Array>({
                  async pull(controller) {
                    try {
                      while (true) {
                        if (request.signal.aborted) {
                          await currentReader?.cancel().catch(() => {});
                          controller.close();
                          return;
                        }
                        if (!currentReader) {
                          if (offset >= rangeTotal) {
                            controller.close();
                            return;
                          }
                          const end = Math.min(rangeTotal - 1, offset + CHUNK_SIZE - 1);
                          const chunkRes = await fetch(directUrl, {
                            headers: buildHeaders(`bytes=${offset}-${end}`),
                            signal: request.signal,
                          });
                          if ((!chunkRes.ok && chunkRes.status !== 206) || !chunkRes.body) {
                            controller.error(
                              new Error(`GoogleVideo chunk failed with HTTP ${chunkRes.status}`),
                            );
                            return;
                          }
                          currentReader = chunkRes.body.getReader();
                        }

                        const { done, value } = await currentReader.read();
                        if (done) {
                          currentReader = null;
                          if (offset >= rangeTotal) {
                            controller.close();
                            return;
                          }
                          continue;
                        }
                        if (value && value.byteLength > 0) {
                          offset += value.byteLength;
                          controller.enqueue(value);
                          return;
                        }
                      }
                    } catch (err) {
                      controller.error(err);
                    }
                  },
                  async cancel() {
                    await currentReader?.cancel().catch(() => {});
                  },
                });

                return new Response(bodyStream, { status: 200, headers });
              }

              const headers = new Headers();
              if (ct) headers.set("content-type", ct);
              if (cl) headers.set("content-length", cl);
              if (cr && reqRange) headers.set("content-range", cr);
              headers.set("content-disposition", `attachment; filename="download.${ext}"`);
              headers.set("cache-control", "no-store");
              return new Response(upstream.body, {
                status: !reqRange && upstream.status === 206 && rangeEnd + 1 === rangeTotal ? 200 : upstream.status,
                headers,
              });
            }
          } catch (e) {
            console.warn("Direct CDN streaming failed, falling through:", e);
          }
        }

        // 3. TikTok stream fallback
        if (url.includes("tiktok.com")) {
          try {
            const tkRes = await fetch(`https://tikwm.com/api/?url=${encodeURIComponent(url)}`);
            if (tkRes.ok) {
              const tkJson = (await tkRes.json()) as any;
              const tkUrl = isAudio ? tkJson.data?.music : tkJson.data?.hdplay || tkJson.data?.play;
              if (tkUrl) {
                const streamRes = await fetch(tkUrl, {
                  headers: { "User-Agent": "Mozilla/5.0", Accept: "*/*" },
                });
                if (streamRes.ok && streamRes.body) {
                  const headers = new Headers();
                  const cl = streamRes.headers.get("content-length");
                  if (cl) headers.set("content-length", cl);
                  headers.set("content-type", isAudio ? "audio/mpeg" : "video/mp4");
                  headers.set(
                    "content-disposition",
                    `attachment; filename="download.${isAudio ? "mp3" : "mp4"}"`,
                  );
                  headers.set("cache-control", "no-store");
                  return new Response(streamRes.body, { status: 200, headers });
                }
              }
            }
          } catch {
            // continue
          }
        }

        // 4. Instagram stream fallback
        if (url.includes("instagram.com")) {
          try {
            const igData = await extractInstagram(url);
            const igVideoUrl = igData?.videoVersions?.[0]?.url || igData?.videoUrl;
            if (igVideoUrl) {
              const igRes = await fetch(igVideoUrl, {
                headers: {
                  "User-Agent":
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                  Accept: "*/*",
                  Referer: "https://www.instagram.com/",
                },
              });
              if (igRes.ok && igRes.body) {
                const headers = new Headers();
                const ct = igRes.headers.get("content-type");
                const cl = igRes.headers.get("content-length");
                if (ct) headers.set("content-type", ct);
                if (cl) headers.set("content-length", cl);
                headers.set(
                  "content-disposition",
                  `attachment; filename="${igData.id || "reel"}.${isAudio ? "mp3" : "mp4"}"`,
                );
                headers.set("cache-control", "no-store");
                return new Response(igRes.body, { status: 200, headers });
              }
            }
          } catch (e) {
            console.warn("Instagram streaming error:", e);
          }
        }

        // 5. YouTube live extractor + Piped + Cobalt fallback
        const isYouTubeRequest = url.includes("youtube.com") || url.includes("youtu.be");
        if (isYouTubeRequest) {
          try {
            const ytData = await extractYouTube(url);
            const candidateUrls: string[] = [];

            const targetFormat = ytData?.formats.find((f) => f.id === format);
            if (targetFormat?.directUrl) candidateUrls.push(targetFormat.directUrl);

            const directFallback = isAudio ? ytData?.directAudioUrl : ytData?.directVideoUrl;
            if (directFallback && !candidateUrls.includes(directFallback)) {
              candidateUrls.push(directFallback);
            }

            for (const f of (ytData?.formats || []).filter((f) =>
              isAudio ? f.kind === "audio" : f.kind === "video",
            )) {
              if (f.directUrl && !candidateUrls.includes(f.directUrl))
                candidateUrls.push(f.directUrl);
            }

            for (const ytUrl of candidateUrls) {
              try {
                const reqRange = request.headers.get("range");
                const ytHeaders = getGoogleVideoHeaders(ytUrl, reqRange);

                const ytRes = await fetch(ytUrl, { headers: ytHeaders });
                if (ytRes.ok && ytRes.body) {
                  const headers = new Headers();
                  const ct = ytRes.headers.get("content-type");
                  const cl = ytRes.headers.get("content-length");
                  const cr = ytRes.headers.get("content-range");
                  if (ct) headers.set("content-type", ct);
                  if (cl) headers.set("content-length", cl);
                  if (cr) headers.set("content-range", cr);
                  const ext = isAudio ? (ct?.includes("audio/mp4") ? "m4a" : "mp3") : "mp4";
                  headers.set(
                    "content-disposition",
                    `attachment; filename="${ytData?.id || "video"}.${ext}"`,
                  );
                  headers.set("cache-control", "no-store");
                  return new Response(ytRes.body, { status: ytRes.status, headers });
                }
              } catch {
                // continue
              }
            }

            const videoId = ytData?.id || extractYouTubeId(url);
            if (videoId) {
              const piped = await extractViaPiped(videoId).catch(() => null);
              const pipedUrl = isAudio
                ? piped?.directAudioUrl
                : piped?.directVideoUrl || piped?.formats[0]?.directUrl;
              if (pipedUrl) {
                try {
                  const pRes = await fetch(pipedUrl, {
                    headers: { "User-Agent": "Mozilla/5.0", Accept: "*/*" },
                  });
                  if (pRes.ok && pRes.body) {
                    const headers = new Headers();
                    const ct =
                      pRes.headers.get("content-type") || (isAudio ? "audio/mp4" : "video/mp4");
                    const cl = pRes.headers.get("content-length");
                    if (ct) headers.set("content-type", ct);
                    if (cl) headers.set("content-length", cl);
                    headers.set(
                      "content-disposition",
                      `attachment; filename="${videoId}.${isAudio ? "m4a" : "mp4"}"`,
                    );
                    headers.set("cache-control", "no-store");
                    return new Response(pRes.body, { status: 200, headers });
                  }
                } catch {}
              }

              const cobalt = await extractViaCobalt(url, videoId).catch(() => null);
              const cobaltUrl = isAudio ? cobalt?.directAudioUrl : cobalt?.directVideoUrl;
              if (cobaltUrl) {
                try {
                  const cRes = await fetch(cobaltUrl, {
                    headers: { "User-Agent": "Mozilla/5.0", Accept: "*/*" },
                  });
                  if (cRes.ok && cRes.body) {
                    const headers = new Headers();
                    const ct =
                      cRes.headers.get("content-type") || (isAudio ? "audio/mpeg" : "video/mp4");
                    const cl = cRes.headers.get("content-length");
                    if (ct) headers.set("content-type", ct);
                    if (cl) headers.set("content-length", cl);
                    headers.set(
                      "content-disposition",
                      `attachment; filename="${videoId}.${isAudio ? "mp3" : "mp4"}"`,
                    );
                    headers.set("cache-control", "no-store");
                    return new Response(cRes.body, { status: 200, headers });
                  }
                } catch {}
              }
            }

            return Response.json(
              {
                error:
                  "Could not find a direct stream for this YouTube video. Connect EVA_EXTRACTOR_URL for yt-dlp extraction.",
                code: "YOUTUBE_NO_STREAM_URL",
              },
              { status: 502 },
            );
          } catch (e) {
            return Response.json(
              {
                error:
                  "YouTube streaming failed. Please try again or connect an extractor service.",
                code: "YOUTUBE_STREAM_FAILED",
                details: e instanceof Error ? e.message : String(e),
              },
              { status: 502 },
            );
          }
        }

        // 6. Local yt-dlp process fallback
        try {
          const ytdlModule = (await import("yt-dlp-exec").catch(() => null)) as any;
          const ytdlExec =
            typeof ytdlModule === "function"
              ? ytdlModule
              : typeof ytdlModule?.default === "function"
                ? ytdlModule.default
                : typeof ytdlModule?.exec === "function"
                  ? ytdlModule.exec
                  : null;

          if (typeof ytdlExec === "function") {
            const proc = ytdlExec(url, { format: format || "best", output: "-" });
            if (proc && proc.stdout) {
              const webStream = Readable.toWeb(proc.stdout) as ReadableStream<Uint8Array>;
              const headers = new Headers();
              headers.set("content-type", isAudio ? "audio/mp4" : "video/mp4");
              headers.set(
                "content-disposition",
                `attachment; filename="download.${isAudio ? "mp3" : "mp4"}"`,
              );
              headers.set("cache-control", "no-store");
              return new Response(webStream, { status: 200, headers });
            }
          }
        } catch {
          // yt-dlp binary unavailable
        }

        return Response.json(
          {
            error: "No downloadable stream could be extracted for this link.",
            code: "SITE_NO_FORMAT",
          },
          { status: 502 },
        );
      },
    },
  },
});
