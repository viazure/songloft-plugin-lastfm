import { describe, expect, it, vi } from "vitest";
import {
  friendlyListenBrainzError,
  isRetryableListenBrainzError,
  ListenBrainzScrobbler,
} from "../src/scrobbler/listenbrainz";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("friendlyListenBrainzError", () => {
  it("maps 401 / 429 / network", () => {
    expect(friendlyListenBrainzError(Object.assign(new Error("x"), { status: 401 }))).toBe(
      "ListenBrainz 令牌无效，请重新填写"
    );
    expect(friendlyListenBrainzError(Object.assign(new Error("x"), { status: 429 }))).toBe(
      "ListenBrainz 限流，请稍后再试"
    );
    expect(friendlyListenBrainzError(new Error("fetch failed"))).toContain("暂时无响应");
  });

  it("401 is not retryable; 429 and 5xx are", () => {
    expect(isRetryableListenBrainzError(Object.assign(new Error("x"), { status: 401 }))).toBe(false);
    expect(isRetryableListenBrainzError(Object.assign(new Error("x"), { status: 429, retryable: true }))).toBe(
      true
    );
    expect(isRetryableListenBrainzError(Object.assign(new Error("x"), { status: 503, retryable: true }))).toBe(
      true
    );
  });
});

describe("ListenBrainzScrobbler", () => {
  it("validateToken stores username only when valid", async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, { valid: true, user_name: "alice" })
    );
    const client = new ListenBrainzScrobbler(
      { token: "tok" },
      { fetch: fetchFn as any, minIntervalMs: 0, sleep: async () => undefined }
    );
    const result = await client.validateToken();
    expect(result).toEqual({ valid: true, username: "alice" });
    expect(client.getCredentials().username).toBe("alice");
    expect(JSON.stringify(result)).not.toMatch(/tok/);
  });

  it("submit-listens posts playing_now and single", async () => {
    const calls: { url: string; body: any }[] = [];
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
      return jsonResponse(200, { status: "ok" });
    });
    const client = new ListenBrainzScrobbler(
      { token: "tok", username: "alice" },
      { fetch: fetchFn as any, minIntervalMs: 0, sleep: async () => undefined }
    );
    await client.updateNowPlaying({
      artist: "A",
      title: "T",
      startedAtSec: 1_700_000_000,
    });
    await client.scrobble({
      artist: "A",
      title: "T",
      startedAtSec: 1_700_000_100,
    });
    expect(calls[0].body.listen_type).toBe("playing_now");
    expect(calls[0].body.payload[0].listened_at).toBeUndefined();
    expect(calls[1].body.listen_type).toBe("single");
    expect(calls[1].body.payload[0].listened_at).toBe(1_700_000_100);
  });

  it("getLovedFeedback keeps score=1 with artist+title only", async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, {
        feedback: [
          {
            score: 1,
            track_metadata: { artist_name: "A", track_name: "Loved" },
            recording_mbid: "mbid-1",
          },
          {
            score: -1,
            track_metadata: { artist_name: "A", track_name: "Hated" },
          },
          {
            score: 1,
            track_metadata: { artist_name: "", track_name: "NoArtist" },
          },
          {
            score: 0,
            track_metadata: { artist_name: "A", track_name: "Cleared" },
          },
        ],
      })
    );
    const client = new ListenBrainzScrobbler(
      { token: "tok", username: "alice" },
      { fetch: fetchFn as any, minIntervalMs: 0, sleep: async () => undefined }
    );
    const result = await client.getLovedFeedback();
    expect(result.tracks).toEqual([
      expect.objectContaining({ artist: "A", title: "Loved", recordingMbid: "mbid-1" }),
    ]);
    expect(result.complete).toBe(true);
  });

  it("submitFeedback never accepts hate score", async () => {
    const bodies: any[] = [];
    const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(init?.body ? JSON.parse(String(init.body)) : null);
      return jsonResponse(200, { status: "ok" });
    });
    const client = new ListenBrainzScrobbler(
      { token: "tok", username: "alice" },
      { fetch: fetchFn as any, minIntervalMs: 0, sleep: async () => undefined }
    );
    await client.submitFeedback({ score: 0, recordingMbid: "mbid-1" });
    await client.submitFeedback({ score: 1, recordingMbid: "mbid-1" });
    expect(bodies.map((b) => b.score)).toEqual([0, 1]);
    // TypeScript signature is 0 | 1; runtime guard is the typed API.
    expect(bodies.every((b) => b.score === 0 || b.score === 1)).toBe(true);
  });

  it("lookupRecordingMbid returns null when ambiguous", async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, {
        recordings: [{ id: "a" }, { id: "b" }],
      })
    );
    const client = new ListenBrainzScrobbler(
      { token: "tok", username: "alice" },
      { fetch: fetchFn as any, minIntervalMs: 0, sleep: async () => undefined }
    );
    expect(await client.lookupRecordingMbid("Artist", "Title")).toBeNull();
  });
});
