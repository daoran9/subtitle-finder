import { createHash, randomBytes } from "crypto";
import { PendingWrites, unknownWrite } from "./drive115-writes.mjs";
import https from "https";
import { openDriveFile } from "./drive115-read.mjs";
import { SUBTITLE_EXTENSIONS } from "../public/media-library.js";
import { DirectoryReads } from "./drive115-directory.mjs";

export const LOGIN_APPS = [
  ["web", "115生活 · 网页", "A1"], ["ios", "115生活 · 苹果", "D1"], ["115ios", "115 · 苹果", "D3"],
  ["android", "115生活 · 安卓", "F1"], ["115ipad", "115 · iPad", "H3"], ["tv", "115生活 · 安卓电视", "I1"],
  ["apple_tv", "115生活 · Apple TV", "I2"], ["qios", "115管理 · 苹果", "N1"],
  ["os_windows", "115生活 · Windows", "P1"], ["os_linux", "115生活 · Linux", "P3"],
  ["wechatmini", "115生活 · 微信小程序", "R1"], ["alipaymini", "115生活 · 支付宝小程序", "R2"], ["harmony", "115 · 鸿蒙", "S1"],
].map(([id, label, ssoent]) => ({ id, label, ssoent }));
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125.0.0.0 Safari/537.36";
const IPHONE_USER_AGENT = "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1";
const ANDROID_USER_AGENT = "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36";
// 二维码申请时的系统标识会影响手机确认页；凭据换取的原生 UA 单独处理。
const QR_USER_AGENTS = {
  ios: IPHONE_USER_AGENT, "115ios": IPHONE_USER_AGENT, qios: IPHONE_USER_AGENT,
  "115ipad": "Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1",
  android: ANDROID_USER_AGENT, tv: ANDROID_USER_AGENT,
  apple_tv: "Mozilla/5.0 (Apple TV; CPU tvOS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)",
  os_linux: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
  wechatmini: `${IPHONE_USER_AGENT} MicroMessenger/8.0.42 miniProgram`,
  alipaymini: `${IPHONE_USER_AGENT} AlipayClient/10.5.0 AlipayMiniProgram/1.0`,
  harmony: "Mozilla/5.0 (Linux; Android 12; HarmonyOS) AppleWebKit/537.36 (KHTML, like Gecko) HuaweiBrowser/14.0.0.0 Mobile Safari/537.36",
};
const qrHeaders = (app) => ({ "user-agent": QR_USER_AGENTS[app] || USER_AGENT });
const VIDEO_EXT = /\.(mkv|mp4|avi|mov|wmv|m4v|ts|m2ts|webm|flv|iso)$/i;
const PAGE_SIZE = 100;
const SAVE_PAGE_SIZE = 1000;
const SORT_ORDERS = new Map([
  ["name-asc", ["file_name", "1"]], ["name-desc", ["file_name", "0"]],
  ["newest", ["user_ptime", "0", "addedAt"]], ["oldest", ["user_ptime", "1", "addedAt"]],
  ["updated-desc", ["user_utime", "0", "updatedAt"]], ["updated-asc", ["user_utime", "1", "updatedAt"]],
]);
const validId = (value) => /^(0|[1-9]\d*)$/.test(String(value));
const ACCOUNT_URL = "https://my.115.com/?ct=ajax&ac=nav";
const success = (value) => value === true || value === 1 || value === "1";
const idText = (value) => typeof value === "number" && !Number.isSafeInteger(value) ? "" : String(value);

function rejectsPageSize(value) {
  return /(?:limit|page[_ ]?size|每页|分页大小).{0,25}(?:too large|invalid|exceed|maximum|超[出过]|过大|上限|不合法)|(?:invalid|maximum) (?:limit|page[_ ]?size)/i
    .test(String(value?.error || value?.message || value?.msg || ""));
}

class DirectoryListingChanged extends Error {}
class SubtitleFilterUnavailable extends Error {}

// Android 内置 Node 没有 Intl。对字母忽略大小写，并按数字大小排列连续数字。
function compareNames(left, right) {
  const a = left.toLowerCase().split(/(\d+)/);
  const b = right.toLowerCase().split(/(\d+)/);
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const numeric = i % 2 === 1;
    const x = numeric ? a[i].replace(/^0+(?=\d)/, "") : a[i];
    const y = numeric ? b[i].replace(/^0+(?=\d)/, "") : b[i];
    if (numeric && x.length !== y.length) return x.length - y.length;
    if (x !== y) return x < y ? -1 : 1;
  }
  return a.length - b.length;
}

// 独立传输避免通用字幕下载器记录登录 URL，并兼容 Android 内置 Node 12。
// Android 内置 Node 12 默认每页新建连接。目录队列仍负责串行和请求间隔。
const directoryAgent = new https.Agent({ keepAlive: true, maxFreeSockets: 1, timeout: 60000 });

