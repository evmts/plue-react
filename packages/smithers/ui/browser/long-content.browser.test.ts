/** Names with no place to break stay inside the shared primitives, and keyboard focus stays visible, in Chromium. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { build } from "esbuild";
import { join } from "node:path";
import { type Browser, type BrowserContextOptions, chromium, type Page } from "playwright";

const origin = "http://long-content.test";
let browser: Browser;
let host: string;

beforeAll(async () => {
  const result = await build({
    entryPoints: [join(import.meta.dir, "fixtures/long-content.tsx")],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2022",
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "silent",
  });
  host = result.outputFiles[0]!.text;
  browser = await chromium.launch({ headless: true });
}, 60_000);

afterAll(async () => { await browser?.close(); });

async function open(width: number, search = "", options: BrowserContextOptions = {}): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height: 844 }, reducedMotion: "reduce", ...options });
  await page.route("**/*", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/host.js") return route.fulfill({ contentType: "text/javascript", body: host });
    return route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="app"></div><script src="/host.js"></script>' });
  });
  await page.goto(`${origin}/${search}`);
  await page.getByText("No projects").waitFor();
  return page;
}

test.each([320, 390, 768, 1440])("at %ipx nothing leaves the page or its card", async (width) => {
  const page = await open(width);
  try {
    const layout = await page.evaluate(() => {
      const root = document.documentElement;
      // Text can leave a box that itself fits, so measure the text and not only the boxes.
      const spills = [".sui-card", ".sui-alert", ".sui-empty", ".sui-section-header", ".sui-vault-outline", ".sui-needs-you"]
        .filter((selector) => {
          const box = document.querySelector(selector)!;
          const text = document.createRange();
          text.selectNodeContents(box);
          const right = box.getBoundingClientRect().right;
          return [...text.getClientRects()].some((rect) => rect.right > right + 1);
        });
      return { overflow: root.scrollWidth - root.clientWidth, spills };
    });
    expect(layout).toEqual({ overflow: 0, spills: [] });
  } finally { await page.close(); }
});

test("a dialog on a phone keeps its actions and Close inside its own edges", async () => {
  const page = await open(320, "?dialog");
  try {
    const dialog = page.getByRole("dialog");
    const box = (await dialog.boundingBox())!;
    expect(await dialog.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
    for (const name of ["Save", "Close"]) {
      const button = (await dialog.getByRole("button", { name }).boundingBox())!;
      expect(button.x + button.width).toBeLessThanOrEqual(box.x + box.width);
      expect(button.height).toBeGreaterThanOrEqual(32);
    }
  } finally { await page.close(); }
});

test("expanded run details leave the Status column on a phone's screen", async () => {
  const page = await open(390);
  try {
    const status = (await page.getByRole("columnheader", { name: "Status" }).boundingBox())!;
    expect(status.x + status.width).toBeLessThanOrEqual(390);
  } finally { await page.close(); }
});

test("a completed step keeps its own color inside a failed job", async () => {
  const page = await open(768);
  try {
    const colors = await page.evaluate(() => ["ok", "bad"].map((step) =>
      getComputedStyle(document.querySelector(`[data-step="${step}"] .sui-run-details-glyph`)!).color));
    expect(colors[0]).not.toBe(colors[1]);
  } finally { await page.close(); }
});

test("options past the edge of a segmented control scroll into view on focus", async () => {
  const page = await open(320);
  try {
    const group = page.getByRole("radiogroup", { name: "Scope" });
    const last = group.getByRole("radio").last();
    await last.focus();
    const [outer, inner] = [(await group.boundingBox())!, (await last.boundingBox())!];
    expect(inner.x + inner.width).toBeLessThanOrEqual(outer.x + outer.width + 1);
  } finally { await page.close(); }
});

test.each(["none", "active"] as const)("every Tab stop draws an outline with forced colors %s", async (forcedColors) => {
  const page = await open(390, "", { forcedColors });
  try {
    let stops = 0;
    for (; stops < 40; stops++) {
      await page.keyboard.press("Tab");
      const focused = await page.evaluate(() => {
        const node = document.activeElement;
        if (node === null || node === document.body) return null;
        const { outlineStyle, outlineWidth } = getComputedStyle(node);
        return { name: node.className || node.tagName, outline: `${outlineWidth} ${outlineStyle}` };
      });
      if (focused === null) break;
      expect(focused).toEqual({ name: focused.name, outline: "2px solid" });
    }
    expect(stops).toBeGreaterThan(8);
    expect(stops).toBeLessThan(40);
  } finally { await page.close(); }
});
