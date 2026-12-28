import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Drive115 } from "../lib/drive115.mjs";
import { DriveLibrary } from "../lib/drive115-library.mjs";

const session = { id: "10" };
const folder = { cid: "21", pid: "20", n: "nested" };
const file = (cid, fid, n) => ({ cid, fid: String(fid), n, s: 9900 });
const tree = { 20: [folder, file("20", 1, "SSIS-656.zh.srt"), file("20", 2, "cover.jpg")],
  21: [file("21", 3, "SSIS-656.en.ass"), file("21", 4, "SSIS-657.mp4")] };
function page(cid, offset, limit) {
  const path = [{ cid: "0", name: "/" }, { cid: "20", name: "collection" }];
  if (cid === "21") path.push({ cid, name: folder.n });
  return Response.json({ state: true, count: tree[cid].length, offset, path, data: tree[cid].slice(offset, offset + limit) });
}
const params = { query: "SSIS-656", videoFileName: "SSIS-656.mp4", automatic: true };
const command = (lib, op, id = "20") => lib.command({ op, id, accountId: session.id });

test("115 字幕库按页恢复、冷却共享、多目录重叠去重、跨账号和移除后失效", async () => {
  const calls = [], saved = new Map();
  const vault = key => ({ read: () => saved.get(key) || null, write: value => saved.set(key, value) });
  let fail = true;
  const drive = new Drive115(async address => {
    const { cid, offset } = Object.fromEntries(new URL(address).searchParams);
    calls.push([cid, offset]);
    if (offset === "2" && fail) return new Response("", { status: 405, headers: { "retry-after": "60" } });
    return page(cid, Number(offset), 2);
  }, null, { intervalMs: 0 });
  Object.assign(drive, { session, remembered: true });
  let lib = new DriveLibrary(drive, vault);
  assert.throws(() => command(lib, "refresh", "0"));
  command(lib, "refresh");
  await lib.state.job;
  assert.ok(lib.status().retryAt > Date.now());
  assert.equal(lib.status().count, 0);
  assert.equal(lib.status().draft.count, 1);
  lib = new DriveLibrary(drive, vault);
  assert.throws(() => command(lib, "resume"));
  assert.equal(calls.length, 2);
  drive.directory.waitUntil.clear();
  fail = false;
  command(lib, "resume");
  await lib.state.job;
  assert.deepEqual(calls, [["20", "0"], ["20", "2"], ["20", "2"], ["21", "0"]]);
  assert.equal(lib.status().count, 2);
  assert.equal(lib.search(params).length, 2);
  assert.equal(lib.search({ ...params, videoFileName: "SSIS-657.mp4" }).length, 0);
  command(lib, "refresh", "21");
  await lib.state.job;
  assert.equal(lib.search(params).length, 2);
  const result = lib.search(params)[0];
  drive.session = { id: "11" };
  assert.equal(lib.status().count, 0);
  assert.throws(() => lib.assertResult(result));
  assert.throws(() => command(lib, "remove"));
  drive.session = session;
  assert.equal(lib.status().count, 2);
  fail = true;
  command(lib, "refresh");
  await lib.state.job;
  assert.equal(lib.search(params).length, 2);
  command(lib, "discard");
  command(lib, "remove");
  command(lib, "remove", "21");
  assert.throws(() => lib.assertResult(result));
  assert.equal(lib.status().count, 0);
});

