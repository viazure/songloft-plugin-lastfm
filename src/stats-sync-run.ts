/** Shared recent-tracks → stats PlayRecord sync runner (manual + scheduled). */

import { refreshScrobbler } from "./engine";
import { lovedScheduler } from "./loved-schedule";
import {
  formatStatsSyncSummary,
  normalizeHardCap,
  syncRecentToStats,
  type StatsSyncResult,
  NEAR_WINDOW_STRATEGY,
  STATS_SYNC_FULL_HARD_CAP,
  resolvePersistWatermark,
} from "./stats-sync";
import { statsScheduler } from "./stats-schedule";
import {
  appendLog,
  appendScrobbleRecord,
  friendlyLastFmError,
  isInvalidSessionError,
  loadSettings,
  loadStatsSyncState,
  markSessionInvalid,
  saveStatsSyncState,
  type AccountId,
  type StatsSyncStored,
} from "./store";
import {
  normalizeStatsPreferredAccount,
  normalizeStatsSourceMode,
  shouldAdvanceStatsFallback,
  statsAccountOrder,
} from "./accounts";
import { isLastFmProRequiredError } from "./writeback";
import { friendlyListenBrainzError } from "./scrobbler/listenbrainz";
import { getListenBrainzClient, getLastFmClient, refreshAccountClients } from "./submit";

export type StatsSyncSource = "manual" | "scheduled";

/** incremental = settings hardCap + watermark; full = 尽量同步 (high cap, ignore watermark once). */
export type StatsSyncMode = "incremental" | "full";

export interface StatsSyncRunOptions {
  mode?: StatsSyncMode;
}

export interface StatsSyncRunOk {
  ok: true;
  skipped?: false;
  last: StatsSyncStored;
  summary: string;
  source: StatsSyncSource;
}

export interface StatsSyncRunFail {
  ok: false;
  skipped?: false;
  error: string;
  last: StatsSyncStored;
  summary: string;
  source: StatsSyncSource;
  httpStatus: number;
}

export interface StatsSyncRunSkipped {
  ok: false;
  skipped: true;
  reason: "skipped_busy";
  source: StatsSyncSource;
}

export type StatsSyncRunResult = StatsSyncRunOk | StatsSyncRunFail | StatsSyncRunSkipped;



function toStored(
  result: StatsSyncResult,
  hardCap: number,
  extra?: Partial<Pick<StatsSyncStored, "accountId" | "watermarksByAccount">>
): StatsSyncStored {
  const base: StatsSyncStored = {
    ts: result.ts,
    ok: result.ok,
    fetched: result.fetched,
    matched: result.matched,
    imported: result.imported,
    skippedNear: result.skippedNear,
    skippedExact: result.skippedExact,
    unmatched: result.unmatched,
    watermarkUts: result.watermarkUts,
    nearWindowStrategy: result.nearWindowStrategy || NEAR_WINDOW_STRATEGY,
    hardCap,
  };
  if (result.truncated) base.truncated = true;
  if (!result.ok && result.reason) base.reason = result.reason;
  else if (result.ok && result.unmatchedSamples?.length) {
    base.unmatchedSamples = result.unmatchedSamples;
  }
  if (extra?.accountId) base.accountId = extra.accountId;
  if (extra?.watermarksByAccount) base.watermarksByAccount = extra.watermarksByAccount;
  return base;
}

function watermarkForAccount(
  prev: StatsSyncStored | null,
  account: AccountId,
  fullMode: boolean
): number {
  if (fullMode) return 0;
  const by = prev?.watermarksByAccount?.[account];
  if (typeof by === "number" && Number.isFinite(by)) return Math.max(0, Math.floor(by));
  if (prev?.accountId === account) return prev.watermarkUts || 0;
  if (!prev?.accountId && account === "lastfm") return prev?.watermarkUts || 0;
  return 0;
}

