import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Drive115 } from "../lib/drive115.mjs";
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { mobileStorage, driveVault } from "../lib/drive115-vault.mjs";
import { startServer } from "../server.mjs";

const folder = id => ({ cid: String(id), pid: "0", n: `dir${id}` });
const file = (cid, fid, n) => ({ cid: String(cid), fid: String(fid), n });
const video = id => file(id, 10000 + id, `clip${id}.mp4`);
const response = (rows, offset, limit) => Response.json({ state: true, count: rows.length, offset, data: rows.slice(offset, offset + limit) });
const limitResponse = (status = 405) => new Response("private", { status, headers: { "retry-after": "12" } });
function fixture(rows, intercept, options = {}) {
  const calls = [];
  const fetcher = async (address, { signal }) => {
    const url = new URL(address);
    assert.equal(url.pathname, "/files");
    const { cid, offset, limit } = Object.fromEntries(url.searchParams);
    const call = { cid, offset: Number(offset), limit: Number(limit) };
    calls.push(call);
    return await intercept?.(call, signal) || response(rows(cid), call.offset, call.limit);
  };
  const drive = new Drive115(fetcher, null, { intervalMs: 0, ...options });
  drive.session = { id: "1", cookie: "private" };
  const info = () => drive.directory.status(drive.directory.scope("0", "", [], []));
  return { drive, calls, info, fetcher };
}

function tree(count, extras = 0) {
  return cid => cid === "0" ? Array.from({ length: count }, (_, i) => folder(i + 1)) :
    [video(Number(cid)), ...Array.from({ length: extras }, (_, i) => file(cid, 20000 + i, i ? "cover.jpg" : "movie.nfo"))];
}

test("300 个刮削目录按 500 项分页，只读目录 301 次，逐项核对原扫描顺序", async () => {
  const { drive, calls } = fixture(tree(300, 119));
  const { files } = await drive.scanFolder("0", []);
  assert.equal(calls.length, 301);
  assert.ok(calls.every(c => c.limit === 500 && c.offset === 0));
  assert.deepEqual(files.map(f => [f.id, f.parentId, f.existingSubtitles]),
    Array.from({ length: 300 }, (_, i) => [String(10300 - i), String(300 - i), []]));
});

test("1000 个小目录，分段接续不回扫已交付目录，冷跳范围与拼接一致", async () => {
  const { drive, calls, info } = fixture(tree(1000));
  const a = await drive.scanFolder("0", [], "", { end: 200 });
  const cursor = info();
  assert.equal(cursor.state, "next");
  assert.equal(cursor.videos, 200);
  assert.equal(calls.length, 203);
  const b = await drive.scanFolder("0", [], "", { start: 201, end: 250, resume: cursor.id });
  assert.equal(calls[203].cid, "800");
  assert.equal(calls.length, 254);
  const c = await drive.scanFolder("0", [], "", { start: 251, resume: info().id });
  assert.equal(calls.length, 1004);
  assert.equal(info(), null);
  assert.deepEqual([...a.files, ...b.files, ...c.files].map(f => f.id),
    Array.from({ length: 1000 }, (_, i) => String(11000 - i)));
  const cold = fixture(tree(1000));
  assert.deepEqual((await cold.drive.scanFolder("0", [], "", { start: 201, end: 250 })).files, b.files);
  assert.equal(cold.calls.length, 253);
});

test("第 405 次请求触发 405，整账号遵守 Retry-After，断点按范围、账号、根目录和排除规则隔离", async () => {
  const events = [];
  let i = 0;
  const { drive, calls, info } = fixture(tree(600), () => ++i === 405 ? limitResponse() : null, { onRead: e => events.push(e) });
  await assert.rejects(drive.scanFolder("0", []), e => e.httpStatus === 405 && e.progress.videos === 402);
  const c = info();
  assert.equal(c.state, "paused");
  assert.equal(c.directories, 403);
  assert.ok(c.retryAt > Date.now() + 10000);
  assert.doesNotMatch(JSON.stringify([events, c]), /private|clip|https:|\.mp4|cookie/i);
  const resume = { resume: c.id };
  await assert.rejects(drive.scanFolder("0", [], "", resume), /HTTP 405/);
  await assert.rejects(drive.browse("7"), /HTTP 405/);
  assert.equal(calls.length, 405);
  await assert.rejects(drive.scanFolder("0", [], "", { ...resume, start: 2 }), /断点/);
  await assert.rejects(drive.scanFolder("0", ["skip"], "", resume), /断点/);
  await assert.rejects(drive.scanFolder("0", [], "", { ...resume, videoExclusionRules: ["*.mp4"] }), /断点/);
  await assert.rejects(drive.scanFolder("7", [], "", resume), /断点/);
  drive.session = { id: "2" };
  assert.equal(info(), null);
  await assert.rejects(drive.scanFolder("0", [], "", resume), /断点/);
  drive.session = { id: "1" };
  drive.directory.waitUntil.clear();
  const { files } = await drive.scanFolder("0", [], "", resume);
  assert.equal(calls[405].cid, calls[404].cid);
  assert.equal(calls.length, 603);
  assert.equal(new Set(files.map(f => f.id)).size, 600);
});

