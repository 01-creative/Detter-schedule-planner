/**
 * 思维导图交互的端到端验收（Playwright，真实浏览器 + 真实命令层）。
 *
 * 用法（先起 API 8771 + vite 5206，见报告里的命令）：
 *   node scripts/qa-mindmap-interactions.mjs --url=http://127.0.0.1:5206 --token=<setupToken> --password=<主密码>
 *
 * 验的场景（对应用户这次提的两条改进）：
 *   A 默认拖父节点 → 子节点坐标不变
 *   B Shift 拖父节点 → 所有后代移动同样的 delta
 *   C 对齐格点开 → 落点是 24 的倍数；关 → 不受影响且不改变已有点
 *   D 整理 → 位移 ≤ 24px、纵向顺序不反转、格点对齐；5 秒内撤销 → 全部复原；5 秒后自动消失
 *   E 右键拖背景 → 画布平移且不弹菜单；右键点一下 → 原生菜单放行
 *   F 左键框选两个节点 → 拖动其中一个 → 两个一起动
 *
 * 断言里的坐标一律读 DOM 上的世界坐标（卡片 style.transform），与缩放/相机无关。
 */
import { chromium } from "playwright";
import { mkdir, writeFile } from "node:fs/promises";

const args = Object.fromEntries(
  process.argv.slice(2).map((item) => {
    const [key, ...rest] = item.replace(/^--/, "").split("=");
    return [key, rest.join("=") || "true"];
  }),
);