function driveFetch(url, options) {
  return new Promise((resolve, reject) => {
    const headers = { ...options.headers };
    if (options.body) headers["content-length"] = Buffer.byteLength(options.body);
    const agent = options.directoryPage ? directoryAgent : undefined;
    const request = https.request(url, { method: options.method || "GET", headers, agent }, (response) => {
      if (options.range && (response.statusCode !== 206 || response.headers["content-range"] !== options.range)) {
        response.destroy();
        reject(new Error(response.statusCode >= 400 ? "HTTP " + response.statusCode : "range unavailable"));
        return;
      }
      const chunks = [];
      let length = 0;
      response.on("data", (chunk) => {
        length += chunk.length;
        if (length > (options.length || 8 * 1024 * 1024)) request.destroy(new Error("response too large"));
        else chunks.push(chunk);
      });
      // Node 12 在响应体中途断开时可能只发 aborted 和 close。
      response.once("aborted", () => reject(Object.assign(new Error("aborted"), { code: "ECONNRESET" })));
      response.on("error", reject);
      response.on("end", () => {
        clearTimeout(timer);
        const buffer = Buffer.concat(chunks);
        resolve({ ok: response.statusCode >= 200 && response.statusCode < 300, status: response.statusCode,
          headers: { get: (name) => response.headers[name.toLowerCase()] },
          json: async () => JSON.parse(buffer.toString("utf8")), arrayBuffer: async () => buffer });
      });
    });
    const timer = setTimeout(() => request.destroy(new Error("timeout")), 45000);
    const cancel = () => request.destroy(new Error("canceled"));
    options.signal?.addEventListener("abort", cancel, { once: true });
    request.on("close", () => { clearTimeout(timer); options.signal?.removeEventListener("abort", cancel); });
    request.on("error", (error) => { clearTimeout(timer); reject(error); });
    if (options.body) request.write(options.body);
    request.end();
  });
}

export function decodeDriveEntry(row, scan = false) {
  const directory = !row.fid && !row.file_id;
  const rawSize = row.s ?? row.file_size ?? row.size_byte ?? row.fs;
  const entry = {
    id: idText(row.file_id || row.fid || row.cid || row.category_id || ""),
    parentId: idText(directory ? row.pid ?? row.parent_id ?? "" : row.cid ?? row.category_id ?? row.parent_id ?? row.pid ?? ""),
    name: String(row.n || row.file_name || row.category_name || row.fn || ""),
    directory, size: rawSize == null || rawSize === "" ? null : Number(rawSize),
    addedAt: Number(row.tp || row.user_pptime || 0) || 0,
    updatedAt: Number(row.te || row.user_utime || 0) || 0,
    sha1: String(row.sha || row.sha1 || row.file_sha1 || "").toUpperCase(),
  };
  if (!validId(entry.id) || !validId(entry.parentId) || !entry.name) throw new Error("115 文件信息不完整");
  const video = !directory && VIDEO_EXT.test(entry.name);
  const subtitle = !directory && entry.size !== 0 && SUBTITLE_EXTENSIONS.has(entry.name.match(/\.[^.]+$/)?.[0].toLowerCase());
  // 刮削文件只保留分页去重及父目录校验所需的 ID。
  if (scan && !directory && !video && !subtitle) return { id: entry.id, parentId: entry.parentId };
  const durationSeconds = Number(row.play_long);
  const durationMs = video && Number.isFinite(durationSeconds) && durationSeconds > 0 ? Math.round(durationSeconds * 1000) : 0;
  return { ...entry, video, durationMs, subtitle };
}

function pageQuery(parentId, offset, sort, pageSize = PAGE_SIZE) {
  if (!validId(parentId) || !Number.isSafeInteger(offset) || offset < 0) throw new Error("目录参数无效");
  const order = SORT_ORDERS.get(sort);
  if (!order) throw new Error("115 排序方式无效");
  const [o, asc] = order;
  return new URLSearchParams({ cid: parentId, offset: String(offset), limit: String(pageSize), aid: "1", show_dir: "1", o, asc, fc_mix: "0", format: "json" });
}

function readPage(value, offset, search = false, scan = false) {
  const total = Number(value.count);
  const rows = value.data ?? (search && total === 0 ? [] : null);
  const returnedOffset = Number(value.offset ?? (search && total === 0 ? offset : NaN));
  if (!Array.isArray(rows) || !Number.isSafeInteger(total) || total < 0 || returnedOffset !== offset) {
    throw new Error("115 分页信息不完整，请刷新后重试");
  }
  if ((!rows.length && offset < total) || offset + rows.length > total) {
    throw new DirectoryListingChanged("115 计数不一致，请稍后重试");
  }
  return { entries: rows.map(row => decodeDriveEntry(row, scan)), total, offset, nextOffset: offset + rows.length < total ? offset + rows.length : null };
}

function readFolderPath(value, parentId) {
  if (!Array.isArray(value.path)) return null;
  const path = value.path.map((item) => ({ id: idText(item?.cid), name: String(item?.name || "") }));
  if (path[0]?.id !== "0" || path[path.length - 1]?.id !== parentId || path.some((item) => !validId(item.id) || !item.name)) return null;
  return path;
}

