import { createHash, randomBytes } from "crypto";
import { promises as fs, watch } from "fs";
import path from "path";
import { extractAvIdentity } from "../public/av-identity.js";
import { analyzeMediaFile, normalizeComparableText as fold, TEXT_SUBTITLE_EXTENSIONS } from "../public/media-library.js";

const hash = value => createHash("sha256").update(value).digest("hex");
const maxSize = 16 * 1024 * 1024;
const changed = () => new Error("字幕库文件已变更或不可访问，请刷新字幕库并重新搜索");
const pause = () => new Promise(resolve => setImmediate(resolve));
const isText = name => TEXT_SUBTITLE_EXTENSIONS.includes(path.extname(name).toLowerCase());

export function identify(name, parents = [], loose = false) {
  const stem = name.replace(/\.(?:srt|ass|ssa|vtt|sub|smi|sami|ttml|dfxp|mp4|mkv|avi|mov|wmv|flv|webm|m4v|ts)$/i, "")
    .replace(/(?:[._ -](?:zh(?:[-_](?:cn|tw|hans|hant))?|chs|cht|eng|en|sc|tc|forced|default|简体|繁体|中文|v\d+))+$/i, "");
  const info = analyzeMediaFile(stem + ".mkv", { parentNames: parents.slice().reverse() });
  const part = /(?:^|[. _-])(?:cd|disc|disk|part|pt)[. _-]*0*(\d+)(?=$|[. _-])/i.exec(stem);
  const code = info.catalogKey || (loose && !info.episode && !info.year &&
    extractAvIdentity(stem, { allowLooseCode: true })?.compactCode) || "";
  const parentCode = parents.length ? extractAvIdentity(parents[parents.length - 1])?.compactCode : "";
  // 多番号合集、目录与文件标识冲突只能由用户判断。
  const codes = new Set([code, parentCode].filter(Boolean));
  if (code) {
    for (const token of stem.split(/[\s,，、+()[\]]+|[._-](?=[a-z]{2,}[-_]\d{2,})/i)) {
      if (token && token !== stem) {
        const found = extractAvIdentity(token)?.compactCode;
        if (found) codes.add(found);
      }
    }
  }
  return { code: code || parentCode || "", uncertain: codes.size > 1 || (!code && Boolean(parentCode)),
    title: fold(info.title), stem: fold(stem), year: info.year,
    episode: info.episode ? [info.season, info.episode, info.episodeEnd].join("/") : "", part: part?.[1] || "" };
}

function match(a, b) {
  if ((a.code && b.code && a.code !== b.code) || (a.episode && b.episode && a.episode !== b.episode) ||
      (a.part && b.part && a.part !== b.part) || (a.year && b.year && a.year !== b.year)) return 0;
  if (a.episode && b.episode && a.title && b.title && a.title !== b.title) return 0;
  const missingSeries = a.episode && (!a.title || !b.title);
  const uncertain = missingSeries || a.uncertain || b.uncertain || a.part !== b.part || a.episode !== b.episode;
  if (a.code && a.code === b.code) return uncertain ? 1 : 5;
  if (a.stem && a.stem === b.stem) return uncertain ? 1 : 5;
  if (a.code || b.code) return 0;
  if (a.title && a.title === b.title) return uncertain || a.year !== b.year ? 1 : 4;
  return a.stem.length >= 2 && b.stem.includes(a.stem) ? 1 : 0;
}

async function enumerate(root) {
  const files = [];
  const pending = [root.path];
  if (await fs.realpath(root.path) !== root.path) throw changed();
  while (pending.length) {
    const dir = pending.pop();
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const names = entries.filter(e => e.isFile() && isText(e.name));
    for (const entry of entries) if (entry.isDirectory() && !entry.isSymbolicLink()) pending.push(path.join(dir, entry.name));
    for (let i = 0; i < names.length; i += 32) {
      const rows = await Promise.all(names.slice(i, i + 32).map(async ({ name }) => {
        const file = path.join(dir, name);
        const stat = await fs.lstat(file);
        if (!stat.isFile()) return null;
        return { key: hash(file), file, name, folder: path.relative(root.path, dir), root: root.id,
          size: stat.size, revision: [stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs].join("/") };
      }));
      files.push(...rows.filter(Boolean));
    }
  }
  return files;
}

