import { sourcePicker } from "./source-picker.js";
import { hasBatchSource, includesSource, needsFingerprint, normalizeBatchSource } from "./source-groups.js";
import { createAvQueue } from "./av-verification.js";
import { analyzeMediaFile, compareMediaEntries, resolveScanSubtitles, findExistingSubtitles, formatMediaDuration } from "./media-library.js";
import { analyzeSubtitleLanguage, buildSubtitleBaseName, DEFAULT_MIN_SUBTITLE_SIZE_KB } from "./subtitle-rules.js";
import { parseCustomConversionDictionary } from "./conversion-dictionary.js";
import { parseScanExclusionRules, parseScanExclusionSettings } from "./scan-rules.js";
import { FolderMonitor, monitorState, monitorWait, monitorMinutes, observeMonitorVisibility } from "./folder-monitor.js";
import { initDrive115 } from "./drive115.js";

const VIDEO_LIST_PAGE_SIZE = 80;

const state = {
  results: [],
  lastSearchQuery: "",
  showOtherSearchResults: false,
  selectedId: "",
  selectedDownloadIds: new Set(),
  previewText: "",
  aboutFocusReturn: null,
  settingsFocusReturn: null,
  downloadUrl: "",
  downloadFileName: "",
  downloadDir: "",
  downloadDirLabel: "",
  downloadOverrideVideo: null,
  videoFiles: [],
  videoListPage: 0,
  activeVideoPath: "",
  videoDirectoryLabel: "",
  videoDirectoryId: "",
  videoFilter: "missing",
  matchVideoName: true,
  namingPreset: "same-name",
  batchConcurrency: 2,
  assrtToken: "",
  batchTasks: [],
  batchOutput: null,
  batchStatus: "idle",
  batchSaving: false,
  batchSwitching: false,
  batchRunId: 0,
  batchRunPromise: null,
  batchControllers: new Map(),
  searchController: null,
  searchRankingController: null,
  searchRunId: 0,
  refreshResultSummary: null,
  previewController: null,
  conversionTarget: "",
  autoConvertChinese: false,
  preferredChinese: "zh-CN",
  scanExclusions: { scanVideoExclusionRules: [], scanFolderExclusionRules: [] },
  subtitleExclusionKeywords: "",
  minSubtitleSizeKb: DEFAULT_MIN_SUBTITLE_SIZE_KB,
  subtitleSaveFilter: {},
  customDictionary: "",
  singleVideoMode: false,
  batchStateLoaded: false,
  batchStateSaveTimer: null,
  batchStateSavePromise: null,
  batchStateTouched: false,
  previousBatch: null,
  storedLocalBatch: false,
  syncJobId: "",
  syncStatus: "idle",
  syncProgress: 0,
  syncMessage: "",
  downloadSaving: false,
};
const PREVIEW_TIMEOUT_MS = 20000;
function previewTimeout(result) {
  if (result?.source === "addic7ed") return 60000;
  if (result?.source === "yify" && window.subtitleFinder?.platform === "android") return SITE_TIMEOUT_MS;
  if (result?.source === "tvsubtitles") return 55000;
  if (result?.source === "avsubtitles" || result?.source === "subhd") return SITE_TIMEOUT_MS;
  return result?.source === "assrt" ? 60000 : PREVIEW_TIMEOUT_MS;
}
const SEARCH_TIMEOUT_MS = 48000;
const SITE_TIMEOUT_MS = 315000;
const BATCH_SEARCH_TIMEOUT_MS = 52000;

const logger = {
  info: (...args) => console.info("[SubtitleFinderUI]", ...args),
  warn: (...args) => console.warn("[SubtitleFinderUI]", ...args),
  error: (...args) => console.error("[SubtitleFinderUI]", ...args),
};

const nodes = {
  form: document.querySelector("#searchForm"),
  query: document.querySelector("#queryInput"),
  clearQueryButton: document.querySelector("#clearQueryButton"),
  source: document.querySelector("#sourceSelect"),
  language: document.querySelector("#languageSelect"),
  settingsButton: document.querySelector("#settingsButton"),
  aboutButton: document.querySelector("#aboutButton"),
  appVersion: document.querySelector("#appVersion"),
  aboutVersion: document.querySelector("#aboutVersion"),
  updateLink: document.querySelector("#updateLink"),
  checkUpdatesButton: document.querySelector("#checkUpdatesButton"),
  aboutUpdateLink: document.querySelector("#aboutUpdateLink"),
  updateStatus: document.querySelector("#updateStatus"),
  resultSummary: document.querySelector("#resultSummary"),
  showOtherSearchResults: document.querySelector("#showOtherSearchResults"),
  statusBadge: document.querySelector("#statusBadge"),
  sourceStats: document.querySelector("#sourceStats"),
  resultsBody: document.querySelector("#resultsBody"),
  selectAllResults: document.querySelector("#selectAllResults"),
  previewMeta: document.querySelector("#previewMeta"),
  previewText: document.querySelector("#previewText"),
  closePreviewButton: document.querySelector("#closePreviewButton"),
  copyButton: document.querySelector("#copyButton"),
  chooseDirButton: document.querySelector("#chooseDirButton"),
  syncButton: document.querySelector("#syncButton"),
  cancelSyncButton: document.querySelector("#cancelSyncButton"),
  syncProgress: document.querySelector("#syncProgress"),
  syncStatus: document.querySelector("#syncStatus"),
  previewFeedback: document.querySelector("#previewFeedback"),
  downloadButton: document.querySelector("#downloadButton"),
  conversionSelect: document.querySelector("#conversionSelect"),
  batchDownloadButton: document.querySelector("#batchDownloadButton"),
  aboutModal: document.querySelector("#aboutModal"),
  thirdPartyLicensesButton: document.querySelector("#thirdPartyLicensesButton"),
  closeAboutButton: document.querySelector("#closeAboutButton"),
  closeAboutFooterButton: document.querySelector("#closeAboutFooterButton"),
  settingsModal: document.querySelector("#settingsModal"),
  closeSettingsButton: document.querySelector("#closeSettingsButton"),
  saveSettingsButton: document.querySelector("#saveSettingsButton"),
  contextMenuSetting: document.querySelector("#contextMenuSetting"),
  contextMenuToggle: document.querySelector("#contextMenuToggle"),
  settingsMessage: document.querySelector("#settingsMessage"),
  scanVideoExclusionRules: document.querySelector("#scanVideoExclusionRulesInput"),
  scanFolderExclusionRules: document.querySelector("#scanFolderExclusionRulesInput"),
  subtitleExclusionKeywords: document.querySelector("#subtitleExclusionKeywordsInput"),
  subtitleSaveFilterEnabled: document.querySelector("#subtitleSaveFilterEnabled"),
  minSubtitleSize: document.querySelector("#minSubtitleSizeInput"),
  subtitleSaveFilterKeywords: document.querySelector("#subtitleSaveFilterKeywords"),
  customDictionary: document.querySelector("#customDictionaryInput"),
  autoConvertChinese: document.querySelector("#autoConvertChinese"),
  preferredChinese: document.querySelector("#preferredChineseSelect"),
  selectVideoButton: document.querySelector("#selectVideoButton"),
  scanVideoButton: document.querySelector("#scanVideoButton"),
  batchPanel: document.querySelector("#batchPanel"),
  startBatchButton: document.querySelector("#startBatchButton"),
  restoreBatchButton: document.querySelector("#restoreBatchButton"),
  pauseBatchButton: document.querySelector("#pauseBatchButton"),
  retryBatchButton: document.querySelector("#retryBatchButton"),
  batchProgress: document.querySelector("#batchProgress"),
  namingPreset: document.querySelector("#namingPresetSelect"),
  cloudBatchNaming: document.querySelector("#cloudBatchNaming"),
  batchConcurrency: document.querySelector("#batchConcurrencySelect"),
  batchMode: document.querySelector("#batchModeSelect"),
  batchSaveCountLabel: document.querySelector("#batchSaveCountLabel"),
  batchSaveCount: document.querySelector("#batchSaveCountSelect"),
  batchIncludeLabel: document.querySelector("#batchIncludeLabel"),
  batchIncludeExisting: document.querySelector("#batchIncludeExisting"),
  openBatchReview: document.querySelector("#openBatchReview"),
  batchReviewModal: document.querySelector("#batchReviewModal"),
  batchReviewList: document.querySelector("#batchReviewList"),
  batchReviewProgress: document.querySelector("#batchReviewProgress"),
  closeBatchReview: document.querySelector("#closeBatchReview"),
  saveBatchReview: document.querySelector("#saveBatchReview"),
  assrtToken: document.querySelector("#assrtTokenInput"),
  videoScanMeta: document.querySelector("#videoScanMeta"),
  videoScanSummary: document.querySelector("#videoScanSummary"),
  videoSubtitleFilter: document.querySelector("#videoSubtitleFilter"),
  cloudSaveSummary: document.querySelector("#cloudSaveSummary"),
  videoList: document.querySelector("#videoList"),
  videoListPagination: document.querySelector("#videoListPagination"),
  videoListPage: document.querySelector("#videoListPage"),
  videoListPrevious: document.querySelector("#videoListPrevious"),
  videoListNext: document.querySelector("#videoListNext"),
  recentList: document.querySelector("#recentList"),
  clearRecentButton: document.querySelector("#clearRecentButton"),
};

const isLibrary = source => source === "local" || source === "drive115";
const batchSource = document.querySelector("#batchSource");
const monitorSource = document.querySelector("#monitorSource");
const sources = sourcePicker({ single: nodes.source, batch: batchSource, monitor: monitorSource }, apiUrl, setStatus, openSettingsDialog);
const tools = document.querySelectorAll(".rail-tools button");
function showTool(id) {
  for (const button of tools) {
    const target = button.getAttribute("aria-controls");
    document.getElementById(target).hidden = target !== id;
    button.setAttribute("aria-expanded", String(target === id));
  }
}
for (const button of tools) button.onclick = () => {
  const id = button.getAttribute("aria-controls");
  showTool(document.getElementById(id).hidden ? id : "");
  if (id === "libraries" && !document.getElementById(id).hidden) void drive115UI.refreshLibrary();
};
document.querySelector('[aria-controls="destination"]').hidden = !window.subtitleFinder?.selectDownloadDir;
document.querySelector('[aria-controls="monitoring"]').hidden = !window.subtitleFinder?.monitor;
const accountPanel = document.querySelector("#sourceAccounts");
let sessionPromise;
async function sourceHeaders(url, headers = {}) {
  const bridge = window.subtitleFinder;
  if (!bridge?.sourceSession || new URL(url, location.href).origin !== new URL(apiUrl("/"), location.href).origin) return headers;
  try {
    sessionPromise ??= bridge.sourceSession();
    return { ...headers, "x-source-session": await sessionPromise };
  } catch (error) {
    sessionPromise = null;
    throw error;
  }
}

function resetSourceResults(source) {
  const affected = result => result.source === source && (source !== "assrt" || result.usesToken);
  const reset = result => Object.assign(result, { deferred: true, quotaLimited: false,
    validationError: "", manualVerification: false, failureKind: "", saveRestriction: "" });
  for (const item of state.results.filter(affected)) {
    if (state.selectedId === item.id) clearPreview();
    state.selectedDownloadIds.delete(item.id);
    reset(item);
  }
  if (source === "assrt" || source === "addic7ed") state.results = state.results.filter(item => !affected(item));
  for (const task of state.batchTasks) {
    if (!task.candidates?.some(item => affected(item.result))) continue;
    for (const item of task.candidates) {
      if (!item.saved && affected(item.result)) { item.selected = false; reset(item.result); }
    }
    if (source === "assrt") {
      task.candidates = task.candidates.filter(item => item.saved || !affected(item.result));
      if (!task.candidates.length && task.status === "ready") task.status = "pending";
    }
  }
  if (!nodes.batchReviewModal.hidden) renderBatchReview();
  renderResults(state.results);
  state.refreshResultSummary?.();
  renderBatchMatchState();
  scheduleBatchStateSave();
}

async function manageAccount(action) {
  const panel = accountPanel;
  if (panel.dataset.busy) return;
  const status = document.querySelector("#accountStatus");
  const buttons = panel.querySelectorAll("button");
  const token = nodes.assrtToken.value.trim();
  const av = action === "login" || action === "logout";
  const addic = action === "addicLogin" || action === "addicLogout";
  const remember = document.querySelector(addic ? "#rememberAddic" : av || action === "verify" ? "#rememberAv" : "#rememberToken").checked;
  if (action !== "status" && (state.batchSaving || state.downloadSaving || state.batchRunPromise || monitorBusy || state.searchController || state.searchRankingController)) {
    status.textContent = "请在当前任务结束后更换账号";
    return;
  }
  panel.dataset.busy = "yes";
  buttons.forEach(button => button.disabled = true);
  status.textContent = action === "status" ? "" : "处理中…";
  try {
    const url = apiUrl("/api/source-account");
    const headers = await sourceHeaders(url, { "content-type": "application/json" });
    const id = action === "login" ? await window.subtitleFinder.loginAv() : undefined;
    if (action === "login" && !id) { status.textContent = "已取消登录"; return; }
    const response = await fetch(url, { method: "POST", headers,
      body: JSON.stringify({ action, id, remember, token: action === "check" ? token : undefined }) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    document.querySelector("#avStatus").textContent = data.expired ? "登录已过期" : data.av ? (data.limited ? "已达限额" : data.verified ? "已登录" : "已保存登录") : data.guest ? "访客会话" : "未登录";
    const button = name => panel.querySelector('[data-account="' + name + '"]');
    document.querySelector("#addicStatus").textContent = data.addicExpired ? "登录已过期" : data.addic ? "已保存登录" : "未登录";
    button("addicLogin").textContent = data.addic ? "重新登录" : "登录";
    button("addicLogout").hidden = !data.addic;
    if (data.addic) document.querySelector("#rememberAddic").checked = data.rememberAddic;
    if (action === "addicLogin") status.textContent = data.rememberAddic ? "Addic7ed 会话已加密保存" : "Addic7ed 仅本次登录";
    if (addic) resetSourceResults("addic7ed");
    button("login").textContent = data.av ? "重新登录" : "登录";
    button("verify").textContent = data.challenge ? "验证受阻页面" : "网站验证";
    button("logout").hidden = !data.av && !data.guest;
    button("logout").textContent = data.av ? "退出" : "清除";
    button("forget").hidden = !data.token;
    document.querySelector("#assrtStatus").textContent = data.token ? "已配置" : "未配置";
    nodes.assrtToken.placeholder = data.token ? "已配置，留空检查当前配额" : "填写个人 Token";
    document.querySelector("#rememberToken").checked = data.remembered;
    document.querySelector("#rememberAv").checked = data.rememberAv;
    if (action === "check" || action === "forget") nodes.assrtToken.value = "";
    if (action === "verify" && data.expired) resetSourceResults("avsubtitles");
    if (action === "check") {
      status.textContent = data.quota < 0 ? "ASSRT 验证成功，原站未提供剩余次数" : "ASSRT 剩余 " + data.quota + " 次（查询时）";
    } else if (action === "verify") {
      status.textContent = data.expired ? "登录已过期" : "原站页面可用，出现验证时请按提示操作";
    } else if (!addic) {
      status.textContent = data.notice || (data.challenge ? "AVSubtitles 上次请求被拦截，可打开受阻页面验证" :
        data.available ? "" : "设备安全存储不可用，仅支持本次使用");
    }
    if (av || action === "forget" || (action === "check" && data.changed)) resetSourceResults(av ? "avsubtitles" : "assrt");
  } catch (error) {
    status.textContent = error.message || "账号操作失败";
  } finally {
    delete panel.dataset.busy;
    buttons.forEach(button => button.disabled = false);
  }
}

if (window.subtitleFinder?.sourceSession) {
  const token = document.querySelector("#tokenField");
  token.className = "settings-field";
  document.querySelector("#tokenSlot").append(token);
  accountPanel.hidden = false;
  accountPanel.onclick = event => {
    if (event.target.dataset.account) void manageAccount(event.target.dataset.account);
  };
}
const libraryTiming = document.querySelector("#libraryTiming");
const appliedOffsets = new Map();
const libraryOffset = document.querySelector("#libraryOffset");
const outputMode = document.querySelector("#outputMode");
const outputPick = document.querySelector("#outputPick");
const outputLabel = document.querySelector("#outputLabel");
const useCloudOutput = document.querySelector("#useCloudOutput");
let fixedDirectory = "";
let fixedLabel = "";
const drive115UI = initDrive115({
  onRecovered: restoreCloudWrite,
  localVideo: localDownloadVideo,
  onMonitor: folder => void configureMonitor(folder),
  onAccountLost() {
    if (state.searchController || state.searchRankingController || state.results.some(row => row.source === "drive115") ||
        state.videoFiles[0]?.remote115 || nodes.previewMeta.textContent.startsWith("115 ·")) clearSearchResults();
    if (state.videoFiles[0]?.remote115) {
      pauseBatchMatch();
      state.videoFiles = [];
      state.videoDirectoryLabel = state.activeVideoPath = "";
      resetBatchMatch();
      renderVideoFiles();
      renderBatchMatchState();
    } else {
      for (const task of state.batchTasks) {
        if (!task.candidates?.some(item => item.result.source === "drive115")) continue;
        task.candidates = task.candidates.filter(item => item.result.source !== "drive115");
        if (!task.candidates.length && task.status === "ready") task.status = "pending";
      }
      renderBatchMatchState();
    }
    if (!nodes.batchReviewModal.hidden) renderBatchReview();
  },
  onOutputChange() {
    useCloudOutput.checked = false;
    renderBatchMatchState();
  },
  apiUrl,
  getLanguage: () => nodes.language.value,
  shouldMatchVideoName: () => state.matchVideoName,
  namingPreset: () => state.namingPreset,
  targetBaseName: () => buildPreferredSubtitleBaseName(state.results.find(item => item.id === state.selectedId)),
  onSelect(video) {
    clearActiveVideoSelection();
    nodes.query.value = video.query;
    renderClearQueryButton();
    void searchSubtitles();
  },
  onTargetChange: renderSubtitleSyncState,
  onSubtitle(data) {
    clearPreview();
    state.previewText = data.text;
    state.downloadFileName = data.fileName;
    nodes.previewText.textContent = data.text;
    nodes.previewMeta.textContent = "115 · " + data.fileName + " · " + data.cueCount + " 条";
    renderSubtitleSyncState();
    openMobilePreview();
  },
  onFolder: (result) => loadVideoSelectionResult(result, { cloud115: true }),
  getSubtitle() {
    if (!state.downloadUrl || !state.selectedId) return null;
    const params = new URL(state.downloadUrl, window.location.href).searchParams;
    return { id: state.selectedId, fileName: state.downloadFileName,
      language: params.get("lang") || "zh-CN", conversion: params.get("convert") || "", offset: params.get("offset") };
  },
  selectedDownloads,
  onSave: saveCloudSelection,
  onClear() {
    nodes.cloudSaveSummary.hidden = true;
    if (getActiveVideo()?.remote115) clearActiveVideoSelection();
  },
});

/*
 * ================================================================================
 * 步骤1：初始化前端页面
 * ================================================================================
 * 目标：
 * 1) 绑定搜索、预览、复制、最近搜索事件
 * 2) 恢复最近搜索列表
 */
logger.info("开始初始化页面...");

// 1.1 绑定搜索表单
nodes.form.addEventListener("submit", (event) => {
  event.preventDefault();
  void searchSubtitles();
});

// 1.2 绑定复制按钮
nodes.copyButton.addEventListener("click", async () => {
  await copyPreviewText();
});

// 1.3 绑定搜索框清空
nodes.clearQueryButton.addEventListener("click", () => {
  clearSearchQuery();
});

nodes.query.addEventListener("input", () => {
  const activeVideo = getActiveVideo();
  if (activeVideo && !activeVideo.remote115 && nodes.query.value.trim() !== activeVideo.query) {
    clearActiveVideoSelection();
    clearSearchResults();
  }
  renderClearQueryButton();
});

// 1.4 绑定设置弹窗
const settingsTabs = [...nodes.settingsModal.querySelectorAll('[role="tab"]')];
const settingsBody = nodes.settingsModal.querySelector(".settings-body");
const sourceEditor = document.querySelector("#sourceEditor");
let settingsDirty = false;
let accountsLoaded = false;
let originalContextMenu;

function showSettingsTab(key) {
  for (const tab of settingsTabs) {
    const selected = tab.id === "tab-" + key;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
    document.getElementById(tab.getAttribute("aria-controls")).hidden = !selected;
    if (selected) tab.focus({ preventScroll: true });
  }
  settingsBody.scrollTop = 0;
  if (key === "sources" && !accountPanel.hidden && !accountsLoaded) {
    accountsLoaded = true;
    void manageAccount("status");
  }
}

for (const [index, tab] of settingsTabs.entries()) {
  tab.onclick = () => showSettingsTab(tab.id.slice(4));
  tab.onkeydown = event => {
    const count = settingsTabs.length;
    const next = { ArrowRight: (index + 1) % count, ArrowLeft: (index + count - 1) % count,
      Home: 0, End: count - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    settingsTabs[next].click();
  };
}
function markSettingsDirty(event) {
  if (event.target.closest("#panel-sources")) return;
  settingsDirty = true;
  nodes.settingsMessage.textContent = "";
  nodes.saveSettingsButton.textContent = "保存";
}
settingsBody.addEventListener("input", markSettingsDirty);
settingsBody.addEventListener("change", markSettingsDirty);
nodes.settingsButton.hidden = !window.subtitleFinder;
nodes.settingsButton.addEventListener("click", () => {
  void openSettingsDialog();
});

nodes.closeSettingsButton.addEventListener("click", () => {
  closeSettingsDialog();
});

nodes.settingsModal.addEventListener("keydown", event => {
  if (event.key !== "Tab") return;
  const items = [...nodes.settingsModal.querySelectorAll('summary, button, input, textarea, select')]
    .filter(item => item.tabIndex >= 0 && !item.disabled && item.getClientRects().length);
  const first = items[0];
  const last = items.at(-1);
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last?.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first?.focus();
  }
});

nodes.settingsModal.addEventListener("click", (event) => {
  if (event.target === nodes.settingsModal) closeSettingsDialog();
});

nodes.saveSettingsButton.addEventListener("click", () => {
  if (settingsDirty) void saveSettings();
  else closeSettingsDialog();
});

// 1.5 绑定关于弹窗
nodes.aboutButton.addEventListener("click", () => {
  openAboutDialog();
});

nodes.closeAboutButton.addEventListener("click", () => {
  closeAboutDialog();
});

nodes.closeAboutButton.addEventListener("pointerdown", (event) => {
  event.stopPropagation();
});

nodes.closeAboutFooterButton.addEventListener("click", () => {
  closeAboutDialog();
});

nodes.thirdPartyLicensesButton.addEventListener("click", () => {
  void openThirdPartyLicenses();
});

nodes.aboutModal.addEventListener("pointerup", (event) => {
  const closeButton = event.target instanceof Element ? event.target.closest("[data-about-close]") : null;
  if (closeButton) {
    closeAboutDialog();
  }
});

nodes.aboutModal.addEventListener("click", (event) => {
  if (event.target instanceof Element && event.target.closest("[data-about-close]")) {
    closeAboutDialog();
    return;
  }
  if (event.target === nodes.aboutModal) {
    closeAboutDialog();
  }
});

document.addEventListener("keydown", (event) => {
  if (sourceEditor.open) return;
  if (event.key === "Escape" && !nodes.settingsModal.hidden) {
    closeSettingsDialog();
    return;
  }
  if (event.key === "Escape" && !nodes.aboutModal.hidden) {
    closeAboutDialog();
  }
});

nodes.closePreviewButton.addEventListener("click", () => {
  closeMobilePreview();
});

// 1.6 绑定字幕下载按钮
nodes.downloadButton.addEventListener("click", async () => {
  if (useCheckedDownloads(selectedDownloads())) await downloadSelectedSubtitles();
  else await downloadSubtitle();
});

nodes.conversionSelect.addEventListener("change", () => {
  const target = nodes.conversionSelect.value || "";
  if (target === state.conversionTarget) return;
  state.conversionTarget = target;
  if (state.minSubtitleSizeKb && state.lastSearchQuery) {
    void searchSubtitles(state.lastSearchQuery, { preserveSelection: true });
  } else if (state.selectedId) {
    void previewSubtitle(state.selectedId, { preserveSelection: true });
  }
});

// 1.6 绑定批量下载按钮
nodes.batchDownloadButton.addEventListener("click", async () => {
  await downloadSelectedSubtitles();
});

// 1.7 绑定结果全选
nodes.selectAllResults.addEventListener("change", () => {
  toggleSelectAllResults();
});

nodes.showOtherSearchResults.addEventListener("click", () => {
  state.showOtherSearchResults = !state.showOtherSearchResults;
  renderResults(state.results);
  setActiveRow(state.selectedId);
});

// 1.8 绑定保存位置选择
nodes.chooseDirButton.addEventListener("click", async () => {
  if (outputMode.value === "fixed") await chooseFixedDirectory();
  else await chooseDownloadDir();
});
useCloudOutput.onchange = renderBatchMatchState;
outputPick.onclick = chooseFixedDirectory;
let savedOutputMode = "video";
outputMode.onchange = async () => {
  if (outputMode.value === "fixed" && !fixedDirectory) {
    if (!await chooseFixedDirectory()) outputMode.value = savedOutputMode;
  } else await saveLocalOutput(fixedDirectory, fixedLabel);
};

async function saveLocalOutput(directory, label) {
  outputMode.disabled = outputPick.disabled = true;
  try {
    const localOutput = { mode: outputMode.value, directory, label };
    const response = await fetch(apiUrl("/api/settings"), {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ localOutput }),
    });
    const data = await response.json();
    if (!response.ok || !data.saved) throw new Error(data.detail || "保存位置设置失败");
    savedOutputMode = localOutput.mode;
    fixedDirectory = directory;
    fixedLabel = label;
    return true;
  } catch (error) {
    outputMode.value = savedOutputMode;
    setStatus(error.message, "error");
    return false;
  } finally {
    outputMode.disabled = outputPick.disabled = false;
    renderSubtitleSyncState();
    renderBatchMatchState();
  }
}

async function pickDirectory(requirePersistent = false, preview = false, videoPath = "") {
  const run = state.searchRunId;
  const id = state.selectedId;
  const report = (message, tone) => {
    if (preview && (run !== state.searchRunId || id !== state.selectedId)) return;
    setStatus(message, tone);
    if (preview) showPreviewFeedback(message, tone);
  };
  try {
    const result = await window.subtitleFinder.selectDownloadDir(videoPath);
    if (result?.error || result?.canWrite === false) throw new Error(result.error || "该目录不可写，请重新选择");
    if (requirePersistent && result?.persisted === false) throw new Error("无法保留目录授权，请改选其他目录");
    if (result?.selected && result.directory) return result;
    report("已取消选择目录", "warn");
  } catch (error) {
    const reason = String(error.message || "").replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
    report(reason || "无法打开目录，请重新选择", "error");
  }
  return null;
}

async function chooseFixedDirectory() {
  const choice = await pickDirectory(true);
  if (!choice) return false;
  return saveLocalOutput(choice.directory, choice.label || choice.directory);
}

// 1.8.1 绑定 Windows 自动校时和取消
let syncReference = null;
let syncVideo = null;
let syncOwner = null;
const saveSyncedCopy = document.querySelector("#saveSyncedCopy");
function offerSyncedCopy(event) {
  if (!event.copyName || event.videoId !== drive115UI.video?.id) return;
  const target = drive115UI.video;
  saveSyncedCopy.hidden = false;
  saveSyncedCopy.disabled = false;
  saveSyncedCopy.textContent = "校时副本存到 115";
  saveSyncedCopy.onclick = async () => {
    if (drive115UI.video !== target || !drive115UI.isSignedIn(target.accountId)) {
      saveSyncedCopy.hidden = true;
      return showPreviewFeedback("请重新选择原视频并校时", "warn");
    }
    const destination = drive115UI.output;
    if (!window.confirm("将 " + event.copyName + " 另存到 115 " + (destination?.label || target.name + " 所在目录") + "？已有同名文件不会覆盖。")) return;
    saveSyncedCopy.disabled = true;
    try {
      const result = await window.subtitleFinder.saveSyncedCopy(event.jobId, destination, drive115UI.recovery.retryFor(target.accountId, destination?.id ?? target.parentId));
      if (result.writeUnknown) drive115UI.recovery.failed(result, target.accountId);
      else if (result.saved) void drive115UI.recovery.refresh();
      if (!result.saved) throw new Error(result.error || "校时副本保存失败");
      recordCloudSave(target, result);
      if (target !== drive115UI.video) return;
      saveSyncedCopy.hidden = true;
      showPreviewFeedback((result.duplicate ? "115 已存在 · " : "已存到 115 · ") + result.fileName, "ok");
    } catch (error) {
      if (target === drive115UI.video) showPreviewFeedback(error.message, "error");
    } finally { saveSyncedCopy.disabled = false; }
  };
}
document.querySelector("#pinReference").onclick = () => {
  if (!state.previewText) return;
  syncReference = { text: state.previewText, name: state.downloadFileName };
  renderSubtitleSyncState();
};
document.querySelector("#clearReference").onclick = () => {
  syncReference = null;
  renderSubtitleSyncState();
};
nodes.syncButton.addEventListener("click", () => {
  void syncCurrentSubtitle();
});

nodes.cancelSyncButton.addEventListener("click", () => {
  void cancelCurrentSubtitleSync();
});

