import { StarsHost, type HostOptions } from './host';

/** 显式注册，不让普通 SDK import 自动接管文档。 */
export function defineStarsHost() {
  if (customElements.get('stars-host')) return;
  customElements.define('stars-host', class extends HTMLElement {
    host?: StarsHost;
    private session?: AbortController;
    connectedCallback() {
      if (this.session) return;
      const session = this.session = new AbortController();
      const options: HostOptions = {
        name: this.getAttribute('name') ?? undefined,
        profile: this.getAttribute('profile') ?? undefined,
        signal: session.signal,
      };
      void StarsHost.attach(this, options).then(host => {
        if (session.signal.aborted) return;
        this.host = host;
        this.dispatchEvent(new CustomEvent('stars:ready', { detail: host }));
      }).catch(error => {
        if (!session.signal.aborted) this.dispatchEvent(new CustomEvent('stars:error', { detail: error }));
      });
    }
    disconnectedCallback() {
      queueMicrotask(() => {
        if (this.isConnected) return;
        this.session?.abort();
        this.host = undefined;
        this.session = undefined;
      });
    }
  });
}

declare global {
  interface HTMLElementTagNameMap {
    'stars-host': HTMLElement & { host?: StarsHost };
  }
}
