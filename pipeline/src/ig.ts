/**
 * Instagram напрямую через Graph API (без Postiz, домена и туннеля): docs/INSTAGRAM.md.
 *   pnpm ig doctor                         — токен, доступные Instagram-аккаунты, лимит публикаций
 *   pnpm ig accounts [--write]             — аккаунты страниц → igUserId в content/accounts.json (по handle), затем pnpm db sync
 *   pnpm ig push [--account ig-ru] [--limit 3] [--ignore-schedule] [--dry-run] [--keep] [--direct]   (--keep: не удалять mp4 после публикации)
 *                                          — опубликовать запланированные посты (pnpm posts plan), у которых подошло время:
 *                                            загрузка mp4 с диска → обработка → публикация, AI-метка is_ai_generated=true
 *   pnpm ig photo --file out/map/anekdotsk-karta.jpg --title "Карта Анекдотска" [--alt "…"] [--account ig-ru] — фотопост (JPEG, 4:5)
 *   pnpm ig story [--dry-run]              — один вышедший Reel (одиночный, до 60 с, старше суток, самый просматриваемый из ещё не
 *                                            показанных) → сторис. Раз в сутки после STORY_HOUR это же делает pnpm ig push
 *   pnpm ig link [--account ig-ru]         — посты, выложенные вручную (pnpm board), связать с медиа в Instagram по ссылке
 *   pnpm ig metrics                        — просмотры, охват, лайки, комментарии, репосты, сохранения, время просмотра → post_metrics;
 *                                            подписчики → account_metrics (то же делает pnpm metrics pull)
 * Расписание: infra/launchd/com.anek.ig.plist (push каждые 15 мин) — загружать только с согласия пользователя.
 * Публикуются только рендеры с настоящей озвучкой (TEST_VOICES — нет), подпись с маркировкой уже в posts.caption.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { openTunnel, type Tunnel } from "./publish/tunnel.js";
import { join, resolve } from "node:path";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lte } from "drizzle-orm";
import { TEST_VOICES, type Locale } from "@jf/core";
import { disclosure, finish, tagsFor } from "./publish/captions.js";
import { connect, schema as T, type Db } from "@jf/db";
import * as IG from "./publish/instagram.js";
import { pushThreads } from "./threads.js";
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
  const conds = [eq(T.posts.state, "planned"), inArray(T.posts.accountId, accs.map((a) => a.id)), inArray(T.posts.kind, ["video", "compilation"])];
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
        : await IG.createContainer(acc.igUserId!, { kind: "REELS", caption: p.caption, coverUrl, thumbOffsetMs: 1500, videoUrl: tunnel?.url(file) });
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

/** Сторис видео через API — не длиннее 60 с; автоматическая сторис — раз в сутки, не раньше STORY_HOUR по Берлину. */
const STORY_MAX_SEC = 60;
const STORY_HOUR = 11;
const DAY = 24 * 3600 * 1000;

/**
 * Одна сторис из уже вышедшего Reel. mp4 на диске уже удалён, поэтому скачиваем ролик у Instagram (media_url) во временную
 * папку и загружаем заново: по своей же ссылке Instagram файл не берёт (ошибка 2207076).
 * Каждый ролик показываем один раз (в posts на эпизод одна строка kind=story). auto — вызов из push: не чаще раза в сутки,
 * неудачная попытка тоже считается, чтобы не повторять её каждые 15 минут; на следующий день ролик снова в очереди.
 * Ссылку-стикер на Reel Instagram API поставить не даёт.
 */
