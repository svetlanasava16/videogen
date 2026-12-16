/**
 * Instagram Graph API напрямую (без Postiz): публикация Reels/Stories из локального файла и метрики.
 * Вход — Facebook Login for Business: профессиональный Instagram (Business/Creator), привязанный к странице Facebook.
 * Только этот вариант умеет загружать видео с диска (rupload.facebook.com); вход через Instagram Login требует
 * публичную ссылку на видео, а её у нас нет без домена и туннеля.
 * Документация: https://developers.facebook.com/docs/instagram-platform/content-publishing/
 * Токен: META_ACCESS_TOKEN в корневом .env (долгоживущий токен пользователя или системного пользователя Business Manager),
 * права instagram_basic, instagram_content_publish, instagram_manage_insights, pages_show_list, pages_read_engagement.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../util.js";

if (existsSync(join(ROOT, ".env"))) process.loadEnvFile(join(ROOT, ".env"));

const V = () => process.env.META_GRAPH_VERSION || "v24.0";
// META_GRAPH_BASE / META_RUPLOAD_BASE — только для тестов с заглушкой
const GRAPH = () => `${process.env.META_GRAPH_BASE || "https://graph.facebook.com"}/${V()}`;
const RUPLOAD = () => process.env.META_RUPLOAD_BASE || "https://rupload.facebook.com";

export function token() {
  const t = process.env.META_ACCESS_TOKEN;
  if (!t || t === "PASTE_TOKEN_HERE") throw new Error("нет META_ACCESS_TOKEN в .env — см. docs/INSTAGRAM.md");
  return t;
}
export const hasToken = () => !!process.env.META_ACCESS_TOKEN && process.env.META_ACCESS_TOKEN !== "PASTE_TOKEN_HERE";

type GraphError = { error?: { message?: string; type?: string; code?: number; error_subcode?: number; error_user_msg?: string } };

export class IgError extends Error {
  constructor(msg: string, readonly code?: number) { super(msg); }
}

async function graph<T>(method: "GET" | "POST", path: string, params: Record<string, string | number | boolean | undefined> = {}): Promise<T> {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) p.set(k, String(v));
  const url = `${GRAPH()}/${path}${method === "GET" && [...p].length ? `?${p}` : ""}`;
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token()}`, ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    body: method === "POST" ? p : undefined,
  });
  const text = await res.text();
  const json = (text ? JSON.parse(text) : {}) as T & GraphError;
  if (!res.ok || json.error) {
    const e = json.error ?? {};
    throw new IgError(`Instagram ${method} ${path.split("?")[0]}: ${e.error_user_msg || e.message || `HTTP ${res.status}`}${e.code ? ` (code ${e.code}${e.error_subcode ? `/${e.error_subcode}` : ""})` : ""}`, e.code);
  }
  return json;
}

export const me = () => graph<{ id: string; name: string }>("GET", "me", { fields: "id,name" });

/** Страницы пользователя с привязанными Instagram-аккаунтами. */
export async function igAccounts() {
  const r = await graph<{ data: { id: string; name: string; instagram_business_account?: { id: string; username: string; followers_count?: number } }[] }>(
    "GET", "me/accounts", { fields: "name,instagram_business_account{id,username,followers_count}", limit: 100 });
  return r.data.filter((p) => p.instagram_business_account).map((p) => ({ page: p.name, ...p.instagram_business_account! }));
}

export const profile = (igUserId: string) =>
  graph<{ id: string; username: string; followers_count: number; media_count: number }>("GET", igUserId, { fields: "username,followers_count,media_count" });

/** Сколько публикаций через API за последние 24 ч и лимит (100 постов на 24 ч). */
export async function publishingLimit(igUserId: string) {
  const r = await graph<{ data: { quota_usage: number; config?: { quota_total: number; quota_duration: number } }[] }>(
    "GET", `${igUserId}/content_publishing_limit`, { fields: "quota_usage,config" });
  const d = r.data[0];
  return { used: d?.quota_usage ?? 0, total: d?.config?.quota_total ?? 100 };
}

/** Контейнер под загрузку с диска. AI-метку (is_ai_generated) ставим всегда: у нас голос ИИ. */
export async function createContainer(igUserId: string, o: { kind: "REELS" | "STORIES"; caption?: string; coverUrl?: string; thumbOffsetMs?: number; shareToFeed?: boolean; videoUrl?: string }) {
  return (await graph<{ id: string }>("POST", `${igUserId}/media`, {
    media_type: o.kind,
    // video_url: Instagram сам скачивает видео по ссылке (длинные Reels); иначе — загрузка файла через rupload
    video_url: o.videoUrl,
    upload_type: o.videoUrl ? undefined : "resumable",
    caption: o.kind === "REELS" ? o.caption : undefined,
    share_to_feed: o.kind === "REELS" ? (o.shareToFeed ?? true) : undefined,
    cover_url: o.coverUrl,
    thumb_offset: o.coverUrl ? undefined : o.thumbOffsetMs,
    is_ai_generated: true,
  })).id;
}

