/* Spot Separator: Photoshop UXP panel. Uses the shared SpotSep core (spotsep.js). */
"use strict";

const ps = require("photoshop");
const { app, core, action, imaging, constants } = ps;
const S = window.SpotSep;
const $ = (id) => document.getElementById(id);

const PREVIEW_SIZE = 480;
const FULL_RES_WARN_MP = 60;
const state = { preview: null, palette: [], docId: null, library: null };
const LIBRARY_KEY = "spotsep.library.v1";

// ---------------------------------------------------------------- UI setup
function fill(sel, entries, value) {
  sel.innerHTML = "";
  for (const [v, label] of entries) {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = label;
    sel.appendChild(o);
  }
  if (value) sel.value = value;
}
fill($("palMethod"), Object.entries(S.PALETTE_METHODS), "kmeans");
fill($("sepMethod"), Object.entries(S.SEPARATION_METHODS).map(([k, v]) => [k, v.split(" (")[0]]), "unmix");
fill($("umModel"), Object.entries(S.MODELS).filter(([k]) => k !== "knockout").map(([k, v]) => [k, v.split(" (")[0]]), "yn");

function show(el, on) { el.style.display = on ? "" : "none"; }
function syncVisibility() {
  const pm = $("palMethod").value;
  document.querySelectorAll("[data-for]").forEach((el) => show(el, el.dataset.for === pm));
  const sm = $("sepMethod").value;
  document.querySelectorAll(".sub").forEach((el) => show(el, el.dataset.method === sm));
  document.querySelectorAll("[data-kind]").forEach((el) => {
    const sel = el.closest(".sub").dataset.method === "softmask" ? $("smKind") : $("lyKind");
    show(el, el.dataset.kind === sel.value);
  });
  document.querySelectorAll("[data-model]").forEach((el) => show(el, el.dataset.model === $("umModel").value));
  document.querySelectorAll("[data-grid]").forEach((el) => show(el, sm !== "index"));
}
document.querySelectorAll("select").forEach((s) => s.addEventListener("change", syncVisibility));
syncVisibility();

function substrateHex() {
  try { return S.makeInk($("substrate").value).hex; } catch (e) { return "#ffffff"; }
}
function syncSubstrate() { $("subSwatch").style.backgroundColor = substrateHex(); }
$("substrate").addEventListener("input", syncSubstrate);
syncSubstrate();

function status(msg) { $("status").textContent = msg; }
function progress(f) { $("barFill").style.width = Math.round(Math.max(0, Math.min(1, f)) * 100) + "%"; }

// ---------------------------------------------------------------- Photoshop I/O

/** Read the active document's composite as 8-bit sRGB, optionally downsampled. */
async function readPixels(maxSize) {
  const doc = app.activeDocument;
  if (!doc) throw new Error("Open a document first.");
  const W = Math.round(doc.width), H = Math.round(doc.height);
  const opts = {
    documentID: doc.id,
    componentSize: 8,
    applyAlpha: false,
    colorSpace: "RGB",
    colorProfile: "sRGB IEC61966-2.1",
  };
  if (maxSize && Math.max(W, H) > maxSize) {
    const s = maxSize / Math.max(W, H);
    opts.targetSize = { width: Math.max(1, Math.round(W * s)), height: Math.max(1, Math.round(H * s)) };
  }
  const res = await imaging.getPixels(opts);
  const imageData = res.imageData;
  try {
    const data = await imageData.getData({ chunky: true });
    return { data, width: imageData.width, height: imageData.height, components: imageData.components, doc };
  } finally {
    imageData.dispose();
  }
}

/** Show an RGBA/RGB buffer in an <img> via Photoshop's JPEG encoder. */
async function showImage(imgEl, rgba, W, H, comps) {
  let rgb = rgba;
  if (comps === 4) {
    rgb = new Uint8Array(W * H * 3);
    for (let p = 0, q = 0; p < W * H; p++) { rgb[q++] = rgba[p * 4]; rgb[q++] = rgba[p * 4 + 1]; rgb[q++] = rgba[p * 4 + 2]; }
  }
  const imageData = await imaging.createImageDataFromBuffer(rgb, {
    width: W, height: H, components: 3, chunky: true, colorSpace: "RGB", colorProfile: "sRGB IEC61966-2.1",
  });
  try {
    const b64 = await imaging.encodeImageData({ imageData, base64: true });
    imgEl.src = "data:image/jpeg;base64," + b64;
  } finally {
    imageData.dispose();
  }
}

