const { apiGet, apiPost } = SongloftPlugin;
const ui = require("./settings-ui.js");

/** Default custom-playlist name when the field is empty (keep in sync with LOVED_PLAYLIST_NAME). */
const DEFAULT_LOVED_PLAYLIST_NAME = "Loved Tracks";

function $(id) { return document.getElementById(id); }

function accountLabel(id) {
  return id === "listenbrainz" ? "ListenBrainz" : "Last.fm";
}

function lovedPreferredLabel() {
  const id = $("lovedPreferredAccount") ? $("lovedPreferredAccount").value : "lastfm";
  return accountLabel(id);
}

function statsPreferredLabel() {
  const id = $("statsPreferredAccount") ? $("statsPreferredAccount").value : "lastfm";
  return accountLabel(id);
}

function writebackTargetsLabel() {
  const parts = [];
  if ($("writebackTargetLastfm") ? $("writebackTargetLastfm").checked : true) parts.push("Last.fm");
  if ($("writebackTargetListenbrainz") && $("writebackTargetListenbrainz").checked) {
    parts.push("ListenBrainz");
  }
  return parts.length ? parts.join("、") : "已勾选账号";
}

function stripSecrets(raw) {
  return ui.stripSecrets ? ui.stripSecrets(raw) : String(raw ?? "");
}

let toastTimer = null;

function setFlash(text, cls) {
  const el = $("flash");
  if (!el) return;
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  const msg = text ? stripSecrets(String(text)) : "";
  if (!msg) {
    el.classList.remove("show");
    el.textContent = "";
    el.className = "toast";
    return;
  }
  el.className = "toast show" + (cls && cls !== "muted" ? " " + cls : "");
  el.textContent = msg;
  // Only keep progress toasts sticky — do not match success copy like「正在播放测试…」.
  const sticky = /正在同步|进行中|等待网页允许/.test(msg);
  if (sticky) return;
  const ms = cls === "err" ? 4500 : cls === "warn" ? 4000 : 3200;
  toastTimer = setTimeout(() => {
    el.classList.remove("show");
    toastTimer = null;
  }, ms);
}

function pathLabel(path) {
  return ui.pathLabel ? ui.pathLabel(path) : (path || "");
}

function sourceLabel(source) {
  return ui.sourceLabel ? ui.sourceLabel(source) : (source || "");
}

function formatDateTime(ts, withSeconds) {
  return ui.formatDateTime ? ui.formatDateTime(ts, withSeconds) : String(ts ?? "—");
}

