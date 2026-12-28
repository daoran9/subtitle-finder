// 在 Android 原站窗口中读取当前公开页面。验证交给用户，页面会话留在 WebView。
(() => {
  if (location.origin !== "https://yifysubtitles.ch") return { error: "原站地址不匹配" };
  if (document.querySelector("#challenge-running, #challenge-stage, #challenge-form, .cf-turnstile") ||
      /just a moment|请稍候|正在验证/i.test(document.title)) return { challenge: true };
  if (location.pathname === "/ajax/search/") {
    try {
      const rows = JSON.parse(document.body.innerText);
      if (Array.isArray(rows)) return { movies: rows.slice(0, 12).map(r => ({ movie: r.movie, imdb: r.imdb })) };
    } catch { /* 非 JSON 页面由窗口处理 */ }
    return { error: "YIFY 未返回影片列表" };
  }
  if (location.pathname.startsWith("/movie-imdb/")) {
    const table = document.querySelector("table.other-subs");
    if (table || document.querySelector(".movie-main-title")) return { html: table?.outerHTML || "" };
    return { error: "YIFY 未返回影片页面" };
  }
  const file = document.querySelector("a.download-subtitle");
  if (!file) return { failure: "YIFY 详情页没有下载链接" };
  const url = new URL(file.href);
  const expected = location.pathname.replace(/^\/subtitles\//, "/subtitle/") + ".zip";
  if (url.origin !== location.origin || url.pathname !== expected || url.username || url.password) {
    return { error: "YIFY 下载链接与当前字幕不匹配" };
  }
  if (!window.__sfYifyDownload) {
    window.__sfYifyDownload = { pending: true };
    fetch(url, { mode: "same-origin", redirect: "error" }).then(async response => {
      if (!response.ok) return { failure: "YIFY 下载受限（HTTP " + response.status + "）" };
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!bytes.length || bytes.length > 4194304) return { error: "YIFY 文件为空或超过 4 MB" };
      let raw = "";
      for (let i = 0; i < bytes.length; i += 16384) raw += String.fromCharCode(...bytes.subarray(i, i + 16384));
      return { base64: btoa(raw) };
    }).catch(() => ({ error: "YIFY 文件读取中断" })).then(value => { window.__sfYifyDownload = value; });
  }
  return window.__sfYifyDownload;
})()
