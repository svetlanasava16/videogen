/**
 * Временная публичная ссылка на локальные файлы — для Instagram Graph API (video_url / cover_url).
 * Прямая загрузка (rupload) обрывается на Reels длиннее ~30 с (ProcessingFailedError), а по ссылке Instagram
 * скачивает видео сам. Ссылку даёт Cloudflare Quick Tunnel (`cloudflared`, без аккаунта): локальный сервер
 * на 127.0.0.1 отдаёт только перечисленные файлы по случайному пути, туннель живёт, пока идёт публикация.
 *   brew install cloudflared
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createReadStream, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { basename } from "node:path";

export type Tunnel = { url: (file: string) => string; close: () => Promise<void> };

const TYPES: Record<string, string> = { mp4: "video/mp4", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png" };

/** Сервер отдаёт только files (по имени) под /<token>/; поддерживает Range (Instagram качает частями). */
function serve(files: string[], token: string): Promise<{ server: Server; port: number }> {
  const byName = new Map(files.map((f) => [basename(f), f]));
  const server = createServer((req, res) => {
    const m = req.url?.match(/^\/([a-f0-9]+)\/([^/?#]+)/);
    const file = m && m[1] === token ? byName.get(decodeURIComponent(m[2])) : undefined;
    if (!file || (req.method !== "GET" && req.method !== "HEAD")) { res.writeHead(404).end(); return; }
    const size = statSync(file).size;
    const type = TYPES[file.split(".").pop()!.toLowerCase()] ?? "application/octet-stream";
    const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
    let start = 0, end = size - 1;
    if (range) {
      start = range[1] ? Number(range[1]) : size - Number(range[2]);
      end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      res.writeHead(206, { "Content-Type": type, "Content-Length": end - start + 1, "Content-Range": `bytes ${start}-${end}/${size}`, "Accept-Ranges": "bytes" });
    } else res.writeHead(200, { "Content-Type": type, "Content-Length": size, "Accept-Ranges": "bytes" });
    if (req.method === "HEAD") { res.end(); return; }
    createReadStream(file, { start, end }).pipe(res);
  });
  return new Promise((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", () => ok({ server, port: (server.address() as { port: number }).port })));
}

/**
 * Поднять туннель для files; url(file) — публичная ссылка. Обязательно close() после публикации.
 * Сначала Cloudflare (две попытки), потом запасной Pinggy (ssh, без аккаунта, ссылка живёт 60 минут): 16.12.2026
 * Cloudflare больше получаса выдавал адреса, которых нет в DNS. Pinggy отдаёт больше 1 МБ/с; localhost.run
 * не подошёл: без оплаты режет скорость до ~0,5 КБ/с.
 */
export async function openTunnel(files: string[]): Promise<Tunnel> {
  // Сначала Pinggy: с декабря 2026 ссылки Cloudflare quick tunnel то не резолвятся, то Instagram не может по ним скачать
  // файл (ошибка 2207077). ANEK_TUNNEL=cloudflare — прежний порядок (Cloudflare, потом Pinggy).
  const plan = process.env.ANEK_TUNNEL === "cloudflare" ? [openOnce, openOnce, openSsh, openSsh] : [openSsh, openSsh, openOnce, openOnce];
  for (let i = 0; ; i++) {
    try { return await plan[i](files); } catch (e) {
      if (i + 1 >= plan.length) throw e;
      console.log(`  ${(e as Error).message}; ещё попытка${plan[i + 1] === openSsh ? " через Pinggy" : ""}`);
      await new Promise((r) => setTimeout(r, 5_000));
    }
  }
}

/** Запасной туннель: ssh -R к Pinggy. Наружу виден тот же сервер: только files и только по секретному пути. */
async function openSsh(files: string[], timeoutSec = 40): Promise<Tunnel> {
  const token = randomBytes(16).toString("hex");
  const { server, port } = await serve(files, token);
  const proc = spawn("ssh", [
    "-p", "443", "-T", "-F", "/dev/null", "-o", "StrictHostKeyChecking=accept-new", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=20",
    "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "IdentityFile=/dev/null", "-R", `0:127.0.0.1:${port}`, "anon@free.pinggy.io",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  const close = async () => { proc.kill(); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); };
  try {
    let log = "";
    const base = await new Promise<string>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error(`Pinggy: нет ссылки за ${timeoutSec} с`)), timeoutSec * 1000);
      const onData = (b: Buffer) => {
        log = (log + b.toString()).slice(-20_000);
        const u = log.match(/https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:pinggy\.net|pinggy-free\.link|pinggy\.link)/);
        if (u) { clearTimeout(timer); ok(u[0]); }
      };
      proc.stdout.on("data", onData); proc.stderr.on("data", onData);
      proc.once("error", (e) => { clearTimeout(timer); fail(new Error(`Pinggy: ssh не запустился: ${e.message}`)); });
      proc.once("exit", (c) => { clearTimeout(timer); fail(new Error(`Pinggy: ssh завершился (код ${c})`)); });
    });
    const url = (file: string) => `${base}/${token}/${encodeURIComponent(basename(file))}`;
    // ссылка должна отдавать сам файл, а не страницу сервиса
    for (let i = 0; i < 6; i++) {
      const size = await fetch(url(files[0]), { method: "HEAD", signal: AbortSignal.timeout(10_000) }).then((r) => (r.ok ? Number(r.headers.get("content-length")) : 0), () => 0);
      if (size === statSync(files[0]).size) return { url, close };
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error("Pinggy: ссылка не отдаёт файл");
  } catch (e) { await close(); throw e; }
}

async function openOnce(files: string[], timeoutSec = 60): Promise<Tunnel> {
  const token = randomBytes(16).toString("hex");
  const { server, port } = await serve(files, token);
  let proc: ChildProcess;
  try {
    proc = spawn("cloudflared", ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`], { stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) { server.close(); throw e; }
  const close = async () => { proc.kill(); await new Promise<void>((r) => server.close(() => r())); };
  let log = "";
  const base = await new Promise<string>((ok, fail) => {
    const timer = setTimeout(() => fail(new Error(`cloudflared: нет ссылки за ${timeoutSec} с`)), timeoutSec * 1000);
    const onData = (b: Buffer) => {
      log = (log + b.toString()).slice(-4000);
      const u = b.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (u) { clearTimeout(timer); ok(u[0]); }
    };
    proc.stdout!.on("data", onData); proc.stderr!.on("data", onData);
    proc.once("error", (e) => { clearTimeout(timer); fail(new Error(`cloudflared не запустился (brew install cloudflared): ${e.message}`)); });
    proc.once("exit", (c) => { clearTimeout(timer); fail(new Error(`cloudflared завершился (код ${c}): ${log.split("\n").filter((l) => / ERR |error/i.test(l)).slice(-3).join(" | ")}`)); });
  }).catch(async (e) => { await close(); throw e; });
  const url = (file: string) => `${base}/${token}/${encodeURIComponent(basename(file))}`;
  // Имя *.trycloudflare.com появляется в DNS через 10–60 с. Ждём через DNS-over-HTTPS, а не обычным запросом:
  // ранний запрос через системный резолвер кэширует «нет такого имени» (NXDOMAIN) на минуты.
  const host = new URL(base).hostname;
  for (let i = 0; i < 30; i++) {
    const found = await fetch(`https://cloudflare-dns.com/dns-query?name=${host}&type=A`, { headers: { accept: "application/dns-json" } })
      .then((r) => r.json() as Promise<{ Answer?: unknown[] }>).then((j) => !!j.Answer?.length, () => false);
    if (found) { await new Promise((r) => setTimeout(r, 3000)); return { url, close }; }
    await new Promise((r) => setTimeout(r, 3000));
  }
  await close();
  throw new Error("cloudflared: туннель не появился в DNS за полторы минуты");
}
