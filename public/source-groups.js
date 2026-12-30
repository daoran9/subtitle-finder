export const sourceSections = [
  ["字幕库", ["local", "drive115"]],
  ["视频指纹", ["shooter", "thunder-fingerprint"]],
  ["在线来源", ["thunder", "assrt", "subtitlecat", "avsubtitles", "aiyi", "subhd", "tvsubtitles", "yify", "subf2m", "moviesubtitles"]],
];
const keys = sourceSections.flatMap(([, items]) => items);

export function groupSource(members) {
  if (!Array.isArray(members) || !members.length || members.some(key => !keys.includes(key))) {
    throw new Error("请至少选择一个有效字幕源");
  }
  return "group:" + keys.filter(key => members.includes(key)).join(",");
}

export function normalizeSource(value) {
  if (typeof value !== "string") throw new Error("来源无效");
  if (value.startsWith("group:")) return groupSource(value.slice(6).split(","));
  if (["all", "addic7ed", ...keys].includes(value)) return value;
  throw new Error("字幕来源已失效，请重新选择");
}

export function includesSource(source, key) {
  return source === "all" ? key !== "addic7ed" : source === key ||
    (source.startsWith("group:") && source.slice(6).split(",").includes(key));
}

export const combined = source => source === "all" || source?.startsWith("group:");
export const needsFingerprint = source => includesSource(source, "shooter") || includesSource(source, "thunder-fingerprint");

export function hasBatchSource(source, { automatic, cloudMonitor } = {}) {
  if (!source.startsWith("group:")) return true;
  return source.slice(6).split(",").some(key =>
    !["subhd", "tvsubtitles"].includes(key) &&
    !(automatic && key === "avsubtitles") &&
    !(cloudMonitor && ["shooter", "thunder-fingerprint"].includes(key)));
}

export function normalizeGroups(value) {
  if (!Array.isArray(value?.groups)) throw new Error("来源组合无效");
  const ids = new Set();
  const names = new Set();
  const groups = value.groups.map(item => {
    const name = String(item.name || "").trim();
    const id = item.id;
    if (!/^set-[a-z0-9-]{1,60}$/.test(id) || ids.has(id)) throw new Error("组合标识无效");
    if (!name || name.length > 40 || names.has(name.toLowerCase())) throw new Error("请输入不重复的组合名称（最多 40 字）");
    names.add(name.toLowerCase());
    ids.add(id);
    return { id, name, members: groupSource(item.members).slice(6).split(",") };
  });
  const result = { groups };
  for (const field of ["single", "batch", "monitor"]) {
    const choice = value[field] || "all";
    if (!ids.has(choice) && !(field === "single" ? ["all", "addic7ed", ...keys] : ["all", "local", "drive115"]).includes(choice)) {
      throw new Error("来源组合不存在");
    }
    result[field] = choice;
  }
  return result;
}

export function normalizeBatchSource(snapshot) {
  if (!snapshot) return;
  const source = normalizeSource(snapshot.source);
  if (!combined(source) && !["local", "drive115"].includes(source)) throw new Error("批量来源无效");
  return { source, name: String(snapshot.name || "").slice(0, 40), accountId: String(snapshot.accountId || "").slice(0, 32) };
}
