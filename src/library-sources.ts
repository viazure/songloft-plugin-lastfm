/** 曲库来源检测、合并与展示（可单测；宿主 I/O 在 fetch* 中）。 */

import {
  isSpokenWordSource,
  resolveLibrarySourceId,
  UNTAGGED_NETWORK_SOURCE_ID,
} from "./source-filter";

export const LOCAL_SOURCE_ID = "local";

/** 友好展示名；未知 id 用 id 本身。 */
export const LIBRARY_SOURCE_LABELS: Record<string, string> = {
  local: "本地",
  [UNTAGGED_NETWORK_SOURCE_ID]: "未标明来源的网络歌曲",
  "daily-recommendation": "网易云音乐",
  podcast: "播客",
  "bbc-learning-english": "BBC Learning English",
  bili: "哔哩音乐",
};

const PLUGIN_DISPLAY_NAME_EXEMPT = new Set<string>([
  LOCAL_SOURCE_ID,
  UNTAGGED_NETWORK_SOURCE_ID,
]);

/** 无法判断是否音乐、首次检测默认不勾（更安全）。 */
export const AMBIGUOUS_LIBRARY_SOURCE_IDS = new Set(["bili", "bbc-learning-english"]);

/** 明确视为音乐插件来源（在允许网络时随 scrobbleNetwork 勾上）。 */
export const RECOGNIZED_MUSIC_SOURCE_IDS = new Set(["daily-recommendation"]);

export interface DetectedLibrarySource {
  id: string;
  label: string;
  count: number;
  pluginMissing: boolean;
}

export interface LibrarySourceListEntry {
  id: string;
  enabled: boolean;
  label?: string;
  count?: number;
  pluginMissing?: boolean;
  /** 仅 UI 草稿，不持久化 */
  isNew?: boolean;
}

export interface LegacyScrobbleContentFlags {
  scrobbleLocal: boolean;
  scrobbleNetwork: boolean;
  skipNetworkWithoutMeta: boolean;
}

/** 曲库扫描 / 聚合：与播放时 resolveLibrarySourceId 一致；无法确定时返回 null。 */
export function normalizeLibrarySourceId(
  pluginEntryPath?: string | null,
  songType?: string | null
): string | null {
  return resolveLibrarySourceId({ pluginEntryPath, songType });
}

export function librarySourceLabel(id: string): string {
  return LIBRARY_SOURCE_LABELS[id] || id;
}

/** 解析宿主 jsplugins 列表：entryPath → 插件 name（trim，空名与非法 entryPath 丢弃）。 */
export function parseInstalledPluginNames(body: unknown): Record<string, string> {
  const names: Record<string, string> = {};

  const addFromItem = (item: unknown) => {
    if (!item || typeof item !== "object") return;
    const o = item as Record<string, unknown>;
    const ep = entryPathFromPluginItem(o);
    if (!isSafePluginEntryPath(ep)) return;
    const name = typeof o.name === "string" ? o.name.trim() : "";
    if (!name) return;
    names[ep] = name;
  };

  forEachPluginListItem(body, addFromItem);
  return names;
}

/** 界面展示名：优先已安装插件 name；local / 未标明网络歌曲固定用对照表；否则对照表或已存 label。 */
export function resolveLibrarySourceDisplayLabel(
  id: string,
  pluginNames: Record<string, string>,
  fallbackLabel?: string
): string {
  if (PLUGIN_DISPLAY_NAME_EXEMPT.has(id)) return librarySourceLabel(id);
  const fromPlugin = pluginNames[id];
  if (typeof fromPlugin === "string") {
    const trimmed = fromPlugin.trim();
    if (trimmed) return trimmed;
  }
  if (id in LIBRARY_SOURCE_LABELS) return librarySourceLabel(id);
  if (typeof fallbackLabel === "string" && fallbackLabel.trim()) return fallbackLabel.trim();
  return id;
}

export function applyPluginDisplayNamesToLibrarySources(
  entries: LibrarySourceListEntry[],
  pluginNames: Record<string, string>
): LibrarySourceListEntry[] {
  return entries.map((e) => ({
    ...e,
    label: resolveLibrarySourceDisplayLabel(e.id, pluginNames, e.label),
  }));
}

export function isAmbiguousLibrarySource(id: string): boolean {
  return id !== LOCAL_SOURCE_ID && AMBIGUOUS_LIBRARY_SOURCE_IDS.has(id);
}