const BASE = (args.url ?? "http://127.0.0.1:5206").replace(/\/$/, "");
const PASSWORD = args.password ?? "e2e-mindmap-pass-2026";
const SETUP_TOKEN = args.token ?? "e2e-mindmap-setup";
const OUT = args.out ?? ".qa/mindmap";
const GRID = 24;

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `   [${detail}]` : ""}`);
}
const near = (a, b, tolerance = 1.5) => Math.abs(a - b) <= tolerance;

/* -------------------------------------------------------------------------- */
/*                                 页面读数                                    */
/* -------------------------------------------------------------------------- */

async function readWorld(page) {
  const raw = await page.evaluate(() => {
    const world = document.querySelector('[data-testid="mindmap-world"]');
    const transform = world?.style.transform ?? "";
    const cameraMatch = /translate\(([-\d.]+)px, ([-\d.]+)px\) scale\(([-\d.]+)\)/.exec(transform);
    const nodes = [...document.querySelectorAll("article[data-node-id]")].map((element) => {
      const match = /translate3d\(([-\d.]+)px, ([-\d.]+)px/.exec(element.style.transform);
      const text = (element.innerText || "").trim().split("\n")[0] ?? "";
      return {
        id: element.dataset.nodeId,
        text,
        x: match ? Number(match[1]) : Number.NaN,
        y: match ? Number(match[2]) : Number.NaN,
        selected: element.dataset.selected === "true",
      };
    });
    return {
      camera: cameraMatch
        ? { x: Number(cameraMatch[1]), y: Number(cameraMatch[2]), zoom: Number(cameraMatch[3]) }
        : { x: 0, y: 0, zoom: 1 },
      nodes,
    };
  });
  raw.byText = new Map(raw.nodes.map((node) => [node.text, node]));
  raw.byId = new Map(raw.nodes.map((node) => [node.id, node]));
  return raw;
}

async function nodeBox(page, id) {
  const locator = page.locator(`article[data-node-id="${id}"]`);
  const box = await locator.boundingBox();
  if (!box) throw new Error(`节点不可见：${id}`);
  return box;
}

async function centerOf(page, id) {
  const box = await nodeBox(page, id);
  return { x: box.x + box.width / 2, y: box.y + Math.min(20, box.height / 2) };
}

async function settle(page, ms = 350) {
  await page.waitForTimeout(ms);
}

/** 「适应画布」：只动相机，不改任何节点坐标（截图更好看、也避免节点被裁到画布外）。 */
async function fitCanvas(page) {
  await page.locator('button[aria-label="适应画布"]').click();
  await settle(page, 500);
}

/** 按住鼠标从 from 拖到 to（屏幕坐标），可选 Shift 与「松手前回调」（用来拍拖动中的截图）。 */
async function dragScreen(page, from, to, options = {}) {
  const { shift = false, steps = 12, beforeUp = null } = options;
  if (shift) await page.keyboard.down("Shift");
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps });
  if (beforeUp) await beforeUp();
  await page.mouse.up();
  if (shift) await page.keyboard.up("Shift");
  await settle(page);
}

/** 按世界坐标位移拖动节点（屏幕位移 = 世界位移 × 缩放）。 */
async function dragNodeByWorld(page, id, worldDx, worldDy, options = {}) {
  const world = await readWorld(page);
  const zoom = world.camera.zoom || 1;
  const from = await centerOf(page, id);
  await dragScreen(page, from, { x: from.x + worldDx * zoom, y: from.y + worldDy * zoom }, options);
}

/* -------------------------------------------------------------------------- */
/*                                 建图与登录                                  */
/* -------------------------------------------------------------------------- */

async function login(page) {
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1200);
  if (page.url().includes("/setup")) {
    await page.locator("#setup-token").fill(SETUP_TOKEN);
    await page.locator("#new-password").fill(PASSWORD);
    await page.locator("#confirm-password").fill(PASSWORD);
    await page.locator("#device").fill("Playwright E2E");
    await page.getByRole("button", { name: "初始化并进入" }).click();
    await page.waitForTimeout(2500);
    return;
  }
  if (page.url().includes("/login")) {
    await page.locator("input[type=password]").first().fill(PASSWORD);
    await page.getByRole("button").filter({ hasText: /登录|进入/ }).first().click();
    await page.waitForTimeout(2000);
  }
}

async function selectNode(page, text) {
  const world = await readWorld(page);
  const node = world.byText.get(text);
  if (!node) throw new Error(`找不到节点「${text}」：${[...world.byText.keys()].join("/")}`);
  const center = await centerOf(page, node.id);
  await page.mouse.click(center.x, center.y);
  await settle(page, 200);
  return node.id;
}

async function buildTree(page) {
  await page.goto(`${BASE}/mindmap`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);
  await page.getByRole("button", { name: "新建导图" }).first().click();
  await page.locator("#mindmap-title").fill("E2E 交互验证");
  await page.getByRole("button", { name: "创建空白导图" }).click();
  await page.waitForTimeout(1200);

  // 根节点自动进入编辑态
  await page.keyboard.type("根目标");
  await page.keyboard.press("Enter");
  await settle(page, 300);

  // 根仍选中：Tab 建第一个子节点
  await page.keyboard.press("Tab");
  await settle(page, 400);
  await page.keyboard.type("分支A");
  await page.keyboard.press("Enter");
  await settle(page, 300);
  await page.keyboard.press("Enter"); // 兄弟
  await settle(page, 400);
  await page.keyboard.type("分支B");
  await page.keyboard.press("Enter");
  await settle(page, 300);

  await selectNode(page, "分支A");
  await page.keyboard.press("Tab");
  await settle(page, 400);
  await page.keyboard.type("叶A1");
  await page.keyboard.press("Enter");
  await settle(page, 300);
  await page.keyboard.press("Enter"); // 叶A1 的兄弟
  await settle(page, 400);
  await page.keyboard.type("叶A2");
  await page.keyboard.press("Enter");
  await settle(page, 400);

  const world = await readWorld(page);
  const texts = world.nodes.map((node) => node.text).sort();
  check(
    "0 建图完成：根 + 两个分支 + 两个叶子",
    ["分支A", "分支B", "叶A1", "叶A2", "根目标"].every((text) => world.byText.has(text)),
    texts.join("/"),
  );
  return world;
}

/* -------------------------------------------------------------------------- */
/*                                  场景                                       */
/* -------------------------------------------------------------------------- */

async function scenarioDefaultDrag(page) {
  await page.keyboard.press("Escape");
  const before = await readWorld(page);
  const parent = before.byText.get("分支A");
  const child1 = before.byText.get("叶A1");
  const child2 = before.byText.get("叶A2");
  const sibling = before.byText.get("分支B");

  await dragNodeByWorld(page, parent.id, 140, 80);
  const after = await readWorld(page);
  const anchor = after.byId.get(parent.id);
  const zoom = before.camera.zoom || 1;

  check(
    "A1 默认拖父节点：父节点按位移移动",
    near(anchor.x - parent.x, 140, 2.5) && near(anchor.y - parent.y, 80, 2.5),
    `Δ=(${(anchor.x - parent.x).toFixed(1)}, ${(anchor.y - parent.y).toFixed(1)}) 期望 (140, 80) · zoom=${zoom}`,
  );

  const c1 = after.byId.get(child1.id);
  const c2 = after.byId.get(child2.id);
  check(
    "A2 默认拖父节点：子节点坐标不变",
    Math.abs(c1.x - child1.x) <= 0.51 &&
      Math.abs(c1.y - child1.y) <= 0.51 &&
      Math.abs(c2.x - child2.x) <= 0.51 &&
      Math.abs(c2.y - child2.y) <= 0.51,
    `叶A1 (${child1.x},${child1.y})→(${c1.x},${c1.y}) · 叶A2 (${child2.x},${child2.y})→(${c2.x},${c2.y})`,
  );
  check(
    "A3 默认拖父节点：兄弟分支不受影响",
    Math.abs(after.byId.get(sibling.id).x - sibling.x) <= 0.51 &&
      Math.abs(after.byId.get(sibling.id).y - sibling.y) <= 0.51,
    `分支B (${sibling.x},${sibling.y})→(${after.byId.get(sibling.id).x},${after.byId.get(sibling.id).y})`,
  );
}

async function scenarioShiftDrag(page) {
  await page.keyboard.press("Escape");
  await fitCanvas(page);
  const before = await readWorld(page);
  const parent = before.byText.get("分支A");
  const child1 = before.byText.get("叶A1");
  const child2 = before.byText.get("叶A2");

  await dragNodeByWorld(page, parent.id, 96, 48, {
    shift: true,
    beforeUp: async () => {
      await page.screenshot({ path: `${OUT}/shift-drag-in-progress.png` });
    },
  });

  const after = await readWorld(page);
  const deltaOf = (id, origin) => ({
    x: after.byId.get(id).x - origin.x,
    y: after.byId.get(id).y - origin.y,
  });
  const dParent = deltaOf(parent.id, parent);
  const d1 = deltaOf(child1.id, child1);
  const d2 = deltaOf(child2.id, child2);

  check(
    "B1 Shift 拖父节点：父节点按位移移动",
    near(dParent.x, 96, 2.5) && near(dParent.y, 48, 2.5),
    `Δ=(${dParent.x.toFixed(1)}, ${dParent.y.toFixed(1)})`,
  );
  check(
    "B2 Shift 拖父节点：所有后代移动同样的 delta",
    near(d1.x, dParent.x, 1.5) &&
      near(d1.y, dParent.y, 1.5) &&
      near(d2.x, dParent.x, 1.5) &&
      near(d2.y, dParent.y, 1.5),
    `叶A1 Δ=(${d1.x},${d1.y}) · 叶A2 Δ=(${d2.x},${d2.y})`,
  );
}

async function scenarioSnap(page) {
  const toggle = page.locator('[data-testid="mindmap-snap-toggle"]');
  check("C0 对齐格点默认关闭", (await toggle.getAttribute("aria-checked")) === "false");

  // 关 → 开：不应改变任何已有位置
  const beforeToggle = await readWorld(page);
  await toggle.click();
  await settle(page, 300);
  check("C1 打开「对齐格点」", (await toggle.getAttribute("aria-checked")) === "true");
  const afterToggle = await readWorld(page);
  check(
    "C2 打开开关本身不改变任何节点位置",
    beforeToggle.nodes.every((node) => {
      const next = afterToggle.byId.get(node.id);
      return next && next.x === node.x && next.y === node.y;
    }),
    `${beforeToggle.nodes.length} 个节点`,
  );

  const target = afterToggle.byText.get("分支B");
  await dragNodeByWorld(page, target.id, 61, 37);
  const snapped = (await readWorld(page)).byId.get(target.id);
  check(
    "C3 开着吸附拖动：落点是 24 的倍数",
    snapped.x % GRID === 0 && snapped.y % GRID === 0,
    `(${snapped.x}, ${snapped.y})`,
  );

  // 关 → 拖：不应被吸附
  await toggle.click();
  await settle(page, 300);
  check("C4 关闭「对齐格点」", (await toggle.getAttribute("aria-checked")) === "false");
  const beforeOff = await readWorld(page);
  await dragNodeByWorld(page, target.id, 25, 0);
  const free = (await readWorld(page)).byId.get(target.id);
  check(
    "C5 关掉开关后拖动不受格点影响",
    free.x % GRID !== 0 && free.x - beforeOff.byId.get(target.id).x === 25,
    `x: ${beforeOff.byId.get(target.id).x} → ${free.x}`,
  );
}

function maxDisplacement(before, after) {
  let max = 0;
  for (const node of after.nodes) {
    const origin = before.byId.get(node.id);
    if (!origin) continue;
    max = Math.max(max, Math.abs(node.x - origin.x), Math.abs(node.y - origin.y));
  }
  return max;
}

/** 相对顺序不得反转：原本纵向相距超过一个格子的节点对，方向必须保持一致。 */
function keepsVerticalOrder(before, after) {
  const pairs = [];
  for (const a of before.nodes) {
    for (const b of before.nodes) {
      if (a.id === b.id) continue;
      const beforeGap = a.y - b.y;
      if (Math.abs(beforeGap) <= GRID) continue;
      const afterA = after.byId.get(a.id);
      const afterB = after.byId.get(b.id);
      if (!afterA || !afterB) continue;
      const afterGap = afterA.y - afterB.y;
      if (Math.sign(beforeGap) !== Math.sign(afterGap)) pairs.push(`${a.text}/${b.text}`);
    }
  }
  return pairs;
}

async function scenarioTidy(page) {
  await page.keyboard.press("Escape");
  await fitCanvas(page);
  const before = await readWorld(page);
  await page.screenshot({ path: `${OUT}/tidy-before.png` });

  await page.locator('[data-testid="mindmap-tidy"]').click();
  await page.waitForSelector('[data-testid="mindmap-tidy-undo"]', { timeout: 5000 });
  await settle(page, 400);
  const after = await readWorld(page);
  await page.screenshot({ path: `${OUT}/tidy-after.png` });

  const moved = before.nodes.filter((node) => {
    const next = after.byId.get(node.id);
    return next && (next.x !== node.x || next.y !== node.y);
  });
  check("D1 整理改变了位置", moved.length > 0, `${moved.length}/${before.nodes.length} 个节点移动`);

  const max = maxDisplacement(before, after);
  check("D2 整理后每个节点位移 ≤ 24px（一个格子）", max <= GRID, `max=${max}px`);

  const offGrid = after.nodes.filter((node) => node.x % GRID !== 0 || node.y % GRID !== 0);
  check("D3 整理后所有节点都在 24px 格点上", offGrid.length === 0, `离格点 ${offGrid.length} 个`);

  const inversions = keepsVerticalOrder(before, after);
  check("D4 整理前后纵向顺序不反转", inversions.length === 0, inversions.join(","));

  // 5 秒内撤销 → 全部复原（坐标与 pinned 一起回填）
  await page.getByRole("button", { name: "撤销整理" }).click();
  await settle(page, 700);
  const restored = await readWorld(page);
  const drift = before.nodes.map((node) => {
    const next = restored.byId.get(node.id);
    return next ? Math.max(Math.abs(next.x - node.x), Math.abs(next.y - node.y)) : Number.POSITIVE_INFINITY;
  });
  check(
    "D5 5 秒内撤销整理 → 所有节点坐标复原",
    drift.every((value) => value === 0),
    `最大偏差 ${Math.max(...drift)}px`,
  );
  check(
    "D6 撤销后提示条消失",
    (await page.locator('[data-testid="mindmap-tidy-undo"]').count()) === 0,
  );

  // 不撤销时，5 秒后提示条自动消失
  await page.locator('[data-testid="mindmap-tidy"]').click();
  await page.waitForSelector('[data-testid="mindmap-tidy-undo"]', { timeout: 5000 });
  await page.waitForTimeout(5300);
  check(
    "D7 「撤销整理」5 秒后自动消失",
    (await page.locator('[data-testid="mindmap-tidy-undo"]').count()) === 0,
  );
}

async function scenarioRightButton(page) {
  await page.keyboard.press("Escape");
  const canvas = await page.locator('[data-testid="mindmap-canvas"]').boundingBox();
  const start = { x: canvas.x + 90, y: canvas.y + canvas.height - 130 };

  await page.evaluate(() => {
    window.__ctxMenu = [];
    if (!window.__ctxMenuBound) {
      window.__ctxMenuBound = true;
      window.addEventListener("contextmenu", (event) => window.__ctxMenu.push(event.defaultPrevented));
    }
  });

  const before = await readWorld(page);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down({ button: "right" });
  await page.mouse.move(start.x + 110, start.y - 50, { steps: 8 });
  await page.mouse.up({ button: "right" });
  await settle(page, 400);
  const after = await readWorld(page);

  check(
    "E1 右键拖背景 → 画布平移",
    !near(after.camera.x, before.camera.x, 1) || !near(after.camera.y, before.camera.y, 1),
    `camera (${before.camera.x},${before.camera.y}) → (${after.camera.x},${after.camera.y})`,
  );

  const dragFlags = await page.evaluate(() => window.__ctxMenu.slice());
  check(
    "E2 右键拖背景 → 不弹菜单（contextmenu 被吃掉）",
    dragFlags.length > 0 && dragFlags.every((flag) => flag === true),
    `defaultPrevented=${JSON.stringify(dragFlags)}`,
  );

  // 右键点一下：原生菜单要放行
  await page.evaluate(() => {
    window.__ctxMenu = [];
  });
  await page.mouse.click(start.x, start.y, { button: "right" });
  await settle(page, 300);
  const clickFlags = await page.evaluate(() => window.__ctxMenu.slice());
  check(
    "E3 右键点一下 → 原生右键菜单放行",
    clickFlags.length === 1 && clickFlags[0] === false,
    `defaultPrevented=${JSON.stringify(clickFlags)}`,
  );
}

/** 这个屏幕点是不是「画布空白处」（没有被节点卡片/浮层挡住）。 */
async function isCanvasEmptyPoint(page, x, y) {
  return page.evaluate(
    ({ px, py }) => {
      const element = document.elementFromPoint(px, py);
      return Boolean(element && element.getAttribute("data-testid") === "mindmap-canvas");
    },
    { px: x, py: y },
  );
}

async function scenarioMarquee(page) {
  await page.keyboard.press("Escape");
  // 先「适应画布」：前面的拖动把分支推到了画布右侧，重新框选前要让节点都完整可见
  await fitCanvas(page);
  const world = await readWorld(page);
  const first = world.byText.get("叶A1");
  const second = world.byText.get("叶A2");
  const box1 = await nodeBox(page, first.id);
  const box2 = await nodeBox(page, second.id);

  const left = Math.min(box1.x, box2.x);
  const right = Math.max(box1.x + box1.width, box2.x + box2.width);
  const top = Math.min(box1.y, box2.y);
  const bottom = Math.max(box1.y + box1.height, box2.y + box2.height);
  const pad = 36;

  // 从一个「空白的角」往对角拖，框住两个节点。四个角里挑第一个确实是画布空白的。
  const corners = [
    { start: { x: left - pad, y: bottom + pad }, end: { x: right + pad, y: top - pad } },
    { start: { x: right + pad, y: bottom + pad }, end: { x: left - pad, y: top - pad } },
    { start: { x: left - pad, y: top - pad }, end: { x: right + pad, y: bottom + pad } },
    { start: { x: right + pad, y: top - pad }, end: { x: left - pad, y: bottom + pad } },
  ];
  let picked = null;
  for (const corner of corners) {
    if (await isCanvasEmptyPoint(page, corner.start.x, corner.start.y)) {
      picked = corner;
      break;
    }
  }
  if (!picked) throw new Error("框选场景：找不到可用的空白起点");
  const { start: from, end: to } = picked;

  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.waitForSelector('[data-testid="mindmap-marquee"]', { timeout: 3000 });
  await page.screenshot({ path: `${OUT}/marquee-selecting.png` });
  await page.mouse.up();
  await settle(page, 350);

  const selected = (await readWorld(page)).nodes.filter((node) => node.selected);
  check(
    "F1 左键框选 → 两个叶子节点被选中",
    selected.length === 2 && selected.every((node) => node.text === "叶A1" || node.text === "叶A2"),
    selected.map((node) => node.text).join("/"),
  );

  const before = await readWorld(page);
  const anchor = before.byText.get("叶A1");
  const partner = before.byText.get("叶A2");
  const parent = before.byText.get("分支A");
  await dragNodeByWorld(page, anchor.id, 48, 24);
  const after = await readWorld(page);

  const dAnchor = { x: after.byId.get(anchor.id).x - anchor.x, y: after.byId.get(anchor.id).y - anchor.y };
  const dPartner = {
    x: after.byId.get(partner.id).x - partner.x,
    y: after.byId.get(partner.id).y - partner.y,
  };
  const dParent = { x: after.byId.get(parent.id).x - parent.x, y: after.byId.get(parent.id).y - parent.y };

  check(
    "F2 拖多选中的任一节点 → 两个一起动",
    near(dAnchor.x, 48, 2.5) &&
      near(dAnchor.y, 24, 2.5) &&
      near(dPartner.x, dAnchor.x, 1.5) &&
      near(dPartner.y, dAnchor.y, 1.5),
    `叶A1 Δ=(${dAnchor.x},${dAnchor.y}) · 叶A2 Δ=(${dPartner.x},${dPartner.y})`,
  );
  check(
    "F3 多选平移不牵动未选中的父节点",
    Math.abs(dParent.x) <= 0.51 && Math.abs(dParent.y) <= 0.51,
    `分支A Δ=(${dParent.x},${dParent.y})`,
  );
}

/* -------------------------------------------------------------------------- */
/*                                  主流程                                     */
/* -------------------------------------------------------------------------- */

await mkdir(OUT, { recursive: true });
const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 1,
  locale: "zh-CN",
  timezoneId: "Asia/Shanghai",
});
const page = await context.newPage();
const consoleErrors = [];
page.on("console", (message) => {
  if (message.type() === "error") consoleErrors.push(message.text().slice(0, 300));
});
page.on("pageerror", (error) => consoleErrors.push(String(error).slice(0, 300)));

let failure = null;
try {
  await login(page);
  await buildTree(page);
  await scenarioDefaultDrag(page);
  await scenarioShiftDrag(page);
  await scenarioSnap(page);
  await scenarioTidy(page);
  await scenarioRightButton(page);
  await scenarioMarquee(page);
} catch (error) {
  failure = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
  console.error("E2E 异常：", failure);
  await page.screenshot({ path: `${OUT}/failure.png` }).catch(() => {});
}

const failed = results.filter((item) => !item.ok);
await writeFile(
  `${OUT}/e2e-report.json`,
  JSON.stringify(
    {
      at: new Date().toISOString(),
      base: BASE,
      total: results.length,
      passed: results.length - failed.length,
      failed: failed.map((item) => item.name),
      results,
      failure,
      consoleErrors,
    },
    null,
    2,
  ),
  "utf8",
);

console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
if (consoleErrors.length > 0) {
  console.log(`控制台错误 ${consoleErrors.length} 条：`);
  for (const message of consoleErrors.slice(0, 10)) console.log("  -", message);
}
await browser.close();
process.exit(failed.length === 0 && !failure ? 0 : 1);
