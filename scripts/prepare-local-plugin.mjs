// 本地测试包：用指定私钥打包并签名（或复用已签名包），经官方公钥验签与制品哈希
// 校验后直接安装到指定天工根的 plugins/<插件 ID>。已存在同 ID 插件时按宿主升级
// 协议原子替换：旧目录整体移入 .rollback，保留 runtime/logs/data 与停用状态。
// 只接受官方签名包；验签不过不落盘。安装后宿主启动时按常规流程再次验签并补验证。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const repo = fileURLToPath(new URL('..', import.meta.url));
const usage = `用法：
  sh scripts/prepare-local-plugin.sh <项目目录> <已有天工根> [--key <签名私钥文件>]
  sh scripts/prepare-local-plugin.sh <项目目录> <已有天工根> --package <已签名包目录>
  sh scripts/prepare-local-plugin.sh <项目目录> <已有天工根> --reuse
  sh scripts/prepare-local-plugin.sh <项目目录> <已有天工根> --status
默认调用项目的 yarn package --output <临时目录>，签名私钥取 --key，否则取
  TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PATH（密码经 TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PASSWORD）。
--package 安装指定的已签名包；--reuse 安装收件箱 plugins/.inbox/<插件 ID> 中的已有包，不重新构建。
  只接受官方签名包：官方公钥验签与制品哈希校验通过才安装到 <天工根>/plugins/<插件 ID>。
  已存在同 ID 插件时替换：旧目录移入 plugins/.rollback，保留 runtime、logs、data 与停用状态；
  新版本不得低于已安装版本（与宿主导入规则一致）。
--status 只读核对正式安装的版本、签名与制品；未就绪返回非零。`;
// 与宿主 PRESERVED_ENTRIES 一致：运行期目录随新版本接管，不属于发布制品。
const PRESERVED_ENTRIES = ['runtime', 'logs', 'data'];
// 恢复旧版本失败时保留事务目录（内含新包与可能未归还的保留目录），交由人工处理。
let preserveTransaction = false;
// 与宿主 semver::Version 一致的严格语义版本（major.minor.patch[(-预发布)[+构建]]）。
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const digest = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const buildEnv = { ...process.env };
delete buildEnv.TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PATH;
delete buildEnv.TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PASSWORD;

function info(path) {
  return lstatSync(path, { throwIfNoEntry: false });
}

function directory(path, create = false) {
  if (!info(path) && create) mkdirSync(path, { recursive: true, mode: 0o755 });
  if (!info(path)?.isDirectory()) throw new Error(`需要实际目录（不接受符号链接）：${path}`);
  return path;
}

function file(root, relative) {
  if (typeof relative !== 'string' || isAbsolute(relative) || relative.includes('\\')
      || relative.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`不安全的制品路径：${relative}`);
  }
  const path = resolve(root, relative);
  if (!path.startsWith(`${root}${sep}`) || !info(path)?.isFile() || realpathSync(path) !== path) {
    throw new Error(`制品缺失或不是普通文件：${path}`);
  }
  return path;
}

function verify(directoryPath, expected) {
  const root = realpathSync(directory(directoryPath));
  const releasePath = file(root, 'release.json');
  file(root, 'release.json.sig');
  const releaseBytes = readFileSync(releasePath);
  const release = JSON.parse(releaseBytes.toString('utf8'));
  if (release.publisher !== 'tiangong-official' || release.id !== expected.id || release.version !== expected.version
      || release.manifest?.path !== 'plugin.json') {
    throw new Error(`签名包与项目 ${expected.id} ${expected.version} 不匹配：${root}`);
  }
  execFileSync('cargo', ['run', '--locked', '--quiet', '-p', 'xtask', '--', 'verify-official-release', releasePath], {
    cwd: repo, env: buildEnv, stdio: 'inherit',
  });
  if (!readFileSync(releasePath).equals(releaseBytes)) throw new Error('签名清单在验证期间发生变化');
  const artifacts = [release.manifest, ...(release.ui ?? []), ...[release.sidecar, release.wasm, release.content_manifest].filter(Boolean)];
  const verifyDigest = ({ path, sha256 }) => {
    if (digest(file(root, path)) !== sha256?.toLowerCase()) throw new Error(`制品哈希不符：${path}`);
  };
  artifacts.forEach(verifyDigest);
  const signed = new Set(artifacts.map(({ path }) => path));
  const contentFiles = new Set();
  if (release.content_manifest) {
    if (release.content_manifest.path !== 'content-manifest.json') throw new Error('内容清单路径无效');
    const content = json(file(root, 'content-manifest.json'));
    for (const artifact of content.files) {
      if (contentFiles.has(artifact.path)) throw new Error(`内容清单重复条目：${artifact.path}`);
      verifyDigest(artifact);
      contentFiles.add(artifact.path);
    }
  }
  const manifest = json(file(root, 'plugin.json'));
  if (manifest.id !== expected.id || manifest.version !== expected.version) throw new Error(`包内 plugin.json 与项目不符：${root}`);
  const releasePermissions = [...(release.permissions ?? [])].sort();
  const manifestPermissions = [...(manifest.permissions ?? [])].sort();
  if (JSON.stringify(releasePermissions) !== JSON.stringify(manifestPermissions)) {
    throw new Error('签名包的权限与 plugin.json 不一致');
  }
  for (const { entry } of manifest.ui?.contributions ?? []) {
    if (!signed.has(entry)) throw new Error(`UI 入口未签名：${entry}`);
  }
  for (const prompt of manifest.prompt ?? []) {
    const path = prompt?.file?.trim();
    if (path && !signed.has(path)) throw new Error(`提示词文件未签名：${path}`);
  }
  if (manifest.sidecar && [undefined, 'native'].includes(manifest.sidecar.runtime)) {
    const name = manifest.sidecar.binary;
    if (typeof name !== 'string' || !name) throw new Error('原生 sidecar 缺少 binary');
    const binary = process.platform === 'win32' && !name.endsWith('.exe') ? `${name}.exe` : name;
    if (release.sidecar?.path !== binary) throw new Error(`原生 sidecar 未签名：${binary}`);
  } else if (manifest.sidecar) {
    if (!contentFiles.has(manifest.sidecar.entry)) throw new Error('解释器 sidecar 入口未被签名内容清单覆盖');
  }
  parseVersion(manifest.version);
  return manifest;
}

