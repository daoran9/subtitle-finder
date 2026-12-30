// 用户只在明确核对后授权下一次相同内容的保存。定时器只能读取，不发起上传。
export function uploadRecovery(api, openFolder, recovered) {
  const panel = document.querySelector("#uploadRecovery");
  const summary = panel.querySelector("summary");
  const list = panel.querySelector("div");
  const messages = new Map();
  const checking = new Set();
  const attempts = new Set();
  let generation = 0;
  let retry;

  async function refresh(expand = false) {
    const run = ++generation;
    try {
      const { rows, accountId } = await api("pending");
      if (run !== generation) return;
      if (retry && (retry.accountId !== accountId || !rows.some(row => row.key === retry.key))) retry = null;
      const visible = new Set(rows.map(row => row.key));
      for (const key of messages.keys()) if (!visible.has(key) && !checking.has(key)) messages.delete(key);
      for (const key of attempts) if (!visible.has(key) && !checking.has(key)) attempts.delete(key);
      list.replaceChildren();
      panel.hidden = !rows.length;
      summary.textContent = "115 · " + rows.length + " 份上传待核对";
      if (expand) panel.open = true;
      for (const row of rows) {
        const line = document.createElement("section");
        const label = document.createElement("strong");
        label.textContent = row.fileName + " · " + row.folder + " (" + row.parentId + ")";
        const note = document.createElement("p");
        const status = messages.get(row.key);
        note.textContent = checking.has(row.key) ? "正在核对…" : status?.message || "尚未确认保存结果，已暂停重复上传。";
        line.append(label, note);
        function button(text, click) {
          const el = document.createElement("button");
          el.type = "button";
          el.textContent = text;
          el.disabled = checking.has(row.key);
          el.onclick = click;
          line.append(el);
        }
        button("重新核对", () => verify(row.key, accountId));
        button("查看目录", () => { panel.open = false; openFolder(accountId, row.parentId); });
        if (status?.missing) button("已核对，允许重新上传", () => {
          if (!confirm("请确认已检查 115 目录且缺少 " + row.fileName + "。目录显示延迟可能导致重复。仅允许下一次手动保存相同文件，是否继续？")) return;
          if (retry) messages.delete(retry.key);
          retry = { key: row.key, accountId, parentId: row.parentId };
          messages.set(row.key, { message: "请手动再次保存原字幕。上传前仍会复查目录。" });
          void refresh();
        });
        list.append(line);
      }
    } catch (error) {
      if (run !== generation) return;
      panel.hidden = false;
      summary.textContent = "115 · " + error.message;
      list.replaceChildren();
    }
  }

  async function verify(key, accountId, automatic = false) {
    if (checking.has(key) || (automatic && retry?.key === key)) return false;
    if (retry?.key === key) retry = null;
    checking.add(key);
    void refresh();
    try {
      const result = await api("verify", { key, accountId });
      if (result.saved) {
        messages.delete(key);
        if (retry?.key === key) retry = null;
        await recovered(result);
        return false;
      }
      messages.set(key, { missing: true, message: "暂未查到文件，目录可能延迟。请稍后复查或查看目录。" });
      return true;
    } catch (error) {
      messages.set(key, { message: error.message });
      return false;
    } finally {
      checking.delete(key);
      void refresh();
    }
  }

  return {
    refresh,
    retryFor(accountId, parentId) {
      // 同目录可能先保存另一份。由服务端匹配原视频和内容后才消耗许可。
      if (retry?.accountId === accountId && retry?.parentId === parentId) return retry?.key;
    },
    failed(error, accountId) {
      const key = error.pendingKey;
      if (retry && retry.key === key) {
        messages.delete(key);
        retry = null;
      }
      void refresh(true);
      if (!key || error.retryAt || [405, 429].includes(error.upstreamStatus) || attempts.has(key)) return;
      attempts.add(key);
      setTimeout(async () => {
        if (await verify(key, accountId, true)) setTimeout(() => verify(key, accountId, true), 8000);
      }, 2000);
    },
  };
}
