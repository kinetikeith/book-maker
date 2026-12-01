import { Canvas } from "@react-three/fiber";
import {
  BufferGeometry,
  Group,
  Mesh,
  SRGBColorSpace,
  Texture,
  TextureLoader,
  Vector3,
} from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { AccumulativeShadows, RandomizedLight } from "@react-three/drei";
import {
  EffectComposer,
  N8AO,
  FXAA,
  BrightnessContrast,
} from "@react-three/postprocessing";
import {
  Ref,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { BookType, RendererType, ScalingMode } from "../enums.ts";
import { lightPositions, shadowSpreadForRadius } from "../scene/lighting.ts";
import {
  aspectOf,
  BookAssets,
  buildBookScene,
  disposeBookScene,
} from "../scene/buildBookScene.ts";
import { isWebGPUAvailable, PathTracer } from "../raytracer/PathTracer.ts";
import {
  bookCamera,
  CAMERA_POSITION,
  CAMERA_ZOOM,
  frameBook,
  measureBookMargins,
} from "../scene/framing.ts";

export interface BookDisplayHandle {
  /** The rendered image as a 2D canvas (straight alpha), for export or colour picking. */
  getImage(): Promise<HTMLCanvasElement>;
  /** The element the rendered image fills. */
  element(): HTMLElement | null;
}

const textureLoader = new TextureLoader();

function loadTexture(url: string, srgb: boolean): Promise<Texture> {
  return textureLoader.loadAsync(url).then((texture) => {
    if (srgb) texture.colorSpace = SRGBColorSpace;
    return texture;
  });
}

let assetsPromise: Promise<BookAssets> | null = null;

function loadBookAssets(): Promise<BookAssets> {
  assetsPromise ??= (async () => {
    const [
      pageMap,
      pageVerticalMap,
      hardcoverCoverNormal,
      hardcoverSpineNormal,
      perfectboundCoverNormal,
      perfectboundSpineNormal,
      spiralboundSpineNormal,
      gltf,
    ] = await Promise.all([
      loadTexture("page-effect.png", true),
      loadTexture("page-effect-vertical.png", true),
      loadTexture("hardcover-cover-normal.png", false),
      loadTexture("hardcover-spine-normal.png", false),
      loadTexture("perfectbound-cover-normal.png", false),
      loadTexture("perfectbound-spine-normal.png", false),
      loadTexture("spiralbound-spine-normal.png", false),
      new GLTFLoader().loadAsync("saddlestitch.glb"),
    ]);
    const geometryOf = (name: string): BufferGeometry =>
      (gltf.scene.getObjectByName(name) as Mesh).geometry;
    return {
      pageMap,
      pageVerticalMap,
      hardcoverCoverNormal,
      hardcoverSpineNormal,
      perfectboundCoverNormal,
      perfectboundSpineNormal,
      spiralboundSpineNormal,
      saddlestitchCover: geometryOf("Cover"),
      saddlestitchPages: geometryOf("Pages"),
    };
  })();
  return assetsPromise;
}

function useBookAssets(): BookAssets | null {
  const [assets, setAssets] = useState<BookAssets | null>(null);
  useEffect(() => {
    let active = true;
    loadBookAssets().then((loaded) => active && setAssets(loaded));
    return () => {
      active = false;
    };
  }, []);
  return assets;
}

function useTexture(url: string): Texture | null {
  const [texture, setTexture] = useState<Texture | null>(null);
  useEffect(() => {
    let active = true;
    let loaded: Texture | null = null;
    loadTexture(url, true).then((result) => {
      loaded = result;
      if (active) setTexture(result);
      else result.dispose();
    });
    return () => {
      active = false;
      loaded?.dispose();
    };
  }, [url]);
  return texture;
}

interface ViewProps {
  scene: Group;
  imageWidth: number;
  imageHeight: number;
  viewWidth: number;
  viewHeight: number;
  dpr: number;
  zoom: number;
  handleRef: Ref<BookDisplayHandle>;
  onFallback?: () => void;
  /** Key light and ground-shadow light positions, in book units. */
  keyLight: Vector3;
  shadowLight: Vector3;
  /** Ray-traced key light radius and rasterized RandomizedLight radius. */
  lightRadius: number;
  rasterLightRadius: number;
}

function RaytracedView({
  scene,
  imageWidth,
  imageHeight,
  viewWidth,
  viewHeight,
  zoom,
  handleRef,
  onFallback,
  keyLight,
  shadowLight,
  lightRadius,
}: ViewProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [tracer, setTracer] = useState<PathTracer | null>(null);
  const [progress, setProgress] = useState({ samples: 0, max: 1 });

  useEffect(() => {
    let active = true;
    let created: PathTracer | null = null;
    PathTracer.create(canvasRef.current!)
      .then((result) => {
        created = result;
        if (!active) {
          result.dispose();
          return;
        }
        result.onProgress = (samples, max) => setProgress({ samples, max });
        result.onError = () => onFallback?.();
        setTracer(result);
      })
      .catch((error) => {
        console.warn("WebGPU path tracer unavailable, using WebGL:", error);
        if (active) onFallback?.();
      });
    return () => {
      active = false;
      created?.dispose();
    };
  }, [onFallback]);

  useEffect(() => {
    tracer?.setSize(imageWidth, imageHeight);
  }, [tracer, imageWidth, imageHeight]);

  useEffect(() => {
    tracer?.setCamera(bookCamera(imageWidth, imageHeight, zoom));
  }, [tracer, imageWidth, imageHeight, zoom]);

  useEffect(() => {
    tracer?.setScene(scene);
  }, [tracer, scene]);

  useEffect(() => {
    tracer?.updateSettings({
      keyLightPosition: keyLight,
      shadowLightPosition: shadowLight,
      keyLightRadius: lightRadius,
      shadowLightSpread: shadowSpreadForRadius(lightRadius),
    });
  }, [tracer, keyLight, shadowLight, lightRadius]);

  useImperativeHandle(
    handleRef,
    () => ({
      getImage: async () => {
        if (tracer) return tracer.toCanvas();
        const empty = document.createElement("canvas");
        empty.width = Math.round(imageWidth);
        empty.height = Math.round(imageHeight);
        return empty;
      },
      element: () => canvasRef.current,
    }),
    [tracer, imageWidth, imageHeight],
  );

  const done = progress.samples >= progress.max;
  return (
    <>
      <canvas
        ref={canvasRef}
        style={{ width: `${viewWidth}px`, height: `${viewHeight}px` }}
      />
      <div
        data-done={done ? true : undefined}
        className="absolute -top-8 left-0 text-xs text-gray-400 transition-opacity duration-1000 data-[done]:opacity-0"
      >
        Ray tracing (WebGPU): {progress.samples} / {progress.max} samples
      </div>
    </>
  );
}

function RasterizedView({
  scene,
  dpr,
  zoom,
  handleRef,
  keyLight,
  shadowLight,
  rasterLightRadius,
}: ViewProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useImperativeHandle(
    handleRef,
    () => ({
      getImage: async () => {
        const source = canvasRef.current!;
        const out = document.createElement("canvas");
        out.width = source.width;
        out.height = source.height;
        out.getContext("2d")!.drawImage(source, 0, 0);
        return out;
      },
      element: () => canvasRef.current,
    }),
    [],
  );

  return (
    <Canvas
      ref={canvasRef}
      shadows
      orthographic
      camera={{
        position: CAMERA_POSITION.toArray(),
        zoom: CAMERA_ZOOM,
        near: 1,
        far: 200,
      }}
      gl={{ antialias: true, preserveDrawingBuffer: true }}
      dpr={[dpr, dpr]}
    >
      <pointLight
        color={0xffffff}
        position={keyLight.toArray()}
        intensity={7300.0}
        distance={0}
      />
      <EffectComposer enableNormalPass multisampling={32}>
        <BrightnessContrast contrast={0.1} />
        <FXAA />
        <N8AO
          color="black"
          aoRadius={0.05}
          intensity={3}
          aoSamples={300}
          denoiseSamples={16}
        />
      </EffectComposer>
      <group scale={zoom / dpr}>
        <primitive object={scene} />
        <mesh
          castShadow
          rotation={[-Math.PI / 2.0, 0, 0]}
          position={[0, -0.501, 0]}
        >
          <planeGeometry args={[2, 2]} />
          <shadowMaterial transparent opacity={0} />
        </mesh>
        <AccumulativeShadows
          key={`${scene.uuid}:${shadowLight.toArray().join(",")}:${rasterLightRadius}`}
          position={[0, -0.5, 0]}
          temporal
          frames={100}
          alphaTest={0.99}
          opacity={1.0}
        >
          <RandomizedLight
            radius={rasterLightRadius}
            position={shadowLight.toArray()}
            bias={0.001}
          />
        </AccumulativeShadows>
      </group>
    </Canvas>
  );
}

export default function BookDisplay({
  coverUrl,
  spineUrl,
  backColor,
  spineWidth,
  bookType,
  scalingMode,
  size,
  renderer,
  lightAzimuth,
  lightElevation,
  lightRadius,
  rasterLightRadius,
  onWebGPUFallback,
  ref,
}: {
  coverUrl: string;
  spineUrl: string;
  backColor: string;
  spineWidth: number;
  bookType: BookType;
  scalingMode: ScalingMode;
  size: number;
  renderer: RendererType;
  /** Key light direction in degrees; see src/scene/lighting.ts. */
  lightAzimuth: number;
  lightElevation: number;
  lightRadius: number;
  rasterLightRadius: number;
  /** Called if the ray tracer can't run, after switching to WebGL. */
  onWebGPUFallback?: () => void;
  ref?: Ref<BookDisplayHandle>;
}) {
  const assets = useBookAssets();
  const coverMap = useTexture(coverUrl);
  const spineMap = useTexture(spineUrl);
  const [webgpuFailed, setWebgpuFailed] = useState(false);
  const { key: keyLight, shadow: shadowLight } = useMemo(
    () => lightPositions(lightAzimuth, lightElevation),
    [lightAzimuth, lightElevation],
  );
  const fallbackRef = useRef(onWebGPUFallback);
  fallbackRef.current = onWebGPUFallback;
  const onFallback = useMemo(
    () => () => {
      setWebgpuFailed(true);
      fallbackRef.current?.();
    },
    [],
  );

  const scene = useMemo(() => {
    if (!assets || !coverMap || !spineMap) return null;
    return buildBookScene(
      { bookType, coverMap, spineMap, backColor, spineWidth },
      assets,
    );
  }, [assets, coverMap, spineMap, bookType, backColor, spineWidth]);

  useEffect(() => {
    return () => {
      if (scene) disposeBookScene(scene);
    };
  }, [scene]);

  const coverAspect = coverMap ? aspectOf(coverMap) : 1;
  const spineAspect = spineMap ? aspectOf(spineMap) : 0;

  let { imageWidth, imageHeight, zoom } = useMemo(
    () =>
      frameBook(scene, scalingMode, size, coverAspect, spineAspect, bookType),
    [scene, scalingMode, size, coverAspect, spineAspect, bookType],
  );

  const pixels = imageWidth * imageHeight;
  const MAX_PIXELS = 7200000;
  if (pixels > MAX_PIXELS) {
    const scalingRatio = Math.sqrt(pixels / MAX_PIXELS);
    imageWidth /= scalingRatio;
    imageHeight /= scalingRatio;
    zoom /= scalingRatio;
  }

  const dpr = Math.max(Math.max(imageWidth, imageHeight) / 600, 1);
  const viewWidth = imageWidth / dpr;
  const viewHeight = imageHeight / dpr;

  // Transparent space either side of the book, from its projected geometry.
  const margins = useMemo(
    () =>
      scene
        ? measureBookMargins(
            scene,
            bookCamera(imageWidth, imageHeight, zoom),
            imageWidth,
            imageHeight,
          )
        : null,
    [scene, imageWidth, imageHeight, zoom],
  );

  const useRaytracer =
    renderer === RendererType.Raytraced && isWebGPUAvailable() && !webgpuFailed;

  const viewProps: ViewProps | null = scene
    ? {
        scene,
        imageWidth,
        imageHeight,
        viewWidth,
        viewHeight,
        dpr,
        zoom,
        handleRef: ref ?? null,
        onFallback,
        keyLight,
        shadowLight,
        lightRadius,
        rasterLightRadius,
      }
    : null;

  return (
    <div
      style={{
        width: `${viewWidth}px`,
        height: `${viewHeight}px`,
      }}
      className="relative flex flex-col items-center"
    >
      {viewProps ? (
        useRaytracer ? (
          <RaytracedView {...viewProps} />
        ) : (
          <RasterizedView {...viewProps} />
        )
      ) : null}
      <div className="text-gray-200 text-sm font-medium absolute -bottom-8 text-center px-4 py-2 rounded-md z-10 bg-gray-600">
        <div>
          {imageWidth.toFixed(0)} &times; {imageHeight.toFixed(0)} pixels
        </div>
        <div>
          {(imageWidth / 300).toFixed(2)}" &times;{" "}
          {(imageHeight / 300).toFixed(2)}" @ 300ppi
        </div>
        {margins ? (
          <div className="text-xs text-gray-300">
            Book margin: {Math.round(margins.left)} px left,{" "}
            {Math.round(margins.right)} px right
          </div>
        ) : null}
      </div>
    </div>
  );
}
