// 仅供插件构建的文本消息视图使用。不导入普通会话的 store、工具、贡献槽或事件。
const passive = { agents: [], toolCallStartedAt: {}, toolCallFinished: {}, searchQuery: '', caseSensitive: false };
export const useStore = <T>(select: (state: typeof passive) => T) => select(passive);
export const useSearchStore = useStore;
export const useLiveSessionId = () => null;
export const useLiveTps = () => ({ tps: 0 });
export const MessagePluginHost = () => null;
export const MessageRenderHost = () => null;
export const ToolGroup = () => null;

// 此适配器只接受 Bot 构造的纯文本块，绝不解析本机路径。
export const textContent = (msg: {content: {text: string}[]}) => msg.content.map(block => block.text).join('');
export const hasMediaBlocks = () => false;
export const resolveAttachmentUrl = () => '';
