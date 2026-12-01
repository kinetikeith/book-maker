import { BookType, ScalingMode } from "../enums.ts";
import {
  BufferAttribute,
  Matrix4,
  Mesh,
  Object3D,
  ShadowMaterial,
  Vector3,
} from "three";

/** Orthographic camera description shared by both renderers. */
export interface OrthoCamera {
  /** Camera position; only its direction to `target` matters. */
  position: Vector3;
  target: Vector3;
  /** Half of the visible width/height in scene units. */
  halfWidth: number;
  halfHeight: number;
}

/** Transparent space, in output-image pixels, between the book and each image edge. Negative = the book runs past that edge. */
export interface Margins {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export function cameraBasis(camera: OrthoCamera) {
  const forward = camera.target.clone().sub(camera.position).normalize();
  const right = forward
    .clone()
    .cross(new Vector3(0, 1, 0))
    .normalize();
  const up = right.clone().cross(forward).normalize();
  return { forward, right, up };
}

/**
 * Exact screen-space margins of the book: every vertex of every visible
 * (non shadow-only) mesh is projected with the orthographic camera, which is
 * a linear map, so the extremes of the projected vertices are the extremes
 * of the rendered silhouette. Transforms above `root` are ignored, matching
 * the path tracer.
 */
export function measureBookMargins(
  root: Object3D,
  camera: OrthoCamera,
  width: number,
  height: number,
): Margins {
  root.updateWorldMatrix(true, true);
  const parentInverse = root.parent
    ? root.parent.matrixWorld.clone().invert()
    : new Matrix4();
  const { right, up } = cameraBasis(camera);
  const world = new Matrix4();
  const v = new Vector3();
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  root.traverseVisible((object) => {
    if (!(object instanceof Mesh)) return;
    if (object.material instanceof ShadowMaterial) return;
    world.multiplyMatrices(parentInverse, object.matrixWorld);
    const position = object.geometry.getAttribute(
      "position",
    ) as BufferAttribute;
    for (let i = 0; i < position.count; i++) {
      v.fromBufferAttribute(position, i).applyMatrix4(world).sub(camera.target);
      const x = v.dot(right);
      const y = v.dot(up);
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
  });

  if (minX === Infinity)
    return {
      left: width / 2,
      right: width / 2,
      top: height / 2,
      bottom: height / 2,
    };

  // Scene units -> pixels. Image x runs left->right, y runs top->bottom.
  const sx = width / (2 * camera.halfWidth);
  const sy = height / (2 * camera.halfHeight);
  return {
    left: (minX + camera.halfWidth) * sx,
    right: (camera.halfWidth - maxX) * sx,
    top: (camera.halfHeight - maxY) * sy,
    bottom: (minY + camera.halfHeight) * sy,
  };
}

/**
 * Edge mask falloff for t in [0, 1] (0 = image edge, 1 = book edge):
 * smoothstep of Schlick's bias, x / ((1/b - 2)(1 - x) + 1), which maps
 * 0.5 -> b. Bias 0.5 is plain smoothstep; above 0.5 the curve rises sooner
 * (keeps more shadow/reflection), below 0.5 it rises later.
 * Same formula as maskFalloff() in the path tracer shader.
 */
export function edgeMaskFalloff(t: number, bias = 0.5): number {
  const x = Math.min(1, Math.max(0, t));
  const b = Math.min(0.999, Math.max(0.001, bias));
  const biased = x / ((1 / b - 2) * (1 - x) + 1);
  return biased * biased * (3 - 2 * biased);
}

/**
 * Horizontal edge mask at image column x (pixels): 0 at the left/right
 * image edges, 1 from the book's edge inwards. Same formula as the shader.
 */
export function edgeMaskValue(
  x: number,
  width: number,
  margins: Margins,
  bias = 0.5,
): number {
  let m = 1;
  if (margins.left > 0) m *= edgeMaskFalloff(x / margins.left, bias);
  if (margins.right > 0)
    m *= edgeMaskFalloff((width - x) / margins.right, bias);
  return m;
}

/** Camera placement shared by both renderers (orthographic, looking at the origin). */
export const CAMERA_POSITION = new Vector3(-4, 1.5, 10);
export const CAMERA_ZOOM = 400;

/**
 * The camera both renderers effectively use, expressed around the unscaled
 * book. The WebGL renderer scales the book by (zoom / dpr) and uses a frustum
 * of (viewWidth / CAMERA_ZOOM); dividing one by the other gives the visible
 * extent in book units.
 */
export function bookCamera(
  imageWidth: number,
  imageHeight: number,
  zoom: number,
): OrthoCamera {
  return {
    position: CAMERA_POSITION,
    target: new Vector3(0, 0, 0),
    halfWidth: imageWidth / (2 * CAMERA_ZOOM * zoom),
    halfHeight: imageHeight / (2 * CAMERA_ZOOM * zoom),
  };
}

export interface FramingResult {
  imageWidth: number;
  imageHeight: number;
  zoom: number;
}

/** Image size and zoom before margin adjustments (the original framing rules). */
export function baseFraming(
  scalingMode: ScalingMode,
  size: number,
  coverAspect: number,
  spineAspect: number,
  bookType: BookType,
): FramingResult {
  let itemScalingInv = coverAspect;
  if (bookType !== BookType.Saddlestitch) itemScalingInv += spineAspect * 0.4;

  if (scalingMode === ScalingMode.FixedWidth) {
    return {
      imageWidth: size,
      imageHeight: (size * 0.8) / itemScalingInv,
      zoom: size / itemScalingInv / 600,
    };
  }
  return {
    imageWidth: size * 1.3 * itemScalingInv,
    imageHeight: size,
    zoom: size / 480,
  };
}

/** Extra transparent space above and below the book, as a fraction of the base framing's top + bottom margins. */
export const EXTRA_VERTICAL_MARGIN = 0.5;

/**
 * Final image size and zoom: the base framing with the book's top and bottom
 * margins (measured exactly from its projected silhouette) increased by
 * EXTRA_VERTICAL_MARGIN. The dimension the user fixed is kept exact:
 * - fixed width: the image grows taller, the book keeps its pixel size;
 * - fixed height: the book is scaled down to make room.
 * The camera is centred on the book, so the extra space splits evenly.
 */
export function frameBook(
  scene: Object3D | null,
  scalingMode: ScalingMode,
  size: number,
  coverAspect: number,
  spineAspect: number,
  bookType: BookType,
): FramingResult {
  const base = baseFraming(
    scalingMode,
    size,
    coverAspect,
    spineAspect,
    bookType,
  );
  if (!scene) return base;
  const margins = measureBookMargins(
    scene,
    bookCamera(base.imageWidth, base.imageHeight, base.zoom),
    base.imageWidth,
    base.imageHeight,
  );
  const vertical = margins.top + margins.bottom;
  if (vertical <= 0) return base;
  const extra = EXTRA_VERTICAL_MARGIN * vertical;
  if (scalingMode === ScalingMode.FixedWidth)
    return { ...base, imageHeight: base.imageHeight + extra };

  const bookHeight = base.imageHeight - vertical;
  const newBookHeight = bookHeight - extra;
  if (bookHeight <= 0 || newBookHeight <= 0) return base;
  return { ...base, zoom: (base.zoom * newBookHeight) / bookHeight };
}
