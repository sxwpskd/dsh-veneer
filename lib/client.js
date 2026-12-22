// 本文件由工作区工具 tools/build-veneer-client.mjs 从 <包>/ 下列 6 个模块拼接生成：
//   model/acl.js , log/schema.js , log/memory-sink.js , log/logger.js , ui/config-page.js , client.js
// **不要手改**：改源码后重跑构建。 src=7b4bd6c3810e
(function () {
"use strict";

// ===== model/acl.js =====
// dsh-veneer —— 数据形状（model 层：只放形状与纯归一，不做 IO、不做判断）
//
// 三张形状：
//   · **签名**（signature）：一个对象的物化三项长什么样——`{ cap, denyDC, denyDCInherit, label }`；
//   · **判缺**（deficit）：这个对象缺哪几项、为什么跳过；
//   · **报告**（report）：写进工作区的那份 JSON。

/** 三项的名字（报告与执行侧脚本共用同一套词，别另起一套）。 */
const ITEM = Object.freeze({
  CAP: 'cap',       // 工作区能力 ACE（读根 SD 里的 SID，照抄）
  DENY_DC: 'denyDC', // 目录上的 `Everyone` 拒绝 FILE_DELETE_CHILD
  LABEL: 'label',   // Low 完整性标签
});

/** 报告版本：形状一变就升（执行侧脚本与将来的 UI 读它）。v2：新增 rootError，root-unreadable。 */
const REPORT_VERSION = 2;

/**
 * 报告在工作区里的**默认相对路径**（宿主写、面板读）。
 * 只此一处：`config/defaults.js` 与界面半边都引它，别各写一份。
 */
const REPORT_REL_PATH = 'review/veneer-state.json';

/** 整体状态。 */
const STATUS = Object.freeze({
  OK: 'ok',             // 根齐、子树也都齐
  INCOMPLETE: 'incomplete', // 有对象缺三项（需要用户执行修复命令）
  ROOT_ABSENT: 'root-absent', // 根上没物化三项 → 属于宿主，本插件不动手
  ROOT_UNREADABLE: 'root-unreadable', // 根 ACL 读不到 → 无法判断是否物化，不是 root-absent
  PARTIAL: 'partial',   // 扫不全（读不了某些子树），结论不完整
  UNSUPPORTED: 'unsupported', // 非 Windows
  UNKNOWN: 'unknown',   // 还没扫过
});

/**
 * 一项被算作"已有"的判据（三项统一口径）：
 *   · cap    —— 根 SID 有一条第 `Allow` 职责位含写（`W` 或 `WD`）的 ACE；
 *   · denyDC —— 有一条 `S-1-1-0` 的 `Deny` ACE，且是删除子项位（`DC` 或 `D`）；
 *   · label  —— 完整性标签是 `Low`。
 * **显式与继承都算**：是否带 `(I)` 只作为签名的一部分记下来，**判缺不看它**。
 * 这么定的原因：只补"真的没有"的项。把已经从根继承来的再补一遍，会在 `icacls` 里留一组重复 ACE
 * （2026-11-20 在 `D:\agent-collab-1\公共信息库\` 亲眼见到）。
 */
const SAME_ITEM_RULES = Object.freeze({
  cap: 'any Allow ACE for the root capability SID with write data (W or WD)',
  denyDC: 'any Deny ACE for Everyone (S-1-1-0) with delete-child (DC or D)',
  label: 'integrity label Low',
});

/** 跳过原因（报告里的 `reason` 就取这些词，便于按词统计）。 */
const SKIP = Object.freeze({
  REPARSE: 'reparse-point',      // reparse point（junction / symlink / mount）：官方也管不全
  NO_ACL_READ: 'acl-unreadable', // 读不到 SD（权限不足）
});

/**
 * 归一一处 ACL 读取结果。输入来自执行侧脚本（`inspect` 命令）的原样输出。
 *
 * @param {object} raw
 * @returns {{path:string, isDir:boolean, signature:object, error?:string}|null}
 */
function normalizeObject(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.path !== 'string') return null;
  const cap = raw.cap === true;
  const denyDC = raw.denyDC === true;
  const label = raw.label === 'low' ? 'low' : (raw.label === 'medium' ? 'medium' : null);
  const signature = {
    cap,
    denyDC,
    denyDCInherit: raw.denyDCInherit === true,
    label,
  };
  const obj = {
    path: raw.path,
    isDir: raw.isDir === true,
    signature,
  };
  if (typeof raw.error === 'string' && raw.error) obj.error = raw.error;
  return obj;
}


// ===== log/schema.js =====
// dsh-veneer —— 日志数据形状（**只定义"一条日志长什么样"**）
//
// 为什么把"形状"单独放一层：
//   · logger 只负责把事件分发给各 sink，不许顺手改字段；
//   · 客户端半边（拿不到文件系统时）也要 import 同一份事件表与截断上限；
//   · 事件名/级别/上限是**规格**：改了这里就等于改 `plugin/dsh-veneer/LOG-SCHEMA.md`，
//     工作区里的 veneer-log-test 会钉住。
//
// 本文件不 import 任何模块：node / 浏览器 / 离线测试都能加载。

/** 级别，从低到高。 */
const LEVELS = ['debug', 'info', 'warn', 'error'];

/** 没登记级别时的默认级别。 */
const DEFAULT_LEVEL = 'info';

/**
 * 截断上限（字符数，不是字节）。
 * message 2000 / 单个字段值 512 / 字段个数 20 / 栈 1024。
 */
const LIMITS = Object.freeze({
  message: 2000,
  fieldValue: 512,
  fields: 20,
  stack: 1024,
});

/** 造一条事件表项；`required` 只声明"该事件应带哪些字段"，不做强校验。 */
const spec = (level, required = []) => Object.freeze({ level, required: Object.freeze(required.slice()) });

/**
 * 事件表：键 = 事件名，值 = `{ level, required }`。
 *
 * 为什么 **不做强校验**（缺 `required` 不丢事件）：日志层的职责是"记录"，不是"拦业务"；
 * 真缺字段由测试与人工核对。这里给的是**约定**。
 */
const EVENTS = Object.freeze({
  'host.mount': spec('info', ['platform']),
  'host.plan': spec('info', ['children']),
  'instance.mount': spec('info', ['scanOnMount', 'bridge']),
  'host.inject.waiting': spec('info', ['canInject']),
  'host.inject.ready': spec('info'),
  'host.inject.fallback': spec('warn', ['waitedMs']),
  'root.resolve.failed': spec('warn', ['reason']),
  'scan.started': spec('info', ['source']),
  'scan.done': spec('info', ['source', 'status']),
  'scan.failed': spec('warn', ['reason']),
  'bridge.started': spec('info', ['dir']),
  'bridge.failed': spec('warn', ['reason']),
  'ui.read.failed': spec('warn', ['path']),
  'error.caught': spec('error', ['where']),
  // 通用消息：`log.info/warn/error/debug('……')` 这类只给一句话的调用记成它，级别由调用决定。
  'log.message': spec('info'),
});

/** 截断一个字符串；超限时保留 `max-1` 个字符加一个省略号，结果长度正好是 max。 */
function clipText(value, max) {
  const text = value == null ? '' : String(value);
  const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : 0;
  if (limit === 0) return '';
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1) + '…';
}

/** 字段值嵌套深度的上限（防止一棵大树把一个字段撑爆）。 */
const MAX_DEPTH = 4;
/** 数组最多收几个元素（同上）。 */
const MAX_ITEMS = 50;

/**
 * 把一个任意值转成"一定能 JSON.stringify 的普通值"：
 * 先走一遍 JSON（顺带尊重 Date.toJSON、丢掉函数），失败（循环引用 / BigInt / 会抛的 getter）→ 转字符串。
 */
function plainOf(value) {
  try {
    const json = JSON.stringify(value);
    if (typeof json !== 'string') return String(value); // undefined / function / symbol
    return JSON.parse(json);
  } catch {
    return String(value); // 循环引用、BigInt、toJSON/getter 抛错
  }
}

/** 深度递归截断：字符串按 fieldValue 截，对象/数组有数量与深度上限。 */
function clipDeep(value, depth = 0) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string') return clipText(value, LIMITS.fieldValue);
  if (type === 'number' || type === 'boolean') return value;
  if (depth >= MAX_DEPTH) return clipText(String(value), LIMITS.fieldValue);
  if (Array.isArray(value)) {
    const out = [];
    const count = Math.min(value.length, MAX_ITEMS);
    for (let i = 0; i < count; i += 1) out.push(clipDeep(value[i], depth + 1));
    return out;
  }
  if (type === 'object') {
    const out = {};
    const keys = Object.keys(value);
    const count = Math.min(keys.length, LIMITS.fields);
    for (let i = 0; i < count; i += 1) out[keys[i]] = clipDeep(value[keys[i]], depth + 1);
    return out;
  }
  return clipText(String(value), LIMITS.fieldValue);
}

/** 一个字段值：先收口成可 JSON 序列化的普通值（循环引用/函数 → 字符串），再按上限截断。 */
function normalizeValue(value) {
  return clipDeep(plainOf(value), 0);
}

/** 规整 fields：不是对象 → `{}`；最多 `LIMITS.fields` 个键；每个值按上限截断。 */
function normalizeFields(fields) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return {};
  const out = {};
  let count = 0;
  for (const key of Object.keys(fields)) {
    if (count >= LIMITS.fields) break;
    out[String(key)] = normalizeValue(fields[key]);
    count += 1;
  }
  return out;
}

/** 当前时间（ISO 字符串）；理论上不会抛，兜一层只是不想让日志门面担心。 */
function nowIso() {
  try { return new Date().toISOString(); } catch { return ''; }
}

/**
 * 造一条事件。
 *
 * @param {string} name 事件名（事件表里有就取表里的级别；没有就是 `info` + 原样名字）
 * @param {string} message 一句话结论（按 `LIMITS.message` 截断）
 * @param {object} [fields] 结构化字段（只收可 JSON 序列化的值；循环引用/函数 → 字符串）
 * @param {object} [extras] 附加字段（`bootId`、`stack` 等）；值同样收口成可序列化
 * @returns {{ts:string, level:string, event:string, message:string, fields:object, bootId?:string}}
 */
function makeEvent(name, message, fields = {}, extras = {}) {
  const eventName = String(name == null ? 'unknown' : name);
  const known = Object.prototype.hasOwnProperty.call(EVENTS, eventName) ? EVENTS[eventName] : null;
  const event = {
    ts: nowIso(),
    level: known ? known.level : DEFAULT_LEVEL,
    event: eventName,
    message: clipText(message, LIMITS.message),
    fields: normalizeFields(fields),
  };

  // `bootId` 放在 extras 之前（与文档里的字段顺序一致）；其余 extras 逐个收口。
  try {
    if (extras && typeof extras === 'object') {
      if (extras.bootId != null) event.bootId = clipText(extras.bootId, LIMITS.fieldValue);
      for (const key of Object.keys(extras)) {
        if (key === 'bootId') continue;
        if (key === 'level') {
          if (LEVELS.includes(extras.level)) event.level = extras.level;
          continue;
        }
        if (key === 'stack') {
          event.stack = clipText(extras.stack, LIMITS.stack);
          continue;
        }
        event[key] = normalizeValue(extras[key]);
      }
    }
  } catch { /* 附加字段坏了不影响主字段：宁可少带，不丢这条 */ }

  return event;
}

/** 8 位小写字母数字的启动标识（一次插件启动一个，用来把日志按启动分组）。 */
function newBootId() {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  try {
    for (let i = 0; i < 8; i += 1) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  } catch { out = '00000000'; }
  return out;
}


// ===== log/memory-sink.js =====
// dsh-veneer —— 内存环形缓冲（客户端拿不到文件系统时的"最后 N 条"）
//
// 为什么必须有它（脚手架 log/README 的硬要求）：
//   · 客户端半边可能根本没有 fs 服务，日志写不进文件；
//   · 但界面要能显示"刚才发生了什么"（面板的调试行直接读 `logs(n)`）；
//   · 环形 = 有界：只留最近 N 条，写日志不会把内存吃光。
//
// 纪律：**永不抛**。日志自己坏了不许反过来影响业务流程。

/**
 * 造一个内存 sink（环形缓冲）。
 *
 * @param {number} [limit=200] 最多保留多少条；超了丢最旧的。非法值退回 200。
 * @returns {{write:(event:object)=>boolean, tail:(n?:number)=>object[], clear:()=>void, size:()=>number}}
 */
