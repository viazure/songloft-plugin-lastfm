import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  aggregateLibrarySourcesFromSongs,
  applyPluginDisplayNamesToLibrarySources,
  defaultEnabledOnFirstDetect,
  detectedRowsFromCounts,
  entriesFromFirstDetect,
  legacyFlagsFromLibrarySources,
  mergeLibrarySourcesOnRedetect,
  normalizeLibrarySourceId,
  normalizeLibrarySourcesForStore,
  parseInstalledPluginEntryPaths,
  parseInstalledPluginIcons,
  parseInstalledPluginNames,
  isSafePluginIconFilename,
  librarySourceLabel,
  resolveLibrarySourceDisplayLabel,
} from "../src/library-sources";
import { UNTAGGED_NETWORK_SOURCE_ID } from "../src/source-filter";

describe("normalizeLibrarySourceId", () => {
  it("maps empty path + local type to local", () => {
    expect(normalizeLibrarySourceId("", "local")).toBe("local");
    expect(normalizeLibrarySourceId(null, "local")).toBe("local");
    expect(normalizeLibrarySourceId("  ", "local")).toBe("local");
  });

  it("maps empty path + remote/radio to untagged network bucket", () => {
    expect(normalizeLibrarySourceId("", "remote")).toBe(UNTAGGED_NETWORK_SOURCE_ID);
    expect(normalizeLibrarySourceId("", "radio")).toBe(UNTAGGED_NETWORK_SOURCE_ID);
  });

  it("returns null when path empty and type unknown", () => {
    expect(normalizeLibrarySourceId("")).toBeNull();
    expect(normalizeLibrarySourceId(null)).toBeNull();
    expect(normalizeLibrarySourceId("", "")).toBeNull();
  });

  it("uses non-empty plugin_entry_path", () => {
    expect(normalizeLibrarySourceId("podcast", "remote")).toBe("podcast");
  });
});

describe("aggregateLibrarySourcesFromSongs", () => {
  it("counts by plugin_entry_path and type", () => {
    const map = aggregateLibrarySourcesFromSongs([
      { plugin_entry_path: "", type: "local" },
      { plugin_entry_path: "", type: "remote" },
      { plugin_entry_path: "podcast" },
      { plugin_entry_path: "podcast" },
      { pluginEntryPath: "bili", type: "remote" },
      { plugin_entry_path: "" },
    ]);
    expect(map.get("local")).toBe(1);
    expect(map.get(UNTAGGED_NETWORK_SOURCE_ID)).toBe(1);
    expect(map.get("podcast")).toBe(2);
    expect(map.get("bili")).toBe(1);
  });
});

describe("defaultEnabledOnFirstDetect / upgrade mapping", () => {
  const legacy = {
    scrobbleLocal: true,
    scrobbleNetwork: true,
    skipNetworkWithoutMeta: true,
  };

  it("matches expected defaults for common library", () => {
    expect(defaultEnabledOnFirstDetect("local", legacy)).toBe(true);
    expect(defaultEnabledOnFirstDetect("daily-recommendation", legacy)).toBe(true);
    expect(defaultEnabledOnFirstDetect("podcast", legacy)).toBe(false);
    expect(defaultEnabledOnFirstDetect("bbc-learning-english", legacy)).toBe(false);
    expect(defaultEnabledOnFirstDetect("bili", legacy)).toBe(false);
    expect(defaultEnabledOnFirstDetect(UNTAGGED_NETWORK_SOURCE_ID, legacy)).toBe(false);
  });

  it("honors scrobbleNetwork off", () => {
    expect(
      defaultEnabledOnFirstDetect("daily-recommendation", {
        ...legacy,
        scrobbleNetwork: false,
      })
    ).toBe(false);
  });

  it("honors skipNetworkWithoutMeta off for spoken", () => {
    expect(
      defaultEnabledOnFirstDetect("podcast", {
        ...legacy,
        skipNetworkWithoutMeta: false,
      })
    ).toBe(true);
  });

  it("unknown source defaults unchecked", () => {
    expect(defaultEnabledOnFirstDetect("some-new-plugin", legacy)).toBe(false);
  });
});

