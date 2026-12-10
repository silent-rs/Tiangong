import type { BridgeCallContext, CommandDescriptor, CommandHandler } from '../types';

const COMMAND_ID_PATTERN = /^[a-z][a-z0-9_-]*(\.[a-zA-Z0-9_-]+)+$/;
export const HOST_COMMAND_OWNER = '__host__';

interface CommandEntry {
  descriptor: CommandDescriptor;
  handler: CommandHandler;
}

/**
 * 1 对 1 请求-响应命令总线（CommandBus）：
 * - 宿主可注册工作台/会话级功能命令（如 `workbench.toggleTheme`、`session.new`）；
 * - 插件/模块可经 `registerOwner` 暴露自身方法，强制限定在 `<ownerId>.*` 命名空间内（防劫持宿主或其他插件）；
 * - `execute` 具备唯一处理者、Promise 返回值、明确错误、`ephemeral` 硬拦截与宿主权限校验钩子；
 * - 随 `disposeMount` / `disposeOwner` 自动注销，绝无悬空回调。
 */
export class StarsCommandBus {
  private readonly entries = new Map<string, CommandEntry>();
  private safeMode = false;

  setSafeMode(enabled: boolean): void {
    this.safeMode = enabled;
  }

  /** 注册宿主命令（不受插件命名空间限制，安全模式下仍可用）。 */
  registerHost(
    id: string,
    handler: CommandHandler,
    meta?: { title?: string; description?: string },
  ): () => void {
    this.validateId(id);
    const descriptor: CommandDescriptor = {
      id,
      ownerId: HOST_COMMAND_OWNER,
      title: meta?.title,
      description: meta?.description,
    };
    this.entries.set(id, { descriptor, handler });
    return () => {
      if (this.entries.get(id)?.descriptor === descriptor) {
        this.entries.delete(id);
      }
    };
  }

  /** 注册插件/模块命令：强制校验 `<ownerId>.*` 命名空间，禁止覆盖宿主或其他归属者的命令。 */
  registerOwner(
    ownerId: string,
    mountId: string,
    id: string,
    handler: CommandHandler,
    meta?: { title?: string; description?: string },
  ): () => void {
    this.validateId(id);
    const prefix = `${ownerId}.`;
    if (!id.startsWith(prefix)) {
      throw new Error(`命令 "${id}" 必须归属于自身命名空间 "${prefix}*"，禁止注册越权命令`);
    }
    const existing = this.entries.get(id);
    if (existing && existing.descriptor.ownerId !== ownerId) {
      throw new Error(`命令 "${id}" 已被 "${existing.descriptor.ownerId}" 占用，拒绝覆写`);
    }
    const descriptor: CommandDescriptor = {
      id,
      ownerId,
      mountId,
      title: meta?.title,
      description: meta?.description,
    };
    this.entries.set(id, { descriptor, handler });
    return () => {
      if (this.entries.get(id)?.descriptor === descriptor) {
        this.entries.delete(id);
      }
    };
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  list(ownerId?: string): CommandDescriptor[] {
    const out: CommandDescriptor[] = [];
    for (const { descriptor } of this.entries.values()) {
      if (this.safeMode && descriptor.ownerId !== HOST_COMMAND_OWNER) continue;
      if (ownerId && descriptor.ownerId !== ownerId) continue;
      out.push({ ...descriptor });
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  async execute(
    caller: BridgeCallContext,
    commandId: string,
    args?: unknown,
    authorize?: (ctx: BridgeCallContext, command: CommandDescriptor) => Promise<void> | void,
  ): Promise<unknown> {
    if (caller.trust === 'ephemeral') {
      throw new Error(`权限拒绝：ephemeral 临时界面不允许调用命令 "${commandId}"`);
    }
    const entry = this.entries.get(commandId);
    if (!entry) {
      throw new Error(`命令 "${commandId}" 未注册或目标模块当前未运行`);
    }
    if (this.safeMode && entry.descriptor.ownerId !== HOST_COMMAND_OWNER) {
      throw new Error(`安全模式已开启，插件命令 "${commandId}" 已暂停`);
    }
    if (authorize) {
      await authorize(caller, { ...entry.descriptor });
    }
    return await entry.handler(args, caller);
  }

  disposeMount(mountId: string): number {
    let removed = 0;
    for (const [id, entry] of [...this.entries.entries()]) {
      if (entry.descriptor.mountId === mountId) {
        this.entries.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  disposeOwner(ownerId: string): number {
    let removed = 0;
    for (const [id, entry] of [...this.entries.entries()]) {
      if (entry.descriptor.ownerId === ownerId) {
        this.entries.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  dispose(): void {
    this.entries.clear();
  }

  private validateId(id: string): void {
    if (!COMMAND_ID_PATTERN.test(id)) {
      throw new Error(`命令 ID "${id}" 格式不合法（需点分层级，如 workbench.toggleTheme 或 board.addTask）`);
    }
  }
}
