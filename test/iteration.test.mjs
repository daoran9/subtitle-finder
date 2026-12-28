import test from "node:test";
import assert from "node:assert/strict";
import { findExistingSubtitles } from "../public/media-library.js";
import { parseShooterResponse } from "../server.mjs";

test("分段和合集不能被其他分段或单集字幕跳过", () => {
  assert.deepEqual(findExistingSubtitles("ABC-123-CD1.mp4", ["ABC-123-CD2.srt", "ABC-123.srt", "ABC-123-CD1.zh.srt"]), ["ABC-123-CD1.zh.srt"]);
  assert.deepEqual(findExistingSubtitles("Show.S01E01-E02.mkv", ["Show.S01E01.srt"]), []);
  assert.deepEqual(findExistingSubtitles("Show.S01E01.mkv", ["Show.S01E01-E02.srt"]), []);
});
test("射手单字节未命中和错误响应分开处理", () => {
  assert.deepEqual(parseShooterResponse(Buffer.from([255])), []);
  assert.deepEqual(parseShooterResponse(Buffer.from("[{}]")), [{}]);
  assert.throws(() => parseShooterResponse(Buffer.from("error")));
});

import { validateSubtitleText, samiToSrt } from "../lib/subtitle-tools.mjs";
import { buildSubtitleBaseName } from "../public/subtitle-rules.js";

test("默认同名、扫描 SAMI 与图形字幕", () => {
  assert.equal(buildSubtitleBaseName("Movie.mp4"), "Movie");
  for (const ext of ["SMI", "sami", "sup", "sub"]) assert.equal(findExistingSubtitles("Movie.mp4", ["Movie." + ext]).length, 1);
  assert.deepEqual(findExistingSubtitles("Movie.mp4", ["Movie.idx"]), []);
});

test("SMI 含 HEAD、空行、多语言和换行时仅转换所选轨", () => {
  const raw = '<SAMI><HEAD></HEAD><BODY><SYNC Start=1000><P Class=ENCC>Hello<P Class=CHSCC>你好<BR>世界<SYNC Start="3500"><P Class=CHSCC>&nbsp;</BODY></SAMI>';
  assert.equal(validateSubtitleText(raw, { fileName: "test.smi" }).valid, true);
  const srt = samiToSrt(raw, "zh-CN");
  assert.equal(srt, "1\n00:00:01,000 --> 00:00:03,500\n你好\n世界\n");
  assert.match(samiToSrt(raw, "en"), /Hello/);
  assert.equal(validateSubtitleText(srt).valid, true);
});

import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { runInNewContext } from "node:vm";

test("手选批次按保存位置判断是否写入 115，仅同目录模式跟随视频", async () => {
  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const rule = source.match(/function batchSavesTo115\([\s\S]*?\n\}/)[0];
  const savesTo115 = runInNewContext("(" + rule + ")");
  for (const remote115 of [true, false]) {
    assert.equal(savesTo115({ mode: "video" }, { remote115 }), remote115);
    assert.equal(savesTo115({ mode: "cloud" }, { remote115 }), true);
    assert.equal(savesTo115({ mode: "fixed" }, { remote115 }), false);
    assert.equal(savesTo115({ mode: "ask" }, { remote115 }), false);
  }
});

test("手输片名无视频时，在线字幕单选与多选都启用本地内容去重", async () => {
  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const entry = name => {
    const start = source.indexOf("async function " + name + "(");
    assert.ok(start >= 0);
    return source.slice(start, source.indexOf("\n}", start) + 2);
  };
  const saved = [];
  const result = { id: "a", source: "yify", fileName: "example.srt" };
  const button = { getAttribute: () => "false" };
  const noop = () => {};
  const context = {
    URLSearchParams, logger: { info: noop, error: assert.fail },
    state: { results: [result], selectedId: "a", downloadUrl: "/api/download?id=a", downloadFileName: result.fileName },
    nodes: { downloadButton: button, batchDownloadButton: button, language: { value: "en" }, resultSummary: {} },
    window: { subtitleFinder: { saveSubtitle: async payload => {
      saved.push(payload);
      return { saved: true, duplicate: saved.length > 1, fileName: result.fileName };
    } } },
    selectedDownloads: () => [result], localDownloadVideo: () => null, buildPreferredSubtitleBaseName: () => "",
    absoluteApiUrl: path => path, appliedOffsets: new Map(), isLibrary: () => false,
    requireDownloadTarget: async () => ({ downloadDir: "chosen" }),
    setDownloadButtonSaving: noop, setStatus: noop, showPreviewFeedback: noop, recordLocalSave: noop,
  };
  await runInNewContext(entry("downloadSubtitle") + "\n" + entry("downloadSelectedSubtitles") +
    "\n(async()=>{ await downloadSubtitle(); await downloadSelectedSubtitles(); })()", context);
  assert.deepEqual(saved.map(item => item.version), [1, 1]);
  assert.match(context.nodes.resultSummary.textContent, /已存在 1 个/);
});
import path from "node:path";
import os from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { Drive115, decodeDriveEntry } from "../lib/drive115.mjs";
import { driveVault, mobileStorage } from "../lib/drive115-vault.mjs";
import { fingerprintRanges } from "../lib/drive115-read.mjs";
import { consensus, sampleServer } from "../electron/cloud-sync.mjs";

