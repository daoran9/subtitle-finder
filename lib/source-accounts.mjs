import { randomBytes } from "crypto";
import { driveVault } from "./drive115-vault.mjs";

export const avOrigin = "https://www.avsubtitles.com";
export const loggedIn = html => /href\s*=\s*["'](?:https:\/\/www\.avsubtitles\.com)?\/logout(?:\.php)?(?:[/?#][^"']*)?["']/i.test(html);
export const avLimit = text => /(?:unregistered|registered|anonymous|free|logged.in) users (?:cannot download more than|are limited to) \d+ (?:subtitles|downloads)|(?:daily )?download limit (?:has been reached|exceeded|reached)|(?:reached|exceeded) (?:your |the )?(?:daily )?download limit/i.test(text);

export function assrtIssue(data, http) {
  if (Number(data?.status) === 30900 || http === 429) return "ASSRT 配额已用完，请稍后重试";
  if (Number(data?.status) === 20001 || http === 401) return "ASSRT Token 无效，请在设置中更换";
  if (Number(data?.status) !== 0 || http >= 400) return "ASSRT API 暂不可用";
  return "";
}

export class SourceAccounts {
  constructor(dir, storage, request) {
    this.request = request;
    this.vault = storage && driveVault(dir, storage, "source-accounts.bin");
    this.key = randomBytes(24).toString("hex");
    this.saved = {};
    this.av = { cookie: "", limited: false };
    this.token = "";
    this.notice = "";
    this.retryAt = 0;
  }

  restore() {
    if (this.loaded || !this.vault?.available()) return;
    this.saved = JSON.parse(this.vault.read() || "{}");
    this.addic = this.saved.addic || "";
    this.token = this.saved.token || "";
    this.av = { cookie: this.saved.cookie || "", guestCookie: this.saved.guestCookie || "", limited: false };
    this.loaded = true;
  }

  status() {
    this.restore();
    return { addic: Boolean(this.addic), rememberAddic: !!this.saved.addic, addicExpired: !!this.addicExpired,
      challenge: Boolean(this.av.challengeUrl), verified: Boolean(this.av.verified), guest: Boolean(this.av.guestCookie), rememberAv: Boolean(this.saved.cookie || this.saved.guestCookie), av: Boolean(this.av.cookie), expired: Boolean(this.av.expired), limited: this.av.limited,
      token: Boolean(this.token), remembered: Boolean(this.saved.token), notice: this.notice,
      available: Boolean(this.vault?.available()) };
  }

  assrtFailure(token, issue) {
    if (!token || this.token !== token) return;
    this.notice = issue;
    if (issue.includes("配额")) this.retryAt = Date.now() + 60000;
    if (issue.includes("Token")) this.retryAt = Infinity;
  }

  store(field, value) {
    this.restore();
    const saved = { ...this.saved, [field]: value || undefined };
    if (field === "cookie") delete saved.guestCookie;
    if (value || this.saved[field] || (field === "cookie" && this.saved.guestCookie)) {
      if (!this.vault?.available()) throw new Error("安全存储不可用，请取消记住后重试");
      this.vault.write(saved.cookie || saved.guestCookie || saved.token || saved.addic ? JSON.stringify(saved) : "");
    }
    this.saved = saved;
  }

  // 登录窗口只把本次站点会话交给本机服务。前端只得到一次性编号。
  offer(id, cookie, verifiedInWebView = false) {
    const pending = { id, cookie, verifiedInWebView, until: Date.now() + 60000 };
    this.pending = pending;
    setTimeout(() => { if (this.pending === pending) this.pending = null; }, 60000).unref();
  }

  async openPage(url, rememberGuest = Boolean(this.saved.guestCookie), download = false, mode = "auto", scope) {
    const session = this.av;
    const previous = this.pageQueue;
    let release;
    this.pageQueue = new Promise(resolve => { release = resolve; });
    try {
      await previous;
      if (scope?.closed || this.av !== session) throw new Error("原站任务已取消");
      return await this.readSite(url, rememberGuest, download, mode, scope);
    } finally { release(); }
  }