test("短页按实收数量推进，429 恢复时重查边界，改名只重读受影响目录，末页字幕仍能匹配", async () => {
  let renamed = false;
  const rows = cid => cid === "0" ? [folder(1), folder(2)] : cid === "2" ? [video(2)] :
    [file(1, 11, "cover.jpg"), file(1, 12, renamed ? "New.mp4" : "Old.mp4"), file(1, 13, "New.srt")];
  const { drive, calls, info } = fixture(rows, ({ cid, offset }) => {
    if (cid === "1" && offset === 2 && !renamed) return limitResponse(429);
    return response(rows(cid), offset, 1);
  });
  await assert.rejects(drive.scanFolder("0", []), /HTTP 429/);
  const c = info();
  assert.deepEqual([c.page, c.directories, c.videos], [3, 2, 1]);
  assert.equal(calls.length, 6);
  renamed = true;
  drive.directory.waitUntil.clear();
  const { files } = await drive.scanFolder("0", [], "", { resume: c.id });
  assert.deepEqual(calls.slice(6).map(x => [x.cid, x.offset]), [["1", 1], ["1", 0], ["1", 1], ["1", 2]]);
  assert.deepEqual(files.map(x => [x.name, x.existingSubtitles]), [["clip2.mp4", []], ["New.mp4", ["New.srt"]]]);
});

test("不拼接重复页、变化的总数或已交付范围中改名的视频", async () => {
  const rows = [video(0), file(0, 8, "second.mp4")];
  for (const repeat of [true, false]) {
    const { drive } = fixture(() => rows, ({ offset }) =>
      Response.json({ offset, count: offset && !repeat ? 3 : 2, data: [rows[0]] }));
    await assert.rejects(drive.scanFolder("0", []), /分页重复|变化/);
  }
  const { drive, info } = fixture(() => rows);
  await drive.scanFolder("0", [], "", { end: 1 });
  rows[0].n = "renamed.mp4";
  await assert.rejects(drive.scanFolder("0", [], "", { start: 2, resume: info().id }), /重新扫描/);
});

test("只对明确的页长拒绝降级，临时网络错误最多补一次，403 不重试", async () => {
  const small = fixture(tree(2), c => c.limit === 500 ? Response.json({ error: "limit too large" }, { status: 400 }) : null);
  assert.equal((await small.drive.scanFolder("0", [])).files.length, 2);
  assert.deepEqual(small.calls.map(c => c.limit), [500, 100, 100, 100]);
  for (const status of [400, 403, 405, 429, 503]) {
    const { drive, calls } = fixture(tree(2), () => new Response("blocked", { status }));
    await assert.rejects(drive.scanFolder("0", []), new RegExp("HTTP " + status));
    assert.equal(calls.length, status === 503 ? 2 : 1);
  }
  let first = true;
  const reset = fixture(tree(1), () => {
    if (first) { first = false; throw Object.assign(Error("offline"), { code: "ECONNRESET" }); }
  });
  assert.equal((await reset.drive.scanFolder("0", [])).files.length, 1);
  assert.equal(reset.calls.length, 3);
});

test("目录网络错误保留断点，区分超时、连接中断和解析失败", async () => {
  for (const [code, message, attempts] of [["ETIMEDOUT", "115 目录读取超时", 2], ["ECONNRESET", "115 目录连接中断", 2], ["ENOTFOUND", "无法解析 115 服务器地址", 1]]) {
    const { drive, calls, info } = fixture(tree(1), () => { throw Object.assign(Error("private"), { code }); });
    await assert.rejects(drive.scanFolder("0", []), { message });
    assert.equal(calls.length, attempts);
    assert.equal(info().state, "paused");
    assert.equal(info().reason, message);
  }
});

