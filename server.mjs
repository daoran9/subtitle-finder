import { SourceAccounts, loggedIn, avLimit, assrtIssue } from "./lib/source-accounts.mjs";
import { AsyncLocalStorage } from "async_hooks";
import { createHash } from "crypto";
import { lookup as dnsLookup } from "dns";
import { createReadStream, promises as fsPromises } from "fs";
import { createServer } from "http";
import http from "http";
import https from "https";
import path from "path";
import { fileURLToPath } from "url";
import { TextDecoder } from "util";
import { inflateRawSync } from "zlib";
import iconv from "iconv-lite";
import SevenZip from "7z-wasm";
import unrar from "node-unrar-js";
import packageInfo from "./package.json" with { type: "json" };
import { SubtitleLibrary, shiftLocalSubtitle } from "./lib/subtitle-library.mjs";
import { createRuntimeStore } from "./lib/runtime-store.mjs";
import { TEXT_SUBTITLE_EXTENSIONS as SUBTITLE_EXTENSIONS } from "./public/media-library.js";
export { mobileSubtitleLibrary } from "./lib/subtitle-library.mjs";
export { mobileStorage } from "./lib/drive115-vault.mjs";
import { DriveLibrary } from "./lib/drive115-library.mjs";
import { driveVault } from "./lib/drive115-vault.mjs";
import { openDriveFile, fingerprintRanges, readDriveSubtitle } from "./lib/drive115-read.mjs";
import { combined, includesSource, normalizeSource } from "./public/source-groups.js";
import { Drive115 } from "./lib/drive115.mjs";
import { directoryController } from "./lib/drive115-directory.mjs";
import { markupFormat, markupToSrt } from "./lib/subtitle-markup.mjs";
import {
  buildConvertedSubtitleFileName,
  convertSubtitleChinese,
  validateSubtitleText, isTorrent,
  incompleteSubtitleReason,
} from "./lib/subtitle-tools.mjs";
import {
  buildAvSearchTerms,
  extractAvIdentity,
  sameAvIdentity,
} from "./public/av-identity.js";
import { buildSubtitleBaseName, scoreArchiveSubtitle, scoreSubtitleCandidate } from "./public/subtitle-rules.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const { readFile, stat } = fsPromises;
const PUBLIC_DIR = path.join(__dirname, "public");
const HOST = "127.0.0.1";
const DEFAULT_PORT = Number(process.env.PORT || 8765);
const REQUEST_TIMEOUT_MS = 16000;
const SOURCE_SEARCH_TIMEOUT_MS = 6000;
const OVERALL_SEARCH_TIMEOUT_MS = 12000;
const ADDIC7ED_TIMEOUT_MS = 45000;
const addicLanguages = new Map(Object.entries({
  "en": "English",
  "ja": "Japanese",
  "zh-CN": "Chinese (Simplified)",
  "zh-TW": "Chinese (Traditional)",
  "fr": "French",
  "es": "Spanish",
  "es-419": "Spanish (Latin America)",
  "it": "Italian",
  "de": "German",
  "pt": "Portuguese",
  "pt-BR": "Portuguese (Brazilian)",
  "ru": "Russian",
  "ar": "Arabic",
  "tr": "Turkish",
  "nl": "Dutch",
  "pl": "Polish",
  "sv": "Swedish",
  "bg": "Bulgarian",
  "ro": "Romanian",
  "el": "Greek",
  "hu": "Hungarian"
}));
const SUBHD_SEARCH_TIMEOUT_MS = 24000;
const SUBHD_SESSION_RETRY_DELAY_MS = 350;
const RESULT_CACHE = new Map();
let library, cloudLibrary;
const SUBTITLE_PAYLOAD_CACHE = new Map();
const pendingSubtitleReads = new Map();
// 站点未声明重置时刻。只记住实际收到的日限额，冷读取由用户手动重试。
const sourceAccess = new AsyncLocalStorage();
let accounts;
const AV_QUOTA_MESSAGE = "AVSubtitles 今日匿名下载额度已用完，请稍后手动重试或改用其他来源";
const STRICT_CATALOG_SOURCE_KEYS = new Set(["thunder", "subtitlecat", "avsubtitles", "aiyi", "subhd", "tvsubtitles"]);
const SEARCH_CACHE_TTL_MS = 30 * 60 * 1000;
const SEARCH_CACHE_PARTIAL_TTL_MS = 5 * 60 * 1000;
const SUBTITLE_PAYLOAD_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_RESULT_CACHE_ENTRIES = 2000;
const MAX_SUBTITLE_PAYLOAD_CACHE_ENTRIES = 40;
const MAX_FETCH_REDIRECTS = 5;
const YIFY_BASE_URL = "https://yifysubtitles.ch";
const SUBF2M_BASE_URL = "https://subf2m.co";
const MOVIE_SUBTITLES_BASE_URL = "https://www.moviesubtitles.org";
const MOVIE_SUBTITLES_SEARCH_URL = "https://www.moviesubtitles.org/search.php";
const TV_SUBTITLES_BASE_URL = "https://www.tvsubtitles.net";
const ADDIC7ED_BASE_URL = "https://www.addic7ed.com";
const AV_SUBTITLES_BASE_URL = "https://www.avsubtitles.com";
const AIYI_BASE_URL = "https://www.aiyi1.com";
const SUBHD_BASE_URL = "https://subhd.tv";
const ASSRT_BASE_URL = "https://assrt.net";
const ASSRT_API_URL = "https://api.assrt.net/v1";
const ASSRT_DOH_PROVIDERS = [
  { address: "223.5.5.5", serverName: "dns.alidns.com", path: "/resolve" },
  { address: "1.1.1.1", serverName: "cloudflare-dns.com", path: "/dns-query" },
];
const SHOOTER_API_URL = "https://www.shooter.cn/api/subapi.php";
const XUNLEI_FINGERPRINT_URL = "http://sub.xmp.sandai.net:8000/subxl";
const RELEASES_URL = "https://github.com/daoran9/subtitle-finder/releases";
const LATEST_RELEASE_API = "https://api.github.com/repos/daoran9/subtitle-finder/releases/latest";
const UNRAR_WASM_PATH = path.join(__dirname, "vendor", "unrar.wasm");
const SEVEN_ZIP_WASM_PATH = path.join(__dirname, "vendor", "7zz.wasm");
let runtimePort = DEFAULT_PORT;
let runtimeStore = null;
let runtimePreferences = { scanVideoExclusionRules: [], scanFolderExclusionRules: [], subtitleExclusionKeywords: "", customDictionary: "", matchVideoName: true, autoConvertChinese: false, preferredChinese: "zh-CN" };
let unrarWasmBinaryPromise = null;
let sevenZipWasmBinaryPromise = null;
const assrtFileDnsCache = new Map();

const logger = {
  info: (...args) => console.info("[SubtitleFinder]", ...args),
  warn: (...args) => console.warn("[SubtitleFinder]", ...args),
  error: (...args) => console.error("[SubtitleFinder]", ...args),
};

const browserHeaders = {
  "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "zh-CN,zh;q=0.9,en;q=0.7",
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
};

const yifyLanguageAliases = {
  "zh-CN": ["Chinese", "Chinese (Simplified)", "Chinese Bilingual", "Chinese BG code"],
  "zh-TW": ["Chinese", "Chinese (Traditional)", "Chinese Bilingual", "Big 5 code", "Chinese BG code"],
  en: ["English"],
  ja: ["Japanese"],
};

const subf2mLanguagePaths = {
  en: "english",
  ja: "japanese",
};

const movieSubtitlesLanguageCodes = {
  en: "en",
};

const tvSubtitlesLanguageCodes = {
  "zh-CN": "cn",
  "zh-TW": "cn",
  en: "en",
  ja: "jp",
};

const TITLE_ALIAS_GROUPS = [
  ["Daria", "拽妹黛薇儿", "拽妹黛薇兒", "拽妹黛薇尔"],
  ["Friends", "老友记", "老友記", "六人行"],
  ["The Big Bang Theory", "生活大爆炸", "天才理论传"],
  ["Game of Thrones", "权力的游戏", "權力的遊戲", "冰与火之歌"],
  ["Breaking Bad", "绝命毒师", "絕命毒師", "制毒师"],
  ["Better Call Saul", "风骚律师", "絕命律師", "绝命律师"],
  ["The Simpsons", "辛普森一家", "辛普森家庭"],
  ["Futurama", "飞出个未来", "飛出個未來"],
  ["Rick and Morty", "瑞克和莫蒂", "瑞克与莫蒂"],
  ["South Park", "南方公园", "南方四贱客"],
  ["Stranger Things", "怪奇物语", "怪奇物語"],
  ["The Office", "办公室", "辦公室", "爆笑办公室"],
  ["House M.D.", "House", "豪斯医生", "怪医豪斯"],
  ["Sherlock", "神探夏洛克", "新福尔摩斯"],
  ["Doctor Who", "神秘博士", "异世奇人"],
  ["Black Mirror", "黑镜", "黑鏡"],
  ["Westworld", "西部世界"],
  ["The Last of Us", "最后生还者", "最後生還者"],
  ["The Bear", "熊家餐馆", "大熊餐厅"],
];
const TITLE_ALIAS_FAMILY_LOOKUP = buildTitleAliasFamilyLookup();
const MAX_QUERY_VARIANTS = 12;
const MAX_TV_SEASON_PAGES = 12;
const runtimeFetch = globalThis.fetch || nodeFetchCompat;

/*
 * ================================================================================
 * 步骤1：启动本地服务
 * ================================================================================
 * 目标：
 * 1) 提供静态前端页面
 * 2) 提供字幕搜索、预览、下载接口
 */
export async function startServer(options = {}) {
  logger.info("开始启动本地字幕工具服务...");

  // 1.1 读取启动参数
  const host = options.host || HOST;
  const port = Number.isFinite(Number(options.port)) ? Number(options.port) : DEFAULT_PORT;

  // 1.2 初始化搜索缓存和批量任务存储
  const dataDir = options.dataDir || process.env.SUBTITLE_FINDER_DATA_DIR || path.join(__dirname, ".subtitle-finder-data");
  accounts = new SourceAccounts(dataDir, options.secureStorage, fetchWithTimeout);
  RESULT_CACHE.clear();
  addicPages.clear();
  SUBTITLE_PAYLOAD_CACHE.clear();
  runtimeStore = createRuntimeStore(dataDir);
  await runtimeStore.initialize();
  runtimePreferences = await runtimeStore.readPreferences();
  library = await new SubtitleLibrary(dataDir, options.mobileLibrary).open();
  const drive115 = new Drive115(options.drive115Fetch, options.secureStorage ? driveVault(dataDir, options.secureStorage) : null, {
    dataDir,
    checkpoint: options.secureStorage && (key => driveVault(dataDir, options.secureStorage, `drive115-scan-${key}.bin`)),
    onRead: row => logger.info("115 目录读取", row),
  });

  cloudLibrary = new DriveLibrary(drive115, options.secureStorage &&
    (key => driveVault(dataDir, options.secureStorage, `drive115-library-${key}.bin`)));

  const hasDriveLibrary = options.secureStorage && (await fsPromises.readdir(dataDir).catch(() => []))
    .some(name => /^drive115-library-[a-f0-9]{64}\.bin$/.test(name));
  drive115.hasSavedLibrary = Boolean(hasDriveLibrary);

  // 1.3 创建 HTTP 服务
  const server = createServer(async (req, res) => {
    try {
      const authorized = req.headers["x-source-session"] === accounts.key;
      await sourceAccess.run(authorized, () => routeRequest(req, res, drive115));
    } catch (error) {
      logger.error("请求处理失败", error);
      sendJson(res, 500, { error: "服务内部错误", detail: String(error?.message || error) });
    }
  });

  // 1.4 监听本地端口
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  // 1.5 返回真实监听地址
  const address = server.address();
  runtimePort = typeof address === "object" && address ? address.port : port;
  const url = `http://${host}:${runtimePort}`;
  logger.info(`服务启动完成: ${url}`);
  server.once("close", library.close.bind(library));
  return { server, host, port: runtimePort, url, drive115, library, accounts };
}

// 只取消本次搜索或校验发起的读取，不影响同一批次的其他任务及已开始的保存。
const remoteReads = new AsyncLocalStorage();

async function withRemoteReads(task, response) {
  const parent = remoteReads.getStore();
  const scope = { closed: false, stops: new Set() };
  function stop() {
    scope.closed = true;
    for (const cancel of scope.stops) cancel();
    scope.stops.clear();
  }
  if (parent?.closed || response?.destroyed) throw new Error("读取已取消");
  parent?.stops.add(stop);
  response?.once("close", stop);
  try {
    return await remoteReads.run(scope, task);
  } finally {
    response?.removeListener("close", stop);
    parent?.stops.delete(stop);
    stop();
  }
}

async function routeRequest(req, res, drive115) {
  const url = new URL(req.url || "/", `http://${req.headers.host || `${HOST}:${runtimePort}`}`);

  /*
   * ================================================================================
   * 步骤2：分发 API 请求
   * ================================================================================
   * 目标：
   * 1) /api/search 执行多源搜索
   * 2) /api/preview 拉取字幕文本
   * 3) /api/download 下载原始字幕文件
   */
  logger.info("开始分发请求...", req.method, url.pathname);

  if (url.pathname.startsWith("/api/drive115/")) {
    await handleDrive115(req, res, url, drive115);
    return;
  }

  // 2.1 处理跨源预检
  if (req.method === "OPTIONS") {
    sendEmpty(res, 204);
    logger.info("请求分发完成: options");
    return;
  }

  if (["/api/source-account", "/api/library", "/api/search", "/api/preview", "/api/download", "/api/validate"].includes(url.pathname)) {
    const allowed = [`http://127.0.0.1:${runtimePort}`, `http://localhost:${runtimePort}`, "http://localhost", "https://localhost", "capacitor://localhost"];
    if ((req.headers.origin && !allowed.includes(req.headers.origin)) || !allowed.includes("http://" + req.headers.host)) {
      return sendJson(res, 403, { error: "不允许的请求来源" });
    }
  }
  if (url.pathname === "/api/source-account") {
    res.setHeader("Cache-Control", "no-store");
    if (!sourceAccess.getStore() || req.method !== "POST") return sendJson(res, 403, { error: "请在应用内管理账号" });
    try {
      const body = await readJsonRequest(req, 2048);
      const status = await accounts.change(body);
      if (["addicLogin", "addicLogout"].includes(body.action)) {
        addicPages.clear();
        for (const [id, result] of RESULT_CACHE) if (result.source === "addic7ed") {
          RESULT_CACHE.delete(id);
          for (const key of SUBTITLE_PAYLOAD_CACHE.keys()) if (key.startsWith(id + "|")) SUBTITLE_PAYLOAD_CACHE.delete(key);
        }
      }
      if (["login", "logout", "forget", "check"].includes(body.action)) {
        const av = ["login", "logout"].includes(body.action);
        for (const [id, result] of RESULT_CACHE) {
          if (av ? result.source !== "avsubtitles" : !result.assrtToken || result.assrtToken === accounts.token) continue;
          if (!av) RESULT_CACHE.delete(id);
          for (const key of SUBTITLE_PAYLOAD_CACHE.keys()) if (key.startsWith(id + "|")) SUBTITLE_PAYLOAD_CACHE.delete(key);
        }
      }
      return sendJson(res, 200, status);
    } catch (error) {
      return sendJson(res, 400, { error: redactSensitiveUrl(error.message) });
    }
  }
  if (url.pathname === "/api/library") {
    if (req.method === "POST" && library.mobile) return sendJson(res, 200, await library.refresh());
    return sendJson(res, 200, library.status());
  }

  // 2.2 健康检查
  if (url.pathname === "/api/health") {
    sendJson(res, 200, { ok: true, port: runtimePort, version: packageInfo.version });
    logger.info("请求分发完成: health");
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/update") {
    try {
      sendJson(res, 200, await readLatestRelease());
    } catch {
      sendJson(res, 503, { error: "暂时无法检查更新，请稍后重试" });
    }
    return;
  }

  // 2.3 搜索字幕
  if (url.pathname === "/api/search") {
    if (sourceAccess.getStore() && accounts.yifyBrowser && url.searchParams.get("source") === "yify") res.setTimeout(320000);
    await withRemoteReads(() => handleSearch(req, url, res), res);
    logger.info("请求分发完成: search");
    return;
  }

  // 2.4 预览字幕
  if (url.pathname === "/api/preview") {
    // Android 内置 Node 默认 120 秒断开，浏览器重发会打断仍在进行的手动验证。
    if (sourceAccess.getStore() && (url.searchParams.get("resumeSubHd") === "1" ||
        (accounts.yifyBrowser && RESULT_CACHE.get(url.searchParams.get("id"))?.source === "yify"))) res.setTimeout(320000);
    await withRemoteReads(() => handlePreview(url, res), res);
    logger.info("请求分发完成: preview");
    return;
  }

  // 2.5 校验字幕结构
  if (url.pathname === "/api/validate") {
    await withRemoteReads(() => handleValidate(url, res), res);
    logger.info("请求分发完成: validate");
    return;
  }

  // 2.6 下载字幕
  if (url.pathname === "/api/download") {
    await handleDownload(url, res);
    logger.info("请求分发完成: download");
    return;
  }

  // 2.6 读取或保存批量任务状态
  if (url.pathname === "/api/state/batch") {
    await handleBatchState(req, res);
    logger.info("请求分发完成: batch state");
    return;
  }

  // 2.7 读取或保存通用设置
  if (url.pathname === "/api/settings") {
    await handleAppSettings(req, res);
    logger.info("请求分发完成: settings");
    return;
  }

  // 2.8 返回静态文件
  await serveStatic(url, res);
  logger.info("请求分发完成: static");
}

