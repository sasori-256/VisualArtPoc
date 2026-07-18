// p5.js は index.html の CDN からグローバル読み込み（memory.md 準拠）。
// 型は最小限のみ用意する。

declare global {
  type P5 = any

  interface P5Instance {
    remove(): void
  }

  type P5Constructor = new (sketch: (p: P5) => void, node?: HTMLElement) => P5Instance

  const p5: P5Constructor
}

export {}
