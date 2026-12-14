import { describe, expect, it } from "vitest";
import { createConfig, readNodeConfig } from "../src/env";

/**
 * Cookie 的 Secure 判定。
 *
 * 这组测试守的是一个真实踩过的坑：原来只有 `NODE_ENV=production` 才开 Secure，
 * 而部署文档从没要求设它——照着文档在公网跑 `node dist/server.js`，
 * Cookie 就不带 Secure，被降级到 http 时能被直接抄走。
 * 现在改成看 APP_ORIGIN 是不是 https，这几条把这个约定钉住。
 */
describe("Cookie 安全属性由 APP_ORIGIN 决定", () => {
  it("https 的 origin → Secure + __Host- 前缀", () => {
    const config = createConfig({ appOrigin: "https://detter.example.com" });
    expect(config.secureCookies).toBe(true);
    expect(config.cookieName).toBe("__Host-detter_session");
  });

  it("http 的公网 origin → 不开 Secure（并且名字退化成普通 cookie）", () => {
    const config = createConfig({ appOrigin: "http://detter.example.com" });
    expect(config.secureCookies).toBe(false);
    expect(config.cookieName).toBe("detter_session");
  });

  it("本机 http 调试保持可用（不能因为没 https 就写不进 cookie）", () => {
    const config = createConfig({ appOrigin: "http://127.0.0.1:10101" });
    expect(config.secureCookies).toBe(false);
  });

  it("显式传 secureCookies 时以调用方为准（覆盖推导）", () => {
    const config = createConfig({ appOrigin: "http://127.0.0.1:5173", secureCookies: true });
    expect(config.secureCookies).toBe(true);
    expect(config.cookieName).toBe("__Host-detter_session");
  });

  it("只配了 https 的 APP_ORIGIN，忘了设 NODE_ENV 时也必须是安全的", () => {
    // 这条就是那次事故的最小复现：没有 NODE_ENV
    const config = readNodeConfig({ APP_ORIGIN: "https://detter.example.com" });
    expect(config.secureCookies).toBe(true);
    expect(config.cookieName).toBe("__Host-detter_session");
  });

  it("COOKIE_SECURE=false 可强制关闭，用于本地调试", () => {
    const config = readNodeConfig({
      APP_ORIGIN: "https://detter.example.com",
      COOKIE_SECURE: "false",
    });
    expect(config.secureCookies).toBe(false);
  });
});
