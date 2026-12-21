import { createRouter, jsonResponse } from "@songloft/plugin-sdk";
import type { HTTPRequest, HTTPResponse } from "@songloft/plugin-sdk";
import { LastFmScrobbler } from "./scrobbler";
import { friendlyListenBrainzError, ListenBrainzScrobbler } from "./scrobbler/listenbrainz";
import { refreshScrobbler, getScrobbler, getLastPlayCache } from "./engine";
import {
  appendLog,
  appendScrobbleRecord,
  clearSession,
  clearWritebackSnapshot,
  friendlyLastFmError,
  isInvalidSessionError,
  loadLog,
  loadLovedPlaylistSync,
  loadLovedSchedule,
  loadScrobbleRecords,
  loadSettings,
  loadStatsSyncState,
  loadWritebackMeta,
  loadWritebackSnapshot,
  markSessionInvalid,
  normalizeLovedSyncTarget,
  publicStatus,
  saveLovedSchedule,
  saveStatsSchedule,
  saveSettings,
  saveWritebackMeta,
} from "./store";
import { resolveLovedPlaylistName, formatLovedSyncSummary } from "./loved-playlist";
import { runLovedPlaylistSync } from "./loved-sync-run";
import { lovedScheduler, normalizeIntervalHours } from "./loved-schedule";
import {
  getWritebackService,
  hostPlaylistSongsChangeSupported,
  initWritebackSnapshot,
  syncWritebackSubscription,
  resumeWritebackQueue,
} from "./writeback-service";
import { HOST_EVENT_STATUS_LINE, HOST_EVENT_SUPPORT_HINT } from "./writeback";
import {
  formatStatsSyncSummary,
  normalizeHardCap,
  STATS_SYNC_DEFAULT_HARD_CAP,
  STATS_SYNC_FULL_HARD_CAP,
  STATS_SYNC_MAX_HARD_CAP,
} from "./stats-sync";
import { runStatsSync, enqueueFullStatsSync, isStatsSyncBusy, isFullStatsSyncQueued } from "./stats-sync-run";
import { statsScheduler } from "./stats-schedule";
import { probeStatsAvailable } from "./stats-client";
import {
  normalizeLovedPreferredAccount,
  normalizeLovedSourceMode,
  normalizeScrobbleTargets,
  normalizeStatsPreferredAccount,
  normalizeStatsSourceMode,
} from "./accounts";
import {
  clearListenBrainzClient,
  refreshAccountClients,
  submitListenFanout,
  submitLoveFanout,
  summarizeFanout,
  summarizeFanoutOk,
} from "./submit";
import {
  deriveOnlyMiot,
  normalizeScrobbleSources,
  sourcesFromLegacyOnlyMiot,
} from "./source-filter";
import {
  applyPluginDisplayNamesToLibrarySources,
  detectLibrarySourcesFromHost,
  fetchInstalledPluginIcons,
  fetchInstalledPluginNames,
  legacyFlagsFromLibrarySources,
  librarySourcesForPersistence,
  normalizeLibrarySourcesForStore,
  type LibrarySourceListEntry,
} from "./library-sources";

const router = createRouter();

const STATS_PLUGIN_UNAVAILABLE = "请先安装并启用官方「播放统计」插件";

