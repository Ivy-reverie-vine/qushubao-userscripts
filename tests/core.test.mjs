// 内核回归测试：响应钩子分发、页面路由激活/收尾、筛选栏注入。
// 用最小 DOM 桩在 vm 沙箱里跑真实脚本源码，不引入任何依赖。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SRC = fs.readFileSync(new URL('../qushubao-userscripts.user.js', import.meta.url), 'utf8');
const TARGET = '/mallQuan/taskExecuteManagementV2';

function makeElement(tag = 'div', rect = null) {
  const el = {
    tagName: String(tag).toUpperCase(),
    style: {},
    className: '',
    textContent: '',
    dataset: {},
    children: [],
    classList: { add() { }, remove() { }, contains: () => false },
    appendChild(c) {
      if (c) c.parentElement = el;
      el.children.push(c);
      return c;
    },
    insertAdjacentElement() { },
    setAttribute() { },
    removeAttribute() { },
    hasAttribute: () => false,
    addEventListener() { },
    removeEventListener() { },
    remove() {
      if (el.parentElement && el.parentElement.children) {
        const idx = el.parentElement.children.indexOf(el);
        if (idx >= 0) el.parentElement.children.splice(idx, 1);
      }
    },
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  // 只有显式给了几何信息的元素才像是"已布局"的，其余保持无 getBoundingClientRect
  if (rect) {
    el.getBoundingClientRect = () => ({
      top: rect.top, height: rect.height, bottom: rect.top + rect.height
    });
  }
  return el;
}

// 表格桩：只实现脚本真正用到的查询口径（表头 th / 行 / 单元格属性）
function makeTable({ headers, rows }) {
  const ths = headers.map(text => {
    const th = makeElement('th');
    th.textContent = text;
    return th;
  });
  const trs = rows.map(makeRow);
  const table = makeElement('div');
  table.className = 'ant-table';
  table.querySelectorAll = sel => {
    if (sel === '.ant-table-thead th') return ths;
    if (sel === '.ant-table-tbody tr.ant-table-row') return trs;
    return [];
  };
  table.rows = trs;
  return table;
}

function makeRow({ key, cells }) {
  const attrs = { 'data-row-key': key };
  const tds = cells.map(text => {
    const td = makeElement('td');
    td.textContent = text;
    const own = {};
    const classes = new Set();
    td.classList = { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) };
    td.setAttribute = (k, v) => { own[k] = v; };
    td.getAttribute = k => (k in own ? own[k] : null);
    td.hasAttribute = k => k in own;
    td.removeAttribute = k => { delete own[k]; };
    td.querySelector = sel => {
      if (sel === '.qsb-status-bar') {
        return td.children.find(c => c.className === 'qsb-status-bar') || null;
      }
      return null;
    };
    return td;
  });

  const row = makeElement('tr');
  row.className = 'ant-table-row';
  row.getAttribute = k => (k in attrs ? attrs[k] : null);
  row.setAttribute = (k, v) => { attrs[k] = v; };
  row.hasAttribute = k => k in attrs;
  row.removeAttribute = k => { delete attrs[k]; };
  row.querySelectorAll = sel => {
    if (sel === 'td') return tds;
    if (sel === '.qsb-status-bar') {
      const bars = [];
      tds.forEach(td => {
        const b = td.querySelector('.qsb-status-bar');
        if (b) bars.push(b);
      });
      return bars;
    }
    if (sel === '.qsb-status-cell') {
      return tds.filter(td => td.classList.contains('qsb-status-cell'));
    }
    return [];
  };
  row.querySelector = sel => {
    if (sel === '.qsb-status-bar') {
      for (const td of tds) {
        const b = td.querySelector('.qsb-status-bar');
        if (b) return b;
      }
    }
    return null;
  };
  row.closest = sel => (sel === '.ant-table-row' ? row : null);
  row.tds = tds;
  return row;
}

function createEnv({
  pathname = '/home',
  withForm = false,
  layout = null,
  table = null,
  initialStorage = {},
  initialLocalStorage = {},
  onFetch = null,
  customDocument = null,
} = {}) {
  const logs = [];
  const timers = [];
  const intervals = [];
  const fetchCalls = [];
  const bar = { value: null };
  const windowListeners = {};
  const docListeners = {};
  const observerInstances = [];
  let cloneCalls = 0;
  let clock = 0;

  const sessionStore = { ...initialStorage };
  const sessionStorage = {
    getItem: k => (k in sessionStore ? sessionStore[k] : null),
    setItem: (k, v) => { sessionStore[k] = String(v); },
    removeItem: k => { delete sessionStore[k]; },
    clear: () => { for (const k in sessionStore) delete sessionStore[k]; },
    get length() { return Object.keys(sessionStore).length; },
    key: i => Object.keys(sessionStore)[i] || null,
  };

  const localStore = { ...initialLocalStorage };
  const localStorage = {
    getItem: k => (k in localStore ? localStore[k] : null),
    setItem: (k, v) => { localStore[k] = String(v); },
    removeItem: k => { delete localStore[k]; },
    clear: () => { for (const k in localStore) delete localStore[k]; },
    get length() { return Object.keys(localStore).length; },
    key: i => Object.keys(localStore)[i] || null,
  };

  const body = customDocument ? customDocument.body : makeElement('body');
  const head = customDocument ? customDocument.head : makeElement('head');
  const forms = [];

  if (withForm && !customDocument) {
    const form = makeElement('form');
    const btn = makeElement('button', layout ? layout.ref : null);
    btn.textContent = '重置';
    btn.parentElement = makeElement('div');
    btn.parentElement.insertAdjacentElement = (_pos, node) => {
      if (node && node.className === 'qsb-filter-bar') {
        bar.value = node;
        node.remove = () => { bar.value = null; };
      }
    };
    form.querySelectorAll = sel => (sel === 'button' ? [btn] : []);
    forms.push(form);
  }

  const tables = table ? [makeTable(table)] : [];
  const document = customDocument || {
    readyState: 'complete',
    cookie: '',
    body,
    head,
    documentElement: makeElement('html'),
    getElementById: () => null,
    createElement: tag => makeElement(tag, layout && String(tag).toUpperCase() === 'INPUT' ? layout.input : null),
    querySelector: sel => (sel === '.qsb-filter-bar' ? bar.value : sel === '.ant-table' ? (tables[0] || null) : null),
    querySelectorAll: sel => {
      if (sel === '.ant-form') return forms;
      if (sel === '.ant-table') return tables;
      if (sel.includes('.qsb-filter-bar') || sel.includes('.qsb-filter-form-item')) {
        return bar.value ? [bar.value] : [];
      }
      return [];
    },
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) {
      if (docListeners[type]) docListeners[type] = docListeners[type].filter(f => f !== fn);
    },
  };
  if (customDocument) {
    const origAdd = customDocument.addEventListener.bind(customDocument);
    const origRem = customDocument.removeEventListener.bind(customDocument);
    customDocument.addEventListener = (type, fn, opts) => {
      (docListeners[type] ||= []).push(fn);
      return origAdd(type, fn, opts);
    };
    customDocument.removeEventListener = (type, fn, opts) => {
      if (docListeners[type]) docListeners[type] = docListeners[type].filter(f => f !== fn);
      return origRem(type, fn, opts);
    };
  }

  const location = { pathname, search: '' };
  const setPath = url => {
    const parsed = new URL(url, 'https://dep.ai-indeed.com');
    location.pathname = parsed.pathname;
    location.search = parsed.search;
  };

  class FakeXHR {
    constructor() { this.listeners = {}; this.responseText = ''; }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    fire(type) { (this.listeners[type] || []).forEach(fn => fn.call(this)); }
  }
  FakeXHR.prototype.open = function () { };
  FakeXHR.prototype.setRequestHeader = function () { };
  FakeXHR.prototype.send = function () { };

  class FakeObserver {
    constructor(cb) {
      this.cb = cb;
      this.connected = false;
      this.takeRecordsCalls = 0;
      observerInstances.push(this);
    }
    observe(target, options) {
      this.target = target;
      this.options = options;
      this.connected = true;
    }
    disconnect() {
      this.connected = false;
    }
    takeRecords() {
      this.takeRecordsCalls++;
      return [];
    }
  }

  const downloads = [];
  let blobSeq = 0;
  const blobRegistry = new Map();
  class FakeBlob {
    constructor(parts, opts = {}) {
      this.parts = parts;
      this.type = opts.type || '';
    }
  }
  const FakeURL = class extends URL {};
  FakeURL.createObjectURL = blob => {
    const u = `blob:test-${++blobSeq}`;
    blobRegistry.set(u, blob);
    return u;
  };
  FakeURL.revokeObjectURL = () => { };

  const ctx = {
    console: {
      log: (...a) => logs.push(a.join(' ')),
      warn: (...a) => logs.push(a.join(' ')),
      error: (...a) => logs.push(a.join(' ')),
    },
    location,
    history: {
      pushState(_s, _t, url) { if (url) setPath(url); },
      replaceState(_s, _t, url) { if (url) setPath(url); },
    },
    document,
    XMLHttpRequest: FakeXHR,
    sessionStorage,
    localStorage,
    NodeFilter: { SHOW_TEXT: 4 },
    innerWidth: 1280,
    innerHeight: 800,
    fetch: (...args) => {
      const url = args[0] || '';
      let body = {};
      try {
        body = typeof args[1]?.body === 'string' ? JSON.parse(args[1].body) : (args[1]?.body || {});
      } catch (_) { }
      fetchCalls.push({ args, url: String(url), body, at: clock, 0: args[0], 1: args[1] });

      let jsonRes = onFetch ? onFetch(String(url), body) : null;
      if (!jsonRes) {
        jsonRes = { code: '10000', bizData: {} };
        if (typeof url === 'string') {
          if (url.includes('/job/record/detail/new')) {
            jsonRes = { code: '10000', bizData: { records: [{ exeOrderUuid: 'order-' + (body.jobUuid || '1') }] } };
          } else if (url.includes('/job/record/work/list')) {
            jsonRes = { code: '10000', bizData: [{ workUuid: '1855901234567890123', rpaStatus: 3 }] };
          } else if (url.includes('/work/result/new')) {
            jsonRes = {
              code: '10000',
              bizData: {
                output: {
                  result: [
                    { errCode: '2001', blockName: '登录流程', shopName: '测试店铺', errMessage: '异常元素: 验证码滑块 # 滑块验证失败 【运行时间 15s】' }
                  ]
                }
              }
            };
          }
        }
      }

      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(jsonRes),
        clone: () => ({ json: () => { cloneCalls++; return Promise.resolve(jsonRes); } }),
      });
    },
    MutationObserver: FakeObserver,
    Headers: class { get() { return null; } },
    FormData: class { },
    AbortController: class { constructor() { this.signal = { aborted: false }; } abort() { this.signal.aborted = true; } },
    setTimeout: (fn, ms = 0) => { timers.push({ fn, due: clock + ms }); return timers.length; },
    clearTimeout: () => { },
    setInterval: (fn, ms = 0) => { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval: () => { },
    addEventListener(type, fn) { (windowListeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) {
      if (windowListeners[type]) {
        windowListeners[type] = windowListeners[type].filter(f => f !== fn);
      }
    },
    URL: FakeURL,
    URLSearchParams,
    TextEncoder,
    Blob: FakeBlob,
    fetchHeaders: null,
  };
  ctx.window = ctx;

  const context = vm.createContext(ctx);

  const flush = (limit = 300) => {
    let n = 0;
    while (timers.length && n++ < limit) {
      timers.sort((a, b) => a.due - b.due);
      const t = timers.shift();
      clock = Math.max(clock, t.due);
      t.fn();
    }
  };

  const flushAsync = async (limit = 300) => {
    await new Promise(r => setImmediate(r));
    let n = 0;
    while (timers.length && n++ < limit) {
      timers.sort((a, b) => a.due - b.due);
      const t = timers.shift();
      clock = Math.max(clock, t.due);
      t.fn();
      await new Promise(r => setImmediate(r));
    }
  };

  return {
    logs,
    fetchCalls,
    downloads,
    blobRegistry,
    ctx,
    FakeXHR,
    bar,
    sessionStore,
    localStore,
    windowListeners,
    docListeners,
    observerInstances,
    get clock() { return clock; },
    get table() { return tables[0] || null; },
    get cloneCalls() { return cloneCalls; },
    boot() { vm.runInContext(SRC, context); flush(); },
    run() { vm.runInContext(SRC, context); },
    flush,
    flushAsync,
    runIntervals() { intervals.forEach(i => i.fn()); },
    push(url) { ctx.history.pushState({}, '', url); flush(); },
    fetch(...args) { return ctx.fetch(...args); },
  };
}

const countLogs = (logs, needle) => logs.filter(l => l.includes(needle)).length;

test('响应钩子：命中 /job/record/new 时挂一次 load 监听', () => {
  const env = createEnv({ pathname: TARGET });
  env.boot();
  const xhr = new env.FakeXHR();
  xhr.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/job/record/new');
  xhr.send('{"dateTime":"2026-11-08"}');
  assert.equal((xhr.listeners.load || []).length, 1);
});

test('响应钩子：未命中的接口完全不介入', () => {
  const env = createEnv({ pathname: TARGET });
  env.boot();
  const xhr = new env.FakeXHR();
  xhr.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/job/record/detail/new');
  xhr.send('{}');
  assert.equal((xhr.listeners.load || []).length, 0);
});

test('响应钩子：fetch 命中时读取克隆响应，未命中时不读取', async () => {
  const env = createEnv({ pathname: TARGET });
  env.boot();
  const tick = () => new Promise(resolve => setImmediate(resolve));

  await env.fetch('/frameWorkPortal/opt/qymall/1.0.0/job/record/new', { body: '{}' });
  await tick();
  assert.equal(env.cloneCalls, 1);

  await env.fetch('/frameWorkPortal/opt/qymall/1.0.0/job/record/detail/new', { body: '{}' });
  await tick();
  assert.equal(env.cloneCalls, 1);
});

test('路由：只在目标页激活，同路径重复跳转不重复激活', () => {
  const env = createEnv({ pathname: '/home', withForm: true });
  env.boot();
  assert.equal(countLogs(env.logs, '目标页面已激活'), 0);

  env.push(TARGET);
  assert.equal(countLogs(env.logs, '目标页面已激活'), 1);
  assert.equal(countLogs(env.logs, '筛选栏已注入'), 1);

  env.push(`${TARGET}?tab=2`);
  assert.equal(countLogs(env.logs, '目标页面已激活'), 1);
  assert.equal(countLogs(env.logs, '筛选栏已注入'), 1);
});

test('筛选栏：高度与垂直中心按同行原生控件实测值校正', () => {
  // 站点控件 36px 高（top 100），脚本写死 32px、还低了一截（top 114）
  const env = createEnv({
    pathname: TARGET,
    withForm: true,
    layout: { ref: { top: 100, height: 36 }, input: { top: 114, height: 32 } },
  });
  env.boot();

  const bar = env.bar.value;
  assert.ok(bar, '筛选栏应已注入');
  const input = bar.children[0].children[0];   // inputWrap > input
  assert.equal(input.style.height, '36px', '高度应跟随主题控件，而不是写死 32px');
  assert.equal(bar.style.top, '-12px', '中心线差 12px，应整体上移补偿');
});

test('状态列归属：只绑「取数执行」列，「数据入库」的“失败”不算状态格', () => {
  const env = createEnv({
    pathname: TARGET,
    withForm: true,
    table: {
      headers: ['计划名称', '店铺', '最近运行开始时间', '最近运行结束时间', '取数执行', '数据入库', '数据校验', '操作'],
      rows: [
        // 取数执行=已完成，但数据入库是"失败"——旧实现会把这格当成状态格
        { key: 'job-a', cells: ['计划A', '店铺A', '10:00', '10:01', '已完成', '失败', '-', '运行详情'] },
        { key: 'job-b', cells: ['计划B', '店铺B', '10:02', '10:03', '运行失败', '失败', '-', '运行详情'] },
      ],
    },
  });
  env.boot();

  const [rowA, rowB] = env.table.rows;
  assert.equal(rowA.tds[4].getAttribute('data-job-uuid'), null, '已完成 不挂浮层');
  assert.equal(rowA.tds[5].getAttribute('data-job-uuid'), null, '数据入库 不得被当成状态格');
  assert.equal(rowB.tds[4].getAttribute('data-job-uuid'), 'job-b', '运行失败 应绑到取数执行列');
  assert.equal(rowB.tds[5].getAttribute('data-job-uuid'), null, '数据入库 仍不得被误绑');
});

test('路由：离开后清空激活态，再回来重新激活', () => {
  const env = createEnv({ pathname: '/home', withForm: true });
  env.boot();

  env.push(TARGET);
  assert.equal(countLogs(env.logs, '目标页面已激活'), 1);

  env.bar.value = null; // 路由切换时页面容器被销毁
  env.push('/mallQuan/other');
  env.push(TARGET);
  assert.equal(countLogs(env.logs, '目标页面已激活'), 2);
});

test('路由：表单迟迟不出现时按上限重试并告警', () => {
  const env = createEnv({ pathname: TARGET, withForm: false });
  env.boot();
  assert.equal(countLogs(env.logs, '目标页面已激活'), 1);
  assert.equal(countLogs(env.logs, '超时：未找到目标表单'), 1);
});

test('路由：离开后不再继续重试注入', () => {
  const env = createEnv({ pathname: TARGET, withForm: false });
  env.run();
  env.flush(1);                 // 只走到激活并排下第一次重试
  assert.equal(countLogs(env.logs, '目标页面已激活'), 1);

  env.push('/mallQuan/other');  // 离开：应作废旧循环，重试不得继续
  assert.equal(countLogs(env.logs, '超时：未找到目标表单'), 0);
});

test('生命周期：离开页面时物理移除筛选栏并清理 resize 监听器与 observer', () => {
  const env = createEnv({ pathname: TARGET, withForm: true });
  env.boot();

  assert.ok(env.bar.value, '初始激活应成功注入筛选栏');
  assert.equal((env.windowListeners.resize || []).length, 1, '应挂载 window resize 监听');

  // 离开页面
  env.push('/mallQuan/other');
  assert.equal(env.bar.value, null, 'teardown 应物理移除筛选栏节点');
  assert.equal((env.windowListeners.resize || []).length, 0, 'teardown 应解除 window resize 监听');
  const connectedObservers = env.observerInstances.filter(o => o.connected);
  assert.equal(connectedObservers.length, 0, 'teardown 应断开表格 MutationObserver');

  // 重新进入
  env.push(TARGET);
  assert.ok(env.bar.value, '重新进入页面应顺利再次注入筛选栏');
  assert.equal((env.windowListeners.resize || []).length, 1, '重新进入应重新挂载 resize 监听');
});

test('缓存机制：支持按日期隔离缓存且切换日期不丢弃旧缓存，切回旧日期直接复用', async () => {
  const env = createEnv({ pathname: TARGET });
  env.boot();

  // 1. 发送 2026-11-10 列表请求
  const xhr1 = new env.FakeXHR();
  xhr1.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/job/record/new');
  xhr1.responseText = JSON.stringify({
    code: '10000',
    bizData: {
      records: [
        { jobUuid: 'job-aaa', rpaStatus: 3, lastStartTime: '2026-11-10 09:00:00', lastEndTime: '2026-11-10 09:10:00' }
      ]
    }
  });
  xhr1.send(JSON.stringify({ dateTime: '2026-11-10' }));
  xhr1.fire('load');

  // 等待预加载 worker 走完（L2, L3, L4）
  await env.flushAsync();

  // 验证：已自动写入 2026-11-10:job-aaa 的 sessionStorage
  assert.ok(env.sessionStore['qsb_job_2026-11-10:job-aaa'], '预加载完成后应写入 sessionStorage');
  const cached1 = JSON.parse(env.sessionStore['qsb_job_2026-11-10:job-aaa']);
  assert.equal(cached1.counts['2xxx'], 1);
  const initialFetchCount = env.fetchCalls.length;
  assert.ok(initialFetchCount >= 3, '应经历 L2, L3, L4 请求');

  // 2. 发送 2026-11-11 列表请求（切换日期）
  const xhr2 = new env.FakeXHR();
  xhr2.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/job/record/new');
  xhr2.responseText = JSON.stringify({
    code: '10000',
    bizData: {
      records: [
        { jobUuid: 'job-bbb', rpaStatus: 3, lastStartTime: '2026-11-11 09:00:00', lastEndTime: '2026-11-11 09:10:00' }
      ]
    }
  });
  xhr2.send(JSON.stringify({ dateTime: '2026-11-11' }));
  xhr2.fire('load');
  await env.flushAsync();

  assert.ok(env.sessionStore['qsb_job_2026-11-11:job-bbb'], '新日期应有新缓存');
  assert.ok(env.sessionStore['qsb_job_2026-11-10:job-aaa'], '旧日期缓存未被丢弃');

  // 记录切回前的 fetch 调用数
  const beforeSwitchBackFetches = env.fetchCalls.length;

  // 3. 再次切回 2026-11-10（同一 jobUuid、同一执行起止时间）
  const xhr3 = new env.FakeXHR();
  xhr3.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/job/record/new');
  xhr3.responseText = JSON.stringify({
    code: '10000',
    bizData: {
      records: [
        { jobUuid: 'job-aaa', rpaStatus: 3, lastStartTime: '2026-11-10 09:00:00', lastEndTime: '2026-11-10 09:10:00' }
      ]
    }
  });
  xhr3.send(JSON.stringify({ dateTime: '2026-11-10' }));
  xhr3.fire('load');
  await env.flushAsync();

  // 验证：切回 2026-11-10 时直接命中缓存，没有产生任何新的 L2/L3/L4 fetch 请求！
  assert.equal(env.fetchCalls.length, beforeSwitchBackFetches, '切回旧日期后完全复用缓存，不应发起新 fetch 请求');
});

test('缓存机制：workUuid 失败信息写入 sessionStorage 并在后续请求中直接复用跳过 L4', async () => {
  const snowflakeWorkUuid = '1855901234567890123'; // 19位雪花ID纯字符串
  const cachedWorkDetails = [
    {
      errCode: '2001',
      shopName: '测试店铺',
      category: '2xxx',
      action: '登录流程',
      reason: '滑块验证失败',
      target: '验证码滑块',
      runTime: '15s',
      rawMsg: '异常元素: 验证码滑块 # 滑块验证失败 【运行时间 15s】'
    }
  ];

  // 在 sessionStorage 中预置已完成的不可变 workUuid 失败块
  const env = createEnv({
    pathname: TARGET,
    initialStorage: {
      [`qsb_work_${snowflakeWorkUuid}`]: JSON.stringify(cachedWorkDetails)
    }
  });
  env.boot();

  // 发起列表响应，返回包含该 workUuid 的 job
  const xhr = new env.FakeXHR();
  xhr.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/job/record/new');
  xhr.responseText = JSON.stringify({
    code: '10000',
    bizData: {
      records: [
        { jobUuid: 'job-fresh-run', rpaStatus: 3, lastStartTime: '2026-11-12 10:00:00', lastEndTime: '2026-11-12 10:05:00' }
      ]
    }
  });
  xhr.send(JSON.stringify({ dateTime: '2026-11-12' }));
  xhr.fire('load');

  await env.flushAsync();

  // 验证：L2 /job/record/detail/new 和 L3 /job/record/work/list 被调用，但 L4 /work/result/new 被完全跳过（命中 workUuid 缓存）
  const l4Calls = env.fetchCalls.filter(call => String(call[0] || '').includes('/work/result/new'));
  assert.equal(l4Calls.length, 0, '命中 workUuid 缓存时严禁调用 L4 详情接口');

  // 并且最终 job 聚合结果能正确生成
  assert.ok(env.sessionStore['qsb_job_2026-11-12:job-fresh-run'], '应生成 job 聚合缓存');
  const jobCache = JSON.parse(env.sessionStore['qsb_job_2026-11-12:job-fresh-run']);
  assert.equal(jobCache.counts['2xxx'], 1);
  assert.equal(typeof snowflakeWorkUuid, 'string');
  assert.equal(snowflakeWorkUuid.length, 19, '19位雪花ID必须保持字符串长度');
});

test('行复用机制：虚拟滚动/分页重用 tr 节点时不应残留脏数据或旧 jobUuid', () => {
  const tableData = {
    headers: ['店铺名称', '取数执行'],
    rows: [
      { key: 'job-111', cells: ['店铺A', '失败'] }
    ]
  };
  const env = createEnv({ pathname: TARGET, table: tableData });
  env.boot();

  // 1. 模拟初始行渲染为 job-111
  const row = env.table.rows[0];
  const td = row.tds[1];
  td.classList.add('qsb-status-cell');
  td.setAttribute('data-job-uuid', 'job-111');
  const bar = makeElement('span');
  bar.className = 'qsb-status-bar';
  bar.innerHTML = '<span class="qsb-bar-seg qsb-seg-1xxx">1</span>';
  td.appendChild(bar);

  assert.equal(td.children.length, 1);
  assert.equal(row.getAttribute('data-row-key'), 'job-111');

  // 2. 模拟前端框架更新行内容为 job-222（但复用了同一个 tr DOM 节点）
  row.setAttribute('data-row-key', 'job-222');
  td.textContent = '已完成'; // 变成了已完成任务

  // 触发 DOM 变更或定时重绑
  const xhr = new env.FakeXHR();
  xhr.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/job/record/new');
  xhr.responseText = JSON.stringify({
    code: '10000',
    bizData: { records: [{ jobUuid: 'job-222', rpaStatus: 5 }] }
  });
  xhr.send(JSON.stringify({ dateTime: '2026-11-12' }));
  xhr.fire('load');

  env.flush();

  // 验证：由于 job-222 是已完成行，旧 job-111 残留的 qsb-status-bar 必须被彻底清除！
  const remainingBar = td.querySelector('.qsb-status-bar');
  assert.equal(remainingBar, null, '已完成行不得残留任何旧状态色标');
});

test('生命周期：离开页面后定时器被清空且不向其它页面 DOM 注入', () => {
  const env = createEnv({ pathname: TARGET, withForm: true });
  env.boot();

  // 离开到数据中心
  env.push('/mallQuan/dataCenter');

  // 模拟列表请求返回（可能存在跨页未完成的请求）
  const xhr = new env.FakeXHR();
  xhr.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/job/record/new');
  xhr.responseText = JSON.stringify({
    code: '10000',
    bizData: { records: [{ jobUuid: 'job-stale', rpaStatus: 3 }] }
  });
  xhr.send(JSON.stringify({ dateTime: '2026-11-12' }));
  xhr.fire('load');

  env.flush();

  // 验证：离开 taskExecute 后，不会在非激活页面执行 tooltip 挂载或注入
  assert.equal(countLogs(env.logs, '筛选栏已注入'), 1, '离开后不应再次注入');
});

// ═══════════════════════════════════════════════════════════════
// 机器人自定义列测试（基于树形 DOM 桩与选择器引擎）
// ═══════════════════════════════════════════════════════════════
function matchesAtom(el, atom) {
  if (!el || el.nodeType !== 1) return false;
  let rest = atom.trim();
  if (!rest) return false;
  const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[0].toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  while (rest.length) {
    if (rest[0] === '#') {
      const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
      if (!m || el.id !== m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '.') {
      const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
      if (!m || !el.classList.contains(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '[') {
      const m = rest.match(/^\[([a-zA-Z0-9_-]+)(?:=["']?([^"'\]]*)["']?)?\]/);
      if (!m) return false;
      if (m[2] !== undefined) {
        if (el.getAttribute(m[1]) !== m[2]) return false;
      } else if (!el.hasAttribute(m[1])) {
        return false;
      }
      rest = rest.slice(m[0].length);
    } else {
      return false;
    }
  }
  return true;
}

function matchesChain(el, selector) {
  const parts = selector.trim().split(/\s+/).filter(p => p && p !== '>');
  if (!parts.length || !matchesAtom(el, parts[parts.length - 1])) return false;
  let cur = el.parentElement;
  for (let i = parts.length - 2; i >= 0; i--) {
    while (cur && !matchesAtom(cur, parts[i])) cur = cur.parentElement;
    if (!cur) return false;
    cur = cur.parentElement;
  }
  return true;
}

function matchesSelector(el, selectorList) {
  return selectorList.split(',').some(sel => matchesChain(el, sel));
}

function createRichDom() {
  const docListeners = {};

  function makeTextNode(text) {
    return {
      nodeType: 3,
      parentNode: null,
      parentElement: null,
      textContent: String(text || ''),
      remove() {
        if (this.parentElement) this.parentElement.removeChild(this);
      }
    };
  }

  function makeNode(tag = 'div') {
    const attrs = {};
    const listeners = {};
    const children = [];
    let rawHtml = '';
    const el = {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      id: '',
      title: '',
      value: '',
      checked: false,
      style: {},
      dataset: {},
      parentElement: null,
      get parentNode() { return el.parentElement; },
      children,
      isConnected: true,
      getBoundingClientRect: () => ({ top: 0, left: 0, right: 200, bottom: 100, width: 200, height: 100 }),
      get type() { return attrs.type || ''; },
      set type(v) { attrs.type = String(v || ''); },
      get className() { return attrs.class || ''; },
      set className(v) { attrs.class = String(v || ''); },
      classList: {
        add(...cs) {
          const set = new Set((attrs.class || '').split(/\s+/).filter(Boolean));
          cs.forEach(c => set.add(c));
          attrs.class = Array.from(set).join(' ');
        },
        remove(...cs) {
          const set = new Set((attrs.class || '').split(/\s+/).filter(Boolean));
          cs.forEach(c => set.delete(c));
          attrs.class = Array.from(set).join(' ');
        },
        contains(c) { return (attrs.class || '').split(/\s+/).filter(Boolean).includes(c); },
        toggle(c, force) {
          const has = this.contains(c);
          const next = typeof force === 'boolean' ? force : !has;
          if (next) this.add(c); else this.remove(c);
          return next;
        },
      },
      get textContent() {
        return children.map(c => c.textContent || '').join('');
      },
      set textContent(v) {
        children.length = 0;
        if (v !== '' && v != null) {
          const t = makeTextNode(String(v));
          t.parentNode = el;
          t.parentElement = el;
          children.push(t);
        }
      },
      get innerHTML() { return rawHtml; },
      set innerHTML(v) { rawHtml = String(v || ''); },
      setAttribute(k, v) {
        attrs[k] = String(v);
        if (k === 'id') el.id = String(v);
        if (k === 'title') el.title = String(v);
        if (k === 'type') el.type = String(v);
      },
      getAttribute: k => (k in attrs ? attrs[k] : null),
      hasAttribute: k => k in attrs,
      removeAttribute(k) { delete attrs[k]; },
      appendChild(c) {
        if (!c) return c;
        if (c.parentElement && c.parentElement !== el) c.parentElement.removeChild(c);
        c.parentElement = el;
        if (c.nodeType === 3) c.parentNode = el;
        children.push(c);
        return c;
      },
      insertBefore(c, ref) {
        if (!c) return c;
        if (c.parentElement) c.parentElement.removeChild(c);
        c.parentElement = el;
        if (c.nodeType === 3) c.parentNode = el;
        const idx = ref ? children.indexOf(ref) : -1;
        if (idx >= 0) children.splice(idx, 0, c);
        else children.push(c);
        return c;
      },
      removeChild(c) {
        const idx = children.indexOf(c);
        if (idx >= 0) {
          children.splice(idx, 1);
          c.parentElement = null;
          if (c.nodeType === 3) c.parentNode = null;
        }
        return c;
      },
      insertAdjacentElement(pos, node) {
        if (!el.parentElement) return node;
        const p = el.parentElement;
        const idx = p.children.indexOf(el);
        if (pos === 'beforebegin') return p.insertBefore(node, el);
        if (pos === 'afterend') return p.insertBefore(node, p.children[idx + 1] || null);
        return node;
      },
      replaceWith(node) {
        if (!el.parentElement) return;
        const p = el.parentElement;
        p.insertBefore(node, el);
        p.removeChild(el);
      },
      normalize() {
        for (let i = children.length - 1; i > 0; i--) {
          if (children[i].nodeType === 3 && children[i - 1].nodeType === 3) {
            children[i - 1].textContent += children[i].textContent;
            children.splice(i, 1);
          }
        }
      },
      remove() {
        if (el.parentElement) el.parentElement.removeChild(el);
      },
      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      closest(sel) {
        let cur = el;
        while (cur) {
          if (matchesSelector(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      matches(sel) {
        return matchesSelector(el, sel);
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = node => {
          for (const c of node.children || []) {
            if (c.nodeType === 1) {
              if (matchesSelector(c, sel)) out.push(c);
              walk(c);
            }
          }
        };
        walk(el);
        return out;
      },
      querySelector(sel) {
        return el.querySelectorAll(sel)[0] || null;
      },
      addEventListener(type, fn) {
        (listeners[type] ||= []).push(fn);
      },
      removeEventListener(type, fn) {
        if (listeners[type]) listeners[type] = listeners[type].filter(f => f !== fn);
      },
      dispatchEvent(evt = {}) {
        let stopped = false;
        let stoppedImmediate = false;
        const eventObj = {
          type: evt.type || 'click',
          target: evt.target || el,
          currentTarget: el,
          clientY: evt.clientY ?? 0,
          button: evt.button ?? 0,
          pointerId: evt.pointerId ?? 1,
          defaultPrevented: false,
          preventDefault() { eventObj.defaultPrevented = true; },
          stopPropagation() { stopped = true; },
          stopImmediatePropagation() { stopped = true; stoppedImmediate = true; },
          ...evt,
        };
        const isInBody = Boolean(el.closest('body'));
        if (isInBody) {
          for (const fn of (docListeners[eventObj.type] || []).slice()) {
            if (!fn.__qsbCapture) continue;
            fn.call(document, eventObj);
            if (stoppedImmediate) break;
          }
        }
        if (stopped) return eventObj;
        let cur = el;
        while (cur && !stopped) {
          const map = cur === el ? listeners : (cur._listeners || {});
          for (const fn of (map[eventObj.type] || []).slice()) {
            fn.call(cur, { ...eventObj, currentTarget: cur });
            if (stoppedImmediate) break;
          }
          cur = cur.parentElement;
        }
        if (isInBody && !stopped) {
          for (const fn of (docListeners[eventObj.type] || []).slice()) {
            if (fn.__qsbCapture) continue;
            fn.call(document, eventObj);
            if (stoppedImmediate) break;
          }
        }
        return eventObj;
      },
      click() {
        if (el.disabled) return;
        if (el.tagName === 'A' && el.download) {
          docDownloads.push({ download: el.download, href: el.href || '' });
        }
        el.dispatchEvent({ type: 'click', target: el });
      },
      _listeners: listeners,
    };
    return el;
  }

  const docDownloads = [];
  const html = makeNode('html');
  const head = makeNode('head');
  const body = makeNode('body');
  html.appendChild(head);
  html.appendChild(body);

  const document = {
    readyState: 'complete',
    title: '',
    cookie: '',
    head,
    body,
    downloads: docDownloads,
    documentElement: html,
    createElement: tag => makeNode(tag),
    createTextNode: text => makeTextNode(text),
    getElementById: id => html.querySelector(`#${id}`),
    querySelector: sel => html.querySelector(sel),
    querySelectorAll: sel => html.querySelectorAll(sel),
    addEventListener(type, fn, capture = false) {
      if (fn) fn.__qsbCapture = Boolean(capture);
      (docListeners[type] ||= []).push(fn);
    },
    removeEventListener(type, fn) {
      if (docListeners[type]) docListeners[type] = docListeners[type].filter(f => f !== fn);
    },
    dispatchDocEvent(evt = {}) {
      const eventObj = {
        type: evt.type || 'pointermove',
        target: evt.target || body,
        clientY: evt.clientY ?? 0,
        button: evt.button ?? 0,
        pointerId: evt.pointerId ?? 1,
        preventDefault() { },
        stopPropagation() { },
        ...evt,
      };
      (docListeners[eventObj.type] || []).slice().forEach(fn => fn.call(document, eventObj));
    },
    createTreeWalker(root, whatToShow) {
      const list = [];
      const walk = node => {
        for (const c of node.children || []) {
          if (c.nodeType === 3 && whatToShow === 4) list.push(c);
          else if (c.nodeType === 1) walk(c);
        }
      };
      walk(root);
      let idx = -1;
      return {
        currentNode: null,
        nextNode() {
          idx++;
          this.currentNode = list[idx] || null;
          return this.currentNode;
        }
      };
    },
    makeNode,
  };
  return document;
}

function buildFormInDoc(doc) {
  const form = doc.createElement('form');
  form.className = 'ant-form';
  const item = doc.createElement('div');
  item.className = 'ant-form-item';
  const btn = doc.createElement('button');
  btn.textContent = '重置';
  btn.getBoundingClientRect = () => ({ top: 100, height: 32, bottom: 132 });
  item.appendChild(btn);
  form.appendChild(item);
  doc.body.appendChild(form);
  return form;
}

function buildPlanTableInDoc(doc, { headers, rows, width = '1000px' }) {
  const wrapper = doc.createElement('div');
  wrapper.className = 'ant-table-wrapper';
  const antTable = doc.createElement('div');
  antTable.className = 'ant-table';
  const table = doc.createElement('table');
  table.style.width = width;

  const colgroup = doc.createElement('colgroup');
  headers.forEach(() => {
    const col = doc.createElement('col');
    col.style.width = '120px';
    colgroup.appendChild(col);
  });
  table.appendChild(colgroup);

  const thead = doc.createElement('thead');
  thead.className = 'ant-table-thead';
  const headTr = doc.createElement('tr');
  headers.forEach(h => {
    const th = doc.createElement('th');
    th.className = 'ant-table-cell';
    th.textContent = h;
    headTr.appendChild(th);
  });
  thead.appendChild(headTr);
  table.appendChild(thead);

  const tbody = doc.createElement('tbody');
  tbody.className = 'ant-table-tbody';
  const measureRow = doc.createElement('tr');
  measureRow.className = 'ant-table-measure-row';
  headers.forEach(() => {
    measureRow.appendChild(doc.createElement('td'));
  });
  tbody.appendChild(measureRow);

  rows.forEach(r => {
    const tr = doc.createElement('tr');
    tr.className = 'ant-table-row';
    tr.setAttribute('data-row-key', r.key);
    r.cells.forEach(c => {
      const td = doc.createElement('td');
      td.className = 'ant-table-cell';
      td.textContent = c;
      td.getBoundingClientRect = () => ({ top: 200, left: 300, right: 400, bottom: 230, width: 100, height: 30 });
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  antTable.appendChild(table);
  wrapper.appendChild(antTable);
  doc.body.appendChild(wrapper);
  return { wrapper, antTable, table, colgroup, headTr, measureRow, tbody };
}

function buildFieldSettingPanelInDoc(doc, items) {
  const panel = doc.createElement('div');
  panel.className = 'task-execute-field-setting';
  const list = doc.createElement('div');
  list.className = 'field-list';

  items.forEach((it, idx) => {
    const row = doc.createElement('div');
    row.setAttribute('data-rbd-draggable-id', it.key);
    row.textContent = it.label;
    const top = 100 + idx * 32;
    row.getBoundingClientRect = () => ({ top, left: 900, width: 180, height: 32, bottom: top + 32 });
    list.appendChild(row);
  });

  const footer = doc.createElement('div');
  const resetBtn = doc.createElement('button');
  resetBtn.className = 'ant-btn';
  const span = doc.createElement('span');
  span.textContent = '恢复默认';
  resetBtn.appendChild(span);
  footer.appendChild(resetBtn);

  panel.appendChild(list);
  panel.appendChild(footer);
  doc.body.appendChild(panel);
  return { panel, list, resetBtn, resetTextSpan: span };
}

function triggerFieldObserver(env, panel) {
  const obs = env.observerInstances.find(o => o.connected && o.target === env.documentBody);
  if (obs) obs.cb([{ target: panel, addedNodes: [panel], removedNodes: [] }]);
}

test('机器人列：默认隐藏时不请求 schedule/page，弹窗复选框未勾选且位于「店铺」之后', async () => {
  const doc = createRichDom();
  buildFormInDoc(doc);
  const tbl = buildPlanTableInDoc(doc, {
    headers: ['计划名称', '店铺', '取数执行', '操作'],
    rows: [{ key: '1900000000000000011', cells: ['计划A', '店铺A', '已完成', '详情'] }],
  });
  const env = createEnv({ pathname: TARGET, customDocument: doc });
  env.documentBody = doc.body;
  env.boot();

  const xhr = new env.FakeXHR();
  xhr.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/job/record/new');
  xhr.responseText = JSON.stringify({
    code: '10000',
    bizData: { records: [{ jobUuid: '1900000000000000011', planId: '1900000000000000001', rpaStatus: 5 }] }
  });
  xhr.send('{"dateTime":"2026-11-14"}');
  xhr.fire('load');
  await env.flushAsync();

  const scheduleCalls = env.fetchCalls.filter(c => c.url.includes('/schedule/page'));
  assert.equal(scheduleCalls.length, 0, '默认隐藏时严禁请求 schedule/page');
  assert.equal(tbl.table.querySelectorAll('[data-qsb-bot-col]').length, 0, '表格不应注入机器人列');
  assert.equal(tbl.table.style.width, '1000px');

  const { panel, list } = buildFieldSettingPanelInDoc(doc, [
    { key: 'jobName', label: '计划名称' },
    { key: 'storeName', label: '店铺' },
    { key: 'rpaStatus', label: '取数执行' },
    { key: 'operation', label: '操作' },
  ]);
  triggerFieldObserver(env, panel);
  await env.flushAsync();

  const botItem = list.querySelector('.qsb-field-item[data-qsb-bot-field]');
  assert.ok(botItem, '弹窗内应注入机器人字段项');
  assert.equal(botItem.getAttribute('data-rbd-draggable-id'), null, '不得声明原生 data-rbd-draggable-id');
  const idx = list.children.indexOf(botItem);
  assert.equal(list.children[idx - 1].getAttribute('data-rbd-draggable-id'), 'storeName', '默认位置应紧跟店铺之后');
  assert.equal(botItem.querySelector('input[type="checkbox"]').checked, false, '默认应未勾选');
});

test('机器人列：开启后优先分页拉取日常计划（jobType=1），未命中的非日常任务再按搜索词补查（均含 ≥200ms 间隔）并复用缓存', async () => {
  const doc = createRichDom();
  buildFormInDoc(doc);
  const tbl = buildPlanTableInDoc(doc, {
    headers: ['计划名称', '店铺', '取数执行', '操作'],
    rows: [
      { key: '1900000000000000011', cells: ['计划1', '店铺1', '已完成', '详情'] },
      { key: '1900000000000000012', cells: ['计划2', '店铺2', '已完成', '详情'] },
      { key: '1900000000000000013', cells: ['回溯3', '店铺3', '已完成', '详情'] },
      { key: '1900000000000000099', cells: ['已删4', '店铺4', '已完成', '详情'] },
    ],
  });

  const env = createEnv({
    pathname: TARGET,
    customDocument: doc,
    onFetch(url, body) {
      if (!url.includes('/schedule/page')) return null;
      if (body.jobType === '1' && body.jobName === '') {
        if (body.pageNo === 1) {
          return {
            code: '10000',
            bizData: {
              pages: '2',
              current: '1',
              records: [
                { id: '1900000000000000001', jobUuid: 'other-1', jobType: 1, botName: '飞龙制冷001' },
              ]
            }
          };
        }
        return {
          code: '10000',
          bizData: {
            pages: '2',
            current: '2',
            records: [
              { id: '1900000000000000002', jobUuid: 'other-2', jobType: 1, botName: '' },
            ]
          }
        };
      }
      if (body.jobName === '回溯3') {
        return {
          code: '10000',
          bizData: {
            pages: '1',
            current: '1',
            records: [
              { id: '1900000000000000003', jobUuid: '1900000000000000013', jobType: 2, botName: '飞龙002,飞龙003' },
            ]
          }
        };
      }
      return {
        code: '10000',
        bizData: { pages: '1', current: '1', records: [] }
      };
    }
  });
  env.documentBody = doc.body;
  env.boot();

  const xhr = new env.FakeXHR();
  xhr.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/job/record/new');
  xhr.responseText = JSON.stringify({
    code: '10000',
    bizData: {
      records: [
        { jobUuid: '1900000000000000011', planId: '1900000000000000001', jobName: '计划1', rpaStatus: 5 },
        { jobUuid: '1900000000000000012', planId: '1900000000000000002', jobName: '计划2', rpaStatus: 5 },
        { jobUuid: '1900000000000000013', jobName: '回溯3', rpaStatus: 5 },
        { jobUuid: '1900000000000000099', planId: '1900000000000000099', jobName: '已删4', rpaStatus: 5 },
      ]
    }
  });
  xhr.send('{"dateTime":"2026-11-14"}');
  xhr.fire('load');
  await env.flushAsync();

  const { panel, list } = buildFieldSettingPanelInDoc(doc, [
    { key: 'jobName', label: '计划名称' },
    { key: 'storeName', label: '店铺' },
    { key: 'rpaStatus', label: '取数执行' },
    { key: 'operation', label: '操作' },
  ]);
  triggerFieldObserver(env, panel);
  await env.flushAsync();

  const checkbox = list.querySelector('.qsb-field-item[data-qsb-bot-field] input[type="checkbox"]');
  checkbox.checked = true;
  checkbox.dispatchEvent({ type: 'change' });
  await env.flushAsync();

  const scheduleCalls = env.fetchCalls.filter(c => c.url.includes('/schedule/page'));
  assert.equal(scheduleCalls.length, 4, '应先拉取 2 页日常计划，再按搜索词补查 2 条未命中行');
  assert.equal(scheduleCalls[0].body.jobType, '1', '首阶段应限定 jobType="1" 仅查日常计划');
  assert.equal(scheduleCalls[0].body.jobName, '');
  assert.equal(scheduleCalls[1].body.jobType, '1');
  assert.equal(scheduleCalls[1].body.pageNo, 2);
  assert.ok(scheduleCalls[1].at - scheduleCalls[0].at >= 200, '日常分页间隔应 >= 200ms');

  assert.equal(scheduleCalls[2].body.jobName, '回溯3', '未命中行应带搜索词查询');
  assert.equal(scheduleCalls[2].body.jobType, '', '未提供 jobType 时带词搜索传空 jobType 覆盖回溯与实时');
  assert.ok(scheduleCalls[2].at - scheduleCalls[1].at >= 200, '日常查询与首条补查间隔应 >= 200ms');

  assert.equal(scheduleCalls[3].body.jobName, '已删4');
  assert.ok(scheduleCalls[3].at - scheduleCalls[2].at >= 200, '连续补查间隔应 >= 200ms');

  assert.equal(tbl.colgroup.children.length, 5);
  assert.equal(tbl.colgroup.children[2].getAttribute('data-qsb-bot-col'), '1');
  assert.equal(tbl.headTr.children.length, 5);
  assert.equal(tbl.headTr.children[2].textContent, '机器人');
  assert.equal(tbl.measureRow.children.length, 5);
  assert.equal(tbl.measureRow.children[2].getAttribute('data-qsb-bot-col'), '1');
  assert.equal(tbl.table.style.width, '1110px', 'table 宽度应同步增加 110px');

  const dataRows = tbl.tbody.querySelectorAll('tr.ant-table-row');
  assert.equal(dataRows[0].children[2].textContent, '飞龙制冷001');
  assert.equal(dataRows[0].children[2].title, '飞龙制冷001');
  assert.equal(dataRows[1].children[2].textContent, '-', '空 botName 应显示 -');
  assert.equal(dataRows[2].children[2].textContent, '飞龙002,飞龙003', '回溯任务应通过带词查询匹配 jobUuid 并如实展示多机器人');
  assert.equal(dataRows[3].children[2].textContent, '-', '已删除计划应显示 -');

  // 关闭再开启 + 切日期：复用日常计划缓存与已查搜索词缓存，不发新 schedule/page 请求
  checkbox.checked = false;
  checkbox.dispatchEvent({ type: 'change' });
  await env.flushAsync();
  assert.equal(tbl.headTr.children.length, 4);
  assert.equal(tbl.table.style.width, '1000px', '关闭后 table 宽度应回退');

  checkbox.checked = true;
  checkbox.dispatchEvent({ type: 'change' });
  await env.flushAsync();
  const xhr2 = new env.FakeXHR();
  xhr2.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/job/record/new');
  xhr2.responseText = xhr.responseText;
  xhr2.send('{"dateTime":"2026-11-13"}');
  xhr2.fire('load');
  await env.flushAsync();

  const afterCalls = env.fetchCalls.filter(c => c.url.includes('/schedule/page'));
  assert.equal(afterCalls.length, 4, '同生命周期内应复用日常计划及已搜关键词缓存');
});

test('机器人列：手柄指针拖拽调序、不可越过「操作」列，持久化并在隐藏参照列时相邻回退', async () => {
  const doc = createRichDom();
  buildFormInDoc(doc);
  const tbl = buildPlanTableInDoc(doc, {
    headers: ['计划名称', '店铺', '取数执行', '操作'],
    rows: [{ key: 'j1', cells: ['计划1', '店铺1', '已完成', '详情'] }],
  });
  const env = createEnv({
    pathname: TARGET,
    customDocument: doc,
    initialLocalStorage: {
      qsb_task_exec_bot_col_v1: JSON.stringify({ visible: true, anchor: { key: 'storeName', side: 'after', label: '店铺' } })
    },
    onFetch: url => url.includes('/schedule/page')
      ? { code: '10000', bizData: { pages: '1', records: [{ id: 'p1', jobUuid: 'j1', botName: 'BotA' }] } }
      : null,
  });
  env.documentBody = doc.body;
  env.boot();
  await env.flushAsync();

  const { panel, list } = buildFieldSettingPanelInDoc(doc, [
    { key: 'jobName', label: '计划名称' },   // top: 100..132, mid: 116
    { key: 'storeName', label: '店铺' },      // top: 132..164, mid: 148
    { key: 'rpaStatus', label: '取数执行' },  // top: 164..196, mid: 180
    { key: 'operation', label: '操作' },      // top: 196..228, mid: 212
  ]);
  triggerFieldObserver(env, panel);
  await env.flushAsync();

  const handle = list.querySelector('.qsb-field-item[data-qsb-bot-field] .qsb-field-handle');
  handle.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 1 });
  doc.dispatchDocEvent({ type: 'pointermove', clientY: 105, pointerId: 1 });
  assert.ok(doc.querySelector('.qsb-drop-indicator'), '拖拽中应显示插入指示线');
  doc.dispatchDocEvent({ type: 'pointerup', clientY: 105, pointerId: 1 });
  await env.flushAsync();

  assert.equal(doc.querySelector('.qsb-drop-indicator'), null, '松手后应移除指示线');
  assert.equal(tbl.headTr.children[0].textContent, '机器人', '拖到计划名称前应排到第 0 列');
  const saved1 = JSON.parse(env.localStore.qsb_task_exec_bot_col_v1);
  assert.deepEqual(saved1.anchor, { key: 'jobName', side: 'before', label: '计划名称' });

  // 尝试拖到「操作」中线之下：必须被限定在「操作」之前
  handle.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 2 });
  doc.dispatchDocEvent({ type: 'pointermove', clientY: 260, pointerId: 2 });
  doc.dispatchDocEvent({ type: 'pointerup', clientY: 260, pointerId: 2 });
  await env.flushAsync();

  const thTexts = tbl.headTr.children.map(th => th.textContent);
  assert.deepEqual(thTexts, ['计划名称', '店铺', '取数执行', '机器人', '操作'], '不可越过固定操作列');

  // 新建环境：若「店铺」被原生隐藏，anchor={storeName, after} 应回退到「计划名称」之后（索引 1）
  const doc2 = createRichDom();
  buildFormInDoc(doc2);
  const tbl2 = buildPlanTableInDoc(doc2, {
    headers: ['计划名称', '取数执行', '操作'],
    rows: [{ key: 'j1', cells: ['计划1', '已完成', '详情'] }],
  });
  const env2 = createEnv({
    pathname: TARGET,
    customDocument: doc2,
    initialLocalStorage: {
      qsb_task_exec_bot_col_v1: JSON.stringify({ visible: true, anchor: { key: 'storeName', side: 'after', label: '店铺' } })
    },
  });
  env2.boot();
  await env2.flushAsync();
  assert.deepEqual(tbl2.headTr.children.map(th => th.textContent), ['计划名称', '机器人', '取数执行', '操作']);
});

test('机器人列：点击「恢复默认」重置显隐与默认位置', async () => {
  const doc = createRichDom();
  buildFormInDoc(doc);
  const tbl = buildPlanTableInDoc(doc, {
    headers: ['计划名称', '店铺', '取数执行', '操作'],
    rows: [{ key: 'j1', cells: ['计划1', '店铺1', '已完成', '详情'] }],
  });
  const env = createEnv({
    pathname: TARGET,
    customDocument: doc,
    initialLocalStorage: {
      qsb_task_exec_bot_col_v1: JSON.stringify({ visible: true, anchor: { key: 'jobName', side: 'before', label: '计划名称' } })
    },
  });
  env.documentBody = doc.body;
  env.boot();
  await env.flushAsync();
  assert.equal(tbl.headTr.children[0].textContent, '机器人');

  const { panel, list, resetTextSpan } = buildFieldSettingPanelInDoc(doc, [
    { key: 'jobName', label: '计划名称' },
    { key: 'storeName', label: '店铺' },
    { key: 'rpaStatus', label: '取数执行' },
    { key: 'operation', label: '操作' },
  ]);
  triggerFieldObserver(env, panel);
  await env.flushAsync();

  resetTextSpan.dispatchEvent({ type: 'click', target: resetTextSpan });
  await env.flushAsync();

  const saved = JSON.parse(env.localStore.qsb_task_exec_bot_col_v1);
  assert.equal(saved.visible, false);
  assert.equal(saved.anchor.key, 'storeName');
  assert.equal(saved.anchor.side, 'after');
  assert.equal(tbl.table.querySelectorAll('[data-qsb-bot-col]').length, 0);

  const botItem = list.querySelector('.qsb-field-item[data-qsb-bot-field]');
  assert.equal(botItem.querySelector('input[type="checkbox"]').checked, false);
  const idx = list.children.indexOf(botItem);
  assert.equal(list.children[idx - 1].getAttribute('data-rbd-draggable-id'), 'storeName');
});

test('机器人列：插到「店铺」和「取数执行」之前时，店铺筛选高亮与异常色球/Tooltip 仍精准命中目标列', async () => {
  const doc = createRichDom();
  buildFormInDoc(doc);
  const tbl = buildPlanTableInDoc(doc, {
    headers: ['计划名称', '店铺', '最近运行开始时间', '最近运行结束时间', '取数执行', '数据入库', '操作'],
    rows: [
      { key: 'job-fail', cells: ['计划A', '旗舰店铺A', '10:00', '10:01', '运行失败', '失败', '详情'] },
      { key: 'job-ok', cells: ['计划B', '普通店铺B', '10:02', '10:03', '已完成', '失败', '详情'] },
    ],
  });
  const env = createEnv({
    pathname: TARGET,
    customDocument: doc,
    initialLocalStorage: {
      qsb_task_exec_bot_col_v1: JSON.stringify({ visible: true, anchor: { key: 'jobName', side: 'before', label: '计划名称' } })
    },
    onFetch: url => url.includes('/schedule/page')
      ? { code: '10000', bizData: { pages: '1', records: [{ id: 'p-fail', jobUuid: 'job-fail', botName: '测试店铺Bot' }] } }
      : null,
  });
  env.boot();

  const xhr = new env.FakeXHR();
  xhr.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/job/record/new');
  xhr.responseText = JSON.stringify({
    code: '10000',
    bizData: {
      records: [
        { jobUuid: 'job-fail', planId: 'p-fail', rpaStatus: 3, lastStartTime: '2026-11-14 10:00:00', lastEndTime: '2026-11-14 10:01:00' },
        { jobUuid: 'job-ok', planId: 'p-ok', rpaStatus: 5, lastStartTime: '2026-11-14 10:02:00', lastEndTime: '2026-11-14 10:03:00' },
      ]
    }
  });
  xhr.send('{"dateTime":"2026-11-14"}');
  xhr.fire('load');
  await env.flushAsync();

  const rows = tbl.tbody.querySelectorAll('tr.ant-table-row');
  // 机器人列在 index 0，店铺在 index 2，取数执行在 index 5，数据入库在 index 6
  assert.equal(tbl.headTr.children[0].textContent, '机器人');
  assert.equal(rows[0].children[0].textContent, '测试店铺Bot');
  assert.equal(rows[0].children[5].getAttribute('data-job-uuid'), 'job-fail', '色球与标记应落在新索引 5 的「取数执行」列');
  assert.ok(rows[0].children[5].querySelector('.qsb-status-bar'), '取数执行列应有异常色球');
  assert.equal(rows[0].children[6].getAttribute('data-job-uuid'), null, '数据入库列不得误挂');

  // 店铺过滤（输入关键字并触发防抖）
  const input = doc.querySelector('.qsb-filter-bar input');
  input.value = '旗舰';
  input.dispatchEvent({ type: 'input' });
  await env.flushAsync();

  assert.equal(rows[0].style.display, '');
  assert.equal(rows[1].style.display, 'none', '不匹配店铺应隐藏');
  assert.ok(rows[0].children[2].querySelector('.qsb-highlight'), '高亮应落在店铺列 index 2');
  assert.equal(rows[0].children[0].querySelector('.qsb-highlight'), null, '机器人列不得被高亮');

  // 悬停取数执行列应弹出 Tooltip
  rows[0].children[5].dispatchEvent({ type: 'mouseover', target: rows[0].children[5] });
  await env.flushAsync();
  assert.ok(doc.querySelector('.qsb-tooltip'), '悬停位移后的取数执行列应正常弹出 Tooltip');
});

test('机器人列：非计划视图不注入，离开页面 teardown 彻底清理节点、监听与缓存', async () => {
  const doc = createRichDom();
  buildFormInDoc(doc);
  const tbl = buildPlanTableInDoc(doc, {
    headers: ['任务ID', '执行状态'],
    rows: [{ key: 'x1', cells: ['123', '已完成'] }],
  });
  const env = createEnv({
    pathname: TARGET,
    customDocument: doc,
    initialLocalStorage: {
      qsb_task_exec_bot_col_v1: JSON.stringify({ visible: true, anchor: { key: 'storeName', side: 'after', label: '店铺' } })
    },
  });
  env.documentBody = doc.body;
  env.boot();
  await env.flushAsync();

  assert.equal(tbl.table.querySelectorAll('[data-qsb-bot-col]').length, 0, '非计划视图不得注入机器人列');

  // 切换到计划视图表格并打开设置面板、开启未松手拖拽后离开页面
  tbl.wrapper.remove();
  const planTbl = buildPlanTableInDoc(doc, {
    headers: ['计划名称', '店铺', '取数执行', '操作'],
    rows: [{ key: 'j1', cells: ['计划1', '店铺1', '已完成', '详情'] }],
  });
  const { panel, list } = buildFieldSettingPanelInDoc(doc, [
    { key: 'jobName', label: '计划名称' },
    { key: 'storeName', label: '店铺' },
    { key: 'operation', label: '操作' },
  ]);
  triggerFieldObserver(env, panel);
  const tblObs = env.observerInstances.find(o => o.connected && o.target !== doc.body);
  if (tblObs) tblObs.cb([{ target: planTbl.tbody, addedNodes: [], removedNodes: [] }]);
  await env.flushAsync();

  assert.equal(planTbl.headTr.children[2].textContent, '机器人');
  const beforeMoveCount = (env.docListeners.pointermove || []).length;
  const handle = list.querySelector('.qsb-field-item[data-qsb-bot-field] .qsb-field-handle');
  handle.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 9 });
  doc.dispatchDocEvent({ type: 'pointermove', clientY: 110, pointerId: 9 });
  assert.ok(doc.querySelector('.qsb-drop-indicator'));
  assert.equal((env.docListeners.pointermove || []).length, beforeMoveCount + 1);

  env.push('/mallQuan/other');
  assert.equal(planTbl.table.querySelectorAll('[data-qsb-bot-col]').length, 0, 'teardown 应清除表格注入列');
  assert.equal(planTbl.table.style.width, '1000px', 'teardown 应恢复 table 宽度');
  assert.equal(doc.querySelectorAll('.qsb-field-item[data-qsb-bot-field]').length, 0, 'teardown 应清除弹窗注入项');
  assert.equal(doc.querySelector('.qsb-drop-indicator'), null, 'teardown 应清除拖拽指示线');
  assert.equal((env.docListeners.pointermove || []).length, beforeMoveCount, 'teardown 应解除拖拽监听');
  assert.equal(env.observerInstances.filter(o => o.connected).length, 0, 'teardown 应断开全部 MutationObserver');
});

test('机器人列（真实页面结构）：识别 data-rbd-droppable-id 弹窗、selection 列保护、最后运行开始时间对齐及兄弟 header 恢复默认', async () => {
  const doc = createRichDom();
  buildFormInDoc(doc);

  // 真实表格包含第 0 列多选框列（ant-table-selection-column）及「最近运行开始时间」表头
  const tbl = buildPlanTableInDoc(doc, {
    headers: ['', '计划名称', '店铺', '最近运行开始时间', '最近运行结束时间', '取数执行', '数据入库', '数据校验', '操作'],
    rows: [{ key: '1900000000000000011', cells: ['', '计划1', '店铺1', '10:00', '10:05', '已完成', '已完成', '已完成', '详情'] }],
    width: '1216px',
  });
  tbl.headTr.children[0].className = 'ant-table-cell ant-table-selection-column';

  const env = createEnv({
    pathname: TARGET,
    customDocument: doc,
    onFetch: url => url.includes('/schedule/page')
      ? { code: '10000', bizData: { pages: '1', records: [{ id: 'p1', jobUuid: '1900000000000000011', botName: '飞龙008' }] } }
      : null,
  });
  env.documentBody = doc.body;
  env.boot();
  await env.flushAsync();

  // 构造真实页面 Antd Popover 结构：起初带 ant-popover-hidden，header 与 droppable list 为兄弟节点
  const popover = doc.createElement('div');
  popover.className = 'ant-popover popover___p5B9I ant-popover-placement-bottomRight ant-popover-hidden';
  const innerContent = doc.createElement('div');
  innerContent.className = 'ant-popover-inner-content';
  const contentWrap = doc.createElement('div');
  contentWrap.className = 'content___fPC8N';

  const header = doc.createElement('div');
  header.className = 'header___UWFdL';
  const titleSpan = doc.createElement('span');
  titleSpan.className = 'title___Lo3KG';
  titleSpan.textContent = '自定义字段';
  const resetLink = doc.createElement('a');
  resetLink.className = 'reset___EXt5g';
  resetLink.textContent = '恢复默认';
  header.appendChild(titleSpan);
  header.appendChild(resetLink);

  const list = doc.createElement('div');
  list.className = 'list___RjHZx';
  list.setAttribute('data-rbd-droppable-id', 'task-execute-field-setting');
  const nativeFields = [
    { key: 'planName', label: '计划名称' },
    { key: 'storeName', label: '店铺' },
    { key: 'startTime', label: '最后运行开始时间' },
    { key: 'endTime', label: '最近运行结束时间' },
    { key: 'rpaStatus', label: '取数执行' },
    { key: 'fileCollectionStatus', label: '采集文件校验' },
    { key: 'dbStatus', label: '数据入库' },
    { key: 'inspectionStatus', label: '数据校验' },
  ];
  nativeFields.forEach((it, idx) => {
    const row = doc.createElement('div');
    row.className = 'item___onDki';
    row.setAttribute('data-rbd-draggable-id', it.key);
    const labelEl = doc.createElement('span');
    labelEl.className = 'label___bDYeU';
    labelEl.textContent = it.label;
    row.appendChild(labelEl);
    const top = 100 + idx * 40;
    row.getBoundingClientRect = () => ({ top, left: 900, width: 220, height: 40, bottom: top + 40 });
    list.appendChild(row);
  });

  contentWrap.appendChild(header);
  contentWrap.appendChild(list);
  innerContent.appendChild(contentWrap);
  popover.appendChild(innerContent);
  doc.body.appendChild(popover);

  const bodyObs = env.observerInstances.find(o => o.connected && o.target === env.documentBody);
  assert.ok(bodyObs, '应已挂载 body MutationObserver');
  // 模拟先挂载、后移除 hidden class 展开弹窗
  popover.classList.remove('ant-popover-hidden');
  bodyObs.cb([{ type: 'attributes', attributeName: 'class', target: popover, addedNodes: [], removedNodes: [] }]);
  await env.flushAsync();

  const botItem = list.querySelector('.qsb-field-item[data-qsb-bot-field]');
  assert.ok(botItem, '真实弹窗结构中必须注入机器人配置项');
  assert.equal(list.children[list.children.indexOf(botItem) - 1].getAttribute('data-rbd-draggable-id'), 'storeName', '默认位置紧跟店铺之后');

  // 勾选启用机器人列，应排到店铺后（index 3，在 selection[0]、计划名称[1]、店铺[2]之后）
  const checkbox = botItem.querySelector('input[type="checkbox"]');
  checkbox.checked = true;
  checkbox.dispatchEvent({ type: 'change' });
  await env.flushAsync();

  assert.equal(tbl.headTr.children[3].textContent, '机器人');
  assert.equal(tbl.tbody.querySelectorAll('tr.ant-table-row')[0].children[3].textContent, '飞龙008');

  // 拖到「计划名称」最前：不得越过第 0 列多选框列，必须落在 index 1
  const handle = botItem.querySelector('.qsb-field-handle');
  handle.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 3 });
  doc.dispatchDocEvent({ type: 'pointermove', clientY: 105, pointerId: 3 });
  doc.dispatchDocEvent({ type: 'pointerup', clientY: 105, pointerId: 3 });
  await env.flushAsync();
  assert.equal(tbl.headTr.children[0].classList.contains('ant-table-selection-column'), true, '多选框列必须始终在第 0 列');
  assert.equal(tbl.headTr.children[1].textContent, '机器人', '拖到计划名称前应落在 index 1');

  // 拖到「最后运行开始时间」之后（弹窗文案「最后运行开始时间」≠ 表头「最近运行开始时间」）
  handle.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 4 });
  doc.dispatchDocEvent({ type: 'pointermove', clientY: 210, pointerId: 4 }); // startTime top: 180..220 -> mid: 200 -> after
  doc.dispatchDocEvent({ type: 'pointerup', clientY: 210, pointerId: 4 });
  await env.flushAsync();
  assert.equal(tbl.headTr.children[4].textContent, '机器人', 'startTime 应精准映射到「最近运行开始时间」列之后');

  // 点击兄弟 header 中的「恢复默认」<a> 标签：重置显隐与位置
  resetLink.dispatchEvent({ type: 'click', target: resetLink });
  await env.flushAsync();
  const saved = JSON.parse(env.localStore.qsb_task_exec_bot_col_v1);
  assert.equal(saved.visible, false);
  assert.equal(saved.anchor.key, 'storeName');
  assert.equal(tbl.table.querySelectorAll('[data-qsb-bot-col]').length, 0);
});

const STORE_ROUTE = '/mallQuan/accountStoreManagement';

function makeStoreCompactForm(doc, { withAntdSelect = false } = {}) {
  const form = doc.createElement('form');
  form.className = 'ant-form';

  const group = doc.createElement('span');
  group.className = 'ant-input-group ant-input-group-compact';

  const nativeSelect = doc.createElement('select');
  for (const [val, label] of [['storeName', '店铺名称'], ['username', '账号'], ['verificationPhone', '验证手机号']]) {
    const opt = doc.createElement('option');
    opt.value = val;
    opt.textContent = label;
    nativeSelect.appendChild(opt);
  }
  nativeSelect.value = 'storeName';
  group.appendChild(nativeSelect);

  let antdSelect = null;
  if (withAntdSelect) {
    antdSelect = doc.createElement('div');
    antdSelect.className = 'ant-select';
    group.appendChild(antdSelect);
  }

  const input = doc.createElement('input');
  input.type = 'text';
  input.className = 'ant-input';
  input.value = '';
  group.appendChild(input);

  const searchItem = doc.createElement('div');
  searchItem.className = 'ant-form-item';
  const searchContent = doc.createElement('div');
  searchContent.className = 'ant-form-item-control-input-content';
  searchContent.appendChild(group);
  searchItem.appendChild(searchContent);
  form.appendChild(searchItem);

  const space = doc.createElement('div');
  space.className = 'ant-space';
  const item = doc.createElement('div');
  item.className = 'ant-space-item';
  const resetBtn = doc.createElement('button');
  resetBtn.textContent = '重置';
  resetBtn.getBoundingClientRect = () => ({ top: 159, height: 36, bottom: 195 });
  item.appendChild(resetBtn);
  space.appendChild(item);
  form.appendChild(space);

  doc.body.appendChild(form);
  return { form, group, nativeSelect, antdSelect, input, resetBtn };
}

test('店铺账号管理：最小侵入扩展原生下拉(Pi与select)、外显ID列(19位ID保真)及teardown还原', async () => {
  const doc = createRichDom();
  const { group, nativeSelect } = makeStoreCompactForm(doc, { withAntdSelect: true });
  const tbl = buildPlanTableInDoc(doc, {
    headers: ['店铺名称', '平台', '账号状态', '操作'],
    rows: [
      { key: '1900000000000000001', cells: ['测试旗舰店A', '拼多多', '正常', '编辑'] },
      { key: '1900000000000000002', cells: ['测试旗舰店B', '淘宝', '正常', '编辑'] },
    ],
  });
  // row[0] 通过 Fiber record 兜底读取；row[1] 通过响应缓存（19位字符串ID防精度丢失）读取
  tbl.tbody.children[1].__reactFiber$test = {
    return: {
      memoizedProps: {
        record: { id: '1900000000000000001', bizStoreId: 'J032', enterpriseId: '991001' },
      },
    },
  };
  const phTr = doc.createElement('tr');
  phTr.className = 'ant-table-placeholder';
  const phTd = doc.createElement('td');
  phTd.colSpan = 4;
  phTd.textContent = '暂无数据';
  phTr.appendChild(phTd);
  tbl.tbody.appendChild(phTr);

  let piOptionsInVm = null;
  let renderedOptionValues = [];
  let tableDataState = { current: 1, size: 20, total: 2, pages: 1, records: [] };
  const stateHook = {
    memoizedState: tableDataState,
    next: null,
    queue: {
      dispatch(next) {
        tableDataState = next;
        stateHook.memoizedState = next;
        szFiber.memoizedProps.tableData = next;
        // 模拟 React 重渲染 Ri 时执行 (Pi || []).map(...)
        if (piOptionsInVm) {
          renderedOptionValues = Array.from(piOptionsInVm.map(item => item.value));
        }
      },
    },
  };
  const ownerFiber = { memoizedState: stateHook, return: null };
  const szFiber = {
    memoizedProps: { tableData: tableDataState, onPageChange() {} },
    return: ownerFiber,
  };
  tbl.wrapper.__reactFiber$test = { return: szFiber };

  const env = createEnv({ pathname: STORE_ROUTE, customDocument: doc });
  env.run();
  // ensureInterceptor() 在 run() 同步阶段已包装 FakeXHR.prototype.send，借其拿到 VM realm Array
  const VmArray = env.FakeXHR.prototype.send.constructor('return Array')();
  const origVmMap = VmArray.prototype.map;
  piOptionsInVm = VmArray.from([
    { key: 'storeName', value: '店铺名称' },
    { key: 'username', value: '账号' },
    { key: 'verificationPhone', value: '验证手机号' },
  ]);
  env.flush();

  // 不得新建额外独立搜索栏，直接扩展原生下拉与外置角标
  assert.equal(doc.querySelector('.qsb-filter-bar'), null, '不得再额外注入独立的 .qsb-filter-bar 搜索栏');
  assert.ok(doc.querySelector('.qsb-store-count-badge'), '应在原生搜索组右侧挂载计数角标');
  assert.equal(group.classList.contains('qsb-store-compact-wrap'), true);

  assert.deepEqual(
    renderedOptionValues,
    ['店铺名称', '账号', '验证手机号', '店铺/企业ID', '店铺ID', '企业ID'],
    'Pi.map 当次渲染即应包含新增的 3 个 ID 检索选项'
  );
  assert.equal(VmArray.prototype.map, origVmMap, '捕获 Pi 后必须立即恢复 Array.prototype.map');
  assert.equal(nativeSelect.children.length, 6);

  // 触发一次原生接口响应，校验 19 位雪花 ID 字符串映射
  const xhr = new env.FakeXHR();
  xhr.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/store-account/page');
  xhr.responseText = JSON.stringify({
    code: '10000',
    bizData: {
      current: 1,
      size: 20,
      total: 2,
      pages: 1,
      records: [
        { id: '1900000000000000001', storeName: '测试旗舰店A', bizStoreId: 'J032', enterpriseId: '991001' },
        { id: '1900000000000000002', storeName: '测试旗舰店B', bizStoreId: 'B888', enterpriseId: '1900000000000000009' },
      ],
    },
  });
  xhr.send(JSON.stringify({ accountType: 1, pageNo: 1, pageSize: 20 }));
  xhr.fire('load');
  await env.flushAsync();

  const thTexts = tbl.headTr.children.map(th => th.textContent);
  assert.deepEqual(thTexts, ['店铺名称', '店铺ID', '企业ID', '平台', '账号状态', '操作']);
  assert.equal(tbl.headTr.children[1].getAttribute('data-qsb-store-col'), 'bizStoreId');
  assert.equal(tbl.headTr.children[2].getAttribute('data-qsb-store-col'), 'enterpriseId');

  const dataRows = tbl.tbody.querySelectorAll('tr.ant-table-row');
  assert.equal(dataRows[0].children[1].textContent, 'J032');
  assert.equal(dataRows[0].children[2].textContent, '991001');
  assert.equal(dataRows[1].children[1].textContent, 'B888');
  assert.equal(
    dataRows[1].children[2].textContent,
    '1900000000000000009',
    '19位雪花ID末尾数字不得被 Number 精度截断'
  );
  assert.equal(phTd.colSpan, 6, '空状态占位单元格 colSpan 应同步 +2');
  assert.equal(phTd.getAttribute('data-qsb-orig-colspan'), '4');

  // 离开路由：还原 Pi 数组与 select、清理角标/新增列/placeholder colSpan、断开 observer
  env.push('/mallQuan/other');
  assert.deepEqual(Array.from(piOptionsInVm).map(o => o.key), ['storeName', 'username', 'verificationPhone']);
  assert.equal(nativeSelect.children.length, 3);
  assert.equal(doc.querySelector('.qsb-store-count-badge'), null);
  assert.equal(group.classList.contains('qsb-store-compact-wrap'), false);
  assert.equal(doc.querySelectorAll('[data-qsb-store-col]').length, 0);
  assert.equal(phTd.colSpan, 4, 'teardown 应恢复原 colSpan');
  assert.equal(phTd.getAttribute('data-qsb-orig-colspan'), null);
  assert.equal(env.observerInstances.filter(o => o.connected).length, 0);
});

test('店铺账号管理：原生选项零干扰，切到ID选项全量拉取(>=200ms间隔)、复用缓存、写接口与重置失效缓存', async () => {
  const doc = createRichDom();
  const { nativeSelect, input, resetBtn } = makeStoreCompactForm(doc);
  const tbl = buildPlanTableInDoc(doc, {
    headers: ['店铺名称', '平台', '操作'],
    rows: [
      { key: '1900000000000000011', cells: ['拼多多店1', '拼多多', '编辑'] },
      { key: '1900000000000000012', cells: ['淘宝店2', '淘宝', '编辑'] },
      { key: '1900000000000000013', cells: ['抖音店3', '抖音', '编辑'] },
    ],
  });

  const env = createEnv({
    pathname: STORE_ROUTE,
    customDocument: doc,
    onFetch(url, body) {
      if (!url.includes('/store-account/page')) return null;
      if (body.pageNo === 1) {
        return {
          code: '10000',
          bizData: {
            current: 1,
            size: 500,
            total: 502,
            pages: 2,
            records: [
              { id: '1900000000000000011', storeName: '拼多多店1', bizStoreId: 'J032', enterpriseId: 'E100' },
              { id: '1900000000000000012', storeName: '淘宝店2', bizStoreId: 'T999', enterpriseId: 'E200' },
            ],
          },
        };
      }
      return {
        code: '10000',
        bizData: {
          current: 2,
          size: 500,
          total: 502,
          pages: 2,
          records: [
            { id: '1900000000000000013', storeName: '抖音店3', bizStoreId: 'D777', enterpriseId: '888' },
          ],
        },
      };
    },
  });
  env.boot();

  // 记录原生查询条件 { accountType: 1, platform: 'pdd', pageNo: 1, pageSize: 20 }
  const nativeXhr = new env.FakeXHR();
  nativeXhr.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/store-account/page');
  nativeXhr.responseText = JSON.stringify({
    code: '10000',
    bizData: {
      current: 1,
      size: 20,
      total: 3,
      pages: 1,
      records: [
        { id: '1900000000000000011', storeName: '拼多多店1', bizStoreId: 'J032', enterpriseId: 'E100' },
        { id: '1900000000000000012', storeName: '淘宝店2', bizStoreId: 'T999', enterpriseId: 'E200' },
        { id: '1900000000000000013', storeName: '抖音店3', bizStoreId: 'D777', enterpriseId: '888' },
      ],
    },
  });
  nativeXhr.send(JSON.stringify({ accountType: 1, platform: 'pdd', pageNo: 1, pageSize: 20 }));
  nativeXhr.fire('load');
  await env.flushAsync();

  const badge = doc.querySelector('.qsb-store-count-badge');

  // 0) 选中原生「店铺名称」时输入关键词：完全走原生搜索，不触发全量拉取且不高亮 ID 列
  nativeSelect.value = 'storeName';
  input.value = 'J032';
  input.dispatchEvent({ type: 'input', target: input });
  await env.flushAsync();
  assert.equal(env.fetchCalls.filter(c => c.url.includes('/store-account/page')).length, 0, '原生搜索选项不得触发全量拉取');
  assert.equal(badge.textContent, '');

  // 1) 切至「店铺/企业ID」输入多ID（J032 与 888）：分页拉取 pageSize=500 且间隔 >=200ms
  nativeSelect.value = 'storeOrEnterpriseId';
  nativeSelect.dispatchEvent({ type: 'change', target: nativeSelect });
  input.value = 'J032, 888';
  input.dispatchEvent({ type: 'input', target: input });
  await env.flushAsync();

  const storeFetchCalls = env.fetchCalls.filter(c => c.url.includes('/store-account/page'));
  assert.equal(storeFetchCalls.length, 2, 'pages=2 应分页拉取 2 次');
  assert.equal(storeFetchCalls[0].body.pageSize, 500);
  assert.equal(storeFetchCalls[0].body.accountType, 1);
  assert.equal(storeFetchCalls[0].body.platform, 'pdd');
  assert.equal(storeFetchCalls[1].body.pageNo, 2);
  assert.ok(storeFetchCalls[1].at - storeFetchCalls[0].at >= 200, '分页拉取间隔应 >= 200ms');

  const rows = tbl.tbody.querySelectorAll('tr.ant-table-row');
  assert.equal(rows[0].style.display, '');
  assert.equal(rows[1].style.display, 'none');
  assert.equal(rows[2].style.display, '');
  assert.ok(rows[0].children[1].querySelector('.qsb-highlight'), '命中店铺ID应高亮');
  assert.ok(rows[2].children[2].querySelector('.qsb-highlight'), '命中企业ID应高亮');
  assert.equal(badge.textContent, '匹配 2 / 3 条');

  // 2) 切换原生下拉为仅搜「店铺ID」再切「企业ID」，均直接复用全量缓存
  input.value = '888';
  input.dispatchEvent({ type: 'input', target: input });
  await env.flushAsync();
  nativeSelect.value = 'bizStoreId';
  nativeSelect.dispatchEvent({ type: 'change', target: nativeSelect });
  await env.flushAsync();

  assert.equal(env.fetchCalls.filter(c => c.url.includes('/store-account/page')).length, 2, '同条件下应直接复用缓存');
  assert.equal(rows[2].style.display, 'none');
  assert.equal(badge.textContent, '匹配 0 / 3 条');

  nativeSelect.value = 'enterpriseId';
  nativeSelect.dispatchEvent({ type: 'change', target: nativeSelect });
  await env.flushAsync();
  assert.equal(rows[2].style.display, '');
  assert.equal(badge.textContent, '匹配 1 / 3 条');

  // 切回原生「店铺名称」：立即清除角标、恢复全部行与消除 ID 高亮
  nativeSelect.value = 'storeName';
  nativeSelect.dispatchEvent({ type: 'change', target: nativeSelect });
  await env.flushAsync();
  assert.equal(badge.textContent, '');
  assert.equal(rows.every(r => r.style.display === ''), true);
  assert.equal(rows[2].children[2].querySelector('.qsb-highlight'), null);

  // 3) 写操作 /store-account/delete 应使全量缓存失效，再次选择「店铺ID」搜索重新拉取
  const delXhr = new env.FakeXHR();
  delXhr.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/store-account/delete');
  delXhr.responseText = JSON.stringify({ code: '10000', bizData: true });
  delXhr.send(JSON.stringify({ ids: ['1900000000000000012'] }));
  delXhr.fire('load');
  await env.flushAsync();

  nativeSelect.value = 'bizStoreId';
  input.value = 'J032';
  input.dispatchEvent({ type: 'input', target: input });
  await env.flushAsync();
  assert.equal(env.fetchCalls.filter(c => c.url.includes('/store-account/page')).length, 4, '写操作后缓存失效需重拉');

  // 4) 点击原生「重置」按钮应恢复行、清空角标并使缓存失效
  resetBtn.dispatchEvent({ type: 'click', target: resetBtn });
  await env.flushAsync();
  assert.equal(badge.textContent, '');
  assert.equal(rows.every(r => r.style.display === ''), true);

  const resetXhr = new env.FakeXHR();
  resetXhr.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/store-account/page');
  resetXhr.responseText = nativeXhr.responseText;
  resetXhr.send(JSON.stringify({ accountType: 1, pageNo: 1, pageSize: 20 }));
  resetXhr.fire('load');
  await env.flushAsync();

  input.value = 'J032';
  nativeSelect.value = 'bizStoreId';
  input.dispatchEvent({ type: 'input', target: input });
  await env.flushAsync();
  assert.equal(env.fetchCalls.filter(c => c.url.includes('/store-account/page')).length, 6, '原生重置后缓存失效需重拉');
});

test('店铺账号管理：React SzTable Fiber 跨页精确分发 tableData 与切回原生恢复原态', async () => {
  const doc = createRichDom();
  const { antdSelect } = makeStoreCompactForm(doc, { withAntdSelect: true });
  const tbl = buildPlanTableInDoc(doc, {
    headers: ['店铺名称', '平台', '操作'],
    rows: [{ key: '1900000000000000101', cells: ['第一页店铺', '拼多多', '编辑'] }],
  });

  const initialTableData = {
    current: 1,
    size: 20,
    total: 501,
    pages: 26,
    records: [
      { id: '1900000000000000101', storeName: '第一页店铺', bizStoreId: 'P1_001', enterpriseId: 'E_001' },
    ],
  };
  const dispatched = [];
  const stateHook = {
    memoizedState: initialTableData,
    next: null,
    queue: {
      dispatch(next) {
        dispatched.push(next);
        stateHook.memoizedState = next;
        szFiber.memoizedProps.tableData = next;
      },
    },
  };
  const ownerFiber = { memoizedState: stateHook, return: null };
  const szFiber = {
    memoizedProps: { tableData: initialTableData, onPageChange() {} },
    return: ownerFiber,
  };
  tbl.wrapper.__reactFiber$test = { return: szFiber };
  antdSelect.__reactFiber$test = { memoizedProps: { value: 'storeName' } };

  const env = createEnv({
    pathname: STORE_ROUTE,
    customDocument: doc,
    onFetch(url, body) {
      if (!url.includes('/store-account/page')) return null;
      assert.equal(body.accountType, 1);
      assert.equal(body.pageSize, 500);
      return {
        code: '10000',
        bizData: {
          current: 1,
          size: 500,
          total: 2,
          pages: 1,
          records: [
            { id: '1900000000000000101', storeName: '第一页店铺', bizStoreId: 'P1_001', enterpriseId: 'E_001' },
            { id: '1900000000000000202', storeName: '跨页命中店铺', bizStoreId: 'CROSS_999', enterpriseId: 'E_999' },
          ],
        },
      };
    },
  });
  env.boot();
  // extendNativeStoreSearchBox 初始化时触发 1 次克隆刷新以挂钩 Pi；清除初始化记录
  dispatched.length = 0;

  // 原生列表首次加载
  const nativeXhr = new env.FakeXHR();
  nativeXhr.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/store-account/page');
  nativeXhr.responseText = JSON.stringify({ code: '10000', bizData: initialTableData });
  nativeXhr.send(JSON.stringify({ accountType: 1, pageNo: 1, pageSize: 20 }));
  nativeXhr.fire('load');
  await env.flushAsync();

  const badge = doc.querySelector('.qsb-store-count-badge');

  // 模拟在原生控件切换为「店铺ID」并输入 'CROSS_999' 时，Ri 发出 { bizStoreId: 'CROSS_999' } 请求
  antdSelect.__reactFiber$test.memoizedProps.value = 'bizStoreId';
  const customSearchXhr = new env.FakeXHR();
  customSearchXhr.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/store-account/page');
  customSearchXhr.responseText = JSON.stringify({ code: '10000', bizData: initialTableData });
  customSearchXhr.send(JSON.stringify({ accountType: 1, bizStoreId: 'CROSS_999', pageNo: 1, pageSize: 20 }));
  customSearchXhr.fire('load');
  await env.flushAsync();

  assert.equal(dispatched.length, 1, '应拦截自定义 key 请求并下发跨页过滤结果');
  assert.equal(dispatched[0].current, '1');
  assert.equal(dispatched[0].size, '20');
  assert.equal(dispatched[0].total, '1');
  assert.equal(dispatched[0].pages, '1');
  assert.equal(dispatched[0].records.length, 1);
  assert.equal(dispatched[0].records[0].id, '1900000000000000202');
  assert.equal(badge.textContent, '匹配 1 / 2 条');

  // 模拟切回原生「店铺名称」或清空：Ri 发出不含自定义 key 的原生请求
  antdSelect.__reactFiber$test.memoizedProps.value = 'storeName';
  const backNativeXhr = new env.FakeXHR();
  backNativeXhr.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/store-account/page');
  backNativeXhr.responseText = JSON.stringify({ code: '10000', bizData: initialTableData });
  backNativeXhr.send(JSON.stringify({ accountType: 1, storeName: '第一页', pageNo: 1, pageSize: 20 }));
  backNativeXhr.fire('load');
  await env.flushAsync();

  assert.equal(badge.textContent, '', '切回原生选项应隐藏检索计数角标');
  assert.equal(dispatched.length, 1, '切回原生选项后不该再以过滤态覆写原生列表');
});

test('店铺账号管理：watchRoute 轮询不重复激活，首屏早请求捕获，AntD 下拉切回原生还原表格', async () => {
  const doc = createRichDom();
  const { antdSelect, input } = makeStoreCompactForm(doc, { withAntdSelect: true });
  const tbl = buildPlanTableInDoc(doc, {
    headers: ['店铺名称', '平台', '操作'],
    rows: [{ key: '1900000000000000301', cells: ['早请求店铺', '拼多多', '编辑'] }],
  });

  const initialTableData = {
    current: 1,
    size: 20,
    total: 1,
    pages: 1,
    records: [
      { id: '1900000000000000301', storeName: '早请求店铺', bizStoreId: 'EARLY_1', enterpriseId: 'ENT_1' },
    ],
  };
  const dispatched = [];
  const stateHook = {
    memoizedState: initialTableData,
    next: null,
    queue: {
      dispatch(next) {
        dispatched.push(next);
        stateHook.memoizedState = next;
        szFiber.memoizedProps.tableData = next;
      },
    },
  };
  const ownerFiber = { memoizedState: stateHook, return: null };
  const szFiber = {
    memoizedProps: { tableData: initialTableData, onPageChange() {} },
    return: ownerFiber,
  };
  tbl.wrapper.__reactFiber$test = { return: szFiber };
  antdSelect.__reactFiber$test = { memoizedProps: { value: 'storeName' } };

  const env = createEnv({
    pathname: STORE_ROUTE,
    customDocument: doc,
    onFetch(url, body) {
      if (!url.includes('/store-account/page')) return null;
      assert.equal(body.accountType, 2, '应保留首屏 500ms 前捕获到的 accountType');
      return {
        code: '10000',
        bizData: {
          current: 1,
          size: 500,
          total: 2,
          pages: 1,
          records: [
            { id: '1900000000000000301', storeName: '早请求店铺', bizStoreId: 'EARLY_1', enterpriseId: 'ENT_1' },
            { id: '1900000000000000302', storeName: '二号店铺', bizStoreId: 'TARGET_2', enterpriseId: 'ENT_2' },
          ],
        },
      };
    },
  });

  // 1) 仅 run() 尚未 flush（模拟首屏 500ms 内 start() 还没跑时列表请求先到达）
  env.run();
  const earlyXhr = new env.FakeXHR();
  earlyXhr.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/store-account/page');
  earlyXhr.responseText = JSON.stringify({ code: '10000', bizData: initialTableData });
  earlyXhr.send(JSON.stringify({ accountType: 2, pageNo: 1, pageSize: 20 }));
  earlyXhr.fire('load');

  await env.flushAsync();
  dispatched.length = 0;

  // 2) watchRoute 周期轮询多次，不得重复打印激活/扩展日志
  const setupLogBefore = countLogs(env.logs, '已扩展原生搜索下拉');
  env.runIntervals();
  env.runIntervals();
  env.runIntervals();
  await env.flushAsync();
  assert.equal(countLogs(env.logs, '已扩展原生搜索下拉'), setupLogBefore, 'watchRoute 轮询不得重复触发 setup');

  // 3) AntD Select 切到「店铺ID」输入检索，再通过 AntD 下拉选项切回「店铺名称」
  antdSelect.__reactFiber$test.memoizedProps.value = 'bizStoreId';
  input.value = 'TARGET_2';
  input.dispatchEvent({ type: 'input', target: input });
  await env.flushAsync();
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].records[0].bizStoreId, 'TARGET_2');

  const dropdown = doc.createElement('div');
  dropdown.className = 'ant-select-dropdown';
  const opt = doc.createElement('div');
  opt.className = 'ant-select-item-option';
  opt.textContent = '店铺名称';
  dropdown.appendChild(opt);
  doc.body.appendChild(dropdown);

  antdSelect.__reactFiber$test.memoizedProps.value = 'storeName';
  doc.dispatchDocEvent({ type: 'click', target: opt });
  await env.flushAsync();

  const badge = doc.querySelector('.qsb-store-count-badge');
  assert.equal(badge.textContent, '', 'AntD 下拉切回原生后应清空角标');
  assert.equal(dispatched.length, 2, '切回原生选项应把 lastNativeStoreBizData 还原给 SzTable');
  assert.deepEqual(JSON.parse(JSON.stringify(dispatched[1])), initialTableData);
});

test('任务执行页：离开路由后到达的 /job/record/new 响应不再启动后台预加载', async () => {
  const env = createEnv({ pathname: TARGET, withForm: true });
  env.boot();

  const xhr = new env.FakeXHR();
  xhr.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/job/record/new');
  xhr.responseText = JSON.stringify({
    code: '10000',
    bizData: { records: [{ jobUuid: '1900000000000000901', rpaStatus: 3, lastStartTime: '2026-11-16 10:00:00', lastEndTime: '2026-11-16 10:01:00' }] },
  });
  xhr.send(JSON.stringify({ dateTime: '2026-11-16' }));

  env.push('/mallQuan/other');
  xhr.fire('load');
  await env.flushAsync();

  assert.equal(env.fetchCalls.length, 0, '离开目标页后不应再发起 L2/L3/L4 预加载');
});

test('店铺账号管理：翻页响应先于 React commit 触发 syncStoreColumns 时，storeObserver 不得被吞导致新行错位', async () => {
  const doc = createRichDom();
  makeStoreCompactForm(doc);
  const tbl = buildPlanTableInDoc(doc, {
    headers: ['店铺名称', '平台类型', '操作'],
    rows: [
      { key: '1900000000000000401', cells: ['第一页店铺', '京东', '查看'] },
    ],
  });

  const env = createEnv({ pathname: STORE_ROUTE, customDocument: doc });
  env.boot();
  await env.flushAsync();

  const storeObs = env.observerInstances.find(o => o.connected && o.target === doc.body);
  assert.ok(storeObs, '应已挂载店铺管理页 MutationObserver');

  // 模拟翻页：/store-account/page 返回第 2 页数据
  const xhr = new env.FakeXHR();
  xhr.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/store-account/page');
  xhr.responseText = JSON.stringify({
    code: '10000',
    bizData: {
      current: 2,
      size: 20,
      total: 40,
      pages: 2,
      records: [
        { id: '1900000000000000402', storeName: '第二页店铺', bizStoreId: 'S_PAGE2', enterpriseId: 'E_PAGE2' },
      ],
    },
  });
  xhr.send(JSON.stringify({ accountType: 1, pageNo: 2, pageSize: 20 }));
  xhr.fire('load');

  // 仅步进执行 onStoreAccountResponse 排入的第一个 setTimeout(0)（内部执行 restore + syncStoreColumns）
  // 此时如果仍依赖 setTimeout(..., 0) 解锁 isSelfModifyingDOM，锁仍为 true
  env.flush(1);

  // 紧接着在解锁 timer 之前，模拟 React Scheduler (MessageChannel) 先行 commit：替换 tbody 数据行
  const oldRow = tbl.tbody.querySelector('tr.ant-table-row');
  oldRow.remove();
  const newRow = doc.createElement('tr');
  newRow.className = 'ant-table-row ant-table-row-level-0';
  newRow.setAttribute('data-row-key', '1900000000000000402');
  for (const txt of ['第二页店铺', '抖音', '查看']) {
    const td = doc.createElement('td');
    td.className = 'ant-table-cell';
    td.textContent = txt;
    newRow.appendChild(td);
  }
  tbl.tbody.appendChild(newRow);

  // 浏览器在当前宏任务末尾微任务阶段派发 storeObserver
  storeObs.cb([{ target: tbl.tbody, addedNodes: [newRow], removedNodes: [oldRow] }]);

  // 跑完剩余定时任务（包括 60ms 防抖）
  await env.flushAsync();

  assert.equal(newRow.children.length, 5, '翻页后的新行必须补齐「店铺ID」「企业ID」两列，不得左移错位');
  assert.equal(newRow.children[1].getAttribute('data-qsb-store-col'), 'bizStoreId');
  assert.equal(newRow.children[1].textContent, 'S_PAGE2');
  assert.equal(newRow.children[2].getAttribute('data-qsb-store-col'), 'enterpriseId');
  assert.equal(newRow.children[2].textContent, 'E_PAGE2');
  assert.ok(storeObs.takeRecordsCalls > 0, '同步修改 DOM 结束时应通过 takeRecords() 排空自身记录');
});

test('机器人列：纯日常任务不发非日常搜索，已知 jobType=1 的已删日常也不重复补查', async () => {
  const doc = createRichDom();
  buildFormInDoc(doc);
  const tbl = buildPlanTableInDoc(doc, {
    headers: ['计划名称', '店铺', '取数执行', '操作'],
    rows: [
      { key: '1900000000000000101', cells: ['日常A', '店铺A', '已完成', '详情'] },
      { key: '1900000000000000102', cells: ['已删日常B', '店铺B', '已完成', '详情'] },
    ],
  });

  const env = createEnv({
    pathname: TARGET,
    customDocument: doc,
    initialLocalStorage: {
      qsb_task_exec_bot_col_v1: JSON.stringify({ visible: true, anchor: { key: 'storeName', side: 'after', label: '店铺' } })
    },
    onFetch(url, body) {
      if (!url.includes('/schedule/page')) return null;
      if (body.jobType === '1' && body.jobName === '') {
        return {
          code: '10000',
          bizData: {
            pages: '1',
            records: [{ id: '1900000000000000201', jobUuid: '1900000000000000101', jobType: 1, botName: '日常机器人01' }]
          }
        };
      }
      return { code: '10000', bizData: { pages: '1', records: [] } };
    }
  });
  env.documentBody = doc.body;
  env.boot();

  const xhr = new env.FakeXHR();
  xhr.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/job/record/new');
  xhr.responseText = JSON.stringify({
    code: '10000',
    bizData: {
      records: [
        { jobUuid: '1900000000000000101', planId: '1900000000000000201', jobName: '日常A', jobType: 1, rpaStatus: 5 },
        { jobUuid: '1900000000000000102', planId: '1900000000000000202', jobName: '已删日常B', jobType: 1, rpaStatus: 5 },
      ]
    }
  });
  xhr.send('{"dateTime":"2026-11-19"}');
  xhr.fire('load');
  await env.flushAsync();

  const scheduleCalls = env.fetchCalls.filter(c => c.url.includes('/schedule/page'));
  assert.equal(scheduleCalls.length, 1, '全部为日常任务（含已删日常）时仅查一次 jobType="1" 全量日常计划');
  assert.equal(scheduleCalls[0].body.jobType, '1');
  assert.equal(scheduleCalls[0].body.jobName, '');

  const rows = tbl.tbody.querySelectorAll('tr.ant-table-row');
  assert.equal(rows[0].children[2].textContent, '日常机器人01');
  assert.equal(rows[1].children[2].textContent, '-');
});

test('机器人列：非日常补查透传明确 jobType、顺带命中自动去重，新翻页回溯按需补查且 teardown 清缓存', async () => {
  const doc = createRichDom();
  buildFormInDoc(doc);
  const tbl = buildPlanTableInDoc(doc, {
    headers: ['计划名称', '店铺', '取数执行', '操作'],
    rows: [
      { key: '1900000000000000301', cells: ['飞龙-回溯-01', '店铺1', '已完成', '详情'] },
      { key: '1900000000000000302', cells: ['飞龙-回溯-02', '店铺2', '已完成', '详情'] },
    ],
  });

  const env = createEnv({
    pathname: TARGET,
    customDocument: doc,
    initialLocalStorage: {
      qsb_task_exec_bot_col_v1: JSON.stringify({ visible: true, anchor: { key: 'storeName', side: 'after', label: '店铺' } })
    },
    onFetch(url, body) {
      if (!url.includes('/schedule/page')) return null;
      if (body.jobType === '1' && body.jobName === '') {
        return { code: '10000', bizData: { pages: '1', records: [] } };
      }
      if (body.jobName === '飞龙-回溯-01') {
        // 模拟服务端模糊搜索顺带返回两条回溯任务，第二条应跳过重复查询
        return {
          code: '10000',
          bizData: {
            pages: '1',
            records: [
              { id: '1900000000000000401', jobUuid: '1900000000000000301', jobType: 2, botName: '回溯BotA' },
              { id: '1900000000000000402', jobUuid: '1900000000000000302', jobType: 2, botName: '回溯BotB' },
            ]
          }
        };
      }
      if (body.jobName === '实时采集-03') {
        return {
          code: '10000',
          bizData: {
            pages: '1',
            records: [
              { id: '1900000000000000403', jobUuid: '1900000000000000303', jobType: 3, botName: '实时BotC' },
            ]
          }
        };
      }
      return { code: '10000', bizData: { pages: '1', records: [] } };
    }
  });
  env.documentBody = doc.body;
  env.boot();

  const xhr1 = new env.FakeXHR();
  xhr1.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/job/record/new');
  xhr1.responseText = JSON.stringify({
    code: '10000',
    bizData: {
      records: [
        { jobUuid: '1900000000000000301', planId: '1900000000000000401', jobName: '飞龙-回溯-01', jobType: 2, rpaStatus: 5 },
        { jobUuid: '1900000000000000302', planId: '1900000000000000402', jobName: '飞龙-回溯-02', jobType: 2, rpaStatus: 5 },
      ]
    }
  });
  xhr1.send('{"dateTime":"2026-11-19"}');
  xhr1.fire('load');
  await env.flushAsync();

  let scheduleCalls = env.fetchCalls.filter(c => c.url.includes('/schedule/page'));
  assert.equal(scheduleCalls.length, 2, '1 次日常计划 + 1 次按词查回溯（第 2 条已被顺带命中应跳过）');
  assert.equal(scheduleCalls[0].body.jobType, '1');
  assert.equal(scheduleCalls[1].body.jobType, '2', '明确 jobType=2 时应透传 jobType="2"');
  assert.equal(scheduleCalls[1].body.jobName, '飞龙-回溯-01');

  let rows = tbl.tbody.querySelectorAll('tr.ant-table-row');
  assert.equal(rows[0].children[2].textContent, '回溯BotA');
  assert.equal(rows[1].children[2].textContent, '回溯BotB');

  // 翻页出现新的实时任务（通过 DOM 名称兜底 + jobType=3）：仅补查新任务，不重查日常计划
  const row3 = doc.createElement('tr');
  row3.className = 'ant-table-row ant-table-row-level-0';
  row3.setAttribute('data-row-key', '1900000000000000303');
  for (const text of ['实时采集-03', '店铺3', '已完成', '详情']) {
    const td = doc.createElement('td');
    td.className = 'ant-table-cell';
    td.textContent = text;
    row3.appendChild(td);
  }
  tbl.tbody.appendChild(row3);

  const xhr2 = new env.FakeXHR();
  xhr2.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/job/record/new');
  xhr2.responseText = JSON.stringify({
    code: '10000',
    bizData: {
      records: [
        { jobUuid: '1900000000000000303', jobType: 3, rpaStatus: 5 },
      ]
    }
  });
  xhr2.send('{"dateTime":"2026-11-19","pageNo":2}');
  xhr2.fire('load');
  await env.flushAsync();

  scheduleCalls = env.fetchCalls.filter(c => c.url.includes('/schedule/page'));
  assert.equal(scheduleCalls.length, 3, '新翻页的非日常行应只额外发 1 次带词搜索');
  assert.equal(scheduleCalls[2].body.jobType, '3');
  assert.equal(scheduleCalls[2].body.jobName, '实时采集-03', '接口未带 jobName 时应从表格计划名称列兜底提取');
  assert.equal(row3.children[2].textContent, '实时BotC');

  // 离开页面 teardown 清空缓存，再回来会重新从日常计划起查
  env.push('/mallQuan/other');
  await env.flushAsync();
  env.push(TARGET);
  await env.flushAsync();

  scheduleCalls = env.fetchCalls.filter(c => c.url.includes('/schedule/page'));
  assert.equal(scheduleCalls.length, 6, '重进页面后应重新拉取日常并按需补查未命中非日常（顺带命中仍跳过重复项）');
  assert.equal(scheduleCalls[3].body.jobType, '1');
  assert.equal(scheduleCalls[4].body.jobName, '飞龙-回溯-01');
  assert.equal(scheduleCalls[5].body.jobName, '实时采集-03');
});

// ═══════════════════════════════════════════════════════════════
// 计划管理页：下载拦截 + 在用连接器导出（含自定义字段与快速导出）
// ═══════════════════════════════════════════════════════════════
function unzipStoreFiles(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const files = {};
  let off = 0;
  while (off + 30 <= bytes.length && view.getUint32(off, true) === 0x04034b50) {
    const nameLen = view.getUint16(off + 26, true);
    const extraLen = view.getUint16(off + 28, true);
    const size = view.getUint32(off + 22, true);
    const nameStart = off + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = decoder.decode(bytes.subarray(nameStart, nameStart + nameLen));
    files[name] = decoder.decode(bytes.subarray(dataStart, dataStart + size));
    off = dataStart + size;
  }
  return files;
}

function makeTaskManagementDom({ activeTabText = '日常计划', rows = [] } = {}) {
  const doc = createRichDom();
  doc.title = '测试租户标题';

  const tabsWrap = doc.createElement('div');
  tabsWrap.className = 'ant-tabs-nav-list';
  for (const label of ['日常计划', '实时计划', '回溯计划']) {
    const tab = doc.createElement('div');
    tab.className = 'ant-tabs-tab' + (label === activeTabText ? ' ant-tabs-tab-active' : '');
    tab.textContent = label;
    tabsWrap.appendChild(tab);
  }
  doc.body.appendChild(tabsWrap);

  const downloadBtn = doc.createElement('button');
  downloadBtn.className = 'ant-btn ant-btn-default';
  const dlSpan = doc.createElement('span');
  dlSpan.textContent = '下载';
  downloadBtn.appendChild(dlSpan);
  doc.body.appendChild(downloadBtn);

  const tbody = doc.createElement('tbody');
  tbody.className = 'ant-table-tbody';
  for (const r of rows) {
    const tr = doc.createElement('tr');
    tr.className = 'ant-table-row' + (r.checked ? ' ant-table-row-selected' : '');
    tr.setAttribute('data-row-key', r.id);
    const cb = doc.createElement('input');
    cb.type = 'checkbox';
    cb.checked = Boolean(r.checked);
    tr.appendChild(cb);
    tbody.appendChild(tr);
  }
  const table = doc.createElement('div');
  table.className = 'ant-table';
  table.appendChild(tbody);
  doc.body.appendChild(table);

  return { doc, downloadBtn };
}

test('计划管理：点击下载弹出询问框，「普通导出计划」一次性放行原点击，离开清理弹窗与监听', () => {
  const { doc, downloadBtn } = makeTaskManagementDom();
  let nativeClicks = 0;
  downloadBtn.addEventListener('click', () => { nativeClicks++; });

  const env = createEnv({ pathname: '/mallQuan/taskManagement', customDocument: doc });
  env.boot();

  assert.equal(countLogs(env.logs, 'taskManagement 目标页面已激活'), 1);

  // 1. 首次点击「下载」被拦截并弹窗，原生处理器不应触发
  downloadBtn.click();
  assert.equal(nativeClicks, 0, '弹窗出现时应拦截原网页下载');
  const mask = doc.querySelector('.qsb-tm-mask');
  assert.ok(mask, '应弹出询问框');

  // 2. 点击「普通导出计划」后关闭弹窗并放行一次原生点击
  const nativeBtn = Array.from(mask.querySelectorAll('button')).find(b => b.textContent === '普通导出计划');
  assert.ok(nativeBtn);
  nativeBtn.click();
  assert.equal(doc.querySelector('.qsb-tm-mask'), null, '普通导出后应关闭询问框');
  assert.equal(nativeClicks, 1, '应一次性放行原生下载');

  // 3. 再次点击「下载」应重新拦截并弹窗
  downloadBtn.click();
  assert.equal(nativeClicks, 1, '再次点击应继续被拦截');
  assert.ok(doc.querySelector('.qsb-tm-mask'));

  // 4. 离开路由 teardown 应销毁弹窗并解除监听
  env.push('/mallQuan/other');
  assert.equal(doc.querySelector('.qsb-tm-mask'), null, '离开页面应移除弹窗');
  downloadBtn.click();
  assert.equal(nativeClicks, 2, 'teardown 后不应再拦截');
});

test('计划管理：在用连接器导出完整 Excel（表名切换回退、connector/info 兜底、19位ID保真与闲置 Sheet）', async () => {
  const { doc, downloadBtn } = makeTaskManagementDom({ activeTabText: '日常计划' });
  const env = createEnv({
    pathname: '/mallQuan/taskManagement',
    customDocument: doc,
    onFetch: (url, body) => {
      if (url.includes('/get-user-info')) {
        return { code: '10000', bizData: { tenantName: '浙江飞龙制冷/科技', useConnCount: 56, authConnCount: 122 } };
      }
      if (url.includes('/sys/dict')) {
        return {
          code: '10000',
          bizData: [{
            key: 'tx', value: '淘系',
            subList: [{ key: 'sycm_new', value: '生意参谋(新版)' }]
          }]
        };
      }
      if (url.includes('/schedule/page')) {
        return {
          code: '10000',
          bizData: {
            pages: '1', total: '2',
            records: [
              { id: '2100000000000000001', jobName: '计划A-日', planStatus: true, botName: 'bot1,bot2', storeName: '店A, 含,逗号店铺', dataCycle: 1 },
              { id: '2100000000000000002', jobName: '计划B-周', planStatus: true, botName: 'bot2', storeName: '店A', dataCycle: 2 },
            ]
          }
        };
      }
      if (url.includes('/job/detail')) {
        if (body.id === '2100000000000000001') {
          return {
            code: '10000',
            bizData: {
              id: '2100000000000000001',
              jobName: '计划A-日',
              channel: 'tx',
              platform: 'sycm_new',
              dataTimeType: 1,
              storeIdList: [{ id: '3100000000000000001' }, { id: '3100000000000000002' }],
              connectorList: [
                {
                  connectorId: '4100000000000000001',
                  connectorCode: 'txsycm001',
                  connectorName: '生意参谋-商品排行',
                  showCustomParamList: [{ paramTypeName: '生意参谋-商品排行', showMap: { 推移天数: '1' } }]
                },
                {
                  connectorId: '4100000000000000002',
                  connectorCode: 'pdd002',
                  connectorName: '拼多多-兜底连接器',
                  showCustomParamList: []
                }
              ]
            }
          };
        }
        return {
          code: '10000',
          bizData: {
            id: '2100000000000000002',
            jobName: '计划B-周',
            channel: 'tx',
            platform: 'sycm_new',
            dataTimeType: 2,
            storeIdList: [{ id: '3100000000000000001' }],
            connectorList: [
              {
                connectorId: '4100000000000000001',
                connectorCode: 'txsycm001',
                connectorName: '生意参谋-商品排行',
                showCustomParamList: [{ paramTypeName: '生意参谋-商品排行', showMap: { 推移天数: '7' } }]
              },
              {
                connectorId: '4100000000000000003',
                connectorCode: 'jdjzt3239',
                connectorName: '京准通-登录(子账号)',
                showCustomParamList: []
              }
            ]
          }
        };
      }
      if (url.includes('/store-account/page')) {
        return {
          code: '10000',
          bizData: {
            pages: '1', total: '2',
            records: [
              { id: '3100000000000000001', storeName: '店A' },
              { id: '3100000000000000002', storeName: '含,逗号店铺' }
            ]
          }
        };
      }
      if (url.includes('/file_mapper/list')) {
        return {
          code: '10000',
          bizData: {
            pages: '1', total: '2',
            records: [
              {
                id: '4100000000000000001',
                connectorName: '生意参谋-商品排行',
                channel: 'tx',
                platform: 'sycm_new',
                subResultList: [
                  { tableNameCn: '商品排行日表', tableNameEn: 'sycm_item_d', fileMapperSwitch: 1 },
                  { tableNameCn: '商品排行周表', tableNameEn: 'sycm_item_w', fileMapperSwitch: 1 },
                  { tableNameCn: '商品排行月表', tableNameEn: 'sycm_item_m', fileMapperSwitch: 0 }
                ]
              },
              {
                id: '4100000000000000099',
                connectorName: '闲置连接器Z',
                channel: 'tx',
                platform: 'sycm_new',
                subResultList: [
                  { tableNameCn: '闲置表_全停用兜底', tableNameEn: 'idle_tbl_fallback', fileMapperSwitch: 0 }
                ]
              },
              {
                id: '4100000000000000098',
                connectorName: '闲置登录连接器L',
                channel: 'tx',
                platform: 'sycm_new',
                subResultList: []
              }
            ]
          }
        };
      }
      if (url.includes('/connector/info')) {
        if (body.id === '4100000000000000003') {
          return {
            code: '10000',
            bizData: {
              id: '4100000000000000003',
              connectorModule: '登录',
              tagList: [{ id: '2046146438248808449', tagName: '平台登录' }],
              reportName: '-',
              reportTableName: '-'
            }
          };
        }
        return {
          code: '10000',
          bizData: {
            id: '4100000000000000002',
            reportName: '兜底中文表A;兜底中文表B',
            reportTableName: 'fallback_en_a;fallback_en_b'
          }
        };
      }
      if (url.includes('/exeOrder/record/new')) {
        // 模拟 2 页全历史运行记录，包含不同状态(1/2/3/5)，且含不在计划里的历史记录
        if (body.pageNo === 1) {
          return {
            code: '10000',
            bizData: {
              pages: '2',
              total: '5',
              records: [
                { planId: '2100000000000000001', rpaStatus: 5 },
                { planId: '2100000000000000001', rpaStatus: 3 },
                { planId: '2100000000000000002', rpaStatus: 2 }
              ]
            }
          };
        }
        return {
          code: '10000',
          bizData: {
            pages: '2',
            total: '5',
            records: [
              { planId: '2100000000000000001', rpaStatus: 1 },
              { planId: '9999999999999999999', rpaStatus: 5 }
            ]
          }
        };
      }
      return null;
    }
  });
  env.boot();
  env.push('/mallQuan/taskManagement?code=menu_abc_123');

  downloadBtn.click();
  const mask = doc.querySelector('.qsb-tm-mask');
  const exportBtn = Array.from(mask.querySelectorAll('button')).find(b => b.textContent === '在用连接器导出');
  exportBtn.click();
  await env.flushAsync();

  assert.equal(doc.downloads.length, 1, '应触发 1 次 xlsx 下载');
  const dl = doc.downloads[0];
  assert.match(dl.download, /^浙江飞龙制冷_科技_\d{8}_在用连接器导出\.xlsx$/, '文件名应为 租户名_YYYYMMDD_在用连接器导出.xlsx');

  const blob = env.blobRegistry.get(dl.href);
  assert.ok(blob && ArrayBuffer.isView(blob.parts[0]));
  const zipFiles = unzipStoreFiles(blob.parts[0]);
  const sheet1 = zipFiles['xl/worksheets/sheet1.xml'];
  const sheet2 = zipFiles['xl/worksheets/sheet2.xml'];
  assert.ok(sheet1 && sheet2, '应包含主表与概览闲置 Sheet');

  // 校验 19 位雪花 ID 以 inlineStr 文本保真写入，以及表名/计划/店铺口径
  assert.ok(sheet1.includes('<is><t xml:space="preserve">4100000000000000001</t></is>'), '19位连接器ID必须保持字符串');
  assert.ok(sheet1.includes('生意参谋-商品排行'));
  assert.ok(sheet1.includes('计划A-日, 计划B-周'), '关联计划应以英文逗号+空格拼接');
  assert.ok(sheet1.includes('店A, 含,逗号店铺'), '按ID反查去重店铺名不应被拆碎');
  assert.ok(sheet1.includes('商品排行日表\n商品排行周表'), '仅取启用表且一行一个');
  assert.ok(!sheet1.includes('商品排行月表'), '有启用表时不应包含停用表');
  assert.ok(sheet1.includes('兜底中文表A\n兜底中文表B'), '不在 file_mapper 的连接器应通过 connector/info 兜底');

  // 校验累计运行次数（不管状态：计划1=3次, 计划2=1次；同平台按名称排序：京准通-登录(1次) -> 拼多多-兜底(3次) -> 生意参谋(4次)）
  assert.ok(sheet1.includes('<autoFilter ref="A1:P4"/>'), 'autoFilter 应覆盖表头及全部数据行');
  assert.ok(sheet1.includes('累计运行次数'));
  assert.ok(sheet1.includes('<c r="F2" s="5"><v>1</v></c>'), '京准通-登录(子账号)累计运行应为1次');
  assert.ok(sheet1.includes('<c r="F3" s="5"><v>3</v></c>'), '拼多多-兜底连接器累计运行应为3次');
  assert.ok(sheet1.includes('<c r="F4" s="5"><v>4</v></c>'), '生意参谋-商品排行累计运行应为3+1=4次');

  // 校验第 2 Sheet 包含授权用量、全历史运行总次数、排除登录连接器的计费统计与闲置连接器
  assert.ok(sheet2.includes('56 / 122'));
  assert.ok(sheet2.includes('关联计划累计运行总次数（全历史）</t></is></c><c r="B8" s="5"><v>4</v>'), '关联计划去重总运行次数应为 3+1=4');
  assert.ok(sheet2.includes('在用连接器数（计入额度，不含登录）</t></is></c><c r="B9" s="5"><v>2</v>'), '计入额度在用连接器应排除登录连接器');
  assert.ok(sheet2.includes('赠送登录连接器数（不计额度）</t></is></c><c r="B10" s="5"><v>1</v>'), '赠送登录连接器应单独计数');
  assert.ok(sheet2.includes('在用连接器合计（含登录）</t></is></c><c r="B11" s="5"><v>3</v>'));
  assert.ok(sheet2.includes('闲置连接器Z'));
  assert.ok(sheet2.includes('闲置登录连接器L'), '未使用的登录连接器也应列入闲置清单');
  assert.ok(sheet2.includes('idle_tbl_fallback'), '闲置连接器全停用时应兜底展示其表');
});

test('计划管理：「仅次数」预设跳过店铺及表接口且仅勾选小范围时按任务名查累计运行次数，取消勾选则跳过运行记录接口', async () => {
  const { doc, downloadBtn } = makeTaskManagementDom({
    activeTabText: '日常计划',
    rows: [{ id: '2100000000000000001', checked: true }]
  });
  const env = createEnv({
    pathname: '/mallQuan/taskManagement',
    customDocument: doc,
    onFetch: (url, body) => {
      if (url.includes('/get-user-info')) return { code: '10000', bizData: { tenantName: '测试租户' } };
      if (url.includes('/sys/dict')) return { code: '10000', bizData: [] };
      if (url.includes('/schedule/page')) {
        return {
          code: '10000',
          bizData: {
            pages: '1', total: '1',
            records: [{ id: '2100000000000000001', jobName: '勾选计划1', planStatus: false }]
          }
        };
      }
      if (url.includes('/job/detail')) {
        return {
          code: '10000',
          bizData: {
            id: '2100000000000000001',
            jobName: '勾选计划1',
            channel: '拼多多',
            platform: '拼多多商家后台',
            storeIdList: [{ id: '3100000000000000001' }, { id: '3100000000000000002' }],
            connectorList: [{ connectorId: '4100000000000000005', connectorCode: 'pdd5', connectorName: '拼多多-快速测试' }]
          }
        };
      }
      if (url.includes('/exeOrder/record/new')) {
        return {
          code: '10000',
          bizData: {
            pages: '1', total: '2',
            records: [
              { planId: '2100000000000000001', rpaStatus: 5 },
              { planId: '2100000000000000001', rpaStatus: 3 },
              { planId: 'other-plan', rpaStatus: 5 }
            ]
          }
        };
      }
      return null;
    }
  });
  env.boot();

  downloadBtn.click();
  const mask = doc.querySelector('.qsb-tm-mask');
  assert.equal(
    Array.from(mask.querySelectorAll('button')).find(b => b.textContent.includes('快速导出使用次数')),
    undefined,
    '不应再渲染旧的「快速导出使用次数」按钮'
  );

  // 勾选「仅当前列表已勾选计划」，并切换到「仅次数」预设
  const checkLabels = Array.from(mask.querySelectorAll('.qsb-tm-check'));
  const selectedCb = checkLabels.find(l => l.textContent.includes('仅当前列表已勾选计划')).querySelector('input');
  assert.equal(selectedCb.disabled, false);
  selectedCb.checked = true;

  const countsPresetBtn = Array.from(mask.querySelectorAll('button')).find(b => b.textContent === '仅次数');
  countsPresetBtn.click();

  const exportBtn = Array.from(mask.querySelectorAll('button')).find(b => b.textContent === '在用连接器导出');
  exportBtn.click();
  await env.flushAsync();

  assert.equal(doc.downloads.length, 1);
  assert.equal(env.fetchCalls.filter(c => c.url.includes('/store-account/page')).length, 0, '仅次数预设应跳过 store-account/page');
  assert.equal(env.fetchCalls.filter(c => c.url.includes('/file_mapper/list')).length, 0, '仅次数预设应跳过 file_mapper/list');
  assert.equal(env.fetchCalls.filter(c => c.url.includes('/connector/info')).length, 0, '仅次数预设应跳过 connector/info');
  const exeCalls = env.fetchCalls.filter(c => c.url.includes('/exeOrder/record/new'));
  assert.equal(exeCalls.length, 1, '小范围勾选应按 jobName 查询运行记录');
  assert.equal(exeCalls[0].body.jobName, '勾选计划1');
  assert.equal(exeCalls[0].body.dateQuery, '0');

  const blob = env.blobRegistry.get(doc.downloads[0].href);
  const zipFiles = unzipStoreFiles(blob.parts[0]);
  assert.ok(zipFiles['xl/worksheets/sheet1.xml'].includes('拼多多-快速测试'));
  assert.ok(zipFiles['xl/worksheets/sheet1.xml'].includes('<c r="E2" s="5"><v>2</v></c>'), '累计运行次数应为2次');
  assert.equal(zipFiles['xl/worksheets/sheet2.xml'], undefined, '仅次数预设不生成概览 Sheet');

  // 取消勾选「累计运行次数」后导出，应跳过 exeOrder/record/new
  const runCountCb = checkLabels.find(l => l.textContent === '累计运行次数').querySelector('input');
  runCountCb.checked = false;
  runCountCb.dispatchEvent({ type: 'change' });
  exportBtn.click();
  await env.flushAsync();
  assert.equal(env.fetchCalls.filter(c => c.url.includes('/exeOrder/record/new')).length, 1, '取消勾选累计运行次数应跳过运行记录接口');
});

test('计划管理：计划数>5时并发全量分页拉取 exeOrder/record/new（dateQuery=0）统计累计运行次数', async () => {
  const { doc, downloadBtn } = makeTaskManagementDom();
  const planList = Array.from({ length: 6 }, (_, i) => ({
    id: `210000000000000010${i}`,
    jobName: `批量计划_${i}`,
    planStatus: true
  }));
  const env = createEnv({
    pathname: '/mallQuan/taskManagement',
    customDocument: doc,
    onFetch: (url, body) => {
      if (url.includes('/get-user-info')) return { code: '10000', bizData: { tenantName: '测试租户' } };
      if (url.includes('/sys/dict')) return { code: '10000', bizData: [] };
      if (url.includes('/schedule/page')) {
        return { code: '10000', bizData: { pages: '1', total: '6', records: planList } };
      }
      if (url.includes('/job/detail')) {
        return {
          code: '10000',
          bizData: {
            id: body.id,
            jobName: `批量计划_${body.id.slice(-1)}`,
            connectorList: [{ connectorId: '4100000000000000100', connectorName: '共享连接器M' }]
          }
        };
      }
      if (url.includes('/exeOrder/record/new')) {
        if (body.pageNo === 1) {
          return {
            code: '10000',
            bizData: {
              pages: '2', total: '4',
              records: [
                { planId: '2100000000000000100', rpaStatus: 5 },
                { planId: '2100000000000000101', rpaStatus: 3 }
              ]
            }
          };
        }
        return {
          code: '10000',
          bizData: {
            pages: '2', total: '4',
            records: [
              { planId: '2100000000000000102', rpaStatus: 2 },
              { planId: 'deleted-plan', rpaStatus: 5 }
            ]
          }
        };
      }
      return null;
    }
  });
  env.boot();

  downloadBtn.click();
  const mask = doc.querySelector('.qsb-tm-mask');
  const countsPresetBtn = Array.from(mask.querySelectorAll('button')).find(b => b.textContent === '仅次数');
  countsPresetBtn.click();
  const exportBtn = Array.from(mask.querySelectorAll('button')).find(b => b.textContent === '在用连接器导出');
  exportBtn.click();
  await env.flushAsync();

  const exeCalls = env.fetchCalls.filter(c => c.url.includes('/exeOrder/record/new'));
  assert.equal(exeCalls.length, 2, '应全量拉取2页 exeOrder/record/new');
  assert.equal(exeCalls[0].body.dateQuery, '0');
  assert.equal(exeCalls[0].body.jobName, undefined);

  const blob = env.blobRegistry.get(doc.downloads[0].href);
  const zipFiles = unzipStoreFiles(blob.parts[0]);
  assert.ok(zipFiles['xl/worksheets/sheet1.xml'].includes('<c r="E2" s="5"><v>3</v></c>'), '共享连接器累计运行次数应为3次（含状态5/3/2，不含已删计划）');
});

test('计划管理：支持字段设置持久化、自定义列裁剪与中途取消导出', async () => {
  const { doc, downloadBtn } = makeTaskManagementDom();
  const env = createEnv({
    pathname: '/mallQuan/taskManagement',
    customDocument: doc,
    onFetch: url => {
      if (url.includes('/get-user-info')) return { code: '10000', bizData: { tenantName: '测试租户' } };
      if (url.includes('/sys/dict')) return { code: '10000', bizData: [] };
      if (url.includes('/schedule/page')) {
        return {
          code: '10000',
          bizData: { pages: '1', total: '1', records: [{ id: '2100000000000000010', jobName: '计划X', planStatus: true }] }
        };
      }
      if (url.includes('/job/detail')) {
        return {
          code: '10000',
          bizData: {
            id: '2100000000000000010',
            jobName: '计划X',
            connectorList: [{ connectorId: '4100000000000000010', connectorName: '连接器X' }]
          }
        };
      }
      return null;
    }
  });
  env.boot();

  downloadBtn.click();
  const mask = doc.querySelector('.qsb-tm-mask');

  // 展开设置并点击「精简」预设，验证写入 localStorage
  const settingsBtn = Array.from(mask.querySelectorAll('button')).find(b => b.textContent.includes('字段设置'));
  settingsBtn.click();
  const settingsPanel = mask.querySelector('.qsb-tm-settings');
  assert.equal(settingsPanel.style.display, 'block');

  const compactBtn = Array.from(mask.querySelectorAll('button')).find(b => b.textContent === '精简');
  compactBtn.click();
  const saved = JSON.parse(env.localStore.qsb_tm_connector_export_v2);
  assert.equal(saved.overview, false);
  assert.ok(!saved.cols.includes('botNames'), '精简预设不应包含关联机器人');

  // 点击导出后立即点击「取消导出」
  const exportBtn = Array.from(mask.querySelectorAll('button')).find(b => b.textContent === '在用连接器导出');
  exportBtn.click();
  const cancelBtn = Array.from(mask.querySelectorAll('button')).find(b => b.textContent === '取消导出');
  assert.ok(cancelBtn, '运行中应显示取消导出按钮');
  cancelBtn.click();
  await env.flushAsync();

  assert.equal(doc.downloads.length, 0, '取消后不应触发文件下载');
  assert.ok(countLogs(env.logs, '已取消') >= 1, '取消后应在 console 记录核心日志');
});

test('计划管理：小范围勾选未命中列表时应复用 job/detail 真实计划名，且进度按计划计数而非误显页/历史条数', async () => {
  const { doc, downloadBtn } = makeTaskManagementDom({
    activeTabText: '日常计划',
    rows: [{ id: '2100000000000000777', checked: true }]
  });
  const env = createEnv({
    pathname: '/mallQuan/taskManagement',
    customDocument: doc,
    onFetch: (url, body) => {
      if (url.includes('/get-user-info')) return { code: 10000, bizData: { tenantName: '数字码租户' } };
      if (url.includes('/sys/dict')) return { code: 10000, bizData: [{ key: 'dy', value: '抖音', subList: [{ key: 'jlqc', value: '巨量千川' }] }] };
      if (url.includes('/schedule/page')) {
        return { code: '10000', bizData: { pages: '1', total: '0', records: [] } };
      }
      if (url.includes('/job/detail')) {
        return {
          code: '10000',
          bizData: {
            id: body.id,
            jobName: '真实明细计划名',
            channel: 'dy',
            platform: 'jlqc',
            connectorList: [{ connectorId: '4100000000000000777', connectorName: '抖音-千川' }]
          }
        };
      }
      if (url.includes('/exeOrder/record/new')) {
        if (body.jobName !== '真实明细计划名') {
          return { code: '10000', bizData: { pages: '1', total: '0', records: [] } };
        }
        return {
          code: '10000',
          bizData: {
            pages: '1', total: '2',
            records: [
              { exeOrderUuid: 'ord-1', planId: '2100000000000000777', rpaStatus: 5 },
              { exeOrderUuid: 'ord-2', planId: '2100000000000000777', rpaStatus: 3 },
              { exeOrderUuid: 'ord-2', planId: '2100000000000000777', rpaStatus: 3 }
            ]
          }
        };
      }
      return null;
    }
  });
  env.boot();

  downloadBtn.click();
  const mask = doc.querySelector('.qsb-tm-mask');
  const stageSnapshots = [];
  const subSnapshots = [];
  const stageEl = mask.querySelector('.qsb-tm-progress-head span');
  const subEl = mask.querySelector('.qsb-tm-progress-sub');
  let stageVal = stageEl.textContent;
  Object.defineProperty(stageEl, 'textContent', {
    configurable: true,
    get() { return stageVal; },
    set(v) { stageVal = String(v); stageSnapshots.push(stageVal); }
  });
  let subVal = subEl.textContent;
  Object.defineProperty(subEl, 'textContent', {
    configurable: true,
    get() { return subVal; },
    set(v) { subVal = String(v); subSnapshots.push(subVal); }
  });

  const checkLabels = Array.from(mask.querySelectorAll('.qsb-tm-check'));
  checkLabels.find(l => l.textContent.includes('仅当前列表已勾选计划')).querySelector('input').checked = true;
  Array.from(mask.querySelectorAll('button')).find(b => b.textContent === '仅次数').click();
  Array.from(mask.querySelectorAll('button')).find(b => b.textContent === '在用连接器导出').click();
  await env.flushAsync();

  const exeCalls = env.fetchCalls.filter(c => c.url.includes('/exeOrder/record/new'));
  assert.equal(exeCalls.length, 1);
  assert.equal(exeCalls[0].body.jobName, '真实明细计划名', '应使用 detail.jobName 而非占位名查询');
  assert.ok(stageSnapshots.some(s => s.includes('1/1 个计划')), '小范围进度应按计划计数');
  assert.ok(!subSnapshots.some(s => s.includes('历史总记录 1 条')), '小范围进度不应将已计数计划数误显示为历史总记录条数');

  const dl = doc.downloads[0];
  assert.match(dl.download, /^数字码租户_\d{8}_在用连接器导出\.xlsx$/, '应兼容数字 10000 业务码解析租户名');
  const zipFiles = unzipStoreFiles(env.blobRegistry.get(dl.href).parts[0]);
  assert.ok(zipFiles['xl/worksheets/sheet1.xml'].includes('抖音') && zipFiles['xl/worksheets/sheet1.xml'].includes('巨量千川'), '应兼容数字 10000 解析平台字典');
  assert.ok(zipFiles['xl/worksheets/sheet1.xml'].includes('<c r="E2" s="5"><v>2</v></c>'), '重复 exeOrderUuid 应去重为 2 次');
});

test('计划管理：全量运行记录按 exeOrderUuid 跨页去重、缺 pages 按 size 推算页数且业务错误重试并记日志', async () => {
  const { doc, downloadBtn } = makeTaskManagementDom();
  const planList = Array.from({ length: 6 }, (_, i) => ({
    id: `210000000000000020${i}`,
    jobName: `全量计划_${i}`,
    planStatus: true
  }));
  let page3Attempts = 0;
  const env = createEnv({
    pathname: '/mallQuan/taskManagement',
    customDocument: doc,
    onFetch: (url, body) => {
      if (url.includes('/get-user-info')) return { code: '10000', bizData: { tenantName: '测试租户' } };
      if (url.includes('/sys/dict')) return { code: '10000', bizData: [] };
      if (url.includes('/schedule/page')) {
        return { code: '10000', bizData: { pages: '1', total: '6', records: planList } };
      }
      if (url.includes('/job/detail')) {
        return {
          code: '10000',
          bizData: {
            id: body.id,
            jobName: `全量计划_${body.id.slice(-1)}`,
            connectorList: [{ connectorId: '4100000000000000200', connectorName: '全量去重连接器' }]
          }
        };
      }
      if (url.includes('/exeOrder/record/new')) {
        if (body.pageNo === 1) {
          // 故意不返 pages，仅返 total=5、size=2（模拟服务端截断 pageSize），应推算出 3 页
          return {
            code: '10000',
            bizData: {
              total: '5',
              size: '2',
              records: [
                { exeOrderUuid: 'u-1', planId: '2100000000000000200', rpaStatus: 5 },
                { exeOrderUuid: 'u-2', planId: '2100000000000000201', rpaStatus: 5 }
              ]
            }
          };
        }
        if (body.pageNo === 2) {
          return {
            code: '10000',
            bizData: {
              total: '5',
              size: '2',
              records: [
                { exeOrderUuid: 'u-2', planId: '2100000000000000201', rpaStatus: 5 }, // 分页漂移重复
                { exeOrderUuid: 'u-3', planId: '2100000000000000202', rpaStatus: 3 }
              ]
            }
          };
        }
        page3Attempts++;
        return { code: '20000', msg: '系统繁忙' };
      }
      return null;
    }
  });
  env.boot();

  downloadBtn.click();
  const mask = doc.querySelector('.qsb-tm-mask');
  Array.from(mask.querySelectorAll('button')).find(b => b.textContent === '仅次数').click();
  Array.from(mask.querySelectorAll('button')).find(b => b.textContent === '在用连接器导出').click();
  await env.flushAsync();

  assert.equal(page3Attempts, 2, '第 3 页非 10000 业务错误应重试 1 次共请求 2 次');
  assert.ok(countLogs(env.logs, '系统繁忙') >= 1, '失败分页告警应包含业务错误原因');
  const subText = mask.querySelector('.qsb-tm-progress-sub').textContent;
  assert.ok(subText.includes('记录页失败 1 页'), '完成提示应报告失败页数');

  const zipFiles = unzipStoreFiles(env.blobRegistry.get(doc.downloads[0].href).parts[0]);
  assert.ok(zipFiles['xl/worksheets/sheet1.xml'].includes('<c r="E2" s="5"><v>3</v></c>'), '跨页重复的 u-2 应去重，累计运行次数为 3');
});

test('计划管理：关闭重开二次导出不互相污染状态，且普通导出异常时 tmBypassNativeDownload 正确复位', async () => {
  const { doc, downloadBtn } = makeTaskManagementDom();
  let resolveFirstDetail;
  let resolveSecondDetail;
  let detailCalls = 0;
  const env = createEnv({
    pathname: '/mallQuan/taskManagement',
    customDocument: doc,
    onFetch: (url, body) => {
      if (url.includes('/get-user-info')) return { code: '10000', bizData: { tenantName: '测试租户' } };
      if (url.includes('/sys/dict')) return { code: '10000', bizData: [] };
      if (url.includes('/schedule/page')) {
        return { code: '10000', bizData: { pages: '1', total: '1', records: [{ id: '2100000000000000301', jobName: '竞态计划', planStatus: true }] } };
      }
      if (url.includes('/job/detail')) {
        detailCalls++;
        if (detailCalls === 1) {
          return new Promise(resolve => { resolveFirstDetail = resolve; });
        }
        return new Promise(resolve => {
          resolveSecondDetail = () => resolve({
            code: '10000',
            bizData: {
              id: body.id,
              jobName: '竞态计划',
              connectorList: [{ connectorId: '4100000000000000301', connectorName: '连接器R' }]
            }
          });
        });
      }
      if (url.includes('/exeOrder/record/new')) {
        return { code: '10000', bizData: { pages: '1', total: '0', records: [] } };
      }
      return null;
    }
  });
  env.boot();

  // 1. 模拟原生下载按钮脱离 DOM 时点击「普通导出计划」，验证 bypass 标志不残留
  downloadBtn.click();
  const mask0 = doc.querySelector('.qsb-tm-mask');
  const origClick = downloadBtn.click.bind(downloadBtn);
  downloadBtn.click = () => {}; // 模拟按钮禁用/脱树不触发捕获
  Array.from(mask0.querySelectorAll('button')).find(b => b.textContent === '普通导出计划').click();
  downloadBtn.click = origClick;
  downloadBtn.click();
  assert.ok(doc.querySelector('.qsb-tm-mask'), 'bypass 标志复位后再次点击下载应仍弹出询问框');

  // 2. 启动第 1 次导出，未结束时直接点 × 关闭弹窗，再立刻重开启动第 2 次导出
  const mask1 = doc.querySelector('.qsb-tm-mask');
  Array.from(mask1.querySelectorAll('button')).find(b => b.textContent === '仅次数').click();
  Array.from(mask1.querySelectorAll('button')).find(b => b.textContent === '在用连接器导出').click();
  await env.flushAsync();
  mask1.querySelector('.qsb-tm-close').click();

  downloadBtn.click();
  const mask2 = doc.querySelector('.qsb-tm-mask');
  const exportBtn2 = Array.from(mask2.querySelectorAll('button')).find(b => b.textContent === '在用连接器导出');
  exportBtn2.click();
  await env.flushAsync();

  // 让第 1 次导出的挂起 Promise 返回（触发旧导出 finally），验证第 2 次导出仍处于运行态且可取消
  resolveFirstDetail({ code: '10000', bizData: null });
  await env.flushAsync();
  assert.equal(exportBtn2.disabled, true, '旧导出 finally 不应把新导出的按钮提前恢复可点击');
  const cancelBtn2 = Array.from(mask2.querySelectorAll('button')).find(b => b.textContent === '取消导出');
  assert.ok(cancelBtn2, '旧导出 finally 不应清除新导出的取消导出状态');

  // 放行第 2 次导出完成
  resolveSecondDetail();
  await env.flushAsync();
  assert.equal(doc.downloads.length, 1, '第 2 次导出应正常完成下载');
});

// ═══ 一键提工单向导测试设施：支持 attachShadow / data-a 委托事件 / innerHTML 物化 ═══
function createWizardNodeFactory() {
  let root = null;
  const setRoot = r => { root = r; };

  function matchesSimple(el, seg) {
    if (!el || !el.tagName) return false;
    let s = seg;
    const checked = s.endsWith(':checked');
    if (checked) s = s.slice(0, -8);
    if (checked && !el.checked) return false;
    let tag = '*';
    if (!/^[.#\[]/.test(s)) {
      const dot = s.search(/[.#\[]/);
      if (dot < 0) { tag = s; s = ''; }
      else { tag = s.slice(0, dot); s = s.slice(dot); }
    }
    if (tag !== '*' && el.tagName !== tag.toUpperCase()) return false;
    if (!s) return true;
    if (s.startsWith('[')) {
      const m = s.match(/^\[([^\]=~^$|*]+)(?:="([^"]*)")?\]$/);
      if (!m) return false;
      const got = el.getAttribute?.(m[1]);
      return m[2] === undefined ? got != null : got === m[2];
    }
    if (s.startsWith('#')) return el.id === s.slice(1);
    if (s.startsWith('.')) return Boolean(el.classList?.contains(s.slice(1)));
    return false;
  }

  function makeNode(tag = 'div') {
    const attrs = {};
    const listeners = {};
    const classes = new Set();
    let shadowRoot = null;
    let _html = '';
    const node = {
      tagName: String(tag).toUpperCase(),
      style: { setProperty() { } },
      dataset: {},
      children: [],
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      hidden: false,
      files: [],
      scrollTop: 0,
      offsetParent: {},
      get className() { return Array.from(classes).join(' '); },
      set className(v) {
        classes.clear();
        String(v || '').split(/\s+/).filter(Boolean).forEach(c => classes.add(c));
      },
      classList: {
        add: (...cs) => cs.forEach(c => classes.add(c)),
        remove: (...cs) => cs.forEach(c => classes.delete(c)),
        contains: c => classes.has(c),
        toggle: (c, force) => {
          const want = force === undefined ? !classes.has(c) : Boolean(force);
          if (want) classes.add(c); else classes.delete(c);
          return want;
        }
      },
      get isConnected() {
        let cur = node;
        while (cur && cur.parentElement) cur = cur.parentElement;
        return cur === root;
      },
      setAttribute: (k, v) => { attrs[k] = String(v); },
      getAttribute: k => (k in attrs ? attrs[k] : null),
      hasAttribute: k => k in attrs,
      removeAttribute: k => { delete attrs[k]; },
      appendChild(c) { if (c) { c.parentElement = node; node.children.push(c); } return c; },
      insertBefore(c, ref) {
        if (!c) return c;
        c.parentElement = node;
        const idx = ref ? node.children.indexOf(ref) : -1;
        if (idx >= 0) node.children.splice(idx, 0, c);
        else node.children.push(c);
        return c;
      },
      insertAdjacentElement() { },
      remove() {
        const p = node.parentElement;
        if (p?.children) {
          const i = p.children.indexOf(node);
          if (i >= 0) p.children.splice(i, 1);
        }
        node.parentElement = null;
      },
      addEventListener: (t, fn) => { (listeners[t] ||= []).push(fn); },
      removeEventListener: (t, fn) => {
        if (listeners[t]) listeners[t] = listeners[t].filter(f => f !== fn);
      },
      dispatch(type, extra = {}) {
        (listeners[type] || []).forEach(fn => fn({
          target: node,
          preventDefault() { },
          stopPropagation() { },
          stopImmediatePropagation() { },
          ...extra
        }));
      },
      fire(type, targetEl, extra = {}) {
        const ev = {
          target: targetEl || node,
          preventDefault() { },
          stopPropagation() { },
          stopImmediatePropagation() { },
          ...extra
        };
        (listeners[type] || []).forEach(fn => fn(ev));
      },
      click() { node.dispatch('click'); },
      focus() { },
      select() { },
      getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }; },
      attachShadow() {
        if (!shadowRoot) {
          shadowRoot = makeNode('#shadow-root');
          shadowRoot.parentElement = node;
          node.shadowRoot = shadowRoot;
        }
        return shadowRoot;
      },
      closest(sel) {
        const parts = String(sel).split(',').map(s => s.trim()).filter(Boolean);
        let cur = node;
        while (cur) {
          if (parts.some(p => {
            const segs = p.split(/\s+/).filter(Boolean);
            let walker = cur;
            for (let i = segs.length - 1; i >= 0; i--) {
              if (!matchesSimple(walker, segs[i])) return false;
              walker = walker.parentElement;
            }
            return true;
          })) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelectorAll(sel) {
        const out = [];
        const paths = String(sel).split(',').map(s => s.trim()).filter(Boolean);
        const matchesPath = (el, path) => {
          const segs = path.split(/\s+/).filter(Boolean);
          let walker = el;
          for (let i = segs.length - 1; i >= 0; i--) {
            if (!walker || !matchesSimple(walker, segs[i])) return false;
            walker = walker.parentElement;
          }
          return true;
        };
        const walk = cur => {
          for (const ch of (cur.children || [])) {
            if (paths.some(p => matchesPath(ch, p))) out.push(ch);
            walk(ch);
          }
        };
        walk(node);
        return out;
      },
      querySelector(sel) { return node.querySelectorAll(sel)[0] || null; }
    };

    Object.defineProperty(node, 'innerHTML', {
      get: () => _html,
      set: v => {
        _html = String(v || '');
        node.children = [];
        materialize(node, _html);
      }
    });
    return node;
  }

  /* 把向导渲染出的关键 HTML 物化为可交互节点（测试只需控件级粒度） */
  function materialize(container, html) {
    const mk = makeNode;
    const el = (cls, tag = 'div') => { const n = mk(tag); n.className = cls; return n; };
    const inputById = (id, value, tag = 'input') => {
      const n = mk(tag);
      n.id = id;
      n.value = value == null ? '' : value;
      return n;
    };
    const selectedOf = id => {
      const idx = html.indexOf(`id="${id}"`);
      if (idx < 0) return null;
      const end = html.indexOf('</select>', idx);
      if (end < 0) return '';
      const m = html.slice(idx, end).match(/<option value="([^"]*)" selected/);
      return m ? m[1] : '';
    };

    /* 编辑步表单控件物化。containers 指定类型作用域/负责人盒子容器（整树渲染时传入，
       片段补丁时缺省则全部落入片段节点本身）；仅物化 html 中实际出现的标记。 */
    const materializeEditControls = (into, html, containers = {}) => {
      const scoped = containers.scoped || into;
      const asg = containers.assignee || into;
      const titleM = html.match(/id="qsbtTicketTitle"[^>]*value="([^"]*)"/);
      if (titleM) into.appendChild(inputById('qsbtTicketTitle', titleM[1]));
      const issueV = selectedOf('qsbtIssueType');
      if (issueV !== null) into.appendChild(inputById('qsbtIssueType', issueV, 'select'));
      const prioM = html.match(/id="qsbtPriority"[^>]*value="([^"]*)"/);
      if (prioM) into.appendChild(inputById('qsbtPriority', prioM[1]));
      const descM = html.match(/id="qsbtDescription"[^>]*>([\s\S]*?)<\/textarea>/);
      if (descM) into.appendChild(inputById('qsbtDescription', descM[1], 'textarea'));
      const asgM = html.match(/id="qsbtAssigneeValue"[^>]*value="([^"]*)"/);
      if (asgM) asg.appendChild(inputById('qsbtAssigneeValue', asgM[1]));
      ['qsbtConnector', 'qsbtDesktop', 'qsbtMainPlatform', 'qsbtSubPlatform', 'qsbtRobotCanStop',
        'qsbtRobotStopStartHour', 'qsbtRobotStopStartMinute', 'qsbtRobotStopEndHour', 'qsbtRobotStopEndMinute'
      ].forEach(id => {
        const v = selectedOf(id);
        if (v !== null) scoped.appendChild(inputById(id, v, 'select'));
      });
      ['qsbtTenantName', 'qsbtRunDate', 'qsbtPlanName'].forEach(id => {
        const m = html.match(new RegExp(`id="${id}"[^>]*value="([^"]*)"`));
        if (m) scoped.appendChild(inputById(id, m[1]));
      });
      const cbRe = /<input type="checkbox" name="(qsbtWorkItem|qsbtStoreItem)" value="([^"]*)"\s*(checked)?>/g;
      let cm;
      while ((cm = cbRe.exec(html)) !== null) {
        const cb = mk('input');
        cb.setAttribute('name', cm[1]);
        cb.name = cm[1];            // 真实 DOM 的 name 属性会映射到 name property，onChange 依赖它
        cb.setAttribute('value', cm[2]);
        cb.value = cm[2];           // readForm 读取 .value 属性
        cb.checked = Boolean(cm[3]);
        scoped.appendChild(cb);
      }
      const trigRe = /id="qsbt(Works|Stores|Assignee)Trigger"[\s\S]*?class="qsbt-combo-summary">([^<]*)</g;
      let tm;
      while ((tm = trigRe.exec(html)) !== null) {
        const trig = mk('button');
        trig.id = `qsbt${tm[1]}Trigger`;
        trig.className = 'qsbt-combo-trigger';
        const span = mk('span');
        span.className = 'qsbt-combo-summary';
        span.textContent = tm[2];
        trig.appendChild(span);
        (tm[1] === 'Assignee' ? asg : scoped).appendChild(trig);
      }
      if (html.includes('id="qsbtAttachInput"')) into.appendChild(inputById('qsbtAttachInput', ''));
      if (html.includes('id="qsbtPaste"')) into.appendChild(inputById('qsbtPaste', ''));
      if (html.includes('qsbt-ps-mount')) into.appendChild(el('qsbt-ps-mount'));
    };

    /* data-a 交互按钮（页头关闭 / 页脚提交 / 建议按钮 / 组合触发器 / 负责人候选等） */
    const materializeActionButtons = (into, html, containers = {}) => {
      const btnRe = /data-a="([a-z-]+)"/g;
      let bm;
      while ((bm = btnRe.exec(html)) !== null) {
        const b = mk('button');
        b.setAttribute('data-a', bm[1]);
        const rest = html.slice(bm.index, bm.index + 200);
        const prio = rest.match(/^data-a="priority" data-priority="([^"]+)"/);
        if (prio) b.setAttribute('data-priority', prio[1]);
        const rm = rest.match(/^data-a="(?:remove-attach|preview-attach)" data-index="(\d+)"/);
        if (rm) b.setAttribute('data-index', rm[1]);
        const tgt = rest.match(/^data-a="combo-toggle" data-target="([^"]+)"/);
        if (tgt) b.setAttribute('data-target', tgt[1]);
        let home = into;
        if (tgt) home = (tgt[1] === 'qsbtAssigneePanel' ? containers.assignee : containers.scoped) || into;
        else if (bm[1] === 'pick-assignee') home = containers.assignee || into;
        else if (bm[1] === 'clear-multi') home = containers.scoped || into;
        else if (bm[1] === 'remove-attach' || bm[1] === 'preview-attach') home = containers.attach || into;
        home.appendChild(b);
      }
    };

    // ShadowRoot 引导内容
    if (html.includes('id="qsbt-stage"')) {
      container.appendChild(inputById('qsbt-stage', '', 'div'));
      const toastEl = el('qsbt-toast');
      toastEl.id = 'qsbt-toast';
      container.appendChild(toastEl);
      const prog = el('qsbt-progress');
      prog.id = 'qsbt-progress';
      const mini = mk('span'); mini.className = 'mini'; prog.appendChild(mini);
      const progText = mk('span'); progText.id = 'qsbt-progress-text'; prog.appendChild(progText);
      container.appendChild(prog);
      const imgview = el('qsbt-imgview');
      imgview.id = 'qsbt-imgview';
      imgview.setAttribute('data-a', 'close-imgview');
      imgview.hidden = true;
      const ivImg = mk('img');
      ivImg.alt = '附件图片预览';
      imgview.appendChild(ivImg);
      const ivCap = mk('span');
      ivCap.className = 'cap';
      imgview.appendChild(ivCap);
      const ivClose = mk('button');
      ivClose.className = 'close';
      ivClose.setAttribute('data-a', 'close-imgview');
      imgview.appendChild(ivClose);
      container.appendChild(imgview);
      return;
    }
    if (!html.includes('qsbt-overlay')) {
      // 局部补丁片段（类型切换 / 负责人重载原位替换 innerHTML）：只物化片段内出现的控件
      materializeEditControls(container, html, {});
      materializeActionButtons(container, html, {});
      return;
    }

    const body = el('qsbt-body');
    container.appendChild(body);

    // 错误条
    const errM = html.match(/class="qsbt-errorbar"><svg[\s\S]*?<span>([\s\S]*?)<\/span>/);
    if (errM) {
      const eb = el('qsbt-errorbar');
      eb.textContent = errM[1];
      body.appendChild(eb);
    }

    // 登录步已移除：自动同步失败态复用加载步（错误条 + 重试按钮），无需单独物化

    let containers = {};
    // 编辑/提交步表单控件
    if (html.includes('qsbtTicketTitle')) {
      // 类型作用域 / 负责人盒子 / 附件动态块物化为真实节点，供原位补丁定位
      if (html.includes('id="qsbtTypeScoped"')) {
        const scoped = el('qsbt-typescoped');
        scoped.id = 'qsbtTypeScoped';
        body.appendChild(scoped);
        containers.scoped = scoped;
      }
      if (html.includes('id="qsbtAssigneeBox"')) {
        const box = el('qsbt-assignee-box');
        box.id = 'qsbtAssigneeBox';
        body.appendChild(box);
        containers.assignee = box;
      }
      if (html.includes('id="qsbtAttachDynamic"')) {
        const att = el('qsbt-attach-dynamic');
        att.id = 'qsbtAttachDynamic';
        body.appendChild(att);
        containers.attach = att;
      }
      materializeEditControls(body, html, containers);
    }
    materializeActionButtons(body, html, containers);

    // 成功步工单号
    const ordM = html.match(/class="qsbt-orderno"[^>]*>([^<]*)</);
    if (ordM) {
      const od = el('qsbt-orderno');
      od.textContent = ordM[1];
      body.appendChild(od);
    }
  }

  return { makeNode, setRoot };
}

function localYmd() {
  const d = new Date();
  const p = n => (n < 10 ? '0' : '') + n;
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

test('一键提工单向导：行内按钮采集上下文、默认负责人、建单回填与 teardown 清理', async () => {
  const gmStore = {
    qsb_ops_session_v1: { token: 'ops-tok-1', userId: '2094965593290600449', account: '青藤', name: '青藤', syncedAt: Date.now() }
  };
  const gmRequests = [];
  const { makeNode, setRoot } = createWizardNodeFactory();
  const timers = [];
  const drain = async (limit = 400) => {
    for (let i = 0; i < limit && timers.length; i++) {
      timers.shift()();
      await new Promise(r => setImmediate(r));
    }
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
  };
  const today = localYmd();

  const body = makeNode('body');
  setRoot(body);
  const head = makeNode('head');
  const accountEl = makeNode('span');
  accountEl.className = 'account-name___cklle';
  accountEl.textContent = '运维_青藤';
  body.appendChild(accountEl);

  const table = makeNode('div'); table.className = 'ant-table';
  const thead = makeNode('div'); thead.className = 'ant-table-thead';
  ['计划名称', '店铺', '取数执行', '最近运行开始时间', '操作'].forEach(h => {
    const th = makeNode('th'); th.textContent = h; thead.appendChild(th);
  });
  const tbody = makeNode('div'); tbody.className = 'ant-table-tbody';
  const row = makeNode('tr'); row.className = 'ant-table-row';
  row.setAttribute('data-row-key', '9805e731c6ffc46d4fdd58f3cc44cc5b');
  ['033抖音千川推广任务-默认', 'DP-狂想登山专卖店-鞋类', '运行失败', `${today} 09:41:00`, ''].forEach((txt, idx) => {
    const td = makeNode('td');
    if (idx === 4) {
      const a = makeNode('a'); a.textContent = '运行详情';
      td.appendChild(a);
      td.textContent = '运行详情';
    } else {
      td.textContent = txt;
    }
    row.appendChild(td);
  });
  tbody.appendChild(row);
  table.appendChild(thead);
  table.appendChild(tbody);
  body.appendChild(table);

  const doc = {
    readyState: 'complete',
    title: '广州凯乐石运动科技有限公司',
    cookie: 'SHIZAI_DIGITAL_EMPLOYEE_PORTAL_USER_TOKEN=portal-tok',
    body,
    head,
    documentElement: (() => { const html = makeNode('html'); html.appendChild = c => { body.appendChild(c); return c; }; return html; })(),
    getElementById: id => body.querySelector('#' + id) || head.querySelector('#' + id),
    createElement: tag => makeNode(tag),
    querySelector: sel => (sel === '.ant-table' ? table : body.querySelector(sel)),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener() { },
    removeEventListener() { }
  };

  const pageWinObj = {
    XMLHttpRequest: class { open() { } setRequestHeader() { } send() { } addEventListener() { } },
    fetch: async url => {
      let json = { code: '10000', bizData: {} };
      if (String(url).includes('/job/record/detail/new')) {
        json = {
          code: '10000',
          bizData: {
            records: [{
              exeOrderUuid: 'exe-1', workUuid: 'work-1', planName: '033抖音千川推广任务-默认',
              storeName: 'DP-狂想登山专卖店-鞋类', startTime: `${today} 09:41:00`, endTime: `${today} 09:51:00`
            }]
          }
        };
      } else if (String(url).includes('/work/result/new')) {
        json = {
          code: '10000',
          bizData: {
            output: {
              result: [{
                appName: '巨量千川-直播明细', blockName: '登录流程块', shopName: 'DP-狂想登山专卖店-鞋类',
                errCode: '3101', errMessage: '页面元素可能改版，正在排查中', description: '3101#超时详情',
                dbStatus: '3', workUuid: 'work-1', executeOrderUuid: 'exe-1', startTime: `${today} 09:42:00`
              }]
            }
          }
        };
      }
      return { ok: true, json: async () => json, clone: () => ({ json: async () => json }) };
    },
    history: { pushState(_s, _t, u) { if (u) loc.pathname = u; }, replaceState(_s, _t, u) { if (u) loc.pathname = u; } },
    addEventListener() { }
  };
  const loc = { hostname: 'dep.ai-indeed.com', pathname: '/mallQuan/taskExecuteManagementV2', search: '?tenantId=1812751274640736258' };

  const sandbox = {
    console: { log() { }, warn() { }, error() { }, info() { } },
    location: loc,
    document: doc,
    unsafeWindow: pageWinObj,
    XMLHttpRequest: pageWinObj.XMLHttpRequest,
    fetch: pageWinObj.fetch,
    history: pageWinObj.history,
    navigator: { clipboard: { writeText: async () => { } } },
    sessionStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    localStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    GM_getValue: (k, fb) => (k in gmStore ? gmStore[k] : fb),
    GM_setValue: (k, v) => { gmStore[k] = v; },
    GM_deleteValue: k => { delete gmStore[k]; },
    GM_openInTab: () => { },
    GM_xmlhttpRequest: opts => {
      if (opts.url.includes('/work/file/upload')) {
        gmRequests.push({ url: opts.url, payload: { isFormData: true } });
        opts.onload({ status: 200, responseText: JSON.stringify({ success: true, bizData: 'file-999' }) });
        return;
      }
      const payload = JSON.parse(opts.data || '{}');
      gmRequests.push({ url: opts.url, payload });
      let res = { success: true, bizData: {} };
      if (opts.url.includes('/work-order/meta')) {
        res = {
          success: true,
          bizData: {
            issueTypes: [
              { value: 'DATA_EXECUTION_EXCEPTION', label: '取数执行异常' },
              { value: 'ENVIRONMENT_EXCEPTION', label: '环境异常' },
              { value: 'CONNECTOR_DEVELOPMENT', label: '连接器开发' }
            ],
            priorities: [{ value: 'MEDIUM', label: '中' }]
          }
        };
      } else if (opts.url.includes('/create/assignees')) {
        res = {
          success: true,
          bizData: [
            { type: 'DEPT', deptId: '3', label: '工单运维' },
            { type: 'DEPT', deptId: '2', label: '数据运维' },
            { type: 'USER', userId: '2094977308468211714', deptId: '3', label: 'L2工单组（国内）' },
            { type: 'USER', userId: '2108513808199741441', deptId: '3', label: 'L2工单组（跨境）' },
            { type: 'USER', userId: '2094965593290600449', deptId: '2', label: '青藤' }
          ]
        };
      } else if (opts.url.includes('/create/tenants')) {
        res = { success: true, bizData: [{ tenantId: '1812751274640736258', label: '广州凯乐石运动科技有限公司' }] };
      } else if (opts.url.includes('/create/connectors')) {
        res = { success: true, bizData: [{ connectorId: '1846545247451852801', label: '巨量千川-直播明细' }] };
      } else if (opts.url.includes('/create/stores')) {
        res = { success: true, bizData: [{ storeId: '2122530557786095628', storeName: 'DP-狂想登山专卖店-鞋类' }] };
      } else if (opts.url.includes('/create/works')) {
        res = { success: true, bizData: [{ workUuid: 'work-1', executeOrderUuid: 'exe-1' }] };
      } else if (opts.url.includes('/work-order/create')) {
        res = { success: true, bizData: { id: '2126999000000000001', orderNo: 'WO202611272250000000001' } };
      }
      opts.onload({ status: 200, responseText: JSON.stringify(res) });
    },
    MutationObserver: class { observe() { } disconnect() { } },
    Headers: class { get() { return null; } },
    FormData: class { constructor() { this.items = []; } append(k, v) { this.items.push([k, v]); } },
    AbortController: class { constructor() { this.signal = { aborted: false }; } abort() { } },
    NodeFilter: { SHOW_TEXT: 4 },
    URLSearchParams,
    URL,
    TextEncoder,
    Blob: class { },
    setTimeout: (fn, ms = 0) => { timers.push(fn); return timers.length; },
    clearTimeout() { },
    setInterval() { return 1; },
    clearInterval() { },
    addEventListener() { },
    removeEventListener() { },
    alert() { }
  };
  sandbox.window = { open: () => { }, addEventListener() { }, removeEventListener() { } };

  vm.runInContext(SRC, vm.createContext(sandbox));
  await drain();

  // 1. 行内注入「工单」按钮并点击 → 打开向导
  const rowBtn = row.querySelector('.qsb-ticket-btn');
  assert.ok(rowBtn, '任务行操作列应注入工单按钮');
  assert.equal(rowBtn.textContent, '工单');
  rowBtn.click();
  await drain();

  const hostEl = body.querySelector('#qsb-ticket-root');
  assert.ok(hostEl, '应创建 Shadow DOM 宿主');
  const shadowEl = hostEl.shadowRoot;
  assert.ok(shadowEl, 'ShadowRoot 应存在');

  assert.ok(gmRequests.some(r => r.url.includes('/work-order/meta')), '应请求工单 meta（兼作登录态探针）');
  assert.ok(gmRequests.some(r => r.url.includes('/create/tenants')), '应请求租户目录用于纠偏');
  assert.ok(gmRequests.some(r => r.url.includes('/create/connectors')), '应请求连接器目录');
  assert.ok(gmRequests.some(r => r.url.includes('/create/works')), '应请求 Work 目录');

  const title = shadowEl.querySelector('#qsbtTicketTitle');
  assert.ok(title, '应进入编辑步并渲染标题');
  assert.equal(title.value, '巨量千川-直播明细｜页面元素可能改版，正在排查中', '标题应使用连接器名｜报错摘要');
  assert.equal(shadowEl.querySelector('#qsbtDescription').value, '3101#超时详情', '描述默认带入 rpa运行详情');
  assert.equal(shadowEl.querySelector('#qsbtAssigneeValue').value, '2094977308468211714', '默认负责人应为 L2工单组（国内）');
  assert.deepEqual(
    shadowEl.querySelectorAll('input[name="qsbtStoreItem"]:checked').map(el => el.getAttribute('value')),
    ['2122530557786095628'], '应默认勾选失败店铺');
  assert.deepEqual(
    shadowEl.querySelectorAll('input[name="qsbtWorkItem"]:checked').map(el => el.getAttribute('value')),
    ['work-1'], '应默认勾选最新失败 Work');

  // 2. 提交工单并校验 payload 与成功页
  shadowEl.fire('click', shadowEl.querySelector('[data-a="submit-review"]'));
  await drain();

  const createReq = gmRequests.find(r => r.url.endsWith('/work-order/create'));
  assert.ok(createReq, '应发出建单请求');
  assert.equal(createReq.payload.handlerUserId, '2094977308468211714');
  assert.equal(createReq.payload.tenantId, '1812751274640736258');
  assert.equal(createReq.payload.connectorId, '1846545247451852801');
  assert.equal(createReq.payload.priority, 'MEDIUM');
  assert.ok(createReq.payload.requestId, '应携带 requestId');
  assert.equal(createReq.payload.runStartDate, createReq.payload.runEndDate, '运行起止应为同一天');
  assert.deepEqual(
    createReq.payload.workItems,
    [{ workUuid: 'work-1', executeOrderUuid: 'exe-1', storeIds: ['2122530557786095628'] }]
  );

  const orderEl = shadowEl.querySelector('.qsbt-orderno');
  assert.ok(orderEl, '应进入成功步');
  assert.equal(orderEl.textContent, 'WO202611272250000000001');
  const doneLink = row.querySelector('.qsb-ticket-done-link');
  assert.ok(doneLink, '建单成功后应在旁渲染已建链接');
  assert.equal(doneLink.href, 'https://dep-cloud-fe-ops.ii-ai.tech/tickets?workOrderId=2126999000000000001&from=message');
  assert.equal(rowBtn.textContent, '工单', '原工单按钮应复位以支持同任务再建单');

  // 信封工单历史：建单成功应写入 qsb_ticket_history_v1（含表单上下文，供门户信封面板展示）
  const historyRecs = gmStore.qsb_ticket_history_v1;
  assert.ok(Array.isArray(historyRecs) && historyRecs.length === 1, '建单成功应写入一条工单历史');
  assert.equal(historyRecs[0].id, '2126999000000000001', '历史应保存内部雪花 id（深链用）');
  assert.equal(historyRecs[0].orderNo, 'WO202611272250000000001');
  assert.equal(historyRecs[0].title, '巨量千川-直播明细｜页面元素可能改版，正在排查中');
  assert.equal(historyRecs[0].connectorName, '巨量千川-直播明细');
  assert.equal(historyRecs[0].description, '3101#超时详情');
  assert.equal(historyRecs[0].tenantId, '1812751274640736258');
  assert.equal(historyRecs[0].status, 'PENDING', '新单初始状态应为待处理');
  assert.ok(Number.isFinite(historyRecs[0].createdAt), '应记录创建时间戳');

  // 3. 离开页面 teardown 应彻底清理
  pageWinObj.history.pushState({}, '', '/mallQuan/otherPage');
  await drain();
  assert.equal(row.querySelector('.qsb-ticket-btn'), null, 'teardown 应移除工单按钮');
  assert.equal(row.querySelector('.qsb-ticket-done-link'), null, 'teardown 应移除已建链接');
  assert.equal(body.querySelector('#qsb-ticket-root'), null, 'teardown 应移除向导宿主');
});

test('一键提工单向导：Work 单选互斥并按所选 Work 联动连接器与报错信息，机器人默认可停全天', async () => {
  const gmStore = {
    qsb_ops_session_v1: { token: 'ops-tok-2', userId: '2094965593290600449', account: '青藤', name: '青藤', syncedAt: Date.now() }
  };
  const gmRequests = [];
  const { makeNode, setRoot } = createWizardNodeFactory();
  const timers = [];
  const drain = async (limit = 400) => {
    for (let i = 0; i < limit && timers.length; i++) {
      timers.shift()();
      await new Promise(r => setImmediate(r));
    }
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
  };
  const today = localYmd();

  const body = makeNode('body');
  setRoot(body);
  const head = makeNode('head');
  const accountEl = makeNode('span');
  accountEl.className = 'account-name___cklle';
  accountEl.textContent = '运维_青藤';
  body.appendChild(accountEl);

  const table = makeNode('div'); table.className = 'ant-table';
  const thead = makeNode('div'); thead.className = 'ant-table-thead';
  ['计划名称', '店铺', '取数执行', '最近运行开始时间', '操作'].forEach(h => {
    const th = makeNode('th'); th.textContent = h; thead.appendChild(th);
  });
  const tbody = makeNode('div'); tbody.className = 'ant-table-tbody';
  const row = makeNode('tr'); row.className = 'ant-table-row';
  row.setAttribute('data-row-key', '9805e731c6ffc46d4fdd58f3cc44cc5b');
  ['033抖音千川推广任务-默认', 'DP-狂想登山专卖店-鞋类', '运行失败', `${today} 09:41:00`, ''].forEach((txt, idx) => {
    const td = makeNode('td');
    if (idx === 4) {
      const a = makeNode('a'); a.textContent = '运行详情';
      td.appendChild(a);
      td.textContent = '运行详情';
    } else {
      td.textContent = txt;
    }
    row.appendChild(td);
  });
  tbody.appendChild(row);
  table.appendChild(thead);
  table.appendChild(tbody);
  body.appendChild(table);

  const doc = {
    readyState: 'complete',
    title: '广州凯乐石运动科技有限公司',
    cookie: 'SHIZAI_DIGITAL_EMPLOYEE_PORTAL_USER_TOKEN=portal-tok',
    body,
    head,
    documentElement: (() => { const html = makeNode('html'); html.appendChild = c => { body.appendChild(c); return c; }; return html; })(),
    getElementById: id => body.querySelector('#' + id) || head.querySelector('#' + id),
    createElement: tag => makeNode(tag),
    querySelector: sel => (sel === '.ant-table' ? table : body.querySelector(sel)),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener() { },
    removeEventListener() { }
  };

  const loc = { hostname: 'dep.ai-indeed.com', pathname: '/mallQuan/taskExecuteManagementV2', search: '?tenantId=1812751274640736258' };
  const pageWinObj = {
    XMLHttpRequest: class { open() { } setRequestHeader() { } send() { } addEventListener() { } },
    fetch: async (url, opts) => {
      let json = { code: '10000', bizData: {} };
      let reqBody = {};
      try { reqBody = JSON.parse((opts && opts.body) || '{}'); } catch (_) { }
      if (String(url).includes('/job/record/detail/new')) {
        json = {
          code: '10000',
          bizData: {
            records: [
              { exeOrderUuid: 'exe-1', workUuid: 'work-1', planName: '033抖音千川推广任务-默认', storeName: 'DP-狂想登山专卖店-鞋类', startTime: `${today} 09:41:00` },
              { exeOrderUuid: 'exe-2', workUuid: 'work-2', planName: '033抖音千川推广任务-默认', storeName: 'DP-另一家专卖店', startTime: `${today} 08:30:00` },
              { exeOrderUuid: 'exe-3', workUuid: 'work-3', planName: '033抖音千川推广任务-默认', storeName: 'DP-另一家专卖店', startTime: `${today} 10:00:00` }
            ]
          }
        };
      } else if (String(url).includes('/work/result/new')) {
        const byWork = {
          'work-1': { appName: '巨量千川-直播明细', blockName: '登录流程块', shopName: 'DP-狂想登山专卖店-鞋类', errCode: '3101', errMessage: '页面元素可能改版，正在排查中', description: '3101#超时详情', dbStatus: '3', workUuid: 'work-1', executeOrderUuid: 'exe-1', startTime: `${today} 09:42:00` },
          'work-2': { appName: '抖音 ROICube-商品分析', blockName: '查询流程块', shopName: 'DP-另一家专卖店', errCode: '3301', errMessage: '页面加载失败', description: '3301#页面加载失败详情', dbStatus: '3', workUuid: 'work-2', executeOrderUuid: 'exe-2', startTime: `${today} 08:30:00` },
          'work-3': { appName: '抖音 ROICube-商品分析', blockName: '查询流程块', shopName: 'DP-另一家专卖店', errCode: '3301', errMessage: '数据源接口超时', description: '3301#数据源接口超时', dbStatus: '3', workUuid: 'work-3', executeOrderUuid: 'exe-3', startTime: `${today} 10:00:00` }
        };
        json = { code: '10000', bizData: { output: { result: [byWork[reqBody.workUuid]].filter(Boolean) } } };
      }
      return { ok: true, json: async () => json, clone: () => ({ json: async () => json }) };
    },
    history: { pushState(_s, _t, u) { if (u) loc.pathname = u; }, replaceState(_s, _t, u) { if (u) loc.pathname = u; } },
    addEventListener() { }
  };

  const sandbox = {
    console: { log() { }, warn() { }, error() { }, info() { } },
    location: loc,
    document: doc,
    unsafeWindow: pageWinObj,
    XMLHttpRequest: pageWinObj.XMLHttpRequest,
    fetch: pageWinObj.fetch,
    history: pageWinObj.history,
    navigator: { clipboard: { writeText: async () => { } } },
    sessionStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    localStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    GM_getValue: (k, fb) => (k in gmStore ? gmStore[k] : fb),
    GM_setValue: (k, v) => { gmStore[k] = v; },
    GM_deleteValue: k => { delete gmStore[k]; },
    GM_openInTab: () => { },
    GM_xmlhttpRequest: opts => {
      const payload = JSON.parse(opts.data || '{}');
      gmRequests.push({ url: opts.url, payload });
      let res = { success: true, bizData: {} };
      if (opts.url.includes('/work-order/meta')) {
        res = {
          success: true,
          bizData: {
            issueTypes: [{ value: 'DATA_EXECUTION_EXCEPTION', label: '取数执行异常' }, { value: 'ENVIRONMENT_EXCEPTION', label: '环境异常' }],
            priorities: [{ value: 'MEDIUM', label: '中' }]
          }
        };
      } else if (opts.url.includes('/create/assignees')) {
        res = {
          success: true,
          bizData: [
            { type: 'DEPT', deptId: '3', label: '工单运维' },
            { type: 'USER', userId: '2094977308468211714', deptId: '3', label: 'L2工单组（国内）' }
          ]
        };
      } else if (opts.url.includes('/create/tenants')) {
        res = { success: true, bizData: [{ tenantId: '1812751274640736258', label: '广州凯乐石运动科技有限公司' }] };
      } else if (opts.url.includes('/create/connectors')) {
        res = {
          success: true,
          bizData: [
            { connectorId: '1846545247451852801', label: '巨量千川-直播明细' },
            { connectorId: '1846545247451852802', label: '抖音 ROICube-商品分析' }
          ]
        };
      } else if (opts.url.includes('/create/stores')) {
        res = {
          success: true,
          bizData: [
            { storeId: '2122530557786095628', storeName: 'DP-狂想登山专卖店-鞋类' },
            { storeId: '2122530557786095629', storeName: 'DP-另一家专卖店' }
          ]
        };
      } else if (opts.url.includes('/create/works')) {
        res = {
          success: true,
          bizData: [
            { workUuid: 'work-1', executeOrderUuid: 'exe-1' },
            { workUuid: 'work-2', executeOrderUuid: 'exe-2' },
            { workUuid: 'work-3', executeOrderUuid: 'exe-3' }
          ]
        };
      } else if (opts.url.includes('/work-order/create')) {
        res = { success: true, bizData: { id: '2126999000000000002', orderNo: 'WO202611280900000000002' } };
      }
      opts.onload({ status: 200, responseText: JSON.stringify(res) });
    },
    MutationObserver: class { observe() { } disconnect() { } },
    Headers: class { get() { return null; } },
    FormData: class { constructor() { this.items = []; } append(k, v) { this.items.push([k, v]); } },
    AbortController: class { constructor() { this.signal = { aborted: false }; } abort() { } },
    NodeFilter: { SHOW_TEXT: 4 },
    URLSearchParams,
    URL,
    TextEncoder,
    Blob: class { },
    setTimeout: (fn, ms = 0) => { timers.push(fn); return timers.length; },
    clearTimeout() { },
    setInterval() { return 1; },
    clearInterval() { },
    addEventListener() { },
    removeEventListener() { },
    alert() { }
  };
  sandbox.window = { open: () => { }, addEventListener() { }, removeEventListener() { } };

  vm.runInContext(SRC, vm.createContext(sandbox));
  await drain();

  const checkedWorks = sh => sh.querySelectorAll('input[name="qsbtWorkItem"]:checked').map(el => el.getAttribute('value'));
  const workCheckbox = (sh, v) => sh.querySelectorAll('input[name="qsbtWorkItem"]').find(el => el.getAttribute('value') === v);

  row.querySelector('.qsb-ticket-btn').click();
  await drain();
  const hostEl = body.querySelector('#qsb-ticket-root');
  assert.ok(hostEl && hostEl.shadowRoot, '应打开向导并进入编辑步');
  const shadowEl = hostEl.shadowRoot;

  // 1. 机器人默认可停，可停时段默认全天 00:00–23:59
  assert.equal(shadowEl.querySelector('#qsbtRobotCanStop').value, '1', '机器人是否可停默认“是”');
  assert.equal(shadowEl.querySelector('#qsbtRobotStopStartHour').value, '00', '开始时默认 00');
  assert.equal(shadowEl.querySelector('#qsbtRobotStopStartMinute').value, '00', '开始分默认 00');
  assert.equal(shadowEl.querySelector('#qsbtRobotStopEndHour').value, '23', '结束时默认 23');
  assert.equal(shadowEl.querySelector('#qsbtRobotStopEndMinute').value, '59', '结束分默认 59');

  // 2. 默认仍选最新失败 Work（work-3），描述取其报错
  assert.deepEqual(checkedWorks(shadowEl), ['work-3'], '默认勾选最新失败 Work');
  assert.equal(shadowEl.querySelector('#qsbtDescription').value, '3301#数据源接口超时', '描述默认取最新失败 Work');
  assert.equal(shadowEl.querySelector('#qsbtConnector').value, '抖音 ROICube-商品分析', '默认连接器为最新失败 Work 所属连接器');

  // 3. 勾选更早的 work-2：单选互斥，且描述切到所选 Work 自身的报错（而非连接器最新失败记录 work-3）
  // 哨兵：切换应原位补丁（patchSelectionDom），不得整树重建（重建会闪屏并丢哨兵）
  shadowEl.querySelector('.qsbt-body').dataset.sentinel = 'no-rerender';
  const wk2 = workCheckbox(shadowEl, 'work-2');
  wk2.checked = true;
  shadowEl.fire('change', wk2);
  await drain();

  assert.deepEqual(checkedWorks(shadowEl), ['work-2'], '勾选新 Work 后应取消原勾选（单选）');
  assert.equal(shadowEl.querySelector('#qsbtConnector').value, '抖音 ROICube-商品分析', '同连接器时下拉保持不变');
  assert.equal(shadowEl.querySelector('#qsbtDescription').value, '3301#页面加载失败详情', '描述应跟随所选 Work 切换');
  assert.equal(shadowEl.querySelector('#qsbtWorksTrigger .qsbt-combo-summary').textContent, 'work-2', '触发器应显示所选 Work ID');
  assert.equal(shadowEl.querySelector('.qsbt-body').dataset.sentinel, 'no-rerender', '切 Work 应原位补丁而非整树重绘');

  // 4. 直接切换连接器下拉：Work、店铺与描述应一并联动（同样走原位补丁）
  const connectorSelect = shadowEl.querySelector('#qsbtConnector');
  connectorSelect.value = '巨量千川-直播明细';
  shadowEl.fire('change', connectorSelect);
  await drain();

  assert.deepEqual(checkedWorks(shadowEl), ['work-1'], '切换连接器后应勾选其最新失败 Work');
  assert.equal(shadowEl.querySelector('#qsbtConnector').value, '巨量千川-直播明细', '连接器下拉保持所选值');
  assert.equal(shadowEl.querySelector('#qsbtDescription').value, '3101#超时详情', '描述切换为新连接器所选 Work 的报错');
  assert.equal(shadowEl.querySelector('#qsbtWorksTrigger .qsbt-combo-summary').textContent, 'work-1', '触发器应随连接器联动更新');
  assert.equal(shadowEl.querySelector('.qsbt-body').dataset.sentinel, 'no-rerender', '切连接器应原位补丁而非整树重绘');

  // 5. 用户手动编辑描述后切 Work：不应被自动报错覆盖
  const descEl = shadowEl.querySelector('#qsbtDescription');
  descEl.value = '运维已人工核实的补充说明';
  shadowEl.fire('input', descEl);
  const wk2Again = workCheckbox(shadowEl, 'work-2');
  wk2Again.checked = true;
  shadowEl.fire('change', wk2Again);
  await drain();
  assert.equal(shadowEl.querySelector('#qsbtDescription').value, '运维已人工核实的补充说明', '手动编辑的描述切 Work 后不应被自动覆盖');
  assert.deepEqual(checkedWorks(shadowEl), ['work-2'], '描述锁定不影响 Work 单选切换');
  assert.equal(shadowEl.querySelector('.qsbt-body').dataset.sentinel, 'no-rerender', '手动描述场景同样应原位补丁');

  // 6. 切回 work-1 提交：payload 使用所选 Work 及其连接器，并携带默认可停全天时段
  const wk1Back = workCheckbox(shadowEl, 'work-1');
  wk1Back.checked = true;
  shadowEl.fire('change', wk1Back);
  await drain();

  // 7. 提交：payload 使用所选 Work 及其连接器，并携带默认可停全天时段
  shadowEl.fire('click', shadowEl.querySelector('[data-a="submit-review"]'));
  await drain();

  const createReq = gmRequests.find(r => r.url.endsWith('/work-order/create'));
  assert.ok(createReq, '应发出建单请求');
  assert.equal(createReq.payload.connectorId, '1846545247451852801', 'payload 应使用联动后的连接器 ID');
  assert.deepEqual(
    createReq.payload.workItems,
    [{ workUuid: 'work-1', executeOrderUuid: 'exe-1', storeIds: ['2122530557786095628'] }],
    'payload 应只包含所选的一个 Work');
  assert.equal(createReq.payload.robotCanStop, 1, '默认可停应随 payload 提交');
  assert.equal(createReq.payload.robotStopStartTime, '00:00:00', '默认可停开始时间应为全天起点');
  assert.equal(createReq.payload.robotStopEndTime, '23:59:00', '默认可停结束时间应为全天终点（分钟粒度，秒位由 payload 统一补 :00）');
});

test('一键提工单向导：无登录态自动同步失败展示详细错误可重试、环境异常切换与可停时间校验与附件上传', async () => {
  const gmStore = {};
  const gmRequests = [];
  const { makeNode, setRoot } = createWizardNodeFactory();
  const timers = [];
  const today = localYmd();

  // 假时钟：每 drain 一个定时器推进 400ms，保证 ensureOpsSession 轮询能在测试内到达截止时间
  let fakeNow = Date.now();
  const RealDate = Date;
  const FakeDate = function (...args) {
    if (new.target) return args.length ? new RealDate(...args) : new RealDate(fakeNow);
    return new RealDate(fakeNow).toString();
  };
  FakeDate.now = () => fakeNow;
  FakeDate.parse = RealDate.parse;
  FakeDate.UTC = RealDate.UTC;
  FakeDate.prototype = RealDate.prototype;
  const advanceClock = () => { fakeNow += 400; };
  const drain = async (limit = 400) => {
    for (let i = 0; i < limit && timers.length; i++) {
      timers.shift()();
      advanceClock();
      await new Promise(r => setImmediate(r));
    }
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
  };

  const body = makeNode('body');
  setRoot(body);
  const head = makeNode('head');

  const table = makeNode('div'); table.className = 'ant-table';
  const thead = makeNode('div'); thead.className = 'ant-table-thead';
  ['计划名称', '店铺', '取数执行', '最近运行开始时间', '操作'].forEach(h => {
    const th = makeNode('th'); th.textContent = h; thead.appendChild(th);
  });
  const tbody = makeNode('div'); tbody.className = 'ant-table-tbody';
  const row = makeNode('tr'); row.className = 'ant-table-row';
  row.setAttribute('data-row-key', '9805e731c6ffc46d4fdd58f3cc44cc5b');
  ['测试计划', '店铺A', '运行失败', `${today} 09:00:00`, '运行详情'].forEach((txt, idx) => {
    const td = makeNode('td');
    if (idx === 4) {
      const a = makeNode('a'); a.textContent = '运行详情';
      td.appendChild(a);
      td.textContent = '运行详情';
    } else {
      td.textContent = txt;
    }
    row.appendChild(td);
  });
  tbody.appendChild(row);
  table.appendChild(thead);
  table.appendChild(tbody);
  body.appendChild(table);

  const doc = {
    readyState: 'complete',
    title: '测试租户',
    cookie: 'SHIZAI_DIGITAL_EMPLOYEE_PORTAL_USER_TOKEN=portal-tok',
    body,
    head,
    documentElement: (() => { const html = makeNode('html'); html.appendChild = c => { body.appendChild(c); return c; }; return html; })(),
    getElementById: () => null,
    createElement: tag => makeNode(tag),
    querySelector: sel => (sel === '.ant-table' ? table : body.querySelector(sel)),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener() { },
    removeEventListener() { }
  };

  const pageWinObj = {
    XMLHttpRequest: class { open() { } setRequestHeader() { } send() { } addEventListener() { } },
    fetch: async url => {
      let json = { code: '10000', bizData: {} };
      if (String(url).includes('/job/record/detail/new')) {
        json = {
          code: '10000',
          bizData: { records: [{ exeOrderUuid: 'exe-2', workUuid: 'work-2', planName: '测试计划', startTime: `${today} 08:00:00` }] }
        };
      } else if (String(url).includes('/work/result/new')) {
        json = {
          code: '10000',
          bizData: { output: { result: [{ appName: '库存连接器', shopName: '店铺A', errCode: '3001', errMessage: '执行超时', description: '3001#详情', workUuid: 'work-2', executeOrderUuid: 'exe-2' }] } }
        };
      }
      return { ok: true, json: async () => json, clone: () => ({ json: async () => json }) };
    },
    history: { pushState() { }, replaceState() { } },
    addEventListener() { }
  };

  const sandbox = {
    console: { log() { }, warn() { }, error() { }, info() { } },
    location: { hostname: 'dep.ai-indeed.com', pathname: '/mallQuan/taskExecuteManagementV2', search: '?tenantId=1234567890123456789' },
    document: doc,
    unsafeWindow: pageWinObj,
    XMLHttpRequest: pageWinObj.XMLHttpRequest,
    fetch: pageWinObj.fetch,
    history: pageWinObj.history,
    navigator: { clipboard: { writeText: async () => { } } },
    sessionStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    localStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    GM_getValue: (k, fb) => (k in gmStore ? gmStore[k] : fb),
    GM_setValue: (k, v) => { gmStore[k] = v; },
    GM_deleteValue: k => delete gmStore[k],
    // 故意不提供 GM_openInTab：自动同步快速失败（截止 1 秒），展示详细错误与重试入口
    GM_xmlhttpRequest: opts => {
      if (opts.url.includes('/work/file/upload')) {
        gmRequests.push({ url: opts.url });
        opts.onload({ status: 200, responseText: JSON.stringify({ success: true, bizData: 'file-777' }) });
        return;
      }
      const payload = JSON.parse(opts.data || '{}');
      gmRequests.push({ url: opts.url, payload });
      let res = { success: true, bizData: {} };
      if (opts.url.includes('/work-order/meta')) {
        res = {
          success: true,
          bizData: {
            issueTypes: [{ value: 'DATA_EXECUTION_EXCEPTION', label: '取数执行异常' }, { value: 'ENVIRONMENT_EXCEPTION', label: '环境异常' }, { value: 'CONNECTOR_DEVELOPMENT', label: '连接器开发' }],
            priorities: [{ value: 'MEDIUM', label: '中' }]
          }
        };
      } else if (opts.url.includes('/create/assignees')) {
        res = { success: true, bizData: [{ type: 'USER', userId: '2094977308468211714', label: 'L2工单组（国内）' }] };
      } else if (opts.url.includes('/create/tenants')) {
        res = { success: true, bizData: [{ tenantId: '1234567890123456789', label: '测试租户' }] };
      } else if (opts.url.includes('/create/desktops')) {
        res = { success: true, bizData: [{ desktopId: 'desk-100', label: '001' }] };
      } else if (opts.url.includes('/sys-dict/tree')) {
        res = { success: true, bizData: [{ code: 'tx', name: '淘系', children: [{ code: 'sycm', name: '生意参谋' }] }] };
      } else if (opts.url.includes('/work-order/create')) {
        res = { success: true, bizData: { id: '2127000000000000009', orderNo: 'WO202611280900000000001' } };
      }
      opts.onload({ status: 200, responseText: JSON.stringify(res) });
    },
    Date: FakeDate,
    MutationObserver: class { observe() { } disconnect() { } },
    Headers: class { get() { return null; } },
    FormData: class { constructor() { this.items = []; } append(k, v) { this.items.push([k, v]); } },
    AbortController: class { constructor() { this.signal = { aborted: false }; } abort() { } },
    NodeFilter: { SHOW_TEXT: 4 }, URLSearchParams, URL, TextEncoder, Blob: class { },
    setTimeout: (fn, ms = 0) => { timers.push(fn); return timers.length; },
    clearTimeout() { }, setInterval() { return 1; }, clearInterval() { },
    addEventListener() { }, removeEventListener() { }, alert() { }
  };
  sandbox.window = { open() { }, addEventListener() { }, removeEventListener() { } };

  vm.runInContext(SRC, vm.createContext(sandbox));
  await drain();

  /* 等待向导出现指定控件的轮询（对微任务/定时器泵送节奏稳健） */
  const waitShadow = async (markerId, rounds = 40) => {
    for (let i = 0; i < rounds; i++) {
      const h = body.querySelector('#qsb-ticket-root');
      const sh = h && h.shadowRoot;
      if (sh && sh.querySelector(`#${markerId}`)) return sh;
      await drain(20);
    }
    const h = body.querySelector('#qsb-ticket-root');
    return h && h.shadowRoot ? h.shadowRoot : null;
  };

  // 1. 点击行按钮：无登录态 → 自动同步失败（1 秒截止）→ 详细错误 + 重试入口，不再有登录表单
  row.querySelector('.qsb-ticket-btn').click();
  const shadowEl = await waitShadow('qsbt-stage');
  assert.ok(shadowEl, '未登录也应打开向导');
  await drain(20);  // 假时钟推进跨过 1 秒同步截止，等失败态渲染
  assert.ok(
    (shadowEl.querySelector('.qsbt-errorbar') || { textContent: '' }).textContent.includes('自动同步登录态失败'),
    '自动同步失败应展示详细错误');
  assert.ok(!shadowEl.querySelector('#qsbtAccount'), '登录步已移除，不应出现登录表单');
  assert.ok(shadowEl.querySelector('[data-a="retry-load"]'), '失败态应提供重试入口');
  assert.ok(shadowEl.querySelector('[data-a="close"]'), '失败态应保留关闭入口');
  assert.ok(!gmRequests.some(r => r.url.endsWith('/work-order/create')), '未登录不应发出建单请求');

  // 2. 补写会话后点「重试」→ 自动同步命中缓存 → 直接回编辑步（无登录步）
  gmStore.qsb_ops_session_v1 = { token: 'login-tok-1', userId: '2094965593290600449', account: 'qingteng', name: '青藤', syncedAt: fakeNow };
  shadowEl.fire('click', shadowEl.querySelector('[data-a="retry-load"]'));
  await waitShadow('qsbtTicketTitle');
  assert.ok(shadowEl.querySelector('#qsbtTicketTitle'), '重试同步成功后应回到编辑步');
  assert.ok(!shadowEl.querySelector('#qsbtAccount'), '重试成功也不应出现登录表单');

  // 3. 附件上传：原位补丁不整树重绘（标题节点对象保持）
  const titleEl3 = shadowEl.querySelector('#qsbtTicketTitle');
  const fileIn = shadowEl.querySelector('#qsbtAttachInput');
  fileIn.files = [{ name: 'err.png', size: 2048, type: 'image/png', lastModified: 1 }];
  shadowEl.fire('change', fileIn);
  await drain();
  assert.ok(gmRequests.some(r => r.url.includes('/work/file/upload')), '应调用附件上传接口');
  assert.ok(shadowEl.querySelector('#qsbtTicketTitle') === titleEl3, '附件上传不应整树重绘（标题节点保持原引用）');

  // 4. 切换「环境异常」→ 云电脑下拉
  const typeSel = shadowEl.querySelector('#qsbtIssueType');
  typeSel.value = 'ENVIRONMENT_EXCEPTION';
  shadowEl.fire('change', typeSel);
  await drain();
  assert.ok(shadowEl.querySelector('#qsbtDesktop'), '环境异常应显示云电脑下拉');
  shadowEl.querySelector('#qsbtDesktop').value = 'desk-100';

  // 5. 机器人可停时间校验：结束早于开始应拦截
  const stopSel = shadowEl.querySelector('#qsbtRobotCanStop');
  stopSel.value = '1';
  shadowEl.fire('change', stopSel);
  shadowEl.querySelector('#qsbtRobotStopStartHour').value = '18';
  shadowEl.querySelector('#qsbtRobotStopStartMinute').value = '00';
  shadowEl.querySelector('#qsbtRobotStopEndHour').value = '12';
  shadowEl.querySelector('#qsbtRobotStopEndMinute').value = '00';

  shadowEl.fire('click', shadowEl.querySelector('[data-a="submit-review"]'));
  await drain();
  assert.ok(
    (shadowEl.querySelector('.qsbt-errorbar') || { textContent: '' }).textContent.includes('晚于开始时间'),
    '可停结束早于开始应拦截');

  // 6. 修正结束时间后重新提交
  shadowEl.querySelector('#qsbtRobotStopEndHour').value = '20';
  shadowEl.querySelector('#qsbtRobotStopEndMinute').value = '30';
  shadowEl.fire('click', shadowEl.querySelector('[data-a="submit-review"]'));
  await drain();

  const envCreate = gmRequests.find(r => r.url.endsWith('/work-order/create'));
  assert.ok(envCreate, '应发出建单请求');
  assert.equal(envCreate.payload.desktopId, 'desk-100');
  assert.equal(envCreate.payload.connectorId, undefined);
  assert.equal(envCreate.payload.robotCanStop, 1);
  assert.equal(envCreate.payload.robotStopStartTime, '18:00:00');
  assert.equal(envCreate.payload.robotStopEndTime, '20:30:00');
  assert.equal(envCreate.payload.attachments[0]?.fileId, 'file-777');
  assert.equal(envCreate.payload.runStartDate, envCreate.payload.runEndDate, '运行起止应为同一天');
  assert.equal(envCreate.payload.handlerUserId, '2094977308468211714');
});

test('一键提工单：缓存登录态免校验直连编辑步、图片小眼睛预览与类型切换原位补丁', async () => {
  const gmStore = {
    // 预置带已过期 expiresAt 的缓存会话：v1.8.1 起不做本地登录校验，直接复用运维系统登录态
    qsb_ops_session_v1: { token: 'cached-tok-1', userId: '2094965593290600449', account: 'qingteng', name: '青藤', syncedAt: 1, expiresAt: 1 }
  };
  const gmRequests = [];
  const { makeNode, setRoot } = createWizardNodeFactory();
  const timers = [];
  const today = localYmd();
  const syncTabOpens = [];
  const drain = async (limit = 400) => {
    for (let i = 0; i < limit && timers.length; i++) {
      timers.shift()();
      await new Promise(r => setImmediate(r));
    }
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
  };

  const blobUrls = [];
  const revokedUrls = [];
  class FakeURL extends URL { }
  FakeURL.createObjectURL = () => { const u = `blob:mock-${blobUrls.length + 1}`; blobUrls.push(u); return u; };
  FakeURL.revokeObjectURL = u => { if (!revokedUrls.includes(u)) revokedUrls.push(u); };

  const body = makeNode('body');
  setRoot(body);
  const head = makeNode('head');

  const table = makeNode('div'); table.className = 'ant-table';
  const thead = makeNode('div'); thead.className = 'ant-table-thead';
  ['计划名称', '店铺', '取数执行', '最近运行开始时间', '操作'].forEach(h => {
    const th = makeNode('th'); th.textContent = h; thead.appendChild(th);
  });
  const tbody = makeNode('div'); tbody.className = 'ant-table-tbody';
  const row = makeNode('tr'); row.className = 'ant-table-row';
  row.setAttribute('data-row-key', '9805e731c6ffc46d4fdd58f3cc44cc5b');
  ['测试计划', '店铺A', '运行失败', `${today} 09:00:00`, '运行详情'].forEach((txt, idx) => {
    const td = makeNode('td');
    if (idx === 4) {
      const a = makeNode('a'); a.textContent = '运行详情';
      td.appendChild(a);
      td.textContent = '运行详情';
    } else {
      td.textContent = txt;
    }
    row.appendChild(td);
  });
  tbody.appendChild(row);
  table.appendChild(thead);
  table.appendChild(tbody);
  body.appendChild(table);

  const doc = {
    readyState: 'complete',
    title: '测试租户',
    cookie: 'SHIZAI_DIGITAL_EMPLOYEE_PORTAL_USER_TOKEN=portal-tok',
    body,
    head,
    documentElement: (() => { const html = makeNode('html'); html.appendChild = c => { body.appendChild(c); return c; }; return html; })(),
    getElementById: () => null,
    createElement: tag => makeNode(tag),
    querySelector: sel => (sel === '.ant-table' ? table : body.querySelector(sel)),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener() { },
    removeEventListener() { }
  };

  const pageWinObj = {
    XMLHttpRequest: class { open() { } setRequestHeader() { } send() { } addEventListener() { } },
    fetch: async url => {
      let json = { code: '10000', bizData: {} };
      if (String(url).includes('/job/record/detail/new')) {
        json = {
          code: '10000',
          bizData: { records: [{ exeOrderUuid: 'exe-2', workUuid: 'work-2', planName: '测试计划', startTime: `${today} 08:00:00` }] }
        };
      } else if (String(url).includes('/work/result/new')) {
        json = {
          code: '10000',
          bizData: { output: { result: [{ appName: '库存连接器', shopName: '店铺A', errCode: '3001', errMessage: '执行超时', description: '3001#详情', workUuid: 'work-2', executeOrderUuid: 'exe-2' }] } }
        };
      }
      return { ok: true, json: async () => json, clone: () => ({ json: async () => json }) };
    },
    history: { pushState() { }, replaceState() { } },
    addEventListener() { }
  };

  const sandbox = {
    console: { log() { }, warn() { }, error() { }, info() { } },
    location: { hostname: 'dep.ai-indeed.com', pathname: '/mallQuan/taskExecuteManagementV2', search: '?tenantId=1234567890123456789' },
    document: doc,
    unsafeWindow: pageWinObj,
    XMLHttpRequest: pageWinObj.XMLHttpRequest,
    fetch: pageWinObj.fetch,
    history: pageWinObj.history,
    navigator: { clipboard: { writeText: async () => { } } },
    sessionStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    localStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    GM_getValue: (k, fb) => (k in gmStore ? gmStore[k] : fb),
    GM_setValue: (k, v) => { gmStore[k] = v; },
    GM_deleteValue: k => delete gmStore[k],
    GM_openInTab: url => { syncTabOpens.push(String(url)); return {}; },
    GM_xmlhttpRequest: opts => {
      if (opts.url.includes('/work/file/upload')) {
        gmRequests.push({ url: opts.url });
        opts.onload({ status: 200, responseText: JSON.stringify({ success: true, bizData: 'file-777' }) });
        return;
      }
      const payload = JSON.parse(opts.data || '{}');
      gmRequests.push({ url: opts.url, payload });
      let res = { success: true, bizData: {} };
      if (opts.url.includes('/work-order/meta')) {
        res = {
          success: true,
          bizData: {
            issueTypes: [{ value: 'DATA_EXECUTION_EXCEPTION', label: '取数执行异常' }, { value: 'ENVIRONMENT_EXCEPTION', label: '环境异常' }, { value: 'CONNECTOR_DEVELOPMENT', label: '连接器开发' }],
            priorities: [{ value: 'MEDIUM', label: '中' }]
          }
        };
      } else if (opts.url.includes('/create/assignees')) {
        res = { success: true, bizData: [{ type: 'USER', userId: '2094977308468211714', label: 'L2工单组（国内）' }] };
      } else if (opts.url.includes('/create/tenants')) {
        res = { success: true, bizData: [{ tenantId: '1234567890123456789', label: '测试租户' }] };
      } else if (opts.url.includes('/create/desktops')) {
        res = { success: true, bizData: [{ desktopId: 'desk-100', label: '001' }] };
      } else if (opts.url.includes('/sys-dict/tree')) {
        res = { success: true, bizData: [{ code: 'tx', name: '淘系', children: [{ code: 'sycm', name: '生意参谋' }] }] };
      }
      opts.onload({ status: 200, responseText: JSON.stringify(res) });
    },
    URL: FakeURL,
    MutationObserver: class { observe() { } disconnect() { } },
    Headers: class { get() { return null; } },
    FormData: class { constructor() { this.items = []; } append(k, v) { this.items.push([k, v]); } },
    AbortController: class { constructor() { this.signal = { aborted: false }; } abort() { } },
    NodeFilter: { SHOW_TEXT: 4 }, URLSearchParams, TextEncoder, Blob: class { },
    setTimeout: (fn, ms = 0) => { timers.push(fn); return timers.length; },
    clearTimeout() { }, setInterval() { return 1; }, clearInterval() { },
    addEventListener() { }, removeEventListener() { }, alert() { }
  };
  sandbox.window = { open() { }, addEventListener() { }, removeEventListener() { } };

  vm.runInContext(SRC, vm.createContext(sandbox));
  await drain();

  const waitFor = async (markerId, rounds = 40) => {
    for (let i = 0; i < rounds; i++) {
      const h = body.querySelector('#qsb-ticket-root');
      const sh = h && h.shadowRoot;
      if (sh && sh.querySelector(`#${markerId}`)) return sh;
      await drain(20);
    }
    const h = body.querySelector('#qsb-ticket-root');
    return h && h.shadowRoot ? h.shadowRoot : null;
  };

  // 1. 有缓存令牌（哪怕自带过期 expiresAt）→ 直接进入编辑步，不再弹登录步、不重调登录接口
  row.querySelector('.qsb-ticket-btn').click();
  const shadowEl = await waitFor('qsbtTicketTitle');
  assert.ok(shadowEl, '缓存登录态应直接进入编辑步');
  assert.ok(shadowEl.querySelector('#qsbtTicketTitle'), '应渲染编辑表单');
  assert.ok(!shadowEl.querySelector('#qsbtAccount'), '不应进入登录步');
  assert.ok(!gmRequests.some(r => r.url.includes('/user/login')), '复用缓存登录态不应重新调登录接口');
  assert.ok(!gmRequests.some(r => r.url.endsWith('/work-order/create')), '编辑步不应误发建单请求');
  assert.equal(syncTabOpens.length, 0, '有缓存令牌时不应再开同步页做登录校验');

  // 2. 图片 + 非图片附件上传：仅图片附件出现小眼睛按钮
  const fileIn = shadowEl.querySelector('#qsbtAttachInput');
  fileIn.files = [
    { name: 'err.png', size: 2048, type: 'image/png', lastModified: 1 },
    { name: 'log.txt', size: 128, type: 'text/plain', lastModified: 2 }
  ];
  const titleEl2 = shadowEl.querySelector('#qsbtTicketTitle');
  shadowEl.fire('change', fileIn);
  await drain();
  const eyeBtns = shadowEl.querySelectorAll('[data-a="preview-attach"]');
  assert.equal(eyeBtns.length, 1, '仅图片附件应出现小眼睛预览按钮');
  assert.ok(shadowEl.querySelector('#qsbtTicketTitle') === titleEl2, '上传/粘贴附件不应整树重绘（标题节点保持原引用）');

  // 3. 点击小眼睛 → lightbox 显示 blob 预览地址；叉叉按钮与遮罩点击均可退出
  shadowEl.fire('click', eyeBtns[0]);
  const imgview = shadowEl.querySelector('#qsbt-imgview');
  assert.ok(imgview && !imgview.hidden, '点击小眼睛应点亮图片预览层');
  assert.equal(imgview.querySelector('img').src, 'blob:mock-1', '预览层应加载图片 blob 地址');
  const closeBtn = imgview.querySelector('.close');
  assert.ok(closeBtn, '预览层应提供叉叉关闭按钮');
  shadowEl.fire('click', closeBtn);
  assert.ok(imgview.hidden, '点击叉叉应退出预览');
  shadowEl.fire('click', eyeBtns[0]);
  assert.ok(!imgview.hidden, '再次点击小眼睛应重新打开预览');
  shadowEl.fire('click', imgview);
  assert.ok(imgview.hidden, '点击预览层遮罩应关闭');

  // 4. 类型切换原位补丁：结构区替换、整树不重建（标题节点对象保持同一引用）
  const titleEl = shadowEl.querySelector('#qsbtTicketTitle');
  const typeSel = shadowEl.querySelector('#qsbtIssueType');
  assert.ok(!typeSel.disabled, '类型下拉初始应可用');
  typeSel.value = 'ENVIRONMENT_EXCEPTION';
  shadowEl.fire('change', typeSel);
  await drain();
  assert.ok(shadowEl.querySelector('#qsbtDesktop'), '环境异常应经原位补丁显示云电脑下拉');
  assert.ok(shadowEl.querySelector('#qsbtTicketTitle') === titleEl, '类型切换不应整树重绘（标题节点保持原引用）');
  assert.ok(!shadowEl.querySelector('#qsbtIssueType').disabled, '负责人加载完成后类型下拉应恢复可用');

  // 5. 切到连接器开发 → 平台信息区块
  typeSel.value = 'CONNECTOR_DEVELOPMENT';
  shadowEl.fire('change', typeSel);
  await drain();
  assert.ok(shadowEl.querySelector('#qsbtMainPlatform'), '连接器开发应显示主平台下拉');
  assert.ok(!shadowEl.querySelector('#qsbtDesktop'), '连接器开发不应再显示云电脑下拉');

  // 6. 关闭弹窗 → 图片预览 blob URL 回收
  shadowEl.fire('click', shadowEl.querySelector('[data-a="close"]'));
  await drain();
  assert.ok(revokedUrls.includes('blob:mock-1'), '关闭弹窗应回收图片预览 blob URL');
});

test('运维系统端：同步 localStorage 登录态并按工单号直达详情URL', async () => {
  const gmStore = {};
  const loc = { hostname: 'dep-cloud-fe-ops.ii-ai.tech', pathname: '/tickets', search: '', href: 'https://dep-cloud-fe-ops.ii-ai.tech/tickets' };
  const tail = {
    children: [],
    listeners: {},
    querySelector: sel => (sel === '.qsb-ops-jump' ? tail.children.find(c => c.className === 'qsb-ops-jump') || null : null),
    appendChild(c) { tail.children.push(c); return c; },
    insertBefore(c) { tail.children.push(c); return c; }
  };
  let jumpInputEl, jumpBtnEl, jumpMsgEl;
  const makeOpsEl = tag => {
    const ls = {};
    const el = {
      tagName: String(tag).toUpperCase(),
      style: {},
      className: '',
      value: '',
      textContent: '',
      disabled: false,
      addEventListener: (t, fn) => { (ls[t] ||= []).push(fn); },
      click: () => (ls.click || []).forEach(fn => fn()),
      querySelector: sel => {
        if (sel === '.qsb-ops-jump-input') return jumpInputEl;
        if (sel === '.qsb-ops-jump-btn') return jumpBtnEl;
        if (sel === '.qsb-ops-jump-msg') return jumpMsgEl;
        return null;
      }
    };
    Object.defineProperty(el, 'innerHTML', {
      set() {
        jumpInputEl = makeOpsEl('input');
        jumpBtnEl = makeOpsEl('button');
        jumpMsgEl = makeOpsEl('span');
      }
    });
    return el;
  };
  const timers = [];
  const doc = {
    readyState: 'complete',
    visibilityState: 'visible',
    head: { appendChild() {} },
    body: { appendChild() {} },
    documentElement: { appendChild() {} },
    getElementById: () => null,
    createElement: makeOpsEl,
    querySelector: sel => (sel === '.ticket-query-tail' ? tail : null),
    querySelectorAll: () => [],
    addEventListener() {}
  };
  const localMap = { ops_token: '2094965593290600449.abc', ops_userId: '2094965593290600449', ops_account: '青藤', ops_name: '青藤' };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    location: loc,
    document: doc,
    localStorage: { getItem: k => localMap[k] ?? null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    GM_getValue: (k, fb) => (k in gmStore ? gmStore[k] : fb),
    GM_setValue: (k, v) => { gmStore[k] = v; },
    GM_deleteValue: k => delete gmStore[k],
    fetch: async (_url, opts) => {
      const body = JSON.parse(opts.body || '{}');
      assert.equal(body.createStartDate, '2026-11-27');
      assert.equal(body.createEndDate, '2026-11-27');
      return {
        json: async () => ({
          success: true,
          bizData: {
            total: '1',
            records: [{ id: '2126322673905643522', orderNo: 'WO202611272230052813746' }]
          }
        })
      };
    },
    MutationObserver: class { observe() {} disconnect() {} },
    URLSearchParams,
    setTimeout: fn => { timers.push(fn); return timers.length; },
    clearTimeout() {},
    setInterval() { return 1; },
    clearInterval() {},
    addEventListener() {},
    removeEventListener() {}
  };
  sandbox.window = sandbox;

  vm.runInContext(SRC, vm.createContext(sandbox));
  while (timers.length) timers.shift()();

  assert.equal(gmStore.qsb_ops_session_v1?.token, '2094965593290600449.abc', '运维页应自动同步 ops_token 到 GM 存储');
  assert.ok(jumpInputEl && jumpBtnEl, '运维页顶部应挂载工单号直达控件');

  jumpInputEl.value = 'WO202611272230052813746';
  jumpBtnEl.click();
  for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r));

  assert.equal(
    loc.href,
    'https://dep-cloud-fe-ops.ii-ai.tech/tickets?workOrderId=2126322673905643522&from=message',
    '按 WO 工单号查询后应跳转到对应工单详情 URL'
  );
});

test('提工单：activeRunDate 按完整类名 token 识别选中日期页签，不被 Tailwind 悬停类 FE7039 子串误导', () => {
  // 从源码提取函数体单独验证（activeRunDate 依赖 tkClean，均为纯 DOM 读取）
  const extractFn = name => {
    const start = SRC.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `源码中应存在 function ${name}`);
    let i = SRC.indexOf('{', start), depth = 0, end = -1;
    for (; i < SRC.length; i++) {
      if (SRC[i] === '{') depth++;
      else if (SRC[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
    }
    assert.ok(end > start, `function ${name} 括号配平失败`);
    return SRC.slice(start, end);
  };
  const code = `${extractFn('tkClean')}\n${extractFn('activeRunDate')}`;

  const makeSpan = (text, cls, parentCls = '') => ({
    textContent: text,
    className: cls,
    parentElement: cls === undefined ? null : { className: parentCls }
  });
  const HOVER = 'group-hover/date:text-[#FE7039]';
  const TAB_PARENT = 'group/date relative h-[28px] p-2 cursor-pointer shrink-0 flex items-center';
  const makeTabs = dates => dates.map(d => {
    const selected = d.selected;
    return makeSpan(d.date, selected ? `${HOVER} text-[#FE7039]` : HOVER, TAB_PARENT);
  });

  const runWith = spans => {
    const sandbox = {
      document: { querySelectorAll: sel => (sel === 'span' ? spans : []) }
    };
    vm.runInContext(code, vm.createContext(sandbox));
    return sandbox.activeRunDate ? sandbox.activeRunDate() : vm.runInContext('activeRunDate()', vm.createContext(sandbox));
  };

  // 场景1：页签声明提升后选中的是最后一个（真实页面 2026-11-28），旧行为会误返回第一个
  const tabs = ['2026-11-14', '2026-11-15', '2026-11-28'].map((date, idx, arr) => ({
    date, selected: idx === arr.length - 1
  }));
  assert.equal(runWith(makeTabs(tabs)), '2026-11-28', '应识别真正选中的最后一个日期页签，而非第一个');

  // 场景2：选中页签位于中间
  const tabsMid = ['2026-11-14', '2026-11-20', '2026-11-28'].map((date, idx) => ({ date, selected: idx === 1 }));
  assert.equal(runWith(makeTabs(tabsMid)), '2026-11-20', '应识别中间位置的选中页签');

  // 场景3：无选中态（FE7039 仅出现在悬停类里）应返回空串，走行开始时间兜底
  const tabsNone = ['2026-11-14', '2026-11-28'].map(date => ({ date, selected: false }));
  assert.equal(runWith(makeTabs(tabsNone)), '', '无激活页签时应返回空串交给 startTime 兜底');

  // 场景4：传统 antd 父级 active 类仍可识别
  const antTabs = [
    makeSpan('2026-11-14', '', 'ant-tabs-tab'),
    makeSpan('2026-11-28', '', 'ant-tabs-tab ant-tabs-tab-active')
  ];
  assert.equal(runWith(antTabs), '2026-11-28', '父级 ant-tabs-tab-active 子串匹配应保持兼容');
});

test('一键提工单：采集经 work/list 展开执行订单内 RPA 失败 work，成功 work 不放大请求', async () => {
  const gmStore = {
    qsb_ops_session_v1: { token: 'ops-tok-3', userId: '2094965593290600449', account: '青藤', name: '青藤', syncedAt: Date.now() }
  };
  const gmRequests = [];
  const portalRequests = [];
  const { makeNode, setRoot } = createWizardNodeFactory();
  const timers = [];
  const drain = async (limit = 400) => {
    for (let i = 0; i < limit && timers.length; i++) {
      timers.shift()();
      await new Promise(r => setImmediate(r));
    }
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
  };
  const today = localYmd();

  const body = makeNode('body');
  setRoot(body);
  const table = makeNode('div'); table.className = 'ant-table';
  const thead = makeNode('div'); thead.className = 'ant-table-thead';
  ['计划名称', '店铺', '取数执行', '最近运行开始时间', '操作'].forEach(h => {
    const th = makeNode('th'); th.textContent = h; thead.appendChild(th);
  });
  const tbody = makeNode('div'); tbody.className = 'ant-table-tbody';
  const row = makeNode('tr'); row.className = 'ant-table-row';
  row.setAttribute('data-row-key', 'aab766b3928a6912e2a53cf215c41656');
  ['042抖音旗舰计划', 'DP-官方旗舰店', '运行失败1', `${today} 09:41:00`, ''].forEach((txt, idx) => {
    const td = makeNode('td');
    if (idx === 4) {
      const a = makeNode('a'); a.textContent = '运行详情';
      td.appendChild(a);
      td.textContent = '运行详情';
    } else {
      td.textContent = txt;
    }
    row.appendChild(td);
  });
  tbody.appendChild(row);
  table.appendChild(thead);
  table.appendChild(tbody);
  body.appendChild(table);

  const doc = {
    readyState: 'complete',
    title: '广州凯乐石运动科技有限公司',
    cookie: 'SHIZAI_DIGITAL_EMPLOYEE_PORTAL_USER_TOKEN=portal-tok',
    body,
    head: makeNode('head'),
    documentElement: (() => { const html = makeNode('html'); html.appendChild = c => { body.appendChild(c); return c; }; return html; })(),
    getElementById: id => body.querySelector('#' + id),
    createElement: tag => makeNode(tag),
    querySelector: sel => (sel === '.ant-table' ? table : body.querySelector(sel)),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener() { },
    removeEventListener() { }
  };

  const pageWinObj = {
    XMLHttpRequest: class { open() { } setRequestHeader() { } send() { } addEventListener() { } },
    fetch: async (url, init) => {
      let json = { code: '10000', bizData: {} };
      const u = String(url);
      const reqBody = (() => { try { return JSON.parse(init && init.body || '{}'); } catch (_) { return {}; } })();
      portalRequests.push({ url: u, body: reqBody });
      if (u.includes('/job/record/detail/new')) {
        if (reqBody.dateTime === today) {
          json = {
            code: '10000',
            bizData: {
              records: [{
                exeOrderUuid: 'exe-9', workUuid: 'work-main', planName: '042抖音旗舰计划',
                storeName: 'DP-官方旗舰店', startTime: `${today} 09:41:00`, endTime: `${today} 09:51:00`
              }]
            }
          };
        } else {
          json = { code: '10000', bizData: { records: [] } };
        }
      } else if (u.includes('/job/record/work/list')) {
        json = {
          code: '10000',
          bizData: [
            { workUuid: 'work-main', rpaStatus: 5, shopName: 'DP-官方旗舰店' },
            { workUuid: 'work-fail', rpaStatus: 3, shopName: 'DP-旗舰店B店' }
          ]
        };
      } else if (u.includes('/work/result/new')) {
        const results = reqBody.workUuid === 'work-fail'
          ? [{
              appName: '抖店商家后台-体验分', blockName: '取数流程块', shopName: 'DP-旗舰店B店',
              errCode: '2001', errMessage: '平台数据暂未更新-请您稍后重试', description: '2001#平台数据暂未更新#详情',
              dbStatus: '3', workUuid: 'work-fail', executeOrderUuid: 'exe-9', startTime: `${today} 09:45:00`
            }]
          : [{
              appName: '抖店商家后台-体验分', blockName: '登录流程块', shopName: 'DP-官方旗舰店',
              errCode: '0000', errMessage: '成功', description: '', dbStatus: '2',
              workUuid: 'work-main', executeOrderUuid: 'exe-9', startTime: `${today} 09:42:00`
            }];
        json = { code: '10000', bizData: { output: { result: results } } };
      }
      return { ok: true, json: async () => json, clone: () => ({ json: async () => json }) };
    },
    history: { pushState(_s, _t, u) { if (u) loc.pathname = u; }, replaceState(_s, _t, u) { if (u) loc.pathname = u; } },
    addEventListener() { }
  };
  const loc = { hostname: 'dep.ai-indeed.com', pathname: '/mallQuan/taskExecuteManagementV2', search: '?tenantId=1812751274640736258' };

  const sandbox = {
    console: { log() { }, warn() { }, error() { }, info() { } },
    location: loc,
    document: doc,
    unsafeWindow: pageWinObj,
    XMLHttpRequest: pageWinObj.XMLHttpRequest,
    fetch: pageWinObj.fetch,
    history: pageWinObj.history,
    navigator: { clipboard: { writeText: async () => { } } },
    sessionStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    localStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    GM_getValue: (k, fb) => (k in gmStore ? gmStore[k] : fb),
    GM_setValue: (k, v) => { gmStore[k] = v; },
    GM_deleteValue: k => { delete gmStore[k]; },
    GM_openInTab: () => { },
    GM_xmlhttpRequest: opts => {
      const payload = JSON.parse(opts.data || '{}');
      gmRequests.push({ url: opts.url, payload });
      let res = { success: true, bizData: {} };
      if (opts.url.includes('/work-order/meta')) {
        res = { success: true, bizData: { issueTypes: [{ value: 'DATA_EXECUTION_EXCEPTION', label: '取数执行异常' }], priorities: [{ value: 'MEDIUM', label: '中' }] } };
      } else if (opts.url.includes('/create/assignees')) {
        res = { success: true, bizData: [{ type: 'USER', userId: '2094977308468211714', deptId: '3', label: 'L2工单组（国内）' }] };
      } else if (opts.url.includes('/create/tenants')) {
        res = { success: true, bizData: [{ tenantId: '1812751274640736258', label: '广州凯乐石运动科技有限公司' }] };
      } else if (opts.url.includes('/create/connectors')) {
        res = { success: true, bizData: [{ connectorId: 'conn-1', label: '抖店商家后台-体验分' }] };
      } else if (opts.url.includes('/create/stores')) {
        res = { success: true, bizData: [{ storeId: 'store-B', storeName: 'DP-旗舰店B店' }] };
      } else if (opts.url.includes('/create/works')) {
        res = { success: true, bizData: [] };
      } else if (opts.url.includes('/work-order/create')) {
        res = { success: true, bizData: { id: '2126999000000000002', orderNo: 'WO202611281000000000002' } };
      }
      opts.onload({ status: 200, responseText: JSON.stringify(res) });
    },
    MutationObserver: class { observe() { } disconnect() { } },
    Headers: class { get() { return null; } },
    FormData: class { constructor() { this.items = []; } append(k, v) { this.items.push([k, v]); } },
    AbortController: class { constructor() { this.signal = { aborted: false }; } abort() { } },
    NodeFilter: { SHOW_TEXT: 4 },
    URLSearchParams,
    URL,
    TextEncoder,
    Blob: class { },
    setTimeout: (fn, ms = 0) => { timers.push(fn); return timers.length; },
    clearTimeout() { },
    setInterval() { return 1; },
    clearInterval() { },
    addEventListener() { },
    removeEventListener() { },
    alert() { }
  };
  sandbox.window = { open: () => { }, addEventListener() { }, removeEventListener() { } };

  vm.runInContext(SRC, vm.createContext(sandbox));
  await drain();

  const rowBtn = row.querySelector('.qsb-ticket-btn');
  assert.ok(rowBtn, '任务行应注入工单按钮');
  rowBtn.click();
  await drain();

  // 1. 采集阶段：必须经 work/list 展开执行订单
  const workListReq = portalRequests.find(r => r.url.includes('/job/record/work/list'));
  assert.ok(workListReq, '应请求 /job/record/work/list 展开执行订单内的全部 work');
  assert.equal(workListReq.body.exeOrderUuid, 'exe-9', 'work/list 应携带执行订单 exeOrderUuid');

  const resultReqs = portalRequests.filter(r => r.url.includes('/work/result/new'));
  assert.deepEqual(
    resultReqs.map(r => r.body.workUuid).sort(),
    ['work-fail', 'work-main'],
    '应查询记录级主 work 与 RPA 失败 work 的结果'
  );

  // 2. 默认填写：报错应来自真正失败的 work-fail（而非主 work 的成功/巡检噪音）
  const hostEl = body.querySelector('#qsb-ticket-root');
  assert.ok(hostEl, '应创建 Shadow DOM 宿主');
  const shadowEl = hostEl.shadowRoot;
  const title = shadowEl.querySelector('#qsbtTicketTitle');
  assert.ok(title, '应进入编辑步并渲染标题');
  assert.equal(title.value, '抖店商家后台-体验分｜平台数据暂未更新-请您稍后重试', '标题应取 RPA 失败 work 的连接器与报错');
  assert.equal(shadowEl.querySelector('#qsbtDescription').value, '2001#平台数据暂未更新#详情', '描述应默认带入失败 work 的运行详情');

  // 3. Work 目录应包含主 work 与失败 work（runRecords 合并），且默认勾选失败 work
  const workInputs = shadowEl.querySelectorAll('input[name="qsbtWorkItem"]');
  assert.deepEqual(
    workInputs.map(el => el.getAttribute('value')).sort(),
    ['work-fail', 'work-main'],
    'Work 候选应来自 work/list 展开的全量 work'
  );
  const checkedWorks = shadowEl.querySelectorAll('input[name="qsbtWorkItem"]:checked').map(el => el.getAttribute('value'));
  assert.deepEqual(checkedWorks, ['work-fail'], '应默认勾选 RPA 失败 work');

  // 4. 店铺默认勾选失败 work 所属店铺，且提交 payload 关联正确
  const checkedStores = shadowEl.querySelectorAll('input[name="qsbtStoreItem"]:checked').map(el => el.getAttribute('value'));
  assert.deepEqual(checkedStores, ['store-B'], '应默认勾选失败 work 所属店铺');

  shadowEl.fire('click', shadowEl.querySelector('[data-a="submit-review"]'));
  await drain();
  const createReq = gmRequests.find(r => r.url.endsWith('/work-order/create'));
  assert.ok(createReq, '应发出建单请求');
  assert.deepEqual(
    createReq.payload.workItems,
    [{ workUuid: 'work-fail', executeOrderUuid: 'exe-9', storeIds: ['store-B'] }],
    'workItems 应指向失败 work 及其店铺'
  );

  // 5. teardown 清理
  pageWinObj.history.pushState({}, '', '/mallQuan/otherPage');
  await drain();
  assert.equal(body.querySelector('#qsb-ticket-root'), null, 'teardown 应移除向导宿主');
});

// ═══ 四档优先级进度条 ═══
test('四档优先级进度条：吸附边界、档位插值与缓动采样', () => {
  const env = createEnv();
  env.boot();
  const ps = env.ctx.__QSBT_TICKET__.prioritySlider;
  assert.ok(ps, '应导出进度条纯函数集');

  // 吸附：停靠点 0 / 1/3 / 2/3 / 1，边界在 1/6、1/2、5/6
  assert.equal(ps.snap(0), 'low');
  assert.equal(ps.snap(0.16), 'low');
  assert.equal(ps.snap(0.17), 'medium');
  assert.equal(ps.snap(0.34), 'medium');
  assert.equal(ps.snap(0.5), 'high');
  assert.equal(ps.snap(0.66), 'high');
  assert.equal(ps.snap(0.67), 'high');
  assert.equal(ps.snap(0.83), 'high');
  assert.equal(ps.snap(0.84), 'urgent');
  assert.equal(ps.snap(1), 'urgent');
  assert.equal(ps.snap(-2), 'low', '越界应钳制到 low');
  assert.equal(ps.snap(9), 'urgent', '越界应钳制到 urgent');

  // 插值：medium↔high 中点，位置与颜色同时插值（3-stop 档以中点补位无平色带）
  const mix = ps.mix(0.5);
  assert.equal(mix.index, 1);
  assert.ok(Math.abs(mix.t - 0.5) < 1e-9);
  assert.equal(mix.count, 30, '粒子密度应线性插值 26→34 中点 30');
  assert.equal(JSON.stringify(mix.tint), JSON.stringify([255, 248, 228]), '粒子 RGB 色调应跨档平滑过渡');
  assert.equal(JSON.stringify(mix.stops[0].c), JSON.stringify([172, 209, 107]), '首 stop 颜色应取两档中点');
  assert.ok(Math.abs(mix.stops[1].p - 5 / 12) < 1e-9, 'stop 位置应同时插值');
  assert.ok(Math.abs(mix.stops[2].p - 7 / 12) < 1e-9, 'stop 位置应同时插值');

  // 任意 p 下 stops 位置保持单调（防渐变反转）
  for (const pv of [0.1, 0.3, 0.5, 0.7, 0.9, 1]) {
    const m = ps.mix(pv);
    for (let k = 1; k < 4; k++) {
      assert.ok(m.stops[k].p >= m.stops[k - 1].p - 1e-9, `stops 位置应单调 @p=${pv}`);
    }
  }

  // 缓动：cubic-bezier(0.22,1,0.36,1) 端点精确、单调、不越界
  assert.equal(ps.ease(0), 0);
  assert.equal(ps.ease(1), 1);
  assert.ok(ps.ease(0.5) > 0.7 && ps.ease(0.5) < 1, 'ease(0.5) 应接近但不越过 1');
  assert.ok(ps.ease(0.25) < ps.ease(0.5) && ps.ease(0.5) < ps.ease(0.75), 'ease 应单调递增');

  // 紧急档外置环绕弓形跃弧 + 3D 斜向跨面缠绕弧几何校验：零自由分叉、起止点锚定 n=0、外扩 2~5px、炽金热芯 #FDE047/#FFE066
  const endX = 285;
  const r = 6;
  let seed = 42;
  const prng = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  let sawGoldA = false, sawGoldB = false;
  for (let i = 0; i < 30; i++) {
    const zone = ['top', 'bottom', 'cap', 'any'][i % 4];
    const arc = ps.buildArc(endX, { zone, rng: prng });
    assert.equal(arc.startN, 0, '外缘跃弧起点必须锚定在胶囊外轮廓 n=0');
    assert.equal(arc.endN, 0, '外缘跃弧终点必须锚定在胶囊外轮廓 n=0');
    assert.equal(arc.forks, undefined, '不得生成向白底伸出的自由分叉');
    assert.ok(arc.minN >= 0, `贴壁跃弧不得向轨道内侧塌陷（minN=${arc.minN}）`);
    assert.ok(arc.maxN >= 2 && arc.maxN <= 5 + 1e-9, `外扩峰值必须严格控制在 2~5px，实际 ${arc.maxN}`);
    assert.ok(arc.coreWidth >= 0.85 && arc.coreWidth <= 1.0, `炽金热芯线宽应在 0.85~1.0px，实际 ${arc.coreWidth}`);
    if (arc.coreRgb[0] === 253 && arc.coreRgb[1] === 224 && arc.coreRgb[2] === 71) sawGoldA = true;
    if (arc.coreRgb[0] === 255 && arc.coreRgb[1] === 224 && arc.coreRgb[2] === 102) sawGoldB = true;
    if (zone === 'cap') {
      assert.ok(arc.pts.some(pt => pt[0] < 16 + r), 'cap 槽位必须 100% 绕行左端半圆弧');
    }
  }
  assert.ok(sawGoldA && sawGoldB, '顶层电芯应覆盖 #FDE047 与 #FFE066 炽金热芯');

  // 3D 斜向跨面缠绕弧：起止分别位于上缘外侧 1~3px（y∈[13,15]）与下缘外侧 1~3px（y∈[29,31]）
  for (let i = 0; i < 10; i++) {
    const wrap = ps.buildWrapArc(endX, { rng: prng });
    assert.ok(wrap.topOut >= 1 && wrap.topOut <= 3, `上缘外扩应在 1~3px，实际 ${wrap.topOut}`);
    assert.ok(wrap.botOut >= 1 && wrap.botOut <= 3, `下缘外扩应在 1~3px，实际 ${wrap.botOut}`);
    const ys = [wrap.pts[0][1], wrap.pts[wrap.pts.length - 1][1]].sort((a, b) => a - b);
    assert.ok(ys[0] >= 13 && ys[0] <= 15, `斜跨缠绕弧上端点应在上缘外侧 1~3px，实际 y=${ys[0]}`);
    assert.ok(ys[1] >= 29 && ys[1] <= 31, `斜跨缠绕弧下端点应在下缘外侧 1~3px，实际 y=${ys[1]}`);
  }

  // 紧急档绘制契约：无内部 clip、正常 source-over 三层炽金电浆（4.5+blur7 → 2.0 #FF1744 → 0.85~1.0 #FDE047/#FFE066）、端点渐隐 + 满档对齐
  const strokeLog = [];
  const fillWidths = [];
  let clipCount = 0;
  const makeMockCtx = isTrack => ({
    globalCompositeOperation: 'source-over',
    lineWidth: 1,
    shadowBlur: 0,
    shadowColor: '',
    strokeStyle: '',
    fillStyle: '',
    globalAlpha: 1,
    lineJoin: 'miter',
    miterLimit: 10,
    lineCap: 'butt',
    save() { this._saved = this.globalCompositeOperation; },
    restore() { if (this._saved) this.globalCompositeOperation = this._saved; },
    setTransform() { },
    clearRect() { },
    beginPath() { this._pts = 0; },
    moveTo() { this._pts++; },
    lineTo() { this._pts++; },
    closePath() { },
    rect() { },
    clip() { if (!isTrack) clipCount++; },
    arc() { },
    fill() { },
    fillRect(_x, _y, w) { if (isTrack) fillWidths.push(w); },
    createLinearGradient() { return { addColorStop() { } }; },
    stroke() {
      if (isTrack) return;
      strokeLog.push({
        op: this.globalCompositeOperation,
        lw: this.lineWidth,
        blur: this.shadowBlur,
        style: this.strokeStyle,
        pts: this._pts
      });
    }
  });
  const rafQueue = [];
  const origRaf = env.ctx.requestAnimationFrame;
  const origCreateEl = env.ctx.document.createElement;
  env.ctx.requestAnimationFrame = fn => { rafQueue.push(fn); return rafQueue.length; };
  const trackCtx = makeMockCtx(true);
  const arcCtxMock = makeMockCtx(false);
  const mount = { appendChild() { } };
  let thumbNode = null;
  env.ctx.document.createElement = () => {
    /* 模拟 qsbtRise 入场 scale(.985)：offsetWidth=300 而 getBoundingClientRect().width=295.5 */
    const trk = { offsetWidth: 300, clientWidth: 300, getBoundingClientRect: () => ({ left: 0, width: 295.5, height: 12 }) };
    const c1 = { width: 0, height: 0, getContext: () => trackCtx };
    const c2 = { width: 0, height: 0, getContext: () => arcCtxMock };
    thumbNode = { style: {}, setAttribute() { }, addEventListener() { }, removeEventListener() { } };
    const map = { '.qsbt-ps-track': trk, '.qsbt-ps-canvas': c1, '.qsbt-ps-arc-canvas': c2, '.qsbt-ps-thumb': thumbNode };
    return {
      className: '',
      innerHTML: '',
      style: {},
      setAttribute() { },
      addEventListener() { },
      removeEventListener() { },
      remove() { },
      querySelector: sel => map[sel] || null
    };
  };
  try {
    const inst = ps.create({ mount, value: 'high' });
    inst.setValue('urgent', { animate: false });
    assert.equal(thumbNode.style.transform, 'translateX(287px)', '满档滑块右缘应与 300px 轨道严丝合缝（不受 scale(.985) 缩窄 4px 影响）');
    assert.equal(fillWidths[fillWidths.length - 1], 300, '满档 p=1 填充应延伸至 300px 右端消除任何灰底尾巴');
    // 手动推进 25 帧（每帧 30ms，总计 750ms），确认外置无裁切、三层炽金电浆、端点渐隐与常驻 3~5 条电弧（含机动斜跨槽）
    let now = 100;
    let renderedFrames = 0;
    let sawWrapFrame = false;
    for (let f = 0; f < 25 && rafQueue.length; f++) {
      strokeLog.length = 0;
      const fn = rafQueue.shift();
      fn(now);
      now += 30;
      if (strokeLog.length) {
        renderedFrames++;
        assert.ok(strokeLog.every(s => s.op === 'source-over'), '外置电弧应采用正常 source-over 合成');
        assert.ok(strokeLog.every(s => !s.style.startsWith('rgba(255,255,255,') && !s.style.startsWith('rgba(255,245,247,')), '不得使用纯白芯导致白底空心管');
        /* 每条电弧的中段连续折线（pts >= 5）对应 3 层各 1 次主描边 */
        const bodyL1 = strokeLog.filter(s => s.pts >= 5 && s.lw === 4.5 && s.blur === 7 && s.style.startsWith('rgba(255,23,68,'));
        const bodyL2 = strokeLog.filter(s => s.pts >= 5 && s.lw === 2 && s.blur === 0 && s.style.startsWith('rgba(255,23,68,'));
        const bodyL3 = strokeLog.filter(s => s.pts >= 5 && s.lw >= 0.85 && s.lw <= 1.0 && s.blur === 0 && (s.style.startsWith('rgba(253,224,71,') || s.style.startsWith('rgba(255,224,102,')));
        assert.ok(bodyL1.length >= 3 && bodyL1.length <= 5, `每帧应常驻 3~4 段外缘跃弧（含机动斜跨槽最多 5 段），第 ${f} 帧为 ${bodyL1.length}`);
        assert.equal(bodyL2.length, bodyL1.length, '中层 #FF1744 主干数应与底层红晕一致');
        assert.equal(bodyL3.length, bodyL1.length, '顶层炽金热芯数应与底层红晕一致');
        /* 斜跨缠绕弧（depth=3 → 中段 5 顶点）出现检验 */
        if (bodyL1.some(s => s.pts === 5)) sawWrapFrame = true;
      }
    }
    assert.ok(renderedFrames >= 23, `应持续连续渲染无空窗（有效帧 ${renderedFrames}）`);
    assert.equal(clipCount, 0, '外置环绕电弧不应被内部胶囊 clip 裁切');
    assert.ok(sawWrapFrame, '机动槽位应偶发生成斜向跨面缠绕弧营造 3D 环绕立体感');
    inst.destroy();
  } finally {
    env.ctx.requestAnimationFrame = origRaf;
    env.ctx.document.createElement = origCreateEl;
  }
});

test('四档优先级进度条：编辑步挂载同步、点击/拖拽提交分离、重绘复用与 teardown 清理', async () => {
  const gmStore = {
    qsb_ops_session_v1: { token: 'ops-tok-ps', userId: '2094965593290600449', account: '青藤', name: '青藤', syncedAt: Date.now() }
  };
  const gmRequests = [];
  const { makeNode, setRoot } = createWizardNodeFactory();
  const timers = [];
  const drain = async (limit = 400) => {
    for (let i = 0; i < limit && timers.length; i++) {
      timers.shift()();
      await new Promise(r => setImmediate(r));
    }
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
  };
  /* 向导打开/重绘由微任务推进，编辑步的 raf 挂载钩子常在 drain 尾随 yield 期间
     才入队，需再跑一轮 drain 才会执行——settle = 连续多轮 drain 直至静止 */
  const settle = async (rounds = 4) => { for (let i = 0; i < rounds; i++) await drain(); };
  const today = localYmd();

  const body = makeNode('body');
  setRoot(body);
  const head = makeNode('head');
  const accountEl = makeNode('span');
  accountEl.className = 'account-name___cklle';
  accountEl.textContent = '运维_青藤';
  body.appendChild(accountEl);

  const table = makeNode('div'); table.className = 'ant-table';
  const thead = makeNode('div'); thead.className = 'ant-table-thead';
  ['计划名称', '店铺', '取数执行', '最近运行开始时间', '操作'].forEach(h => {
    const th = makeNode('th'); th.textContent = h; thead.appendChild(th);
  });
  const tbody = makeNode('div'); tbody.className = 'ant-table-tbody';
  const row = makeNode('tr'); row.className = 'ant-table-row';
  row.setAttribute('data-row-key', '9805e731c6ffc46d4fdd58f3cc44cc5b');
  ['033抖音千川推广任务-默认', 'DP-狂想登山专卖店-鞋类', '运行失败', `${today} 09:41:00`, ''].forEach((txt, idx) => {
    const td = makeNode('td');
    if (idx === 4) {
      const a = makeNode('a'); a.textContent = '运行详情';
      td.appendChild(a);
      td.textContent = '运行详情';
    } else {
      td.textContent = txt;
    }
    row.appendChild(td);
  });
  tbody.appendChild(row);
  table.appendChild(thead);
  table.appendChild(tbody);
  body.appendChild(table);

  const doc = {
    readyState: 'complete',
    title: '广州凯乐石运动科技有限公司',
    cookie: 'SHIZAI_DIGITAL_EMPLOYEE_PORTAL_USER_TOKEN=portal-tok',
    body,
    head,
    documentElement: (() => { const html = makeNode('html'); html.appendChild = c => { body.appendChild(c); return c; }; return html; })(),
    getElementById: id => body.querySelector('#' + id) || head.querySelector('#' + id),
    createElement: tag => makeNode(tag),
    querySelector: sel => (sel === '.ant-table' ? table : body.querySelector(sel)),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener() { },
    removeEventListener() { }
  };

  const pageWinObj = {
    XMLHttpRequest: class { open() { } setRequestHeader() { } send() { } addEventListener() { } },
    fetch: async url => {
      let json = { code: '10000', bizData: {} };
      if (String(url).includes('/job/record/detail/new')) {
        json = {
          code: '10000',
          bizData: {
            records: [{
              exeOrderUuid: 'exe-1', workUuid: 'work-1', planName: '033抖音千川推广任务-默认',
              storeName: 'DP-狂想登山专卖店-鞋类', startTime: `${today} 09:41:00`, endTime: `${today} 09:51:00`
            }]
          }
        };
      } else if (String(url).includes('/work/result/new')) {
        json = {
          code: '10000',
          bizData: {
            output: {
              result: [{
                appName: '巨量千川-直播明细', blockName: '登录流程块', shopName: 'DP-狂想登山专卖店-鞋类',
                errCode: '3101', errMessage: '页面元素可能改版，正在排查中', description: '3101#超时详情',
                dbStatus: '3', workUuid: 'work-1', executeOrderUuid: 'exe-1', startTime: `${today} 09:42:00`
              }]
            }
          }
        };
      }
      return { ok: true, json: async () => json, clone: () => ({ json: async () => json }) };
    },
    history: { pushState(_s, _t, u) { if (u) loc.pathname = u; }, replaceState(_s, _t, u) { if (u) loc.pathname = u; } },
    addEventListener() { }
  };
  const loc = { hostname: 'dep.ai-indeed.com', pathname: '/mallQuan/taskExecuteManagementV2', search: '?tenantId=1812751274640736258' };

  const sandbox = {
    console: { log() { }, warn() { }, error() { }, info() { } },
    location: loc,
    document: doc,
    unsafeWindow: pageWinObj,
    XMLHttpRequest: pageWinObj.XMLHttpRequest,
    fetch: pageWinObj.fetch,
    history: pageWinObj.history,
    navigator: { clipboard: { writeText: async () => { } } },
    sessionStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    localStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    GM_getValue: (k, fb) => (k in gmStore ? gmStore[k] : fb),
    GM_setValue: (k, v) => { gmStore[k] = v; },
    GM_deleteValue: k => { delete gmStore[k]; },
    GM_openInTab: () => { },
    GM_xmlhttpRequest: opts => {
      if (opts.url.includes('/work/file/upload')) {
        gmRequests.push({ url: opts.url, payload: { isFormData: true } });
        opts.onload({ status: 200, responseText: JSON.stringify({ success: true, bizData: 'file-999' }) });
        return;
      }
      const payload = JSON.parse(opts.data || '{}');
      gmRequests.push({ url: opts.url, payload });
      let res = { success: true, bizData: {} };
      if (opts.url.includes('/work-order/meta')) {
        res = {
          success: true,
          bizData: {
            issueTypes: [
              { value: 'DATA_EXECUTION_EXCEPTION', label: '取数执行异常' },
              { value: 'ENVIRONMENT_EXCEPTION', label: '环境异常' },
              { value: 'OTHER', label: '其他' }
            ],
            priorities: [{ value: 'MEDIUM', label: '中' }]
          }
        };
      } else if (opts.url.includes('/create/assignees')) {
        res = {
          success: true,
          bizData: [
            { type: 'DEPT', deptId: '3', label: '工单运维' },
            { type: 'USER', userId: '2094977308468211714', deptId: '3', label: 'L2工单组（国内）' }
          ]
        };
      } else if (opts.url.includes('/create/tenants')) {
        res = { success: true, bizData: [{ tenantId: '1812751274640736258', label: '广州凯乐石运动科技有限公司' }] };
      } else if (opts.url.includes('/create/connectors')) {
        res = { success: true, bizData: [{ connectorId: '1846545247451852801', label: '巨量千川-直播明细' }] };
      } else if (opts.url.includes('/create/stores')) {
        res = { success: true, bizData: [{ storeId: '2122530557786095628', storeName: 'DP-狂想登山专卖店-鞋类' }] };
      } else if (opts.url.includes('/create/works')) {
        res = { success: true, bizData: [{ workUuid: 'work-1', executeOrderUuid: 'exe-1' }] };
      }
      opts.onload({ status: 200, responseText: JSON.stringify(res) });
    },
    MutationObserver: class { observe() { } disconnect() { } },
    Headers: class { get() { return null; } },
    FormData: class { constructor() { this.items = []; } append(k, v) { this.items.push([k, v]); } },
    AbortController: class { constructor() { this.signal = { aborted: false }; } abort() { } },
    NodeFilter: { SHOW_TEXT: 4 },
    URLSearchParams,
    URL,
    TextEncoder,
    Blob: class { },
    setTimeout: (fn, ms = 0) => { timers.push(fn); return timers.length; },
    clearTimeout() { },
    setInterval() { return 1; },
    clearInterval() { },
    addEventListener() { },
    removeEventListener() { },
    alert() { }
  };
  sandbox.window = { open: () => { }, addEventListener() { }, removeEventListener() { } };

  vm.runInContext(SRC, vm.createContext(sandbox));
  await drain();

  const rowBtn = row.querySelector('.qsb-ticket-btn');
  assert.ok(rowBtn, '任务行操作列应注入工单按钮');
  rowBtn.click();
  await drain();
  await settle();

  const shadowEl = body.querySelector('#qsb-ticket-root').shadowRoot;
  const psApi = pageWinObj.__QSBT_TICKET__;

  // 1. 编辑步挂载：实例按隐藏域当前值初始化（组件自身默认 low 不生效）
  const inst = psApi.getPrioritySlider();
  assert.ok(inst, '编辑步应挂载四档优先级进度条实例');
  assert.equal(inst.getValue(), 'medium', '应按 #qsbtPriority 当前值 MEDIUM 无动画初始化而非组件默认 low');
  assert.equal(inst.el.getAttribute('data-level'), 'medium');
  assert.equal(shadowEl.querySelector('#qsbtPriority').value, 'MEDIUM');
  assert.ok(shadowEl.querySelector('.qsbt-ps-mount'), '渲染物化桩应提供挂载点');

  // 2. setValue 立即提交逻辑值（防快点提交漏传），桩环境动画帧随后自然停摆
  inst.setValue('urgent');
  assert.equal(shadowEl.querySelector('#qsbtPriority').value, 'URGENT', 'setValue 应同步写回隐藏域');
  assert.equal(inst.el.getAttribute('data-level'), 'urgent');
  await drain();
  assert.equal(timers.length, 0, '桩环境（无 canvas）动画帧应在 tween 结束后停摆');

  // 3. 点击 = 平滑 tween 到点击位置最近档位，抬起即提交
  const rootEl = inst.el;
  rootEl.dispatch('pointerdown', { clientX: 20, pointerId: 7, button: 0 });
  rootEl.dispatch('pointerup', { clientX: 156, pointerId: 7 });
  assert.equal(shadowEl.querySelector('#qsbtPriority').value, 'HIGH', '点击 66% 位置应立即提交 HIGH');
  assert.equal(rootEl.getAttribute('data-level'), 'high');
  await drain();

  // 4. 拖拽：≤4px 仍是点击意图；跨档实时预览不提交；抬起吸附提交
  inst.setValue('medium', { animate: false });
  assert.equal(shadowEl.querySelector('#qsbtPriority').value, 'MEDIUM');
  rootEl.dispatch('pointerdown', { clientX: 20, pointerId: 9, button: 0 });
  rootEl.dispatch('pointermove', { clientX: 24, pointerId: 9 });
  assert.equal(shadowEl.querySelector('#qsbtPriority').value, 'MEDIUM', '≤4px 位移不进入拖拽、不提交');
  rootEl.dispatch('pointermove', { clientX: 200, pointerId: 9 });
  assert.equal(shadowEl.querySelector('#qsbtPriority').value, 'MEDIUM', '拖拽中仅实时预览视觉，逻辑值不提前提交');
  assert.equal(rootEl.getAttribute('data-level'), 'medium', '拖拽中 data-level 保持已提交档位');
  rootEl.dispatch('pointerup', { clientX: 200, pointerId: 9 });
  assert.equal(shadowEl.querySelector('#qsbtPriority').value, 'URGENT', '抬起应吸附最近档位 URGENT');
  await drain();

  // 5. 类型切换原位补丁：issueType 变更不再整树重绘，实例对象与挂载节点均原位保持
  const instBefore = psApi.getPrioritySlider();
  const issueEl = shadowEl.querySelector('#qsbtIssueType');
  issueEl.value = 'OTHER';
  shadowEl.fire('change', issueEl);
  await drain();
  await settle();
  const instAfter = psApi.getPrioritySlider();
  assert.ok(instAfter && instAfter === instBefore, '类型切换应复用同一实例而非销毁重建');
  assert.equal(instAfter.el.parentElement.className, 'qsbt-ps-mount', '实例节点应保持挂载在优先级槽位');
  assert.equal(instAfter.getValue(), 'urgent', '复用实例不应重置档位');
  assert.equal(shadowEl.querySelector('#qsbtPriority').value, 'URGENT', '重绘后隐藏域应保留已提交值');

  // 6. 关闭重建：销毁后重开按隐藏域当前值初始化
  psApi.closeSheet();
  await drain();
  assert.equal(psApi.getPrioritySlider(), null, '离开编辑步应销毁实例');
  rowBtn.click();
  await drain();
  await settle();
  const inst2 = psApi.getPrioritySlider();
  assert.ok(inst2 && inst2 !== instBefore, '重开向导应重建实例');
  assert.equal(inst2.getValue(), 'medium', '重建实例应按重建后隐藏域 MEDIUM 初始化（而非组件默认 low）');

  // 7. 路由 teardown 彻底清理
  pageWinObj.history.pushState({}, '', '/mallQuan/otherPage');
  await drain();
  assert.equal(psApi.getPrioritySlider(), null, 'teardown 后实例应销毁');
  assert.equal(timers.length, 0, 'teardown 后不应残留动画帧定时器');
});

// ═══════════════════════════════════════════════════════════════
// 门户信封（工单历史面板）：头部挂载、播种、状态同步与失败提示
// ═══════════════════════════════════════════════════════════════

function createInboxEnv({ gmStore, pageResponse, pageHandler, pageError, headerInDom = true, networkState = { mode: 'ok' }, remoteScriptText = null }) {
  const { makeNode, setRoot } = createWizardNodeFactory();
  const timers = [];
  const gmRequests = [];
  const syncTabOpens = [];
  const copiedTexts = [];
  const docListeners = {};
  const drain = async (limit = 400) => {
    for (let i = 0; i < limit && timers.length; i++) {
      timers.shift()();
      await new Promise(r => setImmediate(r));
    }
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
  };
  const settle = async (rounds = 4) => { for (let i = 0; i < rounds; i++) await drain(); };

  const body = makeNode('body');
  setRoot(body);
  const head = makeNode('head');
  let header = null;
  let cluster = null;
  let trigger = null;
  if (headerInDom) {
    trigger = makeNode('div');
    trigger.className = 'ant-space ant-dropdown-trigger';
    cluster = makeNode('div');
    cluster.className = 'flex items-center gap-[24px]';
    cluster.appendChild(trigger);
    header = makeNode('div');
    header.className = 'headerMenu___BgCAx';
    header.appendChild(cluster);
    /* 测试桩不支持 [class*=]，直接特判锚点查找用到的两个选择器 */
    header.querySelector = sel => (String(sel).includes('ant-dropdown-trigger') ? trigger : null);
    body.appendChild(header);
  }

  const doc = {
    readyState: 'complete',
    title: '全域电商',
    body,
    head,
    documentElement: makeNode('html'),
    getElementById: id => body.querySelector('#' + id) || head.querySelector('#' + id),
    createElement: tag => makeNode(tag),
    createTextNode: text => ({ nodeName: '#text', textContent: String(text), parentNode: null }),
    querySelector: sel => (header && sel === 'div[class*="headerMenu"]' ? header : body.querySelector(sel)),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) {
      if (docListeners[type]) docListeners[type] = docListeners[type].filter(f => f !== fn);
    }
  };

  const pageWinObj = {
    XMLHttpRequest: class { open() { } setRequestHeader() { } send() { } addEventListener() { } },
    fetch: async () => ({
      ok: true,
      json: async () => ({ code: '10000', bizData: {} }),
      clone: () => ({ json: async () => ({ code: '10000', bizData: {} }) })
    }),
    history: { pushState() { }, replaceState() { } },
    addEventListener() { },
    removeEventListener() { }
  };

  const sandbox = {
    console: { log() { }, warn() { }, error() { }, info() { } },
    location: { hostname: 'dep.ai-indeed.com', pathname: '/mallQuan/market', search: '?tenantId=1812751274640736258' },
    document: doc,
    unsafeWindow: pageWinObj,
    XMLHttpRequest: pageWinObj.XMLHttpRequest,
    fetch: pageWinObj.fetch,
    history: pageWinObj.history,
    navigator: { clipboard: { writeText: async txt => { copiedTexts.push(String(txt)); } } },
    sessionStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    localStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    GM_getValue: (k, fb) => (k in gmStore ? gmStore[k] : fb),
    GM_setValue: (k, v) => { gmStore[k] = v; },
    GM_deleteValue: k => { delete gmStore[k]; },
    GM_openInTab: url => { syncTabOpens.push(String(url)); return {}; },
    GM_xmlhttpRequest: opts => {
      const payload = JSON.parse(opts.data || '{}');
      gmRequests.push({ url: opts.url, payload });
      if (networkState.mode === 'error') {
        opts.onerror && opts.onerror({ status: 0 });
        return;
      }
      if (networkState.mode === 'timeout') {
        opts.ontimeout && opts.ontimeout();
        return;
      }
      if (networkState.mode === 'gateway_html') {
        opts.onload({ status: 502, responseText: '<html><body>502 Bad Gateway</body></html>' });
        return;
      }
      if (networkState.mode === 'proxy_text') {
        opts.onload({ status: 407, responseText: 'Proxy Authentication Required' });
        return;
      }
      if (opts.url.includes('qushubao-userscripts.user.js')) {
        if (typeof remoteScriptText === 'string') {
          opts.onload({ status: 200, responseText: remoteScriptText });
        } else {
          opts.onload({ status: 404, responseText: '' });
        }
        return;
      }
      if (opts.url.includes('/work-order/page')) {
        if (pageError) {
          opts.onload({ status: 500, responseText: JSON.stringify({ success: false, msg: pageError }) });
          return;
        }
        const biz = typeof pageHandler === 'function' ? pageHandler(payload) : (pageResponse || {});
        opts.onload({ status: 200, responseText: JSON.stringify({ success: true, bizData: biz }) });
        return;
      }
      opts.onload({ status: 200, responseText: JSON.stringify({ success: true, bizData: {} }) });
    },
    MutationObserver: class { constructor(cb) { this.cb = cb; } observe() { } disconnect() { } },
    Headers: class { get() { return null; } },
    FormData: class { },
    AbortController: class { constructor() { this.signal = { aborted: false }; } abort() { } },
    NodeFilter: { SHOW_TEXT: 4 },
    URLSearchParams,
    URL,
    TextEncoder,
    setTimeout: (fn, ms = 0) => { timers.push(fn); return timers.length; },
    clearTimeout() { },
    setInterval: () => 1,
    clearInterval() { },
    addEventListener() { },
    removeEventListener() { },
    alert() { }
  };
  sandbox.window = { open: () => { }, addEventListener() { }, removeEventListener() { } };

  vm.runInContext(SRC, vm.createContext(sandbox));
  return {
    body, head, doc, docListeners, cluster, trigger, header,
    pageWinObj, gmRequests, gmStore, syncTabOpens, copiedTexts, drain, settle
  };
}

test('门户信封：头部幂等挂载、点击开面板、播种历史并按 orderNo 同步状态', async () => {
  const gmStore = {
    qsb_ops_session_v1: { token: 'ops-tok-inbox', userId: '2094965593290600449', account: '青藤', name: '青藤', syncedAt: Date.now() },
    /* 既有「已建工单」缓存：首次打开面板时播种历史（title 等字段等同步回填） */
    qsb_created_tickets_v1: {
      '1812751274640736258|job-a|2026-11-20': {
        id: '2126000000000000001', orderNo: 'WO202611201000000000001', at: Date.now() - 86400000
      }
    }
  };
  const env = createInboxEnv({
    gmStore,
    pageResponse: {
      total: '1', pages: '1', size: 50, current: 1,
      records: [{
        id: '2126000000000000001',
        orderNo: 'WO202611201000000000001',
        status: 'COMPLETED',
        statusName: '已完成',
        title: '运维侧标题',
        connectorName: '拼多多-订单同步',
        description: '已由运维处理完毕',
        createTime: '2026-11-20T10:00:00'
      }]
    }
  });
  await env.drain();

  // 1. 头部幂等挂载：按钮出现在图标簇内
  const btn = env.body.querySelector('#qsb-ticket-inbox-btn');
  assert.ok(btn, '信封按钮应挂载到头部图标簇');
  assert.ok(env.cluster.children.includes(btn), '信封按钮应位于右侧图标簇');
  const obsApi = env.pageWinObj.__QSB_TICKET_INBOX__;
  assert.equal(obsApi.getState().mounted, true, '调试句柄应报告已挂载');
  assert.ok(env.head.querySelector('#qsb-ticket-inbox-style'), '应注入面板样式');

  // 2. 点击开面板：播种历史立即渲染（空标题占位），并触发同步
  btn.dispatch('click');
  assert.ok(env.body.querySelector('.qsb-ti-panel'), '点击后应弹出工单历史面板');
  const seeded = gmStore.qsb_ticket_history_v1;
  assert.ok(Array.isArray(seeded) && seeded.length === 1, '首次打开应从已建工单缓存播种历史');
  assert.equal(seeded[0].orderNo, 'WO202611201000000000001');
  assert.equal(seeded[0].title, '', '播种记录本地无标题，等同步回填');
  await env.settle();

  // 3. 同步合并：状态/回填写回 GM 存储，面板条目渲染完整字段
  const merged = gmStore.qsb_ticket_history_v1;
  assert.equal(merged[0].status, 'COMPLETED', '同步后状态应更新为已完成');
  assert.equal(merged[0].statusName, '已完成');
  assert.equal(merged[0].title, '运维侧标题', '同步应回填播种记录缺失的标题');
  assert.equal(merged[0].connectorName, '拼多多-订单同步');
  assert.ok(Number(merged[0].syncedAt) > 0, '应记录同步时间');
  assert.ok(env.gmRequests.some(r => r.url.includes('/work-order/page')), '应调用运维工单分页接口');
  const syncEl = env.body.querySelector('.qsb-ti-sync');
  /* 桩的 textContent 不聚合子节点，这里手动拼接（文本节点 + 动作 span） */
  const syncText = [syncEl.textContent, ...Array.from(syncEl.children, c => c.textContent || '')].join('');
  assert.ok(syncText.includes('已同步'), '面板头应展示同步完成态');

  const item = env.body.querySelector('.qsb-ti-item');
  assert.ok(item, '面板应渲染工单条目');
  assert.equal(item.tagName, 'A', '条目应为跳转链接');
  assert.equal(item.href, 'https://dep-cloud-fe-ops.ii-ai.tech/tickets?workOrderId=2126000000000000001&from=message', '条目应携带雪花 id 深链');
  assert.equal(item.target, '_blank');
  assert.equal(item.querySelector('.qsb-ti-name').textContent, '运维侧标题');
  assert.equal(item.querySelector('.qsb-ti-status').textContent, '已完成');
  assert.equal(item.querySelector('.qsb-ti-orderno').textContent, 'WO202611201000000000001');
  assert.equal(item.querySelector('.qsb-ti-connector').textContent, '拼多多-订单同步');
  assert.equal(item.querySelector('.qsb-ti-desc').textContent, '已由运维处理完毕');

  // 4. Esc 关闭面板，再点按钮可重新打开（本地记录直接渲染，无需再播种）
  env.docListeners.keydown.forEach(fn => fn({ key: 'Escape' }));
  assert.equal(env.body.querySelector('.qsb-ti-panel'), null, 'Esc 应关闭面板');
  assert.equal(obsApi.getState().open, false);
  btn.dispatch('click');
  assert.ok(env.body.querySelector('.qsb-ti-panel'), '重开应再次弹出面板');
  const reopenedItem = env.body.querySelector('.qsb-ti-item');
  assert.ok(reopenedItem, '重开面板应渲染本地记录');
  assert.equal(reopenedItem.querySelector('.qsb-ti-name').textContent, '运维侧标题');

  // 5. 面板外点击关闭；点面板内部与按钮本身不误关
  env.docListeners.click.forEach(fn => fn({ target: reopenedItem }));
  assert.ok(env.body.querySelector('.qsb-ti-panel'), '点击面板内部不应关闭');
  env.docListeners.click.forEach(fn => fn({ target: env.body }));
  assert.equal(env.body.querySelector('.qsb-ti-panel'), null, '点击面板外应关闭');
  btn.dispatch('click');   // 开
  btn.dispatch('click');   // 再点按钮 → 关（开合切换）
  assert.equal(env.body.querySelector('.qsb-ti-panel'), null, '再点信封按钮应开合切换');
});

test('门户信封：同步失败展示错误与重试入口，重试仍失败不崩溃', async () => {
  const gmStore = {
    qsb_ops_session_v1: { token: 'ops-tok-err', userId: '2094965593290600449', account: '青藤', name: '青藤', syncedAt: Date.now() },
    qsb_ticket_history_v1: [{
      id: '2126000000000000009', orderNo: 'WO202611201000000000009', title: '已有记录',
      connectorName: '', description: '', tenantId: '',
      createdAt: Date.now() - 3600000, status: 'PENDING', statusName: '待处理', syncedAt: Date.now() - 3600000
    }]
  };
  const env = createInboxEnv({ gmStore, headerInDom: false, pageError: '业务校验未通过' });
  const obsApi = env.pageWinObj.__QSB_TICKET_INBOX__;
  obsApi.open();
  assert.ok(env.body.querySelector('.qsb-ti-panel'), '调试句柄可直接开面板');
  await env.settle();
  assert.equal(obsApi.getState().error, '同步失败：业务校验未通过', '业务错误应展示到面板同步位');
  const act = env.body.querySelector('.qsb-ti-act');
  assert.ok(act, '错误态应提供重试入口');
  assert.equal(act.textContent, '重试');
  act.dispatch('click');
  await env.settle();
  assert.equal(obsApi.getState().error, '同步失败：业务校验未通过', '重试失败应保持错误态且不崩溃');
  assert.equal(obsApi.getState().needLogin, false, '非鉴权错误不应误报登录态失效');
});

test('门户信封：record 按 orderNo 去重置顶、merge 匹配回填与未命中保持', () => {
  const gmStore = {};
  const env = createInboxEnv({ gmStore, headerInDom: false, pageResponse: null });
  const api = env.pageWinObj.__QSB_TICKET_INBOX__;

  // record：同 orderNo 去重、新记录置顶
  api.record({ id: '1', orderNo: 'WO1', title: '第一版' });
  api.record({ id: '2', orderNo: 'WO2', title: '第二条' });
  api.record({ id: '1', orderNo: 'WO1', title: '最新版' });
  let list = gmStore.qsb_ticket_history_v1;
  assert.deepEqual(Array.from(list, r => String(r.orderNo)), ['WO1', 'WO2'], '同单号去重且新记录置顶');
  assert.equal(list[0].title, '最新版');

  // record：超过 200 条截断
  for (let i = 0; i < 210; i++) api.record({ id: `bulk${i}`, orderNo: `WOX${i}` });
  list = gmStore.qsb_ticket_history_v1;
  assert.equal(list.length, 200, '历史应截断到 200 条');

  // merge：按 orderNo 匹配更新状态、回填 id 与缺失字段、statusName 走内置枚举回退
  const { list: merged, matched } = api.merge(
    [
      { orderNo: 'WO-MATCH', id: '', title: '', connectorName: '', description: '', status: '', statusName: '' },
      { orderNo: 'WO-KEEP', id: '', title: '独立记录', connectorName: '原生连接器', status: 'PENDING', statusName: '待处理' }
    ],
    [
      { orderNo: 'WO-MATCH', id: '9001', status: 'PROCESSING', title: '回填标题', connectorName: '回填连接器', description: '回填描述', createTime: '2026-11-20T10:00:00' }
    ]
  );
  assert.equal(matched, 1, '只应命中一条');
  assert.equal(merged[0].status, 'PROCESSING');
  assert.equal(merged[0].statusName, '处理中', 'statusName 缺失时用内置枚举回退');
  assert.equal(merged[0].id, '9001', '缺内部 id 时应回填（深链依赖）');
  assert.equal(merged[0].title, '回填标题');
  assert.equal(merged[0].description, '回填描述');
  assert.equal(merged[0].createdAt, Date.parse('2026-11-20T10:00:00'), '缺时间戳时用 createTime 回填');
  assert.equal(merged[1].title, '独立记录', '未命中的记录保持原样');
  assert.equal(merged[1].status, 'PENDING');

  // merge：未知新状态枚举透传原文，不误标
  const { list: unknown } = api.merge(
    [{ orderNo: 'WO-U', id: '', title: '', connectorName: '', description: '', status: '', statusName: '' }],
    [{ orderNo: 'WO-U', id: '9100', status: 'FUTURE_STATUS' }]
  );
  assert.equal(unknown[0].status, 'FUTURE_STATUS', '未知状态应透传原始枚举');
  assert.equal(unknown[0].statusName, '', '未知状态无内置标签');

  // merge：本地缺 orderNo 时按内部 id 匹配（容错历史脏数据）
  const { matched: matchedById } = api.merge(
    [{ orderNo: '', id: '9200', title: '只有id', connectorName: '', description: '', status: '', statusName: '' }],
    [{ orderNo: 'WO-BYID', id: '9200', status: 'COMPLETED', statusName: '已完成' }]
  );
  assert.equal(matchedById, 1, '应支持按内部 id 兜底匹配');
});

test('门户信封：非公司内网导致运维不可达时（含空历史态与无登录态），明确提示网络问题并保留重试', async () => {
  // 场景 A：空记录 + 非内网（如用户截图场景）→ 静默探测发现不可达，展示非脚本问题提示条与重试按钮
  const netEmpty = { mode: 'error' };
  const envEmpty = createInboxEnv({ gmStore: {}, networkState: netEmpty });
  const apiEmpty = envEmpty.pageWinObj.__QSB_TICKET_INBOX__;
  apiEmpty.open();
  await envEmpty.settle();

  assert.equal(apiEmpty.getState().errorCode, 'OPS_UNREACHABLE', '空历史态也应识别运维不可达');
  assert.equal(apiEmpty.getState().needLogin, false, '不可达不应误报登录失效');
  const noticeEmpty = envEmpty.body.querySelector('.qsb-ti-notice--net');
  assert.ok(noticeEmpty, '应渲染网络不可达横幅提示');
  const noticeEmptyTxt = Array.from(noticeEmpty.children, c => c.textContent).join(' ');
  assert.ok(noticeEmptyTxt.includes('非脚本问题') && noticeEmptyTxt.includes('内网'), '应明确说明是内网网络问题而非脚本问题');
  assert.ok(envEmpty.body.querySelector('.qsb-ti-empty'), '仍应保留空态说明');
  const retryEmpty = envEmpty.body.querySelector('.qsb-ti-act');
  assert.ok(retryEmpty && retryEmpty.textContent === '重试', '不可达时应提供可点击的重试按钮');

  // 网络恢复后点重试 → 横幅消失，空态保持不写假同步时间
  netEmpty.mode = 'ok';
  retryEmpty.dispatch('click');
  await envEmpty.settle();
  assert.equal(apiEmpty.getState().errorCode, '', '恢复连通后重试应清除错误态');
  assert.equal(envEmpty.body.querySelector('.qsb-ti-notice'), null, '恢复后应移除不可达横幅');
  assert.equal(apiEmpty.getState().syncedAt, 0, '空记录不应误写已同步时间');

  // 场景 B：有本地历史但无缓存登录态 + 网关返回 502 HTML → 直接报 OPS_UNREACHABLE，不开死页签
  const gmStoreB = {
    qsb_ticket_history_v1: [{
      id: '2126000000000000010', orderNo: 'WO202611201000000000010', title: '缓存旧单',
      connectorName: '抖音-订单', description: '', tenantId: '',
      createdAt: Date.now() - 3600000, status: 'PENDING', statusName: '待处理', syncedAt: 0
    }]
  };
  const envB = createInboxEnv({ gmStore: gmStoreB, headerInDom: false, networkState: { mode: 'gateway_html' } });
  const apiB = envB.pageWinObj.__QSB_TICKET_INBOX__;
  apiB.open();
  await envB.settle();
  assert.equal(apiB.getState().errorCode, 'OPS_UNREACHABLE', '网关 HTML 应识别为运维不可达');
  assert.equal(envB.syncTabOpens.length, 0, '外网不可达时不应盲开运维同步页签');
  assert.ok(envB.body.querySelector('.qsb-ti-item'), '不可达时仍应保留本地已缓存工单展示');
});

test('一键提工单向导：非公司内网不可达时快速失败并明确说明非脚本问题（不误开登录页签）', async () => {
  const gmStore = {};
  const syncTabOpens = [];
  const networkState = { mode: 'timeout' };
  const { makeNode, setRoot } = createWizardNodeFactory();
  const timers = [];
  const drain = async (limit = 400) => {
    for (let i = 0; i < limit && timers.length; i++) {
      timers.shift()();
      await new Promise(r => setImmediate(r));
    }
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
  };
  const today = localYmd();
  const body = makeNode('body');
  setRoot(body);
  const head = makeNode('head');
  const table = makeNode('div'); table.className = 'ant-table';
  const thead = makeNode('div'); thead.className = 'ant-table-thead';
  ['计划名称', '店铺', '取数执行', '最近运行开始时间', '操作'].forEach(h => {
    const th = makeNode('th'); th.textContent = h; thead.appendChild(th);
  });
  const tbody = makeNode('div'); tbody.className = 'ant-table-tbody';
  const row = makeNode('tr'); row.className = 'ant-table-row';
  row.setAttribute('data-row-key', 'job-net-1');
  ['测试计划', '店铺A', '运行失败', `${today} 09:00:00`, '运行详情'].forEach((txt, idx) => {
    const td = makeNode('td');
    if (idx === 4) { const a = makeNode('a'); a.textContent = '运行详情'; td.appendChild(a); td.textContent = '运行详情'; }
    else td.textContent = txt;
    row.appendChild(td);
  });
  tbody.appendChild(row); table.appendChild(thead); table.appendChild(tbody); body.appendChild(table);

  const doc = {
    readyState: 'complete', title: '测试租户', body, head,
    documentElement: (() => { const html = makeNode('html'); html.appendChild = c => { body.appendChild(c); return c; }; return html; })(),
    getElementById: () => null, createElement: tag => makeNode(tag),
    querySelector: sel => (sel === '.ant-table' ? table : body.querySelector(sel)),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener() { }, removeEventListener() { }
  };
  const pageWinObj = {
    XMLHttpRequest: class { open() { } setRequestHeader() { } send() { } addEventListener() { } },
    fetch: async url => {
      let json = { code: '10000', bizData: {} };
      if (String(url).includes('/job/record/detail/new')) {
        json = { code: '10000', bizData: { records: [{ exeOrderUuid: 'exe-net', workUuid: 'work-net', planName: '测试计划', startTime: `${today} 08:00:00` }] } };
      } else if (String(url).includes('/work/result/new')) {
        json = { code: '10000', bizData: { output: { result: [{ appName: '连接器X', shopName: '店铺A', errCode: '500', errMessage: '报错', workUuid: 'work-net', executeOrderUuid: 'exe-net' }] } } };
      }
      return { ok: true, json: async () => json, clone: () => ({ json: async () => json }) };
    },
    history: { pushState() { }, replaceState() { } },
    addEventListener() { }
  };
  const sandbox = {
    console: { log() { }, warn() { }, error() { }, info() { } },
    location: { hostname: 'dep.ai-indeed.com', pathname: '/mallQuan/taskExecuteManagementV2', search: '?tenantId=1234567890123456789' },
    document: doc, unsafeWindow: pageWinObj, XMLHttpRequest: pageWinObj.XMLHttpRequest, fetch: pageWinObj.fetch, history: pageWinObj.history,
    navigator: { clipboard: { writeText: async () => { } } },
    sessionStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    localStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    GM_getValue: (k, fb) => (k in gmStore ? gmStore[k] : fb),
    GM_setValue: (k, v) => { gmStore[k] = v; },
    GM_deleteValue: k => delete gmStore[k],
    GM_openInTab: url => { syncTabOpens.push(String(url)); return {}; },
    GM_xmlhttpRequest: opts => {
      if (networkState.mode === 'timeout') {
        opts.ontimeout && opts.ontimeout();
        return;
      }
      opts.onload({ status: 200, responseText: JSON.stringify({ success: true, bizData: [] }) });
    },
    MutationObserver: class { observe() { } disconnect() { } },
    Headers: class { get() { return null; } },
    FormData: class { },
    AbortController: class { constructor() { this.signal = { aborted: false }; } abort() { } },
    NodeFilter: { SHOW_TEXT: 4 }, URLSearchParams, URL, TextEncoder,
    setTimeout: (fn, ms = 0) => { timers.push(fn); return timers.length; },
    clearTimeout() { }, setInterval() { return 1; }, clearInterval() { },
    addEventListener() { }, removeEventListener() { }, alert() { }
  };
  sandbox.window = { open() { }, addEventListener() { }, removeEventListener() { } };

  vm.runInContext(SRC, vm.createContext(sandbox));
  await drain();

  row.querySelector('.qsb-ticket-btn').click();
  for (let i = 0; i < 30; i++) {
    const h = body.querySelector('#qsb-ticket-root');
    const sh = h && h.shadowRoot;
    if (sh && sh.querySelector('[data-a="retry-load"]')) break;
    await drain(20);
  }
  const shadowEl = body.querySelector('#qsb-ticket-root').shadowRoot;
  const errBar = shadowEl.querySelector('.qsbt-errorbar');
  const stageHtml = shadowEl.querySelector('#qsbt-stage').innerHTML;
  assert.ok(errBar && errBar.textContent.includes('并非脚本代码问题'), '顶部错误条应明确说明非脚本代码问题');
  assert.ok(stageHtml.includes('qsbt-authfail') && stageHtml.includes('内网') && stageHtml.includes('运维系统不可达'), '加载失败卡片与页脚应引导连接公司内网或 VPN');
  assert.equal(syncTabOpens.length, 0, '外网超时不应盲开运维同步页签');
  assert.ok(shadowEl.querySelector('[data-a="retry-load"]'), '应保留重试按钮');

  // 恢复网络并注入会话后点重试 → 正常进入编辑步
  networkState.mode = 'ok';
  gmStore.qsb_ops_session_v1 = { token: 'tok-back', userId: '1', account: 'u', name: '青藤', syncedAt: Date.now() };
  shadowEl.fire('click', shadowEl.querySelector('[data-a="retry-load"]'));
  for (let i = 0; i < 30; i++) {
    if (shadowEl.querySelector('#qsbtTicketTitle')) break;
    await drain(20);
  }
  assert.ok(shadowEl.querySelector('#qsbtTicketTitle'), '网络恢复后重试应正常进入编辑步');
});

test('门户信封优化：跳过已完结单、超4页老单按单号日补查、角标、状态筛选、单号复制与代理407识别', async () => {
  const gmStore = {
    qsb_ops_session_v1: { token: 'tok-opt', userId: '1', account: 'u', name: '青藤', syncedAt: Date.now() },
    qsb_ticket_history_v1: [
      {
        id: '1001', orderNo: 'WO202611291000000000001', title: '已完结单',
        connectorName: '天猫-订单', description: '旧', tenantId: 't1',
        createdAt: Date.parse('2026-11-29T10:00:00+08:00'), status: 'COMPLETED', statusName: '已完成', syncedAt: 1000
      },
      {
        id: '1002', orderNo: 'WO202611051000000000002', title: '跨多页老单',
        connectorName: '抖音-结算', description: '等待中', tenantId: 't1',
        createdAt: Date.parse('2026-11-05T10:00:00+08:00'), status: 'PENDING', statusName: '待处理', syncedAt: 1000
      },
      {
        id: '1003', orderNo: 'WO202611300900000000003', title: '今日新单',
        connectorName: '拼多多-商品', description: '排查中', tenantId: 't1',
        createdAt: Date.parse('2026-11-30T09:00:00+08:00'), status: 'PROCESSING', statusName: '处理中', syncedAt: 1000
      }
    ]
  };
  const netState = { mode: 'ok' };
  const env = createInboxEnv({
    gmStore,
    networkState: netState,
    pageHandler: payload => {
      // 单日兜底补查：2026-11-05 命中跨多页老单并转为已完成
      if (payload.createStartDate === '2026-11-05' && payload.createEndDate === '2026-11-05') {
        return {
          total: '1', pages: '1', size: 100, current: 1,
          records: [{
            id: '1002', orderNo: 'WO202611051000000000002',
            status: 'COMPLETED', statusName: '已完成', handlerUserName: '李四', tenantName: '凯乐石'
          }]
        };
      }
      // 主分页前 4 页模拟被其他新单占满：仅命中 1003，未命中 1002
      return {
        total: '400', pages: '8', size: 50, current: payload.pageNo,
        records: payload.pageNo === 1
          ? [{ id: '1003', orderNo: 'WO202611300900000000003', status: 'VERIFYING', statusName: '人工验证中', handlerUserName: '王五' }]
          : [{ id: `other-${payload.pageNo}`, orderNo: `WO_OTHER_${payload.pageNo}`, status: 'PENDING' }]
      };
    }
  });
  await env.drain();

  // 1. 初始信封角标仅统计「未读的人工验证中」工单（1002 PENDING、1003 PROCESSING 均不计入）
  const btn = env.body.querySelector('#qsb-ticket-inbox-btn');
  const badgeBefore = btn.querySelector('.qsb-ti-badge');
  assert.equal(badgeBefore, null, '初始无人工验证中工单时不应显示角标');

  // 2. 打开面板：主同步时间范围仅从未完结最早日 2026-11-05 起；4 页未命中 1002 时触发单日补查；1001 已完结不参与命中条件
  btn.dispatch('click');
  await env.settle();
  const pageReqs = env.gmRequests.filter(r => r.url.includes('/work-order/page'));
  assert.equal(pageReqs.length, 5, '应请求 4 页主列表 + 1 次单日补查');
  assert.equal(pageReqs[4].payload.createStartDate, '2026-11-05', '老单未命中应按单号日期 2026-11-05 定向补查');
  const hist = gmStore.qsb_ticket_history_v1;
  assert.equal(hist.find(r => r.id === '1002').status, 'COMPLETED', '老单应经单日补查更新为已完成');
  assert.equal(hist.find(r => r.id === '1002').handlerName, '李四', '应同步处理人');
  assert.equal(hist.find(r => r.id === '1003').status, 'VERIFYING', '新单应同步为人工验证中');
  assert.equal(btn.querySelector('.qsb-ti-badge').textContent, '1', '同步后有 1 条未读人工验证中工单，角标应更新为 1');

  // 3. 状态筛选 Tab：全部(3) / 人工验证中(1) / 处理中(1) / 已完成(2)
  const tabVerifying = env.body.querySelector('[data-filter="verifying"]');
  const tabActive = env.body.querySelector('[data-filter="active"]');
  const tabDone = env.body.querySelector('[data-filter="done"]');
  const tabAll = env.body.querySelector('[data-filter="all"]');
  assert.equal(tabAll.getAttribute('aria-selected'), 'true');
  assert.equal(tabVerifying.textContent, '人工验证中 1');
  tabVerifying.dispatch('click');
  assert.equal(tabVerifying.getAttribute('aria-selected'), 'true');
  assert.equal(env.body.querySelectorAll('.qsb-ti-item').length, 1, '人工验证中筛选应只展示 1 条');
  // 未读人工验证中条目提供「已读」按钮（与 <a> 同级而非嵌套），点击后标为已读并清零角标
  const verifyingCard = env.body.querySelector('.qsb-ti-card');
  const verifyingLink = verifyingCard.querySelector('.qsb-ti-item');
  const readBtn = verifyingCard.querySelector('.qsb-ti-read');
  assert.ok(readBtn && !verifyingLink.querySelector('.qsb-ti-read'), '已读按钮应与 <a> 同级而非嵌套');
  readBtn.dispatch('click');
  assert.equal(gmStore.qsb_ticket_history_v1.find(r => r.id === '1003').verifyingRead, true, '点击已读应持久化标记');
  assert.equal(btn.querySelector('.qsb-ti-badge'), null, '标为已读后角标应消失');
  assert.equal(env.body.querySelector('.qsb-ti-card .qsb-ti-read'), null, '已读后该条目不再显示已读按钮');
  assert.equal(env.body.querySelector('.qsb-ti-read-all').disabled, true, '无未读项时全部已读按钮应禁用');

  tabActive.dispatch('click');
  assert.equal(tabActive.getAttribute('aria-selected'), 'true');
  assert.equal(env.body.querySelectorAll('.qsb-ti-item').length, 1, '处理中筛选应只展示 1 条');
  tabDone.dispatch('click');
  assert.equal(env.body.querySelectorAll('.qsb-ti-item').length, 2, '已完成筛选应展示 2 条');
  tabAll.dispatch('click');
  assert.equal(env.body.querySelectorAll('.qsb-ti-item').length, 3);

  // 4. 单号复制按钮：同级在 card 内、不嵌套在 <a> 内、点击写剪贴板且不禁用按钮
  const firstCard = env.body.querySelector('.qsb-ti-card');
  const firstLink = firstCard.querySelector('.qsb-ti-item');
  const copyBtn = firstCard.querySelector('.qsb-ti-copy');
  assert.ok(copyBtn && !firstLink.querySelector('.qsb-ti-copy'), '复制按钮应与 <a> 同级而非嵌套');
  copyBtn.dispatch('click');
  await new Promise(r => setImmediate(r));
  assert.deepEqual(env.copiedTexts, ['WO202611291000000000001'], '点击复制按钮应写入对应单号');
  assert.equal(copyBtn.disabled, false, '复制反馈期间不应禁用按钮');
  assert.ok(copyBtn.hasAttribute('data-copied'), '复制成功应标记 data-copied');
  await env.settle();
  assert.ok(!copyBtn.hasAttribute('data-copied'), '超时后应自动清理 data-copied 状态');

  // 5. 手动「刷新」按钮存在；且当代理返回 407 非 JSON（全局梯子 VPN 拦截）时正确识别为 OPS_UNREACHABLE
  const refreshBtn = env.body.querySelector('.qsb-ti-act');
  assert.ok(refreshBtn && refreshBtn.textContent === '刷新', '已同步态应提供手动刷新按钮');
  netState.mode = 'proxy_text';
  refreshBtn.dispatch('click');
  await env.settle();
  assert.equal(env.pageWinObj.__QSB_TICKET_INBOX__.getState().errorCode, 'OPS_UNREACHABLE', '代理 407 非 JSON 应判为运维不可达');

  // 6. 当全部记录已完结时，重开面板只探针不打 /work-order/page 分页
  netState.mode = 'ok';
  gmStore.qsb_ticket_history_v1.forEach(r => { r.status = 'COMPLETED'; r.statusName = '已完成'; });
  const beforeCount = env.gmRequests.filter(r => r.url.includes('/work-order/page')).length;
  env.pageWinObj.__QSB_TICKET_INBOX__.close();
  env.pageWinObj.__QSB_TICKET_INBOX__.open();
  await env.settle();
  const afterCount = env.gmRequests.filter(r => r.url.includes('/work-order/page')).length;
  assert.equal(afterCount, beforeCount, '全部已完结时打开面板不应重复拉取分页接口');
  assert.equal(btn.querySelector('.qsb-ti-badge'), null, '全部已完结时角标应消失');
});

test('门户信封：存在未完结工单时真实 MutationObserver 不得因角标 textContent 写入自激死循环', async () => {
  const { makeNode, setRoot } = createWizardNodeFactory();
  const body = makeNode('body');
  setRoot(body);
  const head = makeNode('head');
  const trigger = makeNode('div');
  trigger.className = 'ant-space ant-dropdown-trigger';
  const cluster = makeNode('div');
  cluster.className = 'flex items-center gap-[24px]';
  cluster.appendChild(trigger);
  const header = makeNode('div');
  header.className = 'headerMenu___BgCAx';
  header.appendChild(cluster);
  header.querySelector = sel => (String(sel).includes('ant-dropdown-trigger') ? trigger : null);
  body.appendChild(header);

  const observers = new Set();
  let observerFires = 0;
  let flushScheduled = false;
  const emitMutation = target => {
    if (!target?.isConnected) return;
    for (const obs of observers) {
      if (!obs.active) continue;
      obs.records.push({ type: 'childList', target });
      if (!flushScheduled) {
        flushScheduled = true;
        queueMicrotask(() => {
          flushScheduled = false;
          for (const o of Array.from(observers)) {
            if (!o.active || !o.records.length) continue;
            if (observerFires >= 50) return; // 死循环熔断保护
            observerFires++;
            const batch = o.records.splice(0);
            o.cb(batch, o);
          }
        });
      }
    }
  };
  /* 为节点树挂接近似 Chromium 的 childList 变更通知：即使赋值相同 textContent 也会重建文本节点 */
  const instrument = node => {
    let txt = node.textContent || '';
    Object.defineProperty(node, 'textContent', {
      configurable: true,
      get: () => txt,
      set: v => { txt = String(v ?? ''); emitMutation(node); }
    });
    const origAppend = node.appendChild.bind(node);
    node.appendChild = c => { const r = origAppend(c); emitMutation(node); return r; };
    const origInsert = node.insertBefore.bind(node);
    node.insertBefore = (c, ref) => { const r = origInsert(c, ref); emitMutation(node); return r; };
    const origRemove = node.remove.bind(node);
    node.remove = () => { const p = node.parentElement; origRemove(); if (p) emitMutation(p); };
    return node;
  };
  [body, head, trigger, cluster, header].forEach(instrument);

  const gmStore = { qsb_changelog_seen_version_v1: SRC.match(/const VERSION = '(v\d+\.\d+\.\d+)'/)[1] };
  const doc = {
    readyState: 'complete',
    title: '浙江飞龙制冷科技股份有限公司',
    body,
    head,
    documentElement: instrument(makeNode('html')),
    getElementById: id => body.querySelector('#' + id) || head.querySelector('#' + id),
    createElement: tag => instrument(makeNode(tag)),
    querySelector: sel => (sel === 'div[class*="headerMenu"]' ? header : body.querySelector(sel)),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener() { },
    removeEventListener() { }
  };
  const pageWinObj = {
    XMLHttpRequest: class { open() { } setRequestHeader() { } send() { } addEventListener() { } },
    fetch: async () => ({ ok: true, json: async () => ({ code: '10000', bizData: {} }), clone: () => ({ json: async () => ({ code: '10000', bizData: {} }) }) }),
    history: { pushState() { }, replaceState() { } },
    addEventListener() { },
    removeEventListener() { }
  };
  class RealishMutationObserver {
    constructor(cb) { this.cb = cb; this.records = []; this.active = false; }
    observe() { this.active = true; observers.add(this); }
    disconnect() { this.active = false; this.records.length = 0; observers.delete(this); }
    takeRecords() { return this.records.splice(0); }
  }
  const sandbox = {
    console: { log() { }, warn() { }, error() { }, info() { } },
    location: { hostname: 'dep.ai-indeed.com', pathname: '/mallQuan/market', search: '' },
    document: doc,
    unsafeWindow: pageWinObj,
    XMLHttpRequest: pageWinObj.XMLHttpRequest,
    fetch: pageWinObj.fetch,
    history: pageWinObj.history,
    navigator: { clipboard: { writeText: async () => { } } },
    sessionStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    localStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    GM_getValue: (k, fb) => (k in gmStore ? gmStore[k] : fb),
    GM_setValue: (k, v) => { gmStore[k] = v; },
    GM_deleteValue: k => { delete gmStore[k]; },
    GM_openInTab: () => ({}),
    GM_xmlhttpRequest: opts => opts.onload?.({ status: 200, responseText: JSON.stringify({ success: true, bizData: {} }) }),
    MutationObserver: RealishMutationObserver,
    Headers: class { get() { return null; } },
    FormData: class { },
    AbortController: class { constructor() { this.signal = { aborted: false }; } abort() { } },
    NodeFilter: { SHOW_TEXT: 4 },
    URLSearchParams,
    URL,
    TextEncoder,
    setTimeout: fn => { fn(); return 1; },
    clearTimeout() { },
    setInterval: () => 1,
    clearInterval() { },
    addEventListener() { },
    removeEventListener() { },
    alert() { }
  };
  sandbox.window = { open: () => { }, addEventListener() { }, removeEventListener() { } };
  vm.runInContext(SRC, vm.createContext(sandbox));
  await new Promise(r => setImmediate(r));

  // 1. 首次挂载后应立即挂好观察者，记录一条未读人工验证中工单并触发外部 DOM 变动
  assert.ok(observers.size >= 1, '首次挂载完成后应立即启动头部观察者');
  pageWinObj.__QSB_TICKET_INBOX__.record({
    id: '2126999999999999999',
    orderNo: 'WO202612010900000000001',
    title: '测试卡死回归',
    status: 'VERIFYING',
    statusName: '人工验证中'
  });
  const firesBefore = observerFires;
  const pageNode = doc.createElement('div');
  body.appendChild(pageNode);
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.ok(observerFires < 50, `不得发生 MutationObserver 死循环（当前触发 ${observerFires} 次）`);
  assert.ok(observerFires - firesBefore <= 2, '外部 DOM 变动不应连续自激触发头部挂载');
  const badge = body.querySelector('#qsb-ticket-inbox-btn .qsb-ti-badge');
  assert.ok(badge && badge.textContent === '1', '角标应正常保持为 1');

  // 2. 若 SPA 重渲染清掉了信封按钮，观察者应能自动补挂且同样不死循环
  body.querySelector('#qsb-ticket-inbox-btn').remove();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.ok(observerFires < 50, `补挂按钮也不得发生死循环（当前触发 ${observerFires} 次）`);
  const remountedBadge = body.querySelector('#qsb-ticket-inbox-btn .qsb-ti-badge');
  assert.ok(remountedBadge && remountedBadge.textContent === '1', '补挂后信封按钮与角标应恢复');
});

test('门户信封：同步时传入 creatorId 并自动补全同期本人创建但本地缺失的工单', async () => {
  const gmStore = {
    qsb_ops_session_v1: { token: 'tok-mine', userId: '2094965593290600449', account: '青藤', name: '青藤', syncedAt: Date.now() },
    qsb_ticket_history_v1: [{
      id: '2127574107661873153',
      orderNo: 'WO202612010922503396821',
      title: '飞龙',
      connectorName: '精选联盟-看数据财务数据联盟订单',
      description: '旧记录',
      tenantId: '2096924605487824898',
      tenantName: '浙江飞龙制冷科技股份有限公司',
      handlerName: 'L2工单组（国内）',
      createdAt: Date.parse('2026-12-01T09:22:50'),
      status: 'PENDING',
      statusName: '待处理',
      syncedAt: 1000
    }]
  };
  const env = createInboxEnv({
    gmStore,
    pageHandler: payload => {
      assert.equal(payload.creatorId, '2094965593290600449', '同步分页请求应携带当前运维用户 creatorId');
      return {
        total: '3', pages: '1', size: 50, current: 1,
        records: [
          {
            id: '9999999999999999999',
            orderNo: 'WO202612010944438274221',
            title: '他人或系统工单',
            creatorId: '999',
            status: 'PENDING',
            statusName: '待处理',
            createTime: '2026-12-01T09:44:44'
          },
          {
            id: '2127578723136909314',
            orderNo: 'WO202612010941107546306',
            title: '喵居',
            connectorName: '京麦-采购退货单查询',
            description: '3301#失败',
            tenantId: '1946153261592666113',
            tenantName: '苏州喵居商贸有限公司',
            handlerUserName: 'L2工单组（国内）',
            creatorId: '2094965593290600449',
            status: 'VERIFYING',
            statusName: '人工验证中',
            createTime: '2026-12-01T09:41:11'
          },
          {
            id: '2127574107661873153',
            orderNo: 'WO202612010922503396821',
            title: '飞龙',
            creatorId: '2094965593290600449',
            status: 'PROCESSING',
            statusName: '处理中',
            handlerUserName: '张三',
            createTime: '2026-12-01T09:22:50'
          }
        ]
      };
    }
  });
  await env.drain();

  const btn = env.body.querySelector('#qsb-ticket-inbox-btn');
  assert.equal(btn.querySelector('.qsb-ti-badge'), null, '同步前本地只有 PENDING 工单，不应显示红点');
  btn.dispatch('click');
  await env.settle();

  const hist = gmStore.qsb_ticket_history_v1;
  assert.equal(hist.length, 2, '应自动补全同日缺失的本人工单（喵居），且过滤他人/系统工单');
  assert.equal(hist[0].title, '喵居', '新建工单应按创建时间降序排在最前');
  assert.equal(hist[0].connectorName, '京麦-采购退货单查询');
  assert.equal(hist[1].title, '飞龙');
  assert.equal(hist[1].status, 'PROCESSING', '已有工单状态仍正常更新');
  assert.equal(btn.querySelector('.qsb-ti-badge').textContent, '1', '补全出 1 条未读人工验证中工单，角标应更新为 1');
  assert.equal(env.body.querySelectorAll('.qsb-ti-item').length, 2, '面板应同时展示喵居与飞龙两条工单');
});

test('门户信封：全部已读、已读持久保持与离开人工验证中后重置未读', async () => {
  const gmStore = {
    qsb_ops_session_v1: { token: 'tok-read', userId: '1', account: 'u', name: '青藤', syncedAt: Date.now() },
    qsb_ticket_history_v1: [
      {
        id: '3001', orderNo: 'WO202612011000000000001', title: '验证单A',
        connectorName: '抖音', description: '待验证A', tenantId: 't1',
        createdAt: Date.parse('2026-12-01T10:00:00+08:00'), status: 'VERIFYING', statusName: '人工验证中', syncedAt: 1000
      },
      {
        id: '3002', orderNo: 'WO202612011000000000002', title: '验证单B',
        connectorName: '拼多多', description: '待验证B', tenantId: 't1',
        createdAt: Date.parse('2026-12-01T10:05:00+08:00'), status: 'VERIFYING', statusName: '人工验证中', syncedAt: 1000
      },
      {
        id: '3003', orderNo: 'WO202612011000000000003', title: '处理单C',
        connectorName: '淘宝', description: '处理中', tenantId: 't1',
        createdAt: Date.parse('2026-12-01T10:10:00+08:00'), status: 'PROCESSING', statusName: '处理中', syncedAt: 1000
      }
    ]
  };
  let phase = 1;
  const env = createInboxEnv({
    gmStore,
    pageHandler: () => ({
      total: '3', pages: '1', size: 50, current: 1,
      records: phase === 1
        ? [
            { id: '3001', orderNo: 'WO202612011000000000001', status: 'VERIFYING', statusName: '人工验证中' },
            { id: '3002', orderNo: 'WO202612011000000000002', status: 'VERIFYING', statusName: '人工验证中' },
            { id: '3003', orderNo: 'WO202612011000000000003', status: 'PROCESSING', statusName: '处理中' }
          ]
        : phase === 2
          ? [
              { id: '3001', orderNo: 'WO202612011000000000001', status: 'PROCESSING', statusName: '处理中' },
              { id: '3002', orderNo: 'WO202612011000000000002', status: 'VERIFYING', statusName: '人工验证中' },
              { id: '3003', orderNo: 'WO202612011000000000003', status: 'PROCESSING', statusName: '处理中' }
            ]
          : [
              { id: '3001', orderNo: 'WO202612011000000000001', status: 'VERIFYING', statusName: '人工验证中' },
              { id: '3002', orderNo: 'WO202612011000000000002', status: 'VERIFYING', statusName: '人工验证中' },
              { id: '3003', orderNo: 'WO202612011000000000003', status: 'PROCESSING', statusName: '处理中' }
            ]
    })
  });
  await env.drain();

  const btn = env.body.querySelector('#qsb-ticket-inbox-btn');
  assert.equal(btn.querySelector('.qsb-ti-badge').textContent, '2', '初始仅统计 2 条未读人工验证中工单，不含处理中');

  // 打开面板并点击「全部已读」
  btn.dispatch('click');
  await env.settle();
  const readAllBtn = env.body.querySelector('.qsb-ti-read-all');
  assert.ok(readAllBtn && !readAllBtn.disabled, '存在未读项时全部已读按钮应可点击');
  assert.equal(env.body.querySelectorAll('.qsb-ti-read').length, 2, '仅 2 条未读人工验证中条目渲染已读按钮');
  readAllBtn.dispatch('click');
  assert.equal(btn.querySelector('.qsb-ti-badge'), null, '点击全部已读后红点应清零');
  assert.equal(readAllBtn.disabled, true, '全部已读后按钮应禁用');
  assert.equal(env.body.querySelectorAll('.qsb-ti-read').length, 0, '全部已读后条目已读按钮应消失');

  // 仍在 VERIFYING 状态时再次同步，不应重置已读标记
  await env.pageWinObj.__QSB_TICKET_INBOX__.sync({ force: true });
  assert.equal(btn.querySelector('.qsb-ti-badge'), null, '保持人工验证中状态同步后不应重复提醒');

  // 若 3001 退回 PROCESSING 后再次进入 VERIFYING，应重新记为未读
  phase = 2;
  await env.pageWinObj.__QSB_TICKET_INBOX__.sync({ force: true });
  assert.equal(gmStore.qsb_ticket_history_v1.find(r => r.id === '3001').verifyingRead, undefined, '离开人工验证中应清除已读标记');
  phase = 3;
  await env.pageWinObj.__QSB_TICKET_INBOX__.sync({ force: true });
  assert.equal(btn.querySelector('.qsb-ti-badge').textContent, '1', '重新进入人工验证中后应重新计数为 1');
});

test('门户信封：5 分钟后台静默更新红点、5 分钟节流与失败零打扰', async () => {
  const gmStore = {
    qsb_ops_session_v1: { token: 'tok-silent', userId: '1', account: 'u', name: '青藤', syncedAt: Date.now() },
    qsb_ticket_history_v1: [{
      id: '4001', orderNo: 'WO202612011100000000001', title: '静默更新测试单',
      connectorName: '淘宝', description: '处理中', tenantId: 't1',
      createdAt: Date.parse('2026-12-01T11:00:00+08:00'), status: 'PROCESSING', statusName: '处理中', syncedAt: 1000
    }]
  };
  const netState = { mode: 'ok' };
  let remoteStatus = 'VERIFYING';
  const env = createInboxEnv({
    gmStore,
    networkState: netState,
    pageHandler: () => ({
      total: '1', pages: '1', size: 50, current: 1,
      records: [{ id: '4001', orderNo: 'WO202612011100000000001', status: remoteStatus, statusName: remoteStatus === 'VERIFYING' ? '人工验证中' : '已完成' }]
    })
  });
  await env.drain();

  const btn = env.body.querySelector('#qsb-ticket-inbox-btn');
  const api = env.pageWinObj.__QSB_TICKET_INBOX__;
  assert.equal(btn.querySelector('.qsb-ti-badge'), null, '初始为 PROCESSING 不显示红点');

  // 1. 距上次同步不足 5 分钟时跳过静默请求
  gmStore.qsb_ticket_last_sync_at_v1 = Date.now() - 60 * 1000;
  assert.equal(api.maybeSilentSync(), false, '距上次同步不足 5 分钟不应触发静默更新');
  assert.equal(env.gmRequests.filter(r => r.url.includes('/work-order/page')).length, 0);

  // 2. 超过 5 分钟后不打开面板也能静默同步并亮起红点
  gmStore.qsb_ticket_last_sync_at_v1 = Date.now() - 5 * 60 * 1000 - 1000;
  assert.equal(api.maybeSilentSync(), true, '超过 5 分钟应触发静默更新');
  await env.settle();
  assert.equal(env.gmRequests.filter(r => r.url.includes('/work-order/page')).length, 1, '应静默拉取分页接口');
  assert.equal(btn.querySelector('.qsb-ti-badge').textContent, '1', '未打开面板也应更新小红点为 1');

  // 3. 静默更新遇到断网或未登录时：不弹运维标签页、不写错误态打扰用户，且记录冷却时间避免高频重试
  netState.mode = 'error';
  gmStore.qsb_ticket_last_sync_at_v1 = Date.now() - 6 * 60 * 1000;
  const reqCountBeforeErr = env.gmRequests.filter(r => r.url.includes('/work-order/page')).length;
  assert.equal(api.maybeSilentSync(), true);
  await env.settle();
  assert.equal(env.syncTabOpens.length, 0, '静默更新失败不得弹出运维登录页签');
  assert.equal(api.getState().error, '', '静默更新失败不得写入面板错误提示');
  assert.equal(api.getState().errorCode, '');
  assert.ok(Date.now() - gmStore.qsb_ticket_last_sync_at_v1 < 5000, '失败后应记录本次尝试时间进入 5 分钟冷却');
  assert.equal(api.maybeSilentSync(), false, '冷却期内再次检查应跳过');
  assert.equal(env.gmRequests.filter(r => r.url.includes('/work-order/page')).length, reqCountBeforeErr + 1);

  // 4. 无缓存登录态时静默跳过，不开登录页签也不发网络请求
  netState.mode = 'ok';
  delete gmStore.qsb_ops_session_v1;
  gmStore.qsb_ticket_last_sync_at_v1 = 0;
  const okNoToken = await api.silentSync();
  assert.equal(okNoToken, false);
  assert.equal(env.syncTabOpens.length, 0, '无缓存登录态时静默更新不得打开运维页签');
  assert.equal(env.gmRequests.filter(r => r.url.includes('/work-order/page')).length, reqCountBeforeErr + 1);
});

test('门户反馈按钮：头部顺序挂载、点击/键盘打开预填飞书表单、路由识别与清理', async () => {
  const env = createInboxEnv({ gmStore: {}, pageResponse: null });
  await env.drain();

  const inboxBtn = env.body.querySelector('#qsb-ticket-inbox-btn');
  const fbBtn = env.body.querySelector('#qsb-feedback-btn');
  assert.ok(inboxBtn && fbBtn, '信封与反馈按钮都应挂载到头部图标簇');

  const idxInbox = env.cluster.children.indexOf(inboxBtn);
  const idxFb = env.cluster.children.indexOf(fbBtn);
  const idxTrigger = env.cluster.children.indexOf(env.trigger);
  assert.ok(idxInbox >= 0 && idxFb > idxInbox && idxTrigger > idxFb, '图标顺序应为 [信封, 反馈, 用户头像]');

  // 点击触发 GM_openInTab
  fbBtn.dispatch('click');
  assert.equal(env.syncTabOpens.length, 1, '点击反馈按钮应打开飞书表单标签页');
  const openedUrl = new URL(env.syncTabOpens[0]);
  assert.equal(openedUrl.origin + openedUrl.pathname, 'https://vcnqg4onvmmf.feishu.cn/share/base/form/shrcnImjab6eRQbiLypRNhz9ogh');
  assert.equal(openedUrl.searchParams.get('prefill_产品类型'), '取数宝后台助手');
  assert.equal(openedUrl.searchParams.get('hide_产品类型'), '1');
  assert.equal(openedUrl.searchParams.get('prefill_进度'), '待评估');
  assert.equal(openedUrl.searchParams.get('hide_进度'), '1');
  assert.equal(openedUrl.searchParams.get('hide_版本号'), '1');
  assert.ok(/^v\d+\.\d+\.\d+/.test(openedUrl.searchParams.get('prefill_版本号') || ''), '应预填脚本版本号');
  assert.equal(openedUrl.searchParams.get('hide_提交时间'), '1');
  assert.ok(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(openedUrl.searchParams.get('prefill_提交时间') || ''), '应预填本地提交时间');
  assert.equal(openedUrl.searchParams.get('prefill_功能模块'), '取数宝门户 (/mallQuan/market)');
  assert.equal(openedUrl.searchParams.get('prefill_反馈人'), null, '无昵称时不应拼接空反馈人');

  // 键盘 Enter 同样触发
  fbBtn.dispatch('keydown', { key: 'Enter', preventDefault() { } });
  assert.equal(env.syncTabOpens.length, 2, 'Enter 键应可触发反馈打开');

  // 路由识别与显式昵称预填
  const fbApi = env.pageWinObj.__QSB_FEEDBACK__;
  assert.equal(fbApi.getModule('/mallQuan/taskExecuteManagementV2'), '任务执行记录');
  assert.equal(fbApi.getModule('/mallQuan/taskManagement/list'), '计划管理');
  assert.equal(fbApi.getModule('/mallQuan/dataCenter'), '数据中心');
  assert.equal(fbApi.getModule('/mallQuan/accountStoreManagement'), '店铺账号管理');

  const withUser = new URL(fbApi.buildUrl({
    pathname: '/mallQuan/dataCenter',
    nickName: '临夏',
    version: 'v2.0.0',
    now: new Date(2026, 10, 30, 17, 45, 9),
  }));
  assert.equal(withUser.searchParams.get('prefill_功能模块'), '数据中心');
  assert.equal(withUser.searchParams.get('prefill_反馈人'), '临夏');
  assert.equal(withUser.searchParams.get('prefill_提交时间'), '2026-11-30 17:45:09');

  // 清理钩子应移除全部 Header 按钮与更新弹窗
  env.pageWinObj.__qsbCleanup();
  assert.equal(env.body.querySelector('#qsb-ticket-inbox-btn'), null);
  assert.equal(env.body.querySelector('#qsb-feedback-btn'), null);
  assert.equal(env.body.querySelector('#qsb-changelog-btn'), null);
  assert.equal(env.body.querySelector('#qsb-changelog-dialog'), null);
});

test('版本更新弹窗：升版首次自动弹出一次、顶栏入口与红点联动、版本切换、文档锚点直达与清理', async () => {
  const env = createInboxEnv({ gmStore: {}, pageResponse: null });
  const clApi = env.pageWinObj.__QSB_CHANGELOG__;
  assert.ok(clApi, '应挂载 __QSB_CHANGELOG__ 调试接口');

  const inboxBtn = env.body.querySelector('#qsb-ticket-inbox-btn');
  const fbBtn = env.body.querySelector('#qsb-feedback-btn');
  const clBtn = env.body.querySelector('#qsb-changelog-btn');
  assert.ok(inboxBtn && fbBtn && clBtn, '三个门户顶部按钮都应挂载');
  assert.ok(
    env.cluster.children.indexOf(inboxBtn) < env.cluster.children.indexOf(fbBtn)
    && env.cluster.children.indexOf(fbBtn) < env.cluster.children.indexOf(clBtn)
    && env.cluster.children.indexOf(clBtn) < env.cluster.children.indexOf(env.trigger),
    '顶栏顺序应为 [信封, 反馈, 更新说明, 用户头像]'
  );
  assert.ok(clBtn.querySelector('.qsb-cl-dot'), '当前版本未读时顶部按钮应展示未读红点');

  // 触发定时任务：首次未读自动弹出更新说明 <dialog>
  await env.drain();
  const dialog = env.body.querySelector('#qsb-changelog-dialog');
  assert.ok(dialog, '升版首次进入门户应自动打开更新说明弹窗');
  assert.equal(dialog.tagName, 'DIALOG');
  assert.equal(dialog.getAttribute('closedby'), 'any');
  assert.equal(dialog.getAttribute('aria-labelledby'), 'qsb-cl-title');
  assert.equal(clApi.getState().open, true);

  // 点击条目内「查看教程 ↗」与底部「查看完整使用手册 ↗」
  const itemLink = dialog.querySelector('.qsb-cl-item-link');
  assert.ok(itemLink, '更新条目应包含教程直达链接');
  itemLink.dispatch('click');
  assert.equal(env.syncTabOpens.length, 1);
  assert.ok(env.syncTabOpens[0].startsWith(clApi.docsUrl + '#'), '应打开带模块锚点的在线手册地址');

  const docsBtn = dialog.querySelector('.qsb-cl-docs-btn');
  docsBtn.dispatch('click');
  assert.equal(env.syncTabOpens.length, 2);
  assert.equal(env.syncTabOpens[1], clApi.docsUrl);

  // 切换到历史版本标签
  const v210Tab = dialog.querySelector('[data-ver="v2.1.0"]');
  assert.ok(v210Tab, '应包含 v2.1.0 历史版本标签');
  v210Tab.dispatch('click');
  assert.equal(clApi.getState().activeVersion, 'v2.1.0');

  // 点击「我知道了」关闭并记录已读版本，红点消失
  const okBtn = dialog.querySelector('.qsb-cl-ok-btn');
  okBtn.dispatch('click');
  assert.equal(env.body.querySelector('#qsb-changelog-dialog'), null, '点击我知道了后弹窗应移除');
  assert.equal(env.gmStore.qsb_changelog_seen_version_v1, clApi.getState().version, '应持久化记录已读版本号');
  assert.equal(clBtn.querySelector('.qsb-cl-dot'), null, '已读后红点应清除');
  assert.equal(clApi.shouldAutoShow(), false, '已读版本不应再次自动弹出');

  // 手动点击顶部图标可随时回看，再点关闭
  clBtn.dispatch('click');
  assert.ok(env.body.querySelector('#qsb-changelog-dialog'), '点击顶栏图标应可随时重新打开更新弹窗');
  clBtn.dispatch('keydown', { key: 'Enter', preventDefault() { } });
  assert.equal(env.body.querySelector('#qsb-changelog-dialog'), null, '再次触发应关闭更新弹窗');

  // 清理验证
  env.pageWinObj.__qsbCleanup();
  assert.equal(env.body.querySelector('#qsb-changelog-btn'), null);
  assert.equal(env.head.querySelector('#qsb-changelog-style'), null);
});

test('版本更新弹窗：已读版本不自动弹出，且文档站 index.html 包含全部弹窗锚点与同步版本号', async () => {
  const versionMatch = SRC.match(/const VERSION = '(v\d+\.\d+\.\d+)'/);
  const metaVersionMatch = SRC.match(/\/\/\s*@version\s+(\d+\.\d+\.\d+)/);
  assert.ok(versionMatch && metaVersionMatch, '脚本应包含 VERSION 常量与 @version 元数据');
  assert.equal(versionMatch[1], 'v' + metaVersionMatch[1], '@version 与 VERSION 必须一致');

  const env = createInboxEnv({
    gmStore: { qsb_changelog_seen_version_v1: versionMatch[1] },
    pageResponse: null
  });
  await env.drain();
  assert.equal(env.body.querySelector('#qsb-changelog-dialog'), null, '已读当前版本不应自动弹窗');
  assert.equal(env.body.querySelector('#qsb-changelog-btn .qsb-cl-dot'), null, '已读状态不应显示红点');

  // 校验脚本内置更新日志引用的所有锚点在 index.html 中真实存在
  const docsHtml = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(docsHtml.includes(versionMatch[1]), 'index.html 应同步展示当前脚本版本号');
  const releases = env.pageWinObj.__QSB_CHANGELOG__.getReleases();
  assert.equal(releases[0].version, versionMatch[1], 'CHANGELOG_RELEASES 首项版本号应与 VERSION 一致');
  for (const rel of releases) {
    for (const item of rel.items) {
      if (!item.anchor) continue;
      const id = item.anchor.replace(/^#/, '');
      assert.ok(docsHtml.includes(`id="${id}"`), `index.html 缺少弹窗引用的锚点 #${id}`);
    }
  }
});

test('版本更新检测：脚本加载时经 @connect 检查远端版本、浮窗与弹窗提醒、一键跳转及暂不更新', async () => {
  assert.match(SRC, /\/\/\s*@connect\s+ivy-reverie-vine\.github\.io/, '脚本头应声明 @connect ivy-reverie-vine.github.io');

  const curVer = SRC.match(/const VERSION = '(v\d+\.\d+\.\d+)'/)[1];
  const gmStore = { qsb_changelog_seen_version_v1: curVer };
  const remoteScript = [
    '// ==UserScript==',
    '// @version      9.9.0',
    '// ==/UserScript==',
    "const CHANGELOG_RELEASES = [{ version: 'v9.9.0', date: '2026-12-02', summary: '远程新版摘要内容' }];"
  ].join('\n');

  const env = createInboxEnv({ gmStore, remoteScriptText: remoteScript });
  await env.drain();

  const clApi = env.pageWinObj.__QSB_CHANGELOG__;
  assert.ok(env.gmRequests.some(r => r.url.includes('https://ivy-reverie-vine.github.io/qushubao-userscripts/qushubao-userscripts.user.js')), '加载时应请求远端脚本版本');
  assert.equal(clApi.getRemoteUpdate().version, 'v9.9.0');
  assert.equal(clApi.getRemoteUpdate().summary, '远程新版摘要内容');

  // 书本按钮应点亮红点，且弹出非阻塞更新提示浮窗
  const clBtn = env.body.querySelector('#qsb-changelog-btn');
  assert.ok(clBtn.querySelector('.qsb-cl-dot'), '发现新版本时书本图标应显示红点');
  const toast = env.body.querySelector('#qsb-update-toast');
  assert.ok(toast, '发现新版本应弹出右上角更新浮窗');
  assert.equal(toast.querySelector('.qsb-up-desc').textContent, '远程新版摘要内容');

  // 点击「立即更新」打开 .user.js 安装页
  toast.querySelector('.qsb-up-go').dispatch('click');
  assert.equal(env.syncTabOpens[0], 'https://ivy-reverie-vine.github.io/qushubao-userscripts/qushubao-userscripts.user.js');

  // 点击「暂不更新」收起浮窗并持久化记录该版本不再自动弹浮窗，但书本弹窗仍保留更新入口
  toast.querySelector('.qsb-up-later').dispatch('click');
  assert.equal(env.body.querySelector('#qsb-update-toast'), null, '点击暂不更新应关闭浮窗');
  assert.equal(gmStore.qsb_update_dismissed_version_v1, 'v9.9.0');

  clApi.open();
  const bar = env.body.querySelector('.qsb-cl-update-bar');
  assert.ok(bar, '手动打开更新说明弹窗时顶部应显示立即更新条');
  bar.querySelector('.qsb-cl-update-btn').dispatch('click');
  assert.equal(env.syncTabOpens.length, 2);

  // 再次检查且已忽略该版本时不重复弹浮窗；若远端失败则静默不打扰
  await clApi.checkUpdate();
  assert.equal(env.body.querySelector('#qsb-update-toast'), null, '已忽略版本不应重复弹出浮窗');

  const envErr = createInboxEnv({
    gmStore: { qsb_changelog_seen_version_v1: curVer },
    networkState: { mode: 'error' }
  });
  await envErr.drain();
  assert.equal(envErr.body.querySelector('#qsb-update-toast'), null, '检查更新失败不应弹出报错或打扰');
  assert.equal(envErr.body.querySelector('#qsb-changelog-btn .qsb-cl-dot'), null);
});

test('运行记录日期 Tab 运行中徽章：按日分组去重、零噪音挂载、浮层明细、节流与 teardown 清理', async () => {
  function makeRichNode(tag = 'div') {
    const attrs = {};
    const listeners = {};
    const node = {
      tagName: String(tag).toUpperCase(),
      id: '',
      className: '',
      textContent: '',
      style: {},
      children: [],
      parentElement: null,
      offsetWidth: 260,
      classList: {
        add(...cs) {
          const set = new Set((node.className || '').split(/\s+/).filter(Boolean));
          cs.forEach(c => set.add(c));
          node.className = Array.from(set).join(' ');
        },
        remove(...cs) {
          const set = new Set((node.className || '').split(/\s+/).filter(Boolean));
          cs.forEach(c => set.delete(c));
          node.className = Array.from(set).join(' ');
        },
        contains(c) { return (node.className || '').split(/\s+/).includes(c); }
      },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return k in attrs ? attrs[k] : null; },
      hasAttribute(k) { return k in attrs; },
      removeAttribute(k) { delete attrs[k]; },
      appendChild(c) {
        if (!c) return c;
        c.parentElement = node;
        node.children.push(c);
        return c;
      },
      remove() {
        if (node.parentElement) {
          const idx = node.parentElement.children.indexOf(node);
          if (idx >= 0) node.parentElement.children.splice(idx, 1);
          node.parentElement = null;
        }
      },
      contains(target) {
        if (target === node) return true;
        return node.children.some(c => typeof c.contains === 'function' && c.contains(target));
      },
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
      removeEventListener(type, fn) {
        if (listeners[type]) listeners[type] = listeners[type].filter(f => f !== fn);
      },
      dispatch(type, evt = {}) {
        (listeners[type] || []).forEach(fn => fn(evt));
      },
      getBoundingClientRect() { return { left: 1000, right: 1032, top: 178, bottom: 198, width: 32, height: 20 }; },
      querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const out = [];
        const match = el => {
          if (sel === 'div[data-date]') return el.tagName === 'DIV' && el.hasAttribute('data-date');
          if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
          if (sel.startsWith('#')) return el.id === sel.slice(1);
          return false;
        };
        const walk = cur => {
          for (const ch of cur.children) {
            if (match(ch)) out.push(ch);
            walk(ch);
          }
        };
        walk(node);
        return out;
      },
      closest: () => null,
    };
    return node;
  }

  const body = makeRichNode('body');
  const head = makeRichNode('head');
  const strip = makeRichNode('div');
  strip.scrollWidth = 2000;
  strip.clientWidth = 1400;
  strip.scrollLeft = 580; // 距右端 20px (< 40px)
  body.appendChild(strip);

  const tabByDate = {};
  for (const d of ['2026-11-28', '2026-11-29', '2026-11-30']) {
    const tab = makeRichNode('div');
    tab.setAttribute('data-date', d);
    const label = makeRichNode('span');
    label.textContent = d;
    tab.appendChild(label);
    strip.appendChild(tab);
    tabByDate[d] = tab;
  }

  const customDocument = {
    readyState: 'complete',
    cookie: '',
    body,
    head,
    documentElement: makeRichNode('html'),
    getElementById(id) { return head.querySelector('#' + id) || body.querySelector('#' + id); },
    createElement(tag) { return makeRichNode(tag); },
    querySelector(sel) { return body.querySelector(sel); },
    querySelectorAll(sel) { return body.querySelectorAll(sel); },
    addEventListener() { },
    removeEventListener() { },
  };

  let runningRecords = [
    // 同一 19 位雪花 planId 在 11-30 有两条运行中执行单，应去重计为 1 个计划并累计 2 个执行单
    { exeOrderUuid: 'eo-1', planId: '2125503548748763137', planName: '计划A-拼多多', startTime: '2026-11-30 18:10:01', rpaStatus: 1 },
    { exeOrderUuid: 'eo-2', planId: '2125503548748763137', planName: '计划A-拼多多', startTime: '2026-11-30 18:15:00', rpaStatus: 1 },
    { exeOrderUuid: 'eo-3', planId: '2125502748836274177', planName: '计划B-星级', startTime: '2026-11-30 18:53:02', rpaStatus: 1 },
    { exeOrderUuid: 'eo-4', planId: '2100144468060602369', planName: '计划C-罗盘', startTime: '2026-11-29 15:40:03', rpaStatus: 1 },
  ];

  const env = createEnv({
    pathname: TARGET,
    customDocument,
    onFetch(url, bodyObj) {
      if (url.includes('/exeOrder/record/new')) {
        assert.equal(bodyObj.rpaStatus, 1);
        assert.equal(bodyObj.dateQuery, '1');
        return { code: '10000', bizData: { total: String(runningRecords.length), pages: '1', records: runningRecords } };
      }
      return null;
    }
  });

  env.boot();
  await env.flushAsync();

  const exeCalls1 = env.fetchCalls.filter(c => c.url.includes('/exeOrder/record/new'));
  assert.equal(exeCalls1.length, 1, '进入带日期栏页面应拉取一次运行中单据');

  // 11-28 为 0，不应挂载徽章；11-29 为 1；11-30 去重后为 2
  assert.equal(tabByDate['2026-11-28'].querySelector('.qsb-date-run-badge'), null, '无运行中任务的日期不应挂载徽章');
  const b29 = tabByDate['2026-11-29'].querySelector('.qsb-date-run-badge');
  const b30 = tabByDate['2026-11-30'].querySelector('.qsb-date-run-badge');
  assert.ok(b29 && b30, '有运行中任务的日期应挂载徽章');
  assert.equal(b29.querySelector('.qsb-date-run-num').textContent, '1');
  assert.equal(b30.querySelector('.qsb-date-run-num').textContent, '2');
  assert.equal(strip.scrollLeft, 2000, '原本靠右滚到底时挂载徽章应自动补滚防右边缘裁切');

  // 悬停 11-30 徽章应展示浮层明细，包含去重后的计划名和执行单计数
  b30.dispatch('mouseenter');
  const tip = body.querySelector('#qsb-date-run-tip');
  assert.ok(tip && tip.style.display === 'block', '悬停徽章应显示浮层');
  assert.equal(tip.querySelector('.qsb-date-run-tip-hd').textContent, '2026-11-30 运行中（2 个计划）');
  const metas = tip.querySelectorAll('.qsb-date-run-tip-meta').map(m => m.textContent);
  assert.ok(metas.some(t => t.includes('2 个执行单')), '同计划多执行单应在浮层标注执行单数量');

  // 节流验证：短时间内再次触发 /record/date/list 响应不应重复请求接口
  const xhrDate = new env.FakeXHR();
  xhrDate.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/record/date/list');
  xhrDate.responseText = JSON.stringify({ code: '10000', bizData: [] });
  xhrDate.send('{}');
  xhrDate.fire('load');
  await env.flushAsync();
  assert.equal(env.fetchCalls.filter(c => c.url.includes('/exeOrder/record/new')).length, 1, '节流窗口内不应重复请求');

  // 离开页面 teardown 应彻底清理徽章与浮层
  env.push('/mallQuan/otherPage');
  await env.flushAsync();
  assert.equal(body.querySelectorAll('.qsb-date-run-badge').length, 0, 'teardown 应移除所有运行中徽章');
  assert.equal(body.querySelector('#qsb-date-run-tip'), null, 'teardown 应移除浮层');

  // 再次进入且 11-29 已全部结束，应重新拉取且仅保留 11-30 徽章
  runningRecords = [
    { exeOrderUuid: 'eo-3', planId: '2125502748836274177', planName: '计划B-星级', startTime: '2026-11-30 18:53:02', rpaStatus: 1 },
  ];
  env.push(TARGET);
  await env.flushAsync();
  assert.equal(env.fetchCalls.filter(c => c.url.includes('/exeOrder/record/new')).length, 2, '重入页面应重置节流并重新拉取');
  assert.equal(tabByDate['2026-11-29'].querySelector('.qsb-date-run-badge'), null, '结束后对应日期徽章应消失');
  assert.equal(tabByDate['2026-11-30'].querySelector('.qsb-date-run-num').textContent, '1');
});

test('顶栏设置按钮与弹窗：顺序挂载、状态点联动、顶栏按钮隐藏恢复、偏好切换、互斥关闭与清理', async () => {
  const gmStore = {
    qsb_changelog_seen_version_v1: SRC.match(/const VERSION = '(v\d+\.\d+\.\d+)'/)[1],
  };
  const env = createInboxEnv({ gmStore, pageResponse: null });
  await env.drain();

  const stApi = env.pageWinObj.__QSB_SETTINGS__;
  assert.ok(stApi, '应挂载 __QSB_SETTINGS__ 调试接口');

  const inboxBtn = env.body.querySelector('#qsb-ticket-inbox-btn');
  const fbBtn = env.body.querySelector('#qsb-feedback-btn');
  const clBtn = env.body.querySelector('#qsb-changelog-btn');
  const stBtn = env.body.querySelector('#qsb-settings-btn');
  assert.ok(inboxBtn && fbBtn && clBtn && stBtn, '四个顶栏按钮均应默认挂载');
  const idx = el => env.cluster.children.indexOf(el);
  assert.ok(
    idx(inboxBtn) < idx(fbBtn) && idx(fbBtn) < idx(clBtn) && idx(clBtn) < idx(stBtn) && idx(stBtn) < idx(env.trigger),
    '顶栏顺序应为 [信封, 反馈, 更新说明, 设置, 用户头像]'
  );
  assert.equal(stBtn.querySelector('.qsb-st-dot'), null, '全开状态不应显示状态指示点');

  // 先打开工单信封，点击设置按钮应互斥关闭信封并打开设置 <dialog>
  inboxBtn.dispatch('click');
  assert.equal(env.pageWinObj.__QSB_TICKET_INBOX__.getState().open, true);
  stBtn.dispatch('click');
  assert.equal(env.pageWinObj.__QSB_TICKET_INBOX__.getState().open, false, '打开设置应互斥关闭工单历史面板');

  const dialog = env.body.querySelector('#qsb-settings-dialog');
  assert.ok(dialog, '点击设置按钮应打开设置弹窗');
  assert.equal(dialog.tagName, 'DIALOG');
  assert.equal(dialog.getAttribute('closedby'), 'any');
  assert.equal(dialog.getAttribute('aria-labelledby'), 'qsb-st-title');
  assert.equal(stApi.getState().open, true);

  // 关闭单个页面模块：应持久化并点亮琥珀色状态点
  const modSwitch = dialog.querySelector('#qsb-st-mod-dataCenter');
  assert.ok(modSwitch, '模块 Tab 应包含数据中心开关');
  modSwitch.checked = false;
  modSwitch.dispatch('change');
  assert.equal(stApi.isModuleEnabled('dataCenter'), false);
  assert.equal(gmStore.qsb_settings_v1.modules.dataCenter, false);
  const partialDot = stBtn.querySelector('.qsb-st-dot');
  assert.ok(partialDot && partialDot.className.includes('qsb-st-dot--partial'), '停用部分模块应显示琥珀色状态点');
  assert.ok(stBtn.title.includes('已停用 1 个页面模块'));

  // 关闭总开关：应点亮灰色状态点并使全部模块查询返回 false
  const masterSwitch = dialog.querySelector('#qsb-st-master-enabled');
  masterSwitch.checked = false;
  masterSwitch.dispatch('change');
  assert.equal(stApi.isModuleEnabled('taskExecute'), false);
  assert.equal(stApi.isModuleEnabled('taskManagement'), false);
  const pausedDot = stBtn.querySelector('.qsb-st-dot');
  assert.ok(pausedDot && pausedDot.className.includes('qsb-st-dot--paused'), '总开关暂停应显示灰色状态点');
  assert.ok(stBtn.title.includes('页面增强已暂停'));

  // 切到「顶栏与偏好配置」Tab：隐藏反馈按钮与书本按钮，设置按钮必须保留
  const generalTab = dialog.querySelector('[data-tab="general"]');
  assert.ok(generalTab, '应包含顶栏与偏好配置 Tab');
  generalTab.dispatch('click');
  const fbSwitch = dialog.querySelector('#qsb-st-hdr-feedback');
  const clSwitch = dialog.querySelector('#qsb-st-hdr-changelog');
  assert.ok(fbSwitch && clSwitch, '应包含顶栏图标显隐开关');
  fbSwitch.checked = false;
  fbSwitch.dispatch('change');
  dialog.querySelector('#qsb-st-hdr-changelog').checked = false;
  dialog.querySelector('#qsb-st-hdr-changelog').dispatch('change');
  assert.equal(env.body.querySelector('#qsb-feedback-btn'), null, '关闭后应立即移除反馈按钮');
  assert.equal(env.body.querySelector('#qsb-changelog-btn'), null, '关闭后应立即移除书本按钮');
  assert.ok(env.body.querySelector('#qsb-settings-btn'), '设置按钮必须始终常驻');

  // 调整静默同步间隔并关闭自动静默同步
  const syncMinSel = dialog.querySelector('#qsb-st-pref-ticketSilentSyncMinutes');
  assert.ok(syncMinSel, '应包含工单静默同步间隔下拉');
  syncMinSel.value = '15';
  syncMinSel.dispatch('change');
  assert.equal(stApi.get().prefs.ticketSilentSyncMinutes, 15);

  const silentSwitch = dialog.querySelector('#qsb-st-pref-ticketSilentSync');
  silentSwitch.checked = false;
  silentSwitch.dispatch('change');
  assert.equal(stApi.get().prefs.ticketSilentSync, false);

  // 点击「恢复默认」：全部还原、隐藏按钮重新按次序挂回、状态点消失
  dialog.querySelector('.qsb-st-reset-btn').dispatch('click');
  assert.equal(stApi.get().enabled, true);
  assert.equal(stApi.isModuleEnabled('dataCenter'), true);
  assert.equal(stApi.get().prefs.ticketSilentSyncMinutes, 5);
  assert.ok(env.body.querySelector('#qsb-feedback-btn'), '恢复默认后应重新挂载反馈按钮');
  assert.ok(env.body.querySelector('#qsb-changelog-btn'), '恢复默认后应重新挂载书本按钮');
  assert.equal(stBtn.querySelector('.qsb-st-dot'), null, '恢复默认后状态点应清除');

  // 键盘 Enter 再次激活按钮应关闭弹窗；__qsbCleanup 彻底清理
  stBtn.dispatch('keydown', { key: 'Enter', preventDefault() { } });
  assert.equal(stApi.getState().open, false);
  env.pageWinObj.__qsbCleanup();
  assert.equal(env.body.querySelector('#qsb-settings-btn'), null);
  assert.equal(env.body.querySelector('#qsb-settings-dialog'), null);
});

test('模块侵入开关与行为偏好：热关闭立即 teardown 还原页面、关闭报错预加载与自动更新/公告', async () => {
  const tableData = {
    headers: ['计划名称', '店铺', '取数执行'],
    rows: [{ key: 'job-101', cells: ['计划A', '旗舰店', '失败'] }],
  };
  const env = createEnv({
    pathname: TARGET,
    withForm: true,
    table: tableData,
    onFetch(url) {
      if (url.includes('/exeOrder/record/new')) {
        return { code: '10000', bizData: { total: '0', pages: '1', records: [] } };
      }
      return { code: '10000', bizData: { records: [] } };
    },
  });
  env.boot();
  await env.flushAsync();

  const stApi = env.ctx.__QSB_SETTINGS__;
  assert.ok(stApi, 'taskExecute 环境应暴露 __QSB_SETTINGS__');
  assert.ok(env.bar.value, '默认启用时筛选栏应已注入');
  assert.equal(stApi.getState().activePage, 'taskExecute');

  // 热关闭 taskExecute 模块：立即执行 teardown 移除筛选栏并清空 activePage
  stApi.update({ modules: { taskExecute: false } });
  assert.equal(env.bar.value, null, '关闭 taskExecute 模块后应立即物理移除筛选栏');
  assert.equal(stApi.getState().activePage, null, '关闭当前模块后 activePage 应置空');

  // 关闭状态下到达的 /job/record/new 列表响应不得触发任何后台预加载请求
  const fetchBefore = env.fetchCalls.length;
  const xhrOff = new env.FakeXHR();
  xhrOff.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/job/record/new');
  xhrOff.responseText = JSON.stringify({
    code: '10000',
    bizData: { records: [{ jobUuid: 'job-101', rpaStatus: 3, lastStartTime: '2026-12-01 09:00:00' }] },
  });
  xhrOff.send(JSON.stringify({ dateTime: '2026-12-01' }));
  xhrOff.fire('load');
  await env.flushAsync();
  assert.equal(env.fetchCalls.length, fetchBefore, '模块关闭时列表响应不得发起预加载或运行中查询');

  // 重新开启 taskExecute 但关闭 prefs.errorPreload：筛选栏恢复注入，但列表响应不启动后台报错预加载
  stApi.update({ modules: { taskExecute: true }, prefs: { errorPreload: false } });
  await env.flushAsync();
  assert.ok(env.bar.value, '重新开启 taskExecute 后应立即重新注入筛选栏');

  const workCallsBefore = env.fetchCalls.filter(c => c.url.includes('/work/')).length;
  const xhrNoPreload = new env.FakeXHR();
  xhrNoPreload.open('POST', '/frameWorkPortal/opt/qymall/1.0.0/job/record/new');
  xhrNoPreload.responseText = JSON.stringify({
    code: '10000',
    bizData: { records: [{ jobUuid: 'job-202', rpaStatus: 3, lastStartTime: '2026-12-01 10:00:00' }] },
  });
  xhrNoPreload.send(JSON.stringify({ dateTime: '2026-12-01' }));
  xhrNoPreload.fire('load');
  await env.flushAsync();
  const workCallsAfter = env.fetchCalls.filter(c => c.url.includes('/work/')).length;
  assert.equal(workCallsAfter, workCallsBefore, '关闭报错自动预加载后不得自动拉取异常明细');

  // 启动偏好测试：关闭自动更新检测、自动弹公告与后台静默同步
  const gmStorePrefs = {
    qsb_settings_v1: {
      enabled: true,
      prefs: { autoCheckUpdate: false, autoOpenChangelog: false, ticketSilentSync: false },
    },
    qsb_ops_session_v1: { token: 'tok-1', userId: '1001', account: 'u1', name: '测试' },
    qsb_ticket_history_v1: [{ id: '1', orderNo: 'WO1', status: 'PENDING', createdAt: Date.now() }],
  };
  const envMuted = createInboxEnv({
    gmStore: gmStorePrefs,
    pageResponse: { list: [] },
    remoteScriptText: '// @version      9.9.9\n',
  });
  await envMuted.drain();
  assert.equal(envMuted.body.querySelector('#qsb-changelog-dialog'), null, '关闭升版自动弹窗后不得自动打开公告');
  assert.equal(envMuted.body.querySelector('#qsb-update-toast'), null, '关闭自动更新检测后不得弹更新提示');
  assert.equal(
    envMuted.gmRequests.filter(r => r.url.includes('qushubao-userscripts.user.js')).length,
    0,
    '关闭自动更新检测后不得请求远端脚本'
  );
  assert.equal(envMuted.pageWinObj.__QSB_TICKET_INBOX__.maybeSilentSync(), false, '关闭后台静默同步后 maybeSilentSync 应返回 false');
});

test('运维系统工单直达开关：关闭 opsJump 时保留登录态同步但不注入直达栏', async () => {
  const { makeNode, setRoot } = createWizardNodeFactory();
  const body = makeNode('body');
  setRoot(body);
  const head = makeNode('head');
  const tail = makeNode('div');
  tail.className = 'ticket-query-tail';
  body.appendChild(tail);

  const gmStore = {
    qsb_settings_v1: { enabled: true, modules: { opsJump: false } },
  };
  const timers = [];
  const doc = {
    readyState: 'complete',
    body,
    head,
    documentElement: makeNode('html'),
    getElementById: id => body.querySelector('#' + id) || head.querySelector('#' + id),
    createElement: tag => makeNode(tag),
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener() { },
    removeEventListener() { },
  };
  const pageWinObj = {
    XMLHttpRequest: class { open() { } setRequestHeader() { } send() { } addEventListener() { } },
    fetch: async () => ({ ok: true, json: async () => ({}), clone: () => ({ json: async () => ({}) }) }),
    history: { pushState() { }, replaceState() { } },
    addEventListener() { },
    removeEventListener() { },
  };
  const sandbox = {
    console: { log() { }, warn() { }, error() { }, info() { } },
    location: { hostname: 'dep-cloud-fe-ops.ii-ai.tech', pathname: '/tickets', search: '', href: 'https://dep-cloud-fe-ops.ii-ai.tech/tickets' },
    document: doc,
    unsafeWindow: pageWinObj,
    XMLHttpRequest: pageWinObj.XMLHttpRequest,
    fetch: pageWinObj.fetch,
    history: pageWinObj.history,
    navigator: {},
    sessionStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    localStorage: {
      getItem: k => ({ ops_token: 'ops-tok-123', ops_userId: '2094977308468211714', ops_account: 'qa', ops_name: 'QA' }[k] || null),
      setItem() { },
      removeItem() { },
    },
    GM_getValue: (k, fb) => (k in gmStore ? gmStore[k] : fb),
    GM_setValue: (k, v) => { gmStore[k] = v; },
    GM_deleteValue: k => { delete gmStore[k]; },
    MutationObserver: class { observe() { } disconnect() { } },
    URLSearchParams, URL,
    setTimeout: fn => { timers.push(fn); return timers.length; },
    clearTimeout() { }, setInterval() { return 1; }, clearInterval() { },
    addEventListener() { }, removeEventListener() { },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(SRC, sandbox);
  while (timers.length) timers.shift()();

  assert.equal(gmStore.qsb_ops_session_v1?.token, 'ops-tok-123', '关闭 opsJump 时登录态同步仍应正常工作');
  assert.equal(body.querySelector('.qsb-ops-jump'), null, '关闭 opsJump 时不得注入工单号直达框');
});

test('一键提工单：计划视图当天记录待运行(startTime=null)时不回退昨天且仅请求当日与当次 Work', async () => {
  const gmStore = {
    qsb_ops_session_v1: { token: 'ops-tok-plan', userId: '2094965593290600449', account: '青藤', name: '青藤', syncedAt: Date.now() }
  };
  const { makeNode, setRoot } = createWizardNodeFactory();
  const timers = [];
  const drain = async (limit = 400) => {
    for (let i = 0; i < limit && timers.length; i++) {
      timers.shift()();
      await new Promise(r => setImmediate(r));
    }
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
  };
  const today = localYmd();
  const d = new Date();
  d.setDate(d.getDate() - 1);
  const pad = n => (n < 10 ? '0' : '') + n;
  const yesterday = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  d.setDate(d.getDate() - 1);
  const twoDaysAgo = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  const body = makeNode('body');
  setRoot(body);
  const head = makeNode('head');
  const dateSpan = makeNode('span');
  dateSpan.className = 'group-hover/date:text-[#FE7039] text-[#FE7039]';
  dateSpan.textContent = today;
  body.appendChild(dateSpan);

  const table = makeNode('div'); table.className = 'ant-table';
  const thead = makeNode('div'); thead.className = 'ant-table-thead';
  ['计划名称', '店铺', '取数执行', '最近运行开始时间', '操作'].forEach(h => {
    const th = makeNode('th'); th.textContent = h; thead.appendChild(th);
  });
  const tbody = makeNode('div'); tbody.className = 'ant-table-tbody';
  const row = makeNode('tr'); row.className = 'ant-table-row';
  row.setAttribute('data-row-key', '5c278e3a31ef6063d4d340de0f725d81');
  ['振德医疗002-淘系-天猫超市天机', '115005508-振德医疗', '待运行1', '--', ''].forEach((txt, idx) => {
    const td = makeNode('td');
    if (idx === 4) {
      const a = makeNode('a'); a.textContent = '运行详情';
      td.appendChild(a);
      td.textContent = '运行详情';
    } else {
      td.textContent = txt;
    }
    row.appendChild(td);
  });
  tbody.appendChild(row);
  table.appendChild(thead);
  table.appendChild(tbody);
  body.appendChild(table);

  const doc = {
    readyState: 'complete',
    title: '振德医疗用品股份有限公司',
    cookie: 'SHIZAI_DIGITAL_EMPLOYEE_PORTAL_USER_TOKEN=portal-tok',
    body, head,
    documentElement: (() => { const html = makeNode('html'); html.appendChild = c => { body.appendChild(c); return c; }; return html; })(),
    getElementById: id => body.querySelector('#' + id) || head.querySelector('#' + id),
    createElement: tag => makeNode(tag),
    querySelector: sel => (sel === '.ant-table' ? table : body.querySelector(sel)),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener() { }, removeEventListener() { }
  };

  const detailCalls = [];
  const workListCalls = [];
  const pageWinObj = {
    XMLHttpRequest: class { open() { } setRequestHeader() { } send() { } addEventListener() { } },
    fetch: async (url, opts) => {
      let json = { code: '10000', bizData: {} };
      let reqBody = {};
      try { reqBody = JSON.parse((opts && opts.body) || '{}'); } catch (_) { }
      if (String(url).includes('/job/record/detail/new')) {
        detailCalls.push(reqBody.dateTime);
        if (reqBody.dateTime === today) {
          json = {
            code: '10000',
            bizData: {
              records: [{
                exeOrderUuid: 'exe-today', workUuid: 'work-today-pending',
                planName: '振德医疗002-淘系-天猫超市天机', storeName: '115005508-振德医疗',
                startTime: null, endTime: null, bizStartTime: yesterday, bizEndTime: yesterday, rpaStatus: 2
              }]
            }
          };
        } else {
          json = {
            code: '10000',
            bizData: {
              records: [{
                exeOrderUuid: 'exe-yest', workUuid: 'work-yest-1',
                planName: '振德医疗002-淘系-天猫超市天机', storeName: '115005508-振德医疗',
                startTime: `${yesterday} 14:07:57`, bizStartTime: twoDaysAgo, bizEndTime: twoDaysAgo, rpaStatus: 5
              }]
            }
          };
        }
      } else if (String(url).includes('/job/record/work/list')) {
        workListCalls.push(reqBody.exeOrderUuid);
        if (reqBody.exeOrderUuid === 'exe-today') {
          json = {
            code: '10000',
            bizData: [
              { workUuid: 'work-today-pending', executeOrderUuid: 'exe-today', shopName: '115005508-振德医疗', startTime: null, rpaStatus: 2 },
              { workUuid: 'work-today-failed', executeOrderUuid: 'exe-today', shopName: '115005508-振德医疗', startTime: `${today} 07:30:03`, rpaStatus: 3 }
            ]
          };
        } else {
          json = {
            code: '10000',
            bizData: [
              { workUuid: 'work-yest-1', executeOrderUuid: 'exe-yest', shopName: '115005508-振德医疗', startTime: `${yesterday} 14:07:57`, rpaStatus: 5 },
              { workUuid: 'work-yest-fail', executeOrderUuid: 'exe-yest', shopName: '115005508-振德医疗', startTime: `${yesterday} 13:38:42`, rpaStatus: 3 }
            ]
          };
        }
      } else if (String(url).includes('/work/result/new')) {
        const byWork = {
          'work-today-failed': { appName: '天猫超市-商品分析明细查询', shopName: '115005508-振德医疗', errCode: '3001', errMessage: '今日报错', description: '3001#今日详情', dbStatus: '3', workUuid: 'work-today-failed', executeOrderUuid: 'exe-today', startTime: `${today} 07:30:03` },
          'work-yest-fail': { appName: '天猫超市-商品分析明细查询', shopName: '115005508-振德医疗', errCode: '3001', errMessage: '昨日报错', description: '3001#昨日详情', dbStatus: '3', workUuid: 'work-yest-fail', executeOrderUuid: 'exe-yest', startTime: `${yesterday} 13:38:42` }
        };
        json = { code: '10000', bizData: { output: { result: [byWork[reqBody.workUuid]].filter(Boolean) } } };
      }
      return { ok: true, json: async () => json, clone: () => ({ json: async () => json }) };
    },
    history: { pushState() { }, replaceState() { } },
    addEventListener() { }
  };

  const sandbox = {
    console: { log() { }, warn() { }, error() { }, info() { } },
    location: { hostname: 'dep.ai-indeed.com', pathname: '/mallQuan/taskExecuteManagementV2', search: '?tenantId=1968260425308483586' },
    document: doc, unsafeWindow: pageWinObj, XMLHttpRequest: pageWinObj.XMLHttpRequest, fetch: pageWinObj.fetch, history: pageWinObj.history,
    navigator: { clipboard: { writeText: async () => { } } },
    sessionStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    localStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    GM_getValue: (k, fb) => (k in gmStore ? gmStore[k] : fb),
    GM_setValue: (k, v) => { gmStore[k] = v; },
    GM_deleteValue: k => delete gmStore[k],
    GM_openInTab: () => { },
    GM_xmlhttpRequest: opts => {
      let res = { success: true, bizData: {} };
      if (opts.url.includes('/work-order/meta')) {
        res = { success: true, bizData: { issueTypes: [{ value: 'DATA_EXECUTION_EXCEPTION', label: '取数执行异常' }], priorities: [{ value: 'MEDIUM', label: '中' }] } };
      } else if (opts.url.includes('/create/assignees')) {
        res = { success: true, bizData: [{ type: 'USER', userId: '2094977308468211714', deptId: '3', label: 'L2工单组（国内）' }] };
      } else if (opts.url.includes('/create/tenants')) {
        res = { success: true, bizData: [{ tenantId: '1968260425308483586', label: '振德医疗用品股份有限公司' }] };
      } else if (opts.url.includes('/create/connectors')) {
        res = { success: true, bizData: [{ connectorId: '1809856343543721986', label: '天猫超市-商品分析明细查询' }] };
      } else if (opts.url.includes('/create/stores')) {
        res = { success: true, bizData: [{ storeId: '101', storeName: '115005508-振德医疗' }] };
      } else if (opts.url.includes('/create/works')) {
        res = { success: true, bizData: [{ workUuid: 'work-today-pending', executeOrderUuid: 'exe-today' }, { workUuid: 'work-today-failed', executeOrderUuid: 'exe-today' }] };
      }
      opts.onload({ status: 200, responseText: JSON.stringify(res) });
    },
    MutationObserver: class { observe() { } disconnect() { } },
    Headers: class { get() { return null; } },
    FormData: class { },
    AbortController: class { constructor() { this.signal = { aborted: false }; } abort() { } },
    NodeFilter: { SHOW_TEXT: 4 }, URLSearchParams, URL, TextEncoder,
    setTimeout: (fn, ms = 0) => { timers.push(fn); return timers.length; },
    clearTimeout() { }, setInterval() { return 1; }, clearInterval() { },
    addEventListener() { }, removeEventListener() { }, alert() { }
  };
  sandbox.window = { open() { }, addEventListener() { }, removeEventListener() { } };

  vm.runInContext(SRC, vm.createContext(sandbox));
  await drain();

  row.querySelector('.qsb-ticket-btn').click();
  await drain();

  assert.deepEqual(detailCalls, [today], '当日已有运行记录时应仅请求当日 detail/new，不再发 ±1 天请求');
  assert.deepEqual(workListCalls, ['exe-today'], '应仅请求当日执行订单的 work/list');

  const shadowEl = body.querySelector('#qsb-ticket-root').shadowRoot;
  const workValues = shadowEl.querySelectorAll('input[name="qsbtWorkItem"]').map(el => el.getAttribute('value'));
  assert.deepEqual(workValues.slice().sort(), ['work-today-failed', 'work-today-pending'], 'Work 下拉应仅包含今天的 2 个 Work');
  assert.deepEqual(
    shadowEl.querySelectorAll('input[name="qsbtWorkItem"]:checked').map(el => el.getAttribute('value')),
    ['work-today-failed'],
    '应默认勾选今天的失败 Work，而非昨天的'
  );
  assert.equal(shadowEl.querySelector('#qsbtDescription').value, '3001#今日详情');
});

test('一键提工单：运行记录视图(parent-/child- 行键)直连 work/list 与 /job/detail 加载连接器和对应 Work', async () => {
  const gmStore = {
    qsb_ops_session_v1: { token: 'ops-tok-rec', userId: '2094965593290600449', account: '青藤', name: '青藤', syncedAt: Date.now() }
  };
  const { makeNode, setRoot } = createWizardNodeFactory();
  const timers = [];
  const drain = async (limit = 400) => {
    for (let i = 0; i < limit && timers.length; i++) {
      timers.shift()();
      await new Promise(r => setImmediate(r));
    }
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
  };
  const today = localYmd();

  const body = makeNode('body');
  setRoot(body);
  const head = makeNode('head');

  const table = makeNode('div'); table.className = 'ant-table';
  const thead = makeNode('div'); thead.className = 'ant-table-thead';
  ['计划名称', '运行记录ID', '店铺名称', '取数执行', '最近运行开始时间', '操作'].forEach(h => {
    const th = makeNode('th'); th.textContent = h; thead.appendChild(th);
  });
  const tbody = makeNode('div'); tbody.className = 'ant-table-tbody';

  const parentRow = makeNode('tr'); parentRow.className = 'ant-table-row';
  parentRow.setAttribute('data-row-key', 'parent-exeRun1-workRunPending');
  parentRow.__reactFiber$test = {
    memoizedProps: {
      record: {
        exeOrderUuid: 'exeRun1',
        workUuid: 'workRunPending',
        planId: '1986320716189446145',
        planName: '振德医疗002-淘系',
        storeName: '115005508-振德医疗',
        startTime: null
      }
    }
  };
  ['振德医疗002-淘系', 'exeRun1', '115005508-振德医疗', '待运行', '--', ''].forEach((txt, idx) => {
    const td = makeNode('td');
    if (idx === 5) {
      const a = makeNode('a'); a.textContent = '运行详情';
      td.appendChild(a);
      td.textContent = '运行详情';
    } else {
      td.textContent = txt;
    }
    parentRow.appendChild(td);
  });

  const childRow = makeNode('tr'); childRow.className = 'ant-table-row task-execute-child-row';
  childRow.setAttribute('data-row-key', 'parent-exeRun1-workRunPending-child-workRunPending');
  childRow.__reactFiber$test = parentRow.__reactFiber$test;
  ['振德医疗002-淘系', 'workRunPending', '115005508-振德医疗', '待运行', '--', ''].forEach((txt, idx) => {
    const td = makeNode('td');
    if (idx === 5) {
      const a = makeNode('a'); a.textContent = '运行详情';
      td.appendChild(a);
      td.textContent = '运行详情';
    } else {
      td.textContent = txt;
    }
    childRow.appendChild(td);
  });

  tbody.appendChild(parentRow);
  tbody.appendChild(childRow);
  table.appendChild(thead);
  table.appendChild(tbody);
  body.appendChild(table);

  const doc = {
    readyState: 'complete',
    title: '振德医疗用品股份有限公司',
    cookie: 'SHIZAI_DIGITAL_EMPLOYEE_PORTAL_USER_TOKEN=portal-tok',
    body, head,
    documentElement: (() => { const html = makeNode('html'); html.appendChild = c => { body.appendChild(c); return c; }; return html; })(),
    getElementById: id => body.querySelector('#' + id) || head.querySelector('#' + id),
    createElement: tag => makeNode(tag),
    querySelector: sel => (sel === '.ant-table' ? table : body.querySelector(sel)),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener() { }, removeEventListener() { }
  };

  const portalCalls = [];
  const opsCalls = [];
  const pageWinObj = {
    XMLHttpRequest: class { open() { } setRequestHeader() { } send() { } addEventListener() { } },
    fetch: async (url, opts) => {
      let json = { code: '10000', bizData: {} };
      let reqBody = {};
      try { reqBody = JSON.parse((opts && opts.body) || '{}'); } catch (_) { }
      portalCalls.push({ url: String(url), reqBody });
      if (String(url).includes('/job/detail')) {
        json = { code: '10000', bizData: { id: '1986320716189446145', jobUuid: '5c278e3a31ef6063d4d340de0f725d81' } };
      } else if (String(url).includes('/job/record/work/list')) {
        json = {
          code: '10000',
          bizData: [
            { workUuid: 'workRunPending', executeOrderUuid: 'exeRun1', shopName: '115005508-振德医疗', startTime: null, rpaStatus: 2 },
            { workUuid: 'workRunFailed', executeOrderUuid: 'exeRun1', shopName: '115005508-振德医疗', startTime: `${today} 07:30:03`, rpaStatus: 3 }
          ]
        };
      } else if (String(url).includes('/work/result/new')) {
        const byWork = {
          workRunFailed: { appName: '天猫超市-商品分析明细查询', shopName: '115005508-振德医疗', errCode: '3001', errMessage: '元素失败', description: '3001#运行记录视图详情', dbStatus: '3', workUuid: 'workRunFailed', executeOrderUuid: 'exeRun1', startTime: `${today} 07:30:03` }
        };
        json = { code: '10000', bizData: { output: { result: [byWork[reqBody.workUuid]].filter(Boolean) } } };
      }
      return { ok: true, json: async () => json, clone: () => ({ json: async () => json }) };
    },
    history: { pushState() { }, replaceState() { } },
    addEventListener() { }
  };

  const sandbox = {
    console: { log() { }, warn() { }, error() { }, info() { } },
    location: { hostname: 'dep.ai-indeed.com', pathname: '/mallQuan/taskExecuteManagementV2', search: '?tenantId=1968260425308483586' },
    document: doc, unsafeWindow: pageWinObj, XMLHttpRequest: pageWinObj.XMLHttpRequest, fetch: pageWinObj.fetch, history: pageWinObj.history,
    navigator: { clipboard: { writeText: async () => { } } },
    sessionStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    localStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    GM_getValue: (k, fb) => (k in gmStore ? gmStore[k] : fb),
    GM_setValue: (k, v) => { gmStore[k] = v; },
    GM_deleteValue: k => delete gmStore[k],
    GM_openInTab: () => { },
    GM_xmlhttpRequest: opts => {
      const payload = JSON.parse(opts.data || '{}');
      opsCalls.push({ url: opts.url, payload });
      let res = { success: true, bizData: {} };
      if (opts.url.includes('/work-order/meta')) {
        res = { success: true, bizData: { issueTypes: [{ value: 'DATA_EXECUTION_EXCEPTION', label: '取数执行异常' }], priorities: [{ value: 'MEDIUM', label: '中' }] } };
      } else if (opts.url.includes('/create/assignees')) {
        res = { success: true, bizData: [{ type: 'USER', userId: '2094977308468211714', deptId: '3', label: 'L2工单组（国内）' }] };
      } else if (opts.url.includes('/create/tenants')) {
        res = { success: true, bizData: [{ tenantId: '1968260425308483586', label: '振德医疗用品股份有限公司' }] };
      } else if (opts.url.includes('/create/connectors')) {
        res = payload.jobUuid === '5c278e3a31ef6063d4d340de0f725d81'
          ? { success: true, bizData: [{ connectorId: '1809856343543721986', label: '天猫超市-商品分析明细查询' }] }
          : { success: true, bizData: [] };
      } else if (opts.url.includes('/create/stores')) {
        res = { success: true, bizData: [{ storeId: '101', storeName: '115005508-振德医疗' }] };
      } else if (opts.url.includes('/create/works')) {
        res = payload.jobUuid === '5c278e3a31ef6063d4d340de0f725d81'
          ? {
            success: true,
            bizData: [
              { workUuid: 'workRunPending', executeOrderUuid: 'exeRun1' },
              { workUuid: 'workRunFailed', executeOrderUuid: 'exeRun1' },
              { workUuid: 'workOtherOrderSameDay', executeOrderUuid: 'exeOtherRun' }
            ]
          }
          : { success: true, bizData: [] };
      }
      opts.onload({ status: 200, responseText: JSON.stringify(res) });
    },
    MutationObserver: class { observe() { } disconnect() { } },
    Headers: class { get() { return null; } },
    FormData: class { },
    AbortController: class { constructor() { this.signal = { aborted: false }; } abort() { } },
    NodeFilter: { SHOW_TEXT: 4 }, URLSearchParams, URL, TextEncoder,
    setTimeout: (fn, ms = 0) => { timers.push(fn); return timers.length; },
    clearTimeout() { }, setInterval() { return 1; }, clearInterval() { },
    addEventListener() { }, removeEventListener() { }, alert() { }
  };
  sandbox.window = { open() { }, addEventListener() { }, removeEventListener() { } };

  vm.runInContext(SRC, vm.createContext(sandbox));
  await drain();

  // 1. 点击父行工单按钮
  parentRow.querySelector('.qsb-ticket-btn').click();
  await drain();

  assert.equal(portalCalls.some(c => c.url.includes('/job/record/detail/new')), false, '运行记录视图不应请求 /job/record/detail/new');
  assert.ok(portalCalls.some(c => c.url.includes('/job/record/work/list') && c.reqBody.exeOrderUuid === 'exeRun1'), '应直接用 exeOrderUuid 查 work/list');
  assert.ok(portalCalls.some(c => c.url.includes('/job/detail') && c.reqBody.id === '1986320716189446145'), '应通过 planId 补查真实 jobUuid');

  const connCall = opsCalls.find(c => c.url.includes('/create/connectors'));
  assert.equal(connCall.payload.jobUuid, '5c278e3a31ef6063d4d340de0f725d81', '运维连接器接口应收到真实 jobUuid');

  let shadowEl = body.querySelector('#qsb-ticket-root').shadowRoot;
  assert.equal(
    shadowEl.querySelector('#qsbtConnector').value,
    '天猫超市-商品分析明细查询',
    '应成功加载并选中内部连接器'
  );
  assert.deepEqual(
    shadowEl.querySelectorAll('input[name="qsbtWorkItem"]').map(el => el.getAttribute('value')).sort(),
    ['workRunFailed', 'workRunPending'],
    'Work 列表应只保留当前执行订单 exeRun1 下的 Work，过滤同日其他订单'
  );
  assert.deepEqual(
    shadowEl.querySelectorAll('input[name="qsbtWorkItem"]:checked').map(el => el.getAttribute('value')),
    ['workRunFailed'],
    '父行默认应选中失败 Work'
  );
  shadowEl.fire('click', shadowEl.querySelector('[data-a="close"]'));
  await drain();

  // 2. 点击展开子行工单按钮：应缓存跳过 /job/detail，且默认锁定该子行 Work
  const detailCountBeforeChild = portalCalls.filter(c => c.url.includes('/job/detail')).length;
  childRow.querySelector('.qsb-ticket-btn').click();
  await drain();

  assert.equal(
    portalCalls.filter(c => c.url.includes('/job/detail')).length,
    detailCountBeforeChild,
    '同计划再次点击应命中 planId->jobUuid 缓存，不再重复请求 /job/detail'
  );
  shadowEl = body.querySelector('#qsb-ticket-root').shadowRoot;
  assert.deepEqual(
    shadowEl.querySelectorAll('input[name="qsbtWorkItem"]:checked').map(el => el.getAttribute('value')),
    ['workRunPending'],
    '点击特定子行工单按钮时应默认锁定该子行对应 Work'
  );
});

test('运行情况分析：24h并发机器人数扫描线、计划维度成功率、甘特重试变黄与仅最新失败workId聚类', () => {
  const env = createEnv({ pathname: '/mallQuan/taskExecuteManagementV2' });
  env.boot();
  const ra = env.ctx.__QSB_RUN_ANALYSIS__;
  assert.ok(ra, '应暴露 __QSB_RUN_ANALYSIS__ 调试与测试接口');

  // 1. 24h 并发机器人数：重叠合并、无缝衔接、瞬时峰值 vs 活跃台数
  const hourly = ra.computeHourlyRobots([
    // 08点：BotA 08:10~08:30（同机器有重叠08:15~08:25只算1台），BotB 08:20~08:40（与BotA重叠→峰值2），BotC 08:40~08:50（与BotB无缝衔接→峰值仍为2，活跃3）
    { botName: 'BotA', startTime: '2026-12-03 08:10:00', endTime: '2026-12-03 08:30:00', elapsedTime: 1200, isPending: false, isRunning: false },
    { botName: 'BotA', startTime: '2026-12-03 08:15:00', endTime: '2026-12-03 08:25:00', elapsedTime: 600, isPending: false, isRunning: false },
    { botName: 'BotB', startTime: '2026-12-03 08:20:00', endTime: '2026-12-03 08:40:00', elapsedTime: 1200, isPending: false, isRunning: false },
    { botName: 'BotC', startTime: '2026-12-03 08:40:00', endTime: '2026-12-03 08:50:00', elapsedTime: 600, isPending: false, isRunning: false },
    // 10点：BotA 10:05~10:15，BotB 10:30~10:40（不重叠→峰值1，活跃2）
    { botName: 'BotA', startTime: '2026-12-03 10:05:00', endTime: '2026-12-03 10:15:00', elapsedTime: 600, isPending: false, isRunning: false },
    { botName: 'BotB', startTime: '2026-12-03 10:30:00', endTime: '2026-12-03 10:40:00', elapsedTime: 600, isPending: false, isRunning: false },
  ], '2026-12-03', Date.parse('2026-12-03T12:00:00+08:00'));

  assert.equal(hourly[8].peakRobots, 2, '08点瞬时峰值并发机器人数应为 2（同机器重叠与边界衔接均不误加）');
  assert.equal(hourly[8].activeRobots, 3, '08点活跃机器人数应为 3');
  assert.equal(hourly[8].peakTime, '08:20', '08点峰值时刻应为 08:20');
  assert.equal(hourly[10].peakRobots, 1, '10点两台机器错峰运行，瞬时峰值应为 1');
  assert.equal(hourly[10].activeRobots, 2, '10点活跃机器人数应为 2');

  // 2. 综合快照分析：计划级成功率、全量耗时、重试变黄、最新失败聚类、负面词排除
  const snapshot = {
    schemaVersion: 1,
    tenantId: '1946153261592666113',
    tenantName: '测试租户',
    date: '2026-12-03',
    fetchedAt: '2026-12-03 12:00:00',
    complete: true,
    partial: false,
    warnings: [],
    planRecords: {
      // 计划1：先失败 work1，后同 exeOrderUuid 重试成功 work2 → 计划算成功；耗时两笔都要；work1 染黄；不进异常聚类
      '1000000000000000001': {
        planKey: '1000000000000000001',
        jobUuid: 'job-1',
        planId: '1000000000000000001',
        jobName: '日常-重试恢复计划',
        botName: 'BotA',
        storeName: '店铺甲',
        rpaStatus: '5',
        lastStartTime: '2026-12-03 08:30:00',
        lastEndTime: '2026-12-03 08:35:00',
        works: [
          { workUuid: 'w-1-fail', exeOrderUuid: 'ord-1', jobName: '日常-重试恢复计划', storeName: '店铺甲', botName: 'BotA', startTime: '2026-12-03 08:00:00', endTime: '2026-12-03 08:10:00', elapsedTime: 600, rpaStatus: '3' },
          { workUuid: 'w-1-ok', exeOrderUuid: 'ord-1', jobName: '日常-重试恢复计划', storeName: '店铺甲', botName: 'BotA', startTime: '2026-12-03 08:30:00', endTime: '2026-12-03 08:35:00', elapsedTime: 300, rpaStatus: '5' },
        ],
        latestWorkUuid: 'w-1-ok',
        latestFailedBlocks: [{ errCode: '2001', blockName: '旧报错不应出现', errMessage: '应被忽略' }],
        l4Status: 'not_needed',
      },
      // 计划2：最新失败 work3 → 计划算失败；染红；仅此最新失败进异常聚类
      '1000000000000000002': {
        planKey: '1000000000000000002',
        jobUuid: 'job-2',
        planId: '1000000000000000002',
        jobName: '日常-持续失败计划',
        botName: 'BotB',
        storeName: '店铺乙',
        rpaStatus: '3',
        lastStartTime: '2026-12-03 09:00:00',
        lastEndTime: '2026-12-03 09:05:00',
        works: [
          { workUuid: 'w-2-fail', exeOrderUuid: 'ord-2', jobName: '日常-持续失败计划', storeName: '店铺乙', botName: 'BotB', startTime: '2026-12-03 09:00:00', endTime: '2026-12-03 09:05:00', elapsedTime: 300, rpaStatus: '3' },
        ],
        latestWorkUuid: 'w-2-fail',
        latestFailedBlocks: [
          { errCode: '3301', blockName: '生意参谋-登录', errMessage: '元素查找失败', shopName: '店铺乙', description: '3301#失败|元素查找失败', dbMsg: '', runTimes: 18 },
        ],
        l4Status: 'ok',
      },
      // 计划3：运行中（不计入成功率分母）
      '1000000000000000003': {
        planKey: '1000000000000000003',
        jobUuid: 'job-3',
        planId: '1000000000000000003',
        jobName: '日常-运行中计划',
        botName: 'BotC',
        storeName: '店铺丙',
        rpaStatus: '1',
        lastStartTime: '2026-12-03 11:40:00',
        lastEndTime: '-',
        works: [
          { workUuid: 'w-3-run', exeOrderUuid: 'ord-3', jobName: '日常-运行中计划', storeName: '店铺丙', botName: 'BotC', startTime: '2026-12-03 11:40:00', endTime: '-', elapsedTime: 0, rpaStatus: '1' },
        ],
        latestWorkUuid: 'w-3-run',
        latestFailedBlocks: [],
        l4Status: 'not_needed',
      },
      // 计划4：待运行（不计入成功率分母）
      '1000000000000000004': {
        planKey: '1000000000000000004',
        jobUuid: 'job-4',
        planId: '1000000000000000004',
        jobName: '测试-待运行计划',
        botName: 'BotC',
        storeName: '店铺丁',
        rpaStatus: '2',
        lastStartTime: '-',
        lastEndTime: '-',
        works: [],
        latestWorkUuid: '',
        latestFailedBlocks: [],
        l4Status: 'not_needed',
      },
    },
  };

  const res = ra.analyzeSnapshot(snapshot);
  assert.equal(res.planStats.total, 4, '总计划数应为 4');
  assert.equal(res.planStats.success, 1, '成功计划数应为 1');
  assert.equal(res.planStats.failed, 1, '失败计划数应为 1');
  assert.equal(res.planStats.running, 1, '运行中计划数应为 1');
  assert.equal(res.planStats.pending, 1, '待运行计划数应为 1');
  assert.equal(res.planStats.finished, 2, '已完成计划数应为 2（不含运行中/待运行）');
  assert.equal(res.planStats.successRate, 50, '计划维度成功率应为 1/2 = 50%');

  assert.equal(res.durationStats.totalWorks, 4, '耗时应保留全部 workId（共 4 条）');
  assert.equal(res.durationStats.totalRuntimeSeconds, 1200, '总耗时应累加全部 workId：600+300+300=1200秒');

  const ganttFailRecovered = res.ganttEntries.find(e => e.workUuid === 'w-1-fail');
  const ganttSuccessA = res.ganttEntries.find(e => e.workUuid === 'w-1-ok');
  const ganttFailUnrecovered = res.ganttEntries.find(e => e.workUuid === 'w-2-fail');
  assert.equal(ganttSuccessA?.color, '#10b981', '首个成功 work 在甘特图应染绿色 (#10b981)');
  assert.equal(ganttFailRecovered?.recovered, true, '同订单后续重试成功的失败 work 应标记 recovered=true');
  assert.equal(ganttFailRecovered?.color, '#f59e0b', '已重试成功的失败 work 在甘特图应染黄色');
  assert.equal(ganttFailUnrecovered?.recovered, false, '未重试成功的失败 work 应标记 recovered=false');
  assert.equal(ganttFailUnrecovered?.color, '#f43f5e', '未重试成功的失败 work 在甘特图应染红色');

  // 同机器人连续两条成功任务交替绿色(#10b981)与蓝色(#3b82f6)
  const altCheck = ra.analyzeSnapshot({
    ...snapshot,
    planRecords: {
      pAlt: {
        planKey: 'pAlt', jobUuid: 'j-alt', planId: 'pAlt', jobName: '交替测试', botName: 'BotAlt', rpaStatus: '5',
        works: [
          { workUuid: 'w-a', exeOrderUuid: 'o-a', jobName: '交替测试', botName: 'BotAlt', startTime: '2026-12-03 08:00:00', endTime: '2026-12-03 08:10:00', elapsedTime: 600, rpaStatus: '5' },
          { workUuid: 'w-b', exeOrderUuid: 'o-b', jobName: '交替测试', botName: 'BotAlt', startTime: '2026-12-03 08:20:00', endTime: '2026-12-03 08:30:00', elapsedTime: 600, rpaStatus: '5' },
        ],
        l4Status: 'not_needed',
      },
    },
  });
  assert.deepEqual([...altCheck.ganttEntries.map(e => e.color)], ['#10b981', '#3b82f6'], '同机器人连续成功任务应交替绿(#10b981)与蓝(#3b82f6)');

  assert.equal(res.errorClusters.length, 1, '异常聚类应仅包含最新仍为失败的计划（已重试恢复的计划1不入聚类）');
  assert.equal(res.errorClusters[0].errCode, '3301');
  assert.equal(res.errorClusters[0].side, '流程侧');
  assert.deepEqual([...res.errorClusters[0].affectedPlans], ['日常-持续失败计划']);

  // 负面词过滤排除「持续失败」与「测试」
  const filtered = ra.analyzeSnapshot(snapshot, { negativeWords: '持续失败, 测试' });
  assert.equal(filtered.negativeFilteredCount, 2, '负面词应排除 2 个计划');
  assert.equal(filtered.planStats.total, 2, '剩余 2 个计划');
  assert.equal(filtered.planStats.successRate, 100, '排除失败计划后已完成计划成功率应为 100%');
  assert.equal(filtered.errorClusters.length, 0, '排除失败计划后异常聚类应为 0');
});

test('运行情况配置项：runAnalysis 模块开关与缓存天数合法性校验', () => {
  const env = createEnv({ pathname: '/mallQuan/taskExecuteManagementV2' });
  env.boot();
  const st = env.ctx.__QSB_SETTINGS__;
  assert.ok(st, '应暴露 __QSB_SETTINGS__');
  assert.equal(st.get().modules.runAnalysis, true, 'runAnalysis 默认开启');
  assert.equal(st.get().prefs.runAnalysisCacheDays, 7, '缓存天数默认 7 天');

  st.update({ prefs: { runAnalysisCacheDays: 14 } });
  assert.equal(st.get().prefs.runAnalysisCacheDays, 14, '应允许设为 14 天');

  st.update({ prefs: { runAnalysisCacheDays: 0 } });
  assert.equal(st.get().prefs.runAnalysisCacheDays, 0, '应允许设为 0（关闭缓存）');

  st.update({ prefs: { runAnalysisCacheDays: 999 } });
  assert.equal(st.get().prefs.runAnalysisCacheDays, 7, '非法缓存天数应回退默认 7 天');

  st.update({ modules: { runAnalysis: false } });
  assert.equal(st.isModuleEnabled('runAnalysis'), false, '关闭 runAnalysis 后 isModuleEnabled 应为 false');
});

test('运行情况采集：仅对最新失败workId拉L4，且增量刷新跳过已完成且指纹未变的计划', async () => {
  const apiLog = [];
  const env = createEnv({
    pathname: '/mallQuan/taskExecuteManagementV2',
    onFetch: (url, body = {}) => {
      apiLog.push({ url, body });
      if (url.includes('/get-user-info')) {
        return { code: '10000', bizData: { tenantId: '1946153261592666113', tenantName: '测试公司' } };
      }
      if (url.includes('/schedule/page')) {
        if (body.jobType === '3') {
          return {
            code: '10000',
            bizData: {
              pages: '1', total: '1',
              records: [
                { id: '1000000000000000012', jobUuid: 'j-12', jobName: '计划B-实时任务', botName: '实时机器02', channel: 'dy', platform: 'dslp' },
              ],
            },
          };
        }
        return {
          code: '10000',
          bizData: {
            pages: '1', total: '1',
            records: [
              { id: '1000000000000000011', jobUuid: 'j-11', jobName: '计划A-重试成功', botName: '机器01', channel: 'dy', platform: 'dslp' },
            ],
          },
        };
      }
      if (url.includes('/bot/list')) {
        return { code: '10000', bizData: [] };
      }
      if (url.includes('/job/record/new')) {
        return {
          code: '10000',
          bizData: {
            pages: '1', total: '2',
            records: [
              { jobUuid: 'j-11', planId: '1000000000000000011', jobName: '计划A-重试成功', storeName: '店铺1', rpaStatus: 5, lastStartTime: '2026-12-02 08:30:00', lastEndTime: '2026-12-02 08:35:00' },
              { jobUuid: 'j-12', planId: '1000000000000000012', jobName: '计划B-最新失败', storeName: '店铺2', rpaStatus: 3, lastStartTime: '2026-12-02 09:20:00', lastEndTime: '2026-12-02 09:25:00' },
            ],
          },
        };
      }
      if (url.includes('/job/record/detail/new')) {
        const oid = body.jobUuid === 'j-11' ? 'ord-11' : 'ord-12';
        return { code: '10000', bizData: { pages: '1', total: '1', records: [{ exeOrderUuid: oid }] } };
      }
      if (url.includes('/job/record/work/list')) {
        if (body.exeOrderUuid === 'ord-11') {
          return {
            code: '10000',
            bizData: [
              { workUuid: 'w-11-old-fail', exeOrderUuid: 'ord-11', planName: '计划A-重试成功', storeName: '店铺1', startTime: '2026-12-02 08:00:00', endTime: '2026-12-02 08:10:00', elapsedTime: '600', rpaStatus: 3 },
              { workUuid: 'w-11-new-ok', exeOrderUuid: 'ord-11', planName: '计划A-重试成功', storeName: '店铺1', startTime: '2026-12-02 08:30:00', endTime: '2026-12-02 08:35:00', elapsedTime: '300', rpaStatus: 5 },
            ],
          };
        }
        return {
          code: '10000',
          bizData: [
            { workUuid: 'w-12-old-fail', exeOrderUuid: 'ord-12', planName: '计划B-最新失败', storeName: '店铺2', startTime: '2026-12-02 09:00:00', endTime: '2026-12-02 09:05:00', elapsedTime: '300', rpaStatus: 3 },
            { workUuid: 'w-12-latest-fail', exeOrderUuid: 'ord-12', planName: '计划B-最新失败', storeName: '店铺2', startTime: '2026-12-02 09:20:00', endTime: '2026-12-02 09:25:00', elapsedTime: '300', rpaStatus: 3 },
          ],
        };
      }
      if (url.includes('/work/result/new')) {
        return {
          code: '10000',
          bizData: {
            output: {
              result: [
                { blockName: '罗盘取数', shopName: '店铺2', errCode: '2104', errMessage: '网络波动超时', description: '2104#失败|网络波动超时', runTimes: 12 },
              ],
            },
          },
        };
      }
      return { code: '10000', bizData: {} };
    },
  });
  env.boot();
  const ra = env.ctx.__QSB_RUN_ANALYSIS__;

  // 首次加载（无缓存）
  const loadP = ra.loadDate('2026-12-02', { forceMode: 'incremental' });
  for (let i = 0; i < 40; i++) {
    await env.flushAsync();
  }
  await loadP;

  const l4Calls = apiLog.filter(c => c.url.includes('/work/result/new')).map(c => c.body.workUuid);
  assert.deepEqual(l4Calls, ['w-12-latest-fail'], '应仅对仍为失败的计划 B 的最新 workId 拉取 L4，跳过已重试成功的 w-11-old-fail 与非最新的 w-12-old-fail');

  const st1 = ra.getState();
  assert.equal(st1.analysis.planStats.total, 2);
  assert.equal(st1.analysis.planStats.successRate, 50);
  assert.ok(st1.analysis.ganttBotNames.includes('实时机器02'), '实时计划(jobType=3)应成功匹配到对应机器人而非未知机器人');
  assert.equal(st1.analysis.durationStats.totalRuntimeSeconds, 1500, '4条 workId 耗时应全部计入 (600+300+300+300=1500)');
  assert.equal(st1.analysis.errorClusters.length, 1);
  assert.equal(st1.analysis.errorClusters[0].errCode, '2104');
  assert.equal(st1.analysis.errorClusters[0].side, '平台侧');

  // 二次增量刷新（L1 指纹未变且均已终态）→ 不应再次请求 L2/L3/L4
  const beforeInc = apiLog.length;
  const incP = ra.loadDate('2026-12-02', { forceMode: 'incremental' });
  for (let i = 0; i < 30; i++) {
    await env.flushAsync();
  }
  await incP;

  const incCalls = apiLog.slice(beforeInc);
  assert.equal(incCalls.some(c => c.url.includes('/job/record/detail/new')), false, '增量刷新应复用已完成计划，不再请求 L2');
  assert.equal(incCalls.some(c => c.url.includes('/job/record/work/list')), false, '增量刷新应复用已完成计划，不再请求 L3');
  assert.equal(incCalls.some(c => c.url.includes('/work/result/new')), false, '增量刷新应复用已完成计划，不再请求 L4');
});







// ── 侧栏菜单注入范围：只认「计划中心」折叠分组，避免落到复用同一执行记录路由的其他分组 ──
const RUN_RECORD_BIZ = '/mallQuan/taskExecuteManagementV2?code=c1&tenantId=2116348043285417985';

function buildSidebarDom() {
  const doc = createRichDom();
  const rootUl = doc.createElement('ul');
  rootUl.className = 'ant-menu ant-menu-root';
  doc.body.appendChild(rootUl);

  const makeSubmenu = (title, items) => {
    const sub = doc.createElement('li');
    sub.className = 'ant-menu-submenu ant-menu-submenu-inline';
    const titleEl = doc.createElement('div');
    titleEl.className = 'ant-menu-submenu-title';
    titleEl.textContent = title;
    const ul = doc.createElement('ul');
    ul.className = 'ant-menu ant-menu-sub ant-menu-inline';
    (items || []).forEach(it => {
      const li = doc.createElement('li');
      li.className = 'ant-menu-item';
      li.textContent = it.label;
      if (it.bizunitpath) li.setAttribute('bizunitpath', it.bizunitpath);
      ul.appendChild(li);
    });
    sub.appendChild(titleEl);
    sub.appendChild(ul);
    rootUl.appendChild(sub);
    return { sub, titleEl, ul };
  };

  return { doc, rootUl, makeSubmenu };
}

test('侧栏菜单注入：只在「计划中心」折叠分组下注入，不落到复用同路由的「接入记录」分组', () => {
  const { doc, makeSubmenu } = buildSidebarDom();
  // 「接入记录」分组在「计划中心」之前：注入锚点不能靠"第几个分组"猜
  const access = makeSubmenu('接入记录管理', [
    { label: '接入记录', bizunitpath: RUN_RECORD_BIZ },
  ]);
  const plan = makeSubmenu('计划中心', [
    { label: '计划管理', bizunitpath: '/mallQuan/taskManagement?code=x' },
    { label: '运行记录', bizunitpath: RUN_RECORD_BIZ },
  ]);

  const env = createEnv({ pathname: TARGET, customDocument: doc });
  env.documentBody = doc.body;
  env.boot();
  env.ctx.__QSB_RUN_ANALYSIS__.syncMenu();

  assert.equal(doc.body.querySelectorAll('.qsb-ra-menu-item').length, 2, '全局只应有一组「运行情况/异常聚类」');
  const labels = plan.ul.children.map(c => c.getAttribute('data-qsb-ra-menu') || (c.textContent || '').trim());
  assert.deepEqual(labels, ['计划管理', '运行记录', 'overview', 'clusters'], '应紧跟在「计划中心 → 运行记录」之后');
  assert.equal(access.ul.querySelectorAll('.qsb-ra-menu-item').length, 0, '「接入记录」分组不应被注入');
});

test('侧栏菜单注入：无「计划中心」分组时不注入，并清理错位残留', () => {
  const { doc, makeSubmenu } = buildSidebarDom();
  const access = makeSubmenu('接入记录管理', [{ label: '接入记录', bizunitpath: RUN_RECORD_BIZ }]);
  const stale = doc.createElement('li');
  stale.className = 'ant-menu-item qsb-ra-menu-item';
  stale.setAttribute('data-qsb-ra-menu', 'overview');
  stale.textContent = '运行情况';
  access.ul.appendChild(stale);

  const env = createEnv({ pathname: TARGET, customDocument: doc });
  env.documentBody = doc.body;
  env.boot();

  assert.equal(env.ctx.__QSB_RUN_ANALYSIS__.syncMenu(), false, '没有计划中心分组时不应注入');
  assert.equal(doc.body.querySelectorAll('.qsb-ra-menu-item').length, 0, '错位残留应被清理');
});

test('侧栏菜单注入：计划中心折叠（antd 未渲染子菜单）时不注入，展开后自动补挂', () => {
  const { doc, rootUl, makeSubmenu } = buildSidebarDom();
  const plan = makeSubmenu('计划中心', []);
  plan.sub.removeChild(plan.ul);   // 模拟 antd 折叠：子菜单 ul 不渲染

  const env = createEnv({ pathname: TARGET, customDocument: doc });
  env.documentBody = doc.body;
  env.boot();
  assert.equal(doc.body.querySelectorAll('.qsb-ra-menu-item').length, 0, '折叠态不应注入');

  // 展开：插入子菜单容器与「运行记录」
  const ul = doc.createElement('ul');
  ul.className = 'ant-menu ant-menu-sub ant-menu-inline';
  const runRecord = doc.createElement('li');
  runRecord.className = 'ant-menu-item';
  runRecord.textContent = '运行记录';
  runRecord.setAttribute('bizunitpath', RUN_RECORD_BIZ);
  ul.appendChild(runRecord);
  plan.sub.appendChild(ul);

  const observers = env.observerInstances.filter(o => o.connected && o.target === doc.body);
  assert.ok(observers.length > 0, '应在侧栏容器上挂 MutationObserver');
  observers.forEach(o => o.cb([{ target: rootUl, addedNodes: [ul], removedNodes: [] }]));
  env.flush();

  const injected = ul.children.filter(c => c.classList && c.classList.contains('qsb-ra-menu-item'));
  assert.equal(injected.length, 2, '展开后应补挂「运行情况」与「异常聚类」');
  assert.deepEqual(injected.map(c => c.getAttribute('data-qsb-ra-menu')), ['overview', 'clusters']);
});

test('店铺账号管理：操作列挂载关联计划数胶囊（启停/回溯/零绑定/19位ID保真/间隔节流/失败重试）', async () => {
  const doc = createRichDom();
  makeStoreCompactForm(doc);
  const tbl = buildPlanTableInDoc(doc, {
    headers: ['店铺名称', '平台', '操作'],
    rows: [
      { key: '1900000000000000501', cells: ['启停混合店', '阿里妈妈', '查看 编辑 删除'] },
      { key: '1900000000000000502', cells: ['全停店', '支付宝', '查看 编辑 删除'] },
      { key: '1900000000000000503', cells: ['仅回溯店', '京准通', '查看 编辑 删除'] },
      { key: '1900000000000000504', cells: ['闲置零绑定店', '抖店', '查看 编辑 删除'] },
      { key: '1900000000000000505', cells: ['异常重试店', '快手', '查看 编辑 删除'] },
    ],
  });

  // 给操作列包一层 .ant-space 以还原线上结构
  tbl.tbody.querySelectorAll('tr.ant-table-row').forEach(tr => {
    const opTd = tr.children[tr.children.length - 1];
    const sp = doc.createElement('div');
    sp.className = 'ant-space ant-space-horizontal';
    const item = doc.createElement('div');
    item.className = 'ant-space-item';
    item.textContent = opTd.textContent;
    opTd.textContent = '';
    sp.appendChild(item);
    opTd.appendChild(sp);
  });

  let failOnce = true;
  const env = createEnv({
    pathname: STORE_ROUTE,
    customDocument: doc,
    onFetch(url, body) {
      if (!url.includes('/schedule/page')) return null;
      if (body.storeId === '1900000000000000501') {
        return {
          code: '10000',
          bizData: {
            total: '4', pages: '1',
            records: [
              { id: '11', jobName: '日常启用A', jobType: 1, planStatus: true, botName: 'bot1' },
              { id: '12', jobName: '实时启用B', jobType: 3, planStatus: true, botName: 'bot2' },
              { id: '13', jobName: '日常停用C', jobType: 1, planStatus: false, botName: 'bot1' },
              { id: '14', jobName: '回溯任务D', jobType: 2, planStatus: true, botName: 'bot3' },
            ],
          },
        };
      }
      if (body.storeId === '1900000000000000502') {
        return {
          code: '10000',
          bizData: {
            total: '1', pages: '1',
            records: [{ id: '21', jobName: '已停用日常', jobType: 1, planStatus: false, botName: 'bot2' }],
          },
        };
      }
      if (body.storeId === '1900000000000000503') {
        return {
          code: '10000',
          bizData: {
            total: '2', pages: '1',
            records: [
              { id: '31', jobName: '回溯1', jobType: 2, planStatus: true, botName: 'bot3' },
              { id: '32', jobName: '回溯2', jobType: 2, planStatus: false, botName: 'bot3' },
            ],
          },
        };
      }
      if (body.storeId === '1900000000000000504') {
        return { code: '10000', bizData: { total: '0', pages: '0', records: [] } };
      }
      if (body.storeId === '1900000000000000505') {
        if (failOnce) {
          failOnce = false;
          return { code: '50000', msg: '上游限流' };
        }
        return {
          code: '10000',
          bizData: {
            total: '1', pages: '1',
            records: [{ id: '51', jobName: '恢复后日常', jobType: 1, planStatus: true, botName: 'bot5' }],
          },
        };
      }
      return null;
    },
  });
  env.ctx.location.search = '?code=menu-abc&tenantId=1968260425308483586&industryProducts=2';
  env.boot();
  await env.flushAsync();

  const planCalls = env.fetchCalls.filter(c => c.url.includes('/schedule/page'));
  assert.equal(planCalls.length, 5, '当前页 5 个店铺应各自发起 1 次 /schedule/page 查询');
  assert.equal(typeof planCalls[0].body.storeId, 'string');
  assert.equal(planCalls[0].body.storeId, '1900000000000000501', '19位雪花ID必须保持字符串');
  assert.deepEqual(planCalls[0].body.industryProducts, ['2'], 'industryProducts 应从 URL 参数提取');
  assert.equal(planCalls[0][1].headers.menucode, 'menu-abc', '应附带 menucode 请求头');
  for (let i = 1; i < planCalls.length; i++) {
    assert.ok(planCalls[i].at - planCalls[i - 1].at >= 200, `请求 ${i} 与前次间隔必须 >= 200ms`);
  }

  const pills = doc.querySelectorAll('.qsb-store-plan-pill');
  assert.equal(pills.length, 5);
  assert.equal(pills[0].textContent, '启2 停1');
  assert.ok(pills[0].classList.contains('qsb-store-plan-pill--active'));
  assert.equal(pills[1].textContent, '全停 1');
  assert.ok(pills[1].classList.contains('qsb-store-plan-pill--paused'));
  assert.equal(pills[2].textContent, '回溯 2');
  assert.ok(pills[2].classList.contains('qsb-store-plan-pill--backfill'));
  assert.equal(pills[3].textContent, '0 计划');
  assert.ok(pills[3].classList.contains('qsb-store-plan-pill--zero'));
  assert.equal(pills[4].textContent, '重试');
  assert.ok(pills[4].classList.contains('qsb-store-plan-pill--error'));

  // 点击失败项徽章弹出浮层并自动触发重试加载
  pills[4].click();
  await env.flushAsync();
  assert.equal(pills[4].textContent, '1 计划');
  assert.ok(pills[4].classList.contains('qsb-store-plan-pill--active'));
});

test('店铺账号管理：点击计划数胶囊弹出明细浮层（切换日常/回溯、复制与刷新、Esc关闭与teardown清理）', async () => {
  const doc = createRichDom();
  makeStoreCompactForm(doc);
  const tbl = buildPlanTableInDoc(doc, {
    headers: ['店铺名称', '平台', '操作'],
    rows: [
      { key: '1900000000000000601', cells: ['同名旗舰店', '阿里妈妈', '查看'] },
    ],
  });
  tbl.tbody.querySelector('tr.ant-table-row').__reactFiber$test = {
    return: {
      memoizedProps: {
        record: { id: '1900000000000000601', storeName: '同名旗舰店', channel: 'tx', platform: 'almm' },
      },
    },
  };

  let callSeq = 0;
  const copied = [];
  const env = createEnv({
    pathname: STORE_ROUTE,
    customDocument: doc,
    onFetch(url, body) {
      if (!url.includes('/schedule/page') || body.storeId !== '1900000000000000601') return null;
      callSeq++;
      if (callSeq === 1) {
        return {
          code: '10000',
          bizData: {
            total: '3', pages: '1',
            records: [
              { id: '1', jobName: '日常采集A', jobType: 1, planStatus: true, botName: '机器人01', jobDescription: '每天09:00' },
              { id: '2', jobName: '日常采集B', jobType: 1, planStatus: false, botName: '机器人02', cronExpression: '0 0 8 * * ?' },
              { id: '3', jobName: '回溯任务C', jobType: 2, planStatus: true, botName: '机器人03' },
            ],
          },
        };
      }
      return {
        code: '10000',
        bizData: {
          total: '1', pages: '1',
          records: [
            { id: '1', jobName: '刷新后日常A', jobType: 1, planStatus: true, botName: '机器人01' },
          ],
        },
      };
    },
  });
  env.ctx.isSecureContext = true;
  env.ctx.navigator = { clipboard: { writeText: async txt => { copied.push(String(txt)); } } };
  env.boot();
  await env.flushAsync();

  const pill = doc.querySelector('.qsb-store-plan-pill');
  assert.equal(pill.textContent, '启1 停1');

  // 点击弹出明细浮层，默认停在「日常/实时」tab
  pill.click();
  await env.flushAsync();
  const pop = doc.querySelector('.qsb-store-plan-popover');
  assert.ok(pop, '点击徽章应弹出明细浮层');
  assert.equal(pop.querySelector('.qsb-sp-title').textContent, '同名旗舰店');
  const items = pop.querySelectorAll('.qsb-sp-item');
  assert.equal(items.length, 2, '默认应展示 2 个日常/实时计划');
  assert.equal(items[0].querySelector('.qsb-sp-name').textContent, '日常采集A', '启用计划应排在停用计划之前');

  // 复制单条与复制全部
  items[0].querySelector('.qsb-sp-copy-one').click();
  await env.flushAsync();
  pop.querySelector('.qsb-sp-copy-all').click();
  await env.flushAsync();
  assert.deepEqual(copied, ['日常采集A', '日常采集A\n日常采集B']);

  // 切换到「回溯 (1)」tab
  const tabs = pop.querySelectorAll('.qsb-sp-tab');
  assert.equal(tabs.length, 3);
  tabs[1].click();
  await env.flushAsync();
  const bfItems = pop.querySelectorAll('.qsb-sp-item');
  assert.equal(bfItems.length, 1);
  assert.equal(bfItems[0].querySelector('.qsb-sp-name').textContent, '回溯任务C');

  // 点击「刷新」强刷该店铺计划，徽章和浮层同步更新
  pop.querySelector('.qsb-sp-icon-btn').click();
  await env.flushAsync();
  assert.equal(pill.textContent, '1 计划');
  pop.querySelectorAll('.qsb-sp-tab')[0].click();
  await env.flushAsync();
  assert.equal(pop.querySelectorAll('.qsb-sp-item')[0].querySelector('.qsb-sp-name').textContent, '刷新后日常A');

  // Esc 关闭浮层
  doc.dispatchDocEvent({ type: 'keydown', key: 'Escape' });
  await env.flushAsync();
  assert.equal(doc.querySelector('.qsb-store-plan-popover'), null, '按 Esc 应关闭明细浮层');

  // 再次打开后离开路由：teardown 必须清理徽章与浮层
  pill.click();
  await env.flushAsync();
  assert.ok(doc.querySelector('.qsb-store-plan-popover'));
  env.push('/mallQuan/other');
  assert.equal(doc.querySelector('.qsb-store-plan-popover'), null);
  assert.equal(doc.querySelectorAll('.qsb-store-plan-wrap').length, 0);
});
