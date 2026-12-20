import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SCROBBLE_LEGACY_RETRIED_KEY,
  SCROBBLE_RETRY_QUEUE_KEY,
  buildLegacyRetryPlan,
  describeRecordRetry,
  enqueueFromFanout,
  estimateStartedAtSecFromFinish,
  isLastFmScrobbleExpired,
  isRetryableScrobbleFailure,
  isScrobblePath,
  parseFailedAccountsFromReason,
  pickLegacySongMatch,
  recordRetryKey,
  retryScrobbleRecord,
  type ScrobbleRetryEntry,
} from "../src/scrobble-retry";
import type { PluginSettings } from "../src/store";

const storage = new Map<string, unknown>();

beforeEach(() => {
  storage.clear();
  (globalThis as unknown as { songloft: { storage: { get: Function; set: Function }; log: unknown } }).songloft =
    {
      storage: {
        get: async (k: string) => storage.get(k),
        set: async (k: string, v: unknown) => {
          storage.set(k, v);
        },
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
    };
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("isRetryableScrobbleFailure", () => {
  it("treats network and EOF as temporary for Last.fm", () => {
    expect(isRetryableScrobbleFailure("lastfm", "网络错误，请检查网络后重试")).toBe(true);
    expect(isRetryableScrobbleFailure("lastfm", 'Error: Post "https://ws.audioscrobbler.com/2.0/": EOF')).toBe(
      true
    );
    expect(isRetryableScrobbleFailure("lastfm", "Last.fm 限流，请稍后再试")).toBe(true);
  });

  it("treats connection abort wording as temporary", () => {
    expect(isRetryableScrobbleFailure("lastfm", "连接已中断")).toBe(true);
    expect(isRetryableScrobbleFailure("listenbrainz", "socket hang up")).toBe(true);
    expect(isRetryableScrobbleFailure("lastfm", "connection aborted")).toBe(true);
    expect(isRetryableScrobbleFailure("lastfm", "network is unreachable")).toBe(true);
  });

  it("does not enqueue session or not-connected failures", () => {
    expect(isRetryableScrobbleFailure("lastfm", "尚未连接账号")).toBe(false);
    expect(isRetryableScrobbleFailure("lastfm", "连接已失效，请重新连接账号")).toBe(false);
    expect(isRetryableScrobbleFailure("listenbrainz", "401 unauthorized")).toBe(false);
  });
});

describe("parseFailedAccountsFromReason", () => {
  it("parses fanout prefix lines", () => {
    expect(
      parseFailedAccountsFromReason("Last.fm：EOF；ListenBrainz：网络错误，请检查网络后重试")
    ).toEqual(["lastfm", "listenbrainz"]);
  });
});

describe("pickLegacySongMatch", () => {
  it("requires unique duration across title+artist matches", () => {
    const songs = [
      { id: 1, title: "A", artist: "X", duration: 200 },
      { id: 2, title: "A", artist: "X", duration: 300 },
    ];
    expect(pickLegacySongMatch(songs, "A", "X").ok).toBe(false);
    const ok = pickLegacySongMatch(
      [
        { id: 1, title: "A", artist: "X", duration: 200 },
        { id: 2, title: "A", artist: "X", duration: 200 },
      ],
      "A",
      "X"
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.durationSec).toBe(200);
  });
});

describe("estimateStartedAtSecFromFinish", () => {
  it("subtracts duration from finish ts", () => {
    const ts = 1_700_000_000_000;
    expect(estimateStartedAtSecFromFinish(ts, 240)).toBe(Math.floor(ts / 1000) - 240);
  });
});

describe("isLastFmScrobbleExpired", () => {
  it("expires after 14 days", () => {
    const now = 1_700_000_000;
    const old = now - 15 * 24 * 3600;
    expect(isLastFmScrobbleExpired(old, now)).toBe(true);
    expect(isLastFmScrobbleExpired(now - 3600, now)).toBe(false);
  });
});

describe("enqueueFromFanout", () => {
  it("persists retryable failures and skips now-playing paths", async () => {
    await enqueueFromFanout({
      listen: {
        title: "T",
        artist: "A",
        startedAtSec: 1_700_000_000,
      },
      results: [{ account: "lastfm", ok: false, reason: "网络错误，请检查网络后重试" }],
      path: "finish",
      recordId: "r1",
    });
    const q = storage.get(SCROBBLE_RETRY_QUEUE_KEY) as ScrobbleRetryEntry[];
    expect(q).toHaveLength(1);
    expect(q[0].pending).toEqual(["lastfm"]);
    expect(q[0].recordId).toBe("r1");

    await enqueueFromFanout({
      listen: { title: "T2", artist: "A", startedAtSec: 1 },
      results: [{ account: "lastfm", ok: false, reason: "网络错误，请检查网络后重试" }],
      path: "nowplaying",
    });
    expect((storage.get(SCROBBLE_RETRY_QUEUE_KEY) as ScrobbleRetryEntry[]).length).toBe(1);
  });

  it("does not enqueue permanent auth failures", async () => {
    await enqueueFromFanout({
      listen: { title: "T", artist: "A", startedAtSec: 100 },
      results: [{ account: "lastfm", ok: false, reason: "连接已失效，请重新连接账号" }],
      path: "finish",
    });
    expect(storage.get(SCROBBLE_RETRY_QUEUE_KEY)).toBeUndefined();
  });

  it("keeps succeeded accounts out of pending on partial success", async () => {
    await enqueueFromFanout({
      listen: { title: "T", artist: "A", startedAtSec: 100 },
      results: [
        { account: "lastfm", ok: true },
        { account: "listenbrainz", ok: false, reason: "ListenBrainz 暂时无响应，请稍后再试" },
      ],
      path: "finish",
      recordId: "partial",
    });
    const q = storage.get(SCROBBLE_RETRY_QUEUE_KEY) as ScrobbleRetryEntry[];
    expect(q[0].succeeded).toEqual(["lastfm"]);
    expect(q[0].pending).toEqual(["listenbrainz"]);
  });

  it("reloads queue from storage after write", async () => {
    await enqueueFromFanout({
      listen: { title: "T", artist: "A", startedAtSec: 1 },
      results: [{ account: "lastfm", ok: false, reason: "fetch failed" }],
      path: "finish",
    });
    storage.clear();
    storage.set(SCROBBLE_RETRY_QUEUE_KEY, [
      {
        id: "q1",
        title: "Persisted",
        artist: "A",
        startedAtSec: 5,
        pending: ["lastfm"],
        succeeded: [],
        stopped: {},
        attempts: 0,
        createdAt: 1,
      },
    ]);
    await enqueueFromFanout({
      listen: { title: "New", artist: "B", startedAtSec: 2 },
      results: [{ account: "lastfm", ok: false, reason: "EOF" }],
      path: "finish",
      recordId: "n1",
    });
    const q = storage.get(SCROBBLE_RETRY_QUEUE_KEY) as ScrobbleRetryEntry[];
    expect(q.some((e) => e.title === "Persisted")).toBe(true);
    expect(q.some((e) => e.title === "New")).toBe(true);
  });
});

describe("path helpers", () => {
  it("knows scrobble paths", () => {
    expect(isScrobblePath("finish")).toBe(true);
    expect(isScrobblePath("nowplaying")).toBe(false);
    expect(recordRetryKey({ ts: 1, title: "t", artist: "a", ok: false, id: "x" })).toBe("x");
  });
});

describe("legacy retried key storage", () => {
  it("uses dedicated storage key", () => {
    expect(SCROBBLE_LEGACY_RETRIED_KEY).toBe("scrobble_legacy_retried");
    expect(SCROBBLE_RETRY_QUEUE_KEY).toBe("scrobble_retry_queue");
  });
});

describe("manual retry", () => {
  it("reports missing record", async () => {
    const res = await retryScrobbleRecord("missing", []);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/找不到/);
  });
});

const baseSettings = {
  apiKey: "k",
  apiSecret: "s",
  sessionKey: "sk",
  scrobbleTargets: ["lastfm"],
} as PluginSettings;

describe("describeRecordRetry", () => {
  it("finds legacy queue entry by createdAt and title/artist", async () => {
    const queue: ScrobbleRetryEntry[] = [
      {
        id: "q-legacy",
        title: "T",
        artist: "A",
        startedAtSec: Math.floor(Date.now() / 1000) - 120,
        pending: ["lastfm"],
        succeeded: [],
        stopped: {},
        attempts: 0,
        createdAt: 42,
      },
    ];
    const st = await describeRecordRetry(
      { ts: 42, title: "T", artist: "A", ok: false, path: "finish", reason: "EOF" },
      baseSettings,
      queue
    );
    expect(st.canRetry).toBe(true);
    expect(st.pending).toEqual(["lastfm"]);
  });

  it("returns expired when only Last.fm and older than 14 days", async () => {
    const old = Math.floor(Date.now() / 1000) - 15 * 24 * 3600;
    const st = await describeRecordRetry(
      {
        ts: 1,
        title: "T",
        artist: "A",
        ok: false,
        path: "finish",
        reason: "网络错误",
        startedAtSec: old,
      },
      baseSettings,
      []
    );
    expect(st.canRetry).toBe(false);
    expect(st.expired).toBe(true);
    expect(st.hint).toMatch(/14 天/);
  });

  it("allows partial-success record when queue still has pending", async () => {
    const queue: ScrobbleRetryEntry[] = [
      {
        id: "q1",
        recordId: "rid",
        title: "T",
        artist: "A",
        startedAtSec: Math.floor(Date.now() / 1000) - 3600,
        pending: ["listenbrainz"],
        succeeded: ["lastfm"],
        stopped: {},
        attempts: 1,
        createdAt: Date.now(),
      },
    ];
    const dualSettings = {
      ...baseSettings,
      listenbrainzToken: "t",
      listenbrainzUsername: "u",
      scrobbleTargets: ["lastfm", "listenbrainz"],
    } as PluginSettings;
    const st = await describeRecordRetry(
      {
        id: "rid",
        ts: 1,
        title: "T",
        artist: "A",
        ok: true,
        path: "finish",
        reason: "ListenBrainz：网络错误",
      },
      dualSettings,
      queue
    );
    expect(st.canRetry).toBe(true);
  });
});

describe("buildLegacyRetryPlan", () => {
  it("rejects non-finish paths without startedAtSec", async () => {
    const plan = await buildLegacyRetryPlan(
      {
        ts: 1,
        title: "T",
        artist: "A",
        ok: false,
        path: "skip",
        reason: "网络错误",
      },
      baseSettings
    );
    expect(plan.ok).toBe(false);
  });

  it("estimates startedAtSec from finish ts and unique library duration", async () => {
    (globalThis as unknown as { songloft: { songs: { search: Function } } }).songloft.songs = {
      search: async () => [{ id: 9, title: "T", artist: "A", duration: 200, album: "Al" }],
    };
    const ts = 1_700_000_050_000;
    const plan = await buildLegacyRetryPlan(
      {
        ts,
        title: "T",
        artist: "A",
        ok: false,
        path: "finish",
        reason: "Last.fm：EOF",
      },
      baseSettings
    );
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.entry.startedAtSec).toBe(Math.floor(ts / 1000) - 200);
      expect(plan.entry.estimatedStart).toBe(true);
    }
  });
});