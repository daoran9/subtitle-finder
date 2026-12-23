import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import path from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { openDriveFile } from "../lib/drive115-read.mjs";
import { parseFfsubsyncSummary } from "../lib/subtitle-sync.mjs";
import { parseTimedSubtitle } from "../lib/subtitle-tools.mjs";

import { createSpeechDetector, speechEstimate, speechFit } from "./speech-check.mjs";

const MiB = 1024 * 1024;

// FFmpeg 仅看到任务专用的本机地址。Range 分块计费，缓存 MP4 头，避免重复下载索引。
export async function sampleServer(file, job, budget) {
  const key = "/" + randomUUID() + "/video";
  const cache = new Map();
  const block = 2 * MiB;
  let tail = Promise.resolve();
  async function readBlock(base, length, res) {
    for (let attempt = 0; ; attempt++) {
      if (job.canceled || job.abort.signal.aborted || job.rangeDenied) throw new Error("读取停止");
      if (job.bytes + length > budget) {
        job.limitReached = true;
        throw new Error("流量不足");
      }
      job.bytes += length;
      try {
        return await file.read(base, length, job.abort.signal);
      } catch (error) {
        if (error.rangeDenied && !res.destroyed) job.rangeDenied = true;
        if (attempt || !error.retryableRange || res.destroyed) throw error;
      }
    }
  }
  const server = createServer(async (req, res) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "bytes=0-");
    if (req.url !== key || !range || job.canceled) return res.writeHead(404).end();
    let pos = Number(range[1]);
    const end = Math.min(Number(range[2] || file.size - 1), file.size - 1);
    if (pos > end) return res.writeHead(416).end();
    res.writeHead(206, {
      "Accept-Ranges": "bytes", "Content-Length": end - pos + 1,
      "Content-Range": "bytes " + pos + "-" + end + "/" + file.size,
    });
    if (req.method === "HEAD") return res.end();
    try {
      while (!res.destroyed && pos <= end && !job.canceled) {
        const base = Math.floor(pos / block) * block;
        const length = Math.min(block, file.size - base);
        let pending = cache.get(base);
        if (!pending) {
          // 定位时 FFmpeg 会在旧响应结束前打开新连接。串行处理云端分片，避免并发取流。
          pending = tail.then(() => readBlock(base, length, res));
          tail = pending.then(() => {}, () => {
            if (cache.get(base) === pending) cache.delete(base);
          });
          cache.set(base, pending);
          if (cache.size > 48) cache.delete(cache.keys().next().value);
        }
        const bytes = await pending;
        if (res.destroyed) break;
        const part = bytes.subarray(pos - base, end + 1 - base);
        pos += part.length;
        if (!res.write(part)) await new Promise(resolve => {
          const done = () => { res.off("drain", done); res.off("close", done); resolve(); };
          res.once("drain", done); res.once("close", done);
        });
      }
      res.end();
    } catch { res.destroy(); }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: "http://127.0.0.1:" + server.address().port + key,
    close() { job.abort.abort(); server.close(); server.closeAllConnections(); cache.clear(); },
  };
}

function execute(job, exe, args) {
  if (job.canceled) throw new Error("已取消");
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { cwd: job.jobDirectory, windowsHide: true });
    job.child = child;
    let log = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", data => { log = (log + data).slice(-32768); });
    child.once("error", reject);
    child.once("close", code => {
      job.child = null;
      if (job.rangeDenied) reject(new Error("115 拒绝读取视频分片，已停止校时"));
      else if (job.limitReached) reject(new Error("已达到流量上限，未保存"));
      else if (code || job.canceled) reject(new Error("采样或自动校时未完成"));
      else resolve(log);
    });
  });
}

export function consensus(offsets) {
  const sorted = offsets.filter(Number.isFinite).sort((a,b) => a-b);
  if (sorted.length < 2 || sorted.at(-1) - sorted[0] > 0.5) return null;
  return sorted.length === 2 ? (sorted[0] + sorted[1]) / 2 : sorted[1];
}

function asSrt(cues, delta) {
  const stamp = time => {
    const ms = Math.max(0, Math.round((time + delta) * 1000));
    return String(Math.floor(ms / 3600000)).padStart(2, "0") + new Date(ms).toISOString().slice(13,23).replace(".", ",");
  };
  return cues.filter(c => c.end + delta > 0).map((c, i) =>
    (i + 1) + "\n" + stamp(c.start) + " --> " + stamp(c.end) + "\n" + c.text.trim().replace(/\\N/g, "\n") + "\n"
  ).join("\n");
}