function createMemorySink(limit = 200) {
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 200;
  let buffer = [];

  return {
    /**
     * 收一条事件。只收对象（数组不算「一条日志」）；超上限丢最旧的。
     * @param {object} event
     * @returns {boolean} 是否收下
     */
    write(event) {
      try {
        if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
        buffer.push(event);
        if (buffer.length > cap) buffer.splice(0, buffer.length - cap);
        return true;
      } catch {
        return false;
      }
    },

    /**
     * 取最近 n 条（**旧 → 新**，与写入顺序一致；面板直接按这个顺序显示）。
     * @param {number} [n=20]
     * @returns {object[]}
     */
    tail(n = 20) {
      try {
        const count = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
        if (count === 0) return [];
        return buffer.slice(-count);
      } catch {
        return [];
      }
    },

    /** 清空。 */
    clear() {
      try { buffer = []; } catch { /* 清不掉也不许抛 */ }
    },

    /** 当前条数。 */
    size() {
      try { return buffer.length; } catch { return 0; }
    },
  };
}


// ===== log/logger.js =====
// dsh-veneer —— 日志门面（一处收口：内存环 / 宿主 logger / 文件 sink）
//
// 2026-11-22：旧的"系统临时目录 sink"（`<tmp>/dsh-veneer-host.log`）删掉了。原因：
//   · 它 import 了 `node:fs`，客户端半边没法用；
//   · 它绕过了脚手架规定的 `<工作区>/.dsh-veneer/veneer.log`，排查时要两处找。
// 现在分三层：
//   ① **内存环形缓冲一直在**（默认 200 条）：客户端拿不到文件系统时，界面调试行读 `logs(n)`；
//   ② **宿主 logger 有就同时转过去**：旧行为不变（旧调用点只调 `log.info/warn/error`）；
//   ③ **文件 sink 由装配层后挂**：`attachFileSink(sink)` 时把内存里已有事件按序补写一次，
//      之后的新事件实时写——不重复写。
//
// 兼容：`createLog(hostLogger)` 只有旧参数时 = memory + 宿主 logger，**不写任何文件、不产生临时文件**。
// 纪律：日志自己坏了不许抛（宿主 logger 抛、console 都没有、sink 抛，都一样）。
//
// 本文件不 import `node:fs`：写文件在 `log/file-sink.js`，fs 是注入的。




/** `info/warn/error/debug('……')` 这类只给一句话的调用，事件名统一记成它（级别由调用决定）。 */
const MESSAGE_EVENT = 'log.message';

/**
 * 造一个日志口。
 *
 * @param {object|null} hostLogger 宿主 logger（有 `info/warn/error/debug` 就用；缺失/抛错退控制台）
 * @param {object} [options]
 * @param {number} [options.memoryLimit=200] 内存环形缓冲上限
 * @param {string} [options.bootId] 启动标识（不传自动生成一个 8 位）
 * @returns {{
 *   debug:(message:string, fields?:object)=>object,
 *   info:(message:string, fields?:object)=>object,
 *   warn:(message:string, fields?:object)=>object,
 *   error:(message:string, fields?:object)=>object,
 *   event:(name:string, message:string, fields?:object)=>object,
 *   logs:(n?:number)=>object[],
 *   attachFileSink:(sink:object)=>boolean,
 *   sinkStatus:()=>{attached:boolean, disabled:boolean, reason:string},
 *   flush:()=>void,
 * }}
 */
function createLog(hostLogger, options = {}) {
  const memoryLimit = (() => {
    try { return options && Number.isFinite(options.memoryLimit) ? options.memoryLimit : 200; } catch { return 200; }
  })();
  const bootId = (() => {
    try {
      if (options && typeof options.bootId === 'string' && options.bootId) return options.bootId;
    } catch { /* 读不到就用新生成的 */ }
    return newBootId();
  })();

  const memory = createMemorySink(memoryLimit);
  let fileSink = null;

  /** 转给宿主 logger；缺失或抛错都退控制台；控制台也没有就放弃。 */
  function forward(level, text) {
    try {
      const host = hostLogger;
      if (host) {
        const fn = host[level];
        if (typeof fn === 'function') {
          fn.call(host, text);
          return;
        }
      }
    } catch { /* 宿主 logger 坏了：退控制台 */ }
    try {
      if (typeof console === 'undefined' || !console) return;
      let fn = null;
      if (level === 'warn') fn = console.warn;
      else if (level === 'error') fn = console.error;
      else if (level === 'debug') fn = console.debug || console.info;
      else fn = console.info;
      if (typeof fn === 'function') fn.call(console, text);
    } catch { /* 控制台也没有：放弃 */ }
  }

  /** 写进文件 sink（未挂 / 已禁用 / sink 抛错都只是少一条，不影响别处）。 */
  function writeSink(event) {
    try {
      if (!fileSink || typeof fileSink.write !== 'function') return;
      fileSink.write(event);
    } catch { /* sink 自己的异常不该掀翻日志 */ }
  }

  /** 一条事件的完整路径：内存 → 宿主 → 文件 sink。 */
  function emit(event, hostText) {
    try { memory.write(event); } catch { /* 内存环承诺不抛；这里再兜一层 */ }
    forward(event.level, hostText);
    writeSink(event);
  }

  /** 纯文本调用（debug/info/warn/error）。 */
  function plain(level, message, fields) {
    let event;
    try {
      event = makeEvent(MESSAGE_EVENT, message, fields, { level, bootId });
    } catch {
      event = { ts: '', level, event: MESSAGE_EVENT, message: String(message == null ? '' : message), fields: {} };
    }
    emit(event, '[veneer] ' + event.message);
    return event;
  }

  /** 具名事件（级别与必带字段看 `log/schema.js` 的 `EVENTS`）。 */
  function named(name, message, fields) {
    let event;
    try {
      event = makeEvent(name, message, fields, { bootId });
    } catch {
      event = { ts: '', level: 'info', event: String(name), message: String(message == null ? '' : message), fields: {} };
    }
    emit(event, '[veneer] ' + event.event + ': ' + event.message);
    return event;
  }

  /** 取最近 n 条**对象**（旧 → 新；面板调试行用）。 */
  function logs(n = 20) {
    try { return memory.tail(n); } catch { return []; }
  }

  /** 挂文件 sink：把内存里已有的事件**按序补写一次**；之后新事件实时写。 */
  function attachFileSink(sink) {
    try {
      if (!sink || typeof sink.write !== 'function') return false;
      if (sink === fileSink) return true; // 同一个 sink 重复挂：不重复补写
      fileSink = sink;
      const history = memory.tail(memory.size());
      for (const event of history) {
        try { sink.write(event); } catch { /* 补写失败不影响之后的事件 */ }
      }
      return true;
    } catch {
      return false;
    }
  }

  /** 文件 sink 的状态：没挂时 attached=false；挂了再看 disabled/reason。 */
  function sinkStatus() {
    try {
      const attached = !!fileSink;
      let disabled = false;
      let reason = '';
      if (attached) {
        disabled = !!fileSink.disabled;
        if (fileSink.reason) reason = String(fileSink.reason);
      }
      return { attached, disabled, reason };
    } catch {
      return { attached: false, disabled: false, reason: '' };
    }
  }

  /** 让文件 sink 收尾（目前同步写，主要用于统一接口；失败也不抛）。 */
  function flush() {
    try {
      if (fileSink && typeof fileSink.flush === 'function') fileSink.flush();
    } catch { /* 收尾失败不反噬业务 */ }
  }

  return {
    debug: (message, fields) => plain('debug', message, fields),
    info: (message, fields) => plain('info', message, fields),
    warn: (message, fields) => plain('warn', message, fields),
    error: (message, fields) => plain('error', message, fields),
    event: named,
    logs,
    attachFileSink,
    sinkStatus,
    flush,
  };
}


// ===== ui/config-page.js =====
// dsh-veneer —— 插件页行配置面板（界面半边：v2「工作区 → 文件 → 缺项 → 勾选 → 沙箱物化修复」）
//
// 形态：`plugins.row.config`（插件管理页里 dsh-veneer 那一行的配置页）里的一块。
//
// 它做两件事（B 通道）：
//   ① **只读展示**：宿主开工作区时扫一次，面板读 `review/veneer-summary.json`（小）与
//      `review/veneer-state.json`（全量，`objects[]` 才有完整清单）；
//   ② **勾选修复**：勾出要修的对象 → `form.mutate` 把 `fixRequest`（JSON 字符串）写进**插件配置**
//      → 宿主读到后发起 UAC 提权进程（提权进程写 `.dsh-veneer/fix-result.json`）→ 面板轮询结果、
//      据实显示成功/失败、然后重读报告刷新清单。
//
// 为什么走"配置文件"而不是自己的 RPC（查实过，别再试）：
//   · 浏览器侧没有写工作区文件的通道（`remote.workspaceFiles` 只有读）；
//   · 插件包没有 Typert 生成，界面拿不到自己的 RPC；
//   · 平台对行配置页给了 `form.mutate(ops, revision)`——`{op:'set', path:[...], value}` 是唯一稳定的写入口
//     （形状照抄 dsh-milieu 的 `saveDraft` / `saveWorkspaces`）。
//
// 纪律（都真踩过）：
//   · 组件签名是 `(props)`，**React 从 `props.React` 取**；缺了就返回 null（不要这时候调 hooks）；
//   · hooks 在组件顶部**无条件**调用（不能在 early return 之后）；
//   · **不读未声明的 ctx 服务**（真环境是代理，读未声明属性会抛，组件会整块消失）；
//   · 读文件用 `remote.workspaceFiles.read(sessionId, path, {}, signal)`（3 个业务参数 + signal）；
//   · 不写 DOM、不 import Harness 客户端包、样式只用 `--dsw-alias-*` token；
//   · **不假装成功**：读不到就说读不到，UAC 被取消 / 部分失败 / 超时都如实显示。



/** 客户端要注入的服务：只用远端命名空间（已声明过的），不碰别的。 */
const CLIENT_INJECT = ['slots', 'remote', 'remote.workspaceFiles'];

/** 小摘要的相对路径（宿主写在报告旁边；见 core/persist.js 的 `summaryRelOf`）。 */
const SUMMARY_REL = 'review/veneer-summary.json';

/** 宿主写的"多工作区扫描摘要"（每个被管工作区的 `.dsh-veneer/` 都有一份，面板读当前工作区那份）。 */
const AGGREGATE_REL = '.dsh-veneer/workspaces.json';
/** 每个工作区的缺项明细（单独一个文件；很大，按块读）。 */
const DETAILS_REL = '.dsh-veneer/workspaces-details.json';

/**
 * 宿主汇总（`.dsh-veneer/workspaces.json`）→ 面板行（按队列顺序，当前工作区标出来）。
 * 纯函数（测试直接调）。
 *
 * @param {object|null} aggregate `{version, updatedAt, workspaces:[{root,status,counts,scannedAt,reason}]}`
 * @param {string} [currentWorkspace]
 * @returns {Array<{root:string, text:string, tone:string, current:boolean}>}
 */
function workspaceStatusRowsOf(aggregate, currentWorkspace = '') {
  const items = aggregate && Array.isArray(aggregate.workspaces) ? aggregate.workspaces : [];
  const rows = [];
  for (const item of items) {
    if (!item || typeof item.root !== 'string' || !item.root) continue;
    const counts = item.counts && typeof item.counts === 'object' ? item.counts : {};
    const scanned = item.scannedAt ? timestampText(item.scannedAt) : '';
    const current = !!currentWorkspace && sameWorkspace(item.root, currentWorkspace);
    const status = String(item.status || 'unknown');
    let text = '';
    let tone = 'muted';
    if (status === 'ok') {
      text = '无缺项（检查 ' + (counts.checked || 0) + '）';
      tone = 'good';
    } else if (status === 'incomplete') {
      text = '缺 ' + (counts.missing || 0) + '（检查 ' + (counts.checked || 0) + '）';
      tone = 'warn';
    } else if (status === 'partial') {
      text = '部分失败：失败 ' + (counts.failed || 0) + (item.reason ? '；' + item.reason : '');
      tone = 'warn';
    } else if (status === 'root-absent') {
      text = '根归宿主（本插件不动手）' + (item.reason ? '：' + item.reason : '');
    } else if (status === 'root-unreadable') {
      text = item.reason ? String(item.reason) : '根 ACL 读不到（无法判断是否物化）';
      tone = 'warn';
    } else if (status === 'failed') {
      text = '扫描失败：' + (item.reason || '未知原因');
      tone = 'bad';
    } else if (status === 'unsupported') {
      text = '不支持（非 Windows）';
    } else {
      text = '状态：' + status;
    }
    rows.push({
      root: item.root,
      text: text + (scanned ? ' · ' + scanned : ''),
      tone,
      current,
    });
  }
  return rows;
}

