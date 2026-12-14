/**
 * Озвучка эпизодов (ElevenLabs). Работает по файлам из git, база не нужна — запускается на компьютере, где есть ключ.
 *   pnpm voice cast [--locale ru]                          — кому назначен голос, кому нет (TODO) + описание голоса
 *   pnpm voice search "<запрос>" [--language ru] [--gender male|female] [--age young|middle_aged|old]
 *   pnpm voice assign <кукла|narrator> <locale> <voiceId> [--owner <public_owner_id>]   — назначить (с --owner: добавить из библиотеки в My voices)
 *   pnpm voice preview <кукла|narrator> --locale ru [--text "…"]  — пробная фраза → out/voice-preview/
 *   pnpm voice run <episodeId…> | --locale ru --top 30 [--yes] [--provider fake] [--no-laughs]
 *     (кроме реплик озвучивает смех каждой куклы в конце — content/voices.json → laughModel, по умолчанию eleven_v3)
 *   pnpm voice level [<episodeId…>] [--target -19]             — выровнять громкость реплик (lines[].audio.gainDb), бесплатно, локально
 *   pnpm voice check                                        — устаревшая озвучка (текст поменялся), пропавшие файлы
 *   pnpm voice verify <episodeId…> | --compilation <id> | --locale ru --top 30 [--max-wer 0.2]
 *                                                           — распознать озвученные реплики (VoiceStudio, локально) и сравнить с текстом
 *   VoiceStudio (локальный TTS, docs/VOICESTUDIO.md): --provider voicestudio у run/preview/assign; pnpm voice vs-voices — профили
 *   pnpm voice doctor [--compilation <ids>] [--tts]         — проверка ключа: тариф, остаток, права, модели, кому нужен голос
 *   --paid (у любой команды)                                — платный аккаунт: ELEVENLABS_API_KEY_PAID из .env вместо бесплатного ключа
 *   pnpm voice casting                                      — docs/CASTING.md: кандидаты из content/casting.json со ссылками для прослушивания
 *   pnpm voice apply-casting --locale ru [--roles zhena,vovochka] [--dry-run] [--force]  — найти выбранных кандидатов в библиотеке, добавить в My voices, назначить
 * Без --yes `run` только показывает список и смету символов. Результат: remotion/public/audio/voice/<episodeId>/<lineId>.mp3
 * и поле lines[].audio в content/episodes/<id>.json — закоммитить и запушить.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { NARRATOR, TEST_VOICES, VoiceConfig, VoiceStudioConfig, estimateWords, textHash, type Emotion, type Locale, type WordTiming } from "@jf/core";
import { duration, tool } from "./audio.js";
import { DATA, ROOT, readJsonl } from "./util.js";
import * as EL from "./voice/elevenlabs.js";
import { blocked } from "./risk.js";

// Два аккаунта ElevenLabs в .env: ELEVENLABS_API_KEY — бесплатный, по умолчанию (тесты, озвучка помечается elevenlabs-free);
// ELEVENLABS_API_KEY_PAID — платный, включается флагом --paid (озвучка для публикации, настоящие голоса из кастинга).
if (process.argv.includes("--paid")) {
  if (!process.env.ELEVENLABS_API_KEY_PAID || process.env.ELEVENLABS_API_KEY_PAID === "PASTE_KEY_HERE") {
    throw new Error("--paid: в .env нет ELEVENLABS_API_KEY_PAID — вставьте ключ платного аккаунта");
  }
  process.env.ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY_PAID;
  process.env.ELEVENLABS_PLAN = "paid";
}

const CHARS = join(ROOT, "content", "characters");
const EPISODES = join(ROOT, "content", "episodes");
const VOICES = join(ROOT, "content", "voices.json");
const PUBLIC = join(ROOT, "remotion", "public");
const LOCALES: Locale[] = ["ru", "en", "de"];

function arg(name: string, def?: string) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
}
const flag = (n: string) => process.argv.includes(`--${n}`);
const positional = () => process.argv.slice(3).filter((a, i, all) => !a.startsWith("--") && !all[i - 1]?.startsWith("--"));

// ---------- файлы ----------
type Raw = Record<string, any>;
const readRaw = (p: string): Raw => JSON.parse(readFileSync(p, "utf8"));
const writeRaw = (p: string, v: Raw) => writeFileSync(p, JSON.stringify(v, null, 2) + "\n");

const voiceConfig = () => VoiceConfig.parse(readRaw(VOICES));

// ---------- провайдер ----------
type ProviderId = "elevenlabs" | "voicestudio" | "fake";
const VS_FILE = join(ROOT, "content", "voicestudio.json");
const vsConfig = () => {
  const c = VoiceStudioConfig.parse(existsSync(VS_FILE) ? readRaw(VS_FILE) : {});
  // VOICESTUDIO_URL — бэкенд на другом компьютере (GPU-сервер): http://<host>:3900/elevenlabs
  return process.env.VOICESTUDIO_URL ? { ...c, baseUrl: process.env.VOICESTUDIO_URL } : c;
};
const PROVIDER = (arg("provider") ?? "elevenlabs") as ProviderId;
if (!["elevenlabs", "voicestudio", "fake"].includes(PROVIDER)) throw new Error(`--provider: elevenlabs | voicestudio | fake`);
if (PROVIDER === "voicestudio") EL.useServer(vsConfig().baseUrl);
/** Метка озвучки этого запуска (lines[].audio.provider): тестовые метки (TEST_VOICES) в публикации не попадают. */
const RUN_TAG =
  PROVIDER === "fake" ? "fake"
  : PROVIDER === "voicestudio" ? (vsConfig().publishable ? "voicestudio" : "voicestudio-test")
  : process.env.ELEVENLABS_PLAN === "free" ? "elevenlabs-free" : "elevenlabs";
