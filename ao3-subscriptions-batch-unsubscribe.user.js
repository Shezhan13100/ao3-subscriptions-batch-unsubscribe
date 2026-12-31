// ==UserScript==
// @name         AO3 订阅列表·批量取消（个人自用）
// @namespace    local.ao3.bulk-unsubscribe
// @version      1.0.0
// @description  在 AO3 的 Subscriptions 页面注入复选框、筛选、预览与低频串行批量取消功能（仅自己使用，不公开发布）
// @author       self
// @match        https://archiveofourown.org/users/*/subscriptions*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

/*
 * 使用说明（首次安装）：
 * 1. 浏览器安装 Tampermonkey（油猴）扩展；
 * 2. 打开 Tampermonkey 管理面板 →「添加新脚本」→ 用本文件全部内容替换默认模板 → Ctrl+S 保存；
 * 3. 登录 AO3，打开 https://archiveofourown.org/users/你的用户名/subscriptions
 * 4. 页面右下角会出现「AO3 订阅 · 批量取消」面板，右上角每条订阅前会出现一个复选框。
 *
 * 工作原理：AO3 的每条订阅在页面上都是一个独立的小表单（POST 到 /users/<用户名>/subscriptions/<id>，
 * 并带隐藏字段 _method=delete）。脚本按顺序读出这些表单里的 action 与 authenticity_token，
 * 逐条发送同源 fetch 请求，每条之间随机等待 2～3.5 秒，避免并发过快触发站点限流。
 */

