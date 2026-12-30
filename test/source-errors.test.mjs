import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import https from "node:https";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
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
    const request = (path, options) => local(service.url + path, options);
    await run(async (path, options) => (await request(path, options)).json(), request, service.server, service, dir);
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
    for (const source of ["moviesubtitles", "subf2m", "avsubtitles", "aiyi"]) {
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

test("Addic7ed 选择准确剧名和语言，保留版本，切换语言复用季页，预览后保存不再请求", async () => {
  let pages = 0, downloads = 0;
  const row = (lang, id, episode = 1, url = "/updated/8/7996/" + id) =>
    '<tr class="epeven completed">' + [1, episode, "Pilot", lang, "Rip" + id, "Completed", "", "", "", '<a href="' + url + '">Download</a>']
      .map(v => "<td>" + v + "</td>").join("") + "</tr>";
  await withSourceServer((url, options) => {
    assert.equal(options.headers.cookie, "sid=private");
    if (url.includes("search.php")) {
      pages++;
      return new Response('<a href="/show/1">Friends Again</a><a href="/show/182">Friends</a>');
    }
    if (url.includes("ajax_loadShow.php")) {
      pages++;
      assert.match(url, /show=182&season=1/);
      return new Response(row("French", 0) + row("French", 1) + row("English", 2) + row("French", 3, 2) +
        row("French", 4, 1, "https://other.invalid/a") + row("Spanish (Latin America)", 5));
    }
    downloads++;
    return new Response(Array.from({ length: 500 }, (_, i) => i + 1 + "\n00:00:01,000 --> 00:00:02,000\nBonjour a tous bonjour.\n\n").join(""));
  }, async (get, request, server, service) => {
    const headers = { "x-source-session": service.accounts.key };
    service.accounts.addic = "sid=private";
    const search = "/api/search?source=addic7ed&q=Friends%20S01E01&lang=";
    const data = await get(search + "fr", { headers });
    assert.equal(data.results.length, 2);
    assert.ok(data.results.every(r => r.deferred && r.language === "French"));
    assert.equal((await get(search + "es-419", { headers })).results.length, 1);
    assert.equal((await get(search + "es", { headers })).results.length, 0);
    assert.equal(pages, 2);
    assert.equal(JSON.stringify(data).includes("private"), false);
    const query = "?lang=fr&id=" + data.results[0].id;
    assert.equal((await get("/api/validate" + query)).deferred, true);
    assert.equal((await request("/api/download" + query)).status, 422);
    assert.equal(downloads, 0);
    const preview = await get("/api/preview" + query, { headers });
    assert.ok(preview.validation?.valid, preview.detail);
    assert.equal((await request("/api/download" + query)).status, 200);
    assert.equal(downloads, 1);
  });
});

test("YIFY 普通拒绝不误报验证，手机验证后只读取所选字幕，批量任务不打开窗口", async () => {
  let requests = 0;
  await withSourceServer(() => {
    const headers = ++requests === 1 ? {} : { "cf-mitigated": "challenge" };
    return new Response("Forbidden", { status: 403, headers });
  }, async (get, request, server, service) => {
    const search = "/api/search?source=yify&q=Example&lang=en&refresh=1";
    const headers = { "x-source-session": service.accounts.key };
    service.accounts.yifyBrowser = true;
    let windows = 0;
    const pages = [];
    service.accounts.readPage = async (url, cookie, download, mode) => {
      assert.equal(mode, "yify");
      assert.equal(cookie, "");
      assert.equal(download, "");
      if (++windows === 1) throw new Error("YIFY 验证已取消");
      const path = new URL(url).pathname;
      pages.push(path);
      if (path === "/ajax/search/") return { movies: [{ imdb: "tt1234567", movie: "Example" }] };
      if (path === "/movie-imdb/tt1234567") return { html: '<tr data-id="1"><td><span class="sub-lang">English</span></td><td><a href="/subtitles/example">Example</a></td></tr>' };
      return { base64: Buffer.from(await avZip().arrayBuffer()).toString("base64") };
    };
    assert.equal((await get(search)).sourceStats[0].verifyYify, undefined);
    assert.equal((await get(search)).sourceStats[0].verifyYify, true);
    await get(search + "&batch=1&automatic=1&resumeYify=1", { headers });
    assert.equal(windows, 0);
    assert.equal(requests, 2);
    const resumed = search + "&resumeYify=1";
    assert.match((await get(resumed, { headers })).sourceStats[0].message, /取消/);
    const [row] = (await get(resumed, { headers })).results;
    assert.equal(row.deferred, true);
    const query = "?lang=en&id=" + row.id;
    assert.equal((await get("/api/validate" + query)).deferred, true);
    assert.equal((await request("/api/download" + query)).status, 422);
    assert.equal(pages.length, 2);
    assert.ok((await get("/api/preview" + query, { headers })).validation.valid);
    assert.equal((await request("/api/download" + query)).status, 200);
    assert.deepEqual(pages, ["/ajax/search/", "/movie-imdb/tt1234567", "/subtitles/example"]);
  });
});

test("TVSubtitles 只重试一次建连失败，握手后的错误不重放", async t => {
  let calls = 0;
  let connected = false;
  t.mock.method(https, "request", () => {
    calls++;
    const req = new EventEmitter();
    req.write = req.setTimeout = () => {};
    req.end = () => {
      const socket = Object.assign(new EventEmitter(), { connecting: true });
      req.emit("socket", socket);
      if (connected) socket.emit("secureConnect");
      req.emit("error", Object.assign(new Error("reset"), { code: "ECONNRESET" }));
      req.emit("close");
    };
    return req;
  });
  // Android 使用没有全局 fetch 的 Node 运行时。
  await withSourceServer(undefined, async get => {
    const query = "/api/search?source=tvsubtitles&lang=en&q=Friends%20S01E01&refresh=1";
    assert.equal((await get(query)).sourceStats[0].status, "error");
    assert.equal(calls, 2);
    connected = true;
    await get(query);
    assert.equal(calls, 3);
  });
});

test("TVSubtitles 用剧名搜索，单独选季集，不重复查询同名衍生剧", async () => {
  const calls = [];
  await withSourceServer((url, options) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path === "/search2.php") {
      assert.equal(new URLSearchParams(options.body).get("qs"), "Friends");
      return new Response('<a href="/tvshow-11.html">Friends With Benefits (2011-2011)</a><a href="/tvshow-65.html">Friends (1994-2004)</a>');
    }
    assert.equal(path, "/tvshow-65-1.html");
    return new Response([1, 2].map(n => `<tr><td>1x0${n}</td><td><a href="episode-${n}.html"><b>Episode ${n}</b></a></td>
      <td>3</td><td><a href="subtitle-${n}.html"><img alt="en"></a></td></tr>`).join(""));
  }, async get => {
    const data = await get("/api/search?lang=en&source=tvsubtitles&q=Friends%20S01E02");
    assert.deepEqual(calls, ["/search2.php", "/tvshow-65-1.html"]);
    assert.equal(data.results.length, 1);
    assert.match(data.results[0].title, /1x02/);
  });
});

