/**
 * Instagram напрямую через Graph API (без Postiz, домена и туннеля): docs/INSTAGRAM.md.
 *   pnpm ig doctor                         — токен, доступные Instagram-аккаунты, лимит публикаций
 *   pnpm ig accounts [--write]             — аккаунты страниц → igUserId в content/accounts.json (по handle), затем pnpm db sync
 *   pnpm ig push [--account ig-ru] [--limit 3] [--ignore-schedule] [--dry-run] [--keep] [--direct]   (--keep: не удалять mp4 после публикации)
 *                                          — опубликовать запланированные посты (pnpm posts plan), у которых подошло время:
 *                                            загрузка mp4 с диска → обработка → публикация, AI-метка is_ai_generated=true
 *   pnpm ig link [--account ig-ru]         — посты, выложенные вручную (pnpm board), связать с медиа в Instagram по ссылке
 *   pnpm ig metrics                        — просмотры, охват, лайки, комментарии, репосты, сохранения, время просмотра → post_metrics;
 *                                            подписчики → account_metrics (то же делает pnpm metrics pull)
 * Расписание: infra/launchd/com.anek.ig.plist (push каждые 15 мин) — загружать только с согласия пользователя.
 * Публикуются только рендеры с настоящей озвучкой (TEST_VOICES — нет), подпись с маркировкой уже в posts.caption.
 */
import { existsSync, rmSync } from "node:fs";
import { openTunnel, type Tunnel } from "./publish/tunnel.js";
import { join } from "node:path";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lte } from "drizzle-orm";
import { TEST_VOICES } from "@jf/core";
import { connect, schema as T, type Db } from "@jf/db";
import * as IG from "./publish/instagram.js";
import { ROOT } from "./util.js";
import { readFileSync, writeFileSync } from "node:fs";

/** Дольше этого (с) прямая загрузка rupload обрывается (ProcessingFailedError) — публикуем по ссылке. */
const DIRECT_MAX_SEC = 25;
const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));

function arg(name: string, def?: string) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
}
const flag = (n: string) => process.argv.includes(`--${n}`);

async function igAccountsOf(db: Db, only?: string) {
  const rows = await db.select().from(T.accounts).where(and(eq(T.accounts.platform, "instagram"), eq(T.accounts.active, true)));
  return rows.filter((a) => (!only || a.id === only));
}

async function doctor(db: Db) {
  if (!IG.hasToken()) {
    console.log("✗ META_ACCESS_TOKEN не задан в .env — см. docs/INSTAGRAM.md (шаги 1–4)");
    process.exitCode = 1;
    return;
  }
  const u = await IG.me();
  console.log(`✓ токен: ${u.name} (${u.id}), Graph ${process.env.META_GRAPH_VERSION || "v24.0"}`);
  const list = await IG.igAccounts();
  if (!list.length) console.log("✗ нет страниц Facebook с привязанным Instagram (Business/Creator) — привяжите аккаунт к странице");
  for (const a of list) console.log(`  @${a.username}  id ${a.id}  подписчиков ${a.followers_count ?? "?"}  (страница «${a.page}»)`);
  for (const a of await igAccountsOf(db)) {
    if (!a.igUserId) { console.log(`· ${a.id}: нет igUserId → pnpm ig accounts --write && pnpm db sync`); continue; }
    const l = await IG.publishingLimit(a.igUserId);
    console.log(`✓ ${a.id} (@${a.handle ?? "?"}): опубликовано через API за 24 ч ${l.used} из ${l.total}`);
  }
}

function accountsFile() {
  const p = join(ROOT, "content", "accounts.json");
  return { p, data: readJson(p) as { accounts: { id: string; platform: string; handle: string; igUserId?: string }[] } };
}

async function accounts() {
  const list = await IG.igAccounts();
  const { p, data } = accountsFile();
  let changed = 0;
  for (const a of data.accounts.filter((x) => x.platform === "instagram")) {
    const handle = a.handle.replace(/^@/, "").toLowerCase();
    const hit = handle ? list.find((x) => x.username.toLowerCase() === handle) : undefined;
    console.log(`${a.id.padEnd(6)} handle «${a.handle || "—"}» → ${hit ? `${hit.id} (@${hit.username})` : "не найден среди аккаунтов страниц"}`);
    if (hit && a.igUserId !== hit.id) { a.igUserId = hit.id; changed++; }
  }
  if (!data.accounts.some((a) => a.platform === "instagram" && a.handle)) console.log("впишите handle Instagram-аккаунтов в content/accounts.json (поле handle)");
  if (flag("write") && changed) {
    writeFileSync(p, JSON.stringify(data, null, 2) + "\n");
    console.log(`записано: ${changed} → pnpm db sync`);
  } else if (changed) console.log("для записи: --write");
}

