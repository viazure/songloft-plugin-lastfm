/**
 * Offline queue for failed scrobble submissions (network / transient API errors).
 * Persists to songloft.storage; drained on init, timer, play-event tail, and manual API.
 */

import type { AccountId } from "./accounts";
import { normalizeScrobbleTargets } from "./accounts";
import type { Listen } from "./scrobbler/types";
import { isRetryableListenBrainzError } from "./scrobbler/listenbrainz";
import {
  appendLog,
  appendScrobbleRecord,
  loadSettings,
  type PluginSettings,
  type ScrobbleRecord,
} from "./store";
import { refreshAccountClients, submitScrobbleToAccounts, type TargetSubmitResult } from "./submit";

export const SCROBBLE_RETRY_QUEUE_KEY = "scrobble_retry_queue";
export const SCROBBLE_LEGACY_RETRIED_KEY = "scrobble_legacy_retried";

export const MAX_RETRY_QUEUE = 500;
export const AUTO_DRAIN_BATCH = 5;
export const RETRY_TIMER_MS = 5 * 60 * 1000;
export const LASTFM_MAX_AGE_SEC = 14 * 24 * 3600;

const SCROBBLE_PATHS = new Set(["early-threshold", "finish", "skip", "switch", "replay"]);

export interface ScrobbleRetryEntry {
  id: string;
  recordId?: string;
  title: string;
  artist: string;
  album?: string;
  durationSec?: number;
  startedAtSec: number;
  songId?: number;
  source?: string;
  pending: AccountId[];
  succeeded: AccountId[];
  /** Permanent failure per account; kept for manual retry after reconnect. */
  stopped: Partial<Record<AccountId, string>>;
  attempts: number;
  createdAt: number;
  estimatedStart?: boolean;
}

export interface RecordRetryStatus {
  canRetry: boolean;
  pending?: AccountId[];
  expired?: boolean;
  estimated?: boolean;
  hint?: string;
}

type LegacySongRow = {
  id?: number;
  title?: string;
  artist?: string;
  album?: string;
  duration?: number;
};

export function isScrobblePath(path?: string): boolean {
  return !!path && SCROBBLE_PATHS.has(path);
}

export function recordRetryKey(rec: ScrobbleRecord): string {
  if (rec.id) return rec.id;
  return `legacy:${rec.ts}|${rec.title}|${rec.artist}`;
}

export function legacyRetriedStorageKey(rec: ScrobbleRecord): string {
  return `${rec.ts}|${rec.title}|${rec.artist}`;
}

export function isRetryableScrobbleFailure(account: AccountId, reason: string): boolean {
  const s = String(reason ?? "");
  if (!s || /尚未连接|not connected|未连接/i.test(s)) return false;
  if (account === "listenbrainz") {
    if (/401|未授权|invalid token|token.*invalid/i.test(s)) return false;
    if (isRetryableListenBrainzError(s)) return true;
    if (
      /ListenBrainz 暂时无响应|限流|fetch failed|ECONN|ETIMEDOUT|EPIPE|HTTP 5|连接已中断|连接中断|中断|connection closed|connection aborted|socket hang up|network is unreachable/i.test(
        s
      )
    ) {
      return true;
    }
    return false;
  }
  if (/连接已失效|Invalid session key|error\s*9\b/i.test(s)) return false;
  if (/账号或密码|Authentication Failed|error\s*4\b/i.test(s)) return false;
  if (/应用凭证无效|Invalid API key|error\s*10\b/i.test(s)) return false;
  if (/error\s*33\b|Subscribers Only/i.test(s)) return false;
  if (/参数|error\s*6\b|error\s*7\b|error\s*8\b/i.test(s)) return false;
  if (
    /网络错误|限流|error\s*29\b|服务暂时不可用|error\s*11\b|暂时无响应|error\s*16\b|Service Offline/i.test(s)
  ) {
    return true;
  }
  if (
    /fetch failed|ECONN|ENOTFOUND|ETIMEDOUT|ECONNRESET|EPIPE|network|Failed to fetch|NetworkError|EOF|timeout|timed out|HTTP 5\d{2}/i.test(
      s
    )
  ) {
    return true;
  }
  if (
    /连接已中断|连接中断|中断|connection closed|connection aborted|socket hang up|network is unreachable/i.test(s)
  ) {
    return true;
  }
  return false;
}

