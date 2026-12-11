import { Focus, Maximize, Minus, Plus } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import ForceGraph3D, { type ForceGraphMethods } from "react-force-graph-3d";
import {
  ACESFilmicToneMapping, Box3, BufferGeometry, CanvasTexture, Color, Float32BufferAttribute,
  Group, Line, LineBasicMaterial, LineDashedMaterial, Mesh, type Object3D,
  type PerspectiveCamera, SphereGeometry, Sprite, SpriteMaterial, SRGBColorSpace, Vector3,
} from "three";
import {
  applyNodeMaterialState, createNodeMaterials, createStudioEnvironment, createStudioLights,
  createSurfaceTextures, type NodeMaterialEntry,
} from "./graph3d-materials";
import { gsap } from "./motion";

type Node = { id: string; title: string; type: string; degree: number; workspace_id: string; x?: number; y?: number; z?: number };
type Edge = { id: string; source: string | Node; target: string | Node; type: string; semantic: boolean };
type Point = { x: number; y: number; z: number };
type Caption = { sprite: Sprite; width: number; height: number };
type Bounds = { left: number; right: number; top: number; bottom: number };
type Offset = { x: number; y: number };
type ViewControls = Pick<EventTarget, "addEventListener" | "removeEventListener"> & {
  target: Vector3;
  enableRotate: boolean;
  enableZoom: boolean;
  enablePan: boolean;
  enableDamping: boolean;
  dampingFactor: number;
  zoomToCursor: boolean;
  rotateSpeed: number;
  zoomSpeed: number;
  panSpeed: number;
  minDistance: number;
  maxDistance: number;
  minPolarAngle: number;
  maxPolarAngle: number;
};
type SceneLink<E> = { edge: E; object: ReturnType<typeof makeLink> };
type DragCue<E> = {
  id: string;
  amount: number;
  links: SceneLink<E>[];
  neighbourIds: string[];
  secondHopIds: string[];
  startX: number;
  startY: number;
  startZ: number;
  lastX: number;
  lastY: number;
  lastZ: number;
};
type SceneNodeEntry<N extends Node> = {
  node: N;
  group: Group;
  visualGroup: Group;
  sphereMesh: Mesh;
  hardwareGroup: Group;
  haloSprite: Sprite;
  auraSprite: Sprite;
  motionPhase: number;
  hoverAmount: number;
  hoverTween?: ReturnType<typeof gsap.to>;
  pulseAmount: number;
  pulseTween?: ReturnType<typeof gsap.to>;
  entranceScale: number;
  // 3D spring-damper pendulum state for coupled dragging, orbit sway, and click ripples.
  swayX: number;
  swayY: number;
  swayZ: number;
  velX: number;
  velY: number;
  velZ: number;
  targetSwayX: number;
  targetSwayY: number;
  targetSwayZ: number;
  // Subtle directional tilt/squash while dragging or swaying.
  tiltX: number;
  tiltY: number;
  materialEntry: NodeMaterialEntry;
  baseRadius: number;
};
type Props<N extends Node, E extends Edge> = {
  nodes: N[];
  edges: E[];
  width: number;
  height: number;
  focusId?: string;
  highlightId?: string;
  neighbourIds: ReadonlySet<string>;
  onNode: (node: N, event: MouseEvent) => void;
  onEdge: (edge: E) => void;
  onBackground: () => void;
  visible: boolean;
  reducedMotion?: boolean;
};

const studioFov = 40;
const defaultCaptionOffset = 22;
const dragAccent = new Color("#6d5dfc");
const minZoomDistance = 75;
const maxZoomDistance = 3200;
const orbitDamping = 0.072;
const noopRaycast = () => {};
const endpointId = (endpoint: string | Node) => typeof endpoint === "string" ? endpoint : endpoint.id;

function hashString(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) / 0xffffffff;
}

function ensureStudioLens(camera: PerspectiveCamera) {
  if (camera.fov !== studioFov) {
    camera.fov = studioFov;
    camera.updateProjectionMatrix();
  }
}

/**
 * Truly uniform full-space 3D distribution across the entire usable viewport rectangle.
 * Uses aspect-matched stratified rectangular cells (2.5D for <= 28 nodes, full 3D grid for > 28)
 * with deterministic organic jitter and constrained Lloyd/repulsion relaxation inside the full box
 * (never pinched into a circular ring), then stretches cleanly to span all corners and edges.
 */
