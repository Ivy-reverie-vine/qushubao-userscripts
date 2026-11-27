// ==UserScript==
// @name         取数宝后台助手
// @namespace    https://dep.ai-indeed.com/qushubao-userscripts
// @version      1.6.2
// @description  任务运行记录店铺筛选、异常外显与「机器人」自定义列 + 计划管理下载「在用连接器导出」（含累计运行次数）与自定义字段 + 数据中心表字段导出 Excel（单表 / 连接器多 Sheet）与启用表名复制 + 店铺账号管理按店铺ID/企业ID搜索与列外显
// @author       青藤
// @icon         http://dep-cloud-fe-ops.ii-ai.tech/favicon.png
// @match        https://dep.ai-indeed.com/*
// @updateURL    https://ivy-reverie-vine.github.io/qushubao-userscripts/qushubao-userscripts.user.js
// @downloadURL  https://ivy-reverie-vine.github.io/qushubao-userscripts/qushubao-userscripts.user.js
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // ═══════════════════════════════════════════════════════════════
  // 常量与配置
  // ═══════════════════════════════════════════════════════════════
  const LOG_TAG = '[qushubao-userscripts.user.js]';  // 控制台统一前缀，与脚本文件名一致
  const VERSION = 'v1.6.2';            // 与头部 @version 保持一致，发版时同步修改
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
    }).then(r => r.json());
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
    const origXHROpen = XMLHttpRequest.prototype.open;
    const origXHRSetHeader = XMLHttpRequest.prototype.setRequestHeader;
    const origXHRSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url, ...args) {
      this._qsbUrl = url;
      return origXHROpen.call(this, method, url, ...args);
    };

    XMLHttpRequest.prototype.setRequestHeader = function (header, value) {
      const hLower = header.toLowerCase();
      if ((hLower === 'auth_token' || hLower === 'authorization') && value) {
        interceptedAuthToken = String(value).replace(/^Bearer\s+/i, '').trim();
      }
      return origXHRSetHeader.call(this, header, value);
    };

    XMLHttpRequest.prototype.send = function (body) {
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
    const origFetch = window.fetch;
    window.fetch = function (input, init) {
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

    // 等 DOM 更新后重新绑定（先同步机器人列，再刷新店铺与状态列索引）
    clearTimeout(postListBindTimer);
    postListBindTimer = setTimeout(() => {
      postListBindTimer = null;
      if (!isTaskExecuteActive()) return;
      if (botColConfig.visible) ensureBotMapLoaded();
      syncBotColumn();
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
        n.classList?.contains('qsb-status-bar') ||
        n.classList?.contains('qsb-tooltip') ||
        n.classList?.contains('qsb-highlight')
      );
      const isOwnChange = mutations.every(m => {
        const t = m.target;
        if (t.closest?.('.qsb-tooltip, .qsb-status-bar, .qsb-filter-bar, .qsb-filter-form-item, [data-qsb-bot-col]')) return true;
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
    return PAGES.find(p => p.route.test(location.pathname)) || null;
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
    const def = matchPage();
    const activeDef = activePage ? activePage.def : null;
    if (def !== activeDef) leavePage();
    if (def) enterPage(def);
  }

  function watchRoute() {
    // 站内跳转（vue-router / react-router）最终都走 pushState / replaceState
    ['pushState', 'replaceState'].forEach(name => {
      const orig = history[name];
      history[name] = function (...args) {
        const ret = orig.apply(this, args);
        try { onRouteMaybeChanged(); } catch (_) { }
        return ret;
      };
    });
    window.addEventListener('popstate', onRouteMaybeChanged);
    window.addEventListener('hashchange', onRouteMaybeChanged);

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
  // 注册：任务运行记录页（筛选 + 报错外显 + 机器人列）
  // ═══════════════════════════════════════════════════════════════
  onResponse('/job/record/new', {
    onRequest: tryExtractDateFromBody,      // 从请求体取 dateTime
    onResponse: onListResponseReceived      // 从响应体取记录，排队预加载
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
            attachTooltipListeners();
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

  const storeAccountById = new Map();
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
      const ip = sp.get('industryProducts');
      query.accountType = ip ? Number(ip) : 1;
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
    if (e.target?.closest?.('.ant-select-dropdown .ant-select-item-option')) {
      setTimeout(() => {
        if (isAccountStoreActive()) syncStoreSelectModeChange();
      }, 0);
      return;
    }
    const btn = e.target?.closest?.('button');
    if (!btn) return;
    if (btn.textContent.trim().replace(/\s+/g, '') !== '重置') return;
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
    if (isAccountStoreActive()) syncSplitTableColWidths(getMainTable());
  }

  function ensureStoreObserver() {
    if (storeObserver) return;
    const isRelevantMutation = m => {
      const t = m.target;
      if (t?.closest?.('.qsb-store-count-badge, [data-qsb-store-col]')) return false;
      if (t?.classList?.contains('qsb-highlight') || t?.classList?.contains('qsb-store-count-badge')) return false;
      if (t?.closest?.('.ant-table')) return true;
      for (const n of m.addedNodes || []) {
        if (n.nodeType !== 1 || isStoreColNode(n) || n.classList?.contains('qsb-highlight')) continue;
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
    return isAccountStoreActive() || ACCOUNT_STORE_ROUTE.test(location.pathname);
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

      if (Array.isArray(capturedStoreOptionsArray)) {
        for (let i = capturedStoreOptionsArray.length - 1; i >= 0; i--) {
          if (capturedStoreOptionsArray[i]?.__qsb) capturedStoreOptionsArray.splice(i, 1);
        }
        const ctrl = findStoreTableStateControl({ allowEmptyRecords: true });
        if (ctrl && ctrl.tableData && typeof ctrl.tableData === 'object') {
          ctrl.dispatch(Array.isArray(ctrl.tableData) ? [...ctrl.tableData] : { ...ctrl.tableData });
        }
      }
      capturedStoreOptionsArray = null;

      document.querySelectorAll('option[data-qsb-store-opt]').forEach(el => el.remove());
      document.querySelectorAll('.qsb-store-count-badge').forEach(el => el.remove());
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
  const TM_EXE_PAGE_SIZE = 1000;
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
      if (!scope.includeDisabled && !scope.selectedOnly) body.planStatus = true;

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

  if (typeof window.__qsbCleanup === 'function') {
    try { window.__qsbCleanup(); } catch (_) { }
  }
  window.__qsbCleanup = () => {
    try { leavePage(); } catch (_) { }
  };

  // 先装拦截器：SPA 进入目标页时首个列表请求可能早于路由回调
  ensureInterceptor();

  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    setTimeout(start, 500);
  } else {
    window.addEventListener('DOMContentLoaded', () => setTimeout(start, 500));
  }

})();