export async function readLatestRelease(request = fetchWithTimeout) {
  const headers = { "user-agent": "SubtitleFinder" };
  const response = await request(LATEST_RELEASE_API, {
    headers: { ...headers, accept: "application/vnd.github+json" },
    timeoutMs: 7000,
    allowErrorStatus: true,
  });
  let tag;
  let names;
  if (response.ok) {
    const release = await response.json();
    tag = release.tag_name;
    if (release.draft !== false || release.prerelease !== false || !/^v\d+\.\d+\.\d+$/.test(tag)) {
      throw new Error("不是可用的正式版本");
    }
    names = release.assets.filter((asset) => asset.state === "uploaded").map((asset) => asset.name);
  } else if (response.status === 429 || (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0")) {
    const head = { headers, method: "HEAD", redirect: "manual", allowErrorStatus: true, timeoutMs: 5000 };
    const latest = await request(`${RELEASES_URL}/latest`, head);
    const prefix = `${RELEASES_URL}/tag/`;
    const location = new URL(latest.headers.get("location") || "", RELEASES_URL).href;
    tag = location.startsWith(prefix) ? location.slice(prefix.length) : "";
    if (latest.status !== 302 || !/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error("找不到正式版本");

    const version = tag.slice(1);
    const assets = [`SubtitleFinder.Setup.${version}.exe`, `SubtitleFinder.${version}.exe`, `SubtitleFinder.Android.${version}.apk`];
    names = (await Promise.all(assets.map(async (name) => {
      const probe = await request(`${RELEASES_URL}/download/${tag}/${name}`, head);
      if (probe.status === 404) return null;
      const download = new URL(probe.headers.get("location") || "", RELEASES_URL);
      if (probe.status !== 302 || download.protocol !== "https:" || !download.hostname.endsWith(".githubusercontent.com")) {
        throw new Error("无法核对发布附件");
      }
      return name;
    }))).filter(Boolean);
  } else {
    throw new Error("无法读取正式版本");
  }

  const platforms = [];
  if (names.some((name) => /^SubtitleFinder.*\.exe$/i.test(name))) platforms.push("windows");
  if (names.some((name) => /^SubtitleFinder.*\.apk$/i.test(name))) platforms.push("android");
  return { version: tag.slice(1), platforms, url: `${RELEASES_URL}/tag/${tag}` };
}

async function handleDrive115(req, res, url, drive) {
  const origin = req.headers.origin;
  const allowedOrigins = [`http://127.0.0.1:${runtimePort}`, `http://localhost:${runtimePort}`, "http://localhost", "https://localhost", "capacitor://localhost"];
  if (origin && !allowedOrigins.includes(origin)) {
    sendJson(res, 403, { error: "不允许的请求来源" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") {
    sendEmpty(res, 204);
    return;
  }
  const action = url.pathname.slice("/api/drive115/".length);
  const controller = directoryController();
  const cancel = () => controller.abort();
  res.once("close", cancel);
  try {
    if (req.method === "GET" && action === "library") {
      if (url.searchParams.has("restore") && (drive.hasSavedLibrary || drive.writes.rows.length) && !drive.session) await drive.restore(controller.signal);
      return sendJson(res, 200, cloudLibrary.status());
    }
    if (req.method === "GET" && action === "pending") return sendJson(res, 200, {
      accountId: drive.session?.id, rows: drive.writes.list(drive.session),
    });
    if (req.method === "GET" && action === "status") return sendJson(res, 200, await drive.restore(controller.signal));
    if (req.method === "GET" && (action === "files" || action === "search")) {
      const parentId = url.searchParams.get("parentId") || "0";
      const offset = Number(url.searchParams.get("offset") || 0);
      const sort = url.searchParams.get("sort") ?? undefined;
      const page = action === "search"
        ? await drive.search(parentId, url.searchParams.get("q"), offset, sort, controller.signal)
        : await drive.browse(parentId, offset, sort, { signal: controller.signal, fresh: url.searchParams.get("fresh") === "1" });
      return sendJson(res, 200, page);
    }
    if (req.method === "GET" && (action === "scan" || action === "scan-status")) {
      const parentId = url.searchParams.get("parentId");
      const folderName = url.searchParams.get("folderName") || "";
      const { scanFolderExclusionRules, scanVideoExclusionRules } = runtimePreferences;
      if (action === "scan-status") {
        const key = drive.directory.scope(parentId, folderName, scanFolderExclusionRules, scanVideoExclusionRules);
        return sendJson(res, 200, { progress: drive.directory.status(key, url.searchParams.get("selected")) });
      }
      // Android Node 12 默认 120 秒断开空闲连接。整轮扫描只在末尾返回，单页仍有超时并支持取消。
      res.setTimeout(0);
      const start = url.searchParams.get("start")?.trim();
      const end = url.searchParams.get("end")?.trim();
      return sendJson(res, 200, await drive.scanFolder(parentId, scanFolderExclusionRules, folderName, {
        signal: controller.signal, resume: url.searchParams.get("resume"),
        start: start ? Number(start) : undefined,
        end: end ? Number(end) : undefined,
        videoExclusionRules: scanVideoExclusionRules,
      }));
    }
    if (req.method === "GET" && action === "qr-image") {
      const image = await drive.qrImage(url.searchParams.get("id"));
      res.writeHead(200, withCorsHeaders({ "content-type": image.contentType, "cache-control": "no-store", "x-content-type-options": "nosniff" }));
      res.end(image.buffer);
      return;
    }
    if (req.method !== "POST") return sendJson(res, 405, { error: "请求方法不支持" });
    if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) return sendJson(res, 415, { error: "需要 JSON 请求" });
    const body = await readJsonRequest(req, 16 * 1024);
    if (action === "library") return sendJson(res, 200, cloudLibrary.command(body));
    if (action === "verify") return sendJson(res, 200, await drive.verifyWrite(body.key, body.accountId));
    if (action === "fingerprint") return sendJson(res, 200, await fingerprintRanges(await openDriveFile(drive, body.item, true)));
    if (action === "subtitle") {
      const bytes = await drive.directory.read("subtitle", 0, 1,
        () => readDriveSubtitle(drive, body.item, controller.signal), controller.signal);
      if (isTorrent(bytes)) throw new Error("文件实际为 BT 种子，已排除");
      const decoded = decodeSubtitle(bytes, "", body.language || "zh-CN");
      const markup = markupFormat(decoded.text);
      const text = markup ? markupToSrt(decoded.text, body.language) : decoded.text;
      const fileName = markup ? path.parse(body.item.name).name + ".srt" : body.item.name;
      const validation = validateSubtitleText(text, { fileName });
      if (!validation.valid) throw new Error(validation.message);
      return sendJson(res, 200, { text, fileName, cueCount: validation.cueCount });
    }
    if (action === "monitor") {
      if (!drive.session) {
        const restored = await drive.restore(controller.signal);
        if (restored.restoreError) return sendJson(res, 400, { error: restored.restoreError, transient: restored.transient });
      }
      res.setTimeout(0);
      const files = await drive.directory.monitor(body.root, body.rules, body.parentId, controller.signal);
      return sendJson(res, 200, { files });
    }
    if (action === "login") return sendJson(res, 200, await drive.begin(body.app, body.remember === true));
    if (action === "cookie") return sendJson(res, 200, await drive.loginCookie(body.cookie, body.remember === true));
    if (action === "poll") return sendJson(res, 200, await drive.poll(body.id));
    if (action === "logout") { drive.logout(); return sendJson(res, 200, { ok: true }); }
    if (action === "save") {
      const result = RESULT_CACHE.get(String(body.resultId || ""));
      if (!result) return sendJson(res, 404, { error: "字幕结果已过期，请重新搜索" });
      const matchVideoName = typeof body.matchVideoName === "boolean" ? body.matchVideoName : runtimePreferences.matchVideoName;
      let validated;
      try {
        validated = await getValidatedSubtitlePayload({ ...result }, String(body.language || "zh-CN"),
          normalizeConversionTarget(body.conversion), { forSave: true, offset: body.offset });
      } catch (error) {
        const failure = subtitleFailure(error);
        return sendJson(res, 400, { ...failure, error: failure.detail });
      }
      const { payload } = validated;
      if (body.expectedHash && body.expectedHash !== subtitleContentHash(validated.decoded.text)) {
        return sendJson(res, 409, { error: "字幕正文已变化，请重新匹配后再保存", failureKind: "changed" });
      }
      const sourceName = body.video?.name || String(body.localName || "");
      const customName = sourceName && matchVideoName && ["media-server", "emby", "jellyfin", "plex"].includes(body.namingPreset);
      const named = customName ? { ...payload, fileName: buildSubtitleBaseName(sourceName, {
        preset: body.namingPreset, language: normalizeConversionTarget(body.conversion) || body.language || "zh-CN",
        source: result.source, languageProfile: result.languageProfile || {},
      }) + path.extname(payload.fileName) } : payload;
      return sendJson(res, 200, await drive.save(body.video, named, matchVideoName && !customName, body.accountId, body.destination, sourceName, {
        resultId: result.id, taskId: String(body.taskId || "").slice(0, 120),
        localName: body.video ? undefined : path.basename(sourceName).slice(0, 500),
        contentHash: subtitleContentHash(validated.decoded.text), monitor: body.monitor === true, automatic: body.automatic === true,
      }, body.monitor ? undefined : body.retryKey));
    }
    sendJson(res, 404, { error: "未找到接口" });
  } catch (error) {
    if (res.destroyed) return;
    const directory = ["files", "search", "scan", "monitor", "library"].includes(action);
    if (!directory && error.httpStatus && ["fingerprint", "subtitle", "save"].includes(action)) {
      logger.warn("115 请求未完成", { stage: action, status: error.httpStatus });
    }
    const status = directory && error.httpStatus >= 400 && error.httpStatus <= 599 ? error.httpStatus : 400;
    sendJson(res, status, { error: String(error.message || "115 操作失败"),
      stage: action, upstreamStatus: error.httpStatus, retryAt: error.retryAt,
      notSubmitted: action === "save" && !error.writeUnknown || undefined, writeUnknown: error.writeUnknown, pendingKey: error.pendingKey,
      transient: action === "monitor" && !error.retryAt && (error.network || error.retryablePage) || undefined,
      progress: action === "scan" ? error.progress : undefined });
  } finally {
    res.removeListener("close", cancel);
  }
}

async function handleSearch(req, url, res) {
  /*
   * ================================================================================
   * 步骤3：搜索字幕
   * ================================================================================
   * 目标：
   * 1) 读取关键词、字幕源、语言参数
   * 2) 并发查询多个免费字幕源
   * 3) 统一结果结构后返回前端
   */
  logger.info("开始搜索字幕...");

  // 3.1 读取搜索条件
  const query = (url.searchParams.get("q") || "").trim();
  let source;
  try { source = normalizeSource((url.searchParams.get("source") ?? "all").trim()); }
  catch (error) { return sendJson(res, 400, { error: error.message }); }
  const language = (url.searchParams.get("lang") || "zh-CN").trim();
  const limit = clamp(Number(url.searchParams.get("limit") || 40), 1, 100);
  const shooterHash = (url.searchParams.get("shooterHash") || "").trim();
  const thunderCid = (url.searchParams.get("thunderCid") || "").trim();
  const requestedVideoFileName = (url.searchParams.get("videoFileName") || "").trim();
  const videoFileName = sanitizeFileName(requestedVideoFileName || "video.mkv");
  const releaseName = (url.searchParams.get("releaseName") || videoFileName || query).trim();
  const requestedCatalogCode = (url.searchParams.get("catalogCode") || "").trim();
  const videoDurationMs = clamp(Number(url.searchParams.get("videoDurationMs") || 0), 0, 24 * 60 * 60 * 1000);
  if (sourceAccess.getStore() && (includesSource(source, "avsubtitles") || includesSource(source, "assrt"))) accounts.restore();
  const assrtToken = !includesSource(source, "assrt") ? "" : String(req.headers["x-assrt-token"] || (sourceAccess.getStore() && accounts.token) || "").trim().slice(0, 256);
  const metadataAliases = url.searchParams.getAll("alias").map((item) => String(item || "").trim()).filter(Boolean).slice(0, 8);
  const requestedEpisode = parseEpisodeQuery(query);
  const catalogIdentity = extractAvIdentity(requestedCatalogCode || query, {
    // 本地扫描传来的标准码保持保守，手动输入才允许 abc123 这类紧凑小写号码。
    allowLooseCode: !requestedCatalogCode,
  });
  const hasLocalVideo = Boolean(requestedVideoFileName) && url.searchParams.get("remote115") !== "1";

  if (!query) {
    sendJson(res, 400, { error: "请输入搜索字段或文件名" });
    logger.info("搜索字幕完成: 缺少关键词");
    return;
  }
  if (source === "shooter" && !shooterHash) {
    sendJson(res, 400, { error: "请先选择本地或 115 视频" });
    logger.info("搜索字幕完成: 射手网缺少视频指纹");
    return;
  }
  if (source === "thunder-fingerprint" && !thunderCid) {
    sendJson(res, 400, { error: "请先选择本地或 115 视频" });
    logger.info("搜索字幕完成: 迅雷缺少视频指纹");
    return;
  }

  // 3.2 优先复用相同搜索条件的有效缓存
  const batch = url.searchParams.get("batch") === "1";
  const automatic = batch && url.searchParams.get("automatic") === "1";
  if (source === "addic7ed" && sourceAccess.getStore()) accounts.restore();
  const addicSession = source === "addic7ed" && sourceAccess.getStore() && accounts.addic;
  const privateAv = sourceAccess.getStore() && (accounts.av.cookie || accounts.av.guestCookie) && includesSource(source, "avsubtitles");
  const searchCacheKey = buildSearchCacheKey({
    avSession: addicSession ? createHash("sha256").update(addicSession).digest("hex") : privateAv ? createHash("sha256").update(accounts.av.cookie || accounts.av.guestCookie).digest("hex") : undefined,
    batch, automatic,
    query,
    source,
    language,
    limit,
    shooterHash,
    thunderCid,
    videoFileName,
    releaseName,
    catalogCode: catalogIdentity?.canonicalCode || "",
    catalogSearchMode: catalogIdentity ? (hasLocalVideo ? "video-name" : "catalog-code") : undefined,
    videoDurationMs,
    metadataAliases,
    assrtToken,
  });
  // 在线缓存不保存本地文件信息。每次都从当前快照合并候选。
  function includeLibrary(online) {
    for (const [key, label, lib] of [["local", "本地库", library], ["drive115", "115 字幕库", cloudLibrary]]) {
      if (includesSource(source, key) && (source !== "all" || lib.status().roots.length)) {
        online = mergeLibrary(online, key, label, lib);
      }
    }
    return online;
  }
  function mergeLibrary(online, key, label, lib) {
    const start = Date.now();
    const context = { query, language, requestedEpisode, releaseName, catalogIdentity, videoDurationMs };
    const localVideoName = !batch && url.searchParams.get("manualQuery") === "1" ? "" : requestedVideoFileName;
    const local = lib.search({ query, videoFileName: localVideoName, automatic, limit })
      .map(row => attachQualityScore(row, context));
    const status = lib.status();
    const message = status.errors.join("；") || (!status.roots.length ? "请先添加字幕目录" : status.busy ? "索引更新中" : "");
    const elapsed = Date.now() - start;
    const fields = publicSearchResults(local, language);
    // 保持在线来源已有的片名和剧集顺序，精确本地命中优先保留一个展示位。
    const results = online.results.slice();
    let position = 0;
    for (const item of fields.results) {
      if (item.manualOnly) position = results.length;
      while (position < results.length && (results[position].qualityScore || 0) > (item.qualityScore || 0)) position++;
      results.splice(position++, 0, item);
    }
    if (fields.results.length && !fields.results[0].manualOnly && !results.slice(0, limit).some(item => item.source === key)) {
      results.splice(limit - 1, 0, fields.results[0]);
    }
    return { ...online, count: Math.min(limit, results.length), results: results.slice(0, limit),
      excludedCount: online.excludedCount + fields.excludedCount,
      sourceStats: [{ source: key, sourceLabel: label, count: fields.count, matchedCount: fields.count,
        status: status.errors.length ? "error" : !status.roots.length ? "skipped" : "done", statusLabel: message || "完成", message,
        durationMs: elapsed, duration: elapsed + " ms" }, ...online.sourceStats],
      errors: status.errors.length ? [message, ...online.errors] : online.errors };
  }
  if (source === "local" || source === "drive115" || (source.startsWith("group:") && source.slice(6).split(",").every(key => ["local", "drive115"].includes(key)))) {
    sendJson(res, 200, includeLibrary({ query, source, language, results: [], count: 0, errors: [], excludedCount: 0, sourceStats: [], cached: false }));
    return;
  }
  const cachedSearch = url.searchParams.get("refresh") === "1" ? null : runtimeStore?.getSearch(searchCacheKey);
  if (cachedSearch?.value) {
    const cachedPayload = restoreCachedSearchPayload(cachedSearch.value, cachedSearch.createdAt, automatic);
    sendJson(res, 200, includeLibrary(cachedPayload));
    logger.info(`搜索字幕完成: 缓存 ${cachedPayload.count} 条`);
    return;
  }

  // 3.3 按选择组装字幕源
  const queryVariants = buildQueryVariants(query, metadataAliases);
  const searchIntent = buildSearchIntent({
    query,
    queryVariants,
    videoFileName,
    hasLocalVideo,
    catalogIdentity,
  });
  const selectedSources = buildSelectedSearchSources({
    // 手机单源搜索直接使用原站 WebView，综合与无人值守任务不打开窗口。
    resumeYify: !!(accounts.yifyBrowser && sourceAccess.getStore() && !batch && source === "yify"),
    resumeAv: sourceAccess.getStore() && url.searchParams.get("resumeAv") === "1" && !automatic && source === "avsubtitles",
    batch, automatic,
    source,
    queryVariants: searchIntent.generalVariants,
    catalogVariants: searchIntent.catalogVariants,
    thunderQueryVariants: searchIntent.thunderVariants,
    catalogIdentity,
    language,
    shooterHash,
    thunderCid,
    videoFileName,
    assrtToken,
  });

  // 3.4 并发查询字幕源
  const perSourceLimit = requestedEpisode.season && requestedEpisode.episode ? 100 : limit;
  const tasks = selectedSources.map((sourceItem) =>
    sourceItem.skipReason ? Promise.resolve({ results: [], durationMs: 0 })
      : withRemoteReads(() => searchSourceWithTimeout(sourceItem.name, () => sourceItem.search(perSourceLimit), sourceItem.timeoutMs))
  );
  const settled = await settleAllSearchSourcesWithTimeout(tasks, getOverallSearchTimeoutMs(selectedSources, source));
  if (remoteReads.getStore()?.closed) return;
  const filteredBuckets = settled.map((item, index) => {
    if (item.status !== "fulfilled") {
      return { results: [], sourceCount: 0, matchedCount: 0, catalogMismatchCount: 0, catalogUnknownCount: 0 };
    }
    const episodeResults = filterResultsByEpisode(item.value.results.filter(Boolean), requestedEpisode);
    const details = { catalogMismatchCount: 0, catalogUnknownCount: 0 };
    const results = filterResultsByCatalogIdentity(episodeResults, catalogIdentity, selectedSources[index].key, details);
    return {
      results,
      sourceCount: episodeResults.length,
      matchedCount: results.length,
      ...details,
    };
  });
  const sourceStats = mergeSourceStats(
    buildSourceStats(selectedSources, settled, filteredBuckets, searchIntent.generalVariants),
    buildUnavailableSourceStats({ source, shooterHash, thunderCid })
  );
  const failedAv = sourceStats.find(item => item.source === "avsubtitles" && item.status === "error");
  if (failedAv && catalogIdentity) {
    const params = new URLSearchParams({ search: catalogIdentity.canonicalCode, category: "jav", language: getAvSubtitlesLanguageCode(language) });
    failedAv.sitePage = AV_SUBTITLES_BASE_URL + "/search_results.php?" + params;
  }
  const errors = sourceStats
    .filter((item) => item.status !== "done" && item.status !== "skipped")
    .map((item) => `${item.sourceLabel}: ${item.message}`);
  const qualityContext = { query, language, requestedEpisode, releaseName, catalogIdentity, videoDurationMs };
  const resultBuckets = filteredBuckets
    .map((bucket) => bucket.results)
    .filter((bucket) => bucket.length)
    .map((bucket) => bucket.map((result) => attachQualityScore(result, qualityContext)));
  const internalResults = mergeSearchResultBuckets(resultBuckets, limit, {
    queryVariants: searchIntent.generalVariants,
    requestedEpisode,
    catalogIdentity,
    videoDurationMs,
    balanced: combined(source),
  });
  const resultFields = publicSearchResults(internalResults, language, automatic);

  // 3.5 只缓存至少有一个来源完成的搜索，纯超时或纯失败结果允许用户立即重试
  const searchPayload = { query, source, language, variants: searchIntent.generalVariants, internalResults, errors, sourceStats };
  const hasCompletedSource = sourceStats.some((item) => item.status === "done");
  const searchTtlMs = errors.length || !internalResults.length ? SEARCH_CACHE_PARTIAL_TTL_MS : SEARCH_CACHE_TTL_MS;
  if (hasCompletedSource && !(assrtToken && accounts.notice)) {
    await runtimeStore?.setSearch(searchCacheKey, searchPayload, { ttlMs: searchTtlMs, persist: !assrtToken && !privateAv && !addicSession });
  } else {
    logger.info("搜索缓存跳过: 没有完成来源");
  }

  // 3.6 返回结果
  sendJson(res, 200, includeLibrary({
    query,
    source,
    language,
    variants: searchIntent.generalVariants,
    catalogCode: catalogIdentity?.canonicalCode || "",
    ...resultFields,
    errors,
    sourceStats,
    cached: false,
  }));
  logger.info(`搜索字幕完成: ${resultFields.count} 条`);
}

function buildSearchCacheKey(options) {
  /*
   * ================================================================================
   * 步骤3.7：生成搜索缓存键
   * ================================================================================
   * 目标：
   * 1) 覆盖会改变搜索结果的关键词、来源、语言、指纹和 NFO 别名
   * 2) Token 只参与摘要，不把原文写入缓存键或文件
   */
  logger.info("开始生成搜索缓存键...");

  // 3.7.1 规范搜索条件并计算 SHA-256
  const tokenDigest = options.assrtToken
    ? createHash("sha256").update(options.assrtToken).digest("hex").slice(0, 16)
    : "anonymous";
  const value = JSON.stringify({
    query: String(options.query || "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim(),
    source: options.source,
    batch: options.batch,
    automatic: options.automatic || undefined,
    language: options.language,
    limit: options.limit,
    shooterHash: options.shooterHash,
    thunderCid: options.thunderCid,
    videoFileName: options.videoFileName,
    releaseName: options.releaseName,
    catalogCode: options.catalogCode,
    catalogSearchMode: options.catalogSearchMode,
    videoDurationMs: options.videoDurationMs,
    metadataAliases: [...(options.metadataAliases || [])].map((item) => item.normalize("NFKC").toLowerCase()).sort(),
    tokenDigest, avSession: options.avSession,
  });
  const key = createHash("sha256").update(value).digest("hex");
  logger.info("生成搜索缓存键完成", key.slice(0, 12));
  return key;
}

function restoreCachedSearchPayload(value, createdAt, automatic) {
  /*
   * ================================================================================
   * 步骤3.8：恢复搜索缓存结果
   * ================================================================================
   * 目标：
   * 1) 把内部结果重新注册到当前进程的预览下载缓存
   * 2) 返回与实时搜索一致的公开结构和缓存标识
   */
  logger.info("开始恢复搜索缓存结果...");

  // 3.8.1 注册结果 ID 并组装公开响应
  const result = {
    query: value.query || "",
    source: value.source || "all",
    language: value.language || "zh-CN",
    variants: Array.isArray(value.variants) ? value.variants : [],
    ...publicSearchResults(Array.isArray(value.internalResults) ? value.internalResults : [], value.language || "zh-CN", automatic),
    errors: Array.isArray(value.errors) ? value.errors : [],
    sourceStats: Array.isArray(value.sourceStats) ? value.sourceStats : [],
    cached: true,
    cacheAgeSeconds: Math.max(0, Math.round((Date.now() - Number(createdAt || Date.now())) / 1000)),
  };
  logger.info("恢复搜索缓存结果完成", result.count);
  return result;
}

function publicSearchResults(internalResults, language, automatic) {
  const keywords = splitSubtitleKeywords(runtimePreferences.subtitleExclusionKeywords);
  const results = internalResults
    .filter((result) => !findSubtitleKeyword(keywords, repairMojibakeText(result.title), result.fileName))
    .map(result => {
      const item = cacheResult(result, language);
      // 手动挑选时仅在用户预览后消耗详情配额，自动匹配仍需校验正文。
      if (!automatic && item.usesToken) item.deferred = !hasSubtitleRead(item, language);
      return item;
    });
  return { results, count: results.length, excludedCount: internalResults.length - results.length };
}

function splitSubtitleKeywords(value) {
  return value.split(/\r\n?|\n/).map((line) => line.trim()).filter(Boolean);
}

function findSubtitleKeyword(keywords, ...fields) {
  if (!keywords.length) return "";
  const text = fields.map((value) => String(value || "").normalize("NFKC").toLowerCase());
  return keywords.find((word) => {
    const normalized = word.normalize("NFKC").toLowerCase();
    return text.some((value) => value.includes(normalized));
  }) || "";
}

function subtitleSaveRestriction(validation, dialogueText) {
  const filter = runtimePreferences.subtitleSaveFilter;
  if (!filter?.enabled) return "";
  const text = dialogueText.normalize("NFKC").toLowerCase();
  const matches = splitSubtitleKeywords(filter.keywords).some((keyword) => {
    const term = keyword.normalize("NFKC").toLowerCase();
    if (term === "[括号说明]") return validation.descriptionCount > 0;
    if (term === "色花") return /色花(?!堂)/.test(text);
    if (term === "98堂") return /(?:^|\D)98堂/.test(text);
    if (/^[a-z0-9]+$/.test(term)) return new RegExp(`(?:^|[^a-z0-9])${term}(?![a-z0-9])`).test(text);
    return text.includes(term);
  });
  return matches ? "" : "字幕正文未命中保存特征";
}

class SubtitleExcludedError extends Error {
  constructor(keyword) {
    super(`命中字幕排除关键词「${keyword}」`);
  }
}

class SubtitleTooSmallError extends Error {
  constructor(minimumKb) {
    super(`字幕体积低于 ${minimumKb} KB`);
  }
}

class SubtitleReadError extends Error {
  constructor(message, { stage, httpStatus, responseType, invalidContent = false } = {}) {
    super(message);
    this.stage = stage;
    this.httpStatus = httpStatus;
    this.responseType = responseType;
    this.invalidContent = invalidContent;
  }
}

function requiresSiteVerification(text) {
  return /cf-chl-|g-recaptcha|hcaptcha|请完成.{0,6}验证|verify you are human/i.test(text);
}

function avQuotaMessage() {
  return accounts.av.cookie ? "AVSubtitles 账号额度已用完，请稍后手动重试" : AV_QUOTA_MESSAGE;
}

function checkDownloadPage(html, source) {
  const text = stripTags(html).replace(/\s+/g, " ");
  if (source === "avsubtitles" && avLimit(text)) {
    accounts.av.limited = true;
    throw new SubtitleReadError(avQuotaMessage(), { stage: "quota" });
  }
  if (/download limit exceeded|you have reached your download limit/i.test(text)) {
    throw new SubtitleReadError("原站下载额度已用完，请稍后重试", { stage: "rate-limit" });
  }
  if (/please (?:log ?in|sign in) to download|请先登录后?下载|登录后才能下载/i.test(text)) {
    throw new SubtitleReadError("请先在原站登录", { stage: "login" });
  }
  if (requiresSiteVerification(html)) {
    throw new SubtitleReadError("需要在原站完成验证", { stage: "verification" });
  }
}

function subtitleFailure(error) {
  let detail = String(error?.message || error);
  let failureKind = error.stage;
  const status = error.httpStatus || Number(/^HTTP (\d{3})\b/i.exec(detail)?.[1]);
  if (error instanceof SubtitleExcludedError) failureKind = "excluded";
  else if (error instanceof SubtitleTooSmallError) failureKind = "too-small";
  else if (error.invalidContent) failureKind = "invalid";
  else if (status === 403 || status === 401) {
    failureKind = "access-denied";
    detail = `来源拒绝访问（HTTP ${status}），请到原站查看`;
  } else if (status === 429) {
    failureKind = "rate-limit";
    detail = "来源请求过于频繁（HTTP 429），请稍后重试";
  } else if (status >= 500) {
    failureKind = "unavailable";
    detail = `来源暂不可用（HTTP ${status}），请稍后重试`;
  } else if (status === 408 || /超时|timeout/i.test(detail)) {
    failureKind = "timeout";
    if (status === 408) detail = "来源请求超时（HTTP 408），请稍后重试";
  } else if (status === 404 || status === 410) {
    failureKind = "no-link";
    detail = "字幕链接已失效，请重新搜索";
  } else if (/请求失败|连接被重置|解析失败|网络|ECONN|ENET|EPIPE|fetch failed/i.test(detail)) failureKind = "network";
  else if (!["deferred", "quota", "login", "rate-limit", "unavailable", "no-link", "webpage", "verification", "restricted"].includes(failureKind)) failureKind = "read-error";
  return {
    valid: false, failureKind, detail, resumeAv: error.resumeAv || undefined, error: "字幕校验失败",
    excluded: failureKind === "excluded", tooSmall: failureKind === "too-small",
    manualVerification: failureKind === "verification" || undefined, invalidContent: failureKind === "invalid",
  };
}

function logSubtitleReadFailure(result, error) {
  const sourceEntryId = result.source === "avsubtitles"
    ? result.detailUrl?.match(/\/subtitles\/[^/]+\/(\d+)/)?.[1] : undefined;
  logger.warn("字幕读取失败", {
    source: result.source,
    query: result.searchQuery,
    entryId: sourceEntryId || result.id,
    stage: error.stage || "download",
    status: error.httpStatus,
    responseType: error.responseType,
    invalidContent: error.invalidContent || undefined,
  });
}

async function handleBatchState(req, res) {
  /*
   * ================================================================================
   * 步骤3.9：读写批量任务状态
   * ================================================================================
   * 目标：
   * 1) GET 返回最近一次视频扫描和任务进度
   * 2) PUT 保存白名单状态，Token 和下载结果不会落盘
   */
  logger.info("开始处理批量任务状态...", req.method);

  // 3.9.1 返回持久化状态
  if (req.method === "GET") {
    const workspace = await runtimeStore.readBatchWorkspace();
    sendJson(res, 200, workspace);
    logger.info("处理批量任务状态完成: read");
    return;
  }

  // 3.9.2 校验并保存前端状态
  if (req.method === "PUT") {
    try {
      const body = await readJsonRequest(req, 4 * 1024 * 1024);
      const result = await runtimeStore?.writeBatchState(body?.state);
      sendJson(res, 200, { saved: true, ...result });
      logger.info("处理批量任务状态完成: saved");
    } catch (error) {
      sendJson(res, 400, { error: "批量任务状态无效", detail: String(error?.message || error) });
      logger.info("处理批量任务状态完成: invalid", error.message);
    }
    return;
  }

  if (req.method === "POST") {
    const workspace = await runtimeStore.restorePreviousBatch();
    sendJson(res, workspace ? 200 : 404, workspace || { error: "没有可恢复的上一批任务" });
    return;
  }

  // 3.9.3 拒绝其他请求方法
  sendJson(res, 405, { error: "请求方法不支持" });
  logger.info("处理批量任务状态完成: method not allowed");
}

let settingsWrite = Promise.resolve();

async function handleAppSettings(req, res) {
  /*
   * ================================================================================
   * 步骤3.10：读写通用设置
   * ================================================================================
   * 目标：
   * 1) GET 返回本机扫描规则和简繁词库
   * 2) PUT 校验后持久化，并更新当前转换服务
   */
  logger.info("开始处理通用设置...", req.method);

  // 3.10.1 返回当前内存设置
  if (req.method === "GET") {
    sendJson(res, 200, { settings: runtimePreferences });
    logger.info("处理通用设置完成: read");
    return;
  }

  // 3.10.2 校验并保存设置
  if (req.method === "PUT") {
    try {
      const body = await readJsonRequest(req, 256 * 1024);
      // 目录选择器只更新本地输出，保留设置面板中的词库、扫描规则等字段。
      // 在队列中合并局部变更，避免选择来源与保存词库同时发生时覆盖彼此。
      const update = settingsWrite.catch(() => {}).then(async () => {
        const settings = body?.sourceChoices
          ? { ...runtimePreferences, sourceChoices: body.sourceChoices }
          : body?.localOutput
            ? { ...runtimePreferences, localOutput: body.localOutput }
            : { ...body?.settings, sourceChoices: runtimePreferences.sourceChoices, localOutput: runtimePreferences.localOutput };
        const result = await runtimeStore.writePreferences(settings);
        runtimePreferences = result.preferences;
        return result;
      });
      settingsWrite = update;
      const result = await update;
      sendJson(res, 200, { saved: true, settings: runtimePreferences, updatedAt: result?.updatedAt || Date.now() });
      logger.info("处理通用设置完成: saved");
    } catch (error) {
      sendJson(res, 400, { error: "通用设置无效", detail: String(error?.message || error) });
      logger.info("处理通用设置完成: invalid", error.message);
    }
    return;
  }

  // 3.10.3 拒绝其他请求方法
  sendJson(res, 405, { error: "请求方法不支持" });
  logger.info("处理通用设置完成: method not allowed");
}

async function readJsonRequest(req, maxBytes) {
  // 3.9.4 有界读取 JSON 请求体
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > maxBytes) throw new Error("请求内容过大");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function buildSelectedSearchSources({
  batch = false, automatic = false, resumeAv = false, resumeYify = false,
  source,
  queryVariants,
  catalogVariants = [],
  thunderQueryVariants = [],
  catalogIdentity = null,
  request = fetchWithTimeout,
  language,
  shooterHash = "",
  thunderCid = "",
  videoFileName = "video.mkv",
  assrtToken = "",
}) {
  /*
   * ================================================================================
   * 步骤4：组装搜索源
   * ================================================================================
   * 目标：
   * 1) 按用户选择生成统一字幕源配置
   * 2) 保留 key、名称和搜索函数，供状态面板复用
   */
  logger.info("开始组装搜索源...");

  // 4.1 定义可用字幕源
  const availableSources = [
    {
      key: "shooter",
      name: "射手网指纹",
      fileOnly: true,
      search: (sourceLimit) => searchShooterFingerprint(shooterHash, videoFileName, language, sourceLimit),
    },
    {
      key: "thunder-fingerprint",
      name: "迅雷指纹",
      fileOnly: true,
      search: (sourceLimit) => searchThunderFingerprint(thunderCid, videoFileName, sourceLimit),
    },
    {
      key: "thunder",
      name: "迅雷字幕",
      search: (sourceLimit) => searchWithQueryVariants(
        thunderQueryVariants.length ? thunderQueryVariants : queryVariants,
        sourceLimit,
        (variant) => searchThunder(variant, sourceLimit, request, { useQueryAsTitle: !catalogIdentity })
      ),
    },
    {
      key: "assrt",
      name: "ASSRT",
      timeoutMs: 10000,
      search: (sourceLimit) => searchWithQueryVariants(queryVariants.slice(0, 2), Math.min(sourceLimit, 15), (variant) => searchAssrt(variant, language, assrtToken, sourceLimit)),
    },
    {
      key: "subhd",
      name: "SubHD",
      timeoutMs: SUBHD_SEARCH_TIMEOUT_MS,
      search: (sourceLimit) => searchWithQueryVariants(queryVariants.slice(0, 4), sourceLimit, (variant) => searchSubHd(variant, language, sourceLimit)),
    },
    {
      key: "subtitlecat",
      name: "SubtitleCat",
      search: (sourceLimit) => searchWithQueryVariants(
        catalogVariants.length ? catalogVariants : queryVariants,
        sourceLimit,
        (variant) => searchSubtitleCat(variant, language, sourceLimit, request)
      ),
    },
    {
      key: "yify",
      name: "YIFY Subtitles",
      timeoutMs: resumeYify ? 310000 : undefined,
      search: (sourceLimit) => searchWithQueryVariants(filterLatinQueryVariants(queryVariants), sourceLimit,
        (variant) => searchYify(variant, language, sourceLimit, resumeYify)),
    },
    {
      key: "subf2m",
      skipReason: !subf2mLanguagePaths[language] && "仅支持英文和日文",
      name: "Subf2m",
      search: (sourceLimit) => searchWithQueryVariants(queryVariants, sourceLimit, (variant) => searchSubf2m(variant, language, sourceLimit)),
    },
    {
      key: "moviesubtitles",
      skipReason: !movieSubtitlesLanguageCodes[language] && "仅支持英文",
      name: "MovieSubtitles",
      timeoutMs: combined(source) ? 11000 : 24000,
      search: (sourceLimit) => searchWithQueryVariants(queryVariants, sourceLimit, (variant) => searchMovieSubtitles(variant, language, sourceLimit)),
    },
    {
      key: "tvsubtitles",
      name: "TVSubtitles",
      // 首次握手 20 秒、建连失败后最多再等 15 秒，单独搜索还需为季页留时间。
      timeoutMs: combined(source) ? 11500 : 45000,
      search: (sourceLimit) => searchWithQueryVariants(filterLatinQueryVariants(queryVariants), sourceLimit,
        (variant) => searchTvSubtitles(variant, language, sourceLimit)),
    },
    {
      key: "addic7ed",
      skipReason: !addicLanguages.has(language) && "不支持此语言",
      name: "Addic7ed",
      timeoutMs: 145000,
      search: (sourceLimit) =>
        searchWithQueryVariants(filterLatinQueryVariants(queryVariants), sourceLimit, (variant) => searchAddic7ed(variant, language, sourceLimit)),
    },
    {
      key: "avsubtitles",
      quotaSkip: Boolean(automatic && catalogIdentity),
      skipReason: !catalogIdentity ? "需要番号" : automatic && "自动保存跳过限额来源，可手动验证",
      name: "AVSubtitles",
      timeoutMs: source === "avsubtitles" && accounts?.readPage && (resumeAv || !batch) ? 310000 : 16000,
      search: (sourceLimit) => catalogIdentity ? searchAvSubtitles(catalogIdentity.canonicalCode, language, sourceLimit, resumeAv || (!batch && source === "avsubtitles")) : [],
    },
    {
      key: "aiyi",
      skipReason: !language.startsWith("zh") ? "仅支持中文" : !catalogIdentity && "需要番号",
      name: "爱译网",
      timeoutMs: 12000,
      search: (sourceLimit) => catalogIdentity ? searchAiyi(catalogIdentity.canonicalCode, language, sourceLimit) : [],
    },
  ];

  // 4.2 按选择过滤字幕源
  const selected = availableSources.filter(item => {
    if (!includesSource(source, item.key)) return false;
    if (batch && ["subhd", "tvsubtitles"].includes(item.key)) {
      if (source === "all") return false;
      item.skipReason = "批量任务不启用此来源";
    }
    return !item.fileOnly || (item.key === "shooter" ? Boolean(shooterHash) : Boolean(thunderCid));
  });
  logger.info(`组装搜索源完成: ${selected.map((item) => item.name).join(", ") || "empty"}`);
  return selected;
}

/*
 * ================================================================================
 * 步骤4.25：构建字幕搜索意图
 * ================================================================================
 * 目标：
 * 1) 番号视频把原始文件名和标准番号检索词分配给正确来源
 * 2) 普通电影、剧集和 NFO 别名继续使用既有查询变体
 */
export function buildSearchIntent({ query, queryVariants, videoFileName, hasLocalVideo = false, catalogIdentity = null }) {
  logger.info("开始构建字幕搜索意图...");

  // 4.25.1 非番号搜索完全保留现有查询行为。
  const generalVariants = uniqueSearchTerms(queryVariants);
  if (!catalogIdentity) {
    const result = {
      generalVariants,
      catalogVariants: [],
      thunderVariants: generalVariants,
    };
    logger.info("构建字幕搜索意图完成: 常规");
    return result;
  }

  // 4.25.2 专项来源只接收标准番号、空格和紧凑三种索引写法。
  const catalogVariants = buildAvSearchTerms(catalogIdentity);
  const thunderVariants = hasLocalVideo
    ? uniqueSearchTerms([videoFileName])
    : uniqueSearchTerms([query, ...catalogVariants]);
  const result = {
    generalVariants,
    catalogVariants,
    thunderVariants,
  };

  logger.info("构建字幕搜索意图完成: 番号", catalogIdentity.canonicalCode);
  return result;
}

function uniqueSearchTerms(values) {
  const result = [];
  for (const value of Array.isArray(values) ? values : [values]) {
    const term = String(value || "").replace(/\s+/g, " ").trim();
    if (term && !result.some((item) => item.toLowerCase() === term.toLowerCase())) result.push(term);
  }
  return result;
}

function buildUnavailableSourceStats({ source, shooterHash, thunderCid }) {
  /*
   * ================================================================================
   * 步骤4.3：生成未启用来源状态
   * ================================================================================
   * 目标：
   * 1) 全部源模式不静默隐藏缺少前置条件的来源
   * 2) 明确区分“未启用”和“搜索后无结果”
   */
  logger.info("开始生成未启用来源状态...");

  // 4.3.1 仅在全部源模式补充可选来源
  if (!combined(source)) {
    logger.info("生成未启用来源状态完成: single source");
    return [];
  }
  const unavailable = [
    includesSource(source, "shooter") && !shooterHash && { source: "shooter", sourceLabel: "射手网指纹", message: "需视频指纹" },
    includesSource(source, "thunder-fingerprint") && !thunderCid && { source: "thunder-fingerprint", sourceLabel: "迅雷指纹", message: "需视频指纹" },
  ].filter(Boolean).map((item) => ({
    ...item,
    status: "skipped",
    statusLabel: "未启用",
    count: 0,
    matchedCount: 0,
    durationMs: 0,
    duration: "-",
  }));

  logger.info("生成未启用来源状态完成", unavailable.length);
  return unavailable;
}

function mergeSourceStats(activeStats, unavailableStats) {
  // 4.3.2 按固定来源顺序合并已运行和未启用状态
  return [...activeStats, ...unavailableStats]
    .sort((left, right) => getSourceOrder(left.source) - getSourceOrder(right.source));
}

function filterLatinQueryVariants(queryVariants) {
  /*
   * ================================================================================
   * 步骤6：筛选英文查询变体
   * ================================================================================
   * 目标：
   * 1) 给只支持英文标题的字幕源使用
   * 2) 避免中文别名造成无效慢请求
   */
  logger.info("开始筛选英文查询变体...");

  // 5.1 保留含拉丁字符的变体
  const variants = queryVariants.filter((item) => /[A-Za-z]/.test(stripEpisodeTokens(item)));
  const selected = variants.length ? variants : queryVariants.slice(0, 1);

  logger.info(`筛选英文查询变体完成: ${selected.join(" | ")}`);
  return selected;
}

export function getOverallSearchTimeoutMs(selectedSources, source) {
  /*
   * ================================================================================
   * 步骤6：计算整次搜索超时
   * ================================================================================
   * 目标：
   * 1) 默认全部搜索维持短超时
   * 2) 手动选择慢源时给足单源执行时间
   */
  logger.info("开始计算整次搜索超时...");

  // 6.1 默认全部搜索使用全局超时
  if (combined(source)) {
    logger.info("计算整次搜索超时完成", OVERALL_SEARCH_TIMEOUT_MS);
    return OVERALL_SEARCH_TIMEOUT_MS;
  }

  // 6.2 单源搜索按源级超时上浮
  const maxSourceTimeout = Math.max(...selectedSources.map((item) => Number(item.timeoutMs || SOURCE_SEARCH_TIMEOUT_MS)), SOURCE_SEARCH_TIMEOUT_MS);
  const timeoutMs = Math.max(OVERALL_SEARCH_TIMEOUT_MS, maxSourceTimeout + 1000);
  logger.info("计算整次搜索超时完成", timeoutMs);
  return timeoutMs;
}

async function settleAllSearchSourcesWithTimeout(tasks, timeoutMs = OVERALL_SEARCH_TIMEOUT_MS) {
  /*
   * ================================================================================
   * 步骤7：限制整次搜索耗时
   * ================================================================================
   * 目标：
   * 1) 避免极端网络状态下搜索接口一直不返回
   * 2) 超时后返回已经完成的来源结果
   */
  logger.info("开始限制整次搜索耗时...");

  // 7.1 收集已经完成的来源结果
  if (!tasks.length) return [];
  const settled = Array.from({ length: tasks.length }, () => null);
  let completed = 0;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    tasks.forEach((task, index) => {
      Promise.resolve(task)
        .then((value) => {
          settled[index] = { status: "fulfilled", value };
        })
        .catch((reason) => {
          settled[index] = { status: "rejected", reason };
        })
        .finally(() => {
          completed += 1;
          if (completed === tasks.length) {
            clearTimeout(timer);
            resolve();
          }
        });
    });
  });

  // 7.2 未完成来源标记为整体超时
  const timeoutError = new Error("搜索整体超时");
  timeoutError.durationMs = timeoutMs;
  const results = settled.map((item) => item || { status: "rejected", reason: timeoutError });
  logger.info("限制整次搜索耗时完成");
  return results;
}

async function searchSourceWithTimeout(sourceName, searchTask, timeoutMs = SOURCE_SEARCH_TIMEOUT_MS) {
  /*
   * ================================================================================
   * 步骤6：限制单源搜索耗时
   * ================================================================================
   * 目标：
   * 1) 避免某个字幕源网络卡住拖慢整次搜索
   * 2) 记录单源耗时供前端展示
   */
  logger.info("开始限制单源搜索耗时...", sourceName);

  // 6.1 创建超时任务
  const startedAt = Date.now();
  let timer = null;
  const timeoutTask = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${sourceName} 搜索超时`)), timeoutMs);
  });

  // 6.2 执行搜索任务
  try {
    const results = await Promise.race([searchTask(), timeoutTask]);
    logger.info("限制单源搜索耗时完成", sourceName);
    return { results, durationMs: Date.now() - startedAt };
  } catch (error) {
    error.durationMs = Date.now() - startedAt;
    logger.info("限制单源搜索耗时完成: 失败", sourceName, error.message);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function buildSourceStats(selectedSources, settled, filteredBuckets, queryVariants) {
  /*
   * ================================================================================
   * 步骤7：生成源级状态
   * ================================================================================
   * 目标：
   * 1) 把每个字幕源的完成、超时、失败状态返回前端
   * 2) 同时展示原始数和最终命中数，避免结果卡片误导
   */
  logger.info("开始生成源级状态...");

  // 7.1 生成标题匹配关键词
  const needles = buildTitleNeedles(Array.isArray(queryVariants) ? queryVariants : []);

  // 7.1 逐源生成状态项
  const stats = selectedSources.map((sourceItem, index) => {
    if (sourceItem.skipReason) {
      return { source: sourceItem.key, sourceLabel: sourceItem.name, status: "skipped", statusLabel: "未启用",
        message: sourceItem.skipReason, quotaSkip: sourceItem.quotaSkip || undefined, count: 0, matchedCount: 0, durationMs: 0, duration: "-" };
    }
    const item = settled[index];
    if (item?.status === "fulfilled") {
      const durationMs = Number(item.value?.durationMs || 0);
      const filterState = filteredBuckets[index] || {};
      const bucket = Array.isArray(filterState) ? filterState : filterState.results || [];
      const count = Number.isFinite(Number(filterState.sourceCount)) ? Number(filterState.sourceCount) : bucket.length;
      const matchedCount = Number.isFinite(Number(filterState.matchedCount))
        ? Number(filterState.matchedCount)
        : bucket.filter((result) => searchResultMatchesTitle(result, needles)).length;
      const catalogMismatchCount = Number(filterState.catalogMismatchCount || 0);
      const catalogUnknownCount = Number(filterState.catalogUnknownCount || 0);
      const messageParts = [];
      if (sourceItem.key === "assrt" && sourceAccess.getStore() && accounts.notice) messageParts.push(accounts.notice + "，已切换网页");
      if (catalogMismatchCount) messageParts.push(`淘汰 ${catalogMismatchCount} 条番号不一致`);
      if (catalogUnknownCount) messageParts.push(`淘汰 ${catalogUnknownCount} 条未识别番号`);
      return {
        source: sourceItem.key,
        sourceLabel: sourceItem.name,
        status: "done",
        statusLabel: "完成",
        count,
        matchedCount,
        durationMs,
        duration: formatSourceStatDuration(durationMs),
        message: messageParts.join("；"),
      };
    }

    const raw = String(item?.reason?.message || item?.reason || "搜索失败");
    const http = /^HTTP (\d{3})\b/.exec(raw)?.[1];
    const message = http ? `HTTP ${http} · ${http === "429" ? "请求过于频繁" : http === "403" ? "访问受限" : http.startsWith("5") ? "来源暂不可用" : "请求失败"}` : raw;
    const status = message.includes("超时") ? "timeout" : "error";
    const durationMs = Number(item?.reason?.durationMs || OVERALL_SEARCH_TIMEOUT_MS);
    return {
      source: sourceItem.key,
      sourceLabel: sourceItem.name,
      status,
      statusLabel: status === "timeout" ? "超时" : "失败",
      count: 0,
      matchedCount: 0,
      durationMs,
      duration: formatSourceStatDuration(durationMs),
      message,
      verifyAv: sourceItem.key === "avsubtitles" && item?.reason?.stage === "verification" || undefined,
      verifyYify: sourceItem.key === "yify" && accounts.yifyBrowser && item?.reason?.stage === "verification" || undefined,
    };
  });

  logger.info("生成源级状态完成");
  return stats;
}

function formatSourceStatDuration(durationMs) {
  // 7.2 格式化源级耗时
  if (!durationMs) return "-";
  if (durationMs < 1000) return `${durationMs}ms`;
  return `${(durationMs / 1000).toFixed(1)}s`;
}

async function searchWithQueryVariants(queryVariants, limit, searchVariant) {
  /*
   * ================================================================================
   * 步骤5：按查询变体搜索
   * ================================================================================
   * 目标：
   * 1) 同一个字幕源尝试原词、英文名、中文名等变体
   * 2) 合并同源重复结果
   */
  logger.info("开始按查询变体搜索...");

  // 5.1 逐个变体查询
  const results = [];
  for (const variant of queryVariants) {
    const variantResults = await searchVariant(variant);
    results.push(...variantResults);
  }

  // 5.2 去重并裁剪
  const deduped = dedupeSearchResults(results).slice(0, limit);
  logger.info(`按查询变体搜索完成: ${deduped.length} 条`);
  return deduped;
}

export function buildQueryVariants(query, extraAliases = []) {
  /*
   * ================================================================================
   * 步骤5：生成查询变体
   * ================================================================================
   * 目标：
   * 1) 保留用户原始输入
   * 2) 拆出中英文片名
   * 3) 用本地别名表扩展中英文标题
   */
  logger.info("开始生成查询变体...");

  // 5.1 初始化变体集合
  const normalized = String(query || "").replace(/\s+/g, " ").trim();
  const variants = [];
  const addVariant = (value) => {
    const item = String(value || "").replace(/\s+/g, " ").trim();
    if (item && !variants.some((variant) => variant.toLowerCase() === item.toLowerCase())) {
      variants.push(item);
    }
  };
  addVariant(normalized);

  // 5.2 拆出中英文关键词
  const episode = parseEpisodeQuery(normalized);
  for (const item of extractLatinTitleCandidates(normalized)) addVariant(appendEpisodeToken(item, episode));
  for (const item of extractCjkTitleCandidates(normalized)) addVariant(appendEpisodeToken(item, episode));

  // 5.3 扩展本地别名
  const lower = normalized.toLowerCase();
  for (const group of TITLE_ALIAS_GROUPS) {
    if (!group.some((alias) => lower.includes(alias.toLowerCase()))) continue;
    for (const alias of group) {
      addVariant(episode.token ? appendEpisodeToken(alias, episode) : alias);
    }
  }

  // 5.4 在原有规则之后追加 NFO 中英文标题和季集搜索词
  for (const alias of Array.isArray(extraAliases) ? extraAliases : []) addVariant(alias);

  logger.info(`生成查询变体完成: ${variants.join(" | ")}`);
  return variants.slice(0, MAX_QUERY_VARIANTS);
}

function extractLatinTitleCandidates(query) {
  // 5.4 提取英文标题候选
  const withoutEpisode = String(query || "")
    .replace(/\bs0*\d{1,2}\s*e0*\d{1,3}\b/gi, " ")
    .replace(/\b0*\d{1,2}\s*x\s*0*\d{1,3}\b/gi, " ");
  return [...withoutEpisode.matchAll(/[A-Za-z][A-Za-z0-9'’:&.!? -]{1,}/g)]
    .map((match) => match[0].replace(/\s+/g, " ").trim())
    .filter((item) => item.length > 1);
}

function extractCjkTitleCandidates(query) {
  // 5.5 提取中文标题候选
  return [...String(query || "").matchAll(/[\u3400-\u9fff][\u3400-\u9fff·・\s]{1,}/g)]
    .map((match) => match[0].replace(/\s+/g, "").trim())
    .filter((item) => item.length > 1);
}

function appendEpisodeToken(title, episode) {
  // 5.6 给别名补回季集信息
  if (!episode?.token || String(title || "").toLowerCase().includes(episode.token.toLowerCase())) {
    return title;
  }
  return `${title} ${episode.token}`;
}

function dedupeSearchResults(results) {
  // 5.7 合并重复搜索结果
  const unique = new Map();
  for (const result of results) {
    const key = getSearchResultKey(result);
    if (!unique.has(key)) unique.set(key, result);
  }
  return [...unique.values()];
}

export function mergeSearchResultBuckets(buckets, limit, options = {}) {
  /*
   * ================================================================================
   * 步骤6：合并多源结果
   * ================================================================================
   * 目标：
   * 1) 过滤明显不匹配片名的结果
   * 2) 同一片名或剧集按季集顺序排在一起
   * 3) 全部字幕源模式保留每个来源的展示数量
   */
  logger.info("开始合并多源结果...");

  // 6.1 去重并过滤明显无关结果
  const needles = buildTitleNeedles(options.queryVariants || []);
  const catalogIdentity = options.catalogIdentity || null;
  const seen = new Set();
  const sourceCap = options.balanced ? Math.max(12, Math.ceil(limit / 3)) : limit;
  const candidates = [];
  for (const bucket of buckets) {
    let sourceCount = 0;
    for (const result of bucket) {
      if (!searchResultMatchesTitle(result, needles, catalogIdentity)) continue;
      const key = getSearchResultKey(result);
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(result);
      sourceCount += 1;
      if (sourceCount >= sourceCap) break;
    }
  }

  // 6.2 先按片名归组，再在组内按季集、来源稳定排序
  const grouped = buildGroupedSearchResults(candidates, needles, options.requestedEpisode, catalogIdentity, options.videoDurationMs);
  const merged = grouped.flatMap((group) => group.items).slice(0, limit);

  logger.info(`合并多源结果完成: ${merged.length} 条`);
  return merged;
}

function getSearchResultKey(result) {
  if (result.source === "addic7ed" && result.downloadUrl) return "addic7ed|" + result.downloadUrl;
  // AVSubtitles 同一影片的不同字幕共用片名，按语言和站内条目号去重。
  if (result.source === "avsubtitles" && result.detailUrl) {
    return result.source + "|" + result.detailUrl.split("/subtitles/").pop();
  }
  return [
    result.source,
    normalizeComparableText(result.title || result.fileName || ""),
  ].join("|");
}

function buildTitleNeedles(queryVariants) {
  // 6.4 生成片名匹配关键词
  const needles = [];
  const addNeedle = (raw, family = "") => {
    const normalized = normalizeComparableText(raw);
    if (!normalized || needles.some((item) => item.normalized === normalized)) return;
    needles.push({
      raw,
      normalized,
      family: family || TITLE_ALIAS_FAMILY_LOOKUP.get(normalized) || normalized,
    });
  };

  for (const variant of queryVariants) {
    const value = stripEpisodeTokens(variant).trim();
    if (!value) continue;

    // 6.4.1 编号查询保留完整原词，同时加入带分隔符和连写形式
    const catalogIdentity = extractAvIdentity(value, { allowLooseCode: true });
    const catalogCode = catalogIdentity?.compactCode || "";
    const catalogFamily = catalogCode ? `catalog:${catalogCode.toLowerCase()}` : "";
    addNeedle(value, catalogFamily);
    if (catalogIdentity) {
      for (const term of catalogIdentity.variants) addNeedle(term, catalogFamily);
    }
  }
  return needles;
}

function stripEpisodeTokens(value) {
  // 6.5 移除查询中的季集标记
  return String(value || "")
    .replace(/\bs0*\d{1,2}\s*e0*\d{1,3}\b/gi, " ")
    .replace(/\b0*\d{1,2}\s*x\s*0*\d{1,3}\b/gi, " ")
    .replace(/\s+/g, " ");
}

function searchResultMatchesTitle(result, needles, catalogIdentity = null) {
  // 6.6 判断结果是否匹配片名关键词
  if (catalogIdentity) {
    const catalogState = inspectResultCatalogIdentity(result, catalogIdentity);
    if (catalogState.mismatch) return false;
    if (catalogState.match) return true;
    return Boolean(result.fingerprintMatch || !STRICT_CATALOG_SOURCE_KEYS.has(result.source));
  }
  if (result.fingerprintMatch) return true;
  if (!needles.length) return true;
  const text = normalizeComparableText(getSearchResultText(result));
  return needles.some((needle) => text.includes(needle.normalized));
}

function compareSearchResults(left, right, needles, requestedEpisode, catalogIdentity = null, videoDurationMs = 0) {
  // 6.7 比较搜索结果展示顺序
  const identityOrder = compareCatalogIdentity(left, right, catalogIdentity);
  if (identityOrder) return identityOrder;
  const durationOrder = compareCatalogDuration(left, right, catalogIdentity, videoDurationMs);
  if (durationOrder) return durationOrder;
  const leftQuality = Number(left.qualityScore || 0);
  const rightQuality = Number(right.qualityScore || 0);
  if (leftQuality !== rightQuality) return rightQuality - leftQuality;

  const leftScore = scoreSearchResult(left, needles, requestedEpisode);
  const rightScore = scoreSearchResult(right, needles, requestedEpisode);
  if (leftScore !== rightScore) return rightScore - leftScore;

  const leftEpisode = getSearchResultEpisodeKey(left);
  const rightEpisode = getSearchResultEpisodeKey(right);
  if (leftEpisode !== rightEpisode) return leftEpisode - rightEpisode;

  const leftSource = getSourceOrder(left.source);
  const rightSource = getSourceOrder(right.source);
  if (leftSource !== rightSource) return leftSource - rightSource;

  return String(left.title || "").localeCompare(String(right.title || ""));
}

function buildGroupedSearchResults(results, needles, requestedEpisode, catalogIdentity = null, videoDurationMs = 0) {
  /*
   * ================================================================================
   * 步骤6.8：按片名归组搜索结果
   * ================================================================================
   * 目标：
   * 1) 让同一系列结果连续展示
   * 2) 组内继续按相关度、季集和来源稳定排序
   */
  logger.info("开始按片名归组搜索结果...");

  // 6.8.1 先构建带排序信息的分组条目
  const groups = new Map();
  for (const result of results) {
    const groupKey = getSearchResultGroupKey(result, needles);
    const entry = {
      result,
      groupKey,
      score: scoreSearchResult(result, needles, requestedEpisode, catalogIdentity, videoDurationMs),
      qualityScore: Number(result.qualityScore || 0),
      catalogRank: getCatalogIdentityRank(result, catalogIdentity),
      durationDeltaMs: getCatalogDurationDelta(result, catalogIdentity, videoDurationMs),
      episodeKey: getSearchResultEpisodeKey(result),
      sourceOrder: getSourceOrder(result.source),
      title: String(result.title || ""),
    };
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey).push(entry);
  }

  // 6.8.2 排序分组和组内条目
  const orderedGroups = [...groups.entries()]
    .map(([groupKey, entries]) => {
      const items = entries
        .sort((left, right) => compareGroupedSearchEntries(left, right))
        .map((entry) => entry.result);
      const bestScore = Math.max(...entries.map((entry) => entry.score), 0);
      const bestCatalogRank = Math.max(...entries.map((entry) => entry.catalogRank), 0);
      const bestQuality = Math.max(...entries.map((entry) => entry.qualityScore), 0);
      const bestEpisodeKey = Math.min(...entries.map((entry) => entry.episodeKey), 999999);
      return { groupKey, bestScore, bestCatalogRank, bestQuality, bestEpisodeKey, items };
    })
    .sort((left, right) => compareSearchResultGroups(left, right));

  logger.info(`按片名归组搜索结果完成: ${orderedGroups.length} 组`);
  return orderedGroups;
}

function compareGroupedSearchEntries(left, right) {
  // 6.8.3 比较组内条目顺序
  if (left.catalogRank !== right.catalogRank) return right.catalogRank - left.catalogRank;
  if (left.durationDeltaMs !== right.durationDeltaMs) return left.durationDeltaMs - right.durationDeltaMs;
  if (left.qualityScore !== right.qualityScore) return right.qualityScore - left.qualityScore;
  if (left.score !== right.score) return right.score - left.score;
  if (left.episodeKey !== right.episodeKey) return left.episodeKey - right.episodeKey;
  if (left.sourceOrder !== right.sourceOrder) return left.sourceOrder - right.sourceOrder;
  return left.title.localeCompare(right.title);
}

function compareSearchResultGroups(left, right) {
  // 6.8.4 比较片名分组顺序
  if (left.bestCatalogRank !== right.bestCatalogRank) return right.bestCatalogRank - left.bestCatalogRank;
  if (left.bestScore !== right.bestScore) return right.bestScore - left.bestScore;
  if (left.bestQuality !== right.bestQuality) return right.bestQuality - left.bestQuality;
  if (left.bestEpisodeKey !== right.bestEpisodeKey) return left.bestEpisodeKey - right.bestEpisodeKey;
  return left.groupKey.localeCompare(right.groupKey);
}

function scoreSearchResult(result, needles, requestedEpisode, catalogIdentity = null, videoDurationMs = 0) {
  // 6.9 给搜索结果计算相关度
  const title = normalizeComparableText(result.title || "");
  const text = normalizeComparableText(getSearchResultText(result));
  let score = 0;
  let titleScore = 0;

  if (result.fingerprintMatch) score += 240;
  score += getCatalogIdentityRank(result, catalogIdentity) * 180;
  const durationDeltaMs = getCatalogDurationDelta(result, catalogIdentity, videoDurationMs);
  if (durationDeltaMs < Number.POSITIVE_INFINITY) score += Math.max(0, 60 - Math.round(durationDeltaMs / 60000));

  for (const [index, needle] of needles.entries()) {
    if (title.includes(needle.normalized)) titleScore = Math.max(titleScore, 80 - index);
    else if (text.includes(needle.normalized)) titleScore = Math.max(titleScore, 40 - index);
  }
  score += titleScore;

  const episodes = extractEpisodeTokens(getSearchResultText(result));
  if (requestedEpisode?.season && requestedEpisode?.episode) {
    if (episodes.some((item) => item.season === requestedEpisode.season && item.episode === requestedEpisode.episode)) {
      score += 120;
    }
  } else if (episodes.length) {
    score += 12;
  }

  return score;
}

function getSearchResultGroupKey(result, needles) {
  // 6.10 生成片名分组键
  const text = normalizeComparableText(getSearchResultText(result));
  const matched = needles.find((needle) => text.includes(needle.normalized));
  if (matched) return matched.family || matched.normalized;

  const aliasFamily = findTitleAliasFamily(text);
  if (aliasFamily) return aliasFamily;

  return normalizeComparableText(stripEpisodeTokens(result.title || result.fileName || ""));
}

function getSearchResultEpisodeKey(result) {
  // 6.11 生成季集排序键
  const episodes = extractEpisodeTokens(getSearchResultText(result));
  if (!episodes.length) return 999999;
  return episodes[0].season * 1000 + episodes[0].episode;
}

function getSourceOrder(source) {
  // 6.12 固定字幕源排序
  const order = [
    "shooter",
    "thunder-fingerprint",
    "thunder",
    "assrt",
    "subhd",
    "subtitlecat",
    "tvsubtitles",
    "subf2m",
    "yify",
    "moviesubtitles",
    "addic7ed",
    "avsubtitles",
    "aiyi",
  ];
  const index = order.indexOf(source);
  return index >= 0 ? index : order.length;
}

function getSearchResultText(result) {
  // 6.13 拼接搜索结果可比较文本
  return [result.catalogCode, result.title, result.fileName, result.extra].filter(Boolean).join(" ");
}

function attachQualityScore(result, context) {
  /*
   * ================================================================================
   * 步骤6.14：补齐统一质量评分
   * ================================================================================
   * 目标：
   * 1) 将各站不可直接比较的分数转换为统一质量分
   * 2) 保存压缩包选集所需的查询上下文
   */
  logger.info("开始补齐统一质量评分...");

  // 6.14.1 计算质量分和标签
  const quality = scoreSubtitleCandidate(result, context);

  // 6.14.2 保存公开评分和内部下载上下文
  const ranked = {
    ...result,
    ...quality,
    searchQuery: context.query,
    requestedEpisode: context.requestedEpisode,
    releaseName: context.releaseName,
    catalogCode: result.catalogCode || quality.catalogCode || "",
    requestedCatalogCode: context.catalogIdentity?.canonicalCode || "",
    videoDurationMs: Number(context.videoDurationMs || 0),
  };
  logger.info("补齐统一质量评分完成", ranked.qualityScore);
  return ranked;
}

function normalizeComparableText(value) {
  // 6.14 统一比较文本格式
  return String(value || "")
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildTitleAliasFamilyLookup() {
  // 6.15 建立片名别名归组表
  const lookup = new Map();
  for (const group of TITLE_ALIAS_GROUPS) {
    const family = normalizeComparableText(group[0]);
    if (!family) continue;
    for (const alias of group) {
      const normalized = normalizeComparableText(alias);
      if (normalized) lookup.set(normalized, family);
    }
  }
  return lookup;
}

function findTitleAliasFamily(text) {
  // 6.16 从结果文本中识别片名别名归组
  for (const [alias, family] of TITLE_ALIAS_FAMILY_LOOKUP.entries()) {
    if (text.includes(alias)) return family;
  }
  return "";
}

function filterResultsByEpisode(results, episode) {
  /*
   * ================================================================================
   * 步骤7：按季集过滤结果
   * ================================================================================
   * 目标：
   * 1) 用户输入 1x01 / S01E01 时只保留对应剧集
   * 2) 避免站点把整剧热门结果混入单集搜索
   */
  logger.info("开始按季集过滤结果...");

  // 7.1 非单集搜索直接返回原结果
  if (!episode?.season || !episode?.episode) {
    logger.info("按季集过滤结果完成: 未指定单集");
    return results;
  }

  // 7.2 匹配结果标题、文件名和补充字段中的季集号
  const filtered = results.filter((result) => searchResultMatchesEpisode(result, episode));
  logger.info(`按季集过滤结果完成: ${filtered.length} 条`);
  return filtered;
}

function searchResultMatchesEpisode(result, episode) {
  // 7.3 判断搜索结果是否匹配指定季集
  if (result.fingerprintMatch) return true;
  const text = [result.title, result.fileName, result.extra].filter(Boolean).join(" ");
  return extractEpisodeTokens(text).some((item) => item.season === episode.season && item.episode === episode.episode);
}

function extractEpisodeTokens(text) {
  // 7.4 提取结果中的 S01E01 / 1x01 标记
  const normalized = String(text || "");
  const tokens = [];
  for (const match of normalized.matchAll(/\bs0*(\d{1,2})\s*e0*(\d{1,3})\b/gi)) {
    tokens.push({ season: Number(match[1]), episode: Number(match[2]) });
  }
  for (const match of normalized.matchAll(/\b0*(\d{1,2})\s*x\s*0*(\d{1,3})\b/gi)) {
    tokens.push({ season: Number(match[1]), episode: Number(match[2]) });
  }
  for (const match of normalized.matchAll(/\bseason\s*0*(\d{1,2})\D{0,12}e(?:p(?:isode)?)?\s*0*(\d{1,3})\b/gi)) {
    tokens.push({ season: Number(match[1]), episode: Number(match[2]) });
  }
  return tokens;
}

async function handlePreview(url, res) {
  /*
   * ================================================================================
   * 步骤4：预览字幕
   * ================================================================================
   * 目标：
   * 1) 根据搜索结果 ID 找到字幕下载地址
   * 2) 拉取原始字幕字节
   * 3) 自动尝试常见编码并返回文本
   */
  logger.info("开始预览字幕...");

  // 4.1 查找结果
  const id = (url.searchParams.get("id") || "").trim();
  const language = (url.searchParams.get("lang") || "zh-CN").trim();
  const conversion = normalizeConversionTarget(url.searchParams.get("convert"));
  const cachedResult = RESULT_CACHE.get(id);
  if (!cachedResult) {
    sendJson(res, 404, { error: "结果已过期，请重新搜索" });
    logger.info("预览字幕完成: 未找到结果");
    return;
  }
  const result = { ...cachedResult };

  if (result.source === "yify" && accounts.yifyBrowser && sourceAccess.getStore() &&
      !url.searchParams.has("cacheOnly") && (result.yifyPage || url.searchParams.get("resumeYify") === "1")) {
    result.openYify = true;
  }
  if (url.searchParams.get("sample") === "1" && result.source === "avsubtitles") {
    try {
      if (accounts.readPage && sourceAccess.getStore()) {
        accounts.restore();
        const page = await accounts.openPage(result.detailUrl, undefined, false, "auto", remoteReads.getStore());
        if (accounts.av.expired) throw new SubtitleReadError("登录已过期，请重新登录", { stage: "login" });
        return sendJson(res, 200, { sample: page.sample || "" });
      }
      const html = await readAvPage(result.detailUrl, AV_SUBTITLES_BASE_URL);
      const block = matchFirst(html, /<div[^>]+id=["']subtitles_content_preview["'][^>]*>([\s\S]*?)<\/div>/i);
      const sample = htmlDecode(stripTags(block.replace(/<br\s*\/?>/gi, "\n"))).trim().slice(0, 4000);
      return sendJson(res, 200, { sample });
    } catch (error) { return sendJson(res, 422, subtitleFailure(error)); }
  }

  // 只允许应用内明确确认的单条预览进入原站窗口，保存和自动任务不能触发。
  if (result.source === "avsubtitles" && sourceAccess.getStore() && accounts.readPage &&
      (accounts.browserSession || url.searchParams.get("resumeAv") === "1")) result.browserDownload = true;
  if (result.source === "subhd" && sourceAccess.getStore() && accounts.readPage &&
      url.searchParams.get("resumeSubHd") === "1" && url.searchParams.get("cacheOnly") !== "1") {
    result.resumeSubHd = true;
  }
  // 4.2 拉取、校验并按需转换字幕
  let validated;
  try {
    validated = await getValidatedSubtitlePayload(result, language, conversion, {
      offset: url.searchParams.get("offset"),
      retryQuota: url.searchParams.get("retryQuota") === "1",
      cacheOnly: url.searchParams.get("cacheOnly") === "1",
    });
  } catch (error) {
    sendJson(res, 422, subtitleFailure(error));
    logger.info("预览字幕完成: 校验失败", error.message);
    return;
  }

  // 4.3 返回预览内容
  sendJson(res, 200, {
    id,
    title: result.title,
    source: result.source,
    fileName: validated.payload.fileName,
    size: validated.payload.buffer.length,
    encoding: validated.decoded.encoding,
    text: validated.decoded.text,
    ...(url.searchParams.get("batch") === "1" && {
      contentHash: subtitleContentHash(validated.decoded.text),
      batchIssue: incompleteSubtitleReason(validated.validation, clamp(Number(url.searchParams.get("videoDurationMs") || 0), 0, 86400000)),
    }),
    validation: validated.validation,
    saveRestriction: validated.saveRestriction,
    conversion: conversion || "original",
  });
  logger.info(`预览字幕完成: ${validated.payload.fileName}`);
}

function subtitleContentHash(text) {
  const content = text.replace(/\r\n?/g, "\n").replace(/[\t ]+$/gm, "").trim();
  return createHash("sha256").update(content).digest("hex");
}

async function handleValidate(url, res) {
  /*
   * ================================================================================
   * 步骤4.5：校验字幕候选
   * ================================================================================
   * 目标：
   * 1) 给批量匹配和批量下载提供轻量校验接口
   * 2) 缓存已下载字节，避免随后保存时重复访问字幕站
   */
  logger.info("开始校验字幕候选...");

  // 4.5.1 查找搜索结果
  const id = (url.searchParams.get("id") || "").trim();
  const language = (url.searchParams.get("lang") || "zh-CN").trim();
  const cachedResult = RESULT_CACHE.get(id);
  if (!cachedResult) {
    sendJson(res, 404, { error: "结果已过期，请重新搜索" });
    logger.info("校验字幕候选完成: missing");
    return;
  }

  // 4.5.2 拉取并校验实际字幕
  try {
    const conversion = normalizeConversionTarget(url.searchParams.get("convert"));
    // 即使旧客户端逐条校验，也不得为限额来源启动新下载。
    if ((cachedResult.yifyPage || cachedResult.source === "addic7ed") && !hasSubtitleRead(cachedResult, language)) {
      return sendJson(res, 200, { valid: false, deferred: true });
    }
    if (cachedResult.source === "avsubtitles" && !hasSubtitleRead(cachedResult, language)) {
      return sendJson(res, 200, { valid: false, ...avAvailability(cachedResult, language) });
    }
    const { payload, validation, decoded, saveRestriction, sourceEncoding = decoded.encoding,
      sourceValidation = validation } = await getValidatedSubtitlePayload({ ...cachedResult }, language, conversion);
    const videoDurationMs = clamp(Number(url.searchParams.get("videoDurationMs") || cachedResult.videoDurationMs || 0), 0, 24 * 60 * 60 * 1000);
    sendJson(res, 200, {
      valid: true,
      fileName: payload.fileName,
      size: payload.buffer.length,
      encoding: sourceEncoding,
      contentHash: subtitleContentHash(decoded.text),
      recommendationRank: sourceValidation.recommendationRank,
      descriptionCount: sourceValidation.descriptionCount,
      openingDescriptionCount: sourceValidation.openingDescriptionCount,
      batchIssue: incompleteSubtitleReason(validation, videoDurationMs),
      saveRestriction,
      validation,
    });
    logger.info("校验字幕候选完成: valid");
  } catch (error) {
    sendJson(res, 422, subtitleFailure(error));
    logger.info("校验字幕候选完成: invalid", error.message);
  }
}

async function handleDownload(url, res) {
  /*
   * ================================================================================
   * 步骤5：下载字幕
   * ================================================================================
   * 目标：
   * 1) 根据结果 ID 拉取原始字幕文件
   * 2) 以附件形式返回给浏览器保存
   */
  logger.info("开始下载字幕...");

  // 5.1 查找结果
  const id = (url.searchParams.get("id") || "").trim();
  const language = (url.searchParams.get("lang") || "zh-CN").trim();
  const conversion = normalizeConversionTarget(url.searchParams.get("convert"));
  const cachedResult = RESULT_CACHE.get(id);
  if (!cachedResult) {
    sendJson(res, 404, { error: "结果已过期，请重新搜索" });
    logger.info("下载字幕完成: 未找到结果");
    return;
  }
  const result = { ...cachedResult };

  // 5.2 校验并返回文件字节
  let validated;
  try {
    validated = await getValidatedSubtitlePayload(result, language, conversion, { forSave: true, offset: url.searchParams.get("offset") });
  } catch (error) {
    sendJson(res, 422, subtitleFailure(error));
    logger.info("下载字幕完成: 校验失败", error.message);
    return;
  }
  const expectedHash = url.searchParams.get("expectedHash");
  if (expectedHash && expectedHash !== subtitleContentHash(validated.decoded.text)) {
    return sendJson(res, 409, { error: "字幕正文已变化，请重新匹配后再保存", failureKind: "changed" });
  }
  const payload = validated.payload;
  res.writeHead(200, withCorsHeaders({
    "content-type": payload.contentType || "application/octet-stream",
    "content-length": payload.buffer.length,
    "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(payload.fileName)}`,
    "cache-control": "no-store",
  }));
  res.end(payload.buffer);
  logger.info(`下载字幕完成: ${payload.fileName}`);
}

