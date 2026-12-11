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
type DragCue<E> = { id: string; amount: number; links: SceneLink<E>[] };
type SceneNodeEntry<N extends Node> = {
  node: N;
  group: Group;
  visualGroup: Group;
  sphereMesh: Mesh;
  hardwareGroup: Group;
  orbitGroup: Group;
  baseOrbitEuler: [number, number, number];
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
const orbitDamping = .075;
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

function distributeInBox(count: number, aspect: number): Point[] {
  if (count < 2) return count ? [{ x: 0, y: 0, z: 0 }] : [];

  const boxAspect = Math.max(.78, Math.min(2.25, Math.sqrt(aspect) * 1.28));
  const height = Math.max(272, 124 * Math.cbrt(count / boxAspect));
  const half: [number, number, number] = [height * boxAspect / 2, height / 2, height * .55];
  const points: Point[] = [];
  const separationSquared = (.66 * Math.cbrt(8 * half[0] * half[1] * half[2] / count)) ** 2;
  let seed = 0x9e3779b9;
  const jitter = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return .18 + (seed >>> 0) / 0x100000000 * .64;
  };

  // Split the actual volume, not the camera projection. The cut allocates equal
  // volume per node, even when the two child regions have different counts.
  function sample(low: number[], high: number[], size: number) {
    const span = high.map((value, axis) => value - low[axis]);
    if (size === 1) {
      // Keep the jitter, but retry inside the same cell if a neighbor is too close.
      // The bounded search runs only when the graph layout is created.
      let best = { x: 0, y: 0, z: 0 };
      let bestClearance = -1;
      for (let attempt = 0; attempt < 8; attempt++) {
        const [x, y, z] = span.map((extent, axis) => low[axis] + extent * jitter());
        let clearance = separationSquared;
        for (const point of points) {
          clearance = Math.min(clearance, (x - point.x) ** 2 + (y - point.y) ** 2 + (z - point.z) ** 2);
          if (clearance <= bestClearance) break;
        }
        if (clearance > bestClearance) {
          best = { x, y, z };
          bestClearance = clearance;
        }
        if (clearance >= separationSquared) break;
      }
      points.push(best);
      return;
    }
    const axis = span[0] >= span[1] && span[0] >= span[2] ? 0 : span[1] >= span[2] ? 1 : 2;
    const leftCount = Math.floor(size / 2);
    const cut = low[axis] + span[axis] * leftCount / size;
    const leftHigh = [...high];
    const rightLow = [...low];
    leftHigh[axis] = rightLow[axis] = cut;
    sample(low, leftHigh, leftCount);
    sample(rightLow, high, size - leftCount);
  }
  sample(half.map(value => -value), half, count);

  // Assign the first (initially focused) node to the sample nearest the center.
  const centerDistance = (point: Point) => (point.x / half[0]) ** 2 + (point.y / half[1]) ** 2 + (point.z / half[2]) ** 2;
  const centerIndex = points.reduce((closest, point, index) => centerDistance(point) < centerDistance(points[closest]) ? index : closest, 0);
  [points[0], points[centerIndex]] = [points[centerIndex], points[0]];
  return points;
}

