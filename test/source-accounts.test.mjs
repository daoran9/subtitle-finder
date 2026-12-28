import { createAvQueue } from "../public/av-verification.js";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { mobileStorage } from "../lib/drive115-vault.mjs";
import { SourceAccounts } from "../lib/source-accounts.mjs";

test("Addic7ed 仅保存已确认会话，重启恢复，取消不覆盖，退出不影响 ASSRT", async t => {
  const dir = await mkdtemp(join(tmpdir(), "addic-vault-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = randomBytes(32).toString("base64");
  const open = () => {
    const channel = new EventEmitter();
    const accounts = new SourceAccounts(dir, mobileStorage(channel));
    channel.emit("subtitle-finder:vault", key);
    accounts.restore();
    return accounts;
  };
  const a = open();
  a.store("token", "other-token");
  a.readPage = async () => ({ signed: true, cookie: "sid=private" });
  const status = await a.change({ action: "addicLogin", remember: true });
  assert.ok(status.addic && status.rememberAddic);
  assert.ok(!JSON.stringify(status).includes("private"));
  assert.ok(!(await readFile(join(dir, "source-accounts.bin"))).includes("private"));
  const b = open();
  assert.equal(b.addic, "sid=private");
  b.readPage = async () => ({ signed: false, cookie: "sid=guest" });
  await assert.rejects(b.change({ action: "addicLogin", remember: true }));
  assert.equal(b.addic, "sid=private");
  await b.change({ action: "addicLogout" });
  assert.equal(open().addic, "");
  assert.equal(open().token, "other-token");
  await a.change({ action: "addicLogin", remember: false });
  assert.equal(open().addic, "");
});

test("Android 密钥延迟解封、独立记住账号和 Token、重启恢复与按源清除", async t => {
  const root = await mkdtemp(join(tmpdir(), "source-vault-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const key = randomBytes(32);
  const bridge = new EventEmitter();
  const open = () => new SourceAccounts(root, mobileStorage(bridge), async url =>
    url.includes("/profile/") ? new Response('<a href="/logout">Logout</a>') :
      Response.json({ status: 0, user: { quota: 0 } }));
  const unlock = () => bridge.emit("subtitle-finder:vault", key.toString("base64"));
  const first = open();
  const token = "fake-user-token";
  const cookie = "sid=fake-session";
  await assert.rejects(first.change({ action: "check", token, remember: true }), /安全存储/);
  unlock();
  assert.equal((await first.change({ action: "check", token, remember: true })).quota, 0);
  first.offer("one", cookie);
  const status = await first.change({ action: "login", remember: true, id: "one" });
  assert.ok(!JSON.stringify(status).includes("fake"));
  await assert.rejects(first.change({ action: "login", remember: true, id: "one" }), /过期/);
  const file = join(root, "source-accounts.bin");
  const bytes = await readFile(file);
  for (const value of [token, cookie]) assert.equal(bytes.includes(value), false);
  const second = open();
  assert.equal(second.status().available, false);
  unlock();
  assert.equal(second.status().av, true);
  assert.equal(second.token, token);
  assert.equal(second.av.cookie, cookie);
  assert.notEqual(second.key, first.key);
  await second.change({ action: "forget" });
  const third = open();
  unlock();
  assert.equal(third.status().token, false);
  assert.equal(third.av.cookie, cookie);
  await third.change({ action: "logout" });
  await assert.rejects(readFile(file), { code: "ENOENT" });
  await third.change({ action: "check", token, remember: false });
  assert.equal(third.status().token, true);
  const fourth = open();
  unlock();
  assert.equal(fourth.status().token, false);
});

test("原站访客验证独立于账号，重启恢复、取消保留，登录和清除不会串用", async t => {
  const root = await mkdtemp(join(tmpdir(), "av-guest-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bridge = new EventEmitter();
  const key = randomBytes(32).toString("base64");
  const open = () => {
    const accounts = new SourceAccounts(root, mobileStorage(bridge));
    bridge.emit("subtitle-finder:vault", key);
    return accounts;
  };
  const first = open();
  first.readPage = async url => {
    assert.equal(url, "https://www.avsubtitles.com/");
    return { guest: true, cookie: "visitor=fake" };
  };
  const status = await first.change({ action: "verify", remember: true });
  assert.equal(status.av, false);
  assert.ok(status.guest && status.rememberAv);
  assert.ok(!(await readFile(join(root, "source-accounts.bin"))).includes("visitor=fake"));
  const second = open();
  second.readPage = async (_, cookie) => {
    assert.equal(cookie, "visitor=fake");
    throw Error("取消验证");
  };
  await assert.rejects(second.change({ action: "verify" }), /取消验证/);
  assert.ok(open().status().guest);
  second.offer("login", "sid=test", true);
  await second.change({ action: "login", id: "login", remember: true });
  const third = open();
  assert.ok(third.status().av && !third.status().guest);
  third.readPage = async () => ({ signed: true, cookie: "sid=rotated" });
  await third.change({ action: "verify", remember: false });
  assert.ok(third.status().av && !open().status().av);
  await third.change({ action: "logout" });
  assert.ok(!third.status().guest && !third.status().av);
});

test("并行批量只确认一次，逐个接续并保留其他来源，取消或切换批次拦住旧响应", async () => {
  for (const mode of ["accept", "skip", "cancel", "switch"]) {
    let active = true, prompts = 0, calls = 0, running = 0, peak = 0;
    const resume = createAvQueue({
      active: () => active,
      confirm: () => { prompts++; return mode !== "skip"; },
      notify: msg => assert.equal(msg, "取消"),
      search: async id => {
        calls++;
        peak = Math.max(peak, ++running);
        await new Promise(resolve => setImmediate(resolve));
        running--;
        if (mode === "switch") active = false;
        if (mode === "cancel") throw Error("取消");
        return { results: [{ source: "avsubtitles", id }], sourceStats: [{ source: "avsubtitles", status: "done" }] };
      },
    });
    const rows = [1, 2, 3].map(() => ({ results: [{ source: "local" }], sourceStats: [{ source: "avsubtitles" }],
      errors: ["AVSubtitles: 验证", "其他"] }));
    await Promise.all(rows.map((data, i) => resume(i, data, new AbortController())));
    assert.equal(prompts, 1);
    assert.equal(calls, mode === "accept" ? 3 : mode === "skip" ? 0 : 1);
    assert.ok(peak <= 1);
    for (const [i, row] of rows.entries()) {
      assert.equal(row.results[0].source, "local");
      assert.equal(row.results[1]?.id, mode === "accept" ? i : undefined);
      assert.equal(row.errors.length, mode === "accept" ? 1 : 2);
    }
  }
});

test("原站页面串行读取，等待中的取消和切换账号不会再请求文件", async () => {
  const accounts = new SourceAccounts("", null, null);
  const calls = [];
  let finish;
  accounts.readPage = async url => {
    calls.push(url);
    return new Promise(resolve => { finish = resolve; });
  };
  const first = accounts.openPage("first");
  const scope = { closed: false };
  const second = accounts.openPage("second", false, true, "auto", scope);
  await new Promise(resolve => setImmediate(resolve));
  scope.closed = true;
  finish({ guest: true });
  await first;
  await assert.rejects(second, /取消/);
  const third = accounts.openPage("third");
  const fourth = accounts.openPage("fourth", false, true);
  await new Promise(resolve => setImmediate(resolve));
  await accounts.change({ action: "logout" });
  finish({ guest: true });
  await assert.rejects(third, /更换/);
  await assert.rejects(fourth, /取消/);
  assert.deepEqual(calls, ["first", "third"]);
});
