// Vitest 全局 setup（R7+）：jsdom 环境噪音消音。
// HTMLCanvasElement.getContext 在 jsdom 未实现（打印 Not implemented 并抛错）
if (typeof HTMLCanvasElement !== 'undefined') {
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => null,
  });
}
