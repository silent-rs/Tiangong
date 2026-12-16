import { useCallback, useEffect, useRef, useState } from 'react';
import { Copy, ExternalLink, Loader2, LogIn, LogOut, RefreshCw } from 'lucide-react';
import { api } from '@/api/tauri';
import { isRemoteWebHost, isWebHost } from '@/api/host';
import type { ChatGptAuthStatus, ChatGptLoginStart } from '@/api/tauri';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Label } from './ui/label';

/** ChatGPT（官方 OAuth / SIWC）固定供应商名。 */
export const CHATGPT_PROVIDER_NAME = 'ChatGPT';

/** OpenAI ChatGPT 订阅用量与授权管理页（与官方 SIWC DevKit `CHATGPT_USAGE_URL` 一致）。 */
export const CHATGPT_USAGE_SETTINGS_URL = 'https://chatgpt.com/settings/usage';

/** ChatGPT 固定供应商配置：鉴权来自官方 OAuth 登录，无需 API Key。 */
export const CHATGPT_PROVIDER_CONFIG = {
  base_url: 'https://api.openai.com/v1',
  api_key: '',
  timeout_ms: 300000,
  protocol: 'chatgpt',
};

/** 判断协议是否为 ChatGPT OAuth（兼容旧配置中的 `codex`）。 */
export function isChatGptOAuthProtocol(protocol?: string): boolean {
  return protocol === 'chatgpt' || protocol === 'chatgpt_oauth' || protocol === 'codex';
}

function openExternalUrl(url: string): void {
  if (isWebHost()) {
    window.open(url, '_blank', 'noopener,noreferrer');
    return;
  }
  import('@tauri-apps/plugin-shell')
    .then(({ open }) => open(url))
    .catch((err) => console.error('打开外部链接失败:', err));
}

type Props = {
  /** 登录状态变化（登录成功 / 退出 / 刷新）后回调。 */
  onStatusChange?: (status: ChatGptAuthStatus) => void;
};

/**
 * ChatGPT 官方 OAuth（Sign in with ChatGPT）账号登录面板：
 * - 本地模式：由后端绑定 `127.0.0.1` 随机端口接收回环回调并自动完成授权；
 * - 远程配置页或回环受阻时：支持粘贴授权后浏览器跳转的完整回调 URL 手动完成。
 */
