// 原站管理验证和按钮状态。仅在当前字幕的下载按钮可用时继续一次。
((sid, mobile = false) => {
  if (location.origin !== "https://subhd.tv") return "blocked";
  if (location.pathname === "/a/" + sid) {
    const start = document.querySelector(".subtitle-prepare-download");
    if (!start) return "waiting";
    if (start.dataset.sid !== sid) return "blocked";
    if (!start.disabled && !start.dataset.sfRequested) {
      start.dataset.sfRequested = "1";
      start.click();
    }
    return "waiting";
  }
  if (!/^\/down\/[\w-]+$/.test(location.pathname)) return "blocked";
  const button = document.querySelector(".download-submit");
  if (!button) return "waiting";
  if (button.getAttribute("sid") !== sid) return "blocked";
  if (document.querySelector(".download-limit:not([hidden])")) return "limited";
  if (!button.dataset.sfWatching) {
    button.dataset.sfWatching = "1";
    button.addEventListener("click", () => { button.dataset.sfRequested = "1"; }, true);
    if (mobile) {
      // Android WebView 不向 DownloadListener 转发原站生成的 blob 下载。
      document.addEventListener("click", event => {
        const file = event.target.closest("a[download]");
        if (!button.dataset.sfRequested || !file || !file.href.startsWith("blob:https://subhd.tv/")) return;
        event.preventDefault();
        button.dataset.sfFile = file.href;
        button.dataset.sfName = file.download.slice(0, 255);
      }, true);
    }
  }
  if (mobile && button.dataset.sfFile) return { link: button.dataset.sfFile, name: button.dataset.sfName };
  if (!button.disabled && !button.dataset.sfRequested && !document.hidden) {
    button.dataset.sfRequested = "1";
    button.click();
  }
  return "matched";
})
