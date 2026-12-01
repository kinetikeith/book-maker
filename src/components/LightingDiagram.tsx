import { KeyboardEvent, PointerEvent, useRef } from "react";
import { wrapDegrees } from "../scene/lighting.ts";

const SIZE = 288;
const HEIGHT = 262;
const CX = SIZE / 2;
const CY = 122;
const RING = 96;
const RAD = Math.PI / 180;

/** Screen position of a top-down direction (azimuth in degrees) at radius r. */
function polar(azimuth: number, r: number) {
  // Top-down: +x to the right, +z (front of the cover) towards the bottom.
  return {
    x: CX + r * Math.sin(azimuth * RAD),
    y: CY + r * Math.cos(azimuth * RAD),
  };
}

/**
 * Top-down lighting diagram: the book's footprint (cover at the bottom,
 * spine on the left), the camera direction, and a draggable light on a ring
 * around the book that sets the light's azimuth.
 */
export default function LightingDiagram({
  azimuth,
  elevation,
  cameraAzimuth,
  bookWidth,
  bookDepth,
  onAzimuthChange,
}: {
  azimuth: number;
  elevation: number;
  cameraAzimuth: number;
  /** Book footprint in book units (x = cover width, z = thickness). */
  bookWidth: number;
  bookDepth: number;
  onAzimuthChange: (azimuth: number) => void;
}) {
  const svgRef = useRef<SVGSVGElement>(null);

  const azimuthFromPointer = (event: PointerEvent<SVGSVGElement>) => {
    const rect = svgRef.current!.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * SIZE - CX;
    const y = ((event.clientY - rect.top) / rect.height) * HEIGHT - CY;
    if (x * x + y * y < 4) return;
    onAzimuthChange(Math.round(Math.atan2(x, y) / RAD));
  };

  const onKeyDown = (event: KeyboardEvent<SVGGElement>) => {
    const step = event.shiftKey ? 15 : 1;
    if (event.key === "ArrowLeft" || event.key === "ArrowDown")
      onAzimuthChange(wrapDegrees(azimuth - step));
    else if (event.key === "ArrowRight" || event.key === "ArrowUp")
      onAzimuthChange(wrapDegrees(azimuth + step));
    else return;
    event.preventDefault();
  };

  // Book footprint, scaled so its larger side spans ~55% of the ring.
  const scale = (RING * 1.1) / Math.max(bookWidth, bookDepth, 0.05);
  const w = bookWidth * scale;
  const d = Math.max(bookDepth * scale, 3);
  const left = CX - w / 2;
  const top = CY - d / 2;

  // The light moves towards the centre as it rises, hinting at elevation.
  const lightRadius = RING * Math.cos(elevation * RAD) * 0.35 + RING * 0.65;
  const light = polar(azimuth, lightRadius);
  const camera = polar(cameraAzimuth, RING + 14);
  const cameraInner = polar(cameraAzimuth, RING * 0.62);

  return (
    <svg
      ref={svgRef}
      viewBox={`0 0 ${SIZE} ${HEIGHT}`}
      className="w-full select-none touch-none cursor-pointer rounded-lg bg-gray-800 border border-gray-600"
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        azimuthFromPointer(event);
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId))
          azimuthFromPointer(event);
      }}
      role="group"
      aria-label="Top-down lighting diagram"
    >
      {/* Ring the light travels on */}
      <circle
        cx={CX}
        cy={CY}
        r={RING}
        fill="none"
        stroke="#4b5563"
        strokeDasharray="3 4"
      />

      {/* Camera direction */}
      <line
        x1={camera.x}
        y1={camera.y}
        x2={cameraInner.x}
        y2={cameraInner.y}
        stroke="#9ca3af"
        strokeDasharray="2 3"
      />
      <g
        transform={`translate(${camera.x} ${camera.y}) rotate(${-cameraAzimuth})`}
      >
        <rect x={-8} y={-5} width={16} height={11} rx={2} fill="#9ca3af" />
        <path d="M -4 -5 L -2 -9 L 2 -9 L 4 -5 Z" fill="#9ca3af" />
      </g>
      <text
        x={camera.x}
        y={camera.y + 19}
        textAnchor="middle"
        className="fill-gray-400 text-[10px]"
      >
        Camera
      </text>

      {/* Light rays towards the book */}
      <line
        x1={light.x}
        y1={light.y}
        x2={CX}
        y2={CY}
        stroke="#facc15"
        strokeOpacity={0.5}
        strokeWidth={2}
      />

      {/* Book footprint: cover at the bottom (front), spine on the left */}
      <rect
        x={left}
        y={top}
        width={w}
        height={d}
        fill="#e5e7eb"
        stroke="#6b7280"
      />
      <line
        x1={left}
        y1={top + d}
        x2={left + w}
        y2={top + d}
        stroke="#3db999"
        strokeWidth={3}
      />
      <line
        x1={left}
        y1={top}
        x2={left}
        y2={top + d}
        stroke="#60a5fa"
        strokeWidth={3}
      />
      <text
        x={CX}
        y={top + d + 14}
        textAnchor="middle"
        className="fill-emerald-400 text-[10px]"
      >
        Cover
      </text>
      <text
        x={left - 6}
        y={CY + 3}
        textAnchor="end"
        className="fill-blue-400 text-[10px]"
      >
        Spine
      </text>

      {/* Draggable light */}
      <g
        tabIndex={0}
        role="slider"
        aria-label="Light direction (azimuth)"
        aria-valuemin={-180}
        aria-valuemax={180}
        aria-valuenow={Math.round(azimuth)}
        aria-valuetext={`${Math.round(azimuth)} degrees`}
        onKeyDown={onKeyDown}
        className="cursor-grab outline-none [&:focus-visible>circle:first-child]:stroke-white"
      >
        <circle
          cx={light.x}
          cy={light.y}
          r={13}
          fill="#facc15"
          fillOpacity={0.2}
          stroke="#facc15"
          strokeWidth={2}
        />
        <circle cx={light.x} cy={light.y} r={6} fill="#facc15" />
      </g>
    </svg>
  );
}
