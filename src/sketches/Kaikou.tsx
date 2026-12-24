import { useEffect, useRef } from "react";
import FluidScene from "./FluidScene";
import type { FluidConfig } from "./curlFlow";

// 生物発光のプランクトンの海: 近黒の水に、シアン/ティールの発光フィラメント（白熱した芯）が
// 流れ、細かな光の粒（プランクトン）が散らばり、上部に水面光。
const CONFIG = {
  bg: "#01040a",
  // フィラメントのグロー色（シアン〜ティール）
  palette: ["#3fe0ff", "#1fbfe8", "#7ffcff", "#18a8d8", "#5ff0e0"],
  core: "#eaffff",
  spark: "#c8f5ff",
  surface: "#2f86bf",
  fieldScale: 0.0045,
  fieldEvolve: 0.14,
  particleCount: 1100,
  speed: 2.0,
  lifeMin: 200,
  lifeMax: 600,
  trailFade: 0.032,
  glowSize: 16,
  depositAlpha: 0.22,
  coreSize: 5,
  coreAlpha: 0.16,
  sparkDivisor: 3400,
  sparkSize: 2.4,
  sparkDrift: 0.45,
  emitterCount: 5,
  gyroScale: 1.6,
  gyroSmooth: 0.08,
  pointerRadius: 90,
  pointerForce: 0.5,
  timeStep: 0.016,
} as const;

type Particle = { x: number; y: number; c: number; life: number };
type Spark = { x: number; y: number; ph: number; sp: number; r: number };
type Emitter = { x: number; y: number; c: number };

// 墨の経路（LIC）は控えめの透過オーバレイ。参照は発光の海なので薄く。
const INK_ROUTES: FluidConfig = {
  base: [0, 0, 0],
  gain: 0.62,
  vignette: false,
  palette: ["#1f3a3f"],
  flow: 0.85,
  decay: 0.95,
  velClamp: 0.4,
  sharp: 60,
  sourceStrength: 0.1,
  pointerStrength: 0.5,
  simMax: 700,
  mode: "plankton",
  emitterCount: 0,
  tiltScale: 0.5,
  transparent: true,
  lic: true,
  inkTint: [0.32, 0.44, 0.53],
  // 細い線でかすれを出す: 塊を細かく＆畳み込み距離を短く（平均化を減らしてコントラストを出す）
  licLo: 0.35,
  licHi: 0.65,
  strokeMix: 0.95,
  noiseScale: 2.5,
  licStep: 0.0015,
  bands: 2.0,
  licSpeed: 1.4,
  presenceGain: 0.75,
  routeCoreSharp: 1600,
  routeHalo: 0.004,
  routeHaloSharp: 260,
};

