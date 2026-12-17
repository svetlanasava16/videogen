import { AbsoluteFill, Sequence, useCurrentFrame } from "remotion";
import type { Performance } from "@jf/player";
import { PerformanceView } from "./Joke";
import { TownIntro } from "./world/Flyover";
import { town } from "./world/town";
import { SINGLE_INTRO, SINGLE_LAND, SINGLE_LEAD } from "./world/intro";

/**
 * Один анекдот для публикации: карта Анекдотска → наезд к зданию, где всё происходит → сам анекдот.
 * Анекдот стартует на SINGLE_LEAD, пока карта ещё тает поверх; performance.json при этом не меняется.
 */
/** intro: false — без карты, анекдот с первого кадра (эксперимент «карта в начале»). */
export type SingleProps = { perf: Performance; building: string; intro?: boolean };

export const Single = ({ perf, building, intro = true }: SingleProps) => {
  const frame = useCurrentFrame();
  if (!intro) return <PerformanceView perf={perf} />;
  const to = town.buildings.find((b) => b.id === building);
  if (!to) throw new Error(`нет здания «${building}» в content/world/town.json`);
  return (
    <AbsoluteFill style={{ backgroundColor: "#000" }}>
      <Sequence from={SINGLE_LEAD} durationInFrames={perf.frames}><PerformanceView perf={perf} /></Sequence>
      <TownIntro frame={frame} frames={SINGLE_INTRO} land={SINGLE_LAND} fadeFrom={SINGLE_LEAD} to={to} locale={perf.locale} />
    </AbsoluteFill>
  );
};