describe("mergeLibrarySourcesOnRedetect", () => {
  const detected = detectedRowsFromCounts(
    new Map([
      ["local", 10],
      ["podcast", 2],
      ["new-src", 1],
    ]),
    new Set(["podcast"])
  );

  it("keeps order and enabled; appends new at bottom", () => {
    const current = [
      { id: "local", enabled: true, label: "本地", count: 9 },
      { id: "podcast", enabled: false, label: "播客", count: 1 },
    ];
    const { entries, newCount } = mergeLibrarySourcesOnRedetect(current, detected);
    expect(newCount).toBe(1);
    expect(entries.map((e) => e.id)).toEqual(["local", "podcast", "new-src"]);
    expect(entries[0].enabled).toBe(true);
    expect(entries[1].enabled).toBe(false);
    expect(entries[2].isNew).toBe(true);
    expect(entries[2].enabled).toBe(false);
    expect(entries[0].count).toBe(10);
  });

  it("retains rows missing from detect with count 0 and preserved enabled", () => {
    const current = [
      { id: "local", enabled: true, label: "本地", count: 5 },
      { id: "gone-src", enabled: true, label: "旧来源", count: 3, pluginMissing: true },
    ];
    const detOnlyLocal = detectedRowsFromCounts(new Map([["local", 2]]), new Set());
    const { entries, newCount } = mergeLibrarySourcesOnRedetect(current, detOnlyLocal);
    expect(newCount).toBe(0);
    expect(entries.map((e) => e.id)).toEqual(["local", "gone-src"]);
    expect(entries[1].count).toBe(0);
    expect(entries[1].enabled).toBe(true);
    expect(entries[1].pluginMissing).toBe(true);
  });
});

describe("entriesFromFirstDetect", () => {
  it("sorts by count descending via detected input", () => {
    const detected = detectedRowsFromCounts(
      new Map([
        ["local", 5],
        ["bili", 1],
        ["daily-recommendation", 8],
      ]),
      new Set(["daily-recommendation", "bili"])
    );
    const rows = entriesFromFirstDetect(detected, {
      scrobbleLocal: true,
      scrobbleNetwork: true,
      skipNetworkWithoutMeta: true,
    });
    expect(rows.map((r) => r.id)).toEqual(["daily-recommendation", "local", "bili"]);
  });
});

describe("legacyFlagsFromLibrarySources", () => {
  it("syncs legacy toggles from list", () => {
    const flags = legacyFlagsFromLibrarySources(
      [
        { id: "local", enabled: false },
        { id: "daily-recommendation", enabled: true },
        { id: "podcast", enabled: false },
      ],
      { scrobbleLocal: true, scrobbleNetwork: true, skipNetworkWithoutMeta: false }
    );
    expect(flags.scrobbleLocal).toBe(false);
    expect(flags.scrobbleNetwork).toBe(true);
    expect(flags.skipNetworkWithoutMeta).toBe(true);
  });
});

describe("parseInstalledPluginEntryPaths", () => {
  it("reads entryPath from common shapes", () => {
    expect(
      parseInstalledPluginEntryPaths([
        { entryPath: "podcast" },
        { entry_path: "bili" },
      ])
    ).toEqual(expect.arrayContaining(["podcast", "bili"]));
    expect(
      parseInstalledPluginEntryPaths({ plugins: [{ entryPath: "daily-recommendation" }] })
    ).toEqual(["daily-recommendation"]);
  });
});

describe("parseInstalledPluginIcons", () => {
  it("extracts safe entryPath to icon map and drops invalid icons", () => {
    expect(
      parseInstalledPluginIcons({
        plugins: [
          { entry_path: "daily-recommendation", icon: "icon.abc123.svg" },
          { entry_path: "bili", icon: "../evil.svg" },
          { entry_path: "podcast", icon: "icon.svg" },
        ],
      })
    ).toEqual({
      "daily-recommendation": "icon.abc123.svg",
      podcast: "icon.svg",
    });
  });

  it("rejects icon paths with slashes", () => {
    expect(isSafePluginIconFilename("subdir/icon.svg")).toBe(false);
    expect(isSafePluginIconFilename("icon.svg")).toBe(true);
  });
});

