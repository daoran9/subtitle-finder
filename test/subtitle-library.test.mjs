import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile, readFile, rename, rm, symlink, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SubtitleLibrary, mobileSubtitleLibrary, shiftLocalSubtitle } from "../lib/subtitle-library.mjs";


const body = "1\n00:00:01,000 --> 00:00:03,000\n門牌是繁體中文\n";
async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-library-"));
  const root = path.join(dir, "root");
  const nested = path.join(root, "Daria");
  const second = path.join(dir, "second");
  const dataDir = path.join(dir, "data");
  await mkdir(nested, { recursive: true });
  await mkdir(second);
  await mkdir(dataDir);
  const file = path.join(root, "SSIS-656.zh.srt");
  await writeFile(file, body);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, dataDir, root, nested, second, file };
}

test("多根、重叠、番号、季集、分段和失效文件", async t => {
  const { dataDir, root, nested, second, file } = await fixture(t);
  const lib = await new SubtitleLibrary(dataDir).open();
  t.after(() => lib.close());
  for (const name of ["SSIS-656.zh.srt", "SSIS-657.srt", "Movie.CD2.ass", "Movie.CD1.srt", "Movie.2023.srt", "poster.jpg"]) {
    await writeFile(path.join(second, name), body);
  }
  for (const name of ["S01E01.srt", "S01E02.srt", "S02E01.srt"]) await writeFile(path.join(nested, name), body);
  const status = await lib.refresh({ add: [root, nested, second, second] });
  assert.equal(status.roots.length, 3);
  assert.equal(status.count, 9);
  const find = (query, automatic = true) => lib.search({ query, automatic });
  assert.equal(find("SSIS-656").length, 2);
  assert.equal(find("ssis656").length, 2);
  await writeFile(path.join(second, "SSIS-656 SSIS-657.srt"), body);
  await lib.refresh();
  assert.equal(find("SSIS-656").length, 2);
  assert.equal(find("SSIS-656", false).filter(r => r.manualOnly).length, 1);
  assert.equal(find("SSIS-65").length, 0);
  assert.equal(find("Daria S01E01")[0].fileName, "S01E01.srt");
  assert.equal(find("Daria S01E01").length, 1);
  assert.deepEqual(find("Movie.CD1.mp4").map(r => r.fileName), ["Movie.CD1.srt"]);
  assert.equal(find("Movie.2022").length, 0);
  assert.equal(find("Mov", false).every(r => r.manualOnly), true);
  assert.equal(find("Mov").length, 0);
  const original = find("SSIS-656")[0];
  assert.equal((await lib.read(original)).buffer.toString(), body);
  await writeFile(file, body + "changed");
  await assert.rejects(lib.read(original), /刷新/);
  await lib.refresh();
  assert.notEqual(find("SSIS-656")[0].localRevision, original.localRevision);
  await rename(file, path.join(root, "SSIS-123.srt"));
  await lib.refresh();
  assert.equal(find("SSIS-123").length, 1);
  await lib.refresh({ remove: status.roots[0].id });
  assert.equal(find("SSIS-123").length, 0);
  assert.equal(await readFile(path.join(root, "SSIS-123.srt"), "utf8"), body + "changed");
  lib.close();
  const restored = await new SubtitleLibrary(dataDir).open();
  await restored.queue;
  restored.close();
  assert.equal(restored.search({ query: "SSIS-656" }).length, 2);
  assert.equal(restored.search({ query: "SSIS-656", automatic: true }).length, 1);
});

