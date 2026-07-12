import { useEffect, useRef, useState } from 'react'

const CONFIG = {
  bg: '#03050c',
  ink: [196, 228, 236] as const,
  gridCols: 200,
  renderBudget: 3_600_000,
  fieldScale: 5.0,
  fieldEvolve: 0.18,
  licSteps: 16,
  licDt: 0.9,
  bandFreq: 0.5,
  flowSpeed: 2.2,
  contrastLo: 0.38,
  contrastHi: 0.74,
  sharpLo: 0.3,
  sharpHi: 0.56,
  routeCount: 4,
  routeCore: 2.2,
  routeHalo: 7.0,
  routeHaloAmp: 0.4,
  spreadAdvect: 0.6,
  spreadDecay: 0.96,
  spreadInject: 0.16,
  stampRadius: 4.5,
  stampAmp: 0.85,
  strokeMix: 0.72,
  temporalEma: 0.4,
  inkAlpha: 245,
  starDivisor: 3200,
  timeStep: 0.016,
} as const

type Mode = 'route' | 'mouse'
type Star = {
  x: number
  y: number
  r: number
  base: number
  ph: number
  sp: number
  col: string
}
type Pt = { x: number; y: number }

const smoothstep = (a: number, b: number, x: number): number => {
  let t = (x - a) / (b - a)
  if (t < 0) t = 0
  if (t > 1) t = 1
  return t * t * (3 - 2 * t)
}