describe("normalizeLibrarySourcesForStore labels", () => {
  it("uses current display name for known ids regardless of persisted label", () => {
    const rows = normalizeLibrarySourcesForStore([
      { id: "daily-recommendation", enabled: true, label: "网易云每日推荐", count: 3 },
      { id: "custom-plugin", enabled: false, label: "我的插件" },
    ]);
    expect(rows[0].label).toBe(librarySourceLabel("daily-recommendation"));
    expect(rows[0].label).toBe("网易云音乐");
    expect(rows[1].label).toBe("我的插件");
  });

  it("replaces stale bili label with current fallback on normalize", () => {
    const rows = normalizeLibrarySourcesForStore([
      { id: "bili", enabled: true, label: "哔哩哔哩", count: 1 },
    ]);
    expect(rows[0].label).toBe("哔哩音乐");
    const displayed = applyPluginDisplayNamesToLibrarySources(rows, { bili: "哔哩音乐" });
    expect(displayed[0].label).toBe("哔哩音乐");
  });
});

describe("parseInstalledPluginNames", () => {
  it("maps safe entry_path to trimmed name and drops invalid rows", () => {
    expect(
      parseInstalledPluginNames({
        plugins: [
          { entry_path: "bili", name: "  哔哩音乐  " },
          { entry_path: "podcast", name: "播客" },
          { entry_path: "bad/../path", name: "Evil" },
          { entry_path: "empty-name", name: "   " },
          { entry_path: "no-name-plugin" },
        ],
      })
    ).toEqual({
      bili: "哔哩音乐",
      podcast: "播客",
    });
  });
});

describe("applyPluginDisplayNamesToLibrarySources", () => {
  const pluginNames = {
    bili: "哔哩音乐",
    "daily-recommendation": "网易云音乐",
    podcast: "播客",
  };

  it("uses plugin names for installed sources", () => {
    const rows = applyPluginDisplayNamesToLibrarySources(
      [
        { id: "bili", enabled: false },
        { id: "daily-recommendation", enabled: true },
        { id: "podcast", enabled: false },
      ],
      pluginNames
    );
    expect(rows.map((r) => r.label)).toEqual(["哔哩音乐", "网易云音乐", "播客"]);
  });

  it("keeps fixed labels for local and untagged network", () => {
    const rows = applyPluginDisplayNamesToLibrarySources(
      [
        { id: "local", enabled: true, label: "不应覆盖" },
        { id: UNTAGGED_NETWORK_SOURCE_ID, enabled: false, label: "不应覆盖" },
      ],
      { local: "假本地", [UNTAGGED_NETWORK_SOURCE_ID]: "假网络" }
    );
    expect(rows[0].label).toBe("本地");
    expect(rows[1].label).toBe("未标明来源的网络歌曲");
  });

  it("falls back to lookup table when plugin missing or unnamed", () => {
    expect(resolveLibrarySourceDisplayLabel("bili", {}, undefined)).toBe("哔哩音乐");
    expect(resolveLibrarySourceDisplayLabel("bili", { bili: "  " }, undefined)).toBe(
      "哔哩音乐"
    );
    expect(
      resolveLibrarySourceDisplayLabel("custom-src", {}, "自定义名")
    ).toBe("自定义名");
    expect(resolveLibrarySourceDisplayLabel("custom-src", {}, undefined)).toBe("custom-src");
  });
});

describe("library sources dialog centering", () => {
  it("#dialogLibrarySources rule includes margin: auto for showModal centering", () => {
    const html = readFileSync(resolve(process.cwd(), "static/index.html"), "utf8");
    const block = html.split("#dialogLibrarySources {")[1].split("}")[0];
    expect(block).toMatch(/margin:\s*auto/);
  });
});

