import { useEffect, useRef } from 'react'

const CONFIG = {
  bg: '#03060e',
  inkGridCols: 150,
  renderBudget: 3_200_000,
  fieldScale: 4.5,
  fieldEvolve: 0.22,
  licSteps: 14,
  licDt: 0.9,
  bandFreq: 0.5,
  flowSpeed: 2.1,
  licLo: 0.4,
  licHi: 0.72,
  inkTint: [46, 130, 150] as const,
  inkAlpha: 95,
  inkEma: 0.4,
  particleCount: 750,
  particleSpeed: 0.9,
  lifeMin: 300,
  lifeMax: 700,
  depositAlpha: 0.18,
  spriteSize: 20,
  trailFade: 0.028,
  emitterCount: 6,
  gyroScale: 0.55,
  gyroSmooth: 0.08,
  pointerRadius: 12,
  pointerForce: 0.7,
  timeStep: 0.016,
  // カメラ平均色のスタブ（将来: 端末内でカメラ平均色→色コードのみ送信）
  palette: ['#66f7ff', '#3ff0d6', '#8ab4ff', '#ffd489', '#ff86cf', '#b98cff'] as const,
} as const

type Particle = { x: number; y: number; c: number; life: number }
type Emitter = { x: number; y: number; c: number }

const smoothstep = (a: number, b: number, x: number): number => {
  let t = (x - a) / (b - a)
  if (t < 0) t = 0
  if (t > 1) t = 1
  return t * t * (3 - 2 * t)
}

