import {
  CanvasTexture, Color, DataTexture, DirectionalLight, DoubleSide, FrontSide, HemisphereLight,
  type Light, LinearFilter, LinearMipmapLinearFilter, Mesh, MeshBasicMaterial, MeshPhysicalMaterial,
  NoColorSpace, PlaneGeometry, PMREMGenerator, RepeatWrapping, RGBAFormat, Scene, ShaderMaterial,
  SpriteMaterial, SRGBColorSpace, type Texture, UnsignedByteType, Vector2, Vector3,
  type WebGLCubeRenderTarget, type WebGLRenderer,
} from "three";

export type SurfaceTextures = {
  normalMap: Texture;
  roughnessMap: Texture;
  haloMap: Texture;
  dispose: () => void;
};

export type NodeMaterialEntry = {
  sphereMaterial: MeshPhysicalMaterial;
  ringMaterial: MeshPhysicalMaterial;
  beadMaterial: MeshPhysicalMaterial;
  rimMaterial: ShaderMaterial;
  haloMaterial: SpriteMaterial;
};

export type NodeVisualState = {
  isFocus: boolean;
  isNeighbour: boolean;
  isSubdued: boolean;
  hoverAmount: number;
  dragAmount: number;
  sympathyAmount: number;
};

type RestStyle = {
  color: string;
  ringColor: string;
  beadColor: string;
  rimColor: string;
  sheenColor: string;
  roughness: number;
  metalness: number;
  clearcoat: number;
  clearcoatRoughness: number;
  iridescence: number;
  sheen: number;
};

const REST_STYLES: Record<string, RestStyle> = {
  note: {
    color: "#5b6e86",
    ringColor: "#dbe3ee",
    beadColor: "#f3f7fd",
    rimColor: "#eef5ff",
    sheenColor: "#b4c4d9",
    roughness: 0.28,
    metalness: 0.08,
    clearcoat: 0.84,
    clearcoatRoughness: 0.13,
    iridescence: 0.1,
    sheen: 0.22,
  },
  tag: {
    color: "#4d7b76",
    ringColor: "#d8e8e3",
    beadColor: "#f0faf6",
    rimColor: "#e9fcf6",
    sheenColor: "#a8d3c9",
    roughness: 0.29,
    metalness: 0.07,
    clearcoat: 0.82,
    clearcoatRoughness: 0.14,
    iridescence: 0.12,
    sheen: 0.22,
  },
  folder: {
    color: "#877561",
    ringColor: "#eae0d1",
    beadColor: "#fbf6ee",
    rimColor: "#fff4e6",
    sheenColor: "#d6c4ab",
    roughness: 0.31,
    metalness: 0.11,
    clearcoat: 0.8,
    clearcoatRoughness: 0.15,
    iridescence: 0.08,
    sheen: 0.24,
  },
  entity: {
    color: "#475365",
    ringColor: "#dfe6f1",
    beadColor: "#f3f7fe",
    rimColor: "#eff4ff",
    sheenColor: "#aebbd0",
    roughness: 0.26,
    metalness: 0.12,
    clearcoat: 0.88,
    clearcoatRoughness: 0.12,
    iridescence: 0.12,
    sheen: 0.2,
  },
};

const FRESNEL_VERTEX = `
varying vec3 vViewNormal;
varying vec3 vViewPosition;
varying vec3 vWorldNormal;

void main() {
  vViewNormal = normalize(normalMatrix * normal);
  vWorldNormal = normalize(mat3(modelMatrix) * normal);
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  vViewPosition = -mvPosition.xyz;
  gl_Position = projectionMatrix * mvPosition;
}
`;