// 1.9 绑定视频文件夹扫描
const localStart = document.querySelector("#localStart");
const localEnd = document.querySelector("#localEnd");
const resultFilter = document.querySelector("#resultFilter");
const skipPolicy = document.querySelector("#skipPolicy");
function renderRange() {
  const changed = Number(localStart.value) > 1 || localEnd.value;
  document.querySelector('[aria-controls="range"]').classList.toggle("active", Boolean(changed));
  nodes.scanVideoButton.textContent = changed ? "按范围扫描" : "文件夹";
}
localStart.oninput = localEnd.oninput = renderRange;
document.querySelector("#nextRange").onclick = () => {
  const last = Number(localEnd.value) || Number(localStart.value) + 499;
  localStart.value = String(last + 1);
  localEnd.value = "";
  renderRange();
};
resultFilter.onchange = () => {
  // 查找某类任务时展示该类全部视频，避免“已保存”与“仅缺字幕”相互抵消。
  showVideoListPage(0);
  renderBatchMatchState();
};
skipPolicy.onchange = () => { updateBatchScope(); showVideoListPage(0); };

function eligible(video) {
  if (skipPolicy.value === "external") return !video.hasExternalSubtitle;
  if (skipPolicy.value === "chinese") {
    return !video.existingSubtitles?.some(name => /(?:^|[._ -])(?:zh|chs|cht|chi|zho|chinese)(?=[.( _-])|简体|繁体|中文|中字/i.test(name))
      && !hasMatchingEmbeddedSubtitle(video, "zh");
  }
  return !video.hasSubtitle;
}

function matchesResult(task) {
  if (!resultFilter.value) return true;
  if (task?.status === "no-result") return (task.reason || "empty") === resultFilter.value;
  return task?.status === resultFilter.value;
}

document.querySelector("#exportMissing").onclick = async () => {
  const tasks = new Map(state.batchTasks.map(task => [task.videoPath, task]));
  const lines = state.videoFiles.filter(video => !video.hasSubtitle).map(video => [
    video.directoryLabel ? video.directoryLabel + "/" + video.name : video.relativePath || video.name,
    tasks.get(video.path)?.message || "缺字幕",
  ].join(" · "));
  if (!lines.length) return setStatus("没有缺字幕视频", "ok");
  const text = "\uFEFF" + lines.join("\r\n");
  try {
    if (window.subtitleFinder?.saveMissingList) {
      const result = await window.subtitleFinder.saveMissingList(text, state.downloadDir);
      if (!result.saved) throw new Error(result.error || "导出失败");
    } else {
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
      link.download = "缺字幕清单.txt";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    }
    setStatus("已请求导出 " + lines.length + " 条", "ok");
  } catch (error) { showPreviewFeedback(error.message, "error"); }
};

nodes.scanVideoButton.addEventListener("click", async () => {
  await scanVideoFolder();
});

nodes.selectVideoButton.addEventListener("click", async () => {
  await selectSingleVideo();
});

// 1.10 绑定文件夹批量匹配
nodes.startBatchButton.addEventListener("click", () => {
  void startOrResumeBatchMatch();
});

nodes.restoreBatchButton.addEventListener("click", () => { void restorePreviousBatch(); });

nodes.pauseBatchButton.addEventListener("click", () => {
  pauseBatchMatch();
});

nodes.retryBatchButton.addEventListener("click", () => {
  void retryBatchMatch();
});

nodes.batchMode.addEventListener("change", updateBatchScope);
nodes.batchSaveCount.addEventListener("change", scheduleBatchStateSave);
nodes.batchIncludeExisting.addEventListener("change", updateBatchScope);
nodes.openBatchReview.addEventListener("click", openBatchReview);
nodes.closeBatchReview.addEventListener("click", closeBatchReview);
nodes.saveBatchReview.addEventListener("click", () => { void saveBatchReview(); });
nodes.batchReviewModal.addEventListener("keydown", (event) => {
  if (reading && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
    event.preventDefault();
    showReaderFind(true);
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    if (reading && !readerFind.hidden) {
      showReaderFind(false);
      readerSearch.focus();
    } else if (reading) leaveReader();
    else closeBatchReview();
  }
  if (event.key === "Tab") {
    const scope = reading && matchMedia("(max-width: 860px)").matches ? reader : nodes.batchReviewModal;
    const focusable = [...scope.querySelectorAll("summary, button:not(:disabled), input:not(:disabled), pre[tabindex], a[href]")]
      .filter((element) => element.getClientRects().length);
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  }
});

nodes.batchConcurrency.addEventListener("change", () => {
  state.batchConcurrency = clampNumber(Number(nodes.batchConcurrency.value), 1, 3, 2);
  localStorage.setItem("subtitle-finder-batch-concurrency", String(state.batchConcurrency));
  scheduleBatchStateSave();
});

nodes.assrtToken.addEventListener("input", () => {
  if (accountPanel.hidden) state.assrtToken = nodes.assrtToken.value.trim();
});

const addicOptions = [["fr","法文"],["es","西班牙文"],["es-419","拉美西班牙文"],["it","意大利文"],["de","德文"],["pt","葡萄牙文"],["pt-BR","巴西葡萄牙文"],["ru","俄文"],["ar","阿拉伯文"],["tr","土耳其文"],["nl","荷兰文"],["pl","波兰文"],["sv","瑞典文"],["bg","保加利亚文"],["ro","罗马尼亚文"],["el","希腊文"],["hu","匈牙利文"]];
function resetSearchFilters() {
  if (!state.lastSearchQuery && !state.results.length && !state.searchController) return;
  clearSearchResults();
  nodes.resultSummary.textContent = "等待搜索";
  setStatus("就绪", "ready");
}

let previousLanguage = nodes.language.value;
const addicLanguageSelected = () => nodes.language.selectedOptions[0]?.hasAttribute("data-addic");
nodes.source.addEventListener("change", () => {
  resetSearchFilters();
  if (nodes.source.value === "addic7ed") {
    previousLanguage = nodes.language.value;
    if (!nodes.language.querySelector("[data-addic]")) {
      for (const [code, label] of addicOptions) {
        const option = new Option(label, code);
        option.dataset.addic = "";
        nodes.language.add(option);
      }
    }
  } else {
    const reset = addicLanguageSelected();
    nodes.language.querySelectorAll("[data-addic]").forEach(option => option.remove());
    if (reset) {
      nodes.language.value = previousLanguage;
      nodes.language.dispatchEvent(new Event("change"));
    }
  }
});

nodes.language.addEventListener("change", () => {
  resetSearchFilters();
  if (!addicLanguageSelected()) previousLanguage = nodes.language.value;
  pauseBatchMatch();
  state.videoFiles = normalizeScannedVideoFiles(state.videoFiles);
  syncConversionControl(state.autoConvertChinese);
  renderVideoFiles();
  scheduleBatchStateSave();
});

// 视频状态只筛选列表，不改变批次范围和跳过策略。
nodes.videoSubtitleFilter.addEventListener("change", () => {
  state.videoFilter = nodes.videoSubtitleFilter.value;
  localStorage.setItem("subtitle-finder-video-filter", state.videoFilter);
  resultFilter.value = "";
  showVideoListPage(0);
  renderBatchMatchState();
});
nodes.videoListPrevious.addEventListener("click", () => showVideoListPage(state.videoListPage - 1));
nodes.videoListNext.addEventListener("click", () => showVideoListPage(state.videoListPage + 1));

// 1.12 绑定最近搜索清理
nodes.clearRecentButton.addEventListener("click", () => {
  localStorage.removeItem("subtitle-finder-recent");
  renderRecent();
});

// 1.14 恢复保存位置和批量设置
restoreDownloadDir();
restoreVideoFilter();
restoreBatchSettings();
syncConversionControl();
const settingsReadyPromise = restoreAppSettings();
const batchStateReadyPromise = restorePersistentBatchState();
const driveLibraryReady = batchStateReadyPromise.then(() => drive115UI.restoreLibrary());
void driveLibraryReady.then(() => drive115UI.recovery.refresh());
if (window.subtitleFinder?.library) {
  const panel = document.querySelector("#libraryPanel");
  const info = document.querySelector("#libraryStatus");
  const list = document.querySelector("#libraryRoots");
  const summary = document.querySelector("#librarySummary");
  panel.hidden = false;
  let busy = false;
  let timer;
  async function update(action = "status", id) {
    if (busy) return;
    busy = true;
    clearTimeout(timer);
    panel.querySelectorAll("button").forEach(b => b.disabled = true);
    if (action !== "status") info.textContent = "正在更新索引…";
    try {
      await settingsReadyPromise;
      const status = await window.subtitleFinder.library(action, id);
      summary.textContent = `本地字幕库 · ${status.count} 份`;
      info.textContent = status.errors.join("；") || (status.busy ? "正在更新索引…" : "");
      list.replaceChildren();
      for (const root of status.roots) {
        const row = document.createElement("div");
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "移除";
        remove.onclick = () => update("remove", root.id);
        row.append(`${root.label} · ${root.count} 份`, remove);
        list.append(row);
      }
      if (status.busy) timer = setTimeout(() => update(), 800);
    } catch (error) {
      info.textContent = error.message || "更新失败，请检查目录读取权限";
    } finally {
      panel.querySelectorAll("button").forEach(b => b.disabled = false);
      busy = false;
    }
  }
  document.querySelector('[aria-controls="libraries"]').addEventListener("click", () => {
    if (!document.getElementById("libraries").hidden) void update();
  });
  document.querySelector("#libraryAdd").onclick = () => update("add");
  document.querySelector("#libraryRefresh").onclick = () => update("refresh");
  const android = window.subtitleFinder.platform === "android";
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void update(android ? "refresh" : "status");
  });
  void update(android ? "refresh" : "status");
}
document.querySelector("#applyOffset").onclick = () => {
  if (state.selectedId) void previewSubtitle(state.selectedId, { preserveSelection: true });
};
const applyBatchSource = document.querySelector("#applyBatchSource");
applyBatchSource.onclick = applySelectedBatchSource;
batchSource.onchange = event => {
  // 设置页修改或删除组合时只刷新选项。只有主动选择才替换当前批次的来源。
  if (event.detail?.groupRefresh) renderBatchMatchState();
  else applySelectedBatchSource();
};

function applySelectedBatchSource() {
  if (state.batchStatus === "paused" && !batchSource.disabled) {
    const selected = sources.snapshot(batchSource);
    if (selected.source === state.batchSourceSnapshot?.source) selected.accountId = state.batchSourceSnapshot.accountId;
    state.batchSourceSnapshot = selected;
  }
  renderBatchMatchState();
}
nodes.checkUpdatesButton.addEventListener("click", () => { void checkForUpdates(); });
void settingsReadyPromise.then(() => checkForUpdates());

// 1.14 渲染初始状态
renderClearQueryButton();
renderRecent();
renderBatchDownloadState();
renderBatchMatchState();
renderSubtitleSyncState();
logger.info("页面初始化完成");
void consumeDesktopLaunchTarget();
if (window.subtitleFinder && window.subtitleFinder.onLaunchTargetAvailable) {
  window.subtitleFinder.onLaunchTargetAvailable(() => {
    void consumeDesktopLaunchTarget();
  });
}
if (window.subtitleFinder && window.subtitleFinder.onVideoDropped) {
  window.subtitleFinder.onVideoDropped((result) => {
    void loadVideoSelectionResult(result, { singleVideo: true, startSearch: true });
  });
}
if (window.subtitleFinder && window.subtitleFinder.onSubtitleSyncEvent) {
  window.subtitleFinder.onSubtitleSyncEvent((event) => {
    handleSubtitleSyncEvent(event || {});
  });
}
window.addEventListener("pagehide", () => {
  if (!state.batchSwitching) void savePersistentBatchState({ immediate: true });
});

async function checkForUpdates() {
  if (nodes.checkUpdatesButton.disabled) return;
  nodes.checkUpdatesButton.disabled = true;
  nodes.updateStatus.textContent = "正在检查更新…";
  try {
    const healthResponse = await fetch(apiUrl("/api/health"), { cache: "no-store" });
    const { version: currentVersion } = await healthResponse.json();
    if (!healthResponse.ok || !currentVersion) throw new Error("无法读取当前版本");
    nodes.appVersion.textContent = nodes.aboutVersion.textContent = `v${currentVersion}`;
    const response = await fetch(apiUrl("/api/update"), { cache: "no-store" });
    const release = await response.json();
    if (!response.ok) throw new Error(release.error);
    const platform = window.subtitleFinder?.platform;
    // 服务端只返回正式版，同号正式版比当前预发布版新。
    const [currentBase, prerelease] = currentVersion.split("-");
    const newer = release.version.localeCompare(currentBase, "en", { numeric: true }) > 0 ||
      (release.version === currentBase && Boolean(prerelease));
    const available = newer && (!platform || release.platforms.includes(platform));
    nodes.updateLink.hidden = !available;
    nodes.aboutUpdateLink.hidden = !available;
    if (available) {
      nodes.updateLink.textContent = `新版 v${release.version} 可用`;
      nodes.updateLink.href = release.url;
      nodes.aboutUpdateLink.href = release.url;
    }
    nodes.updateStatus.textContent = available ? `新版 v${release.version} 可用` : "当前平台暂无较新的正式版";
  } catch {
    nodes.updateStatus.textContent = "暂时无法检查更新，请稍后重试";
  } finally {
    nodes.checkUpdatesButton.disabled = false;
  }
}

async function searchSubtitles(searchQuery, { preserveSelection = false } = {}) {
  /*
   * ================================================================================
   * 步骤2：执行字幕搜索
   * ================================================================================
   * 目标：
   * 1) 读取输入字段
   * 2) 调用本地搜索接口
   * 3) 渲染结果表格
   */
  logger.info("开始搜索字幕...");
  await settingsReadyPromise;
  if (state.autoConvertChinese && !preserveSelection) syncConversionControl(true);

  // 2.1 建立本次搜索归属，并立即取消上一次网络等待
  state.resumeYify = null;
  state.yifyController?.abort();
  state.resumeAv = null;
  const searchRunId = state.searchRunId + 1;
  state.searchRunId = searchRunId;
  state.searchRankingController?.abort();
  if (state.searchController) {
    state.searchController.abort();
    logger.info("已取消上一轮搜索等待");
  }

  // 2.2 读取搜索条件
  const query = searchQuery ?? nodes.query.value.trim();
  const { source } = sources.snapshot(nodes.source);
  const language = nodes.language.value;
  if (!query) {
    setStatus("请输入片名或番号", "warn");
    nodes.query.focus();
    logger.info("搜索字幕完成: 空字段");
    return;
  }

  // 2.3 选择本地视频时补齐指纹和内封字幕信息
  const previewId = preserveSelection ? state.selectedId : "";
  if (!preserveSelection) appliedOffsets.clear();
  const checkedIds = preserveSelection ? new Set(state.selectedDownloadIds) : null;
  setStatus("搜索中", "busy");
  nodes.resultSummary.textContent = `搜索 ${query}`;
  state.lastSearchQuery = query;
  nodes.cloudSaveSummary.hidden = true;
  state.refreshResultSummary = null;
  state.showOtherSearchResults = false;
  nodes.showOtherSearchResults.hidden = true;
  state.results = [];
  state.selectedDownloadIds.clear();
  syncSelectAllResults();
  renderBatchDownloadState();
  renderSourceStats([{ sourceLabel: nodes.source.selectedOptions[0].textContent, status: "busy", statusLabel: "搜索中", count: "-", duration: "-" }]);
  nodes.resultsBody.innerHTML = `<tr class="empty-row"><td colspan="6">正在搜索...</td></tr>`;
  clearPreview();

  try {
    if (includesSource(source, "drive115")) await driveLibraryReady;
    if (state.searchRunId !== searchRunId) return;
    const localVideo = getActiveVideo();
    const cloudTarget = drive115UI.video;
    // 手动改词时仍保存到所选云盘视频，但搜索按新输入匹配。
    const activeVideo = cloudTarget
      ? (query === cloudTarget.query ? cloudTarget : null)
      : (localVideo?.remote115 ? null : localVideo);
    if ((source === "shooter" || source === "thunder-fingerprint") && !activeVideo) {
      throw new Error("该字幕源需要先选择本地或 115 视频");
    }
    const videoInfo = !isLibrary(source) && activeVideo && (!activeVideo.remote115 || needsFingerprint(source)) ? await inspectVideoForSearch(activeVideo) : {};
    const videoDurationMs = getVideoDurationMs(cloudTarget || activeVideo, videoInfo);
    if (state.searchRunId !== searchRunId) {
      logger.info(`搜索字幕完成: ${query} 已被新搜索替换`);
      return;
    }
    if (source === "shooter" && !videoInfo.shooterHash) {
      throw new Error(videoInfo.error || "无法读取射手网所需的视频指纹");
    }
    if (source === "thunder-fingerprint" && !videoInfo.thunderCid) {
      throw new Error(videoInfo.error || "无法读取迅雷所需的视频指纹");
    }
    if (activeVideo && Number(videoInfo.embeddedSubtitleCount || 0) > 0) {
      updateVideoInspectionState(activeVideo, videoInfo);
    }

    // 2.4 请求搜索接口
    const request = buildSearchRequest({
      query,
      source,
      language,
      limit: 80,
      video: activeVideo,
      videoInfo,
      videoDurationMs,
    });
    const interactive = source === "addic7ed" || source === "avsubtitles" && window.subtitleFinder?.sourceSession ||
      source === "yify" && window.subtitleFinder?.platform === "android";
    const data = await fetchSearchData(request, interactive ? SITE_TIMEOUT_MS : SEARCH_TIMEOUT_MS);
    if (state.searchRunId !== searchRunId) {
      logger.info(`搜索字幕完成: ${query} 的返回结果已过期`);
      return;
    }

    // 2.5 只由最新搜索渲染结果
    state.results = data.results || [];
    addRecent(query);
    const filterEnabled = state.subtitleSaveFilter.enabled;
    const minimumKb = state.minSubtitleSizeKb;
    if ((!filterEnabled && !minimumKb && !videoDurationMs && !state.results.some(item => item.deferred)) || !state.results.length) {
      renderResults(state.results);
    } else {
      nodes.resultsBody.innerHTML = `<tr class="empty-row"><td colspan="5">正在校验字幕正文…</td></tr>`;
    }
    renderSourceStats(data.sourceStats || []);
    let errorCount = Array.isArray(data.errors) ? data.errors.length : 0;
    const stats = data.sourceStats || [];
    const allFailed = errorCount > 0 && !stats.some(item => item.status === "done");
    const skipped = stats.length > 0 && stats.every(item => item.status === "skipped");
    setStatus(skipped ? "未启用" : allFailed ? "搜索失败" : errorCount ? "部分完成" : "完成", errorCount || skipped ? "warn" : "ok");
    if (!state.results.length && (errorCount || skipped)) {
      const emptyCell = nodes.resultsBody.querySelector(".empty-row td");
      if (emptyCell) emptyCell.textContent = skipped ? [...new Set(stats.map(item => item.message))].join(" · ")
        : allFailed ? "来源请求失败，请查看来源状态或切换来源。" : "已响应的来源没有匹配字幕，部分来源请求失败。";
    }
    const cacheLabel = data.cached ? " · 缓存" : "";

    const updateSummary = (count, excluded, progress = "", filtered = false, invalid = 0, tooSmall = 0) => {
      const errorLabel = errorCount ? ` · ${errorCount} 个源失败` : "";
      const filterLabel = excluded ? ` · 关键词排除 ${excluded} 条` : "";
      const countLabel = filtered ? `${count} 条命中保存特征` : `${count} 条可选`;
      const invalidLabel = invalid ? ` · ${invalid} 条正文无效` : "";
      const manualCount = state.results.filter(item => item.manualVerification).length;
      const manualLabel = manualCount ? ` · ${manualCount} 条需验证` : "";
      const pending = state.results.filter(item => item.deferred && !item.yifyPage && !item.quotaLimited && !item.validationError).length;
      const unread = state.results.filter(item => item.yifyPage && item.deferred && !item.validationError).length;
      const quota = state.results.some(item => item.quotaLimited);
      const failures = state.results.filter(item => item.validationError && !item.manualVerification && !item.invalidContent && !item.quotaLimited).length;
      const readLabel = [unread && `${unread} 条待查看`, pending && `${pending} 条待验证`, quota && "AVSubtitles 额度已用完，可切换来源", failures && `${failures} 条读取失败`].filter(Boolean).map(label => " · " + label).join("");
      nodes.resultSummary.textContent = `${countLabel}${readLabel}${manualLabel}${invalidLabel}${errorLabel}${filterLabel}${subtitleSizeFilterLabel(tooSmall, minimumKb)}${cacheLabel}${progress}`;
    };
    const excludedByTitle = Number(data.excludedCount || 0);
    const checkCount = state.results.filter(item => !item.deferred).length;
    updateSummary(checkCount, excludedByTitle);
    for (const [key, action, flag] of [["avsubtitles", "resumeAv", "verifyAv"], ["yify", "resumeYify", "verifyYify"]]) {
      if (!stats.some(item => item[flag])) continue;
      state[action] = async () => {
        const controller = key === "yify" ? (state.yifyController = new AbortController()) : undefined;
        const next = await resumeSiteSearch(request, key, action, controller);
        if (searchRunId !== state.searchRunId || !state[action]) return;
        const stat = next.sourceStats.find(item => item.source === key);
        if (stat?.status !== "done") throw new Error(stat?.message || "原站验证未完成");
        state[action] = null;
        errorCount = Math.max(0, errorCount - 1);
        stats[stats.findIndex(item => item.source === key)] = stat;
        renderSourceStats(stats);
        state.results.push(...next.results.filter(r => r.source === key && !state.results.some(old => old.id === r.id)));
        renderResults(state.results);
        if (state.selectedId) setActiveRow(state.selectedId);
        state.refreshResultSummary ||= () => updateSummary(state.results.filter(canSelectSearchResult).length, excludedByTitle);
        state.refreshResultSummary();
        setStatus(errorCount ? "部分完成" : "完成", errorCount ? "warn" : "ok");
      };
    }
    if (!state.results.length) return;

    const controller = new AbortController();
    state.searchRankingController = controller;
    updateSummary(checkCount, excludedByTitle, ` · 校验正文 0/${checkCount}`);
    try {
      const conversion = minimumKb ? state.conversionTarget : "";
      const checks = await checkSubtitleCandidates(state.results, { language, videoDurationMs, conversion }, controller, (done, total) => {
        updateSummary(checkCount, excludedByTitle, ` · 校验正文 ${done}/${total}`);
      });
      if (controller.signal.aborted || state.searchRunId !== searchRunId) return;
      let keywordCount = excludedByTitle + checks.filter(({ data }) => data?.excluded).length;
      let tooSmallCount = checks.filter(({ data }) => data?.tooSmall).length;
      const visible = checks.filter(({ result, data }) => {
        if (!data?.excluded && !data?.tooSmall) return true;
        state.selectedDownloadIds.delete(result.id);
        return false;
      });
      state.results = visible.sort((left, right) => compareCheckedSubtitles(left, right, videoDurationMs)).map(({ result, data, invalidContent, validationError }) => {
        if (validationError || result.deferred) state.selectedDownloadIds.delete(result.id);
        return {
          ...result,
          size: data?.size ? formatBytes(data.size) : result.size,
          recommendationLabel: data?.valid && !result.manualOnly ? subtitleRecommendationLabel(data, videoDurationMs) : "",
          invalidContent,
          validationError,
          saveRestriction: data?.saveRestriction || "",
        };
      });
      if (checkedIds) {
        for (const result of state.results) {
          if (checkedIds.has(result.id) && canSelectSearchResult(result)) state.selectedDownloadIds.add(result.id);
        }
      }
      renderResults(state.results);
      setActiveRow(state.selectedId);
      state.refreshResultSummary = (additionalTooSmall = 0, excluded = 0) => {
        keywordCount += excluded;
        tooSmallCount += additionalTooSmall;
        updateSummary(state.results.filter(canSelectSearchResult).length, keywordCount, "", filterEnabled,
          state.results.filter((item) => item.invalidContent).length, tooSmallCount);
      };
      state.refreshResultSummary();
      if (previewId && !state.selectedId && state.results.some(item => item.id === previewId && !item.manualVerification && !item.deferred)) {
        void previewSubtitle(previewId, { preserveSelection: true });
      }
    } finally {
      if (state.searchRankingController === controller) state.searchRankingController = null;
    }
    logger.info(`搜索字幕完成: ${state.results.length} 条`);
  } catch (error) {
    // 2.6 被新搜索替换的旧任务不再改写当前结果栏
    if (state.searchRunId !== searchRunId) {
      logger.info(`搜索字幕完成: ${query} 的异常已忽略`);
      return;
    }

    state.results = [];
    state.selectedDownloadIds.clear();
    renderResults([]);
    renderSourceStats([]);
    setStatus("失败", "error");
    nodes.resultSummary.textContent = String(error.message || error);
    logger.error("搜索字幕失败", error);
  }
}

function buildSearchRequest({ query, source, language, limit, batch = false, automatic = false, refresh = false, video = null, videoInfo = {}, videoDurationMs = getVideoDurationMs(video, videoInfo) }) {
  /*
   * ================================================================================
   * 步骤2.5：生成字幕搜索请求
   * ================================================================================
   * 目标：
   * 1) 手动搜索只携带原有片名、来源和语言参数
   * 2) 视频搜索携带文件名和版本信息，本地视频额外携带可用指纹
   */
  logger.info("开始生成字幕搜索请求...");

  // 2.5.1 保留原有搜索参数
  const params = new URLSearchParams({
    q: String(query || "").trim(),
    source: String(source || "all"),
    lang: String(language || "zh-CN"),
    limit: String(limit || 80),
  });
  if (refresh) params.set("refresh", "1");

  // 2.5.2 附加视频来源与匹配参数
  if (video) {
    if (!batch && video.query && query.trim() !== video.query.trim()) params.set("manualQuery", "1");
    if (includesSource(source, "shooter") && videoInfo.shooterHash) params.set("shooterHash", videoInfo.shooterHash);
    if (includesSource(source, "thunder-fingerprint") && videoInfo.thunderCid) params.set("thunderCid", videoInfo.thunderCid);
    params.set("videoFileName", video.name || "video.mkv");
    params.set("releaseName", video.name || query || "video.mkv");
    if (video.remote115) params.set("remote115", "1");
    if (video.catalogCode) params.set("catalogCode", video.catalogCode);
    for (const alias of Array.isArray(video.searchAliases) ? video.searchAliases.slice(0, 8) : []) {
      params.append("alias", alias);
    }
  }
  if (batch) params.set("batch", "1");
  if (automatic) params.set("automatic", "1");
  if (videoDurationMs > 0) params.set("videoDurationMs", String(videoDurationMs));
  const request = {
    url: apiUrl(`/api/search?${params.toString()}`),
    headers: includesSource(source, "assrt") && state.assrtToken ? { "x-assrt-token": state.assrtToken } : {},
  };

  logger.info("生成字幕搜索请求完成");
  return request;
}

async function resumeSiteSearch(request, source, action, controller) {
  const url = new URL(request.url, location.href);
  url.searchParams.set("source", source);
  url.searchParams.set("refresh", "1");
  url.searchParams.set(action, "1");
  return fetchSearchData({ url: url.href, headers: {} }, SITE_TIMEOUT_MS, controller);
}

async function fetchSearchData(request, timeoutMs, controller = null) {
  /*
   * ================================================================================
   * 步骤2.6：读取字幕搜索结果
   * ================================================================================
   * 目标：
   * 1) 统一手动搜索和批量匹配的接口错误处理
   * 2) ASSRT Token 只放请求头，不写入地址或本地存储
   */
  logger.info("开始读取字幕搜索结果...");

  // 2.6.1 发送请求并解析 JSON
  const source = new URL(request.url, location.href).searchParams.get("source") || "all";
  const session = ["avsubtitles", "assrt", "yify", "addic7ed"].some(key => includesSource(source, key));
  const headers = session ? await sourceHeaders(request.url, request.headers) : request.headers;
  const response = controller
    ? await fetchWithController(request.url, { headers, timeoutMs, controller })
    : await fetchWithUiTimeout(request.url, timeoutMs, { headers });
  const data = await response.json();
  if (!response.ok) throw new Error(data.detail || data.error || "搜索失败");

  logger.info("读取字幕搜索结果完成", Number(data.count || 0));
  return data;
}

async function fetchWithUiTimeout(url, timeoutMs, options = {}) {
  /*
   * ================================================================================
   * 步骤3：发送带超时的请求
   * ================================================================================
   * 目标：
   * 1) 新搜索开始时取消上一次搜索
   * 2) 后端或网络异常时不让界面一直停在搜索中
   */
  logger.info("开始发送带超时的请求...");

  // 3.1 创建本次搜索控制器
  const controller = new AbortController();
  state.searchController = controller;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  // 3.2 执行请求并清理控制器
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    logger.info("带超时的请求完成");
    return response;
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error("搜索超时，已停止等待慢源");
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (state.searchController === controller) {
      state.searchController = null;
    }
  }
}

async function fetchWithController(url, options = {}) {
  /*
   * ================================================================================
   * 步骤3.5：发送可暂停的批量请求
   * ================================================================================
   * 目标：
   * 1) 接受批量任务自己的 AbortController
   * 2) 到时或用户暂停时取消当前请求
   */
  logger.info("开始发送可暂停的批量请求...");

  // 3.5.1 将任务取消信号转发到单次请求控制器
  const taskController = options.controller;
  const requestController = new AbortController();
  let timedOut = false;
  const abortRequest = () => requestController.abort();
  taskController.signal.addEventListener("abort", abortRequest, { once: true });
  if (taskController.signal.aborted) abortRequest();
  const timer = setTimeout(() => {
    timedOut = true;
    requestController.abort();
  }, options.timeoutMs || BATCH_SEARCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, { headers: options.headers || {}, signal: requestController.signal });
    logger.info("发送可暂停的批量请求完成");
    return response;
  } catch (error) {
    if (error.name === "AbortError") {
      if (taskController.signal.aborted) throw new Error("搜索已暂停");
      if (timedOut) throw new Error("请求超时");
    }
    throw error;
  } finally {
    clearTimeout(timer);
    taskController.signal.removeEventListener("abort", abortRequest);
  }
}