/** 派发修复请求的配置字段（宿主 Config 里的 volatile 字段；面板只 `set`，不读）。 */
const FIX_REQUEST_KEY = 'fixRequest';

/** 提权进程写的结果文件（相对工作区根）。面板轮询它；**id 对得上才算本次结果**。 */
const FIX_RESULT_REL = '.dsh-veneer/fix-result.json';

/** 轮询间隔 / 最长等待（毫秒）。 */
const FIX_POLL_MS = 2000;
const FIX_TIMEOUT_MS = 120000;

/** 结果里最多列几个失败原因（再多就折叠成"还有 N 个"）。 */
const FIX_FAILURES_SHOWN = 5;

/** 配置页在 Slots 里的 key：`<包名>#<行 id>`（与 cordis.patch.yml 的行 id 一致）。 */
const SLOT_KEY = 'dsh-veneer#veneer';

/** 三项的名字（与 model/acl.js 的 ITEM 同词；面板只展示，不 import core）。 */
const ITEM_ORDER = ['cap', 'denyDC', 'label'];

/** 缺项的中文注解（鼠标悬浮显示；行内仍用报告里的原词）。 */
const ITEM_HINT = {
  cap: '工作区能力 ACE',
  denyDC: 'Everyone 拒删子项',
  label: 'Low 完整性标签',
};

/** 主题 token（只用 `--dsw-alias-*`；fallback 是主题缺失时的兜底）。 */
const TOKENS = {
  text: 'var(--dsw-alias-label-primary, #111)',
  muted: 'var(--dsw-alias-label-secondary, #555)',
  tertiary: 'var(--dsw-alias-label-tertiary, #666)',
  border: 'var(--dsw-alias-border-secondary, #d9d9d9)',
  bg: 'var(--dsw-alias-bg-elevated, #fff)',
  accent: 'var(--dsw-alias-bg-accent, #eef4ff)',
  good: 'var(--dsw-alias-label-success, #1a7f37)',
  warn: 'var(--dsw-alias-label-warning, #a15c00)',
  bad: 'var(--dsw-alias-label-danger, #cf222e)',
};

/** 报告 → 一行人话 + 颜色。 */
function describeResult(result) {
  if (!result || typeof result !== 'object') return { text: '还没查过', tone: 'muted' };
  const counts = result.counts || {};
  switch (result.status) {
    case 'ok':
      return { text: '物化完整：' + (counts.checked || 0) + ' 个对象三项都齐', tone: 'good' };
    case 'incomplete':
      return {
        text: '还缺 ' + (counts.missing || 0) + ' 个对象（checked ' + (counts.checked || 0)
          + ' / skipped ' + (counts.skipped || 0) + '）',
        tone: 'warn',
      };
    case 'root-absent':
      return {
        text: '工作区根上没有物化三项（' + ((result.rootMissing || []).join(', ') || '未知') + '）——这是宿主的活',
        tone: 'muted',
      };
    case 'root-unreadable':
      return {
        text: '根 ACL 读不到（' + (result.rootError || '未知原因') + '）：无法判断是否物化',
        tone: 'warn',
      };
    case 'partial': {
      const failed = counts.failed || 0;
      return { text: '扫不全（' + failed + ' 处失败），结论不完整', tone: 'warn' };
    }
    default:
      return { text: String(result.summary || '未知结论'), tone: 'muted' };
  }
}

/** 缺项明细（最多列 5 条，避免面板变成日志）。 */
function describeMissing(report) {
  const objects = (report && (Array.isArray(report.missing) ? report.missing
    : (Array.isArray(report.objects) ? report.objects : []))) || [];
  if (!objects.length) return [];
  const lines = objects.slice(0, 5).map((o) => {
    const missing = Array.isArray(o.missing) ? o.missing.join('/') : '';
    return (o.isDir ? '目录 ' : '文件 ') + String(o.path || '') + '  缺 ' + missing;
  });
  if (report && report.more > 0) lines.push('…还有 ' + report.more + ' 个');
  else if (objects.length > 5) lines.push('…还有 ' + (objects.length - 5) + ' 个');
  return lines;
}

/**
 * 从 `useSessions` 的快照里取 Session id（读文件必须带一个：Remote 的 `read` 是
 * `read(sessionId, path, range, signal)`，第一个参数是**会话身份**，用来解析工作区根）。
 * 真实形状是 `{ ids: SessionId[], byId, phase, projectionsBySession }`；这里只认 ids/byId 两种。
 */
function sessionIdsOf(snapshot, limit = 12) {
  if (!snapshot || typeof snapshot !== 'object') return [];
  const raw = Array.isArray(snapshot.ids)
    ? snapshot.ids
    : (snapshot.byId && typeof snapshot.byId === 'object' ? Object.keys(snapshot.byId) : []);
  return raw.filter((id) => typeof id === 'string' && id).slice(0, limit);
}

/**
 * 从 Remote 返回里取出文本；失败时给出人能看懂的原因。
 * 兼容：裸字符串 / `{text}` / `{content}` / `{ok:true,value:…}`（最多剥 3 层）/
 * `{ok:false,error}`（把 error 的 message 或 code 原样带出来）。
 * @returns {{text:string}|{error:string}}
 */
function extractText(response) {
  let current = response;
  const shapes = [];
  for (let depth = 0; depth < 4; depth += 1) {
    if (typeof current === 'string') return { text: current };
    if (!current || typeof current !== 'object') break;
    if (current.ok === false) {
      const error = current.error;
      if (typeof error === 'string' && error) return { error };
      if (error && typeof error.message === 'string' && error.message) return { error: error.message };
      if (error && typeof error.code === 'string' && error.code) return { error: error.code };
      return { error: 'ok=false（没有 error 详情）' };
    }
    if (typeof current.text === 'string') return { text: current.text };
    if (typeof current.content === 'string') return { text: current.content };
    shapes.push('{' + Object.keys(current).slice(0, 6).join(',') + '}');
    if (current.value !== undefined) { current = current.value; continue; }
    if (current.result !== undefined) { current = current.result; continue; }
    break;
  }
  return { error: '返回里没有文本（形状：' + (shapes.join(' → ') || typeof response) + '）' };
}

// ---------------------------------------------------------------------------
// 报告 → 工作区 / 对象（纯函数，方便离线测试与复用）
// ---------------------------------------------------------------------------

/** 工作区路径归一：分隔符统一成 `/`、去掉尾斜杠、忽略大小写（Windows 路径比较用）。 */
function normalizeWorkspacePath(path) {
  return String(path === null || path === undefined ? '' : path)
    .replace(/[\\/]+/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/** 两个工作区路径是不是同一个（正斜杠/反斜杠、尾斜杠不同也算同一个）。 */
function sameWorkspace(a, b) {
  const left = normalizeWorkspacePath(a);
  const right = normalizeWorkspacePath(b);
  return !!left && left === right;
}

/** 报告里的缺项对象清单（兼容摘要的 `missing[]`；去重、只认三项内的值）。 */
function objectsOf(report) {
  if (!report || typeof report !== 'object') return [];
  const list = Array.isArray(report.objects)
    ? report.objects
    : (Array.isArray(report.missing) ? report.missing : []);
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (!raw || typeof raw !== 'object' || typeof raw.path !== 'string' || !raw.path) continue;
    if (seen.has(raw.path)) continue;
    seen.add(raw.path);
    const missing = (Array.isArray(raw.missing) ? raw.missing : [])
      .filter((item) => ITEM_ORDER.includes(item));
    // 缺项为空的行不列：没有可修的东西，勾了也发不出请求（buildFixRequest 同样会滤掉）。
    if (!missing.length) continue;
    out.push({ path: raw.path, isDir: raw.isDir === true, missing });
  }
  return out;
}

/** 报告所属的工作区根（报告顶层 `root`；没有就给空串）。 */
function reportRootOf(report) {
  return report && typeof report.root === 'string' ? report.root : '';
}

/**
 * 按工作区分组（一个报告通常只有一个根；`workspaces[]` 是给将来多工作区报告留的）。
 * 返回 `[{ workspace, objects: [{path, isDir, missing}] }]`；保持报告里的顺序。
 */
function workspaceGroupsOf(report) {
  if (!report || typeof report !== 'object') return [];
  const groups = [];
  const root = reportRootOf(report);
  const rootObjects = objectsOf(report);
  if (root || rootObjects.length) groups.push({ workspace: root, objects: rootObjects });
  if (Array.isArray(report.workspaces)) {
    for (const item of report.workspaces) {
      if (!item || typeof item !== 'object') continue;
      const workspace = String(item.root || item.workspace || item.path || '');
      if (!workspace || (root && sameWorkspace(workspace, root))) continue;
      groups.push({ workspace, objects: objectsOf(item) });
    }
  }
  return groups;
}

/**
 * 配置里"要管的工作区"列表（`workspaces`）。**空数组 = 管平台全部工作区**（2026-11-23 简化后
 * 这是唯一的面向用户字段；面板「管理工作区」写它）。
 * @param {object|null} configValue `form.state.value`（完整配置对象）
 * @returns {string[]} 有效路径（能归一化不了的项跳过）
 */
function managedPathsOf(configValue) {
  if (!configValue || typeof configValue !== 'object') return [];
  const list = Array.isArray(configValue.workspaces) ? configValue.workspaces : [];
  const out = [];
  for (const item of list) {
    const path = item && typeof item === 'object' && typeof item.path === 'string' ? item.path.trim() : '';
    if (path) out.push(path);
  }
  return out;
}

/**
 * 平台工作区快照 → 路径列表（`useWorkspaces` 的 `snapshot.items`；去重、只留带路径的）。
 * @param {object|null} snapshot
 */
function platformPathsOf(snapshot) {
  const items = snapshot && Array.isArray(snapshot.items) ? snapshot.items : [];
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const raw = item.path || item.root || item.cwd || item.dir;
    const path = typeof raw === 'string' ? raw.trim() : '';
    if (!path) continue;
    if (out.some((existing) => sameWorkspace(existing, path))) continue;
    out.push(path);
  }
  return out;
}

/**
 * 造一个修复请求（写进 `fixRequest` 的内容；`request.id` 用来核对结果文件）。
 *
 * @param {string} workspace 工作区根（报告的 `root`）
 * @param {Array<{path:string, items:string[]}>} objects 勾选对象（只带缺的那几项）
 * @param {{now?:number, rand?:string}} [options] 测试口子（固定时间与随机段）
 * @returns {{version:1, id:string, workspace:string, objects:Array<{path:string, items:string[]}>}}
 */
function buildFixRequest(workspace, objects, options = {}) {
  const now = Number.isFinite(options && options.now) ? options.now : Date.now();
  const rand = options && typeof options.rand === 'string' && options.rand
    ? options.rand
    : Math.random().toString(36).slice(2, 8);
  const list = (Array.isArray(objects) ? objects : []).map((object) => {
    const item = object && typeof object === 'object' ? object : {};
    const path = typeof item.path === 'string' ? item.path : '';
    const items = (Array.isArray(item.items) ? item.items : []).filter((name) => ITEM_ORDER.includes(name));
    return { path, items };
  }).filter((object) => object.path && object.items.length);
  return {
    version: 1,
    id: 'fix-' + now + '-' + rand,
    workspace: typeof workspace === 'string' ? workspace : String(workspace || ''),
    objects: list,
  };
}

