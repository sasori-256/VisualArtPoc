import { useEffect, useRef, useState } from 'react'
import { makeSketch, type FluidConfig, type FluidInputs } from './curlFlow'

// 墨の経路(LIC)を透過レイヤーとして描く。海溝の光の川の上に重ねて使う。
export default function FluidScene({ config }: { config: FluidConfig }) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const inputsRef = useRef<FluidInputs>({
    px: 0.5,
    py: 0.5,
    active: false,
    tiltX: 0,
    tiltY: 0,
    routeOn: true,
  })
  const [missing, setMissing] = useState(false)

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    if (typeof p5 === 'undefined') {
      setMissing(true)
      return
    }
    const inputs = inputsRef.current
    const instance = new p5(makeSketch(config, inputs), host)

    let gyroActive = false
    const onMove = (e: PointerEvent) => {
      inputs.px = e.clientX / window.innerWidth
      inputs.py = e.clientY / window.innerHeight
      inputs.active = true
      if (!gyroActive) {
        inputs.tiltX = (inputs.px - 0.5) * 2
        inputs.tiltY = (0.5 - inputs.py) * 2
      }
    }
    const onOrient = (e: DeviceOrientationEvent) => {
      gyroActive = true
      inputs.tiltX = Math.max(-1, Math.min(1, (e.gamma ?? 0) / 45))
      inputs.tiltY = Math.max(-1, Math.min(1, (e.beta ?? 0) / 45))
    }
    const DOE = window.DeviceOrientationEvent as unknown as
      | { requestPermission?: () => Promise<string> }
      | undefined
    const needsPerm = typeof DOE?.requestPermission === 'function'
    if (!needsPerm) window.addEventListener('deviceorientation', onOrient)
    window.addEventListener('pointermove', onMove)

    return () => {
      instance.remove()
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('deviceorientation', onOrient)
    }
  }, [config])

  if (missing) return null
  return <div ref={hostRef} className="ink-overlay" />
}
