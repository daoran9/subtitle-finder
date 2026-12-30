// 仅保存视频身份和任务状态。每轮使用完整目录快照，目录读取中断时不推进基线。
export const STABLE_MS = 15000;
export function monitorMinutes(config, platform) {
  const value = config.intervalMinutes;
  const minimum = config.cloud ? 30 : 1;
  if (Number.isInteger(value)) return Math.min(1440, Math.max(minimum, value));
  return config.cloud ? 30 : platform === "android" ? 15 : 10;
}

export function monitorWait(record, platform, now, delay) {
  const period = monitorMinutes(record.config, platform) * 60000;
  if (record.lastFailure) return Math.max(30000, record.lastFailure + period - now);
  if (delay != null) return delay;
  const settling = record.entries.some(item => !item.absent && item.status === "waiting" && item.bytes !== 0);
  const due = record.lastScan + (settling ? (record.config.cloud ? 120000 : STABLE_MS) : period);
  return Math.max(1000, due - now);
}

const retryDelay = 10 * 60000;
const noMatchDelay = 6 * 3600000;

// Android WebView 有时只发送原生 pause/resume，页面可见性不变。
// 两组事件到齐后才恢复，避免同一次切换触发两轮扫描。
export function observeMonitorVisibility(page, android, onChange) {
  let paused = false;
  let foreground = !page.hidden;
  function update(event) {
    if (event.target !== page) return;
    if (event.type === "pause") paused = true;
    if (event.type === "resume") paused = false;
    const next = !paused && !page.hidden;
    if (next === foreground) return;
    foreground = next;
    onChange(foreground);
  }
  page.addEventListener("visibilitychange", update);
  if (android) {
    page.addEventListener("pause", update);
    page.addEventListener("resume", update);
  }
  return () => foreground;
}

export function monitorState(config) {
  return { config, enabled: true, initialized: false, entries: [], lastScan: 0, message: "", saved: 0 };
}

function revisionOf(video) {
  return JSON.stringify([video.bytes, video.sha1 ? null : video.modified, video.sha1 || ""]);
}

// 部分 Android 文件提供方用路径作 ID。仅在大小和修改时间都可靠且一对一时关联移动。
function uniqueByRevision(rows, key) {
  const result = new Map();
  for (const row of rows) {
    const revision = key(row);
    result.set(revision, result.has(revision) ? null : row);
  }
  return result;
}

export function reconcile(state, videos, now) {
  const previous = new Map(state.entries.map(item => [item.key, item]));
  if (state.config.directory?.startsWith("content://")) {
    const oldFiles = uniqueByRevision(state.entries, item => item.revision);
    const current = uniqueByRevision(videos, revisionOf);
    const keys = new Set(videos.map(file => file.key));
    for (const [revision, file] of current) {
      const old = oldFiles.get(revision);
      if (!old || !file?.modified || !file.bytes || keys.has(old.key) || previous.has(file.key)) continue;
      previous.delete(old.key);
      previous.set(file.key, { ...old, key: file.key });
    }
  }
  const seen = new Set();
  const next = [];
  for (const video of videos) {
    if (!video.key || seen.has(video.key)) throw new Error("目录中存在重复视频标识，请重新检查");
    seen.add(video.key);
    const revision = revisionOf(video);
    const old = previous.get(video.key);
    const item = { key: video.key, bytes: video.bytes, revision, since: now, status: state.initialized ? "waiting" : "baseline" };
    if (old && (old.revision === revision || ["writing", "unknown"].includes(old.status))) {
      Object.assign(item, old);
      delete item.absent;
    }
    if (item.status === "writing") item.status = "unknown";
    if (video.hasExternalSubtitle && !["baseline", "saved", "unknown"].includes(item.status)) item.status = "existing";
    if (item.status === "waiting" && video.bytes > 0 && now - item.since >= STABLE_MS) item.status = "pending";
    next.push(item);
  }
  for (const old of previous.values()) {
    if (seen.has(old.key)) continue;
    const absent = old.absent || now;
    if (["writing", "unknown"].includes(old.status)) next.push({ ...old, status: "unknown", absent });
    else if (now - absent < 86400000) next.push({ ...old, absent });
  }
  state.lastFailure = 0;
  state.initialized = true;
  state.entries = next;
  state.lastScan = now;
}

