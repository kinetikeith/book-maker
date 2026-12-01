import { Object3D, Texture, Vector3 } from "three";
import { buildSceneData, SceneData } from "./sceneData.ts";
import {
  DEFAULT_LIGHT_ANGLES,
  DEFAULT_LIGHT_RADIUS,
  DEFAULT_SHADOW_LIGHT,
  DEFAULT_SHADOW_SPREAD,
  lightPositions,
  shadowSpreadForRadius,
  unoccludedGroundLight,
} from "../scene/lighting.ts";

const defaultLights = lightPositions(
  DEFAULT_LIGHT_ANGLES.azimuth,
  DEFAULT_LIGHT_ANGLES.elevation,
);
import {
  cameraBasis,
  Margins,
  measureBookMargins,
  OrthoCamera,
} from "../scene/framing.ts";

import {
  blurShader,
  displayShader,
  MAX_TEXTURES,
  traceShader,
} from "./shaders.ts";

export type PathTracerCamera = OrthoCamera;

export interface PathTracerSettings {
  /** Point light (candela, like three.js PointLight with decay 2). */
  keyLightPosition: Vector3;
  keyLightIntensity: number;
  keyLightRadius: number;
  /**
   * Ground shadow, modelled on drei's <AccumulativeShadows> +
   * <RandomizedLight> used by the WebGL renderer: directional lights jittered
   * inside a cube of side `shadowLightSpread` around `shadowLightPosition`,
   * mixed with uniform sky light in proportion `groundShadowAmbient`.
   */
  shadowLightPosition: Vector3;
  shadowLightSpread: number;
  /** Uniform sky radiance (linear RGB). */
  environment: [number, number, number];
  groundHeight: number;
  groundAlbedo: number;
  groundShadowAmbient: number;
  /**
   * Same role as AccumulativeShadows' alphaTest: shadow alpha =
   * 1 - 3 * light / alphaTest. The WebGL view uses 0.99, which shows only
   * strongly occluded ground; higher values give a larger, darker shadow.
   * Unoccluded ground has light ~0.73, so keep this below ~2.1 or the whole
   * ground plane starts to darken.
   */
  groundShadowAlphaTest: number;
  groundShadowOpacity: number;
  maxBounces: number;
  maxSamples: number;
  exposure: number;
  /** ACES filmic tone mapping instead of a plain clamp. */
  acesToneMapping: boolean;
  /**
   * 2D inner shadow along the inside of the book's silhouette, so white
   * books stay distinct from a white background. Radius is a fraction of the
   * larger image dimension (kept below 0.02); opacity is the darkening at
   * full strength. It changes only the book's colour, never the ground shadow.
   */
  /**
   * Bias of the smoothstep edge mask that fades the ground shadow and
   * reflection out towards the image edges, in (0, 1). 0.5 = plain
   * smoothstep; higher keeps more near the edges, lower fades sooner.
   */
  edgeMaskBias: number;
  innerShadowRadius: number;
  /**
   * Glossy reflection of the book in the ground. Roughness uses Blender's
   * convention (GGX alpha = roughness^2); strength scales the Fresnel-weighted
   * reflection (1 = physically based for a dielectric of the given IOR).
   */
  groundReflectionRoughness: number;
  groundReflectionStrength: number;
  groundReflectionIor: number;
  innerShadowOpacity: number;
  contrast: number;
}

export const defaultSettings: PathTracerSettings = {
  keyLightPosition: defaultLights.key,
  // Calibrated so that, at the default lighting (azimuth -9, elevation 72,
  // radius 0.45), the brightest surface of a white perfect-bound or
  // spiral-bound book (the top of the pages) stays just below clipping.
  keyLightIntensity: 6000,
  keyLightRadius: DEFAULT_LIGHT_RADIUS,
  shadowLightPosition: defaultLights.shadow,
  shadowLightSpread: shadowSpreadForRadius(DEFAULT_LIGHT_RADIUS),
  environment: [0.12, 0.12, 0.12],
  groundHeight: -0.5,
  groundAlbedo: 0.1,
  groundShadowAmbient: 0.5,
  groundShadowAlphaTest: 1.6,
  groundShadowOpacity: 1,
  maxBounces: 4,
  maxSamples: 512,
  // Calibrated so a cover facing the camera reproduces its artwork's
  // colours, as the WebGL renderer does.
  exposure: 0.85,
  acesToneMapping: false,
  edgeMaskBias: 0.5,
  innerShadowRadius: 0.006,
  groundReflectionRoughness: 0.35,
  groundReflectionStrength: 1,
  groundReflectionIor: 1.5,
  innerShadowOpacity: 0.15,
  contrast: 0.1,
};

