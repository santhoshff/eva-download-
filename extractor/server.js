const express = require("express");
const cors = require("cors");
const { spawn, execFile } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || "0.0.0.0";
const EXTRACTOR_SECRET = process.env.EXTRACTOR_SECRET || process.env.API_KEY || null;

app.use(cors());
app.use(express.json());

// Optional API key authorization middleware
app.use((req, res, next) => {
  if (!EXTRACTOR_SECRET) return next();
  if (req.path === "/health") return next();

  const authHeader = req.headers["authorization"] || req.headers["x-api-key"] || req.query.key;
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : authHeader;

  if (token !== EXTRACTOR_SECRET) {
    return res.status(401).json({ error: "Unauthorized: Invalid or missing API key" });
  }
  next();
});

/**
 * Sanitize filename for HTTP Content-Disposition header
 */
function sanitizeFilename(name) {
  if (!name) return "download";
  return name
    .replace(/[^\w\s\-.]/gi, "_")
    .replace(/\s+/g, "_")
    .slice(0, 100);
}

function isAudioFormat(formatStr) {
  const lower = formatStr.toLowerCase();
  return (
    lower === "audio" ||
    /^a\d+$/i.test(lower) ||
    lower.includes("-audio") ||
    lower.startsWith("audio-") ||
    lower === "140" ||
    lower === "251" ||
    lower === "139" ||
    lower === "249" ||
    lower === "250"
  );
}

function resolveYtDlpVideoSelector(formatStr) {
  const ytIdMatch = /^(?:yt-hd-|yt-prog-|yt-ytdlp-)(\d+)$/i.exec(formatStr);
  if (ytIdMatch) {
    return `${ytIdMatch[1]}+ba[ext=m4a]/${ytIdMatch[1]}+ba/b[ext=mp4]/best`;
  }
  const resMatch = /^v(\d{3,4})$/i.exec(formatStr);
  if (resMatch) {
    const h = resMatch[1];
    return `bv[height<=${h}][ext=mp4]+ba[ext=m4a]/bv[height<=${h}]+ba/b[height<=${h}]/best`;
  }
  if (formatStr && formatStr !== "best" && formatStr !== "video") {
    return `${formatStr}+ba[ext=m4a]/${formatStr}+ba/b[ext=mp4]/best[ext=mp4]/best`;
  }
  return "bv[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/best[ext=mp4]/best";
}

function resolveYtDlpAudioId(formatStr) {
  const ytAudioMatch = /^yt-(?:ytdlp-)?audio-(\d+)$/i.exec(formatStr);
  return ytAudioMatch ? ytAudioMatch[1] : formatStr;
}

/**
 * Health check endpoint
 */
