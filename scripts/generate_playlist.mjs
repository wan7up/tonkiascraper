#!/usr/bin/env node
import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import {
  channelMatchesChannel,
  compareDateDesc,
  detectStreamType,
  ensureParentDir,
  getConfiguredPath,
  isMainModule,
  loadConfig,
  m3uEscape,
  parseArgs,
  readCsv,
  readJson,
  resolveScraperPath,
  stableSortStreams
} from "./stream_utils.mjs";
import { checkStreamAgainstBadFrames, deriveFfmpegPath, probeStreamStability, probeStreamWithFfprobe } from "./stream_probe.mjs";

function ensureExecutableAvailable(executablePath = "ffprobe", label = "ffprobe") {
  return new Promise((resolve, reject) => {
    const child = spawn(executablePath, ["-version"], { windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      reject(new Error(error.code === "ENOENT"
        ? `${label} not found: ${executablePath}`
        : `${label} check failed: ${error.message}`));
    });
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${label} check failed with exit code ${code}: ${stderr.trim()}`));
    });
  });
}

function resolveExecutablePath(configured, fallbackName) {
  const envPath = fallbackName === "ffprobe" ? process.env.FFPROBE_PATH : process.env.FFMPEG_PATH;
  const value = envPath || configured || fallbackName;
  if (!value.includes("/") && !value.includes("\\") && !value.toLowerCase().endsWith(".exe")) {
    return value;
  }
  const resolved = resolveScraperPath(value);
  if (process.platform === "win32" || !resolved.toLowerCase().endsWith(".exe")) return resolved;
  return fallbackName;
}

function channelMatches(stream, channelConfig) {
  return channelMatchesChannel(
    {
      haystack: `${stream.channel || ""} ${stream.keyword || ""}`,
      exclusionName: stream.channel || ""
    },
    channelConfig
  );
}

// Preferred URL substrings (config preferredUrlIncludes, e.g. jdshipin.com):
// matching streams rank first in the playlist, mirroring the long-standing
// "jdshipin first" rule also used by the GitHub generate_tvo.py.
function sortForPlaylist(streams, config = {}) {
  const preferred = (config.preferredUrlIncludes || []).map((part) => String(part).toLowerCase());
  const boostOf = (stream) =>
    preferred.some((part) => String(stream.url || "").toLowerCase().includes(part)) ? 1 : 0;
  return [...streams].sort((left, right) => {
    const boost = boostOf(right) - boostOf(left);
    if (boost) return boost;
    const priority = Number(right.playlistPriority || 0) - Number(left.playlistPriority || 0);
    if (priority) return priority;
    const date = compareDateDesc(left.date || "", right.date || "");
    if (date) return date;
    return String(right.lastSeenAt || "").localeCompare(String(left.lastSeenAt || ""));
  });
}

function streamResolutionScore(probeResult) {
  const videos = (probeResult.streams || []).filter((stream) => stream.codec_type === "video");
  if (videos.length === 0) return 0;
  const bestHeight = Math.max(...videos.map((stream) => Number(stream.height || 0)));
  if (bestHeight >= 2160) return 90;
  if (bestHeight >= 1080) return 80;
  if (bestHeight >= 720) return 65;
  if (bestHeight >= 540) return 45;
  if (bestHeight >= 360) return 30;
  return 15;
}

function streamDateScore(stream) {
  if (!stream.date) return 0;
  const parsed = new Date(`${stream.date}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime())) return 0;
  const ageDays = Math.max(0, Math.floor((Date.now() - parsed.getTime()) / 86400000));
  if (ageDays <= 7) return 40;
  if (ageDays <= 30) return 25;
  if (ageDays <= 90) return 10;
  return 0;
}

function streamConfiguredPriorityScore(stream) {
  const raw = Number(stream.playlistPriority || 0);
  if (raw <= 0) return 0;
  return Math.min(90, Math.max(0, Math.round((raw - 1000) / 4)));
}

function qualityScore(stream, probeResult) {
  const hasVideo = (probeResult.streams || []).some((item) => item.codec_type === "video");
  const hasAudio = (probeResult.streams || []).some((item) => item.codec_type === "audio");
  return (
    streamConfiguredPriorityScore(stream) +
    streamResolutionScore(probeResult) +
    streamDateScore(stream) +
    (hasVideo ? 30 : 0) +
    (hasAudio ? 10 : 0)
  );
}

