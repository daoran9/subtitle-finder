// 原站窗口一次只能处理一个任务。用户取消或暂停后，不再为本批次打开窗口。
export function createAvQueue({ active, confirm, search, notify }) {
  let allowed;
  let tail = Promise.resolve();
  return function resume(request, data, controller) {
    const current = () => active() && !controller.signal.aborted;
    if (!current()) return;
    allowed ??= confirm("AVSubtitles 需要网站验证。本批次遇到验证时，依次用原站窗口继续匹配？取消将保留其他来源结果。");
    tail = tail.then(async () => {
      if (!allowed || !current()) return;
      try {
        const next = await search(request, controller);
        if (!current()) return;
        const stat = next.sourceStats.find(item => item.source === "avsubtitles");
        if (stat?.status !== "done") throw new Error(stat?.message || "原站验证未完成");
        data.sourceStats = data.sourceStats.map(item => item.source === "avsubtitles" ? stat : item);
        data.errors = data.errors.filter(message => !message.startsWith("AVSubtitles:"));
        data.results.push(...next.results.filter(item => item.source === "avsubtitles"));
      } catch (error) {
        allowed = false;
        if (current()) notify(error.message, "warn");
      }
    });
    return tail;
  };
}
