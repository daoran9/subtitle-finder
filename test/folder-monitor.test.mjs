import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rename, rm, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FolderMonitor, monitorState, monitorMinutes, monitorWait, reconcile, STABLE_MS, observeMonitorVisibility } from "../public/folder-monitor.js";
import { listMonitorVideos } from "../electron/folder-monitor.mjs";
import { startServer } from "../server.mjs";
import { Drive115 } from "../lib/drive115.mjs";

const file = { name: "clip.mp4", key: "k", path: "clip.mp4", bytes: 8, modified: 1 };
function fixture(overrides = {}, config = {}) {
  const ctx = { videos: [], searches: 0, saves: 0 };
  ctx.actions = {
    available: () => true,
    persist: async value => { ctx.disk = structuredClone(value); },
    scan: async () => ctx.videos,
    search: async () => { ctx.searches++; return {}; },
    save: async () => { ctx.saves++; return { saved: true }; },
    ...overrides,
  };
  ctx.worker = new FolderMonitor(monitorState(config), ctx.actions);
  ctx.prepare = async () => {
    await ctx.worker.run(1);
    ctx.videos = [file];
    await ctx.worker.run(10);
  };
  return ctx;
}

test("非空文件连续稳定 15 秒才保存，重复事件、删除和重启不重复写", async () => {
  const ctx = fixture();
  await ctx.prepare();
  for (const [time, bytes] of [[20000, 0], [40000, 3], [54000, 4], [68999, 4]]) {
    ctx.videos = [{ ...file, bytes }];
    await ctx.worker.run(time);
  }
  assert.equal(ctx.saves, 0);
  await ctx.worker.run(69000);
  const restarted = new FolderMonitor(ctx.disk, ctx.actions);
  ctx.videos = [];
  await restarted.run(70000);
  ctx.videos = [{ ...file, bytes: 4, name: "new.mp4" }];
  await restarted.run(100000);
  await restarted.run(120000);
  assert.deepEqual([ctx.searches, ctx.saves], [1, 1]);
});

test("Windows 真实临时树递归、同目录字幕匹配、跨子目录改名不补历史", async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "sf-watch-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = { directory, rules: {} };
  await mkdir(join(directory, "new"));
  await writeFile(join(directory, "clip.mp4"), "test");
  await writeFile(join(directory, "clip.srt"), "srt");
  await writeFile(join(directory, "clip.mp4.tmp"), "tmp");
  const rows = await listMonitorVideos(config);
  assert.deepEqual(rows.map(row => row.existingSubtitles), [["clip.srt"]]);
  const state = monitorState(config);
  reconcile(state, rows, 1);
  await rename(rows[0].path, join(directory, "new", "renamed.mp4"));
  reconcile(state, await listMonitorVideos(config), 20000);
  assert.deepEqual(state.entries.map(item => item.status), ["baseline"]);
  await assert.rejects(listMonitorVideos(config, tmpdir()), /已移动/);
});

test("Android 文档标识随移动改变时只合并唯一大小与时间组合", () => {
  const state = monitorState({ directory: "content://tree" });
  reconcile(state, [file], 1);
  reconcile(state, [{ ...file, key: "moved" }], 2);
  assert.deepEqual(state.entries.map(item => item.status), ["baseline"]);
  reconcile(state, [file, { ...file, key: "also" }], 3);
  assert.equal(state.entries.filter(item => item.status === "waiting").length, 2);
});

test("保存前视频被移动、改变、移除或已补字幕，放弃本次写入", async () => {
  for (const fresh of [[], [{ ...file, modified: 2 }], [{ ...file, parentId: "2" }], [{ ...file, hasExternalSubtitle: true }]]) {
    const ctx = fixture({ scan: async video => video ? fresh : ctx.videos });
    await ctx.prepare();
    await ctx.worker.run(20000);
    assert.deepEqual([ctx.searches, ctx.saves], [1, 0]);
  }
});

test("离线重启及未匹配按不同时间重试，手动任务优先", async () => {
  let online = false, busy = false;
  const ctx = fixture({ available: () => !busy, search: async () => {
    ctx.searches++;
    if (!online) throw Error("offline");
    return ctx.searches > 2 ? {} : null;
  } });
  await ctx.prepare();
  await ctx.worker.run(20000);
  online = true;
  const worker = new FolderMonitor(ctx.disk, ctx.actions);
  await worker.run(610000);
  assert.equal(ctx.searches, 1);
  await worker.run(620000);
  assert.equal(ctx.disk.entries[0].status, "unmatched");
  await worker.run(630000);
  busy = true;
  await worker.run(23000000);
  assert.equal(ctx.searches, 2);
  busy = false;
  await worker.run(23000001);
  assert.equal(ctx.saves, 1);
});

