export const MAX_TEXTURES = 8;

const textureBindings = Array.from(
  { length: MAX_TEXTURES },
  (_, i) => `@group(1) @binding(${i + 1}) var tex${i}: texture_2d<f32>;`,
).join("\n");

const textureCases = Array.from(
  { length: MAX_TEXTURES },
  (_, i) =>
    `    case ${i}: { return textureSampleLevel(tex${i}, texSampler, uv, 0.0); }`,
).join("\n");

/**
 * Progressive path tracer. Each invocation traces `samplesPerDispatch` paths
 * through one pixel and adds the result to the accumulation buffer.
 *
 * Output per pixel is premultiplied linear RGB + alpha. The ground is a
 * "shadow catcher": it is transparent, and only darkens (raises alpha) where
 * the book occludes the shadow light / ambient sky, so the exported PNG keeps
 * a transparent background like the WebGL renderer did.
 */
export const traceShader = /* wgsl */ `
const PI = 3.14159265359;
const INF = 1e30;
const EPS = 1e-4;

struct Tri {
  p0: vec4f, p1: vec4f, p2: vec4f,
  n0: vec4f, n1: vec4f, n2: vec4f,
  uv01: vec4f, uv2: vec4f,
  tangent: vec4f, bitangent: vec4f,
};

struct Node {
  bmin: vec3f, leftOrFirst: u32,
  bmax: vec3f, count: u32,
};

struct Material {
  color: vec4f,
  mapIndex: i32,
  normalIndex: i32,
  normalScale: f32,
  roughness: f32,
};

struct Uniforms {
  camOrigin: vec4f,        // xyz: point on the image plane centre
  camRight: vec4f,         // xyz: half-width vector
  camUp: vec4f,            // xyz: half-height vector
  camForward: vec4f,       // xyz: view direction
  keyLight: vec4f,         // xyz: position, w: radius
  keyRadiance: vec4f,      // rgb: emitted radiance
  shadowLight: vec4f,      // xyz: centre, w: cube side (ground shadow only)
  environment: vec4f,      // rgb: uniform sky radiance, w: ground height
  groundParams: vec4f,     // x: albedo, y: shadow ambient fraction, z: shadow alphaTest, w: shadow opacity
  size: vec2u,
  frame: u32,
  samplesPerDispatch: u32,
  maxBounces: u32,
  triangleCount: u32,
  rowStart: u32,           // this dispatch covers rows [rowStart, rowEnd)
  rowEnd: u32,
  overwrite: u32,          // 1 on the first pass: replace instead of accumulate
  maskBias: f32,           // edge mask falloff bias in (0, 1); 0.5 = plain smoothstep
  maskLeft: f32,           // shadow edge mask gradient widths in pixels (= book margins; 0 = off)
  maskRight: f32,
  reflection: vec4f,       // x: ground roughness, y: strength, z: bottom margin (px), w: F0
  shadowNorm: vec4f,       // x: scale making open ground receive the same light at any light angle
};

@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var<storage, read> tris: array<Tri>;
@group(0) @binding(2) var<storage, read> nodes: array<Node>;
@group(0) @binding(3) var<storage, read> materials: array<Material>;
@group(0) @binding(4) var<storage, read_write> accum: array<vec4f>;

@group(1) @binding(0) var texSampler: sampler;
${textureBindings}

fn sampleTexture(index: i32, uv: vec2f) -> vec4f {
  switch index {
${textureCases}
    default: { return vec4f(1.0); }
  }
}

// ---------------------------------------------------------------- random
var<private> rngState: u32;

fn pcg(v: u32) -> u32 {
  let state = v * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

fn rand() -> f32 {
  rngState = pcg(rngState);
  return f32(rngState >> 8u) / 16777216.0;
}

fn rand2() -> vec2f {
  return vec2f(rand(), rand());
}

// ---------------------------------------------------------------- geometry
struct Hit {
  t: f32,
  tri: u32,
  b: vec2f,
};

fn intersectTri(ro: vec3f, rd: vec3f, tri: Tri, tMax: f32) -> vec3f {
  // Möller–Trumbore; returns (t, u, v) or t = INF on miss.
  let e1 = tri.p1.xyz - tri.p0.xyz;
  let e2 = tri.p2.xyz - tri.p0.xyz;
  let pv = cross(rd, e2);
  let det = dot(e1, pv);
  if (abs(det) < 1e-12) { return vec3f(INF, 0.0, 0.0); }
  let inv = 1.0 / det;
  let tv = ro - tri.p0.xyz;
  let bu = dot(tv, pv) * inv;
  if (bu < 0.0 || bu > 1.0) { return vec3f(INF, 0.0, 0.0); }
  let qv = cross(tv, e1);
  let bv = dot(rd, qv) * inv;
  if (bv < 0.0 || bu + bv > 1.0) { return vec3f(INF, 0.0, 0.0); }
  let t = dot(e2, qv) * inv;
  if (t <= EPS || t >= tMax) { return vec3f(INF, 0.0, 0.0); }
  return vec3f(t, bu, bv);
}

fn intersectBox(ro: vec3f, invRd: vec3f, bmin: vec3f, bmax: vec3f, tMax: f32) -> f32 {
  let t0 = (bmin - ro) * invRd;
  let t1 = (bmax - ro) * invRd;
  let tNear = max(max(min(t0.x, t1.x), min(t0.y, t1.y)), min(t0.z, t1.z));
  let tFar = min(min(max(t0.x, t1.x), max(t0.y, t1.y)), max(t0.z, t1.z));
  if (tFar >= max(tNear, 0.0) && tNear < tMax) { return max(tNear, 0.0); }
  return INF;
}

fn traceScene(ro: vec3f, rd: vec3f, tMaxIn: f32, anyHit: bool) -> Hit {
  var hit = Hit(tMaxIn, 0xffffffffu, vec2f(0.0));
  if (u.triangleCount == 0u) { return hit; }
  let invRd = 1.0 / select(rd, vec3f(1e-20), abs(rd) < vec3f(1e-20));
  var stack: array<u32, 32>;
  var sp = 0u;
  var nodeIndex = 0u;
  if (intersectBox(ro, invRd, nodes[0].bmin, nodes[0].bmax, hit.t) == INF) { return hit; }
  loop {
    let node = nodes[nodeIndex];
    if (node.count > 0u) {
      for (var i = node.leftOrFirst; i < node.leftOrFirst + node.count; i++) {
        let r = intersectTri(ro, rd, tris[i], hit.t);
        if (r.x < hit.t) {
          hit = Hit(r.x, i, r.yz);
          if (anyHit) { return hit; }
        }
      }
    } else {
      let left = node.leftOrFirst;
      let right = left + 1u;
      let dl = intersectBox(ro, invRd, nodes[left].bmin, nodes[left].bmax, hit.t);
      let dr = intersectBox(ro, invRd, nodes[right].bmin, nodes[right].bmax, hit.t);
      if (dl < INF || dr < INF) {
        var near = left;
        var far = right;
        var dNear = dl;
        var dFar = dr;
        if (dr < dl) { near = right; far = left; dNear = dr; dFar = dl; }
        if (dFar < INF && sp < 32u) { stack[sp] = far; sp++; }
        nodeIndex = near;
        continue;
      }
    }
    // Pop, skipping nodes that are now farther than the closest hit.
    var found = false;
    while (sp > 0u) {
      sp--;
      let candidate = stack[sp];
      if (intersectBox(ro, invRd, nodes[candidate].bmin, nodes[candidate].bmax, hit.t) < INF) {
        nodeIndex = candidate;
        found = true;
        break;
      }
    }
    if (!found) { break; }
  }
  return hit;
}

fn groundT(ro: vec3f, rd: vec3f) -> f32 {
  let groundY = u.environment.w;
  if (rd.y >= -1e-6) { return INF; }
  let t = (groundY - ro.y) / rd.y;
  return select(INF, t, t > EPS);
}

// ---------------------------------------------------------------- sampling
fn basis(n: vec3f) -> mat3x3f {
  // Duff et al. 2017, "Building an Orthonormal Basis, Revisited".
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + s * n.x * n.x * a, s * b, -s * n.x);
  let bt = vec3f(b, s + n.y * n.y * a, -n.y);
  return mat3x3f(t, bt, n);
}

fn sampleCosine(n: vec3f) -> vec3f {
  let r = rand2();
  let phi = 2.0 * PI * r.x;
  let sr = sqrt(r.y);
  return normalize(basis(n) * vec3f(cos(phi) * sr, sin(phi) * sr, sqrt(max(0.0, 1.0 - r.y))));
}

struct LightSample {
  dir: vec3f,
  dist: f32,
  pdf: f32,      // solid-angle pdf
};

fn sampleSphereLight(p: vec3f, center: vec3f, radius: f32) -> LightSample {
  let toLight = center - p;
  let d2 = dot(toLight, toLight);
  let d = sqrt(d2);
  let w = toLight / d;
  let sin2Max = min(radius * radius / d2, 1.0);
  let cosMax = sqrt(1.0 - sin2Max);
  let oneMinusCosMax = sin2Max / (1.0 + cosMax);
  let r = rand2();
  let oneMinusCos = r.x * oneMinusCosMax;
  let cosTheta = 1.0 - oneMinusCos;
  let sinTheta = sqrt(max(0.0, oneMinusCos * (2.0 - oneMinusCos)));
  let phi = 2.0 * PI * r.y;
  let dir = normalize(basis(w) * vec3f(cos(phi) * sinTheta, sin(phi) * sinTheta, cosTheta));
  return LightSample(dir, d - radius, 1.0 / (2.0 * PI * oneMinusCosMax));
}

// ---------------------------------------------------------------- BRDF
fn fresnelSchlick(cosTheta: f32, f0: vec3f) -> vec3f {
  return f0 + (1.0 - f0) * pow(1.0 - clamp(cosTheta, 0.0, 1.0), 5.0);
}

fn ggxD(nh: f32, a2: f32) -> f32 {
  let d = nh * nh * (a2 - 1.0) + 1.0;
  return a2 / (PI * d * d);
}

fn smithV(nv: f32, nl: f32, a2: f32) -> f32 {
  let gv = nl * sqrt(nv * nv * (1.0 - a2) + a2);
  let gl = nv * sqrt(nl * nl * (1.0 - a2) + a2);
  return 0.5 / max(gv + gl, 1e-7);
}

struct Surface {
  albedo: vec3f,
  alpha: f32,    // GGX alpha = roughness^2
  n: vec3f,
};

const F0 = vec3f(0.04);

fn evalBrdf(s: Surface, v: vec3f, l: vec3f) -> vec3f {
  let nl = dot(s.n, l);
  let nv = dot(s.n, v);
  if (nl <= 0.0 || nv <= 0.0) { return vec3f(0.0); }
  let h = normalize(v + l);
  let nh = max(dot(s.n, h), 0.0);
  let vh = max(dot(v, h), 0.0);
  let a2 = s.alpha * s.alpha;
  let f = fresnelSchlick(vh, F0);
  let spec = f * ggxD(nh, a2) * smithV(nv, nl, a2);
  let diffuse = (1.0 - f) * s.albedo / PI;
  return diffuse + spec;
}

fn specularProbability(s: Surface, v: vec3f) -> f32 {
  let f = fresnelSchlick(max(dot(s.n, v), 0.0), F0).x;
  let lum = dot(s.albedo, vec3f(0.2126, 0.7152, 0.0722));
  return clamp(f / max(f + lum * (1.0 - f), 1e-4), 0.1, 0.9);
}

fn brdfPdf(s: Surface, v: vec3f, l: vec3f, pSpec: f32) -> f32 {
  let nl = dot(s.n, l);
  if (nl <= 0.0) { return 0.0; }
  let h = normalize(v + l);
  let nh = max(dot(s.n, h), 0.0);
  let vh = max(dot(v, h), 1e-6);
  let a2 = s.alpha * s.alpha;
  let specPdf = ggxD(nh, a2) * nh / (4.0 * vh);
  let diffPdf = nl / PI;
  return pSpec * specPdf + (1.0 - pSpec) * diffPdf;
}

fn sampleBrdf(s: Surface, v: vec3f, pSpec: f32) -> vec3f {
  if (rand() < pSpec) {
    let r = rand2();
    let a2 = s.alpha * s.alpha;
    let cosTheta = sqrt((1.0 - r.x) / (1.0 + (a2 - 1.0) * r.x));
    let sinTheta = sqrt(max(0.0, 1.0 - cosTheta * cosTheta));
    let phi = 2.0 * PI * r.y;
    let h = normalize(basis(s.n) * vec3f(cos(phi) * sinTheta, sin(phi) * sinTheta, cosTheta));
    return reflect(-v, h);
  }
  return sampleCosine(s.n);
}

// ---------------------------------------------------------------- shading
struct ShadePoint {
  p: vec3f,
  ng: vec3f,
  surface: Surface,
};

fn shadePoint(ro: vec3f, rd: vec3f, hit: Hit) -> ShadePoint {
  let tri = tris[hit.tri];
  let w = 1.0 - hit.b.x - hit.b.y;
  let p = ro + rd * hit.t;
  var ng = normalize(cross(tri.p1.xyz - tri.p0.xyz, tri.p2.xyz - tri.p0.xyz));
  var n = normalize(tri.n0.xyz * w + tri.n1.xyz * hit.b.x + tri.n2.xyz * hit.b.y);
  let uv = tri.uv01.xy * w + tri.uv01.zw * hit.b.x + tri.uv2.xy * hit.b.y;
  let mat = materials[u32(tri.p0.w)];

  // Double-sided: face the shading frame towards the incoming ray.
  if (dot(ng, rd) > 0.0) { ng = -ng; }
  if (dot(n, ng) < 0.0) { n = -n; }

  var albedo = mat.color.rgb;
  if (mat.mapIndex >= 0) { albedo *= sampleTexture(mat.mapIndex, uv).rgb; }

  if (mat.normalIndex >= 0) {
    var mapN = sampleTexture(mat.normalIndex, uv).xyz * 2.0 - 1.0;
    mapN = vec3f(mapN.xy * mat.normalScale, mapN.z);
    let t = tri.tangent.xyz - n * dot(n, tri.tangent.xyz);
    let b = tri.bitangent.xyz - n * dot(n, tri.bitangent.xyz);
    let tl = length(t);
    let bl = length(b);
    if (tl > 1e-8 && bl > 1e-8) {
      let perturbed = normalize(mat3x3f(t / tl, b / bl, n) * mapN);
      // Keep the perturbed normal in the visible hemisphere.
      if (dot(perturbed, -rd) > 1e-3) { n = perturbed; }
    }
  }

  let roughness = clamp(mat.roughness, 0.04, 1.0);
  return ShadePoint(p, ng, Surface(albedo, roughness * roughness, n));
}

fn visible(p: vec3f, dir: vec3f, dist: f32) -> bool {
  return traceScene(p, dir, dist, true).t >= dist;
}

fn keyLightDirect(p: vec3f, ng: vec3f, s: Surface, v: vec3f) -> vec3f {
  let ls = sampleSphereLight(p, u.keyLight.xyz, u.keyLight.w);
  if (dot(ls.dir, ng) <= 0.0) { return vec3f(0.0); }
  let f = evalBrdf(s, v, ls.dir);
  if (all(f == vec3f(0.0))) { return vec3f(0.0); }
  if (!visible(p + ng * EPS, ls.dir, ls.dist)) { return vec3f(0.0); }
  return f * dot(s.n, ls.dir) * u.keyRadiance.rgb / ls.pdf;
}

/** Radiance leaving the (diffuse, lit) ground when seen by a bounce ray. */
fn groundRadiance(p: vec3f) -> vec3f {
  let up = vec3f(0.0, 1.0, 0.0);
  let ls = sampleSphereLight(p, u.keyLight.xyz, u.keyLight.w);
  var direct = vec3f(0.0);
  if (visible(p + up * EPS, ls.dir, ls.dist)) {
    direct = u.keyRadiance.rgb * max(ls.dir.y, 0.0) / (PI * ls.pdf);
  }
  return u.groundParams.x * (direct + u.environment.rgb);
}

const SHADOW_RAYS = 16u;

/**
 * Shadow-catcher alpha for a ground point, reproducing drei's
 * AccumulativeShadows/RandomizedLight as used by the WebGL renderer:
 *  - each light is directional, either jittered in a cube around
 *    shadowLight.xyz (probability 1 - ambient) or a uniformly random sky
 *    direction (probability ambient);
 *  - a white Lambert plane accumulates light = mean(cos * visibility);
 *  - alpha = (1 - 3 * light / alphaTest) * opacity, clamped.
 * The per-sample estimate uses several rays so the thresholding is applied
 * to a reasonably converged light value.
 */
fn groundShadowAlpha(p: vec3f) -> f32 {
  let origin = p + vec3f(0.0, EPS, 0.0);
  let ambient = u.groundParams.y;
  var light = 0.0;
  for (var i = 0u; i < SHADOW_RAYS; i++) {
    var dir: vec3f;
    if ((f32(i) + rand()) / f32(SHADOW_RAYS) < ambient) {
      // Uniform direction on the upper hemisphere.
      let r = rand2();
      let y = r.x;
      let s = sqrt(max(0.0, 1.0 - y * y));
      let phi = 2.0 * PI * r.y;
      dir = vec3f(cos(phi) * s, y, sin(phi) * s);
    } else {
      let jitter = (vec3f(rand(), rand(), rand()) - 0.5) * u.shadowLight.w;
      dir = normalize(u.shadowLight.xyz + jitter);
    }
    if (dir.y > 0.0 && visible(origin, dir, INF)) {
      light += dir.y;
    }
  }
  // Normalise so unoccluded ground always gets the default amount of light;
  // otherwise lowering the light would darken the whole ground plane.
  light *= u.shadowNorm.x / f32(SHADOW_RAYS);
  return clamp(1.0 - 3.0 * light / u.groundParams.z, 0.0, 1.0) * u.groundParams.w;
}

/**
 * Edge mask falloff: smoothstep of a biased t, 0 at t = 0 (image edge) and
 * 1 at t = 1 (book edge). Schlick's bias maps 0.5 -> bias, so bias 0.5 is
 * plain smoothstep, > 0.5 rises sooner (keeps more), < 0.5 rises later.
 * Must match edgeMaskFalloff() in src/scene/framing.ts.
 */
fn maskFalloff(t: f32) -> f32 {
  let x = clamp(t, 0.0, 1.0);
  let b = clamp(u.maskBias, 0.001, 0.999);
  let biased = x / ((1.0 / b - 2.0) * (1.0 - x) + 1.0);
  return biased * biased * (3.0 - 2.0 * biased);
}

/**
 * Flat horizontal mask for the ground shadow and reflection (never the
 * book): 0 at the left and right image edges, rising to 1 where the book
 * starts, so neither can be cut off hard by the image edge.
 */
fn shadowMask(x: f32) -> f32 {
  var m = 1.0;
  if (u.maskLeft > 0.0) { m *= maskFalloff(x / u.maskLeft); }
  if (u.maskRight > 0.0) { m *= maskFalloff((f32(u.size.x) - x) / u.maskRight); }
  return m;
}

/** Full path-traced radiance leaving a book hit back along -rd. */
fn shadeFromHit(roIn: vec3f, rdIn: vec3f, hitIn: Hit) -> vec3f {
  var ro = roIn;
  var rd = rdIn;
  var hit = hitIn;
  var radiance = vec3f(0.0);
  var throughput = vec3f(1.0);

  for (var bounce = 0u; bounce <= u.maxBounces; bounce++) {
    let sp = shadePoint(ro, rd, hit);
    let v = -rd;
    radiance += throughput * keyLightDirect(sp.p, sp.ng, sp.surface, v);

    if (bounce == u.maxBounces) { break; }

    let pSpec = specularProbability(sp.surface, v);
    let l = sampleBrdf(sp.surface, v, pSpec);
    if (dot(l, sp.ng) <= 0.0) { break; }
    let pdf = brdfPdf(sp.surface, v, l, pSpec);
    if (pdf <= 1e-8) { break; }
    throughput *= evalBrdf(sp.surface, v, l) * dot(sp.surface.n, l) / pdf;

    if (bounce >= 2u) {
      let q = clamp(max(throughput.r, max(throughput.g, throughput.b)), 0.05, 0.95);
      if (rand() > q) { break; }
      throughput /= q;
    }

    ro = sp.p + sp.ng * EPS;
    rd = l;
    hit = traceScene(ro, rd, INF, false);
    if (hit.tri == 0xffffffffu) {
      let t = groundT(ro, rd);
      if (t < INF) {
        radiance += throughput * groundRadiance(ro + rd * t);
      } else {
        radiance += throughput * u.environment.rgb;
      }
      break;
    }
  }

  // Clamp rare fireflies from the small, bright key light.
  let peak = max(radiance.r, max(radiance.g, radiance.b));
  if (peak > 64.0) { radiance *= 64.0 / peak; }
  return radiance;
}

/**
 * Glossy reflection of the book in the ground, as a premultiplied layer:
 * rgb = reflected radiance * weight, a = weight. Rays that miss the book
 * see the (transparent) background and contribute nothing. GGX with
 * alpha = roughness^2 (Blender's convention), dielectric Fresnel.
 */
fn groundReflection(p: vec3f, v: vec3f) -> vec4f {
  let n = vec3f(0.0, 1.0, 0.0);
  let roughness = max(u.reflection.x, 0.02);
  let a2 = roughness * roughness * roughness * roughness;
  let r = rand2();
  let cosTheta = sqrt((1.0 - r.x) / (1.0 + (a2 - 1.0) * r.x));
  let sinTheta = sqrt(max(0.0, 1.0 - cosTheta * cosTheta));
  let phi = 2.0 * PI * r.y;
  let h = normalize(basis(n) * vec3f(cos(phi) * sinTheta, sin(phi) * sinTheta, cosTheta));
  let l = reflect(-v, h);
  let nl = l.y;
  let nv = max(v.y, 1e-4);
  if (nl <= 0.0) { return vec4f(0.0); }
  let hit = traceScene(p + n * EPS, l, INF, false);
  if (hit.tri == 0xffffffffu) { return vec4f(0.0); }
  // BRDF * cos / pdf for half-vector sampling = F * G2 * (v.h) / (n.v * n.h),
  // with G2 = 4 (n.v)(n.l) V.
  let vh = max(dot(v, h), 1e-4);
  let nh = max(h.y, 1e-4);
  let f = fresnelSchlick(vh, vec3f(u.reflection.w)).x;
  let weight = clamp(f * 4.0 * nl * smithV(nv, nl, a2) * vh / nh, 0.0, 1.0) * u.reflection.y;
  return vec4f(shadeFromHit(p + n * EPS, l, hit) * weight, weight);
}

fn tracePath(pixel: vec2f) -> vec4f {
  let ndc = vec2f(
    (pixel.x / f32(u.size.x)) * 2.0 - 1.0,
    1.0 - (pixel.y / f32(u.size.y)) * 2.0,
  );
  let ro = u.camOrigin.xyz + u.camRight.xyz * ndc.x + u.camUp.xyz * ndc.y;
  let rd = u.camForward.xyz;

  // Primary ray: decides coverage (alpha).
  let hit = traceScene(ro, rd, INF, false);
  if (hit.tri != 0xffffffffu) {
    return vec4f(shadeFromHit(ro, rd, hit), 1.0);
  }
  let tg = groundT(ro, rd);
  if (tg >= INF) { return vec4f(0.0); }

  // Transparent ground: soft cast shadow (black) under a glossy reflection.
  let p = ro + rd * tg;
  let edge = shadowMask(pixel.x);
  let shadow = groundShadowAlpha(p) * edge;
  var reflection = vec4f(0.0);
  if (u.reflection.y > 0.0) {
    var fade = edge;
    // Also fade out towards the bottom edge so the mirrored book is never
    // cut off hard by the image border.
    if (u.reflection.z > 0.0) { fade *= maskFalloff((f32(u.size.y) - pixel.y) / u.reflection.z); }
    if (fade > 0.0) { reflection = groundReflection(p, -rd) * fade; }
  }
  return vec4f(reflection.rgb, reflection.a + shadow * (1.0 - reflection.a));
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let pixel = vec2u(gid.x, gid.y + u.rowStart);
  if (pixel.x >= u.size.x || pixel.y >= u.rowEnd) { return; }
  let index = pixel.y * u.size.x + pixel.x;
  rngState = pcg(index ^ pcg(u.frame * 0x9E3779B9u + 1u));

  var sum = vec4f(0.0);
  for (var s = 0u; s < u.samplesPerDispatch; s++) {
    let jitter = rand2();
    sum += tracePath(vec2f(pixel) + jitter);
  }

  if (u.overwrite == 1u) {
    accum[index] = sum;
  } else {
    accum[index] += sum;
  }
}

// ---------------------------------------------------------------- silhouette
// Book coverage per pixel (0..1) from 2x2 stratified primary rays, used to
// build the 2D inner shadow. Lighting-free, so it is cheap.
@group(3) @binding(0) var<storage, read_write> silhouetteOut: array<f32>;

@compute @workgroup_size(8, 8)
fn silhouette(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= u.size.x || gid.y >= u.size.y) { return; }
  var covered = 0.0;
  for (var i = 0u; i < 4u; i++) {
    let offset = vec2f(f32(i & 1u), f32(i >> 1u)) * 0.5 + 0.25;
    let pixel = vec2f(gid.xy) + offset;
    let ndc = vec2f(
      (pixel.x / f32(u.size.x)) * 2.0 - 1.0,
      1.0 - (pixel.y / f32(u.size.y)) * 2.0,
    );
    let ro = u.camOrigin.xyz + u.camRight.xyz * ndc.x + u.camUp.xyz * ndc.y;
    if (traceScene(ro, u.camForward.xyz, INF, true).tri != 0xffffffffu) {
      covered += 0.25;
    }
  }
  silhouetteOut[gid.y * u.size.x + gid.x] = covered;
}
`;