test("SubHD 原站页面只在同一份字幕通过验证且回到前台后继续一次", async () => {
  const source = await readFile(new URL("../public/subhd-page.js", import.meta.url), "utf8");
  let clicks = 0;
  const button = { disabled: true, dataset: {}, getAttribute: () => "A1",
    addEventListener() {}, click() { clicks++; } };
  const document = { hidden: false, querySelector: selector => selector === ".download-submit" ? button : null };
  const location = { origin: "https://subhd.tv", pathname: "/down/test" };
  const tick = runInNewContext(source, { location, document });
  assert.equal(tick("B2"), "blocked");
  assert.equal(tick("A1"), "matched");
  document.hidden = true;
  button.disabled = false;
  tick("A1");
  assert.equal(clicks, 0);
  document.hidden = false;
  tick("A1");
  tick("A1");
  assert.equal(clicks, 1);
});

test("SubHD 公众号验证后仅接续授权的原字幕，取消可重试，保存和转换复用结果", async () => {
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
  }, async (get, request, server, service) => {
    const data = await get("/api/search?lang=zh-CN&q=Inception&source=subhd");
    assert.equal(data.results[0].subHdId, "ABC1");
    const validation = await get("/api/validate?lang=zh-CN&id=" + data.results[0].id);
    assert.equal(validation.manualVerification, true);
    assert.equal(validation.failureKind, "verification");
    assert.equal(attempts, 1);
    const id = data.results[0].id;
    const preview = "/api/preview?lang=zh-CN&resumeSubHd=1&id=" + id;
    const headers = { "x-source-session": service.accounts.key };
    let windows = 0;
    const text = "1\n00:00:01,000 --> 00:00:04,000\n" + "中文字幕".repeat(2200);
    service.accounts.readPage = async (target, cookie, download, mode) => {
      assert.equal(target, "https://subhd.tv/a/ABC1");
      assert.equal(mode, "subhd");
      assert.equal(cookie, "");
      windows++;
      if (windows === 1) throw new Error("SubHD 验证已取消");
      if (windows === 3) await new Promise(resolve => setTimeout(resolve, 250));
      return { sid: windows === 2 ? "wrong" : "ABC1", fileName: "Inception.srt",
        base64: Buffer.from(text).toString("base64") };
    };
    assert.equal((await get(preview)).manualVerification, true);
    assert.equal((await get(preview + "&cacheOnly=1", { headers })).failureKind, "deferred");
    assert.equal(windows, 0);
    assert.match((await get(preview, { headers })).detail, /取消/);
    assert.match((await get(preview, { headers })).detail, /未返回匹配/);
    assert.equal((await request("/api/download?id=" + id)).status, 422);
    // 缩短默认空闲时间，模拟 Android 120 秒超时。验证期间仍应只打开一次窗口。
    server.prependOnceListener("request", req => req.socket.setTimeout(100));
    assert.equal((await get(preview, { headers })).text.trim(), text);
    const repeat = await get("/api/search?lang=zh-CN&q=Inception&source=subhd");
    assert.equal(repeat.results[0].subHdCached, true);
    assert.equal((await get(preview + "&convert=zh-TW", { headers })).validation.valid, true);
    assert.equal((await request("/api/download?id=" + id)).status, 200);
    assert.equal(windows, 3);
    assert.equal(attempts, 2);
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

const avSearch = "/api/search?q=SSIS-656&source=all&lang=zh-CN";
const quotaNotice = "Due to abuse, a download limit has been set temporary. Unregistered users cannot download more than 5 subtitles a day. Please try again later or create an account.";
const html = body => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
// 合成 ZIP，内含 SSIS-656.zh.srt，解压后略大于默认的 20 KiB 门槛。
const avZip = () => new Response(Buffer.from("UEsDBBQAAAAIAGl9ml3DuB/sVQAAADVSAAAPAAAAU1NJUy02NTYuemguc3J07ci9DUBQGADA/k1hAJKPUmE2rUTNBhIJvYX8bSESK+guuerKFFG/yjwisqJosi+qN9I9tGfXH9tyzdO+jgAAAAAAAAAAAAAAAAAAAAAAAAAA7P9LD1BLAQIUABQAAAAIAGl9ml3DuB/sVQAAADVSAAAPAAAAAAAAAAAAAACAAQAAAABTU0lTLTY1Ni56aC5zcnRQSwUGAAAAAAEAAQA9AAAAggAAAAAA", "base64"),
  { headers: { "content-type": "application/zip" } });

function mockAv(download, requests = [], entries = [777]) {
  return (url, options) => {
    const { hostname, pathname } = new URL(url);
    if (hostname !== "www.avsubtitles.com") return Response.json({ code: 0, result: "ok", data: [] });
    requests.push(pathname);
    if (pathname === "/search_results.php") return html('<a href="/movie34952/ssis-656">SSIS-656</a>');
    if (pathname === "/movie34952/ssis-656") return html(entries.map(id =>
      `<a href="/movie34952/ssis-656/subtitles/zh/${id}">Info</a>`).join(""));
    if (pathname.includes("/subtitles/zh/")) return html(`<input name="subid" value="${pathname.split("/").pop()}"><input name="revid" value="1">`);
    if (pathname === "/download_page.php") return html('<a href="/download_sub.php?subid=777&amp;revid=1">下载</a>');
    assert.equal(pathname, "/download_sub.php");
    return download(options);
  };
}

test("AVSubtitles 综合与手动批量只查元数据，自动批量连搜索也跳过，冷热缓存分别处理", async () => {
  const calls = [];
  await withSourceServer(mockAv(avZip, calls), async (get, request) => {
    const { results: [item] } = await get(avSearch);
    assert.equal(item.deferred, true);
    assert.equal(item.avPage, "https://www.avsubtitles.com/movie34952/ssis-656/subtitles/zh/777");
    assert.equal((await get("/api/validate?id=" + item.id)).deferred, true);
    assert.equal((await get("/api/preview?cacheOnly=1&id=" + item.id)).failureKind, "deferred");
    assert.equal((await get(avSearch + "&batch=1")).results[0].deferred, true);
    const beforeAuto = calls.length;
    const automatic = await get(avSearch + "&batch=1&automatic=1");
    assert.equal(automatic.results.length, 0);
    const skipped = automatic.sourceStats.find(item => item.source === "avsubtitles");
    assert.match(skipped.message, /限额/);
    assert.equal(skipped.quotaSkip, true);
    assert.equal(calls.length, beforeAuto);
    assert.ok(!calls.some(path => path.includes("download") || path.includes("/subtitles/")));
    const preview = await get("/api/preview?batch=1&id=" + item.id);
    assert.equal(preview.validation.valid, true);
    assert.equal(preview.batchIssue, "");
    assert.equal((await get("/api/validate?id=" + item.id)).contentHash, preview.contentHash);
    assert.equal((await get(avSearch)).results[0].deferred, false);
    const saved = await request("/api/download?convert=zh-CN&id=" + item.id);
    assert.equal(saved.status, 200);
    assert.match(await saved.text(), /门牌测试/);
    assert.equal(calls.filter(path => path === "/download_sub.php").length, 1);
  });
});

test("并发预览、校验和保存共享一次下载，取消预览不会中断其他使用方", { timeout: 6000 }, async () => {
  let begin, finish, count = 0;
  const started = new Promise(resolve => { begin = resolve; });
  const gate = new Promise(resolve => { finish = resolve; });
  await withSourceServer(mockAv(async ({ signal }) => {
    count++;
    begin();
    await gate;
    assert.equal(signal.aborted, false);
    return avZip();
  }), async (get, request, server) => {
    const { results: [{ id }] } = await get(avSearch);
    const controller = new AbortController();
    const preview = get("/api/preview?id=" + id, { signal: controller.signal });
    await started;
    const joined = new Promise(resolve => {
      let subscribers = 0;
      server.on("request", () => { if (++subscribers === 2) resolve(); });
    });
    const checked = get("/api/validate?id=" + id);
    const saved = request("/api/download?id=" + id);
    await joined;
    controller.abort();
    await assert.rejects(preview, { name: "AbortError" });
    await get("/api/validate?id=missing");
    finish();
    assert.equal((await checked).valid, true);
    assert.equal((await saved).status, 200);
    assert.equal(count, 1);
  });
});

test("HTTP 200 匿名限额不计坏字幕，阻止连续请求，显式重试成功后恢复", async () => {
  let downloads = 0;
  const calls = [];
  await withSourceServer(mockAv(() => ++downloads === 1 ? html(quotaNotice) : avZip(), calls, [777, 778, 777]), async get => {
    const { results } = await get(avSearch);
    assert.equal(results.length, 2);
    const [{ id }, other] = results;
    assert.notEqual(id, other.id);
    const failed = await get("/api/preview?id=" + id);
    assert.equal(failed.failureKind, "quota");
    assert.equal(failed.invalidContent, false);
    assert.match(failed.detail, /额度/);
    const stopped = calls.length;
    assert.equal((await get("/api/preview?id=" + other.id)).failureKind, "quota");
    assert.equal((await get("/api/download?id=" + id)).failureKind, "quota");
    const cloud = await get("/api/drive115/save", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resultId: id }),
    });
    assert.equal(cloud.failureKind, "quota");
    assert.equal((await get("/api/preview?id=" + id)).failureKind, "quota");
    assert.equal((await get("/api/validate?id=" + id)).quotaLimited, true);
    assert.equal((await get(avSearch)).results[0].quotaLimited, true);
    assert.equal(calls.length, stopped);
    assert.equal((await get("/api/preview?retryQuota=1&id=" + id)).validation.valid, true);
    assert.equal((await get("/api/validate?lang=zh-TW&id=" + id)).quotaLimited, false);
    assert.equal(downloads, 2);
  });
});

