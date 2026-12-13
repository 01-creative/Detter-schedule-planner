/**
 * 数据库备份：把 SQLite 一致地导出一份快照。
 *
 *   node scripts/backup-db.mjs
 *   node scripts/backup-db.mjs --db=.local/detter.sqlite --out=.backups
 *
 * 为什么不用复制文件：服务端跑着的时候直接 copy 可能拷到「写到一半」的页
 * （WAL 模式下更明显）。`VACUUM INTO` 会由 SQLite 自己导出一份一致的库，
 * 服务在跑也能安全备份。
 *
 * 恢复（服务停止后）：
 *   1. 停掉 node apps/api/dist/server.js
 *   2. 把备份文件复制回 .local/detter.sqlite
 *   3. 重新启动
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=");
    return [k, v.join("=") || "true"];
  }),
);

const dbPath = path.resolve(args.db ?? ".local/detter.sqlite");
const outDir = path.resolve(args.out ?? ".backups");

if (!existsSync(dbPath)) {
  console.error(`找不到数据库：${dbPath}`);
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });

const now = new Date();
const pad = (n) => String(n).padStart(2, "0");
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
const target = path.join(outDir, `detter-${stamp}.sqlite`);

// VACUUM INTO 的路径里单引号要转义
const escaped = target.replaceAll("'", "''");

const db = new DatabaseSync(dbPath);
try {
  db.exec(`VACUUM INTO '${escaped}'`);
} catch (error) {
  console.error("备份失败：", error instanceof Error ? error.message : error);
  if (String(error).includes("locked")) {
    console.error("数据库被占用。停掉服务再跑，或者稍后重试（VACUUM INTO 通常可以和读并发）。");
  }
  process.exit(1);
} finally {
  db.close();
}

const size = statSync(target).size;
console.log(`已备份：${target}`);
console.log(`大小：${(size / 1024).toFixed(1)} KB`);

/* 顺手列一下现有备份，超过 10 份提示清理 */
const { readdirSync } = await import("node:fs");
const all = readdirSync(outDir)
  .filter((f) => f.endsWith(".sqlite"))
  .sort();
console.log(`备份目录现有 ${all.length} 份；最早的：${all[0] ?? "—"}`);
if (all.length > 10) {
  console.log("提示：备份超过 10 份，可以删掉旧的（每个文件都是完整库）。");
}