// 拒绝链接与特殊文件后再复制/安装包内容。
function verifyTree(root) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) verifyTree(join(root, entry.name));
    else if (!entry.isFile()) throw new Error(`包中存在非普通文件：${join(root, entry.name)}`);
  }
}

// 正式安装目录的权限形态（与 xtask 部署及宿主安装一致）：目录 0755、文件 0644、原生 sidecar 0755。
function normalizeModes(root, executable) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      normalizeModes(path, executable);
      chmodSync(path, 0o755);
    } else {
      chmodSync(path, path === executable ? 0o755 : 0o644);
    }
  }
  chmodSync(root, 0o755);
}

function parseVersion(text) {
  const match = typeof text === 'string' && SEMVER.exec(text.trim());
  if (!match) throw new Error(`版本不是有效语义版本（需要 major.minor.patch）：${text}`);
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ? match[4].split('.') : [] };
}

function compareVersion(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left.core[index] !== right.core[index]) return left.core[index] - right.core[index];
  }
  if (!left.pre.length || !right.pre.length) return right.pre.length - left.pre.length;
  for (let index = 0; index < Math.max(left.pre.length, right.pre.length); index += 1) {
    const a = left.pre[index];
    const b = right.pre[index];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    const numericA = /^\d+$/.test(a);
    const numericB = /^\d+$/.test(b);
    if (numericA && numericB) {
      const difference = Number(a) - Number(b);
      if (difference) return difference;
    } else if (numericA !== numericB) {
      return numericA ? -1 : 1;
    } else if (a !== b) {
      return a < b ? -1 : 1;
    }
  }
  return 0;
}

function removeTree(path) {
  const stat = info(path);
  if (!stat) return;
  if (stat.isSymbolicLink()) throw new Error(`拒绝删除符号链接：${path}`);
  rmSync(path, { recursive: true, force: true });
}

function removeRecord(path) {
  try {
    removeTree(path);
  } catch (error) {
    console.error(`警告：验证记录未清理，宿主会按制品摘要失效处理：${error.message}`);
  }
}

// 与宿主 move_preserved_entries 一致：新目录中的同名项先清掉，再整体改名接管；中途失败归还已移动项。
function movePreservedEntries(source, target) {
  for (const entry of PRESERVED_ENTRIES) removeTree(join(target, entry));
  const moved = [];
  for (const entry of PRESERVED_ENTRIES) {
    const from = join(source, entry);
    if (!info(from)) continue;
    try {
      renameSync(from, join(target, entry));
    } catch (error) {
      for (const done of moved.reverse()) {
        try {
          renameSync(join(target, done), join(source, done));
        } catch { /* 尽力归还，原错误优先上报 */ }
      }
      throw error;
    }
    moved.push(entry);
  }
}

// 恢复专用：只把新目录里多出来的保留项放回旧目录，绝不删除旧目录中的任何项。
function returnPreservedEntries(from, to) {
  for (const entry of PRESERVED_ENTRIES) {
    if (info(join(from, entry)) && !info(join(to, entry))) renameSync(join(from, entry), join(to, entry));
  }
}

