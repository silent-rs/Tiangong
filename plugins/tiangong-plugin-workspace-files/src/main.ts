import { createApp } from 'vue';
import { getShadowHostRuntime } from '@tiangong/plugin-sdk';
import App from './App.vue';

// 繁星 Shadow 视图与旧容器降级路径共用同一入口：
// Shadow 下 #app 必须自己撑满锚点（外层尺寸由 Slot 决定），并随宿主上下文变化
// 更新工作区；旧容器（iframe / 未附着繁星的兜底容器）保持原有的页面重置。
const shadowRuntime = getShadowHostRuntime();
const mountTarget = (shadowRuntime?.root ?? document).querySelector('#app');

if (!(mountTarget instanceof HTMLElement)) {
  throw new Error('工作区文件页缺少 #app 挂载节点');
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
  for (const element of [document.documentElement, document.body]) {
    Object.assign(element.style, {
      width: '100%',
      height: '100%',
      margin: '0',
      overflow: 'hidden',
      background: 'transparent',
    });
  }
}

const app = createApp(App, {
  initialHostContext: shadowRuntime?.context,
  subscribeHostContext: shadowRuntime?.onContextChange,
});

app.mount(mountTarget);
shadowRuntime?.registerCleanup(() => app.unmount());