export function selectWindow(cues, duration, section, length, previous, divisions = 3) {
  const begin = Math.floor(duration * section / divisions);
  const end = Math.floor(duration * (section + 1) / divisions);
  const margin = Math.min(previous ? 0 : 20, Math.floor((end - begin - length) / 2));
  if (margin < 0) return;
  const first = begin + margin;
  const step = previous ? 1 : 8;
  const last = Math.floor((end - margin - length - first) / step);
  // 一条字幕只给能完整容纳它的窗口计数，避免长片反复遍历全部字幕。
  const counts = new Uint32Array(last + 1);
  for (const cue of cues) {
    if (cue.end - cue.start <= 0.25) continue;
    const left = Math.max(0, Math.ceil((cue.end + 1 - length - first) / step));
    const right = Math.min(last, Math.floor((cue.start - 1 - first) / step));
    for (let i = left; i <= right; i++) counts[i]++;
  }
  let best = 5, start;
  for (let i = 0; i <= last; i++) {
    const t = first + i * step;
    if (previous && t < previous.start + previous.length && t + length > previous.start) continue;
    if (counts[i] > best) { best = counts[i]; start = t; }
  }
  if (start === undefined) return;
  const rows = cues.filter(c => c.start >= start + 1 && c.end <= start + length - 1);
  return { section, start, length, rows };
}

export function evaluateWindows(windows) {
  const offsets = windows.map(w => w.ff).filter(Number.isFinite);
  let offset = consensus(offsets);
  if (offset === null) return { offset, offsets, reason: offsets.length < 2 ? "有效片段不足" : "各段偏移不一致" };
  // 以相互支持的估计为中心，比较同一平移量在各段的平均相关性。
  const supported = windows.filter(w => Number.isFinite(w.ff) && Number.isFinite(w.vad) && Math.abs(w.vad - offset) <= 0.5);
  if (supported.length >= 2 && Math.abs(offset) >= 0.15) {
    const candidates = [offset, ...supported.map(w => w.vad)];
    const score = delta => supported.reduce((sum, w) => sum + speechFit(w.speech, w.cues, delta), 0);
    for (const delta of candidates) {
      if (supported.every(w => Math.abs(w.ff - delta) <= 0.5) && score(delta) > score(offset)) offset = delta;
    }
  }
  const checks = windows.filter(w => !w.incomplete).map(w => ({
    section: w.section, ff: w.ff, vad: w.vad,
    before: speechFit(w.speech, w.cues, 0),
    after: speechFit(w.speech, w.cues, offset),
  }));
  return reviewFit(offset, offsets, checks);
}

export function reviewFit(offset, offsets, checks) {
  const small = Math.abs(offset) < 0.15;
  const support = checks.filter(c => Number.isFinite(c.ff) && Number.isFinite(c.vad)
    && Math.abs(c.vad - offset) <= 0.5 && (small || c.after - c.before >= 0.015));
  const count = new Set(support.map(c => c.section)).size;
  const worse = checks.some(c => c.after < c.before - 0.04);
  const reason = small ? "" : worse ? "部分片段调整后变差" : count < 2 ? "双引擎一致且改善的片段不足" : "";
  return { offset: reason ? null : offset, offsets, checks, count, reason };
}

export async function extractAudio(job, ffmpeg, url, start, length) {
  // 按播放时间戳补齐 AAC 帧之间的间隔，再分流，避免 WAV 和 VAD 使用不同的时间轴。
  await execute(job, ffmpeg, [
    "-nostdin", "-v", "error", "-y", "-probesize", "64k", "-analyzeduration", "100000",
    "-ss", String(start), "-i", url, "-filter_complex",
    "[0:a:0]aresample=16000:async=1:first_pts=0:min_hard_comp=0.005,aformat=sample_fmts=s16:channel_layouts=mono,asplit=2[w][p]",
    "-map", "[w]", "-t", String(length), "-c:a", "pcm_s16le", "window.wav",
    "-map", "[p]", "-t", String(length), "-c:a", "pcm_s16le", "-f", "s16le", "window.pcm",
  ]);
  return readFile(path.join(job.jobDirectory, "window.pcm"));
}