function hasSubtitleRead(result, language) {
  const key = `${result.id}|${language}`;
  return pendingSubtitleReads.has(key) || SUBTITLE_PAYLOAD_CACHE.get(key)?.expiresAt > Date.now();
}

function avAvailability(result, language) {
  const deferred = !hasSubtitleRead(result, language);
  const page = new URL(result.detailUrl);
  return {
    deferred, quotaLimited: deferred && accounts.av.limited,
    avPage: page.origin === AV_SUBTITLES_BASE_URL ? page.origin + page.pathname : undefined,
  };
}

// 共享原文读取，最后一个使用方退出时才取消底层请求。转换与保存限制仍按各请求执行。
async function sharedSubtitleRead(key, load) {
  const caller = remoteReads.getStore();
  if (caller?.closed) throw new Error("读取已取消");
  let entry = pendingSubtitleReads.get(key);
  if (!entry) {
    const scope = { closed: false, stops: new Set() };
    entry = { scope, users: 0 };
    pendingSubtitleReads.set(key, entry);
    entry.promise = remoteReads.run(scope, load).finally(() => {
      if (pendingSubtitleReads.get(key) === entry) pendingSubtitleReads.delete(key);
    });
  }
  entry.users++;
  function release() {
    caller?.stops.delete(release);
    if (--entry.users || pendingSubtitleReads.get(key) !== entry) return;
    pendingSubtitleReads.delete(key);
    entry.scope.closed = true;
    for (const stop of entry.scope.stops) stop();
  }
  caller?.stops.add(release);
  try {
    return await entry.promise;
  } finally {
    if (!caller || caller.stops.has(release)) release();
  }
}

async function readLibrarySubtitle(result) {
  const scope = remoteReads.getStore();
  const controller = directoryController();
  const stop = () => controller.abort();
  scope?.stops.add(stop);
  try {
    return await cloudLibrary.read(result, controller.signal);
  } finally {
    scope?.stops.delete(stop);
  }
}

