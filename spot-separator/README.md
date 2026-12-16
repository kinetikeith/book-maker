# Spot Separator

A prototype for separating an RGB or Lab image into a small number of spot colors.
It has three parts that share one algorithm core (`core/spotsep.js`, plain JavaScript,
no dependencies):

| Part | What it is |
|---|---|
| `prototype/` | A browser test bench: load an image, try every strategy, compare results, export channels. |
| `uxp-plugin/` | A Photoshop panel (UXP) that reads the open document and writes **spot channels**. |
| `test/` | Node tests for the algorithms, plus a Playwright test of the plugin panel against a mock Photoshop API. |

## Running the prototype

Open `prototype/index.html` in Chrome, Edge or Firefox. It needs no server or install.

1. **Open image…** (or drop one onto the page), or click **Test image** for a synthetic image made from 4 known inks.
2. Set the substrate (paper/garment) color.
3. Choose a palette method and click **Suggest palette**. You can edit, add or remove inks, and save or load palettes as JSON.
4. Choose a separation strategy and click **Separate**. **Compare all** runs every strategy on the current palette and lists the color error, total ink and time for each.
5. Export the channels as PNG film positives (black = 100% ink) or the simulated print.

Hover over an image to read the ink percentages and ΔE at that pixel.

## Choosing inks from swatches

Both the prototype and the plugin can load swatch files and pick inks from them:

| File | Where it comes from |
|---|---|
| `.aco` | Photoshop's Swatches panel menu → **Export Selected Swatches…** |
| `.ase` | Swatches panel menu → **Export Swatches for Exchange…**, or Illustrator/InDesign |
| `.acb` | Photoshop color books (`Presets/Color Books` in the Photoshop folder of older versions, or books you have from a vendor) |

You can load several files at once. Click a swatch to add it as an ink, filter by name, or snap a
suggested palette to the loaded swatches. The library is remembered between sessions. Lab
swatches (color books and Lab `.aco`/`.ase` entries) keep their exact Lab values, so a spot
channel is created with exactly that color and named after the swatch, e.g. "PANTONE 185 C".
CMYK swatches are converted to RGB without a color profile, so their colors are approximate.

The plugin adds two ways to pick an ink from inside Photoshop:
* **Color Picker…** opens Photoshop's Color Picker, including its **Color Libraries** button.
  Clicking an ink's swatch in the palette opens the picker to change that ink.
* **Foreground** adds the current foreground color: click a swatch in the Swatches panel, then
  click **Foreground**. If that color matches a loaded swatch (by book-color name, or within
  ΔE2000 1), the swatch's name and exact Lab are used.

## Strategies

### Palette selection
| Option | Algorithm |
|---|---|
| K-means++ | Lloyd's k-means with k-means++ seeding in CIELAB or OKLab. The substrate is a fixed cluster, so it never becomes an ink. |
| Median cut | Recursive box splitting at the median of the axis with the most variance. |
| Fuzzy c-means | Soft cluster memberships (m = 2), seeded from k-means. |
| Mean-shift | Gaussian-kernel mode seeking on a binned histogram. Finds the dominant colors; *bandwidth* sets how far apart they must be, and it may return fewer than requested. |
| Hull / archetypal | Archetypal analysis in linear RGB: finds palette colors whose convex hull covers the image, so every pixel can be mixed from them (the idea in Tan et al. 2016/2018). *Tightness* pulls the palette toward actual image colors. |
| Manual | Type the inks or load them. |
| Snap to | After any method, replaces each color with the nearest unused swatch (ΔE2000) from your loaded swatch files, or from a text library. **Snap now** does the same to the current palette. |

### Separation
| Strategy | Options | How it works |
|---|---|---|
| **Index** | ΔE76 / ΔE2000, Floyd–Steinberg, Atkinson, Stucki, Bayer, none | Each pixel gets exactly one ink, or the substrate. Error diffusion runs in Lab with serpentine scanning. Bayer dithers between the two nearest inks. |
| **Soft masks** | inverse distance (power p), Gaussian/softmax (σ), Color-Range-style falloff (radius, fuzziness) | Each ink's coverage depends on its color distance to the pixel. Fast and intuitive, but not physically based. |
| **Physical unmixing** | print model, ink economy, max inks per pixel, total ink limit | Solves for the coverages whose *printed* color best matches the pixel: bounded Levenberg–Marquardt on ΔE² in CIELAB, plus an L1 "ink economy" term, with several starting points. |
| **Layer decomposition** | convex/barycentric (FCLS), sparse soft segmentation (λ) | Weights on the simplex over the substrate and inks in linear RGB (generalized barycentric coordinates). The sparse variant adds a concentration term, as in Aksoy et al. 2017, so each pixel uses fewer layers. |

