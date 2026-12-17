#!/usr/bin/env node
/* global AbortSignal */
/**
 * 部署后 CDN 预热：把新构建的带哈希产物先请求一遍，让边缘缓存命中（cf-cache-status: HIT），
 * 避免更新后第一批用户点侧栏时每个页面 chunk 都回源。
 *
 * 用法：
 *   node scripts/prewarm-assets.mjs <baseUrl>
 *   PREWARM_BASE=https://example.com node scripts/prewarm-assets.mjs
 *
 * 只发 GET，不登录、不触碰任何业务数据；失败不阻断部署（打印失败列表即可）。
 */
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "apps/web/dist");
const baseArg = process.argv[2] ?? process.env.PREWARM_BASE;
if (!baseArg) {
  console.error("缺少 base URL：node scripts/prewarm-assets.mjs <baseUrl>（或设置 PREWARM_BASE）");
  process.exit(1);
}
const base = baseArg.replace(/\/+$/, "");
const concurrency = Number(process.env.PREWARM_CONCURRENCY ?? 6);
const timeoutMs = Number(process.env.PREWARM_TIMEOUT_MS ?? 45_000);

async function collect() {
  const urls = ["/", "/sw.js", "/precache-manifest.json", "/theme-init.js"];
  try {
    const manifest = JSON.parse(await readFile(path.join(dist, "precache-manifest.json"), "utf8"));
    for (const file of manifest.files ?? []) urls.push(file.startsWith("/") ? file : `/${file}`);
  } catch {
    // 没有 manifest 就退化成扫 assets 目录
    const files = await readdir(path.join(dist, "assets")).catch(() => []);
    for (const name of files) urls.push(`/assets/${name}`);
  }
  return [...new Set(urls)];
}

async function warm(url) {
  const started = Date.now();
  try {
    const response = await fetch(base + url, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.arrayBuffer();
    return {
      url,
      ok: response.ok,
      status: response.status,
      ms: Date.now() - started,
      cache: response.headers.get("cf-cache-status") ?? "-",
    };
  } catch (error) {
    return {
      url,
      ok: false,
      status: 0,
      ms: Date.now() - started,
      cache: "ERR",
      error: String(error),
    };
  }
}

const urls = await collect();
const queue = [...urls];
const results = [];
async function worker() {
  for (;;) {
    const url = queue.shift();
    if (!url) return;
    results.push(await warm(url));
  }
}
await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, () => worker()));

const failed = results.filter((item) => !item.ok);
const hit = results.filter((item) => item.cache === "HIT").length;
console.log(
  `[prewarm] ${base}: ${results.length - failed.length}/${results.length} ok, cf HIT=${hit}, max=${Math.max(...results.map((r) => r.ms))}ms`,
);
for (const item of results.sort((a, b) => b.ms - a.ms).slice(0, 6)) {
  console.log(
    `  ${String(item.status).padStart(3)} ${String(item.ms).padStart(6)}ms ${item.cache.padEnd(7)} ${item.url}`,
  );
}
if (failed.length > 0) {
  console.warn(`[prewarm] 失败 ${failed.length} 个（不阻断部署）：`);
  for (const item of failed) console.warn(`  ${item.status} ${item.url} ${item.error ?? ""}`);
  process.exitCode = 1;
}
