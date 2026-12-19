/** Pure scrobble gating helpers (no Songloft/Last.fm I/O). */

export type ScrobblePlaySource = "miot" | "songloft-player";

export const DEFAULT_SCROBBLE_SOURCES: ScrobblePlaySource[] = ["miot", "songloft-player"];

export function isNetworkSongType(songType?: string | null): boolean {
  return songType === "remote" || songType === "radio";
}

export function isLocalSongType(songType?: string | null): boolean {
  return songType === "local";
}

/**
 * Normalize persisted / posted playback sources to known values only.
 * Empty array is allowed (means no playback source is recorded).
 */
export function normalizeScrobbleSources(raw: unknown): ScrobblePlaySource[] {
  if (!Array.isArray(raw)) return [...DEFAULT_SCROBBLE_SOURCES];
  const out: ScrobblePlaySource[] = [];
  for (const item of raw) {
    if (item === "miot" || item === "songloft-player") {
      if (!out.includes(item)) out.push(item);
    }
  }
  return out;
}

/** Derive legacy onlyMiot flag: true iff the sole selected source is miot. */
export function deriveOnlyMiot(sources: ScrobblePlaySource[]): boolean {
  return sources.length === 1 && sources[0] === "miot";
}

/**
 * Compat when `scrobbleSources` is absent from saved settings:
 * onlyMiot === true → ["miot"]; otherwise both defaults.
 */
export function sourcesFromLegacyOnlyMiot(onlyMiot: boolean): ScrobblePlaySource[] {
  return onlyMiot ? ["miot"] : [...DEFAULT_SCROBBLE_SOURCES];
}

/**
 * Spoken-word / non-music library rows.
 * Songloft podcast episodes always have an artist (show author); empty artist is NOT reliable.
 * Real signal: plugin_entry_path / dedup_key from the host library.
 */
export function isSpokenWordSource(opts: {
  pluginEntryPath?: string | null;
  dedupKey?: string | null;
}): boolean {
  const path = String(opts.pluginEntryPath || "")
    .trim()
    .toLowerCase();
  const dedup = String(opts.dedupKey || "")
    .trim()
    .toLowerCase();
  if (
    path === "podcast" ||
    path.includes("podcast") ||
    path.includes("audiobook") ||
    path.includes("tingshu") ||
    path.includes("有声")
  ) {
    return true;
  }
  if (dedup.startsWith("podcast:") || dedup.includes("audiobook") || dedup.includes("tingshu")) {
    return true;
  }
  return false;
}

export const SKIP_REASON_SPOKEN = "未记录：播客或有声书";
export const SKIP_REASON_VIDEO = "未记录：这是视频";
export const SKIP_REASON_LIBRARY_SOURCE = "未勾选该曲库来源";
export const SKIP_REASON_LIBRARY_SOURCE_UNCERTAIN = "未记录：无法确认曲库来源";
/** 路径为空且 type 为 remote/radio 时的来源 id（不与插件 entryPath 冲突）。 */
export const UNTAGGED_NETWORK_SOURCE_ID = "@untagged-network";
/** @deprecated kept for reading older recent-records only */
export const SKIP_REASON_NO_META_LEGACY = "未记录：没有音乐元数据";

/** 白名单 / 曲库扫描：按 plugin_entry_path 与 type 解析来源 id；无法确定时返回 null。 */
export function resolveLibrarySourceId(opts: {
  pluginEntryPath?: string | null;
  songType?: string | null;
}): string | null {
  const p = String(opts.pluginEntryPath ?? "").trim();
  if (p) return p;
  const t = opts.songType;
  if (isLocalSongType(t)) return "local";
  if (isNetworkSongType(t)) return UNTAGGED_NETWORK_SOURCE_ID;
  return null;
}

/**
 * Chinese skip reason, or null when the play should be recorded.
 *
 * Layer 1 — content: local ↔ scrobbleLocal; remote|radio ↔ scrobbleNetwork.
 * Layer 2 — network fine filter (only when network content AND scrobbleNetwork):
 *   skipNetworkWithoutMeta → spoken-word (podcast / audiobook) via plugin path;
 *   skipNetworkVideo → isVideo.
 *   Missing metadata on read failure → fail-open on this layer.
 * Layer 3 — playback: present playSource not in scrobbleSources → skip.
 * Missing / empty / unknown songType → fail-open on the content axis.
 * Missing / empty playSource → fail-open on the playback axis.
 */
