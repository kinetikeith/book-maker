import {
  BufferAttribute,
  Material,
  Matrix3,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Object3D,
  ShadowMaterial,
  SRGBColorSpace,
  Texture,
  Vector2,
  Vector3,
} from "three";

/** Floats per triangle: 10 x vec4 (p0 p1 p2 n0 n1 n2 uv01 uv2 tangent bitangent). */
export const TRI_STRIDE = 40;
/** Bytes per BVH node: vec3 min, u32, vec3 max, u32. */
export const NODE_STRIDE_BYTES = 32;
/** Floats per material: vec4 color, i32 map, i32 normalMap, f32 normalScale, f32 roughness. */
export const MATERIAL_STRIDE = 8;

export interface TextureRef {
  texture: Texture;
  srgb: boolean;
}

export interface SceneData {
  triangles: Float32Array;
  nodes: ArrayBuffer;
  materials: ArrayBuffer;
  textures: TextureRef[];
  triangleCount: number;
  nodeCount: number;
}

interface BuildTri {
  data: Float32Array;
  min: Vector3;
  max: Vector3;
  centroid: Vector3;
}

const MAX_LEAF_SIZE = 4;
const SAH_BINS = 12;

/**
 * Flattens every visible mesh under `root` into triangles in `root`'s
 * parent space (any transform above `root` is ignored, so it doesn't matter
 * whether another renderer currently has it attached to a scaled group), builds
 * a binned-SAH BVH over them and packs everything into GPU-ready buffers.
 * Meshes using ShadowMaterial (shadow-only helpers) are skipped.
 */
