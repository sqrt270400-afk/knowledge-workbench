import {
  CanvasTexture, Color, DataTexture, DirectionalLight, DoubleSide, FrontSide, HemisphereLight,
  type Light, LinearMipmapLinearFilter, LinearFilter, Mesh, MeshBasicMaterial, MeshPhysicalMaterial,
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
  rimMaterial: ShaderMaterial;
  haloMaterial: SpriteMaterial;
};

export type NodeVisualState = {
  isFocus: boolean;
  isNeighbour: boolean;
  isSubdued: boolean;
  isHovered: boolean;
  isDragged: boolean;
};

type RestStyle = {
  color: string;
  ringColor: string;
  rimColor: string;
  sheenColor: string;
  roughness: number;
  metalness: number;
  clearcoat: number;
  clearcoatRoughness: number;
  iridescence: number;
};

const REST_STYLES: Record<string, RestStyle> = {
  note: {
    color: "#576c87",
    ringColor: "#bcc7d8",
    rimColor: "#d8e6ff",
    sheenColor: "#9ab4d8",
    roughness: 0.21,
    metalness: 0.22,
    clearcoat: 0.96,
    clearcoatRoughness: 0.055,
    iridescence: 0.24,
  },
  tag: {
    color: "#4e7a7d",
    ringColor: "#bcd2d4",
    rimColor: "#d4f2f0",
    sheenColor: "#8ec7c5",
    roughness: 0.23,
    metalness: 0.18,
    clearcoat: 0.94,
    clearcoatRoughness: 0.065,
    iridescence: 0.28,
  },
  folder: {
    color: "#7d7166",
    ringColor: "#d2c5b4",
    rimColor: "#f7ece0",
    sheenColor: "#cbb9a4",
    roughness: 0.24,
    metalness: 0.34,
    clearcoat: 0.92,
    clearcoatRoughness: 0.07,
    iridescence: 0.18,
  },
  entity: {
    color: "#424c5c",
    ringColor: "#c2cce0",
    rimColor: "#dce6fa",
    sheenColor: "#8d9cb8",
    roughness: 0.18,
    metalness: 0.44,
    clearcoat: 0.98,
    clearcoatRoughness: 0.045,
    iridescence: 0.30,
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
  float outerRim = pow(edge, 3.6);

  float keyAlign = dot(W, normalize(uKeyDir));
  float keyMask = smoothstep(-0.1, 0.85, keyAlign);
  float shadowMask = smoothstep(0.35, -0.75, keyAlign);
  float backRimMask = smoothstep(0.45, -0.65, keyAlign) * 0.65 + 0.35;

  float rimTerm = fresnel * backRimMask * uRimOpacity;
  float glintTerm = outerRim * keyMask * uGlintOpacity;
  float contourTerm = outerRim * shadowMask * uContourOpacity;

  float alpha = clamp(rimTerm + glintTerm + contourTerm, 0.0, 0.92);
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
  const coarseCols = 32;
  const coarseRows = 16;
  const fineCols = 96;
  const fineRows = 48;
  const coarse = new Float32Array(coarseCols * coarseRows);
  const fine = new Float32Array(fineCols * fineRows);
  for (let i = 0; i < coarse.length; i++) coarse[i] = rand();
  for (let i = 0; i < fine.length; i++) fine[i] = rand();

  const heights = new Float32Array(width * height);
  const roughBytes = new Uint8Array(width * height * 4);

  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    const poleTaper = Math.pow(Math.sin(Math.PI * v), 0.75);

    // Precision-lathed equatorial & tropical recessed bevel seams.
    const eqDist = Math.abs(v - 0.5);
    const eqGroove = Math.exp(-Math.pow(eqDist / 0.012, 2)) * -0.62;
    const tropDist = Math.min(Math.abs(v - 0.29), Math.abs(v - 0.71));
    const tropGroove = Math.exp(-Math.pow(tropDist / 0.009, 2)) * -0.34;
    // Polished equatorial band vs. satin micro-textured domes.
    const polishedBand = Math.exp(-Math.pow(eqDist / 0.075, 2));

    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const nCoarse = sampleGrid(coarse, coarseCols, coarseRows, u, v) - 0.5;
      const nFine = sampleGrid(fine, fineCols, fineRows, u, v) - 0.5;
      const micro = (rand() - 0.5) * 0.14;

      // Subtle meridian instrument ticks along the equatorial collar.
      const tickPhase = Math.abs(((u * 8) % 1) - 0.5);
      const tickMask = Math.exp(-Math.pow(eqDist / 0.036, 2)) * Math.exp(-Math.pow(tickPhase / 0.018, 2));
      const meridianTick = -0.28 * tickMask;

      const grain = (nCoarse * 0.48 + nFine * 0.36 + micro) * (1 - polishedBand * 0.58) * poleTaper;
      heights[y * width + x] = grain + (eqGroove + tropGroove + meridianTick) * poleTaper;

      const grooveRough = Math.min(1, Math.abs(eqGroove + tropGroove) * 0.55);
      const roughVal = 0.88 - polishedBand * 0.42 + (nCoarse * 0.12 + nFine * 0.10) * poleTaper + grooveRough * 0.18;
      const byte = Math.max(68, Math.min(255, Math.round(roughVal * 255)));
      const offset = (y * width + x) * 4;
      roughBytes[offset] = byte;
      roughBytes[offset + 1] = byte;
      roughBytes[offset + 2] = byte;
      roughBytes[offset + 3] = 255;
    }
  }

  const normalBytes = new Uint8Array(width * height * 4);
  const strength = 2.65;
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
      const cx = size * 0.46;
      const cy = size * 0.54;
      const grad = ctx.createRadialGradient(cx, cy, size * 0.08, size * 0.5, size * 0.5, size * 0.49);
      grad.addColorStop(0.0, "rgba(58, 70, 92, 0.44)");
      grad.addColorStop(0.36, "rgba(74, 88, 112, 0.28)");
      grad.addColorStop(0.66, "rgba(102, 116, 140, 0.11)");
      grad.addColorStop(1.0, "rgba(130, 144, 168, 0.0)");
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
      const dx = (x / size - 0.46) * 2;
      const dy = (y / size - 0.54) * 2;
      const r = Math.min(1, Math.hypot(dx, dy));
      const alpha = Math.pow(1 - r, 2.2) * 0.42;
      const offset = (y * size + x) * 4;
      bytes[offset] = 68;
      bytes[offset + 1] = 80;
      bytes[offset + 2] = 104;
      bytes[offset + 3] = Math.round(alpha * 255);
    }
  }
  const fallback = new DataTexture(bytes, size, size, RGBAFormat, UnsignedByteType);
  fallback.colorSpace = SRGBColorSpace;
  fallback.needsUpdate = true;
  return fallback;
}

