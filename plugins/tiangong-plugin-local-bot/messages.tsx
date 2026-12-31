import { memo, useLayoutEffect, useRef } from 'react';
import { CircleCheck, CirclePause, CircleX, ClipboardList, Folder } from 'lucide-react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { useVirtualizer } from '@tanstack/react-virtual';
import { VirtualMessageRows, type DisplayRow, type MessageSource } from '../../frontend/src/components/message/MessageSource';
import { UserMessageGroup } from '../../frontend/src/components/message/UserMessageGroup';
import { AgentTurn } from '../../frontend/src/components/message/AgentTurn';
import type { MessageItem } from '../../frontend/src/components/message/types';
import previewCss from 'md-editor-rt/lib/preview.css?inline';
import hostCss from '../../frontend/src/index.css?inline';

// 只在繁星自己的 Shadow 中安装样式；宿主根节点的主题变量继续继承。
export function hostStyles(node: HTMLElement) {
  const shadow = node.getRootNode();
  if (!(shadow instanceof ShadowRoot) || shadow.querySelector('style[data-host-chat]')) return;
  const style = document.createElement('style');
  style.dataset.hostChat = '';
  style.textContent = previewCss + '\n' + hostCss;
  shadow.prepend(style);
}

type Report = { workspace?: string; key?: string; disambiguate?: boolean; status?: string };
type Row = DisplayRow & { streaming?: boolean; report?: Report };
const outcomes = {
  done: { title: '任务完成', Icon: CircleCheck },
  error: { title: '任务出错', Icon: CircleX },
  blocked: { title: '任务受阻', Icon: CirclePause },
  unknown: { title: '任务回报', Icon: ClipboardList },
};
function TaskReport({ report, text, at }: { report: Report; text: string; at: string }) {
  // 老记录只有 Sidecar 生成的中文状态前缀。只有回报行才能进入这里。
  const legacy = text.startsWith('任务完成：') ? 'done' : text.startsWith('任务出错：') ? 'error'
    : text.startsWith('任务受阻：') ? 'blocked' : 'unknown';
  const status = report.status === 'done' || report.status === 'blocked' || report.status === 'error'
    ? report.status : legacy;
  const { title, Icon } = outcomes[status];
  const summary = text.startsWith(`${title}：`) ? text.slice(title.length + 1) : text;
  const name = report.workspace || '工作区未记录';
  const time = at.replace(/(\d{2}:\d{2}:\d{2})\.\d+$/, '$1');
  return <article className="task-report" data-outcome={status} aria-label={`任务回报 · ${name} · ${title}`}>
    <div className="report-heading">
      <div className="report-source">
        <Folder aria-hidden="true" size={17} />
        <strong><bdi>{name}</bdi></strong>
        {report.disambiguate && report.key && <span className="report-key">#{report.key}</span>}
      </div>
      <span className="report-outcome"><Icon aria-hidden="true" size={14} />{title}</span>
    </div>
    <div className="report-summary">{summary}</div>
    {time && <time>{time}</time>}
  </article>;
}
const noop = () => {};
const readOnly = {
  editingMessageId: null, editingContent: '', editingAttachments: [], editingTextareaRef: { current:null },
  onStartEdit:noop, onConfirmEdit:noop, onCancelEdit:noop, onSetEditingContent:noop,
  onSetEditingAttachments:noop, onAttachFiles:noop, onEditPaste:noop,
};
// 普通会话中的两种实际消息组件。只构造纯文本，不接受工具、渲染声明或宿主会话 ID。
const MessageRow = memo(function MessageRow({ id, role, text, label, at, badge, action, streaming, report, activate }:
  Row & {activate: MessageSource['activate']}) {
  if (role === 'notice' && report) {
    return <div className="entry" data-message-id={id}><TaskReport report={report} text={text} at={at} /></div>;
  }
  const message: MessageItem = { id, role, content:[{type:'text', text}], created_at:at };
  return <div className="entry" data-message-id={id} title={at} data-user={role === 'user' ? '' : undefined}>
    {role === 'user' && <UserMessageGroup {...readOnly} runStatus="idle" nonEditableIds={new Set([id])}
      group={{key:id,type:'user',messages:[message]}} />}
    {role === 'assistant' && <AgentTurn messages={[message]} finalReplyId={id} isActive={!!streaming}
      streamingMessageId={streaming ? id : null} streamingContent={streaming ? text : ''} streamingReasoningContent="" />}
    {role === 'notice' && <div className="text-sm whitespace-pre-wrap break-words">{text}</div>}
    {(badge || action || role === 'notice') && <div className="flex items-center gap-2 text-xs text-muted-foreground">
      {role === 'notice' && <>{label}<time>{at.replace(/(\d{2}:\d{2}:\d{2})\.\d+$/, '$1')}</time></>}
      {badge}{action && <button type="button" onClick={() => activate(id)}>{action}</button>}
    </div>}
  </div>;
});
function History({ rows, viewport, activate, more }: MessageSource) {
  const follow = useRef(true);
  const previous = useRef({ first: '', height: 0 });
  const virtual = rows.length > 80 && viewport.clientHeight > 0;
  const list = useVirtualizer({ enabled: virtual, count: rows.length, getScrollElement: () => viewport,
    getItemKey: index => rows[index].id, estimateSize: () => 84, overscan: 5 });
  useLayoutEffect(() => {
    const scroll = () => { follow.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 48; };
    viewport.addEventListener('scroll', scroll);
    return () => viewport.removeEventListener('scroll', scroll);
  }, [viewport]);
  useLayoutEffect(() => {
    const first = rows[0]?.id || '';
    const old = previous.current;
    if (old.first && first !== old.first && rows.some(row => row.id === old.first)) {
      viewport.scrollTop += viewport.scrollHeight - old.height;
    } else if (follow.current && (document.hasFocus() || viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 48)) {
      viewport.scrollTop = viewport.scrollHeight;
    }
    previous.current = { first, height: viewport.scrollHeight };
  }, [rows, viewport, list.getTotalSize()]);
  const render = (row:Row) => <MessageRow key={row.id} {...row} activate={activate} />;
  return <>
    {more && <button className="text-xs text-muted-foreground hover:text-foreground" type="button" onClick={more}>加载更早的对话</button>}
    {virtual ? <VirtualMessageRows list={list}>{item => render(rows[item.index])}</VirtualMessageRows> : rows.map(render)}
  </>;
}
export function mountHistory(viewport: HTMLElement, activate: MessageSource['activate'], earlier: () => void) {
  hostStyles(viewport);
  const root = createRoot(viewport);
  return {
    update(rows: Row[], more: boolean, isolated: boolean) {
      flushSync(() => root.render(<History key={String(isolated)} viewport={viewport} activate={activate}
        more={more ? earlier : undefined} rows={rows.map(r => ({id:String(r.id), role:r.role, text:String(r.text),
          at:String(r.at || ''), label:String(r.label), badge:r.badge && String(r.badge),
          action:r.action && String(r.action), report:r.report, streaming:!!r.streaming}))} />));
    },
    close: () => root.unmount(),
  };
}
