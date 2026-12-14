import { AbsoluteFill, useVideoConfig } from "remotion";
import { type Episode } from "@jf/core";
import { costumeFor } from "./puppet/costume";
import { LocaleProvider } from "./i18n/signs";
import { characters, locations } from "./registry";
import { Background } from "./components/Background";
import { BOX_H, BOX_W, Puppet } from "./components/Puppet";
import { Logo, LOGO_DOT } from "./components/Logo";
import { FONT } from "./fonts";

/**
 * Обложка Reel (renders/<id>/<hash>.cover.jpg, Instagram берёт её как cover_url).
 * Сетка профиля показывает центр 3:4 (y 240…1680 из 1920), поэтому всё важное — там:
 *   плашка «АНЕКДОТ» / «3 АНЕКДОТА» → крупный заголовок → два главных героя крупно, с эмоцией.
 * Фон локации притемнён сверху, чтобы текст читался. Ничего лишнего: без текста анекдота и списков.
 * coverBadge — текст плашки (для сборника render передаёт «3 АНЕКДОТА»).
 */
export type CoverProps = Episode & { coverBadge?: string };

const BADGE: Record<string, string> = { ru: "АНЕКДОТ", en: "JOKE", de: "WITZ" };

/** Двое, кто говорит больше всех (без рассказчика); если говорит один — он и ещё кто-то из сцены. */
function leads(ep: Episode) {
  const n = new Map<string, number>();
  for (const l of ep.lines) if (l.character !== "narrator") n.set(l.character, (n.get(l.character) ?? 0) + l.text.length);
  const cast = ep.scenes[0].cast;
  const byTalk = [...n.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c).filter((c) => characters[c]);
  return [...new Set([...byTalk, ...cast])].filter((c) => characters[c]).slice(0, 2);
}

/** Размер заголовка: самое длинное слово влезает в ширину 960 px (буква жирного шрифта капсом ≈ 0,8 кегля), не больше 190. */
const titleSize = (t: string) => Math.min(190, Math.floor(960 / (Math.max(...t.split(/\s+/).map((w) => w.length)) * 0.8)));

export const Cover = (props: CoverProps) => {
  const ep = props;
  const { width, height } = useVideoConfig();
  const sc = ep.scenes[0];
  const who = leads(ep);
  // крупный план: кукла ~60% высоты кадра, ноги уходят за нижний край сетки 3:4
  const boxH = height * 0.6;
  const boxW = (boxH * BOX_W) / BOX_H;
  const top = height * 0.4;
  const badge = props.coverBadge ?? BADGE[ep.locale] ?? BADGE.ru;
  const emotions = ["happy", "surprised"] as const;
  return (
    <LocaleProvider value={ep.locale}>
      <AbsoluteFill style={{ backgroundColor: "#000" }}>
        <Background location={locations[sc.location]} place={sc.place} />
        {/* притемнение сверху под текст и лёгкая виньетка */}
        <AbsoluteFill style={{ background: "linear-gradient(180deg, rgba(10,10,14,0.88) 0%, rgba(10,10,14,0.7) 30%, rgba(10,10,14,0) 52%)" }} />
        <AbsoluteFill style={{ background: "radial-gradient(ellipse at 50% 60%, rgba(0,0,0,0) 55%, rgba(0,0,0,0.45) 100%)" }} />
        {who.map((id, i) => {
          const x = who.length === 1 ? width / 2 : width * (i === 0 ? 0.3 : 0.7);
          const facing: 1 | -1 = who.length === 1 ? 1 : i === 0 ? 1 : -1;
          return (
            <div key={id} style={{ position: "absolute", left: x - boxW / 2, top, width: boxW, height: boxH, display: "flex", justifyContent: "center" }}>
              <Puppet look={costumeFor(characters[id], sc.roles[id] ?? ep.roles[id], sc.looks?.[id])} emotion={emotions[i]} speaking={i === 0} facing={facing} seed={i * 17} t={0} />
            </div>
          );
        })}
        <div style={{ position: "absolute", left: 60, right: 60, top: 330, display: "flex", flexDirection: "column", alignItems: "center", gap: 34 }}>
          <div style={{ background: LOGO_DOT, color: "#17171c", fontFamily: FONT, fontWeight: 900, fontSize: 56, letterSpacing: "0.08em",
            padding: "14px 40px 12px", borderRadius: 999, boxShadow: "0 8px 0 rgba(0,0,0,0.35)" }}>
            {badge}
          </div>
          <div style={{ fontFamily: FONT, fontWeight: 900, fontSize: titleSize(ep.title), lineHeight: 1.0, textAlign: "center",
            color: "#fff", textTransform: "uppercase", WebkitTextStroke: "16px #000", paintOrder: "stroke fill",
            textShadow: "0 10px 0 rgba(0,0,0,0.45)" }}>
            {ep.title}
          </div>
        </div>
        <div style={{ position: "absolute", top: 262, right: 56, opacity: 0.9 }}>
          <Logo size={40} stroke="#00000088" />
        </div>
      </AbsoluteFill>
    </LocaleProvider>
  );
};