export function buildSceneData(root: Object3D, maxTextures: number): SceneData {
  root.updateWorldMatrix(true, true);
  // Undo whatever `root` is currently attached to, e.g. the WebGL renderer's
  // zoom-scaled group, which R3F only detaches asynchronously on unmount.
  const parentInverse = root.parent
    ? root.parent.matrixWorld.clone().invert()
    : new Matrix4();
  const world = new Matrix4();
  const normalMatrix = new Matrix3();

  const materialIndex = new Map<Material, number>();
  const materialList: MeshStandardMaterial[] = [];
  const textureIndex = new Map<Texture, number>();
  const textures: TextureRef[] = [];
  const tris: BuildTri[] = [];

  const registerTexture = (texture: Texture | null): number => {
    if (texture === null) return -1;
    let index = textureIndex.get(texture);
    if (index === undefined) {
      if (textures.length >= maxTextures) {
        console.warn("Path tracer: texture limit reached, ignoring texture");
        return -1;
      }
      index = textures.length;
      textures.push({
        texture,
        srgb: texture.colorSpace === SRGBColorSpace,
      });
      textureIndex.set(texture, index);
    }
    return index;
  };

  const materialData: number[] = [];

  const registerMaterial = (material: MeshStandardMaterial): number => {
    let index = materialIndex.get(material);
    if (index === undefined) {
      index = materialList.length;
      materialList.push(material);
      materialIndex.set(material, index);
      materialData.push(
        material.color.r,
        material.color.g,
        material.color.b,
        0,
        registerTexture(material.map),
        registerTexture(material.normalMap),
        material.normalMap ? material.normalScale.x : 0,
        material.roughness,
      );
    }
    return index;
  };

  const p = [new Vector3(), new Vector3(), new Vector3()];
  const n = [new Vector3(), new Vector3(), new Vector3()];
  const uv = [new Vector2(), new Vector2(), new Vector2()];
  const e1 = new Vector3();
  const e2 = new Vector3();
  const tangent = new Vector3();
  const bitangent = new Vector3();
  const faceNormal = new Vector3();

  root.traverseVisible((object) => {
    if (!(object instanceof Mesh)) return;
    const material = object.material as Material;
    if (material instanceof ShadowMaterial) return;
    if (!(material instanceof MeshStandardMaterial)) return;

    const matIndex = registerMaterial(material);
    const geometry = object.geometry;
    const position = geometry.getAttribute("position") as BufferAttribute;
    const normal = geometry.getAttribute("normal") as BufferAttribute | null;
    const uvAttr = geometry.getAttribute("uv") as BufferAttribute | null;
    const index = geometry.getIndex();
    world.multiplyMatrices(parentInverse, object.matrixWorld);
    normalMatrix.getNormalMatrix(world);
    const count = index ? index.count : position.count;

    for (let i = 0; i < count; i += 3) {
      for (let k = 0; k < 3; k++) {
        const vi = index ? index.getX(i + k) : i + k;
        p[k].fromBufferAttribute(position, vi).applyMatrix4(world);
        if (normal)
          n[k]
            .fromBufferAttribute(normal, vi)
            .applyMatrix3(normalMatrix)
            .normalize();
        if (uvAttr) uv[k].fromBufferAttribute(uvAttr, vi);
        else uv[k].set(0, 0);
      }

      e1.subVectors(p[1], p[0]);
      e2.subVectors(p[2], p[0]);
      faceNormal.crossVectors(e1, e2).normalize();
      if (!normal) for (let k = 0; k < 3; k++) n[k].copy(faceNormal);

      // Tangent frame from UV derivatives (dP/du, dP/dv), as three.js does
      // for normal maps on geometry without a tangent attribute.
      const du1 = uv[1].x - uv[0].x;
      const dv1 = uv[1].y - uv[0].y;
      const du2 = uv[2].x - uv[0].x;
      const dv2 = uv[2].y - uv[0].y;
      const det = du1 * dv2 - du2 * dv1;
      if (Math.abs(det) > 1e-12) {
        const r = 1 / det;
        tangent
          .copy(e1)
          .multiplyScalar(dv2)
          .addScaledVector(e2, -dv1)
          .multiplyScalar(r);
        bitangent
          .copy(e2)
          .multiplyScalar(du1)
          .addScaledVector(e1, -du2)
          .multiplyScalar(r);
      } else {
        tangent.set(1, 0, 0);
        bitangent.set(0, 1, 0);
      }

      const data = new Float32Array(TRI_STRIDE);
      data.set([p[0].x, p[0].y, p[0].z, matIndex], 0);
      data.set([p[1].x, p[1].y, p[1].z, 0], 4);
      data.set([p[2].x, p[2].y, p[2].z, 0], 8);
      data.set([n[0].x, n[0].y, n[0].z, 0], 12);
      data.set([n[1].x, n[1].y, n[1].z, 0], 16);
      data.set([n[2].x, n[2].y, n[2].z, 0], 20);
      data.set([uv[0].x, uv[0].y, uv[1].x, uv[1].y], 24);
      data.set([uv[2].x, uv[2].y, 0, 0], 28);
      data.set([tangent.x, tangent.y, tangent.z, 0], 32);
      data.set([bitangent.x, bitangent.y, bitangent.z, 0], 36);

      const min = p[0].clone().min(p[1]).min(p[2]);
      const max = p[0].clone().max(p[1]).max(p[2]);
      tris.push({
        data,
        min,
        max,
        centroid: min.clone().add(max).multiplyScalar(0.5),
      });
    }
  });

  if (materialData.length === 0) materialData.push(1, 1, 1, 0, -1, -1, 0, 1);

  const { nodes, order } = buildBvh(tris);

  const triangles = new Float32Array(Math.max(order.length, 1) * TRI_STRIDE);
  order.forEach((triIndex, i) =>
    triangles.set(tris[triIndex].data, i * TRI_STRIDE),
  );

  const nodeBuffer = new ArrayBuffer(
    Math.max(nodes.length, 1) * NODE_STRIDE_BYTES,
  );
  const nodeF32 = new Float32Array(nodeBuffer);
  const nodeU32 = new Uint32Array(nodeBuffer);
  nodes.forEach((node, i) => {
    const o = i * 8;
    nodeF32[o + 0] = node.min.x;
    nodeF32[o + 1] = node.min.y;
    nodeF32[o + 2] = node.min.z;
    nodeU32[o + 3] = node.leftOrFirst;
    nodeF32[o + 4] = node.max.x;
    nodeF32[o + 5] = node.max.y;
    nodeF32[o + 6] = node.max.z;
    nodeU32[o + 7] = node.count;
  });
  if (nodes.length === 0) {
    // Empty scene: a single leaf with an inverted box that is never hit.
    nodeF32.set([1e30, 1e30, 1e30], 0);
    nodeF32.set([-1e30, -1e30, -1e30], 4);
  }

  const materials = new ArrayBuffer(materialData.length * 4);
  const matF32 = new Float32Array(materials);
  const matI32 = new Int32Array(materials);
  for (let i = 0; i < materialData.length; i += MATERIAL_STRIDE) {
    matF32.set(materialData.slice(i, i + 4), i);
    matI32[i + 4] = materialData[i + 4];
    matI32[i + 5] = materialData[i + 5];
    matF32[i + 6] = materialData[i + 6];
    matF32[i + 7] = materialData[i + 7];
  }

  return {
    triangles,
    nodes: nodeBuffer,
    materials,
    textures,
    triangleCount: order.length,
    nodeCount: Math.max(nodes.length, 1),
  };
}

interface BvhNode {
  min: Vector3;
  max: Vector3;
  /** Index of left child (right = left + 1) for inner nodes, first triangle for leaves. */
  leftOrFirst: number;
  /** Triangle count; 0 for inner nodes. */
  count: number;
}

