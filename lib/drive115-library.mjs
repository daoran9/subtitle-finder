import { createHash } from "crypto";
import { SubtitleLibrary, identify } from "./subtitle-library.mjs";
import { directoryController } from "./drive115-directory.mjs";
import { readDriveSubtitle } from "./drive115-read.mjs";
import { TEXT_SUBTITLE_EXTENSIONS } from "../public/media-library.js";

const digest = (...values) => createHash("sha256").update(JSON.stringify(values)).digest("hex");

export class DriveLibrary {
  constructor(drive, vault) {
    this.drive = drive;
    this.vault = vault;
  }

  current() {
    const { session, remembered } = this.drive;
    if (session === this.session) return this.state;
    this.state?.controller?.abort();
    this.session = session;
    this.state = null;
    if (!session) return null;
    const storage = remembered && this.vault?.(digest(session.id));
    const state = this.state = { session, storage, index: new SubtitleLibrary(""), roots: [] };
    if (storage) {
      try {
        const saved = JSON.parse(storage.read());
        if (saved) {
          state.roots = saved.roots;
          state.draft = saved.draft;
          this.publish(state);
        }
      } catch { state.error = "115 字幕库索引读取失败，请重新登录后再试"; }
    }
    return state;
  }

  persist(state) {
    if (state.session !== this.drive.session || !state.storage) return;
    const { roots, draft } = state;
    try {
      state.storage.write(roots.length || draft ? JSON.stringify({ roots, draft }) : null);
      state.warning = "";
    } catch { state.warning = "索引保存失败，本次仅在内存中可用"; }
  }

  publish(state) {
    const rows = new Map();
    state.index.roots = state.roots.map(({ id, label, files }) => {
      for (const item of files) {
        const key = digest(state.session.id, item.id);
        // 重叠来源中，后刷新目录的文件属性优先。
        const revision = digest(key, item);
        const old = state.index.rows.get(key);
        const identity = old?.id === revision && old.root === id && old.label === label ? old.identity
          : identify(item.name, [label, ...item.folder.split("/")].filter(Boolean));
        rows.set(key, { key, id: revision, identity, root: id, label, item,
          name: item.name, size: item.size, folder: item.folder });
      }
      return { id, label, count: files.length };
    });
    state.index.publish([...rows.values()]);
  }

  status() {
    const state = this.current();
    if (!state) return { roots: [], count: 0, errors: ["请先登录 115"] };
    const { session, controller, index, draft, error, warning, message } = state;
    const wait = this.drive.directory.cooldown(session.id);
    return { ...index.status(), accountId: session.id, persistent: Boolean(state.storage),
      busy: Boolean(controller), errors: error ? [error] : [], message: error || warning || message,
      retryAt: wait?.retryAt,
      draft: draft && { label: draft.label, directories: draft.cursor, total: draft.folders.length, count: draft.files.length } };
  }

  command({ op, id, accountId }) {
    const state = this.current();
    if (!state || accountId !== state.session.id) throw new Error("请重新确认 115 登录");
    if (state.error) throw new Error(state.error);
    if (op === "pause") {
      state.controller?.abort();
      return this.status();
    }
    if (state.controller) throw new Error("请先暂停字幕库更新");
    state.message = "";
    if (op === "remove" || op === "discard") {
      if (op === "remove") state.roots = state.roots.filter(root => root.id !== id);
      if (op === "discard" || state.draft?.id === id) state.draft = null;
      this.publish(state);
      this.persist(state);
      return this.status();
    }
    if (this.drive.directory.active) throw new Error("请先暂停视频扫描");
    this.drive.directory.checkCooldown(state.session);
    if (op === "refresh" && typeof id === "string" && /^[1-9]\d*$/.test(id)) {
      if (state.draft) throw new Error("请先继续或放弃未完成的索引");
      state.draft = { id, label: "正在读取", folders: [{ id, folder: "" }], cursor: 0, files: [] };
    } else if (op !== "resume" || !state.draft) throw new Error("请选择一个 115 子目录");
    state.controller = directoryController();
    state.job = this.scan(state).catch(error => {
      state.message = state.controller.signal.aborted ? "" : error.message;
    }).finally(() => {
      state.controller = null;
      this.persist(state);
    });
    return this.status();
  }

  // 每页成功后才推进断点。更新完成前仍使用上一次完整索引。
  async scan(state) {
    const { draft: d, controller: { signal } } = state;
    const folders = new Set(d.folders.map(f => f.id));
    const seen = new Set(d.seen);
    let saved = Date.now();
    while (d.cursor < d.folders.length) {
      if (this.drive.directory.active) throw new Error("视频扫描开始，字幕库已暂停");
      const dir = d.folders[d.cursor];
      const page = await this.drive.directory.scanPage(dir.id, d.offset || 0, signal, {}, true);
      if (signal.aborted || this.drive.session !== state.session) throw new Error("已暂停");
      const path = page.path || [];
      const root = path.find(f => f.id === d.id);
      if (!root || path[path.length - 1].id !== dir.id ||
          (dir.parentId && path[path.length - 2]?.id !== dir.parentId)) throw new Error("115 目录已变化，请放弃当前进度并重新添加");
      d.label = root.name;
      if ((d.offset && d.total !== page.total) || page.entries.some(item => {
        if (item.parentId !== dir.id || seen.has(item.id)) return true;
        seen.add(item.id);
        return false;
      }) || (page.nextOffset ?? page.total) !== seen.size) throw new Error("115 分页已变化，请放弃当前进度后刷新");
      for (const { id, name, parentId, directory, size, sha1, updatedAt } of page.entries) {
        if (directory && !folders.has(id)) {
          folders.add(id);
          d.folders.push({ id, parentId, folder: [dir.folder, name].filter(Boolean).join("/") });
        } else if (!directory && size > 0 && size <= 8388608 && TEXT_SUBTITLE_EXTENSIONS.some(ext => name.toLowerCase().endsWith(ext))) {
          d.files.push({ id, name, parentId, size, sha1, updatedAt, folder: dir.folder });
        }
      }
      d.total = page.total;
      d.offset = page.nextOffset;
      d.seen = d.offset ? [...seen] : [];
      if (!d.offset) { d.cursor++; seen.clear(); }
      if (Date.now() - saved > 30000) { this.persist(state); saved = Date.now(); }
    }
    state.roots = state.roots.filter(r => r.id !== d.id);
    state.roots.push({ id: d.id, label: d.label, files: d.files });
    this.publish(state);
    state.draft = null;
  }

  search(params) {
    return (this.current()?.index.search(params) || []).map(row => ({
      ...row, source: "drive115", sourceLabel: "115 字幕库",
    }));
  }

  assertResult(result) {
    const row = this.current()?.index.rows.get(result.localKey);
    if (!row || row.id !== result.localRevision) throw new Error("115 字幕库已变化，请重新搜索");
    return row;
  }

  async read(result, signal) {
    const { item } = this.assertResult(result);
    const accountId = this.session.id;
    const buffer = await this.drive.directory.read("subtitle", 0, 1, () => {
      this.assertResult(result);
      return readDriveSubtitle(this.drive, { ...item, accountId }, signal);
    }, signal);
    this.assertResult(result);
    return { buffer, fileName: item.name, contentType: "" };
  }
}