function avHint(result) {
  if (result.source === "addic7ed") return result.deferred ? "预览会使用原站下载次数" : "";
  if (result.yifyPage) return result.deferred ? "点击读取原站字幕" : "";
  if (result.usesToken && result.deferred) return "预览会使用 ASSRT 配额";
  if (result.quotaLimited) return "下载额度已用完，可换来源或稍后点击重试";
  return result.deferred ? "待验证 · 查看会使用下载额度" : "";
}

document.addEventListener("click", async event => {
  const accountLink = event.target.closest("[data-open-accounts]");
  if (accountLink) {
    await openSettingsDialog("sources");
    const account = document.getElementById(accountLink.dataset.openAccounts + "Account");
    if (account) {
      account.open = true;
      account.querySelector("summary").focus();
      account.scrollIntoView({ block: "nearest" });
    }
    return;
  }
  const retry = event.target.closest("[data-av-retry], [data-yify-retry]");
  const resume = retry?.hasAttribute("data-yify-retry") ? state.resumeYify : state.resumeAv;
  if (retry && resume) {
    if (state.searchRankingController) { setStatus("请等待字幕校验完成", "warn"); return; }
    retry.disabled = true;
    try { await resume(); }
    catch (error) { if (retry.isConnected && (state.resumeAv === resume || state.resumeYify === resume)) setStatus(error.message, "warn"); }
    finally { retry.disabled = false; }
    return;
  }
  const button = event.target.closest("[data-av-sample]");
  if (!button) return;
  const output = button.nextElementSibling;
  if (!output.hidden || output.textContent) { output.hidden = !output.hidden; return; }
  button.disabled = true;
  try {
    const url = apiUrl("/api/preview?sample=1&id=" + encodeURIComponent(button.dataset.avSample));
    const headers = await sourceHeaders(url);
    let response = await fetchWithUiTimeout(url, SITE_TIMEOUT_MS, { headers });
    let data = await response.json();
    if (data.manualVerification && button.isConnected && window.subtitleFinder?.sourceSession &&
        window.confirm("AVSubtitles 需要网站验证。验证后继续读取片段？")) {
      response = await fetchWithUiTimeout(url + "&resumeAv=1", SITE_TIMEOUT_MS, { headers });
      data = await response.json();
    }
    if (!response.ok) throw new Error(data.detail || data.error);
    output.textContent = data.sample || "原站未提供片段";
    output.hidden = false;
  } catch (error) { button.title = error.message; button.textContent = "片段读取失败，重试"; }
  finally { button.disabled = false; }
});

function avLink(result) {
  if (result.source === "addic7ed" && ["login", "quota"].includes(result.failureKind) && !accountPanel.hidden) return ' <button type="button" data-open-accounts="addic">账号</button>';
  if (result.usesToken && result.validationError && !accountPanel.hidden) return ' <button type="button" data-open-accounts="assrt">账号</button>';
  if (result.sitePage && (result.manualVerification || result.validationError) && result.source !== "subhd" && /^https:\/\//.test(result.sitePage)) {
    return ` <a href="${escapeHtml(result.sitePage)}" target="_blank" rel="noopener noreferrer">去原站</a>`;
  }
  const account = (result.quotaLimited || result.failureKind === "login") && !accountPanel.hidden
    ? ' <button type="button" data-open-accounts="av">账号</button>' : "";
  return result.avPage?.startsWith("https://www.avsubtitles.com/")
    ? `${account} <button type="button" data-av-sample="${escapeHtml(result.id)}">看片段</button><span class="av-sample" hidden></span> <a href="${escapeHtml(result.avPage)}" target="_blank" rel="noopener noreferrer">去原站</a>` : "";
}

function renderResults(results) {
  /*
   * ================================================================================
   * 步骤3：渲染搜索结果
   * ================================================================================
   * 目标：
   * 1) 将统一结果结构渲染为表格
   * 2) 给每一行绑定预览动作
   */
  logger.info("开始渲染搜索结果...");
  const matches = results.filter((item) => item.manualVerification || !state.subtitleSaveFilter.enabled || !item.saveRestriction);
  const otherCount = results.length - matches.length;
  const expanded = state.showOtherSearchResults && otherCount > 0;
  nodes.showOtherSearchResults.hidden = otherCount === 0;
  nodes.showOtherSearchResults.setAttribute("aria-expanded", String(expanded));
  nodes.showOtherSearchResults.textContent = expanded ? "隐藏其他字幕" : `显示其他 ${otherCount} 条`;
  const displayed = expanded ? results : matches;

  // 3.1 处理空结果
  if (!displayed.length) {
    const message = otherCount ? "没有字幕命中保存特征。" : "没有找到字幕。";
    nodes.resultsBody.innerHTML = `<tr class="empty-row"><td colspan="5">${message}</td></tr>`;
    syncSelectAllResults();
    renderBatchDownloadState();
    logger.info("渲染搜索结果完成: empty");
    return;
  }

  // 3.2 生成结果行
  nodes.resultsBody.innerHTML = displayed
    .map((item) => {
      const details = [item.size, item.duration, item.extra].filter(Boolean).join(" · ");
      const meta = [item.validationError || avHint(item), details || item.fileName, item.recommendationLabel, !item.validationError && item.saveRestriction].filter(Boolean).join(" · ");
      const resume = item.manualVerification && item.source === "subhd" && window.subtitleFinder?.sourceSession;
      const manual = !resume && item.manualVerification && item.source === "subhd" && /^[a-zA-Z0-9_-]+$/.test(item.subHdId || "");
      const selectable = canSelectSearchResult(item);
      const selection = selectable ? (state.selectedDownloadIds.has(item.id) ? "checked" : "") : "disabled";
      return `
        <tr data-id="${escapeHtml(item.id)}">
          <td class="select-cell">
            <input type="checkbox" data-select="${escapeHtml(item.id)}" title="选择下载" ${selection} />
          </td>
          <td class="source-cell"><span class="source-pill">${escapeHtml(item.sourceLabel)}</span></td>
          <td class="file-cell" ${manual ? "" : `data-preview-cell="${escapeHtml(item.id)}"`}>
            ${manual ? `<a class="file-button" href="https://subhd.tv/a/${item.subHdId}" target="_blank" rel="noopener noreferrer">
              <span class="file-title">${escapeHtml(item.title)}</span>
              <span class="preview-hint">去原站下载</span>
            </a>` : `
            <button class="file-button" type="button" data-preview="${escapeHtml(item.id)}" title="查看字幕内容">
              <span class="file-title">${escapeHtml(item.title)}</span>
              <span class="preview-hint">${(item.yifyPage || item.source === "addic7ed") && !item.manualVerification ? "查看" : resume ? "验证并查看" : item.quotaLimited ? "重试" : item.deferred ? "验证并查看" : "查看"}</span>
            </button>`}
            <div class="file-meta">${escapeHtml(meta)}${avLink(item)}</div>
            <div class="mobile-result-metrics" aria-hidden="true">
              <span>${escapeHtml(item.language || "-")}</span>
              <span>下载 ${escapeHtml(String(item.downloads || "-"))}</span>
            </div>
          </td>
          <td class="language-cell">${escapeHtml(item.language || "-")}</td>
          <td class="downloads-cell">${escapeHtml(String(item.downloads || "-"))}</td>
        </tr>
      `;
    })
    .join("");

  // 3.3 绑定点击预览
  nodes.resultsBody.querySelectorAll("[data-preview]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      previewSubtitle(button.dataset.preview);
    });
  });

  // 3.4 绑定文件区域预览
  nodes.resultsBody.querySelectorAll("[data-preview-cell]").forEach((cell) => {
    cell.addEventListener("click", (event) => {
      if (event.target.closest("a, [data-select], [data-av-sample], [data-open-accounts], .av-sample")) return;
      void previewSubtitle(cell.dataset.previewCell);
    });
  });

  // 3.5 绑定选择下载
  nodes.resultsBody.querySelectorAll("[data-select]").forEach((checkbox) => {
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) {
        state.selectedDownloadIds.add(checkbox.dataset.select);
      } else {
        state.selectedDownloadIds.delete(checkbox.dataset.select);
      }
      syncSelectAllResults();
      renderBatchDownloadState();
    });
  });

  syncSelectAllResults();
  renderBatchDownloadState();
  logger.info("渲染搜索结果完成");
}

function canSelectSearchResult(result) {
  return !result.deferred && !result.validationError && !result.manualVerification && !result.invalidContent && (!state.subtitleSaveFilter.enabled || !result.saveRestriction);
}

function updatePreviewCandidate(id, data) {
  const result = state.results.find((item) => item.id === id);
  if (!result) return;
  if (data.tooSmall || data.excluded) {
    state.results = state.results.filter((item) => item.id !== id);
    state.selectedDownloadIds.delete(id);
    renderResults(state.results);
    state.refreshResultSummary?.(Number(data.tooSmall), Number(data.excluded));
    return;
  }
  if (!data.failureKind && !data.validation?.valid) return;
  if (result.usesToken || result.yifyPage || result.source === "addic7ed") result.deferred = !data.validation?.valid;
  if (result.source === "avsubtitles") {
    if (data.failureKind === "quota" || (result.quotaLimited && data.validation?.valid)) {
      for (const item of state.results) {
        if (item.source !== "avsubtitles" || !item.deferred) continue;
        if (item.quotaLimited) item.validationError = "";
        item.quotaLimited = data.failureKind === "quota";
      }
    }
    result.deferred = !data.validation?.valid;
    if (data.failureKind === "quota") result.quotaLimited = true;
  }
  result.failureKind = data.failureKind;
  result.manualVerification = Boolean(data.manualVerification);
  result.invalidContent = data.invalidContent === true;
  result.validationError = data.failureKind ? data.detail : "";
  result.saveRestriction = data.saveRestriction || "";
  if (data.size) result.size = formatBytes(data.size);
  if (!canSelectSearchResult(result)) state.selectedDownloadIds.delete(id);
  renderResults(state.results);
  setActiveRow(id);
  state.refreshResultSummary?.();
}

function renderSourceStats(stats) {
  /*
   * ================================================================================
   * 步骤4：渲染源级状态
   * ================================================================================
   * 目标：
   * 1) 展示每个字幕源的完成、超时、失败状态
   * 2) 展示结果数和耗时
   */
  logger.info("开始渲染源级状态...");

  document.querySelector("#avChallenge").hidden = !window.subtitleFinder?.sourceSession || !stats?.some(item => item.verifyAv);
  document.querySelector("#yifyChallenge").hidden = window.subtitleFinder?.platform !== "android" || !stats?.some(item => item.verifyYify);
  // 4.1 空状态隐藏
  if (!Array.isArray(stats) || !stats.length) {
    nodes.sourceStats.hidden = true;
    nodes.sourceStats.innerHTML = "";
    logger.info("渲染源级状态完成: empty");
    return;
  }

  // 4.2 生成状态项
  nodes.sourceStats.hidden = false;
  nodes.sourceStats.innerHTML = stats
    .map((item) => {
      const message = item.message ? ` title="${escapeHtml(item.message)}"` : "";
      const countValue = Number(item.count);
      const matchedValue = Number(item.matchedCount);
      const hasCountValue = Number.isFinite(countValue);
      const hasMatchedValue = Number.isFinite(matchedValue);
      const countText = item.status === "skipped" && item.message
        ? escapeHtml(item.message)
        : !hasCountValue
        ? `${escapeHtml(String(item.count == null ? "-" : item.count))}`
        : hasMatchedValue && matchedValue !== countValue
          ? `${escapeHtml(String(countValue))} 条原始 · ${escapeHtml(String(matchedValue))} 条命中`
          : `${escapeHtml(String(countValue))} 条`;
      const metaText = item.status === "skipped"
        ? countText
        : [countText, escapeHtml(item.duration || "-"), item.message ? escapeHtml(item.message) : ""].filter(Boolean).join(" · ");
      return `
        <div class="source-stat" data-status="${escapeHtml(item.status || "done")}"${message}>
          <span>${escapeHtml(item.sourceLabel || item.source || "-")}</span>
          <b>${escapeHtml(item.statusLabel || "-")}</b>
          <small>${metaText}</small>
          ${!item.verifyAv && !accountPanel.hidden && ["avsubtitles", "assrt", "addic7ed"].includes(item.source) && /验证|配额|Token|登录|403/.test(item.message || "") ? '<button type="button" data-open-accounts="' + (item.source === "assrt" ? "assrt" : item.source === "addic7ed" ? "addic" : "av") + '">账号</button>' : ""}
          ${item.sitePage?.startsWith("https://www.avsubtitles.com/search_results.php?")
            ? window.subtitleFinder?.sourceSession && item.verifyAv
              ? ""
              : `<a href="${escapeHtml(item.sitePage)}" target="_blank" rel="noopener noreferrer">原站搜索</a>`
            : ""}
        </div>
      `;
    })
    .join("");

  logger.info("渲染源级状态完成");
}

function toggleSelectAllResults() {
  /*
   * ================================================================================
   * 步骤5：切换结果全选
   * ================================================================================
   * 目标：
   * 1) 勾选或取消全部当前搜索结果
   * 2) 同步批量下载按钮
   */
  logger.info("开始切换结果全选...");

  // 5.1 更新选择集合
  if (nodes.selectAllResults.checked) {
    state.results.filter(canSelectSearchResult).forEach((item) => state.selectedDownloadIds.add(item.id));
  } else {
    state.selectedDownloadIds.clear();
  }

  // 5.2 重绘结果行
  renderResults(state.results);
  logger.info("切换结果全选完成");
}

function syncSelectAllResults() {
  // 5.3 同步全选框状态
  const eligible = state.results.filter(canSelectSearchResult);
  const total = eligible.length;
  const selected = eligible.filter((item) => state.selectedDownloadIds.has(item.id)).length;
  nodes.selectAllResults.disabled = total === 0;
  nodes.selectAllResults.checked = total > 0 && selected === total;
  nodes.selectAllResults.indeterminate = selected > 0 && selected < total;
}

function selectedDownloads() {
  return state.results.filter((item) => canSelectSearchResult(item) && state.selectedDownloadIds.has(item.id));
}

function useCheckedDownloads(items) {
  return items.length > 1 || (items.length === 1 && items[0].id !== state.selectedId);
}

function renderBatchDownloadState() {
  // 5.4 更新批量下载按钮状态
  const items = selectedDownloads();
  const count = items.length;
  const checked = useCheckedDownloads(items);
  drive115UI.render();
  nodes.batchDownloadButton.textContent = count ? `下载 ${count} 个` : "批量下载";
  nodes.batchDownloadButton.disabled = !count || state.downloadSaving;
  nodes.batchDownloadButton.setAttribute("aria-disabled", String(nodes.batchDownloadButton.disabled));
  nodes.downloadButton.disabled = state.downloadSaving || (!checked && !state.downloadUrl);
  nodes.downloadButton.setAttribute("aria-disabled", String(nodes.downloadButton.disabled));
  nodes.downloadButton.textContent = state.downloadSaving ? "保存中" : checked ? "下载所选 " + count + " 个" : "下载";
}

function clearSearchResults() {
  appliedOffsets.clear();
  state.yifyController?.abort();
  state.resumeYify = null;
  state.resumeAv = null;
  state.searchRunId++;
  state.searchController?.abort();
  state.searchRankingController?.abort();
  state.results = [];
  state.lastSearchQuery = "";
  nodes.cloudSaveSummary.hidden = true;
  state.refreshResultSummary = null;
  state.selectedDownloadIds.clear();
  nodes.showOtherSearchResults.hidden = true;
  nodes.resultSummary.textContent = "";
  renderSourceStats([]);
  renderResults([]);
  clearPreview();
}

function clearSearchQuery() {
  /*
   * ================================================================================
   * 步骤5：清空搜索字段
   * ================================================================================
   * 目标：
   * 1) 一键清空当前搜索词
   * 2) 清空后保持焦点，方便直接重输
   */
  logger.info("开始清空搜索字段...");

  // 5.1 清空输入并恢复焦点
  nodes.query.value = "";
  clearSearchResults();
  if (!getActiveVideo()?.remote115) clearActiveVideoSelection();
  nodes.query.focus();
  renderClearQueryButton();

  logger.info("清空搜索字段完成");
}

function renderClearQueryButton() {
  // 5.2 同步清空按钮状态
  const hasValue = Boolean(nodes.query.value);
  nodes.clearQueryButton.setAttribute("aria-disabled", hasValue ? "false" : "true");
}

async function openSettingsDialog(tab = "general", origin) {
  if (!nodes.settingsModal.hidden) {
    showSettingsTab(tab);
    return;
  }
  nodes.settingsModal.querySelector(".settings-tabs").hidden = !window.subtitleFinder;
  if (!window.subtitleFinder) tab = "sources";
  state.settingsFocusReturn = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  nodes.settingsMessage.textContent = "";
  await settingsReadyPromise;
  nodes.namingPreset.value = state.matchVideoName ? state.namingPreset : "original";
  nodes.scanVideoExclusionRules.value = state.scanExclusions.scanVideoExclusionRules.join("\n");
  nodes.scanFolderExclusionRules.value = state.scanExclusions.scanFolderExclusionRules.join("\n");
  nodes.subtitleExclusionKeywords.value = state.subtitleExclusionKeywords;
  const filter = state.subtitleSaveFilter;
  nodes.subtitleSaveFilterEnabled.checked = Boolean(filter.enabled);
  nodes.minSubtitleSize.value = state.minSubtitleSizeKb;
  nodes.subtitleSaveFilterKeywords.value = filter.keywords || "";
  nodes.customDictionary.value = state.customDictionary;
  nodes.autoConvertChinese.checked = state.autoConvertChinese;
  nodes.preferredChinese.value = state.preferredChinese;
  settingsDirty = accountsLoaded = false;
  sources.begin(origin);
  nodes.saveSettingsButton.textContent = "完成";
  originalContextMenu = undefined;
  if (window.subtitleFinder) nodes.contextMenuSetting.hidden = !window.subtitleFinder.getContextMenuState;
  if (window.subtitleFinder?.getContextMenuState) {
    try {
      const contextState = await window.subtitleFinder.getContextMenuState();
      nodes.contextMenuSetting.hidden = contextState?.supported === false;
      if (!nodes.contextMenuSetting.hidden) {
        originalContextMenu = nodes.contextMenuToggle.checked = Boolean(contextState?.enabled);
      }
    } catch (error) {
      logger.warn("读取 Windows 右键菜单状态失败", error);
      nodes.contextMenuSetting.hidden = true;
    }
  }
  nodes.settingsModal.hidden = false;
  nodes.settingsModal.removeAttribute("aria-hidden");
  document.body.classList.add("modal-open");
  showSettingsTab(tab);

  logger.info("打开设置弹窗完成");
}

function closeSettingsDialog() {
  /*
   * ================================================================================
   * 步骤6.2：关闭设置弹窗
   * ================================================================================
   * 目标：
   * 1) 隐藏设置层
   * 2) 恢复打开设置前的焦点
   */
  logger.info("开始关闭设置弹窗...");

  // 6.2.1 隐藏弹窗并恢复焦点
  if (sourceEditor.open || sources.saving || nodes.saveSettingsButton.disabled) return;
  if (settingsDirty && !confirm("放弃尚未保存的设置？已保存的字幕源组合和账号操作会保留。")) return;
  if (!accountPanel.hidden) nodes.assrtToken.value = "";
  for (const item of accountPanel.querySelectorAll("details")) item.open = false;
  nodes.settingsModal.hidden = true;
  nodes.settingsModal.setAttribute("aria-hidden", "true");
  if (!document.querySelector(".modal-backdrop:not([hidden])")) document.body.classList.remove("modal-open");
  if (state.settingsFocusReturn && typeof state.settingsFocusReturn.focus === "function") {
    state.settingsFocusReturn.focus();
  } else {
    nodes.settingsButton.focus();
  }
  state.settingsFocusReturn = null;

  logger.info("关闭设置弹窗完成");
}

async function saveSettings() {
  /*
   * ================================================================================
   * 步骤6.4：保存设置
   * ================================================================================
   * 目标：
   * 1) 校验并保存扫描排除规则和简繁词库
   * 2) Windows 额外注册或移除右键菜单
   */
  logger.info("开始保存设置...");

  // 6.4.1 锁定按钮并清理旧提示
  nodes.saveSettingsButton.disabled = true;
  nodes.settingsMessage.textContent = "正在保存";
  nodes.settingsMessage.dataset.tone = "busy";
  let invalidField = nodes.scanVideoExclusionRules;
  settingsBody.inert = true;
  try {
    // 6.4.2 校验并保存通用设置
    const scanVideoExclusionRules = parseScanExclusionRules(nodes.scanVideoExclusionRules.value);
    invalidField = nodes.scanFolderExclusionRules;
    const scanFolderExclusionRules = parseScanExclusionRules(nodes.scanFolderExclusionRules.value);
    const scanExclusions = { scanVideoExclusionRules, scanFolderExclusionRules };
    invalidField = nodes.customDictionary;
    parseCustomConversionDictionary(nodes.customDictionary.value);
    invalidField = nodes.minSubtitleSize;
    const minSubtitleSizeKb = nodes.minSubtitleSize.valueAsNumber;
    if (!Number.isSafeInteger(minSubtitleSizeKb) || minSubtitleSizeKb < 0) {
      throw new Error("最小字幕体积请输入非负整数");
    }
    invalidField = nodes.subtitleSaveFilterKeywords;
    if (nodes.subtitleSaveFilterEnabled.checked && !invalidField.value.trim()) throw Error("请至少填写一项保存特征，或关闭保存过滤");
    invalidField = null;
    const response = await fetch(apiUrl("/api/settings"), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        settings: {
          matchVideoName: nodes.namingPreset.value !== "original",
          namingPreset: nodes.namingPreset.value === "original" ? state.namingPreset : nodes.namingPreset.value,
          ...scanExclusions,
          subtitleExclusionKeywords: nodes.subtitleExclusionKeywords.value,
          minSubtitleSizeKb,
          subtitleSaveFilter: {
            enabled: nodes.subtitleSaveFilterEnabled.checked,
            keywords: nodes.subtitleSaveFilterKeywords.value,
          },
          customDictionary: nodes.customDictionary.value,
          autoConvertChinese: nodes.autoConvertChinese.checked,
          preferredChinese: nodes.preferredChinese.value,
        },
      }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || data.error || "设置保存失败");
    state.matchVideoName = data.settings?.matchVideoName !== false;
    if (state.matchVideoName) {
      state.namingPreset = nodes.namingPreset.value;
      localStorage.setItem("subtitle-finder-naming-preset", state.namingPreset);
    }
    state.scanExclusions = parseScanExclusionSettings(data.settings);
    state.subtitleExclusionKeywords = String(data.settings?.subtitleExclusionKeywords || "");
    const nextMinimumKb = data.settings?.minSubtitleSizeKb ?? minSubtitleSizeKb;
    const minimumChanged = state.minSubtitleSizeKb !== nextMinimumKb;
    state.minSubtitleSizeKb = nextMinimumKb;
    const nextFilter = data.settings?.subtitleSaveFilter || {};
    const filterChanged = (state.subtitleSaveFilter.enabled || nextFilter.enabled)
      && JSON.stringify(state.subtitleSaveFilter) !== JSON.stringify(nextFilter);
    state.subtitleSaveFilter = nextFilter;
    const nextDictionary = String(data.settings?.customDictionary || "");
    const dictionaryChanged = nextDictionary !== state.customDictionary;
    state.customDictionary = nextDictionary;
    const previousConversion = state.conversionTarget;
    applyChinesePreferences(data.settings);
    const sizeRuleChanged = minimumChanged || (state.minSubtitleSizeKb > 0
      && (previousConversion !== state.conversionTarget || (state.conversionTarget && dictionaryChanged)));
    drive115UI.render();
    renderBatchMatchState();
    if (minimumChanged && !nodes.batchReviewModal.hidden) renderBatchReview();

    // 6.4.3 Windows 保存右键菜单状态
    if (window.subtitleFinder?.setContextMenuState && originalContextMenu !== undefined && originalContextMenu !== nodes.contextMenuToggle.checked) {
      invalidField = nodes.contextMenuToggle;
      const result = await window.subtitleFinder.setContextMenuState({ enabled: nodes.contextMenuToggle.checked });
      if (result?.ok === false) throw new Error(result.error || "Windows 右键菜单设置失败");
      originalContextMenu = nodes.contextMenuToggle.checked = Boolean(result?.enabled);
      invalidField = null;
    }

    settingsDirty = false;
    nodes.saveSettingsButton.textContent = "完成";
    nodes.settingsMessage.textContent = "已保存";
    nodes.settingsMessage.dataset.tone = "ok";
    setStatus("设置已保存", "ok");
    if (state.lastSearchQuery && (sizeRuleChanged || (filterChanged && (state.results.length || state.searchController)))) {
      void searchSubtitles(state.lastSearchQuery, { preserveSelection: sizeRuleChanged });
    } else if (state.selectedId && (state.conversionTarget || previousConversion)) {
      void previewSubtitle(state.selectedId, { preserveSelection: true });
    }
    logger.info("保存设置完成");
  } catch (error) {
    if (invalidField) {
      settingsBody.inert = false;
      showSettingsTab(invalidField.closest('[role="tabpanel"]').id.slice(6));
      invalidField.focus();
    }
    nodes.settingsMessage.textContent = String(error?.message || error);
    nodes.settingsMessage.dataset.tone = "error";
    logger.error("保存设置失败", error);
  } finally {
    settingsBody.inert = false;
    nodes.saveSettingsButton.disabled = false;
  }
}

function openAboutDialog() {
  /*
   * ================================================================================
   * 步骤6：打开关于弹窗
   * ================================================================================
   * 目标：
   * 1) 展示项目、源码和授权信息
   * 2) 让桌面端和移动端都能查看发布说明
   */
  logger.info("开始打开关于弹窗...");

  // 6.1 记录触发元素并展示弹窗
  state.aboutFocusReturn = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  nodes.aboutModal.hidden = false;
  nodes.aboutModal.removeAttribute("aria-hidden");
  document.body.classList.add("modal-open");
  nodes.aboutModal.focus();
  nodes.closeAboutButton.focus();

  logger.info("打开关于弹窗完成");
}

function closeAboutDialog() {
  /*
   * ================================================================================
   * 步骤7：关闭关于弹窗
   * ================================================================================
   * 目标：
   * 1) 退出说明弹层
   * 2) 回到原来的操作位置
   */
  logger.info("开始关闭关于弹窗...");

  // 7.1 隐藏弹窗并恢复焦点
  nodes.aboutModal.hidden = true;
  nodes.aboutModal.setAttribute("aria-hidden", "true");
  document.body.classList.remove("modal-open");
  if (state.aboutFocusReturn && typeof state.aboutFocusReturn.focus === "function") {
    state.aboutFocusReturn.focus();
  } else {
    nodes.aboutButton.focus();
  }
  state.aboutFocusReturn = null;

  logger.info("关闭关于弹窗完成");
}

async function openThirdPartyLicenses() {
  /*
   * ================================================================================
   * 步骤7.2：打开第三方许可清单
   * ================================================================================
   * 目标：
   * 1) Windows 优先打开发布包内的离线许可清单
   * 2) 其他平台打开仓库中的公开许可清单
   */
  logger.info("开始打开第三方许可清单...");

  // 7.2.1 优先调用桌面端本地文件入口
  if (window.subtitleFinder?.openThirdPartyLicenses) {
    const result = await window.subtitleFinder.openThirdPartyLicenses();
    if (!result?.opened) {
      logger.error("打开第三方许可清单失败", result?.error || "unknown");
    }
    logger.info("打开第三方许可清单完成", result?.opened ? "local" : "failed");
    return;
  }

  // 7.2.2 Android 和浏览器回退到仓库许可清单
  window.open(
    "https://github.com/daoran9/subtitle-finder/blob/main/vendor/THIRD_PARTY_LICENSES.md",
    "_blank",
    "noopener,noreferrer"
  );
  logger.info("打开第三方许可清单完成: repository");
}

async function continueAvPreview(response, url, headers, current) {
  const data = await response.json();
  if (!data.resumeAv || !current() || !window.subtitleFinder?.sourceSession ||
      !window.confirm("AVSubtitles 字幕详情页被 Cloudflare 拦截。打开原站验证后继续读取这份字幕？")) return { response, data };
  if (!current()) return { response, data };
  const next = await fetchWithUiTimeout(url + "&resumeAv=1", SITE_TIMEOUT_MS, { headers });
  return { response: next, data: await next.json() };
}

