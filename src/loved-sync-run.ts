/** Shared Loved → Songloft 红心（收藏） sync runner (manual + scheduled). */

import {
  lovedAccountOrder,
  shouldAdvanceLovedFallback,
  type AccountId,
} from "./accounts";
import { getScrobbler, refreshScrobbler } from "./engine";
import { LastFmScrobbler } from "./scrobbler";
import {
  formatLovedSyncSummary,
  syncLovedToPlaylist,
  FAVORITES_PLAYLIST_NAME,
  LOVED_HARD_CAP,
  listAllLibrarySongs,
  resolveLovedPlaylistName,
  upsertLovedPlaylist,
  writeFavoritesPlaylist,
  findBuiltInFavorites,
  type LovedPlaylistSyncResult,
} from "./loved-playlist";
import { lovedScheduler } from "./loved-schedule";
import { isFullStatsSyncQueued } from "./stats-sync-run";
import { getWritebackService, syncWritebackSubscription } from "./writeback-service";
import { matchLovedTracks } from "./match";
import { friendlyListenBrainzError } from "./scrobbler/listenbrainz";
import { getListenBrainzClient, refreshAccountClients } from "./submit";
import {
  appendLog,
  appendScrobbleRecord,
  friendlyLastFmError,
  isInvalidSessionError,
  loadLovedPlaylistSync,
  loadSettings,
  markSessionInvalid,
  normalizeLovedSyncTarget,
  saveLovedPlaylistSync,
  type LovedPlaylistSyncStored,
  type LovedSyncTarget,
  type PluginSettings,
} from "./store";

/** P2: pull ListenBrainz score=1 loves and add matches only (never delete). */
async function syncListenBrainzLovesAddOnly(opts: {
  target: LovedSyncTarget;
  playlistName: string;
  playlistId?: number;
}): Promise<LovedPlaylistSyncResult> {
  const settings = await loadSettings();
  await refreshAccountClients(settings);
  const lb = getListenBrainzClient();
  const destTitle =
    opts.target === "playlist"
      ? resolveLovedPlaylistName(opts.playlistName)
      : FAVORITES_PLAYLIST_NAME;
  const ts = Date.now();
  if (!lb || !(await lb.isReady()) || !settings.listenbrainzUsername) {
    return {
      ok: false,
      ts,
      loved: 0,
      matched: 0,
      unmatched: 0,
      reason: "ListenBrainz 未连接",
      playlistName: destTitle,
    };
  }
  const loved = await lb.getLovedFeedback({
    username: settings.listenbrainzUsername,
    hardCap: LOVED_HARD_CAP,
  });
  // Empty list: do not guess empty-vs-failure — add-only / no removals.
  const usable = loved.tracks.filter((t) => t.artist.trim() && t.title.trim());
  const library = await listAllLibrarySongs(songloft.songs);
  const matched = matchLovedTracks(
    usable.map((t) => ({ artist: t.artist, title: t.title, mbid: t.recordingMbid })),
    library
  );
  let playlistId = opts.playlistId || 0;
  let created = false;
  if (matched.matchedIds.length) {
    if (opts.target === "favorites") {
      const fav = await findBuiltInFavorites(songloft.playlists);
      playlistId = opts.playlistId || fav?.id || 0;
      if (playlistId) {
        await writeFavoritesPlaylist(songloft.playlists, matched.matchedIds, playlistId, {
          allowRemove: false,
        });
      }
    } else {
      const up = await upsertLovedPlaylist(
        songloft.playlists,
        matched.matchedIds,
        resolveLovedPlaylistName(opts.playlistName),
        { allowRemove: false }
      );
      playlistId = up.playlistId;
      created = up.created;
    }
  }
  const incomplete = !loved.complete || loved.truncated;
  const incompleteNote = incomplete ? "列表不完整仅补齐" : "";
  return {
    ok: true,
    ts,
    loved: usable.length,
    matched: matched.matchedIds.length,
    unmatched: Math.max(0, usable.length - matched.matchedIds.length),
    truncated: loved.truncated || !loved.complete,
    playlistId,
    playlistIdChanged: false,
    created,
    unmatchedSamples: matched.unmatchedSamples,
    playlistName: destTitle,
    targetChanged: false,
    reason: incompleteNote,
    removalsSuppressed: true,
  };
}

export type LovedSyncSource = "manual" | "scheduled";

/** 写回开启且目的地是内置「收藏」时才做三路合并；其余情形保持覆盖语义。 */
export function shouldUseWritebackMerge(opts: {
  target: "favorites" | "playlist";
  writebackEnabled: boolean;
}): boolean {
  return opts.target === "favorites" && opts.writebackEnabled === true;
}

