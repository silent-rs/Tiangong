import type { AutoSizeMode } from '../types';

/**
 * 默认强隔离断网 CSP：
 * - `connect-src 'none'` 在浏览器内核层封死 fetch / XHR / WebSocket / Beacon 扫描本地端口；
 * - `frame-src 'none'` / `object-src 'none'` / `form-action 'none'` / `base-uri 'none'` 封死嵌套逃逸与表单外发；
 * - 放行内联脚本/样式与 `data:` / `blob:` 媒体，保证自包含插件与 LLM 直出 HTML/SVG/Canvas 完整表现力。
 */
export const DEFAULT_STRICT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

export interface BuildIframeDocumentOptions {
  html: string;
  csp?: string;
  autoSize: AutoSizeMode;
  allowEmpty?: boolean;
  /** 是否允许向沙箱全局暴露 `window.__STARS_PORT__`（`ephemeral` 强制 false，防止脚本绕过探针伪造受保护消息）。 */
  exposePort?: boolean;
}

/**
 * 构建注入了默认断网 CSP 与极简前置探针的 `srcDoc`：
 * 1. CSP `<meta>` 置于 `<head>` 首位（浏览器对多条 CSP 取交集，插件无法通过后续 meta 放宽）；
 * 2. 前置探针在插件脚本执行前挂好 `error` / `unhandledrejection` 捕获、接收私有 `MessagePort`、
 *    同步宿主 `--host-*` 主题变量与 `color-scheme`、上报 `ResizeObserver` 自适应尺寸、
 *    并暴露零依赖 `window.stars` 交互 API（LLM 直出 HTML 无需任何打包器即可回调宿主）。
 */
