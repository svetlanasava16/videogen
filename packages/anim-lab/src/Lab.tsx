// Одна и та же задача для каждой библиотеки: провести шарик слева направо за 2 с (0..1).
// В видео время задаёт номер кадра, поэтому берём только режимы, где позицию можно получить для любого t.
import { useEffect, useMemo, useRef } from "react";
import { AbsoluteFill, useCurrentFrame, useVideoConfig } from "remotion";
import { Lottie } from "@remotion/lottie";
import { interpolate as motionInterpolate, easeInOut } from "motion";
import { createTimeline } from "animejs";
import { Easing, Group, Tween } from "@tweenjs/tween.js";
import { interpolate as shiftyInterpolate } from "shifty";
import Two from "two.js";
import { ballJson } from "./ball";

const MS = 2000;
const X0 = 330, X1 = 1000;

const withMotion = (ms: number) => motionInterpolate([0, MS], [0, 1], { ease: easeInOut })(ms);

const withAnime = (ms: number) => {
  const o = { v: 0 };
  createTimeline({ autoplay: false }).add(o, { v: 1, duration: MS, ease: "inOutQuad" }).seek(ms);
  return o.v;
};

const withTween = (ms: number) => {
  const o = { v: 0 };
  const g = new Group();
  g.add(new Tween(o).to({ v: 1 }, MS).easing(Easing.Quadratic.InOut).start(0));
  g.update(ms);
  return o.v;
};

const withShifty = (ms: number) => Number(shiftyInterpolate({ v: 0 }, { v: 1 }, Math.min(1, ms / MS), "easeInOutQuad").v);

const TwoBall: React.FC<{ v: number; y: number }> = ({ v, y }) => {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const two = new Two({ type: Two.Types.svg, width: 1080, height: 100 }).appendTo(ref.current!);
    const c = two.makeCircle(X0 + (X1 - X0) * v, 50, 30);
    c.fill = "#8e5bd0"; c.noStroke();
    two.update();
    return () => { ref.current?.replaceChildren(); };
  }, [v]);
  return <div ref={ref} style={{ position: "absolute", top: y - 50, left: 0 }} />;
};

export const Lab: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const ms = (frame / fps) * 1000;
  const rows = useMemo(() => [
    ["Motion", withMotion(ms), "#e2574c"],
    ["Anime.js", withAnime(ms), "#f0a030"],
    ["Tween.js", withTween(ms), "#4caf6e"],
    ["Shifty", withShifty(ms), "#3d8fd1"],
  ] as const, [ms]);
  const label = (t: string, y: number) => <div style={{ position: "absolute", left: 40, top: y - 24, fontSize: 40, fontFamily: "sans-serif" }}>{t}</div>;
  return (
    <AbsoluteFill style={{ background: "#fff8ea" }}>
      {rows.map(([name, v, color], i) => (
        <div key={name}>
          {label(`${name} ${v.toFixed(2)}`, 120 + i * 150)}
          <div style={{ position: "absolute", left: X0 + (X1 - X0) * v - 30, top: 90 + i * 150, width: 60, height: 60, borderRadius: 30, background: color }} />
        </div>
      ))}
      {label("Two.js", 720)}
      <TwoBall v={withMotion(ms)} y={720} />
      {label("Lottie", 870)}
      <Lottie animationData={ballJson} style={{ position: "absolute", top: 820, left: 0, width: 1080, height: 100 }} />
    </AbsoluteFill>
  );
};
