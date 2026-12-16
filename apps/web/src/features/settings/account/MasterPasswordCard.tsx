import { useId, useState } from "react";
import { KeyRound, Lock } from "lucide-react";
import type { AuthStatus } from "@detter/shared";
import { Button, Card, Dialog, Input, useToast } from "@detter/ui";
import { api, ApiError, isOfflineError } from "@/lib/api";

/**
 * 设置页「主密码」卡片。
 *
 * 后端 PATCH /auth/password 已经具备：校验旧密码、密码策略、吊销其它设备会话、
 * 给当前设备换发新会话。这里补上入口与表单（之前设置里只有导数据/清库，没有改密码）。
 *
 * 交互约定：
 * - 当前 / 新 / 确认三个密码都只在本组件状态里，提交后立即清空，不写本地存储；
 * - 前端策略与后端 validatePasswordPolicy 对齐（至少 10 位、不能纯数字），
 *   减少白跑一次 PBKDF2；真正的强制仍以服务端为准；
 * - 成功后不退出当前设备；其它设备旧会话已失效，需要重新登录。
 */

export function validateNewPassword(value: string): string | null {
  if (value.length < 10) return "新密码至少 10 位。";
  if (/^\d+$/.test(value)) return "新密码不能是纯数字。";
  return null;
}

function messageForError(error: unknown): string {
  if (error instanceof ApiError) {
    if (/当前密码/.test(error.message)) return "当前主密码不正确，请重新输入。";
    if (error.status === 401) return "登录状态已失效，请重新登录后再试。";
    if (error.status === 400 || error.status === 422) return error.message || "新密码不符合要求。";
    return error.message || "修改失败，请稍后再试。";
  }
  if (isOfflineError(error)) return "连不上服务器，主密码没有修改；请联网后再试。";
  return "修改失败，请稍后再试。";
}

export function MasterPasswordCard() {
  const { toast } = useToast();
  const fieldId = useId();
  const [open, setOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const resetForm = () => {
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setError(null);
  };

  const closeDialog = (next: boolean) => {
    if (saving) return;
    setOpen(next);
    if (!next) resetForm();
  };

  const submit = async () => {
    if (saving) return;
    if (currentPassword.length === 0) {
      setError("请先输入当前主密码。");
      return;
    }
    const policyError = validateNewPassword(newPassword);
    if (policyError) {
      setError(policyError);
      return;
    }
    if (newPassword === currentPassword) {
      setError("新密码不能和当前主密码相同。");
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("两次输入的新密码不一致。");
      return;
    }

    setError(null);
    setSaving(true);
    try {
      await api.patch<AuthStatus>(
        "/auth/password",
        { currentPassword, newPassword },
        // PBKDF2 310k 迭代 + 慢网络：比全局 3.5s 多给一点时间
        { timeoutMs: 12_000 },
      );
      setOpen(false);
      resetForm();
      toast({
        title: "主密码已修改",
        description: "其他设备需要重新登录；这台设备保持登录。",
        tone: "success",
      });
    } catch (err) {
      setError(messageForError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Card className="space-y-3">
        <div className="flex items-center gap-2">
          <KeyRound className="size-4 text-accent" aria-hidden="true" />
          <h2 className="text-h2 text-ink-900">主密码</h2>
        </div>
        <p className="text-caption text-ink-700">
          用于登录并在新设备上解锁同步。修改后，其他已登录的设备会被登出，这台设备保持登录。
        </p>
        <div>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              resetForm();
              setOpen(true);
            }}
            leftIcon={<Lock className="size-3.5" aria-hidden="true" />}
          >
            修改主密码
          </Button>
        </div>
        <p className="text-micro text-ink-300">
          至少 10 位、不能是纯数字；主密码无法找回，请妥善保存。
        </p>
      </Card>

      <Dialog
        open={open}
        onOpenChange={closeDialog}
        title="修改主密码"
        description="修改后其他设备会被登出；这台设备保持登录。"
        size="sm"
        dismissible={!saving}
        footer={
          <>
            <Button size="sm" variant="ghost" onClick={() => closeDialog(false)} disabled={saving}>
              取消
            </Button>
            <Button size="sm" variant="primary" loading={saving} onClick={() => void submit()}>
              确认修改
            </Button>
          </>
        }
      >
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <label htmlFor={`${fieldId}-current`} className="block space-y-1">
            <span className="block text-caption text-ink-700">当前主密码</span>
            <Input
              id={`${fieldId}-current`}
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={(event) => {
                setCurrentPassword(event.target.value);
                if (error) setError(null);
              }}
              aria-label="当前主密码"
              disabled={saving}
              autoFocus
            />
          </label>
          <label htmlFor={`${fieldId}-new`} className="block space-y-1">
            <span className="block text-caption text-ink-700">新主密码</span>
            <Input
              id={`${fieldId}-new`}
              type="password"
              autoComplete="new-password"
              value={newPassword}
              onChange={(event) => {
                setNewPassword(event.target.value);
                if (error) setError(null);
              }}
              aria-label="新主密码"
              aria-describedby={`${fieldId}-hint`}
              disabled={saving}
            />
            <span id={`${fieldId}-hint`} className="block text-micro text-ink-300">
              至少 10 位，且不能是纯数字。
            </span>
          </label>
          <label htmlFor={`${fieldId}-confirm`} className="block space-y-1">
            <span className="block text-caption text-ink-700">确认新主密码</span>
            <Input
              id={`${fieldId}-confirm`}
              type="password"
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(event) => {
                setConfirmPassword(event.target.value);
                if (error) setError(null);
              }}
              aria-label="确认新主密码"
              disabled={saving}
            />
          </label>
          {error && (
            <p
              role="alert"
              className="flex items-start gap-1.5 rounded-md bg-danger-soft px-2.5 py-2 text-caption text-danger-ink"
            >
              {error}
            </p>
          )}
        </form>
      </Dialog>
    </>
  );
}