app.get("/health", (req, res) => {
  execFile("yt-dlp", ["--version"], (err, stdout) => {
    res.json({
      status: "ok",
      ytdlpVersion: err ? "unavailable" : stdout.trim(),
      uptimeSec: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });
});

/**
 * Video metadata extraction endpoint
 * GET /info?url=<target_url>
 */
app.get("/info", (req, res) => {
  const { url } = req.query;
  if (!url || typeof url !== "string") {
    return res.status(400).json({ error: "Query parameter 'url' is required" });
  }

  const args = ["-J", "--no-playlist", "--no-warnings", url];
  execFile("yt-dlp", args, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (err) {
      console.error("[Info Error]:", stderr || err.message);
      return res.status(502).json({
        error: "Failed to extract video information",
        details: stderr || err.message,
      });
    }

    try {
      const info = JSON.parse(stdout);
      res.json({
        id: info.id,
        title: info.title,
        uploader: info.uploader,
        duration: info.duration,
        thumbnail: info.thumbnail,
        formats: (info.formats || []).map((f) => ({
          formatId: f.format_id,
          ext: f.ext,
          resolution: f.resolution,
          filesize: f.filesize || f.filesize_approx,
          vcodec: f.vcodec,
          acodec: f.acodec,
          abr: f.abr,
          tbr: f.tbr,
          dynamicRange: f.dynamic_range,
          language: f.language,
          directUrl: f.url,
        })),
      });
    } catch (parseErr) {
      res.status(500).json({ error: "Failed to parse metadata", details: parseErr.message });
    }
  });
});

/**
 * Playlist metadata endpoint (Maglev flat-playlist contract)
 * GET /playlist?url=<playlist_url>
 */
app.get("/playlist", (req, res) => {
  const { url } = req.query;
  if (!url || typeof url !== "string") {
    return res.status(400).json({ error: "Query parameter 'url' is required" });
  }

  const args = ["-J", "--flat-playlist", "--no-warnings", "--playlist-end", "100", url];
  execFile("yt-dlp", args, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (err) {
      return res.status(502).json({
        error: "Failed to read playlist",
        details: stderr || err.message,
      });
    }
    try {
      const info = JSON.parse(stdout);
      res.json({
        id: info.id,
        title: info.title,
        total: info.playlist_count || (info.entries ? info.entries.length : 0),
        entries: (info.entries || []).map((e) => ({
          id: e.id,
          title: e.title,
          url: e.url || e.webpage_url || `https://www.youtube.com/watch?v=${e.id}`,
          durationSec: e.duration ? Math.round(e.duration) : undefined,
          thumbnail: e.thumbnails?.[0]?.url,
        })),
      });
    } catch (parseErr) {
      res
        .status(500)
        .json({ error: "Failed to parse playlist metadata", details: parseErr.message });
    }
  });
});

/**
 * Streaming download endpoint (contract expected by Eva Download)
 * GET /download?url=<target_url>&format=<format_code>
 */