test("AVSubtitles 遇到 403、429、503、超时或普通网页不会锁定日额度", async () => {
  const responses = [
    ...[403, 429, 503].map(status => () => new Response("blocked", { status })),
    () => { throw new DOMException("timeout", "AbortError"); },
    () => html("<html>no subtitles</html>"), avZip,
  ];
  await withSourceServer(mockAv(() => responses.shift()()), async get => {
    const { results: [{ id }] } = await get(avSearch);
    for (const kind of ["access-denied", "rate-limit", "unavailable", "timeout", "webpage"]) {
      assert.equal((await get("/api/preview?id=" + id)).failureKind, kind);
      assert.equal((await get("/api/validate?id=" + id)).quotaLimited, false);
    }
    assert.equal((await get("/api/preview?id=" + id)).validation.valid, true);
  });
});

test("启动前核对组合在手选、自动保存、本地与云端监测中的来源资格", async () => {
  const { hasBatchSource } = await import("../public/source-groups.js");
  assert.equal(hasBatchSource("group:tvsubtitles,subhd"), false);
  assert.equal(hasBatchSource("group:avsubtitles,subhd"), true);
  assert.equal(hasBatchSource("group:avsubtitles,subhd", { automatic: true }), false);
  assert.equal(hasBatchSource("group:shooter", { automatic: true }), true);
  assert.equal(hasBatchSource("group:shooter", { automatic: true, cloudMonitor: true }), false);
  assert.equal(hasBatchSource("group:local,shooter", { automatic: true, cloudMonitor: true }), true);
});

