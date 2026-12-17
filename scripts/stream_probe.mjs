import http from "node:http";
import https from "node:https";
import { spawn } from "node:child_process";
import path from "node:path";

const DEFAULT_TIMEOUT_MS = 8000;
const MAX_BYTES = 8192;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_FRAME_WIDTH = 64;
const DEFAULT_FRAME_HEIGHT = 36;
const DEFAULT_MAX_MEAN_ABS_DIFF = 35;
const templateFrameCache = new Map();

function probeUnsupportedProtocol(url) {
  return {
    ok: true,
    url,
    statusCode: null,
    bytes: 0,
    reason: "protocol-not-probed"
  };
}

function classifyHttpResult(url, response, buffer) {
  const statusCode = response.statusCode || 0;
  const contentType = String(response.headers["content-type"] || "").toLowerCase();
  const text = buffer.toString("utf8");
  const lowerUrl = String(url || "").toLowerCase();
  const isPlaylist = lowerUrl.includes(".m3u8") || lowerUrl.includes(".m3u") || contentType.includes("mpegurl");

  if (statusCode < 200 || statusCode >= 400) {
    return { ok: false, reason: `http-${statusCode}` };
  }
  if (buffer.length === 0) {
    return { ok: false, reason: "empty-response" };
  }
  if (isPlaylist) {
    if (text.includes("#EXTM3U") || text.includes("#EXT-X-")) {
      return { ok: true, reason: "playlist-ok" };
    }
    if (/^\s*</.test(text) || /<html|captcha|cloudflare|not a robot/i.test(text)) {
      return { ok: false, reason: "playlist-html-or-blocked" };
    }
    return { ok: false, reason: "playlist-signature-missing" };
  }

  if (/^\s*</.test(text) && /<html|captcha|cloudflare|not a robot/i.test(text)) {
    return { ok: false, reason: "html-or-blocked" };
  }

  return { ok: true, reason: "http-data-ok" };
}

function requestOnce(url, options, redirectCount = 0) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    let parsed;
    try {
      parsed = new URL(url);
    } catch (error) {
      finish({ ok: false, url, reason: `invalid-url: ${error.message}` });
      return;
    }

    if (!["http:", "https:"].includes(parsed.protocol)) {
      finish(probeUnsupportedProtocol(url));
      return;
    }

    const client = parsed.protocol === "https:" ? https : http;
    const request = client.request(parsed, {
      method: "GET",
      headers: {
        "User-Agent": "VLC/3.0.20 LibVLC/3.0.20",
        "Accept": "*/*",
        "Range": `bytes=0-${MAX_BYTES - 1}`,
        "Connection": "close"
      }
    }, (response) => {
      const location = response.headers.location;
      if (REDIRECT_STATUSES.has(response.statusCode || 0) && location && redirectCount < 3) {
        response.resume();
        const nextUrl = new URL(location, parsed).href;
        requestOnce(nextUrl, options, redirectCount + 1).then(finish);
        return;
      }

      const chunks = [];
      let total = 0;
      response.on("data", (chunk) => {
        chunks.push(chunk);
        total += chunk.length;
        if (total >= MAX_BYTES) {
          request.destroy();
          const buffer = Buffer.concat(chunks, Math.min(total, MAX_BYTES));
          const classified = classifyHttpResult(url, response, buffer);
          finish({ ...classified, url, finalUrl: parsed.href, statusCode: response.statusCode || null, bytes: buffer.length });
        }
      });
      response.on("end", () => {
        const buffer = Buffer.concat(chunks, total);
        const classified = classifyHttpResult(url, response, buffer);
        finish({ ...classified, url, finalUrl: parsed.href, statusCode: response.statusCode || null, bytes: buffer.length });
      });
    });

    const timer = setTimeout(() => {
      request.destroy();
      finish({ ok: false, url, statusCode: null, bytes: 0, reason: "timeout" });
    }, Number(options.timeoutMs || DEFAULT_TIMEOUT_MS));

    request.on("error", (error) => {
      if (settled && error.code === "ECONNRESET") return;
      finish({ ok: false, url, statusCode: null, bytes: 0, reason: error.code || error.message });
    });
    request.end();
  });
}

export async function probeStream(url, options = {}) {
  return requestOnce(url, options);
}

function parseFfprobeOutput(raw) {
  try {
    return JSON.parse(raw || "{}");
  } catch {
    return {};
  }
}

