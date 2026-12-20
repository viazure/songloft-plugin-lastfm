import type { LovedScheduleState } from "./loved-schedule";
import { DEFAULT_LOVED_SCHEDULE, normalizeIntervalHours } from "./loved-schedule";
import type { WritebackSnapshot } from "./writeback-merge";
import type { StatsScheduleState } from "./stats-schedule";
import { DEFAULT_STATS_SCHEDULE, normalizeStatsIntervalHours } from "./stats-schedule";
import { normalizeHardCap, STATS_SYNC_DEFAULT_HARD_CAP, NEAR_WINDOW_STRATEGY } from "./stats-sync";
import {
  deriveOnlyMiot,
  normalizeScrobbleSources,
  sourcesFromLegacyOnlyMiot,
  type ScrobblePlaySource,
} from "./source-filter";
import { normalizeLibrarySourcesForStore, type LibrarySourceListEntry } from "./library-sources";
import {
  lovedSourceFromLegacy,
  normalizeLovedPreferredAccount,
  normalizeLovedSourceMode,
  normalizeScrobbleTargets,
  normalizeStatsPreferredAccount,
  normalizeStatsSourceMode,
  type AccountId,
  type LovedSourceMode,
  type StatsSourceMode,
} from "./accounts";

export type LovedSyncTarget = "favorites" | "playlist";
export type { AccountId, StatsSourceMode };

/** Missing / unknown values resolve to favorites. */
export function normalizeLovedSyncTarget(v: unknown): LovedSyncTarget {
  return v === "playlist" ? "playlist" : "favorites";
}

export interface PluginSettings {
  apiKey: string;
  apiSecret: string;
  sessionKey: string;
  username: string;
  /**
   * Derived from scrobbleSources: true iff the only selected source is miot.
   * Kept so older status/logic stays consistent.
   */
  onlyMiot: boolean;
  /** Record Song.type === "local". Default true. */
  scrobbleLocal: boolean;
  /**
   * Record network content: Song.type === "remote" or "radio"
   * (third-party plugin sources, internet radio, and other non-local sources).
   * Default true. Missing values are treated as true; an explicit false is kept.
   */
  scrobbleNetwork: boolean;
  /**
   * Under「网络音乐」: skip podcast / audiobook via plugin_entry_path / dedup_key.
   * Default true. Key name kept for storage compat (not “empty artist”).
   * Missing values are treated as true; an explicit false is kept.
   */
  skipNetworkWithoutMeta: boolean;
  /**
   * Under「网络音乐」: skip network plays marked is_video. Default true.
   * Missing values are treated as true; an explicit false is kept.
   */
  skipNetworkVideo: boolean;
  /** 保存并启用曲库来源名单后为 true。 */
  librarySourceFilterActive: boolean;
  /** 曲库来源白名单（顺序即 UI 顺序）。 */
  librarySources: LibrarySourceListEntry[];
  /** Playback sources to record. Default both miot and songloft-player. */
  scrobbleSources: ScrobblePlaySource[];
  enabled: boolean;
  pendingToken: string;
  /** True after key rotate / invalid session — UI shows「需重新连接」. */
  needsReconnect: boolean;
  /** Pano-like: min track length (sec). Default 30. */
  minDurationSec: number;
  /** Pano-like: percent of duration. Default 50. */
  delayPercent: number;
  /** Pano-like: absolute delay cap (sec). Default 240. */
  delayMaxSec: number;
  /** Loved sync destination. Missing / unknown → favorites (built-in 收藏). */
  lovedSyncTarget: LovedSyncTarget;
  /** Custom playlist name when lovedSyncTarget is "playlist". Empty → "Loved Tracks". */
  lovedPlaylistName: string;
  /** 收藏变更 → 已勾选账号 love/unlove 写回。独立开关，默认关闭。 */
  lovedWritebackEnabled: boolean;
  /** Max recent tracks per stats sync (1..1000, default 500). */
  statsSyncHardCap: number;
  /** ListenBrainz user token (never echoed to UI). */
  listenbrainzToken: string;
  /** Username returned by validate-token. */
  listenbrainzUsername: string;
  /** Outbound scrobble / now-playing targets. Default ["lastfm"]. */
  scrobbleTargets: AccountId[];
  /** Stats pull mode: single account or ordered fallback. */
  statsSourceMode: StatsSourceMode;
  /** Preferred / sole stats account. */
  statsPreferredAccount: AccountId;
  /** Loved pull mode: single account or ordered fallback. */
  lovedSourceMode: LovedSourceMode;
  /** Preferred / sole loved-pull account. */
  lovedPreferredAccount: AccountId;
  /**
   * Legacy: true when loved sync may also use ListenBrainz.
   * Derived from lovedSourceMode / preferred; kept for older UI/status.
   */
  listenbrainzLovedSyncEnabled: boolean;
  /** When write-back is on: also (or only) write to Last.fm. Default true. */
  lastfmWritebackEnabled: boolean;
  /** When write-back is on: write favorites changes to ListenBrainz. Default false. */
  listenbrainzWritebackEnabled: boolean;
}