test("组合仅调用所选来源，顺序不影响缓存，批量和监测跳过受限项", async () => {
  const calls = [];
  await withSourceServer(url => {
    calls.push(new URL(url).hostname);
    return Response.json({ code: 0, result: "ok", data: [] });
  }, async get => {
    const search = source => get("/api/search?q=ABC-001&source=" + source);
    assert.ok((await search("group:")).error);
    assert.ok((await search("group:addic7ed")).error);
    assert.ok((await search("group:unknown")).error);
    const offline = await search("group:local,shooter,thunder-fingerprint");
    assert.equal(offline.sourceStats.length, 3);
    assert.equal(calls.length, 0);
    const mixed = await search("group:local,thunder");
    assert.ok(calls.length && calls.every(host => host === "api-shoulei-ssl.xunlei.com"));
    assert.deepEqual(mixed.sourceStats.map(s => s.source).sort(), ["local", "thunder"]);
    const before = calls.length;
    assert.ok((await search("group:thunder,local")).cached);
    const auto = await search("group:avsubtitles,subhd,tvsubtitles&batch=1&automatic=1");
    assert.equal(auto.sourceStats.length, 3);
    assert.ok(auto.sourceStats.every(s => s.status === "skipped"));
    assert.equal(calls.length, before);
    const sourceChoices = { single: "set-a", batch: "set-b", monitor: "local",
      groups: [{ id: "set-a", name: "常用", members: ["thunder", "local"] }, { id: "set-b", name: "库", members: ["local"] }] };
    const put = body => get("/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.ok((await put({ sourceChoices })).saved);
    await put({ settings: { minSubtitleSizeKb: 2 } });
    assert.equal((await get("/api/settings")).settings.sourceChoices.batch, "set-b");
    assert.ok((await put({ sourceChoices: { groups: [{ id: "set-b", name: "空", members: [] }] } })).error);
  });
});

test("迅雷和射手共用内容分类，种子与二进制不误报网页，误标 MIME 允许安全排版", async () => {
  const url = "https://subtitle.example/test.srt";
  const fake = Buffer.concat([Buffer.from("d4:infod12:piece lengthi20e6:pieces8000:"), Buffer.alloc(8000, 1), Buffer.from("ee")]);
  fake.write("<A!", 6203);
  const srt = "1\n00:00:01,000 --> 00:00:02,000\n<i>" + "正文".repeat(4500) + "</i>\n";
  let file;
  await withSourceServer(address => {
    if (address === url || String(address) === url) return file();
    if (String(address).includes("shooter.cn")) return Response.json([{ Files: [{ Link: url, Ext: "srt" }] }]);
    return Response.json({ code: 0, result: "ok", data: [{ name: "Example.srt", url, ext: "srt", languages: ["简体中文"] }] });
  }, async get => {
    for (const source of ["thunder", "shooter"]) {
      const { results: [{ id }] } = await get("/api/search?q=Example&shooterHash=mock&source=" + source);
      const read = () => get("/api/validate?id=" + id);
      file = () => new Response(fake);
      assert.match((await read()).detail, /BT 种子/);
      file = () => new Response(Buffer.concat([Buffer.from("d4:infod5:filesl70000:"), Buffer.alloc(70000, 65),
        Buffer.from("e12:piece lengthi16384e6:pieces20:<A>01234567890123456ee")]), { headers: { "Content-Type": "text/html" } });
      assert.match((await read()).detail, /BT 种子/);
      file = () => new Response(Buffer.alloc(8000, 1));
      assert.equal((await read()).failureKind, "invalid");
      file = () => html(srt + "<script>alert(1)</script>");
      assert.equal((await read()).failureKind, "webpage");
      file = () => html(srt);
      assert.equal((await read()).valid, true);
    }
  });
});

test("其他来源分清无直链、网页、验证、坏字幕和误标 MIME，不套用 AVSubtitles 日限额", async () => {
  const srt = "1\n00:00:01,000 --> 00:00:02,000\n" + "正文".repeat(4000) + "\n";
  const responses = [
    ...[403, 408, 429, 503, 404].map(status => () => new Response("", { status })),
    () => { throw Object.assign(Error("failed"), { code: "ECONNRESET" }); },
    () => html(quotaNotice), () => html("<div class='g-recaptcha'></div>"),
    () => new Response("bad subtitle"), () => html("<html>" + srt + "</html>"),
    () => html(srt + "<script>alert(1)</script>"), () => html(srt),
  ];
  await withSourceServer(url => {
    const { hostname, pathname } = new URL(url);
    if (hostname === "subtitlecat.com") return html(pathname === "/index.php"
      ? '<table class="sub-table"><tbody><tr><td><a href="/movie">Example</a></td></tr></tbody></table>'
      : `<button onclick="translate_from_server_folder('zh-CN','lang','name')">翻译</button>`);
    if (hostname === "subtitle.example") return responses.shift()();
    return Response.json({ code: 0, result: "ok", data: [
      { name: "Example.srt", url: "https://subtitle.example/test.srt", ext: "srt", languages: ["简体中文"] },
    ] });
  }, async get => {
    const cat = await get("/api/search?q=Example&source=subtitlecat");
    assert.equal((await get("/api/validate?id=" + cat.results[0].id)).failureKind, "no-link");
    const { results: [{ id }] } = await get("/api/search?q=Example&source=thunder");
    for (const kind of ["access-denied", "timeout", "rate-limit", "unavailable", "no-link", "network",
      "webpage", "verification", "invalid", "webpage", "webpage"]) {
      const error = await get("/api/validate?id=" + id);
      assert.equal(error.failureKind, kind);
      assert.equal(error.invalidContent, kind === "invalid");
    }
    assert.equal((await get("/api/validate?id=" + id)).valid, true);
  });
});

test("AVSubtitles 复用原文时重新检查体积、关键词、保存特征及批量时长", async () => {
  let downloads = 0;
  await withSourceServer(mockAv(() => { downloads++; return avZip(); }), async get => {
    const { results: [{ id }] } = await get("/api/search?q=SSIS-656&source=avsubtitles");
    const configure = settings => get("/api/settings", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ settings }),
    });
    const preview = "/api/preview?batch=1&videoDurationMs=3600000&id=" + id;
    await configure({ minSubtitleSizeKb: 30 });
    assert.equal((await get(preview)).failureKind, "too-small");
    await configure({ minSubtitleSizeKb: 20, subtitleExclusionKeywords: "門牌" });
    assert.equal((await get(preview)).failureKind, "excluded");
    await configure({ subtitleExclusionKeywords: "", subtitleSaveFilter: { enabled: true, keywords: "未命中" } });
    const checked = await get(preview);
    assert.match(checked.saveRestriction, /未命中保存特征/);
    assert.match(checked.batchIssue, /时间轴/);
    assert.equal((await get("/api/download?id=" + id)).failureKind, "restricted");
    assert.equal(downloads, 1);
  });
});