function killProcessTree(child) {
  try {
    if (process.platform === "win32" && child.pid) {
      spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true });
    } else {
      child.kill("SIGKILL");
    }
  } catch {
    child.kill();
  }
}

export function deriveFfmpegPath(ffprobePath) {
  if (!ffprobePath || ffprobePath === "ffprobe") return "ffmpeg";
  const parsed = path.parse(ffprobePath);
  const ffmpegName = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  return path.join(parsed.dir, ffmpegName);
}

function frameFilter(width, height, sampleSecond = 0) {
  const filters = [];
  if (sampleSecond > 0) filters.push(`select=gte(t\\,${sampleSecond})`);
  filters.push(`scale=${width}:${height}:force_original_aspect_ratio=decrease`);
  filters.push(`pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`);
  filters.push("format=gray");
  return filters.join(",");
}

function decodeFrame(input, options = {}) {
  return new Promise((resolve) => {
    const ffmpegPath = options.ffmpegPath || "ffmpeg";
    const timeoutMs = Number(options.timeoutMs || 15000);
    const width = Number(options.width || DEFAULT_FRAME_WIDTH);
    const height = Number(options.height || DEFAULT_FRAME_HEIGHT);
    const sampleSecond = Number(options.sampleSecond || 0);
    const rwTimeoutUs = Math.max(1000000, timeoutMs * 1000);
    const isNetworkInput = /^(?:https?|rtmp|rtsp):\/\//i.test(input);
    const args = [
      "-v", "error",
      ...(isNetworkInput ? [
        "-rw_timeout", String(rwTimeoutUs),
        "-user_agent", "VLC/3.0.20 LibVLC/3.0.20",
        "-allowed_extensions", "ALL",
        "-allowed_segment_extensions", "ALL",
        "-extension_picky", "0"
      ] : []),
      "-i", input,
      "-an",
      "-sn",
      "-dn",
      "-frames:v", "1",
      "-vf", frameFilter(width, height, sampleSecond),
      "-f", "rawvideo",
      "pipe:1"
    ];

    const child = spawn(ffmpegPath, args, { windowsHide: true });
    const chunks = [];
    let stderr = "";
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      killProcessTree(child);
      finish({ ok: false, reason: "ffmpeg-frame-timeout", stderr: "" });
    }, timeoutMs);

    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      finish({
        ok: false,
        reason: error.code === "ENOENT" ? "ffmpeg-not-found" : (error.code || error.message),
        stderr: ""
      });
    });
    child.on("exit", (code) => {
      if (settled) return;
      const buffer = Buffer.concat(chunks);
      const expected = width * height;
      if (code === 0 && buffer.length >= expected) {
        finish({ ok: true, frame: buffer.subarray(0, expected), width, height, reason: "frame-ok" });
      } else {
        finish({
          ok: false,
          reason: code === 0 ? "ffmpeg-no-frame" : `ffmpeg-frame-exit-${code}`,
          stderr: stderr.trim().slice(0, 500)
        });
      }
    });
  });
}

function meanAbsDiff(left, right) {
  const length = Math.min(left.length, right.length);
  if (length === 0) return Number.POSITIVE_INFINITY;
  let total = 0;
  for (let index = 0; index < length; index += 1) {
    total += Math.abs(left[index] - right[index]);
  }
  return total / length;
}

async function loadTemplateFrame(template, options) {
  const templatePath = template.path || template;
  const key = [
    options.ffmpegPath || "ffmpeg",
    templatePath,
    options.width || DEFAULT_FRAME_WIDTH,
    options.height || DEFAULT_FRAME_HEIGHT
  ].join("|");
  if (templateFrameCache.has(key)) return templateFrameCache.get(key);

  const decoded = await decodeFrame(templatePath, {
    ffmpegPath: options.ffmpegPath,
    timeoutMs: options.timeoutMs,
    width: options.width,
    height: options.height
  });
  const result = {
    name: template.name || path.basename(templatePath),
    path: templatePath,
    maxMeanAbsDiff: Number(template.maxMeanAbsDiff || options.maxMeanAbsDiff || DEFAULT_MAX_MEAN_ABS_DIFF),
    ...decoded
  };
  templateFrameCache.set(key, result);
  return result;
}

