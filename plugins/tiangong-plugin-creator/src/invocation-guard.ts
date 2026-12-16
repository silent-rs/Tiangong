/**
 * TS 工具调用单次受理与闭合守卫：
 *
 * 1) 防止 `bridge_subscribe` 重放、同一窗口内前台标签与后台执行壳并存导致的重复执行；
 * 2) 收到宿主权威 `tool.closed`（取消/超时/已由其他窗口闭合）后，标记终态并抑制
 *    在途异步任务完成后的迟到 `tool.resolve`；
 * 3) 单个视图卸载时仅释放自己仍处于进行中的占用，不破坏已终态记录。
 */
export interface InvocationGuardStore {
  /** invocation_id -> 持有该调用的视图句柄 ID（用于同窗多实例去重）。 */
  inFlight: Map<string, string>;
  /** 已结算或已闭合的 invocation_id（上限裁剪防长期运行内存增长）。 */
  closed: Set<string>;
}

export interface InvocationGuard {
  /** 原子声明对一条调用的处理权；若已在进行中或已终态闭合则返回 false。 */
  tryClaim(invocationId: string): boolean;
  /** 本视图完成调用后登记终态（结算成功或已被宿主闭合）。 */
  markSettled(invocationId: string): void;
  /** 收到宿主 `tool.closed`：进入终态并释放进行中占用。 */
  markClosed(invocationId: string): void;
  /** 查询调用是否已被宿主闭合或结算。 */
  isClosed(invocationId: string): boolean;
  /** 视图卸载时释放本视图尚未结算的进行中占用。 */
  releaseOwned(): void;
}

const MAX_CLOSED_RECORDS = 256;
const SHARED_STORE_KEY = Symbol.for('tiangong.plugin-creator.invocation-guard-store');

let nextOwnerSeq = 0;

function createStore(): InvocationGuardStore {
  return {
    inFlight: new Map<string, string>(),
    closed: new Set<string>(),
  };
}

function getSharedStore(): InvocationGuardStore {
  const holder = globalThis as Record<symbol, InvocationGuardStore | undefined>;
  let store = holder[SHARED_STORE_KEY];
  if (!store) {
    store = createStore();
    holder[SHARED_STORE_KEY] = store;
  }
  return store;
}

/** 仅供测试重置同窗口共享状态，避免用例间串扰。 */
export function resetSharedInvocationGuardStore(): void {
  const holder = globalThis as Record<symbol, InvocationGuardStore | undefined>;
  delete holder[SHARED_STORE_KEY];
}

function recordClosed(store: InvocationGuardStore, invocationId: string): void {
  store.inFlight.delete(invocationId);
  if (store.closed.has(invocationId)) return;
  store.closed.add(invocationId);
  if (store.closed.size > MAX_CLOSED_RECORDS) {
    const oldest = store.closed.values().next().value;
    if (oldest !== undefined) {
      store.closed.delete(oldest);
    }
  }
}

/** 判断 `tool.resolve` 报错是否属于调用已被宿主闭合（幂等忽略，不当作异常）。 */
export function isAlreadyClosedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /已闭合|不存在|已关闭/.test(message);
}

export function createInvocationGuard(store: InvocationGuardStore = getSharedStore()): InvocationGuard {
  const ownerId = `creator-view-${++nextOwnerSeq}`;
  const owned = new Set<string>();

  return {
    tryClaim(invocationId: string): boolean {
      const id = invocationId.trim();
      if (!id) return false;
      if (store.closed.has(id) || store.inFlight.has(id)) return false;
      store.inFlight.set(id, ownerId);
      owned.add(id);
      return true;
    },
    markSettled(invocationId: string): void {
      const id = invocationId.trim();
      if (!id) return;
      owned.delete(id);
      recordClosed(store, id);
    },
    markClosed(invocationId: string): void {
      const id = invocationId.trim();
      if (!id) return;
      owned.delete(id);
      recordClosed(store, id);
    },
    isClosed(invocationId: string): boolean {
      const id = invocationId.trim();
      return !id || store.closed.has(id);
    },
    releaseOwned(): void {
      for (const id of owned) {
        if (store.inFlight.get(id) === ownerId) {
          store.inFlight.delete(id);
        }
      }
      owned.clear();
    },
  };
}
