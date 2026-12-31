import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

// 运行繁星实际加载的插件库，测试不依赖宿主注册自定义元素。
const code = execFileSync(process.execPath, ['../plugins/tiangong-plugin-local-bot/build-input.mjs', '--library'], {
  cwd: resolve(__dirname, '../..'), encoding: 'utf8', timeout: 30000,
});
export const BotInput: typeof import('../../../plugins/tiangong-plugin-local-bot/input') =
  new Function(`${code}\nreturn BotInput;`)();
