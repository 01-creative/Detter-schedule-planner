import { describe, expect, it } from "vitest";
import {
  COMPRESSION_PLANS,
  IMAGE_BUDGET_BYTES,
  computeScaledSize,
  dataUrlBytes,
  extractClipboardImages,
  isImageFile,
  jsonBytes,
  prepareImageFiles,
  type CompressionPlan,
} from "../image-compress";

function fakeImage(name = "shot.png", type = "image/png"): File {
  return new File([new Uint8Array([1, 2, 3, 4])], name, { type });
}

describe("图片尺寸计算", () => {
  it("长边缩到 ≤1600 且保持比例；小图不放大", () => {
    expect(computeScaledSize(3200, 1800)).toEqual({ width: 1600, height: 900 });
    expect(computeScaledSize(1800, 3200)).toEqual({ width: 900, height: 1600 });
    expect(computeScaledSize(1200, 2400)).toEqual({ width: 800, height: 1600 });
    expect(computeScaledSize(800, 600)).toEqual({ width: 800, height: 600 });
  });

  it("支持自定义上限；非法尺寸返回 0×0 由调用方拒绝", () => {
    expect(computeScaledSize(2000, 1000, 1000)).toEqual({ width: 1000, height: 500 });
    expect(computeScaledSize(0, 100)).toEqual({ width: 0, height: 0 });
    expect(computeScaledSize(Number.NaN, 100)).toEqual({ width: 0, height: 0 });
  });
});

describe("请求体大小估算", () => {
  it("data URL 按字符串长度计（ASCII，即 JSON 里的字节数）", () => {
    const url = "data:image/jpeg;base64,AAAA";
    expect(dataUrlBytes(url)).toBe(url.length);
  });

  it("jsonBytes 按 UTF-8 计：中文一个字 3 字节", () => {
    expect(jsonBytes({ text: "中" })).toBe(14); // {"text":"中"} = 9 + 3 + 2
    expect(jsonBytes({ text: "ab" })).toBe(13); // {"text":"ab"} = 9 + 2 + 2
  });
});

describe("剪贴板与文件识别", () => {
  it("优先从 clipboardData.items 取图片；纯文字项被忽略", () => {
    const png = fakeImage();
    const files = extractClipboardImages({
      items: [
        { type: "text/plain", getAsFile: () => null },
        { type: "image/png", getAsFile: () => png },
      ],
    });
    expect(files).toEqual([png]);
  });

  it("items 里没有图片时退化到 files；null 安全返回空", () => {
    const jpg = fakeImage("photo.jpg", "image/jpeg");
    expect(extractClipboardImages({ items: [], files: [jpg] })).toEqual([jpg]);
    expect(extractClipboardImages(null)).toEqual([]);
    expect(extractClipboardImages({ items: [{ type: "text/plain" }] })).toEqual([]);
  });

  it("按 MIME 或扩展名识别图片", () => {
    expect(isImageFile(fakeImage())).toBe(true);
    expect(isImageFile({ type: "", name: "截图.PNG" })).toBe(true);
    expect(isImageFile({ type: "text/plain", name: "note.txt" })).toBe(false);
  });
});

describe("prepareImageFiles：压缩档位与预算", () => {
  it("首档 1600px / 0.82 就装得下时只压一遍", async () => {
    const plansSeen: CompressionPlan[] = [];
    const urls = await prepareImageFiles([fakeImage()], {
      budgetBytes: IMAGE_BUDGET_BYTES,
      compress: async (_file, plan) => {
        plansSeen.push(plan);
        return `data:image/jpeg;base64,${"A".repeat(100)}`;
      },
    });
    expect(urls).toHaveLength(1);
    expect(plansSeen).toEqual([COMPRESSION_PLANS[0]]);
    expect(COMPRESSION_PLANS[0]).toEqual({ maxEdge: 1600, quality: 0.82 });
  });

  it("总大小超预算时自动退到下一档；每一档都重压全部图片", async () => {
    const calls: Array<{ name: string; quality: number }> = [];
    const compress = async (file: File, plan: CompressionPlan): Promise<string> => {
      calls.push({ name: file.name, quality: plan.quality });
      const payloadLength = plan.quality === COMPRESSION_PLANS[0]?.quality ? 1_000 : 150;
      return `data:image/jpeg;base64,${"A".repeat(payloadLength)}`;
    };

    // 首档 2×(27+1000) ≈ 2054 > 500；第二档 2×(27+150) ≈ 354 ≤ 500
    const urls = await prepareImageFiles([fakeImage("a.png"), fakeImage("b.png")], {
      budgetBytes: 500,
      compress,
    });

    expect(urls).toHaveLength(2);
    expect(calls.map((call) => call.quality)).toEqual([0.82, 0.82, 0.7, 0.7]);
    expect(calls.every((call) => call.name === "a.png" || call.name === "b.png")).toBe(true);
  });

  it("所有档位都塞不进预算时给出带大小与上限的可读错误", async () => {
    const compress = async () => `data:image/jpeg;base64,${"A".repeat(2_000)}`;
    await expect(prepareImageFiles([fakeImage()], { budgetBytes: 500, compress })).rejects.toThrow(
      /超过约 0KB|上限/,
    );
  });

  it("过滤非图片文件；没有图片、超过 4 张、预算为 0 都拒绝", async () => {
    const compress = async () => `data:image/jpeg;base64,${"A".repeat(50)}`;
    const urls = await prepareImageFiles(
      [fakeImage("a.png"), new File(["text"], "note.txt", { type: "text/plain" })],
      { budgetBytes: IMAGE_BUDGET_BYTES, compress },
    );
    expect(urls).toHaveLength(1);

    await expect(
      prepareImageFiles([new File(["text"], "note.txt", { type: "text/plain" })], { compress }),
    ).rejects.toThrow("没有可添加的图片");

    await expect(
      prepareImageFiles(
        Array.from({ length: 5 }, (_, index) => fakeImage(`shot-${index}.png`)),
        { compress },
      ),
    ).rejects.toThrow("最多添加 4 张图片");

    await expect(prepareImageFiles([fakeImage()], { budgetBytes: 0, compress })).rejects.toThrow(
      "接近上限",
    );
  });
});
