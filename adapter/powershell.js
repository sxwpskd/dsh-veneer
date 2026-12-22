// dsh-veneer —— PowerShell 启动适配（选择 7 / 5.1，并隔离模块搜索路径）
//
// 为什么要有这一层：
//   · Windows 上的 ACL 脚本既要能跟着 pwsh 7 跑，也要能在只装了 5.1 的机器上跑；
//   · PowerShell 会看宿主传来的 PSModulePath 找内置模块。宿主若带着 pwsh 7 的模块目录去起 5.1，
//     Get-Acl 可能直接变成 CommandNotFoundException（2026-12 的真机事故）；
//   · 所以每个子进程都必须拿到**只指向自己版本模块目录**的 PSModulePath，且不能改宿主的 env。
import { existsSync as fsExistsSync } from 'node:fs';
import path from 'node:path';

/** 已知的两类 PowerShell；值会落进子进程选择的 kind。 */
export const PS_KIND = Object.freeze({
  PWSH7: 'pwsh',
  WINDOWS: 'windows-powershell',
});

/** 系统自带 5.1 的固定落点（探测不到时也拿它当兜底命令）。 */
const WINDOWS_POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

/** 环境变量名按 Windows 语义大小写不敏感取值；空值不算找到。 */
function envValue(env, names) {
  if (!env || typeof env !== 'object') return '';
  for (const name of names) {
    const wanted = name.toLowerCase();
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() !== wanted) continue;
      const value = env[key];
      if (typeof value === 'string' && value.trim()) return value;
    }
  }
  return '';
}

/** PATH 用的是 `;` 分隔，Windows 允许条目外再套一层引号。 */
function unquote(value) {
  let text = String(value == null ? '' : value).trim();
  while (text.length >= 2) {
    const first = text[0];
    if ((first !== '"' && first !== "'") || text[text.length - 1] !== first) break;
    text = text.slice(1, -1).trim();
  }
  return text;
}

/** Program Files 的位置：优先宿主给的值，缺失时按 Windows 默认盘。 */
function programFilesOf(env) {
  return unquote(envValue(env, ['ProgramFiles'])) || 'C:\\Program Files';
}

/** 5.1 的安装根：SystemRoot 优先；模块目录允许再退到 windir，都没有才用默认。 */
function systemRootOf(env, allowWindir = false) {
  return unquote(envValue(env, allowWindir ? ['SystemRoot', 'windir'] : ['SystemRoot'])) || 'C:\\Windows';
}

/** 路径比较键：Windows 不分大小写，尾部分隔符也不该影响是不是同一个根。 */
function sameRootKey(value) {
  return String(value || '').replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
}

/** 显式给了完整 5.1 可执行文件时，从它身上取回系统根的原始写法（只用于大小写对齐）。 */
function windowsRootFromShell(shell) {
  const hit = /^(.*)[\\/]System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i.exec(shell);
  return hit && hit[1] ? hit[1] : '';
}

/**
 * 选择要起的 PowerShell。
 * 显式 `powershell` 优先；否则先看 PATH 里的 pwsh.exe，再看标准安装位置，
 * 最后回退系统自带的 5.1。`env` / `existsSync` 可注入，方便离线验证探测规则。
 */
export function resolvePowerShell(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const forced = typeof opts.powershell === 'string' ? opts.powershell : '';
  if (forced) {
    const name = path.basename(forced);
    return {
      shell: forced,
      kind: /^pwsh(\.exe)?$/i.test(name) ? PS_KIND.PWSH7 : PS_KIND.WINDOWS,
    };
  }

  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const exists = typeof opts.existsSync === 'function' ? opts.existsSync : fsExistsSync;
  const has = (candidate) => {
    try { return !!exists(candidate); } catch { return false; }
  };

  // PATH 里第一个能落盘的 pwsh.exe 就是它；条目可能带空白或引号，先归一再看。
  const pathValue = envValue(env, ['Path']);
  for (const entry of pathValue.split(';')) {
    const dir = unquote(entry);
    if (!dir) continue;
    const candidate = path.join(dir, 'pwsh.exe');
    if (has(candidate)) return { shell: candidate, kind: PS_KIND.PWSH7 };
  }

  const installed = path.join(programFilesOf(env), 'PowerShell', '7', 'pwsh.exe');
  if (has(installed)) return { shell: installed, kind: PS_KIND.PWSH7 };

  const windowsShell = path.join(systemRootOf(env), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (has(windowsShell)) return { shell: windowsShell, kind: PS_KIND.WINDOWS };
  return { shell: WINDOWS_POWERSHELL, kind: PS_KIND.WINDOWS };
}

/**
 * 该 shell 自己的模块目录。
 * pwsh 7 跟可执行文件同级的 Modules；裸命令没有目录可跟，才回标准安装位置。
 * 5.1 的模块目录由系统根决定，而不是由当前 PATH / 宿主 PSModulePath 决定。
 */
export function modulePathFor(resolved, env = process.env) {
  const baseEnv = env && typeof env === 'object' ? env : {};
  const shell = resolved && typeof resolved.shell === 'string' ? resolved.shell : '';
  if (resolved && resolved.kind === PS_KIND.PWSH7) {
    const dir = shell ? path.dirname(shell) : '';
    if (dir && dir !== '.') return path.join(dir, 'Modules');
    return path.join(programFilesOf(baseEnv), 'PowerShell', '7', 'Modules');
  }
  const systemRoot = systemRootOf(baseEnv, true);
  // Windows 路径大小写等价；若显式 5.1 exe 与 env 指向同一个根，沿用 exe 的写法，
  // 这样返回的模块目录不会与调用方手里的可执行文件根看起来“不是同一个地方”。
  const shellRoot = windowsRootFromShell(shell);
  const root = shellRoot && sameRootKey(shellRoot) === sameRootKey(systemRoot) ? shellRoot : systemRoot;
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
}

/**
 * 复制一份 env，删掉所有大小写变体的 PSModulePath，只留下规范键和该 shell 的模块目录。
 * 不修改入参：宿主自己的 env 还可能被别的并行任务使用。
 */
export function withPowerShellEnv(baseEnv, resolved) {
  const source = baseEnv && typeof baseEnv === 'object' ? baseEnv : {};
  const env = { ...source };
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'psmodulepath') delete env[key];
  }
  env.PSModulePath = modulePathFor(resolved, source);
  return env;
}
