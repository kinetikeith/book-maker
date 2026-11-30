import {
  BoxGeometry,
  BufferGeometry,
  DoubleSide,
  Group,
  Material,
  Mesh,
  MeshStandardMaterial,
  PlaneGeometry,
  ShadowMaterial,
  Texture,
  Vector2,
} from "three";
import { BookType } from "../enums.ts";

/** Static textures/geometry shared by every book type. */
export interface BookAssets {
  pageMap: Texture;
  pageVerticalMap: Texture;
  hardcoverCoverNormal: Texture;
  hardcoverSpineNormal: Texture;
  perfectboundCoverNormal: Texture;
  perfectboundSpineNormal: Texture;
  spiralboundSpineNormal: Texture;
  saddlestitchCover: BufferGeometry;
  saddlestitchPages: BufferGeometry;
}

export interface BookParams {
  bookType: BookType;
  coverMap: Texture;
  spineMap: Texture;
  backColor: string;
  spineWidth: number;
}

export function aspectOf(texture: Texture): number {
  const image = texture.image as { width: number; height: number };
  return image.width / image.height;
}

function standard(
  params: ConstructorParameters<typeof MeshStandardMaterial>[0] & {
    normalScaleScalar?: number;
  },
): MeshStandardMaterial {
  const { normalScaleScalar, ...rest } = params ?? {};
  const material = new MeshStandardMaterial({
    side: DoubleSide,
    shadowSide: DoubleSide,
    ...rest,
  });
  if (normalScaleScalar !== undefined)
    material.normalScale = new Vector2(normalScaleScalar, normalScaleScalar);
  return material;
}

function plane(
  width: number,
  height: number,
  material: Material,
  position: [number, number, number],
  rotation: [number, number, number] = [0, 0, 0],
  receiveShadow = true,
): Mesh {
  const mesh = new Mesh(new PlaneGeometry(width, height), material);
  mesh.position.set(...position);
  mesh.rotation.set(...rotation);
  mesh.castShadow = true;
  mesh.receiveShadow = receiveShadow;
  return mesh;
}

/**
 * Invisible box that only casts shadows (used by the WebGL renderer so the
 * open-bottomed book shells cast a solid shadow). The path tracer ignores
 * meshes with a ShadowMaterial.
 */
function shadowBox(width: number, depth: number): Mesh {
  const mesh = new Mesh(
    new BoxGeometry(width - 0.01, 0.5, depth - 0.01),
    new ShadowMaterial(),
  );
  mesh.position.set(0, -0.25, 0);
  mesh.castShadow = true;
  return mesh;
}

/**
 * Builds the book as a plain three.js scene graph, in "book units" where the
 * book is 1 unit tall and its base sits at y = -0.5. Both the WebGPU path
 * tracer and the WebGL fallback render this same graph.
 */
export function buildBookScene(params: BookParams, assets: BookAssets): Group {
  const { bookType, coverMap, spineMap, backColor, spineWidth } = params;
  const coverAspect = aspectOf(coverMap);
  const spineAspect = aspectOf(spineMap);
  const group = new Group();
  const halfPi = Math.PI / 2;

  switch (bookType) {
    case BookType.Hardcover: {
      group.add(
        plane(
          coverAspect,
          1,
          standard({
            map: coverMap,
            normalMap: assets.hardcoverCoverNormal,
            roughness: 0.1,
            normalScaleScalar: 0.5,
          }),
          [0, 0, spineAspect / 2],
        ),
        plane(
          spineAspect,
          1,
          standard({
            map: spineMap,
            normalMap: assets.hardcoverSpineNormal,
            roughness: 0.1,
            normalScaleScalar: 0.5,
          }),
          [-coverAspect / 2, 0, 0],
          [0, -halfPi, 0],
        ),
        plane(
          coverAspect,
          spineAspect,
          standard({ map: assets.pageMap }),
          [0, 0.49, 0],
          [-halfPi, 0, 0],
        ),
        plane(
          coverAspect,
          1,
          standard({
            normalMap: assets.hardcoverCoverNormal,
            color: backColor,
            roughness: 0.1,
            normalScaleScalar: 0.5,
          }),
          [0, 0, -spineAspect / 2],
        ),
        shadowBox(coverAspect, spineAspect),
      );
      break;
    }
    case BookType.PerfectBound: {
      group.add(
        plane(
          coverAspect,
          1,
          standard({
            map: coverMap,
            normalMap: assets.perfectboundCoverNormal,
            normalScaleScalar: 0.7,
          }),
          [0, 0, spineAspect / 2],
        ),
        plane(
          spineAspect,
          1,
          standard({
            map: spineMap,
            normalMap: assets.perfectboundSpineNormal,
            normalScaleScalar: 0.7,
          }),
          [-coverAspect / 2, 0, 0],
          [0, -halfPi, 0],
        ),
        plane(
          coverAspect,
          spineAspect,
          standard({ map: assets.pageMap }),
          [0, 0.5, 0],
          [-halfPi, 0, 0],
        ),
        shadowBox(coverAspect, spineAspect),
      );
      break;
    }
    case BookType.Saddlestitch: {
      const inner = new Group();
      inner.scale.set(coverAspect, 1, 1);
      inner.position.set(0, -0.002, 0);
      const cover = new Mesh(
        assets.saddlestitchCover,
        standard({ map: coverMap }),
      );
      cover.castShadow = true;
      cover.receiveShadow = true;
      const pages = new Mesh(
        assets.saddlestitchPages,
        new MeshStandardMaterial({ map: assets.pageMap, side: DoubleSide }),
      );
      pages.receiveShadow = true;
      inner.add(cover, pages);
      group.add(inner);
      break;
    }
    case BookType.SpiralBound: {
      const spineMapAspect = aspectOf(assets.pageVerticalMap);
      group.add(
        plane(
          coverAspect,
          1,
          standard({ map: coverMap, normalScaleScalar: 0.7 }),
          [0, 0, spineWidth / 2],
        ),
        plane(
          spineWidth,
          1,
          standard({
            map: assets.pageVerticalMap,
            normalMap: assets.spiralboundSpineNormal,
            normalScaleScalar: 0.35,
          }),
          [-coverAspect / 2, 0, 0],
          [0, -halfPi, 0],
        ),
        plane(
          coverAspect,
          spineWidth,
          standard({ map: assets.pageMap }),
          [0, 0.5, 0],
          [-halfPi, 0, 0],
        ),
        shadowBox(coverAspect, spineMapAspect),
      );
      break;
    }
  }

  return group;
}

/** Frees GPU-side three.js resources created by buildBookScene (not assets). */
export function disposeBookScene(group: Group) {
  group.traverse((object) => {
    if (object instanceof Mesh) {
      if (object.geometry.type !== "BufferGeometry") object.geometry.dispose();
      (object.material as Material).dispose();
    }
  });
}