test("扫描中暂停落盘，完整清单保持不变", async () => {
  const ctx = fixture();
  await ctx.prepare();
  ctx.actions.scan = async () => { ctx.worker.pause(); return []; };
  await ctx.worker.run(30000);
  assert.equal(ctx.disk.enabled, false);
  assert.equal(ctx.disk.entries.length, 1);
});

test("监测保存前失败允许重试，重启保留来源组合与待办", async () => {
  const sourceSnapshot = { name: "指定来源", source: "group:local,thunder" };
  const ctx = fixture({ save: async () => { throw Object.assign(Error("未提交"), { notSubmitted: true }); } }, { sourceSnapshot });
  await ctx.prepare();
  await ctx.worker.run(20000);
  assert.equal(ctx.disk.entries[0].status, "retry");
  assert.equal(ctx.disk.enabled, true);
  ctx.actions.save = async () => ({ saved: true });
  await new FolderMonitor(ctx.disk, ctx.actions).run(800000);
  assert.deepEqual(ctx.disk.config.sourceSnapshot, sourceSnapshot);
  assert.equal(ctx.disk.entries[0].status, "saved");
  assert.equal(ctx.disk.saved, 1);
});

test("写后响应丢失、写入时崩溃均暂停，重启不重发", async () => {
  let writing;
  const ctx = fixture({ save: async () => {
    writing = ctx.disk;
    ctx.saves++;
    throw Error("connection lost");
  } });
  await ctx.prepare();
  await ctx.worker.run(20000);
  assert.equal(writing.entries[0].status, "writing");
  assert.equal(ctx.disk.enabled, false);
  await new FolderMonitor(writing, ctx.actions).run(800000);
  assert.equal(ctx.disk.entries[0].status, "unknown");
  assert.equal(ctx.saves, 1);
});

const root = { id: "7", name: "root", parentId: "0", accountId: "123" };
test("115 使用真实列表解析，逐层核对账号、目录与已有字幕，只向模拟服务发列表请求", async () => {
  const calls = [];
  const drive = new Drive115(async address => {
    const url = new URL(address);
    assert.equal(url.pathname, "/files");
    const cid = url.searchParams.get("cid");
    calls.push(cid);
    const path = [{ cid: "0", name: "/" }, { cid: "7", name: "root" }];
    if (cid !== "7") path.push({ cid, name: "sub" });
    const data = cid === "7" ? [{ cid: "8", pid: cid, n: "sub" }] :
      ["clip.mp4", "clip.srt", "cover.jpg"].map((n, i) => ({ cid, n, fid: String(i + 100), s: 1024 }));
    return Response.json({ state: true, count: data.length, offset: 0, path, data });
  }, null, { intervalMs: 0 });
  drive.session = { id: "123", cookie: "test" };
  const list = (target = root, parent) => drive.directory.monitor(target, {}, parent);
  await assert.rejects(list({ ...root, accountId: "different" }), /账号/);
  const rows = await list();
  assert.deepEqual(rows.map(row => row.existingSubtitles), [["clip.srt"]]);
  assert.equal((await list(root, "8"))[0].bytes, 1024);
  await assert.rejects(list({ ...root, name: "renamed" }), /更名/);
  assert.deepEqual(calls, ["7", "8", "8", "7"]);
});

test("115 超过 20 页或遭遇 405 暂停，不用不完整结果覆盖历史", async () => {
  for (const limited of [false, true]) {
    const drive = new Drive115(async () => new Response("", { status: 405 }), null, { intervalMs: 0 });
    drive.session = { id: "123", cookie: "test" };
    let count = 0;
    if (!limited) drive.directory.page = async () => ({
      path: [{ id: "0" }, root], entries: [], nextOffset: ++count, total: 10000,
    });
    const ctx = fixture({}, { cloud: true });
    await ctx.prepare();
    ctx.actions.scan = () => drive.directory.monitor(root, {});
    await ctx.worker.run(20000);
    assert.equal(ctx.disk.enabled, false);
    assert.equal(ctx.disk.entries.length, 1);
    if (!limited) assert.equal(count, 20);
    else assert.match(ctx.disk.message, /405|频繁|限制/);
  }
});

test("首项来源长期失败不阻塞其余新增视频", async () => {
  const ctx = fixture({ search: async video => {
    if (video.key === file.key) throw Error("offline");
    return {};
  } });
  await ctx.worker.run(1);
  ctx.videos = [file, { ...file, key: "second", name: "second.mp4" }];
  await ctx.worker.run(2);
  await ctx.worker.run(20000);
  await ctx.worker.run(700000);
  assert.equal(ctx.saves, 1);
  assert.deepEqual(ctx.disk.entries.map(item => item.status), ["retry", "saved"]);
});