(function () {
  'use strict';

  /* ============================================================
   * 0. 可调参数（想保守一点就把间隔改大）
   * ============================================================ */
  const CONFIG = {
    minDelayMs: 2000,          // 每条请求之间的最短等待（毫秒）
    maxDelayMs: 3500,          // 每条请求之间的最长等待（毫秒），实际在两者之间随机取值
    maxRetries: 2,             // 网络错误 / HTTP 429 / HTTP 5xx 时的最大重试次数
    retryBackoffMs: 8000,      // 重试前等待基数：第 n 次重试前等待 n × 该值
    maxConsecutiveFailures: 3, // 连续失败达到该数量后自动停止，避免持续冲击站点
  };

  /* 防止页面重载或脚本被重复注入时，把面板 / 复选框挂两遍 */
  if (window.__ao3BulkUnsubscribeLoaded) return;
  window.__ao3BulkUnsubscribeLoaded = true;

  /* 「删除全部订阅」确认页本身没有订阅条目，直接跳过，不注入面板 */
  if (/\/subscriptions\/(confirm_)?delete_all/.test(location.pathname)) return;

  /* ============================================================
   * 1. 小工具函数
   * ============================================================ */
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
  const collapse = (s) => (s || '').replace(/\s+/g, ' ').trim();

  /* 从 <meta name="csrf-token"> 读取页面的 Rails CSRF token（表单里找不到 token 时的兜底） */
  function getMetaToken() {
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.content : '';
  }

  /* ============================================================
   * 2. 解析订阅列表
   * AO3 模板结构（来自 otwarchive 开源仓库 app/views/subscriptions/index.html.erb）：
   *   <dl class="subscription index group">
   *     <dt><a href="/works/123">作品名</a> (Work) by 作者</dt>
   *     <dd>
   *       <form action="/users/<login>/subscriptions/<id>" method="post">
   *         <input type="hidden" name="_method" value="delete">
   *         <input type="hidden" name="authenticity_token" value="...">
   *         <input type="submit" value="Unsubscribe from 作品名">
   *       </form>
   *     </dd>
   *     ...
   *   </dl>
   * ============================================================ */
  function collectRows() {
    const dl = document.querySelector('dl.subscription.index');
    if (!dl) return [];

    const list = [];
    dl.querySelectorAll('dd').forEach((dd) => {
      /* 找到该条目里的取消订阅表单（action 形如 /users/xxx/subscriptions/123456） */
      const form = dd.querySelector('form[action*="/subscriptions/"]');
      if (!form) return;

      /* 对应的标题节点是它前面的兄弟节点 dt */
      const dt = dd.previousElementSibling && dd.previousElementSibling.tagName === 'DT'
        ? dd.previousElementSibling
        : null;
      if (!dt) return;

      /* 优先从提交按钮的文案「Unsubscribe from XXX」里取名字，取不到再用 dt 的全部文本 */
      let name = '';
      const submit = form.querySelector('input[type="submit"], button[type="submit"]');
      if (submit) {
        name = submit.tagName === 'INPUT' ? (submit.value || '') : (submit.textContent || '');
        name = name.replace(/^Unsubscribe(\s+from)?\s*/i, '');
      }
      if (!name) name = collapse(dt.textContent);

      /* 从 action 里提取订阅 id，仅用于日志与调试 */
      const idMatch = form.getAttribute('action').match(/\/subscriptions\/(\d+)/);
      const id = idMatch ? idMatch[1] : '?';

      /* 表单里的 authenticity_token（每次请求前会重新读一遍，防止会话轮换后失效） */
      const tokenInput = form.querySelector('input[name="authenticity_token"]');

      list.push({
        id,                                             // 订阅记录 id
        name,                                           // 展示与日志用名称
        rawDt: collapse(dt.textContent),                // 标题整行文本（用于关键词筛选）
        action: form.getAttribute('action'),            // 取消订阅请求地址
        form,                                           // 表单 DOM（用于重新读 token）
        dt,                                             // 标题节点（用于插入复选框 / 删除行）
        dd,                                             // 内容节点（包含取消表单）
        token: tokenInput ? tokenInput.value : '',      // 初始 token
        checkbox: null,                                 // 稍后挂上的复选框
        label: null,                                    // 复选框外层 label
        deleted: false,                                 // 是否已被脚本成功取消
      });
    });
    return list;
  }

  /* ============================================================
   * 3. 给每条订阅前插入复选框
   * ============================================================ */
  const pageStyle = document.createElement('style');
  pageStyle.textContent = `
    .ao3-bu-check { display:inline-block; vertical-align:middle; margin:0 .5em .2em 0; padding:2px 5px;
                    border:1px solid #8a0000; border-radius:3px; background:#fff; line-height:1; }
    .ao3-bu-check input { margin:0; vertical-align:middle; cursor:pointer; }
    .ao3-bu-hidden { display:none !important; }
  `;
  document.head.appendChild(pageStyle);

  function mountCheckbox(row) {
    /* 用 label 包住复选框，点击小块空白也能勾选 */
    const label = document.createElement('label');
    label.className = 'ao3-bu-check';
    label.title = '勾选后可在右下角面板批量取消订阅';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.dataset.ao3buId = row.id;

    label.appendChild(cb);
    row.dt.insertBefore(label, row.dt.firstChild); // 放在标题最前面，不影响原有链接和排版
    row.checkbox = cb;
    row.label = label;
  }

  /* ============================================================
   * 4. 构建右下角控制面板（使用 Shadow DOM 隔离样式，避免污染 AO3 页面）
   * ============================================================ */
  let rows = collectRows();

  const host = document.createElement('div');
  host.id = 'ao3-bu-host';
  host.style.cssText = [
    'position:fixed', 'right:16px', 'bottom:16px', 'z-index:2147483000',
    'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif',
  ].join(';');
  document.body.appendChild(host);

  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      * { box-sizing: border-box; }
      .panel { width: 330px; background:#fff; color:#222; border:1px solid #d7d7d7; border-radius:10px;
               box-shadow:0 8px 24px rgba(0,0,0,.18); font-size:13px; line-height:1.45; overflow:hidden; }
      .head { display:flex; align-items:center; justify-content:space-between; padding:8px 12px;
              background:#8a0000; color:#fff; font-weight:600; }
      .head button { background:transparent; border:1px solid rgba(255,255,255,.6); color:#fff;
                     border-radius:4px; font-size:12px; padding:1px 8px; cursor:pointer; }
      .body { padding:10px 12px 12px; display:flex; flex-direction:column; gap:8px; }
      .body[hidden] { display:none; }
      .stats { display:flex; justify-content:space-between; color:#333; }
      .stats b { color:#8a0000; }
      input[type="text"], input[type="number"] { border:1px solid #c9c9c9; border-radius:5px;
                     padding:4px 6px; font-size:13px; color:#222; background:#fff; }
      input[type="text"] { width:100%; }
      input[type="number"] { width:64px; }
      .row { display:flex; gap:6px; flex-wrap:wrap; align-items:center; }
      .row button { flex:1 1 auto; padding:5px 8px; border:1px solid #b9b9b9; border-radius:5px;
                    background:#f7f7f7; color:#222; cursor:pointer; font-size:12.5px; }
      .row button:hover:not(:disabled) { background:#efefef; }
      .row button:disabled { opacity:.45; cursor:not-allowed; }
      .row button.danger { background:#b30000; border-color:#b30000; color:#fff; font-weight:600; }
      .row button.danger:hover:not(:disabled) { background:#960000; }
      .progress { height:6px; border-radius:3px; background:#eee; overflow:hidden; }
      #bar { height:100%; width:0%; background:#b30000; transition:width .2s; }
      .status { color:#444; font-size:12px; min-height:16px; }
      .log { max-height:130px; overflow:auto; border:1px solid #e3e3e3; border-radius:6px;
             padding:6px; background:#fafafa; font-size:12px; line-height:1.5; }
      .log .ok { color:#0a7a2f; }
      .log .err { color:#c00000; }
      .log .warn { color:#b26a00; }
      .log .info { color:#555; }
      .hint { font-size:11.5px; color:#777; }
      .overlay { position:fixed; inset:0; background:rgba(0,0,0,.45); display:flex;
                 align-items:center; justify-content:center; z-index:2147483001; }
      .overlay[hidden] { display:none; }
      .modal { width:min(520px, 92vw); max-height:80vh; display:flex; flex-direction:column;
               background:#fff; color:#222; border-radius:10px; box-shadow:0 12px 36px rgba(0,0,0,.3);
               font-size:13px; overflow:hidden; }
      .modal h3 { margin:0; padding:12px 16px; background:#8a0000; color:#fff; font-size:15px; }
      .modal .content { padding:12px 16px; overflow:auto; }
      .modal ul { margin:8px 0 0; padding-left:18px; }
      .modal li { margin:2px 0; word-break:break-all; }
      .modal .foot { padding:10px 16px; display:flex; justify-content:flex-end; gap:8px; border-top:1px solid #eee; }
      .modal button { padding:6px 12px; border-radius:5px; border:1px solid #b9b9b9; background:#f7f7f7;
                      color:#222; cursor:pointer; }
      .modal button.danger { background:#b30000; border-color:#b30000; color:#fff; font-weight:600; }
      .modal .warn { color:#b30000; font-weight:600; }
    </style>

    <div class="panel">
      <div class="head">
        <span>AO3 订阅 · 批量取消</span>
        <button id="btn-toggle">收起</button>
      </div>
      <div class="body" id="body">
        <div class="stats">
          <span>本页共 <b id="stat-total">0</b> 条</span>
          <span>已勾选 <b id="stat-sel">0</b> 条</span>
        </div>

        <input type="text" id="kw" placeholder="按名称筛选（只影响显示与全选）">

        <div class="row">
          <button id="btn-all">全选可见</button>
          <button id="btn-none">清空勾选</button>
          <button id="btn-preview">预览勾选项</button>
        </div>

        <div class="row">
          <span>请求间隔</span>
          <input type="number" id="delay-min" min="1" step="0.5" value="2"> ~
          <input type="number" id="delay-max" min="1" step="0.5" value="3.5"> 秒
        </div>

        <div class="row">
          <button id="btn-start" class="danger">开始批量取消</button>
          <button id="btn-stop" disabled>停止</button>
        </div>

        <div class="progress"><div id="bar"></div></div>
        <div class="status" id="status">就绪</div>
        <div class="log" id="log"></div>
        <div class="hint">取消操作不可撤销。脚本会逐条串行请求，失败自动重试，连续失败或登录失效时自动停止。</div>
      </div>
    </div>

    <div class="overlay" id="overlay" hidden>
      <div class="modal">
        <h3 id="modal-title">确认</h3>
        <div class="content">
          <div class="warn" id="modal-warn">此操作不可撤销。</div>
          <ul id="modal-list"></ul>
        </div>
        <div class="foot">
          <button id="modal-cancel">关闭</button>
          <button id="modal-ok" class="danger">确认取消</button>
        </div>
      </div>
    </div>
  `;

  /* 面板内部的元素引用 */
  const el = (id) => shadow.getElementById(id);

  /* ============================================================
   * 5. 状态变量与基础 UI 更新
   * ============================================================ */
  let running = false;        // 是否正在批量取消
  let stopRequested = false;  // 用户是否点击了「停止」
  let pendingConfirm = null;  // 确认弹窗点「确认取消」时要执行的函数

  function log(msg, level = 'info') {
    const box = el('log');
    const line = document.createElement('div');
    line.className = level;
    const t = new Date().toTimeString().slice(0, 8); // HH:MM:SS
    line.textContent = `[${t}] ${msg}`;
    box.appendChild(line);
    box.scrollTop = box.scrollHeight; // 自动滚到底部
  }

  function setStatus(msg) {
    el('status').textContent = msg;
  }

  function updateStats() {
    el('stat-total').textContent = String(rows.filter((r) => !r.deleted).length);
    el('stat-sel').textContent = String(rows.filter((r) => !r.deleted && r.checkbox.checked).length);
  }

  function setRunningUI(on) {
    ['btn-start', 'btn-all', 'btn-none', 'btn-preview'].forEach((id) => { el(id).disabled = on; });
    el('btn-stop').disabled = !on;
    el('kw').disabled = on;
  }

  /* 给所有解析到的条目挂复选框 */
  rows.forEach(mountCheckbox);

  /* 任意复选框变化时刷新「已勾选」数量（事件委托到 dl 上，减少监听器数量） */
  const dl = document.querySelector('dl.subscription.index');
  if (dl) {
    dl.addEventListener('change', (e) => {
      if (e.target && e.target.matches && e.target.matches('input[data-ao3bu-id]')) updateStats();
    });
  }

  /* ============================================================
   * 6. 筛选、全选、清空、预览
   * ============================================================ */
  el('kw').addEventListener('input', () => {
    const kw = el('kw').value.trim().toLowerCase();
    rows.forEach((r) => {
      if (r.deleted) return;
      const hit = !kw || r.name.toLowerCase().includes(kw) || r.rawDt.toLowerCase().includes(kw);
      /* 不匹配就把 dt 和 dd 都隐藏掉 */
      r.dt.classList.toggle('ao3-bu-hidden', !hit);
      r.dd.classList.toggle('ao3-bu-hidden', !hit);
    });
  });

  el('btn-all').onclick = () => {
    rows.forEach((r) => {
      if (!r.deleted && !r.dt.classList.contains('ao3-bu-hidden')) r.checkbox.checked = true;
    });
    updateStats();
  };

  el('btn-none').onclick = () => {
    rows.forEach((r) => { if (!r.deleted) r.checkbox.checked = false; });
    updateStats();
  };

  /* 显示弹窗：mode 为 'preview' 时只有「关闭」，为 'confirm' 时出现「确认取消」 */
  function showModal(list, mode) {
    el('modal-title').textContent = mode === 'confirm'
      ? `确认取消这 ${list.length} 条订阅？`
      : `预览：已勾选 ${list.length} 条订阅`;
    el('modal-warn').textContent = mode === 'confirm'
      ? '此操作不可撤销，请再次确认以下订阅将被取消：'
      : '以下是即将被取消的订阅，尚未发送任何请求：';

    const ul = el('modal-list');
    ul.innerHTML = '';
    list.forEach((r, i) => {
      const li = document.createElement('li');
      li.textContent = `${i + 1}. ${r.name}`;
      ul.appendChild(li);
    });

    el('modal-ok').style.display = mode === 'confirm' ? '' : 'none';
    el('modal-cancel').textContent = mode === 'confirm' ? '再看看' : '关闭';
    el('overlay').hidden = false;

    pendingConfirm = mode === 'confirm'
      ? () => { el('overlay').hidden = true; pendingConfirm = null; startBatch(list); }
      : null;
  }

  el('modal-ok').onclick = () => {
    if (typeof pendingConfirm === 'function') pendingConfirm();
  };
  el('modal-cancel').onclick = () => {
    el('overlay').hidden = true;
    pendingConfirm = null;
  };

  el('btn-preview').onclick = () => {
    const list = rows.filter((r) => !r.deleted && r.checkbox.checked);
    if (!list.length) { setStatus('还没有勾选任何订阅'); return; }
    showModal(list, 'preview');
  };

  el('btn-start').onclick = () => {
    if (running) return;
    const list = rows.filter((r) => !r.deleted && r.checkbox.checked);
    if (!list.length) { setStatus('还没有勾选任何订阅'); return; }
    showModal(list, 'confirm');
  };

  el('btn-stop').onclick = () => {
    if (!running) return;
    stopRequested = true;
    el('btn-stop').disabled = true;
    setStatus('已请求停止：当前这一条处理完就停');
  };

  el('btn-toggle').onclick = () => {
    const body = el('body');
    const collapseNow = !body.hidden;
    body.hidden = collapseNow;
    el('btn-toggle').textContent = collapseNow ? '展开' : '收起';
  };

  /* ============================================================
   * 7. 核心：发送单条取消请求并归类结果
   * ============================================================ */
  async function postUnsubscribe(action, token) {
    /* Rails 用隐藏字段 _method=delete 模拟 DELETE 请求；
       表单字段放在 body 里，同时再带一个 X-CSRF-Token 请求头作为双保险 */
    const params = new URLSearchParams();
    params.set('_method', 'delete');
    params.set('authenticity_token', token);

    return fetch(action, {
      method: 'POST',
      credentials: 'same-origin', // 自动带上 AO3 的登录 Cookie
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-CSRF-Token': token,
        'Accept': 'text/html,application/xhtml+xml',
      },
      body: params.toString(),
      redirect: 'follow', // Rails 成功后 302 回订阅页，跟随得到最终 200
    });
  }

  /* 把响应归类成三种：成功 / 可重试失败 / 不可恢复的致命失败 */
  function classify(resp) {
    const finalUrl = resp.url || '';
    /* 被重定向到登录页或登出页 = 登录态已失效 */
    if (finalUrl.includes('/users/sign_in') || finalUrl.includes('/users/logout')) {
      return { ok: false, fatal: '登录状态已失效，请刷新页面重新登录后再试' };
    }
    if (resp.status === 429) {
      return { ok: false, retry: true, reason: 'HTTP 429（请求过于频繁）' };
    }
    if (resp.status === 422 || resp.status === 403) {
      return { ok: false, fatal: `HTTP ${resp.status}（CSRF 校验失败或无权限）` };
    }
    if (resp.ok) return { ok: true };
    if (resp.status >= 500) {
      return { ok: false, retry: true, reason: `HTTP ${resp.status}（服务器错误）` };
    }
    return { ok: false, reason: `HTTP ${resp.status}` };
  }

  /* ============================================================
   * 8. 批量执行：严格串行 + 随机延迟 + 重试 + 失败熔断
   * ============================================================ */
  async function startBatch(list) {
    if (running || !list.length) return;

    running = true;
    stopRequested = false;

    /* 从输入框读间隔（秒 → 毫秒），最小值不低于 1 秒 */
    const minSec = parseFloat(el('delay-min').value);
    const maxSec = parseFloat(el('delay-max').value);
    const minMs = Math.max(1000, Math.round((isFinite(minSec) ? minSec : 2) * 1000));
    const maxMs = Math.max(minMs, Math.round((isFinite(maxSec) ? maxSec : 3.5) * 1000));

    setRunningUI(true);
    el('bar').style.width = '0%';

    const total = list.length;
    let ok = 0;               // 成功数
    let fail = 0;             // 失败数
    let skipped = 0;          // 因停止而未处理的数量
    let consecutiveFail = 0;  // 连续失败计数（成功后清零）

    log(`开始批量取消，共 ${total} 条，请求间隔 ${minMs / 1000}~${maxMs / 1000} 秒`, 'info');

    for (let i = 0; i < total; i++) {
      /* 在每条开始前检查是否被用户停止 */
      if (stopRequested) { skipped = total - i; break; }

      const row = list[i];
      if (row.deleted) { skipped++; continue; } // 理论上不会发生，保险判断

      setStatus(`正在取消（${i + 1}/${total}）：${row.name}`);
      el('bar').style.width = `${Math.round((i / total) * 100)}%`;

      let success = false;
      let lastReason = '未知错误';

      /* 单条带重试的请求循环：attempt 从 0 到 maxRetries */
      for (let attempt = 0; attempt <= CONFIG.maxRetries; attempt++) {
        /* 每次发送前都重新读一次表单里的 token（页面 token 可能随会话变化） */
        const tokenInput = row.form ? row.form.querySelector('input[name="authenticity_token"]') : null;
        const token = (tokenInput && tokenInput.value) || row.token || getMetaToken();

        let res;
        try {
          const resp = await postUnsubscribe(row.action, token);
          res = classify(resp);
        } catch (err) {
          /* fetch 抛错一般是断网、DNS、被扩展拦截、CORS 等 */
          res = { ok: false, retry: true, reason: `网络异常：${err && err.message ? err.message : err}` };
        }

        if (res.ok) { success = true; break; }

        lastReason = res.fatal || res.reason || '未知错误';
        if (res.fatal) break; // 登录失效 / CSRF 失败：重试没有意义，直接跳出

        const isLastAttempt = attempt === CONFIG.maxRetries;
        log(`  ↳「${row.name}」第 ${attempt + 1} 次请求失败：${lastReason}${isLastAttempt ? '' : '，稍后重试'}`, 'warn');
        if (!isLastAttempt) {
          /* 退避等待：第 1 次重试等 8 秒，第 2 次等 16 秒 */
          await sleep(CONFIG.retryBackoffMs * (attempt + 1));
        }
      }

      if (success) {
        /* 成功：把该条从页面 DOM 中移除，并更新统计 */
        ok++;
        consecutiveFail = 0;
        row.deleted = true;
        row.checkbox.checked = false;
        row.checkbox.disabled = true;
        if (row.label) row.label.remove();
        row.dt.remove();
        row.dd.remove();
        log(`✓ 已取消：${row.name}`, 'ok');
      } else {
        /* 失败：保留在页面上，方便用户核对或稍后重试 */
        fail++;
        consecutiveFail++;
        log(`✗ 失败：${row.name} —— ${lastReason}`, 'err');

        if (/登录状态已失效|CSRF|无权限/.test(lastReason)) {
          log('出现无法靠重试恢复的问题，已自动停止。请刷新页面确认登录状态后重新选择。', 'err');
          stopRequested = true;
        } else if (consecutiveFail >= CONFIG.maxConsecutiveFailures) {
          log(`已连续失败 ${consecutiveFail} 条，为避免触发站点限制自动停止。`, 'err');
          stopRequested = true;
        }
      }

      updateStats();
      el('bar').style.width = `${Math.round(((i + 1) / total) * 100)}%`;

      /* 两条之间随机等待，最后一条之后不用等 */
      if (i < total - 1 && !stopRequested) {
        const wait = randInt(minMs, maxMs);
        setStatus(`等待 ${(wait / 1000).toFixed(1)} 秒后继续……`);
        await sleep(wait);
      }
    }

    /* 收尾总结 */
    const summary = `完成：成功 ${ok} 条，失败 ${fail} 条${skipped ? `，未处理 ${skipped} 条` : ''}${stopRequested ? '（中途停止）' : ''}`;
    setStatus(summary);
    log(summary, fail ? 'warn' : 'ok');
    running = false;
    setRunningUI(false);
    updateStats();
  }

  /* ============================================================
   * 9. 初始化提示
   * ============================================================ */
  updateStats();
  if (rows.length) {
    log(`已找到 ${rows.length} 条订阅`, 'info');
    setStatus('就绪：勾选要取消的订阅后点「开始批量取消」');
  } else {
    log('未找到订阅条目：可能当前没有订阅、未登录，或页面结构已变化', 'warn');
    setStatus('未找到可操作的订阅条目');
  }
})();
