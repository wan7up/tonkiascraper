---
name: tonkiang-live-source
description: 通过本机 Chrome CDP 采集 tonkiang.us 的直播源，合并去重、30 天修剪、黑名单过滤，用 ffprobe 验证并按频道上限生成 tvo.m3u 与 data.csv；覆盖触发场景、前置条件、定时任务、输出说明与已知坑。
---

# SKILL：Tonkiang 直播源采集与播放列表生成

本文件是给**别的 agent / 使用者**照做的操作手册。配套脚本在本仓库 `scripts/`，
`README.md` 提供中文快速开始；本仓库只包含 tonkiang 主线，不含其他采集渠道脚本，
也不含任何本地凭据文件。

> **一句话心智模型**
> 用本机 Chrome（CDP）在 tonkiang.us 逐个关键词搜索并抽取结果 →
> `merge_results` 按 URL 合并去重、应用频道排除规则、黑名单过滤、按 30 天与
> 每关键词上限修剪 → `generate_playlist` 用 ffprobe 验证候选源、按频道取前 N 条
> → 产出 `tvo.m3u`、`data.csv`，同时更新 `data/streams.json` 与运行日志。

---

## 0. 触发场景

在下列任一情况下加载并按本手册执行：

- 用户要求「采集 / 更新 tonkiang 直播源」「生成 tvo.m3u / data.csv / IPTV 播放列表」。
- 已有 `data/streams.json` 或 `tvo.m3u`，需要重新验证选源、修剪旧源、过滤不可达源。
- 需要给采集流程加每日定时任务，或排查采集失败、播放列表为空、频道缺源。
- 需要把采集流程整理成可交接、可公开的 skill 仓库。

**不适用**：需要采集 tonkiang 以外的渠道、需要 Telegram/CatVOD 同步、
或要求绕过站点验证码 / 访问频率限制的请求。本流程不包含也不应加入此类能力。

---

## 1. 前置条件

| 依赖 | 要求 | 说明 |
| --- | --- | --- |
| Node.js | 建议 22+ | 脚本直接使用内置 `fetch` 与 `WebSocket`，需较新的 Node 运行时 |
| Chrome / Chromium | 本机可启动 | 以 `--remote-debugging-port=9222` 开放 CDP；脚本默认连接 `http://127.0.0.1:9222` |
| ffprobe | 在系统 `PATH` 中 | `--validate-streams` 或 `generate_playlist --validate` 必须；也可用 `FFPROBE_PATH` 指定 |
| ffmpeg | 可选 | 仅启用稳定性检查 `stabilityCheck` 或画面检查 `visualCheck` 时需要；可用 `FFMPEG_PATH` 指定 |

初始化本地配置（`config/channels.json` 已加入 `.gitignore`，**不要提交**）：

```bash
cp config/channels.example.json config/channels.json
```

`config/channels.example.json` 保留了频道结构、查询词、排除词、分组、台标、
每频道上限与保留天数等；`playlist.ffprobePath` / `playlist.ffmpegPath` 默认是系统命令
`ffprobe` / `ffmpeg`，按 `PATH` 查找，不依赖任何本地绝对路径。
`visualCheck.enabled` 与 `stabilityCheck.enabled` 默认关闭；需要时自行安装 ffmpeg
并在配置里填入本地模板路径后再打开。

---

## 2. 端到端流程

### 步骤 1：启动带 CDP 的 Chrome

```bash
google-chrome \
  --remote-debugging-port=9222 \
  --user-data-dir=./runs/chrome-profile-9222 \
  https://tonkiang.us/m3u8.html
```

- 也可以不手动启动，直接运行 `run_tonkiang_cdp.mjs`，脚本会尝试拉起系统 Chrome
  （可用 `CHROME_PATH` 指定 Chrome 可执行文件）。
- 已有 CDP 9222 时脚本会复用匹配 `tonkiang.us` 的标签页；需要新开标签可加 `--fresh`。
- 服务器 / cron 无桌面环境时，先用 `--headless=new` 启动 Chrome 并保持常驻，
  再以 `--no-auto-start` 运行采集脚本。