const bp = (descs) => action.batchPlay(descs, {});
const deselect = () => bp([{ _obj: "set", _target: [{ _ref: "channel", _property: "selection" }], to: { _enum: "ordinal", _value: "none" } }]);

/** Create one spot channel and fill it with a coverage map (Uint8, 255 = solid ink). */
async function addSpotChannel(docId, name, lab, coverage, W, H, solidity) {
  await deselect();
  await bp([{
    _obj: "make",
    new: {
      _obj: "spotColorChannel",
      name,
      color: { _obj: "labColor", luminance: lab[0], a: lab[1], b: lab[2] },
      opacity: solidity,
    },
  }]);
  // coverage -> selection -> fill the (now active) spot channel with full ink;
  // partially selected pixels receive proportional ink.
  let any = false;
  for (let i = 0; i < coverage.length; i++) if (coverage[i]) { any = true; break; }
  if (!any) return;
  const imageData = await imaging.createImageDataFromBuffer(coverage, {
    width: W, height: H, components: 1, chunky: true, colorSpace: "Grayscale",
  });
  try {
    await imaging.putSelection({ documentID: docId, imageData });
  } finally {
    imageData.dispose();
  }
  await bp([{
    _obj: "fill",
    using: { _enum: "fillContents", _value: "black" },
    opacity: { _unit: "percentUnit", _value: 100 },
    mode: { _enum: "blendMode", _value: "normal" },
  }]);
  await deselect();
}

// ---------------------------------------------------------------- palette UI
function renderPalette() {
  const box = $("palette");
  box.innerHTML = "";
  state.palette.forEach((ink, i) => {
    const row = document.createElement("div");
    row.className = "ink";
    const sw = document.createElement("div");
    sw.className = "swatch";
    sw.style.backgroundColor = ink.hex;
    sw.title = "Change with the Color Picker";
    sw.addEventListener("click", () => guarded(async () => {
      const picked = await pickColor(ink.hex);
      if (picked) { state.palette[i] = Object.assign(picked, { share: null }); renderPalette(); }
    }));
    const hex = document.createElement("input");
    hex.type = "text"; hex.className = "hex"; hex.value = ink.hex;
    hex.addEventListener("input", () => {
      try {
        ink.hex = S.makeInk(hex.value).hex;
        delete ink.lab; // typed hex replaces any exact Lab value
        sw.style.backgroundColor = ink.hex; ink.share = null;
      } catch (e) { /* typing */ }
    });
    const name = document.createElement("input");
    name.type = "text"; name.className = "name"; name.value = ink.name;
    name.addEventListener("input", () => (ink.name = name.value));
    const share = document.createElement("span");
    share.className = "share";
    share.textContent = ink.share != null ? (ink.share * 100).toFixed(0) + "%" : "";
    const del = document.createElement("button");
    del.className = "del"; del.textContent = "×";
    del.addEventListener("click", () => { state.palette.splice(i, 1); renderPalette(); });
    [sw, hex, name, share, del].forEach((el) => row.appendChild(el));
    box.appendChild(row);
  });
}

/** Palette entry from an ink: keeps the exact Lab (used for the spot channel color). */
function entry(ink, share) {
  const k = S.makeInk(ink);
  return { name: k.name, hex: k.hex, lab: k.lab, share: share == null ? k.share : share };
}

/** If a color matches a loaded swatch (by name, or almost exactly by color), use that swatch. */
function resolveSwatch(spec) {
  const lib = state.library && state.library.swatches;
  if (!lib || !lib.length) return spec;
  if (spec.name) {
    const n = spec.name.trim().toLowerCase();
    const hit = lib.find((s) => s.name.trim().toLowerCase() === n);
    if (hit) return { name: hit.name, lab: hit.lab };
  }
  if (spec.lab || spec.rgb || spec.hex) {
    const k = S.makeInk(spec);
    let best = null, bd = 1.0;
    for (const s of lib) {
      const d = S.de2000(k.lab[0], k.lab[1], k.lab[2], s.lab[0], s.lab[1], s.lab[2]);
      if (d < bd) { bd = d; best = s; }
    }
    if (best) return { name: best.name, lab: best.lab };
  }
  return spec;
}

