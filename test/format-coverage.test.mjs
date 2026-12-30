import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { parseTimedSubtitle, validateSubtitleText } from "../lib/subtitle-tools.mjs";
import { markupToSrt } from "../lib/subtitle-markup.mjs";
import { findExistingSubtitles } from "../public/media-library.js";
import { buildSubtitleBaseName } from "../public/subtitle-rules.js";

test("误标网页的无编号字幕仍校验时间轴，禁止夹带网页", () => {
  const options = { fileName: "example.srt", contentType: "text/html" };
  const text = "00:00:01.000  -->  00:00:02.000\r\n  <i>这是一段字幕</i>\r\n";
  assert.equal(validateSubtitleText(text, options).valid, true);
  assert.equal(validateSubtitleText(text + "<iframe src='test'></iframe>", options).reason, "html");
  assert.equal(validateSubtitleText("普通文字", options).valid, false);
});

const sami = '<!-- subtitle -->\n<SAMI><HEAD><STYLE><!-- .track2 {lang:ja-JP;} --></STYLE></HEAD><BODY>' +
  '<SYNC Start=1000><P Class=ENCC>Hello<P Class=track2>こんにちは<BR>世界' +
  '<SYNC Start=2000><P Class=ENCC>Bye<SYNC Start=3500><P Class=track2>&nbsp;</BODY></SAMI>';
const ttml = '<?xml version="1.0"?><tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttp="http://www.w3.org/ns/ttml#parameter" ttp:frameRate="24">' +
  '<body><div begin="1s"><p begin="00:00:01:12" dur="1500ms">Hello <span>there</span><br/>第二行</p></div></body></tt>';

test("SMI 允许文件头注释，日文按样式或类名匹配，其他轨不截断当前字幕", () => {
  for (const source of [sami, sami.replaceAll("track2", "JPCC").replace("lang:ja-JP;", "")]) {
    assert.ok(validateSubtitleText(source, { fileName: "a.SMI", language: "ja" }).valid);
    assert.equal(markupToSrt(source, "ja"), "1\n00:00:01,000 --> 00:00:03,500\nこんにちは\n世界\n");
    assert.match(markupToSrt(source, "en"), /Bye/);
  }
  assert.equal(validateSubtitleText("<html><body>" + sami + "</body></html>").valid, false);
});

test("TTML 与 DFXP 支持嵌套偏移、帧、毫秒和换行，拒绝错误 XML 和外部实体", () => {
  for (const ext of ["ttml", "dfxp"]) {
    assert.ok(validateSubtitleText(ttml, { fileName: "a." + ext }).valid);
    assert.equal(markupToSrt(ttml), "1\n00:00:02,500 --> 00:00:04,000\nHello there\n第二行\n");
  }
  for (const text of [ttml.slice(0,-5), ttml.replace("<body>", "<body><!ENTITY foo 'x'>")]) {
    assert.equal(validateSubtitleText(text).valid, false);
  }
});

test("11 种格式的扫描边界，孤立索引不跳过，图形字幕不作为文本解析", () => {
  for (const ext of ["SRT","ASS","SSA","VTT","SUB","SMI","SAMI","SUP","TTML","DFXP"]) {
    assert.equal(findExistingSubtitles("Demo.mkv", ["Demo." + ext]).length, 1);
  }
  assert.deepEqual(findExistingSubtitles("Demo.mp4", ["Demo.idx"]), []);
  assert.deepEqual(findExistingSubtitles("Demo.mp4", ["Demo.idx","Demo.sub"]), ["Demo.sub"]);
  assert.equal(validateSubtitleText("\0".repeat(100), { fileName: "x.sup" }).valid, false);
  assert.equal(buildSubtitleBaseName("Demo.mp4"), "Demo");
  assert.equal(buildSubtitleBaseName("Demo.mp4", { preset: "media-server", language: "zh-CN" }), "Demo.zh");
});

test("MicroDVD 优先使用帧率行，ASS 精简列保留对白逗号", () => {
  assert.deepEqual(parseTimedSubtitle("{1}{1}24\n{24}{48}one|two", ".sub").cues,
    [{ start: 1, end: 2, text: "one\ntwo" }]);
  assert.equal(parseTimedSubtitle("[Events]\nFormat: Start, End, Text\nDialogue: 0:00:01.00,0:00:02.00,A,B", ".ass").cues[0].text, "A,B");
});

test("隔离 HTTP 搜索、预览和下载沿用所选语言及转换后的文件名", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-formats-"));
  const local = globalThis.fetch;
  let service;
  try {
    await writeFile(path.join(dir, "preferences.json"), JSON.stringify({ version: 1, preferences: { minSubtitleSizeKb: 0 } }));
    const fixtures = { smi: sami, sami, ttml, dfxp: ttml, sub: "[SUBTITLE]\n00:00:01.00,00:00:03.50\nHello[br]world" };
    globalThis.fetch = async url => {
      if (String(url).startsWith("https://api-shoulei-ssl.xunlei.com/")) {
        const ext = new URL(url).searchParams.get("name").split(" ")[0];
        return Response.json({ code: 0, result: "ok", data: [{ name: ext + " Demo." + ext, ext, url: "https://example.test/" + ext }] });
      }
      const ext = new URL(url).pathname.slice(1);
      return new Response(fixtures[ext], { headers: { "content-type": "text/plain" } });
    };
    const { startServer } = await import("../server.mjs?format-test");
    globalThis.fetch = local;
    service = await startServer({ port: 0, dataDir: dir });
    for (const [ext, text] of Object.entries(fixtures)) {
      const query = new URL("/api/search?source=thunder&lang=ja&q=" + ext + "%20Demo", service.url);
      const search = await (await local(query)).json();
      const params = "?lang=ja&id=" + search.results[0].id;
      const preview = await (await local(new URL("/api/preview" + params, service.url))).json();
      assert.match(preview.fileName, /\.srt$/);
      const download = await local(new URL("/api/download" + params, service.url));
      assert.equal(download.status, 200);
      assert.match(download.headers.get("content-disposition"), /\.srt/);
      assert.equal((await download.text()).trim(), markupToSrt(text, "ja").trim());
    }
  } finally {
    globalThis.fetch = local;
    if (service) await new Promise(resolve => service.server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test("SubViewer 支持带缩进的时间行，空对白不生成字幕", () => {
  const text = "[SUBTITLE]\r\n  00:00:01.00,00:00:03.00\r\nhello[br]world\r\n\r\n  00:00:04.00,00:00:05.00\r\n ";
  assert.equal(markupToSrt(text), "1\n00:00:01,000 --> 00:00:03,000\nhello\nworld\n");
});
