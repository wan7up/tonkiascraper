#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import {
  csvRowToStream,
  detectStreamType,
  excludedByChannelRules,
  getConfiguredPath,
  isMainModule,
  isLikelyStreamUrl,
  loadConfig,
  normalizeDate,
  normalizeLegacyRow,
  parseArgs,
  readCsv,
  readJson,
  resolveScraperPath,
  stableSortStreams,
  streamToCsvRow,
  todayDateString,
  writeCsv,
  writeJson
} from "./stream_utils.mjs";
import { generatePlaylist } from "./generate_playlist.mjs";

function flattenCapture(input) {
  if (Array.isArray(input)) return { items: input, querySummaries: [] };
  const items = [];
  const querySummaries = [];

  for (const item of input.items || []) {
    items.push(item);
  }

  for (const query of input.queries || []) {
    querySummaries.push({
      keyword: query.keyword || query.query,
      status: query.status || "ok",
      found: Array.isArray(query.items) ? query.items.length : 0,
      failureReason: query.failureReason || null
    });
    for (const item of query.items || []) {
      items.push({ ...item, keyword: item.keyword || query.keyword || query.query });
    }
  }

  return { items, querySummaries };
}

function cleanChannelName(channel, keyword) {
  const value = String(channel || keyword || "").replace(/,/g, " ").replace(/"/g, "").trim();
  if (/About \d+ results/i.test(value)) return keyword || "";
  if (/Search results/i.test(value)) return keyword || "";
  if (/找源工具|在线播放器|体育直播源|频道一锅端|檢索頻道IP|酒店源IP|组播源IP|秒开源IP|代理源IP/.test(value)) return keyword || "";
  if (value.length > 80) return keyword || "";
  return value;
}

function normalizeCapturedItem(item, config, now = new Date(), options = {}) {
  const normalized = normalizeLegacyRow(item, now);
  if (!isLikelyStreamUrl(normalized.url)) return null;

  return {
    keyword: normalized.keyword,
    channel: cleanChannelName(normalized.channel, normalized.keyword),
    date: options.ignoreDates ? "" : normalizeDate(normalized.date, ""),
    url: normalized.url,
    type: detectStreamType(normalized.url),
    sourceSite: item.sourceSite || config.site?.name || "tonkiang",
    sourceQuery: normalized.keyword,
    firstSeenAt: now.toISOString(),
    lastSeenAt: now.toISOString(),
    lastCheckedAt: item.lastCheckedAt || null,
    status: item.status || "found",
    failureReason: item.failureReason || null
  };
}

function mergeStream(existing, incoming) {
  if (!existing) return incoming;

  const existingDate = normalizeDate(existing.date, "");
  const incomingDate = normalizeDate(incoming.date, "");
  const mergedDate = incomingDate && (!existingDate || incomingDate >= existingDate) ? incomingDate : existingDate;
  const incomingHasRealChannel = incoming.channel && incoming.channel !== incoming.keyword;

  return {
    ...existing,
    keyword: incoming.keyword || existing.keyword,
    channel: incomingHasRealChannel || !existing.channel ? incoming.channel : existing.channel,
    date: mergedDate,
    url: existing.url,
    type: incoming.type || existing.type,
    sourceSite: incoming.sourceSite || existing.sourceSite,
    sourceQuery: incoming.sourceQuery || existing.sourceQuery,
    firstSeenAt: existing.firstSeenAt || incoming.firstSeenAt,
    lastSeenAt: incoming.lastSeenAt,
    lastCheckedAt: existing.lastCheckedAt || null,
    status: incoming.status || existing.status || "found",
    failureReason: incoming.failureReason || null
  };
}

async function readInput(args) {
  const parseJson = (raw) => JSON.parse(String(raw).replace(/^\uFEFF/, ""));
  if (args["raw-json"]) return parseJson(args["raw-json"]);
  if (args["raw-json-base64"]) {
    return parseJson(Buffer.from(args["raw-json-base64"], "base64").toString("utf8"));
  }
  if (args.input === "-") {
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    return parseJson(raw);
  }
  const inputPath = args.input ? resolveScraperPath(args.input) : resolveScraperPath("runs/latest-results.json");
  return readJson(inputPath, { items: [], queries: [] });
}

async function readExistingStreams(config, jsonPath, csvPath, now) {
  const byUrl = new Map();
  const csvRows = await readCsv(csvPath);
  for (const row of csvRows) {
    const stream = csvRowToStream(row, now);
    if (stream) byUrl.set(stream.url, stream);
  }

  const jsonStreams = await readJson(jsonPath, []);
  for (const stream of Array.isArray(jsonStreams) ? jsonStreams : []) {
    if (!isLikelyStreamUrl(stream.url)) continue;
    byUrl.set(stream.url, {
      ...csvRowToStream(streamToCsvRow(stream), now),
      ...stream,
      type: stream.type || detectStreamType(stream.url),
      sourceSite: stream.sourceSite || config.site?.name || "tonkiang"
    });
  }

  return byUrl;
}

async function appendRunLog(logPath, summary) {
  const lines = [
    `# ${summary.runDate} Tonkiang run`,
    "",
    `- Status: ${summary.status}`,
    `- Captured: ${summary.captured}`,
    `- Accepted: ${summary.accepted}`,
    `- Added: ${summary.added}`,
    `- Updated: ${summary.updated}`,
    `- Skipped: ${summary.skipped}`,
    `- Pruned (older than daysLimit or over maxPerKeyword): ${summary.pruned ?? 0}`,
    `- Excluded by channel rules: ${summary.excluded ?? 0}`,
    `- Blocked (Guangdong unreachable): ${summary.blocked ?? 0}`,
    ""
  ];

  if (summary.querySummaries.length > 0) {
    lines.push("## Queries", "");
    for (const query of summary.querySummaries) {
      lines.push(`- ${query.keyword || "(unknown)"}: ${query.status}, ${query.found} items${query.failureReason ? `, ${query.failureReason}` : ""}`);
    }
    lines.push("");
  }

  if (summary.notes.length > 0) {
    lines.push("## Notes", "");
    for (const note of summary.notes) lines.push(`- ${note}`);
    lines.push("");
  }

  await fs.mkdir(path.dirname(logPath), { recursive: true });
  await fs.writeFile(logPath, `${lines.join("\n")}\n`, "utf8");
}

// Retention rule (user, 2026-10-20): the long-term database only keeps
// streams whose site check date is within config.daysLimit days of the run
// date, and at most config.maxPerKeyword entries per keyword (newest site
// dates first). Enforced here so every merge writes a trimmed database.
// Guangdong reachability blocklist (config/blocked_urls.txt, one URL per line,
// # comments). URLs proven unreachable from Guangdong are skipped on merge and
// purged from the existing DB, so daily re-collection cannot resurrect them.
async function loadBlockedUrls() {
  try {
    const text = await fs.readFile(resolveScraperPath("config/blocked_urls.txt"), "utf8");
    return new Set(
      text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"))
    );
  } catch {
    return new Set();
  }
}

function pruneStreams(streams, config, runDate, blockedUrls = new Set()) {
  const daysLimit = Number(config.daysLimit ?? 30);
  const maxPerKeyword = Number(config.maxPerKeyword ?? 20);
  let kept = streams;
  let pruned = 0;
  let excluded = 0;
  let blocked = 0;

  kept = kept.filter((stream) => {
    if (blockedUrls.has(stream.url)) {
      blocked += 1;
      return false;
    }
    return true;
  });

  // Channel exclusion rules (config excludeNameIncludes, e.g. 翡翠台/华丽,
  // VIU/SIX) now also apply to the database, not just the playlist.
  kept = kept.filter((stream) => {
    const rule = excludedByChannelRules({ channel: stream.channel, keyword: stream.keyword }, config);
    if (rule) {
      excluded += 1;
      return false;
    }
    return true;
  });

  if (Number.isFinite(daysLimit) && daysLimit > 0) {
    const [y, m, d] = runDate.split("-").map(Number);
    const cutoffDate = new Date(Date.UTC(y, m - 1, d));
    cutoffDate.setUTCDate(cutoffDate.getUTCDate() - daysLimit);
    const cutoff = cutoffDate.toISOString().slice(0, 10);
    kept = kept.filter((stream) => {
      const date = normalizeDate(stream.date, "");
      const ok = Boolean(date) && date >= cutoff;
      if (!ok) pruned += 1;
      return ok;
    });
  }

  if (Number.isFinite(maxPerKeyword) && maxPerKeyword > 0) {
    const byKeyword = new Map();
    for (const stream of kept) {
      const key = stream.keyword || stream.sourceQuery || "";
      if (!byKeyword.has(key)) byKeyword.set(key, []);
      byKeyword.get(key).push(stream);
    }
    const capped = [];
    for (const group of byKeyword.values()) {
      const sorted = [...group].sort((a, b) => {
        const byDate = String(b.date || "").localeCompare(String(a.date || ""));
        if (byDate) return byDate;
        return String(b.lastSeenAt || "").localeCompare(String(a.lastSeenAt || ""));
      });
      pruned += Math.max(0, sorted.length - maxPerKeyword);
      capped.push(...sorted.slice(0, maxPerKeyword));
    }
    kept = capped;
  }

  return { streams: stableSortStreams(kept), pruned, excluded, blocked };
}

export async function mergeResults(options = {}) {
  const now = options.now || new Date();
  const args = options.args || {};
  const config = await loadConfig(args.config ? resolveScraperPath(args.config) : undefined);
  const csvPath = args.csv ? resolveScraperPath(args.csv) : getConfiguredPath(config, "csv", "data.csv");
  const jsonPath = args.json ? resolveScraperPath(args.json) : getConfiguredPath(config, "json", "data/streams.json");
  const playlistPath = args.playlist ? resolveScraperPath(args.playlist) : getConfiguredPath(config, "playlist", "tvo.m3u");
  const runDate = todayDateString(now);
  const logPath = args.log ? resolveScraperPath(args.log) : resolveScraperPath(`runs/${runDate}.md`);

  const capture = await readInput(args);
  const flattened = flattenCapture(capture);
  const existingByUrl = args.replace ? new Map() : await readExistingStreams(config, jsonPath, csvPath, now);

  const blockedUrls = await loadBlockedUrls();

  let accepted = 0;
  let added = 0;
  let updated = 0;
  let skipped = 0;
  let blocked = 0;

  for (const rawItem of flattened.items) {
    const incoming = normalizeCapturedItem(rawItem, config, now, {
      ignoreDates: Boolean(args["ignore-dates"])
    });
    if (!incoming) {
      skipped += 1;
      continue;
    }
    if (blockedUrls.has(incoming.url)) {
      blocked += 1;
      continue;
    }

    const existing = existingByUrl.get(incoming.url);
    existingByUrl.set(incoming.url, mergeStream(existing, incoming));
    accepted += 1;
    if (existing) updated += 1;
    else added += 1;
  }

  const prunedResult = pruneStreams([...existingByUrl.values()], config, runDate, blockedUrls);
  const streams = prunedResult.streams;
  const csvRows = streams.map(streamToCsvRow);
  const status = capture.status || (accepted > 0 ? "ok" : "no-results");
  const summary = {
    runDate,
    status,
    captured: flattened.items.length,
    accepted,
    added,
    updated,
    pruned: prunedResult.pruned,
    excluded: prunedResult.excluded,
    blocked: blocked + prunedResult.blocked,
    skipped,
    querySummaries: flattened.querySummaries,
    notes: capture.notes || []
  };

  if (!args["dry-run"]) {
    await writeJson(jsonPath, streams);
    await writeCsv(csvPath, csvRows);
    const playlistResult = await generatePlaylist({
      configPath: args.config ? resolveScraperPath(args.config) : undefined,
      csvPath,
      jsonPath,
      outputPath: playlistPath,
      validate: Boolean(args["validate-streams"]),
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
    summary.playlistEntries = playlistResult.total;
    if (playlistResult.validation?.enabled) {
      summary.probeChecked = playlistResult.validation.checked;
      summary.probeSkipped = playlistResult.validation.skipped;
      summary.visualSkipped = playlistResult.validation.visualSkipped || 0;
      summary.stabilitySkipped = playlistResult.validation.stabilitySkipped || 0;
    }
    await appendRunLog(logPath, summary);
  }

  return {
    ...summary,
    csvPath,
    jsonPath,
    playlistPath,
    logPath
  };
}

if (isMainModule(import.meta.url)) {
  const result = await mergeResults({ args: parseArgs(process.argv.slice(2)) });
  console.log(JSON.stringify(result, null, 2));
}