/** Тестовую озвучку переозвучиваем, когда запуск даёт публикуемую. */
const upgrades = (provider?: string) => !TEST_VOICES.includes(RUN_TAG) && TEST_VOICES.includes(provider ?? "none");
const characters = () =>
  Object.fromEntries(readdirSync(CHARS).filter((f) => f.endsWith(".json")).map((f) => [f.replace(/\.json$/, ""), readRaw(join(CHARS, f))]));

/** voiceId говорящего на языке; undefined — голос не назначен. */
function voiceOf(who: string, locale: Locale, chars = characters(), cfg = voiceConfig()) {
  if (PROVIDER === "voicestudio") return vsConfig().voices[locale]?.[who] ?? "default";
  // бесплатный план: сначала стандартные голоса из content/voices-test.json (голоса кастинга живут на платном аккаунте)
  if (process.env.ELEVENLABS_PLAN === "free") {
    const test = join(dirname(VOICES), "voices-test.json");
    const t = existsSync(test) ? (readRaw(test).voices as Record<string, string>)[who] : undefined;
    if (t) return t;
  }
  const id = who === NARRATOR ? cfg.narrator[locale]?.elevenlabsVoiceId : chars[who]?.voice?.[locale]?.elevenlabsVoiceId;
  if (id && id !== "TODO") return id as string;
  return undefined;
}

function popularity() {
  const m = new Map<string, number>();
  for (const l of LOCALES) for (const j of readJsonl<{ id: string; popularity?: number }>(join(DATA, "jokes", `${l}.jsonl`))) m.set(j.id, j.popularity ?? 0);
  return m;
}

const episodeFiles = () => readdirSync(EPISODES).filter((f) => f.endsWith(".json") && !f.startsWith("demo-") && !f.startsWith("test-"));

/** Смех персонажа в конце (аудио-тег + звукоподражание, чтобы было что произнести). */
const LAUGH_TEXT: Record<Locale, string> = { ru: "[laughs heartily] Ха-ха-ха!", en: "[laughs heartily] Ha-ha-ha!", de: "[laughs heartily] Ha-ha-ha!" };

/** Кто смеётся в конце: куклы последней сцены, у которых есть реплики (без рассказчика) и кто не ушёл со сцены. */
function laughers(ep: Raw): string[] {
  const scenes = ep.scenes as Raw[];
  const last = scenes[scenes.length - 1];
  const speakers = new Set((ep.lines as Raw[]).map((l) => l.character as string));
  const gone = new Set<string>();
  for (const b of last.beats as Raw[]) {
    if (b.type !== "move") continue;
    if (b.from) gone.delete(b.who);
    if (String(b.to).startsWith("off-")) gone.add(b.who);
  }
  return (last.cast as string[]).filter((c) => c !== NARRATOR && speakers.has(c) && !gone.has(c));
}

/** Каких смехов не хватает (нет файла или голос куклы сменился). */
function staleLaughs(ep: Raw, voiceOfChar: (c: string) => string | undefined) {
  if (flag("no-laughs")) return [];
  const have = new Map(((ep.outroLaughs ?? []) as Raw[]).map((x) => [x.character, x]));
  return laughers(ep).filter((c) => {
    const x = have.get(c);
    const free = TEST_VOICES.includes(RUN_TAG);
    return !x || !existsSync(join(PUBLIC, x.file)) || (!free && voiceOfChar(c) && x.voiceId !== voiceOfChar(c)) || upgrades(x.provider);
  });
}

/** Реплики эпизода, которым нужна (пере)озвучка. */
function stale(ep: Raw) {
  // тестовая озвучка (elevenlabs-free, voicestudio-test) при публикуемом запуске переозвучивается настоящими голосами
  return (ep.lines as Raw[]).filter((l) => !l.audio || l.audio.textHash !== textHash(l.text) || !existsSync(join(PUBLIC, l.audio.file)) || upgrades(l.audio.provider));
}