const FRESNEL_FRAGMENT = `
uniform vec3 uRimColor;
uniform vec3 uContourColor;
uniform float uRimOpacity;
uniform float uContourOpacity;
uniform float uGlintOpacity;
uniform float uPower;
uniform vec3 uKeyDir;

varying vec3 vViewNormal;
varying vec3 vViewPosition;
varying vec3 vWorldNormal;

void main() {
  if (uRimOpacity <= 0.001 && uContourOpacity <= 0.001 && uGlintOpacity <= 0.001) discard;
  vec3 N = normalize(vViewNormal);
  vec3 V = normalize(vViewPosition);
  vec3 W = normalize(vWorldNormal);

  float ndotv = clamp(abs(dot(N, V)), 0.0, 1.0);
  float edge = 1.0 - ndotv;
  float fresnel = pow(edge, uPower);
  float outerRim = pow(edge, 4.1);

  float keyAlign = dot(W, normalize(uKeyDir));
  float keyMask = smoothstep(-0.05, 0.88, keyAlign);
  float shadowMask = smoothstep(0.32, -0.78, keyAlign);
  float backRimMask = smoothstep(0.45, -0.62, keyAlign) * 0.62 + 0.38;

  float rimTerm = fresnel * backRimMask * uRimOpacity;
  float glintTerm = outerRim * keyMask * uGlintOpacity;
  float contourTerm = outerRim * shadowMask * uContourOpacity;

  float alpha = clamp(rimTerm + glintTerm + contourTerm, 0.0, 0.9);
  if (alpha <= 0.002) discard;

  vec3 accum = uRimColor * rimTerm + vec3(1.0) * glintTerm + uContourColor * contourTerm;
  vec3 finalColor = accum / max(0.001, rimTerm + glintTerm + contourTerm);
  gl_FragColor = vec4(finalColor, alpha);
}
`;

function nextRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
}

function sampleGrid(grid: Float32Array, cols: number, rows: number, u: number, v: number): number {
  const gx = ((u % 1) + 1) % 1 * cols;
  const gy = Math.max(0, Math.min(rows - 0.001, v * rows));
  const x0 = Math.floor(gx) % cols;
  const x1 = (x0 + 1) % cols;
  const y0 = Math.floor(gy);
  const y1 = Math.min(rows - 1, y0 + 1);
  const fx = gx - Math.floor(gx);
  const fy = gy - Math.floor(gy);
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const v00 = grid[y0 * cols + x0];
  const v10 = grid[y0 * cols + x1];
  const v01 = grid[y1 * cols + x0];
  const v11 = grid[y1 * cols + x1];
  const top = v00 + (v10 - v00) * sx;
  const bottom = v01 + (v11 - v01) * sx;
  return top + (bottom - top) * sy;
}