describe("library sources settings page chrome", () => {
  const htmlPath = resolve(process.cwd(), "static/index.html");
  const appPath = resolve(process.cwd(), "static/js/app.js");

  it("page .page-title-ico references icon.png, not a monochrome Last.fm SVG", () => {
    const html = readFileSync(htmlPath, "utf8");
    const titleBlock =
      html.match(/<div class="page-title">[\s\S]*?<\/div>\s*\n\s*<div id="statusBar"/)?.[0] ??
      "";
    expect(titleBlock).toMatch(
      /class="page-title-ico"[\s\S]*<img[^>]+src="static\/icon\.png"/
    );
    expect(titleBlock).not.toMatch(/<svg[^>]*fill="currentColor"/);
  });

  it("#btnDetectSources and #btnEditSources use inline SVG icons with aria-label and title", () => {
    const html = readFileSync(htmlPath, "utf8");
    const detect =
      html.match(/<button[^>]*id="btnDetectSources"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? "";
    const edit =
      html.match(/<button[^>]*id="btnEditSources"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? "";
    expect(detect).toMatch(/<svg[\s\S]*<\/svg>/);
    expect(detect).toMatch(/aria-label="检测曲库来源"/);
    expect(detect).toMatch(/title="检测曲库来源"/);
    expect(edit).toMatch(/<svg[\s\S]*<\/svg>/);
    expect(edit).toMatch(/aria-label="编辑"/);
    expect(edit).toMatch(/title="编辑"/);
  });

  it("renderDetectButton syncs aria-label/title without btn.textContent", () => {
    const js = readFileSync(appPath, "utf8");
    const fn = js.match(/function renderDetectButton\(\)[\s\S]*?\n\}/)?.[0] ?? "";
    expect(fn).toMatch(/setAttribute\("aria-label"/);
    expect(fn).toMatch(/setAttribute\("title"/);
    expect(fn).not.toMatch(/btn\.textContent\s*=/);
  });

  it("dialog has #btnRedetectSources with refresh SVG and #dialogDetectResult", () => {
    const html = readFileSync(htmlPath, "utf8");
    const dialog =
      html.match(/<dialog[^>]*id="dialogLibrarySources"[\s\S]*?<\/dialog>/)?.[0] ?? "";
    const redetect =
      dialog.match(/<button[^>]*id="btnRedetectSources"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? "";
    expect(redetect).toMatch(/<svg[\s\S]*<\/svg>/);
    expect(redetect).toMatch(/aria-label="再次检测"/);
    expect(redetect).toMatch(/title="再次检测"/);
    expect(dialog).toMatch(/id="dialogDetectResult"/);
    expect(dialog).toMatch(/class="detect-result/);
    expect(dialog).toMatch(/role="status"/);
  });

  it("renderRedetectButton syncs aria-label/title without btn.textContent", () => {
    const js = readFileSync(appPath, "utf8");
    const fn = js.match(/function renderRedetectButton\(\)[\s\S]*?\n\}/)?.[0] ?? "";
    expect(fn).toMatch(/setAttribute\("aria-label"/);
    expect(fn).toMatch(/setAttribute\("title"/);
    expect(fn).not.toMatch(/btn\.textContent\s*=/);
  });

  it("hides outside #btnDetectSources when library source list exists", () => {
    const js = readFileSync(appPath, "utf8");
    const fn = js.match(/function renderDetectButton\(\)[\s\S]*?\n\}/)?.[0] ?? "";
    expect(fn).toMatch(/librarySourceHasList/);
    expect(fn).toMatch(/classList\.toggle\("hidden"/);
  });

  it("spins detect refresh SVG while disabled, not the button, with reduced-motion override", () => {
    const html = readFileSync(htmlPath, "utf8");
    expect(html).toMatch(/@keyframes library-src-detect-refresh-spin/);
    expect(html).toMatch(
      /button\.library-src-icon-btn#btnDetectSources:disabled:not\(\.hidden\) svg[\s\S]*animation:\s*library-src-detect-refresh-spin/
    );
    expect(html).toMatch(
      /button\.library-src-icon-btn#btnRedetectSources:disabled svg[\s\S]*animation:\s*library-src-detect-refresh-spin/
    );
    expect(html).toMatch(
      /\.filter-grid \.filter-column-head #btnDetectSources:not\(\.hidden\)[\s\S]*?transform:\s*translateY\(-50%\)/
    );
    expect(html).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?#btnDetectSources:disabled:not\(\.hidden\) svg[\s\S]*?animation:\s*none/
    );
    expect(html).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?#btnRedetectSources:disabled svg[\s\S]*?animation:\s*none/
    );
    const js = readFileSync(appPath, "utf8");
    const detectFn = js.match(/function renderDetectButton\(\)[\s\S]*?\n\}/)?.[0] ?? "";
    const redetectFn = js.match(/function renderRedetectButton\(\)[\s\S]*?\n\}/)?.[0] ?? "";
    expect(detectFn).toMatch(/btn\.disabled\s*=\s*true/);
    expect(detectFn).toMatch(/librarySourceDetecting/);
    expect(redetectFn).toMatch(/btn\.disabled\s*=\s*librarySourceDetecting/);
  });

  it("runLibrarySourceDetect does not close the library source dialog", () => {
    const js = readFileSync(appPath, "utf8");
    const fn = js.match(/async function runLibrarySourceDetect\(\)[\s\S]*?\n\}/)?.[0] ?? "";
    expect(fn).not.toMatch(/closeLibrarySourceDialogKeepDraft/);
    expect(fn).not.toMatch(/discardLibrarySourceDialog/);
    expect(fn).toMatch(/inDialog/);
  });

  it("drops the 记录过滤 heading and the both-checked hint", () => {
    const html = readFileSync(htmlPath, "utf8");
    expect(html).not.toContain('<div class="filter-head">记录过滤</div>');
    expect(html).not.toContain("来源和播放方式都勾上才会记。");
    expect(html).toContain("记录哪些曲库来源");
    expect(html).toContain("记录哪些播放方式");
  });
});

describe("library sources before first detect / save", () => {
  const htmlPath = resolve(process.cwd(), "static/index.html");
  const appPath = resolve(process.cwd(), "static/js/app.js");

  it("removes empty-state placeholder copy and #sourceEmpty", () => {
    const html = readFileSync(htmlPath, "utf8");
    expect(html).not.toContain("还没有来源名单。");
    expect(html).not.toContain("还没检测并保存来源名单");
    expect(html).not.toMatch(/id="sourceEmpty"/);
  });

  it("default local icon is display-only and does not mutate librarySourceDraft", () => {
    const js = readFileSync(appPath, "utf8");
    const fn = js.match(/function renderLibrarySourceSummary\(\)[\s\S]*?\n\}/)?.[0] ?? "";
    expect(fn).toMatch(/librarySourceSummaryHasSavedList/);
    expect(fn).toMatch(/legacyContentHint\.local/);
    expect(fn).toMatch(/LIBRARY_LOCAL_SOURCE_ID/);
    expect(fn).not.toMatch(/librarySourceDraft\.push/);
    expect(fn).not.toMatch(/librarySourceHasList\s*=\s*true/);
  });

  it("saveScrobble includes librarySources only when a list is loaded in draft", () => {
    const js = readFileSync(appPath, "utf8");
    const fn = js.match(/async function saveScrobble\(\)[\s\S]*?\n\}/)?.[0] ?? "";
    expect(fn).toMatch(/if \(librarySourceHasList && librarySourceDraft\.length > 0\)/);
    expect(fn).toMatch(/body\.librarySources/);
  });

  it("runLibrarySourceDetect sends serialized draft (empty array before first detect)", () => {
    const js = readFileSync(appPath, "utf8");
    const fn = js.match(/async function runLibrarySourceDetect\(\)[\s\S]*?\n\}/)?.[0] ?? "";
    expect(fn).toMatch(/const snapshot = cloneLibrarySources\(librarySourceDraft\)/);
    expect(fn).toMatch(/librarySources:\s*serializeLibrarySourcesForApi\(snapshot\)/);
  });

  it("hides #btnEditSources until a saved list exists", () => {
    const js = readFileSync(appPath, "utf8");
    const fn = js.match(/function renderLibrarySourceSummary\(\)[\s\S]*?\n\}/)?.[0] ?? "";
    expect(fn).toMatch(/btnEditSources/);
    expect(fn).toMatch(/classList\.toggle\("hidden", !showList\)/);
  });
});

