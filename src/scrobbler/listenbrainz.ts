/**
 * Official ListenBrainz client (api.listenbrainz.org).
 * Token never logged or returned to the settings page.
 */

import type { Listen, Scrobbler } from "./types";

export const LISTENBRAINZ_API_ROOT = "https://api.listenbrainz.org/1";

export type ListenBrainzHttpError = Error & { status?: number; retryable?: boolean };

export interface ListenBrainzCredentials {
  token: string;
  username?: string;
}

export interface ListenBrainzTrackRef {
  artist: string;
  title: string;
  mbid?: string;
  recordingMsid?: string;
  recordingMbid?: string;
  uts: number;
}

export interface ListenBrainzLovedRef {
  artist: string;
  title: string;
  recordingMbid?: string;
  recordingMsid?: string;
  created?: number;
}

type FetchFn = typeof fetch;

function makeHttpError(status: number, message: string): ListenBrainzHttpError {
  const err = new Error(message) as ListenBrainzHttpError;
  err.status = status;
  err.retryable = status === 429 || status >= 500;
  return err;
}

export function friendlyListenBrainzError(err: unknown): string {
  const s = String(err ?? "");
  const statusMatch = /ListenBrainz HTTP (\d{3})/i.exec(s);
  const status = statusMatch ? Number(statusMatch[1]) : (err as ListenBrainzHttpError)?.status;
  if (status === 401 || /令牌无效|invalid token|Unauthorized/i.test(s)) {
    return "ListenBrainz 令牌无效，请重新填写";
  }
  if (status === 429 || /rate limit/i.test(s)) {
    return "ListenBrainz 限流，请稍后再试";
  }
  if (
    status != null && status >= 500 ||
    /fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|network|Failed to fetch|NetworkError/i.test(s)
  ) {
    return "ListenBrainz 暂时无响应，请稍后再试";
  }
  if (s.length > 160) return s.slice(0, 160) + "…";
  return s || "未知错误";
}

export function isRetryableListenBrainzError(err: unknown): boolean {
  const e = err as ListenBrainzHttpError;
  if (typeof e?.retryable === "boolean") return e.retryable;
  const s = String(err ?? "");
  const statusMatch = /ListenBrainz HTTP (\d{3})/i.exec(s);
  const status = statusMatch ? Number(statusMatch[1]) : e?.status;
  if (status === 401) return false;
  if (status === 429 || (status != null && status >= 500)) return true;
  return /fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|network|Failed to fetch|NetworkError/i.test(
    s
  );
}

/** Serialize ListenBrainz outbound calls to ~1 req/s for this target only. */
class TokenBucket {
  private chain: Promise<void> = Promise.resolve();
  private lastAt = 0;
  constructor(private minIntervalMs: number, private sleep: (ms: number) => Promise<void>) {}

  run<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(async () => {
      const wait = Math.max(0, this.minIntervalMs - (Date.now() - this.lastAt));
      if (wait > 0) await this.sleep(wait);
      this.lastAt = Date.now();
      return fn();
    });
    this.chain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }
}

export class ListenBrainzScrobbler implements Scrobbler {
  readonly id = "listenbrainz" as const;
  private creds: ListenBrainzCredentials;
  private fetchFn: FetchFn;
  private bucket: TokenBucket;

