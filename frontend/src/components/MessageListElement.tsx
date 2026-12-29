import { createRoot, type Root } from 'react-dom/client';
import { MessageList } from './MessageList';
import type { DisplayRow } from './message/MessageSource';

// Data-only adapter for shadow workspaces. Events stay inside the owning view.
// Deliberately no registry lookup, active session or store-backed commands.
export function registerMessageList() {
  if (customElements.get('tiangong-message-list')) return;
  customElements.define('tiangong-message-list', class extends HTMLElement {
    private root?: Root;
    private items: DisplayRow[] = [];
    private earlier = false;
    connectedCallback() {
      this.root ??= createRoot(this);
      this.paint();
    }
    disconnectedCallback() {
      queueMicrotask(() => {
        if (!this.isConnected) {
          this.root?.unmount();
          this.root = undefined;
          this.items = [];
        }
      });
    }
    setMessages(rows: DisplayRow[], earlier = false) {
      // Never forward arbitrary plugin objects (including React elements) to React.
      this.items = rows.map(row => ({
        id: String(row.id), text: String(row.text), label: String(row.label), at: String(row.at),
        role: row.role === 'user' || row.role === 'assistant' ? row.role : 'notice',
        badge: typeof row.badge === 'string' ? row.badge : undefined,
        action: typeof row.action === 'string' ? row.action : undefined,
      }));
      this.earlier = earlier;
      this.paint();
    }
    private paint() {
      this.root?.render(<MessageList source={{
        rows: this.items, viewport: this,
        activate: id => this.dispatchEvent(new CustomEvent('message-action', { detail: id })),
        more: this.earlier ? () => this.dispatchEvent(new Event('message-earlier')) : undefined,
      }} />);
    }
  });
}
