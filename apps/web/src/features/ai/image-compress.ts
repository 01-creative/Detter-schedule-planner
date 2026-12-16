import { AI_CHAT_LIMITS } from "@detter/shared";

/**
 * 图片附件处理：粘贴 / 选择文件 → 等比压缩 → 受预算约束的 data URL 列表。
 *
 * 规格来自需求：长边 ≤ 1600px、JPEG 质量 0.82，且整个请求 JSON 必须 < 900KB。
 * 光靠 1600/0.82 不能保证总量（4 张复杂截图仍可能超），所以压缩后按「data URL 在 JSON
 * 里占用的字符数」做预算检查；超了自动退到更低的档位（见 COMPRESSION_PLANS）。
 * 纯计算部分（尺寸、字节数、剪贴板提取、预算选择）都导出以便单测；canvas 编码只在浏览器里跑。
 */

export const MAX_IMAGE_EDGE = 1600;
export const JPEG_QUALITY = 0.82;
export const MAX_ATTACHMENTS = AI_CHAT_LIMITS.maxImages;
export const MAX_REQUEST_BYTES = AI_CHAT_LIMITS.maxRequestBytes;
/** 图片总预算：给文字消息与 JSON 结构留约 80KB 余量 */
export const IMAGE_BUDGET_BYTES = 820 * 1024;

export interface CompressionPlan {
  maxEdge: number;
  quality: number;
}

/** 首档是需求规定的 1600px / 0.82；之后逐档降质量与尺寸，直到塞进预算。 */
export const COMPRESSION_PLANS: readonly CompressionPlan[] = [
  { maxEdge: MAX_IMAGE_EDGE, quality: JPEG_QUALITY },
  { maxEdge: MAX_IMAGE_EDGE, quality: 0.7 },
  { maxEdge: 1280, quality: 0.68 },
  { maxEdge: 1024, quality: 0.6 },
  { maxEdge: 800, quality: 0.55 },
];

export interface ScaledSize {
  width: number;
  height: number;
}

/** 等比缩放到长边不超过 maxEdge；小图不放大。非法尺寸返回 0×0 由调用方拒绝。 */
export function computeScaledSize(
  width: number,
  height: number,
  maxEdge: number = MAX_IMAGE_EDGE,
): ScaledSize {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: 0, height: 0 };
  }
  const longest = Math.max(width, height);
  if (longest <= maxEdge) return { width: Math.round(width), height: Math.round(height) };
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * data URL 在 JSON 请求体里占用的字节数。
 *
 * base64 与 data: 前缀全是 ASCII，字符数即 UTF-8 字节数；预算按这个算才能真实对应
 * 服务端 900KB 的请求体上限（按解码后的图片大小算会低估 33%）。
 */
export function dataUrlBytes(dataUrl: string): number {
  return dataUrl.length;
}

/** 任意 JSON 值的 UTF-8 字节数（用于发送前最后一次总大小校验）。 */
export function jsonBytes(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value) ?? "").length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

const IMAGE_EXTENSION = /\.(?:png|jpe?g|webp|gif|bmp|heic|heif)$/i;

export function isImageFile(file: Pick<File, "type" | "name">): boolean {
  return file.type.startsWith("image/") || IMAGE_EXTENSION.test(file.name ?? "");
}

export interface ClipboardImageItem {
  type?: string;
  getAsFile?: () => File | null;
}

export interface ClipboardImageLike {
  items?: ArrayLike<ClipboardImageItem | null> | null;
  files?: ArrayLike<File> | null;
}

/**
 * 从剪贴板里取图片文件：优先 items（截图粘贴通常只有 item），
 * 退化到 files（部分浏览器/右键复制图片）。纯文字粘贴返回空数组，交给浏览器默认行为。
 */
export function extractClipboardImages(
  clipboardData: ClipboardImageLike | null | undefined,
): File[] {
  if (!clipboardData) return [];
  const fromItems: File[] = [];
  const items = clipboardData.items;
  if (items) {
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (!item) continue;
      if (
        typeof item.type === "string" &&
        item.type.startsWith("image/") &&
        typeof item.getAsFile === "function"
      ) {
        const file = item.getAsFile();
        if (file) fromItems.push(file);
      }
    }
  }
  if (fromItems.length > 0) return fromItems;

  const fromFiles: File[] = [];
  const files = clipboardData.files;
  if (files) {
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      if (file && isImageFile(file)) fromFiles.push(file);
    }
  }
  return fromFiles;
}