export function createSurfaceTextures(): SurfaceTextures {
  const { normalMap, roughnessMap } = buildSculptedMaps(256, 128);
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
  studioScene.background = new Color("#7d8ba3");

  const disposableGeometries: PlaneGeometry[] = [];
  const disposableMaterials: MeshBasicMaterial[] = [];

  const addPanel = (
    w: number,
    h: number,
    color: Color,
    position: [number, number, number],
  ) => {
    const geometry = new PlaneGeometry(w, h);
    const material = new MeshBasicMaterial({ color, side: DoubleSide, toneMapped: false });
    const mesh = new Mesh(geometry, material);
    mesh.position.set(position[0], position[1], position[2]);
    mesh.lookAt(0, 0, 0);
    studioScene.add(mesh);
    disposableGeometries.push(geometry);
    disposableMaterials.push(material);
  };

  // HDR overhead & key softboxes for crisp curved window reflections under ACESFilmicToneMapping.
  addPanel(16, 14, new Color().setRGB(2.85, 2.90, 3.05), [9, 13, 11]);
  addPanel(20, 10, new Color().setRGB(2.15, 2.25, 2.45), [-2, 16, 3]);
  // Cool rim strip-light and subtle violet back-kicker card.
  addPanel(14, 16, new Color().setRGB(1.55, 1.75, 2.25), [-15, 4, 8]);
  addPanel(15, 11, new Color().setRGB(1.45, 1.38, 1.95), [-9, 10, -14]);
  // Dark negative-fill studio absorber cards to carve rich metallic & dielectric 3D contour contrast.
  addPanel(18, 14, new Color("#1d2534"), [-13, -9, -6]);
  addPanel(18, 12, new Color("#252f42"), [14, -8, -8]);
  addPanel(28, 28, new Color("#3a4559"), [0, -16, 0]);

  const pmrem = new PMREMGenerator(renderer);
  const envRT = pmrem.fromScene(studioScene, 0.028);

  for (const geometry of disposableGeometries) geometry.dispose();
  for (const material of disposableMaterials) material.dispose();
  pmrem.dispose();

  return envRT;
}