test("115 独立检索、批量精确匹配、预览校时、转换下载、模拟同目录保存与缓存隔离", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "sf-drive-library-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  // 服务模块加载时会保存 fetch，先隔离外站请求，保留原始 fetch 访问本机 API。
  const request = globalThis.fetch;
  let thunderRequests = 0;
  t.mock.method(globalThis, "fetch", async address => {
    if (new URL(address).hostname !== "api-shoulei-ssl.xunlei.com") return new Response("{}", { status: 404 });
    thunderRequests++;
    return Response.json({ code: 0, result: "ok", data: [{ name: "SSIS-656.online.srt", url: "https://fixture.invalid/sub.srt", ext: "srt", languages: ["中文"] }] });
  });
  const { startServer } = await import("../server.mjs");
  const { server, url, drive115, library } = await startServer({ port: 0, dataDir,
    drive115Fetch: async address => page(new URL(address).searchParams.get("cid"), 0, 500) });
  t.after(() => new Promise(resolve => server.close(resolve)));
  drive115.session = session;
  const get = route => request(url + "/api/" + route);
  const post = (route, data) => request(url + "/api/drive115/" + route, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ accountId: session.id, ...data }) });
  const start = await post("library", { op: "refresh", id: "20" });
  assert.ok(start.ok);
  for (let i = 0; i < 80 && (await (await get("drive115/library")).json()).busy; i++) await new Promise(r => setTimeout(r, 20));
  const body = "1\n00:00:01,000 --> 00:00:03,000\n門牌是繁體中文\n";
  let reads = 0;
  t.mock.method(DriveLibrary.prototype, "read", async result => {
    reads++;
    return { buffer: Buffer.from(body), fileName: result.fileName, contentType: "" };
  });
  const search = await (await get("search?source=drive115&q=SSIS-656&batch=1&automatic=1&videoFileName=SSIS-656.mp4")).json();
  assert.equal(search.count, 2);
  assert.equal(reads, 0);
  const { id, source } = search.results.find(row => row.ext === "srt");
  assert.equal(source, "drive115");
  assert.ok((await request(url + "/api/settings", { method: "PUT", body: JSON.stringify({ settings: { minSubtitleSizeKb: 0 } }) })).ok);
  const args = "?id=" + id + "&convert=zh-CN&offset=500";
  const preview = await (await get("preview" + args)).json();
  assert.match(preview.text, /00:00:01,500/);
  assert.match(preview.text, /门/);
  assert.equal((await (await get("download" + args)).text()).trim(), preview.text.trim());
  const saves = [];
  drive115.save = async (video, payload, match, account, destination) => {
    saves.push({ video, payload, account, destination });
    return { saved: true };
  };
  const video = { id: "72", parentId: "71", name: "SSIS-656.mp4" };
  assert.ok((await post("save", { video, resultId: id, conversion: "zh-CN", offset: 500 })).ok);
  assert.equal(saves[0].video.parentId, "71");
  assert.ok(!saves[0].destination);
  assert.equal(saves[0].payload.buffer.toString(), preview.text);
  assert.equal(reads, 1);
  const directory = join(dataDir, "local");
  await mkdir(directory);
  await writeFile(join(directory, "SSIS-656.zh.srt"), body);
  await library.refresh({ add: [directory] });
  const mixed = async () => (await get("search?source=all&q=SSIS-656")).json();
  const results = (await mixed()).results;
  assert.ok(thunderRequests > 0);
  for (const name of ["local", "drive115", "thunder"]) assert.ok(results.some(row => row.source === name), name);
  assert.equal(new Set(results.map(row => row.id)).size, results.length);
  drive115.session = { id: "11" };
  const cached = await mixed();
  assert.ok(cached.cached && cached.results.some(row => row.source === "local"));
  assert.ok(!cached.results.some(row => row.source === "drive115"));
  assert.ok(!(await get("download" + args)).ok);
  assert.ok(!(await post("save", { video, resultId: id })).ok);
  assert.equal(saves.length, 1);
});

test("115 字幕库重叠目录采用最新快照，排队取消不读取正文，读取中取消不再申请下载", async () => {
  let requests = 0;
  const drive = new Drive115(async () => { requests++; throw new Error("意外网络读取"); }, null, { intervalMs: 0 });
  drive.session = session;
  const lib = new DriveLibrary(drive);
  const state = lib.current();
  const item = { id: "8", parentId: "21", name: "SSIS-656.zh.srt", size: 33000, folder: "nested" };
  state.roots = [{ id: "20", label: "first", files: [item] }];
  lib.publish(state);
  const old = lib.search(params)[0];
  state.roots.push({ id: "21", label: "nested", files: [{ ...item, folder: "", name: "SSIS-656.zh.ass" }] });
  lib.publish(state);
  assert.throws(() => lib.assertResult(old));
  const hits = lib.search(params);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].ext, "ass");
  let release;
  const busy = drive.directory.read("scan", 0, 1, () => new Promise(resolve => { release = resolve; }));
  const queued = new AbortController();
  const pending = lib.read(hits[0], queued.signal);
  queued.abort();
  release();
  await busy;
  await assert.rejects(pending);
  const running = new AbortController();
  drive.readFile = async (id, pick, signal) => {
    assert.equal(signal, running.signal);
    running.abort();
    return { ...item, name: hits[0].fileName, video: false, pickCode: "example" };
  };
  await assert.rejects(lib.read(hits[0], running.signal), /取消/);
  assert.equal(requests, 0);
});