/** 从歌曲列表聚合来源（纯函数，测试用）。 */
export function aggregateLibrarySourcesFromSongs(
  songs: Array<{
    plugin_entry_path?: string | null;
    pluginEntryPath?: string | null;
    type?: string | null;
  }>
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const s of songs) {
    const path =
      (typeof s.plugin_entry_path === "string" ? s.plugin_entry_path : undefined) ??
      (typeof s.pluginEntryPath === "string" ? s.pluginEntryPath : undefined);
    const songType = typeof s.type === "string" ? s.type : undefined;
    const id = normalizeLibrarySourceId(path, songType);
    if (!id) continue;
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  return counts;
}

export function detectedRowsFromCounts(
  counts: Map<string, number>,
  /** null = 未能拉取已安装列表，不标「插件未安装」 */
  installedEntryPaths: Set<string> | null
): DetectedLibrarySource[] {
  const rows: DetectedLibrarySource[] = [];
  for (const [id, count] of counts.entries()) {
    const pluginMissing =
      installedEntryPaths != null &&
      id !== LOCAL_SOURCE_ID &&
      id !== UNTAGGED_NETWORK_SOURCE_ID &&
      !installedEntryPaths.has(id);
    rows.push({
      id,
      label: librarySourceLabel(id),
      count,
      pluginMissing,
    });
  }
  rows.sort((a, b) => b.count - a.count);
  return rows;
}

/** 升级 / 首次检测默认勾选。 */
export function defaultEnabledOnFirstDetect(
  sourceId: string,
  legacy: LegacyScrobbleContentFlags
): boolean {
  const scrobbleLocal = legacy.scrobbleLocal !== false;
  const scrobbleNetwork = legacy.scrobbleNetwork !== false;
  const skipSpoken = legacy.skipNetworkWithoutMeta !== false;

  if (sourceId === LOCAL_SOURCE_ID) return scrobbleLocal;
  if (!scrobbleNetwork) return false;
  if (isSpokenWordSource({ pluginEntryPath: sourceId })) {
    return !skipSpoken;
  }
  if (isAmbiguousLibrarySource(sourceId)) return false;
  if (!RECOGNIZED_MUSIC_SOURCE_IDS.has(sourceId)) {
    // 未知来源默认不勾
    return false;
  }
  return true;
}

export function entriesFromFirstDetect(
  detected: DetectedLibrarySource[],
  legacy: LegacyScrobbleContentFlags
): LibrarySourceListEntry[] {
  return detected.map((row) => ({
    id: row.id,
    enabled: defaultEnabledOnFirstDetect(row.id, legacy),
    label: row.label,
    count: row.count,
    pluginMissing: row.pluginMissing,
  }));
}

/**
 * 再次检测：保留已有行顺序与勾选；新来源追加到底部，默认不勾并标 isNew。
 */
export function mergeLibrarySourcesOnRedetect(
  current: LibrarySourceListEntry[],
  detected: DetectedLibrarySource[]
): { entries: LibrarySourceListEntry[]; newCount: number } {
  const byId = new Map(detected.map((d) => [d.id, d]));
  const out: LibrarySourceListEntry[] = [];
  let newCount = 0;

  for (const row of current) {
    const det = byId.get(row.id);
    if (det) {
      out.push({
        id: row.id,
        enabled: row.enabled,
        isNew: row.isNew,
        label: det.label,
        count: det.count,
        pluginMissing: det.pluginMissing,
      });
      byId.delete(row.id);
    } else {
      out.push({
        id: row.id,
        enabled: row.enabled,
        isNew: row.isNew,
        label: row.label ?? librarySourceLabel(row.id),
        count: 0,
        pluginMissing: row.pluginMissing,
      });
    }
  }

  for (const det of detected) {
    if (!byId.has(det.id)) continue;
    out.push({
      id: det.id,
      enabled: false,
      isNew: true,
      label: det.label,
      count: det.count,
      pluginMissing: det.pluginMissing,
    });
    newCount += 1;
    byId.delete(det.id);
  }

  return { entries: out, newCount };
}

