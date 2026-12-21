/** Account ids and outbound routing helpers (no I/O). */

export type AccountId = "lastfm" | "listenbrainz";

export const ACCOUNT_IDS: AccountId[] = ["lastfm", "listenbrainz"];

export function isAccountId(v: unknown): v is AccountId {
  return v === "lastfm" || v === "listenbrainz";
}

/** Default outbound scrobble / now-playing targets: Last.fm only. */
export function normalizeScrobbleTargets(raw: unknown): AccountId[] {
  if (!Array.isArray(raw)) return ["lastfm"];
  const out: AccountId[] = [];
  for (const item of raw) {
    if (isAccountId(item) && !out.includes(item)) out.push(item);
  }
  return out.length ? out : ["lastfm"];
}

export type StatsSourceMode = "single" | "fallback";

export function normalizeStatsSourceMode(raw: unknown): StatsSourceMode {
  return raw === "fallback" ? "fallback" : "single";
}

export function normalizeStatsPreferredAccount(raw: unknown): AccountId {
  return raw === "listenbrainz" ? "listenbrainz" : "lastfm";
}

/** Loved pull uses the same mode / preferred shape as stats. */
export type LovedSourceMode = StatsSourceMode;
export const normalizeLovedSourceMode = normalizeStatsSourceMode;
export const normalizeLovedPreferredAccount = normalizeStatsPreferredAccount;

/**
 * Build the ordered account list for a stats / loved sync attempt.
 * Fallback only advances on: missing config, unsupported, or Last.fm Pro/33.
 */
export function statsAccountOrder(opts: {
  mode: StatsSourceMode;
  preferred: AccountId;
}): AccountId[] {
  if (opts.mode === "single") return [opts.preferred];
  const other: AccountId = opts.preferred === "lastfm" ? "listenbrainz" : "lastfm";
  return [opts.preferred, other];
}

export const lovedAccountOrder = statsAccountOrder;

export function shouldAdvanceStatsFallback(opts: {
  mode: StatsSourceMode;
  reason: string;
  account: AccountId;
}): boolean {
  if (opts.mode !== "fallback") return false;
  const s = opts.reason || "";
  if (/未配置|未连接|不支持|此项不可用/i.test(s)) return true;
  if (opts.account === "lastfm" && /error\s*33\b|暂时无法完成这项操作|现在不能完成这项操作|Subscribers Only|Last\.?fm\s+Pro/i.test(s)) {
    return true;
  }
  return false;
}

export const shouldAdvanceLovedFallback = shouldAdvanceStatsFallback;

/**
 * Migrate legacy `listenbrainzLovedSyncEnabled` into mode/preferred.
 * Legacy true ≈ try Last.fm first, then ListenBrainz.
 */
export function lovedSourceFromLegacy(opts: {
  mode?: unknown;
  preferred?: unknown;
  listenbrainzLovedSyncEnabled?: unknown;
}): { mode: LovedSourceMode; preferred: AccountId } {
  const hasExplicit = opts.mode === "single" || opts.mode === "fallback" || opts.preferred != null;
  if (hasExplicit) {
    return {
      mode: normalizeLovedSourceMode(opts.mode),
      preferred: normalizeLovedPreferredAccount(opts.preferred),
    };
  }
  if (opts.listenbrainzLovedSyncEnabled === true) {
    return { mode: "fallback", preferred: "lastfm" };
  }
  return { mode: "single", preferred: "lastfm" };
}
