import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Drive115 } from "../lib/drive115.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createSpeechDetector, speechEstimate, speechFit } from "../electron/speech-check.mjs";
import { evaluateWindows, selectWindow, verifyCandidate, sampleServer, extractAudio, reviewFit } from "../electron/cloud-sync.mjs";

function sample(section, shift = -0.768) {
  const cues = [4, 9, 12, 20, 31, 38, 47, 54].map((start, i) => ({ start, end: start + 1 + i % 3 }));
  const speech = Float32Array.from({ length: 1875 }, (_, i) => {
    const t = (i + 0.5) * 0.032 - shift;
    return cues.some(c => t >= c.start && t < c.end) ? 0.9 : 0.01;
  });
  return { section, cues, speech, ff: shift, vad: speechEstimate(speech, cues) };
}

test("Silero 本地推理可取消，静音与连续语音均不能推算偏移", async () => {
  const detector = await createSpeechDetector();
  try {
    const signal = new AbortController().signal;
    const silence = await detector.detect(Buffer.alloc(32000), signal);
    assert.equal(silence.length, 31);
    assert.equal(speechEstimate(silence, sample(0).cues), null);
    assert.equal(speechEstimate(new Float32Array(1875).fill(1), sample(0).cues), null);
    await assert.rejects(detector.detect(Buffer.alloc(32000), AbortSignal.abort()), { name: "AbortError" });
  } finally { await detector.close(); }
});

test("双引擎估计提前和延后，至少两个不同区段改善才另存", () => {
  for (const shift of [-0.768, 2.016]) {
    const a = sample(0, shift), b = sample(1, shift);
    assert.ok(Math.abs(a.vad - shift) < 0.033);
    assert.ok(speechFit(a.speech, a.cues, shift) > speechFit(a.speech, a.cues, 0));
    assert.equal(evaluateWindows([a,b]).offset, shift);
    assert.equal(evaluateWindows([a,a]).offset, null);
    assert.equal(evaluateWindows([a,{ ...b, vad: null }]).offset, null);
    assert.equal(evaluateWindows([a,b,sample(2,-shift)]).offset, null);
    assert.equal(evaluateWindows([a,b,{ ...sample(2,0), ff: null }]).offset, null);
  }
  assert.equal(evaluateWindows([sample(0,0), sample(1,0)]).offset, 0);
});

test("补采避开原窗口，稀疏区不重复取样", () => {
  const cues = Array.from({length: 30}, (_,i) => ({start: i*5+4, end: i*5+5}));
  const first = selectWindow(cues, 900, 0, 90);
  const next = selectWindow(cues, 900, 0, 60, first);
  assert.ok(next.start >= first.start + first.length);
  assert.equal(selectWindow(cues, 900, 1, 60), undefined);
});

test("前两段支持平移，后段原本较弱但明显退步时仍拒绝另存", () => {
  const checks = [
    { section: 0, ff: -0.6, vad: -0.48, before: 0.32, after: 0.44 },
    { section: 1, ff: -0.66, vad: -0.48, before: 0.34, after: 0.43 },
    { section: 2, ff: null, vad: null, before: 0.195, after: 0.15 },
  ];
  const result = reviewFit(-0.63, [-0.6, -0.66], checks);
  assert.equal(result.offset, null);
  assert.match(result.reason, /变差/);
});

test("独立复核不改变候选值，拒绝退步、低支持和短读", () => {
  const result = { offset: -0.768 };
  assert.equal(verifyCandidate(result, sample(1)).offset, result.offset);
  assert.equal(verifyCandidate(result, sample(1, 0)).offset, null);
  assert.equal(verifyCandidate(result, { incomplete: true }).offset, null);
  const silence = { ...sample(1), speech: new Float32Array(1875), vad: null };
  assert.equal(verifyCandidate(result, silence).offset, null);
});

test("断流重取同一分片只计两次，命中缓存不增加流量", async () => {
  const job = { bytes: 0, abort: new AbortController() };
  let calls = 0;
  const server = await sampleServer({ size: 64, async read() {
    if (++calls === 1) throw Object.assign(new Error("reset"), { retryableRange: true });
    return Buffer.alloc(64, 9);
  } }, job, 128);
  try {
    for (let i = 0; i < 2; i++) {
      const res = await fetch(server.url, { headers: { range: "bytes=4-7" } });
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), Buffer.alloc(4, 9));
    }
    assert.equal(calls, 2);
    assert.equal(job.bytes, 128);
  } finally { server.close(); }
});