export function buildSandboxedSrcDoc(options: BuildIframeDocumentOptions): string {
  const csp = escapeAttr(options.csp || DEFAULT_STRICT_CSP);
  const autoSize = JSON.stringify(options.autoSize);
  const allowEmpty = options.allowEmpty ? 'true' : 'false';
  const exposePort = options.exposePort === false ? 'false' : 'true';

  const baseStyle =
    options.autoSize === 'both'
      ? '<style data-stars-base>:where(html){margin:0;padding:0;overflow:hidden;background:transparent;} :where(body){margin:0;padding:0;background:transparent;display:inline-block;width:max-content;}</style>'
      : options.autoSize === 'height'
        ? '<style data-stars-base>:where(html,body){margin:0;padding:0;background:transparent;} :where(body){overflow:hidden;}</style>'
        : '<style data-stars-base>:where(html,body){margin:0;background:transparent;}</style>';

  const probeScript = `<script data-stars-probe>(function(){
  var port = null;
  var channel = null;
  var hostCtx = null;
  var nextCallId = 0;
  var pending = Object.create(null);
  var eventListeners = Object.create(null);
  var commandHandlers = Object.create(null);
  var ctxListeners = [];
  var outbox = [];
  var autoSize = ${autoSize};
  var allowEmpty = ${allowEmpty};
  var exposePort = ${exposePort};
  var readySent = false;
  var lastW = -1, lastH = -1, resizeRaf = 0;

  // 在任何插件/LLM 脚本执行前固化原生 userActivation 引用与原型 getter，防篡改伪造手势
  var uaObj = (typeof navigator !== 'undefined' && navigator.userActivation) ? navigator.userActivation : null;
  var uaProto = uaObj ? Object.getPrototypeOf(uaObj) : null;
  var uaDesc = uaProto ? Object.getOwnPropertyDescriptor(uaProto, 'isActive') : null;
  var uaGetter = uaDesc && typeof uaDesc.get === 'function' ? uaDesc.get : null;
  function readUserActivated() {
    if (!uaObj) return null;
    try {
      return uaGetter ? Boolean(uaGetter.call(uaObj)) : Boolean(uaObj.isActive);
    } catch (_) {
      return null;
    }
  }

  function sendPort(msg) {
    if (port) {
      try { port.postMessage(msg); } catch (_) {}
    } else {
      outbox.push(msg);
    }
  }

  function applyThemeContext(ctx) {
    hostCtx = ctx;
    if (!ctx) return;
    var root = document.documentElement;
    if (ctx.theme === 'dark' || ctx.theme === 'light') {
      root.style.colorScheme = ctx.theme;
      root.setAttribute('data-theme', ctx.theme);
      if (ctx.theme === 'dark') root.classList.add('dark');
      else root.classList.remove('dark');
    }
    if (ctx.tokens && typeof ctx.tokens === 'object') {
      var keys = Object.keys(ctx.tokens);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        var v = ctx.tokens[k];
        if (typeof v === 'string' && v) {
          root.style.setProperty('--host-' + k, v);
        }
      }
    }
    if (ctx.fontFamily) {
      root.style.setProperty('--host-font-family', ctx.fontFamily);
    }
    for (var j = 0; j < ctxListeners.length; j++) {
      try { ctxListeners[j](ctx); } catch (_) {}
    }
  }

  function handleIncoming(data) {
    if (!data || typeof data !== 'object') return;
    if (data.type === 'stars_host_context') {
      if (typeof data.channel === 'string') channel = data.channel;
      applyThemeContext(data);
      return;
    }
    if (data.type === 'bridge_event' && typeof data.channel === 'string' && typeof data.payload === 'string') {
      var list = eventListeners[data.channel];
      if (list) {
        for (var i = 0; i < list.length; i++) {
          try { list[i](data.payload); } catch (_) {}
        }
      }
      return;
    }
    if (data.type === 'star_command_invoke' && typeof data.callId === 'string' && typeof data.commandId === 'string') {
      var fn = commandHandlers[data.commandId];
      if (typeof fn !== 'function') {
        sendPort({ type: 'star_command_result', callId: data.callId, error: '命令处理函数未注册: ' + data.commandId });
        return;
      }
      Promise.resolve().then(function() {
        return fn(data.args, data.caller || null);
      }).then(function(res) {
        sendPort({ type: 'star_command_result', callId: data.callId, result: res === undefined ? null : res });
      }).catch(function(err) {
        sendPort({
          type: 'star_command_result',
          callId: data.callId,
          error: (err && err.message) ? err.message : String(err || '命令执行异常')
        });
      });
      return;
    }
    if (data.type === 'star_command_rejected' && typeof data.commandId === 'string') {
      delete commandHandlers[data.commandId];
      if (typeof console !== 'undefined' && console.warn) {
        console.warn('[stars] 命令注册被宿主拒绝:', data.commandId, data.error || '');
      }
      return;
    }
    if (typeof data.id === 'string' && pending[data.id]) {
      var waiter = pending[data.id];
      delete pending[data.id];
      if (waiter.timer) clearTimeout(waiter.timer);
      if (typeof data.error === 'string') waiter.reject(new Error(data.error));
      else waiter.resolve(typeof data.result === 'string' ? data.result : '');
    }
  }

  function attachPort(p) {
    if (port) return;
    port = p;
    port.onmessage = function(ev) { handleIncoming(ev.data); };
    if (typeof port.start === 'function') port.start();
    if (exposePort) {
      try {
        window.__STARS_PORT__ = port;
        window.dispatchEvent(new CustomEvent('stars:port-ready', { detail: { port: port, channel: channel } }));
      } catch (_) {}
    }
    while (outbox.length > 0) {
      try { port.postMessage(outbox.shift()); } catch (_) {}
    }
  }

  window.addEventListener('message', function(ev) {
    var data = ev.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'stars_host_context') {
      if (typeof data.channel === 'string') channel = data.channel;
      if (ev.ports && ev.ports[0]) {
        attachPort(ev.ports[0]);
        if (!exposePort && typeof ev.stopImmediatePropagation === 'function') {
          ev.stopImmediatePropagation();
        }
      }
      applyThemeContext(data);
    } else if (data.type === 'stars_port_init' && ev.ports && ev.ports[0]) {
      if (typeof data.channel === 'string') channel = data.channel;
      attachPort(ev.ports[0]);
      if (!exposePort && typeof ev.stopImmediatePropagation === 'function') {
        ev.stopImmediatePropagation();
      }
    }
  });

  // 监听器就绪后立即通知宿主（避免宿主在 about:blank 预加载期过早转移 port2 或丢包）
  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'plugin_host_ready' }, '*');
    }
  } catch (_) {}

  function reportError(message, stack) {
    sendPort({
      type: 'star_probe_error',
      message: String(message || '脚本执行异常'),
      stack: stack ? String(stack).slice(0, 2000) : ''
    });
  }

  window.addEventListener('error', function(ev) {
    var err = ev.error;
    reportError(ev.message || (err && err.message) || '未捕获异常', err && err.stack);
  });

  window.addEventListener('unhandledrejection', function(ev) {
    var reason = ev.reason;
    reportError(
      (reason && reason.message) ? reason.message : String(reason || '未处理的 Promise 拒绝'),
      reason && reason.stack
    );
  });

  function measureAndReportSize() {
    if (autoSize === 'none' || !document.body) return;
    var body = document.body;
    var rect = body.getBoundingClientRect ? body.getBoundingClientRect() : { width: 0, height: 0 };
    var rawW = Math.max(body.scrollWidth || 0, body.offsetWidth || 0, rect.width || 0);
    var rawH = Math.max(body.scrollHeight || 0, body.offsetHeight || 0, rect.height || 0);
    var w = Math.ceil(rawW + (autoSize === 'both' ? 2 : 0));
    var h = Math.ceil(rawH + (autoSize === 'both' ? 2 : 0));
    if (w === lastW && h === lastH) return;
    lastW = w;
    lastH = h;
    sendPort({ type: 'star_resize', width: w, height: h });
  }

  function scheduleSizeReport() {
    if (autoSize === 'none' || resizeRaf) return;
    resizeRaf = (window.requestAnimationFrame || function(cb){ return setTimeout(cb, 16); })(function() {
      resizeRaf = 0;
      measureAndReportSize();
    });
  }

  function checkReady() {
    if (readySent) return;
    readySent = true;
    var body = document.body;
    var hasContent = false;
    if (body) {
      var text = (body.innerText || body.textContent || '').trim();
      var visual = body.querySelector('svg,canvas,img,video,audio,input,button,textarea,select,table,form,hr,[data-stars-ready]');
      var rect = body.getBoundingClientRect ? body.getBoundingClientRect() : { height: 0 };
      hasContent = text.length > 0 || Boolean(visual) || rect.height > 0 || (body.scrollHeight || 0) > 0;
    }
    sendPort({ type: 'star_probe_ready', empty: !allowEmpty && !hasContent });
    scheduleSizeReport();
    if (autoSize !== 'none' && typeof ResizeObserver === 'function' && body) {
      try {
        var ro = new ResizeObserver(scheduleSizeReport);
        ro.observe(body);
      } catch (_) {}
    }
  }

  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    setTimeout(checkReady, 0);
  } else {
    document.addEventListener('DOMContentLoaded', function() { setTimeout(checkReady, 0); }, { once: true });
  }

  function resolveTimeoutMs(options) {
    var raw = options && typeof options === 'object' ? options.timeoutMs : undefined;
    if (typeof raw !== 'number' || !isFinite(raw) || raw <= 0) return 30000;
    return Math.min(Math.max(Math.floor(raw), 1), 600000);
  }

  function callRaw(method, payload, options) {
    var safePayload = typeof payload === 'string' ? payload : JSON.stringify(payload === undefined ? {} : payload);
    // 对交互咨询提交强制由探针覆写底层 userActivation 标记，防止沙箱脚本绕过 respond/cancel 伪造手势
    if (method === 'ui.respond' || method === 'ui.cancel') {
      var parsedPayload = {};
      try {
        var tmp = JSON.parse(safePayload);
        if (tmp && typeof tmp === 'object') parsedPayload = tmp;
      } catch (_) {}
      parsedPayload.userActivated = readUserActivated();
      safePayload = JSON.stringify(parsedPayload);
    }
    var timeoutMs = resolveTimeoutMs(options);
    return new Promise(function(resolve, reject) {
      var id = 'stars-' + (++nextCallId);
      var timer = setTimeout(function() {
        if (pending[id]) {
          delete pending[id];
          reject(new Error('stars.call(' + method + ') 超时'));
        }
      }, timeoutMs);
      pending[id] = { resolve: resolve, reject: reject, timer: timer };
      sendPort({ type: 'plugin_call', channel: channel, id: id, method: method, payload: safePayload });
    });
  }

  function callJson(method, payload, options) {
    var raw = typeof payload === 'string' ? payload : JSON.stringify(payload === undefined ? {} : payload);
    return callRaw(method, raw, options).then(function(res) {
      if (!res) return null;
      try { return JSON.parse(res); } catch (_) { return res; }
    });
  }

  function subscribe(eventChannel, handler) {
    if (!eventListeners[eventChannel]) {
      eventListeners[eventChannel] = [];
      sendPort({ type: 'plugin_subscribe', channel: channel, event: eventChannel });
    }
    eventListeners[eventChannel].push(handler);
    return function() {
      var list = eventListeners[eventChannel];
      if (!list) return;
      var idx = list.indexOf(handler);
      if (idx >= 0) list.splice(idx, 1);
      if (list.length === 0) {
        delete eventListeners[eventChannel];
        sendPort({ type: 'plugin_unsubscribe', channel: channel, event: eventChannel });
      }
    };
  }

  window.stars = {
    callRaw: callRaw,
    call: callJson,
    on: subscribe,
    handle: function(commandId, fn, meta) {
      if (typeof commandId !== 'string' || typeof fn !== 'function') {
        throw new Error('stars.handle 需要 (commandId, handler)');
      }
      commandHandlers[commandId] = fn;
      sendPort({
        type: 'star_command_register',
        commandId: commandId,
        title: meta && typeof meta.title === 'string' ? meta.title : undefined,
        description: meta && typeof meta.description === 'string' ? meta.description : undefined
      });
      return function() {
        if (commandHandlers[commandId] === fn) {
          delete commandHandlers[commandId];
          sendPort({ type: 'star_command_unregister', commandId: commandId });
        }
      };
    },
    execute: function(commandId, args) {
      return callJson('commands.execute', { command: commandId, args: args });
    },
    listCommands: function() {
      return callJson('commands.list', {});
    },
    emit: function(eventChannel, payload) {
      return callJson('events.emit', { channel: eventChannel, payload: payload });
    },
    respond: function(data) {
      return callJson('ui.respond', { data: data, userActivated: readUserActivated() });
    },
    cancel: function(reason) {
      return callJson('ui.cancel', { reason: reason, userActivated: readUserActivated() });
    },
    getContext: function() { return hostCtx; },
    onContextChange: function(cb) {
      ctxListeners.push(cb);
      if (hostCtx) { try { cb(hostCtx); } catch (_) {} }
      return function() {
        var idx = ctxListeners.indexOf(cb);
        if (idx >= 0) ctxListeners.splice(idx, 1);
      };
    },
    dismiss: function() { return callRaw('ui.dismiss', '{}'); },
    present: function(opts) { return callRaw('ui.present', JSON.stringify(opts || {})); },
    attachContext: function(ctx) { return callRaw('session.input.attachContext', JSON.stringify(ctx || {})); },
    insertText: function(text) { return callRaw('session.input.insertText', JSON.stringify({ text: text })); },
    reportSize: measureAndReportSize
  };
})();</script>`;

  const injection = `<meta http-equiv="Content-Security-Policy" content="${csp}">${baseStyle}${probeScript}`;
  const raw = options.html ?? '';

  if (/<head[\s>]/i.test(raw)) {
    return raw.replace(/<head([^>]*)>/i, `<head$1>${injection}`);
  }
  if (/<html[\s>]/i.test(raw)) {
    return raw.replace(/<html([^>]*)>/i, `<html$1><head>${injection}</head>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${injection}</head><body>${raw}</body></html>`;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