async function executeStatsSync(
  source: StatsSyncSource,
  opts?: StatsSyncRunOptions
): Promise<StatsSyncRunOk | StatsSyncRunFail> {
  await refreshAccountClients();
  await refreshScrobbler();
  const settings = await loadSettings();
  const prev = await loadStatsSyncState();
  const mode: StatsSyncMode = opts?.mode === "full" ? "full" : "incremental";
  const effectiveMode: StatsSyncMode = source === "scheduled" ? "incremental" : mode;
  const hardCap =
    effectiveMode === "full"
      ? STATS_SYNC_FULL_HARD_CAP
      : normalizeHardCap(settings.statsSyncHardCap);
  const statsMode = normalizeStatsSourceMode(settings.statsSourceMode);
  const preferred = normalizeStatsPreferredAccount(settings.statsPreferredAccount);
  const order = statsAccountOrder({ mode: statsMode, preferred });

  // Preferred disconnected while saved as sole source → tell user to pick again.
  if (statsMode === "single" && preferred === "listenbrainz") {
    const lb = getListenBrainzClient();
    if (!lb || !(await lb.isReady())) {
      const reason = "原先选的来源已断开，请另选";
      const fail = toStored(
        {
          ok: false,
          ts: Date.now(),
          fetched: 0,
          matched: 0,
          imported: 0,
          skippedNear: 0,
          skippedExact: 0,
          unmatched: 0,
          watermarkUts: prev?.watermarkUts || 0,
          nearWindowStrategy: NEAR_WINDOW_STRATEGY,
          reason,
        },
        hardCap,
        {
          accountId: preferred,
          watermarksByAccount: prev?.watermarksByAccount,
        }
      );
      await saveStatsSyncState(fail);
      await appendScrobbleRecord({
        title: "播放统计同步",
        artist: "stats",
        ok: false,
        reason,
        path: "stats_sync",
        source,
      });
      return {
        ok: false,
        error: reason,
        last: fail,
        summary: formatStatsSyncSummary(fail as StatsSyncResult),
        source,
        httpStatus: 400,
      };
    }
  }

  let lastFailReason = "";
  let lastFailAccount: AccountId = preferred;
  let lastFailResult: StatsSyncResult | null = null;

  for (let i = 0; i < order.length; i++) {
    const account = order[i];
    const watermarkUts = watermarkForAccount(prev, account, effectiveMode === "full");

    if (account === "lastfm") {
      const client = getLastFmClient();
      if (!client || !(await client.isReady()) || !settings.username) {
        lastFailReason = !settings.username
          ? "尚未连接账号（缺少用户名）"
          : "Last.fm 未配置";
        lastFailAccount = account;
        if (
          shouldAdvanceStatsFallback({ mode: statsMode, reason: lastFailReason, account }) &&
          i < order.length - 1
        ) {
          continue;
        }
        break;
      }
      const result = await syncRecentToStats({
        scrobbler: client,
        username: settings.username,
        songsApi: songloft.songs,
        hardCap,
        watermarkUts,
        accountId: "lastfm",
      });
      if (!result.ok) {
        if (isInvalidSessionError(result.reason)) {
          await markSessionInvalid();
          await refreshScrobbler();
        }
        const reason = isLastFmProRequiredError(result.reason)
          ? friendlyLastFmError(result.reason)
          : friendlyLastFmError(result.reason);
        lastFailReason = reason;
        lastFailAccount = account;
        lastFailResult = { ...result, reason };
        if (
          shouldAdvanceStatsFallback({ mode: statsMode, reason, account }) &&
          i < order.length - 1
        ) {
          continue;
        }
        break;
      }
      const maps = { ...(prev?.watermarksByAccount || {}) };
      const nextWm = resolvePersistWatermark(watermarkUts, result.watermarkUts);
      maps.lastfm = resolvePersistWatermark(maps.lastfm, nextWm);
      const okResult = { ...result, watermarkUts: nextWm };
      const stored = await saveStatsSyncState(
        toStored(okResult, hardCap, { accountId: "lastfm", watermarksByAccount: maps })
      );
      const summary = formatStatsSyncSummary(stored as StatsSyncResult);
      await appendScrobbleRecord({
        title: "播放统计同步",
        artist: "lastfm→stats",
        ok: true,
        reason: summary,
        path: "stats_sync",
        source,
      });
      await appendLog(
        "info",
        `stats sync ok (${source}/${effectiveMode}/lastfm): fetched=${result.fetched} matched=${result.matched} imported=${result.imported}`
      );
      return { ok: true, last: stored, summary, source };
    }

    // listenbrainz
    const lb = getListenBrainzClient();
    if (!lb || !(await lb.isReady()) || !settings.listenbrainzUsername) {
      lastFailReason = "ListenBrainz 未配置";
      lastFailAccount = account;
      if (
        shouldAdvanceStatsFallback({ mode: statsMode, reason: lastFailReason, account }) &&
        i < order.length - 1
      ) {
        continue;
      }
      break;
    }
    const result = await syncRecentToStats({
      scrobbler: lb,
      username: settings.listenbrainzUsername,
      songsApi: songloft.songs,
      hardCap,
      watermarkUts,
      accountId: "listenbrainz",
    });
    if (!result.ok) {
      const reason = friendlyListenBrainzError(result.reason);
      lastFailReason = reason;
      lastFailAccount = account;
      lastFailResult = { ...result, reason };
      if (
        shouldAdvanceStatsFallback({ mode: statsMode, reason, account }) &&
        i < order.length - 1
      ) {
        continue;
      }
      break;
    }
    const maps = { ...(prev?.watermarksByAccount || {}) };
    const nextWm = resolvePersistWatermark(watermarkUts, result.watermarkUts);
    maps.listenbrainz = resolvePersistWatermark(maps.listenbrainz, nextWm);
    const okResult = { ...result, watermarkUts: nextWm };
    const stored = await saveStatsSyncState(
      toStored(okResult, hardCap, { accountId: "listenbrainz", watermarksByAccount: maps })
    );
    const summary = formatStatsSyncSummary(stored as StatsSyncResult);
    await appendScrobbleRecord({
      title: "播放统计同步",
      artist: "listenbrainz→stats",
      ok: true,
      reason: summary,
      path: "stats_sync",
      source,
    });
    await appendLog(
      "info",
      `stats sync ok (${source}/${effectiveMode}/listenbrainz): fetched=${result.fetched} matched=${result.matched} imported=${result.imported}`
    );
    return { ok: true, last: stored, summary, source };
  }

  const reason = lastFailReason || "播放统计同步失败";
  const failBase =
    lastFailResult ||
    ({
      ok: false as const,
      ts: Date.now(),
      fetched: 0,
      matched: 0,
      imported: 0,
      skippedNear: 0,
      skippedExact: 0,
      unmatched: 0,
      watermarkUts: prev?.watermarkUts || 0,
      nearWindowStrategy: NEAR_WINDOW_STRATEGY,
      reason,
    } satisfies StatsSyncResult);
  const failResult = {
    ...failBase,
    reason,
    watermarkUts: resolvePersistWatermark(prev?.watermarkUts, failBase.watermarkUts),
  };
  const stored = await saveStatsSyncState(
    toStored(failResult, hardCap, {
      accountId: lastFailAccount,
      watermarksByAccount: prev?.watermarksByAccount,
    })
  );
  await appendScrobbleRecord({
    title: "播放统计同步",
    artist: "stats",
    ok: false,
    reason,
    path: "stats_sync",
    source,
  });
  await appendLog("error", `stats sync failed (${source}): ${reason}`);
  return {
    ok: false,
    error: reason,
    last: stored,
    summary: formatStatsSyncSummary(stored as StatsSyncResult),
    source,
    httpStatus: /未安装|未启用|请先安装/.test(reason) ? 503 : 400,
  };
}

