import { describe, expect, it } from "vitest";
import {
  deriveOnlyMiot,
  getScrobbleSkipReason,
  isPolicySkipReason,
  isSpokenWordSource,
  normalizeScrobbleSources,
  resolveLibrarySourceId,
  shouldSkipScrobble,
  SKIP_REASON_LIBRARY_SOURCE_UNCERTAIN,
  sourcesFromLegacyOnlyMiot,
  UNTAGGED_NETWORK_SOURCE_ID,
} from "../src/source-filter";

const bothSources = ["miot", "songloft-player"] as const;

describe("shouldSkipScrobble / getScrobbleSkipReason", () => {
  it("local on records local; local off skips local", () => {
    expect(
      shouldSkipScrobble({
        scrobbleLocal: true,
        scrobbleNetwork: false,
        scrobbleSources: [...bothSources],
        songType: "local",
        playSource: "miot",
      })
    ).toBe(false);

    expect(
      getScrobbleSkipReason({
        scrobbleLocal: false,
        scrobbleNetwork: false,
        scrobbleSources: [...bothSources],
        songType: "local",
        playSource: "miot",
      })
    ).toBe("未勾选记录本地音乐");
  });

  it("network off skips remote AND radio", () => {
    expect(
      getScrobbleSkipReason({
        scrobbleLocal: true,
        scrobbleNetwork: false,
        scrobbleSources: [...bothSources],
        songType: "remote",
        playSource: "miot",
      })
    ).toBe("未勾选记录网络音乐");

    expect(
      getScrobbleSkipReason({
        scrobbleLocal: true,
        scrobbleNetwork: false,
        scrobbleSources: [...bothSources],
        songType: "radio",
        playSource: "songloft-player",
      })
    ).toBe("未勾选记录网络音乐");
  });

  it("network on records remote and radio", () => {
    expect(
      shouldSkipScrobble({
        scrobbleLocal: true,
        scrobbleNetwork: true,
        scrobbleSources: [...bothSources],
        songType: "remote",
        playSource: "miot",
      })
    ).toBe(false);
    expect(
      shouldSkipScrobble({
        scrobbleLocal: true,
        scrobbleNetwork: true,
        scrobbleSources: [...bothSources],
        songType: "radio",
        playSource: "songloft-player",
      })
    ).toBe(false);
  });

  it("network fine filter skips podcast/audiobook and videos when consulted", () => {
    // Podcasts always have artists — path/dedup is the real signal.
    expect(
      getScrobbleSkipReason({
        scrobbleLocal: true,
        scrobbleNetwork: true,
        scrobbleSources: [...bothSources],
        songType: "remote",
        playSource: "miot",
        artist: "重轻",
        pluginEntryPath: "podcast",
      })
    ).toBe("未记录：播客或有声书");
    expect(
      getScrobbleSkipReason({
        scrobbleLocal: true,
        scrobbleNetwork: true,
        scrobbleSources: [...bothSources],
        songType: "remote",
        playSource: "miot",
        dedupKey: "podcast:feed:ep",
      })
    ).toBe("未记录：播客或有声书");
    expect(
      getScrobbleSkipReason({
        scrobbleLocal: true,
        scrobbleNetwork: true,
        scrobbleSources: [...bothSources],
        songType: "remote",
        playSource: "miot",
        artist: "Some Artist",
        isVideo: true,
        pluginEntryPath: "bili",
      })
    ).toBe("未记录：这是视频");
    expect(
      getScrobbleSkipReason({
        scrobbleLocal: true,
        scrobbleNetwork: true,
        scrobbleSources: [...bothSources],
        songType: "remote",
        playSource: "miot",
        artist: "Some Artist",
        isVideo: false,
        pluginEntryPath: "daily-recommendation",
      })
    ).toBeNull();
    // Empty artist alone must not skip (podcasts also have artists).
    expect(
      getScrobbleSkipReason({
        scrobbleLocal: true,
        scrobbleNetwork: true,
        scrobbleSources: [...bothSources],
        songType: "remote",
        playSource: "miot",
        artist: "",
        pluginEntryPath: "",
      })
    ).toBeNull();
  });

  it("network fine filter fail-opens when meta read failed", () => {
    expect(
      getScrobbleSkipReason({
        scrobbleLocal: true,
        scrobbleNetwork: true,
        scrobbleSources: [...bothSources],
        songType: "remote",
        playSource: "miot",
        pluginEntryPath: "podcast",
        metaReadFailed: true,
      })
    ).toBeNull();
  });

  it("unidentified / missing songType does not skip on content axis", () => {
    for (const songType of [undefined, null, ""]) {
      expect(
        shouldSkipScrobble({
          scrobbleLocal: false,
          scrobbleNetwork: false,
          scrobbleSources: [...bothSources],
          songType,
          playSource: "miot",
        })
      ).toBe(false);
    }
  });

  it("playback source filter skips unchecked sources", () => {
    expect(
      getScrobbleSkipReason({
        scrobbleLocal: true,
        scrobbleNetwork: true,
        scrobbleSources: ["miot"],
        songType: "local",
        playSource: "songloft-player",
      })
    ).toBe("未勾选该播放方式");

    expect(
      shouldSkipScrobble({
        scrobbleLocal: true,
        scrobbleNetwork: true,
        scrobbleSources: ["miot"],
        songType: "local",
        playSource: "miot",
      })
    ).toBe(false);
  });

  it("missing playSource does not skip on playback axis", () => {
    expect(
      shouldSkipScrobble({
        scrobbleLocal: true,
        scrobbleNetwork: false,
        scrobbleSources: ["miot"],
        songType: "local",
        playSource: undefined,
      })
    ).toBe(false);
    expect(
      shouldSkipScrobble({
        scrobbleLocal: true,
        scrobbleNetwork: false,
        scrobbleSources: ["miot"],
        songType: "local",
        playSource: "",
      })
    ).toBe(false);
  });

  it("AND: network off skips even when playback source is allowed", () => {
    expect(
      getScrobbleSkipReason({
        scrobbleLocal: true,
        scrobbleNetwork: false,
        scrobbleSources: [...bothSources],
        songType: "remote",
        playSource: "miot",
      })
    ).toBe("未勾选记录网络音乐");
  });

  it("AND: content allowed but playback source unchecked still skips", () => {
    expect(
      getScrobbleSkipReason({
        scrobbleLocal: true,
        scrobbleNetwork: true,
        scrobbleSources: ["songloft-player"],
        songType: "local",
        playSource: "miot",
      })
    ).toBe("未勾选该播放方式");
  });

  it("library source whitelist when active", () => {
    const list = [
      { id: "local", enabled: true },
      { id: "podcast", enabled: false },
    ];
    expect(
      getScrobbleSkipReason({
        scrobbleLocal: true,
        scrobbleNetwork: true,
        scrobbleSources: [...bothSources],
        librarySourceFilterActive: true,
        librarySources: list,
        songType: "remote",
        playSource: "miot",
        pluginEntryPath: "podcast",
      })
    ).toBe("未勾选该曲库来源");
    expect(
      getScrobbleSkipReason({
        scrobbleLocal: false,
        scrobbleNetwork: false,
        scrobbleSources: [...bothSources],
        librarySourceFilterActive: true,
        librarySources: list,
        songType: "local",
        playSource: "miot",
        pluginEntryPath: "",
      })
    ).toBeNull();
    expect(
      getScrobbleSkipReason({
        scrobbleLocal: true,
        scrobbleNetwork: true,
        scrobbleSources: [...bothSources],
        librarySourceFilterActive: true,
        librarySources: list,
        songType: "remote",
        playSource: "miot",
        pluginEntryPath: "",
      })
    ).toBe("未勾选该曲库来源");
    expect(
      getScrobbleSkipReason({
        scrobbleLocal: true,
        scrobbleNetwork: true,
        scrobbleSources: [...bothSources],
        librarySourceFilterActive: true,
        librarySources: list,
        playSource: "miot",
        pluginEntryPath: "",
      })
    ).toBe(SKIP_REASON_LIBRARY_SOURCE_UNCERTAIN);
    expect(
      getScrobbleSkipReason({
        scrobbleLocal: true,
        scrobbleNetwork: true,
        scrobbleSources: [...bothSources],
        librarySourceFilterActive: true,
        librarySources: [
          ...list,
          { id: UNTAGGED_NETWORK_SOURCE_ID, enabled: true },
        ],
        songType: "remote",
        playSource: "miot",
        pluginEntryPath: "",
      })
    ).toBeNull();
    expect(
      getScrobbleSkipReason({
        scrobbleLocal: true,
        scrobbleNetwork: true,
        scrobbleSources: [...bothSources],
        librarySourceFilterActive: true,
        librarySources: list,
        songType: "remote",
        playSource: "miot",
        pluginEntryPath: "podcast",
        metaReadFailed: true,
      })
    ).toBe(SKIP_REASON_LIBRARY_SOURCE_UNCERTAIN);
    expect(
      getScrobbleSkipReason({
        scrobbleLocal: true,
        scrobbleNetwork: true,
        scrobbleSources: [...bothSources],
        librarySourceFilterActive: true,
        librarySources: list,
        songType: "local",
        playSource: "miot",
        songNotFound: true,
      })
    ).toBe(SKIP_REASON_LIBRARY_SOURCE_UNCERTAIN);
    expect(
      getScrobbleSkipReason({
        scrobbleLocal: true,
        scrobbleNetwork: true,
        scrobbleSources: [...bothSources],
        librarySourceFilterActive: true,
        librarySources: [
          ...list,
          { id: "daily-recommendation", enabled: true },
        ],
        songType: "remote",
        playSource: "miot",
        isVideo: true,
        pluginEntryPath: "daily-recommendation",
        skipNetworkVideo: true,
      })
    ).toBe("未记录：这是视频");
  });
});

