#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import {
  ensureParentDir,
  isMainModule,
  loadConfig,
  parseArgs,
  resolveScraperPath,
  todayDateString,
  writeJson
} from "./stream_utils.mjs";
import { extractResultsFromBlocks, extractResultsFromText } from "./extract_results.mjs";
import { mergeResults } from "./merge_results.mjs";

const DEFAULT_CDP = "http://127.0.0.1:9222";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomInt(min, max) {
  return Math.floor(min + Math.random() * (max - min + 1));
}

function asUrl(base, path) {
  return `${base.replace(/\/$/, "")}${path}`;
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, options);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${url}`);
  }
  return response.json();
}

function getCdpPort(cdpBase) {
  try {
    return new URL(cdpBase).port || "9222";
  } catch {
    return "9222";
  }
}

function canAutoStartChrome(cdpBase) {
  try {
    const parsed = new URL(cdpBase);
    return ["127.0.0.1", "localhost", "::1"].includes(parsed.hostname);
  } catch {
    return false;
  }
}

function resolveChromeBinary() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  if (process.platform === "win32") return "chrome.exe";
  if (process.platform === "darwin") return "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  return "google-chrome";
}

function launchChromeProfile(cdpBase, url = "about:blank") {
  if (!canAutoStartChrome(cdpBase)) {
    throw new Error(`Cannot auto-start Chrome for non-local CDP endpoint: ${cdpBase}`);
  }

  const port = getCdpPort(cdpBase);
  const chromePath = resolveChromeBinary();
  const profileDir = resolveScraperPath(`runs/chrome-profile-${port}`);
  const child = spawn(chromePath, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    url
  ], {
    detached: true,
    stdio: "ignore",
    windowsHide: false
  });
  child.on("error", () => null);
  child.unref();
}

async function waitForChrome(cdpBase, timeoutMs = 30000) {
  const startedAt = Date.now();
  let lastError = null;
  while (Date.now() - startedAt < timeoutMs) {
    try {
      return await fetchJson(asUrl(cdpBase, "/json/version"));
    } catch (error) {
      lastError = error;
      await sleep(1000);
    }
  }
  throw lastError || new Error(`Timed out waiting for Chrome CDP at ${cdpBase}`);
}

async function ensureChrome(cdpBase, options = {}) {
  try {
    return await fetchJson(asUrl(cdpBase, "/json/version"));
  } catch (error) {
    const port = getCdpPort(cdpBase);
    const hint = `google-chrome --remote-debugging-port=${port} --user-data-dir=./runs/chrome-profile-${port} ${options.url || "https://tonkiang.us/m3u8.html"}`;
    if (options.autoStart === false) {
      throw new Error(
        `Cannot connect to Chrome CDP at ${cdpBase}. Start Chrome manually (or set CHROME_PATH): ${hint}`
      );
    }

    launchChromeProfile(cdpBase, options.url || "about:blank");
    try {
      return await waitForChrome(cdpBase, Number(options.timeoutMs || 30000));
    } catch (waitError) {
      throw new Error(`${waitError.message}. Start Chrome manually (or set CHROME_PATH): ${hint}`);
    }
  }
}

async function createTarget(cdpBase, url) {
  const encoded = encodeURIComponent(url);
  try {
    return await fetchJson(asUrl(cdpBase, `/json/new?${encoded}`), { method: "PUT" });
  } catch {
    return fetchJson(asUrl(cdpBase, `/json/new?${encoded}`));
  }
}

async function findExistingTarget(cdpBase, urlPart = "tonkiang.us") {
  const targets = await fetchJson(asUrl(cdpBase, "/json/list"));
  return (Array.isArray(targets) ? targets : [])
    .filter((target) => target.type === "page" && target.webSocketDebuggerUrl)
    .find((target) => String(target.url || "").includes(urlPart));
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    this.ws.addEventListener("message", (event) => this.#onMessage(event.data));
    this.ws.addEventListener("error", (event) => {
      for (const { reject } of this.pending.values()) {
        reject(new Error(`CDP WebSocket error: ${event.message || "unknown"}`));
      }
      this.pending.clear();
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out connecting to CDP WebSocket")), 15000);
      this.ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      this.ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("CDP WebSocket connection failed"));
      }, { once: true });
    });
  }

  #onMessage(raw) {
    const message = JSON.parse(raw);
    if (message.id && this.pending.has(message.id)) {
      const { resolve, reject, timer } = this.pending.get(message.id);
      clearTimeout(timer);
      this.pending.delete(message.id);
      if (message.error) reject(new Error(`${message.error.message || "CDP error"} (${message.error.code})`));
      else resolve(message.result);
      return;
    }

    if (message.method && this.listeners.has(message.method)) {
      for (const listener of this.listeners.get(message.method)) listener(message.params || {});
    }
  }

  send(method, params = {}, timeoutMs = 30000) {
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(payload);
    });
  }

  once(method, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off(method, listener);
        reject(new Error(`Timed out waiting for event ${method}`));
      }, timeoutMs);
      const listener = (params) => {
        clearTimeout(timer);
        this.off(method, listener);
        resolve(params);
      };
      this.on(method, listener);
    });
  }

  on(method, listener) {
    const list = this.listeners.get(method) || new Set();
    list.add(listener);
    this.listeners.set(method, list);
  }

  off(method, listener) {
    const list = this.listeners.get(method);
    if (!list) return;
    list.delete(listener);
    if (list.size === 0) this.listeners.delete(method);
  }

  close() {
    this.ws?.close();
  }
}

async function evaluate(cdp, expression, timeoutMs = 30000) {
  const result = await cdp.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true
  }, timeoutMs);

  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text || "Runtime.evaluate failed");
  }
  return result.result?.value;
}

async function navigate(cdp, url) {
  const loaded = cdp.once("Page.loadEventFired", 45000).catch(() => null);
  await cdp.send("Page.navigate", { url });
  await loaded;
  await sleep(1500);
}

async function pageState(cdp) {
  return evaluate(cdp, `(() => ({
    title: document.title,
    url: location.href,
    text: document.body ? document.body.innerText : "",
    hasSearchInput: !![...document.querySelectorAll("input, textarea")].find((el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const type = (el.getAttribute("type") || "text").toLowerCase();
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none" && type !== "hidden";
    })
  }))()`);
}

async function extractResultsFromPage(cdp, keyword, state = null) {
  const blockTexts = await evaluate(cdp, `(() => {
    const visible = (el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
    };
    const selectors = [".resultplus", "[class*=resultplus]"];
    const seen = new Set();
    const blocks = [];
    for (const selector of selectors) {
      for (const el of document.querySelectorAll(selector)) {
        if (seen.has(el) || !visible(el)) continue;
        seen.add(el);
        const text = (el.innerText || el.textContent || "").trim();
        if (text && /(?:http|https|rtmp|rtsp):\\/\\//i.test(text)) blocks.push(text);
      }
    }
    return blocks;
  })()`);

  if (Array.isArray(blockTexts) && blockTexts.length > 0) {
    return extractResultsFromBlocks(blockTexts, keyword);
  }

  const fallbackState = state || await pageState(cdp);
  return extractResultsFromText(fallbackState.text, keyword);
}

async function writeDebugArtifacts(cdp, label, state) {
  const safeLabel = String(label || "page").replace(/[^a-z0-9_-]+/gi, "_");
  const basePath = resolveScraperPath(`runs/${todayDateString()}-${safeLabel}`);
  const textPath = `${basePath}.txt`;
  await ensureParentDir(textPath);
  await fs.writeFile(textPath, [
    `Title: ${state?.title || ""}`,
    `URL: ${state?.url || ""}`,
    "",
    state?.text || ""
  ].join("\n"), "utf8");

  let screenshotPath = null;
  try {
    const shot = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }, 15000);
    if (shot?.data) {
      screenshotPath = `${basePath}.png`;
      await fs.writeFile(screenshotPath, Buffer.from(shot.data, "base64"));
    }
  } catch {
    screenshotPath = null;
  }

  return { textPath, screenshotPath };
}

async function submitSearch(cdp, keyword) {
  const escaped = JSON.stringify(keyword);
  const prepared = await evaluate(cdp, `(() => {
    const visible = (el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const type = (el.getAttribute("type") || "text").toLowerCase();
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none" && type !== "hidden" && !el.disabled;
    };
    const inputs = [...document.querySelectorAll("input, textarea")].filter(visible);
    const scored = inputs
      .map((el) => {
        const data = [
          el.id,
          el.name,
          el.placeholder,
          el.getAttribute("aria-label"),
          el.className
        ].join(" ").toLowerCase();
        let score = 0;
        if (/search|keyword|query|m3u|iptv|搜索|查询|关键/.test(data)) score += 10;
        if ((el.getAttribute("type") || "text").toLowerCase() === "search") score += 5;
        return { el, score };
      })
      .sort((a, b) => b.score - a.score);
    const input = scored[0]?.el;
    if (!input) return { ok: false, reason: "search input not found" };
    input.focus();
    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true };
  })()`);

  if (!prepared?.ok) return prepared;

  await cdp.send("Input.insertText", { text: keyword });
  await sleep(300);

  const submitted = await evaluate(cdp, `(() => {
    const active = document.activeElement;
    if (!active) return { ok: false, action: "no-active-element" };
    active.dispatchEvent(new Event("input", { bubbles: true }));
    active.dispatchEvent(new Event("change", { bubbles: true }));
    const form = active.form;
    const visible = (el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none" && !el.disabled;
    };
    const buttons = [
      ...(form ? [...form.querySelectorAll("button, input[type=submit], input[type=button]")] : []),
      ...[...document.querySelectorAll("button, input[type=submit], input[type=button]")]
    ].filter(visible);
    const button = buttons.find((el) => /search|查询|搜索|submit|go/i.test([el.innerText, el.value, el.id, el.name, el.className].join(" "))) || buttons[0];
    if (button) {
      button.click();
      return { ok: true, action: "button-click" };
    }
    if (form?.requestSubmit) {
      form.requestSubmit();
      return { ok: true, action: "form-submit" };
    }
    return { ok: false, action: "press-enter" };
  })()`);

  if (!submitted?.ok) {
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      key: "Enter",
      code: "Enter"
    });
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      key: "Enter",
      code: "Enter"
    });
    return { ok: true, action: "enter" };
  }

  return submitted;
}

function hasLimitMarker(text, markers) {
  const defaults = [
    "查询过于频繁",
    "是时候休息一会了",
    "也好让我们也歇一歇",
    "您正在进行过于频繁的查询",
    "Too many requests",
    "Just a moment",
    "Not a Robot",
    "reCAPTCHA",
    "Cloudflare"
  ];
  return [...(markers || []), ...defaults].find((marker) => marker && String(text || "").includes(marker));
}

function buildQueries(config, args) {
  if (args.keyword || args.query) return [args.keyword || args.query];
  const queries = [];
  for (const channel of config.channels || []) {
    if (channel.enabled === false) continue;
    for (const query of channel.queries || [channel.key]) queries.push(query);
  }
  const max = args.all ? (config.dailyMaxQueries || queries.length) : Number(args.limit || 1);
  return queries.slice(0, Math.max(1, Math.min(max, queries.length)));
}

async function writeRunPayload(payload) {
  const outputPath = resolveScraperPath("runs/latest-results.json");
  await writeJson(outputPath, payload);
  return outputPath;
}

export async function runTonkiangCdp(args = {}) {
  const config = await loadConfig(args.config ? resolveScraperPath(args.config) : undefined);
  const cdpBase = args.cdp || DEFAULT_CDP;
  const siteUrl = args.url || config.site?.url || "https://tonkiang.us/m3u8.html";
  const queries = buildQueries(config, args);
  const dryRun = Boolean(args["dry-run"]);
  const notes = [];
  const queryRuns = [];

  await ensureChrome(cdpBase, {
    autoStart: !args["no-auto-start"],
    url: siteUrl,
    timeoutMs: args["chrome-timeout"] || 30000
  });
  const target = args.reuse !== false && !args.fresh
    ? (await findExistingTarget(cdpBase)) || await createTarget(cdpBase, siteUrl)
    : await createTarget(cdpBase, siteUrl);
  const wsUrl = target.webSocketDebuggerUrl;
  if (!wsUrl) throw new Error("Chrome did not return a webSocketDebuggerUrl for the new tab.");

  const cdp = new CdpClient(wsUrl);
  await cdp.connect();

  try {
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Input.setIgnoreInputEvents", { ignore: false }).catch(() => null);
    if (args.extractCurrent) {
      const current = await pageState(cdp);
      const keyword = args.keyword || args.query || (config.channels?.[0]?.queries?.[0]) || "";
      const items = await extractResultsFromPage(cdp, keyword, current);
      const payload = {
        site: config.site?.name || "tonkiang",
        status: "ok",
        browserBackend: "chrome-cdp",
        runDate: todayDateString(),
        queries: [{ keyword, status: "ok", items }],
        notes: [`Extracted current tab without searching: ${current.title || current.url || ""}`]
      };
      const inputPath = await writeRunPayload(payload);
      let mergeSummary = null;
      if (!dryRun) {
        mergeSummary = await mergeResults({ args: {
          config: args.config,
          input: "runs/latest-results.json",
          replace: args.replace,
          "ignore-dates": args["ignore-dates"],
          "validate-streams": args["validate-streams"],
          "probe-timeout": args["probe-timeout"],
          "probe-candidates": args["probe-candidates"],
          ffprobe: args.ffprobe,
          ffmpeg: args.ffmpeg,
          "visual-check": args["visual-check"],
          "no-visual-check": args["no-visual-check"],
          "visual-timeout": args["visual-timeout"],
          "stability-check": args["stability-check"],
          "no-stability-check": args["no-stability-check"],
          "stability-duration": args["stability-duration"],
          "stability-timeout": args["stability-timeout"],
          "keep-unstable": args["keep-unstable"],
          "validation-log": args["validation-log"]
        } });
      }
      return { status: payload.status, inputPath, payload, mergeSummary };
    }

    await navigate(cdp, siteUrl);

    let state = await pageState(cdp);
    let marker = hasLimitMarker(`${state.title}\n${state.text}`, config.site?.limitMarkers);
    if (marker) {
      const debug = await writeDebugArtifacts(cdp, "limited-initial", state);
      const payload = {
        site: config.site?.name || "tonkiang",
        status: "limited",
        browserBackend: "chrome-cdp",
        notes: [`Stopped before searching because page contains limit marker: ${marker}`, `Debug text: ${debug.textPath}`, debug.screenshotPath ? `Debug screenshot: ${debug.screenshotPath}` : null].filter(Boolean),
        queries: []
      };
      const inputPath = await writeRunPayload(payload);
      if (!dryRun) await mergeResults({ args: { config: args.config, input: "runs/latest-results.json" } });
      return { status: "limited", inputPath, payload };
    }

    if (!state.hasSearchInput) {
      const debug = await writeDebugArtifacts(cdp, "no-search-input", state);
      const payload = {
        site: config.site?.name || "tonkiang",
        status: "error",
        browserBackend: "chrome-cdp",
        notes: ["No visible search input found on initial page.", `Page title: ${state.title || ""}`, `Page URL: ${state.url || ""}`, `Debug text: ${debug.textPath}`, debug.screenshotPath ? `Debug screenshot: ${debug.screenshotPath}` : null].filter(Boolean),
        queries: []
      };
      const inputPath = await writeRunPayload(payload);
      if (!dryRun) await mergeResults({ args: { config: args.config, input: "runs/latest-results.json" } });
      return { status: "error", inputPath, payload };
    }

    for (const keyword of queries) {
      await navigate(cdp, siteUrl);
      const before = await pageState(cdp);
      marker = hasLimitMarker(`${before.title}\n${before.text}`, config.site?.limitMarkers);
      if (marker) {
        notes.push(`Stopped before ${keyword}: limit marker ${marker}`);
        break;
      }

      const submit = await submitSearch(cdp, keyword);
      if (!submit.ok) {
        queryRuns.push({ keyword, status: "error", failureReason: submit.reason || submit.action || "submit failed", items: [] });
        break;
      }

      await sleep(Number(args.wait || 5000));
      state = await pageState(cdp);
      marker = hasLimitMarker(`${state.title}\n${state.text}`, config.site?.limitMarkers);
      if (marker) {
        queryRuns.push({ keyword, status: "limited", failureReason: marker, items: [] });
        notes.push(`Stopped after ${keyword}: limit marker ${marker}`);
        break;
      }

      const items = await extractResultsFromPage(cdp, keyword, state);
      queryRuns.push({ keyword, status: "ok", items });

      if (queries.length > 1) {
        const delay = randomInt(config.delaySeconds?.min || 8, config.delaySeconds?.max || 20);
        await sleep(delay * 1000);
      }
    }

    const payload = {
      site: config.site?.name || "tonkiang",
      status: queryRuns.some((run) => run.status === "ok") ? "ok" : (notes.length ? "limited" : "no-results"),
      browserBackend: "chrome-cdp",
      runDate: todayDateString(),
      queries: queryRuns,
      notes
    };
    const inputPath = await writeRunPayload(payload);
    let mergeSummary = null;
    if (!dryRun) {
      mergeSummary = await mergeResults({ args: {
        config: args.config,
        input: "runs/latest-results.json",
        replace: args.replace,
        "ignore-dates": args["ignore-dates"],
        "validate-streams": args["validate-streams"],
        "probe-timeout": args["probe-timeout"],
        "probe-candidates": args["probe-candidates"],
        ffprobe: args.ffprobe,
        ffmpeg: args.ffmpeg,
        "visual-check": args["visual-check"],
        "no-visual-check": args["no-visual-check"],
        "visual-timeout": args["visual-timeout"],
        "stability-check": args["stability-check"],
        "no-stability-check": args["no-stability-check"],
        "stability-duration": args["stability-duration"],
        "stability-timeout": args["stability-timeout"],
        "keep-unstable": args["keep-unstable"],
        "validation-log": args["validation-log"]
      } });
    }
    return { status: payload.status, inputPath, payload, mergeSummary };
  } finally {
    cdp.close();
  }
}

if (isMainModule(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const result = await runTonkiangCdp(args);
  console.log(JSON.stringify({
    status: result.status,
    inputPath: result.inputPath,
    captured: result.payload.queries.reduce((sum, query) => sum + (query.items?.length || 0), 0),
    queries: result.payload.queries.map((query) => ({
      keyword: query.keyword,
      status: query.status,
      found: query.items?.length || 0,
      failureReason: query.failureReason || null
    })),
    notes: result.payload.notes,
    mergeSummary: result.mergeSummary
  }, null, 2));
}