const hexToRgb = (hex: string): [number, number, number] => {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

export default function Kaikou() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const enableTiltRef = useRef<() => void>(() => {});

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let w = 0;
    let h = 0;
    let particles: Particle[] = [];
    let sparks: Spark[] = [];
    let emitters: Emitter[] = [];
    let glowSprites: HTMLCanvasElement[] = [];
    let coreSprite: HTMLCanvasElement;
    let sparkSprite: HTMLCanvasElement;
    let surfaceSprite: HTMLCanvasElement;
    let t = 0;
    let raf = 0;

    const gyro = { x: 0, y: 0, tx: 0, ty: 0 };
    const ptr = { x: 0, y: 0, vx: 0, vy: 0, active: false };

    const pot = (x: number, y: number, tt: number, s: number): number =>
      Math.sin(x * 1.6 + tt * 0.2 + s) +
      Math.sin(y * 1.9 - tt * 0.16 + s * 1.6) * 0.9 +
      Math.sin((x + y) * 1.15 + tt * 0.12) * 0.7 +
      Math.sin((x - y) * 2.3 - tt * 0.09 + s * 0.7) * 0.45;

    const spawn = (p: Particle) => {
      const em = emitters[(Math.random() * emitters.length) | 0];
      p.x = em.x + (Math.random() - 0.5) * 40;
      p.y = em.y + (Math.random() - 0.5) * 40;
      p.c = em.c;
      p.life =
        CONFIG.lifeMin + Math.random() * (CONFIG.lifeMax - CONFIG.lifeMin);
    };

    // 中心が白熱、外周が色付き→透明の発光スプライト
    const makeGlow = (hex: string): HTMLCanvasElement => {
      const s = document.createElement("canvas");
      s.width = 64;
      s.height = 64;
      const sc = s.getContext("2d")!;
      const [r, g, b] = hexToRgb(hex);
      const grad = sc.createRadialGradient(32, 32, 0, 32, 32, 32);
      grad.addColorStop(0, "rgba(230,255,255,0.85)");
      grad.addColorStop(0.25, `rgba(${r},${g},${b},0.55)`);
      grad.addColorStop(0.7, `rgba(${r},${g},${b},0.14)`);
      grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
      sc.fillStyle = grad;
      sc.fillRect(0, 0, 64, 64);
      return s;
    };
    const makeDot = (hex: string, soft: number): HTMLCanvasElement => {
      const s = document.createElement("canvas");
      s.width = 32;
      s.height = 32;
      const sc = s.getContext("2d")!;
      const [r, g, b] = hexToRgb(hex);
      const grad = sc.createRadialGradient(16, 16, 0, 16, 16, 16);
      grad.addColorStop(0, `rgba(${r},${g},${b},1)`);
      grad.addColorStop(soft, `rgba(${r},${g},${b},0.5)`);
      grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
      sc.fillStyle = grad;
      sc.fillRect(0, 0, 32, 32);
      return s;
    };
    const makeSurface = (): HTMLCanvasElement => {
      const s = document.createElement("canvas");
      s.width = 512;
      s.height = 512;
      const sc = s.getContext("2d")!;
      const [r, g, b] = hexToRgb(CONFIG.surface);
      const grad = sc.createRadialGradient(256, 256, 0, 256, 256, 256);
      grad.addColorStop(0, `rgba(${r},${g},${b},0.5)`);
      grad.addColorStop(0.5, `rgba(${r},${g},${b},0.14)`);
      grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
      sc.fillStyle = grad;
      sc.fillRect(0, 0, 512, 512);
      return s;
    };

    const setup = () => {
      const r = Math.min(window.devicePixelRatio || 1, 2);
      w = window.innerWidth;
      h = window.innerHeight;
      canvas.width = Math.max(1, Math.floor(w * r));
      canvas.height = Math.max(1, Math.floor(h * r));
      ctx.setTransform(r, 0, 0, r, 0, 0);
      ctx.fillStyle = CONFIG.bg;
      ctx.fillRect(0, 0, w, h);

      // 発生源は左下→右上の斜めの帯に配置（参照のように光の流れが対角にできる）
      emitters = [];
      for (let k = 0; k < CONFIG.emitterCount; k++) {
        const u = CONFIG.emitterCount > 1 ? k / (CONFIG.emitterCount - 1) : 0.5;
        emitters.push({
          x: w * (0.15 + 0.7 * u) + (Math.random() - 0.5) * w * 0.08,
          y: h * (0.85 - 0.62 * u) + (Math.random() - 0.5) * h * 0.08,
          c: k % CONFIG.palette.length,
        });
      }
      particles = [];
      for (let k = 0; k < CONFIG.particleCount; k++) {
        const p: Particle = { x: 0, y: 0, c: 0, life: 0 };
        spawn(p);
        p.life = Math.random() * CONFIG.lifeMax;
        particles.push(p);
      }
      // 散らばるプランクトンの光の粒
      const sparkCount = Math.floor((w * h) / CONFIG.sparkDivisor);
      sparks = [];
      for (let k = 0; k < sparkCount; k++) {
        sparks.push({
          x: Math.random() * w,
          y: Math.random() * h,
          ph: Math.random() * 6.28,
          sp: 0.4 + Math.random() * 1.4,
          r: 0.5 + Math.random() * 1.0,
        });
      }
      glowSprites = CONFIG.palette.map(makeGlow);
      coreSprite = makeDot(CONFIG.core, 0.4);
      sparkSprite = makeDot(CONFIG.spark, 0.5);
      surfaceSprite = makeSurface();
    };

    const frame = () => {
      t += CONFIG.timeStep;
      const sc = CONFIG.fieldScale;
      const ev = CONFIG.fieldEvolve;
      const e = 0.9;

      gyro.x += (gyro.tx - gyro.x) * CONFIG.gyroSmooth;
      gyro.y += (gyro.ty - gyro.y) * CONFIG.gyroSmooth;
      ptr.vx *= 0.9;
      ptr.vy *= 0.9;

      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = CONFIG.trailFade;
      ctx.fillStyle = CONFIG.bg;
      ctx.fillRect(0, 0, w, h);

      // 上部の水面光
      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = 0.05;
      ctx.drawImage(
        surfaceSprite,
        w * 0.5 - w * 0.45,
        -h * 0.28,
        w * 0.9,
        h * 0.7,
      );

      const flowVel = (px: number, py: number): [number, number] => {
        const x = px * sc;
        const y = py * sc;
        const vx =
          pot(x, y + e * sc, t * ev, 3.1) - pot(x, y - e * sc, t * ev, 3.1);
        const vy = -(
          pot(x + e * sc, y, t * ev, 3.1) - pot(x - e * sc, y, t * ev, 3.1)
        );
        const len = Math.hypot(vx, vy) || 1;
        return [vx / len, vy / len];
      };

      // フィラメント（発光の川）
      const gsize = CONFIG.glowSize;
      const csize = CONFIG.coreSize;
      const pr = CONFIG.pointerRadius;
      const pr2 = pr * pr;
      const pf = CONFIG.pointerForce;
      for (const p of particles) {
        const [nx, ny] = flowVel(p.x, p.y);
        let mvx = nx * CONFIG.speed + gyro.x;
        let mvy = ny * CONFIG.speed + gyro.y;
        if (ptr.active) {
          const dx = p.x - ptr.x;
          const dy = p.y - ptr.y;
          const d2 = dx * dx + dy * dy;
          if (d2 < pr2) {
            const f = (1 - Math.sqrt(d2) / pr) * pf;
            mvx += ptr.vx * f;
            mvy += ptr.vy * f;
          }
        }
        p.x += mvx;
        p.y += mvy;
        p.life--;
        if (
          p.life < 0 ||
          p.x < -20 ||
          p.x > w + 20 ||
          p.y < -20 ||
          p.y > h + 20
        ) {
          spawn(p);
          continue;
        }
        ctx.globalAlpha = CONFIG.depositAlpha;
        ctx.drawImage(
          glowSprites[p.c],
          p.x - gsize / 2,
          p.y - gsize / 2,
          gsize,
          gsize,
        );
        ctx.globalAlpha = CONFIG.coreAlpha;
        ctx.drawImage(
          coreSprite,
          p.x - csize / 2,
          p.y - csize / 2,
          csize,
          csize,
        );
      }

      // プランクトンの光の粒（ゆっくり漂い、瞬く）
      const ssize = CONFIG.sparkSize;
      for (const s of sparks) {
        const [nx, ny] = flowVel(s.x, s.y);
        s.x += nx * CONFIG.sparkDrift + gyro.x * 0.3;
        s.y += ny * CONFIG.sparkDrift + gyro.y * 0.3;
        if (s.x < 0) s.x += w;
        else if (s.x > w) s.x -= w;
        if (s.y < 0) s.y += h;
        else if (s.y > h) s.y -= h;
        const a = 0.25 + 0.55 * Math.abs(Math.sin(t * s.sp + s.ph));
        ctx.globalAlpha = a;
        const sz = ssize * s.r;
        ctx.drawImage(sparkSprite, s.x - sz / 2, s.y - sz / 2, sz, sz);
      }

      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
      raf = requestAnimationFrame(frame);
    };

    const onMove = (e: PointerEvent) => {
      if (ptr.active) {
        ptr.vx = e.clientX - ptr.x;
        ptr.vy = e.clientY - ptr.y;
      }
      ptr.x = e.clientX;
      ptr.y = e.clientY;
      ptr.active = true;
    };
    const onLeave = () => {
      ptr.active = false;
      ptr.vx = 0;
      ptr.vy = 0;
    };
    const onOrient = (e: DeviceOrientationEvent) => {
      gyro.tx =
        Math.max(-1, Math.min(1, (e.gamma ?? 0) / 45)) * CONFIG.gyroScale;
      gyro.ty =
        Math.max(-1, Math.min(1, (e.beta ?? 0) / 45)) * CONFIG.gyroScale;
    };

    const DOE = window.DeviceOrientationEvent as unknown as
      | { requestPermission?: () => Promise<string> }
      | undefined;
    const needsPerm = typeof DOE?.requestPermission === "function";
    if (!needsPerm) window.addEventListener("deviceorientation", onOrient);
    enableTiltRef.current = () => {
      if (needsPerm && DOE?.requestPermission) {
        DOE.requestPermission()
          .then((res) => {
            if (res === "granted")
              window.addEventListener("deviceorientation", onOrient);
          })
          .catch(() => {});
      }
    };

    setup();
    const onResize = () => setup();
    window.addEventListener("resize", onResize);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerleave", onLeave);
    raf = requestAnimationFrame(frame);

    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerleave", onLeave);
      window.removeEventListener("deviceorientation", onOrient);
    };
  }, []);

  return (
    <div className="stage">
      <canvas ref={canvasRef} className="scene" />
      <FluidScene config={INK_ROUTES} />
      <button
        type="button"
        className="enable-tilt"
        onClick={() => enableTiltRef.current()}
      >
        傾きを有効化（スマホ）
      </button>
    </div>
  );
}