### 步骤 2：CDP 采集 tonkiang.us

```bash
# 完整采集：配置里所有启用频道的查询词（受 dailyMaxQueries 限制）
node scripts/run_tonkiang_cdp.mjs --all --validate-streams

# 只采前 2 个查询词，先不写库（预演）
node scripts/run_tonkiang_cdp.mjs --limit 2 --dry-run

# 单关键词采集
node scripts/run_tonkiang_cdp.mjs --keyword 翡翠台 --validate-streams
```

行为说明：

1. 打开 `site.url`（默认 `https://tonkiang.us`），确认页面有搜索框；
   命中 `site.limitMarkers`（如「查询过于频繁」、`reCAPTCHA`、`Cloudflare`）时
   立即停止，并把页面文本/截图写入 `runs/`。
2. 逐关键词填写搜索框、等待结果（`--wait`，默认 5000ms）、抽取可见结果块中的
   流地址、频道名与检测日期。
3. 输出 `runs/latest-results.json`；非 `--dry-run` 时自动调用 `merge_results`。
4. 多个查询词之间按 `delaySeconds.min`～`delaySeconds.max` 随机等待，默认 8～20 秒。

常用参数：`--config <path>`、`--cdp <url>`、`--url <site>`、`--limit N`、`--all`、
`--keyword <词>`、`--dry-run`、`--extract-current`、`--replace`、`--ignore-dates`、
`--validate-streams`、`--probe-timeout <ms>`、`--probe-candidates <N>`、
`--ffprobe <path>`、`--ffmpeg <path>`、`--validation-log <path>`。

### 步骤 3：合并去重、30 天修剪、黑名单过滤

`run_tonkiang_cdp.mjs` 采集后会自动执行；也可以对已有抓取结果手动执行：

```bash
node scripts/merge_results.mjs \
  --input runs/latest-results.json \
  --validate-streams
```

合并规则（按 URL 去重）：

- **标准化**：清理频道名、校验 URL、识别 `m3u8/m3u/flv/rtmp/rtsp` 类型。
- **黑名单过滤**：读取 `config/blocked_urls.txt`（每行一个 URL，`#` 注释），
  新采集命中的跳过，已入库的从数据库清理，防止每日采集把不可达源复活。
- **频道排除规则**：命中的频道若 `channel` 含 `excludeNameIncludes`（如
  翡翠台排除「华丽 / 北美」、VIU 排除「6 / SIX」），数据库与播放列表都不收录。
- **30 天修剪**：只保留站点检测日期在最近 `daysLimit`（默认 30）天内的源；
  没有有效日期的源也会被修剪（可用 `--ignore-dates` 忽略采集日期，但保留期内
  仍需有有效日期才会留下）。
- **每关键词上限**：同一关键词最多保留 `maxPerKeyword`（默认 20）条，
  按站点日期、再按 `lastSeenAt` 从新到旧截断。
- 写入 `data/streams.json`（长期库）与 `data.csv`（列：`Keyword,Channel,Date,URL`），
  再调用 `generatePlaylist` 生成播放列表，并写 `runs/<YYYY-MM-DD>.md` 日志。
- `--replace` 会丢弃现有库只保留本次结果，谨慎使用；`--dry-run` 只返回汇总不写文件。

### 步骤 4：ffprobe 验证选源，每频道取上限条数

`merge_results --validate-streams` 会带着验证参数调用 `generate_playlist`；
也可以直接对现有数据库重跑：

```bash
node scripts/generate_playlist.mjs --validate --validation-log runs/validation.json
```

选源逻辑：

1. 启用频道按 `matchNames` / `excludeNameIncludes` 过滤候选，按
   `preferredUrlIncludes`（默认优先 `jdshipin.com`）、日期、`lastSeenAt` 排序。