async function readOriginalSubtitle(result, language, cacheKey, retryQuota) {
  const session = accounts.av;
  const addicSession = accounts.addic;
  const payload = result.source === "local" ? await library.read(result) :
    result.source === "drive115" ? await readLibrarySubtitle(result) : await fetchSubtitleBytes(result, language);
  if (result.source === "addic7ed" && addicSession !== accounts.addic) throw new SubtitleReadError("账号已更换", { stage: "restricted" });
  if (result.source === "avsubtitles" && session !== accounts.av) throw new SubtitleReadError("账号已更换", { stage: "restricted" });
  if (isTorrent(payload.buffer)) throw new SubtitleReadError("文件实际为 BT 种子，已排除", {
    stage: "content-validation", invalidContent: true,
  });
  const decoded = decodeSubtitle(payload.buffer, payload.contentType, language);
  if (markupFormat(decoded.text)) {
    decoded.text = markupToSrt(decoded.text, language);
    payload.fileName = path.parse(payload.fileName).name + ".srt";
    payload.contentType = getSubtitleContentType(payload.fileName);
  }
  const { dialogueText, ...validation } = validateSubtitleText(decoded.text, {
    fileName: payload.fileName,
    contentType: payload.contentType,
    language,
    includeDialogue: true,
  });
  if (!validation.valid) {
    // 站点的日限额通知也是 HTTP 200。先排除有效字幕，再检查提示，避免将对白当成限额。
    const webpage = validation.reason === "html";
    if (webpage || result.source === "avsubtitles") checkDownloadPage(decoded.text, result.source);
    throw new SubtitleReadError(validation.message || "字幕结构无效", {
      stage: webpage ? "webpage" : "content-validation",
      httpStatus: payload.httpStatus,
      responseType: payload.responseType || payload.contentType,
      invalidContent: !webpage,
    });
  }
  const normalizedPayload = normalizeSubtitlePayload(payload, decoded);
  if (remoteReads.getStore()?.closed) throw new Error("读取已取消");
  if (result.source === "avsubtitles" && retryQuota) accounts.av.limited = false;
  const original = { payload: normalizedPayload, decoded, validation, dialogueText, expiresAt: Date.now() + SUBTITLE_PAYLOAD_CACHE_TTL_MS };
  if (result.source === "local") return original;
  SUBTITLE_PAYLOAD_CACHE.delete(cacheKey);
  SUBTITLE_PAYLOAD_CACHE.set(cacheKey, original);
  pruneSubtitlePayloadCache();
  return original;
}

async function getValidatedSubtitlePayload(result, language, conversion, options = {}) {
  const value = await validatePayload(result, language, conversion, options);
  if (!["local", "drive115"].includes(result.source) || !Number(options.offset)) return value;
  const text = shiftLocalSubtitle(value.decoded.text, Number(options.offset));
  const buffer = Buffer.from(text);
  assertMinimumSubtitleSize(buffer.length);
  return { ...value, decoded: { text, encoding: "utf-8" }, payload: { ...value.payload, buffer } };
}

async function validatePayload(result, language, conversion, { forSave = false, retryQuota = false, cacheOnly = false } = {}) {
  /*
   * ================================================================================
   * 步骤5.5：读取有效字幕内容
   * ================================================================================
   * 目标：
   * 1) 短期复用同一结果的下载字节、解码文本和校验摘要
   * 2) 转换简繁体时生成独立 UTF-8 字幕，不修改原始文件
   */
  logger.info("开始读取有效字幕内容...");
  const keywords = splitSubtitleKeywords(runtimePreferences.subtitleExclusionKeywords);
  const metadataMatch = findSubtitleKeyword(keywords, repairMojibakeText(result.title), result.fileName);
  if (metadataMatch) throw new SubtitleExcludedError(metadataMatch);

  if (result.source === "avsubtitles" && sourceAccess.getStore()) accounts.restore();
  // 5.5.1 读取或创建原字幕缓存
  if (result.source === "avsubtitles" && (accounts.av.cookie || accounts.av.guestCookie) && !sourceAccess.getStore() && !hasSubtitleRead(result, language)) {
    throw new SubtitleReadError("请在应用内手动验证字幕", { stage: "deferred" });
  }
  const cacheKey = `${result.id}|${language}`;
  pruneSubtitlePayloadCache();
  if (result.source === "drive115") cloudLibrary.assertResult(result);
  let original = result.source === "local" ? null : SUBTITLE_PAYLOAD_CACHE.get(cacheKey);
  if (!original || original.expiresAt <= Date.now()) {
    if ((result.source === "avsubtitles" || result.source === "subhd" || result.yifyPage || result.source === "addic7ed" || result.assrtToken) && !pendingSubtitleReads.has(cacheKey)) {
      if (result.source === "avsubtitles" && accounts.av.limited && !retryQuota) throw new SubtitleReadError(avQuotaMessage(), { stage: "quota" });
      if (cacheOnly || forSave) throw new SubtitleReadError("预览缓存已过期，请手动查看", { stage: "deferred" });
    }
    original = await sharedSubtitleRead(cacheKey, () =>
      readOriginalSubtitle(result, language, cacheKey, retryQuota).catch(error => {
        logSubtitleReadFailure(result, error);
        throw error;
      }));
  }
  if (result.source === "drive115") cloudLibrary.assertResult(result);
  const contentMatch = findSubtitleKeyword(keywords, original.payload.fileName, original.dialogueText);
  if (contentMatch) throw new SubtitleExcludedError(contentMatch);
  const saveRestriction = subtitleSaveRestriction(original.validation, original.dialogueText);
  if (forSave && saveRestriction) throw new SubtitleReadError(saveRestriction, { stage: "restricted" });

  // 5.5.2 原文请求直接返回已校验内容
  if (!conversion) {
    assertMinimumSubtitleSize(original.payload.buffer.length);
    logger.info("读取有效字幕内容完成: original");
    return { ...original, saveRestriction };
  }

  // 5.5.3 用 OpenCC 生成独立 UTF-8 文件并再次校验
  const convertedText = convertSubtitleChinese(original.decoded.text, conversion, {
    customDictionary: runtimePreferences.customDictionary,
  });
  const convertedFileName = buildConvertedSubtitleFileName(original.payload.fileName, conversion);
  const convertedValidation = validateSubtitleText(convertedText, {
    fileName: convertedFileName,
    contentType: "text/plain; charset=utf-8",
    language: conversion,
  });
  if (!convertedValidation.valid) throw new SubtitleReadError(convertedValidation.message || "转换后的字幕结构无效", { invalidContent: true });
  const buffer = Buffer.from(convertedText, "utf8");
  assertMinimumSubtitleSize(buffer.length);
  const converted = {
    payload: {
      buffer,
      contentType: getSubtitleContentType(convertedFileName),
      fileName: convertedFileName,
    },
    decoded: { text: convertedText, encoding: "utf-8" },
    sourceEncoding: original.decoded.encoding,
    sourceValidation: original.validation,
    saveRestriction,
    validation: convertedValidation,
  };
  logger.info("读取有效字幕内容完成", conversion);
  return converted;
}

function assertMinimumSubtitleSize(size) {
  const minimumKb = runtimePreferences.minSubtitleSizeKb;
  if (size < minimumKb * 1024) throw new SubtitleTooSmallError(minimumKb);
}

export function normalizeSubtitlePayload(payload, decoded) {
  /*
   * ================================================================================
   * 步骤5.5.1：统一下载字幕编码
   * ================================================================================
   * 目标：
   * 1) 将已校验的字幕文本重新编码为 UTF-8
   * 2) 让 Android 保存后的字幕可被常见播放器直接读取
   */
  logger.info("开始统一下载字幕编码...");

  // 5.5.1.1 保留文件名，并用 UTF-8 文本替换来源原始字节
  const result = {
    ...payload,
    buffer: Buffer.from(String(decoded?.text || ""), "utf8"),
    contentType: getSubtitleContentType(payload?.fileName),
  };

  logger.info("统一下载字幕编码完成", result.buffer.length);
  return result;
}

function normalizeConversionTarget(value) {
  // 5.5.4 只接受界面支持的简繁转换目标
  return value === "zh-CN" || value === "zh-TW" ? value : "";
}

function pruneSubtitlePayloadCache() {
  // 5.5.5 删除过期字节并限制内存占用条目数
  const now = Date.now();
  for (const [key, entry] of SUBTITLE_PAYLOAD_CACHE) {
    if (!entry || entry.expiresAt <= now) SUBTITLE_PAYLOAD_CACHE.delete(key);
  }
  while (SUBTITLE_PAYLOAD_CACHE.size > MAX_SUBTITLE_PAYLOAD_CACHE_ENTRIES) {
    SUBTITLE_PAYLOAD_CACHE.delete(SUBTITLE_PAYLOAD_CACHE.keys().next().value);
  }
}

export async function searchThunder(query, limit, request = fetchWithTimeout, { useQueryAsTitle = true } = {}) {
  /*
   * ================================================================================
   * 步骤6：查询迅雷字幕源
   * ================================================================================
   * 目标：
   * 1) 调用 api-shoulei-ssl.xunlei.com 字幕接口
   * 2) 把返回项转换为统一结构
   */
  logger.info("开始查询迅雷字幕源...");

  // 6.1 请求接口
  const apiUrl = `https://api-shoulei-ssl.xunlei.com/oracle/subtitle?name=${encodeURIComponent(query)}`;
  const response = await request(apiUrl, { headers: browserHeaders });
  const json = await response.json();
  if (json?.code !== 0 || json?.result !== "ok") {
    throw new Error(`Thunder API error: code=${json?.code}, result=${json?.result}`);
  }

  // 6.2 转换结果
  const list = Array.isArray(json?.data) ? json.data : [];
  const results = list.slice(0, limit).map((item) => {
    const title = repairMojibakeText(item.name || (useQueryAsTitle ? query : item.extra_name) || "");
    const durationMs = Number(item.duration || 0);
    return {
      source: "thunder",
      sourceLabel: "迅雷字幕",
      title,
      fileName: sanitizeFileName(title || `${useQueryAsTitle ? query : "subtitle"}.${item.ext || "srt"}`),
      ext: item.ext || "srt",
      language: Array.isArray(item.languages) ? item.languages.filter(Boolean).map(repairMojibakeText).join(", ") : "",
      score: Number(item.score || item.fingerprintf_score || 0),
      downloads: "",
      size: "",
      durationMs: Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0,
      duration: formatDuration(durationMs),
      extra: repairMojibakeText(item.extra_name || ""),
      downloadUrl: item.url,
      detailUrl: item.url,
    };
  });

  logger.info(`查询迅雷字幕源完成: ${results.length} 条`);
  return results;
}

export function parseShooterResponse(bytes) {
  const data = Buffer.from(bytes);
  if (data.length === 1 && data[0] === 0xff) return [];
  const groups = JSON.parse(data.toString("utf8").replace(/^\uFEFF/, ""));
  if (!Array.isArray(groups)) throw new Error("射手字幕响应格式错误");
  return groups;
}

async function searchShooterFingerprint(fileHash, videoFileName, language, limit) {
  /*
   * ================================================================================
   * 步骤6.3：按视频指纹查询射手网
   * ================================================================================
   * 目标：
   * 1) 使用 ChineseSubFinder 同款四段 MD5 文件指纹
   * 2) 只在用户选择本地视频后调用公开接口
   */
  logger.info("开始按视频指纹查询射手网...");

  // 6.3.1 校验文件指纹
  if (!fileHash) {
    logger.info("按视频指纹查询射手网完成: 缺少指纹");
    return [];
  }

  // 6.3.2 提交表单查询
  const body = new URLSearchParams({
    filehash: fileHash,
    pathinfo: videoFileName || "video.mkv",
    format: "json",
    lang: language.startsWith("zh") ? "Chn" : language,
  }).toString();
  const response = await fetchWithTimeout(SHOOTER_API_URL, {
    method: "POST",
    headers: {
      ...browserHeaders,
      "content-type": "application/x-www-form-urlencoded",
    },
    body,
  });
  const json = parseShooterResponse(await response.arrayBuffer());

  // 6.3.3 展开接口返回的字幕文件
  const results = [];
  for (const [groupIndex, group] of (Array.isArray(json) ? json : []).entries()) {
    for (const [fileIndex, file] of (Array.isArray(group?.Files) ? group.Files : []).entries()) {
      if (!file?.Link) continue;
      const extension = String(file.Ext || "srt").replace(/^\./, "");
      const fileName = sanitizeFileName(`${path.basename(videoFileName, path.extname(videoFileName))}.shooter-${groupIndex + 1}-${fileIndex + 1}.${extension}`);
      results.push({
        source: "shooter",
        sourceLabel: "射手网指纹",
        title: `${videoFileName} · 射手网匹配 ${groupIndex + 1}`,
        fileName,
        ext: extension,
        language: language.startsWith("zh") ? "中文" : language,
        score: 0,
        downloads: "",
        size: "",
        duration: "",
        extra: Number(group.Delay || 0) ? `时间偏移 ${group.Delay}ms` : "视频指纹精准匹配",
        fingerprintMatch: true,
        downloadUrl: file.Link,
        detailUrl: file.Link,
      });
      if (results.length >= limit) break;
    }
    if (results.length >= limit) break;
  }

  logger.info(`按视频指纹查询射手网完成: ${results.length} 条`);
  return results;
}