const hexToRgb = (hex: string): [number, number, number] => {
  const n = parseInt(hex.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

export default function Kaikou() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const enableRef = useRef<() => void>(() => {})

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const inkOff = document.createElement('canvas')
    const inkCtx = inkOff.getContext('2d', { willReadFrequently: true })
    const trailOff = document.createElement('canvas')
    const trailCtx = trailOff.getContext('2d')
    if (!inkCtx || !trailCtx) return

    // 各色の発光スプライト（航跡の描画に使う）
    const sprites = CONFIG.palette.map((hex) => {
      const s = document.createElement('canvas')
      s.width = 48
      s.height = 48
      const sc = s.getContext('2d')!
      const [r, g, b] = hexToRgb(hex)
      const grad = sc.createRadialGradient(24, 24, 0, 24, 24, 24)
      grad.addColorStop(0, `rgba(${r},${g},${b},0.95)`)
      grad.addColorStop(0.4, `rgba(${r},${g},${b},0.35)`)
      grad.addColorStop(1, `rgba(${r},${g},${b},0)`)
      sc.fillStyle = grad
      sc.fillRect(0, 0, 48, 48)
      return s
    })

    let w = 0
    let h = 0
    let cols = 0
    let rows = 0
    let ow = 0
    let oh = 0
    let asp = 1
    let VX = new Float32Array(0)
    let VY = new Float32Array(0)
    let NOISE = new Float32Array(0)
    let valA = new Float32Array(0)
    let valEma = new Float32Array(0)
    let inkImg: ImageData | null = null
    let particles: Particle[] = []
    let emitters: Emitter[] = []
    let t = 0
    let raf = 0

    const gyro = { x: 0, y: 0, tx: 0, ty: 0 }
    const ptr = { x: 0, y: 0, vx: 0, vy: 0, active: false }

    const pot = (x: number, y: number, tt: number, s: number): number =>
      Math.sin(x * 1.6 + tt * 0.2 + s) +
      Math.sin(y * 1.9 - tt * 0.16 + s * 1.6) * 0.9 +
      Math.sin((x + y) * 1.15 + tt * 0.12) * 0.7 +
      Math.sin((x - y) * 2.3 - tt * 0.09 + s * 0.7) * 0.45

    const sample = (A: Float32Array, x: number, y: number): number => {
      if (x < 0) x = 0
      else if (x > cols - 1.001) x = cols - 1.001
      if (y < 0) y = 0
      else if (y > rows - 1.001) y = rows - 1.001
      const i = x | 0
      const j = y | 0
      const fx = x - i
      const fy = y - j
      const idx = j * cols + i
      const a = A[idx]
      const b = A[idx + 1]
      const c = A[idx + cols]
      const d = A[idx + cols + 1]
      return a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d * fx * fy
    }

    const spawn = (p: Particle) => {
      const em = emitters[(Math.random() * emitters.length) | 0]
      p.x = em.x + (Math.random() - 0.5) * 4
      p.y = em.y + (Math.random() - 0.5) * 4
      p.c = em.c
      p.life = CONFIG.lifeMin + Math.random() * (CONFIG.lifeMax - CONFIG.lifeMin)
    }

    const setup = () => {
      const r = Math.min(window.devicePixelRatio || 1, 2)
      w = canvas.clientWidth
      h = canvas.clientHeight
      canvas.width = Math.max(1, Math.floor(w * r))
      canvas.height = Math.max(1, Math.floor(h * r))
      ctx.setTransform(r, 0, 0, r, 0, 0)

      cols = CONFIG.inkGridCols
      rows = Math.max(1, Math.round((cols * h) / Math.max(1, w)))
      asp = rows / cols
      const rr = Math.max(1, Math.min(r, Math.sqrt(CONFIG.renderBudget / Math.max(1, w * h))))
      ow = Math.max(1, Math.round(w * rr))
      oh = Math.max(1, Math.round(h * rr))
      const n = cols * rows
      VX = new Float32Array(n)
      VY = new Float32Array(n)
      valA = new Float32Array(n)
      valEma = new Float32Array(n)

      const raw = new Float32Array(n)
      for (let k = 0; k < n; k++) raw[k] = Math.random()
      NOISE = new Float32Array(n)
      for (let j = 0; j < rows; j++) {
        for (let i = 0; i < cols; i++) {
          const il = i > 0 ? i - 1 : i
          const ir = i < cols - 1 ? i + 1 : i
          const ju = j > 0 ? j - 1 : j
          const jd = j < rows - 1 ? j + 1 : j
          NOISE[j * cols + i] =
            (raw[j * cols + i] * 4 +
              raw[j * cols + il] +
              raw[j * cols + ir] +
              raw[ju * cols + i] +
              raw[jd * cols + i]) /
            8
        }
      }

      // 発生源（会場から水中へ落とす光の粒の入口）。周縁に配置。
      emitters = []
      for (let k = 0; k < CONFIG.emitterCount; k++) {
        const a = (k / CONFIG.emitterCount) * Math.PI * 2 + 0.3
        emitters.push({
          x: cols * (0.5 + 0.42 * Math.cos(a)),
          y: rows * (0.5 + 0.42 * Math.sin(a)),
          c: k % CONFIG.palette.length,
        })
      }
      particles = []
      for (let k = 0; k < CONFIG.particleCount; k++) {
        const p: Particle = { x: 0, y: 0, c: 0, life: 0 }
        spawn(p)
        p.life = Math.random() * CONFIG.lifeMax
        particles.push(p)
      }

      inkOff.width = ow
      inkOff.height = oh
      inkImg = inkCtx.createImageData(ow, oh)
      trailOff.width = ow
      trailOff.height = oh
      trailCtx.fillStyle = CONFIG.bg
      trailCtx.fillRect(0, 0, ow, oh)
    }

    const frame = () => {
      t += CONFIG.timeStep
      const fs = CONFIG.fieldScale
      const ev = CONFIG.fieldEvolve
      const e = 0.02

      for (let j = 0; j < rows; j++) {
        for (let i = 0; i < cols; i++) {
          const x = (i / cols) * fs
          const y = (j / rows) * fs * asp
          const vx = pot(x, y + e, t * ev, 3.1) - pot(x, y - e, t * ev, 3.1)
          const vy = -(pot(x + e, y, t * ev, 3.1) - pot(x - e, y, t * ev, 3.1))
          const len = Math.hypot(vx, vy) || 1
          VX[j * cols + i] = vx / len
          VY[j * cols + i] = vy / len
        }
      }

      // Layer A: 墨のLIC媒質（薄い水面のゆらぎ）
      const L = CONFIG.licSteps
      const dt = CONFIG.licDt
      const bf = CONFIG.bandFreq
      const phase = t * CONFIG.flowSpeed
      for (let j = 0; j < rows; j++) {
        for (let i = 0; i < cols; i++) {
          let sum = 0
          let wsum = 0
          let cx = i
          let cy = j
          for (let k = 1; k <= L; k++) {
            cx += sample(VX, cx, cy) * dt
            cy += sample(VY, cx, cy) * dt
            const win = 0.5 * (1 + Math.cos((Math.PI * k) / L))
            const wgt = win * (0.55 + 0.45 * Math.cos(k * bf - phase))
            sum += sample(NOISE, cx, cy) * wgt
            wsum += wgt
          }
          cx = i
          cy = j
          for (let k = 1; k <= L; k++) {
            cx -= sample(VX, cx, cy) * dt
            cy -= sample(VY, cx, cy) * dt
            const win = 0.5 * (1 + Math.cos((Math.PI * k) / L))
            const wgt = win * (0.55 + 0.45 * Math.cos(-k * bf - phase))
            sum += sample(NOISE, cx, cy) * wgt
            wsum += wgt
          }
          valA[j * cols + i] = smoothstep(CONFIG.licLo, CONFIG.licHi, wsum > 0 ? sum / wsum : 0)
        }
      }
      const em = CONFIG.inkEma
      for (let k = 0; k < cols * rows; k++) valEma[k] = valEma[k] * em + valA[k] * (1 - em)

      if (inkImg) {
        const px = inkImg.data
        const sx = cols / ow
        const sy = rows / oh
        const tr = CONFIG.inkTint[0]
        const tg = CONFIG.inkTint[1]
        const tb = CONFIG.inkTint[2]
        for (let Y = 0; Y < oh; Y++) {
          const gy = Y * sy
          const rowo = Y * ow
          for (let X = 0; X < ow; X++) {
            const v = sample(valEma, X * sx, gy)
            const o = (rowo + X) * 4
            px[o] = tr
            px[o + 1] = tg
            px[o + 2] = tb
            px[o + 3] = Math.min(255, v * CONFIG.inkAlpha)
          }
        }
        inkCtx.putImageData(inkImg, 0, 0)
      }

      // ジャイロの緩やかな追従（波＝全体の海流）
      gyro.x += (gyro.tx - gyro.x) * CONFIG.gyroSmooth
      gyro.y += (gyro.ty - gyro.y) * CONFIG.gyroSmooth
      ptr.vx *= 0.9
      ptr.vy *= 0.9

      // Layer B: 光の粒を流れ場＋波で進め、航跡を蓄積
      const sxo = ow / cols
      const syo = oh / rows
      const sp = CONFIG.particleSpeed
      const pr = CONFIG.pointerRadius
      const pr2 = pr * pr
      const pf = CONFIG.pointerForce
      trailCtx.globalCompositeOperation = 'source-over'
      trailCtx.globalAlpha = 1
      trailCtx.fillStyle = `rgba(3,6,14,${CONFIG.trailFade})`
      trailCtx.fillRect(0, 0, ow, oh)
      trailCtx.globalCompositeOperation = 'lighter'
      trailCtx.globalAlpha = CONFIG.depositAlpha
      const size = CONFIG.spriteSize
      for (const p of particles) {
        let vx = sample(VX, p.x, p.y) * sp + gyro.x
        let vy = sample(VY, p.x, p.y) * sp + gyro.y
        if (ptr.active) {
          const dx = p.x - ptr.x
          const dy = p.y - ptr.y
          const d2 = dx * dx + dy * dy
          if (d2 < pr2) {
            const f = (1 - Math.sqrt(d2) / pr) * pf
            vx += ptr.vx * f
            vy += ptr.vy * f
          }
        }
        p.x += vx
        p.y += vy
        p.life--
        if (p.life < 0 || p.x < 0 || p.x > cols || p.y < 0 || p.y > rows) {
          spawn(p)
          continue
        }
        trailCtx.drawImage(sprites[p.c], p.x * sxo - size / 2, p.y * syo - size / 2, size, size)
      }
      trailCtx.globalAlpha = 1

      // 合成
      ctx.globalCompositeOperation = 'source-over'
      ctx.globalAlpha = 1
      ctx.fillStyle = CONFIG.bg
      ctx.fillRect(0, 0, w, h)
      ctx.imageSmoothingEnabled = true
      ctx.drawImage(inkOff, 0, 0, ow, oh, 0, 0, w, h)
      ctx.globalCompositeOperation = 'lighter'
      ctx.drawImage(trailOff, 0, 0, ow, oh, 0, 0, w, h)
      ctx.globalCompositeOperation = 'source-over'

      raf = requestAnimationFrame(frame)
    }

    const toGrid = (clientX: number, clientY: number) => {
      const rect = canvas.getBoundingClientRect()
      return {
        x: ((clientX - rect.left) / rect.width) * cols,
        y: ((clientY - rect.top) / rect.height) * rows,
      }
    }
    const onMove = (evp: PointerEvent) => {
      const g = toGrid(evp.clientX, evp.clientY)
      if (ptr.active) {
        ptr.vx = g.x - ptr.x
        ptr.vy = g.y - ptr.y
      }
      ptr.x = g.x
      ptr.y = g.y
      ptr.active = true
    }
    const onLeave = () => {
      ptr.active = false
      ptr.vx = 0
      ptr.vy = 0
    }
    const onOrient = (evo: DeviceOrientationEvent) => {
      const gamma = evo.gamma ?? 0
      const beta = evo.beta ?? 0
      const cx = Math.max(-1, Math.min(1, gamma / 45))
      const cy = Math.max(-1, Math.min(1, beta / 45))
      gyro.tx = cx * CONFIG.gyroScale
      gyro.ty = cy * CONFIG.gyroScale
    }

    const DOE = window.DeviceOrientationEvent as unknown as
      | { requestPermission?: () => Promise<string> }
      | undefined
    const needsPerm = typeof DOE?.requestPermission === 'function'
    if (!needsPerm) window.addEventListener('deviceorientation', onOrient)
    enableRef.current = () => {
      if (needsPerm && DOE?.requestPermission) {
        DOE.requestPermission()
          .then((res) => {
            if (res === 'granted') window.addEventListener('deviceorientation', onOrient)
          })
          .catch(() => {})
      }
    }

    setup()
    const ro = new ResizeObserver(() => setup())
    ro.observe(canvas)
    canvas.addEventListener('pointermove', onMove)
    canvas.addEventListener('pointerleave', onLeave)
    raf = requestAnimationFrame(frame)

    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
      canvas.removeEventListener('pointermove', onMove)
      canvas.removeEventListener('pointerleave', onLeave)
      window.removeEventListener('deviceorientation', onOrient)
    }
  }, [])

  return (
    <div className="stage">
      <canvas ref={canvasRef} className="scene" />
      <button type="button" className="enable-tilt" onClick={() => enableRef.current()}>
        傾きを有効化（スマホ）
      </button>
    </div>
  )
}