### Print models (used by unmixing and by the preview)
| Model | Formula (per R, G, B band) | Suits |
|---|---|---|
| Beer–Lambert | R = s · Π tᵢ^cᵢ (densities add) | contone / transparent dyes |
| Yule–Nielsen halftone | R = s · Π (1 − cᵢ + cᵢ·tᵢ^(1/n))ⁿ | halftoned transparent inks that overprint. This is the YN-modified Neugebauer model with Demichel weights; with multiplicative overprint primaries the 2ᴺ-term sum reduces to this product. |
| Kubelka–Munk | K/S of the mix = coverage-weighted K/S | opaque inks such as plastisol (3-band approximation) |
| Knockout | R = (1 − Σc)·s + Σ cᵢ·tᵢ·s | inks that never overlap (index, layers) |

`tᵢ` is the ink's reflectance printed solid on white, and `s` is the substrate's reflectance.

### Speed
The smooth strategies are solved once on a 3D lookup table over 8-bit RGB (9³–33³ grid
points, each warm-started from its neighbor so the result stays smooth). Each pixel is then
read from the table by tetrahedral interpolation, so a 24 MP image costs only a few seconds
regardless of how expensive the solver is.

### Other options
* **Min dot %**: coverage below this is dropped, which removes stray speckle from screens.
* **White underbase**: the per-pixel maximum of all ink coverages, choked by *n* px. It is added as the first channel, and the preview prints the inks over it.
* **Preview model**: "Auto" uses the model the strategy assumes. You can override it to see, for example, how soft-mask separations would print with overprinting.

## Photoshop plugin

### Installing
Plugins that aren't from Adobe's marketplace are loaded with Adobe's free **UXP Developer Tool**:

1. In Photoshop: **Settings → Plugins → Enable Developer Mode**, then restart Photoshop.
2. Install **UXP Developer Tools** from the Creative Cloud desktop app (it's listed under *All apps*).
3. In UXP Developer Tool: **Add Plugin…** → select `uxp-plugin/manifest.json` → **Load**.
4. In Photoshop: **Plugins → Spot Separator**.

Alternatively, double-click `dist/spot-separator.ccx`. Creative Cloud installs `.ccx` packages,
but it may warn about, or refuse, a package that isn't from the marketplace.

Requires Photoshop 2024 (25.0) or later, because it uses the Imaging API.

### Using the plugin
1. Open an image (RGB, Lab, CMYK, 8- or 16-bit; it is read as 8-bit sRGB) and click **Analyze document**.
2. **Suggest palette**, or add inks with **Color Picker…**, **Foreground**, or by clicking swatches in the swatch library.
3. Pick a strategy and click **Preview**. This runs on a 480 px copy and shows the simulated print, the ΔE map and each ink's coverage.
4. **Create spot channels** runs the separation at full resolution. It then creates one spot channel per ink, named after the ink with its Lab color, in a new white document or in the current one. A white underbase, if enabled, comes first with 100% solidity.

Each channel is written by loading the coverage map as a selection (`imaging.putSelection`)
and filling the new spot channel with black (100% ink). Partially selected pixels get
proportional ink.

## Development

```bash
cd spot-separator
npm test                       # algorithm tests (Node 18+)
node test/plugin-ui-test.js    # plugin panel against a mock Photoshop API (needs Playwright)
npm run build-plugin           # copy core into uxp-plugin/ and rebuild dist/spot-separator.ccx
```

`uxp-plugin/spotsep.js` is a copy of `core/spotsep.js`, because a UXP plugin can only load
files inside its own folder. `npm test` fails if the two differ.

## Known limitations and next steps
* **The plugin has not yet run inside real Photoshop.** It has only been run against a mock that records its API calls. The most likely places to need adjustment are the `spotColorChannel` descriptor, the `putSelection` + fill step, and what Photoshop's Color Picker returns for a Color Libraries pick.
* `.aco` parsing follows Adobe's published format but has only been tested with generated files; `.ase` and `.acb` were tested with files from independent tools.
* Input is converted to sRGB, so colors in a wide-gamut Lab image outside sRGB are clipped. Reading Lab directly through the Imaging API would fix this.
* Ink colors are entered as RGB hex. Measured Lab values or spectral data (CxF) would improve accuracy, and Kubelka–Munk in particular should be spectral.
* Overprint colors are predicted from the single-ink colors; a printer would measure them from a test chart.
* Halftone screening, trapping/choking between inks, and print order are left to Photoshop or the RIP.
* Automatic palettes from clustering tend to pick mixed colors in gradient-heavy images. Mean-shift and hull methods find the "pure" inks better; snapping to a library helps too.
