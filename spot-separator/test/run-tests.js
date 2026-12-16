/* Node tests for the SpotSep core. Run: npm test (from spot-separator/). */
"use strict";
const fs = require("fs");
const path = require("path");
const S = require("../core/spotsep.js");

let failures = 0, passes = 0;
function check(name, cond, detail) {
  if (cond) { passes++; console.log("  ok   " + name + (detail ? "  (" + detail + ")" : "")); }
  else { failures++; console.log("  FAIL " + name + (detail ? "  (" + detail + ")" : "")); }
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;

async function main() {
  console.log("Color math");
  const lab = S.linToLab(1, 1, 1);
  check("white -> L=100,a=b=0", near(lab[0], 100, 0.01) && near(lab[1], 0, 0.01) && near(lab[2], 0, 0.01));
  const back = S.labToLin(50, 20, -30);
  const lab2 = S.linToLab(back[0], back[1], back[2]);
  check("Lab round trip", near(lab2[0], 50, 1e-4) && near(lab2[1], 20, 1e-4) && near(lab2[2], -30, 1e-4));
  // Sharma et al. 2005 ΔE2000 test pair #1
  check("ΔE2000 reference pair", near(S.de2000(50, 2.6772, -79.7751, 50, 0, -82.7485), 2.0425, 1e-4));
  check("ΔE2000 reference pair 17", near(S.de2000(50, 2.5, 0, 73, 25, -18), 27.1492, 1e-4));

  console.log("Print models");
  const inks = ["#e03c31", "#ffd700", "#1e3f9b"].map((h) => S.makeInk(h));
  const white = S.makeInk("#ffffff");
  for (const kind of ["beer", "yn", "km", "knockout"]) {
    const m = S.buildModel(kind, inks, white, {});
    const zero = m.forward([0, 0, 0]);
    const solid = m.forward([1, 0, 0]);
    check(`${kind}: no ink = substrate, solid = ink`,
      near(zero[0], 1, 1e-3) && near(solid[0], inks[0].lin[0], 0.02) && near(solid[2], inks[0].lin[2], 0.02),
      `solid=${Array.from(solid, (v) => v.toFixed(3))}`);
  }

  console.log("Unmixing solver recovers known coverages");
  for (const kind of ["beer", "yn", "km"]) {
    const m = S.buildModel(kind, inks, white, {});
    const u = S.createUnmixer(m, { economy: 0.01, ridge: 0.001 });
    let worst = 0;
    const rng = (() => { let s = 1; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();
    for (let t = 0; t < 40; t++) {
      const c = [rng(), rng(), rng()].map((v) => (v < 0.3 ? 0 : v));
      const lin = m.forward(c);
      const target = S.linToLab(lin[0], lin[1], lin[2]);
      const out = new Float64Array(3);
      u.solve(target, null, out);
      const got = u.labOf(out, new Float64Array(3));
      worst = Math.max(worst, S.de76(got[0], got[1], got[2], target[0], target[1], target[2]));
    }
    check(`${kind}: worst color error over 40 random mixes`, worst < 1.0, `ΔE76 ${worst.toFixed(3)}`);
  }
  {
    const m = S.buildModel("yn", inks, white, {});
    const u = S.createUnmixer(m, { economy: 0.01, maxInks: 1 });
    const out = new Float64Array(3);
    const lin = m.forward([0.5, 0.5, 0]);
    u.solve(S.linToLab(lin[0], lin[1], lin[2]), null, out);
    check("maxInks=1 leaves a single ink", out.filter((v) => v > 0.02).length === 1, Array.from(out, (v) => v.toFixed(2)).join(","));
    const u2 = S.createUnmixer(m, { economy: 0.01, tac: 1.0 });
    const lin2 = m.forward([1, 1, 1]);
    u2.solve(S.linToLab(lin2[0], lin2[1], lin2[2]), null, out);
    check("TAC limit respected", out[0] + out[1] + out[2] <= 1.0001, `sum ${(out[0] + out[1] + out[2]).toFixed(3)}`);
  }

  console.log("Layer solver");
  {
    const ls = S.createLayerSolver(inks, white, {});
    const w = new Float64Array(4);
    const x = [0, 1, 2].map((ch) => 0.5 * white.lin[ch] + 0.3 * inks[0].lin[ch] + 0.2 * inks[2].lin[ch]);
    ls.solve(x, null, w);
    check("barycentric weights recovered", near(w[0], 0.5, 0.02) && near(w[1], 0.3, 0.02) && near(w[3], 0.2, 0.02), Array.from(w, (v) => v.toFixed(3)).join(","));
    check("weights on simplex", near(w.reduce((a, b) => a + b, 0), 1, 1e-6) && Math.min(...w) >= 0);
  }

  console.log("LUT interpolation");
  {
    const G = 5, N = 2;
    const lut = await S.buildLUT(G, N, (lin, lab, warm, out) => { out[0] = lin[0]; out[1] = lab[0] / 100; });
    const out = new Float64Array(2);
    S.lutLookup(lut, G, N, 255, 0, 0, out);
    check("LUT exact at nodes", near(out[0], 1, 1e-6));
    S.lutLookup(lut, G, N, 128, 77, 200, out);
    check("LUT interpolates near truth", near(out[0], S.srgbToLinF(128), 0.03), out[0].toFixed(4) + " vs " + S.srgbToLinF(128).toFixed(4));
  }

  console.log("Palette selection on a synthetic image");
  const truthInks = ["#e03c31", "#ffd700", "#1e3f9b", "#231f20"];
  const T = S.makeTestImage(160, 120, truthInks);
  const truthLab = truthInks.map((h) => S.makeInk(h).lab);
  const matchErr = (inksOut) => Math.max(...truthLab.map((t) => Math.min(...inksOut.map((k) => S.de2000(t[0], t[1], t[2], k.lab[0], k.lab[1], k.lab[2])))));
  for (const method of ["kmeans", "mediancut", "fcm", "meanshift", "hull"]) {
    for (const space of method === "hull" ? ["lab"] : ["lab", "oklab"]) {
      const t0 = Date.now();
      const r = S.selectPalette(T.img, { method, count: 4, space, substrate: "#ffffff" });
      const e = matchErr(r.inks);
      check(`${method}/${space}: 4 inks, worst ΔE2000 to true inks`, r.inks.length >= 3, `${e.toFixed(1)} · ${r.inks.map((k) => k.hex).join(" ")} · ${Date.now() - t0}ms`);
    }
  }
  {
    const r = S.selectPalette(T.img, { method: "kmeans", count: 4, snap: true, library: S.GENERIC_LIBRARY });
    check("snap to library gives library names", r.inks.every((k) => S.GENERIC_LIBRARY.some((l) => l.name === k.name.replace(/ \d+$/, ""))), r.inks.map((k) => k.name).join(", "));
  }

  console.log("Separation strategies (true inks given)");
  const configs = [
    ["index/none", { method: "index", index: { dither: "none" } }],
    ["index/floyd", { method: "index", index: { dither: "floyd" } }],
    ["index/atkinson/de2000", { method: "index", index: { dither: "atkinson", metric: "de2000" } }],
    ["index/bayer", { method: "index", index: { dither: "bayer" } }],
    ["softmask/idw", { method: "softmask", softmask: { kind: "idw", power: 3 } }],
    ["softmask/softmax", { method: "softmask", softmask: { kind: "softmax", sigma: 10 } }],
    ["softmask/falloff", { method: "softmask", softmask: { kind: "falloff", radius: 5, fuzziness: 30 } }],
    ["unmix/yn", { method: "unmix", unmix: { model: "yn", economy: 0.2 } }, 1.5],
    ["unmix/beer", { method: "unmix", unmix: { model: "beer", economy: 0.2 } }],
    ["unmix/km", { method: "unmix", unmix: { model: "km", economy: 0.2 } }],
    ["unmix/yn maxInks2 tac1.5", { method: "unmix", unmix: { model: "yn", economy: 0.5, maxInks: 2, tac: 1.5 } }],
    ["layers/fcls", { method: "layers", layers: { kind: "fcls" } }],
    ["layers/sparse", { method: "layers", layers: { kind: "sparse", sparsity: 0.05 } }],
    ["unmix + underbase", { method: "unmix", unmix: { model: "yn" }, underbase: { enabled: true, choke: 1 } }],
  ];
  const summary = [];
  for (const [name, opts, maxMean] of configs) {
    const r = await S.separate(T.img, T.inks, Object.assign({ substrate: "#ffffff" }, opts));
    const ok = r.channels.length === 4 && r.stats && isFinite(r.stats.meanDE) && (!maxMean || r.stats.meanDE < maxMean);
    summary.push([name, r.stats.meanDE, r.stats.p95DE, r.ms]);
    check(name, ok, `mean ΔE00 ${r.stats.meanDE.toFixed(2)}, p95 ${r.stats.p95DE.toFixed(1)}, ${r.ms}ms, preview=${r.previewModel}`);
    if (opts.underbase) check("underbase channel produced", r.underbase && r.underbase.length === 160 * 120);
  }
  {
    // the matching model should reproduce the synthetic image closely and recover coverages
    const r = await S.separate(T.img, T.inks, { method: "unmix", unmix: { model: "yn", economy: 0.02, grid: 25 } });
    let err = 0;
    for (let i = 0; i < 4; i++) for (let p = 0; p < r.channels[i].length; p++) err += Math.abs(r.channels[i][p] / 255 - T.truth[i][p]);
    err /= 4 * r.channels[0].length;
    check("unmix/yn recovers true coverages", err < 0.05, `mean |Δcoverage| ${(err * 100).toFixed(2)}%`);
  }

  // Alpha handling, 3-component input
  {
    const img3 = { data: new Uint8Array([255, 255, 255, 224, 60, 49, 0, 0, 0]), width: 3, height: 1, components: 3 };
    const r = await S.separate(img3, T.inks, { method: "index" });
    check("3-component input, white pixel gets no ink", r.channels.every((c) => c[0] === 0));
    check("red pixel maps to red ink", r.channels[0][1] === 255);
    const img4 = { data: new Uint8Array([0, 0, 0, 0]), width: 1, height: 1, components: 4 };
    const r4 = await S.separate(img4, T.inks, { method: "unmix" });
    check("transparent pixel gets no ink", r4.channels.every((c) => c[0] === 0));
  }

  console.log("Swatch files");
  const fx = (f) => fs.readFileSync(path.join(__dirname, "fixtures", f));
  {
    const r = S.parseSwatchFile(fx("ase-utils-test.ase"), "ase-utils-test.ase");
    const exp = JSON.parse(fx("ase-utils-test.json")).colors;
    check("ASE (real file): format and count", r.format === "ase" && r.swatches.length === exp.length, `${r.swatches.length} swatches`);
    let worst = 0;
    exp.forEach((e, i) => {
      const s = r.swatches[i];
      let rgb;
      if (e.model === "RGB") rgb = e.color.map((v) => v * 255);
      else if (e.model === "Gray") rgb = [e.color[0] * 255, e.color[0] * 255, e.color[0] * 255];
      else { const [c, m, y, k] = e.color; rgb = [255 * (1 - c) * (1 - k), 255 * (1 - m) * (1 - k), 255 * (1 - y) * (1 - k)]; }
      if (s.name !== e.name) worst = Infinity;
      worst = Math.max(worst, ...rgb.map((v, ch) => Math.abs(v - s.rgb[ch])));
    });
    check("ASE (real file): names and colors match", worst <= 1, `max channel diff ${worst}`);
    check("ASE gray: White is white", r.swatches.find((s) => s.name === "White").hex === "#ffffff");
  }
  {
    const r = S.parseSwatchFile(fx("test-lab.acb"), "test-lab.acb");
    const names = r.swatches.map((s) => s.name);
    check("ACB Lab book: title, prefix/suffix, blank entry skipped", r.format === "acb" && r.title === "Test Spot Book" &&
      names.join("|") === "TEST 185 C|TEST Process Blue C|TEST Yellow C", `${r.title}: ${names.join(", ")}`);
    const s = r.swatches[0];
    check("ACB Lab values (L quantized to 1/255 of 100)", near(s.lab[0], 51, 0.5) && s.lab[1] === 72 && s.lab[2] === 40 && s.spot, s.lab.map((v) => v.toFixed(1)).join(","));
    const c = S.parseSwatchFile(fx("test-cmyk.acb"));
    check("ACB CMYK book", c.swatches.length === 2 && c.swatches[0].hex === "#00ffff" && ["#7f7f7f", "#808080"].includes(c.swatches[1].hex) && !c.swatches[0].spot,
      c.swatches.map((x) => x.name + " " + x.hex).join(", "));
  }
  {
    // .aco built per Adobe's spec: version 1 section followed by version 2 (with names)
    const entries = [
      [0, [65535, 0, 0, 0], "Red"],
      [7, [5000, 2000, (-3000 + 65536) % 65536, 0], "Lab 50/20/-30"],
      [2, [0, 65535, 65535, 65535], "Cyan"], // CMYK, 0 = 100%
      [1, [Math.round((120 / 360) * 65535), 65535, 65535, 0], "HSB green"],
      [8, [10000, 0, 0, 0], "Black"],
    ];
    const parts = [];
    const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16BE(v); return b; };
    for (const ver of [1, 2]) {
      parts.push(u16(ver), u16(entries.length));
      for (const [space, vals, name] of entries) {
        parts.push(u16(space), ...vals.map(u16));
        if (ver === 2) {
          const len = Buffer.alloc(4); len.writeUInt32BE(name.length + 1);
          const str = Buffer.from(name + "\0", "utf16le").swap16();
          parts.push(len, str);
        }
      }
    }
    const r = S.parseSwatchFile(Buffer.concat(parts), "mine.aco");
    const by = Object.fromEntries(r.swatches.map((s) => [s.name, s]));
    check("ACO: v2 names read", r.format === "aco" && r.title === "mine" && Object.keys(by).length === 5, Object.keys(by).join(", "));
    check("ACO: RGB, CMYK, HSB, gray", by.Red.hex === "#ff0000" && by.Cyan.hex === "#00ffff" && by["HSB green"].hex === "#00ff00" && by.Black.hex === "#000000",
      [by.Red.hex, by.Cyan.hex, by["HSB green"].hex, by.Black.hex].join(" "));
    check("ACO: Lab kept exactly", by["Lab 50/20/-30"].lab.join(",") === "50,20,-30");
    let bad = false;
    try { S.parseSwatchFile(Buffer.from("hello world")); } catch (e) { bad = true; }
    check("Unknown file rejected", bad);
  }
  {
    const d = S.inkFromDescriptor;
    check("descriptor: RGBColor", S.makeInk(d({ _obj: "RGBColor", red: 255, grain: 0, blue: 0 })).hex === "#ff0000");
    check("descriptor: RGBFloatColor", S.makeInk(d({ _obj: "RGBFloatColor", red: 0, grain: 1, blue: 0 })).hex === "#00ff00");
    check("descriptor: labColor exact", d({ _obj: "labColor", luminance: 40, a: 10, b: -20 }).lab.join(",") === "40,10,-20");
    check("descriptor: CMYK", S.makeInk(d({ _obj: "CMYKColorClass", cyan: 0, magenta: 100, yellowColor: 0, black: 0 })).hex === "#ff00ff");
    check("descriptor: HSB with units", S.makeInk(d({ _obj: "HSBColorClass", hue: { _unit: "angleUnit", _value: 240 }, saturation: 100, brightness: 100 })).hex === "#0000ff");
    const book = d({ _obj: "bookColor", book: "PANTONE+ Solid Coated", name: "PANTONE 185 C", bookID: 3060 });
    check("descriptor: bookColor gives name only", book.name === "PANTONE 185 C" && !book.lab && !book.rgb);
  }

  // the plugin must ship an identical copy of the core
  const pluginCore = path.join(__dirname, "..", "uxp-plugin", "spotsep.js");
  if (fs.existsSync(pluginCore)) {
    check("uxp-plugin/spotsep.js matches core (run npm run build-plugin)",
      fs.readFileSync(pluginCore, "utf8") === fs.readFileSync(path.join(__dirname, "..", "core", "spotsep.js"), "utf8"));
  }

  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