app.get("/download", (req, res) => {
  const { url, format = "best" } = req.query;

  if (!url || typeof url !== "string") {
    return res.status(400).json({ error: "Query parameter 'url' is required" });
  }

  const formatStr = String(format);
  const isAudio = isAudioFormat(formatStr);
  const resolvedAudioId = resolveYtDlpAudioId(formatStr);

  console.log(`[Download Request] url=${url} | format=${formatStr} | isAudio=${isAudio}`);

  const ytArgs = ["--no-playlist", "--no-warnings", "--no-part"];

  let ext = "mp4";
  let contentType = "video/mp4";

  if (isAudio) {
    ext = "mp3";
    contentType = "audio/mpeg";
    if (resolvedAudioId === "140") {
      ytArgs.push("-f", "140/ba[ext=m4a]/ba/b");
      ext = "m4a";
      contentType = "audio/mp4";
    } else if (resolvedAudioId === "251") {
      ytArgs.push("-f", "251/ba[ext=webm]/ba/b");
      ext = "webm";
      contentType = "audio/webm";
    } else {
      ytArgs.push("-f", "ba/b", "-x", "--audio-format", "mp3");
    }

    // Audio can stream directly to stdout
    ytArgs.push("-o", "-");
    ytArgs.push(url);

    console.log(`[Spawn yt-dlp]: yt-dlp ${ytArgs.join(" ")}`);
    const child = spawn("yt-dlp", ytArgs);

    let headersSent = false;
    let stderrBuffer = "";

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      stderrBuffer += text;
      if (text.includes("ERROR:") || text.includes("WARNING:")) {
        console.warn("[yt-dlp stderr]:", text.trim());
      }
    });

    child.stdout.on("data", (chunk) => {
      if (!headersSent) {
        headersSent = true;
        const safeFilename = sanitizeFilename(`download_${Date.now()}`);
        res.writeHead(200, {
          "Content-Type": contentType,
          "Content-Disposition": `attachment; filename="${safeFilename}.${ext}"`,
          "Cache-Control": "no-store",
          "Transfer-Encoding": "chunked",
        });
      }
      res.write(chunk);
    });

    child.on("error", (err) => {
      console.error("[yt-dlp spawn error]:", err);
      if (!headersSent) {
        headersSent = true;
        res.status(502).json({
          error:
            "Failed to spawn yt-dlp process. Ensure yt-dlp is installed and available in PATH.",
          details: err.message,
        });
      }
    });

    child.on("close", (code) => {
      console.log(`[yt-dlp exited] exitCode=${code}`);
      if (!headersSent) {
        headersSent = true;
        res.status(502).json({
          error: `Extraction failed with exit code ${code}`,
          details: stderrBuffer.slice(-1000) || "Unknown extraction error",
        });
      } else {
        res.end();
      }
    });

    req.on("close", () => {
      if (!child.killed) {
        console.log("[Client aborted] Terminating yt-dlp process...");
        child.kill("SIGTERM");
      }
    });
    return;
  }

  // Video downloads may require muxing separate video + audio tracks via ffmpeg, which needs a seekable file
  const tmpId = crypto.randomUUID();
  const tmpPath = path.join(os.tmpdir(), `eva-${tmpId}.mp4`);
  const selector = resolveYtDlpVideoSelector(formatStr);
  ytArgs.push("-f", selector, "--merge-output-format", "mp4", "-o", tmpPath, url);

  console.log(`[Spawn yt-dlp merge]: yt-dlp ${ytArgs.join(" ")}`);
  const child = spawn("yt-dlp", ytArgs);
  let stderrBuffer = "";
  let aborted = false;

  const cleanupTmp = () => {
    fs.unlink(tmpPath, () => {});
  };

  child.stderr.on("data", (chunk) => {
    const text = chunk.toString();
    stderrBuffer += text;
    if (text.includes("ERROR:") || text.includes("WARNING:")) {
      console.warn("[yt-dlp stderr]:", text.trim());
    }
  });

  child.on("error", (err) => {
    cleanupTmp();
    if (!res.headersSent) {
      res.status(502).json({
        error: "Failed to spawn yt-dlp process. Ensure yt-dlp is installed and available in PATH.",
        details: err.message,
      });
    }
  });

  child.on("close", (code) => {
    if (aborted) {
      cleanupTmp();
      return;
    }
    if (code !== 0 || !fs.existsSync(tmpPath)) {
      cleanupTmp();
      if (!res.headersSent) {
        res.status(502).json({
          error: `Extraction failed with exit code ${code}`,
          details: stderrBuffer.slice(-1000) || "Unknown extraction error",
        });
      }
      return;
    }

    fs.stat(tmpPath, (statErr, stats) => {
      if (statErr || !stats || stats.size === 0) {
        cleanupTmp();
        if (!res.headersSent) {
          res.status(502).json({ error: "Merged output file was empty." });
        }
        return;
      }

      const safeFilename = sanitizeFilename(`download_${Date.now()}`);
      res.writeHead(200, {
        "Content-Type": contentType,
        "Content-Length": String(stats.size),
        "Content-Disposition": `attachment; filename="${safeFilename}.${ext}"`,
        "Cache-Control": "no-store",
      });

      const rs = fs.createReadStream(tmpPath);
      rs.on("close", cleanupTmp);
      rs.on("error", () => {
        cleanupTmp();
        res.destroy();
      });
      rs.pipe(res);
    });
  });

  req.on("close", () => {
    if (!res.writableEnded) {
      aborted = true;
      if (!child.killed) {
        console.log("[Client aborted] Terminating yt-dlp process...");
        child.kill("SIGTERM");
      }
      cleanupTmp();
    }
  });
});

const server = http.createServer(app);
server.listen(PORT, HOST, () => {
  console.log(`Eva Extractor Microservice running on http://${HOST}:${PORT}`);
  console.log(
    `Contract endpoint ready: GET http://${HOST}:${PORT}/download?url=<url>&format=<format>`,
  );
  console.log(`Health endpoint: GET http://${HOST}:${PORT}/health`);
});