test("相同季集文件名须核对剧名，多个番号不能自动保存", async t => {
  const { root, nested, second, dataDir } = await fixture(t);
  const lib = await new SubtitleLibrary(dataDir).open();
  t.after(() => lib.close());
  const another = path.join(second, "Futurama");
  await mkdir(another);
  for (const dir of [nested, another]) await writeFile(path.join(dir, "S01E01.srt"), body);
  await writeFile(path.join(root, "SSIS-656.SSIS-657.srt"), body);
  await lib.refresh({ add: [root, another] });
  const search = query => lib.search({ query, videoFileName: "S01E01.mkv", automatic: true });
  assert.equal(search("Daria S01E01").length, 1);
  assert.match(search("Daria S01E01")[0].extra, /Daria/);
  assert.equal(search("Futurama S01E01").length, 1);
  assert.match(search("Futurama S01E01")[0].extra, /Futurama/);
  assert.equal(search("S01E01").length, 0);
  for (const videoFileName of ["01.mkv", "EP01.mp4", "01 - Esteemsters.mkv"]) {
    const hits = lib.search({ query: "Daria S01E01", videoFileName, automatic: true });
    assert.equal(hits.length, 1);
    assert.match(hits[0].extra, /Daria/);
  }
  assert.equal(lib.search({ query: "Daria S01E01", videoFileName: "02.mkv", automatic: true }).length, 0);
  assert.equal(lib.search({ query: "SSIS-656", automatic: true }).length, 1);
});

test("目录链接不越界，失效目录不返回旧候选", async t => {
  const { root, second, dataDir } = await fixture(t);
  const lib = await new SubtitleLibrary(dataDir).open();
  t.after(() => lib.close());
  await writeFile(path.join(second, "Secret.srt"), body);
  await symlink(second, path.join(root, "redirect"), "junction");
  assert.equal((await lib.refresh({ add: [root] })).count, 1);
  lib.close();
  await rename(root, root + "-offline");
  const status = await lib.refresh();
  assert.ok(status.errors.length);
  assert.equal(lib.search({ query: "SSIS-656" }).length, 0);
});

test("本地独立搜索、20 KB、转换、偏移、保存回读与综合缓存隔离", async t => {
  const { root, file, second, dataDir } = await fixture(t);
  const request = globalThis.fetch;
  let online = 0;
  t.mock.method(globalThis, "fetch", async url => {
    online++;
    if (new URL(url).hostname === "api-shoulei-ssl.xunlei.com") {
      return Response.json({ code: 0, result: "ok", data: [{ name: "SSIS-656.online.srt",
        url: "https://fixture.invalid/sub.srt", ext: "srt", languages: ["中文"] }] });
    }
    return new Response("{}", { status: 404 });
  });
  const { startServer } = await import("../server.mjs");
  const { server, url, library, drive115 } = await startServer({ port: 0, dataDir });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const get = route => request(url + route);
  const search = async source => (await get("/api/search?q=SSIS-656&source=" + source)).json();
  await library.refresh({ add: [root] });
  const result = await search("local");
  assert.equal(result.count, 1);
  const corrected = await get("/api/search?source=local&q=SSIS-656&videoFileName=SSIS-657.mp4&manualQuery=1");
  assert.equal((await corrected.json()).count, 1);
  assert.ok(!JSON.stringify(result).includes(path.basename(path.dirname(root))));
  const id = result.results[0].id;
  assert.equal((await request(url + "/api/search?q=x&source=local", { headers: { origin: "https://foreign.invalid" } })).status, 403);
  assert.ok((await (await get("/api/validate?id=" + id)).json()).tooSmall);
  await request(url + "/api/settings", { method: "PUT", body: JSON.stringify({ settings: { minSubtitleSizeKb: 0, customDictionary: "门=門牌" } }) });
  const params = "?id=" + id + "&convert=zh-CN&offset=500";
  const preview = await (await get("/api/preview" + params)).json();
  assert.match(preview.text, /00:00:01,500/);
  assert.match(preview.text, /门/);
  assert.equal((await (await get("/api/download" + params)).text()).trim(), preview.text.trim());
  assert.equal(await readFile(file, "utf8"), body);
  const writes = [];
  drive115.save = async (video, payload, match, account, destination) => {
    writes.push({ video, payload, account, destination });
    return { saved: true };
  };
  const save115 = () => request(url + "/api/drive115/save", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ resultId: id, accountId: "123", destination: { id: "7", accountId: "123" },
      offset: 500, conversion: "zh-CN" }),
  });
  assert.equal((await save115()).status, 200);
  assert.equal(writes[0].destination.id, "7");
  assert.equal(writes[0].payload.buffer.toString(), preview.text);
  assert.equal(online, 0);
  const mixed = await search("all");
  assert.ok(mixed.results.some(r => r.source === "local"));
  assert.ok(mixed.results.some(r => r.source === "thunder"));
  assert.ok(online);
  await writeFile(path.join(second,"SSIS-656.zh.srt"), body);
  await library.refresh({ add: [second] });
  const again = await search("all");
  assert.equal(again.cached, true);
  assert.equal(new Set(again.results.filter(r => r.source === "local").map(r => r.id)).size, 2);
  await rename(file, file + ".old");
  assert.equal((await get("/api/download" + params)).status, 422);
  assert.equal((await save115()).status, 400);
  assert.equal(writes.length, 1);
  assert.deepEqual((await readdir(second)), ["SSIS-656.zh.srt"]);
});