export function cloudSubtitleName(videoName, subtitleName, matchVideoName = true, version) {
  const ext = String(subtitleName).match(/\.(srt|ass|ssa|vtt|sub|smi|sami|ttml|dfxp)$/i)?.[0];
  if (!ext || ((videoName || matchVideoName) && !VIDEO_EXT.test(videoName)) || /[\r\n/\\\x00]/.test(videoName) || /[\r\n/\\\x00]/.test(subtitleName)) throw new Error("视频或字幕文件名无效");
  const name = matchVideoName ? videoName.replace(/\.[^.]+$/, "") + ext.toLowerCase() : subtitleName;
  if (!Number.isSafeInteger(version) || version < 2) return name;
  return `${name.slice(0, -ext.length)}.v${version}${name.slice(-ext.length)}`;
}

// 不向页面返回登录凭据。仅在勾选记住时通过安全存储保存。
export class Drive115 {
  constructor(fetcher = driveFetch, vault, directoryOptions) {
    this.vault = vault;
    this.directory = new DirectoryReads(this, directoryOptions);
    this.fetcher = fetcher;
    this.session = null;
    this.pending = null;
    this.writes = new PendingWrites(directoryOptions?.dataDir);
    this.folderWrites = new Map();
  }

  async request(url, options = {}, authenticated = true) {
    const headers = { "user-agent": USER_AGENT, referer: "https://115.com/", ...options.headers };
    const session = authenticated && this.session;
    if (authenticated) {
      if (!session) throw new Error("请先登录 115");
      this.directory.checkCooldown(session);
      headers.cookie = session.cookie;
    }
    try {
      const response = await this.fetcher(url, { ...options, headers, redirect: "error" });
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}`);
        const retry = response.headers?.get("retry-after");
        const delay = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
        if (Number.isFinite(delay) && delay > 0) error.waitMs = delay;
        if ([400, 422].includes(response.status) && options.directoryPage) {
          const body = await response.json().catch(() => null);
          error.limitRejected = rejectsPageSize(body);
        }
        throw error;
      }
      return response;
    } catch (error) {
      // 不将含扫码参数或 OSS 临时凭据的 URL 带到 UI / 日志。
      const failure = new Error(/^HTTP \d+$/.test(error.message) ? `115 请求失败：${error.message}` : "115 请求未完成，请检查网络");
      failure.httpStatus = Number(/^HTTP (\d+)$/.exec(error.message)?.[1]) || undefined;
      failure.network = !failure.httpStatus;
      if (options.directoryPage && failure.network) {
        if (error.message === "timeout" || error.code === "ETIMEDOUT") failure.message = "115 目录读取超时";
        else if (["ECONNRESET", "EPIPE"].includes(error.code)) failure.message = "115 目录连接中断";
        else if (["EAI_AGAIN", "ENOTFOUND"].includes(error.code)) failure.message = "无法解析 115 服务器地址";
      }
      failure.waitMs = error.waitMs;
      failure.limitRejected = error.limitRejected;
      failure.retryablePage = [408, 500, 502, 503, 504].includes(failure.httpStatus) ||
        ["ECONNRESET", "ETIMEDOUT", "EPIPE", "EAI_AGAIN"].includes(error.code) || error.message === "timeout";
      if (options.range && /^HTTP (401|403)$/.test(error.message)) failure.rangeDenied = true;
      if (options.range && (["ECONNRESET", "ETIMEDOUT", "EPIPE"].includes(error.code) || error.message === "timeout")) {
        failure.retryableRange = true;
      }
      this.directory.noteLimit(session, failure);
      throw failure;
    }
  }

  async json(url, options, authenticated = true) {
    const session = authenticated && this.session;
    const response = await this.request(url, options, authenticated);
    let data;
    try { data = await response.json(); } catch { throw new Error("115 返回了无法识别的响应"); }
    if (data.state !== undefined && !success(data.state)) {
      const error = new Error("115 拒绝请求，登录可能已失效或触发限制");
      const code = Number(data.errno ?? data.errNo ?? data.code);
      if (url === ACCOUNT_URL && ![405, 429].includes(code) &&
          /未登录|登录已?失效|请(?:先)?登录/.test(String(data.error || data.message || data.msg || ""))) {
        error.message = "115 登录已失效，请重新登录";
        error.loginExpired = true;
      } else if (session && [405, 429].includes(code)) {
        error.httpStatus = code;
        error.message = `115 请求受限（${code}）`;
        this.directory.noteLimit(session, error);
      } else if (options?.directoryPage) error.limitRejected = rejectsPageSize(data);
      throw error;
    }
    return data;
  }

  status() { return { account: this.session ? { id: this.session.id, name: this.session.name, app: this.session.app } : null, apps: LOGIN_APPS, canRemember: Boolean(this.vault?.available()) }; }
  logout() {
    this.directory.clear();
    this.restoring = null;
    this.remembered = false;
    this.session = null;
    this.pending = null;
    try { this.vault?.write(null); } catch { throw new Error("本机登录清除失败，请重试"); }
  }

  async verifyCookies(cookies, app) {
    if (!["UID", "CID", "SEID"].every((key) => typeof cookies?.[key] === "string" && cookies[key] && !/[;\r\n]/.test(cookies[key]))) throw new Error("115 登录凭据不完整");
    if (cookies.KID && (typeof cookies.KID !== "string" || /[;\r\n]/.test(cookies.KID))) throw new Error("115 登录凭据无效");
    const cookie = ["UID", "CID", "SEID", "KID"].filter((key) => cookies[key]).map((key) => `${key}=${cookies[key]}`).join("; ");
    const id = cookies.UID.split("_")[0];
    if (!validId(id)) throw new Error("115 账号信息无效");
    const selectedApp = LOGIN_APPS.find((item) => item.id === app);
    const ssoent = cookies.UID.split("_")[1];
    if (selectedApp && ssoent !== selectedApp.ssoent) {
      const actualApp = LOGIN_APPS.find((app) => app.ssoent === ssoent);
      throw new Error(`115 返回${actualApp ? `“${actualApp.label}”` : "的登录端无法识别"}，与所选“${selectedApp.label}”不一致，未保存本次登录；请重新扫码`);
    }
    const account = await this.json(ACCOUNT_URL, { headers: { cookie } }, false);
    if (String(account.data?.user_id || account.data?.uid || "") !== id) throw new Error("115 账号核对失败，请重新扫码");
    return { identity: Symbol(), id, name: String(account.data?.user_name || account.data?.uname || `115 · ${id}`), cookie, app: app || LOGIN_APPS.find(item => item.ssoent === ssoent)?.id || "Cookie" };
  }

  installSession(session, remember) {
    if (remember && !this.vault?.available()) throw new Error("设备加密存储不可用，请取消记住登录");
    try { this.vault?.write(remember ? session.cookie : null); }
    catch { throw new Error("保存登录失败，请检查设备安全存储"); }
    this.directory.clear();
    this.remembered = remember;
    this.session = session;
  }

  async loginCookie(input, remember = false, restoring = false) {
    if (typeof input !== "string" || /[\r\n]/.test(input)) throw new Error("Cookie 格式无效");
    const cookies = {};
    for (const part of input.split(";")) {
      const match = part.trim().match(/^(UID|CID|SEID|KID)=([!-~]+)$/);
      if (match) cookies[match[1]] = match[2];
    }
    const token = { restoring };
    this.pending = token;
    try {
      const session = await this.verifyCookies(cookies);
      if (this.pending !== token) throw new Error("登录已取消");
      if (restoring) {
        this.remembered = true;
        this.session = session;
      } else this.installSession(session, remember);
      return this.status();
    } finally { if (this.pending === token) this.pending = null; }
  }

  async restore(signal) {
    if (signal?.aborted) return this.status();
    if (!this.restoring) {
      if (this.session || this.pending || !this.vault) return this.status();
      this.restoring = { promise: this.restoreSaved(), users: 0 };
    }
    const task = this.restoring;
    task.users++;
    const release = () => {
      signal?.removeEventListener("abort", release);
      if (--task.users === 0 && this.restoring === task) {
        this.restoring = null;
        if (signal?.aborted && this.pending?.restoring) this.pending = null;
      }
    };
    signal?.addEventListener("abort", release);
    try { return await task.promise; }
    finally { if (!signal?.aborted) release(); }
  }

  async restoreSaved() {
    try {
      const cookie = this.vault.read();
      if (cookie) await this.loginCookie(cookie, true, true);
      return this.status();
    } catch (error) {
      if (this.session || error.message === "登录已取消") return this.status();
      const expired = error.loginExpired || error.httpStatus === 401 || /账号核对失败|凭据不完整|Cookie 格式无效/.test(error.message);
      const reason = error.httpStatus ? `HTTP ${error.httpStatus}` : error.message.includes("安全存储") ? "设备安全存储未就绪" : "暂时无法核对账号";
      return { ...this.status(), transient: Boolean(!expired && (error.network || error.message.includes("安全存储") ||
        ([408, 500, 502, 503, 504].includes(error.httpStatus) && !error.waitMs))), restoreError: expired ? "登录已失效或账号不符，请重新登录。" :
        `${reason}，已保留登录。请稍后重试。`, canRetry: !expired };
    }
  }

  async begin(app, remember = false) {
    if (!LOGIN_APPS.some((item) => item.id === app)) throw new Error("不支持的 115 登录端");
    const value = await this.json(`https://qrcodeapi.115.com/api/1.0/${app}/1.0/token/`, { headers: qrHeaders(app) }, false);
    const data = value.data;
    if (!data?.uid || !data.time || !data.sign) throw new Error("115 二维码信息不完整");
    this.pending = { app, remember, uid: String(data.uid), time: String(data.time), sign: String(data.sign), id: randomBytes(18).toString("hex"), expires: Date.now() + 5 * 60 * 1000 };
    return { id: this.pending.id };
  }