test("浏览翻页不重读首屏，小目录扫描复用浏览页，刷新后重新取数，保存核查始终读取新列表", async () => {
  const { drive, calls } = fixture(cid => cid === "1" ? [video(1)] : Array.from({ length: 170 }, (_, i) => file(2, i + 10, "abc.jpg")));
  await drive.browse("2");
  await drive.browse("2", 100);
  await drive.browse("2");
  assert.deepEqual(calls.map(c => c.offset), [0, 100]);
  await drive.browse("1");
  await drive.scanFolder("1", []);
  assert.equal(calls.length, 3);
  await drive.browse("1", 0, "name-asc", { fresh: true });
  assert.equal(calls.length, 4);
  await drive.readSubtitleEntries("1", "clip1.srt", drive.session);
  assert.equal(calls.at(-1).limit, 1000);
});

test("浏览优先插队且串行，扫描与浏览共用起始间隔", async () => {
  const starts = [];
  let active = 0;
  const { drive, calls } = fixture(tree(2), async () => {
    starts.push(Date.now());
    assert.equal(++active, 1);
    await new Promise(resolve => setTimeout(resolve, 8));
    active--;
  }, { intervalMs: 50 });
  await Promise.all([drive.scanFolder("0", []), drive.browse("9")]);
  assert.deepEqual(calls.map(c => c.cid), ["0", "9", "2", "1"]);
  assert.ok(starts.slice(1).every((t, i) => t - starts[i] >= 47));
});


test("短页先过滤刮削文件，断点不含无关文件名，跨页重复的刮削项仍能检出", async () => {
  const rows = [video(0), file(0, 2, "private-cover.jpg"), file(0, 3, "private-movie.nfo"), file(0, 4, "clip0.sup")];
  const { drive } = fixture(() => rows, ({ offset }) => offset ? limitResponse() : response(rows, 0, 3));
  await assert.rejects(drive.scanFolder("0", []), /HTTP 405/);
  const [[checkpoint]] = drive.directory.scans.values();
  assert.deepEqual(checkpoint.current.ids, ["10000", "2", "3"]);
  assert.deepEqual(checkpoint.current.entries.map(entry => entry.name), ["clip0.mp4"]);
  assert.equal(checkpoint.position, 0);
  assert.doesNotMatch(JSON.stringify(checkpoint), /private|\.nfo|\.jpg/);
  const duplicate = fixture(() => rows, ({ offset }) => Response.json({ offset, count: 2, data: [rows[1]] }));
  await assert.rejects(duplicate.drive.scanFolder("0", []), /分页重复/);
  const normal = fixture(() => rows);
  assert.deepEqual((await normal.drive.scanFolder("0", [])).files[0].existingSubtitles, ["clip0.sup"]);
});

