// dsh-veneer —— 宿主原生确认框（A 通道：会话首条人类消息 → 扫描出缺项 → 问人要不要修）
//
// 浏览器面板可以自己画弹窗；但"刚打开一条会话、还没进面板"这一刻没有可用的客户端钩子，
// 所以用**宿主原生**对话框：起选中的 PowerShell 跑 `scripts/dsh-veneer-ask.ps1`。
//
// 只问一件事（2026-11-23 主人定，简化）：**现在修复吗？**
//   · 是 = 6 → 修复全部缺项（会弹 UAC）；
//   · 否 / 直接关窗 = 7 → 以后再说。
//
// "以后不再检查本工作区"**不进弹窗**（关窗=否，把配置写进弹窗会误伤）：它改成配置页里的
// 一个勾选「取消后续对于本工作区（工作区名）的检查。」，由用户在面板里明确勾选保存。
// 这样弹窗不会再改配置，也就不需要第二个框（E-013 的两步弹窗随之删掉）。
//
// 传参纪律（与 `adapter/acl.js` 同一手法）：**参数只经环境变量**，不在命令行拼 JSON。
//   · `DSH_VENEER_ASK_TEXT`：框正文（含工作区与缺项数；这里拼好，脚本只负责显示）；
//   · `DSH_VENEER_ASK_ROOT` / `DSH_VENEER_ASK_MISSING`：结构化事实（脚本/支持人员可复核）。
//
// 异常边界：**永不 reject**；进程起不来 / 超时 / 退出码不认识都返回 `{ok:false, reason}`。
import { runProcess } from '../adapter/dsh.js';
import { resolvePowerShell, withPowerShellEnv } from '../adapter/powershell.js';
import { scriptPathOf } from './command-path.js';

/** 弹窗脚本相对包根的路径。 */
export const ASK_SCRIPT = 'scripts/dsh-veneer-ask.ps1';

/** 等人点按钮的时限（毫秒）；超时按失败报，不假装"以后再说"。 */
export const ASK_TIMEOUT_MS = 300000;

/** 退出码 → 动作。8/9 = 同时勾了"以后不再检查本工作区"（见 `ask.ps1` 的勾选框）。 */
export const ASK_EXIT = Object.freeze({
  FIX: 6,
  LATER: 7,
  FIX_STOP: 8,
  LATER_STOP: 9,
});

/** 框正文的环境变量名（脚本读它；名字一起改）。 */
export const TEXT_ENV = 'DSH_VENEER_ASK_TEXT';

/** 对话框文字（脚本必须保持纯 ASCII，所以中文由宿主经环境变量传进去）。 */
export const TITLE_ENV = 'DSH_VENEER_ASK_TITLE';
export const YES_ENV = 'DSH_VENEER_ASK_YES';
export const NO_ENV = 'DSH_VENEER_ASK_NO';
export const STOP_ENV = 'DSH_VENEER_ASK_STOP';

/** 对话框上的中文标签（脚本里只有 ASCII 兜底，正常路径全走这里）。 */
const ASK_LABELS = Object.freeze({
  title: 'dsh-veneer',
  yes: '是',
  no: '否',
  stop: '以后不再检查本工作区（从管理列表移除）',
});

/** PowerShell 参数（与 `adapter/acl.js` 的同一组；这里用 `-File` 直接跑脚本）。 */
const PS_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'];