  constructor(
    creds: ListenBrainzCredentials,
    opts?: { fetch?: FetchFn; sleep?: (ms: number) => Promise<void>; minIntervalMs?: number }
  ) {
    this.creds = { ...creds };
    this.fetchFn = opts?.fetch || fetch;
    this.bucket = new TokenBucket(
      opts?.minIntervalMs ?? 1000,
      opts?.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)))
    );
  }

  updateCredentials(creds: ListenBrainzCredentials): void {
    this.creds = { ...creds };
  }

  getCredentials(): ListenBrainzCredentials {
    return { ...this.creds };
  }

  async isReady(): Promise<boolean> {
    return !!(this.creds.token && this.creds.username);
  }

  /** Validate token; on success stores returned username. Does not echo the token. */
  async validateToken(token?: string): Promise<{ valid: boolean; username: string }> {
    const t = (token ?? this.creds.token).trim();
    if (!t) return { valid: false, username: "" };
    const data = await this.requestJson("GET", "/validate-token", { token: t });
    const valid = data?.valid === true;
    const username = typeof data?.user_name === "string" ? data.user_name.trim() : "";
    if (valid && username) {
      this.creds.token = t;
      this.creds.username = username;
    }
    return { valid: valid && !!username, username };
  }

  async updateNowPlaying(listen: Listen): Promise<void> {
    await this.submit("playing_now", [listen], false);
  }

  async scrobble(listen: Listen): Promise<void> {
    await this.submit("single", [listen], true);
  }

  async getRecentTracks(opts?: {
    username?: string;
    hardCap?: number;
    /** Exclusive lower bound (same semantics as Last.fm fromUts). */
    fromUts?: number;
  }): Promise<{ tracks: ListenBrainzTrackRef[]; truncated: boolean; totalReported: number }> {
    const user = (opts?.username || this.creds.username || "").trim();
    if (!user) throw new Error("ListenBrainz username required for recent tracks");
    const hardCap = Math.max(1, opts?.hardCap ?? 500);
    const fromUts =
      typeof opts?.fromUts === "number" && Number.isFinite(opts.fromUts)
        ? Math.max(0, Math.floor(opts.fromUts))
        : 0;
    const tracks: ListenBrainzTrackRef[] = [];
    let minTs: number | undefined;
    let truncated = false;
    let totalReported = 0;
    let hitWatermark = false;

    while (tracks.length < hardCap && !hitWatermark) {
      const parts = [`count=${Math.min(100, hardCap - tracks.length)}`];
      if (minTs != null) parts.push(`max_ts=${minTs}`);
      if (fromUts > 0) parts.push(`min_ts=${fromUts}`);
      const data = await this.requestJson(
        "GET",
        `/user/${encodeURIComponent(user)}/listens?${parts.join("&")}`
      );
      const payload = data?.payload;
      totalReported = Number(payload?.count) || totalReported;
      const batch = Array.isArray(payload?.listens) ? payload.listens : [];
      if (!batch.length) break;
      for (const raw of batch) {
        if (tracks.length >= hardCap) {
          truncated = true;
          break;
        }
        const meta = raw?.track_metadata || {};
        const title = String(meta.track_name || "").trim();
        const artist = String(meta.artist_name || "").trim();
        const uts = Number(raw?.listened_at) || 0;
        if (!title || !artist || !uts) continue;
        if (fromUts > 0 && uts <= fromUts) {
          hitWatermark = true;
          continue;
        }
        const additional = meta.additional_info || {};
        tracks.push({
          artist,
          title,
          mbid: typeof additional.recording_mbid === "string" ? additional.recording_mbid : undefined,
          recordingMbid:
            typeof additional.recording_mbid === "string" ? additional.recording_mbid : undefined,
          recordingMsid:
            typeof additional.recording_msid === "string" ? additional.recording_msid : undefined,
          uts,
        });
        if (!minTs || uts < minTs) minTs = uts;
      }
      if (hitWatermark || batch.length < 1 || tracks.length >= hardCap) {
        if (tracks.length >= hardCap) truncated = true;
        break;
      }
      minTs = Math.min(...batch.map((x: any) => Number(x?.listened_at) || Infinity));
      if (!Number.isFinite(minTs)) break;
    }

    return { tracks, truncated, totalReported: totalReported || tracks.length };
  }

  /**
   * Loved feedback (score=1 only). Incomplete pages → truncated=true (caller must add-only).
   */
  async getLovedFeedback(opts?: {
    username?: string;
    hardCap?: number;
  }): Promise<{ tracks: ListenBrainzLovedRef[]; truncated: boolean; complete: boolean }> {
    const user = (opts?.username || this.creds.username || "").trim();
    if (!user) throw new Error("ListenBrainz username required for loved feedback");
    const hardCap = Math.max(1, opts?.hardCap ?? 1000);
    const tracks: ListenBrainzLovedRef[] = [];
    let offset = 0;
    let truncated = false;
    let complete = true;
    const pageSize = 100;

    for (;;) {
      const qs = `score=1&count=${pageSize}&offset=${offset}`;
      let data: any;
      try {
        data = await this.requestJson(
          "GET",
          `/feedback/user/${encodeURIComponent(user)}/get-feedback?${qs}`
        );
      } catch (e) {
        complete = false;
        throw e;
      }
      const batch = Array.isArray(data?.feedback) ? data.feedback : [];
      if (!batch.length) break;
      for (const raw of batch) {
        if (Number(raw?.score) !== 1) continue;
        const meta = raw?.track_metadata || {};
        const title = String(meta.track_name || "").trim();
        const artist = String(meta.artist_name || "").trim();
        if (!title || !artist) continue;
        if (tracks.length >= hardCap) {
          truncated = true;
          complete = false;
          break;
        }
        tracks.push({
          artist,
          title,
          recordingMbid:
            typeof raw?.recording_mbid === "string"
              ? raw.recording_mbid
              : typeof meta?.additional_info?.recording_mbid === "string"
                ? meta.additional_info.recording_mbid
                : undefined,
          recordingMsid: typeof raw?.recording_msid === "string" ? raw.recording_msid : undefined,
          created: typeof raw?.created === "number" ? raw.created : undefined,
        });
      }
      if (truncated) break;
      if (batch.length < pageSize) break;
      offset += pageSize;
    }

    return { tracks, truncated, complete: complete && !truncated };
  }

  /**
   * Resolve a recording MBID via MusicBrainz search. Ambiguous / empty → null (do not write).
   */
  async lookupRecordingMbid(artist: string, title: string): Promise<string | null> {
    const a = artist.trim();
    const t = title.trim();
    if (!a || !t) return null;
    const query = `recording:"${t.replace(/"/g, "")}" AND artist:"${a.replace(/"/g, "")}"`;
    const url =
      "https://musicbrainz.org/ws/2/recording/?query=" +
      encodeURIComponent(query) +
      "&fmt=json&limit=5";
    const res = await this.bucket.run(() =>
      this.fetchFn(url, {
        headers: { Accept: "application/json", "User-Agent": "songloft-plugin-lastfm/0.4.0" },
      })
    );
    if (!res.ok) return null;
    const data: any = await res.json().catch(() => null);
    const recordings = Array.isArray(data?.recordings) ? data.recordings : [];
    if (recordings.length !== 1) return null;
    const id = recordings[0]?.id;
    return typeof id === "string" && id ? id : null;
  }

  /** score 1 = love; score 0 = remove love. Never sends -1 (hate). */
  async submitFeedback(opts: {
    score: 0 | 1;
    recordingMbid?: string;
    recordingMsid?: string;
  }): Promise<void> {
    if (!opts.recordingMbid && !opts.recordingMsid) {
      throw new Error("ListenBrainz feedback requires recording MBID or MSID");
    }
    const body: Record<string, unknown> = { score: opts.score };
    if (opts.recordingMbid) body.recording_mbid = opts.recordingMbid;
    if (opts.recordingMsid) body.recording_msid = opts.recordingMsid;
    await this.requestJson("POST", "/feedback/recording-feedback", { body });
  }

  private async submit(
    listenType: "playing_now" | "single",
    listens: Listen[],
    includeTs: boolean
  ): Promise<void> {
    if (!(await this.isReady())) throw new Error("ListenBrainz not authorized");
    const payload = {
      listen_type: listenType,
      payload: listens.map((listen) => {
        const track_metadata: Record<string, unknown> = {
          artist_name: listen.artist,
          track_name: listen.title,
        };
        if (listen.album) track_metadata.release_name = listen.album;
        const additional: Record<string, unknown> = {};
        if (listen.durationSec && listen.durationSec > 0) {
          additional.duration_ms = Math.floor(listen.durationSec * 1000);
        }
        if (Object.keys(additional).length) track_metadata.additional_info = additional;
        const row: Record<string, unknown> = { track_metadata };
        if (includeTs) row.listened_at = Math.floor(listen.startedAtSec || Date.now() / 1000);
        return row;
      }),
    };
    await this.requestJson("POST", "/submit-listens", { body: payload });
  }

  private async requestJson(
    method: "GET" | "POST",
    path: string,
    opts?: { token?: string; body?: unknown }
  ): Promise<any> {
    const token = (opts?.token || this.creds.token || "").trim();
    if (!token) throw makeHttpError(401, "ListenBrainz 令牌无效，请重新填写");

    return this.bucket.run(async () => {
      const res = await this.fetchFn(LISTENBRAINZ_API_ROOT + path, {
        method,
        headers: {
          Authorization: `Token ${token}`,
          Accept: "application/json",
          ...(opts?.body ? { "Content-Type": "application/json" } : {}),
        },
        body: opts?.body ? JSON.stringify(opts.body) : undefined,
      });
      const text = await res.text();
      let data: any = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      if (res.status === 401) {
        throw makeHttpError(401, "ListenBrainz 令牌无效，请重新填写");
      }
      if (!res.ok) {
        const msg =
          (data && (data.error || data.message)) ||
          text.slice(0, 200) ||
          `ListenBrainz HTTP ${res.status}`;
        throw makeHttpError(res.status, `ListenBrainz HTTP ${res.status}: ${msg}`);
      }
      return data;
    });
  }
}