function friendlyLogMessage(msg) {
  return ui.friendlyLogMessage ? ui.friendlyLogMessage(msg) : String(msg || "");
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const recentView = { mode: "preview", records: [], recordRetry: {}, retryMeta: null };
const PREVIEW_COUNT = 5;

function renderScrobbles(records) {
  const box = $("scrobbleList");
  if (!box) return;
  if (Array.isArray(records)) recentView.records = records.slice().reverse();
  const all = recentView.records;
  if (!all.length) {
    box.innerHTML = '<div class="scrobble-empty">暂无记录。听几首歌或在「诊断」里测试后会出现在这里。</div>';
    return;
  }

  const list = ui.selectRecentRecords
    ? ui.selectRecentRecords(all, recentView.mode, PREVIEW_COUNT)
    : (recentView.mode === "failed" ? all.filter((r) => !r.ok) : recentView.mode === "preview" ? all.slice(0, PREVIEW_COUNT) : all);

  if (!list.length) {
    box.innerHTML = '<div class="scrobble-empty">没有符合条件的记录。</div>';
  } else {
    const retryMap = recentView.recordRetry || {};
    box.innerHTML = list.map((r) => {
      const ok = !!r.ok;
      const rowKey = r.id || ("legacy:" + r.ts + "|" + r.title + "|" + r.artist);
      const retrySt = retryMap[rowKey] || retryMap[r.id] || null;
      const rawReason = r.reason ? stripSecrets(String(r.reason)) : "";
      const isSkip =
        !ok &&
        (/^未勾选|^未记录：/.test(rawReason) ||
          rawReason === "未勾选记录本地音乐" ||
          rawReason === "未勾选记录网络音乐" ||
          rawReason === "未勾选该播放方式");
      const badge = ok
        ? '<span class="badge ok">成功</span>'
        : isSkip
          ? '<span class="badge warn">跳过</span>'
          : '<span class="badge err">失败</span>';
      const titleText = ui.formatRecentTitle ? ui.formatRecentTitle(r) : ((r.artist || r.title) ? ((r.artist || "未知艺人") + " — " + (r.title || "未知曲名")) : (pathLabel(r.path) || "记录"));
      const title = "<strong>" + escapeHtml(titleText) + "</strong>";
      const meta = escapeHtml(ui.formatRecentMeta ? ui.formatRecentMeta(r) : formatDateTime(r.ts, true));
      const friendly = rawReason ? friendlyLogMessage(rawReason) : "";
      const showRaw = !ok && !isSkip && rawReason && friendly && friendly !== rawReason;
      const reason = !ok && friendly
        ? '<div class="reason' + (isSkip ? " skip" : "") + '">' + escapeHtml(friendly) +
          (showRaw
            ? '<details class="raw"><summary>查看详情</summary><pre>' + escapeHtml(rawReason) + "</pre></details>"
            : "") +
          "</div>"
        : "";
      const showRetry = retrySt && retrySt.canRetry && !isSkip && (!ok || (retrySt.pending && retrySt.pending.length));
      const retryBtn = showRetry
          ? '<button type="button" class="secondary btn-retry" data-retry-key="' +
            escapeHtml(rowKey) +
            '">重试</button>'
          : "";
      const retryHint =
        retrySt && retrySt.hint && (showRetry || (!ok && !isSkip))
          ? '<span class="retry-hint">' + escapeHtml(retrySt.hint) + "</span>"
          : "";
      return (
        '<div class="scrobble-row' + (ok ? "" : isSkip ? " is-skip" : " is-fail") + '">' +
          "<div>" + title + '<div class="meta">' + meta + "</div></div>" +
          '<div class="row-actions">' + badge + retryBtn + retryHint + "</div>" +
          reason +
        "</div>"
      );
    }).join("");
    box.querySelectorAll(".btn-retry").forEach((btn) => {
      btn.onclick = () => {
        const key = btn.getAttribute("data-retry-key");
        if (!key) return;
        apiPost("/api/scrobbles/retry", { key: key, id: key })
          .then((res) => {
            if (!res.ok) throw new Error(res.error || "补推失败");
            return Promise.all([
              loadScrobbles().catch(() => {}),
              loadLog().catch(() => {}),
            ]).then(() => res);
          })
          .then((res) => {
            if (res.success) setFlash("补推成功", "ok");
            else setFlash("仍未成功：" + friendlyLogMessage(res.reason || "请稍后再试"), "warn");
          })
          .catch((e) => {
            Promise.all([
              loadScrobbles().catch(() => {}),
              loadLog().catch(() => {}),
            ]).finally(() => {
              setFlash("补推失败: " + friendlyLogMessage(e.message), "err");
            });
          });
      };
    });
  }

  syncRecentToolbar();
}

function syncRecentToolbar() {
  const preview = $("btnRecentPreview");
  const allBtn = $("btnRecentAll");
  const failBtn = $("btnRecentFailed");
  const retryAll = $("btnRetryAllScrobbles");
  if (preview) preview.setAttribute("aria-pressed", recentView.mode === "preview" ? "true" : "false");
  if (allBtn) allBtn.setAttribute("aria-pressed", recentView.mode === "all" ? "true" : "false");
  if (failBtn) failBtn.setAttribute("aria-pressed", recentView.mode === "failed" ? "true" : "false");
  const n = recentView.retryMeta && recentView.retryMeta.retryAllCount;
  if (retryAll) {
    if (n > 0) {
      retryAll.classList.remove("hidden");
      retryAll.textContent = "全部补推（" + n + "）";
    } else {
      retryAll.classList.add("hidden");
    }
  }
}

function updateLoveCurrent(lastPlay) {
  const el = $("loveCurrent");
  if (!el) return;
  if (lastPlay && lastPlay.artist && lastPlay.title) {
    const when = lastPlay.atMs ? (" · " + formatDateTime(lastPlay.atMs, true)) : "";
    const src = lastPlay.source ? (" · " + sourceLabel(lastPlay.source)) : "";
    el.textContent = "当前曲：" + lastPlay.artist + " — " + lastPlay.title + when + src;
  } else {
    el.textContent = "当前曲：还没有播放记录。先听一首，或下面手动填。";
  }
}

async function doLove(kind, opts) {
  const options = opts || {};
  const body = {};
  if (options.artist) body.artist = options.artist;
  if (options.title) body.title = options.title;
  const pathApi = kind === "love" ? "/api/love" : "/api/unlove";
  const res = await apiPost(pathApi, body);
  if (!res.ok) throw new Error(res.error || "failed");
  return res;
}

const dirty = { scrobble: false, loved: false, writeback: false, stats: false };
const savedSnap = { scrobble: null, loved: null, writeback: null, stats: null };
let lastWritebackSettings = null;
let lastStatus = null;

let librarySourceDraft = [];
let librarySourceDetecting = false;
let librarySourceHasList = false;
let librarySourceSavedActive = false;
let legacyContentHint = { local: true, network: true };
let librarySourceIconMap = {};
let librarySourceDialogBaseline = null;

const LIBRARY_LOCAL_SOURCE_ID = "local";
const LIBRARY_UNTAGGED_NETWORK_ID = "@untagged-network";

function cloneLibrarySources(list) {
  return (list || []).map(function (s) {
    return {
      id: s.id,
      enabled: !!s.enabled,
      label: s.label,
      count: s.count,
      pluginMissing: !!s.pluginMissing,
      isNew: !!s.isNew,
    };
  });
}

function serializeLibrarySourcesForApi(list) {
  return cloneLibrarySources(list).map(function (s) {
    const row = {
      id: s.id,
      enabled: s.enabled,
    };
    if (s.label) row.label = s.label;
    if (typeof s.count === "number") row.count = s.count;
    if (s.pluginMissing) row.pluginMissing = true;
    if (s.isNew) row.isNew = true;
    return row;
  });
}

function librarySourcesSignature(list) {
  return JSON.stringify(
    (list || []).map(function (s) {
      return { id: s.id, enabled: !!s.enabled, isNew: !!s.isNew };
    })
  );
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function loadLibrarySourceIcons() {
  try {
    const res = await apiGet("/api/library-sources/icons");
    if (res && res.ok === true && res.icons && typeof res.icons === "object") {
      librarySourceIconMap = res.icons;
    }
  } catch (_) {
    /* 图标可选，失败不打扰用户 */
  }
}

function librarySourceDisplayLabel(src) {
  return src.label || src.id;
}

function librarySourceIconTooltip(src) {
  const name = librarySourceDisplayLabel(src);
  return typeof src.count === "number" ? name + " · " + src.count + " 首" : name;
}

function librarySourceFallbackLetter(label) {
  const t = String(label || "?").trim();
  return t ? t.charAt(0).toUpperCase() : "?";
}

function createLibrarySourceIconNode(src) {
  const wrap = document.createElement("span");
  wrap.className = "source-icon-wrap";
  const id = src.id;
  const label = librarySourceDisplayLabel(src);

  const setFallback = function () {
    const fb = document.createElement("span");
    fb.className = "source-icon-fallback";
    fb.textContent = librarySourceFallbackLetter(label);
    wrap.replaceChildren(fb);
  };

  if (id === LIBRARY_LOCAL_SOURCE_ID) {
    wrap.innerHTML =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true"><path fill="#D99A12" d="M4.25 7.85h3.85l1.55 2.05H19.6v1.45H4.25V7.85z"/><path fill="#F6C343" d="M3.75 11.35h16.5c.41 0 .75.34.75.75v8.15c0 .97-.78 1.75-1.75 1.75H4.75c-.97 0-1.75-.78-1.75-1.75v-8.15c0-.41.34-.75.75-.75z"/><path fill="#3A2A12" d="M9.82 19.91Q9.82 19.58 9.95 19.29Q10.09 19 10.32 18.8Q10.56 18.59 10.86 18.47Q11.17 18.34 11.51 18.34Q11.78 18.34 11.99 18.41V12.45H12.59V12.61Q12.59 12.75 12.64 12.86Q12.69 12.97 12.81 13.1Q12.93 13.22 13.12 13.36Q13.31 13.51 13.61 13.71Q13.89 13.91 14.08 14.1Q14.27 14.29 14.38 14.49Q14.49 14.7 14.54 14.92Q14.58 15.14 14.58 15.4Q14.58 15.74 14.49 16.04Q14.4 16.34 14.24 16.62L13.78 16.47Q13.84 16.25 13.87 16.07Q13.89 15.89 13.89 15.7Q13.89 15.49 13.86 15.31Q13.82 15.14 13.74 14.98Q13.65 14.83 13.5 14.68Q13.35 14.54 13.12 14.37Q12.94 14.24 12.81 14.16Q12.68 14.08 12.59 13.99V19.2Q12.59 19.57 12.48 19.91Q12.37 20.24 12.16 20.5Q11.95 20.75 11.66 20.9Q11.37 21.05 11.03 21.05Q10.44 21.05 10.13 20.74Q9.82 20.44 9.82 19.91Z"/></svg>';
  } else if (id === LIBRARY_UNTAGGED_NETWORK_ID) {
    wrap.innerHTML =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>';
  } else {
    const iconFile = librarySourceIconMap[id];
    if (iconFile) {
      const img = document.createElement("img");
      img.src =
        "../" + encodeURIComponent(id) + "/static/" + encodeURIComponent(iconFile);
      img.alt = "";
      img.width = 22;
      img.height = 22;
      img.decoding = "async";
      img.addEventListener("error", setFallback);
      wrap.appendChild(img);
    } else {
      setFallback();
    }
  }
  return wrap;
}

function isLibrarySourceDialogOpen() {
  const d = $("dialogLibrarySources");
  return !!(d && d.open);
}

function updateLibrarySourceDialogActions() {
  const connected = connectionState((lastStatus && lastStatus.status) || {}) === "connected";
  const busy = librarySourceDetecting;
  ["btnLibrarySourcesSelectAll", "btnLibrarySourcesSelectNone", "btnLibrarySourcesSave"].forEach(function (id) {
    const b = $(id);
    if (b) b.disabled = !connected || busy;
  });
  const closeBtn = $("btnLibrarySourcesClose");
  if (closeBtn) closeBtn.disabled = busy;
}

function librarySourceSummaryHasSavedList() {
  return librarySourceHasList && librarySourceDraft.length > 0;
}

function renderLibrarySourceSummary() {
  const loadingEl = $("sourceSummaryLoading");
  const summaryEl = $("sourceSummary");
  const strip = $("sourceIconStrip");
  const noneEl = $("sourceNoneEnabled");
  const editBtn = $("btnEditSources");
  const busy =
    $("section-scrobble-filter") &&
    $("section-scrobble-filter").getAttribute("aria-busy") === "true";
  const showList = librarySourceSummaryHasSavedList();

  if (!strip) return;

  if (busy) {
    if (loadingEl) loadingEl.classList.remove("hidden");
    if (summaryEl) summaryEl.classList.add("hidden");
    if (noneEl) noneEl.classList.add("hidden");
    if (editBtn) editBtn.classList.add("hidden");
    return;
  }
  if (loadingEl) loadingEl.classList.add("hidden");

  if (editBtn) editBtn.classList.toggle("hidden", !showList);

  let enabled;
  if (showList) {
    enabled = librarySourceDraft.filter(function (s) {
      return s.enabled;
    });
  } else if (legacyContentHint.local) {
    enabled = [{ id: LIBRARY_LOCAL_SOURCE_ID, label: "本地", enabled: true }];
  } else {
    enabled = [];
  }

  if (summaryEl) summaryEl.classList.remove("hidden");

  if (enabled.length === 0) {
    strip.replaceChildren();
    if (noneEl) noneEl.classList.remove("hidden");
    return;
  }
  if (noneEl) noneEl.classList.add("hidden");

  strip.replaceChildren();
  enabled.forEach(function (src) {
    const item = document.createElement("span");
    item.setAttribute("role", "listitem");
    item.title = librarySourceIconTooltip(src);
    item.appendChild(createLibrarySourceIconNode(src));
    const a11y = document.createElement("span");
    a11y.className = "visually-hidden";
    a11y.textContent = librarySourceIconTooltip(src);
    item.appendChild(a11y);
    strip.appendChild(item);
  });
}

function renderLibrarySourceList() {
  const wrap = $("sourceList");
  if (!wrap) return;
  wrap.innerHTML = "";
  const connected = connectionState((lastStatus && lastStatus.status) || {}) === "connected";
  librarySourceDraft.forEach(function (src, index) {
    const row = document.createElement("label");
    row.className = "source-item";
    const inputId = "lib-src-" + src.id;
    let idLine = "";
    if (src.id !== LIBRARY_LOCAL_SOURCE_ID) {
      idLine = src.id;
      if (src.pluginMissing) idLine += " · 插件未安装";
    }
    const newMark = src.isNew ? '<span class="label-new">新</span>' : "";
    const label = librarySourceDisplayLabel(src);
    const count = typeof src.count === "number" ? src.count + " 首" : "";

    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.id = inputId;
    cb.checked = !!src.enabled;
    cb.disabled = !connected;

    const iconCell = document.createElement("span");
    iconCell.setAttribute("aria-hidden", "true");
    iconCell.appendChild(createLibrarySourceIconNode(src));

    const main = document.createElement("div");
    main.className = "source-item-main";
    main.innerHTML =
      '<div class="source-item-name">' +
      escapeHtml(label) +
      newMark +
      "</div>" +
      (idLine ? '<div class="source-item-id">' + escapeHtml(idLine) + "</div>" : "");

    const countEl = document.createElement("span");
    countEl.className = "source-item-count";
    countEl.textContent = count;

    row.appendChild(cb);
    row.appendChild(iconCell);
    row.appendChild(main);
    row.appendChild(countEl);

    cb.addEventListener("change", function () {
      librarySourceDraft[index].enabled = cb.checked;
      if (!isLibrarySourceDialogOpen()) {
        markDirty("scrobble");
        updateScrobbleFilterEmptyHint();
      }
      renderLibrarySourceSummary();
    });
    wrap.appendChild(row);
  });
}

function openLibrarySourceDialog() {
  const d = $("dialogLibrarySources");
  if (!d) return;
  librarySourceDialogBaseline = cloneLibrarySources(librarySourceDraft);
  setDialogDetectMessage("");
  renderLibrarySourceList();
  renderRedetectButton();
  updateLibrarySourceDialogActions();
  d.showModal();
}

function focusLibrarySourceEditButton() {
  const btn = $("btnEditSources");
  if (btn && typeof btn.focus === "function") btn.focus();
}

function discardLibrarySourceDialog() {
  if (librarySourceDetecting) return;
  if (librarySourceDialogBaseline) {
    librarySourceDraft = cloneLibrarySources(librarySourceDialogBaseline);
    librarySourceDialogBaseline = null;
  }
  const d = $("dialogLibrarySources");
  if (d && d.open) d.close();
  renderLibrarySourceSummary();
  focusLibrarySourceEditButton();
}

function saveLibrarySourceDialog() {
  const connected = connectionState((lastStatus && lastStatus.status) || {}) === "connected";
  if (!connected) {
    discardLibrarySourceDialog();
    return;
  }
  librarySourceDialogBaseline = null;
  const d = $("dialogLibrarySources");
  if (d && d.open) d.close();
  markDirty("scrobble");
  updateScrobbleFilterEmptyHint();
  renderLibrarySourceSummary();
  focusLibrarySourceEditButton();
}

function renderDetectButton() {
  const btn = $("btnDetectSources");
  if (!btn) return;
  const showExternal =
    !librarySourceHasList || librarySourceDraft.length === 0;
  btn.classList.toggle("hidden", !showExternal);
  let label;
  if (librarySourceDetecting && showExternal) {
    label = "正在检测…";
    btn.disabled = true;
  } else if (!showExternal) {
    label = "检测曲库来源";
    btn.disabled = false;
  } else {
    label = "检测曲库来源";
    btn.disabled = false;
  }
  btn.setAttribute("aria-label", label);
  btn.setAttribute("title", label);
  const hiddenLabel = btn.querySelector(".visually-hidden");
  if (hiddenLabel) hiddenLabel.textContent = label;
}

function renderRedetectButton() {
  const btn = $("btnRedetectSources");
  if (!btn) return;
  const label = librarySourceDetecting ? "正在检测…" : "再次检测";
  btn.disabled = librarySourceDetecting;
  btn.setAttribute("aria-label", label);
  btn.setAttribute("title", label);
  const hiddenLabel = btn.querySelector(".visually-hidden");
  if (hiddenLabel) hiddenLabel.textContent = label;
}

function setDetectMessage(msg) {
  const el = $("detectResult");
  if (!el) return;
  el.textContent = msg || "";
  el.classList.toggle("hidden", !msg);
}

function setDialogDetectMessage(msg) {
  const el = $("dialogDetectResult");
  if (!el) return;
  el.textContent = msg || "";
}

function syncLibrarySourceBaselineAfterDialogDetect() {
  if (!librarySourceDialogBaseline) return;
  const baselineById = new Map();
  librarySourceDialogBaseline.forEach(function (s) {
    baselineById.set(s.id, s);
  });
  librarySourceDialogBaseline = librarySourceDraft.map(function (draftRow) {
    const baseRow = baselineById.get(draftRow.id);
    if (baseRow) {
      return {
        id: draftRow.id,
        enabled: !!baseRow.enabled,
        label: draftRow.label,
        count: draftRow.count,
        pluginMissing: !!draftRow.pluginMissing,
        isNew: !!draftRow.isNew,
      };
    }
    return {
      id: draftRow.id,
      enabled: !!draftRow.enabled,
      label: draftRow.label,
      count: draftRow.count,
      pluginMissing: !!draftRow.pluginMissing,
      isNew: !!draftRow.isNew,
    };
  });
}

function detectResultMessageFromResponse(res) {
  if (res.isFirst) {
    return "找到 " + res.total + " 个来源。";
  }
  if (res.newCount > 0) {
    return (
      "新增 " +
      res.newCount +
      " 个来源，默认不记录。勾选改动要保存后才生效。"
    );
  }
  return "没有新来源。已有勾选没有改。";
}

function updateLibrarySourceVisibility() {
  const showList = librarySourceSummaryHasSavedList();
  if (!showList && $("sourceList")) $("sourceList").innerHTML = "";
  renderLibrarySourceSummary();
  if (showList && isLibrarySourceDialogOpen()) {
    renderLibrarySourceList();
    updateLibrarySourceDialogActions();
  }
  renderDetectButton();
}

async function runLibrarySourceDetect() {
  if (librarySourceDetecting) return;
  const inDialog = isLibrarySourceDialogOpen();
  librarySourceDetecting = true;
  renderDetectButton();
  renderRedetectButton();
  updateLibrarySourceDialogActions();
  const snapshot = cloneLibrarySources(librarySourceDraft);
  const prevSig = librarySourcesSignature(snapshot);
  try {
    const res = await apiPost("/api/library-sources/detect", {
      librarySources: serializeLibrarySourcesForApi(snapshot),
    });
    if (!res.ok) throw new Error(res.error || "检测失败");
    librarySourceDraft = cloneLibrarySources(res.librarySources || []);
    librarySourceHasList = librarySourceDraft.length > 0;
    await loadLibrarySourceIcons();
    const msg = detectResultMessageFromResponse(res);
    if (inDialog) {
      setDialogDetectMessage(msg);
      setDetectMessage("");
      syncLibrarySourceBaselineAfterDialogDetect();
      renderLibrarySourceList();
    } else {
      setDetectMessage(msg);
    }
    const nextSig = librarySourcesSignature(librarySourceDraft);
    if (prevSig !== nextSig) {
      markDirty("scrobble");
    }
  } catch (_) {
    const failMsg = "检测失败，名单没有改。";
    if (inDialog) setDialogDetectMessage(failMsg);
    else setDetectMessage(failMsg);
  } finally {
    librarySourceDetecting = false;
    updateLibrarySourceVisibility();
    updateScrobbleFilterEmptyHint();
    renderDetectButton();
    renderRedetectButton();
    updateLibrarySourceDialogActions();
  }
}

function setSaveState(id, kind, text) {
  const el = $(id);
  if (!el) return;
  el.className = "save-state" + (kind ? " " + kind : " muted");
  el.textContent = text || "";
}

function scrobbleSnapshotFromForm() {
  const targets = [];
  if ($("targetLastfm") ? $("targetLastfm").checked : true) targets.push("lastfm");
  if ($("targetListenbrainz") && $("targetListenbrainz").checked) targets.push("listenbrainz");
  return {
    enabled: $("enabled") ? $("enabled").checked : true,
    librarySources: librarySourcesSignature(librarySourceDraft),
    skipNetworkVideo: $("skipNetworkVideo") ? $("skipNetworkVideo").checked : true,
    sources: [
      $("scrobbleSourceMiot") && $("scrobbleSourceMiot").checked ? "miot" : null,
      $("scrobbleSourceSongloft") && $("scrobbleSourceSongloft").checked ? "songloft-player" : null,
    ].filter(Boolean).join(","),
    targets: targets.join(","),
    minDurationSec: Number($("minDurationSec") ? $("minDurationSec").value : 30),
    delayPercent: Number($("delayPercent") ? $("delayPercent").value : 50),
    delayMaxSec: Number($("delayMaxSec") ? $("delayMaxSec").value : 240),
  };
}

function scrobbleSnapshotFromSettings(settings) {
  const src = settings || {};
  const sources = Array.isArray(src.scrobbleSources)
    ? src.scrobbleSources
    : ["miot", "songloft-player"];
  const targets = Array.isArray(src.scrobbleTargets) ? src.scrobbleTargets : ["lastfm"];
  const libList = Array.isArray(src.librarySources) ? src.librarySources : [];
  return {
    enabled: src.enabled !== false,
    librarySources: librarySourcesSignature(libList),
    skipNetworkVideo: src.skipNetworkVideo !== false,
    sources: sources.filter(Boolean).join(","),
    targets: targets.filter(Boolean).join(","),
    minDurationSec: src.minDurationSec ?? 30,
    delayPercent: src.delayPercent ?? 50,
    delayMaxSec: src.delayMaxSec ?? 240,
  };
}

function lovedSnapshotFromForm() {
  const raw = $("lovedPlaylistName") ? $("lovedPlaylistName").value.trim() : "";
  const hoursRaw = $("lovedScheduleIntervalHours") ? $("lovedScheduleIntervalHours").value : "24";
  const hours = Number(hoursRaw);
  return {
    target: lovedSyncTargetValue(),
    name: raw || DEFAULT_LOVED_PLAYLIST_NAME,
    scheduleEnabled: $("lovedScheduleEnabled") ? $("lovedScheduleEnabled").checked : false,
    intervalHours: hours === 6 || hours === 12 || hours === 24 ? hours : 24,
    sourceMode: $("lovedSourceMode") ? $("lovedSourceMode").value : "single",
    preferred: $("lovedPreferredAccount") ? $("lovedPreferredAccount").value : "lastfm",
  };
}

function lovedSnapshotFromSettings(settings) {
  const src = settings || {};
  const hours = src.lovedScheduleIntervalHours;
  return {
    target: src.lovedSyncTarget === "playlist" ? "playlist" : "favorites",
    name: (src.lovedPlaylistName || DEFAULT_LOVED_PLAYLIST_NAME).trim() || DEFAULT_LOVED_PLAYLIST_NAME,
    scheduleEnabled: !!src.lovedScheduleEnabled,
    intervalHours: hours === 6 || hours === 12 || hours === 24 ? hours : 24,
    sourceMode: src.lovedSourceMode === "fallback" ? "fallback" : "single",
    preferred: src.lovedPreferredAccount === "listenbrainz" ? "listenbrainz" : "lastfm",
  };
}

function writebackSnapshotFromForm() {
  return {
    enabled: $("lovedWritebackEnabled") ? $("lovedWritebackEnabled").checked : false,
    lastfmEnabled: $("writebackTargetLastfm") ? $("writebackTargetLastfm").checked : true,
    lbEnabled: $("writebackTargetListenbrainz") ? $("writebackTargetListenbrainz").checked : false,
  };
}

function writebackSnapshotFromSettings(settings) {
  return {
    enabled: !!(settings && settings.lovedWritebackEnabled),
    lastfmEnabled: !(settings && settings.lastfmWritebackEnabled === false),
    lbEnabled: !!(settings && settings.listenbrainzWritebackEnabled),
  };
}

function statsSnapshotFromForm() {
  return {
    hardCap: Number($("statsSyncHardCap") ? $("statsSyncHardCap").value : 500),
    scheduleEnabled: $("statsScheduleEnabled") ? $("statsScheduleEnabled").checked : false,
    sourceMode: $("statsSourceMode") ? $("statsSourceMode").value : "single",
    preferred: $("statsPreferredAccount") ? $("statsPreferredAccount").value : "lastfm",
  };
}

function statsSnapshotFromSettings(settings) {
  const src = settings || {};
  return {
    hardCap: Number(src.statsSyncHardCap ?? src.hardCap ?? 500),
    scheduleEnabled: !!(src.statsScheduleEnabled),
    sourceMode: src.statsSourceMode === "fallback" ? "fallback" : "single",
    preferred: src.statsPreferredAccount === "listenbrainz" ? "listenbrainz" : "lastfm",
  };
}

function sameSnap(a, b) {
  return ui.sameSnapshot ? ui.sameSnapshot(a, b) : JSON.stringify(a) === JSON.stringify(b);
}

function markDirty(section) {
  if (!savedSnap[section]) return;
  const form =
    section === "scrobble" ? scrobbleSnapshotFromForm()
    : section === "loved" ? lovedSnapshotFromForm()
    : section === "writeback" ? writebackSnapshotFromForm()
    : statsSnapshotFromForm();
  dirty[section] = !sameSnap(form, savedSnap[section]);
  const stateId = {
    scrobble: "scrobbleSaveState",
    loved: "lovedSaveState",
    writeback: "writebackSaveState",
    stats: "statsSaveState",
  }[section];
  if (dirty[section]) setSaveState(stateId, "dirty", "有未保存的更改");
  else setSaveState(stateId, "muted", "");
  if (section === "loved") {
    updateLovedModeHint();
    applyLovedExecState();
    applyLovedSourceFields(lastStatus && lastStatus.status ? lastStatus.status : {});
  }
  if (section === "stats") {
    applyStatsControls();
    applyStatsSourceVisibility(lastStatus && lastStatus.status ? lastStatus.status : {});
    if ($("statsScheduleHint")) {
      $("statsScheduleHint").classList.toggle(
        "hidden",
        !($("statsScheduleEnabled") && $("statsScheduleEnabled").checked)
      );
    }
  }
  if (section === "writeback") {
    applyWritebackFields(lastWritebackSettings || {});
    applyWritebackTargetsVisibility();
  }
}

function lovedSyncTargetValue() {
  const pl = $("lovedSyncTargetPlaylist");
  return pl && pl.checked ? "playlist" : "favorites";
}

function updateLovedTargetVisibility() {
  const wrap = $("lovedPlaylistNameWrap");
  if (wrap) wrap.classList.toggle("hidden", lovedSyncTargetValue() !== "playlist");
}

function applyLovedTargetFields(settings) {
  const src = settings || {};
  const target = src.lovedSyncTarget === "playlist" ? "playlist" : "favorites";
  if ($("lovedSyncTargetFavorites")) $("lovedSyncTargetFavorites").checked = target === "favorites";
  if ($("lovedSyncTargetPlaylist")) $("lovedSyncTargetPlaylist").checked = target === "playlist";
  if ($("lovedPlaylistName")) {
    $("lovedPlaylistName").value = src.lovedPlaylistName || DEFAULT_LOVED_PLAYLIST_NAME;
  }
  updateLovedTargetVisibility();
}

function currentLovedDestLabel() {
  const saved = savedSnap.loved;
  if (saved && saved.target === "playlist") {
    return "「" + (saved.name || DEFAULT_LOVED_PLAYLIST_NAME) + "」";
  }
  if (!saved && lovedSyncTargetValue() === "playlist") {
    const raw = $("lovedPlaylistName") ? $("lovedPlaylistName").value.trim() : "";
    return "「" + (raw || DEFAULT_LOVED_PLAYLIST_NAME) + "」";
  }
  return "「收藏」";
}

async function saveLovedSettings() {
  const snap = lovedSnapshotFromForm();
  const raw = $("lovedPlaylistName") ? $("lovedPlaylistName").value : "";
  await apiPost("/api/settings", {
    lovedSyncTarget: snap.target,
    lovedPlaylistName: raw,
    lovedScheduleEnabled: !!snap.scheduleEnabled,
    lovedScheduleIntervalHours: snap.intervalHours,
    lovedSourceMode: snap.sourceMode === "fallback" ? "fallback" : "single",
    lovedPreferredAccount: snap.preferred === "listenbrainz" ? "listenbrainz" : "lastfm",
  });
}

function applyLovedScheduleFields(settingsOrSchedule) {
  const enabledEl = $("lovedScheduleEnabled");
  const intervalEl = $("lovedScheduleIntervalHours");
  if (!enabledEl && !intervalEl) return;
  const src = settingsOrSchedule || {};
  const enabled =
    src.lovedScheduleEnabled !== undefined
      ? !!src.lovedScheduleEnabled
      : !!(src.enabled);
  const hours =
    src.lovedScheduleIntervalHours !== undefined
      ? src.lovedScheduleIntervalHours
      : src.intervalHours;
  if (enabledEl) enabledEl.checked = !!enabled;
  if (intervalEl) intervalEl.value = String(hours === 6 || hours === 12 || hours === 24 ? hours : 24);
  applyLovedScheduleIntervalEnabled();
}

function updateLovedModeHint() {
  const el = $("lovedSyncModeHint");
  if (!el || !ui.lovedModeHint) return;
  const saved = lastWritebackSettings || {};
  const text = ui.lovedModeHint({
    savedWritebackEnabled: saved.lovedWritebackEnabled === true,
    savedTarget: saved.lovedSyncTarget === "playlist" ? "playlist" : "favorites",
    formTarget: lovedSyncTargetValue(),
    hostSupported: saved.playlistSongsChangeSupported !== false,
    lastfmWritebackEnabled: saved.lastfmWritebackEnabled,
    savedSourceMode: saved.lovedSourceMode === "fallback" ? "fallback" : "single",
    savedPreferredAccount:
      saved.lovedPreferredAccount === "listenbrainz" ? "listenbrainz" : "lastfm",
  });
  el.textContent = text || "";
  el.classList.toggle("hidden", !text);
}

function applyLovedExecState() {
  const connected = connectionState((lastStatus && lastStatus.status) || {}) === "connected";
  const gate = ui.canRunLovedSync
    ? ui.canRunLovedSync({
        connected: connected,
        dirty: dirty.loved,
        form: { target: lovedSyncTargetValue() },
      })
    : { ok: connected && !dirty.loved, reason: dirty.loved ? "请先保存同步设置" : (connected ? "" : "请先连接账号") };
  const btn = $("btnSyncLoved");
  if (btn) {
    btn.disabled = !gate.ok;
    btn.title = gate.ok ? "" : gate.reason;
  }
  const hint = $("lovedSyncDisabledHint");
  if (hint) {
    hint.textContent = gate.ok ? "" : gate.reason;
    hint.classList.toggle("hidden", gate.ok);
  }
}

function applyWritebackFields(settings) {
  const src = settings || {};
  const supported = src.playlistSongsChangeSupported !== false;
  const enabled = src.lovedWritebackEnabled === true;
  const view = ui.formatWritebackStatus
    ? ui.formatWritebackStatus({
        supported: supported,
        enabled: enabled,
        baselineAt: src.writebackBaselineAt,
        snapshotError: src.writebackSnapshotError,
        needsReconnect: !!src.needsReconnect,
        paused: !!(src.writebackQueuePaused || (src.needsReconnect && enabled)),
        deferBusy: src.writebackDeferReason === "busy",
        deferStopped: src.writebackDeferReason === "stopped",
        deferRetry: src.writebackDeferReason === "retry" || (src.writebackQueueSize > 0 && src.writebackDeferReason !== "busy" && src.writebackDeferReason !== "stopped"),
        lastResultOk: src.writebackLastResultOk,
        lastError: src.writebackLastError,
        truncated: !!(src.writebackSnapshotTruncated) || /起点不完整/.test(String(src.writebackStatusLine || "")),
      })
    : { line: src.writebackStatusLine || (enabled ? "已开启" : "未开启"), canEnable: supported, canDisable: true };

  const cb = $("lovedWritebackEnabled");
  if (cb && !dirty.writeback) cb.checked = enabled;
  if (cb) {
    // Unsupported host: cannot turn on; already-on can still be turned off.
    const formOn = cb.checked;
    cb.disabled = !supported && !formOn;
  }
  const hostHint = $("writebackHostHint");
  if (hostHint) {
    if (supported) hostHint.classList.add("hidden");
    else hostHint.classList.remove("hidden");
  }
  const statusEl = $("writebackStatus");
  if (statusEl) {
    if (!supported) setStatusLine(statusEl, view.line);
    else if (enabled) setStatusLine(statusEl, view.line);
    else setStatusLine(statusEl, "");
  }
  setProBanner("writebackProBanner", !!(enabled && view.proRequired));
  applyWritebackTargetsVisibility();

  const diagHint = $("diagWritebackMergeHint");
  const savedTarget = src.lovedSyncTarget === "playlist" ? "playlist" : "favorites";
  const mergeMode = enabled && savedTarget === "favorites" && supported;
  if (diagHint) diagHint.style.display = mergeMode ? "" : "none";
  updateLovedModeHint();
}

async function saveWritebackSetting() {
  const enabled = $("lovedWritebackEnabled") ? $("lovedWritebackEnabled").checked : false;
  const lastfmEnabled = $("writebackTargetLastfm") ? $("writebackTargetLastfm").checked : true;
  const lbEnabled = $("writebackTargetListenbrainz")
    ? $("writebackTargetListenbrainz").checked
    : false;
  return apiPost("/api/settings", {
    lovedWritebackEnabled: !!enabled,
    lastfmWritebackEnabled: !!lastfmEnabled,
    listenbrainzWritebackEnabled: !!lbEnabled,
  });
}

function applyStatsScheduleFields(settingsOrSchedule) {
  const enabledEl = $("statsScheduleEnabled");
  const capEl = $("statsSyncHardCap");
  const src = settingsOrSchedule || {};
  if (enabledEl) {
    enabledEl.checked =
      src.statsScheduleEnabled !== undefined
        ? !!src.statsScheduleEnabled
        : !!src.enabled;
  }
  if (capEl && src.statsSyncHardCap !== undefined) {
    capEl.value = String(src.statsSyncHardCap);
  } else if (capEl && src.hardCap !== undefined) {
    capEl.value = String(src.hardCap);
  }
  if ($("statsSourceMode") && src.statsSourceMode) {
    $("statsSourceMode").value = src.statsSourceMode === "fallback" ? "fallback" : "single";
  }
  if ($("statsPreferredAccount") && src.statsPreferredAccount) {
    $("statsPreferredAccount").value =
      src.statsPreferredAccount === "listenbrainz" ? "listenbrainz" : "lastfm";
  }
  const disc = $("statsSourceDisconnected");
  if (disc) {
    const preferLb = (src.statsPreferredAccount || ($("statsPreferredAccount") && $("statsPreferredAccount").value)) === "listenbrainz";
    const modeSingle = (src.statsSourceMode || ($("statsSourceMode") && $("statsSourceMode").value) || "single") !== "fallback";
    const lbConnected = !!(src.listenbrainzConnected || (lastStatus && lastStatus.status && lastStatus.status.listenbrainzConnected));
    disc.classList.toggle("hidden", !(preferLb && modeSingle && !lbConnected));
  }
}

function updateStatsCapHint() {
  const hint = $("statsCapHint");
  if (!hint) return;
  const cap = savedSnap.stats && savedSnap.stats.hardCap ? savedSnap.stats.hardCap : 500;
  hint.textContent = "每次最多拉取 " + cap + " 条，仅补新记录。";
}

let statsPluginAvailable = false;
let statsNeedConnection = true;

function applyStatsControls() {
  const available = !!statsPluginAvailable;
  const hint = $("statsPluginHint");
  if (hint) {
    if (available) hint.classList.add("hidden");
    else hint.classList.remove("hidden");
  }
  const connected = !statsNeedConnection;
  const gate = ui.canRunStatsSync
    ? ui.canRunStatsSync({ available: available, connected: connected, dirty: dirty.stats })
    : { ok: available && connected && !dirty.stats, reason: "" };
  if ($("btnSyncStats")) {
    $("btnSyncStats").disabled = !gate.ok;
    $("btnSyncStats").title = gate.ok ? "" : gate.reason;
  }
  if ($("btnSyncStatsFull")) {
    $("btnSyncStatsFull").disabled = !gate.ok;
    $("btnSyncStatsFull").title = gate.ok ? "" : gate.reason;
  }
  const dis = $("statsSyncDisabledHint");
  if (dis) {
    dis.textContent = gate.ok ? "" : (gate.reason || "");
    dis.classList.toggle("hidden", gate.ok);
  }
  ["statsSyncHardCap", "btnSaveStatsSettings", "statsScheduleEnabled"].forEach((id) => {
    const el = $(id);
    if (el) el.disabled = !available;
  });
}

function renderLovedStatus(res) {
  const view = ui.formatLovedOutcome ? ui.formatLovedOutcome(res && res.last) : null;
  setStatusLine($("lovedSyncLast"), view && view.time ? ("上次同步：" + view.time) : "");
  setStatusLine(
    $("lovedSyncOutcome"),
    view && view.outcome && view.time ? ("结果：" + view.outcome) : ""
  );
  setStatusLine($("lovedSyncResult"), (view && view.stats) || "");
  const scheduleOn = !!(res && res.schedule && res.schedule.enabled);
  const nextText =
    scheduleOn && ui.scheduleNextLine
      ? ui.scheduleNextLine(res && res.schedule)
      : scheduleOn
        ? "下次同步：" + formatDateTime(res.schedule.nextDueAt)
        : "";
  setStatusLine($("lovedSyncNext"), nextText);
  const pro =
    scheduleOn &&
    res &&
    res.last &&
    res.last.ok === false &&
    ui.isProCapabilityMessage &&
    ui.isProCapabilityMessage(res.last.reason);
  setProBanner("lovedProBanner", pro);
  applyLovedScheduleIntervalEnabled();
}

function renderStatsStatus(res) {
  const view = ui.formatStatsOutcome ? ui.formatStatsOutcome(res && res.last) : null;
  setStatusLine($("statsSyncLast"), view && view.time ? ("上次同步：" + view.time) : "");
  setStatusLine(
    $("statsSyncOutcome"),
    view && view.outcome && view.time ? ("结果：" + view.outcome) : ""
  );
  setStatusLine($("statsSyncResult"), (view && view.stats) || "");
  const scheduleOn = !!(res && res.schedule && res.schedule.enabled);
  const nextText =
    scheduleOn && ui.scheduleNextLine
      ? ui.scheduleNextLine(res && res.schedule)
      : scheduleOn
        ? "下次同步已安排"
        : "";
  setStatusLine($("statsSyncNext"), nextText);
  if ($("statsScheduleHint")) {
    $("statsScheduleHint").classList.toggle("hidden", !($("statsScheduleEnabled") && $("statsScheduleEnabled").checked));
  }
  const pro =
    scheduleOn &&
    res &&
    res.last &&
    res.last.ok === false &&
    ui.isProCapabilityMessage &&
    ui.isProCapabilityMessage(res.last.reason);
  setProBanner("statsProBanner", pro);
  const switchBtn = $("btnStatsSwitchSource");
  if (switchBtn) {
    const lbConnected = !!(lastStatus && lastStatus.status && lastStatus.status.listenbrainzConnected);
    const preferredIsLastfm =
      !$("statsPreferredAccount") || $("statsPreferredAccount").value === "lastfm";
    switchBtn.classList.toggle("hidden", !(pro && lbConnected && preferredIsLastfm));
  }
}

async function loadStatsSync() {
  const el = $("statsSyncLast");
  if (!el) return null;
  try {
    const res = await apiGet("/api/stats-sync");
    renderStatsStatus(res);
    if (!dirty.stats) {
      if (res.schedule) applyStatsScheduleFields({ ...res.schedule, hardCap: res.hardCap });
      if (typeof res.hardCap === "number" && $("statsSyncHardCap")) {
        $("statsSyncHardCap").value = String(res.hardCap);
      }
      savedSnap.stats = statsSnapshotFromSettings({
        statsSyncHardCap: res.hardCap,
        statsScheduleEnabled: res.schedule && res.schedule.enabled,
      });
    }
    statsPluginAvailable = typeof res.statsAvailable === "boolean" ? res.statsAvailable : false;
    updateStatsCapHint();
    applyStatsControls();
    return res;
  } catch (e) {
    el.textContent = "上次同步：无法读取（" + friendlyLogMessage(e.message) + "）";
    statsPluginAvailable = false;
    applyStatsControls();
    return null;
  }
}

async function loadLovedSync() {
  const el = $("lovedSyncLast");
  if (!el) return null;
  try {
    const res = await apiGet("/api/loved-playlist");
    if (!dirty.loved && res.schedule) applyLovedScheduleFields(res.schedule);
    renderLovedStatus(res);
    return res;
  } catch (e) {
    el.textContent = "上次同步：无法读取（" + friendlyLogMessage(e.message) + "）";
    if ($("lovedSyncNext")) $("lovedSyncNext").textContent = "定时同步未开启";
    return null;
  }
}

async function loadScrobbles() {
  const res = await apiGet("/api/scrobbles");
  recentView.recordRetry = res.recordRetry || {};
  recentView.retryMeta = res.retry || null;
  renderScrobbles(res.records || []);
  return res;
}

async function loadLog() {
  const log = await apiGet("/api/log");
  $("logBox").textContent = (log.log || []).map((e) => {
    const t = formatDateTime(e.ts, true);
    return `[${t}] ${e.level}: ${friendlyLogMessage(e.message)}`;
  }).reverse().join("\n") || "(empty)";
}

function connectionState(status) {
  const s = status || {};
  if (s.authorized) return "connected";
  if (s.needsReconnect) return "needsReconnect";
  return "disconnected";
}

let pollTimer = null;
let pollCount = 0;
let lastConfigured = false;
let authUrl = "";

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  pollCount = 0;
}

function showWaiting(url) {
  authUrl = url || authUrl;
  const box = $("connectWaiting");
  box.classList.remove("hidden");
  const link = authUrl
    ? ` <a href="${authUrl}" target="_blank" rel="noreferrer">再次打开授权页</a>`
    : "";
  $("connectWaitingText").innerHTML =
    "已打开 Last.fm 授权页，请在网页点允许，回到这里即自动完成。" + link;
  $("connectPanel").classList.remove("hidden");
  $("connectPanel").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function hideWaiting() {
  stopPolling();
  $("connectWaiting").classList.add("hidden");
  authUrl = "";
  $("authHint").textContent = "";
}

function updateScrobbleFilterEmptyHint() {
  const hint = $("scrobbleFilterEmptyHint");
  if (!hint) return;
  const anySource = librarySourceHasList
    ? librarySourceDraft.some(function (s) {
        return s.enabled;
      })
    : legacyContentHint.local || legacyContentHint.network;
  const playbackEmpty =
    !$("scrobbleSourceMiot").checked && !$("scrobbleSourceSongloft").checked;
  const show = librarySourceHasList
    ? !anySource || playbackEmpty
    : !anySource || playbackEmpty;
  hint.classList.toggle("hidden", !show);
}

function applyScrobbleFilterDisabled(disabled) {
  ["scrobbleSourceMiot", "scrobbleSourceSongloft", "skipNetworkVideo"].forEach(function (id) {
    if ($(id)) $(id).disabled = disabled;
  });
  renderLibrarySourceSummary();
  if (isLibrarySourceDialogOpen()) {
    renderLibrarySourceList();
    updateLibrarySourceDialogActions();
  }
  renderDetectButton();
}

function applyScrobbleTargets(settings) {
  const connectedLb = !!(settings && settings.listenbrainzConnected);
  const wrap = $("scrobbleTargetsWrap");
  if (wrap) wrap.classList.toggle("hidden", !connectedLb);
  const targets = Array.isArray(settings.scrobbleTargets) ? settings.scrobbleTargets : ["lastfm"];
  if ($("targetLastfm")) $("targetLastfm").checked = targets.indexOf("lastfm") !== -1;
  if ($("targetListenbrainz")) {
    $("targetListenbrainz").checked = targets.indexOf("listenbrainz") !== -1;
    $("targetListenbrainz").disabled = !connectedLb;
  }
}

function applyLovedSourceFields(settings) {
  const src = settings || {};
  const connected = !!(src.listenbrainzConnected);
  const preferLb =
    ($("lovedPreferredAccount") && $("lovedPreferredAccount").value) === "listenbrainz" ||
    src.lovedPreferredAccount === "listenbrainz";
  const showSource = connected || preferLb;
  if ($("lovedSourceWrap")) $("lovedSourceWrap").classList.toggle("hidden", !showSource);
  if ($("lovedSourceMode") && !dirty.loved) {
    $("lovedSourceMode").value = src.lovedSourceMode === "fallback" ? "fallback" : "single";
  }
  if ($("lovedPreferredAccount") && !dirty.loved) {
    $("lovedPreferredAccount").value =
      src.lovedPreferredAccount === "listenbrainz" ? "listenbrainz" : "lastfm";
  }
  if ($("lovedPreferredAccount")) {
    const optLb = $("lovedPreferredAccount").querySelector('option[value="listenbrainz"]');
    if (optLb) optLb.disabled = !connected;
  }
  const mode = $("lovedSourceMode") ? $("lovedSourceMode").value : src.lovedSourceMode;
  if ($("lovedSourceHint")) {
    $("lovedSourceHint").classList.toggle("hidden", mode !== "fallback" || !showSource);
  }
  const disc = $("lovedSourceDisconnected");
  if (disc) disc.classList.toggle("hidden", !(preferLb && !connected));
}

function applyStatsSourceVisibility(settings) {
  const src = settings || {};
  const connected = !!(src.listenbrainzConnected);
  const preferLb =
    ($("statsPreferredAccount") && $("statsPreferredAccount").value) === "listenbrainz" ||
    src.statsPreferredAccount === "listenbrainz";
  const showSource = connected || preferLb;
  if ($("statsSourceWrap")) $("statsSourceWrap").classList.toggle("hidden", !showSource);
  const mode = $("statsSourceMode") ? $("statsSourceMode").value : src.statsSourceMode;
  if ($("statsSourceHint")) {
    $("statsSourceHint").classList.toggle("hidden", mode !== "fallback" || !showSource);
  }
  const disc = $("statsSourceDisconnected");
  if (disc) disc.classList.toggle("hidden", !(preferLb && !connected));
  if ($("statsPreferredAccount")) {
    const optLb = $("statsPreferredAccount").querySelector('option[value="listenbrainz"]');
    if (optLb) optLb.disabled = !connected;
  }
}

function applyListenBrainzCard(settings) {
  const connected = !!(settings && settings.listenbrainzConnected);
  const user = (settings && settings.listenbrainzUsername) || "";
  const bar = $("lbStatusBar");
  const main = $("lbStatusMain");
  const sub = $("lbStatusSub");
  const cta = $("btnLbConnectCta");
  const disc = $("btnLbDisconnect");
  if (bar) {
    bar.className = "status-bar " + (connected ? "ok" : "warn");
  }
  if (main) {
    main.textContent = connected
      ? user
        ? "ListenBrainz · @" + user
        : "ListenBrainz · 已连接"
      : "ListenBrainz · 未连接";
  }
  if (sub) {
    sub.textContent = connected ? "" : "可选，粘贴用户令牌连接";
  }
  if (cta) cta.hidden = connected;
  if (disc) disc.hidden = !connected;
  // Same pattern as Last.fm: token panel only while not connected.
  if ($("lbConnectPanel")) $("lbConnectPanel").classList.toggle("hidden", connected);

  applyLovedSourceFields(settings);
  applyStatsSourceVisibility(settings);
  if ($("writebackTargetListenbrainz")) {
    $("writebackTargetListenbrainz").disabled = !connected;
    if (!connected && !dirty.writeback) $("writebackTargetListenbrainz").checked = false;
  }
  if ($("lbWritebackUnavailable")) {
    $("lbWritebackUnavailable").classList.toggle(
      "hidden",
      connected || !($("lovedWritebackEnabled") && $("lovedWritebackEnabled").checked)
    );
  }
  if ($("writebackTargetLastfm") && !dirty.writeback) {
    $("writebackTargetLastfm").checked = settings.lastfmWritebackEnabled !== false;
  }
  if ($("writebackTargetListenbrainz") && !dirty.writeback && connected) {
    $("writebackTargetListenbrainz").checked = !!settings.listenbrainzWritebackEnabled;
  }
  applyWritebackTargetsVisibility();
}

function applyLovedScheduleIntervalEnabled() {
  const on = $("lovedScheduleEnabled") ? $("lovedScheduleEnabled").checked : false;
  const wrap = $("lovedScheduleIntervalWrap");
  if (wrap) wrap.classList.toggle("hidden", !on);
  if ($("lovedScheduleIntervalHours")) $("lovedScheduleIntervalHours").disabled = !on;
}

function setStatusLine(el, text) {
  if (!el) return;
  const t = String(text || "").trim();
  el.textContent = t;
  el.classList.toggle("hidden", !t);
}

function applyWritebackTargetsVisibility() {
  const on = $("lovedWritebackEnabled") ? $("lovedWritebackEnabled").checked : false;
  const wrap = $("writebackTargetsWrap");
  if (wrap) wrap.classList.toggle("hidden", !on);
  const hint = $("writebackOffHint");
  if (hint) hint.classList.toggle("hidden", !on);
}

function setProBanner(id, show) {
  const el = $(id);
  if (!el) return;
  el.classList.toggle("show", !!show);
}

function anyDirty() {
  return !!(dirty.scrobble || dirty.loved || dirty.writeback || dirty.stats);
}

function applyConnectionUI(st, settings) {
  const s = (st && st.status) || {};
  const state = connectionState(s);
  const bar = $("statusBar");
  const main = $("statusMain");
  const sub = $("statusSub");
  const cta = $("btnConnectCta");
  const disc = $("btnDisconnect");
  const user = s.username || settings.username || "";
  lastConfigured = !!s.configured;

  bar.className = "status-bar";
  cta.classList.remove("cta-pulse");
  cta.hidden = false;
  cta.disabled = false;
  disc.hidden = true;

  if (state === "connected") {
    bar.classList.add("ok");
    main.textContent = user ? ("Last.fm · @" + user) : "Last.fm · 已连接";
    sub.textContent = "";
    cta.hidden = true;
    disc.hidden = false;
    hideWaiting();
  } else if (state === "needsReconnect") {
    bar.classList.add("err");
    main.textContent = user ? ("Last.fm · 需重新连接 · @" + user) : "Last.fm · 需重新连接";
    sub.textContent = st.message || "连接已失效，请重新连接 Last.fm";
    cta.textContent = "重新连接 Last.fm";
    cta.classList.add("cta-pulse");
  } else {
    bar.classList.add(s.configured ? "warn" : "err");
    main.textContent = "Last.fm · 未连接";
    sub.textContent = st.message || (s.configured ? "请连接 Last.fm" : "请先填写应用凭证（高级）");
    cta.textContent = s.configured ? "连接 Last.fm" : "填写应用凭证";
    if (s.configured) cta.classList.add("cta-pulse");
  }

  const connected = state === "connected";
  $("enabled").disabled = !connected;
  $("enabledHint").textContent = connected ? "" : "（先连接账号）";
  applyScrobbleFilterDisabled(!connected);
  if ($("filterLoginHint")) $("filterLoginHint").classList.toggle("hidden", connected);
  if ($("section-scrobble-filter")) $("section-scrobble-filter").removeAttribute("aria-busy");
  renderLibrarySourceSummary();
  $("minDurationSec").disabled = !connected;
  $("delayPercent").disabled = !connected;
  $("delayMaxSec").disabled = !connected;
  $("btnSave").disabled = !connected;

  // Same as before: Last.fm connect panel only while not connected.
  if ($("connectPanel")) $("connectPanel").classList.toggle("hidden", connected);
  if ($("altLogin")) $("altLogin").classList.remove("hidden");
  const showInlineCreds = !connected && !s.configured;
  if ($("inlineCreds")) $("inlineCreds").classList.toggle("hidden", !showInlineCreds);
}

function applyScrobbleFields(settings) {
  legacyContentHint = {
    local: settings.scrobbleLocal !== false,
    network: settings.scrobbleNetwork !== false,
  };
  librarySourceSavedActive = settings.librarySourceFilterActive === true;
  librarySourceDraft = cloneLibrarySources(
    Array.isArray(settings.librarySources) ? settings.librarySources : []
  );
  librarySourceHasList = librarySourceDraft.length > 0;
  if ($("skipNetworkVideo")) {
    $("skipNetworkVideo").checked = settings.skipNetworkVideo !== false;
  }
  if (!librarySourceHasList) setDetectMessage("");
  updateLibrarySourceVisibility();
  applyScrobbleTargets(settings);
  applyListenBrainzCard(settings);
  const sources = Array.isArray(settings.scrobbleSources)
    ? settings.scrobbleSources
    : ["miot", "songloft-player"];
  if ($("scrobbleSourceMiot")) $("scrobbleSourceMiot").checked = sources.includes("miot");
  if ($("scrobbleSourceSongloft")) $("scrobbleSourceSongloft").checked = sources.includes("songloft-player");
  updateScrobbleFilterEmptyHint();
  $("enabled").checked = settings.enabled !== false;
  $("minDurationSec").value = settings.minDurationSec ?? 30;
  $("delayPercent").value = settings.delayPercent ?? 50;
  $("delayMaxSec").value = settings.delayMaxSec ?? 240;
}

async function refresh(opts) {
  const options = opts || {};
  const reset = options.reset || [];
  const shouldReset = (section) => reset.indexOf(section) !== -1 || reset.indexOf("all") !== -1;

  const st = await apiGet("/api/status");
  const settings = await apiGet("/api/settings");
  lastStatus = st;
  $("apiKey").value = "";
  $("apiKey").placeholder = settings.apiKeySet ? "已保存（留空不改）" : "填入 Last.fm API Key";
  if ($("apiSecret")) $("apiSecret").placeholder = settings.apiSecretSet ? "已保存（留空不改）" : "填入 Shared Secret";
  if ($("username")) $("username").value = settings.username || "";

  if (shouldReset("scrobble") || !dirty.scrobble) {
    await loadLibrarySourceIcons();
    applyScrobbleFields(settings);
    savedSnap.scrobble = scrobbleSnapshotFromSettings(settings);
    dirty.scrobble = false;
    if (shouldReset("scrobble")) setSaveState("scrobbleSaveState", options.saved === "scrobble" ? "saved" : "muted", options.saved === "scrobble" ? "已保存" : "");
  }

  if (shouldReset("loved") || !dirty.loved) {
    applyLovedTargetFields(settings);
    applyLovedScheduleFields(settings);
    savedSnap.loved = lovedSnapshotFromSettings(settings);
    dirty.loved = false;
    if (shouldReset("loved")) setSaveState("lovedSaveState", options.saved === "loved" ? "saved" : "muted", options.saved === "loved" ? "已保存" : "");
  }

  lastWritebackSettings = settings;
  if (shouldReset("writeback") || !dirty.writeback) {
    savedSnap.writeback = writebackSnapshotFromSettings(settings);
    dirty.writeback = false;
    if (shouldReset("writeback")) setSaveState("writebackSaveState", options.saved === "writeback" ? "saved" : "muted", options.saved === "writeback" ? "已保存" : "");
  }
  applyWritebackFields(settings);

  if (shouldReset("stats") || !dirty.stats) {
    applyStatsScheduleFields(settings);
    savedSnap.stats = statsSnapshotFromSettings(settings);
    dirty.stats = false;
    updateStatsCapHint();
    if (shouldReset("stats")) setSaveState("statsSaveState", options.saved === "stats" ? "saved" : "muted", options.saved === "stats" ? "已保存" : "");
  }

  applyConnectionUI(st, settings);
  updateLoveCurrent(st.lastPlay);

  const loveDisabled = connectionState((st && st.status) || {}) !== "connected";
  statsNeedConnection = loveDisabled;
  ["btnLove", "btnUnlove", "btnLoveProbe", "btnUnloveProbe", "btnLoveTest", "btnUnloveTest"].forEach((id) => {
    const b = $(id);
    if (b) b.disabled = loveDisabled;
  });
  if ($("lovedPlaylistName")) $("lovedPlaylistName").disabled = false;
  ["lovedSyncTargetFavorites", "lovedSyncTargetPlaylist", "lovedScheduleEnabled", "lovedScheduleIntervalHours", "btnSaveLovedSettings"].forEach((id) => {
    if ($(id)) $(id).disabled = false;
  });
  applyLovedExecState();
  applyStatsControls();

  if (options.flash) setFlash(options.flash, options.flashCls || "muted");

  await loadLog();

  try {
    await loadScrobbles();
    await loadLovedSync();
    await loadStatsSync();
  } catch (_) {
    const box = $("scrobbleList");
    if (box) box.innerHTML = '<div class="scrobble-empty err">记录加载失败</div>';
  }

  return { st, settings };
}

async function saveAuth() {
  const body = {};
  const key = $("apiKey").value.trim();
  if (key) body.apiKey = key;
  if ($("username")) body.username = $("username").value.trim();
  const secret = $("apiSecret").value.trim();
  if (secret) body.apiSecret = secret;
  const sk = $("sessionKey").value.trim();
  if (sk) body.sessionKey = sk;
  const res = await apiPost("/api/settings", body);
  $("apiKey").value = "";
  $("apiSecret").value = "";
  $("sessionKey").value = "";
  return res;
}

async function saveScrobble() {
  const targets = [];
  if ($("targetLastfm") ? $("targetLastfm").checked : true) targets.push("lastfm");
  if ($("targetListenbrainz") && $("targetListenbrainz").checked) targets.push("listenbrainz");
  const body = {
    skipNetworkVideo: $("skipNetworkVideo") ? $("skipNetworkVideo").checked : true,
    scrobbleSources: [
      $("scrobbleSourceMiot").checked ? "miot" : null,
      $("scrobbleSourceSongloft").checked ? "songloft-player" : null,
    ].filter(Boolean),
    scrobbleTargets: targets.length ? targets : ["lastfm"],
    enabled: $("enabled").checked,
    minDurationSec: Number($("minDurationSec").value),
    delayPercent: Number($("delayPercent").value),
    delayMaxSec: Number($("delayMaxSec").value),
  };
  if (librarySourceHasList && librarySourceDraft.length > 0) {
    body.librarySources = serializeLibrarySourcesForApi(librarySourceDraft).map(function (s) {
      const row = { id: s.id, enabled: s.enabled };
      if (s.label) row.label = s.label;
      if (typeof s.count === "number") row.count = s.count;
      if (s.pluginMissing) row.pluginMissing = true;
      return row;
    });
  }
  await apiPost("/api/settings", body);
}

async function tryFinishWeb() {
  const res = await apiPost("/api/auth/web/finish", {});
  if (!res.ok) throw new Error(res.error || "完成失败");
  hideWaiting();
  $("credsNextHint").classList.add("hidden");
  await refresh({ flash: "已连接 @" + (res.username || ""), flashCls: "ok" });
  return res;
}

function startPolling() {
  stopPolling();
  pollCount = 0;
  pollTimer = setInterval(async () => {
    pollCount += 1;
    if (pollCount > 40) {
      stopPolling();
      setFlash("仍在等待网页允许。允许后点「我已允许，完成连接」。", "warn");
      return;
    }
    try {
      await tryFinishWeb();
    } catch (_) {
      // not authorized yet
    }
  }, 3000);
}

async function startWebConnectFlow() {
  if (!lastConfigured && !$("apiKey").value.trim()) {
    $("section-creds").open = true;
    $("section-creds").scrollIntoView({ behavior: "smooth", block: "nearest" });
    setFlash("请先在「应用凭证（高级）」保存 API Key / Secret，再连接 Last.fm。", "warn");
    return;
  }
  const cta = $("btnConnectCta");
  cta.disabled = true;
  try {
    const res = await apiPost("/api/auth/web/start", {});
    if (!res.ok) throw new Error(res.error || "启动失败");
    authUrl = res.url;
    const win = window.open(res.url, "_blank", "noopener,noreferrer");
    showWaiting(res.url);
    if (!win) {
      setFlash("浏览器拦截了弹窗：请点等待区里的「再次打开授权页」。", "warn");
    } else {
      setFlash("已打开 Last.fm。在网页点允许后，这里会自动连上。", "muted");
    }
    startPolling();
  } catch (e) {
    setFlash("启动连接失败: " + friendlyLogMessage(e.message), "err");
  } finally {
    cta.disabled = false;
  }
}

if ($("btnReloadScrobbles")) {
  $("btnReloadScrobbles").onclick = () => loadScrobbles().catch((e) => setFlash(String(e), "err"));
}
if ($("btnRetryAllScrobbles")) {
  $("btnRetryAllScrobbles").onclick = () => {
    apiPost("/api/scrobbles/retry-all", {})
      .then((res) => {
        if (!res.ok) throw new Error(res.error || "补推失败");
        return Promise.all([
          loadScrobbles().catch(() => {}),
          loadLog().catch(() => {}),
        ]).then(() => res);
      })
      .then((res) => {
        const okN = res.succeeded != null ? res.succeeded : 0;
        const left = res.remaining != null ? res.remaining : 0;
        setFlash("补推成功 " + okN + " 条，队列剩余 " + left + " 条", okN > 0 || left === 0 ? "ok" : "warn");
      })
      .catch((e) => {
        Promise.all([
          loadScrobbles().catch(() => {}),
          loadLog().catch(() => {}),
        ]).finally(() => {
          setFlash("全部补推失败: " + friendlyLogMessage(e.message), "err");
        });
      });
  };
}
if ($("btnReload2")) {
  $("btnReload2").onclick = () => refresh().catch((e) => setFlash(String(e), "err"));
}
if ($("btnRecentPreview")) $("btnRecentPreview").onclick = () => { recentView.mode = "preview"; renderScrobbles(); };
if ($("btnRecentAll")) $("btnRecentAll").onclick = () => { recentView.mode = "all"; renderScrobbles(); };
if ($("btnRecentFailed")) $("btnRecentFailed").onclick = () => { recentView.mode = "failed"; renderScrobbles(); };

$("btnConnectCta").onclick = () => {
  if (!lastConfigured && $("btnConnectCta").textContent.indexOf("填写") !== -1) {
    if ($("inlineCreds")) {
      $("inlineCreds").classList.remove("hidden");
      $("inlineCreds").scrollIntoView({ behavior: "smooth", block: "nearest" });
    } else {
      $("section-creds").open = true;
      $("section-creds").scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
    setFlash("请先填写并保存应用凭证。", "warn");
    return;
  }
  startWebConnectFlow();
};

$("btnFinishNow").onclick = async () => {
  try {
    await tryFinishWeb();
  } catch (e) {
    setFlash("尚未完成：请确认已在 Last.fm 网页点过允许。(" + friendlyLogMessage(e.message) + ")", "warn");
  }
};

$("btnCancelWait").onclick = () => {
  hideWaiting();
  setFlash("已取消等待。需要时再点「连接 Last.fm」。", "muted");
};

$("btnSaveAuth").onclick = async () => {
  try {
    const res = await saveAuth();
    const hint = $("credsNextHint");
    hint.classList.remove("hidden");
    let flash = "应用凭证已保存。下一步：连接 Last.fm。";
    if (res && res.sessionInvalidated) {
      flash = "应用凭证已更新，旧连接已作废。请重新连接 Last.fm。";
    }
    await refresh({ flash, flashCls: "warn", keepFlash: true });
    $("btnConnectCta").classList.add("cta-pulse");
  } catch (e) {
    setFlash("保存凭证失败: " + e.message, "err");
  }
};

[
  "enabled",
  "skipNetworkVideo",
  "scrobbleSourceMiot",
  "scrobbleSourceSongloft",
  "targetLastfm",
  "targetListenbrainz",
  "minDurationSec",
  "delayPercent",
  "delayMaxSec",
].forEach((id) => {
  const el = $(id);
  if (!el) return;
  el.addEventListener("change", () => {
    updateScrobbleFilterEmptyHint();
    markDirty("scrobble");
  });
  if (el.tagName === "INPUT" && (el.type === "number" || el.type === "text")) {
    el.addEventListener("input", () => markDirty("scrobble"));
  }
});

if ($("btnDetectSources")) {
  $("btnDetectSources").onclick = function () {
    runLibrarySourceDetect().catch(function (e) {
      setFlash(String(e.message || e), "err");
    });
  };
}

if ($("btnRedetectSources")) {
  $("btnRedetectSources").onclick = function () {
    runLibrarySourceDetect().catch(function (e) {
      setFlash(String(e.message || e), "err");
    });
  };
}

if ($("btnEditSources")) {
  $("btnEditSources").onclick = function () {
    openLibrarySourceDialog();
  };
}
const librarySourcesDialog = $("dialogLibrarySources");
if (librarySourcesDialog) {
  librarySourcesDialog.addEventListener("cancel", function (e) {
    e.preventDefault();
    if (librarySourceDetecting) return;
    discardLibrarySourceDialog();
  });
  librarySourcesDialog.addEventListener("click", function (e) {
    if (librarySourceDetecting) return;
    if (e.target === librarySourcesDialog) discardLibrarySourceDialog();
  });
}
if ($("btnLibrarySourcesClose")) {
  $("btnLibrarySourcesClose").onclick = function () {
    discardLibrarySourceDialog();
  };
}
if ($("btnLibrarySourcesSave")) {
  $("btnLibrarySourcesSave").onclick = function () {
    saveLibrarySourceDialog();
  };
}
if ($("btnLibrarySourcesSelectAll")) {
  $("btnLibrarySourcesSelectAll").onclick = function () {
    librarySourceDraft.forEach(function (s, i) {
      librarySourceDraft[i].enabled = true;
    });
    renderLibrarySourceList();
    renderLibrarySourceSummary();
  };
}
if ($("btnLibrarySourcesSelectNone")) {
  $("btnLibrarySourcesSelectNone").onclick = function () {
    librarySourceDraft.forEach(function (s, i) {
      librarySourceDraft[i].enabled = false;
    });
    renderLibrarySourceList();
    renderLibrarySourceSummary();
  };
}

$("btnSave").onclick = async () => {
  try {
    await saveScrobble();
    await refresh({ flash: "播放记录设置已保存", flashCls: "ok", reset: ["scrobble"], saved: "scrobble" });
  } catch (e) {
    setFlash("保存失败: " + e.message, "err");
  }
};

$("btnLogin").onclick = async () => {
  try {
    await saveAuth();
    const res = await apiPost("/api/login", {
      username: $("username").value.trim(),
      password: $("password").value,
    });
    $("password").value = "";
    if (!res.ok) throw new Error(res.error || "连接失败");
    $("credsNextHint").classList.add("hidden");
    hideWaiting();
    await refresh({ flash: "已连接 @" + (res.username || ""), flashCls: "ok" });
  } catch (e) {
    setFlash("连接失败: " + friendlyLogMessage(e.message), "err");
    await refresh({ keepFlash: true }).catch(() => {});
  }
};

$("btnDisconnect").onclick = async () => {
  if (!window.confirm("确定断开 Last.fm？")) return;
  await apiPost("/api/logout", {});
  await refresh({ flash: "已断开连接", flashCls: "muted" });
};

function flashOkTo(res, fallback) {
  const to = res && res.okTo ? String(res.okTo) : "";
  return to ? fallback + " → " + to : fallback;
}

$("btnNp").onclick = async () => {
  try {
    const res = await apiPost("/api/test/nowplaying", {});
    if (!res.ok) throw new Error(res.error || "failed");
    await refresh({ flash: flashOkTo(res, "测正在播放：已发送"), flashCls: "ok" });
  } catch (e) {
    setFlash("测正在播放失败: " + friendlyLogMessage(e.message), "err");
    await refresh({ keepFlash: true }).catch(() => {});
  }
};

$("btnSc").onclick = async () => {
  try {
    const res = await apiPost("/api/test/scrobble", {});
    if (!res.ok) throw new Error(res.error || "failed");
    await refresh({ flash: flashOkTo(res, "测记录播放：已发送"), flashCls: "ok" });
  } catch (e) {
    setFlash("测记录播放失败: " + friendlyLogMessage(e.message), "err");
    await refresh({ keepFlash: true }).catch(() => {});
  }
};

$("btnLove").onclick = async () => {
  try {
    const res = await doLove("love");
    await refresh({
      flash: flashOkTo(res, "已标为喜欢：" + res.artist + " — " + res.title),
      flashCls: "ok",
    });
  } catch (e) {
    setFlash("标为喜欢失败: " + friendlyLogMessage(e.message), "err");
    await refresh({ keepFlash: true }).catch(() => {});
  }
};

$("btnUnlove").onclick = async () => {
  try {
    const res = await doLove("unlove");
    await refresh({
      flash: flashOkTo(res, "已取消喜欢：" + res.artist + " — " + res.title),
      flashCls: "ok",
    });
  } catch (e) {
    setFlash("取消喜欢失败: " + friendlyLogMessage(e.message), "err");
    await refresh({ keepFlash: true }).catch(() => {});
  }
};

async function loveProbe(kind) {
  const artist = $("loveArtist").value.trim();
  const title = $("loveTitle").value.trim();
  if (!artist || !title) {
    setFlash("请填写艺人与曲名，或先播放一首歌后用上方按钮。", "warn");
    return;
  }
  try {
    const res = await doLove(kind, { artist, title });
    const verb = kind === "love" ? "已标为喜欢" : "已取消喜欢";
    await refresh({
      flash: flashOkTo(res, verb + "：" + res.artist + " — " + res.title),
      flashCls: "ok",
    });
  } catch (e) {
    setFlash((kind === "love" ? "标为喜欢" : "取消喜欢") + "失败: " + friendlyLogMessage(e.message), "err");
    await refresh({ keepFlash: true }).catch(() => {});
  }
}

$("btnLoveProbe").onclick = () => loveProbe("love");
$("btnUnloveProbe").onclick = () => loveProbe("unlove");

["lovedSyncTargetFavorites", "lovedSyncTargetPlaylist", "lovedScheduleEnabled", "lovedScheduleIntervalHours", "lovedPlaylistName"].forEach((id) => {
  const el = $(id);
  if (!el) return;
  el.addEventListener("change", () => {
    updateLovedTargetVisibility();
    markDirty("loved");
  });
  if (el.tagName === "INPUT" && el.type === "text") {
    el.addEventListener("input", () => markDirty("loved"));
  }
});

if ($("btnSaveLovedSettings")) $("btnSaveLovedSettings").onclick = async () => {
  try {
    await saveLovedSettings();
    await refresh({ flash: "同步设置已保存", flashCls: "ok", reset: ["loved"], saved: "loved" });
  } catch (e) {
    setFlash("保存同步设置失败: " + friendlyLogMessage(e.message), "err");
    await refresh({ keepFlash: true }).catch(() => {});
  }
};

if ($("lovedWritebackEnabled")) {
  $("lovedWritebackEnabled").addEventListener("change", () => {
    applyWritebackTargetsVisibility();
    markDirty("writeback");
  });
}

if ($("btnSaveWriteback")) $("btnSaveWriteback").onclick = async () => {
  try {
    const res = await saveWritebackSetting();
    if (!res.ok) throw new Error(res.error || "保存失败");
    let flash = "写回设置已保存";
    let cls = "ok";
    if (res.lovedWritebackEnabled) {
      if (res.snapshotInitialized) {
        flash = res.writebackReopened
          ? "已重新记下当前喜欢。关闭期间的改动不会补写到" + writebackTargetsLabel() + "。"
          : "已记下当前喜欢。之后在「收藏」里的改动会写回" + writebackTargetsLabel() + "。";
      } else if (res.snapshotError) {
        flash =
          "开关已打开，但还没记下当前喜欢：" +
          res.snapshotError +
          "。记下之前即时写回可能不完整，可点上方「立即同步喜欢」再试（这次只记起点，不会改歌）。";
        cls = "warn";
      }
    }
    await refresh({ flash, flashCls: cls, reset: ["writeback"], saved: "writeback" });
  } catch (e) {
    setFlash("保存写回设置失败: " + friendlyLogMessage(e.message), "err");
    await refresh({ keepFlash: true }).catch(() => {});
  }
};

$("btnSyncLoved").onclick = async () => {
  const gate = ui.canRunLovedSync
    ? ui.canRunLovedSync({
        connected: connectionState((lastStatus && lastStatus.status) || {}) === "connected",
        dirty: dirty.loved,
        form: { target: lovedSyncTargetValue() },
      })
    : { ok: !dirty.loved, reason: "请先保存同步设置" };
  if (!gate.ok) {
    setFlash(gate.reason, "warn");
    return;
  }
  const wb = lastWritebackSettings || {};
  const lovedSaved = savedSnap.loved || {};
  const settingsFallback = wb || {};
  const confirmPlan = ui.lovedSyncConfirmPlan
    ? ui.lovedSyncConfirmPlan({
        lovedWritebackEnabled: wb.lovedWritebackEnabled,
        lastfmWritebackEnabled: wb.lastfmWritebackEnabled,
        target: savedSnap.loved ? savedSnap.loved.target : lovedSyncTargetValue(),
        sourceMode:
          lovedSaved.sourceMode !== undefined
            ? lovedSaved.sourceMode
            : settingsFallback.lovedSourceMode === "fallback"
              ? "fallback"
              : "single",
        preferred:
          lovedSaved.preferred !== undefined
            ? lovedSaved.preferred
            : settingsFallback.lovedPreferredAccount === "listenbrainz"
              ? "listenbrainz"
              : "lastfm",
      })
    : { needOverwriteConfirm: true };
  if (confirmPlan.needOverwriteConfirm) {
    const dest = currentLovedDestLabel();
    const src = lovedPreferredLabel();
    const okConfirm = window.confirm(
      "将用" +
        src +
        "的喜欢覆盖" +
        dest +
        "。只在 Songloft 点过、来源没有的喜欢可能会被拿掉。确定继续？"
    );
    if (!okConfirm) return;
  }
  const btn = $("btnSyncLoved");
  btn.disabled = true;
  try {
    setFlash("正在同步" + lovedPreferredLabel() + "喜欢到" + currentLovedDestLabel() + "…", "muted");
    const res = await apiPost("/api/loved-playlist/sync", {});
    if (!res.ok) throw new Error(res.error || "同步失败");
    await refresh({
      flash: "喜欢已同步到" + currentLovedDestLabel() + (res.last ? "" : "：" + (res.summary || "")),
      flashCls: "ok",
    });
  } catch (e) {
    setFlash("喜欢同步失败: " + friendlyLogMessage(e.message), "err");
    await refresh({ keepFlash: true }).catch(() => {});
  }
};

$("btnLoveTest").onclick = async () => {
  try {
    const res = await apiPost("/api/test/love", {});
    if (!res.ok) throw new Error(res.error || "failed");
    await refresh({
      flash: flashOkTo(res, "喜欢测试已发送：" + res.artist + " — " + res.title),
      flashCls: "ok",
    });
  } catch (e) {
    setFlash("喜欢测试失败: " + friendlyLogMessage(e.message), "err");
    await refresh({ keepFlash: true }).catch(() => {});
  }
};

$("btnUnloveTest").onclick = async () => {
  try {
    const res = await apiPost("/api/test/unlove", {});
    if (!res.ok) throw new Error(res.error || "failed");
    await refresh({
      flash: flashOkTo(res, "取消喜欢测试已发送：" + res.artist + " — " + res.title),
      flashCls: "ok",
    });
  } catch (e) {
    setFlash("取消喜欢测试失败: " + friendlyLogMessage(e.message), "err");
    await refresh({ keepFlash: true }).catch(() => {});
  }
};

document.addEventListener("DOMContentLoaded", () => {
  applyLovedScheduleIntervalEnabled();
  applyWritebackTargetsVisibility();
  refresh().catch((e) => setFlash(String(e), "err"));
});

if ($("statsSyncHardCap")) {
  $("statsSyncHardCap").addEventListener("input", () => markDirty("stats"));
  $("statsSyncHardCap").addEventListener("change", () => markDirty("stats"));
}
if ($("statsScheduleEnabled")) {
  $("statsScheduleEnabled").addEventListener("change", () => markDirty("stats"));
}

$("btnSaveStatsSettings") && ($("btnSaveStatsSettings").onclick = async () => {
  try {
    const raw = $("statsSyncHardCap") ? $("statsSyncHardCap").value : "500";
    const enabled = $("statsScheduleEnabled") ? $("statsScheduleEnabled").checked : false;
    await apiPost("/api/settings", {
      statsSyncHardCap: Number(raw),
      statsScheduleEnabled: !!enabled,
      statsScheduleIntervalHours: 24,
      statsSourceMode: $("statsSourceMode") ? $("statsSourceMode").value : "single",
      statsPreferredAccount: $("statsPreferredAccount")
        ? $("statsPreferredAccount").value
        : "lastfm",
    });
    await refresh({ flash: "统计设置已保存", flashCls: "ok", reset: ["stats"], saved: "stats" });
  } catch (e) {
    setFlash("保存统计设置失败: " + friendlyLogMessage(e.message), "err");
  }
});

$("btnSyncStats") && ($("btnSyncStats").onclick = async () => {
  const gate = ui.canRunStatsSync
    ? ui.canRunStatsSync({ available: statsPluginAvailable, connected: !statsNeedConnection, dirty: dirty.stats })
    : { ok: !dirty.stats, reason: "请先保存统计设置" };
  if (!gate.ok) {
    setFlash(gate.reason, "warn");
    return;
  }
  const btn = $("btnSyncStats");
  if (btn) btn.disabled = true;
  const fullBtn = $("btnSyncStatsFull");
  if (fullBtn) fullBtn.disabled = true;
  try {
    setFlash("正在同步" + statsPreferredLabel() + " → 播放统计…", "muted");
    const res = await apiPost("/api/stats-sync", {});
    if (!res || res.ok === false) {
      throw new Error((res && (res.error || res.summary)) || "同步失败");
    }
    await refresh({
      flash: "播放统计已同步",
      flashCls: "ok",
    });
  } catch (e) {
    setFlash("播放统计同步失败: " + friendlyLogMessage(e.message), "err");
    try { await loadStatsSync(); } catch (_) {}
  } finally {
    applyStatsControls();
  }
});

$("btnSyncStatsFull") && ($("btnSyncStatsFull").onclick = async () => {
  const gate = ui.canRunStatsSync
    ? ui.canRunStatsSync({ available: statsPluginAvailable, connected: !statsNeedConnection, dirty: dirty.stats })
    : { ok: !dirty.stats, reason: "请先保存统计设置" };
  if (!gate.ok) {
    setFlash(gate.reason, "warn");
    return;
  }
  const btn = $("btnSyncStats");
  if (btn) btn.disabled = true;
  const fullBtn = $("btnSyncStatsFull");
  if (fullBtn) fullBtn.disabled = true;
  try {
    setFlash("尽量同步已开始…", "muted");
    const res = await apiPost("/api/stats-sync", { mode: "full" });
    if (res && res.accepted) {
      const prevTs = res.last && res.last.ts;
      let outcome = "";
      let finalSummary = res.summary || "";
      for (let i = 0; i < 180; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        const st = await apiGet("/api/stats-sync");
        if (!st) {
          setFlash("尽量同步进行中… (" + ((i + 1) * 2) + "s)", "muted");
          continue;
        }
        const running = !!st.running;
        const ts = st.last && st.last.ts;
        const tsChanged = !!(ts && ts !== prevTs);
        if (!running) {
          finalSummary = st.summary || finalSummary;
          if (tsChanged) {
            outcome = st.last && st.last.ok === false ? "fail" : "ok";
            break;
          }
          if (i > 2) {
            outcome = "skipped";
            break;
          }
        }
        setFlash("尽量同步进行中… (" + ((i + 1) * 2) + "s)", "muted");
      }
      if (outcome === "ok") {
        await refresh({ flash: "尽量同步完成", flashCls: "ok" });
      } else if (outcome === "fail") {
        await refresh({ flash: "尽量同步失败：" + finalSummary, flashCls: "err" });
      } else if (outcome === "skipped") {
        await refresh({ flash: "尽量同步未执行（忙或已跳过）：" + finalSummary, flashCls: "err" });
      } else {
        await refresh({ flash: "尽量同步仍在进行或超时，请稍后查看最近记录：" + finalSummary, flashCls: "muted" });
      }
    } else {
      await refresh({
        flash: "尽量同步未开始（忙）：" + (res.summary || res.reason || ""),
        flashCls: "err",
      });
    }
  } catch (e) {
    setFlash("尽量同步失败: " + friendlyLogMessage(e.message), "err");
    try { await loadStatsSync(); } catch (_) {}
  } finally {
    applyStatsControls();
  }
});

if ($("btnSaveAuthInline")) {
  $("btnSaveAuthInline").onclick = async () => {
    try {
      const body = {};
      const key = $("apiKeyInline") ? $("apiKeyInline").value.trim() : "";
      const secret = $("apiSecretInline") ? $("apiSecretInline").value.trim() : "";
      if (key) body.apiKey = key;
      if (secret) body.apiSecret = secret;
      if (!body.apiKey || !body.apiSecret) {
        setFlash("请填写 API Key 和 Shared Secret。", "warn");
        return;
      }
      await apiPost("/api/settings", body);
      if ($("apiKeyInline")) $("apiKeyInline").value = "";
      if ($("apiSecretInline")) $("apiSecretInline").value = "";
      await refresh({ flash: "应用凭证已保存。下一步：连接 Last.fm。", flashCls: "warn" });
    } catch (e) {
      setFlash("保存凭证失败: " + friendlyLogMessage(e.message), "err");
    }
  };
}

function openLbConnectPanel() {
  const panel = $("lbConnectPanel");
  if (!panel) return;
  panel.classList.remove("hidden");
  panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
  if ($("lbToken")) $("lbToken").focus();
}

if ($("btnLbConnectCta")) {
  $("btnLbConnectCta").onclick = () => openLbConnectPanel();
}

if ($("btnLbConnect")) {
  $("btnLbConnect").onclick = async () => {
    try {
      const token = $("lbToken") ? $("lbToken").value.trim() : "";
      const res = await apiPost("/api/listenbrainz/connect", { token });
      if (!res.ok) throw new Error(res.error || "连接失败");
      if ($("lbToken")) $("lbToken").value = "";
      await refresh({ flash: "已连接 ListenBrainz @" + (res.username || ""), flashCls: "ok" });
    } catch (e) {
      setFlash("ListenBrainz 连接失败: " + friendlyLogMessage(e.message), "err");
    }
  };
}

if ($("btnLbDisconnect")) {
  $("btnLbDisconnect").onclick = async () => {
    if (!window.confirm("确定断开 ListenBrainz？")) return;
    try {
      await apiPost("/api/listenbrainz/disconnect", {});
      await refresh({ flash: "已断开 ListenBrainz", flashCls: "muted" });
    } catch (e) {
      setFlash("断开失败: " + friendlyLogMessage(e.message), "err");
    }
  };
}

if ($("btnDisableWritebackPro")) {
  $("btnDisableWritebackPro").onclick = async () => {
    if ($("lovedWritebackEnabled")) $("lovedWritebackEnabled").checked = false;
    try {
      await saveWritebackSetting();
      await refresh({ flash: "已关闭收藏写回", flashCls: "ok", reset: ["writeback"], saved: "writeback" });
    } catch (e) {
      setFlash(friendlyLogMessage(e.message), "err");
    }
  };
}

if ($("btnDisableLovedSchedulePro")) {
  $("btnDisableLovedSchedulePro").onclick = async () => {
    if ($("lovedScheduleEnabled")) $("lovedScheduleEnabled").checked = false;
    try {
      await saveLovedSettings();
      await refresh({ flash: "已关闭喜欢定时同步", flashCls: "ok", reset: ["loved"], saved: "loved" });
    } catch (e) {
      setFlash(friendlyLogMessage(e.message), "err");
    }
  };
}

if ($("btnDisableStatsSchedulePro")) {
  $("btnDisableStatsSchedulePro").onclick = async () => {
    if ($("statsScheduleEnabled")) $("statsScheduleEnabled").checked = false;
    try {
      await apiPost("/api/settings", { statsScheduleEnabled: false });
      await refresh({ flash: "已关闭统计定时同步", flashCls: "ok", reset: ["stats"], saved: "stats" });
    } catch (e) {
      setFlash(friendlyLogMessage(e.message), "err");
    }
  };
}

if ($("btnStatsSwitchSource")) {
  $("btnStatsSwitchSource").onclick = () => {
    const wrap = $("statsSourceWrap");
    if (wrap) {
      wrap.classList.remove("hidden");
      wrap.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
    if ($("statsSourceMode")) $("statsSourceMode").focus();
  };
}

["lovedScheduleEnabled", "lovedSourceMode", "lovedPreferredAccount"].forEach((id) => {
  if ($(id)) {
    $(id).addEventListener("change", () => {
      if (id === "lovedScheduleEnabled") applyLovedScheduleIntervalEnabled();
      markDirty("loved");
    });
  }
});
["writebackTargetLastfm", "writebackTargetListenbrainz"].forEach((id) => {
  if ($(id)) $(id).addEventListener("change", () => markDirty("writeback"));
});
["statsSourceMode", "statsPreferredAccount", "statsScheduleEnabled"].forEach((id) => {
  if ($(id)) $(id).addEventListener("change", () => markDirty("stats"));
});

window.addEventListener("beforeunload", (e) => {
  if (!anyDirty()) return;
  e.preventDefault();
  e.returnValue = "";
});