  token(id) {
    if (!this.pending || this.pending.id !== id || this.pending.expires < Date.now()) throw new Error("二维码已失效，请重新生成");
    return this.pending;
  }

  async qrImage(id) {
    const token = this.token(id);
    const response = await this.request(`https://qrcodeapi.115.com/api/1.0/${token.app}/1.0/qrcode?qrfrom=1&uid=${encodeURIComponent(token.uid)}`, { headers: qrHeaders(token.app) }, false);
    const contentType = response.headers.get("content-type") || "";
    if (!/^image\/(png|jpeg|gif|webp)(;|$)/i.test(contentType)) throw new Error("115 二维码图片无效");
    return { buffer: Buffer.from(await response.arrayBuffer()), contentType };
  }

  async poll(id) {
    const token = this.token(id);
    if (token.finishing) return { status: "scanned" };
    const query = new URLSearchParams({ uid: token.uid, time: token.time, sign: token.sign });
    const response = await this.request(`https://qrcodeapi.115.com/get/status/?${query}`, { headers: qrHeaders(token.app) }, false);
    let value;
    try { value = await response.json(); } catch { throw new Error("115 二维码状态响应无效"); }
    const responseCode = Number(value.code ?? NaN);
    const status = value.data?.status ?? value.status;
    // 115 的长轮询超时会返回 code=0 且缺少状态，同一个二维码仍可继续扫码。
    if (responseCode === 90038 || (responseCode === 0 && status == null)) return { status: "waiting" };
    if (responseCode === 40199002) return { status: "expired" };
    const code = Number(status);
    if (code !== 2) return { status: ({ 0: "waiting", 1: "scanned", 9: "expired", "-1": "expired", "-2": "canceled" })[code] || "expired" };
    token.finishing = true;
    try {
      // 115生活苹果与115管理苹果共用 ios 接口，通过原生客户端标识区分登录端。
      const loginApp = token.app === "qios" ? "ios" : token.app;
      const headers = { "content-type": "application/x-www-form-urlencoded" };
      if (token.app === "ios") headers["user-agent"] = "UPhone/1.0.0";
      if (token.app === "qios") headers["user-agent"] = "OfficePhone/1.0.0";
      const body = new URLSearchParams({ account: token.uid, app: loginApp }).toString();
      const login = await this.json(`https://passportapi.115.com/app/1.0/${loginApp}/1.0/login/qrcode/`, {
        method: "POST", headers, body,
      }, false);
      if (this.pending !== token) throw new Error("登录已取消，请重新扫码");
      const session = await this.verifyCookies(login.data?.cookie, token.app);
      if (this.pending !== token) throw new Error("登录已取消，请重新扫码");
      this.installSession(session, token.remember);
      this.pending = null;
      return { status: "confirmed", account: this.status().account };
    } finally { token.finishing = false; }
  }