function distributeUniformSpace(count: number, aspect: number): Point[] {
  if (!count) return [];
  if (count === 1) return [{ x: 0, y: 0, z: 0 }];

  const usableAspect = Math.max(0.54, Math.min(3.4, aspect * 1.02));
  const height = Math.max(300, 134 * Math.cbrt(count / Math.max(0.68, usableAspect)));
  const halfX = height * usableAspect * 0.5;
  const halfY = height * 0.5;
  const halfZ = height * Math.min(0.42, Math.max(0.28, 0.34 * Math.sqrt(usableAspect)));

  const norm: Array<[number, number, number]> = [];
  let seed = 0x51f2a9c3 ^ (count * 2654435761);
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };

  if (count <= 28) {
    // Stratified full-rectangle rows & columns matched to the canvas aspect ratio so every
    // quadrant, corner, and side edge is evenly populated rather than bunched in a ring.
    let rows = Math.max(2, Math.round(Math.sqrt(count / usableAspect)));
    if (count >= 7 && usableAspect >= 1.15 && rows < 3) rows = 3;
    if (count >= 7 && usableAspect <= 0.85 && rows < 4) rows = 4;
    rows = Math.min(rows, count);

    const basePerRow = Math.floor(count / rows);
    const extra = count % rows;
    const rowCounts: number[] = [];
    for (let r = 0; r < rows; r++) rowCounts.push(basePerRow);
    // Distribute remainder symmetrically from center rows outward for visual balance.
    const rowOrder = Array.from({ length: rows }, (_, i) => i).sort(
      (a, b) => Math.abs(a - (rows - 1) / 2) - Math.abs(b - (rows - 1) / 2),
    );
    for (let k = 0; k < extra; k++) rowCounts[rowOrder[k]] += 1;

    const zPattern = [-0.74, 0.64, -0.22, 0.78, -0.58, 0.32, -0.82, 0.48];
    let cellIdx = 0;
    for (let r = 0; r < rows; r++) {
      const cols = rowCounts[r];
      const cellH = 1.82 / rows;
      const cellW = 1.84 / Math.max(1, cols);
      const baseY = 0.91 - (r + 0.5) * cellH;
      for (let c = 0; c < cols; c++) {
        const baseX = -0.92 + (c + 0.5) * cellW;
        const jx = (rand() - 0.5) * cellW * 0.28;
        const jy = (rand() - 0.5) * cellH * 0.28;
        const jz = zPattern[cellIdx % zPattern.length] + (rand() - 0.5) * 0.2;
        norm.push([
          Math.max(-0.95, Math.min(0.95, baseX + jx)),
          Math.max(-0.92, Math.min(0.92, baseY + jy)),
          Math.max(-0.88, Math.min(0.88, jz)),
        ]);
        cellIdx += 1;
      }
    }
  } else {
    // Full 3D stratified voxel cells for larger graphs: fills X, Y, Z evenly with organic jitter.
    const layers = Math.max(2, Math.min(5, Math.round(Math.cbrt(count / (usableAspect * 1.4)))));
    const perLayer = Math.ceil(count / layers);
    const cols = Math.max(3, Math.round(Math.sqrt(perLayer * usableAspect)));
    const rows = Math.max(2, Math.ceil(perLayer / cols));
    const totalCells = cols * rows * layers;
    const indices = Array.from({ length: totalCells }, (_, i) => i);
    // Deterministic Fisher-Yates shuffle to avoid trailing empty corner slabs.
    for (let i = indices.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [indices[i], indices[j]] = [indices[j], indices[i]];
    }
    const cellW = 1.86 / cols;
    const cellH = 1.82 / rows;
    const cellD = 1.72 / layers;
    for (let k = 0; k < count; k++) {
      const idx = indices[k];
      const l = Math.floor(idx / (cols * rows));
      const rem = idx % (cols * rows);
      const r = Math.floor(rem / cols);
      const c = rem % cols;
      norm.push([
        -0.93 + (c + 0.5 + (rand() - 0.5) * 0.42) * cellW,
        0.91 - (r + 0.5 + (rand() - 0.5) * 0.42) * cellH,
        -0.86 + (l + 0.5 + (rand() - 0.5) * 0.42) * cellD,
      ]);
    }
  }

  // Place index 0 (initially focused node) at the cell closest to screen center and pull gently to anchor.
  let centerIdx = 0;
  let bestCenterDist = Infinity;
  for (let i = 0; i < norm.length; i++) {
    const d = norm[i][0] * norm[i][0] + norm[i][1] * norm[i][1];
    if (d < bestCenterDist) {
      bestCenterDist = d;
      centerIdx = i;
    }
  }
  [norm[0], norm[centerIdx]] = [norm[centerIdx], norm[0]];
  norm[0] = [norm[0][0] * 0.18, norm[0][1] * 0.18, 0.16];

  // Full-box Lloyd/repulsion relaxation in aspect-true screen + 3D metric.
  const weightX = usableAspect;
  const weightY = 1.0;
  const weightZ = 0.72;
  const avgWeight = Math.cbrt(weightX * weightY * weightZ);
  const wx = weightX / avgWeight;
  const wy = weightY / avgWeight;
  const wz = weightZ / avgWeight;

  const targetSep3 = Math.min(0.72, 1.92 / Math.cbrt(count));
  const targetSep2 = Math.min(0.68, 1.56 / Math.sqrt(count));
  const passes = count > 80 ? 16 : 24;
  const forces = new Float32Array(count * 3);

  for (let pass = 0; pass < passes; pass++) {
    forces.fill(0);
    const step = 0.36 * (1 - pass / (passes * 1.45));
    for (let i = 0; i < count; i++) {
      const a = norm[i];
      for (let j = i + 1; j < count; j++) {
        const b = norm[j];
        const dx = (a[0] - b[0]) * wx;
        const dy = (a[1] - b[1]) * wy;
        const dz = (a[2] - b[2]) * wz;
        const dist3 = Math.hypot(dx, dy, dz);
        const dist2 = Math.hypot(dx, dy);

        let fx = 0;
        let fy = 0;
        let fz = 0;

        const desired3 = i === 0 ? targetSep3 * 1.08 : targetSep3;
        if (dist3 < desired3) {
          const safe3 = Math.max(0.001, dist3);
          const push = ((desired3 - safe3) / safe3) * step;
          fx += (dx / wx) * push;
          fy += (dy / wy) * push;
          fz += (dz / wz) * push;
        }
        const desired2 = i === 0 ? targetSep2 * 1.08 : targetSep2;
        if (dist2 < desired2) {
          const safe2 = Math.max(0.001, dist2);
          const push2 = ((desired2 - safe2) / safe2) * step * 0.58;
          fx += (dx / wx) * push2;
          fy += (dy / wy) * push2;
        }
        if (fx === 0 && fy === 0 && fz === 0) continue;

        if (i === 0) {
          forces[j * 3] -= fx * 1.15;
          forces[j * 3 + 1] -= fy * 1.15;
          forces[j * 3 + 2] -= fz * 1.15;
        } else {
          forces[i * 3] += fx * 0.5;
          forces[i * 3 + 1] += fy * 0.5;
          forces[i * 3 + 2] += fz * 0.5;
          forces[j * 3] -= fx * 0.5;
          forces[j * 3 + 1] -= fy * 0.5;
          forces[j * 3 + 2] -= fz * 0.5;
        }
      }
    }

    for (let i = 1; i < count; i++) {
      const p = norm[i];
      p[0] = Math.max(-0.95, Math.min(0.95, p[0] + forces[i * 3]));
      p[1] = Math.max(-0.92, Math.min(0.92, p[1] + forces[i * 3 + 1]));
      p[2] = Math.max(-0.88, Math.min(0.88, p[2] + forces[i * 3 + 2]));
    }
  }

  // Stretch X and Y gently to fill the full distributable bounding rectangle evenly.
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of norm) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const spanX = Math.max(0.2, maxX - minX);
  const spanY = Math.max(0.2, maxY - minY);
  const midX = (minX + maxX) * 0.5;
  const midY = (minY + maxY) * 0.5;
  const scaleX = Math.min(1.28, 1.84 / spanX);
  const scaleY = Math.min(1.28, 1.76 / spanY);

  return norm.map(([u, v, w]) => {
    let x = (u - midX) * scaleX * halfX;
    let y = (v - midY) * scaleY * halfY;
    // Keep the bottom-right corner slightly lifted so no orb sits behind the floating zoom dock.
    if (x > halfX * 0.55 && y < -halfY * 0.52) {
      y += halfY * 0.24;
    }
    return { x, y, z: w * halfZ };
  });
}

function fitVolume(nodes: Point[], width: number, height: number, camera: PerspectiveCamera, initial: boolean) {
  ensureStudioLens(camera);
  // Subtle architectural studio angle keeps full-rectangle distribution edge-to-edge while giving 3D depth.
  const view = initial ? new Vector3(0.08, 0.06, 1).normalize() : camera.getWorldDirection(new Vector3()).negate();
  const right = new Vector3().crossVectors(camera.up, view).normalize();
  const up = new Vector3().crossVectors(view, right);
  const bounds = new Box3();
  const relative = new Vector3();
  for (const point of nodes) bounds.expandByPoint(relative.set(point.x, point.y, point.z));
  const center = bounds.getCenter(new Vector3());
  const halfFov = Math.tan(camera.fov * Math.PI / 360);
  const padX = Math.min(38, width * 0.05);
  const padY = Math.min(34, height * 0.072);
  const horizontal = halfFov * Math.max(48, width - 2 * padX) / height;
  const vertical = halfFov * Math.max(48, height - 2 * padY) / height;
  const spherePad = 21;
  const fitDistance = () => nodes.reduce((distance, point) => {
    relative.set(point.x, point.y, point.z).sub(center);
    const required = Math.max(
      (Math.abs(relative.dot(right)) + spherePad) / horizontal,
      (Math.abs(relative.dot(up)) + spherePad) / vertical,
    );
    return Math.max(distance, required + relative.dot(view));
  }, 195);
  const initialDistance = fitDistance();
  const projected = new Box3();
  for (const point of nodes) {
    relative.set(point.x, point.y, point.z).sub(center);
    const depth = initialDistance - relative.dot(view);
    const x = relative.dot(right) / depth;
    const y = relative.dot(up) / depth;
    projected.expandByPoint(relative.set(x, y, 0));
  }
  const projectedCenter = projected.getCenter(relative);
  center.addScaledVector(right, projectedCenter.x * initialDistance).addScaledVector(up, projectedCenter.y * initialDistance);
  const distance = fitDistance();
  return { position: center.clone().addScaledVector(view, distance), center };
}