/** Рендер поста: явный, последний рендер сборника или последний рендер эпизода с настоящей озвучкой. */
async function renderOf(db: Db, p: typeof T.posts.$inferSelect) {
  if (p.renderId) return (await db.select().from(T.renders).where(eq(T.renders.id, p.renderId)))[0];
  const rows = p.compilationId
    ? await db.select().from(T.renders).where(eq(T.renders.compilationId, p.compilationId)).orderBy(desc(T.renders.createdAt))
    : p.episodeId ? await db.select().from(T.renders).where(eq(T.renders.episodeId, p.episodeId)).orderBy(desc(T.renders.createdAt)) : [];
  return rows.find((r) => r.voice && !TEST_VOICES.includes(r.voice));
}

async function push(db: Db) {
  const accs = (await igAccountsOf(db, arg("account"))).filter((a) => a.igUserId);
  if (!accs.length) throw new Error("нет активных Instagram-аккаунтов с igUserId (pnpm ig accounts --write, pnpm db sync)");
  const limit = Number(arg("limit", "3"));
  const dry = flag("dry-run");
  const conds = [eq(T.posts.state, "planned"), inArray(T.posts.accountId, accs.map((a) => a.id)), inArray(T.posts.kind, ["video", "compilation", "story"])];
  if (!flag("ignore-schedule")) conds.push(lte(T.posts.scheduledAt, new Date()));
  const due = await db.select().from(T.posts).where(and(...conds)).orderBy(asc(T.posts.scheduledAt)).limit(limit);
  if (!due.length) return console.log("нет постов, которым пора выходить");
  const quota = new Map<string, { used: number; total: number }>();
  for (const p of due) {
    const acc = accs.find((a) => a.id === p.accountId)!;
    const r = await renderOf(db, p);
    const file = r ? join(ROOT, r.path) : undefined;
    const label = `#${p.id} ${p.accountId} ${p.kind} ${p.episodeId ?? p.compilationId}`;
    if (!r || !file || !existsSync(file)) {
      console.log(`✗ ${label}: нет рендера с настоящей озвучкой (pnpm render --voiced …)`);
      if (!dry) await db.update(T.posts).set({ state: "error", error: "no publishable render", updatedAt: new Date() }).where(eq(T.posts.id, p.id));
      continue;
    }
    if (dry) { console.log(`· ${label}: ${r.path} (${(r.bytes / 1e6).toFixed(1)} МБ, ${r.durationSec.toFixed(0)} с), подпись ${p.caption.length} симв.`); continue; }
    const q = quota.get(acc.id) ?? (await IG.publishingLimit(acc.igUserId!));
    if (q.used >= q.total - 1) { console.log(`· ${acc.id}: лимит ${q.used}/${q.total} за 24 ч — остальное позже`); continue; }
    let tunnel: Tunnel | undefined;
    try {
      const kind = p.kind === "story" ? "STORIES" : "REELS";
      const cover = join(ROOT, r.path.replace(/\.mp4$/, ".cover.jpg"));
      const reuse = p.igContainerId && (await IG.containerStatus(p.igContainerId).then((s) => s.status_code === "FINISHED", () => false));
      // прямая загрузка (rupload) обрывается на видео длиннее ~30 с и не передаёт обложку — поэтому при наличии обложки
      // или длинном видео ссылка через cloudflared (--direct: всегда rupload, без обложки)
      const viaUrl = !reuse && !flag("direct") && (r.durationSec > DIRECT_MAX_SEC || existsSync(cover));
      if (viaUrl) {
        console.log(`↑ ${label}: ${(r.bytes / 1e6).toFixed(1)} МБ, ${r.durationSec.toFixed(0)} с — по ссылке (cloudflared)…`);
        try { tunnel = await openTunnel(existsSync(cover) ? [file, cover] : [file]); } catch (e) {
          // до Instagram дело не дошло: пост остаётся planned, следующий запуск (launchd, 15 мин) попробует снова
          const msg = `туннель: ${(e as Error).message}`;
          await db.update(T.posts).set({ error: msg.slice(0, 500), updatedAt: new Date() }).where(eq(T.posts.id, p.id));
          console.error(`· ${label}: ${msg}; повтор при следующем запуске`);
          process.exitCode = 1;
          continue;
        }
      }
      const coverUrl = tunnel && existsSync(cover) ? tunnel.url(cover) : undefined;
      const container = reuse
        ? p.igContainerId!
        : await IG.createContainer(acc.igUserId!, { kind, caption: p.caption, coverUrl, thumbOffsetMs: 1500, videoUrl: tunnel?.url(file) });
      await db.update(T.posts).set({ igContainerId: container, state: "queued", updatedAt: new Date() }).where(eq(T.posts.id, p.id));
      if (!reuse && !viaUrl) {
        console.log(`↑ ${label}: загрузка ${(r.bytes / 1e6).toFixed(1)} МБ…`);
        await IG.upload(container, file);
      }
      await IG.waitReady(container);
      await tunnel?.close(); tunnel = undefined;
      const mediaId = await IG.publish(acc.igUserId!, container);
      const m = await IG.media(mediaId).catch(() => undefined);
      await db.update(T.posts).set({
        state: "published", igMediaId: mediaId, url: m?.permalink ?? null, publishedAt: m?.timestamp ? new Date(m.timestamp) : new Date(),
        renderId: r.id, error: null, updatedAt: new Date(),
      }).where(eq(T.posts.id, p.id));
      quota.set(acc.id, { ...q, used: q.used + 1 });
      // опубликованный mp4 больше не нужен: Instagram хранит ролик, а рендер воспроизводим из git (renders.git_sha)
      if (!flag("keep")) rmSync(file, { force: true });
      console.log(`✓ ${label} → ${m?.permalink ?? mediaId}${m?.is_ai_generated ? " (AI-метка)" : ""}`);
    } catch (e) {
      const msg = (e as Error).message;
      await db.update(T.posts).set({ state: "error", error: msg.slice(0, 500), updatedAt: new Date() }).where(eq(T.posts.id, p.id));
      console.error(`✗ ${label}: ${msg}`);
      process.exitCode = 1;
    } finally {
      await tunnel?.close();
    }
  }
}