  async list(parentId = "0", offset = 0, sort = "name-asc", { pageSize = PAGE_SIZE, suffix = "", signal, scan = false } = {}) {
    const query = pageQuery(parentId, offset, sort, pageSize);
    query.set("custom_order", "1");
    if (scan) query.set("record_open_time", "0");
    if (suffix) {
      query.set("suffix", suffix);
      query.set("show_dir", "0");
      query.set("cur", "1");
      query.set("record_open_time", "0");
    }
    const value = await this.json(`https://webapi.115.com/files?${query}`, { signal, directoryPage: true });
    const path = readFolderPath(value, String(parentId));
    if (scan && value.cid != null && idText(value.cid) !== String(parentId)) {
      throw new Error("115 目录身份发生变化，请重新扫描");
    }
    if (suffix && (String(value.suffix ?? "").replace(/^\./, "").toLowerCase() !== suffix ||
        (idText(value.cid) !== String(parentId) && !path))) throw new SubtitleFilterUnavailable();
    const page = readPage(value, offset, false, scan);
    if (suffix && page.entries.some((entry) => entry.directory || entry.parentId !== String(parentId) ||
        !entry.name.toLowerCase().endsWith(`.${suffix}`))) throw new SubtitleFilterUnavailable();
    if (page.entries.some((item) => item.parentId !== String(parentId))) throw new Error("115 返回了其他目录的文件");
    const hasPriorityEntries = Number(value.sys_count) > 0 || value.data.some((row) => Number(row.is_top) === 1);
    return { ...page, path, hasPriorityEntries };
  }

  async browse(parentId = "0", offset = 0, sort = "name-asc", { signal, fresh } = {}) {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("目录参数无效");
    if (fresh) this.directory.invalidate();
    const load = at => this.directory.page(parentId, at, sort, { signal });
    const first = await load(0);
    if (parentId !== "0" && !first.hasPriorityEntries) return offset ? load(offset) : first;

    // 115 会把置顶项和系统目录提前。将它们和同目录其他条目一起排序，再分页。
    const entries = await this.allEntries(parentId, first, sort, { load });
    const [, asc, timeField] = SORT_ORDERS.get(sort);
    const direction = asc === "1" ? 1 : -1;
    entries.sort((a, b) => {
      if (a.directory !== b.directory) return a.directory ? -1 : 1;
      if (timeField) {
        const left = a[timeField];
        const right = b[timeField];
        if (Boolean(left) !== Boolean(right)) return left ? -1 : 1;
        if (left !== right) return direction * (left - right);
      }
      return direction * compareNames(a.name, b.name);
    });
    return { entries: entries.slice(offset, offset + PAGE_SIZE), total: entries.length, offset,
      nextOffset: offset + PAGE_SIZE < entries.length ? offset + PAGE_SIZE : null, path: first.path };
  }