/** Open Photoshop's Color Picker (with its Color Libraries button). Returns a palette entry or null. */
async function pickColor(initialHex) {
  const rgb = S.hexToRgb(initialHex || "#808080");
  let res;
  await core.executeAsModal(async () => {
    res = await action.batchPlay([{
      _obj: "showColorPicker",
      _target: { _ref: "application" },
      context: "General Picker",
      color: { _obj: "RGBColor", red: rgb[0], grain: rgb[1], blue: rgb[2] },
    }], {});
  }, { commandName: "Pick spot color" });
  const r = res && res[0];
  if (!r || r._obj === "error") throw new Error("The Color Picker could not be opened" + (r && r.message ? ": " + r.message : ".") + " Use Foreground instead.");
  if (r.value === false) return null; // cancelled
  let spec = S.inkFromDescriptor(r.color) || {};
  const fromFloat = r.RGBFloatColor ? S.inkFromDescriptor(Object.assign({ _obj: "RGBFloatColor" }, r.RGBFloatColor)) : null;
  if (!spec.lab && !spec.rgb && fromFloat) spec = Object.assign({}, fromFloat, spec.name ? { name: spec.name } : {});
  if (!spec.lab && !spec.rgb) throw new Error("The Color Picker returned no color.");
  return entry(resolveSwatch(spec));
}

/** The current foreground color (e.g. after clicking a swatch in the Swatches panel). */
async function foregroundEntry() {
  const fg = app.foregroundColor;
  let spec = null;
  try { spec = { lab: [fg.lab.l, fg.lab.a, fg.lab.b] }; } catch (e) { /* fall through */ }
  if (!spec) spec = { hex: "#" + fg.rgb.hexValue };
  try {
    // Book colors (Pantone etc.) report their name in the descriptor.
    const r = await action.batchPlay([{
      _obj: "get",
      _target: [{ _property: "foregroundColor" }, { _ref: "application", _enum: "ordinal", _value: "targetEnum" }],
    }], {});
    const d = S.inkFromDescriptor(r && r[0] && r[0].foregroundColor);
    if (d && d.name) spec.name = d.name;
  } catch (e) { /* name is optional */ }
  return entry(resolveSwatch(spec));
}

$("pickInk").addEventListener("click", () => guarded(async () => {
  const last = state.palette[state.palette.length - 1];
  const e = await pickColor(last ? last.hex : "#808080");
  if (e) addEntry(e);
}));
$("fgInk").addEventListener("click", () => guarded(async () => {
  addEntry(await foregroundEntry());
}));

/** Add a palette entry unless the same swatch is already there. */
function addEntry(e) {
  const dup = state.palette.find((p) => p.name === e.name && S.makeInk(p).hex === e.hex);
  if (dup) { status(e.name + " is already in the palette."); return false; }
  state.palette.push(e);
  renderPalette();
  status("Added " + e.name + ".");
  return true;
}

// ---------------------------------------------------------------- swatch library
function snapLibrary() {
  const mode = $("snapTo").value;
  if (mode === "generic") return S.GENERIC_LIBRARY;
  if (mode === "swatches") {
    if (!state.library || !state.library.swatches.length) throw new Error("Load a swatch file first, or choose another Snap to option.");
    return state.library.swatches;
  }
  return null;
}

function setLibrary(lib, persist) {
  state.library = lib;
  if (persist) {
    try {
      if (lib) localStorage.setItem(LIBRARY_KEY, JSON.stringify({ title: lib.title, swatches: lib.swatches.map((s) => ({ n: s.name, l: s.lab.map((v) => +v.toFixed(3)) })) }));
      else localStorage.removeItem(LIBRARY_KEY);
    } catch (e) { console.warn("Could not save the swatch library", e); }
  }
  renderLibrary();
}
function restoreLibrary() {
  try {
    const j = JSON.parse(localStorage.getItem(LIBRARY_KEY) || "null");
    if (j && j.swatches) {
      setLibrary({ title: j.title, swatches: j.swatches.map((s) => S.makeInk({ name: s.n, lab: s.l })) }, false);
      $("snapTo").value = "swatches";
    }
  } catch (e) { /* ignore */ }
  renderLibrary();
}