/** 写回开启 + 目的地=收藏：按起点三路合并，不做覆盖式对齐。 */
async function syncLovedWithWriteback(
  client: LastFmScrobbler,
  username: string
): Promise<LovedPlaylistSyncResult> {
  const merge = await getWritebackService().reconcileFavorites({
    scrobbler: client,
    username,
    hardCap: LOVED_HARD_CAP,
  });
  const ts = Date.now();
  if (!merge.ok) {
    return {
      ok: false,
      ts,
      loved: merge.loved,
      matched: merge.matched,
      unmatched: merge.unmatched,
      truncated: merge.truncated,
      unmatchedSamples: merge.unmatchedSamples,
      reason: merge.reason || "合并同步失败",
    };
  }
  const note = merge.initializedSnapshot
    ? "已记下当前喜欢作为起点（本次不补齐历史差异）"
    : `收藏 +${merge.added}/-${merge.removed} · 红心 +${merge.lovedCount}/-${merge.unlovedCount}` +
      (merge.conflicts ? ` · 冲突 ${merge.conflicts}（听本地）` : "") +
      (merge.removalsSuppressed ? " · 列表不完整已跳过删除" : "");
  // 起点刚落地（例如记起点曾失败后点「立即同步」）时补订阅。
  if (merge.initializedSnapshot) {
    try {
      await syncWritebackSubscription();
    } catch {
      /* 订阅失败不回滚已记下的起点 */
    }
  }
  return {
    ok: true,
    ts,
    loved: merge.loved,
    matched: merge.matched,
    unmatched: merge.unmatched,
    truncated: merge.truncated,
    playlistId: merge.playlistId ?? 0,
    playlistIdChanged: false,
    created: false,
    unmatchedSamples: merge.unmatchedSamples,
    playlistName: FAVORITES_PLAYLIST_NAME,
    targetChanged: false,
    reason: [note, merge.reason].filter(Boolean).join(" · "),
    removalsSuppressed: merge.removalsSuppressed,
  };
}

export interface LovedSyncRunOk {
  ok: true;
  skipped?: false;
  last: LovedPlaylistSyncStored;
  summary: string;
  playlistId: number;
  created: boolean;
  playlistIdChanged: boolean;
  truncated: boolean;
  unmatchedSamples: Array<{ artist: string; title: string }>;
  source: LovedSyncSource;
}

export interface LovedSyncRunFail {
  ok: false;
  skipped?: false;
  error: string;
  last: LovedPlaylistSyncStored;
  summary: string;
  source: LovedSyncSource;
  httpStatus: number;
}

export interface LovedSyncRunSkipped {
  ok: false;
  skipped: true;
  reason: "skipped_busy";
  source: LovedSyncSource;
}

export type LovedSyncRunResult = LovedSyncRunOk | LovedSyncRunFail | LovedSyncRunSkipped;

async function runLovedFromLastfm(
  settings: PluginSettings,
  target: LovedSyncTarget,
  destTitle: string
): Promise<LovedPlaylistSyncResult> {
  const client = getScrobbler();
  if (!client || !(await client.isReady()) || !settings.username) {
    return {
      ok: false,
      ts: Date.now(),
      loved: 0,
      matched: 0,
      unmatched: 0,
      reason: !settings.username
        ? "Last.fm 未连接（缺少用户名）"
        : "Last.fm 未连接：需要应用凭证 + 已连接的账号",
      playlistName: destTitle,
    };
  }
  const previous = await loadLovedPlaylistSync();
  // Merge only when Last.fm is the active pull path and write-back targets Last.fm.
  const useMerge = shouldUseWritebackMerge({
    target,
    writebackEnabled: settings.lovedWritebackEnabled && settings.lastfmWritebackEnabled !== false,
  });
  return useMerge
    ? await syncLovedWithWriteback(client, settings.username)
    : await syncLovedToPlaylist({
        scrobbler: client,
        username: settings.username,
        songsApi: songloft.songs,
        playlistsApi: songloft.playlists,
        target,
        playlistName: settings.lovedPlaylistName,
        previousPlaylistName: previous?.playlistName,
      });
}