test("同账号加密断点跨服务重启恢复，独立于批次，临时登录不读写旧进度", async t => {
  const dir = await mkdtemp(join(tmpdir(), "sf-scan-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const channel = new EventEmitter();
  const storage = mobileStorage(channel);
  channel.emit("subtitle-finder:vault", randomBytes(32).toString("base64"));
  const checkpoint = key => driveVault(dir, storage, `drive115-scan-${key}.bin`);
  const first = fixture(tree(4), ({ cid }) => {
    if (cid === "2") throw Error("offline");
  }, { checkpoint });
  first.drive.remembered = true;
  await assert.rejects(first.drive.scanFolder("0", []), /网络/);
  const c = first.info();
  assert.equal(c.videos, 2);
  assert.equal(c.memoryOnly, false);
  const [name] = await readdir(dir);
  assert.match(name, /^drive115-scan-[0-9a-f]+\.bin$/);
  assert.ok(!(await readFile(join(dir, name))).includes("clip4.mp4"));
  const next = fixture(tree(4), null, { checkpoint });
  assert.equal(next.info(), null);
  next.drive.session = { id: "2" };
  next.drive.remembered = true;
  assert.equal(next.info(), null);
  next.drive.session = { id: "1" };
  assert.deepEqual(next.info(), c);
  const { files } = await next.drive.scanFolder("0", [], "", { resume: c.id });
  assert.deepEqual(files.map(f => f.id), ["10004", "10003", "10002", "10001"]);
  assert.deepEqual(next.calls.map(call => call.cid), ["2", "1"]);
  assert.deepEqual(await readdir(dir), []);
});

test("同一恢复请求可合并、取消，退出后迟到响应不能装回旧账号", async () => {
  for (const action of ["cancel-one", "cancel-all", "logout"]) {
    let finish, calls = 0;
    const vault = { available: () => true, read: () => "UID=123_A1_1; CID=fake; SEID=mock", write() {} };
    const drive = new Drive115(() => new Promise(resolve => { calls++; finish = resolve; }), vault);
    const a = new AbortController(), b = new AbortController();
    const first = drive.restore(a.signal), second = drive.restore(b.signal);
    assert.equal(calls, 1);
    a.abort();
    if (action === "cancel-all") b.abort();
    if (action === "logout") drive.logout();
    finish(Response.json({ state: true, data: { user_id: "123" } }));
    await first;
    const result = await second;
    assert.equal(Boolean(result.account), action === "cancel-one");
    assert.equal(Boolean(drive.session), action === "cancel-one");
  }
});

test("登录恢复失败分类并保留凭据，重试后核对账号", async () => {
  for (const reason of [401, 405, 429, 503, "vault", "mismatch", "未登录", "访问受限", "限流"]) {
    let down = true;
    const vault = {
      available: () => true,
      read() {
        if (down && reason === "vault") throw Error("设备安全存储尚未就绪");
        return "UID=123_A1_1; CID=fake; SEID=mock";
      },
      write: () => assert.fail("恢复不应重写或清除登录"),
    };
    const drive = new Drive115(async () => {
      if (down && typeof reason === "number") return new Response("", { status: reason });
      if (down && reason === "限流") return Response.json({ state: false, errno: 405, error: "请先登录" });
      if (down && reason !== "mismatch") return Response.json({ state: false, error: reason });
      return Response.json({ state: true, data: { user_id: down ? "888" : "123" } });
    }, vault);
    const result = await drive.restore();
    const expired = reason === 401 || reason === "mismatch" || reason === "未登录";
    assert.equal(result.canRetry, !expired);
    assert.match(result.restoreError, expired ? /重新登录/ : /已保留登录/);
    assert.equal(result.account, null);
    down = false;
    assert.equal((await drive.restore()).account.id, "123");
  }
});

test("本机 HTTP 扫描取消中断传输，进度轮询不增加 115 请求，保留上游状态与阶段", { timeout: 8000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "sf-http-scan-"));
  let begin, stop;
  const started = new Promise(resolve => { begin = resolve; });
  const stopped = new Promise(resolve => { stop = resolve; });
  let attempt = 0;
  const { calls, fetcher } = fixture(tree(2), ({ cid }, signal) => {
    if (cid !== "1") return;
    if (attempt++) return limitResponse(429);
    return new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => { stop(); reject(Error("canceled")); }, { once: true });
      begin();
    });
  });
  const { server, url, drive115 } = await startServer({ port: 0, dataDir, drive115Fetch: fetcher });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  drive115.session = { id: "1" };
  const get = (action, options) => fetch(url + "/api/drive115/" + action, options);
  const progress = async () => (await (await get("scan-status?parentId=0")).json()).progress;
  const controller = new AbortController();
  const job = get("scan?parentId=0", { signal: controller.signal });
  await started;
  const mid = await progress();
  assert.equal(mid.state, "running");
  assert.equal(mid.videos, 1);
  assert.equal(calls.length, 3);
  controller.abort();
  await assert.rejects(job, { name: "AbortError" });
  await stopped;
  const paused = await progress();
  assert.equal(paused.state, "paused");
  const retry = await get("scan?parentId=0&resume=" + paused.id);
  assert.equal(retry.status, 429);
  const body = await retry.json();
  assert.equal(body.upstreamStatus, 429);
  assert.equal(body.stage, "scan");
  assert.equal(body.progress.videos, 1);
  assert.doesNotMatch(JSON.stringify(body), /private|clip2|https/);
  assert.equal(calls.length, 4);
});


test("分段复查首尾边界，不用旧首屏覆盖先前视频的改名", async () => {
  const rows = [video(0), file(0, 11, "second.mp4"), file(0, 12, "third.mp4")];
  const { drive, info } = fixture(() => rows, ({ offset }) => response(rows, offset, 1));
  await drive.scanFolder("0", [], "", { end: 1 });
  rows[0].n = "changed.mp4";
  await assert.rejects(drive.scanFolder("0", [], "", { start: 2, resume: info().id }), /重新扫描/);
  assert.equal(info(), null);
});