/** 数字归一（非法 → 0）。 */
function countOf(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

/**
 * 弹窗正文（中文；也允许调用方传自己的文案）。
 * 必须含**工作区**与**缺项数**（R-12 的验收点），前几条明细有就给。
 * @param {{root:string, missing:number, samples?:Array}} input
 */
export function buildAskText(input = {}) {
  const root = typeof input.root === 'string' ? input.root : '';
  const missing = countOf(input.missing);
  const samples = Array.isArray(input.samples) ? input.samples : [];
  const lines = [
    'dsh-veneer 检测到本工作区有对象缺"沙箱物化三项"（能力 ACE / Everyone 拒删子项 / Low 标签）。',
    '',
    '工作区：' + root,
    '缺项对象：' + missing + ' 个',
  ];
  if (samples.length) {
    lines.push('');
    lines.push('前几个：');
    for (const sample of samples.slice(0, 3)) {
      const path = sample && typeof sample.path === 'string' ? sample.path : '';
      if (!path) continue;
      const items = sample && Array.isArray(sample.items) && sample.items.length
        ? '（缺 ' + sample.items.join(' / ') + '）'
        : '';
      lines.push('  · ' + path + items);
    }
  }
  lines.push('');
  lines.push('现在修复吗？');
  lines.push('是 = 现在修复（会弹 UAC，只改这些对象缺的项）');
  lines.push('否 / 关窗 = 以后再说');
  lines.push('（下方的勾选框：以后不再检查本工作区）');
  return lines.join('\n');
}

/**
 * 弹一次原生确认框（**永不 reject**）。
 *
 * @param {object} options
 *   · `root`       工作区根（正文里会显示）
 *   · `missing`    缺项对象数（>0 才值得问；0 直接返回失败，不弹窗）
 *   · `samples`    可选：`[{path, items}]` 前几条明细
 *   · `text`       可选：覆盖正文（调用方已拼好时）
 *   · `packageDir` 包根（算脚本路径）；或直接给 `scriptPath`
 *   · `execImpl`   进程注入点（签名同 `adapter/dsh.runProcess` 的 runner）
 *   · `execFileImpl` 更底层注入点（签名同 `node:child_process.execFile`）
 *   · `env` / `timeoutMs` / `title` / `powershell`（显式指定 shell，可选）
 * @returns {Promise<{ok:true, value:'fix'|'later', stopChecking:boolean}|{ok:false, reason:string, code:string}>}
 */
export async function askFix(options = {}) {
  const root = typeof options.root === 'string' ? options.root.trim() : '';
  const missing = countOf(options.missing);
  if (!root) return { ok: false, reason: '没有工作区根，不弹确认框', code: 'ask-no-root' };
  if (!missing) return { ok: false, reason: '没有缺项，不需要确认', code: 'ask-nothing-to-ask' };

  const scriptPath = typeof options.scriptPath === 'string' && options.scriptPath
    ? options.scriptPath
    : scriptPathOf(options.packageDir || '', ASK_SCRIPT);
  if (!scriptPath) {
    return { ok: false, reason: '找不到确认框脚本（包目录解析失败）', code: 'ask-script-missing' };
  }

  const text = typeof options.text === 'string' && options.text
    ? options.text
    : buildAskText({ root, missing, samples: options.samples });
  const baseEnv = options.env && typeof options.env === 'object' ? options.env : process.env;
  const resolved = resolvePowerShell({ powershell: options.powershell, env: baseEnv });
  const env = {
    // 对话框脚本也要跑在干净模块路径下；否则 5.1 可能连自己的 cmdlet 都找不到。
    ...withPowerShellEnv(baseEnv, resolved),
    DSH_VENEER_ASK_ROOT: root,
    DSH_VENEER_ASK_MISSING: String(missing),
    [TEXT_ENV]: text,
    [TITLE_ENV]: ASK_LABELS.title,
    [YES_ENV]: ASK_LABELS.yes,
    [NO_ENV]: ASK_LABELS.no,
    [STOP_ENV]: ASK_LABELS.stop,
  };
  const timeout = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : ASK_TIMEOUT_MS;
  const run = typeof options.execImpl === 'function'
    ? options.execImpl
    : (command, args, runOptions) => runProcess(command, args, runOptions, options.execFileImpl);

  let result;
  try {
    result = await run(resolved.shell, [...PS_ARGS, scriptPath], { env, timeout, windowsHide: true });
  } catch (err) {
    return { ok: false, reason: '起不来确认框进程：' + String((err && err.message) || err), code: 'ask-failed' };
  }
  if (!result) return { ok: false, reason: '确认框进程没有返回结果', code: 'ask-failed' };
  if (result.timedOut) {
    return { ok: false, reason: '确认框超时（' + timeout + ' ms）：没有人点按钮', code: 'ask-timeout' };
  }
  // 6/7/8/9 是**业务退出码**；execFile 对非零退出会给 err，所以先看 code。
  // 8/9 表示同时勾了"以后不再检查本工作区"。
  if (result.code === ASK_EXIT.FIX) return { ok: true, value: 'fix', stopChecking: false };
  if (result.code === ASK_EXIT.LATER) return { ok: true, value: 'later', stopChecking: false };
  if (result.code === ASK_EXIT.FIX_STOP) return { ok: true, value: 'fix', stopChecking: true };
  if (result.code === ASK_EXIT.LATER_STOP) return { ok: true, value: 'later', stopChecking: true };
  const detail = String((result.stderr || result.error || '') || '').trim();
  return {
    ok: false,
    reason: '确认框失败（退出码 ' + String(result.code) + '）'
      + (detail ? '：' + detail.slice(0, 200) : ''),
    code: 'ask-failed',
  };
}