export class SubtitleLibrary {
  constructor(directory, mobile) {
    this.snapshot = path.join(directory, "subtitle-library.json");
    this.mobile = mobile;
    this.roots = [];
    this.rows = new Map();
    this.index = new Map();
    this.watchers = [];
    this.errors = [];
    this.queue = Promise.resolve();
  }

  async open() {
    try {
      const saved = JSON.parse(await fs.readFile(this.snapshot, "utf8"));
      if (saved.version === 3 && saved.mobile === Boolean(this.mobile) &&
          Array.isArray(saved.roots) && Array.isArray(saved.rows)) {
        this.publish(saved.rows);
        this.roots = saved.roots;
        this.errors = this.roots.filter(r => r.error).map(r => r.label + " · " + r.error);
      }
    } catch (e) {
      if (e.code !== "ENOENT") this.errors = ["字幕库索引无法读取，请重新添加目录"];
    }
    if (this.roots.length && !this.mobile) {
      this.observe();
      this.refresh();
    }
    return this;
  }

  publish(rows) {
    this.rows = new Map(rows.map(row => [row.key, row]));
    this.index = new Map();
    for (const row of rows) {
      const { code, title, stem } = row.identity;
      for (const field of new Set([code, title, stem])) {
        if (!field) continue;
        if (!this.index.has(field)) this.index.set(field, []);
        this.index.get(field).push(row);
      }
    }
  }

  status() {
    return { roots: this.roots.map(({ id, label, count, error }) => ({ id, label, count, error })),
      count: this.rows.size, errors: this.errors, busy: Boolean(this.busy) };
  }

  refresh({ add = [], remove } = {}) {
    this.queue = this.queue.then(async () => {
      this.busy = true;
      try {
        let roots = this.roots.filter(r => r.id !== remove).map(r => ({ ...r }));
        const next = new Map();
        if (this.mobile) {
          const manifest = await this.mobile.list();
          roots = manifest.roots;
          for (const row of manifest.rows) if (isText(row.name) && !next.has(row.key)) next.set(row.key, row);
          const unavailable = new Set(roots.filter(r => r.error).map(r => r.id));
          for (const row of this.rows.values()) if (unavailable.has(row.root) && !next.has(row.key)) next.set(row.key, row);
        } else {
          for (const directory of add) {
            const file = await fs.realpath(directory);
            if (!roots.some(r => r.path === file)) roots.push({ path: file, label: path.basename(file) || file, id: hash(file) });
          }
          for (const root of roots) {
            try {
              const files = await enumerate(root);
              for (const file of files) if (!next.has(file.key)) next.set(file.key, file);
              root.error = "";
            } catch {
              root.error = "无法完整读取，请检查目录和授权";
              for (const row of this.rows.values()) if (row.root === root.id && !next.has(row.key)) next.set(row.key, row);
            }
          }
        }
        const labels = new Map(roots.map(root => [root.id, root.label]));
        const counts = new Map();
        let i = 0;
        for (const row of next.values()) {
          if (++i % 250 === 0) await pause();
          const old = this.rows.get(row.key);
          const revision = hash(JSON.stringify([row.key, row.root, row.folder, row.name, row.size, row.revision]));
          if ((old?.metadata || old?.id) === revision) {
            row.id = old.id;
            row.metadata = old.metadata;
            row.identity = old.identity;
            row.digest = old.digest;
          } else {
            row.id = revision;
            row.identity = identify(row.name, [labels.get(row.root), ...row.folder.split(/[\\/]/)].filter(Boolean));
          }
          counts.set(row.root, (counts.get(row.root) || 0) + 1);
        }
        for (const root of roots) root.count = counts.get(root.id) || 0;
        const rows = [...next.values()];
        const temporary = this.snapshot + ".tmp";
        await fs.writeFile(temporary, JSON.stringify({ version: 3, mobile: Boolean(this.mobile), roots, rows }));
        await fs.rename(temporary, this.snapshot);
        this.roots = roots;
        this.publish(rows);
        this.errors = roots.filter(r => r.error).map(r => r.label + " · " + r.error);
        if (!this.mobile && (remove || add.length)) this.observe();
      } catch {
        this.errors = ["更新失败，已保留上次完整索引，请检查目录授权"];
      } finally { this.busy = false; }
      return this.status();
    });
    return this.queue;
  }

