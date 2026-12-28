import { createHash } from "crypto";
import { Crypto115 } from "./vendor/drive115-codec.mjs";
import { TEXT_SUBTITLE_EXTENSIONS } from "../public/media-library.js";

const hash = (bytes, algorithm = "sha1") => createHash(algorithm).update(bytes).digest("hex");

export async function openDriveFile(drive, item, video, signal) {
  if (signal?.aborted) throw new Error("115 读取已取消");
  const session = drive.session;
  if (!session || session.id !== item?.accountId) throw new Error("请重新选择当前账号的文件");
  const file = await drive.readFile(item.id, true, signal);
  if (file.name !== item.name || file.parentId !== item.parentId || !file.pickCode ||
      file.video !== video || !Number.isSafeInteger(file.size) || file.size <= 0 ||
      (item.sha1 && item.sha1 !== file.sha1)) throw new Error("115 文件已变化，请重新选择");
  if (!video && (file.size > 8 * 1024 * 1024 || !TEXT_SUBTITLE_EXTENSIONS.some(ext => file.name.toLowerCase().endsWith(ext)))) {
    throw new Error("只支持读取 8 MiB 以内的文本字幕");
  }
  const tm = String(Math.floor(Date.now() / 1000));
  const codec = new Crypto115();
  const encoded = codec.m115_encode(JSON.stringify({ pickcode: file.pickCode }), tm);
  if (signal?.aborted || session !== drive.session) throw new Error("115 读取已取消或登录已变更");
  const response = await drive.request("https://proapi.115.com/app/chrome/downurl?t=" + tm + "&c=9999", {
    method: "POST", signal, headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "data=" + encodeURIComponent(encoded.data),
  });
  let url, cookie;
  try {
    const result = await response.json();
    if (!result.state) throw new Error();
    const target = JSON.parse(codec.m115_decode(result.data, encoded.key))[file.id];
    url = new URL(target.url.url);
    if (Number(target.file_size) !== file.size || url.protocol !== "https:" || !/\.115cdn\.net$/i.test(url.hostname)) throw new Error();
    // CDN 只能收到下载接口为本次读取签发的临时凭据。
    const auth = target.url.auth_cookie;
    const headers = response.headers.get("set-cookie") || [];
    cookie = auth ? auth.name + "=" + auth.value : headers.map(line => line.split(";")[0]).filter(pair => !/^(UID|CID|SEID|KID)=/i.test(pair)).join("; ");
  } catch { throw new Error("115 原文件地址不可用，请重新登录或稍后重试"); }

  async function read(start, length, signal) {
    const end = start + length - 1;
    if (session !== drive.session || signal?.aborted || !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(length) || start < 0 || length <= 0 || end >= file.size || length > 8 * 1024 * 1024) {
      throw new Error("115 读取已取消或范围无效");
    }
    const headers = { range: "bytes=" + start + "-" + end };
    if (cookie) headers.cookie = cookie;
    const range = "bytes " + start + "-" + end + "/" + file.size;
    const res = await drive.request(url.href, { headers, range, length, signal }, false);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (session !== drive.session || res.status !== 206 || res.headers.get("content-range") !== range || bytes.length !== length) {
      throw new Error("115 分段读取结果不完整");
    }
    return bytes;
  }
  return { size: file.size, sha1: file.sha1, read };
}

export async function readDriveSubtitle(drive, item, signal) {
  const file = await openDriveFile(drive, item, false, signal);
  const bytes = await file.read(0, file.size, signal);
  if (!file.sha1 || hash(bytes).toUpperCase() !== file.sha1) throw new Error("115 字幕校验失败");
  return bytes;
}

export async function fingerprintRanges({ size, read }) {
  if (size < 61440) throw new Error("视频文件过小");
  const head = await read(0, 20480);
  const mid = await read(Math.floor(size / 3), 20480);
  const tail = await read(size - 20480, 20480);
  const extra = await read(Math.floor(size / 3 * 2), 4096);
  return {
    ok: true, fingerprintStatus: "done",
    thunderCid: hash(Buffer.concat([head, mid, tail])).toUpperCase(),
    shooterHash: [head.slice(4096, 8192), extra, mid.slice(0, 4096), tail.slice(12288, 16384)].map(b => hash(b, "md5")).join(";"),
  };
}