const distSeg = (
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number => {
  const dx = bx - ax
  const dy = by - ay
  const l2 = dx * dx + dy * dy
  let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0
  if (t < 0) t = 0
  else if (t > 1) t = 1
  const qx = ax + dx * t
  const qy = ay + dy * t
  return Math.hypot(px - qx, py - qy)
}

export default function DeepSeaPlankton() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const modeRef = useRef<Mode>('route')
  const dirtyRef = useRef(false)
  const [mode, setMode] = useState<Mode>('route')

  const toggleMode = () => {
    const m: Mode = modeRef.current === 'route' ? 'mouse' : 'route'
    modeRef.current = m
    dirtyRef.current = true
    setMode(m)
  }

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const off = document.createElement('canvas')
    const octx = off.getContext('2d', { willReadFrequently: true })
    if (!octx) return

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
    let routeSrc = new Float32Array(0)
    let RD = new Float32Array(0)
    let RT = new Float32Array(0)
    let valA = new Float32Array(0)
    let valEma = new Float32Array(0)
    let img: ImageData | null = null
    let stars: Star[] = []
    let t = 0
    let raf = 0
    let lpx = 0
    let lpy = 0
    let hasLast = false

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

    // 合成の経路（道筋）。将来 GeoIP/ASN の実経路に差し替える。
    const makeRoutes = (): Pt[][] => {
      const dst = { x: cols * 0.6, y: rows * 0.48 }
      const routes: Pt[][] = []
      for (let a = 0; a < CONFIG.routeCount; a++) {
        const side = Math.floor(Math.random() * 3)
        let sx: number
        let sy: number
        if (side === 0) {
          sx = 0
          sy = Math.random() * rows
        } else if (side === 1) {
          sx = Math.random() * cols * 0.5
          sy = 0
        } else {
          sx = Math.random() * cols * 0.5
          sy = rows
        }
        const dirx = dst.x - sx
        const diry = dst.y - sy
        const dl = Math.hypot(dirx, diry) || 1
        const pxn = -diry / dl
        const pyn = dirx / dl
        const seed = Math.random() * 6.28
        const steps = 7
        const poly: Pt[] = []
        for (let k = 0; k <= steps; k++) {
          const u = k / steps
          const amp = Math.sin(Math.PI * u) * (rows * 0.18) * Math.sin(seed + u * 3.0)
          poly.push({ x: sx + dirx * u + pxn * amp, y: sy + diry * u + pyn * amp })
        }
        routes.push(poly)
      }
      return routes
    }

    const buildRouteSource = (routes: Pt[][]) => {
      const cw = CONFIG.routeCore
      const hwd = CONFIG.routeHalo
      const ha = CONFIG.routeHaloAmp
      for (let j = 0; j < rows; j++) {
        for (let i = 0; i < cols; i++) {
          let best = 1e9
          for (const poly of routes) {
            for (let s = 0; s < poly.length - 1; s++) {
              const d = distSeg(i, j, poly[s].x, poly[s].y, poly[s + 1].x, poly[s + 1].y)
              if (d < best) best = d
            }
          }
          const core = Math.exp(-(best * best) / (2 * cw * cw))
          const halo = ha * Math.exp(-(best * best) / (2 * hwd * hwd))
          routeSrc[j * cols + i] = Math.min(1, core + halo)
        }
      }
    }

    const stamp = (gx: number, gy: number) => {
      const R = CONFIG.stampRadius
      const sig = R * 0.5
      const R2 = R * R
      const i0 = Math.max(0, Math.floor(gx - R))
      const i1 = Math.min(cols - 1, Math.ceil(gx + R))
      const j0 = Math.max(0, Math.floor(gy - R))
      const j1 = Math.min(rows - 1, Math.ceil(gy + R))
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const dx = i - gx
          const dy = j - gy
          const d2 = dx * dx + dy * dy
          if (d2 > R2) continue
          let v = RD[j * cols + i] + CONFIG.stampAmp * Math.exp(-d2 / (2 * sig * sig))
          if (v > 1.3) v = 1.3
          RD[j * cols + i] = v
        }
      }
    }

    const setup = () => {
      const r = Math.min(window.devicePixelRatio || 1, 2)
      w = canvas.clientWidth
      h = canvas.clientHeight
      canvas.width = Math.max(1, Math.floor(w * r))
      canvas.height = Math.max(1, Math.floor(h * r))
      ctx.setTransform(r, 0, 0, r, 0, 0)

      cols = CONFIG.gridCols
      rows = Math.max(1, Math.round((cols * h) / Math.max(1, w)))
      asp = rows / cols
      // 出力（オフスクリーン）解像度: デバイス解像度に合わせつつ負荷上限でクランプ
      const rr = Math.max(1, Math.min(r, Math.sqrt(CONFIG.renderBudget / Math.max(1, w * h))))
      ow = Math.max(1, Math.round(w * rr))
      oh = Math.max(1, Math.round(h * rr))
      const n = cols * rows
      VX = new Float32Array(n)
      VY = new Float32Array(n)
      routeSrc = new Float32Array(n)
      RD = new Float32Array(n)
      RT = new Float32Array(n)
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

      buildRouteSource(makeRoutes())
      if (modeRef.current === 'route') RD.set(routeSrc)
      hasLast = false

      off.width = ow
      off.height = oh
      img = octx.createImageData(ow, oh)

      const count = Math.floor((w * h) / CONFIG.starDivisor)
      stars = []
      for (let k = 0; k < count; k++) {
        const br = Math.random()
        stars.push({
          x: Math.random() * w,
          y: Math.random() * h,
          r: br > 0.9 ? 2.4 : br > 0.6 ? 1.7 : 1.2,
          base: 0.3 + br * 0.6,
          ph: Math.random() * 6.28,
          sp: 0.3 + Math.random() * 0.9,
          col: br > 0.85 ? '#eaf9ff' : br > 0.5 ? '#a6e8f4' : '#68cadb',
        })
      }
    }

    const frame = () => {
      t += CONFIG.timeStep
      const routeMode = modeRef.current === 'route'

      if (dirtyRef.current) {
        dirtyRef.current = false
        if (routeMode) RD.set(routeSrc)
        else RD.fill(0)
        valEma.fill(0)
        hasLast = false
      }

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

      const vc = CONFIG.spreadAdvect
      const dec = CONFIG.spreadDecay
      const inj = CONFIG.spreadInject
      for (let j = 0; j < rows; j++) {
        for (let i = 0; i < cols; i++) {
          const idx = j * cols + i
          const nx = VX[idx]
          const ny = VY[idx]
          let d = sample(RD, i - nx * vc, j - ny * vc) * dec
          if (routeMode) d += routeSrc[idx] * inj
          if (d > 1.3) d = 1.3
          RT[idx] = d
        }
      }
      const swap = RD
      RD = RT
      RT = swap

      const L = CONFIG.licSteps
      const dt = CONFIG.licDt
      const bf = CONFIG.bandFreq
      const phase = t * CONFIG.flowSpeed
      const lo = CONFIG.contrastLo
      const hi = CONFIG.contrastHi
      const sm = CONFIG.strokeMix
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
          const stroke = smoothstep(lo, hi, wsum > 0 ? sum / wsum : 0)
          let pres = RD[j * cols + i]
          if (pres > 1) pres = 1
          valA[j * cols + i] = pres * (1 - sm + sm * stroke)
        }
      }

      // 時間方向のみ軽く平滑（空間はぼかさない＝エッジは保つ）
      const em = CONFIG.temporalEma
      for (let k = 0; k < cols * rows; k++) {
        valEma[k] = valEma[k] * em + valA[k] * (1 - em)
      }

      // 出力解像度で拡大サンプリングしてからコントラスト曲線を適用（くっきり＋アンチエイリアス）
      const px = img ? img.data : null
      if (px) {
        const sLo = CONFIG.sharpLo
        const sHi = CONFIG.sharpHi
        const sx = cols / ow
        const sy = rows / oh
        for (let Y = 0; Y < oh; Y++) {
          const gy = Y * sy
          const row = Y * ow
          for (let X = 0; X < ow; X++) {
            const v = sample(valEma, X * sx, gy)
            const a = smoothstep(sLo, sHi, v)
            const o = (row + X) * 4
            px[o] = CONFIG.ink[0]
            px[o + 1] = CONFIG.ink[1]
            px[o + 2] = CONFIG.ink[2]
            px[o + 3] = Math.min(255, a * CONFIG.inkAlpha)
          }
        }
        octx.putImageData(img as ImageData, 0, 0)
      }

      ctx.globalCompositeOperation = 'source-over'
      ctx.globalAlpha = 1
      ctx.fillStyle = CONFIG.bg
      ctx.fillRect(0, 0, w, h)
      ctx.imageSmoothingEnabled = true
      ctx.drawImage(off, 0, 0, ow, oh, 0, 0, w, h)

      for (const s of stars) {
        const a = s.base * (0.7 + 0.3 * Math.sin(t * s.sp + s.ph))
        ctx.globalAlpha = a
        ctx.fillStyle = s.col
        ctx.beginPath()
        ctx.arc(s.x, s.y, s.r, 0, 6.2832)
        ctx.fill()
      }
      ctx.globalAlpha = 1

      raf = requestAnimationFrame(frame)
    }

    const toGrid = (clientX: number, clientY: number): Pt => {
      const rect = canvas.getBoundingClientRect()
      return {
        x: ((clientX - rect.left) / rect.width) * cols,
        y: ((clientY - rect.top) / rect.height) * rows,
      }
    }
    const onMove = (ev: PointerEvent) => {
      if (modeRef.current !== 'mouse') return
      const g = toGrid(ev.clientX, ev.clientY)
      if (hasLast) {
        const dx = g.x - lpx
        const dy = g.y - lpy
        const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy)))
        for (let s = 1; s <= steps; s++) stamp(lpx + (dx * s) / steps, lpy + (dy * s) / steps)
      } else {
        stamp(g.x, g.y)
      }
      lpx = g.x
      lpy = g.y
      hasLast = true
    }
    const onLeave = () => {
      hasLast = false
    }
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'm' || ev.key === 'M') toggleMode()
    }

    setup()
    const ro = new ResizeObserver(() => setup())
    ro.observe(canvas)
    canvas.addEventListener('pointermove', onMove)
    canvas.addEventListener('pointerleave', onLeave)
    window.addEventListener('keydown', onKey)
    raf = requestAnimationFrame(frame)

    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
      canvas.removeEventListener('pointermove', onMove)
      canvas.removeEventListener('pointerleave', onLeave)
      window.removeEventListener('keydown', onKey)
    }
  }, [])

  return (
    <div className="stage">
      <canvas ref={canvasRef} className="scene" />
      <button type="button" className="mode-toggle" onClick={toggleMode}>
        {mode === 'route' ? '経路モード' : 'マウスモード'}（M で切替）
      </button>
    </div>
  )
}