function stabilityScore(stability) {
  if (!stability) return 0;
  const completion = Math.min(1, Number(stability.completionRatio || 0));
  const fps = Number(stability.avgFps || 0);
  const speed = Number(stability.speed || 0);
  const completionScore = completion * 90;
  const fpsScore = fps >= 25 ? 45 : fps >= 15 ? 35 : fps >= 8 ? 20 : fps > 0 ? 8 : 0;
  const speedScore = speed >= 0.95 ? 45 : speed >= 0.8 ? 35 : speed >= 0.6 ? 20 : speed > 0 ? 5 : 0;
  return Math.round(completionScore + fpsScore + speedScore);
}

function isExpired(stream, now = new Date()) {
  if (!stream.expiresAt) return false;
  const expiresAt = new Date(stream.expiresAt);
  return Number.isFinite(expiresAt.getTime()) && expiresAt <= now;
}

async function readStreams(config, jsonPath, csvPath) {
  let streams = [];
  const jsonStreams = await readJson(jsonPath, []);
  if (Array.isArray(jsonStreams) && jsonStreams.length > 0) {
    streams = jsonStreams;
  } else {
    const csvRows = await readCsv(csvPath);
    streams = csvRows.map((row) => ({
      keyword: row.Keyword,
      channel: row.Channel,
      date: row.Date,
      url: row.URL,
      type: detectStreamType(row.URL),
      sourceSite: config.site?.name || "tonkiang",
      sourceQuery: row.Keyword,
      firstSeenAt: null,
      lastSeenAt: null,
      lastCheckedAt: null,
      status: "found",
      failureReason: null
    }));
  }

  const byUrl = new Map();
  for (const stream of streams) {
    if (!stream?.url || isExpired(stream)) continue;
    byUrl.set(stream.url, stream);
  }
  return [...byUrl.values()];
}

function hasVideoStream(probeResult) {
  return (probeResult.streams || []).some((stream) => stream.codec_type === "video");
}

function buildStabilityCheckOptions(config, options, ffmpegPath) {
  const stabilityConfig = config.playlist?.stabilityCheck || {};
  const enabled = options.stabilityCheck ?? stabilityConfig.enabled ?? false;
  if (!enabled) return { enabled: false };

  return {
    enabled: true,
    ffmpegPath,
    durationSeconds: options.stabilityDurationSeconds || stabilityConfig.durationSeconds || 20,
    timeoutMs: options.stabilityTimeoutMs || stabilityConfig.timeoutMs || 35000,
    minMediaSeconds: stabilityConfig.minMediaSeconds,
    minFrames: stabilityConfig.minFrames,
    minSpeed: stabilityConfig.minSpeed,
    rejectUnstable: options.rejectUnstable ?? stabilityConfig.rejectUnstable ?? false,
    targetMinPerChannel: stabilityConfig.targetMinPerChannel || 1
  };
}