const SETTINGS_KEY = "settings";
const LOG_KEY = "recent_log";
const MAX_LOG = 40;
const SCROBBLES_KEY = "scrobble_records";

export const MAX_SCROBBLE_RECORDS = 20;

const DEFAULTS: PluginSettings = {
  apiKey: "",
  apiSecret: "",
  sessionKey: "",
  username: "",
  onlyMiot: false,
  scrobbleLocal: true,
  scrobbleNetwork: true,
  skipNetworkWithoutMeta: true,
  skipNetworkVideo: true,
  librarySourceFilterActive: false,
  librarySources: [],
  scrobbleSources: ["miot", "songloft-player"],
  enabled: true,
  pendingToken: "",
  needsReconnect: false,
  minDurationSec: 30,
  delayPercent: 50,
  delayMaxSec: 240,
  lovedSyncTarget: "favorites",
  lovedPlaylistName: "Loved Tracks",
  lovedWritebackEnabled: false,
  statsSyncHardCap: STATS_SYNC_DEFAULT_HARD_CAP,
  listenbrainzToken: "",
  listenbrainzUsername: "",
  scrobbleTargets: ["lastfm"],
  statsSourceMode: "single",
  statsPreferredAccount: "lastfm",
  lovedSourceMode: "single",
  lovedPreferredAccount: "lastfm",
  listenbrainzLovedSyncEnabled: false,
  lastfmWritebackEnabled: true,
  listenbrainzWritebackEnabled: false,
};

function asObject(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  if (typeof raw === "object") return raw as Record<string, unknown>;
  return {};
}

