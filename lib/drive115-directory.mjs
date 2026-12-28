import { createHash, randomBytes } from "crypto";
import { EventEmitter } from "events";
import { createExistingSubtitleMatcher } from "../public/media-library.js";
import { createScanExclusionMatcher } from "../public/scan-rules.js";

const SCAN_LIMIT = 500;
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const limited = error => [405, 429].includes(error.httpStatus) || (error.httpStatus === 503 && error.waitMs > 0);
const paused = () => new Error("已暂停扫描");
const changed = () => new Error("115 目录在扫描期间发生变化，请重新扫描");

// Android 内置 Node 12 没有 AbortController，沿用传输层的 signal 接口。
export function directoryController() {
  if (typeof AbortController === "function") return new AbortController();
  const events = new EventEmitter();
  const signal = {
    aborted: false,
    addEventListener: (name, fn) => events.once(name, fn),
    removeEventListener: (name, fn) => events.removeListener(name, fn),
  };
  return { signal, abort() { signal.aborted = true; events.emit("abort"); } };
}

export class DirectoryReads {
  constructor(drive, { intervalMs = 300, onRead, checkpoint } = {}) {
    this.drive = drive;
    this.intervalMs = intervalMs;
    this.onRead = onRead;
    this.checkpoint = checkpoint;
    this.queue = [];
    this.nextAt = 0;
    this.revision = 0;
    this.waitUntil = new Map();
    this.pages = new Map();
    this.scans = new Map();
    this.pageSize = SCAN_LIMIT;
  }

  clear() {
    this.active?.controller.abort();
    this.invalidate();
    this.scans.clear();
    this.pageSize = SCAN_LIMIT;
  }

  invalidate() {
    this.pages.clear();
    this.revision++;
  }

  // 记住登录时，先恢复账号的等待时间，避免重启后浏览其他目录提前请求。
  cooldown(id) {
    if (!this.waitUntil.has(id) && this.drive.remembered && this.checkpoint) {
      try {
        const file = this.checkpoint(digest(["cooldown", id]));
        const saved = JSON.parse(file.read());
        if (saved && saved.retryAt <= Date.now()) file.write(null);
        this.waitUntil.set(id, saved);
      } catch { this.waitUntil.set(id, null); }
    }
    return this.waitUntil.get(id);
  }

  checkCooldown(session) {
    const until = this.cooldown(session.id);
    if (until?.retryAt > Date.now()) throw Object.assign(new Error(until.message), until);
  }

  noteLimit(session, error) {
    if (!session || !limited(error) || error.retryAt) return;
    error.retryAt = Date.now() + (error.waitMs ?? 60000);
    const wait = { message: error.message, retryAt: error.retryAt, httpStatus: error.httpStatus, waitMs: error.waitMs };
    this.waitUntil.set(session.id, wait);
    if (this.drive.session === session && this.drive.remembered && this.checkpoint) {
      try { this.checkpoint(digest(["cooldown", session.id])).write(JSON.stringify(wait)); }
      catch { /* 安全存储不可用时仍执行内存中的等待时间。 */ }
    }
  }