  async search(parentId, text, offset = 0, sort = "name-asc", signal) {
    const keyword = String(text ?? "").trim();
    if (!keyword || keyword.length > 120) throw new Error("请输入 1 至 120 个字符的 115 搜索词");
    const query = pageQuery(parentId, offset, sort);
    query.set("search_value", keyword);
    // 115 按文件名在指定目录及其子目录搜索，结果保留各自的父目录。
    return this.directory.read("search", offset, PAGE_SIZE, async () =>
      readPage(await this.json(`https://webapi.115.com/files/search?${query}`, { signal }), offset, true), signal);
  }

  async allEntries(parentId, firstPage, sort, options) {
    let page = firstPage || await this.list(parentId, 0, sort, options);
    const entries = [...page.entries];
    const total = page.total;
    while (page.nextOffset !== null) {
      page = options?.load ? await options.load(page.nextOffset) : await this.list(parentId, page.nextOffset, sort, options);
      if (total !== page.total) throw new DirectoryListingChanged("115 返回的分页总数不一致，请稍后重试");
      entries.push(...page.entries);
    }
    if (new Set(entries.map((item) => item.id)).size !== entries.length) throw new DirectoryListingChanged("115 目录分页重复");
    return entries;
  }

  async readFile(fileId, withPickCode = false, signal) {
    if (!validId(fileId) || fileId === "0") throw new Error("115 文件 ID 无效");
    const value = await this.json(`https://webapi.115.com/files/get_info?file_id=${fileId}`, { signal });
    const data = Array.isArray(value.data) && value.data.length === 1 ? value.data[0] : value.data;
    if (!data || Array.isArray(data)) throw new Error("115 文件详情不可用");
    const ancestors = Array.isArray(data.paths) ? data.paths : [];
    const last = ancestors[ancestors.length - 1];
    const scoped = data.parent_id ?? data.category_id ?? data.cid ?? last?.file_id ?? last?.cid;
    const entry = decodeDriveEntry({ ...data, parent_id: scoped });
    if (entry.id !== fileId || entry.directory) throw new Error("115 返回的文件身份不一致");
    if (withPickCode) entry.pickCode = data.pick_code || data.pickcode || data.pc;
    return entry;
  }

  async readSubtitleEntries(parentId, fileName, session, destination) {
    let suffix = fileName.slice(fileName.lastIndexOf(".") + 1).toLowerCase();
    let retried = false;
    let pageSize = this.directory.pageSize === PAGE_SIZE ? PAGE_SIZE : SAVE_PAGE_SIZE;
    while (true) {
      if (this.session !== session) throw new Error("115 登录已变更，请重新选择视频");
      try {
        // 保存必须读取最新列表，但也要与浏览、监测及手动扫描共享请求间隔。
        const load = (offset, options = { pageSize, suffix }) => {
          if (this.session !== session) throw new Error("115 登录已变更");
          return this.directory.read("save", offset, options.pageSize,
            () => this.list(parentId, offset, "name-asc", options));
        };
        const first = await load(0);
        if (destination) {
          // 优先复用字幕列表中的路径，过滤接口未返回路径时再单独核对。
          if (this.session !== session) throw new Error("115 登录已变更");
          const { path } = first.path ? first : await load(0, { pageSize: 1, scan: true });
          if (!path || (parentId !== "0" && (path[path.length - 1].name !== destination.name ||
              path[path.length - 2]?.id !== destination.parentId))) {
            throw new Error("115 输出目录已移动、更名或无法核对，请重新选择");
          }
        }
        const entries = await this.allEntries(parentId, first, "name-asc", { load });
        if (this.session !== session) throw new Error("115 登录已变更，请重新选择视频");
        return entries;
      } catch (error) {
        if (error.limitRejected && pageSize > PAGE_SIZE) {
          pageSize = PAGE_SIZE;
        } else if (error instanceof SubtitleFilterUnavailable && suffix) {
          suffix = "";
          retried = false;
        } else if (error instanceof DirectoryListingChanged) {
          if (retried) throw new Error("暂时无法核对同名字幕，本次未上传，请稍后重试");
          retried = true;
        } else {
          throw error;
        }
      }
    }
  }

  async scanFolder(parentId, folderRules, folderName, options) {
    return this.directory.scan(parentId, folderRules, folderName, options);
  }

  async sameSubtitle(entry, buffer, sha1, session) {
    if (Number.isSafeInteger(entry.size) && entry.size >= 0 && entry.size !== buffer.length) return false;
    if (entry.size === buffer.length && /^[0-9A-F]{40}$/.test(entry.sha1)) return entry.sha1 === sha1;

    // 部分列表不带大小或摘要。不能因为缺字段就把同内容当成新版本。
    const file = await this.readFile(entry.id);
    if (this.session !== session || file.parentId !== entry.parentId || file.name !== entry.name ||
        !Number.isSafeInteger(file.size) || file.size < 0) throw new Error("115 字幕信息已变化，请重新核对");
    if (file.size !== buffer.length) return false;
    if (/^[0-9A-F]{40}$/.test(file.sha1)) return file.sha1 === sha1;
    const source = await openDriveFile(this, { ...file, accountId: session.id }, false);
    return (await source.read(0, source.size)).equals(buffer);
  }