  observe() {
    this.close();
    const schedule = () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.refresh(), 900);
      this.timer.unref();
    };
    for (const root of this.roots) {
      try {
        const watcher = watch(root.path, { recursive: true, persistent: false }, (event, file) => {
          if (!file || isText(file) || !path.extname(file)) schedule();
          else if (event === "rename") {
            // 文件夹也可能带点号。只检查目录移动，避免普通文件或索引写入触发全库刷新。
            const full = path.join(root.path, file);
            fs.lstat(full).then(info => {
              if (info.isDirectory() && this.watchers.includes(watcher)) schedule();
            }, () => {
              if (!this.watchers.includes(watcher)) return;
              for (const row of this.rows.values()) {
                if (row.file.startsWith(full + path.sep)) { schedule(); break; }
              }
            });
          }
        });
        watcher.on("error", schedule);
        this.watchers.push(watcher);
      } catch { this.errors.push(root.label + " · 无法监听，请手动刷新"); }
    }
  }

  close() {
    clearTimeout(this.timer);
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
  }

  search({ query, videoFileName, automatic, limit = 100 }) {
    const needle = identify(query, [], true);
    const target = videoFileName ? identify(videoFileName) : needle;
    if (!target.code && needle.code) target.code = needle.code;
    if (videoFileName && needle.episode && !target.episode && (!target.code || /^(?:EP|EPISODE)\d+$/.test(target.code))) {
      // Season 目录中的 01.mkv 只有经过扫描的搜索词携带剧名和季号。
      const bare = /^(?:e|ep|episode)?[ ._-]*0*(\d{1,3})(?=[ ._-]|$)/i.exec(videoFileName);
      if (bare && Number(bare[1]) === Number(needle.episode.split("/")[1])) {
        target.code = "";
        target.episode = needle.episode;
        target.title = needle.title;
      }
    }
    if (target.episode && target.episode === needle.episode && !target.title) target.title = needle.title;
    const pool = new Set();
    for (const field of [target.code, target.title, target.stem, needle.code, needle.title, needle.stem]) {
      for (const row of this.index.get(field) || []) pool.add(row);
    }
    if (!pool.size && !automatic && !target.code) for (const row of this.rows.values()) pool.add(row);
    const roots = new Map(this.roots.map(r => [r.id, r]));
    const hits = [];
    for (const row of pool) {
      const root = roots.get(row.root);
      if (!root || root.error) continue;
      let rank = match(target, row.identity);
      if (!rank && videoFileName && !automatic && !target.code && !target.episode && !target.part && !target.year &&
          match(needle, row.identity)) rank = 1;
      if (!rank || (automatic && rank === 1)) continue;
      hits.push({ row, root, rank });
    }
    return hits.sort((a, b) => b.rank - a.rank || a.row.name.localeCompare(b.row.name)).slice(0, limit)
      .map(({ row, root, rank }) => ({
        source: "local", sourceLabel: "本地库", localKey: row.key, localRevision: row.id,
        title: row.name, fileName: row.name, ext: path.extname(row.name).slice(1).toLowerCase(),
        language: /(?:zh|chs|cht|简体|繁体|中文)/i.test(row.name) ? "中文"
          : /[._-](?:en|eng|english)[._-]/i.test(row.name) ? "英文" : "未知",
        size: row.size > 0 ? (row.size / 1024).toFixed(1) + " KB" : "",
        extra: [root.label, row.folder, rank === 1 && "近似匹配，仅供手选"].filter(Boolean).join(" · "),
        score: rank * 20, manualOnly: rank === 1,
      }));
  }

  async read(result) {
    const row = this.rows.get(result.localKey);
    if (!row || row.id !== result.localRevision || !this.roots.some(r => r.id === row.root && !r.error)) throw changed();
    if (!isText(row.name)) throw changed();
    if (row.size > maxSize) throw new Error("本地字幕超过 16 MB");
    try {
      let buffer;
      if (this.mobile) {
        buffer = await this.mobile.read(row);
        // 部分文档提供方不更新修改时间，保存前须与预览读到的字节一致。
        const digest = hash(buffer);
        if (row.digest && digest !== row.digest) {
          row.metadata = row.metadata || row.id;
          row.id = hash(row.metadata + digest);
          row.digest = digest;
          throw changed();
        }
        row.digest = digest;
      } else {
        const root = this.roots.find(r => r.id === row.root);
        const relative = path.relative(root.path, row.file);
        if (path.basename(row.file) !== row.name || relative.startsWith(".." + path.sep) || path.isAbsolute(relative) || await fs.realpath(row.file) !== row.file) throw changed();
        const file = await fs.open(row.file, "r");
        try {
          const check = async () => {
            const stat = await file.stat();
            if (!stat.isFile() || stat.size !== row.size || [stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs].join("/") !== row.revision) throw changed();
          };
          await check();
          buffer = await file.readFile();
          await check();
        } finally { await file.close(); }
      }
      if (this.rows.get(row.key)?.id !== result.localRevision || buffer.length > maxSize) throw changed();
      return { buffer, fileName: row.name, contentType: "application/octet-stream" };
    } catch { throw changed(); }
  }
}