  async readSite(url, rememberGuest, download, mode, scope) {
    const session = this.av;
    const page = await this.readPage(url, session.cookie || session.guestCookie || "", download ? (session.cookie ? "signed" : "guest") : "", mode, scope);
    if (page.challenge && this.av === session) {
      session.challengeUrl = url;
      throw Object.assign(new Error("需要在原站完成验证"), { stage: "verification" });
    }
    if (session !== this.av) throw new Error("账号已更换，请重试");
    if (session.cookie) {
      if (!page.signed && !page.guest) throw new Error("原站暂时无法确认登录");
      session.verified = Boolean(page.signed);
      session.expired = !session.verified;
      if (page.signed && page.cookie && session.cookie !== page.cookie) {
        if (this.saved.cookie) this.store("cookie", page.cookie);
        session.cookie = page.cookie;
      }
    } else if (page.guest && !page.signed) {
      if (rememberGuest || this.saved.guestCookie) this.store("guestCookie", rememberGuest ? page.cookie : "");
      session.guestCookie = page.cookie || "";
    } else {
      throw new Error("请在登录入口确认账号");
    }
    if (session.challengeUrl === url) delete session.challengeUrl;
    return page;
  }

  async change({ action, id, token, remember }) {
    this.restore();
    if (action === "addicLogin" || action === "addicLogout") {
      let cookie = "";
      if (action === "addicLogin") {
        if (!this.readPage) throw new Error("请使用客户端登录 Addic7ed");
        const result = await this.readPage("https://www.addic7ed.com/login.php", "", false, "addicLogin");
        if (!result.signed || !result.cookie || /[\r\n]/.test(result.cookie)) throw new Error("Addic7ed 未登录");
        cookie = result.cookie;
      }
      this.store("addic", remember ? cookie : "");
      this.addic = cookie;
      this.addicExpired = false;
      return this.status();
    }
    if (action === "verify") {
      const session = this.av;
      if (this.readPage) {
        const target = session.challengeUrl || avOrigin + (session.cookie ? "/profile/" : "/");
        await this.openPage(target, remember, false, "verify");
        if (session.verified && typeof remember === "boolean" && remember !== Boolean(this.saved.cookie)) {
          this.store("cookie", remember ? session.cookie : "");
        }
        return this.status();
      }
      if (!session.cookie) throw new Error("请先登录");
      const response = await this.request(avOrigin + "/profile/", {
        redirect: "manual", headers: { cookie: session.cookie }, allowErrorStatus: true });
      if (response.status === 403) throw new Error("原站要求验证，请在原站查看");
      if (!response.ok && response.status !== 401 && !/\/login/.test(response.headers.get("location") || "")) {
        throw new Error("暂时无法核对登录");
      }
      session.verified = response.ok && loggedIn(await response.text());
      session.expired = !session.verified;
    } else if (action === "login") {
      const pending = this.pending;
      this.pending = null;
      if (!pending?.cookie || pending.id !== id || pending.until < Date.now()) throw new Error("登录窗口已过期，请重新登录");
      const old = this.av;
      if (!pending.verifiedInWebView) {
        const response = await this.request(avOrigin + "/profile/", {
          redirect: "manual", headers: { cookie: pending.cookie }, allowErrorStatus: true });
        if (!response.ok || !loggedIn(await response.text())) throw new Error("未确认登录，请先在原站完成登录");
      }
      if (this.av !== old) throw new Error("账号已更换");
      this.store("cookie", remember ? pending.cookie : "");
      this.av = { cookie: pending.cookie, limited: false, verified: true };
    } else if (action === "logout") {
      this.pending = null;
      this.store("cookie", "");
      this.av = { cookie: "", limited: false };
      await this.resetBrowser?.();
    } else if (action === "forget") {
      this.store("token", "");
      this.token = this.notice = "";
      this.retryAt = 0;
    } else if (action === "check") {
      const old = this.token;
      const value = String(token || old).trim();
      if (!/^[!-~]{1,256}$/.test(value)) throw new Error("请输入有效的 ASSRT Token");
      const url = new URL("https://api.assrt.net/v1/user/quota");
      url.searchParams.set("token", value);
      const response = await this.request(url.href, { redirect: "manual", allowErrorStatus: true });
      const data = await response.json().catch(() => null);
      const issue = assrtIssue(data, response.status);
      if (old !== this.token) throw new Error("配置已更换");
      if (issue) this.assrtFailure(value, issue);
      if (issue || !Number.isFinite(data?.user?.quota)) throw new Error(issue || "未获取到 ASSRT 配额");
      this.store("token", remember ? value : "");
      this.token = value;
      this.retryAt = 0;
      this.notice = "";
      if (data.user.quota === 0) this.assrtFailure(value, "ASSRT 配额已用完，请稍后重试");
      return { ...this.status(), changed: old !== value, quota: data.user.quota };
    } else if (action !== "status") throw new Error("未知账号操作");
    return this.status();
  }
}