  async verifyWrite(key, accountId) {
    const session = this.session;
    const row = this.writes.rows.find(item => item.key === key && item.accountId === session?.id);
    if (!session || !row || session.id !== accountId) throw new Error("待核对记录或账号已变更，请刷新");
    if (this.writes.active.has(key)) throw new Error("正在上传或核对，请稍后再试");
    row.allowRetry = false;
    this.writes.active.add(key);
    try {
      const { parentId, fileName, video, destination, size, sha1, receiptId } = row;
      if (video) {
        const current = await this.readFile(video.id);
        if (!current.video || current.name !== video.name || current.parentId !== video.parentId ||
            (video.sha1 && current.sha1 !== video.sha1)) throw new Error("原视频已变更，请到 115 手动核对");
      }
      if (session !== this.session) throw new Error("115 登录已变更");
      let receipt;
      if (receiptId) {
        receipt = await this.readFile(receiptId).catch(error => {
          if (error.retryAt || error.httpStatus === 405 || error.httpStatus === 429) throw error;
          return null;
        });
        if (session !== this.session) throw new Error("115 登录已变更");
      }
      const entries = receipt && !destination ? [receipt] : await this.readSubtitleEntries(parentId, fileName, session, destination);
      const matches = entries.filter(entry => entry.name.toLowerCase() === fileName.toLowerCase());
      if (!matches.length && !receiptId) {
        row.allowRetry = true;
        return { missing: true };
      }
      if (receipt && !matches.length) matches.push(receipt);
      if (matches.length !== 1 || matches[0].directory || (receiptId && matches[0].id !== receiptId)) {
        throw new Error("回执或同名文件无法唯一确认，请到 115 核对");
      }
      let file = receipt || matches[0];
      if (!/^[0-9A-F]{40}$/.test(file.sha1) || !Number.isSafeInteger(file.size) || file.size < 0) file = await this.readFile(file.id);
      if (session !== this.session || file.parentId !== parentId || file.name !== fileName ||
          file.sha1 !== sha1 || file.size !== size) throw new Error("同名文件与上传内容不符，请到 115 核对");
      this.writes.replace(key);
      this.directory.invalidate();
      return { saved: true, id: file.id, fileName, parentId, video, accountId, key, context: row.context };
    } finally { this.writes.active.delete(key); }
  }