export function mobileSubtitleLibrary(channel) {
  // 文件数据经原生事件直接送给内置服务。WebView 只转发命令和不透明 ID。
  const pending = new Map();
  channel.on("subtitle-finder:library-data", (token, part, last) => {
    const task = pending.get(token);
    if (!task) return;
    if (part) task.chunks.push(Buffer.from(part, "base64"));
    if (last) {
      pending.delete(token);
      clearTimeout(task.timer);
      if (last === "ok") task.resolve(Buffer.concat(task.chunks));
      else task.reject(changed());
    }
  });
  function request(key = "", revision = "") {
    const token = randomBytes(16).toString("hex");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(token); reject(changed()); }, key ? 15000 : 180000);
      pending.set(token, { resolve, reject, timer, chunks: [] });
      channel.send("subtitle-finder:library-query", { token, key, revision });
    });
  }
  return {
    list: async () => JSON.parse((await request()).toString("utf8")),
    read: row => request(row.key, row.revision),
  };
}

// 只改时间字段，保留样式、编号和换行。
export function shiftLocalSubtitle(text, milliseconds) {
  if (!Number.isInteger(milliseconds) || Math.abs(milliseconds) > 3600000) throw new Error("偏移范围为正负 3600000 毫秒");
  let count = 0;
  const stamp = raw => {
    const [clock, fraction = ""] = raw.split(/[.,]/);
    const times = clock.split(":").map(Number);
    const total = times.reduce((n, t) => n * 60 + t, 0) * 1000 + Number(fraction.padEnd(3, "0")) + milliseconds;
    if (total < 0) throw new Error("偏移后出现负时间，请减小提前量");
    const two = n => String(Math.floor(n)).padStart(2, "0");
    const base = two(total / 3600000) + ":" + two(total / 60000 % 60) + ":" + two(total / 1000 % 60);
    return base + (raw.includes(",") ? "," : ".") + String(total % 1000).padStart(3, "0").slice(0, fraction.length || 3);
  };
  const shifted = text.replace(/^([ \t]*)((?:\d+:)?\d\d:\d\d[.,]\d{1,3})([ \t]*-->[ \t]*)((?:\d+:)?\d\d:\d\d[.,]\d{1,3})/gm,
    (_, space, a, arrow, b) => { count++; return space + stamp(a) + arrow + stamp(b); })
    .replace(/^((?:Dialogue|Comment):[^,\r\n]*,\s*)(\d+:\d\d:\d\d\.\d+)(,\s*)(\d+:\d\d:\d\d\.\d+)/gmi,
      (_, prefix, a, comma, b) => { count++; return prefix + stamp(a) + comma + stamp(b); });
  if (!count) throw new Error("此字幕时间格式不支持手动偏移");
  return shifted;
}