function buildSculptedMaps(width: number, height: number): { normalMap: Texture; roughnessMap: Texture } {
  const rand = nextRandom(0x6c8fa3);
  const coarseCols = 16;
  const coarseRows = 8;
  const midCols = 40;
  const midRows = 20;
  const fineCols = 88;
  const fineRows = 44;

  const coarse = new Float32Array(coarseCols * coarseRows);
  const mid = new Float32Array(midCols * midRows);
  const fine = new Float32Array(fineCols * fineRows);
  for (let i = 0; i < coarse.length; i++) coarse[i] = rand();
  for (let i = 0; i < mid.length; i++) mid[i] = rand();
  for (let i = 0; i < fine.length; i++) fine[i] = rand();

  const heights = new Float32Array(width * height);
  const roughBytes = new Uint8Array(width * height * 4);

  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    const poleTaper = Math.pow(Math.sin(Math.PI * v), 0.85);

    // Whisper-thin machined equator parting line — catches studio highlight
    // softly like high-grade anodized ceramic hardware.
    const eqDist = Math.abs(v - 0.5);
    const eqSeam = Math.exp(-Math.pow(eqDist / 0.0038, 2)) * -0.15;

    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const nCoarse = sampleGrid(coarse, coarseCols, coarseRows, u, v) - 0.5;
      const nMid = sampleGrid(mid, midCols, midRows, u, v) - 0.5;
      const nFine = sampleGrid(fine, fineCols, fineRows, u, v) - 0.5;

      const porcelainGrain = (nCoarse * 0.42 + nMid * 0.36 + nFine * 0.22) * poleTaper;
      heights[y * width + x] = porcelainGrain * 0.36 + eqSeam * poleTaper;

      const roughVal = 0.92 + (nCoarse * 0.045 + nMid * 0.035 + nFine * 0.025) * poleTaper - Math.abs(eqSeam) * 0.16;
      const byte = Math.max(164, Math.min(255, Math.round(roughVal * 255)));
      const offset = (y * width + x) * 4;
      roughBytes[offset] = byte;
      roughBytes[offset + 1] = byte;
      roughBytes[offset + 2] = byte;
      roughBytes[offset + 3] = 255;
    }
  }

  const normalBytes = new Uint8Array(width * height * 4);
  const strength = 0.95;
  for (let y = 0; y < height; y++) {
    const yUp = Math.max(0, y - 1);
    const yDown = Math.min(height - 1, y + 1);
    for (let x = 0; x < width; x++) {
      const xLeft = (x - 1 + width) % width;
      const xRight = (x + 1) % width;
      const dX = (heights[y * width + xRight] - heights[y * width + xLeft]) * strength;
      const dY = (heights[yDown * width + x] - heights[yUp * width + x]) * strength * 0.65;
      const invLen = 1 / Math.hypot(dX, dY, 1);
      const nx = -dX * invLen;
      const ny = -dY * invLen;
      const nz = invLen;
      const offset = (y * width + x) * 4;
      normalBytes[offset] = Math.round((nx * 0.5 + 0.5) * 255);
      normalBytes[offset + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      normalBytes[offset + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      normalBytes[offset + 3] = 255;
    }
  }

  const configureDataTexture = (bytes: Uint8Array) => {
    const tex = new DataTexture(bytes, width, height, RGBAFormat, UnsignedByteType);
    tex.colorSpace = NoColorSpace;
    tex.wrapS = RepeatWrapping;
    tex.wrapT = RepeatWrapping;
    tex.generateMipmaps = true;
    tex.minFilter = LinearMipmapLinearFilter;
    tex.magFilter = LinearFilter;
    tex.needsUpdate = true;
    return tex;
  };

  return {
    normalMap: configureDataTexture(normalBytes),
    roughnessMap: configureDataTexture(roughBytes),
  };
}

function createHaloTexture(size: number): Texture {
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      const cx = size * 0.45;
      const cy = size * 0.56;
      const grad = ctx.createRadialGradient(cx, cy, size * 0.06, size * 0.5, size * 0.5, size * 0.49);
      grad.addColorStop(0.0, "rgba(56, 68, 92, 0.28)");
      grad.addColorStop(0.32, "rgba(74, 88, 112, 0.16)");
      grad.addColorStop(0.64, "rgba(104, 118, 142, 0.05)");
      grad.addColorStop(1.0, "rgba(134, 148, 172, 0.0)");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, size, size);
      const tex = new CanvasTexture(canvas);
      tex.colorSpace = SRGBColorSpace;
      tex.needsUpdate = true;
      return tex;
    }
  }

  const bytes = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x / size - 0.45) * 2;
      const dy = (y / size - 0.56) * 2;
      const r = Math.min(1, Math.hypot(dx, dy));
      const alpha = Math.pow(1 - r, 2.3) * 0.28;
      const offset = (y * size + x) * 4;
      bytes[offset] = 62;
      bytes[offset + 1] = 74;
      bytes[offset + 2] = 98;
      bytes[offset + 3] = Math.round(alpha * 255);
    }
  }
  const fallback = new DataTexture(bytes, size, size, RGBAFormat, UnsignedByteType);
  fallback.colorSpace = SRGBColorSpace;
  fallback.needsUpdate = true;
  return fallback;
}