/** Код Instagram-ссылки: /reel/<code>/ или /p/<code>/. */
const shortcode = (url: string) => url.match(/instagram\.com\/(?:[^/]+\/)?(?:reel|reels|p|tv)\/([^/?#]+)/)?.[1];

async function link(db: Db) {
  let n = 0;
  for (const a of (await igAccountsOf(db, arg("account"))).filter((x) => x.igUserId)) {
    const posts = await db.select().from(T.posts).where(and(eq(T.posts.accountId, a.id), eq(T.posts.state, "published"), isNull(T.posts.igMediaId), isNotNull(T.posts.url)));
    if (!posts.length) continue;
    const media = await IG.recentMedia(a.igUserId!);
    for (const p of posts) {
      const code = shortcode(p.url!);
      const hit = code && media.find((m) => shortcode(m.permalink) === code);
      if (hit) {
        await db.update(T.posts).set({ igMediaId: hit.id, publishedAt: new Date(hit.timestamp), updatedAt: new Date() }).where(eq(T.posts.id, p.id));
        n++;
      } else console.log(`· #${p.id} ${p.url}: не найден среди последних ${media.length} публикаций @${a.handle}`);
    }
  }
  console.log(`связано постов: ${n}`);
}

/** Метрики всех опубликованных постов с igMediaId + подписчики. Вызывается и из pnpm metrics pull. */
export async function pullInstagram(db: Db) {
  if (!IG.hasToken()) return { posts: 0, accounts: 0, skipped: true };
  const posts = await db.select().from(T.posts).where(and(eq(T.posts.state, "published"), isNotNull(T.posts.igMediaId)));
  let n = 0;
  for (const p of posts) {
    try {
      const m = await IG.insights(p.igMediaId!, p.kind === "story" ? "STORIES" : "REELS");
      await db.insert(T.postMetrics).values({ postId: p.id, views: m.views ?? null, likes: m.likes ?? null, comments: m.comments ?? null, shares: m.shares ?? null, saves: m.saved ?? null, raw: { source: "instagram", ...m } });
      n++;
    } catch (e) {
      console.error(`ig post ${p.id}: ${(e as Error).message}`);
    }
  }
  const accs = (await igAccountsOf(db)).filter((a) => a.igUserId);
  const today = new Date().toISOString().slice(0, 10);
  for (const a of accs) {
    try {
      const pr = await IG.profile(a.igUserId!);
      const raw = { source: "instagram", ...pr };
      await db.insert(T.accountMetrics).values({ accountId: a.id, date: today, followers: pr.followers_count, raw })
        .onConflictDoUpdate({ target: [T.accountMetrics.accountId, T.accountMetrics.date], set: { followers: pr.followers_count, raw, capturedAt: new Date() } });
    } catch (e) {
      console.error(`ig account ${a.id}: ${(e as Error).message}`);
    }
  }
  console.log(`instagram: ${n}/${posts.length} posts, ${accs.length} accounts`);
  return { posts: n, accounts: accs.length, skipped: false };
}

if (process.argv[1]?.endsWith("ig.ts")) {
  const cmd = process.argv[2];
  const { db, close } = connect();
  try {
    if (cmd === "doctor") await doctor(db);
    else if (cmd === "accounts") await accounts();
    else if (cmd === "push") await push(db);
    else if (cmd === "link") await link(db);
    else if (cmd === "metrics") await pullInstagram(db);
    else {
      console.error("usage: pnpm ig doctor|accounts [--write]|push [--account ig-ru] [--limit 3] [--ignore-schedule] [--dry-run] [--keep] [--direct]|link|metrics");
      process.exitCode = 1;
    }
  } finally {
    await close();
  }
}
