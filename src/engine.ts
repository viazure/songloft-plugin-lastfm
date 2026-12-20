import type { PlayEvent } from "@songloft/plugin-sdk";
import { LastFmScrobbler } from "./scrobbler";
import type { Listen } from "./scrobbler";
import {
  appendLog,
  appendScrobbleRecord,
  loadSettings,
  rulesFromSettings,
} from "./store";
import {
  qualifiesForScrobble,
  shouldFlushAbandoned,
  thresholdDelayMs,
  type ScrobbleRuleConfig,
} from "./rules";
import { getScrobbleSkipReason, isNetworkSongType } from "./source-filter";
import {
  getLastFmClient,
  refreshAccountClients,
  submitListenFanout,
  summarizeFanout,
} from "./submit";
import { drainAfterPlayEvent, enqueueFromFanout } from "./scrobble-retry";

/** In-flight track state for threshold / dedupe. */
interface ActivePlay {
  songId: number;
  title: string;
  artist: string;
  album?: string;
  durationSec: number;
  startedAtSec: number;
  source: string;
  scrobbled: boolean;
  /** True only when a real `play` event opened this session. */
  sawPlay: boolean;
  earlyTimer: ReturnType<typeof setTimeout> | null;
  /** Shared promise so early-timer and switch-flush cannot double-scrobble. */
  scrobbleInflight: Promise<void> | null;
}

const active = new Map<number, ActivePlay>();

/** Latest play cache for manual love/unlove (independent of onlyMiot). */
export interface LastPlayCache {
  title: string;
  artist: string;
  songId?: number;
  source?: string;
  atMs: number;
}

let lastPlayCache: LastPlayCache | null = null;

export function getLastPlayCache(): LastPlayCache | null {
  return lastPlayCache ? { ...lastPlayCache } : null;
}

function rememberLastPlay(input: { title: string; artist: string; songId?: number; source?: string }): void {
  lastPlayCache = {
    title: input.title || "Unknown",
    artist: input.artist || "Unknown",
    songId: input.songId,
    source: input.source,
    atMs: Date.now(),
  };
}

export async function refreshScrobbler(): Promise<LastFmScrobbler | null> {
  const { lastfm } = await refreshAccountClients();
  return lastfm;
}

/** Last.fm client only — loved / writeback / diagnostics stay on Last.fm. */
export function getScrobbler(): LastFmScrobbler | null {
  return getLastFmClient();
}

async function songMeta(songId: number): Promise<{
  album?: string;
  durationSec: number;
  type?: string;
  artist?: string;
  isVideo?: boolean;
  pluginEntryPath?: string;
  dedupKey?: string;
  metaReadFailed?: boolean;
  songNotFound?: boolean;
}> {
  try {
    const song = (await songloft.songs.getById(songId)) as {
      album?: string;
      duration?: number;
      type?: string;
      artist?: string;
      is_video?: boolean;
      isVideo?: boolean;
      plugin_entry_path?: string;
      pluginEntryPath?: string;
      dedup_key?: string;
      dedupKey?: string;
    } | null;
    if (!song) {
      return { durationSec: 0, songNotFound: true };
    }
    const durationSec =
      typeof song.duration === "number" && song.duration > 0 ? song.duration : 0;
    const type = typeof song.type === "string" && song.type ? song.type : undefined;
    const artist = typeof song.artist === "string" ? song.artist : undefined;
    const isVideo =
      song.is_video === true || song.isVideo === true
        ? true
        : song.is_video === false || song.isVideo === false
          ? false
          : undefined;
    const pluginEntryPath =
      (typeof song.plugin_entry_path === "string" && song.plugin_entry_path) ||
      (typeof song.pluginEntryPath === "string" && song.pluginEntryPath) ||
      undefined;
    const dedupKey =
      (typeof song.dedup_key === "string" && song.dedup_key) ||
      (typeof song.dedupKey === "string" && song.dedupKey) ||
      undefined;
    return {
      album: song.album || undefined,
      durationSec,
      type,
      artist,
      isVideo,
      pluginEntryPath,
      dedupKey,
    };
  } catch {
    // Read failure → content / fine-filter fail-open.
    return { durationSec: 0, metaReadFailed: true };
  }
}