// 与宿主 replace_installed_plugin / install_new_plugin 同款目录协议：切换全部是同一文件
// 系统内的原子改名；任一步失败恢复原目录，不让正式目录停在半成品状态。
// 保留项接管完成后才补建缺失的运行期目录（movePreservedEntries 会先清掉目标中的同名项）。
function ensurePreservedDirectories(staged) {
  for (const entry of PRESERVED_ENTRIES) {
    if (!info(join(staged, entry))) mkdirSync(join(staged, entry), { mode: 0o755 });
  }
}

function installStaged(staged, plugins, expected, transaction) {
  const destination = join(plugins, expected.id);
  const rollback = join(plugins, '.rollback', expected.id);
  const record = join(plugins, '.verifications', `${expected.id}.json`);
  if (!info(destination)) {
    ensurePreservedDirectories(staged);
    renameSync(staged, destination);
    removeRecord(record);
    return { replaced: false };
  }
  directory(destination);
  const manifestPath = join(destination, 'plugin.json');
  if (!info(manifestPath)?.isFile()) {
    // 卸载后保留的数据壳（只允许 data 目录）：数据随新版本接管，外壳清掉。
    for (const entry of readdirSync(destination)) {
      if (entry !== 'data' || !info(join(destination, entry))?.isDirectory()) {
        throw new Error(`插件目录已存在且不是可恢复的数据目录: ${destination}`);
      }
    }
    const shell = join(transaction, 'retained-data');
    renameSync(destination, shell);
    try {
      movePreservedEntries(shell, staged);
      ensurePreservedDirectories(staged);
      renameSync(staged, destination);
    } catch (error) {
      if (!info(destination) && info(shell)) {
        try {
          returnPreservedEntries(staged, shell);
          renameSync(shell, destination);
        } catch (restoreError) {
          preserveTransaction = true;
          throw new Error(`接管数据目录失败：${error.message}；恢复原目录未完成，请手动检查 ${transaction}：${restoreError.message}`);
        }
      }
      throw error;
    }
    removeRecord(record);
    return { replaced: false, retainedData: true };
  }
  let current;
  try {
    current = json(manifestPath);
  } catch (error) {
    throw new Error(`已安装目录的 plugin.json 无法解析，拒绝替换，请手动处理：${manifestPath}（${error.message}）`);
  }
  if (current.id !== expected.id) {
    throw new Error(`已安装目录的清单 ID ${current.id} 与插件 ID ${expected.id} 不一致，拒绝替换：${destination}`);
  }
  let order;
  try {
    order = compareVersion(parseVersion(expected.version), parseVersion(current.version));
  } catch (error) {
    throw new Error(`拒绝替换 ${expected.id}：${error.message}`);
  }
  if (order < 0) {
    throw new Error(`插件 ${expected.id} 新版本 ${expected.version} 低于已安装版本 ${current.version}；宿主拒绝降级，请先卸载或提升版本号`);
  }
  const marker = join(destination, '.disabled');
  const disabled = info(marker)?.isFile() ?? false;
  // 历史回滚目录先挪进事务目录：替换成功即清理，失败则放回。
  if (info(rollback)) directory(rollback);
  const savedRollback = info(rollback) ? join(transaction, 'previous-rollback') : null;
  if (savedRollback) renameSync(rollback, savedRollback);
  let switched = false;
  try {
    if (!info(dirname(rollback))) mkdirSync(dirname(rollback), { recursive: true, mode: 0o755 });
    renameSync(destination, rollback);
    switched = true;
    movePreservedEntries(rollback, staged);
    if (disabled) writeFileSync(join(staged, '.disabled'), '');
    else removeTree(join(staged, '.disabled'));
    ensurePreservedDirectories(staged);
    renameSync(staged, destination);
  } catch (error) {
    const failures = [];
    const attempt = (label, action) => {
      try {
        action();
      } catch (restoreError) {
        failures.push(`${label}：${restoreError.message}`);
      }
    };
    if (switched) {
      if (info(destination)) attempt('撤回新目录', () => renameSync(destination, staged));
      if (info(staged)) attempt('归还保留目录', () => returnPreservedEntries(staged, rollback));
      if (info(rollback)) attempt('恢复旧目录', () => renameSync(rollback, destination));
    }
    if (savedRollback && info(savedRollback) && !info(rollback)) {
      attempt('恢复历史回滚目录', () => renameSync(savedRollback, rollback));
    }
    if (failures.length) {
      preserveTransaction = true;
      throw new Error(`替换插件 ${expected.id} 失败：${error.message}；恢复旧版本未完成，请手动检查 ${plugins}（新包与可能的保留目录仍在 ${transaction}）：${failures.join('；')}`);
    }
    throw error;
  }
  removeRecord(record);
  return { replaced: true, previous: current.version, disabled, rollback };
}