async function pickStreamsForPlaylist(candidates, maxCount, options = {}) {
  if (!options.validate) {
    return {
      selected: candidates.slice(0, maxCount),
      checked: [],
      skipped: []
    };
  }

  const selected = [];
  const passed = [];
  const checked = [];
  const skipped = [];
  const configuredMaxCandidates = Number(options.maxProbePerChannel ?? 0);
  const maxCandidates = configuredMaxCandidates > 0 ? configuredMaxCandidates : candidates.length;

  for (const stream of candidates.slice(0, maxCandidates)) {
    const result = await probeStreamWithFfprobe(stream.url, {
      timeoutMs: options.probeTimeoutMs,
      ffprobePath: options.ffprobePath
    });
    const record = {
      channel: stream.channel,
      date: stream.date,
      url: stream.url,
      sourceSite: stream.sourceSite || null,
      sourceTvgId: stream.sourceTvgId || null,
      ok: result.ok,
      reason: result.reason,
      streams: result.streams || [],
      stderr: result.stderr || ""
    };
    record.qualityScore = result.ok ? qualityScore(stream, result) : 0;
    checked.push(record);
    if (!result.ok) {
      skipped.push(record);
      continue;
    }

    if (options.visualCheck?.enabled && hasVideoStream(result)) {
      const visual = await checkStreamAgainstBadFrames(stream.url, options.visualCheck);
      record.visual = visual;
      if (!visual.ok) {
        record.ok = false;
        record.reason = visual.reason;
        skipped.push(record);
        continue;
      }
    }

    if (options.stabilityCheck?.enabled && hasVideoStream(result)) {
      const stability = await probeStreamStability(stream.url, options.stabilityCheck);
      record.stability = stability;
      record.qualityScore += stabilityScore(stability);
      if (!stability.ok && options.stabilityCheck.rejectUnstable && passed.length >= Number(options.stabilityCheck.targetMinPerChannel || 1)) {
        record.ok = false;
        record.reason = stability.reason;
        skipped.push(record);
        continue;
      } else if (!stability.ok) {
        record.qualityScore -= 80;
        record.unstableKept = true;
      }
    }

    passed.push({ stream, record });
  }

  selected.push(...passed
    .sort((left, right) => {
      const score = right.record.qualityScore - left.record.qualityScore;
      if (score) return score;
      return compareDateDesc(left.stream.date || "", right.stream.date || "");
    })
    .slice(0, maxCount)
    .map((item) => item.stream));
  return { selected, checked, skipped };
}

function buildVisualCheckOptions(config, options, ffprobePath) {
  const visualConfig = config.playlist?.visualCheck || {};
  const enabled = options.visualCheck ?? visualConfig.enabled ?? false;
  if (!enabled) return { enabled: false };

  const configuredFfmpegPath = options.ffmpegPath || visualConfig.ffmpegPath || config.playlist?.ffmpegPath;
  const ffmpegPath = configuredFfmpegPath
    ? resolveExecutablePath(configuredFfmpegPath, "ffmpeg")
    : deriveFfmpegPath(ffprobePath);
  const templates = (visualConfig.templates || []).map((template) => ({
    ...template,
    path: resolveScraperPath(template.path)
  }));

  return {
    enabled: true,
    ffmpegPath,
    templates,
    width: visualConfig.width || 64,
    height: visualConfig.height || 36,
    timeoutMs: options.visualTimeoutMs || visualConfig.timeoutMs || 15000,
    maxMeanAbsDiff: visualConfig.maxMeanAbsDiff || 35,
    sampleSeconds: visualConfig.sampleSeconds || [0]
  };
}

