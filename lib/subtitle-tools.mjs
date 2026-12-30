import { markupFormat, markupCues } from "./subtitle-markup.mjs";
export { markupToSrt as samiToSrt } from "./subtitle-markup.mjs";
import OpenCC from "opencc-js";
import { parseCustomConversionDictionary } from "../public/conversion-dictionary.js";

export { parseCustomConversionDictionary } from "../public/conversion-dictionary.js";

const logger = {
  info: (...args) => console.info("[SubtitleFinderSubtitleTools]", ...args),
};

let simplifiedConverter = null;
let traditionalConverter = null;

/*
 * ================================================================================
 * 步骤1：校验字幕结构
 * ================================================================================
 * 目标：
 * 1) 拒绝网页、空文件和没有有效时间轴的伪字幕
 * 2) 将语言不符保留为提示，不阻止用户预览和手动下载
 * 3) 统计有效对白、时长和语言信号，供预览与批量下载复用
 */
export function validateSubtitleText(text, options = {}) {
  logger.info("开始校验字幕结构...");

  // 1.1 读取格式并排除明显网页或二进制文本
  const source = String(text || "").replace(/^\uFEFF/, "");
  const fileName = String(options.fileName || "subtitle.srt");
  const extension = getExtension(fileName);
  if (!source.trim()) {
    const result = invalidResult("字幕内容为空", extension);
    logger.info("校验字幕结构完成: empty");
    return result;
  }
  if (looksBinary(source)) return invalidResult("非有效文本字幕，已排除", extension, "binary");
  const markup = markupFormat(source);
  if (!markup && looksLikeHtml(source, options.contentType)) {
    const result = invalidResult("下载内容是网页，不是字幕文件", extension, "html");
    logger.info("校验字幕结构完成: html");
    return result;
  }
  // 1.2 按格式提取时间轴和对白
  const parsed = parseTimedSubtitle(source, extension, options.language);
  if (!parsed.cues.length) {
    const result = invalidResult("没有找到有效字幕时间轴", parsed.format || extension);
    logger.info("校验字幕结构完成: no cues");
    return result;
  }

  // 1.3 检查时间范围和有效对白
  const validCues = parsed.cues.filter((cue) => (
    Number.isFinite(cue.start) &&
    Number.isFinite(cue.end) &&
    cue.start >= 0 &&
    cue.end > cue.start &&
    cue.end <= 172800 &&
    stripSubtitleMarkup(cue.text).length > 0
  ));
  if (!validCues.length) {
    const result = invalidResult("字幕时间轴或对白无效", parsed.format);
    logger.info("校验字幕结构完成: invalid cues");
    return result;
  }

  // 1.4 识别目标语言是否明显不匹配，但不把有效字幕当作无效文件
  const dialogue = validCues.map((cue) => ({ start: cue.start, text: stripSubtitleMarkup(cue.text) }));
  const dialogueText = dialogue.map((cue) => cue.text).join("\n");
  // U+FFFD 的 UTF-8 字节误读为 GB18030 或 Windows-1252 时也会留下乱码。
  const damageMarkers = dialogueText.match(/\uFFFD|锟斤拷|ï¿½/g)?.length || 0;
  if (damageMarkers >= 10 && damageMarkers >= dialogueText.replace(/\s/g, "").length * 0.05) {
    logger.info("校验字幕结构完成: 乱码");
    return invalidResult("字幕正文含大量乱码，请尝试其他结果", parsed.format);
  }
  const language = analyzeTextLanguage(dialogueText, options.language);

  // 1.5 返回可展示的校验摘要，并将语言不符作为非阻断提示
  const warnings = [];
  if (language.match === false && language.message) warnings.push(language.message);
  if (validCues.length < parsed.cues.length) warnings.push(`${parsed.cues.length - validCues.length} 条时间轴无效`);
  if (validCues.length < 3) warnings.push("字幕条目较少");
  const durationSeconds = Math.max(...validCues.map((cue) => cue.end));
  const result = {
    valid: true,
    format: parsed.format,
    cueCount: validCues.length,
    dialogueChars: dialogueText.replace(/\s/g, "").length,
    durationSeconds,
    spanSeconds: durationSeconds - Math.min(...validCues.map((cue) => cue.start)),
    ...scoreDialogueRecommendation(dialogue),
    ...(options.includeDialogue ? { dialogueText } : {}),
    warnings,
    language,
  };
  logger.info("校验字幕结构完成", result.format, result.cueCount);
  return result;
}