  // 浏览与扫描共用一个串行队列。等候间隔结束后再选择任务，让手动翻页优先。
  async drain() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.queue.length) {
        while (this.nextAt > Date.now()) {
          await new Promise(resolve => setTimeout(resolve, this.nextAt - Date.now()));
        }
        const priority = this.queue.findIndex(job => job.stage !== "scan");
        const [job] = this.queue.splice(Math.max(priority, 0), 1);
        const { session, stage, offset, pageSize, signal, progress } = job;
        let status = 200;
        const started = Date.now();
        try {
          if (signal?.aborted || this.drive.session !== session) throw paused();
          this.checkCooldown(session);
          this.nextAt = started + this.intervalMs;
          const result = await job.load();
          if (signal?.aborted || this.drive.session !== session) throw paused();
          job.resolve(result);
        } catch (error) {
          status = error.httpStatus || (signal?.aborted ? "paused" : "error");
          this.noteLimit(session, error);
          job.reject(error);
        } finally {
          this.onRead?.({ stage, offset, pageSize, status, elapsedMs: Date.now() - started,
            directories: progress?.directories, videos: progress?.position });
        }
      }
    } finally { this.busy = false; }
  }

  read(stage, offset, pageSize, load, signal, progress) {
    const session = this.drive.session;
    if (!session) return Promise.reject(new Error("请先登录 115"));
    return new Promise((resolve, reject) => {
      this.queue.push({ session, stage, offset, pageSize, load, signal, progress, resolve, reject });
      void this.drain();
    });
  }

  async page(parentId, offset, sort, { pageSize = 100, signal, progress, fresh = false } = {}) {
    const stage = progress ? "scan" : "browse";
    const key = [this.drive.session?.id, parentId, sort, offset].join("/");
    const cached = this.pages.get(key);
    if (!fresh && cached?.until > Date.now() && (cached.pageSize === pageSize || progress)) return cached.page;
    const revision = this.revision;
    const page = await this.read(stage, offset, pageSize,
      () => this.drive.list(parentId, offset, sort, { pageSize, signal, scan: Boolean(progress) }), signal, progress);
    if (!progress && revision === this.revision) {
      if (this.pages.size >= 64) this.pages.delete(this.pages.keys().next().value);
      this.pages.set(key, { page, pageSize, until: Date.now() + 15000 });
    }
    return page;
  }

  scope(parentId, folderName, folderRules, videoRules) {
    if (!this.drive.session) throw new Error("请先登录 115");
    if (!/^(0|[1-9]\d*)$/.test(parentId)) throw new Error("目录参数无效");
    return digest([3, this.drive.session.id, parentId, folderName, folderRules, videoRules]);
  }

  ranges(key) {
    if (this.scans.has(key)) return this.scans.get(key);
    if (!this.drive.remembered || !this.checkpoint) return [];
    try {
      const ranges = JSON.parse(this.checkpoint(key).read());
      if (!Array.isArray(ranges) || ranges.some(c => c.key !== key)) return [];
      for (const c of ranges) {
        if (c.state === "running") { c.state = "paused"; c.reason = "上次扫描中断"; }
        const id = this.drive.session.id;
        if (c.retryAt > Date.now() && c.retryAt > (this.cooldown(id)?.retryAt || 0)) {
          this.waitUntil.set(id, { message: c.reason, retryAt: c.retryAt, httpStatus: c.httpStatus });
        }
      }
      this.scans.set(key, ranges);
      return ranges;
    } catch { return []; }
  }

  store(c, done = false) {
    const ranges = this.scans.get(c.key);
    if (done) ranges.splice(ranges.indexOf(c), 1);
    if (!ranges.length) this.scans.delete(c.key);
    if (!this.drive.remembered || !this.checkpoint) return;
    try {
      this.checkpoint(c.key).write(ranges.length ? JSON.stringify(ranges) : null);
      for (const range of ranges) range.memoryOnly = false;
    } catch {
      for (const range of ranges) range.memoryOnly = true;
    }
  }

  status(key, selected) {
    const ranges = this.ranges(key);
    const c = ranges.find(range => range.id === selected) || ranges[0];
    if (!c) return null;
    const { id, state, start, end, directories, position, page, reason, httpStatus } = c;
    const wait = this.cooldown(this.drive.session.id);
    return { id, state, start, end, directories, videos: position, page, reason, httpStatus,
      retryAt: Math.max(c.retryAt || 0, wait?.retryAt || 0),
      ranges: ranges.length > 1 ? ranges.map(item => ({ id: item.id, start: item.start, end: item.end })) : undefined,
      memoryOnly: Boolean(c.memoryOnly || !this.drive.remembered || !this.checkpoint) };
  }

  // 监测不读写手动扫描断点；复用限速队列和账号冷却，每轮限制请求量。
  async monitor(root, rules, parentId, signal) {
    const session = this.drive.session;
    if (!session || session.id !== root.accountId) throw new Error("请先登录监测目录所属的 115 账号");
    if (!/^[1-9][0-9]*$/.test(root.id)) throw new Error("请为监测选择 115 子目录");
    const excludeFolder = createScanExclusionMatcher(rules.scanFolderExclusionRules);
    const excludeVideo = createScanExclusionMatcher(rules.scanVideoExclusionRules);
    const pending = [{ id: parentId || root.id, names: [] }];
    const seen = new Set();
    const files = [];
    let pages = 0;
    while (pending.length) {
      const folder = pending.shift();
      const entries = [];
      let offset = 0, total, parentNames;
      do {
        if (this.active || this.drive.session !== session || signal?.aborted) throw new Error("115 正在手动扫描或登录已变更");
        if (++pages > 20) throw new Error("本轮超过 20 页，请改选较小的 115 目录");
        let page;
        try {
          page = await this.page(folder.id, offset, "name-asc", { pageSize: this.pageSize, signal, fresh: true, progress: {} });
        } catch (error) {
          if (!error.limitRejected || this.pageSize !== SCAN_LIMIT) throw error;
          this.pageSize = 100;
          continue;
        }
        const index = page.path?.findIndex(item => item.id === root.id);
        if (!(index > 0) || page.path[index].name !== root.name || page.path[index - 1].id !== root.parentId) {
          throw new Error("115 监测目录已移动、更名或无法核对");
        }
        parentNames = page.path.slice(index).reverse().map(item => item.name);
        if (total !== undefined && page.total !== total) throw changed();
        total = page.total;
        for (const item of page.entries) {
          if (seen.has(item.id)) throw changed();
          seen.add(item.id);
          if (item.directory || item.video || item.subtitle) entries.push(item);
        }
        offset = page.nextOffset;
      } while (offset !== null);
      const subtitles = entries.filter(item => item.subtitle).map(item => item.name);
      const match = subtitles.length ? createExistingSubtitleMatcher(subtitles, { parentNames }) : () => [];
      for (const entry of entries) {
        const names = [...folder.names, entry.name];
        if (entry.directory && !parentId && !excludeFolder(names.join("/"))) pending.push({ id: entry.id, names });
        if (!entry.video || excludeVideo(names.join("/"))) continue;
        files.push({ name: entry.name, parentNames, id: entry.id, key: entry.id, parentId: folder.id,
          path: "115:" + entry.id, remote115: true, accountId: session.id, durationMs: entry.durationMs,
          sha1: entry.sha1, bytes: entry.size || 0, modified: entry.updatedAt, existingSubtitles: match(entry.name) });
      }
    }
    return files;
  }

  async scan(parentId, folderRules, folderName = "", options = {}) {
    const { start = 1, end, videoExclusionRules = folderRules, resume, signal } = options;
    const key = this.scope(parentId, folderName, folderRules, videoExclusionRules);
    if (!Number.isSafeInteger(start) || start < 1 || (end !== undefined && (!Number.isSafeInteger(end) || end < start))) {
      throw new Error("请输入有效的扫描范围，结束位置不得小于起始位置");
    }
    if (this.active) throw new Error("已有 115 目录正在扫描，请先暂停");
    const session = this.drive.session;
    const excludeFolder = createScanExclusionMatcher(folderRules);
    const excludeVideo = createScanExclusionMatcher(videoExclusionRules);
    const ranges = this.ranges(key);
    const previous = ranges.find(item => resume ? item.id === resume : item.start === start && item.end === end);
    const c = resume ? previous : {
      key, id: randomBytes(12).toString("hex"), start, end, folders: [{ id: parentId, names: [] }],
      visited: [], files: [], position: 0, directories: 0, page: 0,
    };
    if (resume && (!c ||
        (c.state === "next" ? start !== c.position + 1 : c.state !== "paused" || start !== c.start || end !== c.end))) {
      throw new Error("扫描断点与账号、目录、规则或范围不符，请重新扫描");
    }
    const wait = this.cooldown(session.id);
    if (wait?.retryAt > Date.now()) throw Object.assign(new Error(wait.message), wait, { progress: this.status(key, resume) });
    if (!resume && previous) this.invalidate();
    if (c.state === "next") {
      c.start = start;
      c.end = end;
      c.files = [];
    }
    const controller = directoryController();
    const cancel = () => controller.abort();
    this.active = { controller, key };
    signal?.addEventListener("abort", cancel);
    const visited = new Set(c.visited);
    let savedAt = Date.now();
    // 接续时复查最近一页。分段交付过视频时同时核对首屏，防止前缀改名导致重复。
    const boundaries = [];
    if (resume && c.current?.last) {
      if (c.current.skip && c.current.last.offset > 0) boundaries.push(c.current.first);
      boundaries.push(c.current.last);
    }
    Object.assign(c, { state: "running", reason: "", retryAt: 0, httpStatus: 0 });
    if (previous) ranges.splice(ranges.indexOf(previous), 1);
    ranges.unshift(c);
    this.scans.set(key, ranges);
    this.store(c);
    try {
      while (c.current || c.folders.length) {
        if (signal?.aborted || controller.signal.aborted) throw paused();
        if (!c.current) {
          const folder = c.folders.pop();
          if (visited.has(folder.id)) throw new Error("115 返回了重复目录，请重新扫描");
          c.current = { folder, entries: [], ids: [], offset: 0, number: 0 };
        }
        const current = c.current;
        const { folder } = current;
        const ids = new Set(current.ids);
        while (boundaries.length || current.offset !== null) {
          if (controller.signal.aborted) throw paused();
          const boundary = boundaries.shift();
          const offset = boundary ? boundary.offset : current.offset;
          c.page = boundary ? boundary.number : current.number + 1;
          const page = await this.scanPage(folder.id, offset, controller.signal, c, Boolean(boundary || current.fresh));
          if (controller.signal.aborted || this.drive.session !== session) throw paused();
          const expectedName = folder.names[folder.names.length - 1] || folderName;
          if (page.path && expectedName && page.path[page.path.length - 1].name !== expectedName) throw changed();
          const relevant = page.entries.filter(entry => entry.directory || entry.video || entry.subtitle);
          const hash = digest([page.total, page.nextOffset, relevant]);
          if (boundary) {
            if (hash === boundary.hash) continue;
            boundaries.length = 0;
            this.invalidate();
            Object.assign(current, { entries: [], ids: [], offset: 0, number: 0, total: undefined,
              first: null, last: null, fresh: true });
            ids.clear();
            if (offset) continue;
          }
          if (current.total !== undefined && current.total !== page.total) throw changed();
          current.total = page.total;
          for (const entry of page.entries) {
            if (ids.has(entry.id)) throw new Error("115 目录分页重复，请重新扫描");
            ids.add(entry.id);
            current.ids.push(entry.id);
          }
          current.entries.push(...relevant);
          current.last = { offset, hash, number: c.page };
          if (offset === 0) current.first = current.last;
          current.offset = page.nextOffset;
          current.number++;
          if (Date.now() - savedAt >= 20000) { this.store(c); savedAt = Date.now(); }
        }

        // 末页也可能有同名字幕。只在目录收齐后判断是否缺字幕、推进视频编号和子目录栈。
        const relative = entry => [...folder.names, entry.name].join("/");
        const videos = current.entries.filter(entry => entry.video && !excludeVideo(relative(entry)));
        const prefix = n => digest(videos.slice(0, n).map(item => [item.id, item.name]));
        const skip = current.skip || 0;
        if (skip && current.prefix !== prefix(skip)) throw changed();
        const subtitles = current.entries.filter(entry => !entry.directory && !entry.video).map(entry => entry.name);
        const parentNames = [folderName, ...folder.names].filter(Boolean);
        let match;
        for (let i = skip; i < videos.length; i++) {
          if (end !== undefined && c.position === end) {
            current.skip = i;
            current.prefix = prefix(i);
            c.state = "next";
            const files = c.files;
            c.files = [];
            this.store(c);
            return { files, truncated: true, accountId: session.id };
          }
          if (++c.position < start) continue;
          match ??= subtitles.length ? createExistingSubtitleMatcher(subtitles, { parentNames: parentNames.slice().reverse() }) : () => [];
          const { id, parentId: parent, name, sha1, durationMs } = videos[i];
          c.files.push({ id, parentId: parent, name, sha1, durationMs, path: `115:${id}`, parentNames, existingSubtitles: match(name) });
        }
        for (const entry of current.entries) {
          if (entry.directory && !excludeFolder(relative(entry))) c.folders.push({ id: entry.id, names: [...folder.names, entry.name] });
        }
        visited.add(folder.id);
        c.visited.push(folder.id);
        c.directories++;
        c.current = null;
      }
      this.store(c, true);
      return { files: c.files, truncated: false, accountId: session.id };
    } catch (error) {
      if (this.drive.session !== session) throw new Error("115 登录已变更，请重新选择文件夹");
      if (limited(error) || error.retryablePage || error.network || controller.signal.aborted) {
        c.state = "paused";
        c.reason = controller.signal.aborted ? "已暂停扫描" : error.message;
        c.httpStatus = error.httpStatus;
        c.retryAt = error.retryAt;
        this.store(c);
        error.progress = this.status(key);
      } else {
        this.invalidate();
        this.store(c, true);
      }
      throw error;
    } finally {
      signal?.removeEventListener("abort", cancel);
      this.active = null;
    }
  }

  async scanPage(parent, offset, signal, progress, fresh) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.page(parent, offset, "name-asc", { pageSize: this.pageSize, signal, progress, fresh });
      } catch (error) {
        if (signal.aborted) throw paused();
        if (limited(error)) throw error;
        if (error.limitRejected && this.pageSize === SCAN_LIMIT) { this.pageSize = 100; continue; }
        if (!error.retryablePage || attempt >= 1) throw error;
      }
    }
  }
}
