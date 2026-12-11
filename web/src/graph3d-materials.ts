import {
  CanvasTexture, Color, DataTexture, DirectionalLight, DoubleSide, FrontSide, HemisphereLight,
  type Light, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, PlaneGeometry, PMREMGenerator,
  RGBAFormat, Scene, ShaderMaterial, SpriteMaterial, SRGBColorSpace, type Texture,
  UnsignedByteType, Vector3, type WebGLCubeRenderTarget, type WebGLRenderer,
} from "three";

export type SurfaceTextures = {
  haloMap: Texture;
  auraRingMap: Texture;
  dispose: () => void;
};

export type NodeMaterialEntry = {
  sphereMaterial: MeshPhysicalMaterial;
  rimMaterial: ShaderMaterial;
  haloMaterial: SpriteMaterial;
  auraMaterial: SpriteMaterial;
};

export type NodeVisualState = {
  isFocus: boolean;
  isNeighbour: boolean;
  isSubdued: boolean;
  hoverAmount: number;
  dragAmount: number;
  sympathyAmount: number;
  pulseAmount: number;
};

type RestStyle = {
  color: string;
  emissive: string;
  rimColor: string;
  contourColor: string;
  sheenColor: string;
  auraColor: string;
  haloColor: string;
  roughness: number;
  clearcoat: number;
  clearcoatRoughness: number;
  iridescence: number;
  sheen: number;
};

// Sculpted pastel soft-clay palette tailored to #e0e5ec neumorphism + #6d5dfc / #4ecdc4 accents:
// airy and light enough to harmonize with the clay canvas, yet rich enough for crisp 3D volume.
const REST_STYLES: Record<string, RestStyle> = {
  note: {
    color: "#9bb1d6",
    emissive: "#4f658e",
    rimColor: "#ffffff",
    contourColor: "#6c7f9f",
    sheenColor: "#eef4ff",
    auraColor: "#6d5dfc",
    haloColor: "#7e8da8",
    roughness: 0.34,
    clearcoat: 0.48,
    clearcoatRoughness: 0.2,
    iridescence: 0.14,
    sheen: 0.65,
  },
  tag: {
    color: "#7cc8be",
    emissive: "#2f7d73",
    rimColor: "#f2fffd",
    contourColor: "#4f857e",
    sheenColor: "#e6fffb",
    auraColor: "#4ecdc4",
    haloColor: "#6e9691",
    roughness: 0.35,
    clearcoat: 0.46,
    clearcoatRoughness: 0.2,
    iridescence: 0.16,
    sheen: 0.62,
  },
  folder: {
    color: "#cbb8a0",
    emissive: "#7c6952",
    rimColor: "#fffcf5",
    contourColor: "#8a7a67",
    sheenColor: "#fff8ed",
    auraColor: "#b59d7e",
    haloColor: "#918475",
    roughness: 0.38,
    clearcoat: 0.4,
    clearcoatRoughness: 0.24,
    iridescence: 0.1,
    sheen: 0.6,
  },
  entity: {
    color: "#9da5d1",
    emissive: "#525b8c",
    rimColor: "#f7f8ff",
    contourColor: "#6c74a1",
    sheenColor: "#eef0ff",
    auraColor: "#6d5dfc",
    haloColor: "#7e86ab",
    roughness: 0.33,
    clearcoat: 0.5,
    clearcoatRoughness: 0.19,
    iridescence: 0.18,
    sheen: 0.68,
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

// Sculpted soft-clay frosted glass envelope: echoes neumorphism's top-left white highlight
// and soft bottom-right cool contour shadow, plus an edge-luminous glass sheen.
const FRESNEL_FRAGMENT = `
uniform vec3 uRimColor;
uniform vec3 uContourColor;
uniform vec3 uGlowColor;
uniform float uRimOpacity;
uniform float uContourOpacity;
uniform float uGlintOpacity;
uniform float uGlowOpacity;
uniform float uPower;
uniform vec3 uKeyDir;

varying vec3 vViewNormal;
varying vec3 vViewPosition;
varying vec3 vWorldNormal;

void main() {
  if (uRimOpacity <= 0.001 && uContourOpacity <= 0.001 && uGlintOpacity <= 0.001 && uGlowOpacity <= 0.001) discard;
  vec3 N = normalize(vViewNormal);
  vec3 V = normalize(vViewPosition);
  vec3 W = normalize(vWorldNormal);

  float ndotv = clamp(abs(dot(N, V)), 0.0, 1.0);
  float edge = 1.0 - ndotv;
  float fresnel = pow(edge, uPower);
  float outerRim = pow(edge, 2.8);
  float silkGlint = pow(edge, 1.9);

  float keyAlign = dot(W, normalize(uKeyDir));
  float keyMask = smoothstep(-0.15, 0.85, keyAlign);
  float shadowMask = smoothstep(0.35, -0.78, keyAlign);

  float rimTerm = fresnel * (0.45 + 0.55 * keyMask) * uRimOpacity;
  float glintTerm = silkGlint * keyMask * uGlintOpacity;
  float contourTerm = outerRim * shadowMask * uContourOpacity;
  float glowTerm = fresnel * uGlowOpacity;

  float total = rimTerm + glintTerm + contourTerm + glowTerm;
  float alpha = clamp(total, 0.0, 0.86);
  if (alpha <= 0.002) discard;

  vec3 accum =
    uRimColor * rimTerm +
    vec3(1.0) * glintTerm +
    uContourColor * contourTerm +
    uGlowColor * glowTerm;
  vec3 finalColor = accum / max(0.001, total);
  gl_FragColor = vec4(finalColor, alpha);
}
`;

// Soft floating neumorphic drop-shadow + top-left lift backdrop.
function createHaloTexture(size: number): Texture {
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      // Bottom-right soft ambient shadow echoing --shadow-raised.
      const sx = size * 0.54;
      const sy = size * 0.55;
      const shadow = ctx.createRadialGradient(sx, sy, size * 0.14, sx, sy, size * 0.48);
      shadow.addColorStop(0.0, "rgba(130, 144, 168, 0.42)");
      shadow.addColorStop(0.45, "rgba(146, 159, 182, 0.20)");
      shadow.addColorStop(0.78, "rgba(166, 178, 198, 0.05)");
      shadow.addColorStop(1.0, "rgba(180, 190, 206, 0.0)");
      ctx.fillStyle = shadow;
      ctx.fillRect(0, 0, size, size);

      // Subtle top-left airy white lift halo.
      const hx = size * 0.42;
      const hy = size * 0.41;
      const lift = ctx.createRadialGradient(hx, hy, size * 0.08, hx, hy, size * 0.42);
      lift.addColorStop(0.0, "rgba(255, 255, 255, 0.48)");
      lift.addColorStop(0.55, "rgba(255, 255, 255, 0.16)");
      lift.addColorStop(1.0, "rgba(255, 255, 255, 0.0)");
      ctx.fillStyle = lift;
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
      const dx = (x / size - 0.54) * 2;
      const dy = (y / size - 0.55) * 2;
      const r = Math.min(1, Math.hypot(dx, dy));
      const alpha = Math.pow(1 - r, 2.2) * 0.34;
      const offset = (y * size + x) * 4;
      bytes[offset] = 136;
      bytes[offset + 1] = 150;
      bytes[offset + 2] = 172;
      bytes[offset + 3] = Math.round(alpha * 255);
    }
  }
  const fallback = new DataTexture(bytes, size, size, RGBAFormat, UnsignedByteType);
  fallback.colorSpace = SRGBColorSpace;
  fallback.needsUpdate = true;
  return fallback;
}

