import { uploadRecovery } from "./upload-recovery.js";
import { analyzeMediaFile, formatMediaDuration, SUBTITLE_EXTENSIONS } from "./media-library.js";

const SORT_ORDERS = {
  name: { asc: "name-asc", desc: "name-desc" },
  time: { asc: "oldest", desc: "newest" },
  updated: { asc: "updated-asc", desc: "updated-desc" },
};

export function initDrive115({ apiUrl, onRecovered, getLanguage, onSelect, onSubtitle, onSave, onTargetChange, onOutputChange, onMonitor, localVideo, onFolder, getSubtitle, shouldMatchVideoName, namingPreset, targetBaseName, selectedDownloads, onClear, onAccountLost }) {
  const modal = document.querySelector("#drive115Modal");
  const dialog = modal.querySelector("[role=dialog]");
  const message = document.querySelector("#drive115Message");
  const appSelect = document.querySelector("#drive115App");
  const qr = document.querySelector("#drive115Qr");
  const list = document.querySelector("#drive115Files");
  const mediaOnly = document.querySelector("#drive115MediaOnly");
  const filteredEmpty = document.querySelector("#drive115FilteredEmpty");
  const accountLabel = document.querySelector("#drive115Account");
  const remember = document.querySelector("#driveRemember");
  const cookie = document.querySelector("#driveCookie");
  const forget = document.querySelector("#driveForget");
  const loginPanel = document.querySelector("#drive115LoginPanel");
  const browser = document.querySelector("#drive115Browser");
  const target = document.querySelector("#drive115Target");
  const destination = target.querySelector(".drive115-destination");
  const targetDirectory = document.querySelector("#drive115TargetPath");
  const targetName = document.querySelector("#drive115TargetName");
  const clearButton = document.querySelector("#drive115Clear");
  const saveButton = document.querySelector("#save115Button");
  const saveSelected = document.querySelector("#saveSelected115Button");
  const nextButton = document.querySelector("#drive115Next");
  const previousButton = document.querySelector("#drive115Previous");
  const folderButton = document.querySelector("#drive115SelectFolder");
  const scanForm = document.querySelector("#drive115ScanForm");
  const pauseButton = document.querySelector("#drive115Pause");
  const ranges = document.querySelector("#drive115Ranges");
  const resumeButton = document.querySelector("#drive115Resume");
  const progress = document.querySelector("#drive115Progress");
  const retryLogin = document.querySelector("#driveRetry");
  const scanStart = document.querySelector("#drive115ScanStart");
  const scanEnd = document.querySelector("#drive115ScanEnd");
  const searchForm = document.querySelector("#drive115SearchForm");
  const searchInput = document.querySelector("#drive115SearchInput");
  const clearSearchButton = document.querySelector("#drive115ClearSearch");
  const sortSelect = document.querySelector("#drive115Sort");
  const directionSelect = document.querySelector("#drive115Direction");
  const rootPath = [{ id: "0", name: "根目录" }];
  const monitorButton = document.querySelector("#drive115Monitor");
  const setOutput = document.querySelector("#drive115Output");
  const saveLocation = document.querySelector("#drive115SaveLocation");
  const resetOutput = document.querySelector("#drive115ResetOutput");
  let output = null;
  let video = null;
  let targetPath = "";
  let account = null;
  let path = rootPath;
  let searchTerm = "";
  let pageIndex = 0;
  let pageOffsets = [0];
  let pageRun = 0;
  let folderTotal = 0;
  let nextOffset = null;
  let generation = 0;
  let timer;
  let saving = false;
  let loading = false;
  let scanning;
  let browsing;
  let restoring;
  let scanTimer;
  let checkpoint;
  let focusReturn;

  async function api(action, body, signal) {
    const response = await fetch(apiUrl(`/api/drive115/${action}`), body === undefined ? { signal } : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal,
    });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error || "115 操作失败"), { upstreamStatus: data.upstreamStatus, transient: data.transient, notSubmitted: data.notSubmitted, writeUnknown: data.writeUnknown, pendingKey: data.pendingKey, subtitleFailure: Boolean(data.failureKind), progress: data.progress, retryAt: data.retryAt });
    return data;
  }

  function render() {
    const active = video || output;
    const count = active ? selectedDownloads().length : 0;
    const subtitle = getSubtitle();
    target.hidden = !active;
    clearButton.hidden = !video;
    clearButton.textContent = output ? "取消源视频" : "取消 115 目标";
    resetOutput.hidden = !output;
    resetOutput.disabled = saving;
    if (active) {
      const source = video || localVideo();
      const ext = subtitle?.fileName?.match(/\.(srt|ass|ssa|vtt|sub|smi|sami|ttml|dfxp)$/i)?.[0]?.toLowerCase();
      const folder = output?.label || targetPath;
      const origin = [video && output && targetPath, source?.name || "按字幕名", formatMediaDuration(source?.durationMs)].filter(Boolean).join(" · ");
      targetDirectory.textContent = `${origin} → 115 ${folder}`;
      targetName.textContent = shouldMatchVideoName() && source
        ? (targetBaseName() || source.name.replace(/\.[^.]+$/, "")) + (ext || "（字幕扩展名）")
        : subtitle?.fileName || "选择字幕后显示文件名";
      if (count) targetName.textContent = `已选 ${count} 份`;
      destination.title = `${targetDirectory.textContent} / ${targetName.textContent}`;
      saveSelected.title = saveButton.title = `存到 115 ${folder}，重名自动编号`;
    }
    if (!active) saveSelected.title = saveButton.title = "";
    saveSelected.hidden = !count;
    saveSelected.disabled = saving;
    saveSelected.textContent = saving ? "上传中…" : `存所选 ${count} 份到 115`;
    saveButton.disabled = saving || !active || (!count && !subtitle);
    clearButton.disabled = saving;
    saveButton.textContent = count ? saveSelected.textContent : saving ? "上传中…" : "存到 115";
  }

  function clearTarget() {
    video = null;
    onClear();
    document.querySelector("#saveSyncedCopy").hidden = true;
    render();
    onTargetChange();
  }
  function selectTarget(item, directory) {
    video = item;
    targetPath = directory;
    document.querySelector("#saveSyncedCopy").hidden = true;
    render();
    onTargetChange();
  }
  const recovery = uploadRecovery(api, async (id, parentId) => {
    await open();
    if (id !== account?.id) return;
    clearSearch();
    await loadFiles(0, parentId === "0" ? rootPath : [...rootPath, { id: parentId, name: "目标目录" }], 0, true);
  }, onRecovered);

  async function saveSubtitle(item, subtitle, destination, localName) {
    const id = item?.accountId || destination?.accountId;
    const retryKey = subtitle.monitor ? undefined : recovery.retryFor(id, destination?.id ?? item?.parentId);
    try {
      const result = await api("save", {
        retryKey, taskId: subtitle.taskId, monitor: subtitle.monitor, automatic: subtitle.automatic,
        expectedHash: subtitle.expectedHash,
        video: item && { id: item.id, parentId: item.parentId, name: item.name, sha1: item.sha1 },
        accountId: id, destination, localName,
        resultId: subtitle.id, language: subtitle.language, conversion: subtitle.conversion, offset: subtitle.offset,
        namingPreset: subtitle.namingPreset || namingPreset(),
        matchVideoName: subtitle.matchVideoName ?? shouldMatchVideoName(),
      });
      if (retryKey) void recovery.refresh();
      return result;
    } catch (error) {
      if (error.writeUnknown) recovery.failed(error, id);
      else if (!error.subtitleFailure) {
        if (error instanceof TypeError || error instanceof SyntaxError) error.writeUnknown = true;
        void recovery.refresh(true);
      }
      throw error;
    }
  }
  function cancelPolling() { generation += 1; clearTimeout(timer); qr.hidden = true; qr.removeAttribute("src"); }
  function cancelReads() {
    clearTimeout(scanTimer);
    browsing?.abort();
    scanning?.abort();
    scanning = null;
    checkpoint = null;
    progress.hidden = pauseButton.hidden = resumeButton.hidden = ranges.hidden = true;
    scanStart.disabled = scanEnd.disabled = false;
    folderButton.hidden = false;
    folderButton.textContent = "扫描当前文件夹";
  }

  function close() {
    restoring?.abort();
    cancelReads();
    cookie.value = "";
    cancelPolling();
    pageRun += 1;
    loading = false;
    modal.hidden = true;
    if (!document.querySelector(".modal-backdrop:not([hidden])")) document.body.classList.remove("modal-open");
    focusReturn?.focus();
  }

  const addLibrary = document.querySelector("#drive115LibraryAdd");
  const libraryNotice = document.querySelector("#libraryNotice");
  const libraryStatus = document.querySelector("#driveLibraryStatus");
  const libraryProgress = document.querySelector("#driveLibraryProgress");
  const libraryList = document.querySelector("#driveLibraryList");
  let libraryTimer, libraryRun = 0, libraryBusy = false, libraryBlocked = false, libraryRoots = [];
  function renderLibraryButton() {
    const added = libraryRoots.some(root => root.id === path[path.length - 1]?.id);
    addLibrary.textContent = added ? "已添加到字幕库" : "添加到字幕库";
    addLibrary.disabled = added || monitorButton.disabled || libraryBlocked;
  }
  function libraryAction(container, title, op, id, disabled) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = title;
    button.disabled = disabled;
    button.onclick = () => { button.disabled = true; void updateLibrary(op, id); };
    container.append(button);
  }
  async function updateLibrary(op, id) {
    const run = ++libraryRun;
    clearTimeout(libraryTimer);
    try {
      const data = await api("library", op ? { op, id, accountId: account?.id } : undefined);
      if (run !== libraryRun) return;
      const { roots, draft, busy, retryAt } = data;
      libraryBusy = busy;
      libraryRoots = roots;
      const wait = retryAt ? Math.max(0, Math.ceil((retryAt - Date.now()) / 1000)) : 0;
      libraryBlocked = Boolean(draft || wait);
      if (data.accountId && account?.id !== data.accountId) {
        const restored = await api("status");
        if (run !== libraryRun) return;
        account = restored.account;
      }
      document.querySelector("#driveLibrarySummary").textContent = "115 字幕库 · " + data.count + " 份";
      libraryList.replaceChildren();
      for (const root of roots) {
        const row = document.createElement("div");
        row.className = "section-actions";
        row.textContent = root.label + " · " + root.count + " 份";
        libraryAction(row, "刷新", "refresh", root.id, Boolean(draft || wait));
        libraryAction(row, "移出字幕库", "remove", root.id, busy);
        libraryList.append(row);
      }
      const text = [draft ? draft.label + (busy ? " · 更新中" : " · 已暂停") + " · " + draft.directories + "/" + draft.total + " 个目录 · " + draft.count + " 份"
        : op === "remove" ? "已移出字幕库，原文件保留" : "",
        data.message || data.errors[0], wait > 0 && "请等待 " + wait + " 秒",
        data.accountId && !data.persistent && "本次登录有效"].filter(Boolean).join(" · ");
      libraryNotice.hidden = !draft && !data.message;
      libraryNotice.textContent = text;
      for (const node of [libraryStatus, libraryProgress]) {
        node.textContent = text;
        if (draft) {
          libraryAction(node, busy ? "暂停建库" : "继续建库", busy ? "pause" : "resume", undefined, !busy && wait > 0);
          if (!busy) libraryAction(node, "放弃本次更新", "discard");
        }
      }
      renderLibraryButton();
      if (busy || wait > 0) libraryTimer = setTimeout(() => updateLibrary(), 1000);
    } catch (error) {
      if (run !== libraryRun) return;
      libraryProgress.textContent = libraryStatus.textContent = error.message;
      renderLibraryButton();
      if (op || libraryBusy) libraryTimer = setTimeout(() => updateLibrary(), 2500);
    }
  }
  addLibrary.onclick = () => {
    addLibrary.disabled = true;
    void updateLibrary("refresh", path[path.length - 1].id);
  };
  document.querySelector("#driveLibraryBrowse").onclick = () => open();
  async function restoreLibrary() {
    try {
      const status = await api("library?restore=1");
      if (status.accountId) await updateLibrary();
    } catch { libraryStatus.textContent = "请打开 115 恢复登录"; }
  }

  function renderAccount() {
    void recovery.refresh();
    void updateLibrary();
    if (output && output.accountId !== account?.id) changeOutput(null);
    const loginLabel = account && [...appSelect.options].find((option) => option.value === account.app)?.textContent;
    accountLabel.textContent = account ? `${account.name} · ${account.id} · ${loginLabel || account.app}（已核对）` : "未登录";
    loginPanel.hidden = Boolean(account);
    browser.hidden = !account;
    document.querySelector("#drive115Logout").hidden = !account;
  }

  function clearSearch() {
    searchTerm = "";
    searchInput.value = "";
    clearSearchButton.hidden = true;
  }

  function browse(directory) {
    clearSearch();
    return loadFiles(0, directory);
  }

  async function openEntry(entry, button) {
    if (loading || saving) return;
    const parent = entry.parentId === path[path.length - 1].id ? path
      : entry.parentId === "0" ? rootPath : [...rootPath, { id: entry.parentId, name: `目录 ${entry.parentId}` }];
    if (entry.directory) {
      const folder = { id: entry.id, name: entry.name };
      return browse(entry.parentId === path[path.length - 1].id ? [...path, folder] : [...rootPath, folder]);
    }
    if (!entry.video && /\.(srt|ass|ssa|vtt|sub|smi|sami|ttml|dfxp)$/i.test(entry.name)) {
      const run = pageRun;
      button.disabled = true;
      message.textContent = "正在读取并校验字幕…";
      try {
        const data = await api("subtitle", { language: getLanguage(), item: { ...entry, accountId: account.id } }, browsing?.signal);
        if (run !== pageRun) return;
        close();
        onSubtitle(data);
      } catch (error) { if (run === pageRun) message.textContent = error.message; }
      finally { button.disabled = false; }
      return;
    }
    if (!entry.video) return browse(parent);

    const run = pageRun;
    button.disabled = true;
    try {
      let directory = parent;
      let durationMs = entry.durationMs;
      if (parent !== path && parent !== rootPath) {
        const page = await api(`files?parentId=${entry.parentId}`);
        if (run !== pageRun) return;
        directory = page.path || parent;
        durationMs ||= page.entries.find((item) => item.id === entry.id)?.durationMs;
      }
      const parentNames = directory.slice(1).reverse().map(item => item.name);
      selectTarget({ ...entry, parentNames, ...analyzeMediaFile(entry.name, { parentNames }), durationMs, remote115: true, accountId: account.id }, directory.map((item) => item.name).join(" / "));
      close(); onSelect(video);
    } catch (error) {
      if (run === pageRun) message.textContent = error.message;
    } finally { button.disabled = false; }
  }

  function filterPage() {
    let visible = 0;
    for (const row of list.children) {
      row.hidden = mediaOnly.checked && row.hasAttribute("data-other");
      if (!row.hidden) visible++;
    }
    filteredEmpty.hidden = !list.childElementCount || visible > 0;
  }
  mediaOnly.onchange = filterPage;

  async function loadFiles(newIndex = 0, requestPath = path, newOffset = 0, fresh = false) {
    cancelReads();
    browsing = new AbortController();
    const run = ++pageRun;
    let loaded = false;
    const keyword = searchTerm;
    const sort = SORT_ORDERS[sortSelect.value][directionSelect.value];
    const params = new URLSearchParams({ parentId: requestPath[requestPath.length - 1].id, offset: String(newOffset), sort });
    if (keyword) params.set("q", keyword);
    if (fresh) params.set("fresh", "1");
    pageIndex = newIndex;
    if (!newIndex) pageOffsets = [];
    pageOffsets[newIndex] = newOffset;
    loading = true;
    folderTotal = 0;
    list.replaceChildren();
    filteredEmpty.hidden = true;
    message.textContent = keyword ? "正在搜索 115…" : "正在读取目录…";
    addLibrary.disabled = monitorButton.disabled = setOutput.disabled = folderButton.disabled = true;
    nextButton.disabled = true;
    previousButton.disabled = true;
    nextOffset = null;
    const pageLabel = document.querySelector("#drive115Page");
    pageLabel.textContent = "";
    try {
      const data = await api(`${keyword ? "search" : "files"}?${params}`, undefined, browsing.signal);
      if (run !== pageRun) return;
      path = data.path || requestPath;
      loaded = true;
      setOutput.disabled = Boolean(keyword);
      monitorButton.disabled = Boolean(keyword) || path.length < 2;
      renderLibraryButton();
      folderTotal = data.total;
      nextOffset = data.nextOffset;
      const crumbs = document.querySelector("#drive115Path");
      crumbs.replaceChildren();
      path.forEach((entry, index) => {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = entry.name;
        button.disabled = index === path.length - 1;
        button.onclick = () => { void browse(path.slice(0, index + 1)); };
        crumbs.append(button);
      });
      for (const entry of data.entries) {
        const clickable = entry.directory || entry.video || /\.(srt|ass|ssa|vtt|sub|smi|sami|ttml|dfxp)$/i.test(entry.name) || Boolean(keyword);
        const row = document.createElement(clickable ? "button" : "span");
        row.textContent = [entry.directory ? "文件夹" : entry.video ? "视频" : "文件", entry.name, formatMediaDuration(entry.durationMs)].filter(Boolean).join(" · ");
        if (!entry.directory && !entry.video && !SUBTITLE_EXTENSIONS.has(entry.name.match(/\.[^.]+$/)?.[0].toLowerCase())) {
          row.setAttribute("data-other", "");
        }
        row.className = clickable ? "drive115-file" : "drive115-file-label";
        if (clickable) {
          row.type = "button";
          row.onclick = () => { void openEntry(entry, row); };
        }
        list.append(row);
      }
      filterPage();
      list.scrollTop = 0;
      message.textContent = keyword
        ? (data.total ? `“${keyword}”的搜索结果` : `未找到与“${keyword}”匹配的文件或文件夹。`)
        : (data.total ? "选择视频后搜索字幕，可将字幕保存到视频所在目录。" : "此目录为空。");
      pageLabel.textContent = `第 ${pageIndex + 1} 页 · 筛选前共 ${data.total} 项`;
    } catch (error) {
      if (run === pageRun) {
        const wait = Math.ceil((error.retryAt - Date.now()) / 1000);
        message.textContent = wait > 0 ? `${error.message}，至少等待 ${wait} 秒后刷新。` : error.message;
      }
    }
    finally {
      if (run === pageRun) {
        loading = false;
        nextButton.disabled = nextOffset === null;
        previousButton.disabled = pageIndex === 0;
        folderButton.disabled = !folderTotal || Boolean(keyword);
        if (loaded && !keyword && requestPath[requestPath.length - 1].id === path[path.length - 1].id) void updateProgress(run);
      }
    }
  }

  function refresh(fresh = false) { return loadFiles(pageIndex, path, pageOffsets[pageIndex], fresh); }
  function resetBrowser() {
    cancelReads();
    pageRun += 1;
    path = rootPath;
    pageIndex = 0;
    pageOffsets = [0];
    clearSearch();
  }

  async function open() {
    if (modal.hidden) focusReturn = document.activeElement;
    modal.hidden = false;
    document.body.classList.add("modal-open");
    dialog.focus();
    message.textContent = "正在恢复并核对 115 登录…";
    retryLogin.hidden = true;
    restoring = new AbortController();
    const run = generation;
    try {
      const data = await api("status", undefined, restoring.signal);
      if (run !== generation) return;
      remember.disabled = !data.canRemember;
      forget.hidden = !data.restoreError;
      retryLogin.hidden = !data.canRetry;
      if (account?.id !== data.account?.id) { if (account) onAccountLost(); resetBrowser(); clearTarget(); }
      account = data.account;
      if (!appSelect.options.length) {
        for (const app of data.apps) appSelect.add(new Option(app.label, app.id));
        appSelect.value = "ios";
      }
      renderAccount();
      if (account) await refresh();
      else message.textContent = data.restoreError || "选择登录端，用 115 官方客户端扫描二维码并确认。";
    } catch (error) { if (run === generation) message.textContent = error.message; }
  }

  retryLogin.onclick = () => { void open(); };
  forget.onclick = async () => {
    try { await api("logout", {}); retryLogin.hidden = forget.hidden = true; message.textContent = "已清除本机登录"; }
    catch (error) { message.textContent = error.message; }
  };
  document.querySelector("#driveCookieLogin").onclick = async () => {
    cancelPolling();
    const run = generation;
    const value = cookie.value.trim();
    cookie.value = "";
    message.textContent = "正在核对账号…";
    try {
      const result = await api("cookie", { cookie: value, remember: remember.checked });
      if (run !== generation) return;
      account = result.account;
      resetBrowser(); clearTarget(); renderAccount(); await loadFiles();
    } catch (error) { if (run === generation) message.textContent = error.message; }
  };

  async function beginLogin() {
    cancelPolling();
    const run = generation;
    message.textContent = "正在生成二维码…";
    try {
      const token = await api("login", { app: appSelect.value, remember: remember.checked });
      if (run !== generation) return;
      qr.src = apiUrl(`/api/drive115/qr-image?id=${encodeURIComponent(token.id)}`);
      qr.hidden = false;
      message.textContent = "请用 115 官方客户端扫码并确认登录。";
      async function poll() {
        if (run !== generation) return;
        try {
          const data = await api("poll", { id: token.id });
          if (run !== generation) return;
          if (data.status === "confirmed") {
            account = data.account;
            resetBrowser();
            clearTarget(); cancelPolling(); renderAccount(); await loadFiles(); return;
          }
          message.textContent = ({ waiting: "等待扫码…", scanned: "已扫码，请在 115 中确认。", expired: "二维码已过期，请重新生成。", canceled: "已取消登录。" })[data.status];
          if (data.status === "waiting" || data.status === "scanned") timer = setTimeout(poll, 1800);
          else qr.hidden = true;
        } catch (error) { if (run === generation) message.textContent = `${error.message}，可重新生成二维码。`; }
      }
      timer = setTimeout(poll, 1800);
    } catch (error) { if (run === generation) message.textContent = error.message; }
  }

  document.querySelector("#drive115Button").onclick = () => { void open(); };
  document.querySelector("#close115Button").onclick = close;
  document.querySelector("#drive115Login").onclick = () => { void beginLogin(); };
  appSelect.onchange = cancelPolling;
  qr.onerror = () => { message.textContent = "二维码图片加载失败，请重新生成。"; cancelPolling(); };
  function changeOutput(folder) {
    output = folder;
    saveLocation.hidden = !folder;
    saveLocation.textContent = folder ? "另选保存位置 · " + folder.label : "";
    render();
    onOutputChange();
  }
  monitorButton.onclick = () => {
    if (!account || loading || scanning || saving || searchTerm || path.length < 2) return;
    const folder = path[path.length - 1];
    close();
    onMonitor({ cloud: true, label: path.map(entry => entry.name).join(" / "),
      root: { id: folder.id, name: folder.name, parentId: path[path.length - 2].id, accountId: account.id } });
  };
  setOutput.onclick = () => {
    if (!account || loading || scanning || saving || searchTerm) return;
    const folder = path[path.length - 1];
    changeOutput({ id: folder.id, name: folder.name, parentId: path[path.length - 2]?.id || "",
      accountId: account.id, label: path.map(entry => entry.name).join(" / ") });
    close();
  };
  resetOutput.onclick = () => changeOutput(null);
  clearButton.onclick = clearTarget;
  document.querySelector("#drive115Refresh").onclick = () => { void refresh(true); };
  searchForm.onsubmit = (event) => {
    event.preventDefault();
    const keyword = searchInput.value.trim();
    if (!keyword) return;
    searchTerm = keyword;
    clearSearchButton.hidden = false;
    void loadFiles();
  };
  searchInput.oninput = () => { if (!searchInput.value && searchTerm) void browse(path); };
  clearSearchButton.onclick = () => { void browse(path); searchInput.focus(); };
  sortSelect.onchange = () => {
    const byName = sortSelect.value === "name";
    directionSelect.options[0].textContent = byName ? "A → Z" : "旧 → 新";
    directionSelect.options[1].textContent = byName ? "Z → A" : "新 → 旧";
    void loadFiles();
  };
  directionSelect.onchange = () => { void loadFiles(); };
  function scanParams() {
    const folder = path[path.length - 1];
    return new URLSearchParams({ parentId: folder.id, folderName: folder.id === "0" ? "" : folder.name });
  }

  function showProgress(data, run) {
    clearTimeout(scanTimer);
    checkpoint = data;
    progress.hidden = !data;
    const running = Boolean(scanning) || data?.state === "running";
    const wait = Math.max(0, Math.ceil(((data?.retryAt || 0) - Date.now()) / 1000));
    folderButton.hidden = running;
    folderButton.disabled = loading || !folderTotal || Boolean(searchTerm) || wait > 0;
    folderButton.textContent = data && !running ? "重新扫描" : "扫描当前文件夹";
    pauseButton.hidden = !scanning;
    pauseButton.disabled = Boolean(scanning?.signal.aborted);
    scanStart.disabled = scanEnd.disabled = running;
    setOutput.disabled = running || loading || Boolean(searchTerm);
    monitorButton.disabled = setOutput.disabled || path.length < 2;
    renderLibraryButton();
    resumeButton.hidden = !data || running;
    resumeButton.disabled = wait > 0;
    ranges.hidden = running || !data?.ranges;
    if (!ranges.hidden) {
      ranges.replaceChildren();
      for (const item of data.ranges) {
        const label = item.start > 1 || item.end ? `第 ${item.start}–${item.end || "末尾"} 部` : "全部";
        ranges.add(new Option(label, item.id));
      }
      ranges.value = data.id;
    }
    if (!data) return;
    const next = data.state === "next";
    resumeButton.textContent = next ? `下一段 · 从第 ${data.videos + 1} 部起` : "继续扫描";
    const state = running ? "扫描中" : next ? "可继续下一段" : data.reason || "已暂停";
    const range = data.start > 1 || data.end ? `范围 ${data.start}–${data.end || "末尾"}` : "全部";
    progress.textContent = [state, range, `已扫 ${data.directories} 个目录`, `发现 ${data.videos} 部视频`,
      `当前目录第 ${data.page || 1} 页`, wait && `请等待 ${wait} 秒再继续`, !running && data.memoryOnly && "断点仅本次运行有效"].filter(Boolean).join(" · ");
    if (wait) scanTimer = setTimeout(() => { if (run === pageRun) showProgress(data, run); }, 1000);
  }

  // 进度只查询本机，不向 115 发请求。
  async function updateProgress(run, selected) {
    clearTimeout(scanTimer);
    const request = scanning;
    try {
      const params = scanParams();
      if (selected) params.set("selected", selected);
      const data = await api(`scan-status?${params}`);
      if (run !== pageRun || request !== scanning) return;
      if (!request || data.progress?.state === "running") showProgress(data.progress, run);
      if (!request && data.progress?.state !== "running") return;
    } catch {
      if (run !== pageRun || !scanning || request !== scanning) return;
    }
    scanTimer = setTimeout(() => void updateProgress(run), 700);
  }

  ranges.onchange = () => {
    resumeButton.disabled = true;
    void updateProgress(++pageRun, ranges.value);
  };
  pauseButton.onclick = () => {
    pauseButton.disabled = true;
    scanning?.abort();
  };
  resumeButton.onclick = () => { if (checkpoint) void scan(checkpoint); };
  scanForm.onsubmit = event => { event.preventDefault(); void scan(); };

  async function scan(previous) {
    if (!account || loading || scanning || saving || searchTerm || checkpoint?.retryAt > Date.now()) return;
    const run = ++pageRun;
    const folder = path[path.length - 1];
    const directory = path.map((entry) => entry.name).join(" / ");
    const next = previous?.state === "next";
    const start = next ? previous.videos + 1 : previous?.start || scanStart.valueAsNumber || 1;
    const end = next ? start + previous.end - previous.start : previous ? previous.end : scanEnd.valueAsNumber;
    const hasRange = Boolean(start > 1 || end);
    const params = scanParams();
    params.set("start", String(start));
    if (end) params.set("end", String(end));
    if (previous) params.set("resume", previous.id);
    const controller = new AbortController();
    scanning = controller;
    clearTimeout(scanTimer);
    showProgress(null, run);
    scanTimer = setTimeout(() => void updateProgress(run), 400);
    message.textContent = "正在扫描 115 文件夹及子目录…";
    try {
      const data = await api(`scan?${params}`, undefined, controller.signal);
      if (run !== pageRun || controller.signal.aborted) return;
      if (!data.files.length) {
        message.textContent = hasRange ? "所选范围内没有可扫描的视频。" : "此文件夹及子目录没有可扫描的视频。";
        return;
      }
      // 扫描接口按路径顺序返回，媒体解析从最近一级父目录开始。
      const files = data.files.map((file) => ({ ...file, remote115: true, accountId: data.accountId,
        parentNames: file.parentNames.slice().reverse().concat(path.slice(1, -1).reverse().map(item => item.name)),
        directoryLabel: [directory, ...file.parentNames.slice(folder.id === "0" ? 0 : 1)].join(" / ") }));
      close();
      const lastPosition = start + files.length - 1;
      const rangeLabel = hasRange ? ` · 第 ${start}–${lastPosition} 部` : "";
      await onFolder({ selected: true, label: `115 · ${directory}${rangeLabel}`, files,
        nextStart: data.truncated ? lastPosition + 1 : null });
    } catch (error) {
      if (run !== pageRun) return;
      message.textContent = controller.signal.aborted ? "已请求暂停，原视频列表保持不变。" :
        error.progress ? "扫描中断，原视频列表保持不变。" : error.message;
    } finally {
      if (run === pageRun) {
        scanning = null;
        showProgress(null, run);
        await updateProgress(run);
      }
    }
  }
  nextButton.onclick = () => { if (nextOffset !== null) void loadFiles(pageIndex + 1, path, nextOffset); };
  previousButton.onclick = () => { if (pageIndex) void loadFiles(pageIndex - 1, path, pageOffsets[pageIndex - 1]); };
  document.querySelector("#drive115Logout").onclick = async () => {
    if (saving) return;
    cancelReads();
    try {
      await api("logout", {}); cancelPolling(); account = null; clearTarget(); onAccountLost(); renderAccount();
      resetBrowser();
      message.textContent = "已退出 115。";
    } catch (error) { message.textContent = error.message; }
  };
  saveSelected.onclick = saveButton.onclick = async () => {
    if ((!video && !output) || saving) return;
    const selected = selectedDownloads();
    const preview = getSubtitle();
    if (!selected.length && !preview) return;
    saving = true;
    render();
    try { await onSave(video, selected, preview); }
    finally { saving = false; render(); }
  };
  modal.addEventListener("click", (event) => { if (event.target === modal) close(); });
  modal.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { event.preventDefault(); close(); }
    if (event.key === "Tab") {
      const focusable = [...dialog.querySelectorAll("button:not(:disabled), select:not(:disabled), input:not(:disabled)")].filter((element) => element.getClientRects().length);
      const first = focusable[0]; const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
  });
  render();
  return { get output() { return output; }, get video() { return video; }, render, clearTarget, selectTarget, saveSubtitle,
    recovery, restoreLibrary, refreshLibrary: () => updateLibrary(), library: () => api("library"),
    get busy() { return libraryBusy || !modal.hidden || Boolean(scanning || saving); },
    monitor: (config, video, signal) => api("monitor", { root: config.root, rules: config.rules, parentId: video?.parentId }, signal),
    fingerprint: ({ id, name, parentId, sha1, accountId }) => api("fingerprint", { item: { id, name, parentId, sha1, accountId } }),
    isSignedIn: (accountId) => Boolean(account && account.id === accountId) };
}
