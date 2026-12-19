import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import LastfmSettingsUi from "../static/js/settings-ui.js";

const { lovedSyncConfirmPlan } = LastfmSettingsUi;

const lastfmFavorites = {
  sourceMode: "single" as const,
  preferred: "lastfm" as const,
  target: "favorites" as const,
};

describe("lovedSyncConfirmPlan", () => {
  it("a. overwrite: writeback off + Last.fm favorites, or custom playlist", () => {
    expect(
      lovedSyncConfirmPlan({
        ...lastfmFavorites,
        lovedWritebackEnabled: false,
        lastfmWritebackEnabled: true,
      })
    ).toEqual({ kind: "overwrite", needOverwriteConfirm: true });

    expect(
      lovedSyncConfirmPlan({
        sourceMode: "single",
        preferred: "lastfm",
        target: "playlist",
        lovedWritebackEnabled: true,
        lastfmWritebackEnabled: true,
      })
    ).toEqual({ kind: "overwrite", needOverwriteConfirm: true });
  });

  it("b. merge: writeback on, Last.fm target enabled or default, favorites, Last.fm source", () => {
    expect(
      lovedSyncConfirmPlan({
        ...lastfmFavorites,
        lovedWritebackEnabled: true,
        lastfmWritebackEnabled: true,
      })
    ).toEqual({ kind: "merge", needOverwriteConfirm: false });

    expect(
      lovedSyncConfirmPlan({
        ...lastfmFavorites,
        lovedWritebackEnabled: true,
        lastfmWritebackEnabled: undefined,
      })
    ).toEqual({ kind: "merge", needOverwriteConfirm: false });
  });

  it("c. missing confirm fix: writeback on but Last.fm writeback target off", () => {
    expect(
      lovedSyncConfirmPlan({
        ...lastfmFavorites,
        lovedWritebackEnabled: true,
        lastfmWritebackEnabled: false,
      })
    ).toEqual({ kind: "overwrite", needOverwriteConfirm: true });
  });

  it("d. add-only: single + ListenBrainz never confirms", () => {
    const lb = {
      sourceMode: "single" as const,
      preferred: "listenbrainz" as const,
    };
    for (const target of ["favorites", "playlist"] as const) {
      for (const lovedWritebackEnabled of [true, false]) {
        for (const lastfmWritebackEnabled of [true, false, undefined]) {
          expect(
            lovedSyncConfirmPlan({
              ...lb,
              target,
              lovedWritebackEnabled,
              lastfmWritebackEnabled,
            })
          ).toEqual({ kind: "addOnly", needOverwriteConfirm: false });
        }
      }
    }
  });

  it("e. fallback + preferred ListenBrainz uses Last.fm path rules when fallback may run", () => {
    const base = {
      sourceMode: "fallback" as const,
      preferred: "listenbrainz" as const,
      target: "favorites" as const,
    };

    expect(
      lovedSyncConfirmPlan({
        ...base,
        lovedWritebackEnabled: false,
        lastfmWritebackEnabled: true,
      })
    ).toEqual({ kind: "overwrite", needOverwriteConfirm: true });

    expect(
      lovedSyncConfirmPlan({
        ...base,
        lovedWritebackEnabled: true,
        lastfmWritebackEnabled: false,
      })
    ).toEqual({ kind: "overwrite", needOverwriteConfirm: true });

    expect(
      lovedSyncConfirmPlan({
        ...base,
        lovedWritebackEnabled: true,
        lastfmWritebackEnabled: true,
      })
    ).toEqual({ kind: "merge", needOverwriteConfirm: false });
  });
});

describe("app.js btnSyncLoved wiring", () => {
  it("f. calls lovedSyncConfirmPlan and keeps overwrite confirm copy", () => {
    const appJs = readFileSync(resolve(__dirname, "../static/js/app.js"), "utf8");
    expect(appJs).toMatch(/lovedSyncConfirmPlan/);
    expect(appJs).toMatch(/的喜欢覆盖/);
    expect(appJs).toMatch(/可能会被拿掉/);
  });
});