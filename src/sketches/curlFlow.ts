// GPU curl-flow エンジン（p5.js WEBGL + ピンポン FBO）
// プロトタイプ(curl-flow-prototype)準拠: カールノイズのポテンシャルから流速を作り、
// セミラグランジュ移流で濃度テクスチャを運ぶ。注入はフラグメントシェーダ内で行う（発生源＋ポインタ）。
// 状態は GPU テクスチャに保持し CPU に読み戻さないため高速で、FBO 解像度でネイティブに描ける。
//
// plankton(lic=true) は水墨表現: 流速FBO→LIC(Line Integral Convolution)で流れに沿った筆致を作り、
// 流体濃度(経路の墨)でプレゼンスを掛ける。すべてGPU。

export type FluidConfig = {
  base: [number, number, number]
  gain: number
  vignette: boolean
  palette: string[]
  flow: number
  decay: number
  velClamp: number
  sharp: number
  sourceStrength: number
  pointerStrength: number
  simMax: number
  mode: 'kaikou' | 'plankton'
  emitterCount: number
  tiltScale: number
  transparent?: boolean
  // --- LIC(水墨)用。plankton で使用 ---
  lic?: boolean
  inkTint?: [number, number, number]
  licLo?: number
  licHi?: number
  strokeMix?: number
  noiseScale?: number
  licStep?: number
  bands?: number
  licSpeed?: number
  presenceGain?: number
  routeCoreSharp?: number
  routeHalo?: number
  routeHaloSharp?: number
}

export type FluidInputs = {
  px: number
  py: number
  active: boolean
  tiltX: number
  tiltY: number
  routeOn: boolean
}

const MAX_SRC = 24
const MAX_SEG = 16

const hexToRgb01 = (hex: string): [number, number, number] => {
  const n = parseInt(hex.slice(1), 16)
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
}

const VERT = `
precision highp float;
attribute vec3 aPosition;
attribute vec2 aTexCoord;
varying vec2 vUv;
void main(){
  vUv = aTexCoord;
  gl_Position = vec4(aTexCoord * 2.0 - 1.0, 0.0, 1.0);
}`

const SNOISE = `
vec3 mod289(vec3 x){return x - floor(x*(1.0/289.0))*289.0;}
vec4 mod289(vec4 x){return x - floor(x*(1.0/289.0))*289.0;}
vec4 permute(vec4 x){return mod289(((x*34.0)+1.0)*x);}
vec4 taylorInvSqrt(vec4 r){return 1.79284291400159 - 0.85373472095314*r;}
float snoise(vec3 v){
  const vec2 C = vec2(1.0/6.0, 1.0/3.0);
  const vec4 D = vec4(0.0, 0.5, 1.0, 2.0);
  vec3 i  = floor(v + dot(v, C.yyy));
  vec3 x0 = v - i + dot(i, C.xxx);
  vec3 g = step(x0.yzx, x0.xyz);
  vec3 l = 1.0 - g;
  vec3 i1 = min(g.xyz, l.zxy);
  vec3 i2 = max(g.xyz, l.zxy);
  vec3 x1 = x0 - i1 + C.xxx;
  vec3 x2 = x0 - i2 + C.yyy;
  vec3 x3 = x0 - D.yyy;
  i = mod289(i);
  vec4 p = permute(permute(permute(
             i.z + vec4(0.0, i1.z, i2.z, 1.0))
           + i.y + vec4(0.0, i1.y, i2.y, 1.0))
           + i.x + vec4(0.0, i1.x, i2.x, 1.0));
  float n_ = 0.142857142857;
  vec3 ns = n_ * D.wyz - D.xzx;
  vec4 j = p - 49.0 * floor(p * ns.z * ns.z);
  vec4 x_ = floor(j * ns.z);
  vec4 y_ = floor(j - 7.0 * x_);
  vec4 x = x_ * ns.x + ns.yyyy;
  vec4 y = y_ * ns.x + ns.yyyy;
  vec4 h = 1.0 - abs(x) - abs(y);
  vec4 b0 = vec4(x.xy, y.xy);
  vec4 b1 = vec4(x.zw, y.zw);
  vec4 s0 = floor(b0)*2.0 + 1.0;
  vec4 s1 = floor(b1)*2.0 + 1.0;
  vec4 sh = -step(h, vec4(0.0));
  vec4 a0 = b0.xzyw + s0.xzyw*sh.xxyy;
  vec4 a1 = b1.xzyw + s1.xzyw*sh.zzww;
  vec3 p0 = vec3(a0.xy, h.x);
  vec3 p1 = vec3(a0.zw, h.y);
  vec3 p2 = vec3(a1.xy, h.z);
  vec3 p3 = vec3(a1.zw, h.w);
  vec4 norm = taylorInvSqrt(vec4(dot(p0,p0), dot(p1,p1), dot(p2,p2), dot(p3,p3)));
  p0*=norm.x; p1*=norm.y; p2*=norm.z; p3*=norm.w;
  vec4 m = max(0.6 - vec4(dot(x0,x0), dot(x1,x1), dot(x2,x2), dot(x3,x3)), 0.0);
  m = m*m;
  return 42.0 * dot(m*m, vec4(dot(p0,x0), dot(p1,x1), dot(p2,x2), dot(p3,x3)));
}`

