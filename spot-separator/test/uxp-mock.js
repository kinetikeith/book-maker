/* Minimal mock of the Photoshop UXP API, for exercising the plugin panel in a browser.
 * Used by test/plugin-ui-test.js (Playwright). Records every Photoshop call in window.__calls. */
(function () {
  const calls = (window.__calls = []);
  let nextId = 100;
  function makeImage(W, H) {
    // simple scene: white background, red/yellow/blue ramps
    const d = new Uint8Array(W * H * 3);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const p = (y * W + x) * 3, u = x / W, v = y / H;
      const band = Math.floor(u * 3);
      const col = [[224, 60, 49], [255, 215, 0], [30, 63, 155]][band];
      for (let c = 0; c < 3; c++) d[p + c] = Math.round(255 + (col[c] - 255) * v);
    }
    return d;
  }
  const doc = { id: 1, name: "test.psd", width: 900, height: 600, resolution: 300 };
  const app = { activeDocument: doc, documents: { add: async (o) => { calls.push(["documents.add", o]); const nd = { id: nextId++, name: o.name, width: o.width, height: o.height }; app.activeDocument = nd; return nd; } } };
  const imaging = {
    getPixels: async (o) => {
      calls.push(["getPixels", o]);
      const W = o.targetSize ? o.targetSize.width : doc.width, H = o.targetSize ? o.targetSize.height : doc.height;
      const data = makeImage(W, H);
      return { imageData: { width: W, height: H, components: 3, getData: async () => data, dispose() {} }, sourceBounds: {} };
    },
    createImageDataFromBuffer: async (buf, o) => { calls.push(["createImageDataFromBuffer", { ...o, length: buf.length }]); return { buf, ...o, dispose() {} }; },
    encodeImageData: async (o) => { calls.push(["encodeImageData", { w: o.imageData.width, h: o.imageData.height }]); return "R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw=="; },
    putSelection: async (o) => {
      let sum = 0; for (const v of o.imageData.buf) sum += v;
      calls.push(["putSelection", { documentID: o.documentID, mean: sum / o.imageData.buf.length / 255 }]);
    },
  };
  const action = {
    batchPlay: async (descs) => {
      for (const d of descs) calls.push(["batchPlay", d]);
      return descs.map((d) => {
        if (d._obj === "showColorPicker") return { value: true, RGBFloatColor: { red: 0.1, grain: 0.6, blue: 0.3 } };
        if (d._obj === "get" && d._target[0]._property === "foregroundColor")
          return { foregroundColor: { _obj: "bookColor", book: "Test Spot Book", name: "TEST Process Blue C", bookID: 4242 } };
        return {};
      });
    },
  };
  // Foreground set by clicking a book-color swatch: Photoshop reports an approximate Lab
  app.foregroundColor = { lab: { l: 44.3, a: -7.2, b: -51.8 }, rgb: { hexValue: "1f6fb0" } };
  // File picker returns fixtures passed in by the test as base64 (window.__fixtures = [{name, b64}])
  const uxp = {
    storage: {
      formats: { binary: "binary" },
      localFileSystem: {
        getFileForOpening: async (o) => {
          calls.push(["getFileForOpening", o]);
          return (window.__fixtures || []).map((f) => ({
            name: f.name,
            read: async () => Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0)).buffer,
          }));
        },
      },
    },
  };
  const core = { executeAsModal: async (fn, o) => { calls.push(["executeAsModal", o.commandName]); return fn({ reportProgress() {} }); } };
  const constants = { NewDocumentMode: { RGB: "RGBColorMode" }, DocumentFill: { WHITE: "white" } };
  window.require = (name) => {
    if (name === "photoshop") return { app, core, action, imaging, constants };
    if (name === "uxp") return uxp;
    throw new Error("no module " + name);
  };
})();
