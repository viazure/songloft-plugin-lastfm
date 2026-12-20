/**
 * Fan-out scrobble / now-playing to checked accounts.
 * One failure does not block the others. Now-playing failures are not queued.
 */

import type { AccountId } from "./accounts";
import { normalizeScrobbleTargets } from "./accounts";
import { LastFmScrobbler } from "./scrobbler/lastfm";
import {
  friendlyListenBrainzError,
  ListenBrainzScrobbler,
} from "./scrobbler/listenbrainz";
import type { Listen } from "./scrobbler/types";
import {
  appendLog,
  friendlyLastFmError,
  isInvalidSessionError,
  loadSettings,
  markSessionInvalid,
  type PluginSettings,
} from "./store";

export interface TargetSubmitResult {
  account: AccountId;
  ok: boolean;
  reason?: string;
}

let lastfm: LastFmScrobbler | null = null;
let listenbrainz: ListenBrainzScrobbler | null = null;

export function getLastFmClient(): LastFmScrobbler | null {
  return lastfm;
}

export function getListenBrainzClient(): ListenBrainzScrobbler | null {
  return listenbrainz;
}

export async function refreshAccountClients(settings?: PluginSettings): Promise<{
  lastfm: LastFmScrobbler | null;
  listenbrainz: ListenBrainzScrobbler | null;
}> {
  const s = settings ?? (await loadSettings());
  if (!s.apiKey || !s.apiSecret) {
    lastfm = null;
  } else {
    lastfm = new LastFmScrobbler({
      apiKey: s.apiKey,
      apiSecret: s.apiSecret,
      sessionKey: s.sessionKey || undefined,
      username: s.username || undefined,
    });
  }
  if (!s.listenbrainzToken || !s.listenbrainzUsername) {
    listenbrainz = null;
  } else {
    listenbrainz = new ListenBrainzScrobbler({
      token: s.listenbrainzToken,
      username: s.listenbrainzUsername,
    });
  }
  return { lastfm, listenbrainz };
}

export function clearListenBrainzClient(): void {
  listenbrainz = null;
}

function lastfmConnected(settings: PluginSettings): boolean {
  return !!(settings.apiKey && settings.apiSecret && settings.sessionKey);
}

function listenbrainzConnected(settings: PluginSettings): boolean {
  return !!(settings.listenbrainzToken && settings.listenbrainzUsername);
}

function effectiveTargets(settings: PluginSettings): AccountId[] {
  const wanted = normalizeScrobbleTargets(settings.scrobbleTargets);
  return wanted.filter((id) => {
    if (id === "lastfm") return lastfmConnected(settings);
    if (id === "listenbrainz") return listenbrainzConnected(settings);
    return false;
  });
}

/** All connected accounts — used by diagnostic love probes (not gated on write-back checkboxes). */
export function connectedAccounts(settings: PluginSettings): AccountId[] {
  const out: AccountId[] = [];
  if (lastfmConnected(settings)) out.push("lastfm");
  if (listenbrainzConnected(settings)) out.push("listenbrainz");
  return out;
}

function accountLabel(account: AccountId): string {
  return account === "listenbrainz" ? "ListenBrainz" : "Last.fm";
}

async function submitOne(
  account: AccountId,
  kind: "scrobble" | "nowplaying",
  listen: Listen
): Promise<TargetSubmitResult> {
  try {
    if (account === "lastfm") {
      if (!lastfm || !(await lastfm.isReady())) {
        return { account, ok: false, reason: "尚未连接账号" };
      }
      if (kind === "scrobble") await lastfm.scrobble(listen);
      else await lastfm.updateNowPlaying(listen);
      return { account, ok: true };
    }
    if (!listenbrainz || !(await listenbrainz.isReady())) {
      return { account, ok: false, reason: "ListenBrainz 未连接" };
    }
    if (kind === "scrobble") await listenbrainz.scrobble(listen);
    else await listenbrainz.updateNowPlaying(listen);
    return { account, ok: true };
  } catch (e) {
    if (account === "lastfm" && isInvalidSessionError(e)) {
      await markSessionInvalid();
      await refreshAccountClients();
    }
    const reason =
      account === "listenbrainz" ? friendlyListenBrainzError(e) : friendlyLastFmError(e);
    return { account, ok: false, reason };
  }
}