function scoreDialogueRecommendation(dialogue) {
  const sourcePattern = /色花|(?:^|\D)98堂|(?:^|[^a-z0-9])(?:sehua(?:tang)?|98t)(?=$|[^a-z0-9])/i;
  const descriptions = new Set();
  const openingDescriptions = new Set();
  let hasSourceMarker = false;
  for (const cue of dialogue) {
    const text = cue.text.normalize("NFKC");
    hasSourceMarker = hasSourceMarker || sourcePattern.test(text);
    for (const [, phrase] of text.matchAll(/\(([^()]+)\)/g)) {
      const description = phrase.trim().toLowerCase();
      if (/^(?:[网網]友上[传傳]|用[户戶]上[传傳]|[简簡][体體](?:中文)?|繁[体體](?:中文)?|[简簡]中|繁中|中英|英文|日文|[简簡]英|繁英|chs|cht|zh[-_ ]?(?:cn|tw)|\d+(?:\.\d+)?\s*fps)$/i.test(description)) continue;
      if (!/[\u3040-\u30ff\u3400-\u9fff].*[\u3040-\u30ff\u3400-\u9fff]|[a-z]{2,}\s+[a-z]{2,}/i.test(description)) continue;
      descriptions.add(description);
      if (cue.start < 300) openingDescriptions.add(description);
    }
  }
  return {
    recommendationRank: Number(hasSourceMarker) * 2 + Number(descriptions.size > 0),
    descriptionCount: descriptions.size,
    openingDescriptionCount: openingDescriptions.size,
  };
}

export function incompleteSubtitleReason(validation, videoDurationMs) {
  const { cueCount, dialogueChars, durationSeconds, spanSeconds } = validation;
  const videoSeconds = Number(videoDurationMs) / 1000;
  if (videoSeconds >= 1200 && durationSeconds < Math.min(480, videoSeconds * 0.2)
    && (cueCount < 40 || dialogueChars < 350)) return "字幕时间轴只覆盖视频开头的一小段";
  if ((!videoSeconds || videoSeconds >= 300) && cueCount <= 3 && dialogueChars < 100 && spanSeconds < 45) {
    return "字幕只有极少对白和时间轴";
  }
  return "";
}

/*
 * ================================================================================
 * 步骤2：转换字幕简繁体
 * ================================================================================
 * 目标：
 * 1) 用 OpenCC 词库转换字幕文本
 * 2) 保留原时间轴、样式和换行结构
 */
export function convertSubtitleChinese(text, targetLanguage, options = {}) {
  logger.info("开始转换字幕简繁体...", targetLanguage);

  // 2.1 解析自定义词库并用占位符保护指定词组
  const customEntries = parseCustomConversionDictionary(options.customDictionary || "");
  const directionEntries = customEntries
    .map((entry) => targetLanguage === "zh-TW"
      ? { source: entry.simplified, target: entry.traditional }
      : { source: entry.traditional, target: entry.simplified })
    .filter((entry) => entry.source && entry.target)
    .sort((left, right) => right.source.length - left.source.length);
  let protectedText = String(text || "");
  const placeholders = [];
  for (const entry of directionEntries) {
    const placeholder = `\uE000SUBTITLEFINDER${placeholders.length}\uE001`;
    const replaced = replaceAllLiteral(protectedText, entry.source, placeholder);
    if (replaced !== protectedText) {
      protectedText = replaced;
      placeholders.push({ placeholder, target: entry.target });
    }
  }

  // 2.2 使用标准简繁转换配置，保留原字幕的地区词汇
  let converter;
  if (targetLanguage === "zh-CN") {
    simplifiedConverter ||= OpenCC.Converter({ from: "t", to: "cn" });
    converter = simplifiedConverter;
  } else if (targetLanguage === "zh-TW") {
    traditionalConverter ||= OpenCC.Converter({ from: "cn", to: "tw" });
    converter = traditionalConverter;
  } else {
    throw new Error("不支持的字幕转换目标");
  }

  // 2.3 恢复用户指定的目标词组
  let result = converter(protectedText);
  for (const entry of placeholders) {
    result = replaceAllLiteral(result, entry.placeholder, entry.target);
  }
  logger.info("转换字幕简繁体完成", result.length);
  return result;
}

function replaceAllLiteral(value, source, target) {
  // 3.2 按字面量替换，避免词条被当成正则表达式
  return source ? String(value).split(source).join(target) : String(value);
}

