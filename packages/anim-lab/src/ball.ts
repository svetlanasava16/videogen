// Минимальная Lottie-анимация (обычно это JSON из After Effects): круг едет слева направо за 60 кадров.
import type { LottieAnimationData } from "@remotion/lottie";
const ease = { i: { x: 0.58, y: 1 }, o: { x: 0.42, y: 0 } };
export const ballJson = {
  v: "5.7.0", fr: 30, ip: 0, op: 61, w: 1080, h: 100, nm: "ball", ddd: 0, assets: [],
  layers: [{
    ddd: 0, ind: 1, ty: 4, nm: "c", sr: 1, ao: 0, ip: 0, op: 61, st: 0, bm: 0,
    ks: { o: { a: 0, k: 100 }, r: { a: 0, k: 0 }, a: { a: 0, k: [0, 0, 0] }, s: { a: 0, k: [100, 100, 100] },
      p: { a: 1, k: [{ ...ease, t: 0, s: [330, 50, 0], to: [0, 0, 0], ti: [0, 0, 0] }, { t: 60, s: [1000, 50, 0] }] } },
    shapes: [{ ty: "gr", nm: "g", it: [
      { ty: "el", d: 1, p: { a: 0, k: [0, 0] }, s: { a: 0, k: [60, 60] }, nm: "e" },
      { ty: "fl", c: { a: 0, k: [0.2, 0.65, 0.65, 1] }, o: { a: 0, k: 100 }, r: 1, nm: "f" },
      { ty: "tr", p: { a: 0, k: [0, 0] }, a: { a: 0, k: [0, 0] }, s: { a: 0, k: [100, 100] }, r: { a: 0, k: 0 }, o: { a: 0, k: 100 } },
    ] }],
  }],
} as unknown as LottieAnimationData;
