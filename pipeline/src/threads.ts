/**
 * Threads: тексты анекдотов через официальный Threads API (docs/THREADS.md).
 *   pnpm threads doctor                                  — токен, аккаунт, лимит публикаций
 *   pnpm posts plan --account th-ru --per-day 3 --days 7 — запланировать тексты (дословный оригинал)
 *   pnpm threads push [--account th-ru] [--limit 1] [--dry-run] — опубликовать, чему пора; то же делает pnpm ig push по расписанию
 *   pnpm threads refresh [--account th-ru]               — продлить токен (живёт 60 дней) и записать его в .env
 * Токены в .env: THREADS_TOKEN_RU, THREADS_TOKEN_EN, THREADS_TOKEN_DE — по одному на аккаунт.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { and, asc, eq, lte } from "drizzle-orm";
import { connect, schema as T, type Db } from "@jf/db";
import { LIMITS } from "./publish/captions.js";
import { ROOT } from "./util.js";

const ENV = join(ROOT, ".env");
if (existsSync(ENV)) process.loadEnvFile(ENV);
const API = () => process.env.THREADS_GRAPH_BASE || "https://graph.threads.com"; // base — для тестов с заглушкой
const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const keyOf = (locale: string) => `THREADS_TOKEN_${locale.toUpperCase()}`;

async function api<R>(token: string, method: "GET" | "POST", path: string, params: Record<string, string> = {}): Promise<R> {
  const p = new URLSearchParams(params);
  const res = await fetch(`${API()}/${path}${method === "GET" && [...p].length ? `?${p}` : ""}`, {
    method, headers: { Authorization: `Bearer ${token}` }, body: method === "POST" ? p : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as R & { error?: { message?: string; code?: number } };
  if (!res.ok || json.error) throw new Error(`Threads ${method} ${path}: ${json.error?.message ?? `HTTP ${res.status}`}`);
  return json;
}

/** Активные аккаунты Threads, для которых задан токен. */
async function ready(db: Db) {
  const rows = await db.select().from(T.accounts).where(and(eq(T.accounts.platform, "threads"), eq(T.accounts.active, true)));
  return rows.filter((a) => !arg("account") || a.id === arg("account")).map((a) => ({ ...a, token: process.env[keyOf(a.locale)] }));
}

/** По одному посту на аккаунт за запуск: если Мак долго спал, просроченное не выльется в ленту разом. */
export async function pushThreads(db: Db, dry = false) {
  for (const a of await ready(db)) {
    if (!a.token && !dry) continue;
    const due = await db.select().from(T.posts).where(and(eq(T.posts.accountId, a.id), eq(T.posts.state, "planned"), eq(T.posts.kind, "text"), lte(T.posts.scheduledAt, new Date())))
      .orderBy(asc(T.posts.scheduledAt)).limit(Number(arg("limit") ?? 1));
    for (const p of due) {
      const label = `#${p.id} ${a.id} «${p.title}»`;
      if (dry) { console.log(`· ${label}\n${p.caption}\n`); continue; }
      try {
        if (p.caption.length > LIMITS.threads) throw new Error(`текст ${p.caption.length} знаков, лимит ${LIMITS.threads}`);
        // queued до отправки: если процесс упадёт посередине, пост не уйдёт второй раз
        await db.update(T.posts).set({ state: "queued", updatedAt: new Date() }).where(eq(T.posts.id, p.id));
        const me = await api<{ id: string; username: string }>(a.token!, "GET", "v1.0/me", { fields: "id,username" });
        if (a.handle && me.username !== a.handle) throw new Error(`токен от @${me.username}, а аккаунт ${a.id} — @${a.handle}`);
        const c = await api<{ id: string }>(a.token!, "POST", `v1.0/${me.id}/threads`, { media_type: "TEXT", text: p.caption });
        const m = await api<{ id: string }>(a.token!, "POST", `v1.0/${me.id}/threads_publish`, { creation_id: c.id });
        const link = await api<{ permalink?: string }>(a.token!, "GET", `v1.0/${m.id}`, { fields: "permalink" }).catch(() => undefined);
        await db.update(T.posts).set({ state: "published", url: link?.permalink ?? null, publishedAt: new Date(), error: null, updatedAt: new Date() }).where(eq(T.posts.id, p.id));
        console.log(`✓ ${label} → ${link?.permalink ?? m.id}`);
      } catch (e) {
        const msg = (e as Error).message;
        await db.update(T.posts).set({ state: "error", error: msg.slice(0, 500), updatedAt: new Date() }).where(eq(T.posts.id, p.id));
        console.error(`✗ ${label}: ${msg}`);
        process.exitCode = 1;
      }
    }
  }
}

async function doctor(db: Db) {
  const list = await ready(db);
  if (!list.length) console.log("нет активных аккаунтов threads в content/accounts.json (active: true, затем pnpm db sync)");
  for (const a of list) {
    if (!a.token) { console.log(`✗ ${a.id}: нет ${keyOf(a.locale)} в .env — docs/THREADS.md`); process.exitCode = 1; continue; }
    const me = await api<{ id: string; username: string }>(a.token, "GET", "v1.0/me", { fields: "id,username" });
    const l = await api<{ data: { quota_usage: number }[] }>(a.token, "GET", `v1.0/${me.id}/threads_publishing_limit`, { fields: "quota_usage" });
    console.log(`✓ ${a.id}: @${me.username}, опубликовано за 24 ч ${l.data[0]?.quota_usage ?? 0} из 250`);
  }
}

async function refresh(db: Db) {
  for (const a of (await ready(db)).filter((x) => x.token)) {
    const r = await api<{ access_token: string; expires_in: number }>(a.token!, "GET", "refresh_access_token", { grant_type: "th_refresh_token", access_token: a.token! });
    const key = keyOf(a.locale);
    writeFileSync(ENV, readFileSync(ENV, "utf8").replace(new RegExp(`^${key}=.*$`, "m"), () => `${key}=${r.access_token}`), { mode: 0o600 });
    console.log(`✓ ${a.id}: токен продлён на ${Math.round(r.expires_in / 86400)} дн.`);
  }
}

if (process.argv[1]?.endsWith("threads.ts")) {
  const { db, close } = connect();
  try {
    const cmd = process.argv[2];
    if (cmd === "doctor") await doctor(db);
    else if (cmd === "push") await pushThreads(db, process.argv.includes("--dry-run"));
    else if (cmd === "refresh") await refresh(db);
    else { console.error("usage: pnpm threads doctor|push|refresh [--account th-ru] [--limit 1] [--dry-run]"); process.exitCode = 1; }
  } finally { await close(); }
}
