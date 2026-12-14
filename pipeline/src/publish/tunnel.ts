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

/** Поднять туннель для files; url(file) — публичная ссылка. Обязательно close() после публикации. */
export async function openTunnel(files: string[], tries = 3): Promise<Tunnel> {
  for (let i = 1; ; i++) {
    try { return await openOnce(files); } catch (e) {
      if (i >= tries) throw e;
      console.log(`  cloudflared: ${(e as Error).message}; ещё попытка через 10 с`);
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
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
  for (let i = 0; i < 60; i++) {
    const found = await fetch(`https://cloudflare-dns.com/dns-query?name=${host}&type=A`, { headers: { accept: "application/dns-json" } })
      .then((r) => r.json() as Promise<{ Answer?: unknown[] }>).then((j) => !!j.Answer?.length, () => false);
    if (found) { await new Promise((r) => setTimeout(r, 3000)); return { url, close }; }
    await new Promise((r) => setTimeout(r, 3000));
  }
  await close();
  throw new Error("туннель не появился в DNS за 3 минуты");
}