describe("local library source icon", () => {
  const appPath = resolve(process.cwd(), "static/js/app.js");

  it("uses amber filled folder with music note, not stroke currentColor outline", () => {
    const js = readFileSync(appPath, "utf8");
    const fn = js.match(/function createLibrarySourceIconNode\(src\)[\s\S]*?\n\}/)?.[0] ?? "";
    const localBlock =
      fn.match(/if \(id === LIBRARY_LOCAL_SOURCE_ID\) \{[\s\S]*?\} else if \(id === LIBRARY_UNTAGGED/)?.[0] ??
      "";
    expect(localBlock).toMatch(/viewBox="3\.34 5\.89 18\.07 18\.07"/);
    expect(localBlock).toMatch(/fill="#D99A12"/);
    expect(localBlock).toMatch(/fill="#F6C343"/);
    expect(localBlock).toMatch(/fill="#3A2A12"/);
    expect(localBlock).toMatch(/M9\.82 19\.91/);
    expect(localBlock).toMatch(/v1\.45H4\.25/);
    expect(localBlock).not.toMatch(/stroke="currentColor"/);
    const untaggedBlock =
      fn.match(/} else if \(id === LIBRARY_UNTAGGED_NETWORK_ID\) \{[\s\S]*?\} else \{/)?.[0] ?? "";
    expect(untaggedBlock).toMatch(/stroke="currentColor"/);
  });
});