function createSoftboxTexture(size = 128): Texture | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const half = size * 0.5;
  const grad = ctx.createRadialGradient(half, half, size * 0.05, half, half, half);
  grad.addColorStop(0.0, "rgba(255, 255, 255, 1.0)");
  grad.addColorStop(0.45, "rgba(255, 255, 255, 0.85)");
  grad.addColorStop(0.75, "rgba(255, 255, 255, 0.24)");
  grad.addColorStop(1.0, "rgba(255, 255, 255, 0.0)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const tex = new CanvasTexture(canvas);
  tex.colorSpace = SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

export function createSurfaceTextures(): SurfaceTextures {
  const { normalMap, roughnessMap } = buildSculptedMaps(384, 192);
  const haloMap = createHaloTexture(128);
  const disposeNormal = normalMap.dispose.bind(normalMap);
  const disposeRoughness = roughnessMap.dispose.bind(roughnessMap);
  const disposeHalo = haloMap.dispose.bind(haloMap);
  // Guard shared textures from three-forcegraph's partial-update materialDispose.
  normalMap.dispose = () => {};
  roughnessMap.dispose = () => {};
  haloMap.dispose = () => {};

  return {
    normalMap,
    roughnessMap,
    haloMap,
    dispose: () => {
      disposeNormal();
      disposeRoughness();
      disposeHalo();
    },
  };
}

export function createStudioEnvironment(renderer: WebGLRenderer): WebGLCubeRenderTarget {
  const studioScene = new Scene();
  studioScene.background = new Color("#8492aa");

  const softboxMap = createSoftboxTexture(128);
  const disposableGeometries: PlaneGeometry[] = [];
  const disposableMaterials: MeshBasicMaterial[] = [];

  const addPanel = (
    w: number,
    h: number,
    color: Color,
    position: [number, number, number],
    feathered = false,
  ) => {
    const geometry = new PlaneGeometry(w, h);
    const material = new MeshBasicMaterial({
      color,
      map: feathered && softboxMap ? softboxMap : null,
      transparent: feathered && Boolean(softboxMap),
      side: DoubleSide,
      toneMapped: false,
      depthWrite: !feathered,
    });
    const mesh = new Mesh(geometry, material);
    mesh.position.set(position[0], position[1], position[2]);
    mesh.lookAt(0, 0, 0);
    studioScene.add(mesh);
    disposableGeometries.push(geometry);
    disposableMaterials.push(material);
  };

  // Feathered HDR photographic softboxes create liquid curved crescent highlights
  // on clearcoat porcelain orbs rather than harsh rectangular reflections.
  addPanel(20, 16, new Color().setRGB(3.1, 3.15, 3.3), [9, 13, 11], true);
  addPanel(24, 13, new Color().setRGB(2.25, 2.35, 2.55), [-2, 16, 4], true);
  // Cool sculptural side strip-light and subtle violet architectural back-kicker.
  addPanel(16, 18, new Color().setRGB(1.55, 1.75, 2.25), [-15, 5, 8], true);
  addPanel(18, 13, new Color().setRGB(1.5, 1.42, 2.05), [-9, 10, -14], true);
  // Deep negative-fill studio absorber flags for crisp 3D volume contrast.
  addPanel(20, 15, new Color("#1a2231"), [-13, -9, -6], false);
  addPanel(20, 14, new Color("#222c3f"), [14, -8, -8], false);
  addPanel(30, 30, new Color("#364155"), [0, -16, 0], false);

  const pmrem = new PMREMGenerator(renderer);
  const envRT = pmrem.fromScene(studioScene, 0.032);

  for (const geometry of disposableGeometries) geometry.dispose();
  for (const material of disposableMaterials) material.dispose();
  softboxMap?.dispose();
  pmrem.dispose();

  return envRT;
}

export function createStudioLights(): Light[] {
  const hemi = new HemisphereLight(0xf8faff, 0x293245, 0.68);

  const key = new DirectionalLight(0xffffff, 3.05);
  key.position.set(175, 245, 195);

  const fill = new DirectionalLight(0xc6daff, 0.56);
  fill.position.set(-185, -85, 110);

  const rim = new DirectionalLight(0xede7ff, 2.2);
  rim.position.set(-125, 155, -215);

  return [hemi, key, fill, rim];
}

export function createNodeMaterials(nodeType: string, textures: SurfaceTextures): NodeMaterialEntry {
  const rest = REST_STYLES[nodeType] ?? REST_STYLES.tag;
  const sphereMaterial = new MeshPhysicalMaterial({
    color: rest.color,
    roughness: rest.roughness,
    metalness: rest.metalness,
    clearcoat: rest.clearcoat,
    clearcoatRoughness: rest.clearcoatRoughness,
    ior: 1.52,
    reflectivity: 0.72,
    iridescence: rest.iridescence,
    iridescenceIOR: 1.32,
    iridescenceThicknessRange: [130, 360],
    sheen: rest.sheen,
    sheenRoughness: 0.42,
    sheenColor: new Color(rest.sheenColor),
    normalMap: textures.normalMap,
    normalScale: new Vector2(0.18, 0.18),
    roughnessMap: textures.roughnessMap,
    envMapIntensity: 1.06,
  });

  // Translucent brushed platinum/titanium hairline ring: keeps depthWrite off so
  // the orb stays cleanly legible in front while the orbital arc halos behind.
  const ringMaterial = new MeshPhysicalMaterial({
    color: rest.ringColor,
    roughness: 0.24,
    metalness: 0.92,
    clearcoat: 0.72,
    clearcoatRoughness: 0.14,
    reflectivity: 0.78,
    envMapIntensity: 1.18,
    transparent: true,
    opacity: 0.52,
    depthWrite: false,
  });

  // Luminous pearl-metal satellite index dot on the orbital hairline.
  const beadMaterial = new MeshPhysicalMaterial({
    color: rest.beadColor,
    roughness: 0.18,
    metalness: 0.75,
    clearcoat: 0.9,
    clearcoatRoughness: 0.08,
    envMapIntensity: 1.25,
    transparent: true,
    opacity: 0.82,
    depthWrite: false,
  });

  const rimMaterial = new ShaderMaterial({
    uniforms: {
      uRimColor: { value: new Color(rest.rimColor) },
      uContourColor: { value: new Color("#222a38") },
      uRimOpacity: { value: 0.22 },
      uContourOpacity: { value: 0.16 },
      uGlintOpacity: { value: 0.2 },
      uPower: { value: 3.25 },
      uKeyDir: { value: new Vector3(175, 245, 195).normalize() },
    },
    vertexShader: FRESNEL_VERTEX,
    fragmentShader: FRESNEL_FRAGMENT,
    transparent: true,
    depthWrite: false,
    side: FrontSide,
  });

  const haloMaterial = new SpriteMaterial({
    map: textures.haloMap,
    color: new Color("#5a667c"),
    transparent: true,
    opacity: 0.34,
    depthWrite: false,
    depthTest: true,
    toneMapped: false,
  });

  return { sphereMaterial, ringMaterial, beadMaterial, rimMaterial, haloMaterial };
}

export function applyNodeMaterialState(
  entry: NodeMaterialEntry,
  nodeType: string,
  state: NodeVisualState,
) {
  const { sphereMaterial, ringMaterial, beadMaterial, rimMaterial, haloMaterial } = entry;
  const hover = Math.max(0, Math.min(1, state.hoverAmount));
  const drag = Math.max(0, Math.min(1, state.dragAmount));
  const sympathy = Math.max(0, Math.min(1, state.sympathyAmount));
  const active = Math.max(hover, drag);

  if (state.isFocus) {
    // Preserve deep blue-violet hue (#5b47f5) so E2E strict focus-sphere mask isolates it cleanly.
    sphereMaterial.color.set("#5b47f5");
    sphereMaterial.emissive.set("#3c28b0");
    sphereMaterial.emissiveIntensity = 0.26 + active * 0.14 + sympathy * 0.06;
    sphereMaterial.roughness = 0.18;
    sphereMaterial.metalness = 0.14;
    sphereMaterial.clearcoat = 1.0;
    sphereMaterial.clearcoatRoughness = 0.05;
    sphereMaterial.iridescence = 0.2;
    sphereMaterial.sheen = 0.36;
    sphereMaterial.sheenColor.set("#b2a6ff");
    sphereMaterial.envMapIntensity = 1.26 + drag * 0.14;

    ringMaterial.color.set("#e4e0ff");
    ringMaterial.emissive.set("#5845e0");
    ringMaterial.emissiveIntensity = 0.2 + hover * 0.12 + drag * 0.26;
    ringMaterial.opacity = 0.88 + active * 0.12;
    ringMaterial.roughness = 0.2;
    ringMaterial.metalness = 0.92;
    ringMaterial.envMapIntensity = 1.24;

    beadMaterial.color.set("#ffffff");
    beadMaterial.emissive.set("#7a6cff");
    beadMaterial.emissiveIntensity = 0.32 + active * 0.36;
    beadMaterial.opacity = 0.96;

    rimMaterial.uniforms.uRimColor.value.set("#b2a8ff");
    rimMaterial.uniforms.uContourColor.value.set("#22185c");
    rimMaterial.uniforms.uRimOpacity.value = 0.48 + active * 0.18;
    rimMaterial.uniforms.uContourOpacity.value = 0.34;
    rimMaterial.uniforms.uGlintOpacity.value = 0.36 + active * 0.14;

    haloMaterial.color.set("#4c567a");
    haloMaterial.opacity = 0.64 + hover * 0.1 + drag * 0.16;
    return;
  }

  if (state.isNeighbour) {
    // Keep B/R < 1.45 (#a39ae8 -> R=163, G=154, B=232) so focus mask isolates focus cleanly.
    sphereMaterial.color.set("#a39ae8");
    sphereMaterial.emissive.set("#5b51a6");
    sphereMaterial.emissiveIntensity = 0.08 + active * 0.1 + sympathy * 0.08;
    sphereMaterial.roughness = 0.25;
    sphereMaterial.metalness = 0.1;
    sphereMaterial.clearcoat = 0.88;
    sphereMaterial.clearcoatRoughness = 0.12;
    sphereMaterial.iridescence = 0.16;
    sphereMaterial.sheen = 0.26;
    sphereMaterial.sheenColor.set("#d4cfff");
    sphereMaterial.envMapIntensity = 1.04 + active * 0.08;

    ringMaterial.color.set("#e5e2ff");
    ringMaterial.emissive.set("#6258b2");
    ringMaterial.emissiveIntensity = 0.1 + active * 0.16 + sympathy * 0.18;
    ringMaterial.opacity = 0.72 + active * 0.2 + sympathy * 0.16;
    ringMaterial.roughness = 0.24;
    ringMaterial.metalness = 0.9;
    ringMaterial.envMapIntensity = 1.18;

    beadMaterial.color.set("#f7f5ff");
    beadMaterial.emissive.set("#7b70cf");
    beadMaterial.emissiveIntensity = 0.18 + active * 0.24 + sympathy * 0.22;
    beadMaterial.opacity = 0.92;

    rimMaterial.uniforms.uRimColor.value.set("#d8d3ff");
    rimMaterial.uniforms.uContourColor.value.set("#2b284d");
    rimMaterial.uniforms.uRimOpacity.value = 0.32 + active * 0.16 + sympathy * 0.14;
    rimMaterial.uniforms.uContourOpacity.value = 0.22;
    rimMaterial.uniforms.uGlintOpacity.value = 0.28 + active * 0.08;

    haloMaterial.color.set("#58627d");
    haloMaterial.opacity = 0.48 + active * 0.12 + sympathy * 0.08;
    return;
  }

  if (state.isSubdued) {
    sphereMaterial.color.set("#c5cbd6");
    sphereMaterial.emissive.set("#000000");
    sphereMaterial.emissiveIntensity = active * 0.05;
    sphereMaterial.roughness = 0.54 - active * 0.12;
    sphereMaterial.metalness = 0.04;
    sphereMaterial.clearcoat = 0.24 + active * 0.32;
    sphereMaterial.clearcoatRoughness = 0.28;
    sphereMaterial.iridescence = 0.03;
    sphereMaterial.sheen = 0.08;
    sphereMaterial.envMapIntensity = 0.55 + active * 0.18;

    ringMaterial.color.set("#d2d8e2");
    ringMaterial.emissive.set("#000000");
    ringMaterial.emissiveIntensity = 0;
    ringMaterial.opacity = 0.16 + active * 0.28;
    ringMaterial.roughness = 0.42;
    ringMaterial.metalness = 0.45;
    ringMaterial.envMapIntensity = 0.64;

    beadMaterial.color.set("#dde3ec");
    beadMaterial.emissive.set("#000000");
    beadMaterial.emissiveIntensity = 0;
    beadMaterial.opacity = 0.24 + active * 0.38;

    rimMaterial.uniforms.uRimColor.value.set("#e5ebf5");
    rimMaterial.uniforms.uContourColor.value.set("#5c6678");
    rimMaterial.uniforms.uRimOpacity.value = 0.08 + active * 0.14;
    rimMaterial.uniforms.uContourOpacity.value = 0.09;
    rimMaterial.uniforms.uGlintOpacity.value = 0.08 + active * 0.08;

    haloMaterial.color.set("#7c8799");
    haloMaterial.opacity = 0.15 + active * 0.16;
    return;
  }

  const rest = REST_STYLES[nodeType] ?? REST_STYLES.tag;
  sphereMaterial.color.set(rest.color);
  sphereMaterial.emissive.set(drag > 0.05 || sympathy > 0.05 ? "#4a4388" : active > 0.05 ? "#38465d" : "#0d121b");
  sphereMaterial.emissiveIntensity = 0.03 + hover * 0.09 + drag * 0.18 + sympathy * 0.1;
  sphereMaterial.roughness = rest.roughness - active * 0.05;
  sphereMaterial.metalness = rest.metalness;
  sphereMaterial.clearcoat = Math.min(1, rest.clearcoat + active * 0.14);
  sphereMaterial.clearcoatRoughness = Math.max(0.06, rest.clearcoatRoughness - active * 0.05);
  sphereMaterial.iridescence = rest.iridescence + active * 0.06;
  sphereMaterial.sheen = rest.sheen + active * 0.08;
  sphereMaterial.sheenColor.set(rest.sheenColor);
  sphereMaterial.envMapIntensity = 1.06 + active * 0.14 + sympathy * 0.06;

  ringMaterial.color.set(drag > 0.05 || sympathy > 0.05 ? "#ded9ff" : rest.ringColor);
  ringMaterial.emissive.set(drag > 0.05 || sympathy > 0.05 ? "#5a4cd4" : active > 0.05 ? "#4c5c75" : "#000000");
  ringMaterial.emissiveIntensity = hover * 0.1 + drag * 0.28 + sympathy * 0.18;
  ringMaterial.opacity = 0.5 + hover * 0.34 + drag * 0.44 + sympathy * 0.28;
  ringMaterial.roughness = 0.24;
  ringMaterial.metalness = 0.92;
  ringMaterial.envMapIntensity = 1.18;

  beadMaterial.color.set(drag > 0.05 || sympathy > 0.05 ? "#ffffff" : rest.beadColor);
  beadMaterial.emissive.set(drag > 0.05 || sympathy > 0.05 ? "#6d5dfc" : "#9aa8bf");
  beadMaterial.emissiveIntensity = 0.06 + hover * 0.22 + drag * 0.42 + sympathy * 0.26;
  beadMaterial.opacity = 0.78 + active * 0.2 + sympathy * 0.14;

  rimMaterial.uniforms.uRimColor.value.set(drag > 0.05 || sympathy > 0.05 ? "#c8c0ff" : rest.rimColor);
  rimMaterial.uniforms.uContourColor.value.set("#222a38");
  rimMaterial.uniforms.uRimOpacity.value = 0.22 + hover * 0.16 + drag * 0.26 + sympathy * 0.16;
  rimMaterial.uniforms.uContourOpacity.value = 0.18;
  rimMaterial.uniforms.uGlintOpacity.value = 0.2 + hover * 0.12 + drag * 0.18;

  haloMaterial.color.set("#5a667c");
  haloMaterial.opacity = 0.34 + hover * 0.12 + drag * 0.22 + sympathy * 0.08;
}
