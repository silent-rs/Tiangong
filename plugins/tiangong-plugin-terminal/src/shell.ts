import type { HostBridge } from '@tiangong/plugin-sdk';

/**
 * 终端插件 TS 壳（视图辅助层）。
 *
 * 工具编排（run_command / terminal）已下沉 sidecar，并由握手 capabilities 注册 Handler：
 * 宿主直连 sidecar 执行，不经 tool.requested 页面竞争接应。本文件只保留
 * 视图共用的 sidecar 直调封装、桥接销毁判定、单实例关闭与 PTY 会话注册表。
 */

/** 插件内共享的 PTY 会话注册表（视图恢复与退出清理用）。 */
export interface TerminalSessionInfo {
  session_id: string;
  /** 关联的会话（作用域）ID。 */
  scope_id: string;
  created_at: number;
}

// multi 模式下每个终端顶部标签都挂载一个实例，注册表挂当前窗口 window
// 供同窗实例共享；跨窗口（弹出窗 / 主窗）实例生命周期一律按业务 instance_id
// 独立归属，绝不用单窗局部标签集去做整会话 GC（否则弹出或关闭单窗标签会误杀其他窗口 PTY）。
type TerminalToolWindow = Window & {
  __tiangongTerminalSessions?: Map<string, TerminalSessionInfo>;
};

function sessionRegistry(): Map<string, TerminalSessionInfo> {
  const shared = window as TerminalToolWindow;
  return shared.__tiangongTerminalSessions
    ?? (shared.__tiangongTerminalSessions = new Map());
}

/** 识别容器卸载 / 繁星视图销毁导致的桥接失效错误（旧容器与繁星双口径）。 */
export function isDisposedBridgeError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('bridge 已随容器卸载')
    || message.includes('桥接已随挂载容器销毁');
}

/**
 * 用户明确关闭单个终端标签时，按 `(scopeId, sessionId)` 精确请求 sidecar 释放该实例 PTY。
 *
 * - 只关闭本实例，绝不影响同会话在主窗或其他独立弹出窗口中的其余终端；
 * - 宿主移除标签后还会向 sidecar 发出幂等的 `instanceClosed` 作为最终兜底；
 * - 异步错误不阻断前端标签关闭，容器销毁竞态静默忽略。
 */
export function closeTerminalInstance(
  bridge: HostBridge,
  scopeId: string,
  sessionId: string,
): void {
  const normalizedScope = scopeId.trim();
  const normalizedSession = sessionId.trim();
  if (!normalizedScope || !normalizedSession) return;
  void sidecarCall(bridge, 'terminalClose', {
    scope_id: normalizedScope,
    session_id: normalizedSession,
  }).catch((error) => {
    if (!isDisposedBridgeError(error)) {
      console.warn('[terminal] 关闭终端实例失败:', error);
    }
  });
}

/** 供 TerminalView 复用的 sidecar 直调封装。 */
export async function sidecarCall(
  bridge: HostBridge,
  operation: string,
  payload: unknown,
): Promise<Record<string, unknown>> {
  const raw = await bridge.call(`sidecar.${operation}`, JSON.stringify(payload ?? {}));
  return JSON.parse(raw) as Record<string, unknown>;
}

/** PTY 会话注册表访问（同窗视图间共享）。 */
export const terminalSessions = sessionRegistry();