function fitVolume(nodes: Point[], width: number, height: number, camera: PerspectiveCamera, initial: boolean) {
  ensureStudioLens(camera);
  const view = initial ? new Vector3(.30, .22, 1).normalize() : camera.getWorldDirection(new Vector3()).negate();
  const right = new Vector3().crossVectors(camera.up, view).normalize();
  const up = new Vector3().crossVectors(view, right);
  const bounds = new Box3();
  const relative = new Vector3();
  for (const point of nodes) bounds.expandByPoint(relative.set(point.x, point.y, point.z));
  const center = bounds.getCenter(new Vector3());
  const halfFov = Math.tan(camera.fov * Math.PI / 360);
  const horizontal = halfFov * Math.max(48, width - 2 * Math.min(74, width * .13)) / height;
  const vertical = halfFov * Math.max(48, height - 2 * Math.min(44, height * .13)) / height;
  const spherePad = 22;
  const fitDistance = () => nodes.reduce((distance, point) => {
    relative.set(point.x, point.y, point.z).sub(center);
    const required = Math.max((Math.abs(relative.dot(right)) + spherePad) / horizontal, (Math.abs(relative.dot(up)) + spherePad) / vertical);
    return Math.max(distance, required + relative.dot(view));
  }, 210);
  const initialDistance = fitDistance();
  const projected = new Box3();
  for (const point of nodes) {
    relative.set(point.x, point.y, point.z).sub(center);
    const depth = initialDistance - relative.dot(view);
    const x = relative.dot(right) / depth;
    const y = relative.dot(up) / depth;
    projected.expandByPoint(relative.set(x, y, 0));
  }
  // Center the projected nodes so the nearest layer does not bias the scene to one side.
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

  const font = `600 ${fontSize}px Inter, system-ui, "Microsoft YaHei", "PingFang SC", sans-serif`;
  context.font = font;
  const lines = captionLines(title, context, fontSize === 13 ? 178 : 130);
  const lineHeight = fontSize + 4;
  const width = Math.ceil(Math.max(0, ...lines.map(line => context.measureText(line).width))) + 20;
  const height = lines.length * lineHeight + 10;

  canvas.width = width * 2;
  canvas.height = height * 2;
  context.scale(2, 2);
  context.fillStyle = "rgba(233, 238, 245, 0.92)";
  context.beginPath();
  context.roundRect(1.5, 1.5, width - 3, height - 3, 7);
  context.fill();
  context.lineWidth = 1;
  context.strokeStyle = "rgba(255, 255, 255, 0.78)";
  context.stroke();

  context.fillStyle = "#313846";
  context.font = font;
  context.textAlign = "center";
  context.textBaseline = "middle";
  lines.forEach((line, index) => context.fillText(line, width / 2, 5 + (index + .5) * lineHeight));

  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  const sprite = new Sprite(new SpriteMaterial({
    map: texture, transparent: true, depthTest: false, depthWrite: false,
    toneMapped: false, sizeAttenuation: false,
  }));
  sprite.center.set(.5, 1 + defaultCaptionOffset / height);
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
  const style = { color: "#586478", opacity: edge.semantic ? .32 : .22, transparent: true, depthWrite: false };
  const material = edge.semantic
    ? new LineDashedMaterial({ ...style, dashSize: 3.5, gapSize: 3 })
    : new LineBasicMaterial(style);
  const object = new Line(geometry, material);
  object.frustumCulled = false;
  return object;
}

