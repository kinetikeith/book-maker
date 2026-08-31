import { Canvas, useFrame, useLoader } from "@react-three/fiber";
import { BufferGeometry, Float32BufferAttribute, TextureLoader } from "three";
import {
  AccumulativeShadows,
  RandomizedLight,
  useGLTF,
} from "@react-three/drei";
import {
  EffectComposer,
  N8AO,
  FXAA,
  BrightnessContrast,
} from "@react-three/postprocessing";
import { Texture } from "three";
import { memo, useEffect, useMemo, useRef } from "react";
import { BookType, ScalingMode } from "../enums.ts";

/**
 * A flat plane geometry, centered at the origin, whose two corners on the
 * +x edge are rounded off and whose two corners on the -x edge stay square.
 * Position/normal/UV conventions match three's PlaneGeometry exactly (UV =
 * (x/width + 0.5, y/height + 0.5), normal = (0,0,1)), so a `radius` of 0
 * renders pixel-identical to a plain `<planeGeometry args={[width, height]} />`.
 *
 * Used for the board book's front and back cover faces to drive the "Corner
 * Radius" slider: real die-cut rounded corners are always on the fore-edge
 * (the open edge, opposite the spine) and never on the spine hinge itself,
 * which is what the -x/+x asymmetry models. The spine mesh itself is left
 * untouched (always square). The page-strip face uses `curvedForeEdgeTrimGeometry`
 * below instead, tied back to this face's own curve via `coverCutbackAt` --
 * see the comments there for why.
 */