function toListen(p: ActivePlay): Listen {
  return {
    title: p.title,
    artist: p.artist,
    album: p.album,
    durationSec: p.durationSec > 0 ? p.durationSec : undefined,
    startedAtSec: p.startedAtSec,
    songId: p.songId,
    source: p.source,
  };
}

function clearEarly(play: ActivePlay): void {
  if (play.earlyTimer != null) {
    clearTimeout(play.earlyTimer);
    play.earlyTimer = null;
  }
}

function eventUnixSec(event: PlayEvent): number {
  const ts = event.timestamp || Date.now();
  return ts > 1e12 ? Math.floor(ts / 1000) : Math.floor(ts);
}

async function doScrobble(
  play: ActivePlay,
  reason: string,
  rules: ScrobbleRuleConfig
): Promise<void> {
  if (play.scrobbled) return;
  // Serialize early-threshold vs switch/replay flush around the same listen.
  if (play.scrobbleInflight) {
    await play.scrobbleInflight;
    return;
  }
  const run = (async () => {
    if (play.scrobbled) return;
    const fanout = await submitListenFanout("scrobble", toListen(play));
    const listen = toListen(play);
    if (!fanout.anyReady) {
      songloft.log.info(`[lastfm] skip scrobble (${reason}): not connected`);
      await appendScrobbleRecord({
        title: play.title,
        artist: play.artist,
        ok: false,
        reason: "尚未连接账号",
        source: play.source,
        path: reason,
        startedAtSec: play.startedAtSec,
        album: play.album,
        durationSec: play.durationSec > 0 ? play.durationSec : undefined,
        songId: play.songId,
      });
      await appendLog("warn", `scrobble skipped (not connected): ${play.artist} - ${play.title}`);
      return;
    }
    if (fanout.anyOk) {
      play.scrobbled = true;
      clearEarly(play);
      const failSummary = summarizeFanout(fanout.results);
      const saved = await appendScrobbleRecord({
        title: play.title,
        artist: play.artist,
        ok: true,
        reason: failSummary || undefined,
        source: play.source,
        path: reason,
        startedAtSec: play.startedAtSec,
        album: play.album,
        durationSec: play.durationSec > 0 ? play.durationSec : undefined,
        songId: play.songId,
      });
      const recordId = saved[saved.length - 1]?.id;
      await enqueueFromFanout({
        recordId,
        listen,
        results: fanout.results,
        path: reason,
      });
      await appendLog(
        "info",
        `scrobble: ${play.artist} - ${play.title} (${play.source}, ${reason})`
      );
      songloft.log.info(`[lastfm] scrobble ${play.artist} - ${play.title} (${reason})`);
    } else {
      const msg = summarizeFanout(fanout.results) || "记录失败";
      const saved = await appendScrobbleRecord({
        title: play.title,
        artist: play.artist,
        ok: false,
        reason: msg,
        source: play.source,
        path: reason,
        startedAtSec: play.startedAtSec,
        album: play.album,
        durationSec: play.durationSec > 0 ? play.durationSec : undefined,
        songId: play.songId,
      });
      const recordId = saved[saved.length - 1]?.id;
      await enqueueFromFanout({
        recordId,
        listen,
        results: fanout.results,
        path: reason,
      });
      await appendLog("error", `scrobble failed: ${msg}`);
      songloft.log.error(`[lastfm] scrobble failed: ${msg}`);
    }
  })();
  play.scrobbleInflight = run;
  try {
    await run;
  } finally {
    if (play.scrobbleInflight === run) play.scrobbleInflight = null;
  }
}

function scheduleEarly(play: ActivePlay, rules: ScrobbleRuleConfig): void {
  clearEarly(play);
  if (!play.sawPlay || play.scrobbled) return;
  const delay = thresholdDelayMs(play.durationSec, rules);
  play.earlyTimer = setTimeout(() => {
    play.earlyTimer = null;
    // Best-effort continuous-play assumption after a real play event.
    // Not verified position; pause/seek invisible. Always on; miot often finish-only.
    const playedProxy = delay / 1000;
    if (!qualifiesForScrobble(play.durationSec, playedProxy, rules)) return;
    void doScrobble(play, "early-threshold", rules);
  }, delay);
}