// ポテンシャル（カールノイズ）。sim / vel で共通利用。
const POTENTIAL = `
vec2 A(vec2 uv){ return vec2(uv.x * uAspect, uv.y); }
float potential(vec2 uv){
  vec2 a = A(uv);
  float t = uTime * 0.16;
  float n = snoise(vec3(a * 3.0, t));
  n += 0.5 * snoise(vec3(a * 6.0 + 11.3, t * 1.4));
  n += dot(a, uTilt) * 1.2;
  return n;
}
vec2 curlVel(vec2 uv){
  float e = 0.0016;
  float pXp = potential(uv + vec2(e, 0.0));
  float pXm = potential(uv - vec2(e, 0.0));
  float pYp = potential(uv + vec2(0.0, e));
  float pYm = potential(uv - vec2(0.0, e));
  return vec2(pYp - pYm, -(pXp - pXm));
}`

const SIM_FRAG = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uState;
uniform float uTime, uAspect, uFlow, uDecay, uVelClamp, uSharp;
uniform vec2 uTilt;
uniform vec2 uPointer;
uniform vec3 uPointerCol;
uniform float uPointerOn, uPointerStr;
uniform vec2 uSrc[${MAX_SRC}];
uniform vec3 uSrcCol[${MAX_SRC}];
uniform int uSrcCount;
uniform float uSrcStr;
${SNOISE}
${POTENTIAL}
float bump(vec2 uv, vec2 c){ float d = distance(A(uv), A(c)); return exp(-d * d * uSharp); }
void main(){
  vec2 uv = vUv;
  vec2 vel = curlVel(uv);
  float vl = length(vel);
  if (vl > uVelClamp) vel *= uVelClamp / vl;
  vec2 prevUv = uv - vel * uFlow;
  vec3 prev = texture2D(uState, clamp(prevUv, 0.0, 1.0)).rgb;
  vec3 ink = vec3(0.0);
  for (int i = 0; i < ${MAX_SRC}; i++) {
    if (i >= uSrcCount) break;
    float b = bump(uv, uSrc[i]);
    ink += uSrcCol[i] * b * uSrcStr;
  }
  float pb = bump(uv, uPointer) * uPointerOn;
  ink += uPointerCol * pb * uPointerStr;
  vec3 col = prev * uDecay + ink;
  gl_FragColor = vec4(col, 1.0);
}`

// 流速場を RG に格納（符号を 0..1 にリマップして RGBA8 でも安全に）
const VEL_FRAG = `
precision highp float;
varying vec2 vUv;
uniform float uTime, uAspect;
uniform vec2 uTilt;
${SNOISE}
${POTENTIAL}
void main(){
  vec2 vel = curlVel(vUv);
  float l = length(vel);
  vec2 n = l > 1e-6 ? vel / l : vec2(0.0);
  gl_FragColor = vec4(n * 0.5 + 0.5, 0.0, 1.0);
}`

const DISP_FRAG = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uState;
uniform vec3 uBase;
uniform float uGain, uVignette;
void main(){
  vec3 d = texture2D(uState, vUv).rgb;
  vec3 col = uBase + d * uGain;
  col = vec3(1.0) - exp(-col);
  float vig = smoothstep(1.25, 0.25, length(vUv - 0.5) * 1.4);
  col *= mix(1.0 - 0.18 * uVignette, 1.0, vig);
  gl_FragColor = vec4(col, 1.0);
}`