function emphasizeLink(edge: Edge, material: LineBasicMaterial, highlightId?: string, dragAmount = 0) {
  const incident = highlightId && (endpointId(edge.source) === highlightId || endpointId(edge.target) === highlightId);
  material.color.set(incident ? "#6d5dfc" : "#586478");
  material.opacity = incident ? .88 : highlightId ? .045 : edge.semantic ? .30 : .19;
  if (dragAmount > 0) {
    material.color.lerp(dragAccent, dragAmount * .66);
    material.opacity += Math.max(0, .70 - material.opacity) * dragAmount;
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
  focusIdRef.current = focusId;
  emphasizedId.current = highlightId;
  neighbourIdsRef.current = neighbourIds;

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
  const hasPerspective = useRef(false);
  const projection = useMemo(() => new Vector3(), []);
  const worldScratch = useMemo(() => new Vector3(), []);

  const sharedGeometries = useMemo(() => {
    const sphere = new SphereGeometry(1, 48, 36);
    const rim = new SphereGeometry(1, 40, 30);
    const outerRing = new TorusGeometry(1.19, 0.028, 14, 60);
    const collar = new TorusGeometry(1.026, 0.025, 12, 52);
    const bead = new SphereGeometry(0.074, 14, 10);
    // Prevent three-forcegraph's ThreeDigest.onRemoveObj from disposing shared unit geometries on partial updates.
    for (const geom of [sphere, rim, outerRing, collar, bead]) {
      geom.dispose = () => {};
    }
    return { sphere, rim, outerRing, collar, bead };
  }, []);
  const surfaceTextures = useMemo(() => createSurfaceTextures(), []);

  const densityScale = useMemo(() => {
    const count = nodes.length;
    if (count <= 12) return 1;
    if (count <= 28) return Math.max(0.74, Math.pow(12 / count, 0.26));
    return Math.max(0.48, Math.pow(12 / count, 0.32));
  }, [nodes.length]);

  const aspect = Math.round(Math.max(.5, Math.min(4, width / Math.max(1, height))) * 4) / 4;
  const positions = useMemo(() => distributeInBox(nodes.length, aspect), [nodes.length, aspect]);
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

  const syncNodeVisual = useCallback((id: string) => {
    const entry = nodeObjects.current.get(id);
    if (!entry) return;
    const currentFocusId = focusIdRef.current;
    const currentHighlightId = emphasizedId.current;
    const currentNeighbours = neighbourIdsRef.current;
    const isFocus = id === currentFocusId;
    const isNeighbour = Boolean(currentHighlightId && currentNeighbours.has(id));
    const isSubdued = Boolean(currentHighlightId && !isFocus && !isNeighbour);
    const isHovered = hoveredIdRef.current === id;
    const isDragged = dragCue.current?.id === id && dragCue.current.amount > 0;
    applyNodeMaterialState(entry.materialEntry, entry.node.type, {
      isFocus,
      isNeighbour,
      isSubdued,
      isHovered,
      isDragged,
    });
  }, []);

  const applyNodeScale = useCallback((id: string) => {
    const entry = nodeObjects.current.get(id);
    if (!entry) return;
    const dragAmount = dragCue.current?.id === id ? dragCue.current.amount : 0;
    const isHovered = hoveredIdRef.current === id;
    const isFocus = id === focusIdRef.current;
    const focusBoost = isFocus ? 1.15 : 1;
    const scaleFactor = focusBoost * (1 + 0.16 * dragAmount) * (isHovered && dragAmount === 0 ? 1.08 : 1);
    const radius = entry.baseRadius * scaleFactor;
    // Keep visualGroup at unit scale (1,1,1) and zero rotation so DragControls preserves exact 1:1 pointer translation on sphereMesh.
    entry.sphereMesh.scale.setScalar(radius);
    entry.hardwareGroup.scale.setScalar(radius);
    const [rx, ry, rz] = entry.baseOrbitEuler;
    const tiltBoost = (isHovered ? 0.14 : 0) + dragAmount * 0.22;
    entry.orbitGroup.rotation.set(rx + tiltBoost, ry + tiltBoost * 0.8, rz);
  }, []);

  const createNode = useCallback((node: N) => {
    const group = new Group();
    const visualGroup = new Group();
    const hardwareGroup = new Group();

    const degreeBoost = Math.cbrt(Math.min(14, 1 + Math.max(0, node.degree)));
    const typeMultiplier = node.type === "folder" ? 1.06 : node.type === "tag" ? 0.94 : 1.0;
    const baseRadius = (10.6 + degreeBoost * 4.2) * typeMultiplier * densityScale;

    const seed = hashString(node.id);
    const seedB = (seed * 1.6180339) % 1;
    const axialX = 0.26 + (seed - 0.5) * 0.22;
    const axialY = (seedB - 0.5) * 1.1;
    const axialZ = -0.18 + (seed - 0.5) * 0.24;

    const materialEntry = createNodeMaterials(node.type, surfaceTextures);

    // 1. Primary sculpted PBR sphere (sole raycast & DragControls hit target).
    const sphereMesh = new Mesh(sharedGeometries.sphere, materialEntry.sphereMaterial);
    sphereMesh.rotation.set(axialX, axialY, axialZ);
    visualGroup.add(sphereMesh);

    // 2. Soft directional ambient-occlusion / floating neumorphic drop-shadow aura.
    const haloSprite = new Sprite(materialEntry.haloMaterial);
    haloSprite.position.set(-0.12, -0.16, -0.46);
    haloSprite.scale.set(2.58, 2.58, 1);
    haloSprite.renderOrder = 0;
    haloSprite.raycast = noopRaycast;
    hardwareGroup.add(haloSprite);

    // 3. Dual-hemisphere optical glass Fresnel mantle & grazing shadow contour.
    const rimMesh = new Mesh(sharedGeometries.rim, materialEntry.rimMaterial);
    rimMesh.scale.setScalar(1.036);
    rimMesh.renderOrder = 1;
    rimMesh.raycast = noopRaycast;
    hardwareGroup.add(rimMesh);

    // 4. Flush machined equatorial bezel collar seated along the sphere's sculpted equator.
    const collarAnchor = new Group();
    collarAnchor.rotation.set(axialX, axialY, axialZ);
    const collarMesh = new Mesh(sharedGeometries.collar, materialEntry.ringMaterial);
    collarMesh.rotation.x = Math.PI / 2;
    collarMesh.raycast = noopRaycast;
    collarAnchor.add(collarMesh);

    if (node.type === "tag") {
      // Polar jewel cap studs for tag orbs.
      for (const sign of [-1, 1]) {
        const polarStud = new Mesh(sharedGeometries.bead, materialEntry.ringMaterial);
        polarStud.position.set(0, sign * 1.015, 0);
        polarStud.scale.setScalar(0.86);
        polarStud.raycast = noopRaycast;
        collarAnchor.add(polarStud);
      }
    } else if (node.type === "entity") {
      // Orthogonal meridian gimbal band for entity orbs.
      const meridianMesh = new Mesh(sharedGeometries.collar, materialEntry.ringMaterial);
      meridianMesh.rotation.y = Math.PI / 2;
      meridianMesh.raycast = noopRaycast;
      collarAnchor.add(meridianMesh);
    }
    hardwareGroup.add(collarAnchor);

    // 5. Inclined 3D gyroscopic orbital ring with twin satellite micro-spheres.
    const orbitGroup = new Group();
    const baseOrbitEuler: [number, number, number] = [
      0.92 + (seed - 0.5) * 0.34,
      0.28 + (seedB - 0.5) * 0.52,
      -0.36 + (seed - 0.5) * 0.32,
    ];
    orbitGroup.rotation.set(baseOrbitEuler[0], baseOrbitEuler[1], baseOrbitEuler[2]);

    const outerRingMesh = new Mesh(sharedGeometries.outerRing, materialEntry.ringMaterial);
    outerRingMesh.raycast = noopRaycast;
    orbitGroup.add(outerRingMesh);

    const phaseAngle = seed * Math.PI * 2;
    for (const offsetAngle of [0, Math.PI]) {
      const theta = phaseAngle + offsetAngle;
      const beadMesh = new Mesh(sharedGeometries.bead, materialEntry.ringMaterial);
      beadMesh.position.set(Math.cos(theta) * 1.19, Math.sin(theta) * 1.19, 0);
      beadMesh.raycast = noopRaycast;
      orbitGroup.add(beadMesh);
    }

    if (node.type === "folder") {
      // Secondary crossed structural gimbal arc for folder hubs.
      const crossRing = new Mesh(sharedGeometries.outerRing, materialEntry.ringMaterial);
      crossRing.scale.setScalar(0.955);
      crossRing.rotation.set(Math.PI / 2.4, 0.42, 0);
      crossRing.raycast = noopRaycast;
      orbitGroup.add(crossRing);
    }

    hardwareGroup.add(orbitGroup);
    visualGroup.add(hardwareGroup);

    const caption = makeCaption(node.title, fontSize);
    captions.current.set(node.id, caption);

    group.add(visualGroup);
    group.add(caption.sprite);

    nodeObjects.current.set(node.id, {
      node,
      group,
      visualGroup,
      sphereMesh,
      hardwareGroup,
      orbitGroup,
      baseOrbitEuler,
      materialEntry,
      baseRadius,
    });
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
    for (const id of nodeObjects.current.keys()) if (!active.has(id)) nodeObjects.current.delete(id);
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
        }) || (!dense || node.id === focusId ? below : undefined);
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
    for (const { edge, object } of cue.links) emphasizeLink(edge, object.material, emphasizedId.current, cue.amount);
  }, [applyNodeScale, syncNodeVisual]);

  const animateDrag = useCallback((cue: DragCue<E>, amount: number) => {
    dragTween.current?.kill();
    if (reducedMotion) {
      cue.amount = amount;
      paintDrag(cue);
      return;
    }
    dragTween.current = gsap.to(cue, { amount, duration: amount ? .16 : .22, ease: "power2.out", onUpdate: () => paintDrag(cue) });
  }, [paintDrag, reducedMotion]);

  const handleNodeHover = useCallback((node: N | null) => {
    const nextId = node?.id;
    const prevId = hoveredIdRef.current;
    if (nextId === prevId) return;
    hoveredIdRef.current = nextId;
    if (prevId) {
      syncNodeVisual(prevId);
      applyNodeScale(prevId);
    }
    if (nextId) {
      syncNodeVisual(nextId);
      applyNodeScale(nextId);
    }
  }, [applyNodeScale, syncNodeVisual]);

  const dragNode = useCallback((node: N) => {
    if (!draggingNode.current) {
      draggingNode.current = true;
      if (dragCue.current) {
        dragTween.current?.kill();
        dragCue.current.amount = 0;
        paintDrag(dragCue.current);
      }
      const links = Array.from(linkObjects.current.values()).filter(({ edge }) => endpointId(edge.source) === node.id || endpointId(edge.target) === node.id);
      dragCue.current = { id: node.id, amount: 0, links };
      animateDrag(dragCue.current, 1);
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
      // Framing changes the camera only, so drag, zoom and orbit don't re-layout the volume.
      const { position, center } = fitVolume(data.nodes, width, height, camera, !hasPerspective.current);
      transitionCamera(position, center, durationMs);
      hasPerspective.current = true;
    });
  }, [data.nodes, height, transitionCamera, visible, width]);

  const fit = useCallback(() => {
    fitWithDuration(0);
  }, [fitWithDuration]);

  const handleFitView = useCallback(() => {
    fitWithDuration(reducedMotion ? 0 : 200);
  }, [fitWithDuration, reducedMotion]);

  const handleResetView = useCallback(() => {
    const instance = graph.current;
    if (!instance || !visible || width <= 0 || height <= 0) return;
    hasPerspective.current = false;
    fitWithDuration(reducedMotion ? 0 : 200, true);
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
    transitionCamera(target.clone().add(offset), target, reducedMotion ? 0 : 200);
  }, [reducedMotion, transitionCamera, visible]);

  useEffect(() => {
    const instance = graph.current;
    if (!instance) return;
    const renderer = instance.renderer();
    const scene = instance.scene();
    const camera = instance.camera() as PerspectiveCamera;
    ensureStudioLens(camera);

    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;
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
    for (const entry of nodeObjects.current.values()) {
      entry.materialEntry.sphereMaterial.dispose();
      entry.materialEntry.ringMaterial.dispose();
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
    BufferGeometry.prototype.dispose.call(sharedGeometries.collar);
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
    // 轻量惯性让松手后的旋转自然收束；减少动态效果时保持即时停止。
    controls.enableDamping = !reducedMotion;
    controls.dampingFactor = orbitDamping;
    controls.zoomToCursor = true;
    controls.rotateSpeed = .88;
    controls.zoomSpeed = 1.05;
    controls.panSpeed = .85;
    controls.minDistance = minZoomDistance;
    controls.maxDistance = maxZoomDistance;
    controls.minPolarAngle = .12;
    controls.maxPolarAngle = Math.PI - .12;

    // OrbitControls 按帧衰减，刷新率越高惯性越短。这里按实际帧间隔归一化到 60fps，
    // 让 60、120Hz 和低帧率设备上的收束时长保持一致。
    let last = performance.now();
    let frame = 0;
    const syncDamping = () => {
      const now = performance.now();
      const frames = Math.min(6, Math.max(.2, (now - last) / (1000 / 60)));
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
    backgroundColor="#e0e5ec"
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
