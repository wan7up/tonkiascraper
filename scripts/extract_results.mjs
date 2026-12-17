#!/usr/bin/env node
import fs from "node:fs/promises";
import {
  isMainModule,
  isLikelyStreamUrl,
  normalizeDate,
  parseArgs,
  resolveScraperPath
} from "./stream_utils.mjs";

const URL_PATTERN = /((?:http|https|rtmp|rtsp):\/\/[^\s<>"]+)/ig;

async function readText(args) {
  if (args.input === "-") {
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    return raw;
  }
  if (args.input) return fs.readFile(resolveScraperPath(args.input), "utf8");
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  return raw;
}

function cleanLine(line) {
  return String(line || "")
    .replace(/^[\s>*-]+/, "")
    .replace(/\[[^\]]+\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function parseDateFromBlock(block) {
  const withoutUrls = String(block || "").replace(URL_PATTERN, " ");
  const lines = withoutUrls.split(/\n/).map(cleanLine).filter(Boolean);
  const checkedLine = lines.find((line) => /checked/i.test(line) && /\d{1,4}-\d{1,2}-\d{1,4}/.test(line));
  const candidates = checkedLine ? [checkedLine] : lines;

  for (const line of candidates) {
    const match = line.match(/(\d{1,4}-\d{1,2}-\d{1,4})/);
    if (!match) continue;
    const normalized = normalizeDate(match[1], "");
    if (normalized) return normalized;
  }

  return "";
}

function parseChannelFromBlock(block, url, keyword) {
  const withoutUrl = block.replace(url, " ");
  const withoutDate = withoutUrl.replace(/(\d{2,4}-\d{1,2}-\d{1,4})/g, " ");
  const lines = withoutDate.split(/[\n\t|]/).map(cleanLine).filter(Boolean);

  for (const line of lines) {
    if (/About \d+ results/i.test(line)) continue;
    if (/Search results/i.test(line)) continue;
    if (/找源工具|在线播放器|体育直播源|频道一锅端|檢索頻道IP|酒店源IP|组播源IP|秒开源IP|代理源IP/.test(line)) continue;
    if (/Source|Speed|URL|复制|下载|采集|搜索/i.test(line)) continue;
    if (/^\d+$/.test(line)) continue;
    if (line.includes("://")) continue;
    if (line.length > 1 && line.length < 80) return line;
  }

  return keyword || "未知关键字";
}

export function extractResultsFromText(text, keyword) {
  const normalized = String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const found = new Map();

  function addFromBlock(block) {
    if (/About \d+ results/i.test(block) || /Search results/i.test(block)) return;
    if ((block.match(/:\/\//g) || []).length > 5) return;

    for (const match of block.matchAll(URL_PATTERN)) {
      const url = match[1];
      if (!isLikelyStreamUrl(url) || found.has(url)) continue;
      found.set(url, {
        Keyword: keyword || "未知关键字",
        Channel: parseChannelFromBlock(block, url, keyword),
        Date: parseDateFromBlock(block),
        URL: url
      });
    }
  }

  for (const block of normalized.split(/\n\s*\n/)) {
    addFromBlock(block);
  }

  if (found.size > 0) return [...found.values()];

  const lines = normalized.split("\n");
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    const urls = [...line.matchAll(URL_PATTERN)].map((match) => match[1]);
    if (urls.length === 0) continue;

    const blockLines = lines.slice(Math.max(0, lineIndex - 4), Math.min(lines.length, lineIndex + 5));
    const block = blockLines.join("\n");
    if ((block.match(/:\/\//g) || []).length > 5) continue;

    for (const url of urls) {
      if (!isLikelyStreamUrl(url) || found.has(url)) continue;
      found.set(url, {
        Keyword: keyword || "未知关键字",
        Channel: parseChannelFromBlock(block, url, keyword),
        Date: parseDateFromBlock(block),
        URL: url
      });
    }
  }

  return [...found.values()];
}

export function extractResultsFromBlocks(blocks, keyword) {
  const found = new Map();

  for (const rawBlock of blocks || []) {
    const block = String(rawBlock || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    if (!block.trim()) continue;
    if (/About \d+ results/i.test(block) || /Search results/i.test(block)) continue;

    for (const match of block.matchAll(URL_PATTERN)) {
      const url = match[1];
      if (!isLikelyStreamUrl(url) || found.has(url)) continue;
      found.set(url, {
        Keyword: keyword || "unknown",
        Channel: parseChannelFromBlock(block, url, keyword),
        Date: parseDateFromBlock(block),
        URL: url
      });
    }
  }

  return [...found.values()];
}

if (isMainModule(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const keyword = args.keyword || args.query || "";
  const text = await readText(args);
  const items = extractResultsFromText(text, keyword);
  console.log(JSON.stringify({ keyword, status: "ok", items }, null, 2));
}