2. 对候选逐个跑 `ffprobe`（超时 `playlist.probeTimeoutMs`，默认 20000ms），
   要求返回可播放的视频或音频流；对 HLS 识别失败会自动加 `-f hls` 重试一次。
3. 通过后按分辨率、是否有音视频、源日期、配置优先级打分，取前
   `channel.maxCountPerChannel`（默认 `playlist.maxCountPerChannel`，示例为 6）条。
4. `playlist.maxProbePerChannel` 为 0 表示**验证全部候选**，候选多时很慢；
   建议按需设为 10 之类的上限（或命令行 `--probe-candidates 10`）。
5. 可选检查：`stabilityCheck` 用 ffmpeg 解一段流评估帧数/时长/速度；
   `visualCheck` 用 ffmpeg 抽帧与本地坏帧模板比对。两者默认关闭，启用需 ffmpeg。
6. 写入 `tvo.m3u`（含 `#EXTM3U` EPG 头、`#EXTINF` 频道名/台标/分组、流 URL）。
7. `--no-visual-check` / `--no-stability-check` 可临时关闭对应检查；
   `--keep-unstable` 允许保留稳定性不足的源。

### 步骤 5：确认输出

| 文件 | 说明 |
| --- | --- |
| `tvo.m3u` | 最终播放列表，每频道最多上限条数 |
| `data.csv` | 长期库的扁平表：`Keyword,Channel,Date,URL` |
| `data/streams.json` | 长期库完整记录（含首次/最近发现时间、检测时间等） |
| `runs/latest-results.json` | 最近一次采集原始结果 |
| `runs/<YYYY-MM-DD>.md` | 合并汇总日志（采集/接受/新增/修剪/排除/黑名单数量、查询明细） |
| `runs/validation.json` | 可选，`--validation-log` 指定的逐频道验证明细 |
| `runs/<日期>-<原因>.txt/.png` | 命中限流/找不到搜索框时的调试现场 |

辅助脚本：

```bash
# 从页面文本文件或 stdin 单独抽取结果，便于排查解析问题
node scripts/extract_results.mjs --input runs/page.txt --keyword 翡翠台
# 将抽取结果合并进库（不重新抓网页）
node scripts/merge_results.mjs --input runs/latest-results.json --validate-streams
```

---

## 3. 定时跑法（cron 示例）

先手动确认一次完整流程能跑通，再把命令挂到 crontab。日志与产物在仓库内
`runs/`，需提前 `mkdir -p runs`。cron 环境通常没有交互式 `DISPLAY` 与自定义 `PATH`，
建议在 crontab 顶部显式声明：

```cron
SHELL=/bin/bash
PATH=/usr/local/bin:/usr/bin:/bin
# 每天 03:00 全量采集并验证（工作目录按实际部署路径替换）
0 3 * * * cd "$HOME/tonkiang-skill" && mkdir -p runs && flock -n /tmp/tonkiang-collect.lock node scripts/run_tonkiang_cdp.mjs --all --validate-streams >> runs/cron.log 2>&1
```

注意：

- 无桌面环境时，cron 之前要有一个常驻的 headless Chrome：
  `google-chrome --headless=new --remote-debugging-port=9222 --user-data-dir=./runs/chrome-profile-9222 about:blank &`
  （由系统服务或会话启动即可，不要在采集命令里用 `nohup` 常驻）。
- 全量验证可能耗时较长，`flock -n` 防止上一次没跑完又重入。
- 需要降低频率时可以把 cron 改成每周、或减小 `dailyMaxQueries` / 用 `--limit`。
- 每次运行按 `delaySeconds` 在查询间随机等待；不要为了提速把间隔调成 0，
  否则容易触发站点限流或 reCAPTCHA。

---

## 4. 已知坑与排查

### 4.1 云端/服务器 ffprobe 通过 ≠ 本地网络能播

`ffprobe` 只能证明**运行验证的那台机器**当时能拉到流；源站可能按 IP 段、地区、
运营商或 UA/Referer 限制。云端验证通过的源，在国内家宽或目标播放设备上仍可能
超时、黑屏、花屏或被源站拒绝。