export function createStudioLights(): Light[] {
  const hemi = new HemisphereLight(0xf6f9ff, 0x2b3446, 0.65);

  const key = new DirectionalLight(0xffffff, 2.95);
  key.position.set(175, 245, 195);

  const fill = new DirectionalLight(0xc2d6ff, 0.52);
  fill.position.set(-185, -85, 110);

  const rim = new DirectionalLight(0xebe4ff, 2.10);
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
    ior: 1.54,
    reflectivity: 0.88,
    iridescence: rest.iridescence,
    iridescenceIOR: 1.36,
    iridescenceThicknessRange: [140, 420],
    sheen: 0.28,
    sheenRoughness: 0.32,
    sheenColor: new Color(rest.sheenColor),
    normalMap: textures.normalMap,
    normalScale: new Vector2(0.42, 0.42),
    roughnessMap: textures.roughnessMap,
    envMapIntensity: 1.28,
  });

  const ringMaterial = new MeshPhysicalMaterial({
    color: rest.ringColor,
    roughness: 0.16,
    metalness: 0.86,
    clearcoat: 1.0,
    clearcoatRoughness: 0.05,
    reflectivity: 0.95,
    envMapIntensity: 1.48,
  });

  const rimMaterial = new ShaderMaterial({
    uniforms: {
      uRimColor: { value: new Color(rest.rimColor) },
      uContourColor: { value: new Color("#232c3d") },
      uRimOpacity: { value: 0.32 },
      uContourOpacity: { value: 0.36 },
      uGlintOpacity: { value: 0.30 },
      uPower: { value: 2.35 },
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
    color: new Color("#56647c"),
    transparent: true,
    opacity: 0.62,
    depthWrite: false,
    depthTest: true,
    toneMapped: false,
  });

  return { sphereMaterial, ringMaterial, rimMaterial, haloMaterial };
}