async function story(db: Db, auto = false) {
  const hour = Number(new Date().toLocaleString("en-GB", { hour: "2-digit", hour12: false, timeZone: "Europe/Berlin" }));
  if (auto && (hour < STORY_HOUR || hour >= 22)) return;
  for (const acc of (await igAccountsOf(db, arg("account"))).filter((a) => a.igUserId)) {
    const shown = await db.select().from(T.posts).where(and(eq(T.posts.accountId, acc.id), eq(T.posts.kind, "story")));
    // 23 ч, а не 24: иначе время выхода каждый день сползает
    if (auto && shown.some((s) => Date.now() - s.updatedAt.getTime() < DAY - 3600_000)) continue;
    const used = new Set(shown.filter((s) => s.state !== "error").map((s) => s.episodeId));
    const reels = await db.select({ p: T.posts, sec: T.renders.durationSec }).from(T.posts).innerJoin(T.renders, eq(T.renders.id, T.posts.renderId))
      .where(and(eq(T.posts.accountId, acc.id), eq(T.posts.kind, "video"), eq(T.posts.state, "published"), isNotNull(T.posts.igMediaId), lte(T.posts.publishedAt, new Date(Date.now() - DAY))));
    const fit = reels.filter((r) => r.p.episodeId && !used.has(r.p.episodeId) && r.sec <= STORY_MAX_SEC);
    const views = new Map<number, number>();
    for (const r of fit) {
      const [m] = await db.select().from(T.postMetrics).where(eq(T.postMetrics.postId, r.p.id)).orderBy(desc(T.postMetrics.capturedAt)).limit(1);
      views.set(r.p.id, m?.views ?? 0);
    }
    const best = fit.sort((a, b) => views.get(b.p.id)! - views.get(a.p.id)!)[0]?.p;
    if (!best) { if (!auto) console.log(`${acc.id}: нет подходящих роликов для сторис`); continue; }
    const label = `сторис «${best.title}» (${views.get(best.id)} просмотров) ${best.url}`;
    if (flag("dry-run")) { console.log(`· ${label}`); continue; }
    const [row] = await db.insert(T.posts).values({
      accountId: acc.id, episodeId: best.episodeId, renderId: best.renderId, kind: "story", caption: "", title: best.title,
      disclosureVersion: best.disclosureVersion, state: "queued", scheduledAt: new Date(),
    }).onConflictDoUpdate({ target: [T.posts.accountId, T.posts.episodeId, T.posts.kind], set: { state: "queued", error: null, scheduledAt: new Date(), updatedAt: new Date() } }).returning();
    const tmp = mkdtempSync(join(tmpdir(), "anek-story-"));
    let tunnel: Tunnel | undefined;
    await finishPost(db, row.id, acc.igUserId!, label, async () => {
      const videoUrl = await IG.mediaFileUrl(best.igMediaId!);
      if (!videoUrl) throw new Error("Instagram не отдал файл ролика (media_url)");
      const res = await fetch(videoUrl);
      if (!res.ok) throw new Error(`ролик не скачался: HTTP ${res.status}`);
      const file = join(tmp, "story.mp4");
      writeFileSync(file, Buffer.from(await res.arrayBuffer()));
      const sec = reels.find((r) => r.p.id === best.id)!.sec;
      if (sec > DIRECT_MAX_SEC) {
        tunnel = await openTunnel([file]);
        return IG.createContainer(acc.igUserId!, { kind: "STORIES", videoUrl: tunnel.url(file) });
      }
      const id = await IG.createContainer(acc.igUserId!, { kind: "STORIES" });
      await IG.upload(id, file);
      return id;
    });
    await tunnel?.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Контейнер → обработка → публикация → запись в posts (сторис и фото). */
async function finishPost(db: Db, id: number, igUserId: string, label: string, create: () => Promise<string>) {
  try {
    const container = await create();
    await db.update(T.posts).set({ igContainerId: container, updatedAt: new Date() }).where(eq(T.posts.id, id));
    await IG.waitReady(container, 600, 5);
    const mediaId = await IG.publish(igUserId, container);
    const m = await IG.media(mediaId).catch(() => undefined);
    await db.update(T.posts).set({ state: "published", igMediaId: mediaId, url: m?.permalink ?? null, publishedAt: new Date(), updatedAt: new Date() }).where(eq(T.posts.id, id));
    console.log(`✓ ${label} → ${m?.permalink ?? mediaId}${m?.is_ai_generated ? " (AI-метка)" : ""}`);
  } catch (e) {
    const msg = (e as Error).message;
    await db.update(T.posts).set({ state: "error", error: msg.slice(0, 500), updatedAt: new Date() }).where(eq(T.posts.id, id));
    console.error(`✗ ${label}: ${msg}`);
    process.exitCode = 1;
  }
}

/** Фотопост с диска (карта города и т. п.): подпись — название и хэштеги, как у роликов. */
async function photo(db: Db) {
  const file = arg("file") && resolve(process.env.INIT_CWD ?? ROOT, arg("file")!), title = arg("title");
  if (!file || !title || !existsSync(file) || !/\.jpe?g$/i.test(file)) throw new Error("нужны --file <существующий .jpg> и --title");
  const [acc] = (await igAccountsOf(db, arg("account", "ig-ru"))).filter((a) => a.igUserId);
  if (!acc) throw new Error("нет такого Instagram-аккаунта с igUserId");
  const caption = finish(`${title}\n\n${tagsFor(acc.locale as Locale, "instagram")}`);
  if (flag("dry-run")) return console.log(`· ${acc.id}: ${file}\n${caption}`);
  const tunnel = await openTunnel([file]);
  try {
    const [row] = await db.insert(T.posts).values({ accountId: acc.id, kind: "image", caption, title, disclosureVersion: disclosure().version, state: "queued", scheduledAt: new Date() }).returning();
    await finishPost(db, row.id, acc.igUserId!, `фото «${title}»`, () => IG.createImageContainer(acc.igUserId!, { imageUrl: tunnel.url(file), caption, altText: arg("alt") }));
  } finally {
    await tunnel.close();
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
    else if (cmd === "push") {
      await push(db);
      // после роликов по расписанию — одна сторис в сутки и тексты в Threads (если есть токен)
      if (!flag("dry-run")) { await story(db, true); await pushThreads(db); }
    }
    else if (cmd === "story") await story(db);
    else if (cmd === "photo") await photo(db);
    else if (cmd === "link") await link(db);
    else if (cmd === "metrics") await pullInstagram(db);
    else {
      console.error("usage: pnpm ig doctor|accounts [--write]|push [--account ig-ru] [--limit 3] [--ignore-schedule] [--dry-run] [--keep] [--direct]|photo --file --title|story [--dry-run]|link|metrics");
      process.exitCode = 1;
    }
  } finally {
    await close();
  }
}