function signingKey(values) {
  if (values.package !== undefined || values.reuse) {
    if (values.key !== undefined) {
      throw new Error(`--key 只用于默认打包模式，不能与 ${values.package !== undefined ? '--package' : '--reuse'} 同用`);
    }
    return null;
  }
  const explicit = values.key ?? process.env.TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PATH;
  if (!explicit || !explicit.trim()) {
    throw new Error('缺少签名私钥：请传 --key <私钥文件>，或设置 TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PATH');
  }
  const path = resolve(explicit);
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error(`签名私钥不存在或不是普通文件：${path}`);
  return path;
}

function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, key: { type: 'string' }, package: { type: 'string' },
    reuse: { type: 'boolean' }, status: { type: 'boolean' },
  } });
  if (values.help) return console.log(usage);
  const modes = Number(values.package !== undefined) + Number(!!values.reuse) + Number(!!values.status);
  if (positionals.length !== 2 || modes > 1 || values.package === '' || values.key === '') throw new Error(usage);
  const project = realpathSync(directory(resolve(positionals[0])));
  const root = realpathSync(directory(resolve(positionals[1])));
  if (dirname(root) === root) throw new Error('不能将文件系统根目录用作天工存储根');
  const expected = json(file(project, 'plugin.json'));
  if (typeof expected.id !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(expected.id)
      || typeof expected.version !== 'string' || !expected.version.trim()) throw new Error('项目 plugin.json 缺少有效 ID 或版本');
  const plugins = join(root, 'plugins');
  const inbox = join(plugins, '.inbox');
  const pending = join(inbox, expected.id);
  const installed = join(plugins, expected.id);
  if (info(plugins)) directory(plugins);
  if (values.status) {
    if (!info(installed)) throw new Error(`未安装：${installed}`);
    directory(installed);
    if (!info(join(installed, 'plugin.json'))?.isFile()) throw new Error(`未安装：${installed} 缺少 plugin.json`);
    if (info(join(installed, '.disabled'))?.isFile()) throw new Error(`插件已停用：${installed}`);
    verify(installed, expected);
    console.log(`已安装 ${expected.id} ${expected.version}，正式目录验签通过：${installed}`);
    return;
  }
  if (info(inbox)) directory(inbox);
  const key = signingKey(values);
  const work = mkdtempSync(join(tmpdir(), 'tiangong-plugin-package-'));
  let transaction;
  try {
    let source;
    if (values.reuse) {
      if (!info(pending)) throw new Error(`收件箱没有可复用的包：${pending}`);
      source = directory(pending);
      console.log(`复用收件箱包（不重新构建）：${source}`);
    } else if (values.package === undefined) {
      const pkg = json(file(project, 'package.json'));
      if (!pkg.scripts?.package) throw new Error('项目未声明 package 脚本。请先按项目说明打包，再传 --package <目录>。');
      source = join(work, 'package');
      console.log(`使用签名私钥打包：${key}`);
      execFileSync('yarn', ['package', '--output', source], {
        cwd: project, stdio: 'inherit', env: { ...process.env, TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PATH: key },
      });
      if (!info(source)) throw new Error('打包脚本未产生 --output 指定的目录；请改用 --package <实际产物目录>。');
    } else {
      source = realpathSync(directory(resolve(values.package)));
      console.log(`使用已有签名包：${source}`);
    }
    // 暂存到受管事务目录：验签与安装都作用于这份副本，来源目录之后的变化不影响安装内容。
    directory(plugins, true);
    transaction = mkdtempSync(join(directory(join(plugins, '.transactions'), true), 'prepare-'));
    const staged = join(transaction, 'staged');
    cpSync(source, staged, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
    verifyTree(staged);
    const manifest = verify(staged, expected);
    const executable = manifest.sidecar && [undefined, 'native'].includes(manifest.sidecar.runtime)
      ? join(staged, process.platform === 'win32' && !manifest.sidecar.binary.endsWith('.exe') ? `${manifest.sidecar.binary}.exe` : manifest.sidecar.binary)
      : null;
    normalizeModes(staged, executable);
    const result = installStaged(staged, plugins, expected, transaction);
    console.log(`已安装 ${expected.id} ${expected.version} → ${installed}`);
    if (result.replaced) {
      console.log(`  替换了已安装的 ${result.previous}；旧目录保留在 ${result.rollback}`);
      console.log(`  已接管 runtime、logs、data；停用状态：${result.disabled ? '保持停用' : '启用'}`);
    } else if (result.retainedData) {
      console.log('  已接管原目录保留的 data');
    }
    console.log(`  已清理 ${join(plugins, '.verifications', `${expected.id}.json`)}，宿主启动后重新验证 sidecar 能力`);
    if (info(join(root, 'desktop.lock'))) console.log(`注意：${root} 存在 desktop.lock，若天工实例正在运行请重启以加载新版本`);
    console.log(`用 --status 复核正式目录的签名与制品。`);
  } finally {
    if (transaction && !preserveTransaction) rmSync(transaction, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
