/**
 * Метрики публикаций.
 *   pnpm metrics pull     — снимок по каждому опубликованному посту (Instagram Graph API напрямую, остальное — Postiz analytics) + подписчики
 *   pnpm metrics report   — docs/metrics-report.md: топ постов, разрезы по площадке, языку, герою, фону
 * Регулярный запуск: infra/launchd/com.anek.metrics.plist (каждые 6 часов).
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { connect, schema as T, type Db } from "@jf/db";
import * as P from "./publish/postiz.js";
import { pullInstagram } from "./ig.js";
import { ROOT } from "./util.js";

/** Имена метрик у разных площадок → наши колонки. */
const FIELDS: Record<string, "views" | "likes" | "comments" | "shares" | "saves" | "followers"> = {
  views: "views", impressions: "views", plays: "views", "video views": "views",
  likes: "likes", favorites: "likes", reactions: "likes",
  comments: "comments", replies: "comments",
  shares: "shares", reposts: "shares", retweets: "shares", quotes: "shares",
  saves: "saves", saved: "saves", bookmarks: "saves",
  followers: "followers", subscribers: "followers", "followers count": "followers",
};

/** Последнее (максимальное) значение каждой серии. */
function totals(series: P.Series[]) {
  const out: Partial<Record<(typeof FIELDS)[string], number>> = {};
  for (const s of series ?? []) {
    const key = FIELDS[s.label.toLowerCase().trim()];
    if (!key) continue;
    const vals = s.data.map((d) => Number(d.total)).filter(Number.isFinite);
    if (vals.length) out[key] = Math.max(out[key] ?? 0, ...vals);
  }
  return out;
}

async function pull(db: Db) {
  // Instagram напрямую (посты с ig_media_id, META_ACCESS_TOKEN в .env); остальное — через Postiz
  await pullInstagram(db);
  if (!process.env.POSTIZ_API_KEY) return console.log("postiz: POSTIZ_API_KEY не задан — пропуск");
  const posts = await db.select().from(T.posts).where(and(eq(T.posts.state, "published"), isNotNull(T.posts.postizPostId)));
  let n = 0;
  for (const p of posts) {
    try {
      const series = await P.postAnalytics(p.postizPostId!, 30);
      const t = totals(series);
      await db.insert(T.postMetrics).values({ postId: p.id, views: t.views ?? null, likes: t.likes ?? null, comments: t.comments ?? null, shares: t.shares ?? null, saves: t.saves ?? null, raw: series });
      n++;
    } catch (e) {
      console.error(`post ${p.id}: ${(e as Error).message}`);
    }
  }
  const accs = await db.select().from(T.accounts).where(and(eq(T.accounts.active, true), isNotNull(T.accounts.postizIntegrationId)));
  const today = new Date().toISOString().slice(0, 10);
  for (const a of accs) {
    try {
      const series = await P.accountAnalytics(a.postizIntegrationId!, 7);
      await db.insert(T.accountMetrics).values({ accountId: a.id, date: today, followers: totals(series).followers ?? null, raw: series })
        .onConflictDoUpdate({ target: [T.accountMetrics.accountId, T.accountMetrics.date], set: { followers: totals(series).followers ?? null, raw: series, capturedAt: new Date() } });
    } catch (e) {
      console.error(`account ${a.id}: ${(e as Error).message}`);
    }
  }
  console.log(`metrics: ${n}/${posts.length} posts, ${accs.length} accounts`);
}

