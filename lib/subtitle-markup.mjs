import { XMLParser, XMLValidator } from "fast-xml-parser";

// 只跳过文件头的声明和注释，不把网页中嵌入的示例当作字幕。
export function markupFormat(text) {
  const head = text.replace(/^(?:\s+|<!--[^]*?-->|<\?xml\s[^]*?\?>|<!DOCTYPE\s+SAMI\s*>)*/i, "");
  if (/^[ \t]*\d{2}:\d{2}:\d{2}\.\d{2,3},\d{2}:\d{2}:\d{2}\.\d{2,3}[ \t]*$/m.test(head) &&
      !/^\s*</.test(head) && !head.includes("-->")) return "SubViewer";
  if (/^<sami(?=[\s>])/i.test(head)) return "SAMI";
  if (/^<(?:[\w.-]+:)?tt(?=[\s>])/.test(head)) return "TTML";
  return "";
}

function parseSami(text, language = "zh-CN") {
  const tracks = new Map();
  const styles = new Map();
  for (const m of text.matchAll(/\.([\w-]+)\s*\{([^{}]*)\}/g)) {
    const lang = m[2].match(/\blang\s*:\s*["']?([\w-]+)/i)?.[1];
    if (lang) styles.set(m[1].toLowerCase(), lang.toLowerCase());
  }
  const blocks = text.replace(/<!--[^]*?-->/g, "").split(/<sync\b[^>]*?\bstart\s*=\s*["']?(\d+)[^>]*>/i);
  for (let i = 1; i < blocks.length; i += 2) {
    const start = Number(blocks[i]) / 1000;
    const pieces = blocks[i + 1].split(/<p\b([^>]*)>/i);
    if (pieces.length === 1) pieces.push("", blocks[i + 1]);
    for (let j = 1; j < pieces.length; j += 2) {
      const key = pieces[j].match(/\bclass\s*=\s*["']?([^"'\s>]+)/i)?.[1]?.toLowerCase() || "";
      const line = pieces[j + 1].replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, "")
        .replace(/&(?:nbsp|#160|#xa0);/gi, " ").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"').replace(/&amp;/gi, "&").trim();
      if (!tracks.has(key)) tracks.set(key, []);
      tracks.get(key).push({ start, text: line });
    }
  }
  const keys = [...tracks.keys()].filter(k => tracks.get(k).some(c => c.text));
  const preferred = { "zh-CN": /chs|gb|cn|hans|zh-hans/, "zh-TW": /cht|big5|tw|hant/, ja: /^(?:ja|jp|jpn)/, en: /^en/ }[language];
  const tag = k => styles.get(k) || k;
  const key = keys.find(k => preferred?.test(tag(k))) ||
    (String(language).startsWith("zh") && keys.find(k => /zh|ch|cn|tw/.test(tag(k)))) || keys[0];
  const events = tracks.get(key) || [];
  return events.map(({ start, text }, i) => ({ start, text, end: events[i + 1]?.start ?? start + 3 }))
    .filter(c => c.text && c.end > c.start && c.end <= 172800);
}

function parseTtml(text) {
  if (/<!DOCTYPE|<!ENTITY/i.test(text) || XMLValidator.validate(text) !== true) return [];
  const parser = new XMLParser({ preserveOrder: true, ignoreAttributes: false, removeNSPrefix: true,
    trimValues: false, parseTagValue: false, maxNestedTags: 64 });
  const root = parser.parse(text).find(n => n.tt);
  if (!root) return [];
  const attr = root[":@"] || {};
  const [num, den] = (attr["@_frameRateMultiplier"] || "1 1").split(/\s+/).map(Number);
  const fps = Number(attr["@_frameRate"] || 30) * num / den;
  const ticks = Number(attr["@_tickRate"] || (attr["@_frameRate"] ? fps * Number(attr["@_subFrameRate"] || 1) : 1));
  function seconds(value) {
    const clock = /^(\d+):(\d{2}):(\d{2})(?:\.(\d+)|:(\d+))?$/.exec(value);
    if (clock) return clock[1] * 3600 + clock[2] * 60 + Number(clock[3]) +
      (clock[5] ? clock[5] / fps : Number("0." + (clock[4] || 0)));
    const offset = /^([\d.]+)(ms|s|m|h|f|t)$/.exec(value);
    return offset ? offset[1] * ({ ms: 0.001, s: 1, m: 60, h: 3600, f: 1 / fps, t: 1 / ticks })[offset[2]] : NaN;
  }
  const lines = nodes => nodes.map(n => n.br ? "\n" : n.span ? lines(n.span) : String(n["#text"] || "").replace(/\s+/g, " ")).join("");
  const cues = [];
  function walk(nodes, base, limit) {
    for (const n of nodes) {
      if (!n.body && !n.div && !n.p) continue;
      const a = n[":@"] || {};
      if (a["@_timeContainer"] === "seq") throw new Error("暂不支持顺序时间容器");
      const start = base + (a["@_begin"] ? seconds(a["@_begin"]) : 0);
      const end = Math.min(limit, a["@_end"] ? base + seconds(a["@_end"]) : Infinity,
        a["@_dur"] ? start + seconds(a["@_dur"]) : Infinity);
      if (!n.p) walk(n.body || n.div, start, end);
      else {
        const line = lines(n.p).trim();
        if (line && start >= 0 && end > start && end <= 172800) cues.push({ start, end, text: line });
      }
    }
  }
  walk(root.tt, 0, Infinity);
  return cues;
}

export function markupCues(text, format, language) {
  if (format === "SubViewer") {
    const clock = t => t.split(":").reduce((v, x) => v * 60 + Number(x), 0);
    const cues = [];
    const pattern = /^[ \t]*(\d{2}:\d{2}:\d{2}\.\d{2,3}),(\d{2}:\d{2}:\d{2}\.\d{2,3})[ \t]*\n([^]*?)(?=\n\s*\n|$)/;
    for (const block of text.replace(/\r/g, "").split(/\n(?=[ \t]*\d{2}:\d{2}:\d{2}\.\d{2,3},)/)) {
      const m = pattern.exec(block);
      if (!m) continue;
      const start = clock(m[1]), end = clock(m[2]);
      if (m[3].trim() && end > start && end <= 172800) cues.push({ start, end, text: m[3].replace(/\[br\]/gi, "\n").trim() });
    }
    return cues;
  }
  if (format === "SAMI") return parseSami(text, language);
  if (format !== "TTML") return [];
  try { return parseTtml(text); } catch { return []; }
}

export function markupToSrt(text, language) {
  const stamp = time => {
    const ms = Math.round(time * 1000);
    return String(Math.floor(ms / 3600000)).padStart(2, "0") + new Date(ms).toISOString().slice(13, 23).replace(".", ",");
  };
  return markupCues(text, markupFormat(text), language).map(({ start, end, text }, i) =>
    (i + 1) + "\n" + stamp(start) + " --> " + stamp(end) + "\n" + text + "\n").join("\n");
}