export function isPermanentScrobbleFailure(account: AccountId, reason: string): boolean {
  const s = String(reason ?? "");
  if (!s || /尚未连接/i.test(s)) return false;
  if (account === "listenbrainz") {
    return /401|未授权|invalid token/i.test(s);
  }
  return /连接已失效|error\s*9\b|Authentication Failed|error\s*4\b|Invalid API key|error\s*10\b/i.test(s);
}

/** Parse `Last.fm：…；ListenBrainz：…` style fanout summary. */
export function parseFailedAccountsFromReason(reason: string): AccountId[] | null {
  const parts = String(reason ?? "")
    .split(/[；;]/)
    .map((x) => x.trim())
    .filter(Boolean);
  if (!parts.length) return null;
  const out: AccountId[] = [];
  for (const p of parts) {
    if (/^ListenBrainz[：:]/i.test(p)) out.push("listenbrainz");
    else if (/^Last\.fm[：:]/i.test(p)) out.push("lastfm");
  }
  return out.length ? out : null;
}

export function estimateStartedAtSecFromFinish(tsMs: number, durationSec: number): number {
  const endSec = Math.floor(tsMs / 1000);
  return Math.max(0, endSec - Math.max(0, Math.floor(durationSec)));
}

/** Exact title+artist matches; duration must be unique across matches (>0). */
export function pickLegacySongMatch(
  songs: LegacySongRow[],
  title: string,
  artist: string
): { ok: true; song: LegacySongRow; durationSec: number } | { ok: false } {
  const t = title.trim();
  const a = artist.trim();
  const exact = songs.filter(
    (s) => String(s.title ?? "").trim() === t && String(s.artist ?? "").trim() === a
  );
  if (!exact.length) return { ok: false };
  const durations = new Set<number>();
  for (const s of exact) {
    const d = typeof s.duration === "number" && s.duration > 0 ? Math.floor(s.duration) : 0;
    if (d > 0) durations.add(d);
  }
  if (durations.size !== 1) return { ok: false };
  const durationSec = [...durations][0]!;
  const song = exact.find(
    (s) => typeof s.duration === "number" && Math.floor(s.duration) === durationSec
  );
  if (!song) return { ok: false };
  return { ok: true, song, durationSec };
}

export function isLastFmScrobbleExpired(startedAtSec: number, nowSec: number): boolean {
  return nowSec - startedAtSec > LASTFM_MAX_AGE_SEC;
}