export function buildConvertedSubtitleFileName(fileName, targetLanguage) {
  // 2.3 替换已有语言后缀并保留字幕扩展名
  const safeName = String(fileName || "subtitle.srt").split(/[\\/]/).pop() || "subtitle.srt";
  const extension = getExtension(safeName) || ".srt";
  const suffix = targetLanguage === "zh-TW" ? "cht" : "chs";
  let baseName = extension ? safeName.slice(0, -extension.length) : safeName;
  baseName = baseName.replace(/[ ._-](?:chs|cht|zh(?:[ ._-]?(?:cn|tw|hans|hant))?|sc|tc)$/i, "");
  return `${baseName}.${suffix}${extension}`;
}

export function parseTimedSubtitle(source, extension, language) {
  const format = markupFormat(source);
  if (format) return { format, cues: markupCues(source, format, language) };
  // 1.6 根据扩展名和内容特征选择解析器
  if (extension === ".ass" || extension === ".ssa" || /^\s*\[(?:Script Info|Events)\]/im.test(source)) {
    return { format: extension === ".ssa" ? "SSA" : "ASS", cues: parseAssCues(source) };
  }
  if (extension === ".vtt" || /^WEBVTT\b/im.test(source)) {
    return { format: "VTT", cues: parseArrowCues(source) };
  }
  if (extension === ".sub" && /\{\d+\}\{\d+\}/.test(source)) {
    return { format: "MicroDVD SUB", cues: parseMicroDvdCues(source) };
  }
  return { format: "SRT", cues: parseArrowCues(source) };
}

function parseArrowCues(source) {
  // 1.7 解析 SRT 和 WebVTT 的箭头时间轴
  const cues = [];
  const pattern = /(?:^|\n)\s*(?:\d+\s*\n)?\s*((?:\d{1,2}:)?\d{1,2}:\d{2}(?:[,.]\d{1,3})?)\s*-->\s*((?:\d{1,2}:)?\d{1,2}:\d{2}(?:[,.]\d{1,3})?)[^\n]*\n([\s\S]*?)(?=\n\s*\n|$)/g;
  for (const match of source.replace(/\r\n?/g, "\n").matchAll(pattern)) {
    cues.push({ start: parseClock(match[1]), end: parseClock(match[2]), text: match[3] });
  }
  return cues;
}