test("仅排除确认空的 115 文件，缺失大小不等于空文件", async () => {
  const drive = new Drive115();
  drive.session = { id: "1" };
  const row = { fid: "12", cid: "13", n: "Film.srt" };
  drive.list = async () => ({ total: 3, offset: 0, nextOffset: null, entries: [
    decodeDriveEntry({ fid: "11", cid: "13", n: "Film.mp4" }),
    decodeDriveEntry(row),
    decodeDriveEntry({ ...row, fid: "14", s: "0", n: "Film.zh.srt" }),
  ] });
  const result = await drive.scanFolder("13", []);
  assert.deepEqual(result.files[0].existingSubtitles, ["Film.srt"]);
});

test("加密记住、重启核对、断网保留、清除登录以及临时登录", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "finder-vault-"));
  const key = randomBytes(32);
  const open = () => {
    const channel = new EventEmitter();
    const storage = mobileStorage(channel);
    assert.equal(storage.isEncryptionAvailable(), false);
    channel.emit("subtitle-finder:vault", key.toString("base64"));
    return driveVault(directory, storage);
  };
  const fixture = "UID=123_A1_7; CID=fixture; SEID=fixture-only";
  const auth = async () => ({ ok: true, json: async () => ({ state: true, data: { user_id: "123" } }) });
  try {
    const first = new Drive115(auth, open());
    const result = await first.loginCookie(fixture, true);
    assert.equal(result.account.app, "web");
    assert.doesNotMatch(JSON.stringify(result), /fixture/);
    assert.ok(!(await readFile(path.join(directory, "drive115.bin"))).includes("fixture"));
    const offline = new Drive115(async () => { throw Error("offline"); }, open());
    assert.match((await offline.restore()).restoreError, /已保留登录/);
    const next = new Drive115(auth, open());
    assert.equal((await next.restore()).account.id, "123");
    await assert.rejects(next.loginCookie(fixture.replace("123", "222"), true), /核对失败/);
    assert.equal(next.status().account.id, "123");
    next.logout();
    assert.equal(open().read(), null);
    await next.loginCookie(fixture);
    assert.equal(open().read(), null);
    await assert.rejects(next.loginCookie(fixture + "\r\nx: y"), /格式无效/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("云端合并读取 64 KiB，两个指纹和独立按位置计算一致", async () => {
  const data = randomBytes(100001);
  let bytes = 0;
  const result = await fingerprintRanges({ size: data.length, read(start, length) {
    bytes += length;
    return data.subarray(start, start + length);
  }});
  assert.equal(bytes, 65536);
  const cid = createHash("sha1");
  for (const p of [0, 33333, data.length - 20480]) cid.update(data.subarray(p, p + 20480));
  assert.equal(result.thunderCid, cid.digest("hex").toUpperCase());
  assert.equal(result.shooterHash, [4096, 66667, 33333, data.length - 8192].map(p =>
    createHash("md5").update(data.subarray(p, p + 4096)).digest("hex")).join(";"));
});

test("在线校时拒绝分歧及单点，分段缓存和流量上限有效", async () => {
  assert.equal(consensus([-4.3, -5.76, -0.17]), null);
  assert.equal(consensus([1]), null);
  assert.equal(consensus([2.2, 2, 1.9]), 2);
  const job = { bytes: 0, abort: new AbortController() };
  const block = 2097152;
  const server = await sampleServer({ size: block * 2, read: async (_, n) => Buffer.alloc(n, 7) }, job, block);
  const request = async range => (await fetch(server.url, { headers: { range } })).arrayBuffer();
  try {
    assert.equal((await request("bytes=20-39")).byteLength, 20);
    assert.equal((await request("bytes=30-34")).byteLength, 5);
    await assert.rejects(request("bytes=2097152-"));
    assert.equal(job.bytes, block);
    assert.ok(job.limitReached);
  } finally { server.close(); }
});
