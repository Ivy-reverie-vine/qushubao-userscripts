// ==UserScript==
// @name         取数宝后台助手
// @namespace    https://dep.ai-indeed.com/qushubao-userscripts
// @version      2.7.0
// @description  任务运行记录日期 Tab 运行中徽章、店铺筛选、异常外显、「机器人」自定义列与一键提工单 + 侧栏「运行情况」与「异常聚类」可视化分析（24h并发执行机器人数、长耗时 TOP 10、绿蓝交替/重试变黄甘特图、仅最新失败 workId 聚类、一键换行复制全部店铺与 IndexedDB 分租户缓存） + 运维系统工单号直达 + 门户顶栏设置中心（按模块实时控制侵入与偏好配置）、信封工单历史、问题反馈与新版本检测更新公告 + 计划管理下载「在用连接器导出」 + 数据中心表字段导出 Excel 与启用表名复制 + 店铺账号管理按店铺ID/企业ID搜索、列外显与关联计划数明细浮层
// @author       青藤 / 临夏
// @icon         http://dep-cloud-fe-ops.ii-ai.tech/favicon.png
// @match        https://dep.ai-indeed.com/*
// @match        https://dep-cloud-fe-ops.ii-ai.tech/*
// @connect      dep-cloud-fe-ops.ii-ai.tech
// @connect      ivy-reverie-vine.github.io
// @updateURL    https://ivy-reverie-vine.github.io/qushubao-userscripts/qushubao-userscripts.user.js
// @downloadURL  https://ivy-reverie-vine.github.io/qushubao-userscripts/qushubao-userscripts.user.js
// @require      https://ivy-reverie-vine.github.io/qushubao-userscripts/vendor/echarts.min.js
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_openInTab
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // Tampermonkey 使用 GM_* 时脚本跑在隔离沙箱，页面拦截必须挂载到宿主 window
  const pageWin = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;

  // ═══════════════════════════════════════════════════════════════
  // 常量与配置
  // ═══════════════════════════════════════════════════════════════
  const LOG_TAG = '[qushubao-userscripts.user.js]';  // 控制台统一前缀，与脚本文件名一致
  const VERSION = 'v2.7.0';            // 与头部 @version 保持一致，发版时同步修改
  const TASK_EXECUTE_ROUTE = /^\/mallQuan\/taskExecuteManagementV2/;  // 任务执行页路由，按此激活对应页面模块
  const TASK_MANAGEMENT_ROUTE = /^\/mallQuan\/taskManagement(?:\/|$)/; // 计划管理页路由
  const DATA_CENTER_ROUTE = /^\/mallQuan\/dataCenter/;                // 数据中心页路由
  const ACCOUNT_STORE_ROUTE = /^\/mallQuan\/accountStoreManagement/;  // 店铺账号管理页路由
  const STORE_ACCOUNT_PAGE_SIZE = 500; // 店铺账号全量检索单页拉取条数
  const ROUTE_POLL_MS = 1000;          // 路由变化兜底轮询间隔
  const API_BASE = '/frameWorkPortal/opt/qymall/1.0.0';
  const PRELOAD_CONCURRENCY = 2;      // 后台预加载并发数
  const REQUEST_INTERVAL_MS = 200;     // 请求发起间隔 ≥200ms
  const FILTER_DEBOUNCE_MS = 150;      // 筛选输入防抖
  const HOVER_DEBOUNCE_MS = 150;       // 悬浮防抖
  const TOOLTIP_HIDE_DELAY_MS = 200;   // 鼠标离开后延迟关闭
  const INJECT_RETRY_MS = 1500;        // 注入重试间隔
  const INJECT_MAX_RETRIES = 30;       // 最大注入重试次数

  const RPA_STATUS = { RUNNING: 1, PENDING: 2, FAILED: 3, STOPPED: 4, COMPLETED: 5 };

  const CATEGORY_LABELS = { '1xxx': '客户侧', '2xxx': '平台侧', '3xxx': '流程侧', 'unknown': '未分类' };

  // ═══════════════════════════════════════════════════════════════
  // 错误码分类
  // ═══════════════════════════════════════════════════════════════
  function classifyErrorCode(code) {
    if (!code || code === '0000' || code === '0' || code === 'null' || code === 'None') return null;
    const num = parseInt(code, 10);
    if (num >= 1000 && num < 2000) return '1xxx';
    if (num >= 2000 && num < 3000) return '2xxx';
    if (num >= 3000 && num < 4000) return '3xxx';
    return 'unknown';
  }

  // ═══════════════════════════════════════════════════════════════
  // 全局状态与持久化缓存
  // ═══════════════════════════════════════════════════════════════
  const errorCache = new Map();         // key(date:jobUuid) -> { loading, text, details, counts, lastStartTime, lastEndTime }
  const workCache = new Map();          // workUuid -> Array<workBlock>
  let currentViewDate = '';             // 当前视图查询日期（YYYY-MM-DD）
  let postListBindTimer = null;         // 列表接口返回后的延迟绑定定时器
  const WORK_CACHE_PREFIX = 'qsb_work_';
  const JOB_CACHE_PREFIX = 'qsb_job_';

  function getCurrentDate() {
    if (currentViewDate) return currentViewDate;
    try {
      currentViewDate = extractCurrentDateFromPage();
    } catch (_) { }
    return currentViewDate || '';
  }

  function safeSetSessionItem(key, value) {
    try {
      if (typeof sessionStorage === 'undefined') return;
      sessionStorage.setItem(key, value);
    } catch (e) {
      try {
        const qsbKeys = [];
        for (let i = 0; i < sessionStorage.length; i++) {
          const k = sessionStorage.key(i);
          if (k && (k.startsWith(WORK_CACHE_PREFIX) || k.startsWith(JOB_CACHE_PREFIX))) {
            qsbKeys.push(k);
          }
        }
        for (let i = 0; i < Math.min(20, qsbKeys.length); i++) {
          sessionStorage.removeItem(qsbKeys[i]);
        }
        sessionStorage.setItem(key, value);
      } catch (_) { }
    }
  }

  function getCachedWorkDetails(workUuid) {
    if (!workUuid) return null;
    if (workCache.has(workUuid)) return workCache.get(workUuid);
    try {
      if (typeof sessionStorage !== 'undefined') {
        const val = sessionStorage.getItem(WORK_CACHE_PREFIX + workUuid);
        if (val) {
          const parsed = JSON.parse(val);
          workCache.set(workUuid, parsed);
          return parsed;
        }
      }
    } catch (_) { }
    return null;
  }

  function setCachedWorkDetails(workUuid, details) {
    if (!workUuid || !details) return;
    workCache.set(workUuid, details);
    safeSetSessionItem(WORK_CACHE_PREFIX + workUuid, JSON.stringify(details));
  }

  function makeJobCacheKey(date, jobUuid) {
    return date ? `${date}:${jobUuid}` : String(jobUuid);
  }

  function getJobCache(jobUuid, date) {
    const d = date || getCurrentDate();
    const key = makeJobCacheKey(d, jobUuid);
    if (errorCache.has(key)) return errorCache.get(key);
    if (errorCache.has(jobUuid)) return errorCache.get(jobUuid);

    try {
      if (typeof sessionStorage !== 'undefined') {
        const val = sessionStorage.getItem(JOB_CACHE_PREFIX + key);
        if (val) {
          const data = JSON.parse(val);
          errorCache.set(key, data);
          return data;
        }
      }
    } catch (_) { }
    return null;
  }

  function setJobCache(jobUuid, date, data) {
    const d = date || getCurrentDate();
    const key = makeJobCacheKey(d, jobUuid);
    errorCache.set(key, data);
    if (!data.loading) {
      safeSetSessionItem(JOB_CACHE_PREFIX + key, JSON.stringify(data));
    }
  }

  let preloadQueue = [];
  let preloadRunning = false;
  let preloadAbort = null;              // AbortController
  let currentTooltipEl = null;
  let currentTooltipJobUuid = null;     // 正在显示 tooltip 的 jobUuid
  let currentTooltipAnchor = null;      // 正在显示 tooltip 的锚定元素
  let hoveredStatusTd = null;           // 当前鼠标悬浮的状态单元格
  let hoveredStatusJobUuid = null;      // 当前鼠标悬浮的 jobUuid
  let isMouseOverTooltip = false;       // 当前鼠标是否在 tooltip 浮层内
  let tooltipHideTimer = null;
  let lastInterceptedDateTime = null;   // 从拦截的请求 body 中提取的 dateTime
  let isSelfModifyingDOM = false;       // 标记是否脚本内部正在修改 DOM，彻底防止 Observer 自激死循环
  let interceptedAuthToken = null;      // 运行时从原生请求抓取的 Auth_token / Authorization

  // ═══════════════════════════════════════════════════════════════
  // 智能结构化解析长报错文本（方案 A）
  // ═══════════════════════════════════════════════════════════════
  function parseStructuredError(rawStr, blockName) {
    const raw = String(rawStr || '').trim();
    if (!raw) return { action: blockName || '执行异常', reason: '无详细异常描述', target: '', runTime: '', raw: '' };

    // 1. 尝试提取异常元素名（如：异常元素：拼多多-推广平台-商品推广-自定义列【...）
    let target = '';
    const elemMatch = raw.match(/异常元素[：:]\s*([^\r\n【]+)/);
    if (elemMatch) {
      target = elemMatch[1].trim();
    }

    // 2. 尝试提取运行时间（如：【运行时间36】 或 【运行时间 36s】）
    let runTime = '';
    const timeMatch = raw.match(/【运行时间\s*(\d+s?)】?/);
    if (timeMatch) {
      runTime = timeMatch[1].endsWith('s') ? timeMatch[1] : `${timeMatch[1]}s`;
    }

    // 3. 连接器名称（优先使用流程块 blockName）
    let action = blockName || '';
    if (!action) {
      const actionMatch = raw.match(/\[([^\]]+点击|[^\]]+跳转|[^\]]+输入|[^\]]+滑块|[^\]]+校验|[^\]]+等待)\]/);
      if (actionMatch) {
        action = actionMatch[1];
      }
    }

    // 4. 报错原因解析逻辑：
    // 规则 1: 根据 "#" 拆分为列表, 获取索引 1 作为报错原因
    // 规则 2: 退化，原样拿出来
    let reason = '';
    if (raw.includes('#')) {
      const parts = raw.split('#');
      if (parts.length > 1 && parts[1].trim()) {
        reason = parts[1].trim();
      }
    }
    // 未拆分出有效索引 1 则退化原样输出
    if (!reason) {
      reason = raw;
    }

    return {
      action: action || '流程操作',
      reason,
      target,
      runTime,
      raw
    };
  }

  // ═══════════════════════════════════════════════════════════════
  // 请求凭据与上下文工具
  // ═══════════════════════════════════════════════════════════════
  function getCookie(name) {
    const value = `; ${document.cookie}`;
    const parts = value.split(`; ${name}=`);
    if (parts.length === 2) return parts.pop().split(';').shift();
    return null;
  }

  function getAuthToken() {
    // 1. 优先使用从页面原生 XHR/Fetch 拦截到的 Auth_token / Authorization
    if (interceptedAuthToken) return interceptedAuthToken;

    // 2. 从 Cookie 提取（用户指定的典型 Cookie 名）
    try {
      const cookieToken = getCookie('SHIZAI_DIGITAL_EMPLOYEE_PORTAL_USER_TOKEN')
        || getCookie('Admin-Token')
        || getCookie('token');
      if (cookieToken) return decodeURIComponent(cookieToken).replace(/^Bearer\s+/i, '').trim();
    } catch (_) { /* ignore */ }

    // 3. 回退兜底：localStorage / sessionStorage
    try {
      const raw = sessionStorage.getItem('SHIZAI_DIGITAL_EMPLOYEE_PORTAL_TAB_TOKEN')
        || localStorage.getItem('SHIZAI_DIGITAL_EMPLOYEE_PORTAL_USER_TOKEN')
        || localStorage.getItem('Admin-Token')
        || localStorage.getItem('token')
        || sessionStorage.getItem('Admin-Token')
        || sessionStorage.getItem('token');
      if (raw) return raw.replace(/^Bearer\s+/i, '').trim();
    } catch (_) { /* ignore */ }
    return null;
  }

  function apiPost(path, body, signal) {
    const token = getAuthToken();
    const headers = { 'Content-Type': 'application/json' };
    if (token) {
      headers['Auth_token'] = `Bearer ${token}`;
    }
    return fetch(API_BASE + path, {
      method: 'POST',
      headers,
      credentials: 'same-origin', // 关键：自动携带同源 Cookie（包含 HttpOnly 的 Session/Token）
      body: JSON.stringify(body),
      signal
    }).then(r => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    });
  }

  function getPageMenuCode() {
    try {
      return new URLSearchParams(location.search || '').get('code') || '';
    } catch (_) {
      return '';
    }
  }

  function portalPost(urlOrRelPath, body, { signal, withMenuCode = false } = {}) {
    const token = getAuthToken();
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['Auth_token'] = `Bearer ${token}`;
    if (withMenuCode) {
      const code = getPageMenuCode();
      if (code) headers['menucode'] = code;
    }
    const url = urlOrRelPath.startsWith('/frameWorkPortal/') ? urlOrRelPath : (API_BASE + urlOrRelPath);
    return fetch(url, {
      method: 'POST',
      headers,
      credentials: 'same-origin',
      body: JSON.stringify(body),
      signal
    }).then(r => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    });
  }

  // ═══════════════════════════════════════════════════════════════
  // 注入样式（独立 z-index 层，不污染 Ant Design）
  // ═══════════════════════════════════════════════════════════════
  function injectStyles() {
    if (document.getElementById('qsb-enhancer-style')) return;
    const style = document.createElement('style');
    style.id = 'qsb-enhancer-style';
    style.textContent = `
      .qsb-filter-bar {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        margin-left: 12px;
        vertical-align: middle;
        position: relative;   /* 供 alignFilterBar() 用 top 做垂直微调 */
      }
      /* 作为 ant-form-item 包装时的样式，保证与左侧重置按钮严格水平对齐 */
      .ant-form-item.qsb-filter-form-item {
        margin-bottom: 0 !important;
        vertical-align: middle !important;
        display: inline-block !important;
      }
      .ant-form-item.qsb-filter-form-item .ant-form-item-control-input {
        min-height: 32px !important;
        display: flex;
        align-items: center;
      }
      .qsb-filter-bar input {
        width: 200px; height: 32px;
        padding: 4px 28px 4px 11px;
        border: 1px solid #d9d9d9;
        border-radius: 4px;
        font-size: 14px;
        line-height: 1.5;
        outline: none;
        box-sizing: border-box;
        transition: border-color 0.2s;
      }
      .qsb-filter-bar input:focus {
        border-color: #1890ff;
        box-shadow: 0 0 0 2px rgba(24,144,255,0.2);
      }
      .qsb-filter-bar .qsb-clear-btn {
        position: absolute; right: 6px; top: 50%;
        transform: translateY(-50%);
        cursor: pointer; color: #bbb;
        font-size: 14px; line-height: 1; user-select: none;
      }
      .qsb-filter-bar .qsb-clear-btn:hover { color: #999; }
      .qsb-filter-bar .qsb-input-wrap { position: relative; display: inline-block; }
      .qsb-filter-bar .qsb-count-badge {
        font-size: 12px; color: #666; white-space: nowrap;
      }
      .qsb-highlight {
        background: #fffb8f; padding: 0 1px; border-radius: 2px;
      }

      /* Tooltip 浮层 */
      .qsb-tooltip {
        position: fixed; z-index: 99999;
        max-width: 620px; min-width: 360px;
        background: #fff;
        border: 1px solid #e8e8e8;
        border-radius: 6px;
        box-shadow: 0 6px 20px rgba(0,0,0,0.15);
        padding: 12px 16px;
        font-size: 13px; line-height: 1.6; color: #333;
        pointer-events: auto;
        animation: qsb-fade-in 0.15s ease;
      }
      @keyframes qsb-fade-in {
        from { opacity: 0; transform: translateY(4px); }
        to   { opacity: 1; transform: translateY(0); }
      }
      .qsb-tooltip-header {
        font-weight: 600; margin-bottom: 8px;
        padding-bottom: 6px; border-bottom: 1px solid #f0f0f0;
        font-size: 13px; color: #333;
      }
      /* 内容防御滚动区 */
      .qsb-tooltip-body {
        max-height: 400px;
        overflow-y: auto;
        padding-right: 4px;
      }
      .qsb-tooltip-body::-webkit-scrollbar {
        width: 5px;
      }
      .qsb-tooltip-body::-webkit-scrollbar-thumb {
        background: #d9d9d9;
        border-radius: 4px;
      }
      .qsb-tooltip-body::-webkit-scrollbar-thumb:hover {
        background: #bfbfbf;
      }
      .qsb-tooltip-cat {
        display: inline-block; padding: 1px 6px; margin: 0 3px;
        border-radius: 3px; font-size: 12px; font-weight: 500;
      }
      .qsb-cat-1xxx { background: #fff2e8; color: #d4380d; }
      .qsb-cat-2xxx { background: #e6f7ff; color: #096dd9; }
      .qsb-cat-3xxx { background: #fff7e6; color: #d48806; }
      .qsb-cat-unknown { background: #f5f5f5; color: #8c8c8c; }

      /* 卡片式结构化报错明细 */
      .qsb-tooltip-card {
        margin: 6px 0;
        padding: 8px 10px;
        background: #fafafa;
        border: 1px solid #f0f0f0;
        border-radius: 4px;
        font-size: 12px;
        line-height: 1.5;
        color: #444;
      }
      .qsb-card-title {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 4px;
      }
      .qsb-card-shop {
        color: #1890ff;
        font-weight: 600;
      }
      .qsb-card-row {
        margin: 2px 0;
        word-break: break-all;
      }
      .qsb-card-label {
        color: #8c8c8c;
        margin-right: 4px;
      }
      .qsb-card-val-elem {
        color: #cf1322;
        background: #fff1f0;
        padding: 1px 4px;
        border-radius: 2px;
        font-family: monospace;
      }
      .qsb-copy-btn {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        padding: 1px 6px;
        font-size: 11px;
        color: #1890ff;
        background: #fff;
        border: 1px solid #91d5ff;
        border-radius: 3px;
        cursor: pointer;
        user-select: none;
        transition: all 0.2s;
      }
      .qsb-copy-btn:hover {
        background: #e6f7ff;
        border-color: #40a9ff;
      }
      .qsb-copy-btn.copied {
        color: #52c41a;
        border-color: #b7eb8f;
        background: #f6ffed;
      }
      .qsb-tooltip-loading { color: #999; font-style: italic; }

      /* 状态圆球数字徽标 */
      .qsb-status-bar {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        margin-left: 6px;
        /* 用基线对齐：圆球里的数字与"运行失败"这类状态文字坐在同一条基线上。
           之前是 vertical-align: middle —— 它对齐的是"基线 + 半个 x-height"，
           比文字视觉中心低约半个字高，圆球看着就往下掉了一截。 */
        vertical-align: baseline;
      }
      .qsb-bar-seg {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 18px;
        height: 18px;
        padding: 0 4px;
        border-radius: 9px;
        font-size: 11px;
        font-weight: 700;
        line-height: 1;
        cursor: pointer;
        box-sizing: border-box;
        transition: transform 0.15s ease;
      }
      .qsb-bar-seg:hover {
        transform: scale(1.15);
      }
      .qsb-seg-1xxx { background: #ff7875; color: #fff; box-shadow: 0 1px 2px rgba(245,34,45,0.25); }
      .qsb-seg-2xxx { background: #40a9ff; color: #fff; box-shadow: 0 1px 2px rgba(24,144,255,0.25); }
      .qsb-seg-3xxx { background: #faad14; color: #fff; box-shadow: 0 1px 2px rgba(250,173,20,0.25); }
      .qsb-seg-unknown { background: #8c8c8c; color: #fff; box-shadow: 0 1px 2px rgba(0,0,0,0.15); }

      /* 数据中心：导出Excel 列（收窄 ant-btn-link 的默认内边距，别把列撑宽） */
      .qsb-export-btn {
        padding: 0 4px !important;
        height: auto !important;
        font-size: 13px;
      }
      .qsb-export-btn[disabled] { opacity: 0.55; cursor: default; }
      /* 96px 与注入的 <col> 宽度保持一致；colgroup 缺失时靠这条兜底 */
      .ant-table-expanded-row th[data-qsb-export],
      .ant-table-expanded-row td[data-qsb-export] {
        width: 96px;
        white-space: nowrap;
        padding-left: 8px;
        padding-right: 8px;
      }

      /* 数据中心：表头「导出Excel」做成可点的文字入口（导出本连接器全部启用表） */
      .qsb-export-all {
        color: #1890ff;
        cursor: pointer;
        user-select: none;
      }
      .qsb-export-all:hover { color: #40a9ff; text-decoration: underline; }
      .qsb-export-all[data-qsb-busy='1'] {
        color: #8c8c8c;
        cursor: default;
        text-decoration: none;
      }

      /* 数据中心：表头「复制启用表名」按钮（复用 .qsb-copy-btn 的外观，只压尺寸） */
      .qsb-copy-btn.qsb-copy-btn--th {
        margin-left: 6px;
        padding: 0 5px;
        font-size: 11px;
        line-height: 16px;
        font-weight: 400;
        vertical-align: 1px;
        white-space: nowrap;
      }
      /* 剪贴板被拒时的兜底面板：只展示、不自动写剪贴板 */
      .qsb-copy-panel {
        position: fixed; z-index: 100001;
        top: 50%; left: 50%; transform: translate(-50%, -50%);
        width: 520px; max-width: 90vw;
        background: #fff; color: #333;
        border: 1px solid #e8e8e8; border-radius: 6px;
        box-shadow: 0 6px 24px rgba(0,0,0,0.2);
        padding: 14px 16px;
        font-size: 13px; line-height: 1.6;
      }
      .qsb-copy-panel-title { font-weight: 600; margin-bottom: 8px; }
      .qsb-copy-panel textarea {
        width: 100%; height: 260px; margin-bottom: 10px;
        padding: 8px; box-sizing: border-box;
        border: 1px solid #d9d9d9; border-radius: 4px;
        font-family: Consolas, Menlo, monospace; font-size: 12px; line-height: 1.6;
        resize: vertical;
      }
      .qsb-copy-panel-foot {
        display: flex; align-items: center; justify-content: space-between;
      }
      .qsb-copy-panel-count { color: #8c8c8c; font-size: 12px; }

      /* 运行记录：机器人自定义列与设置项 */
      .qsb-bot-th,
      .qsb-bot-cell {
        width: 110px;
        max-width: 110px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .qsb-field-item {
        display: flex;
        align-items: center;
        height: 40px;
        padding: 6px 8px;
        border-radius: 8px;
        font-size: 14px;
        box-sizing: border-box;
        user-select: none;
        transition: opacity 0.15s ease, background-color 0.15s ease;
      }
      .qsb-field-item:hover { background: #f5f5f5; }
      .qsb-field-item.qsb-dragging { opacity: 0.45; background: #e6f7ff; }
      .qsb-field-checkbox-label {
        display: inline-flex;
        align-items: center;
        margin: 0 !important;
        cursor: pointer;
        flex-shrink: 0;
      }
      .qsb-field-label {
        flex: 1 1 0%;
        min-width: 0;
        margin-left: 8px;
        color: #3d2c29;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        cursor: pointer;
      }
      .qsb-field-handle {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 20px;
        height: 20px;
        color: #bfbfbf;
        font-size: 14px;
        cursor: grab;
        flex-shrink: 0;
        touch-action: none;
      }
      .qsb-field-handle:hover { color: #1890ff; }
      .qsb-field-handle:active { cursor: grabbing; }
      .qsb-drop-indicator {
        position: fixed;
        height: 2px;
        background: #1890ff;
        pointer-events: none;
        z-index: 100002;
        box-shadow: 0 0 0 1px rgba(24,144,255,0.2);
      }

      /* 店铺账号管理：原生搜索框微调与表格外显列 */
      .qsb-store-compact-parent {
        display: inline-flex;
        align-items: center;
        flex-wrap: nowrap;
      }
      .qsb-store-compact-wrap {
        display: inline-flex !important;
        align-items: center;
        flex-wrap: nowrap;
        width: auto !important;
      }
      .qsb-store-compact-wrap > .ant-select:first-child {
        width: 118px !important;
      }
      .qsb-store-count-badge {
        margin-left: 8px;
        font-size: 12px;
        color: #666;
        white-space: nowrap;
      }
      .qsb-store-count-badge:empty {
        display: none;
      }
      .qsb-store-th,
      .qsb-store-cell {
        width: 110px;
        max-width: 150px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      /* 店铺账号管理：操作列关联计划数徽章与明细浮层 */
      .qsb-store-plan-wrap {
        display: inline-flex;
        align-items: center;
        margin-left: 4px;
        vertical-align: middle;
      }
      .qsb-store-plan-pill {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 48px;
        height: 22px;
        padding: 0 7px;
        border-radius: 11px;
        border: 1px solid #d9d9d9;
        background: #fafafa;
        color: #8c8c8c;
        font-size: 12px;
        line-height: 20px;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
        cursor: pointer;
        user-select: none;
        transition: background 0.15s, border-color 0.15s, color 0.15s, box-shadow 0.15s;
      }
      .qsb-store-plan-pill--loading {
        background: #f5f5f5;
        border-color: #ececec;
        color: #bfbfbf;
        cursor: default;
      }
      .qsb-store-plan-pill--active {
        background: #e6f4ff;
        border-color: #91caff;
        color: #0958d9;
        font-weight: 500;
      }
      .qsb-store-plan-pill--active:hover {
        background: #bae0ff;
        border-color: #69b1ff;
      }
      .qsb-store-plan-pill--paused {
        background: #fff7e6;
        border-color: #ffd591;
        color: #d46b08;
        font-weight: 500;
      }
      .qsb-store-plan-pill--paused:hover {
        background: #ffe7ba;
        border-color: #ffc069;
      }
      .qsb-store-plan-pill--backfill {
        background: #f5f7fa;
        border-color: #d0d7e2;
        color: #596579;
      }
      .qsb-store-plan-pill--backfill:hover {
        background: #e8edf5;
        border-color: #b4c0d3;
        color: #262626;
      }
      .qsb-store-plan-pill--zero {
        background: #fafafa;
        border-color: #ebebeb;
        color: #b0b5bd;
      }
      .qsb-store-plan-pill--zero:hover {
        border-color: #d9d9d9;
        color: #595959;
      }
      .qsb-store-plan-pill--error {
        background: #fff1f0;
        border-color: #ffa39e;
        color: #cf1322;
      }
      .qsb-store-plan-pill--error:hover {
        background: #ffccc7;
      }
      .qsb-store-plan-pill.is-open {
        box-shadow: 0 0 0 2px rgba(22, 119, 255, 0.25);
      }
      .qsb-store-plan-popover {
        position: fixed;
        z-index: 100020;
        width: 440px;
        max-width: calc(100vw - 24px);
        background: #fff;
        border: 1px solid #e5e7eb;
        border-radius: 10px;
        box-shadow: 0 10px 30px rgba(15, 23, 42, 0.16), 0 2px 8px rgba(15, 23, 42, 0.08);
        color: #1f2937;
        font-size: 13px;
        line-height: 1.5;
        overflow: hidden;
      }
      .qsb-sp-head {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 10px;
        padding: 12px 14px 10px;
        border-bottom: 1px solid #f0f0f0;
        background: #fafbfc;
      }
      .qsb-sp-title-wrap {
        min-width: 0;
        flex: 1;
      }
      .qsb-sp-title {
        font-size: 14px;
        font-weight: 600;
        color: #111827;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .qsb-sp-sub {
        margin-top: 2px;
        font-size: 12px;
        color: #6b7280;
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
      }
      .qsb-sp-head-actions {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        flex-shrink: 0;
      }
      .qsb-sp-icon-btn {
        border: 1px solid #e5e7eb;
        background: #fff;
        color: #4b5563;
        font-size: 12px;
        height: 24px;
        padding: 0 8px;
        border-radius: 5px;
        cursor: pointer;
        line-height: 22px;
      }
      .qsb-sp-icon-btn:hover {
        border-color: #1677ff;
        color: #1677ff;
      }
      .qsb-sp-close-btn {
        border: none;
        background: transparent;
        color: #8c8c8c;
        font-size: 18px;
        line-height: 1;
        width: 24px;
        height: 24px;
        border-radius: 5px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .qsb-sp-close-btn:hover {
        background: #f3f4f6;
        color: #111827;
      }
      .qsb-sp-tabs {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 8px 14px;
        border-bottom: 1px solid #f0f0f0;
        background: #fff;
      }
      .qsb-sp-tab {
        border: 1px solid #e5e7eb;
        background: #fff;
        color: #4b5563;
        font-size: 12px;
        padding: 2px 9px;
        border-radius: 12px;
        cursor: pointer;
        transition: all 0.15s;
      }
      .qsb-sp-tab:hover {
        border-color: #91caff;
        color: #0958d9;
      }
      .qsb-sp-tab.is-active {
        background: #e6f4ff;
        border-color: #91caff;
        color: #0958d9;
        font-weight: 500;
      }
      .qsb-sp-list {
        max-height: 310px;
        overflow-y: auto;
        padding: 6px 0;
      }
      .qsb-sp-empty {
        padding: 24px 16px;
        text-align: center;
        color: #8c8c8c;
        font-size: 12px;
      }
      .qsb-sp-item {
        padding: 8px 14px;
        border-bottom: 1px solid #f5f5f5;
      }
      .qsb-sp-item:last-child {
        border-bottom: none;
      }
      .qsb-sp-item:hover {
        background: #fafcff;
      }
      .qsb-sp-item-top {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .qsb-sp-dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        flex-shrink: 0;
      }
      .qsb-sp-dot--on { background: #52c41a; }
      .qsb-sp-dot--off { background: #bfbfbf; }
      .qsb-sp-type-tag {
        flex-shrink: 0;
        font-size: 11px;
        padding: 0 5px;
        border-radius: 4px;
        line-height: 18px;
        border: 1px solid #d9d9d9;
        color: #595959;
        background: #fafafa;
      }
      .qsb-sp-type-tag--daily {
        background: #e6f4ff;
        border-color: #91caff;
        color: #0958d9;
      }
      .qsb-sp-type-tag--realtime {
        background: #f6ffed;
        border-color: #b7eb8f;
        color: #389e0d;
      }
      .qsb-sp-type-tag--backfill {
        background: #f5f5f5;
        border-color: #d9d9d9;
        color: #595959;
      }
      .qsb-sp-name {
        flex: 1;
        min-width: 0;
        font-weight: 500;
        color: #1f2937;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .qsb-sp-copy-one {
        flex-shrink: 0;
        border: 1px solid transparent;
        background: transparent;
        color: #1677ff;
        font-size: 11px;
        padding: 0 5px;
        height: 20px;
        line-height: 18px;
        border-radius: 4px;
        cursor: pointer;
      }
      .qsb-sp-copy-one:hover {
        background: #e6f4ff;
        border-color: #bae0ff;
      }
      .qsb-sp-meta {
        margin-top: 3px;
        padding-left: 13px;
        font-size: 11.5px;
        color: #6b7280;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .qsb-sp-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 8px 14px;
        border-top: 1px solid #f0f0f0;
        background: #fafbfc;
        font-size: 12px;
        color: #6b7280;
      }
      .qsb-sp-copy-all {
        border: 1px solid #91caff;
        background: #e6f4ff;
        color: #0958d9;
        font-size: 12px;
        padding: 2px 10px;
        height: 24px;
        line-height: 18px;
        border-radius: 5px;
        cursor: pointer;
      }
      .qsb-sp-copy-all:hover {
        background: #bae0ff;
      }

      /* 计划管理：下载方式询问框、自定义字段设置与实时进度 */
      .qsb-tm-mask {
        position: fixed;
        inset: 0;
        z-index: 100000;
        background: rgba(0, 0, 0, 0.45);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 20px;
        box-sizing: border-box;
      }
      .qsb-tm-modal {
        width: clamp(760px, 58vw, 1200px);
        max-width: 92vw;
        max-height: 90vh;
        display: flex;
        flex-direction: column;
        background: #fff;
        color: #262626;
        border-radius: 10px;
        box-shadow: 0 12px 40px rgba(0, 0, 0, 0.24);
        font-size: 16px;
        line-height: 1.55;
        overflow: hidden;
      }
      .qsb-tm-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 20px 28px;
        border-bottom: 1px solid #f0f0f0;
      }
      .qsb-tm-title {
        font-size: 20px;
        font-weight: 600;
        color: #1f1f1f;
      }
      .qsb-tm-close {
        border: none;
        background: transparent;
        color: #8c8c8c;
        font-size: 26px;
        line-height: 1;
        cursor: pointer;
        padding: 4px 10px;
        border-radius: 4px;
      }
      .qsb-tm-close:hover { background: #f5f5f5; color: #262626; }
      .qsb-tm-body {
        padding: 22px 28px;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
        gap: 18px;
      }
      .qsb-tm-card {
        border: 1px solid #e8e8e8;
        border-radius: 8px;
        padding: 18px 22px;
        background: #fafafa;
      }
      .qsb-tm-card--primary {
        border-color: #91d5ff;
        background: #f6fbff;
      }
      .qsb-tm-card-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
      }
      .qsb-tm-card-title {
        font-weight: 600;
        color: #1f1f1f;
        font-size: 17px;
      }
      .qsb-tm-card-desc {
        color: #595959;
        font-size: 14.5px;
        margin-top: 6px;
      }
      .qsb-tm-options {
        display: flex;
        flex-wrap: wrap;
        gap: 12px 28px;
        margin-top: 16px;
        padding-top: 14px;
        border-top: 1px dashed #d9e8f6;
      }
      .qsb-tm-check {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        cursor: pointer;
        user-select: none;
        color: #333;
        font-size: 15px;
      }
      .qsb-tm-check input { width: 17px; height: 17px; margin: 0; cursor: pointer; flex: 0 0 auto; }
      .qsb-tm-check--disabled { opacity: 0.5; cursor: not-allowed; }
      .qsb-tm-check--disabled input { cursor: not-allowed; }
      .qsb-tm-toolbar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 12px;
        margin-top: 16px;
        padding-top: 14px;
        border-top: 1px dashed #d9e8f6;
      }
      .qsb-tm-link-btn {
        border: 1px solid #d9d9d9;
        background: #fff;
        color: #262626;
        border-radius: 5px;
        padding: 6px 14px;
        font-size: 14.5px;
        cursor: pointer;
        transition: all 0.15s;
      }
      .qsb-tm-link-btn:hover { border-color: #40a9ff; color: #1890ff; }
      .qsb-tm-link-btn--active { border-color: #1890ff; color: #1890ff; background: #e6f7ff; }
      .qsb-tm-presets { display: inline-flex; align-items: center; gap: 8px; }
      .qsb-tm-settings {
        margin-top: 14px;
        padding: 16px 18px;
        border: 1px solid #e6f0fa;
        border-radius: 8px;
        background: #fff;
      }
      .qsb-tm-settings-grid {
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 12px 18px;
      }
      .qsb-tm-settings-extra {
        margin-top: 14px;
        padding-top: 14px;
        border-top: 1px solid #f0f0f0;
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .qsb-tm-hint {
        margin-top: 8px;
        font-size: 13.5px;
        line-height: 1.6;
        color: #595959;
        background: #f5f7fa;
        padding: 10px 14px;
        border-radius: 6px;
      }
      .qsb-tm-progress-box {
        border: 1px solid #e8e8e8;
        border-radius: 8px;
        padding: 16px 18px;
        background: #fff;
      }
      .qsb-tm-progress-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        font-size: 15px;
        margin-bottom: 10px;
        color: #333;
      }
      .qsb-tm-progress-track {
        height: 10px;
        border-radius: 999px;
        background: #f0f0f0;
        overflow: hidden;
      }
      .qsb-tm-progress-bar {
        height: 100%;
        width: 0%;
        border-radius: 999px;
        background: linear-gradient(90deg, #1890ff, #52c41a);
        transition: width 0.2s ease;
      }
      .qsb-tm-progress-sub {
        margin-top: 10px;
        font-size: 14px;
        color: #666;
      }
      .qsb-tm-progress-sub--err { color: #cf1322; }
      .qsb-tm-progress-sub--ok { color: #389e0d; }
      .qsb-tm-footer {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 12px;
        padding: 18px 28px;
        border-top: 1px solid #f0f0f0;
        background: #fafafa;
      }
      .qsb-tm-footer-right {
        display: inline-flex;
        align-items: center;
        gap: 12px;
      }
      .qsb-tm-btn {
        height: 40px;
        padding: 0 20px;
        border-radius: 6px;
        font-size: 15px;
        cursor: pointer;
        border: 1px solid #d9d9d9;
        background: #fff;
        color: #262626;
        transition: all 0.15s;
      }
      .qsb-tm-btn:hover:not([disabled]) { border-color: #40a9ff; color: #1890ff; }
      .qsb-tm-btn[disabled] { opacity: 0.55; cursor: not-allowed; }
      .qsb-tm-btn--primary {
        background: #1890ff;
        border-color: #1890ff;
        color: #fff;
      }
      .qsb-tm-btn--primary:hover:not([disabled]) {
        background: #40a9ff;
        border-color: #40a9ff;
        color: #fff;
      }
      .qsb-tm-btn--danger {
        color: #cf1322;
        border-color: #ffa39e;
        background: #fff1f0;
      }
      .qsb-tm-btn--danger:hover:not([disabled]) {
        color: #a8071a;
        border-color: #ff4d4f;
      }

      /* 任务运行记录：一键提工单行内按钮 */
      .qsb-ticket-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        margin-left: 8px;
        padding: 1px 7px;
        height: 22px;
        border: 1px solid #91d5ff;
        border-radius: 4px;
        background: #f0f7ff;
        color: #1890ff;
        font-size: 12px;
        line-height: 18px;
        cursor: pointer;
        vertical-align: middle;
        white-space: nowrap;
        transition: all 0.15s;
      }
      .qsb-ticket-btn:hover:not([disabled]) { background: #e6f7ff; border-color: #40a9ff; }
      .qsb-ticket-btn[disabled] { opacity: 0.6; cursor: wait; }
      .qsb-ticket-btn--done {
        background: #f6ffed;
        border-color: #b7eb8f;
        color: #389e0d;
        cursor: pointer;
      }
      .qsb-ticket-btn--done:hover { background: #d9f7be; border-color: #73d13d; }
      .qsb-ticket-done-link {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        margin-left: 4px;
        padding: 1px 6px;
        height: 22px;
        border: 1px solid #b7eb8f;
        border-radius: 4px;
        background: #f6ffed;
        color: #389e0d;
        font-size: 11.5px;
        line-height: 18px;
        cursor: pointer;
        vertical-align: middle;
        white-space: nowrap;
        text-decoration: none;
      }
      .qsb-ticket-done-link:hover { background: #d9f7be; border-color: #73d13d; color: #237804; }
      .qsb-modal-ticket-btn {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        margin-left: 12px;
        padding: 2px 9px;
        height: 24px;
        border: 1px solid #91d5ff;
        border-radius: 4px;
        background: #f0f7ff;
        color: #1890ff;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        vertical-align: middle;
      }
      .qsb-modal-ticket-btn:hover { background: #e6f7ff; border-color: #40a9ff; }

      /* 运行记录日期 Tab 运行中任务徽章与浮层 */
      @keyframes qsb-date-run-pulse {
        0% { box-shadow: 0 0 0 0 rgba(22, 93, 255, 0.55); }
        70% { box-shadow: 0 0 0 5px rgba(22, 93, 255, 0); }
        100% { box-shadow: 0 0 0 0 rgba(22, 93, 255, 0); }
      }
      .qsb-date-run-badge {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        height: 20px;
        padding: 0 7px 0 6px;
        border-radius: 9999px;
        background: #E8F3FF;
        border: 1px solid #BEDAFF;
        color: #165DFF;
        font-size: 12px;
        font-weight: 600;
        line-height: 1;
        white-space: nowrap;
        box-sizing: border-box;
        transition: background 0.15s ease, border-color 0.15s ease;
      }
      .qsb-date-run-badge:hover {
        background: #D6E9FF;
        border-color: #94BFFF;
      }
      .qsb-date-run-dot {
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: #165DFF;
        flex-shrink: 0;
        animation: qsb-date-run-pulse 1.8s ease-out infinite;
      }
      .qsb-date-run-tip {
        position: fixed;
        z-index: 100002;
        min-width: 240px;
        max-width: 380px;
        background: #fff;
        border: 1px solid #E5E8EF;
        border-radius: 8px;
        box-shadow: 0 8px 24px rgba(15, 23, 42, 0.12);
        padding: 10px 12px;
        font-size: 12px;
        color: #1D2129;
        display: none;
      }
      .qsb-date-run-tip-hd {
        margin-bottom: 6px;
        padding-bottom: 6px;
        border-bottom: 1px solid #F2F3F5;
        font-weight: 600;
        color: #165DFF;
      }
      .qsb-date-run-tip-list {
        max-height: 200px;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .qsb-date-run-tip-item {
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      .qsb-date-run-tip-name {
        color: #1D2129;
        line-height: 1.4;
        word-break: break-all;
      }
      .qsb-date-run-tip-meta {
        color: #86909C;
        font-size: 11px;
      }
    `;
    document.head.appendChild(style);
  }

  // ═══════════════════════════════════════════════════════════════
  // 功能 1：店铺名称筛选
  // ═══════════════════════════════════════════════════════════════
  let filterInput = null;
  let countBadge = null;
  let filterAnchorBtn = null;      // 同行的原生控件，垂直对齐的唯一可信基准
  let alignHooked = false;
  let filterDebounceTimer = null;

  /** 顶栏 ant-form 里的"重置"按钮：既是注入位置，也是对齐全高/中心的基准 */
  function findAnchorButton() {
    for (const form of document.querySelectorAll('.ant-form')) {
      for (const btn of form.querySelectorAll('button')) {
        const text = btn.textContent.trim().replace(/\s+/g, '');
        if (text === '重置') return btn;
      }
    }
    return null;
  }

  /**
   * 把筛选栏对齐到同行原生控件。
   * 站点的控件高度来自主题（实测 36px），脚本里写死 32px 就比同行矮一截；
   * 自建的 .ant-form-item 外壳又脱离了 antd 的 flex 行布局，垂直居中对不上，
   * 于是筛选框比左边一排控件低十几像素、且更矮 —— 看着就是"没平行"。
   * 这里不猜像素：以基准控件的实测矩形为准，先对齐高度，再补偿中心线偏差。
   * 每次都是"归零后重新量"，所以反复调用不会累积漂移。
   */
  function alignFilterBar() {
    const bar = document.querySelector('.qsb-filter-bar');
    if (!bar || !filterInput) return;
    const ref = (filterAnchorBtn && filterAnchorBtn.isConnected)
      ? filterAnchorBtn
      : (filterAnchorBtn = findAnchorButton());
    if (!ref) return;
    // 没有布局信息（测试桩 / 隐藏容器）时直接跳过，别把异常抛到定时器里
    if (typeof ref.getBoundingClientRect !== 'function'
      || typeof filterInput.getBoundingClientRect !== 'function') return;

    const refRect = ref.getBoundingClientRect();
    if (!refRect.height) return;                 // 还没布局，等下一次调度

    const h = Math.round(refRect.height);
    if (filterInput.style.height !== h + 'px') filterInput.style.height = h + 'px';

    // 先把偏移归零再量，量到的是"原始位置"：算多少次结果都一样，不会累积漂移
    bar.dataset.qsbOffsetY = '0';
    bar.style.top = '0px';
    const inputRect = filterInput.getBoundingClientRect();
    const dy = (refRect.top + refRect.height / 2) - (inputRect.top + inputRect.height / 2);
    const next = Math.round(Math.max(-40, Math.min(40, dy)) * 10) / 10;
    bar.dataset.qsbOffsetY = String(next);
    bar.style.top = next + 'px';
  }

  function onFilterBarResize() {
    alignFilterBar();
  }

  /** 注入当帧、字体/主题重排后各校一次；窗口尺寸变化再校一次（监听只装一遍） */
  function scheduleAlign() {
    const raf = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame
      : (fn) => setTimeout(fn, 0);
    raf(() => alignFilterBar());
    setTimeout(alignFilterBar, 300);
    setTimeout(alignFilterBar, 1000);
    if (alignHooked) return;
    alignHooked = true;
    window.addEventListener('resize', onFilterBarResize, { passive: true });
  }

  function injectFilterBar() {
    if (document.querySelector('.qsb-filter-bar')) return true;

    // 在顶部 ant-form 的"重置"按钮右侧注入
    const anchorBtn = findAnchorButton();
    if (!anchorBtn) return false;

    const container = document.createElement('span');
    container.className = 'qsb-filter-bar';

    const inputWrap = document.createElement('span');
    inputWrap.className = 'qsb-input-wrap';

    filterInput = document.createElement('input');
    filterInput.type = 'text';
    filterInput.placeholder = '过滤店铺名称...';

    const clearBtn = document.createElement('span');
    clearBtn.className = 'qsb-clear-btn';
    clearBtn.textContent = '✕';
    clearBtn.title = '清空筛选';
    clearBtn.style.display = 'none';
    clearBtn.addEventListener('click', () => {
      filterInput.value = '';
      clearBtn.style.display = 'none';
      applyFilter('');
    });

    inputWrap.appendChild(filterInput);
    inputWrap.appendChild(clearBtn);

    countBadge = document.createElement('span');
    countBadge.className = 'qsb-count-badge';

    container.appendChild(inputWrap);
    container.appendChild(countBadge);

    // 挂载：若在 ant-form-item 内部，则包裹成 ant-form-item 插入保持平行对齐；若在行内容器则直接插入
    const formItem = anchorBtn.closest('.ant-form-item');
    if (formItem) {
      const wrapperItem = document.createElement('div');
      wrapperItem.className = 'ant-form-item qsb-filter-form-item';
      const itemControl = document.createElement('div');
      itemControl.className = 'ant-form-item-control';
      const itemInput = document.createElement('div');
      itemInput.className = 'ant-form-item-control-input';
      const itemInputContent = document.createElement('div');
      itemInputContent.className = 'ant-form-item-control-input-content';

      itemInputContent.appendChild(container);
      itemInput.appendChild(itemInputContent);
      itemControl.appendChild(itemInput);
      wrapperItem.appendChild(itemControl);

      formItem.insertAdjacentElement('afterend', wrapperItem);
    } else {
      anchorBtn.parentElement.insertAdjacentElement('afterend', container);
    }

    // 挂上去之后再拿实测矩形校正高度与中心线（写死的 CSS 尺寸在换主题后必然偏）
    filterAnchorBtn = anchorBtn;
    scheduleAlign();

    // 监听输入（150ms 防抖）
    filterInput.addEventListener('input', () => {
      clearBtn.style.display = filterInput.value ? 'block' : 'none';
      clearTimeout(filterDebounceTimer);
      filterDebounceTimer = setTimeout(() => {
        filterDebounceTimer = null;
        applyFilter(filterInput.value);
      }, FILTER_DEBOUNCE_MS);
    });

    return true;
  }

  /** 查找主表格（排除弹窗 ant-modal 内的详情表格）每行的店铺名称列索引 */
  let _storeColIdx = -1;
  function getMainTable() {
    // 只选择不在 modal/drawer 弹窗中的 table
    const tables = document.querySelectorAll('.ant-table');
    for (const tbl of tables) {
      if (!tbl.closest('.ant-modal') && !tbl.closest('.ant-drawer')) {
        return tbl;
      }
    }
    return null;
  }

  function findStoreColumnIndex() {
    const mainTable = getMainTable();
    if (!mainTable) return 2;

    const ths = mainTable.querySelectorAll('.ant-table-thead th');
    for (let i = 0; i < ths.length; i++) {
      const text = ths[i].textContent.trim();
      if (text.includes('店铺') || text.includes('storeName') || text === '关联店铺') {
        _storeColIdx = i;
        return i;
      }
    }
    _storeColIdx = 2;
    return 2;
  }

  function applyFilter(keyword) {
    if (!isTaskExecuteActive()) return;
    const mainTable = getMainTable();
    if (!mainTable) return;

    // 只过滤主表格的行，绝不干扰弹窗中的表格（.ant-modal 等）
    const rows = mainTable.querySelectorAll('.ant-table-tbody tr.ant-table-row');
    if (!rows.length) return;

    const colIdx = _storeColIdx >= 0 ? _storeColIdx : findStoreColumnIndex();
    const kw = keyword.trim().toLowerCase();
    let visible = 0;
    const total = rows.length;

    isSelfModifyingDOM = true;
    try {
      rows.forEach(row => {
        const cells = row.querySelectorAll('td');
        const storeCell = cells[colIdx] || cells[2];
        if (!storeCell) { row.style.display = ''; visible++; return; }

        if (!kw) {
          if (row.style.display !== '') row.style.display = '';
          visible++;
          removeHighlight(storeCell);
          return;
        }

        const text = storeCell.textContent.toLowerCase();
        if (text.includes(kw)) {
          if (row.style.display !== '') row.style.display = '';
          visible++;
          highlightText(storeCell, keyword.trim());
        } else {
          if (row.style.display !== 'none') row.style.display = 'none';
          removeHighlight(storeCell);
        }
      });

      if (countBadge) {
        countBadge.textContent = kw ? `显示 ${visible} / ${total} 条` : '';
      }
    } finally {
      setTimeout(() => { isSelfModifyingDOM = false; }, 0);
    }
  }

  function highlightText(cell, keyword) {
    removeHighlight(cell);
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);

    const kwLower = keyword.toLowerCase();
    for (const node of nodes) {
      const text = node.textContent;
      const idx = text.toLowerCase().indexOf(kwLower);
      if (idx === -1) continue;

      const before = text.substring(0, idx);
      const match = text.substring(idx, idx + keyword.length);
      const after = text.substring(idx + keyword.length);

      const span = document.createElement('span');
      span.className = 'qsb-highlight';
      span.textContent = match;

      const parent = node.parentNode;
      if (before) parent.insertBefore(document.createTextNode(before), node);
      parent.insertBefore(span, node);
      if (after) parent.insertBefore(document.createTextNode(after), node);
      parent.removeChild(node);
    }
  }

  function removeHighlight(cell) {
    cell.querySelectorAll('.qsb-highlight').forEach(el => {
      el.replaceWith(document.createTextNode(el.textContent));
    });
    cell.normalize();
  }

  // ═══════════════════════════════════════════════════════════════
  // 功能 2：静默预加载 + 报错外显
  // ═══════════════════════════════════════════════════════════════

  // ── 响应钩子注册表：按 URL 声明要监听的接口，新增页面时只登记、不改拦截器 ──
  const responseHooks = [];   // { match: string | RegExp, onRequest?(body, url), onResponse?(data, url) }

  function onResponse(match, hooks) {
    responseHooks.push({ match, ...hooks });
  }

  function hooksForUrl(url) {
    if (!url) return [];
    return responseHooks.filter(h => (typeof h.match === 'string' ? url.includes(h.match) : h.match.test(url)));
  }

  // ── 拦截 XHR 和 fetch，把命中的请求分发给注册的钩子 ──
  function setupResponseInterceptor() {
    // --- XHR ---
    const PageXHR = pageWin.XMLHttpRequest || XMLHttpRequest;
    const origXHROpen = PageXHR.prototype.open;
    const origXHRSetHeader = PageXHR.prototype.setRequestHeader;
    const origXHRSend = PageXHR.prototype.send;

    PageXHR.prototype.open = function (method, url, ...args) {
      this._qsbUrl = url;
      return origXHROpen.call(this, method, url, ...args);
    };

    PageXHR.prototype.setRequestHeader = function (header, value) {
      const hLower = header.toLowerCase();
      if ((hLower === 'auth_token' || hLower === 'authorization') && value) {
        interceptedAuthToken = String(value).replace(/^Bearer\s+/i, '').trim();
      }
      return origXHRSetHeader.call(this, header, value);
    };

    PageXHR.prototype.send = function (body) {
      const hooks = hooksForUrl(this._qsbUrl);
      if (hooks.length) {
        const reqContext = {};
        hooks.forEach(h => { try { h.onRequest?.(body, this._qsbUrl, reqContext); } catch (_) { } });
        this.addEventListener('load', function () {
          let data = null;
          try { data = JSON.parse(this.responseText); } catch (_) { return; }
          hooks.forEach(h => { try { h.onResponse?.(data, this._qsbUrl, reqContext); } catch (_) { } });
        });
      }
      return origXHRSend.call(this, body);
    };

    // --- fetch ---
    const origFetch = pageWin.fetch || fetch;
    pageWin.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : (input?.url || '');

      // 尝试从 fetch 的 headers 提取 token
      if (init && init.headers) {
        try {
          let hToken = null;
          if (init.headers instanceof Headers) {
            hToken = init.headers.get('auth_token') || init.headers.get('authorization');
          } else if (typeof init.headers === 'object') {
            hToken = init.headers['Auth_token'] || init.headers['auth_token'] || init.headers['Authorization'] || init.headers['authorization'];
          }
          if (hToken) {
            interceptedAuthToken = String(hToken).replace(/^Bearer\s+/i, '').trim();
          }
        } catch (_) { }
      }

      const reqContext = {};
      const hooks = hooksForUrl(url);
      if (hooks.length) {
        hooks.forEach(h => { try { h.onRequest?.(init?.body, url, reqContext); } catch (_) { } });
      }
      const p = origFetch.apply(this, arguments);
      if (hooks.length) {
        p.then(response => {
          response.clone().json()
            .then(data => hooks.forEach(h => { try { h.onResponse?.(data, url, reqContext); } catch (_) { } }))
            .catch(() => { });
          return response;
        });
      }
      return p;
    };
  }

  function tryExtractDateFromBody(body, url, reqContext) {
    try {
      if (!body) return;
      let parsed = null;
      if (typeof body === 'string') {
        parsed = JSON.parse(body);
      } else if (body instanceof FormData) {
        const dt = body.get('dateTime');
        if (dt) {
          lastInterceptedDateTime = String(dt).trim();
          if (reqContext) reqContext.dateTime = lastInterceptedDateTime;
        }
        return;
      } else if (typeof body === 'object') {
        parsed = body;
      }
      if (parsed && parsed.dateTime) {
        const dt = String(parsed.dateTime).trim();
        lastInterceptedDateTime = dt;
        if (reqContext) reqContext.dateTime = dt;
      }
    } catch (_) { }
  }

  function onListResponseReceived(data, url, reqContext) {
    if (!isModuleEnabled('taskExecute')) return;
    if (!TASK_EXECUTE_ROUTE.test(location.pathname)) return;
    if (!data || data.code !== '10000') return;
    const biz = data.bizData;
    if (!biz) return;
    const records = biz.records || [];
    if (!Array.isArray(records) || !records.length) {
      resetPreloadState();
      return;
    }

    // 同步记录当前页日记录的 jobUuid -> planId 映射（保持字符串）
    recordDailyJobPlans(records);

    // 清理旧运行队列与浮层（不清除已有正确缓存）
    resetPreloadState();

    // 确定查询日期：
    // 1. 优先使用当前请求上下文中的 dateTime
    // 2. 其次使用最近拦截到的 dateTime
    // 3. 再次从返回记录的 lastStartTime/lastEndTime 中推断（格式如 2026-11-08 09:16:18）
    // 4. 再次从页面 DOM 中提取
    let dateTime = (reqContext && reqContext.dateTime) || lastInterceptedDateTime;
    if (!dateTime) {
      for (const r of records) {
        const timeStr = r.lastStartTime || r.lastEndTime;
        if (timeStr && /^\d{4}-\d{2}-\d{2}/.test(timeStr)) {
          dateTime = timeStr.slice(0, 10);
          break;
        }
      }
    }
    if (!dateTime) {
      dateTime = getCurrentDate();
    }
    currentViewDate = dateTime;

    // 仅在开启「运行记录报错自动预加载」时加入后台预加载队列；关闭后仍支持悬停按需查询
    if (getSettingPref('errorPreload')) {
      // 提取需预加载的非完成任务（rpaStatus !== 5）
      const targetJobs = records.filter(r => r.jobUuid && r.rpaStatus !== RPA_STATUS.COMPLETED);

      // 加入预加载队列（若已有该日期与运行周期的有效缓存则跳过网络请求）
      for (const job of targetJobs) {
        const cached = getJobCache(job.jobUuid, dateTime);
        const isSameRun = cached && !cached.loading &&
          (cached.lastStartTime === job.lastStartTime) &&
          (cached.lastEndTime === job.lastEndTime);

        if (isSameRun) continue;

        setJobCache(job.jobUuid, dateTime, {
          loading: true,
          text: '加载中...',
          details: [],
          counts: {},
          lastStartTime: job.lastStartTime,
          lastEndTime: job.lastEndTime
        });
        preloadQueue.push({
          jobUuid: job.jobUuid,
          dateTime,
          lastStartTime: job.lastStartTime,
          lastEndTime: job.lastEndTime
        });
      }

      if (preloadQueue.length) startPreloadWorker();
    }

    // 等 DOM 更新后重新绑定（先同步机器人列，再刷新店铺与状态列索引）
    clearTimeout(postListBindTimer);
    postListBindTimer = setTimeout(() => {
      postListBindTimer = null;
      if (!isTaskExecuteActive()) return;
      if (botColConfig.visible) ensureBotMapLoaded();
      syncBotColumn();
      syncTicketButtons();
      _storeColIdx = -1; // 重新探测列索引
      _statusColCache = { table: null, idx: -1 };
      findStoreColumnIndex();
      if (filterInput && filterInput.value) applyFilter(filterInput.value);
      attachTooltipListeners(true);
    }, 600);
  }

  function extractCurrentDateFromPage() {
    // 从日期选择器读取
    for (const input of document.querySelectorAll('.ant-picker input, .ant-calendar-picker input, input[type="text"]')) {
      const val = (input.value || '').trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(val)) return val;
    }
    // 从激活的日期 tab 读取
    for (const tab of document.querySelectorAll('.ant-tabs-tab-active, .ant-radio-button-wrapper-checked')) {
      const m = tab.textContent.match(/(\d{4}-\d{2}-\d{2})/);
      if (m) return m[1];
    }
    // 默认今天（北京时间）
    const now = new Date();
    const bjMs = now.getTime() + (now.getTimezoneOffset() + 480) * 60000;
    return new Date(bjMs).toISOString().slice(0, 10);
  }

  function resetPreloadState(clearCache = false) {
    if (preloadAbort) { preloadAbort.abort(); preloadAbort = null; }
    preloadQueue = [];
    preloadRunning = false;
    if (clearCache) {
      errorCache.clear();
    }
    hideTooltip();
  }

  async function startPreloadWorker() {
    if (preloadRunning) return;
    preloadRunning = true;
    preloadAbort = new AbortController();

    const workers = [];
    for (let i = 0; i < PRELOAD_CONCURRENCY; i++) {
      workers.push(runWorker(preloadAbort.signal));
    }
    await Promise.allSettled(workers);
    preloadRunning = false;
  }

  async function runWorker(signal) {
    while (preloadQueue.length > 0) {
      if (signal.aborted) return;
      const task = preloadQueue.shift();
      if (!task) break;
      try {
        await preloadJobErrors(task.jobUuid, task.dateTime, signal, task.lastStartTime, task.lastEndTime);
      } catch (e) {
        if (e.name === 'AbortError') return;
        console.warn(LOG_TAG, '预加载失败:', task.jobUuid, e.message);
        setJobCache(task.jobUuid, task.dateTime, {
          loading: false,
          text: '加载失败',
          details: [],
          counts: {},
          lastStartTime: task.lastStartTime,
          lastEndTime: task.lastEndTime
        });
      }
      // 请求间隔
      if (preloadQueue.length > 0) await sleep(REQUEST_INTERVAL_MS);
    }
  }

  async function preloadJobErrors(jobUuid, dateTime, signal, lastStartTime, lastEndTime) {
    // ── L2: 获取执行订单 ──
    const l2Res = await apiPost('/job/record/detail/new', {
      pageNo: 1, pageSize: 50, jobUuid, dateTime
    }, signal);

    if (!l2Res || l2Res.code !== '10000') {
      throw new Error('L2 失败');
    }

    const l2Records = l2Res.bizData?.records || [];
    if (!l2Records.length) {
      finalize(jobUuid, '无执行记录', [], {}, dateTime, lastStartTime, lastEndTime);
      return;
    }

    // 取最新一条订单
    const exeOrderUuid = l2Records[0]?.exeOrderUuid;
    if (!exeOrderUuid) {
      finalize(jobUuid, '无订单ID', [], {}, dateTime, lastStartTime, lastEndTime);
      return;
    }

    await sleep(REQUEST_INTERVAL_MS);
    if (signal.aborted) return;

    // ── L3: 获取工作项列表（bizData 是数组） ──
    const l3Res = await apiPost('/job/record/work/list', { exeOrderUuid }, signal);
    if (!l3Res || l3Res.code !== '10000') {
      throw new Error('L3 失败');
    }

    const works = l3Res.bizData;
    const failedWorks = Array.isArray(works)
      ? works.filter(w => w.rpaStatus === RPA_STATUS.FAILED && w.workUuid)
      : [];

    if (!failedWorks.length) {
      finalize(jobUuid, '无失败工作项', [], { '1xxx': 0, '2xxx': 0, '3xxx': 0, 'unknown': 0 }, dateTime, lastStartTime, lastEndTime);
      return;
    }

    // ── L4: 逐个失败工作项查流程块详情（优先读取 workUuid 持久缓存） ──
    const allDetails = [];
    const counts = { '1xxx': 0, '2xxx': 0, '3xxx': 0, 'unknown': 0 };

    for (const work of failedWorks) {
      if (signal.aborted) return;

      const cachedBlocks = getCachedWorkDetails(work.workUuid);
      if (cachedBlocks) {
        for (const block of cachedBlocks) {
          counts[block.category] = (counts[block.category] || 0) + 1;
          allDetails.push(block);
        }
        continue;
      }

      await sleep(REQUEST_INTERVAL_MS);

      try {
        const l4Res = await apiPost('/work/result/new', {
          workUuid: work.workUuid, isProcess: 'N', status: 0
        }, signal);

        const workBlocks = [];
        if (l4Res?.code === '10000' && l4Res.bizData) {
          const blocks = l4Res.bizData.output?.result || [];
          for (const block of blocks) {
            const errCode = String(block.errCode || '').trim();
            const cat = classifyErrorCode(errCode);
            if (!cat) continue; // 0000 / 空 = 成功块，跳过

            counts[cat]++;
            const rawMsg = String(block.errMessage || block.description || '').trim();
            const structured = parseStructuredError(rawMsg, block.blockName);
            const item = {
              errCode,
              shopName: String(block.shopName || '-'),
              category: cat,
              action: structured.action,
              reason: structured.reason,
              target: structured.target,
              runTime: structured.runTime,
              rawMsg: structured.raw
            };
            workBlocks.push(item);
            allDetails.push(item);
          }
        }
        setCachedWorkDetails(work.workUuid, workBlocks);
      } catch (e) {
        if (e.name === 'AbortError') return;
        // 单条 L4 失败不中断
      }
    }

    const text = `[1xxx: ${counts['1xxx']}个, 2xxx: ${counts['2xxx']}个, 3xxx: ${counts['3xxx']}个, unknown: ${counts['unknown']}个]`;
    finalize(jobUuid, text, allDetails, counts, dateTime, lastStartTime, lastEndTime);
  }

  function finalize(jobUuid, text, details, counts, dateTime, lastStartTime, lastEndTime) {
    const d = dateTime || currentViewDate;
    setJobCache(jobUuid, d, {
      loading: false,
      text,
      details,
      counts,
      lastStartTime,
      lastEndTime
    });
    // 如果当前 tooltip 正在显示此 job，仅当鼠标仍在锚点或浮层上时才就地刷新；若鼠标已移开则关闭
    if (currentTooltipJobUuid === jobUuid && currentTooltipAnchor) {
      if (hoveredStatusTd === currentTooltipAnchor || isMouseOverTooltip) {
        showTooltip(currentTooltipAnchor, jobUuid, d);
      } else {
        hideTooltip();
      }
    }
    updateRowVisualBar(jobUuid, d);
  }

  // ═══════════════════════════════════════════════════════════════
  // 外显胶囊色条（无需 Hover 即可一眼看清错误结构）
  // ═══════════════════════════════════════════════════════════════
  function updateRowVisualBar(jobUuid, date) {
    const mainTable = getMainTable();
    if (!mainTable) return;
    // 优先通过 data-row-key 或已缓存的 jobUuid 快速单点定位行，避免 O(N) 扫全表
    const safeKey = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(jobUuid) : jobUuid;
    let targetRow = mainTable.querySelector(`.ant-table-tbody tr[data-row-key="${safeKey}"]`);
    if (!targetRow) {
      const rows = mainTable.querySelectorAll('.ant-table-tbody tr.ant-table-row');
      for (const row of rows) {
        if (extractJobUuid(row) === jobUuid) {
          targetRow = row;
          break;
        }
      }
    }
    if (targetRow) {
      renderBarInRow(targetRow, jobUuid, date);
    }
  }

  // ── 状态列定位 ────────────────────────────────────────────────
  // 状态与异常只属于「取数执行」一列。旧实现是"哪个单元格的文本含'失败'就认哪个"，
  // 而「数据入库」「数据校验」列同样会出现"失败"，于是"取数执行=已完成"的行
  // 会把「数据入库」误判成状态格：鼠标停上去冒浮层、色球也可能挂错列。
  // 悬停时每次 mouseover 都会问一次，按表格元素缓存（表格被重建则自动失效）
  let _statusColCache = { table: null, idx: -1 };

  function findStatusColumnIndex() {
    const mainTable = getMainTable();
    if (!mainTable) return -1;
    if (_statusColCache.table === mainTable) return _statusColCache.idx;

    const ths = mainTable.querySelectorAll('.ant-table-thead th');
    let idx = -1;
    for (let i = 0; i < ths.length; i++) {
      if (ths[i].textContent.replace(/\s+/g, '').includes('取数执行')) { idx = i; break; }
    }
    if (idx < 0) return -1;              // 表头还没渲染出来：不缓存，下次再找
    _statusColCache = { table: mainTable, idx };
    return idx;
  }

  const STATUS_TEXT_HINTS = ['运行失败', '运行中', '待运行', '失败', '停止'];

  /** 行内的状态格；「已完成」返回 null（没有异常可看，也不挂浮层） */
  function getStatusCell(row) {
    if (!row) return null;
    const cells = row.querySelectorAll('td');
    const idx = findStatusColumnIndex();

    if (idx >= 0) {
      const td = cells[idx];
      if (!td) return null;
      const text = td.textContent.replace(/\s+/g, '');
      if (text.includes('已完成') || text === '完成' || text === '运行完成') return null;
      if (td.querySelector?.('.qsb-status-bar')) return td;
      return STATUS_TEXT_HINTS.some(h => text.includes(h)) ? td : null;
    }

    // 表头还没渲染出来的瞬间：退回文本探测，但要求格内有状态角标，
    // 避免把「数据入库」这类纯文字"失败"当成状态格
    for (const td of cells) {
      const text = td.textContent.replace(/\s+/g, '');
      if (text.includes('已完成') || text === '完成') continue;
      if (!STATUS_TEXT_HINTS.some(h => text.includes(h))) continue;
      if (td.querySelector?.('.ant-badge, .ant-tag, .ant-badge-status, .qsb-status-bar')) return td;
    }
    return null;
  }

  function renderBarInRow(row, jobUuid, date) {
    const d = date || row.getAttribute('data-date') || getCurrentDate();
    const cached = getJobCache(jobUuid, d);

    const targetCell = getStatusCell(row);
    if (!targetCell) return;

    let barEl = targetCell.querySelector('.qsb-status-bar');

    // 未缓存、正在加载中，或没有报错信息的任务：不显示任何文字/胶囊，保持界面干净
    if (!cached || cached.loading) {
      if (barEl) {
        isSelfModifyingDOM = true;
        try { barEl.remove(); } finally { setTimeout(() => { isSelfModifyingDOM = false; }, 0); }
      }
      return;
    }

    const { counts } = cached;
    let segHtml = '';
    const cats = ['1xxx', '2xxx', '3xxx', 'unknown'];
    cats.forEach(c => {
      const n = counts[c] || 0;
      if (n > 0) {
        // 色球圆点带数字，纯粹简约，去除 "1:" / "2:" / "3:"
        segHtml += `<span class="qsb-bar-seg qsb-seg-${c}" title="${c} (${CATEGORY_LABELS[c]}): ${n}项">${n}</span>`;
      }
    });

    isSelfModifyingDOM = true;
    try {
      // 如果没有任何报错数量，清空色球展示，不显示“分析中...”或空标签
      if (!segHtml) {
        if (barEl) barEl.remove();
        return;
      }

      if (!barEl) {
        barEl = document.createElement('span');
        barEl.className = 'qsb-status-bar';
        targetCell.appendChild(barEl);
      }
      if (barEl.innerHTML !== segHtml) {
        barEl.innerHTML = segHtml;
      }
    } finally {
      setTimeout(() => { isSelfModifyingDOM = false; }, 0);
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // Tooltip 交互（基于事件委托，彻底消除反复绑定与事件泄漏）
  // ═══════════════════════════════════════════════════════════════

  let _attachDebounce = null;
  function attachTooltipListeners(forceRebind = false) {
    // 去重：合并短时间内的多次调用
    clearTimeout(_attachDebounce);
    _attachDebounce = setTimeout(() => _attachTooltipListenersCore(forceRebind), 100);
  }

  function _attachTooltipListenersCore(forceRebind = false) {
    if (!isTaskExecuteActive()) return;
    const mainTable = getMainTable();
    if (!mainTable) return;
    const rows = mainTable.querySelectorAll('.ant-table-tbody tr.ant-table-row');
    const viewDate = getCurrentDate();

    rows.forEach(row => {
      const jobUuid = extractJobUuid(row);
      if (!jobUuid) return;

      // 只认「取数执行」列；「已完成」的格子不挂浮层
      const td = getStatusCell(row);

      // 清掉旧实现可能误标在别的列（数据入库等）上的痕迹
      row.querySelectorAll('td').forEach(cell => {
        if (cell === td) return;
        const stale = cell.querySelector?.('.qsb-status-bar');
        if (stale) stale.remove();
        cell.classList.remove('qsb-status-cell');
        cell.removeAttribute('data-job-uuid');
        cell.removeAttribute('data-date');
      });

      if (!td) {
        // 完成状态或无需显示浮层的行：彻底移除可能残留的旧色条与属性标记
        row.querySelectorAll('.qsb-status-bar').forEach(b => b.remove());
        row.querySelectorAll('.qsb-status-cell').forEach(cell => {
          cell.classList.remove('qsb-status-cell');
          cell.removeAttribute('data-job-uuid');
          cell.removeAttribute('data-date');
        });
        return;
      }

      row.setAttribute('data-date', viewDate);
      td.classList.add('qsb-status-cell');
      td.setAttribute('data-job-uuid', jobUuid);
      td.setAttribute('data-date', viewDate);
      td.style.cursor = 'pointer';
      renderBarInRow(row, jobUuid, viewDate);
    });
  }

  /**
   * 动态识别主表格内的状态单元格（抗 Vue/React 重新渲染抹除 class）
   * 判据只有一条：它是本行「取数执行」列的那一格 —— 不再靠"文本里有失败"猜。
   */
  function findStatusCell(target) {
    if (!target) return null;
    const td = target.closest?.('td');
    if (!td) return null;

    // 排除弹窗或抽屉中的表格
    const row = td.closest?.('.ant-table-row');
    if (!row || row.closest?.('.ant-modal, .ant-drawer')) return null;

    return getStatusCell(row) === td ? td : null;
  }

  function isTaskExecuteActive() {
    return Boolean(activePage && activePage.def && activePage.def.name === 'taskExecute');
  }

  let globalHoverTimer = null;
  function setupTooltipDelegation() {
    // 1. 悬停状态单元格触发展示（带防抖）
    document.addEventListener('mouseover', e => {
      if (!isTaskExecuteActive()) return;
      const td = findStatusCell(e.target);
      if (!td) return;

      const row = td.closest('.ant-table-row');
      const jobUuid = td.getAttribute('data-job-uuid') || (row ? extractJobUuid(row) : null);
      if (!jobUuid) return;

      // 动态补全标记（抗 Vue/React patch 抹除）
      if (!td.getAttribute('data-job-uuid')) td.setAttribute('data-job-uuid', jobUuid);
      if (!td.classList.contains('qsb-status-cell')) td.classList.add('qsb-status-cell');
      td.style.cursor = 'pointer';

      hoveredStatusTd = td;
      hoveredStatusJobUuid = jobUuid;

      // 如果当前正在显示的就是该浮层，直接取消隐藏倒计时，保持显示
      if (currentTooltipEl && currentTooltipJobUuid === jobUuid) {
        clearTimeout(tooltipHideTimer);
        tooltipHideTimer = null;
        return;
      }

      clearTimeout(globalHoverTimer);
      clearTimeout(tooltipHideTimer);
      tooltipHideTimer = null;

      globalHoverTimer = setTimeout(() => {
        // 只要用户鼠标依然停留在该单元格上，立即展示
        if (hoveredStatusTd === td) {
          showTooltip(td, jobUuid, td.getAttribute('data-date') || getCurrentDate());
        }
      }, HOVER_DEBOUNCE_MS);
    });

    // 2. 移出状态单元格触发延时隐藏
    document.addEventListener('mouseout', e => {
      if (!isTaskExecuteActive()) return;
      const td = findStatusCell(e.target);
      if (!td) return;
      // 如果鼠标只是移到了该单元格的内部子元素（如文字、色标等），不视为移开
      if (e.relatedTarget && td.contains(e.relatedTarget)) return;

      if (hoveredStatusTd === td) {
        hoveredStatusTd = null;
        hoveredStatusJobUuid = null;
      }
      clearTimeout(globalHoverTimer);
      scheduleHideTooltip();
    });

    // 3. 全局 pointermove 巡检：只要鼠标不在当前 anchor 且不在当前 tooltip 内，确保激活隐藏倒计时
    document.addEventListener('pointermove', e => {
      if (!isTaskExecuteActive()) return;
      if (!currentTooltipEl) return;
      const target = e.target;
      const inAnchor = currentTooltipAnchor && (currentTooltipAnchor === target || currentTooltipAnchor.contains(target));
      const inTooltip = currentTooltipEl && (currentTooltipEl === target || currentTooltipEl.contains(target));

      if (inAnchor || inTooltip) {
        clearTimeout(tooltipHideTimer);
        tooltipHideTimer = null;
      } else {
        if (!tooltipHideTimer) {
          scheduleHideTooltip();
        }
      }
    }, { passive: true });

    // 4. 点击外部立即关闭
    document.addEventListener('mousedown', e => {
      if (!isTaskExecuteActive()) return;
      if (!currentTooltipEl) return;
      if (currentTooltipEl.contains(e.target) || currentTooltipAnchor?.contains(e.target)) return;
      hideTooltip();
    }, true);

    // 5. 页面或表格滚动时关闭（允许 tooltip 内部内容滚动）
    window.addEventListener('scroll', e => {
      if (!isTaskExecuteActive()) return;
      if (!currentTooltipEl) return;
      if (e.target && currentTooltipEl.contains(e.target)) return;
      hideTooltip();
    }, true);

    // 6. 按 Esc 键关闭
    document.addEventListener('keydown', e => {
      if (!isTaskExecuteActive()) return;
      if (e.key === 'Escape' && currentTooltipEl) {
        hideTooltip();
      }
    });

    // 7. 窗口失焦时关闭
    window.addEventListener('blur', () => {
      if (!isTaskExecuteActive()) return;
      hideTooltip();
    });
  }

  function extractJobUuid(row) {
    if (!row) return null;

    // 1. data-row-key（Ant Table 默认渲染，最权威直接，无缓存滞后风险）
    const key = row.getAttribute('data-row-key');
    if (key) return key;

    // 2. React Fiber
    try {
      const fiberKey = Object.keys(row).find(k =>
        k.startsWith('__reactInternalInstance') || k.startsWith('__reactFiber'));
      if (fiberKey) {
        let fiber = row[fiberKey];
        for (let depth = 0; fiber && depth < 20; depth++) {
          const props = fiber.memoizedProps || fiber.pendingProps;
          if (props?.record?.jobUuid) return props.record.jobUuid;
          if (props?.['data-row-key']) return props['data-row-key'];
          fiber = fiber.return;
        }
      }
    } catch (_) { }

    // 3. Vue 实例
    try {
      const vueKey = Object.keys(row).find(k => k.startsWith('__vue'));
      if (vueKey) {
        const vm = row[vueKey];
        const rec = vm?.record || vm?.$props?.record || vm?.ctx?.record;
        if (rec?.jobUuid) return rec.jobUuid;
      }
    } catch (_) { }

    return null;
  }

  function showTooltip(anchorEl, jobUuid, date) {
    if (!anchorEl || !anchorEl.isConnected) {
      hideTooltip();
      return;
    }

    hideTooltip();
    currentTooltipJobUuid = jobUuid;
    currentTooltipAnchor = anchorEl;

    const d = date || anchorEl.getAttribute('data-date') || anchorEl.closest('.ant-table-row')?.getAttribute('data-date') || getCurrentDate();
    const cached = getJobCache(jobUuid, d);
    if (!cached) return; // 非预加载目标（已完成），不显示

    const tooltip = document.createElement('div');
    tooltip.className = 'qsb-tooltip';

    if (cached.loading) {
      tooltip.innerHTML = '<div class="qsb-tooltip-loading">⏳ 加载详情中...</div>';
    } else if (cached.text === '加载失败') {
      tooltip.innerHTML = '<div class="qsb-tooltip-loading">❌ 加载失败，请刷新重试</div>';
    } else {
      let html = '<div class="qsb-tooltip-header">异常统计: ';
      for (const cat of ['1xxx', '2xxx', '3xxx', 'unknown']) {
        const n = cached.counts[cat] || 0;
        html += `<span class="qsb-tooltip-cat qsb-cat-${cat}">${cat}: ${n}个</span> `;
      }
      html += '</div>';

      if (cached.details.length) {
        html += '<div class="qsb-tooltip-body">';
        for (const d of cached.details) {
          html += `<div class="qsb-tooltip-card">
            <div class="qsb-card-title">
              <div>
                <span class="qsb-err-code">${esc(d.errCode)}</span>
                <span class="qsb-tooltip-cat qsb-cat-${d.category}">${CATEGORY_LABELS[d.category]}</span>
                <span class="qsb-card-shop">${esc(d.shopName)}</span>
              </div>
              ${d.rawMsg ? `<button class="qsb-copy-btn" data-raw="${esc(d.rawMsg)}" title="复制完整底层日志">📋 复制</button>` : ''}
            </div>
            <div class="qsb-card-row">
              <span class="qsb-card-label">连接器:</span><b>[${esc(d.action)}]</b>
              ${d.runTime ? `<span style="margin-left: 8px; color: #8c8c8c;">耗时: ${esc(d.runTime)}</span>` : ''}
            </div>
            <div class="qsb-card-row">
              <span class="qsb-card-label">失败原因:</span><span style="color: #cf1322;">${esc(d.reason)}</span>
            </div>
            ${d.target ? `<div class="qsb-card-row"><span class="qsb-card-label">异常元素:</span><span class="qsb-card-val-elem">${esc(d.target)}</span></div>` : ''}
          </div>`;
        }
        html += '</div>';
      } else {
        html += '<div class="qsb-tooltip-loading">无具体错误详情</div>';
      }
      tooltip.innerHTML = html;

      // 绑定复制按钮事件
      tooltip.querySelectorAll('.qsb-copy-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const raw = btn.getAttribute('data-raw');
          if (!raw) return;
          copyText(raw).then(ok => {
            if (!ok || !btn.isConnected) return;
            btn.textContent = '✓ 已复制';
            btn.classList.add('copied');
            setTimeout(() => {
              if (!btn.isConnected) return;
              btn.textContent = '📋 复制';
              btn.classList.remove('copied');
            }, 1500);
          }).catch(() => { });
        });
      });
    }

    // 定位：锚点下方
    const rect = anchorEl.getBoundingClientRect();
    tooltip.style.left = rect.left + 'px';
    tooltip.style.top = (rect.bottom + 6) + 'px';

    document.body.appendChild(tooltip);

    // 边界修正
    const tr = tooltip.getBoundingClientRect();
    if (tr.right > window.innerWidth - 10)
      tooltip.style.left = Math.max(0, window.innerWidth - tr.width - 10) + 'px';
    if (tr.bottom > window.innerHeight - 10)
      tooltip.style.top = (rect.top - tr.height - 6) + 'px';

    // 鼠标进入 tooltip 时保持显示
    tooltip.addEventListener('mouseenter', () => {
      isMouseOverTooltip = true;
      clearTimeout(tooltipHideTimer);
      tooltipHideTimer = null;
    });
    tooltip.addEventListener('mouseleave', () => {
      isMouseOverTooltip = false;
      scheduleHideTooltip();
    });

    currentTooltipEl = tooltip;
  }

  function hideTooltip() {
    clearTimeout(tooltipHideTimer);
    tooltipHideTimer = null;
    clearTimeout(globalHoverTimer);
    globalHoverTimer = null;
    if (currentTooltipEl) { currentTooltipEl.remove(); currentTooltipEl = null; }
    currentTooltipJobUuid = null;
    currentTooltipAnchor = null;
    hoveredStatusTd = null;
    hoveredStatusJobUuid = null;
    isMouseOverTooltip = false;
  }

  function scheduleHideTooltip() {
    clearTimeout(tooltipHideTimer);
    tooltipHideTimer = setTimeout(() => {
      if (!hoveredStatusTd && !isMouseOverTooltip) {
        hideTooltip();
      }
    }, TOOLTIP_HIDE_DELAY_MS);
  }

  // ═══════════════════════════════════════════════════════════════
  // 页面变化监听
  // ═══════════════════════════════════════════════════════════════
  let rearmPageObserver = null;   // SPA 重进目标页时重新接管表格观察
  let tableObserver = null;
  let mutationDebounce = null;
  let currentObservedTarget = null;
  let pageChangeListenersReady = false;

  function disconnectTableObserver() {
    if (tableObserver) {
      tableObserver.disconnect();
      currentObservedTarget = null;
    }
    clearTimeout(mutationDebounce);
    mutationDebounce = null;
  }

  function setupPageChangeListeners() {
    if (pageChangeListenersReady) return;
    pageChangeListenersReady = true;

    tableObserver = new MutationObserver(mutations => {
      // 0. 当前页面必须是 taskExecute
      if (!isTaskExecuteActive()) return;

      // 1. 核心防护：脚本内部正在操作 DOM 时，直接丢弃回调，杜绝自激死循环
      if (isSelfModifyingDOM) return;

      // 2. 过滤掉脚本自身引起的 DOM 变化
      const isBotColNode = n => n && n.nodeType === 1 && (
        n.hasAttribute?.('data-qsb-bot-col') ||
        n.hasAttribute?.('data-qsbt-ignore') ||
        n.classList?.contains('qsb-status-bar') ||
        n.classList?.contains('qsb-tooltip') ||
        n.classList?.contains('qsb-highlight') ||
        n.classList?.contains('qsb-ticket-btn') ||
        n.classList?.contains('qsb-ticket-done-link') ||
        n.classList?.contains('qsb-modal-ticket-btn') ||
        n.classList?.contains('qsb-date-run-badge') ||
        n.classList?.contains('qsb-date-run-tip')
      );
      const isOwnChange = mutations.every(m => {
        const t = m.target;
        if (t.closest?.('.qsb-tooltip, .qsb-status-bar, .qsb-filter-bar, .qsb-filter-form-item, [data-qsb-bot-col], #qsb-ticket-root, #qsb-changelog-dialog, #qsb-changelog-btn, #qsb-settings-dialog, #qsb-settings-btn, .qsb-ticket-btn, .qsb-ticket-done-link, .qsb-modal-ticket-btn, .qsb-date-run-badge, .qsb-date-run-tip')) return true;
        if (t.classList?.contains('qsb-highlight')) return true;
        for (const n of m.addedNodes) {
          if (isBotColNode(n)) return true;
        }
        for (const n of m.removedNodes) {
          if (isBotColNode(n)) return true;
        }
        return false;
      });
      if (isOwnChange) return;

      // 3. 关心表格行及表头/列结构变化（列开关或拖拽调序会重绘 thead / colgroup）
      let tableChanged = false;
      let structChanged = false;
      for (const m of mutations) {
        const t = m.target;
        if (t.closest?.('.ant-table-thead, colgroup') ||
          t.classList?.contains('ant-table-thead') ||
          t.tagName === 'THEAD' || t.tagName === 'COLGROUP') {
          structChanged = true;
          tableChanged = true;
          break;
        }
        if (t.closest?.('.ant-table-tbody') ||
          t.classList?.contains('ant-table-tbody')) { tableChanged = true; break; }
        for (const n of m.addedNodes) {
          if (n.nodeType === 1 && (n.querySelector?.('.ant-table-row') ||
            n.classList?.contains('ant-table-row') || n.tagName === 'TH' || n.tagName === 'COL')) {
            if (n.tagName === 'TH' || n.tagName === 'COL') structChanged = true;
            tableChanged = true;
            break;
          }
        }
        if (tableChanged) break;
      }
      if (!tableChanged) return;

      // 尝试收敛观察范围到表格容器，停止监听全页 body
      ensureNarrowObserver();

      if (structChanged) {
        _storeColIdx = -1;
        _statusColCache = { table: null, idx: -1 };
      }

      // 防抖合并：短时间内多次表格变化只处理一次
      clearTimeout(mutationDebounce);
      mutationDebounce = setTimeout(() => {
        if (!isTaskExecuteActive()) return;
        syncBotColumn();
        syncTicketButtons();
        attachTooltipListeners();
        if (filterInput?.value) applyFilter(filterInput.value);
      }, 500);
    });

    function ensureNarrowObserver() {
      if (!isTaskExecuteActive()) return;
      const tableWrapper = document.querySelector('.ant-table-wrapper') || document.querySelector('.ant-table');
      const target = tableWrapper || document.body;
      if (target !== currentObservedTarget) {
        if (tableObserver) {
          tableObserver.disconnect();
          tableObserver.observe(target, { childList: true, subtree: true });
          currentObservedTarget = target;
        }
      }
    }

    ensureNarrowObserver();
    rearmPageObserver = ensureNarrowObserver;   // 供 SPA 重进目标页时重新接管（旧容器可能已被销毁）

    // 点击事件：日期切换 / 搜索 / 重置 / 分页
    document.addEventListener('click', e => {
      if (!isTaskExecuteActive()) return;
      const t = e.target;
      if (t.closest?.('.ant-tabs-tab') || t.closest?.('.ant-radio-button-wrapper')) {
        resetPreloadState();
      }
      if (t.closest?.('button')) {
        const text = t.textContent.trim().replace(/\s+/g, '');
        if (text === '搜索' || text === '查询') resetPreloadState();
        if (text === '重置') {
          if (filterInput) { filterInput.value = ''; if (countBadge) countBadge.textContent = ''; }
          resetPreloadState();
        }
      }
      if (t.closest?.('.ant-pagination')) resetPreloadState();
    }, true);
  }

  // ═══════════════════════════════════════════════════════════════
  // 工具
  // ═══════════════════════════════════════════════════════════════
  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
  function truncate(s, n) { return s.length > n ? s.slice(0, n) + '…' : s; }
  const _escMap = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(s) { return String(s).replace(/[&<>"']/g, c => _escMap[c]); }

  // ═══════════════════════════════════════════════════════════════
  // 零依赖 xlsx 生成（ZIP STORE + 最小 OOXML）
  // @grant none 拿不到 GM_download，也不允许引 JSZip，所以自己打包：
  // 不压缩（method=0），全部字符串走 inlineStr，省掉 sharedStrings 这一层。
  // 版式对齐「租户名ETL映射表」：3 行标题（合并 A:D，宋体12）+ 1 行加粗表头 + 字段行。
  // ═══════════════════════════════════════════════════════════════
  const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC32_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  /** 以 STORE 方式把 [{name, data}] 打成 zip 字节流 */
  function zipStore(files) {
    const encoder = new TextEncoder();
    const chunks = [];
    const central = [];
    let offset = 0;

    for (const f of files) {
      const name = encoder.encode(f.name);
      const data = typeof f.data === 'string' ? encoder.encode(f.data) : f.data;
      const sum = crc32(data);

      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);        // 解压所需版本
      local.setUint16(8, 0, true);         // 压缩方式 0 = STORE
      local.setUint16(12, 0x21, true);     // 固定时间戳：同样的输入永远出同样的字节
      local.setUint32(14, sum, true);
      local.setUint32(18, data.length, true);  // 压缩后大小 == 原始大小
      local.setUint32(22, data.length, true);
      local.setUint16(26, name.length, true);
      chunks.push(new Uint8Array(local.buffer), name, data);

      const head = new DataView(new ArrayBuffer(46));
      head.setUint32(0, 0x02014b50, true);
      head.setUint16(4, 20, true);
      head.setUint16(6, 20, true);
      head.setUint16(14, 0x21, true);
      head.setUint32(16, sum, true);
      head.setUint32(20, data.length, true);
      head.setUint32(24, data.length, true);
      head.setUint16(28, name.length, true);
      head.setUint32(42, offset, true);
      central.push(new Uint8Array(head.buffer), name);

      offset += 30 + name.length + data.length;
    }

    let centralSize = 0;
    for (const c of central) centralSize += c.length;

    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, centralSize, true);
    end.setUint32(16, offset, true);

    const all = chunks.concat(central, [new Uint8Array(end.buffer)]);
    let total = 0;
    for (const c of all) total += c.length;
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of all) { out.set(c, pos); pos += c.length; }
    return out;
  }

  /** 0 → A，26 → AA */
  function colLetter(index) {
    let s = '';
    let i = index;
    while (i >= 0) {
      s = String.fromCharCode(65 + (i % 26)) + s;
      i = Math.floor(i / 26) - 1;
    }
    return s;
  }

  const XLSX_HEADER = ['字段英文名', '字段中文名', '数据类型', '长度'];

  // 样式位（0-2 给数据中心 ETL 单表版式保留；3-5 给通用多列表格使用）：
  // 0=正文(宋体11) 1=标题(宋体12+浅蓝底+边框) 2=表头(宋体11加粗+边框)
  // 3=通用多行正文(宋体11+细边框+自动换行+顶对齐)
  // 4=通用浅蓝加粗表头(宋体11加粗+浅蓝底+细边框+居中+自动换行)
  // 5=通用数值正文(宋体11+细边框+顶右对齐)
  // cellStyles 那一段不能少，否则部分解析器报「缺少默认样式」
  // border 子元素顺序必须是 left/right/top/bottom，乱了 Excel 会拒开。
  const XLSX_STYLES = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<fonts count="3">'
    + '<font><sz val="11"/><name val="宋体"/></font>'
    + '<font><sz val="12"/><name val="宋体"/></font>'
    + '<font><b/><sz val="11"/><name val="宋体"/></font>'
    + '</fonts>'
    + '<fills count="3">'
    + '<fill><patternFill patternType="none"/></fill>'
    + '<fill><patternFill patternType="gray125"/></fill>'
    + '<fill><patternFill patternType="solid"><fgColor rgb="FFDDEBF7"/><bgColor indexed="64"/></patternFill></fill>'
    + '</fills>'
    + '<borders count="2">'
    + '<border/>'
    + '<border>'
    + '<left style="thin"><color rgb="FF000000"/></left>'
    + '<right style="thin"><color rgb="FF000000"/></right>'
    + '<top style="thin"><color rgb="FF000000"/></top>'
    + '<bottom style="thin"><color rgb="FF000000"/></bottom>'
    + '</border>'
    + '</borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + '<cellXfs count="6">'
    + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
    + '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>'
    + '<xf numFmtId="0" fontId="2" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1"/>'
    + '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>'
    + '<xf numFmtId="0" fontId="2" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>'
    + '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="top"/></xf>'
    + '</cellXfs>'
    + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
    + '</styleSheet>';

  function xlsxCell(col, row, value, styleId) {
    const ref = colLetter(col) + row;
    const text = (value == null ? '' : String(value)).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
    return `<c r="${ref}" t="inlineStr" s="${styleId}"><is><t xml:space="preserve">${esc(text)}</t></is></c>`;
  }

  function xlsxNumCell(col, row, value, styleId) {
    const ref = colLetter(col) + row;
    const num = Number(value);
    if (!Number.isFinite(num)) return xlsxCell(col, row, value, styleId);
    return `<c r="${ref}" s="${styleId}"><v>${num}</v></c>`;
  }

  /**
   * 通用表格 Sheet：table = { headers, colWidths, rows, numCols, headerRows, freezeHeader, autoFilter, tabSelected }
   * - 支持单元格内 \n 自动换行与行高估算
   * - numCols（Set<number>）里的有限数字以纯数值类型写入，其余全部 inlineStr（保护 19 位 ID）
   * - headerRows（Set<number>）可把多区块工作表中的小节表头行套用样式 4
   */
  function buildTableSheetXml(table) {
    const headers = Array.isArray(table.headers) ? table.headers : [];
    const widths = Array.isArray(table.colWidths) ? table.colWidths : [];
    const rows = Array.isArray(table.rows) ? table.rows : [];
    const numCols = table.numCols instanceof Set ? table.numCols : new Set(table.numCols || []);
    const headerRows = table.headerRows instanceof Set ? table.headerRows : new Set(table.headerRows || []);
    const lines = [];

    if (headers.length) {
      lines.push(`<row r="1" ht="24" customHeight="1">`
        + headers.map((h, i) => xlsxCell(i, 1, h, 4)).join('')
        + '</row>');
    }

    rows.forEach((row, idx) => {
      const r = idx + (headers.length ? 2 : 1);
      if (!Array.isArray(row) || !row.length) {
        lines.push(`<row r="${r}" ht="12" customHeight="1"/>`);
        return;
      }
      const isHeaderRow = headerRows.has(idx);
      let maxLines = 1;
      const cells = row.map((val, i) => {
        if (isHeaderRow) return xlsxCell(i, r, val, 4);
        if (numCols.has(i) && typeof val === 'number' && Number.isFinite(val)) {
          return xlsxNumCell(i, r, val, 5);
        }
        const str = val == null ? '' : String(val);
        const lineCount = str ? str.split('\n').length : 1;
        if (lineCount > maxLines) maxLines = lineCount;
        return xlsxCell(i, r, str, 3);
      }).join('');
      const ht = isHeaderRow ? 24 : Math.min(260, Math.max(20, maxLines * 16 + 6));
      lines.push(`<row r="${r}" ht="${ht}" customHeight="1">${cells}</row>`);
    });

    const colCount = headers.length || widths.length;
    const colsXml = colCount
      ? `<cols>${Array.from({ length: colCount }, (_, i) => `<col min="${i + 1}" max="${i + 1}" width="${widths[i] || 18}" customWidth="1"/>`).join('')}</cols>`
      : '';
    const sheetViewsXml = table.freezeHeader !== false && headers.length
      ? `<sheetViews><sheetView${table.tabSelected ? ' tabSelected="1"' : ''} workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
      : '';
    const autoFilterXml = table.autoFilter !== false && headers.length
      ? `<autoFilter ref="A1:${colLetter(headers.length - 1)}${Math.max(1, rows.length + 1)}"/>`
      : '';

    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + sheetViewsXml
      + '<sheetFormatPr defaultRowHeight="18"/>'
      + colsXml
      + `<sheetData>${lines.join('')}</sheetData>`
      + autoFilterXml
      + '</worksheet>';
  }

  /** block: { connectorName, tableNameCn, tableNameEn, rows: [[英文名, 中文名, 类型, 长度]] } */
  function buildSheetXml(block) {
    const lines = [];
    const merges = [];
    let r = 0;

    const titleRow = text => {
      r++;
      merges.push(`A${r}:D${r}`);
      // A:D 四个格子都套同一套样式：合并区域的外框右/下边是靠 D 列那格画的，
      // 只给 A 列设样式时某些渲染器会缺右边框。合并会把内部竖线吃掉，不会露出来。
      lines.push(`<row r="${r}">`
        + [text, '', '', ''].map((value, i) => xlsxCell(i, r, value, 1)).join('')
        + '</row>');
    };
    titleRow(`连接器名称：${block.connectorName || ''}`);
    titleRow(`中文表名：${block.tableNameCn || ''}`);
    titleRow(`英文表名：${block.tableNameEn || ''}`);

    r++;
    lines.push(`<row r="${r}">`
      + XLSX_HEADER.map((text, i) => xlsxCell(i, r, text, 2)).join('')
      + '</row>');

    for (const row of block.rows) {
      r++;
      lines.push(`<row r="${r}">`
        + row.map((value, i) => xlsxCell(i, r, value, 0)).join('')
        + '</row>');
    }

    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + '<sheetFormatPr defaultRowHeight="15.6"/>'
      + '<cols>'
      + '<col min="1" max="1" width="22" customWidth="1"/>'
      + '<col min="2" max="2" width="30" customWidth="1"/>'
      + '<col min="3" max="3" width="12" customWidth="1"/>'
      + '<col min="4" max="4" width="10" customWidth="1"/>'
      + '</cols>'
      + `<sheetData>${lines.join('')}</sheetData>`
      + `<mergeCells count="${merges.length}">${merges.map(m => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>`
      + '</worksheet>';
  }

  /**
   * 多 sheet 工作簿：sheets = [{ name, block }] → Uint8Array
   * 部件顺序：sheet1..sheetN 依次拿 rId1..rIdN，styles 固定排最后（rId N+1），
   * workbook.xml 里的 r:id 与 rels 必须一一对上，否则 Excel 报「内容有问题」。
   */
  function buildWorkbook(sheets) {
    const sheetParts = sheets.map((s, i) => {
      const no = i + 1;
      return {
        rels: `<Relationship Id="rId${no}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${no}.xml"/>`,
        type: `<Override PartName="/xl/worksheets/sheet${no}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
        sheet: `<sheet name="${esc(s.name)}" sheetId="${no}" r:id="rId${no}"/>`,
        part: {
          name: `xl/worksheets/sheet${no}.xml`,
          data: s.xml || (s.table ? buildTableSheetXml(s.table) : buildSheetXml(s.block))
        }
      };
    });
    const styleRid = `rId${sheets.length + 1}`;

    const files = [
      {
        name: '[Content_Types].xml',
        data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
          + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
          + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
          + '<Default Extension="xml" ContentType="application/xml"/>'
          + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
          + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
          + sheetParts.map(p => p.type).join('')
          + '</Types>'
      },
      {
        name: '_rels/.rels',
        data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
          + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
          + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
          + '</Relationships>'
      },
      {
        name: 'xl/workbook.xml',
        data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
          + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
          + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
          + `<sheets>${sheetParts.map(p => p.sheet).join('')}</sheets>`
          + '</workbook>'
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
          + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
          + sheetParts.map(p => p.rels).join('')
          + `<Relationship Id="${styleRid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`
          + '</Relationships>'
      },
      { name: 'xl/styles.xml', data: XLSX_STYLES }
    ].concat(sheetParts.map(p => p.part));

    return zipStore(files);
  }

  /** Excel 限制：sheet 名 ≤31 字，且不能含 \ / ? * [ ] : */
  function toSheetName(raw) {
    const s = String(raw || '').replace(/[\\/?*[\]:]/g, '_').trim();
    return (s || 'Sheet1').slice(0, 31);
  }

  /** Excel 要求 sheet 名不区分大小写唯一；重名追加 _2、_3…，仍守 31 字上限 */
  function uniqueSheetName(raw, used) {
    const base = toSheetName(raw);
    let name = base;
    let n = 2;
    while (used.has(name.toLowerCase())) {
      const suffix = `_${n++}`;
      name = base.slice(0, 31 - suffix.length) + suffix;
    }
    used.add(name.toLowerCase());
    return name;
  }

  /** 文件名里不能出现的字符；过长会撞 Windows 路径限制 */
  function toFileNamePart(raw) {
    return String(raw || '').replace(/[\\/:*?"<>|\r\n]/g, '_').trim().slice(0, 80);
  }

  function downloadXlsx(bytes, fileName) {
    const blob = new Blob([bytes], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  // ═══════════════════════════════════════════════════════════════
  // 全局配置中心（控制各模块是否侵入修改页面，以及行为偏好配置）
  // 持久化走 gmGet/gmSet，跨门户与运维双域名共享；修改后即时生效。
  // ═══════════════════════════════════════════════════════════════
  const SETTINGS_STORAGE_KEY = 'qsb_settings_v1';
  const SETTINGS_SYNC_INTERVAL_OPTIONS = [3, 5, 10, 15, 30];
  const SETTINGS_CACHE_DAYS_OPTIONS = [0, 3, 7, 14, 30];
  const SETTINGS_MODULE_META = [
    {
      key: 'taskExecute',
      label: '任务运行记录',
      desc: '日期 Tab 运行中徽章、店铺筛选、报错外显、「机器人」列与一键提工单',
      route: TASK_EXECUTE_ROUTE,
      scope: 'portal',
    },
    {
      key: 'runAnalysis',
      label: '运行情况与异常聚类',
      desc: '在「计划中心 → 运行记录」下方注入「运行情况」与「异常聚类」菜单，提供并发/耗时/甘特图与最新异常聚类',
      route: null,
      scope: 'portal',
    },
    {
      key: 'taskManagement',
      label: '计划管理',
      desc: '拦截「下载」按钮弹窗，提供「在用连接器导出」Excel',
      route: TASK_MANAGEMENT_ROUTE,
      scope: 'portal',
    },
    {
      key: 'dataCenter',
      label: '数据中心',
      desc: '展开行导出表字段 Excel 列与启用表名一键复制按钮',
      route: DATA_CENTER_ROUTE,
      scope: 'portal',
    },
    {
      key: 'accountStore',
      label: '店铺账号管理',
      desc: '扩展原生搜索下拉（店铺/企业 ID 检索）、表格 ID 列与关联计划数外显',
      route: ACCOUNT_STORE_ROUTE,
      scope: 'portal',
    },
    {
      key: 'opsJump',
      label: '运维系统工单直达',
      desc: '在运维系统页注入工单号直达框（不影响工单登录态同步）',
      route: null,
      scope: 'ops',
    },
  ];
  const SETTINGS_HEADER_META = [
    {
      key: 'ticketInbox',
      label: '工单历史（信封）',
      desc: '顶栏展示未读「人工验证中」红点与工单历史面板',
    },
    {
      key: 'feedback',
      label: '问题与需求反馈（纸飞机）',
      desc: '一键打开飞书反馈表并自动预填当前模块与版本信息',
    },
    {
      key: 'changelog',
      label: '更新说明与手册（书本）',
      desc: '随时回看版本更新日志、检查新版与打开在线使用手册',
    },
  ];

  function createDefaultSettings() {
    return {
      enabled: true,
      modules: {
        taskExecute: true,
        runAnalysis: true,
        taskManagement: true,
        dataCenter: true,
        accountStore: true,
        opsJump: true,
      },
      header: {
        ticketInbox: true,
        feedback: true,
        changelog: true,
      },
      prefs: {
        errorPreload: true,
        runAnalysisCacheDays: 7,
        ticketSilentSync: true,
        ticketSilentSyncMinutes: 5,
        autoCheckUpdate: true,
        autoOpenChangelog: true,
      },
    };
  }

  function cloneSettings(cfg) {
    return {
      enabled: cfg.enabled !== false,
      modules: { ...cfg.modules },
      header: { ...cfg.header },
      prefs: { ...cfg.prefs },
    };
  }

  function normalizeSettings(raw) {
    const def = createDefaultSettings();
    if (!raw || typeof raw !== 'object') return def;
    const out = cloneSettings(def);
    if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
    if (raw.modules && typeof raw.modules === 'object') {
      for (const k of Object.keys(def.modules)) {
        if (typeof raw.modules[k] === 'boolean') out.modules[k] = raw.modules[k];
      }
    }
    if (raw.header && typeof raw.header === 'object') {
      for (const k of Object.keys(def.header)) {
        if (typeof raw.header[k] === 'boolean') out.header[k] = raw.header[k];
      }
    }
    if (raw.prefs && typeof raw.prefs === 'object') {
      for (const k of Object.keys(def.prefs)) {
        if (k === 'ticketSilentSyncMinutes') {
          const n = Number(raw.prefs[k]);
          if (SETTINGS_SYNC_INTERVAL_OPTIONS.includes(n)) out.prefs[k] = n;
        } else if (k === 'runAnalysisCacheDays') {
          const n = Number(raw.prefs[k]);
          if (SETTINGS_CACHE_DAYS_OPTIONS.includes(n)) out.prefs[k] = n;
        } else if (typeof raw.prefs[k] === 'boolean') {
          out.prefs[k] = raw.prefs[k];
        }
      }
    }
    return out;
  }

  let cachedSettings = null;

  function loadSettings() {
    const stored = gmGet(SETTINGS_STORAGE_KEY, null);
    cachedSettings = normalizeSettings(stored);
    return cachedSettings;
  }

  function getSettings() {
    return cachedSettings || loadSettings();
  }

  function isModuleEnabled(name) {
    const s = getSettings();
    if (!s.enabled) return false;
    return s.modules[name] !== false;
  }

  function isHeaderBtnEnabled(name) {
    const s = getSettings();
    return s.header[name] !== false;
  }

  function getSettingPref(key) {
    return getSettings().prefs[key];
  }

  function getTicketSilentSyncMs() {
    const mins = Number(getSettingPref('ticketSilentSyncMinutes')) || 5;
    return mins * 60 * 1000;
  }

  function getRunAnalysisCacheDays() {
    const raw = getSettingPref('runAnalysisCacheDays');
    const n = Number(raw);
    return SETTINGS_CACHE_DAYS_OPTIONS.includes(n) ? n : 7;
  }

  function countDisabledModules(s = getSettings()) {
    return SETTINGS_MODULE_META.filter(m => s.modules[m.key] === false).length;
  }

  function applySettings(prevSettings) {
    const next = getSettings();
    if (!isOpsHost()) {
      // 1. 立即同步当前页面的模块侵入状态（关闭即 teardown 还原，开启即 setup 注入）
      try { onRouteMaybeChanged(); } catch (_) { }
      try { syncRunAnalysisModuleState(); } catch (_) { }

      // 2. 若关闭了运行记录报错自动预加载，立即中断进行中的预加载队列
      if (prevSettings?.prefs?.errorPreload !== false && next.prefs.errorPreload === false) {
        try { resetPreloadState(); } catch (_) { }
      }

      // 3. 同步顶栏常驻按钮（关闭时立即移除按钮及对应浮层，开启时补挂）
      if (!isHeaderBtnEnabled('ticketInbox')) {
        try { closeTicketInboxPanel(); } catch (_) { }
        const inboxEl = document.getElementById(TICKET_INBOX_BTN_ID);
        if (inboxEl) inboxEl.remove();
      }
      if (!isHeaderBtnEnabled('feedback')) {
        const fbEl = document.getElementById(FEEDBACK_BTN_ID);
        if (fbEl) fbEl.remove();
      }
      if (!isHeaderBtnEnabled('changelog')) {
        const clEl = document.getElementById(CHANGELOG_BTN_ID);
        if (clEl) clEl.remove();
      }
      try { mountHeaderButtons(); } catch (_) { }

      // 4. 同步更新检查与公告自动弹出定时器
      if (!next.prefs.autoCheckUpdate) {
        if (updateCheckTimer) {
          clearTimeout(updateCheckTimer);
          updateCheckTimer = 0;
        }
        try { closeRemoteUpdateToast(); } catch (_) { }
      }
      if (!next.prefs.autoOpenChangelog && changelogAutoTimer) {
        clearTimeout(changelogAutoTimer);
        changelogAutoTimer = 0;
      }

      // 5. 刷新设置按钮状态指示点
      try { updateSettingsBtnIndicator(); } catch (_) { }
    }
  }

  function updateSettings(patch) {
    const prev = cloneSettings(getSettings());
    const merged = cloneSettings(prev);
    if (patch && typeof patch === 'object') {
      if (typeof patch.enabled === 'boolean') merged.enabled = patch.enabled;
      if (patch.modules && typeof patch.modules === 'object') {
        Object.assign(merged.modules, patch.modules);
      }
      if (patch.header && typeof patch.header === 'object') {
        Object.assign(merged.header, patch.header);
      }
      if (patch.prefs && typeof patch.prefs === 'object') {
        Object.assign(merged.prefs, patch.prefs);
      }
    }
    cachedSettings = normalizeSettings(merged);
    gmSet(SETTINGS_STORAGE_KEY, cachedSettings);
    applySettings(prev);
    return cloneSettings(cachedSettings);
  }

  function resetSettings() {
    const prev = cloneSettings(getSettings());
    cachedSettings = createDefaultSettings();
    gmSet(SETTINGS_STORAGE_KEY, cachedSettings);
    applySettings(prev);
    return cloneSettings(cachedSettings);
  }

  // ═══════════════════════════════════════════════════════════════
  // 页面注册表：一个脚本承载多个页面的能力，按 route 激活
  // 约束：同一时刻只有一个页面处于激活状态，因此引擎级状态
  //      （errorCache / 预加载队列 / tooltip 单例）可以共用，
  //      页面级状态由各自的 state 承载，离开时随 teardown 清理。
  // ═══════════════════════════════════════════════════════════════
  const PAGES = [];               // { name, route, setup(state), teardown(state) }

  let interceptorReady = false;   // 样式与请求拦截：整份文档只装一次
  let pageHooksReady = false;     // 事件委托与页面监听：整份文档只装一次
  let activePage = null;          // { def, state }；null 表示当前不在任何受管页面

  function registerPage(def) {
    PAGES.push(def);
  }

  function matchPage() {
    return PAGES.find(p => isModuleEnabled(p.name) && p.route.test(location.pathname)) || null;
  }

  function ensureInterceptor() {
    if (interceptorReady) return;
    interceptorReady = true;
    injectStyles();
    setupResponseInterceptor();
  }

  function ensurePageHooks() {
    if (pageHooksReady) return;
    pageHooksReady = true;
    setupTooltipDelegation();
    setupPageChangeListeners();
  }

  function isPageUiPresent(def, state) {
    if (!def) return false;
    return typeof def.isUiPresent === 'function' ? Boolean(def.isUiPresent(state)) : true;
  }

  function enterPage(def) {
    ensureInterceptor();

    // 同一页面且 UI 还在（仅 query 变化、分页、keep-alive 回退），不重复激活
    if (activePage && activePage.def === def && isPageUiPresent(def, activePage.state)) return;

    if (!activePage) {
      activePage = { def, state: { runId: 0, barInjected: false, loopRunning: false } };
      console.log(LOG_TAG, VERSION, `${def.name} 目标页面已激活`);
    }
    ensurePageHooks();
    if (rearmPageObserver) rearmPageObserver();     // 旧容器可能已随路由销毁
    def.setup(activePage.state);
  }

  function leavePage() {
    if (!activePage) return;
    const { def, state } = activePage;
    activePage = null;            // 先摘掉，teardown 里再进入别的页面时不会被误判为同一页
    state.runId++;                // 作废仍在运行的重试循环
    state.loopRunning = false;
    state.barInjected = false;
    def.teardown(state);
  }

  function onRouteMaybeChanged() {
    try { onRunAnalysisRouteChanged(); } catch (_) { }
    const def = matchPage();
    const activeDef = activePage ? activePage.def : null;
    if (def !== activeDef) leavePage();
    if (def) enterPage(def);
  }

  function watchRoute() {
    // 站内跳转（vue-router / react-router）最终都走 pushState / replaceState
    const hist = pageWin.history || history;
    ['pushState', 'replaceState'].forEach(name => {
      const orig = hist[name];
      hist[name] = function (...args) {
        const ret = orig.apply(this, args);
        try { onRouteMaybeChanged(); } catch (_) { }
        return ret;
      };
    });
    (pageWin.addEventListener ? pageWin : window).addEventListener('popstate', onRouteMaybeChanged);
    (pageWin.addEventListener ? pageWin : window).addEventListener('hashchange', onRouteMaybeChanged);

    // 兜底：部分框架在异步守卫后才改 URL，或直接赋值 location
    let lastPath = location.pathname;
    setInterval(() => {
      if (location.pathname !== lastPath) {
        lastPath = location.pathname;
        onRouteMaybeChanged();
        return;
      }
      // 同一路径下页面被整体重渲染（容器销毁重建）时补注入；
      // 只在曾经注入成功过才补，避免表单结构变化时无限重试刷屏
      const state = activePage?.state;
      const def = activePage?.def;
      if (state && state.barInjected && !state.loopRunning && !isPageUiPresent(def, state)) {
        state.barInjected = false;
        enterPage(def);
      }
    }, ROUTE_POLL_MS);
  }

  function start() {
    watchRoute();
    onRouteMaybeChanged();
  }

  // ═══════════════════════════════════════════════════════════════
  // 功能 3：运行记录计划视图「机器人」自定义列
  // ═══════════════════════════════════════════════════════════════
  const BOT_COL_STORAGE_KEY = 'qsb_task_exec_bot_col_v1';
  const BOT_COL_LABEL = '机器人';
  const BOT_COL_WIDTH = 110;
  const SCHEDULE_PAGE_SIZE = 100;
  const SCHEDULE_SEARCH_MAX_PAGES = 5;
  const DEFAULT_BOT_ANCHOR = { key: 'storeName', side: 'after', label: '店铺' };
  // 线上 taskExecuteManagementV2 真实 data-rbd-draggable-id 键名：
  // planName / storeName / startTime（弹窗文案「最后运行开始时间」，表头「最近运行开始时间」）/
  // endTime / rpaStatus / fileCollectionStatus / dbStatus / inspectionStatus；
  // aliases 保留历史键名（jobName / lastStartTime / lastEndTime / action）以兼容已有持久化配置。
  const NATIVE_COL_ORDER = [
    { key: 'planName', labels: ['计划名称'], aliases: ['jobName'] },
    { key: 'storeName', labels: ['店铺', '店铺名称', '关联店铺'] },
    { key: 'startTime', labels: ['最近运行开始时间', '最后运行开始时间'], aliases: ['lastStartTime'] },
    { key: 'endTime', labels: ['最近运行结束时间'], aliases: ['lastEndTime'] },
    { key: 'rpaStatus', labels: ['取数执行'] },
    { key: 'fileCollectionStatus', labels: ['采集文件校验'] },
    { key: 'dbStatus', labels: ['数据入库'] },
    { key: 'inspectionStatus', labels: ['数据校验'] },
    { key: 'operation', labels: ['操作'], aliases: ['action'] }
  ];
  // 线上自定义字段可拖拽列表仅标注 data-rbd-droppable-id="task-execute-field-setting"（class 为 list___RjHZx），
  // 并无 .task-execute-field-setting 类名；保留 FALLBACK 选择器以兼容旧版/测试 DOM。
  const FIELD_DROPPABLE_SELECTOR = '[data-rbd-droppable-id="task-execute-field-setting"]';
  const FIELD_PANEL_FALLBACK_SELECTOR = '.task-execute-field-setting';

  const planBotById = new Map();        // planId(string) -> botName
  const planBotByJobUuid = new Map();   // jobUuid(string) -> botName
  const jobPlanMap = new Map();         // jobUuid(string) -> planId(string)
  const jobRecordMeta = new Map();      // jobUuid(string) -> { planId, jobName, jobType }
  const searchedBotKeywords = new Set(); // 已查询或排队中的非日常搜索键 `${jobType}\0${jobName}`
  const botFallbackQueue = [];          // [{ searchKey, jobName, jobType, planId, jobUuid }]
  const observedFieldMeta = new Map();  // data-rbd-draggable-id -> label
  let observedFieldOrder = [];          // [{ key, label }]
  let botColConfig = loadBotColConfig();
  let botMapLoaded = false;
  let botMapPromise = null;
  let botMapAbort = null;
  let botFallbackWorkerRunning = false;
  let botFallbackAbort = null;
  let botFallbackActiveTask = null;
  let fieldSettingObserver = null;
  let fieldSettingSyncTimer = null;
  let botDragState = null;
  let botDropIndicator = null;

  function cloneDefaultBotConfig() {
    return { visible: false, anchor: { ...DEFAULT_BOT_ANCHOR } };
  }

  function loadBotColConfig() {
    const def = cloneDefaultBotConfig();
    try {
      if (typeof localStorage === 'undefined') return def;
      const raw = localStorage.getItem(BOT_COL_STORAGE_KEY);
      if (!raw) return def;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return def;
      const anchor = parsed.anchor;
      const validAnchor = anchor && typeof anchor.key === 'string' && anchor.key.trim()
        ? {
          key: anchor.key.trim(),
          side: anchor.side === 'before' ? 'before' : 'after',
          label: typeof anchor.label === 'string' ? anchor.label.trim() : ''
        }
        : { ...DEFAULT_BOT_ANCHOR };
      return { visible: Boolean(parsed.visible), anchor: validAnchor };
    } catch (_) {
      return def;
    }
  }

  function saveBotColConfig(cfg) {
    try {
      if (typeof localStorage === 'undefined') return;
      localStorage.setItem(BOT_COL_STORAGE_KEY, JSON.stringify(cfg));
    } catch (_) { }
  }

  function resetBotColConfig() {
    botColConfig = cloneDefaultBotConfig();
    saveBotColConfig(botColConfig);
  }

  function normalizeColText(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }

  function isOperationCol(key, label) {
    return key === 'operation' || key === 'action' || normalizeColText(label) === '操作';
  }

  function recordDailyJobPlans(records) {
    for (const r of records) {
      if (!r || r.jobUuid == null) continue;
      const ju = String(r.jobUuid).trim();
      if (!ju) continue;
      const pid = r.planId != null ? String(r.planId).trim() : '';
      const jobName = String(r.jobName ?? r.planName ?? '').trim();
      const jobType = r.jobType != null && String(r.jobType).trim() !== '' ? String(r.jobType).trim() : '';
      if (pid) jobPlanMap.set(ju, pid);
      const prev = jobRecordMeta.get(ju);
      jobRecordMeta.set(ju, {
        planId: pid || prev?.planId || '',
        jobName: jobName || prev?.jobName || '',
        jobType: jobType || prev?.jobType || ''
      });
    }
  }

  function extractRowRecordFromFramework(row) {
    const empty = { planId: '', jobName: '', jobType: '' };
    if (!row) return empty;
    const pick = rec => {
      if (!rec || typeof rec !== 'object') return null;
      const planId = rec.planId != null ? String(rec.planId).trim() : '';
      const jobName = String(rec.jobName ?? rec.planName ?? '').trim();
      const jobType = rec.jobType != null && String(rec.jobType).trim() !== '' ? String(rec.jobType).trim() : '';
      if (!planId && !jobName && !jobType) return null;
      return { planId, jobName, jobType };
    };
    try {
      const fiberKey = Object.keys(row).find(k =>
        k.startsWith('__reactInternalInstance') || k.startsWith('__reactFiber'));
      if (fiberKey) {
        let fiber = row[fiberKey];
        for (let depth = 0; fiber && depth < 20; depth++) {
          const props = fiber.memoizedProps || fiber.pendingProps;
          const got = pick(props?.record);
          if (got) return got;
          fiber = fiber.return;
        }
      }
    } catch (_) { }
    try {
      const vueKey = Object.keys(row).find(k => k.startsWith('__vue'));
      if (vueKey) {
        const vm = row[vueKey];
        const got = pick(vm?.record || vm?.$props?.record || vm?.ctx?.record);
        if (got) return got;
      }
    } catch (_) { }
    return empty;
  }

  function extractRowPlanNameFromDom(row, planNameColIdx) {
    if (!row || planNameColIdx < 0) return '';
    const nativeCells = Array.from(row.children || []).filter(el => !isBotColNode(el));
    const cell = nativeCells[planNameColIdx];
    return cell ? normalizeColText(cell.textContent) : '';
  }

  function extractRowRecordMeta(row, planNameColIdx = -1) {
    const jobUuid = extractJobUuid(row) || '';
    const cached = jobUuid ? jobRecordMeta.get(jobUuid) : null;
    const fw = extractRowRecordFromFramework(row);
    const planId = (jobUuid && jobPlanMap.get(jobUuid)) || cached?.planId || fw.planId || '';
    const jobType = cached?.jobType || fw.jobType || '';
    const jobName = cached?.jobName || fw.jobName || extractRowPlanNameFromDom(row, planNameColIdx) || '';
    return { jobUuid, planId, jobName, jobType };
  }

  function hasBotMapping(planId, jobUuid) {
    return Boolean((planId && planBotById.has(planId)) || (jobUuid && planBotByJobUuid.has(jobUuid)));
  }

  function resolveRowBotName(row, meta) {
    const info = meta || extractRowRecordMeta(row);
    if (info.planId && planBotById.has(info.planId)) {
      return planBotById.get(info.planId) || '-';
    }
    if (info.jobUuid && planBotByJobUuid.has(info.jobUuid)) {
      return planBotByJobUuid.get(info.jobUuid) || '-';
    }
    return '-';
  }

  async function fetchSchedulePlans({
    jobType = '1',
    jobName = '',
    signal = undefined,
    maxPages = Infinity,
    stopOnMatch = null
  } = {}) {
    let pageNo = 1;
    let totalPages = 1;
    const byId = new Map();
    const byJobUuid = new Map();

    while (pageNo <= totalPages && pageNo <= maxPages) {
      if (signal?.aborted) return null;
      if (pageNo > 1) {
        await sleep(REQUEST_INTERVAL_MS);
        if (signal?.aborted) return null;
      }

      const res = await apiPost('/schedule/page', {
        pageSize: SCHEDULE_PAGE_SIZE,
        pageNo,
        jobName,
        jobType,
        industryProducts: ['1']
      }, signal);

      if (!res || String(res.code) !== '10000' || !res.bizData) {
        throw new Error((res && res.msg) || 'schedule/page 请求失败');
      }

      const biz = res.bizData;
      const records = Array.isArray(biz.records) ? biz.records : [];
      for (const item of records) {
        if (!item) continue;
        const botName = item.botName == null ? '' : String(item.botName).trim();
        if (item.id != null && String(item.id).trim() !== '') {
          byId.set(String(item.id).trim(), botName);
        }
        if (item.jobUuid != null && String(item.jobUuid).trim() !== '') {
          byJobUuid.set(String(item.jobUuid).trim(), botName);
        }
      }

      if (stopOnMatch) {
        const hitPlan = stopOnMatch.planId && byId.has(stopOnMatch.planId);
        const hitJob = stopOnMatch.jobUuid && byJobUuid.has(stopOnMatch.jobUuid);
        if (hitPlan || hitJob) break;
      }

      const pagesNum = parseInt(biz.pages, 10);
      if (Number.isFinite(pagesNum) && pagesNum >= 1) {
        totalPages = pagesNum;
      } else if (biz.total != null) {
        const totalNum = parseInt(biz.total, 10);
        if (Number.isFinite(totalNum) && totalNum >= 0) {
          totalPages = Math.max(1, Math.ceil(totalNum / SCHEDULE_PAGE_SIZE));
        }
      }
      if (!records.length) break;
      pageNo++;
    }

    return { byId, byJobUuid };
  }

  function mergeBotMapping(result) {
    if (!result) return false;
    let updated = false;
    result.byId.forEach((v, k) => {
      if (planBotById.get(k) !== v || !planBotById.has(k)) updated = true;
      planBotById.set(k, v);
    });
    result.byJobUuid.forEach((v, k) => {
      if (planBotByJobUuid.get(k) !== v || !planBotByJobUuid.has(k)) updated = true;
      planBotByJobUuid.set(k, v);
    });
    return updated;
  }

  function pauseBotFallbackWorker() {
    if (botFallbackActiveTask) {
      searchedBotKeywords.delete(botFallbackActiveTask.searchKey);
      botFallbackActiveTask = null;
    }
    while (botFallbackQueue.length > 0) {
      const pending = botFallbackQueue.shift();
      if (pending?.searchKey) searchedBotKeywords.delete(pending.searchKey);
    }
    if (botFallbackAbort) {
      botFallbackAbort.abort();
      botFallbackAbort = null;
    }
    botFallbackWorkerRunning = false;
  }

  function enqueueMissingBotSearches(items) {
    if (!botMapLoaded || !isTaskExecuteActive() || !botColConfig.visible) return;
    let enqueued = false;
    for (const item of items) {
      if (!item || !item.jobName) continue;
      if (hasBotMapping(item.planId, item.jobUuid)) continue;
      // 明确标记为日常计划（jobType === '1'）且全量日常表中无此记录时，不再重复按词搜
      if (item.jobType === '1') continue;
      const searchJobType = item.jobType || '';
      const searchKey = `${searchJobType}\0${item.jobName}`;
      if (searchedBotKeywords.has(searchKey)) continue;
      searchedBotKeywords.add(searchKey);
      botFallbackQueue.push({
        searchKey,
        jobName: item.jobName,
        jobType: searchJobType,
        planId: item.planId,
        jobUuid: item.jobUuid
      });
      enqueued = true;
    }
    if (enqueued) runBotFallbackWorker();
  }

  async function runBotFallbackWorker() {
    if (botFallbackWorkerRunning || !botFallbackQueue.length) return;
    botFallbackWorkerRunning = true;
    botFallbackAbort = new AbortController();
    const signal = botFallbackAbort.signal;

    try {
      while (botFallbackQueue.length > 0) {
        if (signal.aborted || !isTaskExecuteActive() || !botColConfig.visible) {
          while (botFallbackQueue.length > 0) {
            const pending = botFallbackQueue.shift();
            if (pending?.searchKey) searchedBotKeywords.delete(pending.searchKey);
          }
          break;
        }

        const task = botFallbackQueue.shift();
        if (!task) continue;
        // 前一条带词查询可能已经顺带拉回了该任务的映射，跳过多余请求
        if (hasBotMapping(task.planId, task.jobUuid)) continue;

        botFallbackActiveTask = task;
        await sleep(REQUEST_INTERVAL_MS);
        if (signal.aborted || !isTaskExecuteActive() || !botColConfig.visible) {
          searchedBotKeywords.delete(task.searchKey);
          botFallbackActiveTask = null;
          continue;
        }
        if (hasBotMapping(task.planId, task.jobUuid)) {
          botFallbackActiveTask = null;
          continue;
        }

        try {
          const result = await fetchSchedulePlans({
            jobType: task.jobType,
            jobName: task.jobName,
            signal,
            maxPages: SCHEDULE_SEARCH_MAX_PAGES,
            stopOnMatch: { planId: task.planId, jobUuid: task.jobUuid }
          });
          botFallbackActiveTask = null;
          if (!result || signal.aborted) {
            if (signal.aborted) searchedBotKeywords.delete(task.searchKey);
            break;
          }
          if (mergeBotMapping(result) && isTaskExecuteActive() && botColConfig.visible) {
            syncBotColumn();
          }
        } catch (err) {
          botFallbackActiveTask = null;
          if (err?.name === 'AbortError' || signal.aborted) {
            searchedBotKeywords.delete(task.searchKey);
            break;
          }
          console.warn(LOG_TAG, '按搜索词补查非日常任务机器人失败:', task.jobName, err?.message || err);
        }
      }
    } finally {
      botFallbackActiveTask = null;
      if (botFallbackAbort?.signal === signal) {
        botFallbackAbort = null;
      }
      botFallbackWorkerRunning = false;
      if (botFallbackQueue.length > 0 && isTaskExecuteActive() && botColConfig.visible) {
        runBotFallbackWorker();
      }
    }
  }

  function ensureBotMapLoaded() {
    if (botMapLoaded) return Promise.resolve();
    if (botMapPromise) return botMapPromise;

    botMapAbort = new AbortController();
    const signal = botMapAbort.signal;
    // 优先仅全量拉取日常计划（jobType: '1'），避免翻历史回溯全表；非日常任务待匹配后再按搜索词补查
    botMapPromise = fetchSchedulePlans({ jobType: '1', jobName: '', signal })
      .then(result => {
        botMapPromise = null;
        if (!result || signal.aborted) return;
        mergeBotMapping(result);
        botMapLoaded = true;
        if (isTaskExecuteActive() && botColConfig.visible) {
          syncBotColumn();
        }
      })
      .catch(err => {
        botMapPromise = null;
        if (err?.name === 'AbortError') return;
        console.warn(LOG_TAG, '拉取日常计划机器人映射失败:', err?.message || err);
      });
    return botMapPromise;
  }

  function isBotColNode(el) {
    return Boolean(el && el.hasAttribute?.('data-qsb-bot-col'));
  }

  function getNativeHeaderCells(mainTable) {
    return Array.from(mainTable.querySelectorAll('.ant-table-thead th')).filter(th => !isBotColNode(th));
  }

  function isPlanViewTable(mainTable) {
    if (!mainTable) return false;
    const labels = getNativeHeaderCells(mainTable).map(th => normalizeColText(th.textContent));
    return labels.includes('计划名称') && labels.includes('操作');
  }

  function findColDefByKey(key) {
    return NATIVE_COL_ORDER.find(c => c.key === key || c.aliases?.includes(key));
  }

  function candidateLabelsForKey(key, extraLabel) {
    const out = [];
    const push = v => {
      const t = normalizeColText(v);
      if (t && !out.includes(t)) out.push(t);
    };
    push(observedFieldMeta.get(key));
    push(extraLabel);
    const def = findColDefByKey(key);
    if (def) def.labels.forEach(push);
    return out;
  }

  function findNativeThIndex(nativeThs, key, extraLabel) {
    const candidates = candidateLabelsForKey(key, extraLabel);
    for (const label of candidates) {
      const idx = nativeThs.findIndex(th => normalizeColText(th.textContent) === label);
      if (idx >= 0) return idx;
    }
    if (key === 'storeName') {
      return nativeThs.findIndex(th => normalizeColText(th.textContent).includes('店铺'));
    }
    return -1;
  }

  function resolveBotInsertIndex(nativeThs) {
    // 表格第 0 列是复选框列（.ant-table-selection-column），夹紧下界 >= firstDataIdx，
    // 确保把「机器人」拖到「计划名称」之前时仍落在复选框列右侧。
    const firstDataIdx = nativeThs.findIndex(th => !th.classList?.contains('ant-table-selection-column'));
    const minIdx = firstDataIdx >= 0 ? firstDataIdx : 0;
    const opIdx = findNativeThIndex(nativeThs, 'operation', '操作');
    const maxIdx = Math.max(minIdx, opIdx >= 0 ? opIdx : nativeThs.length);
    const clampIdx = idx => Math.max(minIdx, Math.min(idx, maxIdx));
    const { anchor } = botColConfig;

    const directIdx = findNativeThIndex(nativeThs, anchor.key, anchor.label);
    if (directIdx >= 0) {
      if (isOperationCol(anchor.key, anchor.label)) return clampIdx(directIdx);
      return clampIdx(anchor.side === 'before' ? directIdx : directIdx + 1);
    }

    const orderList = observedFieldOrder.length
      ? observedFieldOrder
      : NATIVE_COL_ORDER.map(c => ({ key: c.key, label: c.labels[0] }));
    const anchorLabels = candidateLabelsForKey(anchor.key, anchor.label);
    const anchorDef = findColDefByKey(anchor.key);
    const anchorPos = orderList.findIndex(c =>
      c.key === anchor.key
      || anchorDef?.aliases?.includes(c.key)
      || anchorLabels.includes(normalizeColText(c.label))
    );

    if (anchorPos >= 0) {
      const firstStep = anchor.side === 'after' ? -1 : 1;
      for (const step of [firstStep, -firstStep]) {
        for (let i = anchorPos + step; i >= 0 && i < orderList.length; i += step) {
          const item = orderList[i];
          if (isOperationCol(item.key, item.label)) continue;
          const visIdx = findNativeThIndex(nativeThs, item.key, item.label);
          if (visIdx >= 0) {
            const after = step < 0;
            return clampIdx(after ? visIdx + 1 : visIdx);
          }
        }
      }
    }

    return maxIdx;
  }

  function stripFixClasses(className) {
    return String(className || '').replace(/\bant-table-cell-fix-\S+/g, '').replace(/\s+/g, ' ').trim();
  }

  function syncTableWidth(tableEl, show) {
    if (!tableEl || !tableEl.style) return;
    const rawW = String(tableEl.style.width || '').trim();
    if (!/^\d+(?:\.\d+)?px$/i.test(rawW)) return;
    const w = parseFloat(rawW);
    const lastW = tableEl.dataset?.qsbBotLastWidth ? parseFloat(tableEl.dataset.qsbBotLastWidth) : NaN;

    if (show) {
      if (lastW !== w) {
        const next = w + BOT_COL_WIDTH;
        tableEl.style.width = `${next}px`;
        if (tableEl.dataset) tableEl.dataset.qsbBotLastWidth = String(next);
      }
    } else {
      if (Number.isFinite(lastW) && Math.abs(w - lastW) < 1 && w > BOT_COL_WIDTH) {
        tableEl.style.width = `${w - BOT_COL_WIDTH}px`;
      }
      if (tableEl.dataset) delete tableEl.dataset.qsbBotLastWidth;
    }
  }

  function ensureBotSlotAt(container, targetIdx, createNode) {
    if (!container) return { node: null, changed: false };
    const existingAtTarget = container.children?.[targetIdx];
    if (isBotColNode(existingAtTarget)) {
      return { node: existingAtTarget, changed: false };
    }
    Array.from(container.children || []).filter(isBotColNode).forEach(el => el.remove());
    const node = createNode();
    const ref = container.children?.[targetIdx] || null;
    if (container.insertBefore) {
      container.insertBefore(node, ref);
    } else {
      container.appendChild(node);
    }
    return { node, changed: true };
  }

  function removeBotColumn(mainTable) {
    if (!mainTable) return false;
    const nodes = mainTable.querySelectorAll('[data-qsb-bot-col]');
    const tableEl = mainTable.querySelector('table');
    const hasWidthTag = Boolean(tableEl?.dataset?.qsbBotLastWidth);
    if (!nodes.length && !hasWidthTag) return false;

    isSelfModifyingDOM = true;
    try {
      nodes.forEach(el => el.remove());
      syncTableWidth(tableEl, false);
    } finally {
      setTimeout(() => { isSelfModifyingDOM = false; }, 0);
    }
    _storeColIdx = -1;
    _statusColCache = { table: null, idx: -1 };
    return true;
  }

  function syncBotColumn() {
    if (!isTaskExecuteActive()) return;
    const mainTable = getMainTable();
    if (!mainTable) return;

    if (!botColConfig.visible || !isPlanViewTable(mainTable)) {
      pauseBotFallbackWorker();
      if (removeBotColumn(mainTable)) {
        findStoreColumnIndex();
        if (filterInput?.value) applyFilter(filterInput.value);
        attachTooltipListeners(true);
      }
      return;
    }

    const nativeThs = getNativeHeaderCells(mainTable);
    const targetIdx = resolveBotInsertIndex(nativeThs);
    const planNameColIdx = findNativeThIndex(nativeThs, 'planName', '计划名称');
    const sampleTh = nativeThs.find(th => !isOperationCol('', th.textContent)) || nativeThs[0];
    const baseCellClass = stripFixClasses(sampleTh?.className) || 'ant-table-cell';

    let structChanged = false;
    const missingRows = [];
    isSelfModifyingDOM = true;
    try {
      const colgroup = mainTable.querySelector('colgroup');
      if (colgroup) {
        ensureBotSlotAt(colgroup, targetIdx, () => {
          const col = document.createElement('col');
          col.setAttribute('data-qsb-bot-col', '1');
          col.style.width = `${BOT_COL_WIDTH}px`;
          col.style.minWidth = `${BOT_COL_WIDTH}px`;
          return col;
        });
      }

      const theadTr = mainTable.querySelector('.ant-table-thead tr') || mainTable.querySelector('thead tr');
      if (theadTr) {
        const res = ensureBotSlotAt(theadTr, targetIdx, () => {
          const th = document.createElement('th');
          th.className = `${baseCellClass} qsb-bot-th`;
          th.setAttribute('data-qsb-bot-col', '1');
          th.textContent = BOT_COL_LABEL;
          th.title = '当前绑定机器人';
          return th;
        });
        if (res.changed) structChanged = true;
      }

      const measureRow = mainTable.querySelector('.ant-table-measure-row');
      if (measureRow) {
        ensureBotSlotAt(measureRow, targetIdx, () => {
          const td = document.createElement('td');
          td.setAttribute('data-qsb-bot-col', '1');
          td.style.padding = '0';
          td.style.border = '0';
          td.style.height = '0';
          return td;
        });
      }

      const rows = mainTable.querySelectorAll('.ant-table-tbody tr.ant-table-row');
      rows.forEach(row => {
        const { node: cell, changed } = ensureBotSlotAt(row, targetIdx, () => {
          const td = document.createElement('td');
          td.className = `${baseCellClass} qsb-bot-cell`;
          td.setAttribute('data-qsb-bot-col', '1');
          return td;
        });
        if (changed) structChanged = true;
        if (!cell) return;
        const meta = extractRowRecordMeta(row, planNameColIdx);
        const botName = resolveRowBotName(row, meta);
        if (cell.textContent !== botName) cell.textContent = botName;
        const nextTitle = botName === '-' ? '' : botName;
        if (cell.title !== nextTitle) cell.title = nextTitle;
        if (botMapLoaded && !hasBotMapping(meta.planId, meta.jobUuid) && meta.jobName) {
          missingRows.push(meta);
        }
      });

      syncTableWidth(mainTable.querySelector('table'), true);
    } finally {
      setTimeout(() => { isSelfModifyingDOM = false; }, 0);
    }

    if (missingRows.length > 0) {
      enqueueMissingBotSearches(missingRows);
    }

    if (structChanged) {
      _storeColIdx = -1;
      _statusColCache = { table: null, idx: -1 };
      findStoreColumnIndex();
      if (filterInput?.value) applyFilter(filterInput.value);
      attachTooltipListeners(true);
    }
  }

  // ── 自定义字段弹窗融合与指针拖拽 ─────────────────────────────
  // 线上 Antd Popover 中「恢复默认」（a.reset___EXt5g）位于 .header___UWFdL，
  // 与可拖拽列表 [data-rbd-droppable-id="task-execute-field-setting"] 互为兄弟节点；
  // 因此 findFieldSettingPanel() 向上取 .ant-popover-inner-content / .ant-popover 覆盖面板与「恢复默认」，
  // findFieldSettingList() 则返回字段列表容器本身。
  function findFieldSettingList(root = document) {
    if (!root) return null;
    if (root.matches?.(FIELD_DROPPABLE_SELECTOR)) return root;
    return root.querySelector?.(FIELD_DROPPABLE_SELECTOR) || null;
  }

  function findFieldSettingPanel() {
    const droppable = document.querySelector(FIELD_DROPPABLE_SELECTOR);
    if (droppable) {
      const popoverContent = droppable.closest?.('.ant-popover-inner-content, .ant-popover, .task-execute-field-setting');
      if (popoverContent) return popoverContent;
      const parent = droppable.parentElement;
      if (parent && parent !== document.body && parent !== document.documentElement) {
        return parent;
      }
      return droppable;
    }
    return document.querySelector(FIELD_PANEL_FALLBACK_SELECTOR);
  }

  function collectNativeFieldItems(panel) {
    const listEl = findFieldSettingList(panel) || panel;
    const items = Array.from(listEl.querySelectorAll('[data-rbd-draggable-id]'));
    observedFieldOrder = [];
    for (const el of items) {
      const key = String(el.getAttribute('data-rbd-draggable-id') || '').trim();
      const label = normalizeColText(el.textContent);
      if (!key) continue;
      if (label) observedFieldMeta.set(key, label);
      observedFieldOrder.push({ key, label });
    }
    return items;
  }

  function resolvePanelAnchorTarget(nativeItems) {
    const opIdx = nativeItems.findIndex(el =>
      isOperationCol(el.getAttribute('data-rbd-draggable-id'), el.textContent));
    const maxNonOpIdx = opIdx >= 0 ? opIdx : nativeItems.length;
    const { anchor } = botColConfig;

    const findByItem = item => {
      const key = String(item.getAttribute('data-rbd-draggable-id') || '').trim();
      const label = normalizeColText(item.textContent);
      const candidates = candidateLabelsForKey(anchor.key, anchor.label);
      return key === anchor.key || (label && candidates.includes(label));
    };

    const directIdx = nativeItems.findIndex(findByItem);
    if (directIdx >= 0) {
      const el = nativeItems[directIdx];
      if (isOperationCol(el.getAttribute('data-rbd-draggable-id'), el.textContent)) {
        return { refEl: el, side: 'before' };
      }
      return { refEl: el, side: anchor.side };
    }

    if (opIdx >= 0) return { refEl: nativeItems[opIdx], side: 'before' };
    if (maxNonOpIdx > 0) return { refEl: nativeItems[maxNonOpIdx - 1], side: 'after' };
    return null;
  }

  function insertRelative(parent, node, refEl, side) {
    if (!parent || !node || !refEl) return;
    const children = Array.from(parent.children || []);
    const refIdx = children.indexOf(refEl);
    if (refIdx < 0) {
      parent.appendChild(node);
      return;
    }
    const nextRef = side === 'before' ? refEl : (children[refIdx + 1] || null);
    if (parent.insertBefore) {
      parent.insertBefore(node, nextRef);
    } else if (refEl.insertAdjacentElement) {
      refEl.insertAdjacentElement(side === 'before' ? 'beforebegin' : 'afterend', node);
    }
  }

  function updateFieldCheckboxVisual(item, checked) {
    const input = item.querySelector('input[type="checkbox"]');
    const box = item.querySelector('.ant-checkbox');
    const label = item.querySelector('.ant-checkbox-wrapper');
    if (input) input.checked = Boolean(checked);
    if (box) box.classList[checked ? 'add' : 'remove']('ant-checkbox-checked');
    if (label) label.classList[checked ? 'add' : 'remove']('ant-checkbox-wrapper-checked');
  }

  function removeDropIndicator() {
    if (botDropIndicator) {
      botDropIndicator.remove();
      botDropIndicator = null;
    }
  }

  function updateDropIndicator(refEl, side) {
    if (!refEl || typeof refEl.getBoundingClientRect !== 'function') return;
    const rect = refEl.getBoundingClientRect();
    if (!botDropIndicator) {
      botDropIndicator = document.createElement('div');
      botDropIndicator.className = 'qsb-drop-indicator';
      document.body.appendChild(botDropIndicator);
    }
    const y = side === 'before' ? rect.top : rect.bottom;
    botDropIndicator.style.left = `${rect.left}px`;
    botDropIndicator.style.width = `${rect.width}px`;
    botDropIndicator.style.top = `${Math.round(y - 1)}px`;
  }

  function computeDropTarget(listEl, clientY) {
    const nativeItems = Array.from(listEl.querySelectorAll('[data-rbd-draggable-id]'));
    if (!nativeItems.length) return null;

    const opIdx = nativeItems.findIndex(el =>
      isOperationCol(el.getAttribute('data-rbd-draggable-id'), el.textContent));

    let chosen = null;
    for (let i = 0; i < nativeItems.length; i++) {
      const el = nativeItems[i];
      if (typeof el.getBoundingClientRect !== 'function') continue;
      const rect = el.getBoundingClientRect();
      const midY = rect.top + rect.height / 2;
      if (clientY < midY) {
        chosen = { refEl: el, side: 'before', idx: i };
        break;
      }
    }

    if (!chosen) {
      const lastIdx = nativeItems.length - 1;
      chosen = { refEl: nativeItems[lastIdx], side: 'after', idx: lastIdx };
    }

    // 不可越过固定在最末的「操作」列
    if (opIdx >= 0 && (chosen.idx > opIdx || (chosen.idx === opIdx && chosen.side === 'after'))) {
      chosen = { refEl: nativeItems[opIdx], side: 'before', idx: opIdx };
    }

    const key = String(chosen.refEl.getAttribute('data-rbd-draggable-id') || '').trim();
    const label = normalizeColText(chosen.refEl.textContent);
    return { refEl: chosen.refEl, side: chosen.side, key, label };
  }

  function cleanupBotDrag() {
    if (!botDragState) return;
    document.removeEventListener('pointermove', onBotFieldPointerMove, true);
    document.removeEventListener('pointerup', onBotFieldPointerUp, true);
    document.removeEventListener('pointercancel', onBotFieldPointerUp, true);
    botDragState.itemEl?.classList?.remove('qsb-dragging');
    botDragState = null;
    removeDropIndicator();
  }

  function onBotFieldPointerMove(e) {
    if (!botDragState || !isTaskExecuteActive()) {
      cleanupBotDrag();
      return;
    }
    const target = computeDropTarget(botDragState.listEl, e.clientY);
    if (!target) return;
    botDragState.dropTarget = target;
    updateDropIndicator(target.refEl, target.side);
  }

  function onBotFieldPointerUp(e) {
    if (!botDragState) return;
    const state = botDragState;
    let drop = state.dropTarget;
    if (e.type === 'pointerup' && typeof e.clientY === 'number') {
      drop = computeDropTarget(state.listEl, e.clientY) || drop;
    }
    cleanupBotDrag();

    if (e.type !== 'pointerup' || !drop || !drop.key) return;
    botColConfig.anchor = { key: drop.key, side: drop.side, label: drop.label };
    saveBotColConfig(botColConfig);

    isSelfModifyingDOM = true;
    try {
      insertRelative(state.listEl, state.itemEl, drop.refEl, drop.side);
    } finally {
      setTimeout(() => { isSelfModifyingDOM = false; }, 0);
    }
    syncBotColumn();
  }

  function startBotFieldDrag(e, itemEl, listEl) {
    if (!isTaskExecuteActive()) return;
    if (e.button != null && e.button !== 0) return;
    e.preventDefault?.();
    e.stopPropagation?.();
    cleanupBotDrag();

    botDragState = { itemEl, listEl, dropTarget: null };
    itemEl.classList.add('qsb-dragging');
    try { e.currentTarget?.setPointerCapture?.(e.pointerId); } catch (_) { }
    document.addEventListener('pointermove', onBotFieldPointerMove, true);
    document.addEventListener('pointerup', onBotFieldPointerUp, true);
    document.addEventListener('pointercancel', onBotFieldPointerUp, true);
  }

  function createBotFieldItem() {
    const item = document.createElement('div');
    item.className = 'qsb-field-item';
    item.setAttribute('data-qsb-bot-field', '1');

    const label = document.createElement('label');
    label.className = 'ant-checkbox-wrapper qsb-field-checkbox-label';

    const checkboxWrap = document.createElement('span');
    checkboxWrap.className = 'ant-checkbox';

    const input = document.createElement('input');
    input.type = 'checkbox';
    input.className = 'ant-checkbox-input';

    const inner = document.createElement('span');
    inner.className = 'ant-checkbox-inner';

    checkboxWrap.appendChild(input);
    checkboxWrap.appendChild(inner);
    label.appendChild(checkboxWrap);

    const textSpan = document.createElement('span');
    textSpan.className = 'qsb-field-label';
    textSpan.title = BOT_COL_LABEL;
    textSpan.textContent = BOT_COL_LABEL;

    const handle = document.createElement('span');
    handle.className = 'anticon anticon-holder qsb-field-handle';
    handle.title = '拖动调整列顺序';
    handle.innerHTML = '<svg viewBox="64 64 896 896" width="1em" height="1em" fill="currentColor" aria-hidden="true">'
      + '<path d="M300 276.5a56 56 0 1056-97 56 56 0 00-56 97zm0 284a56 56 0 1056-97 56 56 0 00-56 97z'
      + 'M640 228a56 56 0 10112 0 56 56 0 00-112 0zm0 284a56 56 0 10112 0 56 56 0 00-112 0z'
      + 'M300 844.5a56 56 0 1056-97 56 56 0 00-56 97zM640 796a56 56 0 10112 0 56 56 0 00-112 0z"></path></svg>';

    item.appendChild(label);
    item.appendChild(textSpan);
    item.appendChild(handle);

    const onToggleChange = () => {
      if (!isTaskExecuteActive()) return;
      botColConfig.visible = Boolean(input.checked);
      saveBotColConfig(botColConfig);
      updateFieldCheckboxVisual(item, botColConfig.visible);
      if (botColConfig.visible) ensureBotMapLoaded();
      syncBotColumn();
    };

    input.addEventListener('change', onToggleChange);
    textSpan.addEventListener('click', () => {
      if (!isTaskExecuteActive()) return;
      if (typeof input.click === 'function') {
        input.click();
      } else {
        input.checked = !input.checked;
        onToggleChange();
      }
    });

    handle.addEventListener('pointerdown', e => {
      const listEl = item.parentElement;
      if (listEl) startBotFieldDrag(e, item, listEl);
    });

    updateFieldCheckboxVisual(item, botColConfig.visible);
    return item;
  }

  function syncFieldSettingPanel() {
    if (!isTaskExecuteActive()) return;
    const panel = findFieldSettingPanel();
    if (!panel) return;

    if (!panel.dataset?.qsbResetHooked) {
      if (panel.dataset) panel.dataset.qsbResetHooked = '1';
      panel.addEventListener('click', e => {
        if (!isTaskExecuteActive()) return;
        const btn = e.target?.closest?.('button, a, [role="button"], span');
        if (!btn) return;
        if (normalizeColText(btn.textContent).replace(/\s+/g, '') !== '恢复默认') return;
        resetBotColConfig();
        syncBotColumn();
        setTimeout(() => {
          if (!isTaskExecuteActive()) return;
          syncFieldSettingPanel();
          syncBotColumn();
        }, 0);
      });
    }

    const nativeItems = collectNativeFieldItems(panel);
    if (!nativeItems.length) return;
    const listEl = findFieldSettingList(panel) || nativeItems[0].parentElement;
    if (!listEl) return;

    const target = resolvePanelAnchorTarget(nativeItems);
    if (!target) return;

    let item = listEl.querySelector('.qsb-field-item[data-qsb-bot-field]');
    const children = Array.from(listEl.children || []);
    const curIdx = item ? children.indexOf(item) : -1;
    const refIdx = children.indexOf(target.refEl);
    const inRightSlot = item && curIdx >= 0 && (target.side === 'before' ? curIdx === refIdx - 1 : curIdx === refIdx + 1);

    isSelfModifyingDOM = true;
    try {
      if (!item) item = createBotFieldItem();
      if (!inRightSlot) {
        insertRelative(listEl, item, target.refEl, target.side);
      }
      updateFieldCheckboxVisual(item, botColConfig.visible);
    } finally {
      setTimeout(() => { isSelfModifyingDOM = false; }, 0);
    }
  }

  function removeFieldSettingInjected() {
    document.querySelectorAll('.qsb-field-item[data-qsb-bot-field]').forEach(el => el.remove());
  }

  function ensureFieldSettingObserver() {
    if (fieldSettingObserver) return;
    const containsFieldSetting = el => {
      if (!el || el.nodeType !== 1) return false;
      if (el.matches?.(`${FIELD_DROPPABLE_SELECTOR}, ${FIELD_PANEL_FALLBACK_SELECTOR}`)) return true;
      return Boolean(el.querySelector?.(`${FIELD_DROPPABLE_SELECTOR}, ${FIELD_PANEL_FALLBACK_SELECTOR}`));
    };
    const isFieldSettingMutation = m => {
      // Antd Popover 通过切换 ant-popover-hidden 类控制显隐，监听 class 变化确保再次打开时重同步
      if (m.type === 'attributes') {
        return m.attributeName === 'class' && containsFieldSetting(m.target);
      }
      const target = m.target;
      if (target?.closest?.(`${FIELD_DROPPABLE_SELECTOR}, ${FIELD_PANEL_FALLBACK_SELECTOR}`)) return true;
      const popContent = target?.closest?.('.ant-popover-inner-content');
      if (popContent && containsFieldSetting(popContent)) return true;
      for (const n of m.addedNodes || []) {
        if (n.nodeType === 1 && (containsFieldSetting(n) || n.hasAttribute?.('data-rbd-draggable-id'))) {
          return true;
        }
      }
      for (const n of m.removedNodes || []) {
        if (n.nodeType === 1 && (containsFieldSetting(n) || n.hasAttribute?.('data-rbd-draggable-id') || n.hasAttribute?.('data-qsb-bot-field'))) {
          return true;
        }
      }
      return false;
    };
    fieldSettingObserver = new MutationObserver(mutations => {
      if (!isTaskExecuteActive() || isSelfModifyingDOM) return;
      if (!mutations.some(isFieldSettingMutation)) return;
      clearTimeout(fieldSettingSyncTimer);
      fieldSettingSyncTimer = setTimeout(() => {
        fieldSettingSyncTimer = null;
        if (!isTaskExecuteActive()) return;
        syncFieldSettingPanel();
        syncBotColumn();
      }, 0);
    });
    fieldSettingObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class']
    });
  }

  function disconnectFieldSettingObserver() {
    if (fieldSettingObserver) {
      fieldSettingObserver.disconnect();
      fieldSettingObserver = null;
    }
    clearTimeout(fieldSettingSyncTimer);
    fieldSettingSyncTimer = null;
  }

  // ═══════════════════════════════════════════════════════════════
  // 功能 4：一键提工单（Shadow DOM 分步向导）+ 运维系统登录态桥接与工单号直达
  // ═══════════════════════════════════════════════════════════════
  const OPS_HOST = 'dep-cloud-fe-ops.ii-ai.tech';
  const OPS_ORIGIN = `https://${OPS_HOST}`;
  const OPS_API_BASE = `${OPS_ORIGIN}/ops-api`;
  const OPS_SESSION_KEY = 'qsb_ops_session_v1';
  const CREATED_TICKETS_KEY = 'qsb_created_tickets_v1';
  const LAST_ASSIGNEE_KEY = 'qsb_ticket_last_assignee_v1';   // 向导记住上次选择的负责人

  const L2_DOMESTIC_ASSIGNEE = { userId: '2094977308468211714', label: 'L2工单组（国内）' };

  const FALLBACK_TICKET_META = {
    issueTypes: [
      { value: 'DATA_EXECUTION_EXCEPTION', label: '取数执行异常' },
      { value: 'DATA_STORAGE_EXCEPTION', label: '数据入库异常' },
      { value: 'DATA_VALIDATION_EXCEPTION', label: '数据校验异常' },
      { value: 'CONNECTOR_EXCEPTION', label: '连接器异常' },
      { value: 'TASK_EXECUTION_TIMEOUT', label: '任务执行超时' },
      { value: 'STORE_ACCOUNT_EXCEPTION', label: '店铺账号异常' },
      { value: 'PLATFORM_EXCEPTION', label: '平台异常' },
      { value: 'ENVIRONMENT_EXCEPTION', label: '环境异常' },
      { value: 'CONNECTOR_DEVELOPMENT', label: '连接器开发' },
      { value: 'OTHER', label: '其他' }
    ],
    priorities: [
      { value: 'LOW', label: '低' },
      { value: 'MEDIUM', label: '中' },
      { value: 'HIGH', label: '高' },
      { value: 'URGENT', label: '紧急' }
    ]
  };

  function isOpsHost() {
    return location.hostname === OPS_HOST;
  }

  function gmGet(key, fallback) {
    try {
      if (typeof GM_getValue === 'function') return GM_getValue(key, fallback);
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch (_) {
      return fallback;
    }
  }

  function gmSet(key, value) {
    try {
      if (typeof GM_setValue === 'function') return GM_setValue(key, value);
      localStorage.setItem(key, JSON.stringify(value));
    } catch (_) { }
  }

  function gmDel(key) {
    try {
      if (typeof GM_deleteValue === 'function') return GM_deleteValue(key);
      localStorage.removeItem(key);
    } catch (_) { }
  }

  function needLoginError(message) {
    const e = new Error(message || '请先登录工单系统');
    e.code = 'NEED_LOGIN';
    return e;
  }

  function opsUnreachableError(detail) {
    const reason = detail ? `（${detail}）` : '';
    const e = new Error(
      `无法连接运维系统（${OPS_HOST}）${reason}：并非脚本代码问题。若在外网请连接公司内网 VPN；若已在内网且开着全局代理/外部 VPN，请将 ${OPS_HOST} 加入直连绕过规则后重试。`
    );
    e.code = 'OPS_UNREACHABLE';
    e.detail = detail || '';
    return e;
  }

  function isOpsUnreachableError(err) {
    return Boolean(err && err.code === 'OPS_UNREACHABLE');
  }

  function clearOpsSession() {
    gmDel(OPS_SESSION_KEY);
  }

  function tkClean(v) {
    return String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  }

  function ticketDetailUrl(workOrderId) {
    if (!workOrderId) return `${OPS_ORIGIN}/tickets`;
    return `${OPS_ORIGIN}/tickets?workOrderId=${encodeURIComponent(String(workOrderId))}&from=message`;
  }

  function parseOrderNoDate(orderNo) {
    const m = String(orderNo || '').trim().match(/^WO(\d{4})(\d{2})(\d{2})/i);
    if (!m) return '';
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return '';
    return `${m[1]}-${m[2]}-${m[3]}`;
  }

  function recentDaysRange(days = 29) {
    const end = new Date();
    const start = new Date(end.getTime() - days * 86400000);
    const fmt = d => {
      const bj = new Date(d.getTime() + (d.getTimezoneOffset() + 480) * 60000);
      return bj.toISOString().slice(0, 10);
    };
    return { createStartDate: fmt(start), createEndDate: fmt(end) };
  }

  // ── 运维系统页：登录态静默同步 + 工单号直达 ────────────────────
  let opsSyncTimer = null;
  let opsToolbarObserver = null;

  function readOpsLocalSession() {
    try {
      const token = localStorage.getItem('ops_token') || '';
      const userId = localStorage.getItem('ops_userId') || '';
      if (!token || !userId) return null;
      return {
        token: String(token),
        userId: String(userId),
        account: tkClean(localStorage.getItem('ops_account') || ''),
        name: tkClean(localStorage.getItem('ops_name') || localStorage.getItem('ops_account') || ''),
        syncedAt: Date.now()
      };
    } catch (_) {
      return null;
    }
  }

  function syncOpsSessionOnce() {
    const session = readOpsLocalSession();
    if (!session) return false;
    gmSet(OPS_SESSION_KEY, session);
    return true;
  }

  async function findWorkOrderIdByOrderNo(orderNo, fetchFn) {
    const target = String(orderNo || '').trim().toUpperCase();
    if (!target) return '';
    const token = localStorage.getItem('ops_token') || '';
    const req = fetchFn || ((path, body) =>
      fetch(`${OPS_API_BASE}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        },
        body: JSON.stringify(body)
      }).then(r => r.json())
    );

    const searchRange = async (createStartDate, createEndDate, maxPages) => {
      for (let pageNo = 1; pageNo <= maxPages; pageNo++) {
        const res = await req('/1.0.0/work-order/page', {
          pageNo,
          pageSize: 100,
          createStartDate,
          createEndDate,
          sortField: 'createTime',
          sortOrder: 'descend'
        });
        const records = res?.bizData?.records;
        if (!Array.isArray(records) || !records.length) break;
        const hit = records.find(r => String(r?.orderNo || '').trim().toUpperCase() === target);
        if (hit && hit.id) return String(hit.id);
        const total = Number(res?.bizData?.total || 0);
        if (pageNo * 100 >= total || records.length < 100) break;
      }
      return '';
    };

    const date = parseOrderNoDate(target);
    if (date) {
      const id = await searchRange(date, date, 20);
      if (id) return id;
    }
    const range = recentDaysRange(29);
    return searchRange(range.createStartDate, range.createEndDate, 10);
  }

  function injectOpsJumpStyles() {
    if (document.getElementById('qsb-ops-style')) return;
    const style = document.createElement('style');
    style.id = 'qsb-ops-style';
    style.textContent = `
      .qsb-ops-jump {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        margin-left: 8px;
      }
      .qsb-ops-jump--float {
        position: fixed;
        right: 20px;
        bottom: 20px;
        z-index: 9999;
        margin-left: 0;
        padding: 8px 10px;
        border: 1px solid #d9d9d9;
        border-radius: 8px;
        background: rgba(255, 255, 255, 0.96);
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.14);
      }
      .qsb-ops-jump-input {
        width: 210px;
        height: 32px;
        padding: 4px 10px;
        border: 1px solid #d9d9d9;
        border-radius: 6px;
        font-size: 13px;
        outline: none;
        background: #fff;
        color: #262626;
      }
      .qsb-ops-jump-input:focus {
        border-color: #1677ff;
        box-shadow: 0 0 0 2px rgba(22, 119, 255, 0.14);
      }
      .qsb-ops-jump-btn {
        height: 32px;
        padding: 0 12px;
        border: 1px solid #1677ff;
        border-radius: 6px;
        background: #fff;
        color: #1677ff;
        font-size: 13px;
        cursor: pointer;
        white-space: nowrap;
      }
      .qsb-ops-jump-btn:hover:not([disabled]) { background: #e6f4ff; }
      .qsb-ops-jump-btn[disabled] { opacity: 0.6; cursor: wait; }
      .qsb-ops-jump-msg { font-size: 12px; color: #cf1322; white-space: nowrap; }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function buildOpsJumpControl(isFloat) {
    const wrap = document.createElement('span');
    wrap.className = isFloat ? 'qsb-ops-jump qsb-ops-jump--float' : 'qsb-ops-jump';
    wrap.innerHTML = `
      <input class="qsb-ops-jump-input" type="text" placeholder="工单号直达 (WO... 或 ID)" />
      <button class="qsb-ops-jump-btn" type="button">直达</button>
      <span class="qsb-ops-jump-msg"></span>
    `;
    const input = wrap.querySelector('.qsb-ops-jump-input');
    const btn = wrap.querySelector('.qsb-ops-jump-btn');
    const msg = wrap.querySelector('.qsb-ops-jump-msg');

    const doJump = async () => {
      const val = String(input.value || '').replace(/\s+/g, '');
      if (!val) {
        msg.textContent = '请输入工单号';
        return;
      }
      msg.textContent = '';
      if (/^\d{15,22}$/.test(val)) {
        location.href = ticketDetailUrl(val);
        return;
      }
      btn.disabled = true;
      btn.textContent = '查找中';
      try {
        const id = await findWorkOrderIdByOrderNo(val);
        if (!id) {
          msg.textContent = '未找到该工单';
          return;
        }
        location.href = ticketDetailUrl(id);
      } catch (e) {
        msg.textContent = e?.message || '查询失败';
      } finally {
        btn.disabled = false;
        btn.textContent = '直达';
      }
    };

    btn.addEventListener('click', doJump);
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        doJump();
      } else if (msg.textContent) {
        msg.textContent = '';
      }
    });
    return wrap;
  }

  function mountOpsJumpBar() {
    const onTickets = /^\/tickets(?:\/|$)/.test(location.pathname);
    if (onTickets) {
      document.querySelectorAll('.qsb-ops-jump--float').forEach(el => el.remove());
      const tail = document.querySelector('.ticket-query-tail');
      if (!tail || tail.querySelector('.qsb-ops-jump')) return;
      const wrap = buildOpsJumpControl(false);
      const createBtn = tail.querySelector('.ticket-create-button');
      if (createBtn) tail.insertBefore(wrap, createBtn);
      else tail.appendChild(wrap);
      return;
    }
    if (!document.body || document.querySelector('.qsb-ops-jump--float')) return;
    document.body.appendChild(buildOpsJumpControl(true));
  }

  function startOpsHost() {
    const syncMode = new URLSearchParams(location.search || '').has('qsb_sync');
    const trySync = () => {
      if (!syncOpsSessionOnce()) return false;
      if (syncMode) {
        setTimeout(() => { try { window.close(); } catch (_) { } }, 500);
      }
      return true;
    };

    trySync();
    let attempts = 0;
    opsSyncTimer = setInterval(() => {
      attempts++;
      if (trySync() || attempts > 120) {
        clearInterval(opsSyncTimer);
        opsSyncTimer = null;
      }
    }, 1000);

    window.addEventListener('storage', syncOpsSessionOnce);
    window.addEventListener('focus', syncOpsSessionOnce);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') syncOpsSessionOnce();
    });

    if (syncMode) return;
    if (!isModuleEnabled('opsJump')) return;
    injectOpsJumpStyles();
    mountOpsJumpBar();
    opsToolbarObserver = new MutationObserver(() => mountOpsJumpBar());
    if (document.body) {
      opsToolbarObserver.observe(document.body, { childList: true, subtree: true });
    }
  }

  // ── 门户任务运行记录页：一键提工单完整实现 ──────────────────────
  const MAX_TICKET_ATTACHMENTS = 3;
  const createdTicketMap = new Map();
  let createdTicketsLoaded = false;
  let ticketRowBusy = false;
  let ticketSyncOpeningAt = 0;
  let resultModalBound = false;
  let resultModalTimers = [];

  function loadCreatedTicketMap() {
    if (createdTicketsLoaded) return;
    createdTicketsLoaded = true;
    const ingest = obj => {
      if (!obj || typeof obj !== 'object') return;
      Object.entries(obj).forEach(([k, v]) => {
        if (v && (v.orderNo || v.id)) createdTicketMap.set(k, v);
      });
    };
    try { ingest(gmGet(CREATED_TICKETS_KEY, null)); } catch (_) { }
    try {
      const raw = sessionStorage.getItem(CREATED_TICKETS_KEY);
      if (raw) ingest(JSON.parse(raw));
    } catch (_) { }
  }

  function saveCreatedTicket(key, info) {
    if (!key || !info) return;
    loadCreatedTicketMap();
    createdTicketMap.set(key, { ...info, at: Date.now() });
    // 控制持久体积：仅保留最近 200 条
    if (createdTicketMap.size > 200) {
      const sorted = Array.from(createdTicketMap.entries()).sort((a, b) => (a[1]?.at || 0) - (b[1]?.at || 0));
      for (let i = 0; i < sorted.length - 200; i++) createdTicketMap.delete(sorted[i][0]);
    }
    const obj = {};
    createdTicketMap.forEach((v, k) => { obj[k] = v; });
    gmSet(CREATED_TICKETS_KEY, obj);
    try { sessionStorage.setItem(CREATED_TICKETS_KEY, JSON.stringify(obj)); } catch (_) { }
  }

  function getPortalTenantId() {
    try { return new URLSearchParams(location.search || '').get('tenantId') || ''; }
    catch (_) { return ''; }
  }

  function getPortalTenantName() {
    const t = tkClean(document.title);
    if (t && t !== '智能门户' && t !== '电商门户' && t !== '取数宝运维系统') return t;
    return '';
  }

  function stripOpsPrefix(name) {
    return tkClean(name)
      .replace(/\s*认证.*$/, '')
      .replace(/^运维[\s_\-·]*/i, '')
      .trim();
  }

  function getPortalNickName() {
    const isVis = el => Boolean(el && (el.offsetParent !== null || el.getClientRects?.().length > 0));
    const selectors = ['.account-name___cklle', '[class*="account-name"]'];
    for (const sel of selectors) {
      const el = Array.from(document.querySelectorAll(sel)).find(isVis);
      if (el) {
        const name = stripOpsPrefix(el.getAttribute('title') || el.textContent || '');
        if (name) return name;
      }
    }
    const trigger = Array.from(document.querySelectorAll('.ant-dropdown-trigger'))
      .find(el => isVis(el) && el.querySelector('.ant-avatar') && tkClean(el.textContent));
    return trigger ? stripOpsPrefix(trigger.textContent) : '';
  }

  function classifyOpsHttpFailure(status, text) {
    if (status === 0) return opsUnreachableError('请求被拦截或连接中断');
    if (status === 407 || status >= 500) {
      return opsUnreachableError(`代理或运维网关返回 HTTP ${status}`);
    }
    if (status === 403 || /^\s*</.test(String(text || ''))) {
      return opsUnreachableError(`运维网关返回非接口页（HTTP ${status}）`);
    }
    return new Error(`工单系统返回非 JSON（HTTP ${status}）`);
  }

  function gmHttpPost(path, body, token, opts) {
    return new Promise((resolve, reject) => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        reject(opsUnreachableError('当前浏览器处于离线状态'));
        return;
      }
      const url = `${OPS_API_BASE}${path}`;
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers.Authorization = `Bearer ${token}`;
      const payload = JSON.stringify(body || {});
      const timeoutMs = (opts && opts.timeoutMs) || 15000;
      const parse = (status, text) => {
        if (status === 0) {
          reject(opsUnreachableError('请求被拦截或连接中断'));
          return;
        }
        try {
          resolve({ status, body: JSON.parse(text || '{}') });
        } catch (_) {
          reject(classifyOpsHttpFailure(status, text));
        }
      };

      if (typeof GM_xmlhttpRequest === 'function') {
        GM_xmlhttpRequest({
          method: 'POST',
          url,
          headers,
          data: payload,
          timeout: timeoutMs,
          onload: r => parse(r.status, r.responseText),
          onerror: r => reject(opsUnreachableError(r && r.status ? `网络错误 HTTP ${r.status}` : '网络不可达或连接被拒')),
          ontimeout: () => reject(opsUnreachableError('连接超时'))
        });
        return;
      }
      fetch(url, { method: 'POST', headers, body: payload })
        .then(async r => parse(r.status, await r.text()))
        .catch(() => reject(opsUnreachableError('网络不可达或跨域连接失败')));
    });
  }

  /* 轻探针：判断运维系统是否网络可达（避免无缓存登录态时在外网盲开死页签并误报“登录态失效”） */
  function probeOpsReachable(timeoutMs = 5000) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return Promise.reject(opsUnreachableError('当前浏览器处于离线状态'));
    }
    if (typeof GM_xmlhttpRequest !== 'function') {
      return Promise.resolve(true);
    }
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'POST',
        url: `${OPS_API_BASE}/1.0.0/work-order/meta`,
        headers: { 'Content-Type': 'application/json' },
        data: '{}',
        timeout: timeoutMs,
        onload: r => {
          if (r.status === 0 || r.status === 407 || r.status === 502 || r.status === 503 || r.status === 504) {
            reject(classifyOpsHttpFailure(r.status, r.responseText));
            return;
          }
          try {
            JSON.parse(r.responseText || '{}');
            resolve(true);
          } catch (_) {
            const err = classifyOpsHttpFailure(r.status, r.responseText);
            if (isOpsUnreachableError(err)) {
              reject(err);
              return;
            }
            resolve(true);
          }
        },
        onerror: r => reject(opsUnreachableError(r && r.status ? `网络错误 HTTP ${r.status}` : '网络不可达或连接被拒')),
        ontimeout: () => reject(opsUnreachableError('连接超时'))
      });
    });
  }

  function openOpsSyncTab() {
    if (Date.now() - ticketSyncOpeningAt < 10000) return false;
    ticketSyncOpeningAt = Date.now();
    try {
      if (typeof GM_openInTab === 'function') {
        GM_openInTab(`${OPS_ORIGIN}/tickets?qsb_sync=1`, { active: false, insert: false, setParent: true });
        return true;
      }
    } catch (_) { }
    return false;
  }

  async function ensureOpsSession(forceRefresh = false) {
    if (!forceRefresh) {
      const cached = gmGet(OPS_SESSION_KEY, null);
      /* 不做本地登录校验：只要桥接/登录写入过 token 就直接复用运维系统登录态，
         是否失效交给请求 401 后的强制重同步兜底，避免自造过期误杀有效会话 */
      if (cached && cached.token) return cached;
    } else {
      gmDel(OPS_SESSION_KEY);
    }
    /* 无缓存登录态前先快速探测运维域名连通性：未连公司内网时直接明确报错，不开死页签、不误判为未登录 */
    await probeOpsReachable(5000);
    const started = Date.now();
    const opened = openOpsSyncTab();
    const deadline = started + (opened ? 12000 : 1000);
    while (Date.now() < deadline) {
      const s = gmGet(OPS_SESSION_KEY, null);
      if (s && s.token && (!forceRefresh || Number(s.syncedAt || 0) >= started - 1000)) {
        return s;
      }
      await sleep(350);
    }
    /* 无登录步：自动同步失败即给出可行动的详细错误（登录步已移除，NEED_LOGIN 由向导展示并支持重试） */
    throw needLoginError(opened
      ? '自动同步登录态超时：已打开运维系统页签并等待一段时间仍未读取到登录态，请在新打开的运维系统页签中登录后回到本页点「重试」。'
      : '自动同步登录态失败：未能打开运维系统页签（可能刚尝试过），请确认运维系统页面已登录后点「重试」。');
  }

  async function opsPost(path, body, retried = false, opts = null) {
    const silent = Boolean(opts && opts.silent);
    const session = silent ? gmGet(OPS_SESSION_KEY, null) : await ensureOpsSession(false);
    if (!session || !session.token) throw needLoginError('尚未登录运维系统');
    const r = await gmHttpPost(path, body, session.token);
    const res = r.body || {};
    if (res.success === true) return res.bizData;
    const msg = res.msg || res.message || `工单接口失败（HTTP ${r.status}）`;
    const isAuthErr = r.status === 401 || /token|登录|授权|认证|过期|expire/i.test(String(msg));
    if (isAuthErr && !retried && !silent) {
      await ensureOpsSession(true);
      return opsPost(path, body, true, opts);
    }
    if (isAuthErr) throw needLoginError(msg);
    throw new Error(msg);
  }

  async function uploadOpsAttachment(file, retried = false) {
    const session = await ensureOpsSession(false);
    if (typeof GM_xmlhttpRequest !== 'function') {
      throw new Error('当前环境不支持跨域附件上传');
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw opsUnreachableError('当前浏览器处于离线状态');
    }
    const fd = new FormData();
    fd.append('file', file);
    fd.append('fileMd5', [file.name || 'file', file.size || 0, file.lastModified || 0].join('-'));

    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'POST',
        url: `${OPS_API_BASE}/1.0.0/work/file/upload`,
        headers: { Authorization: `Bearer ${session.token}` },
        data: fd,
        timeout: 120000,
        onload: async r => {
          if (r.status === 0) {
            reject(opsUnreachableError('请求被拦截或连接中断'));
            return;
          }
          let body = {};
          try { body = JSON.parse(r.responseText || '{}'); } catch (_) {
            const err = classifyOpsHttpFailure(r.status, r.responseText);
            reject(isOpsUnreachableError(err) ? err : new Error('附件上传响应解析失败'));
            return;
          }
          const isAuthErr = r.status === 401 || /token|登录|授权|认证|过期|expire/i.test(String(body.msg || ''));
          if (isAuthErr && !retried) {
            try {
              await ensureOpsSession(true);
              resolve(await uploadOpsAttachment(file, true));
            } catch (err) {
              reject(err);
            }
            return;
          }
          if (r.status < 200 || r.status >= 300 || body.success === false) {
            reject(new Error(body.msg || `附件上传失败（HTTP ${r.status}）`));
            return;
          }
          const fileId = body.bizData || body.data?.bizData || body.data?.fileId || body.fileId;
          if (!fileId) {
            reject(new Error('附件上传成功但未返回 fileId'));
            return;
          }
          resolve({
            fileId: String(fileId),
            fileName: file.name || '粘贴的附件',
            mimeType: file.type || 'application/octet-stream',
            fileSize: Number(file.size || 0)
          });
        },
        onerror: r => reject(opsUnreachableError(r && r.status ? `网络错误 HTTP ${r.status}` : '网络不可达或连接被拒')),
        ontimeout: () => reject(opsUnreachableError('附件上传连接超时'))
      });
    });
  }

  function humanFileSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1048576).toFixed(1)} MB`;
  }

  // ── 门户信封：工单历史数据层（提交时记录 + 打开面板时按 orderNo 同步状态）──
  const TICKET_HISTORY_KEY = 'qsb_ticket_history_v1';
  const TICKET_HISTORY_MAX = 200;
  /* 状态枚举与配色来自运维系统实机（work-order/meta 字典 + /tickets 前端 oa 映射，2026-11-28 核验），
     label 仅作本地未同步时的回退，同步后以接口 statusName 为准 */
  const TICKET_STATUS_META = {
    PENDING: { label: '待处理', color: '#1677ff' },
    PROCESSING: { label: '处理中', color: '#1677ff' },
    WAIT_EXTERNAL: { label: '待外部处理', color: '#fa8c16' },
    VERIFYING: { label: '人工验证中', color: '#13c2c2' },
    SYSTEM_VERIFYING: { label: '系统验证中', color: '#722ed1' },
    COMPLETED: { label: '已完成', color: '#8c8c8c' }
  };

  function loadTicketHistory() {
    const arr = gmGet(TICKET_HISTORY_KEY, null);
    return Array.isArray(arr) ? arr.filter(r => r && (r.orderNo || r.id)) : [];
  }

  function saveTicketHistory(list) {
    gmSet(TICKET_HISTORY_KEY, (Array.isArray(list) ? list : []).slice(0, TICKET_HISTORY_MAX));
  }

  function isTicketTerminal(rec) {
    return Boolean(rec && rec.status === 'COMPLETED');
  }

  function isTicketVerifying(rec) {
    return Boolean(rec && rec.status === 'VERIFYING');
  }

  function isTicketUnreadVerifying(rec) {
    return Boolean(isTicketVerifying(rec) && !rec.verifyingRead);
  }

  function markTicketVerifyingRead(rec) {
    if (!rec) return false;
    const targetOrderNo = String(rec.orderNo || '');
    const targetId = String(rec.id || '');
    if (!targetOrderNo && !targetId) return false;
    let changed = false;
    const next = loadTicketHistory().map(item => {
      if (!item) return item;
      const hit = (targetOrderNo && String(item.orderNo || '') === targetOrderNo)
        || (targetId && String(item.id || '') === targetId);
      if (!hit || !isTicketUnreadVerifying(item)) return item;
      changed = true;
      return { ...item, verifyingRead: true };
    });
    if (!changed) return false;
    saveTicketHistory(next);
    if (typeof updateTicketInboxBadge === 'function') updateTicketInboxBadge();
    return true;
  }

  function markAllTicketVerifyingRead() {
    let changed = false;
    const next = loadTicketHistory().map(item => {
      if (!isTicketUnreadVerifying(item)) return item;
      changed = true;
      return { ...item, verifyingRead: true };
    });
    if (!changed) return false;
    saveTicketHistory(next);
    if (typeof updateTicketInboxBadge === 'function') updateTicketInboxBadge();
    return true;
  }

  /* 提交成功后记录一条工单（按 orderNo 去重，新记录置顶） */
  function recordTicketHistory(info) {
    if (!info || (!info.orderNo && !info.id)) return;
    const orderNo = String(info.orderNo || '');
    const list = loadTicketHistory().filter(r => String(r.orderNo || '') !== orderNo);
    list.unshift({ ...info, orderNo, createdAt: Number(info.createdAt) || Date.now() });
    saveTicketHistory(list);
    if (typeof updateTicketInboxBadge === 'function') updateTicketInboxBadge();
  }

  /* 首次打开面板时用既有「已建工单」缓存播种历史（只有 id/orderNo/at，其余字段等同步回填） */
  function seedTicketHistoryFromCreated() {
    if (loadTicketHistory().length) return;
    loadCreatedTicketMap();
    if (!createdTicketMap.size) return;
    const seeded = [];
    createdTicketMap.forEach(v => {
      seeded.push({
        id: String(v.id || ''),
        orderNo: String(v.orderNo || v.id || ''),
        title: '', connectorName: '', description: '', tenantId: '',
        createdAt: Number(v.at) || 0,
        status: '', statusName: '', syncedAt: 0
      });
    });
    seeded.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    saveTicketHistory(seeded);
  }

  function buildHistoryRecordFromOps(ops, nowTs) {
    const status = String(ops.status || '');
    const handler = ops.handlerUserName || ops.handlerName || ops.assigneeName || '';
    const createdAt = ops.createTime ? (Date.parse(ops.createTime) || 0) : 0;
    const updatedAt = ops.updateTime ? (Date.parse(ops.updateTime) || 0) : 0;
    return {
      id: String(ops.id || ''),
      orderNo: String(ops.orderNo || ops.id || ''),
      title: String(ops.title || ''),
      connectorName: String(ops.connectorName || ''),
      description: String(ops.description || ''),
      tenantId: String(ops.tenantId || ''),
      tenantName: String(ops.tenantName || ''),
      handlerName: String(handler),
      createdAt,
      updatedAt,
      status,
      statusName: String(ops.statusName || TICKET_STATUS_META[status]?.label || ''),
      syncedAt: nowTs
    };
  }

  /* 与运维 work-order/page 记录合并：优先按 orderNo、其次按内部 id 匹配，
     更新状态/处理人/标题并回填播种记录缺失字段；当传入 currentUserId 时，
     同步补全同日/同步区间内由本人创建但尚未写入本地缓存的工单（如跨端/跨标签提单）。 */
  function mergeTicketStatuses(localList, opsRecords, opts) {
    const byOrderNo = new Map();
    const byId = new Map();
    const opsList = Array.isArray(opsRecords) ? opsRecords : [];
    opsList.forEach(r => {
      if (!r) return;
      if (r.orderNo) byOrderNo.set(String(r.orderNo), r);
      if (r.id) byId.set(String(r.id), r);
    });
    const nowTs = Date.now();
    const seenOrderNos = new Set();
    const seenIds = new Set();
    let matched = 0;
    const list = (Array.isArray(localList) ? localList : []).map(local => {
      if (local && local.orderNo) seenOrderNos.add(String(local.orderNo));
      if (local && local.id) seenIds.add(String(local.id));
      const ops = byOrderNo.get(String(local.orderNo || '')) || byId.get(String(local.id || ''));
      if (!ops) return local;
      matched++;
      if (ops.orderNo) seenOrderNos.add(String(ops.orderNo));
      if (ops.id) seenIds.add(String(ops.id));
      const next = { ...local };
      next.status = String(ops.status || '');
      if (next.status !== 'VERIFYING') delete next.verifyingRead;
      next.statusName = String(ops.statusName || TICKET_STATUS_META[next.status]?.label || '');
      next.syncedAt = nowTs;
      if (!next.id && ops.id) next.id = String(ops.id);
      if (ops.title) next.title = String(ops.title);
      if (!next.connectorName && ops.connectorName) next.connectorName = String(ops.connectorName);
      if (!next.description && ops.description) next.description = String(ops.description);
      if (!next.tenantName && ops.tenantName) next.tenantName = String(ops.tenantName);
      const handler = ops.handlerUserName || ops.handlerName || ops.assigneeName;
      if (handler) next.handlerName = String(handler);
      if (!next.createdAt && ops.createTime) next.createdAt = Date.parse(ops.createTime) || next.createdAt;
      if (ops.updateTime) next.updatedAt = Date.parse(ops.updateTime) || next.updatedAt || 0;
      return next;
    });
    const currentUserId = opts && opts.currentUserId ? String(opts.currentUserId) : '';
    const discovered = [];
    if (currentUserId) {
      opsList.forEach(ops => {
        if (!ops || (!ops.orderNo && !ops.id)) return;
        if (!ops.creatorId || String(ops.creatorId) !== currentUserId) return;
        const ono = ops.orderNo ? String(ops.orderNo) : '';
        const oid = ops.id ? String(ops.id) : '';
        if ((ono && seenOrderNos.has(ono)) || (oid && seenIds.has(oid))) return;
        if (ono) seenOrderNos.add(ono);
        if (oid) seenIds.add(oid);
        discovered.push(buildHistoryRecordFromOps(ops, nowTs));
      });
    }
    const mergedList = discovered.length
      ? list.concat(discovered).sort((a, b) => (Number(b && b.createdAt) || 0) - (Number(a && a.createdAt) || 0))
      : list;
    return { list: mergedList, matched, added: discovered.length };
  }

  /* 同步查询区间：优先取未完结记录的最早创建日 → 今天（若全已完结则覆盖全部记录） */
  function ticketHistorySyncRange(list) {
    const arr = Array.isArray(list) ? list : [];
    const active = arr.filter(r => r && !isTicketTerminal(r));
    const source = active.length ? active : arr;
    const times = source.map(r => Number(r && r.createdAt) || 0).filter(Boolean);
    const earliest = times.length ? Math.min.apply(null, times) : Date.now();
    const fmt = ts => {
      const d = new Date(ts);
      const bj = new Date(d.getTime() + (d.getTimezoneOffset() + 480) * 60000);
      return bj.toISOString().slice(0, 10);
    };
    return { createStartDate: fmt(earliest), createEndDate: fmt(Date.now()) };
  }

  function rowCellMapByHeader(row) {
    const map = {};
    const mainTable = getMainTable();
    const ths = mainTable
      ? Array.from(mainTable.querySelectorAll('.ant-table-thead th'))
      : Array.from(row.closest('table')?.querySelectorAll('thead th') || []);
    const cells = Array.from(row.querySelectorAll('td'));
    ths.forEach((th, i) => {
      const label = tkClean(th.textContent);
      const cell = cells[i];
      if (!label || !cell) return;
      map[label] = tkClean(cell.getAttribute?.('title') || cell.textContent || '');
    });
    return map;
  }

  // ── 门户运行上下文采集（移植自独立「一键提工单」v1.7.3：±1 天窗口 + 业务日锚定）──
  function activeRunDate() {
    /* 以运行记录页选中的日期页签为准，而不是任务行最近一次开始时间（重试可能跨天）。
       注意：Tailwind 悬停类 group-hover/date:text-[#FE7039] 同样含 FE7039 子串，
       直接子串匹配会误命中第一个页签，必须先剔除 group-hover 前缀类再匹配。 */
    const spans = Array.from(document.querySelectorAll('span')).filter(el =>
      /^\d{4}-\d{2}-\d{2}$/.test(tkClean(el.textContent)));
    const visibleCls = el => {
      if (!el) return '';
      return String(el.className || '').replace(/group-hover[^:\s]*:\S+/g, ' ');
    };
    const selected = spans.find(el => /FE7039|checked|active|selected/i.test(visibleCls(el)) ||
      (/FE7039|checked|active|selected/i.test(visibleCls(el.parentElement))));
    return selected ? tkClean(selected.textContent) : '';
  }

  function formatDateOnly(value) {
    const m = String(value || '').match(/\d{4}-\d{2}-\d{2}/);
    return m ? m[0] : '';
  }

  function todayYmd() {
    const d = new Date();
    const p = n => (n < 10 ? '0' : '') + n;
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  function shiftYmd(ymd, offset) {
    const parts = String(ymd || '').split('-').map(Number);
    if (parts.length !== 3 || parts.some(x => !x)) return ymd;
    const d = new Date(parts[0], parts[1] - 1, parts[2]);
    d.setDate(d.getDate() + offset);
    const p = n => (n < 10 ? '0' : '') + n;
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  function uniqueValues(list) {
    return Array.from(new Set((list || []).filter(Boolean)));
  }

  async function mapLimit(items, limit, worker) {
    const results = new Array(items.length);
    let cursor = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        results[index] = await worker(items[index], index);
      }
    });
    await Promise.all(runners);
    return results;
  }

  function statusText(value) {
    if (value === null || value === undefined || value === '') return '';
    const n = Number(value);
    if (!Number.isNaN(n) && /^\d+$/.test(String(value))) {
      return ({ 0: '待运行', 1: '运行中', 2: '待运行', 3: '失败', 4: '成功', 5: '成功' })[n] || String(value);
    }
    return tkClean(value);
  }

  function mergeContext(...parts) {
    const out = {};
    for (const part of parts) {
      if (!part) continue;
      Object.keys(part).forEach(key => {
        const v = part[key];
        const text = tkClean(v);
        if (v != null && text !== '' && text !== '--' && text !== '-' &&
          text !== '加载中...' && text !== '加载中…' && text !== '加载中') out[key] = v;
      });
    }
    return out;
  }

  function convertApiResult(raw, record, base) {
    const dbText = statusText(raw.dbStatus);
    const fileText = statusText(raw.fileCollectionStatus);
    const rawInspect = raw.inspectionStatus;
    const inspectText = (rawInspect === 0 || rawInspect === '0' || rawInspect == null || rawInspect === '')
      ? '' : statusText(rawInspect);
    const rpaSuccess = !raw.errCode || String(raw.errCode) === '0000';
    return {
      connectorName: tkClean(raw.appName || ''),
      flowName: tkClean(raw.blockName || ''),
      storeName: tkClean(raw.shopName || record.storeName || base.storeName || ''),
      bizStartTime: raw.bsdateSt || record.bizStartTime || '',
      bizEndTime: raw.bsdateEt || record.bizEndTime || '',
      startTime: raw.startTime || record.startTime || '',
      endTime: raw.endTime || record.endTime || '',
      elapsed: raw.runTimes != null ? raw.runTimes : (record.elapsedTime || ''),
      errCode: raw.errCode != null ? String(raw.errCode) : '',
      errMessage: tkClean(raw.errMessage || ''),
      errDetail: raw.description || '',
      dbStatus: dbText,
      dbMsg: raw.dbMsg || '',
      inspectionStatus: inspectText,
      inspectionErrMsg: raw.inspectionErrMsg || '',
      fileCollectionStatus: fileText,
      fileCollectionErrorMessage: raw.fileCollectionErrorMessage || '',
      bizParam: raw.bizParam || '',
      siteName: raw.siteName || '',
      executeOrderUuid: raw.executeOrderUuid || record.exeOrderUuid || '',
      workUuid: raw.workUuid || record.workUuid || '',
      jobUuid: raw.jobUuid || base.jobUuid || '',
      recordId: record.exeOrderUuid || record.id || '',
      rpaSuccess,
      failed: !rpaSuccess || /失败|异常/.test(dbText) || /失败|异常/.test(fileText) || /失败|异常/.test(inspectText)
    };
  }

  const planJobUuidCache = new Map();

  function extractRowRecord(row) {
    if (!row) return null;
    try {
      const fiberKey = Object.keys(row).find(k =>
        k.startsWith('__reactInternalInstance') || k.startsWith('__reactFiber'));
      if (fiberKey) {
        let fiber = row[fiberKey];
        for (let depth = 0; fiber && depth < 25; depth++) {
          const props = fiber.memoizedProps || fiber.pendingProps;
          if (props && props.record) return props.record;
          fiber = fiber.return;
        }
      }
    } catch (_) { /* ignore */ }
    try {
      const vueKey = Object.keys(row).find(k => k.startsWith('__vue'));
      if (vueKey) {
        const vm = row[vueKey];
        const rec = vm?.record || vm?.$props?.record || vm?.ctx?.record;
        if (rec) return rec;
      }
    } catch (_) { /* ignore */ }
    return null;
  }

  function parseRunRecordKey(key) {
    const m = String(key || '').match(/^parent-([^-]+)-([^-]+)(?:-child-([^-]+))?$/);
    if (!m) return null;
    return { exeOrderUuid: m[1], workUuid: m[2], childWorkUuid: m[3] || '' };
  }

  async function resolveJobUuidByPlanId(planId) {
    const id = tkClean(planId);
    if (!id) return '';
    if (planJobUuidCache.has(id)) return planJobUuidCache.get(id);
    try {
      const res = await apiPost('/job/detail', { id });
      const jobUuid = res && res.code === '10000' && res.bizData && res.bizData.jobUuid
        ? String(res.bizData.jobUuid) : '';
      if (jobUuid) planJobUuidCache.set(id, jobUuid);
      return jobUuid;
    } catch (_) {
      return '';
    }
  }

  function parseTaskRow(row) {
    const m = rowCellMapByHeader(row);
    const rowKey = row.getAttribute('data-row-key') || '';
    const rec = extractRowRecord(row);
    const parsedKey = parseRunRecordKey(rowKey);
    const isRunRecordRow = Boolean(parsedKey || (rec && rec.exeOrderUuid && !rec.jobUuid));
    const rpaText = m['取数执行'] || '';
    const dbText = m['数据入库'] || '';
    const fileText = m['采集文件校验'] || '';
    return {
      tenantId: getPortalTenantId(),
      tenantName: getPortalTenantName(),
      jobUuid: isRunRecordRow ? String(rec?.jobUuid || '') : (rowKey || extractJobUuid(row) || ''),
      exeOrderUuid: isRunRecordRow ? String(rec?.exeOrderUuid || parsedKey?.exeOrderUuid || '') : '',
      rowWorkUuid: isRunRecordRow ? String(parsedKey?.childWorkUuid || rec?.workUuid || parsedKey?.workUuid || '') : '',
      isChildRow: Boolean(parsedKey?.childWorkUuid || row.classList?.contains('task-execute-child-row')),
      planId: rec && rec.planId != null ? String(rec.planId) : '',
      isRunRecordRow,
      planName: m['计划名称'] || tkClean(rec?.planName || ''),
      storeName: m['店铺'] || m['店铺名称'] || tkClean(rec?.storeName || ''),
      startTime: m['最近运行开始时间'] || tkClean(rec?.startTime || ''),
      endTime: m['最近运行结束时间'] || tkClean(rec?.endTime || ''),
      bizStartTime: tkClean(rec?.bizStartTime || ''),
      bizEndTime: tkClean(rec?.bizEndTime || ''),
      rpaStatusText: rpaText,
      dbStatusText: dbText,
      fileStatusText: fileText,
      taskStatusText: [
        rpaText ? `取数执行：${rpaText}` : '',
        dbText ? `数据入库：${dbText}` : '',
        fileText ? `采集文件：${fileText}` : ''
      ].filter(Boolean).join('；')
    };
  }

  function recordWorkMeta(workList, fallbackOrderUuid, workMeta) {
    const workUuids = [];
    (Array.isArray(workList) ? workList : []).forEach(w => {
      if (!w || !w.workUuid) return;
      const wu = String(w.workUuid);
      if (!workMeta.has(wu)) {
        workMeta.set(wu, {
          storeName: tkClean(w.shopName || w.storeName || ''),
          executeOrderUuid: String(w.executeOrderUuid || w.exeOrderUuid || fallbackOrderUuid || ''),
          startTime: tkClean(w.startTime || ''),
          endTime: tkClean(w.endTime || ''),
          rpaStatus: Number(w.rpaStatus)
        });
      }
      if (!workUuids.includes(wu)) workUuids.push(wu);
    });
    return workUuids;
  }

  async function fetchWorkResults(workUuids, primaryWorkUuid, rec, base, workMeta, workSeen) {
    const rpaFailed = workUuids.filter(wu => Number((workMeta.get(wu) || {}).rpaStatus) === 3);
    const queryUuids = uniqueValues([
      ...(primaryWorkUuid ? [primaryWorkUuid] : []),
      ...rpaFailed
    ]);
    const lists = await mapLimit(queryUuids, 3, async wu => {
      if (!wu || workSeen.has(wu)) return [];
      workSeen.add(wu);
      try {
        const res = await apiPost('/work/result/new', { isProcess: 'N', status: 0, workUuid: wu });
        const list = res && res.code === '10000' && res.bizData && res.bizData.output &&
          Array.isArray(res.bizData.output.result) ? res.bizData.output.result : [];
        return list.map(item => convertApiResult(item, rec, base));
      } catch (_) {
        /* 单个 work 查询失败不影响其余 */
        return [];
      }
    });
    return lists.flat();
  }

  async function collectTaskContextFromApi(row) {
    const base = parseTaskRow(row);
    let records = [];
    const workMeta = new Map();       // workUuid -> work/list 条目元数据（补充 runRecords 供 Work 目录使用）
    const workSeen = new Set();
    let resultLists = [];

    if (base.isRunRecordRow && base.exeOrderUuid) {
      /* 运行记录视图：行已自带 exeOrderUuid 与 planId，直接查 work/list 拿当次执行全部 Work，
         并用 /job/detail 补齐运维接口所需的真实 jobUuid。 */
      const [l3, resolvedJobUuid] = await Promise.all([
        apiPost('/job/record/work/list', { exeOrderUuid: base.exeOrderUuid }).catch(() => null),
        (!base.jobUuid && base.planId) ? resolveJobUuidByPlanId(base.planId) : Promise.resolve(base.jobUuid)
      ]);
      if (resolvedJobUuid) base.jobUuid = resolvedJobUuid;

      const workList = l3 && l3.code === '10000' && Array.isArray(l3.bizData) ? l3.bizData : [];
      const workUuids = recordWorkMeta(workList, base.exeOrderUuid, workMeta);
      if (base.rowWorkUuid && !workUuids.includes(base.rowWorkUuid)) workUuids.unshift(base.rowWorkUuid);

      const latestWorkStart = workList
        .map(w => tkClean(w && w.startTime))
        .filter(Boolean)
        .sort((a, b) => b.localeCompare(a))[0] || '';
      base.runDate = formatDateOnly(base.startTime) ||
        formatDateOnly(latestWorkStart) ||
        activeRunDate() ||
        getCurrentDate() ||
        todayYmd();

      records = [{
        exeOrderUuid: base.exeOrderUuid,
        workUuid: base.rowWorkUuid || workUuids[0] || '',
        planName: base.planName,
        storeName: base.storeName,
        startTime: base.startTime || latestWorkStart,
        endTime: base.endTime,
        bizStartTime: base.bizStartTime || (workList[0] && workList[0].bizStartTime) || '',
        bizEndTime: base.bizEndTime || (workList[0] && workList[0].bizEndTime) || ''
      }];
      resultLists = [await fetchWorkResults(workUuids, base.rowWorkUuid, records[0], base, workMeta, workSeen)];
    } else {
      if (!base.jobUuid) throw new Error('未读取到任务的 jobUuid，请刷新页面后重试');
      /* 运行日取页面选中的日期页签；重试跨到第二天也不改，仍按原日抓记录 */
      const runDate = activeRunDate() || formatDateOnly(base.startTime) || getCurrentDate() || todayYmd();
      base.runDate = runDate;
      const dateTime = runDate;
      /* 优先只查当前运行日；仅当当日无记录（如跨零点调度）时才回查 ±1 天 */
      const primaryDetail = await apiPost('/job/record/detail/new',
        { pageNo: 1, pageSize: 50, jobUuid: base.jobUuid, dateTime }).catch(() => null);
      const primaryList = primaryDetail && primaryDetail.code === '10000'
        ? ((primaryDetail.bizData && primaryDetail.bizData.records) || []) : [];
      const taggedDetails = [{ dt: dateTime, detail: primaryDetail }];
      if (!primaryList.length) {
        const extraDates = uniqueValues([shiftYmd(dateTime, -1), shiftYmd(dateTime, 1)])
          .filter(dt => dt !== dateTime);
        const extraDetails = await Promise.all(extraDates.map(dt =>
          apiPost('/job/record/detail/new', { pageNo: 1, pageSize: 50, jobUuid: base.jobUuid, dateTime: dt })
            .then(detail => ({ dt, detail }))
            .catch(() => ({ dt, detail: null }))
        ));
        taggedDetails.push(...extraDetails);
      }
      const recordMap = new Map();
      taggedDetails.forEach(({ dt, detail }) => {
        const list = detail && detail.code === '10000' ? ((detail.bizData && detail.bizData.records) || []) : [];
        list.forEach(r => {
          const key = r.workUuid || r.exeOrderUuid || r.id || [r.planName, r.startTime].join('|');
          if (key && !recordMap.has(key)) recordMap.set(key, Object.assign({ _queryDate: dt }, r));
        });
      });
      const allRecords = Array.from(recordMap.values());
      if (!allRecords.length) return Object.assign(base, { detailError: '未读取到运行记录' });
      /* 当天记录可能处于「待运行」(startTime 为空)，须同时按 _queryDate === dateTime 识别，避免错回退到昨天记录 */
      const currentDayRecords = allRecords
        .filter(r => formatDateOnly(r.startTime) === dateTime || (!formatDateOnly(r.startTime) && r._queryDate === dateTime))
        .sort((a, b) => String(b.startTime || '').localeCompare(String(a.startTime || '')));
      const anchor = currentDayRecords[0] ||
        allRecords.slice().sort((a, b) => String(b.startTime || '').localeCompare(String(a.startTime || '')))[0];
      const targetBizDate = formatDateOnly(anchor.bizStartTime) || formatDateOnly(anchor.bizEndTime);
      records = allRecords.filter(r => {
        if (!targetBizDate) return r._queryDate === anchor._queryDate;
        const biz = formatDateOnly(r.bizStartTime) || formatDateOnly(r.bizEndTime);
        return biz ? biz === targetBizDate : r._queryDate === anchor._queryDate;
      });
      if (!records.length) records = allRecords;
      records = records.filter(r => !base.planName || tkClean(r.planName) === tkClean(base.planName));
      if (!records.length) records = allRecords;
      /* 最新运行记录排在最前，用于默认 Work / 店铺 / 问题描述 */
      records.sort((a, b) => String(b.startTime || '').localeCompare(String(a.startTime || '')));

      /* 一次执行订单下有多个工作项（每店铺/子任务一个 work），record 级 workUuid 只是主记录；
         真正 RPA 失败的 work 必须经 /job/record/work/list 展开，否则「运行失败N」对应的
         报错与 Work 候选都会缺失（行级异常外显的 preloadJobErrors 同样依赖这一层）。 */
      const orderSeen = new Set();
      resultLists = await mapLimit(records.slice(0, 30), 3, async rec => {
        let workUuids = [];
        const orderUuid = rec.exeOrderUuid || '';
        if (orderUuid && !orderSeen.has(orderUuid)) {
          orderSeen.add(orderUuid);
          try {
            const l3 = await apiPost('/job/record/work/list', { exeOrderUuid: orderUuid });
            if (l3 && l3.code === '10000' && Array.isArray(l3.bizData)) {
              workUuids = recordWorkMeta(l3.bizData, orderUuid, workMeta);
            }
          } catch (_) { /* work/list 失败时回退到记录级 workUuid */ }
        }
        if (rec.workUuid && !workUuids.includes(rec.workUuid)) workUuids.unshift(rec.workUuid);
        return fetchWorkResults(workUuids, rec.workUuid, rec, base, workMeta, workSeen);
      });
    }

    const allResults = resultLists.flat().sort((a, b) =>
      String(b.startTime || '').localeCompare(String(a.startTime || '')));
    if (!base.jobUuid) {
      const foundJobUuid = allResults.find(x => x && x.jobUuid)?.jobUuid || '';
      if (foundJobUuid) base.jobUuid = String(foundJobUuid);
    }
    const failedAll = allResults.filter(item => item.failed);
    /* 主报错优先级与 shortError 口径一致：真实错误码 > RPA 失败 work（work/list 的
       rpaStatus 是硬事实）> 其余，避免成功主 work 的巡检噪音（errCode 0000 +
       「('成功','数据下载完成')」类描述）因时间最新抢占默认值；同分内保持最新优先。 */
    const rpaFailedWorks = new Set();
    workMeta.forEach((meta, wu) => {
      if (Number(meta.rpaStatus) === 3) rpaFailedWorks.add(wu);
    });
    const preferredWorkUuid = base.isChildRow && base.rowWorkUuid ? base.rowWorkUuid : '';
    const errorItems = failedAll
      .map((item, idx) => ({
        idx,
        pref: preferredWorkUuid && String(item.workUuid || '') === preferredWorkUuid ? 1 : 0,
        score: (item.errCode && String(item.errCode) !== '0000' ? 2 : 0) +
          (rpaFailedWorks.has(String(item.workUuid || '')) ? 1 : 0)
      }))
      .sort((a, b) => b.pref - a.pref || b.score - a.score || a.idx - b.idx)
      .map(x => failedAll[x.idx]);
    /* 最新失败记录优先（同分组内），不再优先挑 RPA 错误而忽略时间 */
    const primary = errorItems[0] || null;
    const primaryRecord = primary
      ? records.find(r => r.workUuid === primary.workUuid) || records[0]
      : records[0];
    return mergeContext(base, {
      preferredWorkUuid,
      planName: (primaryRecord && primaryRecord.planName) || base.planName,
      /* 以失败 Work 自己的店铺为准；任务行可能包含多个店铺 */
      storeName: (primary && primary.storeName) || (primaryRecord && primaryRecord.storeName) || base.storeName,
      channel: (primaryRecord && primaryRecord.channel) || '',
      platformName: (primaryRecord && primaryRecord.platform) || '',
      recordId: (primary && primary.executeOrderUuid) || (primaryRecord && (primaryRecord.exeOrderUuid || primaryRecord.id)) || '',
      /* 必须用失败详情里的 workUuid，不能用运行记录汇总行代替 */
      executeOrderUuid: (primary && primary.executeOrderUuid) || (primaryRecord && primaryRecord.exeOrderUuid) || '',
      workUuid: (primary && primary.workUuid) || (primaryRecord && primaryRecord.workUuid) || '',
      connectorName: primary ? primary.connectorName : '',
      flowName: primary ? primary.flowName : '',
      bizStartTime: (primaryRecord && primaryRecord.bizStartTime) || (primary && primary.bizStartTime) || '',
      bizEndTime: (primaryRecord && primaryRecord.bizEndTime) || (primary && primary.bizEndTime) || '',
      errCode: primary ? primary.errCode : '',
      errMessage: primary ? primary.errMessage : '',
      errDetail: primary ? primary.errDetail : '',
      errorItems: primary ? [primary].concat(errorItems.filter(x => x !== primary)) : errorItems,
      allResults,
      runRecords: (() => {
        /* 记录级运行记录 + work/list 展开的各 work（Work 目录候选的完整来源） */
        const seen = new Set();
        const list = [];
        records.forEach(r => {
          if (!r.workUuid || seen.has(r.workUuid)) return;
          seen.add(r.workUuid);
          list.push({
            workUuid: r.workUuid,
            executeOrderUuid: r.exeOrderUuid || r.executeOrderUuid || '',
            planName: r.planName || '',
            storeName: r.storeName || '',
            startTime: r.startTime || '',
            endTime: r.endTime || ''
          });
        });
        workMeta.forEach((meta, wu) => {
          if (seen.has(wu)) return;
          seen.add(wu);
          list.push({
            workUuid: wu,
            executeOrderUuid: meta.executeOrderUuid,
            planName: base.planName || '',
            storeName: meta.storeName,
            startTime: meta.startTime,
            endTime: meta.endTime || ''
          });
        });
        return list;
      })(),
      primaryResult: primary || {}
    });
  }

  function collectFromResultModal(modal) {
    const data = {};
    modal.querySelectorAll('tr[data-row-key]').forEach(tr => {
      const key = tr.getAttribute('data-row-key');
      const cells = tr.querySelectorAll('td');
      if (!key || cells.length < 2) return;
      const valCell = cells[1];
      const span = valCell.querySelector('span[title]');
      data[key] = tkClean(span ? span.getAttribute('title') : valCell.textContent);
    });
    const dateTime = (data.startTime?.match(/\d{4}-\d{2}-\d{2}/) || data.bsdateSt?.match(/\d{4}-\d{2}-\d{2}/) || [])[0]
      || getCurrentDate() || recentDaysRange(0).createEndDate;
    const runStart = ((data.startTime || data.bsdateSt || '').match(/\d{4}-\d{2}-\d{2}/) || [])[0] || dateTime;
    const runEnd = ((data.endTime || '').match(/\d{4}-\d{2}-\d{2}/) || [])[0] || runStart;
    const item = {
      workUuid: String(data.workUuid || ''),
      executeOrderUuid: String(data.executeOrderUuid || ''),
      connectorName: tkClean(data.appName || ''),
      flowName: tkClean(data.blockName || ''),
      storeName: tkClean(data.shopName || ''),
      errCode: data.errCode != null ? String(data.errCode) : '',
      errMessage: tkClean(data.errMessage || ''),
      errDetail: String(data.description || '').trim(),
      dbStatus: data.dbStatus != null ? String(data.dbStatus) : '',
      dbMsg: String(data.dbMsg || '').trim(),
      fileCollectionStatus: data.fileCollectionStatus != null ? String(data.fileCollectionStatus) : '',
      fileCollectionErrorMessage: String(data.fileCollectionErrorMessage || '').trim(),
      inspectionStatus: data.inspectionStatus != null ? String(data.inspectionStatus) : '',
      inspectionErrMsg: String(data.inspectionErrMsg || '').trim()
    };
    return {
      tenantId: getPortalTenantId(),
      tenantName: getPortalTenantName(),
      jobUuid: String(data.jobUuid || ''),
      dateTime,
      planName: item.flowName || item.connectorName || '运行报错详情',
      storeName: item.storeName,
      startTime: data.startTime || '',
      endTime: data.endTime || '',
      workUuid: item.workUuid,
      executeOrderUuid: item.executeOrderUuid,
      candidateWorks: item.workUuid ? [{ workUuid: item.workUuid, executeOrderUuid: item.executeOrderUuid }] : [],
      runStartDate: runStart,
      runEndDate: runEnd,
      errorItems: [item]
    };
  }

  function ticketKeyForRow(row) {
    const rowKey = row.getAttribute('data-row-key') || '';
    const parsedKey = parseRunRecordKey(rowKey);
    const keyId = parsedKey ? (parsedKey.childWorkUuid || parsedKey.exeOrderUuid) : extractJobUuid(row);
    const cells = rowCellMapByHeader(row);
    const dt = (cells['最近运行开始时间']?.match(/\d{4}-\d{2}-\d{2}/) || [])[0] || getCurrentDate() || '';
    return `${getPortalTenantId()}|${keyId}|${dt}`;
  }

  function updateTicketRowBtn(opTd, createdInfo) {
    if (!opTd) return;
    const btn = opTd.querySelector('.qsb-ticket-btn');
    if (btn) {
      btn.disabled = false;
      btn.textContent = '工单';
      btn.title = createdInfo ? '继续为该任务创建新工单' : '一键创建运维工单';
    }
    let doneLink = opTd.querySelector('.qsb-ticket-done-link');
    if (createdInfo && (createdInfo.id || createdInfo.orderNo)) {
      if (!doneLink) {
        doneLink = document.createElement('a');
        doneLink.className = 'qsb-ticket-done-link';
        doneLink.target = '_blank';
        doneLink.rel = 'noopener';
        doneLink.textContent = '已建';
        doneLink.addEventListener('click', e => e.stopPropagation());
        opTd.appendChild(doneLink);
      }
      doneLink.href = ticketDetailUrl(createdInfo.id || '');
      doneLink.title = `已建工单：${createdInfo.orderNo || createdInfo.id}（点击查看详情）`;
    } else if (doneLink) {
      doneLink.remove();
    }
  }

  function syncTicketButtons() {
    if (!isTaskExecuteActive()) return;
    const mainTable = getMainTable();
    if (!mainTable) return;
    loadCreatedTicketMap();

    const nativeThs = getNativeHeaderCells(mainTable);
    const opColIdx = findNativeThIndex(nativeThs, 'operation', '操作');
    const rows = mainTable.querySelectorAll('.ant-table-tbody tr.ant-table-row');
    isSelfModifyingDOM = true;
    try {
      rows.forEach(row => {
        if (row.closest?.('.ant-modal, .ant-drawer')) return;
        const jobUuid = extractJobUuid(row);
        if (!jobUuid) return;
        const cells = row.querySelectorAll('td');
        const opTd = Array.from(cells).find(td => /运行详情/.test(td.textContent || ''))
          || (opColIdx >= 0 ? cells[opColIdx] : null);
        if (!opTd) return;

        let btn = opTd.querySelector('.qsb-ticket-btn');
        const key = ticketKeyForRow(row);
        const existing = createdTicketMap.get(key) || null;
        if (!btn) {
          btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'qsb-ticket-btn';
          btn.addEventListener('click', e => {
            e.preventDefault();
            e.stopPropagation();
            onTicketBtnClick(opTd, btn, row, ticketKeyForRow(row));
          });
          opTd.style.whiteSpace = 'nowrap';
          opTd.appendChild(btn);
        }
        updateTicketRowBtn(opTd, existing);
      });
    } finally {
      setTimeout(() => { isSelfModifyingDOM = false; }, 0);
    }
  }

  function injectResultModalTicketBtn() {
    if (!isTaskExecuteActive()) return;
    const modals = Array.from(document.querySelectorAll('.ant-modal-content'));
    for (let i = modals.length - 1; i >= 0; i--) {
      const m = modals[i];
      if (!m.querySelector('tr[data-row-key="errMessage"]')) continue;
      const header = m.querySelector('.ant-modal-header');
      if (!header || header.querySelector('.qsb-modal-ticket-btn')) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'qsb-modal-ticket-btn';
      btn.textContent = '用此报错提工单';
      btn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        const ctx = collectFromResultModal(m);
        const key = `${ctx.tenantId}|${ctx.jobUuid}|${ctx.dateTime}`;
        TicketWizard.openReviewSheet(ctx, null, key, null);
      });
      const title = header.querySelector('.ant-modal-title');
      if (title) title.appendChild(btn);
      else header.appendChild(btn);
    }
  }

  function bindResultModalTrigger() {
    if (resultModalBound) return;
    resultModalBound = true;
    document.addEventListener('click', e => {
      if (!isTaskExecuteActive()) return;
      const t = e.target;
      if (!t || !/结果详情/.test(t.textContent || '')) return;
      resultModalTimers.forEach(clearTimeout);
      resultModalTimers = [180, 500, 1000].map(ms => setTimeout(injectResultModalTicketBtn, ms));
    }, true);
  }

  function removeTicketButtons() {
    document.querySelectorAll('.qsb-ticket-btn, .qsb-ticket-done-link, .qsb-modal-ticket-btn').forEach(el => el.remove());
    resultModalTimers.forEach(clearTimeout);
    resultModalTimers = [];
  }

  async function onTicketBtnClick(opTd, btn, row, rowKey) {
    if (ticketRowBusy) return;
    ticketRowBusy = true;
    btn.disabled = true;
    btn.textContent = '读取中';
    try {
      const ctx = await collectTaskContextFromApi(row);
      if (ctx.detailError && /失败|异常/.test(ctx.taskStatusText || '')) {
        throw new Error('读取任务详情失败：' + ctx.detailError);
      }
      updateTicketRowBtn(opTd, createdTicketMap.get(rowKey) || null);
      await TicketWizard.openReviewSheet(ctx, btn, rowKey, opTd);
    } catch (e) {
      updateTicketRowBtn(opTd, createdTicketMap.get(rowKey) || null);
      console.error(LOG_TAG, '读取工单上下文失败', e);
      alert(`读取任务失败：${e?.message || e}`);
    } finally {
      ticketRowBusy = false;
    }
  }

  // ═══ 一键提工单向导（移植自独立「取数宝一键提工单」v1.7.3：Shadow DOM 分步表单）═══
  /* 前端以独立脚本实现为准：S 状态机 + 分步向导（auth→loading→edit→submitting→success）。
     接口层走项目既有设施：opsPost / gmGet/gmSet(OPS_SESSION_KEY) / uploadOpsAttachment /
     openOpsSyncTab / saveCreatedTicket / updateTicketRowBtn / ticketDetailUrl。 */
  const TicketWizard = (function () {
    const PREVIEW = pageWin.QSBT_PREVIEW === true || location.search.includes('qsbt_preview=1');
    const DEFAULT_ASSIGNEE = L2_DOMESTIC_ASSIGNEE;
    const MAX_ATTACHMENTS = MAX_TICKET_ATTACHMENTS;
    const clean = tkClean;

    const PREVIEW_ASSIGNEES = [
      { type: 'USER', userId: DEFAULT_ASSIGNEE.userId, label: DEFAULT_ASSIGNEE.label, deptId: '3', deptName: '工单运维' },
      { type: 'USER', userId: '2095127957328494594', label: '数据运维', deptId: '2', deptName: '数据运维' },
      { type: 'USER', userId: '2094733000381448193', label: '风间彻', deptId: '1000014', deptName: '风间彻组' },
      { type: 'USER', userId: '2094964868615532546', label: '奥丁', deptId: '1000022', deptName: '华东' },
      { type: 'USER', userId: '2094729617633329154', label: '相里', deptId: '3', deptName: '工单运维' },
      { type: 'USER', userId: '2094734204402548737', label: '临夏', deptId: '1000026', deptName: '学校运维' }
    ];

    const S = {
      open: false,
      step: 'loading',
      context: null,
      meta: null,
      tenants: [],
      assignees: [],
      workItems: [],
      form: null,
      busy: false,
      error: '',
      notice: '',
      result: null,
      authFailed: false,
      netFailed: false,
      sourceButton: null,
      sourceOpTd: null,
      sourceKey: '',
      reviewToken: 0,
      attachments: [],
      uploadingCount: 0,
      connectorOptions: [],
      storeCatalog: [],
      workCatalog: [],
      platformTree: [],
      desktopOptions: [],
      issueLoading: false,
      previewMode: PREVIEW,
      focusField: '',
      rowBusy: false
    };

    const STYLE = `
:host{all:initial}
*{box-sizing:border-box}
.qsbt-overlay{position:fixed;inset:0;z-index:2147483645;background:rgba(15,23,42,.46);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:24px;animation:qsbtFade .18s ease;pointer-events:auto}
.qsbt-sheet{width:min(820px,100%);max-height:calc(100vh - 48px);background:#fff;border:1px solid rgba(255,255,255,.7);border-radius:22px;box-shadow:0 30px 80px rgba(6,18,43,.32),0 4px 18px rgba(6,18,43,.12);display:flex;flex-direction:column;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#162033;animation:qsbtRise .24s cubic-bezier(.2,.8,.2,1)}
.qsbt-sheet button,.qsbt-sheet input,.qsbt-sheet select,.qsbt-sheet textarea{font-family:inherit}
.qsbt-head{padding:20px 24px 16px;background:linear-gradient(180deg,#f7faff 0%,#fff 100%);border-bottom:1px solid #e9eef7;display:flex;align-items:flex-start;gap:14px}
.qsbt-logo{width:40px;height:40px;border-radius:13px;background:linear-gradient(145deg,#1d57df,#3885ff);display:flex;align-items:center;justify-content:center;color:#fff;box-shadow:0 6px 16px rgba(37,91,220,.24);flex:none}
.qsbt-logo svg{width:21px;height:21px}
.qsbt-head h2{margin:1px 0 4px;font-size:18px;line-height:1.3;font-weight:750;letter-spacing:-.2px}
.qsbt-head p{margin:0;font-size:12.5px;color:#738099;line-height:1.55}
.qsbt-close{margin-left:auto;width:32px;height:32px;border:0;border-radius:10px;background:transparent;color:#8693a8;display:flex;align-items:center;justify-content:center;cursor:pointer;transition:.15s}
.qsbt-close:hover{background:#eef2f8;color:#25334a}
.qsbt-close svg{width:18px;height:18px}
.qsbt-steps{display:flex;gap:0;padding:12px 24px;border-bottom:1px solid #edf1f7;background:#fbfcfe}
.qsbt-step{display:flex;align-items:center;gap:8px;flex:1;min-width:0;font-size:12px;color:#9aa5b6;font-weight:600}
.qsbt-step .n{width:21px;height:21px;border-radius:50%;border:1px solid #d7deea;background:#fff;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;flex:none}
.qsbt-step.active{color:#2457d6}
.qsbt-step.active .n{border-color:#2a63e8;background:#2a63e8;color:#fff}
.qsbt-step.done{color:#12805c}
.qsbt-step.done .n{border-color:#bfe8d9;background:#e9f8f2;color:#12805c}
.qsbt-step-line{height:1px;background:#e2e8f2;flex:1;margin:0 10px}
.qsbt-body{padding:20px 24px 24px;overflow-y:auto;overscroll-behavior:contain}
.qsbt-body::-webkit-scrollbar{width:8px}.qsbt-body::-webkit-scrollbar-thumb{background:#dce3ee;border-radius:8px}
.qsbt-source{padding:14px 16px;border:1px solid #e1e8f3;border-radius:14px;background:linear-gradient(135deg,#f8fbff,#fff);display:flex;gap:14px;align-items:flex-start;margin-bottom:17px}
.qsbt-source-icon{width:34px;height:34px;border-radius:11px;background:#fff0ef;color:#d74343;display:flex;align-items:center;justify-content:center;flex:none;box-shadow:inset 0 0 0 1px #f7d9d7}
.qsbt-source-icon svg{width:17px;height:17px}
.qsbt-source-icon.ok{background:#eafaf3;color:#12805c;box-shadow:inset 0 0 0 1px #c2e9d9}
.qsbt-source-icon.warn{background:#fff8e8;color:#a66a00;box-shadow:inset 0 0 0 1px #f2e0b5}
.qsbt-source-main{min-width:0;flex:1}
.qsbt-source-title{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13.5px;font-weight:720;color:#1b263b;line-height:1.45}
.qsbt-chip{display:inline-flex;align-items:center;height:21px;padding:0 7px;border-radius:6px;background:#fff0ef;color:#c83d3d;font-size:11px;font-weight:700;border:1px solid #f5d4d2}
.qsbt-chip.blue{background:#edf3ff;color:#2860d6;border-color:#d8e3ff}
.qsbt-chip.ok{background:#eafaf3;color:#147a55;border-color:#bce5d3}
.qsbt-chip.warn{background:#fff8e8;color:#946200;border-color:#f1dfb2}
.qsbt-source-sub{margin-top:5px;font-size:12px;color:#718099;line-height:1.65;display:flex;flex-wrap:wrap;gap:3px 10px}
.qsbt-source-sub b{font-weight:650;color:#46556d}
.qsbt-errorbar{display:flex;gap:9px;padding:11px 13px;border-radius:11px;background:#fff5f4;border:1px solid #f6d6d3;color:#a93636;font-size:12.5px;line-height:1.6;margin-bottom:14px}
.qsbt-errorbar svg{width:16px;height:16px;flex:none;margin-top:1px}
.qsbt-authfail{padding:14px 16px;border:1px dashed #f2d9d5;border-radius:12px;background:#fffafa;color:#8a5a52;font-size:12.5px;line-height:1.7}
.qsbt-loading{padding:46px 20px;display:flex;flex-direction:column;align-items:center;gap:12px;color:#6e7c92;font-size:13px}
.qsbt-spinner{width:28px;height:28px;border:3px solid #e2e9f5;border-top-color:#2c66e9;border-radius:50%;animation:qsbtSpin .8s linear infinite}
.qsbt-field{margin-bottom:15px;min-width:0}
.qsbt-field:last-child{margin-bottom:0}
.qsbt-label{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;margin-bottom:7px;font-size:12.5px;font-weight:700;color:#2d3b52;line-height:1.5}
.qsbt-label .req{color:#dd4b4b}
.qsbt-label .hint{margin-left:auto;font-weight:500;color:#97a2b3;font-size:11px;white-space:normal;text-align:right}
.qsbt-input,.qsbt-select,.qsbt-textarea{width:100%;border:1px solid #dce3ee;border-radius:10px;background:#fff;color:#1a2639;outline:none;transition:border-color .15s,box-shadow .15s;font-size:13.5px}
.qsbt-input,.qsbt-select{height:40px;padding:0 12px}
.qsbt-select{appearance:none;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%237a879b' stroke-width='2'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 10px center;padding-right:32px}
.qsbt-textarea{min-height:66px;max-height:420px;padding:11px 13px;resize:vertical;line-height:1.72;font-size:12.8px;field-sizing:content}
.qsbt-input:focus,.qsbt-select:focus,.qsbt-textarea:focus{border-color:#5b8aef;box-shadow:0 0 0 3px rgba(55,111,235,.1)}
.qsbt-input:disabled{background:#f5f7fa;color:#97a2b3}
.qsbt-input[readonly]{background:#f7f9fc;color:#526178;cursor:default;border-color:#e2e8f2}
.qsbt-section-title{display:flex;align-items:center;gap:8px;margin:3px 0 10px;font-size:11.5px;font-weight:750;letter-spacing:.3px;color:#60708a;text-transform:uppercase}
.qsbt-section-title::after{content:"";height:1px;flex:1;background:#e8edf5}
.qsbt-robot-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-width:0}
.qsbt-robot-row>.qsbt-select{flex:none;width:150px}
.qsbt-robot-time{display:flex;align-items:center;gap:7px;flex:1;min-width:0}
.qsbt-robot-time .qsbt-time-tag{flex:none;color:#8895a9;font-size:11px}
.qsbt-robot-time .qsbt-time-parts{flex:1;min-width:0;max-width:170px}
.qsbt-time-parts{display:flex;align-items:center;gap:6px}
.qsbt-time-parts .qsbt-time-select{flex:1;min-width:58px;height:36px;padding:0 8px}
.qsbt-time-parts>span{color:#9aa6b8;font-weight:700}
.qsbt-attach-head{display:flex;gap:8px;align-items:center}
.qsbt-attach-upload{flex:none;display:inline-flex;align-items:center;justify-content:center;height:36px;padding:0 12px;border:1px dashed #b9c9eb;border-radius:9px;background:#f6f9ff;color:#2a62ce;font:650 12px/1 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;cursor:pointer;white-space:nowrap}
.qsbt-attach-upload:hover{background:#eef4ff;border-color:#8daae9}
.qsbt-attach-upload.disabled{opacity:.5;cursor:not-allowed}
.qsbt-attach-upload input{display:none}
.qsbt-attach-state{margin-top:7px;color:#2a62ce;font-size:11px}
.qsbt-attach-list{display:flex;flex-direction:column;gap:6px;margin-top:8px}
.qsbt-attach-item{display:flex;align-items:center;gap:8px;padding:6px 9px;border:1px solid #e2e9f4;border-radius:7px;background:#fbfcff;font-size:11px}
.qsbt-attach-item .name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#40516b}
.qsbt-attach-item .size{flex:none;color:#94a0b2;font-size:10px}
.qsbt-attach-item button{all:unset;flex:none;width:18px;height:18px;border-radius:50%;color:#9aa6b7;text-align:center;line-height:18px;cursor:pointer;font-size:15px}
.qsbt-attach-item button:hover{background:#fff0ef;color:#c54a46}
.qsbt-attach-item button.eye svg{width:12px;height:12px;display:block;margin:3px auto}
.qsbt-attach-item button.eye:hover{background:#edf3ff;color:#2a63e8}
.qsbt-imgview{position:fixed;inset:0;z-index:2147483646;background:rgba(15,23,42,.72);display:flex;align-items:center;justify-content:center;padding:32px;animation:qsbtFade .18s ease;cursor:zoom-out;pointer-events:auto}
.qsbt-imgview[hidden]{display:none}
.qsbt-imgview img{max-width:100%;max-height:calc(100vh - 120px);border-radius:12px;box-shadow:0 24px 64px rgba(0,0,0,.45);background:#fff}
.qsbt-imgview .cap{position:fixed;top:18px;left:50%;transform:translateX(-50%);max-width:70%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#e8eefb;font-size:12.5px;background:rgba(15,23,42,.6);padding:6px 12px;border-radius:999px}
.qsbt-imgview .close{position:fixed;top:16px;right:20px;width:36px;height:36px;border:0;border-radius:50%;background:rgba(15,23,42,.6);color:#e8eefb;display:flex;align-items:center;justify-content:center;cursor:pointer;transition:.15s}
.qsbt-imgview .close:hover{background:rgba(15,23,42,.88);color:#fff}
.qsbt-imgview .close svg{width:18px;height:18px}
.qsbt-combo{position:relative}
.qsbt-combo-trigger{all:unset;box-sizing:border-box;width:100%;height:38px;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 12px;border:1px solid #dfe6f1;border-radius:9px;background:#fbfcff;color:#2c3b52;font:13px/1 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;cursor:pointer}
.qsbt-combo-trigger:hover{border-color:#b9c9e8;background:#f8fbff}
.qsbt-combo-summary{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qsbt-caret{width:0;height:0;flex:none;border-left:4px solid transparent;border-right:4px solid transparent;border-top:5px solid #8b98ab}
.qsbt-combo-panel{position:absolute;top:calc(100% + 5px);left:0;right:0;z-index:40;border:1px solid #dfe6f1;border-radius:10px;background:#fff;box-shadow:0 14px 34px rgba(42,64,104,.15);padding:8px}
.qsbt-combo-panel.up{top:auto;bottom:calc(100% + 5px)}
.qsbt-combo-search{display:flex;align-items:center;gap:7px;padding:1px 1px 7px;border-bottom:1px solid #eef2f8}
.qsbt-combo-search .qsbt-input{height:32px;flex:1;min-width:0;font-size:12px}
.qsbt-combo-count,.qsbt-combo-clear{flex:none;color:#96a2b5;font-size:10.5px;white-space:nowrap}
.qsbt-combo-clear{all:unset;cursor:pointer;color:#4f7dd9;padding:0 2px}
.qsbt-combo-clear:hover{color:#245fd3}
.qsbt-combo-options{max-height:var(--combo-max,224px);overflow:auto;padding-top:5px}
.qsbt-option-group + .qsbt-option-group{margin-top:4px}
.qsbt-option-group-title{padding:5px 7px 3px;color:#98a4b5;font-size:10px;font-weight:700}
.qsbt-option{all:unset;box-sizing:border-box;display:flex;align-items:center;width:100%;min-height:29px;padding:4px 8px;border-radius:6px;color:#4b5b72;font-size:12px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.qsbt-option:hover{background:#f4f8ff;color:#205ccf}
.qsbt-option.selected{background:#eefffb;color:#11805a;font-weight:650}
.qsbt-option.selected::after{content:"✓";margin-left:auto;color:#13a875;font-size:12px}
.qsbt-option[hidden],.qsbt-option-group[hidden],.qsbt-check-item[hidden]{display:none!important}
.qsbt-combo[data-combo="works"] .qsbt-check-item span{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:10.5px;line-height:1.5}
.qsbt-check-list{max-height:118px;overflow:auto;border:1px solid #dfe6f1;border-radius:9px;background:#fff;padding:6px 8px;display:flex;flex-direction:column;gap:4px}
.qsbt-check-item{display:flex;align-items:flex-start;gap:7px;padding:3px 2px;color:#4c5c73;font-size:11.5px;line-height:1.45;cursor:pointer}
.qsbt-check-item input{margin:2px 0 0;accent-color:#2b6fe8;flex:none}
.qsbt-check-item span{word-break:break-all}
.qsbt-empty-check{height:44px;display:flex;align-items:center;color:#98a4b5;font-size:11px;padding-left:4px}
.qsbt-robot-time[hidden]{display:none!important}
.qsbt-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px;min-width:0}
.qsbt-title-row{display:flex;align-items:center;gap:6px;margin-bottom:7px}
.qsbt-title-row .qsbt-label{margin:0;flex:1}
.qsbt-mini-seg{display:inline-flex;padding:2px;border-radius:7px;background:#eef2f8;gap:2px}
.qsbt-mini-seg button{border:0;border-radius:5px;background:transparent;color:#77859b;padding:4px 8px;font-size:11px;font-weight:650;cursor:pointer}
.qsbt-mini-seg button.active{background:#fff;color:#2457d6;box-shadow:0 1px 3px rgba(18,40,80,.12)}
/* ── 四档优先级进度条 ── */
.qsbt-ps-mount{min-height:44px}
.qsbt-ps{position:relative;height:44px;width:100%;max-width:300px;touch-action:none;cursor:pointer;user-select:none;-webkit-user-select:none}
/* 紧急档独立赤红外发光底晕层：位于轨道下方且不受 track overflow:hidden 裁切，紧贴胶囊轮廓高频微颤（opacity 0.65~1.0），视觉压迫感稳定强于高档 */
.qsbt-ps::before{content:"";position:absolute;left:0;right:0;top:16px;height:12px;border-radius:999px;pointer-events:none;opacity:0;transition:opacity .32s;box-shadow:0 0 4px 1px rgba(225,29,72,.88),0 0 12px 2px rgba(255,23,68,.68),0 0 24px 4px rgba(255,30,66,.42)}
.qsbt-ps[data-level="urgent"]::before{opacity:.92;animation:qsbtUrgentIn .32s ease-out both,qsbtUrgentFlicker .92s linear .32s infinite}
.qsbt-ps-track{position:absolute;left:0;right:0;top:16px;height:12px;border-radius:999px;background:#98a6b8;overflow:hidden;box-shadow:inset 0 1px 2px rgba(23,37,60,.18),inset 0 -1px 1px rgba(255,255,255,.22);transition:box-shadow .4s}
/* 高/紧急档：紧贴轨道向外柔和弥散的多层暖金/赤红外发光（无外扩边框，无黑缝） */
.qsbt-ps[data-level="high"] .qsbt-ps-track{box-shadow:inset 0 1px 2px rgba(23,37,60,.18),inset 0 -1px 1px rgba(255,255,255,.22),0 0 5px rgba(245,158,11,.6),0 0 14px rgba(253,224,71,.42),0 0 26px 3px rgba(245,158,11,.22)}
.qsbt-ps[data-level="urgent"] .qsbt-ps-track{box-shadow:inset 0 1px 2px rgba(23,37,60,.18),inset 0 -1px 1px rgba(255,255,255,.22),0 0 4px 1px rgba(255,30,66,.68)}
.qsbt-ps-canvas{position:absolute;inset:0;width:100%;height:100%;display:block}
.qsbt-ps-arc-canvas{position:absolute;left:-16px;top:0;width:calc(100% + 32px);height:44px;pointer-events:none}
.qsbt-ps-thumb{position:absolute;top:9px;left:0;width:26px;height:26px;margin-left:-13px;border-radius:50%;background:#fff;box-shadow:0 1px 5px rgba(15,30,60,.3),0 4px 10px rgba(15,30,60,.14),0 0 0 .5px rgba(20,35,60,.06);transform:translateX(0);will-change:transform;pointer-events:none}
.qsbt-ps-thumb:focus-visible{box-shadow:0 0 0 3px rgba(58,111,224,.4),0 1px 5px rgba(15,30,60,.3)}
.qsbt-ps[data-level="urgent"] .qsbt-ps-thumb{box-shadow:0 1px 5px rgba(190,24,50,.45),0 4px 12px rgba(255,42,85,.28),0 0 0 .5px rgba(255,42,85,.3)}
.qsbt-suggestion{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin-top:8px;color:#98a3b4;font-size:11.5px}
.qsbt-suggestion>svg{width:13px;height:13px;flex:none;color:#6688c7}
.qsbt-suggestion button{border:1px solid #dce4f1;border-radius:6px;background:#f9fbff;color:#4b648f;padding:3px 7px;font-size:11px;cursor:pointer}
.qsbt-suggestion button:hover{background:#eef4ff;color:#2659cf}
.qsbt-assoc{margin-top:16px;border:1px solid #e5eaf2;border-radius:12px;overflow:hidden}
.qsbt-assoc summary{padding:11px 13px;font-size:12px;font-weight:650;color:#53627a;cursor:pointer;background:#fafbfd;user-select:none}
.qsbt-assoc-grid{padding:13px;display:grid;grid-template-columns:1fr 1fr;gap:10px 18px;border-top:1px solid #edf0f5}
.qsbt-kv{min-width:0}.qsbt-kv span{display:block;font-size:10.5px;color:#98a2b2;margin-bottom:2px}.qsbt-kv b{display:block;font-size:11.5px;color:#48566c;font-weight:600;word-break:break-all;line-height:1.5}
.qsbt-checkline{display:flex;align-items:flex-start;gap:8px;margin-top:12px;font-size:12px;color:#5f6e84;line-height:1.6}
.qsbt-checkline input{width:15px;height:15px;margin:2px 0 0;accent-color:#2b63e6;flex:none}
.qsbt-authstate{display:flex;align-items:center;gap:6px;margin-top:14px;padding-top:12px;border-top:1px dashed #e5eaf2;font-size:11.5px;color:#97a2b5}
.qsbt-authstate .dot{width:6px;height:6px;border-radius:50%;background:#22a06b}
.qsbt-authstate button{margin-left:auto;border:0;background:transparent;color:#8592a6;font-size:11.5px;cursor:pointer;text-decoration:underline;text-underline-offset:2px}
.qsbt-foot{display:flex;align-items:center;gap:10px;padding:15px 24px;border-top:1px solid #e9eef6;background:#fbfcfe}
.qsbt-foot .note{font-size:11.5px;color:#939fb1;line-height:1.5;margin-right:auto}
.qsbt-btn{height:39px;padding:0 17px;border-radius:10px;border:1px solid #dce3ee;background:#fff;color:#43516a;font-size:13px;font-weight:650;cursor:pointer;transition:.15s;display:inline-flex;align-items:center;justify-content:center;gap:7px}
.qsbt-btn:hover{border-color:#bac8df;background:#f8fafc}
.qsbt-btn.primary{border:0;background:linear-gradient(135deg,#245ee8,#347fff);color:#fff;box-shadow:0 7px 16px rgba(35,94,228,.22)}
.qsbt-btn.primary:hover{box-shadow:0 9px 20px rgba(35,94,228,.3);transform:translateY(-1px)}
.qsbt-btn.primary:disabled{opacity:.45;cursor:not-allowed;box-shadow:none;transform:none}
.qsbt-btn.ghost{background:transparent;border-color:transparent;color:#768499}
.qsbt-btn svg{width:15px;height:15px}
.qsbt-preview{border:1px solid #e2e8f2;border-radius:15px;overflow:hidden;background:#fff}
.qsbt-preview-head{padding:14px 16px;background:linear-gradient(135deg,#f6f9ff,#fff);border-bottom:1px solid #e8eef8}
.qsbt-preview-head h3{margin:0 0 4px;font-size:15px;line-height:1.5;font-weight:750;color:#17243a}
.qsbt-preview-head p{margin:0;font-size:11.5px;color:#8c98aa}
.qsbt-preview-meta{display:grid;grid-template-columns:repeat(3,1fr);gap:1px;background:#e9eef5;border-bottom:1px solid #e9eef5}
.qsbt-preview-meta div{background:#fbfcfe;padding:10px 14px;min-width:0}
.qsbt-preview-meta span{display:block;font-size:10.5px;color:#96a1b2;margin-bottom:3px}
.qsbt-preview-meta b{display:block;font-size:12px;color:#3e4d63;font-weight:650;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qsbt-preview-desc{padding:15px 16px;white-space:pre-wrap;word-break:break-word;font:12.3px/1.8 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;color:#344258;max-height:270px;overflow:auto;background:#fff}
.qsbt-warning{display:flex;gap:9px;padding:11px 13px;margin-top:14px;border:1px solid #f4dfb7;border-radius:11px;background:#fffaf0;color:#88652b;font-size:12px;line-height:1.65}
.qsbt-warning svg{width:16px;height:16px;flex:none;margin-top:1px}
.qsbt-success{padding:28px 10px 18px;text-align:center}
.qsbt-success .ok{width:62px;height:62px;border-radius:50%;background:linear-gradient(145deg,#e6f8f0,#f7fffb);border:1px solid #bfe9d8;display:flex;align-items:center;justify-content:center;margin:0 auto 16px;color:#13966a}
.qsbt-success .ok svg{width:30px;height:30px}
.qsbt-success h3{margin:0 0 7px;font-size:20px;font-weight:750;color:#17243a}
.qsbt-success p{margin:0 auto 18px;max-width:440px;font-size:12.5px;line-height:1.7;color:#738097}
.qsbt-orderno{display:inline-flex;align-items:center;gap:8px;padding:8px 13px;border:1px dashed #bad8cb;border-radius:10px;background:#f5fdf9;color:#147552;font-size:12.5px;font-weight:650;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.qsbt-success-actions{display:flex;justify-content:center;gap:9px;margin-top:20px}
.qsbt-toast{position:fixed;top:20px;left:50%;transform:translateX(-50%) translateY(-12px);z-index:2147483647;max-width:min(600px,90vw);padding:10px 15px;border-radius:11px;background:#182338;color:#fff;font:12.5px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;box-shadow:0 10px 28px rgba(10,20,40,.25);opacity:0;pointer-events:none;transition:.2s}
.qsbt-toast.show{opacity:1;transform:translateX(-50%) translateY(0)}
.qsbt-toast.err{background:#9f3030}
.qsbt-toast.ok{background:#116b4b}
.qsbt-progress{position:fixed;top:18px;left:50%;transform:translateX(-50%) translateY(-10px);z-index:2147483646;display:none;align-items:center;gap:10px;padding:10px 15px;border:1px solid #dae3f3;border-radius:12px;background:rgba(255,255,255,.97);box-shadow:0 10px 30px rgba(17,37,76,.18);font:12.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;color:#33435c;opacity:0;transition:.18s}
.qsbt-progress.show{display:flex;opacity:1;transform:translateX(-50%) translateY(0)}
.qsbt-progress .mini{width:15px;height:15px;border:2px solid #dbe5f5;border-top-color:#2d66e8;border-radius:50%;animation:qsbtSpin .75s linear infinite}
@keyframes qsbtSpin{to{transform:rotate(360deg)}}
@keyframes qsbtFade{from{opacity:0}to{opacity:1}}
@keyframes qsbtRise{from{opacity:0;transform:translateY(12px) scale(.985)}to{opacity:1;transform:none}}
@keyframes qsbtUrgentIn{from{opacity:0}to{opacity:.92}}
@keyframes qsbtUrgentFlicker{0%{opacity:.92}7%{opacity:.68}13%{opacity:1}21%{opacity:.78}27%{opacity:.96}34%{opacity:.66}41%{opacity:.88}48%{opacity:1}55%{opacity:.72}61%{opacity:.94}69%{opacity:.65}75%{opacity:.98}83%{opacity:.76}91%{opacity:1}100%{opacity:.92}}
@media (prefers-reduced-motion:reduce){.qsbt-ps[data-level="urgent"]::before{animation:none;opacity:.92}}
@media (max-width:700px){.qsbt-overlay{padding:10px}.qsbt-sheet{max-height:calc(100vh - 20px);border-radius:17px}.qsbt-head,.qsbt-body,.qsbt-foot{padding-left:16px;padding-right:16px}.qsbt-grid{grid-template-columns:1fr}.qsbt-preview-meta{grid-template-columns:1fr 1fr}.qsbt-assoc-grid{grid-template-columns:1fr}.qsbt-step span:not(.n){font-size:11px}}
  `;

  const ICONS = {
    ticket: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 7.5A2.5 2.5 0 0 1 6.5 5h11A2.5 2.5 0 0 1 20 7.5v1.2a2.8 2.8 0 0 0 0 5.6v2.2a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 16.5v-2.2a2.8 2.8 0 0 0 0-5.6V7.5Z" stroke="currentColor" stroke-width="1.8"/><path d="M9 5.8v12.4" stroke="currentColor" stroke-width="1.8" stroke-dasharray="2.5 2.5"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>',
    alert: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3.8 21 20H3L12 3.8Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M12 9v4.5M12 17h.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m5 12.5 4.2 4.2L19 7" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    spark: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3.5c.4 4.6 2.9 7.1 7.5 7.5-4.6.4-7.1 2.9-7.5 7.5-.4-4.6-2.9-7.1-7.5-7.5 4.6-.4 7.1-2.9 7.5-7.5Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M19 16.5c.1 1.5 1 2.4 2.5 2.5-1.5.1-2.4 1-2.5 2.5-.1-1.5-1-2.4-2.5-2.5 1.5-.1 2.4-1 2.5-2.5Z" fill="currentColor"/></svg>',
    copy: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="8" y="8" width="11" height="11" rx="2" stroke="currentColor" stroke-width="1.8"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" stroke="currentColor" stroke-width="1.8"/></svg>',
    external: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M14 5h5v5M19 5l-8 8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M18 14v3.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 17.5v-9A1.5 1.5 0 0 1 7.5 7H11" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
    eye: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M2.6 12S6.2 5.8 12 5.8 21.4 12 21.4 12 17.8 18.2 12 18.2 2.6 12 2.6 12Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="12" cy="12" r="2.9" stroke="currentColor" stroke-width="1.8"/></svg>'
  };

  let host = null;
  let shadow = null;
  let toastTimer = null;
  let progressDepth = 0;
  const raf = typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame
    : fn => setTimeout(fn, 0);

  // ═══ 四档优先级进度条组件（low / medium / high / urgent）═══
  /* 视觉状态 = f(p)：单一连续进度值 p 驱动滑块位移、Canvas 渐变逐帧插值与
     粒子速度/密度/RGB 色调；逻辑档位在点击/拖拽抬起、键盘与 setValue 时立即
     提交（防快点提交漏传新值），视觉 p 随后平滑 tween 收敛。
     渐变与粒子画在同一 Canvas：底层按填充宽跨度插值 4-stop 渐变，上层叠加半透
     明光点粒子；档位间永不重置粒子位置，仅平滑加减速与色调/密度过渡。 */
  const PRIORITY_LEVELS = ['low', 'medium', 'high', 'urgent'];
  const PRIORITY_VALUE_BY_LEVEL = { low: 'LOW', medium: 'MEDIUM', high: 'HIGH', urgent: 'URGENT' };
  const PRIORITY_LEVEL_BY_VALUE = { LOW: 'low', MEDIUM: 'medium', HIGH: 'high', URGENT: 'urgent' };
  const PRIORITY_LABELS = { low: '低', medium: '中', high: '高', urgent: '紧急' };
  const PRIORITY_STOPS = [0, 1 / 3, 2 / 3, 1];
  /* 各档 4-stop 渐变：{p, c} 位置与颜色同时插值；3-stop 档位以中点补位对齐，
     避免跨档过渡时右侧出现平色带 */
  const PRIORITY_GRADIENTS = {
    low: [{ p: 0, c: [152, 166, 184] }, { p: 1 / 3, c: [152, 166, 184] }, { p: 2 / 3, c: [152, 166, 184] }, { p: 1, c: [152, 166, 184] }],
    medium: [{ p: 0, c: [90, 193, 142] }, { p: 1 / 3, c: [0, 184, 169] }, { p: 2 / 3, c: [0, 153, 255] }, { p: 1, c: [59, 130, 246] }],
    high: [{ p: 0, c: [253, 224, 71] }, { p: 0.5, c: [245, 158, 11] }, { p: 0.5, c: [245, 158, 11] }, { p: 1, c: [217, 119, 6] }],
    urgent: [{ p: 0, c: [220, 38, 38] }, { p: 0.5, c: [239, 68, 68] }, { p: 0.5, c: [239, 68, 68] }, { p: 1, c: [255, 42, 85] }]
  };
  /* 粒子参数：count 目标密度、speed 基准流速（px/s）、tint 粒子 RGB 色调 */
  const PRIORITY_PARTICLES = {
    low: { count: 0, speed: 0, tint: [255, 255, 255] },
    medium: { count: 26, speed: 22, tint: [255, 255, 255] },
    high: { count: 34, speed: 30, tint: [255, 240, 200] },
    urgent: { count: 44, speed: 42, tint: [255, 214, 224] }
  };
  const PRIORITY_PARTICLE_MAX = 44;     // 粒子池上限（各档 count 最大值）
  const PRIORITY_TRACK_H = 12;          // 轨道高度
  const PRIORITY_THUMB = 26;            // 滑块直径
  const PRIORITY_EDGE_FADE = 16;        // 距填充右端多少 px 内粒子平滑淡出
  const PRIORITY_TWEEN_MS = 480;        // 档位间位移/色彩过渡时长
  const PRIORITY_REDUCED_MS = 120;      // prefers-reduced-motion 下的过渡时长
  const PRIORITY_DRAG_THRESHOLD = 4;    // 位移超过该 px 才由「点击意图」切换为实时拖拽
  const PRIORITY_ARC_DELAY = 0.55;      // 电弧随填充推进点亮：p 越过该比例后渐显
  const PRIORITY_ARC_PAD = 16;          // 电弧画布紧贴轨道四周的 16px 外缘跃弧与光晕余量
  const PRIORITY_ARC_H = PRIORITY_TRACK_H + PRIORITY_ARC_PAD * 2; // 44px（与 .qsbt-ps 等高，轨道居中于 y∈[16,28]）
  const PRIORITY_ARC_MARGIN = PRIORITY_ARC_PAD;
  const PRIORITY_ARC_OUT_MIN = 2;       // 贴壁弓形跃弧外扩峰值下限（px）
  const PRIORITY_ARC_OUT_MAX = 5;       // 贴壁弓形跃弧外扩峰值上限（px，紧凑贴肉不散乱）
  const PRIORITY_ARC_MIN_OUTER = 3;     // 外缘跃弧最少常驻段数（同屏常驻 3~4 段覆盖上/下缘与左端圆弧）
  const PRIORITY_ARC_LIFE_MIN = 55;     // 单段电弧最短刷新时长（ms）
  const PRIORITY_ARC_LIFE_MAX = 100;    // 单段电弧最长刷新时长（ms）
  const PRIORITY_ARC_ZONES = ['top', 'bottom', 'cap', 'any'];
  const PRIORITY_ARC_GOLD_CORES = [[253, 224, 71], [255, 224, 102]]; // #FDE047 / #FFE066 炽金热芯（白底不翻车）

  function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

  /* 位置 p → 最近档位（停靠点 0 / 1/3 / 2/3 / 1） */
  function snapPriorityLevel(p) {
    return PRIORITY_LEVELS[Math.round(clamp01(p) * 3)] || 'low';
  }

  /* p → 档位间连续插值状态：渐变 stops（位置+颜色）、粒子密度/流速/色调 */
  function levelMixAt(p) {
    const x = clamp01(p) * 3;
    const i = Math.min(2, Math.floor(x));
    const t = x - i;
    const ga = PRIORITY_GRADIENTS[PRIORITY_LEVELS[i]];
    const gb = PRIORITY_GRADIENTS[PRIORITY_LEVELS[i + 1]];
    const stops = ga.map((s, k) => ({
      p: s.p + (gb[k].p - s.p) * t,
      c: s.c.map((v, ch) => Math.round(v + (gb[k].c[ch] - v) * t))
    }));
    const pa = PRIORITY_PARTICLES[PRIORITY_LEVELS[i]];
    const pb = PRIORITY_PARTICLES[PRIORITY_LEVELS[i + 1]];
    return {
      index: i,
      t,
      stops,
      count: pa.count + (pb.count - pa.count) * t,
      speed: pa.speed + (pb.speed - pa.speed) * t,
      tint: pa.tint.map((v, ch) => Math.round(v + (pb.tint[ch] - v) * t))
    };
  }

  /* cubic-bezier(0.22, 1, 0.36, 1) 采样：牛顿迭代解 x(t) 后取 y(t) */
  function priorityEase(x) {
    const x1 = 0.22, x2 = 0.36, y1 = 1, y2 = 1;
    const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
    const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
    const px = clamp01(x);
    const sampleX = t => ((ax * t + bx) * t + cx) * t;
    const sampleY = t => ((ay * t + by) * t + cy) * t;
    const sampleDX = t => (3 * ax * t + 2 * bx) * t + cx;
    let t = px;
    for (let i = 0; i < 8; i++) {
      const err = sampleX(t) - px;
      if (Math.abs(err) < 1e-5) break;
      const d = sampleDX(t);
      if (Math.abs(d) < 1e-6) break;
      t -= err / d;
    }
    return sampleY(Math.max(0, Math.min(1, t)));
  }

  /* ── 紧急档外置环绕电弧几何：沿胶囊外周长（下缘 → 左端半圆弧 → 上缘）连续参数化 ──
     s ∈ [0, totalLen] 为外轮廓弧长，n ≥ 0 为向外法向距离；轨道在 44px 画布中居中于 y∈[16,28]。 */
  function capsuleContourPoint(s, n, endX) {
    const r = PRIORITY_TRACK_H / 2;           // 6
    const edgeL = Math.max(16, endX - r);
    const capLen = Math.PI * r;
    const totalLen = edgeL * 2 + capLen;
    const cs = s < 0 ? 0 : s > totalLen ? totalLen : s;
    const ox = PRIORITY_ARC_MARGIN;           // 16
    const cy = PRIORITY_ARC_PAD + r;          // 22
    let x, y, nx, ny;
    if (cs < edgeL) {
      x = endX - cs; y = cy + r; nx = 0; ny = 1;
    } else if (cs <= edgeL + capLen) {
      const ang = Math.PI * 0.5 + (cs - edgeL) / r;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      x = r + r * ca; y = cy + r * sa; nx = ca; ny = sa;
    } else {
      x = r + (cs - edgeL - capLen); y = cy - r; nx = 0; ny = -1;
    }
    return { x: ox + x + nx * n, y: y + ny * n, nx, ny };
  }

  /* 贴壁“弓形跃弧”生成（严禁任何向外自由伸出的分叉/尖刺）：
     - 起止点严格锚定在胶囊外轮廓边缘 n = 0，覆盖上缘、下缘与左端圆弧；
     - 中间以高频锯齿向外跃起，外扩峰值严格控制在 2~5px（紧凑贴肉、不散乱）。 */
  function buildUrgentArc(endX, opts) {
    const o = opts || {};
    const rng = typeof o.rng === 'function' ? o.rng : Math.random;
    const zone = o.zone || 'any';
    const r = PRIORITY_TRACK_H / 2;
    const edgeL = Math.max(16, endX - r);
    const capLen = Math.PI * r;
    const totalLen = edgeL * 2 + capLen;

    const minSpan = Math.min(62, totalLen * 0.18);
    const maxSpan = Math.min(108, totalLen * 0.34);
    const span = minSpan + rng() * Math.max(6, maxSpan - minSpan);
    const maxS0 = Math.max(0, totalLen - span);
    let s0;
    if (zone === 'cap') {
      /* 100% 跨越左端半圆弧 [edgeL, edgeL + capLen] */
      const target = edgeL - span * (0.26 + 0.32 * rng());
      s0 = Math.max(0, Math.min(maxS0, target));
    } else if (zone === 'top') {
      const lo = Math.min(maxS0, edgeL + capLen + 4);
      s0 = lo + rng() * Math.max(0, maxS0 - lo);
    } else if (zone === 'bottom') {
      const hi = Math.max(0, Math.min(maxS0, edgeL - 4 - span));
      s0 = rng() * hi;
    } else {
      s0 = rng() * maxS0;
    }
    const s1 = Math.min(totalLen, s0 + span);

    const depth = span < 50 ? 3 : 4;          // 16 段高频锯齿（~4~6.8px/折点）
    const segCount = 1 << depth;
    const roughness = 0.72 + rng() * 0.08;
    const peakCap = 2.6 + rng() * (PRIORITY_ARC_OUT_MAX - 2.6); // 2.6~5px 紧凑贴肉跃起
    const nodes = new Array(segCount + 1);
    nodes[0] = { s: s0, n: 0 };               // 起点严格锚定 n = 0
    nodes[segCount] = { s: s1, n: 0 };        // 终点严格锚定 n = 0

    const baseAmp = 1.9 + rng() * 1.1;
    const subdivide = (lo, hi, level, amp, prefSign) => {
      if (hi - lo <= 1) return;
      const mid = (lo + hi) >> 1;
      const sA = nodes[lo].s, sB = nodes[hi].s, ds = sB - sA;
      const nA = nodes[lo].n, nB = nodes[hi].n;
      const midS = Math.max(
        sA + ds * 0.22,
        Math.min(sB - ds * 0.22, (sA + sB) * 0.5 + (rng() - 0.5) * ds * 0.3)
      );
      let nVal;
      if (level === 0) {
        /* 顶层抬至紧凑外侧平台（1.7~3.1px），避免形成大拱三角 */
        nVal = 1.7 + rng() * 1.4;
      } else {
        const sign = rng() < 0.74 ? prefSign : -prefSign;
        const mag = (0.5 + 0.5 * rng()) * amp;
        const shelf = level === 1 ? 0.55 : 0.18;
        nVal = (nA + nB) * 0.5 + sign * mag + shelf;
      }
      nodes[mid] = { s: midS, n: nVal };
      const nextAmp = amp * roughness;
      const nextSign = level === 0 ? (rng() < 0.5 ? 1 : -1) : -prefSign;
      subdivide(lo, mid, level + 1, nextAmp, nextSign);
      subdivide(mid, hi, level + 1, nextAmp, -nextSign);
    };
    subdivide(0, segCount, 0, baseAmp, rng() < 0.5 ? 1 : -1);

    let minN = 0, maxN = 0, peakIdx = segCount >> 1;
    for (let i = 1; i < segCount; i++) {
      /* 紧邻端点的第 1 / 倒数第 1 折点略作过渡，其余严格落在外侧 [0.15, peakCap] 紧贴轮廓 */
      const localCap = (i === 1 || i === segCount - 1) ? Math.min(peakCap, 2.3) : peakCap;
      const clamped = Math.max(0.15, Math.min(localCap, nodes[i].n));
      nodes[i].n = clamped;
      if (clamped < minN) minN = clamped;
      if (clamped > maxN) { maxN = clamped; peakIdx = i; }
    }
    if (maxN < PRIORITY_ARC_OUT_MIN) {
      const ti = Math.max(2, Math.min(segCount - 2, peakIdx));
      nodes[ti].n = 2.4 + rng() * (peakCap - 2.4);
      maxN = nodes[ti].n;
    }

    const pts = nodes.map(nd => {
      const pt = capsuleContourPoint(nd.s, nd.n, endX);
      return [pt.x, pt.y];
    });
    const coreRgb = PRIORITY_ARC_GOLD_CORES[rng() < 0.55 ? 0 : 1]; // #FDE047 / #FFE066
    const coreWidth = Number((0.85 + rng() * 0.15).toFixed(2));
    return { kind: 'outer', zone, pts, depth, segCount, span, startN: nodes[0].n, endN: nodes[segCount].n, minN, maxN, endX, coreRgb, coreWidth };
  }

  /* 3D 斜向跨面缠绕弧：起点在上缘外侧 1~3px，斜跨红色胶囊正面连接至下缘外侧 1~3px，
     营造电流螺旋缠绕能量条外周的立体错觉（无自由分叉）。 */
  function buildDiagonalWrapArc(endX, opts) {
    const o = opts || {};
    const rng = typeof o.rng === 'function' ? o.rng : Math.random;
    const ox = PRIORITY_ARC_MARGIN;
    const topEdgeY = PRIORITY_ARC_PAD;                        // 16
    const botEdgeY = PRIORITY_ARC_PAD + PRIORITY_TRACK_H;     // 28
    const minX = 16;
    const maxX = Math.max(minX + 26, endX - 10);
    const slant = (rng() < 0.5 ? 1 : -1) * (18 + rng() * 28); // 斜跨 18~46px
    const loStart = slant > 0 ? minX : Math.min(maxX, minX - slant);
    const hiStart = slant > 0 ? Math.max(minX, maxX - slant) : maxX;
    const sx = loStart + rng() * Math.max(1, hiStart - loStart);
    const ex = Math.max(minX, Math.min(maxX, sx + slant));
    const topOut = 1 + rng() * 2;                             // 上缘外侧 1~3px
    const botOut = 1 + rng() * 2;                             // 下缘外侧 1~3px
    const topFirst = rng() < 0.5;
    const x0 = ox + (topFirst ? sx : ex);
    const y0 = topFirst ? (topEdgeY - topOut) : (botEdgeY + botOut);
    const x1 = ox + (topFirst ? ex : sx);
    const y1 = topFirst ? (botEdgeY + botOut) : (topEdgeY - topOut);

    const depth = 3;                                          // 8 段尖锐高频斜跨折线
    const segCount = 1 << depth;
    const pts = new Array(segCount + 1);
    pts[0] = [x0, y0];
    pts[segCount] = [x1, y1];
    const roughness = 0.72;
    const sub = (lo, hi, amp, prefSign) => {
      if (hi - lo <= 1) return;
      const mid = (lo + hi) >> 1;
      const ax = pts[lo][0], ay = pts[lo][1];
      const bx = pts[hi][0], by = pts[hi][1];
      const dx = bx - ax, dy = by - ay;
      const len = Math.hypot(dx, dy) || 1;
      const px = -dy / len, py = dx / len;
      const sign = rng() < 0.75 ? prefSign : -prefSign;
      const off = sign * (0.45 + 0.55 * rng()) * amp;
      pts[mid] = [
        (ax + bx) * 0.5 + px * off,
        Math.max(4, Math.min(PRIORITY_ARC_H - 4, (ay + by) * 0.5 + py * off))
      ];
      sub(lo, mid, amp * roughness, -sign);
      sub(mid, hi, amp * roughness, sign);
    };
    sub(0, segCount, 2.2 + rng() * 1.1, rng() < 0.5 ? 1 : -1);

    const coreRgb = PRIORITY_ARC_GOLD_CORES[rng() < 0.55 ? 0 : 1];
    const coreWidth = Number((0.85 + rng() * 0.15).toFixed(2));
    return { kind: 'wrap', pts, depth, segCount, topOut, botOut, endX, coreRgb, coreWidth };
  }

  /* 创建四档优先级进度条。mount 为挂载容器；value 为初始档位（组件自身默认
     low，业务侧显式传入当前值实现无动画落位）；onChange(level, value) 在逻辑
     档位提交时同步回调；返回 { el, getValue, setValue, refresh, destroy }。 */
  function createPrioritySlider(options) {
    const opts = options || {};
    const mount = opts.mount;
    if (!mount || typeof mount.appendChild !== 'function') return null;
    const onChange = typeof opts.onChange === 'function' ? opts.onChange : null;
    const levelValue = lv => (opts.valueByLevel && opts.valueByLevel[lv]) || PRIORITY_VALUE_BY_LEVEL[lv];

    const startLevel = PRIORITY_LEVELS.includes(opts.value) ? opts.value : 'low';
    const root = document.createElement('div');
    root.className = 'qsbt-ps';
    root.setAttribute('data-level', startLevel);
    /* 电弧画布在 DOM 中位于滑块之下：白色滑块层级永远高于电弧，不被红线糊住 */
    root.innerHTML = `
      <div class="qsbt-ps-track"><canvas class="qsbt-ps-canvas"></canvas></div>
      <canvas class="qsbt-ps-arc-canvas"></canvas>
      <div class="qsbt-ps-thumb" role="slider" tabindex="0" aria-label="优先级" aria-valuemin="0" aria-valuemax="3" aria-valuenow="${PRIORITY_LEVELS.indexOf(startLevel)}" aria-valuetext="${PRIORITY_LABELS[startLevel]}"></div>`;
    mount.appendChild(root);

    const track = root.querySelector('.qsbt-ps-track');
    const canvas = root.querySelector('.qsbt-ps-canvas');
    const thumb = root.querySelector('.qsbt-ps-thumb');
    const arcCanvas = root.querySelector('.qsbt-ps-arc-canvas');

    const thumbR = PRIORITY_THUMB / 2;
    let destroyed = false;
    let committedLevel = startLevel;
    let p = PRIORITY_STOPS[Math.max(0, PRIORITY_LEVELS.indexOf(startLevel))];
    let tween = null;          // { from, to, startMs, dur }
    let dragging = false;
    let pending = null;        // pointerdown 后未超阈值的「点击意图」
    let W = 240;
    let ctx = null;
    let layerAlpha = startLevel === 'low' ? 0 : 1;   // 粒子层整体透明度
    let arcAlpha = 0;          // 电弧亮度（独立 lerp，防进出紧急档跳变闪断）
    let clockMs = 0;
    let lastRaw = null;
    let arcCtx = null;
    let arcSlots = null;
    let arcCanvasDirty = false;
    let arcStaticDrawn = false;
    let running = false;
    let frameId = 0;
    let paused = false;
    let ro = null;
    let io = null;
    let mqReduce = null;
    try { mqReduce = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null; } catch (e) { mqReduce = null; }
    const reduced = () => { try { return !!(mqReduce && mqReduce.matches); } catch (e) { return false; } };

    const particles = [];
    for (let i = 0; i < PRIORITY_PARTICLE_MAX; i++) {
      particles.push({ on: false, x: 0, y0: 6, r: 2, a: 0.4, phase: 0, tw: 1, vx: 1, fade: 0 });
    }

    const usable = () => Math.max(1, W - thumbR * 2);
    const xOf = pv => thumbR + clamp01(pv) * usable();
    const posFromClientX = clientX => {
      let left = 0, width = W;
      try {
        const rect = root.getBoundingClientRect ? root.getBoundingClientRect() : null;
        if (rect) { left = rect.left || 0; width = rect.width || W; }
      } catch (e) { /* 桩环境无几何信息 */ }
      return clamp01(((clientX || 0) - left - thumbR) / Math.max(1, width - thumbR * 2));
    };

    function reducedDur() { return reduced() ? PRIORITY_REDUCED_MS : PRIORITY_TWEEN_MS; }

    function measure(overrideW) {
      if (destroyed) return;
      let w = typeof overrideW === 'number' && overrideW > 0 ? overrideW : 0;
      if (!w) {
        try {
          const layoutW = track ? (track.clientWidth || track.offsetWidth || 0) : 0;
          const rectW = track && track.getBoundingClientRect ? (track.getBoundingClientRect().width || 0) : 0;
          /* 弹窗入场动画 qsbtRise 含 transform:scale(.985) 会令 getBoundingClientRect 偏小 3~4px；
             检测到缩放差时优先采用未缩放布局宽度，消除满档滑块右侧露出灰底尾巴 */
          w = (layoutW > 0 && (!rectW || Math.abs(rectW - layoutW) > 1)) ? layoutW : (rectW || layoutW);
        } catch (e) { w = 0; }
      }
      W = w > 0 ? Math.max(60, w) : 240;
      const dpr = Math.min((typeof devicePixelRatio === 'number' && devicePixelRatio > 0) ? devicePixelRatio : 1, 2);
      if (canvas) {
        canvas.width = Math.max(1, Math.round(W * dpr));
        canvas.height = Math.max(1, Math.round(PRIORITY_TRACK_H * dpr));
      }
      ctx = canvas && typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
      if (ctx && typeof ctx.setTransform === 'function') ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (arcCanvas) {
        arcCanvas.width = Math.max(1, Math.round((W + PRIORITY_ARC_MARGIN * 2) * dpr));
        arcCanvas.height = Math.max(1, Math.round(PRIORITY_ARC_H * dpr));
      }
      arcCtx = arcCanvas && typeof arcCanvas.getContext === 'function' ? arcCanvas.getContext('2d') : null;
      if (arcCtx && typeof arcCtx.setTransform === 'function') arcCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      arcCanvasDirty = false;
      if (arcCtx && arcAlpha > 0.02) {   // 紧急档下重测尺寸后立即重绘，防止电弧丢失
        const isRed = reduced();
        initArcSlots(clockMs, isRed);
        drawArcs(isRed ? 0.92 : arcAlpha, clockMs, isRed);
        arcCanvasDirty = true;
      }
      applyVisual();
    }

    function applyVisual() {
      if (destroyed) return;
      if (thumb) thumb.style.transform = `translateX(${xOf(p)}px)`;
      drawFrame(clockMs / 1000);
    }

    function drawFrame(timeSec) {
      if (!ctx || destroyed) return;
      const rawFill = xOf(p);
      /* 接近满档（p > 0.95）时填充平滑延伸至右端 W，彻底消除白色滑块右缘亚像素灰边 */
      const fillW = p > 0.95 ? rawFill + (W - rawFill) * ((p - 0.95) / 0.05) : rawFill;
      ctx.clearRect(0, 0, W, PRIORITY_TRACK_H);
      if (fillW < 0.5) return;
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, fillW, PRIORITY_TRACK_H);
      ctx.clip();
      const mix = levelMixAt(p);
      /* 渐变跨度跟填充宽：33% 宽即完整呈现青绿→蔚蓝，66% 宽即完整呈现鎏金三段 */
      const grad = ctx.createLinearGradient(0, 0, Math.max(fillW, 1), 0);
      mix.stops.forEach(s => grad.addColorStop(clamp01(s.p), `rgb(${s.c[0]},${s.c[1]},${s.c[2]})`));
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, fillW, PRIORITY_TRACK_H);
      if (layerAlpha > 0.01) {
        const tintCss = `rgb(${mix.tint[0]},${mix.tint[1]},${mix.tint[2]})`;
        for (const pt of particles) {
          if (!pt.on || pt.fade <= 0.01) continue;
          const edge = Math.max(0, Math.min(1, (fillW - pt.x) / PRIORITY_EDGE_FADE));
          const y = Math.max(pt.r, Math.min(PRIORITY_TRACK_H - pt.r, pt.y0 + Math.sin(timeSec * 1.1 + pt.phase) * 1.4));
          const a = pt.a * pt.fade * layerAlpha * edge * (0.78 + 0.22 * Math.sin(timeSec * pt.tw * 2 + pt.phase));
          if (a <= 0.01) continue;
          ctx.globalAlpha = Math.max(0, Math.min(1, a));
          ctx.fillStyle = tintCss;
          ctx.beginPath();
          ctx.arc(pt.x, y, pt.r, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.globalAlpha = 1;
      }
      ctx.restore();
    }

    function updateParticles(dt, timeSec) {
      if (!ctx) return;   // 无 2D 上下文（Node 桩环境）不做粒子模拟，避免空转帧
      const mix = levelMixAt(p);
      const target = Math.round(mix.count);
      const speedPx = mix.speed;
      const right = xOf(p);
      for (let i = 0; i < particles.length; i++) {
        const pt = particles[i];
        const want = i < target;
        if (!pt.on && want) {
          pt.on = true;
          pt.x = -Math.random() * 10;
          pt.y0 = 3 + Math.random() * (PRIORITY_TRACK_H - 6);
          pt.r = 1 + Math.random() * 2;
          pt.a = 0.2 + Math.random() * 0.4;
          pt.phase = Math.random() * Math.PI * 2;
          pt.tw = 0.6 + Math.random() * 1.2;
          pt.vx = 0.6 + Math.random() * 0.8;
          pt.fade = 0;
        } else if (pt.on && !want) {
          pt.fade -= dt * 2.4;              // 档位降密度：原粒子平滑淡出消散
          if (pt.fade <= 0) { pt.on = false; continue; }
        }
        if (!pt.on) continue;
        if (pt.fade < 1) pt.fade = Math.min(1, pt.fade + dt * 1.7);   // 渐显缓起（Ease-in）
        pt.x += pt.vx * speedPx * dt;
        if (pt.x > right + 2) pt.x = -Math.random() * 6;              // 右端滑块处消散后左侧循环重生
      }
    }

    /* ── 紧急档外置 3D 环绕电弧池（3~4 段外缘弓形跃弧 + 1 机动斜跨缠绕弧，三层炽金电浆 source-over）── */
    const arcEndX = () => Math.max(PRIORITY_TRACK_H / 2 + 16, xOf(p) - 2);

    function spawnSlotArc(slot, nowMs, curEndX, staggerMs) {
      const life = PRIORITY_ARC_LIFE_MIN + Math.random() * (PRIORITY_ARC_LIFE_MAX - PRIORITY_ARC_LIFE_MIN);
      const offset = staggerMs || 0;
      slot.active = true;
      slot.bornMs = nowMs - offset;
      slot.lifeMs = life;
      slot.endMs = slot.bornMs + life;
      slot.peak = 0.9 + Math.random() * 0.1;
      slot.seed = Math.random() * Math.PI * 2;
      slot.arc = slot.zone === 'wrap'
        ? buildDiagonalWrapArc(curEndX)
        : buildUrgentArc(curEndX, { zone: slot.zone });
    }

    function initArcSlots(nowMs, isStatic) {
      const curEndX = arcEndX();
      /* 4 个外缘槽（top / bottom / cap / any）常驻 3~4 段 + 第 5 个机动斜向跨面缠绕槽（wrap） */
      const zones = PRIORITY_ARC_ZONES.concat('wrap');
      arcSlots = zones.map((zone, i) => {
        const slot = { zone, active: false, bornMs: nowMs, lifeMs: 80, endMs: nowMs, peak: 0.94, seed: i * 1.9, arc: null };
        if (isStatic) {
          if (zone !== 'any') {
            spawnSlotArc(slot, nowMs, curEndX, 0);
            slot.peak = 0.92;
          }
        } else if (zone === 'wrap') {
          /* 斜跨缠绕槽偶发显现，初期错峰待命或立即闪现 */
          if (Math.random() < 0.55) spawnSlotArc(slot, nowMs, curEndX, 12);
          else { slot.active = false; slot.endMs = nowMs + 45 + Math.random() * 75; }
        } else {
          spawnSlotArc(slot, nowMs, curEndX, i * 18);
        }
        return slot;
      });
    }

    function updateArcSlots(nowMs) {
      if (!arcSlots) initArcSlots(nowMs, false);
      const curEndX = arcEndX();
      for (let i = 0; i < arcSlots.length; i++) {
        const slot = arcSlots[i];
        const staleWidth = slot.arc && Math.abs(curEndX - slot.arc.endX) > 10;
        if (slot.zone === 'wrap') {
          /* 机动斜跨缠绕槽：偶发生成跨面立体电弧，熄灭后短暂休眠避免画面过密 */
          if (nowMs >= slot.endMs || (slot.active && staleWidth)) {
            if (!staleWidth && slot.active) {
              slot.active = false;
              slot.endMs = nowMs + 55 + Math.random() * 115;
            } else {
              spawnSlotArc(slot, nowMs, curEndX, 0);
            }
          }
          continue;
        }
        if (!slot.arc || nowMs >= slot.endMs || staleWidth) {
          let aliveOuter = 0;
          for (let j = 0; j < arcSlots.length; j++) {
            if (j !== i && arcSlots[j].zone !== 'wrap' && arcSlots[j].active && nowMs < arcSlots[j].endMs) aliveOuter++;
          }
          /* 仅第 4 外缘槽（any）允许短暂休眠，保证上缘 / 下缘 / 左端圆弧常驻 3~4 段 */
          if (!staleWidth && slot.zone === 'any' && slot.active && aliveOuter >= PRIORITY_ARC_MIN_OUTER && Math.random() < 0.35) {
            slot.active = false;
            slot.endMs = nowMs + 22 + Math.random() * 38;
          } else {
            spawnSlotArc(slot, nowMs, curEndX, 0);
          }
        }
      }
      /* 硬守卫：外缘跃弧始终 ≥3 段（3~4 段错峰常驻） */
      let outerCount = 0;
      for (let i = 0; i < arcSlots.length; i++) if (arcSlots[i].zone !== 'wrap' && arcSlots[i].active) outerCount++;
      for (let i = 0; i < arcSlots.length && outerCount < PRIORITY_ARC_MIN_OUTER; i++) {
        if (arcSlots[i].zone !== 'wrap' && !arcSlots[i].active) {
          spawnSlotArc(arcSlots[i], nowMs, curEndX, 0);
          outerCount++;
        }
      }
    }

    /* 端点平滑渐隐描边：两端 2 段按透明度递减融入轨道边缘，中段连续描边保留锐利 miter 折角 */
    function strokeFadedArc(pts, alpha, lw, blur, shadowCol, rgb, alphaScale) {
      const n = pts.length;
      if (n < 2) return;
      const emit = (fromIdx, toIdx, mul) => {
        const a = clamp01(alpha * alphaScale * mul);
        if (a <= 0.015) return;
        arcCtx.shadowColor = shadowCol;
        arcCtx.shadowBlur = blur;
        arcCtx.lineWidth = lw;
        arcCtx.strokeStyle = `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a.toFixed(3)})`;
        arcCtx.beginPath();
        for (let i = fromIdx; i <= toIdx; i++) {
          if (i === fromIdx) arcCtx.moveTo(pts[i][0], pts[i][1]);
          else arcCtx.lineTo(pts[i][0], pts[i][1]);
        }
        arcCtx.stroke();
      };
      if (n <= 5) {
        emit(0, n - 1, 1);
        return;
      }
      emit(0, 1, 0.25);
      emit(1, 2, 0.65);
      emit(2, n - 3, 1);
      emit(n - 3, n - 2, 0.65);
      emit(n - 2, n - 1, 0.25);
    }

    function drawArcs(baseAlpha, nowMs, isStatic) {
      if (!arcCtx || destroyed || baseAlpha <= 0.02 || !arcSlots) return;
      const cw = W + PRIORITY_ARC_MARGIN * 2;
      arcCtx.clearRect(0, 0, cw, PRIORITY_ARC_H);

      const items = [];
      for (let i = 0; i < arcSlots.length; i++) {
        const slot = arcSlots[i];
        if (!slot.active || !slot.arc) continue;
        let a;
        if (isStatic) {
          a = clamp01(baseAlpha * slot.peak);
        } else {
          const age = clamp01((nowMs - slot.bornMs) / Math.max(1, slot.lifeMs));
          const env = age < 0.08
            ? 0.88 + 0.12 * (age / 0.08)
            : (age > 0.86 ? 0.92 - 0.36 * ((age - 0.86) / 0.14) : 0.92 + 0.08 * Math.sin(age * 24 + slot.seed));
          a = clamp01(baseAlpha * slot.peak * env);
        }
        if (a <= 0.02) continue;
        items.push({ arc: slot.arc, a });
      }
      if (!items.length) return;

      /* 三层高温电浆配色（正常 source-over 合成，白底既无血丝感也无白芯空心管） */
      arcCtx.save();
      arcCtx.globalCompositeOperation = 'source-over';
      arcCtx.lineJoin = 'miter';
      arcCtx.miterLimit = 2.4;
      arcCtx.lineCap = 'round';

      /* 第 1 层：底层赤红光晕（rgba(255, 23, 68, 0.5), lineWidth: 4.5, shadowBlur: 7） */
      for (let i = 0; i < items.length; i++) {
        const { arc, a } = items[i];
        strokeFadedArc(arc.pts, a, 4.5, 7, 'rgba(255,23,68,0.75)', [255, 23, 68], 0.5);
      }

      /* 第 2 层：中层高饱和霓虹红主干（#FF1744, lineWidth: 2.0） */
      for (let i = 0; i < items.length; i++) {
        const { arc, a } = items[i];
        strokeFadedArc(arc.pts, a, 2.0, 0, 'rgba(255,23,68,0)', [255, 23, 68], 0.96);
      }

      /* 第 3 层：顶层极细炽金热芯（#FDE047 / #FFE066, lineWidth: 0.85~1.0） */
      for (let i = 0; i < items.length; i++) {
        const { arc, a } = items[i];
        strokeFadedArc(arc.pts, a, arc.coreWidth, 0, 'rgba(253,224,71,0)', arc.coreRgb, 0.98);
      }
      arcCtx.restore();
    }

    function tick(rawNow) {
      let dt = 0.0167;
      if (typeof rawNow === 'number' && rawNow > 0 && lastRaw != null) {
        dt = Math.max(0, Math.min(0.05, (rawNow - lastRaw) / 1000));
      }
      lastRaw = typeof rawNow === 'number' && rawNow > 0 ? rawNow : null;
      clockMs += dt * 1000;
      const timeSec = clockMs / 1000;

      let tweenActive = false;
      if (tween) {
        const t = Math.max(0, Math.min(1, (clockMs - tween.startMs) / tween.dur));
        p = tween.from + (tween.to - tween.from) * priorityEase(t);
        if (t >= 1) { p = tween.to; tween = null; } else tweenActive = true;
      }

      if (thumb) thumb.style.transform = `translateX(${xOf(p)}px)`;
      const reduce = reduced();
      const targetCount = reduce ? 0 : Math.round(levelMixAt(p).count);
      const layerTarget = targetCount > 0 ? 1 : 0;

      if (ctx) {
        layerAlpha += (layerTarget - layerAlpha) * Math.min(1, dt * 4.5);
        if (layerAlpha < 0.005) layerAlpha = 0;
        if (layerAlpha > 0.995) layerAlpha = 1;
        updateParticles(dt, timeSec);
        drawFrame(timeSec);
      } else {
        /* Node 桩环境：无 2D 上下文时跳过逐帧模拟，状态直达目标，动画帧即停 */
        layerAlpha = layerTarget;
      }

      /* 电弧独立衰减：目标 = 已提交紧急档且非拖拽中，随填充推进点亮，退出自然熄灭 */
      const arcTarget = (committedLevel === 'urgent' && !dragging)
        ? clamp01((p - PRIORITY_ARC_DELAY) / (1 - PRIORITY_ARC_DELAY))
        : 0;
      if (ctx) {
        arcAlpha += (arcTarget - arcAlpha) * Math.min(1, dt * 6);
        if (arcAlpha < 0.005) arcAlpha = 0;
        if (arcAlpha > 0.995) arcAlpha = 1;
        if (reduce) {
          /* reduced-motion：静态外缘环绕跃弧与斜跨缠绕弧，不游走不闪烁 */
          if (arcTarget > 0.02 && !arcStaticDrawn) {
            initArcSlots(clockMs, true);
            drawArcs(0.9, clockMs, true);
            arcStaticDrawn = true;
            arcCanvasDirty = true;
          } else if (arcTarget <= 0.02 && arcStaticDrawn) {
            arcCtx.clearRect(0, 0, W + PRIORITY_ARC_MARGIN * 2, PRIORITY_ARC_H);
            arcSlots = null;
            arcStaticDrawn = false;
            arcCanvasDirty = false;
          }
        } else if (arcAlpha > 0.02) {
          /* 3~4 段外缘跃弧 + 1 机动斜跨缠绕弧错峰刷新（55~100ms），杜绝空窗帧 */
          updateArcSlots(clockMs);
          drawArcs(arcAlpha, clockMs, false);
          arcCanvasDirty = true;
        } else if (arcCanvasDirty && arcTarget <= 0) {
          arcCtx.clearRect(0, 0, W + PRIORITY_ARC_MARGIN * 2, PRIORITY_ARC_H);
          arcSlots = null;
          arcCanvasDirty = false;
        }
      } else {
        arcAlpha = arcTarget;
      }

      /* 停止条件：p 已到位且粒子层/电弧均归零（无 ctx 时特效视为不活跃） */
      const particleActive = ctx ? (targetCount > 0 || layerAlpha > 0.01) : false;
      const arcActive = ctx ? (arcTarget > 0 || arcAlpha > 0.01) : false;
      return tweenActive || dragging || particleActive || arcActive;
    }

    const rafFn = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn => setTimeout(fn, 16));
    const cancelFn = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : (id => clearTimeout(id));

    function schedule() {
      if (destroyed || paused || running) return;
      running = true;
      frameId = rafFn(step);
    }

    function step(rawNow) {
      running = false;
      frameId = 0;
      if (destroyed || paused) return;
      if (tick(rawNow)) schedule();
    }

    function commit(level, opts2) {
      const lv = PRIORITY_LEVELS.includes(level) ? level : 'low';
      const changed = lv !== committedLevel;
      committedLevel = lv;
      try { root.setAttribute('data-level', lv); } catch (e) { }
      if (thumb) {
        try { thumb.setAttribute('aria-valuenow', String(PRIORITY_LEVELS.indexOf(lv))); } catch (e) { }
        try { thumb.setAttribute('aria-valuetext', PRIORITY_LABELS[lv]); } catch (e) { }
      }
      if (changed || (opts2 && opts2.force)) {
        const value = levelValue(lv);
        if (onChange) { try { onChange(lv, value); } catch (e) { } }
        try {
          if (typeof root.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
            root.dispatchEvent(new CustomEvent('qsbt-priority-change', { detail: { level: lv, value }, bubbles: true, composed: true }));
          }
        } catch (e) { /* 桩环境无 CustomEvent */ }
      }
    }

    function tweenTo(level) {
      const idx = PRIORITY_LEVELS.indexOf(level);
      tween = { from: p, to: PRIORITY_STOPS[idx < 0 ? 0 : idx], startMs: clockMs, dur: reducedDur() };
    }

    function jumpTo(level) {
      tween = null;
      p = PRIORITY_STOPS[Math.max(0, PRIORITY_LEVELS.indexOf(level))];
      applyVisual();
    }

    function onPointerDown(e) {
      if (destroyed || paused) return;
      if (e && typeof e.button === 'number' && e.button !== 0) return;
      pending = { x: e ? e.clientX : 0, id: e ? e.pointerId : null };
      dragging = false;
      try { if (typeof root.setPointerCapture === 'function' && e && e.pointerId != null) root.setPointerCapture(e.pointerId); } catch (err) { }
      if (e && e.preventDefault) { try { e.preventDefault(); } catch (err) { } }
    }

    function onPointerMove(e) {
      if (destroyed || paused || !pending) return;
      if (e && pending.id != null && e.pointerId != null && e.pointerId !== pending.id) return;
      const cx = e ? e.clientX : 0;
      if (!dragging) {
        if (Math.abs(cx - pending.x) <= PRIORITY_DRAG_THRESHOLD) return;   // 4px 内仍视为点击意图
        dragging = true;
        tween = null;   // 实时拖拽接管，取消进行中的点击 tween
      }
      p = posFromClientX(cx);   // 拖拽实时预览视觉 f(p)，逻辑档位抬起才提交
      applyVisual();
      schedule();
    }

    function onPointerUp(e) {
      if (destroyed || !pending) return;
      const wasDragging = dragging;
      const clickX = pending.x;
      pending = null;
      try { if (typeof root.releasePointerCapture === 'function' && e && e.pointerId != null) root.releasePointerCapture(e.pointerId); } catch (err) { }
      const level = wasDragging
        ? snapPriorityLevel(p)
        : snapPriorityLevel(posFromClientX(e ? e.clientX : clickX));
      dragging = false;
      commit(level);   // 抬起即提交逻辑值，视觉随后 tween 收敛
      tweenTo(level);
      schedule();
    }

    function onKeyDown(e) {
      if (destroyed || paused) return;
      const key = e && e.key;
      const idx = Math.max(0, PRIORITY_LEVELS.indexOf(committedLevel));
      let lv = null;
      if (key === 'ArrowRight' || key === 'ArrowUp') lv = PRIORITY_LEVELS[Math.min(3, idx + 1)];
      else if (key === 'ArrowLeft' || key === 'ArrowDown') lv = PRIORITY_LEVELS[Math.max(0, idx - 1)];
      else if (key === 'Home') lv = 'low';
      else if (key === 'End') lv = 'urgent';
      else if (key === 'Enter' || key === ' ') lv = PRIORITY_LEVELS[(idx + 1) % 4];   // 无指针设备的循环换档
      else return;
      if (e && e.preventDefault) { try { e.preventDefault(); } catch (err) { } }
      commit(lv);
      tweenTo(lv);
      schedule();
    }

    /* pointerdown 绑定在 44px 根节点上扩大点击热区（滑块本体 pointer-events:none） */
    root.addEventListener('pointerdown', onPointerDown);
    root.addEventListener('pointermove', onPointerMove);
    root.addEventListener('pointerup', onPointerUp);
    root.addEventListener('pointercancel', onPointerUp);
    if (thumb && typeof thumb.addEventListener === 'function') thumb.addEventListener('keydown', onKeyDown);

    if (typeof ResizeObserver === 'function') {
      try {
        ro = new ResizeObserver(entries => {
          if (destroyed) return;
          const cw = entries && entries[0] && entries[0].contentRect ? entries[0].contentRect.width : 0;
          measure(cw);
        });
        ro.observe(track || root);
      } catch (e) { ro = null; }
    }
    if (typeof IntersectionObserver === 'function') {
      try {
        io = new IntersectionObserver(entries => {
          const visible = entries && entries.some(en => en.isIntersecting);
          paused = !visible;
          if (!paused && !destroyed) schedule();
        });
        io.observe(root);
      } catch (e) { io = null; }
    }

    measure();

    return {
      el: root,
      getValue: () => committedLevel,
      setValue(level, opts2) {
        const lv = PRIORITY_LEVELS.includes(level) ? level : 'low';
        const animate = !(opts2 && opts2.animate === false);
        if (lv === committedLevel && !dragging) {
          if (!animate) jumpTo(lv);   // 重挂同步：值未变仅对齐视觉
          return;
        }
        commit(lv, { force: !!(opts2 && opts2.force) });
        if (animate) tweenTo(lv); else jumpTo(lv);
        schedule();
      },
      refresh() { measure(); },
      destroy() {
        if (destroyed) return;
        destroyed = true;
        try { if (frameId) cancelFn(frameId); } catch (e) { }
        frameId = 0;
        try { if (ro && typeof ro.disconnect === 'function') ro.disconnect(); } catch (e) { }
        try { if (io && typeof io.disconnect === 'function') io.disconnect(); } catch (e) { }
        if (thumb && typeof thumb.removeEventListener === 'function') thumb.removeEventListener('keydown', onKeyDown);
        try { if (typeof root.remove === 'function') root.remove(); } catch (e) { }
      },
      get destroyed() { return destroyed; }
    };
  }

  let prioritySliderInst = null;

  function getAuth() {
    const s = gmGet(OPS_SESSION_KEY, null);
    if (!s || !s.token) return null;
    return s;
  }

  function ensureUI() {
    if (!document.body) return;
    if (host && host.isConnected) return;
    host = document.createElement('div');
    host.id = 'qsb-ticket-root';
    host.setAttribute('data-qsbt-ignore', '1');
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483644;pointer-events:none;';
    shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>${STYLE}</style>
      <div id="qsbt-stage"></div>
      <div class="qsbt-toast" id="qsbt-toast"></div>
      <div class="qsbt-progress" id="qsbt-progress"><span class="mini"></span><span id="qsbt-progress-text"></span></div>
      <div class="qsbt-imgview" id="qsbt-imgview" role="dialog" aria-label="附件图片预览" data-a="close-imgview" hidden><img alt="附件图片预览"><span class="cap"></span><button type="button" class="close" data-a="close-imgview" aria-label="关闭预览">${ICONS.close}</button></div>
    `;
    document.documentElement.appendChild(host);
    shadow.addEventListener('click', onClick);
    shadow.addEventListener('change', onChange);
    shadow.addEventListener('input', onInput);
    shadow.addEventListener('paste', onPaste);
    /* 图片预览层按平台惯例支持 Esc 关闭（表单控件不消费 Esc，无误关风险） */
    shadow.addEventListener('keydown', event => {
      if (event && event.key === 'Escape') hideImageView();
    });
    render();
  }

  function render() {
    if (!shadow) return;
    const stage = shadow.querySelector('#qsbt-stage');
    if (!stage) return;
    const oldBody = shadow.querySelector('.qsbt-body');
    const oldScroll = oldBody ? oldBody.scrollTop : 0;
    stage.innerHTML = S.open ? renderOverlay() : '';
    raf(() => {
      if (!shadow) return;
      const body = shadow.querySelector('.qsbt-body');
      if (body && oldScroll) body.scrollTop = oldScroll;
    });
    if (S.open && S.step === 'edit' && S.focusField) {
      const id = S.focusField;
      S.focusField = '';
      raf(() => {
        if (!shadow) return;
        const input = shadow.querySelector('#' + id);
        if (input) { if (input.focus) input.focus(); if (input.select) input.select(); }
      });
    }
    if (S.open && S.step === 'edit') {
      raf(() => {
        if (shadow && S.open && S.step === 'edit') mountPrioritySlider();
      });
    } else if (prioritySliderInst) {
      /* 离开编辑步（关闭/预览/提交）即销毁，杜绝分离 DOM 上的空转动画帧 */
      prioritySliderInst.destroy();
      prioritySliderInst = null;
    }
  }

  /* 编辑步渲染后挂载/复用四档优先级进度条（幂等）。
     重绘时优先把已有实例的节点原样重挂回新 mount（粒子与动效状态不重置）；
     实例不存在（如预览步往返销毁重建）时按当前 #qsbtPriority 值无动画初始化。 */
  function mountPrioritySlider() {
    if (!shadow) return;
    const mount = shadow.querySelector('.qsbt-ps-mount');
    if (!mount) return;
    const hidden = shadow.querySelector('#qsbtPriority');
    const level = PRIORITY_LEVEL_BY_VALUE[(hidden && hidden.value) || ''] || 'low';
    if (prioritySliderInst && !prioritySliderInst.destroyed) {
      if (prioritySliderInst.el.parentElement !== mount) mount.appendChild(prioritySliderInst.el);
      prioritySliderInst.setValue(level, { animate: false });
      prioritySliderInst.refresh();
      return;
    }
    prioritySliderInst = createPrioritySlider({
      mount,
      value: level,
      onChange: lv => {
        /* 逻辑档位提交时立即写回隐藏域（readForm/预览回显/payload 均依赖它） */
        const h = shadow && shadow.querySelector('#qsbtPriority');
        const v = PRIORITY_VALUE_BY_LEVEL[lv];
        if (h && h.value !== v) h.value = v;
      }
    });
  }

  function renderOverlay() {
    return `<div class="qsbt-overlay" role="presentation">
      <section class="qsbt-sheet" role="dialog" aria-modal="true" aria-labelledby="qsbtTitle">
        <header class="qsbt-head">
          <div class="qsbt-logo">${ICONS.ticket}</div>
          <div><h2 id="qsbtTitle">创建运维工单</h2><p>取数宝任务报错自动带入 · 确认后再提交</p></div>
          <button class="qsbt-close" data-a="close" aria-label="关闭">${ICONS.close}</button>
        </header>
        ${renderSteps()}
        <div class="qsbt-body">${renderBody()}</div>
        ${renderFooter()}
      </section>
    </div>`;
  }

  function renderSteps() {
    const order = { loading: 0, edit: 0, preview: 1, submitting: 1, success: 2 };
    const active = order[S.step] || 0;
    const labels = ['填写信息', '确认提交', '创建完成'];
    return `<div class="qsbt-steps">${labels.map((label, i) =>
      `<div class="qsbt-step ${i === active ? 'active' : i < active ? 'done' : ''}"><span class="n">${i < active ? '✓' : i + 1}</span><span>${label}</span></div>` +
      (i < 2 ? '<span class="qsbt-step-line"></span>' : '')
    ).join('')}</div>`;
  }

  function renderBody() {
    const ctx = S.context || {};
    let inner = '';
    if (S.error) inner += `<div class="qsbt-errorbar">${ICONS.alert}<span>${esc(S.error)}</span></div>`;
    if (S.step === 'loading') {
      const loadingInner = S.netFailed
        ? `<div class="qsbt-authfail">当前无法连接运维系统（${esc(OPS_HOST)}），这是网络/内网限制导致，<b>并非脚本代码问题</b>。若在外网请连接公司内网 VPN；若已在公司内网且开着全局代理/外部 VPN，请将运维域名加入直连绕过后点击下方「重试」。</div>`
        : S.authFailed
          ? `<div class="qsbt-authfail">未自动同步到工单系统登录态：请先在新打开的运维系统页签中登录，然后点击下方「重试」再次自动同步。</div>`
          : `<div class="qsbt-loading"><span class="qsbt-spinner"></span><span>正在自动同步运维系统登录态并加载负责人…</span></div>`;
      return inner + renderSource(ctx) + loadingInner;
    }
    if (S.step === 'success') return renderSuccess();
    if (S.step === 'preview' || S.step === 'submitting') return inner + renderPreview();
    return inner + renderSource(ctx) + renderForm();
  }

  function renderSource(ctx) {
    const form = S.form || {};
    const currentConnector = form.connectorName || ctx.connectorName || '';
    const selectedStoreNames = (S.storeCatalog || [])
      .filter(s => (form.storeIds || []).map(String).includes(String(s.id)))
      .map(s => s.name);
    const currentStore = selectedStoreNames.length
      ? selectedStoreNames.join('、')
      : (S.form ? '未选择' : ctx.storeName);
    const hasTask = !!(ctx.planName || currentConnector);
    const title = ctx.planName || currentConnector || '手动创建工单';
    const errCount = (ctx.errorItems && ctx.errorItems.length) || 0;
    const statusTextCur = clean(ctx.rpaStatusText || ctx.dbStatusText || '');
    const failed = /失败|异常/.test(ctx.taskStatusText || '') || /失败|异常/.test(statusTextCur);
    const running = /运行中|待运行|等待/.test(ctx.taskStatusText || statusTextCur);
    const chipClass = failed ? '' : (running ? 'warn' : 'ok');
    const chipText = hasTask ? (failed ? '运行失败' : (statusTextCur || (running ? '执行中' : '任务信息'))) : '手动提单';
    const iconClass = failed ? '' : (running ? 'warn' : 'ok');
    return `<div class="qsbt-source">
      <div class="qsbt-source-icon ${iconClass}">${failed ? ICONS.alert : ICONS.check}</div>
      <div class="qsbt-source-main">
        <div class="qsbt-source-title"><span>${esc(title)}</span><span class="qsbt-chip ${chipClass}">${esc(chipText)}</span>${errCount > 1 ? `<span class="qsbt-chip blue">已抓取 ${errCount} 条报错</span>` : ''}</div>
        <div class="qsbt-source-sub">
          <span>租户 <b>${esc(ctx.tenantName || ctx.tenantId || '未识别')}</b></span>
          ${currentStore ? `<span>店铺 <b>${esc(currentStore)}</b></span>` : ''}
          ${currentConnector ? `<span>连接器 <b>${esc(currentConnector)}</b></span>` : ''}
          ${ctx.errCode ? `<span>错误码 <b>${esc(ctx.errCode)}</b></span>` : ''}
        </div>
      </div>
    </div>`;
  }

  function inferIssueType(ctx) {
    const items = (ctx.errorItems && ctx.errorItems.length) ? ctx.errorItems : [];
    const rpaFailed = items.some(item => item.errCode && String(item.errCode) !== '0000' &&
      (item.errDetail || item.errMessage));
    const dbFailed = items.some(item => /失败|异常/.test(String(item.dbStatus || '')) ||
      /失败|异常/.test(String(item.dbMsg || '')));
    const fileFailed = items.some(item => /异常|失败/.test(String(item.fileCollectionStatus || '')));
    const rowFailed = /失败|异常/.test(String(ctx.taskStatusText || '')) ||
      /失败|异常/.test(String(ctx.rpaStatusText || '')) ||
      /失败|异常/.test(String(ctx.dbStatusText || ''));
    if (!items.length && !rowFailed && !ctx.errMessage) return 'OTHER';
    if (!rpaFailed && dbFailed) return 'DATA_STORAGE_EXCEPTION';
    if (!rpaFailed && !dbFailed && fileFailed) return 'DATA_VALIDATION_EXCEPTION';
    if (rpaFailed) return 'DATA_EXECUTION_EXCEPTION';
    if (/失败|异常/.test(String(ctx.dbStatusText || ''))) return 'DATA_STORAGE_EXCEPTION';
    if (/失败|异常/.test(String(ctx.fileStatusText || ''))) return 'DATA_VALIDATION_EXCEPTION';
    if (rowFailed) return 'DATA_EXECUTION_EXCEPTION';
    return 'OTHER';
  }

  function shortError(ctx) {
    const items = (ctx.errorItems && ctx.errorItems.length) ? ctx.errorItems : [ctx];
    let text = '';
    for (const item of items) {
      if (item.errCode && String(item.errCode) !== '0000' && item.errMessage &&
        !/成功|完成/.test(item.errMessage)) { text = clean(item.errMessage); break; }
    }
    if (!text) {
      const dbItem = items.find(item => /失败|异常/.test(String(item.dbStatus || '')));
      if (dbItem) {
        const msg = dbItem.dbMsg && dbItem.dbMsg !== '#无文件' ? clean(dbItem.dbMsg) : '';
        text = msg ? '数据入库失败：' + msg : '数据入库失败';
      }
    }
    if (!text) text = clean(ctx.errMessage || ctx.rpaErrorMsg || ctx.errDetail || '');
    if (/^0000$/.test(String(ctx.errCode || '')) && /成功|完成/.test(text)) text = '';
    return text.length > 46 ? text.slice(0, 46) + '…' : text;
  }

  function makeTitle(ctx) {
    const err = shortError(ctx);
    const subject = err ? (ctx.connectorName || ctx.planName || '取数宝任务')
      : (ctx.planName || ctx.connectorName || '取数宝任务');
    let title;
    if (err) title = subject + '｜' + err;
    else {
      const status = clean(ctx.rpaStatusText || ctx.dbStatusText || (ctx.taskStatusText || '').split('；')[0] || '任务工单');
      title = subject + '｜' + status;
    }
    if (title.length > 120) title = title.slice(0, 119) + '…';
    return title;
  }

  function makeDescription(ctx) {
    /* 用户要求问题描述只默认填 rpa运行详情，不再塞任务 ID 和全部报错 */
    const items = (ctx.errorItems && ctx.errorItems.length) ? ctx.errorItems : [];
    const primary = items[0] || ctx;
    return String(primary.errDetail || primary.errMessage || '').trim();
  }

  function isFailedItem(item) {
    if (!item) return false;
    return (item.errCode && String(item.errCode) !== '0000') ||
      /失败|异常/.test(String(item.dbStatus || '')) ||
      /失败|异常/.test(String(item.fileCollectionStatus || '')) ||
      /失败|异常/.test(String(item.inspectionStatus || '')) ||
      item.failed === true;
  }

  function failedItemsForConnector(connectorName) {
    const name = clean(connectorName);
    return (S.context.errorItems || []).filter(item =>
      !name || clean(item.connectorName) === name);
  }

  function failedItemsForWork(workUuid) {
    const target = String(workUuid || '');
    if (!target) return [];
    return (S.context.errorItems || []).filter(item => String(item.workUuid || '') === target);
  }

  function buildConnectorOptions(raw, ctx) {
    const map = new Map();
    (Array.isArray(raw) ? raw : []).forEach(item => {
      const label = clean(item.label || item.name || '');
      if (!label || map.has(label)) return;
      map.set(label, { label, connectorId: String(item.connectorId || item.id || item.value || '') });
    });
    [...(ctx.allResults || []), ...(ctx.errorItems || [])].forEach(item => {
      const label = clean(item.connectorName || '');
      if (label && !map.has(label)) map.set(label, { label, connectorId: '' });
    });
    if (ctx.connectorName && !map.has(clean(ctx.connectorName))) {
      map.set(clean(ctx.connectorName), { label: clean(ctx.connectorName), connectorId: ctx.connectorId || '' });
    }
    return Array.from(map.values());
  }

  function buildStoreCatalog(raw, ctx) {
    const map = new Map();
    (Array.isArray(raw) ? raw : []).forEach(item => {
      const name = clean(item.label || item.storeName || '');
      if (!name || map.has(name)) return;
      map.set(name, {
        id: String(item.storeId || item.id || item.value || ''),
        name
      });
    });
    [...(ctx.allResults || []), ...(ctx.errorItems || [])].forEach(item => {
      const name = clean(item.storeName || '');
      if (name && !map.has(name)) map.set(name, { id: 'name:' + name, name, pseudo: true });
    });
    return Array.from(map.values());
  }

  function buildWorkCatalog(raw, ctx) {
    const map = new Map();
    const scopedOrderUuid = ctx.isRunRecordRow && ctx.exeOrderUuid ? String(ctx.exeOrderUuid) : '';
    (Array.isArray(raw) ? raw : []).forEach(item => {
      const workUuid = clean(item.workUuid || item.value || '');
      const execUuid = clean(item.executeOrderUuid || '');
      if (!workUuid) return;
      if (scopedOrderUuid && execUuid && execUuid !== scopedOrderUuid) return;
      map.set(workUuid, {
        workUuid,
        executeOrderUuid: execUuid,
        failed: !!item.failed,
        startTime: ''
      });
    });
    (ctx.runRecords || []).forEach(item => {
      const workUuid = clean(item.workUuid || '');
      if (!workUuid) return;
      const current = map.get(workUuid) || { workUuid, executeOrderUuid: '', failed: false, startTime: '' };
      current.executeOrderUuid = current.executeOrderUuid || clean(item.executeOrderUuid || '');
      current.startTime = current.startTime || clean(item.startTime || '');
      map.set(workUuid, current);
    });
    [...(ctx.allResults || []), ...(ctx.errorItems || [])].forEach(item => {
      const workUuid = clean(item.workUuid || '');
      if (!workUuid) return;
      const current = map.get(workUuid) || { workUuid, executeOrderUuid: '', failed: false, startTime: '' };
      current.executeOrderUuid = current.executeOrderUuid || clean(item.executeOrderUuid || '');
      current.startTime = current.startTime || clean(item.startTime || '');
      current.failed = current.failed || isFailedItem(item);
      map.set(workUuid, current);
    });
    return Array.from(map.values()).sort((a, b) =>
      String(b.startTime || '').localeCompare(String(a.startTime || '')));
  }

  function connectorOptionByName(name) {
    const target = clean(name);
    return (S.connectorOptions || []).find(o => clean(o.label) === target) ||
      { label: target, connectorId: '' };
  }

  function applyConnectorDefaults(form, connectorName) {
    const option = connectorOptionByName(connectorName);
    form.connectorName = option.label || '';
    form.connectorId = option.connectorId || '';
    const failed = failedItemsForConnector(option.label);
    const preferred = S.context && S.context.preferredWorkUuid ? String(S.context.preferredWorkUuid) : '';
    const preferredFailed = preferred ? failed.find(item => String(item.workUuid || '') === preferred) : null;
    const primary = preferredFailed || failed[0] || null;
    const hasPreferredInCatalog = Boolean(preferred && (S.workCatalog || []).some(w => w.workUuid === preferred));
    /* 默认只选最新一条失败记录对应的 Work（运行记录子行优先锁定当前子行）；全部 Work 仍在列表中可选 */
    form.workUuids = preferredFailed
      ? [String(preferredFailed.workUuid)]
      : (hasPreferredInCatalog ? [preferred] : (primary && primary.workUuid ? [String(primary.workUuid)] : []));
    form.workUuid = form.workUuids[0] || '';
    const latestWorkStores = primary
      ? failed.filter(item => item.workUuid === primary.workUuid && item.storeName).map(item => item.storeName)
      : [];
    const storeNames = uniqueValues(latestWorkStores.length ? latestWorkStores : (primary && primary.storeName ? [primary.storeName] : []));
    form.storeIds = storeNames.map(name => {
      const store = (S.storeCatalog || []).find(s => clean(s.name) === clean(name));
      return store ? store.id : '';
    }).filter(Boolean);
    if (!form.descriptionEdited) {
      form.description = primary ? String(primary.errDetail || primary.errMessage || '').trim() : '';
    }
    if (form.titleMode !== 'manual') {
      const selectedCtx = Object.assign({}, S.context, {
        connectorName: option.label,
        errCode: primary ? primary.errCode : '',
        errMessage: primary ? primary.errMessage : '',
        errDetail: primary ? primary.errDetail : '',
        errorItems: failed
      });
      if (primary) {
        form.title = makeTitle(selectedCtx);
      } else {
        form.title = [S.context.planName || option.label || '取数宝任务', option.label]
          .filter(Boolean).join('｜');
      }
      if (form.title.length > 120) form.title = form.title.slice(0, 119) + '…';
    }
    return form;
  }

  function applyWorkSelection(workUuid) {
    /* Work 单选：切换所选 Work 后按其所属连接器自适应切换标题、报错信息与店铺默认值 */
    if (!S.form) return;
    const uuid = String(workUuid || '');
    S.form = Object.assign({}, S.form, readForm(), {
      workUuids: uuid ? [uuid] : [],
      workUuid: uuid
    });
    const items = failedItemsForWork(uuid);
    const primary = items.find(isFailedItem) || items[0] || null;
    if (primary && clean(primary.connectorName)) {
      applyConnectorDefaults(S.form, primary.connectorName);
      /* 连接器默认值指向其最新失败 Work，这里改回用户所选的那条 */
      S.form.workUuids = uuid ? [uuid] : [];
      S.form.workUuid = uuid;
      if (!S.form.descriptionEdited) {
        /* 报错信息跟随所选 Work 自身的失败记录，而非连接器最新一条 */
        S.form.description = String(primary.errDetail || primary.errMessage || '').trim();
      }
      if (S.form.titleMode !== 'manual') {
        const selectedCtx = Object.assign({}, S.context, {
          connectorName: S.form.connectorName,
          errCode: primary.errCode || '',
          errMessage: primary.errMessage || '',
          errDetail: primary.errDetail || '',
          errorItems: items
        });
        S.form.title = makeTitle(selectedCtx);
        if (S.form.title.length > 120) S.form.title = S.form.title.slice(0, 119) + '…';
      }
    }
    if (!patchSelectionDom()) render();
  }

  function patchSelectionDom() {
    /* 切连接器/Work 只原位同步受控字段（标题、描述、连接器、Work/店铺勾选与触发器），
       避免整树 render 造成的闪屏、下拉面板闪没与焦点丢失；DOM 不在编辑态时回退整树 render。 */
    if (!shadow || !S.open || S.step !== 'edit' || !S.form) return false;
    const f = S.form;
    const titleEl = shadow.querySelector('#qsbtTicketTitle');
    if (titleEl && titleEl.value !== f.title) titleEl.value = f.title;
    const descEl = shadow.querySelector('#qsbtDescription');
    if (descEl && descEl.value !== f.description) descEl.value = f.description;
    const connectorEl = shadow.querySelector('#qsbtConnector');
    if (connectorEl && f.connectorName && connectorEl.value !== f.connectorName) {
      /* 仅当该连接器确为下拉可选项时回写，避免 option 不存在导致 select 被清空 */
      const known = (S.connectorOptions || []).some(o => o.label === f.connectorName);
      if (known) connectorEl.value = f.connectorName;
    }
    syncComboChecked('works', f.workUuids);
    syncComboChecked('stores', f.storeIds);
    updateComboSummary('works');
    updateComboSummary('stores');
    /* 与点击遮罩收起面板的既有行为保持一致：面板收起、等待下次打开时重置搜索 */
    shadow.querySelectorAll('.qsbt-combo-panel').forEach(p => { p.hidden = true; });
    return true;
  }

  function syncComboChecked(kind, values) {
    const isWork = kind === 'works';
    const wanted = new Set((values || []).map(String));
    shadow.querySelectorAll(`input[name="${isWork ? 'qsbtWorkItem' : 'qsbtStoreItem'}"]`).forEach(el => {
      const next = wanted.has(String(el.value));
      if (el.checked !== next) el.checked = next;
    });
  }

  function patchIssueTypeDom() {
    /* 切换问题类型只原位同步受影响区块（类型禁用态、类型相关表单段与负责人候选），
       避免整树 render 重放进场动画造成闪屏；DOM 不在编辑态时回退整树 render。 */
    if (!shadow || !S.open || S.step !== 'edit' || !S.form) return false;
    const sel = shadow.querySelector('#qsbtIssueType');
    if (sel) sel.disabled = !!S.issueLoading;
    const hint = shadow.querySelector('#qsbtAssigneeHint');
    if (hint) hint.textContent = S.issueLoading ? '正在加载…' : '可搜索姓名或部门';
    const scoped = shadow.querySelector('#qsbtTypeScoped');
    if (scoped) scoped.innerHTML = renderTypeScoped(S.form);
    const asgBox = shadow.querySelector('#qsbtAssigneeBox');
    if (asgBox) asgBox.innerHTML = assigneeCombo(S.form);
    /* 与整树渲染/patchSelectionDom 行为一致：补丁后收起已展开的组合面板 */
    shadow.querySelectorAll('.qsbt-combo-panel').forEach(p => { p.hidden = true; });
    return true;
  }

  function platformSubOptions(mainCode) {
    const root = (S.platformTree || []).find(x => x.code === mainCode);
    return (root && Array.isArray(root.children)) ? root.children : [];
  }

  /* 附件区动态部分（上传状态 + 列表）：整树渲染与原位补丁共用 */
  function renderAttachmentsDynamic() {
    const list = S.attachments || [];
    return `${S.uploadingCount ? `<div class="qsbt-attach-state">正在上传 ${S.uploadingCount} 个附件…</div>` : ''}
      ${list.length ? `<div class="qsbt-attach-list">${list.map((a, i) => `
        <div class="qsbt-attach-item">
          <span class="name" title="${esc(a.fileName)}">${esc(a.fileName)}</span>
          <span class="size">${humanFileSize(a.fileSize)}</span>
          ${a.previewUrl ? `<button type="button" class="eye" data-a="preview-attach" data-index="${i}" aria-label="预览图片">${ICONS.eye}</button>` : ''}
          <button type="button" data-a="remove-attach" data-index="${i}" aria-label="移除附件">×</button>
        </div>`).join('')}</div>` : ''}`;
  }

  function renderAttachments() {
    const full = (S.attachments || []).length + S.uploadingCount >= MAX_ATTACHMENTS;
    return `<div class="qsbt-attach">
      <div class="qsbt-attach-head">
        <label class="qsbt-attach-upload ${full ? 'disabled' : ''}">＋ 上传附件
          <input type="file" id="qsbtAttachInput" multiple ${full ? 'disabled' : ''}>
        </label>
        <input class="qsbt-input" id="qsbtPaste" readonly placeholder="点此处后按 Ctrl+V 粘贴">
      </div>
      <div id="qsbtAttachDynamic">${renderAttachmentsDynamic()}</div>
    </div>`;
  }

  function patchAttachmentsDom() {
    /* 上传/移除附件只原位刷新附件区（上传态 + 列表 + 上传入口可用态），
       避免整树 render 重放进场动画造成闪屏；粘贴输入框不重建，粘贴后焦点不丢。 */
    if (!shadow || !S.open || S.step !== 'edit' || !S.form) return false;
    const full = (S.attachments || []).length + S.uploadingCount >= MAX_ATTACHMENTS;
    const box = shadow.querySelector('#qsbtAttachDynamic');
    if (box) box.innerHTML = renderAttachmentsDynamic();
    const up = shadow.querySelector('#qsbtAttachInput');
    if (up) up.disabled = full;
    const label = shadow.querySelector('.qsbt-attach-upload');
    if (label) label.classList.toggle('disabled', full);
    return true;
  }

  function isImageFile(file) {
    return /^image\//.test(String(file && file.type || '')) ||
      /\.(png|jpe?g|gif|webp|bmp)$/i.test(String(file && file.name || ''));
  }

  function revokeAttachmentUrl(a) {
    if (a && a.previewUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try { URL.revokeObjectURL(a.previewUrl); } catch (_) { }
    }
  }

  function showImageView(a) {
    if (!shadow) return;
    const box = shadow.querySelector('#qsbt-imgview');
    if (!box) return;
    const img = box.querySelector('img');
    const cap = box.querySelector('.cap');
    if (img) img.src = (a && a.previewUrl) || '';
    if (cap) cap.textContent = (a && a.fileName) || '图片预览';
    box.hidden = false;
  }

  function hideImageView() {
    if (!shadow) return;
    const box = shadow.querySelector('#qsbt-imgview');
    if (box) box.hidden = true;
  }

  async function uploadAttachmentFiles(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return;
    const room = MAX_ATTACHMENTS - S.attachments.length - S.uploadingCount;
    if (room <= 0) {
      toast('每个工单最多上传 ' + MAX_ATTACHMENTS + ' 个附件', 'err');
      return;
    }
    const accepted = files.slice(0, room);
    if (accepted.length < files.length) {
      toast('每个工单最多上传 ' + MAX_ATTACHMENTS + ' 个附件，已忽略多余文件', 'err');
    }
    S.form = Object.assign({}, S.form, readForm());
    S.uploadingCount += accepted.length;
    /* 上传开始/结束均原位刷新附件区，不整树重绘（粘贴/上传不闪屏） */
    if (!patchAttachmentsDom()) render();
    const failed = [];
    await Promise.all(accepted.map(async file => {
      try {
        const uploaded = await uploadOpsAttachment(file);
        /* 图片附件尽力生成 blob 本地预览地址，供小眼睛按钮点击放大（随弹窗关闭回收） */
        if (isImageFile(file)) {
          try { uploaded.previewUrl = URL.createObjectURL(file); } catch (_) { }
        }
        S.attachments.push(uploaded);
      } catch (e) {
        failed.push(file.name || '附件');
        console.error(LOG_TAG, '附件上传失败', e);
      }
    }));
    S.uploadingCount = Math.max(0, S.uploadingCount - accepted.length);
    S.form = Object.assign({}, S.form, readForm());
    if (!patchAttachmentsDom()) render();
    if (failed.length) toast('附件上传失败：' + failed.join('、'), 'err', 7000);
  }

  function timePartSelect(id, value, max, suffix) {
    const current = String(value || '').split(':');
    const selected = id.endsWith('Hour') ? current[0] : current[1];
    const options = ['<option value="">--</option>'];
    for (let i = 0; i <= max; i++) {
      const v = String(i).padStart(2, '0');
      options.push(`<option value="${v}" ${selected === v ? 'selected' : ''}>${v}${suffix || ''}</option>`);
    }
    return `<select class="qsbt-select qsbt-time-select" id="${id}">${options.join('')}</select>`;
  }

  function displayAssignee(a) {
    if (!a) return '';
    if (a.display) return a.display;
    return a.deptName && a.deptName !== a.label ? `${a.label} · ${a.deptName}` : a.label;
  }

  function normalizeAssignees(list) {
    const arr = Array.isArray(list) ? list : [];
    const depts = {};
    arr.forEach(a => {
      if (a && a.type === 'DEPT') depts[String(a.deptId || '')] = a.label || '';
    });
    const counts = {};
    arr.filter(a => a && a.type === 'USER' && a.userId).forEach(a => {
      const key = a.label || a.userId;
      counts[key] = (counts[key] || 0) + 1;
    });
    return arr.filter(a => a && a.type === 'USER' && a.userId).map(a => ({
      type: 'USER',
      userId: String(a.userId),
      label: a.label || String(a.userId),
      deptId: String(a.deptId || ''),
      deptName: depts[String(a.deptId || '')] || '',
      display: ''
    })).map(a => {
      const base = displayAssignee(a);
      a.display = counts[a.label] > 1 ? `${base} · #${a.userId.slice(-4)}` : base;
      return a;
    });
  }

  function assigneeCombo(f) {
    const selected = S.assignees.find(a => a.userId === f.handlerUserId);
    const display = selected ? displayAssignee(selected) : '请选择负责人';
    const groups = new Map();
    S.assignees.forEach(a => {
      const dept = a.deptName || '其他';
      if (!groups.has(dept)) groups.set(dept, []);
      groups.get(dept).push(a);
    });
    const options = Array.from(groups.entries()).map(([dept, list]) =>
      `<div class="qsbt-option-group">
        <div class="qsbt-option-group-title">${esc(dept)}</div>
        ${list.map(a => {
          const text = displayAssignee(a);
          return `<button type="button" class="qsbt-option ${a.userId === f.handlerUserId ? 'selected' : ''}" data-a="pick-assignee" data-user-id="${esc(a.userId)}" data-display="${esc(text)}" data-search="${esc((dept + ' ' + a.label).toLowerCase())}">${esc(a.label)}</button>`;
        }).join('')}
      </div>`
    ).join('');
    return `<div class="qsbt-combo" data-combo="assignee">
      <button type="button" class="qsbt-combo-trigger" data-a="combo-toggle" data-target="qsbtAssigneePanel" id="qsbtAssigneeTrigger">
        <span class="qsbt-combo-summary">${esc(display)}</span><span class="qsbt-caret"></span>
      </button>
      <input type="hidden" id="qsbtAssigneeValue" value="${esc(f.handlerUserId || '')}">
      <div class="qsbt-combo-panel" id="qsbtAssigneePanel" hidden>
        <div class="qsbt-combo-search"><input class="qsbt-input" id="qsbtAssigneeSearch" placeholder="搜索姓名或部门"><span class="qsbt-combo-count">${S.assignees.length} 人</span></div>
        <div class="qsbt-combo-options">${options || '<div class="qsbt-empty-check">暂无负责人</div>'}</div>
      </div>
    </div>`;
  }

  function multiCombo(kind, placeholder, items, selectedValues) {
    const isWork = kind === 'works';
    const selected = new Set((selectedValues || []).map(String));
    const selectedItems = items.filter(item => selected.has(String(isWork ? item.workUuid : item.id)));
    /* Work 已改为单选：触发器直接显示所选 Work ID */
    const summary = !selectedItems.length ? placeholder :
      (isWork ? (selectedItems.length === 1 ? String(selectedItems[0].workUuid) : `已选 ${selectedItems.length} 个 Work`)
              : `已选 ${selectedItems.length} 个店铺`);
    const options = items.map(item => {
      const value = String(isWork ? item.workUuid : item.id);
      const label = String(isWork ? item.workUuid : item.name);
      return `<label class="qsbt-check-item" data-search="${esc(label.toLowerCase())}"><input type="checkbox" name="${isWork ? 'qsbtWorkItem' : 'qsbtStoreItem'}" value="${esc(value)}" ${selected.has(value) ? 'checked' : ''}><span>${esc(label)}</span></label>`;
    }).join('');
    return `<div class="qsbt-combo" data-combo="${kind}">
      <button type="button" class="qsbt-combo-trigger" data-a="combo-toggle" data-target="qsbt${isWork ? 'Works' : 'Stores'}Panel" id="qsbt${isWork ? 'Works' : 'Stores'}Trigger">
        <span class="qsbt-combo-summary">${esc(summary)}</span><span class="qsbt-caret"></span>
      </button>
      <div class="qsbt-combo-panel" id="qsbt${isWork ? 'Works' : 'Stores'}Panel" hidden>
        <div class="qsbt-combo-search"><input class="qsbt-input" id="qsbt${isWork ? 'Work' : 'Store'}Search" placeholder="搜索${isWork ? ' Work ID' : '店铺'}"><button type="button" class="qsbt-combo-clear" data-a="clear-multi" data-kind="${kind}">清空</button></div>
        <div class="qsbt-combo-options">${options || `<div class="qsbt-empty-check">暂无可选${isWork ? ' Work' : '店铺'}</div>`}</div>
      </div>
    </div>`;
  }

  function comboSummary(kind) {
    const isWork = kind === 'works';
    const values = [...shadow.querySelectorAll(`input[name="${isWork ? 'qsbtWorkItem' : 'qsbtStoreItem'}"]:checked`)].map(el => el.value);
    if (!values.length) return isWork ? '请选择 Work' : '请选择店铺';
    return isWork ? (values.length === 1 ? values[0] : `已选 ${values.length} 个 Work`) : `已选 ${values.length} 个店铺`;
  }

  function updateComboSummary(kind) {
    const isWork = kind === 'works';
    const trigger = shadow.querySelector('#qsbt' + (isWork ? 'Works' : 'Stores') + 'Trigger');
    const span = trigger && trigger.querySelector('.qsbt-combo-summary');
    if (span) span.textContent = comboSummary(kind);
  }

  function filterComboPanel(panel, query) {
    const q = clean(query).toLowerCase();
    panel.querySelectorAll('.qsbt-option').forEach(el => {
      el.hidden = !!q && !(el.getAttribute('data-search') || '').includes(q);
    });
    panel.querySelectorAll('.qsbt-option-group').forEach(group => {
      group.hidden = ![...group.querySelectorAll('.qsbt-option')].some(el => !el.hidden);
    });
    panel.querySelectorAll('.qsbt-check-item').forEach(el => {
      el.hidden = !!q && !(el.getAttribute('data-search') || '').includes(q);
    });
  }

  /* 问题类型相关的表单区块（平台信息 / 任务关联信息），供整树渲染与类型切换原位补丁共用 */
  function renderTypeScoped(f) {
    const ctx = S.context || {};
    const range = runDateRange(ctx);
    const manual = f.issueType === 'CONNECTOR_DEVELOPMENT';
    const env = f.issueType === 'ENVIRONMENT_EXCEPTION';
    const robotYes = String(f.robotCanStop || '') === '1';
    const connector = connectorOptionByName(f.connectorName ||
      (S.connectorOptions[0] && S.connectorOptions[0].label) || '');
    const mainPlatforms = S.platformTree || [];
    const subPlatforms = platformSubOptions(f.mainPlatform);
    const connectorOptions = S.connectorOptions.map(o =>
      `<option value="${esc(o.label)}" ${o.label === connector.label ? 'selected' : ''}>${esc(o.label)}</option>`
    ).join('');
    const desktopOptions = S.desktopOptions.map(o =>
      `<option value="${esc(o.desktopId)}" ${o.desktopId === f.desktopId ? 'selected' : ''}>${esc(o.label)}</option>`
    ).join('');
    const workList = multiCombo('works', '请选择 Work', S.workCatalog, f.workUuids);
    const storeList = multiCombo('stores', '请选择店铺', S.storeCatalog, f.storeIds);
    return manual ? `
      <div class="qsbt-section-title">平台信息</div>
      <div class="qsbt-grid">
        <div class="qsbt-field">
          <label class="qsbt-label" for="qsbtMainPlatform">主平台 <span class="req">*</span></label>
          <select class="qsbt-select" id="qsbtMainPlatform">
            <option value="">请选择主平台</option>
            ${mainPlatforms.map(p => `<option value="${esc(p.code)}" ${p.code === f.mainPlatform ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
          </select>
        </div>
        <div class="qsbt-field">
          <label class="qsbt-label" for="qsbtSubPlatform">子平台（选填）</label>
          <select class="qsbt-select" id="qsbtSubPlatform" ${f.mainPlatform ? '' : 'disabled'}>
            <option value="">${f.mainPlatform ? '请选择子平台' : '请先选择主平台'}</option>
            ${subPlatforms.map(p => `<option value="${esc(p.code)}" ${p.code === f.subPlatform ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
          </select>
        </div>
      </div>` : `
      <div class="qsbt-section-title">任务关联信息</div>
      <div class="qsbt-grid">
        <div class="qsbt-field">
          <label class="qsbt-label" for="qsbtTenantName">租户名称</label>
          <input class="qsbt-input" id="qsbtTenantName" readonly value="${esc(ctx.tenantName || ctx.tenantId || '')}">
        </div>
        <div class="qsbt-field">
          <label class="qsbt-label" for="qsbtRunDate">运行时间</label>
          <input class="qsbt-input" id="qsbtRunDate" readonly value="${esc(range.start)} → ${esc(range.end)}">
        </div>
        <div class="qsbt-field">
          <label class="qsbt-label" for="qsbtPlanName">计划</label>
          <input class="qsbt-input" id="qsbtPlanName" readonly value="${esc(ctx.planName || '')}">
        </div>
        ${env ? `<div class="qsbt-field">
          <label class="qsbt-label" for="qsbtDesktop">云电脑</label>
          <select class="qsbt-select" id="qsbtDesktop">${desktopOptions || '<option value="">暂无云电脑</option>'}</select>
        </div>` : `<div class="qsbt-field">
          <label class="qsbt-label" for="qsbtConnector">连接器</label>
          <select class="qsbt-select" id="qsbtConnector">${connectorOptions || '<option value="">暂无连接器</option>'}</select>
        </div>`}
      </div>
      <div class="qsbt-grid">
        <div class="qsbt-field">
          <label class="qsbt-label">店铺 <span class="hint">可多选</span></label>
          ${storeList}
        </div>
        <div class="qsbt-field">
          <label class="qsbt-label">异常运行记录（Work） <span class="hint">单选</span></label>
          ${workList}
        </div>
      </div>
      <div class="qsbt-field">
        <label class="qsbt-label" for="qsbtRobotCanStop">机器人是否可停 <span class="hint">选“是”需选可停时段 · 小时 00–23，分钟 00–59</span></label>
        <div class="qsbt-robot-row">
          <select class="qsbt-select" id="qsbtRobotCanStop">
            <option value="">请选择（可不选）</option>
            <option value="1" ${robotYes ? 'selected' : ''}>是</option>
            <option value="0" ${String(f.robotCanStop || '') === '0' ? 'selected' : ''}>否</option>
          </select>
          <div class="qsbt-robot-time" id="qsbtRobotTime" ${robotYes ? '' : 'hidden'}>
            <span class="qsbt-time-tag">开始</span>
            <div class="qsbt-time-parts">
              ${timePartSelect('qsbtRobotStopStartHour', f.robotStopStart, 23, ' 时')}
              <span>:</span>
              ${timePartSelect('qsbtRobotStopStartMinute', f.robotStopStart, 59, ' 分')}
            </div>
            <span class="qsbt-time-tag">结束</span>
            <div class="qsbt-time-parts">
              ${timePartSelect('qsbtRobotStopEndHour', f.robotStopEnd, 23, ' 时')}
              <span>:</span>
              ${timePartSelect('qsbtRobotStopEndMinute', f.robotStopEnd, 59, ' 分')}
            </div>
          </div>
        </div>
      </div>`;
  }

  function renderForm() {
    const f = S.form || {};
    const meta = S.meta || FALLBACK_TICKET_META;
    const priority = f.priority || 'MEDIUM';
    const issues = (meta.issueTypes || FALLBACK_TICKET_META.issueTypes);
    const auth = getAuth();
    return `<form data-form="ticket" autocomplete="off">
      <div class="qsbt-field">
        <label class="qsbt-label" for="qsbtTicketTitle">工单标题 <span class="req">*</span></label>
        <input class="qsbt-input" id="qsbtTicketTitle" name="title" maxlength="120" value="${esc(f.title || '')}" placeholder="请输入便于识别的问题标题">
        <div class="qsbt-suggestion">${ICONS.spark}<span>默认优先用报错连接器名与报错摘要：</span><button type="button" data-a="use-connector">用连接器名</button><button type="button" data-a="use-error">用报错摘要</button></div>
      </div>
      <div class="qsbt-grid">
        <div class="qsbt-field">
          <label class="qsbt-label" for="qsbtIssueType">问题类型 <span class="req">*</span></label>
          <select class="qsbt-select" id="qsbtIssueType" ${S.issueLoading ? 'disabled' : ''}>${issues.map(it =>
            `<option value="${esc(it.value)}" ${it.value === f.issueType ? 'selected' : ''}>${esc(it.label)}</option>`
          ).join('')}</select>
        </div>
        <div class="qsbt-field">
          <label class="qsbt-label">优先级</label>
          <div class="qsbt-ps-mount"></div>
          <input type="hidden" id="qsbtPriority" value="${esc(priority)}">
        </div>
      </div>

      <div id="qsbtTypeScoped">${renderTypeScoped(f)}</div>

      <div class="qsbt-field">
        <label class="qsbt-label" for="qsbtDescription">问题描述 <span class="req">*</span><span class="hint">默认只带入 rpa运行详情</span></label>
        <textarea class="qsbt-textarea" id="qsbtDescription" name="description" maxlength="8000" placeholder="请输入错误现象、影响范围和已确认信息…">${esc(f.description || '')}</textarea>
      </div>
      <div class="qsbt-grid">
        <div class="qsbt-field">
          <label class="qsbt-label">负责人 <span class="req">*</span><span class="hint" id="qsbtAssigneeHint">${S.issueLoading ? '正在加载…' : '可搜索姓名或部门'}</span></label>
          <div id="qsbtAssigneeBox">${assigneeCombo(f)}</div>
        </div>
        <div class="qsbt-field">
          <label class="qsbt-label">附件 <span class="hint">选填，最多 ${MAX_ATTACHMENTS} 个</span></label>
          ${renderAttachments()}
        </div>
      </div>
      <div class="qsbt-authstate"><span class="dot"></span><span>门户：${esc(getPortalNickName() || '未识别')} · 工单系统：${esc(auth ? (auth.name || auth.account) : '')}</span></div>
    </form>`;
  }

  function renderPreview() {
    const f = S.form || {};
    const meta = S.meta || FALLBACK_TICKET_META;
    const issue = (meta.issueTypes || []).find(x => x.value === f.issueType);
    const priority = (meta.priorities || []).find(x => x.value === f.priority);
    const assignee = S.assignees.find(a => a.userId === f.handlerUserId);
    return `<div class="qsbt-preview">
      <div class="qsbt-preview-head"><h3>${esc(f.title || '')}</h3><p>请在确认前核对租户、负责人与问题详情。</p></div>
      <div class="qsbt-preview-meta">
        <div><span>租户</span><b title="${esc(S.context.tenantName || '')}">${esc(S.context.tenantName || S.context.tenantId || '—')}</b></div>
        <div><span>负责人</span><b>${esc(assignee ? displayAssignee(assignee) : f.assigneeText || '—')}</b></div>
        <div><span>类型 / 优先级</span><b>${esc(issue ? issue.label : f.issueType)} · ${esc(priority ? priority.label : f.priority)}</b></div>
      </div>
      <div class="qsbt-preview-desc">${esc(f.description || '')}</div>
    </div>
    <div class="qsbt-warning">${ICONS.alert}<span>确认提交后将直接在工单系统创建真实工单；创建前仍可返回修改。${f.linkRun !== false && S.context.workUuid ? '本工单将关联本次任务运行记录。' : ''}</span></div>
    <label class="qsbt-checkline"><input type="checkbox" id="qsbtAck"><span>我已核对以上标题、租户、负责人和问题详情，确认无误。</span></label>`;
  }

  function renderFooter() {
    if (!S.open || S.step === 'success') return '';
    if (S.step === 'loading') {
      if (S.netFailed) {
        return `<footer class="qsbt-foot"><span class="note">运维系统不可达（未连内网/VPN）</span><button class="qsbt-btn ghost" data-a="close">关闭</button><button class="qsbt-btn primary" data-a="retry-load">重试</button></footer>`;
      }
      if (S.authFailed) {
        return `<footer class="qsbt-foot"><span class="note">登录态自动同步失败</span><button class="qsbt-btn ghost" data-a="close">关闭</button><button class="qsbt-btn primary" data-a="retry-load">重试</button></footer>`;
      }
      return `<footer class="qsbt-foot"><span class="note">正在自动同步登录态并读取任务、报错…</span><button class="qsbt-btn ghost" data-a="close">取消</button></footer>`;
    }
    if (S.step === 'submitting') {
      return `<footer class="qsbt-foot"><span class="note">正在提交，请稍候</span><button class="qsbt-btn ghost" disabled>返回</button><button class="qsbt-btn primary" disabled>正在创建工单…</button></footer>`;
    }
    if (S.step === 'preview') {
      return `<footer class="qsbt-foot"><span class="note">真实提交前最后一步</span><button class="qsbt-btn ghost" data-a="back">返回修改</button><button class="qsbt-btn primary" data-a="confirm" id="qsbtConfirm" disabled>确认提交工单</button></footer>`;
    }
    return `<footer class="qsbt-foot"><span class="note">确认后会直接在你的工单系统创建工单</span><button class="qsbt-btn ghost" data-a="close">取消</button><button class="qsbt-btn primary" data-a="submit-review">确认创建工单</button></footer>`;
  }

  function renderSuccess() {
    const r = S.result || {};
    return `<div class="qsbt-success">
      <div class="ok">${ICONS.check}</div>
      <h3>工单创建成功</h3>
      <p>已将问题与任务信息提交至工单系统。可复制工单号发给对应负责人继续跟进。</p>
      <div class="qsbt-orderno">${esc(r.orderNo || r.id || '创建成功')}</div>
      <div class="qsbt-success-actions">
        <button class="qsbt-btn" data-a="copy-order">${ICONS.copy}复制工单号</button>
        <a class="qsbt-btn primary" href="${esc(ticketDetailUrl((r && r.id) || ''))}" target="_blank" rel="noopener">${ICONS.external}查看工单详情</a>
        <button class="qsbt-btn ghost" data-a="close-done">关闭</button>
      </div>
    </div>`;
  }

  /* ------------------------------------------------------------------ *
   * 交互
   * ------------------------------------------------------------------ */
  function toast(message, type, duration) {
    if (!shadow) return;
    const el = shadow.querySelector('#qsbt-toast');
    if (!el) return;
    el.textContent = message;
    el.className = 'qsbt-toast show' + (type ? ' ' + type : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = 'qsbt-toast'; }, duration || 3600);
  }

  function showProgress(text) {
    progressDepth = 1;
    if (!shadow) return;
    const el = shadow.querySelector('#qsbt-progress');
    const label = shadow.querySelector('#qsbt-progress-text');
    if (label) label.textContent = text;
    if (el && el.classList) el.classList.add('show');
  }
  function hideProgress() {
    progressDepth = 0;
    if (!shadow) return;
    const el = shadow.querySelector('#qsbt-progress');
    if (el && el.classList) el.classList.remove('show');
  }

  function setRowButton(btn, state) {
    if (!btn) return;
    btn.disabled = state === 'busy';
    if (state !== 'busy') btn.textContent = '工单';
    btn.title = state === 'busy' ? '正在获取任务详情' : '一键创建运维工单';
  }

  function closeSheet() {
    S.open = false;
    S.reviewToken++;
    S.error = '';
    (S.attachments || []).forEach(revokeAttachmentUrl);
    hideImageView();
    render();
  }

  function destroy() {
    closeSheet();
    if (prioritySliderInst) {
      prioritySliderInst.destroy();
      prioritySliderInst = null;
    }
    if (host) {
      host.remove();
      host = null;
      shadow = null;
    }
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
  }

  function readForm() {
    const get = id => {
      const el = shadow.querySelector('#' + id);
      return el ? el.value : '';
    };
    const title = clean(get('qsbtTicketTitle'));
    const issueType = get('qsbtIssueType');
    const priority = get('qsbtPriority') || 'MEDIUM';
    const description = get('qsbtDescription');
    const assigneeValueEl = shadow.querySelector('#qsbtAssigneeValue');
    const assigneeSummary = shadow.querySelector('#qsbtAssigneeTrigger .qsbt-combo-summary');
    const handlerUserId = assigneeValueEl ? assigneeValueEl.value : ((S.form && S.form.handlerUserId) || '');
    const assigneeText = assigneeSummary ? clean(assigneeSummary.textContent) : '';
    const connectorEl = shadow.querySelector('#qsbtConnector');
    const desktopEl = shadow.querySelector('#qsbtDesktop');
    const mainPlatformEl = shadow.querySelector('#qsbtMainPlatform');
    const subPlatformEl = shadow.querySelector('#qsbtSubPlatform');
    const workUuids = [...shadow.querySelectorAll('input[name="qsbtWorkItem"]:checked')]
      .map(el => el.value).filter(Boolean);
    const storeIds = [...shadow.querySelectorAll('input[name="qsbtStoreItem"]:checked')]
      .map(el => el.value).filter(Boolean);
    const robotEl = shadow.querySelector('#qsbtRobotCanStop');
    const readTime = prefix => {
      const hEl = shadow.querySelector('#qsbtRobotStop' + prefix + 'Hour');
      const mEl = shadow.querySelector('#qsbtRobotStop' + prefix + 'Minute');
      if (!hEl || !mEl) return (S.form && S.form['robotStop' + prefix]) || '';
      return hEl.value && mEl.value ? hEl.value + ':' + mEl.value : '';
    };
    const robotStopStart = readTime('Start');
    const robotStopEnd = readTime('End');
    const titleMode = (S.form && S.form.titleMode) || 'auto';
    return {
      title, issueType, priority, description, assigneeText,
      handlerUserId,
      connectorName: connectorEl ? connectorEl.value : ((S.form && S.form.connectorName) || ''),
      connectorId: connectorEl ? connectorOptionByName(connectorEl.value).connectorId : ((S.form && S.form.connectorId) || ''),
      desktopId: desktopEl ? desktopEl.value : ((S.form && S.form.desktopId) || ''),
      mainPlatform: mainPlatformEl ? mainPlatformEl.value : ((S.form && S.form.mainPlatform) || ''),
      subPlatform: subPlatformEl ? subPlatformEl.value : ((S.form && S.form.subPlatform) || ''),
      workUuids,
      storeIds,
      robotCanStop: robotEl ? robotEl.value : '',
      robotStopStart,
      robotStopEnd,
      titleMode,
      linkRun: workUuids.length > 0
    };
  }

  function validateForm(f) {
    if (!f.title) return '请填写工单标题';
    if (!f.issueType) return '请选择问题类型';
    if (!f.handlerUserId) return '请从候选列表选择负责人（直接输入任意文本不会作为负责人）';
    if (!f.description.trim()) return '请填写问题描述';
    if (S.uploadingCount > 0) return '附件还在上传，请等待上传完成后再提交';
    if (String(f.robotCanStop) === '1' && (!f.robotStopStart || !f.robotStopEnd)) {
      return '机器人选择“可停”后，请选择机器人可停的开始和结束时间';
    }
    if (String(f.robotCanStop) === '1' && f.robotStopStart >= f.robotStopEnd) {
      return '机器人可停结束时间必须晚于开始时间';
    }
    if (f.issueType === 'CONNECTOR_DEVELOPMENT' && !f.mainPlatform) {
      return '请选择主平台';
    }
    if (f.issueType !== 'CONNECTOR_DEVELOPMENT' && !S.context.tenantId) {
      return '未识别当前租户，请从门户对应租户的任务页进入';
    }
    return '';
  }

  async function prepareForm() {
    const ctx = S.context || {};
    S.step = 'loading';
    S.error = '';
    S.authFailed = false;
    S.netFailed = false;
    render();
    if (S.previewMode) {
      S.meta = FALLBACK_TICKET_META;
      S.assignees = PREVIEW_ASSIGNEES.slice();
      S.workItems = ctx.workUuid && ctx.executeOrderUuid
        ? [{ workUuid: ctx.workUuid, executeOrderUuid: ctx.executeOrderUuid, storeIds: ['preview-store'] }]
        : [];
      S.form = makeInitialForm(ctx);
      S.form.linkRun = S.workItems.length > 0;
      S.step = 'edit';
      render();
      return;
    }
    try {
      const issueType = inferIssueType(ctx);
      const [meta, tenants] = await Promise.all([
        opsPost('/1.0.0/work-order/meta', {}).catch(e => {
          if (e.code === 'NEED_LOGIN' || e.code === 'OPS_UNREACHABLE') throw e;
          return FALLBACK_TICKET_META;
        }),
        opsPost('/1.0.0/work-order/create/tenants', {}).catch(e => {
          if (e.code === 'NEED_LOGIN' || e.code === 'OPS_UNREACHABLE') throw e;
          return [];
        })
      ]);
      S.meta = meta || FALLBACK_TICKET_META;
      /* 页面标题是门户当前实际租户；优先用它纠偏 URL 中可能过期的 tenantId */
      const titleTenant = getPortalTenantName() ? tenants.find(t =>
        clean(t.label || t.name) === clean(getPortalTenantName())) : null;
      if (titleTenant) {
        ctx.tenantId = String(titleTenant.tenantId || titleTenant.value || titleTenant.id || ctx.tenantId);
        ctx.tenantName = titleTenant.label || titleTenant.name || ctx.tenantName;
      } else {
        const tenant = tenants.find(t => String(t.tenantId || t.value || t.id) === String(ctx.tenantId));
        if (tenant) ctx.tenantName = tenant.label || tenant.name || ctx.tenantName;
      }
      let assignees = [];
      let workItems = [];
      try {
        const [assigneeData, linkedItems] = await Promise.all([
          opsPost('/1.0.0/work-order/create/assignees', { issueType }).catch(e => {
            if (e.code === 'NEED_LOGIN' || e.code === 'OPS_UNREACHABLE') throw e;
            return [];
          }),
          loadWorkItems(ctx)
        ]);
        assignees = assigneeData;
        workItems = linkedItems;
      } catch (e) {
        if (e.code === 'NEED_LOGIN' || e.code === 'OPS_UNREACHABLE') throw e;
      }
      S.assignees = normalizeAssignees(assignees);
      S.workItems = workItems;
      S.form = makeInitialForm(ctx);
      S.form.linkRun = workItems.length > 0;
      S.step = 'edit';
      render();
    } catch (e) {
      if (e.code === 'OPS_UNREACHABLE') {
        S.netFailed = true;
        S.error = e.message;
        render();
        return;
      }
      if (e.code === 'NEED_LOGIN') {
        /* 登录步已移除：展示详细同步失败信息并停在加载态等待用户重试 */
        S.authFailed = true;
        S.error = e.message;
        render();
        return;
      }
      S.meta = FALLBACK_TICKET_META;
      S.assignees = [{
        type: 'USER', userId: DEFAULT_ASSIGNEE.userId, label: DEFAULT_ASSIGNEE.label,
        deptId: '3', deptName: '工单运维'
      }];
      S.form = makeInitialForm(ctx);
      S.step = 'edit';
      S.error = '部分工单元数据加载失败：' + e.message + '。当前已使用内置负责人默认值，提交时仍会由服务端校验。';
      render();
    }
  }

  function runDateRange(ctx) {
    /* 运维系统按任务所属运行日建单：跨零点也不把结束日期带到第二天 */
    const day = formatDateOnly(ctx.runDate) ||
      formatDateOnly(ctx.startTime) ||
      formatDateOnly(ctx.bizStartTime) ||
      todayYmd();
    return { start: day, end: day };
  }

  async function loadWorkItems(ctx) {
    /* 异常 Work 直接取失败详情中的 workUuid；店铺只在模板展示失败店铺名，不查店铺 ID */
    if (!ctx.workUuid || !(ctx.executeOrderUuid || ctx.exeOrderUuid)) return [];
    return [{
      workUuid: String(ctx.workUuid),
      executeOrderUuid: String(ctx.executeOrderUuid || ctx.exeOrderUuid),
      storeIds: []
    }];
  }

  function pickDefaultAssignee() {
    const saved = gmGet(LAST_ASSIGNEE_KEY, '');
    if (saved && S.assignees.some(a => a.userId === saved)) return saved;
    const l2 = S.assignees.find(a => /L2工单组（国内）/.test(a.label)) ||
      S.assignees.find(a => /L2工单组\(国内\)/.test(a.label)) ||
      S.assignees.find(a => /L2工单组/.test(a.label));
    if (l2) return l2.userId;
    const dataOps = S.assignees.find(a => /数据运维/.test(a.label));
    if (dataOps) return dataOps.userId;
    return S.assignees[0] ? S.assignees[0].userId : DEFAULT_ASSIGNEE.userId;
  }

  function makeInitialForm(ctx) {
    return {
      title: makeTitle(ctx),
      description: makeDescription(ctx),
      issueType: inferIssueType(ctx),
      priority: 'MEDIUM',
      handlerUserId: pickDefaultAssignee(),
      assigneeText: '',
      titleMode: 'auto',
      linkRun: false,
      workUuid: '',
      workUuids: [],
      storeIds: [],
      connectorName: '',
      connectorId: '',
      desktopId: '',
      mainPlatform: '',
      subPlatform: '',
      descriptionEdited: false,
      /* 机器人默认可停，可停时段默认全天 00:00–23:59 */
      robotCanStop: '1',
      robotStopStart: '00:00',
      robotStopEnd: '23:59'
    };
  }

  async function openReviewSheet(ctx, btn, key, opTd) {
    const token = ++S.reviewToken;
    S.context = ctx;
    S.sourceButton = btn;
    S.sourceOpTd = opTd || null;
    S.sourceKey = key || '';
    S.open = true;
    S.step = 'loading';
    S.error = '';
    S.result = null;
    S.form = null;
    S.attachments = [];
    S.uploadingCount = 0;
    S.authFailed = false;
    S.netFailed = false;
    ensureUI();
    render();
    try {
      /* 不做前置登录校验（直接复用运维系统登录态）；首个请求若抛 NEED_LOGIN/OPS_UNREACHABLE 则展示详细错误并支持重试 */
      const [metaRes, tenantsRes] = await Promise.all([
        opsPost('/1.0.0/work-order/meta', {}).catch(e => {
          if (e.code === 'NEED_LOGIN' || e.code === 'OPS_UNREACHABLE') throw e;
          return null;
        }),
        opsPost('/1.0.0/work-order/create/tenants', {}).catch(e => {
          if (e.code === 'NEED_LOGIN' || e.code === 'OPS_UNREACHABLE') throw e;
          return [];
        })
      ]);
      if (token !== S.reviewToken || !S.open) return;
      S.meta = metaRes || FALLBACK_TICKET_META;
      /* 页面标题是门户当前实际租户；优先用它纠偏 URL 中可能过期的 tenantId */
      const tenants = Array.isArray(tenantsRes) ? tenantsRes : [];
      const titleTenant = getPortalTenantName()
        ? tenants.find(t => clean(t.label || t.name) === clean(getPortalTenantName()))
        : null;
      if (titleTenant) {
        ctx.tenantId = String(titleTenant.tenantId || titleTenant.value || titleTenant.id || ctx.tenantId);
        ctx.tenantName = titleTenant.label || titleTenant.name || ctx.tenantName;
      } else {
        const tenant = tenants.find(t => String(t.tenantId || t.value || t.id) === String(ctx.tenantId));
        if (tenant) ctx.tenantName = tenant.label || tenant.name || ctx.tenantName;
      }
      const issueType = inferIssueType(ctx);
      const range0 = runDateRange(ctx);
      const safe = p => p.catch(e => {
        if (e.code === 'NEED_LOGIN' || e.code === 'OPS_UNREACHABLE') throw e;
        return null;
      });
      const [assigneeData, connectorsRaw, storesRaw, worksRaw, platformTree, desktopsRaw] = await Promise.all([
        safe(opsPost('/1.0.0/work-order/create/assignees', { issueType })),
        safe(opsPost('/1.0.0/work-order/create/connectors', {
          tenantId: ctx.tenantId, jobUuid: ctx.jobUuid,
          runStartDate: range0.start, runEndDate: range0.end
        })),
        safe(opsPost('/1.0.0/work-order/create/stores', {
          tenantId: ctx.tenantId, jobUuid: ctx.jobUuid
        })),
        safe(opsPost('/1.0.0/work-order/create/works', {
          tenantId: ctx.tenantId, jobUuid: ctx.jobUuid,
          runStartDate: range0.start, runEndDate: range0.end
        })),
        safe(opsPost('/1.0.0/sys-dict/tree', { dictType: 'qymall-channel-platform' })),
        safe(opsPost('/1.0.0/work-order/create/desktops', {
          tenantId: ctx.tenantId, jobUuid: ctx.jobUuid
        }))
      ]);
      if (token !== S.reviewToken || !S.open) return;
      S.assignees = normalizeAssignees(assigneeData);
      if (!S.assignees.length) {
        S.assignees = [{
          type: 'USER', userId: DEFAULT_ASSIGNEE.userId, label: DEFAULT_ASSIGNEE.label,
          deptId: '3', deptName: '工单运维', display: `${DEFAULT_ASSIGNEE.label} · 工单运维`
        }];
      }
      S.connectorOptions = buildConnectorOptions(connectorsRaw, ctx);
      S.storeCatalog = buildStoreCatalog(storesRaw, ctx);
      S.workCatalog = buildWorkCatalog(worksRaw, ctx);
      S.platformTree = Array.isArray(platformTree) ? platformTree : [];
      S.desktopOptions = (Array.isArray(desktopsRaw) ? desktopsRaw : []).map(item => ({
        desktopId: String(item.desktopId || item.value || item.id || ''),
        label: item.label || item.name || String(item.desktopId || '')
      })).filter(x => x.desktopId);
      const failedConnector = (ctx.errorItems || []).find(item => clean(item.connectorName));
      const defaultConnector = clean(ctx.connectorName) ||
        (failedConnector && clean(failedConnector.connectorName)) ||
        (S.connectorOptions[0] && S.connectorOptions[0].label) || '';
      const form = makeInitialForm(ctx);
      form.issueType = issueType;
      applyConnectorDefaults(form, defaultConnector);
      form.desktopId = S.desktopOptions[0] ? S.desktopOptions[0].desktopId : '';
      S.form = form;
      S.error = '';
      if (/失败|异常/.test(ctx.taskStatusText || '') && !(ctx.errorItems && ctx.errorItems.length)) {
        S.error = '未读取到连接器级详细报错，请确认并补充问题描述后再提交。';
      }
      S.step = 'edit';
      render();
    } catch (e) {
      if (token !== S.reviewToken) return;
      if (e.code === 'OPS_UNREACHABLE') {
        S.netFailed = true;
        S.error = e.message;
        render();
        return;
      }
      if (e.code === 'NEED_LOGIN') {
        /* 登录步已移除：展示详细同步失败信息并停在加载态等待用户重试 */
        S.authFailed = true;
        S.error = e.message;
        render();
        return;
      }
      S.open = false;
      S.form = null;
      S.step = 'edit';
      render();
      setRowButton(btn, 'normal');
      toast('无法打开工单模板：' + e.message, 'err', 9000);
      console.error(LOG_TAG, '打开工单模板失败', e);
    }
  }

  async function retryLoad() {
    if (S.sourceKey) {
      await openReviewSheet(S.context, S.sourceButton, S.sourceKey, S.sourceOpTd);
    } else {
      await prepareForm();
    }
  }

  async function reloadAssignees(issueType) {
    if (S.issueLoading) return;
    S.issueLoading = true;
    /* 加载开始/结束均走原位补丁（禁用类型下拉 + 负责人候选刷新），不再整树重绘闪屏 */
    if (!patchIssueTypeDom()) render();
    try {
      const list = await opsPost('/1.0.0/work-order/create/assignees', { issueType });
      S.assignees = normalizeAssignees(list);
      if (!S.assignees.some(a => a.userId === S.form.handlerUserId)) {
        S.form.handlerUserId = pickDefaultAssignee();
      }
      S.issueLoading = false;
      if (!patchIssueTypeDom()) render();
    } catch (e) {
      S.issueLoading = false;
      if (e.code === 'OPS_UNREACHABLE') {
        S.error = e.message;
        render();
        return;
      }
      if (e.code === 'NEED_LOGIN') {
        /* 登录步已移除：留在编辑步展示详细错误，修复登录态后可重试切换 */
        S.error = e.message;
        render();
        return;
      }
      /* 失败需展示顶部错误条，回退整树渲染 */
      S.error = '负责人候选刷新失败：' + e.message;
      render();
    }
  }

  async function openSheet(context) {
    const ctx = Object.assign({}, context || {});
    if (!ctx.tenantId) ctx.tenantId = getPortalTenantId();
    if (!ctx.tenantName) ctx.tenantName = getPortalTenantName();
    S.context = ctx;
    S.sourceKey = '';
    S.sourceOpTd = null;
    S.open = true;
    S.step = 'loading';
    S.error = '';
    S.result = null;
    S.authFailed = false;
    S.netFailed = false;
    ensureUI();
    /* 不做前置登录校验：直接复用运维系统登录态拉取目录，拿不到 token 时展示详细错误并支持重试 */
    await prepareForm();
  }

  async function onClick(event) {
    if (!event.target.closest('.qsbt-combo')) {
      shadow.querySelectorAll('.qsbt-combo-panel').forEach(p => { p.hidden = true; });
    }
    const actionEl = event.target.closest('[data-a]');
    if (!actionEl) return;
    const action = actionEl.getAttribute('data-a');
    if (action === 'combo-toggle') {
      event.preventDefault();
      const panel = shadow.querySelector('#' + actionEl.getAttribute('data-target'));
      if (!panel) return;
      const show = panel.hidden;
      shadow.querySelectorAll('.qsbt-combo-panel').forEach(p => { p.hidden = true; });
      panel.hidden = !show;
      if (!panel.hidden) {
        const body = shadow.querySelector('.qsbt-body');
        let rect = { top: 0, bottom: 0 };
        let bodyRect = { top: 0, bottom: (typeof window !== 'undefined' && window.innerHeight) || 800 };
        if (typeof actionEl.getBoundingClientRect === 'function') rect = actionEl.getBoundingClientRect();
        if (body && typeof body.getBoundingClientRect === 'function') bodyRect = body.getBoundingClientRect();
        const spaceBelow = bodyRect.bottom - rect.bottom - 12;
        const spaceAbove = rect.top - bodyRect.top - 12;
        const openUp = spaceBelow < 160 && spaceAbove > spaceBelow;
        panel.classList.toggle('up', openUp);
        panel.style.setProperty('--combo-max', Math.max(96, Math.min(224, (openUp ? spaceAbove : spaceBelow) - 52)) + 'px');
        const input = panel.querySelector('input:not([type="checkbox"])');
        if (input) {
          input.value = '';
          filterComboPanel(panel, '');
          setTimeout(() => { if (input.focus) input.focus(); }, 20);
        }
      }
      return;
    }
    if (action === 'pick-assignee') {
      event.preventDefault();
      if (!S.form) return;
      const userId = actionEl.getAttribute('data-user-id') || '';
      const display = actionEl.getAttribute('data-display') || '';
      const hidden = shadow.querySelector('#qsbtAssigneeValue');
      const summary = shadow.querySelector('#qsbtAssigneeTrigger .qsbt-combo-summary');
      if (hidden) hidden.value = userId;
      if (summary) summary.textContent = display || '请选择负责人';
      const panel = actionEl.closest('.qsbt-combo-panel');
      if (panel) panel.hidden = true;
      if (panel) panel.querySelectorAll('.qsbt-option').forEach(el => el.classList.toggle('selected', el === actionEl));
      S.form.handlerUserId = userId;
      S.form.assigneeText = display;
      return;
    }
    if (action === 'clear-multi') {
      event.preventDefault();
      const kind = actionEl.getAttribute('data-kind');
      const isWork = kind === 'works';
      shadow.querySelectorAll(`input[name="${isWork ? 'qsbtWorkItem' : 'qsbtStoreItem'}"]`).forEach(el => { el.checked = false; });
      updateComboSummary(kind);
      return;
    }
    if (action === 'close' || action === 'close-done') {
      event.preventDefault();
      closeSheet();
      return;
    }
    if (action === 'remove-attach') {
      event.preventDefault();
      if (S.form) S.form = Object.assign({}, S.form, readForm());
      const idx = Number(actionEl.getAttribute('data-index'));
      if (!Number.isNaN(idx)) {
        revokeAttachmentUrl(S.attachments[idx]);
        S.attachments.splice(idx, 1);
      }
      /* 原位刷新附件区，不整树重绘 */
      if (!patchAttachmentsDom()) render();
      return;
    }
    if (action === 'preview-attach') {
      event.preventDefault();
      const idx = Number(actionEl.getAttribute('data-index'));
      const a = Number.isNaN(idx) ? null : (S.attachments || [])[idx];
      if (a && a.previewUrl) showImageView(a);
      return;
    }
    if (action === 'close-imgview') {
      event.preventDefault();
      hideImageView();
      return;
    }
    if (action === 'use-connector') {
      const input = shadow.querySelector('#qsbtTicketTitle');
      if (input) {
        const subject = (S.form && S.form.connectorName) || S.context.connectorName || S.context.planName || '取数宝任务';
        input.value = subject + '｜执行报错';
        S.form.titleMode = 'manual';
      }
      return;
    }
    if (action === 'use-error') {
      const input = shadow.querySelector('#qsbtTicketTitle');
      if (input) {
        input.value = shortError(S.context) || makeTitle(S.context);
        S.form.titleMode = 'manual';
      }
      return;
    }
    if (action === 'submit-review') {
      event.preventDefault();
      if (!S.form || S.step === 'submitting') return;
      const f = readForm();
      S.form = Object.assign({}, S.form, f);
      S.form.assigneeText = f.assigneeText;
      const err = validateForm(f);
      if (err) { S.error = err; render(); return; }
      S.error = '';
      await submitTicket();
      return;
    }
    if (action === 'preview') {
      event.preventDefault();
      if (!S.form) return;
      const f = readForm();
      S.form = Object.assign({}, S.form, f);
      S.form.assigneeText = f.assigneeText;
      const err = validateForm(f);
      if (err) { S.error = err; render(); return; }
      S.error = '';
      S.step = 'preview';
      render();
      return;
    }
    if (action === 'back') {
      event.preventDefault();
      S.error = '';
      S.step = 'edit';
      render();
      return;
    }
    if (action === 'confirm') {
      event.preventDefault();
      const ack = shadow.querySelector('#qsbtAck');
      if (!ack || !ack.checked) {
        toast('请先勾选“我已核对”', 'err');
        return;
      }
      await submitTicket();
      return;
    }
    if (action === 'copy-order') {
      const orderNo = (S.result && (S.result.orderNo || S.result.id)) || '';
      if (!orderNo) return;
      try {
        await navigator.clipboard.writeText(orderNo);
        toast('工单号已复制', 'ok');
      } catch (e) {
        toast('复制失败，请手动选择工单号', 'err');
      }
      return;
    }
    if (action === 'retry-load') {
      event.preventDefault();
      await retryLoad();
      return;
    }
  }

  async function onChange(event) {
    const target = event.target;
    if (!target) return;
    if (target.id === 'qsbtAck') {
      const btn = shadow.querySelector('#qsbtConfirm');
      if (btn) btn.disabled = S.step === 'submitting' || !target.checked;
      return;
    }
    if (target.id === 'qsbtIssueType') {
      if (!S.form) return;
      const f = readForm();
      S.form = Object.assign({}, S.form, f, { issueType: target.value });
      if (target.value === 'CONNECTOR_DEVELOPMENT') {
        S.form.mainPlatform = '';
        S.form.subPlatform = '';
      }
      /* 先原位补丁切换表单结构（不整树重绘），再由 reloadAssignees 补丁加载负责人 */
      if (!patchIssueTypeDom()) render();
      await reloadAssignees(target.value);
      return;
    }
    if (target.id === 'qsbtConnector') {
      if (!S.form) return;
      S.form = Object.assign({}, S.form, readForm());
      applyConnectorDefaults(S.form, target.value);
      /* 只同步受控字段，不整树重绘（切换连接器原会闪屏） */
      if (!patchSelectionDom()) render();
      return;
    }
    if (target.id === 'qsbtMainPlatform') {
      if (!S.form) return;
      S.form = Object.assign({}, S.form, readForm(), {
        mainPlatform: target.value,
        subPlatform: ''
      });
      render();
      return;
    }
    if (target.id === 'qsbtSubPlatform') {
      if (S.form) S.form.subPlatform = target.value;
      return;
    }
    if (target.id === 'qsbtDesktop') {
      if (S.form) S.form.desktopId = target.value;
      return;
    }
    if (target.id === 'qsbtRobotCanStop') {
      if (!S.form) return;
      S.form = Object.assign({}, S.form, readForm(), { robotCanStop: target.value });
      const timeBox = shadow.querySelector('#qsbtRobotTime');
      if (timeBox) timeBox.hidden = target.value !== '1';
      if (target.value !== '1') {
        S.form.robotStopStart = '';
        S.form.robotStopEnd = '';
        ['StartHour', 'StartMinute', 'EndHour', 'EndMinute'].forEach(k => {
          const el = shadow.querySelector('#qsbtRobotStop' + k);
          if (el) el.value = '';
        });
      } else if (!S.form.robotStopStart || !S.form.robotStopEnd) {
        /* 切回“可停”且未选时段时，默认补全天时间 */
        S.form.robotStopStart = '00:00';
        S.form.robotStopEnd = '23:59';
        [['StartHour', '00'], ['StartMinute', '00'], ['EndHour', '23'], ['EndMinute', '59']].forEach(([k, v]) => {
          const el = shadow.querySelector('#qsbtRobotStop' + k);
          if (el) el.value = v;
        });
      }
      /* 选是/否只展开/收起时间，不重绘整个模板 */
      return;
    }
    if (target.id === 'qsbtAttachInput') {
      const files = Array.from(target.files || []);
      target.value = '';
      uploadAttachmentFiles(files);
      return;
    }
    if (target.name === 'qsbtStoreItem') {
      updateComboSummary('stores');
      return;
    }
    if (target.name === 'qsbtWorkItem') {
      if (target.checked) {
        /* Work 单选：勾选一项时取消其余勾选 */
        shadow.querySelectorAll('input[name="qsbtWorkItem"]').forEach(el => { if (el !== target) el.checked = false; });
      }
      updateComboSummary('works');
      applyWorkSelection(target.checked ? target.value : '');
      return;
    }
  }

  function onInput(event) {
    if (event.target && event.target.id === 'qsbtTicketTitle') {
      if (S.form) S.form.titleMode = 'manual';
    }
    if (event.target && event.target.id === 'qsbtDescription') {
      /* 用户手动编辑过描述：切 Work/连接器时不再自动覆盖 */
      if (S.form) S.form.descriptionEdited = true;
    }
    if (event.target && (event.target.id === 'qsbtAssigneeSearch' ||
      event.target.id === 'qsbtStoreSearch' || event.target.id === 'qsbtWorkSearch')) {
      const panel = event.target.closest('.qsbt-combo-panel');
      if (panel) filterComboPanel(panel, event.target.value);
    }
  }

  function onPaste(event) {
    if (!event.target || event.target.id !== 'qsbtPaste') return;
    const data = event.clipboardData;
    if (!data) return;
    const fromItems = Array.from(data.items || [])
      .filter(item => item.kind === 'file')
      .map(item => item.getAsFile())
      .filter(Boolean);
    const files = fromItems.length ? fromItems : Array.from(data.files || []);
    if (!files.length) return;
    event.preventDefault();
    uploadAttachmentFiles(files);
  }

  function buildPayload(f) {
    const manual = f.issueType === 'CONNECTOR_DEVELOPMENT';
    const env = f.issueType === 'ENVIRONMENT_EXCEPTION';
    const selectedWorks = new Set((f.workUuids || []).map(String));
    const storeIds = (f.storeIds || []).filter(id => id && !String(id).startsWith('name:')).map(String);
    const items = manual ? [] : (S.workCatalog || []).filter(w => selectedWorks.has(w.workUuid)).map(w => ({
      workUuid: w.workUuid,
      executeOrderUuid: w.executeOrderUuid || undefined,
      storeIds
    }));
    const range = runDateRange(S.context);
    const payload = {
      requestId: randomHex(16),
      title: f.title.slice(0, 120),
      issueType: f.issueType,
      priority: f.priority,
      description: f.description.slice(0, 8000),
      handlerUserId: f.handlerUserId,
      attachments: (S.attachments || []).map(a => ({
        fileId: a.fileId,
        fileName: a.fileName,
        mimeType: a.mimeType,
        fileSize: a.fileSize
      }))
    };
    if (manual) {
      payload.mainPlatform = f.mainPlatform || undefined;
      payload.subPlatform = f.subPlatform || undefined;
    } else {
      payload.tenantId = String(S.context.tenantId || '');
      payload.jobUuid = S.context.jobUuid || undefined;
      payload.runStartDate = range.start;
      payload.runEndDate = range.end;
      if (env) {
        payload.desktopId = f.desktopId || undefined;
      } else {
        payload.connectorId = f.connectorId || connectorOptionByName(f.connectorName).connectorId || undefined;
      }
      payload.workItems = items;
      if (f.robotCanStop !== '' && f.robotCanStop != null) {
        payload.robotCanStop = Number(f.robotCanStop);
        if (Number(f.robotCanStop) === 1) {
          payload.robotStopStartTime = f.robotStopStart ? f.robotStopStart.slice(0, 5) + ':00' : undefined;
          payload.robotStopEndTime = f.robotStopEnd ? f.robotStopEnd.slice(0, 5) + ':00' : undefined;
        }
      }
    }
    return payload;
  }

  function randomHex(bytes) {
    const arr = new Uint8Array(bytes || 16);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(arr);
    else for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
    return Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
  }

  async function submitTicket() {
    if (S.step === 'submitting') return;
    if (S.previewMode) {
      S.result = { orderNo: 'WO202611271430000000001', id: 'preview' };
      S.step = 'success';
      render();
      return;
    }
    const f = S.form;
    const payload = buildPayload(f);
    S.step = 'submitting';
    S.error = '';
    render();
    try {
      const data = await opsPost('/1.0.0/work-order/create', payload);
      S.result = data || {};
      const createdId = data && data.id ? String(data.id) : '';
      const orderNo = (data && (data.orderNo || data.id)) || '创建成功';
      if (f.handlerUserId) gmSet(LAST_ASSIGNEE_KEY, f.handlerUserId);
      if (S.sourceKey) {
        saveCreatedTicket(S.sourceKey, { id: createdId, orderNo });
        updateTicketRowBtn(S.sourceOpTd, { id: createdId, orderNo });
      }
      if (createdId || (data && data.orderNo)) {
        const assignee = S.assignees.find(a => a.userId === f.handlerUserId);
        recordTicketHistory({
          id: createdId,
          orderNo: String((data && data.orderNo) || createdId),
          title: String(f.title || ''),
          connectorName: String(f.connectorName || ''),
          description: String(f.description || ''),
          tenantId: String((S.context && S.context.tenantId) || ''),
          tenantName: String((S.context && S.context.tenantName) || ''),
          handlerName: String((assignee && assignee.label) || f.assigneeText || ''),
          status: 'PENDING',
          statusName: TICKET_STATUS_META.PENDING.label,
          syncedAt: Date.now()
        });
      }
      S.step = 'success';
      render();
      console.info(LOG_TAG, '工单创建成功', orderNo, S.context && S.context.planName, S.context && S.context.workUuid);
    } catch (e) {
      if (e.code === 'OPS_UNREACHABLE') {
        S.step = 'edit';
        S.error = e.message;
        render();
        return;
      }
      if (e.code === 'NEED_LOGIN') {
        openOpsSyncTab();
        S.step = 'edit';
        S.error = '工单系统登录态已失效，已尝试后台重新同步；请确认新打开的运维系统页签已登录后，再点“确认创建工单”重试。';
        render();
        return;
      }
      S.step = 'edit';
      let msg = '创建失败：' + e.message;
      if (/异常运行记录|Work/i.test(e.message || '')) {
        msg += ' 请在“异常运行记录（Work）”中选择失败的 Work；若该任务确实没有异常 Work，可不选 Work 并把问题类型改为“其他”后再试。';
      }
      S.error = msg;
      render();
    }
  }

  /* ------------------------------------------------------------------ *
   * 调试句柄与导出（供 chrome-devtools 热注入与 qsbt_preview=1 预览使用）
   * ------------------------------------------------------------------ */
  pageWin.__QSBT_TICKET__ = {
    openSheet,
    openReviewSheet,
    closeSheet,
    getState: () => ({ open: S.open, step: S.step, error: S.error, form: S.form, context: S.context, assignees: S.assignees }),
    getPrioritySlider: () => prioritySliderInst,
    /* 供 chrome-devtools 热注入调试与回归测试使用 */
    prioritySlider: {
      create: createPrioritySlider,
      snap: snapPriorityLevel,
      mix: levelMixAt,
      ease: priorityEase,
      contourPoint: capsuleContourPoint,
      buildArc: buildUrgentArc,
      buildWrapArc: buildDiagonalWrapArc,
      LEVELS: PRIORITY_LEVELS,
      VALUE_BY_LEVEL: PRIORITY_VALUE_BY_LEVEL
    }
  };

  return { openReviewSheet, openSheet, closeSheet, destroy, getState: pageWin.__QSBT_TICKET__.getState };
})();

  // ═══════════════════════════════════════════════════════════════
  // 日期 Tab 运行中任务徽章（按 exeOrder/record/new 一次拉取近一个月运行中单据）
  // ═══════════════════════════════════════════════════════════════
  const DATE_RUN_THROTTLE_MS = 3000;
  const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
  const dateRunningMap = new Map(); // date(YYYY-MM-DD) -> Array<{ planId, planName, startTime, orderCount }>
  let dateRunningFetchedAt = 0;
  let dateRunningInFlight = false;
  let dateRunningAbort = null;
  let dateRunningTipEl = null;
  let dateRunningTipHideTimer = null;
  let dateRunningRenderTimer1 = null;
  let dateRunningRenderTimer2 = null;

  function groupRunningOrdersByDate(records) {
    const grouped = new Map();
    if (!Array.isArray(records)) return grouped;
    for (const r of records) {
      if (!r || typeof r !== 'object') continue;
      const startTime = typeof r.startTime === 'string' ? r.startTime.trim() : '';
      const date = startTime.slice(0, 10);
      if (!DATE_KEY_RE.test(date)) continue;
      let planMap = grouped.get(date);
      if (!planMap) {
        planMap = new Map();
        grouped.set(date, planMap);
      }
      const key = String(r.planId || r.planName || r.exeOrderUuid || '');
      if (!key) continue;
      const existing = planMap.get(key);
      if (existing) {
        existing.orderCount += 1;
      } else {
        planMap.set(key, {
          planId: r.planId != null ? String(r.planId) : '',
          planName: r.planName || '未命名计划',
          startTime,
          orderCount: 1
        });
      }
    }
    const result = new Map();
    for (const [date, planMap] of grouped.entries()) {
      result.set(date, Array.from(planMap.values()));
    }
    return result;
  }

  function hideDateRunningTip() {
    clearTimeout(dateRunningTipHideTimer);
    dateRunningTipHideTimer = null;
    if (dateRunningTipEl) dateRunningTipEl.style.display = 'none';
  }

  function scheduleHideDateRunningTip() {
    clearTimeout(dateRunningTipHideTimer);
    dateRunningTipHideTimer = setTimeout(() => {
      dateRunningTipHideTimer = null;
      if (dateRunningTipEl) dateRunningTipEl.style.display = 'none';
    }, 160);
  }

  function ensureDateRunningTip() {
    if (dateRunningTipEl && document.body.contains(dateRunningTipEl)) return dateRunningTipEl;
    const tip = document.createElement('div');
    tip.id = 'qsb-date-run-tip';
    tip.className = 'qsb-date-run-tip';
    tip.addEventListener('mouseenter', () => {
      clearTimeout(dateRunningTipHideTimer);
      dateRunningTipHideTimer = null;
    });
    tip.addEventListener('mouseleave', scheduleHideDateRunningTip);
    document.body.appendChild(tip);
    dateRunningTipEl = tip;
    return tip;
  }

  function showDateRunningTip(badge, date) {
    const items = dateRunningMap.get(date);
    if (!items || !items.length) {
      hideDateRunningTip();
      return;
    }
    clearTimeout(dateRunningTipHideTimer);
    dateRunningTipHideTimer = null;
    const tip = ensureDateRunningTip();
    tip.textContent = '';

    const hd = document.createElement('div');
    hd.className = 'qsb-date-run-tip-hd';
    hd.textContent = `${date} 运行中（${items.length} 个计划）`;
    tip.appendChild(hd);

    const list = document.createElement('div');
    list.className = 'qsb-date-run-tip-list';
    for (const it of items) {
      const row = document.createElement('div');
      row.className = 'qsb-date-run-tip-item';
      const nameEl = document.createElement('div');
      nameEl.className = 'qsb-date-run-tip-name';
      nameEl.textContent = it.planName;
      const metaEl = document.createElement('div');
      metaEl.className = 'qsb-date-run-tip-meta';
      metaEl.textContent = `开始于 ${it.startTime}` + (it.orderCount > 1 ? ` · ${it.orderCount} 个执行单` : '');
      row.appendChild(nameEl);
      row.appendChild(metaEl);
      list.appendChild(row);
    }
    tip.appendChild(list);

    tip.style.display = 'block';
    if (typeof badge.getBoundingClientRect === 'function') {
      const r = badge.getBoundingClientRect();
      const tw = tip.offsetWidth || 260;
      const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280;
      const left = Math.max(12, Math.min(r.left + (r.width || 0) / 2 - tw / 2, vw - tw - 12));
      tip.style.left = `${left}px`;
      tip.style.top = `${r.bottom + 8}px`;
    }
  }

  function renderDateRunningBadges() {
    if (!isTaskExecuteActive()) return;
    const tabs = Array.from(document.querySelectorAll('div[data-date]'))
      .filter(el => DATE_KEY_RE.test(el.getAttribute('data-date') || ''));
    if (!tabs.length) {
      hideDateRunningTip();
      return;
    }

    const strip = tabs[0].parentElement;
    const wasNearRight = Boolean(
      strip && typeof strip.scrollWidth === 'number' && typeof strip.clientWidth === 'number'
      && (strip.scrollWidth - strip.clientWidth - (strip.scrollLeft || 0)) < 40
    );

    isSelfModifyingDOM = true;
    try {
      for (const tab of tabs) {
        const date = tab.getAttribute('data-date');
        const items = dateRunningMap.get(date);
        const count = items ? items.length : 0;
        const existing = tab.querySelector('.qsb-date-run-badge');

        if (!count) {
          if (existing) existing.remove();
          continue;
        }
        if (existing) {
          const numEl = existing.querySelector('.qsb-date-run-num');
          if (numEl && numEl.textContent !== String(count)) numEl.textContent = String(count);
          continue;
        }

        const badge = document.createElement('span');
        badge.className = 'qsb-date-run-badge';
        badge.setAttribute('data-qsb-date-run', date);
        const dot = document.createElement('span');
        dot.className = 'qsb-date-run-dot';
        const num = document.createElement('span');
        num.className = 'qsb-date-run-num';
        num.textContent = String(count);
        badge.appendChild(dot);
        badge.appendChild(num);
        badge.addEventListener('mouseenter', () => showDateRunningTip(badge, date));
        badge.addEventListener('mouseleave', scheduleHideDateRunningTip);
        tab.appendChild(badge);
      }
      if (strip && wasNearRight) {
        strip.scrollLeft = strip.scrollWidth;
      }
    } finally {
      isSelfModifyingDOM = false;
    }
  }

  function getIndustryProductsParam() {
    try {
      return new URLSearchParams(location.search || '').get('industryProducts') || '1';
    } catch (_) {
      return '1';
    }
  }

  function scheduleDateRunningRerender() {
    clearTimeout(dateRunningRenderTimer1);
    clearTimeout(dateRunningRenderTimer2);
    dateRunningRenderTimer1 = setTimeout(() => {
      dateRunningRenderTimer1 = null;
      renderDateRunningBadges();
    }, 150);
    dateRunningRenderTimer2 = setTimeout(() => {
      dateRunningRenderTimer2 = null;
      renderDateRunningBadges();
    }, 600);
  }

  function syncDateRunningCounts({ fromDateList = false, force = false } = {}) {
    if (!isTaskExecuteActive()) return;
    if (fromDateList) scheduleDateRunningRerender();
    const hasDateTabs = Boolean(document.querySelector('div[data-date]'));
    if (!fromDateList && !hasDateTabs) return;

    const now = Date.now();
    if (!force && (dateRunningInFlight || (dateRunningFetchedAt && now - dateRunningFetchedAt < DATE_RUN_THROTTLE_MS))) {
      renderDateRunningBadges();
      return;
    }

    if (dateRunningAbort) {
      dateRunningAbort.abort();
      dateRunningAbort = null;
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    dateRunningAbort = controller;
    dateRunningInFlight = true;

    portalPost('/exeOrder/record/new', {
      pageNo: 1,
      pageSize: 500,
      industryProducts: getIndustryProductsParam(),
      dateQuery: '1',
      jobName: '',
      rpaStatus: RPA_STATUS.RUNNING
    }, { signal: controller?.signal, withMenuCode: true })
      .then(res => {
        if (!isTaskExecuteActive() || dateRunningAbort !== controller) return;
        if (res && String(res.code) === '10000' && Array.isArray(res.bizData?.records)) {
          const grouped = groupRunningOrdersByDate(res.bizData.records);
          dateRunningMap.clear();
          for (const [d, list] of grouped.entries()) dateRunningMap.set(d, list);
          dateRunningFetchedAt = Date.now();
          renderDateRunningBadges();
        }
      })
      .catch(err => {
        if (err && err.name === 'AbortError') return;
      })
      .finally(() => {
        if (dateRunningAbort === controller) {
          dateRunningAbort = null;
          dateRunningInFlight = false;
        }
      });
  }

  function cleanupDateRunningBadges() {
    if (dateRunningAbort) {
      dateRunningAbort.abort();
      dateRunningAbort = null;
    }
    dateRunningInFlight = false;
    dateRunningFetchedAt = 0;
    dateRunningMap.clear();
    clearTimeout(dateRunningTipHideTimer);
    dateRunningTipHideTimer = null;
    clearTimeout(dateRunningRenderTimer1);
    dateRunningRenderTimer1 = null;
    clearTimeout(dateRunningRenderTimer2);
    dateRunningRenderTimer2 = null;
    isSelfModifyingDOM = true;
    try {
      document.querySelectorAll('.qsb-date-run-badge').forEach(el => el.remove());
      if (dateRunningTipEl) {
        dateRunningTipEl.remove();
        dateRunningTipEl = null;
      }
    } finally {
      isSelfModifyingDOM = false;
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // 注册：任务运行记录页（筛选 + 报错外显 + 机器人列 + 一键提工单 + 日期运行中徽章）
  // ═══════════════════════════════════════════════════════════════
  onResponse('/job/record/new', {
    onRequest(body, url, reqContext) {
      if (!isModuleEnabled('taskExecute') || raState.activeView || raState.internalL1Depth > 0) return;
      tryExtractDateFromBody(body, url, reqContext);
    },
    onResponse(data, url, reqContext) {
      if (!isModuleEnabled('taskExecute') || raState.activeView || raState.internalL1Depth > 0) return;
      onListResponseReceived(data, url, reqContext); // 从响应体取记录，排队预加载
      syncDateRunningCounts();
    }
  });

  onResponse('/record/date/list', {
    onResponse() {
      if (!isModuleEnabled('taskExecute')) return;
      syncDateRunningCounts({ fromDateList: true });
    }
  });

  registerPage({
    name: 'taskExecute',
    route: TASK_EXECUTE_ROUTE,
    isUiPresent: () => Boolean(document.querySelector('.qsb-filter-bar')),
    setup(state) {
      const runId = ++state.runId;
      state.loopRunning = true;
      const finish = () => {
        if (runId === state.runId) state.loopRunning = false;
      };

      ensureFieldSettingObserver();
      syncFieldSettingPanel();
      if (botColConfig.visible) ensureBotMapLoaded();
      syncBotColumn();
      syncTicketButtons();
      bindResultModalTrigger();
      syncDateRunningCounts();

      let retries = 0;
      const tryInject = () => {
        if (runId !== state.runId || !TASK_EXECUTE_ROUTE.test(location.pathname)) { finish(); return; }
        if (retries >= INJECT_MAX_RETRIES) {
          console.warn(LOG_TAG, '超时：未找到目标表单');
          finish();
          return;
        }
        if (injectFilterBar()) {
          state.barInjected = true;
          console.log(LOG_TAG, '筛选栏已注入');
          finish();
          setTimeout(() => {
            if (!isTaskExecuteActive()) return;
            syncBotColumn();
            syncTicketButtons();
            attachTooltipListeners();
            syncDateRunningCounts();
          }, 1000);
        } else {
          retries++;
          setTimeout(tryInject, INJECT_RETRY_MS);
        }
      };
      tryInject();
    },
    teardown() {
      // 1. 物理移除筛选栏注入的 DOM 节点，防止下次进入命中已死节点导致 filterInput 锁死为 null
      document.querySelectorAll('.qsb-filter-form-item, .qsb-filter-bar').forEach(el => el.remove());
      filterInput = null;         // 页码/筛选框句柄随 DOM 一起失效，清空避免跨页残留
      countBadge = null;
      filterAnchorBtn = null;

      // 1.1 热停用模块时同步清理表格行报错外显条、状态格标记与店铺筛选隐藏状态，100% 恢复原生页面
      document.querySelectorAll('.qsb-status-bar').forEach(el => el.remove());
      document.querySelectorAll('.qsb-status-cell').forEach(td => {
        td.classList?.remove('qsb-status-cell');
        td.removeAttribute?.('data-job-uuid');
        td.removeAttribute?.('data-date');
        if (td.style && td.style.cursor === 'pointer') td.style.cursor = '';
      });
      document.querySelectorAll('.ant-table-tbody tr.ant-table-row').forEach(tr => {
        if (tr.style && tr.style.display === 'none') tr.style.display = '';
      });

      // 2. 解除窗口 resize 监听器
      if (alignHooked) {
        window.removeEventListener('resize', onFilterBarResize);
        alignHooked = false;
      }

      // 3. 断开表格与自定义字段面板 MutationObserver 并清理防抖定时器
      disconnectTableObserver();
      disconnectFieldSettingObserver();
      cleanupBotDrag();
      removeFieldSettingInjected();
      removeBotColumn(getMainTable());
      removeTicketButtons();
      cleanupDateRunningBadges();
      TicketWizard.destroy();
      ticketRowBusy = false;

      // 4. 清理延迟绑定与防抖定时器，杜绝离开页面后的异步 DOM 操作
      clearTimeout(filterDebounceTimer);
      filterDebounceTimer = null;
      clearTimeout(_attachDebounce);
      _attachDebounce = null;
      clearTimeout(postListBindTimer);
      postListBindTimer = null;

      // 5. 清理对表格 DOM 与计划机器人映射的强引用缓存
      _statusColCache = { table: null, idx: -1 };
      _storeColIdx = -1;
      if (botMapAbort) { botMapAbort.abort(); botMapAbort = null; }
      pauseBotFallbackWorker();
      botMapPromise = null;
      botMapLoaded = false;
      planBotById.clear();
      planBotByJobUuid.clear();
      jobPlanMap.clear();
      jobRecordMeta.clear();
      searchedBotKeywords.clear();
      observedFieldMeta.clear();
      observedFieldOrder = [];

      // 6. 中断当前预加载网络请求并关闭浮层（不清除已有正确缓存）
      resetPreloadState();
    }
  });

  // ═══════════════════════════════════════════════════════════════
  // 注册：数据中心页（展开行内「导出Excel」列）
  // 导出的是「表字段映射」，字段定义只有一个来源：conn/mapper/get。
  // 页面列表本身不返回字段，所以点按钮时才按需请求，点一次缓存一个连接器。
  // ═══════════════════════════════════════════════════════════════
  const EXPORT_COL_LABEL = '导出Excel';
  const tableDefCache = new Map();     // connectorId -> Promise<表定义数组>
  let exportObserver = null;
  let exportInjectTimer = null;

  /** 表头纯文字：扣掉自己塞进去的按钮节点，否则 headerIndex 再也匹配不上原文 */
  function headerText(th) {
    if (!th) return '';
    const nodes = th.childNodes;
    if (!nodes || !nodes.length) return (th.textContent || '').trim();   // 桩环境 / 无子节点
    let out = '';
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (node.nodeType === 1 && node.dataset && node.dataset.qsbCopy) continue;   // 本脚本的复制按钮
      out += node.textContent || '';
    }
    return out.trim();
  }

  /** 按表头文字取列索引：站点调列序不会指错 */
  function headerIndex(scope, label) {
    if (!scope) return -1;
    const ths = scope.querySelectorAll('thead th');
    for (let i = 0; i < ths.length; i++) {
      if (headerText(ths[i]) === label) return i;
    }
    return -1;
  }

  /** 嵌套表的行往上找所属的连接器行，取 connectorId 与连接器名称 */
  function findOwnerRow(innerRow) {
    const expandedTr = innerRow.closest('tr.ant-table-expanded-row') || innerRow.closest('tr');
    let prev = expandedTr ? expandedTr.previousElementSibling : null;
    while (prev && !prev.classList.contains('ant-table-row')) prev = prev.previousElementSibling;
    if (!prev) return { id: '', name: '' };

    // 外层表是 fixed-header，表头在另一个 table 里，得从 container 里找
    const outerTable = prev.closest('table');
    const container = outerTable && outerTable.closest('.ant-table-container');
    const headScope = (container && container.querySelector('.ant-table-header')) || outerTable;
    const idx = headerIndex(headScope, '连接器名称');
    const cell = prev.querySelectorAll('td')[idx >= 0 ? idx : 1];
    return {
      id: prev.getAttribute('data-row-key') || '',
      name: cell ? (cell.textContent || '').trim() : ''
    };
  }

  function injectExportColumns() {
    const tables = document.querySelectorAll('.ant-table-expanded-row table');
    for (const table of tables) {
      const enIdx = headerIndex(table, '表英文名称');
      if (enIdx < 0) continue;
      const cnIdx = headerIndex(table, '表中文名称');

      // 嵌套表是 table-layout:auto，而 colgroup 只有 6 个 <col> 却对应 9 列：
      // 不补一个 <col>，新列会白拿 20% 宽度、还把后面几列挤瘦。
      // 在「表英文名称」后面插一条固定宽度，后面的列宽比例就回到原来的样子。
      const colgroup = table.querySelector('colgroup');
      if (colgroup && !colgroup.querySelector('col[data-qsb-export]') && colgroup.children[1]) {
        const col = document.createElement('col');
        col.setAttribute('data-qsb-export', '');
        col.style.width = '96px';
        colgroup.children[1].insertAdjacentElement('afterend', col);
      }

      const anchorTh = table.querySelectorAll('thead th')[enIdx];
      if (anchorTh && !table.querySelector('thead th[data-qsb-export]')) {
        const th = document.createElement('th');
        th.className = anchorTh.className;
        th.setAttribute('data-qsb-export', '');

        // 表头文字本身就是入口：点它 = 导出本连接器所有启用表（每表一个 sheet）
        const link = document.createElement('span');
        link.className = 'qsb-export-all';
        link.textContent = EXPORT_COL_LABEL;
        link.title = '导出本连接器所有「启用」表的 ETL 配置（每张表一个 Sheet）';
        th.appendChild(link);

        anchorTh.insertAdjacentElement('afterend', th);
      }

      for (const row of table.querySelectorAll('tbody tr.ant-table-row')) {
        if (row.querySelector('td[data-qsb-export]')) continue;
        const cells = row.querySelectorAll('td');
        const anchorTd = cells[enIdx];
        if (!anchorTd) continue;

        const owner = findOwnerRow(row);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ant-btn ant-btn-link qsb-export-btn';
        btn.textContent = EXPORT_COL_LABEL;
        btn.dataset.qsbEn = (anchorTd.textContent || '').trim();
        btn.dataset.qsbCn = cnIdx >= 0 && cells[cnIdx] ? (cells[cnIdx].textContent || '').trim() : '';
        btn.dataset.qsbConnector = owner.name;
        btn.dataset.qsbConnectorId = owner.id;

        const td = document.createElement('td');
        td.className = anchorTd.className;
        td.setAttribute('data-qsb-export', '');
        td.appendChild(btn);
        anchorTd.insertAdjacentElement('afterend', td);
      }
    }
  }

  function setExportBtn(btn, text, busy, restoreMs) {
    btn.textContent = text;
    btn.disabled = !!busy;
    btn.dataset.qsbBusy = busy ? '1' : '';
    if (restoreMs) {
      setTimeout(() => {
        if (!btn.isConnected) return;
        btn.textContent = EXPORT_COL_LABEL;
        btn.disabled = false;
        btn.dataset.qsbBusy = '';
      }, restoreMs);
    }
  }

  function getTableDefs(connectorId) {
    if (!connectorId) return Promise.resolve([]);
    if (!tableDefCache.has(connectorId)) {
      const pending = apiPost('/conn/mapper/get', { connectorId })
        .then(res => {
          if (!res || String(res.code) !== '10000' || !Array.isArray(res.bizData)) {
            tableDefCache.delete(connectorId);
            return [];
          }
          return res.bizData;
        })
        .catch(err => { tableDefCache.delete(connectorId); throw err; });
      tableDefCache.set(connectorId, pending);
    }
    return tableDefCache.get(connectorId);
  }

  function pickTable(tables, tableNameEn, tableNameCn) {
    return tables.find(t => t.tableNameEn === tableNameEn)
      || tables.find(t => t.tableNameCn === tableNameCn)
      || null;
  }

  /**
   * 取一个连接器的全部表定义：先用行上的 data-row-key 当 connectorId 直接问；
   * 取不到就用连接器全名在 connector/page 里精确匹配换 id 再问一次。
   * 行 key 是否等于 conn/mapper/get 的 connectorId 没有文档背书，所以必须有第二条路。
   */
  async function getConnectorTables(connectorName, hintId) {
    if (hintId) {
      const tables = await getTableDefs(hintId);
      if (tables.length) return tables;
    }
    if (!connectorName) return [];

    const res = await apiPost('/connector/page', {
      pageSize: 20, pageNo: 1, connectorName,
      publishStatus: '', bizParamType: '', tagIds: [], industryProducts: '1'
    });
    const records = (res && res.bizData && res.bizData.records) || [];
    for (const rec of records) {
      if (!rec || rec.connectorName !== connectorName || !rec.id) continue;
      const tables = await getTableDefs(String(rec.id));
      if (tables.length) return tables;
    }
    return [];
  }

  async function resolveTableDef(connectorName, tableNameEn, tableNameCn, hintId) {
    return pickTable(await getConnectorTables(connectorName, hintId), tableNameEn, tableNameCn);
  }

  async function exportTable(btn) {
    const tableNameEn = btn.dataset.qsbEn || '';
    const tableNameCn = btn.dataset.qsbCn || '';
    const connectorName = btn.dataset.qsbConnector || '';
    const connectorId = btn.dataset.qsbConnectorId || '';

    setExportBtn(btn, '导出中…', true);
    try {
      const table = await resolveTableDef(connectorName, tableNameEn, tableNameCn, connectorId);
      if (!table) {
        console.warn(LOG_TAG, '未取到表定义', { connectorName, tableNameEn, connectorId });
        setExportBtn(btn, '未取到字段', true, 2500);
        return;
      }
      const fields = Array.isArray(table.fields) ? table.fields : [];
      if (!fields.length) {
        setExportBtn(btn, '无字段', true, 2500);
        return;
      }

      const cn = table.tableNameCn || tableNameCn;
      const en = table.tableNameEn || tableNameEn;
      const bytes = buildWorkbook([{
        name: toSheetName(cn || en),
        block: {
          connectorName: connectorName || cn,
          tableNameCn: cn,
          tableNameEn: en,
          rows: fields.map(f => [f.fieldName, f.fieldComment, f.fieldAttr, f.fieldLength])
        }
      }]);

      downloadXlsx(bytes, `${toFileNamePart(cn || en)}_${toFileNamePart(en)}.xlsx`);
      setExportBtn(btn, '已导出', true, 1500);
    } catch (err) {
      console.warn(LOG_TAG, '导出失败:', err);
      setExportBtn(btn, '导出失败', true, 2500);
    }
  }

  // ───────────────────────────────────────────────────────────────
  // 「复制启用表名」：嵌套表表头 表中文名称 / 表英文名称 各塞一个按钮。
  // 纯 DOM 读取，不请求接口。启用状态读 ant-switch 的 aria-checked（实测形态），
  // 换 checkbox / 文字也能兜住；三级全落空时不静默猜，照抄全部并在反馈里标出。
  // ───────────────────────────────────────────────────────────────
  const COPYNAME_LABEL = '复制';
  const COPYNAME_COLS = [
    { kind: 'cn', label: '表中文名称' },
    { kind: 'en', label: '表英文名称' }
  ];
  const ENABLED_COL_LABEL = '是否启用';

  /** 启用状态三态：true=启用 / false=停用 / null=认不出 */
  function readEnabledState(cell) {
    if (!cell) return null;
    const sw = cell.querySelector('[role="switch"]') || cell.querySelector('.ant-switch');
    if (sw) {
      const aria = sw.getAttribute('aria-checked');
      if (aria === 'true') return true;
      if (aria === 'false') return false;
      if (sw.classList && sw.classList.contains('ant-switch-checked')) return true;
      if (sw.classList && sw.classList.contains('ant-switch')) return false;
    }
    const box = cell.querySelector('input[type="checkbox"]');
    if (box) return !!box.checked;
    const text = (cell.textContent || '').replace(/\s+/g, '');
    if (!text) return null;
    if (/未启用|不启用|停用|禁用|关闭/.test(text)) return false;
    if (/启用|开启|正常|^是$/.test(text)) return true;
    return null;
  }

  /** 一张嵌套表 → 某列在「启用」行上的表名（表格行序，未去重） */
  function collectTableNames(table, kind) {
    const colIdx = headerIndex(table, kind === 'en' ? '表英文名称' : '表中文名称');
    if (colIdx < 0) return { names: [], unrecognized: false };
    const stateIdx = headerIndex(table, ENABLED_COL_LABEL);
    const names = [];
    let unrecognized = stateIdx < 0;      // 连「是否启用」列都找不到，口径已不可信
    for (const row of table.querySelectorAll('tbody tr.ant-table-row')) {
      const cells = row.querySelectorAll('td');
      const cell = cells[colIdx];
      if (!cell) continue;
      const name = (cell.textContent || '').replace(/\s+/g, ' ').trim();
      if (!name) continue;
      if (stateIdx >= 0) {
        const state = readEnabledState(cells[stateIdx]);
        if (state === false) continue;
        if (state === null) unrecognized = true;
      }
      names.push(name);
    }
    return { names, unrecognized };
  }

  /** onlyTable 给了就只扫这一张（Alt+点击），否则扫全页所有已展开的嵌套表 */
  function collectEnabledNames(kind, onlyTable) {
    const tables = onlyTable
      ? [onlyTable]
      : Array.from(document.querySelectorAll('.ant-table-expanded-row table'));
    const names = [];
    const seen = new Set();
    let unrecognized = false;
    for (const table of tables) {
      const one = collectTableNames(table, kind);
      if (one.unrecognized) unrecognized = true;
      for (const name of one.names) {
        if (seen.has(name)) continue;   // 跨连接器重名表：纯名单里重复没有意义
        seen.add(name);
        names.push(name);
      }
    }
    return { names, unrecognized, tableCount: tables.length };
  }

  /** 写剪贴板三级降级：Clipboard API → execCommand → 可手动复制的面板 */
  async function copyText(text) {
    try {
      if (window.isSecureContext && navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) { /* 权限被拒 → 降级 */ }

    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:-1000px;left:-1000px;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      if (ta.setSelectionRange) ta.setSelectionRange(0, ta.value.length);
      const ok = document.execCommand('copy');
      ta.remove();
      if (ok) return true;
    } catch (_) { /* 再降级 */ }

    showCopyPanel(text);
    return false;
  }

  function showCopyPanel(text) {
    document.querySelectorAll('.qsb-copy-panel').forEach(el => el.remove());
    const box = document.createElement('div');
    box.className = 'qsb-copy-panel';
    box.innerHTML = '<div class="qsb-copy-panel-title">剪贴板不可用，请手动复制（Ctrl+C）</div>'
      + '<textarea readonly></textarea>'
      + '<div class="qsb-copy-panel-foot">'
      + '<span class="qsb-copy-panel-count"></span>'
      + '<button type="button" class="ant-btn ant-btn-primary ant-btn-sm qsb-copy-panel-close">关闭</button>'
      + '</div>';

    const ta = box.querySelector('textarea');
    ta.value = text;
    box.querySelector('.qsb-copy-panel-count').textContent =
      `${text.split('\n').filter(Boolean).length} 条`;
    box.querySelector('.qsb-copy-panel-close').addEventListener('click', () => box.remove());

    document.body.appendChild(box);
    ta.focus();
    ta.select();
  }

  function flashCopyBtn(btn, text, ms) {
    clearTimeout(btn._qsbCopyTimer);
    btn.textContent = text;
    btn.classList.add('copied');
    btn._qsbCopyTimer = setTimeout(() => {
      if (btn.isConnected === false) return;
      btn.textContent = COPYNAME_LABEL;
      btn.classList.remove('copied');
    }, ms || 1600);
  }

  async function handleCopyNameClick(btn, onlyTable) {
    const kind = btn.dataset.qsbCopy === 'en' ? 'en' : 'cn';
    const { names, unrecognized, tableCount } = collectEnabledNames(kind, onlyTable);
    if (!names.length) {
      flashCopyBtn(btn, '无启用表');
      return;
    }
    console.log(LOG_TAG, `复制启用表${kind === 'en' ? '英文' : '中文'}名 ${names.length} 条`
      + `（扫描 ${tableCount} 张表${unrecognized ? '，含启用状态未识别的行' : ''}）`, names);

    const ok = await copyText(names.join('\n'));
    flashCopyBtn(btn, ok ? `已复制 ${names.length} 条` : `请手动复制 ${names.length} 条`, 2200);
  }

  function injectCopyNameButtons() {
    for (const table of document.querySelectorAll('.ant-table-expanded-row table')) {
      const ths = table.querySelectorAll('thead th');
      for (const { kind, label } of COPYNAME_COLS) {
        const idx = headerIndex(table, label);
        if (idx < 0) continue;
        const th = ths[idx];
        if (!th || th.querySelector('button[data-qsb-copy]')) continue;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'qsb-copy-btn qsb-copy-btn--th';
        btn.dataset.qsbCopy = kind;
        btn.textContent = COPYNAME_LABEL;
        btn.title = `复制全页所有「启用」表的${label}；Alt+点击只复制本表`;
        th.appendChild(btn);
      }
    }
  }

  /** 一张嵌套表 → 启用行的 { cn, en }（列按表头文字定位） */
  function enabledTableRows(table) {
    const cnIdx = headerIndex(table, '表中文名称');
    const enIdx = headerIndex(table, '表英文名称');
    const stateIdx = headerIndex(table, ENABLED_COL_LABEL);
    const rows = [];
    for (const row of table.querySelectorAll('tbody tr.ant-table-row')) {
      const cells = row.querySelectorAll('td');
      if (stateIdx >= 0 && readEnabledState(cells[stateIdx]) === false) continue;
      const cn = cnIdx >= 0 && cells[cnIdx] ? (cells[cnIdx].textContent || '').trim() : '';
      const en = enIdx >= 0 && cells[enIdx] ? (cells[enIdx].textContent || '').trim() : '';
      if (!cn && !en) continue;
      rows.push({ cn, en });
    }
    return rows;
  }

  function flashExportAll(link, text, busy, restoreMs) {
    clearTimeout(link._qsbExportTimer);
    link.textContent = text;
    link.dataset.qsbBusy = busy ? '1' : '';
    if (restoreMs) {
      link._qsbExportTimer = setTimeout(() => {
        if (link.isConnected === false) return;
        link.textContent = EXPORT_COL_LABEL;
        link.dataset.qsbBusy = '';
      }, restoreMs);
    }
  }

  /**
   * 表头「导出Excel」：一个连接器的启用表 → 一个 xlsx，每张表一个 sheet。
   * 表定义一次拿全（getConnectorTables 只发一次 conn/mapper/get），再按表名挑选，
   * 所以 13 张表也只打 1 个请求。
   */
  async function exportEnabledTables(link) {
    const table = link.closest('table');
    const owner = table ? findOwnerRow(table) : { id: '', name: '' };
    const rows = table ? enabledTableRows(table) : [];
    if (!rows.length) {
      flashExportAll(link, '无启用表', false, 2000);
      return;
    }

    flashExportAll(link, '导出中…', true);
    try {
      const tables = await getConnectorTables(owner.name, owner.id);
      const sheets = [];
      const usedNames = new Set();
      const missing = [];
      for (const row of rows) {
        const def = pickTable(tables, row.en, row.cn);
        const fields = def && Array.isArray(def.fields) ? def.fields : [];
        if (!fields.length) { missing.push(row.cn || row.en); continue; }
        sheets.push({
          name: uniqueSheetName(def.tableNameCn || row.cn || def.tableNameEn, usedNames),
          block: {
            connectorName: owner.name || '',
            tableNameCn: def.tableNameCn || row.cn,
            tableNameEn: def.tableNameEn || row.en,
            rows: fields.map(f => [f.fieldName, f.fieldComment, f.fieldAttr, f.fieldLength])
          }
        });
      }

      if (missing.length) console.warn(LOG_TAG, '批量导出：以下启用表未取到字段，已跳过', missing);
      if (!sheets.length) {
        console.warn(LOG_TAG, '批量导出：启用表全部取不到字段定义', { connector: owner.name, rows });
        flashExportAll(link, '未取到字段', false, 2500);
        return;
      }

      downloadXlsx(buildWorkbook(sheets), `${toFileNamePart(owner.name || 'ETL配置')}.xlsx`);
      flashExportAll(link,
        missing.length ? `已导出 ${sheets.length} 表（跳过 ${missing.length}）` : `已导出 ${sheets.length} 表`,
        false, 2500);
    } catch (err) {
      console.warn(LOG_TAG, '批量导出失败:', err);
      flashExportAll(link, '导出失败', false, 2500);
    }
  }

  function onDataCenterClick(e) {
    const target = e.target;
    const copyBtn = target.closest && target.closest('button[data-qsb-copy]');
    if (copyBtn) {
      e.preventDefault();
      e.stopPropagation();        // 别让 antd 的头/行点击逻辑跟着响应
      handleCopyNameClick(copyBtn, e.altKey ? copyBtn.closest('table') : null);
      return;
    }

    const exportAll = target.closest && target.closest('.qsb-export-all');
    if (exportAll) {
      e.preventDefault();
      e.stopPropagation();
      if (exportAll.dataset.qsbBusy === '1') return;
      exportEnabledTables(exportAll);
      return;
    }

    const btn = target.closest && target.closest('.qsb-export-btn');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();          // 别让 antd 的行点击/展开逻辑跟着响应
    if (btn.dataset.qsbBusy === '1') return;
    exportTable(btn);
  }

  registerPage({
    name: 'dataCenter',
    route: DATA_CENTER_ROUTE,
    isUiPresent: state => Boolean(state?.exportReady),
    setup(state) {
      // enterPage 在同一路由内会被重复调用，这里必须幂等
      if (!state.exportReady) {
        state.exportReady = true;
        document.addEventListener('click', onDataCenterClick, true);
        if (!exportObserver) {
          exportObserver = new MutationObserver(() => {
            clearTimeout(exportInjectTimer);
            exportInjectTimer = setTimeout(() => {
              injectExportColumns();
              injectCopyNameButtons();
            }, 300);
          });
          exportObserver.observe(document.body, { childList: true, subtree: true });
        }
        console.log(LOG_TAG, '数据中心：导出列 + 启用表名复制已接管');
      }
      injectExportColumns();
      injectCopyNameButtons();
    },
    teardown(state) {
      state.exportReady = false;
      document.removeEventListener('click', onDataCenterClick, true);
      clearTimeout(exportInjectTimer);
      if (exportObserver) { exportObserver.disconnect(); exportObserver = null; }
      tableDefCache.clear();
      document.querySelectorAll('[data-qsb-export], button[data-qsb-copy], .qsb-copy-panel')
        .forEach(el => el.remove());
    }
  });

  // ═══════════════════════════════════════════════════════════════
  // 功能 5：店铺账号管理页（复用原生搜索框按店铺ID/企业ID检索 + 表格列外显）
  // ═══════════════════════════════════════════════════════════════
  const STORE_FILTER_KEYS = [
    'channel', 'platform', 'groupId', 'siteId', 'browserId',
    'storeName', 'username', 'verificationPhone'
  ];
  const STORE_EXTRA_COLS = [
    { key: 'bizStoreId', label: '店铺ID', width: 110 },
    { key: 'enterpriseId', label: '企业ID', width: 110 }
  ];
  const STORE_CUSTOM_OPTIONS = [
    { key: 'storeOrEnterpriseId', value: '店铺/企业ID', field: 'all' },
    { key: 'bizStoreId', value: '店铺ID', field: 'bizStoreId' },
    { key: 'enterpriseId', value: '企业ID', field: 'enterpriseId' }
  ];
  const STORE_CUSTOM_KEY_TO_FIELD = {
    storeOrEnterpriseId: 'all',
    bizStoreId: 'bizStoreId',
    enterpriseId: 'enterpriseId'
  };
  const STORE_CUSTOM_LABEL_TO_KEY = {
    '店铺/企业ID': 'storeOrEnterpriseId',
    '店铺ID': 'bizStoreId',
    '企业ID': 'enterpriseId'
  };

  const STORE_PLAN_PAGE_SIZE = 100;
  const STORE_PLAN_CACHE_TTL_MS = 5 * 60 * 1000;
  const STORE_PLAN_CONCURRENCY = 2;
  const STORE_JOB_TYPE_LABELS = { 1: '日常', 2: '回溯', 3: '实时' };

  const storeAccountById = new Map();
  const storePlanCache = new Map(); // cacheKey -> { status, promise, signal, fetchedAt, plans, errorMsg }
  let storePlanAbort = null;
  let storePlanQueueRunId = 0;
  let storePlanActiveQueueKey = '';
  let storePlanLastReqAt = 0;
  let storePlanPaceChain = Promise.resolve();
  let storePlanPopoverEl = null;
  let storePlanPopoverTrigger = null;
  let storePlanPopoverStoreId = '';
  let storePlanPopoverTab = 'routine';
  let storeCountBadge = null;
  let storeSearchField = null;
  let activeStoreCustomTokens = [];
  let storeSearchInputTimer = null;
  let storeMapHookTimer = null;
  let storeAllCache = { key: '', promise: null, records: null, total: 0 };
  let storeSearchAbort = null;
  let storeSearchRunId = 0;
  let internalStoreFetchCount = 0;
  let lastStoreReqQuery = null;
  let lastNativeStoreBizData = null;
  let injectedStoreBizData = null;
  let storeFilterPageNo = 1;
  let storeFilterPageSize = 20;
  let storeObserver = null;
  let storeSyncTimer = null;
  let storeGuardTimer = null;
  let storeClickBound = false;
  let storeFormBound = false;
  let storeResizeBound = false;
  let storeKeyBound = false;
  let capturedStoreOptionsArray = null;
  let origArrayMap = null;
  let hookedArrayMap = null;

  function isAccountStoreActive() {
    return activePage?.def?.name === 'accountStore' && ACCOUNT_STORE_ROUTE.test(location.pathname);
  }

  function clearStoreAllCache() {
    if (storeSearchAbort) {
      storeSearchAbort.abort();
      storeSearchAbort = null;
    }
    storeAllCache = { key: '', promise: null, records: null, total: 0 };
  }

  function getStoreIndustryProduct() {
    try {
      const val = new URLSearchParams(location.search || '').get('industryProducts');
      if (val && String(val).trim()) return String(val).trim();
    } catch (_) { }
    if (lastStoreReqQuery?.accountType != null && lastStoreReqQuery.accountType !== '') {
      return String(lastStoreReqQuery.accountType);
    }
    return '1';
  }

  function makeStorePlanCacheKey(storeId) {
    const tenantId = (typeof getPortalTenantId === 'function' ? getPortalTenantId() : '') || 'default';
    return `${tenantId}|${getStoreIndustryProduct()}|${String(storeId)}`;
  }

  function clearStorePlanQueue() {
    storePlanQueueRunId++;
    storePlanActiveQueueKey = '';
    if (storePlanAbort) {
      storePlanAbort.abort();
      storePlanAbort = null;
    }
    for (const [k, entry] of storePlanCache.entries()) {
      if (entry?.status === 'loading' && entry.signal?.aborted) {
        storePlanCache.delete(k);
      }
    }
  }

  function clearStorePlanState() {
    clearStorePlanQueue();
    storePlanCache.clear();
    storePlanLastReqAt = 0;
    storePlanPaceChain = Promise.resolve();
  }

  function waitStorePlanPace(signal) {
    const next = storePlanPaceChain.then(async () => {
      if (signal?.aborted) return;
      if (storePlanLastReqAt > 0) {
        const elapsed = Date.now() - storePlanLastReqAt;
        if (elapsed < REQUEST_INTERVAL_MS) {
          const waitMs = elapsed < 20 ? REQUEST_INTERVAL_MS : (REQUEST_INTERVAL_MS - elapsed + 5);
          await sleep(waitMs);
        }
      }
      if (!signal?.aborted) storePlanLastReqAt = Date.now();
    });
    storePlanPaceChain = next.catch(() => { });
    return next;
  }

  function normalizeStorePlanRecord(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const jobTypeNum = raw.jobType != null ? Number(raw.jobType) : 1;
    return {
      id: raw.id != null ? String(raw.id) : '',
      jobUuid: raw.jobUuid ? String(raw.jobUuid) : '',
      jobName: String(raw.jobName || ''),
      jobType: Number.isFinite(jobTypeNum) ? jobTypeNum : 1,
      planStatus: raw.planStatus === true,
      botName: String(raw.botName || ''),
      platform: String(raw.platform || ''),
      channel: String(raw.channel || ''),
      cronExpression: String(raw.cronExpression || ''),
      jobDescription: String(raw.jobDescription || ''),
      nextExecuteTime: String(raw.nextExecuteTime || ''),
      creatorRealName: String(raw.creatorRealName || ''),
      storeName: String(raw.storeName || ''),
    };
  }

  function summarizeStorePlans(plans) {
    const list = Array.isArray(plans) ? plans : [];
    const routine = [];
    const backfill = [];
    let routineActive = 0;
    let routinePaused = 0;
    for (const p of list) {
      if (p.jobType === 2) {
        backfill.push(p);
      } else {
        routine.push(p);
        if (p.planStatus) routineActive++;
        else routinePaused++;
      }
    }
    return {
      total: list.length,
      routine,
      backfill,
      routineTotal: routine.length,
      routineActive,
      routinePaused,
      backfillTotal: backfill.length,
    };
  }

  /** 按精确 storeId 查询关联计划列表（全量类型：日常/实时/回溯），遵循 >=200ms 发起间隔 */
  function fetchStorePlansById(storeId, { force = false, signal } = {}) {
    const idStr = String(storeId || '').trim();
    if (!idStr) return Promise.resolve([]);
    const cacheKey = makeStorePlanCacheKey(idStr);
    const cached = storePlanCache.get(cacheKey);
    if (!force && cached) {
      if (cached.status === 'loading' && cached.promise) return cached.promise;
      if (cached.status === 'ready' && (Date.now() - cached.fetchedAt) < STORE_PLAN_CACHE_TTL_MS) {
        return Promise.resolve(cached.plans);
      }
    }

    const industryProduct = getStoreIndustryProduct();
    const promise = (async () => {
      const plans = [];
      const seen = new Set();
      let pageNo = 1;
      let totalPages = 1;

      while (pageNo <= totalPages) {
        if (signal?.aborted) {
          const abortErr = new Error('Aborted');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        await waitStorePlanPace(signal);
        if (signal?.aborted) {
          const abortErr = new Error('Aborted');
          abortErr.name = 'AbortError';
          throw abortErr;
        }

        const res = await portalPost('/schedule/page', {
          pageNo,
          pageSize: STORE_PLAN_PAGE_SIZE,
          industryProducts: [industryProduct],
          storeId: idStr,
        }, { signal, withMenuCode: true });

        if (!res || String(res.code) !== '10000') {
          throw new Error((res && (res.msg || res.message)) || 'schedule/page 请求失败');
        }
        const biz = res.bizData || {};
        const records = Array.isArray(biz.records) ? biz.records : (Array.isArray(biz.list) ? biz.list : []);
        for (const item of records) {
          const norm = normalizeStorePlanRecord(item);
          if (!norm) continue;
          const dedupKey = norm.id || norm.jobUuid || `${norm.jobType}:${norm.jobName}`;
          if (seen.has(dedupKey)) continue;
          seen.add(dedupKey);
          plans.push(norm);
        }

        const pagesNum = parseInt(biz.pages, 10);
        const totalNum = parseInt(biz.total ?? biz.totalCount, 10);
        if (Number.isFinite(pagesNum) && pagesNum >= 1) {
          totalPages = pagesNum;
        } else if (Number.isFinite(totalNum) && totalNum >= 0) {
          totalPages = Math.max(1, Math.ceil(totalNum / STORE_PLAN_PAGE_SIZE));
        }
        if (!records.length) break;
        pageNo++;
      }

      storePlanCache.set(cacheKey, {
        status: 'ready',
        promise: null,
        fetchedAt: Date.now(),
        plans,
        errorMsg: '',
      });
      return plans;
    })().catch(err => {
      if (err?.name === 'AbortError') {
        if (storePlanCache.get(cacheKey)?.promise === promise) {
          storePlanCache.delete(cacheKey);
        }
        throw err;
      }
      storePlanCache.set(cacheKey, {
        status: 'error',
        promise: null,
        fetchedAt: Date.now(),
        plans: [],
        errorMsg: err?.message || String(err || '查询失败'),
      });
      throw err;
    });

    storePlanCache.set(cacheKey, {
      status: 'loading',
      promise,
      signal: signal || null,
      fetchedAt: cached?.fetchedAt || 0,
      plans: cached?.plans || [],
      errorMsg: '',
    });
    return promise;
  }

  function uninstallStoreOptionsMapHook() {
    clearTimeout(storeMapHookTimer);
    storeMapHookTimer = null;
    if (origArrayMap && Array.prototype.map === hookedArrayMap) {
      Array.prototype.map = origArrayMap;
    }
    hookedArrayMap = null;
    origArrayMap = null;
  }

  function appendCustomStoreOptions(arr) {
    if (!Array.isArray(arr)) return false;
    capturedStoreOptionsArray = arr;
    let changed = false;
    for (const opt of STORE_CUSTOM_OPTIONS) {
      if (!arr.some(item => item && item.key === opt.key)) {
        arr.push({ key: opt.key, value: opt.value, __qsb: true });
        changed = true;
      }
    }
    return changed;
  }

  function installStoreOptionsMapHook() {
    if (capturedStoreOptionsArray) {
      appendCustomStoreOptions(capturedStoreOptionsArray);
      return;
    }
    if (hookedArrayMap) return;
    origArrayMap = Array.prototype.map;
    hookedArrayMap = function qsbStoreOptionsMapHook(...args) {
      const baseMap = origArrayMap;
      try {
        if (
          Array.isArray(this)
          && this.length >= 3
          && this[0]?.key === 'storeName'
          && this[1]?.key === 'username'
          && this[2]?.key === 'verificationPhone'
        ) {
          appendCustomStoreOptions(this);
          uninstallStoreOptionsMapHook();
        }
      } catch (_) { }
      return (baseMap || Array.prototype.map).apply(this, args);
    };
    Array.prototype.map = hookedArrayMap;
    clearTimeout(storeMapHookTimer);
    storeMapHookTimer = setTimeout(() => {
      uninstallStoreOptionsMapHook();
    }, 2000);
  }

  function parseStoreRequestBody(body) {
    if (!body) return {};
    if (typeof body === 'string') {
      try { return JSON.parse(body); } catch (_) { return {}; }
    }
    if (typeof body === 'object' && !(typeof FormData !== 'undefined' && body instanceof FormData)) {
      return body;
    }
    return {};
  }

  /** 构造当前原生查询过滤基线（剥离分页字段，用于按条件全量检索与缓存） */
  function extractStoreBaseQuery(parsed) {
    const query = {};
    if (parsed && parsed.accountType != null && parsed.accountType !== '') {
      query.accountType = parsed.accountType;
    } else {
      const sp = new URLSearchParams(location.search || '');
      const industryProducts = sp.get('industryProducts');
      query.accountType = industryProducts ? Number(industryProducts) : 1;
    }
    for (const key of STORE_FILTER_KEYS) {
      const val = parsed?.[key];
      if (val != null && String(val).trim() !== '') {
        query[key] = val;
      }
    }
    return query;
  }

  function makeStoreBaseQueryKey(query) {
    const keys = Object.keys(query).sort();
    return JSON.stringify(keys.map(k => [k, query[k]]));
  }

  function getActiveStoreBaseQuery() {
    return lastStoreReqQuery || extractStoreBaseQuery(null);
  }

  function parseStoreSearchTokens(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return [];
    return Array.from(new Set(trimmed.split(/[\s,，;；]+/).map(s => s.trim()).filter(Boolean)));
  }

  function findNativeStoreSearchNodes() {
    const forms = document.querySelectorAll('form.ant-form, form');
    for (const form of forms) {
      const compactGroup = form.querySelector('.ant-input-group-compact');
      if (compactGroup) {
        const antdSelect = compactGroup.querySelector('.ant-select');
        const nativeSelect = compactGroup.querySelector('select');
        const input = compactGroup.querySelector('input.ant-input')
          || compactGroup.querySelector('input[type="text"]')
          || Array.from(compactGroup.querySelectorAll('input')).find(i => i.type !== 'search');
        if ((antdSelect || nativeSelect) && input) {
          return { form, compactGroup, antdSelect, nativeSelect, input };
        }
      }
      const nativeSelect = form.querySelector('select');
      const input = form.querySelector('input');
      if (nativeSelect && input) {
        const compactLike = nativeSelect.parentElement || form;
        return { form, compactGroup: compactLike, antdSelect: null, nativeSelect, input };
      }
    }
    return null;
  }

  function getNativeStoreSearchState() {
    const nodes = findNativeStoreSearchNodes();
    if (!nodes) return { key: '', customField: null, rawValue: '', nodes: null };

    let key = '';
    if (nodes.antdSelect) {
      const fKey = Object.keys(nodes.antdSelect).find(k =>
        k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
      let cur = fKey ? nodes.antdSelect[fKey] : null;
      for (let i = 0; i < 16 && cur; i++, cur = cur.return) {
        const val = cur.memoizedProps?.value;
        if (typeof val === 'string' && val) {
          key = val;
          break;
        }
      }
      if (!key) {
        const label = nodes.antdSelect.querySelector('.ant-select-selection-item')?.textContent?.trim();
        if (label && STORE_CUSTOM_LABEL_TO_KEY[label]) key = STORE_CUSTOM_LABEL_TO_KEY[label];
      }
    }
    if (!key && nodes.nativeSelect) {
      key = String(nodes.nativeSelect.value || '');
    }

    const customField = STORE_CUSTOM_KEY_TO_FIELD[key] || null;
    const rawValue = String(nodes.input?.value || '');
    return { key, customField, rawValue, nodes };
  }

  function hasCustomAntdOptions(antdSelect) {
    if (!antdSelect) return false;
    const fKey = Object.keys(antdSelect).find(k =>
      k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
    let cur = fKey ? antdSelect[fKey] : null;
    for (let i = 0; i < 16 && cur; i++, cur = cur.return) {
      const ch = cur.memoizedProps?.children;
      if (Array.isArray(ch) && ch.some(c => c?.props?.optionData?.key === 'bizStoreId' || c?.props?.value === 'bizStoreId')) {
        return true;
      }
    }
    return false;
  }

  function cacheStoreRecords(records) {
    if (!Array.isArray(records)) return;
    for (const rec of records) {
      if (rec && rec.id != null) {
        const idStr = String(rec.id).trim();
        if (idStr) storeAccountById.set(idStr, rec);
      }
    }
  }

  /** 按当前 token 列表匹配店铺ID或企业ID；命中时返回匹配的原关键词以供高亮 */
  function matchStoreValueToken(val, tokenPairs) {
    if (val == null) return null;
    const text = String(val).trim();
    if (!text) return null;
    const lower = text.toLowerCase();
    for (const tok of tokenPairs) {
      if (lower.includes(tok.lower)) return tok.raw;
    }
    return null;
  }

  function matchStoreRecord(record, field, tokens) {
    if (!record || !tokens.length) return false;
    const tokenPairs = tokens.map(raw => ({ raw, lower: raw.toLowerCase() }));
    if (field === 'bizStoreId') return Boolean(matchStoreValueToken(record.bizStoreId, tokenPairs));
    if (field === 'enterpriseId') return Boolean(matchStoreValueToken(record.enterpriseId, tokenPairs));
    return Boolean(
      matchStoreValueToken(record.bizStoreId, tokenPairs)
      || matchStoreValueToken(record.enterpriseId, tokenPairs)
    );
  }

  /** 从 React Fiber 定位 SzTable 及其父组件持有的 tableData state dispatcher */
  function findStoreTableStateControl({ allowEmptyRecords = false } = {}) {
    const wrappers = Array.from(document.querySelectorAll('.ant-table-wrapper'));
    const wrapper = wrappers.find(w => !w.closest('.ant-modal') && !w.closest('.ant-drawer')) || getMainTable();
    if (!wrapper) return null;

    const fKey = Object.keys(wrapper).find(k =>
      k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
    if (!fKey) return null;

    let szFiber = null;
    let cur = wrapper[fKey];
    for (let i = 0; i < 25 && cur; i++, cur = cur.return) {
      const mp = cur.memoizedProps;
      if (mp && mp.tableData && typeof mp.onPageChange === 'function') {
        szFiber = cur;
        break;
      }
    }
    if (!szFiber) return null;

    const tableDataRef = szFiber.memoizedProps.tableData;
    let owner = szFiber.return;
    for (let i = 0; i < 15 && owner; i++, owner = owner.return) {
      let hook = owner.memoizedState;
      for (let idx = 0; hook && idx < 60; idx++, hook = hook.next) {
        if (hook.memoizedState === tableDataRef && typeof hook.queue?.dispatch === 'function') {
          if (
            allowEmptyRecords
            || Array.isArray(tableDataRef.records)
            || tableDataRef === injectedStoreBizData
            || tableDataRef === lastNativeStoreBizData
          ) {
            return { dispatch: hook.queue.dispatch, tableData: tableDataRef };
          }
        }
      }
    }
    return null;
  }

  function extractStoreRecordFromRow(row) {
    if (!row) return null;
    try {
      const fKey = Object.keys(row).find(k =>
        k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
      if (fKey) {
        let fiber = row[fKey];
        for (let depth = 0; fiber && depth < 20; depth++) {
          const props = fiber.memoizedProps || fiber.pendingProps;
          if (props?.record && typeof props.record === 'object') {
            if (props.record.id != null) {
              storeAccountById.set(String(props.record.id).trim(), props.record);
            }
            return props.record;
          }
          fiber = fiber.return;
        }
      }
    } catch (_) { }
    return null;
  }

  function isStoreColNode(el) {
    return Boolean(el && el.hasAttribute?.('data-qsb-store-col'));
  }

  /** 将节点对（店铺ID / 企业ID）确保挂载于容器指定列位置 */
  function ensureStoreColsAt(container, insertIdx, createPair) {
    if (!container) return { nodes: [], changed: false };
    const ch = container.children || [];
    const c0 = ch[insertIdx];
    const c1 = ch[insertIdx + 1];
    if (c0?.getAttribute?.('data-qsb-store-col') === STORE_EXTRA_COLS[0].key
      && c1?.getAttribute?.('data-qsb-store-col') === STORE_EXTRA_COLS[1].key) {
      return { nodes: [c0, c1], changed: false };
    }
    Array.from(ch).filter(isStoreColNode).forEach(el => el.remove());
    const pair = createPair();
    const ref = container.children?.[insertIdx] || null;
    for (const node of pair) {
      if (container.insertBefore) container.insertBefore(node, ref);
      else container.appendChild(node);
    }
    return { nodes: pair, changed: true };
  }

  /** 同步 split-header（table-layout:fixed）与 body（table-layout:auto）的列宽，杜绝表头/表体错位 */
  function syncSplitTableColWidths(mainTable) {
    if (!mainTable) return;
    const headerTable = mainTable.querySelector('.ant-table-header table');
    const bodyTable = mainTable.querySelector('.ant-table-body table');
    if (!headerTable || !bodyTable) return;

    const headerCols = Array.from(headerTable.querySelectorAll('colgroup col'));
    let sourceCells = Array.from(bodyTable.querySelectorAll('.ant-table-measure-row td'));
    if (!sourceCells.length || typeof sourceCells[0].getBoundingClientRect !== 'function') {
      const firstRow = bodyTable.querySelector('.ant-table-tbody tr.ant-table-row');
      sourceCells = firstRow ? Array.from(firstRow.children || []) : [];
    }
    if (!sourceCells.length || headerCols.length < sourceCells.length) return;

    let sumW = 0;
    let measured = 0;
    for (let i = 0; i < sourceCells.length; i++) {
      const cell = sourceCells[i];
      if (typeof cell.getBoundingClientRect !== 'function') continue;
      const w = cell.getBoundingClientRect().width;
      if (!(w > 0)) continue;
      measured++;
      sumW += w;
      const col = headerCols[i];
      if (!col) continue;
      if (!isStoreColNode(col) && col.dataset && !('qsbOrigWidth' in col.dataset)) {
        col.dataset.qsbOrigWidth = col.style.width || '';
      }
      const px = (Math.round(w * 10) / 10) + 'px';
      if (col.style.width !== px) col.style.width = px;
      if (col.style.minWidth !== px) col.style.minWidth = px;
    }

    if (!measured) return;
    const extraCol = headerCols[sourceCells.length];
    const scrollW = extraCol ? (parseFloat(extraCol.style.width) || 0) : 0;
    const parentW = headerTable.parentElement?.clientWidth || 0;
    if (headerTable.dataset && !('qsbOrigWidth' in headerTable.dataset)) {
      headerTable.dataset.qsbOrigWidth = headerTable.style.width || '';
    }
    if (parentW > 0 && sumW + scrollW > parentW + 1) {
      headerTable.style.width = Math.round(sumW + scrollW) + 'px';
    } else if (headerTable.dataset && 'qsbOrigWidth' in headerTable.dataset) {
      headerTable.style.width = headerTable.dataset.qsbOrigWidth;
    }
  }

  function closeStorePlanPopover() {
    if (storePlanPopoverTrigger) {
      storePlanPopoverTrigger.classList?.remove('is-open');
      storePlanPopoverTrigger = null;
    }
    if (storePlanPopoverEl) {
      storePlanPopoverEl.remove();
      storePlanPopoverEl = null;
    }
    storePlanPopoverStoreId = '';
  }

  function getStorePlanPillDescriptor(entry) {
    if (!entry || entry.status === 'loading') {
      return {
        text: '...',
        cls: 'qsb-store-plan-pill qsb-store-plan-pill--loading',
        title: '正在查询关联计划...',
      };
    }
    if (entry.status === 'error') {
      return {
        text: '重试',
        cls: 'qsb-store-plan-pill qsb-store-plan-pill--error',
        title: `关联计划查询失败（${entry.errorMsg || '网络异常'}），点击重试`,
      };
    }
    const s = summarizeStorePlans(entry.plans);
    if (s.routineTotal > 0) {
      let text;
      let modifier = 'active';
      if (s.routineActive > 0 && s.routinePaused > 0) {
        text = `启${s.routineActive} 停${s.routinePaused}`;
      } else if (s.routineActive > 0) {
        text = `${s.routineActive} 计划`;
      } else {
        text = `全停 ${s.routinePaused}`;
        modifier = 'paused';
      }
      const parts = [];
      if (s.routineActive > 0) parts.push(`启用 ${s.routineActive}`);
      if (s.routinePaused > 0) parts.push(`停用 ${s.routinePaused}`);
      const bfNote = s.backfillTotal > 0 ? `；回溯：${s.backfillTotal}` : '';
      return {
        text,
        cls: `qsb-store-plan-pill qsb-store-plan-pill--${modifier}`,
        title: `日常/实时计划：${parts.join('、')}${bfNote}（点击查看明细）`,
      };
    }
    if (s.backfillTotal > 0) {
      return {
        text: `回溯 ${s.backfillTotal}`,
        cls: 'qsb-store-plan-pill qsb-store-plan-pill--backfill',
        title: `无日常/实时计划，关联 ${s.backfillTotal} 个回溯计划（点击查看明细）`,
      };
    }
    return {
      text: '0 计划',
      cls: 'qsb-store-plan-pill qsb-store-plan-pill--zero',
      title: '未关联任何计划（点击查看/刷新）',
    };
  }

  function updateStorePlanPillElement(btn, storeId) {
    if (!btn) return;
    const entry = storePlanCache.get(makeStorePlanCacheKey(storeId));
    const desc = getStorePlanPillDescriptor(entry);
    const isOpen = storePlanPopoverEl && storePlanPopoverStoreId === storeId;
    const nextCls = isOpen ? `${desc.cls} is-open` : desc.cls;
    if (btn.className !== nextCls) btn.className = nextCls;
    if (btn.textContent !== desc.text) btn.textContent = desc.text;
    if (btn.title !== desc.title) btn.title = desc.title;
    btn.setAttribute('data-qsb-store-id', storeId);
  }

  function refreshStorePlanPillsForId(storeId) {
    if (!isAccountStoreActive()) return;
    const mainTable = getMainTable();
    if (!mainTable) return;
    withStoreSelfMutation(() => {
      mainTable.querySelectorAll('.ant-table-tbody tr.ant-table-row').forEach(row => {
        if (row.getAttribute('data-row-key') !== storeId) return;
        const btn = row.querySelector('.qsb-store-plan-pill');
        if (btn) updateStorePlanPillElement(btn, storeId);
      });
    });
    if (storePlanPopoverEl && storePlanPopoverStoreId === storeId) {
      renderStorePlanPopoverContent(storePlanPopoverEl, storeId);
    }
  }

  function mountStorePlanPill(opTd, storeId) {
    if (!opTd || !storeId) return;
    const mountHost = opTd.querySelector?.('.ant-space') || opTd;
    let wrap = opTd.querySelector?.('.qsb-store-plan-wrap') || null;
    if (wrap && wrap.parentElement !== mountHost) {
      wrap.remove();
      wrap = null;
    }
    let btn = wrap?.querySelector?.('.qsb-store-plan-pill') || null;
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = mountHost !== opTd ? 'ant-space-item qsb-store-plan-wrap' : 'qsb-store-plan-wrap';
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'qsb-store-plan-pill qsb-store-plan-pill--loading';
      wrap.appendChild(btn);
      mountHost.appendChild(wrap);
    } else if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      wrap.appendChild(btn);
    }
    updateStorePlanPillElement(btn, storeId);
  }

  function positionStorePlanPopover(pop, triggerEl) {
    if (!pop || !triggerEl || typeof triggerEl.getBoundingClientRect !== 'function') return;
    const rect = triggerEl.getBoundingClientRect();
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const popRect = typeof pop.getBoundingClientRect === 'function'
      ? pop.getBoundingClientRect()
      : { width: 440, height: 360 };
    const popW = Math.min(popRect.width || 440, vw - 24);
    const popH = Math.min(popRect.height || 360, vh - 24);

    let left = (rect.right || 200) - popW;
    if (left < 12) left = 12;
    if (left + popW > vw - 12) left = Math.max(12, vw - popW - 12);

    let top = (rect.bottom || 100) + 6;
    if (top + popH > vh - 12 && (rect.top || 0) - popH - 6 >= 12) {
      top = Math.max(12, (rect.top || 0) - popH - 6);
    } else if (top + popH > vh - 12) {
      top = Math.max(12, vh - popH - 12);
    }
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  function renderStorePlanPopoverContent(pop, storeId) {
    if (!pop) return;
    pop.textContent = '';

    const rec = storeAccountById.get(storeId) || null;
    const storeName = rec?.storeName ? String(rec.storeName) : `店铺 ${storeId}`;
    const platformLabel = [rec?.channel, rec?.platform].filter(Boolean).join(' / ');
    const cacheKey = makeStorePlanCacheKey(storeId);
    const entry = storePlanCache.get(cacheKey);
    const plans = Array.isArray(entry?.plans) ? entry.plans : [];
    const summary = summarizeStorePlans(plans);

    // Header
    const head = document.createElement('div');
    head.className = 'qsb-sp-head';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'qsb-sp-title-wrap';
    const titleEl = document.createElement('div');
    titleEl.className = 'qsb-sp-title';
    titleEl.textContent = storeName;
    titleEl.title = storeName;
    titleWrap.appendChild(titleEl);

    const subEl = document.createElement('div');
    subEl.className = 'qsb-sp-sub';
    const idSpan = document.createElement('span');
    idSpan.textContent = `ID: ${storeId}`;
    subEl.appendChild(idSpan);
    if (platformLabel) {
      const platSpan = document.createElement('span');
      platSpan.textContent = `· ${platformLabel}`;
      subEl.appendChild(platSpan);
    }
    titleWrap.appendChild(subEl);
    head.appendChild(titleWrap);

    const actions = document.createElement('div');
    actions.className = 'qsb-sp-head-actions';
    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'qsb-sp-icon-btn';
    refreshBtn.textContent = entry?.status === 'loading' ? '刷新中' : '刷新';
    refreshBtn.disabled = entry?.status === 'loading';
    refreshBtn.addEventListener('click', ev => {
      ev.stopPropagation();
      refreshSingleStorePlans(storeId);
    });
    actions.appendChild(refreshBtn);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'qsb-sp-close-btn';
    closeBtn.textContent = '×';
    closeBtn.title = '关闭';
    closeBtn.addEventListener('click', ev => {
      ev.stopPropagation();
      closeStorePlanPopover();
    });
    actions.appendChild(closeBtn);
    head.appendChild(actions);
    pop.appendChild(head);

    // Tabs
    const tabs = document.createElement('div');
    tabs.className = 'qsb-sp-tabs';
    const tabDefs = [
      { key: 'routine', label: `日常/实时 (${summary.routineTotal})` },
      { key: 'backfill', label: `回溯 (${summary.backfillTotal})` },
      { key: 'all', label: `全部 (${summary.total})` },
    ];
    for (const def of tabDefs) {
      const tabBtn = document.createElement('button');
      tabBtn.type = 'button';
      tabBtn.className = `qsb-sp-tab${storePlanPopoverTab === def.key ? ' is-active' : ''}`;
      tabBtn.textContent = def.label;
      tabBtn.addEventListener('click', ev => {
        ev.stopPropagation();
        storePlanPopoverTab = def.key;
        renderStorePlanPopoverContent(pop, storeId);
      });
      tabs.appendChild(tabBtn);
    }
    pop.appendChild(tabs);

    // Body list
    const listEl = document.createElement('div');
    listEl.className = 'qsb-sp-list';

    if (!entry || entry.status === 'loading') {
      const empty = document.createElement('div');
      empty.className = 'qsb-sp-empty';
      empty.textContent = '正在加载关联计划...';
      listEl.appendChild(empty);
      pop.appendChild(listEl);
      return;
    }

    if (entry.status === 'error') {
      const empty = document.createElement('div');
      empty.className = 'qsb-sp-empty';
      empty.textContent = `加载失败：${entry.errorMsg || '请点击右上角刷新重试'}`;
      listEl.appendChild(empty);
      pop.appendChild(listEl);
      return;
    }

    let filtered = plans;
    if (storePlanPopoverTab === 'routine') filtered = summary.routine;
    else if (storePlanPopoverTab === 'backfill') filtered = summary.backfill;

    // 启用优先，其次按计划名称排序
    const sorted = filtered.slice().sort((a, b) => {
      if (a.planStatus !== b.planStatus) return a.planStatus ? -1 : 1;
      return a.jobName.localeCompare(b.jobName, 'zh-CN');
    });

    if (!sorted.length) {
      const empty = document.createElement('div');
      empty.className = 'qsb-sp-empty';
      empty.textContent = storePlanPopoverTab === 'routine'
        ? '该店铺暂未绑定日常或实时计划'
        : (storePlanPopoverTab === 'backfill' ? '该店铺暂无关联回溯计划' : '该店铺暂未绑定任何计划');
      listEl.appendChild(empty);
    } else {
      for (const p of sorted) {
        const item = document.createElement('div');
        item.className = 'qsb-sp-item';

        const top = document.createElement('div');
        top.className = 'qsb-sp-item-top';

        const dot = document.createElement('span');
        dot.className = `qsb-sp-dot ${p.planStatus ? 'qsb-sp-dot--on' : 'qsb-sp-dot--off'}`;
        dot.title = p.planStatus ? '已启用' : '已停用';
        top.appendChild(dot);

        const typeTag = document.createElement('span');
        const typeKey = p.jobType === 2 ? 'backfill' : (p.jobType === 3 ? 'realtime' : 'daily');
        typeTag.className = `qsb-sp-type-tag qsb-sp-type-tag--${typeKey}`;
        typeTag.textContent = STORE_JOB_TYPE_LABELS[p.jobType] || '计划';
        top.appendChild(typeTag);

        const nameEl = document.createElement('span');
        nameEl.className = 'qsb-sp-name';
        nameEl.textContent = p.jobName || '(未命名计划)';
        nameEl.title = p.jobName || '';
        top.appendChild(nameEl);

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'qsb-sp-copy-one';
        copyBtn.textContent = '复制';
        copyBtn.addEventListener('click', ev => {
          ev.stopPropagation();
          if (!p.jobName) return;
          copyText(p.jobName).then(ok => {
            copyBtn.textContent = ok ? '已复制' : '失败';
            setTimeout(() => { copyBtn.textContent = '复制'; }, 1200);
          });
        });
        top.appendChild(copyBtn);
        item.appendChild(top);

        const metaParts = [];
        metaParts.push(p.planStatus ? '启用' : '停用');
        if (p.botName) metaParts.push(`机器人: ${p.botName}`);
        if (p.jobDescription) metaParts.push(p.jobDescription);
        else if (p.cronExpression) metaParts.push(`Cron: ${p.cronExpression}`);
        if (p.creatorRealName) metaParts.push(`创建人: ${p.creatorRealName}`);
        const metaEl = document.createElement('div');
        metaEl.className = 'qsb-sp-meta';
        metaEl.textContent = metaParts.join(' · ');
        metaEl.title = metaEl.textContent;
        item.appendChild(metaEl);

        listEl.appendChild(item);
      }
    }
    pop.appendChild(listEl);

    // Footer
    if (sorted.length > 0) {
      const foot = document.createElement('div');
      foot.className = 'qsb-sp-foot';
      const activeCnt = sorted.filter(p => p.planStatus).length;
      const pausedCnt = sorted.length - activeCnt;
      const footInfo = document.createElement('span');
      footInfo.textContent = `当前 ${sorted.length} 个（启用 ${activeCnt} / 停用 ${pausedCnt}）`;
      foot.appendChild(footInfo);

      const copyAllBtn = document.createElement('button');
      copyAllBtn.type = 'button';
      copyAllBtn.className = 'qsb-sp-copy-all';
      copyAllBtn.textContent = '复制全部计划名';
      copyAllBtn.addEventListener('click', ev => {
        ev.stopPropagation();
        const text = sorted.map(p => p.jobName).filter(Boolean).join('\n');
        if (!text) return;
        copyText(text).then(ok => {
          copyAllBtn.textContent = ok ? `已复制 ${sorted.length} 条` : '复制失败';
          setTimeout(() => { copyAllBtn.textContent = '复制全部计划名'; }, 1500);
        });
      });
      foot.appendChild(copyAllBtn);
      pop.appendChild(foot);
    }
  }

  function refreshSingleStorePlans(storeId) {
    const ctrl = new AbortController();
    fetchStorePlansById(storeId, { force: true, signal: ctrl.signal })
      .catch(() => { })
      .finally(() => {
        refreshStorePlanPillsForId(storeId);
      });
    refreshStorePlanPillsForId(storeId);
  }

  function openStorePlanPopover(storeId, triggerEl) {
    if (!storeId || !triggerEl) return;
    if (storePlanPopoverEl && storePlanPopoverStoreId === storeId) {
      closeStorePlanPopover();
      return;
    }
    closeStorePlanPopover();

    const entry = storePlanCache.get(makeStorePlanCacheKey(storeId));
    if (entry?.status === 'ready') {
      const s = summarizeStorePlans(entry.plans);
      storePlanPopoverTab = s.routineTotal > 0 ? 'routine' : (s.backfillTotal > 0 ? 'backfill' : 'all');
    } else {
      storePlanPopoverTab = 'routine';
    }

    const pop = document.createElement('div');
    pop.className = 'qsb-store-plan-popover';
    pop.setAttribute('data-qsb-store-plan-popover', storeId);
    document.body.appendChild(pop);

    storePlanPopoverEl = pop;
    storePlanPopoverStoreId = storeId;
    storePlanPopoverTrigger = triggerEl;
    triggerEl.classList?.add('is-open');

    renderStorePlanPopoverContent(pop, storeId);
    positionStorePlanPopover(pop, triggerEl);

    if (!entry || entry.status === 'error'
      || (entry.status === 'ready' && (Date.now() - entry.fetchedAt) >= STORE_PLAN_CACHE_TTL_MS)) {
      refreshSingleStorePlans(storeId);
    }
  }

  function scheduleVisibleStorePlansFetch(storeIds) {
    const uniqueIds = Array.from(new Set((storeIds || []).map(id => String(id || '').trim()).filter(Boolean)));
    if (!uniqueIds.length) {
      clearStorePlanQueue();
      return;
    }
    const queueKey = `${getStoreIndustryProduct()}|${uniqueIds.join(',')}`;
    if (storePlanAbort && !storePlanAbort.signal.aborted && storePlanActiveQueueKey === queueKey) {
      return;
    }

    clearStorePlanQueue();

    const now = Date.now();
    const pending = uniqueIds.filter(id => {
      const entry = storePlanCache.get(makeStorePlanCacheKey(id));
      if (!entry) return true;
      if (entry.status === 'loading') return Boolean(entry.signal?.aborted);
      if (entry.status === 'error') return false;
      return (now - entry.fetchedAt) >= STORE_PLAN_CACHE_TTL_MS;
    });
    if (!pending.length) return;

    const runId = storePlanQueueRunId;
    storePlanActiveQueueKey = queueKey;
    storePlanAbort = new AbortController();
    const signal = storePlanAbort.signal;

    let cursor = 0;
    const workerCount = Math.min(STORE_PLAN_CONCURRENCY, pending.length);
    for (let i = 0; i < workerCount; i++) {
      (async () => {
        while (cursor < pending.length) {
          if (signal.aborted || runId !== storePlanQueueRunId || !isAccountStoreActive()) return;
          const id = pending[cursor++];
          try {
            await fetchStorePlansById(id, { signal });
          } catch (err) {
            if (err?.name === 'AbortError') return;
          }
          if (runId !== storePlanQueueRunId || !isAccountStoreActive()) return;
          refreshStorePlanPillsForId(id);
        }
      })();
    }
  }

  function withStoreSelfMutation(fn) {
    const prev = isSelfModifyingDOM;
    isSelfModifyingDOM = true;
    try {
      fn();
    } finally {
      storeObserver?.takeRecords?.();
      isSelfModifyingDOM = prev;
    }
  }

  function removeStoreColumns(mainTable) {
    if (!mainTable) return;
    const nodes = mainTable.querySelectorAll('[data-qsb-store-col]');
    const placeholders = mainTable.querySelectorAll('td[data-qsb-orig-colspan]');
    const headerTable = mainTable.querySelector('.ant-table-header table');
    const origCols = mainTable.querySelectorAll('col[data-qsb-orig-width]');
    if (!nodes.length && !placeholders.length && !origCols.length) return;

    withStoreSelfMutation(() => {
      nodes.forEach(el => el.remove());
      placeholders.forEach(td => {
        const orig = parseInt(td.getAttribute('data-qsb-orig-colspan'), 10);
        if (Number.isFinite(orig)) td.colSpan = orig;
        td.removeAttribute('data-qsb-orig-colspan');
      });
      origCols.forEach(col => {
        if (col.dataset && 'qsbOrigWidth' in col.dataset) {
          col.style.width = col.dataset.qsbOrigWidth;
          col.style.minWidth = '';
          delete col.dataset.qsbOrigWidth;
        }
      });
      if (headerTable?.dataset && 'qsbOrigWidth' in headerTable.dataset) {
        headerTable.style.width = headerTable.dataset.qsbOrigWidth;
        delete headerTable.dataset.qsbOrigWidth;
      }
    });
  }

  /** 在主表格「店铺名称」列后注入「店铺ID」「企业ID」列并刷新数值与关键词高亮 */
  function syncStoreColumns() {
    if (!isAccountStoreActive()) return;
    const mainTable = getMainTable();
    if (!mainTable) return;

    const headerTr = mainTable.querySelector('.ant-table-header thead tr')
      || mainTable.querySelector('.ant-table-thead tr')
      || mainTable.querySelector('thead tr');
    if (!headerTr) return;

    const nativeThs = Array.from(headerTr.children || []).filter(th => !isStoreColNode(th));
    const storeNameIdx = nativeThs.findIndex(th => normalizeColText(th.textContent) === '店铺名称');
    if (storeNameIdx < 0) return;

    const insertIdx = storeNameIdx + 1;
    const sampleTh = nativeThs[storeNameIdx] || nativeThs[0];
    const baseCellClass = stripFixClasses(sampleTh?.className) || 'ant-table-cell';
    const highlightField = storeSearchField;
    const tokens = highlightField ? activeStoreCustomTokens : [];
    const tokenPairs = tokens.map(raw => ({ raw, lower: raw.toLowerCase() }));

    withStoreSelfMutation(() => {
      mainTable.querySelectorAll('colgroup').forEach(colgroup => {
        const nativeCols = Array.from(colgroup.children || []).filter(c => !isStoreColNode(c));
        if (nativeCols.length < insertIdx) return;
        ensureStoreColsAt(colgroup, insertIdx, () => STORE_EXTRA_COLS.map(def => {
          const col = document.createElement('col');
          col.setAttribute('data-qsb-store-col', def.key);
          col.style.width = `${def.width}px`;
          col.style.minWidth = `${def.width}px`;
          return col;
        }));
      });

      ensureStoreColsAt(headerTr, insertIdx, () => STORE_EXTRA_COLS.map(def => {
        const th = document.createElement('th');
        th.className = `${baseCellClass} qsb-store-th`;
        th.setAttribute('data-qsb-store-col', def.key);
        th.textContent = def.label;
        return th;
      }));

      mainTable.querySelectorAll('.ant-table-measure-row').forEach(measureRow => {
        ensureStoreColsAt(measureRow, insertIdx, () => STORE_EXTRA_COLS.map(def => {
          const td = document.createElement('td');
          td.setAttribute('data-qsb-store-col', def.key);
          td.style.padding = '0';
          td.style.border = '0';
          td.style.height = '0';
          return td;
        }));
      });

      mainTable.querySelectorAll('.ant-table-tbody tr.ant-table-row').forEach(row => {
        const rowKey = row.getAttribute('data-row-key');
        const rec = (rowKey && storeAccountById.get(rowKey)) || extractStoreRecordFromRow(row);
        const { nodes } = ensureStoreColsAt(row, insertIdx, () => STORE_EXTRA_COLS.map(def => {
          const td = document.createElement('td');
          td.className = `${baseCellClass} qsb-store-cell`;
          td.setAttribute('data-qsb-store-col', def.key);
          return td;
        }));
        STORE_EXTRA_COLS.forEach((def, i) => {
          const cell = nodes[i];
          if (!cell) return;
          const rawVal = rec && rec[def.key] != null ? String(rec[def.key]).trim() : '';
          const displayText = rawVal || '-';
          removeHighlight(cell);
          if (cell.textContent !== displayText) cell.textContent = displayText;
          if (cell.title !== rawVal) cell.title = rawVal;
          const shouldHighlight = rawVal && tokenPairs.length && (highlightField === 'all' || highlightField === def.key);
          if (shouldHighlight) {
            const matchedTok = matchStoreValueToken(rawVal, tokenPairs);
            if (matchedTok) highlightText(cell, matchedTok);
          }
        });
      });

      const opNativeIdx = nativeThs.findIndex(th => normalizeColText(th.textContent) === '操作');
      const visibleStoreIds = [];
      mainTable.querySelectorAll('.ant-table-tbody tr.ant-table-row').forEach(row => {
        const rowKey = row.getAttribute('data-row-key');
        const storeId = rowKey ? String(rowKey).trim() : '';
        if (!storeId) return;
        visibleStoreIds.push(storeId);
        const nativeTds = Array.from(row.children || []).filter(td => !isStoreColNode(td));
        const opTd = opNativeIdx >= 0 ? nativeTds[opNativeIdx] : nativeTds[nativeTds.length - 1];
        if (opTd) mountStorePlanPill(opTd, storeId);
      });
      scheduleVisibleStorePlansFetch(visibleStoreIds);

      mainTable.querySelectorAll('.ant-table-tbody tr.ant-table-placeholder td').forEach(td => {
        if (!(td.colSpan > 0)) return;
        const orig = td.hasAttribute('data-qsb-orig-colspan')
          ? parseInt(td.getAttribute('data-qsb-orig-colspan'), 10)
          : td.colSpan;
        if (!Number.isFinite(orig)) return;
        if (!td.hasAttribute('data-qsb-orig-colspan')) {
          td.setAttribute('data-qsb-orig-colspan', String(orig));
        }
        const targetSpan = orig + STORE_EXTRA_COLS.length;
        if (td.colSpan !== targetSpan) td.colSpan = targetSpan;
      });

      syncSplitTableColWidths(mainTable);
    });
  }

  /** 分页拉取当前原生筛选条件下的全量店铺账号记录，遵循 ≥200ms 请求间隔 */
  async function fetchAllStoreAccounts(baseQuery, signal, onProgress) {
    let pageNo = 1;
    let totalPages = 1;
    let totalCount = 0;
    const allRecords = [];
    const seenIds = new Set();

    while (pageNo <= totalPages) {
      if (signal?.aborted) return null;
      if (pageNo > 1) {
        await sleep(REQUEST_INTERVAL_MS);
        if (signal?.aborted) return null;
      }

      const body = { ...baseQuery, pageNo, pageSize: STORE_ACCOUNT_PAGE_SIZE };
      internalStoreFetchCount++;
      let reqPromise;
      try {
        reqPromise = apiPost('/store-account/page', body, signal);
      } finally {
        internalStoreFetchCount--;
      }

      const res = await reqPromise;
      if (!res || String(res.code) !== '10000' || !res.bizData) {
        throw new Error((res && res.msg) || 'store-account/page 请求失败');
      }

      const biz = res.bizData;
      const records = Array.isArray(biz.records) ? biz.records : [];
      for (const rec of records) {
        if (!rec) continue;
        const idStr = rec.id != null ? String(rec.id).trim() : '';
        if (idStr) {
          if (seenIds.has(idStr)) continue;
          seenIds.add(idStr);
          storeAccountById.set(idStr, rec);
        }
        allRecords.push(rec);
      }

      const pagesNum = parseInt(biz.pages, 10);
      const totalNum = parseInt(biz.total, 10);
      if (Number.isFinite(totalNum) && totalNum >= 0) totalCount = totalNum;
      if (Number.isFinite(pagesNum) && pagesNum >= 1) {
        totalPages = pagesNum;
      } else if (Number.isFinite(totalNum) && totalNum >= 0) {
        totalPages = Math.max(1, Math.ceil(totalNum / STORE_ACCOUNT_PAGE_SIZE));
      }
      onProgress?.(pageNo, totalPages);
      if (!records.length) break;
      pageNo++;
    }

    return { records: allRecords, total: totalCount || allRecords.length };
  }

  function restoreStoreDomFallbackRows() {
    const mainTable = getMainTable();
    if (!mainTable) return;
    withStoreSelfMutation(() => {
      mainTable.querySelectorAll('.ant-table-tbody tr.ant-table-row').forEach(row => {
        if (row.style.display !== '') row.style.display = '';
      });
    });
  }

  function applyStoreDomFallbackFilter(tokens, field) {
    const mainTable = getMainTable();
    if (!mainTable) return;
    const rows = mainTable.querySelectorAll('.ant-table-tbody tr.ant-table-row');
    let visible = 0;

    withStoreSelfMutation(() => {
      rows.forEach(row => {
        const key = row.getAttribute('data-row-key');
        const rec = (key && storeAccountById.get(key)) || extractStoreRecordFromRow(row);
        if (!tokens.length) {
          if (row.style.display !== '') row.style.display = '';
          visible++;
          return;
        }
        const matched = rec ? matchStoreRecord(rec, field, tokens) : false;
        if (matched) {
          if (row.style.display !== '') row.style.display = '';
          visible++;
        } else {
          if (row.style.display !== 'none') row.style.display = 'none';
        }
      });
      if (storeCountBadge) {
        storeCountBadge.textContent = tokens.length ? `匹配 ${visible} / ${rows.length} 条` : '';
      }
    });
  }

  function renderFilteredStoreRecords(allRecords, tokens, field) {
    const ctrl = findStoreTableStateControl();
    if (!ctrl) {
      applyStoreDomFallbackFilter(tokens, field);
      syncStoreColumns();
      return;
    }

    const matched = allRecords.filter(rec => matchStoreRecord(rec, field, tokens));
    const pageSize = Math.max(1, storeFilterPageSize || parseInt(lastNativeStoreBizData?.size, 10) || 20);
    const totalPages = Math.max(1, Math.ceil(matched.length / pageSize));
    const safePageNo = Math.min(Math.max(1, storeFilterPageNo), totalPages);
    const startIdx = (safePageNo - 1) * pageSize;
    const nextBizData = {
      current: String(safePageNo),
      size: String(pageSize),
      total: String(matched.length),
      pages: String(totalPages),
      records: matched.slice(startIdx, startIdx + pageSize)
    };

    injectedStoreBizData = nextBizData;
    ctrl.dispatch(nextBizData);
    if (storeCountBadge) {
      storeCountBadge.textContent = matched.length
        ? `匹配 ${matched.length} / ${allRecords.length} 条`
        : `未找到匹配 (共 ${allRecords.length} 条)`;
    }
    setTimeout(() => {
      if (isAccountStoreActive()) syncStoreColumns();
    }, 0);
  }

  function restoreStoreViewToNative() {
    if (storeSearchAbort) {
      storeSearchAbort.abort();
      storeSearchAbort = null;
    }
    clearTimeout(storeGuardTimer);
    storeGuardTimer = null;
    if (storeCountBadge) storeCountBadge.textContent = '';

    const ctrl = findStoreTableStateControl();
    if (ctrl && lastNativeStoreBizData && (injectedStoreBizData || ctrl.tableData === injectedStoreBizData)) {
      injectedStoreBizData = null;
      ctrl.dispatch(lastNativeStoreBizData);
      setTimeout(() => {
        if (isAccountStoreActive()) syncStoreColumns();
      }, 0);
      return;
    }
    injectedStoreBizData = null;
    applyStoreDomFallbackFilter([], storeSearchField || 'all');
    syncStoreColumns();
  }

  function clearStoreCustomSearchState() {
    if (!storeSearchField && !activeStoreCustomTokens.length && !injectedStoreBizData) return;
    storeSearchField = null;
    activeStoreCustomTokens = [];
    clearTimeout(storeSearchInputTimer);
    storeSearchInputTimer = null;
    restoreStoreViewToNative();
  }

  async function applyStoreIdSearch(rawOverride) {
    if (!isAccountStoreActive()) return;
    const nativeState = getNativeStoreSearchState();
    const field = nativeState.key ? nativeState.customField : (storeSearchField || nativeState.customField);
    const rawVal = rawOverride !== undefined ? String(rawOverride) : nativeState.rawValue;
    const tokens = field ? parseStoreSearchTokens(rawVal) : [];
    activeStoreCustomTokens = tokens;
    const runId = ++storeSearchRunId;

    if (!field || !tokens.length) {
      restoreStoreViewToNative();
      return;
    }

    const ctrl = findStoreTableStateControl();
    if (!lastNativeStoreBizData && ctrl?.tableData && Array.isArray(ctrl.tableData.records) && ctrl.tableData !== injectedStoreBizData) {
      lastNativeStoreBizData = ctrl.tableData;
      cacheStoreRecords(ctrl.tableData.records);
      if (ctrl.tableData.size) storeFilterPageSize = parseInt(ctrl.tableData.size, 10) || 20;
    }

    const baseQuery = getActiveStoreBaseQuery();
    const baseKey = makeStoreBaseQueryKey(baseQuery);

    if (storeAllCache.key === baseKey && Array.isArray(storeAllCache.records)) {
      renderFilteredStoreRecords(storeAllCache.records, tokens, field);
      return;
    }

    if (storeCountBadge) storeCountBadge.textContent = '全量检索中...';

    let fetchPromise;
    if (storeAllCache.key === baseKey && storeAllCache.promise) {
      fetchPromise = storeAllCache.promise;
    } else {
      clearStoreAllCache();
      storeSearchAbort = new AbortController();
      const signal = storeSearchAbort.signal;
      fetchPromise = fetchAllStoreAccounts(baseQuery, signal, (cur, pages) => {
        if (runId !== storeSearchRunId || !isAccountStoreActive() || !storeCountBadge) return;
        storeCountBadge.textContent = pages > 1 ? `全量检索中 (${cur}/${pages})...` : '全量检索中...';
      });
      storeAllCache = { key: baseKey, promise: fetchPromise, records: null, total: 0 };
    }

    try {
      const result = await fetchPromise;
      if (!result || runId !== storeSearchRunId || !isAccountStoreActive()) return;
      if (storeAllCache.key === baseKey) {
        storeAllCache = { key: baseKey, promise: null, records: result.records, total: result.total };
      }
      if (!activeStoreCustomTokens.length || !storeSearchField) return;
      renderFilteredStoreRecords(result.records, activeStoreCustomTokens, storeSearchField);
    } catch (err) {
      if (err?.name === 'AbortError') return;
      if (storeAllCache.key === baseKey) storeAllCache = { key: '', promise: null, records: null, total: 0 };
      if (runId === storeSearchRunId && isAccountStoreActive() && storeCountBadge) {
        storeCountBadge.textContent = '检索失败';
      }
      console.warn(LOG_TAG, '店铺账号全量检索失败:', err?.message || err);
    }
  }

  /** 最小侵入扩展原生搜索栏：下拉加入 店铺/企业ID、店铺ID、企业ID，并在其右侧挂载计数角标 */
  function extendNativeStoreSearchBox() {
    const nodes = findNativeStoreSearchNodes();
    if (!nodes) return false;

    const { compactGroup, antdSelect, nativeSelect } = nodes;
    compactGroup.classList?.add('qsb-store-compact-wrap');
    compactGroup.parentElement?.classList?.add('qsb-store-compact-parent');

    if (!storeCountBadge || !storeCountBadge.isConnected) {
      const existing = compactGroup.parentElement?.querySelector?.('.qsb-store-count-badge');
      if (existing) {
        storeCountBadge = existing;
      } else {
        storeCountBadge = document.createElement('span');
        storeCountBadge.className = 'qsb-count-badge qsb-store-count-badge';
        if (compactGroup.insertAdjacentElement) {
          compactGroup.insertAdjacentElement('afterend', storeCountBadge);
        } else if (compactGroup.parentElement) {
          compactGroup.parentElement.appendChild(storeCountBadge);
        }
      }
    }

    if (nativeSelect) {
      for (const opt of STORE_CUSTOM_OPTIONS) {
        const exists = Array.from(nativeSelect.children || []).some(el => el.value === opt.key);
        if (!exists) {
          const option = document.createElement('option');
          option.value = opt.key;
          option.textContent = opt.value;
          option.setAttribute('data-qsb-store-opt', '1');
          nativeSelect.appendChild(option);
        }
      }
    }

    if (antdSelect && !hasCustomAntdOptions(antdSelect)) {
      if (capturedStoreOptionsArray) {
        appendCustomStoreOptions(capturedStoreOptionsArray);
      } else {
        installStoreOptionsMapHook();
      }
      const ctrl = findStoreTableStateControl({ allowEmptyRecords: true });
      if (ctrl && ctrl.tableData && typeof ctrl.tableData === 'object') {
        const cloned = Array.isArray(ctrl.tableData) ? [...ctrl.tableData] : { ...ctrl.tableData };
        if (ctrl.tableData === lastNativeStoreBizData) lastNativeStoreBizData = cloned;
        if (ctrl.tableData === injectedStoreBizData) injectedStoreBizData = cloned;
        ctrl.dispatch(cloned);
      }
    }

    return true;
  }

  function syncStoreSelectModeChange() {
    const st = getNativeStoreSearchState();
    if (!st.nodes) return;
    if (!st.customField) {
      clearStoreCustomSearchState();
      return;
    }
    if (st.customField !== storeSearchField) {
      storeSearchField = st.customField;
      storeFilterPageNo = 1;
      clearTimeout(storeSearchInputTimer);
      if (st.rawValue.trim()) applyStoreIdSearch(st.rawValue);
      else if (activeStoreCustomTokens.length) applyStoreIdSearch('');
    }
  }

  function onStoreDocumentClick(e) {
    if (!isAccountStoreActive()) return;
    const planPill = e.target?.closest?.('.qsb-store-plan-pill');
    if (planPill) {
      e.stopPropagation();
      const sid = planPill.getAttribute('data-qsb-store-id')
        || planPill.closest?.('tr.ant-table-row')?.getAttribute('data-row-key')
        || '';
      if (sid) openStorePlanPopover(sid, planPill);
      return;
    }
    if (storePlanPopoverEl && !e.target?.closest?.('.qsb-store-plan-popover')) {
      closeStorePlanPopover();
    }
    if (e.target?.closest?.('.ant-select-dropdown .ant-select-item-option')) {
      setTimeout(() => {
        if (isAccountStoreActive()) syncStoreSelectModeChange();
      }, 0);
      return;
    }
    const btn = e.target?.closest?.('button');
    if (!btn) return;
    if (btn.textContent.trim().replace(/\s+/g, '') !== '重置') return;
    closeStorePlanPopover();
    clearStorePlanQueue();
    clearTimeout(storeSearchInputTimer);
    clearTimeout(storeGuardTimer);
    if (storeCountBadge) storeCountBadge.textContent = '';
    storeSearchField = null;
    activeStoreCustomTokens = [];
    storeFilterPageNo = 1;
    storeFilterPageSize = 20;
    lastStoreReqQuery = null;
    lastNativeStoreBizData = null;
    injectedStoreBizData = null;
    storeSearchRunId++;
    clearStoreAllCache();
    restoreStoreDomFallbackRows();
  }

  function onStoreFormInputOrChange(e) {
    if (!isAccountStoreActive()) return;
    const form = e.target?.closest?.('form');
    if (!form) return;
    const nodes = findNativeStoreSearchNodes();
    if (!nodes || nodes.form !== form) return;
    if (e.target !== nodes.input && e.target !== nodes.nativeSelect) return;

    const st = getNativeStoreSearchState();
    if (!st.customField) {
      clearStoreCustomSearchState();
      return;
    }

    storeSearchField = st.customField;
    storeFilterPageNo = 1;
    clearTimeout(storeSearchInputTimer);
    const capturedRaw = st.rawValue;
    if (e.type === 'change' && e.target === nodes.nativeSelect) {
      if (capturedRaw.trim()) applyStoreIdSearch(capturedRaw);
      else if (activeStoreCustomTokens.length) applyStoreIdSearch('');
      return;
    }
    storeSearchInputTimer = setTimeout(() => applyStoreIdSearch(capturedRaw), FILTER_DEBOUNCE_MS);
  }

  function onStoreWindowResize() {
    if (!isAccountStoreActive()) return;
    syncSplitTableColWidths(getMainTable());
    if (storePlanPopoverEl && storePlanPopoverTrigger) {
      positionStorePlanPopover(storePlanPopoverEl, storePlanPopoverTrigger);
    }
  }

  function onStoreDocumentKeydown(e) {
    if (e.key === 'Escape' && storePlanPopoverEl) {
      closeStorePlanPopover();
    }
  }

  function ensureStoreObserver() {
    if (storeObserver) return;
    const isRelevantMutation = m => {
      const t = m.target;
      if (t?.closest?.('.qsb-store-count-badge, [data-qsb-store-col], .qsb-store-plan-wrap, .qsb-store-plan-popover')) return false;
      if (t?.classList?.contains('qsb-highlight') || t?.classList?.contains('qsb-store-count-badge')
        || t?.classList?.contains('qsb-store-plan-pill')) return false;
      if (t?.closest?.('.ant-table')) return true;
      for (const n of m.addedNodes || []) {
        if (n.nodeType !== 1 || isStoreColNode(n) || n.classList?.contains('qsb-highlight')
          || n.classList?.contains('qsb-store-plan-wrap') || n.classList?.contains('qsb-store-plan-popover')) continue;
        if (n.classList?.contains('ant-table-row') || n.classList?.contains('ant-table')
          || n.querySelector?.('.ant-table-row') || n.tagName === 'TR' || n.tagName === 'TH') {
          return true;
        }
      }
      return false;
    };

    storeObserver = new MutationObserver(mutations => {
      if (!isAccountStoreActive() || isSelfModifyingDOM) return;
      if (!mutations.some(isRelevantMutation)) return;
      clearTimeout(storeSyncTimer);
      storeSyncTimer = setTimeout(() => {
        storeSyncTimer = null;
        if (isAccountStoreActive()) syncStoreColumns();
      }, 60);
    });
    storeObserver.observe(document.body, { childList: true, subtree: true });
  }

  function isStoreRouteOrActive() {
    return isModuleEnabled('accountStore') && (isAccountStoreActive() || ACCOUNT_STORE_ROUTE.test(location.pathname));
  }

  function onStoreAccountRequest(body, url, reqContext) {
    if (!url || !url.includes('/store-account/page')) return;
    reqContext.isPage = true;
    reqContext.isInternal = internalStoreFetchCount > 0;
    const parsed = parseStoreRequestBody(body);
    reqContext.parsedBody = parsed;
    if (reqContext.isInternal || !isStoreRouteOrActive()) return;

    lastStoreReqQuery = extractStoreBaseQuery(parsed);
    if (parsed?.pageNo != null) storeFilterPageNo = Math.max(1, parseInt(parsed.pageNo, 10) || 1);
    if (parsed?.pageSize != null) storeFilterPageSize = Math.max(1, parseInt(parsed.pageSize, 10) || 20);

    const customKey = Object.keys(STORE_CUSTOM_KEY_TO_FIELD)
      .find(k => Object.prototype.hasOwnProperty.call(parsed, k));
    if (customKey) {
      const rawVal = parsed[customKey] == null ? '' : String(parsed[customKey]);
      const tokens = parseStoreSearchTokens(rawVal);
      storeSearchField = STORE_CUSTOM_KEY_TO_FIELD[customKey];
      activeStoreCustomTokens = tokens;
      reqContext.isCustomIdSearch = tokens.length > 0;
      reqContext.customRawValue = rawVal;
    } else {
      storeSearchField = null;
      activeStoreCustomTokens = [];
      reqContext.isCustomIdSearch = false;
    }
  }

  function onStoreAccountResponse(data, url, reqContext) {
    if (!url || !isStoreRouteOrActive()) return;
    if (!data || String(data.code) !== '10000') return;
    if (!url.includes('/store-account/page')) {
      if (/\/store-account\/(add|update|delete|import)/.test(url)) {
        clearStoreAllCache();
        clearStorePlanState();
      }
      return;
    }

    const biz = data.bizData;
    if (!biz || !Array.isArray(biz.records)) return;
    cacheStoreRecords(biz.records);
    if (reqContext?.isInternal) return;

    if (reqContext?.isCustomIdSearch) {
      const rawVal = reqContext.customRawValue ?? '';
      clearTimeout(storeGuardTimer);
      setTimeout(() => {
        if (!isAccountStoreActive() || !activeStoreCustomTokens.length) return;
        applyStoreIdSearch(rawVal);
        storeGuardTimer = setTimeout(() => {
          if (!isAccountStoreActive() || !activeStoreCustomTokens.length || !injectedStoreBizData) return;
          const ctrl = findStoreTableStateControl();
          if (ctrl && ctrl.tableData !== injectedStoreBizData) {
            ctrl.dispatch(injectedStoreBizData);
            setTimeout(() => { if (isAccountStoreActive()) syncStoreColumns(); }, 0);
          }
        }, 50);
      }, 0);
      return;
    }

    lastNativeStoreBizData = biz;
    injectedStoreBizData = null;
    if (storeCountBadge) storeCountBadge.textContent = '';
    setTimeout(() => {
      if (!isAccountStoreActive() || activeStoreCustomTokens.length) return;
      restoreStoreDomFallbackRows();
      syncStoreColumns();
    }, 0);
  }

  onResponse('/store-account/', {
    onRequest: onStoreAccountRequest,
    onResponse: onStoreAccountResponse
  });

  registerPage({
    name: 'accountStore',
    route: ACCOUNT_STORE_ROUTE,
    isUiPresent: () => Boolean(document.querySelector('.qsb-store-count-badge')),
    setup(state) {
      const runId = ++state.runId;
      state.loopRunning = true;
      const finish = () => {
        if (runId === state.runId) state.loopRunning = false;
      };

      ensureStoreObserver();
      if (!storeClickBound) {
        document.addEventListener('click', onStoreDocumentClick, true);
        storeClickBound = true;
      }
      if (!storeFormBound) {
        document.addEventListener('input', onStoreFormInputOrChange, true);
        document.addEventListener('change', onStoreFormInputOrChange, true);
        storeFormBound = true;
      }
      if (!storeResizeBound) {
        window.addEventListener('resize', onStoreWindowResize, { passive: true });
        storeResizeBound = true;
      }
      if (!storeKeyBound) {
        document.addEventListener('keydown', onStoreDocumentKeydown, true);
        storeKeyBound = true;
      }

      const ctrl = findStoreTableStateControl();
      if (ctrl?.tableData && Array.isArray(ctrl.tableData.records)) {
        cacheStoreRecords(ctrl.tableData.records);
        if (!lastNativeStoreBizData) lastNativeStoreBizData = ctrl.tableData;
      }
      syncStoreColumns();

      let retries = 0;
      const tryInject = () => {
        if (runId !== state.runId || !ACCOUNT_STORE_ROUTE.test(location.pathname)) { finish(); return; }
        if (retries >= INJECT_MAX_RETRIES) {
          console.warn(LOG_TAG, '超时：未找到店铺账号原生搜索框');
          finish();
          return;
        }
        if (extendNativeStoreSearchBox()) {
          state.barInjected = true;
          console.log(LOG_TAG, '店铺账号：已扩展原生搜索下拉（店铺ID/企业ID）');
          finish();
          syncStoreColumns();
        } else {
          retries++;
          setTimeout(tryInject, INJECT_RETRY_MS);
        }
      };
      tryInject();
    },
    teardown() {
      storeSearchRunId++;
      uninstallStoreOptionsMapHook();
      clearStoreAllCache();
      closeStorePlanPopover();
      clearStorePlanState();
      clearTimeout(storeSearchInputTimer);
      storeSearchInputTimer = null;
      clearTimeout(storeSyncTimer);
      storeSyncTimer = null;
      clearTimeout(storeGuardTimer);
      storeGuardTimer = null;

      if (storeObserver) {
        storeObserver.disconnect();
        storeObserver = null;
      }
      if (storeClickBound) {
        document.removeEventListener('click', onStoreDocumentClick, true);
        storeClickBound = false;
      }
      if (storeFormBound) {
        document.removeEventListener('input', onStoreFormInputOrChange, true);
        document.removeEventListener('change', onStoreFormInputOrChange, true);
        storeFormBound = false;
      }
      if (storeResizeBound) {
        window.removeEventListener('resize', onStoreWindowResize);
        storeResizeBound = false;
      }
      if (storeKeyBound) {
        document.removeEventListener('keydown', onStoreDocumentKeydown, true);
        storeKeyBound = false;
      }

      const hadInjectedStoreData = Boolean(injectedStoreBizData && lastNativeStoreBizData);
      if (Array.isArray(capturedStoreOptionsArray)) {
        for (let i = capturedStoreOptionsArray.length - 1; i >= 0; i--) {
          if (capturedStoreOptionsArray[i]?.__qsb) capturedStoreOptionsArray.splice(i, 1);
        }
        const ctrl = findStoreTableStateControl({ allowEmptyRecords: true });
        if (ctrl && ctrl.tableData && typeof ctrl.tableData === 'object') {
          if (hadInjectedStoreData) {
            ctrl.dispatch(Array.isArray(lastNativeStoreBizData) ? [...lastNativeStoreBizData] : { ...lastNativeStoreBizData });
          } else {
            ctrl.dispatch(Array.isArray(ctrl.tableData) ? [...ctrl.tableData] : { ...ctrl.tableData });
          }
        }
      } else if (hadInjectedStoreData) {
        const ctrl = findStoreTableStateControl({ allowEmptyRecords: true });
        if (ctrl) {
          ctrl.dispatch(Array.isArray(lastNativeStoreBizData) ? [...lastNativeStoreBizData] : { ...lastNativeStoreBizData });
        }
      }
      capturedStoreOptionsArray = null;

      document.querySelectorAll('option[data-qsb-store-opt]').forEach(el => el.remove());
      document.querySelectorAll('.qsb-store-count-badge').forEach(el => el.remove());
      document.querySelectorAll('.qsb-store-plan-wrap').forEach(el => el.remove());
      document.querySelectorAll('.qsb-store-plan-popover').forEach(el => el.remove());
      document.querySelectorAll('.qsb-store-compact-wrap').forEach(el => el.classList?.remove('qsb-store-compact-wrap'));
      document.querySelectorAll('.qsb-store-compact-parent').forEach(el => el.classList?.remove('qsb-store-compact-parent'));

      storeCountBadge = null;
      storeSearchField = null;
      activeStoreCustomTokens = [];
      storeFilterPageNo = 1;
      storeFilterPageSize = 20;
      lastStoreReqQuery = null;
      lastNativeStoreBizData = null;
      injectedStoreBizData = null;
      storeAccountById.clear();

      restoreStoreDomFallbackRows();
      removeStoreColumns(getMainTable());
    }
  });

  // ═══════════════════════════════════════════════════════════════
  // 功能 6：计划管理页（拦截「下载」弹窗选导出方式：普通计划 / 在用连接器 Excel）
  // ═══════════════════════════════════════════════════════════════
  const TM_SETTINGS_KEY = 'qsb_tm_connector_export_v2';
  const TM_DETAIL_CONCURRENCY = 5;
  const TM_EXE_CONCURRENCY = 4;
  const TM_EXE_PAGE_SIZE = 500; // /exeOrder/record/new 实测可用单页上限（接口汇总与兼容核验.md 14.3）
  const TM_PROGRESS_UI_MIN_MS = 250;
  const TM_PROGRESS_LOG_MIN_MS = 3000;
  const TM_DATA_CYCLE_LABELS = { 0: '实时', 1: '日', 2: '周', 3: '月' };
  const TM_JOB_TYPE_LABELS = { '1': '日常计划', '2': '回溯计划', '3': '实时计划' };

  const TM_COLUMNS = [
    { key: 'connectorName', label: '连接器名', width: 34, required: true },
    { key: 'platformType', label: '平台类型', width: 14 },
    { key: 'platformName', label: '平台名称', width: 18 },
    { key: 'dataCycles', label: '数据周期', width: 12 },
    { key: 'planCount', label: '关联计划数', width: 12, numeric: true },
    { key: 'runCount', label: '累计运行次数', width: 14, numeric: true, needsRunCount: true },
    { key: 'storeCount', label: '关联店铺数', width: 12, numeric: true },
    { key: 'tableCount', label: '关联表数', width: 12, numeric: true, needsTables: true },
    { key: 'planNames', label: '关联计划', width: 40 },
    { key: 'storeNames', label: '关联店铺', width: 42, needsStores: true },
    { key: 'tableNamesCn', label: '关联中文表名', width: 42, needsTables: true },
    { key: 'tableNamesEn', label: '关联英文表名', width: 44, needsTables: true },
    { key: 'botNames', label: '关联机器人', width: 26 },
    { key: 'customParams', label: '自定义参数摘要', width: 34 },
    { key: 'connectorCode', label: '连接器编码', width: 18 },
    { key: 'connectorId', label: '连接器ID', width: 22 }
  ];

  const TM_PRESETS = {
    full: {
      cols: TM_COLUMNS.map(c => c.key),
      overview: true
    },
    compact: {
      cols: [
        'connectorName', 'platformType', 'platformName',
        'planCount', 'runCount', 'storeCount', 'tableCount',
        'planNames', 'storeNames', 'tableNamesCn', 'tableNamesEn'
      ],
      overview: false
    },
    counts: {
      cols: [
        'connectorName', 'platformType', 'platformName',
        'planCount', 'runCount', 'storeCount', 'connectorCode', 'connectorId'
      ],
      overview: false
    }
  };

  let tmClickBound = false;
  let tmBypassNativeDownload = false;
  let tmModalMask = null;
  let tmAbortController = null;
  let tmElapsedTimer = null;
  let tmRunning = false;

  function isTaskManagementActive() {
    return activePage?.def?.name === 'taskManagement';
  }

  function loadTmSettings() {
    const validKeys = new Set(TM_COLUMNS.map(c => c.key));
    const defaults = {
      cols: [...TM_PRESETS.full.cols],
      overview: true
    };
    try {
      const raw = localStorage.getItem(TM_SETTINGS_KEY);
      if (!raw) return defaults;
      const parsed = JSON.parse(raw);
      const cols = Array.isArray(parsed?.cols)
        ? parsed.cols.filter(k => validKeys.has(k))
        : defaults.cols;
      if (!cols.includes('connectorName')) cols.unshift('connectorName');
      return {
        cols: Array.from(new Set(cols)),
        overview: parsed?.overview !== false
      };
    } catch (_) {
      return defaults;
    }
  }

  function saveTmSettings(settings) {
    try {
      localStorage.setItem(TM_SETTINGS_KEY, JSON.stringify({
        cols: Array.from(new Set(['connectorName', ...(settings.cols || [])])),
        overview: settings.overview !== false
      }));
    } catch (_) { /* ignore */ }
  }

  function formatYmd(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}${m}${d}`;
  }

  function formatIsoDate(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function findToolbarDownloadBtn(target) {
    const btn = target?.closest?.('button.ant-btn');
    if (!btn) return null;
    if (btn.closest('.ant-modal, .ant-drawer, .qsb-tm-mask')) return null;
    const text = (btn.textContent || '').replace(/\s+/g, '');
    if (text === '下载') return btn;
    const uses = btn.querySelectorAll ? btn.querySelectorAll('use') : [];
    for (const u of uses) {
      const href = u.getAttribute('xlink:href') || u.getAttribute('href') || '';
      if (href === '#iconxiazai') return btn;
    }
    return null;
  }

  function detectActiveTaskTabType() {
    const tabs = document.querySelectorAll('.ant-tabs-tab');
    for (const tab of tabs) {
      if (!tab.classList?.contains('ant-tabs-tab-active')) continue;
      const t = (tab.textContent || '').trim();
      if (t.includes('实时')) return '3';
      if (t.includes('回溯')) return '2';
      if (t.includes('日常')) return '1';
    }
    return '1';
  }

  function collectCheckedPlanIds() {
    const ids = new Set();
    const rows = document.querySelectorAll('.ant-table-tbody tr.ant-table-row');
    for (const row of rows) {
      if (row.closest?.('.ant-modal, .ant-drawer, .qsb-tm-mask')) continue;
      const isChecked = row.classList?.contains('ant-table-row-selected')
        || Boolean(row.querySelector?.('input[type="checkbox"]:checked'));
      if (!isChecked) continue;
      const key = row.getAttribute('data-row-key');
      if (key && String(key).trim()) ids.add(String(key).trim());
    }
    return Array.from(ids);
  }

  function parseTenantFromTitle() {
    const title = (document.title || '').trim();
    if (!title || /取数宝|登录|dep\.ai-indeed/.test(title)) return '取数宝';
    return title;
  }

  function tmEl(tag, opts = {}, children = []) {
    const node = document.createElement(tag);
    if (opts.className) node.className = opts.className;
    if (opts.type) node.type = opts.type;
    if (opts.text != null) node.textContent = String(opts.text);
    if ('disabled' in opts) node.disabled = Boolean(opts.disabled);
    if ('checked' in opts) node.checked = Boolean(opts.checked);
    if (opts.attrs) {
      for (const [k, v] of Object.entries(opts.attrs)) node.setAttribute(k, String(v));
    }
    if (opts.style) Object.assign(node.style, opts.style);
    if (opts.on) {
      for (const [ev, fn] of Object.entries(opts.on)) node.addEventListener(ev, fn);
    }
    for (const child of children) {
      if (child != null) node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  async function fetchPagedPortalList(url, baseBody, { pageSize = 500, signal, withMenuCode = false, onPage } = {}) {
    let pageNo = 1;
    let totalPages = 1;
    const records = [];
    let total = 0;

    while (pageNo <= totalPages) {
      if (signal?.aborted) throw new Error('已取消导出');
      if (pageNo > 1) {
        await sleep(REQUEST_INTERVAL_MS);
        if (signal?.aborted) throw new Error('已取消导出');
      }

      const res = await portalPost(url, { ...baseBody, pageNo, pageSize }, { signal, withMenuCode });
      if (!res || String(res.code) !== '10000' || !res.bizData) {
        throw new Error((res && (res.msg || res.subMsg)) || `${url} 请求失败`);
      }

      const biz = res.bizData;
      const list = Array.isArray(biz.records) ? biz.records : [];
      records.push(...list);

      const totalNum = parseInt(biz.total, 10);
      if (Number.isFinite(totalNum) && totalNum >= 0) total = totalNum;
      const pagesNum = parseInt(biz.pages, 10);
      if (Number.isFinite(pagesNum) && pagesNum >= 1) {
        totalPages = pagesNum;
      } else if (Number.isFinite(totalNum) && totalNum >= 0) {
        totalPages = Math.max(1, Math.ceil(totalNum / pageSize));
      }
      onPage?.(pageNo, totalPages, records.length, total || records.length);
      if (!list.length) break;
      pageNo++;
    }
    return { records, total: total || records.length };
  }

  async function runWithConcurrency(items, concurrency, worker, signal) {
    if (!items.length) return;
    let cursor = 0;
    const n = Math.min(concurrency, items.length);
    const workers = Array.from({ length: n }, async () => {
      while (cursor < items.length) {
        if (signal?.aborted) return;
        const idx = cursor++;
        await worker(items[idx], idx);
      }
    });
    await Promise.all(workers);
  }

  function buildChannelPlatformMaps(dictBizData) {
    const channelMap = new Map();
    const platformMap = new Map();
    if (!Array.isArray(dictBizData)) return { channelMap, platformMap };
    for (const ch of dictBizData) {
      if (!ch) continue;
      const chKey = ch.key != null ? String(ch.key).trim() : '';
      const chVal = ch.value != null ? String(ch.value).trim() : '';
      if (chKey && chVal) channelMap.set(chKey, chVal);
      if (chVal) channelMap.set(chVal, chVal);
      if (Array.isArray(ch.subList)) {
        for (const p of ch.subList) {
          if (!p) continue;
          const pKey = p.key != null ? String(p.key).trim() : '';
          const pVal = p.value != null ? String(p.value).trim() : '';
          if (pKey && pVal) platformMap.set(pKey, pVal);
          if (pVal) platformMap.set(pVal, pVal);
        }
      }
    }
    return { channelMap, platformMap };
  }

  function formatCustomParamSummary(connItem) {
    const list = Array.isArray(connItem?.showCustomParamList) ? connItem.showCustomParamList : [];
    const parts = [];
    for (const item of list) {
      if (!item || !item.showMap || typeof item.showMap !== 'object') continue;
      const kv = Object.entries(item.showMap)
        .filter(([, v]) => v != null && String(v).trim() !== '')
        .map(([k, v]) => `${k}:${String(v).trim()}`);
      if (!kv.length) continue;
      const prefix = item.paramTypeName && item.paramTypeName !== connItem.connectorName
        ? `[${item.paramTypeName}] `
        : '';
      parts.push(prefix + kv.join(', '));
    }
    return parts.join('; ');
  }

  function resolvePlanCycleLabel(plan, detail) {
    const raw = detail?.dataTimeType ?? plan?.dataTimeType ?? plan?.dataCycle;
    if (raw == null || raw === '') return '';
    const num = Number(raw);
    return Number.isFinite(num) && TM_DATA_CYCLE_LABELS[num] ? TM_DATA_CYCLE_LABELS[num] : '';
  }

  function splitCommaTokens(raw) {
    if (!raw) return [];
    return String(raw).split(/[,，]/).map(s => s.trim()).filter(Boolean);
  }

  function pickConnectorTablesFromFm(fmRec) {
    const subs = Array.isArray(fmRec?.subResultList) ? fmRec.subResultList : [];
    if (!subs.length) return [];
    const enabled = subs.filter(s => s && Number(s.fileMapperSwitch) === 1);
    const chosen = enabled.length ? enabled : subs;
    const seen = new Set();
    const out = [];
    for (const s of chosen) {
      if (!s) continue;
      const cn = s.tableNameCn != null ? String(s.tableNameCn).trim() : '';
      const en = s.tableNameEn != null ? String(s.tableNameEn).trim() : '';
      if (!cn && !en) continue;
      const dedupKey = `${en}::${cn}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      out.push({ cn, en });
    }
    return out;
  }

  function isLoginConnector(connectorName, infoBiz = null) {
    if (/登录/.test(connectorName || '')) return true;
    if (!infoBiz) return false;
    if (/登录/.test(infoBiz.connectorModule || '')) return true;
    if (Array.isArray(infoBiz.tagList) && infoBiz.tagList.some(t => /登录/.test(t?.tagName || ''))) {
      return true;
    }
    return false;
  }

  function pickTablesFromConnectorInfo(infoBiz) {
    if (!infoBiz) return [];
    const clean = v => String(v || '').split(';').map(s => s.trim()).filter(s => s && s !== '-');
    const cns = clean(infoBiz.reportName);
    const ens = clean(infoBiz.reportTableName);
    const len = Math.max(cns.length, ens.length);
    const out = [];
    const seen = new Set();
    for (let i = 0; i < len; i++) {
      const cn = cns[i] || '';
      const en = ens[i] || '';
      if (!cn && !en) continue;
      const key = `${en}::${cn}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ cn, en });
    }
    return out;
  }

  async function fetchPlanRunCounts(plans, signal, onProgress) {
    const targetPlanIds = new Set(plans.map(p => String(p.id).trim()).filter(Boolean));
    const counts = new Map();
    const seenOrderUuids = new Set();
    let failedCount = 0;

    const tallyRecords = (records, onlyPlanId = '') => {
      for (const rec of records) {
        if (!rec || rec.planId == null) continue;
        const pid = String(rec.planId).trim();
        if (!pid) continue;
        if (onlyPlanId ? pid !== onlyPlanId : !targetPlanIds.has(pid)) continue;
        const orderUuid = rec.exeOrderUuid != null ? String(rec.exeOrderUuid).trim() : '';
        if (orderUuid) {
          if (seenOrderUuids.has(orderUuid)) continue;
          seenOrderUuids.add(orderUuid);
        }
        counts.set(pid, (counts.get(pid) || 0) + 1);
      }
    };

    // 小范围（<=5 条计划且均有真实计划名）按 jobName 精准过滤并仅统计本计划 planId，避免全量翻页及子串名重复累计
    if (plans.length <= 5 && plans.every(p => p.jobName)) {
      let done = 0;
      await runWithConcurrency(plans, TM_EXE_CONCURRENCY, async plan => {
        if (signal?.aborted) return;
        const pid = String(plan.id).trim();
        try {
          const { records } = await fetchPagedPortalList('/exeOrder/record/new', {
            dateQuery: '0',
            jobName: plan.jobName,
            industryProducts: '1'
          }, { pageSize: TM_EXE_PAGE_SIZE, signal });
          if (!counts.has(pid)) counts.set(pid, 0);
          tallyRecords(records, pid);
        } catch (err) {
          if (signal?.aborted) return;
          failedCount++;
          console.warn(LOG_TAG, `[在用连接器导出] 计划运行记录拉取失败 jobName=${plan.jobName}:`, err);
        }
        done++;
        onProgress?.({ done, total: plans.length, unit: '计划' });
      }, signal);
      return { counts, failedCount, failedUnit: '计划' };
    }

    const fetchExePage = async pageNo => {
      let lastErr = 'empty bizData';
      for (let attempt = 0; attempt < 2; attempt++) {
        if (signal?.aborted) return { biz: null, err: 'aborted' };
        try {
          const res = await portalPost('/exeOrder/record/new', {
            pageNo,
            pageSize: TM_EXE_PAGE_SIZE,
            dateQuery: '0',
            industryProducts: '1'
          }, { signal });
          if (res && String(res.code) === '10000' && res.bizData) return { biz: res.bizData, err: null };
          lastErr = (res && (res.msg || res.subMsg || `code=${res.code}`)) || 'empty bizData';
        } catch (err) {
          if (signal?.aborted) return { biz: null, err: 'aborted' };
          lastErr = err?.message || String(err);
        }
        if (attempt === 0) await sleep(REQUEST_INTERVAL_MS);
      }
      return { biz: null, err: lastErr };
    };

    const firstRes = await fetchExePage(1);
    if (signal?.aborted) throw new Error('已取消导出');
    const firstBiz = firstRes.biz;
    if (!firstBiz) {
      failedCount++;
      console.warn(LOG_TAG, '[在用连接器导出] 全量执行记录第 1 页拉取失败:', firstRes.err);
      return { counts, failedCount, failedUnit: '页' };
    }
    tallyRecords(Array.isArray(firstBiz.records) ? firstBiz.records : []);

    let totalPages = parseInt(firstBiz.pages, 10);
    if (!Number.isFinite(totalPages) || totalPages < 1) {
      const totalNum = parseInt(firstBiz.total, 10);
      const actualSize = parseInt(firstBiz.size, 10);
      const effectivePageSize = Number.isFinite(actualSize) && actualSize > 0 ? actualSize : TM_EXE_PAGE_SIZE;
      totalPages = Number.isFinite(totalNum) && totalNum > 0
        ? Math.max(1, Math.ceil(totalNum / effectivePageSize))
        : 1;
    }

    let donePages = 1;
    onProgress?.({ done: donePages, total: totalPages, unit: '页', totalRecords: firstBiz.total || '' });

    if (totalPages > 1) {
      const pageNos = [];
      for (let p = 2; p <= totalPages; p++) pageNos.push(p);
      let lastUiAt = 0;
      let lastLogAt = Date.now();

      await runWithConcurrency(pageNos, TM_EXE_CONCURRENCY, async pageNo => {
        if (signal?.aborted) return;
        const pageRes = await fetchExePage(pageNo);
        if (signal?.aborted) return;
        if (pageRes.biz) {
          tallyRecords(Array.isArray(pageRes.biz.records) ? pageRes.biz.records : []);
        } else {
          failedCount++;
          if (failedCount <= 3) console.warn(LOG_TAG, `[在用连接器导出] 执行记录分页失败 pageNo=${pageNo}:`, pageRes.err);
        }
        donePages++;
        const now = Date.now();
        if (donePages === totalPages || now - lastUiAt >= TM_PROGRESS_UI_MIN_MS) {
          lastUiAt = now;
          onProgress?.({ done: donePages, total: totalPages, unit: '页', totalRecords: firstBiz.total || '' });
        }
        if (donePages === totalPages || now - lastLogAt >= TM_PROGRESS_LOG_MIN_MS) {
          lastLogAt = now;
          console.log(LOG_TAG, `[在用连接器导出] 运行记录进度 ${donePages}/${totalPages} 页`);
        }
      }, signal);
    }

    return { counts, failedCount, failedUnit: '页' };
  }

  async function executeConnectorExport({ scope, settings, signal, onProgress }) {
    const startedAt = Date.now();
    const selectedColSet = new Set(['connectorName', ...(settings.cols || [])]);
    const activeCols = TM_COLUMNS.filter(c => selectedColSet.has(c.key));
    const includeOverview = Boolean(settings.overview);
    const needsStores = activeCols.some(c => c.needsStores);
    const needsTables = includeOverview || activeCols.some(c => c.needsTables);
    const needsRunCount = activeCols.some(c => c.needsRunCount);

    console.log(LOG_TAG, '[在用连接器导出] 开始', {
      scope: {
        baseJobType: scope.baseJobType,
        includeDisabled: scope.includeDisabled,
        includeOtherType: scope.includeOtherType,
        selectedOnly: scope.selectedOnly,
        checkedCount: scope.checkedIds.length
      },
      cols: activeCols.map(c => c.label),
      includeOverview,
      needsStores,
      needsTables,
      needsRunCount
    });

    onProgress(5, '正在获取租户与平台字典…', '读取当前登录租户信息');

    const [userRes, dictRes] = await Promise.all([
      portalPost('/frameWorkPortal/uc/user/1.0.0/get-user-info', {}, { signal }).catch(() => null),
      portalPost('/frameWorkPortal/uc/uc/1.0.0/sys/dict', {
        dictType: 'qymall-channel-platform',
        industryProducts: ['1']
      }, { signal }).catch(() => null)
    ]);
    if (signal?.aborted) throw new Error('已取消导出');

    const userBiz = String(userRes?.code) === '10000' ? userRes.bizData : null;
    const tenantName = (userBiz?.tenantName && String(userBiz.tenantName).trim()) || parseTenantFromTitle();
    const { channelMap, platformMap } = buildChannelPlatformMaps(String(dictRes?.code) === '10000' ? dictRes.bizData : null);

    // 1. 确定要扫描的计划列表
    const jobTypes = [scope.baseJobType];
    if (scope.includeOtherType) {
      if (scope.baseJobType === '1') jobTypes.push('3');
      else if (scope.baseJobType === '3') jobTypes.push('1');
      else jobTypes.push('1', '3');
    }

    onProgress(10, '正在拉取计划列表…', `范围：${jobTypes.map(t => TM_JOB_TYPE_LABELS[t] || t).join(' + ')}`);

    const planMap = new Map();
    const checkedSet = new Set(scope.checkedIds || []);

    for (const jt of jobTypes) {
      if (signal?.aborted) throw new Error('已取消导出');
      const body = { jobName: '', jobType: jt, industryProducts: ['1'] };
      // planStatus 仅是响应字段、不作请求参数（接口汇总与兼容核验.md 11.2），启停过滤由下方 rec.planStatus 客户端承担

      const { records } = await fetchPagedPortalList('/schedule/page', body, {
        pageSize: 500,
        signal,
        onPage: (p, tp, loaded, total) => {
          onProgress(12, `正在拉取${TM_JOB_TYPE_LABELS[jt] || ''}列表 (${p}/${tp})…`, `已获取 ${loaded} / ${total} 条`);
        }
      });

      for (const rec of records) {
        if (!rec || rec.id == null) continue;
        const pid = String(rec.id).trim();
        if (!pid) continue;
        if (scope.selectedOnly && !checkedSet.has(pid)) continue;
        if (!scope.includeDisabled && !scope.selectedOnly && !rec.planStatus) continue;
        if (!planMap.has(pid)) planMap.set(pid, rec);
      }
    }

    if (scope.selectedOnly) {
      for (const pid of checkedSet) {
        if (!planMap.has(pid)) planMap.set(pid, { id: pid, jobName: '' });
      }
    }

    const plans = Array.from(planMap.values());
    console.log(LOG_TAG, '[在用连接器导出] 计划清单就绪', { totalPlans: plans.length });
    if (!plans.length) {
      throw new Error('当前筛选范围内没有可导出的计划');
    }

    // 2. 可选并行拉取 store-account 与 file_mapper（仅当选中了依赖列时请求）
    const storePromise = needsStores
      ? fetchPagedPortalList('/store-account/page', { accountType: 1 }, { pageSize: 500, signal })
        .catch(err => { console.warn(LOG_TAG, '[在用连接器导出] 店铺账号列表拉取失败，将回退计划店铺名:', err); return { records: [] }; })
      : Promise.resolve({ records: [] });

    const fmPromise = needsTables
      ? fetchPagedPortalList('/file_mapper/list', { connectorName: '', tableNameEnOrCn: '', industryProducts: '1' }, { pageSize: 500, signal })
        .catch(err => { console.warn(LOG_TAG, '[在用连接器导出] file_mapper/list 拉取失败:', err); return { records: [] }; })
      : Promise.resolve({ records: [] });

    // 3. 拉取每个计划的 job/detail（映射计划 -> 连接器）
    const detailResults = new Array(plans.length);
    let doneCount = 0;
    let failedPlans = 0;
    let lastUiAt = 0;
    let lastLogAt = Date.now();

    const reportDetailProgress = force => {
      const now = Date.now();
      if (!force && now - lastUiAt < TM_PROGRESS_UI_MIN_MS) return;
      lastUiAt = now;
      const pct = 15 + Math.round((doneCount / plans.length) * (needsRunCount ? 45 : 65));
      onProgress(
        pct,
        `正在解析计划明细 ${doneCount} / ${plans.length}…`,
        `并发 ${TM_DETAIL_CONCURRENCY}${failedPlans ? ` · 失败 ${failedPlans} 条` : ''}`
      );
      if (force || now - lastLogAt >= TM_PROGRESS_LOG_MIN_MS) {
        lastLogAt = now;
        const pctRaw = Math.round((doneCount / plans.length) * 100);
        console.log(LOG_TAG, `[在用连接器导出] 明细进度 ${doneCount}/${plans.length} (${pctRaw}%)`);
      }
    };

    reportDetailProgress(true);

    await runWithConcurrency(plans, TM_DETAIL_CONCURRENCY, async (plan, idx) => {
      if (signal?.aborted) return;
      const pid = String(plan.id).trim();
      let detail = null;
      let lastErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (signal?.aborted) return;
        try {
          const res = await portalPost('/job/detail', { id: pid }, { signal, withMenuCode: true });
          if (res && String(res.code) === '10000' && res.bizData) {
            detail = res.bizData;
            break;
          }
          lastErr = (res && (res.msg || res.subMsg || `code=${res.code}`)) || 'empty bizData';
        } catch (err) {
          if (signal?.aborted) return;
          lastErr = err?.message || String(err);
          if (attempt === 0) await sleep(120);
        }
      }
      if (!detail) {
        failedPlans++;
        if (failedPlans <= 3) console.warn(LOG_TAG, `[在用连接器导出] 计划明细拉取失败 id=${pid}:`, lastErr);
      }
      detailResults[idx] = detail;
      doneCount++;
      reportDetailProgress(doneCount === plans.length);
    }, signal);

    if (signal?.aborted) throw new Error('已取消导出');

    // 4. 可选拉取全部历史执行记录统计每个计划累计运行次数（不管状态）
    let planRunCounts = new Map();
    let exeFailedPages = 0;
    let exeFailedUnit = '页';
    if (needsRunCount) {
      onProgress(62, '正在拉取全部历史执行记录…', '统计各计划累计运行次数（含全部状态）');
      const runCountPlans = plans.map((p, i) => ({
        id: p.id,
        jobName: (detailResults[i]?.jobName || p.jobName || '').trim()
      }));
      const runRes = await fetchPlanRunCounts(runCountPlans, signal, ({ done, total, unit, totalRecords }) => {
        const pct = 62 + Math.round((done / Math.max(1, total)) * 24);
        const unitLabel = unit === '计划' ? ' 个计划' : ' 页';
        const hintText = totalRecords ? ` · 历史总记录 ${totalRecords} 条` : '';
        onProgress(pct, `正在统计累计运行次数 (${done}/${total}${unitLabel})…`, `并发 ${TM_EXE_CONCURRENCY}${hintText}`);
      });
      planRunCounts = runRes.counts;
      exeFailedPages = runRes.failedCount;
      exeFailedUnit = runRes.failedUnit;
    }

    if (signal?.aborted) throw new Error('已取消导出');

    onProgress(88, '正在等待表与店铺映射完成…', '整理连接器聚合关系');
    const [storeRes, fmRes] = await Promise.all([storePromise, fmPromise]);
    if (signal?.aborted) throw new Error('已取消导出');

    // 4. 构建店铺 ID -> 店铺名 映射
    const storeNameById = new Map();
    for (const s of (storeRes?.records || [])) {
      if (!s || s.id == null) continue;
      const sid = String(s.id).trim();
      const sname = s.storeName != null ? String(s.storeName).trim() : '';
      if (sid && sname) storeNameById.set(sid, sname);
    }

    // 5. 构建 file_mapper 连接器索引
    const fmById = new Map();
    const fmByName = new Map();
    for (const fm of (fmRes?.records || [])) {
      if (!fm) continue;
      const fid = fm.id != null ? String(fm.id).trim() : '';
      const fname = fm.connectorName != null ? String(fm.connectorName).trim() : '';
      if (fid && !fmById.has(fid)) fmById.set(fid, fm);
      if (fname && !fmByName.has(fname)) fmByName.set(fname, fm);
    }

    // 6. 聚合连接器维度数据
    const connMap = new Map();
    const totalDistinctPlans = new Set();
    const totalDistinctStoreKeys = new Set();
    const matchedFmRecordKeys = new Set();

    for (let i = 0; i < plans.length; i++) {
      const plan = plans[i];
      const detail = detailResults[i];
      if (!detail) continue;

      const planId = String(plan.id).trim();
      const planName = (detail.jobName || plan.jobName || `计划_${planId}`).trim();
      const cycleLabel = resolvePlanCycleLabel(plan, detail);

      const rawChannel = (detail.channel ?? plan.channel ?? '').toString().trim();
      const rawPlatform = (detail.platform ?? plan.platform ?? '').toString().trim();
      const platformType = (plan.platformTypeName || detail.platformTypeName || channelMap.get(rawChannel) || rawChannel || '').trim();
      const platformName = (plan.platformName || detail.platformName || platformMap.get(rawPlatform) || rawPlatform || '').trim();

      const bots = splitCommaTokens(plan.botName || detail.botName || '');
      const storeIds = (Array.isArray(detail.storeIdList) ? detail.storeIdList : [])
        .map(s => (s && s.id != null ? String(s.id).trim() : ''))
        .filter(Boolean);
      const fallbackStoreNames = splitCommaTokens(plan.storeName);

      // 计算当前计划解析出的店铺名列表（优先按 19 位 ID 从 store-account 反查，缺失再回退 plan.storeName）
      let planResolvedStoreNames = [];
      if (needsStores) {
        if (storeIds.length) {
          const allMatched = storeIds.every(sid => storeNameById.has(sid));
          if (allMatched) {
            planResolvedStoreNames = storeIds.map(sid => storeNameById.get(sid));
          } else if (storeIds.length === 1 && plan.storeName) {
            planResolvedStoreNames = [String(plan.storeName).trim()];
          } else if (fallbackStoreNames.length) {
            planResolvedStoreNames = fallbackStoreNames;
          } else {
            planResolvedStoreNames = storeIds.map(sid => storeNameById.get(sid) || `ID:${sid}`);
          }
        } else {
          planResolvedStoreNames = fallbackStoreNames;
        }
      }

      const connectors = Array.isArray(detail.connectorList) ? detail.connectorList : [];
      if (!connectors.length) continue;
      totalDistinctPlans.add(planId);

      for (const sid of storeIds) totalDistinctStoreKeys.add(`id:${sid}`);
      if (!storeIds.length) {
        for (const sn of fallbackStoreNames) totalDistinctStoreKeys.add(`name:${sn}`);
      }

      for (const c of connectors) {
        if (!c) continue;
        const connectorId = c.connectorId != null ? String(c.connectorId).trim() : '';
        const connectorCode = c.connectorCode != null ? String(c.connectorCode).trim() : '';
        const connectorName = c.connectorName != null ? String(c.connectorName).trim() : '';
        if (!connectorId && !connectorName) continue;

        const key = connectorId ? `id:${connectorId}` : `name:${connectorName}`;
        let entry = connMap.get(key);
        if (!entry) {
          entry = {
            key,
            connectorId,
            connectorCode,
            connectorName: connectorName || connectorCode || connectorId,
            isLogin: isLoginConnector(connectorName),
            platformType,
            platformName,
            planIds: new Set(),
            planNames: new Set(),
            storeIds: new Set(),
            fallbackStoreNames: new Set(),
            resolvedStoreNames: new Set(),
            cycles: new Set(),
            bots: new Set(),
            customParams: new Set(),
            tables: []
          };
          connMap.set(key, entry);
        }

        if (!entry.platformType && platformType) entry.platformType = platformType;
        if (!entry.platformName && platformName) entry.platformName = platformName;
        if (!entry.connectorCode && connectorCode) entry.connectorCode = connectorCode;

        entry.planIds.add(planId);
        entry.planNames.add(planName);
        if (cycleLabel) entry.cycles.add(cycleLabel);
        for (const b of bots) entry.bots.add(b);
        const paramSummary = formatCustomParamSummary(c);
        if (paramSummary) entry.customParams.add(paramSummary);

        for (const sid of storeIds) entry.storeIds.add(sid);
        if (!storeIds.length) {
          for (const sn of fallbackStoreNames) entry.fallbackStoreNames.add(sn);
        }
        for (const sn of planResolvedStoreNames) entry.resolvedStoreNames.add(sn);
      }
    }

    const entries = Array.from(connMap.values());

    // 7. 补齐表名映射（file_mapper/list 优先，缺失者按 connector/info 兜底）
    if (needsTables && entries.length) {
      const missingInfoEntries = [];
      for (const entry of entries) {
        const fm = (entry.connectorId && fmById.get(entry.connectorId)) || fmByName.get(entry.connectorName);
        if (fm) {
          if (fm.id != null) matchedFmRecordKeys.add(`id:${String(fm.id).trim()}`);
          if (fm.connectorName) matchedFmRecordKeys.add(`name:${String(fm.connectorName).trim()}`);
          entry.tables = pickConnectorTablesFromFm(fm);
        }
        if (!entry.tables.length && entry.connectorId) {
          missingInfoEntries.push(entry);
        }
      }

      if (missingInfoEntries.length) {
        onProgress(89, `正在补充 ${missingInfoEntries.length} 个连接器的表名定义…`, '调用 connector/info 兜底');
        await runWithConcurrency(missingInfoEntries, TM_DETAIL_CONCURRENCY, async entry => {
          if (signal?.aborted) return;
          try {
            const infoRes = await portalPost('/connector/info', { id: entry.connectorId }, { signal });
            if (infoRes && String(infoRes.code) === '10000' && infoRes.bizData) {
              if (isLoginConnector(entry.connectorName, infoRes.bizData)) entry.isLogin = true;
              entry.tables = pickTablesFromConnectorInfo(infoRes.bizData);
            }
          } catch (_) { /* ignore */ }
        }, signal);
      }
    }

    if (signal?.aborted) throw new Error('已取消导出');

    // 8. 排序：平台类型 -> 平台名称 -> 连接器名
    entries.sort((a, b) =>
      a.platformType.localeCompare(b.platformType, 'zh-Hans-CN')
      || a.platformName.localeCompare(b.platformName, 'zh-Hans-CN')
      || a.connectorName.localeCompare(b.connectorName, 'zh-Hans-CN')
    );

    onProgress(95, '正在生成 Excel 工作簿…', `共 ${entries.length} 个在用连接器`);

    const getStoreCount = entry => (entry.storeIds.size ? entry.storeIds.size : entry.fallbackStoreNames.size);
    const getRunCount = entry => Array.from(entry.planIds).reduce((sum, pid) => sum + (planRunCounts.get(pid) || 0), 0);
    const totalPlanRunCount = Array.from(totalDistinctPlans).reduce((sum, pid) => sum + (planRunCounts.get(pid) || 0), 0);
    const colGetters = {
      connectorName: e => e.connectorName,
      platformType: e => e.platformType,
      platformName: e => e.platformName,
      dataCycles: e => Array.from(e.cycles).join(', '),
      planCount: e => e.planIds.size,
      runCount: e => getRunCount(e),
      storeCount: e => getStoreCount(e),
      tableCount: e => e.tables.length,
      planNames: e => Array.from(e.planNames).join(', '),
      storeNames: e => Array.from(e.resolvedStoreNames).join(', '),
      tableNamesCn: e => e.tables.map(t => t.cn || t.en).filter(Boolean).join('\n'),
      tableNamesEn: e => e.tables.map(t => t.en || t.cn).filter(Boolean).join('\n'),
      botNames: e => Array.from(e.bots).join(', '),
      customParams: e => Array.from(e.customParams).join('\n'),
      connectorCode: e => e.connectorCode,
      connectorId: e => e.connectorId
    };

    const usedSheetNames = new Set();
    const mainHeaders = activeCols.map(c => c.label);
    const mainWidths = activeCols.map(c => c.width);
    const mainNumCols = new Set();
    activeCols.forEach((c, idx) => { if (c.numeric) mainNumCols.add(idx); });
    const mainRows = entries.map(e => activeCols.map(c => colGetters[c.key](e)));

    const sheets = [{
      name: uniqueSheetName('在用连接器', usedSheetNames),
      table: {
        headers: mainHeaders,
        colWidths: mainWidths,
        rows: mainRows,
        numCols: mainNumCols,
        freezeHeader: true,
        autoFilter: true,
        tabSelected: true
      }
    }];

    const billableEntries = entries.filter(e => !e.isLogin);
    const loginEntries = entries.filter(e => e.isLogin);

    // 第 2 个 Sheet：概览与闲置连接器
    let idleCount = 0;
    if (includeOverview) {
      const idleRecords = (fmRes?.records || []).filter(fm => {
        if (!fm) return false;
        const fid = fm.id != null ? `id:${String(fm.id).trim()}` : '';
        const fname = fm.connectorName ? `name:${String(fm.connectorName).trim()}` : '';
        return !(fid && matchedFmRecordKeys.has(fid)) && !(fname && matchedFmRecordKeys.has(fname));
      });
      idleCount = idleRecords.length;

      const platformStats = new Map();
      for (const e of billableEntries) {
        const pKey = `${e.platformType}::${e.platformName}`;
        let st = platformStats.get(pKey);
        if (!st) {
          st = {
            platformType: e.platformType || '-',
            platformName: e.platformName || '-',
            connectorCount: 0,
            planIds: new Set(),
            storeKeys: new Set()
          };
          platformStats.set(pKey, st);
        }
        st.connectorCount++;
        for (const pid of e.planIds) st.planIds.add(pid);
        for (const sid of e.storeIds) st.storeKeys.add(`id:${sid}`);
        if (!e.storeIds.size) {
          for (const sn of e.fallbackStoreNames) st.storeKeys.add(`name:${sn}`);
        }
      }
      const platformRows = Array.from(platformStats.values()).sort((a, b) =>
        a.platformType.localeCompare(b.platformType, 'zh-Hans-CN')
        || a.platformName.localeCompare(b.platformName, 'zh-Hans-CN')
      );

      const authUsageText = (userBiz?.useConnCount != null && userBiz?.authConnCount != null)
        ? `${userBiz.useConnCount} / ${userBiz.authConnCount}`
        : '-';
      const scopeDesc = [
        jobTypes.map(t => TM_JOB_TYPE_LABELS[t] || t).join(' + '),
        scope.includeDisabled ? '含已停用' : '仅启用',
        scope.selectedOnly ? `仅勾选(${checkedSet.size})` : '全量'
      ].join(' · ');

      const overviewRows = [];
      const headerRows = new Set();
      const pushHeader = row => { headerRows.add(overviewRows.length); overviewRows.push(row); };

      pushHeader(['导出概览指标', '数值 / 说明']);
      overviewRows.push(['租户名称', tenantName]);
      overviewRows.push(['导出日期', formatIsoDate()]);
      overviewRows.push(['扫描范围', scopeDesc]);
      overviewRows.push(['租户授权用量（已用/上限）', authUsageText]);
      overviewRows.push(['扫描计划总数', plans.length]);
      overviewRows.push(['关联计划数（含连接器）', totalDistinctPlans.size]);
      if (needsRunCount) overviewRows.push(['关联计划累计运行总次数（全历史）', totalPlanRunCount]);
      overviewRows.push(['在用连接器数（计入额度，不含登录）', billableEntries.length]);
      overviewRows.push(['赠送登录连接器数（不计额度）', loginEntries.length]);
      overviewRows.push(['在用连接器合计（含登录）', entries.length]);
      overviewRows.push(['关联店铺数（去重）', totalDistinctStoreKeys.size]);
      overviewRows.push(['数据中心已配置连接器数', (fmRes?.records || []).length]);
      overviewRows.push(['数据中心闲置连接器数', idleCount]);
      if (failedPlans > 0) overviewRows.push(['明细拉取失败计划数', failedPlans]);
      if (exeFailedPages > 0) {
        overviewRows.push([exeFailedUnit === '计划' ? '运行记录拉取失败计划数' : '运行记录分页失败数', exeFailedPages]);
      }

      overviewRows.push([]);
      pushHeader(['平台类型', '平台名称', '在用连接器数(不含登录)', '关联计划数(去重)', '关联店铺数(去重)']);
      for (const st of platformRows) {
        overviewRows.push([st.platformType, st.platformName, st.connectorCount, st.planIds.size, st.storeKeys.size]);
      }

      overviewRows.push([]);
      pushHeader(['闲置连接器名', '平台类型', '平台名称', '连接器ID', '启用中文表名', '启用英文表名']);
      const sortedIdle = [...idleRecords].sort((a, b) =>
        String(a.channel || '').localeCompare(String(b.channel || ''), 'zh-Hans-CN')
        || String(a.platform || '').localeCompare(String(b.platform || ''), 'zh-Hans-CN')
        || String(a.connectorName || '').localeCompare(String(b.connectorName || ''), 'zh-Hans-CN')
      );
      for (const fm of sortedIdle) {
        const tabs = pickConnectorTablesFromFm(fm);
        overviewRows.push([
          fm.connectorName || '',
          channelMap.get(String(fm.channel || '').trim()) || fm.channel || '',
          platformMap.get(String(fm.platform || '').trim()) || fm.platform || '',
          fm.id != null ? String(fm.id) : '',
          tabs.map(t => t.cn || t.en).filter(Boolean).join('\n'),
          tabs.map(t => t.en || t.cn).filter(Boolean).join('\n')
        ]);
      }
      if (!sortedIdle.length) {
        overviewRows.push(['（当前数据中心已配置连接器均在本次扫描计划中使用）', '-', '-', '-', '-', '-']);
      }

      sheets.push({
        name: uniqueSheetName('概览与闲置连接器', usedSheetNames),
        table: {
          headers: [],
          colWidths: [34, 24, 18, 22, 40, 42],
          rows: overviewRows,
          numCols: new Set([1, 2, 3, 4]),
          headerRows,
          freezeHeader: false,
          autoFilter: false
        }
      });
    }

    const bytes = buildWorkbook(sheets);
    const fileName = `${toFileNamePart(tenantName)}_${formatYmd()}_在用连接器导出.xlsx`;
    downloadXlsx(bytes, fileName);

    const elapsedMs = Date.now() - startedAt;
    const summary = {
      fileName,
      connectors: billableEntries.length,
      loginConnectors: loginEntries.length,
      totalConnectors: entries.length,
      plans: totalDistinctPlans.size,
      totalPlanRunCount: needsRunCount ? totalPlanRunCount : null,
      stores: totalDistinctStoreKeys.size,
      idleCount,
      failedPlans,
      exeFailedPages,
      elapsedMs
    };
    console.log(LOG_TAG, '[在用连接器导出] 完成', summary);
    onProgress(
      100,
      '导出完成',
      `在用连接器 ${billableEntries.length} 个`
      + (loginEntries.length ? `（另含登录 ${loginEntries.length} 个）` : '')
      + ` · 计划 ${totalDistinctPlans.size} 条`
      + (needsRunCount ? ` · 累计运行 ${totalPlanRunCount} 次` : '')
      + ` · 店铺 ${totalDistinctStoreKeys.size} 家`
      + (includeOverview ? ` · 闲置 ${idleCount} 个` : '')
      + (failedPlans ? ` · 明细失败 ${failedPlans} 条` : '')
      + (exeFailedPages ? ` · ${exeFailedUnit === '计划' ? `运行记录失败 ${exeFailedPages} 个计划` : `记录页失败 ${exeFailedPages} 页`}` : '')
      + `（${(elapsedMs / 1000).toFixed(1)}s）`,
      'ok'
    );
    return summary;
  }

  function closeTaskMgmtModal() {
    if (tmRunning && tmAbortController) {
      tmAbortController.abort();
    }
    clearInterval(tmElapsedTimer);
    tmElapsedTimer = null;
    tmRunning = false;
    tmAbortController = null;
    if (tmModalMask) {
      tmModalMask.remove();
      tmModalMask = null;
    }
  }

  function openTaskMgmtDownloadModal(nativeBtn) {
    closeTaskMgmtModal();

    const baseJobType = detectActiveTaskTabType();
    const checkedIds = collectCheckedPlanIds();
    const settings = loadTmSettings();
    let settingsOpen = false;

    const otherTabLabel = baseJobType === '1'
      ? '同时包含实时计划'
      : (baseJobType === '3' ? '同时包含日常计划' : '同时包含日常与实时计划');

    const cbIncludeDisabled = tmEl('input', { type: 'checkbox' });
    const cbIncludeOther = tmEl('input', { type: 'checkbox' });
    const cbSelectedOnly = tmEl('input', { type: 'checkbox', disabled: checkedIds.length === 0 });
    const cbOverview = tmEl('input', { type: 'checkbox', checked: settings.overview });

    const colCheckboxes = new Map();
    const settingsGrid = tmEl('div', { className: 'qsb-tm-settings-grid' });
    for (const col of TM_COLUMNS) {
      const checked = col.required || settings.cols.includes(col.key);
      const cb = tmEl('input', {
        type: 'checkbox',
        checked,
        disabled: Boolean(col.required),
        on: {
          change: () => {
            if (cb.checked) {
              if (!settings.cols.includes(col.key)) settings.cols.push(col.key);
            } else {
              settings.cols = settings.cols.filter(k => k !== col.key);
            }
            saveTmSettings(settings);
            syncSettingsBadge();
          }
        }
      });
      colCheckboxes.set(col.key, cb);
      settingsGrid.appendChild(
        tmEl('label', { className: `qsb-tm-check${col.required ? ' qsb-tm-check--disabled' : ''}` }, [cb, col.label])
      );
    }

    cbOverview.addEventListener('change', () => {
      settings.overview = cbOverview.checked;
      saveTmSettings(settings);
      syncSettingsBadge();
    });

    const settingsBtn = tmEl('button', {
      type: 'button',
      className: 'qsb-tm-link-btn',
      on: {
        click: () => {
          settingsOpen = !settingsOpen;
          settingsPanel.style.display = settingsOpen ? 'block' : 'none';
          if (settingsOpen) settingsBtn.classList.add('qsb-tm-link-btn--active');
          else settingsBtn.classList.remove('qsb-tm-link-btn--active');
        }
      }
    });

    const syncSettingsBadge = () => {
      const count = settings.cols.length;
      settingsBtn.textContent = `⚙ 字段设置（${count}/${TM_COLUMNS.length} 列${settings.overview ? '+概览' : ''}）`;
    };
    syncSettingsBadge();

    const applyPreset = presetKey => {
      const preset = TM_PRESETS[presetKey];
      if (!preset) return;
      settings.cols = [...preset.cols];
      settings.overview = preset.overview;
      for (const [k, cb] of colCheckboxes.entries()) {
        cb.checked = k === 'connectorName' || settings.cols.includes(k);
      }
      cbOverview.checked = settings.overview;
      saveTmSettings(settings);
      syncSettingsBadge();
    };

    const settingsPanel = tmEl('div', { className: 'qsb-tm-settings', style: { display: 'none' } }, [
      settingsGrid,
      tmEl('div', { className: 'qsb-tm-settings-extra' }, [
        tmEl('label', { className: 'qsb-tm-check' }, [cbOverview, '生成「概览与闲置连接器」第 2 个 Sheet']),
        tmEl('div', {
          className: 'qsb-tm-hint',
          text: '说明：计划列表不返回连接器名，拉取计划明细（job/detail）为必需耗时；取消勾选「累计运行次数」可跳过全量历史运行记录拉取，取消勾选「关联店铺」可跳过店铺全量接口，取消勾选表名与概览 Sheet 可跳过数据中心表接口。'
        })
      ])
    ]);

    const progressStageEl = tmEl('span', { text: '准备中…' });
    const progressPctEl = tmEl('span', { text: '0%' });
    const progressBarEl = tmEl('div', { className: 'qsb-tm-progress-bar' });
    const progressSubEl = tmEl('div', { className: 'qsb-tm-progress-sub', text: '' });
    const progressBox = tmEl('div', { className: 'qsb-tm-progress-box', style: { display: 'none' } }, [
      tmEl('div', { className: 'qsb-tm-progress-head' }, [progressStageEl, progressPctEl]),
      tmEl('div', { className: 'qsb-tm-progress-track' }, [progressBarEl]),
      progressSubEl
    ]);

    const nativeExportBtn = tmEl('button', {
      type: 'button',
      className: 'qsb-tm-btn',
      text: '普通导出计划',
      on: {
        click: () => {
          closeTaskMgmtModal();
          tmBypassNativeDownload = true;
          try {
            nativeBtn.click();
          } finally {
            tmBypassNativeDownload = false;
          }
        }
      }
    });

    const connectorExportBtn = tmEl('button', {
      type: 'button',
      className: 'qsb-tm-btn qsb-tm-btn--primary',
      text: '在用连接器导出',
      on: { click: () => startExport() }
    });

    const cancelOrCloseBtn = tmEl('button', {
      type: 'button',
      className: 'qsb-tm-btn',
      text: '关闭',
      on: {
        click: () => {
          if (tmRunning && tmAbortController) {
            tmAbortController.abort();
            console.warn(LOG_TAG, '[在用连接器导出] 用户手动取消');
            progressStageEl.textContent = '正在取消…';
            return;
          }
          closeTaskMgmtModal();
        }
      }
    });

    const setControlsBusy = busy => {
      tmRunning = busy;
      nativeExportBtn.disabled = busy;
      connectorExportBtn.disabled = busy;
      cbIncludeDisabled.disabled = busy;
      cbIncludeOther.disabled = busy;
      cbSelectedOnly.disabled = busy || checkedIds.length === 0;
      if (busy) {
        cancelOrCloseBtn.textContent = '取消导出';
        cancelOrCloseBtn.classList.add('qsb-tm-btn--danger');
      } else {
        cancelOrCloseBtn.textContent = '关闭';
        cancelOrCloseBtn.classList.remove('qsb-tm-btn--danger');
      }
    };

    const startExport = async () => {
      if (tmRunning) return;
      const scope = {
        baseJobType,
        includeDisabled: cbIncludeDisabled.checked,
        includeOtherType: cbIncludeOther.checked,
        selectedOnly: cbSelectedOnly.checked,
        checkedIds
      };
      const exportSettings = { cols: [...settings.cols], overview: settings.overview };

      const controller = new AbortController();
      tmAbortController = controller;
      const startAt = Date.now();
      let lastPct = 0;
      let lastStage = '准备中…';

      const renderProgress = (pct, stage, sub, tone = '') => {
        if (tmAbortController && tmAbortController !== controller) return;
        lastPct = pct;
        lastStage = stage;
        const sec = ((Date.now() - startAt) / 1000).toFixed(1);
        progressStageEl.textContent = stage;
        progressPctEl.textContent = `${pct}% · ${sec}s`;
        progressBarEl.style.width = `${Math.max(0, Math.min(100, pct))}%`;
        if (sub != null) progressSubEl.textContent = sub;
        progressSubEl.className = 'qsb-tm-progress-sub'
          + (tone === 'ok' ? ' qsb-tm-progress-sub--ok' : (tone === 'err' ? ' qsb-tm-progress-sub--err' : ''));
      };

      progressBox.style.display = 'block';
      setControlsBusy(true);
      renderProgress(2, '初始化导出任务…', '按已选字段汇总');

      clearInterval(tmElapsedTimer);
      const elapsedTimer = setInterval(() => {
        if (!tmRunning || tmAbortController !== controller) return;
        const sec = ((Date.now() - startAt) / 1000).toFixed(1);
        progressPctEl.textContent = `${lastPct}% · ${sec}s`;
        progressStageEl.textContent = lastStage;
      }, 500);
      tmElapsedTimer = elapsedTimer;

      try {
        await executeConnectorExport({
          scope,
          settings: exportSettings,
          signal: controller.signal,
          onProgress: renderProgress
        });
      } catch (err) {
        const aborted = controller.signal.aborted || err?.name === 'AbortError' || err?.message === '已取消导出';
        if (aborted) {
          console.warn(LOG_TAG, '[在用连接器导出] 已取消');
          renderProgress(lastPct, '已取消导出', '未生成文件，可调整选项后重试', 'err');
        } else {
          console.warn(LOG_TAG, '[在用连接器导出] 失败:', err);
          renderProgress(lastPct, '导出失败', err?.message || '未知错误', 'err');
        }
      } finally {
        clearInterval(elapsedTimer);
        if (tmElapsedTimer === elapsedTimer) tmElapsedTimer = null;
        if (tmAbortController === controller) {
          tmAbortController = null;
          setControlsBusy(false);
        }
      }
    };

    const modal = tmEl('div', { className: 'qsb-tm-modal' }, [
      tmEl('div', { className: 'qsb-tm-header' }, [
        tmEl('span', { className: 'qsb-tm-title', text: '选择下载方式' }),
        tmEl('button', {
          type: 'button',
          className: 'qsb-tm-close',
          text: '×',
          attrs: { 'aria-label': '关闭' },
          on: { click: closeTaskMgmtModal }
        })
      ]),
      tmEl('div', { className: 'qsb-tm-body' }, [
        tmEl('div', { className: 'qsb-tm-card' }, [
          tmEl('div', { className: 'qsb-tm-card-head' }, [
            tmEl('span', { className: 'qsb-tm-card-title', text: '普通导出计划' }),
            nativeExportBtn
          ]),
          tmEl('div', { className: 'qsb-tm-card-desc', text: '沿用原网页默认导出逻辑（保留当前页面筛选与勾选状态）。' })
        ]),
        tmEl('div', { className: 'qsb-tm-card qsb-tm-card--primary' }, [
          tmEl('div', { className: 'qsb-tm-card-head' }, [
            tmEl('span', { className: 'qsb-tm-card-title', text: '在用连接器导出（Excel）' }),
            connectorExportBtn
          ]),
          tmEl('div', {
            className: 'qsb-tm-card-desc',
            text: '统计在用连接器关联计划、累计运行次数、去重店铺、中英文表名、机器人、参数摘要及闲置清单。'
          }),
          tmEl('div', { className: 'qsb-tm-options' }, [
            tmEl('label', { className: 'qsb-tm-check' }, [cbIncludeDisabled, '包含已停用计划']),
            tmEl('label', { className: 'qsb-tm-check' }, [cbIncludeOther, otherTabLabel]),
            tmEl('label', { className: `qsb-tm-check${checkedIds.length === 0 ? ' qsb-tm-check--disabled' : ''}` }, [
              cbSelectedOnly,
              `仅当前列表已勾选计划（${checkedIds.length} 条）`
            ])
          ]),
          tmEl('div', { className: 'qsb-tm-toolbar' }, [
            settingsBtn,
            tmEl('div', { className: 'qsb-tm-presets' }, [
              tmEl('button', { type: 'button', className: 'qsb-tm-link-btn', text: '完整', on: { click: () => applyPreset('full') } }),
              tmEl('button', { type: 'button', className: 'qsb-tm-link-btn', text: '精简', on: { click: () => applyPreset('compact') } }),
              tmEl('button', { type: 'button', className: 'qsb-tm-link-btn', text: '仅次数', on: { click: () => applyPreset('counts') } })
            ])
          ]),
          settingsPanel
        ]),
        progressBox
      ]),
      tmEl('div', { className: 'qsb-tm-footer' }, [
        tmEl('div', { className: 'qsb-tm-footer-right' }, [cancelOrCloseBtn])
      ])
    ]);

    tmModalMask = tmEl('div', {
      className: 'qsb-tm-mask',
      on: {
        click: e => {
          if (e.target === tmModalMask && !tmRunning) closeTaskMgmtModal();
        }
      }
    }, [modal]);

    document.body.appendChild(tmModalMask);
  }

  function onTaskMgmtClick(e) {
    if (!isTaskManagementActive()) return;
    const btn = findToolbarDownloadBtn(e.target);
    if (!btn) return;
    if (tmBypassNativeDownload) {
      tmBypassNativeDownload = false;
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation?.();
    openTaskMgmtDownloadModal(btn);
  }

  registerPage({
    name: 'taskManagement',
    route: TASK_MANAGEMENT_ROUTE,
    isUiPresent: state => Boolean(state?.tmReady),
    setup(state) {
      if (!state.tmReady) {
        state.tmReady = true;
        if (!tmClickBound) {
          document.addEventListener('click', onTaskMgmtClick, true);
          tmClickBound = true;
        }
        console.log(LOG_TAG, '计划管理：下载拦截与「在用连接器导出」已就绪');
      }
    },
    teardown(state) {
      state.tmReady = false;
      tmBypassNativeDownload = false;
      closeTaskMgmtModal();
      if (tmClickBound) {
        document.removeEventListener('click', onTaskMgmtClick, true);
        tmClickBound = false;
      }
    }
  });

  // ═══════════════════════════════════════════════════════════════
  // 功能 6：门户信封按钮（工单历史面板）与反馈按钮。全局一次性组件：
  // 内核 matchPage() 首个命中且仅单激活页，Header 图标必须跨页常驻，
  // 因此不走 registerPage，自管幂等挂载（MutationObserver 抗 SPA 重渲染）。
  // ═══════════════════════════════════════════════════════════════
  const TICKET_INBOX_BTN_ID = 'qsb-ticket-inbox-btn';
  const FEEDBACK_BTN_ID = 'qsb-feedback-btn';
  const FEEDBACK_FORM_URL = 'https://vcnqg4onvmmf.feishu.cn/share/base/form/shrcnImjab6eRQbiLypRNhz9ogh';
  const FEEDBACK_MODULE_ROUTES = [
    [TASK_EXECUTE_ROUTE, '任务执行记录'],
    [TASK_MANAGEMENT_ROUTE, '计划管理'],
    [DATA_CENTER_ROUTE, '数据中心'],
    [ACCOUNT_STORE_ROUTE, '店铺账号管理'],
  ];
  const TICKET_INBOX_STYLE_ID = 'qsb-ticket-inbox-style';
  const TICKET_INBOX_SILENT_SYNC_MS = 5 * 60 * 1000;
  const TICKET_INBOX_SILENT_POLL_MS = 60 * 1000;
  const TICKET_INBOX_LAST_SYNC_KEY = 'qsb_ticket_last_sync_at_v1';
  let ticketInboxObserver = null;
  let ticketInboxRetryInterval = 0;
  let ticketInboxSilentInterval = 0;
  let ticketInboxSilentSyncing = false;
  let ticketInboxPanel = null;
  let ticketInboxPanelSync = null;   // 同步状态位引用（头部内层，不便反查）
  let ticketInboxPanelLive = null;   // 复制反馈 live region（按钮外）
  let ticketInboxPanelSyncToken = 0;
  const tiCopyTimers = new WeakMap();
  const ticketInboxState = { syncing: false, error: '', errorCode: '', needLogin: false, syncedAt: 0, filter: 'all' };

  const TICKET_INBOX_CSS = `
    #${TICKET_INBOX_BTN_ID}, #${FEEDBACK_BTN_ID} { position:relative; display:inline-flex; align-items:center; }
    #${TICKET_INBOX_BTN_ID} svg, #${FEEDBACK_BTN_ID} svg { width:1em; height:1em; }
    .qsb-ti-badge {
      position:absolute; top:-5px; right:-7px; min-width:16px; height:16px; padding:0 4px;
      border-radius:999px; background:#ff4d4f; color:#fff; font-size:10px; font-weight:600;
      line-height:16px; text-align:center; pointer-events:none; box-shadow:0 0 0 1.5px #fff;
    }
    .qsb-ti-panel {
      position:fixed; z-index:2147483643; width:440px; max-width:calc(100vw - 24px);
      max-height:min(560px, calc(100vh - 76px)); display:flex; flex-direction:column;
      background:#fff; border:1px solid #ececf1; border-radius:10px;
      box-shadow:0 8px 28px rgba(31,35,41,.16);
      font-size:13px; line-height:1.5; color:#333;
      animation:qsb-ti-in .15s ease; overflow:hidden;
    }
    @keyframes qsb-ti-in { from { opacity:0; transform:translateY(-4px); } to { opacity:1; transform:none; } }
    @media (prefers-reduced-motion: reduce) { .qsb-ti-panel { animation:none; } }
    .qsb-ti-head {
      padding:11px 14px; border-bottom:1px solid #f0f0f3;
      display:flex; align-items:center; gap:10px; flex:none;
    }
    .qsb-ti-title { font-weight:600; font-size:14px; flex:none; }
    .qsb-ti-read-all {
      flex:none; padding:2px 8px; border:1px solid #bae0ff; border-radius:4px;
      background:#f0f7ff; color:#1677ff; font-size:12px; line-height:1.4; cursor:pointer;
      transition:background .15s, border-color .15s, color .15s;
    }
    .qsb-ti-read-all:hover:not(:disabled) { background:#e6f4ff; border-color:#69b1ff; }
    .qsb-ti-read-all:disabled {
      color:#bfbfbf; border-color:#f0f0f0; background:#fafafa; cursor:not-allowed;
    }
    .qsb-ti-sync {
      flex:1; min-width:0; display:flex; align-items:center; justify-content:flex-end; gap:6px;
      font-size:12px; color:#999;
    }
    .qsb-ti-sync-txt {
      min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
    }
    .qsb-ti-sync .qsb-ti-act { color:#1677ff; cursor:pointer; flex:none; user-select:none; background:none; border:0; padding:0; font:inherit; }
    .qsb-ti-sync .qsb-ti-act:hover { text-decoration:underline; }
    .qsb-ti-tabs {
      display:flex; align-items:center; gap:14px; padding:0 14px;
      border-bottom:1px solid #f0f0f3; flex:none; overflow-x:auto;
    }
    .qsb-ti-tab {
      position:relative; flex:none; padding:7px 2px; border:0; background:none;
      color:#6b7280; font-size:12px; line-height:1.4; cursor:pointer; white-space:nowrap;
    }
    .qsb-ti-tab:hover { color:#1d2129; }
    .qsb-ti-tab[aria-selected="true"] { color:#1677ff; font-weight:600; }
    .qsb-ti-tab[aria-selected="true"]::after {
      content:""; position:absolute; inset:auto 0 0; border-block-end:2px solid #1677ff;
    }
    .qsb-ti-notice {
      padding:9px 14px; font-size:12px; line-height:1.55; flex:none;
      background:#fff7e6; border-bottom:1px solid #ffe7ba; color:#874d00;
    }
    .qsb-ti-notice strong { display:block; font-weight:600; margin-bottom:2px; color:#ad4e00; }
    .qsb-ti-notice--net { background:#fff2f0; border-bottom-color:#ffccc7; color:#820014; }
    .qsb-ti-notice--net strong { color:#cf1322; }
    .qsb-ti-list { overflow-y:auto; padding:6px 8px 8px; flex:1; min-height:0; }
    .qsb-ti-list::-webkit-scrollbar { width:5px; }
    .qsb-ti-list::-webkit-scrollbar-thumb { background:#d9d9d9; border-radius:4px; }
    .qsb-ti-card { position:relative; border-radius:6px; }
    .qsb-ti-card:hover { background:#f5f7fa; }
    .qsb-ti-card--unread { background:#f6fffe; }
    .qsb-ti-card--unread:hover { background:#edfbfa; }
    .qsb-ti-card--unread .qsb-ti-name { padding-inline-end:52px; }
    .qsb-ti-read {
      position:absolute; top:7px; right:92px; height:20px; padding:0 7px;
      border:1px solid #87e8de; border-radius:4px; background:#e6fffb; color:#08979c;
      font-size:11.5px; line-height:18px; cursor:pointer; white-space:nowrap;
      transition:background .15s, border-color .15s, color .15s;
    }
    .qsb-ti-read:hover { background:#b5f5ec; border-color:#36cfc9; color:#006d75; }
    .qsb-ti-item { display:block; padding:8px 10px; border-radius:6px; color:inherit; text-decoration:none; }
    .qsb-ti-placeholder { color:#c0c4cc; font-weight:400; }
    .qsb-ti-row1 { display:flex; align-items:center; gap:8px; }
    .qsb-ti-name { flex:1; min-width:0; font-weight:600; color:#1d2129;
      white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .qsb-ti-status { display:inline-flex; align-items:center; gap:5px; font-size:12px; flex:none; }
    .qsb-ti-dot { width:8px; height:8px; border-radius:50%; flex:none; background:#bbb; }
    .qsb-ti-row2 { display:flex; align-items:center; gap:8px; margin-top:3px; padding-inline-end:28px; color:#86909c; font-size:12px; }
    .qsb-ti-connector { flex:1; min-width:0;
      white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .qsb-ti-meta { flex:none; font-size:11.5px; color:#9ca3af; max-width:110px;
      white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .qsb-ti-orderno { font-family:ui-monospace,Menlo,Consolas,monospace; flex:none; }
    .qsb-ti-desc { margin-top:3px; color:#6b7280; font-size:12px;
      white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .qsb-ti-copy {
      position:absolute; right:8px; top:30px; min-width:24px; min-height:24px; padding:3px;
      display:inline-flex; align-items:center; justify-content:center;
      border:1px solid #e5e7eb; border-radius:5px; background:#fff; color:#6b7280; cursor:pointer;
      transition:opacity .15s, color .15s, border-color .15s;
    }
    .qsb-ti-copy:hover { color:#1677ff; border-color:#91caff; }
    .qsb-ti-copy[data-copied] { color:#389e0d; border-color:#b7eb8f; background:#f6ffed; opacity:1; }
    .qsb-ti-copy[data-failed] { color:#cf1322; border-color:#ffa39e; background:#fff1f0; opacity:1; }
    .qsb-ti-copy svg { width:13px; height:13px; }
    @media (hover: hover) {
      .qsb-ti-copy { opacity:0; }
      .qsb-ti-card:hover .qsb-ti-copy,
      .qsb-ti-card:focus-within .qsb-ti-copy,
      .qsb-ti-copy:focus-visible,
      .qsb-ti-copy[data-copied],
      .qsb-ti-copy[data-failed] { opacity:1; }
    }
    .qsb-ti-live {
      position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); white-space:nowrap;
    }
    .qsb-ti-empty { padding:34px 0 30px; text-align:center; color:#999; }
    .qsb-ti-empty .qsb-ti-empty-sub { margin-top:5px; font-size:12px; color:#bbb; }
  `;

  function tiSpan(cls, text) {
    const span = document.createElement('span');
    span.className = cls;
    span.textContent = text;
    return span;
  }

  function ensureTicketInboxStyle() {
    if (document.getElementById(TICKET_INBOX_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = TICKET_INBOX_STYLE_ID;
    style.textContent = TICKET_INBOX_CSS;
    document.head.appendChild(style);
  }

  /* 头部右侧图标簇：headerMenu（CSS Modules 哈希类）内、含用户头像下拉的 flex 容器。
     哈希后缀会随发版漂移，统一用 [class*=] 包含匹配。 */
  function findHeaderCluster() {
    const header = document.querySelector('div[class*="headerMenu"]');
    if (!header) return null;
    const trigger = header.querySelector('div[class*="ant-dropdown-trigger"]');
    if (!trigger) return null;
    const cluster = trigger.parentElement;
    if (!cluster || cluster === header || !String(cluster.className || '').includes('flex')) return null;
    return { cluster, trigger };
  }

  function buildInboxButton() {
    const btn = document.createElement('span');
    btn.id = TICKET_INBOX_BTN_ID;
    btn.className = 'anticon text-[#8B909F] hover:text-main-color text-[20px] cursor-pointer';
    btn.setAttribute('data-qsbt-ignore', '1');
    btn.title = '工单历史';
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" '
      + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + '<path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"></path>'
      + '<polyline points="22,6 12,13 2,6"></polyline></svg>';
    btn.addEventListener('click', onInboxBtnClick);
    return btn;
  }

  function updateTicketInboxBadge() {
    const btn = document.getElementById(TICKET_INBOX_BTN_ID);
    if (!btn) return;
    const unreadCount = loadTicketHistory().filter(isTicketUnreadVerifying).length;
    let badge = btn.querySelector('.qsb-ti-badge');
    if (!unreadCount) {
      if (badge) badge.remove();
      if (btn.title !== '工单历史') btn.title = '工单历史';
      return;
    }
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'qsb-ti-badge';
      badge.setAttribute('aria-hidden', 'true');
      btn.appendChild(badge);
    }
    /* 仅在文本/标题真正变化时写入：避免相同 textContent 重建文本节点触发 MutationObserver 自激死循环 */
    const nextText = unreadCount > 99 ? '99+' : String(unreadCount);
    if (badge.textContent !== nextText) badge.textContent = nextText;
    const nextTitle = `工单历史（${unreadCount} 条人工验证中未读）`;
    if (btn.title !== nextTitle) btn.title = nextTitle;
  }

  function detectFeedbackModule(pathname = (typeof location !== 'undefined' ? location.pathname : '')) {
    const path = String(pathname || '');
    for (const [re, label] of FEEDBACK_MODULE_ROUTES) {
      if (re.test(path)) return label;
    }
    return path && path !== '/' ? `取数宝门户 (${path})` : '取数宝门户';
  }

  function formatFeedbackTime(date = new Date()) {
    const d = date instanceof Date ? date : new Date(date);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function buildFeedbackFormUrl({
    pathname = (typeof location !== 'undefined' ? location.pathname : ''),
    nickName = getPortalNickName(),
    version = VERSION,
    now = new Date(),
  } = {}) {
    const pairs = [
      ['prefill_产品类型', '取数宝后台助手'],
      ['hide_产品类型', '1'],
      ['prefill_进度', '待评估'],
      ['hide_进度', '1'],
      ['prefill_版本号', String(version || VERSION)],
      ['hide_版本号', '1'],
      ['prefill_提交时间', formatFeedbackTime(now)],
      ['hide_提交时间', '1'],
      ['prefill_功能模块', detectFeedbackModule(pathname)],
    ];
    const reporter = String(nickName || '').trim();
    if (reporter) pairs.push(['prefill_反馈人', reporter]);
    const qs = pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
    return `${FEEDBACK_FORM_URL}?${qs}`;
  }

  function openFeedbackForm() {
    const url = buildFeedbackFormUrl();
    if (typeof GM_openInTab === 'function') {
      GM_openInTab(url, { active: true, insert: true });
      return url;
    }
    try { pageWin.open?.(url, '_blank', 'noopener,noreferrer'); } catch (_) { }
    return url;
  }

  function buildFeedbackButton() {
    const btn = document.createElement('span');
    btn.id = FEEDBACK_BTN_ID;
    btn.className = 'anticon text-[#8B909F] hover:text-main-color text-[20px] cursor-pointer';
    btn.setAttribute('data-qsbt-ignore', '1');
    btn.setAttribute('role', 'button');
    btn.setAttribute('tabindex', '0');
    btn.setAttribute('aria-label', '问题与需求反馈');
    btn.title = '问题与需求反馈';
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" '
      + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + '<line x1="22" y1="2" x2="11" y2="13"></line>'
      + '<polygon points="22 2 15 22 11 13 2 9 22 2"></polygon></svg>';
    btn.addEventListener('click', e => {
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      openFeedbackForm();
    });
    btn.addEventListener('keydown', e => {
      if (e && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        openFeedbackForm();
      }
    });
    return btn;
  }

  function mountFeedbackButton() {
    const existing = document.getElementById(FEEDBACK_BTN_ID);
    if (!isHeaderBtnEnabled('feedback')) {
      if (existing) existing.remove();
      return;
    }
    if (existing) return;
    const found = findHeaderCluster();
    if (!found) return;
    /* 插到更新说明 / 设置按钮（若有）或用户头像下拉之前，保持 [信封, 反馈, 更新说明, 设置, 头像] 视觉次序 */
    const ref = document.getElementById(CHANGELOG_BTN_ID)
      || document.getElementById(SETTINGS_BTN_ID)
      || found.trigger;
    found.cluster.insertBefore(buildFeedbackButton(), ref);
  }

  function mountTicketInboxButton() {
    const existing = document.getElementById(TICKET_INBOX_BTN_ID);
    if (!isHeaderBtnEnabled('ticketInbox')) {
      if (existing) existing.remove();
      return;
    }
    if (existing) {
      updateTicketInboxBadge();
      return;
    }
    const found = findHeaderCluster();
    if (!found) return;
    /* 插到反馈 / 更新说明 / 设置按钮（若有）或用户头像下拉之前，保持 [信封, 反馈, 更新说明, 设置, 头像] 视觉次序 */
    const ref = document.getElementById(FEEDBACK_BTN_ID)
      || document.getElementById(CHANGELOG_BTN_ID)
      || document.getElementById(SETTINGS_BTN_ID)
      || found.trigger;
    found.cluster.insertBefore(buildInboxButton(), ref);
    updateTicketInboxBadge();
  }

  let headerButtonsMutating = false;

  function hasAllHeaderButtons() {
    const wantInbox = isHeaderBtnEnabled('ticketInbox');
    const wantFb = isHeaderBtnEnabled('feedback');
    const wantCl = isHeaderBtnEnabled('changelog');
    const hasInbox = Boolean(document.getElementById(TICKET_INBOX_BTN_ID));
    const hasFb = Boolean(document.getElementById(FEEDBACK_BTN_ID));
    const hasCl = Boolean(document.getElementById(CHANGELOG_BTN_ID));
    const hasSettings = Boolean(document.getElementById(SETTINGS_BTN_ID));
    return hasSettings
      && (wantInbox ? hasInbox : !hasInbox)
      && (wantFb ? hasFb : !hasFb)
      && (wantCl ? hasCl : !hasCl);
  }

  function mountHeaderButtons() {
    if (headerButtonsMutating) return;
    headerButtonsMutating = true;
    try {
      mountSettingsButton();
      mountChangelogButton();
      mountFeedbackButton();
      mountTicketInboxButton();
    } finally {
      /* 丢弃自身挂载/更新期间产生的 childList 变更，防止观察者自激 */
      if (ticketInboxObserver && typeof ticketInboxObserver.takeRecords === 'function') {
        try { ticketInboxObserver.takeRecords(); } catch (_) { }
      }
      headerButtonsMutating = false;
    }
  }

  function onInboxBtnClick(e) {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    if (settingsDialog) closeSettingsDialog();
    if (ticketInboxPanel) { closeTicketInboxPanel(); return; }
    openTicketInboxPanel();
  }

  function tiSyncStatusText() {
    if (ticketInboxState.syncing) return '同步中…';
    if (ticketInboxState.error) {
      if (ticketInboxState.errorCode === 'OPS_UNREACHABLE') return '未连内网 / 运维不可达';
      if (ticketInboxState.errorCode === 'NEED_LOGIN') return '登录态已失效';
      return ticketInboxState.error;
    }
    if (ticketInboxState.syncedAt) {
      const d = new Date(ticketInboxState.syncedAt);
      const pad = n => String(n).padStart(2, '0');
      return `已同步 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
    const records = loadTicketHistory();
    if (records.length && records.every(isTicketTerminal)) return '全部已完成';
    return '';
  }

  function tiFormatTime(ts) {
    const n = Number(ts);
    if (!n || !Number.isFinite(n)) return '';
    const d = new Date(n);
    const pad = x => String(x).padStart(2, '0');
    const now = new Date();
    const md = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}-${md}`;
  }

  const TI_COPY_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  const TI_CHECK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';

  function tiLegacyCopy(text) {
    const field = document.createElement('textarea');
    field.value = text;
    field.setAttribute('readonly', '');
    field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
    document.body.appendChild(field);
    field.select();
    try { return Boolean(document.execCommand && document.execCommand('copy')); } catch (_) { return false; }
    finally { field.remove(); }
  }

  async function tiCopyOrderNo(btn, orderNo) {
    const text = String(orderNo || '').trim();
    if (!text) return;
    let ok = false;
    try {
      if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        ok = true;
      } else {
        ok = tiLegacyCopy(text);
      }
    } catch (_) {
      ok = tiLegacyCopy(text);
    }
    clearTimeout(tiCopyTimers.get(btn));
    btn.removeAttribute('data-copied');
    btn.removeAttribute('data-failed');
    btn.setAttribute(ok ? 'data-copied' : 'data-failed', '');
    btn.innerHTML = ok ? TI_CHECK_SVG : TI_COPY_SVG;
    btn.title = ok ? `已复制 ${text}` : '复制失败';
    if (ticketInboxPanelLive) {
      ticketInboxPanelLive.textContent = ok ? `已复制工单号 ${text}` : '复制失败';
    }
    tiCopyTimers.set(btn, setTimeout(() => {
      btn.removeAttribute('data-copied');
      btn.removeAttribute('data-failed');
      btn.innerHTML = TI_COPY_SVG;
      btn.title = `复制工单号 ${text}`;
      if (ticketInboxPanelLive) ticketInboxPanelLive.textContent = '';
    }, 1800));
  }

  function tiRenderItem(rec) {
    const meta = TICKET_STATUS_META[rec.status] || null;
    const statusColor = meta ? meta.color : '#bbb';
    const statusLabel = rec.statusName || (meta && meta.label) || (rec.status ? String(rec.status) : '未同步');
    const unreadVerifying = isTicketUnreadVerifying(rec);
    const card = document.createElement('div');
    card.className = 'qsb-ti-card' + (unreadVerifying ? ' qsb-ti-card--unread' : '');
    const item = document.createElement('a');
    item.className = 'qsb-ti-item';
    item.href = ticketDetailUrl(rec.id || rec.orderNo);
    item.target = '_blank';
    item.rel = 'noopener';
    item.title = [rec.title, rec.connectorName, rec.tenantName, rec.handlerName, rec.description].filter(Boolean).join('\n');
    const row1 = document.createElement('div');
    row1.className = 'qsb-ti-row1';
    row1.appendChild(tiSpan('qsb-ti-name' + (rec.title ? '' : ' qsb-ti-placeholder'), rec.title || '（无标题）'));
    const status = tiSpan('qsb-ti-status', statusLabel);
    const dot = tiSpan('qsb-ti-dot', '');
    dot.style.background = statusColor;
    status.insertBefore(dot, status.firstChild);
    row1.appendChild(status);
    const row2 = document.createElement('div');
    row2.className = 'qsb-ti-row2';
    const connText = rec.connectorName || '（无连接器）';
    row2.appendChild(tiSpan('qsb-ti-connector' + (rec.connectorName ? '' : ' qsb-ti-placeholder'), connText));
    const subMeta = [tiFormatTime(rec.createdAt), rec.handlerName || rec.tenantName].filter(Boolean).join(' · ');
    if (subMeta) row2.appendChild(tiSpan('qsb-ti-meta', subMeta));
    row2.appendChild(tiSpan('qsb-ti-orderno', rec.orderNo));
    item.appendChild(row1);
    item.appendChild(row2);
    if (rec.description) item.appendChild(tiSpan('qsb-ti-desc', rec.description));
    card.appendChild(item);
    if (unreadVerifying) {
      const readBtn = document.createElement('button');
      readBtn.type = 'button';
      readBtn.className = 'qsb-ti-read';
      readBtn.textContent = '已读';
      readBtn.setAttribute('aria-label', `标记工单 ${rec.orderNo || rec.title || ''} 为已读`.trim());
      readBtn.title = '标为已读（不再计入小红点）';
      readBtn.addEventListener('click', e => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        if (!markTicketVerifyingRead(rec)) return;
        if (ticketInboxPanelLive) ticketInboxPanelLive.textContent = `已将工单 ${rec.orderNo || rec.title || ''} 标为已读`.trim();
        renderTicketInboxPanel();
      });
      card.appendChild(readBtn);
    }
    if (rec.orderNo) {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'qsb-ti-copy';
      copyBtn.setAttribute('aria-label', `复制工单号 ${rec.orderNo}`);
      copyBtn.title = `复制工单号 ${rec.orderNo}`;
      copyBtn.innerHTML = TI_COPY_SVG;
      copyBtn.addEventListener('click', e => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        tiCopyOrderNo(copyBtn, rec.orderNo);
      });
      card.appendChild(copyBtn);
    }
    return card;
  }

  function tiClearChildren(el) {
    /* textContent='' 在部分测试桩不落子节点语义，统一逐个摘除保证两端一致 */
    Array.from(el.children).forEach(ch => {
      if (typeof ch.remove === 'function') ch.remove();
    });
    el.textContent = '';
  }

  function renderTicketInboxPanel() {
    if (!ticketInboxPanel || !ticketInboxPanelSync) return;
    const listEl = ticketInboxPanel.querySelector('.qsb-ti-list');
    const syncEl = ticketInboxPanelSync;
    if (!listEl) return;
    const records = loadTicketHistory();
    const verifyingCnt = records.filter(isTicketVerifying).length;
    const unreadVerifyingCnt = records.filter(isTicketUnreadVerifying).length;
    const readAllBtn = ticketInboxPanel.querySelector('.qsb-ti-read-all');
    if (readAllBtn) {
      readAllBtn.hidden = !records.length;
      readAllBtn.disabled = !unreadVerifyingCnt;
      readAllBtn.title = unreadVerifyingCnt
        ? `将 ${unreadVerifyingCnt} 条未读人工验证中工单标为已读`
        : '暂无未读的人工验证中工单';
    }
    tiClearChildren(syncEl);
    const syncText = tiSyncStatusText();
    if (syncText) syncEl.appendChild(tiSpan('qsb-ti-sync-txt', syncText));
    if (ticketInboxState.error) {
      const act = document.createElement('button');
      act.type = 'button';
      act.className = 'qsb-ti-act';
      act.textContent = ticketInboxState.needLogin ? '打开运维系统' : '重试';
      act.addEventListener('click', () => {
        if (ticketInboxState.needLogin) {
          ticketInboxState.error = '';
          ticketInboxState.errorCode = '';
          ticketInboxState.needLogin = false;
          renderTicketInboxPanel();
          openOpsSyncTab();
        } else {
          syncTicketInboxStatuses({ force: true });
        }
      });
      syncEl.appendChild(act);
    } else if (!ticketInboxState.syncing && records.length) {
      const refreshBtn = document.createElement('button');
      refreshBtn.type = 'button';
      refreshBtn.className = 'qsb-ti-act';
      refreshBtn.textContent = '刷新';
      refreshBtn.addEventListener('click', () => syncTicketInboxStatuses({ force: true }));
      syncEl.appendChild(refreshBtn);
    }

    let tabs = ticketInboxPanel.querySelector('.qsb-ti-tabs');
    if (records.length) {
      const activeCnt = records.filter(r => !isTicketTerminal(r)).length;
      const doneCnt = records.length - activeCnt;
      const defs = [
        { id: 'all', label: `全部 ${records.length}` },
        { id: 'verifying', label: `人工验证中 ${verifyingCnt}` },
        { id: 'active', label: `处理中 ${activeCnt}` },
        { id: 'done', label: `已完成 ${doneCnt}` }
      ];
      if (!tabs) {
        tabs = document.createElement('div');
        tabs.className = 'qsb-ti-tabs';
        tabs.setAttribute('role', 'tablist');
        tabs.setAttribute('aria-label', '工单状态筛选');
        defs.forEach(def => {
          const tab = document.createElement('button');
          tab.type = 'button';
          tab.className = 'qsb-ti-tab';
          tab.setAttribute('role', 'tab');
          tab.setAttribute('data-filter', def.id);
          tab.addEventListener('click', () => {
            if (ticketInboxState.filter === def.id) return;
            ticketInboxState.filter = def.id;
            renderTicketInboxPanel();
          });
          tabs.appendChild(tab);
        });
        ticketInboxPanel.insertBefore(tabs, listEl);
      }
      tabs.hidden = false;
      defs.forEach(def => {
        const tab = tabs.querySelector(`[data-filter="${def.id}"]`);
        if (!tab) return;
        tab.setAttribute('aria-selected', ticketInboxState.filter === def.id ? 'true' : 'false');
        tab.textContent = def.label;
      });
    } else if (tabs) {
      tabs.remove();
    }

    const oldNotice = ticketInboxPanel.querySelector('.qsb-ti-notice');
    if (oldNotice) oldNotice.remove();
    if (ticketInboxState.errorCode === 'OPS_UNREACHABLE' || ticketInboxState.errorCode === 'NEED_LOGIN') {
      const notice = document.createElement('div');
      notice.className = 'qsb-ti-notice' + (ticketInboxState.errorCode === 'OPS_UNREACHABLE' ? ' qsb-ti-notice--net' : '');
      const heading = document.createElement('strong');
      const body = document.createElement('span');
      if (ticketInboxState.errorCode === 'OPS_UNREACHABLE') {
        heading.textContent = '无法访问运维系统（非脚本问题）';
        body.textContent = `当前无法连通运维系统（${OPS_HOST}），并非脚本故障。若在外网请连接公司内网 VPN；若已在内网且开着全局代理/外部 VPN，请将运维域名加入直连绕过规则后点「重试」。`;
      } else {
        heading.textContent = '尚未同步运维系统登录态';
        body.textContent = '请先点右上角「打开运维系统」完成登录，再回到本页重新打开或刷新。';
      }
      notice.appendChild(heading);
      notice.appendChild(body);
      ticketInboxPanel.insertBefore(notice, listEl);
    }

    tiClearChildren(listEl);
    if (!records.length) {
      const empty = document.createElement('div');
      empty.className = 'qsb-ti-empty';
      empty.textContent = '暂无工单记录';
      const sub = document.createElement('div');
      sub.className = 'qsb-ti-empty-sub';
      sub.textContent = '通过「一键提工单」提交后，这里会自动记录并同步运维状态';
      empty.appendChild(sub);
      listEl.appendChild(empty);
      return;
    }
    const filtered = ticketInboxState.filter === 'verifying'
      ? records.filter(isTicketVerifying)
      : ticketInboxState.filter === 'active'
        ? records.filter(r => !isTicketTerminal(r))
        : ticketInboxState.filter === 'done'
          ? records.filter(isTicketTerminal)
          : records;
    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'qsb-ti-empty';
      empty.textContent = ticketInboxState.filter === 'verifying'
        ? '当前没有人工验证中的工单'
        : ticketInboxState.filter === 'active'
          ? '当前没有处理中的工单'
          : '暂无已完成的工单';
      listEl.appendChild(empty);
      return;
    }
    filtered.forEach(rec => listEl.appendChild(tiRenderItem(rec)));
  }

  function openTicketInboxPanel() {
    if (ticketInboxPanel) return;
    seedTicketHistoryFromCreated();
    updateTicketInboxBadge();
    const panel = document.createElement('div');
    panel.className = 'qsb-ti-panel';
    panel.setAttribute('data-qsbt-ignore', '1');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', '工单历史');
    const head = document.createElement('div');
    head.className = 'qsb-ti-head';
    const title = document.createElement('span');
    title.className = 'qsb-ti-title';
    title.textContent = '工单历史';
    const readAllBtn = document.createElement('button');
    readAllBtn.type = 'button';
    readAllBtn.className = 'qsb-ti-read-all';
    readAllBtn.textContent = '全部已读';
    readAllBtn.addEventListener('click', () => {
      if (!markAllTicketVerifyingRead()) return;
      if (ticketInboxPanelLive) ticketInboxPanelLive.textContent = '已将全部人工验证中工单标为已读';
      renderTicketInboxPanel();
    });
    const sync = document.createElement('span');
    sync.className = 'qsb-ti-sync';
    head.appendChild(title);
    head.appendChild(readAllBtn);
    head.appendChild(sync);
    const live = document.createElement('span');
    live.className = 'qsb-ti-live';
    live.setAttribute('role', 'status');
    const list = document.createElement('div');
    list.className = 'qsb-ti-list';
    panel.appendChild(head);
    panel.appendChild(live);
    panel.appendChild(list);
    document.body.appendChild(panel);
    ticketInboxPanel = panel;
    ticketInboxPanelSync = sync;
    ticketInboxPanelLive = live;
    /* 顶部图钉：面板右缘与按钮右缘对齐，展开在按钮下方，自适应视口高度避免裁剪 */
    const btn = document.getElementById(TICKET_INBOX_BTN_ID);
    if (btn && typeof btn.getBoundingClientRect === 'function') {
      const r = btn.getBoundingClientRect();
      const top = Math.max(8, (r.bottom || 0) + 10);
      panel.style.top = `${top}px`;
      const vh = window.innerHeight || document.documentElement.clientHeight || 900;
      panel.style.maxHeight = `${Math.max(240, Math.min(560, vh - top - 16))}px`;
      const width = r.width || 20;
      panel.style.right = `${Math.max(8, (window.innerWidth || document.documentElement.clientWidth || 1920) - (r.right || width) - (20 - width) / 2)}px`;
    }
    renderTicketInboxPanel();
    document.addEventListener('click', onInboxDocClick, true);
    document.addEventListener('keydown', onInboxDocKeydown, true);
    syncTicketInboxStatuses();
  }

  function closeTicketInboxPanel() {
    ticketInboxPanelSyncToken++;
    if (ticketInboxPanel) {
      ticketInboxPanel.remove();
      ticketInboxPanel = null;
    }
    ticketInboxPanelSync = null;
    ticketInboxPanelLive = null;
    document.removeEventListener('click', onInboxDocClick, true);
    document.removeEventListener('keydown', onInboxDocKeydown, true);
  }

  function onInboxDocClick(e) {
    if (!ticketInboxPanel) return;
    const target = e && e.target;
    if (!target || typeof target.closest !== 'function') return;
    /* 点按钮本身交给 onInboxBtnClick 的开合切换，这里只处理面板外的点击 */
    if (target.closest(`#${TICKET_INBOX_BTN_ID}, .qsb-ti-panel`)) return;
    closeTicketInboxPanel();
  }

  function onInboxDocKeydown(e) {
    if (e && e.key === 'Escape') closeTicketInboxPanel();
  }

  function tiApplySyncResult(opsRecords, token) {
    if (token !== ticketInboxPanelSyncToken) return false;   // 面板已关闭/重开，丢弃过期同步
    const list = loadTicketHistory();
    const session = gmGet(OPS_SESSION_KEY, null);
    const currentUserId = session && session.userId ? String(session.userId) : '';
    const { list: merged } = mergeTicketStatuses(list, opsRecords, { currentUserId });
    saveTicketHistory(merged);
    ticketInboxState.syncing = false;
    ticketInboxState.error = '';
    ticketInboxState.errorCode = '';
    ticketInboxState.needLogin = false;
    const nowTs = Date.now();
    gmSet(TICKET_INBOX_LAST_SYNC_KEY, nowTs);
    if (merged.length) ticketInboxState.syncedAt = nowTs;
    updateTicketInboxBadge();
    if (ticketInboxPanel) renderTicketInboxPanel();
    return true;
  }

  function tiApplySyncError(e, token) {
    if (token !== ticketInboxPanelSyncToken) return;
    ticketInboxState.syncing = false;
    ticketInboxState.errorCode = (e && e.code) ? String(e.code) : '';
    ticketInboxState.needLogin = ticketInboxState.errorCode === 'NEED_LOGIN';
    ticketInboxState.error = ticketInboxState.needLogin
      ? '登录态已失效'
      : ticketInboxState.errorCode === 'OPS_UNREACHABLE'
        ? e.message
        : `同步失败：${(e && e.message) || '未知错误'}`;
    if (ticketInboxPanel) renderTicketInboxPanel();
  }

  async function fetchTicketOpsRecords(targets, { cachedUserId = '', silent = false } = {}) {
    const range = ticketHistorySyncRange(targets);
    const opsRecords = [];
    const hitOrderNos = new Set();
    const hitIds = new Set();
    const ingestOps = page => {
      page.forEach(o => {
        if (!o) return;
        opsRecords.push(o);
        if (o.orderNo) hitOrderNos.add(String(o.orderNo));
        if (o.id) hitIds.add(String(o.id));
      });
    };
    const isRecHit = r => Boolean(r && ((r.orderNo && hitOrderNos.has(String(r.orderNo))) || (r.id && hitIds.has(String(r.id)))));
    const postOpts = silent ? { silent: true } : null;
    for (let pageNo = 1; pageNo <= 4; pageNo++) {
      const pagePayload = {
        pageNo,
        pageSize: 50,
        issueTypes: [],
        statuses: [],
        createModes: [],
        sortField: 'createTime',
        sortOrder: 'descend',
        createStartDate: range.createStartDate,
        createEndDate: range.createEndDate
      };
      if (cachedUserId) pagePayload.creatorId = cachedUserId;
      const biz = await opsPost('/1.0.0/work-order/page', pagePayload, false, postOpts);
      const page = (biz && Array.isArray(biz.records)) ? biz.records : [];
      ingestOps(page);
      if (targets.length && targets.every(isRecHit)) break;
      const pages = Number(biz && biz.pages) || 1;
      if (pageNo >= pages || pageNo >= 4 || !page.length) break;
    }
    /* 兜底补查：被新单挤出前 4 页的未完结老单，按单号日期缩小到单日定向拉取（最多补查 3 个日期） */
    const missed = targets.filter(r => !isRecHit(r));
    if (missed.length) {
      const missedDays = Array.from(new Set(missed.map(r => parseOrderNoDate(r.orderNo)).filter(Boolean))).slice(0, 3);
      for (const day of missedDays) {
        for (let pageNo = 1; pageNo <= 2; pageNo++) {
          const biz = await opsPost('/1.0.0/work-order/page', {
            pageNo,
            pageSize: 100,
            issueTypes: [],
            statuses: [],
            createModes: [],
            sortField: 'createTime',
            sortOrder: 'descend',
            createStartDate: day,
            createEndDate: day
          }, false, postOpts);
          const page = (biz && Array.isArray(biz.records)) ? biz.records : [];
          ingestOps(page);
          if (missed.every(isRecHit)) break;
          const pages = Number(biz && biz.pages) || 1;
          if (pageNo >= pages || !page.length) break;
        }
        if (missed.every(isRecHit)) break;
      }
    }
    return opsRecords;
  }

  async function syncTicketInboxStatuses(opts) {
    const records = loadTicketHistory();
    const force = Boolean(opts && opts.force);
    const targets = force ? records : records.filter(r => !isTicketTerminal(r));
    const cachedSession = gmGet(OPS_SESSION_KEY, null);
    const cachedUserId = cachedSession && cachedSession.userId ? String(cachedSession.userId) : '';
    const token = ++ticketInboxPanelSyncToken;
    if (!targets.length && !(force && cachedUserId)) {
      /* 无待追踪工单（空态或全部已完结且非手动刷新）：只做轻量连通探针，不浪费分页查询 */
      try {
        await probeOpsReachable(4000);
        if (token !== ticketInboxPanelSyncToken) return;
        if (ticketInboxState.errorCode === 'OPS_UNREACHABLE') {
          ticketInboxState.error = '';
          ticketInboxState.errorCode = '';
          if (ticketInboxPanel) renderTicketInboxPanel();
        }
      } catch (e) {
        if (isOpsUnreachableError(e)) tiApplySyncError(e, token);
      }
      return;
    }
    ticketInboxState.syncing = true;
    ticketInboxState.error = '';
    ticketInboxState.errorCode = '';
    ticketInboxState.needLogin = false;
    if (ticketInboxPanel) renderTicketInboxPanel();
    try {
      const opsRecords = await fetchTicketOpsRecords(targets, { cachedUserId, silent: false });
      tiApplySyncResult(opsRecords, token);
    } catch (e) {
      tiApplySyncError(e, token);
    }
  }

  /* 静默更新：仅在有缓存登录态、有未完结工单且页面可见时触发；不弹登录标签页、失败不报错打扰 */
  async function silentSyncTicketInboxStatuses() {
    if (ticketInboxSilentSyncing || ticketInboxState.syncing) return false;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    const cachedSession = gmGet(OPS_SESSION_KEY, null);
    if (!cachedSession || !cachedSession.token) return false;
    const targets = loadTicketHistory().filter(r => !isTicketTerminal(r));
    if (!targets.length) return false;
    const cachedUserId = cachedSession.userId ? String(cachedSession.userId) : '';
    const token = ticketInboxPanelSyncToken;
    ticketInboxSilentSyncing = true;
    gmSet(TICKET_INBOX_LAST_SYNC_KEY, Date.now());
    try {
      const opsRecords = await fetchTicketOpsRecords(targets, { cachedUserId, silent: true });
      if (ticketInboxState.syncing || token !== ticketInboxPanelSyncToken) return false;
      return tiApplySyncResult(opsRecords, token);
    } catch (_) {
      return false;
    } finally {
      ticketInboxSilentSyncing = false;
    }
  }

  function maybeSilentSyncTicketInbox() {
    if (!isHeaderBtnEnabled('ticketInbox') || !getSettingPref('ticketSilentSync')) return false;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
    if (!document.getElementById(TICKET_INBOX_BTN_ID)) return false;
    const lastAt = Number(gmGet(TICKET_INBOX_LAST_SYNC_KEY, 0)) || 0;
    if (Date.now() - lastAt < getTicketSilentSyncMs()) return false;
    silentSyncTicketInboxStatuses();
    return true;
  }

  // ═══════════════════════════════════════════════════════════════
  // 功能 7：版本更新弹窗与在线使用手册入口（内置更新日志 + 原生 <dialog>）
  // 升版首次进入取数宝门户自动弹一次，读后按 VERSION 持久化去重；
  // 门户头部常驻图标随时可回看更新记录或跳转 GitHub Pages 使用手册。
  // ═══════════════════════════════════════════════════════════════
  const DOCS_SITE_URL = 'https://ivy-reverie-vine.github.io/qushubao-userscripts/';
  const SCRIPT_DOWNLOAD_URL = 'https://ivy-reverie-vine.github.io/qushubao-userscripts/qushubao-userscripts.user.js';
  const CHANGELOG_BTN_ID = 'qsb-changelog-btn';
  const CHANGELOG_DIALOG_ID = 'qsb-changelog-dialog';
  const CHANGELOG_STYLE_ID = 'qsb-changelog-style';
  const UPDATE_TOAST_ID = 'qsb-update-toast';
  const CHANGELOG_SEEN_KEY = 'qsb_changelog_seen_version_v1';
  const UPDATE_INFO_KEY = 'qsb_remote_update_info_v1';
  const UPDATE_DISMISSED_KEY = 'qsb_update_dismissed_version_v1';
  const CHANGELOG_AUTO_DELAY_MS = 800;
  const UPDATE_CHECK_DELAY_MS = 2500;

  const CHANGELOG_TAG_META = {
    feat: { label: '新功能', cls: 'qsb-cl-tag--feat' },
    improve: { label: '优化', cls: 'qsb-cl-tag--improve' },
    fix: { label: '修复', cls: 'qsb-cl-tag--fix' },
  };

  /* 每次发版在数组首位追加新版本即可，首项 version 与顶部 VERSION 一致时升版自动弹出一次 */
  const CHANGELOG_RELEASES = [
    {
      version: 'v2.7.0',
      date: '2026-12-04',
      summary: '店铺账号管理页操作列新增「关联计划数」胶囊徽章与明细浮层，一目了然查看每个店铺被哪些计划使用。',
      items: [
        {
          tag: 'feat',
          title: '店铺账号管理新增「关联计划数」外显与明细浮层',
          desc: '在每行「操作」列右侧紧凑展示当前店铺关联的日常/实时计划数量（含启用/全部停用/仅回溯/零绑定状态区分），按精确 storeId 节流查询并自动缓存，避免同名店铺误判；点击徽章弹出浮层，支持日常/回溯切换、查看机器人与调度周期、单条及一键换行批量复制计划名与单行手动刷新。',
          anchor: '#feat-account-store',
        },
      ],
    },
    {
      version: 'v2.6.1',
      date: '2026-12-04',
      summary: '修复「运行情况」与「异常聚类」侧栏入口在非计划中心页面重复注入的问题，现仅在「计划中心 → 运行记录」下方出现。',
      items: [
        {
          tag: 'fix',
          title: '修复侧栏入口在接入记录等页面重复注入',
          desc: '此前按菜单文本与 bizunitpath 全局匹配锚点，后台管理的「接入记录」复用同一执行记录路由，导致两个入口被插到该分组下；现仅在「计划中心」折叠分组内定位「运行记录」再注入，分组不存在即不注入，并自动清理历史错位残留。',
          anchor: '#feat-run-analysis',
        },
      ],
    },
    {
      version: 'v2.6.0',
      date: '2026-12-03',
      summary: '在「计划中心 → 运行记录」下方新增「运行情况」与「异常聚类」两个可视化分析页面，支持 IndexedDB 分租户缓存与动态绘制。',
      items: [
        {
          tag: 'feat',
          title: '新增侧栏「运行情况」可视化大盘与甘特图',
          desc: '展示计划维度成功率、全量 workId 纯计算耗时、24 小时瞬时峰值并发执行机器人数、长耗时 TOP 10 与按机器人分组的 24h 甘特图（成功绿蓝交替、失败后同订单重试成功染黄、未恢复失败染红、运行中染灰），自动覆盖日常/实时/回溯计划机器人并支持边采集边动态绘制。',
          anchor: '#feat-run-analysis',
        },
        {
          tag: 'feat',
          title: '新增「异常聚类」独立视图与一行一店批量复制',
          desc: '仅针对每个计划最新 workId 仍为失败的记录下钻 L4 流程块并按错误码+流程块聚类，提供错误码侧别分布环图、可点击侧别筛选卡、紧凑折叠手风琴及按换行符（一行一个）批量复制单聚类或全部筛选店铺名。',
          anchor: '#feat-run-analysis',
        },
        {
          tag: 'feat',
          title: 'IndexedDB 本地快照缓存与设置中心配置',
          desc: '按租户与日期隔离缓存运行事实，历史日期秒开、今日先出缓存再自动后台增量刷新；顶栏齿轮设置中心新增「运行情况与异常聚类」模块开关、缓存保留天数（关闭 / 3 / 7 / 14 / 30 天）与一键清空缓存。',
          anchor: '#feat-portal-tools',
        },
      ],
    },
    {
      version: 'v2.5.1',
      date: '2026-12-03',
      summary: '修复提工单在当天记录待运行时误带入昨天 Work 与报错、以及运行记录视图无法加载连接器和 Work 的问题。',
      items: [
        {
          tag: 'fix',
          title: '修复计划视图待运行任务误抓昨天 Work 与报错',
          desc: '当天运行记录处于「待运行」(startTime 为空) 时正确锚定当日记录，优先只查当前运行日，不再错退回昨天执行订单拉出多余 Work ID。',
          anchor: '#feat-ticket',
        },
        {
          tag: 'fix',
          title: '支持运行记录视图及展开子行一键提工单',
          desc: '识别运行记录视图 parent-/child- 行键与计划 ID，直接通过 /job/record/work/list 与 /job/detail 加载当次执行 Work、内部连接器与店铺，展开子行默认锁定对应 Work。',
          anchor: '#feat-ticket',
        },
      ],
    },
    {
      version: 'v2.5.0',
      date: '2026-12-01',
      summary: '门户顶栏新增「脚本设置」齿轮按钮，支持按模块实时启停页面侵入与常用偏好配置。',
      items: [
        {
          tag: 'feat',
          title: '门户顶栏设置按钮与按模块侵入控制',
          desc: '用户头像左侧常驻齿轮设置入口，提供页面增强总开关及 5 个业务模块（任务运行记录、计划管理、数据中心、店铺账号管理、运维工单直达）独立开关；关闭即刻卸载清理还原原生页面，部分停用或暂停时在齿轮亮起状态小点。',
          anchor: '#feat-portal-tools',
        },
        {
          tag: 'feat',
          title: '顶栏图标显隐与行为偏好配置',
          desc: '支持按需隐藏信封/反馈/更新说明顶栏图标，并可配置运行记录报错自动预加载开关、工单后台静默同步开关及同步间隔（3–30 分钟）、启动更新检测与升版自动公告，支持一键恢复默认。',
          anchor: '#feat-portal-tools',
        },
      ],
    },
    {
      version: 'v2.4.0',
      date: '2026-12-01',
      summary: '工单历史改为仅提醒未读「人工验证中」工单，新增已读/全部已读、5 分钟静默更新及新版本加载提醒。',
      items: [
        {
          tag: 'feat',
          title: '工单红点聚焦未读「人工验证中」并新增已读操作',
          desc: '顶栏信封红点仅统计未读的「人工验证中」工单；新增「人工验证中」筛选页签、单条「已读」与顶部「全部已读」按钮，工单退回处理后再次进入验证会重新计数。',
          anchor: '#feat-ticket',
        },
        {
          tag: 'feat',
          title: '工单状态 5 分钟后台静默更新',
          desc: '页面可见且存在未完结工单与缓存登录态时，按 5 分钟跨标签共享节流静默拉取最新状态并刷新红点；网络异常或登录失效时静默跳过，不弹页签打扰。',
          anchor: '#feat-ticket',
        },
        {
          tag: 'feat',
          title: '脚本新版本加载检测与一键升级提醒',
          desc: '脚本加载时通过 @connect 检查远端版本，发现新版后在书本图标亮红点并在右上角展示非阻塞更新浮窗，支持「立即更新」直达篡改猴安装确认页。',
          anchor: '#feat-portal-tools',
        },
      ],
    },
    {
      version: 'v2.3.2',
      date: '2026-12-01',
      summary: '工单历史同步支持按本人创建者过滤并自动补全缺失工单，切页自动刷新角标。',
      items: [
        {
          tag: 'improve',
          title: '工单历史同步自动补全本人漏记工单',
          desc: '同步接口支持传入当前运维用户 creatorId 精准拉取本人近况，避免被系统工单挤出分页；自动合并同步区间内跨页签/直接创建的本人漏记工单，切回标签页自动刷新未完结角标。',
          anchor: '#feat-ticket',
        },
      ],
    },
    {
      version: 'v2.3.1',
      date: '2026-12-01',
      summary: '修复提交工单后门户顶部角标与 DOM 观察者互相触发导致页面卡死的问题。',
      items: [
        {
          tag: 'fix',
          title: '修复提工单后页面卡死',
          desc: '修复存在未完结工单时，门户顶栏信封角标重复写入 textContent 触发 MutationObserver 死循环的问题，同时增加重入与已挂载短路保护。',
          anchor: '#feat-ticket',
        },
      ],
    },
    {
      version: 'v2.3.0',
      date: '2026-11-30',
      summary: '运行记录日期 Tab 新增「运行中任务」行内蓝胶囊徽章，悬停可查计划明细。',
      items: [
        {
          tag: 'feat',
          title: '日期 Tab 运行中任务徽章',
          desc: '通过单次查询拉取近一个月运行中单据，在存在运行中任务的日期 Tab 右侧显示行内蓝胶囊计数，悬停查看运行中的计划名称、开始时间与执行单数。',
          anchor: '#feat-task-execute',
        },
      ],
    },
    {
      version: 'v2.2.0',
      date: '2026-11-30',
      summary: '新增版本更新公告弹窗与在线使用手册，升级后第一时间了解新能力。',
      items: [
        {
          tag: 'feat',
          title: '版本更新公告弹窗',
          desc: '脚本升级后首次进入后台自动弹出一次，展示当前版本亮点与历史版本记录，支持随时从顶栏回看。',
          anchor: '#feat-portal-tools',
        },
        {
          tag: 'feat',
          title: '在线使用手册（GitHub Pages）',
          desc: '涵盖任务运行记录、一键提工单、计划管理、数据中心与店铺账号管理的完整图文指南与一键安装入口。',
          anchor: '#quickstart',
        },
      ],
    },
    {
      version: 'v2.1.0',
      date: '2026-11-30',
      summary: '门户顶部新增问题与需求反馈直达入口。',
      items: [
        {
          tag: 'feat',
          title: '门户头部纸飞机反馈按钮',
          desc: '点击即打开飞书反馈表，自动预填当前页面模块、脚本版本号、本地提交时间与登录昵称。',
          anchor: '#feat-portal-tools',
        },
      ],
    },
    {
      version: 'v2.0.0',
      date: '2026-11-28',
      summary: '上线门户信封工单历史面板，全链路追踪工单状态。',
      items: [
        {
          tag: 'feat',
          title: '门户信封工单历史面板',
          desc: '顶部展示未完结工单角标，支持按处理中/已完成筛选、自动同步运维状态、单号一键复制与直达运维详情页。',
          anchor: '#feat-ticket',
        },
        {
          tag: 'improve',
          title: '非内网与代理不可达明确提示',
          desc: '识别外网未连 VPN 或代理拦截运维系统场景，快速给出明确排查指引，避免误判脚本故障。',
          anchor: '#faq',
        },
      ],
    },
    {
      version: 'v1.7.x',
      date: '2026-11-20',
      summary: '一键提工单、计划管理「在用连接器导出」、机器人列与店铺ID检索全面成型。',
      items: [
        {
          tag: 'feat',
          title: '一键提工单分步向导与四档优先级滑块',
          desc: '行内与结果弹窗均可触发，自动采集失败 Work 报错与连接器上下文，免登录校验直连运维态并支持附件预览。',
          anchor: '#feat-ticket',
        },
        {
          tag: 'feat',
          title: '计划管理「在用连接器导出」Excel',
          desc: '下载按钮弹窗分流，支持全历史累计运行次数统计、自定义导出字段与「仅次数」快速预设。',
          anchor: '#feat-task-mgmt',
        },
        {
          tag: 'feat',
          title: '运行记录「机器人」列、数据中心导出与店铺 ID 跨页检索',
          desc: '覆盖任务运行记录、数据中心与店铺账号管理高频场景，19 位雪花 ID 全程保真不失真。',
          anchor: '#feat-task-execute',
        },
      ],
    },
  ];

  let changelogDialog = null;
  let changelogAutoTimer = 0;
  let updateCheckTimer = 0;
  let updateToastEl = null;
  let changelogActiveVersion = VERSION;

  const CHANGELOG_CSS = `
    #${CHANGELOG_BTN_ID} { position:relative; display:inline-flex; align-items:center; }
    #${CHANGELOG_BTN_ID} svg { width:1em; height:1em; }
    .qsb-cl-dot {
      position:absolute; top:-2px; right:-3px; width:7px; height:7px; border-radius:50%;
      background:#ff4d4f; pointer-events:none; box-shadow:0 0 0 1.5px #fff;
    }
    #${CHANGELOG_DIALOG_ID} {
      padding:0; margin:auto; border:1px solid #e5e7eb; border-radius:12px;
      width:min(540px, calc(100vw - 28px)); max-height:min(640px, calc(100vh - 48px));
      background:#fff; color:#1d2129; box-shadow:0 20px 48px rgba(15, 23, 42, .18);
      font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
      font-size:13.5px; line-height:1.55; overflow:hidden;
    }
    #${CHANGELOG_DIALOG_ID}[open] { display:flex; flex-direction:column; }
    #${CHANGELOG_DIALOG_ID}:modal { overscroll-behavior:contain; }
    #${CHANGELOG_DIALOG_ID}::backdrop {
      background:rgba(15, 23, 42, .45); backdrop-filter:blur(2px);
      overflow:hidden; overscroll-behavior:contain;
    }
    .qsb-cl-head {
      padding:16px 18px 14px; border-bottom:1px solid #f0f1f4;
      display:flex; align-items:flex-start; justify-content:space-between; gap:12px; flex:none;
    }
    .qsb-cl-head-main { min-width:0; }
    .qsb-cl-title-row { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
    .qsb-cl-title { margin:0; font-size:16px; font-weight:600; color:#14181f; letter-spacing:-0.01em; }
    .qsb-cl-ver {
      display:inline-flex; align-items:center; padding:1px 8px; border-radius:999px;
      background:#e6f4ff; color:#0958d9; font-size:12px; font-weight:600;
      font-variant-numeric:tabular-nums;
    }
    .qsb-cl-date { font-size:12px; color:#86909c; font-variant-numeric:tabular-nums; }
    .qsb-cl-summary { margin:5px 0 0; font-size:12.5px; color:#5c6573; }
    .qsb-cl-close {
      flex:none; width:28px; height:28px; padding:0; border:0; border-radius:6px;
      background:transparent; color:#6b7280; cursor:pointer;
      display:inline-flex; align-items:center; justify-content:center;
      transition:background .15s, color .15s;
    }
    .qsb-cl-close:hover { background:#f2f3f5; color:#1d2129; }
    .qsb-cl-close:focus-visible { outline:2px solid #1677ff; outline-offset:1px; }
    .qsb-cl-tabs {
      display:flex; align-items:center; gap:6px; padding:8px 18px;
      border-bottom:1px solid #f0f1f4; background:#fafbfc; flex:none; overflow-x:auto;
    }
    .qsb-cl-tab {
      flex:none; padding:4px 10px; border:1px solid transparent; border-radius:999px;
      background:transparent; color:#5c6573; font-size:12px; font-weight:500;
      cursor:pointer; font-variant-numeric:tabular-nums; transition:all .15s;
    }
    .qsb-cl-tab:hover { color:#1d2129; background:#eef1f6; }
    .qsb-cl-tab[aria-selected="true"] {
      background:#fff; color:#1677ff; border-color:#bae0ff; font-weight:600;
      box-shadow:0 1px 2px rgba(22, 119, 255, .08);
    }
    .qsb-cl-tab:focus-visible { outline:2px solid #1677ff; outline-offset:1px; }
    .qsb-cl-body {
      flex:1; min-height:0; overflow-y:auto; padding:14px 18px 16px;
      overscroll-behavior:contain;
    }
    .qsb-cl-body::-webkit-scrollbar { width:6px; }
    .qsb-cl-body::-webkit-scrollbar-thumb { background:#d4d8e1; border-radius:4px; }
    .qsb-cl-list { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:10px; }
    .qsb-cl-item {
      padding:11px 12px; border:1px solid #eef0f4; border-radius:9px; background:#fcfcfd;
    }
    .qsb-cl-item-head { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
    .qsb-cl-tag {
      flex:none; padding:1px 7px; border-radius:5px; font-size:11px; font-weight:600; line-height:1.6;
    }
    .qsb-cl-tag--feat { background:#e6f4ff; color:#0958d9; }
    .qsb-cl-tag--improve { background:#e8f8ef; color:#15803d; }
    .qsb-cl-tag--fix { background:#fff7e6; color:#b45309; }
    .qsb-cl-item-title { font-size:13.5px; font-weight:600; color:#1d2129; flex:1; min-width:0; }
    .qsb-cl-item-link {
      flex:none; border:0; background:none; padding:0; font:inherit; font-size:12px;
      color:#1677ff; cursor:pointer; text-decoration:none;
    }
    .qsb-cl-item-link:hover { text-decoration:underline; }
    .qsb-cl-item-desc { margin:5px 0 0; font-size:12.5px; color:#4e5969; line-height:1.6; }
    .qsb-cl-foot {
      padding:12px 18px; border-top:1px solid #f0f1f4; background:#fafbfc;
      display:flex; align-items:center; justify-content:space-between; gap:12px; flex:none;
    }
    .qsb-cl-docs-btn {
      display:inline-flex; align-items:center; gap:5px; padding:6px 10px; border-radius:7px;
      border:1px solid #d9e4f5; background:#fff; color:#0958d9; font-size:12.5px; font-weight:500;
      cursor:pointer; transition:border-color .15s, background .15s;
    }
    .qsb-cl-docs-btn:hover { background:#f0f7ff; border-color:#91caff; }
    .qsb-cl-docs-btn:focus-visible { outline:2px solid #1677ff; outline-offset:1px; }
    .qsb-cl-ok-btn {
      padding:6px 16px; border:0; border-radius:7px; background:#1677ff; color:#fff;
      font-size:13px; font-weight:500; cursor:pointer; transition:background .15s;
    }
    .qsb-cl-ok-btn:hover { background:#0958d9; }
    .qsb-cl-ok-btn:focus-visible { outline:2px solid #1677ff; outline-offset:2px; }
    .qsb-cl-update-bar {
      padding:10px 18px; border-bottom:1px solid #bae0ff; background:#f0f7ff;
      display:flex; align-items:center; justify-content:space-between; gap:12px; flex:none;
    }
    .qsb-cl-update-info { min-width:0; font-size:12.5px; color:#0958d9; line-height:1.45; }
    .qsb-cl-update-info strong { font-weight:600; }
    .qsb-cl-update-btn {
      flex:none; padding:5px 12px; border:0; border-radius:6px; background:#1677ff; color:#fff;
      font-size:12px; font-weight:500; cursor:pointer; transition:background .15s;
    }
    .qsb-cl-update-btn:hover { background:#0958d9; }
    #${UPDATE_TOAST_ID} {
      position:fixed; top:56px; right:16px; z-index:2147483644; width:340px; max-width:calc(100vw - 24px);
      padding:12px 14px; border-radius:10px; background:#fff; border:1px solid #bae0ff;
      box-shadow:0 10px 30px rgba(15, 23, 42, .16); color:#1d2129;
      font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
      font-size:13px; line-height:1.5; animation:qsb-ti-in .15s ease;
    }
    @media (prefers-reduced-motion: reduce) { #${UPDATE_TOAST_ID} { animation:none; } }
    .qsb-up-head { display:flex; align-items:center; gap:8px; }
    .qsb-up-badge {
      flex:none; padding:1px 7px; border-radius:999px; background:#fff2f0; color:#cf1322;
      border:1px solid #ffccc7; font-size:11px; font-weight:600;
    }
    .qsb-up-title { flex:1; min-width:0; font-weight:600; font-size:13.5px; color:#14181f; }
    .qsb-up-close {
      flex:none; width:22px; height:22px; padding:0; border:0; border-radius:5px; background:transparent;
      color:#86909c; cursor:pointer; display:inline-flex; align-items:center; justify-content:center;
    }
    .qsb-up-close:hover { background:#f2f3f5; color:#1d2129; }
    .qsb-up-desc { margin:6px 0 0; font-size:12.5px; color:#4e5969; }
    .qsb-up-actions { margin-top:10px; display:flex; align-items:center; justify-content:flex-end; gap:8px; }
    .qsb-up-later {
      padding:4px 10px; border:1px solid #e5e7eb; border-radius:6px; background:#fff;
      color:#4e5969; font-size:12px; cursor:pointer;
    }
    .qsb-up-later:hover { background:#f5f7fa; color:#1d2129; }
    .qsb-up-go {
      padding:4px 12px; border:0; border-radius:6px; background:#1677ff; color:#fff;
      font-size:12px; font-weight:500; cursor:pointer;
    }
    .qsb-up-go:hover { background:#0958d9; }
  `;

  function ensureChangelogStyle() {
    if (document.getElementById(CHANGELOG_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = CHANGELOG_STYLE_ID;
    style.textContent = CHANGELOG_CSS;
    document.head.appendChild(style);
  }

  function getChangelogSeenVersion() {
    return String(gmGet(CHANGELOG_SEEN_KEY, '') || '').trim();
  }

  function markChangelogSeen(ver = VERSION) {
    const v = String(ver || VERSION).trim();
    if (!v) return;
    gmSet(CHANGELOG_SEEN_KEY, v);
    updateChangelogDot();
  }

  function hasUnreadRelease() {
    return getChangelogSeenVersion() !== VERSION;
  }

  function shouldAutoShowChangelog() {
    if (isOpsHost()) return false;
    if (!getSettingPref('autoOpenChangelog')) return false;
    if (!hasUnreadRelease()) return false;
    return CHANGELOG_RELEASES.some(r => r.version === VERSION);
  }

  function openDocsPage(anchor = '') {
    const hash = anchor ? (String(anchor).startsWith('#') ? String(anchor) : `#${anchor}`) : '';
    const url = `${DOCS_SITE_URL}${hash}`;
    if (typeof GM_openInTab === 'function') {
      GM_openInTab(url, { active: true, insert: true });
      return url;
    }
    try { pageWin.open?.(url, '_blank', 'noopener,noreferrer'); } catch (_) { }
    return url;
  }

  function compareSemver(a, b) {
    const parse = v => {
      const m = String(v || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/i);
      return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
    };
    const pa = parse(a);
    const pb = parse(b);
    if (!pa || !pb) return 0;
    for (let i = 0; i < 3; i++) {
      if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
    }
    return 0;
  }

  function parseRemoteUpdateMeta(scriptText) {
    const text = String(scriptText || '');
    const vm = text.match(/\/\/\s*@version\s+(\d+\.\d+\.\d+)/);
    if (!vm) return null;
    const version = `v${vm[1]}`;
    let date = '';
    let summary = '';
    const verEsc = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const blockMatch = text.match(new RegExp(`version:\\s*['"]${verEsc}['"]([\\s\\S]{0,400})`));
    if (blockMatch) {
      const dm = blockMatch[1].match(/date:\s*['"]([^'"]+)['"]/);
      const sm = blockMatch[1].match(/summary:\s*['"]([^'"]+)['"]/);
      if (dm) date = dm[1];
      if (sm) summary = sm[1];
    }
    return { version, date, summary };
  }

  function getRemoteUpdateInfo() {
    const info = gmGet(UPDATE_INFO_KEY, null);
    if (!info || !info.version || compareSemver(info.version, VERSION) <= 0) return null;
    return info;
  }

  function openScriptInstallPage() {
    if (typeof GM_openInTab === 'function') {
      GM_openInTab(SCRIPT_DOWNLOAD_URL, { active: true, insert: true });
      return SCRIPT_DOWNLOAD_URL;
    }
    try { pageWin.open?.(SCRIPT_DOWNLOAD_URL, '_blank', 'noopener,noreferrer'); } catch (_) { }
    return SCRIPT_DOWNLOAD_URL;
  }

  function updateChangelogDot() {
    const btn = document.getElementById(CHANGELOG_BTN_ID);
    if (!btn) return;
    const remote = getRemoteUpdateInfo();
    const unread = hasUnreadRelease() || Boolean(remote);
    let dot = btn.querySelector('.qsb-cl-dot');
    if (unread) {
      if (!dot) {
        dot = document.createElement('span');
        dot.className = 'qsb-cl-dot';
        dot.setAttribute('aria-hidden', 'true');
        btn.appendChild(dot);
      }
      const nextTitle = remote
        ? `版本更新与使用手册（发现新版本 ${remote.version}，点击更新）`
        : `版本更新与使用手册（${VERSION} 有新内容）`;
      if (btn.title !== nextTitle) btn.title = nextTitle;
    } else {
      if (dot) dot.remove();
      const nextTitle = `版本更新与使用手册（${VERSION}）`;
      if (btn.title !== nextTitle) btn.title = nextTitle;
    }
  }

  function buildChangelogButton() {
    const btn = document.createElement('span');
    btn.id = CHANGELOG_BTN_ID;
    btn.className = 'anticon text-[#8B909F] hover:text-main-color text-[20px] cursor-pointer';
    btn.setAttribute('data-qsbt-ignore', '1');
    btn.setAttribute('role', 'button');
    btn.setAttribute('tabindex', '0');
    btn.setAttribute('aria-label', '版本更新与使用手册');
    btn.title = `版本更新与使用手册（${VERSION}）`;
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" '
      + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + '<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"></path>'
      + '<path d="M8 7h8"></path><path d="M8 11h6"></path></svg>';
    const onActivate = e => {
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      if (ticketInboxPanel) closeTicketInboxPanel();
      if (settingsDialog) closeSettingsDialog();
      if (changelogDialog) { closeChangelogDialog(); return; }
      openChangelogDialog(VERSION);
    };
    btn.addEventListener('click', onActivate);
    btn.addEventListener('keydown', e => {
      if (e && (e.key === 'Enter' || e.key === ' ')) onActivate(e);
    });
    return btn;
  }

  function mountChangelogButton() {
    const existing = document.getElementById(CHANGELOG_BTN_ID);
    if (!isHeaderBtnEnabled('changelog')) {
      if (existing) existing.remove();
      return;
    }
    if (existing) {
      updateChangelogDot();
      return;
    }
    const found = findHeaderCluster();
    if (!found) return;
    /* 插到设置按钮（若有）或用户头像下拉之前，保持 [信封, 反馈, 更新说明, 设置, 头像] 视觉次序 */
    const ref = document.getElementById(SETTINGS_BTN_ID) || found.trigger;
    found.cluster.insertBefore(buildChangelogButton(), ref);
    updateChangelogDot();
  }

  function findReleaseByVersion(ver) {
    const hit = CHANGELOG_RELEASES.find(r => r.version === ver);
    return hit || CHANGELOG_RELEASES[0];
  }

  function renderChangelogDialogContent(dialog, ver) {
    const rel = findReleaseByVersion(ver);
    changelogActiveVersion = rel.version;
    while (dialog.firstChild) dialog.removeChild(dialog.firstChild);

    const head = document.createElement('div');
    head.className = 'qsb-cl-head';
    const headMain = document.createElement('div');
    headMain.className = 'qsb-cl-head-main';
    const titleRow = document.createElement('div');
    titleRow.className = 'qsb-cl-title-row';
    const h2 = document.createElement('h2');
    h2.id = 'qsb-cl-title';
    h2.className = 'qsb-cl-title';
    h2.textContent = '取数宝后台助手 · 更新说明';
    const verBadge = document.createElement('span');
    verBadge.className = 'qsb-cl-ver';
    verBadge.textContent = rel.version;
    const dateEl = document.createElement('span');
    dateEl.className = 'qsb-cl-date';
    dateEl.textContent = rel.date;
    titleRow.appendChild(h2);
    titleRow.appendChild(verBadge);
    titleRow.appendChild(dateEl);
    headMain.appendChild(titleRow);
    if (rel.summary) {
      const summary = document.createElement('p');
      summary.className = 'qsb-cl-summary';
      summary.textContent = rel.summary;
      headMain.appendChild(summary);
    }
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'qsb-cl-close';
    closeBtn.setAttribute('aria-label', '关闭更新说明');
    closeBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';
    closeBtn.addEventListener('click', () => closeChangelogDialog());
    head.appendChild(headMain);
    head.appendChild(closeBtn);
    dialog.appendChild(head);

    const remoteUpdate = getRemoteUpdateInfo();
    if (remoteUpdate) {
      const bar = document.createElement('div');
      bar.className = 'qsb-cl-update-bar';
      const infoEl = document.createElement('div');
      infoEl.className = 'qsb-cl-update-info';
      const strong = document.createElement('strong');
      strong.textContent = `发现新版本 ${remoteUpdate.version}`;
      infoEl.appendChild(strong);
      const rest = document.createElement('span');
      rest.textContent = `（当前 ${VERSION}）${remoteUpdate.summary ? '：' + remoteUpdate.summary : ''}`;
      infoEl.appendChild(rest);
      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.className = 'qsb-cl-update-btn';
      upBtn.textContent = '立即更新';
      upBtn.addEventListener('click', () => openScriptInstallPage());
      bar.appendChild(infoEl);
      bar.appendChild(upBtn);
      dialog.appendChild(bar);
    }

    if (CHANGELOG_RELEASES.length > 1) {
      const tabs = document.createElement('div');
      tabs.className = 'qsb-cl-tabs';
      tabs.setAttribute('role', 'tablist');
      tabs.setAttribute('aria-label', '版本记录');
      CHANGELOG_RELEASES.forEach(entry => {
        const tab = document.createElement('button');
        tab.type = 'button';
        tab.className = 'qsb-cl-tab';
        tab.setAttribute('role', 'tab');
        tab.setAttribute('data-ver', entry.version);
        tab.setAttribute('aria-selected', entry.version === rel.version ? 'true' : 'false');
        tab.textContent = entry.version === VERSION ? `${entry.version} 最新` : entry.version;
        tab.addEventListener('click', () => {
          if (changelogActiveVersion === entry.version) return;
          renderChangelogDialogContent(dialog, entry.version);
        });
        tabs.appendChild(tab);
      });
      dialog.appendChild(tabs);
    }

    const body = document.createElement('div');
    body.className = 'qsb-cl-body';
    const ul = document.createElement('ul');
    ul.className = 'qsb-cl-list';
    rel.items.forEach(item => {
      const li = document.createElement('li');
      li.className = 'qsb-cl-item';
      const itemHead = document.createElement('div');
      itemHead.className = 'qsb-cl-item-head';
      const meta = CHANGELOG_TAG_META[item.tag] || CHANGELOG_TAG_META.feat;
      const tag = document.createElement('span');
      tag.className = `qsb-cl-tag ${meta.cls}`;
      tag.textContent = meta.label;
      const title = document.createElement('span');
      title.className = 'qsb-cl-item-title';
      title.textContent = item.title;
      itemHead.appendChild(tag);
      itemHead.appendChild(title);
      if (item.anchor) {
        const link = document.createElement('button');
        link.type = 'button';
        link.className = 'qsb-cl-item-link';
        link.textContent = '查看教程 ↗';
        link.addEventListener('click', () => openDocsPage(item.anchor));
        itemHead.appendChild(link);
      }
      const desc = document.createElement('p');
      desc.className = 'qsb-cl-item-desc';
      desc.textContent = item.desc;
      li.appendChild(itemHead);
      li.appendChild(desc);
      ul.appendChild(li);
    });
    body.appendChild(ul);
    dialog.appendChild(body);

    const foot = document.createElement('div');
    foot.className = 'qsb-cl-foot';
    const docsBtn = document.createElement('button');
    docsBtn.type = 'button';
    docsBtn.className = 'qsb-cl-docs-btn';
    docsBtn.textContent = '查看完整使用手册 ↗';
    docsBtn.addEventListener('click', () => openDocsPage(''));
    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'qsb-cl-ok-btn';
    okBtn.setAttribute('autofocus', '');
    okBtn.textContent = '我知道了';
    okBtn.addEventListener('click', () => closeChangelogDialog());
    foot.appendChild(docsBtn);
    foot.appendChild(okBtn);
    dialog.appendChild(foot);
  }

  function finalizeChangelogClose(dialog) {
    if (changelogDialog === dialog) changelogDialog = null;
    markChangelogSeen(VERSION);
    try { dialog.remove(); } catch (_) { }
  }

  function closeChangelogDialog() {
    const dialog = changelogDialog;
    if (!dialog) return;
    if (typeof dialog.close === 'function' && dialog.open) {
      try {
        dialog.close();
        return;
      } catch (_) { }
    }
    finalizeChangelogClose(dialog);
  }

  function openChangelogDialog(ver = VERSION) {
    if (!document.body) return null;
    ensureChangelogStyle();
    if (changelogDialog) {
      renderChangelogDialogContent(changelogDialog, ver);
      return changelogDialog;
    }
    const dialog = document.createElement('dialog');
    dialog.id = CHANGELOG_DIALOG_ID;
    dialog.setAttribute('closedby', 'any');
    dialog.setAttribute('aria-labelledby', 'qsb-cl-title');
    dialog.setAttribute('data-qsbt-ignore', '1');

    dialog.addEventListener('close', () => finalizeChangelogClose(dialog));

    /* 降级：缺少原生 dialog[closedby="any"] 时按指针边界检测实现点击遮罩关闭（防拖选文字误关） */
    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      const isOutside = e => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', e => { pressedOutside = isOutside(e); });
      dialog.addEventListener('pointerup', e => { if (pressedOutside && isOutside(e)) closeChangelogDialog(); });
    }

    renderChangelogDialogContent(dialog, ver);
    document.body.appendChild(dialog);
    changelogDialog = dialog;
    if (typeof dialog.showModal === 'function') {
      try {
        dialog.showModal();
      } catch (_) {
        dialog.setAttribute('open', '');
      }
    } else {
      dialog.setAttribute('open', '');
    }
    return dialog;
  }

  function isAnyBlockingOverlayOpen() {
    if (settingsDialog) return true;
    if (document.getElementById('qsb-ticket-root')) return true;
    const antModals = document.querySelectorAll('.ant-modal-wrap');
    for (const m of antModals) {
      if (m && m.style && m.style.display === 'none') continue;
      return true;
    }
    return false;
  }

  function scheduleChangelogAutoOpen() {
    if (changelogAutoTimer) {
      clearTimeout(changelogAutoTimer);
      changelogAutoTimer = 0;
    }
    if (!shouldAutoShowChangelog()) return;
    changelogAutoTimer = setTimeout(() => {
      changelogAutoTimer = 0;
      if (!shouldAutoShowChangelog()) return;
      if (changelogDialog || isAnyBlockingOverlayOpen()) return;
      openChangelogDialog(VERSION);
    }, CHANGELOG_AUTO_DELAY_MS);
  }

  function closeRemoteUpdateToast() {
    if (updateToastEl) {
      try { updateToastEl.remove(); } catch (_) { }
      updateToastEl = null;
    }
    const existing = document.getElementById(UPDATE_TOAST_ID);
    if (existing) existing.remove();
  }

  function dismissRemoteUpdateToast(ver) {
    const v = String(ver || getRemoteUpdateInfo()?.version || '').trim();
    if (v) gmSet(UPDATE_DISMISSED_KEY, v);
    closeRemoteUpdateToast();
  }

  function showRemoteUpdateToast(info) {
    if (!info || !info.version || !document.body) return null;
    if (compareSemver(info.version, VERSION) <= 0) return null;
    if (String(gmGet(UPDATE_DISMISSED_KEY, '') || '').trim() === info.version) return null;
    ensureChangelogStyle();
    closeRemoteUpdateToast();

    const toast = document.createElement('div');
    toast.id = UPDATE_TOAST_ID;
    toast.setAttribute('role', 'status');
    toast.setAttribute('data-qsbt-ignore', '1');

    const head = document.createElement('div');
    head.className = 'qsb-up-head';
    const badge = document.createElement('span');
    badge.className = 'qsb-up-badge';
    badge.textContent = '发现新版本';
    const title = document.createElement('span');
    title.className = 'qsb-up-title';
    title.textContent = `${info.version}（当前 ${VERSION}）`;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'qsb-up-close';
    closeBtn.setAttribute('aria-label', '关闭更新提醒');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => dismissRemoteUpdateToast(info.version));
    head.appendChild(badge);
    head.appendChild(title);
    head.appendChild(closeBtn);

    const desc = document.createElement('p');
    desc.className = 'qsb-up-desc';
    desc.textContent = info.summary || '脚本已发布新版本，点击「立即更新」跳转到篡改猴确认升级。';

    const actions = document.createElement('div');
    actions.className = 'qsb-up-actions';
    const laterBtn = document.createElement('button');
    laterBtn.type = 'button';
    laterBtn.className = 'qsb-up-later';
    laterBtn.textContent = '暂不更新';
    laterBtn.addEventListener('click', () => dismissRemoteUpdateToast(info.version));

    const goBtn = document.createElement('button');
    goBtn.type = 'button';
    goBtn.className = 'qsb-up-go';
    goBtn.textContent = '立即更新';
    let opened = false;
    goBtn.addEventListener('click', () => {
      if (opened) {
        try { location.reload(); } catch (_) { }
        return;
      }
      openScriptInstallPage();
      opened = true;
      desc.textContent = '已在篡改猴中打开安装页：点击「更新 / 重新安装」后，刷新本页即可生效。';
      goBtn.textContent = '刷新本页';
    });

    actions.appendChild(laterBtn);
    actions.appendChild(goBtn);
    toast.appendChild(head);
    toast.appendChild(desc);
    toast.appendChild(actions);

    const anchorBtn = document.getElementById(CHANGELOG_BTN_ID);
    if (anchorBtn && typeof anchorBtn.getBoundingClientRect === 'function') {
      const r = anchorBtn.getBoundingClientRect();
      if (r && (r.bottom || r.right)) {
        toast.style.top = `${Math.max(8, (r.bottom || 0) + 10)}px`;
        const vw = window.innerWidth || document.documentElement.clientWidth || 1920;
        const width = r.width || 20;
        toast.style.right = `${Math.max(8, vw - (r.right || width) - (20 - width) / 2)}px`;
      }
    }

    document.body.appendChild(toast);
    updateToastEl = toast;
    return toast;
  }

  function checkRemoteScriptUpdate() {
    if (isOpsHost()) return Promise.resolve(null);
    if (typeof GM_xmlhttpRequest !== 'function') return Promise.resolve(null);
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return Promise.resolve(null);
    return new Promise(resolve => {
      try {
        GM_xmlhttpRequest({
          method: 'GET',
          url: `${SCRIPT_DOWNLOAD_URL}?_t=${Math.floor(Date.now() / 600000)}`,
          timeout: 8000,
          onload: r => {
            if (!r || r.status < 200 || r.status >= 300) {
              resolve(null);
              return;
            }
            const meta = parseRemoteUpdateMeta(r.responseText);
            if (!meta) {
              resolve(null);
              return;
            }
            if (compareSemver(meta.version, VERSION) > 0) {
              const info = { ...meta, checkedAt: Date.now() };
              gmSet(UPDATE_INFO_KEY, info);
              updateChangelogDot();
              if (!changelogDialog && !isAnyBlockingOverlayOpen()) {
                showRemoteUpdateToast(info);
              }
              resolve(info);
              return;
            }
            gmDel(UPDATE_INFO_KEY);
            updateChangelogDot();
            resolve(null);
          },
          onerror: () => resolve(null),
          ontimeout: () => resolve(null)
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  function scheduleRemoteUpdateCheck() {
    if (updateCheckTimer) {
      clearTimeout(updateCheckTimer);
      updateCheckTimer = 0;
    }
    if (isOpsHost()) return;
    if (!getSettingPref('autoCheckUpdate')) return;
    updateCheckTimer = setTimeout(() => {
      updateCheckTimer = 0;
      if (!getSettingPref('autoCheckUpdate')) return;
      checkRemoteScriptUpdate();
    }, UPDATE_CHECK_DELAY_MS);
  }

  function cleanupChangelog() {
    if (changelogAutoTimer) {
      clearTimeout(changelogAutoTimer);
      changelogAutoTimer = 0;
    }
    if (updateCheckTimer) {
      clearTimeout(updateCheckTimer);
      updateCheckTimer = 0;
    }
    closeRemoteUpdateToast();
    if (changelogDialog) {
      const d = changelogDialog;
      changelogDialog = null;
      try { if (typeof d.close === 'function' && d.open) d.close(); } catch (_) { }
      try { d.remove(); } catch (_) { }
    }
    const existing = document.getElementById(CHANGELOG_DIALOG_ID);
    if (existing) existing.remove();
    const btn = document.getElementById(CHANGELOG_BTN_ID);
    if (btn) btn.remove();
    const style = document.getElementById(CHANGELOG_STYLE_ID);
    if (style) style.remove();
  }

  // ═══════════════════════════════════════════════════════════════
  // 功能 8：门户顶栏设置按钮与脚本配置弹窗（原生 <dialog>）
  // 齿轮图标始终常驻门户顶栏，用于实时启停各业务页面模块侵入及调整偏好配置。
  // ═══════════════════════════════════════════════════════════════
  const SETTINGS_BTN_ID = 'qsb-settings-btn';
  const SETTINGS_DIALOG_ID = 'qsb-settings-dialog';
  const SETTINGS_STYLE_ID = 'qsb-settings-style';

  let settingsDialog = null;
  let settingsActiveTab = 'modules';
  let settingsNoticeTimer = 0;

  const SETTINGS_CSS = `
    #${SETTINGS_BTN_ID} { position:relative; display:inline-flex; align-items:center; }
    #${SETTINGS_BTN_ID} svg { width:1em; height:1em; }
    .qsb-st-dot {
      position:absolute; top:-2px; right:-3px; width:7px; height:7px; border-radius:50%;
      pointer-events:none; box-shadow:0 0 0 1.5px #fff;
    }
    .qsb-st-dot--partial { background:#faad14; }
    .qsb-st-dot--paused { background:#8c8c8c; }
    #${SETTINGS_DIALOG_ID} {
      padding:0; margin:auto; border:1px solid #e5e7eb; border-radius:12px;
      width:min(560px, calc(100vw - 28px)); max-height:min(660px, calc(100vh - 48px));
      background:#fff; color:#1d2129; box-shadow:0 20px 48px rgba(15, 23, 42, .18);
      font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
      font-size:13.5px; line-height:1.55; overflow:hidden;
    }
    #${SETTINGS_DIALOG_ID}[open] { display:flex; flex-direction:column; }
    #${SETTINGS_DIALOG_ID}:modal { overscroll-behavior:contain; }
    #${SETTINGS_DIALOG_ID}::backdrop {
      background:rgba(15, 23, 42, .45); backdrop-filter:blur(2px);
      overflow:hidden; overscroll-behavior:contain;
    }
    .qsb-st-head {
      padding:16px 18px 14px; border-bottom:1px solid #f0f1f4;
      display:flex; align-items:flex-start; justify-content:space-between; gap:12px; flex:none;
    }
    .qsb-st-head-main { min-width:0; }
    .qsb-st-title-row { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
    .qsb-st-title { margin:0; font-size:16px; font-weight:600; color:#14181f; letter-spacing:-0.01em; }
    .qsb-st-ver {
      display:inline-flex; align-items:center; padding:1px 8px; border-radius:999px;
      background:#f2f3f5; color:#4e5969; font-size:11.5px; font-weight:600;
      font-variant-numeric:tabular-nums;
    }
    .qsb-st-sub { margin:4px 0 0; font-size:12.5px; color:#5c6573; }
    .qsb-st-close {
      flex:none; width:28px; height:28px; padding:0; border:0; border-radius:6px;
      background:transparent; color:#6b7280; cursor:pointer;
      display:inline-flex; align-items:center; justify-content:center;
      transition:background .15s, color .15s;
    }
    .qsb-st-close:hover { background:#f2f3f5; color:#1d2129; }
    .qsb-st-close:focus-visible { outline:2px solid #1677ff; outline-offset:1px; }
    .qsb-st-tabs {
      display:flex; align-items:center; gap:6px; padding:8px 18px;
      border-bottom:1px solid #f0f1f4; background:#fafbfc; flex:none;
    }
    .qsb-st-tab {
      flex:none; padding:5px 12px; border:1px solid transparent; border-radius:999px;
      background:transparent; color:#5c6573; font-size:12.5px; font-weight:500;
      cursor:pointer; transition:all .15s;
    }
    .qsb-st-tab:hover { color:#1d2129; background:#eef1f6; }
    .qsb-st-tab[aria-selected="true"] {
      background:#fff; color:#1677ff; border-color:#bae0ff; font-weight:600;
      box-shadow:0 1px 2px rgba(22, 119, 255, .08);
    }
    .qsb-st-tab:focus-visible { outline:2px solid #1677ff; outline-offset:1px; }
    .qsb-st-body {
      flex:1; min-height:0; overflow-y:auto; padding:14px 18px 16px;
      overscroll-behavior:contain; display:flex; flex-direction:column; gap:14px;
    }
    .qsb-st-body::-webkit-scrollbar { width:6px; }
    .qsb-st-body::-webkit-scrollbar-thumb { background:#d4d8e1; border-radius:4px; }
    .qsb-st-master {
      padding:12px 14px; border-radius:10px; border:1px solid #d6e4ff; background:#f5f9ff;
      display:flex; align-items:center; justify-content:space-between; gap:14px;
    }
    .qsb-st-master--off {
      border-color:#e5e7eb; background:#f7f8fa;
    }
    .qsb-st-sec-title {
      margin:0 0 8px; font-size:12px; font-weight:600; color:#86909c;
      letter-spacing:0.02em; display:flex; align-items:center; justify-content:space-between;
    }
    .qsb-st-list {
      display:flex; flex-direction:column; gap:8px; transition:opacity .15s;
    }
    .qsb-st-list--muted { opacity:0.58; }
    .qsb-st-row {
      padding:10px 12px; border:1px solid #eef0f4; border-radius:9px; background:#fcfcfd;
      display:flex; align-items:center; justify-content:space-between; gap:14px;
    }
    .qsb-st-row-info { flex:1; min-width:0; }
    .qsb-st-row-head { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
    .qsb-st-row-label { font-size:13.5px; font-weight:600; color:#1d2129; }
    .qsb-st-pill {
      display:inline-flex; align-items:center; padding:0 6px; border-radius:4px;
      font-size:11px; font-weight:600; line-height:18px;
    }
    .qsb-st-pill--cur { background:#e6f4ff; color:#0958d9; }
    .qsb-st-pill--ops { background:#f3f0ff; color:#531dab; }
    .qsb-st-row-desc { margin:3px 0 0; font-size:12px; color:#5c6573; line-height:1.5; }
    .qsb-st-switch {
      position:relative; flex:none; display:inline-flex; align-items:center; cursor:pointer;
    }
    .qsb-st-switch input {
      position:absolute; opacity:0; width:38px; height:22px; margin:0; cursor:pointer;
    }
    .qsb-st-track {
      width:38px; height:22px; border-radius:999px; background:#cbd2dc;
      position:relative; transition:background .18s ease;
    }
    .qsb-st-track::after {
      content:""; position:absolute; top:2px; left:2px; width:18px; height:18px;
      border-radius:50%; background:#fff; box-shadow:0 1px 3px rgba(15, 23, 42, .22);
      transition:transform .18s ease;
    }
    .qsb-st-switch input:checked + .qsb-st-track { background:#1677ff; }
    .qsb-st-switch input:checked + .qsb-st-track::after { transform:translateX(16px); }
    .qsb-st-switch input:focus-visible + .qsb-st-track { outline:2px solid #1677ff; outline-offset:2px; }
    .qsb-st-switch input:disabled { cursor:not-allowed; }
    .qsb-st-switch input:disabled + .qsb-st-track { opacity:0.5; cursor:not-allowed; }
    @media (prefers-reduced-motion: reduce) {
      .qsb-st-track, .qsb-st-track::after { transition:none; }
    }
    .qsb-st-select {
      flex:none; height:30px; padding:0 10px; border:1px solid #d9dce3; border-radius:7px;
      background:#fff; color:#1d2129; font-size:12.5px; cursor:pointer;
    }
    .qsb-st-select:focus-visible { outline:2px solid #1677ff; outline-offset:1px; }
    .qsb-st-select:disabled { background:#f5f6f8; color:#9aa1ad; cursor:not-allowed; }
    .qsb-st-inline-ctl { display:inline-flex; align-items:center; gap:6px; flex:none; }
    .qsb-st-mini-btn {
      height:30px; padding:0 10px; border:1px solid #d9dce3; border-radius:7px;
      background:#fff; color:#4e5969; font-size:12px; cursor:pointer;
      transition:background .12s, color .12s, border-color .12s;
    }
    .qsb-st-mini-btn:hover { background:#fff1f0; color:#cf1322; border-color:#ffa39e; }
    .qsb-st-mini-btn:disabled { opacity:0.5; cursor:not-allowed; }
    .qsb-st-foot {
      padding:12px 18px; border-top:1px solid #f0f1f4; background:#fafbfc;
      display:flex; align-items:center; justify-content:space-between; gap:12px; flex:none;
    }
    .qsb-st-reset-btn {
      padding:6px 11px; border:1px solid #d9dce3; border-radius:7px; background:#fff;
      color:#4e5969; font-size:12.5px; font-weight:500; cursor:pointer;
      transition:border-color .15s, color .15s, background .15s;
    }
    .qsb-st-reset-btn:hover { color:#cf1322; border-color:#ffa39e; background:#fff1f0; }
    .qsb-st-reset-btn:focus-visible { outline:2px solid #1677ff; outline-offset:1px; }
    .qsb-st-foot-right { display:flex; align-items:center; gap:10px; }
    .qsb-st-status { font-size:12px; color:#86909c; }
    .qsb-st-ok-btn {
      padding:6px 16px; border:0; border-radius:7px; background:#1677ff; color:#fff;
      font-size:13px; font-weight:500; cursor:pointer; transition:background .15s;
    }
    .qsb-st-ok-btn:hover { background:#0958d9; }
    .qsb-st-ok-btn:focus-visible { outline:2px solid #1677ff; outline-offset:2px; }
  `;

  function ensureSettingsStyle() {
    if (document.getElementById(SETTINGS_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = SETTINGS_STYLE_ID;
    style.textContent = SETTINGS_CSS;
    document.head.appendChild(style);
  }

  function updateSettingsBtnIndicator() {
    const btn = document.getElementById(SETTINGS_BTN_ID);
    if (!btn) return;
    const s = getSettings();
    const disabledCount = countDisabledModules(s);
    let dot = btn.querySelector('.qsb-st-dot');
    let nextCls = '';
    let nextTitle = '脚本设置';
    if (!s.enabled) {
      nextCls = 'qsb-st-dot qsb-st-dot--paused';
      nextTitle = '脚本设置（页面增强已暂停）';
    } else if (disabledCount > 0) {
      nextCls = 'qsb-st-dot qsb-st-dot--partial';
      nextTitle = `脚本设置（已停用 ${disabledCount} 个页面模块）`;
    }
    if (nextCls) {
      if (!dot) {
        dot = document.createElement('span');
        dot.setAttribute('aria-hidden', 'true');
        btn.appendChild(dot);
      }
      if (dot.className !== nextCls) dot.className = nextCls;
    } else if (dot) {
      dot.remove();
    }
    if (btn.title !== nextTitle) btn.title = nextTitle;
  }

  function buildSettingsButton() {
    const btn = document.createElement('span');
    btn.id = SETTINGS_BTN_ID;
    btn.className = 'anticon text-[#8B909F] hover:text-main-color text-[20px] cursor-pointer';
    btn.setAttribute('data-qsbt-ignore', '1');
    btn.setAttribute('role', 'button');
    btn.setAttribute('tabindex', '0');
    btn.setAttribute('aria-label', '脚本设置');
    btn.title = '脚本设置';
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" '
      + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + '<circle cx="12" cy="12" r="3"></circle>'
      + '<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>';
    const onActivate = e => {
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      if (ticketInboxPanel) closeTicketInboxPanel();
      if (changelogDialog) closeChangelogDialog();
      if (settingsDialog) { closeSettingsDialog(); return; }
      openSettingsDialog();
    };
    btn.addEventListener('click', onActivate);
    btn.addEventListener('keydown', e => {
      if (e && (e.key === 'Enter' || e.key === ' ')) onActivate(e);
    });
    return btn;
  }

  function mountSettingsButton() {
    if (document.getElementById(SETTINGS_BTN_ID)) {
      updateSettingsBtnIndicator();
      return;
    }
    const found = findHeaderCluster();
    if (!found) return;
    found.cluster.insertBefore(buildSettingsButton(), found.trigger);
    updateSettingsBtnIndicator();
  }

  function buildSettingsSwitch({ id, checked, label, disabled = false, onChange }) {
    const wrap = document.createElement('label');
    wrap.className = 'qsb-st-switch';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.id = id;
    input.checked = Boolean(checked);
    input.disabled = Boolean(disabled);
    input.setAttribute('role', 'switch');
    input.setAttribute('aria-label', label);
    input.setAttribute('aria-checked', String(Boolean(checked)));
    input.addEventListener('change', () => {
      input.setAttribute('aria-checked', String(Boolean(input.checked)));
      onChange(Boolean(input.checked));
    });
    const track = document.createElement('span');
    track.className = 'qsb-st-track';
    track.setAttribute('aria-hidden', 'true');
    wrap.appendChild(input);
    wrap.appendChild(track);
    return wrap;
  }

  function buildSettingsRow({ label, desc, pills = [], control }) {
    const row = document.createElement('div');
    row.className = 'qsb-st-row';
    const info = document.createElement('div');
    info.className = 'qsb-st-row-info';
    const head = document.createElement('div');
    head.className = 'qsb-st-row-head';
    const title = document.createElement('span');
    title.className = 'qsb-st-row-label';
    title.textContent = label;
    head.appendChild(title);
    for (const p of pills) {
      const tag = document.createElement('span');
      tag.className = `qsb-st-pill ${p.cls}`;
      tag.textContent = p.text;
      head.appendChild(tag);
    }
    info.appendChild(head);
    if (desc) {
      const p = document.createElement('p');
      p.className = 'qsb-st-row-desc';
      p.textContent = desc;
      info.appendChild(p);
    }
    row.appendChild(info);
    if (control) row.appendChild(control);
    return row;
  }

  function setSettingsStatusMsg(dialog, text) {
    const el = dialog?.querySelector?.('.qsb-st-status');
    if (!el) return;
    el.textContent = text;
    if (settingsNoticeTimer) {
      clearTimeout(settingsNoticeTimer);
      settingsNoticeTimer = 0;
    }
    if (text && text !== '修改已自动保存并即时生效') {
      settingsNoticeTimer = setTimeout(() => {
        settingsNoticeTimer = 0;
        if (el.isConnected) el.textContent = '修改已自动保存并即时生效';
      }, 2200);
    }
  }

  function renderSettingsDialogContent(dialog, tab = settingsActiveTab, statusMsg = '') {
    settingsActiveTab = tab === 'general' ? 'general' : 'modules';
    const s = getSettings();
    const curPath = typeof location !== 'undefined' ? String(location.pathname || '') : '';
    while (dialog.firstChild) dialog.removeChild(dialog.firstChild);

    // 1. 头部
    const head = document.createElement('div');
    head.className = 'qsb-st-head';
    const headMain = document.createElement('div');
    headMain.className = 'qsb-st-head-main';
    const titleRow = document.createElement('div');
    titleRow.className = 'qsb-st-title-row';
    const h2 = document.createElement('h2');
    h2.id = 'qsb-st-title';
    h2.className = 'qsb-st-title';
    h2.textContent = '取数宝后台助手 · 设置';
    const ver = document.createElement('span');
    ver.className = 'qsb-st-ver';
    ver.textContent = VERSION;
    titleRow.appendChild(h2);
    titleRow.appendChild(ver);
    const sub = document.createElement('p');
    sub.className = 'qsb-st-sub';
    sub.textContent = '按需控制脚本对各页面模块的侵入与运行偏好，关闭模块后立即恢复页面原生状态。';
    headMain.appendChild(titleRow);
    headMain.appendChild(sub);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'qsb-st-close';
    closeBtn.setAttribute('aria-label', '关闭设置');
    closeBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';
    closeBtn.addEventListener('click', () => closeSettingsDialog());
    head.appendChild(headMain);
    head.appendChild(closeBtn);
    dialog.appendChild(head);

    // 2. 分组 Tab
    const tabs = document.createElement('div');
    tabs.className = 'qsb-st-tabs';
    tabs.setAttribute('role', 'tablist');
    const tabDefs = [
      { key: 'modules', label: '模块侵入控制' },
      { key: 'general', label: '顶栏与偏好配置' },
    ];
    for (const td of tabDefs) {
      const tb = document.createElement('button');
      tb.type = 'button';
      tb.className = 'qsb-st-tab';
      tb.setAttribute('role', 'tab');
      tb.setAttribute('data-tab', td.key);
      tb.setAttribute('aria-selected', td.key === settingsActiveTab ? 'true' : 'false');
      tb.textContent = td.label;
      tb.addEventListener('click', () => renderSettingsDialogContent(dialog, td.key));
      tabs.appendChild(tb);
    }
    dialog.appendChild(tabs);

    // 3. 主内容区
    const body = document.createElement('div');
    body.className = 'qsb-st-body';

    if (settingsActiveTab === 'modules') {
      // 总开关卡片
      const master = document.createElement('div');
      master.className = s.enabled ? 'qsb-st-master' : 'qsb-st-master qsb-st-master--off';
      const masterInfo = document.createElement('div');
      masterInfo.className = 'qsb-st-row-info';
      const masterTitle = document.createElement('div');
      masterTitle.className = 'qsb-st-row-label';
      masterTitle.textContent = '启用页面模块增强（总开关）';
      const masterDesc = document.createElement('p');
      masterDesc.className = 'qsb-st-row-desc';
      masterDesc.textContent = s.enabled
        ? '已开启，按下方各模块开关对业务页面进行增强；关闭可一键暂停全部页面侵入。'
        : '已暂停全部页面模块侵入，当前页面已恢复原生状态；重新开启将还原下方配置。';
      masterInfo.appendChild(masterTitle);
      masterInfo.appendChild(masterDesc);
      master.appendChild(masterInfo);
      master.appendChild(buildSettingsSwitch({
        id: 'qsb-st-master-enabled',
        checked: s.enabled,
        label: '启用页面模块增强（总开关）',
        onChange: checked => {
          updateSettings({ enabled: checked });
          renderSettingsDialogContent(dialog, 'modules', checked ? '已恢复页面模块增强' : '已暂停全部页面模块侵入');
        },
      }));
      body.appendChild(master);

      // 分模块列表
      const sec = document.createElement('div');
      const secTitle = document.createElement('div');
      secTitle.className = 'qsb-st-sec-title';
      const activeCount = SETTINGS_MODULE_META.filter(m => s.modules[m.key] !== false).length;
      const stLeft = document.createElement('span');
      stLeft.textContent = '按业务模块控制';
      const stRight = document.createElement('span');
      stRight.textContent = s.enabled ? `已启用 ${activeCount}/${SETTINGS_MODULE_META.length}` : '总开关已暂停';
      secTitle.appendChild(stLeft);
      secTitle.appendChild(stRight);
      sec.appendChild(secTitle);

      const list = document.createElement('div');
      list.className = s.enabled ? 'qsb-st-list' : 'qsb-st-list qsb-st-list--muted';
      for (const meta of SETTINGS_MODULE_META) {
        const pills = [];
        if (meta.route && meta.route.test(curPath)) {
          pills.push({ text: '当前页', cls: 'qsb-st-pill--cur' });
        }
        if (meta.scope === 'ops') {
          pills.push({ text: '运维页', cls: 'qsb-st-pill--ops' });
        }
        list.appendChild(buildSettingsRow({
          label: meta.label,
          desc: meta.desc,
          pills,
          control: buildSettingsSwitch({
            id: `qsb-st-mod-${meta.key}`,
            checked: s.modules[meta.key] !== false,
            label: `启用${meta.label}模块`,
            onChange: checked => {
              updateSettings({ modules: { [meta.key]: checked } });
              renderSettingsDialogContent(dialog, 'modules', `${meta.label}已${checked ? '启用' : '停用'}`);
            },
          }),
        }));
      }
      sec.appendChild(list);
      body.appendChild(sec);
    } else {
      // Tab 2: 顶栏图标显示
      const hdrSec = document.createElement('div');
      const hdrTitle = document.createElement('div');
      hdrTitle.className = 'qsb-st-sec-title';
      const hdrSpan = document.createElement('span');
      hdrSpan.textContent = '门户顶栏图标显示（设置按钮始终保留）';
      hdrTitle.appendChild(hdrSpan);
      hdrSec.appendChild(hdrTitle);

      const hdrList = document.createElement('div');
      hdrList.className = 'qsb-st-list';
      for (const hm of SETTINGS_HEADER_META) {
        hdrList.appendChild(buildSettingsRow({
          label: hm.label,
          desc: hm.desc,
          control: buildSettingsSwitch({
            id: `qsb-st-hdr-${hm.key}`,
            checked: s.header[hm.key] !== false,
            label: `显示${hm.label}`,
            onChange: checked => {
              updateSettings({ header: { [hm.key]: checked } });
              renderSettingsDialogContent(dialog, 'general', `${hm.label}已${checked ? '显示' : '隐藏'}`);
            },
          }),
        }));
      }
      hdrSec.appendChild(hdrList);
      body.appendChild(hdrSec);

      // 行为与偏好配置
      const prefSec = document.createElement('div');
      const prefTitle = document.createElement('div');
      prefTitle.className = 'qsb-st-sec-title';
      const prefSpan = document.createElement('span');
      prefSpan.textContent = '行为与偏好';
      prefTitle.appendChild(prefSpan);
      prefSec.appendChild(prefTitle);

      const prefList = document.createElement('div');
      prefList.className = 'qsb-st-list';

      prefList.appendChild(buildSettingsRow({
        label: '运行记录报错自动预加载',
        desc: '进入任务运行记录页时低并发预加载异常报错详情；关闭后改为仅悬停时按需查询，减少后台请求。',
        control: buildSettingsSwitch({
          id: 'qsb-st-pref-errorPreload',
          checked: s.prefs.errorPreload !== false,
          label: '运行记录报错自动预加载',
          onChange: checked => {
            updateSettings({ prefs: { errorPreload: checked } });
            renderSettingsDialogContent(dialog, 'general', `报错自动预加载已${checked ? '开启' : '关闭'}`);
          },
        }),
      }));

      const cacheCtl = document.createElement('div');
      cacheCtl.className = 'qsb-st-inline-ctl';
      const cacheSelect = document.createElement('select');
      cacheSelect.id = 'qsb-st-pref-runAnalysisCacheDays';
      cacheSelect.className = 'qsb-st-select';
      cacheSelect.setAttribute('aria-label', '运行情况本地缓存天数');
      cacheSelect.disabled = s.modules.runAnalysis === false || s.enabled === false;
      for (const days of SETTINGS_CACHE_DAYS_OPTIONS) {
        const opt = document.createElement('option');
        opt.value = String(days);
        opt.textContent = days === 0 ? '关闭缓存' : `保留 ${days} 天`;
        if (Number(s.prefs.runAnalysisCacheDays) === days) opt.selected = true;
        cacheSelect.appendChild(opt);
      }
      cacheSelect.value = String(getRunAnalysisCacheDays());
      cacheSelect.addEventListener('change', () => {
        const days = Number(cacheSelect.value);
        updateSettings({ prefs: { runAnalysisCacheDays: days } });
        if (days > 0) {
          try { raCache.prune(days); } catch (_) { }
        }
        setSettingsStatusMsg(dialog, days === 0 ? '已关闭运行情况本地缓存' : `运行情况缓存保留天数已设为 ${days} 天`);
      });
      const clearCacheBtn = document.createElement('button');
      clearCacheBtn.type = 'button';
      clearCacheBtn.id = 'qsb-st-pref-clearRunAnalysisCache';
      clearCacheBtn.className = 'qsb-st-mini-btn';
      clearCacheBtn.textContent = '清空缓存';
      clearCacheBtn.addEventListener('click', async () => {
        clearCacheBtn.disabled = true;
        try {
          await raCache.clearAll();
          setSettingsStatusMsg(dialog, '已清空全部运行情况本地缓存');
        } catch (_) {
          setSettingsStatusMsg(dialog, '清空缓存失败，请稍后重试');
        } finally {
          clearCacheBtn.disabled = false;
        }
      });
      cacheCtl.appendChild(cacheSelect);
      cacheCtl.appendChild(clearCacheBtn);
      prefList.appendChild(buildSettingsRow({
        label: '运行情况本地缓存天数',
        desc: '按租户与日期在 IndexedDB 中缓存运行事实，历史日期秒开、今天先出缓存再自动增量更新；超期记录自动清理。',
        control: cacheCtl,
      }));

      prefList.appendChild(buildSettingsRow({
        label: '工单状态后台静默同步',
        desc: '页面可见且存在未完结工单与缓存登录态时，定时拉取运维状态并刷新顶栏红点。',
        control: buildSettingsSwitch({
          id: 'qsb-st-pref-ticketSilentSync',
          checked: s.prefs.ticketSilentSync !== false,
          label: '工单状态后台静默同步',
          onChange: checked => {
            updateSettings({ prefs: { ticketSilentSync: checked } });
            renderSettingsDialogContent(dialog, 'general', `工单静默同步已${checked ? '开启' : '关闭'}`);
          },
        }),
      }));

      const syncSelect = document.createElement('select');
      syncSelect.id = 'qsb-st-pref-ticketSilentSyncMinutes';
      syncSelect.className = 'qsb-st-select';
      syncSelect.setAttribute('aria-label', '工单静默同步间隔');
      syncSelect.disabled = s.prefs.ticketSilentSync === false || s.header.ticketInbox === false;
      for (const mins of SETTINGS_SYNC_INTERVAL_OPTIONS) {
        const opt = document.createElement('option');
        opt.value = String(mins);
        opt.textContent = `每 ${mins} 分钟`;
        if (Number(s.prefs.ticketSilentSyncMinutes) === mins) opt.selected = true;
        syncSelect.appendChild(opt);
      }
      syncSelect.value = String(s.prefs.ticketSilentSyncMinutes || 5);
      syncSelect.addEventListener('change', () => {
        const mins = Number(syncSelect.value) || 5;
        updateSettings({ prefs: { ticketSilentSyncMinutes: mins } });
        setSettingsStatusMsg(dialog, `工单静默同步间隔已设为 ${mins} 分钟`);
      });
      prefList.appendChild(buildSettingsRow({
        label: '工单静默同步间隔',
        desc: '跨标签页共享节流周期，仅在开启「工单历史」与「后台静默同步」时生效。',
        control: syncSelect,
      }));

      prefList.appendChild(buildSettingsRow({
        label: '启动时检测脚本更新',
        desc: '脚本加载时静默检查远端新版本，发现更新后在顶栏书本标红点并弹出升级提示。',
        control: buildSettingsSwitch({
          id: 'qsb-st-pref-autoCheckUpdate',
          checked: s.prefs.autoCheckUpdate !== false,
          label: '启动时检测脚本更新',
          onChange: checked => {
            updateSettings({ prefs: { autoCheckUpdate: checked } });
            renderSettingsDialogContent(dialog, 'general', `启动更新检测已${checked ? '开启' : '关闭'}`);
          },
        }),
      }));

      prefList.appendChild(buildSettingsRow({
        label: '升版自动弹出更新公告',
        desc: '脚本升级后首次进入取数宝后台自动展示一次新版本亮点弹窗。',
        control: buildSettingsSwitch({
          id: 'qsb-st-pref-autoOpenChangelog',
          checked: s.prefs.autoOpenChangelog !== false,
          label: '升版自动弹出更新公告',
          onChange: checked => {
            updateSettings({ prefs: { autoOpenChangelog: checked } });
            renderSettingsDialogContent(dialog, 'general', `升版自动弹窗已${checked ? '开启' : '关闭'}`);
          },
        }),
      }));

      prefSec.appendChild(prefList);
      body.appendChild(prefSec);
    }
    dialog.appendChild(body);

    // 4. 底部操作栏
    const foot = document.createElement('div');
    foot.className = 'qsb-st-foot';
    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'qsb-st-reset-btn';
    resetBtn.textContent = '恢复默认';
    resetBtn.addEventListener('click', () => {
      resetSettings();
      renderSettingsDialogContent(dialog, settingsActiveTab, '已恢复默认设置');
    });

    const footRight = document.createElement('div');
    footRight.className = 'qsb-st-foot-right';
    const status = document.createElement('span');
    status.className = 'qsb-st-status';
    status.textContent = statusMsg || '修改已自动保存并即时生效';
    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'qsb-st-ok-btn';
    okBtn.textContent = '完成';
    okBtn.addEventListener('click', () => closeSettingsDialog());
    footRight.appendChild(status);
    footRight.appendChild(okBtn);

    foot.appendChild(resetBtn);
    foot.appendChild(footRight);
    dialog.appendChild(foot);

    if (statusMsg) setSettingsStatusMsg(dialog, statusMsg);
  }

  function finalizeSettingsClose(dialog) {
    if (settingsNoticeTimer) {
      clearTimeout(settingsNoticeTimer);
      settingsNoticeTimer = 0;
    }
    if (settingsDialog === dialog) settingsDialog = null;
    if (dialog && dialog.isConnected) {
      try { dialog.remove(); } catch (_) { }
    }
  }

  function closeSettingsDialog() {
    const dialog = settingsDialog || document.getElementById(SETTINGS_DIALOG_ID);
    if (!dialog) return;
    if (typeof dialog.close === 'function' && dialog.open) {
      try { dialog.close(); } catch (_) { }
    }
    finalizeSettingsClose(dialog);
  }

  function openSettingsDialog(tab = 'modules') {
    if (!document.body) return null;
    ensureSettingsStyle();
    if (ticketInboxPanel) closeTicketInboxPanel();
    if (changelogDialog) closeChangelogDialog();
    if (settingsDialog) {
      renderSettingsDialogContent(settingsDialog, tab);
      return settingsDialog;
    }

    const dialog = document.createElement('dialog');
    dialog.id = SETTINGS_DIALOG_ID;
    dialog.setAttribute('closedby', 'any');
    dialog.setAttribute('aria-labelledby', 'qsb-st-title');
    dialog.setAttribute('data-qsbt-ignore', '1');

    dialog.addEventListener('close', () => finalizeSettingsClose(dialog));

    /* 降级：缺少原生 dialog[closedby="any"] 时按指针边界检测实现点击遮罩关闭 */
    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      const isOutside = e => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', e => { pressedOutside = isOutside(e); });
      dialog.addEventListener('pointerup', e => { if (pressedOutside && isOutside(e)) closeSettingsDialog(); });
    }

    renderSettingsDialogContent(dialog, tab);
    document.body.appendChild(dialog);
    settingsDialog = dialog;
    if (typeof dialog.showModal === 'function') {
      try {
        dialog.showModal();
      } catch (_) {
        dialog.setAttribute('open', '');
      }
    } else {
      dialog.setAttribute('open', '');
    }
    return dialog;
  }

  function cleanupSettings() {
    closeSettingsDialog();
    const existing = document.getElementById(SETTINGS_DIALOG_ID);
    if (existing) existing.remove();
    const btn = document.getElementById(SETTINGS_BTN_ID);
    if (btn) btn.remove();
    const style = document.getElementById(SETTINGS_STYLE_ID);
    if (style) style.remove();
  }

  let inboxFocusBound = false;

  function onInboxFocusOrVisible() {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (!document.getElementById(TICKET_INBOX_BTN_ID)) return;
    updateTicketInboxBadge();
    maybeSilentSyncTicketInbox();
  }

  function cleanupTicketInbox() {
    headerButtonsMutating = false;
    ticketInboxSilentSyncing = false;
    if (inboxFocusBound) {
      inboxFocusBound = false;
      try { window.removeEventListener('focus', onInboxFocusOrVisible); } catch (_) { }
      try { document.removeEventListener('visibilitychange', onInboxFocusOrVisible); } catch (_) { }
    }
    if (ticketInboxRetryInterval) {
      clearInterval(ticketInboxRetryInterval);
      ticketInboxRetryInterval = 0;
    }
    if (ticketInboxSilentInterval) {
      clearInterval(ticketInboxSilentInterval);
      ticketInboxSilentInterval = 0;
    }
    closeTicketInboxPanel();
    if (ticketInboxObserver) {
      ticketInboxObserver.disconnect();
      ticketInboxObserver = null;
    }
    const btn = document.getElementById(TICKET_INBOX_BTN_ID);
    if (btn) btn.remove();
    const feedbackBtn = document.getElementById(FEEDBACK_BTN_ID);
    if (feedbackBtn) feedbackBtn.remove();
    const style = document.getElementById(TICKET_INBOX_STYLE_ID);
    if (style) style.remove();
  }

  function attachTicketInboxObserver() {
    if (!inboxFocusBound) {
      inboxFocusBound = true;
      try { window.addEventListener('focus', onInboxFocusOrVisible); } catch (_) { }
      try { document.addEventListener('visibilitychange', onInboxFocusOrVisible); } catch (_) { }
    }
    if (!ticketInboxSilentInterval) {
      ticketInboxSilentInterval = setInterval(maybeSilentSyncTicketInbox, TICKET_INBOX_SILENT_POLL_MS);
    }
    if (ticketInboxObserver || !document.body) return;
    ticketInboxObserver = new MutationObserver(() => {
      if (headerButtonsMutating || hasAllHeaderButtons()) return;
      mountHeaderButtons();
    });
    ticketInboxObserver.observe(document.body, { childList: true, subtree: true });
  }

  function ensureTicketInbox() {
    if (!document.body) return;
    ensureTicketInboxStyle();
    ensureChangelogStyle();
    ensureSettingsStyle();
    if (!hasAllHeaderButtons()) {
      mountHeaderButtons();
    }
    if (hasAllHeaderButtons()) {
      /* 已挂载：轮询期结束；后续 SPA 重渲染由观察者看守补挂 */
      if (ticketInboxRetryInterval) {
        clearInterval(ticketInboxRetryInterval);
        ticketInboxRetryInterval = 0;
      }
      attachTicketInboxObserver();
      return;
    }
    /* 首次挂载前用轮询等 SPA 头部渲染；挂载成功后切换为观察者看守 */
    if (!ticketInboxRetryInterval) {
      ticketInboxRetryInterval = setInterval(ensureTicketInbox, 1000);
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // 功能 7：运行情况与异常聚类（侧栏双菜单注入 + IndexedDB 缓存 + 动态绘制）
  // ═══════════════════════════════════════════════════════════════
  const RA_STYLE_ID = 'qsb-ra-style';
  const RA_ROOT_ID = 'qsb-ra-root';
  const RA_DIALOG_ID = 'qsb-ra-detail-dialog';
  const RA_NEG_WORDS_KEY = 'qsb_ra_negative_words_v1';
  const RA_DB_NAME = 'qsb_run_analysis_cache_v1';
  const RA_DB_STORE = 'daily_snapshots';
  const RA_DB_VERSION = 1;
  const RA_SNAPSHOT_SCHEMA = 2;
  const RA_CONCURRENCY = 3;
  const RA_REQ_STAGGER_MS = 80;
  const RA_PROGRESS_THROTTLE_MS = 350;

  const RA_SIDE_FLOW = '流程侧';
  const RA_SIDE_PLATFORM = '平台侧';
  const RA_SIDE_CUSTOMER = '客户侧';
  const RA_SIDE_UNCLASSIFIED = '未分类';
  const RA_SIDE_ORDER = [RA_SIDE_FLOW, RA_SIDE_PLATFORM, RA_SIDE_CUSTOMER, RA_SIDE_UNCLASSIFIED];
  const RA_SIDE_COLORS = {
    [RA_SIDE_FLOW]: '#f43f5e',
    [RA_SIDE_PLATFORM]: '#8b5cf6',
    [RA_SIDE_CUSTOMER]: '#0ea5e9',
    [RA_SIDE_UNCLASSIFIED]: '#94a3b8',
  };
  const RA_GANTT_COLORS = {
    altA: '#10b981',
    altB: '#3b82f6',
    recovered: '#f59e0b',
    failed: '#f43f5e',
    running: '#94a3b8',
  };

  function raEsc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function raTodayBeijingStr(nowMs = Date.now()) {
    const bj = new Date(nowMs + 8 * 3600000);
    const y = bj.getUTCFullYear();
    const m = String(bj.getUTCMonth() + 1).padStart(2, '0');
    const d = String(bj.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function raNowBeijingText(nowMs = Date.now()) {
    const bj = new Date(nowMs + 8 * 3600000);
    const p2 = n => String(n).padStart(2, '0');
    return `${bj.getUTCFullYear()}-${p2(bj.getUTCMonth() + 1)}-${p2(bj.getUTCDate())} `
      + `${p2(bj.getUTCHours())}:${p2(bj.getUTCMinutes())}:${p2(bj.getUTCSeconds())}`;
  }

  function raStepDate(dateStr, deltaDays) {
    const m = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const baseMs = m
      ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
      : Date.UTC(
        Number(raTodayBeijingStr().slice(0, 4)),
        Number(raTodayBeijingStr().slice(5, 7)) - 1,
        Number(raTodayBeijingStr().slice(8, 10))
      );
    const next = new Date(baseMs + (Number(deltaDays) || 0) * 86400000);
    const p2 = n => String(n).padStart(2, '0');
    return `${next.getUTCFullYear()}-${p2(next.getUTCMonth() + 1)}-${p2(next.getUTCDate())}`;
  }

  function raDateDiffDays(fromDateStr, toDateStr) {
    const a = String(fromDateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const b = String(toDateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!a || !b) return 0;
    const msA = Date.UTC(Number(a[1]), Number(a[2]) - 1, Number(a[3]));
    const msB = Date.UTC(Number(b[1]), Number(b[2]) - 1, Number(b[3]));
    return Math.round((msB - msA) / 86400000);
  }

  function raTimeStrToMs(s) {
    const str = String(s || '').trim();
    if (!str || str === '-' || str.length < 19) return null;
    const iso = str.slice(0, 19).replace(' ', 'T');
    const tail = str.slice(19).trim();
    const tz = /(?:Z|[+-]\d{2}:\d{2})$/i.test(tail) ? tail : '+08:00';
    const ms = Date.parse(iso + tz);
    return Number.isFinite(ms) ? ms : null;
  }

  function raMsToBeijingHHMM(ms) {
    const bj = new Date(ms + 8 * 3600000);
    const p2 = n => String(n).padStart(2, '0');
    return `${p2(bj.getUTCHours())}:${p2(bj.getUTCMinutes())}`;
  }

  function raHoursToHHMM(h) {
    const v = Math.max(0, Math.min(24, Number(h) || 0));
    const totalMin = Math.round(v * 60);
    const hh = Math.floor(totalMin / 60);
    const mm = totalMin % 60;
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  }

  function raFormatDurHours(h) {
    const totalMin = Math.max(1, Math.round((Number(h) || 0) * 60));
    const hh = Math.floor(totalMin / 60);
    const mm = totalMin % 60;
    return hh > 0 ? `${hh}时${mm}分` : `${mm}分`;
  }

  function raParseNegativeWords(raw) {
    if (!raw) return [];
    const parts = Array.isArray(raw) ? raw : String(raw).split(/[,，\n]/);
    const seen = [];
    for (const p of parts) {
      const s = String(p || '').trim();
      if (s && !seen.includes(s)) seen.push(s);
    }
    return seen;
  }

  function raClassifyErrorSide(code) {
    const c = String(code || '').trim();
    if (!c || c === '0000' || c === '0') return RA_SIDE_UNCLASSIFIED;
    if (/^\d{4}$/.test(c)) {
      if (c[0] === '3') return RA_SIDE_FLOW;
      if (c[0] === '2') return RA_SIDE_PLATFORM;
      if (c[0] === '1') return RA_SIDE_CUSTOMER;
    }
    return RA_SIDE_UNCLASSIFIED;
  }

  function raClassifyWorkStatus(rpaStatus, startTime, endTime) {
    const st = rpaStatus == null ? '' : String(rpaStatus).trim();
    const sStr = String(startTime || '').trim();
    const eStr = String(endTime || '').trim();
    const hasStart = Boolean(sStr && sStr !== '-');
    const hasEnd = Boolean(eStr && eStr !== '-');
    const isFailed = st === '3' || st === '4' || st === '失败';
    let isPending = false;
    if (isFailed || st === '1' || st === '5') {
      isPending = false;
    } else if (st === '2') {
      isPending = true;
    } else {
      isPending = !hasStart && !hasEnd;
    }
    const isRunning = !isFailed && !isPending && (st === '1' || (hasStart && !hasEnd));
    const isUnknown = !isFailed && !isPending && !isRunning && st !== '5';
    return { isFailed, isPending, isRunning, isUnknown };
  }

  function raBuildL1Fingerprint(rec) {
    if (!rec || typeof rec !== 'object') return '';
    return [
      String(rec.lastStartTime || ''),
      String(rec.lastEndTime || ''),
      String(rec.rpaStatus == null ? '' : rec.rpaStatus),
      String(rec.fileCollectionStatus == null ? '' : rec.fileCollectionStatus),
      String(rec.fileCollectionErrorCount == null ? '' : rec.fileCollectionErrorCount),
      String(rec.dbStatus == null ? '' : rec.dbStatus),
    ].join('|');
  }

  function raIsPlanTerminal(planRec) {
    if (!planRec || typeof planRec !== 'object') return false;
    const st = String(planRec.rpaStatus == null ? '' : planRec.rpaStatus).trim();
    if (st !== '3' && st !== '4' && st !== '5') return false;
    const works = Array.isArray(planRec.works) ? planRec.works : [];
    for (const w of works) {
      const ws = raClassifyWorkStatus(w.rpaStatus, w.startTime, w.endTime);
      if (ws.isRunning || ws.isPending) return false;
    }
    if (planRec.l4Status === 'missing' || planRec.l4Status === 'pending') return false;
    return true;
  }

  function raWorkCompareKey(w) {
    const sMs = raTimeStrToMs(w?.startTime);
    const eMs = raTimeStrToMs(w?.endTime);
    const primary = sMs != null ? sMs : (eMs != null ? eMs : -Infinity);
    const secondary = eMs != null ? eMs : -Infinity;
    return [primary, secondary, String(w?.workUuid || '')];
  }

  function raCompareWorkKeys(a, b) {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    if (a[2] !== b[2]) return a[2] < b[2] ? -1 : 1;
    return 0;
  }

  function raPickPlanLatestWork(planRec) {
    const works = Array.isArray(planRec?.works) ? planRec.works : [];
    if (!works.length) return null;
    // 若有正在运行的工作项，优先视其为最新状态
    const running = works.filter(w => {
      const ws = raClassifyWorkStatus(w.rpaStatus, w.startTime, w.endTime);
      return ws.isRunning;
    });
    if (running.length) {
      return running.reduce((best, cur) =>
        raCompareWorkKeys(raWorkCompareKey(cur), raWorkCompareKey(best)) > 0 ? cur : best
      );
    }
    // 按 (startMs, endMs, workUuid) 取最新；若全部无时间戳且有待运行，则取第一条待运行
    const withTime = works.filter(w => raTimeStrToMs(w.startTime) != null || raTimeStrToMs(w.endTime) != null);
    if (withTime.length) {
      const latestTimed = withTime.reduce((best, cur) =>
        raCompareWorkKeys(raWorkCompareKey(cur), raWorkCompareKey(best)) > 0 ? cur : best
      );
      // 若 L1 明确为待运行(2)且存在未开始的待运行尝试，按待运行处理
      if (String(planRec.rpaStatus || '') === '2') {
        const pend = works.find(w => raClassifyWorkStatus(w.rpaStatus, w.startTime, w.endTime).isPending);
        if (pend) return pend;
      }
      return latestTimed;
    }
    return works[works.length - 1];
  }

  /**
   * 合并单台机器人的重叠时段，避免同一台机器在同一时刻被重复计为多台并发。
   */
  function raMergeIntervals(intervals) {
    if (!intervals.length) return [];
    const sorted = intervals.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged = [sorted[0].slice()];
    for (let i = 1; i < sorted.length; i++) {
      const prev = merged[merged.length - 1];
      const cur = sorted[i];
      if (cur[0] <= prev[1]) {
        if (cur[1] > prev[1]) prev[1] = cur[1];
      } else {
        merged.push(cur.slice());
      }
    }
    return merged;
  }

  /**
   * 计算 24 小时每小时的并发执行机器人数（扫描线精确瞬时峰值 + 该小时活跃去重台数）。
   */
  function raComputeHourlyRobotConcurrency(workItems, dateStr, fetchedAtMs) {
    const dayStartMs = raTimeStrToMs(`${dateStr} 00:00:00`);
    const result = [];
    for (let h = 0; h < 24; h++) {
      const HH = String(h).padStart(2, '0');
      result.push({
        hour: h,
        label: `${HH}:00`,
        slot: `${HH}:00~${HH}:59`,
        peakRobots: 0,
        peakTime: '',
        activeRobots: 0,
      });
    }
    if (dayStartMs == null) return result;
    const dayEndMs = dayStartMs + 24 * 3600000;

    // 按机器人聚合时段并合并重叠区间
    const intervalsByBot = new Map();
    for (const w of workItems) {
      if (w.isPending) continue;
      const sMs = raTimeStrToMs(w.startTime);
      if (sMs == null) continue;
      let eMs = raTimeStrToMs(w.endTime);
      if (eMs == null) {
        if (!w.isRunning || fetchedAtMs == null) continue;
        eMs = fetchedAtMs;
      }
      if (eMs <= sMs) {
        const elSec = Number(w.elapsedTime) || 0;
        eMs = sMs + Math.max(elSec, 1) * 1000;
      }
      const cs = Math.max(dayStartMs, sMs);
      const ce = Math.min(dayEndMs, eMs);
      if (ce <= cs) continue;
      const botKey = String(w.botName || '未知机器人').trim() || '未知机器人';
      if (!intervalsByBot.has(botKey)) intervalsByBot.set(botKey, []);
      intervalsByBot.get(botKey).push([cs, ce]);
    }

    const mergedByBot = new Map();
    intervalsByBot.forEach((list, botKey) => {
      mergedByBot.set(botKey, raMergeIntervals(list));
    });

    for (let h = 0; h < 24; h++) {
      const hStart = dayStartMs + h * 3600000;
      const hEnd = hStart + 3600000;
      const events = [];
      let activeCount = 0;

      mergedByBot.forEach(intervals => {
        let botActiveInHour = false;
        for (const [s, e] of intervals) {
          if (e <= hStart || s >= hEnd) continue;
          botActiveInHour = true;
          const segS = Math.max(hStart, s);
          const segE = Math.min(hEnd, e);
          if (segE > segS) {
            events.push([segS, 1]);
            events.push([segE, -1]);
          }
        }
        if (botActiveInHour) activeCount++;
      });

      // 同一时间戳先出(-1)后进(+1)，无缝衔接不误计并发
      events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      let cur = 0;
      let peak = 0;
      let peakTs = null;
      for (const [ts, delta] of events) {
        cur += delta;
        if (cur > peak) {
          peak = cur;
          peakTs = ts;
        }
      }
      result[h].peakRobots = peak;
      result[h].activeRobots = activeCount;
      result[h].peakTime = peakTs != null ? raMsToBeijingHHMM(peakTs) : '';
    }
    return result;
  }

  /**
   * 纯计算：从单日快照派生全套指标、图表数据、甘特染色与最新 workId 异常聚类。
   */
  function raAnalyzeSnapshot(snapshot, { negativeWords = '' } = {}) {
    const empty = {
      date: snapshot?.date || '',
      tenantId: snapshot?.tenantId || '',
      tenantName: snapshot?.tenantName || '',
      fetchedAt: snapshot?.fetchedAt || '',
      complete: Boolean(snapshot?.complete),
      partial: Boolean(snapshot?.partial),
      robotLabel: '当前绑定机器人（名称）',
      negativeWords: [],
      negativeFilteredCount: 0,
      planStats: {
        total: 0, success: 0, failed: 0, running: 0, pending: 0, unknown: 0,
        finished: 0, successRate: null,
      },
      durationStats: {
        totalWorks: 0,
        totalRuntimeSeconds: 0,
        totalRuntimeHours: '0.00',
        earliestStart: '-',
        latestEnd: '-',
        totalSpanHours: '0.00',
        concurrencyMultiplier: '1.0',
        topDurationTasks: [],
      },
      hourlyRobots: raComputeHourlyRobotConcurrency([], snapshot?.date || raTodayBeijingStr(), null),
      peakHourSummary: null,
      ganttEntries: [],
      ganttBotNames: [],
      uniqueBotsCount: 0,
      uniqueStoresCount: 0,
      errorClusters: [],
      errorSideStats: RA_SIDE_ORDER.map(side => ({ side, count: 0, clusterCount: 0, topCodes: [] })),
      totalFailedBlocks: 0,
      failedLatestWorkCount: 0,
      l4PendingCount: 0,
      l4MissingCount: 0,
      warnings: Array.isArray(snapshot?.warnings) ? snapshot.warnings.slice() : [],
    };
    if (!snapshot || !snapshot.planRecords || typeof snapshot.planRecords !== 'object') return empty;

    const negWords = raParseNegativeWords(negativeWords);
    const allPlans = Object.values(snapshot.planRecords);
    let negativeFilteredCount = 0;
    const keptPlans = [];
    for (const p of allPlans) {
      const name = String(p?.jobName || '');
      if (negWords.length && negWords.some(wd => name.includes(wd))) {
        negativeFilteredCount++;
        continue;
      }
      keptPlans.push(p);
    }

    const fetchedAtMs = raTimeStrToMs(snapshot.fetchedAt) || Date.now();
    const dayStartMs = raTimeStrToMs(`${snapshot.date} 00:00:00`);
    const HOUR = 3600000;

    // 1. 展平全部工作项（保留全部 workId 用于耗时、并发与甘特）
    const allWorks = [];
    const botSet = new Set();
    const storeSet = new Set();
    let hasExecRobot = false;
    let hasDisplayRobot = false;

    const planStats = { total: keptPlans.length, success: 0, failed: 0, running: 0, pending: 0, unknown: 0, finished: 0, successRate: null };
    const latestFailedPlans = []; // { planRec, latestWork }
    let l4PendingCount = 0;
    let l4MissingCount = 0;

    for (const p of keptPlans) {
      const works = Array.isArray(p.works) ? p.works : [];
      for (const rawW of works) {
        const ws = raClassifyWorkStatus(rawW.rpaStatus, rawW.startTime, rawW.endTime);
        const sMs = raTimeStrToMs(rawW.startTime);
        const eMs = raTimeStrToMs(rawW.endTime);
        let elapsed = Number(rawW.elapsedTime);
        if (!Number.isFinite(elapsed) || elapsed < 0) elapsed = 0;
        if (elapsed === 0 && sMs != null && eMs != null && eMs > sMs) {
          elapsed = Math.round((eMs - sMs) / 1000);
        }
        const rawBot = String(rawW.botName || '').trim();
        const planBot = String(p.botName || '').trim();
        const botName = (rawBot && rawBot !== '-' && rawBot !== '未知机器人')
          ? rawBot
          : ((planBot && planBot !== '-' && planBot !== '未知机器人') ? planBot : '未知机器人');
        if (rawW.robotSource === 'execution_robot') hasExecRobot = true;
        else if (botName !== '未知机器人') hasDisplayRobot = true;
        if (botName !== '未知机器人') botSet.add(botName);

        const storeStr = String(rawW.storeName || p.storeName || '-').trim();
        if (storeStr && storeStr !== '-') {
          storeStr.split(/[,，]/).forEach(st => {
            const cleaned = st.trim();
            if (cleaned && cleaned !== '-') storeSet.add(cleaned);
          });
        }

        allWorks.push({
          workUuid: String(rawW.workUuid || ''),
          exeOrderUuid: String(rawW.exeOrderUuid || ''),
          jobUuid: String(p.jobUuid || ''),
          planId: String(p.planId || ''),
          jobName: String(rawW.jobName || p.jobName || '-'),
          storeName: storeStr || '-',
          botName,
          startTime: String(rawW.startTime || '-'),
          endTime: String(rawW.endTime || '-'),
          elapsedTime: elapsed,
          rpaStatus: rawW.rpaStatus == null ? '' : String(rawW.rpaStatus),
          fileCollectionStatus: rawW.fileCollectionStatus,
          isFailed: ws.isFailed,
          isPending: ws.isPending,
          isRunning: ws.isRunning,
          isUnknown: ws.isUnknown,
          recovered: false,
        });
      }

      // 计划级最新状态（成功率维度 = 总计划数）
      const latestW = raPickPlanLatestWork(p);
      const stInfo = latestW
        ? raClassifyWorkStatus(latestW.rpaStatus, latestW.startTime, latestW.endTime)
        : raClassifyWorkStatus(p.rpaStatus, p.lastStartTime, p.lastEndTime);

      if (stInfo.isFailed) {
        planStats.failed++;
        latestFailedPlans.push({ planRec: p, latestWork: latestW });
        if (p.l4Status === 'pending') l4PendingCount++;
        else if (p.l4Status === 'missing') l4MissingCount++;
      } else if (stInfo.isRunning) {
        planStats.running++;
      } else if (stInfo.isPending) {
        planStats.pending++;
      } else if (stInfo.isUnknown) {
        planStats.unknown++;
      } else {
        planStats.success++;
      }

      // 兜底把无 work 计划里的店铺/机器人也计入覆盖
      if (!works.length) {
        const bName = String(p.botName || '').trim();
        if (bName && bName !== '-' && bName !== '未知机器人') {
          botSet.add(bName);
          hasDisplayRobot = true;
        }
        const sStr = String(p.storeName || '').trim();
        if (sStr && sStr !== '-') {
          sStr.split(/[,，]/).forEach(st => {
            const cleaned = st.trim();
            if (cleaned && cleaned !== '-') storeSet.add(cleaned);
          });
        }
      }
    }

    planStats.finished = planStats.success + planStats.failed;
    planStats.successRate = planStats.finished > 0
      ? Math.round((planStats.success / planStats.finished) * 100)
      : null;

    // 2. 判定同一 exeOrderUuid 内「失败后重试成功」→ recovered = true（甘特染黄色）
    const latestSuccessByOrder = new Map();
    for (const w of allWorks) {
      if (!w.exeOrderUuid || w.exeOrderUuid === '-') continue;
      if (w.isFailed || w.isPending || w.isRunning || w.isUnknown) continue;
      const key = raWorkCompareKey(w);
      const prev = latestSuccessByOrder.get(w.exeOrderUuid);
      if (!prev || raCompareWorkKeys(key, prev.key) > 0) {
        latestSuccessByOrder.set(w.exeOrderUuid, { key, workUuid: w.workUuid });
      }
    }
    for (const w of allWorks) {
      if (!w.isFailed || !w.exeOrderUuid || w.exeOrderUuid === '-') continue;
      const succ = latestSuccessByOrder.get(w.exeOrderUuid);
      if (!succ) continue;
      const failKey = raWorkCompareKey(w);
      // 同一订单存在更晚（或非同 workUuid 且不早于）的成功尝试 → 标记已重试恢复
      if (succ.workUuid !== w.workUuid && (failKey[0] <= succ.key[0] || raCompareWorkKeys(failKey, succ.key) < 0)) {
        w.recovered = true;
      }
    }

    // 3. 耗时统计 + 全天跨度 + 长耗时 TOP 10（基于全部 workId）
    let totalRuntimeSeconds = 0;
    let minStartMs = Infinity;
    let maxEndMs = -Infinity;
    let earliestStart = '-';
    let latestEnd = '-';

    for (const w of allWorks) {
      totalRuntimeSeconds += w.elapsedTime;
      const sMs = raTimeStrToMs(w.startTime);
      const eMs = raTimeStrToMs(w.endTime);
      if (sMs != null && sMs < minStartMs) {
        minStartMs = sMs;
        earliestStart = w.startTime;
      }
      if (eMs != null && eMs > maxEndMs) {
        maxEndMs = eMs;
        latestEnd = w.endTime;
      }
    }
    const spanHoursNum = (minStartMs < Infinity && maxEndMs > -Infinity && maxEndMs >= minStartMs)
      ? (maxEndMs - minStartMs) / HOUR
      : 0;
    const runtimeHoursNum = totalRuntimeSeconds / 3600;
    const concurrencyMultiplier = (spanHoursNum > 0 && runtimeHoursNum > 0)
      ? (runtimeHoursNum / spanHoursNum).toFixed(1)
      : '1.0';

    const topDurationTasks = allWorks
      .filter(w => w.elapsedTime > 0)
      .slice()
      .sort((a, b) => b.elapsedTime - a.elapsedTime)
      .slice(0, 10)
      .map(w => ({
        jobName: w.jobName,
        storeName: w.storeName,
        botName: w.botName,
        elapsedSeconds: w.elapsedTime,
        elapsedMinutes: (w.elapsedTime / 60).toFixed(1),
        startTime: w.startTime,
        endTime: w.endTime,
        isFailed: w.isFailed,
        recovered: w.recovered,
        isRunning: w.isRunning,
      }));

    // 4. 24小时并发执行机器人数（扫描线瞬时峰值）
    const hourlyRobots = raComputeHourlyRobotConcurrency(allWorks, snapshot.date, fetchedAtMs);
    let peakHourSummary = null;
    for (const item of hourlyRobots) {
      if (item.peakRobots > 0 && (!peakHourSummary || item.peakRobots > peakHourSummary.peakRobots)) {
        peakHourSummary = item;
      }
    }

    // 5. 甘特条目（全量非待运行 workId，失败未恢复红 / 失败已重试成功黄 / 成功蓝青交替 / 运行中灰）
    const byBot = new Map();
    for (const w of allWorks) {
      if (w.isPending) continue;
      const sMs = raTimeStrToMs(w.startTime);
      if (sMs == null) continue;
      const eMs = raTimeStrToMs(w.endTime);
      const observedEndMs = eMs != null ? eMs : (w.isRunning ? fetchedAtMs : null);
      if (observedEndMs == null) continue;
      const baseMs = dayStartMs != null ? dayStartMs : raTimeStrToMs(`${w.startTime.slice(0, 10)} 00:00:00`);
      if (baseMs == null) continue;
      if (eMs == null && (observedEndMs <= sMs || observedEndMs <= baseMs || sMs >= baseMs + 24 * HOUR)) continue;

      const startH = Math.max(0, Math.min(24, (sMs - baseMs) / HOUR));
      let endH = Math.max(0, Math.min(24, (observedEndMs - baseMs) / HOUR));
      let durH = Math.max(0, (observedEndMs - sMs) / HOUR);
      if (endH <= startH) {
        const elH = (Number(w.elapsedTime) || 0) / 3600;
        durH = elH > 0 ? elH : 1 / 60;
        endH = Math.min(24, startH + durH);
        if (endH <= startH) endH = Math.min(24, startH + 1 / 60);
      }

      const bot = w.botName || '未知机器人';
      if (!byBot.has(bot)) byBot.set(bot, []);
      byBot.get(bot).push({
        workUuid: w.workUuid,
        exeOrderUuid: w.exeOrderUuid,
        jobName: w.jobName,
        storeName: w.storeName,
        botName: bot,
        startTime: w.startTime,
        endTime: w.endTime,
        observedUntil: eMs == null ? snapshot.fetchedAt : '',
        startH,
        endH,
        durH,
        failed: w.isFailed,
        recovered: w.recovered,
        running: w.isRunning,
        unknown: w.isUnknown,
      });
    }

    const ganttBotNames = Array.from(byBot.keys()).sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }));
    const ganttEntries = [];
    ganttBotNames.forEach((bot, rowIdx) => {
      const list = byBot.get(bot);
      list.sort((a, b) => (a.startH === b.startH ? a.endH - b.endH : a.startH - b.startH));
      let succIdx = 0;
      list.forEach(it => {
        it.row = rowIdx;
        if (it.failed) {
          it.color = it.recovered ? RA_GANTT_COLORS.recovered : RA_GANTT_COLORS.failed;
        } else if (it.running || it.unknown) {
          it.color = RA_GANTT_COLORS.running;
        } else {
          it.color = (succIdx % 2 === 0) ? RA_GANTT_COLORS.altA : RA_GANTT_COLORS.altB;
          succIdx++;
        }
        ganttEntries.push(it);
      });
    });

    // 6. 异常聚类（仅每个计划最新失败 workId！）
    const clusterMap = new Map();
    const sideCounts = {};
    const sideCodeCounts = {};
    RA_SIDE_ORDER.forEach(s => { sideCounts[s] = 0; sideCodeCounts[s] = {}; });
    let totalFailedBlocks = 0;

    const addClusterHit = ({ errCode, blockName, errMessage, shopName, jobName, botName, dbMsg, description, workUuid, runTimes }) => {
      const code = String(errCode || 'E_UNKNOWN').trim() || 'E_UNKNOWN';
      const bName = String(blockName || '-').trim() || '-';
      const side = raClassifyErrorSide(code);
      const key = `${code}::${bName}`;
      if (!clusterMap.has(key)) {
        clusterMap.set(key, {
          key,
          errCode: code,
          side,
          blockName: bName,
          errMessage: String(errMessage || '').trim() || String(description || '').trim().slice(0, 80) || '执行异常',
          count: 0,
          affectedShops: new Set(),
          affectedPlans: new Set(),
          dbMsgs: new Set(),
          sampleDesc: String(description || errMessage || '').trim(),
          sampleMeta: { jobName, shopName, botName, workUuid, runTimes: Number(runTimes) || 0, dbMsg: String(dbMsg || '').trim() },
        });
      }
      const c = clusterMap.get(key);
      c.count++;
      totalFailedBlocks++;
      sideCounts[side] = (sideCounts[side] || 0) + 1;
      sideCodeCounts[side][code] = (sideCodeCounts[side][code] || 0) + 1;
      const s = String(shopName || '').trim();
      if (s && s !== '-') c.affectedShops.add(s);
      const j = String(jobName || '').trim();
      if (j && j !== '-') c.affectedPlans.add(j);
      const dm = String(dbMsg || '').trim();
      if (dm && dm !== '#无文件') c.dbMsgs.add(dm);
      if (!c.sampleDesc && (description || errMessage)) {
        c.sampleDesc = String(description || errMessage).trim();
      }
    };

    for (const { planRec, latestWork } of latestFailedPlans) {
      const blocks = Array.isArray(planRec.latestFailedBlocks) ? planRec.latestFailedBlocks : [];
      if (blocks.length) {
        for (const b of blocks) {
          addClusterHit({
            errCode: b.errCode || 'E_UNKNOWN',
            blockName: b.blockName || b.appName || '-',
            errMessage: b.errMessage || '',
            shopName: b.shopName || latestWork?.storeName || planRec.storeName || '-',
            jobName: planRec.jobName || latestWork?.jobName || '-',
            botName: latestWork?.botName || planRec.botName || '未知机器人',
            dbMsg: b.dbMsg || '',
            description: b.description || '',
            workUuid: String(latestWork?.workUuid || planRec.latestWorkUuid || ''),
            runTimes: b.runTimes || 0,
          });
        }
      } else if (planRec.l4Status !== 'pending') {
        // L4 已查完但无失败块（如被停止、心跳丢失或采集未就绪）→ 归入兜底聚类，不静默丢失
        const stCode = String(latestWork?.rpaStatus || planRec.rpaStatus || '');
        const isStopped = stCode === '4';
        addClusterHit({
          errCode: isStopped ? 'E_STOPPED' : 'E_COLLECT_FAIL',
          blockName: isStopped ? '任务被停止' : '文件采集',
          errMessage: isStopped ? '任务执行被人工或系统停止，无异常流程块' : '未获取到异常流程块明细（可能心跳丢失或文件采集异常）',
          shopName: latestWork?.storeName || planRec.storeName || '-',
          jobName: planRec.jobName || latestWork?.jobName || '-',
          botName: latestWork?.botName || planRec.botName || '未知机器人',
          dbMsg: '',
          description: `rpaStatus=${stCode || '-'}, fileCollectionStatus=${latestWork?.fileCollectionStatus ?? '-'}, workUuid=${latestWork?.workUuid || '-'}`,
          workUuid: String(latestWork?.workUuid || planRec.latestWorkUuid || ''),
          runTimes: Number(latestWork?.elapsedTime) || 0,
        });
      }
    }

    const errorClusters = Array.from(clusterMap.values())
      .map(c => ({
        key: c.key,
        errCode: c.errCode,
        side: c.side,
        blockName: c.blockName,
        errMessage: c.errMessage,
        count: c.count,
        affectedShops: Array.from(c.affectedShops),
        affectedPlans: Array.from(c.affectedPlans),
        dbMsgs: Array.from(c.dbMsgs),
        sampleDesc: c.sampleDesc,
        sampleMeta: c.sampleMeta,
      }))
      .sort((a, b) => b.count - a.count || b.affectedPlans.length - a.affectedPlans.length || a.errCode.localeCompare(b.errCode));

    const sideClusterCount = {};
    RA_SIDE_ORDER.forEach(s => { sideClusterCount[s] = 0; });
    errorClusters.forEach(c => { sideClusterCount[c.side] = (sideClusterCount[c.side] || 0) + 1; });

    const errorSideStats = RA_SIDE_ORDER.map(side => ({
      side,
      count: sideCounts[side] || 0,
      clusterCount: sideClusterCount[side] || 0,
      color: RA_SIDE_COLORS[side],
      topCodes: Object.entries(sideCodeCounts[side] || {})
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5),
    }));

    const robotLabel = hasExecRobot && !hasDisplayRobot
      ? '执行机器人'
      : '当前绑定机器人（名称）';

    return {
      date: snapshot.date,
      tenantId: snapshot.tenantId || '',
      tenantName: snapshot.tenantName || '',
      fetchedAt: snapshot.fetchedAt || '',
      complete: Boolean(snapshot.complete),
      partial: Boolean(snapshot.partial),
      robotLabel,
      negativeWords: negWords,
      negativeFilteredCount,
      planStats,
      durationStats: {
        totalWorks: allWorks.length,
        totalRuntimeSeconds,
        totalRuntimeHours: runtimeHoursNum.toFixed(2),
        earliestStart,
        latestEnd,
        totalSpanHours: spanHoursNum.toFixed(2),
        concurrencyMultiplier,
        topDurationTasks,
      },
      hourlyRobots,
      peakHourSummary,
      ganttEntries,
      ganttBotNames,
      uniqueBotsCount: botSet.size,
      uniqueStoresCount: storeSet.size,
      errorClusters,
      errorSideStats,
      totalFailedBlocks,
      failedLatestWorkCount: latestFailedPlans.length,
      l4PendingCount,
      l4MissingCount,
      warnings: Array.isArray(snapshot.warnings) ? snapshot.warnings.slice() : [],
    };
  }

  // ── IndexedDB 缓存仓储（按 tenantId::YYYY-MM-DD 隔离，按配置天数自动淘汰） ──
  const raCache = (() => {
    let dbPromise = null;

    function isAvailable() {
      try {
        return typeof indexedDB !== 'undefined' && indexedDB !== null;
      } catch (_) {
        return false;
      }
    }

    function openDb() {
      if (!isAvailable()) return Promise.resolve(null);
      if (dbPromise) return dbPromise;
      dbPromise = new Promise(resolve => {
        try {
          const req = indexedDB.open(RA_DB_NAME, RA_DB_VERSION);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(RA_DB_STORE)) {
              const store = db.createObjectStore(RA_DB_STORE, { keyPath: 'cacheKey' });
              store.createIndex('date', 'date', { unique: false });
              store.createIndex('tenantId', 'tenantId', { unique: false });
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => { dbPromise = null; resolve(null); };
        } catch (_) {
          dbPromise = null;
          resolve(null);
        }
      });
      return dbPromise;
    }

    function makeKey(tenantId, date) {
      return `${String(tenantId || 'default')}::${String(date || '')}`;
    }

    async function get(tenantId, date) {
      const days = getRunAnalysisCacheDays();
      if (days <= 0 || !date) return null;
      const db = await openDb();
      if (!db) return null;
      return new Promise(resolve => {
        try {
          const tx = db.transaction(RA_DB_STORE, 'readonly');
          const req = tx.objectStore(RA_DB_STORE).get(makeKey(tenantId, date));
          req.onsuccess = () => {
            const rec = req.result || null;
            if (!rec || rec.schemaVersion !== RA_SNAPSHOT_SCHEMA) {
              resolve(null);
              return;
            }
            const ageDays = raDateDiffDays(rec.date, raTodayBeijingStr());
            if (ageDays >= days) {
              resolve(null);
              return;
            }
            resolve(rec);
          };
          req.onerror = () => resolve(null);
        } catch (_) {
          resolve(null);
        }
      });
    }

    async function prune(maxDays) {
      const days = Number(maxDays);
      if (!Number.isFinite(days) || days <= 0) return 0;
      const db = await openDb();
      if (!db) return 0;
      const today = raTodayBeijingStr();
      return new Promise(resolve => {
        let deleted = 0;
        try {
          const tx = db.transaction(RA_DB_STORE, 'readwrite');
          const store = tx.objectStore(RA_DB_STORE);
          const req = store.openCursor();
          req.onsuccess = () => {
            const cursor = req.result;
            if (!cursor) { resolve(deleted); return; }
            const rec = cursor.value;
            const ageDays = raDateDiffDays(rec?.date, today);
            if (!rec || rec.schemaVersion !== RA_SNAPSHOT_SCHEMA || ageDays >= days) {
              cursor.delete();
              deleted++;
            }
            cursor.continue();
          };
          req.onerror = () => resolve(deleted);
        } catch (_) {
          resolve(deleted);
        }
      });
    }

    async function put(snapshot) {
      const days = getRunAnalysisCacheDays();
      if (days <= 0 || !snapshot || !snapshot.date) return false;
      const db = await openDb();
      if (!db) return false;
      const record = {
        ...snapshot,
        cacheKey: makeKey(snapshot.tenantId, snapshot.date),
        schemaVersion: RA_SNAPSHOT_SCHEMA,
        savedAt: Date.now(),
      };
      const ok = await new Promise(resolve => {
        try {
          const tx = db.transaction(RA_DB_STORE, 'readwrite');
          tx.objectStore(RA_DB_STORE).put(record);
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        } catch (_) {
          resolve(false);
        }
      });
      if (ok) {
        try { await prune(days); } catch (_) { }
      }
      return ok;
    }

    async function clearAll() {
      const db = await openDb();
      if (!db) return true;
      return new Promise(resolve => {
        try {
          const tx = db.transaction(RA_DB_STORE, 'readwrite');
          tx.objectStore(RA_DB_STORE).clear();
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        } catch (_) {
          resolve(false);
        }
      });
    }

    return { get, put, prune, clearAll, makeKey };
  })();

  // ── 采集引擎（L1 → L2 → L3 全量耗时 + 仅每计划最新失败 workId 的 L4） ──
  async function raFetchPaged(path, baseBody, { pageSize = 100, signal, maxPages = 100 } = {}) {
    const all = [];
    let pageNo = 1;
    let totalPages = 1;
    while (pageNo <= totalPages && pageNo <= maxPages) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (pageNo > 1) await sleep(RA_REQ_STAGGER_MS);
      const res = await apiPost(path, { ...baseBody, pageNo, pageSize }, signal);
      if (!res || String(res.code) !== '10000' || !res.bizData) {
        throw new Error(`${path} 第 ${pageNo} 页请求失败`);
      }
      const biz = res.bizData;
      const batch = Array.isArray(biz.records) ? biz.records : [];
      all.push(...batch);
      const pagesNum = parseInt(biz.pages, 10);
      if (Number.isFinite(pagesNum) && pagesNum >= 1) {
        totalPages = pagesNum;
      } else if (biz.total != null) {
        const totalNum = parseInt(biz.total, 10);
        if (Number.isFinite(totalNum) && totalNum >= 0) {
          totalPages = Math.max(1, Math.ceil(totalNum / pageSize));
        }
      }
      if (!batch.length) break;
      pageNo++;
    }
    return all;
  }

  function raParseFailedBlocksFromL4(l4Res) {
    if (!l4Res || String(l4Res.code) !== '10000' || !l4Res.bizData) return null;
    const list = l4Res.bizData?.output?.result;
    if (!Array.isArray(list)) return [];
    const failed = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const errCode = String(item.errCode || '').trim();
      const errMessage = String(item.errMessage || '').trim();
      const desc = String(item.description || '').trim();
      const dbMsg = String(item.dbMsg || '').trim();
      let descFailed = false;
      if (desc) {
        const clean = desc.replace(/^[\(\[\{'"]+/, '');
        if (clean.startsWith('成功')) descFailed = false;
        else if (clean.startsWith('失败')) descFailed = true;
        else descFailed = desc.includes('失败');
      }
      const hasErrCode = Boolean(errCode && !['0000', '0', 'null', 'None'].includes(errCode));
      if (!hasErrCode && !descFailed) continue;
      failed.push({
        blockName: String(item.blockName || item.appName || '-').trim() || '-',
        appName: String(item.appName || '-').trim() || '-',
        shopName: String(item.shopName || '-').trim() || '-',
        errCode: hasErrCode ? errCode : 'E_UNKNOWN',
        errMessage,
        description: desc,
        dbMsg,
        runTimes: Number(item.runTimes) || 0,
      });
    }
    return failed;
  }

  async function raRunPool(items, concurrency, worker, signal) {
    let idx = 0;
    const workers = [];
    const count = Math.min(concurrency, items.length);
    for (let i = 0; i < count; i++) {
      workers.push((async () => {
        while (idx < items.length) {
          if (signal?.aborted) return;
          const cur = idx++;
          await worker(items[cur], cur);
          if (idx < items.length && !signal?.aborted) {
            await sleep(RA_REQ_STAGGER_MS);
          }
        }
      })());
    }
    await Promise.all(workers);
  }

  async function raFetchTenantInfo(signal) {
    try {
      const res = await portalPost('/frameWorkPortal/uc/user/1.0.0/get-user-info', {}, { signal });
      const biz = res?.bizData;
      if (biz && (biz.tenantId || biz.companyId)) {
        return {
          tenantId: String(biz.tenantId || biz.companyId),
          tenantName: String(biz.tenantName || biz.companyName || document.title || '').trim(),
        };
      }
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
    }
    try {
      const qsId = new URLSearchParams(location.search || '').get('tenantId');
      if (qsId) return { tenantId: String(qsId), tenantName: String(document.title || '').trim() };
    } catch (_) { }
    return { tenantId: 'default', tenantName: String(document.title || '').trim() };
  }

  async function raFetchDailyRuntime({ date, tenantInfo, baseline = null, incremental = true, signal, onProgress }) {
    const warnings = [];
    const tenant = tenantInfo || await raFetchTenantInfo(signal);
    const emitProgress = (snapshot, prog, force = false) => {
      if (!onProgress) return;
      const now = Date.now();
      if (!force && now - emitProgress._last < RA_PROGRESS_THROTTLE_MS) return;
      emitProgress._last = now;
      try { onProgress(snapshot, prog); } catch (_) { }
    };
    emitProgress._last = 0;

    // 1. 并行拉取日常计划(1) + 实时计划(3)摘要(用于当前绑定机器人名) + 机器人池 + L1 日记录
    emitProgress(null, { stage: 'init', text: '正在读取日常/实时计划目录、机器人池与日运行记录…', done: 0, total: 0 }, true);
    raState.internalL1Depth++;
    let dailyPlanListRes, realtimePlanListRes, botListRes, l1Records;
    try {
      [dailyPlanListRes, realtimePlanListRes, botListRes, l1Records] = await Promise.all([
        raFetchPaged('/schedule/page', { jobName: '', jobType: '1', industryProducts: ['1'] }, { pageSize: 200, signal })
          .catch(e => {
            if (e?.name === 'AbortError') throw e;
            warnings.push('日常计划列表摘要获取失败，部分计划机器人名称可能显示为未知');
            return [];
          }),
        raFetchPaged('/schedule/page', { jobName: '', jobType: '3', industryProducts: ['1'] }, { pageSize: 200, signal })
          .catch(e => {
            if (e?.name === 'AbortError') throw e;
            warnings.push('实时计划列表摘要获取失败，部分实时计划机器人名称可能显示为未知');
            return [];
          }),
        apiPost('/bot/list', {}, signal)
          .catch(e => {
            if (e?.name === 'AbortError') throw e;
            return null;
          }),
        raFetchPaged('/job/record/new', { industryProducts: '1', dateTime: date }, { pageSize: 100, signal }),
      ]);
    } finally {
      raState.internalL1Depth = Math.max(0, raState.internalL1Depth - 1);
    }

    const planById = new Map();
    const planByJobUuid = new Map();
    const mergeSchedulePlans = list => {
      for (const p of (list || [])) {
        if (!p) continue;
        const info = {
          botName: String(p.botName || '').trim(),
          channel: String(p.channel || '').trim(),
          platform: String(p.platform || '').trim(),
          jobName: String(p.jobName || '').trim(),
        };
        if (p.id != null && String(p.id).trim()) planById.set(String(p.id).trim(), info);
        if (p.jobUuid != null && String(p.jobUuid).trim()) planByJobUuid.set(String(p.jobUuid).trim(), info);
      }
    };
    mergeSchedulePlans(dailyPlanListRes);
    mergeSchedulePlans(realtimePlanListRes);

    // 若当日 L1 仍有未在日常/实时计划中命中的记录（如回溯计划 jobType=2），按需补扫一次
    const hasUnmatchedPlan = l1Records.some(rec => {
      const pid = String(rec?.planId || '').trim();
      const ju = String(rec?.jobUuid || '').trim();
      return (pid || ju) && !(pid && planById.has(pid)) && !(ju && planByJobUuid.has(ju));
    });
    if (hasUnmatchedPlan && !signal?.aborted) {
      const backfillPlans = await raFetchPaged('/schedule/page', { jobName: '', jobType: '2', industryProducts: ['1'] }, { pageSize: 200, signal })
        .catch(e => {
          if (e?.name === 'AbortError') throw e;
          return [];
        });
      mergeSchedulePlans(backfillPlans);
    }

    const botUuidMap = new Map();
    const rawBots = Array.isArray(botListRes?.bizData)
      ? botListRes.bizData
      : (Array.isArray(botListRes?.bizData?.records) ? botListRes.bizData.records : []);
    for (const b of rawBots) {
      if (b?.botUuid && b?.botName) botUuidMap.set(String(b.botUuid), String(b.botName).trim());
    }

    // 2. 增量复用判定
    const planRecords = {};
    const toFetch = [];
    let reusedCount = 0;
    const basePlans = (incremental && baseline && baseline.planRecords && typeof baseline.planRecords === 'object')
      ? baseline.planRecords
      : null;

    for (const rec of l1Records) {
      const jobUuid = String(rec.jobUuid || '').trim();
      const planId = String(rec.planId || '').trim();
      const planKey = planId || jobUuid;
      if (!planKey) continue;
      const fp = raBuildL1Fingerprint(rec);
      const pInfo = (planId && planById.get(planId)) || (jobUuid && planByJobUuid.get(jobUuid)) || {};
      const resolvedBot = pInfo.botName || '';

      const cached = basePlans?.[planKey];
      if (cached && cached.l1Fingerprint === fp && raIsPlanTerminal(cached)) {
        const nextBot = resolvedBot || cached.botName || '';
        const healedWorks = Array.isArray(cached.works)
          ? cached.works.map(w => {
            const wb = String(w?.botName || '').trim();
            if (nextBot && (!wb || wb === '-' || wb === '未知机器人')) {
              return { ...w, botName: nextBot, robotSource: 'current_plan_binding_display' };
            }
            return w;
          })
          : [];
        planRecords[planKey] = {
          ...cached,
          botName: nextBot,
          works: healedWorks,
        };
        reusedCount++;
      } else {
        planRecords[planKey] = {
          planKey,
          l1Fingerprint: fp,
          jobUuid,
          planId,
          jobName: String(rec.jobName || pInfo.jobName || '-'),
          botName: resolvedBot,
          channel: pInfo.channel || '',
          platform: pInfo.platform || '',
          storeName: String(rec.storeName || '-'),
          rpaStatus: rec.rpaStatus == null ? '' : String(rec.rpaStatus),
          lastStartTime: String(rec.lastStartTime || '-'),
          lastEndTime: String(rec.lastEndTime || '-'),
          works: [],
          latestWorkUuid: '',
          latestFailedBlocks: [],
          l4Status: 'pending',
        };
        toFetch.push(planRecords[planKey]);
      }
    }

    const makeSnapshot = (partial = true, complete = false) => ({
      schemaVersion: RA_SNAPSHOT_SCHEMA,
      tenantId: tenant.tenantId,
      tenantName: tenant.tenantName,
      date,
      fetchedAt: raNowBeijingText(),
      complete,
      partial,
      warnings: warnings.slice(),
      planRecords,
    });

    // 首次先推送（若命中部分增量复用，先画复用部分）
    let plansDone = reusedCount;
    let totalPlans = Object.keys(planRecords).length;
    let worksTotal = Object.values(planRecords).reduce((s, p) => s + (p.works?.length || 0), 0);
    if (reusedCount > 0 || totalPlans === 0) {
      emitProgress(makeSnapshot(true, false), {
        stage: 'l2l3',
        text: reusedCount > 0
          ? `增量复用 ${reusedCount}/${totalPlans} 个已完成计划，正在拉取剩余 ${toFetch.length} 个计划…`
          : '当日无运行计划',
        done: plansDone,
        total: totalPlans,
        worksTotal,
      }, true);
    }

    // 3. 并发拉取 L2 + L3（全量工作项，支持动态绘制）
    let hadFetchError = false;
    await raRunPool(toFetch, RA_CONCURRENCY, async pRec => {
      if (signal?.aborted) return;
      try {
        const l2Rows = pRec.jobUuid
          ? await raFetchPaged('/job/record/detail/new', { jobUuid: pRec.jobUuid, dateTime: date }, { pageSize: 50, signal })
          : [];
        const orderIds = [];
        const seenOrders = new Set();
        for (const r of l2Rows) {
          const oid = String(r?.exeOrderUuid || '').trim();
          if (oid && !seenOrders.has(oid)) {
            seenOrders.add(oid);
            orderIds.push(oid);
          }
        }

        const collectedWorks = [];
        for (const oid of orderIds) {
          if (signal?.aborted) return;
          const l3Res = await apiPost('/job/record/work/list', { exeOrderUuid: oid }, signal);
          const l3List = (l3Res && String(l3Res.code) === '10000' && Array.isArray(l3Res.bizData))
            ? l3Res.bizData
            : [];
          for (const w of l3List) {
            if (!w || typeof w !== 'object') continue;
            const wBotUuid = String(w.botUuid || '').trim();
            const execBotName = (wBotUuid && botUuidMap.get(wBotUuid)) || String(w.botName || '').trim();
            const finalBotName = execBotName || pRec.botName || '未知机器人';
            const robotSource = execBotName ? 'execution_robot' : (pRec.botName ? 'current_plan_binding_display' : 'unknown');
            collectedWorks.push({
              workUuid: String(w.workUuid || ''),
              exeOrderUuid: String(w.exeOrderUuid || oid),
              jobName: String(w.planName || pRec.jobName || '-'),
              storeName: String(w.storeName || pRec.storeName || '-'),
              botUuid: wBotUuid,
              botName: finalBotName,
              robotSource,
              startTime: String(w.startTime || '-'),
              endTime: String(w.endTime || '-'),
              elapsedTime: Number(w.elapsedTime) || 0,
              rpaStatus: w.rpaStatus == null ? '' : String(w.rpaStatus),
              fileCollectionStatus: w.fileCollectionStatus,
              dbStatus: w.dbStatus,
            });
          }
        }

        // 若 L2 无订单但存在 L2 行（极少见兜底）
        if (!collectedWorks.length && l2Rows.length) {
          for (const r of l2Rows) {
            collectedWorks.push({
              workUuid: String(r.workUuid || ''),
              exeOrderUuid: String(r.exeOrderUuid || ''),
              jobName: String(r.planName || pRec.jobName || '-'),
              storeName: String(r.storeName || pRec.storeName || '-'),
              botUuid: '',
              botName: pRec.botName || '未知机器人',
              robotSource: pRec.botName ? 'current_plan_binding_display' : 'unknown',
              startTime: String(r.startTime || '-'),
              endTime: String(r.endTime || '-'),
              elapsedTime: Number(r.elapsedTime) || 0,
              rpaStatus: r.rpaStatus == null ? '' : String(r.rpaStatus),
              fileCollectionStatus: r.fileCollectionStatus,
              dbStatus: r.dbStatus,
            });
          }
        }

        pRec.works = collectedWorks;
        const latestW = raPickPlanLatestWork(pRec);
        pRec.latestWorkUuid = String(latestW?.workUuid || '');
        const latestStatus = latestW
          ? raClassifyWorkStatus(latestW.rpaStatus, latestW.startTime, latestW.endTime)
          : raClassifyWorkStatus(pRec.rpaStatus, pRec.lastStartTime, pRec.lastEndTime);
        pRec.l4Status = (latestStatus.isFailed && pRec.latestWorkUuid) ? 'pending' : 'not_needed';
        worksTotal += collectedWorks.length;
      } catch (e) {
        if (e?.name === 'AbortError') throw e;
        hadFetchError = true;
        pRec.l4Status = 'missing';
        warnings.push(`计划「${pRec.jobName}」运行详情拉取失败`);
      } finally {
        plansDone++;
        emitProgress(makeSnapshot(true, false), {
          stage: 'l2l3',
          text: `正在采集运行详情：计划 ${plansDone}/${totalPlans} · 已获取 ${worksTotal} 次尝试`,
          done: plansDone,
          total: totalPlans,
          worksTotal,
        });
      }
    }, signal);

    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    // L2/L3 全部完成，强制推送一次完整甘特与耗时视图
    const l4Targets = Object.values(planRecords).filter(p => p.l4Status === 'pending' && p.latestWorkUuid);
    emitProgress(makeSnapshot(l4Targets.length > 0, false), {
      stage: 'l4',
      text: l4Targets.length
        ? `耗时与甘特已就绪，正在核验 ${l4Targets.length} 个失败计划的最新异常流程块…`
        : '所有计划运行正常，无需下钻异常流程块',
      done: 0,
      total: l4Targets.length,
      worksTotal,
    }, true);

    // 4. 仅对「每个计划最新 workId 为失败」的条目拉取 L4 流程块
    let l4Done = 0;
    await raRunPool(l4Targets, RA_CONCURRENCY, async pRec => {
      if (signal?.aborted) return;
      try {
        const l4Res = await apiPost('/work/result/new', {
          workUuid: pRec.latestWorkUuid,
          isProcess: 'N',
          status: 0,
        }, signal);
        const parsed = raParseFailedBlocksFromL4(l4Res);
        if (parsed === null) {
          pRec.latestFailedBlocks = [];
          pRec.l4Status = 'ok';
        } else {
          pRec.latestFailedBlocks = parsed;
          pRec.l4Status = 'ok';
        }
      } catch (e) {
        if (e?.name === 'AbortError') throw e;
        hadFetchError = true;
        pRec.latestFailedBlocks = [];
        pRec.l4Status = 'missing';
        warnings.push(`计划「${pRec.jobName}」最新异常流程块拉取失败`);
      } finally {
        l4Done++;
        emitProgress(makeSnapshot(l4Done < l4Targets.length, false), {
          stage: 'l4',
          text: `正在核验最新失败流程块：${l4Done}/${l4Targets.length}`,
          done: l4Done,
          total: l4Targets.length,
          worksTotal,
        });
      }
    }, signal);

    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    const finalSnapshot = makeSnapshot(false, !hadFetchError);
    return { snapshot: finalSnapshot, reusedCount, fetchedPlansCount: toFetch.length, l4Count: l4Targets.length };
  }

  // ── UI 样式（遵循 modern-web-guidance: CSS Grid / native <dialog> / <details> / overscroll-behavior） ──
  const RA_CSS = `
    .qsb-ra-host-active > :not(#${RA_ROOT_ID}) { display: none !important; }
    .qsb-ra-nav-active .ant-menu-item-selected:not(.qsb-ra-menu-selected),
    .qsb-ra-nav-active .ant-menu-item-selected:not(.qsb-ra-menu-selected) .ant-menu-title-content,
    .qsb-ra-nav-active .ant-menu-item-selected:not(.qsb-ra-menu-selected) .anticon {
      background-color: transparent !important;
      color: rgba(0, 0, 0, 0.85) !important;
    }
    .qsb-ra-nav-active .ant-menu-item-selected:not(.qsb-ra-menu-selected)::before,
    .qsb-ra-nav-active .ant-menu-item-selected:not(.qsb-ra-menu-selected)::after {
      opacity: 0 !important;
      transform: scaleY(0.0001) !important;
    }
    .qsb-ra-menu-item { display: flex !important; align-items: center; }
    .qsb-ra-menu-item .anticon { display: inline-flex; align-items: center; justify-content: center; }
    .qsb-ra-menu-item svg { width: 1em; height: 1em; }

    #${RA_ROOT_ID} {
      color: #0f172a;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
      display: flex;
      flex-direction: column;
      gap: 16px;
      min-inline-size: 0;
      padding-block-end: 24px;
    }
    #${RA_ROOT_ID} *, #${RA_ROOT_ID} *::before, #${RA_ROOT_ID} *::after { box-sizing: border-box; }

    .qsb-ra-card {
      background: #fff;
      border: 1px solid #e2e8f0;
      border-radius: 14px;
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
      min-inline-size: 0;
    }
    .qsb-ra-toolbar {
      padding: 14px 18px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .qsb-ra-toolbar-left, .qsb-ra-toolbar-right {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      min-inline-size: 0;
    }
    .qsb-ra-page-title {
      font-size: 16px;
      font-weight: 700;
      color: #0f172a;
      margin-inline-end: 6px;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .qsb-ra-date-group {
      display: inline-flex;
      align-items: center;
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 9px;
      padding: 2px;
      gap: 2px;
    }
    .qsb-ra-date-input {
      height: 28px;
      border: none;
      background: transparent;
      padding: 0 6px;
      font-size: 13px;
      font-weight: 600;
      color: #1e293b;
      outline: none;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .qsb-ra-icon-btn, .qsb-ra-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      height: 30px;
      padding: 0 11px;
      border-radius: 8px;
      border: 1px solid #e2e8f0;
      background: #fff;
      color: #334155;
      font-size: 12.5px;
      font-weight: 500;
      cursor: pointer;
      transition: background .14s, border-color .14s, color .14s;
      white-space: nowrap;
    }
    .qsb-ra-icon-btn { width: 28px; height: 28px; padding: 0; border-color: transparent; background: transparent; }
    .qsb-ra-icon-btn:hover { background: #e2e8f0; color: #0f172a; }
    .qsb-ra-btn:hover:not(:disabled) { background: #f8fafc; border-color: #cbd5e1; color: #0f172a; }
    .qsb-ra-btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .qsb-ra-btn--primary {
      background: #0d9488;
      border-color: #0d9488;
      color: #fff;
    }
    .qsb-ra-btn--primary:hover:not(:disabled) { background: #0f766e; border-color: #0f766e; color: #fff; }
    .qsb-ra-btn--ghost { background: #f1f5f9; border-color: transparent; color: #475569; }
    .qsb-ra-btn--ghost:hover:not(:disabled) { background: #e2e8f0; color: #0f172a; }
    .qsb-ra-btn--active { background: #ccfbf1; border-color: #5eead4; color: #0f766e; font-weight: 600; }

    .qsb-ra-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 500;
      border: 1px solid #e2e8f0;
      background: #f8fafc;
      color: #475569;
    }
    .qsb-ra-pill--cache { background: #ecfdf5; border-color: #a7f3d0; color: #047857; }
    .qsb-ra-pill--live { background: #eff6ff; border-color: #bfdbfe; color: #1d4ed8; }
    .qsb-ra-pill--warn { background: #fffbeb; border-color: #fde68a; color: #b45309; }
    .qsb-ra-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; flex: none; }
    .qsb-ra-dot--pulse { animation: qsb-ra-pulse 1.2s ease-in-out infinite; }
    @keyframes qsb-ra-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.3; } }
    @media (prefers-reduced-motion: reduce) { .qsb-ra-dot--pulse { animation: none; } }

    .qsb-ra-neg-wrap {
      position: relative;
      display: inline-flex;
      align-items: center;
    }
    .qsb-ra-input {
      height: 30px;
      padding: 0 26px 0 10px;
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      background: #f8fafc;
      color: #1e293b;
      font-size: 12.5px;
      outline: none;
      width: 210px;
      transition: background .14s, border-color .14s;
    }
    .qsb-ra-input:focus { background: #fff; border-color: #0d9488; box-shadow: 0 0 0 2px rgba(13, 148, 136, 0.14); }
    .qsb-ra-input-clear {
      position: absolute;
      inset-inline-end: 4px;
      border: none;
      background: transparent;
      color: #94a3b8;
      cursor: pointer;
      width: 20px;
      height: 20px;
      border-radius: 50%;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 13px;
    }
    .qsb-ra-input-clear:hover { background: #e2e8f0; color: #334155; }

    .qsb-ra-banner {
      padding: 9px 14px;
      border-radius: 10px;
      font-size: 12.5px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      border: 1px solid #e2e8f0;
      background: #f8fafc;
      color: #334155;
    }
    .qsb-ra-banner--progress { background: #f0fdfa; border-color: #99f6e4; color: #115e59; }
    .qsb-ra-banner--warn { background: #fffbeb; border-color: #fde68a; color: #92400e; }
    .qsb-ra-banner--error { background: #fef2f2; border-color: #fecaca; color: #b91c1c; }
    .qsb-ra-progress-track {
      inline-size: 100%;
      block-size: 4px;
      border-radius: 999px;
      background: rgba(13, 148, 136, 0.16);
      overflow: clip;
      margin-block-start: 6px;
    }
    .qsb-ra-progress-fill {
      block-size: 100%;
      background: #0d9488;
      border-radius: 999px;
      transition: inline-size 0.25s ease;
    }

    /* 4-Column KPI Grid */
    .qsb-ra-kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
      gap: 14px;
    }
    .qsb-ra-kpi {
      background: #fff;
      border: 1px solid #e2e8f0;
      border-top-width: 3px;
      border-radius: 14px;
      padding: 15px 18px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 10px;
      min-inline-size: 0;
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.03);
      transition: box-shadow .15s, transform .15s;
    }
    .qsb-ra-kpi--clickable { cursor: pointer; }
    .qsb-ra-kpi--clickable:hover { box-shadow: 0 4px 12px rgba(15, 23, 42, 0.08); transform: translateY(-1px); }
    .qsb-ra-kpi--teal { border-top-color: #14b8a6; }
    .qsb-ra-kpi--slate { border-top-color: #64748b; }
    .qsb-ra-kpi--rose { border-top-color: #f43f5e; }
    .qsb-ra-kpi--emerald { border-top-color: #10b981; }
    .qsb-ra-kpi--amber { border-top-color: #f59e0b; }
    .qsb-ra-kpi-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .qsb-ra-kpi-title {
      font-size: 13px;
      font-weight: 600;
      color: #334155;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .qsb-ra-kpi-badge {
      font-size: 11px;
      font-weight: 600;
      padding: 2px 8px;
      border-radius: 999px;
      background: #f1f5f9;
      color: #475569;
      white-space: nowrap;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .qsb-ra-kpi-badge--amber { background: #fef3c7; color: #b45309; }
    .qsb-ra-kpi-badge--rose { background: #ffe4e6; color: #be123c; }
    .qsb-ra-kpi-badge--emerald { background: #d1fae5; color: #047857; }
    .qsb-ra-kpi-val {
      font-size: 28px;
      font-weight: 700;
      line-height: 1.15;
      color: #0f172a;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .qsb-ra-kpi-unit { font-size: 12.5px; font-weight: 500; color: #64748b; font-family: inherit; }
    .qsb-ra-kpi-sub {
      font-size: 12px;
      color: #64748b;
      display: flex;
      flex-wrap: wrap;
      gap: 8px 12px;
      line-height: 1.4;
    }
    .qsb-ra-kpi-sub b { font-weight: 600; }

    /* Charts Layout */
    .qsb-ra-chart-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 16px;
    }
    @media (max-width: 1120px) {
      .qsb-ra-chart-grid { grid-template-columns: 1fr; }
    }
    .qsb-ra-panel {
      background: #fff;
      border: 1px solid #e2e8f0;
      border-radius: 14px;
      overflow: clip;
      min-inline-size: 0;
    }
    .qsb-ra-panel-head {
      padding: 12px 16px;
      background: #f8fafc;
      border-bottom: 1px solid #e2e8f0;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .qsb-ra-panel-title {
      margin: 0;
      font-size: 14px;
      font-weight: 600;
      color: #1e293b;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .qsb-ra-panel-meta { font-size: 12px; color: #64748b; display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
    .qsb-ra-panel-body { padding: 14px 16px; }
    .qsb-ra-legend-item { display: inline-flex; align-items: center; gap: 4px; font-size: 11.5px; color: #475569; }
    .qsb-ra-swatch { display: inline-block; width: 11px; height: 8px; border-radius: 2px; }
    .qsb-ra-empty { text-align: center; padding: 36px 16px; color: #64748b; font-size: 13px; }

    /* Error Clustering View (Optimized Layout) */
    .qsb-ra-side-layout {
      display: grid;
      grid-template-columns: minmax(260px, 340px) minmax(0, 1fr);
      gap: 16px;
      align-items: center;
    }
    @media (max-width: 960px) {
      .qsb-ra-side-layout { grid-template-columns: 1fr; }
    }
    .qsb-ra-side-cards {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(165px, 1fr));
      gap: 10px;
    }
    .qsb-ra-side-tile {
      border: 1px solid #e2e8f0;
      border-radius: 11px;
      padding: 12px 14px;
      background: #fcfcfd;
      cursor: pointer;
      text-align: left;
      display: flex;
      flex-direction: column;
      gap: 6px;
      transition: border-color .14s, background .14s, box-shadow .14s;
    }
    .qsb-ra-side-tile:hover { border-color: #cbd5e1; background: #fff; box-shadow: 0 2px 8px rgba(15, 23, 42, 0.05); }
    .qsb-ra-side-tile--active { border-color: #0d9488; background: #f0fdfa; box-shadow: 0 0 0 1px #0d9488; }
    .qsb-ra-side-tile-head { display: flex; align-items: center; justify-content: space-between; font-size: 12.5px; font-weight: 600; color: #334155; }
    .qsb-ra-side-tile-val { font-size: 22px; font-weight: 700; color: #0f172a; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; line-height: 1.1; }
    .qsb-ra-side-tile-sub { font-size: 11.5px; color: #64748b; }

    .qsb-ra-cluster-toolbar {
      padding: 12px 16px;
      border-bottom: 1px solid #e2e8f0;
      background: #f8fafc;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .qsb-ra-filter-pills { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .qsb-ra-filter-pill {
      border: 1px solid #e2e8f0;
      background: #fff;
      color: #475569;
      border-radius: 999px;
      padding: 3px 11px;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      transition: background .12s, color .12s, border-color .12s;
    }
    .qsb-ra-filter-pill:hover { border-color: #cbd5e1; color: #0f172a; }
    .qsb-ra-filter-pill[aria-pressed="true"] { background: #0f766e; border-color: #0f766e; color: #fff; font-weight: 600; }

    .qsb-ra-cluster-list {
      padding: 12px 16px 16px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .qsb-ra-cluster {
      border: 1px solid #fecdd3;
      border-radius: 11px;
      background: #fff;
      overflow: clip;
      transition: border-color .14s, box-shadow .14s;
    }
    .qsb-ra-cluster[open] {
      border-color: #fda4af;
      box-shadow: 0 2px 10px rgba(244, 63, 94, 0.07);
    }
    .qsb-ra-cluster > summary {
      list-style: none;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 11px 14px;
      background: #fff8f8;
      cursor: pointer;
      user-select: none;
    }
    .qsb-ra-cluster > summary::-webkit-details-marker { display: none; }
    .qsb-ra-cluster > summary:hover { background: #fff1f2; }
    .qsb-ra-cluster-sum-main {
      display: flex;
      align-items: center;
      gap: 8px;
      min-inline-size: 0;
      flex: 1;
      overflow: clip;
    }
    .qsb-ra-cluster-chevron {
      inline-size: 14px;
      block-size: 14px;
      flex: none;
      color: #64748b;
      transition: transform .18s ease;
    }
    .qsb-ra-cluster[open] > summary .qsb-ra-cluster-chevron { transform: rotate(90deg); }
    @media (prefers-reduced-motion: reduce) { .qsb-ra-cluster-chevron { transition: none; } }
    .qsb-ra-code-badge {
      flex: none;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      font-weight: 700;
      padding: 2px 7px;
      border-radius: 6px;
      background: #e11d48;
      color: #fff;
    }
    .qsb-ra-side-badge {
      flex: none;
      font-size: 11px;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: 6px;
      border: 1px solid transparent;
    }
    .qsb-ra-side-badge--flow { background: #fff1f2; color: #be123c; border-color: #fecdd3; }
    .qsb-ra-side-badge--platform { background: #f5f3ff; color: #6d28d9; border-color: #ddd6fe; }
    .qsb-ra-side-badge--customer { background: #f0f9ff; color: #0369a1; border-color: #bae6fd; }
    .qsb-ra-side-badge--unknown { background: #f1f5f9; color: #475569; border-color: #e2e8f0; }
    .qsb-ra-block-name {
      flex: none;
      max-inline-size: 220px;
      font-size: 13px;
      font-weight: 700;
      color: #0f172a;
      overflow: clip;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .qsb-ra-err-preview {
      flex: 1;
      min-inline-size: 0;
      font-size: 12.5px;
      color: #b91c1c;
      overflow: clip;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .qsb-ra-cluster-sum-stats {
      flex: none;
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 11.5px;
      color: #475569;
    }
    .qsb-ra-stat-chip {
      padding: 2px 7px;
      border-radius: 6px;
      background: #fff;
      border: 1px solid #e2e8f0;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      white-space: nowrap;
    }
    .qsb-ra-stat-chip--hot { background: #ffe4e6; border-color: #fecdd3; color: #be123c; font-weight: 700; }

    .qsb-ra-cluster-body {
      padding: 13px 16px 14px;
      border-top: 1px solid #ffe4e6;
      display: flex;
      flex-direction: column;
      gap: 12px;
      font-size: 12.5px;
    }
    .qsb-ra-cluster-cols {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 12px;
    }
    @media (max-width: 860px) { .qsb-ra-cluster-cols { grid-template-columns: 1fr; } }
    .qsb-ra-col-label { font-size: 12px; font-weight: 600; color: #334155; margin-block-end: 6px; }
    .qsb-ra-tags {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      max-block-size: 128px;
      overflow-y: auto;
      scrollbar-gutter: stable;
    }
    .qsb-ra-tag {
      padding: 2px 8px;
      border-radius: 6px;
      border: 1px solid #e2e8f0;
      background: #f8fafc;
      color: #334155;
      font-size: 12px;
      line-height: 1.45;
      max-inline-size: 100%;
      overflow-wrap: anywhere;
    }
    .qsb-ra-tag--copy { cursor: pointer; transition: background .12s, border-color .12s; }
    .qsb-ra-tag--copy:hover { background: #e0f2fe; border-color: #7dd3fc; color: #0369a1; }
    .qsb-ra-msg-box {
      padding: 8px 11px;
      border-radius: 8px;
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: #991b1b;
      line-height: 1.5;
      overflow-wrap: anywhere;
    }
    .qsb-ra-log-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-block-end: 5px;
    }
    .qsb-ra-log-pre {
      margin: 0;
      padding: 10px 12px;
      border-radius: 9px;
      background: #0f172a;
      color: #e2e8f0;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11.5px;
      line-height: 1.55;
      max-block-size: 200px;
      overflow: auto;
      white-space: pre-wrap;
      word-break: break-all;
      overscroll-behavior: contain;
    }

    /* Native <dialog> 详情弹窗 (modern-web-guidance: dialog + light-dismiss) */
    #${RA_DIALOG_ID} {
      padding: 0;
      border: 1px solid #e2e8f0;
      border-radius: 14px;
      max-inline-size: min(560px, calc(100dvw - 32px));
      inline-size: 100%;
      max-block-size: min(80dvh, 640px);
      background: #fff;
      color: #0f172a;
      box-shadow: 0 20px 50px rgba(15, 23, 42, 0.24);
      overflow: hidden;
    }
    #${RA_DIALOG_ID}[open] { display: flex; flex-direction: column; }
    #${RA_DIALOG_ID}:modal { overscroll-behavior: contain; }
    #${RA_DIALOG_ID}::backdrop {
      background: rgba(15, 23, 42, 0.42);
      backdrop-filter: blur(2px);
      overflow: hidden;
      overscroll-behavior: contain;
    }
    .qsb-ra-dlg-head {
      padding: 13px 16px;
      background: #f8fafc;
      border-bottom: 1px solid #e2e8f0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .qsb-ra-dlg-title { margin: 0; font-size: 14px; font-weight: 700; color: #0f172a; }
    .qsb-ra-dlg-body {
      padding: 14px 16px;
      overflow-y: auto;
      overscroll-behavior: contain;
      font-size: 12.5px;
      line-height: 1.65;
      white-space: pre-wrap;
      word-break: break-word;
      color: #1e293b;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      background: #fff;
    }
    .qsb-ra-dlg-foot {
      padding: 10px 16px;
      background: #f8fafc;
      border-top: 1px solid #e2e8f0;
      display: flex;
      justify-content: flex-end;
      gap: 8px;
    }
  `;

  // ── 运行情况 & 异常聚类运行时状态与视图控制器 ──
  const raState = {
    activeView: null,            // null | 'overview' | 'clusters'
    openedHref: '',              // 打开视图时的 pathname+search，仅真正切路由时自动关闭
    selectedDate: '',            // YYYY-MM-DD (默认北京时间今天)
    negativeWords: '',
    snapshot: null,              // 当前展示的快照
    analysis: null,              // raAnalyzeSnapshot 派生结果
    sourceLabel: '',             // 'cache' | 'incremental' | 'full' | 'cache+updating'
    loading: false,
    bgUpdating: false,
    progress: null,              // { stage, text, done, total }
    errorMsg: '',
    sideFilter: 'all',
    clusterSearch: '',
    abortCtrl: null,
    loadSeq: 0,
    charts: {},                  // chartId -> echarts instance
    resizeObserver: null,
    menuObserver: null,
    menuObserverTarget: null,
    menuRetryInterval: 0,
    menuSyncTimer: 0,
    sidebarRoot: null,
    menuMutating: false,
    navClickBound: false,
    detailDialog: null,
    toastTimer: 0,
    internalL1Depth: 0,
  };

  try {
    raState.negativeWords = localStorage.getItem(RA_NEG_WORDS_KEY) || '';
  } catch (_) {
    raState.negativeWords = '';
  }

  function raGetEcharts() {
    try {
      if (typeof echarts !== 'undefined' && echarts) return echarts;
    } catch (_) { }
    return (pageWin && pageWin.echarts) || (typeof window !== 'undefined' && window.echarts) || null;
  }

  function ensureRunAnalysisStyle() {
    if (document.getElementById(RA_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = RA_STYLE_ID;
    style.textContent = RA_CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  function raDisposeCharts() {
    if (raState.resizeObserver) {
      try { raState.resizeObserver.disconnect(); } catch (_) { }
    }
    Object.keys(raState.charts).forEach(id => {
      const c = raState.charts[id];
      if (c && typeof c.dispose === 'function' && !c.isDisposed?.()) {
        try { c.dispose(); } catch (_) { }
      }
      delete raState.charts[id];
    });
  }

  function raGetChart(id) {
    const lib = raGetEcharts();
    if (!lib) return null;
    const el = document.getElementById(id);
    if (!el || !el.clientWidth || !el.clientHeight) return null;
    const prev = raState.charts[id];
    if (prev && !prev.isDisposed?.() && lib.getInstanceByDom(el) === prev) {
      return prev;
    }
    if (prev && !prev.isDisposed?.()) {
      try { prev.dispose(); } catch (_) { }
    }
    const inst = lib.init(el);
    raState.charts[id] = inst;
    if (!raState.resizeObserver && typeof ResizeObserver !== 'undefined') {
      raState.resizeObserver = new ResizeObserver(entries => {
        for (const entry of entries) {
          const target = entry.target;
          const c = target?.id ? raState.charts[target.id] : null;
          if (c && !c.isDisposed?.() && target.clientWidth > 0 && target.clientHeight > 0) {
            try { c.resize(); } catch (_) { }
          }
        }
      });
    }
    if (raState.resizeObserver) {
      try { raState.resizeObserver.observe(el); } catch (_) { }
    }
    return inst;
  }

  function raCopyText(text) {
    const str = String(text || '');
    if (!str) return Promise.resolve(false);
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(str).then(() => true).catch(() => false);
    }
    return Promise.resolve(false);
  }

  function raCloseDetailDialog() {
    const dlg = raState.detailDialog || document.getElementById(RA_DIALOG_ID);
    if (!dlg) return;
    if (typeof dlg.close === 'function' && dlg.open) {
      try { dlg.close(); } catch (_) { }
    }
    if (dlg.isConnected) dlg.remove();
    if (raState.detailDialog === dlg) raState.detailDialog = null;
  }

  function raOpenDetailDialog(title, bodyText) {
    if (!document.body) return;
    raCloseDetailDialog();
    const dlg = document.createElement('dialog');
    dlg.id = RA_DIALOG_ID;
    dlg.setAttribute('closedby', 'any');
    dlg.setAttribute('aria-labelledby', 'qsb-ra-dlg-title');
    dlg.setAttribute('data-qsbt-ignore', '1');

    const head = document.createElement('div');
    head.className = 'qsb-ra-dlg-head';
    const h3 = document.createElement('h3');
    h3.id = 'qsb-ra-dlg-title';
    h3.className = 'qsb-ra-dlg-title';
    h3.textContent = title || '详情';
    const closeX = document.createElement('button');
    closeX.type = 'button';
    closeX.className = 'qsb-ra-icon-btn';
    closeX.setAttribute('aria-label', '关闭弹窗');
    closeX.textContent = '✕';
    closeX.addEventListener('click', raCloseDetailDialog);
    head.appendChild(h3);
    head.appendChild(closeX);

    const body = document.createElement('div');
    body.className = 'qsb-ra-dlg-body';
    body.textContent = bodyText || '';

    const foot = document.createElement('div');
    foot.className = 'qsb-ra-dlg-foot';
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'qsb-ra-btn';
    copyBtn.textContent = '复制内容';
    copyBtn.addEventListener('click', async () => {
      const ok = await raCopyText(bodyText);
      copyBtn.textContent = ok ? '已复制 ✓' : '复制失败';
      setTimeout(() => { if (copyBtn.isConnected) copyBtn.textContent = '复制内容'; }, 1800);
    });
    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'qsb-ra-btn qsb-ra-btn--primary';
    okBtn.textContent = '关闭';
    okBtn.addEventListener('click', raCloseDetailDialog);
    foot.appendChild(copyBtn);
    foot.appendChild(okBtn);

    dlg.appendChild(head);
    dlg.appendChild(body);
    dlg.appendChild(foot);
    dlg.addEventListener('close', () => {
      if (raState.detailDialog === dlg) raState.detailDialog = null;
      if (dlg.isConnected) dlg.remove();
    });
    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      const isOut = e => {
        const r = dlg.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let downOut = false;
      dlg.addEventListener('pointerdown', e => { downOut = isOut(e); });
      dlg.addEventListener('pointerup', e => { if (downOut && isOut(e)) raCloseDetailDialog(); });
    }
    document.body.appendChild(dlg);
    raState.detailDialog = dlg;
    if (typeof dlg.showModal === 'function') {
      try { dlg.showModal(); } catch (_) { dlg.setAttribute('open', ''); }
    } else {
      dlg.setAttribute('open', '');
    }
  }

  // ── 侧栏菜单查找与注入（严格限定在「计划中心」折叠分组内部的「运行记录」之后） ──
  // 站内其他模块（如后台管理的「接入记录」）会复用同一执行记录路由 bizunitpath，
  // 若按文本/bizunitpath 全局匹配，会把菜单注入到任意页面的侧栏分组里，因此只认「计划中心」子菜单容器。
  const RA_PLAN_CENTER_LABEL = '计划中心';
  const RA_RUN_RECORD_LABEL = '运行记录';

  function raGetSidebarRoot() {
    const cached = raState.sidebarRoot;
    if (cached && cached.isConnected && cached.parentElement) return cached;
    const root = document.querySelector('ul.ant-menu-root') || null;
    raState.sidebarRoot = root;
    return root;
  }

  function raGetOwnMenuItems(ul) {
    const out = { overview: null, clusters: null };
    if (!ul || !ul.children) return out;
    for (const child of ul.children) {
      if (!child || child.nodeType !== 1) continue;
      if (!child.classList.contains('qsb-ra-menu-item')) continue;
      const key = child.getAttribute('data-qsb-ra-menu');
      if (key === 'overview' || key === 'clusters') out[key] = child;
    }
    return out;
  }

  // 返回「计划中心」分组内的子菜单 ul；分组不存在或折叠未被 antd 渲染时返回 null
  function raFindPlanCenterMenuUl() {
    const root = raGetSidebarRoot();
    if (!root) return null;
    const subs = root.querySelectorAll('li.ant-menu-submenu');
    for (const sub of subs) {
      if (!sub || !sub.children) continue;
      let titleEl = null;
      let subUl = null;
      for (const child of sub.children) {
        if (!child || child.nodeType !== 1) continue;
        if (!titleEl && child.classList.contains('ant-menu-submenu-title')) titleEl = child;
        else if (!subUl && child.classList.contains('ant-menu-sub')) subUl = child;
      }
      if (!titleEl || !subUl) continue;
      const text = (titleEl.textContent || '').replace(/\s+/g, '').trim();
      if (text !== RA_PLAN_CENTER_LABEL) continue;
      return subUl;
    }
    return null;
  }

  function raFindRunRecordMenuItem(ul) {
    if (!ul || !ul.children) return null;
    for (const li of ul.children) {
      if (!li || li.nodeType !== 1) continue;
      if (li.classList.contains('qsb-ra-menu-item')) continue;
      if (!li.classList.contains('ant-menu-item')) continue;
      const text = (li.textContent || '').replace(/\s+/g, '').trim();
      const bizPath = li.getAttribute('bizunitpath') || '';
      if (text === RA_RUN_RECORD_LABEL || bizPath.includes('/mallQuan/taskExecuteManagementV2')) return li;
    }
    return null;
  }

  function raBuildSidebarMenuItem(viewKey, label, refLi) {
    const li = document.createElement('li');
    li.setAttribute('role', 'menuitem');
    li.setAttribute('tabindex', '0');
    li.setAttribute('data-qsb-ra-menu', viewKey);
    li.setAttribute('data-qsbt-ignore', '1');
    li.className = 'ant-menu-item qsb-ra-menu-item';
    if (refLi && refLi.style && refLi.style.paddingLeft) {
      li.style.paddingLeft = refLi.style.paddingLeft;
    }
    const iconSpan = document.createElement('span');
    iconSpan.setAttribute('role', 'img');
    iconSpan.className = 'anticon ant-menu-item-icon';
    iconSpan.innerHTML = viewKey === 'overview'
      ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="20" x2="18" y2="10"></line><line x1="12" y1="20" x2="12" y2="4"></line><line x1="6" y1="20" x2="6" y2="14"></line></svg>'
      : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>';

    const titleSpan = document.createElement('span');
    titleSpan.className = 'ant-menu-title-content';
    titleSpan.textContent = label;

    li.appendChild(iconSpan);
    li.appendChild(titleSpan);

    const onActivate = e => {
      e.preventDefault();
      e.stopPropagation();
      openRunAnalysisView(viewKey);
    };
    li.addEventListener('click', onActivate);
    li.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') onActivate(e);
    });
    return li;
  }

  function raSyncMenuHighlight() {
    const active = raState.activeView;
    const rootMenus = document.querySelectorAll('ul.ant-menu-root, ul.ant-menu-sub');
    for (const ul of rootMenus) {
      if (active) ul.classList.add('qsb-ra-nav-active');
      else ul.classList.remove('qsb-ra-nav-active');
    }
    document.querySelectorAll('.qsb-ra-menu-item').forEach(li => {
      const match = Boolean(active && li.getAttribute('data-qsb-ra-menu') === active);
      li.classList.toggle('ant-menu-item-selected', match);
      li.classList.toggle('qsb-ra-menu-selected', match);
      li.setAttribute('aria-current', match ? 'page' : 'false');
    });
  }

  function raMountSidebarMenuItems(ulArg) {
    if (!isModuleEnabled('runAnalysis')) return false;
    const ul = ulArg || raFindPlanCenterMenuUl();
    if (!ul) return false;
    const anchor = raFindRunRecordMenuItem(ul);
    raState.menuMutating = true;
    try {
      let { overview: overviewLi, clusters: clustersLi } = raGetOwnMenuItems(ul);
      if (!overviewLi) {
        overviewLi = raBuildSidebarMenuItem('overview', '运行情况', anchor);
        if (anchor) anchor.insertAdjacentElement('afterend', overviewLi);
        else ul.appendChild(overviewLi);
      } else if (anchor && typeof overviewLi.previousElementSibling !== 'undefined'
        && overviewLi.previousElementSibling !== anchor) {
        // 侧栏重排后校正位置：始终紧跟在「运行记录」之后
        anchor.insertAdjacentElement('afterend', overviewLi);
      }
      if (!clustersLi) {
        clustersLi = raBuildSidebarMenuItem('clusters', '异常聚类', anchor);
        overviewLi.insertAdjacentElement('afterend', clustersLi);
      } else if (typeof clustersLi.previousElementSibling !== 'undefined'
        && clustersLi.previousElementSibling !== overviewLi) {
        overviewLi.insertAdjacentElement('afterend', clustersLi);
      }
      raSyncMenuHighlight();
      return true;
    } finally {
      raState.menuMutating = false;
    }
  }

  function raRemoveSidebarMenuItems() {
    document.querySelectorAll('.qsb-ra-menu-item').forEach(el => el.remove());
    document.querySelectorAll('.qsb-ra-nav-active').forEach(el => el.classList.remove('qsb-ra-nav-active'));
  }

  // 清掉不在「计划中心」分组里的注入项：模块切换/旧版本注入后会残留到别的侧栏分组
  function raPruneForeignMenuItems(keepUl) {
    let removed = false;
    for (const el of document.querySelectorAll('.qsb-ra-menu-item')) {
      if (keepUl && el.parentElement === keepUl) continue;
      el.remove();
      removed = true;
    }
    return removed;
  }

  function raHasAllMenuItems(ul) {
    const { overview, clusters } = raGetOwnMenuItems(ul);
    return Boolean(overview && clusters);
  }

  function raSyncSidebarMenuItems() {
    if (!isModuleEnabled('runAnalysis')) {
      raRemoveSidebarMenuItems();
      return false;
    }
    const ul = raFindPlanCenterMenuUl();
    if (raState.menuMutating) return Boolean(ul && raHasAllMenuItems(ul));
    raPruneForeignMenuItems(ul);
    // 侧栏根被整体替换后需要重新绑定观察目标
    attachRunAnalysisMenuObserver();
    if (!ul) return false;
    if (raHasAllMenuItems(ul)) return true;
    return raMountSidebarMenuItems(ul);
  }

  function raClearMenuRetry() {
    if (raState.menuRetryInterval) {
      clearInterval(raState.menuRetryInterval);
      raState.menuRetryInterval = 0;
    }
  }

  // 侧栏可能晚于脚本渲染、也可能因模块切换整体重建：低频探测到「计划中心」可挂载为止
  function raScheduleMenuRetry() {
    if (raState.menuRetryInterval) return;
    raState.menuRetryInterval = setInterval(() => {
      if (!isModuleEnabled('runAnalysis') || raSyncSidebarMenuItems()) raClearMenuRetry();
    }, 1000);
  }

  function raFindHostContainer() {
    return document.querySelector('[class*="basicContainer___"]')
      || document.querySelector('.ant-layout-content')
      || document.querySelector('main');
  }

  function raOnGlobalNavClick(e) {
    if (!raState.activeView) return;
    const target = e.target;
    if (!target || typeof target.closest !== 'function') return;
    if (target.closest('.qsb-ra-menu-item') || target.closest(`#${RA_ROOT_ID}`)) return;
    // 点击任意原生侧栏菜单项或顶栏产品导航项，立即退出注入视图恢复原生页面
    if (target.closest('li.ant-menu-item') || target.closest('header a, header [role="menuitem"], header [class*="nav"]')) {
      closeRunAnalysisView();
    }
  }

  function onRunAnalysisRouteChanged() {
    if (!raState.activeView) return;
    const curHref = (location.pathname || '') + (location.search || '');
    if (raState.openedHref && curHref !== raState.openedHref) {
      closeRunAnalysisView();
    }
  }

  function closeRunAnalysisView() {
    if (raState.abortCtrl) {
      try { raState.abortCtrl.abort(); } catch (_) { }
      raState.abortCtrl = null;
    }
    raState.loading = false;
    raState.bgUpdating = false;
    raState.activeView = null;
    raDisposeCharts();
    raCloseDetailDialog();
    const root = document.getElementById(RA_ROOT_ID);
    if (root) {
      const host = root.parentElement;
      if (host) host.classList.remove('qsb-ra-host-active');
      root.remove();
    }
    document.querySelectorAll('.qsb-ra-host-active').forEach(el => el.classList.remove('qsb-ra-host-active'));
    raSyncMenuHighlight();
  }

  // ── 数据加载与缓存调度（历史日期命中秒开；今天命中先秒开再后台增量刷新） ──
  async function raLoadDate(dateStr, { forceMode = 'auto' } = {}) {
    const targetDate = dateStr || raState.selectedDate || raTodayBeijingStr();
    raState.selectedDate = targetDate;

    if (raState.abortCtrl) {
      try { raState.abortCtrl.abort(); } catch (_) { }
    }
    const ctrl = new AbortController();
    raState.abortCtrl = ctrl;
    const seq = ++raState.loadSeq;
    raState.errorMsg = '';
    raState.progress = null;

    const today = raTodayBeijingStr();
    const isToday = targetDate === today;

    let tenantInfo;
    try {
      tenantInfo = await raFetchTenantInfo(ctrl.signal);
    } catch (e) {
      if (e?.name === 'AbortError' || seq !== raState.loadSeq) return;
      tenantInfo = { tenantId: 'default', tenantName: String(document.title || '').trim() };
    }
    if (seq !== raState.loadSeq) return;

    let cached = null;
    if (forceMode !== 'full') {
      cached = await raCache.get(tenantInfo.tenantId, targetDate);
    }
    if (seq !== raState.loadSeq) return;

    // 场景 1：历史日期命中缓存且非强制刷新 → 秒开，0 网络请求
    if (forceMode === 'auto' && !isToday && cached) {
      raState.snapshot = cached;
      raState.analysis = raAnalyzeSnapshot(cached, { negativeWords: raState.negativeWords });
      raState.sourceLabel = 'cache';
      raState.loading = false;
      raState.bgUpdating = false;
      raState.progress = null;
      raRenderDynamicSections();
      return;
    }

    const prevInMem = (raState.snapshot?.date === targetDate && raState.snapshot?.tenantId === tenantInfo.tenantId)
      ? raState.snapshot
      : null;
    const incrementalBaseline = forceMode === 'full' ? null : (cached || prevInMem);

    // 场景 2：今天命中缓存且 auto → 先秒出缓存，再后台自动增量刷新
    if (forceMode === 'auto' && isToday && cached) {
      raState.snapshot = cached;
      raState.analysis = raAnalyzeSnapshot(cached, { negativeWords: raState.negativeWords });
      raState.sourceLabel = 'cache+updating';
      raState.loading = false;
      raState.bgUpdating = true;
      raState.progress = { stage: 'init', text: '已先展示缓存，正在后台增量更新今日最新状态…', done: 0, total: 0 };
      raRenderDynamicSections();
    } else {
      raState.loading = true;
      raState.bgUpdating = false;
      if (forceMode === 'full' || !incrementalBaseline) {
        raState.snapshot = null;
        raState.analysis = null;
      }
      raState.sourceLabel = forceMode === 'full' ? 'full' : 'incremental';
      raState.progress = { stage: 'init', text: '正在连接取数宝接口采集运行事实…', done: 0, total: 0 };
      raRenderDynamicSections();
    }

    try {
      const { snapshot } = await raFetchDailyRuntime({
        date: targetDate,
        tenantInfo,
        baseline: incrementalBaseline,
        incremental: forceMode !== 'full',
        signal: ctrl.signal,
        onProgress: (partialSnap, prog) => {
          if (seq !== raState.loadSeq || !raState.activeView) return;
          raState.progress = prog;
          if (partialSnap) {
            raState.snapshot = partialSnap;
            raState.analysis = raAnalyzeSnapshot(partialSnap, { negativeWords: raState.negativeWords });
          }
          raRenderDynamicSections();
        },
      });
      if (seq !== raState.loadSeq) return;
      raState.snapshot = snapshot;
      raState.analysis = raAnalyzeSnapshot(snapshot, { negativeWords: raState.negativeWords });
      raState.loading = false;
      raState.bgUpdating = false;
      raState.progress = null;
      raState.sourceLabel = forceMode === 'full' ? 'full' : 'incremental';
      if (snapshot.complete) {
        await raCache.put(snapshot);
      }
      raRenderDynamicSections();
    } catch (e) {
      if (e?.name === 'AbortError' || seq !== raState.loadSeq) return;
      raState.loading = false;
      raState.bgUpdating = false;
      raState.progress = null;
      raState.errorMsg = e?.message || '运行数据采集失败，请稍后重试';
      raRenderDynamicSections();
    }
  }

  function raRecalcFromSnapshot() {
    if (!raState.snapshot) return;
    raState.analysis = raAnalyzeSnapshot(raState.snapshot, { negativeWords: raState.negativeWords });
    raRenderDynamicSections();
  }

  // ── 视图外壳与局部更新（保留输入框焦点，动态绘制不闪烁） ──
  function raBuildShell(root) {
    const view = raState.activeView || 'overview';
    const titleText = view === 'overview' ? '运行情况' : '异常聚类';
    const today = raTodayBeijingStr();
    const yesterday = raStepDate(today, -1);

    root.innerHTML = `
      <div class="qsb-ra-card qsb-ra-toolbar">
        <div class="qsb-ra-toolbar-left">
          <span class="qsb-ra-page-title" id="qsb-ra-page-title">${raEsc(titleText)}</span>
          <div class="qsb-ra-date-group" role="group" aria-label="选择分析日期">
            <button type="button" class="qsb-ra-icon-btn" id="qsb-ra-prev-day" title="前一天" aria-label="前一天">‹</button>
            <input type="date" class="qsb-ra-date-input" id="qsb-ra-date-input" value="${raEsc(raState.selectedDate)}" max="${raEsc(today)}" aria-label="分析日期">
            <button type="button" class="qsb-ra-icon-btn" id="qsb-ra-next-day" title="后一天" aria-label="后一天">›</button>
          </div>
          <button type="button" class="qsb-ra-btn qsb-ra-btn--ghost" id="qsb-ra-btn-today" data-date="${raEsc(today)}">今天</button>
          <button type="button" class="qsb-ra-btn qsb-ra-btn--ghost" id="qsb-ra-btn-yesterday" data-date="${raEsc(yesterday)}">昨天</button>
          <span id="qsb-ra-source-pill" class="qsb-ra-pill"></span>
        </div>
        <div class="qsb-ra-toolbar-right">
          <div class="qsb-ra-neg-wrap">
            <input type="text" class="qsb-ra-input" id="qsb-ra-neg-input" value="${raEsc(raState.negativeWords)}" placeholder="负面词过滤(逗号分隔)" title="任务名包含任一词的计划将整体排除，自动保存">
            <button type="button" class="qsb-ra-input-clear" id="qsb-ra-neg-clear" title="清空负面词" aria-label="清空负面词" style="display:${raState.negativeWords ? 'inline-flex' : 'none'};">×</button>
          </div>
          <button type="button" class="qsb-ra-btn qsb-ra-btn--primary" id="qsb-ra-btn-incremental" title="复用已完成且未变化的计划，仅更新有变化的任务">增量刷新</button>
          <button type="button" class="qsb-ra-btn" id="qsb-ra-btn-full" title="忽略本地缓存，重新全量拉取当日数据">全量重拉</button>
        </div>
      </div>
      <div id="qsb-ra-status-area"></div>
      <div id="qsb-ra-body"></div>
    `;

    const dateInput = root.querySelector('#qsb-ra-date-input');
    const prevBtn = root.querySelector('#qsb-ra-prev-day');
    const nextBtn = root.querySelector('#qsb-ra-next-day');
    const todayBtn = root.querySelector('#qsb-ra-btn-today');
    const yestBtn = root.querySelector('#qsb-ra-btn-yesterday');
    const negInput = root.querySelector('#qsb-ra-neg-input');
    const negClear = root.querySelector('#qsb-ra-neg-clear');
    const incBtn = root.querySelector('#qsb-ra-btn-incremental');
    const fullBtn = root.querySelector('#qsb-ra-btn-full');

    const switchDate = d => {
      if (!d) return;
      const clamped = d > today ? today : d;
      if (dateInput) dateInput.value = clamped;
      raLoadDate(clamped, { forceMode: 'auto' });
    };

    dateInput?.addEventListener('change', () => switchDate(dateInput.value));
    prevBtn?.addEventListener('click', () => switchDate(raStepDate(raState.selectedDate || today, -1)));
    nextBtn?.addEventListener('click', () => switchDate(raStepDate(raState.selectedDate || today, 1)));
    todayBtn?.addEventListener('click', () => switchDate(today));
    yestBtn?.addEventListener('click', () => switchDate(yesterday));

    let negTimer = 0;
    negInput?.addEventListener('input', () => {
      const val = negInput.value || '';
      raState.negativeWords = val;
      if (negClear) negClear.style.display = val ? 'inline-flex' : 'none';
      try { localStorage.setItem(RA_NEG_WORDS_KEY, val); } catch (_) { }
      clearTimeout(negTimer);
      negTimer = setTimeout(raRecalcFromSnapshot, 180);
    });
    negClear?.addEventListener('click', () => {
      raState.negativeWords = '';
      if (negInput) negInput.value = '';
      negClear.style.display = 'none';
      try { localStorage.setItem(RA_NEG_WORDS_KEY, ''); } catch (_) { }
      raRecalcFromSnapshot();
    });

    incBtn?.addEventListener('click', () => raLoadDate(raState.selectedDate, { forceMode: 'incremental' }));
    fullBtn?.addEventListener('click', () => raLoadDate(raState.selectedDate, { forceMode: 'full' }));
  }

  function raRenderDynamicSections() {
    const root = document.getElementById(RA_ROOT_ID);
    if (!root || !raState.activeView) return;

    const today = raTodayBeijingStr();
    const yesterday = raStepDate(today, -1);
    const titleEl = root.querySelector('#qsb-ra-page-title');
    if (titleEl) titleEl.textContent = raState.activeView === 'overview' ? '运行情况' : '异常聚类';

    const dateInput = root.querySelector('#qsb-ra-date-input');
    if (dateInput && dateInput.value !== raState.selectedDate) dateInput.value = raState.selectedDate;
    const nextBtn = root.querySelector('#qsb-ra-next-day');
    if (nextBtn) nextBtn.disabled = raState.selectedDate >= today;
    const todayBtn = root.querySelector('#qsb-ra-btn-today');
    const yestBtn = root.querySelector('#qsb-ra-btn-yesterday');
    if (todayBtn) todayBtn.classList.toggle('qsb-ra-btn--active', raState.selectedDate === today);
    if (yestBtn) yestBtn.classList.toggle('qsb-ra-btn--active', raState.selectedDate === yesterday);

    const incBtn = root.querySelector('#qsb-ra-btn-incremental');
    const fullBtn = root.querySelector('#qsb-ra-btn-full');
    const busy = raState.loading || raState.bgUpdating;
    if (incBtn) {
      incBtn.disabled = busy;
      incBtn.textContent = busy ? '采集中…' : '增量刷新';
    }
    if (fullBtn) fullBtn.disabled = busy;

    // 来源徽标
    const pill = root.querySelector('#qsb-ra-source-pill');
    if (pill) {
      const a = raState.analysis;
      const cacheDays = getRunAnalysisCacheDays();
      const shortTime = a?.fetchedAt ? a.fetchedAt.slice(5, 16) : '';
      if (raState.loading) {
        pill.className = 'qsb-ra-pill qsb-ra-pill--live';
        pill.innerHTML = '<span class="qsb-ra-dot qsb-ra-dot--pulse"></span><span>实时采集中…</span>';
      } else if (raState.bgUpdating) {
        pill.className = 'qsb-ra-pill qsb-ra-pill--live';
        pill.innerHTML = `<span class="qsb-ra-dot qsb-ra-dot--pulse"></span><span>已读缓存 · 后台增量更新中</span>`;
      } else if (raState.sourceLabel === 'cache' && a) {
        pill.className = 'qsb-ra-pill qsb-ra-pill--cache';
        pill.innerHTML = `<span class="qsb-ra-dot"></span><span>本地缓存${shortTime ? ' · ' + raEsc(shortTime) : ''}</span>`;
      } else if (a) {
        pill.className = 'qsb-ra-pill qsb-ra-pill--cache';
        pill.innerHTML = `<span class="qsb-ra-dot"></span><span>${cacheDays > 0 ? '已更新并缓存' : '实时结果(缓存已关)'}${shortTime ? ' · ' + raEsc(shortTime) : ''}</span>`;
      } else {
        pill.className = 'qsb-ra-pill';
        pill.innerHTML = '<span class="qsb-ra-dot"></span><span>待加载</span>';
      }
    }

    // 状态/进度/告警提示区
    const statusArea = root.querySelector('#qsb-ra-status-area');
    if (statusArea) {
      const banners = [];
      if (raState.progress) {
        const pct = raState.progress.total > 0
          ? Math.min(100, Math.round((raState.progress.done / raState.progress.total) * 100))
          : 15;
        banners.push(`
          <div class="qsb-ra-banner qsb-ra-banner--progress" aria-live="polite">
            <div style="flex:1;min-inline-size:220px;">
              <div><strong>${raState.bgUpdating ? '后台增量更新' : '正在动态采集'}：</strong>${raEsc(raState.progress.text || '')}</div>
              <div class="qsb-ra-progress-track"><div class="qsb-ra-progress-fill" style="inline-size:${pct}%;"></div></div>
            </div>
          </div>
        `);
      }
      if (raState.errorMsg) {
        banners.push(`<div class="qsb-ra-banner qsb-ra-banner--error" role="alert"><span>⚠ ${raEsc(raState.errorMsg)}</span></div>`);
      }
      const a = raState.analysis;
      if (a && a.negativeFilteredCount > 0) {
        banners.push(`<div class="qsb-ra-banner qsb-ra-banner--warn"><span>已按负面词排除 <strong>${a.negativeFilteredCount}</strong> 个计划（词：${raEsc(a.negativeWords.join('、'))}），以下统计与聚类均不含这些计划。</span></div>`);
      }
      if (a && a.warnings.length && !raState.loading) {
        banners.push(`<div class="qsb-ra-banner qsb-ra-banner--warn"><span>部分采集提示（${a.warnings.length} 项）：${raEsc(a.warnings.slice(0, 2).join('；'))}${a.warnings.length > 2 ? '…' : ''}</span></div>`);
      }
      statusArea.innerHTML = banners.join('');
    }

    const bodyEl = root.querySelector('#qsb-ra-body');
    if (!bodyEl) return;

    if (!raState.analysis) {
      raDisposeCharts();
      bodyEl.removeAttribute('data-ra-rendered-view');
      bodyEl.innerHTML = raState.loading
        ? '<div class="qsb-ra-card qsb-ra-empty">正在拉取当日计划运行记录与工作项详情，稍后自动开始动态绘制…</div>'
        : '<div class="qsb-ra-card qsb-ra-empty">暂无分析数据，请点击右上角「增量刷新」开始采集。</div>';
      return;
    }

    if (raState.activeView === 'overview') {
      raRenderOverviewBody(bodyEl, raState.analysis);
    } else {
      raRenderClustersBody(bodyEl, raState.analysis);
    }
  }

  // ── 页面 1：运行情况（4 KPI + 24h并发机器人数 + 长耗时 TOP 10 + 甘特图） ──
  function raRenderOverviewBody(container, a) {
    const ps = a.planStats;
    const ds = a.durationStats;
    const rateText = ps.successRate === null ? '—' : `${ps.successRate}%`;
    const rateColor = ps.failed > 0 ? '#0f172a' : '#059669';
    const spanText = ds.earliestStart !== '-' && ds.latestEnd !== '-'
      ? `${ds.earliestStart.slice(11, 16)} ~ ${ds.latestEnd.slice(11, 16)}`
      : '-';

    const clusterChecking = a.l4PendingCount > 0;
    const clusterCount = a.errorClusters.length;
    const topCluster = a.errorClusters[0] || null;
    const clusterKpiClass = clusterCount > 0 ? 'qsb-ra-kpi--rose' : 'qsb-ra-kpi--emerald';
    const clusterBadge = clusterChecking
      ? '<span class="qsb-ra-kpi-badge qsb-ra-kpi-badge--amber">核验中…</span>'
      : (clusterCount > 0
        ? '<span class="qsb-ra-kpi-badge qsb-ra-kpi-badge--rose">查看聚类 ➔</span>'
        : '<span class="qsb-ra-kpi-badge qsb-ra-kpi-badge--emerald">良好</span>');

    const peakText = a.peakHourSummary
      ? `峰值时段: ${a.peakHourSummary.label} (峰值 ${a.peakHourSummary.peakRobots} 台并发)`
      : '全天无并发运行';
    const ganttHeight = Math.max(260, a.ganttBotNames.length * 42 + 64);

    // 仅当视图结构不是 overview 时重建骨架，动态绘制期间复用图表容器避免反复闪屏
    if (container.getAttribute('data-ra-rendered-view') !== 'overview' || !container.querySelector('#qsb-ra-kpi-grid')) {
      raDisposeCharts();
      container.setAttribute('data-ra-rendered-view', 'overview');
      container.innerHTML = `
        <div class="qsb-ra-kpi-grid" id="qsb-ra-kpi-grid"></div>
        <div class="qsb-ra-chart-grid" style="margin-block-start:16px;">
          <section class="qsb-ra-panel">
            <div class="qsb-ra-panel-head">
              <h3 class="qsb-ra-panel-title">24小时并发执行机器人数</h3>
              <span class="qsb-ra-kpi-badge qsb-ra-kpi-badge--amber" id="qsb-ra-peak-badge"></span>
            </div>
            <div class="qsb-ra-panel-body">
              <div id="qsb-ra-hourly-empty" class="qsb-ra-empty" style="display:none;">全天无机器人运行记录</div>
              <div id="qsb-ra-hourly-chart" style="inline-size:100%;block-size:240px;"></div>
            </div>
          </section>
          <section class="qsb-ra-panel">
            <div class="qsb-ra-panel-head">
              <h3 class="qsb-ra-panel-title">长耗时任务 TOP 10</h3>
              <span class="qsb-ra-panel-meta">单次 workId 运行排行 · 悬停查看详情</span>
            </div>
            <div class="qsb-ra-panel-body">
              <div id="qsb-ra-top-empty" class="qsb-ra-empty" style="display:none;">无长耗时任务</div>
              <div id="qsb-ra-top-chart" style="inline-size:100%;block-size:240px;"></div>
            </div>
          </section>
        </div>
        <section class="qsb-ra-panel" style="margin-block-start:16px;">
          <div class="qsb-ra-panel-head">
            <h3 class="qsb-ra-panel-title" id="qsb-ra-gantt-title">任务运行甘特图</h3>
            <div class="qsb-ra-panel-meta">
              <span class="qsb-ra-legend-item"><i class="qsb-ra-swatch" style="background:${RA_GANTT_COLORS.altA};"></i><i class="qsb-ra-swatch" style="background:${RA_GANTT_COLORS.altB};margin-inline-start:-2px;"></i>成功(交替)</span>
              <span class="qsb-ra-legend-item"><i class="qsb-ra-swatch" style="background:${RA_GANTT_COLORS.recovered};"></i>失败(已重试成功)</span>
              <span class="qsb-ra-legend-item"><i class="qsb-ra-swatch" style="background:${RA_GANTT_COLORS.failed};"></i>失败</span>
              <span class="qsb-ra-legend-item"><i class="qsb-ra-swatch" style="background:${RA_GANTT_COLORS.running};"></i>运行中</span>
              <span>点击条目查看详情</span>
            </div>
          </div>
          <div class="qsb-ra-panel-body">
            <div id="qsb-ra-gantt-empty" class="qsb-ra-empty" style="display:none;">暂无可绘制的机器人运行记录</div>
            <div id="qsb-ra-gantt-chart" style="inline-size:100%;block-size:260px;"></div>
          </div>
        </section>
      `;
    }

    // 更新 4 张 KPI 卡片
    const kpiGrid = container.querySelector('#qsb-ra-kpi-grid');
    if (kpiGrid) {
      kpiGrid.innerHTML = `
        <div class="qsb-ra-kpi qsb-ra-kpi--teal">
          <div class="qsb-ra-kpi-head">
            <span class="qsb-ra-kpi-title">计划成功率</span>
            <span class="qsb-ra-kpi-badge ${ps.failed > 0 ? 'qsb-ra-kpi-badge--amber' : ''}" title="按总计划维度统计，共 ${ds.totalWorks} 次执行尝试">共 ${ps.total} 个计划</span>
          </div>
          <div>
            <div class="qsb-ra-kpi-val" style="color:${rateColor};">${rateText}</div>
            <div class="qsb-ra-kpi-sub">
              <span>成功: <b style="color:#059669;">${ps.success}</b></span>
              <span>失败: <b style="color:${ps.failed > 0 ? '#e11d48' : '#64748b'};">${ps.failed}</b></span>
              <span>运行中: <b style="color:#d97706;">${ps.running}</b></span>
              <span>待运行: <b style="color:#475569;">${ps.pending}</b></span>
            </div>
          </div>
        </div>
        <div class="qsb-ra-kpi qsb-ra-kpi--slate">
          <div class="qsb-ra-kpi-head">
            <span class="qsb-ra-kpi-title">纯计算耗时</span>
            <span class="qsb-ra-kpi-badge">平均并发 ${raEsc(ds.concurrencyMultiplier)}x</span>
          </div>
          <div>
            <div class="qsb-ra-kpi-val">${raEsc(ds.totalRuntimeHours)} <span class="qsb-ra-kpi-unit">小时</span></div>
            <div class="qsb-ra-kpi-sub">
              <span>全天跨度: <b>${raEsc(ds.totalSpanHours)}h</b> (${raEsc(spanText)})</span>
            </div>
          </div>
        </div>
        <div class="qsb-ra-kpi ${clusterKpiClass} qsb-ra-kpi--clickable" id="qsb-ra-kpi-goto-clusters" role="button" tabindex="0" title="点击进入「异常聚类」查看最新失败归因">
          <div class="qsb-ra-kpi-head">
            <span class="qsb-ra-kpi-title">最新异常聚类</span>
            ${clusterBadge}
          </div>
          <div>
            <div class="qsb-ra-kpi-val" style="color:${clusterCount > 0 ? '#e11d48' : '#059669'};">${clusterChecking && !clusterCount ? '…' : clusterCount} <span class="qsb-ra-kpi-unit">类</span></div>
            <div class="qsb-ra-kpi-sub">
              <span style="overflow:clip;text-overflow:ellipsis;white-space:nowrap;">${topCluster ? `高频: ${raEsc(topCluster.errCode)} (${topCluster.count}次 · ${topCluster.affectedPlans.length}计划)` : (clusterChecking ? '正在核验最新失败流程块…' : '各计划最新执行未发现异常')}</span>
            </div>
          </div>
        </div>
        <div class="qsb-ra-kpi qsb-ra-kpi--amber">
          <div class="qsb-ra-kpi-head">
            <span class="qsb-ra-kpi-title">${raEsc(a.robotLabel)}</span>
            <span class="qsb-ra-kpi-badge qsb-ra-kpi-badge--amber">${a.uniqueStoresCount} 店铺</span>
          </div>
          <div>
            <div class="qsb-ra-kpi-val">${a.uniqueBotsCount} <span class="qsb-ra-kpi-unit">台机器人</span></div>
            <div class="qsb-ra-kpi-sub">
              <span>承载 <b>${ps.total}</b> 个计划 · <b>${ds.totalWorks}</b> 次执行尝试</span>
            </div>
          </div>
        </div>
      `;
      const gotoBtn = kpiGrid.querySelector('#qsb-ra-kpi-goto-clusters');
      if (gotoBtn) {
        const go = () => openRunAnalysisView('clusters');
        gotoBtn.addEventListener('click', go);
        gotoBtn.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
      }
    }

    const peakBadge = container.querySelector('#qsb-ra-peak-badge');
    if (peakBadge) peakBadge.textContent = peakText;
    const ganttTitle = container.querySelector('#qsb-ra-gantt-title');
    if (ganttTitle) ganttTitle.textContent = `任务运行甘特图（按${a.robotLabel}，24小时）`;

    const ganttChartEl = container.querySelector('#qsb-ra-gantt-chart');
    if (ganttChartEl) ganttChartEl.style.blockSize = `${ganttHeight}px`;

    // 渲染 3 张 ECharts 图表
    raRenderHourlyChart(a);
    raRenderTopDurationChart(a);
    raRenderGanttChart(a);
  }

  function raRenderHourlyChart(a) {
    const el = document.getElementById('qsb-ra-hourly-chart');
    const emptyEl = document.getElementById('qsb-ra-hourly-empty');
    if (!el || !emptyEl) return;
    const hasData = a.hourlyRobots.some(h => h.peakRobots > 0);
    if (!hasData) {
      el.style.display = 'none';
      emptyEl.style.display = 'block';
      return;
    }
    el.style.display = 'block';
    emptyEl.style.display = 'none';
    const chart = raGetChart('qsb-ra-hourly-chart');
    if (!chart) {
      emptyEl.textContent = '图表库 ECharts 未就绪，请检查 @require 依赖';
      emptyEl.style.display = 'block';
      return;
    }
    const peak = a.peakHourSummary ? a.peakHourSummary.peakRobots : 0;
    const labels = a.hourlyRobots.map(h => h.label);
    const values = a.hourlyRobots.map(h => h.peakRobots);
    const colors = values.map(v => (v > 0 && v === peak ? '#f59e0b' : '#3b82f6'));

    chart.setOption({
      animation: !raState.loading,
      grid: { left: 8, right: 10, top: 20, bottom: 4, containLabel: true },
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        formatter: params => {
          const p = params?.[0];
          const item = p ? a.hourlyRobots[p.dataIndex] : null;
          if (!item) return '';
          const peakMark = item.peakRobots > 0 && item.peakRobots === peak ? ' <span style="color:#d97706;font-weight:700;">(全天峰值)</span>' : '';
          return `<div style="font-size:12px;line-height:1.6;">
            <div style="font-weight:700;color:#0f172a;">${raEsc(item.slot)}${peakMark}</div>
            <div>瞬时峰值并发：<b>${item.peakRobots}</b> 台机器人${item.peakTime ? ` <span style="color:#64748b;">(${raEsc(item.peakTime)})</span>` : ''}</div>
            <div>时段活跃机器：<b>${item.activeRobots}</b> 台机器人</div>
          </div>`;
        },
      },
      xAxis: {
        type: 'category',
        data: labels,
        axisLabel: { interval: 3, fontSize: 10.5, color: '#64748b' },
        axisLine: { lineStyle: { color: '#e2e8f0' } },
        axisTick: { show: false },
      },
      yAxis: {
        type: 'value',
        minInterval: 1,
        axisLabel: { fontSize: 10.5, color: '#64748b', formatter: v => `${v}台` },
        splitLine: { lineStyle: { color: '#f1f5f9' } },
      },
      series: [{
        type: 'bar',
        data: values,
        itemStyle: { color: p => colors[p.dataIndex], borderRadius: [4, 4, 0, 0] },
        barCategoryGap: '30%',
      }],
    }, true);
  }

  function raRenderTopDurationChart(a) {
    const el = document.getElementById('qsb-ra-top-chart');
    const emptyEl = document.getElementById('qsb-ra-top-empty');
    if (!el || !emptyEl) return;
    const tasks = a.durationStats.topDurationTasks || [];
    if (!tasks.length) {
      el.style.display = 'none';
      emptyEl.style.display = 'block';
      return;
    }
    el.style.display = 'block';
    emptyEl.style.display = 'none';
    const chart = raGetChart('qsb-ra-top-chart');
    if (!chart) return;
    const ordered = tasks.slice().reverse();

    chart.setOption({
      animation: !raState.loading,
      grid: { left: 8, right: 56, top: 8, bottom: 4, containLabel: true },
      tooltip: {
        trigger: 'item',
        confine: true,
        extraCssText: 'max-width:340px;white-space:normal;word-break:break-word;box-shadow:0 4px 12px rgba(0,0,0,0.12);border-radius:8px;padding:10px 12px;font-size:11.5px;line-height:1.55;color:#334155;',
        formatter: p => {
          const t = ordered[p.dataIndex];
          if (!t) return '';
          const stores = String(t.storeName || '-').split(/[,，]/).map(s => s.trim()).filter(Boolean);
          const storeText = stores.length > 2 ? `${stores.slice(0, 2).join('、')} 等 ${stores.length} 家店铺` : (t.storeName || '-');
          const statusTag = t.isFailed
            ? (t.recovered ? '<span style="color:#d97706;font-weight:700;">↺ 失败(已重试成功)</span>' : '<span style="color:#e11d48;font-weight:700;">✗ 失败</span>')
            : (t.isRunning ? '<span style="color:#64748b;">▶ 运行中</span>' : '<span style="color:#059669;font-weight:700;">✓ 成功</span>');
          return `
            <div style="font-weight:700;color:#0f172a;margin-bottom:4px;">${raEsc(t.jobName)} ${statusTag}</div>
            <div>店铺：<span style="color:#0369a1;">${raEsc(storeText)}</span></div>
            <div>耗时：<b style="color:#2563eb;">${raEsc(t.elapsedMinutes)} 分</b> <span style="color:#64748b;">(${t.elapsedSeconds} 秒)</span></div>
            <div>${raEsc(a.robotLabel)}：<b>${raEsc(t.botName)}</b></div>
            <div style="color:#94a3b8;font-family:monospace;font-size:10.5px;">${raEsc(String(t.startTime || '').slice(11))} ~ ${raEsc(String(t.endTime || '').slice(11))}</div>
          `;
        },
      },
      xAxis: {
        type: 'value',
        axisLabel: { fontSize: 10.5, color: '#64748b', formatter: v => `${Math.round(v / 60)}分` },
        splitLine: { lineStyle: { color: '#f1f5f9' } },
      },
      yAxis: {
        type: 'category',
        data: ordered.map(t => {
          const n = String(t.jobName || '-');
          return n.length > 13 ? `${n.slice(0, 13)}…` : n;
        }),
        axisLabel: { fontSize: 10.5, color: '#334155' },
        axisTick: { show: false },
        axisLine: { lineStyle: { color: '#e2e8f0' } },
      },
      series: [{
        type: 'bar',
        data: ordered.map(t => ({
          value: t.elapsedSeconds,
          itemStyle: {
            color: t.isFailed ? (t.recovered ? RA_GANTT_COLORS.recovered : RA_GANTT_COLORS.failed) : '#3b82f6',
            borderRadius: [0, 4, 4, 0],
          },
        })),
        label: {
          show: true,
          position: 'right',
          fontSize: 10.5,
          color: '#1d4ed8',
          fontWeight: 'bold',
          formatter: p => `${ordered[p.dataIndex]?.elapsedMinutes || '0.0'}分`,
        },
        barCategoryGap: '36%',
      }],
    }, true);
  }

  function raRenderGanttChart(a) {
    const el = document.getElementById('qsb-ra-gantt-chart');
    const emptyEl = document.getElementById('qsb-ra-gantt-empty');
    if (!el || !emptyEl) return;
    const entries = a.ganttEntries || [];
    const bots = a.ganttBotNames || [];
    if (!entries.length || !bots.length) {
      el.style.display = 'none';
      emptyEl.style.display = 'block';
      return;
    }
    el.style.display = 'block';
    emptyEl.style.display = 'none';
    const chart = raGetChart('qsb-ra-gantt-chart');
    const lib = raGetEcharts();
    if (!chart || !lib) return;

    if (el.clientWidth && el.clientHeight) {
      try { chart.resize({ width: el.clientWidth, height: el.clientHeight }); } catch (_) { }
    }

    const data = entries.map(e => ({
      value: [e.row, e.startH, e.endH],
      workUuid: e.workUuid,
      exeOrderUuid: e.exeOrderUuid,
      jobName: e.jobName,
      storeName: e.storeName,
      botName: e.botName,
      durH: e.durH,
      failed: e.failed,
      recovered: e.recovered,
      running: e.running,
      unknown: e.unknown,
      startTime: e.startTime,
      endTime: e.endTime,
      observedUntil: e.observedUntil,
      color: e.color,
    }));

    chart.setOption({
      animation: false,
      grid: { left: 8, right: 16, top: 10, bottom: 8, containLabel: true },
      tooltip: {
        trigger: 'item',
        confine: true,
        extraCssText: 'max-width:340px;white-space:normal;word-break:break-word;box-shadow:0 4px 12px rgba(0,0,0,0.12);border-radius:8px;padding:10px 12px;font-size:11.5px;line-height:1.55;',
        formatter: p => {
          const d = p.data || {};
          const status = d.failed
            ? (d.recovered
              ? '<span style="color:#d97706;font-weight:700;">↺ 失败(已重试成功)</span>'
              : '<span style="color:#e11d48;font-weight:700;">✗ 失败</span>')
            : (d.unknown ? '<span style="color:#64748b;">未知</span>'
              : d.running ? '<span style="color:#64748b;">▶ 运行中</span>'
                : '<span style="color:#059669;font-weight:700;">✓ 成功</span>');
          return `<b>${raEsc(d.jobName || '-')}</b> ${status}`
            + `<br/>${raEsc(raHoursToHHMM(d.value[1]))} ~ ${raEsc(raHoursToHHMM(d.value[2]))}`
            + ` (${d.observedUntil ? '已历时' : '运行'} <b>${raEsc(raFormatDurHours(d.durH))}</b>)`
            + (d.observedUntil ? `<br/>截至采集时刻：${raEsc(d.observedUntil)}` : '')
            + `<br/>${raEsc(a.robotLabel)}：<b>${raEsc(d.botName || '-')}</b>`
            + `<br/><span style="color:#94a3b8;">点击查看完整详情</span>`;
        },
      },
      xAxis: {
        type: 'value',
        min: 0,
        max: 24,
        interval: 2,
        axisLabel: {
          fontSize: 10.5,
          color: '#64748b',
          formatter: v => `${String(Math.floor(v)).padStart(2, '0')}:00`,
        },
        splitLine: { show: true, lineStyle: { color: '#f1f5f9' } },
      },
      yAxis: {
        type: 'category',
        inverse: true,
        data: bots,
        axisLabel: { fontSize: 11, color: '#334155', width: 104, overflow: 'truncate' },
        axisTick: { show: false },
        axisLine: { lineStyle: { color: '#e2e8f0' } },
      },
      series: [{
        type: 'custom',
        progressive: 1500,
        progressiveThreshold: 2500,
        renderItem: (params, api) => {
          const catIndex = api.value(0);
          const start = api.coord([api.value(1), catIndex]);
          const end = api.coord([api.value(2), catIndex]);
          const bandHeight = api.size([0, 1])[1];
          const barHeight = Math.min(22, Math.max(14, bandHeight * 0.56));
          const rectShape = lib.graphic.clipRectByRect({
            x: start[0],
            y: start[1] - barHeight / 2,
            width: Math.max(end[0] - start[0], 3),
            height: barHeight,
          }, {
            x: params.coordSys.x,
            y: params.coordSys.y,
            width: params.coordSys.width,
            height: params.coordSys.height,
          });
          if (rectShape) rectShape.r = Math.min(3, rectShape.width / 2, rectShape.height / 2);
          return rectShape && {
            type: 'rect',
            shape: rectShape,
            style: api.style({ fill: data[params.dataIndex].color }),
          };
        },
        encode: { x: [1, 2], y: 0 },
        data,
        clip: true,
      }],
    }, true);

    if (!chart.__qsbGanttClickWired) {
      chart.__qsbGanttClickWired = true;
      chart.on('click', p => {
        const d = p?.data;
        if (!d?.jobName) return;
        const status = d.failed
          ? (d.recovered ? '失败（同订单后续重试已成功）' : '失败')
          : (d.unknown ? '未知' : d.running ? '运行中' : '成功');
        const lines = [
          `【任务计划】${d.jobName}`,
          `【涉及店铺】${d.storeName || '-'}`,
          `【机器人】${d.botName || '-'}`,
          `【执行状态】${status}`,
          `【执行时段】${d.startTime || '-'} ~ ${d.observedUntil ? `${raHoursToHHMM(d.value[2])} (进行中)` : (d.endTime || '-')}`,
          `【运行时长】${raFormatDurHours(d.durH)}`,
          d.workUuid ? `【Work ID】${d.workUuid}` : '',
          d.exeOrderUuid ? `【订单 ID】${d.exeOrderUuid}` : '',
        ].filter(Boolean);
        raOpenDetailDialog('甘特条目详情', lines.join('\n'));
      });
    }
  }

  // ── 页面 2：异常聚类（仅各计划最新失败 workId，优化排版：侧别环图+可点卡片+紧凑折叠列表） ──
  function raSideBadgeClass(side) {
    if (side === RA_SIDE_FLOW) return 'qsb-ra-side-badge--flow';
    if (side === RA_SIDE_PLATFORM) return 'qsb-ra-side-badge--platform';
    if (side === RA_SIDE_CUSTOMER) return 'qsb-ra-side-badge--customer';
    return 'qsb-ra-side-badge--unknown';
  }

  function raRenderClustersBody(container, a) {
    if (container.getAttribute('data-ra-rendered-view') !== 'clusters' || !container.querySelector('#qsb-ra-cluster-list')) {
      raDisposeCharts();
      container.setAttribute('data-ra-rendered-view', 'clusters');
      container.innerHTML = `
        <section class="qsb-ra-panel">
          <div class="qsb-ra-panel-head">
            <h3 class="qsb-ra-panel-title">错误码侧别分布（仅统计各计划最新失败 workId）</h3>
            <span class="qsb-ra-panel-meta">3xxx 流程侧 · 2xxx 平台侧 · 1xxx 客户侧 · 其余未分类（点击卡片或扇区筛选）</span>
          </div>
          <div class="qsb-ra-panel-body">
            <div class="qsb-ra-side-layout">
              <div>
                <div id="qsb-ra-side-empty" class="qsb-ra-empty" style="display:none;padding:24px 8px;">暂无异常侧别数据</div>
                <div id="qsb-ra-side-chart" style="inline-size:100%;block-size:210px;"></div>
              </div>
              <div class="qsb-ra-side-cards" id="qsb-ra-side-cards"></div>
            </div>
          </div>
        </section>

        <section class="qsb-ra-panel" style="margin-block-start:16px;">
          <div class="qsb-ra-cluster-toolbar">
            <div class="qsb-ra-filter-pills" id="qsb-ra-side-pills" role="group" aria-label="按责任侧筛选异常聚类"></div>
            <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
              <div class="qsb-ra-neg-wrap">
                <input type="search" class="qsb-ra-input" id="qsb-ra-cluster-search" value="${raEsc(raState.clusterSearch)}" placeholder="搜错误码/流程块/计划/店铺">
              </div>
              <button type="button" class="qsb-ra-btn" id="qsb-ra-copy-all-shops" title="复制当前筛选下全部异常聚类的去重店铺名（一行一个）">复制全部店铺</button>
              <button type="button" class="qsb-ra-btn" id="qsb-ra-toggle-all" aria-expanded="false">展开全部</button>
            </div>
          </div>
          <div class="qsb-ra-cluster-list" id="qsb-ra-cluster-list"></div>
        </section>
      `;

      const searchInput = container.querySelector('#qsb-ra-cluster-search');
      let searchTimer = 0;
      searchInput?.addEventListener('input', () => {
        raState.clusterSearch = searchInput.value || '';
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
          if (raState.analysis) raRenderClusterListOnly(container, raState.analysis);
        }, 140);
      });

      const toggleAllBtn = container.querySelector('#qsb-ra-toggle-all');
      toggleAllBtn?.addEventListener('click', () => {
        const listEl = container.querySelector('#qsb-ra-cluster-list');
        if (!listEl) return;
        const expand = toggleAllBtn.getAttribute('aria-expanded') !== 'true';
        listEl.querySelectorAll('details.qsb-ra-cluster').forEach(d => { d.open = expand; });
        toggleAllBtn.setAttribute('aria-expanded', String(expand));
        toggleAllBtn.textContent = expand ? '收起全部' : '展开全部';
      });

      const copyAllShopsBtn = container.querySelector('#qsb-ra-copy-all-shops');
      copyAllShopsBtn?.addEventListener('click', async () => {
        const shops = Array.isArray(copyAllShopsBtn.__qsbShops) ? copyAllShopsBtn.__qsbShops : [];
        if (!shops.length) return;
        const ok = await raCopyText(shops.join('\n'));
        copyAllShopsBtn.textContent = ok ? `已复制 ${shops.length} 家 ✓` : '复制失败';
        setTimeout(() => {
          if (copyAllShopsBtn.isConnected) {
            const curLen = Array.isArray(copyAllShopsBtn.__qsbShops) ? copyAllShopsBtn.__qsbShops.length : 0;
            copyAllShopsBtn.textContent = curLen ? `复制全部店铺 (${curLen})` : '复制全部店铺';
          }
        }, 1600);
      });
    }

    // 渲染侧别摘要卡片
    const sideCards = container.querySelector('#qsb-ra-side-cards');
    if (sideCards) {
      const totalClusters = a.errorClusters.length;
      const cardsHtml = [
        `<button type="button" class="qsb-ra-side-tile ${raState.sideFilter === 'all' ? 'qsb-ra-side-tile--active' : ''}" data-side="all">
          <span class="qsb-ra-side-tile-head"><span>全部最新异常</span><span class="qsb-ra-kpi-badge">${a.planStats.failed} 计划</span></span>
          <span class="qsb-ra-side-tile-val">${totalClusters} <span class="qsb-ra-kpi-unit">类</span></span>
          <span class="qsb-ra-side-tile-sub">共 ${a.totalFailedBlocks} 次流程块报错</span>
        </button>`,
      ];
      for (const s of a.errorSideStats) {
        const topCodeText = s.topCodes.length
          ? s.topCodes.slice(0, 2).map(([c, n]) => `${c}×${n}`).join(' · ')
          : '无此类报错';
        cardsHtml.push(`
          <button type="button" class="qsb-ra-side-tile ${raState.sideFilter === s.side ? 'qsb-ra-side-tile--active' : ''}" data-side="${raEsc(s.side)}">
            <span class="qsb-ra-side-tile-head">
              <span style="display:inline-flex;align-items:center;gap:5px;"><i class="qsb-ra-swatch" style="background:${s.color};border-radius:50%;width:8px;height:8px;"></i>${raEsc(s.side)}</span>
              <span class="qsb-ra-kpi-badge">${s.clusterCount} 类</span>
            </span>
            <span class="qsb-ra-side-tile-val">${s.count} <span class="qsb-ra-kpi-unit">次</span></span>
            <span class="qsb-ra-side-tile-sub">${raEsc(topCodeText)}</span>
          </button>
        `);
      }
      sideCards.innerHTML = cardsHtml.join('');
      sideCards.querySelectorAll('.qsb-ra-side-tile').forEach(btn => {
        btn.addEventListener('click', () => {
          const targetSide = btn.getAttribute('data-side') || 'all';
          raState.sideFilter = (raState.sideFilter === targetSide && targetSide !== 'all') ? 'all' : targetSide;
          raRenderClustersBody(container, a);
        });
      });
    }

    // 渲染筛选胶囊
    const pillsEl = container.querySelector('#qsb-ra-side-pills');
    if (pillsEl) {
      const defs = [
        { key: 'all', label: `全部 (${a.errorClusters.length})` },
        ...a.errorSideStats.map(s => ({ key: s.side, label: `${s.side} (${s.clusterCount})` })),
      ];
      pillsEl.innerHTML = defs.map(d =>
        `<button type="button" class="qsb-ra-filter-pill" data-side="${raEsc(d.key)}" aria-pressed="${raState.sideFilter === d.key ? 'true' : 'false'}">${raEsc(d.label)}</button>`
      ).join('');
      pillsEl.querySelectorAll('.qsb-ra-filter-pill').forEach(btn => {
        btn.addEventListener('click', () => {
          raState.sideFilter = btn.getAttribute('data-side') || 'all';
          raRenderClustersBody(container, a);
        });
      });
    }

    raRenderErrorSideChart(a, container);
    raRenderClusterListOnly(container, a);
  }

  function raRenderErrorSideChart(a, container) {
    const el = document.getElementById('qsb-ra-side-chart');
    const emptyEl = document.getElementById('qsb-ra-side-empty');
    if (!el || !emptyEl) return;
    const activeSides = a.errorSideStats.filter(s => s.count > 0);
    if (!activeSides.length) {
      el.style.display = 'none';
      emptyEl.style.display = 'block';
      emptyEl.textContent = a.l4PendingCount > 0 ? '正在核验最新失败流程块…' : '各计划最新执行均无异常报错';
      return;
    }
    el.style.display = 'block';
    emptyEl.style.display = 'none';
    const chart = raGetChart('qsb-ra-side-chart');
    if (!chart) return;
    const total = activeSides.reduce((sum, s) => sum + s.count, 0);

    chart.setOption({
      animation: !raState.loading,
      tooltip: {
        trigger: 'item',
        formatter: p => {
          const item = activeSides[p.dataIndex];
          if (!item) return '';
          const pct = total ? ((item.count / total) * 100).toFixed(1) : '0.0';
          const codes = item.topCodes.map(([c, n]) => `${c}×${n}`).join(', ');
          return `<b>${raEsc(item.side)}</b>：${item.count} 次 (${pct}%)`
            + `<br/>聚类数：${item.clusterCount} 类`
            + (codes ? `<br/>高频码：${raEsc(codes)}` : '');
        },
      },
      legend: { bottom: 0, icon: 'circle', itemWidth: 8, itemHeight: 8, textStyle: { fontSize: 11, color: '#475569' } },
      series: [{
        type: 'pie',
        radius: ['38%', '62%'],
        center: ['50%', '40%'],
        label: { show: true, fontSize: 11, formatter: '{b}\n{c} ({d}%)' },
        data: activeSides.map(s => ({
          name: s.side,
          value: s.count,
          itemStyle: { color: s.color },
        })),
      }],
    }, true);

    if (!chart.__qsbSideClickWired) {
      chart.__qsbSideClickWired = true;
      chart.on('click', p => {
        if (!p?.name || !raState.analysis) return;
        raState.sideFilter = raState.sideFilter === p.name ? 'all' : p.name;
        raRenderClustersBody(container, raState.analysis);
      });
    }
  }

  function raRenderClusterListOnly(container, a) {
    const listEl = container.querySelector('#qsb-ra-cluster-list');
    if (!listEl) return;
    const kw = (raState.clusterSearch || '').trim().toLowerCase();
    const filtered = a.errorClusters.filter(ec => {
      if (raState.sideFilter !== 'all' && ec.side !== raState.sideFilter) return false;
      if (!kw) return true;
      return ec.errCode.toLowerCase().includes(kw)
        || ec.blockName.toLowerCase().includes(kw)
        || ec.errMessage.toLowerCase().includes(kw)
        || ec.affectedPlans.some(p => p.toLowerCase().includes(kw))
        || ec.affectedShops.some(s => s.toLowerCase().includes(kw));
    });

    const allFilteredShops = Array.from(new Set(filtered.flatMap(ec => ec.affectedShops || [])));
    const copyAllShopsBtn = container.querySelector('#qsb-ra-copy-all-shops');
    if (copyAllShopsBtn) {
      copyAllShopsBtn.__qsbShops = allFilteredShops;
      copyAllShopsBtn.disabled = allFilteredShops.length === 0;
      copyAllShopsBtn.textContent = allFilteredShops.length ? `复制全部店铺 (${allFilteredShops.length})` : '复制全部店铺';
    }

    const toggleAllBtn = container.querySelector('#qsb-ra-toggle-all');
    if (!filtered.length) {
      if (toggleAllBtn) {
        toggleAllBtn.setAttribute('aria-expanded', 'false');
        toggleAllBtn.textContent = '展开全部';
      }
      const msg = a.l4PendingCount > 0
        ? `正在核验 ${a.l4PendingCount} 个失败计划的最新流程块，请稍候…`
        : (a.errorClusters.length
          ? '当前筛选条件下没有匹配的异常聚类'
          : '当日所有计划的最新执行均无异常聚类记录');
      listEl.innerHTML = `<div class="qsb-ra-empty">${raEsc(msg)}</div>`;
      return;
    }

    const defaultOpenFirst = filtered.length <= 3;
    listEl.innerHTML = filtered.map((ec, idx) => {
      const openAttr = (defaultOpenFirst && idx === 0) ? ' open' : '';
      const planTags = ec.affectedPlans.length
        ? ec.affectedPlans.map(p => `<button type="button" class="qsb-ra-tag qsb-ra-tag--copy" data-copy="${raEsc(p)}" title="点击复制计划名">${raEsc(p)}</button>`).join('')
        : '<span class="qsb-ra-tag">未知计划</span>';
      const shopTags = ec.affectedShops.length
        ? ec.affectedShops.map(s => `<button type="button" class="qsb-ra-tag qsb-ra-tag--copy" data-copy="${raEsc(s)}" title="点击复制店铺名">${raEsc(s)}</button>`).join('')
        : '<span class="qsb-ra-tag">未知店铺</span>';
      const dbHtml = ec.dbMsgs.length
        ? `<div><div class="qsb-ra-col-label">入库诊断</div><div class="qsb-ra-tags">${ec.dbMsgs.map(d => `<span class="qsb-ra-tag">${raEsc(d)}</span>`).join('')}</div></div>`
        : '';

      return `
        <details class="qsb-ra-cluster" data-cluster-idx="${idx}"${openAttr}>
          <summary>
            <div class="qsb-ra-cluster-sum-main">
              <svg class="qsb-ra-cluster-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"></polyline></svg>
              <span class="qsb-ra-code-badge">${raEsc(ec.errCode)}</span>
              <span class="qsb-ra-side-badge ${raSideBadgeClass(ec.side)}">${raEsc(ec.side)}</span>
              <span class="qsb-ra-block-name" title="${raEsc(ec.blockName)}">${raEsc(ec.blockName)}</span>
              <span class="qsb-ra-err-preview" title="${raEsc(ec.errMessage)}">${raEsc(ec.errMessage)}</span>
            </div>
            <div class="qsb-ra-cluster-sum-stats">
              <span class="qsb-ra-stat-chip">${ec.affectedPlans.length} 计划</span>
              <span class="qsb-ra-stat-chip">${ec.affectedShops.length} 店铺</span>
              <span class="qsb-ra-stat-chip qsb-ra-stat-chip--hot">${ec.count} 次</span>
            </div>
          </summary>
          <div class="qsb-ra-cluster-body">
            <div class="qsb-ra-msg-box"><strong>报错摘要：</strong>${raEsc(ec.errMessage)}</div>
            <div class="qsb-ra-cluster-cols">
              <div>
                <div class="qsb-ra-col-label">受影响计划（${ec.affectedPlans.length} 个 · 点击复制）</div>
                <div class="qsb-ra-tags">${planTags}</div>
              </div>
              <div>
                <div class="qsb-ra-log-head">
                  <span class="qsb-ra-col-label" style="margin:0;">受影响店铺（${ec.affectedShops.length} 家 · 点击单项复制）</span>
                  ${ec.affectedShops.length ? `<button type="button" class="qsb-ra-btn" style="height:24px;padding:0 8px;font-size:11.5px;" data-copy-cluster-shops="${idx}" title="批量复制本聚类的全部店铺名（一行一个）">复制全部店铺</button>` : ''}
                </div>
                <div class="qsb-ra-tags">${shopTags}</div>
              </div>
            </div>
            ${dbHtml}
            ${ec.sampleDesc ? `
              <div>
                <div class="qsb-ra-log-head">
                  <span class="qsb-ra-col-label" style="margin:0;">典型异常日志</span>
                  <button type="button" class="qsb-ra-btn" data-copy-cluster="${idx}">复制异常摘要</button>
                </div>
                <pre class="qsb-ra-log-pre">${raEsc(ec.sampleDesc)}</pre>
              </div>
            ` : `
              <div style="display:flex;justify-content:flex-end;">
                <button type="button" class="qsb-ra-btn" data-copy-cluster="${idx}">复制异常摘要</button>
              </div>
            `}
          </div>
        </details>
      `;
    }).join('');

    // 同步展开全部按钮状态
    const syncToggleBtn = () => {
      if (!toggleAllBtn) return;
      const detailsList = Array.from(listEl.querySelectorAll('details.qsb-ra-cluster'));
      const allOpen = detailsList.length > 0 && detailsList.every(d => d.open);
      toggleAllBtn.setAttribute('aria-expanded', String(allOpen));
      toggleAllBtn.textContent = allOpen ? '收起全部' : '展开全部';
    };
    syncToggleBtn();
    listEl.querySelectorAll('details.qsb-ra-cluster').forEach(d => {
      d.addEventListener('toggle', syncToggleBtn);
    });

    // 复制计划名/店铺名/异常摘要
    listEl.querySelectorAll('[data-copy]').forEach(btn => {
      btn.addEventListener('click', async e => {
        e.stopPropagation();
        const txt = btn.getAttribute('data-copy') || '';
        const ok = await raCopyText(txt);
        if (!ok) return;
        const orig = btn.textContent;
        btn.textContent = '已复制 ✓';
        setTimeout(() => { if (btn.isConnected) btn.textContent = orig; }, 1200);
      });
    });
    listEl.querySelectorAll('[data-copy-cluster-shops]').forEach(btn => {
      btn.addEventListener('click', async e => {
        e.stopPropagation();
        const ec = filtered[Number(btn.getAttribute('data-copy-cluster-shops'))];
        const shops = Array.isArray(ec?.affectedShops) ? ec.affectedShops : [];
        if (!shops.length) return;
        const ok = await raCopyText(shops.join('\n'));
        btn.textContent = ok ? `已复制 ${shops.length} 家 ✓` : '复制失败';
        setTimeout(() => { if (btn.isConnected) btn.textContent = '复制全部店铺'; }, 1600);
      });
    });
    listEl.querySelectorAll('[data-copy-cluster]').forEach(btn => {
      btn.addEventListener('click', async e => {
        e.stopPropagation();
        const ec = filtered[Number(btn.getAttribute('data-copy-cluster'))];
        if (!ec) return;
        const summaryText = [
          `【日期】${a.date}`,
          `【错误码】${ec.errCode} (${ec.side})`,
          `【流程块】${ec.blockName}`,
          `【报错摘要】${ec.errMessage}`,
          `【影响范围】${ec.affectedPlans.length} 个计划 / ${ec.affectedShops.length} 家店铺 / ${ec.count} 次`,
          `【关联计划】${ec.affectedPlans.join('、') || '-'}`,
          `【关联店铺】${ec.affectedShops.join('、') || '-'}`,
          ec.sampleDesc ? `【典型日志】\n${ec.sampleDesc}` : '',
        ].filter(Boolean).join('\n');
        const ok = await raCopyText(summaryText);
        btn.textContent = ok ? '已复制 ✓' : '复制失败';
        setTimeout(() => { if (btn.isConnected) btn.textContent = '复制异常摘要'; }, 1600);
      });
    });
  }

  function openRunAnalysisView(viewKey = 'overview') {
    if (!isModuleEnabled('runAnalysis')) return false;
    const nextView = viewKey === 'clusters' ? 'clusters' : 'overview';
    ensureRunAnalysisStyle();
    const host = raFindHostContainer();
    if (!host) return false;

    const prevView = raState.activeView;
    raState.activeView = nextView;
    raState.openedHref = (location.pathname || '') + (location.search || '');
    if (!raState.selectedDate) raState.selectedDate = raTodayBeijingStr();

    host.classList.add('qsb-ra-host-active');
    host.scrollTop = 0;
    let root = document.getElementById(RA_ROOT_ID);
    if (!root) {
      root = document.createElement('div');
      root.id = RA_ROOT_ID;
      root.setAttribute('data-qsbt-ignore', '1');
      host.appendChild(root);
      raBuildShell(root);
    }

    raSyncMenuHighlight();
    if (prevView && prevView !== nextView) {
      // 在「运行情况」和「异常聚类」之间切换：直接复用内存中的分析结果，零网络请求
      raRenderDynamicSections();
      if (!raState.snapshot && !raState.loading && !raState.bgUpdating) {
        raLoadDate(raState.selectedDate, { forceMode: 'auto' });
      }
      return true;
    }

    if (raState.snapshot && raState.snapshot.date === raState.selectedDate) {
      raRenderDynamicSections();
      if (raState.selectedDate === raTodayBeijingStr() && !raState.loading && !raState.bgUpdating) {
        raLoadDate(raState.selectedDate, { forceMode: 'auto' });
      }
    } else {
      raRenderDynamicSections();
      raLoadDate(raState.selectedDate, { forceMode: 'auto' });
    }
    return true;
  }

  function syncRunAnalysisModuleState() {
    if (!isModuleEnabled('runAnalysis')) {
      closeRunAnalysisView();
      raRemoveSidebarMenuItems();
      return;
    }
    ensureRunAnalysis();
  }

  function raScheduleSidebarSync() {
    if (raState.menuSyncTimer) return;
    raState.menuSyncTimer = setTimeout(() => {
      raState.menuSyncTimer = 0;
      raSyncSidebarMenuItems();
    }, 120);
  }

  // 观察侧栏容器（而非 document.body）：既能捕获计划中心展开/侧栏重渲染，也不会抢走页面级 observer 的位置
  function raGetSidebarWatchTarget() {
    const root = raGetSidebarRoot();
    if (!root) return null;
    return root.parentElement || root;
  }

  function attachRunAnalysisMenuObserver() {
    if (!document.body) return false;
    const target = raGetSidebarWatchTarget();
    if (!target) return false;
    if (raState.menuObserver && raState.menuObserverTarget === target) return true;
    if (raState.menuObserver) {
      try { raState.menuObserver.disconnect(); } catch (_) { }
      raState.menuObserver = null;
    }
    raState.menuObserverTarget = target;
    raState.menuObserver = new MutationObserver(() => {
      if (raState.menuMutating || !isModuleEnabled('runAnalysis')) return;
      raScheduleSidebarSync();
    });
    raState.menuObserver.observe(target, { childList: true, subtree: true });
    return true;
  }

  function ensureRunAnalysis() {
    if (!document.body || isOpsHost()) return;
    if (!isModuleEnabled('runAnalysis')) return;
    ensureRunAnalysisStyle();
    if (!raState.navClickBound) {
      raState.navClickBound = true;
      document.addEventListener('click', raOnGlobalNavClick, true);
    }
    attachRunAnalysisMenuObserver();
    if (raSyncSidebarMenuItems()) {
      raClearMenuRetry();
      return;
    }
    // 计划中心可能尚未渲染；antd 折叠分组不渲染子菜单，展开后由 MutationObserver / 轮询补挂
    raScheduleMenuRetry();
  }

  function cleanupRunAnalysis() {
    closeRunAnalysisView();
    raRemoveSidebarMenuItems();
    if (raState.menuObserver) {
      try { raState.menuObserver.disconnect(); } catch (_) { }
      raState.menuObserver = null;
    }
    raClearMenuRetry();
    if (raState.menuSyncTimer) {
      clearTimeout(raState.menuSyncTimer);
      raState.menuSyncTimer = 0;
    }
    raState.sidebarRoot = null;
    raState.menuObserverTarget = null;
    if (raState.navClickBound) {
      raState.navClickBound = false;
      try { document.removeEventListener('click', raOnGlobalNavClick, true); } catch (_) { }
    }
    const style = document.getElementById(RA_STYLE_ID);
    if (style) style.remove();
  }

  /* 调试句柄：chrome-devtools 热注入与回归测试使用（与 __QSBT_TICKET__ 同惯例） */
  pageWin.__QSB_RUN_ANALYSIS__ = {
    open: openRunAnalysisView,
    close: closeRunAnalysisView,
    loadDate: raLoadDate,
    analyzeSnapshot: raAnalyzeSnapshot,
    computeHourlyRobots: raComputeHourlyRobotConcurrency,
    mergeIntervals: raMergeIntervals,
    pickPlanLatestWork: raPickPlanLatestWork,
    buildL1Fingerprint: raBuildL1Fingerprint,
    isPlanTerminal: raIsPlanTerminal,
    classifyErrorSide: raClassifyErrorSide,
    parseFailedBlocksFromL4: raParseFailedBlocksFromL4,
    mountMenu: raMountSidebarMenuItems,
    syncMenu: raSyncSidebarMenuItems,
    findPlanCenterMenuUl: raFindPlanCenterMenuUl,
    cache: raCache,
    getState: () => ({
      activeView: raState.activeView,
      selectedDate: raState.selectedDate,
      negativeWords: raState.negativeWords,
      sourceLabel: raState.sourceLabel,
      loading: raState.loading,
      bgUpdating: raState.bgUpdating,
      sideFilter: raState.sideFilter,
      menuCount: document.querySelectorAll('.qsb-ra-menu-item').length,
      mounted: Boolean(document.getElementById(RA_ROOT_ID)),
      analysis: raState.analysis,
    }),
  };
  pageWin.__QSB_TICKET_INBOX__ = {
    open: openTicketInboxPanel,
    close: closeTicketInboxPanel,
    sync: syncTicketInboxStatuses,
    silentSync: silentSyncTicketInboxStatuses,
    maybeSilentSync: maybeSilentSyncTicketInbox,
    getState: () => ({ ...ticketInboxState, open: Boolean(ticketInboxPanel), mounted: Boolean(document.getElementById(TICKET_INBOX_BTN_ID)) }),
    merge: mergeTicketStatuses,
    record: recordTicketHistory,
    markRead: markTicketVerifyingRead,
    markAllRead: markAllTicketVerifyingRead
  };
  pageWin.__QSB_FEEDBACK__ = {
    buildUrl: buildFeedbackFormUrl,
    open: openFeedbackForm,
    getModule: detectFeedbackModule,
  };
  pageWin.__QSB_CHANGELOG__ = {
    open: openChangelogDialog,
    close: closeChangelogDialog,
    markSeen: markChangelogSeen,
    resetSeen: () => { gmDel(CHANGELOG_SEEN_KEY); updateChangelogDot(); },
    shouldAutoShow: shouldAutoShowChangelog,
    checkUpdate: checkRemoteScriptUpdate,
    getRemoteUpdate: getRemoteUpdateInfo,
    dismissUpdate: dismissRemoteUpdateToast,
    getReleases: () => CHANGELOG_RELEASES.map(r => ({ ...r, items: r.items.map(i => ({ ...i })) })),
    openDocs: openDocsPage,
    docsUrl: DOCS_SITE_URL,
    getState: () => ({
      version: VERSION,
      seenVersion: getChangelogSeenVersion(),
      unread: hasUnreadRelease(),
      remoteUpdate: getRemoteUpdateInfo(),
      open: Boolean(changelogDialog),
      updateToastOpen: Boolean(updateToastEl),
      activeVersion: changelogActiveVersion,
      mounted: Boolean(document.getElementById(CHANGELOG_BTN_ID)),
    }),
  };

  pageWin.__QSB_SETTINGS__ = {
    get: () => cloneSettings(getSettings()),
    update: updateSettings,
    reset: resetSettings,
    defaults: createDefaultSettings,
    isModuleEnabled,
    isHeaderBtnEnabled,
    getPref: getSettingPref,
    open: openSettingsDialog,
    close: closeSettingsDialog,
    getState: () => ({
      open: Boolean(settingsDialog),
      activeTab: settingsActiveTab,
      mounted: Boolean(document.getElementById(SETTINGS_BTN_ID)),
      activePage: activePage?.def?.name || null,
      settings: cloneSettings(getSettings()),
    }),
  };

  if (typeof pageWin.__qsbCleanup === 'function') {
    try { pageWin.__qsbCleanup(); } catch (_) { }
  }
  pageWin.__qsbCleanup = () => {
    try { leavePage(); } catch (_) { }
    try { cleanupRunAnalysis(); } catch (_) { }
    try { cleanupTicketInbox(); } catch (_) { }
    try { cleanupChangelog(); } catch (_) { }
    try { cleanupSettings(); } catch (_) { }
  };

  if (isOpsHost()) {
    if (document.readyState === 'complete' || document.readyState === 'interactive') {
      setTimeout(startOpsHost, 100);
    } else {
      window.addEventListener('DOMContentLoaded', () => setTimeout(startOpsHost, 100));
    }
    return;
  }

  // 先装拦截器：SPA 进入目标页时首个列表请求可能早于路由回调
  ensureInterceptor();
  // 侧栏「运行情况」与「异常聚类」菜单项：全局常驻注入，随 SPA 侧栏重渲染自动补挂
  ensureRunAnalysis();
  // 信封（工单历史）、反馈与更新说明：全局常驻按钮，自带幂等挂载与 SPA 重渲染补挂
  ensureTicketInbox();
  // 升版首次进入取数宝后台自动展示一次更新说明弹窗
  scheduleChangelogAutoOpen();
  // 每次脚本加载时静默检查远端新版本，若有更新则在门户内提醒一键升级
  scheduleRemoteUpdateCheck();

  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    setTimeout(start, 500);
  } else {
    window.addEventListener('DOMContentLoaded', () => setTimeout(start, 500));
  }

})();
