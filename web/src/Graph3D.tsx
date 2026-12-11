import { Focus, Maximize, Minus, Plus } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import ForceGraph3D, { type ForceGraphMethods } from "react-force-graph-3d";
import {
  ACESFilmicToneMapping, Box3, BufferGeometry, CanvasTexture, Color, Float32BufferAttribute,
  Group, Line, LineBasicMaterial, LineDashedMaterial, Mesh, type Object3D,
  type PerspectiveCamera, SphereGeometry, Sprite, SpriteMaterial, SRGBColorSpace,
  TorusGeometry, Vector3,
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
  orbitGroup: Group;
  haloSprite: Sprite;
  axialEuler: [number, number, number];
  baseOrbitEuler: [number, number, number];
  motionPhase: number;
  spinSpeed: number;
  spin: number;
  hoverAmount: number;
  hoverTween?: ReturnType<typeof gsap.to>;
  entranceScale: number;
  dragBankX: number;
  dragBankY: number;
  dragSpinBoost: number;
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

const studioFov = 42;
const defaultCaptionOffset = 22;
const dragAccent = new Color("#6d5dfc");
const minZoomDistance = 75;
const maxZoomDistance = 3200;
const orbitDamping = 0.072;
const noopRaycast = () => {};
const endpointId = (endpoint: string | Node) => typeof endpoint === "string" ? endpoint : endpoint.id;

// 3D Plastic Constant (generalized golden ratio) for R3 low-discrepancy uniform sampling.
const PLASTIC_3D = 1.2207440846057595;
const R3_A1 = 1 / PLASTIC_3D;
const R3_A2 = 1 / (PLASTIC_3D * PLASTIC_3D);
const R3_A3 = 1 / (PLASTIC_3D * PLASTIC_3D * PLASTIC_3D);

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
 * Uniformly distributes nodes across the full usable 3D frustum volume.
 * Uses R3 low-discrepancy blue-noise seeding inside a squircle-prism (p=4 superellipsoid)
 * matched to the canvas aspect ratio, followed by isotropic constrained relaxation so
 * spheres fill corners, edges, and center evenly without clustering or overlap.
 */
function distributeUniformVolume(count: number, aspect: number): Point[] {
  if (!count) return [];
  if (count === 1) return [{ x: 0, y: 0, z: 0 }];

  const boxAspect = Math.max(0.56, Math.min(3.2, aspect * 0.96));
  const height = Math.max(296, 134 * Math.cbrt(count / Math.max(0.75, boxAspect)));
  const halfX = height * boxAspect * 0.5;
  const halfY = height * 0.5;
  const halfZ = height * Math.min(0.38, Math.max(0.28, 0.34 * Math.sqrt(boxAspect)));

  // Work in normalized coordinates [-1, 1]^3 with aspect-aware distance metric.
  const norm: Array<[number, number, number]> = [];
  // Index 0 (initially focused node) sits at the front-center anchor.
  const anchorZ = count <= 3 ? 0.08 : 0.16;
  norm.push([0, 0, anchorZ]);

  const remaining = count - 1;
  if (remaining <= 10) {
    // For small-to-medium counts, distribute evenly around a balanced architectural
    // two-ring constellation across all quadrants so every corner of the canvas breathes.
    for (let k = 0; k < remaining; k++) {
      const angle = ((k + 0.5) / remaining) * Math.PI * 2 + 0.24;
      const radial = remaining <= 4 ? 0.74 : (k % 2 === 0 ? 0.82 : 0.58);
      const zLayer = (((k * 2 + 1) % 3) - 1) * 0.56;
      norm.push([
        Math.cos(angle) * radial,
        Math.sin(angle) * radial,
        zLayer,
      ]);
    }
  } else {
    // R3 quasi-random sequence gives optimal low-discrepancy uniformity in 3D and all 2D projections.
    for (let k = 1; k <= remaining; k++) {
      let u = (((0.5 + k * R3_A1) % 1) * 2 - 1) * 0.96;
      let v = (((0.5 + k * R3_A2) % 1) * 2 - 1) * 0.96;
      let w = (((0.5 + k * R3_A3) % 1) * 2 - 1) * 0.92;
      // Gently round only the sharpest corners via p=4 superellipsoid projection.
      const r4 = Math.pow(Math.pow(Math.abs(u), 4) + Math.pow(Math.abs(v), 4) + Math.pow(Math.abs(w), 4), 0.25);
      if (r4 > 0.96) {
        const s = 0.96 / r4;
        u *= s;
        v *= s;
        w *= s;
      }
      norm.push([u, v, w]);
    }
  }

  // Isotropic constrained Lloyd-like relaxation in world-proportional 3D + 2D viewport metric.
  const weightX = boxAspect;
  const weightY = 1.0;
  const weightZ = 0.72;
  const avgWeight = Math.cbrt(weightX * weightY * weightZ);
  const wx = weightX / avgWeight;
  const wy = weightY / avgWeight;
  const wz = weightZ / avgWeight;

  const targetSep = Math.min(0.76, 1.98 / Math.cbrt(count));
  const targetXySep = Math.min(0.72, 1.62 / Math.sqrt(count));
  const passes = count > 80 ? 18 : 30;
  const forces = new Float32Array(count * 3);

  for (let pass = 0; pass < passes; pass++) {
    forces.fill(0);
    const step = 0.44 * (1 - pass / (passes * 1.45));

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

        // 1. True 3D volumetric separation.
        const desired3 = i === 0 ? targetSep * 1.12 : targetSep;
        if (dist3 < desired3) {
          const safeDist = Math.max(0.001, dist3);
          const push = ((desired3 - safeDist) / safeDist) * step;
          fx += (dx / wx) * push;
          fy += (dy / wy) * push;
          fz += (dz / wz) * push;
        }

        // 2. Gentle 2D XY viewport projection clearance so two spheres at different Z
        //    never eclipse each other in the initial framing.
        const desired2 = i === 0 ? targetXySep * 1.1 : targetXySep;
        if (dist2 < desired2) {
          const safe2 = Math.max(0.001, dist2);
          const push2 = ((desired2 - safe2) / safe2) * step * 0.62;
          fx += (dx / wx) * push2;
          fy += (dy / wy) * push2;
        }

        if (fx === 0 && fy === 0 && fz === 0) continue;

        if (i === 0) {
          // Focus nucleus stays anchored; neighbours yield cleanly around it.
          forces[j * 3] -= fx * 1.3;
          forces[j * 3 + 1] -= fy * 1.3;
          forces[j * 3 + 2] -= fz * 1.3;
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
      p[0] += forces[i * 3];
      p[1] += forces[i * 3 + 1];
      p[2] += forces[i * 3 + 2];

      // Subtle outward breathing so outer margins stay populated instead of shrinking inward.
      const radial2 = p[0] * p[0] + p[1] * p[1];
      if (radial2 > 0.001 && radial2 < 0.78) {
        const spread = 0.015 * (1 - pass / passes);
        p[0] *= 1 + spread;
        p[1] *= 1 + spread;
      }

      // Soft boundary clamping inside the p=4 superellipsoid volume.
      p[0] = Math.max(-0.96, Math.min(0.96, p[0]));
      p[1] = Math.max(-0.95, Math.min(0.95, p[1]));
      p[2] = Math.max(-0.92, Math.min(0.92, p[2]));
      const r4 = Math.pow(Math.pow(Math.abs(p[0]), 4) + Math.pow(Math.abs(p[1]), 4) + Math.pow(Math.abs(p[2]), 4), 0.25);
      if (r4 > 0.965) {
        const s = 0.965 / r4;
        p[0] *= s;
        p[1] *= s;
        p[2] *= s;
      }
    }
  }

  return norm.map(([u, v, w]) => ({
    x: u * halfX,
    y: v * halfY,
    z: w * halfZ,
  }));
}

function fitVolume(nodes: Point[], width: number, height: number, camera: PerspectiveCamera, initial: boolean) {
  ensureStudioLens(camera);
  // Subtle 3/4 architectural studio angle reveals full edge-to-edge distribution while keeping rich 3D depth.
  const view = initial ? new Vector3(0.16, 0.11, 1).normalize() : camera.getWorldDirection(new Vector3()).negate();
  const right = new Vector3().crossVectors(camera.up, view).normalize();
  const up = new Vector3().crossVectors(view, right);
  const bounds = new Box3();
  const relative = new Vector3();
  for (const point of nodes) bounds.expandByPoint(relative.set(point.x, point.y, point.z));
  const center = bounds.getCenter(new Vector3());
  const halfFov = Math.tan(camera.fov * Math.PI / 360);
  const horizontal = halfFov * Math.max(48, width - 2 * Math.min(40, width * 0.06)) / height;
  const vertical = halfFov * Math.max(48, height - 2 * Math.min(32, height * 0.065)) / height;
  const spherePad = 20;
  const fitDistance = () => nodes.reduce((distance, point) => {
    relative.set(point.x, point.y, point.z).sub(center);
    const required = Math.max(
      (Math.abs(relative.dot(right)) + spherePad) / horizontal,
      (Math.abs(relative.dot(up)) + spherePad) / vertical,
    );
    return Math.max(distance, required + relative.dot(view));
  }, 200);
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
  const lines = captionLines(title, context, fontSize === 13 ? 174 : 128);
  const lineHeight = fontSize + 4;
  const width = Math.ceil(Math.max(0, ...lines.map(line => context.measureText(line).width))) + 22;
  const height = lines.length * lineHeight + 10;

  canvas.width = width * 2;
  canvas.height = height * 2;
  context.scale(2, 2);

  // Subtle alabaster frosted pill with crisp specular rim.
  const radius = Math.min(9, height / 2);
  context.fillStyle = "rgba(238, 242, 248, 0.9)";
  context.beginPath();
  context.roundRect(1.5, 1.5, width - 3, height - 3, radius);
  context.fill();
  context.lineWidth = 1;
  context.strokeStyle = "rgba(255, 255, 255, 0.86)";
  context.stroke();

  context.fillStyle = "#2e3544";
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
  const style = { color: "#606d82", opacity: edge.semantic ? 0.28 : 0.18, transparent: true, depthWrite: false };
  const material = edge.semantic
    ? new LineDashedMaterial({ ...style, dashSize: 3.5, gapSize: 3 })
    : new LineBasicMaterial(style);
  const object = new Line(geometry, material);
  object.frustumCulled = false;
  return object;
}

function emphasizeLink(edge: Edge, material: LineBasicMaterial, highlightId?: string, dragAmount = 0) {
  const incident = highlightId && (endpointId(edge.source) === highlightId || endpointId(edge.target) === highlightId);
  material.color.set(incident ? "#6d5dfc" : "#606d82");
  material.opacity = incident ? 0.86 : highlightId ? 0.04 : edge.semantic ? 0.26 : 0.16;
  if (dragAmount > 0) {
    material.color.lerp(dragAccent, Math.min(1, dragAmount * 0.78));
    material.opacity += Math.max(0, 0.78 - material.opacity) * dragAmount;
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
  const sceneOrbitMomentum = useRef({ yaw: 0, pitch: 0, speed: 0 });
  const projection = useMemo(() => new Vector3(), []);
  const worldScratch = useMemo(() => new Vector3(), []);

  const sharedGeometries = useMemo(() => {
    const sphere = new SphereGeometry(1, 56, 40);
    const rim = new SphereGeometry(1, 44, 32);
    const outerRing = new TorusGeometry(1.24, 0.0135, 16, 96);
    const bead = new SphereGeometry(0.046, 14, 10);
    // Prevent three-forcegraph's ThreeDigest.onRemoveObj from disposing shared unit geometries on partial updates.
    for (const geom of [sphere, rim, outerRing, bead]) {
      geom.dispose = () => {};
    }
    return { sphere, rim, outerRing, bead };
  }, []);
  const surfaceTextures = useMemo(() => createSurfaceTextures(), []);

  const densityScale = useMemo(() => {
    const count = nodes.length;
    if (count <= 12) return 1;
    if (count <= 28) return Math.max(0.76, Math.pow(12 / count, 0.25));
    return Math.max(0.5, Math.pow(12 / count, 0.31));
  }, [nodes.length]);

  const aspect = Math.round(Math.max(0.5, Math.min(4, width / Math.max(1, height))) * 4) / 4;
  const positions = useMemo(() => distributeUniformVolume(nodes.length, aspect), [nodes.length, aspect]);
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
  const captionOrder = useMemo(() => [...data.nodes].sort((a, b) =>
    Number(b.id === focusId) - Number(a.id === focusId) ||
    Number(b.type === "note") - Number(a.type === "note") ||
    b.degree - a.degree,
  ), [data.nodes, focusId]);
  const fontSize = data.nodes.length > 32 ? 11 : 13;

  const sympathyFor = useCallback((id: string) => {
    const cue = dragCue.current;
    if (!cue || cue.amount <= 0 || cue.id === id) return 0;
    return cue.neighbourIds.includes(id) ? cue.amount * 0.85 : 0;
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
    });
  }, [sympathyFor]);

  const poseNodeOrbit = useCallback((entry: SceneNodeEntry<N>, time: number) => {
    const [axialX, axialY, axialZ] = entry.axialEuler;
    const [orbitX, orbitY, orbitZ] = entry.baseOrbitEuler;
    const momentum = sceneOrbitMomentum.current;
    const breath = reducedMotionRef.current ? 0 : Math.sin(time * 0.42 + entry.motionPhase) * 0.042;
    const dragAmount = dragCue.current?.id === entry.node.id ? Math.max(0, dragCue.current.amount) : 0;
    const sympathy = sympathyFor(entry.node.id);
    const tiltBoost = entry.hoverAmount * 0.14 + dragAmount * 0.28 + sympathy * 0.1;

    // Subtle axial banking during drag and camera orbit keeps the ceramic sphere grounded & sculptural.
    entry.sphereMesh.rotation.set(
      axialX + breath * 0.35 + entry.dragBankY * 0.55 + momentum.pitch * 0.35,
      axialY + (reducedMotionRef.current ? 0 : Math.sin(time * 0.28 + entry.motionPhase) * 0.055) + entry.dragBankX * 0.65 + momentum.yaw * 0.4,
      axialZ - entry.dragBankX * 0.28,
    );
    // Hairline orbital ring carries live gyroscopic precession from both camera rotation and node drag.
    entry.orbitGroup.rotation.set(
      orbitX + tiltBoost + breath + entry.dragBankY * 0.9 + momentum.pitch * 1.15,
      orbitY + entry.spin + momentum.yaw * 0.85,
      orbitZ - entry.dragBankX * 0.75,
    );
  }, [sympathyFor]);

  const applyNodeScale = useCallback((id: string) => {
    const entry = nodeObjects.current.get(id);
    if (!entry) return;
    const dragAmount = dragCue.current?.id === id ? Math.max(0, dragCue.current.amount) : 0;
    const sympathy = sympathyFor(id);
    const isFocus = id === focusIdRef.current;
    const focusBoost = isFocus ? 1.12 : 1;
    const hoverScale = 1 + 0.065 * entry.hoverAmount;
    const dragScale = 1 + 0.14 * dragAmount;
    const sympathyScale = 1 + 0.035 * sympathy;
    const radius = entry.baseRadius * entry.entranceScale * focusBoost * dragScale * hoverScale * sympathyScale;

    // Keep visualGroup at unit scale (1,1,1) and zero rotation so DragControls preserves exact 1:1 pointer translation on sphereMesh.
    entry.sphereMesh.scale.setScalar(radius);
    entry.hardwareGroup.scale.setScalar(radius);

    // Tactile orbital ring expansion & shadow lift during hover/drag.
    const ringExpand = 1 + 0.055 * entry.hoverAmount + 0.14 * dragAmount + 0.045 * sympathy;
    entry.orbitGroup.scale.setScalar(ringExpand);
    const haloSize = 2.32 + 0.16 * entry.hoverAmount + 0.42 * dragAmount;
    entry.haloSprite.scale.set(haloSize, haloSize, 1);
    entry.haloSprite.position.set(-0.06 - 0.05 * dragAmount, -0.1 - 0.08 * dragAmount, -0.44);

    poseNodeOrbit(entry, 0);
  }, [poseNodeOrbit, sympathyFor]);

  const createNode = useCallback((node: N) => {
    const group = new Group();
    const visualGroup = new Group();
    const hardwareGroup = new Group();

    const degreeBoost = Math.cbrt(Math.min(14, 1 + Math.max(0, node.degree)));
    const typeMultiplier = node.type === "folder" ? 1.06 : node.type === "tag" ? 0.94 : 1.0;
    const baseRadius = (10.6 + degreeBoost * 4.2) * typeMultiplier * densityScale;

    const seed = hashString(node.id);
    const seedB = (seed * 1.6180339) % 1;
    const axialEuler: [number, number, number] = [
      0.24 + (seed - 0.5) * 0.18,
      (seedB - 0.5) * 0.9,
      -0.16 + (seed - 0.5) * 0.2,
    ];

    const materialEntry = createNodeMaterials(node.type, surfaceTextures);

    // 1. Sculpted satin-porcelain sphere (sole raycast & DragControls hit target).
    const sphereMesh = new Mesh(sharedGeometries.sphere, materialEntry.sphereMaterial);
    sphereMesh.rotation.set(axialEuler[0], axialEuler[1], axialEuler[2]);
    visualGroup.add(sphereMesh);

    // 2. Soft grounding shadow halo.
    const haloSprite = new Sprite(materialEntry.haloMaterial);
    haloSprite.position.set(-0.06, -0.1, -0.44);
    haloSprite.scale.set(2.32, 2.32, 1);
    haloSprite.renderOrder = 0;
    haloSprite.raycast = noopRaycast;
    hardwareGroup.add(haloSprite);

    // 3. Hairline Fresnel optical rim.
    const rimMesh = new Mesh(sharedGeometries.rim, materialEntry.rimMaterial);
    rimMesh.scale.setScalar(1.024);
    rimMesh.renderOrder = 1;
    rimMesh.raycast = noopRaycast;
    hardwareGroup.add(rimMesh);

    // 4. Single minimalist inclined platinum-titanium orbital hairline + pearl satellite dot.
    const orbitGroup = new Group();
    const baseOrbitEuler: [number, number, number] = [
      0.92 + (seed - 0.5) * 0.26,
      0.28 + (seedB - 0.5) * 0.42,
      -0.32 + (seed - 0.5) * 0.24,
    ];
    orbitGroup.rotation.set(baseOrbitEuler[0], baseOrbitEuler[1], baseOrbitEuler[2]);

    const outerRingMesh = new Mesh(sharedGeometries.outerRing, materialEntry.ringMaterial);
    outerRingMesh.renderOrder = -1;
    outerRingMesh.raycast = noopRaycast;
    orbitGroup.add(outerRingMesh);

    const phaseAngle = seed * Math.PI * 2;
    const beadMesh = new Mesh(sharedGeometries.bead, materialEntry.beadMaterial);
    beadMesh.position.set(Math.cos(phaseAngle) * 1.24, Math.sin(phaseAngle) * 1.24, 0);
    beadMesh.renderOrder = -1;
    beadMesh.raycast = noopRaycast;
    orbitGroup.add(beadMesh);

    hardwareGroup.add(orbitGroup);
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
      orbitGroup,
      haloSprite,
      axialEuler,
      baseOrbitEuler,
      motionPhase: phaseAngle,
      spinSpeed: 0.075 + seedB * 0.048,
      spin: 0,
      hoverAmount: 0,
      entranceScale: 1,
      dragBankX: 0,
      dragBankY: 0,
      dragSpinBoost: 0,
      materialEntry,
      baseRadius,
    };
    nodeObjects.current.set(node.id, entry);
    syncNodeVisual(node.id);
    applyNodeScale(node.id);
    return group;
  }, [applyNodeScale, densityScale, fontSize, sharedGeometries, surfaceTextures, syncNodeVisual]);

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
      applyNodeScale(id);
    }
    for (const { edge, object } of linkObjects.current.values()) emphasizeLink(edge, object.material, highlightId);
  }, [applyNodeScale, data, focusId, highlightId, neighbourIds, syncNodeVisual]);

  // Subtle center-outward studio entrance animation when graph dataset loads (respects reducedMotion).
  useEffect(() => {
    entranceTween.current?.kill();
    const entries = Array.from(nodeObjects.current.values());
    if (!entries.length) return;
    if (reducedMotion || !visible) {
      for (const entry of entries) {
        entry.entranceScale = 1;
        applyNodeScale(entry.node.id);
      }
      return;
    }
    for (const entry of entries) {
      entry.entranceScale = 0.72;
      applyNodeScale(entry.node.id);
    }
    const sorted = entries.sort((a, b) => {
      const da = Math.hypot(a.node.x ?? 0, a.node.y ?? 0, a.node.z ?? 0);
      const db = Math.hypot(b.node.x ?? 0, b.node.y ?? 0, b.node.z ?? 0);
      return da - db;
    });
    entranceTween.current = gsap.to(sorted, {
      entranceScale: 1,
      duration: 0.46,
      ease: "back.out(1.35)",
      stagger: { amount: Math.min(0.26, sorted.length * 0.012), from: "start" },
      onUpdate: () => {
        for (const entry of sorted) applyNodeScale(entry.node.id);
      },
    });
    return () => { entranceTween.current?.kill(); };
  }, [applyNodeScale, data, reducedMotion, visible]);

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
        projection.set(node.x, node.y, node.z).project(camera);
        if (projection.z < -1 || projection.z > 1) continue;
        const sx = (projection.x + 1) * width / 2;
        const sy = (1 - projection.y) * height / 2;
        const entry = nodeObjects.current.get(node.id);
        const isFocus = node.id === focusId;
        const worldRadius = (entry?.baseRadius ?? 15) * (isFocus ? 1.15 : 1) * 1.14;
        const camDist = Math.max(25, camera.position.distanceTo(worldScratch.set(node.x, node.y, node.z)));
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
        const clearance = Math.round(Math.max(15, radius + 5));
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
    applyNodeScale(cue.id);
    syncNodeVisual(cue.id);
    for (const neighbourId of cue.neighbourIds) {
      applyNodeScale(neighbourId);
      syncNodeVisual(neighbourId);
    }
    for (const { edge, object } of cue.links) emphasizeLink(edge, object.material, emphasizedId.current, cue.amount);
  }, [applyNodeScale, syncNodeVisual]);

  const animateDrag = useCallback((cue: DragCue<E>, amount: number) => {
    dragTween.current?.kill();
    if (reducedMotion) {
      cue.amount = amount;
      paintDrag(cue);
      return;
    }
    dragTween.current = gsap.to(cue, {
      amount,
      duration: amount ? 0.22 : 0.56,
      ease: amount ? "back.out(1.6)" : "expo.out",
      onUpdate: () => paintDrag(cue),
    });
  }, [paintDrag, reducedMotion]);

  const tweenHover = useCallback((id: string, target: number) => {
    const entry = nodeObjects.current.get(id);
    if (!entry) return;
    entry.hoverTween?.kill();
    if (reducedMotion) {
      entry.hoverAmount = target;
      syncNodeVisual(id);
      applyNodeScale(id);
      return;
    }
    entry.hoverTween = gsap.to(entry, {
      hoverAmount: target,
      duration: target ? 0.22 : 0.34,
      ease: target ? "power2.out" : "power3.out",
      onUpdate: () => {
        syncNodeVisual(id);
        applyNodeScale(id);
      },
    });
  }, [applyNodeScale, reducedMotion, syncNodeVisual]);

  const handleNodeHover = useCallback((node: N | null) => {
    const nextId = node?.id;
    const prevId = hoveredIdRef.current;
    if (nextId === prevId) return;
    hoveredIdRef.current = nextId;
    if (prevId) tweenHover(prevId, 0);
    if (nextId) tweenHover(nextId, 1);
  }, [tweenHover]);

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
      const connected = new Set<string>();
      for (const { edge } of links) {
        const s = endpointId(edge.source);
        const t = endpointId(edge.target);
        if (s !== node.id) connected.add(s);
        if (t !== node.id) connected.add(t);
      }
      dragCue.current = {
        id: node.id,
        amount: 0,
        links,
        neighbourIds: Array.from(connected),
        lastX: nx,
        lastY: ny,
        lastZ: nz,
      };
      animateDrag(dragCue.current, 1);
    } else if (dragCue.current && !reducedMotionRef.current) {
      // Velocity-driven gyroscopic banking & spin momentum while dragging a sphere.
      const dx = nx - dragCue.current.lastX;
      const dy = ny - dragCue.current.lastY;
      const dz = nz - dragCue.current.lastZ;
      dragCue.current.lastX = nx;
      dragCue.current.lastY = ny;
      dragCue.current.lastZ = nz;

      const entry = nodeObjects.current.get(node.id);
      if (entry) {
        const clamp = (v: number, limit: number) => Math.max(-limit, Math.min(limit, v));
        entry.dragBankX = clamp(entry.dragBankX * 0.72 + dx * 0.032, 0.45);
        entry.dragBankY = clamp(entry.dragBankY * 0.72 - dy * 0.032, 0.45);
        const speed = Math.hypot(dx, dy, dz);
        entry.dragSpinBoost = Math.min(2.6, entry.dragSpinBoost * 0.8 + speed * 0.07);
      }
    }

    for (const { edge, object } of dragCue.current?.links ?? []) {
      if (positioned(edge.source) && positioned(edge.target)) positionLink(object, { start: edge.source, end: edge.target });
    }
    scheduleCaptionsRef.current();
  }, [animateDrag, paintDrag]);

  const releaseNode = useCallback(() => {
    draggingNode.current = false;
    if (dragCue.current) animateDrag(dragCue.current, 0);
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
        instance.d3ReheatSimulation();
      }
      const { position, center } = fitVolume(data.nodes, width, height, camera, !hasPerspective.current);
      transitionCamera(position, center, durationMs);
      hasPerspective.current = true;
    });
  }, [data.nodes, height, transitionCamera, visible, width]);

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
    renderer.toneMappingExposure = 1.09;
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
      entry.materialEntry.sphereMaterial.dispose();
      entry.materialEntry.ringMaterial.dispose();
      entry.materialEntry.beadMaterial.dispose();
      entry.materialEntry.rimMaterial.dispose();
      entry.materialEntry.haloMaterial.dispose();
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
    BufferGeometry.prototype.dispose.call(sharedGeometries.outerRing);
    BufferGeometry.prototype.dispose.call(sharedGeometries.bead);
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
    // Smooth studio inertia when full motion is active; instant stop under reduced motion.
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

    // Frame-rate independent damping normalization across 60Hz/120Hz displays.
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

  // Unified gyroscopic motion loop: couples camera orbit velocity + node drag momentum
  // to orbital ring precession, spin speed, and subtle porcelain breathing.
  useEffect(() => {
    if (!visible || reducedMotion) {
      sceneOrbitMomentum.current = { yaw: 0, pitch: 0, speed: 0 };
      return;
    }
    let frame = 0;
    let last = performance.now();
    let time = 0;
    let prevAzimuth: number | null = null;
    let prevPolar: number | null = null;
    const camOffset = new Vector3();

    const tick = (now: number) => {
      const delta = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
      last = now;
      time += delta;

      // Sample live camera orbit angular velocity so sphere rings respond gyroscopically when turning the graph.
      const instance = graph.current;
      const momentum = sceneOrbitMomentum.current;
      const decay = Math.exp(-delta * 6.2);
      if (instance) {
        const camera = instance.camera() as PerspectiveCamera | undefined;
        const controls = instance.controls() as ViewControls | undefined;
        if (camera && controls) {
          camOffset.copy(camera.position).sub(controls.target);
          const dist = Math.max(1, camOffset.length());
          const azimuth = Math.atan2(camOffset.x, camOffset.z);
          const polar = Math.acos(Math.max(-1, Math.min(1, camOffset.y / dist)));
          if (prevAzimuth !== null && prevPolar !== null) {
            let dAz = azimuth - prevAzimuth;
            if (dAz > Math.PI) dAz -= Math.PI * 2;
            if (dAz < -Math.PI) dAz += Math.PI * 2;
            const dPol = polar - prevPolar;
            const clamp = (v: number, lim: number) => Math.max(-lim, Math.min(lim, v));
            momentum.yaw = clamp(momentum.yaw * decay + dAz * 2.4, 0.36);
            momentum.pitch = clamp(momentum.pitch * decay + dPol * 2.4, 0.32);
            momentum.speed = Math.min(1.6, momentum.speed * decay + Math.hypot(dAz, dPol) * 7.5);
          }
          prevAzimuth = azimuth;
          prevPolar = polar;
        }
      } else {
        momentum.yaw *= decay;
        momentum.pitch *= decay;
        momentum.speed *= decay;
      }

      const bankDecay = Math.exp(-delta * 7.5);
      const boostDecay = Math.exp(-delta * 3.8);

      for (const entry of nodeObjects.current.values()) {
        const dragAmount = dragCue.current?.id === entry.node.id ? Math.max(0, dragCue.current.amount) : 0;
        const sympathy = sympathyFor(entry.node.id);

        if (!draggingNode.current || dragCue.current?.id !== entry.node.id) {
          entry.dragBankX *= bankDecay;
          entry.dragBankY *= bankDecay;
          entry.dragSpinBoost *= boostDecay;
        }

        const speedMultiplier =
          1 +
          entry.hoverAmount * 1.9 +
          dragAmount * 7.2 +
          entry.dragSpinBoost * 3.5 +
          sympathy * 2.6 +
          momentum.speed * 5.2;

        entry.spin += delta * entry.spinSpeed * speedMultiplier;
        poseNodeOrbit(entry, time);
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [poseNodeOrbit, reducedMotion, sympathyFor, visible]);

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
    onNodeClick={onNode}
    onLinkClick={onEdge}
    onBackgroundClick={onBackground}
  /><div className="graph-overlays"><div className="zoom-tools" aria-label="画布导航">
    <button className="icon-button" type="button" aria-label="缩小" title="缩小" onClick={() => zoomBy(1.28)}><Minus size={17} /></button>
    <button className="icon-button" type="button" aria-label="放大" title="放大" onClick={() => zoomBy(0.78)}><Plus size={17} /></button>
    <button className="icon-button" type="button" aria-label="适应窗口" title="适应窗口" onClick={handleFitView}><Maximize size={16} /></button>
    <button className="icon-button" type="button" aria-label="重置视角" title="重置视角" onClick={handleResetView}><Focus size={17} /></button>
  </div></div></>;
}