/**
 * Host often emits play(B) without skip/finish(A). Previously we only clearEarly+delete,
 * which races the early timer at the threshold and drops wall-clock-qualified listens.
 * Flush with the same continuous-play assumption as early-threshold.
 */
async function flushAbandonedPlay(
  play: ActivePlay,
  nowSec: number,
  rules: ScrobbleRuleConfig,
  reason: "switch" | "replay"
): Promise<void> {
  clearEarly(play);
  const { flush, playedSec } = shouldFlushAbandoned({
    sawPlay: play.sawPlay,
    scrobbled: play.scrobbled,
    durationSec: play.durationSec,
    startedAtSec: play.startedAtSec,
    nowSec,
    rules,
  });
  if (!flush) {
    if (play.sawPlay && !play.scrobbled) {
      await appendLog(
        "info",
        `abandon without scrobble (${reason}, played=${playedSec}s): ${play.artist} - ${play.title}`
      );
    }
    return;
  }
  await doScrobble(play, reason, rules);
}

export async function handlePlayEvent(event: PlayEvent): Promise<void> {
  const title = event.song.title || "Unknown";
  const artist = event.song.artist || "Unknown";
  const source = event.source || "unknown";
  const songId = event.song.id;
  const startedAtSec = eventUnixSec(event);

  // Always remember latest play for manual love/unlove (not gated by onlyMiot/enabled).
  if (event.type === "play") {
    rememberLastPlay({ title, artist, songId, source });
  }

  const settings = await loadSettings();
  if (!settings.enabled) return;

  // Content + network fine filter + playback source. Sources absorb legacy onlyMiot.
  const whitelistOn = settings.librarySourceFilterActive === true;
  const needMeta =
    whitelistOn ||
    !settings.scrobbleLocal ||
    !settings.scrobbleNetwork ||
    settings.skipNetworkWithoutMeta !== false ||
    settings.skipNetworkVideo !== false;
  const metaForFilter = needMeta ? await songMeta(songId) : { durationSec: 0 };
  const songType = metaForFilter.type;
  const skipReason = getScrobbleSkipReason({
    scrobbleLocal: settings.scrobbleLocal,
    scrobbleNetwork: settings.scrobbleNetwork,
    scrobbleSources: settings.scrobbleSources,
    librarySourceFilterActive: settings.librarySourceFilterActive,
    librarySources: settings.librarySources,
    songType,
    playSource: event.source,
    skipNetworkWithoutMeta: settings.skipNetworkWithoutMeta,
    skipNetworkVideo: settings.skipNetworkVideo,
    isVideo: metaForFilter.isVideo,
    pluginEntryPath: metaForFilter.pluginEntryPath,
    dedupKey: metaForFilter.dedupKey,
    metaReadFailed: metaForFilter.metaReadFailed,
    songNotFound: metaForFilter.songNotFound,
  });
  if (skipReason) {
    const level = skipReason.startsWith("未记录：") ? "warn" : "info";
    songloft.log[level](
      `[lastfm] skip ${event.type}: ${skipReason} ${artist} - ${title} (${source})`
    );
    await appendLog(level, `skip (${event.type}): ${skipReason} · ${artist} - ${title} (${source})`);
    await appendScrobbleRecord({
      title,
      artist,
      ok: false,
      reason: skipReason,
      source,
      path: event.type,
    });
    return;
  }

  const rules = rulesFromSettings(settings);

  const clients = await refreshAccountClients(settings);
  const lastfmReady = !!(clients.lastfm && (await clients.lastfm.isReady()));
  const lbReady = !!(clients.listenbrainz && (await clients.listenbrainz.isReady()));
  const targets = settings.scrobbleTargets || ["lastfm"];
  const anyTargetReady =
    (targets.includes("lastfm") && lastfmReady) ||
    (targets.includes("listenbrainz") && lbReady);
  if (!anyTargetReady) {
    songloft.log.info(`[lastfm] skip ${event.type}: not connected`);
    await appendScrobbleRecord({
      title,
      artist,
      ok: false,
      reason: "尚未连接账号",
      source,
      path: event.type,
    });
    return;
  }

  if (event.type === "play") {
    // New play: flush other sessions that already crossed threshold, then drop them.
    for (const [id, other] of [...active.entries()]) {
      if (id !== songId) {
        await flushAbandonedPlay(other, startedAtSec, rules, "switch");
        active.delete(id);
      }
    }
    const meta = await songMeta(songId);
    const prev = active.get(songId);
    if (prev) {
      // Same songId re-play (restart / re-queue): flush prior listen if qualified.
      await flushAbandonedPlay(prev, startedAtSec, rules, "replay");
      active.delete(songId);
    }
    const play: ActivePlay = {
      songId,
      title,
      artist,
      album: meta.album,
      durationSec: meta.durationSec,
      startedAtSec,
      source,
      scrobbled: false,
      sawPlay: true,
      earlyTimer: null,
      scrobbleInflight: null,
    };
    active.set(songId, play);
    const np = await submitListenFanout("nowplaying", toListen(play));
    if (np.anyOk) {
      await appendLog("info", `nowplaying: ${artist} - ${title} (${source})`);
      songloft.log.info(`[lastfm] nowplaying ${artist} - ${title}`);
    } else {
      const msg = summarizeFanout(np.results) || "正在播放更新失败";
      // Now-playing failures are not queued for retry.
      await appendScrobbleRecord({
        title,
        artist,
        ok: false,
        reason: msg,
        source,
        path: "nowplaying",
      });
      await appendLog("error", `nowplaying failed: ${msg}`);
      songloft.log.error(`[lastfm] nowplaying failed: ${msg}`);
    }
    scheduleEarly(play, rules);
    return;
  }

  if (event.type === "finish" || event.type === "skip") {
    let play = active.get(songId);
    if (!play) {
      const meta = await songMeta(songId);
      play = {
        songId,
        title,
        artist,
        album: meta.album,
        durationSec: meta.durationSec,
        startedAtSec,
        source,
        scrobbled: false,
        sawPlay: false,
        earlyTimer: null,
      scrobbleInflight: null,
      };
      active.set(songId, play);
    }
    clearEarly(play);

    if (play.scrobbled) {
      active.delete(songId);
      return;
    }

    const endSec = eventUnixSec(event);
    // Observed listen: prefer elapsed since real play; finish-only without play
    // may use host-declared full duration (finish means track completed).
    let playedSec: number;
    if (play.sawPlay) {
      playedSec = Math.max(0, endSec - play.startedAtSec);
      // Host `finish` means track completed; credit full duration if known.
      if (event.type === "finish" && play.durationSec > 0) {
        playedSec = Math.max(playedSec, play.durationSec);
      }
    } else if (event.type === "finish" && play.durationSec > 0) {
      // finish-only (common on miot): no invented mid-track progress — full duration only.
      playedSec = play.durationSec;
    } else {
      // skip/finish without prior play and unknown duration: cannot invent listen time.
      playedSec = Math.max(0, endSec - play.startedAtSec);
    }

    const ok = qualifiesForScrobble(play.durationSec, playedSec, rules);
    if (!ok) {
      await appendLog(
        "info",
        `skip scrobble (${event.type}, played=${playedSec}s): ${artist} - ${title}`
      );
      active.delete(songId);
      return;
    }
    await doScrobble(play, event.type, rules);
    active.delete(songId);
  }
}

export function subscribePlayEvents(): void {
  songloft.events.onPlayEvent(async (event: PlayEvent) => {
    try {
      await handlePlayEvent(event);
      await drainAfterPlayEvent();
    } catch (e) {
      songloft.log.error(`[lastfm] play handler: ${String(e)}`);
    }
  });
  songloft.log.info("[lastfm] play event subscribed");
}

export function unsubscribePlayEvents(): void {
  for (const play of active.values()) clearEarly(play);
  active.clear();
  lastPlayCache = null;
  songloft.events.offPlayEvent();
}

/** Test seam: inspect/clear in-memory sessions (no I/O). */
export function _testActiveSize(): number {
  return active.size;
}