function parseAssCues(source) {
  // 1.8 按 Events Format 字段定位 ASS/SSA 的时间和对白列
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const cues = [];
  let inEvents = false;
  let fields = [];
  for (const line of lines) {
    if (/^\s*\[Events\]\s*$/i.test(line)) {
      inEvents = true;
      continue;
    }
    if (/^\s*\[/.test(line) && !/^\s*\[Events\]\s*$/i.test(line)) inEvents = false;
    if (!inEvents) continue;
    const formatMatch = line.match(/^\s*Format\s*:\s*(.+)$/i);
    if (formatMatch) {
      fields = formatMatch[1].split(",").map((item) => item.trim().toLowerCase());
      continue;
    }
    const dialogueMatch = line.match(/^\s*Dialogue\s*:\s*(.*)$/i);
    if (!dialogueMatch) continue;
    const startIndex = fields.indexOf("start");
    const endIndex = fields.indexOf("end");
    const textIndex = fields.indexOf("text");
    const expectedFields = fields.length || 10;
    const parts = splitLimited(dialogueMatch[1], expectedFields);
    cues.push({
      start: parseClock(parts[startIndex >= 0 ? startIndex : 1]),
      end: parseClock(parts[endIndex >= 0 ? endIndex : 2]),
      text: parts[textIndex >= 0 ? textIndex : 9] || "",
    });
  }
  return cues;
}

function parseMicroDvdCues(source) {
  // 1.9 优先使用 MicroDVD 文件声明的帧率，未声明时沿用 25fps
  const cues = [];
  let fps = 25;
  for (const line of source.split(/\r?\n/)) {
    const match = line.match(/^\{(\d+)\}\{(\d+)\}(.*)$/);
    if (!match) continue;
    if (!cues.length && match[1] === match[2] && Number(match[1]) <= 1 && Number(match[3]) > 0 && Number(match[3]) <= 240) {
      fps = Number(match[3]);
      continue;
    }
    cues.push({ start: Number(match[1]) / fps, end: Number(match[2]) / fps, text: match[3].replace(/\|/g, "\n") });
  }
  return cues;
}

function splitLimited(value, count) {
  // 1.10 只切分前 N-1 个逗号，保留对白中的逗号
  const output = [];
  let remaining = String(value || "");
  for (let index = 1; index < count; index += 1) {
    const commaIndex = remaining.indexOf(",");
    if (commaIndex < 0) break;
    output.push(remaining.slice(0, commaIndex));
    remaining = remaining.slice(commaIndex + 1);
  }
  output.push(remaining);
  return output;
}

function parseClock(value) {
  // 1.11 将 SRT、VTT 和 ASS 时间统一为秒
  const parts = String(value || "").trim().replace(",", ".").split(":");
  if (parts.length < 2 || parts.length > 3) return Number.NaN;
  const seconds = Number(parts.pop());
  const minutes = Number(parts.pop());
  const hours = parts.length ? Number(parts.pop()) : 0;
  if (![hours, minutes, seconds].every(Number.isFinite)) return Number.NaN;
  return hours * 3600 + minutes * 60 + seconds;
}

function analyzeTextLanguage(text, requestedLanguage) {
  // 1.12 统计汉字、假名和拉丁字母，识别明显语言错配
  const value = String(text || "");
  const han = (value.match(/[\u3400-\u9fff]/g) || []).length;
  const kana = (value.match(/[\u3040-\u30ff]/g) || []).length;
  const latin = (value.match(/[A-Za-z]/g) || []).length;
  const meaningful = han + kana + latin;
  let match = meaningful < 40 ? null : true;
  let message = "";
  if ((requestedLanguage === "zh-CN" || requestedLanguage === "zh-TW") && meaningful >= 40 && han < 4 && latin > 30) {
    match = false;
    message = "字幕内容与所选中文语言不符";
  } else if (requestedLanguage === "en" && meaningful >= 40 && latin < 8 && han > 30 && kana === 0) {
    match = false;
    message = "字幕内容与所选英文语言不符";
  } else if (requestedLanguage === "ja" && meaningful >= 40 && kana === 0 && han < 4 && latin > 30) {
    match = false;
    message = "字幕内容与所选日文语言不符";
  }
  return { match, han, kana, latin, message };
}

function stripSubtitleMarkup(value) {
  // 1.13 清理样式标记，只保留可见对白
  return String(value || "")
    .replace(/\{\\[^}]*\}/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\\[Nnh]/g, " ")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// 多文件种子的文件列表可超过 64 KiB。只核对元数据标识，不解析地址或展开目录。
export function isTorrent(buffer) {
  if (!buffer || buffer[0] !== 100) return false;
  const info = buffer.indexOf("4:infod");
  if (info < 0) return false;
  const length = buffer.indexOf("12:piece lengthi", info);
  const pieces = buffer.indexOf("6:pieces", info);
  return length >= 0 && pieces >= 0 &&
    /^12:piece lengthi\d+e/.test(buffer.subarray(length, length + 40).toString("latin1")) &&
    /^6:pieces\d+:/.test(buffer.subarray(pieces, pieces + 32).toString("latin1"));
}

function looksLikeHtml(source, contentType) {
  // 误标 MIME 的字幕只允许有限的排版标签，脚本和嵌入网页仍拦截。
  const plain = source.replace(/<\/?(?:i|b|u|s|ruby|rt)>|<br\s*\/?>|<font(?:\s+color=["']?#[0-9a-f]{6}["']?)?>|<\/font>/gi, "");
  if (/<(?:!doctype\s+html|html|body|head|script|iframe|form|div|title|meta|a|object|embed|style|svg|img|link)\b[^>]*>/i.test(plain)) return true;
  if (!/text\/html/i.test(String(contentType || ""))) return false;
  return /<[^>]+>/.test(plain) || !/^\s*(?:WEBVTT\b|\[(?:Script Info|Events)\]|(?:\d+\s*\r?\n)?\d{1,2}:\d{2}:\d{2}[,.]\d{3}[ \t]*-->[ \t]*\d{1,2}:\d{2}:\d{2}[,.]\d{3}[ \t]*\r?\n\s*\S)/.test(plain);
}

function looksBinary(source) {
  // 1.15 控制字符比例过高时视为二进制内容
  const sample = source.slice(0, 4096);
  const controls = (sample.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g) || []).length;
  return controls > Math.max(4, sample.length * 0.02);
}

function invalidResult(message, format, reason) {
  // 1.16 返回统一失败结构
  return { valid: false, format: String(format || "").replace(/^\./, "").toUpperCase(), cueCount: 0, durationSeconds: 0, warnings: [], message, reason };
}

function getExtension(fileName) {
  // 1.17 读取字幕扩展名
  const safeName = String(fileName || "").split(/[\\/]/).pop() || "";
  const index = safeName.lastIndexOf(".");
  return index > 0 ? safeName.slice(index).toLowerCase() : "";
}

// 每个 Class 是独立语言轨。空白 SYNC 结束上一句，不能作为对白。