/** 数字字段收口（`undefined` / 非数字 → null，不把 `0` 吃掉）。 */
function numberField(value) {
  if (value === null || value === undefined) return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

/**
 * 把提权进程写的 `fix-result.json` 收成一个稳定形状（宿主/脚本的字段名可能略有出入，都认）。
 *
 * 期望形状（同时是给宿主侧的契约）：
 *   `{ version:1, id:'fix-…', ok:true, total:N, success:N, failed:N,
 *      failures:[{ path, items?, reason }], cancelled?:true, reason?:'' }`
 * @returns {{id:string, ok:boolean, cancelled:boolean, total:number, success:number,
 *   failed:number, failures:{path:string, reason:string}[], reason:string}}
 */
function summarizeFixResult(result) {
  const r = result && typeof result === 'object' ? result : {};
  const id = String(r.id || r.requestId || r.request_id || '');
  const status = String(r.status || '');
  const reason = String(r.reason || r.message || r.error || '');
  const results = Array.isArray(r.results) ? r.results : [];
  const okFromResults = results.filter((x) => x && (x.ok === true || x.success === true)).length;
  const badFromResults = results.filter((x) => x && x.ok === false);
  const rawFailures = Array.isArray(r.failures)
    ? r.failures
    : (Array.isArray(r.failedObjects) ? r.failedObjects
      : (Array.isArray(r.errors) ? r.errors : badFromResults));
  const failures = rawFailures.map((entry) => {
    if (typeof entry === 'string') return { path: '', reason: entry };
    const item = entry && typeof entry === 'object' ? entry : {};
    return {
      path: String(item.path || item.object || ''),
      reason: String(item.reason || item.error || item.message || '（没有原因）'),
    };
  }).filter((entry) => entry.path || entry.reason);
  const success = numberField(r.success) ?? numberField(r.okCount) ?? numberField(r.succeeded) ?? okFromResults;
  const failed = numberField(r.failed) ?? numberField(r.failCount) ?? numberField(r.failedCount) ?? failures.length;
  const total = numberField(r.total) ?? numberField(r.count)
    ?? (success + failed > 0 ? success + failed : results.length);
  const cancelled = r.cancelled === true || r.canceled === true || r.userCancelled === true
    || status === 'cancelled' || status === 'canceled' || status === 'user-cancelled'
    || (!(r.ok === true) && /cancel|取消/i.test(reason));
  let ok = r.ok === true || status === 'ok' || status === 'done' || status === 'fixed';
  if (!ok && r.ok === undefined && status === '' && !cancelled) ok = total > 0 && failed === 0;
  if (cancelled) ok = false;
  return { id, ok, cancelled, total, success, failed, failures, reason };
}

/** 修复结果 → 一行人话 + 颜色（面板与离线测试共用）。 */
function describeFixResult(summary) {
  if (!summary || typeof summary !== 'object') return { text: '没有修复结果', tone: 'muted' };
  if (summary.cancelled) {
    return {
      text: '修复未执行：用户取消了 UAC 授权（没有改动任何对象的 ACL，也没有重试）',
      tone: 'warn',
    };
  }
  const total = summary.total || (summary.success + summary.failed) || 0;
  if (summary.ok && summary.failed === 0) {
    return { text: '修复完成：成功 ' + summary.success + ' / ' + total, tone: 'good' };
  }
  if (summary.failed > 0) {
    return {
      text: '修复部分失败：成功 ' + summary.success + '，失败 ' + summary.failed + '（共 ' + total + '）',
      tone: 'bad',
    };
  }
  return {
    text: '修复结果未知（结果文件既没给成功数也没给失败数）'
      + (summary.reason ? '：' + summary.reason : ''),
    tone: 'warn',
  };
}

/** 毫秒 → 本地时间文本（读不到时间就给空串）。 */
function timestampText(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  try { return new Date(value).toLocaleString(); } catch { return ''; }
}

/** 等一会儿（轮询用；浏览器里一定有 setTimeout）。 */
function waitMs(ms) {
  return new Promise((resolve) => {
    try { setTimeout(resolve, ms); } catch { resolve(); }
  });
}

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------

/** 页面样式（只用主题 token；布局是行内 style，不写 DOM、不引样式表）。 */
const styles = {
  root: { display: 'flex', flexDirection: 'column', gap: 10, font: 'inherit', color: TOKENS.text },
  card: { border: '1px solid ' + TOKENS.border, borderRadius: 8, padding: '10px 12px', background: TOKENS.bg },
  title: { fontWeight: 600, fontSize: 14 },
  title2: { fontWeight: 600, fontSize: 12 },
  wsList: { display: 'flex', flexDirection: 'column', gap: '2px', margin: '6px 0' },
  wsOption: { display: 'flex', alignItems: 'center', gap: '8px', padding: '3px 2px', fontSize: '13px', cursor: 'pointer' },
  wsPath: { overflowWrap: 'anywhere' },
  aggRow: { display: 'flex', alignItems: 'baseline', gap: '8px', padding: '2px 0', fontSize: '12px', flexWrap: 'wrap' },
  itemReadonly: { display: 'flex', alignItems: 'center', gap: '6px', padding: '2px 4px', opacity: 0.7, fontSize: '12px' },
  itemReadonlyRow: { display: 'flex', alignItems: 'center', gap: '6px', padding: '2px 0', opacity: 0.65, fontSize: '12px' },
  wsBlock: { marginBottom: '10px' },
  treeRow: { display: 'flex', alignItems: 'center', gap: '4px' },
  caret: { background: 'transparent', border: 'none', cursor: 'pointer', width: 18, padding: 0, color: 'inherit', font: 'inherit' },
  caretSpacer: { display: 'inline-block', width: 18 },
  partialMark: { color: TOKENS.warn, fontSize: 12 },
  dialogBackdrop: { position: 'fixed', inset: '0', zIndex: 2147483000, background: 'rgba(0,0,0,0.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px' },
  dialog: { width: 'min(560px, calc(100vw - 48px))', maxHeight: 'min(640px, calc(100vh - 48px))', overflow: 'auto', background: TOKENS.bg, color: TOKENS.text, border: '1px solid ' + TOKENS.border, borderRadius: 10, padding: '14px 16px', boxShadow: '0 8px 24px rgba(0,0,0,0.25)' },
  dialogTitle: { fontSize: '15px', fontWeight: 600, marginBottom: '6px' },
  dialogFoot: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '8px', marginTop: '8px' },
  muted: { color: TOKENS.muted, fontSize: 12, margin: 0 },
  tertiary: { color: TOKENS.tertiary, fontSize: 12 },
  row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', margin: '4px 0' },
  button: {
    cursor: 'pointer', padding: '4px 12px', borderRadius: 6,
    border: '1px solid ' + TOKENS.border, background: TOKENS.accent,
    color: 'inherit', font: 'inherit',
  },
  primary: { fontWeight: 600 },
  disable: { opacity: 0.6, cursor: 'not-allowed' },
  warnBox: {
    border: '1px solid ' + TOKENS.warn, borderRadius: 6, padding: '4px 8px',
    color: TOKENS.warn, fontSize: 12, margin: '4px 0',
  },
  list: { display: 'flex', flexDirection: 'column', gap: 2, maxHeight: 340, overflow: 'auto', marginTop: 6 },
  groupHead: {
    display: 'flex', alignItems: 'center', gap: 8, padding: '4px 2px 2px',
    borderBottom: '1px solid ' + TOKENS.border, color: TOKENS.muted, fontSize: 12,
    fontFamily: 'monospace', overflowWrap: 'anywhere', wordBreak: 'break-all',
  },
  item: { display: 'flex', alignItems: 'center', gap: 8, padding: '2px 2px', fontSize: 12, cursor: 'pointer' },
  kindTag: { color: TOKENS.tertiary, fontSize: 11, whiteSpace: 'nowrap' },
  pathText: {
    fontFamily: 'monospace', fontSize: 12, flex: '1 1 220px', minWidth: 0,
    overflowWrap: 'anywhere', wordBreak: 'break-all', color: TOKENS.text,
  },
  badge: {
    padding: '0 4px', borderRadius: 4, border: '1px solid ' + TOKENS.warn,
    color: TOKENS.warn, fontSize: 11, whiteSpace: 'nowrap',
  },
  failList: { display: 'flex', flexDirection: 'column', gap: 2, margin: '4px 0' },
  failLine: { color: TOKENS.bad, fontSize: 12, overflowWrap: 'anywhere', wordBreak: 'break-all' },
  diag: {
    fontSize: 11, color: TOKENS.muted, whiteSpace: 'pre-wrap', margin: 0,
    maxHeight: 120, overflow: 'auto', fontFamily: 'monospace',
  },
  tried: {
    fontSize: 11, color: TOKENS.muted, whiteSpace: 'pre-wrap', margin: 0,
    fontFamily: 'monospace',
  },
};

/** tone 词 → 颜色 token。 */
function toneColor(tone) {
  if (tone === 'good') return TOKENS.good;
  if (tone === 'warn') return TOKENS.warn;
  if (tone === 'bad') return TOKENS.bad;
  return TOKENS.muted;
}

/** 列表的一行：复选框 + 目录/文件 + 路径 + 缺项（`cap` / `denyDC` / `label`）。 */
function buildItemRow(e, object, selectedSet, busy, onToggle) {
  const badges = object.missing.map((item) => e('span', {
    key: 'm:' + item,
    style: styles.badge,
    title: ITEM_HINT[item] || item,
  }, item));
  return e('label', {
    key: object.path,
    style: styles.item,
    title: object.path,
  }, [
    e('input', {
      key: 'cb',
      type: 'checkbox',
      checked: selectedSet.has(object.path),
      disabled: !!busy,
      onChange: () => onToggle(object.path),
    }),
    e('span', { key: 'kind', style: styles.kindTag }, object.isDir ? '目录' : '文件'),
    e('span', { key: 'path', style: styles.pathText }, object.path),
    ...badges,
  ]);
}

// ---------------------------------------------------------------------------
// 缺项对象 → 目录树（2026-11-23 主人要求：按工作区收起 / 有层级 / 父子三态联动）
// ---------------------------------------------------------------------------

/**
 * 勾选路径 → 按工作区拆的修复请求素材（多工作区一起提交时，宿主按 workspace 路由）。
 *
 * @param {object|null} details
 * @param {string} currentWorkspace
 * @param {Set<string>|string[]} selectedPaths
 * @param {Array<{path:string, missing:string[], isDir:boolean}>} [fallbackObjects] 明细读不到时用当前工作区的对象
 * @returns {Array<{workspace:string, objects:Array<{path:string, missing:string[], isDir:boolean}>}>}
 */
function fixGroupsOf(details, currentWorkspace, selectedPaths, fallbackObjects = []) {
  const selected = selectedPaths instanceof Set ? selectedPaths : new Set(Array.isArray(selectedPaths) ? selectedPaths : []);
  const groupsNow = workspacesDetailGroups(details, currentWorkspace);
  const list = groupsNow.some((group) => group.objects.length)
    ? groupsNow
    : (Array.isArray(fallbackObjects) && fallbackObjects.length && currentWorkspace
      ? [{ workspace: currentWorkspace, objects: fallbackObjects }]
      : []);
  return list
    .map((group) => ({
      workspace: group.workspace,
      objects: group.objects.filter((object) => selected.has(object.path)),
    }))
    .filter((group) => group.objects.length > 0);
}

/**
 * 宿主明细文件（所有工作区的缺项对象）→ 按工作区分组，当前工作区可勾选。
 *
 * @param {object|null} details `workspaces-details.json` 解析结果
 * @param {string} [currentWorkspace]
 * @returns {Array<{workspace:string, current:boolean, status:string, objects:Array<{path:string, missing:string[], isDir:boolean}>}>}
 */
