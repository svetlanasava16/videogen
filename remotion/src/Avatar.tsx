/**
 * Аватар профиля: логотип ANEK● по центру (как водяной знак), 1080×1080.
 * Instagram и Facebook обрезают аватар в круг: логотип занимает ~62% ширины, чтобы точка не попадала под обрезку.
 *   npx remotion still src/index.ts Avatar ../out/avatar/anek-dark.png --props='{"bg":"#17171c"}'
 */
import { AbsoluteFill } from "remotion";
import { Logo, LOGO_DOT } from "./components/Logo";

export const Avatar = ({ bg = "#17171c", color = "#fff", dot = LOGO_DOT }: { bg?: string; color?: string; dot?: string }) => (
  <AbsoluteFill style={{ background: bg, alignItems: "center", justifyContent: "center" }}>
    <div style={{ transform: "translateY(-2%)" }}>
      <Logo size={230} color={color} dot={dot} />
    </div>
  </AbsoluteFill>
);
