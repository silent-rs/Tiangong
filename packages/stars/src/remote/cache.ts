import type { RemotePluginManifest } from './loader';

/** 已校验通过并缓存的在线插件完整快照（支持离线加载与防远端静默篡改）。 */
export interface CachedRemotePluginRecord {
  manifestUrl: string;
  manifestIntegrity: string;
  manifest: RemotePluginManifest;
  /** 键为解析后的绝对资源 URL，值为已通过校验的资源文本内容。 */
  assets: Record<string, string>;
  totalBytes: number;
  cachedAt: number;
}

/** 可插拔在线插件缓存接口（浏览器可用 Memory/LocalStorage/IndexedDB，桌面端可接本地磁盘）。 */
export interface RemotePluginCache {
  get(key: string): Promise<CachedRemotePluginRecord | null> | CachedRemotePluginRecord | null;
  set(key: string, record: CachedRemotePluginRecord): Promise<void> | void;
  delete(key: string): Promise<void> | void;
  clear?(): Promise<void> | void;
}

/** 轻量内存缓存（支持可选 TTL）。 */
export class MemoryRemoteCache implements RemotePluginCache {
  private readonly store = new Map<string, CachedRemotePluginRecord>();

  constructor(private readonly ttlMs = 0) {}

  get(key: string): CachedRemotePluginRecord | null {
    const rec = this.store.get(key);
    if (!rec) return null;
    if (this.ttlMs > 0 && Date.now() - rec.cachedAt > this.ttlMs) {
      this.store.delete(key);
      return null;
    }
    return rec;
  }

  set(key: string, record: CachedRemotePluginRecord): void {
    this.store.set(key, record);
  }

  delete(key: string): void {
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }
}

/** 浏览器 `localStorage` 持久化缓存（容量受限或无痕模式异常时静默降级，不中断主流程）。 */
export class LocalStorageRemoteCache implements RemotePluginCache {
  constructor(
    private readonly prefix = 'stars:remote:',
    private readonly ttlMs = 24 * 60 * 60 * 1000,
  ) {}

  get(key: string): CachedRemotePluginRecord | null {
    if (typeof localStorage === 'undefined') return null;
    try {
      const raw = localStorage.getItem(`${this.prefix}${key}`);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as CachedRemotePluginRecord;
      if (!parsed || typeof parsed.cachedAt !== 'number' || !parsed.manifest) return null;
      if (this.ttlMs > 0 && Date.now() - parsed.cachedAt > this.ttlMs) {
        localStorage.removeItem(`${this.prefix}${key}`);
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  set(key: string, record: CachedRemotePluginRecord): void {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem(`${this.prefix}${key}`, JSON.stringify(record));
    } catch {
      // ignore storage quota exceeded or private mode restriction
    }
  }

  delete(key: string): void {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.removeItem(`${this.prefix}${key}`);
    } catch {
      // ignore
    }
  }

  clear(): void {
    if (typeof localStorage === 'undefined') return;
    try {
      const keys: string[] = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (k && k.startsWith(this.prefix)) keys.push(k);
      }
      for (const k of keys) localStorage.removeItem(k);
    } catch {
      // ignore
    }
  }
}