const MAX_TILES = 300;
function renderLibrary() {
  const lib = state.library;
  const grid = $("libGrid");
  grid.innerHTML = "";
  show($("libFilterRow"), !!lib);
  if (!lib) {
    $("libInfo").textContent = "Load .aco or .ase files exported from the Swatches panel, or .acb color books.";
    return;
  }
  const q = $("libFilter").value.trim().toLowerCase();
  const hits = q ? lib.swatches.filter((s) => s.name.toLowerCase().includes(q)) : lib.swatches;
  $("libInfo").textContent = `${lib.title}: ${lib.swatches.length} swatches` +
    (hits.length > MAX_TILES ? `, showing ${MAX_TILES} of ${hits.length}; type to filter` : q ? `, ${hits.length} match` : "") + ". Click one to add it.";
  for (const s of hits.slice(0, MAX_TILES)) {
    const t = document.createElement("div");
    t.className = "tile";
    t.style.backgroundColor = s.hex;
    t.title = s.name;
    t.addEventListener("mouseenter", () => ($("libHover").textContent = `${s.name}  L ${s.lab[0].toFixed(1)} a ${s.lab[1].toFixed(1)} b ${s.lab[2].toFixed(1)}`));
    t.addEventListener("click", () => addEntry(entry({ name: s.name, lab: s.lab })));
    grid.appendChild(t);
  }
}
$("libFilter").addEventListener("input", renderLibrary);

$("loadSwatches").addEventListener("click", () => guarded(async () => {
  const uxp = require("uxp");
  const picked = await uxp.storage.localFileSystem.getFileForOpening({ types: ["aco", "ase", "acb"], allowMultiple: true });
  const files = !picked ? [] : Array.isArray(picked) ? picked : [picked];
  if (!files.length) return;
  const titles = [], swatches = [];
  for (const f of files) {
    const buf = await f.read({ format: uxp.storage.formats.binary });
    const lib = S.parseSwatchFile(buf, f.name);
    titles.push(lib.title);
    swatches.push(...lib.swatches);
  }
  setLibrary({ title: titles.join(" + "), swatches }, true);
  if ($("snapTo").value === "none") $("snapTo").value = "swatches";
  status(`Loaded ${swatches.length} swatches.`);
}));
$("clearSwatches").addEventListener("click", () => { setLibrary(null, true); });

$("snapNow").addEventListener("click", () => guarded(async () => {
  const lib = snapLibrary();
  if (!lib) throw new Error("Choose what to snap to first.");
  if (!state.palette.length) throw new Error("The palette is empty.");
  const snapped = S.snapToLibrary(state.palette.map((e) => S.makeInk(e)), lib.map((s) => S.makeInk(s)));
  state.palette = snapped.map((k, i) => entry(k, state.palette[i].share));
  renderPalette();
  status("Snapped each ink to the nearest unused swatch.");
}));

function paletteOptions() {
  return {
    method: $("palMethod").value, count: +$("palCount").value, space: $("palSpace").value,
    substrate: substrateHex(), bandwidth: +$("palBandwidth").value, tightness: +$("palTight").value,
    snap: !!snapLibrary(), library: snapLibrary() || [],
  };
}
function sepOptions(composite) {
  const grid = +$("grid").value;
  return {
    method: $("sepMethod").value,
    substrate: substrateHex(),
    index: { metric: $("idxMetric").value, dither: $("idxDither").value },
    softmask: {
      kind: $("smKind").value, metric: $("smMetric").value, power: +$("smPower").value, sigma: +$("smSigma").value,
      radius: +$("smRadius").value, fuzziness: +$("smFuzz").value, normalize: $("smNorm").checked, grid: Math.max(grid, 25),
    },
    unmix: { model: $("umModel").value, ynN: +$("umN").value, economy: +$("umEconomy").value, maxInks: +$("umMaxInks").value, tac: +$("umTac").value / 100, grid },
    layers: { kind: $("lyKind").value, sparsity: +$("lySparsity").value, grid },
    minDot: +$("minDot").value / 100,
    underbase: { enabled: $("underbase").checked, choke: +$("choke").value },
    composite,
  };
}

// ---------------------------------------------------------------- actions
let busy = false;
async function guarded(fn) {
  if (busy) return;
  busy = true;
  document.querySelectorAll("button").forEach((b) => (b.disabled = true));
  try { await fn(); } catch (e) { console.error(e); status("Error: " + (e && e.message ? e.message : e)); }
  document.querySelectorAll("button").forEach((b) => (b.disabled = false));
  busy = false;
}