// LIC 表示（旧CPU版の再現）:
//  - プレゼンス = 経路(道筋)の距離グロー（芯＋ハロー）。流体ダイではないので画面は埋まらない。
//  - その上に、流速に沿ってノイズを畳み込んだ LIC の筆致を乗せる。
//  - マットなフラット合成（グロー無し）。
const DISP_LIC_FRAG = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uVel, uNoise;
uniform vec3 uBase, uInk;
uniform float uGain, uLo, uHi, uMix, uStep, uNoiseScale, uBands, uPhase, uPresenceGain;
uniform float uAspect, uCoreSharp, uHalo, uHaloSharp;
uniform vec2 uSegA[${MAX_SEG}];
uniform vec2 uSegB[${MAX_SEG}];
uniform int uSegCount;
uniform vec2 uPointer;
uniform float uPointerOn;
vec2 A(vec2 uv){ return vec2(uv.x * uAspect, uv.y); }
float sampleNoise(vec2 p){ return texture2D(uNoise, fract(p * uNoiseScale)).r; }
vec2 velAt(vec2 p){ return texture2D(uVel, clamp(p, 0.0, 1.0)).xy * 2.0 - 1.0; }
float falloff(float d){
  return exp(-d * d * uCoreSharp) + uHalo * exp(-d * d * uHaloSharp);
}
// 点ではなく線分への距離で測る（点だと芯を鋭くしたとき道筋が分断される）
float distSeg(vec2 p, vec2 a, vec2 b){
  vec2 ab = b - a;
  float l2 = dot(ab, ab);
  float t = l2 > 0.0 ? clamp(dot(p - a, ab) / l2, 0.0, 1.0) : 0.0;
  return distance(p, a + ab * t);
}
float routeGlow(vec2 uv){
  vec2 p = A(uv);
  float best = 10.0;
  for (int i = 0; i < ${MAX_SEG}; i++) {
    if (i >= uSegCount) break;
    best = min(best, distSeg(p, A(uSegA[i]), A(uSegB[i])));
  }
  float g = uSegCount > 0 ? falloff(best) : 0.0;
  float dp = distance(p, A(uPointer));
  g += falloff(dp) * uPointerOn;
  return g;
}
void main(){
  vec2 uv = vUv;
  float sum = 0.0, wsum = 0.0;
  vec2 pos = uv;
  for (int i = 1; i <= 10; i++) {
    vec2 v = velAt(pos);
    pos += v * uStep;
    float fi = float(i);
    float win = 0.5 * (1.0 + cos(3.14159 * fi / 10.0));
    float w = win * (0.55 + 0.45 * cos(fi * uBands - uPhase));
    sum += sampleNoise(pos) * w; wsum += w;
  }
  pos = uv;
  for (int i = 1; i <= 10; i++) {
    vec2 v = velAt(pos);
    pos -= v * uStep;
    float fi = float(i);
    float win = 0.5 * (1.0 + cos(3.14159 * fi / 10.0));
    float w = win * (0.55 + 0.45 * cos(-fi * uBands - uPhase));
    sum += sampleNoise(pos) * w; wsum += w;
  }
  float licv = wsum > 0.0 ? sum / wsum : 0.0;
  float stroke = smoothstep(uLo, uHi, licv);
  float presence = clamp(routeGlow(uv) * uPresenceGain, 0.0, 1.0);
  float val = clamp(presence * (1.0 - uMix + uMix * stroke) * uGain, 0.0, 1.0);
  // 筆致の濃さで墨の明度も変える（濃淡が出る。alphaだけだと単色の膜に見える）
  vec3 ink = uInk * (0.45 + 0.75 * stroke);
  // 透過出力: 墨のある所だけ不透明。下の光の川レイヤーが透ける。
  gl_FragColor = vec4(ink, val);
}`

export function makeSketch(config: FluidConfig, inputs: FluidInputs) {
  const pal = config.palette.map(hexToRgb01)
  const inkTint = config.inkTint ?? [0.78, 0.9, 0.95]
  const licLo = config.licLo ?? 0.42
  const licHi = config.licHi ?? 0.72
  const strokeMix = config.strokeMix ?? 0.72
  const noiseScale = config.noiseScale ?? 4.0
  const licStep = config.licStep ?? 0.006
  const bands = config.bands ?? 6.0
  const licSpeed = config.licSpeed ?? 2.0
  const presenceGain = config.presenceGain ?? 1.2
  const routeCoreSharp = config.routeCoreSharp ?? 150
  const routeHalo = config.routeHalo ?? 0.5
  const routeHaloSharp = config.routeHaloSharp ?? 30

  return (p: P5) => {
    let simShader: P5
    let dispShader: P5
    let velShader: P5
    let licShader: P5
    let fboA: P5
    let fboB: P5
    let velFbo: P5
    let noiseGfx: P5
    let simW = 1
    let simH = 1
    const srcPos: number[] = new Array(MAX_SRC * 2).fill(0)
    const srcCol: number[] = new Array(MAX_SRC * 3).fill(0)
    let srcCount = 0
    const segA: number[] = new Array(MAX_SEG * 2).fill(0)
    const segB: number[] = new Array(MAX_SEG * 2).fill(0)
    let segCount = 0

    const computeSim = () => {
      const ar = p.width / p.height
      if (ar >= 1) {
        simW = config.simMax
        simH = Math.max(1, Math.round(config.simMax / ar))
      } else {
        simH = config.simMax
        simW = Math.max(1, Math.round(config.simMax * ar))
      }
    }

    const buildSources = () => {
      const pts: Array<[number, number, number]> = []
      if (config.mode === 'kaikou') {
        for (let k = 0; k < config.emitterCount; k++) {
          const a = (k / config.emitterCount) * Math.PI * 2 + 0.3
          pts.push([0.5 + 0.4 * Math.cos(a), 0.5 + 0.4 * Math.sin(a), k])
        }
      } else {
        // 経路（道筋）: 折れ線として作り、線分も作る（LIC のプレゼンスは線分距離で測る）
        segCount = 0
        const routes = 2
        for (let a = 0; a < routes; a++) {
          const sx = Math.random()
          const sy = Math.random()
          const dx = 0.58 - sx
          const dy = 0.5 - sy
          const steps = 6
          const line: Array<[number, number]> = []
          for (let s = 0; s <= steps; s++) {
            const u = s / steps
            const px = sx + dx * u
            const py = sy + dy * u
            line.push([px, py])
            pts.push([px, py, a])
          }
          for (let s = 0; s < line.length - 1 && segCount < MAX_SEG; s++) {
            segA[segCount * 2] = line[s][0]
            segA[segCount * 2 + 1] = line[s][1]
            segB[segCount * 2] = line[s + 1][0]
            segB[segCount * 2 + 1] = line[s + 1][1]
            segCount++
          }
        }
      }
      srcCount = Math.min(pts.length, MAX_SRC)
      for (let i = 0; i < srcCount; i++) {
        const [x, y, c] = pts[i]
        srcPos[i * 2] = x
        srcPos[i * 2 + 1] = y
        const col = pal[c % pal.length]
        srcCol[i * 3] = col[0]
        srcCol[i * 3 + 1] = col[1]
        srcCol[i * 3 + 2] = col[2]
      }
    }

    // 低周波のブロブ状ノイズ。小さいランダムを平滑拡大して作る（高周波ホワイトノイズだとLICが砂嵐になる）。
    const makeNoise = () => {
      const N = 40
      const small = p.createGraphics(N, N)
      small.pixelDensity(1)
      small.loadPixels()
      for (let i = 0; i < N * N; i++) {
        const v = Math.floor(Math.random() * 256)
        small.pixels[i * 4] = v
        small.pixels[i * 4 + 1] = v
        small.pixels[i * 4 + 2] = v
        small.pixels[i * 4 + 3] = 255
      }
      small.updatePixels()
      const g = p.createGraphics(256, 256)
      g.pixelDensity(1)
      g.image(small, 0, 0, 256, 256)
      return g
    }

    p.setup = () => {
      p.pixelDensity(1)
      p.createCanvas(p.windowWidth, p.windowHeight, p.WEBGL)
      p.noStroke()
      computeSim()
      const opt = { width: simW, height: simH, density: 1, textureFiltering: p.LINEAR }
      fboA = p.createFramebuffer(opt)
      fboB = p.createFramebuffer(opt)
      simShader = p.createShader(VERT, SIM_FRAG)
      dispShader = p.createShader(VERT, DISP_FRAG)
      if (config.lic) {
        velFbo = p.createFramebuffer(opt)
        velShader = p.createShader(VERT, VEL_FRAG)
        licShader = p.createShader(VERT, DISP_LIC_FRAG)
        noiseGfx = makeNoise()
      }
      buildSources()
    }

    p.draw = () => {
      const tiltU = [inputs.tiltX * config.tiltScale, inputs.tiltY * config.tiltScale]
      const aspect = p.width / p.height
      const time = p.millis() / 1000

      // --- LIC(水墨): 経路グロー + 流速に沿った筆致。移流ダイは使わない ---
      if (config.lic) {
        velFbo.begin()
        p.shader(velShader)
        velShader.setUniform('uTime', time)
        velShader.setUniform('uAspect', aspect)
        velShader.setUniform('uTilt', tiltU)
        p.plane(p.width, p.height)
        velFbo.end()

        if (config.transparent) p.clear()
        p.shader(licShader)
        licShader.setUniform('uVel', velFbo)
        licShader.setUniform('uNoise', noiseGfx)
        licShader.setUniform('uAspect', aspect)
        licShader.setUniform('uBase', config.base)
        licShader.setUniform('uInk', inkTint)
        licShader.setUniform('uGain', config.gain)
        licShader.setUniform('uLo', licLo)
        licShader.setUniform('uHi', licHi)
        licShader.setUniform('uMix', strokeMix)
        licShader.setUniform('uStep', licStep)
        licShader.setUniform('uNoiseScale', noiseScale)
        licShader.setUniform('uBands', bands)
        licShader.setUniform('uPhase', time * licSpeed)
        licShader.setUniform('uPresenceGain', presenceGain)
        licShader.setUniform('uCoreSharp', routeCoreSharp)
        licShader.setUniform('uHalo', routeHalo)
        licShader.setUniform('uHaloSharp', routeHaloSharp)
        licShader.setUniform('uSegA', segA)
        licShader.setUniform('uSegB', segB)
        licShader.setUniform('uSegCount', inputs.routeOn ? segCount : 0)
        licShader.setUniform('uPointer', [inputs.px, 1 - inputs.py])
        licShader.setUniform('uPointerOn', inputs.active ? 1 : 0)
        p.plane(p.width, p.height)
        return
      }

      // --- 濃度の移流（ピンポン。非LIC経路。現状は未使用） ---
      fboB.begin()
      p.shader(simShader)
      simShader.setUniform('uState', fboA)
      simShader.setUniform('uTime', time)
      simShader.setUniform('uAspect', aspect)
      simShader.setUniform('uFlow', config.flow)
      simShader.setUniform('uDecay', config.decay)
      simShader.setUniform('uVelClamp', config.velClamp)
      simShader.setUniform('uSharp', config.sharp)
      simShader.setUniform('uTilt', tiltU)
      simShader.setUniform('uPointer', [inputs.px, 1 - inputs.py])
      simShader.setUniform('uPointerOn', inputs.active ? 1 : 0)
      simShader.setUniform('uPointerStr', config.pointerStrength)
      simShader.setUniform('uPointerCol', pal[Math.floor(p.millis() / 700) % pal.length])
      simShader.setUniform('uSrc', srcPos)
      simShader.setUniform('uSrcCol', srcCol)
      simShader.setUniform('uSrcCount', config.mode === 'plankton' && !inputs.routeOn ? 0 : srcCount)
      simShader.setUniform('uSrcStr', config.sourceStrength)
      p.plane(p.width, p.height)
      fboB.end()

      const tmp = fboA
      fboA = fboB
      fboB = tmp

      if (config.lic) {
        // --- 流速場を描く ---
        velFbo.begin()
        p.shader(velShader)
        velShader.setUniform('uTime', time)
        velShader.setUniform('uAspect', aspect)
        velShader.setUniform('uTilt', tiltU)
        p.plane(p.width, p.height)
        velFbo.end()

        // --- LIC 表示 ---
        p.shader(licShader)
        licShader.setUniform('uState', fboA)
        licShader.setUniform('uVel', velFbo)
        licShader.setUniform('uNoise', noiseGfx)
        licShader.setUniform('uBase', config.base)
        licShader.setUniform('uInk', inkTint)
        licShader.setUniform('uGain', config.gain)
        licShader.setUniform('uLo', licLo)
        licShader.setUniform('uHi', licHi)
        licShader.setUniform('uMix', strokeMix)
        licShader.setUniform('uStep', licStep)
        licShader.setUniform('uNoiseScale', noiseScale)
        licShader.setUniform('uBands', bands)
        licShader.setUniform('uPhase', time * licSpeed)
        licShader.setUniform('uPresenceGain', presenceGain)
        p.plane(p.width, p.height)
      } else {
        p.shader(dispShader)
        dispShader.setUniform('uState', fboA)
        dispShader.setUniform('uBase', config.base)
        dispShader.setUniform('uGain', config.gain)
        dispShader.setUniform('uVignette', config.vignette ? 1 : 0)
        p.plane(p.width, p.height)
      }
    }

    p.windowResized = () => {
      p.resizeCanvas(p.windowWidth, p.windowHeight)
      computeSim()
      fboA.resize(simW, simH)
      fboB.resize(simW, simH)
      if (config.lic) velFbo.resize(simW, simH)
    }
  }
}
