import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import fs from "node:fs/promises";

export const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const SCRAPER_DIR = path.resolve(SCRIPTS_DIR, "..");

export function isMainModule(metaUrl) {
  return Boolean(process.argv[1] && metaUrl === pathToFileURL(process.argv[1]).href);
}

export function resolveScraperPath(value) {
  if (!value) return value;
  return path.isAbsolute(value) ? value : path.resolve(SCRAPER_DIR, value);
}

export async function readJson(filePath, fallback) {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

export async function writeJson(filePath, data) {
  await ensureParentDir(filePath);
  await fs.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

export async function ensureParentDir(filePath) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
}

export function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const part = argv[index];
    if (!part.startsWith("--")) continue;
    const key = part.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = next;
      index += 1;
    }
  }
  return args;
}

export async function loadConfig(configPath) {
  return readJson(configPath || resolveScraperPath("config/channels.json"), {});
}

export function getConfiguredPath(config, section, fallback) {
  return resolveScraperPath(config?.[section]?.path || fallback);
}

export function todayDateString(now = new Date()) {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function normalizeDate(value, fallback = "1970-01-01") {
  if (!value) return fallback;
  const text = String(value).trim();
  const match = text.match(/(\d{2,4})-(\d{1,2})-(\d{1,4})/);
  if (!match) return fallback;

  const [, first, middle, last] = match;
  const year = first.length === 4 ? first : last.padStart(4, "20");
  const month = first.length === 4 ? middle : first;
  const day = first.length === 4 ? last : middle;
  const monthNumber = Number(month);
  const dayNumber = Number(day);
  if (monthNumber < 1 || monthNumber > 12 || dayNumber < 1 || dayNumber > 31) return fallback;
  const parsed = new Date(`${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return fallback;
  const normalized = parsed.toISOString().slice(0, 10);
  return normalized === `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}` ? normalized : fallback;
}

export function compareDateDesc(left, right) {
  return String(right || "").localeCompare(String(left || ""));
}

export function isLikelyStreamUrl(url) {
  if (!url) return false;
  const text = String(url).trim();
  if (!/^(?:https?|rtmp|rtsp):\/\/[^\s<>"]+$/i.test(text)) return false;
  return !/\.(?:js|css)(?:[?#].*)?$/i.test(text);
}

export function detectStreamType(url) {
  const lower = String(url || "").toLowerCase();
  if (lower.startsWith("rtmp://")) return "rtmp";
  if (lower.startsWith("rtsp://")) return "rtsp";
  if (lower.includes(".m3u8")) return "m3u8";
  if (lower.includes(".m3u")) return "m3u";
  if (lower.includes(".flv")) return "flv";
  return "url";
}

export function csvEscape(value) {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function m3uEscape(value) {
  return String(value ?? "").replace(/"/g, "'");
}

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];

    if (quoted) {
      if (char === '"' && next === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (char !== "\r") {
      field += char;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  if (rows.length === 0) return [];
  const headers = rows.shift().map((header) => header.replace(/^\uFEFF/, "").trim());
  return rows
    .filter((values) => values.some((value) => value.trim()))
    .map((values) => Object.fromEntries(headers.map((header, index) => [header, values[index] || ""])));
}

export function toCsv(rows) {
  const headers = ["Keyword", "Channel", "Date", "URL"];
  const lines = [headers.join(",")];
  for (const row of rows) {
    lines.push(headers.map((header) => csvEscape(row[header] || "")).join(","));
  }
  return `${lines.join("\n")}\n`;
}

export async function readCsv(filePath) {
  try {
    return parseCsv(await fs.readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

export async function writeCsv(filePath, rows) {
  await ensureParentDir(filePath);
  await fs.writeFile(filePath, toCsv(rows), "utf8");
}

export function normalizeLegacyRow(row, now = new Date()) {
  const keyword = row.Keyword || row.keyword || row.sourceQuery || row.query || "";
  const channel = row.Channel || row.channel || row.channelName || row.name || keyword;
  const date = normalizeDate(row.Date || row.date || row.sourceDate, "");
  const url = String(row.URL || row.url || "").trim();

  return {
    keyword: String(keyword || "").trim(),
    channel: String(channel || keyword || "").trim(),
    date,
    url
  };
}

export function streamToCsvRow(stream) {
  return {
    Keyword: stream.keyword || stream.sourceQuery || "",
    Channel: stream.channel || stream.channelName || "",
    Date: stream.date || "",
    URL: stream.url || ""
  };
}

export function csvRowToStream(row, now = new Date()) {
  const normalized = normalizeLegacyRow(row, now);
  if (!isLikelyStreamUrl(normalized.url)) return null;
  const timestamp = now.toISOString();
  return {
    keyword: normalized.keyword,
    channel: normalized.channel,
    date: normalized.date,
    url: normalized.url,
    type: detectStreamType(normalized.url),
    sourceSite: "tonkiang",
    sourceQuery: normalized.keyword,
    firstSeenAt: timestamp,
    lastSeenAt: timestamp,
    lastCheckedAt: null,
    status: "found",
    failureReason: null
  };
}

// Unified channel rule check: a stream matches a configured channel when any
// matchName appears in the haystack text, and it is NOT excluded when any
// excludeNameIncludes part appears in the exclusion name.
// Callers keep their original semantics by choosing what goes into each:
// - generate_playlist: haystack = channel + keyword, exclusionName = channel
export function channelMatchesChannel({ haystack = "", exclusionName = "" } = {}, channelConfig = {}) {
  const names = channelConfig.matchNames?.length ? channelConfig.matchNames : [channelConfig.key];
  const matched = names.some((name) => String(haystack).toLowerCase().includes(String(name).toLowerCase()));
  if (!matched) return false;
  const upper = String(exclusionName).toUpperCase();
  return !(channelConfig.excludeNameIncludes || []).some((part) => upper.includes(String(part).toUpperCase()));
}

// Returns the display name of the configured channel whose rules exclude this
// stream (matched its matchNames but hit excludeNameIncludes), or null.
export function excludedByChannelRules({ channel = "", keyword = "" } = {}, config = {}) {
  const haystack = `${channel} ${keyword}`;
  for (const channelConfig of config.channels || []) {
    const names = channelConfig.matchNames?.length ? channelConfig.matchNames : [channelConfig.key];
    const matched = names.some((name) => haystack.toLowerCase().includes(String(name).toLowerCase()));
    if (!matched) continue;
    const upper = String(channel).toUpperCase();
    const excluded = (channelConfig.excludeNameIncludes || []).some((part) => upper.includes(String(part).toUpperCase()));
    if (excluded) return channelConfig.displayName || channelConfig.key || "unknown";
  }
  return null;
}

export function stableSortStreams(streams) {
  return [...streams].sort((a, b) => {
    const keyword = String(a.keyword || "").localeCompare(String(b.keyword || ""), "zh-Hans-CN");
    if (keyword) return keyword;
    const channel = String(a.channel || "").localeCompare(String(b.channel || ""), "zh-Hans-CN");
    if (channel) return channel;
    return String(a.url || "").localeCompare(String(b.url || ""));
  });
}
