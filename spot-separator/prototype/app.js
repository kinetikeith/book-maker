/* Browser prototype UI for the SpotSep core (core/spotsep.js). */
(function () {
  "use strict";
  const S = window.SpotSep;
  const $ = (id) => document.getElementById(id);

  const state = { img: null, palette: [], result: null, busy: false };

  // ---------- populate selects ----------
  function fill(sel, entries, value) {
    sel.innerHTML = "";
    for (const [v, label] of entries) {
      const o = document.createElement("option");
      o.value = v; o.textContent = label;
      sel.appendChild(o);
    }
    if (value) sel.value = value;
  }
  fill($("palMethod"), Object.entries(S.PALETTE_METHODS), "kmeans");
  fill($("sepMethod"), Object.entries(S.SEPARATION_METHODS), "unmix");
  fill($("umModel"), Object.entries(S.MODELS).filter(([k]) => k !== "knockout"), "yn");
  fill($("previewModel"), [["auto", "Auto (match strategy)"]].concat(Object.entries(S.MODELS).map(([k, v]) => [k, v.split(" (")[0]])), "auto");
  $("library").value = S.GENERIC_LIBRARY.map((l) => `${l.name}, ${l.hex}`).join("\n");

  // ---------- conditional option visibility ----------
  function syncVisibility() {
    const pm = $("palMethod").value;
    document.querySelectorAll("[data-for]").forEach((el) => (el.hidden = el.dataset.for !== pm));
    $("palSpace").parentElement.hidden = pm === "hull" || pm === "manual";
    $("palCount").parentElement.hidden = pm === "manual";
    const sm = $("sepMethod").value;
    document.querySelectorAll(".sub").forEach((el) => (el.hidden = el.dataset.method !== sm));
    document.querySelectorAll("[data-kind]").forEach((el) => {
      const kindSel = el.closest(".sub").dataset.method === "softmask" ? $("smKind") : $("lyKind");
      el.hidden = el.dataset.kind !== kindSel.value;
    });
    document.querySelectorAll("[data-model]").forEach((el) => (el.hidden = el.dataset.model !== $("umModel").value));
    document.querySelector("[data-grid]").hidden = sm === "index";
  }
  document.querySelectorAll("select").forEach((s) => s.addEventListener("change", syncVisibility));
  syncVisibility();

  // ---------- image loading ----------
  function setImageFromCanvasSource(source, w, h) {
    const max = +$("workSize").value;
    const scale = max > 0 ? Math.min(1, max / Math.max(w, h)) : 1;
    const W = Math.max(1, Math.round(w * scale)), H = Math.max(1, Math.round(h * scale));
    const cv = document.createElement("canvas");
    cv.width = W; cv.height = H;
    const ctx = cv.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source, 0, 0, W, H);
    const id = ctx.getImageData(0, 0, W, H);
    setImage({ data: id.data, width: W, height: H, components: 4 });
  }
  function setImage(img) {
    state.img = img;
    state.result = null;
    $("drop").hidden = true;
    $("views").hidden = false;
    putCanvas($("cvOrig"), img.data, img.width, img.height);
    clearCanvas($("cvComp")); clearCanvas($("cvDE"));
    $("stats").innerHTML = ""; $("channels").innerHTML = ""; $("compareOut").innerHTML = "";
    $("chanBar").hidden = true;
    $("dlChannels").disabled = $("dlComposite").disabled = true;
    status(`Image ${img.width}×${img.height}. Suggest a palette or edit it, then Separate.`);
  }
  function loadFile(file) {
    if (!file) return;
    const url = URL.createObjectURL(file);
    const im = new Image();
    im.onload = () => { setImageFromCanvasSource(im, im.naturalWidth, im.naturalHeight); URL.revokeObjectURL(url); };
    im.onerror = () => status("Could not read that image.");
    im.src = url;
  }
  $("file").addEventListener("change", (e) => loadFile(e.target.files[0]));
  const main = $("main");
  main.addEventListener("dragover", (e) => { e.preventDefault(); $("drop").classList.add("dragover"); });
  main.addEventListener("dragleave", () => $("drop").classList.remove("dragover"));
  main.addEventListener("drop", (e) => { e.preventDefault(); $("drop").classList.remove("dragover"); loadFile(e.dataTransfer.files[0]); });
  $("testImg").addEventListener("click", () => {
    const t = S.makeTestImage(640, 480, ["#e03c31", "#ffd700", "#1e3f9b", "#231f20"], $("substrate").value);
    setImage(t.img);
    status("Synthetic test image: 4 known inks (red, yellow, blue, black) printed with the Yule–Nielsen model.");
  });

  function putCanvas(cv, rgba, W, H) {
    cv.width = W; cv.height = H;
    const id = new ImageData(W, H);
    id.data.set(rgba);
    cv.getContext("2d").putImageData(id, 0, 0);
  }
  function clearCanvas(cv) { cv.width = 1; cv.height = 1; }

  // ---------- palette ----------
  function parseLibrary() {
    return $("library").value.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
      const m = l.match(/^(.*?)[,\t ]+(#?[0-9a-fA-F]{6})\s*$/);
      return m ? { name: m[1].trim(), hex: m[2].startsWith("#") ? m[2] : "#" + m[2] } : null;
    }).filter(Boolean);
  }
  function renderPalette() {
    const box = $("palette");
    box.innerHTML = "";
    state.palette.forEach((ink, i) => {
      const row = document.createElement("div");
      row.className = "ink";
      row.innerHTML = `<input type="color" value="${ink.hex}"><input type="text" value="${escapeHtml(ink.name)}">` +
        `<span class="share">${ink.share != null ? (ink.share * 100).toFixed(1) + "%" : ""}</span><button class="del" title="Remove">×</button>`;
      const [color, name, , del] = row.children;
      color.addEventListener("input", () => { ink.hex = color.value; ink.share = null; });
      name.addEventListener("input", () => (ink.name = name.value));
      del.addEventListener("click", () => { state.palette.splice(i, 1); renderPalette(); });
      box.appendChild(row);
    });
  }
  function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]); }

  $("suggest").addEventListener("click", () => {
    if (!state.img) return status("Load an image first.");
    if ($("palMethod").value === "manual") return status("Manual: edit the inks below, or load a palette.");
    const t0 = performance.now();
    try {
      const r = S.selectPalette(state.img, paletteOptions());
      state.palette = r.inks.map((k) => ({ name: k.name, hex: k.hex, share: k.share }));
      renderPalette();
      $("palInfo").textContent = `${r.info} · ${Math.round(performance.now() - t0)} ms`;
    } catch (e) { status("Palette error: " + e.message); }
  });
  function paletteOptions() {
    return {
      method: $("palMethod").value, count: +$("palCount").value, space: $("palSpace").value,
      substrate: $("substrate").value, reserveSubstrate: $("reserve").checked,
      bandwidth: +$("palBandwidth").value, tightness: +$("palTight").value,
      snap: $("snap").checked, library: parseLibrary(),
    };
  }
  $("addInk").addEventListener("click", () => { state.palette.push({ name: "Ink " + (state.palette.length + 1), hex: "#808080" }); renderPalette(); });
  $("savePal").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify({ substrate: $("substrate").value, inks: state.palette.map(({ name, hex }) => ({ name, hex })) }, null, 2)], { type: "application/json" });
    download(blob, "palette.json");
  });
  $("loadPal").addEventListener("change", async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const j = JSON.parse(await f.text());
      state.palette = (j.inks || j).map((k) => ({ name: k.name, hex: S.makeInk(k).hex }));
      if (j.substrate) $("substrate").value = S.makeInk(j.substrate).hex;
      renderPalette();
    } catch (err) { status("Bad palette file: " + err.message); }
    e.target.value = "";
  });

  // ---------- separation ----------
  function sepOptions(method) {
    const grid = +$("grid").value;
    return {
      method: method || $("sepMethod").value,
      substrate: $("substrate").value,
      index: { metric: $("idxMetric").value, dither: $("idxDither").value },
      softmask: {
        kind: $("smKind").value, metric: $("smMetric").value, power: +$("smPower").value, sigma: +$("smSigma").value,
        radius: +$("smRadius").value, fuzziness: +$("smFuzz").value, normalize: $("smNorm").checked, grid: Math.max(grid, 25),
      },
      unmix: {
        model: $("umModel").value, ynN: +$("umN").value, economy: +$("umEconomy").value,
        maxInks: +$("umMaxInks").value, tac: +$("umTac").value / 100, grid,
      },
      layers: { kind: $("lyKind").value, sparsity: +$("lySparsity").value, grid },
      minDot: +$("minDot").value / 100,
      previewModel: $("previewModel").value,
      underbase: { enabled: $("underbase").checked, choke: +$("choke").value },
    };
  }

  function status(msg) { $("status").textContent = msg; }
  function setBusy(b) {
    state.busy = b;
    ["separate", "compare", "suggest"].forEach((id) => ($(id).disabled = b));
    $("prog").hidden = !b;
  }
  function onProgress(stage, f) { $("prog").value = f; status(stage + "…"); }

  $("separate").addEventListener("click", async () => {
    if (!state.img) return status("Load an image first.");
    if (!state.palette.length) return status("The palette is empty. Suggest or add inks.");
    setBusy(true);
    try {
      const r = await S.separate(state.img, state.palette, sepOptions(), onProgress);
      state.result = r;
      showResult(r);
      status(`${r.info} · ${r.ms} ms`);
    } catch (e) { console.error(e); status("Error: " + e.message); }
    setBusy(false);
  });

  $("compare").addEventListener("click", async () => {
    if (!state.img || !state.palette.length) return status("Load an image and set a palette first.");
    setBusy(true);
    const rows = [];
    const variants = [
      ["index", "Index (current dither)", {}],
      ["softmask", "Soft mask (current weighting)", {}],
      ["unmix", "Unmix · Beer–Lambert", { unmix: { model: "beer" } }],
      ["unmix", "Unmix · Yule–Nielsen", { unmix: { model: "yn" } }],
      ["unmix", "Unmix · Kubelka–Munk", { unmix: { model: "km" } }],
      ["layers", "Layers · FCLS", { layers: { kind: "fcls" } }],
      ["layers", "Layers · sparse", { layers: { kind: "sparse" } }],
    ];
    try {
      for (const [m, label, over] of variants) {
        const o = sepOptions(m);
        for (const k in over) Object.assign(o[k], over[k]);
        const r = await S.separate(state.img, state.palette, o, (st, f) => onProgress(label + ": " + st, f));
        const totalInk = r.coverage.reduce((a, b) => a + b, 0);
        rows.push([label, r.stats.meanDE, r.stats.p95DE, totalInk, r.ms, r.previewModel]);
      }
      $("compareOut").innerHTML = `<table><tr><th>Strategy</th><th>mean ΔE00</th><th>p95 ΔE00</th><th>total ink</th><th>time</th><th>preview model</th></tr>` +
        rows.map((r) => `<tr><td>${r[0]}</td><td class="num">${r[1].toFixed(2)}</td><td class="num">${r[2].toFixed(1)}</td>` +
          `<td class="num">${(r[3] * 100).toFixed(0)}%</td><td class="num">${r[4]} ms</td><td>${r[5]}</td></tr>`).join("") + `</table>`;
      status("Comparison done. Lower ΔE = closer simulated print; total ink = sum of average coverages.");
    } catch (e) { console.error(e); status("Error: " + e.message); }
    setBusy(false);
  });

  function showResult(r) {
    const { width: W, height: H } = r;
    putCanvas($("cvComp"), r.composite, W, H);
    putCanvas($("cvDE"), S.renderHeatmap(r.deltaE, W, H, 20), W, H);
    $("pmLabel").textContent = "· " + S.MODELS[r.previewModel].split(" (")[0];
    const s = r.stats;
    $("stats").innerHTML =
      `<div><b>${s.meanDE.toFixed(2)}</b>mean ΔE00</div><div><b>${s.p95DE.toFixed(1)}</b>95th pct ΔE00</div>` +
      `<div><b>${s.maxDE.toFixed(1)}</b>max ΔE00</div><div><b>${r.inks.length}${r.underbase ? " + UB" : ""}</b>screens</div>` +
      `<div><b>${r.ms} ms</b>time</div>`;
    renderChannels();
    $("chanBar").hidden = false;
    $("dlChannels").disabled = $("dlComposite").disabled = false;
  }

  function renderChannels() {
    const r = state.result;
    if (!r) return;
    const mode = document.querySelector("input[name=chview]:checked").value;
    const box = $("channels");
    box.innerHTML = "";
    const list = r.inks.map((ink, i) => [ink, r.channels[i], r.coverage[i]]);
    if (r.underbase) list.unshift([S.makeInk({ hex: "#ffffff", name: "Underbase (white)" }), r.underbase, avg(r.underbase)]);
    for (const [ink, ch, cov] of list) {
      const card = document.createElement("div");
      card.className = "chan";
      card.innerHTML = `<div class="head"><span class="sw" style="background:${ink.hex}"></span><span>${escapeHtml(ink.name)}</span>` +
        `<span class="cov">${(cov * 100).toFixed(1)}%</span></div>`;
      const cv = document.createElement("canvas");
      const sub = ink.name.startsWith("Underbase") && mode === "ink" ? "#202020" : r.substrate.hex;
      putCanvas(cv, S.renderChannel(ch, ink, sub, r.width, r.height, mode), r.width, r.height);
      card.appendChild(cv);
      box.appendChild(card);
    }
  }
  function avg(a) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s / (255 * a.length); }
  document.querySelectorAll("input[name=chview]").forEach((el) => el.addEventListener("change", renderChannels));

  // pixel readout
  ["cvOrig", "cvComp", "cvDE"].forEach((id) => $(id).addEventListener("mousemove", (e) => {
    const r = state.result, cv = e.currentTarget;
    if (!state.img) return;
    const rect = cv.getBoundingClientRect();
    const x = Math.floor(((e.clientX - rect.left) / rect.width) * state.img.width);
    const y = Math.floor(((e.clientY - rect.top) / rect.height) * state.img.height);
    if (x < 0 || y < 0 || x >= state.img.width || y >= state.img.height) return;
    const p = y * state.img.width + x, d = state.img.data;
    let txt = `(${x}, ${y}) rgb ${d[p * 4]},${d[p * 4 + 1]},${d[p * 4 + 2]}`;
    if (r && r.width === state.img.width) {
      txt += " · " + r.inks.map((k, i) => `${k.name} ${Math.round((r.channels[i][p] / 255) * 100)}%`).join(", ");
      txt += ` · ΔE ${r.deltaE[p].toFixed(1)}`;
    }
    $("pixel").textContent = txt;
  }));

  // ---------- export ----------
  function download(blob, name) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  function canvasBlob(rgba, W, H) {
    const cv = document.createElement("canvas");
    putCanvas(cv, rgba, W, H);
    return new Promise((res) => cv.toBlob(res, "image/png"));
  }
  $("dlChannels").addEventListener("click", async () => {
    const r = state.result;
    if (!r) return;
    const list = r.inks.map((ink, i) => [ink.name, r.channels[i]]);
    if (r.underbase) list.unshift(["Underbase", r.underbase]);
    for (let i = 0; i < list.length; i++) {
      const blob = await canvasBlob(S.renderChannel(list[i][1], "#000000", "#ffffff", r.width, r.height, "film"), r.width, r.height);
      download(blob, `${String(i + 1).padStart(2, "0")}-${list[i][0].replace(/[^\w-]+/g, "_")}.png`);
      await new Promise((res) => setTimeout(res, 250));
    }
  });
  $("dlComposite").addEventListener("click", async () => {
    const r = state.result;
    if (r) download(await canvasBlob(r.composite, r.width, r.height), "simulated-print.png");
  });

  // expose for automated checks
  window.__spotsep = state;
})();
