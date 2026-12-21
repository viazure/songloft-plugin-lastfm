import { describe, expect, it } from "vitest";
import {
  lovedSourceFromLegacy,
  normalizeScrobbleTargets,
  normalizeStatsPreferredAccount,
  normalizeStatsSourceMode,
  shouldAdvanceStatsFallback,
  statsAccountOrder,
} from "../src/accounts";

describe("scrobbleTargets", () => {
  it("defaults to lastfm only", () => {
    expect(normalizeScrobbleTargets(undefined)).toEqual(["lastfm"]);
    expect(normalizeScrobbleTargets(["lastfm", "listenbrainz", "lastfm"])).toEqual([
      "lastfm",
      "listenbrainz",
    ]);
  });
});

describe("stats source routing", () => {
  it("orders single vs fallback", () => {
    expect(statsAccountOrder({ mode: "single", preferred: "listenbrainz" })).toEqual([
      "listenbrainz",
    ]);
    expect(statsAccountOrder({ mode: "fallback", preferred: "lastfm" })).toEqual([
      "lastfm",
      "listenbrainz",
    ]);
  });

  it("advances fallback only for missing config / unsupported / Last.fm Pro", () => {
    expect(
      shouldAdvanceStatsFallback({
        mode: "fallback",
        account: "lastfm",
        reason: "Last.fm 未配置",
      })
    ).toBe(true);
    expect(
      shouldAdvanceStatsFallback({
        mode: "fallback",
        account: "lastfm",
        reason: "Last.fm 暂时无法完成这项操作",
      })
    ).toBe(true);
    expect(
      shouldAdvanceStatsFallback({
        mode: "fallback",
        account: "lastfm",
        reason: "Last.fm 现在不能完成这项操作",
      })
    ).toBe(true);
    expect(
      shouldAdvanceStatsFallback({
        mode: "fallback",
        account: "lastfm",
        reason: "网络错误，请检查网络后重试",
      })
    ).toBe(false);
    expect(
      shouldAdvanceStatsFallback({
        mode: "single",
        account: "lastfm",
        reason: "Last.FM error 33: Subscribers Only",
      })
    ).toBe(false);
  });

  it("normalizes mode and preferred account", () => {
    expect(normalizeStatsSourceMode("fallback")).toBe("fallback");
    expect(normalizeStatsSourceMode("nope")).toBe("single");
    expect(normalizeStatsPreferredAccount("listenbrainz")).toBe("listenbrainz");
    expect(normalizeStatsPreferredAccount("x")).toBe("lastfm");
  });
});

describe("lovedSourceFromLegacy", () => {
  it("maps legacy ListenBrainz supplement flag to fallback Last.fm-first", () => {
    expect(lovedSourceFromLegacy({ listenbrainzLovedSyncEnabled: true })).toEqual({
      mode: "fallback",
      preferred: "lastfm",
    });
    expect(lovedSourceFromLegacy({})).toEqual({ mode: "single", preferred: "lastfm" });
    expect(
      lovedSourceFromLegacy({
        mode: "single",
        preferred: "listenbrainz",
        listenbrainzLovedSyncEnabled: true,
      })
    ).toEqual({ mode: "single", preferred: "listenbrainz" });
  });
});