export interface CompressOptions {
  maxEdge?: number;
  quality?: number;
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.decoding = "async";
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("图片解码失败，请换一张图片试试"));
    image.src = url;
  });
}

/**
 * 把一张图片压成 JPEG data URL（长边 ≤ maxEdge，质量 quality）。
 *
 * 用 <img> + canvas 而不是 createImageBitmap：前者在所有主流浏览器都支持，
 * 并且会按 EXIF 方向摆正手机拍的照片。透明 PNG 先铺白底，避免转 JPEG 后变黑。
 */
export async function compressImageFile(
  file: File,
  options: CompressOptions = {},
): Promise<string> {
  if (!isImageFile(file)) throw new Error("只能添加图片文件");
  const maxEdge = options.maxEdge ?? MAX_IMAGE_EDGE;
  const quality = options.quality ?? JPEG_QUALITY;
  const objectUrl = URL.createObjectURL(file);
  try {
    const image = await loadImage(objectUrl);
    const size = computeScaledSize(
      image.naturalWidth || image.width,
      image.naturalHeight || image.height,
      maxEdge,
    );
    if (size.width <= 0 || size.height <= 0) throw new Error("图片尺寸无效，请换一张图片");

    const canvas = document.createElement("canvas");
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("当前浏览器不支持图片压缩");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, size.width, size.height);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(image, 0, 0, size.width, size.height);

    const dataUrl = canvas.toDataURL("image/jpeg", quality);
    if (!dataUrl.startsWith("data:image/jpeg;base64,")) {
      throw new Error("图片压缩失败，请换一张图片试试");
    }
    return dataUrl;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export interface PrepareImagesOptions {
  /** 本次新增图片允许占用的 JSON 字节预算，默认 IMAGE_BUDGET_BYTES */
  budgetBytes?: number;
  plans?: readonly CompressionPlan[];
  /** 测试可注入压缩函数，避免 jsdom 里跑 canvas */
  compress?: (file: File, plan: CompressionPlan) => Promise<string>;
}

/**
 * 压缩一批图片并保证总和落在预算内；返回 data URL 列表（顺序与输入一致）。
 * 若所有档位都塞不进预算，抛出带当前大小与上限的可读错误，由面板 toast 提示。
 */
export async function prepareImageFiles(
  files: readonly File[],
  options: PrepareImagesOptions = {},
): Promise<string[]> {
  const imageFiles = files.filter((file) => isImageFile(file));
  if (imageFiles.length === 0) {
    throw new Error("没有可添加的图片（支持 PNG / JPG / WebP / GIF 截图）");
  }
  if (imageFiles.length > MAX_ATTACHMENTS) {
    throw new Error(`一次最多添加 ${MAX_ATTACHMENTS} 张图片`);
  }
  const budget = options.budgetBytes ?? IMAGE_BUDGET_BYTES;
  if (budget <= 0) {
    throw new Error("图片总大小已接近上限，请先移除已有图片，或减少本次添加数量");
  }
  const plans = options.plans ?? COMPRESSION_PLANS;
  const compress =
    options.compress ??
    ((file: File, plan: CompressionPlan) =>
      compressImageFile(file, { maxEdge: plan.maxEdge, quality: plan.quality }));

  let lastTotal = 0;
  for (const plan of plans) {
    const urls: string[] = [];
    for (const file of imageFiles) {
      urls.push(await compress(file, plan));
    }
    const total = urls.reduce((sum, url) => sum + dataUrlBytes(url), 0);
    lastTotal = total;
    if (total <= budget) return urls;
  }
  throw new Error(
    `图片总大小约 ${Math.round(lastTotal / 1024)}KB，超过约 ${Math.round(budget / 1024)}KB 的上限；请减少图片数量或截取更小的范围`,
  );
}
