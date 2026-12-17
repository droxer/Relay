import assert from "node:assert/strict";
import { describe, it, beforeEach, afterEach } from "node:test";

import {
  applyTheme,
  deviceLanguage,
  normalizeLanguage,
  readDrawerWidth,
  readLanguage,
  readSidenavExpanded,
  readSidenavWidth,
  readTheme,
  readThreadListBesideSpace,
  readThreadListWidth,
  readThreadSpaceWidth,
  SUPPORTED_LANGUAGES,
  SUPPORTED_THEMES,
  writeDrawerWidth,
  writeSidenavExpanded,
  writeSidenavWidth,
  writeThreadListBesideSpace,
} from "../src/lib/appStorage.js";

describe("Relay web theme storage", () => {
  const storage = new Map<string, string>();
  let themeAttr: string | null = null;
  let themeMeta: HTMLMetaElement | null = null;
  let rootClasses = new Set<string>();
  let frames: FrameRequestCallback[] = [];

  beforeEach(() => {
    themeAttr = null;
    themeMeta = null;
    rootClasses = new Set<string>();
    frames = [];
    storage.clear();
    globalThis.localStorage = {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => { storage.set(key, value); },
      removeItem: (key) => { storage.delete(key); },
      clear: () => { storage.clear(); },
      key: () => null,
      length: 0,
    } as Storage;
    globalThis.document = {
      documentElement: {
        setAttribute: (_name: string, value: string) => { themeAttr = value; },
        getAttribute: () => themeAttr,
        classList: {
          toggle: () => false,
          add: (name: string) => { rootClasses.add(name); },
          remove: (name: string) => { rootClasses.delete(name); },
        },
      },
      head: {
        appendChild: (element: HTMLMetaElement) => {
          themeMeta = element;
          return element;
        },
      },
      createElement: () => {
        const attributes = new Map<string, string>();
        return {
          setAttribute: (name: string, value: string) => { attributes.set(name, value); },
          getAttribute: (name: string) => attributes.get(name) ?? null,
          removeAttribute: (name: string) => { attributes.delete(name); },
        } as unknown as HTMLMetaElement;
      },
      querySelector: () => themeMeta,
    } as unknown as Document;
    (globalThis as { window?: Window }).window = {
      getComputedStyle: () => ({
        getPropertyValue: (property: string) => {
          if (property !== "--surface-0") return "";
          return themeAttr === "dark" ? "rgb(16, 18, 20)" : "rgb(247, 248, 249)";
        },
      }) as CSSStyleDeclaration,
    } as unknown as Window;
  });

  afterEach(() => {
    delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    delete (globalThis as { localStorage?: Storage }).localStorage;
    delete (globalThis as { document?: Document }).document;
    delete (globalThis as { window?: Window }).window;
    delete (globalThis as { matchMedia?: typeof globalThis.matchMedia }).matchMedia;
  });

  it("defaults readTheme to system when storage is empty", () => {
    assert.equal(readTheme(), "system");
  });

  it("rejects unknown stored themes", () => {
    storage.set("relay-web.theme", "neon");
    assert.equal(readTheme(), "system");
  });

  it("migrates legacy high-contrast themes to system", () => {
    storage.set("relay-web.theme", "contrast");
    assert.equal(readTheme(), "system");
    assert.equal(storage.get("relay-web.theme"), "system");

    storage.set("relay-web.theme", "contrast-dark");
    assert.equal(readTheme(), "system");
    assert.equal(storage.get("relay-web.theme"), "system");
  });

  it("applyTheme resolves light and dark literally", () => {
    applyTheme("light");
    assert.equal(themeAttr, "light");
    applyTheme("dark");
    assert.equal(themeAttr, "dark");
  });

  it("reads a saved Traditional Chinese preference", () => {
    storage.set("relay-web.language", "zh-TW");
    assert.equal(readLanguage(), "zh-TW");
    storage.set("relay-web.language", "zh-CN");
    assert.equal(readLanguage(), "zh-CN");
  });

  it("resolves browser language tags in preference order", () => {
    assert.equal(deviceLanguage(["zh-Hant-HK"]), "zh-TW");
    assert.equal(deviceLanguage(["zh-SG"]), "zh-CN");
    assert.equal(deviceLanguage(["fr", "en-US", "zh-TW"]), "en");
    assert.equal(deviceLanguage(["fr"]), "en");
  });

  it("normalizes any stored or server-sent language onto a shipped one", () => {
    assert.deepEqual([...SUPPORTED_LANGUAGES], ["en", "zh-CN", "zh-TW"]);
    assert.equal(normalizeLanguage("en"), "en");
    assert.equal(normalizeLanguage("zh-CN"), "zh-CN");
    assert.equal(normalizeLanguage("zh-TW"), "zh-TW");
    assert.equal(normalizeLanguage("fr"), "en");
    assert.equal(normalizeLanguage(null), "en");
    assert.equal(normalizeLanguage(undefined), "en");
  });

  it("exports all preference theme options", () => {
    assert.deepEqual([...SUPPORTED_THEMES], ["light", "dark", "system"]);
  });

  it("holds transitions off while the theme flips, until the new theme has painted", () => {
    globalThis.requestAnimationFrame = (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    };
    const runFrame = () => {
      const pending = frames;
      frames = [];
      for (const callback of pending) callback(0);
    };

    applyTheme("light");
    assert.equal(rootClasses.has("theme-switching"), false, "first paint is not a switch");

    applyTheme("dark");
    assert.equal(rootClasses.has("theme-switching"), true, "a real flip suspends transitions");
    runFrame();
    assert.equal(rootClasses.has("theme-switching"), true, "still held through the style frame");
    runFrame();
    assert.equal(rootClasses.has("theme-switching"), false, "released once the new theme painted");

    applyTheme("dark");
    assert.equal(rootClasses.has("theme-switching"), false, "re-applying the same theme is not a switch");
  });

  it("syncs browser chrome from the active CSS canvas", () => {
    applyTheme("light");
    assert.equal(themeMeta?.getAttribute("content"), "rgb(247, 248, 249)");

    applyTheme("dark");
    assert.equal(themeMeta?.getAttribute("content"), "rgb(16, 18, 20)");
  });

  it("applyTheme resolves system via matchMedia", () => {
    const matchMedia = (query: string) => ({
      matches: query.includes("dark"),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    globalThis.matchMedia = matchMedia as unknown as typeof globalThis.matchMedia;
    window.matchMedia = matchMedia as unknown as Window["matchMedia"];
    applyTheme("system");
    assert.equal(themeAttr, "dark");
  });
});

describe("Relay web layout storage", () => {
  const storage = new Map<string, string>();

  const installStorage = (overrides: Partial<Storage> = {}) => {
    globalThis.localStorage = {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => { storage.set(key, value); },
      removeItem: (key) => { storage.delete(key); },
      clear: () => { storage.clear(); },
      key: () => null,
      length: 0,
      ...overrides,
    } as Storage;
    (globalThis as { window?: Window }).window = {} as Window;
  };

  beforeEach(() => {
    storage.clear();
    installStorage();
  });

  afterEach(() => {
    delete (globalThis as { localStorage?: Storage }).localStorage;
    delete (globalThis as { window?: Window }).window;
  });

  it("defaults the side nav to expanded when nothing is stored", () => {
    assert.equal(readSidenavExpanded(), true);
  });

  it("defaults the side nav to the icon rail on a tablet-width window", () => {
    (globalThis as { window?: { innerWidth: number } }).window = { innerWidth: 834 };
    assert.equal(readSidenavExpanded(), false);
  });

  it("keeps an expanded side nav the person chose on a tablet-width window", () => {
    (globalThis as { window?: { innerWidth: number } }).window = { innerWidth: 834 };
    writeSidenavExpanded(true);
    assert.equal(readSidenavExpanded(), true);
  });

  it("keeps the side nav collapsed once the person collapses it", () => {
    writeSidenavExpanded(false);
    assert.equal(readSidenavExpanded(), false);
  });

  it("round-trips the side nav expanded state", () => {
    writeSidenavExpanded(true);
    assert.equal(readSidenavExpanded(), true);
    writeSidenavExpanded(false);
    assert.equal(readSidenavExpanded(), false);
  });

  it("ignores unrecognised side nav values", () => {
    storage.set("relay-web.sidenavExpanded", "yes");
    assert.equal(readSidenavExpanded(), true);
  });

  it("defaults the thread list to hidden beside the space panel", () => {
    assert.equal(readThreadListBesideSpace(), false);
  });

  it("round-trips the thread list beside the space panel", () => {
    writeThreadListBesideSpace(true);
    assert.equal(readThreadListBesideSpace(), true);
    writeThreadListBesideSpace(false);
    assert.equal(readThreadListBesideSpace(), false);
  });

  it("round-trips panel widths and rejects junk", () => {
    writeSidenavWidth(260);
    assert.equal(readSidenavWidth(), 260);
    storage.set("relay-web.threadListWidth", "wide");
    assert.equal(readThreadListWidth(), null);
    storage.set("relay-web.threadSpaceWidth", "-4");
    assert.equal(readThreadSpaceWidth(), null);
  });

  it("remembers drawer widths per role and rejects junk", () => {
    assert.equal(readDrawerWidth("wide"), null);
    writeDrawerWidth("wide", 1200);
    assert.equal(readDrawerWidth("wide"), 1200);
    assert.equal(readDrawerWidth("form"), null);
    storage.set("relay-web.drawerWidth.wide", "wide");
    assert.equal(readDrawerWidth("wide"), null);
  });

  it("falls back to defaults when storage throws", () => {
    installStorage({
      getItem: () => { throw new Error("SecurityError"); },
      setItem: () => { throw new Error("QuotaExceededError"); },
    });
    assert.equal(readSidenavExpanded(), true);
    assert.equal(readSidenavWidth(), null);
    assert.equal(readThreadListBesideSpace(), false);
    assert.doesNotThrow(() => writeSidenavExpanded(true));
    assert.doesNotThrow(() => writeThreadListBesideSpace(true));
    assert.doesNotThrow(() => writeSidenavWidth(200));
  });

  it("is inert off the DOM", () => {
    delete (globalThis as { window?: Window }).window;
    assert.equal(readSidenavExpanded(), true);
    assert.doesNotThrow(() => writeSidenavExpanded(true));
    assert.equal(storage.size, 0);
  });
});
