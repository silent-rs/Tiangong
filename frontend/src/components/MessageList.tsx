import { useStore } from "@/store/useStore";
import { useSearchStore } from "@/store/useSearchStore";
import { findSearchMatches } from "@/utils/search";
import { SearchBar } from "./SearchBar";
import { ScrollArea } from "./ui/scroll-area";
import { RulerScrollbar, TurnPreviewCard, type RulerScrollbarHandle } from "./ui/ruler-scrollbar";
import {
  Loader2,
  Cpu,
  ArrowUp,
  ArrowDown,
  ArrowDownToLine,
} from "lucide-react";
import 'md-editor-rt/lib/preview.css';
import { open } from '@tauri-apps/plugin-dialog';
import { isRemoteHost, listen } from '@/api/host';
import { hasMediaBlocks, textContent, type ContentBlock, type Message } from "@/api/tauri";
import { elapsedMsOf, finalReplyOf, isCompact, messageKind, turnAnchorIds, turnStatusOf } from "@/api/message";
import {
  type Attachment,
  attachmentKindFromMime,
  imageExtFromMime,
  fileToDataUrl,
  attachmentFromPath,
  attachmentsFromContentBlocks,
  estimatedBase64Size,
} from '@/utils/attachments';
import { parseScheduledTaskMessage } from '@/utils/scheduledTaskMessage';
import { parseWebhookMessage } from '@/utils/webhookMessage';
import { useVirtualizer } from "@tanstack/react-virtual";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, useCallback } from "react";
import {
  groupMessages,
  liveRunStartIndex,
  resumableTurnGroupKey,
  UserMessageGroup,
  AgentTurn,
} from "./message";
import { blankViewportRecovery, shouldCompensateItemResize } from "./message/virtualScrollAdjust";
import { type MentionEditorHandle } from "./MentionEditor";
import { useOptionalToast } from "./Toast";

/** 每个会话的阅读位置锚点：视口顶部对齐的分组索引 + 离开时是否贴底。
 * 切换会话时按锚点恢复阅读位置（贴底则回到底部保持跟随语义）；
 * 无记录（首次进入）才定位到底部。目标会话正在执行时例外：
 * 无视锚点强制贴底并进入跟随，保证切回去即看到最新执行输出。 */
interface SessionScrollAnchor {
  /** 视口顶部分组的 key（分段加载前插历史后下标会偏移，按 key 恢复）。 */
  key: string;
  atBottom: boolean;
}
const sessionScrollAnchors = new Map<string, SessionScrollAnchor>();

/** 一轮的终态：起轮用户消息上的执行时长、状态与最终答复。 */
interface TurnResult {
  elapsedMs?: number;
  status?: string;
  finalReplyId?: string;
}

/** 起轮用户消息（带 turn_status）的终态；引导消息不带状态，返回 undefined。 */
function turnResultOf(message: Message): TurnResult | undefined {
  const status = turnStatusOf(message);
  if (status == null) return undefined;
  return {
    elapsedMs: elapsedMsOf(message),
    status,
    finalReplyId: finalReplyOf(message),
  };
}

/** 取路径最后 1-2 级目录用于简短展示，例如 /a/b/tiangong -> b/tiangong */
function shortDir(path: string): string {
  if (!path) return '';
  const trimmed = path.replace(/[\\/]+$/, '');
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return parts.join('/');
  return parts.slice(-2).join('/');
}

