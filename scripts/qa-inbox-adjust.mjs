/**
 * 收件箱「手工调整」实跑验收（用户反馈的三件事）。
 *
 * 跑一遍真实链路：首次初始化 → 粘贴一段带编号的多行通知（切成 N 条）→
 * 进收件箱多选 2 条合并成 1 条 → 进一条按行拆成两条 → 再把一条改成带编号的
 * 两行、按编号拆成两条。每一步截图，并把计数写进报告。
 *
 * 用法（先起 API:8774 + web:5203）：
 *   node scripts/qa-inbox-adjust.mjs --url=http://127.0.0.1:5203 --token=<setupToken> --out=.qa/inbox-adjust
 */
import { chromium } from "playwright";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=");
    return [k, v.join("=") || "true"];
  }),
);

const base = (args.url ?? "http://127.0.0.1:5203").replace(/\/$/, "");
const token = args.token ?? "qa-inbox-token";
const password = args.password ?? "qa-password-123456";
const out = args.out ?? ".qa/inbox-adjust";

await mkdir(out, { recursive: true });

const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  locale: "zh-CN",
  timezoneId: "Asia/Shanghai",
  permissions: ["clipboard-read", "clipboard-write"],
});
const page = await context.newPage();

const steps = [];
const errors = [];
page.on("pageerror", (error) => errors.push(`pageerror: ${String(error).slice(0, 300)}`));
page.on("console", (msg) => {
  if (msg.type() === "error") errors.push(`console: ${msg.text().slice(0, 300)}`);
});

async function shot(name, note = "") {
  const file = path.join(out, `${name}.png`);
  await page.screenshot({ path: file });
  steps.push({ name, note, url: page.url(), file });
  console.log(`[shot] ${name} ${note}`);
  return file;
}

/** 收件箱里「还活着」的卡片数（每条 InboxCard 是 li > article）。 */
async function cardCount() {
  return page.locator("main li article, li article").count();
}

async function waitCards(expected, timeout = 8000) {
  await page
    .waitForFunction(
      (count) => document.querySelectorAll("li article").length === count,
      expected,
      { timeout },
    )
    .catch(() => {});
  const actual = await cardCount();
  if (actual !== expected) {
    throw new Error(`期望 ${expected} 条卡片，实际 ${actual} 条`);
  }
  return actual;
}

/* 1) 初始化 / 登录 ------------------------------------------------------- */

await page.goto(base, { waitUntil: "networkidle" });
await page.waitForTimeout(400);
await shot("01-entry");

if (page.url().includes("/setup")) {
  const inputs = page.locator("input");
  await inputs.nth(0).fill(token);
  await inputs.nth(1).fill(password);
  const third = inputs.nth(2);
  if ((await third.count()) > 0) await third.fill(password);
  await page
    .getByRole("button")
    .filter({ hasText: /创建|初始化|设置|开始/ })
    .first()
    .click();
  await page.waitForTimeout(1800);
  await shot("02-setup-done");
}

if (page.url().includes("/login")) {
  await page.locator("input[type=password]").first().fill(password);
  await page
    .getByRole("button")
    .filter({ hasText: /登录|进入|继续/ })
    .first()
    .click();
  await page.waitForTimeout(1500);
}

/* 2) 粘贴带编号的多行通知 → 切成 N 条 -------------------------------- */

const notice = [
  "【教务处通知】下周安排如下：",
  "1. 周一 交高数作业 #作业",
  "2. 周三 14:00 线代小测 在教三",
  "3. 周五 提交实验报告",
].join("\n");

await page.keyboard.press("Control+k");
const composer = page.getByLabel("记录内容");
await composer.waitFor();
await page.evaluate((text) => navigator.clipboard.writeText(text), notice);
await composer.click();
await page.keyboard.press("Control+v");

const preview = page.getByText(/切成/);
await preview.waitFor({ timeout: 8000 });
await page.waitForTimeout(300);
await shot("03-paste-preview", await preview.innerText());

await page.getByRole("button", { name: "全部保存" }).click();
await page.waitForTimeout(1500);
await page.keyboard.press("Escape");
await page.waitForTimeout(400);

/* 3) 收件箱：粘贴后是 N 条 ------------------------------------------- */

await page.goto(`${base}/inbox`, { waitUntil: "networkidle" });
await page.waitForTimeout(1000);
const afterPaste = await waitCards(4);
await shot("04-inbox-after-paste", `粘贴后 ${afterPaste} 条`);

/* 4) 多选两条 → 合并为一条 ------------------------------------------- */

await page.getByRole("button", { name: "批量选择" }).click();
const boxes = page.getByRole("checkbox");
await boxes.nth(0).check();
await boxes.nth(1).check();
await page.waitForTimeout(300);
await shot("05-selected-two", "勾选 2 条");

await page.getByRole("button", { name: "合并为一条" }).click();
await page.waitForTimeout(1200);
const afterMerge = await waitCards(3);
await shot("06-merged", `合并后 ${afterMerge} 条`);

/* 5) 一条多行 → 按行拆成两条 ----------------------------------------- */

await page.locator("li").first().getByRole("button", { name: "更多操作" }).click();
await page.waitForTimeout(300);
await shot("07-split-menu", "合出来的那条有多行，菜单里有拆分入口");
await page.getByRole("button", { name: "按行拆分" }).click();
await page.waitForTimeout(1200);
const afterLineSplit = await waitCards(4);
await shot("08-after-split-by-line", `按行拆分后 ${afterLineSplit} 条`);

/* 6) 改原文成带编号的两行 → 按编号拆成两条 ---------------------------- */

const target = page.locator("li").filter({ hasText: "周一 交高数作业" }).first();
await target.getByRole("button", { name: "更多操作" }).click();
await page.getByRole("button", { name: "编辑原文" }).click();
const editor = page.getByLabel("编辑原文");
await editor.fill("1. 周一 交高数作业 #作业\n2. 周二 交英语作业 #作业");
await shot("09-edited-numbered", "改原文成带编号的两行");
await page.getByRole("button", { name: "保存原文" }).click();
await page.waitForTimeout(1200);

const edited = page.locator("li").filter({ hasText: "周二 交英语作业" }).first();
await edited.getByRole("button", { name: "更多操作" }).click();
await page.waitForTimeout(300);
await shot("10-numbering-menu", "带编号的多行：菜单出现「按编号拆分」");
await page.getByRole("button", { name: "按编号拆分" }).click();
await page.waitForTimeout(1200);
const afterNumberSplit = await waitCards(5);
await shot("11-after-split-by-numbering", `按编号拆分后 ${afterNumberSplit} 条`);

/* 7) 汇总 ------------------------------------------------------------ */

await page.goto(`${base}/inbox`, { waitUntil: "networkidle" });
await page.waitForTimeout(800);
await shot("12-final-inbox");

const report = {
  url: base,
  at: new Date().toISOString(),
  counts: { afterPaste, afterMerge, afterLineSplit, afterNumberSplit },
  steps,
  errors,
};
await writeFile(path.join(out, "report.json"), JSON.stringify(report, null, 2), "utf8");

await browser.close();
console.log(
  `\n计数：粘贴 ${afterPaste} → 合并 ${afterMerge} → 按行拆 ${afterLineSplit} → 按编号拆 ${afterNumberSplit}`,
);
console.log(errors.length ? `problems:\n - ${errors.join("\n - ")}` : "no console/page errors");
