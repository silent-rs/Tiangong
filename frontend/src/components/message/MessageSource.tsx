import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { useVirtualizer, type Virtualizer, type VirtualItem } from '@tanstack/react-virtual';
import { CollapsibleUserText } from './CollapsibleUserText';
import { formatMessageTime } from './utils';

/** Only values supplied by the owner. No session ID, global store, file access or host actions. */
export interface DisplayRow {
  id: string;
  role: 'user' | 'assistant' | 'notice';
  text: string;
  label: string;
  at: string;
  badge?: string;
  action?: string;
}
export interface MessageSource {
  rows: readonly DisplayRow[];
  viewport: HTMLElement;
  activate: (id: string) => void;
  more?: () => void;
}

/** Both the workbench and independent lists use measured, positioned message rows. */
export function VirtualMessageRows<T extends HTMLElement>({ list, children }: {
  list: Virtualizer<T, Element>;
  children: (item: VirtualItem) => ReactNode;
}) {
  return <div style={{ height: list.getTotalSize(), width: '100%', position: 'relative' }}>
    {list.getVirtualItems().map(item => (
      <div key={item.key} data-index={item.index} ref={list.measureElement}
        style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${item.start}px)`, scrollMarginTop: '0.5rem' }}>
        {children(item)}
      </div>
    ))}
  </div>;
}

export function SourceMessages({ source }: { source: MessageSource }) {
  const { rows, viewport } = source;
  const follow = useRef(true);
  const previous = useRef<{ first?: string; last?: string; height: number }>({height: 0});
  const virtual = rows.length > 80 && viewport.clientHeight > 0;
  const list = useVirtualizer({
    enabled: virtual, count: rows.length, getScrollElement: () => viewport,
    getItemKey: index => rows[index].id, estimateSize: () => 84, overscan: 5,
  });
  useLayoutEffect(() => {
    const scroll = () => { follow.current = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 48; };
    viewport.addEventListener('scroll', scroll);
    return () => viewport.removeEventListener('scroll', scroll);
  }, [viewport]);
  useLayoutEffect(() => {
    const first = rows[0]?.id, last = rows[rows.length - 1]?.id;
    const old = previous.current;
    if (old.first && old.first !== first && old.last === last && rows.some(r => r.id === old.first)) {
      viewport.scrollTop += viewport.scrollHeight - old.height;
    } else if (follow.current) viewport.scrollTop = viewport.scrollHeight;
    previous.current = { first, last, height: viewport.scrollHeight };
  }, [rows, viewport, list.getTotalSize()]);
  const render = (row: DisplayRow) => (
    <div key={row.id} className="entry" data-user={row.role === 'user' ? '' : undefined} data-message-id={row.id}>
      <b>{row.label}</b><time title={row.at}>{row.at.replace(/(\d{2}:\d{2}:\d{2})\.\d+$/, "$1") || formatMessageTime(row.at)}</time>
      {row.badge && <em>{row.badge}</em>}
      {row.action && <button type="button" onClick={() => source.activate(row.id)}>{row.action}</button>}
      {row.role === 'assistant' ? <div>{row.text}</div> : <CollapsibleUserText messageId={row.id}>{row.text}</CollapsibleUserText>}
    </div>
  );
  return <>
    {source.more && <button type="button" onClick={source.more}>加载更早的消息</button>}
    {virtual ? <VirtualMessageRows list={list}>{item => render(rows[item.index])}</VirtualMessageRows> : rows.map(render)}
  </>;
}
