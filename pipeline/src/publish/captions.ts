/**
 * Подписи и настройки площадок. Маркировка: content/disclosure.json, всегда в конце подписи.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NARRATOR, orderedLines, type Episode, type Locale } from "@jf/core";
import { ROOT } from "../util.js";

export type Disclosure = {
  version: number;
  brand: string;
  card: Record<Locale, string>;
  video: Record<Locale, string>;
  text: Record<Locale, string>;
  translated: Record<Locale, string>;
  rights: Record<Locale, string>;
  copyright: string;
  instagram: Record<Locale, string[]>;
  hashtags: Record<Locale, string[]>;
};
export const disclosure = (): Disclosure => JSON.parse(readFileSync(join(ROOT, "content", "disclosure.json"), "utf8"));

export type Platform = "youtube" | "tiktok" | "instagram" | "threads" | "x" | "vk";
export type Kind = "video" | "story" | "text" | "compilation";

/** Лимиты длины подписи. */
export const LIMITS: Record<Platform, number> = { youtube: 5000, tiktok: 2200, instagram: 2200, threads: 500, x: 280, vk: 4000 };
/** Сколько хэштегов брать (первые N из disclosure.hashtags; #ИИ стоит в первой пятёрке). Instagram с конца 2025 допускает 5. */
export const TAGS: Record<Platform, number> = { youtube: 15, tiktok: 8, instagram: 5, threads: 1, x: 2, vk: 10 };
const tagsFor = (locale: Locale, platform: Platform) => disclosure().hashtags[locale].slice(0, TAGS[platform]).join(" ");

/** Крючок + вопрос к зрителю из content/hooks/<locale>.json (ключ — id эпизода или сборника). Без панчлайна. */
export function hookFor(id: string, locale: Locale): string | undefined {
  try {
    const h = JSON.parse(readFileSync(join(ROOT, "content", "hooks", `${locale}.json`), "utf8"))[id];
    return Array.isArray(h) ? h.join("\n") : undefined;
  } catch { return undefined; }
}

/** Короткая маркировка под видео: голос — ИИ, персонажи вымышлены (+ перевод ИИ). */
const shortNote = (locale: Locale, translated: boolean) => [disclosure().card[locale] + ".", translated ? disclosure().translated[locale] : ""].filter(Boolean).join(" ");

/** Анекдот как связный текст: реплики персонажей — через тире, рассказчик — обычным абзацем. */
export function jokeText(ep: Episode) {
  return orderedLines(ep).map((l) => (l.character === NARRATOR ? l.text : `— ${l.text}`)).join("\n");
}

/**
 * Мат в подписях смягчаем заменой одной буквы на «*» (сам анекдот дословный, слова не меняем).
 * Только корни мата и только с начала слова или после приставки, чтобы не задеть «небу», «требуют» и т. п.
 */
const MAT = /(^|[^а-яё])((?:подъ|отъ|объ|разъ|въ|съ|за|у|вы|на|от|по|до|раз|рас|под|при|об|о|недо|пере)?)(ху[йяеёию]|пизд|бля|еб|ёб|муд[ао]к|мудо|пидор|залуп)/giu;
export function softenMat(text: string) {
  return text.replace(MAT, (_m, pre: string, prefix: string, root: string) => `${pre}${prefix}${root[0]}*${root.slice(2)}`);
}

/** Подпись без длинных тире: «—» и «–» → «-» (тире в диалогах тоже). */
export const plain = (s: string) => s.replace(/[—–]/g, "-");

/** Финальная обработка любой подписи: без длинных тире, мат смягчён. */
export const finish = (s: string) => plain(softenMat(s)).replace(/\n{3,}/g, "\n\n").trim();

/** Подпись поста. originalText — исходный текст анекдота на языке оригинала: идёт в подпись дословно. */
export function caption(ep: Episode, platform: Platform, kind: Kind, opts: { translated: boolean; originalText?: string }) {
  const d = disclosure();
  const tags = tagsFor(ep.locale, platform);
  const note = [kind === "text" ? d.text[ep.locale] : d.video[ep.locale], opts.translated ? d.translated[ep.locale] : ""].filter(Boolean).join(" ");
  const body = opts.originalText && !opts.translated ? opts.originalText.trim() : jokeText(ep);
  if (kind === "text") return finish(`${body}\n\n${note}`);
  // видео: крючок + вопрос (content/hooks), хэштеги, короткая маркировка. Текст анекдота — только в Threads (kind text)
  return finish(`${hookFor(ep.id, ep.locale) ?? ep.title}\n\n${tags}\n\n${shortNote(ep.locale, opts.translated)}`);
}

/** provider settings для Postiz (поля сверены с DTO Postiz). Флаги ИИ включены везде, где площадка их принимает. */
export function settings(platform: Platform, kind: Kind, ep: Episode, opts: { identifier: string; privateMode: boolean }) {
  const tags = disclosure().hashtags[ep.locale].map((t) => t.replace(/^#/, ""));
  switch (platform) {
    case "youtube":
      return {
        __type: "youtube", title: ep.title.slice(0, 100), type: opts.privateMode ? "private" : "public",
        selfDeclaredMadeForKids: "no", made_with_ai: true, tags: tags.map((t) => ({ value: t, label: t })),
      };
    case "tiktok":
      return {
        __type: "tiktok", title: ep.title.slice(0, 90), privacy_level: opts.privateMode ? "SELF_ONLY" : "PUBLIC_TO_EVERYONE",
        duet: false, stitch: false, comment: true, autoAddMusic: "no", brand_content_toggle: false, brand_organic_toggle: false,
        video_made_with_ai: true, content_posting_method: "DIRECT_POST",
      };
    case "instagram":
      // Reel = post с одним видео; is_ai_generated Postiz пока не передаёт — маркировка в подписи
      return { __type: opts.identifier, post_type: kind === "story" ? "story" : "post", is_trial_reel: false, collaborators: [] };
    case "threads":
      return { __type: "threads" };
    case "x":
      return { __type: "x", who_can_reply_post: "everyone", made_with_ai: kind !== "text", paid_partnership: false, community: "" };
    case "vk":
      return { __type: "vk" };
  }
}

/** Время публикации по языку аудитории: окно (часы, местное время) и смещение от UTC. */
export const AUDIENCE: Record<Locale, { from: number; to: number; utcOffset: number }> = {
  ru: { from: 9, to: 22, utcOffset: 3 }, // Москва
  en: { from: 8, to: 22, utcOffset: -5 }, // США, восток
  de: { from: 8, to: 22, utcOffset: 1 }, // Берлин
};

/**
 * Подпись сборника: без заголовка сборника. Нумерованные анекдоты с текстом (дословно, если оригинал на том же языке),
 * хэштеги, маркировка. Если с текстами не влезает в лимит, остаётся список названий.
 */
export function compilationCaption(items: { title: string; text?: string }[], locale: Locale, translated: boolean, platform: Platform = "instagram", id?: string) {
  const hook = id ? hookFor(id, locale) : undefined;
  if (hook) return finish(`${hook}\n\n${tagsFor(locale, platform)}\n\n${shortNote(locale, translated)}`);
  const d = disclosure();
  const tail = `${tagsFor(locale, platform)}\n\n${[d.video[locale], translated ? d.translated[locale] : ""].filter(Boolean).join(" ")}`;
  // только названия: тексты анекдотов публикуются отдельно в Threads
  return finish(`${items.map((it, i) => `${i + 1}. ${it.title}`).join("\n")}\n\n${tail}`);
}
