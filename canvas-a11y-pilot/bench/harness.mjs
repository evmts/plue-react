// Loopback server, browser session, pixel capture and decoding.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { CODE, MARKER } from "../src/paint.mjs";
import { ROW_H } from "../src/model.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const ROOT = new URL("../", import.meta.url);
const FILES = new Set(["model", "paint", "ledger", "semantic", "worker", "page"].map((name) => `/src/${name}.mjs`).concat("/src/page.html"));

export async function serve() {
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, "http://localhost").pathname;
    if (!FILES.has(path)) return void response.writeHead(404).end();
    response.writeHead(200, {
      "content-type": path.endsWith("html") ? "text/html" : "text/javascript",
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-embedder-policy": "require-corp",
    });
    response.end(await readFile(new URL(`.${path}`, ROOT)));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${server.address().port}/src/page.html`, close: () => server.close() };
}

export const launch = () => chromium.launch();
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

export async function open(browser, base, params) {
  const context = await browser.newContext({ viewport: { width: 1000, height: 712 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("request", (request) => {
    if (!request.url().startsWith("http://127.0.0.1:")) errors.push(`outside request ${request.url()}`);
  });
  await page.goto(`${base}?${new URLSearchParams(params)}`);
  await page.waitForSelector("html[data-ready=true]");
  const cdp = await context.newCDPSession(page);
  return { page, cdp, errors, close: () => context.close() };
}

/** Record presented frames. Every variant is timed from the same outside view. */
export async function record(cdp, quality = 40) {
  const frames = [];
  cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
    frames.push({ at: metadata.timestamp * 1000, data });
    cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality, everyNthFrame: 1 });
  return { frames, stop: () => cdp.send("Page.stopScreencast") };
}

/** Read the marker, and the row codes when asked, out of recorded pixels. */
export async function decode(browser, frames, { rows = false } = {}) {
  const page = await browser.newPage();
  const out = [];
  for (let i = 0; i < frames.length; i += 40) {
    const part = frames.slice(i, i + 40).map((f) => f.data);
    out.push(...await page.evaluate(async ({ part, MARKER, CODE, ROW_H, rows }) => {
      const canvas = new OffscreenCanvas(1000, 712);
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      const results = [];
      for (const data of part) {
        const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
        if (bitmap.width !== 1000 || bitmap.height !== 712) throw new Error(`frame is ${bitmap.width}x${bitmap.height}`);
        ctx.drawImage(bitmap, 0, 0);
        const strip = ctx.getImageData(1000 - MARKER.bits * MARKER.size, 45, MARKER.bits * MARKER.size, 1).data;
        let marker = 0;
        for (let bit = 0; bit < MARKER.bits; bit++) {
          const x = (MARKER.bits - 1 - bit) * MARKER.size + MARKER.size / 2;
          if (strip[x * 4] < 128) marker |= 1 << bit;
        }
        let codes = null;
        if (rows) {
          const column = ctx.getImageData(CODE.x, 40, CODE.bits * CODE.size, 672).data;
          codes = [];
          for (let y = ROW_H / 2; y < 672; y += ROW_H) {
            let serial = 0;
            for (let bit = 0; bit < CODE.bits; bit++) {
              if (column[(y * CODE.bits * CODE.size + bit * CODE.size + 2) * 4] < 128) serial |= 1 << bit;
            }
            codes.push(serial);
          }
        }
        results.push({ marker, codes });
      }
      return results;
    }, { part, MARKER, CODE, ROW_H, rows }));
  }
  await page.close();
  return frames.map((frame, i) => ({ at: frame.at, ...out[i] }));
}

export async function press(cdp, key) {
  const init = { key, code: `Key${key.toUpperCase()}`, text: key, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0) };
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...init });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...init, text: undefined });
}

export function click(cdp, x, y) {
  const init = { x, y, button: "left", clickCount: 1 };
  // Queue both without waiting, as an input device does.
  return Promise.all([
    cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", buttons: 1, ...init }),
    cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", buttons: 0, ...init }),
  ]);
}