async function previewSubtitle(id, options = {}) {
  /*
   * ================================================================================
   * 步骤4：预览字幕内容
   * ================================================================================
   * 目标：
   * 1) 请求本地预览接口
   * 2) 显示字幕文本
   * 3) 更新下载链接
   */
  logger.info("开始预览字幕...");

  // 4.1 双击同一候选不重启正在进行的下载
  if (state.previewController && state.selectedId === id && !options.preserveSelection) return;
  if (state.previewController) {
    state.previewController.abort();
  }
  const controller = new AbortController();
  state.previewController = controller;
  const timeout = previewTimeout(state.results.find(item => item.id === id));
  const timer = setTimeout(() => controller.abort(), timeout);

  // 4.2 更新选择状态
  if (id !== state.selectedId) libraryOffset.value = appliedOffsets.get(id) || "0";
  libraryTiming.hidden = !isLibrary(state.results.find(item => item.id === id)?.source);
  state.selectedId = id;
  state.previewText = "";
  saveSyncedCopy.hidden = true;
  renderSubtitleSyncState();
  state.downloadUrl = "";
  state.downloadFileName = "";
  clearPreviewFeedback();
  renderBatchDownloadState();
  setActiveRow(id);
  setStatus("读取中", "busy");
  nodes.previewText.textContent = "正在读取字幕内容...";
  nodes.previewMeta.textContent = "读取中";
  openMobilePreview();

  try {
    // 4.3 请求预览内容
    const params = new URLSearchParams({ id, lang: nodes.language.value });
    if (!libraryTiming.hidden && libraryOffset.valueAsNumber) params.set("offset", libraryOffset.value);
    if (options.preserveSelection) params.set("cacheOnly", "1");
    else if (state.results.find(item => item.id === id)?.quotaLimited) params.set("retryQuota", "1");
    if (state.conversionTarget) params.set("convert", state.conversionTarget);
    const url = apiUrl(`/api/preview?${params.toString()}`);
    const headers = await sourceHeaders(url);
    const item = state.results.find(row => row.id === id);
    const yify = item?.source === "yify" && window.subtitleFinder?.platform === "android";
    const interactive = (item?.source === "subhd" || yify) && !options.preserveSelection && window.subtitleFinder?.sourceSession;
    const resume = interactive && item.manualVerification;
    const read = verify => fetch(url + (verify ? (yify ? "&resumeYify=1" : "&resumeSubHd=1") : ""), { headers, signal: controller.signal });
    let first = await read(resume);
    // 关闭搜索预校验时，首次发现验证也接续当前预览，取消后不循环重试。
    if (interactive && !resume && !item.yifyPage && first.status === 422 && (await first.clone().json()).manualVerification &&
        state.previewController === controller && !controller.signal.aborted) first = await read(true);
    clearTimeout(timer);
    const { response, data } = await continueAvPreview(first, url, headers,
      () => state.previewController === controller && !controller.signal.aborted);
    if (state.previewController !== controller) return;
    updatePreviewCandidate(id, data);
    if (data.failureKind === "quota") {
      nodes.previewText.textContent = data.detail;
      nodes.previewMeta.textContent = "下载额度已用完";
      setStatus("下载限额", "warn");
      return;
    }
    if (data.excluded || data.tooSmall) {
      state.previewText = "";
      nodes.previewText.textContent = data.detail;
      nodes.previewMeta.textContent = data.tooSmall ? "未达到最小字幕体积" : "已按关键词排除";
      renderSubtitleSyncState();
      setStatus("已排除", "warn");
      return;
    }
    if (!response.ok) throw new Error(data.detail || data.error || "预览失败");

    // 4.4 更新预览面板
    if (!libraryTiming.hidden) appliedOffsets.set(id, params.get("offset"));
    state.previewText = data.text || "";
    nodes.previewText.textContent = state.previewText || "字幕内容为空。";
    const validation = data.validation || {};
    const validationText = validation.valid ? `已校验 · ${validation.cueCount || 0} 条` : "";
    const languageHint = validation.language?.match === false ? validation.language.message : "";
    const conversionText = state.conversionTarget === "zh-CN" ? "简体副本" : state.conversionTarget === "zh-TW" ? "繁体副本" : "";
    nodes.previewMeta.textContent = [data.source === "local" ? "本地库" : data.source === "drive115" ? "115 字幕库" : data.source, params.has("offset") && `偏移 ${params.get("offset")} ms`, data.fileName, formatBytes(data.size), data.encoding, validationText, languageHint, conversionText].filter(Boolean).join(" · ");
    params.delete("retryQuota");
    params.delete("cacheOnly");
    state.downloadUrl = data.saveRestriction ? "" : absoluteApiUrl(`/api/download?${params.toString()}`);
    state.downloadFileName = data.fileName || "subtitle.srt";
    renderBatchDownloadState();
    if (data.saveRestriction) showPreviewFeedback(data.saveRestriction, "warn");
    renderSubtitleSyncState();
    setStatus("已读取", "ok");
    logger.info("预览字幕完成");
  } catch (error) {
    if (state.previewController !== controller) return;
    if (error.name === "AbortError") {
      nodes.previewText.textContent = "预览超时，已停止等待。";
      nodes.previewMeta.textContent = "读取超时";
      renderBatchDownloadState();
      renderSubtitleSyncState();
      setStatus("超时", "warn");
      logger.info("预览字幕完成: aborted");
      return;
    }
    state.previewText = "";
    state.downloadUrl = "";
    state.downloadFileName = "";
    nodes.previewText.textContent = String(error.message || error);
    nodes.previewMeta.textContent = "读取失败";
    renderBatchDownloadState();
    renderSubtitleSyncState();
    setStatus("失败", "error");
    logger.error("预览字幕失败", error);
  } finally {
    clearTimeout(timer);
    if (state.previewController === controller) {
      state.previewController = null;
    }
  }
}

async function copyPreviewText() {
  /*
   * ================================================================================
   * 步骤5：复制字幕文本
   * ================================================================================
   * 目标：
   * 1) 将当前预览区文本复制到剪贴板
   */
  logger.info("开始复制字幕文本...");

  // 5.1 校验预览内容
  if (!state.previewText) {
    setStatus("无内容", "warn");
    showPreviewFeedback("没有可复制的字幕内容", "warn");
    logger.info("复制字幕文本完成: empty");
    return;
  }

  // 5.2 显示操作中状态，防止重复触发复制
  nodes.copyButton.disabled = true;
  nodes.copyButton.textContent = "复制中";
  showPreviewFeedback("正在复制字幕", "busy");

  try {
    // 5.3 优先使用标准剪贴板，WebView 不支持时回退到页面复制
    await writeTextToClipboard(state.previewText);
    setStatus("已复制", "ok");
    showPreviewFeedback("已复制到剪贴板", "ok");
    logger.info("复制字幕文本完成");
  } catch (error) {
    setStatus("复制失败", "error");
    showPreviewFeedback(`复制失败 · ${String(error?.message || error)}`, "error");
    logger.error("复制字幕文本失败", error);
  } finally {
    // 5.4 不论成功失败都恢复复制入口
    nodes.copyButton.disabled = false;
    nodes.copyButton.textContent = "复制";
  }
}

async function writeTextToClipboard(text) {
  /*
   * ================================================================================
   * 步骤5.4.1：写入系统剪贴板
   * ================================================================================
   * 目标：
   * 1) 优先使用浏览器标准 Clipboard API
   * 2) 兼容部分 Android WebView 未开放 Clipboard API 的情况
   */
  logger.info("开始写入系统剪贴板...");

  // 5.4.1.1 标准接口可用时直接写入，权限失败再走兼容路径
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      logger.info("写入系统剪贴板完成: standard");
      return;
    } catch (error) {
      logger.warn("标准剪贴板写入失败，尝试兼容路径", error);
    }
  }

  // 5.4.1.2 用隐藏文本框触发兼容复制，不保留页面节点
  const fallback = document.createElement("textarea");
  fallback.value = String(text || "");
  fallback.setAttribute("readonly", "");
  fallback.style.position = "fixed";
  fallback.style.opacity = "0";
  fallback.style.pointerEvents = "none";
  document.body.appendChild(fallback);
  let copied = false;
  try {
    fallback.select();
    copied = document.execCommand("copy");
  } finally {
    fallback.remove();
  }
  if (!copied) throw new Error("系统未允许写入剪贴板");

  logger.info("写入系统剪贴板完成: fallback");
}

async function downloadSubtitle() {
  /*
   * ================================================================================
   * 步骤5：下载字幕文件
   * ================================================================================
   * 目标：
   * 1) 桌面版下载到预先选择的保存目录
   * 2) 浏览器版保留普通下载行为
   */
  logger.info("开始下载字幕文件...");

  // 5.1 校验下载地址
  if (state.downloadSaving) {
    showPreviewFeedback("正在保存字幕", "busy");
    logger.info("下载字幕文件完成: already saving");
    return;
  }
  if (!state.downloadUrl || nodes.downloadButton.getAttribute("aria-disabled") === "true") {
    setStatus("无文件", "warn");
    showPreviewFeedback("没有可下载的字幕", "warn");
    logger.info("下载字幕文件完成: empty");
    return;
  }

  // 5.2 桌面版调用 Electron 保存对话框
  const absoluteUrl = absoluteApiUrl(state.downloadUrl);
  const selectedResult = state.results.find((item) => item.id === state.selectedId) || null;
  const preferredBaseName = buildPreferredSubtitleBaseName(selectedResult);
  if (window.subtitleFinder && window.subtitleFinder.saveSubtitle) {
    const video = localDownloadVideo();
    const sourceUrl = state.downloadUrl;
    const run = state.searchRunId;
    const current = () => run === state.searchRunId && video === localDownloadVideo() && sourceUrl === state.downloadUrl;
    try {
      setDownloadButtonSaving(true);
      const target = await requireDownloadTarget();
      if (!target || !current()) return;
      setStatus("保存中", "busy");
      showPreviewFeedback("正在保存字幕", "busy");
      const result = await window.subtitleFinder.saveSubtitle({
        downloadUrl: absoluteUrl,
        fileName: state.downloadFileName || "subtitle.srt",
        ...target,
        version: 1,
        preferredBaseName,
      });
      if (result && result.error) throw new Error(result.error);
      const saved = Boolean(result && result.saved);
      const fileName = result?.fileName || buildPreferredDownloadFileName(state.downloadFileName || "subtitle.srt", preferredBaseName);
      if (saved) recordLocalSave(video, result, target);
      if (!current()) return;
      const label = result?.duplicate ? "已存在" : "已保存";
      setStatus(saved ? label : "已取消", saved ? "ok" : "warn");
      showPreviewFeedback(saved ? label + " · " + fileName : "已取消保存", saved ? "ok" : "warn", result?.filePath || "");
    } catch (error) {
      if (!current()) return;
      setStatus("失败", "error");
      nodes.resultSummary.textContent = String(error.message || error);
      showPreviewFeedback(`保存失败 · ${String(error.message || error)}`, "error");
      logger.error("下载字幕文件失败", error);
    } finally {
      state.downloadSaving = false;
      setDownloadButtonSaving(false);
    }
    return;
  }

  // 5.3 浏览器版使用普通下载链接
  state.downloadSaving = true;
  setDownloadButtonSaving(true);
  showPreviewFeedback("正在开始下载", "busy");
  const link = document.createElement("a");
  link.href = absoluteUrl;
  const fileName = buildPreferredDownloadFileName(state.downloadFileName || "subtitle.srt", preferredBaseName);
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  state.downloadSaving = false;
  setDownloadButtonSaving(false);
  setStatus("已下载", "ok");
  showPreviewFeedback(`已开始下载 · ${fileName}`, "ok");
  logger.info("下载字幕文件完成: browser");
}

async function syncCurrentSubtitle() {
  /*
   * ================================================================================
   * 步骤5.5：启动当前字幕自动校时
   * ================================================================================
   * 目标：
   * 1) 使用当前预览字幕、当前本地视频和预选保存目录
   * 2) 启动 Windows 主进程任务并切换到可取消状态
   */
  logger.info("开始启动当前字幕自动校时...");

  // 5.5.1 校验 Windows 桥和三个必要输入
  const bridge = window.subtitleFinder;
  const video = drive115UI.video || (getActiveVideo()?.remote115 ? null : getActiveVideo());
  if (!(bridge && bridge.platform === "windows" && bridge.syncSubtitle)) {
    setStatus("Windows 可用", "warn");
    logger.info("启动当前字幕自动校时完成: unsupported");
    return;
  }
  if (!syncReference && !video?.remote115 && !video?.path) {
    setStatus("先选视频", "warn");
    logger.info("启动当前字幕自动校时完成: no video");
    return;
  }
  if (!state.previewText || !state.downloadFileName) {
    setStatus("先选字幕", "warn");
    logger.info("启动当前字幕自动校时完成: no subtitle");
    return;
  }
  const { downloadDir } = await requireDownloadTarget() || {};
  if ((video || null) !== (drive115UI.video || localDownloadVideo() || null)) return;
  if (!downloadDir) {
    setStatus("先选位置", "warn");
    logger.info("启动当前字幕自动校时完成: no directory");
    return;
  }
  if (state.syncStatus === "starting" || state.syncStatus === "running" || state.syncStatus === "canceling") {
    logger.info("启动当前字幕自动校时完成: busy");
    return;
  }

  // 5.5.2 先显示准备状态，再调用主进程
  syncOwner = video;
  state.syncJobId = "";
  saveSyncedCopy.hidden = true;
  state.syncStatus = "starting";
  state.syncProgress = 0;
  nodes.syncProgress.title = "";
  state.syncMessage = "正在准备校时";
  renderSubtitleSyncState();
  setStatus("校时准备", "busy");
  const selectedResult = state.results.find((item) => item.id === state.selectedId) || null;
  const preferredBaseName = buildPreferredSubtitleBaseName(selectedResult);

  try {
    const result = await bridge.syncSubtitle({
      videoPath: video?.path || "",
      cloud: video?.remote115 ? { id: video.id, parentId: video.parentId, name: video.name, accountId: video.accountId, sha1: video.sha1 } : null,
      maxMiB: Number(document.querySelector("#syncBudget").value),
      reference: syncReference,
      subtitleText: state.previewText,
      fileName: state.downloadFileName || "subtitle.srt",
      downloadDir,
      preferredBaseName,
    });
    if (!(result && result.started && result.jobId)) {
      throw new Error(result?.error || "自动校时未启动");
    }
    if (state.syncStatus === "starting") {
      state.syncJobId = result.jobId;
      state.syncStatus = "running";
      state.syncMessage = "准备视频和字幕";
    }
    renderSubtitleSyncState();
    logger.info("启动当前字幕自动校时完成", result.jobId);
  } catch (error) {
    state.syncJobId = "";
    state.syncStatus = "failed";
    state.syncProgress = 0;
    state.syncMessage = String(error?.message || error);
    renderSubtitleSyncState();
    if (syncOwner === syncVideo) setStatus("校时失败", "error");
    logger.error("启动当前字幕自动校时失败", error);
  }
}

async function cancelCurrentSubtitleSync() {
  /*
   * ================================================================================
   * 步骤5.6：取消当前字幕自动校时
   * ================================================================================
   * 目标：
   * 1) 阻止重复取消
   * 2) 通知主进程终止 ffsubsync 和 FFmpeg 进程树
   */
  logger.info("开始取消当前字幕自动校时...");

  // 5.6.1 校验活跃任务
  const bridge = window.subtitleFinder;
  if (!(bridge && bridge.cancelSubtitleSync) || !state.syncJobId || state.syncStatus === "canceling") {
    logger.info("取消当前字幕自动校时完成: idle");
    return;
  }

  // 5.6.2 切换取消状态并通知主进程
  state.syncStatus = "canceling";
  state.syncMessage = "正在取消";
  renderSubtitleSyncState();
  const result = await bridge.cancelSubtitleSync({ jobId: state.syncJobId }).catch((error) => ({
    canceled: false,
    error: String(error?.message || error),
  }));
  if (state.syncStatus === "canceling" && !result?.canceled && result?.error) {
    state.syncStatus = "failed";
    state.syncMessage = result.error;
    state.syncJobId = "";
    renderSubtitleSyncState();
  }

  logger.info("取消当前字幕自动校时完成", result?.canceled ? "requested" : "idle");
}

function handleSubtitleSyncEvent(event) {
  /*
   * ================================================================================
   * 步骤5.7：接收字幕自动校时状态
   * ================================================================================
   * 目标：
   * 1) 忽略旧任务事件
   * 2) 显示进度、质量拒绝、失败和最终保存路径
   */
  logger.info("开始接收字幕自动校时状态...");

  // 5.7.1 首个事件可能早于 IPC 返回，准备阶段允许接管任务标识
  const jobId = String(event.jobId || "").trim();
  if (!jobId || (state.syncJobId && state.syncJobId !== jobId)) {
    logger.info("接收字幕自动校时状态完成: stale");
    return;
  }
  if (!state.syncJobId && state.syncStatus === "starting") state.syncJobId = jobId;
  if (state.syncJobId !== jobId) {
    logger.info("接收字幕自动校时状态完成: unknown");
    return;
  }

  // 5.7.2 更新任务状态和进度
  state.syncStatus = String(event.status || "running");
  state.syncProgress = Math.max(0, Math.min(100, Math.round(Number(event.progress) || 0)));
  state.syncMessage = formatSubtitleSyncMessage(event);
  const finished = ["completed", "rejected", "failed", "canceled"].includes(state.syncStatus);
  if (finished) state.syncJobId = "";
  if (event.status === "completed" && !event.cloud && event.filePath) recordLocalSave(syncOwner, event);
  if (syncOwner !== syncVideo) {
    if (finished) {
      state.syncStatus = "idle";
      state.syncMessage = "";
      state.syncProgress = 0;
    }
    renderSubtitleSyncState();
    return;
  }
  offerSyncedCopy(event);
  renderSubtitleSyncState();

  // 5.7.3 同步全局状态徽标
  const statusMap = {
    running: ["校时中", "busy"],
    canceling: ["取消中", "busy"],
    completed: ["校时完成", "ok"],
    rejected: ["质量不足", "warn"],
    failed: ["校时失败", "error"],
    canceled: ["已取消", "warn"],
  };
  const badge = statusMap[state.syncStatus];
  if (badge) setStatus(badge[0], badge[1]);

  logger.info("接收字幕自动校时状态完成", state.syncStatus);
}

function formatSubtitleSyncMessage(event) {
  // 5.7.4 完成时显示文件名，其他状态使用主进程消息
  const filePath = String(event.filePath || "");
  if (event.comparison) {
    nodes.syncProgress.title = [event.message, event.comparison, filePath].filter(Boolean).join("\n");
    return event.message;
  }
  if (event.status === "completed" && filePath) {
    const fileName = filePath.split(/[\\/]/).pop() || "校时字幕";
    nodes.syncProgress.title = filePath;
    if (event.cloud) return event.message;
    const offset = event.summary?.offsetSeconds;
    return "已保存 " + fileName + (Number.isFinite(offset) ? " · 偏移 " + offset.toFixed(2) + " 秒 · 比例 " + event.summary.framerateScale : "");
  }
  nodes.syncProgress.title = "";
  return String(event.message || "正在校时");
}

function renderSubtitleSyncState() {
  /*
   * ================================================================================
   * 步骤5.8：渲染字幕自动校时控件
   * ================================================================================
   * 目标：
   * 1) Android 和浏览器完全隐藏 Windows 专属入口
   * 2) 按输入完整性和任务状态控制校时、取消和进度
   */
  logger.info("开始渲染字幕自动校时控件...");

  renderDownloadDir();
  // 5.8.1 判断 Windows 主进程能力
  const supported = Boolean(
    window.subtitleFinder &&
    window.subtitleFinder.platform === "windows" &&
    window.subtitleFinder.syncSubtitle &&
    window.subtitleFinder.cancelSubtitleSync
  );
  nodes.syncButton.hidden = !supported;
  if (!supported) {
    nodes.cancelSyncButton.hidden = true;
    nodes.syncProgress.hidden = true;
    logger.info("渲染字幕自动校时控件完成: hidden");
    return;
  }

  // 5.8.2 同步运行状态和按钮可用性
  const active = ["starting", "running", "canceling"].includes(state.syncStatus);
  const video = drive115UI.video || (getActiveVideo()?.remote115 ? null : getActiveVideo());
  if (video !== syncVideo) {
    syncReference = null;
    syncVideo = video;
    saveSyncedCopy.hidden = true;
    if (!active) {
      state.syncStatus = "idle";
      state.syncMessage = "";
      state.syncProgress = 0;
    }
  }
  const otherJob = active && syncOwner !== video;
  if (otherJob || state.syncStatus === "idle") nodes.syncProgress.title = "";
  const remote = Boolean(video?.remote115 && !syncReference);
  document.querySelector("#syncOptions").hidden = !(state.previewText || syncReference);
  document.querySelector("#cloudTraffic").hidden = !remote;
  document.querySelector("#pinReference").disabled = !state.previewText || active;
  document.querySelector("#clearReference").hidden = !syncReference;
  document.querySelector("#referenceLabel").textContent = syncReference ? "参考：" + syncReference.name : "";
  nodes.syncButton.textContent = syncReference ? "参考校时" : remote ? "快速校时" : "校时";
  nodes.syncButton.title = remote ? "按 115 音频抽样估算整体偏移" : "按视频或参考字幕校时";
  const ready = Boolean((video?.path || remote || syncReference) && state.previewText && (outputMode.value === "ask" || downloadTarget().downloadDir) && state.previewText !== syncReference?.text);
  nodes.syncButton.disabled = active || !ready;
  nodes.syncButton.hidden = active;
  nodes.cancelSyncButton.hidden = !active;
  nodes.cancelSyncButton.textContent = otherJob ? "取消上一视频校时" : "取消";
  nodes.cancelSyncButton.disabled = state.syncStatus === "starting" || state.syncStatus === "canceling" || !state.syncJobId;
  nodes.syncProgress.hidden = otherJob || state.syncStatus === "idle";
  const progress = nodes.syncProgress.querySelector("progress");
  progress.value = state.syncProgress;
  nodes.syncStatus.textContent = state.syncMessage || (ready ? "可以校时" : "请选择视频、字幕和保存位置");

  logger.info("渲染字幕自动校时控件完成", state.syncStatus, ready);
}

async function saveCloudSelection(target, selected, preview) {
  const run = state.searchRunId;
  const destination = drive115UI.output;
  const localName = localDownloadVideo()?.name;
  const current = () => target === drive115UI.video && destination === drive115UI.output && run === state.searchRunId;
  const language = nodes.language.value;
  const conversion = state.conversionTarget;
  const namingPreset = state.namingPreset;
  const matchVideoName = state.matchVideoName;
  const items = selected.length ? selected.map(({ id }) => ({ id, language, conversion, offset: appliedOffsets.get(id) || null })) : [preview];
  const savedNames = [];
  const failures = [];
  let unconfirmed = false;
  let duplicates = 0;
  function report(message, tone) {
    if (!current()) return;
    if (selected.length) {
      nodes.cloudSaveSummary.hidden = false;
      nodes.cloudSaveSummary.dataset.tone = tone;
      nodes.cloudSaveSummary.textContent = message;
      nodes.cloudSaveSummary.title = [...savedNames, ...failures].join("\n");
    }
    if (state.selectedId === preview?.id || !state.selectedId) showPreviewFeedback(message, tone);
  }

  for (const [index, subtitle] of items.entries()) {
    report(`正在存到 115 · ${index + 1}/${items.length}`, "busy");
    try {
      const result = await drive115UI.saveSubtitle(target, { ...subtitle, namingPreset, matchVideoName }, destination, localName);
      savedNames.push(result.fileName);
      if (result.duplicate) duplicates++;
      if (target) recordCloudSave(target, result);
      if (current()) state.selectedDownloadIds.delete(subtitle.id);
    } catch (error) {
      failures.push(error.message);
      unconfirmed = Boolean(error.writeUnknown);
      if (error.writeUnknown || error.retryAt || (destination && !error.subtitleFailure)) break;
    }
  }
  if (!current()) return;
  if (selected.length) {
    renderResults(state.results);
    setActiveRow(state.selectedId);
  }
  const counts = savedNames.length ? formatSavedCounts(savedNames.length, duplicates) : unconfirmed ? "待核对" : "保存失败";
  const detail = failures.length ? (savedNames.length ? ` · 失败 ${failures.length} 份` : "") + " · " + failures[0] : "";
  const name = savedNames.length === 1 ? " · " + savedNames[0] : "";
  report("115 · " + counts + name + detail, failures.length ? "error" : "ok");
}

async function downloadSelectedSubtitles() {
  /*
   * ================================================================================
   * 步骤6：批量下载字幕文件
   * ================================================================================
   * 目标：
   * 1) 按用户勾选的结果逐个下载
   * 2) 桌面版直接保存到已选目录
   */
  logger.info("开始批量下载字幕文件...");

  // 6.1 校验选择状态
  const selectedItems = selectedDownloads();
  if (!selectedItems.length || nodes.batchDownloadButton.getAttribute("aria-disabled") === "true") {
    setStatus("未选择", "warn");
    logger.info("批量下载字幕文件完成: empty");
    return;
  }

  // 6.2 校验桌面保存位置
  const isDesktop = Boolean(window.subtitleFinder && window.subtitleFinder.saveSubtitle);
  const video = localDownloadVideo();
  const run = state.searchRunId;
  const current = () => run === state.searchRunId && video === localDownloadVideo();
  const savedNames = [];
  const language = nodes.language.value;
  const conversion = state.conversionTarget;
  const names = selectedItems.map(buildPreferredSubtitleBaseName);
  const offsets = new Map(appliedOffsets);
  let savedCount = 0;
  let failedCount = 0;
  let duplicateCount = 0;
  let failure = "";
  setDownloadButtonSaving(true);
  try {
    const target = isDesktop ? await requireDownloadTarget() : {};
    if (!target || !current()) return;
    for (const [index, item] of selectedItems.entries()) {
      try {
        if (current()) setStatus(`${index + 1}/${selectedItems.length}`, "busy");
        const params = new URLSearchParams({ id: item.id, lang: language });
        if (offsets.get(item.id)) params.set("offset", offsets.get(item.id));
        if (conversion) params.set("convert", conversion);
        const absoluteUrl = absoluteApiUrl(`/api/download?${params.toString()}`);
        const preferredBaseName = names[index];
        if (isDesktop) {
          const result = await window.subtitleFinder.saveSubtitle({
            downloadUrl: absoluteUrl,
            fileName: item.fileName || "subtitle.srt",
            ...target,
            version: 1,
            preferredBaseName,
          });
          if ((result && result.error) || !(result && result.saved)) throw Object.assign(new Error(result?.error || "保存取消"), { subtitleFailure: result?.subtitleFailure });
          recordLocalSave(video, result, target);
          if (result.fileName) savedNames.push(result.fileName);
          if (result.duplicate) {
            duplicateCount += 1;
            continue;
          }
        } else {
          triggerBrowserDownload(
            absoluteUrl,
            buildPreferredDownloadFileName(item.fileName || "subtitle.srt", preferredBaseName)
          );
        }
        savedCount += 1;
      } catch (error) {
        failedCount += 1;
        failure = String(error.message || error);
        logger.error("批量下载单项失败", item.title, error);
        if (target.version && !error.subtitleFailure) break;
      }
    }

    if (!current()) return;
    const failed = failedCount === selectedItems.length;
    setStatus(failed ? "保存失败" : failedCount ? "部分失败" : savedCount ? "已保存" : "已存在", failedCount ? "warn" : "ok");
    nodes.resultSummary.textContent = [
      "已保存 " + savedCount + " 个",
      duplicateCount && "已存在 " + duplicateCount + " 个",
      failedCount && "失败 " + failedCount + " 个 · " + failure,
    ].filter(Boolean).join(" · ");
    showPreviewFeedback(nodes.resultSummary.textContent, failedCount ? "warn" : "ok", savedNames.join("\n"));
    logger.info("批量下载字幕文件完成", savedCount, failedCount);
  } catch (error) {
    if (current()) showPreviewFeedback(String(error.message || error), "error");
  } finally {
    setDownloadButtonSaving(false);
  }
}

function triggerBrowserDownload(url, fileName) {
  // 6.5 浏览器版触发下载
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName || "subtitle.srt";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function buildPreferredSubtitleBaseName(result = null) {
  /*
   * ================================================================================
   * 步骤6.6：生成媒体库字幕主文件名
   * ================================================================================
   * 目标：
   * 1) 只对当前从视频列表进入的搜索启用同名规则
   * 2) 按当前命名预设生成媒体库可识别文件名
   */
  logger.info("开始生成媒体库字幕主文件名...");

  // 6.6.1 读取当前视频和语言
  const video = drive115UI.video || (getActiveVideo()?.remote115 ? null : getActiveVideo());
  if (!video || !state.matchVideoName) {
    logger.info("生成媒体库字幕主文件名完成: 使用字幕文件名");
    return "";
  }
  const effectiveLanguage = state.conversionTarget || nodes.language.value;
  const convertedProfile = state.conversionTarget
    ? {
      ...(result?.languageProfile || {}),
      chinese: true,
      simplified: effectiveLanguage === "zh-CN",
      traditional: effectiveLanguage === "zh-TW",
    }
    : result?.languageProfile || {};
  const preferredName = buildSubtitleBaseName(video.name, {
    preset: state.namingPreset,
    language: effectiveLanguage,
    source: result?.source || "subtitle",
    languageProfile: convertedProfile,
  });
  logger.info("生成媒体库字幕主文件名完成", preferredName);
  return preferredName;
}

function buildPreferredDownloadFileName(sourceFileName, preferredBaseName) {
  // 6.6.3 浏览器下载时保留来源扩展名
  if (!preferredBaseName) return sourceFileName || "subtitle.srt";
  const extension = getLastExtension(sourceFileName) || ".srt";
  return `${preferredBaseName}${extension}`;
}

function apiUrl(path) {
  /*
   * ================================================================================
   * 步骤6：生成 API 地址
   * ================================================================================
   * 目标：
   * 1) Android 页面保留在 Capacitor 原生域，API 请求转到内置 Node 服务
   * 2) Windows 和浏览器继续使用相对路径
   */
  logger.info("开始生成 API 地址...");

  // 6.1 读取移动端内置服务地址
  const baseUrl = String(window.subtitleFinderApiBase || "").replace(/\/+$/, "");
  if (/^https?:\/\//i.test(path)) {
    logger.info("生成 API 地址完成: absolute");
    return path;
  }
  const target = baseUrl ? `${baseUrl}${path.startsWith("/") ? path : `/${path}`}` : path;

  logger.info("生成 API 地址完成", target);
  return target;
}

function absoluteApiUrl(path) {
  /*
   * ================================================================================
   * 步骤6：生成完整 API 地址
   * ================================================================================
   * 目标：
   * 1) 给 Electron 主进程提供可校验的完整下载地址
   * 2) 兼容 Android 内置服务和普通浏览器页面
   */
  logger.info("开始生成完整 API 地址...");

  // 6.1 基于 API 地址生成绝对 URL
  const target = new URL(apiUrl(path), window.location.href).href;

  logger.info("生成完整 API 地址完成", target);
  return target;
}

function localDownloadVideo() {
  const video = getActiveVideo();
  return video && !video.remote115 && !drive115UI.video ? video : null;
}

function downloadTarget() {
  if (outputMode.value === "fixed") return { downloadDir: fixedDirectory, version: 1 };
  if (outputMode.value === "ask") return {};
  const video = localDownloadVideo();
  if (!video || state.downloadOverrideVideo === video) return { downloadDir: state.downloadDir };
  if (window.subtitleFinder?.platform === "android") {
    return { targetDirectory: video.targetDirectory || "", relativePath: video.relativePath };
  }
  const path = video.path;
  return { downloadDir: path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1) };
}