export function getScrobbleSkipReason(opts: {
  scrobbleLocal: boolean;
  scrobbleNetwork: boolean;
  scrobbleSources: ScrobblePlaySource[];
  /** 保存过来源名单后为 true；运行时用名单而非 local/network/spoken 开关。 */
  librarySourceFilterActive?: boolean;
  /** 与 librarySourceFilterActive 配套；顺序即展示顺序。 */
  librarySources?: Array<{ id: string; enabled: boolean }>;
  songType?: string | null;
  playSource?: string | null;
  /**
   * Skip podcast / audiobook network plays. Default true when omitted.
   * Setting key kept as skipNetworkWithoutMeta for storage compat.
   */
  skipNetworkWithoutMeta?: boolean;
  /** Default true when omitted (legacy settings). */
  skipNetworkVideo?: boolean;
  /** Song.is_video / isVideo from library; only for network fine filter. */
  isVideo?: boolean | null;
  /** Host songs.plugin_entry_path (e.g. "podcast"). */
  pluginEntryPath?: string | null;
  /** Host songs.dedup_key (e.g. "podcast:…"). */
  dedupKey?: string | null;
  /** When true, metadata read failed — fine filter fail-open. */
  metaReadFailed?: boolean;
  /** Host songs.getById returned null (whitelist only). */
  songNotFound?: boolean;
  /** @deprecated ignored; podcasts have artists, path is the real signal. */
  artist?: string | null;
}): string | null {
  const whitelistOn = opts.librarySourceFilterActive === true;
  const sources = Array.isArray(opts.librarySources) ? opts.librarySources : [];

  if (whitelistOn) {
    if (opts.metaReadFailed || opts.songNotFound) {
      return SKIP_REASON_LIBRARY_SOURCE_UNCERTAIN;
    }
    const sourceId = resolveLibrarySourceId({
      pluginEntryPath: opts.pluginEntryPath,
      songType: opts.songType,
    });
    if (sourceId === null) {
      return SKIP_REASON_LIBRARY_SOURCE_UNCERTAIN;
    }
    const row = sources.find((e) => e.id === sourceId);
    if (!row || row.enabled !== true) {
      return SKIP_REASON_LIBRARY_SOURCE;
    }
    if (!opts.metaReadFailed) {
      const skipVideo = opts.skipNetworkVideo !== false;
      if (skipVideo && opts.isVideo === true) {
        return SKIP_REASON_VIDEO;
      }
    }
  } else {
    const t = opts.songType;
    if (isLocalSongType(t) && !opts.scrobbleLocal) {
      return "未勾选记录本地音乐";
    }
    if (isNetworkSongType(t) && !opts.scrobbleNetwork) {
      return "未勾选记录网络音乐";
    }

    if (isNetworkSongType(t) && opts.scrobbleNetwork && !opts.metaReadFailed) {
      const skipSpoken = opts.skipNetworkWithoutMeta !== false;
      const skipVideo = opts.skipNetworkVideo !== false;
      if (skipVideo && opts.isVideo === true) {
        return SKIP_REASON_VIDEO;
      }
      const consulted =
        opts.pluginEntryPath !== undefined ||
        opts.dedupKey !== undefined ||
        opts.isVideo !== undefined;
      if (
        skipSpoken &&
        consulted &&
        isSpokenWordSource({
          pluginEntryPath: opts.pluginEntryPath,
          dedupKey: opts.dedupKey,
        })
      ) {
        return SKIP_REASON_SPOKEN;
      }
    }
  }

  const src = opts.playSource;
  if (src != null && src !== "") {
    if (!opts.scrobbleSources.includes(src as ScrobblePlaySource)) {
      return "未勾选该播放方式";
    }
  }
  return null;
}

/** @deprecated 使用 resolveLibrarySourceId。 */
export function playLibrarySourceId(pluginEntryPath?: string | null): string {
  const p = String(pluginEntryPath ?? "").trim();
  return p || "local";
}

export function shouldSkipScrobble(opts: Parameters<typeof getScrobbleSkipReason>[0]): boolean {
  return getScrobbleSkipReason(opts) != null;
}

/** Soft skip (policy) vs hard failure — used by recent-records UI. */
export function isPolicySkipReason(reason: string | null | undefined): boolean {
  const s = String(reason || "");
  return (
    s === "未勾选记录本地音乐" ||
    s === "未勾选记录网络音乐" ||
    s === "未勾选该播放方式" ||
    s === SKIP_REASON_SPOKEN ||
    s === SKIP_REASON_VIDEO ||
    s === SKIP_REASON_LIBRARY_SOURCE ||
    s === SKIP_REASON_LIBRARY_SOURCE_UNCERTAIN ||
    s === SKIP_REASON_NO_META_LEGACY
  );
}