export function ChatGptAuthPanel({ onStatusChange }: Props) {
  const [status, setStatus] = useState<ChatGptAuthStatus | null>(null);
  const [pending, setPending] = useState<ChatGptLoginStart | null>(null);
  const [busy, setBusy] = useState(false);
  const [completingManual, setCompletingManual] = useState(false);
  const [showManualCallback, setShowManualCallback] = useState(false);
  const [callbackInput, setCallbackInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // 组件卸载或发起新登录后丢弃旧的等待结果。
  const waitSeqRef = useRef(0);

  const updateStatus = useCallback((next: ChatGptAuthStatus) => {
    setStatus(next);
    onStatusChange?.(next);
  }, [onStatusChange]);

  useEffect(() => {
    let cancelled = false;
    api.chatgptAuthStatus()
      .then((next) => { if (!cancelled) updateStatus(next); })
      .catch((err) => { if (!cancelled) setError(String(err)); });
    return () => {
      cancelled = true;
      waitSeqRef.current += 1;
    };
    // 仅挂载时读取一次状态。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const startLogin = async () => {
    setError(null);
    setBusy(true);
    setCallbackInput('');
    setShowManualCallback(isRemoteWebHost());
    const seq = ++waitSeqRef.current;
    try {
      const start = await api.chatgptAuthStart();
      if (seq !== waitSeqRef.current) return;
      // 浏览器配置页：服务端不代开浏览器，由页面打开授权地址。
      if (isWebHost()) window.open(start.url, '_blank', 'noopener,noreferrer');
      setPending(start);
      const next = await api.chatgptAuthWait();
      if (seq !== waitSeqRef.current) return;
      updateStatus(next);
      setPending(null);
      setShowManualCallback(false);
      setCallbackInput('');
    } catch (err) {
      if (seq !== waitSeqRef.current) return;
      setError(String(err));
      setPending(null);
    } finally {
      if (seq === waitSeqRef.current) setBusy(false);
    }
  };

  const submitManualCallback = async () => {
    const trimmed = callbackInput.trim();
    if (!trimmed) {
      setError('请粘贴浏览器完成授权后跳转的完整地址');
      return;
    }
    setError(null);
    setCompletingManual(true);
    try {
      const next = await api.chatgptAuthCompleteCallback(trimmed);
      waitSeqRef.current += 1;
      updateStatus(next);
      setPending(null);
      setBusy(false);
      setShowManualCallback(false);
      setCallbackInput('');
    } catch (err) {
      setError(String(err));
    } finally {
      setCompletingManual(false);
    }
  };

  const cancelLogin = async () => {
    waitSeqRef.current += 1;
    setPending(null);
    setBusy(false);
    setShowManualCallback(false);
    setCallbackInput('');
    try { setStatus(await api.chatgptAuthCancel()); } catch { /* ignore */ }
  };

  const logout = async () => {
    setError(null);
    try {
      updateStatus(await api.chatgptAuthLogout());
    } catch (err) {
      setError(String(err));
    }
  };

  const [refreshing, setRefreshing] = useState(false);
  const refreshToken = async () => {
    setError(null);
    setRefreshing(true);
    try {
      updateStatus(await api.chatgptAuthRefresh());
    } catch (err) {
      setError(String(err));
    } finally {
      setRefreshing(false);
    }
  };

  const expiresAt = status?.expires_at ? new Date(status.expires_at * 1000) : null;
  const expired = expiresAt ? expiresAt.getTime() <= Date.now() : false;
  const remote = isRemoteWebHost();

  const copyUrl = async () => {
    if (!pending) return;
    try {
      await navigator.clipboard.writeText(pending.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* ignore */ }
  };

  return (
    <div className="space-y-2">
      <Label className="text-xs">ChatGPT 账号（Sign in with ChatGPT）</Label>
      {status === null ? (
        <div className="text-xs text-muted-foreground flex items-center gap-1">
          <Loader2 className="w-3 h-3 animate-spin" />读取登录状态...
        </div>
      ) : status.logged_in && !pending ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2 rounded-md border px-3 py-2">
            <div className="min-w-0">
              <div className="text-sm truncate flex items-center gap-1.5">
                <span className="truncate">{status.email || status.name || '已登录'}</span>
                {status.plan_usage_enabled && (
                  <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[11px] text-primary">
                    使用 ChatGPT 订阅额度
                  </span>
                )}
              </div>
              <div className="text-xs text-muted-foreground">
                {status.plan_type && <span className="mr-2">套餐：{status.plan_type}</span>}
                {expiresAt && (
                  <span className={expired ? 'text-destructive' : undefined}>
                    令牌{expired ? '已过期' : '有效至'}：{expiresAt.toLocaleString()}
                  </span>
                )}
              </div>
            </div>
            <div className="flex shrink-0 items-center">
              <Button
                variant="ghost"
                size="sm"
                className="h-7"
                onClick={refreshToken}
                disabled={refreshing}
                title="对话会自动续期；只读插件提示令牌过期时可在此手动刷新"
              >
                {refreshing
                  ? <Loader2 className="w-3 h-3 mr-1 animate-spin" />
                  : <RefreshCw className="w-3 h-3 mr-1" />}
                刷新令牌
              </Button>
              <Button variant="ghost" size="sm" className="h-7" onClick={logout}>
                <LogOut className="w-3 h-3 mr-1" />退出
              </Button>
            </div>
          </div>

          {!status.plan_usage_enabled && (
            <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive space-y-1.5">
              <p>
                当前登录仅授予了身份信息，未授予 ChatGPT 订阅额度权限（chatgpt.tokens.use.direct），无法发起对话请求。
              </p>
              <Button size="sm" variant="outline" className="h-7 text-xs" onClick={startLogin} disabled={busy}>
                <LogIn className="w-3 h-3 mr-1" />重新授权
              </Button>
            </div>
          )}

          <div className="flex items-center justify-between gap-2 rounded-md border px-3 py-2">
            <div className="text-xs text-muted-foreground">
              请求通过官方 OAuth 消耗你的 ChatGPT 订阅额度，可在 ChatGPT 账号设置中查看用量或调整上限。
            </div>
            <Button
              variant="outline"
              size="sm"
              className="h-7 shrink-0 text-xs"
              onClick={() => openExternalUrl(CHATGPT_USAGE_SETTINGS_URL)}
            >
              <ExternalLink className="w-3 h-3 mr-1" />管理用量
            </Button>
          </div>
        </div>
      ) : pending ? (
        <div className="rounded-md border px-3 py-2 space-y-2">
          {remote ? (
            <p className="text-xs text-muted-foreground">
              已在浏览器打开 ChatGPT 授权页。远程配置时浏览器跳转到 <code className="font-mono">127.0.0.1</code> 会显示无法连接，请直接复制浏览器地址栏中的完整跳转地址并粘贴到下方完成登录。
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              已在浏览器打开 ChatGPT 官方 OAuth 授权页，完成登录后将自动返回天工。
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Loader2 className="w-3 h-3 animate-spin text-muted-foreground" />
            <span className="text-xs text-muted-foreground flex-1">等待授权...</span>
            <Button variant="ghost" size="sm" className="h-6 text-xs px-2" onClick={copyUrl}>
              <Copy className="w-3 h-3 mr-1" />{copied ? '已复制' : '复制链接'}
            </Button>
            {!remote && (
              <Button
                variant="ghost"
                size="sm"
                className="h-6 text-xs px-2"
                onClick={() => setShowManualCallback((prev) => !prev)}
              >
                {showManualCallback ? '收起手动回调' : '手动粘贴回调'}
              </Button>
            )}
            <Button variant="ghost" size="sm" className="h-6 text-xs px-2" onClick={cancelLogin}>取消</Button>
          </div>
          {showManualCallback && (
            <div className="space-y-1.5 pt-1 border-t">
              <div className="flex gap-1.5">
                <Input
                  value={callbackInput}
                  onChange={(e) => setCallbackInput(e.target.value)}
                  placeholder={`粘贴跳转后的完整 URL（以 ${pending.redirect_uri} 开头）`}
                  className="h-7 text-xs font-mono"
                  disabled={completingManual}
                />
                <Button
                  size="sm"
                  className="h-7 shrink-0 text-xs"
                  onClick={submitManualCallback}
                  disabled={completingManual || !callbackInput.trim()}
                >
                  {completingManual && <Loader2 className="w-3 h-3 mr-1 animate-spin" />}
                  完成登录
                </Button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" className="h-8" onClick={startLogin} disabled={busy}>
            <LogIn className="w-3 h-3 mr-1" />登录 ChatGPT
          </Button>
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        通过 OpenAI 官方 Sign in with ChatGPT（OAuth）接入，使用 ChatGPT 订阅额度调用 GPT 模型，无需 API Key。
      </p>
      {status?.warning && (
        <p className="text-xs text-amber-600 dark:text-amber-400 break-all">{status.warning}</p>
      )}
      {error && <p className="text-xs text-destructive break-all">{error}</p>}
    </div>
  );
}