test("Android 分块传输与撤权不复用旧正文", async t => {
  const { dataDir } = await fixture(t);
  const channel = new EventEmitter();
  const manifest = { roots: [{ id: "root", label: "目录" }], rows: [
    { key: "doc", name: "Foo.srt", folder: "", root: "root", size: 0, revision: "rev" }] };
  let revoked = false;
  let text = body;
  channel.send = (name, { token, key, revision }) => {
    if (key) assert.equal(revision, "rev");
    const bytes = Buffer.from(key ? text : JSON.stringify(manifest));
    const send = (part, last) => channel.emit("subtitle-finder:library-data", token, part.toString("base64"), last);
    send(bytes.subarray(0, 5), "");
    send(bytes.subarray(5), revoked ? "error" : "ok");
  };
  const lib = await new SubtitleLibrary(dataDir, mobileSubtitleLibrary(channel)).open();
  await lib.refresh();
  const result = lib.search({ query: "Foo" })[0];
  assert.equal((await lib.read(result)).buffer.toString(), body);
  text = body.replace("門", "人");
  await assert.rejects(lib.read(result), /刷新/);
  await lib.refresh();
  const next = lib.search({ query: "Foo" })[0];
  assert.notEqual(next.localRevision, result.localRevision);
  assert.equal((await lib.read(next)).buffer.toString(), text);
  revoked = true;
  await assert.rejects(lib.read(next), /刷新/);
  assert.ok((await lib.refresh()).errors.length);
});

test("手动偏移保留样式、换行，禁止负时间", () => {
  assert.match(shiftLocalSubtitle("Dialogue: 0,0:00:01.00,0:00:03.00,Default,你好", -500), /00:00:00.50,00:00:02.50,Default,你好/);
  assert.match(shiftLocalSubtitle("WEBVTT\r\n00:01.000 --> 00:02.000 align:start", 500), /00:00:01.500 --> 00:00:02.500 align:start/);
  assert.throws(() => shiftLocalSubtitle(body, -2000), /负时间/);
});

test("Windows 移入和移出带点号的整部剧目录会刷新本地候选", { skip: process.platform !== "win32" }, async t => {
  const { root, second, dataDir } = await fixture(t);
  const lib = await new SubtitleLibrary(dataDir).open();
  t.after(() => lib.close());
  await lib.refresh({ add: [root] });
  const moved = path.join(root, "Show.2024");
  await writeFile(path.join(second, "Show.S01E01.srt"), body);
  const waitCount = async count => {
    for (let i = 0; i < 60; i++) {
      if (lib.search({ query: "Show S01E01", automatic: true }).length === count) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail("目录变化后字幕索引未更新");
  };
  await rename(second, moved);
  await waitCount(1);
  await rename(moved, second);
  await waitCount(0);
});