async function requireDownloadTarget() {
  if (outputMode.value === "ask") {
    const choice = await pickDirectory(false, true);
    return choice && { downloadDir: choice.directory, version: 1 };
  }
  if (outputMode.value === "fixed" && !fixedDirectory) {
    if (!await chooseFixedDirectory()) return null;
  }
  const target = downloadTarget();
  if (target.downloadDir || target.targetDirectory) return target;
  const video = localDownloadVideo();
  if (video && window.subtitleFinder?.platform === "android") {
    showPreviewFeedback("请授权视频所在文件夹，或选择其他保存位置", "warn");
    if (await chooseDownloadDir()) return downloadTarget();
    return null;
  }
  setStatus("先选位置", "warn");
  showPreviewFeedback("请先选择存放位置", "warn");
  return null;
}

async function chooseDownloadDir() {
  /*
   * ================================================================================
   * 步骤6：选择下载目录
   * ================================================================================
   * 目标：
   * 1) 桌面版弹出文件夹选择框
   * 2) 记录选择结果供后续下载直接使用
   */
  logger.info("开始选择下载目录...");

  // 6.1 校验桌面能力
  if (!(window.subtitleFinder && window.subtitleFinder.selectDownloadDir)) {
    setStatus("浏览器下载", "warn");
    logger.info("选择下载目录完成: browser");
    return;
  }

  // 6.2 选择并保存目录
  const video = localDownloadVideo();
  const result = await pickDirectory(false, Boolean(state.selectedId), video?.path || "");
  if (!result || video !== localDownloadVideo()) return false;
  clearPreviewFeedback();
  state.downloadOverrideVideo = video;
  state.downloadDir = result.directory;
  state.downloadDirLabel = result.label || result.directory;
  localStorage.setItem("subtitle-finder-download-dir", state.downloadDir);
  localStorage.setItem("subtitle-finder-download-dir-label", state.downloadDirLabel);
  renderSubtitleSyncState();

  setStatus("已选位置", "ok");
  logger.info("选择下载目录完成", state.downloadDir);
  return true;
}

function restoreDownloadDir() {
  const native = Boolean(window.subtitleFinder?.selectDownloadDir);
  document.querySelector("#outputSettings").hidden = !native;
  outputMode.disabled = true;
  // 6.3 恢复上次选择的下载目录
  state.downloadDir = localStorage.getItem("subtitle-finder-download-dir") || "";
  state.downloadDirLabel = localStorage.getItem("subtitle-finder-download-dir-label") || state.downloadDir;
  renderSubtitleSyncState();
}

function renderDownloadDir() {
  document.querySelector('[aria-controls="destination"]').textContent =
    outputMode.value === "fixed" ? "固定目录" : outputMode.value === "ask" ? "每次选择" : "保存位置";
  outputPick.hidden = outputLabel.hidden = outputMode.value !== "fixed";
  outputLabel.textContent = fixedLabel || "请重新选择固定目录";
  nodes.chooseDirButton.disabled = outputMode.value === "ask";
  if (outputMode.value !== "video") {
    nodes.chooseDirButton.textContent = outputMode.value === "fixed" ? "固定目录" : "每次选择";
    nodes.chooseDirButton.title = outputMode.value === "fixed" ? outputLabel.textContent : "下载时选择一次本地目录";
    return;
  }
  // 6.4 更新下载目录按钮状态
  const video = localDownloadVideo();
  if (video && state.downloadOverrideVideo !== video) {
    const target = downloadTarget();
    const ready = target.downloadDir || target.targetDirectory;
    nodes.chooseDirButton.textContent = ready ? "视频目录" : "授权位置";
    nodes.chooseDirButton.title = ready ? target.downloadDir || video.relativePath : "选择视频所在文件夹或其他保存位置";
    return;
  }
  if (state.downloadDir) {
    nodes.chooseDirButton.textContent = "位置已选";
    nodes.chooseDirButton.title = state.downloadDirLabel || state.downloadDir;
    return;
  }
  nodes.chooseDirButton.textContent = "位置";
  nodes.chooseDirButton.title = "选择存放位置";
}

async function scanVideoFolder() {
  /*
   * ================================================================================
   * 步骤7：扫描视频文件夹
   * ================================================================================
   * 目标：
   * 1) 桌面版或 Android 选择视频目录
   * 2) 统一解析媒体身份和已有字幕状态
   * 3) 显示可点击搜索的视频文件
   */
  logger.info("开始扫描视频文件夹...");

  // 7.1 校验桌面能力
  if (!(window.subtitleFinder && window.subtitleFinder.selectVideoDir)) {
    setStatus("桌面版可用", "warn");
    logger.info("扫描视频文件夹完成: browser");
    return;
  }

  await settingsReadyPromise;
  const start = Number(localStart.value);
  const end = localEnd.value ? Number(localEnd.value) : start + 499;
  if (!Number.isInteger(start) || start < 1 || start > 99999999 || !Number.isInteger(end) || end < start || end - start >= 500) {
    return setStatus("范围从 1 开始，每段最多 500 部", "warn");
  }
  const result = await window.subtitleFinder.selectVideoDir({ ...state.scanExclusions, start, end });
  if (result?.selected) {
    if (!result.files.length) return setStatus("该范围没有视频，已保留当前批次", "warn");
    result.label = (result.label || result.directory) + " · 第 " + start + "–" + (start + result.files.length - 1) + " 部";
    if (start !== 1 || end !== 500) result.directory += "#range=" + start + "-" + end;
  }
  await loadVideoSelectionResult(result);
}

async function selectSingleVideo() {
  /*
   * ================================================================================
   * 步骤7.2：选择单个视频
   * ================================================================================
   * 目标：
   * 1) Windows 和 Android 都调用系统文件选择器
   * 2) 载入后自动以该视频搜索字幕
   */
  logger.info("开始选择单个视频...");

  // 7.2.1 校验平台能力并打开选择器
  if (!(window.subtitleFinder && window.subtitleFinder.selectVideoFile)) {
    setStatus("应用版可用", "warn");
    logger.info("选择单个视频完成: unsupported");
    return;
  }
  const result = await window.subtitleFinder.selectVideoFile();
  await loadVideoSelectionResult(result, { singleVideo: true, startSearch: true });

  logger.info("选择单个视频完成");
}

async function loadVideoSelectionResult(result, options = {}) {
  /*
   * ================================================================================
   * 步骤7.3：载入视频选择结果
   * ================================================================================
   * 目标：
   * 1) 统一处理按钮选择、Windows 拖入和右键启动
   * 2) 单视频模式不创建文件夹批量任务
   */
  logger.info("开始载入视频选择结果...");
  // 7.3.1 处理取消和平台错误
  if (!(result && result.selected)) {
    if (result?.error) {
      setStatus("载入失败", "error");
      nodes.resultSummary.textContent = String(result.error);
    } else {
      setStatus("已取消", "warn");
    }
    logger.info("载入视频选择结果完成: empty");
    return false;
  }

  let selectedVideo;
  const loaded = await switchBatch(async () => {
    closeBatchReview();
    clearSearchResults();
    drive115UI.clearTarget();
    state.batchStateTouched = true;
    const directoryId = options.singleVideo || options.cloud115 ? "" : String(result.directory || result.label || "");
    resultFilter.value = "";
    const sameDirectory = Boolean(directoryId && directoryId === state.videoDirectoryId);
    state.videoFiles = normalizeScannedVideoFiles(Array.isArray(result.files) ? result.files : []);
    state.videoDirectoryLabel = String(result.label || result.directory || "");
    state.videoDirectoryId = directoryId;
    state.singleVideoMode = Boolean(options.singleVideo);
    if (sameDirectory) {
      const paths = new Set(state.videoFiles.map((video) => video.path));
      state.batchTasks = state.batchTasks.filter((task) => paths.has(task.videoPath));
    } else {
      resetBatchMatch();
    }
    selectedVideo = result.videoPath
      ? state.videoFiles.find((item) => item.path === result.videoPath) || state.videoFiles[0]
      : options.singleVideo ? state.videoFiles[0] : null;
    state.downloadOverrideVideo = null;
    state.activeVideoPath = selectedVideo?.path || "";
    if (selectedVideo) {
      nodes.query.value = selectedVideo.query || selectedVideo.name || "";
      renderClearQueryButton();
    }
    showVideoListPage(0);
    renderSubtitleSyncState();
    await savePersistentBatchState({ immediate: true, required: true });
  });
  if (!loaded) return false;
  setStatus(state.videoFiles.length ? "已载入" : "无视频", state.videoFiles.length ? "ok" : "warn");
  if (options.cloud115) {
    const next = result.nextStart ? ` · 可继续扫描第 ${result.nextStart} 部起` : "";
    nodes.resultSummary.textContent = `${result.label} · ${state.videoFiles.length} 个视频${next}`;
  }

  // 7.3.3 单视频入口自动开始搜索
  if (options.startSearch && selectedVideo) await searchSubtitles();
  logger.info("载入视频选择结果完成", state.videoFiles.length);
  return true;
}

async function consumeDesktopLaunchTarget() {
  /*
   * ================================================================================
   * 步骤7.4：处理 Windows 右键启动目标
   * ================================================================================
   * 目标：
   * 1) 接收主进程传入的视频或文件夹
   * 2) 视频自动填入搜索词，文件夹复用批量扫描界面
   */
  logger.info("开始处理 Windows 右键启动目标...");

  // 7.4.1 仅桌面桥支持启动目标
  if (!(window.subtitleFinder && window.subtitleFinder.consumeLaunchTarget)) {
    logger.info("处理 Windows 右键启动目标完成: unsupported");
    return;
  }

  // 7.4.2 读取并载入目标
  try {
    await settingsReadyPromise;
    const result = await window.subtitleFinder.consumeLaunchTarget(state.scanExclusions);
    if (!(result && result.selected)) {
      logger.info("处理 Windows 右键启动目标完成: empty");
      return;
    }
    await loadVideoSelectionResult(result, {
      singleVideo: Boolean(result.videoPath),
      startSearch: Boolean(result.videoPath),
    });
    logger.info("处理 Windows 右键启动目标完成", state.videoFiles.length);
  } catch (error) {
    setStatus("载入失败", "error");
    logger.error("处理 Windows 右键启动目标失败", error);
  }
}

function showVideoListPage(page) {
  state.videoListPage = page;
  renderVideoFiles();
  nodes.videoList.scrollTop = 0;
}

function renderVideoFiles() {
  /*
   * ================================================================================
   * 步骤8：渲染视频文件列表
   * ================================================================================
   * 目标：
   * 1) 展示缺字幕和已有字幕状态
   * 2) 默认隐藏已有字幕，避免重复查找
   * 3) 点击后用解析后的片名和季集号搜索字幕
   */
  logger.info("开始渲染视频文件列表...");

  // 8.1 更新扫描摘要
  renderVideoScanSummary();
  nodes.videoListPagination.hidden = true;

  // 8.2 处理空列表
  nodes.videoList.hidden = !state.videoFiles.length && !state.videoDirectoryLabel;
  if (!state.videoFiles.length) {
    nodes.videoList.innerHTML = `<span class="muted">未找到视频</span>`;
    logger.info("渲染视频文件列表完成: empty");
    return;
  }

  // 8.3 按筛选条件生成视频按钮
  const tasksByVideoPath = new Map(state.batchTasks.map((task) => [task.videoPath, task]));
  const visibleFiles = state.videoFiles
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => resultFilter.value
      ? matchesResult(tasksByVideoPath.get(item.path))
      : state.videoFilter === "all" || Boolean(item.hasSubtitle) === (state.videoFilter === "existing"));
  const active = getActiveVideo();
  if (!visibleFiles.length && !active) {
    nodes.videoList.innerHTML = `<span class="muted">没有符合条件的视频</span>`;
    logger.info("渲染视频文件列表完成: matched");
    return;
  }

  const pageCount = Math.max(1, Math.ceil(visibleFiles.length / VIDEO_LIST_PAGE_SIZE));
  state.videoListPage = Math.min(Math.max(0, state.videoListPage), pageCount - 1);
  nodes.videoListPagination.hidden = pageCount === 1;
  nodes.videoListPage.textContent = `第 ${state.videoListPage + 1} / ${pageCount} 页`;
  nodes.videoListPrevious.disabled = state.videoListPage === 0;
  nodes.videoListNext.disabled = state.videoListPage === pageCount - 1;
  const offset = state.videoListPage * VIDEO_LIST_PAGE_SIZE;
  const page = visibleFiles.slice(offset, offset + VIDEO_LIST_PAGE_SIZE);
  // 保存后仍保留手中的视频，不让它占用正常分页的名额。
  const pinned = active && !page.some(row => row.item === active);
  if (pinned) {
    page.unshift({ item: active, index: state.videoFiles.indexOf(active) });
  }
  nodes.videoList.innerHTML = page
    .map(({ item, index }) => {
      const existingNames = Array.isArray(item.existingSubtitles) ? item.existingSubtitles.join("\n") : "";
      const task = tasksByVideoPath.get(item.path);
      const title = [item.path || item.name || "", existingNames, task?.message].filter(Boolean).join("\n");
      const statusLabel = getVideoStatusLabel(item, task);
      const statusTone = task?.status === "failed" || task?.status === "no-result"
        ? "failed"
        : task?.status === "searching"
          ? "busy"
          : item.hasSubtitle
            ? "matched"
            : "missing";
      const activeClass = item === active ? (pinned ? " is-active is-pinned" : " is-active") : "";
      const duration = formatMediaDuration(item.durationMs || item.videoDurationMs);
      const mediaSummary = [
        active === item && item.hasSubtitle ? "当前视频 · 继续补字幕" : active === item && pinned ? "当前视频" : "",
        task?.message || item.query || item.name || "", item.nfoMetadata ? "NFO" : "",
      ].filter(Boolean).join(" · ");
      return `
      <button class="video-file-button${activeClass}" type="button" data-video-index="${index}" title="${escapeHtml(title)}">
        <span class="video-file-line">
          <strong>${escapeHtml(item.name || item.query || "video")}</strong>
          ${duration ? `<span class="video-file-duration" title="视频时长">${duration}</span>` : ""}
          <b class="video-file-status" data-status="${statusTone}">${escapeHtml(statusLabel)}</b>
        </span>
        <small>${escapeHtml(mediaSummary)}</small>
      </button>
    `;
    })
    .join("");

  // 8.4 绑定点击搜索并记录当前视频
  nodes.videoList.querySelectorAll("[data-video-index]").forEach((button) => {
    button.addEventListener("click", () => {
      const item = state.videoFiles[Number(button.dataset.videoIndex)];
      if (item?.remote115) drive115UI.selectTarget(item, item.directoryLabel);
      else drive115UI.clearTarget();
      if (item !== getActiveVideo()) state.downloadOverrideVideo = null;
      state.activeVideoPath = (item && item.path) || "";
      renderVideoFiles();
      nodes.query.value = (item && item.query) || (item && item.name) || "";
      renderClearQueryButton();
      renderSubtitleSyncState();
      void searchSubtitles();
    });
  });

  logger.info("渲染视频文件列表完成");
}

function normalizeScannedVideoFiles(files) {
  /*
   * ================================================================================
   * 步骤9：规范视频扫描结果
   * ================================================================================
   * 目标：
   * 1) Electron 和 Android 共用同一套片名、季集号解析规则
   * 2) 用同目录字幕名判断视频是否已有字幕
   * 3) 缺字幕优先，同系列按季集号排序
   */
  logger.info("开始规范视频扫描结果...");

  // 9.1 补齐媒体身份和已有字幕状态
  const normalized = resolveScanSubtitles(files).map((item) => {
    const parentNames = Array.isArray(item.parentNames) ? item.parentNames : [];
    const media = analyzeMediaFile(item.name, { parentNames, nfoMetadata: item.nfoMetadata });
    const existingSubtitles = item.existingSubtitles;
    const hasExternalSubtitle = existingSubtitles.length > 0;
    const hasEmbeddedSubtitle = hasMatchingEmbeddedSubtitle(item, nodes.language.value);
    return {
      ...item,
      ...media,
      hasExternalSubtitle,
      hasEmbeddedSubtitle,
      hasSubtitle: hasExternalSubtitle || hasEmbeddedSubtitle,
      existingSubtitleCount: existingSubtitles.length,
      existingSubtitles,
    };
  });

  // 9.2 按缺失状态、标题和季集号排序
  normalized.sort(compareMediaEntries);
  state.repeatedName = repeatedVideoName(normalized);
  logger.info("规范视频扫描结果完成", normalized.length);
  return normalized;
}

function renderVideoScanSummary() {
  /*
   * ================================================================================
   * 步骤10：渲染视频扫描摘要
   * ================================================================================
   * 目标：
   * 1) 显示缺字幕和已有字幕数量
   * 2) 同步“仅缺字幕”筛选状态
   */
  logger.info("开始渲染视频扫描摘要...");

  // 10.1 未扫描时隐藏摘要
  if (!state.videoFiles.length && !state.videoDirectoryLabel) {
    nodes.videoScanMeta.hidden = true;
    logger.info("渲染视频扫描摘要完成: hidden");
    return;
  }

  // 10.2 统计并显示扫描结果
  const matchedCount = state.videoFiles.filter((item) => item.hasSubtitle).length;
  const missingCount = state.videoFiles.length - matchedCount;
  nodes.videoScanMeta.hidden = false;
  nodes.videoSubtitleFilter.value = resultFilter.value ? "all" : state.videoFilter;
  nodes.videoScanSummary.textContent = `缺 ${missingCount} · 已有 ${matchedCount}`;
  nodes.videoScanSummary.title = state.videoDirectoryLabel;
  logger.info("渲染视频扫描摘要完成", missingCount, matchedCount);
}

function restoreVideoFilter() {
  const saved = localStorage.getItem("subtitle-finder-video-filter");
  state.videoFilter = ["missing", "all", "existing"].includes(saved)
    ? saved : localStorage.getItem("subtitle-finder-missing-only") === "false" ? "all" : "missing";
  nodes.videoSubtitleFilter.value = state.videoFilter;
}

function getActiveVideo() {
  // 9.3 返回当前由视频列表触发搜索的文件
  if (!state.activeVideoPath) return null;
  return state.videoFiles.find((item) => item.path === state.activeVideoPath) || null;
}

function clearActiveVideoSelection() {
  // 9.4 手动修改搜索词后退出视频同名下载模式
  state.downloadOverrideVideo = null;
  state.activeVideoPath = "";
  renderVideoFiles();
  renderSubtitleSyncState();
}

function getVideoStatusLabel(video, task) {
  // 9.5 显示视频当前字幕或批量任务状态
  const taskLabels = {
    pending: "待处理",
    searching: "搜索中",
    ready: "待选择",
    saved: "已保存",
    "no-result": "无结果",
    failed: "失败",
    skipped: "已跳过",
  };
  if (video.path === state.activeVideoPath && video.hasExternalSubtitle) return `已有 ${video.existingSubtitleCount || 1} 份`;
  if (task?.status === "saved" && !video.hasExternalSubtitle) return "已另存";
  if (task?.status === "saved" && task.duplicateCount && task.duplicateCount === task.automaticSavedHashes?.length) return "已存在";
  if (task && taskLabels[task.status]) return taskLabels[task.status];
  if (video.hasExternalSubtitle) return `已有 ${video.existingSubtitleCount || 1} 份`;
  if (video.hasEmbeddedSubtitle) return `内封 ${video.embeddedSubtitleCount || 1}`;
  return "缺字幕";
}

function hasMatchingEmbeddedSubtitle(video, language) {
  /*
   * ================================================================================
   * 步骤9.6：匹配目标语言内封字幕
   * ================================================================================
   * 目标：
   * 1) 根据字幕轨语言和标题判断中文、英文或日文
   * 2) 不把其他语言内封轨误判成目标字幕
   */
  logger.info("开始匹配目标语言内封字幕...");

  // 9.6.1 遍历文字轨并识别语言
  const tracks = Array.isArray(video?.embeddedSubtitles) ? video.embeddedSubtitles : [];
  const matched = tracks.some((track) => {
    const text = [track?.language, track?.title, track?.format].filter(Boolean).join(" ");
    const profile = analyzeSubtitleLanguage(text);
    if (language === "zh") return profile.chinese;
    if (language === "zh-CN") return profile.simplified || (profile.chinese && !profile.traditional);
    if (language === "zh-TW") return profile.traditional || (profile.chinese && !profile.simplified);
    if (language === "en") return profile.english;
    if (language === "ja") return profile.japanese;
    return false;
  });

  logger.info("匹配目标语言内封字幕完成", matched);
  return matched;
}

function restoreBatchSettings() {
  /*
   * ================================================================================
   * 步骤11：恢复批量匹配设置
   * ================================================================================
   * 目标：
   * 1) 恢复命名预设和并发数
   * 2) 不持久化 ASSRT Token
   */
  logger.info("开始恢复批量匹配设置...");

  // 11.1 读取非敏感设置
  // v1.7.5 仅在主动切换预设时写入此键，旧批次快照中的默认值不代表用户选择。
  const legacyPreset = localStorage.getItem("subtitle-finder-naming-preset");
  state.namingPreset = legacyPreset && legacyPreset !== "original" && Array.from(nodes.namingPreset.options).some(o => o.value === legacyPreset)
    ? legacyPreset : "same-name";
  const storedConcurrency = localStorage.getItem("subtitle-finder-batch-concurrency");
  state.batchConcurrency = clampNumber(storedConcurrency == null ? 2 : Number(storedConcurrency), 1, 3, 2);
  state.assrtToken = "";
  nodes.namingPreset.value = state.namingPreset;
  nodes.batchConcurrency.value = String(state.batchConcurrency);
  nodes.assrtToken.value = "";

  logger.info("恢复批量匹配设置完成");
}

async function restoreAppSettings() {
  /*
   * ================================================================================
   * 步骤11.2：恢复通用设置
   * ================================================================================
   * 目标：
   * 1) 从本地服务读取扫描排除规则和简繁词库
   * 2) 服务暂未就绪时等待 Android Node 启动
   */
  logger.info("开始恢复通用设置...");

  // 11.2.1 等待本地服务并读取设置
  try {
    const ready = await waitForLocalService();
    if (!ready) throw new Error("本地服务未就绪");
    const response = await fetch(apiUrl("/api/settings"), { cache: "no-store" });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || data.error || "设置读取失败");
    sources.restore(data.settings?.sourceChoices);
    state.hasSourceChoices = !!data.settings?.sourceChoices;
    state.matchVideoName = data.settings?.matchVideoName !== false;
    if (window.subtitleFinder?.selectDownloadDir && data.settings?.localOutput) {
      const output = data.settings.localOutput;
      savedOutputMode = outputMode.value = output.mode;
      fixedDirectory = output.directory;
      fixedLabel = output.label || output.directory;
      renderSubtitleSyncState();
      renderBatchMatchState();
    }
    state.namingPreset = data.settings?.namingPreset || state.namingPreset;
    nodes.namingPreset.value = state.matchVideoName ? state.namingPreset : "original";
    state.scanExclusions = parseScanExclusionSettings(data.settings);
    state.subtitleExclusionKeywords = String(data.settings?.subtitleExclusionKeywords || "");
    state.minSubtitleSizeKb = data.settings?.minSubtitleSizeKb ?? DEFAULT_MIN_SUBTITLE_SIZE_KB;
    state.subtitleSaveFilter = data.settings?.subtitleSaveFilter || {};
    state.customDictionary = String(data.settings?.customDictionary || "");
    applyChinesePreferences(data.settings);
    drive115UI.render();
    logger.info("恢复通用设置完成");
    return data.settings?.namingPreset;
  } catch (error) {
    state.customDictionary = "";
    logger.warn("恢复通用设置失败", error);
  } finally {
    outputMode.disabled = false;
  }
}

function applyChinesePreferences(settings) {
  const preferred = settings?.preferredChinese === "zh-TW" ? "zh-TW" : "zh-CN";
  const automatic = settings?.autoConvertChinese === true;
  const preferenceChanged = preferred !== state.preferredChinese;
  const reset = preferenceChanged || automatic !== state.autoConvertChinese;
  state.preferredChinese = preferred;
  state.autoConvertChinese = automatic;
  if (preferenceChanged && isChineseLanguage(nodes.language.value)) {
    nodes.language.value = preferred;
    if (state.batchStatus !== "running" && state.videoFiles.length) {
      state.videoFiles = normalizeScannedVideoFiles(state.videoFiles);
      renderVideoFiles();
    }
  }
  syncConversionControl(reset);
}

function isChineseLanguage(language) {
  return language === "zh-CN" || language === "zh-TW";
}

function automaticConversionFor(language) {
  return state.autoConvertChinese && isChineseLanguage(language) ? state.preferredChinese : "";
}

function syncConversionControl(reset = false) {
  /*
   * ================================================================================
   * 步骤11.4：同步简繁转换状态
   * ================================================================================
   * 目标：
   * 1) 简体和繁体搜索允许生成新的中文副本
   * 2) 英文、日文搜索不提供无意义的字形转换
   */
  logger.info("开始同步简繁转换状态...");

  // 11.4.1 非中文语言恢复原文并禁用控件
  const chineseMode = isChineseLanguage(nodes.language.value);
  nodes.conversionSelect.disabled = !chineseMode;
  if (!chineseMode || reset) {
    state.conversionTarget = automaticConversionFor(nodes.language.value);
    nodes.conversionSelect.value = state.conversionTarget;
  }

  logger.info("同步简繁转换状态完成", chineseMode ? "enabled" : "disabled");
}

async function restorePersistentBatchState() {
  /*
   * ================================================================================
   * 步骤11.5：恢复批量任务状态
   * ================================================================================
   * 目标：
   * 1) 等本地服务就绪后读取最近一次扫描和任务进度
   * 2) 不覆盖本次启动后用户已经选择的新目录
   */
  logger.info("开始恢复批量任务状态...");

  // 11.5.1 等待 Windows 或 Android 内置服务
  try {
    const configuredPreset = await settingsReadyPromise;
    const ready = await waitForLocalService();
    if (!ready) {
      state.batchStateLoaded = true;
      logger.info("恢复批量任务状态完成: service unavailable");
      return;
    }

    // 11.5.2 读取持久化状态
    const response = await fetch(apiUrl("/api/state/batch"), { cache: "no-store" });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || data.error || "任务恢复失败");
    state.previousBatch = data.previousBatch || null;
    state.storedLocalBatch = Boolean(data.state?.videoFiles?.length);
    if (!state.batchStateTouched && state.storedLocalBatch) {
      // Windows 随机端口隔离了旧版 localStorage。旧批次的 media-server 是默认值，不能据此恢复 .zh。
      if (!configuredPreset && window.subtitleFinder?.platform === "windows" &&
          !localStorage.getItem("subtitle-finder-naming-preset") &&
          ["emby", "jellyfin", "plex"].includes(data.state.namingPreset)) {
        state.namingPreset = data.state.namingPreset;
        nodes.namingPreset.value = state.matchVideoName ? state.namingPreset : "original";
      }
      applyPersistedBatchState(data.state);
    }

    // 11.5.3 标记恢复完成后渲染，后续变化才允许落盘
    state.batchStateLoaded = true;
    renderVideoFiles();
    renderBatchMatchState();
    if (state.batchStateTouched && state.videoDirectoryId) scheduleBatchStateSave();
    logger.info("恢复批量任务状态完成", state.batchTasks.length);
  } catch (error) {
    state.batchStateLoaded = true;
    logger.warn("恢复批量任务状态失败", error);
  }
}

function applyPersistedBatchState(saved) {
  closeBatchReview();
  clearSearchResults();
  drive115UI.clearTarget();
  resetBatchMatch();
  if (["zh-CN", "zh-TW", "en", "ja"].includes(saved.language)) nodes.language.value = saved.language;
  syncConversionControl(state.autoConvertChinese);
  state.videoDirectoryId = String(saved.videoDirectoryId || "");
  state.videoDirectoryLabel = String(saved.videoDirectoryLabel || "");
  state.downloadOverrideVideo = null;
  state.activeVideoPath = "";
  state.singleVideoMode = false;
  state.videoFiles = normalizeScannedVideoFiles(saved.videoFiles);
  const videoPaths = new Set(state.videoFiles.map((item) => item.path));
  state.batchTasks = (Array.isArray(saved.batchTasks) ? saved.batchTasks : []).filter((task) => videoPaths.has(task.videoPath));
  state.batchOutput = saved.batchOutput || { mode: "video" };
  state.batchStatus = ["idle", "paused", "completed"].includes(saved.batchStatus) ? saved.batchStatus : "paused";
  state.batchConcurrency = clampNumber(saved.batchConcurrency, 1, 3, state.batchConcurrency);
  nodes.batchConcurrency.value = String(state.batchConcurrency);
  const legacySource = saved.batchLocal ? "local" : saved.batchDrive115 ? "drive115" : "all";
  if (!state.hasSourceChoices) sources.restoreLegacyBatch(legacySource);
  state.batchSourceSnapshot = saved.batchSourceSnapshot || {
    source: legacySource, name: batchSource.querySelector(`option[value="${legacySource}"]`).text,
  };
  nodes.batchMode.value = saved.batchMode === "single" ? "single" : "review";
  nodes.batchIncludeExisting.checked = saved.batchIncludeExisting === true;
  skipPolicy.value = saved.skipPolicy || "any";
  nodes.batchSaveCount.value = String(saved.batchSaveCount || 1);
}