/**
 * Resolves the accumulation buffer to the screen: average, expose, optional
 * ACES tone mapping, sRGB encode and contrast (like the WebGL renderer's
 * BrightnessContrast effect).
 * The PREMULTIPLIED override selects canvas output (premultiplied alpha) vs.
 * readback output (straight alpha, for ImageData / PNG export).
 */
export const displayShader = /* wgsl */ `
override PREMULTIPLIED: bool = true;

struct DisplayUniforms {
  size: vec2u,
  sampleCount: u32,  // samples in every pixel
  passRow: u32,      // rows above this already have passSpp more samples
  exposure: f32,
  contrast: f32,
  passSpp: u32,
  toneMapping: u32,  // 0 = none (clamp, like the WebGL renderer), 1 = ACES
  innerShadowOpacity: f32,
  pad0: f32,
  pad1: vec2f,
};

@group(0) @binding(0) var<uniform> d: DisplayUniforms;
@group(0) @binding(1) var<storage, read> accum: array<vec4f>;
// Blurred "outside the book" mask times book coverage (see blurShader):
// ~0 deep inside the book's silhouette, ~0.5 on its edge, 0 outside it.
@group(0) @binding(2) var<storage, read> innerShadow: array<f32>;

@vertex
fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

// three.js ACESFilmicToneMapping
fn rrtOdtFit(v: vec3f) -> vec3f {
  let a = v * (v + 0.0245786) - 0.000090537;
  let b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return a / b;
}

fn aces(colorIn: vec3f) -> vec3f {
  let inputMat = mat3x3f(
    vec3f(0.59719, 0.07600, 0.02840),
    vec3f(0.35458, 0.90834, 0.13383),
    vec3f(0.04823, 0.01566, 0.83777),
  );
  let outputMat = mat3x3f(
    vec3f(1.60475, -0.10208, -0.00327),
    vec3f(-0.53108, 1.10813, -0.07276),
    vec3f(-0.07367, -0.00605, 1.07602),
  );
  var color = colorIn / 0.6;
  color = inputMat * color;
  color = rrtOdtFit(color);
  color = outputMat * color;
  return clamp(color, vec3f(0.0), vec3f(1.0));
}

fn linearToSrgb(c: vec3f) -> vec3f {
  let lo = c * 12.92;
  let hi = 1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055;
  return select(hi, lo, c <= vec3f(0.0031308));
}

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let xy = vec2u(pos.xy);
  let index = xy.y * d.size.x + xy.x;
  let count = d.sampleCount + select(0u, d.passSpp, xy.y < d.passRow);
  if (count == 0u) { return vec4f(0.0); }
  let value = accum[index] / f32(count);
  let alpha = clamp(value.a, 0.0, 1.0);
  if (alpha <= 0.0) { return vec4f(0.0); }
  // Book pixels carry colour with alpha 1; shadow-catcher samples add alpha
  // with black colour. Un-premultiply before the non-linear transforms.
  let coverage = max(value.a, 1e-6);
  var linear = value.rgb / coverage * d.exposure;
  if (d.toneMapping == 1u) { linear = aces(linear); }
  var color = linearToSrgb(clamp(linear, vec3f(0.0), vec3f(1.0)));
  let factor = select(1.0 + d.contrast, 1.0 / (1.0 - d.contrast), d.contrast > 0.0);
  color = clamp((color - 0.5) * factor + 0.5, vec3f(0.0), vec3f(1.0));
  // 2D inner shadow: darken the book's colour near its silhouette edge.
  // Only colour changes; alpha (and so the ground shadow) is untouched, and
  // ground-only pixels are black already.
  color *= 1.0 - d.innerShadowOpacity * clamp(innerShadow[index], 0.0, 1.0);
  if (PREMULTIPLIED) { return vec4f(color * alpha, alpha); }
  return vec4f(color, alpha);
}
`;

