/*
 * 短剧重提助手 v1.0.4
 * 微信公众平台小程序 · 短剧提审记录 → 发起剧目提审 自动填充
 *
 * 运行在页面主世界（MAIN world），不依赖任何远程服务。
 * 数据只保存在本机 mp.weixin.qq.com 的 localStorage 中。
 */
(function () {
  'use strict';

  if (window.__PLAYLET_REAUDIT_HELPER__) return;
  window.__PLAYLET_REAUDIT_HELPER__ = { version: '1.0.4' };

  var VERSION = '1.0.4';
  var STORE_KEY = '__playlet_reaudit_record_v1';
  var SETTINGS_KEY = '__playlet_reaudit_settings_v1';
  var MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 页面限制：单文件 10MB

  var DEFAULT_SETTINGS = { autoFill: true, keepExpedited: true, autoAgree: false, autoEpisodes: true };
  var settings = Object.assign({}, DEFAULT_SETTINGS);
  var runtime = {
    busy: false,
    selecting: false,
    tickBusy: false,
    cancelled: false,
    fillDoneKey: null,
    episodeDoneKey: null,
    logs: []
  };
  var ui = {};

  // ---------------------------------------------------------------------------
  // 基础工具
  // ---------------------------------------------------------------------------
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function readJSON(key, fallback) {
    try {
      var raw = window.localStorage.getItem(key);
      if (!raw) return fallback;
      var v = JSON.parse(raw);
      return v == null ? fallback : v;
    } catch (e) { return fallback; }
  }
  function writeJSON(key, value) {
    try { window.localStorage.setItem(key, JSON.stringify(value)); return true; } catch (e) { return false; }
  }
  function loadSettings() {
    var s = readJSON(SETTINGS_KEY, {});
    settings = Object.assign({}, DEFAULT_SETTINGS, {
      autoFill: s.autoFill !== false,
      keepExpedited: s.keepExpedited !== false,
      autoAgree: s.autoAgree === true,
      autoEpisodes: s.autoEpisodes !== false
    });
  }
  function saveSettings() { writeJSON(SETTINGS_KEY, settings); }
  function loadSaved() {
    var v = readJSON(STORE_KEY, null);
    if (!v || !v.record || !v.record._id) return null;
    return v;
  }
  function saveRecord(rec) { return writeJSON(STORE_KEY, { savedAt: Date.now(), version: VERSION, record: rec }); }

  function escapeHtml(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmtTime(ts) {
    try { return new Date(ts).toLocaleString('zh-CN', { hour12: false }); } catch (e) { return String(ts); }
  }

  function routeName() {
    try {
      var p = location.pathname;
      if (p.indexOf('/wxamp/webpocnew/newAuditForm') >= 0) return 'newAuditForm';
      if (p.indexOf('/wxamp/webpocnew/playletAudit/detail') >= 0) return 'detail';
      return 'other';
    } catch (e) { return 'other'; }
  }

  function getCtx() {
    var w = window.__MICRO_APP_PROXY_WINDOW__;
    if (!w || !w.document) return null;
    var d;
    try { d = w.document; } catch (e) { return null; }
    if (!d || !d.querySelector('#app')) return null;
    return { w: w, d: d };
  }

  function isContextCurrent(d) {
    // Wujie 的 document 可能是代理对象：不要用 w.document === d 判定是否刷新（不同代理包装同一 DOM 会误判）。
    // 用当前活跃文档的根节点是否仍包含启动时的 documentElement 来判断；旧文档被替换后 contains 为 false。
    try {
      var c = getCtx();
      if (!c || !c.d) return false;
      if (c.d === d) return true;
      return !!(c.d.documentElement && d.documentElement && c.d.documentElement.contains(d.documentElement));
    } catch (e) { return false; }
  }

  function isVisible(el) {
    if (!el) return false;
    try { return el.offsetParent !== null || (el.getClientRects && el.getClientRects().length > 0); } catch (e) { return false; }
  }

  async function waitUntil(fn, timeoutMs, intervalMs) {
    var end = Date.now() + (timeoutMs || 5000);
    var iv = intervalMs || 200;
    while (Date.now() < end) {
      if (runtime.cancelled) return null;
      try { var v = fn(); if (v) return v; } catch (e) { /* ignore */ }
      await sleep(iv);
    }
    return null;
  }

  function getToken() {
    try {
      var t = new URL(location.href).searchParams.get('token');
      if (t) return t;
    } catch (e) { /* ignore */ }
    var m = String(document.cookie || '').match(/(?:^|;\s*)token=([^;]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  }

  function parseRecordId(input) {
    var s = String(input == null ? '' : input).trim();
    if (/^\d+$/.test(s)) return s;
    var m = s.match(/[?&](?:id|dramaId)=(\d+)/);
    if (m) return m[1];
    m = s.match(/\/detail\/(\d+)/);
    if (m) return m[1];
    return null;
  }

  // ---------------------------------------------------------------------------
  // 接口
  // ---------------------------------------------------------------------------
  async function fetchRecord(id) {
    var token = getToken();
    if (!token) throw new Error('当前页面 URL 中没有 token 参数，请先登录微信公众平台');
    var url = '/webpocnew/cgi/playletAudit/getVodDrama?token=' + encodeURIComponent(token) + '&lang=zh_CN';
    var res;
    try {
      res = await fetch(url, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ dramaId: String(id) })
      });
    } catch (e) { throw new Error('网络请求失败：' + (e && e.message || e)); }
    var txt = await res.text();
    var j;
    try { j = JSON.parse(txt); } catch (e) { throw new Error('接口返回非 JSON（HTTP ' + res.status + '，登录可能已失效）'); }
    if (!j || !j.dramaInfo) throw new Error('未找到提审记录 ' + id + (j && j.msg ? '（' + j.msg + '）' : ''));
    if (j.retInNode !== undefined && Number(j.retInNode) !== 0) throw new Error('接口返回错误：' + (j.msg || j.retInNode));
    return j.dramaInfo;
  }

  async function fetchOriginalBuffer(w, token, materialId) {
    var url = '/cgi-bin/filetransfer?action=bizmedia&f=json&token=' + encodeURIComponent(token) + '&lang=zh_CN&id=' + encodeURIComponent(materialId);
    var r = await fetch(url, { credentials: 'include' });
    if (!r.ok) throw new Error('下载素材失败 HTTP ' + r.status);
    var buf = await r.arrayBuffer();
    if (!buf || buf.byteLength < 32) throw new Error('素材内容异常（长度 ' + (buf ? buf.byteLength : 0) + '）');
    var first = new Uint8Array(buf.slice(0, 1))[0];
    if (first === 0x7b) { // '{'：接口返回的是 JSON 错误而不是文件
      var t = '';
      try { t = new TextDecoder().decode(buf.slice(0, 200)); } catch (e) { /* ignore */ }
      throw new Error('素材下载返回错误：' + t.slice(0, 120));
    }
    return buf;
  }

  function isPdfBuffer(buf) {
    var u = new Uint8Array(buf.slice(0, 4));
    return u[0] === 0x25 && u[1] === 0x50 && u[2] === 0x44 && u[3] === 0x46;
  }

  // ---------------------------------------------------------------------------
  // 浮窗 UI
  // ---------------------------------------------------------------------------
  function log(msg, kind) {
    kind = kind || 'info';
    var item = { t: new Date().toLocaleTimeString('zh-CN', { hour12: false }), msg: String(msg), kind: kind };
    runtime.logs.push(item);
    if (runtime.logs.length > 120) runtime.logs.shift();
    if (ui.log) {
      var div = document.createElement('div');
      div.className = 'prh-line prh-' + kind;
      div.textContent = '[' + item.t + '] ' + item.msg;
      ui.log.appendChild(div);
      while (ui.log.children.length > 120) ui.log.removeChild(ui.log.firstChild);
      ui.log.scrollTop = ui.log.scrollHeight;
    }
    try { console.log('[重提助手]', msg); } catch (e) { /* ignore */ }
  }

  function setPanelCollapsed(collapsed) {
    if (!ui.body) return;
    collapsed = !!collapsed;
    if (ui.wrap) ui.wrap.classList.toggle('is-collapsed', collapsed);
    ui.body.style.display = collapsed ? 'none' : '';
    ui.toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    ui.toggle.setAttribute('aria-label', collapsed ? '展开短剧重提助手' : '收起短剧重提助手');
    ui.toggle.title = collapsed ? '展开短剧重提助手' : '收起短剧重提助手';
  }

  function ensureUIAttached() {
    // 微信页面在加载/HMR 时可能替换根节点；若浮窗宿主被移出文档则重新挂回。
    if (!ui.host) return;
    try {
      if (!ui.host.isConnected) {
        var parent = document.body || document.documentElement;
        if (parent) parent.appendChild(ui.host);
      }
    } catch (e) { /* ignore */ }
  }

  function renderSavedRecord() {
    if (!ui.rec) return;
    var saved = loadSaved();
    if (!saved) {
      ui.rec.innerHTML = '<div class="prh-muted">尚未读取提审记录。输入记录 ID（如 102474）或粘贴详情页链接，点击“读取记录”。</div>';
      return;
    }
    var rec = saved.record;
    var ex = rec.extraInfo || {};
    var o = ex.otherInfo || {};
    var c = ex.copyright || {};
    var q = ex.qualificationInfo || {};
    var aiN = Array.isArray(o.aiSoftwareOwnershipProofList) ? o.aiSoftwareOwnershipProofList.length : 0;
    var proofN = Array.isArray(c.proofOfProduction) ? c.proofOfProduction.length : 0;
    var mediaN = Array.isArray(ex.mediaInfo) ? ex.mediaInfo.length : 0;
    var statusText = rec.auditStatus === 2 ? '审核不通过' : (rec.auditStatus === 1 ? '审核中' : ('状态 ' + rec.auditStatus));
    var html = '';
    html += '<div class="prh-rec-title"><span class="prh-dot"></span>' + escapeHtml(rec._id) + ' · ' + escapeHtml(rec.name || '') + '</div>';
    html += '<div class="prh-rec-meta">' + escapeHtml(statusText) + ' · ' + escapeHtml(rec.mediaCount) + ' 集 · 素材：海报1 / 推广' + (o.promotionPoster ? '1' : '0') + ' / AI证明' + aiN + ' / 制作证明' + proofN + ' / 成本报告' + (q.costCommitmentLetter ? '1' : '0') + ' · 媒体记录' + mediaN + '</div>';
    if (rec.auditReason) html += '<div class="prh-rec-reason">审核反馈：' + escapeHtml(String(rec.auditReason).slice(0, 120)) + (String(rec.auditReason).length > 120 ? '…' : '') + '</div>';
    html += '<div class="prh-muted">读取于 ' + escapeHtml(fmtTime(saved.savedAt)) + ' · 仅保存在本机浏览器</div>';
    ui.rec.innerHTML = html;
  }

  function initUI() {
    if (document.getElementById('playlet-reaudit-helper-host')) return;
    var host = document.createElement('div');
    host.id = 'playlet-reaudit-helper-host';
    host.style.position = 'fixed';
    host.style.right = '0';
    host.style.bottom = '0';
    host.style.zIndex = '2147483647';
    var sr = host.attachShadow ? host.attachShadow({ mode: 'open' }) : null;
    if (!sr) { document.documentElement.appendChild(host); return; }
    var css = ''
      + ':host{all:initial}'
      + '*{box-sizing:border-box}'
      + '.prh-wrap{position:fixed;right:18px;bottom:18px;width:410px;max-width:calc(100vw - 24px);z-index:2147483647;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:#1e293b;line-height:1.5}'
      + '.prh-panel{background:#fff;border:1px solid #d7e2ee;border-radius:14px;box-shadow:0 14px 42px rgba(15,23,42,.22);overflow:hidden}'
      + '.prh-head{display:flex;align-items:center;justify-content:space-between;padding:10px 14px;background:linear-gradient(135deg,#0f766e,#0b7ea3);color:#fff}'
      + '.prh-title{font-size:14px;font-weight:700;letter-spacing:.3px}'
      + '.prh-ver{font-size:11px;font-weight:400;opacity:.8;margin-left:6px}'
      + '.prh-head button{border:0;background:rgba(255,255,255,.18);color:#fff;border-radius:7px;padding:3px 10px;font-size:12px;cursor:pointer}'
      + '.prh-head button:hover{background:rgba(255,255,255,.3)}'
      + '.prh-toggle-glyph{display:none}'
      + '.prh-wrap.is-collapsed{width:58px;max-width:none}'
      + '.prh-wrap.is-collapsed .prh-panel{width:58px;height:58px;border:0;border-radius:50%;box-shadow:0 10px 28px rgba(15,23,42,.3),0 0 0 3px rgba(255,255,255,.85)}'
      + '.prh-wrap.is-collapsed .prh-head{width:58px;height:58px;padding:0;border-radius:50%;justify-content:center;background:linear-gradient(145deg,#14b8a6 0%,#0f766e 52%,#0b7ea3 100%);box-shadow:inset 0 1px 0 rgba(255,255,255,.4)}'
      + '.prh-wrap.is-collapsed .prh-title{display:none}'
      + '.prh-wrap.is-collapsed .prh-head button{position:relative;display:flex;align-items:center;justify-content:center;width:58px;height:58px;padding:0;border-radius:50%;background:transparent;transition:transform .15s ease,background .15s ease}'
      + '.prh-wrap.is-collapsed .prh-head button:hover{background:rgba(255,255,255,.12);transform:scale(1.04)}'
      + '.prh-wrap.is-collapsed .prh-toggle-glyph{display:flex;align-items:center;justify-content:center;font-size:24px;font-weight:800;line-height:1;color:#fff;text-shadow:0 1px 2px rgba(0,0,0,.2)}'
      + '.prh-wrap.is-collapsed .prh-toggle-text{display:none}'
      + '.prh-wrap.is-collapsed .prh-head button::after{content:"";position:absolute;right:9px;top:9px;width:8px;height:8px;border-radius:50%;background:#99f6e4;box-shadow:0 0 0 2px rgba(255,255,255,.5)}'
      + '.prh-body{padding:12px 14px 10px}'
      + '.prh-row{display:flex;gap:8px;align-items:center}'
      + '.prh-input{flex:1;min-width:0;height:34px;border:1px solid #cbd5e1;border-radius:8px;padding:0 10px;font-size:13px;color:#0f172a;background:#fff;outline:none}'
      + '.prh-input:focus{border-color:#0d9488;box-shadow:0 0 0 2px rgba(13,148,136,.15)}'
      + '.prh-btn{height:34px;padding:0 12px;border-radius:8px;border:1px solid #cbd5e1;background:#fff;color:#0f172a;font-size:13px;cursor:pointer;white-space:nowrap}'
      + '.prh-btn:hover{background:#f1f5f9}'
      + '.prh-btn.primary{background:#0f766e;border-color:#0f766e;color:#fff;font-weight:600}'
      + '.prh-btn.primary:hover{background:#0d665f}'
      + '.prh-btn.warn{color:#b45309;border-color:#fcd34d;background:#fffbeb}'
      + '.prh-btn:disabled{opacity:.55;cursor:not-allowed}'
      + '.prh-rec{margin:10px 0 8px;padding:9px 10px;border-radius:9px;background:#f8fafc;border:1px solid #e2e8f0;font-size:12px;word-break:break-all}'
      + '.prh-rec-title{font-weight:700;font-size:13px;color:#0f172a;margin-bottom:3px}'
      + '.prh-rec-meta{color:#334155;margin-bottom:2px}'
      + '.prh-rec-reason{color:#b91c1c;margin:3px 0}'
      + '.prh-muted{color:#64748b;font-size:11.5px;margin-top:2px}'
      + '.prh-dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:#0d9488;margin-right:5px;vertical-align:1px}'
      + '.prh-opts{display:grid;grid-template-columns:1fr 1fr;gap:4px 10px;margin:4px 0 8px;font-size:12px;color:#334155}'
      + '.prh-opts label{display:flex;align-items:center;gap:4px;cursor:pointer;user-select:none}'
      + '.prh-opts input{accent-color:#0f766e;margin:0}'
      + '.prh-actions{display:flex;gap:8px;margin-top:2px}'
      + '.prh-actions .prh-btn{flex:1}'
      + '.prh-log{margin-top:9px;height:118px;overflow:auto;padding:7px 8px;border-radius:8px;background:#0f172a;color:#cbd5e1;font:11.5px/1.55 Consolas,"Microsoft YaHei",monospace;white-space:pre-wrap;word-break:break-all}'
      + '.prh-log:empty::before{content:"日志会显示在这里";color:#64748b}'
      + '.prh-line{margin:0}'
      + '.prh-ok{color:#5eead4}.prh-err{color:#fca5a5}.prh-warn{color:#fcd34d}.prh-step{color:#93c5fd;font-weight:600}'
      + '.prh-foot{margin-top:7px;font-size:11px;color:#94a3b8;line-height:1.45}';

    var html = ''
      + '<style>' + css + '</style>'
      + '<div class="prh-wrap"><div class="prh-panel">'
      + '<div class="prh-head"><span class="prh-title">短剧重提助手<span class="prh-ver">v' + VERSION + '</span></span><button type="button" id="prh-toggle" aria-label="收起短剧重提助手" aria-expanded="true" title="收起短剧重提助手"><span class="prh-toggle-glyph" aria-hidden="true">重</span><span class="prh-toggle-text">收起</span></button></div>'
      + '<div class="prh-body" id="prh-body">'
      + '<div class="prh-row"><input class="prh-input" id="prh-id" placeholder="提审记录 ID 或详情页 URL"><button type="button" class="prh-btn primary" id="prh-load">读取记录</button></div>'
      + '<div class="prh-rec" id="prh-rec"></div>'
      + '<div class="prh-opts">'
      + '<label><input type="checkbox" id="prh-opt-auto">打开提审页自动填入</label>'
      + '<label><input type="checkbox" id="prh-opt-keep">沿用记录加急状态</label>'
      + '<label><input type="checkbox" id="prh-opt-agree">代勾须知并进入下一步</label>'
      + '<label><input type="checkbox" id="prh-opt-eps">剧集页自动勾选全部</label>'
      + '</div>'
      + '<div class="prh-actions"><button type="button" class="prh-btn primary" id="prh-fill">一键填入本页</button><button type="button" class="prh-btn warn" id="prh-stop">停止</button></div>'
      + '<div class="prh-log" id="prh-log"></div>'
      + '<div class="prh-foot">仅操作当前登录账号的本次提审；不会自动点击最终“确认提审”。若页面已有旧草稿，请先取消/清空再填入。</div>'
      + '</div></div></div>';

    sr.innerHTML = html;
    document.documentElement.appendChild(host);

    ui.host = host;
    ui.sr = sr;
    ui.wrap = sr.querySelector('.prh-wrap');
    ui.body = sr.getElementById('prh-body');
    ui.idInput = sr.getElementById('prh-id');
    ui.loadBtn = sr.getElementById('prh-load');
    ui.rec = sr.getElementById('prh-rec');
    ui.log = sr.getElementById('prh-log');
    ui.toggle = sr.getElementById('prh-toggle');
    ui.fillBtn = sr.getElementById('prh-fill');
    ui.stopBtn = sr.getElementById('prh-stop');
    ui.cbAuto = sr.getElementById('prh-opt-auto');
    ui.cbKeep = sr.getElementById('prh-opt-keep');
    ui.cbAgree = sr.getElementById('prh-opt-agree');
    ui.cbEps = sr.getElementById('prh-opt-eps');

    loadSettings();
    ui.cbAuto.checked = settings.autoFill;
    ui.cbKeep.checked = settings.keepExpedited;
    ui.cbAgree.checked = settings.autoAgree;
    ui.cbEps.checked = settings.autoEpisodes;

    function bindOpt(cb, key) { cb.addEventListener('change', function () { settings[key] = !!cb.checked; saveSettings(); }); }
    bindOpt(ui.cbAuto, 'autoFill');
    bindOpt(ui.cbKeep, 'keepExpedited');
    bindOpt(ui.cbAgree, 'autoAgree');
    bindOpt(ui.cbEps, 'autoEpisodes');

    ui.toggle.addEventListener('click', function (ev) {
      ev.stopPropagation();
      setPanelCollapsed(!ui.wrap.classList.contains('is-collapsed'));
    });
    ui.stopBtn.addEventListener('click', function () {
      runtime.cancelled = true;
      log('收到停止请求：将在当前请求/上传返回后停止后续步骤。', 'warn');
    });
    ui.loadBtn.addEventListener('click', onLoadClick);
    ui.fillBtn.addEventListener('click', onFillClick);

    if (routeName() === 'detail') {
      try {
        var qid = new URL(location.href).searchParams.get('id');
        if (qid && /^\d+$/.test(qid)) ui.idInput.value = qid;
      } catch (e) { /* ignore */ }
    }
    renderSavedRecord();
    setPanelCollapsed(false);
  }

  async function onLoadClick() {
    var raw = ui.idInput ? ui.idInput.value : '';
    var id = parseRecordId(raw);
    if (!id) { log('请输入纯数字记录 ID，或包含 id= 的提审详情页 URL。', 'err'); return; }
    if (ui.loadBtn) ui.loadBtn.disabled = true;
    try {
      log('正在读取提审记录 ' + id + ' …', 'step');
      var rec = await fetchRecord(id);
      if (!saveRecord(rec)) throw new Error('记录保存到 localStorage 失败（可能空间不足）');
      renderSavedRecord();
      runtime.fillDoneKey = null;
      runtime.episodeDoneKey = null;
      log('已读取：' + rec._id + ' · ' + rec.name + ' · ' + rec.mediaCount + ' 集', 'ok');
      if (routeName() === 'newAuditForm' && settings.autoFill) { setTimeout(function () { tick(); }, 50); }
    } catch (e) {
      log('读取失败：' + (e && e.message || e), 'err');
    } finally {
      if (ui.loadBtn) ui.loadBtn.disabled = false;
    }
  }

  function onFillClick() {
    var saved = loadSaved();
    if (!saved) { log('还没有已读取的记录，请先点击“读取记录”。', 'err'); return; }
    runtime.fillDoneKey = null;
    runFill(saved.record, { manual: true });
  }

  // ---------------------------------------------------------------------------
  // DOM 操作基础
  // ---------------------------------------------------------------------------
  function findByPlaceholder(d, part) {
    var els = Array.prototype.slice.call(d.querySelectorAll('input[type="text"],textarea'));
    for (var i = 0; i < els.length; i++) {
      if (isVisible(els[i]) && String(els[i].placeholder || '').indexOf(part) >= 0) return els[i];
    }
    return null;
  }

  function findControlGroup(d, labelPrefix) {
    var all = Array.prototype.slice.call(d.querySelectorAll('.weui-desktop-form__control-group'));
    var visible = all.filter(function (g) { return isVisible(g); });
    for (var i = 0; i < visible.length; i++) {
      if (String(visible[i].innerText || '').trim().indexOf(labelPrefix) === 0) return visible[i];
    }
    for (var j = 0; j < all.length; j++) {
      if (String(all[j].innerText || '').trim().indexOf(labelPrefix) === 0) return all[j];
    }
    return null;
  }

  function setTextValue(w, el, val) {
    var proto = el.tagName === 'TEXTAREA' ? w.HTMLTextAreaElement.prototype : w.HTMLInputElement.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, 'value');
    desc.set.call(el, val == null ? '' : String(val));
    el.dispatchEvent(new w.Event('input', { bubbles: true }));
    el.dispatchEvent(new w.Event('change', { bubbles: true }));
  }

  function setByPlaceholder(w, d, phPart, val) {
    var el = findByPlaceholder(d, phPart);
    if (!el) throw new Error('未找到输入框：' + phPart);
    setTextValue(w, el, val);
    return el;
  }

  function clickRadio(w, d, groupLabel, value) {
    var grp = findControlGroup(d, groupLabel);
    if (!grp) throw new Error('未找到单选项组：' + groupLabel);
    var radios = Array.prototype.slice.call(grp.querySelectorAll('input[type="radio"]'));
    var target = null;
    for (var i = 0; i < radios.length; i++) { if (String(radios[i].value) === String(value)) { target = radios[i]; break; } }
    if (!target) throw new Error('“' + groupLabel + '”没有值为 ' + value + ' 的选项');
    if (!target.checked) target.click();
    return target.checked;
  }

  function setGroupCheckbox(w, d, groupLabel, desired) {
    var grp = findControlGroup(d, groupLabel);
    if (!grp) throw new Error('未找到开关：' + groupLabel);
    var cb = grp.querySelector('input[type="checkbox"]');
    if (!cb) throw new Error('未找到复选框：' + groupLabel);
    if (!!cb.checked !== !!desired) cb.click();
    return !!cb.checked;
  }

  function findAgreeCheckbox(d) {
    var boxes = Array.prototype.slice.call(d.querySelectorAll('input[type="checkbox"]'));
    for (var i = 0; i < boxes.length; i++) {
      var lbl = boxes[i].closest ? boxes[i].closest('label') : null;
      if (lbl && String(lbl.innerText || '').indexOf('我已知悉') >= 0) return boxes[i];
    }
    return null;
  }

  function visibleButtons(d, text) {
    return Array.prototype.slice.call(d.querySelectorAll('button')).filter(function (b) {
      return isVisible(b) && String(b.innerText || '').trim() === text;
    });
  }

  // ---------------------------------------------------------------------------
  // Vue / Wujie 内部：定位上传控件与状态
  // ---------------------------------------------------------------------------
  function findUploader(w, d, groupPrefix, containerEl) {
    var app = d.querySelector('#app');
    if (!app) return null;
    var roots = [];
    try {
      if (app._vnode && app._vnode.component) roots.push(app._vnode.component);
      var vapp = app.__vue_app__;
      if (vapp) {
        if (vapp._instance) roots.push(vapp._instance);
        if (vapp._container && vapp._container._vnode && vapp._container._vnode.component) roots.push(vapp._container._vnode.component);
      }
    } catch (e) { /* ignore */ }
    var root = null;
    for (var i = 0; i < roots.length; i++) { if (roots[i] && roots[i].subTree) { root = roots[i]; break; } }
    if (!root) return null;
    var found = null;
    var seen = new Set();
    function visit(v) {
      if (!v || typeof v !== 'object' || seen.has(v) || found) return;
      seen.add(v);
      if (v.component) {
        var c = v.component;
        var name = c.type && (c.type.__name || c.type.name);
        if (name === 'CustomFileUpload') {
          var el = c.subTree && c.subTree.el;
          if (containerEl) {
            if (el && (el === containerEl || (containerEl.contains && containerEl.contains(el)))) { found = c; return; }
          } else if (groupPrefix) {
            var grp = null;
            try { grp = el && el.closest ? el.closest('.weui-desktop-form__control-group') : null; } catch (e) { grp = null; }
            if (grp && String(grp.innerText || '').trim().indexOf(groupPrefix) === 0) { found = c; return; }
          }
        }
        visit(c.subTree);
      }
      if (Array.isArray(v.children)) { for (var k = 0; k < v.children.length; k++) { var ch = v.children[k]; if (ch && typeof ch === 'object') visit(ch); } }
      if (v.suspense) visit(v.suspense.activeBranch || v.suspense.pendingBranch);
    }
    visit(root.subTree);
    return found;
  }

  function refValue(ref) {
    // Vue 3 的 RefImpl 把 value 定义在原型上（getter），不是 own property，必须用 in 判断。
    if (ref && typeof ref === 'object' && 'value' in ref) {
      try { return ref.value; } catch (e) { return ref; }
    }
    return ref;
  }

  function uploaderFiles(target) {
    if (!target || !target.exposed || !target.exposed.uploadedFiles) return null;
    var arr = refValue(target.exposed.uploadedFiles);
    return Array.isArray(arr) ? arr.slice() : null;
  }

  async function attachAndWait(w, target, input, files, expectedNames, timeoutMs) {
    if (!target) throw new Error('未找到上传控件（页面结构可能已变化）');
    if (!input) throw new Error('未找到文件输入框');
    var dt = new w.DataTransfer();
    for (var i = 0; i < files.length; i++) dt.items.add(files[i]);
    input.files = dt.files;
    input.dispatchEvent(new w.Event('input', { bubbles: true }));
    input.dispatchEvent(new w.Event('change', { bubbles: true }));
    var end = Date.now() + timeoutMs;
    var last = [];
    while (Date.now() < end) {
      if (runtime.cancelled) throw new Error('任务已停止');
      await sleep(450);
      if (!input.isConnected || !isContextCurrent(input.ownerDocument)) {
        var stale = new Error('页面在素材上传期间刷新/切换了文档');
        stale.stale = true;
        throw stale;
      }
      var arr = uploaderFiles(target);
      if (!arr) continue;
      last = arr;
      var okAll = true;
      for (var n = 0; n < expectedNames.length; n++) {
        var match = null;
        for (var k = 0; k < arr.length; k++) { if (arr[k] && arr[k].name === expectedNames[n]) { match = arr[k]; break; } }
        if (!match) { okAll = false; continue; }
        if (match.error) throw new Error('上传失败：' + expectedNames[n] + ' — ' + (match.msg || match.errorMsg || '未知错误'));
        if (match.uploading || !match.extInfo || !match.extInfo.content) { okAll = false; }
      }
      if (okAll) return arr.filter(function (f) { return expectedNames.indexOf(f.name) >= 0; });
    }
    var pending = last.filter(function (f) { return expectedNames.indexOf(f.name) >= 0; }).map(function (f) { return f.name + (f.error ? '(失败)' : f.uploading ? '(上传中' + (f.progress || 0) + '%)' : '(处理中)'); });
    throw new Error('上传超时：' + (pending.length ? pending.join('、') : expectedNames.join('、')));
  }

  // 等待某个上传控件挂载（页面条件渲染：例如关闭 AI内容声明 时 AI制作证明 区可能尚未挂载）。
  // 等待期间若页面文档已刷新则抛出 stale 让上层自动重试。
  async function waitForUploader(w, d, prefix, containerEl, timeoutMs) {
    var end = Date.now() + (timeoutMs || 15000);
    while (Date.now() < end) {
      if (runtime.cancelled) return null;
      if (!isContextCurrent(d)) { var stale = new Error('页面文档已刷新'); stale.stale = true; throw stale; }
      var t = findUploader(w, d, prefix, containerEl);
      if (t) return t;
      await sleep(250);
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // 第 1 步：文字、单选项、开关
  // ---------------------------------------------------------------------------
  async function fillStep1Base(w, d, rec) {
    var ex = rec.extraInfo || {};
    var other = ex.otherInfo || {};
    var copy = ex.copyright || {};
    var qual = ex.qualificationInfo || {};
    var series = ex.seriesInfo || {};

    setByPlaceholder(w, d, '待提审剧目的名称', rec.name || '');
    setByPlaceholder(w, d, '请介绍相关剧情概要', rec.description || '');
    setByPlaceholder(w, d, '请给出剧目推荐理由', other.recommendations || '');
    var countEl = findByPlaceholder(d, '总剧集数量');
    if (countEl) {
      setTextValue(w, countEl, String(rec.mediaCount == null ? '' : rec.mediaCount));
    } else {
      // “重新提审”模式下总集数通常是只读文本（如 “66”），不会渲染成输入框。
      var countGrp = findControlGroup(d, '总集数');
      if (!countGrp) throw new Error('未找到总集数字段');
      var shownMatch = String(countGrp.innerText || '').match(/\d+/);
      var shown = shownMatch ? shownMatch[0] : '';
      if (shown && String(shown) !== String(rec.mediaCount)) throw new Error('总集数是只读的，页面显示 ' + shown + '，与记录 ' + rec.mediaCount + ' 不一致');
      log('总集数为只读文本：' + (shown || '页面显示与记录一致'), 'info');
    }
    setByPlaceholder(w, d, '制作方主体名称', rec.producer || '');

    clickRadio(w, d, '是否为系列季度剧', String(Number(series.relationType) === 1 ? 1 : 0));
    clickRadio(w, d, '剧目类型', String(rec.dramaType));
    if (copy.copyrightRole != null) clickRadio(w, d, '提审身份', String(copy.copyrightRole));
    if (copy.copyrightVerification != null) clickRadio(w, d, '版权验证方式', String(copy.copyrightVerification));

    var aiDeclared = Number(other.contentDeclared) === 1;
    setGroupCheckbox(w, d, 'AI内容声明', aiDeclared);

    var qType = String(qual.type == null ? 1 : qual.type);
    clickRadio(w, d, '剧目资质', qType);
    await sleep(550);
    if (qType === '2') {
      var costEl = await waitUntil(function () { return findByPlaceholder(d, '剧目制作成本'); }, 4000, 200);
      if (!costEl) throw new Error('未出现“剧目制作成本”输入框（剧目资质=其他微短剧）');
      setTextValue(w, costEl, String(qual.costOfProduction == null ? '' : qual.costOfProduction));
    }

    if (settings.keepExpedited) {
      var expedited = Number(rec.expedited) > 0;
      var grp = findControlGroup(d, '是否加急');
      if (grp) {
        var cb = grp.querySelector('input[type="checkbox"]');
        if (cb) {
          if (!!cb.checked !== expedited) cb.click();
          log('是否加急：' + (expedited ? '按记录开启（提交时可能占用当日加急次数）' : '按记录关闭'), expedited ? 'warn' : 'info');
        }
      } else if (expedited) { log('未找到“是否加急”开关，已跳过', 'warn'); }
    }
  }

  // ---------------------------------------------------------------------------
  // 第 1 步：图片/证明上传（下载原素材 → 填入文件输入框 → 等页面自己的上传完成）
  // ---------------------------------------------------------------------------
  function hasUploadedInGroup(grp) {
    if (!grp) return false;
    var text = String(grp.innerText || '');
    if (text.indexOf('重新选择') >= 0) return true;
    if (grp.querySelector('.ai-proof-item a')) return true;
    if (grp.querySelector('.file-delete-icon')) return true;
    if (/\(\d+(?:\.\d+)?MB\)/.test(text)) return true;
    return false;
  }

  async function uploadSingleImage(w, d, token, recId, cfg) {
    // cfg: { prefix, id, label, fileName, timeoutMs }
    var grp = findControlGroup(d, cfg.prefix);
    if (!grp) throw new Error('未找到上传区：' + cfg.label);
    if (hasUploadedInGroup(grp)) { log(cfg.label + '：页面已有素材，跳过', 'info'); return; }
    log(cfg.label + '：下载原素材并填入…', 'step');
    var buf = await fetchOriginalBuffer(w, token, cfg.id);
    if (buf.byteLength > MAX_IMAGE_BYTES) throw new Error(cfg.label + ' 超过 10MB 限制：' + buf.byteLength);
    var fname = cfg.fileName;
    var ftype = 'image/jpeg';
    if (isPdfBuffer(buf)) { fname = fname.replace(/\.jpg$/i, '.pdf'); ftype = 'application/pdf'; }
    var file = new w.File([buf], fname, { type: ftype });
    var target = await waitForUploader(w, d, cfg.prefix, null, 15000);
    var input = grp.querySelector('input[type="file"]');
    await attachAndWait(w, target, input, [file], [fname], cfg.timeoutMs || 90000);
    log(cfg.label + '：上传完成（' + (buf.byteLength / 1048576).toFixed(2) + ' MB）', 'ok');
  }

  async function uploadProofs(w, d, token, recId, ids) {
    var prefix = '剧目制作证明材料';
    var grp = findControlGroup(d, prefix);
    if (!grp) throw new Error('未找到“剧目制作证明材料”上传区');
    if (!ids.length) { log('剧目制作证明材料：记录中没有文件，跳过', 'warn'); return; }
    if (hasUploadedInGroup(grp)) { log('剧目制作证明材料：页面已有素材，跳过', 'info'); return; }
    log('剧目制作证明材料：下载并上传 ' + ids.length + ' 个文件…', 'step');
    var files = [];
    var names = [];
    for (var i = 0; i < ids.length; i++) {
      var buf = await fetchOriginalBuffer(w, token, ids[i]);
      var ext = isPdfBuffer(buf) ? '.pdf' : '.jpg';
      var mime = ext === '.pdf' ? 'application/pdf' : 'image/jpeg';
      var fname = 'pr' + recId + '_proof_' + (i + 1) + ext;
      files.push(new w.File([buf], fname, { type: mime }));
      names.push(fname);
      if (runtime.cancelled) throw new Error('任务已停止');
    }
    var target = await waitForUploader(w, d, prefix, null, 15000);
    var input = grp.querySelector('input[type="file"]');
    await attachAndWait(w, target, input, files, names, 240000);
    log('剧目制作证明材料：' + names.length + ' 个文件上传完成', 'ok');
  }

  async function uploadCostReport(w, d, token, recId, id) {
    var label = '成本配置比例情况报告';
    var qual = findControlGroup(d, '剧目资质');
    if (!qual) throw new Error('未找到“剧目资质”区域');
    if (String(qual.innerText || '').indexOf('重新选择') >= 0) { log(label + '：页面已有素材，跳过', 'info'); return; }
    log(label + '：下载原素材并填入…', 'step');
    var buf = await fetchOriginalBuffer(w, token, id);
    if (buf.byteLength > MAX_IMAGE_BYTES) throw new Error(label + ' 超过 10MB 限制：' + buf.byteLength);
    var ext = isPdfBuffer(buf) ? '.pdf' : '.jpg';
    var mime = ext === '.pdf' ? 'application/pdf' : 'image/jpeg';
    var fname = 'pr' + recId + '_cost' + ext;
    var file = new w.File([buf], fname, { type: mime });
    var input = qual.querySelector('input[type="file"]');
    if (!input) throw new Error('未找到成本报告文件输入框');
    var target = await waitForUploader(w, d, null, qual, 15000);
    await attachAndWait(w, target, input, [file], [fname], 90000);
    log(label + '：上传完成（' + (buf.byteLength / 1048576).toFixed(2) + ' MB）', 'ok');
  }

  async function bindAiProofs(w, d, rec) {
    var label = 'AI制作证明';
    var list = (rec.extraInfo && rec.extraInfo.otherInfo && rec.extraInfo.otherInfo.aiSoftwareOwnershipProofList) || [];
    var grp = findControlGroup(d, label);
    if (!grp) { if (list.length) log('未找到“AI制作证明”上传区，已跳过', 'warn'); return; }
    if (!list.length) { log('AI制作证明：记录中没有视频素材，跳过', 'warn'); return; }

    // 已有同样数量的条目则检查是否与记录一致
    var existLinks = Array.prototype.slice.call(grp.querySelectorAll('.ai-proof-item a'));
    if (existLinks.length === list.length) {
      var allSame = true;
      for (var i = 0; i < existLinks.length; i++) {
        var m = String(existLinks[i].getAttribute('href') || '').match(/[?&]id=([^&]+)/);
        if (!m || m[1] !== list[i].mediaId) { allSame = false; break; }
      }
      if (allSame) { log('AI制作证明：页面已有 ' + existLinks.length + ' 项且与记录一致，跳过', 'info'); return; }
    }

    log('AI制作证明：填入记录中的 ' + list.length + ' 个视频素材引用…', 'step');
    // 前一个上传完成时 Vue 可能正在重渲染，给组件树一点稳定时间并重试查找。
    var target = null;
    var tEnd = Date.now() + 20000;
    while (Date.now() < tEnd) {
      if (runtime.cancelled) throw new Error('任务已停止');
      if (!isContextCurrent(d)) { var stale = new Error('页面文档已刷新'); stale.stale = true; throw stale; }
      target = findUploader(w, d, label);
      if (target) break;
      await sleep(300);
    }
    if (target && target.vnode && target.vnode.props && typeof target.vnode.props.onChange === 'function') {
      var fake = list.map(function (x, idx) {
        return { name: 'AI制作证明_' + (idx + 1) + '.mp4', size: 0, uploading: false, progress: 100, error: false, extInfo: { content: x.mediaId, type: 'video', location: 'tmpfile', kind: 'video' } };
      });
      target.vnode.props.onChange(null, fake);
      await sleep(1000);
      var links = Array.prototype.slice.call(grp.querySelectorAll('.ai-proof-item a'));
      if (links.length === list.length) { log('AI制作证明：已填入 ' + links.length + ' 项（复用记录原素材 ID）', 'ok'); return; }
      throw new Error('快速填入后页面只显示 ' + links.length + '/' + list.length + ' 项');
    }
    throw new Error('未找到 AI制作证明 的页面绑定入口（网站前端可能已更新）；请人工上传 ' + list.length + ' 个视频素材');
  }

  async function fillUploads(w, d, rec) {
    var token = getToken();
    var recId = String(rec._id);
    var ex = rec.extraInfo || {};
    var other = ex.otherInfo || {};
    var copy = ex.copyright || {};
    var qual = ex.qualificationInfo || {};

    if (rec.coverMaterialId) {
      await uploadSingleImage(w, d, token, recId, { prefix: '剧目海报', id: rec.coverMaterialId, label: '剧目海报', fileName: 'pr' + recId + '_cover.jpg', timeoutMs: 90000 });
    } else { log('剧目海报：记录中没有素材 ID，跳过', 'warn'); }

    if (other.promotionPoster) {
      await uploadSingleImage(w, d, token, recId, { prefix: '推广海报', id: other.promotionPoster, label: '推广海报', fileName: 'pr' + recId + '_promo.jpg', timeoutMs: 90000 });
    } else { log('推广海报：记录为空（选填），跳过', 'info'); }

    if (Array.isArray(copy.proofOfProduction) && copy.proofOfProduction.length) {
      await uploadProofs(w, d, token, recId, copy.proofOfProduction);
    } else { log('剧目制作证明材料：记录中没有素材，跳过', 'warn'); }

    if (String(qual.type) === '2' && qual.costCommitmentLetter) {
      await uploadCostReport(w, d, token, recId, qual.costCommitmentLetter);
    } else if (String(qual.type) === '2') {
      log('成本配置比例情况报告：记录中没有素材 ID，跳过', 'warn');
    }

    await bindAiProofs(w, d, rec);
  }

  // ---------------------------------------------------------------------------
  // 第 2 步：剧集搜索与勾选
  // ---------------------------------------------------------------------------
  function isStep1Form(d) {
    return !!findByPlaceholder(d, '待提审剧目的名称');
  }

  function footerInfo(d) {
    var m = String(d.body.innerText || '').match(/已选\s*(\d+)\s*\/\s*(\d+)\s*集/);
    return m ? { selected: Number(m[1]), total: Number(m[2]), text: m[0] } : null;
  }

  function isStep2(d) {
    var searchInput = null;
    var inputs = Array.prototype.slice.call(d.querySelectorAll('input[type="text"]'));
    for (var i = 0; i < inputs.length; i++) { if (isVisible(inputs[i]) && String(inputs[i].placeholder || '').indexOf('搜索文件名') >= 0) { searchInput = inputs[i]; break; } }
    return !!(searchInput && footerInfo(d));
  }

  function findNextPageElement(d) {
    var nodes = Array.prototype.slice.call(d.querySelectorAll('a,button,li,span,div'));
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (!isVisible(n)) continue;
      if (n.children && n.children.length === 0 && String(n.innerText || '').trim() === '下一页') return n;
    }
    return null;
  }

  function getSearchInput(d) {
    var inputs = Array.prototype.slice.call(d.querySelectorAll('input[type="text"]'));
    for (var i = 0; i < inputs.length; i++) { if (isVisible(inputs[i]) && String(inputs[i].placeholder || '').indexOf('搜索文件名') >= 0) return inputs[i]; }
    return null;
  }

  async function selectByKeyword(w, d, keyword, targetIds, selectedIds) {
    var input = getSearchInput(d);
    if (!input) throw new Error('未找到“搜索文件名”输入框');
    setTextValue(w, input, keyword);
    try { input.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true })); } catch (e) { /* ignore */ }
    var searchBtn = Array.prototype.slice.call(d.querySelectorAll('button')).filter(function (b) { return isVisible(b) && String(b.className || '').indexOf('weui-desktop-search__btn') >= 0; })[0];
    if (searchBtn) searchBtn.click();
    await sleep(2000);
    var added = 0;
    var lastSig = '';
    for (var page = 1; page <= 80; page++) {
      if (runtime.cancelled) throw new Error('任务已停止');
      if (page > 1) await sleep(1300);
      var rows = Array.prototype.slice.call(d.querySelectorAll('tbody tr')).filter(function (tr) { return isVisible(tr); });
      var sig = rows.map(function (tr) { var c = tr.querySelector('input[type="checkbox"]'); return c ? String(c.value) : ''; }).join(',');
      if (page > 1 && sig === lastSig) break; // 翻页未生效
      lastSig = sig;
      for (var i = 0; i < rows.length; i++) {
        var cb = rows[i].querySelector('input[type="checkbox"]');
        if (!cb) continue;
        var id = String(cb.value);
        if (!targetIds.has(id)) continue;
        if (!cb.checked) { cb.click(); added++; await sleep(35); }
        selectedIds.add(id);
      }
      await sleep(350);
      if (selectedIds.size >= targetIds.size) break;
      var next = findNextPageElement(d);
      if (!next) break;
      next.click();
      await sleep(1250);
    }
    return { added: added };
  }

  async function selectEpisodes(rec) {
    var c = getCtx();
    if (!c) throw new Error('未找到页面应用上下文');
    var w = c.w, d = c.d;
    if (!isStep2(d)) { log('当前不在“剧集文件选取”步骤，未执行剧集勾选', 'warn'); return; }
    var list = (rec.extraInfo && rec.extraInfo.mediaInfo) || [];
    var targetIds = new Set(list.map(function (x) { return String(x._id); }));
    var expected = targetIds.size;
    if (!expected) throw new Error('记录里没有 mediaInfo 剧集列表，无法自动勾选');
    log('剧集：记录 ' + expected + ' 集，开始搜索并勾选…', 'step');
    var selectedIds = new Set();
    var name = String(rec.name || '').trim();
    var keywords = [];
    if (name) keywords.push(name);
    if (name.length > 6) keywords.push(name.slice(0, 6));
    if (name.length > 4) keywords.push(name.slice(0, 4));
    for (var k = 0; k < keywords.length; k++) {
      if (runtime.cancelled) throw new Error('任务已停止');
      if (k > 0 && selectedIds.size >= expected) break;
      var r = await selectByKeyword(w, d, keywords[k], targetIds, selectedIds);
      log('搜索“' + keywords[k] + '”：本轮新勾选 ' + r.added + ' 集，累计 ' + selectedIds.size + '/' + expected, 'info');
      if (selectedIds.size >= expected) break;
    }
    await sleep(500);
    var foot = footerInfo(d);
    if (selectedIds.size >= expected) {
      log('剧集勾选完成：页面显示“' + (foot ? foot.text : '已选 ' + selectedIds.size + ' 集') + '”', 'ok');
    } else {
      log('剧集只匹配到 ' + selectedIds.size + '/' + expected + ' 集（页面显示“' + (foot ? foot.text : '未知') + '”），请人工核对补齐', 'err');
    }
  }

  // ---------------------------------------------------------------------------
  // 主流程
  // ---------------------------------------------------------------------------
  async function agreeAndNext(w, d, rec) {
    var agree = findAgreeCheckbox(d);
    if (!agree) throw new Error('未找到《审核服务使用须知》勾选框');
    if (!agree.checked) { agree.click(); await sleep(350); }
    var nextBtn = visibleButtons(d, '下一步')[0];
    if (!nextBtn) throw new Error('未找到“下一步”按钮');
    nextBtn.click();
    var ctx2 = await waitUntil(function () { var c = getCtx(); return c && isStep2(c.d) ? c : null; }, 15000, 350);
    if (!ctx2) {
      var detail = '';
      try {
        detail = Array.prototype.slice.call(d.querySelectorAll('.weui-desktop-form__msg'))
          .filter(function (el) { return isVisible(el) && String(el.innerText || '').trim(); })
          .map(function (el) { return String(el.innerText || '').trim(); })
          .slice(0, 4).join('；');
      } catch (e2) { detail = ''; }
      throw new Error('点击“下一步”后未进入剧集页' + (detail ? '：' + detail : '，请检查页面红色校验提示'));
    }
    log('已进入“剧集文件选取”', 'ok');
    if (settings.autoEpisodes) {
      runtime.episodeDoneKey = 'ep:' + String(rec._id);
      await selectEpisodes(rec);
    }
  }

  async function runFill(rec, opts) {
    if (runtime.busy || runtime.selecting) { log('已有任务正在执行，请稍候…', 'warn'); return false; }
    runtime.busy = true;
    runtime.cancelled = false;
    try {
      log('开始填入记录 ' + rec._id + '：' + (rec.name || ''), 'step');
      // 微前端（Wujie）是异步挂载的，且加载期间可能替换 document：等同一个上下文连续稳定
      // 一段时间、关键上传子组件都已挂载后再开始，避免拿到很快失效的旧上下文。
      var ctx = await getStableCtx(60000);
      if (!ctx) throw new Error('未找到第 1 步提审表单（请确认当前在“发起剧目提审/重新提审”的“剧目信息填写”步骤，并等待页面加载完成）' + (runtime.lastDiag ? '；诊断：' + runtime.lastDiag : ''));
      var w = ctx.w, d = ctx.d;

      await fillStep1Base(w, d, rec);
      if (!isContextCurrent(d)) { var se1 = new Error('页面已刷新'); se1.stale = true; throw se1; }
      log('文本字段与选项已写入', 'ok');

      await fillUploads(w, d, rec);
      if (!isContextCurrent(d)) { var se2 = new Error('页面已刷新'); se2.stale = true; throw se2; }

      log('第 1 步内容与素材填入完成', 'ok');
      if (settings.autoAgree) {
        await agreeAndNext(w, d, rec);
      } else {
        log('请人工核对后勾选《审核服务使用须知》并点“下一步”；进入剧集页后会自动勾选本记录剧集。', 'info');
      }
      if (String(d.body.innerText || '').slice(0, 260).indexOf('发起剧目提审') >= 0) {
        log('提示：空白“发起剧目提审”页沿用原剧名时，平台可能校验“名称已存在”；原记录重提请从详情页的“重新提审”入口进入，或按业务需要调整剧名。', 'info');
      }
      return true;
    } catch (e) {
      var msg = e && e.message ? e.message : String(e);
      if (e && e.stale) {
        log('页面在填入过程中刷新/切换，稍后自动重试…', 'warn');
        runtime.fillDoneKey = null;
        setTimeout(function () { tick(); }, 1800);
        return false;
      }
      log('失败/中止：' + msg, 'err');
      // 注意：不要用 console.error——扩展管理页会把被捕获的 console.error 也标成红色“错误”。
      // 真实错误已经写入浮窗日志（log(..., 'err')），这里仅用 warn 保留调试信息。
      try { console.warn('[重提助手] 已捕获并记录到浮窗日志：', e); } catch (x) { /* ignore */ }
      return false;
    } finally {
      runtime.busy = false;
    }
  }

  async function getStableCtx(timeoutMs) {
    // v1.0.3：不再要求 c.w / c.d / documentElement 引用在若干秒内保持同一身份！
    // 微前端/Wujie 或调试环境可能每次读取 w.document 都返回不同的代理包装、或高频重建子文档，
    // 旧逻辑会永远等不到“同一引用连续 1.8 秒”而误报“未找到稳定表单”（即使表单明明可见）。
    // 现在只要在超时内任意一刻拿到 Wujie 上下文且第 1 步表单可见就立即开始；
    // 开始后若页面真的刷新/切换文档，fillStep1Base/fillUploads 的 stale 检查会捕获并自动重试。
    var start = Date.now();
    var timeout = timeoutMs || 60000;
    var polls = 0, ctxOk = 0, formOk = 0, lastFormReason = '';
    while (Date.now() - start < timeout) {
      if (runtime.cancelled) { runtime.lastDiag = '已手动停止'; return null; }
      polls++;
      var c = getCtx();
      if (c) {
        ctxOk++;
        if (isStep1Form(c.d)) {
          formOk++;
          runtime.lastDiag = '';
          return c;
        }
        lastFormReason = '已拿到页面上下文但表单输入框不可见（可能仍在加载，或当前不在第1步）';
      } else {
        lastFormReason = '尚未拿到 window.__MICRO_APP_PROXY_WINDOW__.document 或其中 #app（微前端尚未挂载）';
      }
      await sleep(300);
    }
    runtime.lastDiag = '轮询' + polls + '次，拿到上下文' + ctxOk + '次，表单可见' + formOk + '次；' + lastFormReason;
    return null;
  }

  async function tick() {
    if (runtime.tickBusy || runtime.busy || runtime.selecting) return;
    runtime.tickBusy = true;
    try {
      ensureUIAttached();
      if (routeName() !== 'newAuditForm') return;
      var saved = loadSaved();
      if (!saved) return;
      var rec = saved.record;
      var key = String(rec._id);
      var c = getCtx();
      if (!c) return;
      var w = c.w, d = c.d;
      if (isStep1Form(d)) {
        if (settings.autoFill && runtime.fillDoneKey !== key) {
          runtime.fillDoneKey = key;
          await runFill(rec, { auto: true });
          return;
        }
      }
      if (settings.autoEpisodes && isStep2(d)) {
        var epKey = 'ep:' + key;
        if (runtime.episodeDoneKey !== epKey) {
          runtime.episodeDoneKey = epKey;
          runtime.selecting = true;
          try {
            await selectEpisodes(rec);
          } catch (e) {
            log('剧集勾选失败：' + (e && e.message || e), 'err');
          } finally {
            runtime.selecting = false;
          }
        }
      }
    } finally {
      runtime.tickBusy = false;
    }
  }

  // 诊断入口（只暴露只读调试函数/状态，不影响正常使用）
  window.__PLAYLET_REAUDIT_HELPER__.debug = {
    version: VERSION,
    findUploader: findUploader,
    getRuntime: function () { return runtime; },
    getSettings: function () { return Object.assign({}, settings); }
  };

  // ---------------------------------------------------------------------------
  // 启动
  // ---------------------------------------------------------------------------
  function safeTick() {
    // tick 是 async；任何未预期的异常都不能变成未处理的 Promise 拒绝（会显示在扩展管理页的“错误”里）。
    try {
      var p = tick();
      if (p && typeof p.catch === 'function') {
        p.catch(function (e) {
          try { console.warn('[重提助手] tick 已捕获异常：', e); } catch (x) { /* ignore */ }
          try { log('后台巡检异常：' + (e && e.message || e), 'err'); } catch (x2) { /* ignore */ }
        });
      }
    } catch (e) {
      try { console.warn('[重提助手] tick 同步异常：', e); } catch (x) { /* ignore */ }
    }
  }

  function boot() {
    try { initUI(); } catch (e) { /* UI 注入失败不影响继续尝试 */ }
    var saved = loadSaved();
    if (saved) {
      log('已载入本机保存的提审记录：' + saved.record._id + ' · ' + saved.record.name + '（' + saved.record.mediaCount + ' 集）', 'info');
    } else {
      log('就绪。输入提审记录 ID 或详情页 URL 读取记录。', 'info');
    }
    try { if (routeName() === 'detail') log('当前为提审记录详情页：可直接点“读取记录”。', 'info'); } catch (e) { /* ignore */ }
    safeTick();
    setInterval(safeTick, 1200);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