// ---------- команды ----------
function cast() {
  const only = arg("locale") as Locale | undefined;
  const chars = characters();
  const cfg = voiceConfig();
  // кто реально говорит в эпизодах (чтобы начинать кастинг с важных)
  const speaks = new Map<string, number>();
  for (const f of episodeFiles()) {
    const ep = readRaw(join(EPISODES, f));
    for (const l of ep.lines) speaks.set(`${l.character}:${ep.locale}`, (speaks.get(`${l.character}:${ep.locale}`) ?? 0) + 1);
  }
  const rows: [string, Locale, string, number, string][] = [];
  for (const l of only ? [only] : LOCALES) {
    rows.push([NARRATOR, l, cfg.narrator[l]?.elevenlabsVoiceId ?? "TODO", speaks.get(`${NARRATOR}:${l}`) ?? 0, cfg.narrator[l]?.notes ?? ""]);
    for (const [id, c] of Object.entries(chars)) rows.push([id, l, c.voice?.[l]?.elevenlabsVoiceId ?? "TODO", speaks.get(`${id}:${l}`) ?? 0, c.bible?.voiceBrief?.[l] ?? c.voice?.[l]?.notes ?? ""]);
  }
  rows.sort((a, b) => a[1].localeCompare(b[1]) || b[3] - a[3]);
  for (const [id, l, v, n, notes] of rows) console.log(`${l}  ${id.padEnd(20)} ${v === "TODO" ? "TODO".padEnd(22) : v.padEnd(22)} ${String(n).padStart(4)} реплик  ${notes}`);
  // двойники с одинаковым голосом в одной сцене — проверяется в run; здесь подсказка по семьям
  const todo = rows.filter((r) => r[2] === "TODO" && r[3] > 0).length;
  console.log(`\nбез голоса и с репликами: ${todo}`);
}

async function search() {
  const q = positional()[0];
  const voices = await EL.searchVoices({ search: q, language: arg("language"), gender: arg("gender"), age: arg("age"), pageSize: Number(arg("n", "20")) });
  for (const v of voices)
    console.log(`${v.voice_id}  owner=${v.public_owner_id}  ${v.name} | ${[v.gender, v.age, v.accent, v.language, v.descriptive, v.use_case].filter(Boolean).join(", ")}\n    ${v.preview_url ?? ""}`);
}

async function assign() {
  const [who, locale, voiceId] = positional() as [string, Locale, string];
  if (!who || !LOCALES.includes(locale) || !voiceId) throw new Error("usage: voice assign <кукла|narrator> <ru|en|de> <voiceId> [--owner <public_owner_id>] [--provider voicestudio]");
  if (PROVIDER === "voicestudio") {
    const vs = existsSync(VS_FILE) ? readRaw(VS_FILE) : {};
    vs.voices = vs.voices ?? {};
    vs.voices[locale] = { ...(vs.voices[locale] ?? {}), [who]: voiceId };
    writeRaw(VS_FILE, vs);
    return console.log(`VoiceStudio: ${who} ${locale} → ${voiceId} (content/voicestudio.json)`);
  }
  const id = arg("owner") ? await EL.addSharedVoice(arg("owner")!, voiceId, `ANEK ${who} ${locale}`) : voiceId;
  if (who === NARRATOR) {
    const cfg = readRaw(VOICES);
    cfg.narrator[locale] = { ...(cfg.narrator[locale] ?? {}), elevenlabsVoiceId: id };
    writeRaw(VOICES, cfg);
  } else {
    const p = join(CHARS, `${who}.json`);
    if (!existsSync(p)) throw new Error(`нет куклы ${who}`);
    const c = readRaw(p);
    c.voice = c.voice ?? {};
    c.voice[locale] = { ...(c.voice[locale] ?? {}), elevenlabsVoiceId: id };
    writeRaw(p, c);
  }
  console.log(`${who} ${locale} → ${id}`);
}