export async function generatePlaylist(options = {}) {
  const config = await loadConfig(options.configPath);
  const csvPath = options.csvPath || getConfiguredPath(config, "csv", "data.csv");
  const jsonPath = options.jsonPath || getConfiguredPath(config, "json", "data/streams.json");
  const outputPath = options.outputPath || getConfiguredPath(config, "playlist", "tvo.m3u");
  const streams = stableSortStreams(await readStreams(config, jsonPath, csvPath));
  const configuredFfprobePath = options.ffprobePath || config.playlist?.ffprobePath;
  const ffprobePath = resolveExecutablePath(configuredFfprobePath, "ffprobe");
  const visualCheck = buildVisualCheckOptions(config, options, ffprobePath);
  const stabilityCheck = buildStabilityCheckOptions(config, options, visualCheck.ffmpegPath || deriveFfmpegPath(ffprobePath));

  if (options.validate) {
    await ensureExecutableAvailable(ffprobePath, "ffprobe");
    if (visualCheck.enabled || stabilityCheck.enabled) {
      await ensureExecutableAvailable(visualCheck.ffmpegPath || stabilityCheck.ffmpegPath, "ffmpeg");
    }
  }

  const lines = [`#EXTM3U x-tvg-url="${m3uEscape(config.playlist?.epgUrl || "")}"`];
  const channels = (config.channels || []).filter((channel) => channel.enabled !== false);
  const validation = {
    enabled: Boolean(options.validate),
    visualCheckEnabled: Boolean(options.validate && visualCheck.enabled),
    stabilityCheckEnabled: Boolean(options.validate && stabilityCheck.enabled),
    checked: 0,
    skipped: 0,
    visualSkipped: 0,
    stabilitySkipped: 0,
    channels: []
  };
  let total = 0;

  for (const channel of channels) {
    const maxCount = channel.maxCountPerChannel || config.playlist?.maxCountPerChannel || 6;
    const group = channel.group || config.playlist?.defaultGroup || "精选频道";
    const candidates = sortForPlaylist(streams.filter((stream) => channelMatches(stream, channel)), config);
    const picked = await pickStreamsForPlaylist(candidates, maxCount, {
      validate: Boolean(options.validate),
      probeTimeoutMs: options.probeTimeoutMs || config.playlist?.probeTimeoutMs || 12000,
      maxProbePerChannel: options.maxProbePerChannel ?? config.playlist?.maxProbePerChannel ?? 0,
      ffprobePath,
      visualCheck,
      stabilityCheck
    });
    const matches = picked.selected;

    validation.checked += picked.checked.length;
    validation.skipped += picked.skipped.length;
    validation.visualSkipped += picked.skipped.filter((item) => String(item.reason || "").startsWith("bad-frame-template:")).length;
    validation.stabilitySkipped += picked.skipped.filter((item) => String(item.reason || "").startsWith("stability-")).length;
    validation.channels.push({
      key: channel.key,
      selected: matches.length,
      checked: picked.checked.length,
      skipped: picked.skipped.length,
      visualSkipped: picked.skipped.filter((item) => String(item.reason || "").startsWith("bad-frame-template:")).length,
      stabilitySkipped: picked.skipped.filter((item) => String(item.reason || "").startsWith("stability-")).length,
      failures: picked.skipped
    });

    for (const stream of matches) {
      const attrs = [
        `tvg-name="${m3uEscape(channel.displayName || channel.key)}"`,
        channel.logo ? `tvg-logo="${m3uEscape(channel.logo)}"` : "",
        `group-title="${m3uEscape(group)}"`
      ].filter(Boolean).join(" ");
      lines.push(`#EXTINF:-1 ${attrs},${channel.displayName || channel.key}`);
      lines.push(stream.url);
      total += 1;
    }
  }

  await ensureParentDir(outputPath);
  await fs.writeFile(outputPath, `${lines.join("\n")}\n`, "utf8");
  if (options.validationLogPath) {
    await ensureParentDir(options.validationLogPath);
    await fs.writeFile(options.validationLogPath, `${JSON.stringify(validation, null, 2)}\n`, "utf8");
  }
  return { outputPath, total, validation };
}

if (isMainModule(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const result = await generatePlaylist({
    configPath: args.config ? resolveScraperPath(args.config) : undefined,
    csvPath: args.csv ? resolveScraperPath(args.csv) : undefined,
    jsonPath: args.json ? resolveScraperPath(args.json) : undefined,
    outputPath: args.output ? resolveScraperPath(args.output) : undefined,
    validate: Boolean(args.validate),
    probeTimeoutMs: args["probe-timeout"] ? Number(args["probe-timeout"]) : undefined,
    maxProbePerChannel: args["probe-candidates"] === true || args["probe-candidates"] === undefined ? undefined : Number(args["probe-candidates"]),
    ffprobePath: args.ffprobe ? resolveScraperPath(args.ffprobe) : undefined,
    ffmpegPath: args.ffmpeg ? resolveScraperPath(args.ffmpeg) : undefined,
    visualCheck: args["no-visual-check"] ? false : (args["visual-check"] ? true : undefined),
    visualTimeoutMs: args["visual-timeout"] ? Number(args["visual-timeout"]) : undefined,
    stabilityCheck: args["no-stability-check"] ? false : (args["stability-check"] ? true : undefined),
    stabilityDurationSeconds: args["stability-duration"] ? Number(args["stability-duration"]) : undefined,
    stabilityTimeoutMs: args["stability-timeout"] ? Number(args["stability-timeout"]) : undefined,
    rejectUnstable: args["keep-unstable"] ? false : undefined,
    validationLogPath: args["validation-log"] ? resolveScraperPath(args["validation-log"]) : undefined
  });
  const suffix = result.validation?.enabled
    ? `; checked ${result.validation.checked}, skipped ${result.validation.skipped}, visual skipped ${result.validation.visualSkipped || 0}, stability skipped ${result.validation.stabilitySkipped || 0}`
    : "";
  console.log(`Generated ${result.total} playlist entries -> ${result.outputPath}${suffix}`);
}
