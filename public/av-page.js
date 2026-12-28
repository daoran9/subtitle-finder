// 两端共用原站页面判定。只读取页面，验证控件由用户操作。
(() => {
  if (location.origin !== "https://www.avsubtitles.com") return null;
  if (document.querySelector("#challenge-form,#challenge-running,#challenge-stage,iframe[src*='challenges.cloudflare.com/']") ||
      /just a moment|attention required.*cloudflare|请稍候/i.test(document.title) ||
      window._cf_chl_opt && !document.querySelector('a[href="/logout"],a[href="/login.php"]')) {
    return { challenge: true };
  }
  const a = Array.from(document.links).filter(a => a.origin === location.origin);
  const signed = a.some(a => ["/logout","/logout.php"].includes(a.pathname));
  const guest = a.some(a => ["/login","/login.php"].includes(a.pathname)) ||
    (location.pathname.startsWith("/login") && !!document.querySelector("input[type=password]"));
  if (!signed && !guest) return null;
  const links = a.filter(a => /^[/]movie[0-9]+[/]/.test(a.pathname)).slice(0,150)
    .map(a => [a.pathname,a.textContent.trim().slice(0,300)]);
  const sample = (document.getElementById("subtitles_content_preview")?.innerText || "").slice(0,4000);
  return { signed, guest, links, sample };
})()
