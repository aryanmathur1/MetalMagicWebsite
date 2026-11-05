// Home page opener: the team's laptop render, with its blank screen replaced by a live
// layer stack drawn in WebGL:
//   noise fill  - flowing iridescent backdrop in the team palette
//   3D shape    - extruded "METAL MAGIC" lettering with lit faces and a bevel
//   retro screen - fine LED dots, scanline roll and slight colour fringing
// then post passes over the whole frame: god rays from the bright screen, FXAA, and a
// film finish (vignette + grain). The rest of the photo is tinted by the screen colour.
// Scrolling zooms into the screen until it fills the viewport; the screen fades to the
// page ink and the home page scrolls up on the starfield. The screen layers are drawn
// procedurally, so they stay sharp at any zoom.

import * as THREE from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { ShaderPass } from "three/addons/postprocessing/ShaderPass.js";
import { FXAAShader } from "three/addons/shaders/FXAAShader.js";

const section = document.querySelector("[data-laptop-intro]");
const stage = section?.querySelector(".laptop-stage");
const canvas = section?.querySelector(".laptop-canvas");
const copy = section?.querySelector(".laptop-copy");

const PHOTO = { src: "assets/laptop-stage.webp", aspect: 1668 / 1043 };
// The photo's blank screen, as fractions of the image (top-left origin)
const SCREEN = { x0: 435.5 / 1668, y0: 199.5 / 1043, x1: 1232 / 1668, y1: 699.5 / 1043 };

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const range = (v, a, b) => clamp01((v - a) / (b - a));
const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const lerp = (a, b, t) => a + (b - a) * t;

const QUAD_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy * 2.0, 0.0, 1.0);
  }
`;

const PASS_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

// Brand stops (sRGB): deep purple, brand, bright, lilac, silver, pale lilac-gold, lilac, bright
const PALETTE_GLSL = /* glsl */ `
  vec3 pal(float t) {
    vec3 s[8];
    s[0] = vec3(0.165, 0.078, 0.314);
    s[1] = vec3(0.306, 0.137, 0.475);
    s[2] = vec3(0.478, 0.247, 0.816);
    s[3] = vec3(0.769, 0.631, 0.961);
    s[4] = vec3(0.900, 0.890, 0.950);
    s[5] = vec3(0.900, 0.840, 0.880);
    s[6] = vec3(0.769, 0.631, 0.961);
    s[7] = vec3(0.478, 0.247, 0.816);
    float x = fract(t) * 8.0;
    int i = int(floor(x));
    return mix(s[i], s[(i + 1) - 8 * ((i + 1) / 8)], smoothstep(0.0, 1.0, fract(x)));
  }
`;

const NOISE_GLSL = /* glsl */ `
  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float noise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
  }
  float fbm(vec2 p) {
    float v = 0.0, a = 0.5;
    for (int i = 0; i < 5; i++) {
      v += a * noise(p);
      p = p * 2.03 + vec2(17.1, 9.2);
      a *= 0.5;
    }
    return v;
  }