  async save(video, payload, matchVideoName = true, accountId, destination, localName = "", context = {}, retryKey) {
    if (!this.session) throw new Error("请先登录 115");
    if (accountId && this.session.id !== accountId) throw new Error("115 登录账号已变更，请重新选择文件夹");
    const session = this.session;
    if (destination && (destination.accountId !== session.id || accountId !== session.id || !validId(destination.id))) {
      throw new Error("115 输出目录或账号已变更，请重新选择");
    }
    if ((!video && !destination) || (video && (!validId(video.parentId) || !validId(video.id) || !video.name))) {
      throw new Error("请选择 115 视频");
    }
    const parentId = destination ? destination.id : video.parentId;
    const sourceName = video ? video.name : localName;
    const baseName = cloudSubtitleName(sourceName, payload.fileName, matchVideoName && Boolean(sourceName));
    const folderKey = `${session.id}/${parentId}`;
    const sha1 = createHash("sha1").update(payload.buffer).digest("hex").toUpperCase();
    const contentKey = `${folderKey}/video/${video?.id || baseName}/${sha1}`;
    let nameKey;
    // 同一目录逐个完成检查、上传和读回，避免批量任务互相影响。
    const previous = this.folderWrites.get(folderKey);
    let releaseFolder;
    const completion = new Promise((resolve) => { releaseFolder = resolve; });
    this.folderWrites.set(folderKey, completion);
    let submitted = false;
    let pending;
    try {
      await previous;
      if (this.session !== session) throw new Error("115 登录已变更，请重新选择视频");
      this.writes.check();
      const previousWrite = this.writes.rows.find(row => row.contentKey === contentKey);
      if (previousWrite && (!previousWrite.allowRetry || previousWrite.key !== retryKey || previousWrite.receiptId ||
          previousWrite.video?.parentId !== video?.parentId || previousWrite.video?.name !== video?.name ||
          (previousWrite.video?.sha1 && previousWrite.video.sha1 !== video?.sha1) ||
          previousWrite.destination?.id !== destination?.id || previousWrite.destination?.name !== destination?.name ||
          previousWrite.destination?.parentId !== destination?.parentId ||
          this.writes.active.has(previousWrite.key) || previousWrite.baseName !== baseName)) throw unknownWrite(previousWrite);
      if (video) {
        const current = await this.readFile(video.id);
        if (!current.video || current.name !== video.name || current.parentId !== video.parentId || (video.sha1 && current.sha1 !== video.sha1)) throw new Error("115 视频已移动或更名，请重新选择");
      }
      const entries = await this.readSubtitleEntries(parentId, baseName, session, destination);
      const name = baseName.toLowerCase();
      const ext = name.slice(name.lastIndexOf("."));
      const stem = name.slice(0, -ext.length);
      const occupied = new Set();
      // 先遍历完整系列，再填空位。即使 v2 已删除，也要识别 v3 中的重复字幕。
      for (const entry of entries) {
        const lower = entry.name.toLowerCase();
        if (!lower.startsWith(stem) || !lower.endsWith(ext)) continue;
        const suffix = lower.slice(stem.length, -ext.length);
        if (suffix && !/^\.v[1-9]\d*$/.test(suffix)) continue;
        occupied.add(lower);
        if (!entry.directory && await this.sameSubtitle(entry, payload.buffer, sha1, session)) {
          if (this.session !== session) throw new Error("115 登录已变更");
          if (previousWrite && previousWrite.fileName === entry.name &&
              entries.filter(row => row.name.toLowerCase() === lower).length === 1) {
            this.writes.replace(previousWrite.key);
          }
          return { saved: true, duplicate: true, fileName: entry.name, id: entry.id, parentId: entry.parentId };
        }
      }
      let fileName = baseName;
      for (let version = 2; occupied.has(fileName.toLowerCase()); version++) {
        fileName = cloudSubtitleName(sourceName, payload.fileName, matchVideoName && Boolean(sourceName), version);
      }
      nameKey = `${folderKey}/name/${fileName.toLowerCase()}`;
      const occupiedWrite = this.writes.rows.find(row => row.nameKey === nameKey);
      if (occupiedWrite && occupiedWrite !== previousWrite) throw unknownWrite(occupiedWrite);
      if (previousWrite && (occupiedWrite !== previousWrite || previousWrite.fileName !== fileName)) throw unknownWrite(previousWrite);
      if (this.session !== session) throw new Error("115 登录已变更");
      const init = await this.json("https://uplb.115.com/3.0/sampleinitupload.php", {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ userid: session.id, filename: fileName, filesize: String(payload.buffer.length), target: `U_1_${parentId}` }).toString(),
      });
      const info = init.data || init;
      const host = new URL(info.host);
      if (host.protocol !== "https:" || !/^[a-z0-9.-]+\.aliyuncs\.com$/i.test(host.hostname) || host.username || host.password || host.port) throw new Error("115 上传地址不受支持");
      const fields = { key: info.object, policy: info.policy, OSSAccessKeyId: info.accessid, success_action_status: "200", callback: info.callback, signature: info.signature };
      if (Object.values(fields).some((value) => typeof value !== "string" || !value)) throw new Error("115 上传凭据不完整");
      const boundary = `SubtitleFinder${randomBytes(16).toString("hex")}`;
      const chunks = Object.entries(fields).map(([name, value]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
      chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName.replace(/"/g, "%22")}"\r\nContent-Type: application/octet-stream\r\n\r\n`), payload.buffer, Buffer.from(`\r\n--${boundary}--\r\n`));
      if (this.session !== session) throw new Error("115 登录已变更，请重新选择视频");
      this.directory.invalidate();
      if (previousWrite && (!previousWrite.allowRetry || !this.writes.rows.includes(previousWrite) || this.writes.active.has(previousWrite.key))) {
        throw unknownWrite(previousWrite);
      }
      pending = { key: randomBytes(16).toString("hex"), created: Date.now(), accountId: session.id,
        parentId, fileName, baseName, nameKey, contentKey, sha1, size: payload.buffer.length,
        video: video && { id: video.id, parentId: video.parentId, name: video.name, sha1: video.sha1 },
        destination: destination && { id: destination.id, name: destination.name, parentId: destination.parentId, accountId },
        context };
      this.writes.replace(previousWrite?.key, pending);
      this.writes.active.add(pending.key);
      submitted = true;
      // OSS 仅接收临时上传凭据，不发送 115 Cookie，也不重放写请求。
      const response = await this.request(host.href, { method: "POST", headers: { "content-type": `multipart/form-data; boundary=${boundary}` }, body: Buffer.concat(chunks) }, false);
      const matches = (entry) => entry.parentId === parentId && entry.name === fileName &&
        entry.size === payload.buffer.length && entry.sha1 === sha1;
      const receipt = await response.json().catch(() => null);
      const fileId = idText(success(receipt?.state) ? receipt?.data?.file_id ?? "" : "");
      let saved;
      if (validId(fileId) && fileId !== "0") {
        if (this.session !== session) throw new Error("115 登录已变更");
        pending.receiptId = fileId;
        this.writes.replace(pending.key, pending);
        saved = await this.readFile(fileId).catch(() => null);
        if (saved && !matches(saved)) throw new Error("115 回执文件与上传内容不符");
      }
      if (!saved) {
        const found = (await this.readSubtitleEntries(parentId, fileName, session)).filter(matches);
        if (found.length !== 1 || (pending.receiptId && found[0].id !== pending.receiptId)) throw new Error("上传后未核对到唯一的同内容字幕");
        [saved] = found;
      }
      if (this.session !== session) throw new Error("115 登录已变更");
      this.directory.invalidate();
      this.writes.replace(pending.key);
      return { saved: true, fileName, id: saved.id, parentId };
    } catch (error) {
      if (submitted) {
        this.directory.noteLimit(session, error);
        throw unknownWrite(pending, error);
      }
      throw error;
    } finally {
      if (pending) this.writes.active.delete(pending.key);
      if (this.folderWrites.get(folderKey) === completion) this.folderWrites.delete(folderKey);
      releaseFolder();
    }
  }
}