export function isWebGPUAvailable(): boolean {
  return typeof navigator !== "undefined" && "gpu" in navigator;
}

const contextOwners = new WeakMap<GPUCanvasContext, PathTracer>();

let devicePromise: Promise<GPUDevice> | null = null;

/** One device shared by all tracers; recreated if it is ever lost. */
function getDevice(): Promise<GPUDevice> {
  devicePromise ??= (async () => {
    if (!isWebGPUAvailable()) throw new Error("WebGPU is not available");
    const adapter = await navigator.gpu.requestAdapter({
      powerPreference: "high-performance",
    });
    if (!adapter) throw new Error("No WebGPU adapter found");
    const device = await adapter.requestDevice({
      requiredLimits: {
        maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
        maxBufferSize: adapter.limits.maxBufferSize,
        maxTextureDimension2D: adapter.limits.maxTextureDimension2D,
      },
    });
    device.lost.then((info) => {
      console.error("WebGPU device lost:", info.message);
      devicePromise = null;
    });
    device.onuncapturederror = (event) =>
      console.error("WebGPU error:", event.error.message);
    return device;
  })();
  devicePromise.catch(() => (devicePromise = null));
  return devicePromise;
}

/** GPU time we aim for per dispatch: long enough to be efficient, short enough to stay responsive. */
const TARGET_DISPATCH_MS = 30;
const MAX_SAMPLES_PER_DISPATCH = 16;

/**
 * Progressive WebGPU path tracer for small three.js scenes.
 *
 * Usage: `const tracer = await PathTracer.create(canvas)`, then
 * `tracer.setScene(...)` / `tracer.setCamera(...)` / `tracer.setSize(...)`;
 * rendering runs continuously until `settings.maxSamples` is reached.
 */
export class PathTracer {
  readonly device: GPUDevice;
  readonly canvas: HTMLCanvasElement;
  private readonly context: GPUCanvasContext;
  private readonly canvasFormat: GPUTextureFormat;

  private readonly tracePipeline: GPUComputePipeline;
  private readonly silhouettePipeline: GPUComputePipeline;
  private readonly blurPipeline: GPUComputePipeline;
  private readonly blurUniforms: [GPUBuffer, GPUBuffer];
  /** Book coverage, then (after the blur) the inner-shadow amount. */
  private innerShadowBuffer: GPUBuffer | null = null;
  private blurTempBuffer: GPUBuffer | null = null;
  private innerShadowDirty = true;
  private readonly displayPipeline: GPURenderPipeline;
  private readonly readbackPipeline: GPURenderPipeline;
  private readonly sampler: GPUSampler;
  private readonly placeholderTexture: GPUTexture;
  private readonly traceUniforms: GPUBuffer;
  private readonly displayUniforms: GPUBuffer;

  private sceneBuffers: GPUBuffer[] = [];
  private sceneTextures: GPUTexture[] = [];
  private sceneBindGroup: GPUBindGroup | null = null;
  private textureBindGroup: GPUBindGroup | null = null;
  private accumBuffer: GPUBuffer | null = null;
  private displayBindGroup: GPUBindGroup | null = null;
  private triangleCount = 0;

  private width = 1;
  private height = 1;
  private camera: PathTracerCamera | null = null;
  private sceneRoot: Object3D | null = null;
  private margins: Margins | null = null;
  settings: PathTracerSettings = { ...defaultSettings };

  private frame = 0;
  private samplesPerDispatch = 1;
  private rowsPerDispatch = 32;
  /** Next row to trace in the current pass, and that pass's samples per pixel. */
  private passRow = 0;
  private passSpp = 1;
  private samples = 0;
  private running = false;
  private disposed = false;
  private rafHandle = 0;

  /** Called whenever the sample count changes (for progress display). */
  onProgress: ((samples: number, maxSamples: number) => void) | null = null;
  /** Called if rendering fails; the tracer stops itself first. */
  onError: ((error: unknown) => void) | null = null;