async function searchThunderFingerprint(cid, videoFileName, limit) {
  /*
   * ================================================================================
   * 步骤6.4：按视频 CID 查询迅雷字幕
   * ================================================================================
   * 目标：
   * 1) 使用 ChineseSubFinder 同款三段 SHA1 视频 CID
   * 2) 返回与具体视频字节匹配的迅雷字幕
   */
  logger.info("开始按视频 CID 查询迅雷字幕...");

  // 6.4.1 校验 CID 并请求公开接口
  if (!cid) {
    logger.info("按视频 CID 查询迅雷字幕完成: 缺少 CID");
    return [];
  }
  const response = await fetchWithTimeout(`${XUNLEI_FINGERPRINT_URL}/${encodeURIComponent(cid)}.json`, {
    headers: browserHeaders,
  });
  const json = await response.json();

  // 6.4.2 清洗并转换字幕结果
  const results = (Array.isArray(json?.sublist) ? json.sublist : [])
    .filter((item) => item?.surl && item?.sname)
    .slice(0, limit)
    .map((item) => ({
      source: "thunder-fingerprint",
      sourceLabel: "迅雷指纹",
      title: decodePossiblyMojibake(item.sname) || videoFileName,
      fileName: sanitizeFileName(decodePossiblyMojibake(item.sname) || `${videoFileName}.srt`),
      ext: path.extname(item.sname || item.surl).replace(".", "") || "srt",
      language: decodePossiblyMojibake(item.language) || "未知",
      score: Number(item.svote || item.rate || 0),
      downloads: "",
      size: "",
      duration: "",
      extra: "视频 CID 精准匹配",
      fingerprintMatch: true,
      downloadUrl: String(item.surl).replace(/\\\//g, "/"),
      detailUrl: String(item.surl).replace(/\\\//g, "/"),
    }));

  logger.info(`按视频 CID 查询迅雷字幕完成: ${results.length} 条`);
  return results;
}

function decodePossiblyMojibake(value) {
  // 6.4.3 修复迅雷旧接口把 UTF-8 当单字节编码解码的文本
  return repairMojibakeText(value);
}

async function searchAssrt(query, language, token, limit) {
  /*
   * ================================================================================
   * 步骤6.5：查询 ASSRT 字幕源
   * ================================================================================
   * 目标：
   * 1) 配置 Token 时优先查询官方 API
   * 2) 未配置 Token、API 失败或无结果时查询公开网页
   */
  logger.info("开始查询 ASSRT 字幕源...");

  // 6.5.1 有 Token 时优先使用官方 API
  if (token && (token !== accounts.token || Date.now() >= accounts.retryAt)) {
    try {
      const apiResults = await searchAssrtApi(query, language, token, limit);
      if (apiResults.length) {
        logger.info(`查询 ASSRT 字幕源完成: API ${apiResults.length} 条`);
        return apiResults;
      }
      logger.info("ASSRT API 无匹配结果，切换公开网页");
    } catch (error) {
      accounts.assrtFailure(token, error.message.startsWith("ASSRT ") ? error.message : "ASSRT API 暂不可用");
      logger.warn("ASSRT API 查询失败，切换公开网页", error.message);
    }
  }

  // 6.5.2 查询无需 Token 的公开网页
  const webResults = await searchAssrtWeb(query, language, limit);
  logger.info(`查询 ASSRT 字幕源完成: 网页 ${webResults.length} 条`);
  return webResults;
}

async function searchAssrtApi(query, language, token, limit) {
  /*
   * ================================================================================
   * 步骤6.5.3：查询 ASSRT 官方 API
   * ================================================================================
   * 目标：
   * 1) 使用用户自己的 Token 查询结构化接口
   * 2) 只缓存字幕 ID，下载时再换取临时链接
   */
  logger.info("开始查询 ASSRT 官方 API...");

  // 6.5.3.1 请求搜索接口并校验业务状态
  const searchUrl = new URL(`${ASSRT_API_URL}/sub/search`);
  searchUrl.searchParams.set("q", query);
  searchUrl.searchParams.set("cnt", String(clamp(limit, 1, 15)));
  searchUrl.searchParams.set("pos", "0");
  searchUrl.searchParams.set("token", token);
  const response = await fetchWithTimeout(searchUrl.href, { headers: browserHeaders, timeoutMs: 4000, allowErrorStatus: true, redirect: "manual" });
  const json = await response.json().catch(() => null);
  const issue = assrtIssue(json, response.status);
  if (issue) throw new Error(issue);
  if (token === accounts.token) accounts.notice = "";
  const items = Array.isArray(json?.sub?.subs) ? json.sub.subs : [];

  // 6.5.3.2 转换搜索结果并保留字幕 ID
  const results = items
    .filter((item) => assrtLanguageMatches(item?.lang, language))
    .slice(0, limit)
    .map((item) => {
      const title = item.native_name || item.videoname || `${query}.${item.subtype || "srt"}`;
      return {
        source: "assrt",
        sourceLabel: "ASSRT",
        title,
        fileName: sanitizeFileName(item.native_name || `${title}.${item.subtype || "srt"}`),
        ext: item.subtype || path.extname(item.native_name || "").replace(".", "") || "srt",
        language: item.lang?.desc || language,
        score: Number(item.vote_score || 0),
        downloads: "",
        size: "",
        duration: "",
        extra: ["API", item.release_site, item.upload_time].filter(Boolean).join(" · "),
        downloadUrl: "",
        detailUrl: `${ASSRT_API_URL}/sub/detail?id=${encodeURIComponent(item.id)}`,
        assrtId: Number(item.id),
        assrtToken: token,
      };
    });

  logger.info(`查询 ASSRT 官方 API 完成: ${results.length} 条`);
  return results;
}

function assrtLanguageMatches(lang, requestedLanguage) {
  // 6.5.3.3 按 ASSRT API 语言布尔值筛选目标语言
  const flags = lang?.langlist || {};
  if (requestedLanguage === "zh-CN") return Boolean(flags.langchs || flags.langdou);
  if (requestedLanguage === "zh-TW") return Boolean(flags.langcht || flags.langdou);
  if (requestedLanguage === "en") return Boolean(flags.langeng);
  if (requestedLanguage === "ja") return Boolean(flags.langjpn);
  return true;
}

async function searchAssrtWeb(query, language, limit) {
  /*
   * ================================================================================
   * 步骤6.5.4：查询 ASSRT 公开网页
   * ================================================================================
   * 目标：
   * 1) 无需 Token 读取公开搜索结果
   * 2) 保留公开下载地址供预览和下载复用
   */
  logger.info("开始查询 ASSRT 公开网页...");

  // 6.5.4.1 请求公开搜索页
  const searchUrl = new URL("/sub/", ASSRT_BASE_URL);
  searchUrl.searchParams.set("searchword", query);
  const response = await fetchWithTimeout(searchUrl.href, {
    headers: { ...browserHeaders, referer: ASSRT_BASE_URL },
    timeoutMs: 4500,
  });
  const html = await response.text();

  // 6.5.4.2 解析并筛选目标语言
  const results = parseAssrtWebSearchResults(html, language, limit);
  logger.info(`查询 ASSRT 公开网页完成: ${results.length} 条`);
  return results;
}

export function parseAssrtWebSearchResults(html, language, limit = 15) {
  /*
   * ================================================================================
   * 步骤6.5.5：解析 ASSRT 公开搜索页
   * ================================================================================
   * 目标：
   * 1) 从每个搜索卡片提取标题、语言、格式和下载地址
   * 2) 过滤不符合目标语言的结果并去重
   */
  logger.info("开始解析 ASSRT 公开搜索页...");

  // 6.5.5.1 按详情标题锚点划分结果卡片
  const source = String(html || "");
  const titleMatches = [...source.matchAll(/<a\b([^>]*\bclass=["'][^"']*\bintrotitle\b[^"']*["'][^>]*)>([\s\S]*?)<\/a>/gi)];
  const unique = new Map();
  for (const [index, match] of titleMatches.entries()) {
    const cardEnd = titleMatches[index + 1]?.index ?? source.length;
    const card = source.slice(match.index, cardEnd);
    const detailHref = matchFirst(match[1], /\bhref=["']([^"']+)["']/i);
    const downloadHref = matchFirst(card, /["']([^"']*\/download\/[^"']+)["']/i);
    if (!detailHref || !downloadHref) continue;

    // 6.5.5.2 读取卡片展示字段
    const titleAttribute = matchFirst(match[1], /\btitle=["']([^"']+)["']/i);
    const title = htmlDecode(titleAttribute || stripTags(match[2])).replace(/\s+/g, " ").trim();
    const cardText = htmlDecode(stripTags(card)).replace(/\s+/g, " ").trim();
    const release = matchFirst(cardText, /版本[：:]\s*(.*?)\s*(?:格式[：:]|语言[：:]|来源[：:]|日期[：:]|$)/i).trim();
    const format = matchFirst(cardText, /格式[：:]\s*([A-Za-z0-9+.-]+)/i).trim();
    const resultLanguage = matchFirst(cardText, /语言[：:]\s*(.*?)\s*(?:来源[：:]|日期[：:]|查阅次数[：:]|下载次数[：:]|$)/i).trim();
    if (!assrtWebLanguageMatches(resultLanguage, language)) continue;

    // 6.5.5.3 转换下载字段并按详情地址去重
    const detailUrl = new URL(htmlDecode(detailHref), ASSRT_BASE_URL).href;
    const downloadUrl = new URL(htmlDecode(downloadHref), ASSRT_BASE_URL).href;
    const remoteFileName = decodeUrlFileName(downloadUrl);
    const origin = matchFirst(cardText, /来源[：:]\s*(.*?)\s*(?:日期[：:]|查阅次数[：:]|下载次数[：:]|$)/i).trim();
    const uploadDate = matchFirst(cardText, /日期[：:]\s*([0-9-]+(?:\s+[0-9:]+)?)/i).trim();
    const downloads = matchFirst(cardText, /下载次数[：:]\s*(\d+)/i).trim();
    unique.set(detailUrl, {
      source: "assrt",
      sourceLabel: "ASSRT",
      title: title || release || remoteFileName,
      fileName: sanitizeFileName(remoteFileName || `${title || "subtitle"}.${format.toLowerCase() || "srt"}`),
      ext: path.extname(remoteFileName).replace(".", "") || format.toLowerCase() || "srt",
      language: resultLanguage || language,
      score: 0,
      downloads,
      size: "",
      duration: "",
      extra: ["网页", release, origin, uploadDate].filter(Boolean).join(" · "),
      downloadUrl,
      detailUrl,
      assrtChannel: "web",
    });
    if (unique.size >= limit) break;
  }

  const results = [...unique.values()];
  logger.info(`解析 ASSRT 公开搜索页完成: ${results.length} 条`);
  return results;
}

function assrtWebLanguageMatches(value, requestedLanguage) {
  // 6.5.5.4 按网页语言标签筛选目标语言
  const text = String(value || "").toLowerCase().replace(/\s+/g, " ");
  if (!text) return true;
  if (requestedLanguage === "zh-CN") return /简|双语|chs|simplified|chinese/.test(text);
  if (requestedLanguage === "zh-TW") return /繁|双语|cht|traditional|chinese/.test(text);
  if (requestedLanguage === "en") return /英|双语|eng|english/.test(text);
  if (requestedLanguage === "ja") return /日|jpn|japanese/.test(text);
  return true;
}

function decodeUrlFileName(value) {
  // 6.5.5.5 安全解码下载地址中的文件名
  const fileName = path.basename(new URL(value).pathname);
  try {
    return repairMojibakeText(decodeURIComponent(fileName));
  } catch {
    return repairMojibakeText(fileName);
  }
}

async function searchSubHd(query, language, limit) {
  /*
   * ================================================================================
   * 步骤7：查询 SubHD
   * ================================================================================
   * 目标：
   * 1) 请求当前可配置站点的搜索页
   * 2) 解析标题、语言、格式、下载数和详情页
   */
  logger.info("开始查询 SubHD...");

  // 7.1 请求搜索页
  const baseUrl = SUBHD_BASE_URL;
  const searchUrl = new URL(`/search/${encodeURIComponent(query)}`, `${baseUrl}/`).href;
  const response = await fetchWithTimeout(searchUrl, {
    headers: { ...browserHeaders, referer: `${baseUrl}/` },
  });
  const html = await response.text();

  // 7.2 解析并按目标语言筛选
  const results = parseSubHdSearchResults(html, baseUrl, language, limit);
  logger.info(`查询 SubHD 完成: ${results.length} 条`);
  return results;
}

export function parseSubHdSearchResults(html, baseUrl = SUBHD_BASE_URL, language = "zh-CN", limit = 40) {
  /*
   * ================================================================================
   * 步骤7.3：解析 SubHD 搜索结果
   * ================================================================================
   * 目标：
   * 1) 以字幕详情链接为边界提取结果卡片
   * 2) 去重并保留搜索页公开的质量字段
   */
  logger.info("开始解析 SubHD 搜索结果...");

  // 7.3.1 定位每个唯一字幕详情链接
  const source = String(html || "");
  const links = [...source.matchAll(/<a\b([^>]*\bhref=["'](\/a\/[A-Za-z0-9_-]+)["'][^>]*)>([\s\S]*?)<\/a>/gi)];
  const uniqueLinks = [];
  const seen = new Set();
  for (const match of links) {
    const href = htmlDecode(match[2]);
    if (seen.has(href)) continue;
    seen.add(href);
    uniqueLinks.push({ match, href });
  }

  // 7.3.2 截取卡片并转换为统一结果
  const results = [];
  for (let index = 0; index < uniqueLinks.length && results.length < limit; index += 1) {
    const current = uniqueLinks[index];
    const start = source.lastIndexOf('<div class="bg-white', current.match.index);
    const nextStart = index + 1 < uniqueLinks.length
      ? source.lastIndexOf('<div class="bg-white', uniqueLinks[index + 1].match.index)
      : source.length;
    const card = source.slice(Math.max(0, start), Math.max(current.match.index + current.match[0].length, nextStart));
    const parsed = parseSubHdResultCard(card, current.href, baseUrl, language);
    if (parsed) results.push(parsed);
  }

  logger.info(`解析 SubHD 搜索结果完成: ${results.length} 条`);
  return results;
}

function parseSubHdResultCard(card, href, baseUrl, requestedLanguage) {
  // 7.3.3 提取一张字幕卡片的展示字段
  const detailPattern = new RegExp(`<a\\b[^>]*href=["']${escapeRegExp(href)}["'][^>]*>([\\s\\S]*?)<\\/a>`, "i");
  const titles = [...String(card || "").matchAll(new RegExp(detailPattern.source, "gi"))]
    .map((match) => htmlDecode(stripTags(match[1])).replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (!titles.length) return null;

  const tagArea = matchFirst(card, /<div\b[^>]*class=["'][^"']*text-truncate[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
  const tags = [...tagArea.matchAll(/<span\b[^>]*>([\s\S]*?)<\/span>/gi)]
    .map((match) => htmlDecode(stripTags(match[1])).replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const languageText = tags.filter((item) => /双语|简体|繁体|英语|英文|日语|日文|中英|英中/i.test(item)).join(" ");
  if (!subHdLanguageMatches(languageText, requestedLanguage)) return null;

  const format = tags.find((item) => /^(?:SRT|ASS|SSA|VTT|SUB|SMI|SAMI|TTML|DFXP|ZIP|RAR|7Z)(?:\s*\/\s*(?:SRT|ASS|SSA|VTT|SUB|SMI|SAMI|TTML|DFXP))?$/i.test(item)) || "";
  const metrics = [...String(card || "").matchAll(/<span\b[^>]*class=["'][^"']*align-text-top[^"']*["'][^>]*>([\s\S]*?)<\/span>/gi)]
    .map((match) => htmlDecode(stripTags(match[1])).replace(/\s+/g, " ").trim());
  const title = titles.join(" · ");
  const subtitleId = href.split("/").filter(Boolean).pop() || "";
  return {
    source: "subhd",
    sourceLabel: "SubHD",
    title,
    fileName: sanitizeFileName(`${title}.${format.split("/")[0].trim().toLowerCase() || "srt"}`),
    ext: format.split("/")[0].trim().toLowerCase() || "srt",
    language: languageText || requestedLanguage,
    score: "",
    downloads: metrics[1] || "",
    size: metrics[0] || "",
    duration: "",
    extra: tags.join(" · "),
    downloadUrl: "",
    detailUrl: new URL(href, `${baseUrl}/`).href,
    subHdId: subtitleId,
    subHdBaseUrl: new URL(baseUrl).origin,
  };
}

function subHdLanguageMatches(value, requestedLanguage) {
  // 7.3.4 只排除明确不匹配的语言，未知标签仍允许后续内容校验
  const text = String(value || "").toLowerCase();
  if (!text) return true;
  if (requestedLanguage === "zh-CN") return /简|双语|中英|英中|中文|chinese/.test(text);
  if (requestedLanguage === "zh-TW") return /繁|双语|中英|英中|中文|chinese/.test(text);
  if (requestedLanguage === "en") return /英|双语|english|中英|英中/.test(text);
  if (requestedLanguage === "ja") return /日|japanese/.test(text);
  return true;
}

export async function searchSubtitleCat(query, language, limit, request = fetchWithTimeout) {
  /*
   * ================================================================================
   * 步骤7：查询 SubtitleCat
   * ================================================================================
   * 目标：
   * 1) 抓取搜索结果页
   * 2) 解析字幕标题、详情页、下载数和语言数
   */
  logger.info("开始查询 SubtitleCat...");

  // 7.1 请求搜索页
  const searchUrl = `https://subtitlecat.com/index.php?search=${encodeURIComponent(query)}`;
  const response = await request(searchUrl, { headers: browserHeaders });
  const html = await response.text();

  // 7.2 解析搜索结果
  const table = matchFirst(html, /<table[^>]*class=["'][^"']*sub-table[^"']*["'][\s\S]*?<tbody>([\s\S]*?)<\/tbody>/i);
  if (!table) {
    logger.info("查询 SubtitleCat 完成: 0 条");
    return [];
  }

  const rows = [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((match) => match[1]);
  const results = rows.slice(0, limit).map((row) => parseSubtitleCatRow(row, language)).filter(Boolean);

  logger.info(`查询 SubtitleCat 完成: ${results.length} 条`);
  return results;
}

function parseSubtitleCatRow(row, language) {
  // 7.3 解析单行数据
  const linkMatch = row.match(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
  if (!linkMatch) return null;

  const href = htmlDecode(linkMatch[1]);
  const title = htmlDecode(stripTags(linkMatch[2])).trim();
  const text = htmlDecode(stripTags(row)).replace(/\s+/g, " ").trim();
  const downloads = matchFirst(text, /(\d+)\s+downloads/i) || "";
  const languages = matchFirst(text, /(\d+)\s+languages/i) || "";
  const size = matchFirst(row, /sub-table__metric-value["'][^>]*>([^<]+)</i) || "";
  const originLanguage = matchFirst(text, /translated from ([^)]+?)(?:\s|$)/i) || "";
  const comment = row.includes("fa-thumbs-up") ? 1 : row.includes("fa-thumbs-down") ? -1 : 0;

  return {
    source: "subtitlecat",
    sourceLabel: "SubtitleCat",
    title,
    fileName: sanitizeFileName(`${title}-${language}.srt`),
    ext: "srt",
    language,
    score: comment,
    downloads,
    size: size.trim(),
    duration: "",
    extra: originLanguage ? `translated from ${originLanguage}` : "",
    downloadUrl: "",
    detailUrl: new URL(href, "https://subtitlecat.com/").href,
  };
}

async function readYifyPage(url) {
  if (!sourceAccess.getStore() || !accounts.yifyBrowser || !accounts.readPage) throw new Error("请在应用内打开 YIFY");
  try {
    const page = await accounts.readPage(url, "", "", "yify", remoteReads.getStore());
    if (page.failure) throw new SubtitleReadError(page.failure, { stage: "no-link" });
    return page;
  } catch (error) {
    if (error instanceof SubtitleReadError) throw error;
    throw new SubtitleReadError(error.message || "YIFY 验证未完成", { stage: "verification" });
  }
}

async function searchYify(query, language, limit, browser = false) {
  /*
   * ================================================================================
   * 步骤8：查询 YIFY Subtitles
   * ================================================================================
   * 目标：
   * 1) 用站内联想接口把片名转为 IMDb ID
   * 2) 抓取影片字幕表并按目标语言过滤
   */
  logger.info("开始查询 YIFY Subtitles...");

  // 8.1 获取候选影片
  if (!browser && accounts?.yifyChallenge) throw new SubtitleReadError("YIFY 需要网站验证", { stage: "verification" });
  const movies = await searchYifyMovies(query, browser);
  const languageAliases = yifyLanguageAliases[language] || [];
  if (!languageAliases.length || !movies.length) {
    logger.info("查询 YIFY Subtitles 完成: 0 条");
    return [];
  }

  // 8.2 抓取每个影片的字幕表
  const rows = [];
  for (const movie of movies.slice(0, 3)) {
    const movieUrl = new URL(`/movie-imdb/${movie.imdb}`, YIFY_BASE_URL).href;
    const html = browser ? (await readYifyPage(movieUrl)).html
      : await fetchWithTimeout(movieUrl, { headers: { ...browserHeaders, referer: YIFY_BASE_URL } }).then(r => r.text());
    rows.push(...parseYifyRows(html, movie, languageAliases));
    if (rows.length >= limit) break;
  }

  // 8.3 返回统一结果
  const results = rows
    .sort((left, right) => Number(right.score || 0) - Number(left.score || 0))
    .slice(0, limit);
  if (browser) for (const result of results) result.yifyPage = true;
  logger.info(`查询 YIFY Subtitles 完成: ${results.length} 条`);
  return results;
}

async function searchYifyMovies(query, browser) {
  // 8.4 查询 YIFY 影片联想接口
  const imdbFromQuery = matchFirst(query, /(tt\d{5,12})/i);
  if (imdbFromQuery) return [{ movie: query, imdb: imdbFromQuery }];

  const searchUrl = new URL("/ajax/search/", YIFY_BASE_URL);
  searchUrl.searchParams.set("mov", query);
  const json = browser ? (await readYifyPage(searchUrl.href)).movies : await fetchWithTimeout(searchUrl.href, {
    headers: { ...browserHeaders, accept: "application/json,text/plain,*/*" },
  }).then(r => r.json());
  return Array.isArray(json)
    ? json
        .filter((item) => /^tt\d{5,12}$/.test(item?.imdb))
        .map((item) => ({ movie: String(item.movie || query), imdb: String(item.imdb) }))
    : [];
}

function parseYifyRows(html, movie, languageAliases) {
  // 8.5 解析 YIFY 字幕表格行
  const rows = [...html.matchAll(/<tr\b[^>]*data-id=["']([^"']+)["'][^>]*>([\s\S]*?)<\/tr>/gi)];
  return rows
    .map((match) => parseYifyRow(match[2], movie, languageAliases))
    .filter(Boolean);
}

function parseYifyRow(row, movie, languageAliases) {
  // 8.6 解析 YIFY 单条字幕
  const languageName = htmlDecode(matchFirst(row, /<span[^>]*class=["'][^"']*sub-lang[^"']*["'][^>]*>([^<]+)</i)).trim();
  if (!languageAliases.some((item) => item.toLowerCase() === languageName.toLowerCase())) {
    return null;
  }

  const linkMatch = row.match(/<td>\s*<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
  if (!linkMatch) return null;

  const detailUrl = new URL(htmlDecode(linkMatch[1]), YIFY_BASE_URL).href;
  if (!detailUrl.startsWith(YIFY_BASE_URL + "/subtitles/")) return null;
  const release = htmlDecode(stripTags(linkMatch[2]))
    .trim()
    .replace(/^subtitle\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();
  const uploader = htmlDecode(stripTags(matchFirst(row, /<td[^>]*class=["'][^"']*uploader-cell[^"']*["'][^>]*>([\s\S]*?)<\/td>/i))).trim();

  return {
    source: "yify",
    sourceLabel: "YIFY Subtitles",
    title: release || movie.movie,
    fileName: sanitizeFileName(`${release || movie.movie}.srt`),
    ext: "srt",
    language: languageName,
    score: Number(matchFirst(row, /<span[^>]*class=["']label[^"']*["'][^>]*>(-?\d+)<\/span>/i) || 0),
    downloads: "",
    size: "",
    duration: "",
    extra: uploader ? `uploader: ${uploader}` : movie.movie,
    downloadUrl: "",
    detailUrl,
  };
}

async function searchSubf2m(query, language, limit) {
  /*
   * ================================================================================
   * 步骤9：查询 Subf2m
   * ================================================================================
   * 目标：
   * 1) 先按片名找影片页
   * 2) 再进入指定语言页解析字幕项
   */
  logger.info("开始查询 Subf2m...");

  // 9.1 校验语言支持
  const languagePath = subf2mLanguagePaths[language];
  if (!languagePath) {
    logger.info("查询 Subf2m 完成: 当前语言不支持");
    return [];
  }

  // 9.2 搜索影片页
  const searchUrl = new URL("/subtitles/searchbytitle", SUBF2M_BASE_URL);
  searchUrl.searchParams.set("query", query);
  searchUrl.searchParams.set("l", "");
  const response = await fetchWithTimeout(searchUrl.href, { headers: browserHeaders });
  const html = await response.text();
  const movies = parseSubf2mMovies(html).slice(0, 3);

  // 9.3 解析字幕项
  const results = [];
  for (const movie of movies) {
    const pageUrl = new URL(`${movie.path}/${languagePath}`, SUBF2M_BASE_URL).href;
    const pageResponse = await fetchWithTimeout(pageUrl, {
      headers: { ...browserHeaders, referer: searchUrl.href },
    });
    const pageHtml = await pageResponse.text();
    results.push(...parseSubf2mRows(pageHtml, movie, languagePath));
    if (results.length >= limit) break;
  }

  logger.info(`查询 Subf2m 完成: ${results.length} 条`);
  return results.slice(0, limit);
}

function parseSubf2mMovies(html) {
  // 9.4 解析 Subf2m 影片搜索结果
  const matches = [...html.matchAll(/<div[^>]*class=["']title["'][^>]*>\s*<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)];
  return matches.map((match) => ({
    path: htmlDecode(match[1]),
    title: htmlDecode(stripTags(match[2])).replace(/\s+/g, " ").trim(),
  }));
}

function parseSubf2mRows(html, movie, languagePath) {
  // 9.5 解析 Subf2m 字幕列表
  const rows = [...html.matchAll(/<li[^>]*class=["'][^"']*item[^"']*["'][^>]*>([\s\S]*?<a\s+[^>]*class=["'][^"']*download icon-download[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>)[\s\S]*?<\/li>/gi)]
    .map((match) => ({ row: match[1], href: match[2] }));

  return rows.map(({ row, href }) => {
    const releaseLines = [...row.matchAll(/<ul[^>]*class=["'][^"']*scrolllist[^"']*["'][^>]*>([\s\S]*?)<\/ul>/gi)]
      .flatMap((list) => [...list[1].matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)])
      .map((item) => htmlDecode(stripTags(item[1])).replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const release = releaseLines.join(" / ") || movie.title;
    const detailUrl = new URL(htmlDecode(href), SUBF2M_BASE_URL).href;

    return {
      source: "subf2m",
      sourceLabel: "Subf2m",
      title: release,
      fileName: sanitizeFileName(`${release}.srt`),
      ext: "srt",
      language: languagePath,
      score: "",
      downloads: "",
      size: "",
      duration: "",
      extra: movie.title,
      downloadUrl: "",
      detailUrl,
    };
  });
}

async function searchMovieSubtitles(query, language, limit) {
  /*
   * ================================================================================
   * 步骤10：查询 MovieSubtitles.org
   * ================================================================================
   * 目标：
   * 1) 搜索普通电影字幕
   * 2) 进入电影页解析指定语言字幕
   * 3) 返回可预览的 ZIP 字幕结果
   */
  logger.info("开始查询 MovieSubtitles.org...");

  // 10.1 校验语言支持
  const languageCode = movieSubtitlesLanguageCodes[language];
  if (!languageCode) {
    logger.info("查询 MovieSubtitles.org 完成: 当前语言不支持");
    return [];
  }

  // 10.2 请求电影搜索页
  const searchUrl = new URL(MOVIE_SUBTITLES_SEARCH_URL);
  searchUrl.searchParams.set("q", query);
  const response = await fetchWithTimeout(searchUrl.href, {
    headers: { ...browserHeaders, "accept-language": "en-US,en;q=0.9" },
  });
  const html = await response.text();
  const movies = parseMovieSubtitlesMovies(html).slice(0, 3);

  // 10.3 进入电影页解析字幕条目
  const results = [];
  for (const movie of movies) {
    const pageResponse = await fetchWithTimeout(movie.detailUrl, {
      headers: { ...browserHeaders, referer: MOVIE_SUBTITLES_BASE_URL },
    });
    const pageHtml = await pageResponse.text();
    results.push(...parseMovieSubtitlesRows(pageHtml, movie, languageCode));
    if (results.length >= limit) break;
  }

  logger.info(`查询 MovieSubtitles.org 完成: ${results.length} 条`);
  return results.slice(0, limit);
}

function parseMovieSubtitlesMovies(html) {
  // 10.4 解析电影搜索结果
  const matches = [...html.matchAll(/<a\s+[^>]*href=["']([^"']*movie-\d+\.html)["'][^>]*>([\s\S]*?)<\/a>/gi)];
  return matches.map((match) => ({
    title: htmlDecode(stripTags(match[2])).replace(/\s+/g, " ").trim(),
    detailUrl: new URL(htmlDecode(match[1]), MOVIE_SUBTITLES_BASE_URL).href,
  })).filter((movie) => movie.title);
}

function parseMovieSubtitlesRows(html, movie, languageCode) {
  // 10.5 解析电影字幕列表
  const matches = [...html.matchAll(/<a\s+[^>]*href=["']([^"']*subtitle-\d+\.html)["'][^>]*title=["']Download\s+([^"']+?)\s+subtitles["'][^>]*>/gi)];
  const unique = new Map();

  for (const match of matches) {
    const href = htmlDecode(match[1]);
    const languageName = htmlDecode(match[2]).trim();
    const detailUrl = new URL(href, MOVIE_SUBTITLES_BASE_URL).href;
    if (unique.has(detailUrl) || !movieSubtitlesLanguageMatches(languageName, languageCode)) {
      continue;
    }

    const index = match.index || 0;
    const snippet = html.slice(index, index + 1800);
    const title = htmlDecode(stripTags(matchFirst(snippet, /<b>([\s\S]*?)<\/b>/i)))
      .replace(/\s+/g, " ")
      .trim() || movie.title;
    const redScore = Number(matchFirst(snippet, /<span[^>]*color:\s*red[^>]*>(-?\d+)<\/span>/i) || 0);
    const greenScore = Number(matchFirst(snippet, /<span[^>]*color:\s*green[^>]*>(-?\d+)<\/span>/i) || 0);
    const downloads = matchFirst(snippet, /title=["']downloaded["'][\s\S]*?<td[^>]*>([^<]+)<\/td>/i).trim();
    const size = matchFirst(snippet, /title=["']size["'][\s\S]*?<td[^>]*>([^<]+)<\/td>/i).trim();
    if (/^0(?:\.0+)?\s*kb$/i.test(size)) {
      continue;
    }

    unique.set(detailUrl, {
      source: "moviesubtitles",
      sourceLabel: "MovieSubtitles",
      title,
      fileName: sanitizeFileName(`${title}.srt`),
      ext: "srt",
      language: languageName,
      score: greenScore - redScore,
      downloads,
      size,
      duration: "",
      extra: movie.title,
      downloadUrl: "",
      detailUrl,
    });
  }

  return [...unique.values()];
}

function movieSubtitlesLanguageMatches(languageName, languageCode) {
  // 10.6 判断电影源语言是否匹配
  const lower = String(languageName || "").toLowerCase();
  return languageCode === "en" ? lower === "english" : false;
}

async function searchTvSubtitles(query, language, limit) {
  /*
   * ================================================================================
   * 步骤11：查询 TVSubtitles.net
   * ================================================================================
   * 目标：
   * 1) 搜索普通剧集字幕
   * 2) 进入剧集季页解析每集字幕
   * 3) 返回可预览的 ZIP 字幕结果
   */
  logger.info("开始查询 TVSubtitles.net...");

  // 11.1 校验语言支持
  const languageCode = tvSubtitlesLanguageCodes[language];
  if (!languageCode) {
    logger.info("查询 TVSubtitles.net 完成: 当前语言不支持");
    return [];
  }

  // 11.2 请求剧集搜索页
  const title = stripEpisodeTokens(query).replace(/^[.\s_-]+|[.\s_-]+$/g, "");
  if (!title) return [];
  const response = await fetchWithTimeout(new URL("/search2.php", TV_SUBTITLES_BASE_URL).href, {
    method: "POST",
    headers: { ...browserHeaders, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ qs: title }).toString(),
    timeoutMs: 20000,
  });
  const html = await response.text();
  const found = parseTvSubtitlesShows(html);
  // 精确命中剧名后不要再抓同名衍生剧，否则慢请求会拖丢已经拿到的剧集。
  const exact = found.filter(show => normalizeComparableText(show.title.replace(/\s*\(\d{4}[^)]*\)$/, "")) === normalizeComparableText(title));
  const shows = (exact.length ? exact : found).slice(0, 3);
  const episode = parseEpisodeQuery(query);

  // 11.3 进入季页解析字幕条目
  const results = [];
  for (const show of shows) {
    const firstPageUrl = episode.season ? buildTvSubtitlesSeasonUrl(show.detailUrl, episode.season) : show.detailUrl;
    const firstPageResponse = await fetchWithTimeout(firstPageUrl, {
      headers: { ...browserHeaders, referer: TV_SUBTITLES_BASE_URL },
    });
    const firstPageHtml = await firstPageResponse.text();
    const seasonUrls = episode.season
      ? [buildTvSubtitlesSeasonUrl(show.detailUrl, episode.season)]
      : collectTvSubtitlesSeasonUrls(firstPageHtml, firstPageResponse.url || firstPageUrl);
    for (const seasonUrl of seasonUrls.slice(0, MAX_TV_SEASON_PAGES)) {
      const pageHtml = seasonUrl === firstPageUrl || seasonUrl === (firstPageResponse.url || firstPageUrl)
        ? firstPageHtml
        : await fetchTvSubtitlesSeasonHtml(seasonUrl);
      results.push(...parseTvSubtitlesRows(pageHtml, show, languageCode, episode));
      if (results.length >= limit) break;
    }
    if (results.length >= limit) break;
  }

  logger.info(`查询 TVSubtitles.net 完成: ${results.length} 条`);
  return results.slice(0, limit);
}

function parseTvSubtitlesShows(html) {
  // 11.4 解析剧集搜索结果
  const matches = [...html.matchAll(/<a\s+[^>]*href=["']([^"']*tvshow-\d+\.html)["'][^>]*>([\s\S]*?)<\/a>/gi)];
  return matches.map((match) => ({
    title: htmlDecode(stripTags(match[2])).replace(/\s+/g, " ").trim(),
    detailUrl: new URL(htmlDecode(match[1]), TV_SUBTITLES_BASE_URL).href,
  })).filter((show) => show.title);
}

function buildTvSubtitlesSeasonUrl(showUrl, season) {
  // 11.5 根据搜索词中的季数构造季页
  return showUrl.replace(/tvshow-(\d+)(?:-\d+)?\.html/i, `tvshow-$1-${season}.html`);
}

function collectTvSubtitlesSeasonUrls(html, currentUrl) {
  // 11.6 收集剧集全部季页
  const seasons = new Map();
  const showId = matchFirst(currentUrl, /tvshow-(\d+)(?:-\d+)?\.html/i);
  const addUrl = (value) => {
    const resolved = new URL(htmlDecode(value), currentUrl).href;
    const resolvedShowId = matchFirst(resolved, /tvshow-(\d+)-\d+\.html/i);
    const season = parseTvSubtitlesSeasonNumber(resolved);
    if (showId && resolvedShowId === showId && season) {
      seasons.set(season, new URL(`/tvshow-${showId}-${season}.html`, TV_SUBTITLES_BASE_URL).href);
    }
  };

  addUrl(currentUrl);
  for (const match of html.matchAll(/href=["']([^"']*tvshow-\d+-\d+\.html)["']/gi)) {
    addUrl(match[1]);
  }

  return [...seasons.entries()]
    .sort((left, right) => left[0] - right[0])
    .map((item) => item[1]);
}

function parseTvSubtitlesSeasonNumber(url) {
  // 11.7 解析 TVSubtitles 季页编号
  return Number(matchFirst(String(url || ""), /tvshow-\d+-(\d+)\.html/i) || 0);
}

function parseEpisodeQuery(query) {
  // 11.8 从 S01E02 或 1x02 形式提取季集
  const normalized = String(query || "");
  const sxe = normalized.match(/\bs0*(\d{1,2})\s*e0*(\d{1,3})\b/i);
  if (sxe) return { season: Number(sxe[1]), episode: Number(sxe[2]), token: sxe[0] };
  const nxm = normalized.match(/\b0*(\d{1,2})\s*x\s*0*(\d{1,3})\b/i);
  if (nxm) return { season: Number(nxm[1]), episode: Number(nxm[2]), token: nxm[0] };
  return { season: 0, episode: 0, token: "" };
}

async function fetchTvSubtitlesSeasonHtml(seasonUrl) {
  // 11.9 请求 TVSubtitles 季页
  const pageResponse = await fetchWithTimeout(seasonUrl, {
    headers: { ...browserHeaders, referer: TV_SUBTITLES_BASE_URL },
  });
  return pageResponse.text();
}

function parseTvSubtitlesRows(html, show, languageCode, episode = {}) {
  // 11.10 解析剧集字幕列表
  const rows = [...html.matchAll(/<tr\b[^>]*>\s*<td>(\d+x\d+)<\/td>\s*<td[^>]*>\s*<a\s+[^>]*href=["'][^"']*episode-\d+\.html["'][^>]*>\s*<b>([\s\S]*?)<\/b>\s*<\/a>\s*<\/td>\s*<td>(\d+)<\/td>\s*<td>([\s\S]*?)<\/td>\s*<\/tr>/gi)];
  const results = [];

  for (const row of rows) {
    const episodeNumber = htmlDecode(row[1]).trim();
    if (episode.season && episode.episode && !tvEpisodeNumberMatches(episodeNumber, episode)) {
      continue;
    }

    const episodeTitle = htmlDecode(stripTags(row[2])).replace(/\s+/g, " ").trim();
    const amount = htmlDecode(row[3]).trim();
    const subtitlesCell = row[4];
    const links = [...subtitlesCell.matchAll(/<a\s+[^>]*href=["']([^"']*subtitle-\d+\.html)["'][^>]*>\s*<img[^>]*alt=["']([^"']+)["'][^>]*>/gi)];

    for (const link of links) {
      const siteLanguage = htmlDecode(link[2]).trim().toLowerCase();
      if (siteLanguage !== languageCode) continue;

      const title = `${show.title} ${episodeNumber} ${episodeTitle}`.trim();
      results.push({
        source: "tvsubtitles",
        sourceLabel: "TVSubtitles",
        title,
        fileName: sanitizeFileName(`${title}.${siteLanguage}.srt`),
        ext: "srt",
        language: siteLanguage,
        score: "",
        downloads: amount,
        size: "",
        duration: "",
        extra: show.title,
        downloadUrl: "",
        detailUrl: new URL(htmlDecode(link[1]), TV_SUBTITLES_BASE_URL).href,
      });
    }
  }

  return results;
}

function tvEpisodeNumberMatches(episodeNumber, episode) {
  // 11.11 判断 TVSubtitles 行是否匹配指定集数
  const match = String(episodeNumber || "").match(/0*(\d{1,2})\s*x\s*0*(\d{1,3})/i);
  if (!match) return false;
  return Number(match[1]) === episode.season && Number(match[2]) === episode.episode;
}

async function searchAddic7ed(query, language, limit) {
  /*
   * ================================================================================
   * 步骤12：查询 Addic7ed 字幕源
   * ================================================================================
   * 目标：
   * 1) 搜索英文剧集字幕
   * 2) 解析季页表格中的直接下载链接
   */
  logger.info("开始查询 Addic7ed 字幕源...");

  // 只请求当前界面允许的语言
  if (!addicLanguages.has(language)) {
    logger.info("查询 Addic7ed 字幕源完成: 语言不支持");
    return [];
  }

  // 12.2 查找剧集页面
  const episode = parseEpisodeQuery(query);
  const show = await fetchAddic7edShow(query, episode.season);
  if (!show?.id) {
    logger.info("查询 Addic7ed 字幕源完成: 未找到剧集");
    return [];
  }

  // 12.3 拉取季页结果
  const seasons = episode.season ? [episode.season] : show.seasons.slice(0, Math.max(1, Math.min(show.seasons.length, 5)));
  const results = [];
  for (const season of seasons) {
    const seasonHtml = await fetchAddic7edSeasonHtml(show.id, season, show.pageUrl);
    results.push(...parseAddic7edRows(seasonHtml, show, season, episode, language));
    if (results.length >= limit) break;
  }

  logger.info(`查询 Addic7ed 字幕源完成: ${results.length} 条`);
  return results.slice(0, limit);
}

const addicPages = new Map();
async function addicPage(url, referer, season = false, showOnly = false) {
  const cookie = sourceAccess.getStore() && accounts.addic;
  const key = (cookie ? "user:" : "guest:") + showOnly + url;
  const cached = addicPages.get(key);
  if (cached && cached.until > Date.now()) return cached;
  const response = await fetchWithTimeout(url, {
    headers: { ...browserHeaders, referer, ...(cookie && { cookie }), ...(season && { "x-requested-with": "XMLHttpRequest" }) },
    timeoutMs: ADDIC7ED_TIMEOUT_MS, showOnly,
  });
  const html = await response.text();
  if (/name=["']loginform["']|action=["']dologin.php["']/i.test(html)) {
    if (cookie) accounts.addicExpired = true;
    throw new Error("请在设置中登录 Addic7ed");
  }
  if (cookie && accounts.addic === cookie && /href=["']\/?login\.php["']/i.test(html)) accounts.addicExpired = true;
  if (requiresSiteVerification(html)) throw new Error("Addic7ed 需要网站验证，请在设置中登录");
  if (season && !/<(?:tr|table|form)\b/i.test(html) && !/no (?:subtitles|episodes)/i.test(html)) {
    throw new Error("Addic7ed 没有返回有效的季页");
  }
  const page = { html, url: response.url, until: Date.now() + 180000 };
  if (addicPages.size >= 16) addicPages.delete(addicPages.keys().next().value);
  if (!cookie || accounts.addic === cookie) addicPages.set(key, page);
  return page;
}

async function fetchAddic7edShow(query, season) {
  /*
   * ================================================================================
   * 步骤13：查找 Addic7ed 剧集
   * ================================================================================
   * 目标：
   * 1) 用搜索页定位 /show/{id}
   * 2) 解析剧名和可用季数
   */
  logger.info("开始查找 Addic7ed 剧集...");

  // 13.1 请求搜索页
  const searchUrl = `${ADDIC7ED_BASE_URL}/search.php?search=${encodeURIComponent(stripEpisodeTokens(query).trim() || query)}&Submit=Search`;
  const response = await addicPage(searchUrl, ADDIC7ED_BASE_URL, false, Boolean(season));
  const html = response.html;
  const wanted = stripEpisodeTokens(query).trim().toLowerCase();
  const exact = [...html.matchAll(/<a\b[^>]*href=["']\/?show\/(\d+)["'][^>]*>([\s\S]*?)<\/a>/gi)]
    .find(m => htmlDecode(stripTags(m[2])).trim().toLowerCase() === wanted);

  // 13.2 提取剧集 ID 和标题
  const id =
    matchFirst(response.url || "", /\/show\/(\d+)/i) ||
    exact?.[1] ||
    matchFirst(html, /loadShow\((\d+),\s*\d+/i);
  if (!id) {
    logger.info("查找 Addic7ed 剧集完成: empty");
    return null;
  }

  const title =
    htmlDecode(stripTags(matchFirst(html, /<font[^>]*>\s*([^<]+?)\s+subtitles\s*<\/font>/i))).trim() ||
    htmlDecode(matchFirst(html, /Download\s+(.+?)\s+subtitles/i)).trim() ||
    stripEpisodeTokens(query).trim();
  const seasons = [...html.matchAll(new RegExp(`loadShow\\(${escapeRegExp(id)},\\s*(\\d+)`, "gi"))]
    .map((match) => Number(match[1]))
    .filter((item) => Number.isFinite(item) && item > 0);

  const show = {
    id,
    title,
    pageUrl: new URL(`/show/${id}`, ADDIC7ED_BASE_URL).href,
    seasons: seasons.length ? [...new Set(seasons)].sort((left, right) => left - right) : [1],
  };

  logger.info("查找 Addic7ed 剧集完成", show.title);
  return show;
}

async function fetchAddic7edSeasonHtml(showId, season, referer) {
  /*
   * ================================================================================
   * 步骤14：请求 Addic7ed 季页
   * ================================================================================
   * 目标：
   * 1) 调用站点 Ajax 季页接口
   * 2) 返回包含字幕行的 HTML 表格
   */
  logger.info("开始请求 Addic7ed 季页...", showId, season);

  // 14.1 请求 Ajax 接口
  const url = `${ADDIC7ED_BASE_URL}/ajax_loadShow.php?show=${encodeURIComponent(showId)}&season=${encodeURIComponent(season)}&langs=&hd=0&hi=0`;
  const { html } = await addicPage(url, referer || ADDIC7ED_BASE_URL, true);

  logger.info("请求 Addic7ed 季页完成", showId, season);
  return html;
}

function parseAddic7edRows(html, show, season, requestedEpisode, lang) {
  /*
   * ================================================================================
   * 步骤15：解析 Addic7ed 字幕行
   * ================================================================================
   * 目标：
   * 1) 从季页表格提取英文字幕
   * 2) 转成统一搜索结果结构
   */
  logger.info("开始解析 Addic7ed 字幕行...");

  // 15.1 遍历完成状态的表格行
  const rows = [...String(html || "").matchAll(/<tr\b[^>]*class=["'][^"']*completed[^"']*["'][^>]*>([\s\S]*?)<\/tr>/gi)];
  const results = [];
  for (const row of rows) {
    const cells = [...row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((match) => match[1]);
    if (cells.length < 10) continue;

    // 15.2 提取字段并过滤语言、集数
    const episodeNumber = Number(htmlDecode(stripTags(cells[1])).trim());
    if (requestedEpisode?.episode && episodeNumber !== requestedEpisode.episode) continue;
    const language = htmlDecode(stripTags(cells[3])).replace(/\s+/g, " ").trim();
    if (Number(stripTags(cells[0]).trim()) !== season || !Number.isInteger(episodeNumber)) continue;
    if (language !== addicLanguages.get(lang)) continue;
    const href = matchFirst(cells[9], /href=["']([^"']+)["']/i);
    if (!/^\/(?:updated|original)\/\d+\/\d+\/\d+$/i.test(href)) continue;

    const title = htmlDecode(stripTags(cells[2])).replace(/\s+/g, " ").trim();
    const version = htmlDecode(stripTags(cells[4])).replace(/\s+/g, " ").trim();
    const completed = htmlDecode(stripTags(cells[5])).replace(/\s+/g, " ").trim();
    const displayTitle = `${show.title} S${String(season).padStart(2, "0")}E${String(episodeNumber).padStart(2, "0")} ${title}`.trim();

    results.push({
      source: "addic7ed",
      sourceLabel: "Addic7ed",
      title: displayTitle,
      fileName: sanitizeFileName(`${displayTitle}.${language}.srt`),
      ext: "srt",
      language,
      score: completed || "",
      downloads: "",
      size: "",
      duration: "",
      extra: version,
      downloadUrl: new URL(htmlDecode(href), ADDIC7ED_BASE_URL).href,
      detailUrl: show.pageUrl,
    });
  }

  logger.info(`解析 Addic7ed 字幕行完成: ${results.length} 条`);
  return results;
}

async function readAvPage(url, referer, interactive = false) {
  if (new URL(url).origin !== AV_SUBTITLES_BASE_URL) throw new Error("原站地址不匹配");
  const session = accounts.av;
  if ((interactive || accounts.browserSession) && accounts.readPage && sourceAccess.getStore()) {
    if (remoteReads.getStore()?.closed) throw new Error("读取已取消");
    const page = await accounts.openPage(url, undefined, false, interactive ? "auto" : "quiet", remoteReads.getStore());
    if (session.expired) throw new SubtitleReadError("登录已过期，请重新登录", { stage: "login" });
    // 沿用同一套番号和语言匹配。仅接受原站公开的影片与字幕链接。
    const escape = value => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
    return page.links.map(([path, label]) => `<a href="${escape(path)}">${escape(label)}</a>`).join("");
  }
  const signed = sourceAccess.getStore() && !session.expired && session.cookie;
  const cookie = signed || (sourceAccess.getStore() && session.guestCookie);
  const response = await fetchWithTimeout(url, { headers: { ...browserHeaders, referer, ...(cookie && { cookie }) }, redirect: "manual", allowErrorStatus: true });
  const html = await response.text();
  if (response.headers.get("cf-mitigated") === "challenge" || requiresSiteVerification(html)) {
    if (sourceAccess.getStore()) session.challengeUrl = url;
    throw new SubtitleReadError("需要在原站完成验证", { stage: "verification" });
  }
  if (!response.ok) throw new SubtitleReadError("HTTP " + response.status, { httpStatus: response.status });
  if (signed && loggedIn(html)) session.verified = true;
  if (signed && session === accounts.av && !loggedIn(html) && /href=["']\/login\.php/i.test(html)) {
    session.expired = true;
    throw new SubtitleReadError("登录已过期，请在设置中重新登录", { stage: "login" });
  }
  return html;
}

async function searchAvSubtitles(query, language, limit, interactive) {
  /*
   * ================================================================================
   * 步骤16：查询 AVSubtitles 字幕源
   * ================================================================================
   * 目标：
   * 1) 按编号或关键词搜索专项字幕
   * 2) 解析电影详情页中的语言字幕入口
   */
  logger.info("开始查询 AVSubtitles 字幕源...");

  // 16.1 映射语言
  const languageCode = getAvSubtitlesLanguageCode(language);
  if (!languageCode) {
    logger.info("查询 AVSubtitles 字幕源完成: 语言不支持");
    return [];
  }

  // 16.2 按标准番号变体请求搜索页。
  const catalogIdentity = extractAvIdentity(query);
  if (!catalogIdentity) {
    logger.info("查询 AVSubtitles 字幕源完成: 缺少编号");
    return [];
  }
  const searchTerms = buildAvSearchTerms(catalogIdentity);
  const movieMap = new Map();
  let lastSearchUrl = `${AV_SUBTITLES_BASE_URL}/search`;
  for (const searchTerm of searchTerms) {
    const searchUrl = `${AV_SUBTITLES_BASE_URL}/search_results.php?search=${encodeURIComponent(searchTerm)}&category=jav&language=${encodeURIComponent(languageCode)}`;
    const html = await readAvPage(searchUrl, AV_SUBTITLES_BASE_URL + "/search", interactive);
    const movies = parseAvSubtitlesSearchResults(html, catalogIdentity, limit);
    for (const movie of movies) {
      if (!movieMap.has(movie.detailUrl)) {
        movieMap.set(movie.detailUrl, movie);
      }
    }
    lastSearchUrl = searchUrl;
    if (movieMap.size) break;
  }
  const movies = [...movieMap.values()];

  // 16.3 拉取详情页并解析字幕入口
  const results = [];
  for (const movie of movies.slice(0, 6)) {
    const detailHtml = await readAvPage(movie.detailUrl, lastSearchUrl, interactive);
    results.push(...parseAvSubtitlesDetail(detailHtml, movie, languageCode));
    if (results.length >= limit) break;
  }

  logger.info(`查询 AVSubtitles 字幕源完成: ${results.length} 条`);
  return results.slice(0, limit);
}

function getAvSubtitlesLanguageCode(language) {
  // 16.4 映射 AVSubtitles 语言代码
  return (
    {
      "zh-CN": "zh",
      "zh-TW": "zh",
      en: "en",
      ja: "ja",
    }[language] || ""
  );
}

export function parseAvSubtitlesSearchResults(html, catalogIdentity, limit) {
  /*
   * ================================================================================
   * 步骤17：解析 AVSubtitles 搜索结果
   * ================================================================================
   * 目标：
   * 1) 提取电影详情页链接
   * 2) 用编号做相关性过滤
   */
  logger.info("开始解析 AVSubtitles 搜索结果...");

  // 17.1 提取搜索结果链接
  const unique = new Map();
  for (const match of String(html || "").matchAll(/<a\b[^>]*href=["']([^"']*\/movie\d+\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = htmlDecode(match[1]);
    const title = htmlDecode(stripTags(match[2])).replace(/\s+/g, " ").trim();
    if (!title) continue;
    if (!sameAvIdentity(extractAvIdentity(title, { allowLooseCode: true }), catalogIdentity)) continue;
    const detailUrl = new URL(href, AV_SUBTITLES_BASE_URL).href;
    if (!unique.has(detailUrl)) unique.set(detailUrl, { title, detailUrl, catalogCode: catalogIdentity.canonicalCode });
    if (unique.size >= limit) break;
  }

  logger.info(`解析 AVSubtitles 搜索结果完成: ${unique.size} 条`);
  return [...unique.values()];
}

function parseAvSubtitlesDetail(html, movie, languageCode) {
  /*
   * ================================================================================
   * 步骤18：解析 AVSubtitles 详情页
   * ================================================================================
   * 目标：
   * 1) 读取指定语言字幕详情入口
   * 2) 转成统一搜索结果结构
   */
  logger.info("开始解析 AVSubtitles 详情页...");

  // 18.1 提取字幕入口
  const results = [];
  const pattern = new RegExp(`href=["']([^"']*/subtitles/${escapeRegExp(languageCode)}/\\d+)["'][^>]*>([\\s\\S]*?)<\\/a>`, "gi");
  for (const match of String(html || "").matchAll(pattern)) {
    const detailUrl = new URL(htmlDecode(match[1]), AV_SUBTITLES_BASE_URL).href;
    const label = htmlDecode(stripTags(match[2])).replace(/\s+/g, " ").trim();
    const title = movie.title || htmlDecode(matchFirst(html, /<title[^>]*>Subtitles for\s+([\s\S]*?)<\/title>/i)).trim();
    results.push({
      source: "avsubtitles",
      sourceLabel: "AVSubtitles",
      title,
      fileName: sanitizeFileName(`${title}.${languageCode}.srt`),
      ext: "srt",
      language: languageCode,
      score: "",
      downloads: "",
      size: "",
      duration: "",
      catalogCode: movie.catalogCode || "",
      extra: [label, "#" + detailUrl.split("/").pop()].filter(Boolean).join(" · "),
      downloadUrl: "",
      detailUrl,
    });
  }

  logger.info(`解析 AVSubtitles 详情页完成: ${results.length} 条`);
  return dedupeSearchResults(results);
}

async function searchAiyi(query, language, limit) {
  /*
   * ================================================================================
   * 步骤19：查询爱译网字幕源
   * ================================================================================
   * 目标：
   * 1) 按编号搜索中文简体字幕
   * 2) 解析文章中的直链字幕文件
   */
  logger.info("开始查询爱译网字幕源...");

  // 19.1 爱译网当前主要提供中文简体字幕
  if (language !== "zh-CN" && language !== "zh-TW") {
    logger.info("查询爱译网字幕源完成: 语言不支持");
    return [];
  }

  // 19.2 搜索并严格过滤标准番号。
  const catalogIdentity = extractAvIdentity(query);
  if (!catalogIdentity) {
    logger.info("查询爱译网字幕源完成: 缺少编号");
    return [];
  }
  const searchTerms = buildAvSearchTerms(catalogIdentity);
  let searchUrl = `${AIYI_BASE_URL}/?s=${encodeURIComponent(catalogIdentity.canonicalCode)}`;
  let posts = [];
  for (const searchTerm of searchTerms) {
    const apiUrl = new URL("/wp-json/wp/v2/search", AIYI_BASE_URL);
    apiUrl.searchParams.set("search", searchTerm);
    apiUrl.searchParams.set("per_page", String(clamp(limit, 1, 10)));
    apiUrl.searchParams.set("type", "post");
    apiUrl.searchParams.set("subtype", "post");
    try {
      const response = await fetchWithTimeout(apiUrl.href, {
        headers: { ...browserHeaders, accept: "application/json,text/plain,*/*", referer: AIYI_BASE_URL },
      });
      const payload = await response.json();
      posts = parseAiyiSearchApiResults(payload, catalogIdentity, limit);
      searchUrl = apiUrl.href;
      if (posts.length) break;
    } catch (error) {
      logger.warn("爱译网 API 搜索失败", error?.message || error);
    }
  }

  // 19.3 接口没有命中时回退 HTML 搜索页
  if (!posts.length) {
    for (const searchTerm of searchTerms) {
      searchUrl = `${AIYI_BASE_URL}/?s=${encodeURIComponent(searchTerm)}`;
      const response = await fetchWithTimeout(searchUrl, {
        headers: { ...browserHeaders, referer: AIYI_BASE_URL },
      });
      const html = await response.text();
      posts = parseAiyiSearchResults(html, catalogIdentity, limit);
      if (posts.length) break;
    }
  }

  // 19.4 解析文章详情
  const results = [];
  for (const post of posts.slice(0, 8)) {
    const detailResponse = await fetchWithTimeout(post.detailUrl, {
      headers: { ...browserHeaders, referer: searchUrl },
    });
    const detailHtml = await detailResponse.text();
    const parsed = parseAiyiDetail(detailHtml, post, catalogIdentity);
    if (parsed) results.push(parsed);
    if (results.length >= limit) break;
  }

  logger.info(`查询爱译网字幕源完成: ${results.length} 条`);
  return results;
}

export function parseAiyiSearchApiResults(items, catalogIdentity, limit) {
  /*
   * ================================================================================
   * 步骤20：解析爱译网接口搜索结果
   * ================================================================================
   * 目标：
   * 1) 读取 WordPress 搜索接口中的文章链接
   * 2) 只保留编号严格匹配的结果
   */
  logger.info("开始解析爱译网接口搜索结果...");

  // 20.1 转成统一文章结构并做编号过滤
  const unique = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const title = htmlDecode(String(item?.title || "")).replace(/\s+/g, " ").trim();
    const detailUrl = String(item?.url || "").trim();
    if (!detailUrl || !sameAvIdentity(extractAvIdentity(`${title} ${detailUrl}`, { allowLooseCode: true }), catalogIdentity)) continue;
    if (!unique.has(detailUrl)) unique.set(detailUrl, { title, detailUrl, catalogCode: catalogIdentity.canonicalCode });
    if (unique.size >= limit) break;
  }

  logger.info(`解析爱译网接口搜索结果完成: ${unique.size} 条`);
  return [...unique.values()];
}

export function parseAiyiSearchResults(html, catalogIdentity, limit) {
  /*
   * ================================================================================
   * 步骤20：解析爱译网搜索结果
   * ================================================================================
   * 目标：
   * 1) 提取文章链接
   * 2) 只保留标题或链接包含目标编号的结果
   */
  logger.info("开始解析爱译网搜索结果...");

  // 20.1 提取并过滤文章链接
  const unique = new Map();
  for (const match of String(html || "").matchAll(/<a\b[^>]*href=["']([^"']*\/\d+\.html)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const detailUrl = new URL(htmlDecode(match[1]), AIYI_BASE_URL).href;
    const title = htmlDecode(stripTags(match[2])).replace(/\s+/g, " ").trim();
    if (!sameAvIdentity(extractAvIdentity(`${title} ${detailUrl}`, { allowLooseCode: true }), catalogIdentity)) continue;
    if (!unique.has(detailUrl)) unique.set(detailUrl, { title, detailUrl, catalogCode: catalogIdentity.canonicalCode });
    if (unique.size >= limit) break;
  }

  logger.info(`解析爱译网搜索结果完成: ${unique.size} 条`);
  return [...unique.values()];
}

function parseAiyiDetail(html, post, catalogIdentity) {
  /*
   * ================================================================================
   * 步骤21：解析爱译网文章详情
   * ================================================================================
   * 目标：
   * 1) 从正文找到字幕文件直链
   * 2) 读取格式、语种、匹配视频和文件名
   */
  logger.info("开始解析爱译网文章详情...");

  // 21.1 查找直链字幕文件
  const downloadHref = matchFirst(String(html || ""), /href=["']([^"']+\.(?:srt|ass|ssa|vtt|sub|smi|sami|ttml|dfxp|zip)(?:\?[^"']*)?)["'][^>]*>\s*(?:下载字幕|Download|[^<]*)/i);
  if (!downloadHref) {
    logger.info("解析爱译网文章详情完成: 未找到直链");
    return null;
  }

  // 21.2 提取展示字段
  const title =
    htmlDecode(stripTags(matchFirst(html, /<h1\b[^>]*class=["'][^"']*post-title[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i))).trim() ||
    post.title ||
    catalogIdentity.canonicalCode;
  const format = htmlDecode(matchFirst(html, /字幕格式[:：]\s*([^<]+)/i)).trim();
  const subtitleLanguage = htmlDecode(matchFirst(html, /字幕语种[:：]\s*([^<]+)/i)).trim() || "中文简体";
  const matchedVideo = htmlDecode(matchFirst(html, /匹配视频[:：]\s*([^<]+)/i)).trim();
  const fileName = htmlDecode(matchFirst(html, /文件名[:：]\s*([^<]+)/i)).trim() || path.basename(new URL(downloadHref, post.detailUrl).pathname);

  logger.info("解析爱译网文章详情完成", title);
  return {
    source: "aiyi",
    sourceLabel: "爱译网",
    title,
    fileName: sanitizeFileName(fileName || `${catalogIdentity.canonicalCode}.srt`),
    ext: path.extname(fileName || downloadHref).replace(".", "") || "srt",
    language: subtitleLanguage,
    score: "",
    downloads: "",
    size: "",
    duration: "",
    catalogCode: catalogIdentity.canonicalCode,
    extra: [format, matchedVideo].filter(Boolean).join(" · "),
    downloadUrl: new URL(htmlDecode(downloadHref), post.detailUrl).href,
    detailUrl: post.detailUrl,
  };
}

export function extractCatalogCode(value) {
  // 21.3 保留旧 API 返回紧凑编号，同时接入恢复文件和特殊系列。
  return extractAvIdentity(value, { allowLooseCode: true })?.compactCode || "";
}

export function buildCatalogCodeSearchTerms(query) {
  /*
   * ================================================================================
   * 步骤21：生成编号检索词
   * ================================================================================
   * 目标：
   * 1) 兼容带横线、空格和纯连写的编号输入
   * 2) 给专项字幕源优先使用更容易命中的写法
   */
  logger.info("开始生成编号检索词...");

  // 21.1 统一由番号身份模块生成标准、空格和紧凑写法。
  const normalized = String(query || "").replace(/\s+/g, " ").trim();
  const identity = extractAvIdentity(normalized, { allowLooseCode: true });
  const terms = buildAvSearchTerms(identity);
  if (!terms.length && normalized) terms.push(normalized);

  logger.info(`生成编号检索词完成: ${terms.join(" | ")}`);
  return terms;
}

function formatCatalogCode(code, separator = "-") {
  // 21.2 生成带分隔符的编号文本
  const match = String(code || "").trim().match(/^([A-Za-z]{2,8})(\d{2,6})$/);
  if (!match) return String(code || "").trim();
  return `${match[1].toUpperCase()}${separator}${match[2]}`;
}

function normalizeCatalogCode(value) {
  // 21.4 标准化编号比较文本
  return String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

async function fetchSubtitleBytes(result, language) {
  /*
   * ================================================================================
   * 步骤10：拉取字幕字节
   * ================================================================================
   * 目标：
   * 1) 解析真实下载地址
   * 2) 请求字幕内容并返回 Buffer
   */
  logger.info("开始拉取字幕字节...");

  // 10.1 处理需要会话的特殊源
  if (result.source === "avsubtitles") {
    const payload = await fetchAvSubtitlesPayload(result, language);
    logger.info(`拉取字幕字节完成: ${payload.fileName}`);
    return payload;
  }

  // 10.1.1 SubHD 需要沿用详情页产生的会话 Cookie
  if (result.source === "subhd") {
    const payload = result.resumeSubHd ? await resumeSubHd(result, language) : await fetchSubHdPayload(result, language);
    logger.info(`拉取字幕字节完成: ${payload.fileName}`);
    return payload;
  }

  // 10.2 解析下载地址
  if (result.source === "assrt") {
    const payload = await fetchAssrtPayload(result, language);
    logger.info(`拉取字幕字节完成: ${payload.fileName}`);
    return payload;
  }

  if (result.source === "addic7ed") {
    if (!/^https:\/\/www\.addic7ed\.com\/(?:updated|original)\/\d+\/\d+\/\d+$/i.test(result.downloadUrl)) throw new Error("Addic7ed 下载地址无效");
    if (accounts.addic && !sourceAccess.getStore()) throw new Error("请在客户端预览 Addic7ed");
  }
  if (result.openYify) {
    const file = await readYifyPage(result.detailUrl);
    if (!file.base64 || file.base64.length > 5600000) throw new Error("YIFY 未返回有效压缩包");
    const buffer = Buffer.from(file.base64, "base64");
    if (buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50) throw new Error("YIFY 下载内容不是 ZIP 字幕");
    return extractSubtitlePayload(buffer, "application/zip", "yify.zip", language, {
      query: result.searchQuery, releaseName: result.title, requestedEpisode: result.requestedEpisode,
    });
  }
  const downloadUrl = await resolveDownloadUrl(result, language);
  if (!downloadUrl) {
    throw new SubtitleReadError("没有找到可下载的字幕地址", { stage: "no-link" });
  }

  // 10.3 请求字幕文件
  const response = await fetchWithTimeout(downloadUrl, {
    headers: { ...browserHeaders, referer: result.detailUrl || "https://subtitlecat.com/",
      ...(result.source === "addic7ed" && sourceAccess.getStore() && accounts.addic && { cookie: accounts.addic }) },
    ...(result.source === "addic7ed" && { timeoutMs: ADDIC7ED_TIMEOUT_MS }),
  });
  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  const contentType = response.headers.get("content-type") || "text/plain; charset=utf-8";
  if (result.source === "addic7ed" && /html/i.test(contentType) && !/-->/.test(buffer.toString("utf8"))) {
    const page = buffer.toString("utf8");
    if (/download limit|too many downloads|daily limit/i.test(page)) throw new SubtitleReadError("Addic7ed 下载额度已用完", { stage: "quota" });
    if (/loginform|dologin\.php|log in to download/i.test(page)) {
      if (sourceAccess.getStore() && accounts.addic) accounts.addicExpired = true;
      throw new SubtitleReadError("请在设置中登录 Addic7ed", { stage: "login" });
    }
  }
  const dispositionName = parseContentDispositionFileName(response.headers.get("content-disposition") || "");
  const responsePathName = path.basename(new URL(response.url || downloadUrl).pathname);
  const fileName = sanitizeFileName(dispositionName || result.fileName || responsePathName || "subtitle.srt");

  // 10.4 自动解包 ZIP 字幕
  const extracted = await extractSubtitlePayload(buffer, contentType, fileName, language, {
    query: result.searchQuery,
    releaseName: result.releaseName || result.title,
    requestedEpisode: result.requestedEpisode,
    catalogCode: result.requestedCatalogCode || result.catalogCode,
  });
  if (extracted) {
    logger.info(`拉取字幕字节完成: ${extracted.fileName}`);
    return { ...extracted, httpStatus: response.status, responseType: contentType };
  }

  logger.info(`拉取字幕字节完成: ${buffer.length} bytes`);
  return { buffer, contentType, fileName, httpStatus: response.status };
}

// 只接收原站交给浏览器的这份文件。验证、会话和下载次数均由原站管理。
async function resumeSubHd(result, language) {
  const sid = result.subHdId;
  if (!/^[a-zA-Z0-9_-]+$/.test(sid) || result.detailUrl !== SUBHD_BASE_URL + "/a/" + sid) {
    throw new SubtitleReadError("SubHD 结果已失效，请重新搜索", { stage: "no-link" });
  }
  let page;
  try {
    page = await accounts.readPage(result.detailUrl, "", "", "subhd", remoteReads.getStore());
  } catch (error) {
    throw new SubtitleReadError(error.message || "SubHD 验证未完成", { stage: "verification" });
  }
  if (page?.sid !== sid || typeof page.base64 !== "string" || !page.base64 || page.base64.length > 5600000) {
    throw new SubtitleReadError("SubHD 未返回匹配的字幕", { stage: "verification" });
  }
  const buffer = Buffer.from(page.base64, "base64");
  const fileName = sanitizeFileName(page.fileName || result.fileName);
  const contentType = getSubtitleContentType(fileName);
  return unpackSubHd(result, language, buffer, contentType, fileName);
}

async function fetchSubHdPayload(result, language) {
  /*
   * ================================================================================
   * 步骤10.2：拉取 SubHD 字幕
   * ================================================================================
   * 目标：
   * 1) 首次遇到临时拒绝或网络故障时重建一次完整会话
   * 2) 获取真实文件后继续复用解包与字幕校验
   */
  logger.info("开始拉取 SubHD 字幕...");

  // 10.2.1 用全新 Cookie 会话执行下载，临时失败时只重试一次
  const payload = await runSubHdSessionWithRetry(() => fetchSubHdPayloadOnce(result, language));

  logger.info("拉取 SubHD 字幕完成", payload.fileName);
  return payload;
}

async function fetchSubHdPayloadOnce(result, language) {
  /*
   * ================================================================================
   * 步骤10.3：执行单次 SubHD 下载会话
   * ================================================================================
   * 目标：
   * 1) 在同一会话内访问详情页、准备页和下载接口
   * 2) 每次重试都从空 Cookie 容器开始，避免复用失效令牌
   */
  logger.info("开始执行单次 SubHD 下载会话...");

  // 10.3.1 校验详情地址和字幕 ID
  const detailUrl = new URL(result.detailUrl || "");
  const baseUrl = SUBHD_BASE_URL;
  const subtitleId = String(result.subHdId || detailUrl.pathname.split("/").filter(Boolean).pop() || "").trim();
  if (!subtitleId || detailUrl.origin !== new URL(baseUrl).origin || !/^\/a\/[A-Za-z0-9_-]+$/.test(detailUrl.pathname)) {
    throw new Error("SubHD 结果已失效，请重新搜索");
  }

  // 10.3.2 访问详情页并建立会话
  const cookies = new Map();
  const detailResponse = await fetchWithTimeout(detailUrl.href, {
    headers: { ...browserHeaders, referer: `${baseUrl}/` },
  });
  updateCookieJar(cookies, detailResponse);
  const detailHtml = await detailResponse.text();
  if (!new RegExp(`data-sid=["']${escapeRegExp(subtitleId)}["']|sid=["']${escapeRegExp(subtitleId)}["']`, "i").test(detailHtml)) {
    checkDownloadPage(detailHtml, result.source);
    throw new SubtitleReadError("SubHD 详情页没有可下载字幕", { stage: "no-link" });
  }

  // 10.3.3 请求一次性下载页
  const prepareUrl = new URL("/api/sub/prepare-download", `${baseUrl}/`).href;
  const prepareResponse = await fetchWithTimeout(prepareUrl, {
    method: "POST",
    headers: buildSubHdSessionHeaders(cookies, detailUrl.href, baseUrl),
    body: JSON.stringify({ sid: subtitleId }),
    allowErrorStatus: true,
  });
  updateCookieJar(cookies, prepareResponse);
  const prepared = await prepareResponse.json().catch(() => null);
  if (!prepareResponse.ok && !prepared?.wechatRequired && !/公众号|验证码|人机验证/.test(prepared?.msg || "")) {
    throw new Error(`HTTP ${prepareResponse.status}: SubHD 准备下载`);
  }
  if (prepared?.success !== true || !/^\/down\/[A-Za-z0-9_-]+$/.test(String(prepared?.url || ""))) {
    throw new SubtitleReadError(String(prepared?.msg || "SubHD 未返回下载页面"), {
      stage: prepared?.wechatRequired || /公众号|验证码|人机验证/.test(prepared?.msg || "") ? "verification" : "no-link",
    });
  }

  // 10.3.4 访问下载页并提交最终下载请求
  const downloadPageUrl = new URL(prepared.url, `${baseUrl}/`).href;
  const downloadPageResponse = await fetchWithTimeout(downloadPageUrl, {
    headers: {
      ...browserHeaders,
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      cookie: serializeCookieJar(cookies),
      referer: detailUrl.href,
      "sec-fetch-dest": "document",
      "sec-fetch-mode": "navigate",
      "sec-fetch-site": "same-origin",
      "upgrade-insecure-requests": "1",
    },
  });
  updateCookieJar(cookies, downloadPageResponse);
  await downloadPageResponse.text();
  const finalApiUrl = new URL("/api/sub/down", `${baseUrl}/`).href;
  const finalApiResponse = await fetchWithTimeout(finalApiUrl, {
    method: "POST",
    headers: buildSubHdSessionHeaders(cookies, downloadPageUrl, baseUrl),
    body: JSON.stringify({ sid: subtitleId }),
    allowErrorStatus: true,
  });
  const finalPayload = await finalApiResponse.json().catch(() => null);
  if (finalPayload?.wechatRequired === true || finalPayload?.turnstileRequired === true || /公众号|验证码|人机验证/.test(finalPayload?.msg || "")) {
    throw new SubtitleReadError("SubHD 需要原站验证", { stage: "verification" });
  }
  if (!finalApiResponse.ok) throw new Error(`HTTP ${finalApiResponse.status}: SubHD 下载接口`);
  if (finalPayload?.success !== true || finalPayload?.pass !== true || !finalPayload?.url) {
    throw new SubtitleReadError(String(finalPayload?.msg || "SubHD 未返回下载链接"), {
      stage: finalPayload?.pass === false ? "verification" : "no-link",
    });
  }

  // 10.3.5 下载真实字幕文件并自动解包
  const fileUrl = new URL(String(finalPayload.url), `${baseUrl}/`);
  if (fileUrl.protocol !== "https:" && fileUrl.protocol !== "http:") throw new SubtitleReadError("SubHD 返回了无效下载地址", { stage: "no-link" });
  const fileResponse = await fetchWithTimeout(fileUrl.href, {
    headers: { ...browserHeaders, referer: downloadPageUrl },
  });
  const buffer = Buffer.from(await fileResponse.arrayBuffer());
  const contentType = fileResponse.headers.get("content-type") || "application/octet-stream";
  const dispositionName = parseContentDispositionFileName(fileResponse.headers.get("content-disposition") || "");
  const responseName = decodeUrlFileName(fileResponse.url || fileUrl.href);
  const fileName = sanitizeFileName(dispositionName || responseName || result.fileName || `${subtitleId}.srt`);
  return unpackSubHd(result, language, buffer, contentType, fileName);
}

async function unpackSubHd(result, language, buffer, contentType, fileName) {
  const extracted = await extractSubtitlePayload(buffer, contentType, fileName, language, {
    query: result.searchQuery,
    releaseName: result.releaseName || result.title,
    requestedEpisode: result.requestedEpisode,
    catalogCode: result.requestedCatalogCode || result.catalogCode,
  });
  const payload = extracted || { buffer, contentType, fileName };

  logger.info("执行单次 SubHD 下载会话完成", payload.fileName);
  return payload;
}

export async function runSubHdSessionWithRetry(task, options = {}) {
  /*
   * ================================================================================
   * 步骤10.4：重试 SubHD 临时会话故障
   * ================================================================================
   * 目标：
   * 1) 只重试站点限流、临时拒绝和网络故障
   * 2) 最多执行两次，避免重复请求长期阻塞预览
   */
  logger.info("开始重试 SubHD 临时会话故障...");

  // 10.4.1 规范重试次数和等待时间
  const attempts = clamp(Number(options.attempts || 2), 1, 2);
  const delayMs = clamp(Number(options.delayMs ?? SUBHD_SESSION_RETRY_DELAY_MS), 0, 2000);
  let lastError = null;

  // 10.4.2 每次调用任务时由上层创建全新 Cookie 会话
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const payload = await task();
      logger.info("重试 SubHD 临时会话故障完成", attempt);
      return payload;
    } catch (error) {
      lastError = error;
      const shouldRetry = attempt < attempts && isRetryableSubHdSessionError(error);
      logger.warn("SubHD 下载会话失败", attempt, String(error?.message || error), shouldRetry ? "准备重试" : "停止重试");
      if (!shouldRetry) {
        logger.info("重试 SubHD 临时会话故障完成: 失败");
        throw error;
      }
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  logger.info("重试 SubHD 临时会话故障完成: 失败");
  throw lastError || new Error("SubHD 下载会话失败");
}

export function isRetryableSubHdSessionError(error) {
  // 10.4.3 只识别瞬时 HTTP 状态和网络错误，不重试字幕业务校验错误
  const message = String(error?.message || error || "");
  return /HTTP\s+(?:403|408|429|5\d\d)\b|请求超时|连接超时|连接被重置|请求失败/i.test(message);
}

function buildSubHdSessionHeaders(cookies, referer, origin) {
  // 10.4.4 组装 SubHD JSON 会话请求头
  return {
    ...browserHeaders,
    accept: "application/json,text/plain,*/*",
    "content-type": "application/json; charset=utf-8",
    cookie: serializeCookieJar(cookies),
    origin,
    referer,
  };
}

function updateCookieJar(jar, response) {
  // 10.4.5 合并响应里的 Set-Cookie 首段
  const headers = response?.headers;
  const values = typeof headers?.getSetCookie === "function"
    ? headers.getSetCookie()
    : splitSetCookieHeader(headers?.get?.("set-cookie") || "");
  for (const value of values || []) {
    const pair = String(value || "").split(";", 1)[0];
    const separator = pair.indexOf("=");
    if (separator <= 0) continue;
    jar.set(pair.slice(0, separator).trim(), pair.slice(separator + 1).trim());
  }
}

function splitSetCookieHeader(value) {
  // 10.4.6 兼容不支持 Headers.getSetCookie 的旧 Node
  return String(value || "").split(/,(?=\s*[^;,=\s]+=[^;,]*)/).map((item) => item.trim()).filter(Boolean);
}

function serializeCookieJar(jar) {
  // 10.4.7 生成 Cookie 请求头
  return [...jar.entries()].map(([key, value]) => `${key}=${value}`).join("; ");
}

async function fetchAssrtPayload(result, language) {
  /*
   * ================================================================================
   * 步骤10.5：拉取 ASSRT 字幕
   * ================================================================================
   * 目标：
   * 1) API 结果按字幕 ID 获取临时链接，网页结果使用公开下载地址
   * 2) 下载后继续复用 ZIP、RAR、7z 自动选字幕
   */
  logger.info("开始拉取 ASSRT 字幕...");

  // 10.5.1 按结果通道解析下载地址
  let downloadUrl = result.downloadUrl || "";
  let apiFileName = "";
  if (!downloadUrl) {
    if (!result.assrtToken || !result.assrtId) throw new Error("ASSRT 结果已失效，请重新搜索");
    if (result.assrtToken === accounts.token && accounts.retryAt > Date.now()) {
      throw new SubtitleReadError(accounts.notice, { stage: accounts.retryAt === Infinity ? "login" : "rate-limit" });
    }
    const detailUrl = new URL(`${ASSRT_API_URL}/sub/detail`);
    detailUrl.searchParams.set("token", result.assrtToken);
    detailUrl.searchParams.set("id", String(result.assrtId));
    const detailResponse = await fetchWithTimeout(detailUrl.href, { headers: browserHeaders, allowErrorStatus: true, redirect: "manual" });
    const detail = await detailResponse.json().catch(() => null);
    const issue = assrtIssue(detail, detailResponse.status);
    if (issue) {
      accounts.assrtFailure(result.assrtToken, issue);
      throw new SubtitleReadError(issue, { stage: issue.includes("配额") ? "rate-limit" : issue.includes("Token") ? "login" : "unavailable" });
    }
    const item = Array.isArray(detail?.sub?.subs) ? detail.sub.subs[0] : null;
    if (!item?.url) throw new SubtitleReadError("ASSRT 没有返回可下载链接", { stage: "no-link" });
    downloadUrl = item.url;
    apiFileName = item.filename || "";
  }

  // 10.5.2 请求 API 临时地址或网页公开地址
  const response = await fetchWithTimeout(downloadUrl, {
    headers: { ...browserHeaders, referer: result.detailUrl || ASSRT_BASE_URL },
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  const contentType = response.headers.get("content-type") || "application/octet-stream";
  const dispositionName = parseContentDispositionFileName(response.headers.get("content-disposition") || "");
  const responsePathName = decodeUrlFileName(response.url || downloadUrl);
  const fileName = sanitizeFileName(dispositionName || apiFileName || result.fileName || responsePathName || "subtitle.srt");

  // 10.5.3 自动解包并返回
  const extracted = await extractSubtitlePayload(buffer, contentType, fileName, language, {
    query: result.searchQuery,
    releaseName: result.releaseName || result.title,
    requestedEpisode: result.requestedEpisode,
    catalogCode: result.requestedCatalogCode || result.catalogCode,
  });
  const payload = extracted || { buffer, contentType, fileName };
  logger.info("拉取 ASSRT 字幕完成", payload.fileName);
  return payload;
}

async function fetchAvSubtitlesPayload(result, language) {
  /*
   * ================================================================================
   * 步骤11：拉取 AVSubtitles 字幕
   * ================================================================================
   * 目标：
   * 1) 用同一会话打开详情页、下载页和最终文件
   * 2) 下载 ZIP 后自动挑选字幕文件
   */
  logger.info("开始拉取 AVSubtitles 字幕...");

  // 11.1 建立会话并读取详情页
  const session = accounts.av;
  if (session.expired) throw new SubtitleReadError("登录已过期，请在设置中重新登录或退出账号", { stage: "login" });
  if (result.browserDownload) {
    const { file } = await accounts.openPage(result.detailUrl, undefined, true, "auto", remoteReads.getStore());
    if (session.expired) throw new SubtitleReadError("登录已过期，请重新登录", { stage: "login" });
    if (!file?.base64) {
      if (file?.notice) checkDownloadPage(file.notice, result.source);
      throw new SubtitleReadError(file?.error || "未取得字幕，请在原站核对下载记录", { stage: "restricted", httpStatus: file?.status });
    }
    const buffer = Buffer.from(file.base64, "base64");
    const fileName = sanitizeFileName(parseContentDispositionFileName(file.disposition || "") || result.fileName || "subtitle.zip");
    return unpackAvFile(buffer, file.type, fileName, language, result, 200);
  }
  let cookieJar = session.cookie || session.guestCookie || "";
  const fetchWithSession = async (url, referer, stage, hops = 0) => {
    if (new URL(url).origin !== AV_SUBTITLES_BASE_URL || session !== accounts.av) {
      throw new SubtitleReadError("账号或下载地址已变化，请重新搜索", { stage: "restricted" });
    }
    const response = await fetchWithTimeout(url, {
      redirect: "manual",
      headers: { ...browserHeaders, referer: referer || AV_SUBTITLES_BASE_URL, cookie: cookieJar },
      allowErrorStatus: true,
    }).catch((error) => {
      throw new SubtitleReadError(error.message, { stage });
    });
    if (session !== accounts.av) throw new SubtitleReadError("账号已更换，请重新搜索", { stage: "restricted" });
    if (response.headers.get("cf-mitigated") === "challenge") {
      const error = new SubtitleReadError("需要在原站完成验证", { stage: "verification" });
      // 仅详情页未进入下载流程，可以在用户验证后安全接续。
      error.resumeAv = stage === "detail-page" && hops === 0;
      if (error.resumeAv && sourceAccess.getStore()) session.challengeUrl = url;
      throw error;
    }
    if (session.cookie && (response.status === 401 || /\/login/i.test(response.headers.get("location") || ""))) {
      session.expired = true;
      throw new SubtitleReadError("登录已过期，请重新登录", { stage: "login" });
    }
    const location = response.headers.get("location");
    if (hops < 3 && location && [301, 302, 303, 307, 308].includes(response.status)) {
      cookieJar = mergeCookieJar(cookieJar, response);
      return fetchWithSession(new URL(location, url).href, url, stage, hops + 1);
    }
    if (!response.ok) {
      throw new SubtitleReadError(`AVSubtitles 请求失败: ${response.status}`, {
        stage, httpStatus: response.status, responseType: response.headers.get("content-type"),
      });
    }
    cookieJar = mergeCookieJar(cookieJar, response);
    return response;
  };

  const detailResponse = await fetchWithSession(result.detailUrl, AV_SUBTITLES_BASE_URL, "detail-page");
  const detailHtml = await detailResponse.text();

  if (session.cookie && !loggedIn(detailHtml)) {
    checkDownloadPage(detailHtml, result.source);
    session.expired = true;
    throw new SubtitleReadError("未确认登录，请重新登录或退出账号", { stage: "login" });
  }

  // 11.2 解析下载页参数
  const subId = matchFirst(detailHtml, /name=["']subid["']\s+value=["']([^"']+)["']/i);
  const revId = matchFirst(detailHtml, /name=["']revid["']\s+value=["']([^"']+)["']/i);
  const declaredFileName = htmlDecode(stripTags(matchFirst(detailHtml, /<span\b[^>]*class=["']text-mono["'][^>]*>([\s\S]*?)<\/span>/i))).trim();
  if (!subId || !revId) {
    checkDownloadPage(detailHtml, result.source);
    throw new SubtitleReadError("AVSubtitles 详情页没有找到下载参数", {
      stage: "no-link", httpStatus: detailResponse.status, responseType: detailResponse.headers.get("content-type"),
    });
  }

  // 11.3 打开下载页并解析最终链接
  const downloadPageUrl = `${AV_SUBTITLES_BASE_URL}/download_page.php?subid=${encodeURIComponent(subId)}&revid=${encodeURIComponent(revId)}`;
  const downloadPageResponse = await fetchWithSession(downloadPageUrl, result.detailUrl, "download-page");
  const downloadPageHtml = await downloadPageResponse.text();
  if (session !== accounts.av) throw new SubtitleReadError("账号已更换", { stage: "restricted" });
  const href = matchFirst(downloadPageHtml, /href=["']([^"']*download_sub\.php\?subid=[^"']+)["']/i);
  if (!href) {
    checkDownloadPage(downloadPageHtml, result.source);
    throw new SubtitleReadError("AVSubtitles 下载页没有找到最终下载地址", {
      stage: "no-link", httpStatus: downloadPageResponse.status, responseType: downloadPageResponse.headers.get("content-type"),
    });
  }

  // 11.4 请求最终字幕文件
  const downloadUrl = new URL(htmlDecode(href), downloadPageUrl).href;
  const fileResponse = await fetchWithSession(downloadUrl, downloadPageUrl, "file-download");
  const buffer = Buffer.from(await fileResponse.arrayBuffer());
  const contentType = fileResponse.headers.get("content-type") || "application/octet-stream";
  const dispositionName = parseContentDispositionFileName(fileResponse.headers.get("content-disposition") || "");
  const fileName = sanitizeFileName(dispositionName || declaredFileName || result.fileName || "subtitle.zip");

  return unpackAvFile(buffer, contentType, fileName, language, result, fileResponse.status);
}

async function unpackAvFile(buffer, contentType, fileName, language, result, status) {
  // 11.5 解包并返回字幕
  const extracted = await extractSubtitlePayload(buffer, contentType, fileName, language, {
    query: result.searchQuery,
    releaseName: result.releaseName || result.title,
    requestedEpisode: result.requestedEpisode,
    catalogCode: result.requestedCatalogCode || result.catalogCode,
  });
  logger.info("拉取 AVSubtitles 字幕完成", fileName);
  return { ...(extracted || { buffer, contentType, fileName }), httpStatus: status, responseType: contentType };
}

function mergeCookieJar(cookieJar, response) {
  /*
   * ================================================================================
   * 步骤12：合并响应 Cookie
   * ================================================================================
   * 目标：
   * 1) 保存字幕源下载会话
   * 2) 后续请求复用同一 PHPSESSID
   */
  logger.info("开始合并响应 Cookie...");

  // 12.1 读取 Set-Cookie
  const setCookies = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : splitSetCookieHeader(response.headers.get("set-cookie") || "");
  const pairs = new Map(
    String(cookieJar || "")
      .split(";")
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => [item.split("=")[0], item])
  );

  // 12.2 覆盖同名 Cookie
  for (const item of setCookies) {
    const pair = String(item || "").split(";")[0];
    if (!pair) continue;
    pairs.set(pair.split("=")[0], pair);
  }

  const merged = [...pairs.values()].join("; ");
  logger.info("合并响应 Cookie 完成");
  return merged;
}

function parseContentDispositionFileName(value) {
  // 12.3 解析下载响应文件名
  const encoded = matchFirst(value, /filename\*=UTF-8''([^;]+)/i);
  if (encoded) return decodeHeaderFileName(encoded);
  return decodeHeaderFileName(htmlDecode(matchFirst(value, /filename=["']?([^"';]+)["']?/i)));
}

function decodeHeaderFileName(value) {
  // 12.3.1 解码响应头文件名，并修复旧站点错误编码的文字
  try {
    return repairMojibakeText(decodeURIComponent(String(value || "").trim()));
  } catch {
    return repairMojibakeText(String(value || "").trim());
  }
}

async function resolveDownloadUrl(result, language) {
  /*
   * ================================================================================
   * 步骤11：解析真实下载地址
   * ================================================================================
   * 目标：
   * 1) 迅雷结果直接使用返回地址
   * 2) 网页源需要进入详情页寻找真实下载链接
   */
  logger.info("开始解析真实下载地址...");

  // 11.1 直接使用已有下载地址
  if (result.downloadUrl) {
    logger.info("解析真实下载地址完成: direct");
    return result.downloadUrl;
  }

  // 11.2 解析 SubtitleCat 详情页
  if (result.source === "subtitlecat" && result.detailUrl) {
    const response = await fetchWithTimeout(result.detailUrl, { headers: browserHeaders });
    const html = await response.text();
    const resolved = parseSubtitleCatDirectDownloadUrl(html, result.detailUrl, language);
    if (resolved) {
      result.downloadUrl = resolved;
      const resolvedFileName = path.basename(new URL(resolved).pathname);
      if (resolvedFileName) {
        result.fileName = sanitizeFileName(resolvedFileName);
      }
      logger.info("解析真实下载地址完成: subtitlecat");
      return resolved;
    }
    if (hasSubtitleCatTranslationButton(html, language)) {
      throw new SubtitleReadError("SubtitleCat 该语言只有站内翻译按钮，没有可直接下载的字幕", { stage: "no-link" });
    }
    checkDownloadPage(html, result.source);
  }

  // 11.3 解析 YIFY 详情页
  if (result.source === "yify" && result.detailUrl) {
    const response = await fetchWithTimeout(result.detailUrl, {
      headers: { ...browserHeaders, referer: YIFY_BASE_URL },
    });
    const html = await response.text();
    const href = matchFirst(html, /<a\s+[^>]*class=["'][^"']*download-subtitle[^"']*["'][^>]*href=["']([^"']+)["']/i);
    if (href) {
      const resolved = new URL(htmlDecode(href), result.detailUrl).href;
      result.downloadUrl = resolved;
      logger.info("解析真实下载地址完成: yify");
      return resolved;
    }
    checkDownloadPage(html, result.source);
  }

  // 11.4 解析 Subf2m 详情页
  if (result.source === "subf2m" && result.detailUrl) {
    const response = await fetchWithTimeout(result.detailUrl, {
      headers: { ...browserHeaders, referer: SUBF2M_BASE_URL },
    });
    const html = await response.text();
    const href =
      matchFirst(html, /id=["']downloadButton["'][^>]*href=["']([^"']+)["']/i) ||
      matchFirst(html, /href=["']([^"']+)["'][^>]*id=["']downloadButton["']/i);
    if (href) {
      const resolved = new URL(htmlDecode(href), result.detailUrl).href;
      result.downloadUrl = resolved;
      logger.info("解析真实下载地址完成: subf2m");
      return resolved;
    }
    checkDownloadPage(html, result.source);
  }

  // 11.5 解析 MovieSubtitles 详情页
  if (result.source === "moviesubtitles" && result.detailUrl) {
    const response = await fetchWithTimeout(result.detailUrl, {
      headers: { ...browserHeaders, referer: MOVIE_SUBTITLES_BASE_URL },
    });
    const html = await response.text();
    const href = matchFirst(html, /href=["']([^"']*download-\d+\.html)["']/i);
    if (href) {
      const resolved = new URL(htmlDecode(href), result.detailUrl).href;
      result.downloadUrl = resolved;
      logger.info("解析真实下载地址完成: moviesubtitles");
      return resolved;
    }
    checkDownloadPage(html, result.source);
  }

  // 11.6 解析 TVSubtitles 详情页和等待页
  if (result.source === "tvsubtitles" && result.detailUrl) {
    const detailResponse = await fetchWithTimeout(result.detailUrl, {
      headers: { ...browserHeaders, referer: TV_SUBTITLES_BASE_URL },
    });
    const detailHtml = await detailResponse.text();
    const href = matchFirst(detailHtml, /href=["']([^"']*download-\d+\.html)["']/i);
    if (href) {
      const downloadPageUrl = new URL(htmlDecode(href), result.detailUrl).href;
      const downloadResponse = await fetchWithTimeout(downloadPageUrl, {
        headers: { ...browserHeaders, referer: result.detailUrl },
      });
      const downloadHtml = await downloadResponse.text();
      const zipPath = parseJavaScriptLocation(downloadHtml);
      const resolved = zipPath ? new URL(zipPath, downloadPageUrl).href : downloadPageUrl;
      result.downloadUrl = resolved;
      logger.info("解析真实下载地址完成: tvsubtitles");
      return resolved;
    }
    checkDownloadPage(detailHtml, result.source);
  }

  logger.info("解析真实下载地址完成: empty");
  return "";
}

function parseSubtitleCatDirectDownloadUrl(html, detailUrl, language) {
  // 11.2.1 解析 SubtitleCat 已存在的目标语言下载链接
  const lang = escapeRegExp(language || "zh-CN");
  const href =
    matchFirst(html, new RegExp(`id=["']download_${lang}["'][^>]*href=["']([^"']+)["']`, "i")) ||
    matchFirst(html, new RegExp(`href=["']([^"']+)["'][^>]*id=["']download_${lang}["']`, "i"));
  return href ? new URL(htmlDecode(href), detailUrl).href : "";
}

function hasSubtitleCatTranslationButton(html, language) {
  // 11.2.2 判断 SubtitleCat 是否只有站内翻译按钮
  const lang = String(language || "zh-CN").trim();
  return Boolean(String(html || "").match(
    new RegExp(
      `translate_from_server_folder\\(\\s*['"]${escapeRegExp(lang)}['"]\\s*,\\s*['"]([^'"]+)['"]\\s*,\\s*['"]([^'"]+)['"]\\s*\\)`,
      "i"
    )
  ));
}

function parseJavaScriptLocation(html) {
  // 11.7 解析旧站下载页的 document.location 拼接表达式
  const variables = {};
  for (const match of html.matchAll(/var\s+([a-zA-Z_$][\w$]*)\s*=\s*(['"])(.*?)\2\s*;/g)) {
    variables[match[1]] = match[3];
  }

  const expression = matchFirst(html, /document\.location\s*=\s*([^;]+);/i);
  if (!expression) return "";

  return expression
    .split("+")
    .map((part) => {
      const key = part.trim();
      const quoted = key.match(/^(['"])(.*?)\1$/);
      if (quoted) return quoted[2];
      return Object.prototype.hasOwnProperty.call(variables, key) ? variables[key] : "";
    })
    .join("");
}

export async function extractSubtitlePayload(buffer, contentType, fileName, language, context = {}) {
  /*
   * ================================================================================
   * 步骤12：解包压缩字幕
   * ================================================================================
   * 目标：
   * 1) 识别 ZIP 和 RAR 压缩包
   * 2) 按语言、季集号和发布版本挑选正确字幕
   */
  logger.info("开始解包压缩字幕...");

  // 12.1 判断压缩包格式
  const isZip =
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    (contentType.includes("zip") || fileName.toLowerCase().endsWith(".zip") || buffer[2] === 0x03);
  const isRar =
    buffer.length >= 7 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x61 &&
    buffer[2] === 0x72 &&
    buffer[3] === 0x21 &&
    buffer[4] === 0x1a &&
    buffer[5] === 0x07;
  const isSevenZip =
    buffer.length >= 6 &&
    buffer[0] === 0x37 &&
    buffer[1] === 0x7a &&
    buffer[2] === 0xbc &&
    buffer[3] === 0xaf &&
    buffer[4] === 0x27 &&
    buffer[5] === 0x1c;
  if (!isZip && !isRar && !isSevenZip) {
    logger.info("解包压缩字幕完成: 非压缩包");
    return null;
  }

  // 12.2 解析并选择字幕文件
  const archiveContext = { ...context, language };
  const archiveEntries = isZip
    ? readZipEntries(buffer, archiveContext)
    : isRar
      ? await readRarEntries(buffer, archiveContext)
      : await readSevenZipEntries(buffer, archiveContext);
  const entries = rankArchiveSubtitleEntries(
    archiveEntries.filter((entry) => SUBTITLE_EXTENSIONS.includes(path.extname(entry.fileName).toLowerCase())),
    archiveContext
  );
  if (!entries.length) {
    logger.info("解包压缩字幕完成: 未找到字幕");
    return null;
  }

  // 12.3 返回解包后的字幕字节
  const selected = entries[0];
  logger.info(`解包压缩字幕完成: ${selected.fileName}`);
  return {
    buffer: selected.buffer,
    contentType: getSubtitleContentType(selected.fileName),
    fileName: sanitizeFileName(path.basename(selected.fileName)),
  };
}

function readZipEntries(buffer, context = {}) {
  // 12.4 读取 ZIP 中央目录
  const eocdOffset = findZipEndOfCentralDirectory(buffer);
  if (eocdOffset < 0) return [];

  const entryCount = Math.min(buffer.readUInt16LE(eocdOffset + 10), 1000);
  let offset = buffer.readUInt32LE(eocdOffset + 16);
  const candidates = [];

  for (let index = 0; index < entryCount && offset < buffer.length; index += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;

    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const fileNameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);
    const fileName = decodeZipFileName(buffer.subarray(offset + 46, offset + 46 + fileNameLength), flags);
    const extension = path.extname(fileName).toLowerCase();
    const encrypted = Boolean(flags & 0x0001);
    if (
      !encrypted &&
      SUBTITLE_EXTENSIONS.includes(extension) &&
      uncompressedSize <= 20 * 1024 * 1024 &&
      (method === 0 || method === 8)
    ) {
      candidates.push({ fileName, localHeaderOffset, compressedSize, method });
    }
    offset += 46 + fileNameLength + extraLength + commentLength;
  }

  // 12.4.1 只解压评分最高的候选字幕
  const selected = rankArchiveSubtitleEntries(candidates, context)[0];
  if (!selected) return [];
  const content = readZipEntryContent(buffer, selected.localHeaderOffset, selected.compressedSize, selected.method);
  return content ? [{ fileName: selected.fileName, buffer: content }] : [];
}

function findZipEndOfCentralDirectory(buffer) {
  // 12.5 从尾部查找 ZIP 结束目录标记
  if (buffer.length < 22) return -1;
  const minimumOffset = Math.max(0, buffer.length - 65557);
  for (let offset = buffer.length - 22; offset >= minimumOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  return -1;
}

function readZipEntryContent(buffer, localHeaderOffset, compressedSize, method) {
  // 12.6 读取并解压单个文件
  if (localHeaderOffset < 0 || localHeaderOffset + 30 > buffer.length) return null;
  if (buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) return null;

  const fileNameLength = buffer.readUInt16LE(localHeaderOffset + 26);
  const extraLength = buffer.readUInt16LE(localHeaderOffset + 28);
  const dataOffset = localHeaderOffset + 30 + fileNameLength + extraLength;
  const compressed = buffer.subarray(dataOffset, dataOffset + compressedSize);

  if (dataOffset + compressedSize > buffer.length) return null;
  if (method === 0) return Buffer.from(compressed);
  if (method === 8) {
    try {
      return inflateRawSync(compressed, { maxOutputLength: 20 * 1024 * 1024 });
    } catch (error) {
      logger.warn("ZIP 字幕解压失败", error.message);
      return null;
    }
  }
  return null;
}

function decodeZipFileName(buffer, flags = 0) {
  // 12.7 解码 UTF-8 或旧式中文 ZIP 文件名
  const encodings = flags & 0x0800 ? ["utf-8"] : ["utf-8", "gb18030", "big5"];
  let best = { value: buffer.toString("binary"), score: Number.POSITIVE_INFINITY };
  for (const encoding of encodings) {
    try {
      const value = cleanSubtitleText(decodeSubtitleBuffer(buffer, encoding));
      const replacementCount = (value.match(/\uFFFD/g) || []).length;
      const chineseSignal = (value.match(/[\u3400-\u9fff]/g) || []).length;
      const score = replacementCount * 100 - Math.min(chineseSignal, 20);
      if (score < best.score) best = { value, score };
    } catch {
      logger.info("ZIP 文件名编码不支持", encoding);
    }
  }
  return best.value;
}

async function readRarEntries(buffer, context) {
  /*
   * ================================================================================
   * 步骤12.8：读取 RAR 字幕
   * ================================================================================
   * 目标：
   * 1) 先读取文件头并评分
   * 2) 只解压评分最高的字幕，限制内存使用
   */
  logger.info("开始读取 RAR 字幕...");

  // 12.8.1 创建内存解压器并读取全部文件头
  const wasmBinary = await getUnrarWasmBinary();
  const arrayBuffer = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  const extractor = await unrar.createExtractorFromData({ data: arrayBuffer, wasmBinary });
  const headers = rankArchiveSubtitleEntries([...extractor.getFileList().fileHeaders]
    .filter((header) => !header.flags?.directory && !header.flags?.encrypted && Number(header.unpSize || 0) <= 20 * 1024 * 1024)
    .filter((header) => SUBTITLE_EXTENSIONS.includes(path.extname(header.name || "").toLowerCase()))
    .map((header) => ({ ...header, fileName: header.name })), context);
  if (!headers.length) {
    logger.info("读取 RAR 字幕完成: 未找到字幕");
    return [];
  }

  // 12.8.2 只解压最高分文件并遍历迭代器释放资源
  const selectedName = headers[0].fileName;
  const extracted = extractor.extract({ files: [selectedName] });
  const entries = [];
  for (const file of extracted.files) {
    if (file.fileHeader?.name === selectedName && file.extraction) {
      entries.push({ fileName: selectedName, buffer: Buffer.from(file.extraction) });
    }
  }
  logger.info("读取 RAR 字幕完成", selectedName);
  return entries;
}

async function getUnrarWasmBinary() {
  // 12.8.3 缓存随应用打包的 unRAR WASM 运行文件
  if (!unrarWasmBinaryPromise) {
    unrarWasmBinaryPromise = readFile(UNRAR_WASM_PATH).then((buffer) =>
      buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
    );
  }
  return unrarWasmBinaryPromise;
}

async function readSevenZipEntries(buffer, context) {
  /*
   * ================================================================================
   * 步骤12.9：读取 7z 字幕
   * ================================================================================
   * 目标：
   * 1) 在 WASM 内存文件系统中展开 7z
   * 2) 只返回评分最高且体积合规的字幕文件
   */
  logger.info("开始读取 7z 字幕...");

  // 12.9.1 初始化独立 7-Zip 实例并写入压缩包
  const wasmBinary = await getSevenZipWasmBinary();
  const listing = [];
  const sevenZip = await SevenZip({
    wasmBinary,
    print: (value) => listing.push(String(value || "")),
    printErr: (value) => listing.push(String(value || "")),
  });
  const archivePath = "/archive.7z";
  const outputPath = "/out";
  sevenZip.FS.writeFile(archivePath, new Uint8Array(buffer));

  // 12.9.2 先列出目录并选出目标字幕
  try {
    sevenZip.callMain(["l", archivePath, "-slt"]);
  } catch (error) {
    if (!String(error?.message || error).includes("Program terminated with exit(0)")) throw error;
  }
  const selected = rankArchiveSubtitleEntries(parseSevenZipListing(listing.join("\n"))
    .filter((entry) => SUBTITLE_EXTENSIONS.includes(path.extname(entry.fileName).toLowerCase()))
    .filter((entry) => !entry.encrypted && entry.size <= 20 * 1024 * 1024), context)[0];
  if (!selected) {
    logger.info("读取 7z 字幕完成: 未找到字幕");
    return [];
  }

  // 12.9.3 只解压选中的文件
  sevenZip.FS.mkdir(outputPath);
  listing.length = 0;
  try {
    sevenZip.callMain(["x", archivePath, selected.fileName, `-o${outputPath}`, "-y"]);
  } catch (error) {
    if (!String(error?.message || error).includes("Program terminated with exit(0)")) throw error;
  }
  const extractedPath = `${outputPath}/${selected.fileName}`.replace(/\/+/g, "/");
  const content = Buffer.from(sevenZip.FS.readFile(extractedPath));

  logger.info("读取 7z 字幕完成", selected.fileName);
  return [{ fileName: selected.fileName, buffer: content }];
}

function parseSevenZipListing(value) {
  /*
   * ================================================================================
   * 步骤12.9.4：解析 7-Zip 目录
   * ================================================================================
   * 目标：
   * 1) 读取 -slt 输出中的文件名、体积和加密标记
   * 2) 排除目录和不安全路径
   */
  logger.info("开始解析 7-Zip 目录...");

  // 12.9.4.1 按空行拆分属性记录
  const entries = String(value || "")
    .split(/\r?\n\s*\r?\n/)
    .map((block) => Object.fromEntries(
      block.split(/\r?\n/)
        .map((line) => line.match(/^([^=]+?)\s*=\s*(.*)$/))
        .filter(Boolean)
        .map((match) => [match[1].trim(), match[2].trim()])
    ))
    .map((record) => ({
      fileName: normalizeArchiveEntryPath(record.Path),
      size: Number(record.Size || 0),
      encrypted: record.Encrypted === "+",
      directory: /^D/i.test(record.Attributes || ""),
    }))
    .filter((entry) => entry.fileName && !entry.directory)
    .slice(0, 1000);

  logger.info("解析 7-Zip 目录完成", entries.length);
  return entries;
}

function normalizeArchiveEntryPath(value) {
  // 12.9.4.2 拒绝绝对路径和上级目录跳转
  const normalized = String(value || "").replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (!normalized || normalized.startsWith("/") || /^[a-z]:\//i.test(normalized)) return "";
  if (normalized.split("/").some((part) => part === "..")) return "";
  return normalized;
}

async function getSevenZipWasmBinary() {
  // 12.9.5 缓存随应用打包的 7-Zip WASM 运行文件
  if (!sevenZipWasmBinaryPromise) {
    sevenZipWasmBinaryPromise = readFile(SEVEN_ZIP_WASM_PATH).then((buffer) =>
      buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
    );
  }
  return sevenZipWasmBinaryPromise;
}

function getSubtitleContentType(fileName) {
  // 12.10 按字幕扩展名返回下载类型
  const extension = path.extname(fileName || "").toLowerCase();
  if (extension === ".srt") return "application/x-subrip; charset=utf-8";
  if (extension === ".vtt") return "text/vtt; charset=utf-8";
  if (extension === ".ass" || extension === ".ssa") return "text/x-ssa; charset=utf-8";
  return "application/octet-stream";
}

/*
 * ================================================================================
 * 步骤12.10.1：筛选压缩包字幕候选
 * ================================================================================
 * 目标：
 * 1) 先排除编号明确不匹配的字幕文件
 * 2) 再按语言、集数和发布版本选出最高分文件
 * 数据源：ZIP、RAR 和 7z 的已校验字幕文件目录
 * 操作要点：负无穷分表示身份冲突，不能参与后续排序
 */
function rankArchiveSubtitleEntries(entries, context = {}) {
  logger.info("开始筛选压缩包字幕候选...");

  // 12.10.1.1 计算统一分值，并删除明确错误番号。
  const result = (Array.isArray(entries) ? entries : [])
    .map((entry) => ({ entry, score: scoreArchiveSubtitle(entry?.fileName || entry?.name || "", context) }))
    .filter((item) => Number.isFinite(item.score))
    .sort((left, right) => right.score - left.score)
    .map((item) => item.entry);

  logger.info("筛选压缩包字幕候选完成", result.length);
  return result;
}

function getCatalogIdentityRank(result, catalogIdentity) {
  if (!catalogIdentity) return 0;
  if (result.fingerprintMatch) return 3;
  const catalogState = inspectResultCatalogIdentity(result, catalogIdentity);
  if (catalogState.mismatch) return 0;
  return catalogState.match ? 2 : 1;
}

function compareCatalogIdentity(left, right, catalogIdentity) {
  const leftRank = getCatalogIdentityRank(left, catalogIdentity);
  const rightRank = getCatalogIdentityRank(right, catalogIdentity);
  return rightRank - leftRank;
}

function getCatalogDurationDelta(result, catalogIdentity, videoDurationMs) {
  if (!catalogIdentity || !videoDurationMs) return Number.POSITIVE_INFINITY;
  const candidateDurationMs = parseResultDurationMs(result.durationMs || result.duration);
  return candidateDurationMs > 0 ? Math.abs(candidateDurationMs - videoDurationMs) : Number.POSITIVE_INFINITY;
}

function compareCatalogDuration(left, right, catalogIdentity, videoDurationMs) {
  const leftDelta = getCatalogDurationDelta(left, catalogIdentity, videoDurationMs);
  const rightDelta = getCatalogDurationDelta(right, catalogIdentity, videoDurationMs);
  return leftDelta - rightDelta;
}

function parseResultDurationMs(value) {
  if (Number.isFinite(Number(value)) && Number(value) > 0) return Number(value);
  const match = String(value || "").match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  if (!match) return 0;
  return (Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3])) * 1000;
}

/*
 * ================================================================================
 * 步骤7.05：按番号身份过滤结果
 * ================================================================================
 * 目标：
 * 1) 番号模式拒绝能提取出其他标准码的候选
 * 2) 保留指纹命中和没有可提取号码的通用来源结果
 */
function filterResultsByCatalogIdentity(results, catalogIdentity, sourceKey, details = {}) {
  logger.info("开始按番号身份过滤结果...");

  // 7.05.1 非番号搜索不改变来源结果。
  if (!catalogIdentity) {
    logger.info("按番号身份过滤结果完成: 不适用");
    return Array.isArray(results) ? results : [];
  }

  // 7.05.2 记录候选自身番号，任一字段冲突都不能进入语言和来源评分。
  const filtered = [];
  for (const result of Array.isArray(results) ? results : []) {
    const catalogState = inspectResultCatalogIdentity(result, catalogIdentity);
    if (catalogState.mismatch) {
      result.catalogMatch = false;
      result.catalogMismatchReason = `编号不一致: ${catalogState.mismatch.canonicalCode}`;
      details.catalogMismatchCount = Number(details.catalogMismatchCount || 0) + 1;
      continue;
    }
    if (!catalogState.match && STRICT_CATALOG_SOURCE_KEYS.has(sourceKey) && !result.fingerprintMatch) {
      result.catalogMatch = false;
      result.catalogMismatchReason = "未识别候选番号";
      details.catalogUnknownCount = Number(details.catalogUnknownCount || 0) + 1;
      continue;
    }
    result.catalogMatch = Boolean(catalogState.match);
    result.catalogCode = catalogState.match?.canonicalCode || result.catalogCode || "";
    filtered.push(result);
  }

  logger.info("按番号身份过滤结果完成", filtered.length);
  return filtered;
}

function inspectResultCatalogIdentity(result, catalogIdentity) {
  /*
   * ================================================================================
   * 步骤7.05.3：核对候选各字段的番号身份
   * ================================================================================
   * 目标：
   * 1) 同时检查来源元数据、标题、文件名和附加说明
   * 2) 任一字段出现不同番号时，不能被前置元数据掩盖
   * 数据源：统一搜索结果的 catalogCode、title、fileName、extra
   */
  logger.info("开始核对候选各字段的番号身份...");

  // 7.05.3.1 分字段提取，保留标准码去重后的候选集合。
  const identities = [];
  for (const value of [result?.catalogCode, result?.title, result?.fileName, result?.extra]) {
    const identity = extractAvIdentity(value, { allowLooseCode: Boolean(catalogIdentity) });
    if (!identity || identities.some((item) => sameAvIdentity(item, identity))) continue;
    identities.push(identity);
  }

  // 7.05.3.2 精确匹配和冲突同时出现时以冲突为准。
  const match = identities.find((identity) => sameAvIdentity(identity, catalogIdentity)) || null;
  const mismatch = identities.find((identity) => !sameAvIdentity(identity, catalogIdentity)) || null;
  const response = { match, mismatch };

  logger.info("核对候选各字段的番号身份完成", mismatch ? "mismatch" : match ? "match" : "unknown");
  return response;
}

function cacheResult(result, language) {
  // 3.4 缓存结果供预览和下载接口复用
  const key = ["local", "drive115"].includes(result.source) ? result.source + "|" + result.localRevision : `${result.source}|${result.title}|${result.detailUrl}|${result.downloadUrl}|${result.language}|${result.fileName}`;
  const id = createHash("sha1").update(result.assrtToken ? key + "|" + result.assrtToken : key).digest("hex").slice(0, 16);
  const cached = { ...result, id };
  if (RESULT_CACHE.has(id)) RESULT_CACHE.delete(id);
  RESULT_CACHE.set(id, cached);
  while (RESULT_CACHE.size > MAX_RESULT_CACHE_ENTRIES) {
    RESULT_CACHE.delete(RESULT_CACHE.keys().next().value);
  }
  return toPublicResult(cached, language);
}

const publicSites = {
  subtitlecat: "https://subtitlecat.com", yify: YIFY_BASE_URL, subf2m: SUBF2M_BASE_URL,
  moviesubtitles: MOVIE_SUBTITLES_BASE_URL, tvsubtitles: TV_SUBTITLES_BASE_URL,
  addic7ed: ADDIC7ED_BASE_URL, aiyi: AIYI_BASE_URL, assrt: ASSRT_BASE_URL,
};

function publicSitePage(result) {
  const site = publicSites[result.source];
  if (!site || !result.detailUrl) return;
  try {
    const url = new URL(result.detailUrl);
    if (url.origin === site && !url.username && !url.password) return site + url.pathname;
  } catch { return; }
}

function toPublicResult(result, language) {
  // 3.5 只返回前端展示需要的字段
  return {
    id: result.id,
    source: result.source,
    sourceLabel: result.sourceLabel,
    ...(result.manualOnly && { manualOnly: true }),
    sitePage: publicSitePage(result),
    usesToken: result.assrtToken ? true : undefined,
    ...(result.source === "addic7ed" && { deferred: !hasSubtitleRead(result, language) }),
    ...(result.yifyPage && { yifyPage: true, deferred: !hasSubtitleRead(result, language) }),
    subHdId: result.source === "subhd" ? result.subHdId : undefined,
    ...(result.source === "subhd" && hasSubtitleRead(result, language) && { subHdCached: true }),
    ...(result.source === "avsubtitles" && avAvailability(result, language)),
    title: repairMojibakeText(result.title),
    fileName: sanitizeFileName(result.fileName),
    ext: result.ext,
    language: repairMojibakeText(result.language),
    score: result.score,
    qualityScore: result.qualityScore,
    languageProfile: result.languageProfile,
    qualityReasons: result.qualityReasons,
    catalogCode: result.catalogCode,
    requestedCatalogCode: result.requestedCatalogCode,
    catalogMatch: result.catalogMatch,
    durationDeltaMs: result.durationDeltaMs,
    downloads: result.downloads,
    size: result.size,
    duration: result.duration,
    extra: repairMojibakeText(result.extra),
  };
}

async function serveStatic(url, res) {
  /*
   * ================================================================================
   * 步骤10：返回前端静态资源
   * ================================================================================
   * 目标：
   * 1) 将根路径映射到 index.html
   * 2) 阻止目录穿越
   */
  logger.info("开始返回静态资源...");

  // 10.1 计算静态文件路径
  const requestPath = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
  const filePath = path.normalize(path.join(PUBLIC_DIR, requestPath));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendText(res, 403, "Forbidden");
    logger.info("返回静态资源完成: forbidden");
    return;
  }

  // 10.2 流式返回文件
  try {
    const fileStat = await stat(filePath);
    if (!fileStat.isFile()) throw new Error("Not a file");
    res.writeHead(200, withCorsHeaders({
      "content-type": getMimeType(filePath),
      "content-length": fileStat.size,
      "cache-control": "no-cache",
    }));
    createReadStream(filePath).pipe(res);
    logger.info("返回静态资源完成:", path.basename(filePath));
  } catch {
    sendText(res, 404, "Not Found");
    logger.info("返回静态资源完成: not found");
  }
}

async function fetchWithTimeout(url, options = {}) {
  /*
   * ================================================================================
   * 步骤11：请求远程资源
   * ================================================================================
   * 目标：
   * 1) 在现代 Node 和 Android 内置 Node 12 下共用请求入口
   * 2) 用超时控制慢源，避免搜索长期卡住
   */
  logger.info("开始请求远程资源...");

  // 11.1 拆分业务参数和 fetch 参数
  const { allowErrorStatus = false, timeoutMs = REQUEST_TIMEOUT_MS, ...fetchOptions } = options;
  const scope = remoteReads.getStore();
  if (scope?.closed) throw new Error("读取已取消");
  const hasAbortController = typeof AbortController === "function";
  const controller = hasAbortController ? new AbortController() : null;
  if (controller && scope) scope.stops.add(() => controller.abort());
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    // 11.2 执行带超时请求
    if (accounts?.userAgent && new URL(url).origin === AV_SUBTITLES_BASE_URL) {
      fetchOptions.headers = { ...fetchOptions.headers, "user-agent": accounts.userAgent };
    }
    // Electron 的内置 fetch 可能在站点完成 TLS 握手前就触发约 10 秒的连接超时。
    // 这个多页来源与 Android 共用可复用连接的 HTTPS 客户端。
    const request = ((process.versions.electron && new URL(url).origin === TV_SUBTITLES_BASE_URL) ||
      (new URL(url).origin === ADDIC7ED_BASE_URL && (process.versions.electron || runtimeFetch === nodeFetchCompat)))
      ? nodeFetchCompat : runtimeFetch;
    const response = await request(url, {
      ...fetchOptions,
      signal: controller ? controller.signal : fetchOptions.signal,
      timeoutMs,
    });
    if (!response.ok && !allowErrorStatus) {
      if (response.status === 403 && new URL(url).origin === YIFY_BASE_URL) {
        const html = (await response.text().catch(() => "")).slice(0, 32768);
        const challenge = response.headers.get("cf-mitigated") === "challenge" ||
          /_cf_chl_opt|\/cdn-cgi\/challenge-platform\//i.test(html);
        const reason = challenge ? "Cloudflare 验证" :
          /error\s*(?:code)?\s*1020|sorry, you have been blocked/i.test(html) ? "站点拒绝访问" :
          /login required|please (?:sign|log) in/i.test(html) ? "需要登录" : "访问受限";
        logger.info("YIFY 请求被拒绝", new URL(url).pathname.split("/")[1], reason,
          response.headers.get("server") === "cloudflare" ? "Cloudflare" : "其他服务");
        if (challenge && accounts?.yifyBrowser) accounts.yifyChallenge = true;
        throw new SubtitleReadError("YIFY " + reason + "（HTTP 403）",
          { stage: challenge ? "verification" : "access-denied", httpStatus: challenge ? undefined : 403 });
      }
      throw new Error(`HTTP ${response.status}: ${redactSensitiveUrl(url)}`);
    }
    logger.info("请求远程资源完成", response.status, redactSensitiveUrl(url));
    return response;
  } catch (error) {
    // 11.3 标准化请求错误信息
    if (error instanceof SubtitleReadError) throw error;
    const message = normalizeRemoteErrorMessage(error, url, timeoutMs);
    logger.info("请求远程资源完成: 失败", message);
    throw new Error(message);
  } finally {
    // 11.4 清理计时器
    if (timer) clearTimeout(timer);
  }
}

function normalizeRemoteErrorMessage(error, url, timeoutMs) {
  /*
   * ================================================================================
   * 步骤12：标准化远程请求错误
   * ================================================================================
   * 目标：
   * 1) 把 fetch failed 这类模糊报错转成可读信息
   * 2) 给源状态面板返回更具体的失败原因
   */
  logger.info("开始标准化远程请求错误...");

  // 12.1 识别超时、连接失败和其他网络错误
  const target = new URL(url);
  const code = String(error?.cause?.code || error?.code || "").trim();
  const rawMessage = String(error?.cause?.message || error?.message || "").trim();
  let message = rawMessage || `请求失败: ${target.host}`;

  if (error?.name === "AbortError") {
    message = `请求超时(${timeoutMs}ms): ${target.host}`;
  } else if (code === "UND_ERR_CONNECT_TIMEOUT") {
    message = `连接超时: ${target.host}`;
  } else if (code === "ECONNRESET") {
    message = `连接被重置: ${target.host}`;
  } else if (code === "ENOTFOUND") {
    message = `域名解析失败: ${target.host}`;
  } else if (rawMessage === "fetch failed") {
    message = `请求失败: ${target.host}`;
  }

  const safeMessage = redactSensitiveUrl(message);
  logger.info("标准化远程请求错误完成", safeMessage);
  return safeMessage;
}

function redactSensitiveUrl(value) {
  // 远端链接可能含临时签名。日志和错误消息只保留主机、路径，不保留认证和查询串。
  return String(value || "").replace(/https?:\/\/[^\s]+/gi, raw => {
    try {
      const url = new URL(raw);
      return url.origin + url.pathname;
    } catch {
      return "[URL]";
    }
  }).replace(/(?:cookie|authorization)\s*:[^\r\n]*/gi, "[redacted]");

}

// 连续读取剧集、详情、下载页时复用同站连接。
const subtitlePageAgent = new https.Agent({ keepAlive: true, maxFreeSockets: 2 });

async function nodeFetchCompat(url, options = {}) {
  /*
   * ================================================================================
   * 步骤12：兼容 Android 内置 Node 请求
   * ================================================================================
   * 目标：
   * 1) 用 http/https 实现 fetch 子集
   * 2) 支持文本、JSON、二进制、响应头和有限重定向
   */
  logger.info("开始执行 Node 兼容请求...");

  // 12.1 读取请求参数
  const timeoutMs = Number(options.timeoutMs || REQUEST_TIMEOUT_MS);
  const redirects = Number(options.redirects || 0);
  const requestUrl = new URL(url);
  const transport = requestUrl.protocol === "https:" ? https : http;
  const headers = normalizeRequestHeaders(options.headers || {});
  const body = normalizeRequestBody(options.body);
  const scope = remoteReads.getStore();
  const addic = requestUrl.origin === ADDIC7ED_BASE_URL;
  const requestLookup = addic && addicDns?.until > Date.now() ? addicDns.lookup : await buildCompatRequestLookup(requestUrl.hostname);
  if (scope?.closed) throw new Error("读取已取消");
  if (body && !Object.keys(headers).some((key) => key.toLowerCase() === "content-length")) {
    headers["content-length"] = Buffer.byteLength(body);
  }

  // 12.2 发起请求并聚合响应字节
  return new Promise((resolve, reject) => {
    let deadline, connecting = false;
    const cancel = () => req.destroy(new Error("读取已取消"));
    // Node 12 复用 socket 后，旧请求的 close 可能晚于下一次请求。
    // 收完响应就移除计时器和取消回调，不能让它们关闭下一次请求。
    const release = () => {
      clearTimeout(deadline);
      scope?.stops.delete(cancel);
    };
    const req = transport.request(
      requestUrl,
      {
        method: options.method || (body ? "POST" : "GET"),
        headers,
        lookup: requestLookup,
        agent: [ADDIC7ED_BASE_URL, TV_SUBTITLES_BASE_URL, MOVIE_SUBTITLES_BASE_URL].includes(requestUrl.origin) ? subtitlePageAgent : undefined,
      },
      (res) => {
        const chunks = [];
        res.once("error", error => { release(); reject(error); });
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          release();
          const status = Number(res.statusCode || 0);
          const location = res.headers.location;
          if (options.redirect !== "manual" && [301, 302, 303, 307, 308].includes(status) && location && redirects < MAX_FETCH_REDIRECTS) {
            const nextUrl = new URL(location, requestUrl).href;
            if (addic && new URL(nextUrl).origin !== ADDIC7ED_BASE_URL) return reject(new Error("Addic7ed 返回了站外跳转"));
            if (addic && options.showOnly && /^\/show\/\d+$/.test(new URL(nextUrl).pathname)) {
              return resolve(createCompatResponse({ status: 200, url: nextUrl, headers: {}, buffer: Buffer.alloc(0) }));
            }
            logger.info("Node 兼容请求跳转", redactSensitiveUrl(nextUrl));
            resolve(nodeFetchCompat(nextUrl, { ...options, redirects: redirects + 1, method: status === 303 ? "GET" : options.method }));
            return;
          }

          const buffer = Buffer.concat(chunks);
          logger.info("Node 兼容请求完成", status, redactSensitiveUrl(requestUrl.href));
          resolve(createCompatResponse({
            status,
            url: requestUrl.href,
            headers: res.headers,
            buffer,
          }));
        });
      }
    );

    // Android Node 12 没有全局 AbortController，直接关闭仍在读取的请求。
    scope?.stops.add(cancel);
    req.once("close", release);
    // 12.3 处理超时和写入请求体
    if (addic && !options.reconnected && requestLookup === dnsLookup) {
      connecting = true;
      deadline = setTimeout(() => req.destroy(new Error("Addic7ed 建连超时")), 6000);
      req.once("socket", socket => {
        const ready = () => { connecting = false; clearTimeout(deadline); };
        if (!socket.connecting) ready();
        else socket.once("secureConnect", ready);
      });
    }
    if (requestUrl.origin === TV_SUBTITLES_BASE_URL) {
      // socket 的空闲超时不覆盖所有建连阶段。
      deadline = setTimeout(() => req.destroy(new Error("请求超时: TVSubtitles")), timeoutMs);
      req.once("socket", socket => {
        connecting = socket.connecting;
        if (connecting) socket.once("secureConnect", () => { connecting = false; });
      });
    }
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`请求超时: ${redactSensitiveUrl(requestUrl.href)}`));
    });
    req.once("error", error => {
      release();
      // 仅 TLS 建连失败可重连一次。已经发出的请求、站点拒绝和用户取消都不重放。
      if (addic && connecting && !scope?.closed && !options.reconnected &&
          (error.message === "Addic7ed 建连超时" || ["EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH"].includes(error.code))) {
        resolve(resolveAddicDns().then(() => nodeFetchCompat(url, { ...options, reconnected: true })));
        return;
      }
      if (!addic && connecting && !options.reconnected && !scope?.closed &&
          (/请求超时/.test(error.message) || ["ETIMEDOUT", "ECONNRESET"].includes(error.code))) {
        logger.info("TVSubtitles 建连失败，重新连接一次");
        resolve(nodeFetchCompat(url, { ...options, reconnected: true, timeoutMs: 15000 }));
      } else reject(error);
    });
    if (body) req.write(body);
    req.end();
  });
}

// 只在原站 TLS 建连失败时重新解析；保留原主机名、证书检查，不重发已提交的下载。
let addicDns;
async function resolveAddicDns() {
  let answers;
  try {
    if (accounts.resolveAddic) answers = await accounts.resolveAddic();
    else {
      const response = await nodeFetchCompat("https://dns.google/resolve?name=www.addic7ed.com&type=A", { timeoutMs: 6500 });
      answers = (await response.json()).Answer;
    }
  } catch { /* 系统和备用解析均不可用 */ }
  const address = answers?.find(a => a.type === 1 && isPublicIpv4Address(a.data))?.data;
  if (!address) throw new Error("Addic7ed 连接失败，请检查网络和 DNS");
  addicDns = { until: Date.now() + 300000, lookup(_host, options, callback) {
    if (options?.all) callback(null, [{ address, family: 4 }]);
    else callback(null, address, 4);
  }};
}

async function buildCompatRequestLookup(hostName) {
  /*
   * ================================================================================
   * 步骤12.4：生成 Android 兼容域名解析器
   * ================================================================================
   * 目标：
   * 1) ASSRT 文件域名遇到代理 Fake-IP 时改用真实 DNS 地址
   * 2) 其他域名继续使用系统解析，不改变原有网络链路
   */
  logger.info("开始生成 Android 兼容域名解析器...");

  // 12.4.1 非 ASSRT 文件域名保持系统解析
  if (!isAssrtFileHost(hostName)) {
    logger.info("生成 Android 兼容域名解析器完成: system");
    return dnsLookup;
  }

  // 12.4.2 系统已返回公网地址时不改写原网络链路
  const systemAddresses = await lookupSystemHostAddresses(hostName);
  if (systemAddresses.some((item) => isPublicIpv4Address(item.address))) {
    logger.info("生成 Android 兼容域名解析器完成: public system DNS");
    return dnsLookup;
  }

  // 12.4.3 系统只返回 Fake-IP 时预先解析真实地址
  const addresses = await resolveAssrtFileHostAddresses(hostName);
  if (!addresses.length) {
    logger.info("生成 Android 兼容域名解析器完成: fallback");
    return dnsLookup;
  }
  const lookup = (hostname, options, callback) => {
    const wantsAll = Boolean(options && typeof options === "object" && options.all);
    const family = Number(options && typeof options === "object" ? options.family : options) || 0;
    const selected = addresses.filter((item) => !family || item.family === family);
    const values = selected.length ? selected : addresses;
    if (wantsAll) callback(null, values);
    else callback(null, values[0].address, values[0].family);
  };
  logger.info("生成 Android 兼容域名解析器完成: ASSRT direct");
  return lookup;
}

function isAssrtFileHost(hostName) {
  // 12.4.4 只匹配 ASSRT 的文件下载子域名
  return /^file\d*\.assrt\.net$/i.test(String(hostName || ""));
}

function lookupSystemHostAddresses(hostName) {
  // 12.4.5 读取系统 DNS 的全部地址，失败时交给 DoH 尝试
  return new Promise((resolve) => {
    dnsLookup(hostName, { all: true }, (error, addresses) => {
      if (error) {
        logger.info("读取系统 DNS 完成: 失败", error.message);
        resolve([]);
        return;
      }
      logger.info(`读取系统 DNS 完成: ${addresses.length} 条`);
      resolve(addresses);
    });
  });
}

async function resolveAssrtFileHostAddresses(hostName) {
  /*
   * ================================================================================
   * 步骤12.5：解析 ASSRT 文件域名真实地址
   * ================================================================================
   * 目标：
   * 1) 直连可信 DoH 地址，绕开系统 Fake-IP 结果
   * 2) 缓存短时间结果并校验仅接受公网 IPv4
   */
  logger.info("开始解析 ASSRT 文件域名真实地址...");

  // 12.5.1 命中五分钟缓存时直接复用
  const cached = assrtFileDnsCache.get(hostName);
  if (cached && cached.expiresAt > Date.now()) {
    logger.info("解析 ASSRT 文件域名真实地址完成: cache");
    return cached.addresses;
  }

  // 12.5.2 依次查询直连 DoH 服务
  for (const provider of ASSRT_DOH_PROVIDERS) {
    try {
      const answers = await queryDirectDnsOverHttps(provider, hostName);
      const addresses = answers
        .filter((item) => Number(item?.type) === 1 && isPublicIpv4Address(item?.data))
        .map((item) => ({ address: String(item.data), family: 4 }));
      if (!addresses.length) continue;
      assrtFileDnsCache.set(hostName, { addresses, expiresAt: Date.now() + 5 * 60 * 1000 });
      logger.info(`解析 ASSRT 文件域名真实地址完成: ${addresses.length} 条`);
      return addresses;
    } catch (error) {
      logger.warn("ASSRT 真实 DNS 查询失败", provider.serverName, error.message);
    }
  }

  logger.info("解析 ASSRT 文件域名真实地址完成: empty");
  return [];
}

function queryDirectDnsOverHttps(provider, hostName) {
  /*
   * ================================================================================
   * 步骤12.6：直连 DNS-over-HTTPS
   * ================================================================================
   * 目标：
   * 1) 用服务 IP 建立连接，避免 DoH 域名也被 Fake-IP 改写
   * 2) 保留服务域名作为 Host 和 TLS SNI
   */
  logger.info("开始直连 DNS-over-HTTPS...");

  // 12.6.1 构造只读 JSON DNS 查询
  const queryPath = `${provider.path}?name=${encodeURIComponent(hostName)}&type=A`;
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: provider.address,
      servername: provider.serverName,
      path: queryPath,
      method: "GET",
      headers: { host: provider.serverName, accept: "application/dns-json" },
      timeout: 5000,
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      res.on("end", () => {
        try {
          if (Number(res.statusCode || 0) !== 200) throw new Error(`HTTP ${res.statusCode || 0}`);
          const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          logger.info("直连 DNS-over-HTTPS 完成", provider.serverName);
          resolve(Array.isArray(payload?.Answer) ? payload.Answer : []);
        } catch (error) {
          reject(error);
        }
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error("DoH 请求超时")));
    req.on("error", reject);
    req.end();
  });
}

export function isPublicIpv4Address(value) {
  // 12.6.2 排除无效、内网、保留和代理 Fake-IP 地址
  const parts = String(value || "").split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  return true;
}

function createCompatResponse({ status, url, headers, buffer }) {
  /*
   * ================================================================================
   * 步骤13：生成兼容响应对象
   * ================================================================================
   * 目标：
   * 1) 对齐业务中使用的 fetch Response 字段
   * 2) 让搜索、预览、下载都能复用同一返回结构
   */
  logger.info("开始生成兼容响应对象...");

  // 13.1 包装响应头读取方法
  const normalizedHeaders = {};
  for (const [key, value] of Object.entries(headers || {})) {
    normalizedHeaders[key.toLowerCase()] = value;
  }

  // 13.2 返回最小 Response 子集
  const response = {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: {
      get(name) {
        const value = normalizedHeaders[String(name || "").toLowerCase()];
        return Array.isArray(value) ? value.join(", ") : value || null;
      },
      getSetCookie() {
        const value = normalizedHeaders["set-cookie"];
        return Array.isArray(value) ? value : value ? [value] : [];
      },
    },
    async text() {
      return buffer.toString("utf8");
    },
    async json() {
      return JSON.parse(buffer.toString("utf8"));
    },
    async arrayBuffer() {
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    },
  };

  logger.info("生成兼容响应对象完成", status);
  return response;
}

export function decodeSubtitle(buffer, contentType = "", language = "zh-CN") {
  /*
   * ================================================================================
   * 步骤13：解码字幕文本
   * ================================================================================
   * 目标：
   * 1) 识别 BOM、UTF-16 字节特征和服务端声明的编码
   * 2) 用内置编码库稳定解码 GBK、Big5、日文等字幕
   * 3) 修复双重错误解码，并选择目标语言最匹配的文本
   */
  logger.info("开始解码字幕文本...");

  // 13.1 生成编码候选
  const charset = normalizeSubtitleCharset(matchFirst(contentType, /charset=([^;]+)/i));
  const unicodeEncoding = detectSubtitleUnicodeEncoding(buffer);
  const encodings = buildSubtitleEncodingCandidates(charset, language, unicodeEncoding);
  const strictUtf8 = isStrictUtf8Buffer(buffer);

  // 13.2 逐个解码、修复常见乱码并选择最低分结果
  let best = { text: "", encoding: "utf-8", score: Number.POSITIVE_INFINITY };
  for (const encoding of encodings) {
    try {
      const rawText = decodeSubtitleBuffer(buffer, encoding);
      const repairedText = repairMojibakeText(rawText);
      const text = cleanSubtitleText(repairedText);
      let score = scoreDecodedSubtitleText(repairedText, language);
      if (strictUtf8 && !unicodeEncoding && encoding !== "utf-8") score += 220;
      if (repairedText !== rawText) score -= 12;
      if (score < best.score) best = { text, encoding: repairedText === rawText ? encoding : `${encoding}+repair`, score };
    } catch {
      logger.info("字幕编码不支持", encoding);
    }
  }

  logger.info("解码字幕文本完成", best.encoding);
  return { text: best.text, encoding: best.encoding };
}

function buildSubtitleEncodingCandidates(charset, language, unicodeEncoding = "") {
  /*
   * ================================================================================
   * 步骤14：生成字幕编码候选
   * ================================================================================
   * 目标：
   * 1) 优先处理 BOM 或 UTF-16 字节特征
   * 2) 再尊重服务端 charset，并按字幕语言补充候选
   */

  // 14.1 按语言排列候选
  const candidatesByLanguage = {
    "zh-CN": ["utf-8", "gb18030", "big5", "windows-1252", "iso-8859-1"],
    "zh-TW": ["utf-8", "big5", "gb18030", "windows-1252", "iso-8859-1"],
    ja: ["utf-8", "shift_jis", "euc-jp", "windows-1252", "iso-8859-1"],
    en: ["utf-8", "windows-1252", "iso-8859-1", "gb18030"],
  };
  const ordered = (unicodeEncoding ? [unicodeEncoding] : [charset, ...(candidatesByLanguage[language] || candidatesByLanguage["zh-CN"])])
    .filter(Boolean)
    .map((item) => String(item).trim().toLowerCase());

  // 14.2 去重后返回
  const encodings = [...new Set(ordered)];
  return encodings;
}

function normalizeSubtitleCharset(value) {
  // 14.3 统一服务端常见 charset 别名，交给 iconv-lite 识别
  const raw = String(value || "").trim().replace(/^['"]|['"]$/g, "").toLowerCase();
  const key = raw.replace(/[\s_-]+/g, "");
  const aliases = {
    utf8: "utf-8",
    utf16: "utf-16le",
    unicode: "utf-16le",
    unicodefffe: "utf-16be",
    gbk: "gb18030",
    gb2312: "gb18030",
    gb231280: "gb18030",
    cp936: "gb18030",
    ms936: "gb18030",
    cp950: "big5",
    big5hkscs: "big5",
    sjis: "shift_jis",
    shiftjis: "shift_jis",
    eucjp: "euc-jp",
    cp1252: "windows-1252",
    latin1: "windows-1252",
    iso88591: "iso-8859-1",
  };
  return aliases[key] || raw;
}

function detectSubtitleUnicodeEncoding(buffer) {
  // 14.4 从 BOM 和连续 NUL 字节识别 UTF-16，避免 UTF-8 误读
  const value = Buffer.from(buffer || []);
  if (value.length >= 3 && value[0] === 0xef && value[1] === 0xbb && value[2] === 0xbf) return "utf-8";
  if (value.length >= 2 && value[0] === 0xff && value[1] === 0xfe) return "utf-16le";
  if (value.length >= 2 && value[0] === 0xfe && value[1] === 0xff) return "utf-16be";

  const sampleLength = Math.min(value.length - (value.length % 2), 512);
  if (sampleLength < 32) return "";
  let evenNul = 0;
  let oddNul = 0;
  for (let index = 0; index < sampleLength; index += 2) {
    if (value[index] === 0) evenNul += 1;
    if (value[index + 1] === 0) oddNul += 1;
  }
  const pairs = sampleLength / 2;
  if (oddNul >= pairs * 0.35 && oddNul > evenNul * 2) return "utf-16le";
  if (evenNul >= pairs * 0.35 && evenNul > oddNul * 2) return "utf-16be";
  return "";
}

function isStrictUtf8Buffer(buffer) {
  // 14.5 判断原始字节是否已是有效 UTF-8，避免其他编码误判为汉字
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    return true;
  } catch {
    return false;
  }
}

function decodeSubtitleBuffer(buffer, encoding) {
  // 14.6 优先使用纯 JavaScript 编码库，Android Node 运行时也能识别中文旧编码
  if (iconv.encodingExists(encoding)) return iconv.decode(Buffer.from(buffer || []), encoding);
  return new TextDecoder(encoding, { fatal: false }).decode(buffer);
}

function cleanSubtitleText(value) {
  // 14.7 移除 BOM 和 NUL，输出适合预览与 UTF-8 保存的字幕文本
  return String(value || "").replace(/^\uFEFF/, "").replace(/\u0000/g, "");
}

function repairMojibakeText(value) {
  // 14.8 修复 UTF-8 被按 Windows-1252 显示后再次 UTF-8 编码的常见乱码
  let current = String(value || "");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const currentMarkers = countMojibakeMarkers(current);
    if (currentMarkers < 2) break;
    const bytes = iconv.encode(current, "windows-1252");
    if (iconv.decode(bytes, "windows-1252") !== current) break;
    try {
      const repaired = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (countMojibakeMarkers(repaired) >= currentMarkers) break;
      current = repaired;
    } catch {
      break;
    }
  }
  return current;
}

function countMojibakeMarkers(value) {
  // 14.9 统计 UTF-8 误按单字节编码显示时的典型片段
  return (String(value || "").match(/(?:Ã.|Â.|Ð.|Ñ.|[äåæçèé][\u0080-\u00ff\u2013\u2014\u2018\u2019\u201c\u201d\u2020\u2021])/g) || []).length;
}

function scoreDecodedSubtitleText(text, language) {
  /*
   * ================================================================================
   * 步骤15：给解码文本评分
   * ================================================================================
   * 目标：
   * 1) 惩罚替换符、控制字符和典型 mojibake 乱码
   * 2) 奖励目标语言字符，减少中文乱码误判
   */

  // 15.1 统计异常字符
  const value = String(text || "");
  const replacementCount = (value.match(/\uFFFD/g) || []).length;
  const nulCount = (value.match(/\u0000/g) || []).length;
  const controlCount = (value.match(/[\u0001-\u0008\u000B\u000C\u000E-\u001F]/g) || []).length;
  const mojibakeCount = countMojibakeMarkers(value);

  // 15.2 统计目标语言字符
  let languageSignal = 0;
  if (language === "zh-CN" || language === "zh-TW") {
    languageSignal = Math.min(100, (value.match(/[\u3400-\u9fff]/g) || []).length);
  } else if (language === "ja") {
    languageSignal = Math.min(100, (value.match(/[\u3040-\u30ff\u3400-\u9fff]/g) || []).length);
  } else if (language === "en") {
    languageSignal = Math.min(60, (value.match(/[A-Za-z]/g) || []).length / 4);
  }

  const score = replacementCount * 1000 + nulCount * 200 + controlCount * 40 + mojibakeCount * 30 - languageSignal;
  return score;
}

function sendJson(res, statusCode, data) {
  const body = Buffer.from(JSON.stringify(data));
  res.writeHead(statusCode, withCorsHeaders({
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
  }));
  res.end(body);
}

function sendText(res, statusCode, text) {
  const body = Buffer.from(text);
  res.writeHead(statusCode, withCorsHeaders({
    "content-type": "text/plain; charset=utf-8",
    "content-length": body.length,
  }));
  res.end(body);
}

function sendEmpty(res, statusCode) {
  /*
   * ================================================================================
   * 步骤16：返回空响应
   * ================================================================================
   * 目标：
   * 1) 处理 Android WebView 跨源预检
   * 2) 保持 API 返回头一致
   */
  logger.info("开始返回空响应...");

  // 16.1 写入跨源响应头
  res.writeHead(statusCode, withCorsHeaders({
    "content-length": 0,
    "cache-control": "no-store",
  }));
  res.end();

  logger.info("返回空响应完成", statusCode);
}

function withCorsHeaders(headers = {}) {
  /*
   * ================================================================================
   * 步骤17：合并跨源响应头
   * ================================================================================
   * 目标：
   * 1) 允许 Capacitor 本地页面访问本机 HTTP 服务
   * 2) 允许下载接口暴露文件名响应头
   */
  logger.info("开始合并跨源响应头...");

  // 17.1 合并通用 CORS 头
  const merged = {
    ...headers,
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,PUT,OPTIONS",
    "access-control-allow-headers": "content-type,authorization,x-assrt-token,x-source-session",
    "access-control-expose-headers": "content-disposition,content-length,content-type",
  };

  logger.info("合并跨源响应头完成");
  return merged;
}

function normalizeRequestHeaders(headers) {
  /*
   * ================================================================================
   * 步骤18：整理请求头
   * ================================================================================
   * 目标：
   * 1) 支持普通对象、Headers 和数组形式
   * 2) 输出 http/https.request 可接收的对象
   */
  logger.info("开始整理请求头...");

  // 18.1 处理 Headers 实例和数组
  const output = {};
  if (headers && typeof headers.forEach === "function") {
    headers.forEach((value, key) => {
      output[key] = value;
    });
  } else if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      output[key] = value;
    }
  } else {
    Object.assign(output, headers || {});
  }

  logger.info("整理请求头完成");
  return output;
}

function normalizeRequestBody(body) {
  /*
   * ================================================================================
   * 步骤19：整理请求体
   * ================================================================================
   * 目标：
   * 1) 支持字符串、Buffer、URLSearchParams 和 ArrayBuffer
   * 2) 输出可写入 Node 请求的 Buffer 或字符串
   */
  logger.info("开始整理请求体...");

  // 19.1 空请求体直接返回
  if (body === undefined || body === null) {
    logger.info("整理请求体完成: empty");
    return null;
  }

  // 19.2 转换常见请求体类型
  if (Buffer.isBuffer(body) || typeof body === "string") {
    logger.info("整理请求体完成: direct");
    return body;
  }
  if (body instanceof URLSearchParams) {
    logger.info("整理请求体完成: search params");
    return body.toString();
  }
  if (body instanceof ArrayBuffer) {
    logger.info("整理请求体完成: array buffer");
    return Buffer.from(body);
  }

  logger.info("整理请求体完成: string fallback");
  return String(body);
}

function matchFirst(value, pattern) {
  const match = value.match(pattern);
  return match ? match[1] : "";
}

function stripTags(value) {
  return value.replace(/<[^>]*>/g, " ");
}

function htmlDecode(value) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return String(value).replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (_, entity) => {
    const key = entity.toLowerCase();
    if (key[0] === "#") {
      const code = key[1] === "x" ? Number.parseInt(key.slice(2), 16) : Number.parseInt(key.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    }
    return Object.prototype.hasOwnProperty.call(named, key) ? named[key] : _;
  });
}

function sanitizeFileName(value) {
  const safe = repairMojibakeText(value || "subtitle.srt")
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  return safe || "subtitle.srt";
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function formatDuration(milliseconds) {
  if (!milliseconds) return "";
  const totalSeconds = Math.round(milliseconds / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [hours, minutes, seconds]
    .map((item) => String(item).padStart(2, "0"))
    .join(":")
    .replace(/^00:/, "");
}

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return (
    {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".json": "application/json; charset=utf-8",
      ".svg": "image/svg+xml",
      ".ico": "image/x-icon",
    }[ext] || "application/octet-stream"
  );
}

function isMainModule() {
  // 1.5 判断是否由命令行直接启动
  return process.argv[1] ? path.resolve(process.argv[1]) === __filename : false;
}

if (isMainModule()) {
  startServer().catch((error) => {
    logger.error("服务启动失败", error);
    process.exitCode = 1;
  });
}