function surfaceArea(min: Vector3, max: Vector3): number {
  const dx = max.x - min.x;
  const dy = max.y - min.y;
  const dz = max.z - min.z;
  return 2 * (dx * dy + dy * dz + dz * dx);
}

function buildBvh(tris: BuildTri[]): { nodes: BvhNode[]; order: number[] } {
  const order = tris.map((_, i) => i);
  const nodes: BvhNode[] = [];
  if (tris.length === 0) return { nodes, order };

  const bounds = (first: number, count: number) => {
    const min = new Vector3(Infinity, Infinity, Infinity);
    const max = new Vector3(-Infinity, -Infinity, -Infinity);
    for (let i = first; i < first + count; i++) {
      min.min(tris[order[i]].min);
      max.max(tris[order[i]].max);
    }
    return { min, max };
  };

  const root: BvhNode = {
    ...bounds(0, tris.length),
    leftOrFirst: 0,
    count: tris.length,
  };
  nodes.push(root);
  const stack = [0];

  while (stack.length > 0) {
    const node = nodes[stack.pop()!];
    if (node.count <= MAX_LEAF_SIZE) continue;

    // Binned SAH split over centroid bounds.
    const cmin = new Vector3(Infinity, Infinity, Infinity);
    const cmax = new Vector3(-Infinity, -Infinity, -Infinity);
    for (let i = node.leftOrFirst; i < node.leftOrFirst + node.count; i++) {
      cmin.min(tris[order[i]].centroid);
      cmax.max(tris[order[i]].centroid);
    }

    let bestAxis = -1;
    let bestSplit = 0;
    let bestCost = Infinity;
    for (let axis = 0; axis < 3; axis++) {
      const lo = cmin.getComponent(axis);
      const hi = cmax.getComponent(axis);
      if (hi - lo < 1e-9) continue;
      const binCount = new Array(SAH_BINS).fill(0);
      const binMin = Array.from(
        { length: SAH_BINS },
        () => new Vector3(Infinity, Infinity, Infinity),
      );
      const binMax = Array.from(
        { length: SAH_BINS },
        () => new Vector3(-Infinity, -Infinity, -Infinity),
      );
      const scale = SAH_BINS / (hi - lo);
      for (let i = node.leftOrFirst; i < node.leftOrFirst + node.count; i++) {
        const tri = tris[order[i]];
        const b = Math.min(
          SAH_BINS - 1,
          Math.floor((tri.centroid.getComponent(axis) - lo) * scale),
        );
        binCount[b]++;
        binMin[b].min(tri.min);
        binMax[b].max(tri.max);
      }
      for (let split = 1; split < SAH_BINS; split++) {
        const lMin = new Vector3(Infinity, Infinity, Infinity);
        const lMax = new Vector3(-Infinity, -Infinity, -Infinity);
        const rMin = new Vector3(Infinity, Infinity, Infinity);
        const rMax = new Vector3(-Infinity, -Infinity, -Infinity);
        let lCount = 0;
        let rCount = 0;
        for (let b = 0; b < SAH_BINS; b++) {
          if (binCount[b] === 0) continue;
          if (b < split) {
            lCount += binCount[b];
            lMin.min(binMin[b]);
            lMax.max(binMax[b]);
          } else {
            rCount += binCount[b];
            rMin.min(binMin[b]);
            rMax.max(binMax[b]);
          }
        }
        if (lCount === 0 || rCount === 0) continue;
        const cost =
          lCount * surfaceArea(lMin, lMax) + rCount * surfaceArea(rMin, rMax);
        if (cost < bestCost) {
          bestCost = cost;
          bestAxis = axis;
          bestSplit = lo + split / scale;
        }
      }
    }

    if (
      bestAxis < 0 ||
      bestCost >= node.count * surfaceArea(node.min, node.max)
    )
      continue;

    // Partition triangles in place.
    let i = node.leftOrFirst;
    let j = i + node.count - 1;
    while (i <= j) {
      if (tris[order[i]].centroid.getComponent(bestAxis) < bestSplit) i++;
      else {
        [order[i], order[j]] = [order[j], order[i]];
        j--;
      }
    }
    const leftCount = i - node.leftOrFirst;
    if (leftCount === 0 || leftCount === node.count) continue;

    const leftIndex = nodes.length;
    nodes.push(
      {
        ...bounds(node.leftOrFirst, leftCount),
        leftOrFirst: node.leftOrFirst,
        count: leftCount,
      },
      {
        ...bounds(i, node.count - leftCount),
        leftOrFirst: i,
        count: node.count - leftCount,
      },
    );
    node.leftOrFirst = leftIndex;
    node.count = 0;
    stack.push(leftIndex, leftIndex + 1);
  }

  return { nodes, order };
}