async function executeLovedPlaylistSync(source: LovedSyncSource): Promise<LovedSyncRunOk | LovedSyncRunFail> {
  await refreshScrobbler();
  const settings = await loadSettings();
  const target = normalizeLovedSyncTarget(settings.lovedSyncTarget);
  const destTitle =
    target === "playlist"
      ? resolveLovedPlaylistName(settings.lovedPlaylistName)
      : FAVORITES_PLAYLIST_NAME;
  const order = lovedAccountOrder({
    mode: settings.lovedSourceMode || "single",
    preferred: settings.lovedPreferredAccount || "lastfm",
  });

  let result: LovedPlaylistSyncResult | null = null;
  let used: AccountId | null = null;
  let lastFailReason = "";

  for (const account of order) {
    try {
      if (account === "lastfm") {
        result = await runLovedFromLastfm(settings, target, destTitle);
      } else {
        result = await syncListenBrainzLovesAddOnly({
          target,
          playlistName: settings.lovedPlaylistName,
        });
      }
    } catch (e) {
      result = {
        ok: false,
        ts: Date.now(),
        loved: 0,
        matched: 0,
        unmatched: 0,
        reason:
          account === "listenbrainz" ? friendlyListenBrainzError(e) : friendlyLastFmError(e),
        playlistName: destTitle,
      };
    }

    if (result.ok) {
      used = account;
      break;
    }

    lastFailReason =
      account === "listenbrainz"
        ? friendlyListenBrainzError(result.reason)
        : friendlyLastFmError(result.reason);

    if (isInvalidSessionError(result.reason)) {
      await markSessionInvalid();
      await refreshScrobbler();
    }

    const advance = shouldAdvanceLovedFallback({
      mode: settings.lovedSourceMode || "single",
      account,
      reason: result.reason || lastFailReason,
    });
    if (!advance) break;
    await appendLog(
      "warn",
      `loved sync ${account} unavailable (${lastFailReason}); trying next source`
    );
  }

  if (!result || !result.ok || !used) {
    const reason = lastFailReason || result?.reason || "喜欢同步失败";
    const fail = {
      ts: Date.now(),
      ok: false as const,
      loved: result?.loved || 0,
      matched: result?.matched || 0,
      unmatched: result?.unmatched || 0,
      reason,
      playlistName: destTitle,
    };
    const stored = await saveLovedPlaylistSync(fail);
    await appendScrobbleRecord({
      title: destTitle,
      artist: "playlist",
      ok: false,
      reason,
      path: "loved_playlist_sync",
      source,
    });
    await appendLog("error", `loved playlist sync failed (${source}): ${reason}`);
    return {
      ok: false,
      error: reason,
      last: stored,
      summary: formatLovedSyncSummary(stored),
      source,
      httpStatus: 400,
    };
  }

  const accountLabel = used === "lastfm" ? "Last.fm" : "ListenBrainz";
  const summaryBits = `loved ${result.loved} · 对上 ${result.matched} · 没对上 ${result.unmatched}`;
  const truncNote = result.truncated ? " · truncated@1000" : "";
  const reasonLine = [`来源 ${accountLabel}`, summaryBits + truncNote, result.reason]
    .filter(Boolean)
    .join(" · ");
  const stored = await saveLovedPlaylistSync({
    ts: result.ts,
    ok: true,
    loved: result.loved,
    matched: result.matched,
    unmatched: result.unmatched,
    truncated: result.truncated,
    playlistId: result.playlistId,
    playlistIdChanged: result.playlistIdChanged,
    unmatchedSamples: result.unmatchedSamples,
    playlistName: result.playlistName,
    reason: reasonLine,
  });
  await appendScrobbleRecord({
    title: result.playlistName,
    artist: "playlist",
    ok: true,
    reason: reasonLine,
    path: "loved_playlist_sync",
    source,
  });
  if (result.unmatchedSamples?.length) {
    const sample = result.unmatchedSamples
      .slice(0, 5)
      .map((s) => `${s.artist} - ${s.title}`)
      .join("; ");
    await appendLog("info", `loved playlist unmatched sample: ${sample}`);
  }
  await appendLog(
    "info",
    `loved playlist sync ok (${source}/${used}): ${summaryBits}${truncNote} id=${result.playlistId}`
  );
  return {
    ok: true,
    last: stored,
    summary: formatLovedSyncSummary(stored),
    playlistId: result.playlistId || 0,
    created: !!result.created,
    playlistIdChanged: !!result.playlistIdChanged,
    truncated: !!result.truncated,
    unmatchedSamples: result.unmatchedSamples || [],
    source,
  };
}

/**
 * Run Loved sync under the exclusive lock shared with the scheduler.
 * Manual and scheduled both go through here so they cannot double-write.
 */
export async function runLovedPlaylistSync(source: LovedSyncSource): Promise<LovedSyncRunResult> {
  // Full stats sync accepted but not yet holding exclusive lock — do not steal it.
  if (isFullStatsSyncQueued()) {
    await appendLog("info", `loved playlist sync skipped_busy (full stats queued) (${source})`);
    return { ok: false, skipped: true, reason: "skipped_busy", source };
  }
  const gate = await lovedScheduler.runExclusive(() => executeLovedPlaylistSync(source));
  if (gate.skipped) {
    await appendLog("info", `loved playlist sync ${gate.reason} (${source})`);
    return { ok: false, skipped: true, reason: "skipped_busy", source };
  }
  const result = gate.result;
  if (result.ok) {
    await lovedScheduler.noteSuccess(result.last.ts);
  } else if (source === "scheduled") {
    // Failed scheduled attempt: keep switch on, retry after interval.
    await lovedScheduler.noteAttemptFinished(false);
  }
  return result;
}

/** Wire scheduler tick → same runner (scheduled source). */
export function bindLovedScheduleTick(): void {
  lovedScheduler.setOnTick(async () => {
    const result = await runLovedPlaylistSync("scheduled");
    if (result.skipped) {
      songloft.log.info("[lastfm] loved schedule tick skipped_busy");
      return;
    }
    if (result.ok) {
      songloft.log.info(`[lastfm] loved schedule sync ok: ${result.summary}`);
    } else {
      songloft.log.warn(`[lastfm] loved schedule sync failed: ${result.error}`);
    }
  });
}
