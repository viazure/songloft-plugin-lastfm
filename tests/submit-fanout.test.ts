import { describe, expect, it } from "vitest";
import {
  connectedAccounts,
  summarizeFanout,
  summarizeFanoutOk,
} from "../src/submit";
import type { PluginSettings } from "../src/store";

function settings(partial: Partial<PluginSettings>): PluginSettings {
  return {
    apiKey: "",
    apiSecret: "",
    sessionKey: "",
    username: "",
    onlyMiot: false,
    scrobbleLocal: true,
    scrobbleNetwork: true,
    skipNetworkWithoutMeta: true,
    skipNetworkVideo: true,
    scrobbleSources: ["miot", "songloft-player"],
    enabled: true,
    pendingToken: "",
    needsReconnect: false,
    minDurationSec: 30,
    delayPercent: 50,
    delayMaxSec: 240,
    lovedSyncTarget: "favorites",
    lovedPlaylistName: "Loved Tracks",
    lovedWritebackEnabled: false,
    statsSyncHardCap: 500,
    listenbrainzToken: "",
    listenbrainzUsername: "",
    scrobbleTargets: ["lastfm"],
    statsSourceMode: "single",
    statsPreferredAccount: "lastfm",
    lovedSourceMode: "single",
    lovedPreferredAccount: "lastfm",
    listenbrainzLovedSyncEnabled: false,
    lastfmWritebackEnabled: true,
    listenbrainzWritebackEnabled: false,
    ...partial,
  };
}

describe("connectedAccounts", () => {
  it("lists only connected backends", () => {
    expect(connectedAccounts(settings({}))).toEqual([]);
    expect(
      connectedAccounts(settings({ apiKey: "k", apiSecret: "s", sessionKey: "sess" }))
    ).toEqual(["lastfm"]);
    expect(
      connectedAccounts(
        settings({
          listenbrainzToken: "tok",
          listenbrainzUsername: "alice",
        })
      )
    ).toEqual(["listenbrainz"]);
    expect(
      connectedAccounts(
        settings({
          apiKey: "k",
          apiSecret: "s",
          sessionKey: "sess",
          listenbrainzToken: "tok",
          listenbrainzUsername: "alice",
        })
      )
    ).toEqual(["lastfm", "listenbrainz"]);
  });
});

describe("summarizeFanout", () => {
  it("summarizes failures and successes", () => {
    expect(summarizeFanout([])).toBe("尚未连接账号");
    expect(
      summarizeFanout([
        { account: "lastfm", ok: true },
        { account: "listenbrainz", ok: false, reason: "限流" },
      ])
    ).toBe("ListenBrainz：限流");
    expect(
      summarizeFanoutOk([
        { account: "lastfm", ok: true },
        { account: "listenbrainz", ok: false },
      ])
    ).toBe("Last.fm");
    expect(
      summarizeFanoutOk([
        { account: "lastfm", ok: true },
        { account: "listenbrainz", ok: true },
      ])
    ).toBe("Last.fm、ListenBrainz");
  });
});