/** 持久化前去掉 UI 专用字段。 */
export function librarySourcesForPersistence(
  entries: LibrarySourceListEntry[]
): LibrarySourceListEntry[] {
  return entries.map((e) => ({
    id: e.id,
    enabled: e.enabled === true,
    label: e.label,
    count: e.count,
    pluginMissing: e.pluginMissing,
  }));
}

export function normalizeLibrarySourcesForStore(
  raw: unknown
): LibrarySourceListEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: LibrarySourceListEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label =
      id in LIBRARY_SOURCE_LABELS
        ? librarySourceLabel(id)
        : typeof o.label === "string"
          ? o.label
          : undefined;
    out.push({
      id,
      enabled: o.enabled === true,
      label,
      count: typeof o.count === "number" ? o.count : undefined,
      pluginMissing: o.pluginMissing === true ? true : undefined,
    });
  }
  return out;
}

/** 播放时：由曲库元数据推导来源 id（与扫描规则一致）。 */
export function librarySourceIdFromPlayMeta(opts: {
  songType?: string | null;
  pluginEntryPath?: string | null;
}): string | null {
  return resolveLibrarySourceId({
    songType: opts.songType,
    pluginEntryPath: opts.pluginEntryPath,
  });
}

export function isLibrarySourceEnabled(
  sourceId: string,
  entries: LibrarySourceListEntry[]
): boolean {
  const row = entries.find((e) => e.id === sourceId);
  return row?.enabled === true;
}

/** 保存名单时同步旧字段（只读兼容）。 */
export function legacyFlagsFromLibrarySources(
  entries: LibrarySourceListEntry[],
  prev: LegacyScrobbleContentFlags
): LegacyScrobbleContentFlags {
  const local = entries.find((e) => e.id === LOCAL_SOURCE_ID);
  const scrobbleLocal = local ? local.enabled : prev.scrobbleLocal !== false;
  const networkRows = entries.filter((e) => e.id !== LOCAL_SOURCE_ID);
  const scrobbleNetwork =
    networkRows.length > 0
      ? networkRows.some((e) => e.enabled)
      : prev.scrobbleNetwork !== false;
  const podcast = entries.find((e) => e.id === "podcast");
  let skipNetworkWithoutMeta = prev.skipNetworkWithoutMeta !== false;
  if (podcast) skipNetworkWithoutMeta = !podcast.enabled;
  return { scrobbleLocal, scrobbleNetwork, skipNetworkWithoutMeta };
}

function entryPathFromPluginItem(o: Record<string, unknown>): string {
  const ep =
    (typeof o.entryPath === "string" && o.entryPath) ||
    (typeof o.entry_path === "string" && o.entry_path) ||
    (typeof o.id === "string" && o.id) ||
    (typeof o.name === "string" && o.name);
  return typeof ep === "string" ? ep.trim() : "";
}

export function isSafePluginEntryPath(entryPath: string): boolean {
  if (!entryPath || entryPath.length > 128) return false;
  if (entryPath.includes("..") || entryPath.includes("/") || entryPath.includes("\\")) {
    return false;
  }
  return /^[\w.-]+$/.test(entryPath);
}

/** icon 为相对 static/ 的文件名，不得含路径片段。 */
export function isSafePluginIconFilename(icon: string): boolean {
  if (!icon || icon.length > 200) return false;
  if (icon.includes("/") || icon.includes("\\") || icon.includes("..")) return false;
  return /^[\w.-]+$/.test(icon);
}

function forEachPluginListItem(body: unknown, fn: (item: unknown) => void): void {
  if (Array.isArray(body)) {
    for (const item of body) fn(item);
    return;
  }
  if (body && typeof body === "object") {
    const o = body as Record<string, unknown>;
    const arrays = [o.plugins, o.data, o.items, o.jsplugins];
    for (const arr of arrays) {
      if (Array.isArray(arr)) {
        for (const item of arr) fn(item);
      }
    }
    if (o.entryPath && typeof o.entryPath === "string") {
      fn({ entryPath: o.entryPath });
    }
  }
}

/** 解析宿主 GET /api/v1/jsplugins 的多种可能形态。 */
export function parseInstalledPluginEntryPaths(body: unknown): string[] {
  const paths = new Set<string>();

  const addFromItem = (item: unknown) => {
    if (!item || typeof item !== "object") return;
    const ep = entryPathFromPluginItem(item as Record<string, unknown>);
    if (ep) paths.add(ep);
  };

  forEachPluginListItem(body, addFromItem);
  return [...paths];
}