/**
 * Separable Gaussian blur used for the 2D inner shadow. The first
 * (horizontal) pass blurs 1 - coverage, i.e. "not book"; the second
 * (vertical) pass blurs that result. Pixels outside the image count as
 * "not book".
 */
export const blurShader = /* wgsl */ `
struct BlurUniforms {
  size: vec2u,
  radius: u32,       // kernel half-width in pixels
  horizontal: u32,   // 1: horizontal pass on 1 - coverage; 0: vertical pass
  sigma: f32,
  pad0: f32,
  pad1: vec2f,
};

@group(0) @binding(0) var<uniform> b: BlurUniforms;
@group(0) @binding(1) var<storage, read> src: array<f32>;
@group(0) @binding(2) var<storage, read_write> dst: array<f32>;

fn sampleOutside(x: i32, y: i32) -> f32 {
  if (x < 0 || y < 0 || x >= i32(b.size.x) || y >= i32(b.size.y)) { return 1.0; }
  let v = src[u32(y) * b.size.x + u32(x)];
  return select(v, 1.0 - v, b.horizontal == 1u);
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= b.size.x || gid.y >= b.size.y) { return; }
  let r = i32(b.radius);
  let inv2s2 = 1.0 / (2.0 * b.sigma * b.sigma);
  var sum = 0.0;
  var weight = 0.0;
  for (var k = -r; k <= r; k++) {
    let w = exp(-f32(k * k) * inv2s2);
    var x = i32(gid.x);
    var y = i32(gid.y);
    if (b.horizontal == 1u) { x += k; } else { y += k; }
    sum += w * sampleOutside(x, y);
    weight += w;
  }
  let index = gid.y * b.size.x + gid.x;
  if (b.horizontal == 1u) {
    dst[index] = sum / weight;
  } else {
    // dst still holds the book coverage: keep the inner shadow inside the
    // silhouette so it never darkens the ground reflection.
    dst[index] = (sum / weight) * dst[index];
  }
}
`;