async function preview() {
  const who = positional()[0];
  const locale = (arg("locale") ?? "ru") as Locale;
  const voiceId = voiceOf(who, locale);
  if (!voiceId) throw new Error(`${who} ${locale}: голос не назначен`);
  let text = arg("text");
  if (!text) {
    for (const f of episodeFiles()) {
      const ep = readRaw(join(EPISODES, f));
      const l = ep.locale === locale && ep.lines.find((x: Raw) => x.character === who && x.text.length > 30);
      if (l) { text = l.text; break; }
    }
  }
  text ??= locale === "ru" ? "Заходит как-то мужик в бар…" : locale === "en" ? "So a guy walks into a bar…" : "Kommt ein Mann in eine Kneipe…";
  const r = await EL.tts({ voiceId, text: text!, model: PROVIDER === "voicestudio" ? vsConfig().model : voiceConfig().model, emotion: "neutral", locale });
  const dir = join(ROOT, "out", "voice-preview");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${who}.${locale}${PROVIDER === "voicestudio" ? ".vs" : ""}.mp3`);
  writeFileSync(file, r.audio);
  console.log(`${file.replace(ROOT + "/", "")}  «${text}»`);
}

/** Тестовый «голос» без трат: тон длиной с оценку по тексту, тайминги равномерные. */
function fakeTts(text: string, out: string): WordTiming[] {
  const words = estimateWords(text);
  const dur = words.length ? words[words.length - 1].end + 0.1 : 0.6;
  tool("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", `sine=frequency=330:duration=${dur.toFixed(2)}`, "-af", "volume=0.3", "-c:a", "libmp3lame", "-b:a", "96k", out]);
  return words;
}

async function run() {
  const provider = PROVIDER;
  const vs = vsConfig();
  const cfg = provider === "voicestudio" ? { ...voiceConfig(), model: vs.model, laughModel: vs.model } : voiceConfig();
  const chars = characters();
  let files = positional().map((id) => `${id}.json`);
  // --compilation <id>[,<id>…]: все эпизоды сборников (content/compilations/<id>.json)
  const comps = arg("compilation");
  if (comps) for (const c of comps.split(",")) files.push(...(JSON.parse(readFileSync(join(ROOT, "content", "compilations", `${c}.json`), "utf8")).episodes as string[]).map((id) => `${id}.json`));
  files = [...new Set(files)];
  if (!files.length) {
    const locale = arg("locale") as Locale;
    if (!locale) throw new Error("укажите эпизоды или --locale ru --top N");
    const pop = popularity();
    files = episodeFiles()
      .map((f) => ({ f, ep: readRaw(join(EPISODES, f)) }))
      .filter(({ ep }) => !blocked(ep.jokeId))
      .filter(({ ep }) => ep.locale === locale && (stale(ep).length || staleLaughs(ep, (c) => voiceOf(c, ep.locale, chars, cfg)).length))
      .sort((a, b) => (pop.get(b.ep.jokeId) ?? 0) - (pop.get(a.ep.jokeId) ?? 0))
      .slice(0, Number(arg("top", "10")))
      .map(({ f }) => f);
  }
  // проверки: голоса назначены, в одной сцене у говорящих разные голоса
  let chars_ = 0;
  const problems: string[] = [];
  const plan = files.map((f) => {
    const ep = readRaw(join(EPISODES, f));
    const todo = stale(ep);
    const speakers = [...new Set((ep.lines as Raw[]).map((l) => l.character as string))];
    const ids = new Map<string, string>();
    for (const s of speakers) {
      const v = provider === "fake" ? `fake-${s}` : voiceOf(s, ep.locale, chars, cfg);
      if (!v) problems.push(`${ep.id}: нет голоса для ${s} (${ep.locale}) — pnpm voice cast`);
      // VoiceStudio-черновик: всем без своего профиля — голос default (для проверки темпа это нормально)
      else if (provider === "voicestudio" && !vs.publishable) ids.set(s, v);
      else if ([...ids.values()].includes(v)) problems.push(`${ep.id}: у ${s} и ${[...ids].find(([, x]) => x === v)![0]} один и тот же голос`);
      else ids.set(s, v);
    }
    const laughs = staleLaughs(ep, (c) => (provider === "fake" ? `fake-${c}` : voiceOf(c, ep.locale, chars, cfg)));
    const n = todo.reduce((a: number, l: Raw) => a + l.text.length, 0) + laughs.length * LAUGH_TEXT[ep.locale as Locale].length;
    chars_ += n;
    return { f, ep, todo, ids, n, laughs };
  });
  for (const p of plan) console.log(`${p.ep.id.padEnd(24)} ${String(p.todo.length).padStart(2)} реплик + ${p.laughs.length} смех  ${String(p.n).padStart(5)} симв.  ${p.ep.title}`);
  console.log(`\nвсего: ${plan.length} эпизодов, ${chars_} символов (${provider}, модель ${cfg.model})`);
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exitCode = 1;
    return;
  }
  if (provider === "elevenlabs") {
    try {
      const q = await EL.quota();
      console.log(`ElevenLabs: использовано ${q.used} из ${q.limit} (${q.tier}), после прогона останется ~${q.limit - q.used - chars_}`);
      if (q.limit - q.used < chars_) throw new Error("не хватит символов в подписке");
    } catch (e) {
      if (!flag("yes")) console.error(String((e as Error).message));
      else throw e;
    }
  }
  if (!flag("yes")) return console.log("это смета; для озвучки добавьте --yes");
  // бесплатный ElevenLabs и VoiceStudio на некоммерческих весах — только для тестов, к публикации не допускаются
  const tag = RUN_TAG;
  if (tag === "elevenlabs-free") console.log("ELEVENLABS_PLAN=free: озвучка помечается как тестовая (elevenlabs-free) и не попадёт в публикации");
  if (tag === "voicestudio-test") console.log("VoiceStudio (publishable: false): озвучка помечается как тестовая (voicestudio-test) и не попадёт в публикации");

  for (const p of plan) {
    const dir = join(PUBLIC, "audio", "voice", p.ep.id);
    mkdirSync(dir, { recursive: true });
    const lines = p.ep.lines as Raw[];
    for (const l of p.todo) {
      const i = lines.indexOf(l);
      const rel = `audio/voice/${p.ep.id}/${l.id}.mp3`;
      const out = join(PUBLIC, rel);
      let words: WordTiming[];
      if (provider === "fake") words = fakeTts(l.text, out);
      else {
        const r = await EL.tts({
          voiceId: p.ids.get(l.character)!, text: l.text, model: cfg.model, emotion: (l.emotion ?? "neutral") as Emotion, locale: p.ep.locale,
          previousText: lines[i - 1]?.text, nextText: lines[i + 1]?.text, seed: 42,
        });
        writeFileSync(out, r.audio);
        words = r.words;
      }
      l.audio = {
        file: rel, durationSec: Math.round(duration(out) * 1000) / 1000, words,
        provider: tag, voiceId: p.ids.get(l.character), model: provider === "fake" ? "fake" : cfg.model, textHash: textHash(l.text),
      };
    }
    // смех персонажей в конце
    const laughs = new Map<string, Raw>(((p.ep.outroLaughs ?? []) as Raw[]).filter((x) => laughers(p.ep).includes(x.character)).map((x) => [x.character, x]));
    for (const c of p.laughs) {
      const rel = `audio/voice/${p.ep.id}/laugh-${c}.mp3`;
      const out = join(PUBLIC, rel);
      if (provider === "fake") fakeTts("ha ha ha ha", out);
      else {
        // аудио-теги понимает только ElevenLabs v3; локальные движки прочли бы «[laughs heartily]» вслух
        const text = provider === "voicestudio" ? LAUGH_TEXT[p.ep.locale as Locale].replace(/^\[[^\]]*\]\s*/, "") : LAUGH_TEXT[p.ep.locale as Locale];
        writeFileSync(out, (await EL.tts({ voiceId: p.ids.get(c)!, text, model: cfg.laughModel, emotion: "happy", locale: p.ep.locale, raw: true })).audio);
      }
      laughs.set(c, { character: c, file: rel, durationSec: Math.round(duration(out) * 1000) / 1000, provider: tag, voiceId: p.ids.get(c) });
    }
    p.ep.outroLaughs = [...laughs.values()];
    // старые файлы реплик, которых больше нет
    const keep = new Set([...lines.map((l) => `${l.id}.mp3`), ...[...laughs.keys()].map((c) => `laugh-${c}.mp3`)]);
    for (const f of readdirSync(dir)) if (!keep.has(f)) rmSync(join(dir, f));
    writeRaw(join(EPISODES, p.f), p.ep);
    level([p.ep.id]); // выровнять громкость новых реплик
    console.log(`✓ ${p.ep.id}`);
  }
  console.log("готово: git add content/episodes remotion/public/audio/voice && git commit && git push");
}

// ---------- кастинг (content/casting.json) ----------
type Casting = Record<string, unknown> & Partial<Record<Locale, Record<string, { pick: number; brief: string; candidates: string[] }>>>;
const CASTING = join(ROOT, "content", "casting.json");
const norm = (s: string) => s.toLowerCase().replace(/[–—]/g, "-").replace(/\s+/g, " ").trim();
const head = (name: string) => name.split(/\s[-–—]\s/)[0].trim();
const libraryLink = (locale: Locale, name: string) =>
  `https://elevenlabs.io/app/voice-library?required_languages=${locale}&search=${encodeURIComponent(head(name))}`;

function casting() {
  const c = readRaw(CASTING) as Casting;
  const chars = characters();
  const out = ["# Кастинг голосов", "", "Сгенерировано `pnpm voice casting` из `content/casting.json`. Ссылки открывают поиск в ElevenLabs Voice Library — там можно прослушать голос.",
    "Выбор: поменяйте `pick` (0 — первый кандидат) в `content/casting.json`, затем `pnpm voice apply-casting --locale ru --dry-run` и без `--dry-run` (нужен ключ ElevenLabs).", ""];
  for (const locale of LOCALES) {
    const roles = c[locale];
    if (!roles) continue;
    out.push(`## ${locale}`, "", "| роль | голос сейчас | бриф | кандидаты |", "|---|---|---|---|");
    for (const [role, r] of Object.entries(roles)) {
      const cur = voiceOf(role, locale, chars) ?? "—";
      const cands = r.candidates.map((n, i) => `${i === r.pick ? "**→** " : ""}[${n}](${libraryLink(locale, n)})`).join("<br>");
      out.push(`| ${role} | ${cur} | ${r.brief} | ${cands} |`);
    }
    out.push("");
  }
  writeFileSync(join(ROOT, "docs", "CASTING.md"), out.join("\n"));
  console.log("docs/CASTING.md");
}

async function applyCasting() {
  const locale = (arg("locale") ?? "ru") as Locale;
  const dry = flag("dry-run");
  const roles = (readRaw(CASTING) as Casting)[locale];
  if (!roles) throw new Error(`в content/casting.json нет раздела ${locale}`);
  const chosen = new Map<string, string>();
  const only = arg("roles")?.split(",").map((x) => x.trim());
  for (const [role, r] of Object.entries(roles)) {
    if (only && !only.includes(role)) continue;
    const want = r.candidates[r.pick ?? 0];
    if (!want) continue;
    // назначенный голос — только настоящий (тестовые голоса бесплатного плана не в счёт)
    const real = role === NARRATOR ? voiceConfig().narrator[locale]?.elevenlabsVoiceId : characters()[role]?.voice?.[locale]?.elevenlabsVoiceId;
    if (real && real !== "TODO" && !flag("force")) {
      console.log(`${role.padEnd(18)} уже назначен (${real}), пропуск (--force — переназначить)`);
      continue;
    }
    const found = await EL.searchVoices({ search: head(want), language: locale, pageSize: 30 });
    const v = found.find((x) => norm(x.name).startsWith(norm(want).slice(0, 28))) ?? found.find((x) => norm(x.name).startsWith(norm(head(want))));
    if (!v) {
      console.log(`${role.padEnd(18)} НЕ НАЙДЕН «${want}» — проверьте имя в библиотеке (pnpm voice search "${head(want)}" --language ${locale})`);
      continue;
    }
    if ([...chosen.values()].includes(v.voice_id)) {
      console.log(`${role.padEnd(18)} «${v.name}» уже выбран для другой роли — выберите другого кандидата`);
      continue;
    }
    chosen.set(role, v.voice_id);
    if (dry) {
      console.log(`${role.padEnd(18)} → ${v.name} (${v.voice_id})`);
      continue;
    }
    const id = await EL.addSharedVoice(v.public_owner_id, v.voice_id, `ANEK ${role} ${locale}`);
    if (role === NARRATOR) {
      const cfg = readRaw(VOICES);
      cfg.narrator[locale] = { ...(cfg.narrator[locale] ?? {}), elevenlabsVoiceId: id };
      writeRaw(VOICES, cfg);
    } else {
      const p = join(CHARS, `${role}.json`);
      const ch = readRaw(p);
      ch.voice = ch.voice ?? {};
      ch.voice[locale] = { ...(ch.voice[locale] ?? {}), elevenlabsVoiceId: id };
      writeRaw(p, ch);
    }
    console.log(`${role.padEnd(18)} ✓ ${v.name} → ${id}`);
  }
  if (dry) console.log("\nэто проверка; без --dry-run голоса будут добавлены в My voices (занимают слоты плана) и записаны куклам");
}

/**
 * Проверка перед озвучкой на платном ключе (символы не тратятся; --tts — пробная фраза в 3 символа):
 * ключ и ELEVENLABS_PLAN в .env, тариф и остаток, права ключа (Voices Read, User Read, модели), каким куклам
 * ещё нужен голос для сборников (--compilation, по умолчанию — отладочный набор) и что делать дальше.
 */
async function doctor() {
  const envFile = join(ROOT, ".env");
  const plan = process.env.ELEVENLABS_PLAN ?? "(не задан)";
  const hasKey = !!process.env.ELEVENLABS_API_KEY && process.env.ELEVENLABS_API_KEY !== "PASTE_KEY_HERE";
  console.log(`аккаунт: ${flag("paid") ? "платный (--paid, ELEVENLABS_API_KEY_PAID)" : "по умолчанию (ELEVENLABS_API_KEY)"}`);
  console.log(`.env: ${existsSync(envFile) ? "есть" : "НЕТ — скопируйте .env.example в .env"}`);
  console.log(`ELEVENLABS_API_KEY: ${hasKey ? "задан" : "НЕ задан — вставьте ключ в .env"}`);
  console.log(`ELEVENLABS_PLAN: ${plan}`);
  if (!hasKey) { process.exitCode = 1; return; }
  const testVoice = existsSync(join(dirname(VOICES), "voices-test.json")) ? (readRaw(join(dirname(VOICES), "voices-test.json")).voices as Record<string, string>).narrator : undefined;
  const p = await EL.probe({ ttsVoiceId: flag("tts") ? testVoice : undefined });
  const line = (c: { name: string; ok: boolean; error?: string }, extra = "") => console.log(`${c.ok ? "✓" : "✗"} ${c.name}${extra}${c.ok ? "" : ` — ${c.error}`}`);
  const sub = p.subscription;
  let bad = false;
  if (sub.ok) {
    const v = sub.value;
    const paidTier = v.tier !== "free";
    line(sub, `: тариф ${v.tier}, использовано ${v.character_count} из ${v.character_limit}, осталось ${v.character_limit - v.character_count}${v.voice_limit ? `, слотов голосов ${v.voice_slots_used ?? "?"}/${v.voice_limit}` : ""}`);
    if (!paidTier && plan === "paid") { console.log("  ! ключ от БЕСПЛАТНОГО аккаунта, а ELEVENLABS_PLAN=paid: озвучку нельзя публиковать — поставьте ключ платного аккаунта"); bad = true; }
    if (paidTier && plan !== "paid") console.log("  ! аккаунт платный, а ELEVENLABS_PLAN не paid: озвучка будет помечена тестовой — поставьте ELEVENLABS_PLAN=paid");
  } else { line(sub); bad = true; }
  line(p.library);
  line(p.voices, p.voices.ok ? `: в My voices ${p.voices.value.voices.length}` : "");
  if (p.models.ok) {
    const ids = p.models.value.map((m) => m.model_id);
    const cfg = voiceConfig() as Raw;
    for (const m of [cfg.model ?? "eleven_multilingual_v2", cfg.laughModel ?? "eleven_v3"]) console.log(`${ids.includes(m) ? "✓" : "✗"} модель ${m}${ids.includes(m) ? "" : " — недоступна на этом аккаунте"}`);
  } else console.log(`· список моделей недоступен (${p.models.error.slice(0, 80)}) — не мешает озвучке`);
  if (p.tts) line(p.tts); else console.log("· Text to Speech проверяется пробной фразой: pnpm voice doctor --tts (3 символа)");
  console.log("· Voices: Write проверится при первом pnpm voice apply-casting (без --dry-run)");
  if (!p.library.ok || !p.voices.ok) bad = true;

  // кому нужен голос: эпизоды сборников (или отладочного набора)
  const comps = arg("compilation");
  const ids = comps
    ? comps.split(",").flatMap((c) => JSON.parse(readFileSync(join(ROOT, "content", "compilations", `${c}.json`), "utf8")).episodes as string[])
    : (JSON.parse(readFileSync(join(ROOT, "content", "debug-set.json"), "utf8")).episodes as string[]);
  const chars = characters(), cfg = voiceConfig();
  const need = new Map<string, Set<string>>();
  for (const id of ids) {
    const ep = readRaw(join(EPISODES, `${id}.json`));
    for (const l of ep.lines as Raw[]) {
      const real = l.character === NARRATOR ? cfg.narrator[ep.locale as Locale]?.elevenlabsVoiceId : chars[l.character]?.voice?.[ep.locale]?.elevenlabsVoiceId;
      if (!real || real === "TODO") (need.get(ep.locale) ?? need.set(ep.locale, new Set()).get(ep.locale)!).add(l.character);
    }
  }
  if (need.size) for (const [loc, who] of need) console.log(`голоса не выбраны (${loc}, ${ids.length} эпизодов): ${[...who].join(", ")} → pnpm voice apply-casting --locale ${loc}`);
  else console.log(`голоса выбраны для всех говорящих (${ids.length} эпизодов)`);
  console.log(bad ? "\nключ не готов — см. ✗ выше" : `\nключ готов. Дальше: ${need.size ? "pnpm voice apply-casting --locale ru, затем " : ""}pnpm voice run ${comps ? `--compilation ${comps}` : "<эпизоды>"} (смета), затем с --yes`);
  process.exitCode = bad ? 1 : 0;
}

/** Нормализация для сравнения текста реплики с распознанным: регистр, ё, пунктуация, аудио-теги. */
export function normWords(s: string) {
  return s.toLowerCase().replace(/\[[^\]]*\]/g, " ").replace(/ё/g, "е").replace(/[^\p{L}\p{N}\s-]/gu, " ").replace(/(^|\s)-+|-+(\s|$)/g, " ").split(/\s+/).filter(Boolean);
}