test("综合搜索遇到 AVSubtitles 限额后本地库仍可转换、保存和自动匹配，移除库后旧候选失效", async () => {
  const calls = [];
  await withSourceServer(mockAv(() => html(quotaNotice), calls), async (get, request, server, service, dir) => {
    const root = join(dir, "subs");
    await mkdir(root);
    await writeFile(join(root, "SSIS-656.zh.srt"), "1\n00:00:01,000 --> 00:00:04,000\n" + "門牌測試".repeat(2100));
    const { roots } = await service.library.refresh({ add: [root] });
    const { results } = await get(avSearch);
    const av = results.find(item => item.source === "avsubtitles");
    const local = results.find(item => item.source === "local");
    assert.equal((await get("/api/preview?id=" + av.id)).failureKind, "quota");
    const before = calls.length;
    const query = "?id=" + local.id + "&convert=zh-CN&offset=200";
    const preview = await get("/api/preview" + query);
    assert.match(preview.text, /00:00:01,200/);
    assert.equal((await (await request("/api/download" + query)).text()).trim(), preview.text.trim());
    const automatic = await get(avSearch + "&batch=1&automatic=1&remote115=1&videoFileName=SSIS-656.mp4");
    assert.deepEqual(automatic.results.map(item => item.id), [local.id]);
    assert.equal(calls.length, before);
    await service.library.refresh({ remove: roots[0].id });
    assert.equal((await request("/api/download" + query)).status, 422);
    assert.ok(!(await get(avSearch)).results.some(item => item.source === "local"));
    assert.equal(calls.filter(p => p === "/download_sub.php").length, 1);
  });
});