function workspacesDetailGroups(details, currentWorkspace = '') {
  const items = details && Array.isArray(details.workspaces) ? details.workspaces : [];
  const groups = [];
  for (const item of items) {
    if (!item || typeof item.root !== 'string' || !item.root) continue;
    const objects = [];
    for (const obj of Array.isArray(item.objects) ? item.objects : []) {
      if (!obj || typeof obj.path !== 'string' || !obj.path) continue;
      objects.push({
        path: obj.path,
        missing: (Array.isArray(obj.items) ? obj.items : []).filter((name) => ITEM_ORDER.includes(name)),
        isDir: !!obj.isDir,
      });
    }
    groups.push({
      workspace: item.root,
      current: !!currentWorkspace && sameWorkspace(item.root, currentWorkspace),
      status: typeof item.status === 'string' ? item.status : '',
      objects,
    });
  }
  return groups;
}
function pathSegmentsOf(rootPath, objectPath) {
  const root = String(rootPath || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const full = String(objectPath || '').replace(/\\/g, '/');
  const lower = full.toLowerCase();
  let rel;
  if (root && lower.startsWith(root + '/')) rel = full.slice(root.length + 1);
  else rel = full.replace(/^[A-Za-z]:\//, '');
  return rel.split('/').filter(Boolean);
}

/**
 * 把缺项对象列表变成目录树（根节点 = 工作区）。
 *
 * @param {string} rootPath 工作区根
 * @param {Array<{path:string, missing:string[], isDir?:boolean}>} objects
 * @returns {{name:string, path:string, isDir:boolean, object:object|null, children:Array}}
 */
function buildObjectTree(rootPath, objects) {
  const root = {
    name: String(rootPath || ''), path: String(rootPath || ''), isDir: true, object: null, children: [],
  };
  const byKey = new Map();
  byKey.set('', root);
  /** 按相对键取/建目录节点（同一个键只建一次）。 */
  const ensureDir = (key, name, parent) => {
    let node = byKey.get(key);
    if (!node) {
      node = {
        name,
        path: parent.path.replace(/[\\/]+$/, '') + '\\' + name,
        isDir: true,
        object: null,
        children: [],
      };
      parent.children.push(node);
      byKey.set(key, node);
    }
    return node;
  };
  for (const obj of Array.isArray(objects) ? objects : []) {
    if (!obj || typeof obj.path !== 'string' || !obj.path) continue;
    const segments = pathSegmentsOf(rootPath, obj.path);
    if (!segments.length) continue;
    let key = '';
    let parent = root;
    for (let index = 0; index < segments.length; index += 1) {
      const nextKey = key ? key + '/' + segments[index] : segments[index];
      const last = index === segments.length - 1;
      const node = ensureDir(nextKey, segments[index], parent);
      if (last) {
        // 目录本身也可能是一个缺项对象（例如缺项的是 lab 这个目录）——保留它的 object。
        node.object = obj;
      }
      parent = node;
      key = nextKey;
    }
  }
  return root;
}

/** 一个节点下的所有**缺项对象**路径（目录节点 = 它自己 + 它下面所有文件）。 */
function collectLeafPaths(node) {
  const out = [];
  const walk = (item) => {
    if (!item) return;
    for (const child of item.children || []) walk(child);
    if (item.object) out.push(item.object.path);
  };
  walk(node);
  return out;
}

/**
 * 一个节点当前的三态：`on`（全选）/ `partial`（部分）/ `off`（没选）。
 * @returns {'on'|'partial'|'off'}
 */
function treeCheckState(node, selectedSet) {
  const leaves = collectLeafPaths(node);
  if (!leaves.length) return 'off';
  let on = 0;
  for (const path of leaves) if (selectedSet && selectedSet.has(path)) on += 1;
  if (on === 0) return 'off';
  return on === leaves.length ? 'on' : 'partial';
}

/**
 * 点一个节点后的新选择：
 *   · 已全选 → 取消它下面全部文件；
 *   · 否则（off/partial）→ 把它下面全部文件选上。
 * 目录被勾选 = 它下面所有缺项对象都会物化（请求里带的是展开后的文件）。
 *
 * @param {object} node
 * @param {Set<string>|string[]} selectedSet
 * @returns {string[]} 新的已选文件路径数组
 */
function toggleTreeSelection(node, selectedSet) {
  const set = selectedSet instanceof Set ? new Set(selectedSet) : new Set(Array.isArray(selectedSet) ? selectedSet : []);
  const state = treeCheckState(node, set);
  const leaves = collectLeafPaths(node);
  if (state === 'on') for (const path of leaves) set.delete(path);
  else for (const path of leaves) set.add(path);
  return Array.from(set);
}
function workspacesValueOf(draft, paths) {
  const list = (Array.isArray(draft) ? draft : []).filter((path) => typeof path === 'string' && path);
  const all = Array.isArray(paths) ? paths : [];
  const allSelected = all.length > 0 && all.every((path) => list.some((item) => sameWorkspace(item, path)));
  return allSelected ? [] : list.map((path) => ({ path }));
}

/**
 * 「管理工作区」弹窗（2026-11-23 主人定：**关掉弹窗时写配置**，不再要单独的保存按钮）。
 * 纯渲染；草稿与保存都在 `Panel` 的 hooks 里。
 */
function buildWorkspaceDialog(R, model) {
  const e = R.createElement;
  const wsModel = (model && model.workspaces) || {};
  const handlers = (model && model.handlers) || {};
  const paths = Array.isArray(wsModel.paths) ? wsModel.paths : [];
  const draft = Array.isArray(wsModel.draft) ? wsModel.draft : [];
  const saving = !!wsModel.saving;
  const body = [];
  body.push(e('div', { key: 'd', style: styles.muted },
    '勾选的工作区会被主动检查；全勾 = 管平台全部（含以后新建的）。关掉这个弹窗时写配置。'));
  if (!paths.length) {
    body.push(e('div', { key: 'empty', style: styles.tertiary },
      '平台工作区表还没读到（或平台没有工作区）；这只是清单读不到，不影响已有报告。'));
  } else {
    body.push(e('div', { key: 'list', style: styles.wsList }, paths.map((path) => e('label', {
      key: 'w:' + path,
      style: styles.wsOption,
    },
    e('input', {
      type: 'checkbox',
      checked: draft.some((item) => sameWorkspace(item, path)),
      disabled: saving,
      onChange: () => { if (typeof handlers.toggleWorkspace === 'function') handlers.toggleWorkspace(path); },
    }),
    e('span', { style: styles.wsPath }, path)))));
  }
  return e('div', { key: 'wsDialog', style: styles.dialogBackdrop },
    e('div', { role: 'dialog', 'aria-label': '管理工作区', style: styles.dialog },
      e('div', { key: 't', style: styles.dialogTitle }, '管理工作区'),
      ...body,
      e('div', { key: 'foot', style: styles.dialogFoot }, [
        e('span', { key: 'hint', style: styles.tertiary }, saving ? '保存中…' : (wsModel.text || '')),
        e('button', {
          key: 'close',
          type: 'button',
          style: { ...styles.button, ...(saving ? styles.disable : {}) },
          disabled: saving || typeof handlers.closeWorkspaces !== 'function',
          onClick: handlers.closeWorkspaces,
        }, '关闭'),
      ])));
}

/** 把面板的所有事实画成一棵树（纯函数；hooks 与异步都在外面）。 */
function buildTree(R, model) {
  const e = R.createElement;
  const view = model.view || {};
  const picks = model.picks || {};
  const fix = model.fix || {};
  const groups = Array.isArray(model.groups) ? model.groups : [];
  const objects = Array.isArray(model.objects) ? model.objects : [];
  const handlers = model.handlers || {};
  const selectedSet = new Set(Array.isArray(picks.selected) ? picks.selected : []);
  const busy = fix.phase === 'requesting' || fix.phase === 'fixing';
  const report = view.report || null;
  const summary = view.summary || null;
  const counts = (report && report.counts) || (summary && summary.counts) || {};
  const missingItems = report && report.missingItems && typeof report.missingItems === 'object'
    ? report.missingItems : null;
  const scannedAt = timestampText(report ? report.scannedAt : (summary ? summary.scannedAt : null));

  const children = [];

  children.push(e('div', { key: 'title', style: styles.title }, '沙箱物化修复（检查 → 勾选 → 修复）'));
  children.push(e('div', { key: 'desc', style: styles.muted },
    '宿主在打开工作区时只读扫描一次；这里列出缺项对象，勾选后点底部的「沙箱物化修复」，'
    + '由宿主发起一次 UAC 提权进程只修勾选项（插件自己不改 ACL）。'));

  // ---- 状态卡：重读按钮 + 状态 + 来源/时间 + 当前工作区 ----
  const statusChildren = [];
  statusChildren.push(e('div', { key: 'row', style: styles.row }, [
    e('button', {
      key: 'rescan',
      type: 'button',
      style: { ...styles.button, ...(busy ? styles.disable : {}) },
      disabled: !!busy,
      title: '让宿主重新扫描（重操作：后台逐个工作区重扫；结果由 5 秒自动刷新读回）',
      onClick: handlers.rescan,
    }, '重新扫描'),
    e('span', { key: 'status', style: { ...styles.muted, color: toneColor(view.tone) } }, String(view.text || '')),
  ]));
  const sourceParts = [];
  if (view.from) sourceParts.push('来源：' + view.from);
  if (scannedAt) sourceParts.push('扫描于 ' + scannedAt);
  if (sourceParts.length) {
    statusChildren.push(e('div', { key: 'source', style: styles.tertiary }, sourceParts.join('；')));
  }
  const countParts = [];
  if (!report && summary) countParts.push('摘要只带前 5 条缺项（完整清单要读全量报告）');
  if (counts.checked !== undefined) {
    countParts.push('检查 ' + (counts.checked || 0)
      + ' / 缺项 ' + (counts.missing || 0)
      + ' / 跳过 ' + (counts.skipped || 0)
      + ' / 失败 ' + (counts.failed || 0));
  }
  if (missingItems) {
    countParts.push('缺项分布：' + ITEM_ORDER.map((item) => item + ' ' + (missingItems[item] || 0)).join(' / '));
  }
  if (countParts.length) {
    statusChildren.push(e('div', { key: 'counts', style: styles.tertiary }, countParts.join('；')));
  }
  statusChildren.push(e('div', { key: 'workspace', style: styles.tertiary },
    '当前工作区：' + (model.currentWorkspace || '（报告里没有 root 字段）')));
  children.push(e('div', { key: 'statusCard', style: styles.card }, statusChildren));

  // ---- 管理工作区（R-13：唯一字段 workspaces；空列表 = 管平台全部） ----
  // 卡片只放入口与摘要；勾选在**弹窗**里做（2026-11-23 主人定：关掉弹窗时写配置）。
  const wsModel = model.workspaces || {};
  const wsChildren = [];
  wsChildren.push(e('div', { key: 'h', style: styles.title2 }, '管理工作区'));
  wsChildren.push(e('div', { key: 'd', style: styles.muted },
    '勾选的工作区会被主动检查（会话首条消息扫描、有缺项弹窗）。全勾 = 管平台全部（含以后新建的）；'
    + '在弹窗里勾选、关掉弹窗时写配置；面板展示的仍是上次检查的结果。'));
  wsChildren.push(e('div', { key: 'row', style: styles.row }, [
    e('button', {
      key: 'open',
      type: 'button',
      style: { ...styles.button, ...(wsModel.saving ? styles.disable : {}) },
      disabled: !!wsModel.saving || typeof handlers.openWorkspaces !== 'function',
      onClick: handlers.openWorkspaces,
    }, '管理工作区…'),
    e('span', { key: 'hint', style: styles.tertiary }, wsModel.text
      || (wsModel.allMode ? '当前：管平台全部工作区' : '当前：管 ' + wsModel.managedCount + ' 个')),
  ]));
  children.push(e('div', { key: 'wsCard', style: styles.card }, wsChildren));

  // ---- 各工作区扫描结果（宿主汇总；队列顺序） ----
  const aggRows = workspaceStatusRowsOf(model.aggregate, model.currentWorkspace);
  const aggChildren = [];
  aggChildren.push(e('div', { key: 'h', style: styles.title2 }, '各工作区扫描结果'));
  aggChildren.push(e('div', { key: 'd', style: styles.muted },
    '宿主按队列逐个扫描，这里是每个工作区**最近一次**的结果（"上次检查"，不实时刷新）。'
    + '▶ = 当前工作区。'));
  if (aggRows.length) {
    aggChildren.push(e('div', { key: 'list', style: styles.wsList }, aggRows.map((row) => e('div', {
      key: 'agg:' + row.root,
      style: styles.aggRow,
    },
    e('span', { key: 'path', style: styles.wsPath }, (row.current ? '▶ ' : '') + row.root),
    e('span', { key: 'status', style: { color: toneColor(row.tone) } }, row.text)))));
  } else {
    aggChildren.push(e('div', { key: 'empty', style: styles.tertiary },
      '还没有汇总（宿主还没上报扫描结果，或宿主是旧版本）。'));
  }
  children.push(e('div', { key: 'aggCard', style: styles.card }, aggChildren));
  if (wsModel.open) children.push(buildWorkspaceDialog(R, model));

  // ---- 勾选清单：按工作区的目录树（当前工作区可勾选；其它可展开看，只读）----
  const detailGroups = (Array.isArray(model.detailGroups) ? model.detailGroups : [])
    .filter((group) => group && group.objects && group.objects.length > 0);
  if (detailGroups.length > 0) {
    const currentGroup = detailGroups.find((group) => group.current) || null;
    const allLeaves = [];
    for (const group of detailGroups) {
      allLeaves.push(...collectLeafPaths(buildObjectTree(group.workspace, group.objects)));
    }
    const selectedCount = allLeaves.filter((path) => selectedSet.has(path)).length;
    const selectChildren = [];
    selectChildren.push(e('div', { key: 'head', style: styles.row }, [
      e('span', { key: 'stat', style: styles.title2 }, '已选 ' + selectedCount + ' / 共 ' + allLeaves.length + ' 个缺项对象'),
      e('button', {
        key: 'all',
        type: 'button',
        style: { ...styles.button, ...(busy || selectedCount === allLeaves.length ? styles.disable : {}) },
        disabled: !!busy || selectedCount === allLeaves.length,
        onClick: handlers.selectAll,
      }, '全选'),
      e('button', {
        key: 'none',
        type: 'button',
        style: { ...styles.button, ...(busy || selectedCount === 0 ? styles.disable : {}) },
        disabled: !!busy || selectedCount === 0,
        onClick: handlers.selectNone,
      }, '全不选'),
      e('span', { key: 'hint', style: styles.tertiary },
        '所有工作区都能勾选；提交后宿主按工作区各自弹一次 UAC。勾目录 = 它下面所有缺项一起修'),
    ]));
    const renderNode = (node, depth) => {
      if (!node) return null;
      const leaf = !!node.object;
      const state = treeCheckState(node, selectedSet);
      const open = model.treeOpen ? model.treeOpen[node.path] !== false : true;
      const rowChildren = [
        node.children.length
          ? e('button', {
            key: 'caret',
            type: 'button',
            style: styles.caret,
            title: open ? '收起' : '展开',
            onClick: () => { if (typeof handlers.toggleExpand === 'function') handlers.toggleExpand(node.path); },
          }, open ? '▾' : '▸')
          : e('span', { key: 'caret', style: styles.caretSpacer }, ' '),
        e('label', { key: 'label', style: styles.item }, [
          e('input', {
            key: 'cb',
            type: 'checkbox',
            checked: state === 'on',
            disabled: !!busy,
            onChange: () => {
              // **目录（有子节点）一律走 toggleNode**：连它自己 + 它下面全部缺项一起选/取消。
              // （以前用 `!!!node.object` 判叶子，目录本身也是缺项对象时被当叶子，只切了自己 —— E-020）
              if (node.children.length > 0) {
                if (typeof handlers.toggleNode === 'function') handlers.toggleNode(node);
              } else {
                handlers.toggle(node.path);
              }
            },
          }),
          state === 'partial'
            ? e('span', { key: 'partial', style: styles.partialMark, title: '部分选中' }, '◐')
            : null,
          e('span', { key: 'kind', style: styles.kindTag }, node.isDir ? '目录' : '文件'),
          e('span', { key: 'name', style: styles.pathText, title: node.path }, node.name),
          ...(leaf ? node.object.missing.map((item) => e('span', {
            key: 'm:' + item, style: styles.badge, title: ITEM_HINT[item] || item,
          }, item)) : []),
        ]),
      ];
      const childRows = [];
      if (open) {
        for (const child of node.children) {
          const row = renderNode(child, depth + 1);
          if (row) childRows.push(row);
        }
      }
      return e('div', { key: 'n:' + node.path, style: { marginLeft: depth * 14 } }, [
        e('div', { key: 'row', style: styles.treeRow }, rowChildren),
        ...childRows,
      ]);
    };
    for (const group of detailGroups) {
      const open = model.treeOpen ? model.treeOpen['ws:' + group.workspace] !== false : true;
      const rootNode = buildObjectTree(group.workspace, group.objects);
      const groupRows = [
        e('div', { key: 'gh', style: styles.treeRow }, [
          e('button', {
            key: 'caret',
            type: 'button',
            style: styles.caret,
            title: open ? '收起' : '展开',
            onClick: () => { if (typeof handlers.toggleExpand === 'function') handlers.toggleExpand('ws:' + group.workspace); },
          }, open ? '▾' : '▸'),
          e('span', { key: 'ws', style: styles.title2 }, group.workspace),
          e('span', { key: 'cnt', style: styles.tertiary },
            '　缺 ' + group.objects.length + (group.current ? '（当前工作区）' : '')),
        ]),
      ];
      if (open) {
        for (const child of rootNode.children) {
          const row = renderNode(child, 0);
          if (row) groupRows.push(row);
        }
      }
      selectChildren.push(e('div', { key: 'grp:' + group.workspace, style: styles.wsBlock }, groupRows));
    }
    children.push(e('div', { key: 'selectCard', style: styles.card }, selectChildren));
  } else {
    children.push(e('div', { key: 'emptyCard', style: styles.card }, [
      e('div', { key: 't', style: styles.title2 }, '没有可修复的缺项对象'),
      e('div', { key: 'd', style: styles.muted },
        view.phase === 'none' || view.phase === 'loading'
          ? '先解决上面的读取问题；报告读到后这里会列出缺项对象。'
          : '报告里 objects[] 为空：这个工作区的既有对象都齐了（或宿主还没扫到）。'),
    ]));
  }

  // ---- 修复按钮 + 执行状态 + 结果 ----
  const fixChildren = [];
  fixChildren.push(e('div', { key: 'row', style: styles.row }, [
    e('button', {
      key: 'fix',
      type: 'button',
      style: {
        ...styles.button,
        ...styles.primary,
        ...(model.disabledReason ? styles.disable : {}),
      },
      disabled: !!model.disabledReason,
      onClick: handlers.fix,
    }, busy ? '修复执行中…' : '沙箱物化修复'),
    e('span', { key: 'meta', style: styles.tertiary },
      busy
        ? '已递交修复请求：每 2 秒读一次 ' + FIX_RESULT_REL + '，最多等 120 秒'
        : '只修勾选项；点按钮 = 授权一次 UAC 提权'),
  ]));
  if (model.disabledReason) {
    fixChildren.push(e('div', { key: 'why', style: styles.warnBox }, '按钮不可用：' + model.disabledReason));
  }
  if (fix.text) {
    fixChildren.push(e('div', {
      key: 'fixtext',
      style: { ...styles.muted, color: toneColor(fix.tone) },
    }, String(fix.text)));
  }
  if (fix.result) {
    const result = fix.result;
    fixChildren.push(e('div', { key: 'sum', style: styles.title2 },
      '成功 ' + (result.success || 0) + ' / 失败 ' + (result.failed || 0)
      + '（共 ' + (result.total || 0) + '）'));
    const failures = Array.isArray(result.failures) ? result.failures : [];
    if (failures.length) {
      fixChildren.push(e('div', { key: 'failures', style: styles.failList },
        failures.slice(0, FIX_FAILURES_SHOWN).map((failure, index) => e('div', {
          key: 'f:' + index,
          style: styles.failLine,
        }, (failure.path ? failure.path + '：' : '') + failure.reason))));
      if (failures.length > FIX_FAILURES_SHOWN) {
        fixChildren.push(e('div', { key: 'more', style: styles.tertiary },
          '…还有 ' + (failures.length - FIX_FAILURES_SHOWN) + ' 个失败对象'));
      }
    }
  }
  children.push(e('div', { key: 'fixCard', style: styles.card }, fixChildren));

  // ---- 读不到时的每次尝试原因（不开 DevTools 也知道卡在哪）----
  if (Array.isArray(view.tried) && view.tried.length) {
    children.push(e('pre', { key: 'tried', style: styles.tried },
      '读取尝试（为什么读不到）：\n' + view.tried.join('\n')));
  }

  // ---- 客户端诊断日志（内存环形缓冲）----
  if (Array.isArray(model.diagLines) && model.diagLines.length) {
    children.push(e('pre', { key: 'diag', style: styles.diag },
      '诊断日志（最近 ' + model.diagLines.length + ' 条）：\n' + model.diagLines.join('\n')));
  }

  return e('div', { style: styles.root }, ...children.filter(Boolean));
}

/** 渲染失败时的落点（配置页自己的错误不能把插件管理页搞白）。 */
function buildNotice(R, text) {
  const e = R.createElement;
  return e('div', { style: { ...styles.card, color: TOKENS.muted } }, String(text));
}

// ---------------------------------------------------------------------------
// 客户端插件
// ---------------------------------------------------------------------------

/**
 * 造客户端插件。
 * @param {{React:object, ctx:object, log?:object}} input `log` 由 `client.js` 传入（内存环形缓冲）；
 *   不传时自己造一个（浏览器里没有宿主 logger，正好只用内存 + 控制台）。
 */
function createClientPlugin({ React, ctx, log }) {
  const closureReact = React;
  // 客户端日志：拿不到文件系统 → 内存环形缓冲（脚手架要求），面板把它当"诊断日志"显示。
  const logger = log || createLog(null, { memoryLimit: 120 });

  /** 记一条客户端日志（日志层自己坏了不许抛）。 */
  const logEvent = (name, message, fields) => {
    try {
      if (logger && typeof logger.event === 'function') logger.event(name, message, fields);
    } catch { /* 日志坏了不影响面板 */ }
  };

  /** 取文件读通道（只读；未声明的 ctx 服务一律不碰）。 */
  const filesOf = () => {
    try { return (ctx && ctx.remote && ctx.remote.workspaceFiles) || null; } catch { return null; }
  };

  /**
   * 读一个相对路径的 JSON。**必须带 sessionId**（`read(sessionId, path, {}, signal)`）。
   * 一个工作区可能有好几个会话，逐个试；失败原因原样留在 `tried` 里。
   * @returns {{ok:true, value:object, sessionId:string}|{ok:false, error:string, tried:string[]}}
   */
  const readJsonRel = async (files, rel, sessionIds, timeoutMs) => {
    const ids = Array.isArray(sessionIds) ? sessionIds : [];
    if (!ids.length) {
      return { ok: false, error: '界面还拿不到会话（读文件需要一个 SessionId）', tried: [] };
    }
    const tried = [];
    for (const sessionId of ids) {
      const tag = rel + ' @' + String(sessionId).slice(-6);
      let signal;
      try {
        signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout
          ? AbortSignal.timeout(timeoutMs) : undefined;
      } catch { signal = undefined; }
      try {
        const res = await files.read(sessionId, rel, {}, signal);
        const found = extractText(res);
        if (found.error) { tried.push(tag + '：' + found.error); continue; }
        let parsed;
        try {
          parsed = JSON.parse(found.text);
        } catch (err) {
          tried.push(tag + '：JSON 解析失败（' + String((err && err.message) || err).slice(0, 90) + '）');
          continue;
        }
        if (parsed && typeof parsed === 'object') return { ok: true, value: parsed, sessionId };
        tried.push(tag + '：读到的不是 JSON 对象');
      } catch (err) {
        tried.push(tag + '：' + String((err && err.message) || err).slice(0, 140));
      }
    }
    return { ok: false, error: '读不到 ' + rel, tried };
  };

  /**
   * 按块读一个大 JSON（缺项明细可能几百 KB，整读会被文件接口挡掉）。
   * 先整读；失败再试几种 range 形状（宿主不同版本的参数不一样），都失败就返回错误。
   *
   * @param {object} files remote.workspaceFiles
   * @param {string} rel 工作区内相对路径
   * @param {string[]} sessionIds
   * @param {number} timeoutMs
   * @returns {Promise<{ok:boolean, value?:object, error?:string, tried?:string[]}>}
   */
  const readJsonRelChunked = async (files, rel, sessionIds, timeoutMs) => {
    const tried = [];
    const ids = Array.isArray(sessionIds) ? sessionIds : [];
    if (!files || typeof files.read !== 'function') return { ok: false, error: '没有文件读通道', tried };
    const whole = await readJsonRel(files, rel, ids, timeoutMs);
    if (whole.ok) return whole;
    if (whole && whole.tried) tried.push(...whole.tried);
    // range 的形状：不同版本可能叫 start/end、offset/length、start/length——都试一遍。
    const shapes = [
      { start: 0, end: 0 },
      { offset: 0, length: 0 },
      { start: 0, length: 0 },
    ];
    const chunk = 96 * 1024;
    for (const shape of shapes) {
      for (const sessionId of ids) {
        const parts = [];
        let failed = '';
        for (let offset = 0; offset < 8 * 1024 * 1024; offset += chunk) {
          const range = { ...shape };
          if ('offset' in shape) { range.offset = offset; range.length = chunk; }
          if ('start' in shape) { range.start = offset; range[('end' in shape) ? 'end' : 'length'] = offset + chunk; }
          let signal;
          try {
            signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout
              ? AbortSignal.timeout(timeoutMs) : undefined;
          } catch { signal = undefined; }
          let res;
          try {
            res = await files.read(sessionId, rel, range, signal);
          } catch (err) {
            failed = String((err && err.message) || err).slice(0, 120);
            break;
          }
          const found = extractText(res);
          if (found.error) { failed = found.error; break; }
          const text = found.text || '';
          parts.push(text);
          // 如果 range 被忽略（整份回来了，长度 > 块大小）：别再拼，直接用。
          if (text.length > chunk) { parts.length = 0; parts.push(text); break; }
          if (text.length < chunk) break;
        }
        if (failed) { tried.push(JSON.stringify(shape) + '：' + failed); continue; }
        const text = parts.join('');
        // 块没被切（range 被忽略）时 parts 只有整份，解析成功就成功。
        let parsed;
        try { parsed = JSON.parse(text); } catch (err) {
          tried.push(JSON.stringify(shape) + '：JSON 解析失败（' + String((err && err.message) || err).slice(0, 80) + '）');
          continue;
        }
        if (parsed && typeof parsed === 'object') return { ok: true, value: parsed, sessionId, via: 'chunked' };
      }
    }
    return { ok: false, error: '读不到 ' + rel, tried };
  };

  const Panel = (props) => {
    const R = (props && props.React) || closureReact;
    if (!R || typeof R.createElement !== 'function' || typeof R.useState !== 'function') return null;

    // ---- hooks：无条件调用，顺序永远一致 ----
    const useSessions = props && props.useSessions;
    const sessions = typeof useSessions === 'function' ? useSessions((snapshot) => snapshot) : null;
    const sessionIds = sessionIdsOf(sessions);
    const useWorkspaces = props && props.useWorkspaces;
    const wsSnapshot = typeof useWorkspaces === 'function' ? useWorkspaces((snapshot) => snapshot) : null;
    // 管理工作区：草稿为 null 时按"已保存的配置"显示。
    const [wsEdit, setWsEdit] = R.useState({ open: false, draft: null, saving: false, text: '' });
    // 目录树的展开状态（路径 → 是否展开；未记录 = 展开）。
    const [treeOpen, setTreeOpen] = R.useState({});
    // 多工作区汇总（宿主写、每个工作区都有一份）。
    const [aggregate, setAggregate] = R.useState(null);
    // 每个工作区的缺项明细（单独文件，可能几百 KB；按块读）。
    const [details, setDetails] = R.useState(null);
    const [view, setView] = R.useState({
      phase: 'init', text: '正在读报告…', tone: 'muted',
      summary: null, report: null, from: '', tried: [],
    });
    const [picks, setPicks] = R.useState({ selected: [], known: [] });
    const [fix, setFix] = R.useState({
      phase: 'idle', requestId: '', text: '', tone: 'muted', result: null,
    });
    // 卸载标记（定时器/轮询里 setState 前看一眼；不用 ref，保持离线假 React 也能跑）。
    const alive = R.useState({ current: true })[0];
    // 单飞闩：按钮的 disabled 要等一次渲染才生效，连点两下不能发两个请求。
    const latch = R.useState({ submitting: false })[0];
    if (typeof R.useEffect === 'function') {
      R.useEffect(() => {
        alive.current = true;
        return () => { alive.current = false; };
      }, []);
    }

    // ---- 报告事实 ----
    const form = props && props.form;
    const formState = form && form.state && typeof form.state === 'object' ? form.state : null;
    const revision = formState ? formState.revision : undefined;
    const configValue = formState && formState.value && typeof formState.value === 'object'
      ? formState.value : null;
    const report = view.report || null;
    const summary = view.summary || null;
    const objects = objectsOf(report || summary);
    const groups = workspaceGroupsOf(report || summary);
    const currentWorkspace = reportRootOf(report) || (groups[0] && groups[0].workspace) || '';
    // 管理工作区：平台清单 + 已配置清单（配置里有但平台表没有的也列出来，允许取消勾选）。
    const managedPaths = managedPathsOf(configValue);
    const platformPaths = platformPathsOf(wsSnapshot);
    const wsPaths = platformPaths.concat(
      managedPaths.filter((path) => !platformPaths.some((item) => sameWorkspace(item, path))),
    );
    const wsSaved = managedPaths.length > 0 ? managedPaths : wsPaths;
    const wsDraft = Array.isArray(wsEdit.draft) ? wsEdit.draft : wsSaved;
    const busy = fix.phase === 'requesting' || fix.phase === 'fixing';

    /** 读报告：先小摘要（几 KB），再全量报告（勾选清单要 `objects[]`）。 */
    const load = async (options = {}) => {
      const files = filesOf();
      if (!files || typeof files.read !== 'function') {
        const reason = '没有文件读通道（remote.workspaceFiles 不可用）';
        setView({ phase: 'none', text: reason, tone: 'muted', summary: null, report: null, from: '', tried: [] });
        logEvent('ui.read.failed', reason, { path: SUMMARY_REL });
        return;
      }
      setView((prev) => ({ ...(prev || {}), phase: 'loading', text: '正在读报告…', tone: 'muted' }));
      const tried = [];
      const gotSummary = await readJsonRel(files, SUMMARY_REL, sessionIds, 8000);
      if (!gotSummary.ok) {
        if (gotSummary.tried && gotSummary.tried.length) tried.push(...gotSummary.tried);
        else tried.push(SUMMARY_REL + '：' + gotSummary.error);
      }
      const gotReport = await readJsonRel(files, REPORT_REL_PATH, sessionIds, 12000);
      if (!gotReport.ok && gotReport.tried && gotReport.tried.length) tried.push(...gotReport.tried);
      // 多工作区汇总：宿主写到每个被管工作区的 `.dsh-veneer/workspaces.json`；读当前工作区这份即可。
      const gotAggregate = await readJsonRel(files, AGGREGATE_REL, sessionIds, 8000);
      if (gotAggregate.ok) setAggregate(gotAggregate.value);
      // 每个工作区的缺项明细（单独文件、可能很大）：按块读；读不到就退回"只有当前工作区有明细"。
      const gotDetails = await readJsonRelChunked(files, DETAILS_REL, sessionIds, 15000);
      if (gotDetails.ok) setDetails(gotDetails.value);
      const nextReport = gotReport.ok ? gotReport.value : null;
      const nextSummary = gotSummary.ok ? gotSummary.value : null;
      if (!nextReport && !nextSummary) {
        const reason = '读不到报告（宿主可能还没扫）';
        setView({ phase: 'none', text: reason, tone: 'muted', summary: null, report: null, from: '', tried });
        logEvent('ui.read.failed', reason + '（' + tried.length + ' 次尝试都失败）', { path: SUMMARY_REL });
        return;
      }
      const line = describeResult(nextReport || nextSummary);
      // 勾选：默认全选；用户之前取消过的（同一路径）仍然保持取消。
      const nextObjects = objectsOf(nextReport || nextSummary);
      const known = new Set(Array.isArray(picks.known) ? picks.known : []);
      const selected = new Set(Array.isArray(picks.selected) ? picks.selected : []);
      const nextSelected = nextObjects
        .map((object) => object.path)
        .filter((path) => !known.has(path) || selected.has(path));
      setPicks({ selected: nextSelected, known: nextObjects.map((object) => object.path) });
      setView({
        phase: 'done',
        text: line.text,
        tone: line.tone,
        summary: nextSummary,
        report: nextReport,
        from: gotReport.ok ? REPORT_REL_PATH : SUMMARY_REL,
        // 全量报告读不到时把原因摊开（摘要读到了也一样：勾选清单缺的就是全量那份）。
        tried: nextReport ? [] : tried,
      });
      if (options && options.afterFix) logEvent('ui.report.reloaded', '修复后重读报告', { path: REPORT_REL_PATH });
    };

    if (typeof R.useEffect === 'function') {
      const sessionKey = sessionIds.join(',');
      R.useEffect(() => {
        if (!sessionKey) return;
        void load();
      }, [sessionKey]);
      // 汇总/明细每 5 秒刷新一次：宿主是**串行队列**逐个扫，先扫完的先写进来，
      // 只读一次会停在"只看到前几个工作区"（2026-11-23 主人现场看到的就是这个）。
      R.useEffect(() => {
        if (!sessionKey) return undefined;
        let stopped = false;
        const timer = setInterval(() => {
          if (stopped) return;
          const files = filesOf();
          if (!files || typeof files.read !== 'function') return;
          void (async () => {
            const got = await readJsonRel(files, AGGREGATE_REL, sessionIds, 8000);
            if (!stopped && got.ok) setAggregate(got.value);
            const gotD = await readJsonRelChunked(files, DETAILS_REL, sessionIds, 15000);
            if (!stopped && gotD.ok) setDetails(gotD.value);
          })().catch(() => { /* 轮询失败不打断页面 */ });
        }, 5000);
        return () => { stopped = true; clearInterval(timer); };
      }, [sessionKey]);
    }

    /** 轮询 fix-result：每 2 秒一次、最多 120 秒；**id 对得上才算本次结果**。 */
    const waitForFixResult = async (requestId) => {
      const files = filesOf();
      if (!files || typeof files.read !== 'function') {
        return { ok: false, tone: 'warn', text: '没有文件读通道（remote.workspaceFiles 不可用），读不到修复结果' };
      }
      const startedAt = Date.now();
      let lastNote = '';
      while (true) {
        const elapsed = Date.now() - startedAt;
        if (elapsed >= FIX_TIMEOUT_MS) {
          return {
            ok: false,
            tone: 'warn',
            text: '没等到修复结果（已等 ' + Math.round(FIX_TIMEOUT_MS / 1000) + ' 秒）：'
              + '可能 UAC 窗口还在等授权，或提权进程没有写 ' + FIX_RESULT_REL + '。'
              + (lastNote ? '（最后一次看到：' + String(lastNote).slice(0, 160) + '）' : '')
              + '请重读报告并人工核对，不要当成成功。',
          };
        }
        await waitMs(FIX_POLL_MS);
        if (!alive.current) return { ok: false, tone: 'muted', text: '页面已卸载，停止等待修复结果' };
        const got = await readJsonRel(files, FIX_RESULT_REL, sessionIds, 8000);
        if (!got.ok) {
          lastNote = (got.tried && got.tried.length) ? got.tried[0] : got.error;
          continue;
        }
        const parsed = summarizeFixResult(got.value);
        if (!parsed.id || parsed.id !== requestId) {
          lastNote = '结果文件里的 id=' + (parsed.id || '（没有 id）') + '，不是本次请求 ' + requestId;
          continue;
        }
        const line = describeFixResult(parsed);
        return { ok: true, tone: line.tone, text: line.text, result: parsed };
      }
    };

    /** 勾选对象按工作区分组（其它工作区也能一起提交；宿主按 workspace 路由到对应实例）。 */
    const chosenGroups = () => fixGroupsOf(
      details,
      currentWorkspace,
      new Set(Array.isArray(picks.selected) ? picks.selected : []),
      objects,
    );

    /** 按钮不可用的原因（空串 = 可以点）。 */
    const disabledReasonOf = () => {
      if (!form) return '这个页面没有配置表单（form），修复请求交不出去';
      if (typeof form.mutate !== 'function') return '页面宿主没有提供保存通道（form.mutate）';
      if (formState && formState.status === 'unavailable') return '这一行没有配置命名空间（form.state.status=unavailable）';
      if (formState && formState.status === 'loading') return '配置还在加载（form.state.status=loading），稍后再试';
      if (formState && formState.writable === false) return '当前配置不可写（只读模式），修复请求交不出去';
      if (view.phase === 'loading' || view.phase === 'init') return '正在读报告…';
      if (!chosenGroups().length) return '还没有勾选对象（先在上面勾选要修复的行）';
      if (busy) return '修复正在进行中…';
      return '';
    };

    /** 点「沙箱物化修复」：单飞（连点两下也只有一个请求）后再进真正的执行。 */
    const submitFix = async () => {
      if (busy || latch.submitting) return;
      latch.submitting = true;
      try {
        await runFixRequest();
      } finally {
        latch.submitting = false;
      }
    };

    /** 真正执行一次：组请求 → form.mutate 写 fixRequest → 轮询结果 → 重读报告。 */
    const runFixRequest = async () => {
      const reason = disabledReasonOf();
      if (reason) {
        setFix({ phase: 'idle', requestId: '', text: '还不能修复：' + reason, tone: 'warn', result: null });
        return;
      }
      const chosen = chosenGroups();
      const requests = chosen.map((group) => buildFixRequest(group.workspace, group.objects.map((object) => ({
        path: object.path,
        items: object.missing,
      })))).filter((request) => request.objects.length > 0);
      if (!requests.length) {
        setFix({ phase: 'idle', requestId: '', text: '没有勾选到有效对象（缺项为空），没有提交', tone: 'warn', result: null });
        return;
      }
      const totalObjects = requests.reduce((sum, request) => sum + request.objects.length, 0);
      setFix({
        phase: 'requesting',
        requestId: requests[0].id,
        text: '正在把修复请求写进插件配置（' + requests.length + ' 个工作区 / ' + totalObjects + ' 个对象）…',
        tone: 'muted',
        result: null,
      });
      // **逐个工作区**写令牌：宿主按 workspace 路由到对应实例；每个工作区各自弹一次 UAC。
      for (const request of requests) {
        let accepted;
        try {
          accepted = form.mutate(
            [{ op: 'set', path: [FIX_REQUEST_KEY], value: JSON.stringify(request) }],
            revision,
          );
        } catch (err) {
          const text = '写修复请求失败（' + request.workspace + '）：' + String((err && err.message) || err) + '（修复没有开始）';
          setFix({ phase: 'error', requestId: request.id, text, tone: 'bad', result: null });
          logEvent('ui.fix.failed', text, { requestId: request.id });
          return;
        }
        let acceptedFlag;
        try {
          acceptedFlag = await accepted;
        } catch (err) {
          const text = '写修复请求失败（' + request.workspace + '）：' + String((err && err.message) || err) + '（修复没有开始）';
          setFix({ phase: 'error', requestId: request.id, text, tone: 'bad', result: null });
          logEvent('ui.fix.failed', text, { requestId: request.id });
          return;
        }
        if (acceptedFlag === false) {
          const text = '宿主拒绝了这次修改（值无效或配置已被并发修改），修复没有开始';
          setFix({ phase: 'error', requestId: request.id, text, tone: 'bad', result: null });
          logEvent('ui.fix.failed', text, { requestId: request.id });
          return;
        }
        logEvent('ui.fix.requested', '已提交修复请求', {
          requestId: request.id, workspace: request.workspace, objects: request.objects.length,
        });
      }
      const currentRequest = requests.find((request) => sameWorkspace(request.workspace, currentWorkspace)) || null;
      const pendingText = requests.length > 1
        ? '已把 ' + requests.length + ' 个工作区的修复请求交给宿主（共 ' + totalObjects + ' 个对象）；'
          + '每个工作区会各自弹一次 UAC。别的工作区的结果写进它们自己的工作区，这里会把缺项数刷新出来。'
        : '已递交修复请求（' + totalObjects + ' 个对象）；等待 UAC 授权与提权进程写结果，最多等 120 秒…';
      setFix({
        phase: 'fixing',
        requestId: currentRequest ? currentRequest.id : '',
        text: pendingText,
        tone: 'warn',
        result: null,
      });
      if (!currentRequest) {
        // 只修了别的工作区：结果不在这个工作区的 fix-result.json 里，直接收口（刷新后看缺项数）。
        if (alive.current) {
          setFix({ phase: 'done', requestId: '', text: pendingText, tone: 'warn', result: null });
          logEvent('ui.fix.result', pendingText, {});
        }
        try { await load({ afterFix: true }); } catch { /* load 自己兜底 */ }
        return;
      }
      const waited = await waitForFixResult(currentRequest.id);
      if (!alive.current) return;
      if (waited.ok) {
        const result = waited.result;
        setFix({
          phase: result.cancelled ? 'cancelled' : (result.failed > 0 || !result.ok ? 'failed' : 'done'),
          requestId: currentRequest.id,
          text: result.text || '',
          tone: waited.tone,
          result,
        });
      } else {
        setFix({ phase: 'timeout', requestId: currentRequest.id, text: waited.text, tone: waited.tone, result: null });
      }
      logEvent('ui.fix.result', waited.text, { requestId: currentRequest.id });
      // 不论成功/失败/超时，都重读一次报告：面板展示的永远是文件里的事实。
      try { await load({ afterFix: true }); } catch { /* load 自己兜底 */ }
    };

    /** 勾选切换（state 里存数组，渲染时转 Set 查）。 */
    const togglePick = (path) => {
      if (busy) return;
      setPicks((prev) => {
        const current = Array.isArray(prev && prev.selected) ? prev.selected : [];
        const selected = current.includes(path)
          ? current.filter((item) => item !== path)
          : current.concat(path);
        return { selected, known: (prev && prev.known) || [] };
      });
    };

    /** 管理工作区：打开弹窗（草稿为空 = 按已保存的配置显示）。 */
    const openWorkspaces = () => {
      if (wsEdit.saving) return;
      setWsEdit({ open: true, draft: null, saving: false, text: '' });
    };

    /** 管理工作区：勾选切换（草稿只在弹窗里，**关掉弹窗时**写配置）。 */
    const toggleWorkspace = (path) => {
      if (wsEdit.saving) return;
      setWsEdit((prev) => {
        const current = Array.isArray(prev.draft) ? prev.draft : wsSaved;
        const draft = current.some((item) => sameWorkspace(item, path))
          ? current.filter((item) => !sameWorkspace(item, path))
          : current.concat(path);
        return { open: prev.open !== false, draft, saving: false, text: '' };
      });
    };

    /** 管理工作区：关弹窗 = 有改动就写配置（全勾 → 空列表 = 管平台全部）。 */
    const closeWorkspaces = async () => {
      const draft = Array.isArray(wsEdit.draft) ? wsEdit.draft : wsSaved;
      const value = workspacesValueOf(draft, wsPaths);
      const savedValue = managedPaths.map((path) => ({ path }));
      // 没改就只是关掉；有改动才写。
      if (JSON.stringify(value) === JSON.stringify(savedValue)) {
        setWsEdit({ open: false, draft: null, saving: false, text: '' });
        return;
      }
      if (!form || typeof form.mutate !== 'function') {
        setWsEdit((prev) => ({ ...prev, text: '这个页面没有保存通道（form.mutate），改不了管理工作区' }));
        return;
      }
      if (!draft.length) {
        setWsEdit((prev) => ({ ...prev, text: '至少留一个工作区：空列表表示"管全部"，无法表示"一个都不管"' }));
        return;
      }
      setWsEdit((prev) => ({ ...prev, saving: true, text: '保存中…' }));
      let accepted;
      try {
        accepted = await form.mutate([{ op: 'set', path: ['workspaces'], value }], revision);
      } catch (err) {
        setWsEdit((prev) => ({ ...prev, saving: false, text: '保存失败：' + String((err && err.message) || err) }));
        return;
      }
      if (accepted === false) {
        setWsEdit((prev) => ({ ...prev, saving: false, text: '宿主拒绝了这次修改（配置已被并发修改或值不可用）' }));
        return;
      }
      setWsEdit({
        open: false,
        draft: null,
        saving: false,
        text: value.length ? '已保存：管 ' + value.length + ' 个工作区（下次扫描生效）' : '已保存：管平台全部工作区（下次扫描生效）',
      });
      logEvent('ui.workspaces.saved', '已保存管理工作区', { count: value.length });
    };

    const handlers = {
      reload: () => { if (!busy) void load(); },
      // 「重新扫描」= 重操作：写 volatile 令牌 → 宿主把每个工作区实例排进串行队列重扫；
      // 页面自己的 5 秒轮询只负责把结果读回来（不重复触发扫描）。
      rescan: () => {
        if (busy) return;
        const form = props && props.form;
        if (!form || typeof form.mutate !== 'function') {
          setView((prev) => ({ ...(prev || {}), text: '这个页面没有保存通道（form.mutate），没法请求重新扫描', tone: 'warn' }));
          return;
        }
        void (async () => {
          try {
            setView((prev) => ({ ...(prev || {}), text: '已请求重新扫描：宿主会在后台逐个工作区重扫，稍等自动刷新结果', tone: 'muted' }));
            await form.mutate([{ op: 'set', path: ['scanRequest'], value: Date.now() }], revision);
            // 请求已发出：立刻再读一次当前文件（真正结果要等宿主扫完，5 秒轮询会补齐）。
            void load();
          } catch (err) {
            setView((prev) => ({
              ...(prev || {}),
              text: '重新扫描请求失败：' + String((err && err.message) || err),
              tone: 'warn',
            }));
          }
        })();
      },
      // 全选/全不选作用于**所有工作区**（提交时按工作区拆成多个请求，各弹一次 UAC）。
      currentDetailPaths: () => {
        try {
          const list = workspacesDetailGroups(details, currentWorkspace);
          const found = list.some((group) => group.objects.length) ? list : null;
          if (found) {
            const paths = [];
            for (const group of found) for (const object of group.objects) paths.push(object.path);
            return paths;
          }
          return objects.map((object) => object.path);
        } catch {
          return objects.map((object) => object.path);
        }
      },
      selectAll: () => {
        if (busy) return;
        const paths = handlers.currentDetailPaths();
        setPicks({ selected: paths, known: paths });
      },
      selectNone: () => {
        if (busy) return;
        const paths = handlers.currentDetailPaths();
        setPicks({ selected: [], known: paths });
      },
      toggle: togglePick,
      fix: () => { void submitFix(); },
      toggleNode: (node) => {
        if (busy) return;
        setPicks((prev) => {
          const current = Array.isArray(prev && prev.selected) ? prev.selected : [];
          return { selected: toggleTreeSelection(node, new Set(current)), known: (prev && prev.known) || [] };
        });
      },
      toggleExpand: (path) => {
        setTreeOpen((prev) => {
          const map = prev && typeof prev === 'object' ? prev : {};
          return { ...map, [path]: map[path] === false };
        });
      },
      openWorkspaces,
      toggleWorkspace,
      closeWorkspaces: () => { if (!wsEdit.saving) void closeWorkspaces(); },
    };

    const diagLines = (() => {
      try {
        const records = (logger && typeof logger.logs === 'function') ? logger.logs(6) : [];
        return (Array.isArray(records) ? records : []).map((entry) => {
          const item = entry && typeof entry === 'object' ? entry : {};
          return String(item.ts || '') + ' ' + String(item.level || '') + ' '
            + String(item.event || item.message || '');
        });
      } catch {
        return [];
      }
    })();

    const model = {
      view,
      picks,
      fix,
      groups,
      objects,
      handlers,
      diagLines,
      currentWorkspace,
      aggregate: aggregate || null,
      detailGroups: (() => {
        const groups = workspacesDetailGroups(details, currentWorkspace);
        if (groups.some((group) => group.objects.length > 0)) return groups;
        // 明细文件还没写到 / 读不到：至少把当前工作区的对象当一组显示。
        return objects.length && currentWorkspace
          ? [{ workspace: currentWorkspace, current: true, status: '', objects }]
          : [];
      })(),
      treeOpen,
      workspaces: {
        paths: wsPaths,
        draft: wsDraft,
        open: !!wsEdit.open,
        saving: !!wsEdit.saving,
        text: wsEdit.text || '',
        allMode: managedPaths.length === 0,
        managedCount: managedPaths.length,
      },
      disabledReason: disabledReasonOf(),
    };
    try {
      return buildTree(R, model);
    } catch (err) {
      // fail-open：面板自己的渲染错误不能把插件管理页搞白；原因照实说。
      return buildNotice(R, '面板渲染失败（已跳过）：' + String((err && err.message) || err));
    }
  };

  return {
    inject: CLIENT_INJECT,
    apply(inner) {
      let slots = null;
      try {
        slots = (inner && inner.slots) || (ctx && ctx.slots);
      } catch {
        slots = (inner && inner.slots) || null;
      }
      if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') {
        return () => {};
      }
      // 第一个参数是**插槽名**（`slots.inject(slotName, cb)`），不是 key（2026-11-20 真机踩过）。
      slots.inject('plugins.row.config', () => slots.register({ name: 'plugins.row.config', key: SLOT_KEY }, Panel));
      return () => {};
    },
  };
}


// ===== client.js =====
// dsh-veneer —— 界面半边入口：**只装配**
//
// 客户端模块的形状（照官方模板）：
//   window.__ModuleLoader__.load({ id: '<包名>', factory(require) { … return { inject, apply } } })
// React 从**浏览器模块表**取（`require('react')`），不自己装一份。
//
// **平台按 classic script 加载界面插件**（不是 ES 模块）：发布的是 `lib/client.js`，
//   由工作区工具 `tools/build-veneer-client.mjs` 从本文件 + `ui/*.js` + 它们的相对依赖拼接生成。
//   改界面源码后必须重新生成，否则跑的是旧代码。



if (typeof window !== 'undefined' && window.__ModuleLoader__ && typeof window.__ModuleLoader__.load === 'function') {
  window.__ModuleLoader__.load({
    id: 'dsh-veneer',
    factory(require) {
      const React = require('react');
      return {
        inject: CLIENT_INJECT,
        apply(ctx) {
          // 客户端日志：浏览器拿不到文件系统 → 只有内存环形缓冲（面板里显示最近几条）。
          const log = createLog(null, { memoryLimit: 120 });
          const plugin = createClientPlugin({ React, ctx, log });
          return plugin.apply(ctx);
        },
      };
    },
  });
}

})();