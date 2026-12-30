import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Drive115, LOGIN_APPS, cloudSubtitleName, decodeDriveEntry } from "../lib/drive115.mjs";
import { startServer } from "../server.mjs";

const video = { id: "42", parentId: "7", name: "测试 JAC-090.1080p.mkv" };
const payload = { fileName: "download.zh-TW.srt", buffer: Buffer.from("1\n00:00:00,000 --> 00:00:01,000\n测试字幕\n") };
const videoRow = { fid: "42", cid: "7", n: video.name, s: 900, sha: "VIDEO" };
const APP_CODES = { web: "A1", ios: "D1", "115ios": "D3", android: "F1", "115ipad": "H3", tv: "I1", apple_tv: "I2", qios: "N1", os_windows: "P1", os_linux: "P3", wechatmini: "R1", alipaymini: "R2", harmony: "S1" };
const QR_PLATFORMS = { web: /Windows NT/, ios: /\(iPhone;/, "115ios": /\(iPhone;/, android: /Android/, "115ipad": /\(iPad;/, tv: /Android/, apple_tv: /Apple TV.*tvOS/, qios: /\(iPhone;/, os_windows: /Windows NT/, os_linux: /X11; Linux/, wechatmini: /iPhone.*MicroMessenger/, alipaymini: /iPhone.*AlipayClient/, harmony: /HarmonyOS/ };

function fixture({ failUpload = false, existing = false, changedVideo = false, movedVideo = false, host = "https://bucket.oss-cn-shenzhen.aliyuncs.com/", wrongReadback = false, returnedApp = null, savedName = "测试 JAC-090.1080p.srt", directories, includePath = false, hasReceipt = true } = {}) {
  const calls = [];
  let uploaded = false;
  const uploadedRow = { fid: "43", cid: "7", n: savedName, s: payload.buffer.length, sha: createHash("sha1").update(payload.buffer).digest("hex") };
  const readbackRow = { ...uploadedRow, sha: wrongReadback ? "WRONG" : uploadedRow.sha };
  const files = (id) => directories ? directories[id] ?? [] : [
    { ...videoRow, n: changedVideo ? "renamed.mkv" : video.name, cid: movedVideo ? "8" : "7" },
    ...(existing || uploaded ? [readbackRow] : []),
  ].filter((row) => row.cid === id);
  const fetcher = async (address, options = {}) => {
    const url = new URL(address);
    calls.push({ url, options });
    let value;
    if (url.pathname.endsWith("/token/")) value = { state: true, data: { uid: "QR-ONLY", time: 123, sign: "SIGN-ONLY" } };
    else if (url.pathname === "/get/status/") value = { state: true, data: { status: 2 } };
    else if (url.pathname.endsWith("/qrcode")) return { ok: true, headers: { get: () => "image/png" }, arrayBuffer: async () => Buffer.from("fixture image") };
    else if (url.pathname.endsWith("/login/qrcode/")) {
      let app = url.pathname.split("/")[3];
      if (app === "ios") app = options.headers["user-agent"] === "OfficePhone/1.0.0" ? "qios" : options.headers["user-agent"] === "UPhone/1.0.0" ? "ios" : "web";
      value = { state: true, data: { cookie: { UID: `123_${APP_CODES[returnedApp || app]}_1`, CID: "COOKIE-CID", SEID: "COOKIE-SEID" } } };
    }
    else if (url.hostname === "my.115.com") value = { state: true, data: { user_id: "123", user_name: "测试账号" } };
    else if (url.pathname === "/files/get_info") {
      const fileId = url.searchParams.get("file_id");
      const row = (directories ? Object.values(directories).flat() : [...files("7"), ...files("8")])
        .find((item) => item.fid === fileId);
      value = row ? { state: true, data: { file_id: row.fid, file_name: row.n, size_byte: row.s,
        sha1: row.sha, paths: [{ file_id: "0", file_name: "根目录" }, { file_id: row.cid, file_name: "测试目录" }] } } : { state: false };
    } else if (url.pathname === "/files") {
      const cid = url.searchParams.get("cid");
      const offset = Number(url.searchParams.get("offset"));
      const suffix = url.searchParams.get("suffix") || "";
      const rows = suffix ? files(cid).filter((row) => row.fid && row.n.toLowerCase().endsWith(`.${suffix}`)) : files(cid);
      value = { state: true, cid, suffix, offset,
        path: !includePath ? undefined : [{ cid: "0", name: "根目录" }, ...(cid === "0" ? [] : [{ cid, name: "测试目录" }])], count: rows.length, data: directories ? rows.slice(offset, offset + 2) : rows };
    } else if (url.hostname === "uplb.115.com") value = { host, object: "object", policy: "policy", accessid: "access", callback: "callback", signature: "signature" };
    else if (url.hostname.endsWith(".aliyuncs.com")) {
      if (failUpload) throw new Error("network failure with secret URL");
      uploaded = true; value = { state: true, data: hasReceipt && !directories ? { file_id: uploadedRow.fid } : {} };
    } else throw new Error(`Unexpected fixture request ${url.hostname}${url.pathname}`);
    return { ok: true, status: 200, json: async () => value };
  };
  const drive = new Drive115(fetcher, null, { intervalMs: 0 });
  async function login(app = "ios") { const token = await drive.begin(app); await drive.qrImage(token.id); await drive.poll(token.id); return token; }
  return { drive, calls, login, fetcher };
}

test("13 种端的二维码、凭据换取与返回端一致，页面不接收 Cookie", async () => {
  assert.equal(LOGIN_APPS.length, 13);
  for (const app of LOGIN_APPS) {
    const { drive, calls, login } = fixture();
    await login(app.id);
    assert.equal(calls[0].url.pathname, `/api/1.0/${app.id}/1.0/token/`);
    const image = calls.find((call) => call.url.pathname.endsWith("/qrcode"));
    assert.equal(image.url.pathname, `/api/1.0/${app.id}/1.0/qrcode`);
    assert.equal(image.url.searchParams.has("client"), false);
    const status = calls.find((call) => call.url.pathname === "/get/status/");
    for (const request of [calls[0], image, status]) {
      assert.match(request.options.headers["user-agent"], QR_PLATFORMS[app.id]);
      assert.equal(request.options.headers["user-agent"], calls[0].options.headers["user-agent"]);
      assert.equal(request.options.headers.cookie, undefined);
    }
    const exchange = calls.find((call) => call.url.hostname === "passportapi.115.com");
    const endpointApp = app.id === "qios" ? "ios" : app.id;
    assert.equal(exchange.url.pathname, `/app/1.0/${endpointApp}/1.0/login/qrcode/`);
    assert.equal(new URLSearchParams(exchange.options.body).get("app"), endpointApp);
    if (app.id === "ios") assert.equal(exchange.options.headers["user-agent"], "UPhone/1.0.0");
    if (app.id === "qios") assert.equal(exchange.options.headers["user-agent"], "OfficePhone/1.0.0");
    assert.deepEqual(drive.status().account, { id: "123", name: "测试账号", app: app.id });
    assert.doesNotMatch(JSON.stringify(drive.status()), /COOKIE-|SEID|SIGN-ONLY/);
  }
});

test("选择非网页端却返回网页凭据时拒绝成功，不保存或显示错误登录端", async () => {
  const { drive, login, calls } = fixture({ returnedApp: "web" });
  for (const app of LOGIN_APPS.filter((item) => item.id !== "web")) {
    await assert.rejects(login(app.id), /115生活 · 网页.*不一致.*未保存/);
    assert.equal(drive.status().account, null);
  }
  assert.ok(!calls.some((call) => call.url.hostname === "my.115.com"));
  await assert.rejects(drive.list(), /先登录/);
});

test("返回未知端的凭据时拒绝登录且不泄漏凭据", async () => {
  const { drive, login, fetcher } = fixture();
  drive.fetcher = async (url, options) => new URL(url).pathname.endsWith("/login/qrcode/")
    ? { ok: true, json: async () => ({ state: true, data: { cookie: { UID: "123_Z9_SECRET", CID: "SECRET-CID", SEID: "SECRET-SEID" } } }) }
    : fetcher(url, options);
  await assert.rejects(login(), (error) => /无法识别.*未保存/.test(error.message) && !/SECRET/.test(error.message));
  assert.equal(drive.status().account, null);
});

test("二维码等待、过期和取消不触发登录换取", async () => {
  for (const [value, status] of [[{ code: 90038, state: false }, "waiting"], [{ code: 40199002 }, "expired"], [{ data: { status: -2 } }, "canceled"]]) {
    const { drive, fetcher, calls } = fixture();
    drive.fetcher = async (url, options) => new URL(url).pathname === "/get/status/" ? { ok: true, json: async () => value } : fetcher(url, options);
    const token = await drive.begin("android");
    assert.equal((await drive.poll(token.id)).status, status);
    assert.ok(!calls.some((call) => call.url.hostname === "passportapi.115.com"));
  }
});

test("115 长轮询返回空状态后，同一个二维码仍可确认登录", async () => {
  const { drive, fetcher, calls } = fixture();
  let statusRequests = 0;
  drive.fetcher = async (url, options) => new URL(url).pathname === "/get/status/" && ++statusRequests === 1
    ? Response.json({ code: 0, data: null })
    : fetcher(url, options);
  const token = await drive.begin("115ipad");
  assert.equal((await drive.poll(token.id)).status, "waiting");
  assert.ok(!calls.some((call) => call.url.hostname === "passportapi.115.com"));
  assert.equal((await drive.poll(token.id)).account.app, "115ipad");
});

test("不接受未知登录端、旧二维码、失效会话和账号不符的凭据", async () => {
  const { drive, login, fetcher } = fixture();
  await assert.rejects(drive.begin("unknown"), /不支持/);
  const old = await drive.begin("ios");
  await drive.begin("web");
  await assert.rejects(drive.poll(old.id), /失效/);
  drive.fetcher = async (url, options) => new URL(url).hostname === "my.115.com" ? { ok: true, json: async () => ({ data: { user_id: "999" } }) } : fetcher(url, options);
  await assert.rejects(login(), /账号核对失败/);
  assert.equal(drive.status().account, null);
  drive.logout();
  await assert.rejects(drive.list(), /先登录/);
});

test("中文、多点视频名保持原主文件名，只替换字幕扩展名", () => {
  assert.equal(cloudSubtitleName(video.name, "source.zh-TW.ASS"), "测试 JAC-090.1080p.ass");
  assert.equal(cloudSubtitleName(video.name, "source.zh-TW.ASS", true, 2), "测试 JAC-090.1080p.v2.ass");
  assert.equal(cloudSubtitleName(video.name, "source.srt", false, 3), "source.v3.srt");
  assert.throws(() => cloudSubtitleName("../video.mp4", "source.srt"), /无效/);
  assert.throws(() => cloudSubtitleName("video.mp4", "error.html"), /无效/);
});

test("上传到视频原目录，OSS 不接收 Cookie，读回名称、字节数和 SHA1 后才报成功", async () => {
  const { drive, calls, login } = fixture(); await login("os_windows");
  const result = await drive.save(video, payload);
  assert.equal(result.fileName, "测试 JAC-090.1080p.srt");
  assert.equal(result.parentId, "7");
  const init = calls.find((call) => call.url.hostname === "uplb.115.com");
  assert.equal(new URLSearchParams(init.options.body).get("target"), "U_1_7");
  const upload = calls.find((call) => call.url.hostname.endsWith(".aliyuncs.com"));
  assert.equal(upload.options.headers.cookie, undefined);
  assert.ok(upload.options.body.includes(payload.buffer));
  assert.doesNotMatch(upload.options.body.toString(), /COOKIE-SEID/);
  const lists = calls.filter((call) => call.url.pathname === "/files");
  assert.equal(lists.length, 1);
  assert.equal(lists[0].url.searchParams.get("suffix"), "srt");
  assert.equal(lists[0].url.searchParams.get("show_dir"), "0");
  assert.equal(lists[0].url.searchParams.get("cur"), "1");
  assert.deepEqual(calls.filter((call) => call.url.pathname === "/files/get_info")
    .map(({ url }) => url.searchParams.get("file_id")), ["42", "43"]);
  assert.ok(!calls.some((call) => /rename|delete|copy/.test(call.url.pathname)));
});

test("视频移动或更名和不可信上传地址都在上传前停止", async () => {
  for (const [options, error] of [[{ changedVideo: true }, /移动或更名/],
    [{ movedVideo: true }, /移动或更名/], [{ host: "https://evil.example/" }, /地址不受支持/]]) {
    const { drive, calls, login } = fixture(options); await login();
    await assert.rejects(drive.save(video, payload), error);
    assert.ok(!calls.some((call) => call.url.hostname.endsWith(".aliyuncs.com")));
  }
});

test("关闭按视频名保存后使用字幕名，并按所选名称检查冲突", async () => {
  const { drive, calls, login } = fixture({ savedName: payload.fileName });
  await login();
  const result = await drive.save(video, payload, false);
  assert.equal(result.fileName, payload.fileName);
  assert.equal(result.parentId, video.parentId);
  const init = calls.find((call) => call.url.hostname === "uplb.115.com");
  assert.equal(new URLSearchParams(init.options.body).get("filename"), payload.fileName);
  assert.equal((await drive.save(video, payload, false)).duplicate, true);
  assert.equal(calls.filter((call) => call.url.hostname === "uplb.115.com").length, 1);
});

function memoryFolder(existing = [], target = "7") {
  const rows = target === "7" ? [videoRow, ...existing] : [...existing];
  const { drive, calls, login, fetcher } = fixture({ includePath: target !== "7", directories: { "7": [videoRow], [target]: rows } });
  const uploads = [];
  drive.fetcher = async (address, options) => {
    if (new URL(address).hostname.endsWith(".aliyuncs.com")) {
      const body = options.body;
      const header = body.indexOf('filename="');
      const name = body.subarray(header).toString().match(/filename="([^"]+)"/)[1];
      const data = body.subarray(body.indexOf("\r\n\r\n", header) + 4, body.lastIndexOf("\r\n--"));
      uploads.push({ name, data });
      rows.push({ fid: String(100 + uploads.length), cid: target, n: name, s: data.length,
        sha: createHash("sha1").update(data).digest("hex") });
    }
    return fetcher(address, options);
  };
  return { drive, login, rows, uploads, calls };
}

test("115 连续单存和并发多选按实际内容去重，重新扫描识别所有版本", async () => {
  const { drive, login, uploads } = memoryFolder();
  await login();
  const base = cloudSubtitleName(video.name, payload.fileName);
  const save = text => drive.save(video, { ...payload, buffer: Buffer.from(text) });
  const first = await save("A");
  const [second, duplicate, third] = await Promise.all([save("B"), save("A"), save("C")]);
  assert.deepEqual([first.fileName, second.fileName, duplicate.fileName, third.fileName],
    [base, base.replace(".srt", ".v2.srt"), base, base.replace(".srt", ".v3.srt")]);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.id, first.id);
  assert.deepEqual(uploads.map(item => item.data.toString()), ["A", "B", "C"]);
  const scan = await drive.scanFolder("7", []);
  assert.deepEqual(scan.files[0].existingSubtitles, uploads.map(item => item.name));
});

test("115 即使版本有空位，也先跨页核对同名系列，忽略无关同内容文件", async () => {
  const base = cloudSubtitleName(video.name, payload.fileName);
  const sha = createHash("sha1").update(payload.buffer).digest("hex");
  const names = [base.toUpperCase(), "other.srt", base.replace(".srt", ".chs.srt"), base.replace(".srt", ".V3.SRT")];
  const existing = names.map((n, i) => ({ fid: String(50 + i), cid: "7", n, s: payload.buffer.length, sha: i ? sha : "F".repeat(40) }));
  const { drive, login, uploads } = memoryFolder(existing);
  await login();
  const same = await drive.save(video, payload);
  assert.equal(same.fileName, names[3]);
  assert.equal(same.duplicate, true);
  const added = await drive.save(video, { ...payload, buffer: Buffer.from("new") });
  assert.equal(added.fileName, base.replace(".srt", ".v2.srt"));
  assert.equal(uploads.length, 1);
});

test("115 按字幕名、语言预设和校时副本分别编号，不影响同目录其他影片", async () => {
  const { drive, login, uploads } = memoryFolder();
  await login();
  for (const stem of ["download.zh-TW", "影片.zh", "影片.synced", "影片2"]) {
    const item = { fileName: stem + ".srt", buffer: payload.buffer };
    assert.equal((await drive.save(video, item, false)).fileName, item.fileName);
    const other = { ...item, buffer: Buffer.from("next") };
    assert.equal((await drive.save(video, other, false)).fileName, stem + ".v2.srt");
    assert.equal((await drive.save(video, other, false)).duplicate, true);
  }
  assert.equal(uploads.length, 8);
});

test("115 列表缺少摘要时核对详情，文件身份变化不得上传", async () => {
  const { drive, login, fetcher, calls } = fixture({ existing: true });
  await login();
  drive.fetcher = async (address, options) => {
    const result = await fetcher(address, options);
    if (new URL(address).pathname !== "/files") return result;
    const page = await result.json();
    page.data[0] = { ...page.data[0], sha: undefined };
    return Response.json(page);
  };
  assert.equal((await drive.save(video, payload)).duplicate, true);
  assert.deepEqual(calls.filter(c => c.url.pathname === "/files/get_info").map(c => c.url.searchParams.get("file_id")), ["42", "43"]);
  await assert.rejects(drive.save({ ...video, sha1: "CHANGED" }, payload), /移动或更名/);
  assert.ok(!calls.some(c => c.url.hostname === "uplb.115.com"));
});

test("115 相同大小但无法核对正文时保留原文件，不创建额外版本", async () => {
  const { drive, login, calls } = memoryFolder([{
    fid: "43", cid: "7", n: cloudSubtitleName(video.name, payload.fileName), s: payload.buffer.length,
  }]);
  await login();
  await assert.rejects(drive.save(video, payload), /文件已变化/);
  assert.ok(!calls.some(c => c.url.hostname === "uplb.115.com"));
});

test("115 分开保存时以最新目录定名，跳过其他客户端新增的版本", async () => {
  const { drive, login, uploads, rows } = memoryFolder();
  await login();
  const first = await drive.save(video, payload);
  const outside = { fid: "55", cid: "7", n: first.fileName.replace(".srt", ".v2.srt"), s: 123 };
  rows.push(outside);
  const another = { ...payload, buffer: Buffer.from("another") };
  const added = await drive.save(video, another);
  assert.equal(added.fileName, first.fileName.replace(".srt", ".v3.srt"));
  assert.equal(uploads.length, 2);
  assert.equal(rows.find(row => row.fid === "55").s, 123);
});

test("上传超时或读回内容不符时报告结果不明，不自动或重复上传", async () => {
  for (const options of [{ failUpload: true }, { wrongReadback: true }]) {
    const { drive, calls, login } = fixture(options); await login();
    await assert.rejects(drive.save(video, payload), error => error.writeUnknown && /结果不明/.test(error.message));
    await assert.rejects(drive.save(video, payload), /上次上传结果不明/);
    await assert.rejects(drive.save(video, payload, false), /上次上传结果不明/);
    assert.equal(calls.filter((call) => call.url.hostname.endsWith(".aliyuncs.com")).length, 1);
  }
});

test("响应丢失后重启仍保护目标，目录延迟时只读核对，无法跨账号恢复", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "sf-pending-"));
  try {
    const f = memoryFolder();
    await f.login();
    const connect = () => {
      const drive = new Drive115(async (url, options) => {
        const response = await f.drive.fetcher(url, options);
        if (url.includes(".aliyuncs.com")) throw Error("connection lost");
        return response;
      }, null, { dataDir, intervalMs: 0 });
      drive.session = f.drive.session;
      return drive;
    };
    const first = connect();
    await assert.rejects(first.save(video, payload), error => error.writeUnknown && !!error.pendingKey);
    const drive = connect();
    const [{ key }] = drive.writes.list(drive.session);
    assert.deepEqual(drive.writes.list({ id: "999" }), []);
    await assert.rejects(drive.verifyWrite(key, "999"), /账号/);
    await assert.rejects(drive.save(video, payload), error => error.writeUnknown && error.pendingKey === key);
    const file = f.rows.pop();
    assert.deepEqual(await drive.verifyWrite(key, "123"), { missing: true });
    f.rows.push({ ...file, sha: "F".repeat(40) });
    await assert.rejects(drive.verifyWrite(key, "123"), /不符/);
    f.rows.pop();
    f.rows.push(file);
    assert.equal((await drive.verifyWrite(key, "123")).fileName, file.n);
    assert.equal(connect().writes.list(drive.session).length, 0);
    assert.equal((await drive.save(video, payload)).duplicate, true);
    assert.equal(f.uploads.length, 1);
    assert.doesNotMatch(await readFile(path.join(dataDir, "drive115-pending.json"), "utf8"), /cookie|测试字幕/i);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("115 核对未找到时只有明确指定原记录才能重传，其他内容和重名不得复用授权", async () => {
  const { drive, login, fetcher } = fixture();
  await login();
  drive.fetcher = (url, options) => url.includes(".aliyuncs.com") ? { ok: false, status: 403 } : fetcher(url, options);
  await assert.rejects(drive.save(video, payload), error => error.httpStatus === 403 && error.writeUnknown);
  const [{ key }] = drive.writes.list(drive.session);
  await assert.rejects(drive.save(video, payload, true, "123", null, "", {}, key), /结果不明/);
  assert.ok((await drive.verifyWrite(key, "123")).missing);
  drive.fetcher = fetcher;
  await assert.rejects(drive.save(video, { ...payload, buffer: Buffer.from("different") }, true, "123", null, "", {}, key), /结果不明/);
  await assert.rejects(drive.save(video, payload), /结果不明/);
  assert.ok((await drive.save(video, payload, true, "123", null, "", {}, key)).saved);
  assert.deepEqual(drive.writes.list(drive.session), []);
});

test("115 明确允许重传后，上传前网络失败不消耗本次许可", async () => {
  const { drive, login, fetcher, calls } = fixture();
  await login();
  drive.fetcher = (url, options) => url.includes(".aliyuncs.com") ? { ok: false, status: 403 } : fetcher(url, options);
  await assert.rejects(drive.save(video, payload), error => error.writeUnknown);
  const [{ key }] = drive.writes.list(drive.session);
  assert.ok((await drive.verifyWrite(key, "123")).missing);
  const retry = () => drive.save(video, payload, true, "123", null, "", {}, key);
  drive.fetcher = (url, options) => url.includes("uplb.115.com") ? { ok: false, status: 403 } : fetcher(url, options);
  await assert.rejects(retry(), error => !error.writeUnknown);
  await assert.rejects(drive.save(video, payload), error => error.writeUnknown);
  drive.fetcher = fetcher;
  assert.ok((await retry()).saved);
  assert.equal(calls.filter(call => call.url.hostname.endsWith(".aliyuncs.com")).length, 1);
});

test("115 发送后 405 和 429 在等待期内不重发也不复查目录", async () => {
  for (const status of [405, 429]) {
    const { drive, login, fetcher } = fixture();
    await login();
    let requests = 0;
    drive.fetcher = (url, options) => {
      requests++;
      return url.includes(".aliyuncs.com") ? new Response("", { status }) : fetcher(url, options);
    };
    await assert.rejects(drive.save(video, payload), error => error.writeUnknown && error.retryAt > Date.now());
    const [{ key }] = drive.writes.list(drive.session);
    const count = requests;
    await assert.rejects(drive.verifyWrite(key, "123"), error => error.retryAt > Date.now());
    await assert.rejects(drive.save(video, payload), /结果不明/);
    assert.equal(requests, count);
  }
});

test("不完整目录及失去精度的文件 ID 不能成为上传依据", async () => {
  assert.throws(() => decodeDriveEntry({ ...videoRow, fid: Number.MAX_SAFE_INTEGER + 1 }), /不完整/);
  const { drive, login, fetcher, calls } = fixture(); await login();
  drive.fetcher = async (url, options) => new URL(url).pathname === "/files" ? Response.json({
    state: true, cid: "7", suffix: "srt", offset: 0, count: 0, data: [videoRow],
  }) : fetcher(url, options);
  await assert.rejects(drive.save(video, payload), /暂时无法核对同名字幕，本次未上传/);
  assert.ok(!calls.some((call) => call.url.hostname === "uplb.115.com"));
});

test("115 无文件 ID 回执时按后缀读回，相关字幕分页变化只重读不重传", async () => {
  const rows = [videoRow, ...[44, 45, 46].map((id) => ({ fid: String(id), cid: "7", n: `字幕${id}.srt` }))];
  const { drive, calls, login, fetcher } = fixture({ directories: { "7": rows } });
  await login();
  const pages = { before: [], after: [] };
  let phase = "before";
  drive.fetcher = async (address, options) => {
    const url = new URL(address);
    if (url.hostname.endsWith(".aliyuncs.com")) {
      phase = "after";
      rows.push({ fid: "43", cid: "7", n: cloudSubtitleName(video.name, payload.fileName),
        s: payload.buffer.length, sha: createHash("sha1").update(payload.buffer).digest("hex") });
    }
    const response = await fetcher(address, options);
    if (url.pathname !== "/files") return response;
    const page = await response.json();
    pages[phase].push(page.offset);
    if (pages[phase].length === 2) page.count += 1;
    return Response.json(page);
  };
  const result = await drive.save(video, payload);
  assert.equal(result.id, "43");
  assert.deepEqual(pages, { before: [0, 2, 0, 2], after: [0, 2, 0, 2] });
  assert.equal(calls.filter(({ url }) => url.hostname.endsWith(".aliyuncs.com")).length, 1);
});

test("115 持续新增视频时只读取字幕后缀，不扫整个目录", async () => {
  const { drive, calls, login, fetcher } = fixture();
  await login();
  let videoCount = 1200;
  const reads = [];
  drive.fetcher = async (address, options) => {
    const url = new URL(address);
    videoCount += 1;
    if (url.pathname === "/files") {
      const suffix = url.searchParams.get("suffix");
      reads.push({ suffix, videoCount });
      if (!suffix) throw new Error("Full directory should not be read");
    }
    return fetcher(address, options);
  };
  assert.equal((await drive.save(video, payload)).id, "43");
  assert.deepEqual(reads, [{ suffix: "srt", videoCount: 1202 }]);
  assert.equal(calls.filter(({ url }) => url.hostname.endsWith(".aliyuncs.com")).length, 1);
});

test("115 对返回了子目录文件的后缀列表回退到原目录核对", async () => {
  const { drive, calls, login, fetcher } = fixture({ existing: true });
  await login();
  drive.fetcher = async (address, options) => {
    const url = new URL(address);
    const response = await fetcher(address, options);
    if (url.pathname !== "/files" || !url.searchParams.has("suffix")) return response;
    const page = await response.json();
    return Response.json({ ...page, data: [{ fid: "51", cid: "8", n: "子目录字幕.srt" }] });
  };
  assert.equal((await drive.save(video, payload)).duplicate, true);
  assert.deepEqual(calls.filter(({ url }) => url.pathname === "/files").map(({ url }) => url.searchParams.get("suffix")), ["srt", null]);
  assert.ok(!calls.some(({ url }) => url.hostname === "uplb.115.com"));
});

test("115 字幕列表持续变化时提示本次未上传，稳定后仍检查同名", async () => {
  const { drive, calls, login, fetcher } = fixture({ existing: true });
  await login();
  let changing = true;
  const offsets = [];
  drive.fetcher = async (address, options) => {
    const url = new URL(address);
    if (!changing || url.pathname !== "/files") return fetcher(address, options);
    const offset = Number(url.searchParams.get("offset"));
    offsets.push(offset);
    return Response.json({ state: true, cid: "7", suffix: "srt", offset, count: offset ? 3 : 2,
      data: [{ fid: String(42 + offset), cid: "7", n: `字幕${offset}.srt` }] });
  };
  await assert.rejects(drive.save(video, payload), /暂时无法核对同名字幕，本次未上传/);
  assert.deepEqual(offsets, [0, 1, 0, 1]);
  changing = false;
  assert.equal((await drive.save(video, payload)).duplicate, true);
  assert.ok(!calls.some(({ url }) => url.hostname === "uplb.115.com"));
});

test("115 保存用大页一次核对百余项的目录，浏览仍用普通页大小", async () => {
  const { drive, login, fetcher } = fixture({ existing: true });
  await login();
  const limits = [];
  drive.fetcher = async (address, options) => {
    const url = new URL(address);
    const response = await fetcher(address, options);
    if (url.pathname !== "/files") return response;
    const limit = Number(url.searchParams.get("limit"));
    limits.push(limit);
    const page = await response.json();
    const all = [...Array.from({ length: 120 }, (_, i) => ({ fid: String(100 + i), cid: "7", n: `file-${i}.srt` })), ...page.data];
    return Response.json({ ...page, count: all.length, data: all.slice(page.offset, page.offset + limit) });
  };
  assert.equal((await drive.browse("7")).entries.length, 100);
  assert.equal((await drive.save(video, payload)).duplicate, true);
  assert.deepEqual(limits, [100, 1000]);
});

test("两个同时保存请求只上传一次", async () => {
  const { drive, login, fetcher, calls } = fixture(); await login();
  let release;
  let entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const ready = new Promise((resolve) => { entered = resolve; });
  drive.fetcher = async (url, options) => {
    if (new URL(url).hostname.endsWith(".aliyuncs.com")) { entered(); await gate; }
    return fetcher(url, options);
  };
  const first = drive.save(video, payload);
  await ready;
  const second = drive.save(video, payload);
  release();
  assert.equal((await second).duplicate, true);
  assert.equal((await first).saved, true);
  assert.equal(calls.filter((call) => call.url.hostname.endsWith(".aliyuncs.com")).length, 1);
});

test("同目录的不同字幕依次保存，前一次核对结束后才开始读取下一次的目录", async () => {
  const secondVideo = { id: "44", parentId: video.parentId, name: "第二部.mkv" };
  const rows = [videoRow, { fid: secondVideo.id, cid: secondVideo.parentId, n: secondVideo.name, s: 900, sha: "VIDEO2" }];
  const { drive, login, fetcher, calls } = fixture({ directories: { [video.parentId]: rows } });
  await login();

  let allowReadback;
  let duringReadback;
  const readbackGate = new Promise((resolve) => { allowReadback = resolve; });
  const readbackStarted = new Promise((resolve) => { duringReadback = resolve; });
  let heldFirstReadback = false;
  drive.fetcher = async (address, options) => {
    const url = new URL(address);
    if (url.hostname.endsWith(".aliyuncs.com")) {
      const filename = options.body.toString().match(/filename="([^"]+)"/)[1];
      rows.push({ fid: String(50 + rows.length), cid: video.parentId, n: filename, s: payload.buffer.length,
        sha: createHash("sha1").update(payload.buffer).digest("hex") });
    }
    if (url.pathname === "/files" && rows.length === 3 && !heldFirstReadback) {
      heldFirstReadback = true;
      duringReadback();
      await readbackGate;
    }
    return fetcher(address, options);
  };

  const first = drive.save(video, payload);
  await readbackStarted;
  const requestsBefore = calls.length;
  const second = drive.save(secondVideo, payload);
  try {
    await new Promise(setImmediate);
    assert.equal(calls.length, requestsBefore);
  } finally {
    allowReadback();
    await Promise.allSettled([first, second]);
  }
  assert.equal((await first).saved, true);
  assert.equal((await second).saved, true);
});

test("115 HTTP 接口限制外部来源、写入方法及输入，退出清空当前账号", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "subtitle-115-test-"));
  const { fetcher } = fixture();
  const { server, url } = await startServer({ port: 0, dataDir, drive115Fetch: fetcher });
  try {
    const post = async (action, body) => fetch(`${url}/api/drive115/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await fetch(`${url}/api/drive115/status`, { headers: { origin: "https://outside.example" } })).status, 403);
    assert.equal((await fetch(`${url}/api/drive115/logout`)).status, 405);
    assert.equal((await fetch(`${url}/api/drive115/scan?parentId=7`)).status, 400);
    assert.equal((await fetch(`${url}/api/drive115/login`, { method: "POST", body: "app=ios" })).status, 415);
    const token = await (await post("login", { app: "harmony" })).json();
    assert.equal((await (await post("poll", token)).json()).status, "confirmed");
    const status = await (await fetch(`${url}/api/drive115/status`)).json();
    assert.equal(status.account.app, "harmony");
    assert.doesNotMatch(JSON.stringify(status), /COOKIE|SEID/);
    const scan = await (await fetch(`${url}/api/drive115/scan?parentId=7&folderName=Series`)).json();
    assert.equal(scan.files[0].parentId, "7");
    assert.equal(scan.accountId, "123");
    const empty = await (await fetch(`${url}/api/drive115/scan?parentId=7&start=2&end=501`)).json();
    assert.deepEqual(empty.files, []);
    const blank = await (await fetch(`${url}/api/drive115/scan?parentId=7&folderName=Series&start=&end=`)).json();
    assert.deepEqual(blank, scan);
    assert.equal((await fetch(`${url}/api/drive115/scan?parentId=7&start=1000&end=500`)).status, 400);
    const settings = await fetch(`${url}/api/settings`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ settings: { scanFolderExclusionRules: [`*${video.name}*`], scanVideoExclusionRules: [] } }),
    });
    assert.equal(settings.status, 200);
    const localOutput = { mode: "fixed", directory: "content://fixture/tree/output", label: "字幕" };
    const updateOutput = output => fetch(`${url}/api/settings`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ localOutput: output }),
    });
    assert.deepEqual((await (await updateOutput(localOutput)).json()).settings.scanFolderExclusionRules, [`*${video.name}*`]);
    assert.equal((await updateOutput({ ...localOutput, directory: "" })).status, 400);
    assert.deepEqual(await (await fetch(`${url}/api/drive115/scan?parentId=7&folderName=Series`)).json(), scan);
    const videoRules = await fetch(`${url}/api/settings`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ settings: { scanFolderExclusionRules: [], scanVideoExclusionRules: [`*${video.name}*`] } }),
    });
    assert.equal(videoRules.status, 200);
    assert.deepEqual((await videoRules.json()).settings.localOutput, localOutput);
    assert.deepEqual((await (await fetch(`${url}/api/drive115/scan?parentId=7`)).json()).files, []);
    assert.equal((await post("save", { resultId: "missing" })).status, 404);
    await post("logout", {});
    assert.equal((await (await fetch(`${url}/api/drive115/status`)).json()).account, null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("115 文件夹分页递归扫描，只用同目录字幕判定并遵守扫描排除规则", async () => {
  const { drive, login, calls } = fixture({ directories: {
    7: [{ ...videoRow, play_long: "8517" }, { fid: "43", cid: "7", n: "JAC-090.zh.srt" },
      { cid: "8", pid: "7", n: "Season 1" }, { cid: "9", pid: "7", n: "Extras" }],
    8: [{ fid: "50", cid: "8", n: "01.mp4" },
      { fid: "51", cid: "8", n: "02.mp4" }, { fid: "52", cid: "8", n: "02.srt" }],
  } });
  await login();
  const scan = await drive.scanFolder("7", ["Extras"], "Series");
  assert.deepEqual(scan.files.map(({ id, parentId, parentNames, existingSubtitles }) => [id, parentId, parentNames, existingSubtitles]), [
    ["42", "7", ["Series"], ["JAC-090.zh.srt"]],
    ["50", "8", ["Series", "Season 1"], []],
    ["51", "8", ["Series", "Season 1"], ["02.srt"]],
  ]);
  assert.deepEqual(scan.files.map(({ durationMs }) => durationMs), [8517000, 0, 0]);
  assert.equal(decodeDriveEntry({ ...videoRow, play_long: -1 }).durationMs, 0);
  assert.equal(decodeDriveEntry({ ...videoRow, n: "subtitle.srt", play_long: 10 }).durationMs, 0);
  assert.equal(scan.truncated, false);
  assert.equal(calls.filter(({ url }) => url.pathname === "/files").length, 4);
  await assert.rejects(drive.save(video, payload, true, "999"), /登录账号已变更/);
});

test("115 视频名和文件夹名各自匹配，扫描范围按过滤后的视频计算", async () => {
  const { drive, login, calls } = fixture({ directories: {
    7: [{ cid: "8", pid: "7", n: "中文电影" }, { cid: "9", pid: "7", n: "Extras" },
      { fid: "46", cid: "7", n: "Extras.mp4" }, { fid: "47", cid: "7", n: "片名-ChS.mp4" }],
    8: [{ fid: "48", cid: "8", n: "片名.mp4" }, { fid: "49", cid: "8", n: "片名-中文.mp4" }],
    9: [{ fid: "50", cid: "9", n: "花絮.mp4" }],
  } });
  await login();
  const scan = await drive.scanFolder("7", ["Extras*"], "", { videoExclusionRules: ["*中文*", "*-CHS.*"] });
  assert.deepEqual(scan.files.map(({ id }) => id), ["46", "48"]);
  assert.equal(calls.some(({ url }) => url.pathname === "/files" && url.searchParams.get("cid") === "9"), false);
  const second = await drive.scanFolder("7", ["Extras*"], "", { start: 2, end: 2, videoExclusionRules: ["*中文*", "*-CHS.*"] });
  assert.deepEqual(second.files.map(({ id }) => id), ["48"]);
  assert.equal(second.truncated, false);
});

test("115 大目录可全量扫描或按范围载入视频", async () => {
  function videos(parentId, start, count) {
    return Array.from({ length: count }, (_, index) => {
      const position = start + index;
      return { fid: String(10000 + position), cid: parentId, n: `Episode ${position}.mp4` };
    });
  }

  const { drive, login } = fixture({ directories: {
    7: [...videos("7", 1, 480), { cid: "8", pid: "7", n: "Series" }, { cid: "9", pid: "7", n: "Extras" },
      ...Array.from({ length: 418 }, (_, index) => ({ fid: String(50000 + index), cid: "7", n: `Readme ${index}.txt` }))],
    8: [...videos("8", 481, 700), { fid: "43", cid: "8", n: "Episode 501.srt" }],
    9: [{ fid: "44", cid: "9", n: "Sample.mp4" }],
  } });
  await login();
  const all = await drive.scanFolder("7", ["Extras"], "Collection");
  const first = await drive.scanFolder("7", ["Extras"], "Collection", { end: 500 });
  const second = await drive.scanFolder("7", ["Extras"], "Collection", { start: 501, end: 1000 });
  const last = await drive.scanFolder("7", ["Extras"], "Collection", { start: 1001 });
  const wide = await drive.scanFolder("7", ["Extras"], "Collection", { start: 101, end: 1000 });
  assert.deepEqual([all, first, second, last, wide].map(({ files, truncated }) => [files.length, truncated]),
    [[1180, false], [500, true], [500, true], [180, false], [900, true]]);
  assert.deepEqual(all.files.map(({ id }) => id),
    Array.from({ length: 1180 }, (_, index) => String(10001 + index)));
  assert.deepEqual([...first.files, ...second.files, ...last.files], all.files);
  assert.deepEqual(wide.files, all.files.slice(100, 1000));
  assert.deepEqual(second.files[0].existingSubtitles, ["Episode 501.srt"]);
  assert.equal(second.files[0].parentId, "8");
  assert.deepEqual(second.files[0].parentNames, ["Collection", "Series"]);
});

test("115 名称、添加时间及更新时间升降序，搜索分页保留真实父目录", async () => {
  const { drive, login, fetcher } = fixture();
  await login();
  const folderPath = [{ cid: "0", name: "根目录" }, { cid: "7", name: "Series" }];
  const orders = [
    ["name-asc", "file_name", "1"], ["name-desc", "file_name", "0"],
    ["oldest", "user_ptime", "1"], ["newest", "user_ptime", "0"],
    ["updated-asc", "user_utime", "1"], ["updated-desc", "user_utime", "0"],
  ];
  const requests = [];
  drive.fetcher = async (address, options) => {
    const url = new URL(address);
    if (url.pathname === "/files") {
      requests.push(url.searchParams);
      return Response.json({ state: true, offset: 0, count: 1, data: [videoRow], path: folderPath });
    }
    if (url.pathname === "/files/search") {
      const offset = Number(url.searchParams.get("offset"));
      requests.push(url.searchParams);
      const rows = [{ cid: "9", pid: "8", n: "云 & + 文件夹" }, { fid: "71", cid: "9", n: "云 & + 视频.mkv" }];
      return Response.json({ state: true, offset, count: 2, data: rows.slice(offset, offset + 1) });
    }
    return fetcher(address, options);
  };
  for (const [sort, key, direction] of orders) {
    const { path } = await drive.list("7", 0, sort);
    assert.deepEqual(path, folderPath.map(({ cid, name }) => ({ id: cid, name })));
    const params = requests.at(-1);
    assert.deepEqual([params.get("o"), params.get("asc"), params.get("fc_mix"), params.get("custom_order")], [key, direction, "0", "1"]);
  }
  const first = await drive.search("7", " 云 & + ", 0, "updated-desc");
  assert.equal(first.nextOffset, 1);
  const second = await drive.search("7", "云 & +", first.nextOffset, "updated-desc");
  assert.equal(second.nextOffset, null);
  assert.deepEqual([...first.entries, ...second.entries].map(({ directory, video, parentId }) => [directory, video, parentId]),
    [[true, false, "8"], [false, true, "9"]]);
  assert.deepEqual(requests.slice(-2).map((params) => [params.get("cid"), params.get("search_value"), params.get("show_dir"), params.get("o"), params.get("asc"), params.get("offset")]),
    [["7", "云 & +", "1", "user_utime", "0", "0"], ["7", "云 & +", "1", "user_utime", "0", "1"]]);
  await assert.rejects(drive.search("7", "   "), /搜索词/);
  await assert.rejects(drive.list("7", 0, "unknown"), /排序方式无效/);
});

test("115 浏览排序包含置顶项和系统目录，并在重新排序后分页", async () => {
  const { drive, login, fetcher } = fixture();
  await login();
  const rows = [
    { cid: "8", pid: "7", n: "Folder 101", tp: "101", te: "1", is_top: 1 },
    { cid: "9", pid: "7", n: "Folder 100", tp: "100", user_utime: "2" },
    ...Array.from({ length: 99 }, (_, index) => ({ cid: String(index + 10), pid: "7", n: `Folder ${index + 1}`, tp: index + 1, te: 101 - index })),
    { ...videoRow, tp: 1, te: 200, fid: "120" },
  ];
  drive.fetcher = async (address, options) => {
    const url = new URL(address);
    if (url.pathname !== "/files") return fetcher(address, options);
    const offset = Number(url.searchParams.get("offset"));
    return Response.json({ state: true, sys_count: 1, offset, count: rows.length, data: rows.slice(offset, offset + 79) });
  };
  for (const sort of ["name-asc", "oldest", "updated-desc"]) {
    const { entries, nextOffset } = await drive.browse("7", 0, sort);
    assert.equal(nextOffset, 100);
    assert.equal(entries[0].name, "Folder 1");
    assert.equal(entries.at(-1).name, "Folder 100");
    const next = await drive.browse("7", nextOffset, sort);
    assert.deepEqual(next.entries.map(item => item.name), ["Folder 101", video.name]);
  }
  for (const sort of ["name-desc", "newest", "updated-asc"]) {
    const { entries } = await drive.browse("7", 0, sort);
    assert.deepEqual(entries.slice(0, 2).map(item => item.name), ["Folder 101", "Folder 100"]);
    assert.equal(entries.at(-1).name, "Folder 2");
  }
});

test("115 另存独立核对源视频和目录，按目的目录去重、编号并读回", async () => {
  const { drive, login, calls, uploads } = memoryFolder([], "8");
  await login();
  const folder = { id: "8", name: "测试目录", parentId: "0", accountId: "123" };
  const save = (source, data, name) => drive.save(source, data, true, "123", folder, name);
  assert.equal((await save(video, payload)).parentId, "8");
  assert.ok((await save(video, payload)).duplicate);
  assert.match((await save(video, { ...payload, buffer: Buffer.from("other") })).fileName, /\.v2\.srt$/);
  assert.equal((await save(null, payload)).fileName, payload.fileName);
  assert.equal((await save(null, payload, "Local.mp4")).fileName, "Local.srt");
  assert.equal(uploads.length, 4);
  const targets = calls.filter(c => c.url.hostname === "uplb.115.com").map(c => new URLSearchParams(c.options.body).get("target"));
  assert.deepEqual(targets, Array(4).fill("U_1_8"));
});

test("115 另选目录在账号、源视频或目录身份改变时禁止上传", async () => {
  const { drive, login, calls } = memoryFolder([], "8");
  await login();
  const folder = { id: "8", name: "测试目录", parentId: "0", accountId: "123" };
  for (const change of [{ accountId: "9" }, { name: "原名" }, { parentId: "6" }]) {
    await assert.rejects(drive.save(video, payload, true, "123", { ...folder, ...change }), /输出目录/);
  }
  await assert.rejects(drive.save({ ...video, parentId: "8" }, payload, true, "123", folder), /视频已移动/);
  await assert.rejects(drive.save(null, payload, true, "123", folder, "../x.mp4"), /无效/);
  assert.ok(!calls.some(c => c.url.hostname === "uplb.115.com"));
});

test("保存前核对触发 405/429 时同账号停止后续保存、扫描和指纹读取", async () => {
  for (const status of [405, 429]) {
    const { drive, login } = fixture();
    await login();
    let calls = 0;
    drive.fetcher = async () => {
      calls++;
      return status === 405 ? new Response("", { status, headers: { "Retry-After": "90" } })
        : Response.json({ state: false, errno: 429 });
    };
    const limited = error => error.httpStatus === status && error.retryAt > Date.now();
    await assert.rejects(drive.save(video, payload), limited);
    await assert.rejects(drive.save(video, payload), limited);
    await assert.rejects(drive.directory.page("7", 0, "name-asc"), limited);
    await assert.rejects(drive.readFile(video.id), limited);
    assert.equal(calls, 1);
  }
});

test("115 扫描 → 本地库匹配、简繁和偏移 → 分次保存、多选查重 → 重扫后继续补版本", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "sf-flow-"));
  const root = path.join(dataDir, "library");
  await mkdir(root);
  const original = "1\n00:00:01,000 --> 00:00:04,000\n" + "門牌測試".repeat(2100) + "\n";
  const file = path.join(root, "JAC-090.zh.srt");
  await writeFile(file, original);
  const { drive, login, uploads } = memoryFolder();
  await login();
  const { server, url, library, drive115 } = await startServer({ port: 0, dataDir, drive115Fetch: drive.fetcher });
  t.after(async () => {
    library.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  drive115.session = drive.session;
  drive115.directory.intervalMs = 0;
  const get = async (endpoint, options) => {
    const response = await fetch(url + "/api/" + endpoint, options);
    const result = await response.json();
    assert.ok(response.ok, JSON.stringify(result).slice(0, 120));
    return result;
  };
  await library.refresh({ add: [root] });
  const scan = async () => (await get("drive115/scan?parentId=7")).files[0];
  const video = await scan();
  assert.deepEqual(video.existingSubtitles, []);
  const query = new URLSearchParams({ q: "JAC-090", source: "local", videoFileName: video.name, batch: "1", remote115: "1" });
  const [{ id }] = (await get("search?" + query)).results;
  const preview = await get("preview?convert=zh-CN&offset=500&id=" + id);
  assert.match(preview.text, /门牌测试/);
  const save = offset => get("drive115/save", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ video, resultId: id, accountId: "123", conversion: "zh-CN", offset, matchVideoName: true }) });
  await save(500);
  assert.equal(uploads[0].data.toString(), preview.text);
  assert.equal((await scan()).existingSubtitles.length, 1);
  const [same, second] = await Promise.all([save(500), save(1500)]);
  assert.equal(same.duplicate, true);
  assert.match(second.fileName, /\.v2\.srt$/);
  assert.match((await save(2500)).fileName, /\.v3\.srt$/);
  assert.deepEqual((await scan()).existingSubtitles, uploads.map(item => item.name));
  assert.equal(uploads.length, 3);
  assert.equal(await readFile(file, "utf8"), original);
});

test("115 上传接口响应丢失，跨请求核对原批次且不重传", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "sf-verify-"));
  const f = memoryFolder();
  await f.login();
  const service = await startServer({ port: 0, dataDir, drive115Fetch: async (url, options) => {
    const response = await f.drive.fetcher(url, options);
    if (url.includes(".aliyuncs.com")) throw Error("lost");
    return response;
  } });
  t.after(async () => {
    service.library.close();
    service.server.closeAllConnections();
    await new Promise(resolve => service.server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  service.drive115.session = f.drive.session;
  service.drive115.directory.intervalMs = 0;
  const root = path.join(dataDir, "library");
  await mkdir(root);
  await writeFile(path.join(root, "JAC-090.srt"), "1\n00:00:00,000 --> 00:00:03,000\n" + "测试".repeat(4200));
  await service.library.refresh({ add: [root] });
  const call = async (route, body) => (await fetch(service.url + "/api/" + route, body && {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  })).json();
  const [{ id }] = (await call("search?q=JAC-090&source=group:local")).results;
  const { contentHash } = await call("preview?batch=1&id=" + id);
  const request = { video, accountId: "123", taskId: "test-task", automatic: true, resultId: id, expectedHash: contentHash };
  assert.equal((await call("drive115/save", { ...request, expectedHash: "different" })).failureKind, "changed");
  assert.equal(f.uploads.length, 0);
  const error = await call("drive115/save", request);
  assert.equal(error.writeUnknown, true);
  assert.equal((await call("drive115/save", request)).pendingKey, error.pendingKey);
  const { accountId, rows } = await call("drive115/pending");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].key, error.pendingKey);
  const saved = await call("drive115/verify", { accountId, key: error.pendingKey });
  assert.equal(saved.saved, true);
  assert.equal(saved.context.taskId, request.taskId);
  assert.equal(saved.context.contentHash, contentHash);
  assert.equal(saved.context.resultId, id);
  assert.equal(saved.context.automatic, true);
  assert.equal((await call("drive115/pending")).rows.length, 0);
  assert.equal(f.uploads.length, 1);
});

test("监测、手动扫描与保存共用目录队列和已确认的页长限制，保存不读旧缓存", async () => {
  for (const monitorFirst of [true, false]) {
    const { drive, login, fetcher } = fixture({ existing: true, includePath: true });
    await login();
    const limits = [], stages = [];
    drive.directory.onRead = event => stages.push(event.stage);
    drive.fetcher = async (address, options) => {
      const url = new URL(address);
      if (url.pathname === "/files") {
        const size = Number(url.searchParams.get("limit"));
        limits.push(size);
        if (size > 100) return Response.json({ error: "limit too large" }, { status: 400 });
      }
      return fetcher(address, options);
    };
    if (monitorFirst) {
      const root = { id: "7", accountId: "123", parentId: "0", name: "测试目录" };
      assert.equal((await drive.directory.monitor(root, {})).length, 1);
      assert.equal((await drive.scanFolder("7", [])).files.length, 1);
    }
    assert.equal((await drive.save(video, payload)).duplicate, true);
    assert.deepEqual(limits, monitorFirst ? [500, 100, 100, 100] : [1000, 100]);
    assert.deepEqual(stages, monitorFirst ? ["scan", "scan", "scan", "save"] : ["save", "save"]);
  }
});
