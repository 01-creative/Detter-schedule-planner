import { useEffect, useMemo, useState } from "react";
import { Check, Copy, Link2, ShieldAlert } from "lucide-react";
import { Badge, Button, Card, useToast } from "@detter/ui";
import { aiAccessUrl } from "./api";
import { copyText } from "./clipboard";

/**
 * 「把这条链接发给 AI」。
 *
 * 目标（用户原话）：在某个对话里想让 AI 记一笔，直接把网址给它就行。
 * 所以这一块只做一件事：用刚创建的密钥拼出一条链接，让人一键复制、粘给 AI。
 *
 * 明文与链接都只存在于内存（父组件在创建成功后传入），刷新页面就消失——
 * 与「密钥明文只显示一次」的既有约束保持一致。
 */
export function AiLinkSection({ apiKey }: { apiKey: string | null }) {
  const { toast } = useToast();
  const [copied, setCopied] = useState(false);
  const link = useMemo(() => (apiKey ? aiAccessUrl(apiKey) : null), [apiKey]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const handleCopy = async () => {
    if (!link) return;
    const ok = await copyText(link);
    if (!ok) {
      toast({ title: "复制失败", description: "请手动选中链接复制。", tone: "danger" });
      return;
    }
    setCopied(true);
    toast({ title: "链接已复制", description: "把它发给 AI 就行。", tone: "success" });
  };

  return (
    <Card className="space-y-3" id="ai-link">
      <div className="flex flex-wrap items-center gap-2">
        <Link2 className="size-4 text-accent" aria-hidden="true" />
        <h2 className="text-h2 text-ink-900">把这条链接发给 AI</h2>
        <Badge tone="accent">一键接入</Badge>
      </div>

      <p className="text-caption text-ink-500">
        新建密钥后，这里会出现一条专属链接。把链接发给能上网的 AI（直接在对话里粘上就行），
        它打开就能看到怎么用，<span className="font-strong text-ink-700">然后就能读、写你的日程</span>。
      </p>

      {link ? (
        <>
          <pre className="max-h-32 overflow-auto rounded-md bg-surface-sunken p-3 font-mono text-micro leading-relaxed text-ink-700">
            {link}
          </pre>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              onClick={() => void handleCopy()}
              leftIcon={
                copied ? (
                  <Check className="size-3.5" aria-hidden="true" />
                ) : (
                  <Copy className="size-3.5" aria-hidden="true" />
                )
              }
            >
              {copied ? "已复制" : "复制链接"}
            </Button>
            <p className="text-micro text-ink-300">打开后是一份填好地址和密钥的说明，不用再配 MCP。</p>
          </div>
        </>
      ) : (
        <p className="rounded-md border border-dashed border-border px-3 py-4 text-center text-caption text-ink-500">
          还没有新密钥。先在上面点「新建密钥」，创建成功后这里会立刻出现链接（明文只显示一次）。
        </p>
      )}

      <p className="flex items-start gap-1.5 text-micro text-warning-ink">
        <ShieldAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        <span>链接里就是密钥：拿到它的人能读、写你的日程。只发给你信任的 AI，别贴到公开聊天或公开仓库。</span>
      </p>
    </Card>
  );
}