- 不要直接把云端验证结果当成「可用」交付给本地用户。
- 在**目标观看网络**里实际播放测试（播放器 / `ffprobe` / `curl -I` 均可），
  确认不可达后加入黑名单，再重跑 `merge_results` 清理。
- 已知源站可能封锁服务器/云厂商 IP；此时优先用本地网络验证和筛选。

### 4.2 建议本地实测建立黑名单

- `config/blocked_urls.txt` 每行一个完整 URL，必须与库中 `url` 完全一致（含查询串）。
- 仓库里的 `config/blocked_urls.txt` 只有格式注释，**没有真实名单**；请按你所在
  网络的实测结果维护，不要照搬他人名单（网络与时效不同，容易误伤）。
- 误伤恢复：删掉对应行，重跑 `node scripts/merge_results.mjs --input runs/latest-results.json`
  （或 `--replace` 重新采集前先确认）即可让该 URL 重新进入。
- 黑名单只在合并/修剪时生效；只改黑名单不会立刻改 `tvo.m3u`，要跑一次合并或
  `generate_playlist`。

### 4.3 reCAPTCHA / 频率限制 / Cloudflare

- tonkiang.us 可能返回人机验证、Cloudflare 挑战或「查询过于频繁」等提示。
  脚本会检测 `site.limitMarkers` 并停止后续查询，返回 `status: "limited"`，
  同时在 `runs/` 写 `<日期>-limited-initial.txt/.png`（或 `no-search-input`）。
- 处理方式：等待一段时间再跑；确认 `delaySeconds` 不要太短；降低
  `dailyMaxQueries`；使用正常 Chrome 用户配置（不要用被污染的自动化 profile）。
- **不要**尝试绕过验证码或高频重试；采集失败就保留上次数据库，等下次窗口再试。
- 若初始页找不到搜索框，可能是页面结构变化或被拦截，先看 `runs/` 下的调试文本与截图。

### 4.4 源站 IP 封锁、地域限制与临时失效

- 很多源会封云主机 IP、只允许特定地区/运营商，或对非浏览器 UA 返回空内容。
- HLS 地址可能缺失签名、过期或被源站下线；脚本会用 VLC UA 并尝试 HLS fallback，
  仍失败则记为不可用候选。
- 若某频道长期 0 条：检查候选是否被 `excludeNameIncludes` 误排除、黑名单是否过宽、
  `daysLimit` 是否太短、以及 ffprobe 是否真的可执行（`ffprobe -version`）。
- 验证太慢时先降低 `maxProbePerChannel` 或 `probeTimeoutMs`；
  启用稳定性/画面检查前确认系统有 `ffmpeg`，否则会报 `ffmpeg-not-found`。

### 4.5 Chrome / CDP 相关

- 端口不是 9222 时用 `--cdp http://127.0.0.1:<port>`；非本机 CDP 不会自动拉起 Chrome。
- 脚本自动拉起依赖系统 Chrome 路径或 `CHROME_PATH`；找不到时错误信息会给出
  手动启动命令。
- 页面残留旧结果或状态异常时用 `--fresh` 新开标签，或重启 Chrome profile。
- 采集调试产物在 `runs/` 下，排查完再清理；不要提交 `runs/`、`data/`、播放列表与本地配置。

---

## 5. 安全与仓库约定

- 本仓库是**脱敏示例**：不包含 `config/channels.json`、任何 `*.local.json`、
  配置凭据、真实黑名单或历史采集数据。
- 运行时的本地配置、数据库、日志、Chrome profile 均已在 `.gitignore` 排除。
- 上报脚本问题时，请附脱敏后的日志片段，不要贴出本地黑名单、完整播放列表或
  任何私网/个人路径。
- 本仓库只保留 tonkiang 主线脚本，不包含 CatVOD / Telegram 相关脚本，也不要
  在 issue / PR 中提交此类集成或凭据。
