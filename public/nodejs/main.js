const { channel } = require("bridge");
const path = require("path");

async function boot() {
  /*
   * ================================================================================
   * 步骤1：启动 Android 内置服务
   * ================================================================================
   * 目标：
   * 1) 加载同步脚本生成的 Node 12 兼容服务包
   * 2) 将启动地址通知 Capacitor WebView
   */
  console.info("[subtitle-finder-mobile]", "开始启动 Android 内置服务...");

  // 1.1 加载服务包
  const { startServer, mobileStorage, mobileSubtitleLibrary } = require("./server-alt.cjs");

  // 1.2 启动本机 HTTP 服务
  const dataDir = path.join(__dirname, "..", "..", "subtitle-finder-data");
  const storage = mobileStorage(channel);
  const service = await startServer({ host: "127.0.0.1", port: 8765, dataDir, secureStorage: storage, mobileLibrary: mobileSubtitleLibrary(channel) });

  // 仅前台用户操作打开原站。Capacitor 转发密文，账号信息不交给页面脚本。
  let active;
  channel.on("subtitle-finder:av-page-result", (id, value, cookie) => {
    if (!active || active.id !== id) return;
    try {
      const page = JSON.parse(value);
      if (page.error) active.reject(new Error(page.error));
      else active.resolve({ ...page, cookie });
    } catch { active.reject(new Error("原站页面读取失败")); }
  });
  service.accounts.browserSession = true;
  service.accounts.yifyBrowser = true;
  service.accounts.resetBrowser = () => channel.send("subtitle-finder:av-stop", { id: "", reset: true });
  service.accounts.readPage = async (url, cookie, download, mode, scope) => {
    if (active) throw new Error("请先完成当前原站操作");
    if (!storage.isEncryptionAvailable()) throw new Error("设备安全存储尚未就绪");
    const id = require("crypto").randomBytes(16).toString("hex");
    const sealed = storage.encryptString(JSON.stringify({ id, url, cookie, download, mode, time: Date.now() })).toString("base64");
    let timer;
    const cancel = () => channel.send("subtitle-finder:av-stop", { id });
    if (scope) scope.stops.add(cancel);
    try {
      return await new Promise((resolve, reject) => {
        active = { id, resolve, reject };
        timer = setTimeout(() => reject(new Error("原站验证超时，请重新操作")), 300000);
        channel.send("subtitle-finder:av-page", { id, sealed });
      });
    } finally {
      if (scope) scope.stops.delete(cancel);
      clearTimeout(timer);
      active = null;
    }
  };

  channel.on("subtitle-finder:source-session", (key, userAgent) => {
    if (userAgent) service.accounts.userAgent = userAgent;
    if (typeof key === "string" && key.length === 36) service.accounts.key = key;
  });
  channel.on("subtitle-finder:av-login", (id, cookie) => service.accounts.offer(id, cookie, true));

  // 1.3 通知前端服务已就绪
  channel.send("subtitle-finder:ready", { url: service.url });
  console.info("[subtitle-finder-mobile]", "Android 内置服务启动完成", service.url);
}

boot().catch((error) => {
  console.error("[subtitle-finder-mobile]", error);
  channel.send("subtitle-finder:error", { message: String((error && error.message) || error) });
});