test("个人 AV 会话隔离、片段不扣下载、切换清理预览及限额、过期不回退游客", async () => {
  let downloads = 0, expired = false;
  const signed = '<a href="/logout">Logout</a>';
  const base = mockAv(() => { downloads++; return avZip(); });
  await withSourceServer((url, options) => {
    const path = new URL(url).pathname;
    if (path === "/profile/") return html(signed);
    if (path.includes("/subtitles/zh/")) {
      if (expired) return html('<a href="/login.php">Login</a>');
      return html(signed + '<div id="subtitles_content_preview">一<br />二</div><input name="subid" value="777"><input name="revid" value="1">');
    }
    if (path.includes("download")) {
      assert.match(options.headers.cookie, /^sid=(first|second)$/);
      assert.equal(options.redirect, "manual");
      if (options.headers.cookie === "sid=first") return html("Registered users cannot download more than 9 subtitles per day.");
    }
    return base(url, options);
  }, async (get, request, server, service) => {
    const headers = { "x-source-session": service.accounts.key, "content-type": "application/json" };
    const change = (action, id) => get("/api/source-account", { method: "POST", headers, body: JSON.stringify({ action, id }) });
    assert.equal((await request("/api/source-account", { method: "POST" })).status, 403);
    const item = (await get(avSearch)).results[0];
    const preview = "/api/preview?id=" + item.id;
    assert.equal((await get(preview + "&sample=1")).sample, "一\n二");
    assert.equal(downloads, 0);
    service.accounts.offer("a", "sid=first");
    assert.equal((await change("login", "a")).av, true);
    assert.equal((await get(preview)).failureKind, "deferred");
    assert.equal((await get(preview, { headers })).failureKind, "quota");
    assert.equal((await change("status")).limited, true);
    service.accounts.offer("b", "sid=second");
    assert.equal((await change("login", "b")).limited, false);
    assert.equal((await get(preview, { headers })).validation.valid, true);
    assert.equal((await get(preview + "&convert=zh-TW", { headers })).validation.valid, true);
    assert.equal(downloads, 1);
    assert.equal((await change("logout")).av, false);
    assert.equal((await get(preview + "&cacheOnly=1")).failureKind, "deferred");
    service.accounts.offer("c", "sid=second");
    await change("login", "c");
    expired = true;
    assert.equal((await get(preview, { headers })).failureKind, "login");
    assert.equal((await change("status")).expired, true);
    assert.equal(downloads, 1);
  });
});

test("ASSRT 验证、超额回退、错误替换保护和移除", async () => {
  let called = 0;
  await withSourceServer(url => {
    const u = new URL(url);
    if (u.pathname === "/v1/user/quota") {
      if (u.searchParams.get("token") === "bad") return Response.json({ status: 20001 }, { status: 400 });
      return Response.json({ status: 0, user: { quota: 17 } });
    }
    if (u.hostname === "api.assrt.net") {
      called++;
      assert.equal(u.searchParams.get("token"), "fake-token");
      return Response.json({ status: 30900 });
    }
    return html("<html></html>");
  }, async (get, request, server, service) => {
    const headers = { "x-source-session": service.accounts.key, "content-type": "application/json" };
    const change = (action, token) => get("/api/source-account", { method: "POST", headers, body: JSON.stringify({ action, token }) });
    assert.equal((await change("check", "fake-token")).quota, 17);
    assert.match((await change("check", "bad")).error, /无效/);
    const path = "/api/search?source=assrt&q=Example&refresh=1";
    const result = await get(path, { headers });
    assert.match(result.sourceStats[0].message, /配额/);
    assert.ok(!JSON.stringify(result).includes("fake-token"));
    assert.equal(called, 1);
    await get(path, { headers });
    assert.equal(called, 1);
    called = 0;
    await get(path);
    assert.equal(called, 0);
    assert.equal((await change("forget")).token, false);
    await get(path, { headers });
    assert.equal(called, 0);
  });
});

test("AV 原站验证单独提示，保留搜索番号及语言，不自动尝试下载", async () => {
  let calls = 0;
  await withSourceServer(() => {
    calls++;
    return new Response("原站验证", { status: 403, headers: { "cf-mitigated": "challenge" } });
  }, async get => {
    const result = await get("/api/search?q=JUC-235&source=avsubtitles&lang=zh-CN");
    assert.equal(calls, 1);
    assert.match(result.sourceStats[0].message, /验证/);
    const link = new URL(result.sourceStats[0].sitePage);
    assert.equal(link.origin, "https://www.avsubtitles.com");
    assert.equal(link.searchParams.get("search"), "JUC-235");
    assert.equal(link.searchParams.get("language"), "zh");
  });
});