export function MessageList({
  suppressWelcome = false,
}: {
  /** 抑制内置空态欢迎语（中枢模式由问候覆盖层承担——避免双份 DOM） */
  suppressWelcome?: boolean;
} = {}) {
  const messages = useStore(s => s.messages);
  const workspaceDir = useStore(s => s.workspaceDir);
  const sessionCwd = useStore(s => s.sessionCwd);
  const runStatus = useStore(s => s.runStatus);
  const runSummary = useStore(s => s.runSummary);
  const streamingMessageId = useStore(s => s.streamingMessageId);
  const streamingContent = useStore(s => s.streamingContent);
  const streamingReasoningContent = useStore(s => s.streamingReasoningContent);
  const editAndResend = useStore(s => s.editAndResend);
  const activeSessionId = useStore(s => s.activeSessionId);
  const userOutline = useStore(s => s.userOutline);
  const historyStart = useStore(s => s.historyStart);
  const loadingOlderMessages = useStore(s => s.loadingOlderMessages);
  const switchingSessionId = useStore(s => s.switchingSessionId);
  const remoteHost = isRemoteHost();
  const searchActive = useSearchStore(s => s.searchActive);
  const continuingTurnId = useStore(s => s.continuingTurnId);
  const toast = useOptionalToast();

  // 用 ref 持有搜索 query 和 matchIndex，避免每次按键导致 MessageList 重渲染
  const searchQueryRef = useRef(useSearchStore.getState().searchQuery);
  const currentMatchIndexRef = useRef(useSearchStore.getState().currentMatchIndex);
  useEffect(() => {
    const unsub = useSearchStore.subscribe((s) => {
      searchQueryRef.current = s.searchQuery;
      currentMatchIndexRef.current = s.currentMatchIndex;
    });
    return unsub;
  }, []);

  const scrollRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const prevMessagesLengthRef = useRef(0);
  const prevLastMessageIdRef = useRef<string | undefined>(undefined);
  // 视口顶部分组及其在视口内的偏移：前插更早历史后据此保持阅读位置。
  const topAnchorRef = useRef<{ key: string; offset: number } | null>(null);
  const prevStreamingIdRef = useRef<string | null>(null);
  const prevRunStatusRef = useRef('idle');
  // undefined 表示尚未跑过首次定位（挂载时走新消息路径），此后记录上次会话 id
  const prevActiveSessionRef = useRef<string | null | undefined>(undefined);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingContent, setEditingContent] = useState("");
  const [editingAttachments, setEditingAttachments] = useState<Attachment[]>([]);
  const editingRevisionRef = useRef(0);
  const editingGenerationRef = useRef(0);
  const editingBaseContentRef = useRef<ContentBlock[]>([]);
  const editingTextareaRef = useRef<MentionEditorHandle>(null!);
  const isAtBottomRef = useRef(true);
  // 用户消息边栏 hover：命中的用户消息序号及预览卡片位置
  const [railHoverInfo, setRailHoverInfo] = useState<{ markerIndex: number; y: number; trackH: number } | null>(null);
  const railPreviewHideTimerRef = useRef<number | null>(null);
  // 窗口未激活时的后台悬停：macOS 不给后台窗口派发 hover 事件，
  // 由宿主轮询全局鼠标并经 window:inactive_cursor 下发窗口内坐标，
  // 坐标命中导航热区时以 inactiveHover 替代 :hover 唤出导航。
  const navigationRef = useRef<HTMLDivElement>(null);
  const rulerNavRef = useRef<RulerScrollbarHandle>(null);
  const [inactiveHover, setInactiveHover] = useState(false);
  // 监听回调读取当前预览卡位置（卡片区桥接判定），避免重订阅
  const railHoverInfoRef = useRef(railHoverInfo);
  railHoverInfoRef.current = railHoverInfo;

  useEffect(() => {
    const unlisten = listen<{ x: number; y: number } | null>('window:inactive_cursor', (event) => {
      const point = event.payload;
      const rect = navigationRef.current?.getBoundingClientRect();
      if (!point || !rect) {
        setInactiveHover(false);
        rulerNavRef.current?.externalPointer(null);
        return;
      }
      const inNavZone =
        point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
      if (inNavZone) {
        setInactiveHover(true);
        // 坐标转发进刻度尺：驱动横条变宽/高亮与预览卡（等同真实 pointermove）
        rulerNavRef.current?.externalPointer(point.y);
        return;
      }
      // 预览卡桥接：卡片位于导航条左侧，后台窗口收不到卡片自身的 mouseenter，
      // 鼠标位于卡片估计矩形内时保持导航与卡片显示，给后台点击留出停留时间。
      const hover = railHoverInfoRef.current;
      if (hover) {
        const cardHalf = 88;
        const cardTop =
          rect.top + Math.min(Math.max(hover.y, cardHalf), Math.max(cardHalf, hover.trackH - cardHalf)) - cardHalf;
        const inCardZone =
          point.x >= rect.right - 56 - 320 &&
          point.x <= rect.right - 56 &&
          point.y >= cardTop - 12 &&
          point.y <= cardTop + cardHalf * 2 + 12;
        if (inCardZone) {
          setInactiveHover(true);
          return;
        }
      }
      setInactiveHover(false);
      rulerNavRef.current?.externalPointer(null);
    });
    // 窗口激活后交还给 CSS :hover（鼠标仍在热区时 hover 即时接管）
    const handleWindowFocus = () => setInactiveHover(false);
    window.addEventListener('focus', handleWindowFocus);
    return () => {
      void unlisten.then((fn) => fn());
      window.removeEventListener('focus', handleWindowFocus);
    };
  }, []);

  // 切换会话时关闭搜索；贴底状态由切换恢复逻辑按锚点位置判定，
  // 不再无条件视为在底部
  useEffect(() => {
    useSearchStore.getState().closeSearch();
  }, [activeSessionId]);

  // 卸载时清理刻度尺预览卡片的隐藏定时器
  useEffect(() => () => {
    if (railPreviewHideTimerRef.current) window.clearTimeout(railPreviewHideTimerRef.current);
  }, []);

  // Cmd/Ctrl+F 全局快捷键
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'f') {
        e.preventDefault();
        e.stopPropagation();
        const store = useSearchStore.getState();
        if (!store.searchActive) {
          store.openSearch();
        } else {
          const input = document.querySelector<HTMLInputElement>('[data-search-input]');
          if (input) input.focus();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, []);

  const isThinking = runStatus !== "idle";
  const isContextCompressing = runSummary.includes("正在压缩");

  // 消息分组。旧 Agent Team 已移除；历史 worker/agent 输出保留为普通历史内容。
  const filteredGroups = useMemo(() => groupMessages(messages), [messages]);

  // 分离流式消息：正在流式输出的 agent_turn 不参与虚拟化
  const { completedGroups, streamingGroup } = useMemo(() => {
    if (!streamingMessageId || filteredGroups.length === 0) {
      return { completedGroups: filteredGroups, streamingGroup: null };
    }
    // 检查最后一个 group 是否包含流式消息
    const lastGroup = filteredGroups[filteredGroups.length - 1];
    if (lastGroup.type === "agent_turn" && lastGroup.messages.some(m => m.id === streamingMessageId)) {
      return {
        completedGroups: filteredGroups.slice(0, -1),
        streamingGroup: lastGroup,
      };
    }
    return { completedGroups: filteredGroups, streamingGroup: null };
  }, [filteredGroups, streamingMessageId]);

  // 轮次锚点：只有发起执行的用户消息（起轮消息）是锚点；引导消息（执行中
  // 追加、或接续失败轮次的消息）不是。右侧刻度条、上下跳转与完成后的定位
  // 都以锚点为准（规则见 turnAnchorIds，与后端目录一致）。
  const turnAnchors = useMemo(() => turnAnchorIds(messages), [messages]);

  // 起轮消息分组的索引列表，用于"滚动到上一条/下一条用户提问"
  const userGroupIndices = useMemo(() => {
    const indices: number[] = [];
    completedGroups.forEach((g, i) => {
      if (g.type === 'user' && g.messages[0] && turnAnchors.has(g.messages[0].id)) indices.push(i);
    });
    return indices;
  }, [completedGroups, turnAnchors]);

  // 每轮 agent_turn 的终态（总时长 + 最终状态）：同一次执行（起轮消息及其
  // 引导消息、失败后接续的消息）共用一个结果——状态取链上最后一个带状态的
  // 用户消息，时长累加链上各段（历史数据里失败轮次与其接续分别记录了时长），
  // 最终答复取最后写入的一条。回复底部与轮次末尾状态行据此展示。
  const turnResultByGroupKey = useMemo(() => {
    const chainOfGroup: number[] = [];
    const chains: TurnResult[] = [];
    let chain = -1;
    for (const group of filteredGroups) {
      if (group.type === 'user') {
        const msg = group.messages[0];
        const result = msg ? turnResultOf(msg) : undefined;
        if (msg && turnAnchors.has(msg.id)) {
          chains.push({ ...(result ?? {}) });
          chain = chains.length - 1;
        } else if (result && chain >= 0) {
          const current = chains[chain];
          chains[chain] = {
            status: result.status ?? current.status,
            elapsedMs: result.elapsedMs != null
              ? (current.elapsedMs ?? 0) + result.elapsedMs
              : current.elapsedMs,
            finalReplyId: result.finalReplyId ?? current.finalReplyId,
          };
        } else if (result) {
          chains.push({ ...result });
          chain = chains.length - 1;
        }
      }
      chainOfGroup.push(chain);
    }
    const map = new Map<string, TurnResult>();
    filteredGroups.forEach((group, index) => {
      if (group.type !== 'agent_turn') return;
      const chainIndex = chainOfGroup[index];
      map.set(group.key, chainIndex >= 0 ? chains[chainIndex] : {});
    });
    return map;
  }, [filteredGroups, turnAnchors]);

  // 当前执行链的起始组下标：引导消息注入不结束轮次，执行中发送的引导
  // 消息与先前过程同属一次执行。执行期间该链上的 agent_turn 全部保持
  // 活跃（过程展开），执行整体结束（runStatus 回 idle）后统一收缩，
  // 而不是引导消息一出现就收缩前序过程。
  const liveRunStart = useMemo(
    () => (isThinking ? liveRunStartIndex(completedGroups) : completedGroups.length),
    [isThinking, completedGroups],
  );

  // 流式轮的终态：与其所属执行链共用（见 turnResultByGroupKey）。
  const streamingTurnResult = useMemo(
    () => (streamingGroup ? turnResultByGroupKey.get(streamingGroup.key) : undefined),
    [streamingGroup, turnResultByGroupKey],
  );

  // 最新一条可继续轮次：只有最后一条执行链以 failed / cancelled 收尾的
  // 轮次提供「继续本轮」；会话执行中不可执行。历史轮次不提供该入口。
  const resumableGroupKey = useMemo(
    () => resumableTurnGroupKey(filteredGroups, turnResultByGroupKey, isThinking),
    [filteredGroups, turnResultByGroupKey, isThinking],
  );

  // 「继续本轮」：显式接续原轮次（不追加用户消息）；后端未受理时回显原因。
  const handleContinueTurn = useCallback(async () => {
    const result = await useStore.getState().continueFailedTurn();
    if (!result.ok) {
      toast?.showError('无法继续本轮', result.error);
    }
  }, [toast]);

  // 「补充说明后继续」：只把焦点交回输入框，沿用现有发送消息路径补充说明。
  const handleSupplementTurn = useCallback(() => {
    window.dispatchEvent(new Event('tiangong:focus-message-input'));
  }, []);

  // 计算 compact 边界
  const nonEditableIds = useMemo(() => {
    const ids = new Set<string>();
    for (const msg of messages) {
      if (isCompact(msg)) {
        ids.add(msg.id);
        break;
      }
    }
    if (ids.size > 0) {
      const compactId = [...ids][0];
      for (const msg of messages) {
        ids.add(msg.id);
        if (msg.id === compactId) break;
      }
    }
    return ids;
  }, [messages]);

  // 虚拟化
  const completedGroupsRef = useRef(completedGroups);
  completedGroupsRef.current = completedGroups;
  // 以分组 key 标识条目：分段加载前插历史后，已测量的高度仍跟随原分组。
  // agent_turn 的活跃（过程展开）与完成（过程收缩）两态高度相差悬殊，按态分开
  // 缓存：轮次完成后以新 key 重新进入列表，首次挂载即按 DOM 实际尺寸测量，
  // 不会沿用执行阶段展开态的旧尺寸把总高撑大、把视口定位到内容之外的空白区。
  const getGroupKey = useCallback(
    (index: number) => {
      const group = completedGroups[index];
      if (!group) return index;
      if (group.type !== 'agent_turn') return group.key;
      return isThinking && index >= liveRunStart ? `${group.key}:active` : `${group.key}:done`;
    },
    [completedGroups, isThinking, liveRunStart],
  );
  const virtualizer = useVirtualizer({
    count: completedGroups.length,
    getItemKey: getGroupKey,
    getScrollElement: () => viewportRef.current,
    estimateSize: (index) => {
      const group = completedGroups[index];
      if (group.type === "user") {
        const msg = group.messages[0];
        const hasMedia = hasMediaBlocks(msg);
        const scheduledTask = parseScheduledTaskMessage(textContent(msg));
        const webhook = parseWebhookMessage(textContent(msg));
        const structured = scheduledTask ?? webhook;
        if (structured) {
          const textLength = structured.name.length
            + structured.description.length
            + structured.payload.length;
          const explicitLines = structured.payload.split(/\r?\n/).length;
          const contentHeight = Math.min(
            Math.max(explicitLines, Math.ceil(textLength / 48)) * 20,
            360,
          );
          return 140 + contentHeight + (hasMedia ? 220 : 0);
        }
        return hasMedia ? 300 : 80;
      }
      // agent_turn: 根据消息数量、工具调用和内容长度启发式估算
      const msgCount = group.messages.length;
      const hasTools = group.messages.some(m =>
        messageKind(m) === "system" && (textContent(m).includes("tool_name:") || textContent(m).includes("exit_code"))
      );
      const totalTextLen = group.messages.reduce((sum, m) => sum + textContent(m).length, 0);
      const textBonus = Math.min(Math.floor(totalTextLen / 200) * 30, 400);
      return (hasTools ? 200 + msgCount * 30 : 100 + msgCount * 40) + textBonus;
    },
    overscan: 5,
  });
  // 尺寸变化的滚动补偿改按 DOM 实际位置判定（判定说明见 shouldCompensateItemResize）：
  // 轮次结束时流式组带着旧缓存尺寸/估算尺寸并回列表并收缩过程，库的默认判定
  // 会把跨越视口的末组当成"在视口之上"补偿滚动，把消息拉出视口。
  const streamingGroupRef = useRef(streamingGroup);
  streamingGroupRef.current = streamingGroup;
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    const viewport = viewportRef.current;
    const el = instance.elementsCache.get(item.key);
    const domTop = viewport && el && el.isConnected
      ? el.getBoundingClientRect().top - viewport.getBoundingClientRect().top
      : null;
    return shouldCompensateItemResize({
      isLast: item.index === instance.options.count - 1 && !streamingGroupRef.current,
      isFirstMeasure: !instance.itemSizeCache.has(item.key),
      domTop,
      prevSize: instance.itemSizeCache.get(item.key) ?? item.size,
      itemStart: item.start,
      scrollOffset: (instance.scrollOffset ?? 0) + instance.scrollAdjustments,
      scrollingBackward: instance.scrollDirection === 'backward',
    });
  };

  // 监听滚动位置，维护 isAtBottom 状态与当前会话的阅读位置锚点。
  // 置于 virtualizer 声明之后（handleScroll 需要按像素偏移取顶部组索引）
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const handleScroll = () => {
      const threshold = 80;
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      const next = distance < threshold;
      if (next !== isAtBottomRef.current) {
        isAtBottomRef.current = next;
      }
      // 滚动瞬间记录锚点，保证切走会话时的位置始终是最新的
      // （新对话态 activeSessionId 为空，无会话内容可记）
      const topItem = virtualizer.getVirtualItemForOffset(el.scrollTop);
      const topKey = topItem ? completedGroupsRef.current[topItem.index]?.key : undefined;
      topAnchorRef.current = topItem && topKey
        ? { key: topKey, offset: el.scrollTop - topItem.start }
        : null;
      if (activeSessionId && topKey) {
        sessionScrollAnchors.set(activeSessionId, { key: topKey, atBottom: next });
      }
      // 接近顶部且还有未加载的更早历史：向前加载一段。
      if (el.scrollTop < 400) {
        const store = useStore.getState();
        if (store.activeSessionId === activeSessionId && store.historyStart > 0 && !store.loadingOlderMessages) {
          void store.loadOlderMessages();
        }
      }
    };
    el.addEventListener('scroll', handleScroll, { passive: true });
    return () => el.removeEventListener('scroll', handleScroll);
  }, [activeSessionId, virtualizer]);

  // 搜索导航：通过 store subscription 监听 searchQuery 和 currentMatchIndex 变化
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const filteredGroupsRef = useRef(filteredGroups);
  filteredGroupsRef.current = filteredGroups;
  useEffect(() => {
    if (!searchActive) return;
    let prevIndex = useSearchStore.getState().currentMatchIndex;
    let prevQuery = useSearchStore.getState().searchQuery;
    let prevScope = useSearchStore.getState().searchScope;
    const scrollToMatch = (query: string, index: number, scope: string) => {
      if (!query) return;
      const groups = filteredGroupsRef.current;
      const cs = useSearchStore.getState().caseSensitive;
      const matches = findSearchMatches(messagesRef.current, query, groups, scope as 'messages' | 'withThinking' | 'all', cs);
      if (matches.length === 0 || index >= matches.length) return;
      const match = matches[index];
      const targetIndex = groups.findIndex(g =>
        g.messages.some(m => m.id === match.messageId),
      );
      if (targetIndex >= 0) {
        virtualizer.scrollToIndex(targetIndex, { behavior: 'smooth', align: 'center' });
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            const el = document.querySelector('.search-highlight-current');
            if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
          });
        });
      }
    };
    const unsub = useSearchStore.subscribe((s) => {
      const queryChanged = s.searchQuery !== prevQuery;
      const indexChanged = s.currentMatchIndex !== prevIndex;
      const scopeChanged = s.searchScope !== prevScope;
      if (!queryChanged && !indexChanged && !scopeChanged) return;
      prevIndex = s.currentMatchIndex;
      prevQuery = s.searchQuery;
      prevScope = s.searchScope;
      scrollToMatch(s.searchQuery, s.currentMatchIndex, s.searchScope);
    });
    // 首次激活时也滚动到第一个匹配
    const { searchQuery, currentMatchIndex, searchScope } = useSearchStore.getState();
    scrollToMatch(searchQuery, currentMatchIndex, searchScope);
    return unsub;
  }, [searchActive, virtualizer]);

  // 新消息到达时滚动到底部
  const lastMessageId = messages[messages.length - 1]?.id;
  useEffect(() => {
    let cancelled = false;
    const sessionSwitched = prevActiveSessionRef.current !== undefined
      && activeSessionId !== prevActiveSessionRef.current;
    if (sessionSwitched && activeSessionId) {
      // 切换会话：重置流式与消息数基准（避免旧会话残留的流式状态被
      // 误判为"回复完成"、跨会话长度比较误触发跟随）。定位策略：
      // 目标会话正在执行则强制贴底（见下），否则由阅读位置锚点接管，
      // 本次不走通用滚动判定
      prevStreamingIdRef.current = null;
      prevRunStatusRef.current = 'idle';
      prevMessagesLengthRef.current = messages.length;
      prevLastMessageIdRef.current = messages[messages.length - 1]?.id;
      // 切到正在执行的会话：贴底状态立即置位（同步，防止定位帧被后续
      // 流式事件作废后丢失跟随），定位帧强制拉到底部看实时输出
      const targetSessionRunning = runStatus !== 'idle';
      if (targetSessionRunning) isAtBottomRef.current = true;
      requestAnimationFrame(() => {
        if (cancelled) return;
        const lastIndex = completedGroups.length - 1;
        const anchor = sessionScrollAnchors.get(activeSessionId);
        const anchorIndex = anchor
          ? completedGroupsRef.current.findIndex((group) => group.key === anchor.key)
          : -1;
        if (targetSessionRunning) {
          if (streamingGroup && scrollRef.current) {
            scrollRef.current.scrollIntoView({ behavior: 'auto', block: 'end' });
          } else if (lastIndex >= 0) {
            virtualizer.scrollToIndex(lastIndex, { behavior: 'auto', align: 'end' });
          }
        } else if (anchor && anchorIndex >= 0) {
          // 有记录则恢复到离开时的阅读位置（贴底的回到底部保持跟随）；
          // 首次进入（或记录越界，如消息被删除/压缩）定位到底部看最新内容
          if (anchor.atBottom) {
            isAtBottomRef.current = true;
            if (streamingGroup && scrollRef.current) {
              scrollRef.current.scrollIntoView({ behavior: 'auto', block: 'end' });
            } else if (lastIndex >= 0) {
              virtualizer.scrollToIndex(lastIndex, { behavior: 'auto', align: 'end' });
            }
          } else {
            virtualizer.scrollToIndex(anchorIndex, { behavior: 'auto', align: 'start' });
          }
        } else if (streamingGroup && scrollRef.current) {
          scrollRef.current.scrollIntoView({ behavior: 'auto', block: 'end' });
        } else if (lastIndex >= 0) {
          virtualizer.scrollToIndex(lastIndex, { behavior: 'auto', align: 'end' });
        }
      });
      prevStreamingIdRef.current = streamingMessageId;
      prevRunStatusRef.current = runStatus;
      prevActiveSessionRef.current = activeSessionId;
      return () => { cancelled = true; };
    }

    const lastMsg = messages[messages.length - 1];
    // 以末条消息变化判定新消息：分段加载在头部前插历史时长度也会增长，不算新消息。
    const newMessageArrived = messages.length > prevMessagesLengthRef.current
      && lastMsg?.id !== prevLastMessageIdRef.current;
    const streamingIdChanged = streamingMessageId !== prevStreamingIdRef.current;
    const isUserSelfSent = newMessageArrived && !!lastMsg && messageKind(lastMsg) === 'user';
    // 回复完成（流式 id 清空且运行态归位 idle，含出错/取消中止）：不再
    // 强制拉底，保留用户当前阅读位置。工具执行阶段流式 id 同样会暂时
    // 清空，但运行态仍为 executing，不受此判定影响，跟随照常
    const streamingFinished =
      prevStreamingIdRef.current !== null
      && streamingMessageId === null
      && prevRunStatusRef.current !== 'idle'
      && runStatus === 'idle';
    // 用户发起对话（发送或编辑重发）时重新进入自动跟随模式；
    // 用户翻动页面离开底部后跟随自动关闭，拉回最底部时由滚动事件重新开启
    if (isUserSelfSent) {
      isAtBottomRef.current = true;
    }
    // 用户离开底部时，新消息/流式 id 变化不强制拉回；用户主动发送始终
    // 跟随；回复完成时保持当前位置不动
    const shouldScroll =
      isUserSelfSent
      || (!streamingFinished && (newMessageArrived || streamingIdChanged) && isAtBottomRef.current);

    if (shouldScroll) {
      if (completedGroups.length > 0 && !streamingGroup) {
        // 滚动到虚拟列表最后一项
        const scrollToLast = () => virtualizer.scrollToIndex(completedGroups.length - 1, {
          behavior: "auto",
          align: "end",
        });
        requestAnimationFrame(() => {
          // 帧执行前重跑的 effect 已作废本次定位（如回复在排队期间完成），
          // 回复完成后不再拉底
          if (cancelled) return;
          // 跟随滚动用瞬时定位：平滑动画期间内容持续增长会让滚动事件
          // 误判"离开底部"而中断跟随
          scrollToLast();
          // 挂载即有批量消息的场景（如中枢模式进入）：虚拟化首帧测量可能
          // 晚于本帧，补一帧幂等定位兜底
          requestAnimationFrame(() => {
            if (!cancelled) scrollToLast();
          });
        });
      } else if (streamingGroup) {
        requestAnimationFrame(() => {
          if (cancelled) return;
          scrollRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
          requestAnimationFrame(() => {
            if (!cancelled) scrollRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
          });
        });
      }
    }

    prevMessagesLengthRef.current = messages.length;
    prevLastMessageIdRef.current = lastMsg?.id;
    prevStreamingIdRef.current = streamingMessageId;
    prevRunStatusRef.current = runStatus;
    prevActiveSessionRef.current = activeSessionId;
    return () => {
      cancelled = true;
    };
  }, [messages.length, lastMessageId, streamingMessageId, completedGroups.length, streamingGroup, runStatus, activeSessionId]);

  // 执行完成后的定位：以本次执行发起的用户消息为锚点。
  // 执行链内的轮次在运行态回 idle 时一次性收缩过程（含引导消息前的轮次），
  // 总高在数帧内大幅缩短；若在收缩、测量尚未稳定时就定位（或任由库按旧
  // 尺寸补偿），视口会落到内容之外的空白区。锚点用户消息位于全部收缩
  // 内容之上，位置不受收缩影响，因此：
  // 1. 执行期间持续记录锚点相对视口的偏移与是否贴底（收缩前的状态）；
  // 2. 完成后先等收缩完成、条目尺寸稳定（按 DOM 实际尺寸校正缓存）；
  // 3. 再按锚点定位：原先贴底（自动跟随中）或锚点原在视口之上（正在阅读本次
  //    执行的内容）→ 锚点对齐视口顶部，从本次提问开始阅读执行汇报；锚点原
  //    在视口内 → 保持原偏移。
  // 定位后的剩余时间仍检查空白视口作为兜底（见 blankViewportRecovery）。
  const liveRunAnchorKeyRef = useRef<string | null>(null);
  const runAnchorRef = useRef<{ sessionId: string | null; key: string; offset: number; atBottom: boolean } | null>(null);
  if (isThinking) {
    // 锚点是本次执行的起轮消息：执行链起点及其之前最近的起轮消息（接续
    // 失败轮次的历史数据里，链起点可能是接续消息）；执行链尚未建立（状态
    // 字段尚未下发）时取最后一条起轮消息。
    let anchorGroup: number | undefined;
    for (const index of userGroupIndices) {
      if (index <= liveRunStart) anchorGroup = index;
      else break;
    }
    const key = anchorGroup !== undefined ? completedGroups[anchorGroup]?.key : undefined;
    if (key) liveRunAnchorKeyRef.current = key;
  }
  const captureRunAnchor = useCallback(() => {
    const el = viewportRef.current;
    const key = liveRunAnchorKeyRef.current;
    if (!el || !key) return;
    const index = completedGroupsRef.current.findIndex((group) => group.key === key);
    const start = index >= 0 ? virtualizer.measurementsCache[index]?.start : undefined;
    if (start === undefined) return;
    runAnchorRef.current = {
      sessionId: activeSessionId,
      key,
      offset: start - el.scrollTop,
      atBottom: isAtBottomRef.current,
    };
  }, [virtualizer, activeSessionId]);
  // 执行期间每次提交后记录（收缩发生在运行态回 idle 的那次提交，届时不再记录）
  useLayoutEffect(() => {
    if (isThinking) captureRunAnchor();
  });
  // 执行期间滚动时同步记录，保证完成瞬间的锚点是最新的
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || !isThinking) return;
    // 收缩引起的滚动事件可能在清理前到达，此时运行态已回 idle，不再记录
    const onScroll = () => {
      if (useStore.getState().runStatus !== 'idle') captureRunAnchor();
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [isThinking, captureRunAnchor]);

  const prevIdleRef = useRef(runStatus === 'idle');
  useLayoutEffect(() => {
    const becameIdle = runStatus === 'idle' && !prevIdleRef.current;
    prevIdleRef.current = runStatus === 'idle';
    if (!becameIdle) return;
    // 切换会话导致的运行态变化不属于本会话的执行完成，锚点作废
    const anchor = runAnchorRef.current?.sessionId === activeSessionId ? runAnchorRef.current : null;
    runAnchorRef.current = null;
    liveRunAnchorKeyRef.current = null;
    const el = viewportRef.current;
    if (!el) return;
    let rafId = 0;
    let timer = 0;
    let positioned = false;
    let lastSignature = '';
    let stableFrames = 0;
    const startedAt = performance.now();
    const settleDeadline = startedAt + 800;
    const deadline = startedAt + 1500;
    // 用户在稳定前主动滚动：交还控制权，不再定位，仅保留空白兜底
    const onUserScroll = () => { positioned = true; };
    el.addEventListener('wheel', onUserScroll, { passive: true });
    el.addEventListener('touchstart', onUserScroll, { passive: true });
    el.addEventListener('keydown', onUserScroll);
    // 以 DOM 实际尺寸校正已渲染条目的缓存（收缩后的尺寸），避免沿用旧尺寸撑大总高
    const syncRenderedSizes = () => {
      el.querySelectorAll<HTMLElement>('[data-index]').forEach((node) => {
        const index = Number(node.dataset.index);
        if (Number.isNaN(index)) return;
        virtualizer.resizeItem(index, Math.round(node.getBoundingClientRect().height));
      });
    };
    const positionByAnchor = () => {
      positioned = true;
      if (!anchor) return;
      const index = completedGroupsRef.current.findIndex((group) => group.key === anchor.key);
      const start = index >= 0 ? virtualizer.measurementsCache[index]?.start : undefined;
      if (start === undefined) {
        // 锚点已不在列表（被删除/压缩）：自动跟随中退回底部
        if (anchor.atBottom) el.scrollTop = el.scrollHeight;
        return;
      }
      if (anchor.atBottom || anchor.offset < 0) {
        // 定位到本次提问后离开底部，不再自动跟随（拉回底部时由滚动事件重新开启）
        isAtBottomRef.current = false;
        virtualizer.scrollToIndex(index, { align: 'start', behavior: 'auto' });
      } else {
        el.scrollTop = start - anchor.offset;
      }
    };
    const check = () => {
      syncRenderedSizes();
      const viewportRect = el.getBoundingClientRect();
      const items = Array.from(el.querySelectorAll<HTMLElement>('[data-index]')).map((node) => {
        const rect = node.getBoundingClientRect();
        return {
          index: Number(node.dataset.index),
          top: rect.top - viewportRect.top,
          bottom: rect.bottom - viewportRect.top,
        };
      });
      const recovery = blankViewportRecovery(
        { top: 0, bottom: el.clientHeight },
        items,
        completedGroupsRef.current.length,
        el.scrollTop > 0,
      );
      if (recovery.kind === 'end') {
        el.scrollTop = el.scrollHeight;
      } else if (recovery.kind === 'index') {
        virtualizer.scrollToIndex(recovery.index, { align: 'start', behavior: 'auto' });
      }
    };
    const loop = () => {
      if (!positioned) {
        // 先等收缩完成：总高与滚动高度连续两帧不变才定位
        syncRenderedSizes();
        const signature = `${virtualizer.getTotalSize()}:${el.scrollHeight}`;
        stableFrames = signature === lastSignature ? stableFrames + 1 : 0;
        lastSignature = signature;
        if (stableFrames >= 2 || performance.now() >= settleDeadline) positionByAnchor();
      } else {
        check();
      }
      if (performance.now() < deadline) rafId = requestAnimationFrame(loop);
    };
    rafId = requestAnimationFrame(loop);
    // 窗口在后台时 rAF 暂停；以定时器兜底完成定位与空白检查
    timer = window.setTimeout(() => {
      if (!positioned) {
        syncRenderedSizes();
        positionByAnchor();
      }
      check();
    }, 1200);
    return () => {
      cancelAnimationFrame(rafId);
      window.clearTimeout(timer);
      el.removeEventListener('wheel', onUserScroll);
      el.removeEventListener('touchstart', onUserScroll);
      el.removeEventListener('keydown', onUserScroll);
    };
  }, [runStatus, activeSessionId, virtualizer]);

  // 头部前插更早历史后保持阅读位置：原视口顶部分组仍停在原来的位置。
  const prevFirstGroupKeyRef = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const prevFirstKey = prevFirstGroupKeyRef.current;
    prevFirstGroupKeyRef.current = completedGroups[0]?.key;
    if (!prevFirstKey || prevFirstKey === completedGroups[0]?.key) return;
    // 原首组仍在且不在开头 → 本次是前插
    const shiftedIndex = completedGroups.findIndex((group) => group.key === prevFirstKey);
    if (shiftedIndex <= 0) return;
    const el = viewportRef.current;
    const anchor = topAnchorRef.current;
    if (!el || !anchor || isAtBottomRef.current) return;
    const anchorIndex = completedGroups.findIndex((group) => group.key === anchor.key);
    const start = anchorIndex >= 0 ? virtualizer.measurementsCache[anchorIndex]?.start : undefined;
    if (start === undefined) return;
    el.scrollTop = start + anchor.offset;
  }, [completedGroups, virtualizer]);

  // 打开会话内搜索：先自动加载全部历史，保证能搜到更早的内容。
  useEffect(() => {
    if (searchActive) void useStore.getState().loadAllMessages();
  }, [searchActive, activeSessionId]);

  // 流式输出时自动滚动
  useEffect(() => {
    if (!streamingMessageId) return;
    const el = scrollRef.current;
    if (!el) return;

    let ticking = false;
    let disposed = false;
    const observer = new MutationObserver(() => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        ticking = false;
        // 帧执行时流式可能已结束（回复完成先于本帧提交，观察器已断开），
        // 已排队的帧不再执行，避免完成后被拉底
        if (disposed || !isAtBottomRef.current) return;
        // 瞬时贴底：流式内容增长期间保持视口贴底，滚动事件判定不受
        // 平滑动画与内容增长的竞态影响；用户翻离底部后自动停止跟随
        el.scrollIntoView({ behavior: "auto", block: "end" });
      });
    });
    observer.observe(el.parentElement!, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => {
      disposed = true;
      observer.disconnect();
    };
  }, [streamingMessageId]);

  // 滚动到底部：瞬时贴底并重新进入跟随模式。平滑动画期间内容增长
  // 会让落点偏离底部导致跟随开不上来
  const scrollToBottom = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'auto' });
    isAtBottomRef.current = true;
  }, []);

  // 滚动到指定 group 并对齐到视口顶部：两阶段定位避免虚拟列表估算高度导致的偏差
  const scrollToUserGroupTop = useCallback((targetIndex: number) => {
    virtualizer.scrollToIndex(targetIndex, { align: 'start' });
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const el = viewportRef.current?.querySelector(`[data-index="${targetIndex}"]`);
        if (el) {
          el.scrollIntoView({ block: 'start', behavior: 'smooth' });
        }
      });
    });
    isAtBottomRef.current = false;
  }, [virtualizer]);

  // 根据参考 index 找到当前"游标"在 userGroupIndices 中的位置
  // 返回 userGroupIndices 中 <= refIndex 的最大位置；都没有则返回 -1
  const findUserCursorPos = useCallback((refIndex: number): number => {
    let pos = -1;
    for (let i = 0; i < userGroupIndices.length; i++) {
      if (userGroupIndices[i] <= refIndex) pos = i;
      else break;
    }
    return pos;
  }, [userGroupIndices]);

  // 获取当前激活的用户提问序号（视口顶部对齐到的那一条）
  // 与轨道点的 activeUserPos 同源，作为上下切换的统一基准
  const getActiveUserPos = useCallback((): number => {
    const item = virtualizer.getVirtualItemForOffset(virtualizer.scrollOffset ?? 0);
    if (!item) return -1;
    return findUserCursorPos(item.index);
  }, [virtualizer, findUserCursorPos]);

  // 检查指定 group 是否在视口内可见（顶部落在视口范围内）
  const isGroupInView = useCallback((groupIndex: number): boolean => {
    const viewport = viewportRef.current;
    if (!viewport) return false;
    const el = viewport.querySelector(`[data-index="${groupIndex}"]`);
    if (!el) return false;
    const viewportRect = viewport.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    return elRect.top >= viewportRect.top && elRect.top < viewportRect.bottom;
  }, []);

  // 编辑相关回调
  const handleStartEdit = useCallback((messageId: string, text: string) => {
    if (runStatus !== "idle" || !activeSessionId) return;
    const msg = messages.find(m => m.id === messageId);
    if (msg && (parseScheduledTaskMessage(textContent(msg)) || parseWebhookMessage(textContent(msg)))) return;
    setEditingMessageId(messageId);
    setEditingSessionId(activeSessionId);
    setEditingContent(text);
    editingRevisionRef.current = 0;
    editingGenerationRef.current += 1;
    if (msg) {
      editingBaseContentRef.current = msg.content.map((block) => structuredClone(block));
      const mediaAttachments = attachmentsFromContentBlocks(
        Array.isArray(msg.content) ? msg.content : [],
      );
      setEditingAttachments(mediaAttachments);
    } else {
      editingBaseContentRef.current = [];
      setEditingAttachments([]);
    }
  }, [activeSessionId, runStatus, messages]);

  const handleConfirmEdit = useCallback(async () => {
    if (!editingSessionId || !editingMessageId || !editingContent.trim()) return;
    const targetSessionId = editingSessionId;
    const messageId = editingMessageId;
    const content = editingContent.trim();
    const attachments = editingAttachments.map((attachment) => ({ ...attachment }));
    const revision = editingRevisionRef.current;
    // editingBaseContentRef 在进入编辑时已深拷贝脱离原消息；invoke 参数序列化是同步的，
    // 且 ref 在 await 完成后才会被清空，故无需再次深拷贝（避免对含图消息复制 base64）。
    const baseContent = [...editingBaseContentRef.current];
    const generation = editingGenerationRef.current;
    const succeeded = await editAndResend(
      targetSessionId,
      messageId,
      content,
      attachments,
      revision,
      baseContent,
    );
    if (
      !succeeded
      || editingGenerationRef.current !== generation
      || editingRevisionRef.current !== revision
    ) return;
    setEditingMessageId(null);
    setEditingSessionId(null);
    setEditingContent("");
    setEditingAttachments([]);
    editingRevisionRef.current = 0;
    editingBaseContentRef.current = [];
  }, [
    editingSessionId,
    editingMessageId,
    editingContent,
    editingAttachments,
    editAndResend,
  ]);

  const handleCancelEdit = useCallback(() => {
    editingGenerationRef.current += 1;
    editingRevisionRef.current = 0;
    editingBaseContentRef.current = [];
    setEditingMessageId(null);
    setEditingSessionId(null);
    setEditingContent("");
    setEditingAttachments([]);
  }, []);

  const handleSetEditingContent = useCallback((content: string) => {
    setEditingContent(content);
    editingRevisionRef.current += 1;
  }, []);

  const handleSetEditingAttachments = useCallback((update: React.SetStateAction<Attachment[]>) => {
    setEditingAttachments((current) => (
      typeof update === 'function' ? update(current) : update
    ));
    editingRevisionRef.current += 1;
  }, []);

  const handleAttachFilesForEdit = useCallback(async () => {
    // 远程模式：从手机选择文件，以 data URL 上传。
    if (isRemoteHost()) {
      const input = document.createElement('input');
      input.type = 'file';
      input.multiple = true;
      input.onchange = async () => {
        const files = Array.from(input.files ?? []);
        try {
          const uploaded = await Promise.all(files.map(async (file) => {
            const mimeType = file.type || 'application/octet-stream';
            if (estimatedBase64Size(file.size) > 50 * 1024 * 1024) {
              throw new Error(`附件"${file.name}"超过 50MB，已停止添加。`);
            }
            return {
              kind: attachmentKindFromMime(mimeType),
              source: await fileToDataUrl(file),
              original_name: file.name,
              mime_type: mimeType,
            };
          }));
          handleSetEditingAttachments(prev => [...prev, ...uploaded]);
        } catch (err) {
          alert(err instanceof Error ? err.message : '读取附件失败');
        }
      };
      input.click();
      return;
    }
    try {
      const selected = await open({
        multiple: true,
        directory: false,
        title: '选择图片或文件',
        filters: [
          {
            name: '图片、音视频和文件',
            extensions: [
              'png', 'jpg', 'jpeg', 'webp', 'gif', 'svg',
              'mp3', 'wav', 'm4a', 'ogg', 'flac',
              'mp4', 'mov', 'webm', 'mkv',
              'pdf', 'docx', 'xlsx', 'pptx', 'txt', 'md', 'json', 'csv',
            ],
          },
        ],
      });
      const paths = Array.isArray(selected) ? selected : selected ? [selected] : [];
      if (paths.length === 0) return;
      const newAttachments = paths.map(attachmentFromPath);
      handleSetEditingAttachments(prev => {
        const next = [...prev];
        for (const item of newAttachments) {
          if (!next.some(existing => existing.source === item.source)) {
            next.push(item);
          }
        }
        return next;
      });
    } catch (e) {
      console.error('选择附件失败:', e);
    }
  }, [handleSetEditingAttachments]);

  const handleEditPaste = useCallback(async (e: React.ClipboardEvent<HTMLDivElement>) => {
    const files = Array.from(e.clipboardData.files);
    if (files.length === 0) return;
    e.preventDefault();
    try {
      const pasted = await Promise.all(files.map(async (file, index) => {
        const mimeType = file.type || 'application/octet-stream';
        const title = file.name || (mimeType.startsWith('image/')
          ? `pasted-image-${Date.now()}-${index + 1}.${imageExtFromMime(mimeType)}`
          : `pasted-file-${Date.now()}-${index + 1}`);
        if (estimatedBase64Size(file.size) > 50 * 1024 * 1024) {
          throw new Error(`附件"${title}"超过 50MB，已停止添加。`);
        }
        return {
          kind: attachmentKindFromMime(mimeType),
          source: await fileToDataUrl(file),
          original_name: title,
          mime_type: mimeType,
        };
      }));
      handleSetEditingAttachments(prev => [...prev, ...pasted]);
    } catch (err) {
      console.error('读取粘贴图片失败:', err);
      alert(err instanceof Error ? err.message : '读取粘贴图片失败');
    }
  }, [handleSetEditingAttachments]);

  // 拦截 MdPreview 内的链接点击：左键在嵌入浏览器中打开，右键保留系统默认。
  // 只处理消息列表视口内的链接，设置页等其他区域的外链交由系统浏览器打开，
  // 否则内嵌浏览器（原生 webview）会覆盖在设置弹窗等界面之上。
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (e.button !== 0) return; // 仅拦截左键
      const anchor = (e.target as HTMLElement).closest('a[href]');
      if (!anchor) return;
      if (!viewportRef.current?.contains(anchor)) return;
      const href = anchor.getAttribute('href');
      if (!href || href.startsWith('#') || href.startsWith('javascript:')) return;
      e.preventDefault();
      // 通过自定义事件通知 MainApp 打开浏览器
      window.dispatchEvent(new CustomEvent('tiangong:open-browser', { detail: href }));
    };
    document.addEventListener('click', handler);
    return () => document.removeEventListener('click', handler);
  }, []);

  // ---- 会话导航 ----
  // 刻度条与回合跳转基于完整的用户提问目录（userOutline，加载会话时由后端给出），
  // 分段加载时未加载的回合同样有横条；跳转到未加载回合时先向前加载到该回合。
  const userCount = Math.max(userOutline?.length ?? 0, userGroupIndices.length);

  // ---- 用户消息边栏节点数据 ----
  // 每根横条严格对应一条用户消息。已加载的回合 groupIndex 指向分组下标，
  // 未加载的为 -1。
  const turnNodes = useMemo(() => {
    const loadedGroupById = new Map<string, number>();
    for (const groupIndex of userGroupIndices) {
      loadedGroupById.set(completedGroups[groupIndex].messages[0].id, groupIndex);
    }
    const describe = (qRaw: string) => {
      const scheduledTask = parseScheduledTaskMessage(qRaw);
      const webhook = parseWebhookMessage(qRaw);
      return (
        scheduledTask
          ? `定时：${scheduledTask.name || '未命名任务'}`
          : webhook
            ? `Webhook：${webhook.name || '未命名触发'}`
            : qRaw
      ).trim().slice(0, 160);
    };
    const fromGroup = (groupIndex: number) => {
      let answer = '';
      for (let j = groupIndex + 1; j < completedGroups.length; j++) {
        // 引导消息属于本轮，跳过继续找回复；遇到下一个起轮消息才停止
        if (completedGroups[j].type === 'user') {
          const first = completedGroups[j].messages[0];
          if (first && turnAnchors.has(first.id)) break;
          continue;
        }
        const text = completedGroups[j].messages.map(m => textContent(m)).join('\n').trim();
        if (text) { answer = text; break; }
      }
      return {
        id: completedGroups[groupIndex].messages[0].id,
        groupIndex,
        question: describe(textContent(completedGroups[groupIndex].messages[0])),
        answer: answer.slice(0, 360),
      };
    };
    // 目录覆盖了全部已加载回合时以目录为准；否则（目录缺失或落后）退回已加载分组。
    const outlineCoversLoaded = !!userOutline
      && userGroupIndices.every((groupIndex) =>
        userOutline.some((item) => item.id === completedGroups[groupIndex].messages[0].id));
    if (!outlineCoversLoaded || !userOutline) {
      return userGroupIndices.map((groupIndex, pos) => ({ pos, ...fromGroup(groupIndex) }));
    }
    return userOutline.map((item, pos) => {
      const groupIndex = loadedGroupById.get(item.id);
      if (groupIndex !== undefined) return { pos, ...fromGroup(groupIndex) };
      return { pos, id: item.id, groupIndex: -1, question: describe(item.question), answer: item.answer };
    });
  }, [userOutline, userGroupIndices, completedGroups, turnAnchors]);

  // 已加载的第一个回合在完整目录中的序号（未加载的更早回合数）。
  const firstLoadedTurnPos = useMemo(
    () => Math.max(0, turnNodes.findIndex((node) => node.groupIndex >= 0)),
    [turnNodes],
  );

  // 跳转到指定回合：未加载时先逐段向前加载，直到该回合进入已加载范围。
  const pendingTurnJumpRef = useRef<string | null>(null);
  const scrollToTurn = useCallback(async (node: { id: string; groupIndex: number }) => {
    if (node.groupIndex >= 0) {
      scrollToUserGroupTop(node.groupIndex);
      return;
    }
    pendingTurnJumpRef.current = node.id;
    const { loadOlderMessages } = useStore.getState();
    while (pendingTurnJumpRef.current === node.id) {
      if (useStore.getState().messages.some((message) => message.id === node.id)) break;
      if (!(await loadOlderMessages())) break;
    }
  }, [scrollToUserGroupTop]);

  // 目标回合加载完成并完成分组后执行定位。
  useEffect(() => {
    const targetId = pendingTurnJumpRef.current;
    if (!targetId) return;
    const node = turnNodes.find((item) => item.id === targetId);
    if (node && node.groupIndex >= 0) {
      pendingTurnJumpRef.current = null;
      scrollToUserGroupTop(node.groupIndex);
    }
  }, [turnNodes, scrollToUserGroupTop]);

  // 切换会话时放弃未完成的跳转。
  useEffect(() => {
    pendingTurnJumpRef.current = null;
  }, [activeSessionId]);

  // 正文当前可见位置对应的用户消息，用于边栏弱高亮（换算为完整目录中的序号）。
  const activeUserPos = (() => {
    if (userGroupIndices.length === 0) return -1;
    const item = virtualizer.getVirtualItemForOffset(virtualizer.scrollOffset ?? 0);
    if (!item) return -1;
    const loadedPos = findUserCursorPos(item.index);
    return loadedPos < 0 ? loadedPos : loadedPos + firstLoadedTurnPos;
  })();

  // 滚动到上一条用户提问：
  // 若当前游标对应的用户提问不在视口内（已被滚出顶部），先将其带入视口；
  // 已在视口内时才跳到上一条
  const scrollToPrevUserMessage = useCallback(() => {
    if (userGroupIndices.length === 0) return;
    const cursorPos = getActiveUserPos();
    if (cursorPos < 0) {
      scrollToUserGroupTop(userGroupIndices[0]);
      return;
    }
    // 当前游标提问不在视口内 → 先跳到本条
    const cursorGroupIndex = userGroupIndices[cursorPos];
    if (!isGroupInView(cursorGroupIndex)) {
      scrollToUserGroupTop(cursorGroupIndex);
      return;
    }
    // 已在视口内 → 跳到上一条；已是已加载的第一条且还有更早历史时，
    // 按完整目录跳到前一回合（自动向前加载）。
    if (cursorPos <= 0) {
      const prevNode = turnNodes[firstLoadedTurnPos - 1];
      if (prevNode) {
        void scrollToTurn(prevNode);
        return;
      }
    }
    const targetPos = cursorPos <= 0 ? 0 : cursorPos - 1;
    scrollToUserGroupTop(userGroupIndices[targetPos]);
  }, [userGroupIndices, getActiveUserPos, scrollToUserGroupTop, isGroupInView, turnNodes, firstLoadedTurnPos, scrollToTurn]);

  // 滚动到当前可见区域之下的最近一条用户提问
  const scrollToNextUserMessage = useCallback(() => {
    if (userGroupIndices.length === 0) return;
    const lastPos = userGroupIndices.length - 1;
    const cursorPos = getActiveUserPos();
    // 视口顶部在所有用户提问之前（cursorPos === -1）时跳到第一条
    // 已在最后一条时停在最后一条；否则向后一个
    const targetPos = cursorPos === -1 ? 0 : cursorPos >= lastPos ? lastPos : cursorPos + 1;
    scrollToUserGroupTop(userGroupIndices[targetPos]);
  }, [userGroupIndices, getActiveUserPos, scrollToUserGroupTop]);

  const railActiveNodeIdx = railHoverInfo?.markerIndex ?? -1;

  // 后台首击补发：系统首击只激活了窗口（未到达页面），按宿主下发的
  // 点击位置执行横条/预览卡跳转。置于 turnNodes 与跳转函数定义之后，
  // 依赖数组保持最新引用。
  useEffect(() => {
    const unlistenClick = listen<{ x: number; y: number }>('window:inactive_click', (event) => {
      const point = event.payload;
      const rect = navigationRef.current?.getBoundingClientRect();
      if (!point || !rect) return;
      const inNavZone =
        point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
      if (inNavZone) {
        rulerNavRef.current?.externalClick(point.y);
        return;
      }
      const hover = railHoverInfoRef.current;
      if (hover) {
        const cardHalf = 88;
        const cardTop =
          rect.top + Math.min(Math.max(hover.y, cardHalf), Math.max(cardHalf, hover.trackH - cardHalf)) - cardHalf;
        const inCardZone =
          point.x >= rect.right - 56 - 320 &&
          point.x <= rect.right - 56 &&
          point.y >= cardTop - 12 &&
          point.y <= cardTop + cardHalf * 2 + 12;
        const node = hover.markerIndex >= 0 ? turnNodes[hover.markerIndex] : undefined;
        if (inCardZone && node) {
          setRailHoverInfo(null);
          void scrollToTurn(node);
        }
      }
    });
    return () => {
      void unlistenClick.then((fn) => fn());
    };
  }, [turnNodes, scrollToTurn]);

  return (
    <div className="relative h-full">
    {/* 远程模式切换会话加载中：遮住旧会话内容并提示正在加载（桌面本地加载很快，不显示以免闪烁） */}
    {remoteHost && switchingSessionId && (
      <div
        className="absolute inset-0 z-40 flex items-center justify-center bg-background/70 backdrop-blur-[1px]"
        role="status"
        aria-live="polite"
      >
        <div className="flex items-center gap-2 rounded-full border border-border/60 bg-background px-4 py-2 text-sm text-muted-foreground shadow-sm">
          <Loader2 className="h-4 w-4 animate-spin" />
          正在从电脑加载对话…
        </div>
      </div>
    )}
    <ScrollArea className="h-full" viewportRef={viewportRef} viewportClassName="[scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      <div className="p-4">
        <div className="max-w-3xl mx-auto space-y-2">
          {messages.length === 0 && !isThinking && !suppressWelcome && !(remoteHost && switchingSessionId) ? (
            <div className="flex flex-col items-center justify-center h-full text-center py-20">
              <div className="w-16 h-16 rounded-full bg-primary flex items-center justify-center mb-4">
                <Cpu className="w-8 h-8 text-primary-foreground" />
              </div>
              <h2 className="text-xl font-medium text-foreground mb-2">
                欢迎使用天工
              </h2>
              <p
                className="text-muted-foreground text-sm"
                title={(sessionCwd || workspaceDir) || undefined}
              >
                我可以帮助您在{' '}
                <span className="text-foreground font-medium font-mono">
                  {shortDir(sessionCwd || workspaceDir) || '当前工作区'}
                </span>
                {' '}中完成各种任务
              </p>
            </div>
          ) : (
            <>
              {searchActive && <SearchBar />}

              {/* 分段加载：还有更早的历史时显示加载入口 */}
              {historyStart > 0 && (
                <div className="flex justify-center py-1">
                  <button
                    type="button"
                    disabled={loadingOlderMessages}
                    onClick={() => void useStore.getState().loadOlderMessages()}
                    className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground disabled:cursor-default disabled:hover:text-muted-foreground"
                  >
                    {loadingOlderMessages && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    {loadingOlderMessages ? '正在加载更早的对话…' : `加载更早的对话（还有 ${historyStart} 条消息）`}
                  </button>
                </div>
              )}

              {/* 虚拟化渲染已完成消息 */}
              <div
                style={{
                  height: virtualizer.getTotalSize(),
                  width: "100%",
                  position: "relative",
                }}
              >
                {virtualizer.getVirtualItems().map((virtualItem) => {
                  const group = completedGroups[virtualItem.index];
                  if (group.type === "user") {
                    return (
                      <div
                        key={virtualItem.key}
                        data-index={virtualItem.index}
                        ref={virtualizer.measureElement}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          transform: `translateY(${virtualItem.start}px)`,
                          scrollMarginTop: '0.5rem',
                        }}
                      >
                        <UserMessageGroup
                          group={group}
                          runStatus={runStatus}
                          nonEditableIds={nonEditableIds}
                          editingMessageId={editingMessageId}
                          editingContent={editingContent}
                          editingAttachments={editingAttachments}
                          editingTextareaRef={editingTextareaRef}
                          onStartEdit={handleStartEdit}
                          onConfirmEdit={handleConfirmEdit}
                          onCancelEdit={handleCancelEdit}
                          onSetEditingContent={handleSetEditingContent}
                          onSetEditingAttachments={handleSetEditingAttachments}
                          onAttachFiles={handleAttachFilesForEdit}
                          onEditPaste={handleEditPaste}
                        />
                      </div>
                    );
                  }

                  // agent_turn
                  // 当前执行链内的轮次视为同一活跃执行（含引导消息前的过程）：
                  // 执行期间过程保持展开，全部完成后统一收缩。
                  const isLiveTurn =
                    isThinking
                    && virtualItem.index >= liveRunStart;
                  return (
                    <div
                      key={virtualItem.key}
                      data-index={virtualItem.index}
                      ref={(el) => {
                        if (el) virtualizer.measureElement(el);
                      }}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        transform: `translateY(${virtualItem.start}px)`,
                      }}
                    >
                      <AgentTurn
                        key={`turn-virtual-${virtualItem.key}-${isLiveTurn ? 'active' : 'done'}`}
                        messages={group.messages}
                        streamingMessageId={null}
                        streamingContent=""
                        streamingReasoningContent=""
                        isActive={isLiveTurn}
                        turnElapsedMs={turnResultByGroupKey.get(group.key)?.elapsedMs}
                        turnStatus={turnResultByGroupKey.get(group.key)?.status}
                        finalReplyId={turnResultByGroupKey.get(group.key)?.finalReplyId}
                        canContinue={group.key === resumableGroupKey}
                        continuing={continuingTurnId != null}
                        onContinueTurn={resumableGroupKey ? () => { void handleContinueTurn(); } : undefined}
                        onSupplementTurn={handleSupplementTurn}
                      />
                    </div>
                  );
                })}
              </div>

              {/* 流式消息区域（始终渲染，不参与虚拟化） */}
              {streamingGroup && (
                <div className="mt-3">
                  <AgentTurn
                    key={`turn-streaming-${isThinking ? 'active' : 'done'}`}
                    messages={streamingGroup.messages}
                    streamingMessageId={streamingMessageId}
                    streamingContent={streamingContent}
                    streamingReasoningContent={streamingReasoningContent}
                    isActive={isThinking}
                    turnElapsedMs={streamingTurnResult?.elapsedMs}
                    turnStatus={streamingTurnResult?.status}
                    finalReplyId={streamingTurnResult?.finalReplyId}
                    canContinue={streamingGroup.key === resumableGroupKey}
                    continuing={continuingTurnId != null}
                    onContinueTurn={resumableGroupKey ? () => { void handleContinueTurn(); } : undefined}
                    onSupplementTurn={handleSupplementTurn}
                  />
                </div>
              )}

              {/* 无流式但有思考中 */}
              {!streamingGroup && isThinking && (
                isContextCompressing ||
                (!streamingMessageId && !streamingContent &&
                  !(messages.length > 0 && messageKind(messages[messages.length - 1]) === "assistant"))
              ) && (
                <div className="flex justify-start mt-3">
                  <div className="text-foreground">
                    <div className="flex items-center gap-2">
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span className="text-sm text-muted-foreground">
                        {runSummary || (
                          <>
                            {runStatus === "planning" && "正在制定计划..."}
                            {runStatus === "executing" && "正在执行任务..."}
                            {runStatus === "responding" && "正在生成回复..."}
                          </>
                        )}
                      </span>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}

          {/* 滚动锚点 */}
          <div ref={scrollRef} />
        </div>
      </div>
    </ScrollArea>

    {/* 右侧导航区：横条边栏与三个导航按钮共用鼠标移入显示逻辑。
        边栏始终为按钮组预留底部空间，避免最后几根横条被遮挡。 */}
    {userCount > 0 && (
    <div ref={navigationRef} className="group/navigation absolute inset-y-0 right-0 z-20 w-[54px]">
    <RulerScrollbar
      ref={rulerNavRef}
      markerCount={turnNodes.length}
      bottomInset={152}
      className={`transition-opacity duration-200 group-hover/navigation:opacity-100 group-focus-within/navigation:opacity-100${inactiveHover ? ' opacity-100' : ' opacity-0'}`}
      currentMarker={activeUserPos >= 0 ? activeUserPos : null}
      onSelect={(markerIndex) => {
        const node = turnNodes[markerIndex];
        if (node) void scrollToTurn(node);
      }}
      onHover={(info) => {
        if (railPreviewHideTimerRef.current) {
          window.clearTimeout(railPreviewHideTimerRef.current);
          railPreviewHideTimerRef.current = null;
        }
        if (info) {
          setRailHoverInfo(info);
        } else {
          // 延迟隐藏，给指针移入预览卡片留出桥接时间
          railPreviewHideTimerRef.current = window.setTimeout(() => {
            setRailHoverInfo(null);
            railPreviewHideTimerRef.current = null;
          }, 220);
        }
      }}
    />

    {/* 刻度尺 hover 弹出的问答预览小卡片 */}
    {railHoverInfo && railActiveNodeIdx >= 0 && (() => {
      const node = turnNodes[railActiveNodeIdx];
      // 以卡片估算半高做防溢出 clamp，贴边时不越出会话区
      const half = 88;
      const cardTop = Math.min(Math.max(railHoverInfo.y, half), Math.max(half, railHoverInfo.trackH - half));
      return (
        <div
          className="ruler-card-enter absolute z-30"
          style={{ right: 56, top: cardTop, transform: 'translateY(-50%)' }}
          onMouseEnter={() => {
            if (railPreviewHideTimerRef.current) {
              window.clearTimeout(railPreviewHideTimerRef.current);
              railPreviewHideTimerRef.current = null;
            }
          }}
          onMouseLeave={() => {
            if (railPreviewHideTimerRef.current) window.clearTimeout(railPreviewHideTimerRef.current);
            railPreviewHideTimerRef.current = window.setTimeout(() => {
              setRailHoverInfo(null);
              railPreviewHideTimerRef.current = null;
            }, 220);
          }}
        >
          <TurnPreviewCard
            question={node.question}
            answer={node.answer}
            onClick={() => {
              setRailHoverInfo(null);
              void scrollToTurn(node);
            }}
          />
        </div>
      );
    })()}

    {/* 右下角导航按钮组：与横条边栏一起在鼠标进入右侧导航区时显示。 */}
      <div className={`absolute inset-y-0 right-0 z-30 flex items-end pb-2 pr-1 transition-opacity duration-200 group-hover/navigation:opacity-100 group-focus-within/navigation:opacity-100${inactiveHover ? ' opacity-100 pointer-events-auto' : ' opacity-0 pointer-events-none'}`}>
        <div className={`flex flex-col items-center gap-2 rounded-lg bg-background/80 p-1 shadow-md backdrop-blur group-hover/navigation:pointer-events-auto group-focus-within/navigation:pointer-events-auto${inactiveHover ? ' pointer-events-auto' : ' pointer-events-none'}`}>
          <button
            type="button"
            onClick={scrollToPrevUserMessage}
            className="flex h-9 w-9 items-center justify-center rounded-full border border-border/60 bg-background/80 text-foreground transition-colors hover:bg-accent"
            title="滚动到上一条用户提问"
            aria-label="滚动到上一条用户提问"
          >
            <ArrowUp className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={scrollToNextUserMessage}
            className="flex h-9 w-9 items-center justify-center rounded-full border border-border/60 bg-background/80 text-foreground transition-colors hover:bg-accent"
            title="滚动到下一条用户提问"
            aria-label="滚动到下一条用户提问"
          >
            <ArrowDown className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={scrollToBottom}
            className="flex h-9 w-9 items-center justify-center rounded-full border border-border/60 bg-background/80 text-foreground transition-colors hover:bg-accent"
            title="滚动到底部"
            aria-label="滚动到底部"
          >
            <ArrowDownToLine className="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
    )}
    </div>
  );
}