describe("sources helpers", () => {
  it("normalizeScrobbleSources filters unknowns and dedupes", () => {
    expect(normalizeScrobbleSources(["miot", "x", "songloft-player", "miot"])).toEqual([
      "miot",
      "songloft-player",
    ]);
    expect(normalizeScrobbleSources(undefined)).toEqual(["miot", "songloft-player"]);
    expect(normalizeScrobbleSources([])).toEqual([]);
  });

  it("legacy onlyMiot → sources and deriveOnlyMiot round-trip", () => {
    expect(sourcesFromLegacyOnlyMiot(true)).toEqual(["miot"]);
    expect(sourcesFromLegacyOnlyMiot(false)).toEqual(["miot", "songloft-player"]);
    expect(deriveOnlyMiot(["miot"])).toBe(true);
    expect(deriveOnlyMiot(["miot", "songloft-player"])).toBe(false);
    expect(deriveOnlyMiot(["songloft-player"])).toBe(false);
    expect(deriveOnlyMiot([])).toBe(false);
  });
});

describe("isSpokenWordSource", () => {
  it("matches podcast plugin path and dedup prefix", () => {
    expect(isSpokenWordSource({ pluginEntryPath: "podcast" })).toBe(true);
    expect(isSpokenWordSource({ dedupKey: "podcast:abc:ep" })).toBe(true);
    expect(isSpokenWordSource({ pluginEntryPath: "audiobook-x" })).toBe(true);
    expect(isSpokenWordSource({ pluginEntryPath: "daily-recommendation" })).toBe(false);
  });
});

describe("isPolicySkipReason", () => {
  it("treats content/network fine-filter skips as policy, not hard failures", () => {
    expect(isPolicySkipReason("未勾选记录网络音乐")).toBe(true);
    expect(isPolicySkipReason("未记录：播客或有声书")).toBe(true);
    expect(isPolicySkipReason("未记录：没有音乐元数据")).toBe(true);
    expect(isPolicySkipReason("未记录：这是视频")).toBe(true);
    expect(isPolicySkipReason("未勾选该曲库来源")).toBe(true);
    expect(isPolicySkipReason(SKIP_REASON_LIBRARY_SOURCE_UNCERTAIN)).toBe(true);
    expect(isPolicySkipReason("Last.FM error 33: Subscribers Only")).toBe(false);
  });
});

describe("resolveLibrarySourceId", () => {
  it("does not treat remote/radio empty path as local", () => {
    expect(resolveLibrarySourceId({ pluginEntryPath: "", songType: "remote" })).toBe(
      UNTAGGED_NETWORK_SOURCE_ID
    );
    expect(resolveLibrarySourceId({ pluginEntryPath: "", songType: "local" })).toBe("local");
    expect(resolveLibrarySourceId({ pluginEntryPath: "", songType: undefined })).toBeNull();
  });
});