test("Android 原站核对和片段沿用登录，综合、批量及未授权请求不弹窗", async () => {
  const calls = [];
  await withSourceServer(mockAv(avZip, calls), async (get, request, server, service) => {
    const accounts = service.accounts;
    const headers = { "x-source-session": accounts.key };
    const single = avSearch.replace("source=all", "source=avsubtitles");
    const pages = [];
    accounts.offer("test", "sid=old", true);
    await accounts.change({ action: "login", id: "test" });
    accounts.readPage = async (url, cookie) => {
      const path = new URL(url).pathname;
      assert.equal(cookie, pages.length ? "sid=new" : "sid=old");
      pages.push(path);
      const links = path === "/search_results.php" ? [["/movie34952/ssis-656", "SSIS-656"]]
        : [["/movie34952/ssis-656/subtitles/zh/777", "Info"]];
      return { signed: true, cookie: "sid=new", links, sample: "片段" };
    };
    assert.ok((await accounts.change({ action: "verify" })).verified);
    const { results: [item] } = await get(single, { headers });
    assert.ok(item.deferred);
    const preview = "/api/preview?sample=1&id=" + item.id;
    assert.equal((await get(preview, { headers })).sample, "片段");
    assert.deepEqual(pages, ["/profile/", "/search_results.php", "/movie34952/ssis-656", "/movie34952/ssis-656/subtitles/zh/777"]);
    assert.deepEqual(calls, []);
    for (const path of [avSearch, single + "&batch=1", single + "&batch=1&automatic=1", single]) {
      await get(path + "&refresh=1", path === single ? {} : { headers });
    }
    assert.equal(pages.length, 4);
    assert.ok(calls.includes("/search_results.php"));
    assert.ok(!calls.some(path => path.includes("download")));
    accounts.readPage = async () => ({ guest: true });
    assert.match((await get(preview, { headers })).detail, /过期/);
    assert.ok(accounts.status().expired);
    accounts.readPage = async () => {
      await accounts.change({ action: "logout" });
      return { signed: true, cookie: "sid=stale" };
    };
    await assert.rejects(accounts.change({ action: "verify" }), /账号已更换/);
    assert.equal(accounts.status().av, false);
  });
});

test("综合和批量遇到原站验证只接续显式授权的来源，最终下载错误不重放", async () => {
  const challenge = () => new Response("verify", { status: 403, headers: { "cf-mitigated": "challenge" } });
  let detailBlocked = true;
  let downloads = 0;
  const mock = mockAv(() => { downloads++; return challenge(); });
  await withSourceServer((url, options) => {
    const path = new URL(url).pathname;
    if (path === "/search_results.php" || (detailBlocked && path.includes("/subtitles/zh/"))) return challenge();
    return mock(url, options);
  }, async (get, request, server, service) => {
    const headers = { "x-source-session": service.accounts.key };
    let windows = 0;
    service.accounts.readPage = async url => {
      windows++;
      return { guest: true, links: url.includes("search_results") ? [["/movie34952/ssis-656", "SSIS-656"]]
        : [["/movie34952/ssis-656/subtitles/zh/777", "Info"]] };
    };
    const blocked = await get(avSearch, { headers });
    assert.ok(blocked.sourceStats.some(item => item.verifyAv));
    const resume = avSearch.replace("source=all", "source=avsubtitles") + "&batch=1&resumeAv=1&refresh=1";
    await get(resume);
    await get(resume + "&automatic=1", { headers });
    assert.equal(windows, 0);
    const next = await get(resume, { headers });
    assert.equal(windows, 2);
    const preview = "/api/preview?id=" + next.results[0].id;
    assert.equal((await get(preview, { headers })).resumeAv, true);
    assert.equal(downloads, 0);
    detailBlocked = false;
    const failed = await get(preview, { headers });
    assert.equal(failed.failureKind, "verification");
    assert.ok(!failed.resumeAv);
    assert.equal(downloads, 1);
  });
});

test("详情页 CF 由原站窗口接续，一次文件读取供预览、转换、保存复用，冷保存不能消耗额度", async () => {
  const paths = [];
  const mock = mockAv(avZip, paths);
  await withSourceServer((url, options) => new URL(url).pathname.includes("/subtitles/zh/")
    ? new Response("challenge", { status: 403, headers: { "cf-mitigated": "challenge" } })
    : mock(url, options), async (get, request, server, service) => {
    const accounts = service.accounts;
    const headers = { "x-source-session": accounts.key };
    accounts.offer("id", "sid=test", true);
    await accounts.change({ action: "login", id: "id" });
    const { results: [item] } = await get(avSearch, { headers });
    const preview = "/api/preview?id=" + item.id;
    const save = "/api/download?id=" + item.id;
    assert.equal((await get(save, { headers })).failureKind, "deferred");
    assert.ok((await get(preview, { headers })).resumeAv);
    assert.ok(accounts.status().challenge);
    let downloads = 0;
    accounts.readPage = async (url, cookie, mode) => {
      assert.equal(url, item.avPage);
      assert.equal(mode, "signed");
      downloads++;
      return { signed: true, file: { type: "application/zip", base64: Buffer.from(await avZip().arrayBuffer()).toString("base64") } };
    };
    const next = preview + "&resumeAv=1";
    assert.equal((await get(next)).failureKind, "deferred");
    const results = await Promise.all([get(next, { headers }), get(next, { headers })]);
    assert.ok(results.every(result => result.validation?.valid));
    assert.ok(!accounts.status().challenge);
    assert.ok((await get(preview + "&cacheOnly=1")).validation.valid);
    assert.equal((await request(save + "&convert=zh-CN")).status, 200);
    assert.equal(downloads, 1);
    assert.ok(!paths.some(path => path.includes("download")));
  });
});

