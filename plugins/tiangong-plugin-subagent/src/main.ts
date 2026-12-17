import { createApp } from 'vue';
import { getShadowHostRuntime } from '@tiangong/plugin-sdk';
import App from './App.vue';

// 繁星 Shadow 视图与旧容器降级路径共用同一入口：
// Shadow 下 #app 必须显式块级撑满锚点（外层尺寸由 Slot 决定），并随宿主上下文变化
// 同步可见性与会话归属；旧容器（iframe / 未附着繁星的兜底容器）保持原有的页面重置。
const shadowRuntime = getShadowHostRuntime();
const mountTarget = (shadowRuntime?.root ?? document).querySelector('#app');

if (!(mountTarget instanceof HTMLElement)) {
  throw new Error('Subagent 管理页缺少 #app 挂载节点');
}

Object.assign(mountTarget.style, {
  boxSizing: 'border-box',
  display: 'block',
  width: '100%',
  height: '100%',
  maxHeight: 'inherit',
  margin: '0',
  overflow: 'hidden',
  background: 'transparent',
});

if (!shadowRuntime) {
  Object.assign(document.documentElement.style, {
    width: '100%',
    height: '100%',
    margin: '0',
    background: 'transparent',
  });
  Object.assign(document.body.style, {
    width: '100%',
    height: '100%',
    margin: '0',
    overflow: 'hidden',
    background: 'transparent',
  });
}

const app = createApp(App, {
  initialHostContext: shadowRuntime?.context,
  subscribeHostContext: shadowRuntime?.onContextChange,
  shadowContainer: Boolean(shadowRuntime),
});

app.mount(mountTarget);
shadowRuntime?.registerCleanup(() => app.unmount());