function readJson(req: HTTPRequest): Record<string, unknown> {
  const body = req.body;
  if (!body) return {};
  if (typeof body === "object") return body as Record<string, unknown>;
  if (typeof body === "string") {
    try {
      return JSON.parse(body) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return {};
}

function statusMessage(settings: Awaited<ReturnType<typeof loadSettings>>): string {
  if (!settings.apiKey || !settings.apiSecret) {
    return "请先在「应用凭证（高级）」填写 API Key 与 Shared Secret";
  }
  if (!settings.sessionKey && settings.needsReconnect) {
    return "连接已失效，请重新连接账号";
  }
  if (!settings.sessionKey) {
    return "尚未连接账号";
  }
  return "已连接，可同步播放";
}

function isWritebackConnectSnapshotError(err?: string): boolean {
  const text = String(err || "").trim();
  if (!text) return true;
  if (/^请先连接(账号|ListenBrainz)/.test(text)) return true;
  if (/否则无法记下起点/.test(text)) return true;
  return false;
}

function writebackBaselinePendingLine(snapshotError?: string): string {
  if (isWritebackConnectSnapshotError(snapshotError)) {
    return "已开启，但还没记下当前喜欢，请先连接账号。";
  }
  const err = String(snapshotError || "").trim().replace(/[。．.]+$/, "");
  return `已开启，但还没记下当前喜欢：${err}。`;
}

const WRITEBACK_PRO_STOPPED_LINE =
  "写回已停止：写回目标现在不能写回。可以关闭写回，或换个目标。";

async function buildWritebackStatusPayload(settings: Awaited<ReturnType<typeof loadSettings>>) {
  const supported = hostPlaylistSongsChangeSupported();
  const snapshot = await loadWritebackSnapshot();
  const meta = await loadWritebackMeta();
  const runtime = getWritebackService().runtimeStatus();
  const enabled = settings.lovedWritebackEnabled === true;
  let statusLine = "未开启";
  if (!supported) {
    statusLine = HOST_EVENT_STATUS_LINE;
  } else if (!enabled) {
    statusLine = "未开启";
  } else if (settings.needsReconnect || (!settings.sessionKey && meta.paused)) {
    statusLine = "写回已暂停：连接已失效，请重新连接账号。";
  } else if (runtime.queuePaused || meta.paused) {
    statusLine = "写回已暂停：连接已失效，请重新连接账号。";
  } else if (!snapshot) {
    statusLine = writebackBaselinePendingLine(meta.snapshotError);
  } else if (runtime.deferReason === "busy") {
    statusLine = "这次没写上，稍后会自动重试。";
  } else if (runtime.deferReason === "stopped") {
    statusLine = WRITEBACK_PRO_STOPPED_LINE;
  } else if (runtime.deferReason === "retry" || runtime.queueSize > 0) {
    statusLine = "刚才有改动没写上，正在稍后重试";
  } else if (meta.lastResultOk === false && meta.lastError) {
    statusLine = `写回失败：${meta.lastError}`;
  } else {
    statusLine =
      `已开启，从 ${new Date(snapshot.ts).toLocaleString()} 开始记录。` +
      (snapshot.truncated ? " 喜欢列表当时没读全，之后会分批补上。" : "");
  }
  return {
    playlistSongsChangeSupported: supported,
    writebackHostHint: supported ? "" : HOST_EVENT_SUPPORT_HINT,
    lovedWritebackEnabled: enabled,
    writebackHasBaseline: !!snapshot,
    writebackBaselineAt: snapshot?.ts ?? null,
    writebackSnapshotError: meta.snapshotError || "",
    writebackQueueSize: runtime.queueSize,
    writebackQueuePaused: runtime.queuePaused || meta.paused,
    writebackDeferReason: runtime.deferReason,
    writebackLastError: meta.lastError || runtime.lastError || "",
    writebackLastResultOk: meta.lastResultOk,
    writebackOpenedOnce: meta.openedOnce,
    writebackStatusLine: statusLine,
  };
}

router.get("/api/status", async () => {
  const settings = await loadSettings();
  return jsonResponse({
    ok: true,
    status: publicStatus(settings),
    message: statusMessage(settings),
    lastPlay: getLastPlayCache(),
  });
});

router.get("/api/library-sources/icons", async () => {
  const icons = await fetchInstalledPluginIcons();
  return jsonResponse({ ok: true, icons });
});

router.post("/api/library-sources/detect", async (req) => {
  const body = readJson(req);
  const settings = await loadSettings();
  const current: LibrarySourceListEntry[] = normalizeLibrarySourcesForStore(
    body.librarySources ?? body.current
  );
  try {
    const result = await detectLibrarySourcesFromHost(current, {
      scrobbleLocal: settings.scrobbleLocal !== false,
      scrobbleNetwork: settings.scrobbleNetwork !== false,
      skipNetworkWithoutMeta: settings.skipNetworkWithoutMeta !== false,
    });
    return jsonResponse({
      ok: true,
      librarySources: result.entries,
      isFirst: result.isFirst,
      newCount: result.newCount,
      total: result.total,
    });
  } catch (e) {
    await appendLog("warn", `library source detect failed: ${String(e)}`);
    return jsonResponse({ ok: false, error: "检测失败" }, 500);
  }
});

router.get("/api/settings", async () => {
  const settings = await loadSettings();
  const pluginNames = await fetchInstalledPluginNames();
  const schedule = lovedScheduler.getState();
  const writeback = await buildWritebackStatusPayload(settings);
  return jsonResponse({
    // never echo apiKey/secret/session in clear — only set flags
    apiKeySet: !!settings.apiKey,
    apiSecretSet: !!settings.apiSecret,
    sessionKeySet: !!settings.sessionKey,
    username: settings.username,
    onlyMiot: settings.onlyMiot,
    scrobbleLocal: settings.scrobbleLocal !== false,
    scrobbleNetwork: settings.scrobbleNetwork !== false,
    skipNetworkWithoutMeta: settings.skipNetworkWithoutMeta !== false,
    skipNetworkVideo: settings.skipNetworkVideo !== false,
    librarySourceFilterActive: settings.librarySourceFilterActive === true,
    librarySources: applyPluginDisplayNamesToLibrarySources(
      settings.librarySources ?? [],
      pluginNames
    ),
    scrobbleSources: settings.scrobbleSources,
    enabled: settings.enabled,
    needsReconnect: settings.needsReconnect === true,
    minDurationSec: settings.minDurationSec,
    delayPercent: settings.delayPercent,
    delayMaxSec: settings.delayMaxSec,
    lovedSyncTarget: normalizeLovedSyncTarget(settings.lovedSyncTarget),
    lovedPlaylistName: resolveLovedPlaylistName(settings.lovedPlaylistName),
    ...writeback,
    lovedScheduleEnabled: !!schedule.enabled,
    lovedScheduleIntervalHours: schedule.intervalHours,
    lovedScheduleLastSuccessAt: schedule.lastSuccessAt,
    lovedScheduleNextDueAt: schedule.nextDueAt,
    statsSyncHardCap: normalizeHardCap(settings.statsSyncHardCap),
    statsScheduleEnabled: !!statsScheduler.getState().enabled,
    statsScheduleIntervalHours: statsScheduler.getState().intervalHours,
    statsScheduleLastSuccessAt: statsScheduler.getState().lastSuccessAt,
    statsScheduleNextDueAt: statsScheduler.getState().nextDueAt,
    listenbrainzConnected: !!(settings.listenbrainzToken && settings.listenbrainzUsername),
    listenbrainzUsername: settings.listenbrainzUsername || "",
    scrobbleTargets: settings.scrobbleTargets,
    statsSourceMode: settings.statsSourceMode,
    statsPreferredAccount: settings.statsPreferredAccount,
    lovedSourceMode: settings.lovedSourceMode,
    lovedPreferredAccount: settings.lovedPreferredAccount,
    listenbrainzLovedSyncEnabled: settings.listenbrainzLovedSyncEnabled === true,
    lastfmWritebackEnabled: settings.lastfmWritebackEnabled !== false,
    listenbrainzWritebackEnabled: settings.listenbrainzWritebackEnabled === true,
    status: publicStatus(settings),
  });
});

router.post("/api/settings", async (req) => {
  const body = readJson(req);
  const cur = await loadSettings();
  const patch: Record<string, unknown> = {};
  if (typeof body.apiKey === "string" && body.apiKey.trim()) {
    patch.apiKey = body.apiKey.trim();
  }
  if (typeof body.apiSecret === "string" && body.apiSecret.trim()) {
    patch.apiSecret = body.apiSecret.trim();
  }
  if (typeof body.sessionKey === "string") {
    // allow pasting an existing session from form / parent agent
    patch.sessionKey = body.sessionKey.trim();
  }
  if (typeof body.username === "string") patch.username = body.username.trim();
  if (typeof body.scrobbleLocal === "boolean") patch.scrobbleLocal = body.scrobbleLocal;
  if (typeof body.scrobbleNetwork === "boolean") patch.scrobbleNetwork = body.scrobbleNetwork;
  if (typeof body.skipNetworkWithoutMeta === "boolean") {
    patch.skipNetworkWithoutMeta = body.skipNetworkWithoutMeta;
  }
  if (typeof body.skipNetworkVideo === "boolean") patch.skipNetworkVideo = body.skipNetworkVideo;
  if (Array.isArray(body.librarySources)) {
    const entries = librarySourcesForPersistence(
      normalizeLibrarySourcesForStore(body.librarySources)
    );
    patch.librarySources = entries;
    patch.librarySourceFilterActive = entries.length > 0;
    if (entries.length > 0) {
      const legacy = legacyFlagsFromLibrarySources(entries, {
        scrobbleLocal: cur.scrobbleLocal !== false,
        scrobbleNetwork: cur.scrobbleNetwork !== false,
        skipNetworkWithoutMeta: cur.skipNetworkWithoutMeta !== false,
      });
      patch.scrobbleLocal = legacy.scrobbleLocal;
      patch.scrobbleNetwork = legacy.scrobbleNetwork;
      patch.skipNetworkWithoutMeta = legacy.skipNetworkWithoutMeta;
    }
  }
  if (typeof body.librarySourceFilterActive === "boolean") {
    patch.librarySourceFilterActive = body.librarySourceFilterActive;
  }
  if (Array.isArray(body.scrobbleTargets)) {
    patch.scrobbleTargets = normalizeScrobbleTargets(body.scrobbleTargets);
  }
  if (typeof body.statsSourceMode === "string") {
    patch.statsSourceMode = normalizeStatsSourceMode(body.statsSourceMode);
  }
  if (typeof body.statsPreferredAccount === "string") {
    patch.statsPreferredAccount = normalizeStatsPreferredAccount(body.statsPreferredAccount);
  }
  if (typeof body.lovedSourceMode === "string") {
    patch.lovedSourceMode = normalizeLovedSourceMode(body.lovedSourceMode);
  }
  if (typeof body.lovedPreferredAccount === "string") {
    patch.lovedPreferredAccount = normalizeLovedPreferredAccount(body.lovedPreferredAccount);
  }
  if (typeof body.lovedSourceMode === "string" || typeof body.lovedPreferredAccount === "string") {
    const mode = normalizeLovedSourceMode(
      (patch.lovedSourceMode as string) ?? cur.lovedSourceMode
    );
    const preferred = normalizeLovedPreferredAccount(
      (patch.lovedPreferredAccount as string) ?? cur.lovedPreferredAccount
    );
    patch.listenbrainzLovedSyncEnabled = preferred === "listenbrainz" || mode === "fallback";
  } else if (typeof body.listenbrainzLovedSyncEnabled === "boolean") {
    patch.listenbrainzLovedSyncEnabled = body.listenbrainzLovedSyncEnabled;
  }
  if (typeof body.lastfmWritebackEnabled === "boolean") {
    patch.lastfmWritebackEnabled = body.lastfmWritebackEnabled;
  }
  if (typeof body.listenbrainzWritebackEnabled === "boolean") {
    patch.listenbrainzWritebackEnabled = body.listenbrainzWritebackEnabled;
  }
  if (Array.isArray(body.scrobbleSources)) {
    const sources = normalizeScrobbleSources(body.scrobbleSources);
    patch.scrobbleSources = sources;
    patch.onlyMiot = deriveOnlyMiot(sources);
  } else if (typeof body.onlyMiot === "boolean") {
    // Legacy clients: map onlyMiot into scrobbleSources when sources not posted.
    const sources = sourcesFromLegacyOnlyMiot(body.onlyMiot);
    patch.scrobbleSources = sources;
    patch.onlyMiot = deriveOnlyMiot(sources);
  }
  if (typeof body.enabled === "boolean") patch.enabled = body.enabled;
  if (typeof body.minDurationSec === "number" || typeof body.minDurationSec === "string") {
    const n = Number(body.minDurationSec);
    if (Number.isFinite(n)) patch.minDurationSec = n;
  }
  if (typeof body.delayPercent === "number" || typeof body.delayPercent === "string") {
    const n = Number(body.delayPercent);
    if (Number.isFinite(n)) patch.delayPercent = n;
  }
  if (typeof body.delayMaxSec === "number" || typeof body.delayMaxSec === "string") {
    const n = Number(body.delayMaxSec);
    if (Number.isFinite(n)) patch.delayMaxSec = n;
  }
  if (typeof body.lovedSyncTarget === "string") {
    patch.lovedSyncTarget = normalizeLovedSyncTarget(body.lovedSyncTarget);
  }
  if (typeof body.lovedPlaylistName === "string") {
    // Persist raw (may be blank); resolve at sync/read time so empty → default.
    patch.lovedPlaylistName = body.lovedPlaylistName;
  }
  const writebackEnableRequested =
    typeof body.lovedWritebackEnabled === "boolean" && body.lovedWritebackEnabled === true;
  const writebackDisableRequested =
    typeof body.lovedWritebackEnabled === "boolean" && body.lovedWritebackEnabled === false;
  if (writebackEnableRequested && !hostPlaylistSongsChangeSupported()) {
    return jsonResponse(
      {
        ok: false,
        error: HOST_EVENT_SUPPORT_HINT,
        playlistSongsChangeSupported: false,
        writebackHostHint: HOST_EVENT_SUPPORT_HINT,
        writebackStatusLine: HOST_EVENT_STATUS_LINE,
      },
      400
    );
  }
  if (typeof body.lovedWritebackEnabled === "boolean") {
    patch.lovedWritebackEnabled = body.lovedWritebackEnabled;
  }
  if (typeof body.statsSyncHardCap === "number" || typeof body.statsSyncHardCap === "string") {
    patch.statsSyncHardCap = normalizeHardCap(body.statsSyncHardCap);
  }
  const schedulePatch: {
    enabled?: boolean;
    intervalHours?: number;
  } = {};
  const statsSchedulePatch: {
    enabled?: boolean;
    intervalHours?: 24;
  } = {};
  if (typeof body.statsScheduleEnabled === "boolean") {
    statsSchedulePatch.enabled = body.statsScheduleEnabled;
  }
  // Interval fixed at 24h for now; accept but normalize.
  if (
    typeof body.statsScheduleIntervalHours === "number" ||
    typeof body.statsScheduleIntervalHours === "string"
  ) {
    statsSchedulePatch.intervalHours = 24;
  }
  if (typeof body.lovedScheduleEnabled === "boolean") {
    schedulePatch.enabled = body.lovedScheduleEnabled;
  }
  if (
    typeof body.lovedScheduleIntervalHours === "number" ||
    typeof body.lovedScheduleIntervalHours === "string"
  ) {
    schedulePatch.intervalHours = normalizeIntervalHours(body.lovedScheduleIntervalHours);
  }
  const nextKey = typeof patch.apiKey === "string" ? (patch.apiKey as string) : cur.apiKey;
  const nextSecret =
    typeof patch.apiSecret === "string" ? (patch.apiSecret as string) : cur.apiSecret;
  const keyChanged = typeof patch.apiKey === "string" && nextKey !== cur.apiKey;
  const secretChanged = typeof patch.apiSecret === "string" && nextSecret !== cur.apiSecret;
  const pastingSession =
    typeof patch.sessionKey === "string" && (patch.sessionKey as string).length > 0;

  let sessionInvalidated = false;
  if ((keyChanged || secretChanged) && !pastingSession) {
    // Saving new App credentials invalidates the old user session.
    patch.sessionKey = "";
    patch.pendingToken = "";
    patch.needsReconnect = true;
    sessionInvalidated = !!(cur.sessionKey || cur.needsReconnect || cur.username);
  }

  // Explicit session paste counts as connected.
  if (pastingSession) {
    patch.needsReconnect = false;
  }

  const settings = await saveSettings(patch as any);
  await refreshScrobbler();

  // 首次打开写回：只记下起点（不追平历史差量）。失败不影响设置保存与开关，
  // 但完整起点落地前 syncWritebackSubscription 不会订阅。
  let snapshotInitialized = false;
  let snapshotError = "";
  let writebackReopened = false;
  if (writebackEnableRequested && !cur.lovedWritebackEnabled) {
    const metaBefore = await loadWritebackMeta();
    writebackReopened = metaBefore.openedOnce === true;
    const built = await initWritebackSnapshot();
    snapshotInitialized = built.ok;
    snapshotError = built.ok ? "" : built.reason;
  } else if (writebackDisableRequested && cur.lovedWritebackEnabled) {
    // 关闭：取消订阅、清除起点；关掉再打开会重新记起点。
    await clearWritebackSnapshot();
    const meta = await loadWritebackMeta();
    await saveWritebackMeta({
      ...meta,
      snapshotError: "",
      lastError: "",
      lastResultOk: null,
      paused: false,
      openedOnce: true,
    });
  }
  const subscribed = await syncWritebackSubscription();
  // 会话恢复后继续处理积压写回（失效期间不丢操作）。
  if (settings.lovedWritebackEnabled) {
    resumeWritebackQueue();
    const meta = await loadWritebackMeta();
    if (meta.paused) await saveWritebackMeta({ ...meta, paused: false });
  }

  let schedule = lovedScheduler.getState();
  if (schedulePatch.enabled !== undefined || schedulePatch.intervalHours !== undefined) {
    // Persist + rearm; first enable sets nextDue = now+interval (no immediate sync).
    // Enabling with null nextDue → applyState fills now+interval (no immediate sync).
    schedule = await lovedScheduler.applyState(schedulePatch, { rearm: true, persist: false });
    await saveLovedSchedule(schedule);
  }
  let statsSchedule = statsScheduler.getState();
  if (statsSchedulePatch.enabled !== undefined || statsSchedulePatch.intervalHours !== undefined) {
    statsSchedule = await statsScheduler.applyState(statsSchedulePatch, {
      rearm: true,
      persist: false,
    });
    await saveStatsSchedule(statsSchedule);
  }
  await appendLog(
    "info",
    sessionInvalidated ? "settings saved (session cleared; reconnect required)" : "settings saved"
  );
  const writeback = await buildWritebackStatusPayload(settings);
  return jsonResponse({
    ok: true,
    status: publicStatus(settings),
    sessionInvalidated,
    message: statusMessage(settings),
    ...writeback,
    writebackSubscribed: subscribed.subscribed,
    snapshotInitialized,
    snapshotError,
    writebackReopened,
    lovedScheduleEnabled: !!schedule.enabled,
    lovedScheduleIntervalHours: schedule.intervalHours,
    lovedScheduleLastSuccessAt: schedule.lastSuccessAt,
    lovedScheduleNextDueAt: schedule.nextDueAt,
    statsSyncHardCap: normalizeHardCap(settings.statsSyncHardCap),
    statsScheduleEnabled: !!statsSchedule.enabled,
    statsScheduleIntervalHours: statsSchedule.intervalHours,
    statsScheduleLastSuccessAt: statsSchedule.lastSuccessAt,
    statsScheduleNextDueAt: statsSchedule.nextDueAt,
  });
});

router.post("/api/login", async (req) => {
  const body = readJson(req);
  const username = typeof body.username === "string" ? body.username.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!username || !password) {
    return jsonResponse({ ok: false, error: "需要用户名与密码" }, 400);
  }
  const settings = await loadSettings();
  if (!settings.apiKey || !settings.apiSecret) {
    return jsonResponse({ ok: false, error: "请先保存应用凭证（API Key / Secret）" }, 400);
  }
  const client = new LastFmScrobbler({
    apiKey: settings.apiKey,
    apiSecret: settings.apiSecret,
  });
  try {
    const session = await client.getMobileSession(username, password);
    const next = await saveSettings({
      sessionKey: session.key,
      username: session.name,
      pendingToken: "",
      needsReconnect: false,
    });
    await refreshScrobbler();
    await appendLog("info", `connected as ${session.name}`);
    return jsonResponse({ ok: true, username: session.name, status: publicStatus(next) });
  } catch (e) {
    const msg = friendlyLastFmError(e);
    await appendLog("error", `login failed: ${msg}`);
    return jsonResponse({ ok: false, error: msg }, 400);
  }
});

router.post("/api/auth/web/start", async () => {
  const settings = await loadSettings();
  if (!settings.apiKey || !settings.apiSecret) {
    return jsonResponse({ ok: false, error: "请先保存应用凭证（API Key / Secret）" }, 400);
  }
  const client = new LastFmScrobbler({
    apiKey: settings.apiKey,
    apiSecret: settings.apiSecret,
  });
  try {
    const token = await client.getToken();
    await saveSettings({ pendingToken: token });
    const url = client.authUrl(token);
    return jsonResponse({ ok: true, token, url });
  } catch (e) {
    return jsonResponse({ ok: false, error: friendlyLastFmError(e) }, 400);
  }
});

router.post("/api/auth/web/finish", async () => {
  const settings = await loadSettings();
  if (!settings.apiKey || !settings.apiSecret || !settings.pendingToken) {
    return jsonResponse({ ok: false, error: "没有进行中的网页连接，请先点「连接 Last.fm」" }, 400);
  }
  const client = new LastFmScrobbler({
    apiKey: settings.apiKey,
    apiSecret: settings.apiSecret,
  });
  try {
    const session = await client.getSession(settings.pendingToken);
    const next = await saveSettings({
      sessionKey: session.key,
      username: session.name,
      pendingToken: "",
      needsReconnect: false,
    });
    await refreshScrobbler();
    await appendLog("info", `web-connected as ${session.name}`);
    return jsonResponse({ ok: true, username: session.name, status: publicStatus(next) });
  } catch (e) {
    const msg = friendlyLastFmError(e);
    await appendLog("error", `web connect finish failed: ${msg}`);
    return jsonResponse({ ok: false, error: msg }, 400);
  }
});

router.post("/api/logout", async () => {
  const next = await clearSession();
  await refreshScrobbler();
  await appendLog("info", "disconnected");
  return jsonResponse({ ok: true, status: publicStatus(next), message: statusMessage(next) });
});

/** Connect ListenBrainz with a user token from listenbrainz.org/settings. Never echo the token. */
router.post("/api/listenbrainz/connect", async (req) => {
  const body = readJson(req);
  const token = typeof body.token === "string" ? body.token.trim() : "";
  if (!token) {
    return jsonResponse({ ok: false, error: "请填写 ListenBrainz 用户令牌" }, 400);
  }
  const client = new ListenBrainzScrobbler({ token });
  try {
    const validated = await client.validateToken(token);
    if (!validated.valid || !validated.username) {
      return jsonResponse({ ok: false, error: "ListenBrainz 令牌无效，请重新填写" }, 400);
    }
    const next = await saveSettings({
      listenbrainzToken: token,
      listenbrainzUsername: validated.username,
      // Connecting must not auto-check outbound / stats / writeback / schedule.
    });
    await refreshAccountClients(next);
    await appendLog("info", `listenbrainz connected as ${validated.username}`);
    return jsonResponse({
      ok: true,
      username: validated.username,
      status: publicStatus(next),
    });
  } catch (e) {
    const msg = friendlyListenBrainzError(e);
    await appendLog("error", `listenbrainz connect failed: ${msg}`);
    return jsonResponse({ ok: false, error: msg }, 400);
  }
});

router.post("/api/listenbrainz/disconnect", async () => {
  const cur = await loadSettings();
  const next = await saveSettings({
    listenbrainzToken: "",
    listenbrainzUsername: "",
    lovedSourceMode: "single",
    lovedPreferredAccount: "lastfm",
    listenbrainzLovedSyncEnabled: false,
    lastfmWritebackEnabled: true,
    listenbrainzWritebackEnabled: false,
    scrobbleTargets: normalizeScrobbleTargets(
      cur.scrobbleTargets.filter((t) => t !== "listenbrainz")
    ),
  });
  clearListenBrainzClient();
  await appendLog("info", "listenbrainz disconnected");
  return jsonResponse({ ok: true, status: publicStatus(next) });
});

router.get("/api/log", async () => {
  const log = await loadLog();
  return jsonResponse({ ok: true, log });
});

/** Recent structured scrobble attempts (newest last; UI may reverse). */
router.get("/api/scrobbles", async () => {
  const records = await loadScrobbleRecords();
  const { buildScrobbleApiPayload } = await import("./scrobble-retry");
  const payload = await buildScrobbleApiPayload(records);
  return jsonResponse({ ok: true, max: 20, ...payload });
});

router.post("/api/scrobbles/retry", async (req) => {
  const body = readJson(req);
  const key = typeof body.key === "string" ? body.key.trim() : "";
  const id = typeof body.id === "string" ? body.id.trim() : key;
  if (!id) return jsonResponse({ ok: false, error: "缺少记录 id" }, 400);
  const records = await loadScrobbleRecords();
  const { retryScrobbleRecord } = await import("./scrobble-retry");
  const result = await retryScrobbleRecord(id, records);
  if (!result.ok) {
    return jsonResponse(
      { ok: false, error: result.error || "补推失败", expired: result.expired === true },
      400
    );
  }
  return jsonResponse({
    ok: true,
    success: result.success === true,
    reason: result.reason,
  });
});

router.post("/api/scrobbles/retry-all", async () => {
  const records = await loadScrobbleRecords();
  const { retryAllScrobbleRecords } = await import("./scrobble-retry");
  const result = await retryAllScrobbleRecords(records);
  return jsonResponse({ ok: true, succeeded: result.succeeded, remaining: result.remaining });
});

/** Manual dry-run helpers for when speaker play events are not used yet. */
router.post("/api/test/nowplaying", async (req) => {
  const body = readJson(req);
  const artist = typeof body.artist === "string" ? body.artist : "Songloft Test";
  const title = typeof body.title === "string" ? body.title : "Now Playing Probe";
  await refreshScrobbler();
  const fanout = await submitListenFanout("nowplaying", {
    artist,
    title,
    startedAtSec: Math.floor(Date.now() / 1000),
  });
  if (!fanout.anyReady) {
    return jsonResponse({ ok: false, error: "尚未连接账号：请先连接 Last.fm 或 ListenBrainz，并勾选「同时写到」" }, 400);
  }
  if (!fanout.anyOk) {
    const msg = summarizeFanout(fanout.results) || "发送失败";
    return jsonResponse({ ok: false, error: msg, results: fanout.results }, 400);
  }
  const okTo = summarizeFanoutOk(fanout.results);
  await appendLog("info", `test nowplaying → ${okTo}: ${artist} - ${title}`);
  return jsonResponse({ ok: true, results: fanout.results, okTo });
});

router.post("/api/test/scrobble", async (req) => {
  const body = readJson(req);
  const artist = typeof body.artist === "string" ? body.artist : "Songloft Test";
  const title = typeof body.title === "string" ? body.title : "Scrobble Probe";
  await refreshScrobbler();
  const fanout = await submitListenFanout("scrobble", {
    artist,
    title,
    startedAtSec: Math.floor(Date.now() / 1000) - 60,
  });
  if (!fanout.anyReady) {
    return jsonResponse({ ok: false, error: "尚未连接账号：请先连接 Last.fm 或 ListenBrainz，并勾选「同时写到」" }, 400);
  }
  if (!fanout.anyOk) {
    const msg = summarizeFanout(fanout.results) || "发送失败";
    await appendScrobbleRecord({ title, artist, ok: false, reason: msg, path: "test", source: "test" });
    return jsonResponse({ ok: false, error: msg, results: fanout.results }, 400);
  }
  const okTo = summarizeFanoutOk(fanout.results);
  const failNote = summarizeFanout(fanout.results);
  await appendScrobbleRecord({
    title,
    artist,
    ok: true,
    reason: failNote || undefined,
    path: "test",
    source: "test",
  });
  await appendLog("info", `test scrobble → ${okTo}: ${artist} - ${title}`);
  return jsonResponse({ ok: true, results: fanout.results, okTo });
});

/** Resolve artist/title: body override, else last play cache. */
function resolveTrack(body: Record<string, unknown>): { artist: string; title: string } | { error: string } {
  const bodyArtist = typeof body.artist === "string" ? body.artist.trim() : "";
  const bodyTitle = typeof body.title === "string" ? body.title.trim() : "";
  if (bodyArtist && bodyTitle) {
    return { artist: bodyArtist, title: bodyTitle };
  }
  const cached = getLastPlayCache();
  if (cached?.artist && cached?.title) {
    return { artist: cached.artist, title: cached.title };
  }
  return { error: "没有当前曲：先听一首歌，或在请求里带上 artist 与 title" };
}

/**
 * Manual love/unlove — independent of onlyMiot / early scrobble / flush / keep-alive.
 * Explicit user action; does not require settings.enabled.
 */
async function handleLoveAction(
  req: HTTPRequest,
  kind: "love" | "unlove"
): Promise<HTTPResponse> {
  const body = readJson(req);
  const track = resolveTrack(body);
  if ("error" in track) {
    return jsonResponse({ ok: false, error: track.error }, 400);
  }
  const { artist, title } = track;
  await refreshScrobbler();
  const fanout = await submitLoveFanout(kind, artist, title);
  if (!fanout.anyReady) {
    await appendScrobbleRecord({
      title,
      artist,
      ok: false,
      reason: "尚未连接账号",
      path: kind,
      source: "manual",
    });
    return jsonResponse({ ok: false, error: "尚未连接账号：请先连接 Last.fm 或 ListenBrainz" }, 400);
  }
  if (!fanout.anyOk) {
    const msg = summarizeFanout(fanout.results) || "发送失败";
    await appendScrobbleRecord({
      title,
      artist,
      ok: false,
      reason: msg,
      path: kind,
      source: "manual",
    });
    return jsonResponse({ ok: false, error: msg, artist, title, action: kind, results: fanout.results }, 400);
  }
  const settings = await loadSettings();
  const writebackOn = settings.lovedWritebackEnabled === true;
  const okTo = summarizeFanoutOk(fanout.results);
  const failNote = summarizeFanout(fanout.results);
  await appendScrobbleRecord({
    title,
    artist,
    ok: true,
    reason: failNote || undefined,
    path: kind,
    source: "manual",
  });
  // 诊断喜欢写到已连接账号，不改 Songloft「收藏」。
  // 写回开启且 Last.fm 成功时，记下对端变更，供下次对账用。
  let snapshotUpdated = false;
  let snapshotNote = "";
  const lastfmOk = fanout.results.some((r) => r.account === "lastfm" && r.ok);
  if (writebackOn && lastfmOk) {
    const noted = await getWritebackService().noteManualLove({ kind, artist, title });
    snapshotUpdated = noted.snapshotUpdated;
    snapshotNote = noted.reason || "";
  }
  return jsonResponse({
    ok: true,
    artist,
    title,
    action: kind,
    results: fanout.results,
    okTo,
    favoriteUpdated: false,
    favoriteNote: "诊断喜欢只改已连接账号，不会改 Songloft「收藏」",
    snapshotUpdated,
    snapshotNote,
  });
}

router.post("/api/love", async (req) => handleLoveAction(req, "love"));
router.post("/api/unlove", async (req) => handleLoveAction(req, "unlove"));

/** Manual probe with explicit artist/title (defaults like other test endpoints). */
router.post("/api/test/love", async (req) => {
  const body = readJson(req);
  const artist =
    typeof body.artist === "string" && body.artist.trim()
      ? body.artist.trim()
      : "Songloft Test";
  const title =
    typeof body.title === "string" && body.title.trim()
      ? body.title.trim()
      : "Love Probe";
  return handleLoveAction(
    { ...req, body: { ...body, artist, title } } as HTTPRequest,
    "love"
  );
});

router.post("/api/test/unlove", async (req) => {
  const body = readJson(req);
  const artist =
    typeof body.artist === "string" && body.artist.trim()
      ? body.artist.trim()
      : "Songloft Test";
  const title =
    typeof body.title === "string" && body.title.trim()
      ? body.title.trim()
      : "Love Probe";
  return handleLoveAction(
    { ...req, body: { ...body, artist, title } } as HTTPRequest,
    "unlove"
  );
});


/** Last Loved → Songloft destination (收藏 or custom playlist) sync summary + schedule. */
router.get("/api/loved-playlist", async () => {
  const last = await loadLovedPlaylistSync();
  const schedule = lovedScheduler.getState();
  return jsonResponse({
    ok: true,
    last,
    summary: formatLovedSyncSummary(last),
    schedule: {
      enabled: !!schedule.enabled,
      intervalHours: schedule.intervalHours,
      lastSuccessAt: schedule.lastSuccessAt,
      nextDueAt: schedule.nextDueAt,
    },
  });
});

/**
 * Sync Last.fm Loved tracks into the current destination (built-in 收藏 or a custom playlist).
 * Explicit user action — not gated by onlyMiot; isolated from scrobble/flush/keep-alive.
 * Shares exclusive lock + overwrite pipeline with the scheduled tick.
 */
router.post("/api/loved-playlist/sync", async () => {
  const result = await runLovedPlaylistSync("manual");
  if (result.skipped) {
    return jsonResponse(
      { ok: false, skipped: true, error: "skipped_busy", reason: "skipped_busy" },
      409
    );
  }
  if (!result.ok) {
    return jsonResponse(
      { ok: false, error: result.error, last: result.last, summary: result.summary },
      result.httpStatus || 400
    );
  }
  const schedule = lovedScheduler.getState();
  return jsonResponse({
    ok: true,
    last: result.last,
    summary: result.summary,
    playlistId: result.playlistId,
    created: result.created,
    playlistIdChanged: result.playlistIdChanged,
    truncated: result.truncated,
    unmatchedSamples: result.unmatchedSamples,
    schedule: {
      enabled: !!schedule.enabled,
      intervalHours: schedule.intervalHours,
      lastSuccessAt: schedule.lastSuccessAt,
      nextDueAt: schedule.nextDueAt,
    },
  });
});


/** Last.fm → stats sync summary + schedule for settings page. */
router.get("/api/stats-sync", async () => {
  const last = await loadStatsSyncState();
  const schedule = statsScheduler.getState();
  const settings = await loadSettings();
  const statsAvailable = await probeStatsAvailable();
  return jsonResponse({
    ok: true,
    last,
    summary: formatStatsSyncSummary(last as any),
    hardCap: normalizeHardCap(settings.statsSyncHardCap),
    defaultHardCap: STATS_SYNC_DEFAULT_HARD_CAP,
    fullHardCap: STATS_SYNC_FULL_HARD_CAP,
    maxHardCap: STATS_SYNC_MAX_HARD_CAP,
    running: isStatsSyncBusy(),
    statsAvailable,
    schedule: {
      enabled: !!schedule.enabled,
      intervalHours: schedule.intervalHours,
      lastSuccessAt: schedule.lastSuccessAt,
      nextDueAt: schedule.nextDueAt,
    },
  });
});

/**
 * Sync Last.fm recent scrobbles into stats PlayRecords via host-forward import.
 * Shares exclusive lock with Loved playlist sync (busy → 409).
 * Does not scrobble and does not write on local finish.
 * Body optional: { mode: "full" } →「尽量同步」(hardCap 5000, ignore watermark once).
 */
router.post("/api/stats-sync", async (req) => {
  const body = readJson(req);
  const mode = body.mode === "full" ? "full" : "incremental";
  const statsAvailable = await probeStatsAvailable();
  if (!statsAvailable) {
    return jsonResponse(
      { ok: false, error: STATS_PLUGIN_UNAVAILABLE, statsAvailable: false },
      503
    );
  }
  // Full backfill exceeds host ~30s plugin-call timeout → accept + run on timer.
  if (mode === "full") {
    const enq = enqueueFullStatsSync("manual");
    if (!enq.accepted) {
      return jsonResponse(
        { ok: false, skipped: true, error: "skipped_busy", reason: "skipped_busy" },
        409
      );
    }
    const last = await loadStatsSyncState();
    return jsonResponse({
      ok: true,
      accepted: true,
      mode: "full",
      running: true,
      last,
      summary: formatStatsSyncSummary(last as any),
      message: "尽量同步已开始，正在后台跑（请稍后刷新状态）",
    });
  }
  // Queued full backfill may not hold the lock yet — block incremental early (409).
  if (isStatsSyncBusy() || isFullStatsSyncQueued()) {
    return jsonResponse(
      { ok: false, skipped: true, error: "skipped_busy", reason: "skipped_busy" },
      409
    );
  }
  const result = await runStatsSync("manual", { mode });
  if (result.skipped) {
    return jsonResponse(
      { ok: false, skipped: true, error: "skipped_busy", reason: "skipped_busy" },
      409
    );
  }
  if (!result.ok) {
    return jsonResponse(
      { ok: false, error: result.error, last: result.last, summary: result.summary },
      result.httpStatus || 400
    );
  }
  const schedule = statsScheduler.getState();
  return jsonResponse({
    ok: true,
    last: result.last,
    summary: result.summary,
    schedule: {
      enabled: !!schedule.enabled,
      intervalHours: schedule.intervalHours,
      lastSuccessAt: schedule.lastSuccessAt,
      nextDueAt: schedule.nextDueAt,
    },
  });
});

export async function handleHTTP(req: HTTPRequest): Promise<HTTPResponse> {
  return await router.handle(req);
}