function roundedForeEdgeGeometry(
  width: number,
  height: number,
  radius: number,
): BufferGeometry {
  // Clamp so the two rounded arcs never overlap each other (radius <=
  // height/2) or overshoot the square side (radius <= width). Height here
  // is always the cover's own height (1 unit) for both the front and back
  // cover, so this clamp is never actually reached at any radius the
  // slider allows.
  const r = Math.max(0, Math.min(radius, width, height / 2));
  const segmentsPerCorner = 16;

  // Perimeter points, counter-clockwise starting at the square bottom-left
  // corner (matches the winding a flat +z-facing plane needs).
  const points: [number, number][] = [[-width / 2, -height / 2]];

  if (r <= 0) {
    points.push([width / 2, -height / 2]);
    points.push([width / 2, height / 2]);
  } else {
    points.push([width / 2 - r, -height / 2]);
    const bottomRightCenter: [number, number] = [
      width / 2 - r,
      -height / 2 + r,
    ];
    for (let i = 1; i <= segmentsPerCorner; i++) {
      const theta = -Math.PI / 2 + (Math.PI / 2) * (i / segmentsPerCorner);
      points.push([
        bottomRightCenter[0] + r * Math.cos(theta),
        bottomRightCenter[1] + r * Math.sin(theta),
      ]);
    }
    const topRightCenter: [number, number] = [width / 2 - r, height / 2 - r];
    for (let i = 1; i <= segmentsPerCorner; i++) {
      const theta = (Math.PI / 2) * (i / segmentsPerCorner);
      points.push([
        topRightCenter[0] + r * Math.cos(theta),
        topRightCenter[1] + r * Math.sin(theta),
      ]);
    }
  }
  points.push([-width / 2, height / 2]);

  // Fan-triangulated from a center vertex (0,0,0), which is always interior
  // to this convex shape.
  const positions: number[] = [0, 0, 0];
  const normals: number[] = [0, 0, 1];
  const uvs: number[] = [0.5, 0.5];
  for (const [x, y] of points) {
    positions.push(x, y, 0);
    normals.push(0, 0, 1);
    uvs.push(x / width + 0.5, y / height + 0.5);
  }

  const indices: number[] = [];
  const perimeterCount = points.length;
  for (let i = 0; i < perimeterCount; i++) {
    const a = 1 + i;
    const b = 1 + ((i + 1) % perimeterCount);
    indices.push(0, a, b);
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new Float32BufferAttribute(normals, 3));
  geometry.setAttribute("uv", new Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  return geometry;
}

/**
 * A flat plane geometry (same position/normal/UV conventions as
 * `roundedForeEdgeGeometry` above, so an all-zero cutback renders
 * identically to a plain `<planeGeometry>`) whose fore-edge (+x side)
 * recedes along a smooth curve instead of a straight line: flush with
 * `boundaryCutback` at both y extremes (y = ±height/2 -- the front/back
 * cover's own edges, where this face meets them) and bulging to recede a
 * bit further at y=0 (mid-depth), by up to `bumpDepth`, so the fore-edge
 * visibly rounds ("wraps around") the way the front/back cover already
 * does, rather than cutting straight across between them. The spine-side
 * (-x) edge is untouched.
 */
function curvedForeEdgeTrimGeometry(
  width: number,
  height: number,
  boundaryCutback: number,
  bumpDepth: number,
  segments = 16,
): BufferGeometry {
  const halfHeight = height / 2;
  const cutbackAt = (y: number): number => {
    const t = halfHeight > 0 ? y / halfHeight : 0; // -1..1
    const bump = bumpDepth * Math.sqrt(Math.max(0, 1 - t * t));
    return Math.max(0, Math.min(width, boundaryCutback + bump));
  };

  // Perimeter points, counter-clockwise starting at the square bottom-left
  // corner: straight spine-side edge, then a smoothly-curving fore-edge
  // sampled at `segments` steps from y=-halfHeight to y=+halfHeight.
  const points: [number, number][] = [[-width / 2, -halfHeight]];
  for (let i = 0; i <= segments; i++) {
    const y = -halfHeight + height * (i / segments);
    points.push([width / 2 - cutbackAt(y), y]);
  }
  points.push([-width / 2, halfHeight]);

  const positions: number[] = [0, 0, 0];
  const normals: number[] = [0, 0, 1];
  const uvs: number[] = [0.5, 0.5];
  for (const [x, y] of points) {
    positions.push(x, y, 0);
    normals.push(0, 0, 1);
    uvs.push(x / width + 0.5, y / height + 0.5);
  }

  const indices: number[] = [];
  for (let i = 0; i < points.length; i++) {
    const a = 1 + i;
    const b = 1 + ((i + 1) % points.length);
    indices.push(0, a, b);
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new Float32BufferAttribute(normals, 3));
  geometry.setAttribute("uv", new Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  return geometry;
}

/**
 * How far back (in x) the front/back cover's own rounded fore-edge corner
 * has already receded at height `y`, for corner radius `r` on a face whose
 * half-height is `halfHeight` (0.5 for the cover, whose plane height is 1)
 * -- i.e. the point on the cover's own corner arc at that height.
 *
 * The page-strip's own curve (`curvedForeEdgeTrimGeometry`) is anchored to
 * this value at its front/back edges (evaluated at the page-strip's fixed
 * height), so the two faces meet flush there with no seam or overhang,
 * instead of each independently computing its own unrelated recession
 * amount.
 */
function coverCutbackAt(y: number, halfHeight: number, r: number): number {
  const dy = Math.max(0, halfHeight - y);
  if (r <= 0 || dy >= r) return 0;
  return r - Math.sqrt(r * r - (r - dy) * (r - dy));
}

/**
 * The curved "cut edge" surface of the rounded top-fore-edge corner -- the
 * one piece of a rounded corner that neither the front/back cover planes
 * nor the top page-strip plane cover, since all three are flat and only
 * ever meet that rounded corner along a boundary line, not a surface. A
 * real die-cut rounded corner punches straight through the book's full
 * depth in one pass (see `curvedForeEdgeTrimGeometry`'s comment), which
 * means the "wall" it exposes is a quarter-cylinder: same radius as the
 * corner, axis running front-to-back, swept from where it's tangent to the
 * top page-strip (theta = pi/2) down to where it's tangent to the (unseen,
 * unrendered) straight fore-edge (theta = 0) -- past that point there's
 * nothing to render, which is what makes the curve "run out of view" on
 * its own instead of needing an explicit clip.
 *
 * Textured with the page-effect texture (not the cover texture), since a
 * die cut exposes the edge of the board/page layers, not more of the
 * printed cover -- and UV-matched to the top page-strip's own convention
 * (u = x/width + 0.5, v = z/depth + 0.5) so the two textures line up
 * across their shared seam at theta = pi/2.
 *
 * Only built for the top-right corner: the only one of the four rounded
 * corners (`roundedForeEdgeGeometry` rounds both the top and bottom
 * fore-edge corners, on both the front and back cover) visible from this
 * app's fixed, elevated camera angle -- the bottom corner is out of frame.
 */
function cornerFilletGeometry(
  width: number,
  height: number,
  depth: number,
  radius: number,
  segments = 16,
): BufferGeometry {
  const r = Math.max(0, Math.min(radius, width, height / 2));
  const centerX = width / 2 - r;
  const centerY = height / 2 - r;
  const halfDepth = depth / 2;

  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];

  // Two rows (front, back), (segments + 1) columns around the arc -- the
  // wall is straight (uncurved) along the depth axis, so no extra rows are
  // needed there.
  for (const z of [halfDepth, -halfDepth]) {
    for (let i = 0; i <= segments; i++) {
      const theta = (Math.PI / 2) * (i / segments);
      const nx = Math.cos(theta);
      const ny = Math.sin(theta);
      const x = centerX + r * nx;
      const y = centerY + r * ny;
      positions.push(x, y, z);
      normals.push(nx, ny, 0);
      uvs.push(x / width + 0.5, z / depth + 0.5);
    }
  }

  const indices: number[] = [];
  const cols = segments + 1;
  for (let i = 0; i < segments; i++) {
    const frontA = i;
    const frontB = i + 1;
    const backA = cols + i;
    const backB = cols + i + 1;
    // Winding chosen so the triangle's normal faces outward (matches the
    // per-vertex normals above), verified against the cross product by hand.
    indices.push(frontA, backA, frontB);
    indices.push(frontB, backA, backB);
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new Float32BufferAttribute(normals, 3));
  geometry.setAttribute("uv", new Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  return geometry;
}

function HardcoverBook({
  coverMap,
  spineMap,
  backColor,
}: {
  coverMap: Texture;
  spineMap: Texture;
  backColor: string;
}) {
  const pageMap = useLoader(TextureLoader, "page-effect.png");
  const coverNormalMap = useLoader(TextureLoader, "hardcover-cover-normal.png");
  const spineNormalMap = useLoader(TextureLoader, "hardcover-spine-normal.png");
  const coverAspect = coverMap.image.width / coverMap.image.height;
  const spineAspect = spineMap.image.width / spineMap.image.height;
  return (
    <group>
      <mesh castShadow receiveShadow position={[0, 0, spineAspect / 2]}>
        <planeGeometry args={[coverAspect, 1]} />
        <meshStandardMaterial
          map={coverMap}
          normalMap={coverNormalMap}
          side={2}
          shadowSide={2}
          roughness={0.1}
          normalScale={0.5}
        />
      </mesh>
      <mesh
        castShadow
        receiveShadow
        rotation={[0, -Math.PI / 2.0, 0]}
        position={[-coverAspect / 2, 0, 0]}
      >
        <planeGeometry args={[spineAspect, 1]} />
        <meshStandardMaterial
          map={spineMap}
          normalMap={spineNormalMap}
          side={2}
          shadowSide={2}
          roughness={0.1}
          normalScale={0.5}
        />
      </mesh>
      <mesh
        castShadow
        receiveShadow
        rotation={[-Math.PI / 2.0, 0, 0]}
        position={[0, 0.49, 0]}
      >
        <planeGeometry args={[coverAspect, spineAspect]} />
        <meshStandardMaterial map={pageMap} side={2} shadowSide={2} />
      </mesh>
      <mesh castShadow receiveShadow position={[0, 0, -spineAspect / 2]}>
        <planeGeometry args={[coverAspect, 1]} />
        <meshStandardMaterial
          normalMap={coverNormalMap}
          side={2}
          shadowSide={2}
          color={backColor}
          roughness={0.1}
          normalScale={0.5}
        />
      </mesh>
      <mesh castShadow position={[0, -0.25, 0]}>
        <boxGeometry args={[coverAspect - 0.01, 0.5, spineAspect - 0.01]} />
        <shadowMaterial />
      </mesh>
    </group>
  );
}

/**
 * Same physical layout as HardcoverBook (front cover, spine, top page-strip,
 * back cover), but for board books: the corner-radius rounding lives here
 * instead (board books are commonly die-cut with rounded corners; regular
 * hardcovers in this app's catalog aren't). Unlike a cloth-case hardcover,
 * a board book's boards are glued flat with no hinge groove and no wrap-
 * around bevel at the edges, so the front cover, spine, and top page-strip
 * all use the same normal maps and flush page-strip position as
 * PerfectBoundBook (see the comment there) instead of HardcoverBook's --
 * only the corner rounding is added on top. The back cover is never seen by
 * the camera (same as PerfectBoundBook), has no color picker, and is left
 * using the original hardcover-style treatment since it's not visible.
 */
const BOARD_BOOK_BACK_COLOR = "#ffffff";

function BoardBookBook({
  coverMap,
  spineMap,
  cornerRadius,
}: {
  coverMap: Texture;
  spineMap: Texture;
  cornerRadius: number;
}) {
  const pageMap = useLoader(TextureLoader, "page-effect.png");
  const coverNormalMap = useLoader(
    TextureLoader,
    "perfectbound-cover-normal.png",
  );
  const backCoverNormalMap = useLoader(
    TextureLoader,
    "hardcover-cover-normal.png",
  );
  const spineNormalMap = useLoader(
    TextureLoader,
    "perfectbound-spine-normal.png",
  );
  const coverAspect = coverMap.image.width / coverMap.image.height;
  const spineAspect = spineMap.image.width / spineMap.image.height;

  // Shared between the front and back cover meshes below (same shape), so
  // the fore-edge curve lines up seamlessly between them.
  const coverGeometry = useMemo(
    () => roundedForeEdgeGeometry(coverAspect, 1, cornerRadius),
    [coverAspect, cornerRadius],
  );
  useEffect(() => () => coverGeometry.dispose(), [coverGeometry]);

  // The page-strip sits flush with the cover's top edge (y = 0.5, same as
  // PerfectBoundBook) instead of HardcoverBook's slightly-recessed 0.49 --
  // that recess is what creates a hardcover's small rimmed-edge "wrap"
  // look, which a board book doesn't have. A real rounded-corner die cut
  // punches straight through the whole book depth in one pass, so the
  // page-strip's cutback stays constant across the full front-to-back
  // depth, exactly matching the cover's own cutback at the seam (see
  // coverCutbackAt) -- no extra bump/curvature, so the page texture always
  // reaches all the way out to the cover's rounded edge instead of scooping
  // in short of it.
  const pageStripCutback = coverCutbackAt(0.5, 0.5, cornerRadius);
  const pageStripBump = 0;
  const pageStripGeometry = useMemo(
    () =>
      curvedForeEdgeTrimGeometry(
        coverAspect,
        spineAspect,
        pageStripCutback,
        pageStripBump,
      ),
    [coverAspect, spineAspect, pageStripCutback, pageStripBump],
  );
  useEffect(() => () => pageStripGeometry.dispose(), [pageStripGeometry]);

  // The rounded corner's own "cut edge" -- see cornerFilletGeometry's
  // comment. Zero radius collapses to a zero-area sliver, so this is safe
  // to always render, not just when cornerRadius > 0.
  const cornerFilletGeometryMemo = useMemo(
    () => cornerFilletGeometry(coverAspect, 1, spineAspect, cornerRadius),
    [coverAspect, spineAspect, cornerRadius],
  );
  useEffect(
    () => () => cornerFilletGeometryMemo.dispose(),
    [cornerFilletGeometryMemo],
  );

  return (
    <group>
      <mesh castShadow receiveShadow position={[0, 0, spineAspect / 2]}>
        <primitive object={coverGeometry} attach="geometry" />
        <meshStandardMaterial
          map={coverMap}
          normalMap={coverNormalMap}
          side={2}
          shadowSide={2}
          normalScale={0.7}
        />
      </mesh>
      <mesh
        castShadow
        receiveShadow
        rotation={[0, -Math.PI / 2.0, 0]}
        position={[-coverAspect / 2, 0, 0]}
      >
        <planeGeometry args={[spineAspect, 1]} />
        <meshStandardMaterial
          map={spineMap}
          normalMap={spineNormalMap}
          side={2}
          shadowSide={2}
          normalScale={0.7}
        />
      </mesh>
      <mesh
        castShadow
        receiveShadow
        rotation={[-Math.PI / 2.0, 0, 0]}
        position={[0, 0.5, 0]}
      >
        <primitive object={pageStripGeometry} attach="geometry" />
        <meshStandardMaterial map={pageMap} side={2} shadowSide={2} />
      </mesh>
      <mesh castShadow receiveShadow>
        <primitive object={cornerFilletGeometryMemo} attach="geometry" />
        <meshStandardMaterial map={pageMap} side={2} shadowSide={2} />
      </mesh>
      <mesh castShadow receiveShadow position={[0, 0, -spineAspect / 2]}>
        <primitive object={coverGeometry} attach="geometry" />
        <meshStandardMaterial
          normalMap={backCoverNormalMap}
          side={2}
          shadowSide={2}
          color={BOARD_BOOK_BACK_COLOR}
          roughness={0.1}
          normalScale={0.5}
        />
      </mesh>
      <mesh castShadow position={[0, -0.25, 0]}>
        <boxGeometry args={[coverAspect - 0.01, 0.5, spineAspect - 0.01]} />
        <shadowMaterial />
      </mesh>
    </group>
  );
}

function PerfectBoundBook({
  coverMap,
  spineMap,
}: {
  coverMap: Texture;
  spineMap: Texture;
}) {
  const pageMap = useLoader(TextureLoader, "page-effect.png");
  const coverNormalMap = useLoader(
    TextureLoader,
    "perfectbound-cover-normal.png",
  );
  const spineNormalMap = useLoader(
    TextureLoader,
    "perfectbound-spine-normal.png",
  );
  const coverAspect = coverMap.image.width / coverMap.image.height;
  const spineAspect = spineMap.image.width / spineMap.image.height;
  return (
    <group>
      <mesh castShadow receiveShadow position={[0, 0, spineAspect / 2]}>
        <planeGeometry args={[coverAspect, 1]} />
        <meshStandardMaterial
          map={coverMap}
          normalMap={coverNormalMap}
          side={2}
          shadowSide={2}
          normalScale={0.7}
        />
      </mesh>
      <mesh
        castShadow
        receiveShadow
        rotation={[0, -Math.PI / 2.0, 0]}
        position={[-coverAspect / 2, 0, 0]}
      >
        <planeGeometry args={[spineAspect, 1]} />
        <meshStandardMaterial
          map={spineMap}
          normalMap={spineNormalMap}
          side={2}
          shadowSide={2}
          normalScale={0.7}
        />
      </mesh>
      <mesh
        castShadow
        receiveShadow
        rotation={[-Math.PI / 2.0, 0, 0]}
        position={[0, 0.5, 0]}
      >
        <planeGeometry args={[coverAspect, spineAspect]} />
        <meshStandardMaterial map={pageMap} side={2} shadowSide={2} />
      </mesh>
      <mesh castShadow position={[0, -0.25, 0]}>
        <boxGeometry args={[coverAspect - 0.01, 0.5, spineAspect - 0.01]} />
        <shadowMaterial />
      </mesh>
    </group>
  );
}

interface GeometryContainer {
  geometry: BufferGeometry;
}

function SaddlestitchBook({ coverMap }: { coverMap: Texture }) {
  const pageMap = useLoader(TextureLoader, "page-effect.png");
  const coverAspect = coverMap.image.width / coverMap.image.height;
  const { nodes } = useGLTF("saddlestitch.glb");
  return (
    <group scale={[coverAspect, 1, 1]} position={[0, -0.002, 0]}>
      <mesh
        castShadow
        receiveShadow
        geometry={(nodes.Cover as unknown as GeometryContainer).geometry}
      >
        <meshStandardMaterial map={coverMap} side={2} shadowSide={2} />
      </mesh>
      <mesh
        receiveShadow
        geometry={(nodes.Pages as unknown as GeometryContainer).geometry}
      >
        <meshStandardMaterial map={pageMap} side={2} />
      </mesh>
    </group>
  );
}

// Real-world spiral/coil binding is commonly wound at 4 loops per inch of
// book height ("4:1" pitch) -- used below to size the coil to any book
// instead of stretching a fixed-loop-count texture to fit.
const SPIRAL_LOOPS_PER_INCH = 4;
const SPIRAL_MIN_LOOPS = 6;
const SPIRAL_MAX_LOOPS = 80;
// Matches the 300ppi assumption BookDisplay's own "@ 300ppi" readout uses
// to turn the uploaded cover's pixel dimensions into inches.
const ASSUMED_COVER_PPI = 300;

/**
 * Number of individual coil loops for a book `coverPixelHeight` pixels
 * tall, at the real-world 4-loops-per-inch pitch above, clamped to a sane
 * range so pathological inputs (a near-zero or absurdly tall cover) can't
 * produce zero or thousands of loops.
 */
function spiralLoopCount(coverPixelHeight: number): number {
  const heightInches = coverPixelHeight / ASSUMED_COVER_PPI;
  const raw = Math.round(heightInches * SPIRAL_LOOPS_PER_INCH);
  return Math.max(SPIRAL_MIN_LOOPS, Math.min(SPIRAL_MAX_LOOPS, raw));
}

/**
 * The spiral coil itself, as real geometry instead of the old flat plane +
 * `spiralbound-spine-normal.png` normal-map illusion: `loopCount` individual
 * rings (three.js torus primitives), evenly spaced down the spine so the
 * coil actually adjusts to the book's height instead of a fixed-pattern
 * texture being stretched or squished to fit.
 *
 * Each ring is rotated 90 degrees about the x-axis so its axis of symmetry
 * runs along y (the spine's height) -- matching how a real spiral coil is
 * wound around a rod parallel to the book's spine -- with its main radius
 * set to `spineWidth / 2` so the ring's front/back extent lands exactly on
 * the front and back cover planes (which sit at z = +-spineWidth / 2) and
 * never protrudes past them ("flush with cover"). The half of each ring
 * facing into the book is naturally hidden behind the flat spine backdrop
 * plane; only the half bulging out to -x (toward the camera) is visible,
 * which is what actually reads as a wire loop.
 */
function SpiralCoil({
  spineX,
  spineWidth,
  loopCount,
}: {
  spineX: number;
  spineWidth: number;
  loopCount: number;
}) {
  const ringRadius = spineWidth / 2;
  const spacing = 1 / loopCount;
  // Wire (tube) radius: thick enough to read as a real wire, but capped so
  // neighboring loops never visually merge and it never exceeds the ring's
  // own radius.
  const wireRadius = Math.min(
    spineWidth * 0.18,
    spacing * 0.35,
    ringRadius * 0.6,
  );
  const loopYs = useMemo(() => {
    const ys: number[] = [];
    for (let i = 0; i < loopCount; i++) {
      ys.push(-0.5 + (i + 0.5) * spacing);
    }
    return ys;
  }, [loopCount, spacing]);

  return (
    <group>
      {loopYs.map((y, i) => (
        <mesh
          key={i}
          castShadow
          receiveShadow
          position={[spineX, y, 0]}
          rotation={[Math.PI / 2, 0, 0]}
        >
          <torusGeometry args={[ringRadius, wireRadius, 10, 28]} />
          <meshStandardMaterial color="#f2f1ea" roughness={0.35} />
        </mesh>
      ))}
    </group>
  );
}

function SpiralBoundBook({
  coverMap,
  spineWidth,
}: {
  coverMap: Texture;
  spineWidth: number;
}) {
  const pageMap = useLoader(TextureLoader, "page-effect.png");
  const spineMap = useLoader(TextureLoader, "page-effect-vertical.png");
  const coverAspect = coverMap.image.width / coverMap.image.height;
  const spineAspect = spineMap.image.width / spineMap.image.height;
  const loopCount = useMemo(
    () => spiralLoopCount(coverMap.image.height),
    [coverMap.image.height],
  );
  return (
    <group>
      <mesh castShadow receiveShadow position={[0, 0, spineWidth / 2]}>
        <planeGeometry args={[coverAspect, 1]} />
        <meshStandardMaterial
          map={coverMap}
          side={2}
          shadowSide={2}
          normalScale={0.7}
        />
      </mesh>
      <mesh
        castShadow
        receiveShadow
        rotation={[0, -Math.PI / 2.0, 0]}
        position={[-coverAspect / 2, 0, 0]}
      >
        <planeGeometry args={[spineWidth, 1]} />
        <meshStandardMaterial map={spineMap} side={2} shadowSide={2} />
      </mesh>
      <SpiralCoil
        spineX={-coverAspect / 2}
        spineWidth={spineWidth}
        loopCount={loopCount}
      />
      <mesh
        castShadow
        receiveShadow
        rotation={[-Math.PI / 2.0, 0, 0]}
        position={[0, 0.5, 0]}
      >
        <planeGeometry args={[coverAspect, spineWidth]} />
        <meshStandardMaterial map={pageMap} side={2} shadowSide={2} />
      </mesh>
      <mesh castShadow position={[0, -0.25, 0]}>
        <boxGeometry args={[coverAspect - 0.01, 0.5, spineAspect - 0.01]} />
        <shadowMaterial />
      </mesh>
    </group>
  );
}

/**
 * Fires `onSettled` once `targetFrames` real animation frames have elapsed
 * since `watchKey` last changed. Used to detect when the temporal
 * AccumulativeShadows pass (frames={100} below) has finished, so callers
 * (like the Download/Copy buttons) can tell when the render is actually
 * done instead of just guessing on a timer.
 */
function SettleWatcher({
  watchKey,
  onSettled,
  targetFrames = 130,
}: {
  watchKey: string;
  onSettled: () => void;
  targetFrames?: number;
}) {
  const frameCount = useRef(0);
  const fired = useRef(false);

  useEffect(() => {
    frameCount.current = 0;
    fired.current = false;
  }, [watchKey]);

  useFrame(() => {
    if (fired.current) return;
    frameCount.current += 1;
    if (frameCount.current >= targetFrames) {
      fired.current = true;
      onSettled();
    }
  });

  return null;
}

/**
 * Wrapped in memo() below: drei's AccumulativeShadows resets and re-bakes
 * its shadow pass on every re-render of its parent tree (its reset effect
 * has no dependency array), not just when the cover/spine/settings actually
 * change. Without memo, an unrelated re-render of App (e.g. the Download/
 * Copy buttons re-enabling) would re-render this component and visibly
 * restart the shadow bake right after it just finished. memo skips the
 * re-render entirely when none of these props actually changed.
 */
function BookDisplay({
  coverUrl,
  spineUrl,
  backColor,
  spineWidth,
  bookType,
  scalingMode,
  size,
  cornerRadius,
  onSettled,
}: {
  coverUrl: string;
  spineUrl: string;
  backColor: string;
  spineWidth: number;
  bookType: BookType;
  scalingMode: ScalingMode;
  size: number;
  cornerRadius: number;
  onSettled?: () => void;
}) {
  const coverMap = useLoader(TextureLoader, coverUrl);
  const spineMap = useLoader(TextureLoader, spineUrl);

  const coverAspect = coverMap.image.width / coverMap.image.height;
  const spineAspect = spineMap.image.width / spineMap.image.height;

  let { imageWidth, imageHeight, zoom } = useMemo(() => {
    let itemScalingInv = coverAspect;
    if (bookType !== BookType.Saddlestitch) itemScalingInv += spineAspect * 0.4;

    if (scalingMode === ScalingMode.FixedWidth) {
      return {
        imageWidth: size,
        imageHeight: (size * 0.8) / itemScalingInv,
        zoom: size / itemScalingInv / 600,
      };
    } else {
      return {
        imageWidth: size * 1.3 * itemScalingInv,
        imageHeight: size,
        zoom: size / 480,
      };
    }
  }, [scalingMode, size, coverAspect, spineAspect, bookType]);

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

  const watchKey = [
    coverUrl,
    spineUrl,
    backColor,
    spineWidth,
    bookType,
    scalingMode,
    size,
    cornerRadius,
  ].join("|");

  useEffect(() => {
    console.log("zoom: ", zoom);
  }, [zoom]);

  return (
    <div
      style={{
        width: `${viewWidth}px`,
        height: `${viewHeight}px`,
      }}
      className="relative flex flex-col items-center"
    >
      <Canvas
        shadows
        orthographic
        camera={{ position: [-4, 1.5, 10], zoom: 400, near: 1, far: 200 }}
        gl={{ antialias: true, preserveDrawingBuffer: true }}
        dpr={[dpr, dpr]}
      >
        <pointLight
          color={0xffffff}
          position={[-9, 25, 10]}
          intensity={7300.0}
          distance={0}
        />
        {onSettled ? (
          <SettleWatcher watchKey={watchKey} onSettled={onSettled} />
        ) : null}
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
          {bookType === BookType.Hardcover ? (
            <HardcoverBook
              coverMap={coverMap}
              spineMap={spineMap}
              backColor={backColor}
            />
          ) : null}
          {bookType === BookType.BoardBook ? (
            <BoardBookBook
              coverMap={coverMap}
              spineMap={spineMap}
              cornerRadius={cornerRadius}
            />
          ) : null}
          {bookType === BookType.PerfectBound ? (
            <PerfectBoundBook coverMap={coverMap} spineMap={spineMap} />
          ) : null}
          {bookType === BookType.Saddlestitch ? (
            <SaddlestitchBook coverMap={coverMap} />
          ) : null}
          {bookType === BookType.SpiralBound ? (
            <SpiralBoundBook coverMap={coverMap} spineWidth={spineWidth} />
          ) : null}
          <mesh
            castShadow
            rotation={[-Math.PI / 2.0, 0, 0]}
            position={[0, -0.501, 0]}
          >
            <planeGeometry args={[2, 2]} />
            <shadowMaterial transparent opacity={0} />
          </mesh>
          <AccumulativeShadows
            position={[0, -0.5, 0]}
            temporal
            frames={100}
            alphaTest={0.99}
            opacity={1.0}
          >
            <RandomizedLight radius={35} position={[5, 25, 5]} bias={0.001} />
          </AccumulativeShadows>
        </group>
      </Canvas>
      <div className="text-gray-200 text-sm font-medium absolute -bottom-8 text-center px-4 py-2 rounded-md z-10 bg-gray-600">
        <div>
          {imageWidth.toFixed(0)} &times; {imageHeight.toFixed(0)} pixels
        </div>
        <div>
          {(imageWidth / 300).toFixed(2)}" &times;{" "}
          {(imageHeight / 300).toFixed(2)}" @ 300ppi
        </div>
      </div>
    </div>
  );
}

export default memo(BookDisplay);
