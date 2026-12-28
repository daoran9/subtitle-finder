import { watch, promises as fs } from "node:fs";
import path from "node:path";
import { VIDEO_EXTENSIONS, SUBTITLE_EXTENSIONS, createExistingSubtitleMatcher } from "../public/media-library.js";
import { createScanExclusionMatcher } from "../public/scan-rules.js";

export async function listMonitorVideos(config, parent = "") {
  const { directory, rules } = config;
  const excludeFolder = createScanExclusionMatcher(rules.scanFolderExclusionRules);
  const excludeVideo = createScanExclusionMatcher(rules.scanVideoExclusionRules);
  const results = [];
  const folders = [parent || directory];
  const seen = new Set();
  while (folders.length) {
    const dir = folders.pop();
    const canonical = await fs.realpath(dir);
    const relative = path.relative(directory, canonical);
    if (canonical !== dir || path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) {
      throw new Error("监测目录已移动或链接发生变化");
    }
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const parentNames = [path.basename(dir), path.basename(path.dirname(dir))];
    const subtitles = [];
    const videos = [];
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      const relativePath = path.relative(directory, file);
      if (entry.isDirectory()) {
        if (!parent && !excludeFolder(relativePath)) folders.push(file);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (SUBTITLE_EXTENSIONS.has(ext)) {
        if ((await fs.stat(file)).size) subtitles.push(entry.name);
      } else if (VIDEO_EXTENSIONS.has(ext) && !excludeVideo(relativePath)) {
        const stat = await fs.lstat(file, { bigint: true });
        if (!stat.isFile()) continue;
        const key = stat.ino ? `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` : file;
        if (seen.has(key)) continue;
        seen.add(key);
        videos.push({ key, path: file, name: entry.name, relativePath, parentNames, bytes: Number(stat.size), modified: String(stat.mtimeNs) });
      }
    }
    const match = subtitles.length ? createExistingSubtitleMatcher(subtitles, { parentNames }) : () => [];
    for (const video of videos) {
      video.existingSubtitles = match(video.name);
      results.push(video);
    }
  }
  return results;
}

export function registerMonitor(ipcMain, dialog, dataDir) {
  const file = path.join(dataDir, "folder-monitor.json");
  let watcher, watching, timer;
  function observe(sender, state) {
    const root = state?.enabled && !state.config.cloud ? state.config.directory : "";
    if (watcher && watching === root) return;
    watcher?.close();
    watcher = null;
    clearTimeout(timer);
    if (!root) return;
    const notify = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!sender.isDestroyed()) sender.send("monitor:changed");
      }, 1800);
    };
    try {
      watching = root;
      watcher = watch(root, { recursive: true, persistent: false }, (_, name) => {
        if (!name || !path.extname(name) || VIDEO_EXTENSIONS.has(path.extname(name).toLowerCase())) notify();
      });
      watcher.on("error", () => { watcher?.close(); watcher = null; notify(); });
    } catch { /* 文件系统不支持监听时，由定时检查补漏。 */ }
  }
  ipcMain.handle("monitor:request", async ({ sender }, action, value) => {
    if (action === "choose") {
      const selected = await dialog.showOpenDialog({ title: "选择视频监测目录", properties: ["openDirectory"] });
      if (selected.canceled) return null;
      const directory = await fs.realpath(selected.filePaths[0]);
      return { directory, label: directory };
    }
    if (action === "save") {
      await fs.writeFile(file + ".tmp", JSON.stringify(value));
      await fs.rename(file + ".tmp", file);
      observe(sender, value);
      return;
    }
    let state;
    try { state = JSON.parse(await fs.readFile(file, "utf8")); }
    catch (e) { if (e.code === "ENOENT") return null; throw e; }
    if (action === "load") {
      observe(sender, state);
      return state;
    }
    if (action === "list" && state?.enabled && !state.config.cloud) {
      return listMonitorVideos(state.config, value ? path.dirname(value.path) : "");
    }
    throw new Error("请重新选择监测目录");
  });
}
