/*
 * SpotSep core: spot color separation algorithms.
 *
 * Shared, unchanged, by the browser prototype, the Node tests and the
 * Photoshop UXP plugin (tools/build-plugin.js copies this file into the
 * plugin). Plain ES2018, no dependencies.
 *
 * Pipeline
 *   1. selectPalette(img, opts)      -> choose N spot inks
 *   2. separate(img, inks, opts)     -> one coverage channel per ink
 *
 * Image objects: { data, width, height, components }  (8-bit, 3 = RGB, 4 = RGBA,
 * sRGB encoded). Coverage channels are Uint8Array, 0 = no ink, 255 = solid ink.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.SpotSep = api;
})(
  typeof globalThis !== "undefined" ? globalThis : typeof self !== "undefined" ? self : this,
  function () {
    "use strict";

    // ------------------------------------------------------------------
    // Color math (sRGB, CIELAB D50, OKLab, ΔE)
    // ------------------------------------------------------------------

    const SRGB_LIN = new Float64Array(256);
    for (let i = 0; i < 256; i++) SRGB_LIN[i] = srgbToLinF(i);

    function srgbToLinF(v255) {
      const c = v255 / 255;
      return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    }
    function linToSrgb8(v) {
      if (!(v > 0)) return 0;
      if (v >= 1) return 255;
      const s = v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
      return Math.round(s * 255);
    }

    // D50 white, Bradford-adapted sRGB matrices (Photoshop Lab is D50).
    const WX = 0.96422, WY = 1.0, WZ = 0.82521;
    const EPS = 216 / 24389, KAP = 24389 / 27;
    function fLab(t) {
      return t > EPS ? Math.cbrt(t) : (KAP * t + 16) / 116;
    }
    function linToLab(r, g, b, out) {
      const x = (0.4360747 * r + 0.3850649 * g + 0.1430804 * b) / WX;
      const y = (0.2225045 * r + 0.7168786 * g + 0.0606169 * b) / WY;
      const z = (0.0139322 * r + 0.0971045 * g + 0.7141733 * b) / WZ;
      const fx = fLab(x), fy = fLab(y), fz = fLab(z);
      out = out || new Float64Array(3);
      out[0] = 116 * fy - 16;
      out[1] = 500 * (fx - fy);
      out[2] = 200 * (fy - fz);
      return out;
    }
    function labToLin(L, a, b, out) {
      const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
      const fx3 = fx * fx * fx, fz3 = fz * fz * fz;
      const x = (fx3 > EPS ? fx3 : (116 * fx - 16) / KAP) * WX;
      const y = (L > KAP * EPS ? fy * fy * fy : L / KAP) * WY;
      const z = (fz3 > EPS ? fz3 : (116 * fz - 16) / KAP) * WZ;
      out = out || new Float64Array(3);
      out[0] = 3.1338561 * x - 1.6168667 * y - 0.4906146 * z;
      out[1] = -0.9787684 * x + 1.9161415 * y + 0.033454 * z;
      out[2] = 0.0719453 * x - 0.2289914 * y + 1.4052427 * z;
      return out;
    }
    function linToOklab(r, g, b, out) {
      const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
      const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
      const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
      out = out || new Float64Array(3);
      out[0] = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
      out[1] = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
      out[2] = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
      return out;
    }
    function oklabToLin(L, a, b, out) {
      const l = Math.pow(L + 0.3963377774 * a + 0.2158037573 * b, 3);
      const m = Math.pow(L - 0.1055613458 * a - 0.0638541728 * b, 3);
      const s = Math.pow(L - 0.0894841775 * a - 1.291485548 * b, 3);
      out = out || new Float64Array(3);
      out[0] = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
      out[1] = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
      out[2] = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
      return out;
    }

    function de76(L1, a1, b1, L2, a2, b2) {
      const dl = L1 - L2, da = a1 - a2, db = b1 - b2;
      return Math.sqrt(dl * dl + da * da + db * db);
    }
    const RAD = Math.PI / 180;
    function de2000(L1, a1, b1, L2, a2, b2) {
      const C1 = Math.hypot(a1, b1), C2 = Math.hypot(a2, b2);
      const Cb7 = Math.pow((C1 + C2) / 2, 7);
      const G = 0.5 * (1 - Math.sqrt(Cb7 / (Cb7 + 6103515625)));
      const a1p = (1 + G) * a1, a2p = (1 + G) * a2;
      const C1p = Math.hypot(a1p, b1), C2p = Math.hypot(a2p, b2);
      let h1p = Math.atan2(b1, a1p); if (h1p < 0) h1p += 2 * Math.PI;
      let h2p = Math.atan2(b2, a2p); if (h2p < 0) h2p += 2 * Math.PI;
      const dLp = L2 - L1, dCp = C2p - C1p;
      let dhp = 0;
      if (C1p * C2p !== 0) {
        dhp = h2p - h1p;
        if (dhp > Math.PI) dhp -= 2 * Math.PI;
        else if (dhp < -Math.PI) dhp += 2 * Math.PI;
      }
      const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin(dhp / 2);
      const Lbp = (L1 + L2) / 2, Cbp = (C1p + C2p) / 2;
      let hbp;
      if (C1p * C2p === 0) hbp = h1p + h2p;
      else if (Math.abs(h1p - h2p) <= Math.PI) hbp = (h1p + h2p) / 2;
      else hbp = h1p + h2p < 2 * Math.PI ? (h1p + h2p + 2 * Math.PI) / 2 : (h1p + h2p - 2 * Math.PI) / 2;
      const T = 1 - 0.17 * Math.cos(hbp - 30 * RAD) + 0.24 * Math.cos(2 * hbp) +
        0.32 * Math.cos(3 * hbp + 6 * RAD) - 0.2 * Math.cos(4 * hbp - 63 * RAD);
      const hDeg = hbp / RAD;
      const dTheta = 30 * RAD * Math.exp(-Math.pow((hDeg - 275) / 25, 2));
      const Cbp7 = Math.pow(Cbp, 7);
      const Rc = 2 * Math.sqrt(Cbp7 / (Cbp7 + 6103515625));
      const Lm = (Lbp - 50) * (Lbp - 50);
      const Sl = 1 + (0.015 * Lm) / Math.sqrt(20 + Lm);
      const Sc = 1 + 0.045 * Cbp, Sh = 1 + 0.015 * Cbp * T;
      const Rt = -Math.sin(2 * dTheta) * Rc;
      const tl = dLp / Sl, tc = dCp / Sc, th = dHp / Sh;
      return Math.sqrt(tl * tl + tc * tc + th * th + Rt * tc * th);
    }
    function metricFn(name) {
      return name === "de2000" ? de2000 : de76;
    }

    function clamp(v, lo, hi) {
      return v < lo ? lo : v > hi ? hi : v;
    }
    function hexToRgb(hex) {
      let h = String(hex).trim().replace(/^#/, "");
      if (h.length === 3) h = h.split("").map((c) => c + c).join("");
      if (!/^[0-9a-fA-F]{6}$/.test(h)) throw new Error("Bad hex color: " + hex);
      return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
    }
    function rgbToHex(rgb) {
      return "#" + rgb.map((v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0")).join("");
    }

    // ------------------------------------------------------------------
    // Inks
    // ------------------------------------------------------------------

    /**
     * Normalize an ink spec. Accepts "#rrggbb", or an object with one of
     * hex / rgb ([0-255]x3) / lab ([L,a,b]), plus optional name and opacity.
     * Ink colors mean "solid ink printed on white" (like a swatch book).
     */
    function makeInk(spec, fallbackName) {
      if (spec && spec._ink) return spec;
      if (typeof spec === "string") spec = { hex: spec };
      let lin;
      if (spec.lab) {
        lin = labToLin(spec.lab[0], spec.lab[1], spec.lab[2]);
      } else {
        const rgb = spec.rgb || hexToRgb(spec.hex);
        lin = Float64Array.from(rgb, (v) => srgbToLinF(v));
      }
      for (let c = 0; c < 3; c++) lin[c] = clamp(lin[c], 1e-4, 1);
      const rgb8 = [linToSrgb8(lin[0]), linToSrgb8(lin[1]), linToSrgb8(lin[2])];
      const lab = spec.lab ? Float64Array.from(spec.lab) : linToLab(lin[0], lin[1], lin[2]);
      return {
        _ink: true,
        name: spec.name || fallbackName || nameColor(lab),
        hex: rgbToHex(rgb8),
        rgb: rgb8,
        lab: Array.from(lab),
        lin: Array.from(lin),
        opacity: spec.opacity == null ? 0 : spec.opacity,
        share: spec.share,
      };
    }

    function nameColor(lab) {
      const L = lab[0], C = Math.hypot(lab[1], lab[2]);
      let h = Math.atan2(lab[2], lab[1]) / RAD;
      if (h < 0) h += 360;
      if (C < 9) return L > 92 ? "White" : L < 18 ? "Black" : L > 65 ? "Light Gray" : L < 38 ? "Dark Gray" : "Gray";
      const hues = [
        [20, "Magenta"], [45, "Red"], [70, "Orange"], [100, "Yellow"], [140, "Yellow Green"],
        [180, "Green"], [230, "Teal"], [280, "Blue"], [320, "Purple"], [345, "Violet"], [360, "Magenta"],
      ];
      let hue = "Red";
      for (const [lim, n] of hues) if (h <= lim) { hue = n; break; }
      if (hue === "Orange" && L < 50) hue = "Brown";
      if (hue === "Yellow" && L < 60) hue = "Olive";
      const tone = L > 75 ? "Light " : L < 35 ? "Dark " : "";
      return tone + hue;
    }

    function uniqueNames(inks) {
      const seen = {};
      for (const ink of inks) {
        let n = ink.name, k = 2;
        while (seen[n]) n = ink.name + " " + k++;
        seen[n] = true;
        ink.name = n;
      }
      return inks;
    }

    /** A small generic ink library (approximate colors, not a commercial guide). */
    const GENERIC_LIBRARY = [
      ["Black", "#231f20"], ["White", "#ffffff"], ["Warm Red", "#e03c31"], ["Bright Red", "#d22630"],
      ["Burgundy", "#7a2531"], ["Orange", "#f07c22"], ["Golden Yellow", "#f2a900"], ["Yellow", "#ffd700"],
      ["Lemon", "#f4ea4a"], ["Lime", "#8cc63f"], ["Kelly Green", "#009a44"], ["Forest Green", "#205c40"],
      ["Turquoise", "#00a3ad"], ["Sky Blue", "#5cb8e6"], ["Process Cyan", "#00a0e3"], ["Royal Blue", "#1e3f9b"],
      ["Navy", "#1f2a44"], ["Purple", "#5f259f"], ["Magenta", "#d6007e"], ["Pink", "#f4a6c1"],
      ["Brown", "#5c3a21"], ["Tan", "#c8a77e"], ["Flesh", "#f1c6a7"], ["Cool Gray", "#8a8d8f"],
      ["Light Gray", "#c8c9c7"],
    ].map(([name, hex]) => ({ name, hex }));

    // ------------------------------------------------------------------
    // Swatch files: .aco (Photoshop swatches), .ase (Adobe Swatch Exchange),
    // .acb (Photoshop color books, e.g. Pantone)
    // ------------------------------------------------------------------

    function binReader(buf) {
      const ab = buf instanceof ArrayBuffer ? buf : buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      const dv = new DataView(ab);
      let o = 0;
      const need = (n) => { if (o + n > dv.byteLength) throw new Error("Unexpected end of swatch file"); };
      return {
        get pos() { return o; }, set pos(v) { o = v; },
        left: () => dv.byteLength - o,
        u8: () => { need(1); return dv.getUint8(o++); },
        u16: () => { need(2); const v = dv.getUint16(o); o += 2; return v; },
        i16: () => { need(2); const v = dv.getInt16(o); o += 2; return v; },
        u32: () => { need(4); const v = dv.getUint32(o); o += 4; return v; },
        f32: () => { need(4); const v = dv.getFloat32(o); o += 4; return v; },
        ascii: (n) => { need(n); let s = ""; for (let i = 0; i < n; i++) s += String.fromCharCode(dv.getUint8(o++)); return s; },
        utf16: (n) => { need(2 * n); let s = ""; for (let i = 0; i < n; i++) s += String.fromCharCode(dv.getUint16(o + 2 * i)); o += 2 * n; return s.replace(/\u0000+$/, ""); },
      };
    }
    function hsbToRgb(h, s, v) {
      const f = (n) => { const k = (n + h / 60) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
      return [f(5) * 255, f(3) * 255, f(1) * 255];
    }
    // Naive CMYK -> RGB (no ICC profile). Only approximate; spot inks are better given as Lab.
    function cmykToRgb(c, m, y, k) {
      return [255 * (1 - c) * (1 - k), 255 * (1 - m) * (1 - k), 255 * (1 - y) * (1 - k)];
    }
    // Photoshop strings may be localization keys like "$$$/colorbook/x=PANTONE ", and use ^R/^C for ®/©.
    function cleanPsString(s) {
      s = String(s || "");
      if (s.startsWith("$$$/")) s = s.slice(s.indexOf("=") + 1);
      return s.replace(/\^R/g, "®").replace(/\^C/g, "©");
    }

    function parseACO(r) {
      const sections = {};
      while (r.left() >= 4) {
        const ver = r.u16(), count = r.u16();
        if (ver !== 1 && ver !== 2) break;
        const list = [];
        for (let i = 0; i < count; i++) {
          const space = r.u16(), w = r.u16(), x = r.u16(), y = r.u16(), z = r.u16();
          let name = "";
          if (ver === 2) name = r.utf16(r.u32());
          const sx = x > 32767 ? x - 65536 : x, sy = y > 32767 ? y - 65536 : y;
          let spec = null;
          if (space === 0) spec = { rgb: [w / 257, x / 257, y / 257] };
          else if (space === 1) spec = { rgb: hsbToRgb((w / 65535) * 360, x / 65535, y / 65535) };
          else if (space === 2) spec = { rgb: cmykToRgb(1 - w / 65535, 1 - x / 65535, 1 - y / 65535, 1 - z / 65535) }; // 0 = 100% ink
          else if (space === 7) spec = { lab: [w / 100, sx / 100, sy / 100] };
          else if (space === 8) { const g = 255 * (1 - w / 10000); spec = { rgb: [g, g, g] }; } // 0..10000 = 0..100% K
          if (spec) list.push(Object.assign(spec, { name: name || "Swatch " + (i + 1) }));
        }
        sections[ver] = list;
      }
      return { title: "", swatches: sections[2] || sections[1] || [] };
    }

    function parseASE(r) {
      r.ascii(4); r.u16(); r.u16();
      const n = r.u32();
      const swatches = [];
      let group = "";
      for (let i = 0; i < n && r.left() >= 6; i++) {
        const type = r.u16(), len = r.u32(), end = r.pos + len;
        if (type === 0xc001) group = r.utf16(r.u16());
        else if (type === 0xc002) group = "";
        else if (type === 0x0001) {
          const name = r.utf16(r.u16());
          const model = r.ascii(4).trim().toUpperCase();
          let spec = null;
          if (model === "RGB") spec = { rgb: [r.f32() * 255, r.f32() * 255, r.f32() * 255] };
          else if (model === "LAB") spec = { lab: [r.f32() * 100, r.f32(), r.f32()] };
          else if (model === "CMYK") spec = { rgb: cmykToRgb(r.f32(), r.f32(), r.f32(), r.f32()) };
          else if (model === "GRAY") { const g = r.f32() * 255; spec = { rgb: [g, g, g] }; } // 1 = white
          const kind = r.left() >= 2 && r.pos + 2 <= end ? r.u16() : 2;
          if (spec) swatches.push(Object.assign(spec, { name: name || "Swatch " + (swatches.length + 1), group, spot: kind === 1 }));
        }
        r.pos = end;
      }
      return { title: "", swatches };
    }

    function parseACB(r) {
      r.ascii(4);
      const ver = r.u16();
      if (ver !== 1) throw new Error("Unsupported color book version " + ver);
      r.u16(); // book id
      const ustr = () => r.utf16(r.u32());
      const title = cleanPsString(ustr()), prefix = cleanPsString(ustr()), suffix = cleanPsString(ustr());
      ustr(); // description
      const count = r.u16();
      r.u16(); r.u16(); // page size, page key
      const space = r.u16();
      const swatches = [];
      for (let i = 0; i < count; i++) {
        const name = cleanPsString(ustr());
        r.ascii(6); // catalog code
        let spec;
        if (space === 0) spec = { rgb: [r.u8(), r.u8(), r.u8()] };
        else if (space === 2) spec = { rgb: cmykToRgb(1 - r.u8() / 255, 1 - r.u8() / 255, 1 - r.u8() / 255, 1 - r.u8() / 255) };
        else if (space === 7) spec = { lab: [(r.u8() * 100) / 255, r.u8() - 128, r.u8() - 128] };
        else throw new Error("Unknown color book color space " + space);
        if (!name.trim()) continue; // books contain blank placeholder entries
        swatches.push(Object.assign(spec, { name: (prefix + name + suffix).trim() }));
      }
      const spot = r.left() >= 8 ? r.ascii(8) === "spflspot" : space === 7;
      swatches.forEach((s) => (s.spot = spot));
      return { title, swatches };
    }

    /**
     * Parse an Adobe swatch file (ArrayBuffer or Uint8Array). Detects the format
     * from its contents. Returns { title, format, swatches: [ink] } where each
     * ink is a makeInk() object (Lab is kept exactly for Lab swatches).
     */
    function parseSwatchFile(buf, filename) {
      const r = binReader(buf);
      const magic = r.left() >= 4 ? r.ascii(4) : "";
      r.pos = 0;
      let res, format;
      if (magic === "ASEF") { res = parseASE(r); format = "ase"; }
      else if (magic === "8BCB") { res = parseACB(r); format = "acb"; }
      else {
        const v = r.left() >= 2 ? r.u16() : 0;
        r.pos = 0;
        if (v !== 1 && v !== 2) throw new Error("Not a .aco, .ase or .acb swatch file");
        res = parseACO(r); format = "aco";
      }
      const base = String(filename || "").replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "");
      const swatches = res.swatches.map((s) => {
        const ink = makeInk(s);
        if (s.group) ink.group = s.group;
        if (s.spot) ink.spot = true;
        return ink;
      });
      return { title: res.title || base || format.toUpperCase() + " swatches", format, swatches };
    }

    /**
     * Turn a Photoshop color descriptor (batchPlay result, e.g. from the color
     * picker or the foreground color) into an ink spec. Book colors (Pantone etc.)
     * carry only a name and book; their color values come from elsewhere.
     */
    function inkFromDescriptor(d) {
      if (!d || typeof d !== "object") return null;
      const num = (v) => (v && typeof v === "object" && "_value" in v ? v._value : v);
      const t = d._obj || "";
      if (t === "bookColor") return { name: d.name ? cleanPsString(d.name) : undefined, book: d.book ? cleanPsString(d.book) : undefined };
      if ("luminance" in d) return { lab: [num(d.luminance), num(d.a), num(d.b)] };
      if ("cyan" in d) return { rgb: cmykToRgb(num(d.cyan) / 100, num(d.magenta) / 100, num(d.yellowColor) / 100, num(d.black) / 100) };
      if ("hue" in d && "brightness" in d) return { rgb: hsbToRgb(num(d.hue), num(d.saturation) / 100, num(d.brightness) / 100) };
      if ("gray" in d) { const g = 255 * (1 - num(d.gray) / 100); return { rgb: [g, g, g] }; }
      if ("red" in d) {
        const float = t === "RGBFloatColor" || (num(d.red) <= 1 && num(d.grain) <= 1 && num(d.blue) <= 1 && t !== "RGBColor");
        const k = float ? 255 : 1;
        return { rgb: [num(d.red) * k, num(d.grain) * k, num(d.blue) * k] };
      }
      return null;
    }

    // ------------------------------------------------------------------
    // Print (ink mixing) models: coverage vector -> linear RGB reflectance
    // ------------------------------------------------------------------

    const MODELS = {
      beer: "Beer–Lambert (density additive, contone/transparent)",
      yn: "Yule–Nielsen halftone (Neugebauer/Demichel, overprint)",
      km: "Kubelka–Munk (opaque pigment mixing, 3-band)",
      knockout: "Knockout / Murray–Davies (side-by-side, no overprint)",
    };

    function ks(R) {
      R = clamp(R, 1e-4, 1);
      return ((1 - R) * (1 - R)) / (2 * R);
    }
    function ksInv(K) {
      return 1 + K - Math.sqrt(K * K + 2 * K);
    }

    /**
     * Build a forward print model.
     *  beer:     R = s · Π t_i^c_i                       (optical densities add)
     *  yn:       R = s · Π (1 - c_i + c_i t_i^(1/n))^n   (Yule–Nielsen modified
     *            Neugebauer with Demichel weights; with multiplicative overprint
     *            primaries the 2^N sum factorizes to this product, so it is O(N))
     *  km:       K/S of mix = coverage-weighted K/S of inks and substrate
     *  knockout: R = (1-Σc)·s + Σ c_i·t_i·s              (inks never overlap)
     * t_i = ink reflectance on white; s = substrate reflectance.
     */
    function buildModel(kind, inks, substrate, params) {
      params = params || {};
      const N = inks.length;
      const n = params.ynN > 0 ? params.ynN : 1.7;
      const logT = new Float64Array(N * 3), tn = new Float64Array(N * 3), T = new Float64Array(N * 3), KS = new Float64Array(N * 3);
      for (let i = 0; i < N; i++)
        for (let ch = 0; ch < 3; ch++) {
          const t = clamp(inks[i].lin[ch], 1e-4, 1);
          T[i * 3 + ch] = t;
          logT[i * 3 + ch] = Math.log(t);
          tn[i * 3 + ch] = Math.pow(t, 1 / n);
          KS[i * 3 + ch] = ks(t);
        }
      const sub0 = Float64Array.from(substrate.lin);
      if (!MODELS[kind]) throw new Error("Unknown print model: " + kind);

      function forward(c, s, out) {
        s = s || sub0;
        out = out || new Float64Array(3);
        if (kind === "beer") {
          for (let ch = 0; ch < 3; ch++) {
            let acc = 0;
            for (let i = 0; i < N; i++) acc += c[i] * logT[i * 3 + ch];
            out[ch] = s[ch] * Math.exp(acc);
          }
        } else if (kind === "yn") {
          for (let ch = 0; ch < 3; ch++) {
            let p = 1;
            for (let i = 0; i < N; i++) p *= 1 - c[i] + c[i] * tn[i * 3 + ch];
            out[ch] = s[ch] * Math.pow(p, n);
          }
        } else if (kind === "km") {
          let sum = 0;
          for (let i = 0; i < N; i++) sum += c[i];
          const q0 = Math.max(0, 1 - sum), den = q0 + sum;
          for (let ch = 0; ch < 3; ch++) {
            if (den <= 0) { out[ch] = s[ch]; continue; }
            let k = q0 * ks(s[ch]);
            for (let i = 0; i < N; i++) k += c[i] * KS[i * 3 + ch];
            out[ch] = ksInv(k / den);
          }
        } else {
          let sum = 0;
          for (let i = 0; i < N; i++) sum += c[i];
          const norm = sum > 1 ? 1 / sum : 1;
          for (let ch = 0; ch < 3; ch++) {
            let r = (1 - sum * norm) * s[ch];
            for (let i = 0; i < N; i++) r += c[i] * norm * T[i * 3 + ch] * s[ch];
            out[ch] = r;
          }
        }
        return out;
      }
      return { kind, N, n, T, forward, substrate: sub0 };
    }

    // ------------------------------------------------------------------
    // Small linear algebra helpers
    // ------------------------------------------------------------------

    /** Solve A x = b in place for symmetric positive definite A (m×m, row-major). */
    function choleskySolve(A, b, m, x) {
      for (let j = 0; j < m; j++) {
        let s = A[j * m + j];
        for (let k = 0; k < j; k++) s -= A[j * m + k] * A[j * m + k];
        if (s <= 1e-14) s = 1e-14;
        const d = Math.sqrt(s);
        A[j * m + j] = d;
        for (let i = j + 1; i < m; i++) {
          let t = A[i * m + j];
          for (let k = 0; k < j; k++) t -= A[i * m + k] * A[j * m + k];
          A[i * m + j] = t / d;
        }
      }
      for (let i = 0; i < m; i++) {
        let t = b[i];
        for (let k = 0; k < i; k++) t -= A[i * m + k] * x[k];
        x[i] = t / A[i * m + i];
      }
      for (let i = m - 1; i >= 0; i--) {
        let t = x[i];
        for (let k = i + 1; k < m; k++) t -= A[k * m + i] * x[k];
        x[i] = t / A[i * m + i];
      }
      return x;
    }

    /** Euclidean projection onto the probability simplex (Duchi et al. 2008). */
    function projectSimplex(v, n, tmp) {
      for (let i = 0; i < n; i++) tmp[i] = v[i];
      // insertion sort descending (n is small)
      for (let i = 1; i < n; i++) {
        const x = tmp[i];
        let j = i - 1;
        while (j >= 0 && tmp[j] < x) { tmp[j + 1] = tmp[j]; j--; }
        tmp[j + 1] = x;
      }
      let css = 0, theta = 0;
      for (let i = 0; i < n; i++) {
        css += tmp[i];
        const t = (css - 1) / (i + 1);
        if (tmp[i] - t > 0) theta = t;
      }
      for (let i = 0; i < n; i++) v[i] = Math.max(0, v[i] - theta);
    }

    /** Project onto {0<=c<=1 (masked), Σc <= tac}. */
    function projectBoxTac(c, mask, tac, N) {
      let sum = 0;
      for (let i = 0; i < N; i++) {
        c[i] = mask && !mask[i] ? 0 : clamp(c[i], 0, 1);
        sum += c[i];
      }
      if (sum <= tac) return;
      let lo = 0, hi = 1;
      for (let it = 0; it < 40; it++) {
        const tau = (lo + hi) / 2;
        let s = 0;
        for (let i = 0; i < N; i++) s += clamp(c[i] - tau, 0, 1);
        if (s > tac) lo = tau; else hi = tau;
      }
      for (let i = 0; i < N; i++) c[i] = clamp(c[i] - hi, 0, 1);
    }

    // ------------------------------------------------------------------
    // Physical unmixing: bounded, sparse Levenberg–Marquardt in CIELAB
    // ------------------------------------------------------------------

    /**
     * min_c ΔE76(Lab(model(c)), target)^2 + economy·Σc + ridge·Σc²
     * s.t. 0 <= c_i <= 1, Σc <= tac, at most maxInks nonzero.
     */
    function createUnmixer(model, opts) {
      const N = model.N;
      const l1 = opts.economy == null ? 1 : +opts.economy;
      const ridge = opts.ridge == null ? 0.02 : +opts.ridge;
      const tac = opts.tac == null ? N : +opts.tac;
      const maxIter = opts.maxIter || 40;
      const maxInks = opts.maxInks > 0 ? Math.min(opts.maxInks, N) : N;
      const lin = new Float64Array(3), lab = new Float64Array(3), lab2 = new Float64Array(3);
      const J = new Float64Array(3 * N), g = new Float64Array(N), A = new Float64Array(N * N);
      const rhs = new Float64Array(N), dx = new Float64Array(N), cTry = new Float64Array(N);
      const cBest = new Float64Array(N), cTmp = new Float64Array(N), free = new Int32Array(N);
      const fullMask = new Uint8Array(N).fill(1), mask2 = new Uint8Array(N);
      const inkLab = [];
      for (let i = 0; i < N; i++) {
        const e = new Float64Array(N); e[i] = 1;
        model.forward(e, null, lin);
        inkLab.push(linToLab(lin[0], lin[1], lin[2]));
      }

      function labOf(c, out) {
        model.forward(c, null, lin);
        return linToLab(lin[0], lin[1], lin[2], out);
      }
      function cost(c, t) {
        labOf(c, lab2);
        const dl = lab2[0] - t[0], da = lab2[1] - t[1], db = lab2[2] - t[2];
        let e = dl * dl + da * da + db * db;
        for (let i = 0; i < N; i++) e += l1 * c[i] + ridge * c[i] * c[i];
        return e;
      }
      function lm(t, c, mask) {
        projectBoxTac(c, mask, tac, N);
        let E = cost(c, t), mu = 1e-3;
        for (let it = 0; it < maxIter; it++) {
          labOf(c, lab);
          const r0 = lab[0] - t[0], r1 = lab[1] - t[1], r2 = lab[2] - t[2];
          let m = 0;
          for (let j = 0; j < N; j++) {
            if (!mask[j]) continue;
            const h = c[j] > 0.5 ? -1e-3 : 1e-3;
            const old = c[j];
            c[j] = old + h;
            labOf(c, lab2);
            c[j] = old;
            J[j] = (lab2[0] - lab[0]) / h;
            J[N + j] = (lab2[1] - lab[1]) / h;
            J[2 * N + j] = (lab2[2] - lab[2]) / h;
            g[j] = 2 * (J[j] * r0 + J[N + j] * r1 + J[2 * N + j] * r2) + l1 + 2 * ridge * c[j];
            if ((c[j] <= 1e-9 && g[j] > 0) || (c[j] >= 1 - 1e-9 && g[j] < 0)) continue;
            free[m++] = j;
          }
          if (m === 0) break;
          for (let a = 0; a < m; a++) {
            const ja = free[a];
            for (let b = 0; b <= a; b++) {
              const jb = free[b];
              let h = 2 * (J[ja] * J[jb] + J[N + ja] * J[N + jb] + J[2 * N + ja] * J[2 * N + jb]);
              if (a === b) h += 2 * ridge;
              A[a * m + b] = h;
              A[b * m + a] = h;
            }
          }
          for (let a = 0; a < m; a++) {
            A[a * m + a] += mu * (A[a * m + a] + 1e-3);
            rhs[a] = -g[free[a]];
          }
          choleskySolve(A, rhs, m, dx);
          for (let i = 0; i < N; i++) cTry[i] = c[i];
          for (let a = 0; a < m; a++) cTry[free[a]] += dx[a];
          projectBoxTac(cTry, mask, tac, N);
          const Et = cost(cTry, t);
          if (Et < E) {
            const gain = E - Et;
            for (let i = 0; i < N; i++) c[i] = cTry[i];
            E = Et;
            mu = Math.max(mu * 0.3, 1e-9);
            if (gain < 1e-6 * (1 + E)) break;
          } else {
            mu *= 10;
            if (mu > 1e8) break;
          }
        }
        return E;
      }

      /** Solve for target Lab t. warm: previous solution or null. out: Float64Array(N). */
      function solve(t, warm, out) {
        let bestE = Infinity;
        const tryStart = (init) => {
          for (let i = 0; i < N; i++) cTmp[i] = init ? init[i] : 0;
          const E = lm(t, cTmp, fullMask);
          if (E < bestE) { bestE = E; cBest.set(cTmp); }
        };
        if (warm) tryStart(warm);
        // residual small enough? skip the extra starts
        let resid = Infinity;
        if (warm) { labOf(cBest, lab); resid = de76(lab[0], lab[1], lab[2], t[0], t[1], t[2]); }
        if (resid > 0.5) {
          tryStart(null);
          let bi = 0, bd = Infinity;
          for (let i = 0; i < N; i++) {
            const d = de76(inkLab[i][0], inkLab[i][1], inkLab[i][2], t[0], t[1], t[2]);
            if (d < bd) { bd = d; bi = i; }
          }
          const s = new Float64Array(N); s[bi] = 1;
          tryStart(s);
        }
        // limit inks per pixel: keep the largest, re-solve on that subset
        let nz = 0;
        for (let i = 0; i < N; i++) if (cBest[i] > 0.02) nz++;
        if (nz > maxInks) {
          const order = Array.from({ length: N }, (_, i) => i).sort((a, b) => cBest[b] - cBest[a]);
          mask2.fill(0);
          for (let k = 0; k < maxInks; k++) mask2[order[k]] = 1;
          for (let i = 0; i < N; i++) cTmp[i] = mask2[i] ? cBest[i] : 0;
          lm(t, cTmp, mask2);
          cBest.set(cTmp);
        }
        for (let i = 0; i < N; i++) out[i] = cBest[i];
        return out;
      }
      return { solve, labOf };
    }

    // ------------------------------------------------------------------
    // Layer decomposition (convex / barycentric, and sparse soft segmentation)
    // ------------------------------------------------------------------

    /**
     * Per-color weights w over [substrate, ink1..inkN] on the simplex, so that
     * Σ w_k·color_k ≈ x in linear RGB (fully constrained least squares; the
     * generalized barycentric coordinates of x in the palette hull).
     * sparsity > 0 adds -λΣw² (Aksoy et al.-style preference for few layers).
     */
    function createLayerSolver(inks, substrate, opts) {
      const N = inks.length, K = N + 1;
      const Acol = new Float64Array(K * 3);
      for (let ch = 0; ch < 3; ch++) Acol[ch] = substrate.lin[ch];
      for (let i = 0; i < N; i++)
        for (let ch = 0; ch < 3; ch++) Acol[(i + 1) * 3 + ch] = clamp(inks[i].lin[ch], 1e-4, 1) * substrate.lin[ch];
      // Gram matrix and Lipschitz bound
      const AtA = new Float64Array(K * K);
      let tr = 0;
      for (let a = 0; a < K; a++)
        for (let b = 0; b < K; b++) {
          let s = 0;
          for (let ch = 0; ch < 3; ch++) s += Acol[a * 3 + ch] * Acol[b * 3 + ch];
          AtA[a * K + b] = s;
          if (a === b) tr += s;
        }
      const lam = opts.sparsity > 0 ? +opts.sparsity : 0;
      const step = 1 / (2 * tr + 1e-9);
      const iters = opts.iters || 300;
      const w = new Float64Array(K), grad = new Float64Array(K), Atx = new Float64Array(K), tmp = new Float64Array(K);

      function solve(x, warm, out) {
        for (let a = 0; a < K; a++) {
          let s = 0;
          for (let ch = 0; ch < 3; ch++) s += Acol[a * 3 + ch] * x[ch];
          Atx[a] = s;
        }
        if (warm) for (let a = 0; a < K; a++) w[a] = warm[a];
        else w.fill(1 / K);
        projectSimplex(w, K, tmp);
        for (let it = 0; it < iters; it++) {
          let change = 0;
          for (let a = 0; a < K; a++) {
            let s = 0;
            for (let b = 0; b < K; b++) s += AtA[a * K + b] * w[b];
            grad[a] = 2 * (s - Atx[a]) - 2 * lam * w[a];
          }
          for (let a = 0; a < K; a++) { tmp[a] = w[a]; w[a] -= step * grad[a]; }
          for (let a = 0; a < K; a++) grad[a] = tmp[a]; // reuse as "old"
          projectSimplex(w, K, tmp);
          for (let a = 0; a < K; a++) change += Math.abs(w[a] - grad[a]);
          if (change < 1e-7) break;
        }
        for (let a = 0; a < K; a++) out[a] = w[a];
        return out;
      }
      return { solve, K };
    }

    // ------------------------------------------------------------------
    // 3D lookup table over 8-bit sRGB with tetrahedral interpolation
    // ------------------------------------------------------------------

    function yieldNow() {
      return new Promise((r) => setTimeout(r, 0));
    }

    /** fn(rgbLin(3), lab(3), warm|null, out(N)) for every grid node. */
    async function buildLUT(G, N, fn, onProgress) {
      const lut = new Float32Array(G * G * G * N);
      const lin = new Float64Array(3), lab = new Float64Array(3), out = new Float64Array(N);
      const prev = new Float64Array(N), rowStart = new Float64Array(N), sliceStart = new Float64Array(N);
      let havePrev = false, haveRow = false, haveSlice = false;
      for (let ri = 0; ri < G; ri++) {
        for (let gi = 0; gi < G; gi++) {
          for (let bi = 0; bi < G; bi++) {
            lin[0] = srgbToLinF((ri * 255) / (G - 1));
            lin[1] = srgbToLinF((gi * 255) / (G - 1));
            lin[2] = srgbToLinF((bi * 255) / (G - 1));
            linToLab(lin[0], lin[1], lin[2], lab);
            let warm = null;
            if (bi > 0 && havePrev) warm = prev;
            else if (bi === 0 && gi > 0 && haveRow) warm = rowStart;
            else if (bi === 0 && gi === 0 && ri > 0 && haveSlice) warm = sliceStart;
            fn(lin, lab, warm, out);
            const base = ((ri * G + gi) * G + bi) * N;
            for (let k = 0; k < N; k++) lut[base + k] = out[k];
            prev.set(out); havePrev = true;
            if (bi === 0) { rowStart.set(out); haveRow = true; }
            if (bi === 0 && gi === 0) { sliceStart.set(out); haveSlice = true; }
          }
        }
        if (onProgress) onProgress((ri + 1) / G);
        await yieldNow();
      }
      return lut;
    }

    function lutLookup(lut, G, N, r, g, b, out) {
      const sc = (G - 1) / 255;
      const x = r * sc, y = g * sc, z = b * sc;
      const i = Math.min(x | 0, G - 2), j = Math.min(y | 0, G - 2), k = Math.min(z | 0, G - 2);
      const fx = x - i, fy = y - j, fz = z - k;
      const dX = G * G * N, dY = G * N, dZ = N;
      const p0 = ((i * G + j) * G + k) * N, p3 = p0 + dX + dY + dZ;
      let p1, p2, w0, w1, w2, w3;
      if (fx >= fy) {
        if (fy >= fz) { p1 = p0 + dX; p2 = p0 + dX + dY; w0 = 1 - fx; w1 = fx - fy; w2 = fy - fz; w3 = fz; }
        else if (fx >= fz) { p1 = p0 + dX; p2 = p0 + dX + dZ; w0 = 1 - fx; w1 = fx - fz; w2 = fz - fy; w3 = fy; }
        else { p1 = p0 + dZ; p2 = p0 + dX + dZ; w0 = 1 - fz; w1 = fz - fx; w2 = fx - fy; w3 = fy; }
      } else {
        if (fz >= fy) { p1 = p0 + dZ; p2 = p0 + dY + dZ; w0 = 1 - fz; w1 = fz - fy; w2 = fy - fx; w3 = fx; }
        else if (fz >= fx) { p1 = p0 + dY; p2 = p0 + dY + dZ; w0 = 1 - fy; w1 = fy - fz; w2 = fz - fx; w3 = fx; }
        else { p1 = p0 + dY; p2 = p0 + dX + dY; w0 = 1 - fy; w1 = fy - fx; w2 = fx - fz; w3 = fz; }
      }
      for (let n = 0; n < N; n++) out[n] = w0 * lut[p0 + n] + w1 * lut[p1 + n] + w2 * lut[p2 + n] + w3 * lut[p3 + n];
      return out;
    }

    // ------------------------------------------------------------------
    // Palette selection
    // ------------------------------------------------------------------

    function mulberry32(seed) {
      let a = seed >>> 0;
      return function () {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }

    function samplePixels(img, maxSamples, seed) {
      const { data, width, height } = img;
      const comps = img.components || 4;
      const total = width * height;
      const step = Math.max(1, total / maxSamples);
      const rng = mulberry32(seed || 1);
      const lin = [], lab = [], ok = [];
      const l3 = new Float64Array(3);
      for (let s = 0; s < total; s += step) {
        const idx = Math.min(total - 1, Math.floor(s + rng() * step));
        const o = idx * comps;
        if (comps === 4 && data[o + 3] < 128) continue;
        const r = SRGB_LIN[data[o]], g = SRGB_LIN[data[o + 1]], b = SRGB_LIN[data[o + 2]];
        lin.push(r, g, b);
        linToLab(r, g, b, l3); lab.push(l3[0], l3[1], l3[2]);
        linToOklab(r, g, b, l3); ok.push(l3[0] * 100, l3[1] * 100, l3[2] * 100);
      }
      return { lin: Float64Array.from(lin), lab: Float64Array.from(lab), ok: Float64Array.from(ok), n: lin.length / 3 };
    }

    function d2(P, i, C, j) {
      const a = P[i * 3] - C[j * 3], b = P[i * 3 + 1] - C[j * 3 + 1], c = P[i * 3 + 2] - C[j * 3 + 2];
      return a * a + b * b + c * c;
    }

    function kmeansPP(P, n, k, fixed, rng) {
      const C = new Float64Array(k * 3);
      let m = 0;
      for (const f of fixed) { C.set(f, m * 3); m++; }
      const dist = new Float64Array(n).fill(Infinity);
      if (m === 0) { C.set(P.subarray(0, 3), 0); const r = Math.floor(rng() * n); C.set(P.subarray(r * 3, r * 3 + 3), 0); m = 1; }
      while (m < k) {
        let tot = 0;
        for (let i = 0; i < n; i++) {
          const d = d2(P, i, C, m - 1);
          if (d < dist[i]) dist[i] = d;
          tot += dist[i];
        }
        let r = rng() * tot, pick = n - 1;
        for (let i = 0; i < n; i++) { r -= dist[i]; if (r <= 0) { pick = i; break; } }
        C.set(P.subarray(pick * 3, pick * 3 + 3), m * 3);
        m++;
      }
      return C;
    }

    function kmeans(P, n, k, fixed, rng, iters) {
      const C = kmeansPP(P, n, k, fixed, rng);
      const nf = fixed.length;
      const assign = new Int32Array(n), sums = new Float64Array(k * 3), counts = new Float64Array(k);
      for (let it = 0; it < (iters || 30); it++) {
        let moved = 0;
        sums.fill(0); counts.fill(0);
        for (let i = 0; i < n; i++) {
          let best = 0, bd = Infinity;
          for (let j = 0; j < k; j++) { const d = d2(P, i, C, j); if (d < bd) { bd = d; best = j; } }
          if (assign[i] !== best) moved++;
          assign[i] = best;
          counts[best]++;
          sums[best * 3] += P[i * 3]; sums[best * 3 + 1] += P[i * 3 + 1]; sums[best * 3 + 2] += P[i * 3 + 2];
        }
        for (let j = nf; j < k; j++) {
          if (counts[j] > 0) { for (let c = 0; c < 3; c++) C[j * 3 + c] = sums[j * 3 + c] / counts[j]; }
          else {
            // reseed empty cluster at the worst-fit point
            let wi = 0, wd = -1;
            for (let i = 0; i < n; i++) { const d = d2(P, i, C, assign[i]); if (d > wd) { wd = d; wi = i; } }
            C.set(P.subarray(wi * 3, wi * 3 + 3), j * 3);
          }
        }
        if (it > 0 && moved === 0) break;
      }
      return { C, counts };
    }

    function fuzzyCMeans(P, n, k, fixed, rng, m, iters) {
      m = m || 2;
      const C = kmeans(P, n, k, fixed, rng, 8).C;
      const nf = fixed.length;
      const U = new Float64Array(n * k), dd = new Float64Array(k);
      const ex = 1 / (m - 1);
      for (let it = 0; it < (iters || 40); it++) {
        for (let i = 0; i < n; i++) {
          let zero = -1;
          for (let j = 0; j < k; j++) { dd[j] = d2(P, i, C, j); if (dd[j] < 1e-12) zero = j; }
          for (let j = 0; j < k; j++) {
            if (zero >= 0) { U[i * k + j] = j === zero ? 1 : 0; continue; }
            let s = 0;
            for (let l = 0; l < k; l++) s += Math.pow(dd[j] / dd[l], ex);
            U[i * k + j] = 1 / s;
          }
        }
        let shift = 0;
        for (let j = nf; j < k; j++) {
          let w = 0, x = 0, y = 0, z = 0;
          for (let i = 0; i < n; i++) {
            const u = Math.pow(U[i * k + j], m);
            w += u; x += u * P[i * 3]; y += u * P[i * 3 + 1]; z += u * P[i * 3 + 2];
          }
          if (w > 0) {
            shift += Math.abs(C[j * 3] - x / w) + Math.abs(C[j * 3 + 1] - y / w) + Math.abs(C[j * 3 + 2] - z / w);
            C[j * 3] = x / w; C[j * 3 + 1] = y / w; C[j * 3 + 2] = z / w;
          }
        }
        if (shift < 1e-3) break;
      }
      const counts = new Float64Array(k);
      for (let i = 0; i < n; i++) for (let j = 0; j < k; j++) counts[j] += U[i * k + j];
      return { C, counts };
    }

    function medianCut(P, n, k) {
      const idx = Array.from({ length: n }, (_, i) => i);
      const stats = (list) => {
        const mean = [0, 0, 0], v = [0, 0, 0];
        for (const i of list) for (let c = 0; c < 3; c++) mean[c] += P[i * 3 + c];
        for (let c = 0; c < 3; c++) mean[c] /= Math.max(1, list.length);
        for (const i of list) for (let c = 0; c < 3; c++) { const d = P[i * 3 + c] - mean[c]; v[c] += d * d; }
        return { mean, v, sse: v[0] + v[1] + v[2] };
      };
      const boxes = [{ list: idx, ...stats(idx) }];
      while (boxes.length < k) {
        let bi = -1, bs = -1;
        boxes.forEach((b, i) => { if (b.list.length > 1 && b.sse > bs) { bs = b.sse; bi = i; } });
        if (bi < 0) break;
        const b = boxes[bi];
        const axis = b.v[0] >= b.v[1] && b.v[0] >= b.v[2] ? 0 : b.v[1] >= b.v[2] ? 1 : 2;
        const sorted = b.list.slice().sort((p, q) => P[p * 3 + axis] - P[q * 3 + axis]);
        const mid = sorted.length >> 1;
        const A = sorted.slice(0, mid), B = sorted.slice(mid);
        boxes.splice(bi, 1, { list: A, ...stats(A) }, { list: B, ...stats(B) });
      }
      const C = new Float64Array(boxes.length * 3), counts = new Float64Array(boxes.length);
      boxes.forEach((b, i) => { C.set(b.mean, i * 3); counts[i] = b.list.length; });
      return { C, counts };
    }

    function meanShift(P, n, bandwidth, maxSeeds) {
      const h = bandwidth || 12, cell = h / 2;
      const bins = new Map();
      for (let i = 0; i < n; i++) {
        const key = Math.round(P[i * 3] / cell) + "," + Math.round(P[i * 3 + 1] / cell) + "," + Math.round(P[i * 3 + 2] / cell);
        let b = bins.get(key);
        if (!b) { b = [0, 0, 0, 0]; bins.set(key, b); }
        b[0] += P[i * 3]; b[1] += P[i * 3 + 1]; b[2] += P[i * 3 + 2]; b[3]++;
      }
      const B = [];
      for (const b of bins.values()) B.push([b[0] / b[3], b[1] / b[3], b[2] / b[3], b[3]]);
      const seeds = B.slice().sort((a, b) => b[3] - a[3]).slice(0, maxSeeds || 150);
      const h2 = h * h, modes = [];
      for (const s of seeds) {
        let x = s[0], y = s[1], z = s[2];
        for (let it = 0; it < 40; it++) {
          let w = 0, sx = 0, sy = 0, sz = 0;
          for (const b of B) {
            const dx = b[0] - x, dy = b[1] - y, dz = b[2] - z, dd = dx * dx + dy * dy + dz * dz;
            if (dd < h2 * 4) { const k = b[3] * Math.exp(-dd / (2 * h2)); w += k; sx += k * b[0]; sy += k * b[1]; sz += k * b[2]; }
          }
          const nx = sx / w, ny = sy / w, nz = sz / w;
          const mv = Math.abs(nx - x) + Math.abs(ny - y) + Math.abs(nz - z);
          x = nx; y = ny; z = nz;
          if (mv < 0.01) break;
        }
        let merged = false;
        for (const m of modes) {
          if ((m[0] - x) ** 2 + (m[1] - y) ** 2 + (m[2] - z) ** 2 < h2 / 4) { merged = true; break; }
        }
        if (!merged) modes.push([x, y, z, 0]);
      }
      for (let i = 0; i < n; i++) {
        let best = 0, bd = Infinity;
        modes.forEach((m, j) => {
          const d = (P[i * 3] - m[0]) ** 2 + (P[i * 3 + 1] - m[1]) ** 2 + (P[i * 3 + 2] - m[2]) ** 2;
          if (d < bd) { bd = d; best = j; }
        });
        modes[best][3]++;
      }
      modes.sort((a, b) => b[3] - a[3]);
      const C = new Float64Array(modes.length * 3), counts = new Float64Array(modes.length);
      modes.forEach((m, i) => { C[i * 3] = m[0]; C[i * 3 + 1] = m[1]; C[i * 3 + 2] = m[2]; counts[i] = m[3]; });
      return { C, counts };
    }

    /**
     * Hull / archetypal analysis in linear RGB: find k palette colors (one may be
     * fixed to the substrate) whose convex hull best covers the pixels, so every
     * pixel is a convex mix of palette colors (Tan et al. 2016/2018 idea; solved
     * by alternating FCLS weights and least-squares archetype updates).
     */
    function hullArchetypes(X, n, k, fixed, rng, tightness) {
      const nf = fixed.length;
      const Z = new Float64Array(k * 3);
      fixed.forEach((f, i) => Z.set(f, i * 3));
      // furthest-point init
      const md = new Float64Array(n).fill(Infinity);
      let m = nf;
      if (m === 0) { const r = Math.floor(rng() * n); Z.set(X.subarray(r * 3, r * 3 + 3), 0); m = 1; }
      while (m < k) {
        let bi = 0, bd = -1;
        for (let i = 0; i < n; i++) {
          const d = d2(X, i, Z, m - 1);
          if (d < md[i]) md[i] = d;
          if (md[i] > bd) { bd = md[i]; bi = i; }
        }
        Z.set(X.subarray(bi * 3, bi * 3 + 3), m * 3);
        m++;
      }
      const W = new Float64Array(n * k).fill(1 / k);
      const w = new Float64Array(k), tmp = new Float64Array(k), grad = new Float64Array(k);
      for (let outer = 0; outer < 30; outer++) {
        // weights: projected gradient FCLS per point
        let tr = 0;
        for (let j = 0; j < k; j++) tr += Z[j * 3] ** 2 + Z[j * 3 + 1] ** 2 + Z[j * 3 + 2] ** 2;
        const step = 1 / (2 * tr + 1e-9);
        for (let i = 0; i < n; i++) {
          for (let j = 0; j < k; j++) w[j] = W[i * k + j];
          for (let it = 0; it < 25; it++) {
            let rx = -X[i * 3], ry = -X[i * 3 + 1], rz = -X[i * 3 + 2];
            for (let j = 0; j < k; j++) { rx += w[j] * Z[j * 3]; ry += w[j] * Z[j * 3 + 1]; rz += w[j] * Z[j * 3 + 2]; }
            for (let j = 0; j < k; j++) grad[j] = 2 * (rx * Z[j * 3] + ry * Z[j * 3 + 1] + rz * Z[j * 3 + 2]);
            for (let j = 0; j < k; j++) w[j] -= step * grad[j];
            projectSimplex(w, k, tmp);
          }
          for (let j = 0; j < k; j++) W[i * k + j] = w[j];
        }
        // archetypes: least squares on free columns, then clamp to the gamut
        const kf = k - nf;
        if (kf <= 0) break;
        const A = new Float64Array(kf * kf), Bm = new Float64Array(kf * 3);
        for (let i = 0; i < n; i++) {
          const rx = [X[i * 3], X[i * 3 + 1], X[i * 3 + 2]];
          for (let f = 0; f < nf; f++) for (let c = 0; c < 3; c++) rx[c] -= W[i * k + f] * Z[f * 3 + c];
          for (let a = 0; a < kf; a++) {
            const wa = W[i * k + nf + a];
            for (let b = 0; b < kf; b++) A[a * kf + b] += wa * W[i * k + nf + b];
            for (let c = 0; c < 3; c++) Bm[a * 3 + c] += wa * rx[c];
          }
        }
        for (let a = 0; a < kf; a++) A[a * kf + a] += 1e-6 * n;
        for (let c = 0; c < 3; c++) {
          const Ac = A.slice(), b = new Float64Array(kf), x = new Float64Array(kf);
          for (let a = 0; a < kf; a++) b[a] = Bm[a * 3 + c];
          choleskySolve(Ac, b, kf, x);
          for (let a = 0; a < kf; a++) Z[(nf + a) * 3 + c] = clamp(x[a], 0.0005, 1);
        }
        if (tightness > 0) {
          for (let a = nf; a < k; a++) {
            let bi = 0, bd = Infinity;
            for (let i = 0; i < n; i++) { const d = d2(X, i, Z, a); if (d < bd) { bd = d; bi = i; } }
            for (let c = 0; c < 3; c++) Z[a * 3 + c] += tightness * (X[bi * 3 + c] - Z[a * 3 + c]);
          }
        }
      }
      const counts = new Float64Array(k);
      for (let i = 0; i < n; i++) for (let j = 0; j < k; j++) counts[j] += W[i * k + j];
      return { C: Z, counts };
    }

    const PALETTE_METHODS = {
      kmeans: "K-means++ (perceptual)",
      mediancut: "Median cut",
      fcm: "Fuzzy c-means",
      meanshift: "Mean-shift (density peaks)",
      hull: "Hull / archetypal (Tan et al. style)",
      manual: "Manual",
    };

    /**
     * opts: { method, count, space: 'lab'|'oklab', substrate, reserveSubstrate,
     *         bandwidth (meanshift, ΔE), tightness (hull, 0-1), seed, maxSamples,
     *         snap: bool, library: [ink specs], manual: [ink specs] }
     * Returns { inks, info }.
     */
    function selectPalette(img, opts) {
      opts = opts || {};
      const method = opts.method || "kmeans";
      const k = Math.max(1, Math.min(16, opts.count || 4));
      const substrate = makeInk(opts.substrate || "#ffffff", "Substrate");
      const reserve = opts.reserveSubstrate !== false;
      const rng = mulberry32(opts.seed || 7);
      if (method === "manual") {
        return { inks: uniqueNames((opts.manual || []).map((s, i) => makeInk(s, "Ink " + (i + 1)))), info: "manual" };
      }
      const S = samplePixels(img, opts.maxSamples || (method === "hull" ? 4000 : method === "fcm" ? 15000 : 40000), opts.seed || 3);
      if (S.n === 0) throw new Error("Image has no opaque pixels.");
      const space = opts.space === "oklab" ? "oklab" : "lab";
      const P = space === "oklab" ? S.ok : S.lab;
      const toSpace = (lin) => (space === "oklab" ? Array.from(linToOklab(lin[0], lin[1], lin[2]), (v) => v * 100) : Array.from(linToLab(lin[0], lin[1], lin[2])));
      const fromSpace = (v) => {
        const lin = space === "oklab" ? oklabToLin(v[0] / 100, v[1] / 100, v[2] / 100) : labToLin(v[0], v[1], v[2]);
        return lin;
      };
      const subPt = toSpace(substrate.lin);
      let res, linSpace = false, fixedCount = 0;
      if (method === "kmeans") { res = kmeans(P, S.n, k + (reserve ? 1 : 0), reserve ? [subPt] : [], rng, 40); fixedCount = reserve ? 1 : 0; }
      else if (method === "fcm") { res = fuzzyCMeans(P, S.n, k + (reserve ? 1 : 0), reserve ? [subPt] : [], rng, 2, 40); fixedCount = reserve ? 1 : 0; }
      else if (method === "mediancut") res = medianCut(P, S.n, k + (reserve ? 1 : 0));
      // OKLab×100 compresses chroma relative to CIELAB, so scale the ΔE-like bandwidth
      else if (method === "meanshift") res = meanShift(P, S.n, (opts.bandwidth || 12) * (space === "oklab" ? 0.35 : 1), 150);
      else if (method === "hull") {
        res = hullArchetypes(S.lin, S.n, k + (reserve ? 1 : 0), reserve ? [substrate.lin] : [], rng, opts.tightness || 0);
        linSpace = true; fixedCount = reserve ? 1 : 0;
      } else throw new Error("Unknown palette method: " + method);

      let cands = [];
      const tot = Array.from(res.counts).reduce((a, b) => a + b, 0) || 1;
      for (let j = fixedCount; j < res.counts.length; j++) {
        const v = [res.C[j * 3], res.C[j * 3 + 1], res.C[j * 3 + 2]];
        const lin = linSpace ? v : fromSpace(v);
        cands.push({ lin, share: res.counts[j] / tot });
      }
      // For methods without a fixed substrate center, drop the cluster(s) that are the substrate.
      if (reserve && fixedCount === 0) {
        const sl = substrate.lab;
        const near = (c) => { const l = linToLab(clamp(c.lin[0], 0, 1), clamp(c.lin[1], 0, 1), clamp(c.lin[2], 0, 1)); return de76(l[0], l[1], l[2], sl[0], sl[1], sl[2]); };
        if (method === "mediancut") {
          let bi = 0, bd = Infinity;
          cands.forEach((c, i) => { const d = near(c); if (d < bd) { bd = d; bi = i; } });
          cands.splice(bi, 1);
        } else {
          cands = cands.filter((c) => near(c) > 8);
        }
      }
      cands = cands.slice(0, k);
      let inks = cands.map((c) => makeInk({ rgb: c.lin.map((v) => linToSrgb8(clamp(v, 0, 1))), share: c.share }));
      if (opts.snap && opts.library && opts.library.length) inks = snapToLibrary(inks, opts.library.map((s) => makeInk(s)));
      inks.sort((a, b) => (b.share || 0) - (a.share || 0));
      return {
        inks: uniqueNames(inks),
        info: `${PALETTE_METHODS[method]} on ${S.n} samples in ${linSpace ? "linear RGB" : space.toUpperCase()}` +
          (inks.length < k ? ` (found only ${inks.length} distinct colors)` : ""),
      };
    }

    /** Greedy one-to-one assignment of palette colors to the nearest library inks (ΔE2000). */
    function snapToLibrary(inks, library) {
      const pairs = [];
      inks.forEach((ink, i) => library.forEach((lib, j) => {
        pairs.push([de2000(ink.lab[0], ink.lab[1], ink.lab[2], lib.lab[0], lib.lab[1], lib.lab[2]), i, j]);
      }));
      pairs.sort((a, b) => a[0] - b[0]);
      const usedI = new Set(), usedJ = new Set(), out = inks.slice();
      for (const [, i, j] of pairs) {
        if (usedI.has(i) || usedJ.has(j)) continue;
        usedI.add(i); usedJ.add(j);
        out[i] = Object.assign({}, library[j], { share: inks[i].share });
      }
      return out;
    }

    // ------------------------------------------------------------------
    // Separation
    // ------------------------------------------------------------------

    const SEPARATION_METHODS = {
      index: "Index (hard assignment + dithering)",
      softmask: "Soft masks (distance-based)",
      unmix: "Physical unmixing (inverse print model)",
      layers: "Layer decomposition (barycentric / soft segmentation)",
    };

    function bayer8() {
      let m = [[0]];
      for (let s = 1; s < 8; s *= 2) {
        const n = [];
        for (let y = 0; y < s * 2; y++) {
          n.push([]);
          for (let x = 0; x < s * 2; x++) {
            const q = m[y % s][x % s] * 4;
            n[y].push(q + [[0, 2], [3, 1]][(y / s) | 0][(x / s) | 0]);
          }
        }
        m = n;
      }
      return m;
    }
    const BAYER = bayer8();
    const KERNELS = {
      floyd: [[1, 0, 7 / 16], [-1, 1, 3 / 16], [0, 1, 5 / 16], [1, 1, 1 / 16]],
      atkinson: [[1, 0, 1 / 8], [2, 0, 1 / 8], [-1, 1, 1 / 8], [0, 1, 1 / 8], [1, 1, 1 / 8], [0, 2, 1 / 8]],
      stucki: [[1, 0, 8 / 42], [2, 0, 4 / 42], [-2, 1, 2 / 42], [-1, 1, 4 / 42], [0, 1, 8 / 42], [1, 1, 4 / 42], [2, 1, 2 / 42],
        [-2, 2, 1 / 42], [-1, 2, 2 / 42], [0, 2, 4 / 42], [1, 2, 2 / 42], [2, 2, 1 / 42]],
    };

    async function indexSeparate(img, inks, substrate, o, channels, onProgress) {
      const { data, width: W, height: H } = img;
      const comps = img.components || 4;
      const N = inks.length;
      const cand = inks.map((k) => k.lab).concat([substrate.lab]); // index N = substrate (no ink)
      const M = cand.length;
      const dist = metricFn(o.metric);
      const dither = o.dither || "none";
      const lab = new Float64Array(3);
      const nearest = (L, a, b) => {
        let bi = 0, bd = Infinity;
        for (let j = 0; j < M; j++) { const d = dist(L, a, b, cand[j][0], cand[j][1], cand[j][2]); if (d < bd) { bd = d; bi = j; } }
        return bi;
      };
      if (dither === "none" || dither === "bayer") {
        const cache = W * H > 500000 && dither === "none" ? new Uint8Array(1 << 24) : null;
        for (let y = 0; y < H; y++) {
          for (let x = 0; x < W; x++) {
            const p = y * W + x, o4 = p * comps;
            if (comps === 4 && data[o4 + 3] < 128) continue;
            const r = data[o4], g = data[o4 + 1], b = data[o4 + 2];
            let idx;
            if (dither === "none") {
              const key = (r << 16) | (g << 8) | b;
              if (cache && cache[key]) idx = cache[key] - 1;
              else {
                linToLab(SRGB_LIN[r], SRGB_LIN[g], SRGB_LIN[b], lab);
                idx = nearest(lab[0], lab[1], lab[2]);
                if (cache) cache[key] = idx + 1;
              }
            } else {
              linToLab(SRGB_LIN[r], SRGB_LIN[g], SRGB_LIN[b], lab);
              let b1 = 0, b2 = 0, d1 = Infinity, d2v = Infinity;
              for (let j = 0; j < M; j++) {
                const d = dist(lab[0], lab[1], lab[2], cand[j][0], cand[j][1], cand[j][2]);
                if (d < d1) { d2v = d1; b2 = b1; d1 = d; b1 = j; } else if (d < d2v) { d2v = d; b2 = j; }
              }
              const A = cand[b1], B = cand[b2];
              const ex = B[0] - A[0], ey = B[1] - A[1], ez = B[2] - A[2];
              const len = ex * ex + ey * ey + ez * ez;
              const t = len > 0 ? clamp(((lab[0] - A[0]) * ex + (lab[1] - A[1]) * ey + (lab[2] - A[2]) * ez) / len, 0, 1) : 0;
              idx = t > (BAYER[y & 7][x & 7] + 0.5) / 64 ? b2 : b1;
            }
            if (idx < N) channels[idx][p] = 255;
          }
          if ((y & 63) === 63) { if (onProgress) onProgress(y / H); await yieldNow(); }
        }
        return;
      }
      const K = KERNELS[dither] || KERNELS.floyd;
      const pad = 2, stride = (W + 2 * pad) * 3;
      const rows = [new Float64Array(stride), new Float64Array(stride), new Float64Array(stride)];
      for (let y = 0; y < H; y++) {
        const rev = y & 1; // serpentine
        for (let xi = 0; xi < W; xi++) {
          const x = rev ? W - 1 - xi : xi;
          const p = y * W + x, o4 = p * comps;
          if (comps === 4 && data[o4 + 3] < 128) continue;
          linToLab(SRGB_LIN[data[o4]], SRGB_LIN[data[o4 + 1]], SRGB_LIN[data[o4 + 2]], lab);
          const e = (x + pad) * 3;
          const L = clamp(lab[0] + rows[0][e], -20, 120), a = clamp(lab[1] + rows[0][e + 1], -160, 160), b = clamp(lab[2] + rows[0][e + 2], -160, 160);
          const idx = nearest(L, a, b);
          if (idx < N) channels[idx][p] = 255;
          const eL = L - cand[idx][0], ea = a - cand[idx][1], eb = b - cand[idx][2];
          for (const [dx, dy, w] of K) {
            const xx = x + (rev ? -dx : dx);
            if (xx < 0 || xx >= W) continue;
            const q = (xx + pad) * 3, row = rows[dy];
            row[q] += eL * w; row[q + 1] += ea * w; row[q + 2] += eb * w;
          }
        }
        const r0 = rows[0];
        rows[0] = rows[1]; rows[1] = rows[2]; rows[2] = r0; r0.fill(0);
        if ((y & 63) === 63) { if (onProgress) onProgress(y / H); await yieldNow(); }
      }
    }

    function softMaskFn(inks, substrate, o) {
      const cand = inks.map((k) => k.lab).concat([substrate.lab]);
      const M = cand.length, N = inks.length;
      const dist = metricFn(o.metric);
      const kind = o.kind || "idw";
      const p = o.power || 3, sigma = o.sigma || 12, radius = o.radius == null ? 5 : +o.radius, fuzz = o.fuzziness || 25;
      const d = new Float64Array(M), w = new Float64Array(M);
      return function (lin, lab, warm, out) {
        let dmin = Infinity;
        for (let j = 0; j < M; j++) { d[j] = dist(lab[0], lab[1], lab[2], cand[j][0], cand[j][1], cand[j][2]); if (d[j] < dmin) dmin = d[j]; }
        let sum = 0;
        for (let j = 0; j < M; j++) {
          if (kind === "idw") w[j] = 1 / Math.pow(d[j] + 0.5, p);
          else if (kind === "softmax") w[j] = Math.exp(-(d[j] * d[j] - dmin * dmin) / (2 * sigma * sigma));
          else w[j] = clamp(1 - (d[j] - radius) / fuzz, 0, 1);
          sum += w[j];
        }
        const normalize = kind !== "falloff" || o.normalize;
        const div = normalize ? (sum > 0 ? sum : 1) : 1;
        const div2 = kind === "falloff" && o.normalize ? Math.max(1, sum) : div;
        for (let i = 0; i < N; i++) out[i] = w[i] / div2;
      };
    }

    function erode(src, W, H, r) {
      if (r <= 0) return src;
      const tmp = new Uint8Array(W * H), out = new Uint8Array(W * H);
      for (let y = 0; y < H; y++)
        for (let x = 0; x < W; x++) {
          let m = 255;
          for (let k = Math.max(0, x - r); k <= Math.min(W - 1, x + r); k++) { const v = src[y * W + k]; if (v < m) m = v; }
          tmp[y * W + x] = m;
        }
      for (let y = 0; y < H; y++)
        for (let x = 0; x < W; x++) {
          let m = 255;
          for (let k = Math.max(0, y - r); k <= Math.min(H - 1, y + r); k++) { const v = tmp[k * W + x]; if (v < m) m = v; }
          out[y * W + x] = m;
        }
      return out;
    }

    function resolvePreviewModel(method, o) {
      if (o.previewModel && o.previewModel !== "auto") return o.previewModel;
      if (method === "unmix") return (o.unmix && o.unmix.model) || "yn";
      if (method === "softmask") return o.softmask && o.softmask.kind === "falloff" && !o.softmask.normalize ? "yn" : "knockout";
      return "knockout";
    }

    /**
     * Separate an image into spot channels.
     * opts: {
     *   method: 'index'|'softmask'|'unmix'|'layers',
     *   substrate: ink spec (default white),
     *   index:    { metric: 'de76'|'de2000', dither: 'none'|'floyd'|'atkinson'|'stucki'|'bayer' },
     *   softmask: { kind: 'idw'|'softmax'|'falloff', metric, power, sigma, radius, fuzziness, normalize, grid },
     *   unmix:    { model: 'beer'|'yn'|'km', ynN, economy, maxInks, tac, grid },
     *   layers:   { kind: 'fcls'|'sparse', sparsity, grid },
     *   minDot: 0-1 (coverage below this is dropped), previewModel: 'auto'|model,
     *   underbase: { enabled, choke (px) }, composite: bool (default true)
     * }
     */
    async function separate(img, inkSpecs, opts, onProgress) {
      opts = opts || {};
      const t0 = Date.now();
      const progress = (stage, f) => onProgress && onProgress(stage, f);
      const inks = inkSpecs.map((s, i) => makeInk(s, "Ink " + (i + 1)));
      const substrate = makeInk(opts.substrate || "#ffffff", "Substrate");
      const N = inks.length;
      if (N === 0) throw new Error("No inks.");
      const { data, width: W, height: H } = img;
      const comps = img.components || 4;
      const channels = inks.map(() => new Uint8Array(W * H));
      const method = opts.method || "unmix";
      let info = SEPARATION_METHODS[method] || method;

      if (method === "index") {
        await indexSeparate(img, inks, substrate, opts.index || {}, channels, (f) => progress("Separating", f));
      } else {
        let fn, G;
        if (method === "softmask") {
          const o = opts.softmask || {};
          fn = softMaskFn(inks, substrate, o);
          G = o.grid || 33;
        } else if (method === "unmix") {
          const o = opts.unmix || {};
          const model = buildModel(o.model || "yn", inks, substrate, o);
          const solver = createUnmixer(model, o);
          fn = (lin, lab, warm, out) => solver.solve(lab, warm, out);
          G = o.grid || 17;
          info += " · " + MODELS[model.kind];
        } else if (method === "layers") {
          const o = opts.layers || {};
          const ls = createLayerSolver(inks, substrate, { sparsity: o.kind === "sparse" ? (o.sparsity == null ? 0.05 : o.sparsity) : 0 });
          const w = new Float64Array(N + 1), warmW = new Float64Array(N + 1);
          // LUT stores the N ink weights; keep the full weight vector for warm starts
          let last = null;
          fn = (lin, lab, warm, out) => {
            if (warm && last) warmW.set(last);
            ls.solve(lin, warm && last ? warmW : null, w);
            last = last || new Float64Array(N + 1);
            last.set(w);
            for (let i = 0; i < N; i++) out[i] = w[i + 1];
          };
          G = o.grid || 17;
        } else throw new Error("Unknown separation method: " + method);

        const lut = await buildLUT(G, N, fn, (f) => progress("Building lookup table", f));
        const out = new Float64Array(N);
        for (let y = 0; y < H; y++) {
          for (let x = 0; x < W; x++) {
            const p = y * W + x, o4 = p * comps;
            if (comps === 4 && data[o4 + 3] < 128) continue;
            lutLookup(lut, G, N, data[o4], data[o4 + 1], data[o4 + 2], out);
            for (let i = 0; i < N; i++) channels[i][p] = Math.round(clamp(out[i], 0, 1) * 255);
          }
          if ((y & 127) === 127) { progress("Applying", y / H); await yieldNow(); }
        }
      }

      const minDot = Math.round(clamp(opts.minDot || 0, 0, 1) * 255);
      if (minDot > 0) for (const ch of channels) for (let p = 0; p < ch.length; p++) if (ch[p] < minDot) ch[p] = 0;

      let underbase = null;
      if (opts.underbase && opts.underbase.enabled) {
        const base = new Uint8Array(W * H);
        for (const ch of channels) for (let p = 0; p < base.length; p++) if (ch[p] > base[p]) base[p] = ch[p];
        underbase = erode(base, W, H, Math.round(opts.underbase.choke || 0));
      }

      const coverage = channels.map((ch) => { let s = 0; for (let p = 0; p < ch.length; p++) s += ch[p]; return s / (255 * ch.length); });
      const result = {
        width: W, height: H, inks, substrate, channels, underbase, coverage, method, info,
        previewModel: resolvePreviewModel(method, opts), stats: null, composite: null, deltaE: null,
      };
      if (opts.composite !== false) {
        progress("Simulating print", 0);
        const pm = buildModel(result.previewModel, inks, substrate, opts.unmix || {});
        const sim = simulate(img, result, pm, opts.reportMetric || (W * H > 4e6 ? "de76" : "de2000"));
        result.composite = sim.composite;
        result.deltaE = sim.deltaE;
        result.stats = sim.stats;
      }
      result.ms = Date.now() - t0;
      return result;
    }

    /** Render the simulated print and the ΔE map against the original. */
    function simulate(img, res, model, metric) {
      const { width: W, height: H, channels, underbase, inks, substrate } = res;
      const { data } = img;
      const comps = img.components || 4;
      const N = inks.length;
      const comp = new Uint8ClampedArray(W * H * 4), dE = new Float32Array(W * H);
      const c = new Float64Array(N), lin = new Float64Array(3), s = new Float64Array(3), l1 = new Float64Array(3), l2 = new Float64Array(3);
      const dist = metricFn(metric);
      const hist = new Float64Array(1001);
      let sum = 0, max = 0, cnt = 0;
      for (let p = 0; p < W * H; p++) {
        for (let i = 0; i < N; i++) c[i] = channels[i][p] / 255;
        if (underbase) { const u = underbase[p] / 255; for (let ch = 0; ch < 3; ch++) s[ch] = substrate.lin[ch] * (1 - u) + u; }
        else s.set(substrate.lin);
        model.forward(c, s, lin);
        comp[p * 4] = linToSrgb8(lin[0]); comp[p * 4 + 1] = linToSrgb8(lin[1]); comp[p * 4 + 2] = linToSrgb8(lin[2]); comp[p * 4 + 3] = 255;
        const o = p * comps;
        if (comps === 4 && data[o + 3] < 128) continue;
        linToLab(SRGB_LIN[data[o]], SRGB_LIN[data[o + 1]], SRGB_LIN[data[o + 2]], l1);
        linToLab(clamp(lin[0], 0, 1), clamp(lin[1], 0, 1), clamp(lin[2], 0, 1), l2);
        const d = dist(l1[0], l1[1], l1[2], l2[0], l2[1], l2[2]);
        dE[p] = d; sum += d; cnt++; if (d > max) max = d;
        hist[Math.min(1000, Math.round(d * 10))]++;
      }
      let acc = 0, p95 = 0;
      for (let i = 0; i <= 1000; i++) { acc += hist[i]; if (acc >= 0.95 * cnt) { p95 = i / 10; break; } }
      return { composite: comp, deltaE: dE, stats: { meanDE: cnt ? sum / cnt : 0, p95DE: p95, maxDE: max, metric } };
    }

    // ------------------------------------------------------------------
    // Visualization helpers
    // ------------------------------------------------------------------

    /** RGBA preview of one channel: 'ink' = ink on substrate, 'film' = black-on-white positive. */
    function renderChannel(channel, ink, substrate, W, H, mode) {
      const out = new Uint8ClampedArray(W * H * 4);
      ink = makeInk(ink); substrate = makeInk(substrate || "#ffffff");
      for (let p = 0; p < W * H; p++) {
        const c = channel[p] / 255;
        if (mode === "film") {
          const v = 255 - channel[p];
          out[p * 4] = out[p * 4 + 1] = out[p * 4 + 2] = v;
        } else {
          for (let ch = 0; ch < 3; ch++) out[p * 4 + ch] = linToSrgb8(substrate.lin[ch] * (1 - c + c * ink.lin[ch]));
        }
        out[p * 4 + 3] = 255;
      }
      return out;
    }

    /** RGBA heat map of a ΔE array (0 black → red → yellow → white at maxDE). */
    function renderHeatmap(dE, W, H, maxDE) {
      maxDE = maxDE || 20;
      const out = new Uint8ClampedArray(W * H * 4);
      for (let p = 0; p < W * H; p++) {
        const t = clamp(dE[p] / maxDE, 0, 1) * 3;
        out[p * 4] = Math.round(255 * clamp(t, 0, 1));
        out[p * 4 + 1] = Math.round(255 * clamp(t - 1, 0, 1));
        out[p * 4 + 2] = Math.round(255 * clamp(t - 2, 0, 1));
        out[p * 4 + 3] = 255;
      }
      return out;
    }

    /**
     * Synthetic test image: smooth fields of known inks printed with the
     * Yule–Nielsen model on a substrate, plus flat shapes. Returns {img, inks, truth}.
     */
    function makeTestImage(W, H, inkSpecs, substrate) {
      inkSpecs = inkSpecs || ["#e03c31", "#ffd700", "#1e3f9b", "#231f20"];
      const inks = inkSpecs.map((s) => makeInk(s));
      const sub = makeInk(substrate || "#ffffff");
      const model = buildModel("yn", inks, sub, {});
      const N = inks.length;
      const data = new Uint8ClampedArray(W * H * 4);
      const truth = inks.map(() => new Float32Array(W * H));
      const c = new Float64Array(N), lin = new Float64Array(3);
      for (let y = 0; y < H; y++)
        for (let x = 0; x < W; x++) {
          const u = x / (W - 1), v = y / (H - 1);
          c.fill(0);
          if (v < 0.5) {
            // gradient band: each quarter mixes two neighbouring inks
            const q = Math.min(N - 1, Math.floor(u * N));
            const f = u * N - q;
            c[q] = clamp(1 - f + 0.2, 0, 1) * (v * 2);
            c[(q + 1) % N] = clamp(f, 0, 1) * (v * 2) * 0.8;
          } else {
            // flat blobs + a dark ink ramp
            const cx = [0.2, 0.45, 0.7], cy = 0.72;
            for (let k = 0; k < 3; k++) if ((u - cx[k]) ** 2 + (v - cy) ** 2 < 0.012) c[k % N] = 1;
            if (v > 0.9) c[N - 1] = u;
          }
          for (let i = 0; i < N; i++) truth[i][y * W + x] = c[i];
          model.forward(c, null, lin);
          const p = (y * W + x) * 4;
          data[p] = linToSrgb8(lin[0]); data[p + 1] = linToSrgb8(lin[1]); data[p + 2] = linToSrgb8(lin[2]); data[p + 3] = 255;
        }
      return { img: { data, width: W, height: H, components: 4 }, inks, truth };
    }

    return {
      version: "0.1.0",
      // color
      srgbToLinF, linToSrgb8, linToLab, labToLin, linToOklab, oklabToLin, de76, de2000, hexToRgb, rgbToHex,
      // inks & models
      makeInk, nameColor, GENERIC_LIBRARY, MODELS, buildModel, parseSwatchFile, inkFromDescriptor,
      // solvers
      createUnmixer, createLayerSolver, projectSimplex, buildLUT, lutLookup,
      // pipeline
      PALETTE_METHODS, SEPARATION_METHODS, selectPalette, snapToLibrary, separate, simulate,
      // viz & test
      renderChannel, renderHeatmap, makeTestImage,
    };
  }
);