test("浏览器会话贯穿综合搜索、片段、连续预览、保存；仅真正受阻时接续", async () => {
  await withSourceServer((url, options) => {
    assert.notEqual(new URL(url).hostname, "www.avsubtitles.com");
    return mockAv(avZip)(url, options);
  }, async (get, request, server, service) => {
    const a = service.accounts;
    a.browserSession = true;
    const headers = { "x-source-session": a.key };
    a.offer("user", "sid=1", true);
    await a.change({ action: "login", id: "user" });
    let windows = 0, downloads = 0, reads = 0;
    a.readPage = async (url, cookie, download, mode) => {
      assert.equal(cookie, "sid=" + (reads + 1));
      if (!reads && mode === "quiet") return { challenge: true };
      if (mode === "verify") windows++;
      const links = url.includes("search_results") ? [["/movie34952/ssis-656", "SSIS-656"]]
        : [777, 778].map(id => ["/movie34952/ssis-656/subtitles/zh/" + id, "Info"]);
      const page = { signed: true, cookie: "sid=" + (++reads + 1), links, sample: "测试" };
      if (download) {
        downloads++;
        assert.equal(download, "signed");
        page.file = { type: "application/zip", base64: Buffer.from(await avZip().arrayBuffer()).toString("base64") };
      }
      return page;
    };
    assert.ok((await get(avSearch, { headers })).sourceStats.some(x => x.verifyAv));
    await a.change({ action: "verify" });
    const { results } = await get(avSearch + "&refresh=1", { headers });
    assert.equal(results.length, 2);
    for (const item of results) {
      const url = "/api/preview?id=" + item.id;
      assert.equal((await get(url + "&sample=1", { headers })).sample, "测试");
      const previews = await Promise.all([get(url, { headers }), get(url, { headers })]);
      assert.ok(previews.every(r => r.validation.valid));
      assert.ok((await get(url + "&convert=zh-CN", { headers })).validation.valid);
      assert.equal((await request("/api/download?id=" + item.id)).status, 200);
    }
    const before = reads;
    await get(avSearch + "&batch=1&automatic=1", { headers });
    assert.equal(reads, before);
    assert.equal(windows, 1);
    assert.equal(downloads, 2);
  });
});

test("ASSRT 个人 API 查额、搜索、校验、预览和保存仅获取一次文件，移除后旧结果失效", async () => {
  const calls = [];
  const secret = "test-assrt-account";
  await withSourceServer((url, options) => {
    const u = new URL(url);
    calls.push(u.pathname);
    if (u.hostname === "api.assrt.net") {
      assert.ok(u.searchParams.get("token") === secret || options.headers.authorization === "Bearer " + secret);
      if (u.pathname === "/v1/user/quota") return Response.json({ status: 0, user: { quota: 19 } });
      if (u.pathname === "/v1/sub/search") return Response.json({ status: 0, sub: { subs: [
        { id: 42, native_name: "Example.srt", subtype: "srt", lang: { langlist: { langchs: true } } },
      ] } });
      assert.equal(u.pathname, "/v1/sub/detail");
      assert.equal(u.searchParams.get("id"), "42");
      return Response.json({ status: 0, sub: { subs: [{ url: "https://files.example.org/example.srt" }] } });
    }
    assert.equal(u.hostname, "files.example.org");
    assert.ok(!url.includes(secret));
    return new Response("1\n00:00:01,000 --> 00:00:04,000\n" + "中文字幕".repeat(2000));
  }, async (get, request, server, service) => {
    const headers = { "x-source-session": service.accounts.key, "content-type": "application/json" };
    const change = (action, token) => get("/api/source-account", { method: "POST", headers, body: JSON.stringify({ action, token }) });
    assert.equal((await change("check", secret)).quota, 19);
    assert.equal((await change("check")).quota, 19);
    const data = await get("/api/search?source=assrt&q=Example&lang=zh-CN", { headers });
    assert.ok(!JSON.stringify(data).includes(secret));
    const [item] = data.results;
    assert.ok(item.usesToken);
    assert.equal(item.deferred, true);
    const id = item.id;
    assert.equal((await request("/api/download?id=" + id)).status, 422);
    assert.equal((await get("/api/preview?id=" + id + "&cacheOnly=1", { headers })).failureKind, "deferred");
    const search = "/api/search?source=assrt&q=Example&lang=zh-CN";
    assert.ok((await get(search + "&batch=1", { headers })).results[0].deferred);
    assert.ok(!(await get(search + "&batch=1&automatic=1", { headers })).results[0].deferred);
    assert.ok(!calls.includes("/v1/sub/detail"));
    const previews = await Promise.all([1, 2].map(() => get("/api/preview?id=" + id, { headers })));
    assert.ok(previews.every(item => item.validation.valid));
    assert.ok((await get("/api/validate?id=" + id)).valid);
    assert.ok(!(await get(search, { headers })).results[0].deferred);
    assert.ok((await get("/api/preview?id=" + id + "&cacheOnly=1", { headers })).validation.valid);
    assert.equal((await request("/api/download?id=" + id)).status, 200);
    assert.equal(calls.filter(path => path === "/v1/sub/detail").length, 1);
    assert.equal(calls.filter(path => path === "/example.srt").length, 1);
    await change("forget");
    assert.equal((await request("/api/preview?id=" + id, { headers })).status, 404);
  });
});