// Clean, frosted radial energy halo ring (shown softly on focus, hover, drag, or sympathetic pull).
function createAuraRingTexture(size: number): Texture {
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      const half = size * 0.5;
      const grad = ctx.createRadialGradient(half, half, size * 0.24, half, half, half);
      grad.addColorStop(0.0, "rgba(255, 255, 255, 0.0)");
      grad.addColorStop(0.46, "rgba(255, 255, 255, 0.10)");
      grad.addColorStop(0.68, "rgba(255, 255, 255, 0.52)");
      grad.addColorStop(0.76, "rgba(255, 255, 255, 0.72)");
      grad.addColorStop(0.84, "rgba(255, 255, 255, 0.22)");
      grad.addColorStop(1.0, "rgba(255, 255, 255, 0.0)");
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
      const r = Math.hypot((x / size - 0.5) * 2, (y / size - 0.5) * 2);
      const ring = Math.exp(-Math.pow((r - 0.74) / 0.1, 2));
      const offset = (y * size + x) * 4;
      bytes[offset] = 255;
      bytes[offset + 1] = 255;
      bytes[offset + 2] = 255;
      bytes[offset + 3] = Math.round(ring * 180);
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
  const grad = ctx.createRadialGradient(half, half, size * 0.06, half, half, half);
  grad.addColorStop(0.0, "rgba(255, 255, 255, 1.0)");
  grad.addColorStop(0.5, "rgba(255, 255, 255, 0.78)");
  grad.addColorStop(0.8, "rgba(255, 255, 255, 0.20)");
  grad.addColorStop(1.0, "rgba(255, 255, 255, 0.0)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const tex = new CanvasTexture(canvas);
  tex.colorSpace = SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

export function createSurfaceTextures(): SurfaceTextures {
  const haloMap = createHaloTexture(192);
  const auraRingMap = createAuraRingTexture(192);
  const disposeHalo = haloMap.dispose.bind(haloMap);
  const disposeAura = auraRingMap.dispose.bind(auraRingMap);
  // Guard shared textures from three-forcegraph's partial-update materialDispose.
  haloMap.dispose = () => {};
  auraRingMap.dispose = () => {};

  return {
    haloMap,
    auraRingMap,
    dispose: () => {
      disposeHalo();
      disposeAura();
    },
  };
}

export function createStudioEnvironment(renderer: WebGLRenderer): WebGLCubeRenderTarget {
  const studioScene = new Scene();
  // Bright airy daylight cyclorama matching #e0e5ec so spheres never look dark or muddy.
  studioScene.background = new Color("#d9e0ec");

  const softboxMap = createSoftboxTexture(128);
  const disposableGeometries: PlaneGeometry[] = [];
  const disposableMaterials: MeshBasicMaterial[] = [];

  const addPanel = (
    w: number,
    h: number,
    color: Color,
    position: [number, number, number],
    feathered = true,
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

  // Top-left broad diffused skylight matching the neumorphic UI light direction.
  addPanel(24, 20, new Color().setRGB(2.05, 2.1, 2.22), [-10, 14, 13], true);
  addPanel(26, 15, new Color().setRGB(1.58, 1.65, 1.82), [2, 17, 6], true);
  // Soft cool-lavender back rim and gentle right fill.
  addPanel(18, 18, new Color().setRGB(1.22, 1.3, 1.52), [16, 4, 9], true);
  addPanel(20, 15, new Color().setRGB(1.3, 1.26, 1.72), [9, 10, -15], true);
  // Sculptural soft-clay shadow reflectors below-right for unmistakable 3D form.
  addPanel(24, 18, new Color("#5d6b85"), [13, -11, -5], false);
  addPanel(32, 32, new Color("#7e8ca4"), [0, -17, 2], false);

  const pmrem = new PMREMGenerator(renderer);
  const envRT = pmrem.fromScene(studioScene, 0.045);

  for (const geometry of disposableGeometries) geometry.dispose();
  for (const material of disposableMaterials) material.dispose();
  softboxMap?.dispose();
  pmrem.dispose();

  return envRT;
}

export function createStudioLights(): Light[] {
  const hemi = new HemisphereLight(0xf8faff, 0x76849e, 0.88);

  // Top-left key light mirrors neumorphism's -4px -4px white highlight & +4px +4px soft shadow.
  const key = new DirectionalLight(0xffffff, 1.78);
  key.position.set(-165, 225, 210);

  const fill = new DirectionalLight(0xdce8ff, 0.58);
  fill.position.set(195, -55, 135);

  const rim = new DirectionalLight(0xeae6ff, 1.15);
  rim.position.set(110, 135, -210);

  return [hemi, key, fill, rim];
}

export function createNodeMaterials(nodeType: string, textures: SurfaceTextures): NodeMaterialEntry {
  const rest = REST_STYLES[nodeType] ?? REST_STYLES.tag;
  const sphereMaterial = new MeshPhysicalMaterial({
    color: rest.color,
    emissive: new Color(rest.emissive),
    emissiveIntensity: 0.07,
    roughness: rest.roughness,
    metalness: 0.04,
    clearcoat: rest.clearcoat,
    clearcoatRoughness: rest.clearcoatRoughness,
    ior: 1.46,
    reflectivity: 0.56,
    iridescence: rest.iridescence,
    iridescenceIOR: 1.28,
    iridescenceThicknessRange: [140, 340],
    sheen: rest.sheen,
    sheenRoughness: 0.52,
    sheenColor: new Color(rest.sheenColor),
    envMapIntensity: 0.92,
  });

  const rimMaterial = new ShaderMaterial({
    uniforms: {
      uRimColor: { value: new Color(rest.rimColor) },
      uContourColor: { value: new Color(rest.contourColor) },
      uGlowColor: { value: new Color(rest.auraColor) },
      uRimOpacity: { value: 0.34 },
      uContourOpacity: { value: 0.22 },
      uGlintOpacity: { value: 0.24 },
      uGlowOpacity: { value: 0.0 },
      uPower: { value: 2.5 },
      uKeyDir: { value: new Vector3(-165, 225, 210).normalize() },
    },
    vertexShader: FRESNEL_VERTEX,
    fragmentShader: FRESNEL_FRAGMENT,
    transparent: true,
    depthWrite: false,
    side: FrontSide,
  });

  const haloMaterial = new SpriteMaterial({
    map: textures.haloMap,
    color: new Color(rest.haloColor),
    transparent: true,
    opacity: 0.72,
    depthWrite: false,
    depthTest: true,
    toneMapped: false,
  });

  const auraMaterial = new SpriteMaterial({
    map: textures.auraRingMap,
    color: new Color(rest.auraColor),
    transparent: true,
    opacity: 0.0,
    depthWrite: false,
    depthTest: true,
    toneMapped: false,
  });

  return { sphereMaterial, rimMaterial, haloMaterial, auraMaterial };
}

export function applyNodeMaterialState(
  entry: NodeMaterialEntry,
  nodeType: string,
  state: NodeVisualState,
) {
  const { sphereMaterial, rimMaterial, haloMaterial, auraMaterial } = entry;
  const hover = Math.max(0, Math.min(1, state.hoverAmount));
  const drag = Math.max(0, Math.min(1, state.dragAmount));
  const sympathy = Math.max(0, Math.min(1, state.sympathyAmount));
  const pulse = Math.max(0, Math.min(1, state.pulseAmount));
  const active = Math.max(hover, drag);

  if (state.isFocus) {
    // Deep velvety blurple (#5946f6) preserves strict E2E focus-sphere hue isolation
    // while reading as a refined satin-glass centerpiece matching --color-blurple.
    sphereMaterial.color.set("#5946f6");
    sphereMaterial.emissive.set("#3a27b4");
    sphereMaterial.emissiveIntensity = 0.28 + active * 0.14 + pulse * 0.12 + sympathy * 0.06;
    sphereMaterial.roughness = 0.26;
    sphereMaterial.metalness = 0.06;
    sphereMaterial.clearcoat = 0.76;
    sphereMaterial.clearcoatRoughness = 0.14;
    sphereMaterial.iridescence = 0.22;
    sphereMaterial.sheen = 0.65;
    sphereMaterial.sheenColor.set("#c7bfff");
    sphereMaterial.envMapIntensity = 0.96 + drag * 0.12;

    rimMaterial.uniforms.uRimColor.value.set("#ece8ff");
    rimMaterial.uniforms.uContourColor.value.set("#2f1f8f");
    rimMaterial.uniforms.uGlowColor.value.set("#9486ff");
    rimMaterial.uniforms.uRimOpacity.value = 0.42 + active * 0.16;
    rimMaterial.uniforms.uContourOpacity.value = 0.24;
    rimMaterial.uniforms.uGlintOpacity.value = 0.26 + active * 0.12;
    rimMaterial.uniforms.uGlowOpacity.value = 0.24 + active * 0.22 + pulse * 0.24;

    haloMaterial.color.set("#776ee0");
    haloMaterial.opacity = 0.74 + hover * 0.1 + drag * 0.16;

    auraMaterial.color.set("#7a6bff");
    auraMaterial.opacity = 0.36 + hover * 0.22 + drag * 0.42 + pulse * 0.36;
    return;
  }

  if (state.isNeighbour) {
    // Keep B/R < 1.45 (#beb7ef -> R=190, G=183, B=239, B/R=1.26) so focus mask isolates focus cleanly.
    sphereMaterial.color.set("#beb7ef");
    sphereMaterial.emissive.set("#7a70c9");
    sphereMaterial.emissiveIntensity = 0.12 + active * 0.12 + sympathy * 0.12 + pulse * 0.1;
    sphereMaterial.roughness = 0.32;
    sphereMaterial.metalness = 0.04;
    sphereMaterial.clearcoat = 0.56;
    sphereMaterial.clearcoatRoughness = 0.18;
    sphereMaterial.iridescence = 0.18;
    sphereMaterial.sheen = 0.72;
    sphereMaterial.sheenColor.set("#f3f0ff");
    sphereMaterial.envMapIntensity = 0.95;

    rimMaterial.uniforms.uRimColor.value.set("#ffffff");
    rimMaterial.uniforms.uContourColor.value.set("#7c74b8");
    rimMaterial.uniforms.uGlowColor.value.set("#978cf7");
    rimMaterial.uniforms.uRimOpacity.value = 0.4 + active * 0.14;
    rimMaterial.uniforms.uContourOpacity.value = 0.2;
    rimMaterial.uniforms.uGlintOpacity.value = 0.28 + active * 0.1;
    rimMaterial.uniforms.uGlowOpacity.value = 0.14 + active * 0.18 + sympathy * 0.22 + pulse * 0.2;

    haloMaterial.color.set("#8b87bf");
    haloMaterial.opacity = 0.68 + active * 0.14 + sympathy * 0.1;

    auraMaterial.color.set("#8e82fc");
    auraMaterial.opacity = 0.16 + hover * 0.26 + drag * 0.48 + sympathy * 0.38 + pulse * 0.32;
    return;
  }

  if (state.isSubdued) {
    sphereMaterial.color.set("#d8dde7");
    sphereMaterial.emissive.set("#9aa4b8");
    sphereMaterial.emissiveIntensity = 0.02 + active * 0.05;
    sphereMaterial.roughness = 0.54 - active * 0.12;
    sphereMaterial.metalness = 0.02;
    sphereMaterial.clearcoat = 0.18 + active * 0.24;
    sphereMaterial.clearcoatRoughness = 0.34;
    sphereMaterial.iridescence = 0.04;
    sphereMaterial.sheen = 0.3;
    sphereMaterial.envMapIntensity = 0.68 + active * 0.16;

    rimMaterial.uniforms.uRimColor.value.set("#ffffff");
    rimMaterial.uniforms.uContourColor.value.set("#a8b2c4");
    rimMaterial.uniforms.uGlowColor.value.set("#8e82fc");
    rimMaterial.uniforms.uRimOpacity.value = 0.18 + active * 0.18;
    rimMaterial.uniforms.uContourOpacity.value = 0.12;
    rimMaterial.uniforms.uGlintOpacity.value = 0.12 + active * 0.12;
    rimMaterial.uniforms.uGlowOpacity.value = active * 0.16;

    haloMaterial.color.set("#abb4c4");
    haloMaterial.opacity = 0.32 + active * 0.26;

    auraMaterial.color.set("#8e82fc");
    auraMaterial.opacity = active * 0.32;
    return;
  }

  const rest = REST_STYLES[nodeType] ?? REST_STYLES.tag;
  sphereMaterial.color.set(rest.color);
  sphereMaterial.emissive.set(drag > 0.05 || sympathy > 0.05 ? "#6d5dfc" : rest.emissive);
  sphereMaterial.emissiveIntensity = 0.05 + hover * 0.09 + drag * 0.2 + sympathy * 0.14 + pulse * 0.12;
  sphereMaterial.roughness = rest.roughness - active * 0.06;
  sphereMaterial.metalness = 0.04;
  sphereMaterial.clearcoat = Math.min(0.82, rest.clearcoat + active * 0.24);
  sphereMaterial.clearcoatRoughness = Math.max(0.1, rest.clearcoatRoughness - active * 0.06);
  sphereMaterial.iridescence = rest.iridescence + active * 0.08;
  sphereMaterial.sheen = rest.sheen;
  sphereMaterial.sheenColor.set(rest.sheenColor);
  sphereMaterial.envMapIntensity = 0.92 + active * 0.1;

  rimMaterial.uniforms.uRimColor.value.set(rest.rimColor);
  rimMaterial.uniforms.uContourColor.value.set(rest.contourColor);
  rimMaterial.uniforms.uGlowColor.value.set(drag > 0.05 || sympathy > 0.05 || pulse > 0.05 ? "#7a6bff" : rest.auraColor);
  rimMaterial.uniforms.uRimOpacity.value = 0.34 + hover * 0.16 + drag * 0.22;
  rimMaterial.uniforms.uContourOpacity.value = 0.22;
  rimMaterial.uniforms.uGlintOpacity.value = 0.24 + hover * 0.14 + drag * 0.16;
  rimMaterial.uniforms.uGlowOpacity.value = hover * 0.16 + drag * 0.32 + sympathy * 0.24 + pulse * 0.24;

  haloMaterial.color.set(drag > 0.05 || sympathy > 0.05 ? "#7b72cf" : rest.haloColor);
  haloMaterial.opacity = 0.7 + hover * 0.14 + drag * 0.22 + sympathy * 0.1;

  auraMaterial.color.set(drag > 0.05 || sympathy > 0.05 || pulse > 0.05 ? "#6d5dfc" : rest.auraColor);
  auraMaterial.opacity = hover * 0.3 + drag * 0.58 + sympathy * 0.42 + pulse * 0.44;
}
