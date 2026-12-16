import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ToastProvider } from "@detter/ui";
import {
  MasterPasswordCard,
  validateNewPassword,
} from "@/features/settings/account/MasterPasswordCard";

/**
 * 设置页「主密码」卡片（用户反馈：设置里找不到改主密码的入口）。
 * 后端 PATCH /auth/password 已有测试覆盖（旧会话失效、新 Cookie 可用等）；
 * 这里钉住前端入口、校验、请求体、成功/失败反馈与密码不回显。
 */

type FakeFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
const fetchMock = vi.fn<FakeFetch>();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function renderCard() {
  return render(
    <ToastProvider>
      <MasterPasswordCard />
    </ToastProvider>,
  );
}

async function openDialog() {
  const user = userEvent.setup();
  renderCard();
  await user.click(screen.getByRole("button", { name: "修改主密码" }));
  const dialog = await screen.findByRole("dialog", { name: "修改主密码" });
  return { user, dialog };
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("主密码设置卡片", () => {
  it("设置页能看到卡片与入口；弹窗有当前/新/确认三个密码框", async () => {
    const { dialog } = await openDialog();
    expect(screen.getByRole("heading", { name: "主密码" })).toBeInTheDocument();
    expect(dialog).toBeInTheDocument();
    expect(screen.getByLabelText("当前主密码")).toHaveAttribute("type", "password");
    expect(screen.getByLabelText("新主密码")).toHaveAttribute("type", "password");
    expect(screen.getByLabelText("确认新主密码")).toHaveAttribute("type", "password");
    expect(screen.getByText(/其他已登录的设备会被登出/)).toBeInTheDocument();
    expect(validateNewPassword("short")).toBe("新密码至少 10 位。");
    expect(validateNewPassword("1234567890")).toBe("新密码不能是纯数字。");
    expect(validateNewPassword("another-strong-pass")).toBeNull();
  });

  it("本地校验：缺当前密码 / 太短 / 纯数字 / 两次不一致 / 与旧密码相同，都不发请求", async () => {
    const { user } = await openDialog();
    const current = screen.getByLabelText("当前主密码");
    const next = screen.getByLabelText("新主密码");
    const confirm = screen.getByLabelText("确认新主密码");
    const submit = screen.getByRole("button", { name: "确认修改" });

    await user.click(submit);
    expect(await screen.findByRole("alert")).toHaveTextContent("请先输入当前主密码。");

    await user.type(current, "old-pass-123");
    await user.type(next, "short");
    await user.click(submit);
    expect(await screen.findByRole("alert")).toHaveTextContent("新密码至少 10 位。");

    await user.clear(next);
    await user.type(next, "1234567890");
    await user.click(submit);
    expect(await screen.findByRole("alert")).toHaveTextContent("新密码不能是纯数字。");

    await user.clear(next);
    await user.type(next, "old-pass-123");
    await user.click(submit);
    expect(await screen.findByRole("alert")).toHaveTextContent("新密码不能和当前主密码相同。");

    await user.clear(next);
    await user.type(next, "another-strong-pass");
    await user.type(confirm, "different-pass-456");
    await user.click(submit);
    expect(await screen.findByRole("alert")).toHaveTextContent("两次输入的新密码不一致。");

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("提交成功：PATCH /auth/password 带旧密码与新密码；关闭弹窗、提示并清空输入", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, data: { authenticated: true } }));
    const { user } = await openDialog();

    await user.type(screen.getByLabelText("当前主密码"), "old-pass-123");
    await user.type(screen.getByLabelText("新主密码"), "another-strong-pass");
    await user.type(screen.getByLabelText("确认新主密码"), "another-strong-pass");
    await user.click(screen.getByRole("button", { name: "确认修改" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("/api/v1/auth/password");
    expect((init?.method ?? "").toUpperCase()).toBe("PATCH");
    expect(JSON.parse(String(init?.body ?? "{}"))).toEqual({
      currentPassword: "old-pass-123",
      newPassword: "another-strong-pass",
    });
    const headers = new Headers(init?.headers);
    expect(headers.get("x-detter-csrf")).toBe("1");
    expect(headers.get("content-type")).toContain("application/json");

    expect(await screen.findByText("主密码已修改")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "修改主密码" })).not.toBeInTheDocument(),
    );

    // 再打开时输入已清空（密码不留在表单/本地）
    await user.click(screen.getByRole("button", { name: "修改主密码" }));
    await screen.findByRole("dialog", { name: "修改主密码" });
    expect(screen.getByLabelText("当前主密码")).toHaveValue("");
    expect(screen.getByLabelText("新主密码")).toHaveValue("");
    expect(screen.getByLabelText("确认新主密码")).toHaveValue("");
  });

  it("当前密码不正确：弹窗不关闭，显示服务端语义的中文错误，不提示成功", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ ok: false, error: { code: "unauthorized", message: "当前密码不正确" } }, 401),
    );
    const { user } = await openDialog();

    await user.type(screen.getByLabelText("当前主密码"), "wrong-pass-123");
    await user.type(screen.getByLabelText("新主密码"), "another-strong-pass");
    await user.type(screen.getByLabelText("确认新主密码"), "another-strong-pass");
    await user.click(screen.getByRole("button", { name: "确认修改" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("当前主密码不正确，请重新输入。");
    expect(screen.getByRole("dialog", { name: "修改主密码" })).toBeInTheDocument();
    expect(screen.queryByText("主密码已修改")).not.toBeInTheDocument();
  });

  it("网络失败：明确说没有修改、需要联网；已填内容保留便于重试", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    const { user } = await openDialog();

    await user.type(screen.getByLabelText("当前主密码"), "old-pass-123");
    await user.type(screen.getByLabelText("新主密码"), "another-strong-pass");
    await user.type(screen.getByLabelText("确认新主密码"), "another-strong-pass");
    await user.click(screen.getByRole("button", { name: "确认修改" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "连不上服务器，主密码没有修改；请联网后再试。",
    );
    expect(screen.getByRole("dialog", { name: "修改主密码" })).toBeInTheDocument();
    expect(screen.getByLabelText("当前主密码")).toHaveValue("old-pass-123");
    expect(screen.getByLabelText("新主密码")).toHaveValue("another-strong-pass");
  });

  it("取消会关闭并清空输入；不发送请求", async () => {
    const { user } = await openDialog();
    await user.type(screen.getByLabelText("当前主密码"), "old-pass-123");
    await user.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "修改主密码" })).not.toBeInTheDocument(),
    );
    expect(fetchMock).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "修改主密码" }));
    await screen.findByRole("dialog", { name: "修改主密码" });
    expect(screen.getByLabelText("当前主密码")).toHaveValue("");
  });
});
