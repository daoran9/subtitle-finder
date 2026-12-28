// 仅在用户确认后的原站字幕详情窗口执行。只沿原站给出的同一份字幕链接读取一次。
(async () => {
  const fail = error => ({ error });
  if (location.origin !== "https://www.avsubtitles.com") return fail("原站地址已变化");
  const subid = document.querySelector('input[name="subid"]')?.value;
  const revid = document.querySelector('input[name="revid"]')?.value;
  if (!/^\d+$/.test(subid) || !/^\d+$/.test(revid) || !location.pathname.endsWith("/" + subid)) {
    return fail("原站详情页缺少匹配的下载参数");
  }
  const options = { mode: "same-origin", redirect: "error", cache: "no-store" };
  const readNotice = async response => ({ notice: (await response.text()).slice(0, 32000), status: response.status });
  try {
    const page = await fetch("/download_page.php?" + new URLSearchParams({ subid, revid }), options);
    if (!page.ok) return readNotice(page);
    const html = await page.text();
    const link = new DOMParser().parseFromString(html, "text/html").querySelector('a[href*="download_sub.php?subid="]');
    if (!link) return { notice: html.slice(0, 32000), status: page.status };
    const url = new URL(link.getAttribute("href"), location.origin);
    if (url.origin !== location.origin || url.pathname !== "/download_sub.php" || url.searchParams.get("subid") !== subid) {
      return fail("字幕下载地址已变化");
    }
    const file = await fetch(url, options);
    const type = file.headers.get("content-type") || "application/octet-stream";
    if (!file.ok || type.includes("text/html")) return readNotice(file);
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!bytes.length || bytes.length > 4 * 1024 * 1024) return fail("下载文件为空或过大，请在原站核对");
    let raw = "";
    for (let i = 0; i < bytes.length; i += 16384) raw += String.fromCharCode(...bytes.subarray(i, i + 16384));
    return { base64: btoa(raw), type, disposition: file.headers.get("content-disposition") || "" };
  } catch {
    return fail("原站下载中断，请核对下载记录后再操作");
  }
})()