/** Фотопост: JPEG по ссылке, пропорции от 4:5 до 1.91:1. */
export async function createImageContainer(igUserId: string, o: { imageUrl: string; caption: string; altText?: string }) {
  return (await graph<{ id: string }>("POST", `${igUserId}/media`, { image_url: o.imageUrl, caption: o.caption, alt_text: o.altText, is_ai_generated: true })).id;
}

/** Ссылка на файл опубликованного ролика на серверах Instagram: из неё делаем сторис (mp4 на диске уже удалён). */
export const mediaFileUrl = async (id: string) => (await graph<{ media_url?: string }>("GET", id, { fields: "media_url" })).media_url;

/** Загрузка файла целиком (rupload, resumable с offset 0). */
export async function upload(containerId: string, file: string) {
  const size = statSync(file).size;
  const res = await fetch(`${RUPLOAD()}/ig-api-upload/${V()}/${containerId}`, {
    method: "POST",
    headers: { Authorization: `OAuth ${token()}`, offset: "0", file_size: String(size) },
    body: readFileSync(file),
  });
  const text = await res.text();
  if (!res.ok || !/"success"\s*:\s*true/.test(text)) throw new IgError(`Instagram upload: HTTP ${res.status} ${text.slice(0, 300)}`);
}

export const containerStatus = (id: string) =>
  graph<{ status_code: "EXPIRED" | "ERROR" | "FINISHED" | "IN_PROGRESS" | "PUBLISHED"; status?: string }>("GET", id, { fields: "status_code,status" });

/** Ждём обработку видео (FINISHED); ERROR/EXPIRED — исключение. */
export async function waitReady(id: string, timeoutSec = 600, everySec = 15) {
  const until = Date.now() + timeoutSec * 1000;
  for (;;) {
    const s = await containerStatus(id);
    if (s.status_code === "FINISHED" || s.status_code === "PUBLISHED") return s;
    if (s.status_code === "ERROR" || s.status_code === "EXPIRED") throw new IgError(`контейнер ${id}: ${s.status_code} ${s.status ?? ""}`);
    if (Date.now() > until) throw new IgError(`контейнер ${id}: не обработан за ${timeoutSec} с (${s.status_code})`);
    await new Promise((r) => setTimeout(r, everySec * 1000));
  }
}

export const publish = async (igUserId: string, containerId: string) =>
  (await graph<{ id: string }>("POST", `${igUserId}/media_publish`, { creation_id: containerId })).id;

export const media = (id: string) =>
  graph<{ id: string; permalink?: string; timestamp?: string; is_ai_generated?: boolean; media_product_type?: string }>("GET", id, { fields: "permalink,timestamp,is_ai_generated,media_product_type" });

/** Последние публикации аккаунта (для привязки постов, выложенных вручную через pnpm board). */
export async function recentMedia(igUserId: string, limit = 100) {
  return (await graph<{ data: { id: string; permalink: string; timestamp: string; caption?: string }[] }>(
    "GET", `${igUserId}/media`, { fields: "permalink,timestamp,caption", limit })).data;
}

/**
 * Метрики Reels. Часть метрик Meta помечает «in development» и может их убрать — при ошибке спрашиваем базовый набор.
 * views — просмотры (замена устаревших plays), saved — сохранения, ig_reels_avg_watch_time — мс.
 */
const REEL_METRICS = ["views", "reach", "likes", "comments", "shares", "saved", "total_interactions", "ig_reels_avg_watch_time", "ig_reels_video_view_total_time", "reposts"];
const BASIC_METRICS = ["views", "reach", "likes", "comments", "shares", "saved"];
const STORY_METRICS = ["views", "reach", "replies", "shares", "navigation"];

export async function insights(mediaId: string, kind: "REELS" | "STORIES" = "REELS") {
  const ask = (m: string[]) => graph<{ data: { name: string; values?: { value: number }[]; total_value?: { value: number } }[] }>(
    "GET", `${mediaId}/insights`, { metric: m.join(",") });
  let r;
  try {
    r = await ask(kind === "STORIES" ? STORY_METRICS : REEL_METRICS);
  } catch (e) {
    if ((e as IgError).code !== 100) throw e;
    r = await ask(kind === "STORIES" ? ["views", "reach"] : BASIC_METRICS);
  }
  const out: Record<string, number> = {};
  for (const d of r.data) out[d.name] = Number(d.total_value?.value ?? d.values?.[0]?.value ?? 0);
  return out;
}