export function applyNodeMaterialState(
  entry: NodeMaterialEntry,
  nodeType: string,
  state: NodeVisualState,
) {
  const { sphereMaterial, ringMaterial, rimMaterial, haloMaterial } = entry;
  const active = state.isHovered || state.isDragged;

  if (state.isFocus) {
    sphereMaterial.color.set("#5b47f5");
    sphereMaterial.emissive.set("#3c28b0");
    sphereMaterial.emissiveIntensity = 0.24 + (active ? 0.12 : 0);
    sphereMaterial.roughness = 0.18;
    sphereMaterial.metalness = 0.16;
    sphereMaterial.clearcoat = 1.0;
    sphereMaterial.clearcoatRoughness = 0.045;
    sphereMaterial.iridescence = 0.34;
    sphereMaterial.sheen = 0.44;
    sphereMaterial.sheenColor.set("#a99cff");
    sphereMaterial.envMapIntensity = 1.32;

    ringMaterial.color.set("#d4d0ff");
    ringMaterial.emissive.set("#4e3bd1");
    ringMaterial.emissiveIntensity = active ? 0.34 : 0.20;
    ringMaterial.roughness = 0.13;
    ringMaterial.metalness = 0.88;
    ringMaterial.envMapIntensity = 1.55;

    rimMaterial.uniforms.uRimColor.value.set("#9488ff");
    rimMaterial.uniforms.uContourColor.value.set("#1f1654");
    rimMaterial.uniforms.uRimOpacity.value = active ? 0.68 : 0.52;
    rimMaterial.uniforms.uContourOpacity.value = 0.42;
    rimMaterial.uniforms.uGlintOpacity.value = active ? 0.48 : 0.38;

    haloMaterial.color.set("#4c5678");
    haloMaterial.opacity = active ? 0.88 : 0.78;
    return;
  }

  if (state.isNeighbour) {
    // Keep B/R < 1.45 (#a39ae8 -> R=163, G=154, B=232) so E2E strict focus-sphere mask isolates focus cleanly.
    sphereMaterial.color.set("#a39ae8");
    sphereMaterial.emissive.set("#5b51a6");
    sphereMaterial.emissiveIntensity = 0.09 + (active ? 0.10 : 0);
    sphereMaterial.roughness = 0.21;
    sphereMaterial.metalness = 0.14;
    sphereMaterial.clearcoat = 0.96;
    sphereMaterial.clearcoatRoughness = 0.055;
    sphereMaterial.iridescence = 0.28;
    sphereMaterial.sheen = 0.32;
    sphereMaterial.sheenColor.set("#cfc9ff");
    sphereMaterial.envMapIntensity = 1.24;

    ringMaterial.color.set("#dedbff");
    ringMaterial.emissive.set("#5e54a8");
    ringMaterial.emissiveIntensity = active ? 0.22 : 0.10;
    ringMaterial.roughness = 0.15;
    ringMaterial.metalness = 0.84;
    ringMaterial.envMapIntensity = 1.45;

    rimMaterial.uniforms.uRimColor.value.set("#cfc8ff");
    rimMaterial.uniforms.uContourColor.value.set("#2b284d");
    rimMaterial.uniforms.uRimOpacity.value = active ? 0.54 : 0.38;
    rimMaterial.uniforms.uContourOpacity.value = 0.36;
    rimMaterial.uniforms.uGlintOpacity.value = 0.34;

    haloMaterial.color.set("#5a647d");
    haloMaterial.opacity = active ? 0.74 : 0.64;
    return;
  }

  if (state.isSubdued) {
    sphereMaterial.color.set("#c1c8d4");
    sphereMaterial.emissive.set("#000000");
    sphereMaterial.emissiveIntensity = active ? 0.06 : 0;
    sphereMaterial.roughness = 0.50;
    sphereMaterial.metalness = 0.06;
    sphereMaterial.clearcoat = active ? 0.55 : 0.28;
    sphereMaterial.clearcoatRoughness = 0.24;
    sphereMaterial.iridescence = 0.06;
    sphereMaterial.sheen = 0.08;
    sphereMaterial.envMapIntensity = 0.62;

    ringMaterial.color.set("#ced5e0");
    ringMaterial.emissive.set("#000000");
    ringMaterial.emissiveIntensity = 0;
    ringMaterial.roughness = 0.38;
    ringMaterial.metalness = 0.45;
    ringMaterial.envMapIntensity = 0.72;

    rimMaterial.uniforms.uRimColor.value.set("#e2e8f2");
    rimMaterial.uniforms.uContourColor.value.set("#5c6678");
    rimMaterial.uniforms.uRimOpacity.value = active ? 0.26 : 0.12;
    rimMaterial.uniforms.uContourOpacity.value = 0.16;
    rimMaterial.uniforms.uGlintOpacity.value = 0.12;

    haloMaterial.color.set("#7c8799");
    haloMaterial.opacity = active ? 0.36 : 0.22;
    return;
  }

  const rest = REST_STYLES[nodeType] ?? REST_STYLES.tag;
  sphereMaterial.color.set(rest.color);
  sphereMaterial.emissive.set(active ? "#3d4c66" : "#111722");
  sphereMaterial.emissiveIntensity = active ? 0.18 : 0.04;
  sphereMaterial.roughness = rest.roughness;
  sphereMaterial.metalness = rest.metalness;
  sphereMaterial.clearcoat = active ? 1.0 : rest.clearcoat;
  sphereMaterial.clearcoatRoughness = rest.clearcoatRoughness;
  sphereMaterial.iridescence = rest.iridescence;
  sphereMaterial.sheen = 0.28;
  sphereMaterial.sheenColor.set(rest.sheenColor);
  sphereMaterial.envMapIntensity = active ? 1.40 : 1.28;

  ringMaterial.color.set(rest.ringColor);
  ringMaterial.emissive.set(active ? "#4c5c7a" : "#000000");
  ringMaterial.emissiveIntensity = active ? 0.18 : 0;
  ringMaterial.roughness = 0.15;
  ringMaterial.metalness = 0.86;
  ringMaterial.envMapIntensity = 1.48;

  rimMaterial.uniforms.uRimColor.value.set(rest.rimColor);
  rimMaterial.uniforms.uContourColor.value.set("#1e2636");
  rimMaterial.uniforms.uRimOpacity.value = active ? 0.52 : 0.32;
  rimMaterial.uniforms.uContourOpacity.value = 0.38;
  rimMaterial.uniforms.uGlintOpacity.value = active ? 0.44 : 0.30;

  haloMaterial.color.set("#56647c");
  haloMaterial.opacity = active ? 0.78 : 0.62;
}