async function switchBatch(action) {
  if (state.batchSwitching || state.batchSaving) return false;
  state.batchSwitching = true;
  try {
    await batchStateReadyPromise;
    pauseBatchMatch();
    await state.batchRunPromise;
    await savePersistentBatchState({ immediate: true, required: true });
    await action();
    return true;
  } catch (error) {
    setStatus("批次切换失败", "error");
    nodes.resultSummary.textContent = String(error?.message || error);
    logger.warn("批次切换失败", error);
    return false;
  } finally {
    state.batchSwitching = false;
    renderBatchMatchState();
  }
}

async function restorePreviousBatch() {
  const returned = await switchBatch(async () => {
    const response = await fetch(apiUrl("/api/state/batch"), {
      method: state.videoDirectoryId || !state.storedLocalBatch ? "POST" : "GET",
      cache: "no-store",
    });
    const data = await response.json();
    if (!response.ok || !data.state?.videoFiles?.length) throw new Error(data.detail || data.error || "没有可恢复的批次");
    state.previousBatch = data.previousBatch || null;
    state.storedLocalBatch = true;
    state.batchStateTouched = true;
    applyPersistedBatchState(data.state);
    showVideoListPage(0);
    renderSubtitleSyncState();
  });
  if (returned) setStatus("已恢复批次", "ok");
}

async function waitForLocalService() {
  /*
   * ================================================================================
   * 步骤11.6：等待本地服务
   * ================================================================================
   * 目标：
   * 1) 桌面端立即通过健康检查
   * 2) Android 首次启动时等待 Node 服务和原生桥就绪
   */
  logger.info("开始等待本地服务...");

  // 11.6.1 最多等待 20 秒
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const response = await fetch(apiUrl("/api/health"), { cache: "no-store" });
      // Capacitor 在 Node 启动前会给未知路径返回 200 HTML，不能只看状态码。
      if (response.ok && (await response.json()).ok === true) {
        logger.info("等待本地服务完成: ready");
        return true;
      }
    } catch {
      // 服务尚未启动时继续等待。
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  logger.info("等待本地服务完成: timeout");
  return false;
}

function scheduleBatchStateSave() {
  /*
   * ================================================================================
   * 步骤11.7：安排批量状态保存
   * ================================================================================
   * 目标：
   * 1) 合并搜索进度产生的高频更新
   * 2) 恢复完成前不写空状态覆盖旧任务
   */
  // 11.7.1 只在恢复完成且有目录身份时安排写入
  if (!state.batchStateLoaded || !state.videoDirectoryId || state.batchSwitching) return;
  // 连续进度不能无限推迟落盘。运行中每秒保存，暂停和完成时尽快保存。
  const running = state.batchStatus === "running";
  if (running && state.batchStateSaveTimer) return;
  clearTimeout(state.batchStateSaveTimer);
  state.batchStateSaveTimer = setTimeout(() => {
    state.batchStateSaveTimer = null;
    void savePersistentBatchState({ immediate: true });
  }, running ? 1000 : 180);
}

async function savePersistentBatchState(options = {}) {
  /*
   * ================================================================================
   * 步骤11.8：保存批量任务状态
   * ================================================================================
   * 目标：
   * 1) 保存扫描快照、进度、失败原因和重试次数
   * 2) 明确排除 ASSRT Token、AbortController 和临时下载结果
   */
  logger.info("开始保存批量任务状态...");

  // 11.8.1 校验保存前提并清理定时器
  if (!state.batchStateLoaded || !state.videoDirectoryId) {
    logger.info("保存批量任务状态完成: skipped");
    return;
  }
  if (options.immediate) {
    clearTimeout(state.batchStateSaveTimer);
    state.batchStateSaveTimer = null;
  }

  // 11.8.2 组装白名单状态
  const persistedState = {
    videoDirectoryId: state.videoDirectoryId,
    videoDirectoryLabel: state.videoDirectoryLabel,
    videoFiles: state.videoFiles,
    batchOutput: state.batchOutput,
    batchTasks: state.batchTasks.map((task) => ({
      id: task.id,
      videoPath: task.videoPath,
      status: task.status === "ready" ? "pending" : task.status,
      // 重启后需要重新搜索手选候选，不能因为剩余任务改为自动保存而直接写入。
      reviewOnly: task.reviewOnly || (task.status === "ready" && nodes.batchMode.value === "single"),
      message: task.status === "ready" ? "等待重新搜索候选" : task.message,
      includeExisting: task.includeExisting,
      reason: task.reason,
      savedPath: task.savedPath,
      automaticSavedHashes: task.automaticSavedHashes,
      reviewSavedHashes: task.reviewSavedHashes,
      duplicateCount: task.duplicateCount,
      retryCount: task.retryCount || 0,
      updatedAt: task.updatedAt || Date.now(),
    })),
    batchStatus: state.batchTasks.some((task) => task.status === "ready") ? "paused" : state.batchStatus,
    namingPreset: state.namingPreset,
    batchConcurrency: state.batchConcurrency,
    batchMode: nodes.batchMode.value,
    batchSourceSnapshot: state.batchSourceSnapshot,
    batchLocal: batchSource.value === "local", batchDrive115: batchSource.value === "drive115",
    batchIncludeExisting: nodes.batchIncludeExisting.checked,
    skipPolicy: skipPolicy.value,
    batchSaveCount: Number(nodes.batchSaveCount.value),
    language: nodes.language.value,
  };

  // 11.8.3 串行写入，避免旧响应覆盖新状态
  const previous = state.batchStateSavePromise || Promise.resolve();
  const request = previous.catch(() => {}).then(async () => {
    const response = await fetch(apiUrl("/api/state/batch"), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ state: persistedState }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || data.error || "任务保存失败");
    state.storedLocalBatch = Boolean(persistedState.videoFiles.length);
    state.previousBatch = data.previousBatch || null;
    renderBatchRestoreButton();
  });
  state.batchStateSavePromise = request;
  try {
    await request;
    logger.info("保存批量任务状态完成", persistedState.batchTasks.length);
  } catch (error) {
    logger.warn("保存批量任务状态失败", error);
    if (options.required) throw error;
  } finally {
    if (state.batchStateSavePromise === request) state.batchStateSavePromise = null;
  }
}

async function inspectVideoForSearch(video) {
  if (video?.remote115) {
    if (!drive115UI.isSignedIn(video.accountId)) return { ok: false, error: "请重新选择 115 视频" };
    if (video.shooterHash && video.thunderCid) return { shooterHash: video.shooterHash, thunderCid: video.thunderCid, ok: true };
    try {
      const info = await drive115UI.fingerprint(video);
      Object.assign(video, info);
      return info;
    } catch (error) { return { ok: false, error: error.message }; }
  }
  /*
   * ================================================================================
   * 步骤12：分析本地视频
   * ================================================================================
   * 目标：
   * 1) 读取 Shooter 和迅雷指纹
   * 2) 同时更新内封字幕状态
   */
  logger.info("开始分析本地视频...", video?.name || "video");

  // 12.1 优先复用本次扫描期间的分析结果
  if (video?.fingerprintStatus === "done" && video.shooterHash && video.thunderCid) {
    logger.info("分析本地视频完成: cached");
    return video;
  }
  if (!(window.subtitleFinder && window.subtitleFinder.inspectVideo)) {
    logger.info("分析本地视频完成: unsupported");
    return { ok: false, error: "当前版本缺少视频指纹能力" };
  }

  // 12.2 调用 Windows 或 Android 原生层
  const result = await window.subtitleFinder.inspectVideo({ videoPath: video.path });
  updateVideoInspectionState(video, result || {});
  logger.info("分析本地视频完成", result?.ok ? "ok" : "failed");
  return result || {};
}

function getVideoDurationMs(video, inspection = {}) {
  return Number(inspection.videoDurationMs || video?.videoDurationMs || video?.durationMs || 0);
}

function updateVideoInspectionState(video, inspection) {
  // 12.3 写回指纹和内封字幕结果
  if (!video || !inspection) return;
  for (const key of [
    "shooterHash",
    "thunderCid",
    "fingerprintStatus",
    "videoDurationMs",
    "embeddedSubtitleStatus",
    "embeddedSubtitleCount",
    "embeddedSubtitles",
    "embeddedSubtitleError",
  ]) {
    if (inspection[key] !== undefined) video[key] = inspection[key];
  }
  if (inspection.ok === false && !video.fingerprintStatus) video.fingerprintStatus = "error";
  video.hasEmbeddedSubtitle = hasMatchingEmbeddedSubtitle(video, nodes.language.value);
  video.hasSubtitle = Boolean(video.hasExternalSubtitle || video.hasEmbeddedSubtitle);
}

function resetBatchMatch() {
  state.batchTasks = [];
  state.batchSourceSnapshot = null;
  state.batchOutput = null;
  state.batchStatus = "idle";
  nodes.batchMode.value = "review";
  nodes.batchIncludeExisting.checked = false;
}

function repeatedVideoName(files) {
  const seen = new Set();
  for (const video of files) {
    const name = video.name.replace(/\.[^.]+$/, "").toLowerCase();
    if (seen.has(name)) return name;
    seen.add(name);
  }
  return "";
}

function selectedBatchOutput() {
  if (useCloudOutput.checked && drive115UI.output) return { mode: "cloud", destination: drive115UI.output };
  if (outputMode.value === "fixed") return { mode: "fixed", directory: fixedDirectory, label: fixedLabel };
  return { mode: outputMode.value };
}

function describeOutput(output) {
  if (output.mode === "video") return (state.videoFiles[0]?.remote115 ? "115 " : "") + "视频同目录";
  if (output.mode === "ask") return "保存时选择本地目录";
  if (output.mode === "cloud") return "115 " + output.destination.label;
  return output.label || output.directory || "请重新选择目录";
}

async function resolveBatchOutput(output) {
  if (output.mode === "ask") {
    const choice = await pickDirectory(nodes.batchMode.value === "single" && Boolean(state.videoDirectoryId));
    return choice && { mode: "fixed", directory: choice.directory, label: choice.label || choice.directory };
  }
  if (output.mode === "cloud" && !drive115UI.isSignedIn(output.destination.accountId)) {
    setStatus("请先登录选定输出目录的 115 账号", "warn");
    return null;
  }
  if (output.mode === "fixed" && !output.directory) {
    setStatus("请重新选择固定目录", "warn");
    return null;
  }
  return output;
}

function updateBatchScope() {
  if (state.batchStatus === "paused" && !state.batchRunPromise) {
    syncBatchTasks(false);
    renderVideoFiles();
  }
  renderBatchMatchState();
}

function syncBatchTasks(fresh) {
  const includeExisting = nodes.batchMode.value === "review" && nodes.batchIncludeExisting.checked;
  const previous = new Map(fresh ? [] : state.batchTasks.map(task => [task.videoPath, task]));
  const now = Date.now();
  const tasks = [];
  for (const video of state.videoFiles) {
    const task = previous.get(video.path);
    if (task && (task.status !== "pending" || task.reviewOnly || task.reviewSavedHashes?.length ||
        task.automaticSavedHashes?.length || task.retryCount)) {
      if (task.status === "pending" && !task.reviewOnly) task.includeExisting = includeExisting;
      tasks.push(task);
      continue;
    }
    if (!includeExisting && !eligible(video)) continue;
    tasks.push(task ? { ...task, includeExisting } : {
      id: `${now}-${tasks.length}`, videoPath: video.path, status: "pending", includeExisting,
      message: "", result: null, savedPath: "", retryCount: 0, updatedAt: now,
    });
  }
  state.batchTasks = tasks;
}

async function startOrResumeBatchMatch() {
  if (addicLanguageSelected()) {
    setStatus("当前语言仅支持 Addic7ed 单独搜索，请先切换语言", "warn");
    return;
  }
  /*
   * ================================================================================
   * 步骤13：启动或继续批量匹配
   * ================================================================================
   * 目标：
   * 1) 为缺字幕视频建立独立任务
   * 2) 按用户设置的并发数搜索并保存
   */
  logger.info("开始启动或继续批量匹配...");
  await settingsReadyPromise;
  state.batchStateTouched = true;

  // 13.1 校验原生分析和保存能力
  if (state.batchStatus === "running" || state.batchSaving || state.batchSwitching || state.batchRunPromise) {
    logger.info("启动或继续批量匹配完成: already running");
    return;
  }
  const fresh = !state.batchTasks.length || state.batchStatus === "idle" || state.batchStatus === "completed";
  const initialTasks = state.batchTasks;
  const initialSource = state.batchSourceSnapshot;
  const initialChoice = sources.snapshot(batchSource).source;
  const mode = nodes.batchMode.value;
  const snapshot = fresh || !state.batchSourceSnapshot ? sources.snapshot(batchSource) : state.batchSourceSnapshot;
  const source = snapshot.source;
  if (!hasBatchSource(source, { automatic: mode === "single" })) {
    return setStatus("此组合没有适用于当前批量模式的来源，请切换来源或模式", "warn");
  }
  if (includesSource(source, "drive115")) {
    await driveLibraryReady;
    if (state.batchStatus === "running" || state.batchSaving || state.batchSwitching || state.batchRunPromise) return;
  }
  if (source !== "all" && includesSource(source, "drive115")) {
    const status = await drive115UI.library().catch(() => null);
    if (snapshot.accountId && snapshot.accountId !== status?.accountId) return setStatus("请恢复原批次的 115 字幕库账号", "error");
    if (!status?.count && (source === "drive115" || source === "group:drive115")) return setStatus("请先登录 115 并添加有字幕的文件夹到字幕库", "error");
    snapshot.accountId = status?.accountId || "";
    if (state.batchStatus === "running" || state.batchSaving || state.batchSwitching || state.batchRunPromise) return;
  }
  if (source === "local" || source === "group:local") {
    try {
      const status = await window.subtitleFinder.library("status");
      if (!status.roots.some(root => root.count && !root.error)) {
        setStatus(status.busy ? "字幕库正在更新" : "请先添加或刷新字幕库", "warn");
        return;
      }
    } catch {
      setStatus("本地字幕库不可用", "error");
      return;
    }
    if (state.batchStatus === "running" || state.batchSaving || state.batchSwitching || state.batchRunPromise) return;
  }
  // 等待字幕库期间可能再次编辑选项或切换批次，不能带着旧配置启动。
  if (initialTasks !== state.batchTasks || initialSource !== state.batchSourceSnapshot ||
      mode !== nodes.batchMode.value || initialChoice !== sources.snapshot(batchSource).source) return;
  const cloudVideo = state.videoFiles[0]?.remote115 ? state.videoFiles[0] : null;
  const output = fresh ? selectedBatchOutput() : state.batchOutput || { mode: "video" };
  if (cloudVideo && (includesSource(source, "drive115") || needsFingerprint(source) || output.mode === "video") && !drive115UI.isSignedIn(cloudVideo.accountId)) {
    setStatus("请先登录扫描时使用的 115 账号", "warn");
    return;
  }
  if (!cloudVideo && !(window.subtitleFinder && window.subtitleFinder.inspectVideo && window.subtitleFinder.saveSubtitle)) {
    setStatus("当前版本不支持", "error");
    logger.info("启动或继续批量匹配完成: unsupported");
    return;
  }

  const saveCount = Number(nodes.batchSaveCount.value);
  // 13.2 首次运行或全部完成后重建缺字幕任务
  if (mode === "single") {
    state.batchSaving = true;
    try {
      const resolved = await resolveBatchOutput(output);
      if (!resolved) return;
      state.batchOutput = resolved;
    } finally {
      state.batchSaving = false;
      renderBatchMatchState();
    }
  } else state.batchOutput = output;
  state.batchSourceSnapshot = snapshot;
  if (fresh) syncBatchTasks(true);
  const pending = state.batchTasks.filter((task) => task.status === "pending");
  if (!pending.length) {
    state.batchStatus = "completed";
    renderBatchMatchState();
    logger.info("启动或继续批量匹配完成: empty");
    return;
  }

  // 13.3 创建本轮工作线程
  state.batchStatus = "running";
  const runId = state.batchRunId + 1;
  state.batchRunId = runId;
  state.resumeBatchAv = createAvQueue({
    active: () => state.batchRunId === runId && state.batchStatus === "running",
    confirm: message => window.confirm(message),
    search: (request, controller) => resumeSiteSearch(request, "avsubtitles", "resumeAv", controller), notify: setStatus,
  });
  renderBatchMatchState();
  // 本地同名系列的查重与写入需要连续完成，避免两个任务同时查到空目录。
  const sharedNames = state.batchOutput.mode === "fixed" && (!state.matchVideoName || state.repeatedName);
  const workerCount = sharedNames && mode === "single" ? 1 : Math.min(state.batchConcurrency, pending.length);
  const run = Promise.all(Array.from({ length: workerCount }, () => runBatchWorker(runId, mode, saveCount)));
  state.batchRunPromise = run;
  try {
    await run;
  } finally {
    if (state.batchRunPromise === run) {
      state.batchRunPromise = null;
      if (state.batchStatus === "paused") {
        if (!state.batchTasks.some(task => task.status === "pending")) state.batchStatus = "completed";
        renderBatchMatchState();
      }
    }
  }

  // 13.4 所有工作线程结束后更新状态
  if (state.batchRunId === runId && state.batchStatus === "running") {
    state.batchStatus = "completed";
    renderBatchMatchState();
    renderVideoFiles();
    if (mode === "review" && !nodes.openBatchReview.hidden) openBatchReview();
  }
  logger.info("启动或继续批量匹配完成");
}

async function runBatchWorker(runId, mode, saveCount) {
  // 13.5 每个工作线程循环领取一个待处理任务
  while (state.batchStatus === "running" && state.batchRunId === runId) {
    const task = state.batchTasks.find((candidate) => candidate.status === "pending");
    if (!task) return;
    task.status = "searching";
    task.message = "正在分析视频";
    task.updatedAt = Date.now();
    renderBatchMatchState();
    renderVideoFiles();
    await processBatchTask(task, runId, task.reviewOnly ? "review" : mode, saveCount);
  }
}

async function processBatchTask(task, runId, mode, saveCount) {
  /*
   * ================================================================================
   * 步骤14：处理单个视频任务
   * ================================================================================
   * 目标：
   * 1) 检测内封字幕并查询全部可用来源
   * 2) 选择统一质量分最高的结果保存到视频旁边
   */
  logger.info("开始处理单个视频任务...", task.videoPath);

  // 14.1 定位视频并读取指纹
  const video = state.videoFiles.find((item) => item.path === task.videoPath);
  if (!video) {
    task.status = "failed";
    task.message = "视频文件已不在扫描列表";
    task.updatedAt = Date.now();
    renderBatchMatchState();
    logger.info("处理单个视频任务完成: missing video");
    return;
  }

  let controller;
  const savedHashes = task.automaticSavedHashes || [];
  const savedSummary = () => formatSavedCounts(savedHashes.length, task.duplicateCount);
  try {
    task.phase = "inspect";
    const continuingReview = mode === "review" && task.reviewSavedHashes?.length;
    const alreadyMatched = !task.includeExisting && !continuingReview && !savedHashes.length && !eligible(video);
    const inspection = alreadyMatched || (!needsFingerprint(state.batchSourceSnapshot.source) && video.remote115) ? {} : await inspectVideoForSearch(video);
    if (state.batchRunId !== runId || state.batchStatus !== "running") return;
    updateVideoInspectionState(video, inspection);
    // 暂停或排队期间，手动保存、监测或重新扫描都可能补齐字幕。
    // 已经保存了部分版本的任务仍需补足原定份数。
    if (!task.includeExisting && !continuingReview && !savedHashes.length && !eligible(video)) {
      task.status = "skipped";
      task.message = skipPolicy.value === "chinese" ? "已有中文字幕" : "已有字幕";
      task.updatedAt = Date.now();
      renderBatchMatchState();
      renderVideoFiles();
      logger.info("处理单个视频任务完成: already subtitled");
      return;
    }

    // 14.2 使用全部原有来源和可用精准来源搜索
    task.message = "正在搜索批量来源";
    task.phase = "search";
    renderBatchMatchState();
    controller = new AbortController();
    state.batchControllers.set(task.id, controller);
    const language = nodes.language.value;
    const conversion = automaticConversionFor(language);
    task.language = language;
    task.conversion = conversion;
    task.videoDurationMs = getVideoDurationMs(video, inspection);
    const request = buildSearchRequest({
      query: video.query || video.name,
      source: state.batchSourceSnapshot.source,
      language,
      limit: 100,
      batch: true,
      automatic: mode === "single",
      refresh: task.retryCount > 0,
      video,
      videoInfo: inspection,
    });
    const data = await fetchSearchData(request, BATCH_SEARCH_TIMEOUT_MS, controller);
    if (mode === "review" && state.batchRunId === runId && data.sourceStats?.some(item => item.verifyAv) && window.subtitleFinder?.sourceSession) {
      await state.resumeBatchAv(request, data, controller);
    }
    if (state.batchRunId !== runId || state.batchStatus !== "running") return;
    if (state.batchSourceSnapshot.source.startsWith("group:") && data.sourceStats?.length && data.sourceStats.every(s => s.status === "skipped")) {
      throw Error([...new Set(data.sourceStats.map(s => s.message))].join(" · ") || "没有可用来源");
    }
    const { candidates, incompleteCount, excludedCount, restrictedCount, tooSmallCount, readFailureCount, readLabel } = await validateBatchCandidates(data.results || [], task, controller, mode);
    if (state.batchRunId !== runId || state.batchStatus !== "running") return;
    const keywordCount = Number(data.excludedCount || 0) + excludedCount;
    const excludedLabel = keywordCount ? ` · 关键词排除 ${keywordCount} 份` : "";
    const restrictedLabel = restrictedCount ? ` · ${restrictedCount} 份未命中保存特征` : "";
    const sizeLabel = subtitleSizeFilterLabel(tooSmallCount);
    const sourceFailureCount = Array.isArray(data.errors) ? data.errors.length : 0;
    const failedSources = (data.sourceStats || []).filter(item => ["timeout", "error"].includes(item.status))
      .map(item => item.sourceLabel + (item.status === "timeout" ? " 超时" : " 失败"));
    const avSkip = mode === "single" && data.sourceStats?.some(item => item.source === "avsubtitles" && item.status === "skipped" && item.quotaSkip)
      ? " · AVSubtitles 限额来源，仅手动验证" : "";
    const failureLabel = [
      failedSources.length ? failedSources.join("、") : sourceFailureCount ? `${sourceFailureCount} 个来源搜索失败` : "",
      readFailureCount ? `${readFailureCount} 份候选暂未读取` : "",
    ].filter(Boolean).join(" · ");
    if (!candidates.length && continuingReview && !failureLabel) {
      task.status = "saved";
      task.message = formatSavedCounts(task.reviewSavedHashes.length, 0);
      renderBatchMatchState();
      renderVideoFiles();
      return;
    }
    if (!candidates.length && !savedHashes.length) {
      task.status = "no-result";
      task.reason = failureLabel ? "network" : readLabel || incompleteCount || keywordCount || restrictedCount || tooSmallCount ? "filtered" : "empty";
      task.message = (incompleteCount ? `没有合格字幕 · 排除 ${incompleteCount} 份明显残缺字幕`
        : keywordCount || restrictedCount || tooSmallCount ? "没有符合条件的字幕" : (data.results || []).length ? "候选字幕均未通过校验" : failureLabel ? "本轮搜索未完成" : "本轮未找到可用字幕") + excludedLabel + restrictedLabel + sizeLabel + readLabel + avSkip + (failureLabel ? ` · ${failureLabel}` : "");
      task.updatedAt = Date.now();
      renderBatchMatchState();
      renderVideoFiles();
      logger.info("处理单个视频任务完成: no result");
      return;
    }

    if (mode === "review" && candidates.length) {
      task.status = "ready";
      task.request = request;
      task.candidates = candidates;
      task.incompleteCount = incompleteCount;
      task.sizeFilterLabel = sizeLabel;
      task.reviewNotes = `${incompleteCount ? ` · 排除 ${incompleteCount} 份残缺字幕` : ""}${excludedLabel}${restrictedLabel}${sizeLabel}${readLabel}`;
      task.message = reviewCandidateSummary(task);
      task.updatedAt = Date.now();
      renderBatchMatchState();
      renderVideoFiles();
      return;
    }

    // 14.3 按推荐顺序保存本轮还缺的份数
    const toSave = mode === "single" ? candidates.slice(0, Math.max(0, saveCount - savedHashes.length)) : [];
    task.phase = "save";
    for (const [index, { result, contentHash }] of toSave.entries()) {
      if (state.batchRunId !== runId || state.batchStatus !== "running") {
        task.status = "pending";
        task.message = `已暂停 · ${savedSummary()}`;
        task.updatedAt = Date.now();
        renderBatchMatchState();
        renderVideoFiles();
        return;
      }
      task.message = `正在保存第 ${savedHashes.length + 1} 份`;
      renderBatchMatchState();
      const saved = await saveBatchSubtitle(video, result, language, conversion, state.batchOutput, state, task.id, contentHash);
      if (!saved?.saved) throw new Error(saved?.error || "保存字幕失败");
      if (saved.duplicate) task.duplicateCount = (task.duplicateCount || 0) + 1;
      savedHashes.push(contentHash);
      task.automaticSavedHashes = savedHashes;
      task.savedPath = saved.filePath || saved.fileName || "";
      task.updatedAt = Date.now();
      recordBatchSubtitle(video, saved, state.batchOutput);
      renderBatchMatchState();
      renderVideoFiles();
      if (state.videoDirectoryId && index + 1 < toSave.length) await savePersistentBatchState({ immediate: true });
    }
    const shortage = mode === "single" && savedHashes.length < saveCount;
    const retryableShortage = shortage && Boolean(failureLabel);
    task.status = retryableShortage ? "failed" : "saved";
    task.message = savedSummary();
    if (shortage) {
      task.message += ` · 还缺 ${saveCount - savedHashes.length} 份`;
      task.message += retryableShortage ? ` · ${failureLabel}，可重试` : " · 其余无合格字幕";
    }
    task.message += sizeLabel + readLabel + avSkip;
    task.updatedAt = Date.now();
    renderBatchMatchState();
    renderVideoFiles();
    logger.info("处理单个视频任务完成", task.status);
  } catch (error) {
    if (task.phase === "save") {
      task.status = error.writeUnknown ? "pending" : "failed";
      const savedLabel = savedHashes.length ? `${savedSummary()} · ` : "";
      task.message = savedLabel + String(error?.message || error);
      task.retryCount = Number(task.retryCount || 0) + 1;
      task.updatedAt = Date.now();
      renderBatchMatchState();
      renderVideoFiles();
      logger.error("处理单个视频保存失败", video.name, error);
      if (error.writeUnknown || error.retryAt || (state.batchOutput.mode !== "video" && !error.subtitleFailure)) pauseBatchMatch();
      return;
    }
    if (state.batchRunId !== runId || state.batchStatus !== "running") {
      logger.info("处理单个视频任务完成: paused");
      return;
    }
    task.status = "failed";
    task.message = String(error?.message || error);
    task.retryCount = Number(task.retryCount || 0) + 1;
    task.updatedAt = Date.now();
    renderBatchMatchState();
    renderVideoFiles();
    logger.error("处理单个视频任务失败", video.name, error);
  } finally {
    task.phase = "";
    if (state.batchControllers.get(task.id) === controller) state.batchControllers.delete(task.id);
  }
}