async function analyze() {
  await core.executeAsModal(async () => {
    status("Reading document…");
    state.preview = await readPixels(PREVIEW_SIZE);
    state.docId = state.preview.doc.id;
    $("docInfo").textContent = `${state.preview.doc.name} · ${Math.round(state.preview.doc.width)}×${Math.round(state.preview.doc.height)}`;
    await showImage($("imgOrig"), state.preview.data, state.preview.width, state.preview.height, state.preview.components);
  }, { commandName: "Analyze for spot separation" });
  status("Ready. Suggest a palette or add inks.");
}

async function ensurePreview() {
  const doc = app.activeDocument;
  if (!state.preview || !doc || doc.id !== state.docId) await analyze();
}

$("analyze").addEventListener("click", () => guarded(analyze));

$("suggest").addEventListener("click", () => guarded(async () => {
  await ensurePreview();
  if ($("palMethod").value === "manual") { status("Manual: edit the inks below."); return; }
  const r = S.selectPalette(state.preview, paletteOptions());
  state.palette = r.inks.map((k) => entry(k));
  renderPalette();
  $("palInfo").textContent = r.info;
}));

$("preview").addEventListener("click", () => guarded(async () => {
  await ensurePreview();
  if (!state.palette.length) throw new Error("The palette is empty.");
  const r = await S.separate(state.preview, state.palette, sepOptions(true), (stage, f) => { status(stage + "…"); progress(f); });
  progress(1);
  await core.executeAsModal(async () => {
    await showImage($("imgComp"), r.composite, r.width, r.height, 4);
    await showImage($("imgDE"), S.renderHeatmap(r.deltaE, r.width, r.height, 20), r.width, r.height, 4);
  }, { commandName: "Spot separation preview" });
  $("stats").textContent = `mean ΔE00 ${r.stats.meanDE.toFixed(2)} · 95% ${r.stats.p95DE.toFixed(1)} · max ${r.stats.maxDE.toFixed(1)} · ${r.ms} ms`;
  const cov = $("coverage");
  cov.innerHTML = "";
  r.inks.forEach((ink, i) => {
    const row = document.createElement("div");
    row.className = "cov";
    row.innerHTML = `<div class="swatch" style="background-color:${ink.hex}"></div><span>${ink.name} ${(r.coverage[i] * 100).toFixed(1)}%</span>` +
      `<div class="bar" style="width:${Math.round(r.coverage[i] * 120)}px"></div>`;
    cov.appendChild(row);
  });
  status(r.info);
}));

$("create").addEventListener("click", () => guarded(async () => {
  if (!state.palette.length) throw new Error("The palette is empty.");
  const src = app.activeDocument;
  if (!src) throw new Error("Open a document first.");
  const mp = (src.width * src.height) / 1e6;
  if (mp > FULL_RES_WARN_MP) status(`Large document (${mp.toFixed(0)} MP); this may take a while…`);
  let full;
  await core.executeAsModal(async () => { full = await readPixels(0); }, { commandName: "Read pixels" });
  const r = await S.separate(full, state.palette, sepOptions(false), (stage, f) => { status(stage + " (full resolution)…"); progress(f); });
  const W = r.width, H = r.height;
  await core.executeAsModal(async (ctx) => {
    let docId = src.id;
    if ($("newDoc").checked) {
      const nd = await app.documents.add({
        width: W, height: H, resolution: src.resolution || 300,
        mode: constants.NewDocumentMode.RGB, fill: constants.DocumentFill.WHITE,
        name: (src.name || "Untitled").replace(/\.[^.]+$/, "") + " – spots",
      });
      docId = nd.id;
    }
    const list = [];
    if (r.underbase) list.push(["Underbase", [100, 0, 0], r.underbase, 100]);
    r.inks.forEach((ink, i) => list.push([ink.name, ink.lab, r.channels[i], 0]));
    for (let i = 0; i < list.length; i++) {
      const [name, lab, ch, solidity] = list[i];
      if (ctx && ctx.reportProgress) ctx.reportProgress({ value: i / list.length, commandName: "Spot channel: " + name });
      status(`Creating spot channel ${i + 1}/${list.length}: ${name}`);
      progress(i / list.length);
      await addSpotChannel(docId, name, lab, ch, W, H, solidity);
    }
  }, { commandName: "Create spot channels" });
  progress(1);
  status(`Created ${r.inks.length + (r.underbase ? 1 : 0)} spot channels (${r.ms} ms separation).`);
}));

restoreLibrary();
status("Open an image, then click Analyze document.");
