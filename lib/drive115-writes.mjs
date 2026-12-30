import { readFileSync, writeFileSync, renameSync, existsSync } from "fs";
import path from "path";

// 只保留核对所需的标识，不持久化请求、上传凭据或字幕正文。
// 同步替换小型日志，避免不同目录同时提交时旧快照覆盖新记录。
export class PendingWrites {
  constructor(directory) {
    this.file = directory && path.join(directory, "drive115-pending.json");
    this.active = new Set();
    this.rows = [];
    if (this.file && existsSync(this.file)) {
      try {
        const rows = JSON.parse(readFileSync(this.file, "utf8"));
        if (!Array.isArray(rows) || rows.some(r => !r?.key || !r.contentKey || !r.nameKey || !r.sha1)) throw Error();
        this.rows = rows.map(row => ({ ...row, allowRetry: false }));
      } catch { this.unreadable = true; }
    }
  }

  check() {
    if (this.unreadable) throw new Error("无法读取 115 待核对记录，已停止上传，请检查本机数据");
  }

  replace(key, row) {
    this.check();
    const next = this.rows.filter(item => item.key !== key);
    if (row) next.push(row);
    if (this.file) {
      try {
        writeFileSync(this.file + ".tmp", JSON.stringify(next, (key, value) => key === "allowRetry" ? undefined : value), { mode: 0o600 });
        renameSync(this.file + ".tmp", this.file);
      } catch { throw new Error("115 待核对记录保存失败，请检查本机空间和权限"); }
    }
    this.rows = next;
  }

  list(session) {
    this.check();
    return this.rows.filter(row => row.accountId === session?.id && !this.active.has(row.key))
      .map(({ key, fileName, parentId, created, destination, video }) =>
        ({ key, fileName, parentId, created, folder: destination?.name || (video && "视频同目录") || "根目录" }));
  }
}

export function unknownWrite(row, error) {
  return Object.assign(new Error((error ? "上传结果不明" : "上次上传结果不明") + "，请重新核对，未自动重试"), {
    httpStatus: error?.httpStatus, retryAt: error?.retryAt, writeUnknown: true, pendingKey: row.key,
  });
}