/** Доля ошибок по словам (WER): расстояние Левенштейна по словам / число слов эталона. */
export function wer(ref: string[], hyp: string[]) {
  if (!ref.length) return hyp.length ? 1 : 0;
  let prev = Array.from({ length: hyp.length + 1 }, (_, j) => j);
  for (let i = 1; i <= ref.length; i++) {
    const cur = [i];
    for (let j = 1; j <= hyp.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[hyp.length] / ref.length;
}

/** Озвученные реплики → распознавание (локальный VoiceStudio) → сравнение с текстом. Ловит пропуски, оговорки, «съеденные» слова. */
async function verify() {
  const vs = vsConfig();
  EL.useServer(vs.baseUrl);
  let ids = positional();
  const comps = arg("compilation");
  if (comps) for (const c of comps.split(",")) ids.push(...(readRaw(join(ROOT, "content", "compilations", `${c}.json`)).episodes as string[]));
  if (!ids.length) {
    const locale = arg("locale") as Locale;
    if (!locale) throw new Error("укажите эпизоды, --compilation <id> или --locale ru --top N");
    const pop = popularity();
    ids = episodeFiles().map((f) => readRaw(join(EPISODES, f))).filter((ep) => ep.locale === locale && (ep.lines as Raw[]).every((l) => l.audio))
      .sort((a, b) => (pop.get(b.jokeId) ?? 0) - (pop.get(a.jokeId) ?? 0)).slice(0, Number(arg("top", "10"))).map((ep) => ep.id);
  }
  const max = Number(arg("max-wer", "0.2"));
  const report: Raw[] = [];
  let n = 0, bad = 0;
  for (const id of [...new Set(ids)]) {
    const ep = readRaw(join(EPISODES, `${id}.json`));
    for (const l of ep.lines as Raw[]) {
      if (!l.audio || !existsSync(join(PUBLIC, l.audio.file))) continue;
      const r = await EL.stt(readFileSync(join(PUBLIC, l.audio.file)), `${l.id}.mp3`, { locale: ep.locale, model: vs.sttModel });
      const w = wer(normWords(l.text), normWords(r.text));
      n++;
      report.push({ episode: id, line: l.id, character: l.character, provider: l.audio.provider, wer: Math.round(w * 100) / 100, text: l.text, heard: r.text });
      if (w > max) {
        bad++;
        console.log(`✗ ${id} ${l.id} (${l.character}) WER ${w.toFixed(2)}\n    текст:   ${l.text}\n    слышно:  ${r.text}`);
      }
    }
  }
  const dir = join(ROOT, "out", "voice-verify");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.json`);
  writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
  console.log(`\nпроверено реплик: ${n}, подозрительных (WER > ${max}): ${bad} → ${file.replace(ROOT + "/", "")}`);
  console.log("Переозвучить реплику: удалить её lines[].audio в content/episodes/<id>.json и pnpm voice run <id> --yes");
  if (bad) process.exitCode = 1;
}

/** Профили голосов в VoiceStudio (их id — для pnpm voice assign … --provider voicestudio). */
async function vsVoices() {
  EL.useServer(vsConfig().baseUrl);
  for (const v of await EL.myVoices()) console.log(`${v.voice_id.padEnd(28)} ${v.category ?? ""}\t${v.name}`);
}

function check() {
  let voiced = 0;
  const bad: string[] = [];
  for (const f of episodeFiles()) {
    const ep = readRaw(join(EPISODES, f));
    if (!(ep.lines as Raw[]).some((l) => l.audio)) continue;
    voiced++;
    const s = stale(ep);
    if (s.length) bad.push(`${ep.id}: ${s.length} реплик без актуальной озвучки (${s.map((l: Raw) => l.id).join(", ")})`);
  }
  console.log(`озвучено эпизодов: ${voiced}`);
  if (bad.length) {
    console.log(bad.join("\n"));
    process.exitCode = 1;
  } else console.log("всё актуально");
}

/**
 * Громкость реплик. Голоса ElevenLabs выходят с разной громкостью (до 14 дБ между репликами одного эпизода),
 * поэтому для каждой реплики меряем уровень речи (RMS по кадрам 20 мс громче −40 dBFS, паузы не в счёт)
 * и пишем поправку lines[].audio.gainDb = target − уровень: монтаж (Soundtrack) применяет её как громкость.
 * Поправка ограничена −9…+12 дБ и так, чтобы пик не поднялся выше −1 dBFS. Файлы mp3 не меняются.
 */
export function levelOf(file: string) {
  const tmp = join(ROOT, "out", "level-tmp.wav");
  mkdirSync(dirname(tmp), { recursive: true });
  tool("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-i", file, "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", tmp]);
  const buf = readFileSync(tmp);
  rmSync(tmp, { force: true });
  // в wav от ffmpeg перед данными бывает блок LIST: ищем chunk "data", иначе байты заголовка читаются как звук
  let off = 12;
  while (off + 8 <= buf.length && buf.toString("ascii", off, off + 4) !== "data") off += 8 + buf.readUInt32LE(off + 4);
  const start = off + 8, len = Math.min(buf.readUInt32LE(off + 4), buf.length - start) & ~1;
  const pcm = new Int16Array(buf.buffer.slice(buf.byteOffset + start, buf.byteOffset + start + len));
  const F = 320;
  let sum = 0, n = 0, peak = 0;
  for (let i = 0; i + F <= pcm.length; i += F) {
    let e = 0;
    for (let j = i; j < i + F; j++) { const v = pcm[j] / 32768; e += v * v; peak = Math.max(peak, Math.abs(v)); }
    if (10 * Math.log10(e / F + 1e-12) > -40) { sum += e; n += F; }
  }
  const db = (x: number) => Math.round(x * 10) / 10;
  return { speechDb: n ? db(10 * Math.log10(sum / n)) : -99, peakDb: db(20 * Math.log10(peak + 1e-9)) };
}

function level(ids?: string[]) {
  ids ??= positional();
  const target = Number(arg("target", "-19"));
  const files = episodeFiles().filter((f) => !ids!.length || ids!.includes(f.replace(/\.json$/, "")));
  for (const f of files) {
    const ep = readRaw(join(EPISODES, f));
    const lines = (ep.lines as Raw[]).filter((l) => l.audio?.file);
    if (!lines.length) continue;
    const out: string[] = [];
    for (const l of lines) {
      const { speechDb, peakDb } = levelOf(join(ROOT, "remotion", "public", l.audio.file));
      const g = Math.min(target - speechDb, 12, -1 - peakDb);
      l.audio.gainDb = Math.round(Math.max(-9, g) * 2) / 2;
      out.push(`${l.id} ${speechDb}→${(speechDb + l.audio.gainDb).toFixed(1)}`);
    }
    writeRaw(join(EPISODES, f), ep);
    console.log(`✓ ${ep.id}: ${out.join(", ")}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const cmd = process.argv[2];
  const cmds: Record<string, () => unknown> = { cast, search, assign, preview, run, level, check, verify, "vs-voices": vsVoices, casting, "apply-casting": applyCasting, doctor };
  if (!cmds[cmd]) {
    console.error("usage: voice cast|search|assign|preview|run|level|check|verify|vs-voices|doctor (см. шапку pipeline/src/voice.ts)");
    process.exitCode = 1;
  } else await cmds[cmd]();
}
