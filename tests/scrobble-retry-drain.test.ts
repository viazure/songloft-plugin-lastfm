import { beforeEach, describe, expect, it, vi } from "vitest";

const submitScrobbleToAccounts = vi.fn(async () => [{ account: "lastfm", ok: true }]);

vi.mock("../src/submit", () => ({
  refreshAccountClients: vi.fn(async () => ({ lastfm: {}, listenbrainz: null })),
  submitScrobbleToAccounts: (...args: unknown[]) => submitScrobbleToAccounts(...args),
}));

const appendScrobbleRecord = vi.fn(async () => []);

vi.mock("../src/store", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/store")>();
  return {
    ...orig,
    loadSettings: vi.fn(async () => ({
      apiKey: "k",
      apiSecret: "s",
      sessionKey: "sk",
      scrobbleTargets: ["lastfm"],
    })),
    appendScrobbleRecord: (...args: unknown[]) => appendScrobbleRecord(...args),
    appendLog: vi.fn(async () => {}),
  };
});

const storage = new Map<string, unknown>();

beforeEach(() => {
  storage.clear();
  submitScrobbleToAccounts.mockClear();
  appendScrobbleRecord.mockClear();
  submitScrobbleToAccounts.mockResolvedValue([{ account: "lastfm", ok: true }]);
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

describe("drainRetryQueue", () => {
  const recentStart = () => Math.floor(Date.now() / 1000) - 3600;

  it("removes queue entry after successful manual drain and writes补推成功", async () => {
    const { drainRetryQueue, SCROBBLE_RETRY_QUEUE_KEY } = await import("../src/scrobble-retry");
    storage.set(SCROBBLE_RETRY_QUEUE_KEY, [
      {
        id: "q-drain",
        title: "Song",
        artist: "Band",
        startedAtSec: recentStart(),
        pending: ["lastfm"],
        succeeded: [],
        stopped: {},
        attempts: 0,
        createdAt: Date.now(),
      },
    ]);
    const { remaining, succeeded } = await drainRetryQueue({ maxItems: 1, manual: true });
    expect(remaining).toBe(0);
    expect(succeeded).toBe(1);
    expect(submitScrobbleToAccounts).toHaveBeenCalledTimes(1);
    expect(appendScrobbleRecord).toHaveBeenCalledWith(
      expect.objectContaining({ ok: true, reason: "补推成功", path: "retry" })
    );
  });

  it("does not submit expired Last.fm on manual drain", async () => {
    const { drainRetryQueue, SCROBBLE_RETRY_QUEUE_KEY, LASTFM_MAX_AGE_SEC } = await import(
      "../src/scrobble-retry"
    );
    const nowSec = Math.floor(Date.now() / 1000);
    storage.set(SCROBBLE_RETRY_QUEUE_KEY, [
      {
        id: "q-old",
        title: "Song",
        artist: "Band",
        startedAtSec: nowSec - LASTFM_MAX_AGE_SEC - 3600,
        pending: ["lastfm"],
        succeeded: [],
        stopped: {},
        attempts: 0,
        createdAt: Date.now(),
      },
    ]);
    await drainRetryQueue({ maxItems: 1, manual: true });
    expect(submitScrobbleToAccounts).not.toHaveBeenCalled();
  });

  it("submits only pending accounts, not succeeded", async () => {
    const { drainRetryQueue, SCROBBLE_RETRY_QUEUE_KEY } = await import("../src/scrobble-retry");
    submitScrobbleToAccounts.mockResolvedValue([{ account: "listenbrainz", ok: true }]);
    vi.mocked((await import("../src/store")).loadSettings).mockResolvedValue({
      apiKey: "k",
      apiSecret: "s",
      sessionKey: "sk",
      listenbrainzToken: "t",
      listenbrainzUsername: "u",
      scrobbleTargets: ["lastfm", "listenbrainz"],
    } as never);

    storage.set(SCROBBLE_RETRY_QUEUE_KEY, [
      {
        id: "q-partial",
        title: "Song",
        artist: "Band",
        startedAtSec: recentStart(),
        pending: ["listenbrainz"],
        succeeded: ["lastfm"],
        stopped: {},
        attempts: 0,
        createdAt: Date.now(),
      },
    ]);
    await drainRetryQueue({ maxItems: 1, manual: true });
    expect(submitScrobbleToAccounts).toHaveBeenCalledWith(["listenbrainz"], expect.any(Object));
  });

  it("does not count succeeded when entry ends with permanent failure", async () => {
    const { drainRetryQueue, SCROBBLE_RETRY_QUEUE_KEY } = await import("../src/scrobble-retry");
    submitScrobbleToAccounts.mockResolvedValue([
      { account: "lastfm", ok: false, reason: "连接已失效，请重新连接账号" },
    ]);
    storage.set(SCROBBLE_RETRY_QUEUE_KEY, [
      {
        id: "q-stop",
        title: "Song",
        artist: "Band",
        startedAtSec: recentStart(),
        pending: ["lastfm"],
        succeeded: [],
        stopped: {},
        attempts: 0,
        createdAt: Date.now(),
      },
    ]);
    const { succeeded, remaining, entryOutcome } = await drainRetryQueue({
      maxItems: 1,
      entryId: "q-stop",
      manual: true,
    });
    expect(succeeded).toBe(0);
    expect(remaining).toBe(0);
    expect(entryOutcome?.success).not.toBe(true);
    expect(entryOutcome?.reason).toMatch(/连接已失效/);
    expect(appendScrobbleRecord).not.toHaveBeenCalled();
  });

  it("retryScrobbleRecord does not report success on permanent session failure", async () => {
    const { retryScrobbleRecord, SCROBBLE_RETRY_QUEUE_KEY } = await import("../src/scrobble-retry");
    submitScrobbleToAccounts.mockResolvedValue([
      { account: "lastfm", ok: false, reason: "连接已失效，请重新连接账号" },
    ]);
    const started = recentStart();
    storage.set(SCROBBLE_RETRY_QUEUE_KEY, [
      {
        id: "q-manual-stop",
        recordId: "rec-stop",
        title: "Song",
        artist: "Band",
        startedAtSec: started,
        pending: ["lastfm"],
        succeeded: [],
        stopped: {},
        attempts: 0,
        createdAt: Date.now(),
      },
    ]);
    const res = await retryScrobbleRecord("rec-stop", [
      {
        id: "rec-stop",
        ts: 1,
        title: "Song",
        artist: "Band",
        ok: false,
        path: "finish",
        reason: "网络错误",
        startedAtSec: started,
      },
    ]);
    expect(res.ok).toBe(true);
    expect(res.success).not.toBe(true);
    expect(res.reason).toMatch(/连接已失效/);
  });

  it("persists queue across module re-import", async () => {
    const mod1 = await import("../src/scrobble-retry");
    storage.set(mod1.SCROBBLE_RETRY_QUEUE_KEY, [
      {
        id: "q-persist",
        title: "Keep",
        artist: "Band",
        startedAtSec: recentStart(),
        pending: ["lastfm"],
        succeeded: [],
        stopped: {},
        attempts: 0,
        createdAt: 123,
      },
    ]);
    vi.resetModules();
    const mod2 = await import("../src/scrobble-retry");
    const { describeRecordRetry } = mod2;
    const settings = {
      apiKey: "k",
      apiSecret: "s",
      sessionKey: "sk",
      scrobbleTargets: ["lastfm"],
    } as import("../src/store").PluginSettings;
    const status = await describeRecordRetry(
      {
        ts: 123,
        title: "Keep",
        artist: "Band",
        ok: false,
        path: "finish",
        reason: "网络错误",
        startedAtSec: recentStart(),
      },
      settings
    );
    expect(status.canRetry).toBe(true);
  });
});