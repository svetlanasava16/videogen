/**
 * Проверка готовых роликов на сбои (PySceneDetect, tools/cuts.py): склейки, «вспышки», чёрные кадры.
 *   pnpm cuts <episodeId…> | --compilation <id>[,<id>] | --all | <file.mp4>  [--sheet] [--json]
 * Берётся последний рендер из renders/<id>/ (или renders/compilations/<id>/).
 * Вспышка — план короче 0,25 с, после которого картинка такая же, как до него: битый кадр, пропавший фон, мигание
 * куклы. Шторки и наплывы дают короткие планы, но картинка до и после у них разная — их не считаем сбоем.
 * --sheet: out/cuts/<id>.jpg — по кадру из середины каждого плана (быстрый просмотр монтажа).
 * Нужен .venv-tools: python3 -m venv .venv-tools && .venv-tools/bin/pip install "scenedetect[opencv-headless]"
 * Чёрный участок от 0,3 с — тоже сбой (короткий переход через чёрное после заставки — норма). Код выхода 1, если есть сбои.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { ROOT } from "./util.js";

const PY = join(ROOT, ".venv-tools", "bin", "python");
const flag = (n: string) => process.argv.includes(`--${n}`);
const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const positional = () => process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !all[i - 1]?.match(/^--(compilation)$/));

export type Cuts = { fps: number; duration: number; shots: { start: number; end: number }[]; short: number; flashes: { start: number; len: number }[]; black: { start: number; len: number }[] };

/** Последний mp4 в папке рендеров (без обложек). */
export function latestRender(dir: string) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return undefined;
  const mp4 = readdirSync(dir).filter((f) => f.endsWith(".mp4")).map((f) => join(dir, f));
  return mp4.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

export function analyze(file: string, sheet?: string): Cuts {
  if (!existsSync(PY)) throw new Error('нет .venv-tools: python3 -m venv .venv-tools && .venv-tools/bin/pip install "scenedetect[opencv-headless]"');
  const r = spawnSync(PY, [join(ROOT, "tools", "cuts.py"), file, ...(sheet ? ["--sheet", sheet] : [])], { encoding: "utf8", maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`cuts.py ${basename(file)}: ${r.stderr.slice(-500)}`);
  return JSON.parse(r.stdout.trim().split("\n").pop()!);
}

if (process.argv[1]?.endsWith("cuts.ts")) {
  const targets: [string, string | undefined][] = [];
  for (const p of positional()) targets.push(p.endsWith(".mp4") ? [basename(p), p] : [p, latestRender(join(ROOT, "renders", p))]);
  for (const c of arg("compilation")?.split(",") ?? []) targets.push([c, latestRender(join(ROOT, "renders", "compilations", c))]);
  if (flag("all")) {
    for (const d of readdirSync(join(ROOT, "renders"))) if (d !== "compilations" && statSync(join(ROOT, "renders", d)).isDirectory()) targets.push([d, latestRender(join(ROOT, "renders", d))]);
    for (const d of readdirSync(join(ROOT, "renders", "compilations")).filter((x) => !x.startsWith("."))) targets.push([d, latestRender(join(ROOT, "renders", "compilations", d))]);
  }
  if (!targets.length) {
    console.error("usage: pnpm cuts <episodeId…> | --compilation <id> | --all | <file.mp4> [--sheet] [--json]");
    process.exit(1);
  }
  const out = join(ROOT, "out", "cuts");
  if (flag("sheet")) mkdirSync(out, { recursive: true });
  let bad = 0;
  const all: Record<string, Cuts> = {};
  for (const [id, file] of targets) {
    if (!file) { console.log(`· ${id}: нет рендера`); continue; }
    const c = analyze(file, flag("sheet") ? join(out, `${id}.jpg`) : undefined);
    all[id] = c;
    if (c.flashes.length || c.black.length) bad++;
    const mark = c.flashes.length || c.black.length ? "✗" : "✓";
    console.log(`${mark} ${id.padEnd(26)} ${c.duration.toFixed(1)} с, планов ${c.shots.length}, коротких (шторки) ${c.short}` +
      (c.flashes.length ? `, ВСПЫШКИ: ${c.flashes.map((f) => `${f.start.toFixed(2)} с (${Math.round(f.len * c.fps)} кадр.)`).join(", ")}` : "") +
      (c.black.length ? `, ЧЁРНЫЕ участки: ${c.black.map((b) => `${b.start} с (${b.len} с)`).join(", ")}` : ""));
  }
  if (flag("json")) console.log(JSON.stringify(all, null, 2));
  if (flag("sheet")) console.log(`листы: out/cuts/<id>.jpg`);
  console.log(`\nроликов: ${Object.keys(all).length}, со сбоями: ${bad}`);
  if (bad) process.exitCode = 1;
}