export async function checkStreamAgainstBadFrames(url, options = {}) {
  const templates = Array.isArray(options.templates) ? options.templates : [];
  if (templates.length === 0) {
    return { ok: true, reason: "visual-check-no-templates", matches: [] };
  }

  const sampleSeconds = Array.isArray(options.sampleSeconds) && options.sampleSeconds.length > 0
    ? options.sampleSeconds.map(Number)
    : [0];
  const templateFrames = [];
  for (const template of templates) {
    const loaded = await loadTemplateFrame(template, options);
    if (loaded.ok) templateFrames.push(loaded);
  }

  if (templateFrames.length === 0) {
    return { ok: true, reason: "visual-check-no-readable-templates", matches: [] };
  }

  const matches = [];
  const samples = [];
  for (const sampleSecond of sampleSeconds) {
    const decoded = await decodeFrame(url, { ...options, sampleSecond });
    if (!decoded.ok) {
      samples.push({ sampleSecond, ok: false, reason: decoded.reason, stderr: decoded.stderr || "" });
      continue;
    }

    for (const template of templateFrames) {
      const meanAbs = meanAbsDiff(decoded.frame, template.frame);
      const matched = meanAbs <= template.maxMeanAbsDiff;
      const sample = {
        sampleSecond,
        template: template.name,
        meanAbsDiff: Number(meanAbs.toFixed(2)),
        maxMeanAbsDiff: template.maxMeanAbsDiff,
        matched
      };
      samples.push(sample);
      if (matched) matches.push(sample);
    }
  }

  if (matches.length > 0) {
    const best = [...matches].sort((a, b) => a.meanAbsDiff - b.meanAbsDiff)[0];
    return {
      ok: false,
      reason: `bad-frame-template:${best.template}`,
      match: best,
      matches,
      samples
    };
  }

  return {
    ok: true,
    reason: samples.some((sample) => sample.ok === false) ? "visual-check-no-frame" : "visual-check-ok",
    matches: [],
    samples
  };
}

function parseProgressValue(raw) {
  const value = String(raw || "").trim();
  if (!value || value === "N/A") return 0;
  if (value.endsWith("x")) return Number(value.slice(0, -1)) || 0;
  return Number(value) || 0;
}

