import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StarsStateHub } from '../src';

describe('StarsStateHub 按需订阅、节流与不可见休眠', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('无订阅者零开销；首个订阅启动源、末个退订关闭源', () => {
    const hub = new StarsStateHub();
    const stopSpy = vi.fn();
    let trigger: (() => void) | null = null;
    const subscribeSpy = vi.fn((notify: () => void) => {
      trigger = notify;
      return stopSpy;
    });

    let theme = 'light';
    hub.registerDomain('state.workbench', {
      getSnapshot: () => ({ theme }),
      subscribe: subscribeSpy,
    });

    // 未订阅时不启动底层监听
    expect(subscribeSpy).not.toHaveBeenCalled();

    const received: string[] = [];
    const sub1 = hub.subscribe('state.workbench', (raw) => received.push(raw));
    expect(subscribeSpy).toHaveBeenCalledTimes(1);
    expect(received).toEqual(['{"theme":"light"}']);

    // 相同快照去重
    trigger!();
    expect(received).toHaveLength(1);

    // 离散状态变化即时推送
    theme = 'dark';
    trigger!();
    expect(received).toEqual(['{"theme":"light"}', '{"theme":"dark"}']);

    // 第二个订阅复用同一底层监听
    const sub2 = hub.subscribe('state.workbench', () => {});
    expect(subscribeSpy).toHaveBeenCalledTimes(1);

    sub1.unsubscribe();
    expect(stopSpy).not.toHaveBeenCalled();
    sub2.unsubscribe();
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(hub.activeSubscriberCount('state.workbench')).toBe(0);
    hub.dispose();
  });

  it('高频指标按 throttleMs 节流，不可见时休眠并在恢复可见时补发最新快照', () => {
    const hub = new StarsStateHub();
    let trigger: (() => void) | null = null;
    let tps = 10;

    hub.registerDomain('state.session.metrics', {
      getSnapshot: () => ({ tps }),
      subscribe: (notify) => {
        trigger = notify;
        return () => {};
      },
      throttleMs: 300,
    });

    const received: number[] = [];
    const handle = hub.subscribe('state.session.metrics', (raw) => {
      received.push((JSON.parse(raw) as { tps: number }).tps);
    });
    expect(received).toEqual([10]);

    // 连续高频更新：首次 leading 推，窗口内折叠为尾帧推一次
    tps = 20;
    trigger!();
    tps = 30;
    trigger!();
    tps = 40;
    trigger!();
    expect(received).toEqual([10, 20]);

    vi.advanceTimersByTime(300);
    expect(received).toEqual([10, 20, 40]);

    // 切为不可见 → 暂停推送
    handle.setVisible(false);
    tps = 88;
    trigger!();
    vi.advanceTimersByTime(500);
    expect(received).toEqual([10, 20, 40]);

    // 恢复可见 → 立刻补发最新快照
    handle.setVisible(true);
    expect(received).toEqual([10, 20, 40, 88]);

    handle.unsubscribe();
    hub.dispose();
  });
});