function newQueueId(): string {
  return `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

let skipNextAutoDrain = false;

export function markSkipNextAutoDrain(): void {
  skipNextAutoDrain = true;
}

let timerId: ReturnType<typeof setTimeout> | null = null;
let drainChain: Promise<unknown> = Promise.resolve();

async function loadQueue(): Promise<ScrobbleRetryEntry[]> {
  try {
    const raw = await songloft.storage.get(SCROBBLE_RETRY_QUEUE_KEY);
    const data = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!Array.isArray(data)) return [];
    return data.filter(
      (x): x is ScrobbleRetryEntry =>
        !!x && typeof x === "object" && Array.isArray((x as ScrobbleRetryEntry).pending)
    );
  } catch {
    return [];
  }
}

async function saveQueue(queue: ScrobbleRetryEntry[]): Promise<void> {
  await songloft.storage.set(SCROBBLE_RETRY_QUEUE_KEY, queue);
}

async function loadLegacyRetried(): Promise<Set<string>> {
  try {
    const raw = await songloft.storage.get(SCROBBLE_LEGACY_RETRIED_KEY);
    const data = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!Array.isArray(data)) return new Set();
    return new Set(data.filter((x): x is string => typeof x === "string"));
  } catch {
    return new Set();
  }
}

async function markLegacyRetriedKey(key: string): Promise<void> {
  const set = await loadLegacyRetried();
  set.add(key);
  const arr = [...set];
  const max = 2000;
  const trimmed = arr.length > max ? arr.slice(-max) : arr;
  await songloft.storage.set(SCROBBLE_LEGACY_RETRIED_KEY, trimmed);
}

function accountReady(account: AccountId, settings: PluginSettings): boolean {
  if (account === "lastfm") {
    return !!(settings.apiKey && settings.apiSecret && settings.sessionKey);
  }
  return !!(settings.listenbrainzToken && settings.listenbrainzUsername);
}

function targetsInclude(account: AccountId, settings: PluginSettings): boolean {
  return normalizeScrobbleTargets(settings.scrobbleTargets).includes(account);
}

function listenFromEntry(entry: ScrobbleRetryEntry): Listen {
  return {
    title: entry.title,
    artist: entry.artist,
    album: entry.album,
    durationSec: entry.durationSec,
    startedAtSec: entry.startedAtSec,
    songId: entry.songId,
    source: entry.source,
  };
}

function stripAccountPrefix(account: AccountId, reason: string): string {
  const re =
    account === "listenbrainz"
      ? /^ListenBrainz[：:]\s*/i
      : /^Last\.fm[：:]\s*/i;
  return String(reason).replace(re, "").trim();
}

const LASTFM_EXPIRED_MSG = "超过 Last.fm 可补推的 14 天";

function isLastfmExpiredStopReason(reason: string): boolean {
  return /超过 Last\.fm 可补推的 14 天/.test(reason);
}

function pendingWithoutExpiredLastFm(entry: ScrobbleRetryEntry, nowSec: number): AccountId[] {
  return entry.pending.filter((a) => {
    if (a === "lastfm" && isLastFmScrobbleExpired(entry.startedAtSec, nowSec)) return false;
    return true;
  });
}

function pendingForAuto(entry: ScrobbleRetryEntry, nowSec: number): AccountId[] {
  return pendingWithoutExpiredLastFm(entry, nowSec);
}

function findQueueEntryForRecord(
  rec: ScrobbleRecord,
  queue: ScrobbleRetryEntry[]
): ScrobbleRetryEntry | undefined {
  if (rec.id) return queue.find((e) => e.recordId === rec.id);
  return queue.find(
    (e) => !e.recordId && e.createdAt === rec.ts && e.title === rec.title && e.artist === rec.artist
  );
}

function applyLastfmExpiryToEntry(entry: ScrobbleRetryEntry, nowSec: number): ScrobbleRetryEntry {
  if (!entry.pending.includes("lastfm")) return entry;
  if (!isLastFmScrobbleExpired(entry.startedAtSec, nowSec)) return entry;
  const stopped = { ...entry.stopped };
  if (!stopped.lastfm) stopped.lastfm = LASTFM_EXPIRED_MSG;
  return {
    ...entry,
    pending: entry.pending.filter((x) => x !== "lastfm"),
    stopped,
  };
}

/** Manual retry may re-queue stopped accounts after reconnect; auto drain never retries stopped. */
function prepareEntryForAttempt(
  entry: ScrobbleRetryEntry,
  settings: PluginSettings,
  nowSec: number,
  manual: boolean
): { entry: ScrobbleRetryEntry; tryAccounts: AccountId[] } {
  let next = applyLastfmExpiryToEntry(entry, nowSec);
  const trySet = new Set(pendingWithoutExpiredLastFm(next, nowSec));

  if (manual) {
    const stopped = { ...next.stopped };
    for (const [account, reason] of Object.entries(stopped) as [AccountId, string][]) {
      if (!reason || isLastfmExpiredStopReason(reason)) continue;
      if (account === "lastfm" && isLastFmScrobbleExpired(next.startedAtSec, nowSec)) continue;
      if (next.succeeded.includes(account)) continue;
      if (!targetsInclude(account, settings) || !accountReady(account, settings)) continue;
      delete stopped[account];
      trySet.add(account);
      if (!next.pending.includes(account)) next.pending.push(account);
    }
    next = { ...next, stopped };
  }

  return { entry: next, tryAccounts: [...trySet] };
}

export interface ScrobbleRetryResult {
  ok: boolean;
  success?: boolean;
  expired?: boolean;
  error?: string;
  reason?: string;
}

function entryDone(entry: ScrobbleRetryEntry, nowSec: number): boolean {
  const targets = [...new Set([...entry.succeeded, ...entry.pending, ...Object.keys(entry.stopped)])] as AccountId[];
  for (const a of targets) {
    if (entry.succeeded.includes(a)) continue;
    if (entry.stopped[a]) continue;
    if (a === "lastfm" && isLastFmScrobbleExpired(entry.startedAtSec, nowSec)) continue;
    if (entry.pending.includes(a)) return false;
  }
  return entry.pending.length === 0;
}

function entryFinishedWithSuccess(entry: ScrobbleRetryEntry, nowSec: number): boolean {
  return entryDone(entry, nowSec) && entry.succeeded.length > 0;
}

function finishedEntryRetryResult(
  entry: ScrobbleRetryEntry,
  settings: PluginSettings,
  nowSec: number
): ScrobbleRetryResult {
  if (entry.succeeded.length > 0) return { ok: true, success: true };
  const normalized = applyLastfmExpiryToEntry(entry, nowSec);
  const st = statusFromQueueEntry(normalized, settings, nowSec);
  if (!st.canRetry && st.expired) {
    return { ok: false, expired: true, error: LASTFM_EXPIRED_MSG };
  }
  return { ok: true, success: false, reason: summarizeEntryFailure(normalized, settings) };
}

function matchesDrainEntryId(entry: ScrobbleRetryEntry, entryId?: string): boolean {
  if (!entryId) return false;
  return entry.id === entryId || entry.recordId === entryId;
}

async function applySubmitResults(
  entry: ScrobbleRetryEntry,
  results: TargetSubmitResult[],
  nowSec: number
): Promise<ScrobbleRetryEntry> {
  const next: ScrobbleRetryEntry = {
    ...entry,
    pending: [...entry.pending],
    succeeded: [...entry.succeeded],
    stopped: { ...entry.stopped },
    attempts: entry.attempts + 1,
  };

  for (const r of results) {
    if (!next.pending.includes(r.account)) continue;
    if (r.ok) {
      next.pending = next.pending.filter((a) => a !== r.account);
      if (!next.succeeded.includes(r.account)) next.succeeded.push(r.account);
      continue;
    }
    const reason = r.reason || "失败";
    if (isPermanentScrobbleFailure(r.account, reason)) {
      next.pending = next.pending.filter((a) => a !== r.account);
      next.stopped[r.account] = reason;
      continue;
    }
    if (!isRetryableScrobbleFailure(r.account, reason)) {
      next.pending = next.pending.filter((a) => a !== r.account);
      next.stopped[r.account] = reason;
    }
  }

  if (entryDone(next, nowSec)) {
    const anyOk = next.succeeded.length > 0;
    if (anyOk) {
      await appendScrobbleRecord({
        title: next.title,
        artist: next.artist,
        ok: true,
        reason: "补推成功",
        source: next.source,
        path: "retry",
        startedAtSec: next.startedAtSec,
        album: next.album,
        durationSec: next.durationSec,
        songId: next.songId,
      });
      if (next.recordId) {
        await markLegacyRetriedKey(next.recordId);
      } else {
        await markLegacyRetriedKey(`${next.createdAt}|${next.title}|${next.artist}`);
      }
    }
    return next;
  }
  return next;
}

async function runEntrySubmit(
  entry: ScrobbleRetryEntry,
  settings: PluginSettings,
  nowSec: number,
  accounts: AccountId[]
): Promise<ScrobbleRetryEntry> {
  const ready: AccountId[] = [];
  for (const a of accounts) {
    if (!targetsInclude(a, settings) || !accountReady(a, settings)) continue;
    ready.push(a);
  }
  if (!ready.length) return entry;

  await refreshAccountClients(settings);
  const results = await submitScrobbleToAccounts(ready, listenFromEntry(entry));
  return applySubmitResults(entry, results, nowSec);
}

/** Enqueue after a failed or partial scrobble fan-out. */
export async function enqueueFromFanout(opts: {
  recordId?: string;
  listen: Listen;
  results: TargetSubmitResult[];
  path: string;
}): Promise<void> {
  if (!isScrobblePath(opts.path)) return;
  const succeeded = opts.results.filter((r) => r.ok).map((r) => r.account);
  const failed = opts.results.filter((r) => !r.ok);
  const pending: AccountId[] = [];
  for (const r of failed) {
    const reason = r.reason || "";
    if (isRetryableScrobbleFailure(r.account, reason)) pending.push(r.account);
  }
  if (!pending.length) return;

  const listen = opts.listen;
  if (listen.startedAtSec == null || listen.startedAtSec <= 0) return;

  const queue = await loadQueue();
  const existing = opts.recordId
    ? queue.find((e) => e.recordId === opts.recordId)
    : undefined;

  let entry: ScrobbleRetryEntry;
  if (existing) {
    entry = { ...existing };
    for (const a of pending) {
      if (!entry.pending.includes(a) && !entry.succeeded.includes(a)) entry.pending.push(a);
    }
    for (const a of succeeded) {
      entry.pending = entry.pending.filter((x) => x !== a);
      if (!entry.succeeded.includes(a)) entry.succeeded.push(a);
    }
    queue.splice(
      queue.findIndex((e) => e.id === entry.id),
      1,
      entry
    );
  } else {
    entry = {
      id: newQueueId(),
      recordId: opts.recordId,
      title: listen.title,
      artist: listen.artist,
      album: listen.album,
      durationSec: listen.durationSec,
      startedAtSec: listen.startedAtSec,
      songId: listen.songId,
      source: listen.source,
      pending: [...new Set(pending)],
      succeeded: [...new Set(succeeded)],
      stopped: {},
      attempts: 0,
      createdAt: Date.now(),
    };
    queue.push(entry);
  }

  while (queue.length > MAX_RETRY_QUEUE) {
    const dropped = queue.shift();
    if (dropped) {
      await appendLog(
        "warn",
        `scrobble retry queue full: dropped oldest ${dropped.artist} - ${dropped.title}`
      );
    }
  }
  await saveQueue(queue);
  markSkipNextAutoDrain();
}

export async function getQueueSize(): Promise<number> {
  return (await loadQueue()).length;
}

function fanoutReasonParts(reason: string): Array<{ account: AccountId; text: string }> {
  const out: Array<{ account: AccountId; text: string }> = [];
  for (const p of String(reason ?? "")
    .split(/[；;]/)
    .map((x) => x.trim())
    .filter(Boolean)) {
    if (/^ListenBrainz[：:]/i.test(p)) {
      out.push({ account: "listenbrainz", text: stripAccountPrefix("listenbrainz", p) });
    } else if (/^Last\.fm[：:]/i.test(p)) {
      out.push({ account: "lastfm", text: stripAccountPrefix("lastfm", p) });
    }
  }
  return out;
}

export async function drainRetryQueue(opts?: {
  maxItems?: number;
  entryId?: string;
  manual?: boolean;
}): Promise<{
  processed: number;
  succeeded: number;
  remaining: number;
  entryOutcome?: ScrobbleRetryResult;
}> {
  const maxItems = opts?.maxItems ?? AUTO_DRAIN_BATCH;
  const manual = !!opts?.manual;
  const run = async (): Promise<{
    processed: number;
    succeeded: number;
    remaining: number;
    entryOutcome?: ScrobbleRetryResult;
  }> => {
    const settings = await loadSettings();
    const nowSec = Math.floor(Date.now() / 1000);
    let queue = await loadQueue();
    let processed = 0;
    let succeeded = 0;
    let entryOutcome: ScrobbleRetryResult | undefined;

    const indices: number[] = [];
    if (opts?.entryId) {
      const i = queue.findIndex((e) => e.id === opts.entryId || e.recordId === opts.entryId);
      if (i >= 0) indices.push(i);
    } else {
      for (let i = 0; i < queue.length && indices.length < maxItems; i++) indices.push(i);
    }

    const toRemove = new Set<string>();
    for (const i of indices) {
      let entry = queue[i];
      if (!entry) continue;

      const prepared = prepareEntryForAttempt(entry, settings, nowSec, manual);
      entry = prepared.entry;
      const tryAccounts = manual ? prepared.tryAccounts : pendingForAuto(entry, nowSec);

      if (!tryAccounts.length) {
        if (entryDone(entry, nowSec)) {
          toRemove.add(entry.id);
          if (matchesDrainEntryId(entry, opts?.entryId)) {
            entryOutcome = finishedEntryRetryResult(entry, settings, nowSec);
          }
        }
        queue[i] = entry;
        continue;
      }

      const beforeSuccess = entryFinishedWithSuccess(entry, nowSec);
      entry = await runEntrySubmit(entry, settings, nowSec, tryAccounts);
      processed++;
      if (entryDone(entry, nowSec)) {
        if (entryFinishedWithSuccess(entry, nowSec) && !beforeSuccess) succeeded++;
        toRemove.add(entry.id);
        if (matchesDrainEntryId(entry, opts?.entryId)) {
          entryOutcome = finishedEntryRetryResult(entry, settings, nowSec);
        }
      }
      queue[i] = entry;
    }

    queue = queue.filter((e) => !toRemove.has(e.id));
    await saveQueue(queue);
    return { processed, succeeded, remaining: queue.length, entryOutcome };
  };

  const job = drainChain.then(() => run());
  drainChain = job.catch(() => undefined);
  return job;
}

export async function drainAfterPlayEvent(): Promise<void> {
  if (skipNextAutoDrain) {
    skipNextAutoDrain = false;
    return;
  }
  await drainRetryQueue({ maxItems: AUTO_DRAIN_BATCH });
}

export function startScrobbleRetryTimer(): void {
  stopScrobbleRetryTimer();
  const tick = () => {
    timerId = setTimeout(async () => {
      try {
        await drainRetryQueue({ maxItems: AUTO_DRAIN_BATCH });
      } catch (e) {
        songloft.log.warn(`[lastfm] scrobble retry timer: ${String(e)}`);
      }
      tick();
    }, RETRY_TIMER_MS);
  };
  tick();
}

export function stopScrobbleRetryTimer(): void {
  if (timerId != null) {
    clearTimeout(timerId);
    timerId = null;
  }
}

export async function initScrobbleRetry(): Promise<void> {
  await drainRetryQueue({ maxItems: AUTO_DRAIN_BATCH });
  startScrobbleRetryTimer();
}

export async function searchLegacySongs(title: string): Promise<LegacySongRow[]> {
  try {
    const raw = await songloft.songs.search(title);
    return Array.isArray(raw) ? (raw as LegacySongRow[]) : [];
  } catch {
    return [];
  }
}

export async function buildLegacyRetryPlan(
  rec: ScrobbleRecord,
  settings: PluginSettings
): Promise<
  | { ok: true; entry: Omit<ScrobbleRetryEntry, "id" | "attempts" | "createdAt"> }
  | { ok: false; hint: string }
> {
  if (rec.ok) return { ok: false, hint: "" };
  if (!isScrobblePath(rec.path)) {
    return { ok: false, hint: "旧记录缺少播放时间，无法补推" };
  }
  const reason = rec.reason || "";
  const parts = fanoutReasonParts(reason);
  let pending: AccountId[] = parts
    .filter((p) => isRetryableScrobbleFailure(p.account, p.text))
    .map((p) => p.account);
  if (!pending.length && !parts.length) {
    if (isRetryableScrobbleFailure("lastfm", reason)) pending = ["lastfm"];
    else if (isRetryableScrobbleFailure("listenbrainz", reason)) pending = ["listenbrainz"];
  }
  if (!pending.length) {
    const targets = normalizeScrobbleTargets(settings.scrobbleTargets);
    if (targets.length === 1 && isRetryableScrobbleFailure(targets[0]!, reason)) {
      pending = [targets[0]!];
    } else {
      return { ok: false, hint: "旧记录缺少播放时间，无法补推" };
    }
  }
  if (rec.path !== "finish" && rec.startedAtSec == null) {
    return { ok: false, hint: "旧记录缺少播放时间，无法补推" };
  }

  if (rec.startedAtSec != null && rec.startedAtSec > 0) {
    return {
      ok: true,
      entry: {
        recordId: rec.id,
        title: rec.title,
        artist: rec.artist,
        album: rec.album,
        durationSec: rec.durationSec,
        startedAtSec: rec.startedAtSec,
        songId: rec.songId,
        source: rec.source,
        pending,
        succeeded: [],
        stopped: {},
        estimatedStart: false,
      },
    };
  }

  const songs = await searchLegacySongs(rec.title);
  const pick = pickLegacySongMatch(songs, rec.title, rec.artist);
  if (!pick.ok) {
    return { ok: false, hint: "旧记录缺少播放时间，无法补推" };
  }
  const startedAtSec = estimateStartedAtSecFromFinish(rec.ts, pick.durationSec);
  return {
    ok: true,
    entry: {
      recordId: rec.id,
      title: rec.title,
      artist: rec.artist,
      album: pick.song.album,
      durationSec: pick.durationSec,
      startedAtSec,
      songId: pick.song.id,
      source: rec.source,
      pending,
      succeeded: [],
      stopped: {},
      estimatedStart: true,
    },
  };
}

function summarizeEntryFailure(entry: ScrobbleRetryEntry, settings: PluginSettings): string {
  for (const a of entry.pending) {
    if (targetsInclude(a, settings) && accountReady(a, settings)) {
      return "补推仍未成功，请稍后再试";
    }
  }
  const stopped = Object.values(entry.stopped).find(Boolean);
  if (stopped) return stopped;
  return "补推仍未成功";
}

export async function retryScrobbleRecord(
  key: string,
  records: ScrobbleRecord[]
): Promise<ScrobbleRetryResult> {
  const rec = records.find((r) => recordRetryKey(r) === key || r.id === key);
  if (!rec) return { ok: false, error: "找不到记录" };

  const settings = await loadSettings();
  const nowSec = Math.floor(Date.now() / 1000);
  const status = await describeRecordRetry(rec, settings);
  if (!status.canRetry) {
    if (status.expired) return { ok: false, expired: true, error: LASTFM_EXPIRED_MSG };
    return { ok: false, error: status.hint || "无法补推此记录" };
  }

  const queue = await loadQueue();
  let entry = findQueueEntryForRecord(rec, queue);

  if (!entry) {
    const plan = await buildLegacyRetryPlan(rec, settings);
    if (!plan.ok) return { ok: false, error: plan.hint };
    entry = {
      ...plan.entry,
      id: newQueueId(),
      attempts: 0,
      createdAt: rec.ts,
    };
    queue.push(entry);
    await saveQueue(queue);
  }

  const { entry: prepared, tryAccounts } = prepareEntryForAttempt(entry, settings, nowSec, true);
  if (!tryAccounts.length) {
    if (prepared.pending.includes("lastfm") && isLastFmScrobbleExpired(prepared.startedAtSec, nowSec)) {
      return { ok: false, expired: true, error: LASTFM_EXPIRED_MSG };
    }
    return { ok: true, success: false, reason: summarizeEntryFailure(prepared, settings) };
  }

  const idx = queue.findIndex((e) => e.id === entry!.id);
  if (idx >= 0) queue[idx] = prepared;
  await saveQueue(queue);

  const drain = await drainRetryQueue({ maxItems: 1, entryId: entry.id, manual: true });
  if (drain.entryOutcome) return drain.entryOutcome;

  const after = await loadQueue();
  const still = after.find((e) => e.id === entry!.id);
  if (!still) {
    return { ok: true, success: false, reason: "补推仍未成功" };
  }
  if (entryDone(still, nowSec)) {
    return finishedEntryRetryResult(still, settings, nowSec);
  }
  return { ok: true, success: false, reason: summarizeEntryFailure(still, settings) };
}

export async function retryAllScrobbleRecords(records: ScrobbleRecord[]): Promise<{
  ok: boolean;
  succeeded: number;
  remaining: number;
  error?: string;
}> {
  const settings = await loadSettings();
  const legacyDone = await loadLegacyRetried();
  const queue = await loadQueue();

  for (const rec of records) {
    if (!isScrobblePath(rec.path)) continue;
    if (rec.id && legacyDone.has(rec.id)) continue;
    if (!rec.id && legacyDone.has(legacyRetriedStorageKey(rec))) continue;
    if (findQueueEntryForRecord(rec, queue)) continue;
    const status = await describeRecordRetry(rec, settings, queue, legacyDone);
    if (!status.canRetry) continue;
    const plan = await buildLegacyRetryPlan(rec, settings);
    if (!plan.ok) continue;
    queue.push({
      ...plan.entry,
      id: newQueueId(),
      attempts: 0,
      createdAt: rec.ts,
    });
  }
  await saveQueue(queue);
  const { succeeded, remaining } = await drainRetryQueue({
    maxItems: Math.max(queue.length, AUTO_DRAIN_BATCH),
    manual: true,
  });
  return { ok: true, succeeded, remaining };
}

function retryablePendingFromEntry(
  entry: ScrobbleRetryEntry,
  settings: PluginSettings,
  nowSec: number
): AccountId[] {
  return pendingWithoutExpiredLastFm(entry, nowSec).filter(
    (a) => targetsInclude(a, settings) && accountReady(a, settings)
  );
}

function statusFromQueueEntry(
  entry: ScrobbleRetryEntry,
  settings: PluginSettings,
  nowSec: number
): RecordRetryStatus {
  const normalized = applyLastfmExpiryToEntry(entry, nowSec);
  const retryPending = retryablePendingFromEntry(normalized, settings, nowSec);
  const lastfmExpired =
    (entry.pending.includes("lastfm") || Boolean(entry.stopped.lastfm)) &&
    isLastFmScrobbleExpired(entry.startedAtSec, nowSec);
  const hasNonLastfm = [...normalized.pending, ...Object.keys(normalized.stopped)].some(
    (a) => a !== "lastfm"
  );

  if (retryPending.length) {
    return {
      canRetry: true,
      pending: retryPending,
      expired: lastfmExpired || undefined,
      estimated: entry.estimatedStart,
      hint: lastfmExpired ? `${LASTFM_EXPIRED_MSG}（仍可向 ListenBrainz 补推）` : undefined,
    };
  }

  for (const [account, stopReason] of Object.entries(normalized.stopped) as [AccountId, string][]) {
    if (!stopReason || isLastfmExpiredStopReason(stopReason)) continue;
    if (account === "lastfm" && lastfmExpired) continue;
    const ready = targetsInclude(account, settings) && accountReady(account, settings);
    return {
      canRetry: true,
      pending: [account],
      hint: ready ? undefined : stopReason,
      estimated: entry.estimatedStart,
    };
  }

  if (lastfmExpired && !hasNonLastfm) {
    return { canRetry: false, expired: true, hint: LASTFM_EXPIRED_MSG };
  }

  const waiting = normalized.pending.filter((a) => targetsInclude(a, settings));
  if (waiting.length) {
    return { canRetry: true, pending: waiting, hint: "账号尚未连接，请先连接后再试" };
  }

  return { canRetry: false };
}

export async function describeRecordRetry(
  rec: ScrobbleRecord,
  settings: PluginSettings,
  queue?: ScrobbleRetryEntry[],
  legacyDone?: Set<string>
): Promise<RecordRetryStatus> {
  if (!isScrobblePath(rec.path)) return { canRetry: false };

  const q = queue ?? (await loadQueue());
  const done = legacyDone ?? (await loadLegacyRetried());
  if (rec.id && done.has(rec.id)) return { canRetry: false };
  if (!rec.id && done.has(legacyRetriedStorageKey(rec))) return { canRetry: false };

  const reason = rec.reason || "";
  if (!rec.ok) {
    if (/^未勾选|^未记录：/.test(reason) || reason === "尚未连接账号") {
      return { canRetry: false };
    }
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const entry = findQueueEntryForRecord(rec, q);

  if (entry) {
    return statusFromQueueEntry(entry, settings, nowSec);
  }

  if (rec.ok) return { canRetry: false };

  if (rec.path !== "finish" && rec.startedAtSec == null) {
    return { canRetry: false, hint: "旧记录缺少播放时间，无法补推" };
  }

  const plan = await buildLegacyRetryPlan(rec, settings);
  if (!plan.ok) return { canRetry: false, hint: plan.hint };

  const pending = plan.entry.pending.filter(
    (a) => !(a === "lastfm" && isLastFmScrobbleExpired(plan.entry.startedAtSec, nowSec))
  );
  if (!pending.length) {
    return { canRetry: false, expired: true, hint: LASTFM_EXPIRED_MSG };
  }
  const lastfmExpired =
    plan.entry.pending.includes("lastfm") &&
    isLastFmScrobbleExpired(plan.entry.startedAtSec, nowSec);
  return {
    canRetry: true,
    pending,
    estimated: plan.entry.estimatedStart,
    expired: lastfmExpired || undefined,
    hint: plan.entry.estimatedStart
      ? "开始时间按曲目时长估算"
      : lastfmExpired
        ? `${LASTFM_EXPIRED_MSG}（仍可向 ListenBrainz 补推）`
        : undefined,
  };
}

export async function buildScrobbleApiPayload(records: ScrobbleRecord[]): Promise<{
  records: ScrobbleRecord[];
  recordRetry: Record<string, RecordRetryStatus>;
  retry: { queueSize: number; retryAllCount: number };
}> {
  const settings = await loadSettings();
  const queue = await loadQueue();
  const legacyDone = await loadLegacyRetried();
  const recordRetry: Record<string, RecordRetryStatus> = {};
  let retryAllCount = 0;

  for (const rec of records) {
    const status = await describeRecordRetry(rec, settings, queue, legacyDone);
    recordRetry[recordRetryKey(rec)] = status;
    if (status.canRetry) retryAllCount++;
  }

  return {
    records,
    recordRetry,
    retry: { queueSize: queue.length, retryAllCount },
  };
}