function mediaSecondsFromProgress(progress) {
  const outTimeMs = Number(progress.out_time_ms || 0);
  if (outTimeMs > 0) return outTimeMs / 1000000;
  const outTime = String(progress.out_time || "");
  const match = outTime.match(/(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!match) return 0;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

function stabilityArgs(url, options = {}) {
  const timeoutMs = Number(options.timeoutMs || 35000);
  const rwTimeoutUs = Math.max(1000000, timeoutMs * 1000);
  const durationSeconds = Number(options.durationSeconds || 20);
  return [
    "-hide_banner",
    "-v", "warning",
    "-rw_timeout", String(rwTimeoutUs),
    "-user_agent", "VLC/3.0.20 LibVLC/3.0.20",
    "-allowed_extensions", "ALL",
    "-allowed_segment_extensions", "ALL",
    "-extension_picky", "0",
    "-i", url,
    "-map", "0:v:0",
    "-an",
    "-sn",
    "-dn",
    "-t", String(durationSeconds),
    "-f", "null",
    "-progress", "pipe:1",
    "-nostats",
    "-"
  ];
}

export function probeStreamStability(url, options = {}) {
  return new Promise((resolve) => {
    const ffmpegPath = options.ffmpegPath || process.env.FFMPEG_PATH || "ffmpeg";
    const durationSeconds = Number(options.durationSeconds || 20);
    const timeoutMs = Number(options.timeoutMs || (durationSeconds * 1000 + 15000));
    const minMediaSeconds = Number(options.minMediaSeconds || Math.max(8, durationSeconds * 0.65));
    const minFrames = Number(options.minFrames || Math.max(60, durationSeconds * 8));
    const minSpeed = Number(options.minSpeed || 0.55);
    const args = stabilityArgs(url, {
      ...options,
      timeoutMs,
      durationSeconds
    });

    const child = spawn(ffmpegPath, args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    const progress = {};
    let settled = false;
    const startedAt = Date.now();

    const summarize = (reason, exitCode = null) => {
      const mediaSeconds = mediaSecondsFromProgress(progress);
      const frames = Number(progress.frame || 0);
      const speed = parseProgressValue(progress.speed);
      const wallSeconds = Math.max(0.001, (Date.now() - startedAt) / 1000);
      const effectiveSpeed = speed || (mediaSeconds / wallSeconds);
      const completionRatio = Math.min(1, mediaSeconds / durationSeconds);
      const ok = mediaSeconds >= minMediaSeconds && frames >= minFrames && effectiveSpeed >= minSpeed;
      return {
        ok,
        url,
        reason: ok ? "stability-ok" : reason,
        exitCode,
        durationSeconds,
        mediaSeconds: Number(mediaSeconds.toFixed(2)),
        wallSeconds: Number(wallSeconds.toFixed(2)),
        completionRatio: Number(completionRatio.toFixed(3)),
        frames,
        avgFps: Number((frames / Math.max(0.001, mediaSeconds)).toFixed(2)),
        speed: Number(effectiveSpeed.toFixed(3)),
        minMediaSeconds,
        minFrames,
        minSpeed,
        stderr: stderr.trim().slice(0, 500)
      };
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      killProcessTree(child);
      finish(summarize("stability-timeout"));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const lines = stdout.split(/\r?\n/);
      stdout = lines.pop() || "";
      for (const line of lines) {
        const index = line.indexOf("=");
        if (index <= 0) continue;
        progress[line.slice(0, index)] = line.slice(index + 1);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      finish({
        ok: false,
        url,
        reason: error.code === "ENOENT" ? "ffmpeg-not-found" : (error.code || error.message),
        durationSeconds,
        mediaSeconds: 0,
        wallSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
        completionRatio: 0,
        frames: 0,
        avgFps: 0,
        speed: 0,
        stderr: ""
      });
    });
    child.on("exit", (code) => {
      if (settled) return;
      finish(summarize(code === 0 ? "stability-insufficient-progress" : `stability-exit-${code}`, code));
    });
  });
}

function shouldTryHlsFallback(url, result) {
  if (result.ok) return false;
  if (!/^https?:\/\//i.test(url || "")) return false;
  const text = `${url || ""}\n${result.stderr || ""}`;
  return /m3u8|hls|playlist|non standard extension|non standard mime|allowed_segment_extensions|Invalid data found/i.test(text);
}

function ffprobeArgs(url, options = {}) {
  const timeoutMs = Number(options.timeoutMs || 12000);
  const rwTimeoutUs = Math.max(1000000, timeoutMs * 1000);
  return [
    "-v", "error",
    "-rw_timeout", String(rwTimeoutUs),
    "-user_agent", "VLC/3.0.20 LibVLC/3.0.20",
    "-allowed_extensions", "ALL",
    "-allowed_segment_extensions", "ALL",
    "-extension_picky", "0",
    ...(options.forceHls ? ["-f", "hls"] : []),
    "-analyzeduration", String(options.analyzeDuration || 5000000),
    "-probesize", String(options.probeSize || 1000000),
    "-show_entries", "stream=codec_type,codec_name,width,height",
    "-of", "json",
    url
  ];
}

function runFfprobe(url, options = {}) {
  return new Promise((resolve) => {
    const ffprobePath = options.ffprobePath || process.env.FFPROBE_PATH || "ffprobe";
    const timeoutMs = Number(options.timeoutMs || 12000);
    const args = ffprobeArgs(url, options);

    const child = spawn(ffprobePath, args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      killProcessTree(child);
      finish({ ok: false, url, reason: "ffprobe-timeout", streams: [] });
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      finish({
        ok: false,
        url,
        reason: error.code === "ENOENT" ? "ffprobe-not-found" : (error.code || error.message),
        streams: []
      });
    });
    child.on("exit", (code) => {
      if (settled) return;
      const parsed = parseFfprobeOutput(stdout);
      const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
      const hasPlayableStream = streams.some((stream) => ["video", "audio"].includes(stream.codec_type));
      finish({
        ok: code === 0 && hasPlayableStream,
        url,
        reason: code === 0
          ? (hasPlayableStream ? "ffprobe-ok" : "ffprobe-no-av-stream")
          : `ffprobe-exit-${code}`,
        streams,
        stderr: stderr.trim().slice(0, 500)
      });
    });
  });
}

export async function probeStreamWithFfprobe(url, options = {}) {
  const primary = await runFfprobe(url, options);
  if (options.relaxedHlsFallback === false || !shouldTryHlsFallback(url, primary)) return primary;

  const fallback = await runFfprobe(url, {
    ...options,
    forceHls: true,
    analyzeDuration: options.fallbackAnalyzeDuration || 10000000,
    probeSize: options.fallbackProbeSize || 3000000
  });
  if (fallback.ok) {
    return {
      ...fallback,
      reason: "ffprobe-hls-fallback-ok",
      fallbackFrom: primary.reason,
      fallbackStderr: primary.stderr || ""
    };
  }
  return {
    ...primary,
    fallbackReason: fallback.reason,
    fallbackStderr: fallback.stderr || ""
  };
}