  static async create(canvas: HTMLCanvasElement): Promise<PathTracer> {
    const device = await getDevice();
    return new PathTracer(device, canvas);
  }

  private constructor(device: GPUDevice, canvas: HTMLCanvasElement) {
    this.device = device;
    this.canvas = canvas;
    const context = canvas.getContext("webgpu");
    if (!context) throw new Error("Could not create a WebGPU canvas context");
    this.context = context;
    this.canvasFormat = navigator.gpu.getPreferredCanvasFormat();
    this.configureContext();

    const traceModule = device.createShaderModule({ code: traceShader });
    this.tracePipeline = device.createComputePipeline({
      layout: "auto",
      compute: { module: traceModule, entryPoint: "main" },
    });
    this.silhouettePipeline = device.createComputePipeline({
      layout: "auto",
      compute: { module: traceModule, entryPoint: "silhouette" },
    });
    this.blurPipeline = device.createComputePipeline({
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: blurShader }),
        entryPoint: "main",
      },
    });
    const blurUniform = () =>
      device.createBuffer({
        size: 32,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
    this.blurUniforms = [blurUniform(), blurUniform()];

    const displayModule = device.createShaderModule({ code: displayShader });
    const makeDisplayPipeline = (
      format: GPUTextureFormat,
      premultiplied: boolean,
    ) =>
      device.createRenderPipeline({
        layout: "auto",
        vertex: { module: displayModule, entryPoint: "vs" },
        fragment: {
          module: displayModule,
          entryPoint: "fs",
          targets: [{ format }],
          constants: { PREMULTIPLIED: premultiplied ? 1 : 0 },
        },
        primitive: { topology: "triangle-list" },
      });
    this.displayPipeline = makeDisplayPipeline(this.canvasFormat, true);
    this.readbackPipeline = makeDisplayPipeline("rgba8unorm", false);

    this.sampler = device.createSampler({
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });

    this.placeholderTexture = device.createTexture({
      size: [1, 1],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture: this.placeholderTexture },
      new Uint8Array([255, 255, 255, 255]),
      { bytesPerRow: 4 },
      [1, 1],
    );

    this.traceUniforms = device.createBuffer({
      size: 224,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.displayUniforms = device.createBuffer({
      size: 48,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }

  get sampleCount(): number {
    return this.samples;
  }

  /** Replaces the scene. `root` is flattened to triangles immediately. */
  setScene(root: Object3D) {
    this.sceneRoot = root;
    this.margins = null;
    const data = buildSceneData(root, MAX_TEXTURES);
    this.uploadScene(data);
    this.reset();
  }

  setCamera(camera: PathTracerCamera) {
    this.camera = camera;
    this.margins = null;
    this.reset();
  }

  setSize(width: number, height: number) {
    width = Math.max(1, Math.round(width));
    height = Math.max(1, Math.round(height));
    if (width === this.width && height === this.height && this.accumBuffer)
      return;
    this.width = width;
    this.margins = null;
    this.samplesPerDispatch = 1;
    this.rowsPerDispatch = 32;
    this.height = height;
    this.canvas.width = width;
    this.canvas.height = height;

    this.accumBuffer?.destroy();
    this.accumBuffer = this.device.createBuffer({
      size: width * height * 16,
      usage: GPUBufferUsage.STORAGE,
    });
    this.innerShadowBuffer?.destroy();
    this.blurTempBuffer?.destroy();
    const maskBuffer = () =>
      this.device.createBuffer({
        size: width * height * 4,
        usage: GPUBufferUsage.STORAGE,
      });
    this.innerShadowBuffer = maskBuffer();
    this.blurTempBuffer = maskBuffer();
    this.sceneBindGroup = null;
    this.displayBindGroup = null;
    this.reset();
  }

  updateSettings(settings: Partial<PathTracerSettings>) {
    this.settings = { ...this.settings, ...settings };
    this.reset();
  }

  /** Restarts accumulation (call after any change). */
  reset() {
    this.frame = 0;
    this.samples = 0;
    this.passRow = 0;
    this.innerShadowDirty = true;
    this.onProgress?.(0, this.settings.maxSamples);
    this.start();
  }

  private start() {
    if (this.running || this.disposed) return;
    this.running = true;
    this.rafHandle = requestAnimationFrame(this.tick);
  }

  /**
   * (Re)claims the canvas. A canvas has a single WebGPU context, so if a
   * second tracer is created on the same canvas (React StrictMode mounts
   * effects twice), the most recent one owns it and the other must not
   * unconfigure it when disposed.
   */
  private configureContext() {
    this.context.configure({
      device: this.device,
      format: this.canvasFormat,
      alphaMode: "premultiplied",
    });
    contextOwners.set(this.context, this);
  }

  private currentCanvasView(): GPUTextureView {
    try {
      return this.context.getCurrentTexture().createView();
    } catch {
      // The context was unconfigured (or never configured); reclaim it once.
      this.configureContext();
      return this.context.getCurrentTexture().createView();
    }
  }

  private tick = async () => {
    if (this.disposed) return;
    if (!this.ready() || this.samples >= this.settings.maxSamples) {
      this.running = false;
      return;
    }
    try {
      await this.step();
    } catch (error) {
      this.running = false;
      if (this.disposed) return;
      console.error("Path tracer stopped:", error);
      this.onError?.(error);
      return;
    }
    if (this.disposed) return;
    this.rafHandle = requestAnimationFrame(this.tick);
  };

  private async step() {
    const start = performance.now();
    const rows = this.renderBand();
    // Don't queue more GPU work than the GPU can finish, and adapt the
    // amount of work per dispatch to how fast this GPU actually is.
    await this.device.queue.onSubmittedWorkDone();
    const elapsed = performance.now() - start;
    if (elapsed < TARGET_DISPATCH_MS / 2) {
      if (this.rowsPerDispatch < this.height)
        this.rowsPerDispatch = Math.min(this.height, this.rowsPerDispatch * 2);
      else if (this.passRow === 0)
        this.samplesPerDispatch = Math.min(
          MAX_SAMPLES_PER_DISPATCH,
          this.samplesPerDispatch * 2,
        );
    } else if (elapsed > TARGET_DISPATCH_MS * 2) {
      if (this.samplesPerDispatch > 1)
        this.samplesPerDispatch = Math.max(1, this.samplesPerDispatch >> 1);
      else this.rowsPerDispatch = Math.max(8, Math.floor(rows / 2));
    }
  }

  private ready(): boolean {
    return (
      this.camera !== null &&
      this.accumBuffer !== null &&
      this.sceneBuffers.length > 0
    );
  }

  private ensureBindGroups() {
    if (!this.sceneBindGroup) {
      const [tris, nodes, materials] = this.sceneBuffers;
      this.sceneBindGroup = this.device.createBindGroup({
        layout: this.tracePipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.traceUniforms } },
          { binding: 1, resource: { buffer: tris } },
          { binding: 2, resource: { buffer: nodes } },
          { binding: 3, resource: { buffer: materials } },
          { binding: 4, resource: { buffer: this.accumBuffer! } },
        ],
      });
    }
    if (!this.displayBindGroup) {
      this.displayBindGroup = this.makeDisplayBindGroup(this.displayPipeline);
    }
  }

  private makeDisplayBindGroup(pipeline: GPURenderPipeline): GPUBindGroup {
    return this.device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.displayUniforms } },
        { binding: 1, resource: { buffer: this.accumBuffer! } },
        { binding: 2, resource: { buffer: this.innerShadowBuffer! } },
      ],
    });
  }

  private shadowNormCache: { key: string; value: number } | null = null;

  /**
   * Ratio of the unoccluded ground light for the original shadow light rig
   * to that for the current one (1 at the default lighting); see
   * groundShadowAlpha() in the shader.
   */
  private shadowNormalisation(): number {
    const s = this.settings;
    const key = [
      ...s.shadowLightPosition.toArray(),
      s.shadowLightSpread,
      s.groundShadowAmbient,
    ].join(",");
    if (this.shadowNormCache?.key !== key) {
      // Calibrated against the original rig (default position and size),
      // so open ground gets the same light whatever the light's angle or
      // radius.
      const reference = unoccludedGroundLight(
        DEFAULT_SHADOW_LIGHT,
        DEFAULT_SHADOW_SPREAD,
        s.groundShadowAmbient,
      );
      const current = unoccludedGroundLight(
        s.shadowLightPosition,
        s.shadowLightSpread,
        s.groundShadowAmbient,
      );
      this.shadowNormCache = {
        key,
        value: current > 1e-6 ? reference / current : 1,
      };
    }
    return this.shadowNormCache.value;
  }

  /** Exact book margins for the current scene, camera and size (cached). */
  bookMargins(): Margins | null {
    if (!this.margins && this.sceneRoot && this.camera)
      this.margins = measureBookMargins(
        this.sceneRoot,
        this.camera,
        this.width,
        this.height,
      );
    return this.margins;
  }

  private writeTraceUniforms(spp: number, rowStart: number, rowEnd: number) {
    const camera = this.camera!;
    const s = this.settings;
    const { forward, right, up } = cameraBasis(camera);
    // Start rays well outside the scene; orthographic so only direction matters.
    const origin = camera.target.clone().addScaledVector(forward, -50);

    const radiance =
      s.keyLightIntensity / (Math.PI * s.keyLightRadius * s.keyLightRadius);

    const buffer = new ArrayBuffer(224);
    const f32 = new Float32Array(buffer);
    const u32 = new Uint32Array(buffer);
    f32.set([origin.x, origin.y, origin.z, 0], 0);
    f32.set(
      [
        right.x * camera.halfWidth,
        right.y * camera.halfWidth,
        right.z * camera.halfWidth,
        0,
      ],
      4,
    );
    f32.set(
      [
        up.x * camera.halfHeight,
        up.y * camera.halfHeight,
        up.z * camera.halfHeight,
        0,
      ],
      8,
    );
    f32.set([forward.x, forward.y, forward.z, 0], 12);
    f32.set(
      [
        s.keyLightPosition.x,
        s.keyLightPosition.y,
        s.keyLightPosition.z,
        s.keyLightRadius,
      ],
      16,
    );
    f32.set([radiance, radiance, radiance, 0], 20);
    f32.set(
      [
        s.shadowLightPosition.x,
        s.shadowLightPosition.y,
        s.shadowLightPosition.z,
        s.shadowLightSpread,
      ],
      24,
    );
    f32.set([...s.environment, s.groundHeight], 28);
    f32.set(
      [
        s.groundAlbedo,
        s.groundShadowAmbient,
        s.groundShadowAlphaTest,
        s.groundShadowOpacity,
      ],
      32,
    );
    u32[36] = this.width;
    u32[37] = this.height;
    u32[38] = this.frame;
    u32[39] = spp;
    u32[40] = s.maxBounces;
    u32[41] = this.triangleCount;
    u32[42] = rowStart;
    u32[43] = rowEnd;
    u32[44] = this.samples === 0 ? 1 : 0;
    const margins = this.bookMargins();
    // Shadow and reflection fade out across each side margin (and the
    // reflection across the bottom margin) with a biased smoothstep.
    f32[45] = s.edgeMaskBias;
    f32[46] = margins?.left ?? 0;
    f32[47] = margins?.right ?? 0;
    const f0 = ((s.groundReflectionIor - 1) / (s.groundReflectionIor + 1)) ** 2;
    f32.set(
      [
        s.groundReflectionRoughness,
        s.groundReflectionStrength,
        margins?.bottom ?? 0,
        f0,
      ],
      48,
    );
    f32[52] = this.shadowNormalisation();
    this.device.queue.writeBuffer(this.traceUniforms, 0, buffer);
  }

  private writeDisplayUniforms() {
    const buffer = new ArrayBuffer(48);
    const u32 = new Uint32Array(buffer);
    const f32 = new Float32Array(buffer);
    u32[0] = this.width;
    u32[1] = this.height;
    u32[2] = this.samples;
    u32[3] = this.passRow;
    f32[4] = this.settings.exposure;
    f32[5] = this.settings.contrast;
    u32[6] = this.passSpp;
    u32[7] = this.settings.acesToneMapping ? 1 : 0;
    f32[8] = this.settings.innerShadowOpacity;
    this.device.queue.writeBuffer(this.displayUniforms, 0, buffer);
  }

  /**
   * Traces one band of rows. A full pass over the image adds `passSpp`
   * samples to every pixel; splitting passes into bands keeps each dispatch
   * short so slow GPUs don't hit the driver watchdog on large images.
   */
  private renderBand() {
    if (this.passRow === 0)
      this.passSpp =
        this.rowsPerDispatch >= this.height
          ? Math.min(
              this.samplesPerDispatch,
              this.settings.maxSamples - this.samples,
            )
          : 1;
    const rowStart = this.passRow;
    const rowEnd = Math.min(this.height, rowStart + this.rowsPerDispatch);

    this.ensureBindGroups();
    this.writeTraceUniforms(this.passSpp, rowStart, rowEnd);
    this.frame++;
    this.passRow = rowEnd;
    if (this.passRow >= this.height) {
      this.samples += this.passSpp;
      this.passRow = 0;
    }
    this.writeDisplayUniforms();

    const encoder = this.device.createCommandEncoder();
    if (this.innerShadowDirty) {
      this.encodeInnerShadow(encoder);
      this.innerShadowDirty = false;
    }
    const pass = encoder.beginComputePass();
    pass.setPipeline(this.tracePipeline);
    pass.setBindGroup(0, this.sceneBindGroup!);
    pass.setBindGroup(1, this.textureBindGroup!);
    pass.dispatchWorkgroups(
      Math.ceil(this.width / 8),
      Math.ceil((rowEnd - rowStart) / 8),
    );
    pass.end();
    this.encodeDisplay(
      encoder,
      this.currentCanvasView(),
      this.displayPipeline,
      this.displayBindGroup!,
    );
    this.device.queue.submit([encoder.finish()]);
    this.onProgress?.(this.samples, this.settings.maxSamples);
    return rowEnd - rowStart;
  }

  /**
   * Builds the 2D inner-shadow mask: book coverage from a lighting-free
   * silhouette pass, then a separable Gaussian blur of "not book". Runs
   * once per reset (the silhouette only changes with scene, camera or size).
   * Relies on the trace uniforms already written for this frame.
   */
  private encodeInnerShadow(encoder: GPUCommandEncoder) {
    const [tris, nodes] = this.sceneBuffers;
    const groups = Math.ceil(this.width / 8);
    const rows = Math.ceil(this.height / 8);

    const silhouette = encoder.beginComputePass();
    silhouette.setPipeline(this.silhouettePipeline);
    silhouette.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: this.silhouettePipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.traceUniforms } },
          { binding: 1, resource: { buffer: tris } },
          { binding: 2, resource: { buffer: nodes } },
        ],
      }),
    );
    silhouette.setBindGroup(
      3,
      this.device.createBindGroup({
        layout: this.silhouettePipeline.getBindGroupLayout(3),
        entries: [
          { binding: 0, resource: { buffer: this.innerShadowBuffer! } },
        ],
      }),
    );
    silhouette.dispatchWorkgroups(groups, rows);
    silhouette.end();

    const radiusPx = Math.max(
      1,
      Math.round(
        Math.min(this.settings.innerShadowRadius, 0.02) *
          Math.max(this.width, this.height),
      ),
    );
    const blurPass = (
      uniforms: GPUBuffer,
      horizontal: boolean,
      src: GPUBuffer,
      dst: GPUBuffer,
    ) => {
      const data = new ArrayBuffer(32);
      const u32 = new Uint32Array(data);
      const f32 = new Float32Array(data);
      u32[0] = this.width;
      u32[1] = this.height;
      u32[2] = radiusPx;
      u32[3] = horizontal ? 1 : 0;
      f32[4] = radiusPx / 3; // the kernel spans +-3 sigma
      this.device.queue.writeBuffer(uniforms, 0, data);
      const pass = encoder.beginComputePass();
      pass.setPipeline(this.blurPipeline);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: this.blurPipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: uniforms } },
            { binding: 1, resource: { buffer: src } },
            { binding: 2, resource: { buffer: dst } },
          ],
        }),
      );
      pass.dispatchWorkgroups(groups, rows);
      pass.end();
    };
    blurPass(
      this.blurUniforms[0],
      true,
      this.innerShadowBuffer!,
      this.blurTempBuffer!,
    );
    blurPass(
      this.blurUniforms[1],
      false,
      this.blurTempBuffer!,
      this.innerShadowBuffer!,
    );
  }

  private encodeDisplay(
    encoder: GPUCommandEncoder,
    view: GPUTextureView,
    pipeline: GPURenderPipeline,
    bindGroup: GPUBindGroup,
  ) {
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view,
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
        },
      ],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
  }

  /**
   * Reads the current (tone-mapped) image back as a 2D canvas with straight
   * alpha, suitable for PNG export and colour picking.
   */
  async toCanvas(): Promise<HTMLCanvasElement> {
    const out = document.createElement("canvas");
    out.width = this.width;
    out.height = this.height;
    if (!this.ready()) return out;

    this.ensureBindGroups();
    this.writeDisplayUniforms();
    const texture = this.device.createTexture({
      size: [this.width, this.height],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const bytesPerRow = Math.ceil((this.width * 4) / 256) * 256;
    const buffer = this.device.createBuffer({
      size: bytesPerRow * this.height,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = this.device.createCommandEncoder();
    this.encodeDisplay(
      encoder,
      texture.createView(),
      this.readbackPipeline,
      this.makeDisplayBindGroup(this.readbackPipeline),
    );
    encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [
      this.width,
      this.height,
    ]);
    this.device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);

    const src = new Uint8Array(buffer.getMappedRange());
    const pixels = new Uint8ClampedArray(this.width * this.height * 4);
    for (let y = 0; y < this.height; y++) {
      pixels.set(
        src.subarray(y * bytesPerRow, y * bytesPerRow + this.width * 4),
        y * this.width * 4,
      );
    }
    buffer.unmap();
    buffer.destroy();
    texture.destroy();

    out
      .getContext("2d")!
      .putImageData(new ImageData(pixels, this.width, this.height), 0, 0);
    return out;
  }

  private uploadScene(data: SceneData) {
    for (const buffer of this.sceneBuffers) buffer.destroy();
    for (const texture of this.sceneTextures) texture.destroy();

    const makeBuffer = (source: ArrayBuffer | Float32Array) => {
      const bytes =
        source instanceof Float32Array ? source.byteLength : source.byteLength;
      const buffer = this.device.createBuffer({
        size: Math.max(16, Math.ceil(bytes / 16) * 16),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      this.device.queue.writeBuffer(buffer, 0, source);
      return buffer;
    };
    this.sceneBuffers = [
      makeBuffer(data.triangles),
      makeBuffer(data.nodes),
      makeBuffer(data.materials),
    ];
    this.triangleCount = data.triangleCount;
    this.sceneTextures = data.textures.map(({ texture, srgb }) =>
      this.uploadTexture(texture, srgb),
    );

    const views: GPUTextureView[] = [];
    for (let i = 0; i < MAX_TEXTURES; i++)
      views.push(
        (this.sceneTextures[i] ?? this.placeholderTexture).createView(),
      );
    this.textureBindGroup = this.device.createBindGroup({
      layout: this.tracePipeline.getBindGroupLayout(1),
      entries: [
        { binding: 0, resource: this.sampler },
        ...views.map((view, i) => ({ binding: i + 1, resource: view })),
      ],
    });
    this.sceneBindGroup = null;
  }

  private uploadTexture(texture: Texture, srgb: boolean): GPUTexture {
    let source = texture.image as
      | HTMLImageElement
      | HTMLCanvasElement
      | ImageBitmap
      | OffscreenCanvas;
    let width = (source as { width: number }).width;
    let height = (source as { height: number }).height;

    // Downscale images that exceed the device's texture size limit.
    const maxSize = this.device.limits.maxTextureDimension2D;
    if (width > maxSize || height > maxSize) {
      const scale = maxSize / Math.max(width, height);
      width = Math.max(1, Math.floor(width * scale));
      height = Math.max(1, Math.floor(height * scale));
      const canvas = new OffscreenCanvas(width, height);
      canvas.getContext("2d")!.drawImage(source, 0, 0, width, height);
      source = canvas;
    }

    const gpuTexture = this.device.createTexture({
      size: [width, height],
      format: srgb ? "rgba8unorm-srgb" : "rgba8unorm",
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.device.queue.copyExternalImageToTexture(
      { source, flipY: texture.flipY },
      { texture: gpuTexture },
      [width, height],
    );
    return gpuTexture;
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.rafHandle);
    for (const buffer of this.sceneBuffers) buffer.destroy();
    for (const texture of this.sceneTextures) texture.destroy();
    this.accumBuffer?.destroy();
    this.innerShadowBuffer?.destroy();
    this.blurTempBuffer?.destroy();
    for (const buffer of this.blurUniforms) buffer.destroy();
    this.traceUniforms.destroy();
    this.displayUniforms.destroy();
    this.placeholderTexture.destroy();
    if (contextOwners.get(this.context) === this) {
      contextOwners.delete(this.context);
      this.context.unconfigure();
    }
  }
}