test("115 监测跨重启恢复登录，断网保留基线，恢复后发现新增，限流不再轮询", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "sf-watch-http-"));
  const calls = [];
  let stage = "offline";
  const { server, url, drive115 } = await startServer({ port: 0, dataDir, drive115Fetch: async address => {
    const { hostname, pathname } = new URL(address);
    calls.push(hostname);
    if (stage === "offline") throw Error("offline");
    if (hostname === "my.115.com") return Response.json({ state: true, data: { user_id: "123" } });
    assert.equal(pathname, "/files");
    if (stage === "rate") return new Response("", { status: 405 });
    if (stage === "timeout") return new Response("", { status: 504 });
    return Response.json({ state: true, count: 1, offset: 0, path: [{ cid: "0", name: "/" }, { cid: "7", name: "root" }],
      data: [{ cid: "7", fid: "9", n: "clip.mp4", s: 8 }] });
  } });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  drive115.directory.intervalMs = 0;
  drive115.vault = { available: () => true, read: () => "UID=123_A1_1; CID=fake; SEID=mock", write: () => assert.fail() };
  const ctx = fixture({}, { cloud: true });
  await ctx.worker.run(1);
  ctx.actions.scan = async () => {
    const response = await fetch(url + "/api/drive115/monitor", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ root, rules: {} }) });
    const data = await response.json();
    if (!response.ok) throw Object.assign(Error(data.error), data);
    return data.files;
  };
  const worker = new FolderMonitor(ctx.disk, ctx.actions);
  await worker.run(2000);
  assert.equal(ctx.disk.enabled, true);
  assert.equal(ctx.disk.lastScan, 1);
  stage = "back";
  await worker.run(3000);
  assert.equal(ctx.disk.entries[0].status, "waiting");
  stage = "timeout";
  await worker.run(20000);
  assert.equal(ctx.disk.enabled, true);
  assert.equal(ctx.disk.lastScan, 3000);
  stage = "rate";
  await worker.run(40000);
  assert.equal(ctx.disk.enabled, false);
  await worker.run(90000);
  assert.equal(calls.length, 5);
  assert.equal(ctx.saves, 0);
});

test("Android WebView 可见性固定、双事件乱序与重复通知均只恢复一次", () => {
  const page = new EventTarget();
  const changes = [];
  const visible = observeMonitorVisibility(page, true, value => changes.push(value));
  const send = type => page.dispatchEvent(new Event(type));
  send("pause");
  assert.equal(visible(), false);
  send("resume");
  send("resume");
  assert.equal(visible(), true);
  send("pause");
  page.hidden = true;
  send("visibilitychange");
  send("resume");
  assert.equal(visible(), false);
  page.hidden = false;
  send("visibilitychange");
  page.hidden = true;
  send("visibilitychange");
  send("pause");
  page.hidden = false;
  send("visibilitychange");
  assert.equal(visible(), false);
  send("resume");
  assert.deepEqual(changes, [false, true, false, true, false, true]);
});

test("Windows 不响应 Android 生命周期事件，仍按页面可见性恢复", () => {
  const page = new EventTarget();
  const changes = [];
  const visible = observeMonitorVisibility(page, false, state => changes.push(state));
  page.dispatchEvent(new Event("pause"));
  assert.equal(visible(), true);
  page.hidden = true;
  page.dispatchEvent(new Event("visibilitychange"));
  page.hidden = false;
  page.dispatchEvent(new Event("visibilitychange"));
  assert.deepEqual(changes, [false, true]);
});

test("复查间隔按视频目录和平台恢复，保留稳定检查与失败退避", () => {
  const record = monitorState({ driveLibrary: "test" });
  record.lastScan = 1000000;
  const now = record.lastScan + 30000;
  assert.equal(monitorWait(record, "android", now), 870000);
  assert.equal(monitorWait(record, "win32", now), 570000);
  record.config.intervalMinutes = 1;
  for (const platform of ["android", "win32"]) {
    assert.equal(monitorWait(JSON.parse(JSON.stringify(record)), platform, now), 30000);
    assert.equal(monitorWait(record, platform, now + 30000), 1000);
    assert.equal(monitorWait(record, platform, now, 1500), 1500);
  }
  record.config.cloud = true;
  assert.equal(monitorWait(record, "android", now), 1770000);
  record.config.intervalMinutes = 60;
  assert.equal(monitorWait(record, "win32", now), 3570000);
  record.entries.push({ status: "waiting", bytes: 1 });
  assert.equal(monitorWait(record, "android", now), 90000);
  record.lastFailure = now;
  assert.equal(monitorWait(record, "android", now, 1000), 3600000);
  assert.equal(monitorMinutes({ intervalMinutes: 1441 }), 1440);
  assert.equal(monitorMinutes({ intervalMinutes: 0 }), 1);
});