test("分片恢复不得超预算或重试访问拒绝", async () => {
  for (const retryableRange of [true, false]) {
    const job = { bytes: 0, abort: new AbortController() };
    let calls = 0;
    const server = await sampleServer({ size: 64, async read() {
      calls++;
      throw Object.assign(new Error("failure"), { retryableRange });
    } }, job, retryableRange ? 64 : 128);
    try {
      await assert.rejects(async () => (await fetch(server.url)).arrayBuffer());
      assert.equal(calls, 1);
      assert.equal(job.bytes, 64);
      assert.equal(!!job.limitReached, retryableRange);
    } finally { server.close(); }
  }
});

const ffmpeg = path.resolve("vendor/sync-tools/win32-x64/ffmpeg-bin/ffmpeg.exe");
test("内置 FFmpeg 保留间隔且两路音频逐字节相同", { skip: process.platform !== "win32" || !existsSync(ffmpeg) }, async () => {
  const jobDirectory = await mkdtemp(path.join(tmpdir(), "sf-timing-"));
  try {
    for (const gap of [true, false]) {
      const input = path.join(jobDirectory, "tone.mkv");
      execFileSync(ffmpeg, ["-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i",
        "sine=frequency=440:sample_rate=48000:duration=4",
        ...(gap ? ["-af", "aselect='not(between(t,1,1.5))'"] : []),
        "-c:a", "pcm_s16le", input], { windowsHide: true });
      const pcm = await extractAudio({ jobDirectory }, ffmpeg, input, 0.5, 3);
      const wav = await readFile(path.join(jobDirectory, "window.wav"));
      assert.equal(pcm.length, 3 * 32000);
      assert.ok(wav.subarray(wav.indexOf("data") + 8).equals(pcm));
      assert.equal(pcm.subarray(19200, 28800).every(byte => !byte), gap);
      assert.ok(pcm.subarray(32000).some(Boolean));
    }
  } finally {
    await rm(jobDirectory, { recursive: true, force: true });
  }
});

test("分片错误只标记临时断流，不暴露请求内容", async () => {
  for (const code of ["ECONNRESET", "ETIMEDOUT", "EPIPE", "OTHER"]) {
    const drive = new Drive115(async () => { throw Object.assign(new Error("private"), { code }); });
    await assert.rejects(drive.request("test", { range: "bytes 0-3/4" }, false), error => {
      assert.equal(!!error.retryableRange, code !== "OTHER");
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
  }
});

test("同区换点不与短读段重叠，候选不足时不跨区", () => {
  const cues = Array.from({ length: 100 }, (_, i) => ({ start: i * 3, end: i * 3 + 1 }));
  const first = selectWindow(cues, 1500, 0, 48, undefined, 5);
  const extra = selectWindow(cues, 1500, 0, 48, first, 5);
  assert.ok(Math.abs(first.start - extra.start) >= 48);
  assert.equal(selectWindow(cues, 1500, 1, 48, undefined, 5), undefined);
});

test("双引擎联合比较偏移，复核段不参与选值", () => {
  const a = { ...sample(0), ff: -0.98 };
  const b = { ...sample(2), ff: -0.96 };
  const result = evaluateWindows([a, b]);
  assert.ok(Math.abs(result.offset + 0.768) < 0.033);
  assert.equal(verifyCandidate(result, sample(1, -0.81)).offset, result.offset);
});

test("定位与预读重叠时串行取流，同一分片共享读取", async () => {
  const block = 2 * 1024 * 1024;
  const job = { bytes: 0, abort: new AbortController() };
  const calls = [];
  let live = 0, peak = 0;
  const server = await sampleServer({ size: 2 * block, async read(start, length) {
    calls.push(start);
    peak = Math.max(peak, ++live);
    await new Promise(resolve => setTimeout(resolve, 20));
    live--;
    return Buffer.alloc(length, start / block);
  } }, job, 2 * block);
  try {
    const values = await Promise.all([0, block, 1].map(async start => {
      const response = await fetch(server.url, { headers: { range: "bytes=" + start + "-" + start } });
      return new Uint8Array(await response.arrayBuffer())[0];
    }));
    assert.deepEqual(values, [0, 1, 0]);
    assert.equal(calls.length, 2);
    assert.equal(peak, 1);
    assert.equal(job.bytes, 2 * block);
  } finally { server.close(); }
});

test("当前分片被拒绝后停止继续请求，不尝试重新登录", async () => {
  const job = { bytes: 0, abort: new AbortController() };
  let calls = 0;
  const drive = new Drive115(async () => { calls++; return { ok: false, status: 403 }; });
  const server = await sampleServer({ size: 64, read: () =>
    drive.request("test", { range: "bytes 0-63/64" }, false) }, job, 128);
  try {
    for (let i = 0; i < 2; i++) await assert.rejects(async () => (await fetch(server.url)).arrayBuffer());
    assert.equal(job.rangeDenied, true);
    assert.equal(calls, 1);
  } finally { server.close(); }
});
