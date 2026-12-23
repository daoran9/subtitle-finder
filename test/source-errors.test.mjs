import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function withSourceServer(mock, run) {
  const dir = await mkdtemp(join(tmpdir(), "sf-source-"));
  const local = globalThis.fetch;
  let service;
  try {
    globalThis.fetch = mock;
    const { startServer } = await import("../server.mjs?source-errors=" + encodeURIComponent(dir));
    globalThis.fetch = local;
    service = await startServer({ port: 0, dataDir: dir });
    await run(async (path, options) => (await local(service.url + path, options)).json());
  } finally {
    globalThis.fetch = local;
    service?.server.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("11 个普通来源和 2 个指纹来源的 HTTP 503 均报告来源异常", async () => {
  await withSourceServer(() => new Response("temporarily unavailable", { status: 503 }), async get => {
    const missed = [];
    for (const source of ["thunder", "assrt", "subhd", "subtitlecat", "yify", "subf2m", "moviesubtitles",
      "tvsubtitles", "addic7ed", "avsubtitles", "aiyi", "shooter", "thunder-fingerprint"]) {
      const catalog = ["aiyi", "avsubtitles"].includes(source);
      const query = new URLSearchParams({ source, q: catalog ? "ABP-001" : "Friends S01E01",
        lang: catalog ? "zh-CN" : "en", shooterHash: "mock", thunderCid: "mock" });
      const data = await get("/api/search?" + query);
      if (!data.errors?.some(message => message.includes("503"))) missed.push([source, data.errors]);
    }
    assert.deepEqual(missed, []);
  });
});

test("语言不支持或缺少番号时显示未启用，不发送请求", async () => {
  let requests = 0;
  await withSourceServer(() => { requests++; throw Error("unexpected request"); }, async get => {
    for (const source of ["addic7ed", "moviesubtitles", "subf2m", "avsubtitles", "aiyi"]) {
      const data = await get("/api/search?lang=zh-CN&q=Inception&source=" + source);
      assert.equal(data.sourceStats[0].status, "skipped");
      assert.deepEqual(data.errors, []);
    }
    assert.equal(requests, 0);
  });
});

test("综合和批量搜索隔离缓存，批量跳过三个需验证或持续超时的来源", async () => {
  const hosts = [];
  await withSourceServer(url => {
    hosts.push(new URL(url).hostname);
    return new Response("<html></html>");
  }, async get => {
    const query = "/api/search?lang=en&q=Inception&source=all";
    const normal = await get(query);
    assert.ok(normal.sourceStats.some(s => s.source === "subhd"));
    assert.ok(normal.sourceStats.some(s => s.source === "tvsubtitles"));
    assert.ok(!normal.sourceStats.some(s => s.source === "addic7ed"));
    hosts.length = 0;
    const batch = await get(query + "&batch=1");
    assert.ok(hosts.length > 0);
    assert.ok(!hosts.some(h => /subhd|addic7ed|tvsubtitles/.test(h)));
    assert.ok(!batch.sourceStats.some(s => ["subhd", "addic7ed", "tvsubtitles"].includes(s.source)));
    assert.ok(batch.sourceStats.some(s => s.source === "thunder"));
  });
});

test("SubHD 最终接口要求公众号验证时只尝试一次，保留原站编号", async () => {
  let attempts = 0;
  await withSourceServer(url => {
    const path = new URL(url).pathname;
    if (path.startsWith("/search/")) return new Response(`<div class="bg-white">
      <a class="link-dark align-middle" href='/a/ABC1'>Inception</a>
      <div class="view-text"><a href='/a/ABC1'>Inception</a></div>
      <div class="text-truncate py-2 f11"><span>简体</span><span>SRT</span></div></div>`);
    if (path === "/a/ABC1") return new Response('<div data-sid="ABC1"></div>');
    if (path === "/api/sub/prepare-download") return Response.json({ success: true, url: "/down/QA" });
    if (path === "/down/QA") return new Response("download");
    if (path !== "/api/sub/down") throw Error("unexpected request");
    attempts++;
    return Response.json({ success: false, wechatRequired: true }, { status: 403 });
  }, async get => {
    const data = await get("/api/search?lang=zh-CN&q=Inception&source=subhd");
    assert.equal(data.results[0].subHdId, "ABC1");
    const validation = await get("/api/validate?lang=zh-CN&id=" + data.results[0].id);
    assert.equal(validation.manualVerification, true);
    assert.equal(attempts, 1);
  });
});

test("中断搜索关闭对应来源请求，下一次同词搜索仍能正常执行", { timeout: 5000 }, async () => {
  let started, stopped;
  const ready = new Promise(resolve => { started = resolve; });
  const closed = new Promise(resolve => { stopped = resolve; });
  let calls = 0;
  await withSourceServer((url, { signal }) => {
    if (++calls > 1) return Response.json({ code: 0, result: "ok", data: [] });
    return new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => {
        stopped();
        reject(new DOMException("cancelled", "AbortError"));
      }, { once: true });
      started();
    });
  }, async get => {
    const path = "/api/search?source=thunder&q=Example";
    const controller = new AbortController();
    const pending = get(path, { signal: controller.signal });
    await ready;
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    await closed;
    const retry = await get(path);
    assert.deepEqual(retry.errors, []);
    assert.equal(calls, 2);
  });
});
