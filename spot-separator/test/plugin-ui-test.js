/* Loads uxp-plugin/index.html in Chromium with a mocked Photoshop API and drives the panel.
 * Run: node test/plugin-ui-test.js   (needs Playwright + Chromium) */
"use strict";
const path = require("path");
const { chromium } = require("playwright");
(async () => {
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: 340, height: 1400 } });
  const errs = [];
  p.on("pageerror", (e) => errs.push(e.message));
  const fs = require("fs");
  const fixtures = ["test-lab.acb", "ase-utils-test.ase"].map((name) => ({ name, b64: fs.readFileSync(path.join(__dirname, "fixtures", name)).toString("base64") }));
  await p.addInitScript((f) => { window.__fixtures = f; }, fixtures);
  await p.addInitScript({ path: path.join(__dirname, "uxp-mock.js") });
  await p.goto("file://" + path.join(__dirname, "..", "uxp-plugin", "index.html"));
  const idle = () => p.waitForFunction(() => !document.getElementById("create").disabled, null, { timeout: 120000 });
  await p.click("#analyze"); await idle();
  await p.fill("#palCount", "3");
  await p.click("#suggest"); await idle();
  console.log("palette:", await p.$$eval("#palette .hex", (es) => es.map((e) => e.value).join(" ")));
  // swatch library: load files, filter, click a tile, color picker, foreground, snapping
  await p.click("#loadSwatches"); await idle();
  console.log("library:", await p.textContent("#libInfo"));
  await p.fill("#libFilter", "TEST 185");
  console.log("filtered tiles:", await p.$$eval("#libGrid .tile", (t) => t.map((e) => e.title).join(", ")));
  await p.click("#libGrid .tile");
  await p.click("#pickInk"); await idle();
  await p.click("#fgInk"); await idle();
  const pal = () => p.$$eval("#palette .ink", (rows) => rows.map((r) => r.querySelector(".name").value + " " + r.querySelector(".hex").value).join(" | "));
  console.log("palette after adding:", await pal());
  await p.selectOption("#snapTo", "swatches");
  await p.click("#snapNow"); await idle();
  console.log("palette after snap:", await pal());
  const labs = await p.evaluate(() => JSON.stringify(window.__lastPaletteLab || null));
  // reload: library should persist in localStorage
  await p.reload(); await idle();
  console.log("after reload:", await p.textContent("#libInfo"));
  await p.click("#analyze"); await idle();
  await p.fill("#palCount", "3");
  await p.click("#suggest"); await idle();
  console.log("suggested + snapped to swatches:", await pal());
  for (const m of ["index", "softmask", "layers", "unmix"]) {
    await p.selectOption("#sepMethod", m);
    await p.click("#preview"); await idle();
    console.log(m.padEnd(9), await p.textContent("#stats"));
  }
  await p.check("#underbase");
  await p.evaluate(() => (window.__calls.length = 0));
  await p.click("#create"); await idle();
  console.log("status:", await p.textContent("#status"));
  const calls = await p.evaluate(() => window.__calls);
  for (const [k, v] of calls) console.log("  ", k, JSON.stringify(v).slice(0, 160));
  await p.screenshot({ path: process.argv[2] || "plugin-panel.png", fullPage: true });
  console.log("page errors:", errs);
  await b.close();
  process.exit(errs.length ? 1 : 0);
})();