function numOr(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

export async function loadSettings(): Promise<PluginSettings> {
  try {
    const raw = await songloft.storage.get(SETTINGS_KEY);
    const data = asObject(raw);
    const scrobbleSources = Array.isArray(data.scrobbleSources)
      ? normalizeScrobbleSources(data.scrobbleSources)
      : sourcesFromLegacyOnlyMiot(!!data.onlyMiot);
    return {
      apiKey: typeof data.apiKey === "string" ? data.apiKey : "",
      apiSecret: typeof data.apiSecret === "string" ? data.apiSecret : "",
      sessionKey: typeof data.sessionKey === "string" ? data.sessionKey : "",
      username: typeof data.username === "string" ? data.username : "",
      scrobbleLocal: data.scrobbleLocal !== false,
      scrobbleNetwork: data.scrobbleNetwork !== false,
      skipNetworkWithoutMeta: data.skipNetworkWithoutMeta !== false,
      skipNetworkVideo: data.skipNetworkVideo !== false,
      librarySourceFilterActive: data.librarySourceFilterActive === true,
      librarySources: normalizeLibrarySourcesForStore(data.librarySources),
      scrobbleSources,
      onlyMiot: deriveOnlyMiot(scrobbleSources),
      enabled: data.enabled !== false,
      pendingToken: typeof data.pendingToken === "string" ? data.pendingToken : "",
      needsReconnect: data.needsReconnect === true,
      minDurationSec: numOr(data.minDurationSec, DEFAULTS.minDurationSec),
      delayPercent: numOr(data.delayPercent, DEFAULTS.delayPercent),
      delayMaxSec: numOr(data.delayMaxSec, DEFAULTS.delayMaxSec),
      lovedSyncTarget: normalizeLovedSyncTarget(data.lovedSyncTarget),
      lovedPlaylistName:
        typeof data.lovedPlaylistName === "string" ? data.lovedPlaylistName : DEFAULTS.lovedPlaylistName,
      lovedWritebackEnabled: data.lovedWritebackEnabled === true,
      statsSyncHardCap: normalizeHardCap(
        data.statsSyncHardCap !== undefined ? data.statsSyncHardCap : DEFAULTS.statsSyncHardCap
      ),
      listenbrainzToken: typeof data.listenbrainzToken === "string" ? data.listenbrainzToken : "",
      listenbrainzUsername:
        typeof data.listenbrainzUsername === "string" ? data.listenbrainzUsername : "",
      scrobbleTargets: normalizeScrobbleTargets(data.scrobbleTargets),
      statsSourceMode: normalizeStatsSourceMode(data.statsSourceMode),
      statsPreferredAccount: normalizeStatsPreferredAccount(data.statsPreferredAccount),
      ...(() => {
        const lovedSrc = lovedSourceFromLegacy({
          mode: data.lovedSourceMode,
          preferred: data.lovedPreferredAccount,
          listenbrainzLovedSyncEnabled: data.listenbrainzLovedSyncEnabled,
        });
        return {
          lovedSourceMode: lovedSrc.mode,
          lovedPreferredAccount: lovedSrc.preferred,
          listenbrainzLovedSyncEnabled:
            lovedSrc.preferred === "listenbrainz" || lovedSrc.mode === "fallback",
        };
      })(),
      // Legacy write-back always hit Last.fm; missing key → true.
      lastfmWritebackEnabled: data.lastfmWritebackEnabled !== false,
      listenbrainzWritebackEnabled: data.listenbrainzWritebackEnabled === true,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export async function saveSettings(partial: Partial<PluginSettings>): Promise<PluginSettings> {
  const cur = await loadSettings();
  const next: PluginSettings = { ...cur, ...partial };
  next.scrobbleSources = normalizeScrobbleSources(next.scrobbleSources);
  next.onlyMiot = deriveOnlyMiot(next.scrobbleSources);
  // Drop legacy keys if still present in raw storage merge paths.
  const toStore = { ...next } as Record<string, unknown>;
  delete toStore.earlyOnThreshold;
  delete toStore.scrobbleRemote;
  await songloft.storage.set(SETTINGS_KEY, toStore);
  return next;
}

/** User intentionally disconnected → 未连接 */
export async function clearSession(): Promise<PluginSettings> {
  return saveSettings({
    sessionKey: "",
    username: "",
    pendingToken: "",
    needsReconnect: false,
  });
}

/** Session died / key rotated → 需重新连接（保留 username 便于展示） */
export async function markSessionInvalid(): Promise<PluginSettings> {
  return saveSettings({
    sessionKey: "",
    pendingToken: "",
    needsReconnect: true,
  });
}

export interface LogEntry {
  ts: number;
  level: "info" | "warn" | "error";
  message: string;
}

export async function appendLog(level: LogEntry["level"], message: string): Promise<void> {
  let list: LogEntry[] = [];
  try {
    const raw = await songloft.storage.get(LOG_KEY);
    const data = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (Array.isArray(data)) list = data as LogEntry[];
  } catch {
    list = [];
  }
  list.push({ ts: Date.now(), level, message });
  if (list.length > MAX_LOG) list = list.slice(-MAX_LOG);
  await songloft.storage.set(LOG_KEY, list);
}

export async function loadLog(): Promise<LogEntry[]> {
  try {
    const raw = await songloft.storage.get(LOG_KEY);
    const data = typeof raw === "string" ? JSON.parse(raw) : raw;
    return Array.isArray(data) ? (data as LogEntry[]) : [];
  } catch {
    return [];
  }
}

/** Structured recent scrobble attempts for the settings observation panel. */
export interface ScrobbleRecord {
  id?: string;
  ts: number;
  title: string;
  artist: string;
  ok: boolean;
  /** Human-readable failure reason (never secrets). Optional path hint on success. */
  reason?: string;
  source?: string;
  /** early-threshold | finish | skip | switch | replay | nowplaying | test | love | unlove | loved_playlist_sync | loved_writeback | stats_sync | retry */
  path?: string;
  startedAtSec?: number;
  album?: string;
  durationSec?: number;
  songId?: number;
}

export function newScrobbleRecordId(): string {
  return `sr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

/** Pure ring-buffer append (newest at end); keeps at most `max` entries. */
export function pushScrobbleRecord(
  list: ScrobbleRecord[],
  entry: ScrobbleRecord,
  max: number = MAX_SCROBBLE_RECORDS
): ScrobbleRecord[] {
  const next = list.concat(entry);
  return next.length > max ? next.slice(-max) : next;
}

/** Strip hex blobs / labeled secrets before any user-facing string leaves the plugin. */
export function stripSecrets(raw: string): string {
  let s = String(raw ?? "");
  s = s.replace(/[a-fA-F0-9]{32,}/g, "[已隐藏]");
  s = s.replace(
    /\b(api[_-]?key|api[_-]?secret|shared[_-]?secret|session[_-]?key|password|token|sk)\b\s*[:=]\s*\S+/gi,
    "$1=[已隐藏]"
  );
  return s;
}

export function publicStatus(settings: PluginSettings) {
  const authorized = !!(settings.apiKey && settings.apiSecret && settings.sessionKey);
  const listenbrainzConnected = !!(settings.listenbrainzToken && settings.listenbrainzUsername);
  return {
    configured: !!(settings.apiKey && settings.apiSecret),
    authorized,
    needsReconnect: !authorized && settings.needsReconnect === true,
    username: settings.username || "",
    onlyMiot: settings.onlyMiot,
    scrobbleLocal: settings.scrobbleLocal,
    scrobbleNetwork: settings.scrobbleNetwork,
    skipNetworkWithoutMeta: settings.skipNetworkWithoutMeta !== false,
    skipNetworkVideo: settings.skipNetworkVideo !== false,
    librarySourceFilterActive: settings.librarySourceFilterActive === true,
    librarySources: settings.librarySources,
    scrobbleSources: settings.scrobbleSources,
    enabled: settings.enabled,
    hasApiKey: !!settings.apiKey,
    hasApiSecret: !!settings.apiSecret,
    pendingToken: !!settings.pendingToken,
    minDurationSec: settings.minDurationSec,
    delayPercent: settings.delayPercent,
    delayMaxSec: settings.delayMaxSec,
    lovedWritebackEnabled: settings.lovedWritebackEnabled === true,
    listenbrainzConnected,
    listenbrainzUsername: listenbrainzConnected ? settings.listenbrainzUsername : "",
    scrobbleTargets: settings.scrobbleTargets,
    statsSourceMode: settings.statsSourceMode,
    statsPreferredAccount: settings.statsPreferredAccount,
    lovedSourceMode: settings.lovedSourceMode,
    lovedPreferredAccount: settings.lovedPreferredAccount,
    listenbrainzLovedSyncEnabled: settings.listenbrainzLovedSyncEnabled === true,
    lastfmWritebackEnabled: settings.lastfmWritebackEnabled !== false,
    listenbrainzWritebackEnabled: settings.listenbrainzWritebackEnabled === true,
  };
}

export function rulesFromSettings(settings: PluginSettings) {
  return {
    minDurationSec: settings.minDurationSec,
    delayPercent: settings.delayPercent,
    delayMaxSec: settings.delayMaxSec,
  };
}

/** Map Last.fm API / thrown errors to user-facing Chinese (no secrets). */
export function friendlyLastFmError(err: unknown): string {
  const s = stripSecrets(String(err ?? ""));
  if (/Invalid session key|error\s*9\b|连接已失效/i.test(s)) {
    return "连接已失效，请重新连接账号";
  }
  if (/Authentication Failed|error\s*4\b/i.test(s)) {
    return "账号或密码不正确，请重试";
  }
  if (/Invalid API key|error\s*10\b/i.test(s)) {
    return "应用凭证无效，请检查 API Key / Secret";
  }
  if (/error\s*33\b|Subscribers Only|requires?\s+(a\s+)?Last\.?fm\s+Pro|Last\.?fm\s+Pro\s+only/i.test(s)) {
    return "Last.fm 暂时无法完成这项操作";
  }
  if (/rate limit|error\s*29\b/i.test(s)) {
    return "Last.fm 限流，请稍后再试";
  }
  if (/Service Offline|error\s*11\b/i.test(s)) {
    return "Last.fm 服务暂时不可用，请稍后再试";
  }
  if (
    /fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|network|Failed to fetch|NetworkError/i.test(
      s
    )
  ) {
    return "网络错误，请检查网络后重试";
  }
  if (/Last\.F[Mm] HTTP|HTTP \d{3}/i.test(s)) {
    return "Last.fm 暂时无响应，请稍后再试";
  }
  if (/未连接|not connected/i.test(s)) {
    return "尚未连接账号";
  }
  if (s.length > 160) return s.slice(0, 160) + "…";
  return s || "未知错误";
}

/** Alias used by scrobble observation — same sanitization + friendly map. */
export function sanitizeReason(raw: unknown): string {
  return friendlyLastFmError(raw);
}

export function isInvalidSessionError(err: unknown): boolean {
  return /Invalid session key|error\s*9\b/i.test(String(err));
}

function normalizeRecord(raw: unknown): ScrobbleRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const title = typeof o.title === "string" ? o.title : "";
  const artist = typeof o.artist === "string" ? o.artist : "";
  const ts = typeof o.ts === "number" && Number.isFinite(o.ts) ? o.ts : 0;
  if (!title && !artist && !ts) return null;
  const ok = o.ok === true;
  const rec: ScrobbleRecord = {
    ts: ts || Date.now(),
    title: title || "Unknown",
    artist: artist || "Unknown",
    ok,
  };
  if (typeof o.reason === "string" && o.reason) {
    rec.reason = sanitizeReason(o.reason);
  }
  if (typeof o.source === "string" && o.source) rec.source = o.source;
  if (typeof o.path === "string" && o.path) rec.path = o.path;
  if (typeof o.id === "string" && o.id) rec.id = o.id;
  if (typeof o.album === "string" && o.album) rec.album = o.album;
  if (typeof o.startedAtSec === "number" && Number.isFinite(o.startedAtSec)) {
    rec.startedAtSec = o.startedAtSec;
  }
  if (typeof o.durationSec === "number" && Number.isFinite(o.durationSec)) {
    rec.durationSec = o.durationSec;
  }
  if (typeof o.songId === "number" && Number.isFinite(o.songId)) rec.songId = o.songId;
  return rec;
}

export async function loadScrobbleRecords(): Promise<ScrobbleRecord[]> {
  try {
    const raw = await songloft.storage.get(SCROBBLES_KEY);
    const data = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!Array.isArray(data)) return [];
    return data.map(normalizeRecord).filter((x): x is ScrobbleRecord => !!x);
  } catch {
    return [];
  }
}

export async function appendScrobbleRecord(input: {
  id?: string;
  title: string;
  artist: string;
  ok: boolean;
  reason?: string;
  source?: string;
  path?: string;
  ts?: number;
  startedAtSec?: number;
  album?: string;
  durationSec?: number;
  songId?: number;
}): Promise<ScrobbleRecord[]> {
  const list = await loadScrobbleRecords();
  const entry: ScrobbleRecord = {
    id: input.id ?? newScrobbleRecordId(),
    ts: input.ts ?? Date.now(),
    title: input.title || "Unknown",
    artist: input.artist || "Unknown",
    ok: !!input.ok,
    source: input.source,
    path: input.path,
    startedAtSec: input.startedAtSec,
    album: input.album,
    durationSec: input.durationSec,
    songId: input.songId,
  };
  if (!input.ok) {
    entry.reason = sanitizeReason(input.reason || "未知错误");
  } else if (input.reason) {
    entry.reason = sanitizeReason(input.reason);
  }
  const next = pushScrobbleRecord(list, entry);
  await songloft.storage.set(SCROBBLES_KEY, next);
  return next;
}

/** Last successful/failed Loved → Songloft 红心（收藏） sync summary (settings page). */
export interface LovedPlaylistSyncStored {
  ts: number;
  ok: boolean;
  loved: number;
  matched: number;
  unmatched: number;
  truncated?: boolean;
  playlistId?: number;
  playlistIdChanged?: boolean;
  reason?: string;
  unmatchedSamples?: Array<{ artist: string; title: string }>;
  /** Resolved playlist name used for this sync. */
  playlistName?: string;
}

const LOVED_SYNC_KEY = "loved_playlist_sync";

export async function loadLovedPlaylistSync(): Promise<LovedPlaylistSyncStored | null> {
  try {
    const raw = await songloft.storage.get(LOVED_SYNC_KEY);
    const data = asObject(raw);
    if (!data || typeof data.ts !== "number") return null;
    const out: LovedPlaylistSyncStored = {
      ts: data.ts as number,
      ok: data.ok === true,
      loved: numOr(data.loved, 0),
      matched: numOr(data.matched, 0),
      unmatched: numOr(data.unmatched, 0),
    };
    if (data.truncated === true) out.truncated = true;
    if (typeof data.playlistId === "number") out.playlistId = data.playlistId;
    if (data.playlistIdChanged === true) out.playlistIdChanged = true;
    if (typeof data.playlistName === "string" && data.playlistName.trim()) {
      out.playlistName = data.playlistName.trim();
    }
    if (typeof data.reason === "string" && data.reason) {
      out.reason = sanitizeReason(data.reason);
    }
    if (Array.isArray(data.unmatchedSamples)) {
      out.unmatchedSamples = (data.unmatchedSamples as unknown[])
        .map((x) => {
          if (!x || typeof x !== "object") return null;
          const o = x as Record<string, unknown>;
          const artist = typeof o.artist === "string" ? o.artist : "";
          const title = typeof o.title === "string" ? o.title : "";
          if (!artist && !title) return null;
          return { artist, title };
        })
        .filter((x): x is { artist: string; title: string } => !!x)
        .slice(0, 10);
    }
    return out;
  } catch {
    return null;
  }
}

export async function saveLovedPlaylistSync(
  result: LovedPlaylistSyncStored
): Promise<LovedPlaylistSyncStored> {
  const toStore: LovedPlaylistSyncStored = {
    ts: result.ts,
    ok: !!result.ok,
    loved: result.loved | 0,
    matched: result.matched | 0,
    unmatched: result.unmatched | 0,
  };
  if (result.truncated) toStore.truncated = true;
  if (typeof result.playlistId === "number") toStore.playlistId = result.playlistId;
  if (result.playlistIdChanged) toStore.playlistIdChanged = true;
  if (typeof result.playlistName === "string" && result.playlistName.trim()) {
    toStore.playlistName = result.playlistName.trim();
  }
  if (!result.ok && result.reason) toStore.reason = sanitizeReason(result.reason);
  else if (result.reason) toStore.reason = sanitizeReason(result.reason);
  if (result.unmatchedSamples?.length) {
    toStore.unmatchedSamples = result.unmatchedSamples.slice(0, 10);
  }
  await songloft.storage.set(LOVED_SYNC_KEY, toStore);
  return toStore;
}

const LOVED_SCHEDULE_KEY = "loved_schedule";

const WRITEBACK_SNAPSHOT_KEY = "loved_writeback_snapshot";

function stringArray(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string" && !!x) : [];
}

function numberArray(raw: unknown): number[] {
  return Array.isArray(raw)
    ? raw.filter((x): x is number => typeof x === "number" && Number.isFinite(x))
    : [];
}

/** 写回快照：仅在成功落盘后写入，缺失/损坏一律视为没有快照。 */
export async function loadWritebackSnapshot(): Promise<WritebackSnapshot | null> {
  try {
    const raw = await songloft.storage.get(WRITEBACK_SNAPSHOT_KEY);
    const data = asObject(raw);
    if (typeof data.ts !== "number" || !Number.isFinite(data.ts)) return null;
    const out: WritebackSnapshot = {
      ts: data.ts,
      lovedKeys: stringArray(data.lovedKeys),
      favoriteIds: numberArray(data.favoriteIds),
    };
    if (data.songKeys && typeof data.songKeys === "object") {
      const songKeys: Record<string, string> = {};
      for (const [k, v] of Object.entries(data.songKeys as Record<string, unknown>)) {
        if (typeof v === "string" && v) songKeys[k] = v;
      }
      out.songKeys = songKeys;
    }
    if (data.truncated === true) out.truncated = true;
    return out;
  } catch {
    return null;
  }
}

export async function saveWritebackSnapshot(snapshot: WritebackSnapshot): Promise<void> {
  const toStore: Record<string, unknown> = {
    ts: snapshot.ts,
    lovedKeys: stringArray(snapshot.lovedKeys),
    favoriteIds: numberArray(snapshot.favoriteIds),
  };
  if (snapshot.songKeys) toStore.songKeys = { ...snapshot.songKeys };
  if (snapshot.truncated) toStore.truncated = true;
  await songloft.storage.set(WRITEBACK_SNAPSHOT_KEY, toStore);
}

export async function clearWritebackSnapshot(): Promise<void> {
  await songloft.storage.set(WRITEBACK_SNAPSHOT_KEY, null);
}

/** 写回 UI/设置页用的轻量元数据（起点失败原因、最近结果等）。 */
export interface WritebackMeta {
  snapshotError: string;
  lastError: string;
  lastResultOk: boolean | null;
  paused: boolean;
  /** 是否曾经成功打开过写回（用于区分首次/再打开 toast）。 */
  openedOnce: boolean;
}

const WRITEBACK_META_KEY = "loved_writeback_meta";

const DEFAULT_WRITEBACK_META: WritebackMeta = {
  snapshotError: "",
  lastError: "",
  lastResultOk: null,
  paused: false,
  openedOnce: false,
};

export async function loadWritebackMeta(): Promise<WritebackMeta> {
  try {
    const raw = await songloft.storage.get(WRITEBACK_META_KEY);
    const data = asObject(raw);
    return {
      snapshotError: typeof data.snapshotError === "string" ? data.snapshotError : "",
      lastError: typeof data.lastError === "string" ? data.lastError : "",
      lastResultOk:
        data.lastResultOk === true ? true : data.lastResultOk === false ? false : null,
      paused: data.paused === true,
      openedOnce: data.openedOnce === true,
    };
  } catch {
    return { ...DEFAULT_WRITEBACK_META };
  }
}

export async function saveWritebackMeta(meta: WritebackMeta): Promise<WritebackMeta> {
  const toStore: WritebackMeta = {
    snapshotError: typeof meta.snapshotError === "string" ? meta.snapshotError : "",
    lastError: typeof meta.lastError === "string" ? meta.lastError : "",
    lastResultOk:
      meta.lastResultOk === true ? true : meta.lastResultOk === false ? false : null,
    paused: meta.paused === true,
    openedOnce: meta.openedOnce === true,
  };
  await songloft.storage.set(WRITEBACK_META_KEY, toStore);
  return toStore;
}

export async function clearWritebackMeta(): Promise<void> {
  await songloft.storage.set(WRITEBACK_META_KEY, { ...DEFAULT_WRITEBACK_META });
}

export async function loadLovedSchedule(): Promise<LovedScheduleState> {
  try {
    const raw = await songloft.storage.get(LOVED_SCHEDULE_KEY);
    const data = asObject(raw);
    const lastSuccessAt =
      typeof data.lastSuccessAt === "number" && Number.isFinite(data.lastSuccessAt)
        ? data.lastSuccessAt
        : null;
    const nextDueAt =
      typeof data.nextDueAt === "number" && Number.isFinite(data.nextDueAt)
        ? data.nextDueAt
        : null;
    return {
      enabled: data.enabled === true,
      intervalHours: normalizeIntervalHours(data.intervalHours),
      lastSuccessAt,
      nextDueAt,
    };
  } catch {
    return { ...DEFAULT_LOVED_SCHEDULE };
  }
}

export async function saveLovedSchedule(
  partial: Partial<LovedScheduleState>
): Promise<LovedScheduleState> {
  const cur = await loadLovedSchedule();
  const next: LovedScheduleState = {
    enabled: partial.enabled !== undefined ? !!partial.enabled : cur.enabled,
    intervalHours: normalizeIntervalHours(
      partial.intervalHours !== undefined ? partial.intervalHours : cur.intervalHours
    ),
    lastSuccessAt:
      partial.lastSuccessAt !== undefined
        ? partial.lastSuccessAt == null || !Number.isFinite(partial.lastSuccessAt as number)
          ? null
          : (partial.lastSuccessAt as number)
        : cur.lastSuccessAt,
    nextDueAt:
      partial.nextDueAt !== undefined
        ? partial.nextDueAt == null || !Number.isFinite(partial.nextDueAt as number)
          ? null
          : (partial.nextDueAt as number)
        : cur.nextDueAt,
  };
  await songloft.storage.set(LOVED_SCHEDULE_KEY, next);
  return next;
}


/** Last successful/failed recent-tracks → stats sync summary (settings page). */
export interface StatsSyncStored {
  ts: number;
  ok: boolean;
  fetched: number;
  matched: number;
  imported: number;
  skippedNear: number;
  skippedExact: number;
  unmatched: number;
  truncated?: boolean;
  watermarkUts: number;
  /** Per-account watermarks so fallback / switch does not cross-pollute. */
  watermarksByAccount?: Partial<Record<AccountId, number>>;
  /** Which account supplied this run. */
  accountId?: AccountId;
  nearWindowStrategy: string;
  hardCap: number;
  reason?: string;
  unmatchedSamples?: Array<{ artist: string; title: string }>;
}

const STATS_SYNC_KEY = "stats_sync_state";

export async function loadStatsSyncState(): Promise<StatsSyncStored | null> {
  try {
    const raw = await songloft.storage.get(STATS_SYNC_KEY);
    const data = asObject(raw);
    if (!data || typeof data.ts !== "number") return null;
    const out: StatsSyncStored = {
      ts: data.ts as number,
      ok: data.ok === true,
      fetched: numOr(data.fetched, 0),
      matched: numOr(data.matched, 0),
      imported: numOr(data.imported, 0),
      skippedNear: numOr(data.skippedNear, 0),
      skippedExact: numOr(data.skippedExact, 0),
      unmatched: numOr(data.unmatched, 0),
      watermarkUts: numOr(data.watermarkUts, 0),
      nearWindowStrategy:
        typeof data.nearWindowStrategy === "string" && data.nearWindowStrategy
          ? data.nearWindowStrategy
          : NEAR_WINDOW_STRATEGY,
      hardCap: normalizeHardCap(data.hardCap),
    };
    if (data.accountId === "lastfm" || data.accountId === "listenbrainz") {
      out.accountId = data.accountId;
    }
    if (data.watermarksByAccount && typeof data.watermarksByAccount === "object") {
      const map: Partial<Record<AccountId, number>> = {};
      const rawMap = data.watermarksByAccount as Record<string, unknown>;
      if (typeof rawMap.lastfm === "number") map.lastfm = Math.max(0, Math.floor(rawMap.lastfm));
      if (typeof rawMap.listenbrainz === "number") {
        map.listenbrainz = Math.max(0, Math.floor(rawMap.listenbrainz));
      }
      out.watermarksByAccount = map;
    }
    if (data.truncated === true) out.truncated = true;
    if (typeof data.reason === "string" && data.reason) {
      out.reason = sanitizeReason(data.reason);
    }
    if (Array.isArray(data.unmatchedSamples)) {
      out.unmatchedSamples = (data.unmatchedSamples as unknown[])
        .map((x) => {
          if (!x || typeof x !== "object") return null;
          const o = x as Record<string, unknown>;
          const artist = typeof o.artist === "string" ? o.artist : "";
          const title = typeof o.title === "string" ? o.title : "";
          if (!artist && !title) return null;
          return { artist, title };
        })
        .filter((x): x is { artist: string; title: string } => !!x)
        .slice(0, 10);
    }
    return out;
  } catch {
    return null;
  }
}

export async function saveStatsSyncState(result: StatsSyncStored): Promise<StatsSyncStored> {
  const toStore: StatsSyncStored = {
    ts: result.ts,
    ok: !!result.ok,
    fetched: result.fetched | 0,
    matched: result.matched | 0,
    imported: result.imported | 0,
    skippedNear: result.skippedNear | 0,
    skippedExact: result.skippedExact | 0,
    unmatched: result.unmatched | 0,
    watermarkUts: Math.max(0, result.watermarkUts | 0),
    nearWindowStrategy: result.nearWindowStrategy || NEAR_WINDOW_STRATEGY,
    hardCap: normalizeHardCap(result.hardCap),
  };
  if (result.accountId === "lastfm" || result.accountId === "listenbrainz") {
    toStore.accountId = result.accountId;
  }
  if (result.watermarksByAccount) {
    toStore.watermarksByAccount = { ...result.watermarksByAccount };
  }
  if (result.truncated) toStore.truncated = true;
  if (result.reason) toStore.reason = sanitizeReason(result.reason);
  if (result.unmatchedSamples?.length) {
    toStore.unmatchedSamples = result.unmatchedSamples.slice(0, 10);
  }
  await songloft.storage.set(STATS_SYNC_KEY, toStore);
  return toStore;
}

const STATS_SCHEDULE_KEY = "stats_schedule";

export async function loadStatsSchedule(): Promise<StatsScheduleState> {
  try {
    const raw = await songloft.storage.get(STATS_SCHEDULE_KEY);
    const data = asObject(raw);
    const lastSuccessAt =
      typeof data.lastSuccessAt === "number" && Number.isFinite(data.lastSuccessAt)
        ? data.lastSuccessAt
        : null;
    const nextDueAt =
      typeof data.nextDueAt === "number" && Number.isFinite(data.nextDueAt)
        ? data.nextDueAt
        : null;
    return {
      enabled: data.enabled === true,
      intervalHours: normalizeStatsIntervalHours(data.intervalHours),
      lastSuccessAt,
      nextDueAt,
    };
  } catch {
    return { ...DEFAULT_STATS_SCHEDULE };
  }
}

export async function saveStatsSchedule(
  partial: Partial<StatsScheduleState>
): Promise<StatsScheduleState> {
  const cur = await loadStatsSchedule();
  const next: StatsScheduleState = {
    enabled: partial.enabled !== undefined ? !!partial.enabled : cur.enabled,
    intervalHours: normalizeStatsIntervalHours(
      partial.intervalHours !== undefined ? partial.intervalHours : cur.intervalHours
    ),
    lastSuccessAt:
      partial.lastSuccessAt !== undefined
        ? partial.lastSuccessAt == null || !Number.isFinite(partial.lastSuccessAt as number)
          ? null
          : (partial.lastSuccessAt as number)
        : cur.lastSuccessAt,
    nextDueAt:
      partial.nextDueAt !== undefined
        ? partial.nextDueAt == null || !Number.isFinite(partial.nextDueAt as number)
          ? null
          : (partial.nextDueAt as number)
        : cur.nextDueAt,
  };
  await songloft.storage.set(STATS_SCHEDULE_KEY, next);
  return next;
}

