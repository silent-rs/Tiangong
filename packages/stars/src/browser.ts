import { defineStarsHost } from './host/element';
import { Stars } from './host/host';

/** 普通脚本与模块入口共用认领表；不要在 SDK 的默认导出中自动扫描页面。 */
const key = Symbol.for('stars-ui.browser.v1');
type Entry = { attach: typeof Stars.attach; start: () => void };
const registry = window as Window & { [key]?: Entry; Stars?: Entry };
const claimed = new WeakSet<HTMLScriptElement>();

function notify(entry: HTMLScriptElement, type: 'ready' | 'error', detail: unknown) {
  entry.dataset.starsStatus = type;
  entry.dispatchEvent(new CustomEvent(`stars:${type}`, { detail, bubbles: true }));
  if (type === 'error') console.error('[stars:entry]', detail);
}

function start() {
  defineStarsHost();
  for (const script of document.querySelectorAll<HTMLScriptElement>('script[data-stars-root]')) {
    if (claimed.has(script)) continue;
    claimed.add(script);
    const { starsRoot, starsProfile, starsName } = script.dataset;
    script.dataset.starsStatus = 'waiting';
    void Stars.attach(starsRoot ?? '', {
      profile: starsProfile || undefined,
      name: starsName || undefined,
      rediscover: script.hasAttribute('data-stars-rediscover'),
    }).then(host => notify(script, 'ready', host), error => notify(script, 'error', error));
  }
}

const runtime = registry[key] ??= { ...Stars, start };
registry.Stars ??= runtime;
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', runtime.start, { once: true });
} else runtime.start();
