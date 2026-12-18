// Build an importable, officially signed native package. Installation is a separate trust boundary.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const plugin = fileURLToPath(new URL('..', import.meta.url));
const workspace = resolve(plugin, '../..');
const crate = 'tiangong-plugin-browser-sidecar';
const suffix = process.platform === 'win32' ? '.exe' : '';
const binary = crate + suffix;
const { values } = parseArgs({ options: {
  help: { type: 'boolean', short: 'h' },
  output: { type: 'string' },
  'verify-existing': { type: 'string' },
} });
if (values.help) {
  console.log('yarn package [--output <新目录>] | yarn package --verify-existing <包目录>\n默认输出 release-tracked/；不安装、不覆盖已有包。');
  process.exit(0);
}

function ensureNew(path) {
  try {
    lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw new Error(`输出已存在，拒绝覆盖：${path}`);
}

const buildEnv = { ...process.env };
delete buildEnv.TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PATH;
delete buildEnv.TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PASSWORD;
const target = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'win32-x64': 'x86_64-pc-windows-msvc',
  'linux-x64': 'x86_64-unknown-linux-gnu',
}[`${process.platform}-${process.arch}`];
const cargo = (args) => execFileSync('cargo', args, { cwd: workspace, env: buildEnv, stdio: 'inherit' });
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

function targetDirectory() {
  return JSON.parse(execFileSync('cargo', ['metadata', '--no-deps', '--format-version=1', '--locked'], {
    cwd: workspace, env: buildEnv, encoding: 'utf8',
  })).target_directory;
}

function buildVerifier(targetDir) {
  cargo(['build', '--locked', '--target', target, '-p', 'xtask', '--bin', 'xtask']);
  return join(targetDir, target, 'debug', 'xtask' + suffix);
}

function verifyPackage(xtask, directory) {
  if (!lstatSync(directory).isDirectory()) throw new Error('包必须是实际目录');
  const dir = realpathSync(directory);
  const releasePath = join(dir, 'release.json');
  for (const path of [releasePath, join(dir, 'release.json.sig')]) {
    if (!lstatSync(path).isFile()) throw new Error(`签名文件必须是普通文件：${path}`);
  }
  execFileSync(xtask, ['verify-official-release', releasePath], { cwd: workspace, env: buildEnv, stdio: 'inherit' });
  const release = readJson(releasePath);
  const expected = readJson(join(plugin, 'plugin.json'));
  if (release.publisher !== 'tiangong-official' || release.id !== expected.id || release.version !== expected.version
      || release.manifest?.path !== 'plugin.json' || release.sidecar?.path !== binary) {
    throw new Error('签名包身份、版本或入口与当前浏览器项目不符');
  }
  const artifacts = [release.manifest, release.sidecar, ...(release.ui ?? [])];
  for (const artifact of artifacts) {
    const path = resolve(dir, artifact.path);
    if (!path.startsWith(`${dir}${sep}`) || realpathSync(path) !== path || !lstatSync(path).isFile()) {
      throw new Error(`签名制品路径不安全：${artifact.path}`);
    }
    const digest = createHash('sha256').update(readFileSync(path)).digest('hex');
    if (digest !== artifact.sha256) throw new Error(`签名制品哈希不符：${artifact.path}`);
  }
  if (!readFileSync(join(dir, 'plugin.json')).equals(readFileSync(join(plugin, 'plugin.json')))) {
    throw new Error('已打包的插件清单与当前源码不一致；请保留旧包到其他位置后重新打包');
  }
  const signed = new Set(artifacts.map((artifact) => artifact.path));
  for (const { entry } of expected.ui.contributions) {
    if (!signed.has(entry)) throw new Error(`UI 入口未签名：${entry}`);
  }
  for (const path of Object.values(expected.tool_icons ?? {})) {
    if (!signed.has(path)) throw new Error(`工具图标未签名：${path}`);
  }
}

function main() {
  if (!target) {
    throw new Error('当前系统或架构没有对应的浏览器原生构建目标');
  }
  if (values['verify-existing'] !== undefined) {
    if (!values['verify-existing'] || values.output !== undefined) {
      throw new Error('--verify-existing 需要包目录，且不能与 --output 同用');
    }
    const directory = resolve(values['verify-existing']);
    verifyPackage(buildVerifier(targetDirectory()), directory);
    console.log(`已有浏览器包的官方签名和制品哈希验证通过：${directory}`);
    return;
  }
  const key = process.env.TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PATH;
  if (!key || !statSync(resolve(key), { throwIfNoEntry: false })?.isFile()) {
    throw new Error('请设置 TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PATH 指向官方签名私钥文件');
  }
  if (values.output === '') throw new Error('--output 不能为空');
  const requested = values.output === undefined ? join(plugin, 'release-tracked') : resolve(values.output);
  const release = join(realpathSync(dirname(requested)), basename(requested));
  ensureNew(release);
  // Windows Yarn is a .cmd shim; invoke its JS entry through Node when run via yarn package.
  const yarn = process.env.npm_execpath;
  execFileSync(yarn ? process.execPath : 'yarn', yarn ? [yarn, 'build'] : ['build'], {
    cwd: plugin, env: buildEnv, stdio: 'inherit',
  });
  const targetDir = targetDirectory();
  cargo(['build', '--locked', '--release', '--target', target, '-p', crate, '--bin', crate]);
  const xtask = buildVerifier(targetDir);
  const staging = mkdtempSync(join(dirname(release), `.${basename(release)}-stage-`));
  try {
    for (const path of ['plugin.json', 'dist', 'assets']) {
      cpSync(join(plugin, path), join(staging, path), { recursive: true });
    }
    cpSync(join(targetDir, target, 'release', binary), join(staging, binary));
    // Only the signing process receives signing credentials.
    execFileSync(xtask, ['sign-plugin', staging], {
      cwd: workspace, stdio: 'inherit',
      env: { ...buildEnv, TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PATH: resolve(key),
        TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PASSWORD: process.env.TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PASSWORD ?? '' },
    });
    verifyPackage(xtask, staging);
    ensureNew(release);
    renameSync(staging, release);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  console.log(`已生成官方公钥验签通过的插件包：${release}`);
}

try {
  main();
} catch (error) {
  console.error(`${values['verify-existing'] === undefined ? '打包' : '已有包验证'}失败：${error.message}`);
  process.exitCode = 1;
}