/**
 * Run under Loved's exclusive lock so Loved↔stats never double-write concurrently.
 * mode=full →「尽量同步」: hardCap=STATS_SYNC_FULL_HARD_CAP, watermark ignored for this run.
 */
export async function runStatsSync(
  source: StatsSyncSource,
  opts?: StatsSyncRunOptions
): Promise<StatsSyncRunResult> {
  const gate = await lovedScheduler.runExclusive(() => executeStatsSync(source, opts));
  if (gate.skipped) {
    await appendLog("info", `stats sync ${gate.reason} (${source})`);
    return { ok: false, skipped: true, reason: "skipped_busy", source };
  }
  const result = gate.result;
  if (result.ok) {
    await statsScheduler.noteSuccess(result.last.ts);
  } else if (source === "scheduled") {
    await statsScheduler.noteAttemptFinished(false);
  }
  return result;
}


/** Host plugin-call timeout is ~30s; full backfill needs longer. Queue on timer. */
let fullStatsSyncQueued = false;

export function isFullStatsSyncQueued(): boolean {
  return fullStatsSyncQueued;
}

export function isStatsSyncBusy(): boolean {
  return fullStatsSyncQueued || lovedScheduler.isBusy();
}

/** Test-only: toggle queue flag without scheduling work (race / gate unit tests). */
export function __setFullStatsSyncQueuedForTests(v: boolean): void {
  fullStatsSyncQueued = !!v;
}

/**
 * Accept「尽量同步」immediately and run under exclusive lock on a macrotask
 * so the HTTP handler can return before host scheduler timeout.
 */
export function enqueueFullStatsSync(source: StatsSyncSource = "manual"): {
  accepted: true;
  source: StatsSyncSource;
} | { accepted: false; skipped: true; reason: "skipped_busy"; source: StatsSyncSource } {
  if (fullStatsSyncQueued || lovedScheduler.isBusy()) {
    return { accepted: false, skipped: true, reason: "skipped_busy", source };
  }
  fullStatsSyncQueued = true;
  setTimeout(() => {
    void runStatsSync(source, { mode: "full" })
      .then((result) => {
        if (result.skipped) {
          songloft.log.info("[lastfm] full stats sync skipped_busy after queue");
          return;
        }
        if (result.ok) {
          songloft.log.info(`[lastfm] full stats sync ok: ${result.summary}`);
        } else {
          songloft.log.warn(`[lastfm] full stats sync failed: ${result.error}`);
        }
      })
      .catch((e) => {
        songloft.log.error(`[lastfm] full stats sync crashed: ${String(e)}`);
      })
      .finally(() => {
        fullStatsSyncQueued = false;
      });
  }, 0);
  return { accepted: true, source };
}

export function bindStatsScheduleTick(): void {
  statsScheduler.setOnTick(async () => {
    const result = await runStatsSync("scheduled");
    if (result.skipped) {
      songloft.log.info("[lastfm] stats schedule tick skipped_busy");
      return;
    }
    if (result.ok) {
      songloft.log.info(`[lastfm] stats schedule sync ok: ${result.summary}`);
    } else {
      songloft.log.warn(`[lastfm] stats schedule sync failed: ${result.error}`);
    }
  });
}