async function report(db: Db) {
  // последний снимок по каждому посту
  const latest = sql`(select distinct on (post_id) * from post_metrics order by post_id, captured_at desc)`;
  const rows = (await db.execute(sql`
    select p.id, p.account_id, a.platform, a.locale, p.kind, p.episode_id, e.title, e.location, e.cast, p.url, p.published_at,
           coalesce(m.views,0) views, coalesce(m.likes,0) likes, coalesce(m.comments,0) comments, coalesce(m.shares,0) shares, coalesce(m.saves,0) saves,
           m.raw, r.duration_sec, r.intro, p.compilation_id
    from posts p join accounts a on a.id = p.account_id left join episodes e on e.id = p.episode_id left join ${latest} m on m.post_id = p.id
    left join renders r on r.id = p.render_id
    where p.state = 'published' and p.kind not in ('story', 'image')`)) as any[];
  const eng = (r: any) => Number(r.likes) + Number(r.comments) * 2 + Number(r.shares) * 3 + Number(r.saves) * 2;
  const by = (key: (r: any) => string) => {
    const g = new Map<string, { n: number; views: number; eng: number }>();
    for (const r of rows) {
      const k = key(r);
      const v = g.get(k) ?? { n: 0, views: 0, eng: 0 };
      v.n++; v.views += Number(r.views); v.eng += eng(r);
      g.set(k, v);
    }
    return [...g.entries()].sort((a, b) => b[1].views - a[1].views)
      .map(([k, v]) => `| ${k} | ${v.n} | ${v.views} | ${Math.round(v.views / v.n)} | ${v.views ? ((100 * v.eng) / v.views).toFixed(1) : "–"}% |`);
  };
  const head = "| | posts | views | views/post | engagement |\n|---|---|---|---|---|";
  const top = [...rows].sort((a, b) => Number(b.views) - Number(a.views)).slice(0, 20)
    .map((r) => `| ${r.account_id} | [${r.title ?? r.episode_id}](${r.url ?? "#"}) | ${r.views} | ${r.likes} | ${r.comments} | ${r.shares} | ${r.saves} |`);
  // эксперименты: формат, длина, время выхода → охват, досмотр (средний просмотр / длина), репосты+сохранения на 1000 просмотров
  const dur = (r: any) => Number(r.duration_sec ?? 0);
  const bucket = (d: number) => (!d ? "—" : d < 20 ? "<20 с" : d < 40 ? "20–40 с" : d < 70 ? "40–70 с" : d < 120 ? "70–120 с" : "120+ с");
  const slot = (r: any) => {
    if (!r.published_at) return "—";
    const h = (new Date(r.published_at).getUTCHours() + 3) % 24; // МСК
    return h < 12 ? "утро (до 12 МСК)" : h < 17 ? "день (12–17)" : "вечер (17+)";
  };
  const exp = (key: (r: any) => string) => {
    const g = new Map<string, { n: number; views: number; reach: number; watch: number; ret: number; nret: number; sv: number }>();
    for (const r of rows) {
      const k = key(r), raw = (r.raw ?? {}) as Record<string, number>;
      const v = g.get(k) ?? { n: 0, views: 0, reach: 0, watch: 0, ret: 0, nret: 0, sv: 0 };
      const w = Number(raw.ig_reels_avg_watch_time ?? 0) / 1000;
      v.n++; v.views += Number(r.views); v.reach += Number(raw.reach ?? 0); v.sv += Number(r.shares) + Number(r.saves); v.watch += w;
      if (w && dur(r)) { v.ret += Math.min(1, w / dur(r)); v.nret++; }
      g.set(k, v);
    }
    return [...g.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) =>
      `| ${k} | ${v.n} | ${Math.round(v.views / v.n)} | ${Math.round(v.reach / v.n)} | ${(v.watch / v.n).toFixed(1)} с | ${v.nret ? Math.round((100 * v.ret) / v.nret) + "%" : "–"} | ${v.views ? ((1000 * v.sv) / v.views).toFixed(1) : "–"} |`);
  };
  const expHead = "| | постов | просмотры/пост | охват/пост | средний просмотр | досмотр | репосты+сохр. на 1000 |\n|---|---|---|---|---|---|---|";
  const md = [
    "# Метрики публикаций", "", `Сгенерировано \`pnpm metrics report\` ${new Date().toISOString().slice(0, 16)}Z. Опубликовано: ${rows.length}.`,
    "Engagement = (лайки + 2·комментарии + 3·репосты + 2·сохранения) / просмотры.", "",
    "## Топ-20 по просмотрам", "", "| аккаунт | эпизод | views | likes | comments | shares | saves |", "|---|---|---|---|---|---|---|", ...top, "",
    "## Эксперименты", "", "Сравнение форматов (docs/EXPERIMENTS.md). Досмотр = средний просмотр / длина ролика.", "",
    "### Формат", "", expHead, ...exp((r) => (r.kind === "compilation" ? "сборник" : "один анекдот")), "",
    "### Длина", "", expHead, ...exp((r) => bucket(dur(r))), "",
    "### Время выхода", "", expHead, ...exp(slot), "",
    "### Карта в начале", "", "Одиночные анекдоты: наезд по карте Анекдотска (1,3 с) или сразу анекдот. С 17.12.2026 ролики чередуются.", "", expHead,
    ...exp((r) => (r.kind === "compilation" ? "сборник" : r.intro === "map" ? "с картой" : "без карты")), "",
    "## По площадкам", "", head, ...by((r) => r.platform), "",
    "## По языкам", "", head, ...by((r) => r.locale), "",
    "## По фону", "", head, ...by((r) => r.location ?? "—"), "",
    "## По первому персонажу в касте", "", head, ...by((r) => (r.cast?.[0] as string) ?? "—"), "",
  ].join("\n");
  writeFileSync(join(ROOT, "docs", "metrics-report.md"), md);
  console.log(`docs/metrics-report.md (${rows.length} published posts)`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const cmd = process.argv[2];
  const { db, close } = connect();
  try {
    if (cmd === "pull") await pull(db);
    else if (cmd === "report") await report(db);
    else {
      console.error("usage: metrics pull|report");
      process.exitCode = 1;
    }
  } finally {
    await close();
  }
}