export async function submitListenFanout(
  kind: "scrobble" | "nowplaying",
  listen: Listen
): Promise<{ results: TargetSubmitResult[]; anyOk: boolean; anyReady: boolean }> {
  const settings = await loadSettings();
  await refreshAccountClients(settings);
  const targets = effectiveTargets(settings);
  if (!targets.length) {
    return { results: [], anyOk: false, anyReady: false };
  }
  const results: TargetSubmitResult[] = [];
  for (const account of targets) {
    const result = await submitOne(account, kind, listen);
    results.push(result);
    const label = accountLabel(account);
    if (result.ok) {
      await appendLog("info", `${kind} → ${label}: ${listen.artist} - ${listen.title}`);
    } else {
      await appendLog(
        "error",
        `${kind} → ${label} failed: ${result.reason || "未知错误"}`
      );
    }
  }
  return {
    results,
    anyOk: results.some((r) => r.ok),
    anyReady: true,
  };
}

/** Scrobble only to the given accounts (used by offline retry queue). */
export async function submitScrobbleToAccounts(
  accounts: AccountId[],
  listen: Listen
): Promise<TargetSubmitResult[]> {
  const settings = await loadSettings();
  await refreshAccountClients(settings);
  const results: TargetSubmitResult[] = [];
  for (const account of accounts) {
    const result = await submitOne(account, "scrobble", listen);
    results.push(result);
    const label = accountLabel(account);
    if (result.ok) {
      await appendLog("info", `scrobble-retry → ${label}: ${listen.artist} - ${listen.title}`);
    } else {
      await appendLog(
        "error",
        `scrobble-retry → ${label} failed: ${result.reason || "未知错误"}`
      );
    }
  }
  return results;
}

async function loveOne(
  account: AccountId,
  kind: "love" | "unlove",
  artist: string,
  title: string
): Promise<TargetSubmitResult> {
  try {
    if (account === "lastfm") {
      if (!lastfm || !(await lastfm.isReady())) {
        return { account, ok: false, reason: "尚未连接账号" };
      }
      if (kind === "love") await lastfm.love(artist, title);
      else await lastfm.unlove(artist, title);
      return { account, ok: true };
    }
    if (!listenbrainz || !(await listenbrainz.isReady())) {
      return { account, ok: false, reason: "ListenBrainz 未连接" };
    }
    const mbid = await listenbrainz.lookupRecordingMbid(artist, title);
    if (!mbid) {
      return { account, ok: false, reason: `无法确定录音：${artist} - ${title}` };
    }
    await listenbrainz.submitFeedback({
      score: kind === "love" ? 1 : 0,
      recordingMbid: mbid,
    });
    return { account, ok: true };
  } catch (e) {
    if (account === "lastfm" && isInvalidSessionError(e)) {
      await markSessionInvalid();
      await refreshAccountClients();
    }
    const reason =
      account === "listenbrainz" ? friendlyListenBrainzError(e) : friendlyLastFmError(e);
    return { account, ok: false, reason };
  }
}

/** Diagnostic / manual love: every connected account. Does not change Songloft 收藏. */
export async function submitLoveFanout(
  kind: "love" | "unlove",
  artist: string,
  title: string
): Promise<{ results: TargetSubmitResult[]; anyOk: boolean; anyReady: boolean }> {
  const settings = await loadSettings();
  await refreshAccountClients(settings);
  const targets = connectedAccounts(settings);
  if (!targets.length) {
    return { results: [], anyOk: false, anyReady: false };
  }
  const results: TargetSubmitResult[] = [];
  for (const account of targets) {
    const result = await loveOne(account, kind, artist, title);
    results.push(result);
    const label = accountLabel(account);
    if (result.ok) {
      await appendLog("info", `${kind} → ${label}: ${artist} - ${title}`);
    } else {
      await appendLog("error", `${kind} → ${label} failed: ${result.reason || "未知错误"}`);
    }
  }
  return {
    results,
    anyOk: results.some((r) => r.ok),
    anyReady: true,
  };
}

export function summarizeFanout(results: TargetSubmitResult[]): string {
  if (!results.length) return "尚未连接账号";
  const fails = results.filter((r) => !r.ok);
  if (!fails.length) return "";
  return fails.map((r) => `${accountLabel(r.account)}：${r.reason || "失败"}`).join("；");
}

export function summarizeFanoutOk(results: TargetSubmitResult[]): string {
  return results
    .filter((r) => r.ok)
    .map((r) => accountLabel(r.account))
    .join("、");
}