export class FolderMonitor {
  constructor(state, actions) {
    this.state = state;
    this.actions = actions;
  }

  pause() {
    this.state.enabled = false;
    this.controller?.abort();
  }

  async run(now, retry = false) {
    const state = this.state;
    const { scan, search, save, persist, available } = this.actions;
    if (this.controller || !state.enabled || !available()) return;
    this.controller = new AbortController();
    const signal = this.controller.signal;
    const ready = () => state.enabled && !signal.aborted && available();
    try {
      const videos = await scan(null, signal);
      if (!ready()) return;
      now ??= Date.now();
      const first = !state.initialized;
      reconcile(state, videos, now);
      state.message = first ? `已登记 ${videos.length} 部历史视频，不补下载` : "";
      const current = new Map(videos.map(video => [video.key, video]));
      if (state.entries.some(item => item.status === "unknown")) {
        state.enabled = false;
        state.message = "上次保存结果不明，请核对目标后再继续";
      }
      await persist(state);
      // 临时失败时停止本轮网络请求，下轮先处理尚未尝试的视频。
      const queue = state.entries.filter(item => !item.absent && ["pending", "retry", "unmatched"].includes(item.status)
        && (retry || !item.next || item.next <= now)).sort((a, b) => (a.next || 0) - (b.next || 0));
      for (const item of queue) {
        if (!ready()) break;
        const video = current.get(item.key);
        try {
          const candidate = await search(video, signal);
          if (!ready()) break;
          if (!candidate || candidate.skip) {
            item.status = candidate?.skip ? "existing" : "unmatched";
            item.next = now + noMatchDelay;
            state.message = video.name + (candidate?.skip ? " · 已有内封字幕" : " · 暂无合适字幕");
          } else {
            const fresh = (await scan(video, signal)).find(row => row.key === video.key);
            if (!ready()) break;
            if (!fresh || fresh.path !== video.path || fresh.name !== video.name || fresh.parentId !== video.parentId ||
                fresh.bytes !== video.bytes || fresh.modified !== video.modified || fresh.sha1 !== video.sha1) {
              item.status = "waiting";
              item.since = now;
              continue;
            }
            if (fresh.hasExternalSubtitle) {
              item.status = "existing";
              continue;
            }
            // 写入前先持久化。崩溃或响应丢失时，不自动重发。
            item.status = "writing";
            item.name = video.name;
            await persist(state);
            if (!ready()) { item.status = "pending"; break; }
            const result = await save(fresh, candidate);
            if (!result?.saved) throw new Error(result?.error || "保存未完成");
            item.status = "saved";
            if (!result.duplicate) state.saved++;
            state.message = video.name + (result.duplicate ? " · 已存在" : " · 已保存 ") + (result.fileName || "");
          }
        } catch (error) {
          if (item.status === "writing") {
            item.status = error.subtitleFailure || error.notSubmitted ? "retry" : "unknown";
            if (item.status === "unknown") state.enabled = false;
          } else if (!ready()) break;
          else item.status = "retry";
          item.next = now + retryDelay;
          state.message = video.name + " · " + error.message;
          if (error.retryAt || error.account || [405, 429].includes(error.upstreamStatus)) state.enabled = false;
          await persist(state);
          break;
        }
        await persist(state);
      }
      await persist(state);
    } catch (error) {
      if (!signal.aborted && available()) {
        state.lastFailure = Date.now();
        state.message = error.message;
        if ((state.config.cloud && !error.transient) || error.permanent || !state.initialized) state.enabled = false;
        else state.message += " · 下次检查重试";
      }
      await persist(state);
    } finally {
      this.controller = null;
      if (signal.aborted) await persist(state);
    }
  }
}
