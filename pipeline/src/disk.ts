/**
 * Хранилище вне git: база (рендеры, посты, метрики), готовые ролики, сырые датасеты — на внешнем диске или в облаке.
 *   pnpm disk push [--to <место>] [--raw]          — положить: копия базы + последние рендеры (mp4, обложки); --raw — и data/raw
 *   pnpm disk status [--to <место>]                — что лежит в хранилище
 *   pnpm disk pull [--to <место>] [--raw] [--force] — забрать на этот компьютер: база восстанавливается, ролики — в renders/
 * Место: папка (/Volumes/Transcend/ANEK) или remote rclone (gdrive:ANEK); по умолчанию ANEK_DISK из .env.
 * pull не трогает базу, в которой уже есть посты, без --force; перед заменой её копия сохраняется в data/backups/.
 * Секреты (.env) сюда не попадают. Публикует только ОДИН компьютер (launchd com.anek.ig), иначе посты выйдут дважды.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { desc } from "drizzle-orm";
import { connect, schema as T } from "@jf/db";
import { DATA, ROOT } from "./util.js";

if (existsSync(join(ROOT, ".env"))) process.loadEnvFile(join(ROOT, ".env"));

const flag = (n: string) => process.argv.includes(`--${n}`);
function place() {
  const i = process.argv.indexOf("--to");
  const to = (i > 0 ? process.argv[i + 1] : process.env.ANEK_DISK)?.replace(/\/$/, "");
  if (!to) throw new Error("куда? --to /Volumes/Transcend/ANEK или ANEK_DISK=… в .env");
  // диск не подключён: иначе rclone молча создаст папку на системном диске
  const vol = to.match(/^\/Volumes\/[^/]+/)?.[0];
  if (vol && !existsSync(vol)) throw new Error(`диск ${vol} не подключён`);
  return to;
}

function run(cmd: string, args: string[], input?: Buffer) {
  const r = spawnSync(cmd, args, { input, maxBuffer: 1 << 30 });
  if (r.error) throw new Error(`${cmd}: ${r.error.message}${cmd === "rclone" ? " (brew install rclone)" : ""}`);
  if (r.status !== 0) throw new Error(`${cmd} ${args[0]}: ${r.stderr.toString().slice(-800)}`);
  return r.stdout;
}
/** --size-only: exFAT хранит время с точностью 2 с; имена рендеров — хэши содержимого, поэтому размера достаточно. */
const copy = (from: string, to: string, extra: string[] = []) => run("rclone", ["copy", from, to, "--exclude", ".DS_Store", "--exclude", "._*", ...extra]);

const dumpDb = () => run("docker", ["exec", "anek-db", "pg_dump", "-U", "anek", "-d", "anek", "--no-owner", "--clean", "--if-exists"]);
const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");

async function push() {
  const to = place();
  const tmp = mkdtempSync(join(tmpdir(), "anek-disk-"));
  try {
    const dump = gzipSync(dumpDb());
    for (const n of ["anek-latest.sql.gz", `anek-${stamp()}.sql.gz`]) writeFileSync(join(tmp, n), dump);
    copy(tmp, `${to}/db`, ["--ignore-times"]);
    console.log(`база → ${to}/db (${(dump.length / 1e6).toFixed(1)} МБ)`);

    // последний рендер каждого эпизода и сборника, если файл ещё на диске (опубликованные mp4 удаляются, обложки остаются)
    const { db, close } = connect();
    const rows = await db.select().from(T.renders).orderBy(desc(T.renders.createdAt)).finally(close);
    const seen = new Set<string>(), files: string[] = [];
    for (const r of rows) {
      const key = r.episodeId ?? `c:${r.compilationId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      for (const ext of [".mp4", ".cover.jpg"]) {
        const f = r.path.replace(/\.mp4$/, ext);
        if (existsSync(join(ROOT, f))) files.push(f.replace(/^renders\//, ""));
      }
    }
    const list = join(tmp, "files.txt");
    writeFileSync(list, files.join("\n") + "\n");
    run("rclone", ["copy", join(ROOT, "renders"), `${to}/renders`, "--files-from", list, "--size-only"]);
    console.log(`ролики → ${to}/renders (${files.filter((f) => f.endsWith(".mp4")).length} mp4, ${files.filter((f) => f.endsWith(".jpg")).length} обложек)`);
    if (flag("raw")) {
      copy(join(DATA, "raw"), `${to}/data-raw`, ["--size-only"]);
      console.log(`датасеты → ${to}/data-raw`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function pull() {
  const from = place();
  const tmp = mkdtempSync(join(tmpdir(), "anek-disk-"));
  try {
    run("rclone", ["copy", `${from}/db/anek-latest.sql.gz`, tmp]);
    const sql = gunzipSync(readFileSync(join(tmp, "anek-latest.sql.gz")));
    const has = Number(run("docker", ["exec", "anek-db", "psql", "-U", "anek", "-d", "anek", "-Atc",
      "select case when to_regclass('public.posts') is null then 0 else (xpath('/row/n/text()', query_to_xml('select count(*) n from posts', false, true, '')))[1]::text::int end"]).toString().trim());
    if (has && !flag("force")) throw new Error(`в здешней базе уже ${has} постов; заменить её копией — --force (старая сохранится в data/backups/)`);
    if (has) {
      mkdirSync(join(DATA, "backups"), { recursive: true });
      writeFileSync(join(DATA, "backups", `before-pull-${stamp()}.sql.gz`), gzipSync(dumpDb()));
    }
    run("docker", ["exec", "-i", "anek-db", "psql", "-q", "-v", "ON_ERROR_STOP=1", "--single-transaction", "-U", "anek", "-d", "anek"], sql);
    console.log("база восстановлена");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  copy(`${from}/renders`, join(ROOT, "renders"), ["--size-only"]);
  console.log("ролики → renders/");
  if (flag("raw")) { copy(`${from}/data-raw`, join(DATA, "raw"), ["--size-only"]); console.log("датасеты → data/raw/"); }
}

const cmd = process.argv[2];
if (cmd === "push") await push();
else if (cmd === "pull") await pull();
else if (cmd === "status") {
  const to = place();
  for (const d of ["db", "renders", "data-raw"]) {
    const r = spawnSync("rclone", ["size", `${to}/${d}`], { encoding: "utf8" });
    console.log(`${d}: ${r.status === 0 ? r.stdout.trim().replace(/\n/g, ", ") : "нет"}`);
  }
} else { console.error("usage: pnpm disk push|pull|status [--to <папка или rclone remote>] [--raw] [--force]"); process.exitCode = 1; }