async function checkSubtitleCandidates(results, options, controller, onProgress) {
  const checks = results.map((result) => ({ result, data: null }));
  // 首条可能命中缓存。每次仅放行下一条，任一候选要求验证时停止同源预读。
  const subHd = checks.filter(check => check.result.source === "subhd")
    .sort((a, b) => Number(!!b.result.subHdCached) - Number(!!a.result.subHdCached));
  const queue = checks.filter(check => check.result.source !== "subhd" && !check.result.deferred);
  const total = queue.length + subHd.length;
  if (subHd.length) queue.unshift(subHd.shift());
  let next = 0;
  let completed = 0;
  const worker = async () => {
    while (!controller.signal.aborted && next < queue.length) {
      const check = queue[next++];
      const params = new URLSearchParams({ id: check.result.id, lang: options.language,
        videoDurationMs: String(options.videoDurationMs || 0) });
      if (options.conversion) params.set("convert", options.conversion);
      try {
        const response = await fetchWithController(apiUrl(`/api/validate?${params.toString()}`), {
          timeoutMs: check.result.source === "subhd" ? PREVIEW_TIMEOUT_MS : previewTimeout(check.result),
          controller,
        });
        const data = await response.json();
        if (data.deferred) {
          check.result.deferred = true;
          check.result.quotaLimited = data.quotaLimited;
        } else if ((response.ok && data.valid) || data.excluded || data.tooSmall) check.data = data;
        else {
          check.result.failureKind = check.failureKind = data.failureKind;
          check.result.manualVerification = Boolean(data.manualVerification);
          if (data.manualVerification && check.result.source === "subhd") {
            for (const pending of subHd) {
              pending.result.manualVerification = true;
              pending.validationError = "SubHD 需要原站验证";
              completed += 1;
            }
            subHd.length = 0;
          }
          check.invalidContent = data.invalidContent === true;
          check.validationError = data.detail || data.error;
          logger.warn("字幕候选未通过校验", check.result.title, check.validationError);
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        check.validationError = "暂未读取字幕，可点击查看重试";
        logger.warn("校验字幕候选失败", check.result.title, error);
      }
      if (check.result.source === "subhd" && subHd.length) queue.push(subHd.shift());
      completed += 1;
      if (!controller.signal.aborted) onProgress(completed, total);
    }
  };
  await Promise.all(Array.from({ length: Math.min(checks.length, 4) }, worker));
  return checks;
}

function candidateIdentityRank(result) {
  return Number(Boolean(result.qualityReasons?.includes("指纹匹配"))) * 2 + Number(Boolean(result.catalogMatch));
}

function canRecommendSubtitle(data) {
  return Boolean(data?.valid && !data.batchIssue && !data.saveRestriction && data.validation?.language?.match !== false);
}

function subtitleSizeFilterLabel(count, minimumKb = state.minSubtitleSizeKb) {
  return count && minimumKb ? ` · 已过滤 ${count} 份低于 ${minimumKb} KB 的字幕` : "";
}

function subtitleDurationDelta(data, videoDurationMs) {
  const subtitleDurationMs = data?.validation?.durationSeconds * 1000;
  if (!(videoDurationMs > 0) || !(subtitleDurationMs > 0)) return Infinity;
  return Math.abs(subtitleDurationMs - videoDurationMs);
}

function compareCheckedSubtitles(left, right, videoDurationMs) {
  const manualOrder = Number(Boolean(left.result.manualOnly)) - Number(Boolean(right.result.manualOnly));
  if (manualOrder) return manualOrder;
  const leftData = canRecommendSubtitle(left.data) ? left.data : null;
  const rightData = canRecommendSubtitle(right.data) ? right.data : null;
  return Number(Boolean(rightData)) - Number(Boolean(leftData))
    || subtitleDurationDelta(leftData, videoDurationMs) - subtitleDurationDelta(rightData, videoDurationMs)
    || candidateIdentityRank(right.result) - candidateIdentityRank(left.result)
    || (rightData?.recommendationRank || 0) - (leftData?.recommendationRank || 0)
    || (rightData?.openingDescriptionCount || 0) - (leftData?.openingDescriptionCount || 0)
    || (rightData?.descriptionCount || 0) - (leftData?.descriptionCount || 0);
}

function subtitleRecommendationLabel(data, videoDurationMs) {
  const delta = subtitleDurationDelta(data, videoDurationMs);
  const durationLabel = Number.isFinite(delta)
    ? `字幕结束 ${formatMediaDuration(data.validation.durationSeconds * 1000)} · 相差 ${delta === 0 ? "0 秒" : formatMediaDuration(delta) || "不到 1 秒"}` : "";
  return [
    durationLabel,
    data.recommendationRank >= 2 ? "色花/98堂标记" : "",
    data.descriptionCount ? `括号说明 ${data.descriptionCount} 处` : "",
  ].filter(Boolean).join(" · ");
}

async function validateBatchCandidates(results, task, controller, mode) {
  const checks = await checkSubtitleCandidates(results, task, controller, (done, total) => {
    if (task.monitor) return;
    task.message = `正在校验正文 ${done}/${total}`;
    task.updatedAt = Date.now();
    renderBatchMatchState();
    if (mode === "single") renderVideoFiles();
  });
  const incompleteCount = checks.filter(({ data }) => data?.batchIssue).length;
  const excludedCount = checks.filter(({ data }) => data?.excluded).length;
  const restrictedCount = checks.filter(({ data }) => data?.saveRestriction).length;
  const tooSmallCount = checks.filter(({ data }) => data?.tooSmall).length;
  const failed = checks.filter(({ data, result }) => !data && !result.deferred);
  const readFailureCount = failed.filter(check => !["invalid", "verification", "no-link", "webpage"].includes(check.failureKind)).length;
  const readLabel = [["invalid", "正文无效"], ["verification", "需原站验证"], ["no-link", "无直链"], ["webpage", "返回网页"]]
    .map(([kind, label]) => {
      const count = failed.filter(check => check.failureKind === kind).length;
      return count ? ` · ${count} 份${label}` : "";
    }).join("");
  const content = new Set([...(task.reviewSavedHashes || []), ...(task.automaticSavedHashes || [])]);
  const candidates = [];
  for (const { result, data } of checks.sort((left, right) => compareCheckedSubtitles(left, right, task.videoDurationMs)
    || Number(right.result.qualityScore || 0) - Number(left.result.qualityScore || 0))) {
    if (!data?.valid || data.batchIssue || data.saveRestriction || (mode === "single" && (!data.contentHash || !canRecommendSubtitle(data)))) continue;
    if (data.contentHash && content.has(data.contentHash)) continue;
    if (data.contentHash) content.add(data.contentHash);
    candidates.push(reviewCandidate(result, data, task));
  }
  if (mode === "review") {
    for (const { result } of checks) {
      if (result.deferred) candidates.push({ result, selected: false });
    }
  }
  return { candidates, incompleteCount, excludedCount, restrictedCount, tooSmallCount, readFailureCount, readLabel };
}

function reviewCandidate(result, data, task) {
  return {
    result: { ...result, fileName: data.fileName || result.fileName },
    selected: false,
    recommendationLabel: result.manualOnly ? "" : subtitleRecommendationLabel(data, task.videoDurationMs),
    contentHash: data.contentHash,
    encoding: data.encoding,
    size: data.size,
    cueCount: data.validation?.cueCount,
    languageWarning: data.validation?.language?.match === false
      ? data.validation.language.message || "语言与筛选项可能不符" : "",
  };
}

function reviewCandidateSummary(task) {
  const remaining = task.candidates.filter(item => !item.saved);
  const pending = remaining.filter(item => item.result.deferred && !item.blocked).length;
  const blocked = remaining.filter(item => item.blocked).length;
  return `${remaining.length - pending - blocked} 份可选${pending ? ` · ${pending} 份待验证` : ""}${blocked ? ` · ${blocked} 份未通过` : ""}${task.reviewNotes || ""}`;
}

function batchSavesTo115(output, video) {
  return output.mode === "cloud" || (output.mode === "video" && Boolean(video?.remote115));
}

async function saveBatchSubtitle(video, result, language, conversion, output = state.batchOutput, naming = state, taskId, expectedHash) {
  if (batchSavesTo115(output, video)) {
    return drive115UI.saveSubtitle(video.remote115 ? video : null, { id: result.id, language, conversion, taskId, expectedHash, monitor: naming !== state,
      automatic: Boolean(taskId && state.batchStatus === "running" && nodes.batchMode.value === "single"),
      namingPreset: naming.namingPreset, matchVideoName: naming.matchVideoName },
      output.destination, video.remote115 ? undefined : video.name);
  }
  const target = output.mode === "fixed" ? { downloadDir: output.directory, version: 1 } : {
    version: naming.matchVideoName ? nextBatchSubtitleVersion(video) : 1,
    targetVideoPath: video.path,
    targetDirectory: video.targetDirectory || "",
    relativePath: video.relativePath,
  };
  // 15.1 按当前媒体库预设生成字幕文件名
  const preferredBaseName = buildSubtitleBaseName(video.name, {
    preset: naming.namingPreset,
    language: conversion || language,
    source: result.source,
    languageProfile: conversion ? analyzeSubtitleLanguage(conversion) : result.languageProfile || {},
  });
  const params = new URLSearchParams({ id: result.id, lang: language });
  if (conversion) params.set("convert", conversion);
  if (expectedHash) params.set("expectedHash", expectedHash);
  const saved = await window.subtitleFinder.saveSubtitle({
    downloadUrl: absoluteApiUrl(`/api/download?${params.toString()}`),
    fileName: result.fileName || "subtitle.srt",
    preferredBaseName: naming.matchVideoName ? preferredBaseName : "",
    ...target,
  });

  if (saved?.subtitleFailure) throw Object.assign(new Error(saved.error), { subtitleFailure: true });
  logger.info("保存批量匹配字幕完成", saved?.saved ? "saved" : "failed");
  return saved;
}

function formatSavedCounts(total, duplicates = 0) {
  if (!duplicates) return "已保存 " + total + " 份";
  const created = total - duplicates;
  return (created ? "已保存 " + created + " 份 · " : "") + "已存在 " + duplicates + " 份";
}

function recordLocalSave(video, saved, target = {}) {
  if (!video || video.remote115 || !saved.filePath || !state.videoFiles.includes(video)) return;
  if (!isVideoDirectory(video, saved, target)) return;
  if (!recordBatchSubtitle(video, saved)) return;
  renderVideoFiles();
  renderBatchMatchState();
  scheduleBatchStateSave();
}

function isVideoDirectory(video, saved, target) {
  if (window.subtitleFinder.platform === "android") {
    // 另选目录时，只有系统存储的文档 ID 能确认是否仍为同一父目录。
    if (!target.targetDirectory) {
      const parent = uri => decodeURIComponent(uri.split("/document/").pop()).split("/").slice(0, -1).join("/");
      const local = "content://com.android.externalstorage.documents/";
      if (!video.path.startsWith(local) || !saved.filePath.startsWith(local) ||
          !parent(video.path) || parent(video.path) !== parent(saved.filePath)) return false;
    }
    return true;
  }
  const parent = path => path.replace(/[\\/][^\\/]+$/, "").toLowerCase();
  return parent(saved.filePath) === parent(video.path);
}

function rememberReviewSave(task, hash) {
  if (!hash) return;
  task.reviewSavedHashes ??= [];
  if (!task.reviewSavedHashes.includes(hash)) task.reviewSavedHashes.push(hash);
}

async function restoreCloudWrite(saved) {
  const { context = {}, video, accountId } = saved;
  if (video) recordCloudSave({ ...video, accountId }, saved);
  const target = drive115UI.video;
  const destination = drive115UI.output;
  const sameTarget = (destination?.accountId ?? target?.accountId) === accountId &&
    (destination?.id ?? target?.parentId) === saved.parentId && video?.id === target?.id &&
    (video ? video.name === target.name : context.localName === (localDownloadVideo()?.name || ""));
  const task = state.batchTasks.find(item => item.id === context.taskId);
  if (task) {
    // 任务可跨重启恢复，候选 ID 会随重新检索变化。
    if (!context.automatic) rememberReviewSave(task, context.contentHash);
    const candidate = !context.automatic && task.candidates?.find(c => c.contentHash && c.contentHash === context.contentHash);
    if (candidate) {
      Object.assign(candidate, { saved: true, selected: false, error: "" });
      task.status = task.candidates.some(c => !c.saved && !c.blocked) ? "ready" : "saved";
    } else if (context.automatic) {
      task.automaticSavedHashes = [...new Set([...(task.automaticSavedHashes || []), context.contentHash])];
      task.status = task.automaticSavedHashes.length >= Number(nodes.batchSaveCount.value) ? "saved" : "pending";
    }
    task.savedPath = saved.fileName;
    task.message = "已核对 · " + saved.fileName;
    if (!nodes.batchReviewModal.hidden && candidate) {
      if (reviewRows.get(candidate)?.isConnected) refreshReviewRow(task, candidate);
      else updateBatchReviewSelection();
      task.message = "已核对 · " + saved.fileName;
    }
    renderVideoFiles();
    renderBatchMatchState();
    await savePersistentBatchState({ immediate: true });
  } else if (context.monitor && monitor?.state.config.root?.accountId === accountId) {
    const item = monitor.state.entries.find(entry => entry.key === video?.id && ["unknown", "writing", "verified"].includes(entry.status));
    if (item) {
      item.status = "saved";
      monitor.state.saved++;
      monitor.state.message = "已核对 · " + saved.fileName;
      await setMonitor(monitor.state, true);
    }
  } else if (sameTarget && !context.taskId && !context.monitor && context.resultId && state.selectedDownloadIds.delete(context.resultId)) {
    nodes.cloudSaveSummary.hidden = true;
    renderResults(state.results);
  }
  setStatus("115 已核对 · " + saved.fileName, "ok");
  if (context.syncedCopy && sameTarget) saveSyncedCopy.hidden = true;
  if (sameTarget && !context.taskId && !context.monitor && context.resultId && state.selectedId === context.resultId) showPreviewFeedback("115 已保存 · " + saved.fileName, "ok");
}

function recordCloudSave(target, saved) {
  const video = state.videoFiles.find(item => item.remote115 && item.accountId === target.accountId && item.id === target.id);
  if (!video || video.name !== target.name || video.parentId !== target.parentId ||
      (target.sha1 && video.sha1 && target.sha1 !== video.sha1)) return;
  if (!recordBatchSubtitle(video, saved)) return;
  renderVideoFiles();
  renderBatchMatchState();
}

function recordBatchSubtitle(video, saved, output) {
  if (!video.remote115 && output && output.mode !== "video" &&
      (!saved.filePath || !isVideoDirectory(video, saved, {}))) return false;
  const fileName = saved.fileName || String(saved.filePath || "").split(/[\\/]/).pop();
  // 与重新扫描使用同一判断。另存或按原名保留的无关字幕不能算作已配。
  if (video.remote115 && saved.parentId !== video.parentId) return false;
  if (!fileName || !findExistingSubtitles(video.name, [fileName], { parentNames: video.parentNames }).length) return false;
  if (!video.existingSubtitles.includes(fileName)) video.existingSubtitles.push(fileName);
  video.hasExternalSubtitle = true;
  video.hasSubtitle = true;
  video.existingSubtitleCount = video.existingSubtitles.length;
  return true;
}

function nextBatchSubtitleVersion(video) {
  const existingVersions = video.existingSubtitles.map((name) => Number(String(name).match(/\.v(\d+)\.[^.]+$/i)?.[1] || 0));
  return Math.max(video.hasExternalSubtitle ? 2 : 1, ...existingVersions.map((version) => version + 1));
}

function pauseBatchMatch() {
  /*
   * ================================================================================
   * 步骤16：暂停批量匹配
   * ================================================================================
   * 目标：
   * 1) 取消正在等待的网络搜索
   * 2) 把未完成任务恢复为待处理，便于继续
   */
  logger.info("开始暂停批量匹配...");

  // 16.1 非运行状态无需处理
  if (state.batchStatus !== "running") {
    logger.info("暂停批量匹配完成: idle");
    return;
  }

  // 16.2 终止本轮并重置正在搜索的任务
  state.batchStatus = "paused";
  state.batchRunId += 1;
  state.batchControllers.forEach((controller) => controller.abort());
  state.batchControllers.clear();
  state.batchTasks.forEach((task) => {
    if (task.status === "searching" && task.phase !== "save") {
      task.status = "pending";
      task.message = "已暂停";
      task.updatedAt = Date.now();
    }
  });
  renderBatchMatchState();
  renderVideoFiles();

  logger.info("暂停批量匹配完成");
}

function openBatchReview() {
  if (nodes.openBatchReview.hidden || nodes.openBatchReview.disabled) return;
  nodes.batchReviewModal.hidden = false;
  document.body.classList.add("modal-open");
  renderBatchReview();
  nodes.closeBatchReview.focus();
}

function closeBatchReview() {
  if (state.batchSaving || nodes.batchReviewModal.hidden) return;
  leaveReader();
  reviewItems = [];
  nodes.batchReviewModal.hidden = true;
  nodes.batchReviewList.textContent = "";
  if (!document.querySelector(".modal-backdrop:not([hidden])")) document.body.classList.remove("modal-open");
  (nodes.openBatchReview.hidden ? nodes.startBatchButton : nodes.openBatchReview).focus();
}

function renderBatchReview() {
  const scroll = nodes.batchReviewList.scrollTop;
  const expanded = new Set(reviewItems.filter(item => item.group.open).map(item => item.task));
  leaveReader();
  reviewItems = [];
  const videos = new Map(state.videoFiles.map((video) => [video.path, video]));
  const groups = state.batchTasks.filter((task) => task.candidates?.length && videos.has(task.videoPath));
  nodes.batchReviewList.textContent = "";
  for (const [index, task] of groups.entries()) {
    const group = document.createElement("details");
    const summary = document.createElement("summary");
    const rows = document.createElement("div");
    const excluded = task.incompleteCount ? ` · 排除 ${task.incompleteCount} 份残缺字幕` : "";
    const candidates = visibleBatchReviewCandidates(task);
    const sizeLabel = subtitleSizeFilterLabel(task.candidates.length - candidates.length);
    const video = videos.get(task.videoPath);
    const duration = formatMediaDuration(video.durationMs || video.videoDurationMs);
    summary.textContent = [video.name, duration, `${candidates.length} 份${excluded}${task.sizeFilterLabel || ""}${sizeLabel}`].filter(Boolean).join(" · ");
    group.append(summary, rows);
    group.addEventListener("toggle", () => {
      if (group.open && !rows.hasChildNodes()) renderBatchReviewRows(rows, task);
    });
    for (const candidate of candidates) reviewItems.push({ candidate, task, group, rows, video });
    if (expanded.has(task) || (!expanded.size && index === 0)) {
      group.open = true;
      renderBatchReviewRows(rows, task);
    }
    nodes.batchReviewList.append(group);
  }
  nodes.batchReviewList.scrollTop = scroll;
  nodes.saveBatchReview.textContent = batchSavesTo115(state.batchOutput || { mode: "video" }, state.videoFiles[0])
    ? "存到 115" : "下载所选";
  updateBatchReviewSelection();
}

function renderBatchReviewRows(container, task) {
  const candidates = visibleBatchReviewCandidates(task);
  if (!candidates.length) return;
  const select = document.createElement("button");
  select.type = "button";
  select.className = "batch-review-secondary batch-review-select";
  select.textContent = "切换本片全选";
  select.disabled = state.batchSaving;
  select.addEventListener("click", () => {
    const unsaved = candidates.filter((candidate) => !candidate.saved && !candidate.blocked && !candidate.result.deferred);
    const checked = unsaved.some((candidate) => !candidate.selected);
    for (const candidate of unsaved) candidate.selected = checked;
    container.querySelectorAll('input:not(:disabled)').forEach((input) => { input.checked = checked; });
    updateBatchReviewSelection();
  });
  container.append(select);
  for (const candidate of candidates) container.append(batchReviewRow(task, candidate));
}

function batchReviewRow(task, candidate) {
  const { result, encoding, size, cueCount, languageWarning, recommendationLabel } = candidate;
  const row = document.createElement("div");
  row.className = "batch-review-row";
  const meta = [result.sourceLabel || result.source, (result.avPage || isLibrary(result.source)) && result.extra, size ? formatBytes(size) : "", cueCount ? `${cueCount} 条` : "", encoding,
    recommendationLabel, languageWarning, candidate.blocked || avHint(result), candidate.duplicate ? "已存在" : candidate.saved ? "已保存" : candidate.error].filter(Boolean).join(" · ");
  reviewRows.set(candidate, row);
  row.innerHTML = `<div class="review-file"><input type="checkbox" aria-label="勾选 ${escapeHtml(result.fileName || result.title)}"><button type="button">${escapeHtml(result.title || result.fileName)}<small>${escapeHtml(meta)}</small></button></div>
    <div class="batch-review-actions"><button class="batch-review-secondary" type="button">${result.quotaLimited ? "重试" : result.deferred ? "验证并预览" : "预览"}</button>${avLink(result)}</div>`;
  const input = row.querySelector("input");
  input.checked = candidate.selected;
  input.disabled = state.batchSaving || Boolean(result.deferred || candidate.saved || candidate.blocked);
  input.addEventListener("change", () => {
    candidate.selected = input.checked;
    updateBatchReviewSelection();
  });
  const open = explicit => readAt(reviewItems.findIndex(item => item.candidate === candidate), false, explicit);
  const file = row.querySelector(".review-file button");
  const preview = row.querySelector(".batch-review-actions button");
  file.disabled = preview.disabled = state.batchSaving || Boolean(candidate.blocked);
  file.onclick = () => open(false);
  preview.onclick = () => open(true);
  return row;
}

function visibleBatchReviewCandidates(task) {
  return (task.candidates || []).filter((candidate) => candidate.saved || candidate.result.deferred || candidate.size >= state.minSubtitleSizeKb * 1024);
}

function updateBatchReviewSelection(message = "") {
  syncReader();
  const count = state.batchTasks.reduce((total, task) => total + visibleBatchReviewCandidates(task)
    .filter((candidate) => candidate.selected && !candidate.saved && !candidate.blocked && !candidate.result.deferred).length, 0);
  nodes.batchReviewProgress.textContent = message ? `${message} · 已选 ${count} 份` : `已选 ${count} 份`;
  nodes.closeBatchReview.disabled = state.batchSaving;
  nodes.saveBatchReview.disabled = state.batchSaving || count === 0;
}

const reader = document.querySelector("#reviewReader");
const readerText = document.querySelector("#readerText");
const readerRetry = document.querySelector("#readerRetry");
const readerOriginal = document.querySelector("#readerOriginal");
const readerFind = document.querySelector("#readerFind");
const readerSearch = document.querySelector("#readerSearch");
const readerDetails = document.querySelector("#readerDetails");
const readerCheck = document.querySelector("#readerCheck");
const readerAdvance = document.querySelector("#readerAdvance");
const readerPrev = document.querySelector("#readerPrev");
const readerNext = document.querySelector("#readerNext");
let reviewItems = [];
let reading;
let findOffset = 0;
const reviewRows = new WeakMap();

function leaveReader() {
  const previous = reading;
  reading = null;
  reader.hidden = true;
  nodes.batchReviewModal.classList.remove("reading");
  readerText.textContent = "";
  const row = reviewRows.get(previous?.candidate);
  if (row?.isConnected) {
    row.removeAttribute("data-active");
    row.querySelector(".review-file button").focus({ preventScroll: true });
  }
}

window.closeSubtitleLayer = () => {
  if (sourceEditor.open) sourceEditor.querySelector("#groupClose").click();
  else if (!nodes.settingsModal.hidden) closeSettingsDialog();
  else if (!nodes.batchReviewModal.hidden && document.querySelector("#drive115Modal").hidden &&
           nodes.settingsModal.hidden && nodes.aboutModal.hidden) {
    if (reading && !readerFind.hidden) showReaderFind(false);
    else if (reading) leaveReader();
    else closeBatchReview();
  } else return false;
  return true;
};

function syncReader() {
  if (!reading) return;
  const { candidate, index, task, original, ready } = reading;
  const row = reviewRows.get(candidate);
  const last = index === reviewItems.length - 1;
  readerPrev.disabled = !index;
  readerNext.disabled = last;
  readerCheck.disabled = readerAdvance.disabled = !ready || candidate.saved || candidate.result.deferred || Boolean(candidate.blocked);
  readerCheck.textContent = candidate.saved ? "已保存" : candidate.selected ? "取消勾选" : "勾选";
  readerAdvance.textContent = last ? "勾选并返回" : "勾选并下一份";
  readerOriginal.hidden = !task.conversion || !ready;
  readerOriginal.textContent = original ? "查看转换" : "查看原文";
  document.querySelector("#readerPosition").textContent = (index + 1) + " / " + reviewItems.length + " 份";
  document.querySelector("#readerMeta").textContent = row.querySelector("small").textContent;
  document.querySelector("#readerTitle").textContent = reading.video.name + " · " + (candidate.result.fileName || candidate.result.title);
}

function readAt(index, original = false, explicit = false) {
  const item = reviewItems[index];
  if (!item || state.batchSaving) return;
  const { task, candidate, group, rows } = item;
  if (reading) reviewRows.get(reading.candidate)?.removeAttribute("data-active");
  const view = reading = { ...item, index, original, ready: false };
  if (!rows.hasChildNodes()) renderBatchReviewRows(rows, task);
  group.open = true;
  const row = reviewRows.get(candidate);
  row.dataset.active = "";
  reader.hidden = false;
  nodes.batchReviewModal.classList.add("reading");
  readerRetry.hidden = true;
  readerDetails.open = false;
  showReaderFind(false);
  reader.scrollTop = 0;
  readerText.scrollTop = 0;
  syncReader();
  row.scrollIntoView({ block: "nearest" });
  document.querySelector("#readerBack").focus({ preventScroll: true });
  if (candidate.blocked) {
    readerText.textContent = candidate.blocked;
    return;
  }
  if (candidate.result.deferred && !explicit) {
    readerText.textContent = avHint(candidate.result) || "需要手动验证，可能消耗下载额度。";
    readerRetry.hidden = false;
    readerRetry.textContent = "验证并预览";
    return;
  }
  void previewBatchCandidate(view, explicit);
}

function showReaderFind(open) {
  readerFind.hidden = !open;
  readerSearch.setAttribute("aria-expanded", String(open));
  readerSearch.textContent = open ? "收起" : "查找";
  if (open) readerFind.querySelector("input").focus();
  else {
    readerFind.reset();
    readerFind.oninput();
  }
}

readerSearch.onclick = () => showReaderFind(readerFind.hidden);
document.querySelector("#readerBack").onclick = leaveReader;
readerPrev.onclick = () => readAt(reading.index - 1);
readerNext.onclick = () => readAt(reading.index + 1);
readerOriginal.onclick = () => readAt(reading.index, !reading.original);
readerRetry.onclick = () => readAt(reading.index, reading.original, true);
readerCheck.onclick = () => reviewRows.get(reading.candidate).querySelector("input").click();
readerAdvance.onclick = () => {
  if (!reading.candidate.selected) readerCheck.click();
  if (reading.index + 1 === reviewItems.length) leaveReader();
  else readAt(reading.index + 1);
};
readerFind.oninput = () => {
  findOffset = 0;
  if (readerText.querySelector("mark")) readerText.textContent = readerText.textContent;
  readerFind.querySelector("button").textContent = "查找下一个";
};
readerFind.onsubmit = event => {
  event.preventDefault();
  const needle = readerFind.querySelector("input").value;
  if (!needle || !reading?.ready) return;
  const text = readerText.textContent;
  let start = text.indexOf(needle, findOffset);
  if (start < 0) start = text.indexOf(needle);
  readerFind.querySelector("button").textContent = start < 0 ? "未找到" : "查找下一个";
  if (start < 0) return;
  findOffset = start + needle.length;
  const mark = document.createElement("mark");
  mark.textContent = needle;
  readerText.replaceChildren(text.slice(0, start), mark, text.slice(findOffset));
  mark.scrollIntoView({ block: "center" });
};

function refreshReviewRow(task, candidate) {
  const old = reviewRows.get(candidate);
  const row = batchReviewRow(task, candidate);
  old.replaceWith(row);
  if (candidate === reading?.candidate) row.dataset.active = "";
  task.message = reviewCandidateSummary(task);
  renderVideoFiles();
  updateBatchReviewSelection();
}

async function previewBatchCandidate(view, explicit) {
  const { task, candidate, original } = view;
  const conversion = original ? "" : task.conversion;
  const result = candidate.result;
  readerText.textContent = "正在读取字幕…";
  const params = new URLSearchParams({ id: result.id, lang: task.language, batch: "1",
    videoDurationMs: String(task.videoDurationMs || 0) });
  if (!explicit) params.set("cacheOnly", "1");
  if (explicit && result.quotaLimited) params.set("retryQuota", "1");
  if (conversion) params.set("convert", conversion);
  const url = apiUrl("/api/preview?" + params);
  try {
    const headers = await sourceHeaders(url);
    if (view !== reading) return;
    const timeout = previewTimeout(result);
    let response = await fetchWithUiTimeout(url, timeout, { headers });
    if (view !== reading) return;
    if (response.status === 404) {
      await fetchSearchData(task.request, BATCH_SEARCH_TIMEOUT_MS);
      if (view !== reading) return;
      response = await fetchWithUiTimeout(url, timeout, { headers });
    }
    const resumed = await continueAvPreview(response, url, headers, () => view === reading && explicit);
    if (view !== reading) return;
    const data = resumed.data;
    if (["quota", "deferred"].includes(data.failureKind)) {
      view.original = false;
      result.quotaLimited = data.failureKind === "quota";
      result.deferred = true;
      candidate.selected = false;
      refreshReviewRow(task, candidate);
      throw Error(data.detail || "请手动验证后查看");
    }
    if (!original && data.contentHash && candidate.contentHash && data.contentHash !== candidate.contentHash) {
      candidate.blocked = "字幕正文已变化，请重新匹配";
      candidate.selected = false;
      refreshReviewRow(task, candidate);
      readerText.textContent = candidate.blocked;
      return;
    }
    if (original && !resumed.response.ok) {
      view.original = false;
      throw Error(data.detail || data.error || "原文预览失败");
    }
    if (!original && (result.deferred || data.invalidContent || data.excluded || data.tooSmall || data.batchIssue || data.saveRestriction)) {
      const duplicate = data.contentHash && (task.reviewSavedHashes?.includes(data.contentHash) ||
        task.candidates.some(other => other !== candidate && other.contentHash === data.contentHash));
      candidate.blocked = data.batchIssue || data.saveRestriction || (duplicate && "与本片其他候选内容相同")
        || ((data.tooSmall || data.excluded || data.invalidContent) && (data.detail || data.error || "字幕未通过校验"));
      if (!resumed.response.ok && !candidate.blocked) throw Error(data.detail || data.error || "预览失败");
      if (candidate.blocked) candidate.selected = false;
      else if (result.deferred) Object.assign(candidate, reviewCandidate({ ...result, deferred: false, quotaLimited: false }, data, task));
      refreshReviewRow(task, candidate);
      if (candidate.blocked) { readerText.textContent = candidate.blocked; return; }
    }
    if (!resumed.response.ok) throw Error(data.detail || data.error || "预览失败");
    readerText.textContent = data.text;
    readerText.scrollTop = 0;
    view.ready = true;
    syncReader();
  } catch (error) {
    if (view !== reading) return;
    readerText.textContent = String(error.message || error);
    readerRetry.textContent = result.deferred ? "验证并预览" : "重试";
    readerRetry.hidden = false;
  }
}

async function saveBatchReview() {
  if (state.batchSaving || state.batchSwitching || nodes.saveBatchReview.disabled) return;
  const videos = new Map(state.videoFiles.map((video) => [video.path, video]));
  leaveReader();
  state.batchSaving = true;
  nodes.batchReviewList.querySelectorAll("button, input").forEach((element) => { element.disabled = true; });
  updateBatchReviewSelection("正在保存");
  let savedCount = 0;
  let duplicateCount = 0;
  let failedCount = 0;
  let stopped = "";
  try {
    const output = await resolveBatchOutput(state.batchOutput || { mode: "video" });
    if (!output) {
      stopped = "未选择可用目录，未保存";
      return;
    }
    for (const task of state.batchTasks) {
      const selected = visibleBatchReviewCandidates(task).filter((candidate) => candidate.selected && !candidate.saved && !candidate.blocked && !candidate.result.deferred);
      const video = videos.get(task.videoPath);
      if (!video || !selected.length) continue;
      try {
        // 长队列会淘汰早期结果 ID。按原搜索重新登记候选，再使用同一份已勾选的字幕。
        const search = await fetchSearchData(task.request, BATCH_SEARCH_TIMEOUT_MS);
        const currentIds = new Set((search.results || []).map((result) => result.id));
        for (const candidate of selected) {
          try {
            if (!currentIds.has(candidate.result.id)) throw new Error("来源已不再返回这份字幕，请重新匹配");
            const saved = await saveBatchSubtitle(video, candidate.result, task.language, task.conversion, output, state, task.id, candidate.contentHash);
            if (!saved?.saved) throw new Error(saved?.error || "保存字幕失败");
            candidate.saved = true;
            rememberReviewSave(task, candidate.contentHash);
            candidate.duplicate = Boolean(saved.duplicate);
            if (saved.duplicate) duplicateCount++;
            candidate.selected = false;
            candidate.error = "";
            recordBatchSubtitle(video, saved, output);
            task.savedPath = saved.filePath || saved.fileName || "";
            savedCount += 1;
          } catch (error) {
            candidate.error = String(error.message || error);
            failedCount += 1;
            if (error.writeUnknown || error.retryAt || (output.mode !== "video" && !error.subtitleFailure)) {
              stopped = "已停止 · " + candidate.error;
              break;
            }
          }
          nodes.batchReviewProgress.textContent = `正在保存 · ${formatSavedCounts(savedCount, duplicateCount)} · 失败 ${failedCount} 份`;
        }
        const remaining = task.candidates.some(candidate => !candidate.saved && !candidate.blocked);
        task.status = remaining ? "ready" : "saved";
        task.message = remaining ? reviewCandidateSummary(task)
          : formatSavedCounts(task.candidates.filter(c => c.saved).length, task.candidates.filter(c => c.duplicate).length);
      } catch (error) {
        for (const candidate of selected) candidate.error = String(error.message || error);
        failedCount += selected.length;
      }
      if (stopped) break;
    }
  } finally {
    state.batchSaving = false;
    renderVideoFiles();
    renderBatchMatchState();
    renderBatchReview();
    updateBatchReviewSelection([formatSavedCounts(savedCount, duplicateCount), stopped || `失败 ${failedCount} 份`].join(" · "));
    nodes.closeBatchReview.focus();
  }
}

async function retryBatchMatch() {
  /*
   * ================================================================================
   * 步骤17：重试未成功任务
   * ================================================================================
   * 目标：
   * 1) 重置失败和无结果任务
   * 2) 保留已经保存或跳过的任务
   */
  logger.info("开始重试未成功任务...");
  if (state.batchSwitching) return;

  // 17.1 标记可重试任务
  let retryCount = 0;
  state.batchTasks.forEach((task) => {
    if (matchesResult(task) && (task.status === "failed" || task.status === "no-result")) {
      task.status = "pending";
      task.message = "等待重试";
      task.retryCount = Number(task.retryCount || 0) + 1;
      task.updatedAt = Date.now();
      retryCount += 1;
    }
  });
  if (retryCount) {
    state.batchStatus = "paused";
    renderBatchMatchState();
    await startOrResumeBatchMatch();
  }

  logger.info("重试未成功任务完成", retryCount);
}

function renderBatchRestoreButton() {
  const returnToLocal = !state.videoDirectoryId && state.storedLocalBatch;
  nodes.restoreBatchButton.hidden = !returnToLocal && !state.previousBatch;
  nodes.restoreBatchButton.disabled = state.batchSwitching || state.batchSaving;
  nodes.restoreBatchButton.textContent = returnToLocal ? "返回本地批次" : "恢复上一批";
  nodes.restoreBatchButton.title = returnToLocal ? "" : state.previousBatch?.label || "";
}

function renderBatchMatchState() {
  /*
   * ================================================================================
   * 步骤18：渲染批量匹配状态
   * ================================================================================
   * 目标：
   * 1) 显示总体进度和各类结果数量
   * 2) 同步开始、暂停和重试按钮
   */
  logger.info("开始渲染批量匹配状态...");

  // 18.1 没有视频时隐藏面板
  const reviewMode = nodes.batchMode.value === "review";
  const includeExisting = reviewMode && nodes.batchIncludeExisting.checked;
  const eligibleCount = includeExisting ? state.videoFiles.length : state.videoFiles.filter(eligible).length;
  nodes.batchPanel.hidden = state.videoFiles.length === 0 || state.singleVideoMode;
  document.querySelector("#useCloudLabel").hidden = !drive115UI.output;
  const next = selectedBatchOutput();
  const current = state.batchOutput && state.batchTasks.length ? state.batchOutput : null;
  const active = current && state.batchStatus !== "completed" ? current : next;
  const warning = state.repeatedName && state.matchVideoName ? ` · 多部视频名为「${state.repeatedName}」，同名字幕将按内容去重、编号` : "";
  nodes.cloudBatchNaming.hidden = false;
  nodes.cloudBatchNaming.textContent = "批量 → " + describeOutput(active) + (state.matchVideoName ? " · 按视频名" : " · 按字幕名") + (active.mode === "video" ? "" : warning);
  if (current && state.batchSourceSnapshot && (state.batchSourceSnapshot.source.startsWith("group:") ||
      state.batchSourceSnapshot.source !== sources.snapshot(batchSource).source)) {
    nodes.cloudBatchNaming.textContent += " · 本批来源 " + state.batchSourceSnapshot.name;
  }
  if (current && describeOutput(current) !== describeOutput(next)) {
    nodes.cloudBatchNaming.textContent += state.batchStatus === "completed"
      ? "。原批次仍存到 " + describeOutput(current) : "。新批次改用 " + describeOutput(next);
  }
  document.querySelector("#reviewOutput").textContent = "本批保存到 " + describeOutput(current || next) + ((current || next).mode === "video" ? "" : warning);
  document.querySelector(".batch-extra summary").textContent = resultFilter.value
    ? "筛选 · " + resultFilter.selectedOptions[0].textContent : "批量选项与筛选";
  nodes.batchIncludeLabel.hidden = !reviewMode;
  nodes.batchSaveCountLabel.hidden = reviewMode;
  const total = state.batchTasks.length;
  const counts = state.batchTasks.reduce((summary, task) => {
    summary[task.status] = (summary[task.status] || 0) + 1;
    return summary;
  }, {});
  const completed = Number(counts.saved || 0) + Number(counts["no-result"] || 0) + Number(counts.failed || 0) + Number(counts.skipped || 0) + Number(counts.ready || 0);

  // 18.2 更新进度条和文字
  const progress = nodes.batchProgress.querySelector("progress");
  const label = nodes.batchProgress.querySelector("span");
  progress.max = Math.max(total, 1);
  progress.value = Math.min(completed, progress.max);
  if (!total) {
    label.textContent = eligibleCount ? `待匹配 ${eligibleCount} 个视频` : "没有符合当前策略的视频";
  } else {
    const autoSaved = state.batchTasks.reduce((sum, task) => sum + (task.automaticSavedHashes?.length || 0), 0);
    const duplicates = state.batchTasks.reduce((sum, task) => sum + (task.duplicateCount || 0), 0);
    label.textContent = `完成 ${completed}/${total} · 待选择 ${counts.ready || 0} · 保存 ${counts.saved || 0}${autoSaved ? `（新增 ${autoSaved - duplicates} 份 · 已有 ${duplicates} 份）` : ""} · 无结果 ${counts["no-result"] || 0} · 失败 ${counts.failed || 0} · 跳过 ${counts.skipped || 0}`;
  }

  if (total) {
    const reasons = { empty: 0, filtered: 0, network: 0 };
    for (const task of state.batchTasks) if (task.status === "no-result") reasons[task.reason || "empty"]++;
    label.textContent += " · 未找到 " + reasons.empty + " · 被过滤 " + reasons.filtered + " · 来源异常 " + reasons.network;
  }
  // 18.3 同步按钮状态
  const running = state.batchStatus === "running";
  const locked = running || state.batchSaving || state.batchSwitching || Boolean(state.batchRunPromise);
  applyBatchSource.hidden = state.batchStatus !== "paused" || !state.batchSourceSnapshot ||
    state.batchSourceSnapshot.source === sources.snapshot(batchSource).source;
  applyBatchSource.disabled = locked;
  renderBatchRestoreButton();
  const retryable = state.batchTasks.filter(task => matchesResult(task) && ["failed", "no-result"].includes(task.status)).length;
  skipPolicy.disabled = locked;
  nodes.retryBatchButton.textContent = resultFilter.value ? "重试筛选项" : "重试";
  nodes.startBatchButton.disabled = locked || (state.batchStatus === "paused" ? !counts.pending : !eligibleCount);
  nodes.startBatchButton.title = state.batchStatus === "paused" && !counts.pending
    ? "当前范围没有待处理视频" : "";
  nodes.startBatchButton.textContent = state.batchStatus === "paused"
    ? (reviewMode ? "继续查找候选" : "继续自动保存")
    : (reviewMode ? "查找候选" : "自动保存");
  nodes.pauseBatchButton.disabled = !running;
  nodes.retryBatchButton.disabled = locked || retryable === 0 || state.batchTasks.some(task => task.status === "pending");
  nodes.namingPreset.disabled = locked;
  nodes.batchConcurrency.disabled = locked;
  nodes.language.disabled = locked;
  nodes.batchMode.disabled = locked;
  batchSource.disabled = nodes.batchMode.disabled;
  nodes.batchSaveCount.disabled = nodes.batchMode.disabled;
  nodes.batchIncludeExisting.disabled = nodes.batchMode.disabled;
  nodes.openBatchReview.hidden = !counts.ready;
  nodes.openBatchReview.disabled = locked;

  // 18.4 任务和进度变化后安排持久化
  scheduleBatchStateSave();

  logger.info("渲染批量匹配状态完成");
}

function clampNumber(value, min, max, fallback) {
  // 18.4 限制并发设置范围
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function addRecent(query) {
  // 2.4 保存最近搜索
  const list = getRecent().filter((item) => item !== query);
  list.unshift(query);
  localStorage.setItem("subtitle-finder-recent", JSON.stringify(list.slice(0, 8)));
  renderRecent();
}

function getRecent() {
  // 1.5 读取最近搜索
  try {
    const list = JSON.parse(localStorage.getItem("subtitle-finder-recent") || "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function renderRecent() {
  /*
   * ================================================================================
   * 步骤6：渲染最近搜索
   * ================================================================================
   * 目标：
   * 1) 显示最近搜索字段
   * 2) 点击后回填并搜索
   */
  logger.info("开始渲染最近搜索...");

  // 6.1 生成最近搜索按钮
  const list = getRecent();
  nodes.recentList.closest(".recent-block").hidden = !list.length;
  nodes.recentList.scrollTop = 0;
  nodes.recentList.innerHTML = list.length
    ? list.map((item) => `<button type="button" data-query="${escapeHtml(item)}" title="${escapeHtml(item)}">${escapeHtml(item)}</button>`).join("")
    : `<span class="muted">暂无</span>`;

  // 6.2 绑定回填搜索
  nodes.recentList.querySelectorAll("[data-query]").forEach((button) => {
    button.addEventListener("click", () => {
      if (!getActiveVideo()?.remote115) clearActiveVideoSelection();
      nodes.query.value = button.dataset.query || "";
      renderClearQueryButton();
      void searchSubtitles();
    });
  });

  logger.info("渲染最近搜索完成");
}

function setActiveRow(id) {
  // 4.4 高亮当前选择
  nodes.resultsBody.querySelectorAll("tr").forEach((row) => {
    row.classList.toggle("is-active", row.dataset.id === id);
  });
}

function clearPreview() {
  // 2.5 清空预览状态
  libraryTiming.hidden = true;
  libraryOffset.value = "0";
  state.selectedId = "";
  saveSyncedCopy.hidden = true;
  state.previewText = "";
  state.downloadUrl = "";
  state.downloadFileName = "";
  clearPreviewFeedback();
  closeMobilePreview();
  if (state.previewController) {
    state.previewController.abort();
    state.previewController = null;
  }
  nodes.previewMeta.textContent = "未选择字幕";
  nodes.previewText.textContent = "点击左侧结果查看字幕内容。";
  renderBatchDownloadState();
  renderSubtitleSyncState();
}

function scrollPreviewIntoView(behavior = "smooth") {
  /*
   * ================================================================================
   * 步骤7：定位预览区域
   * ================================================================================
   * 目标：
   * 1) 桌面端保留三栏布局，不打断用户视线
   * 2) 窄屏点击文件后自动进入预览区
   */
  logger.info("开始定位预览区域...");

  logger.info("定位预览区域完成");
}

function openMobilePreview() {
  /*
   * ================================================================================
   * 步骤8：打开移动端预览层
   * ================================================================================
   * 目标：
   * 1) 在手机上把预览直接铺到当前视口
   * 2) 保留页面滚动，让用户随时回到搜索栏修改条件
   */
  logger.info("开始打开移动端预览层...");

  if (!window.matchMedia("(max-width: 760px)").matches) {
    logger.info("打开移动端预览层完成: desktop");
    return;
  }

  document.body.classList.add("preview-open");
  logger.info("打开移动端预览层完成");
}

function closeMobilePreview() {
  /*
   * ================================================================================
   * 步骤9：关闭移动端预览层
   * ================================================================================
   * 目标：
   * 1) 释放当前预览占位
   * 2) 让用户回到结果列表继续点选
   */
  logger.info("开始关闭移动端预览层...");

  document.body.classList.remove("preview-open");
  logger.info("关闭移动端预览层完成");
}

function setStatus(text, tone) {
  // 2.6 更新状态徽标
  nodes.statusBadge.textContent = text;
  nodes.statusBadge.dataset.tone = tone;
}

function setDownloadButtonSaving(saving) {
  /*
   * ================================================================================
   * 步骤11：切换字幕保存中状态
   * ================================================================================
   * 目标：
   * 1) 保存期间阻止重复创建同一字幕文件
   * 2) 用按钮文案反馈当前点击已经被接收
   */
  logger.info("开始切换字幕保存中状态...");

  // 11.1 仅在当前可下载字幕上展示保存中，避免错误恢复失效按钮
  state.downloadSaving = Boolean(saving);
  renderBatchDownloadState();

  logger.info("切换字幕保存中状态完成", state.downloadSaving ? "saving" : "idle");
}

function showPreviewFeedback(message, tone = "ok", title = "") {
  /*
   * ================================================================================
   * 步骤12：显示预览操作反馈
   * ================================================================================
   * 目标：
   * 1) 在手机预览层内直接显示复制、保存进度和结果
   * 2) 成功时保留文件名，失败时显示可处理的原因
   */
  logger.info("开始显示预览操作反馈...");

  // 12.1 写入可读文本和完整名称提示，并显示实时通知区域
  const text = String(message || "").trim();
  nodes.previewFeedback.hidden = !text;
  nodes.previewFeedback.textContent = text;
  nodes.previewFeedback.dataset.tone = tone;
  nodes.previewFeedback.title = String(title || text);

  logger.info("显示预览操作反馈完成", tone);
}

function clearPreviewFeedback() {
  // 12.2 切换字幕或关闭预览时清空上一条保存结果
  nodes.previewFeedback.hidden = true;
  nodes.previewFeedback.textContent = "";
  nodes.previewFeedback.title = "";
  delete nodes.previewFeedback.dataset.tone;
}

function escapeHtml(value) {
  // 3.4 转义 HTML
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function getLastExtension(value) {
  // 6.6.5 读取下载文件最后一个扩展名
  const fileName = String(value || "").split(/[\\/]/).pop() || "";
  const index = fileName.lastIndexOf(".");
  return index > 0 ? fileName.slice(index) : "";
}

function formatBytes(bytes) {
  // 4.5 格式化字节数
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

const monitorPanel = document.querySelector("#monitorPanel");
const monitorToggle = document.querySelector("#monitorToggle");
const monitorRemove = document.querySelector("#monitorRemove");
const monitorCheck = document.querySelector("#monitorCheck");
const monitorStatus = document.querySelector("#monitorStatus");
const monitorChoose = document.querySelector("#monitorChoose");
const monitorCloud = document.querySelector("#monitorCloud");
const monitorInterval = document.querySelector("#monitorInterval");
const monitorApply = document.querySelector("#monitorApply");
let intervalRecord;
const monitorBridge = window.subtitleFinder;
let monitor, monitorTimer, monitorBusy = false, changedDuringCheck = false;
const monitorForeground = observeMonitorVisibility(document, monitorBridge?.platform === "android", visible => {
  if (!visible && monitorBridge?.platform === "android") clearTimeout(monitorTimer);
  if (visible) scheduleMonitor(monitor?.state.config.cloud ? undefined : 1500);
});

function describeMonitor(config) {
  const source = config.sourceSnapshot?.name || (config.local ? "仅本地库" : config.driveLibrary ? "仅 115 字幕库" : "综合搜索");
  const output = config.output.mode === "video" ? (config.cloud ? "115 视频同目录" : "视频同目录") : describeOutput(config.output);
  return `${config.cloud ? "115 " : ""}${config.label} → ${output} · ${source} · ${config.language}`;
}

function renderMonitor() {
  const record = monitor?.state;
  const items = record?.entries.filter(item => !item.absent) || [];
  const waiting = items.filter(item => ["waiting", "pending", "retry"].includes(item.status)).length;
  const unmatched = items.filter(item => item.status === "unmatched").length;
  const unknown = record?.entries.find(item => ["writing", "unknown"].includes(item.status));
  const active = record?.enabled;
  const toggle = document.querySelector('[aria-controls="monitoring"]');
  toggle.textContent = active ? "监测中" : record ? "已暂停" : "自动监测";
  toggle.classList.toggle("active", Boolean(active));
  document.querySelector("#monitorSummary").textContent = monitorBusy ? "检查中" : waiting ? `待处理 ${waiting}` : "";
  if (intervalRecord !== record || !monitorInterval.defaultValue) {
    intervalRecord = record;
    monitorInterval.min = record?.config.cloud ? "30" : "1";
    monitorInterval.value = monitorInterval.defaultValue = String(monitorMinutes(record?.config || {}, monitorBridge.platform));
  }
  monitorInterval.disabled = monitorApply.disabled = monitorBusy;
  monitorApply.hidden = !record || monitorInterval.value === monitorInterval.defaultValue;
  document.querySelector("#monitorInfo").textContent = record ? describeMonitor(record.config) : "";
  monitorStatus.textContent = record ? [
    record.lastScan && `${new Date(record.lastScan).toLocaleTimeString()} · 已保存 ${record.saved} · 未匹配 ${unmatched}`,
    unknown && !monitorBusy && `${unknown.name} 保存结果不明，请先核对，继续时跳过该项`,
    record.message,
  ].filter(Boolean).join(" · ") : "";
  const apply = document.querySelector("#applyMonitorSource");
  const selected = sources.snapshot(monitorSource);
  apply.hidden = !record || (selected.source === monitorSourceOf(record.config) &&
    (!record.config.sourceSnapshot || record.config.sourceSnapshot.name === selected.name));
  apply.disabled = monitorBusy;
  monitorToggle.hidden = monitorRemove.hidden = !record;
  monitorCheck.hidden = !active;
  monitorCheck.disabled = monitorChoose.disabled = monitorCloud.disabled = monitorRemove.disabled = monitorBusy;
  monitorToggle.disabled = monitorBusy && (!active || !monitor?.controller);
  monitorToggle.textContent = active ? "暂停" : "继续";
}

function monitorAvailable() {
  return !(monitorBridge.platform === "android" && !monitorForeground()) && !drive115UI.busy &&
    !state.searchController && !state.searchRankingController && !state.batchRunPromise && !state.batchSaving &&
    !state.batchSwitching && !state.downloadSaving && !["starting", "running"].includes(state.syncStatus);
}

function createMonitor(record) {
  const config = record.config;
  return new FolderMonitor(record, {
    available: monitorAvailable,
    persist: async value => {
      await monitorBridge.monitor("save", value);
      renderMonitor();
    },
    async scan(video, signal) {
      const files = config.cloud ? (await drive115UI.monitor(config, video, signal)).files :
        await monitorBridge.monitor("list", video);
      for (const file of files) {
        file.parentNames ??= file.relativePath.split("/").slice(0, -1).reverse().concat(config.label);
      }
      return resolveScanSubtitles(files).map(file => {
        return { ...file, hasExternalSubtitle: file.existingSubtitles.length > 0 };
      }).filter(file => !/(?:^|[._ -])(?:tmp|temp|partial|part(?=\.[^.]+$)|crdownload|downloading|download)(?:[._ -]|$)/i.test(file.name));
    },
    async search(video, signal) {
      Object.assign(video, analyzeMediaFile(video.name, { parentNames: video.parentNames }));
      const { language, conversion } = config;
      if (config.driveLibrary) {
        const status = await drive115UI.library();
        if (!status.count || status.accountId !== config.driveLibrary) throw new Error("请恢复监测使用的 115 字幕库账号");
      }
      const videoInfo = video.remote115 ? {} : await inspectVideoForSearch(video);
      if (signal.aborted) return null;
      if (!video.remote115 && hasMatchingEmbeddedSubtitle(video, language)) return { skip: true };
      const request = buildSearchRequest({ query: video.query || video.name, video, videoInfo,
        source: monitorSourceOf(config), language, limit: 40, batch: true, automatic: true, refresh: true });
      const data = await fetchSearchData(request, BATCH_SEARCH_TIMEOUT_MS, { signal });
      if (data.sourceStats?.length && data.sourceStats.every(s => s.status === "skipped")) {
        throw Error([...new Set(data.sourceStats.map(s => s.message))].join(" · ") || "没有可用来源");
      }
      const task = { monitor: true, language, conversion, videoDurationMs: getVideoDurationMs(video, videoInfo) };
      const checked = await validateBatchCandidates(data.results || [], task, { signal }, "single");
      const candidate = checked.candidates.find(item => !item.result.manualOnly);
      if (!candidate && (data.errors?.length || checked.readFailureCount)) throw new Error("来源暂时不可用，稍后重试");
      return candidate;
    },
    async save(video, candidate) {
      const saved = await saveBatchSubtitle(video, candidate.result, config.language, config.conversion, config.output, config, undefined, candidate.contentHash);
      if (saved?.saved) {
        if (video.remote115) recordCloudSave(video, saved);
        else {
          const listed = state.videoFiles.find(item => item.path === video.path);
          recordLocalSave(listed, saved, config.output.mode === "video" ? video : {});
        }
      }
      return saved;
    },
  });
}

function scheduleMonitor(delay) {
  clearTimeout(monitorTimer);
  if (!monitor?.state.enabled || (monitorBridge.platform === "android" && !monitorForeground())) return;
  if (monitorBusy) { changedDuringCheck = true; return; }
  const wait = monitorWait(monitor.state, monitorBridge.platform, Date.now(), delay);
  monitorTimer = setTimeout(() => void checkMonitor(), wait);
}

async function checkMonitor(manual = false) {
  if (!monitor?.state.enabled || monitorBusy) return;
  if (!monitorAvailable()) {
    monitorStatus.textContent = "等待手动任务结束或应用返回前台";
    scheduleMonitor(30000);
    return;
  }
  clearTimeout(monitorTimer);
  monitorBusy = true;
  changedDuringCheck = false;
  renderMonitor();
  try {
    const running = monitor.run(undefined, manual);
    renderMonitor();
    await running;
  } catch {
    monitor.pause();
    monitor.state.message = "无法保存监测进度，已停止，请检查本机空间";
  } finally {
    monitorBusy = false;
    renderMonitor();
    if (!monitor.state.enabled && monitor.state.message) showTool("monitoring");
    if (monitor.state.config.cloud && !monitor.state.enabled) void drive115UI.recovery.refresh();
    scheduleMonitor(!monitorAvailable() ? 30000 : changedDuringCheck ? 2000 : undefined);
  }
}

function monitorSourceOf(config) {
  return normalizeBatchSource(config.sourceSnapshot)?.source || (config.local ? "local" : config.driveLibrary ? "drive115" : "all");
}

async function selectMonitorSource(config) {
  const snapshot = sources.snapshot(monitorSource);
  const source = snapshot.source;
  config.local = source === "local";
  delete config.driveLibrary;
  if (source !== "all" && includesSource(source, "drive115")) {
    await driveLibraryReady;
    const status = await drive115UI.library().catch(() => null);
    if (!status?.count) throw Error("请先登录 115 并添加字幕库");
    config.driveLibrary = status.accountId;
  }
  if (!hasBatchSource(source, { automatic: true, cloudMonitor: config.cloud })) {
    throw Error("此组合没有适用于当前监测的来源");
  }
  config.sourceSnapshot = snapshot;
}

async function configureMonitor(folder) {
  showTool("monitoring");
  if (!folder || monitorBusy || !monitorBridge?.monitor) return;
  if (addicLanguageSelected()) {
    monitorStatus.textContent = "当前语言仅支持 Addic7ed 单独搜索，请先切换语言";
    return;
  }
  const output = outputMode.value === "fixed" ? { mode: "fixed", directory: fixedDirectory, label: fixedLabel } : { mode: "video" };
  if (outputMode.value === "ask" || (output.mode === "fixed" && !output.directory)) {
    monitorStatus.textContent = "自动监测不能每次询问，请先选择视频同目录或固定本地目录";
    return;
  }
  const language = nodes.language.value;
  const config = { ...folder, output, rules: state.scanExclusions, language, conversion: automaticConversionFor(language),
    namingPreset: state.namingPreset, matchVideoName: state.matchVideoName };
  try { await selectMonitorSource(config); }
  catch (error) { monitorStatus.textContent = error.message; return; }
  if (!monitorInterval.reportValidity()) return;
  config.intervalMinutes = monitorMinutes({ ...folder, intervalMinutes: monitorInterval.valueAsNumber }, monitorBridge.platform);
  const prompt = [describeMonitor(config), `每 ${config.intervalMinutes} 分钟复查`, monitor && "将替换现有监测及待处理清单。",
    "首次只登记已有视频。以后自动搜索并保存新增视频的字幕，重启后继续。",
    folder.cloud && output.mode === "video" && "将自动上传字幕到当前 115 账号的视频目录。",
    "开启监测？"].filter(Boolean).join("\n");
  if (!window.confirm(prompt) || monitorBusy) return;
  await setMonitor(monitorState(config));
}

async function setMonitor(record, rescheduleOnly = false) {
  clearTimeout(monitorTimer);
  monitorBusy = true;
  renderMonitor();
  try {
    await monitorBridge.monitor("save", record);
    monitor = record ? createMonitor(record) : null;
  } catch (error) {
    monitorBusy = false;
    renderMonitor();
    monitorStatus.textContent = error.message;
    scheduleMonitor();
    return;
  }
  monitorBusy = false;
  renderMonitor();
  if (rescheduleOnly) scheduleMonitor();
  else if (record?.enabled) await checkMonitor();
}

if (monitorBridge?.monitor) {
  monitorSource.onchange = renderMonitor;
  document.querySelector("#applyMonitorSource").onclick = async () => {
    if (!monitor || monitorBusy) return;
    const original = monitor;
    const config = { ...monitor.state.config };
    try {
      await selectMonitorSource(config);
      if (monitorBusy || monitor !== original || !confirm("保留清单和进度，之后使用 " + config.sourceSnapshot.name + " 检索？")) return;
      await setMonitor({ ...monitor.state, config }, true);
    } catch (error) { monitorStatus.textContent = error.message; }
  };
  monitorInterval.oninput = () => {
    monitorApply.hidden = !monitor || monitorInterval.value === monitorInterval.defaultValue;
  };
  monitorApply.onclick = () => {
    if (!monitor || monitorBusy || !monitorInterval.reportValidity()) return;
    const config = { ...monitor.state.config, intervalMinutes: monitorInterval.valueAsNumber };
    void setMonitor({ ...monitor.state, config }, true);
  };
  monitorChoose.onclick = async () => {
    try { await configureMonitor(await monitorBridge.monitor("choose")); }
    catch (error) { monitorStatus.textContent = error.message; }
  };
  monitorCloud.onclick = () => document.querySelector("#drive115Button").click();
  monitorRemove.onclick = () => {
    if (!monitorBusy && window.confirm("移除监测和待处理清单？已保存的文件会保留。")) void setMonitor(null);
  };
  monitorCheck.onclick = () => void checkMonitor(true);
  monitorToggle.onclick = async () => {
    if (monitor.state.enabled) {
      monitor.pause();
      if (!monitorBusy) await setMonitor(monitor.state);
      else renderMonitor();
      return;
    }
    const record = JSON.parse(JSON.stringify(monitor.state));
    const unknown = record.entries.filter(item => ["unknown", "writing"].includes(item.status));
    if (unknown.length && !window.confirm("请先核对保存结果。继续将跳过以下视频，不会重新上传。\n" + unknown.map(item => item.name).join("\n"))) return;
    for (const item of unknown) item.status = "verified";
    record.enabled = true;
    await setMonitor(record);
  };
  void Promise.all([settingsReadyPromise, driveLibraryReady]).then(async () => {
    const record = await monitorBridge.monitor("load");
    if (record) {
      if (!state.hasSourceChoices) sources.restoreLegacyMonitor(monitorSourceOf(record.config));
      if (record.entries.some(item => ["unknown", "writing"].includes(item.status))) record.enabled = false;
      monitor = createMonitor(record);
    }
    monitorPanel.hidden = false;
    renderMonitor();
    monitorBridge.onMonitorChange?.(() => scheduleMonitor(1000));
    scheduleMonitor(record?.config.cloud ? undefined : 1000);
  }).catch(error => {
    monitorPanel.hidden = false;
    monitorStatus.textContent = "恢复监测失败 · " + error.message;
  });
} else document.querySelector("#drive115Monitor").hidden = true;