/** entryPath → icon 文件名（相对插件 static/）。非法项丢弃。 */
export function parseInstalledPluginIcons(body: unknown): Record<string, string> {
  const icons: Record<string, string> = {};

  const addFromItem = (item: unknown) => {
    if (!item || typeof item !== "object") return;
    const o = item as Record<string, unknown>;
    const ep = entryPathFromPluginItem(o);
    if (!isSafePluginEntryPath(ep)) return;
    const icon = typeof o.icon === "string" ? o.icon.trim() : "";
    if (!isSafePluginIconFilename(icon)) return;
    icons[ep] = icon;
  };

  forEachPluginListItem(body, addFromItem);
  return icons;
}

const DETECT_PAGE_SIZE = 500;

type SongRow = { plugin_entry_path?: string; type?: string };

export async function scanLibrarySourceCounts(
  listPage: (limit: number, offset: number) => Promise<SongRow[]>
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  let offset = 0;
  for (;;) {
    const batch = await listPage(DETECT_PAGE_SIZE, offset);
    if (!Array.isArray(batch) || batch.length === 0) break;
    for (const s of batch) {
      if (!s) continue;
      const id = normalizeLibrarySourceId(s.plugin_entry_path, s.type);
      if (!id) continue;
      counts.set(id, (counts.get(id) || 0) + 1);
    }
    if (batch.length < DETECT_PAGE_SIZE) break;
    offset += DETECT_PAGE_SIZE;
  }
  return counts;
}

/** 已安装插件 entryPath：GET {host}/api/v1/jsplugins（插件 JWT）。失败则返回空集（不标未安装误报为全部未装）。 */
async function fetchJspluginsJson(): Promise<unknown | null> {
  try {
    const token = await songloft.plugin.getToken();
    const host = (await songloft.plugin.getHostUrl()).replace(/\/$/, "");
    const resp = await fetch(`${host}/api/v1/jsplugins`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
    });
    if (!resp.ok) {
      songloft.log.warn(`[lastfm] jsplugins list HTTP ${resp.status}`);
      return null;
    }
    return await resp.json();
  } catch (e) {
    songloft.log.warn(`[lastfm] jsplugins list failed: ${String(e)}`);
    return null;
  }
}

export async function fetchInstalledPluginEntryPaths(): Promise<Set<string> | null> {
  const body = await fetchJspluginsJson();
  if (body == null) return null;
  return new Set(parseInstalledPluginEntryPaths(body));
}

/** 插件来源图标映射；拉取失败时返回空对象。 */
export async function fetchInstalledPluginIcons(): Promise<Record<string, string>> {
  const body = await fetchJspluginsJson();
  if (body == null) return {};
  return parseInstalledPluginIcons(body);
}

export async function fetchInstalledPluginNames(): Promise<Record<string, string>> {
  const body = await fetchJspluginsJson();
  if (body == null) return {};
  return parseInstalledPluginNames(body);
}

export async function detectLibrarySourcesFromHost(
  current: LibrarySourceListEntry[],
  legacy: LegacyScrobbleContentFlags
): Promise<{
  entries: LibrarySourceListEntry[];
  isFirst: boolean;
  newCount: number;
  total: number;
}> {
  const [counts, jspluginsBody] = await Promise.all([
    scanLibrarySourceCounts((limit, offset) => songloft.songs.list({ limit, offset })),
    fetchJspluginsJson(),
  ]);
  const installed =
    jspluginsBody != null ? new Set(parseInstalledPluginEntryPaths(jspluginsBody)) : null;
  const pluginNames =
    jspluginsBody != null ? parseInstalledPluginNames(jspluginsBody) : {};
  const detected = detectedRowsFromCounts(counts, installed);
  const isFirst = current.length === 0;
  const withDisplayNames = (entries: LibrarySourceListEntry[]) =>
    applyPluginDisplayNamesToLibrarySources(entries, pluginNames);
  if (isFirst) {
    return {
      entries: withDisplayNames(entriesFromFirstDetect(detected, legacy)),
      isFirst: true,
      newCount: 0,
      total: detected.length,
    };
  }
  const { entries, newCount } = mergeLibrarySourcesOnRedetect(current, detected);
  return {
    entries: withDisplayNames(entries),
    isFirst: false,
    newCount,
    total: detected.length,
  };
}