`;

const init = () => {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: "high-performance" });
  } catch {
    section.classList.add("laptop-intro-off");
    return;
  }

  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const finePointer = window.matchMedia("(hover: hover) and (pointer: fine)").matches;
  const small = Math.min(window.innerWidth, window.innerHeight) < 700;

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.setClearColor("#020104", 1);

  const photo = new THREE.TextureLoader().load(PHOTO.src, () => requestRender());
  photo.minFilter = THREE.LinearFilter;
  photo.generateMipmaps = false;

  // ---------- lettering for the 3D shape layer ----------

  const SCREEN_ASPECT = ((SCREEN.x1 - SCREEN.x0) * PHOTO.aspect) / (SCREEN.y1 - SCREEN.y0);
  const textCanvas = document.createElement("canvas");
  textCanvas.width = 2560;
  textCanvas.height = Math.round(2560 / SCREEN_ASPECT);
  const textTexture = new THREE.CanvasTexture(textCanvas);
  textTexture.generateMipmaps = false;
  textTexture.minFilter = THREE.LinearFilter;

  const drawText = () => {
    const ctx = textCanvas.getContext("2d");
    const { width, height } = textCanvas;
    ctx.clearRect(0, 0, width, height);
    ctx.save();
    ctx.translate(width * 0.5, height * 0.5);
    ctx.rotate(-0.28);
    ctx.fillStyle = "#fff";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    if ("fontStretch" in ctx) ctx.fontStretch = "expanded";
    ctx.font = '900 480px "Archivo", system-ui, sans-serif';
    ctx.fillText("METAL", -60, -240);
    ctx.fillText("MAGIC", 90, 240);
    ctx.restore();
    textTexture.needsUpdate = true;
    requestRender();
  };
  document.fonts?.load('900 100px "Archivo"').then(drawText, drawText);

  // ---------- screen content: noise fill + gradient + 3D shape, into a render target ----------

  const contentSize = small ? [1280, Math.round(1280 / SCREEN_ASPECT)] : [1920, Math.round(1920 / SCREEN_ASPECT)];
  const contentTarget = new THREE.WebGLRenderTarget(contentSize[0], contentSize[1], { depthBuffer: false });
  const contentMaterial = new THREE.ShaderMaterial({
    uniforms: { uText: { value: textTexture }, uTime: { value: 0 }, uAspect: { value: SCREEN_ASPECT } },
    vertexShader: QUAD_VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D uText;
      uniform float uTime;
      uniform float uAspect;
      varying vec2 vUv;
      ${PALETTE_GLSL}
      ${NOISE_GLSL}

      float letters(vec2 uv) {
        return smoothstep(0.3, 0.7, texture2D(uText, uv).a);
      }

      void main() {
        vec2 uv = vUv;
        vec2 p = (uv - 0.5) * vec2(uAspect, 1.0);

        // noise fill: domain-warped fbm flowing through the palette
        vec2 w = vec2(fbm(p * 1.4 + uTime * 0.05), fbm(p * 1.4 - uTime * 0.04 + 5.2));
        float n = fbm(p * 1.1 + w * 1.6 + vec2(uTime * 0.03, 0.0));
        // gradient: a diagonal sweep the noise rides on, plus a soft silver sheen
        float d = dot(p, normalize(vec2(0.8, -0.6)));
        vec3 col = pal(d * 0.55 + n * 0.9 - uTime * 0.02) * 0.78;
        float sheen = exp(-pow((d - 0.1 + 0.2 * sin(uTime * 0.16)) * 3.0, 2.0));
        col = mix(col, vec3(0.88, 0.87, 0.96), sheen * 0.3 * smoothstep(0.35, 0.75, n));

        // 3D shape: march toward the light; the first letter we meet is the side wall
        vec2 dir = normalize(vec2(-0.55 + 0.12 * sin(uTime * 0.3), 0.83)) * vec2(1.0 / uAspect, 1.0) * 0.0016;
        for (int i = 1; i <= 40; i++) {
          float a = letters(uv + dir * float(i));
          if (a > 0.02) {
            float depth = float(i) / 40.0;
            vec3 side = pal(uv.x * 0.55 - uv.y * 0.35 + depth * 0.22 + uTime * 0.035 + 0.05) * (0.8 - depth * 0.55);
            col = mix(col * (0.5 + depth * 0.5), side, a);
            break;
          }
        }

        // front face with a lit bevel on its upper-left edges
        float face = letters(uv);
        vec3 front = pal(uv.x * 1.05 + uv.y * 0.45 + uTime * 0.045 + 0.3);
        front += vec3(0.24, 0.23, 0.3) * face * (1.0 - letters(uv - dir * 2.5));
        col = mix(col, front, face);

        gl_FragColor = vec4(col, 1.0);
      }
    `,
    depthTest: false,
  });
  const contentScene = new THREE.Scene();
  contentScene.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), contentMaterial));
  const quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  // ---------- frame: the photo, screen-tinted, with the retro screen composited in ----------

  const frameMaterial = new THREE.ShaderMaterial({
    uniforms: {
      uPhoto: { value: photo },
      uContent: { value: contentTarget.texture },
      uView: { value: new THREE.Vector2(1, 1) },
      uRect: { value: new THREE.Vector4(0, 0, 1, 1) },
      uScreen: { value: new THREE.Vector4(SCREEN.x0, SCREEN.y0, SCREEN.x1, SCREEN.y1) },
      uGrid: { value: new THREE.Vector2(Math.round(300 * SCREEN_ASPECT), 300) },
      uTime: { value: 0 },
      uFade: { value: 0 },
    },
    vertexShader: QUAD_VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D uPhoto;
      uniform sampler2D uContent;
      uniform vec2 uView;
      uniform vec4 uRect;
      uniform vec4 uScreen;
      uniform vec2 uGrid;
      uniform float uTime;
      uniform float uFade;
      varying vec2 vUv;

      const vec3 INK = vec3(0.078, 0.047, 0.118);
      const vec3 BACKDROP = vec3(0.012, 0.008, 0.024);

      vec3 content(vec2 suv) {
        return texture2D(uContent, vec2(suv.x, 1.0 - suv.y)).rgb;
      }

      // retro screen: fringing, round LED dots that fade before they can shimmer, rolling scan band
      vec3 retroScreen(vec2 suv) {
        vec2 off = vec2(0.0007, 0.0);
        vec3 c = vec3(content(suv + off).r, content(suv).g, content(suv - off).b);
        vec2 g = suv * uGrid;
        float dotMask = smoothstep(0.55, 0.18, length(fract(g) - 0.5));
        float led = smoothstep(0.42, 0.16, fwidth(g.x)) * 0.5;
        c *= mix(1.0, 0.62 + dotMask * 0.6, led);
        float scan = 0.94 + 0.06 * sin(g.y * 3.14159 * 2.0);
        c *= mix(1.0, scan, led);
        float roll = fract(uTime * 0.08);
        c *= 1.0 + 0.07 * smoothstep(0.06, 0.0, abs(suv.y - roll));
        vec2 v = suv - 0.5;
        c *= 1.0 - dot(v, v) * 0.55;
        return c * 1.06;
      }

      void main() {
        vec2 px = vec2(vUv.x, 1.0 - vUv.y) * uView;
        vec2 iuv = (px - uRect.xy) / uRect.zw;

        // the screen's average colour tints the photo, so the deck and plinth take its light
        vec3 tint = mix(vec3(0.6, 0.42, 0.95), vec3(0.82, 0.76, 0.99), 0.5 + 0.5 * sin(uTime * 0.25));
        tint = mix(tint, INK * 3.0, uFade);

        vec3 col = BACKDROP;
        if (iuv.x > 0.0 && iuv.x < 1.0 && iuv.y > 0.0 && iuv.y < 1.0) {
          vec3 photo = texture2D(uPhoto, vec2(iuv.x, 1.0 - iuv.y)).rgb;
          float lum = dot(photo, vec3(0.299, 0.587, 0.114));
          photo = mix(photo, lum * tint * 1.6, 0.62);
          vec2 e = min(iuv, 1.0 - iuv);
          col = mix(BACKDROP, photo, smoothstep(0.0, 0.06, e.x) * smoothstep(0.0, 0.16, e.y));
        }

        vec2 suv = (iuv - uScreen.xy) / (uScreen.zw - uScreen.xy);
        vec2 sd = min(suv, 1.0 - suv);
        vec2 aa = fwidth(suv) * 1.2;
        float inScreen = smoothstep(0.0, aa.x, sd.x) * smoothstep(0.0, aa.y, sd.y);
        if (inScreen > 0.0) {
          vec3 s = mix(retroScreen(suv), INK, uFade);
          col = mix(col, s, inScreen);
        }

        gl_FragColor = vec4(col, 1.0);
      }
    `,
    depthTest: false,
  });
  const frameScene = new THREE.Scene();
  frameScene.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), frameMaterial));

  // ---------- post: god rays, FXAA, film finish ----------

  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(frameScene, quadCamera));

  const godRays = new ShaderPass({
    uniforms: {
      tDiffuse: { value: null },
      uLight: { value: new THREE.Vector2(0.5, 0.5) },
      uAspect: { value: 1 },
      uStrength: { value: 1 },
      uTime: { value: 0 },
    },
    vertexShader: PASS_VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D tDiffuse;
      uniform vec2 uLight;
      uniform float uAspect;
      uniform float uStrength;
      uniform float uTime;
      varying vec2 vUv;
      ${NOISE_GLSL}

      void main() {
        vec3 base = texture2D(tDiffuse, vUv).rgb;
        if (uStrength < 0.01) {
          gl_FragColor = vec4(base, 1.0);
          return;
        }
        // march toward the light, gathering what is bright enough to scatter
        const int N = 44;
        vec2 delta = (vUv - uLight) / float(N) * 0.9;
        vec2 uv = vUv - delta * hash(vUv * 913.0 + fract(uTime));
        float decay = 1.0;
        vec3 acc = vec3(0.0);
        for (int i = 0; i < N; i++) {
          uv -= delta;
          vec3 s = texture2D(tDiffuse, uv).rgb;
          acc += max(s - 0.5, 0.0) * decay;
          decay *= 0.962;
        }
        acc /= float(N);

        // break the scatter into distinct shafts that drift slowly
        vec2 to = (vUv - uLight) * vec2(uAspect, 1.0);
        vec2 dir = to / max(length(to), 1e-4);
        float shafts = noise(dir * 6.0 + uTime * 0.03) * 0.65 + noise(dir * 17.0 - uTime * 0.05) * 0.35;
        shafts = 0.25 + 1.6 * pow(shafts, 2.2);

        gl_FragColor = vec4(base + acc * shafts * uStrength * 3.2, 1.0);
      }
    `,
  });
  composer.addPass(godRays);

  const fxaa = new ShaderPass(FXAAShader);
  composer.addPass(fxaa);

  const finish = new ShaderPass({
    uniforms: { tDiffuse: { value: null }, uTime: { value: 0 }, uRes: { value: new THREE.Vector2(1, 1) } },
    vertexShader: PASS_VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D tDiffuse;
      uniform float uTime;
      uniform vec2 uRes;
      varying vec2 vUv;
      void main() {
        vec3 c = texture2D(tDiffuse, vUv).rgb;
        vec2 d = vUv - 0.5;
        c *= 1.0 - dot(d, d) * 0.9;
        float n = fract(sin(dot(floor(vUv * uRes) + floor(uTime * 24.0), vec2(12.9898, 78.233))) * 43758.5453);
        c += (n - 0.5) * 0.028;
        gl_FragColor = vec4(c, 1.0);
      }
    `,
  });
  composer.addPass(finish);

  // ---------- layout + scroll zoom ----------

  const pointer = new THREE.Vector2();
  const pointerEased = new THREE.Vector2();
  let width = 0;
  let height = 0;

  const resize = () => {
    const rect = stage.getBoundingClientRect();
    if (rect.width === width && rect.height === height) return;
    width = rect.width;
    height = rect.height;
    const ratio = renderer.getPixelRatio();
    renderer.setSize(width, height, false);
    composer.setSize(width, height);
    frameMaterial.uniforms.uView.value.set(width, height);
    fxaa.material.uniforms.resolution.value.set(1 / (width * ratio), 1 / (height * ratio));
    finish.uniforms.uRes.value.set(width * ratio, height * ratio);
    godRays.uniforms.uAspect.value = width / height;
    requestRender();
  };

  let progress = 0;
  const readScroll = () => {
    const rect = section.getBoundingClientRect();
    const span = rect.height - window.innerHeight;
    progress = span > 0 ? clamp01(-rect.top / span) : 0;
  };

  const update = (time) => {
    const zoom = easeInOut(range(progress, 0.03, 0.72));
    const fadeToInk = range(progress, 0.58, 0.78);

    // Fill a desktop screen with the photo; on tall phones keep the whole laptop in frame
    const boxW = Math.min(Math.max(width, height * PHOTO.aspect), width * 1.9);
    const boxH = boxW / PHOTO.aspect;
    const scx = (SCREEN.x0 + SCREEN.x1) / 2;
    const scy = (SCREEN.y0 + SCREEN.y1) / 2;
    const fill = Math.max(width / ((SCREEN.x1 - SCREEN.x0) * boxW), height / ((SCREEN.y1 - SCREEN.y0) * boxH)) * 1.03;
    const scale = 1 + (fill - 1) * zoom;

    pointerEased.lerp(pointer, 0.05);
    const sway = (1 - zoom) * 10;
    const startX = (width - boxW) / 2 + scx * boxW + pointerEased.x * sway;
    const startY = (height - boxH) / 2 + scy * boxH - pointerEased.y * sway * 0.6;
    const cx = lerp(startX, width / 2, zoom);
    const cy = lerp(startY, height / 2, zoom);
    const w = boxW * scale;
    const h = boxH * scale;
    frameMaterial.uniforms.uRect.value.set(cx - scx * w, cy - scy * h, w, h);

    const t = reduceMotion ? 6 : time / 1000;
    contentMaterial.uniforms.uTime.value = t;
    frameMaterial.uniforms.uTime.value = t;
    frameMaterial.uniforms.uFade.value = fadeToInk;
    // rays pour from just above the screen's centre
    godRays.uniforms.uLight.value.set(cx / width - 0.03, 1 - (cy - 0.08 * h) / height);
    godRays.uniforms.uStrength.value = 1 - range(zoom, 0.2, 0.75);
    godRays.uniforms.uTime.value = t;
    finish.uniforms.uTime.value = t;

    stage.style.opacity = String(1 - range(progress, 0.8, 0.92));
    if (copy) copy.style.opacity = String(1 - range(progress, 0, 0.07));
  };

  // ---------- loop: only while the stage is on screen and the tab is visible ----------

  let frame = 0;
  let onScreen = true;
  let renderQueued = false;

  const draw = (time) => {
    update(time);
    if (progress >= 0.92) return;
    // once the screen has faded to ink its content is invisible, so skip redrawing it
    if (frameMaterial.uniforms.uFade.value < 1) {
      renderer.setRenderTarget(contentTarget);
      renderer.render(contentScene, quadCamera);
      renderer.setRenderTarget(null);
    }
    composer.render();
  };

  const loop = (time) => {
    draw(time);
    frame = requestAnimationFrame(loop);
  };

  function requestRender() {
    if (frame || renderQueued) return;
    renderQueued = true;
    requestAnimationFrame((time) => {
      renderQueued = false;
      draw(time);
    });
  }

  const sync = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    if (onScreen && !document.hidden && !reduceMotion) frame = requestAnimationFrame(loop);
    else requestRender();
  };

  window.addEventListener(
    "scroll",
    () => {
      readScroll();
      requestRender();
    },
    { passive: true }
  );
  window.addEventListener("resize", resize, { passive: true });
  document.addEventListener("visibilitychange", sync);
  new IntersectionObserver(([entry]) => {
    onScreen = entry.isIntersecting;
    sync();
  }).observe(section);

  if (finePointer && !reduceMotion) {
    window.addEventListener(
      "pointermove",
      (event) => {
        if (event.pointerType !== "mouse") return;
        pointer.set((event.clientX / window.innerWidth) * 2 - 1, -((event.clientY / window.innerHeight) * 2 - 1));
      },
      { passive: true }
    );
  }

  drawText();
  readScroll();
  resize();
  sync();
};

if (section && stage && canvas) init();