function captionLines(title: string, context: CanvasRenderingContext2D, width: number) {
  const lines: string[] = [];
  let line = "";
  for (const character of title.trim().replace(/\s+/g, " ")) {
    if (context.measureText(line + character).width > width) {
      if (lines.length === 1) {
        while (line && context.measureText(line + "…").width > width) line = [...line].slice(0, -1).join("");
        return [...lines, line.trimEnd() + "…"];
      }
      lines.push(line.trimEnd());
      line = character.trimStart();
    } else {
      line += character;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function makeCaption(title: string, fontSize: number): Caption {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) return { sprite: new Sprite(new SpriteMaterial({ visible: false })), width: 0, height: 0 };

  const font = `600 ${fontSize}px Inter, system-ui, "Microsoft YaHei UI", "PingFang SC", sans-serif`;
  context.font = font;
  const lines = captionLines(title, context, fontSize === 13 ? 174 : 126);
  const lineHeight = fontSize + 4;
  const width = Math.ceil(Math.max(0, ...lines.map(line => context.measureText(line).width))) + 22;
  const height = lines.length * lineHeight + 10;

  canvas.width = width * 2;
  canvas.height = height * 2;
  context.scale(2, 2);

  // Soft-clay alabaster pill matching the neumorphic workbench palette.
  const radius = Math.min(11, height / 2);
  context.fillStyle = "rgba(235, 240, 247, 0.90)";
  context.beginPath();
  context.roundRect(1.5, 1.5, width - 3, height - 3, radius);
  context.fill();
  context.lineWidth = 1;
  context.strokeStyle = "rgba(255, 255, 255, 0.92)";
  context.stroke();

  context.fillStyle = "#363e4d";
  context.font = font;
  context.textAlign = "center";
  context.textBaseline = "middle";
  lines.forEach((line, index) => context.fillText(line, width / 2, 5 + (index + 0.5) * lineHeight));

  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  const sprite = new Sprite(new SpriteMaterial({
    map: texture, transparent: true, depthTest: false, depthWrite: false,
    toneMapped: false, sizeAttenuation: false,
  }));
  sprite.center.set(0.5, 1 + defaultCaptionOffset / height);
  sprite.renderOrder = 3;
  sprite.raycast = noopRaycast;
  return { sprite, width, height };
}

function intersects(a: Bounds, b: Bounds) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function boundsAt(caption: Caption, x: number, y: number, offset: Offset): Bounds {
  return {
    left: x + offset.x - 3,
    right: x + offset.x + caption.width + 3,
    top: y + offset.y - 3,
    bottom: y + offset.y + caption.height + 3,
  };
}

function makeLink(edge: Edge) {
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(6, 3));
  geometry.setAttribute("lineDistance", new Float32BufferAttribute(2, 1));
  const style = { color: "#8a96ab", opacity: edge.semantic ? 0.36 : 0.25, transparent: true, depthWrite: false };
  const material = edge.semantic
    ? new LineDashedMaterial({ ...style, dashSize: 4, gapSize: 3 })
    : new LineBasicMaterial(style);
  const object = new Line(geometry, material);
  object.frustumCulled = false;
  return object;
}

function emphasizeLink(edge: Edge, material: LineBasicMaterial, highlightId?: string, dragAmount = 0) {
  const incident = highlightId && (endpointId(edge.source) === highlightId || endpointId(edge.target) === highlightId);
  material.color.set(incident ? "#6d5dfc" : "#8a96ab");
  material.opacity = incident ? 0.85 : highlightId ? 0.06 : edge.semantic ? 0.34 : 0.22;
  if (dragAmount > 0) {
    material.color.lerp(dragAccent, Math.min(1, dragAmount * 0.85));
    material.opacity += Math.max(0, 0.82 - material.opacity) * dragAmount;
  }
}

function positionLink(object: Object3D, { start, end }: { start: Point; end: Point }) {
  if (!(object instanceof Line)) return false;
  const delta = { x: end.x - start.x, y: end.y - start.y, z: end.z - start.z };
  const position = object.geometry.getAttribute("position");
  const distance = object.geometry.getAttribute("lineDistance");
  object.position.set(start.x, start.y, start.z);
  position.setXYZ(1, delta.x, delta.y, delta.z);
  position.needsUpdate = true;
  distance.setX(1, Math.hypot(delta.x, delta.y, delta.z));
  distance.needsUpdate = true;
  object.geometry.boundingSphere = null;
  return true;
}

function positioned(endpoint: Edge["source"]): endpoint is Node & Point {
  return typeof endpoint !== "string" && typeof endpoint.x === "number" && typeof endpoint.y === "number" && typeof endpoint.z === "number";
}

export default function Scene<N extends Node, E extends Edge>({
  nodes, edges, width, height, focusId, highlightId, neighbourIds, onNode, onEdge, onBackground, visible, reducedMotion,
}: Props<N, E>) {
  const [contextLost, setContextLost] = useState(false);
  const graph = useRef<ForceGraphMethods<N, E>>();
  const focusIdRef = useRef(focusId);
  const emphasizedId = useRef(highlightId);
  const neighbourIdsRef = useRef(neighbourIds);
  const hoveredIdRef = useRef<string | undefined>(undefined);
  const reducedMotionRef = useRef(Boolean(reducedMotion));
  focusIdRef.current = focusId;
  emphasizedId.current = highlightId;
  neighbourIdsRef.current = neighbourIds;
  reducedMotionRef.current = Boolean(reducedMotion);

  const nodeObjects = useRef(new Map<string, SceneNodeEntry<N>>());
  const linkObjects = useRef(new Map<string, SceneLink<E>>());
  const captions = useRef(new Map<string, Caption>());
  const scheduledFrame = useRef<number>();
  const scheduleCaptionsRef = useRef<() => void>(() => {});
  const scheduledFit = useRef<number>();
  const captionTimer = useRef<number>();
  const draggingNode = useRef(false);
  const dragCue = useRef<DragCue<E>>();
  const dragTween = useRef<ReturnType<typeof gsap.to>>();
  const entranceTween = useRef<ReturnType<typeof gsap.to>>();
  const hasPerspective = useRef(false);
  const projection = useMemo(() => new Vector3(), []);
  const worldScratch = useMemo(() => new Vector3(), []);

  const sharedGeometries = useMemo(() => {
    const sphere = new SphereGeometry(1, 64, 48);
    const rim = new SphereGeometry(1, 48, 36);
    // Prevent three-forcegraph's ThreeDigest.onRemoveObj from disposing shared unit geometries on partial updates.
    for (const geom of [sphere, rim]) {
      geom.dispose = () => {};
    }
    return { sphere, rim };
  }, []);
  const surfaceTextures = useMemo(() => createSurfaceTextures(), []);

  const densityScale = useMemo(() => {
    const count = nodes.length;
    if (count <= 12) return 1;
    if (count <= 28) return Math.max(0.76, Math.pow(12 / count, 0.25));
    return Math.max(0.5, Math.pow(12 / count, 0.31));
  }, [nodes.length]);

  const aspect = Math.round(Math.max(0.5, Math.min(4, width / Math.max(1, height))) * 6) / 6;
  const positions = useMemo(() => distributeUniformSpace(nodes.length, aspect), [nodes.length, aspect]);
  const data = useMemo(() => ({
    nodes: nodes.map((node, index) => ({
      ...node, ...positions[index], fx: undefined, fy: undefined, fz: undefined,
      origin: positions[index],
    })),
    links: edges.map(edge => ({
      ...edge,
      source: endpointId(edge.source),
      target: endpointId(edge.target),
    })),
  }), [nodes, edges, positions]);

  // Adjacency lookup for coupled neighbour dragging, hover awareness, and click shockwaves.
  const adjacency = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const node of nodes) map.set(node.id, new Set());
    for (const edge of edges) {
      const s = endpointId(edge.source);
      const t = endpointId(edge.target);
      if (s === t) continue;
      map.get(s)?.add(t);
      map.get(t)?.add(s);
    }
    return map;
  }, [nodes, edges]);
  const adjacencyRef = useRef(adjacency);
  adjacencyRef.current = adjacency;

  const captionOrder = useMemo(() => [...data.nodes].sort((a, b) =>
    Number(b.id === focusId) - Number(a.id === focusId) ||
    Number(b.type === "note") - Number(a.type === "note") ||
    b.degree - a.degree,
  ), [data.nodes, focusId]);
  const fontSize = data.nodes.length > 32 ? 11 : 13;

  const sympathyFor = useCallback((id: string) => {
    const cue = dragCue.current;
    if (!cue || cue.amount <= 0 || cue.id === id) return 0;
    if (cue.neighbourIds.includes(id)) return cue.amount * 0.9;
    if (cue.secondHopIds.includes(id)) return cue.amount * 0.35;
    return 0;
  }, []);

  const syncNodeVisual = useCallback((id: string) => {
    const entry = nodeObjects.current.get(id);
    if (!entry) return;
    const currentFocusId = focusIdRef.current;
    const currentHighlightId = emphasizedId.current;
    const currentNeighbours = neighbourIdsRef.current;
    const isFocus = id === currentFocusId;
    const isNeighbour = Boolean(currentHighlightId && currentNeighbours.has(id));
    const isSubdued = Boolean(currentHighlightId && !isFocus && !isNeighbour);
    const dragAmount = dragCue.current?.id === id ? Math.max(0, dragCue.current.amount) : 0;
    applyNodeMaterialState(entry.materialEntry, entry.node.type, {
      isFocus,
      isNeighbour,
      isSubdued,
      hoverAmount: entry.hoverAmount,
      dragAmount,
      sympathyAmount: sympathyFor(id),
      pulseAmount: entry.pulseAmount,
    });
  }, [sympathyFor]);

  const applyNodeTransform = useCallback((id: string) => {
    const entry = nodeObjects.current.get(id);
    if (!entry) return;
    const dragAmount = dragCue.current?.id === id ? Math.max(0, dragCue.current.amount) : 0;
    const sympathy = sympathyFor(id);
    const isFocus = id === focusIdRef.current;
    const focusBoost = isFocus ? 1.14 : 1;
    const hoverScale = 1 + 0.085 * entry.hoverAmount;
    const dragScale = 1 + 0.16 * dragAmount;
    const sympathyScale = 1 + 0.05 * sympathy;
    const pulseScale = 1 + 0.08 * entry.pulseAmount;
    const radius = entry.baseRadius * entry.entranceScale * focusBoost * dragScale * hoverScale * sympathyScale * pulseScale;

    // Keep visualGroup at unit scale so DragControls preserves exact 1:1 pointer translation on sphereMesh.
    entry.sphereMesh.scale.setScalar(radius);
    entry.hardwareGroup.scale.setScalar(radius);
    entry.sphereMesh.rotation.set(entry.tiltY, entry.tiltX, 0);

    // Soft floating shadow shifts slightly as the sphere lifts on hover/drag.
    const haloSize = 2.48 + 0.22 * entry.hoverAmount + 0.5 * dragAmount;
    entry.haloSprite.scale.set(haloSize, haloSize, 1);
    entry.haloSprite.position.set(0.11 + 0.07 * dragAmount, -0.13 - 0.1 * dragAmount, -0.45);

    // Frosted energy aura blooms smoothly around active/focus/pulled spheres.
    const auraBase = isFocus ? 2.65 : 2.42;
    const auraSize = auraBase + 0.32 * entry.hoverAmount + 0.62 * dragAmount + 0.36 * sympathy + 0.72 * entry.pulseAmount;
    entry.auraSprite.scale.set(auraSize, auraSize, 1);

    // Apply live spring-pendulum sway offset to visualGroup + caption together.
    entry.visualGroup.position.set(entry.swayX, entry.swayY, entry.swayZ);
    const caption = captions.current.get(id);
    if (caption) caption.sprite.position.set(entry.swayX, entry.swayY, entry.swayZ);
  }, [sympathyFor]);

  const updateAllLinkPositions = useCallback(() => {
    for (const { edge, object } of linkObjects.current.values()) {
      if (!positioned(edge.source) || !positioned(edge.target)) continue;
      const srcEntry = nodeObjects.current.get(edge.source.id);
      const dstEntry = nodeObjects.current.get(edge.target.id);
      positionLink(object, {
        start: {
          x: edge.source.x + (srcEntry?.swayX ?? 0),
          y: edge.source.y + (srcEntry?.swayY ?? 0),
          z: edge.source.z + (srcEntry?.swayZ ?? 0),
        },
        end: {
          x: edge.target.x + (dstEntry?.swayX ?? 0),
          y: edge.target.y + (dstEntry?.swayY ?? 0),
          z: edge.target.z + (dstEntry?.swayZ ?? 0),
        },
      });
    }
  }, []);

  const createNode = useCallback((node: N) => {
    const group = new Group();
    const visualGroup = new Group();
    const hardwareGroup = new Group();

    const degreeBoost = Math.cbrt(Math.min(14, 1 + Math.max(0, node.degree)));
    const typeMultiplier = node.type === "folder" ? 1.05 : node.type === "tag" ? 0.95 : 1.0;
    const baseRadius = (11.2 + degreeBoost * 4.2) * typeMultiplier * densityScale;

    const seed = hashString(node.id);
    const materialEntry = createNodeMaterials(node.type, surfaceTextures);

    // 1. Soft-clay sculpted porcelain orb (sole raycast & DragControls hit target).
    const sphereMesh = new Mesh(sharedGeometries.sphere, materialEntry.sphereMaterial);
    visualGroup.add(sphereMesh);

    // 2. Neumorphic floating shadow & top-left airy lift halo.
    const haloSprite = new Sprite(materialEntry.haloMaterial);
    haloSprite.position.set(0.11, -0.13, -0.45);
    haloSprite.scale.set(2.48, 2.48, 1);
    haloSprite.renderOrder = -2;
    haloSprite.raycast = noopRaycast;
    hardwareGroup.add(haloSprite);

    // 3. Soft frosted luminous energy halo (blooms on focus, hover, drag, pull, or click ripple).
    const auraSprite = new Sprite(materialEntry.auraMaterial);
    auraSprite.position.set(0, 0, -0.2);
    auraSprite.scale.set(2.42, 2.42, 1);
    auraSprite.renderOrder = -1;
    auraSprite.raycast = noopRaycast;
    hardwareGroup.add(auraSprite);

    // 4. Frosted optical glass Fresnel rim shell.
    const rimMesh = new Mesh(sharedGeometries.rim, materialEntry.rimMaterial);
    rimMesh.scale.setScalar(1.032);
    rimMesh.renderOrder = 1;
    rimMesh.raycast = noopRaycast;
    hardwareGroup.add(rimMesh);

    visualGroup.add(hardwareGroup);

    const caption = makeCaption(node.title, fontSize);
    captions.current.set(node.id, caption);

    group.add(visualGroup);
    group.add(caption.sprite);

    const entry: SceneNodeEntry<N> = {
      node,
      group,
      visualGroup,
      sphereMesh,
      hardwareGroup,
      haloSprite,
      auraSprite,
      motionPhase: seed * Math.PI * 2,
      hoverAmount: 0,
      pulseAmount: 0,
      entranceScale: 1,
      swayX: 0,
      swayY: 0,
      swayZ: 0,
      velX: 0,
      velY: 0,
      velZ: 0,
      targetSwayX: 0,
      targetSwayY: 0,
      targetSwayZ: 0,
      tiltX: 0,
      tiltY: 0,
      materialEntry,
      baseRadius,
    };
    nodeObjects.current.set(node.id, entry);
    syncNodeVisual(node.id);
    applyNodeTransform(node.id);
    return group;
  }, [applyNodeTransform, densityScale, fontSize, sharedGeometries, surfaceTextures, syncNodeVisual]);

  const createLink = useCallback((edge: E) => {
    const object = makeLink(edge);
    emphasizeLink(edge, object.material, emphasizedId.current);
    linkObjects.current.set(edge.id, { edge, object });
    return object;
  }, []);

  useLayoutEffect(() => {
    const active = new Set(data.nodes.map(node => node.id));
    for (const id of captions.current.keys()) if (!active.has(id)) captions.current.delete(id);
    for (const [id, entry] of nodeObjects.current.entries()) {
      if (!active.has(id)) {
        entry.hoverTween?.kill();
        entry.pulseTween?.kill();
        nodeObjects.current.delete(id);
      }
    }
    if (hoveredIdRef.current && !active.has(hoveredIdRef.current)) hoveredIdRef.current = undefined;

    const activeEdges = new Set(data.links.map(edge => edge.id));
    for (const id of linkObjects.current.keys()) if (!activeEdges.has(id)) linkObjects.current.delete(id);
  }, [data]);

  useLayoutEffect(() => {
    emphasizedId.current = highlightId;
    for (const id of nodeObjects.current.keys()) {
      syncNodeVisual(id);
      applyNodeTransform(id);
    }
    for (const { edge, object } of linkObjects.current.values()) emphasizeLink(edge, object.material, highlightId);
  }, [applyNodeTransform, data, focusId, highlightId, neighbourIds, syncNodeVisual]);

  // Center-outward spring entrance choreography (disabled immediately under reducedMotion).
  useEffect(() => {
    entranceTween.current?.kill();
    const entries = Array.from(nodeObjects.current.values());
    if (!entries.length) return;
    if (reducedMotion || !visible) {
      for (const entry of entries) {
        entry.entranceScale = 1;
        applyNodeTransform(entry.node.id);
      }
      return;
    }
    for (const entry of entries) {
      entry.entranceScale = 0.62;
      applyNodeTransform(entry.node.id);
    }
    const sorted = entries.sort((a, b) => {
      const da = Math.hypot(a.node.x ?? 0, a.node.y ?? 0, a.node.z ?? 0);
      const db = Math.hypot(b.node.x ?? 0, b.node.y ?? 0, b.node.z ?? 0);
      return da - db;
    });
    entranceTween.current = gsap.to(sorted, {
      entranceScale: 1,
      duration: 0.52,
      ease: "back.out(1.45)",
      stagger: { amount: Math.min(0.28, sorted.length * 0.015), from: "start" },
      onUpdate: () => {
        for (const entry of sorted) applyNodeTransform(entry.node.id);
      },
    });
    return () => { entranceTween.current?.kill(); };
  }, [applyNodeTransform, data, reducedMotion, visible]);

  const scheduleCaptions = useCallback(() => {
    if (!visible || scheduledFrame.current !== undefined) return;
    scheduledFrame.current = requestAnimationFrame(() => {
      scheduledFrame.current = undefined;
      const camera = graph.current?.camera() as PerspectiveCamera | undefined;
      if (!camera || height <= 0) return;
      ensureStudioLens(camera);
      const pixelScale = 2 * Math.tan(camera.fov * Math.PI / 360) / height;
      const occupied: Bounds[] = [];
      const sphereDiscs: Array<{ id: string; bounds: Bounds; x: number; y: number; radius: number }> = [];

      for (const node of captionOrder) {
        const entry = nodeObjects.current.get(node.id);
        const wx = node.x + (entry?.swayX ?? 0);
        const wy = node.y + (entry?.swayY ?? 0);
        const wz = node.z + (entry?.swayZ ?? 0);
        projection.set(wx, wy, wz).project(camera);
        if (projection.z < -1 || projection.z > 1) continue;
        const sx = (projection.x + 1) * width / 2;
        const sy = (1 - projection.y) * height / 2;
        const isFocus = node.id === focusId;
        const worldRadius = (entry?.baseRadius ?? 15) * (isFocus ? 1.16 : 1) * 1.15;
        const camDist = Math.max(25, camera.position.distanceTo(worldScratch.set(wx, wy, wz)));
        const screenRadius = Math.min(76, Math.max(10, worldRadius / (camDist * pixelScale)));
        sphereDiscs.push({
          id: node.id,
          x: sx,
          y: sy,
          radius: screenRadius,
          bounds: {
            left: sx - screenRadius * 0.85,
            right: sx + screenRadius * 0.85,
            top: sy - screenRadius * 0.85,
            bottom: sy + screenRadius * 0.85,
          },
        });
      }

      const discMap = new Map(sphereDiscs.map(disc => [disc.id, disc]));
      const dense = data.nodes.length > 24;
      for (const node of captionOrder) {
        const caption = captions.current.get(node.id);
        if (!caption || !caption.width || !caption.height) continue;
        const { sprite } = caption;
        if (highlightId && node.id !== highlightId && !neighbourIds.has(node.id)) {
          sprite.visible = false;
          continue;
        }
        const disc = discMap.get(node.id);
        if (!disc) {
          sprite.visible = false;
          continue;
        }
        const targetWidth = caption.width * pixelScale;
        const targetHeight = caption.height * pixelScale;
        if (sprite.scale.x !== targetWidth || sprite.scale.y !== targetHeight) sprite.scale.set(targetWidth, targetHeight, 1);

        const { x, y, radius } = disc;
        const clearance = Math.round(Math.max(15, radius + 6));
        const below = { x: -caption.width / 2, y: clearance };
        const above = { x: -caption.width / 2, y: -caption.height - clearance };
        const offsets = dense ? [below, above] : [
          below, above,
          { x: clearance, y: -caption.height / 2 },
          { x: -caption.width - clearance, y: -caption.height / 2 },
        ];
        const position = offsets.find(offset => {
          const bounds = boundsAt(caption, x, y, offset);
          return bounds.left >= 0 && bounds.right <= width && bounds.top >= 0 && bounds.bottom <= height &&
            !occupied.some(other => intersects(bounds, other)) &&
            !sphereDiscs.some(other => other.id !== node.id && intersects(bounds, other.bounds));
        }) || (node.id === focusId || (!dense && width >= 540) ? below : undefined);
        sprite.visible = Boolean(position);
        if (sprite.visible && position) {
          sprite.center.set(-position.x / caption.width, 1 + position.y / caption.height);
          occupied.push(boundsAt(caption, x, y, position));
        }
      }
    });
  }, [captionOrder, data.nodes.length, focusId, height, highlightId, neighbourIds, projection, visible, width, worldScratch]);
  scheduleCaptionsRef.current = scheduleCaptions;
  const scheduleCaptionsStable = useCallback(() => {
    scheduleCaptionsRef.current();
  }, []);

  const paintDrag = useCallback((cue: DragCue<E>) => {
    applyNodeTransform(cue.id);
    syncNodeVisual(cue.id);
    for (const id of cue.neighbourIds) {
      applyNodeTransform(id);
      syncNodeVisual(id);
    }
    for (const id of cue.secondHopIds) {
      applyNodeTransform(id);
      syncNodeVisual(id);
    }
    for (const { edge, object } of cue.links) emphasizeLink(edge, object.material, emphasizedId.current, cue.amount);
  }, [applyNodeTransform, syncNodeVisual]);

  const animateDrag = useCallback((cue: DragCue<E>, amount: number) => {
    dragTween.current?.kill();
    if (reducedMotion) {
      cue.amount = amount;
      paintDrag(cue);
      return;
    }
    dragTween.current = gsap.to(cue, {
      amount,
      duration: amount ? 0.22 : 0.62,
      ease: amount ? "back.out(1.7)" : "expo.out",
      onUpdate: () => paintDrag(cue),
    });
  }, [paintDrag, reducedMotion]);

  const triggerNodePulse = useCallback((id: string, delay = 0) => {
    const entry = nodeObjects.current.get(id);
    if (!entry || reducedMotionRef.current) return;
    entry.pulseTween?.kill();
    entry.pulseAmount = 0;
    entry.pulseTween = gsap.to(entry, {
      pulseAmount: 1,
      duration: 0.22,
      delay,
      ease: "power2.out",
      yoyo: true,
      repeat: 1,
      onUpdate: () => {
        syncNodeVisual(id);
        applyNodeTransform(id);
      },
      onComplete: () => {
        entry.pulseAmount = 0;
        syncNodeVisual(id);
        applyNodeTransform(id);
      },
    });
  }, [applyNodeTransform, syncNodeVisual]);

  const tweenHover = useCallback((id: string, target: number) => {
    const entry = nodeObjects.current.get(id);
    if (!entry) return;
    entry.hoverTween?.kill();
    if (reducedMotion) {
      entry.hoverAmount = target;
      syncNodeVisual(id);
      applyNodeTransform(id);
      return;
    }
    // Gentle outward elastic awareness nudge on directly connected neighbours when hovering.
    if (target > 0 && !draggingNode.current) {
      const origin = entry.node;
      for (const nId of adjacencyRef.current.get(id) ?? []) {
        const nEntry = nodeObjects.current.get(nId);
        if (!nEntry) continue;
        const dx = (nEntry.node.x ?? 0) - (origin.x ?? 0);
        const dy = (nEntry.node.y ?? 0) - (origin.y ?? 0);
        const dz = (nEntry.node.z ?? 0) - (origin.z ?? 0);
        const len = Math.max(1, Math.hypot(dx, dy, dz));
        nEntry.velX += (dx / len) * 28;
        nEntry.velY += (dy / len) * 28;
        nEntry.velZ += (dz / len) * 18;
      }
    }
    entry.hoverTween = gsap.to(entry, {
      hoverAmount: target,
      duration: target ? 0.24 : 0.36,
      ease: target ? "back.out(1.4)" : "power3.out",
      onUpdate: () => {
        syncNodeVisual(id);
        applyNodeTransform(id);
      },
    });
  }, [applyNodeTransform, reducedMotion, syncNodeVisual]);

  const handleNodeHover = useCallback((node: N | null) => {
    const nextId = node?.id;
    const prevId = hoveredIdRef.current;
    if (nextId === prevId) return;
    hoveredIdRef.current = nextId;
    if (prevId) tweenHover(prevId, 0);
    if (nextId) tweenHover(nextId, 1);
  }, [tweenHover]);

  const handleNodeClick = useCallback((node: N, event: MouseEvent) => {
    // Tactile click ripple: central orb pulses and connected neighbours receive an elastic pendulum tap.
    if (!reducedMotionRef.current) {
      triggerNodePulse(node.id, 0);
      const origin = node;
      let idx = 0;
      for (const nId of adjacencyRef.current.get(node.id) ?? []) {
        triggerNodePulse(nId, 0.05 + idx * 0.025);
        const nEntry = nodeObjects.current.get(nId);
        if (nEntry) {
          const dx = (nEntry.node.x ?? 0) - (origin.x ?? 0);
          const dy = (nEntry.node.y ?? 0) - (origin.y ?? 0);
          const dz = (nEntry.node.z ?? 0) - (origin.z ?? 0);
          const len = Math.max(1, Math.hypot(dx, dy, dz));
          nEntry.velX += (dx / len) * 58;
          nEntry.velY += (dy / len) * 58;
          nEntry.velZ += (dz / len) * 34;
        }
        idx += 1;
      }
    }
    onNode(node, event);
  }, [onNode, triggerNodePulse]);

  const dragNode = useCallback((node: N) => {
    const nx = node.x ?? 0;
    const ny = node.y ?? 0;
    const nz = node.z ?? 0;

    if (!draggingNode.current) {
      draggingNode.current = true;
      if (dragCue.current) {
        dragTween.current?.kill();
        dragCue.current.amount = 0;
        paintDrag(dragCue.current);
      }
      const links = Array.from(linkObjects.current.values()).filter(
        ({ edge }) => endpointId(edge.source) === node.id || endpointId(edge.target) === node.id,
      );
      const hop1 = new Set<string>(adjacencyRef.current.get(node.id) ?? []);
      const hop2 = new Set<string>();
      for (const nId of hop1) {
        for (const nnId of adjacencyRef.current.get(nId) ?? []) {
          if (nnId !== node.id && !hop1.has(nnId)) hop2.add(nnId);
        }
      }
      // Also softly couple spatially nearby spheres even when not directly linked.
      for (const other of nodeObjects.current.values()) {
        if (other.node.id === node.id || hop1.has(other.node.id)) continue;
        const d = Math.hypot((other.node.x ?? 0) - nx, (other.node.y ?? 0) - ny, (other.node.z ?? 0) - nz);
        if (d < 220) hop2.add(other.node.id);
      }

      dragCue.current = {
        id: node.id,
        amount: 0,
        links,
        neighbourIds: Array.from(hop1),
        secondHopIds: Array.from(hop2),
        startX: nx,
        startY: ny,
        startZ: nz,
        lastX: nx,
        lastY: ny,
        lastZ: nz,
      };
      // Zero sway on the dragged sphere itself so it stays 1:1 with the cursor.
      const draggedEntry = nodeObjects.current.get(node.id);
      if (draggedEntry) {
        draggedEntry.swayX = draggedEntry.swayY = draggedEntry.swayZ = 0;
        draggedEntry.velX = draggedEntry.velY = draggedEntry.velZ = 0;
        draggedEntry.targetSwayX = draggedEntry.targetSwayY = draggedEntry.targetSwayZ = 0;
      }
      animateDrag(dragCue.current, 1);
    } else if (dragCue.current && !reducedMotionRef.current) {
      const stepDx = nx - dragCue.current.lastX;
      const stepDy = ny - dragCue.current.lastY;
      const stepDz = nz - dragCue.current.lastZ;
      dragCue.current.lastX = nx;
      dragCue.current.lastY = ny;
      dragCue.current.lastZ = nz;

      const totalDx = nx - dragCue.current.startX;
      const totalDy = ny - dragCue.current.startY;
      const totalDz = nz - dragCue.current.startZ;
      const clampVec = (x: number, y: number, z: number, maxLen: number): [number, number, number] => {
        const len = Math.hypot(x, y, z);
        if (len <= maxLen || len === 0) return [x, y, z];
        const s = maxLen / len;
        return [x * s, y * s, z * s];
      };

      // Elastic tether pull on 1-hop connected spheres: visibly pulled along as you drag!
      const [pull1X, pull1Y, pull1Z] = clampVec(totalDx * 0.36, totalDy * 0.36, totalDz * 0.36, 36);
      for (const nId of dragCue.current.neighbourIds) {
        const nEntry = nodeObjects.current.get(nId);
        if (!nEntry) continue;
        nEntry.targetSwayX = pull1X;
        nEntry.targetSwayY = pull1Y;
        nEntry.targetSwayZ = pull1Z;
        nEntry.velX += stepDx * 5.2;
        nEntry.velY += stepDy * 5.2;
        nEntry.velZ += stepDz * 4.0;
      }

      // Softer elastic ripple on 2-hop / nearby spheres.
      const [pull2X, pull2Y, pull2Z] = clampVec(totalDx * 0.14, totalDy * 0.14, totalDz * 0.14, 15);
      for (const nId of dragCue.current.secondHopIds) {
        const nEntry = nodeObjects.current.get(nId);
        if (!nEntry) continue;
        nEntry.targetSwayX = pull2X;
        nEntry.targetSwayY = pull2Y;
        nEntry.targetSwayZ = pull2Z;
        nEntry.velX += stepDx * 2.1;
        nEntry.velY += stepDy * 2.1;
        nEntry.velZ += stepDz * 1.6;
      }
    }

    updateAllLinkPositions();
    scheduleCaptionsRef.current();
  }, [animateDrag, paintDrag, updateAllLinkPositions]);

  const releaseNode = useCallback(() => {
    draggingNode.current = false;
    if (dragCue.current) {
      // Release elastic tethers so pulled neighbour spheres swing back with pendulum spring sway!
      for (const id of [...dragCue.current.neighbourIds, ...dragCue.current.secondHopIds]) {
        const entry = nodeObjects.current.get(id);
        if (!entry) continue;
        entry.targetSwayX = 0;
        entry.targetSwayY = 0;
        entry.targetSwayZ = 0;
      }
      animateDrag(dragCue.current, 0);
    }
    scheduleCaptionsRef.current();
  }, [animateDrag]);

  const transitionCamera = useCallback((position: Point, target: Point, durationMs: number) => {
    const instance = graph.current;
    if (!instance) return;
    instance.cameraPosition(position, target, durationMs);
    if (captionTimer.current !== undefined) {
      window.clearTimeout(captionTimer.current);
      captionTimer.current = undefined;
    }
    if (durationMs <= 0) {
      scheduleCaptionsRef.current();
    } else {
      captionTimer.current = window.setTimeout(() => {
        captionTimer.current = undefined;
        scheduleCaptionsRef.current();
      }, durationMs + 5);
    }
  }, []);

  const fitWithDuration = useCallback((durationMs: number, reset = false) => {
    if (!visible || width <= 0 || height <= 0) return;
    if (scheduledFit.current !== undefined) cancelAnimationFrame(scheduledFit.current);
    scheduledFit.current = requestAnimationFrame(() => {
      scheduledFit.current = undefined;
      const instance = graph.current;
      if (!instance) return;
      const camera = instance.camera() as PerspectiveCamera;
      if (reset) {
        for (const node of data.nodes) {
          Object.assign(node, node.origin, { fx: undefined, fy: undefined, fz: undefined });
        }
        for (const entry of nodeObjects.current.values()) {
          entry.swayX = entry.swayY = entry.swayZ = 0;
          entry.velX = entry.velY = entry.velZ = 0;
          entry.targetSwayX = entry.targetSwayY = entry.targetSwayZ = 0;
          applyNodeTransform(entry.node.id);
        }
        instance.d3ReheatSimulation();
        updateAllLinkPositions();
      }
      const { position, center } = fitVolume(data.nodes, width, height, camera, !hasPerspective.current);
      transitionCamera(position, center, durationMs);
      hasPerspective.current = true;
    });
  }, [applyNodeTransform, data.nodes, height, transitionCamera, updateAllLinkPositions, visible, width]);

  const fit = useCallback(() => {
    fitWithDuration(0);
  }, [fitWithDuration]);

  const handleFitView = useCallback(() => {
    fitWithDuration(reducedMotion ? 0 : 280);
  }, [fitWithDuration, reducedMotion]);

  const handleResetView = useCallback(() => {
    const instance = graph.current;
    if (!instance || !visible || width <= 0 || height <= 0) return;
    hasPerspective.current = false;
    fitWithDuration(reducedMotion ? 0 : 320, true);
  }, [fitWithDuration, height, reducedMotion, visible, width]);

  const zoomBy = useCallback((factor: number) => {
    const instance = graph.current;
    if (!instance || !visible) return;
    const camera = instance.camera() as PerspectiveCamera;
    const controls = instance.controls() as ViewControls;
    const target = controls.target.clone();
    const offset = camera.position.clone().sub(target);
    const currentDistance = Math.max(1, offset.length());
    const nextDistance = Math.max(minZoomDistance, Math.min(maxZoomDistance, currentDistance * factor));
    offset.normalize().multiplyScalar(nextDistance);
    transitionCamera(target.clone().add(offset), target, reducedMotion ? 0 : 240);
  }, [reducedMotion, transitionCamera, visible]);

  useEffect(() => {
    const instance = graph.current;
    if (!instance) return;
    const renderer = instance.renderer();
    const scene = instance.scene();
    const camera = instance.camera() as PerspectiveCamera;
    ensureStudioLens(camera);

    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.04;
    renderer.outputColorSpace = SRGBColorSpace;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

    const envRT = createStudioEnvironment(renderer);
    scene.environment = envRT.texture;

    const lights = createStudioLights();
    instance.lights(lights);

    const canvasElement = renderer.domElement;
    const onContextLost = (event: Event) => {
      event.preventDefault();
      instance.pauseAnimation();
      setContextLost(true);
    };
    canvasElement.addEventListener("webglcontextlost", onContextLost);

    return () => {
      canvasElement.removeEventListener("webglcontextlost", onContextLost);
      scene.environment = null;
      envRT.dispose();
      for (const light of lights) light.dispose();
    };
  }, []);

  useEffect(() => () => {
    if (captionTimer.current !== undefined) {
      window.clearTimeout(captionTimer.current);
      captionTimer.current = undefined;
    }
    entranceTween.current?.kill();
    for (const entry of nodeObjects.current.values()) {
      entry.hoverTween?.kill();
      entry.pulseTween?.kill();
      entry.materialEntry.sphereMaterial.dispose();
      entry.materialEntry.rimMaterial.dispose();
      entry.materialEntry.haloMaterial.dispose();
      entry.materialEntry.auraMaterial.dispose();
    }
    nodeObjects.current.clear();
    for (const caption of captions.current.values()) {
      caption.sprite.material.map?.dispose();
      caption.sprite.material.dispose();
    }
    captions.current.clear();
    for (const { object } of linkObjects.current.values()) {
      object.geometry.dispose();
      object.material.dispose();
    }
    linkObjects.current.clear();
    surfaceTextures.dispose();
    BufferGeometry.prototype.dispose.call(sharedGeometries.sphere);
    BufferGeometry.prototype.dispose.call(sharedGeometries.rim);
  }, [sharedGeometries, surfaceTextures]);

  useEffect(() => {
    if (visible) graph.current?.resumeAnimation();
    else graph.current?.pauseAnimation();
  }, [visible]);

  useEffect(() => {
    const controls = graph.current?.controls() as ViewControls | undefined;
    if (!controls) return;
    controls.enableRotate = true;
    controls.enableZoom = true;
    controls.enablePan = true;
    controls.enableDamping = !reducedMotion;
    controls.dampingFactor = orbitDamping;
    controls.zoomToCursor = true;
    controls.rotateSpeed = 0.88;
    controls.zoomSpeed = 1.05;
    controls.panSpeed = 0.85;
    controls.minDistance = minZoomDistance;
    controls.maxDistance = maxZoomDistance;
    controls.minPolarAngle = 0.12;
    controls.maxPolarAngle = Math.PI - 0.12;

    let last = performance.now();
    let frame = 0;
    const syncDamping = () => {
      const now = performance.now();
      const frames = Math.min(6, Math.max(0.2, (now - last) / (1000 / 60)));
      last = now;
      controls.dampingFactor = reducedMotion ? orbitDamping : 1 - Math.pow(1 - orbitDamping, frames);
      frame = requestAnimationFrame(syncDamping);
    };
    frame = requestAnimationFrame(syncDamping);

    controls.addEventListener("change", scheduleCaptionsStable);
    scheduleCaptionsStable();
    return () => {
      cancelAnimationFrame(frame);
      controls.removeEventListener("change", scheduleCaptionsStable);
      if (scheduledFrame.current !== undefined) {
        cancelAnimationFrame(scheduledFrame.current);
        scheduledFrame.current = undefined;
      }
    };
  }, [reducedMotion, scheduleCaptionsStable]);

  useEffect(() => {
    scheduleCaptions();
  }, [scheduleCaptions]);

  // Unified 3D spring-pendulum physics loop:
  // - Drives elastic swing & bounce-back on spheres pulled during drag
  // - Couples camera rotation angular velocity into tangential & centrifugal inertia sway
  // - Keeps all connecting edges and captions glued to every swaying sphere at 60fps
  useEffect(() => {
    if (!visible || reducedMotion) {
      for (const entry of nodeObjects.current.values()) {
        entry.swayX = entry.swayY = entry.swayZ = 0;
        entry.velX = entry.velY = entry.velZ = 0;
        entry.targetSwayX = entry.targetSwayY = entry.targetSwayZ = 0;
        applyNodeTransform(entry.node.id);
      }
      updateAllLinkPositions();
      return;
    }

    let frame = 0;
    let last = performance.now();
    let prevAzimuth: number | null = null;
    let prevPolar: number | null = null;
    const camOffset = new Vector3();
    const camRight = new Vector3();
    const camUp = new Vector3();
    const camView = new Vector3();

    const stiffness = 62;
    const damping = 6.2;

    const tick = (now: number) => {
      const dt = Math.min(0.04, Math.max(0.001, (now - last) / 1000));
      last = now;

      // 1. Sample camera orbit angular delta -> inject inertial tangential + centrifugal sway impulses.
      let dAz = 0;
      let dPol = 0;
      const instance = graph.current;
      if (instance) {
        const camera = instance.camera() as PerspectiveCamera | undefined;
        const controls = instance.controls() as ViewControls | undefined;
        if (camera && controls) {
          camOffset.copy(camera.position).sub(controls.target);
          const dist = Math.max(1, camOffset.length());
          const azimuth = Math.atan2(camOffset.x, camOffset.z);
          const polar = Math.acos(Math.max(-1, Math.min(1, camOffset.y / dist)));
          if (prevAzimuth !== null && prevPolar !== null) {
            dAz = azimuth - prevAzimuth;
            if (dAz > Math.PI) dAz -= Math.PI * 2;
            if (dAz < -Math.PI) dAz += Math.PI * 2;
            dPol = polar - prevPolar;
          }
          prevAzimuth = azimuth;
          prevPolar = polar;
          camView.copy(camOffset).normalize();
          camRight.crossVectors(camera.up, camView).normalize();
          camUp.crossVectors(camView, camRight).normalize();
        }
      }

      const hasOrbitMotion = Math.abs(dAz) > 0.00025 || Math.abs(dPol) > 0.00025;
      let anyMoved = false;

      for (const entry of nodeObjects.current.values()) {
        const isDragged = draggingNode.current && dragCue.current?.id === entry.node.id;
        if (isDragged) {
          entry.swayX = entry.swayY = entry.swayZ = 0;
          entry.velX = entry.velY = entry.velZ = 0;
          continue;
        }

        // Orbit-coupled elastic lag & centrifugal swing proportional to radial leverage.
        if (hasOrbitMotion) {
          const rx = entry.node.x ?? 0;
          const ry = entry.node.y ?? 0;
          const rz = entry.node.z ?? 0;
          const radial = Math.hypot(rx, ry, rz);
          const leverage = Math.min(1.5, 0.32 + radial / 220);
          const tangX = (camRight.x * -dAz + camUp.x * dPol) * 260 * leverage;
          const tangY = (camRight.y * -dAz + camUp.y * dPol) * 260 * leverage;
          const tangZ = (camRight.z * -dAz + camUp.z * dPol) * 220 * leverage;
          const spinSpeed = Math.min(0.14, Math.hypot(dAz, dPol));
          const invR = radial > 1 ? 1 / radial : 0;
          const centrif = spinSpeed * 95 * leverage;
          entry.velX += tangX + rx * invR * centrif;
          entry.velY += tangY + ry * invR * centrif;
          entry.velZ += tangZ + rz * invR * centrif;
        }

        // Underdamped 3D harmonic spring integration: creates visible pendulum sway & smooth settle.
        const ax = (entry.targetSwayX - entry.swayX) * stiffness - entry.velX * damping;
        const ay = (entry.targetSwayY - entry.swayY) * stiffness - entry.velY * damping;
        const az = (entry.targetSwayZ - entry.swayZ) * stiffness - entry.velZ * damping;
        entry.velX += ax * dt;
        entry.velY += ay * dt;
        entry.velZ += az * dt;
        entry.swayX += entry.velX * dt;
        entry.swayY += entry.velY * dt;
        entry.swayZ += entry.velZ * dt;

        // Clamp extreme velocities so rapid shakes remain graceful and legible.
        const swayLen = Math.hypot(entry.swayX, entry.swayY, entry.swayZ);
        if (swayLen > 52) {
          const s = 52 / swayLen;
          entry.swayX *= s;
          entry.swayY *= s;
          entry.swayZ *= s;
        }

        const moving = swayLen > 0.03 || Math.hypot(entry.velX, entry.velY, entry.velZ) > 0.08;
        if (moving) {
          entry.tiltX = Math.max(-0.3, Math.min(0.3, entry.velX * 0.0025));
          entry.tiltY = Math.max(-0.3, Math.min(0.3, -entry.velY * 0.0025));
          applyNodeTransform(entry.node.id);
          anyMoved = true;
        } else if (entry.swayX !== 0 || entry.swayY !== 0 || entry.swayZ !== 0) {
          entry.swayX = entry.swayY = entry.swayZ = 0;
          entry.velX = entry.velY = entry.velZ = 0;
          entry.tiltX = entry.tiltY = 0;
          applyNodeTransform(entry.node.id);
          anyMoved = true;
        }
      }

      if (anyMoved) {
        updateAllLinkPositions();
        scheduleCaptionsRef.current();
      }

      frame = requestAnimationFrame(tick);
    };

    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [applyNodeTransform, reducedMotion, updateAllLinkPositions, visible]);

  useEffect(() => {
    fit();
    return () => {
      if (scheduledFit.current !== undefined) {
        cancelAnimationFrame(scheduledFit.current);
        scheduledFit.current = undefined;
      }
    };
  }, [width, height, visible, fit]);

  useEffect(() => () => {
    dragTween.current?.kill();
    if (dragCue.current) {
      dragCue.current.amount = 0;
      paintDrag(dragCue.current);
      dragCue.current = undefined;
    }
    draggingNode.current = false;
  }, [data, paintDrag, visible]);

  if (typeof WebGL2RenderingContext === "undefined") throw new Error("WebGL 2 unavailable");
  if (contextLost) throw new Error("WebGL context lost");

  return <><ForceGraph3D<N, E>
    ref={graph}
    controlType="orbit"
    graphData={data}
    width={width}
    height={height}
    enableNavigationControls
    showNavInfo={false}
    backgroundColor="rgba(0,0,0,0)"
    nodeLabel={node => node.title.replace(/[<>&]/g, "")}
    nodeThreeObject={createNode}
    nodeThreeObjectExtend={false}
    linkThreeObject={createLink}
    linkPositionUpdate={positionLink}
    enablePointerInteraction={visible}
    cooldownTicks={0}
    warmupTicks={0}
    onEngineStop={scheduleCaptionsStable}
    onNodeHover={handleNodeHover}
    onNodeDrag={dragNode}
    onNodeDragEnd={releaseNode}
    onNodeClick={handleNodeClick}
    onLinkClick={onEdge}
    onBackgroundClick={onBackground}
  /><div className="graph-overlays"><div className="zoom-tools" aria-label="画布导航">
    <button className="icon-button" type="button" aria-label="缩小" title="缩小" onClick={() => zoomBy(1.28)}><Minus size={17} /></button>
    <button className="icon-button" type="button" aria-label="放大" title="放大" onClick={() => zoomBy(0.78)}><Plus size={17} /></button>
    <button className="icon-button" type="button" aria-label="适应窗口" title="适应窗口" onClick={handleFitView}><Maximize size={16} /></button>
    <button className="icon-button" type="button" aria-label="重置视角" title="重置视角" onClick={handleResetView}><Focus size={17} /></button>
  </div></div></>;
}