async function measureWindow(job, tools, url, detector, window, allCues, validation = false) {
  const { start, length, rows, section } = window;
  const local = c => ({ ...c, start: c.start - start, end: c.end - start });
  const cues = allCues.filter(c => c.end > start - 30 && c.start < start + length + 30).map(local);
  const pcm = await extractAudio(job, path.join(tools.ffmpegDirectory, "ffmpeg.exe"), url, start, length);
  if (pcm.length < (length - 1) * 32000) {
    return { section, start, length, ff: null, vad: null, incomplete: true, validation };
  }
  const speech = await detector.detect(pcm, job.abort.signal);
  const vad = speechEstimate(speech, cues);
  if (validation) return { section, start, length, cues, speech, vad, validation };
  await writeFile(path.join(job.jobDirectory, "window.srt"), asSrt(rows.map(local), 0));
  const log = await execute(job, tools.ffsubsyncPath, ["window.wav", "-i", "window.srt", "-o", "check.srt",
    "--max-offset-seconds", String(Math.floor(length / 3)), "--encoding", "utf-8", "--ffmpeg-path", tools.ffmpegDirectory, "--no-fix-framerate", "--skip-sync-on-low-quality", "--gui-mode"]);
  const result = parseFfsubsyncSummary(log);
  const ff = !result.lowQuality && result.score > 0 && result.framerateScale === 1 && Number.isFinite(result.offsetSeconds)
    ? result.offsetSeconds : null;
  return { section, start, length, cues, speech, ff, vad };
}

export function verifyCandidate(result, window) {
  if (window.incomplete) return { ...result, offset: null, reason: "复核音频不完整" };
  const before = speechFit(window.speech, window.cues, 0);
  const after = speechFit(window.speech, window.cues, result.offset);
  const conflict = Number.isFinite(window.vad) && Math.abs(window.vad - result.offset) > 0.5;
  if (conflict || after < 0.2 || after - before < 0.015) {
    return { ...result, offset: null, reason: "独立片段未证实改善" };
  }
  return result;
}

export async function quickSync(job, tools, drive, payload, progress) {
  const cues = parseTimedSubtitle(payload.subtitleText, path.extname(payload.fileName).toLowerCase()).cues
    .filter(c => c.end > c.start && c.start >= 0 && c.end <= 172800 && c.text.trim());
  const duration = cues.reduce((end, c) => Math.max(end, c.end), 0);
  if (duration < 270) throw new Error("快速校时需要至少 4 分 30 秒的字幕时间轴");
  const file = await openDriveFile(drive, payload.cloud, true);
  const budget = Math.min(2048, Math.max(16, Number(payload.maxMiB) || 500)) * MiB;
  const length = 48;
  const estimatedBytes = length * file.size / duration;
  const windows = [];
  const server = await sampleServer(file, job, budget);
  let detector;
  try {
    detector = await createSpeechDetector();
    const sample = async (section, validation, previous) => {
      const window = selectWindow(cues, duration, section, length, previous, 5);
      if (!window) return;
      const measured = await measureWindow(job, tools, server.url, detector, window, cues, validation);
      windows.push(measured);
      return measured;
    };
    // 第二区和第四区留作独立复核，不用于选取偏移。
    let replaced = false;
    for (const section of [0, 2, 4]) {
      progress(5 + section * 15, "双引擎校时 · 第 " + (section / 2 + 1) + "/3 段");
      const current = await sample(section, false);
      if (current?.incomplete && !replaced && budget - job.bytes >= estimatedBytes) {
        replaced = true;
        progress(6 + section * 15, "音频不完整，改取同区另一片段");
        await sample(section, false, current);
      }
      const offsets = windows.map(w => w.ff).filter(Number.isFinite);
      if (offsets.length >= 2) {
        const offset = consensus(offsets);
        if (offset === null || Math.abs(offset) < 0.15 || evaluateWindows(windows).offset !== null) break;
      }
    }
    let result = evaluateWindows(windows);
    if (result.offset !== null && Math.abs(result.offset) >= 0.15) {
      let check;
      for (const section of [1, 3]) {
        if ((budget - job.bytes) < estimatedBytes) break;
        progress(85, "独立片段复核 · 检查调整前后语音匹配度");
        check = await sample(section, true);
        if (check && !check.incomplete) break;
      }
      result = check ? verifyCandidate(result, check) : { ...result, offset: null,
        reason: (budget - job.bytes) < estimatedBytes ? "剩余流量不足以复核" : "缺少独立复核片段" };
    }
    progress(95, "核对调整前后的语音和字幕");
    if (result.offset !== null && Math.abs(result.offset) >= 0.15) {
      await writeFile(job.temporaryOutputPath, asSrt(cues, result.offset));
    }
    return { ...result, samples: windows.map(({ section, start, length, ff, vad, incomplete, validation }) => ({ section, start, length, ff, vad, incomplete, validation })) };
  } finally {
    server.close();
    await detector?.close();
  }
}
