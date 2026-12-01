import { Vector3 } from "three";

/**
 * Light placement, in book units around the book's centre.
 *
 * Angles (degrees), seen from above:
 * - azimuth: 0 = straight in front of the cover (+z), positive towards +x
 *   (the right of the cover), negative towards the spine side (-x).
 * - elevation: 0 = level with the ground, 90 = directly overhead.
 */

/** Key light that lights the book (the original WebGL point light). */
export const DEFAULT_KEY_LIGHT = new Vector3(-9, 25, 10);
/** Centre of the ground-shadow light rig (drei RandomizedLight position). */
export const DEFAULT_SHADOW_LIGHT = new Vector3(5, 25, 5);

export const MIN_ELEVATION = 5;
export const MAX_ELEVATION = 90;

const RAD = Math.PI / 180;

export interface Spherical {
  azimuth: number;
  elevation: number;
  distance: number;
}

export function toSpherical(v: Vector3): Spherical {
  const distance = v.length();
  return {
    azimuth: Math.atan2(v.x, v.z) / RAD,
    elevation: Math.asin(v.y / distance) / RAD,
    distance,
  };
}

export function fromSpherical({ azimuth, elevation, distance }: Spherical) {
  const a = azimuth * RAD;
  const e = elevation * RAD;
  return new Vector3(
    distance * Math.cos(e) * Math.sin(a),
    distance * Math.sin(e),
    distance * Math.cos(e) * Math.cos(a),
  );
}

const keyDefault = toSpherical(DEFAULT_KEY_LIGHT);
const shadowDefault = toSpherical(DEFAULT_SHADOW_LIGHT);

/** Default angles, matching the original fixed lighting exactly. */
export const DEFAULT_LIGHT_ANGLES = {
  azimuth: keyDefault.azimuth,
  elevation: keyDefault.elevation,
};

/** Wraps an angle to (-180, 180]. */
export function wrapDegrees(angle: number): number {
  const wrapped = ((((angle + 180) % 360) + 360) % 360) - 180;
  return wrapped === -180 ? 180 : wrapped;
}

/**
 * Positions of the key light and the ground-shadow light for the chosen key
 * light angles. The key light keeps its original distance (so the book's
 * brightness is unchanged); the shadow light is turned by the same azimuth
 * and tilted by the same elevation change, so the cast shadow follows the
 * light. At the default angles both are exactly the original positions.
 */
export function lightPositions(azimuth: number, elevation: number) {
  const clampedElevation = Math.min(
    MAX_ELEVATION,
    Math.max(MIN_ELEVATION, elevation),
  );
  const key = fromSpherical({
    azimuth,
    elevation: clampedElevation,
    distance: keyDefault.distance,
  });
  const shadow = fromSpherical({
    azimuth: shadowDefault.azimuth + (azimuth - keyDefault.azimuth),
    elevation: Math.min(
      89.9,
      Math.max(
        MIN_ELEVATION,
        shadowDefault.elevation + (clampedElevation - keyDefault.elevation),
      ),
    ),
    distance: shadowDefault.distance,
  });
  return { key, shadow };
}

/**
 * Mean light (cos-weighted) an unoccluded ground point receives from the
 * shadow light rig: directional lights jittered uniformly in a cube of side
 * `spread` around `center` (weight 1 - ambient) plus uniform sky light
 * (weight ambient, mean cos = 0.5). Matches groundShadowAlpha() in the
 * shader, evaluated on a regular grid.
 */
export function unoccludedGroundLight(
  center: Vector3,
  spread: number,
  ambient: number,
): number {
  const n = 24;
  let sum = 0;
  const dir = new Vector3();
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++)
      for (let k = 0; k < n; k++) {
        dir
          .set(
            center.x + ((i + 0.5) / n - 0.5) * spread,
            center.y + ((j + 0.5) / n - 0.5) * spread,
            center.z + ((k + 0.5) / n - 0.5) * spread,
          )
          .normalize();
        sum += Math.max(0, dir.y);
      }
  return ambient * 0.5 + (1 - ambient) * (sum / (n * n * n));
}
