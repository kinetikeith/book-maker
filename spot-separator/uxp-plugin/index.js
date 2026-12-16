/* Spot Separator: Photoshop UXP panel. Uses the shared SpotSep core (spotsep.js). */
"use strict";

const ps = require("photoshop");
const { app, core, action, imaging, constants } = ps;
const S = window.SpotSep;
const $ = (id) => document.getElementById(id);

const PREVIEW_SIZE = 480;
const FULL_RES_WARN_MP = 60;
const state = { preview: null, palette: [], docId: null };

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
    const hex = document.createElement("input");
    hex.type = "text"; hex.className = "hex"; hex.value = ink.hex;
    hex.addEventListener("input", () => {
      try { ink.hex = S.makeInk(hex.value).hex; sw.style.backgroundColor = ink.hex; ink.share = null; } catch (e) { /* typing */ }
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
$("addInk").addEventListener("click", () => { state.palette.push({ name: "Ink " + (state.palette.length + 1), hex: "#808080" }); renderPalette(); });

function paletteOptions() {
  return {
    method: $("palMethod").value, count: +$("palCount").value, space: $("palSpace").value,
    substrate: substrateHex(), bandwidth: +$("palBandwidth").value, tightness: +$("palTight").value,
    snap: $("snap").checked, library: S.GENERIC_LIBRARY,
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
  state.palette = r.inks.map((k) => ({ name: k.name, hex: k.hex, share: k.share }));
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

status("Open an image, then click Analyze document.");