test("等待期跨重启约束同账号其他目录，503 携带 Retry-After 时也不自动重放", async () => {
  const saved = new Map();
  const options = { checkpoint: key => ({ read: () => saved.get(key) || null, write: data => saved.set(key, data) }) };
  const first = fixture(tree(1), () => limitResponse(503), options);
  first.drive.remembered = true;
  await assert.rejects(first.drive.scanFolder("0", []), /HTTP 503/);
  assert.equal(first.calls.length, 1);
  const second = fixture(tree(1), null, options);
  second.drive.remembered = true;
  await assert.rejects(second.drive.browse("9"), e => e.httpStatus === 503 && e.retryAt > Date.now());
  assert.equal(second.calls.length, 0);
  second.drive.session = { id: "2" };
  assert.equal((await second.drive.browse("9")).total, 1);
});

test("扫描复用同序浏览的连续页，刷新和切换目录后仍按真实偏移获取剩余页", async () => {
  const rows = Array.from({ length: 221 }, (_, i) => file(1, i + 1, "doc.nfo"));
  rows[0] = file(1, 1, "Feature.mp4");
  rows[220] = file(1, 221, "Feature.srt");
  const { drive, calls } = fixture(() => rows);
  await drive.browse("1");
  await drive.browse("1", 100);
  const scan = await drive.scanFolder("1", []);
  assert.deepEqual(calls.map(c => [c.offset, c.limit]), [[0, 100], [100, 100], [200, 500]]);
  assert.deepEqual(scan.files[0].existingSubtitles, ["Feature.srt"]);
});

test("HTTP 200 的业务限流不降页长，取消和切换账号不会留下旧结果", async () => {
  const rejected = fixture(tree(2), () => Response.json({ state: false, errno: 405, msg: "limit too large" }));
  await assert.rejects(rejected.drive.scanFolder("0", []), e => e.httpStatus === 405);
  assert.equal(rejected.calls.length, 1);
  let release;
  const paused = fixture(tree(2), () => new Promise(resolve => { release = resolve; }));
  const job = paused.drive.scanFolder("0", []);
  paused.drive.logout();
  paused.drive.session = { id: "2" };
  release(null);
  await assert.rejects(job, /登录已变更/);
  assert.equal(paused.info(), null);
  assert.equal(paused.calls.length, 1);
});


test("同目录不同范围的进度互不覆盖，恢复后只清除已完成范围", async () => {
  let offline = true;
  const { drive, info } = fixture(tree(6), ({ cid }) => {
    if (offline && cid === "5") throw Error("offline");
  });
  await assert.rejects(drive.scanFolder("0", [], "", { end: 2 }), /网络/);
  const first = info();
  await assert.rejects(drive.scanFolder("0", [], "", { start: 3, end: 4 }), /网络/);
  const second = info();
  assert.deepEqual(second.ranges.map(item => [item.start, item.end]), [[3, 4], [1, 2]]);
  offline = false;
  const a = await drive.scanFolder("0", [], "", { end: 2, resume: first.id });
  assert.deepEqual(a.files.map(f => f.id), ["10006", "10005"]);
  const b = await drive.scanFolder("0", [], "", { start: 3, end: 4, resume: second.id });
  assert.deepEqual(b.files.map(f => f.id), ["10004", "10003"]);
  await drive.scanFolder("0", [], "", { start: 5, resume: second.id });
  assert.equal(info().id, first.id);
});

test("持续扫描跨过本机 HTTP 空闲超时仍交付完整结果", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "scan-idle-"));
  const { fetcher, calls } = fixture(tree(1));
  const { server, url, drive115 } = await startServer({ port: 0, dataDir, drive115Fetch: fetcher });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  // 缩短 Android Node 12 默认的 120 秒，第二页一定晚于空闲期限。
  server.timeout = 100;
  drive115.session = { id: "1" };
  const result = await fetch(url + "/api/drive115/scan?parentId=0");
  assert.equal(result.status, 200);
  assert.equal((await result.json()).files.length, 1);
  assert.equal(calls.length, 2);
  assert.equal(server.timeout, 100);
});
