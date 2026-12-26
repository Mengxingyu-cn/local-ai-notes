'use strict';

// 单轮复盘总内容上限（字符），需与后端 review.js 的 GROUP_MAX 保持一致：
// 不超过即全文完整读取；超过则阻止开始并提示少选/拆分（F04 定稿 2026-10-24）
const REVIEW_BUDGET = 40000;
const RV_KEY = 'ai-notes-review-active'; // F03：进行中复盘的本地标记（sessionId）

/* ============================================================
   栖屿笔记 — 前端逻辑（零依赖，原生 JS）
   API 契约见任务说明：相对路径 fetch('/api/...')
   ============================================================ */

/* ================= 工具函数 ================= */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** 统一请求封装：自动 JSON 序列化 / 解析，非 2xx 抛错 */
async function api(path, opts = {}) {
  let res;
  try {
    res = await fetch(path, {
      headers: { 'Content-Type': 'application/json' },
      ...opts,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  } catch (e) {
    throw new Error('网络错误，无法连接服务器');
  }
  let data = null;
  try { data = await res.json(); } catch (e) { /* 空响应体 */ }
  if (!res.ok) {
    const msg = (data && (data.error || data.message)) || `请求失败（HTTP ${res.status}）`;
    const err = new Error(msg);
    err.status = res.status; // F02：结构化状态（409 冲突判定）
    err.data = data;         // F02：保留响应体（如 409 的 serverNote）
    throw err;
  }
  return data;
}

/** 轻量 Toast：info / success / error */
function toast(msg, type = 'info', ms = 2800) {
  const el = document.createElement('div');
  el.className = 'toast toast-' + type;
  el.textContent = msg;
  $('#toastContainer').appendChild(el);
  setTimeout(() => {
    el.classList.add('toast-out');
    setTimeout(() => el.remove(), 320);
  }, ms);
}

/** Promise 化确认框。
 * 无 opts：返回 boolean（原行为）。
 * opts.input：显示单个输入框，返回 {ok, value}。
 * opts.checkboxes：[{id, label, checked, len}] 多选列表，返回 {ok, checked: [选中的 id]}。
 * opts.budget：多选时的内容预算统计（超出警告）。 */
// 图中验证反馈2（2026-12-07）：全局 Esc 处理需要触达当前弹窗的「关闭保留」语义——
// confirmDialog 打开时在此登记 dismiss 回调（等同点空白遮罩），关闭/清理时置空；
// 全局 Esc 优先走它；未登记时回退为点击取消按钮（旧语义，行为不变）。
let activeConfirmDismiss = null;
function confirmDialog(text, okLabel = '确定', opts = {}) {
  return new Promise((resolve) => {
    const dlg = $('#confirmDialog');
    // 功能报告 3-#4：opts.html 时允许富文本确认内容（仅用于本前端自构造的受控 HTML）
    if (opts.html) $('#confirmText').innerHTML = text; else $('#confirmText').textContent = text;
    $('#confirmOkBtn').textContent = okLabel;
    // 图中必修1（2026-12-07）：支持自定义取消按钮文案与「关闭保留」第三态——
    // dismissValue 未传时行为完全不变（点空白/ESC = 取消 = false）；传入后点空白/ESC 返回该值，
    // 与取消按钮（cancelLabel，如「丢弃」）区分开：只有明确点击丢弃才走「丢弃」分支
    $('#confirmCancelBtn').textContent = opts.cancelLabel || '取消';
    const dismissValue = opts.dismissValue !== undefined ? opts.dismissValue : false;
    const inputEl = $('#confirmInput');
    const checksEl = $('#confirmChecks');
    const hasInput = !!opts.input;
    const hasChecks = Array.isArray(opts.checkboxes) && opts.checkboxes.length;
    if (hasInput) {
      inputEl.classList.remove('hidden');
      inputEl.type = opts.type || 'number';
      inputEl.value = opts.value != null ? opts.value : '';
      inputEl.placeholder = opts.placeholder || '';
      inputEl.min = opts.min != null ? opts.min : '';
      inputEl.max = opts.max != null ? opts.max : '';
      inputEl.focus();
      inputEl.select();
    } else {
      inputEl.classList.add('hidden');
    }
    if (hasChecks) {
      checksEl.classList.remove('hidden');
      checksEl.innerHTML = (opts.budget ? '<div class="confirm-stats" id="confirmStats"></div>' : '') +
        opts.checkboxes.map((c, i) =>
          '<label class="confirm-check"><input type="checkbox" data-i="' + i + '"' + (c.checked ? ' checked' : '') + '> ' +
          esc(c.label) + '</label>'
        ).join('');
      // 勾选变化时动态统计所选内容量，超出预算时明确告知原因与结果（用 onchange 属性避免监听累积）
      if (opts.budget) {
        checksEl.onchange = () => {
          const statsEl = $('#confirmStats', checksEl);
          if (!statsEl) return;
          const checked = opts.checkboxes.filter((c, i) => checksEl.querySelector('[data-i="' + i + '"]').checked);
          const totalLen = checked.reduce((s, c) => s + (c.len || 0), 0);
          const over = totalLen > opts.budget;
          statsEl.className = 'confirm-stats' + (over ? ' warn' : '');
          statsEl.textContent = '已选 ' + checked.length + ' 篇 · 内容 ' + totalLen + ' 字符 / 预算 ' + opts.budget + ' 字符' +
            (over ? '（超出 ' + (totalLen - opts.budget) + ' 字符：超出的笔记不会被 AI 读取，建议分批复盘或减少选择）' : '');
        };
        checksEl.onchange();
      } else {
        checksEl.onchange = null;
      }
    } else {
      checksEl.classList.add('hidden');
      checksEl.innerHTML = '';
      checksEl.onchange = null;
    }
    dlg.classList.remove('hidden');
    const collectChecked = () => opts.checkboxes
      .filter((c, i) => checksEl.querySelector('[data-i="' + i + '"]').checked)
      .map((c) => c.id);
    const done = (v) => { dlg.classList.add('hidden'); inputEl.classList.add('hidden'); checksEl.classList.add('hidden'); cleanup(); resolve(v); };
    activeConfirmDismiss = () => done(hasInput || hasChecks ? { ok: false } : dismissValue);
    function cleanup() {
      $('#confirmOkBtn').onclick = null;
      $('#confirmCancelBtn').onclick = null;
      dlg.onclick = null;
      inputEl.onkeydown = null;
      activeConfirmDismiss = null;
    }
    $('#confirmOkBtn').onclick = () => done(hasInput ? { ok: true, value: inputEl.value } : hasChecks ? { ok: true, checked: collectChecked() } : true);
    $('#confirmCancelBtn').onclick = () => done(hasInput || hasChecks ? { ok: false } : false);
    dlg.onclick = (e) => { if (e.target === dlg) done(hasInput || hasChecks ? { ok: false } : dismissValue); };
    inputEl.onkeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); done(hasInput ? { ok: true, value: inputEl.value } : hasChecks ? { ok: true, checked: collectChecked() } : true); }
      if (e.key === 'Escape') { e.preventDefault(); done(hasInput || hasChecks ? { ok: false } : dismissValue); }
    };
  });
}

/** 标签输入 → 数组（兼容中英文逗号） */
function parseTags(str) {
  return String(str || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean);
}

const pad2 = (n) => String(n).padStart(2, '0');
const hm = (t) => { const d = new Date(t); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); };

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / 昨天 / 日期 */
function relTime(iso) {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  if (isNaN(t)) return '';
  const diff = Date.now() - t;
  const min = 60000, hour = 3600000, day = 86400000;
  if (diff < min) return '刚刚';
  if (diff < hour) return Math.floor(diff / min) + ' 分钟前';
  if (diff < day) return Math.floor(diff / hour) + ' 小时前';
  if (diff < 2 * day) return '昨天';
  const d = new Date(t);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

function noteTime(n) {
  const d = new Date(n.updatedAt);
  return isNaN(d.getTime()) ? 0 : d.getTime();
}

/* ================= 极简 Markdown 渲染（零依赖） =================
   支持：标题、粗体、斜体、行内代码、代码块、无序/有序列表、引用、链接
   先整体 HTML 转义，再还原受保护的代码块/行内代码，杜绝 XSS。 */

function inlineMd(s) {
  const spans = [];
  s = s.replace(/`([^`]+)`/g, (m, c) => {
    spans.push(c);
    return '\u0000CS' + (spans.length - 1) + '\u0000';
  });
  s = s
    .replace(/!\[([^\]]*)\]\((https:[^)\s]+)\)/g, '<img src="$2" alt="$1" loading="lazy">')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>');
  return s.replace(/\u0000CS(\d+)\u0000/g, (m, i) => '<code>' + spans[+i] + '</code>');
}

function renderMarkdown(src, opts) {
  if (!src || !src.trim()) return '<p class="empty-preview">（无内容）</p>';
  const blankLines = !!(opts && opts.blankLines); // 覆盖编辑态：空行输出占位 div，保证与 textarea 行对齐

  // 先按原始文本识别块级结构（避免 HTML 转义破坏 >、# 等标记），
  // 再对每个片段 esc() + inlineMd()，保证输出安全且内联语法可用。
  // 同时按“源行”累计每个块在原文中的字符偏移（data-off），供点击定位到原文光标。
  const lines = src.split('\n');
  let html = '';
  let list = null;      // 'ul' | 'ol' | null（当前列表容器）
  let para = [];        // 段落缓冲
  let paraOffset = 0;   // 段落首行的源偏移
  let lineStart = 0;    // 当前行的源偏移（逐行累计）
  let i = 0;

  const closeList = () => { if (list) { html += '</' + list + '>'; list = null; } };
  const flushPara = () => {
    if (para.length) {
      html += '<p data-off="' + paraOffset + '">' + inlineMd(para.map(esc).join('<br>')) + '</p>';
      para = [];
    }
  };

  while (i < lines.length) {
    const raw = lines[i];
    const curOffset = lineStart;
    lineStart += raw.length + 1; // 本行处理完后累计下一行偏移（\n 占 1）

    // 围栏式代码块（跨行累积；contenteditable 模式下无需围栏行占位，pre 本身对应整块）
    // 语言标识保留进 data-lang（反序列化还原，避免围栏相邻删除丢数据）
    if (/^\s*```/.test(raw)) {
      flushPara(); closeList();
      const langMatch = raw.match(/^\s*```([^\s`]*)/);
      const lang = langMatch ? langMatch[1] : '';
      const buf = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        buf.push(lines[i]);
        lineStart += lines[i].length + 1;
        i++;
      }
      if (i < lines.length) { lineStart += lines[i].length + 1; i++; } // 跳过闭合围栏
      html += '<pre data-off="' + curOffset + '"' + (lang ? ' data-lang="' + esc(lang) + '"' : '') + '><code>' + esc(buf.join('\n')) + '</code></pre>';
      continue;
    }

    const h = raw.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      flushPara(); closeList();
      const lvl = h[1].length;
      html += '<h' + lvl + ' data-off="' + curOffset + '">' + inlineMd(esc(h[2])) + '</h' + lvl + '>';
      i++; continue;
    }

    // 分割线：--- / *** / ___（三个相同标记符，可选空格分隔）
    if (/^\s*([-*_])\s*\1\s*\1\s*$/.test(raw)) {
      flushPara(); closeList();
      html += '<hr data-off="' + curOffset + '">';
      i++; continue;
    }

    // Markdown 表格：连续以 | 开头结尾的行，且第 2 行为分隔行（---）；编辑态整块显示源码
    const isSepRow = (s) => /^\s*\|?(\s*:?-{3,}:?\s*\|)+(\s*:?-{3,}:?\s*)?\s*$/.test(s);
    if (/^\s*\|.*\|\s*$/.test(raw) && i + 1 < lines.length && isSepRow(lines[i + 1])) {
      flushPara(); closeList();
      const parseRow = (s) => s.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      const headCells = parseRow(raw);
      const bodyRows = [];
      let j = i + 1;
      lineStart += lines[j].length + 1; // 跳过分隔行
      j++;
      while (j < lines.length && /^\s*\|.*\|\s*$/.test(lines[j])) {
        bodyRows.push(parseRow(lines[j]));
        lineStart += lines[j].length + 1;
        j++;
      }
      const colCount = headCells.length;
      const padRow = (cells) => {
        const c = cells.slice(0, colCount);
        while (c.length < colCount) c.push('');
        return c;
      };
      html += '<table data-off="' + curOffset + '"><thead><tr>' +
        padRow(headCells).map((c) => '<th>' + inlineMd(esc(c)) + '</th>').join('') + '</tr></thead><tbody>' +
        bodyRows.map((r) => '<tr>' + padRow(r).map((c) => '<td>' + inlineMd(esc(c)) + '</td>').join('') + '</tr>').join('') +
        '</tbody></table>';
      i = j; continue;
    }

    const ul = raw.match(/^\s*[-*+]\s+(.*)$/);
    if (ul) {
      flushPara();
      if (list !== 'ul') { closeList(); html += '<ul>'; list = 'ul'; }
      html += '<li data-off="' + curOffset + '">' + inlineMd(esc(ul[1])) + '</li>';
      i++; continue;
    }

    const ol = raw.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ol) {
      flushPara();
      if (list !== 'ol') { closeList(); html += '<ol>'; list = 'ol'; }
      html += '<li data-off="' + curOffset + '">' + inlineMd(esc(ol[1])) + '</li>';
      i++; continue;
    }

    const bq = raw.match(/^>\s?(.*)$/);
    if (bq) {
      flushPara(); closeList();
      html += '<blockquote data-off="' + curOffset + '">' + inlineMd(esc(bq[1])) + '</blockquote>';
      i++; continue;
    }

    if (!raw.trim()) { flushPara(); closeList(); if (blankLines) html += '<div class="md-blank"></div>'; i++; continue; }

    if (!para.length) paraOffset = curOffset; // 记录段落首行源偏移
    para.push(raw);
    i++;
  }
  flushPara();
  closeList();
  return html;
}

/* ================= 全局状态 ================= */

const state = {
  notes: [],
  currentId: null,
  query: '',
  activeTag: '全部',
  loaded: false,

  // 编辑器保存状态
  dirty: false,        // 有未保存修改
  saving: false,       // PUT 请求进行中
  saveTimer: null,     // 防抖定时器
  lastSavedAt: null,
  editSeq: 0,          // 编辑序号：每次输入自增；保存成功且期间无新输入才清 dirty（F01）
  saveChain: Promise.resolve(), // 保存串行链（F01：防并行 PUT 乱序覆盖）
  lastSaveResult: null,          // 链上最后一次保存的结果（同步自 server 版报告-2 F2/报告-4 N7：flushSave 据此感知
                                 // 在途保存的冲突/失败，绑定 noteId——另一篇笔记的结果不得作用于当前笔记）
  editorBase: null,              // 编辑器正文对应的版本 { noteId, updatedAt }（同步自 server 版报告-4 N3/N8：
                                 // 与列表数据分离，保存的乐观锁基线取自此，保证「显示的正文 = 提交的版本」）
  trashIdsSet: null,             // 回收站笔记 id 集合（同步自 server 版报告-5/6 N10/N13：区分「移入回收站可恢复」
                                 // 与「已彻底删除」——彻底删除的笔记草稿会被清扫回收，不得提示「可恢复」）

  // 复盘会话
  review: null,        // { sessionId, question, qIndex, correctCount, answered, done, nextQuestion, verdict }
  report: null,

  // 设置
  settings: null,
  providers: [],
  clearKey: false,     // 用户点击了"清除"API Key
  lastProvider: '',    // 设置页上一次选中的 provider（custom 表单缓存用）
  formCache: { baseURL: '', model: '' },

  // 复盘历史记录（设置 → 复盘历史记录 Tab）
  history: null,       // 历史列表 [{id, noteTitle, total, correct, partial, wrong, accuracy, finishedAt, ...}]
  historyDetail: null, // 当前查看的详情记录
  historyLoaded: false,// 历史是否已加载（懒加载标记）

  // 回收站（设置 → 回收站 Tab）
  trash: null,         // 回收站列表 [{id, title, deletedAt, summary, ...}]

  // 编辑器视图状态
  previewScroll: 0,    // 渲染层滚动位置记忆（保留字段，兼容旧引用）
  toc: [],             // 当前笔记目录（{level,text,off}[]）
  tocSig: '',          // 目录签名（守卫：标题结构未变不重建）
  sortMode: localStorage.getItem('noteapp.sortMode') || 'time', // time | az | custom
  summaryPendingId: null, // 从确认到请求完成共用一个锁，避免两个总结入口并发提交
  summaryGenerating: false,
};

let lastEditEnd = 0;   // 覆盖编辑记忆的选区终点（配合 lastEditOffset）

/* ================= 自定义撤销栈 =================
 * 编辑模式每次输入都会重建 innerHTML + 程序化改写 textarea.value，
 * 浏览器原生 undo 栈会被反复清空，故实现轻量自定义撤销/重做。 */
let undoStack = [];
let redoStack = [];
const UNDO_LIMIT = 200;
let lastSrcSnapshot = null; // 审查 F2：源码模式普通输入的撤销快照基线（最近一次已知内容）

/** 记录一次可撤销的状态（修改前调用）；merge=true 时合并进最近一次输入（连续打字作为一个撤销单元） */
function recordUndo(v, p, merge) {
  const now = Date.now();
  const top = undoStack[undoStack.length - 1];
  if (top && top.v === v) return;
  if (merge && top && now - top.t < 800) {
    top.t = now; // 仅刷新时间戳，保持最早的“输入前值”
    redoStack = [];
    return;
  }
  undoStack.push({ v, p: Math.max(0, p || 0), t: now });
  if (undoStack.length > UNDO_LIMIT) undoStack.shift();
  redoStack = [];
}

/** 统一写 textarea：赋值 + 光标 + 触发 input（渲染重建 + 自动保存） */
function setTaValue(ta, v, p, programmatic) {
  ta.value = v;
  const pos = Math.max(0, Math.min(p != null ? p : v.length, v.length));
  ta.selectionStart = pos;
  ta.selectionEnd = pos;
  lastEditOffset = pos;
  lastEditEnd = pos;
  // 审查 P-3：撤销/重做经第四参标记为程序化写入——onEditorInput 只同步快照基线，
  // 不做脏标记/自动保存/防抖重建；其余调用方（渲染同步/工具栏）不带标记，行为不变
  ta.dispatchEvent(new CustomEvent('input', { bubbles: true, detail: { programmatic: !!programmatic } }));
}

function performUndo(ta) {
  if (!undoStack.length) return;
  const cur = { v: ta.value, p: ta.selectionStart != null ? ta.selectionStart : ta.value.length };
  const item = undoStack.pop();
  redoStack.push(cur);
  if (redoStack.length > UNDO_LIMIT) redoStack.shift();
  setTaValue(ta, item.v, item.p, true); // 审查 P-3：撤销是程序化写入
  lastSrcSnapshot = item.v; // 审查 F2：程序化恢复后同步源码快照基线
}

function performRedo(ta) {
  if (!redoStack.length) return;
  const cur = { v: ta.value, p: ta.selectionStart != null ? ta.selectionStart : ta.value.length };
  const item = redoStack.pop();
  undoStack.push(cur);
  setTaValue(ta, item.v, item.p, true); // 审查 P-3：重做是程序化写入
  lastSrcSnapshot = item.v; // 审查 F2：同步源码快照基线
}

const getNote = (id) => state.notes.find((n) => n.id === id);

/** 兼容两种响应形态：{note: {...}}（后端实际实现）与直接返回笔记（契约描述） */
const unwrapNote = (data) => (data && typeof data === 'object' && data.note !== undefined ? data.note : data);

/* ================= 数据加载 ================= */

async function loadNotes() {
  try {
    const data = await api('/api/notes');
    // 同步自 server 版报告-4 N3/N8：不再为当前笔记保留本地对象——编辑器版本由 state.editorBase
    // 单独管理（fillEditor 记录、保存取用），列表可安全使用服务器最新数据：重新打开笔记时
    // 加载最新版本，显示与导出内容一致；编辑中的版本错位由 409 冲突流程拦截
    const editingNote = state.currentId ? state.notes.find((n) => n.id === state.currentId) : null;
    state.notes = data.notes || [];
    // 同步自 server 版报告-4 N9 + 报告-5/6 N10/N13：当前笔记已不在服务器列表（他端删除）——按去向处理：
    // 移入回收站：未保存输入备份为本地草稿（sweep 不清，恢复后可找回）；彻底删除：草稿将随刷新被
    // 清扫，不备份、不承诺可恢复，明确警告手动复制；编辑器保留显示不打断输入，未保存状态保留
    if (state.currentId && !state.notes.some((n) => n.id === state.currentId)) {
      const inTrash = Array.isArray(data.trashIds) && data.trashIds.includes(state.currentId);
      const backedUp = state.dirty && inTrash ? syncDraftNow(DRAFT_UID, state.currentId) : null;
      toast('笔记「' + (editingNote ? editingNote.title || '无标题' : '无标题') + '」已在其他设备删除（' +
        (inTrash ? '移入回收站，可恢复' : '已彻底删除') + '）。' +
        (state.dirty ? (backedUp ? '你的未保存修改已留本地草稿，恢复笔记后可找回' : '警告：未保存修改' + (inTrash ? '未能写入本地草稿（浏览器空间不足？）' : '将随笔记删除无法找回') + '，请立即手动复制') : ''), 'info', 9000);
    }
    state.loaded = true;
    sortNotes();
    renderNoteList();
    renderTags();
    $('#mainLoading').classList.add('hidden');
    // 功能报告 3-#2/F3：旧单键草稿迁移 + 清理已不存在笔记的草稿（分键后防无界累积）
    // 同步自 server 版报告-1 F1 + 报告-2 N1/N2：trashIds 由 /api/notes 同一次响应携带（同一时刻
    // 快照）——清扫名单需并入回收站 id，否则移入回收站的笔记会误清未同步草稿；响应未携带
    // （旧版后端）时保守跳过清扫，宁可残留不误删
    const noteIdSet = new Set(state.notes.map((n) => n.id));
    let canSweep = true;
    if (Array.isArray(data.trashIds)) {
      for (const id of data.trashIds) noteIdSet.add(id);
      state.trashIdsSet = new Set(data.trashIds);
    } else {
      canSweep = false;
    }
    migrateLegacyDrafts(DRAFT_UID, noteIdSet);
    if (canSweep) sweepDrafts(DRAFT_UID, noteIdSet);
    // 同步自 server 版报告-2 N1：仅当用户尚未选择笔记时才自动打开首篇——列表渲染与自动打开
    // 之间不再有网络等待，正常路径不存在「用户已点击/输入后被强制切回」的窗口
    if (!state.currentId) {
      if (state.notes.length) {
        await selectNote(state.notes[0].id, { saveCurrent: false });
      } else {
        showEmpty();
      }
    }
    // F03：恢复上次未完成的复盘提示
    maybeResumeReview();
  } catch (e) {
    $('#mainLoading').classList.add('hidden');
    $('#noteList').innerHTML =
      '<div class="list-empty error" id="retryLoad">加载失败：' + esc(e.message) + '<br>点此重试</div>';
    $('#retryLoad').addEventListener('click', loadNotes);
  }
}

/* ================= 列表 / 标签 / 搜索 ================= */

function sortNotes() {
  const mode = state.sortMode;
  if (mode === 'az') {
    state.notes.sort((a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'zh'));
  } else if (mode === 'custom') {
    state.notes.sort((a, b) => {
      const oa = a.order != null ? a.order : Number.MAX_SAFE_INTEGER;
      const ob = b.order != null ? b.order : Number.MAX_SAFE_INTEGER;
      if (oa !== ob) return oa - ob;
      return noteTime(b) - noteTime(a); // 未设置 order 的旧笔记按时间兜底
    });
  } else {
    state.notes.sort((a, b) => noteTime(b) - noteTime(a));
  }
}

function filteredNotes() {
  const q = state.query.trim().toLowerCase();
  return state.notes
    .filter((n) => state.activeTag === '全部' || (n.tags || []).includes(state.activeTag))
    .filter((n) =>
      !q ||
      String(n.title || '').toLowerCase().includes(q) ||
      String(n.content || '').toLowerCase().includes(q)
    );
}

function notePreview(content) {
  // 列表只取少量纯文本；不解析 HTML，不将笔记内容作为可执行标记插入。
  return String(content || '').slice(0, 2400)
    .replace(/```[^\n]*\n?|~~~[^\n]*\n?/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]*>/g, ' ')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-+*]\s+|\d+[.)]\s+)/gm, '')
    .replace(/\[[ xX]\]\s*/g, '')
    .replace(/[*_~`]/g, '')
    .replace(/\s+/g, ' ').trim().slice(0, 120) || '还没有正文，写下第一句话…';
}

function renderNoteList() {
  const list = $('#noteList');
  const count = $('#noteCount');
  const notes = filteredNotes();
  if (count) {
    count.textContent = state.loaded ? String(notes.length) : '—';
    count.setAttribute('aria-label', state.loaded ? '当前显示 ' + notes.length + ' 条，共 ' + state.notes.length + ' 条笔记' : '正在加载笔记');
  }
  if (!state.loaded) {
    list.innerHTML = '<div class="skeleton"></div>'.repeat(6);
    return;
  }
  if (!notes.length) {
    list.innerHTML = '<div class="list-empty">' +
      (state.notes.length ? '没有找到匹配的笔记，试试其他关键词或标签' : '还没有笔记，点击「新建笔记」开始记录') +
      '</div>';
    return;
  }
  list.innerHTML = notes.map((n) => {
    const title = (n.title || '').trim();
    const tagChips = (n.tags || []).slice(0, 3).map((t) =>
      '<span class="note-tag" title="' + esc(t) + '">' + esc(t) + '</span>'
    ).join('');
    const more = (n.tags || []).length > 3
      ? '<span class="note-tag" title="' + esc((n.tags || []).slice(3).join(', ')) + '">+' + ((n.tags || []).length - 3) + '</span>'
      : '';
    return '<div class="note-item' + (n.id === state.currentId ? ' active' : '') + '" data-id="' + esc(n.id) + '"' +
      (state.sortMode === 'custom' ? ' draggable="true" title="拖动可排序"' : '') + '>' +
      '<div class="note-item-main">' +
        '<div class="note-item-title">' + (title ? esc(title) : '<span class="untitled">无标题</span>') + '</div>' +
        '<div class="note-item-preview">' + esc(notePreview(n.content)) + '</div>' +
        '<div class="note-item-meta">' + esc(relTime(n.updatedAt)) + tagChips + more + '</div>' +
      '</div>' +
      '<button class="note-del" type="button" title="删除笔记" aria-label="删除笔记"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M3 6h18M9 6V4h6v2M5 6l1 14h12l1-14M10 10v6M14 10v6"/></svg></button>' +
    '</div>';
  }).join('');

  $$('.note-item', list).forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('.note-del')) return;
      if (state.review) { toast('复盘进行中，请先结束复盘', 'info'); return; }
      selectNote(el.dataset.id);
    });
    el.querySelector('.note-del').addEventListener('click', (e) => {
      e.stopPropagation();
      deleteNote(el.dataset.id);
    });
  });

  const active = list.querySelector('.note-item.active');
  if (active) active.scrollIntoView({ block: 'nearest' });
}

function renderTags() {
  const filter = $('#tagFilter');
  const summary = filter.querySelector('summary');
  const filtered = state.activeTag !== '全部';
  filter.classList.toggle('has-filter', filtered);
  summary.title = '标签筛选：' + state.activeTag;
  summary.setAttribute('aria-label', summary.title);
  $('#noteListLabel').textContent = filtered ? state.activeTag : '我的笔记';
  $('#noteListLabel').title = filtered ? '当前标签：' + state.activeTag : '我的笔记';
  const counts = new Map();
  state.notes.forEach((n) => (n.tags || []).forEach((t) => counts.set(t, (counts.get(t) || 0) + 1)));
  const tags = Array.from(counts.keys()).sort((a, b) => a.localeCompare(b, 'zh'));
  const chips = [
    '<button class="tag-chip' + (state.activeTag === '全部' ? ' active' : '') + '" type="button" data-tag="全部">全部</button>',
    ...tags.map((t) =>
      '<button class="tag-chip' + (state.activeTag === t ? ' active' : '') + '" type="button" data-tag="' + esc(t) + '">' +
      esc(t) + ' <span class="tag-count">' + counts.get(t) + '</span></button>'
    ),
  ];
  $('#tagList').innerHTML = chips.join('');
  $$('.tag-chip', $('#tagList')).forEach((b) => {
    b.addEventListener('click', () => {
      if (state.review) { toast('复盘进行中，请先结束复盘', 'info'); return; }
      state.activeTag = b.dataset.tag;
      renderTags();
      renderNoteList();
      filter.open = false;
      summary.focus({ preventScroll: true });
    });
  });
  renderQuickTags(); // 侧边栏标签变化时同步编辑器快捷标签
}

// 编辑器快捷标签：点击添加/移除当前笔记的标签（分类用）
function renderQuickTags() {
  const box = $('#quickTags');
  if (!box) return;
  const all = Array.from(new Set(state.notes.flatMap((n) => n.tags || []))).sort((a, b) => a.localeCompare(b, 'zh'));
  if (!all.length) {
    box.innerHTML = '<span class="qt-empty">还没有标签，可以在标签输入框中添加</span>';
    return;
  }
  const current = new Set(parseTags($('#tagsInput').value));
  box.innerHTML = '<span class="qt-label">快捷标签：</span>' + all.map((t) =>
    '<button type="button" class="qt-chip' + (current.has(t) ? ' on' : '') + '" data-qt="' + esc(t) + '">' + esc(t) + '</button>'
  ).join('');
  $$('.qt-chip', box).forEach((b) => {
    b.addEventListener('click', () => {
      if (!state.currentId) return;
      const tags = new Set(parseTags($('#tagsInput').value));
      if (tags.has(b.dataset.qt)) tags.delete(b.dataset.qt);
      else tags.add(b.dataset.qt);
      $('#tagsInput').value = Array.from(tags).join(', ');
      $('#tagsInput').dispatchEvent(new Event('input', { bubbles: true })); // 触发自动保存
      renderQuickTags();
    });
  });
}

/* ================= 排序（时间 / A-Z / 自定义拖动） ================= */

function applySortMode(mode) {
  state.sortMode = mode;
  localStorage.setItem('noteapp.sortMode', mode);
  sortNotes();
  renderNoteList();
}

async function saveCustomOrder() {
  try {
    await api('/api/notes/reorder', { method: 'POST', body: { ids: state.notes.map((n) => n.id) } });
  } catch (e) {
    toast('排序保存失败：' + e.message, 'error');
  }
}

// 自定义排序拖拽（HTML5 DnD，桌面端）
function initDragSort() {
  const list = $('#noteList');
  let dragId = null;

  list.addEventListener('dragstart', (e) => {
    const item = e.target.closest('.note-item');
    if (!item || state.sortMode !== 'custom') { e.preventDefault(); return; }
    if (e.target.closest('.note-del')) { e.preventDefault(); return; } // 删除按钮不触发拖拽
    dragId = item.dataset.id;
    item.classList.add('drag-src');
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', dragId); } catch (_) { /* 兼容 */ }
  });

  list.addEventListener('dragover', (e) => {
    if (!dragId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    list.querySelectorAll('.note-item.drag-over').forEach((el) => el.classList.remove('drag-over'));
    const target = e.target.closest('.note-item');
    if (target && target.dataset.id !== dragId) target.classList.add('drag-over');
  });

  list.addEventListener('drop', (e) => {
    if (!dragId) return;
    e.preventDefault();
    const target = e.target.closest('.note-item');
    if (target && target.dataset.id !== dragId) {
      const from = state.notes.findIndex((n) => n.id === dragId);
      const to = state.notes.findIndex((n) => n.id === target.dataset.id);
      if (from >= 0 && to >= 0) {
        const [moved] = state.notes.splice(from, 1);
        state.notes.splice(to, 0, moved);
        saveCustomOrder();
        renderNoteList();
      }
    }
  });

  list.addEventListener('dragend', () => {
    dragId = null;
    list.querySelectorAll('.note-item.drag-src, .note-item.drag-over')
      .forEach((el) => el.classList.remove('drag-src', 'drag-over'));
  });
}

/* ================= 侧边栏（收起 / 展开 / 拖拽调宽） ================= */

function applySidebarPrefs() {
  // 移动端抽屉模式：不应用收起/宽度偏好（CSS 已隔离，这里双保险）
  if (window.matchMedia('(max-width: 768px)').matches) {
    $('#app').classList.remove('sidebar-collapsed');
    syncCollapseBtn(false);
    return;
  }
  const w = parseInt(localStorage.getItem('noteapp.sidebarW'), 10);
  if (w && w >= 180 && w <= 420) {
    document.documentElement.style.setProperty('--sidebar-w', w + 'px');
  }
  const collapsed = localStorage.getItem('noteapp.sidebarCollapsed') === '1';
  $('#app').classList.toggle('sidebar-collapsed', collapsed);
  syncCollapseBtn(collapsed);
}

/* ================= 字体大小调节 ================= */

function applyFontSize(size) {
  // 不传参：从 localStorage 读
  if (size == null) size = parseInt(localStorage.getItem('noteapp.fontSize'), 10) || 16;
  size = Math.max(12, Math.min(24, size));
  const lineHeight = 1.8;
  const blankH = 0; // 空行占位高度归零，段落间距由 CSS margin 控制（对齐 Typora）；光标可见性由 min-height 保证
  document.documentElement.style.setProperty('--editor-font-size', size + 'px');
  document.documentElement.style.setProperty('--editor-line-height', String(lineHeight));
  document.documentElement.style.setProperty('--blank-height', blankH + 'px');
  $('#fontSizeLabel').textContent = String(size);
  localStorage.setItem('noteapp.fontSize', String(size));
}

function changeFontSize(delta) {
  const cur = parseInt(localStorage.getItem('noteapp.fontSize'), 10) || 16;
  applyFontSize(cur + delta);
}

function initFontSize() {
  applyFontSize();
  $('#fontSizeDown').addEventListener('click', () => changeFontSize(-2));
  $('#fontSizeUp').addEventListener('click', () => changeFontSize(2));
}

function syncCollapseBtn(collapsed) {
  $('#collapseBtn').title = collapsed ? '展开侧边栏' : '收起侧边栏';
  $('#collapseBtn').setAttribute('aria-label', collapsed ? '展开侧边栏' : '收起侧边栏');
  const focusBtn = $('#focusBtn');
  if (focusBtn) {
    focusBtn.setAttribute('aria-pressed', String(collapsed));
    focusBtn.title = collapsed ? '退出专注模式' : '进入专注模式';
    focusBtn.setAttribute('aria-label', focusBtn.title);
  }
}

function setSidebarCollapsed(collapsed) {
  $('#app').classList.toggle('sidebar-collapsed', collapsed);
  localStorage.setItem('noteapp.sidebarCollapsed', collapsed ? '1' : '0');
  syncCollapseBtn(collapsed);
}

function initSidebar() {
  applySidebarPrefs();
  initListDensity();

  $('#collapseBtn').addEventListener('click', () => {
    setSidebarCollapsed(!$('#app').classList.contains('sidebar-collapsed'));
  });

  // 拖拽调宽（桌面端）
  const resizer = $('#sidebarResizer');
  let dragging = false;
  let startX = 0;
  let startW = 300;
  resizer.addEventListener('mousedown', (e) => {
    dragging = true;
    startX = e.clientX;
    startW = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-w'), 10) || 300;
    document.body.classList.add('sidebar-resizing');
    resizer.classList.add('resizing');
    e.preventDefault();
  });
  document.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const w = Math.max(180, Math.min(420, startW + (e.clientX - startX)));
    document.documentElement.style.setProperty('--sidebar-w', w + 'px');
  });
  document.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove('sidebar-resizing');
    resizer.classList.remove('resizing');
    const w = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-w'), 10) || 300;
    localStorage.setItem('noteapp.sidebarW', String(w));
  });
}

function initListDensity() {
  const shortWindow = window.matchMedia('(max-height: 800px)');
  const menu = $('#densityMenu');
  const names = { auto: '自动', comfortable: '舒适', compact: '紧凑' };
  let preference = localStorage.getItem('noteapp.listDensity') || 'auto';
  if (!Object.hasOwn(names, preference)) preference = 'auto';
  const apply = () => {
    const compact = preference === 'compact' || (preference === 'auto' && shortWindow.matches);
    $('#sidebar').classList.toggle('compact-list', compact);
    $('#sidebar').dataset.listDensity = preference;
    menu.querySelector('summary').title = '列表密度：' + names[preference] + (preference === 'auto' ? '（当前' + (compact ? '紧凑' : '舒适') + '）' : '');
    menu.querySelector('summary').setAttribute('aria-label', menu.querySelector('summary').title);
    $$('[data-density]', menu).forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.density === preference)));
  };
  $$('[data-density]', menu).forEach((button) => button.addEventListener('click', () => {
    preference = button.dataset.density;
    localStorage.setItem('noteapp.listDensity', preference);
    apply();
    menu.open = false;
    menu.querySelector('summary').focus({ preventScroll: true });
  }));
  shortWindow.addEventListener('change', apply);
  apply();
}

/* ================= 笔记选择 / 视图切换 ================= */

async function selectNote(id, opts = {}) {
  const { saveCurrent = true } = opts;
  if (saveCurrent) {
    const fr = await flushSave();
    // 同步自 server 版报告-2 F2 + 报告-6 N13：409 冲突——修改已留本地草稿、编辑器已重置为
    // 服务器版本，切换无损失，直接放行（不调 syncDraftNow 以免覆盖另一份副本）
    if (fr.conflict) {
      toast('该笔记在其他窗口被修改，你的修改已留本地草稿，重新打开该笔记可恢复', 'info', 4200);
    } else if (!fr.ok) {
      // 图中必修（2026-12-08）：先尝试把最新内容同步写入草稿，只有确认写入成功才提示「可恢复」；
      // 写入失败（浏览器空间不足等）时默认留在编辑器，只有明确选择「放弃修改并离开」才切换；
      // 笔记已从列表移除（彻底删除/回收站）时草稿去向如实说明（同步自 server 版报告-6 N13）
      const backedUp = syncDraftNow(DRAFT_UID, state.currentId);
      if (!backedUp) {
        const res = await confirmDialog('警告：保存失败，且最新修改未能写入本地草稿（浏览器空间不足？）——现在离开将丢失。', '放弃修改并离开', { cancelLabel: '留在编辑器', dismissValue: 'dismissed' });
        if (res !== true) return; // 默认留在编辑器（含点空白/ESC 关闭）
      } else {
        const noteGone = state.currentId && !getNote(state.currentId);
        const goneInTrash = noteGone && state.trashIdsSet && state.trashIdsSet.has(state.currentId);
        const go = await confirmDialog(noteGone
          ? '该笔记已从列表移除（' + (goneInTrash ? '在回收站，恢复笔记后可从草稿找回' : '已彻底删除，草稿将在刷新列表后被清理') + '），你的修改已备份到本地草稿。仍要切换吗？'
          : '当前笔记保存失败，直接切换将丢失未保存的修改（已留本地草稿，稍后可恢复）。仍要切换吗？', '仍要切换');
        if (!go) return;
      }
      // 审查 R-5：确认离开时已由 syncDraftNow 把当前内容落草稿（成功才提示可恢复）；
      // 「切换前最后 <1s 的输入」不再依赖节流定时器兑底；写入失败时用户已明确选择放弃
    }
  }

  let note = getNote(id);
  if (!note) return;

  // 防御：若列表接口未返回 content，则回退拉取单条
  if (note.content == null) {
    try {
      const full = unwrapNote(await api('/api/notes/' + id));
      const i = state.notes.findIndex((n) => n.id === id);
      if (i >= 0) state.notes[i] = Object.assign({}, note, full);
      note = state.notes[i];
    } catch (e) { /* 沿用列表数据 */ }
  }

  state.currentId = id;
  hideSummary();
  showEditor();
  fillEditor(note);
  await maybeRestoreDraft(note); // F01：恢复本笔记未同步的本地草稿/冲突版本
  renderNoteList();
  if (window.matchMedia('(max-width: 768px)').matches) toggleSidebar(false);
}

function showEmpty() {
  hideSummary();
  $('#emptyState').classList.remove('hidden');
  $('#editorView').classList.add('hidden');
  $('#summarizeBtn').disabled = true;
  $('#reviewBtn').disabled = true;
  $('#exportBtn').disabled = true;
  syncSummaryControls();
}

function showEditor() {
  $('#emptyState').classList.add('hidden');
  $('#editorView').classList.remove('hidden');
  $('#reviewBtn').disabled = false;
  $('#exportBtn').disabled = false;
  syncSummaryControls();
}

let summaryReturnFocus = null;
let summaryRequestSeq = 0; // 登录态重置时让旧请求失效，不占用新账号的总结入口。

function syncSummaryPresentation() {
  const panel = $('#summaryPanel');
  const isDrawer = !panel.classList.contains('hidden') && window.matchMedia('(max-width: 1100px)').matches;
  if (isDrawer) {
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
  } else {
    panel.removeAttribute('role');
    panel.removeAttribute('aria-modal');
  }
}

function hideSummary(restoreFocus = false) {
  const panel = $('#summaryPanel');
  const focusWasInside = panel.contains(document.activeElement);
  $('#summaryPanel').classList.add('hidden');
  $('#main').classList.remove('summary-open');
  $('#summaryBackdrop')?.classList.add('hidden');
  $('#summaryOpenBtn')?.setAttribute('aria-expanded', 'false');
  syncSummaryPresentation();
  if (restoreFocus && (focusWasInside || document.activeElement === document.body)) {
    const openBtn = $('#summaryOpenBtn');
    const fallback = openBtn && !openBtn.classList.contains('hidden') ? openBtn : $('#summarizeBtn');
    const target = summaryReturnFocus && summaryReturnFocus.isConnected && !summaryReturnFocus.disabled && !summaryReturnFocus.closest('.hidden')
      ? summaryReturnFocus : fallback;
    if (target && !target.disabled) target.focus();
  }
}

function syncSummaryControls() {
  const note = getNote(state.currentId);
  const editing = !!note && !state.review && !$('#editorView').classList.contains('hidden');
  const pendingHere = state.summaryPendingId === state.currentId && state.summaryGenerating;
  const busy = state.summaryPendingId !== null;
  const btn = $('#summarizeBtn');
  btn.disabled = !editing || busy;
  // 只更新文字槽，保留新版按钮中的线性图标。
  const label = btn.querySelector('.button-label') || btn.querySelector('span') || btn;
  label.textContent = pendingHere ? '总结中…' : (note && note.summary ? '重新总结' : 'AI 总结');
  btn.setAttribute('aria-label', label.textContent);
  btn.title = label.textContent;
  const openBtn = $('#summaryOpenBtn');
  if (openBtn) {
    openBtn.classList.toggle('hidden', !editing || !(note.summary || pendingHere));
    openBtn.disabled = !editing;
  }
  const regenerateBtn = $('#summaryRegenerateBtn');
  if (regenerateBtn) regenerateBtn.disabled = !editing || busy;
}

function showSummary(trigger = document.activeElement) {
  if (!getNote(state.currentId) || state.review || $('#editorView').classList.contains('hidden')) return;
  if ($('#summaryPanel').classList.contains('hidden')) summaryReturnFocus = trigger;
  $('#summaryPanel').classList.remove('hidden');
  $('#main').classList.add('summary-open');
  $('#summaryBackdrop')?.classList.remove('hidden');
  $('#summaryBody').classList.remove('hidden');
  $('#summaryOpenBtn')?.setAttribute('aria-expanded', 'true');
  syncSummaryPresentation();
  $('#summaryToggle').title = '关闭 AI 总结';
  $('#summaryToggle').setAttribute('aria-label', '关闭 AI 总结');
  $('#summaryToggle').focus({ preventScroll: true });
}

/** F07：总结版本时间已知且晚于总结时正文有修改才提示；旧数据无 summarizedAt 不提示（避免长期误报） */
function summaryStaleBadge(note) {
  if (!note || !note.summary || !(note.summarizedAt > 0)) return '';
  return (note.updatedAt || 0) > note.summarizedAt
    ? '<div class="summary-stale">原文在此总结之后有修改，建议重新总结</div>'
    : '';
}

function openSavedSummary() {
  const note = getNote(state.currentId);
  if (!note) return;
  if (state.summaryPendingId === note.id && state.summaryGenerating) {
    $('#summaryBody').innerHTML = '<div class="loading-dots" aria-label="正在生成总结"><span></span><span></span><span></span></div>';
  } else if (note.summary) {
    $('#summaryBody').innerHTML = summaryStaleBadge(note) + renderMarkdown(note.summary);
  } else return;
  showSummary($('#summaryOpenBtn'));
}

function fillEditor(note) {
  if (mode === 'edit') syncFromRenderEdit(); // IME 组合中跳过的最后输入兜底同步（防丢）
  undoStack = []; // 切换笔记清空撤销栈（避免跨笔记撤销错乱）
  redoStack = [];
  lastSrcSnapshot = note.content || ''; // 审查 F2：同步源码快照基线
  $('#titleInput').value = note.title || '';
  $('#contentInput').value = note.content || '';
  $('#tagsInput').value = (note.tags || []).join(', ');
  lastEditOffset = 0;
  lastEditEnd = 0;
  state.previewScroll = 0;
  state.tocSig = '';
  if (heavyRenderTimer) { clearTimeout(heavyRenderTimer); heavyRenderTimer = null; } // 大文档防抖定时器清理
  setMode('edit'); // 若已在 edit 会提前 return
  renderEditFromTextarea(null); // 无焦点加载：不置源码态（聚焦后按光标渲染）
  updateStats(); // 切换笔记后刷新右下角统计
  state.dirty = false;
  state.lastSavedAt = null;
  // 同步自 server 版报告-4 N3/N8：记录编辑器正文对应的版本——保存的乐观锁基线以此为准，
  // 列表数据随后台刷新可独立更新，两者分离后「显示的正文 = 提交的版本」恒成立
  state.editorBase = { noteId: note.id, updatedAt: note.updatedAt || 0 };
  updateSaveStatus();
  renderQuickTags(); // 切换笔记后刷新快捷标签选中态
  toggleToc(false);   // 切换笔记后收起目录面板
  // 已有总结保留入口，只有用户主动查看时才打开辅助面板。
  hideSummary();
  syncSummaryControls();
}

/* ================= 自动保存（1s 防抖） ================= */

function onEditorInput(e) {
  if (!state.currentId) return;
  const ta = $('#contentInput');
  // 审查 P-3：程序化输入（撤销/重做经 setTaValue 第四参标记）不是用户编辑——只同步源码快照基线。
  // 否则撤销被误判为输入触发自动保存，且与 F2 叠加会把撤销前状态重新压回撤销栈形成撤销循环
  if (e && e.detail && e.detail.programmatic) {
    lastSrcSnapshot = ta.value;
    return;
  }
  // 审查 F2：源码模式普通键盘输入同样进自定义撤销栈——与渲染模式的 syncFromRenderEdit 同款语义，
  // 记录「本次修改前的内容」，连续打字由 merge 合并为同一撤销单元
  if (e && e.target === ta && lastSrcSnapshot !== null && lastSrcSnapshot !== ta.value) {
    recordUndo(lastSrcSnapshot, ta.selectionStart, true);
  }
  lastSrcSnapshot = ta.value;
  state.dirty = true;
  state.editSeq++;
  writeDraftThrottled();
  if (state.saveTimer) clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(saveCurrent, 1000);
  updateSaveStatus();
  // 右下角字符/词/行统计实时更新
  if (e && e.target === $('#contentInput')) updateStats();
  // 仅 contentInput 的输入触发编辑器重建（标题/标签输入不弹回编辑器光标）
  if (mode === 'edit' && e && e.target === $('#contentInput')) {
    // 大文档（>50KB）重建统一防抖（keydown/工具栏路径也纳入，避免每键 200ms+）
    if ($('#contentInput').value.length > 50000) {
      if (heavyRenderTimer) clearTimeout(heavyRenderTimer);
      heavyRenderTimer = setTimeout(() => {
        heavyRenderTimer = null;
        renderEditFromTextarea(lastEditOffset);
      }, 80);
    } else {
      renderEditFromTextarea(lastEditOffset);
    }
  }
}

// ---- F01 保存可靠性：编辑序号 + 串行保存链 + 本地草稿兑底 ----
const DRAFT_KEY = '***';
const CONFLICT_KEY = '***';
function readStore(key) { try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch (_) { return null; } }
function writeStore(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); return true; } catch (_) { return false; } }
function clearStore(key, noteId) {
  const d = readStore(key);
  if (!noteId || !d || d.noteId === noteId) { try { localStorage.removeItem(key); } catch (_) {} }
}
// ---- 功能报告 3-#2（2026-11-25）：草稿/冲突版本按「笔记」分键——旧单键先后编辑多篇会互相覆盖；
// DRAFT_KEY / CONFLICT_KEY 旧单键保留仅用于一次性迁移，迁完即删 ----
const DRAFT_PREFIX = 'nsdraft:';
const CONFLICT_PREFIX = 'nsconflict:';
// 切换工作副本只写一个标记，不搬动或覆盖正文。旧数据没有标记，沿用原键。
const DRAFT_SLOT_PREFIX = 'nsdraft-slot:';
// local 单用户（server 版按账号分键）：uid 固定常量，与 server 版函数体逐行同构、键空间退化为单一命名空间
const DRAFT_UID = 'local';
function draftSlots(userId, noteId) {
  const suffix = (userId || '') + ':' + noteId;
  const marker = DRAFT_SLOT_PREFIX + suffix;
  const selection = readStore(marker);
  const swapped = selection === true;
  return {
    marker, swapped, hasSelection: typeof selection === 'boolean',
    working: (swapped ? CONFLICT_PREFIX : DRAFT_PREFIX) + suffix,
    other: (swapped ? DRAFT_PREFIX : CONFLICT_PREFIX) + suffix,
  };
}
function draftKey(userId, noteId) { return draftSlots(userId, noteId).working; }
function conflictKey(userId, noteId) { return draftSlots(userId, noteId).other; }
function clearDraft(userId, noteId) {
  if (!userId || !noteId) return;
  try { localStorage.removeItem(draftKey(userId, noteId)); } catch (_) {}
}
/** 图中必修（2026-12-08）：离开确认前把编辑器当前内容同步写入草稿，返回是否确认写入成功——
 * 提示「可恢复」之前必须先确认最新修改真的落进了草稿（writeStore 失败如配额满时如实报告） */
function syncDraftNow(userId, noteId) {
  if (!userId || !noteId) return false;
  return writeStore(draftKey(userId, noteId), {
    noteId,
    title: $('#titleInput').value,
    content: $('#contentInput').value,
    tags: parseTags($('#tagsInput').value),
    at: Date.now(),
  });
}
/** 一次性迁移：旧单键草稿/冲突版本迁到新键；写入失败（如配额不足）时保留旧键原稿，
 * 绝不在落新键之前删旧键（local 单用户无账号归属问题，noteId 属于当前笔记列表才迁并删旧键） */
function migrateLegacyDrafts(userId, knownIds) {
  if (!userId || !knownIds) return;
  try {
    const legacy = readStore(DRAFT_KEY);
    if (legacy && legacy.noteId && knownIds.has(legacy.noteId)) {
      const k = draftKey(userId, legacy.noteId);
      let migrated = !!localStorage.getItem(k);
      if (!migrated) {
        try { localStorage.setItem(k, JSON.stringify(legacy)); migrated = true; } catch (_) {}
      }
      if (migrated) { try { localStorage.removeItem(DRAFT_KEY); } catch (_) {} }
    }
  } catch (_) {}
  try {
    const legacyC = readStore(CONFLICT_KEY);
    if (legacyC && legacyC.noteId && knownIds.has(legacyC.noteId)) {
      const k = conflictKey(userId, legacyC.noteId);
      let migrated = !!localStorage.getItem(k);
      if (!migrated) {
        try { localStorage.setItem(k, JSON.stringify(legacyC)); migrated = true; } catch (_) {}
      }
      if (migrated) { try { localStorage.removeItem(CONFLICT_KEY); } catch (_) {} }
    }
  } catch (_) {}
}
/** 清理已不存在笔记的草稿键（分键后防无界累积） */
function sweepDrafts(userId, knownIds) {
  if (!userId) return;
  try {
    const drop = [];
    const prefixes = [DRAFT_PREFIX, CONFLICT_PREFIX, DRAFT_SLOT_PREFIX].map((p) => p + userId + ':');
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      const prefix = k && prefixes.find((p) => k.startsWith(p));
      if (!prefix) continue;
      const noteId = k.slice(prefix.length);
      if (knownIds.has(noteId)) continue;
      const slots = draftSlots(userId, noteId);
      if (k === slots.working || (k === slots.marker && !localStorage.getItem(slots.other))) drop.push(k);
    }
    drop.forEach((k) => { try { localStorage.removeItem(k); } catch (_) {} });
  } catch (_) {}
}
let draftTimer = null;
function writeDraftThrottled() {
  if (draftTimer) return;
  // 审查 A-3 修正：定时器触发时实时读取编辑器当前值——旧实现把参数在调用时定格，
  // 节流窗口（1s）内的后续输入会漏出草稿
  draftTimer = setTimeout(() => {
    draftTimer = null;
    const noteId = state.currentId;
    const uid = DRAFT_UID;
    if (!noteId || !uid || !state.dirty) return;
    writeStore(draftKey(uid, noteId), {
      noteId,
      title: $('#titleInput').value,
      content: $('#contentInput').value,
      tags: parseTags($('#tagsInput').value),
      at: Date.now(),
    });
  }, 1000);
}

async function performSave(opts = {}) {
  const { silent = false } = opts;
  if (!state.currentId || !state.dirty) return { ok: true };
  if (state.saveTimer) { clearTimeout(state.saveTimer); state.saveTimer = null; }

  const savedNoteId = state.currentId;
  const saveUid = DRAFT_UID;
  const workingKey = draftKey(saveUid, savedNoteId);
  const seq = state.editSeq; // 快照编辑序号：保存期间有新输入则不清 dirty
  const note = getNote(savedNoteId);
  if (!note) {
    // 同步自 server 版报告-4 N9 + 报告-5 N10 + 报告-6 N13：笔记已从本地列表消失（回收站中）——
    // 按去向区分：移入回收站的笔记备份草稿（sweep 不清，恢复后可找回，备份成功才清除未保存状态）；
    // 彻底删除的笔记草稿将随刷新被清扫、服务器也已不存在，没有可靠可恢复的保存方式：
    // 不备份、不误称可恢复，保留新输入与未保存状态，切换前的确认流程每次都会重新触发
    const inTrash = state.trashIdsSet ? state.trashIdsSet.has(savedNoteId) : true; // 未知时按可恢复提示（保守）
    if (inTrash) {
      const backedUp = syncDraftNow(saveUid, savedNoteId);
      if (backedUp) {
        state.dirty = false; // 草稿写入成功：内容已安全落本地，不再反复触发保存/重试
        toast('该笔记已移入回收站，恢复笔记后可从草稿找回——你的修改已留本地草稿', 'info', 8000);
        return { ok: true };
      }
      toast('该笔记已移入回收站，且修改未能写入本地草稿（浏览器空间不足？），请立即手动复制保存', 'error', 10000);
      return { ok: false, error: new Error('笔记已移入回收站，且修改未能写入本地草稿') };
    }
    toast('该笔记已彻底删除，修改无法自动保存（草稿也会随刷新列表被清理），请立即手动复制需要保留的内容', 'error', 10000);
    return { ok: false, error: new Error('笔记已彻底删除，无法自动保存') };
  }

  // 同步自 server 版报告-4 N3/N8：乐观锁基线取「编辑器正文对应的版本」——列表对象可能已被
  // 后台刷新更新（导入后刷新、笔记恢复后），但编辑器显示的仍是打开时的版本；
  // 用列表版本号会静默覆盖他端/其他窗口修改，用编辑器版本则由 409 拦截提醒
  const eb = (state.editorBase && state.editorBase.noteId === savedNoteId) ? state.editorBase.updatedAt : null;
  const payload = {
    title: $('#titleInput').value.trim(),
    content: $('#contentInput').value,
    tags: parseTags($('#tagsInput').value),
    baseUpdatedAt: (eb !== null ? eb : note.updatedAt) || 0, // F02 乐观并发：服务器发现版本过期返回 409
  };

  state.saving = true;
  updateSaveStatus();
  try {
    const saved = unwrapNote(await api('/api/notes/' + savedNoteId, { method: 'PUT', body: payload }));
    // 同步自 server 版报告-3 N5：只有实际执行到服务器的保存才记录结果——空保存（无待存内容）
    // 不得覆盖尚未被 flushSave 消费的冲突/失败状态；绑定 noteId（报告-4 N7）
    state.lastSaveResult = { ok: true, noteId: savedNoteId };
    const fresh = getNote(savedNoteId);
    if (!fresh) return { ok: true }; // 笔记已被删除：丢弃响应
    Object.assign(fresh, saved);
    // 同步自 server 版报告-4 N3/N8：保存成功后编辑器正文（含本次已保存部分）基于服务器新版本
    if (state.editorBase && state.editorBase.noteId === savedNoteId) {
      state.editorBase.updatedAt = saved.updatedAt || 0;
    }
    // 功能报告 3-F3（2026-11-26）：只清「与服务器已确认版本一致」的草稿——在途保存期间的新输入
    // （更新版本的草稿）不能被旧保存响应清掉，否则补存失败 + 关页/崩溃会丢最后一段
    if (draftKey(saveUid, savedNoteId) === workingKey && sameCopy(readStore(workingKey), saved)) {
      clearDraft(saveUid, savedNoteId);
    }
    if (seq === state.editSeq) {
      state.dirty = false; // 保存期间无新输入：真正保存完成
      state.lastSavedAt = Date.now();
      sortNotes();
      renderNoteList();
      renderTags();
      if (!silent) toast('已保存', 'success', 1400);
    } else if (!state.saveTimer) {
      state.saveTimer = setTimeout(saveCurrent, 300); // 期间有输入：保持未保存，尽快补一存
    }
    return { ok: true };
  } catch (e) {
    if (e && e.status === 409 && e.data && e.data.serverNote) {
      // F02 定案 + 审查 A-2 修正：冲突草稿以「编辑器当前内容」为准——保存等待期间的新输入不能丢；
      // 以已保存版本为准重置编辑器后，用户重开该笔记可完整恢复自己的修改（含最新输入与标签）
      const sameNote = state.currentId === savedNoteId;
      // 图中必修1（2026-12-07）：本地备份写入成功才按服务器版本重置编辑器——
      // 写入失败（浏览器空间不足等）时保留编辑器里的修改并明确告警——绝不能两份皆失还谎称已留草稿。
      // 图中必修（2026-12-08）：备份智能选位——conflictKey 已存有另一份不同内容（如刚恢复其中一份、
      // 另一份仍在保留）时不覆盖它，改写 draftKey（该位置已腾空），两份副本都不丢
      const backupPayload = {
        noteId: savedNoteId,
        title: sameNote ? $('#titleInput').value.trim() : payload.title,
        content: sameNote ? $('#contentInput').value : payload.content,
        tags: sameNote ? parseTags($('#tagsInput').value) : payload.tags,
        at: Date.now(),
      };
      const existingConf = readStore(conflictKey(saveUid, savedNoteId));
      // 保存期间另一页面（或本页弹窗流程）已改变恢复选择（slot 标记）——此时编辑器内容属于另一份
      // 副本语境，按旧语义备份会覆盖新选择的工作副本；直接放弃本次冲突备份，让用户在新选择下重新确认
      // （server 版同位置的 leaveUid !== saveUid 账号守卫在 local 单用户下不适用，已省）
      if (draftKey(saveUid, savedNoteId) !== workingKey) {
        toast('草稿恢复选择已变化，本次保存未完成，请确认当前修改', 'error');
        state.lastSaveResult = { ok: false, error: e, noteId: savedNoteId }; // 同步 server 版报告-3 N5
        return { ok: false, error: e };
      }
      const confHoldsOtherCopy = existingConf && !sameCopy(existingConf, backupPayload);
      const backupOk = writeStore(
        confHoldsOtherCopy ? draftKey(saveUid, savedNoteId) : conflictKey(saveUid, savedNoteId),
        backupPayload
      );
      const freshConflict = getNote(savedNoteId);
      if (!backupOk) {
        // 图中验证反馈1（2026-12-07）：备份失败时不同步服务器版本——本地笔记保留原版本号，
        // 后续任何保存（继续输入/切换笔记冲刷/重试）仍以旧版本提交，被 409 再次拦截，
        // 直到用户解决冲突；绝不能携带新版本号静默覆盖另一窗口的修改
        if (state.currentId === savedNoteId) { state.dirty = true; updateSaveStatus(); }
        toast('警告：该笔记刚在其它窗口被修改，且本地备份写入失败（浏览器空间不足？）。' +
          (sameNote ? '你刚才的修改仍保留在编辑器中，尚未同步到服务器，请手动复制或另存，以免丢失' : '刚才提交的修改未能保留，请检查存储空间后重试'), 'error', 10000);
        return { ok: true };
      }
      if (freshConflict) Object.assign(freshConflict, e.data.serverNote);
      if (state.currentId === savedNoteId) fillEditor(freshConflict);
      state.dirty = false;
      state.lastSavedAt = Date.now();
      toast('该笔记刚在其它窗口被修改，已按服务器版本为准；你刚才的修改已留为本地草稿，重新打开该笔记可恢复', 'info', 6000);
      // 同步自 server 版报告-1 F2（冲突语义透传）+ 报告-3 N5（结果记录）：导出/总结等调用方需知情确认
      state.lastSaveResult = { ok: true, conflict: true, noteId: savedNoteId };
      return { ok: true, conflict: true, noteId: savedNoteId };
    }
    // 保存失败不在此落草稿：编辑期间已有 1s 节流草稿覆盖输入，离开时有 syncDraftNow 兜底；
    // 此处再写会覆盖双份保留场景中刚恢复的工作副本（含 slot 选择语义，图中必修 2026-12-08）
    toast('保存失败：' + e.message, 'error');
    if (!state.saveTimer) state.saveTimer = setTimeout(saveCurrent, 5000);
    state.lastSaveResult = { ok: false, error: e, noteId: savedNoteId }; // 同步 server 版报告-3 N5：失败结果必须记录（N6：此处同时重新排了 5s 重试）
    return { ok: false, error: e };
  } finally {
    state.saving = false;
    updateSaveStatus();
  }
}

/** 对外保存入口：串行排队，返回本次保存结果（F01）。
 * 同步自 server 版报告-3 N5：lastSaveResult 改由 performSave 内部记录——只有实际执行到服务器的保存才记录，
 * 排队后因「无待存内容」早退的空保存不会覆盖尚未消费的冲突/失败状态 */
function saveCurrent(opts = {}) {
  const p = (state.saveChain || Promise.resolve()).then(() => performSave(opts));
  state.saveChain = p.then(() => {}, () => {});
  return p;
}

/** 切换/退出前的冲刷：等待在途保存并强制落盘一次，返回是否全部保存成功（F01） */
/** 切换/退出前的冲刷：等待在途保存并强制落盘一次，返回是否全部保存成功（F01）。
 * 同步自 server 版报告-2 F2 + 报告-3 N4/N5/N6 + 报告-4 N7（单用户适配：归属校验仅按 noteId） */
async function flushSave() {
  if (state.saveTimer) { clearTimeout(state.saveTimer); state.saveTimer = null; }
  try { await state.saveChain; } catch (_) { /* 链上失败不阻断冲刷 */ }
  // 消费链上最后一次「实际执行的」保存结果（空保存不记录，不会覆盖此状态）
  const lr = state.lastSaveResult;
  state.lastSaveResult = null; // 消费即清：同一冲突不向连续两次冲刷重复上报
  if (!state.dirty) {
    // 编辑器无未保存输入：最后一次实际保存的结果就是当前内容的权威结果。
    // 在途自动保存的 409 冲突（修改已留草稿、编辑器已重置为服务器版本）在此透传；
    // 另一篇笔记的迟到失败/冲突不得作用于当前笔记（N7：切走后 A 的失败不得误报到 B）
    const lrMine = lr && lr.noteId === state.currentId;
    if (lrMine && lr.conflict) return { ok: false, conflict: true };
    if (lrMine && !lr.ok) return { ok: false, error: lr.error };
    return { ok: true };
  }
  // dirty=true——上次结果（哪怕是冲突）之后又输入了，旧结果不描述当前内容：必须先落盘最新输入
  // （409 后本地版本号已同步为服务器版本，重存以新版本为基，新输入叠加在服务器版本上成功保存）；
  // 保存失败则由调用方走失败确认，冲突后立即切换不再丢失刚输入的内容（N4）；
  // 此路径失败由 performSave 内部重新安排 5s 重试，取消导出等操作不再丢重试（N6）
  const r = await performSave({ silent: true });
  // 先判冲突再判成功——409 路径返回 {ok:true, conflict:true} 且已置 dirty=false
  if (r.conflict) return { ok: false, conflict: true };
  if (r.ok && !state.dirty) return { ok: true };
  if (r.ok) return { ok: false, error: r.error || new Error('保存期间有新输入，未完全落盘') }; // 保存期间又有输入：视为未完全落盘（原有语义）
  return { ok: false, error: r.error };
}

/** 两份副本是否内容一致（标题/正文/标签）——恢复流程与 409 备份选位共用 */
function sameCopy(a, b) {
  return !!a && !!b && (a.content || '') === (b.content || '')
    && (a.title || '') === (b.title || '')
    && JSON.stringify(a.tags || []) === JSON.stringify(b.tags || []);
}

/** F01：打开笔记时检测本地草稿/冲突版本，提示恢复（功能报告 3-#2：按笔记分键；比较含标签） */
async function maybeRestoreDraft(note) {
  if (!note || !note.id) return;
  const uid = DRAFT_UID; // local 单用户：无账号切换，仅保留「弹窗期间切笔记」竞态守卫
  const slots = draftSlots(uid, note.id);
  const conf = readStore(slots.other);
  const d = readStore(slots.working);
  const dropKey = (key) => { try { localStorage.removeItem(key); } catch (_) {} };
  // 图中必修（2026-12-08）：冲突稿与草稿同时存在且内容不同 → 双份选择弹窗——
  // 展示各自保存时间，用户选择恢复哪一份；恢复一份后另一份保留，直到用户明确丢弃。
  // 旧实现在此优先问冲突稿且恢复后把冲突稿覆写进草稿键——更新的一份被静默覆盖，无选择机会
  if (conf && d && !sameCopy(conf, d)) {
    const tC = conf.at ? new Date(conf.at).toLocaleString() : '未知时间';
    const tD = d.at ? new Date(d.at).toLocaleString() : '未知时间';
    const confNewer = (conf.at || 0) >= (d.at || 0);
    const otherLabel = slots.swapped ? '保留的副本' : '冲突稿';
    const text = '检测到两份不同的本地副本：\n① ' + otherLabel + '（保存于 ' + tC + '）\n② 本地草稿（保存于 ' + tD + '）\n\n恢复其中一份，另一份会保留。';
    const res = await confirmDialog(text, confNewer ? '恢复' + otherLabel : '恢复草稿', {
      cancelLabel: confNewer ? '恢复草稿' : '恢复' + otherLabel,
      dismissValue: 'dismissed',
    });
    if (res === 'dismissed') return;
    const restoreConf = res === confNewer;
    if (state.currentId !== note.id) return;
    if (draftSlots(uid, note.id).swapped !== slots.swapped ||
        !sameCopy(conf, readStore(slots.other)) || !sameCopy(d, readStore(slots.working))) {
      toast('本地副本已变化，请重新打开笔记后选择', 'info');
      return;
    }
    if ((restoreConf || !slots.hasSelection) && !writeStore(slots.marker, restoreConf ? !slots.swapped : slots.swapped)) {
      toast('未能记录恢复选择，两份副本均已保留，请检查浏览器存储空间后重试', 'error');
      return;
    }
    // 保留所选正文，直到 performSave 收到匹配的服务器确认；之后的编辑只写工作键
    applyDraft(restoreConf ? conf : d);
    // 追问另一份的去留（保留默认；只有明确点击「丢弃」才删除）
    const other = restoreConf
      ? { name: '本地草稿', at: d.at, key: slots.working }
      : { name: otherLabel, at: conf.at, key: slots.other };
    const tO = other.at ? new Date(other.at).toLocaleString() : '未知时间';
    const drop = await confirmDialog('已恢复' + (restoreConf ? otherLabel : '本地草稿') + '（保存于 ' + (restoreConf ? tC : tD) + '）。另一份——' + other.name + '（保存于 ' + tO + '）仍保留，下次打开仍可找回。要现在丢弃它吗？', '丢弃', { cancelLabel: '保留' });
    if (drop === true && state.currentId === note.id &&
        conflictKey(uid, note.id) === other.key && sameCopy(restoreConf ? d : conf, readStore(other.key))) {
      dropKey(other.key);
    }
    return;
  }
  if (conf) {
    // 冲突稿与服务器已确认版本一致 → 恢复/保存流程的冗余键，静默清理（草稿键由下方 draft 分支处理）
    if (!slots.hasSelection && sameCopy(conf, note)) { dropKey(slots.other); return; }
    const when = conf.at ? new Date(conf.at).toLocaleTimeString() : '';
    // 图中必修1（2026-12-07）：恢复弹窗三态——「恢复」「丢弃」「关闭保留」。
    // 点空白遮罩或 ESC 关闭（dismissed）时保留冲突稿，下次打开再询问；只有明确点击「丢弃」才删除。
    const res = await confirmDialog('检测到本笔记的本地副本（' + when + '）。恢复到编辑器？（关闭弹窗将保留该副本）', '恢复', { cancelLabel: '丢弃', dismissValue: 'dismissed' });
    if (res === 'dismissed') return;
    if (state.currentId !== note.id ||
        conflictKey(uid, note.id) !== slots.other || !sameCopy(conf, readStore(slots.other))) return;
    // 安全待修清单 F3（2026-12-07）：写入兜底成功才删除冲突稿——writeStore 失败（浏览器空间不足）时
    // 保留冲突稿，绝不能两份皆失；服务器保存也失败时，重开仍能从冲突稿找回原稿。
    // 图中必修（2026-12-08）：draftKey 已有其他内容（另一份）时不覆盖——另一份保留，冲突稿键可删
    let canDropConflict = false;
    if (res === true) {
      const cur = readStore(slots.working);
      if (cur && !sameCopy(cur, conf)) {
        toast('本地草稿已变化，请重新打开笔记后选择', 'info');
        return;
      }
      applyDraft(conf);
      if (!cur) {
        // 功能报告 3-F3：恢复内容同步落 per-note 草稿兜底——恢复后首次保存失败（网络 5xx）时，
        // 重开该笔记仍能从草稿找回；写入失败则保留冲突稿兜底
        canDropConflict = writeStore(draftKey(uid, note.id), {
          noteId: note.id,
          title: conf.title || '',
          content: conf.content || '',
          tags: conf.tags || [],
          at: conf.at || Date.now(),
        });
      } else {
        // draftKey 已有内容：与冲突稿一致（已兜底）或为另一份（保留）——冲突稿已进编辑器，键可删
        canDropConflict = true;
      }
    } else {
      canDropConflict = true; // 明确点击「丢弃」：删除冲突稿副本
    }
    if (canDropConflict) dropKey(conflictKey(uid, note.id));
    return;
  }
  if (!d) return;
  // 功能报告 3-#2：标签也是用户内容——只改标签未保存的草稿同样提示恢复（旧实现比较不含标签，会静默丢弃）
  if (sameCopy(d, note)) { clearDraft(uid, note.id); return; }
  // 功能报告 3-F3：草稿时间早于服务器已确认版本（他端已保存更新版本）时不再无条件提示「比当前内容新」——
  // 旧实现无条件提示会诱导用旧稿覆盖服务器新版本；草稿保留不删（防丢），
  // 待其内容与服务器版本一致（打开时自动清）或被成功保存后自然清理
  const serverAt = new Date(note.updatedAt || 0).getTime() || 0;
  // 安全待修清单 F3（2026-12-07）/ 图中必修1（2026-12-07）：较早但内容不同的本地稿不再静默隐藏，
  // 且恢复弹窗三态——关闭保留草稿，明确「丢弃」才删除
  if (serverAt && d.at && d.at < serverAt) {
    const whenOld = d.at ? new Date(d.at).toLocaleString() : '';
    const res = await confirmDialog('检测到本笔记的本地草稿（' + whenOld + '），早于当前版本且内容不同——当前版本可能已在其他窗口保存。恢复这份草稿到编辑器？（关闭弹窗将保留该草稿）', '恢复草稿', { cancelLabel: '丢弃', dismissValue: 'dismissed' });
    if (res === 'dismissed') return;
    if (res === true) applyDraft(d); else clearDraft(uid, note.id);
    return;
  }
  const when2 = d.at ? new Date(d.at).toLocaleTimeString() : '';
  // 图中必修1：三态弹窗——关闭保留草稿，明确「丢弃」才删除
  const res = await confirmDialog('检测到本笔记未保存的本地草稿（' + when2 + '），比当前内容新。恢复到编辑器？（关闭弹窗将保留该草稿）', '恢复草稿', { cancelLabel: '丢弃', dismissValue: 'dismissed' });
  if (res === 'dismissed') return;
  if (res === true) applyDraft(d); else clearDraft(uid, note.id);
}

function applyDraft(d) {
  $('#titleInput').value = d.title || '';
  $('#contentInput').value = d.content || '';
  if (d.tags) $('#tagsInput').value = d.tags.join(', ');
  lastSrcSnapshot = d.content || ''; // 审查 F2：同步源码快照基线
  // 审查 A-3 修正：恢复后同步渲染层（Typora 式富文本）——否则编辑模式下渲染层仍是旧内容，
  // 点击/工具栏操作会经 syncFromRenderEdit 用旧 DOM 内容覆盖刚恢复的草稿
  if (mode === 'edit') renderEditFromTextarea(null);
  renderToc();
  state.dirty = true;
  state.editSeq++;
  updateSaveStatus();
  saveCurrent(); // 恢复后立即尝试落盘；失败时草稿保留
}

function updateSaveStatus() {
  const el = $('#saveStatus');
  el.className = 'save-status';
  if (!state.currentId) { el.textContent = ''; return; }
  if (state.saving) { el.textContent = '保存中…'; el.classList.add('saving'); }
  else if (state.dirty) { el.textContent = '未保存'; el.classList.add('dirty'); }
  else { el.textContent = state.lastSavedAt ? '已保存 ' + hm(state.lastSavedAt) : '已保存'; el.classList.add('saved'); }
}

/* ================= 新建 / 删除 ================= */

async function createNote() {
  if (state.review) { toast('复盘进行中，请先结束复盘', 'info'); return; }
  const fr = await flushSave(); // 新建前冲刷当前笔记，防 1s 防抖窗口内丢输入（P1-8）
  if (!fr.ok) { toast(fr.conflict ? '当前笔记在其他窗口被修改（你的修改已留本地草稿），请先切回该笔记处理后再新建' : '当前笔记保存失败，已留本地草稿；请稍后再新建', 'error'); return; } // 审查 A-3 + 同步自 server 版报告-2 F2：冲突时明确引导处理
  try {
    const note = unwrapNote(await api('/api/notes', { method: 'POST', body: { title: '', content: '', tags: [] } }));
    state.notes.push(note);
    sortNotes();
    renderNoteList();
    renderTags();
    await selectNote(note.id, { saveCurrent: false });
    $('#titleInput').focus();
  } catch (e) {
    toast('创建失败：' + e.message, 'error');
  }
}

async function deleteNote(id) {
  if (state.review) { toast('复盘进行中，请先结束复盘', 'info'); return; }
  const ok = await confirmDialog('删除这条笔记？笔记将移入回收站，可随时恢复（AI 总结一并保留）。', '删除');
  if (!ok) return;
  const fr = await flushSave(); // 冲刷防抖窗口内的输入，避免删除后 PUT 打在已删 id 上返回 404
  if (!fr.ok) { toast(fr.conflict ? '当前笔记在其他窗口被修改（你的修改已留本地草稿），请重新执行删除' : '当前笔记保存失败，请稍后再删除（已留本地草稿）', 'error'); return; } // 审查 A-3 + 同步自 server 版报告-2 F2
  try {
    await api('/api/notes/' + id, { method: 'DELETE' });
    state.notes = state.notes.filter((n) => n.id !== id);
    renderTags();
    if (state.currentId === id) {
      state.dirty = false;
      state.currentId = null;
      hideSummary();
      if (state.notes.length) {
        await selectNote(state.notes[0].id, { saveCurrent: false });
      } else {
        showEmpty();
        renderNoteList();
      }
    } else {
      renderNoteList();
    }
    toast('已删除', 'success', 1400);
  } catch (e) {
    toast('删除失败：' + e.message, 'error');
  }
}

/* ================= 编辑 / 源码切换（Typora 式所见即所得） =================
 * 编辑模式：显示渲染文档；点击任意位置进入覆盖式编辑（textarea 叠在渲染层上），
 *           输入实时刷新渲染层，失焦 / Esc 返回渲染视图。
 * 源码模式：直接编辑 Markdown 原文。
 */

let mode = 'edit';
let lastEditOffset = 0;      // 编辑光标源码偏移记忆（用于工具栏插入/模式切换）
let composing = false;        // 中文输入法组合中（组合期间不重建渲染）

/* ================= Typora 式渲染编辑核心 =================
 * 编辑模式：contenteditable（#renderEdit）直接显示渲染 HTML，所见即光标；
 * 每次输入立即反序列化为 Markdown（可逆），重建渲染并精确恢复光标。
 */

// renderEdit DOM → Markdown 文本 + 光标源码偏移（anchorNode/anchorOffset 来自 Selection）
function htmlToMarkdown(root, anchorNode, anchorOffset) {
  let md = '';
  let caretOffset = -1;
  let pendingBoundaryStart = -1; // 元素边界待定（遍历结束后按起/终解析）
  let pendingBoundaryEnd = false;
  let pendingBoundaryBlank = false; // 边界元素是空行占位（结束边界 = 自身终点 +1，不是文档末尾）
  const walk = (node, inList, inPre) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const start = md.length;
      md += node.textContent;
      // 光标只在首次命中时记录（必须遍历完整棵树，光标后的内容不能丢）
      if (caretOffset < 0 && anchorNode === node) {
        caretOffset = start + Math.min(anchorOffset || 0, node.textContent.length);
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    if (node.classList && node.classList.contains('md-blank')) {
      // 元素边界记录（光标在空行占位元素本身，如点击空白处）
      if (caretOffset < 0 && anchorNode === node) {
        pendingBoundaryStart = md.length;
        pendingBoundaryEnd = anchorOffset >= node.childNodes.length;
        pendingBoundaryBlank = true; // 空行元素：结束边界 = 自身终点（+1），不是文档末尾
      }
      // 空行占位：无内容 → 一个换行；用户输入了内容 → 合并到上一行（软换行，不产生段落空行）
      if (!node.textContent.trim()) { md += '\n'; return; }
      node.childNodes.forEach((c) => walk(c, inList, inPre));
      md += '\n'; // 补行尾（中段空行输入后与后续行分离，不粘行）
      return;
    }
    if (node.classList && node.classList.contains('md-source')) {
      // 元素边界记录（光标在源码块元素本身）
      if (caretOffset < 0 && anchorNode === node) {
        pendingBoundaryStart = md.length;
        pendingBoundaryEnd = anchorOffset >= node.childNodes.length;
      }
      // 延迟渲染的源码块：遍历子节点（保持光标跟踪），文本即源码片段（浏览器已解码实体）
      node.childNodes.forEach((c) => walk(c, inList, inPre));
      md += '\n'; // 补块尾行尾（源码切片已去尾换行，保证块边界在往返中不丢失）
      return;
    }
    if (caretOffset < 0 && anchorNode === node) {
      // 光标在元素边界：anchorOffset 0 → 元素起始；>= 子节点数 → 元素结束（遍历结束后解析）
      pendingBoundaryStart = md.length;
      pendingBoundaryEnd = anchorOffset >= node.childNodes.length;
      // 空元素（无子节点）：结束边界 = 自身起始（防止点击空块时光标被解析到文档末尾）
      pendingBoundaryBlank = node.childNodes.length === 0;
    }
    const tag = node.tagName;
    if (tag === 'H1' || tag === 'H2' || tag === 'H3' || tag === 'H4' || tag === 'H5' || tag === 'H6') {
      md += '#'.repeat(parseInt(tag[1], 10)) + ' ';
      // 空标题：光标直接映射到标记后（`# ` 之后），避免边界解析到文末或标记前
      if (caretOffset < 0 && anchorNode === node && !node.childNodes.length) caretOffset = md.length;
      node.childNodes.forEach((c) => walk(c, inList, inPre));
      md += '\n';
    } else if (tag === 'P') {
      node.childNodes.forEach((c) => walk(c, inList, inPre));
      md += '\n';
    } else if (tag === 'UL' || tag === 'OL') {
      const ol = tag === 'OL';
      node.childNodes.forEach((c) => walk(c, ol, inPre));
    } else if (tag === 'LI') {
      md += inList ? '1. ' : '- ';
      // 空列表项：光标直接映射到标记后（`- ` 之后），防止边界解析到文末或标记前
      if (caretOffset < 0 && anchorNode === node && !node.childNodes.length) caretOffset = md.length;
      node.childNodes.forEach((c) => walk(c, inList, inPre));
      md += '\n';
    } else if (tag === 'BLOCKQUOTE') {
      md += '> ';
      // 空引用：光标直接映射到标记后（`> ` 之后）
      if (caretOffset < 0 && anchorNode === node && !node.childNodes.length) caretOffset = md.length;
      node.childNodes.forEach((c) => walk(c, inList, inPre));
      md += '\n';
    } else if (tag === 'HR') {
      md += '---\n';
      // 分割线不可编辑：点击后光标映射到其后
      if (caretOffset < 0 && anchorNode === node) caretOffset = md.length;
    } else if (tag === 'IMG') {
      // 图片往返：与渲染正则字符数对称（![ + alt + ]( + src + ) = 5 + alt + src）
      md += '![' + (node.getAttribute('alt') || '') + '](' + (node.getAttribute('src') || '') + ')';
      if (caretOffset < 0 && anchorNode === node) caretOffset = md.length;
    } else if (tag === 'TABLE') {
      // 表格往返：表头行 + 分隔行（---） + 数据行；cell 内行内标记通过 walk 保留
      let headCells = [];
      const bodyRows = [];
      for (const c of node.childNodes) {
        if (c.nodeType !== Node.ELEMENT_NODE) continue;
        if (c.tagName === 'THEAD') {
          const tr = c.querySelector && c.querySelector('tr');
          if (tr) headCells = Array.from(tr.children).filter((x) => x.tagName === 'TH');
        } else if (c.tagName === 'TBODY') {
          Array.from(c.children).forEach((tr) => {
            if (tr.tagName === 'TR') bodyRows.push(Array.from(tr.children).filter((x) => x.tagName === 'TD'));
          });
        }
      }
      const cellMd = (cell) => {
        const before = md.length;
        cell.childNodes.forEach((cc) => walk(cc, inList, inPre));
        return md.slice(before);
      };
      const lineMd = (cells) => '| ' + cells.map(cellMd).join(' | ') + ' |';
      md += lineMd(headCells) + '\n';
      md += '| ' + headCells.map(() => '---').join(' | ') + ' |\n';
      bodyRows.forEach((r) => { md += lineMd(r) + '\n'; });
    } else if (tag === 'PRE') {
      // 语言标识还原（围栏相邻删除等场景下数据不丢）
      const lang = node.getAttribute && node.getAttribute('data-lang');
      md += '```' + (lang || '') + '\n';
      node.childNodes.forEach((c) => walk(c, inList, true));
      md += '\n```\n'; // 闭合围栏行尾（行结构完整，尾部由裁剪归一）
    } else if (tag === 'BR') {
      md += '\n';
    } else if (tag === 'DIV') {
      node.childNodes.forEach((c) => walk(c, inList, inPre));
      md += '\n';
    } else if (tag === 'STRONG') {
      md += '**';
      node.childNodes.forEach((c) => walk(c, inList, inPre));
      md += '**';
    } else if (tag === 'EM') {
      md += '*';
      node.childNodes.forEach((c) => walk(c, inList, inPre));
      md += '*';
    } else if (tag === 'CODE') {
      if (inPre) { node.childNodes.forEach((c) => walk(c, inList, true)); }
      else { md += '`'; node.childNodes.forEach((c) => walk(c, inList, inPre)); md += '`'; }
    } else if (tag === 'A') {
      md += '[';
      node.childNodes.forEach((c) => walk(c, inList, inPre));
      md += '](' + (node.getAttribute('href') || '') + ')';
    } else {
      node.childNodes.forEach((c) => walk(c, inList, inPre));
    }
  };
  root.childNodes.forEach((c) => walk(c, false, false));
  // 先裁掉最后一个结构终止换行（块尾行尾），元素边界解析必须用裁剪后的 md.length
  md = md.replace(/\n$/, '');
  // 元素边界（anchor 是元素节点）：anchorOffset 0 → 元素起始；否则 → 元素结束
  // 空行元素结束边界 = 空行起始（不 +1，防止落入下一块区间误归属，如图 2）
  if (caretOffset < 0 && pendingBoundaryStart >= 0) {
    caretOffset = pendingBoundaryEnd
      ? (pendingBoundaryBlank ? pendingBoundaryStart : md.length)
      : pendingBoundaryStart;
  }
  // 光标在根容器边界（如 selectNodeContents 后）：映射到文档末尾
  if (caretOffset < 0 && anchorNode === root) caretOffset = md.length;
  // 防御：偏移不得超过文档长度（元素边界解析可能越界）
  if (caretOffset > md.length) caretOffset = md.length;
  return { md, caretOffset };
}

// 源码偏移 → renderEdit DOM 位置（与 htmlToMarkdown 对称的偏移累计）
function locateOffset(root, targetOffset) {
  let acc = 0;
  let hit = null;
  let lastText = null;   // 兜底：最近的文本节点
  let lastEl = null;     // 兜底：最后遇到的元素节点（空行占位/空块等）
  const visit = (node, inList, inPre) => {
    if (hit) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const t = node.textContent;
      lastText = node;
      if (targetOffset >= acc && targetOffset <= acc + t.length) {
        hit = { node, offset: Math.min(targetOffset - acc, t.length) };
        return;
      }
      acc += t.length;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    lastEl = node;
    if (node.classList && node.classList.contains('md-blank')) {
      // 空行命中：光标定位到占位内（Enter 后落在新空行，可继续输入）
      if (targetOffset >= acc && targetOffset < acc + 1) {
        hit = { node, offset: 0 };
        return;
      }
      // 带内容（用户输入后合并为软换行）：按文本遍历，补行尾换行（与 htmlToMarkdown 对称）
      if (node.textContent.trim()) {
        for (const c of node.childNodes) visit(c, inList, inPre);
        acc += 1;
        return;
      }
      acc += 1;
      return;
    }
    if (node.classList && node.classList.contains('md-source')) {
      // 源码块：文本即源码片段，偏移对齐 data-off 后累计文本长度；补块尾行尾（与 htmlToMarkdown 对称）
      const base = parseInt(node.dataset.off, 10) || 0;
      acc = base; // 无条件对齐（防 acc>base 时漂移）
      for (const c of node.childNodes) visit(c, inList, inPre);
      acc += 1;
      return;
    }
    const tag = node.tagName;
    if (tag === 'H1' || tag === 'H2' || tag === 'H3' || tag === 'H4' || tag === 'H5' || tag === 'H6') {
      acc += parseInt(tag[1], 10) + 1;
      for (const c of node.childNodes) visit(c, inList, inPre);
      acc += 1;
    } else if (tag === 'P') {
      for (const c of node.childNodes) visit(c, inList, inPre);
      acc += 1;
    } else if (tag === 'UL' || tag === 'OL') {
      const ol = tag === 'OL';
      for (const c of node.childNodes) visit(c, ol, inPre);
    } else if (tag === 'LI') {
      acc += inList ? 3 : 2;
      for (const c of node.childNodes) visit(c, inList, inPre);
      acc += 1;
    } else if (tag === 'BLOCKQUOTE') {
      acc += 2;
      for (const c of node.childNodes) visit(c, inList, inPre);
      acc += 1;
    } else if (tag === 'HR') {
      acc += 4; // '---' + '\n'
    } else if (tag === 'IMG') {
      const alt = node.getAttribute('alt') || '';
      const src = node.getAttribute('src') || '';
      const len = 5 + alt.length + src.length; // 与 htmlToMarkdown 对称
      // 光标偏移落在图片语法区间内 → 命中图片元素本身（供渲染时替换为源码 span 编辑）
      if (targetOffset >= acc && targetOffset <= acc + len) {
        hit = { node, offset: 0 };
        return;
      }
      acc += len;
    } else if (tag === 'TABLE') {
      // 与 htmlToMarkdown 对称：表头行 + 分隔行 + 数据行；cell 内标记按 visit 累计
      let headCells = [];
      const bodyRows = [];
      for (const c of node.childNodes) {
        if (c.nodeType !== Node.ELEMENT_NODE) continue;
        if (c.tagName === 'THEAD') {
          const tr = c.querySelector && c.querySelector('tr');
          if (tr) headCells = Array.from(tr.children).filter((x) => x.tagName === 'TH');
        } else if (c.tagName === 'TBODY') {
          Array.from(c.children).forEach((tr) => {
            if (tr.tagName === 'TR') bodyRows.push(Array.from(tr.children).filter((x) => x.tagName === 'TD'));
          });
        }
      }
      const cellAcc = (cell) => {
        for (const cc of cell.childNodes) visit(cc, inList, inPre);
      };
      const lineAcc = (cells) => {
        acc += 2; // '| '
        for (let k = 0; k < cells.length; k++) {
          if (k > 0) acc += 3; // ' | '
          cellAcc(cells[k]);
        }
        acc += 2; // ' |'
        acc += 1; // '\n'
      };
      lineAcc(headCells);
      acc += 2 + headCells.length * 3 + Math.max(0, headCells.length - 1) * 3 + 2 + 1; // 分隔行 '| --- | --- |\n'
      bodyRows.forEach((r) => lineAcc(r));
    } else if (tag === 'PRE') {
      const lang = node.getAttribute && node.getAttribute('data-lang');
      acc += 4 + (lang ? lang.length : 0); // '```' + lang + '\n'
      for (const c of node.childNodes) visit(c, inList, true);
      acc += 5; // '\n```\n'
    } else if (tag === 'BR') {
      acc += 1;
    } else if (tag === 'DIV') {
      for (const c of node.childNodes) visit(c, inList, inPre);
      acc += 1;
    } else if (tag === 'STRONG') {
      acc += 2;
      for (const c of node.childNodes) visit(c, inList, inPre);
      acc += 2;
    } else if (tag === 'EM') {
      acc += 1;
      for (const c of node.childNodes) visit(c, inList, inPre);
      acc += 1;
    } else if (tag === 'CODE') {
      if (inPre) { for (const c of node.childNodes) visit(c, inList, true); }
      else { acc += 1; for (const c of node.childNodes) visit(c, inList, inPre); acc += 1; }
    } else if (tag === 'A') {
      acc += 1;
      for (const c of node.childNodes) visit(c, inList, inPre);
      acc += 2 + (node.getAttribute('href') || '').length + 1;
    } else {
      for (const c of node.childNodes) visit(c, inList, inPre);
    }
  };
  visit(root, false, false);
  // 未命中：偏移在文档末尾且最后元素为空内容（空行占位）时定位到该元素，否则兜底最近文本节点
  if (!hit && targetOffset >= acc && lastEl && !lastEl.textContent.trim()) {
    hit = { node: lastEl, offset: 0 };
  }
  if (!hit && lastText) hit = { node: lastText, offset: lastText.textContent.length };
  return hit; // 仍为 null → 调用方跳过恢复
}

// 编辑模式：contentInput → renderEdit 重建渲染 + 恢复光标（diff：内容未变不重建）
// 行内标记元素 → Markdown 源码（strong/em/code/a）
function inlineToSource(el) {
  const text = el.textContent;
  const tag = el.tagName;
  if (tag === 'STRONG') return '**' + text + '**';
  if (tag === 'EM') return '*' + text + '*';
  if (tag === 'CODE') return '`' + text + '`';
  if (tag === 'A') return '[' + text + '](' + (el.getAttribute('href') || '') + ')';
  if (tag === 'IMG') return '![' + (el.getAttribute('alt') || '') + '](' + (el.getAttribute('src') || '') + ')';
  return text;
}

function renderEditFromTextarea(offset) {
  const re = $('#renderEdit');
  if (!re || mode !== 'edit') return;
  const md = $('#contentInput').value;
  // 仅真正空文档才留空（纯空白内容不清零）；空文档由 CSS :empty 显示占位
  // 空白文档（含纯空白）不渲染占位，避免 empty-preview 文本进入正文；由 CSS :empty 显示占位
  let html = md.trim() === '' ? '' : renderMarkdown(md, { blankLines: true });
  // Typora 式延迟渲染：光标所在块显示 Markdown 源码（输入 #/** 时先看到字符），其他块保持渲染
  if (offset != null && md) {
    const tmp = document.createElement('div');
    tmp.innerHTML = html;
    const blocks = $$('[data-off]', tmp).sort((a, b) => (parseInt(a.dataset.off, 10) || 0) - (parseInt(b.dataset.off, 10) || 0));
    let start = -1;
    for (let i = 0; i < blocks.length; i++) {
      const off = parseInt(blocks[i].dataset.off, 10) || 0;
      const next = i + 1 < blocks.length ? (parseInt(blocks[i + 1].dataset.off, 10) || 0) : md.length;
      // 块归属含上界：光标在空行/块间空白时不归属任何块（不替换，保持渲染）
      if (off <= offset && offset < next) {
        // 光标在空行（前一字符与后一字符都是换行，或后无字符）→ 不归属
        const atBlank = offset > off && md[offset - 1] === '\n' && (md[offset] === '\n' || offset >= md.length);
        if (!atBlank) { start = off; break; }
      }
    }
    // 光标在文档末尾且末尾不是换行（紧贴最后块文本，如输入 '# ' 未回车时）：归属最后块显示源码
    if (start < 0 && offset >= md.length && !md.endsWith('\n') && blocks.length) {
      start = parseInt(blocks[blocks.length - 1].dataset.off, 10) || 0;
    }
    if (start >= 0) {
      let nextOff = md.length;
      for (const b of blocks) {
        const off = parseInt(b.dataset.off, 10) || 0;
        if (off > start) { nextOff = off; break; }
      }
      // 块源码（去掉尾部行尾换行，保持块内多行）
      const source = md.slice(start, nextOff).replace(/\n+$/, '');
      const target = tmp.querySelector('[data-off="' + start + '"]');
      if (target) {
        // Typora 机制：有标记块（标题/列表/引用/代码块/表格）整块显示源码；普通段落保持渲染
        const MARKED = ['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'BLOCKQUOTE', 'PRE', 'TABLE'];
        if (MARKED.includes(target.tagName)) {
          if (source !== '') {
            // 保留原标签（li/blockquote/pre/h 结构不破坏，浏览器不会把元素移出容器）
            target.className = 'md-source';
            target.setAttribute('data-off', String(start));
            target.textContent = source; // textContent 自动转义，浏览器解码后是原始 markdown 字符
          }
        } else if (target.tagName === 'P') {
          // 普通段落：保持渲染，仅光标所在的行内标记（strong/em/code/a/img）临时显示源码字符
          const caretNode = locateOffset(tmp, Math.max(0, Math.min(offset, md.length)));
          if (caretNode && caretNode.node) {
            let el = caretNode.node.nodeType === Node.TEXT_NODE ? caretNode.node.parentElement : caretNode.node;
            while (el && el !== target) {
              if (el.nodeType === Node.ELEMENT_NODE &&
                  (['STRONG', 'EM', 'CODE', 'A', 'IMG'].includes(el.tagName) ||
                   el.classList.contains('md-inline-src'))) break;
              el = el.parentElement;
            }
            if (el && el !== target &&
                (['STRONG', 'EM', 'CODE', 'A', 'IMG'].includes(el.tagName) ||
                 el.classList.contains('md-inline-src'))) {
              const span = document.createElement('span');
              span.className = 'md-inline-src';
              span.textContent = inlineToSource(el);
              el.replaceWith(span);
            }
          }
        }
      }
    }
    html = tmp.innerHTML;
  }
  const changed = re.innerHTML !== html;
  if (changed) re.innerHTML = html;
  // 仅重建后恢复光标；DOM 未变时保留用户当前 Selection
  if (changed && offset != null) {
    const target = locateOffset(re, Math.max(0, Math.min(offset, md.length)));
    const node = target ? target.node : re.firstChild;
    const off = target ? target.offset : 0;
    if (node) {
      try {
        const range = document.createRange();
        if (node.nodeType === Node.TEXT_NODE) {
          range.setStart(node, Math.min(off, node.textContent.length));
        } else {
          range.setStart(node, 0);
        }
        range.collapse(true);
        // innerHTML 替换导致 contenteditable 失焦：先 focus，再拿全新 Selection 设光标
        if (document.activeElement !== re) re.focus({ preventScroll: true });
        const freshSel = window.getSelection();
        freshSel.removeAllRanges();
        freshSel.addRange(range);
        node.scrollIntoView({ block: 'nearest', behavior: 'auto' });
      } catch (_) { /* 定位失败忽略 */ }
    }
  }
  buildToc();
}

// 编辑模式输入入口：renderEdit → 反序列化 → contentInput（触发保存）→ 重建渲染 + 恢复光标
let heavyRenderTimer = null; // 大文档降级：防抖合并重建

function syncFromRenderEdit() {
  const re = $('#renderEdit');
  if (!re || mode !== 'edit') return;
  const sel = window.getSelection();
  const anchorNode = sel && sel.rangeCount && sel.anchorNode ? sel.anchorNode : null;
  const anchorOffset = sel && sel.rangeCount ? sel.anchorOffset : 0;
  const { md, caretOffset } = htmlToMarkdown(re, anchorNode, anchorOffset);
  const ta = $('#contentInput');
  if (md !== ta.value) {
    const pos = Math.max(0, Math.min(caretOffset >= 0 ? caretOffset : md.length, md.length));
    recordUndo(ta.value, ta.selectionStart, true); // 用户连续输入合并为同一撤销单元
    setTaValue(ta, md, pos);
  } else if (caretOffset >= 0) {
    lastEditOffset = caretOffset;
    lastEditEnd = caretOffset;
  }
  // 大文档（>50KB）输入重建降级为 80ms 防抖，避免每键 200ms+ 卡顿
  if (ta.value.length > 50000) {
    if (heavyRenderTimer) clearTimeout(heavyRenderTimer);
    heavyRenderTimer = setTimeout(() => {
      heavyRenderTimer = null;
      renderEditFromTextarea(caretOffset >= 0 ? caretOffset : null);
    }, 80);
  } else {
    renderEditFromTextarea(caretOffset >= 0 ? caretOffset : null);
  }
}

function setMode(m) {
  if (m === mode) return; // 点已激活的 tab 无操作（防陈旧光标插入错位）
  mode = m;
  $$('.mode-btn').forEach((b) => {
    const active = b.dataset.mode === m;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', String(active));
  });
  if (m === 'source') {
    syncFromRenderEdit(); // 编辑内容同步到 textarea（保底，输入路径已同步）
    $('#editorArea').classList.add('source-mode');
  } else {
    $('#editorArea').classList.remove('source-mode');
    // 用 textarea 当前光标（源码模式移动过光标的情况）
    const ta = $('#contentInput');
    const pos = ta.selectionStart != null ? ta.selectionStart : lastEditOffset;
    renderEditFromTextarea(pos);
    lastEditOffset = pos;
  }
}

/* ================= 目录（TOC） ================= */

function buildToc() {
  // 统一用源码临时渲染提取标题（renderEdit 中光标块可能被替换为源码，不能直接取 DOM）
  const tmp = document.createElement('div');
  tmp.innerHTML = renderMarkdown($('#contentInput').value, { blankLines: true });
  const heads = $$('h1, h2, h3', tmp);
  // 签名守卫：标题结构未变不重建（大文档性能）
  const sig = heads.map((h) => h.tagName + h.dataset.off + '|' + h.textContent).join('\x01');
  if (sig === state.tocSig) return;
  state.tocSig = sig;
  state.toc = heads.map((h) => ({
    level: parseInt(h.tagName.slice(1), 10),
    text: h.textContent.trim(),
    off: h.dataset.off !== undefined ? parseInt(h.dataset.off, 10) || 0 : null,
  }));
  renderToc();
}

let lastTocSignature = ''; // TOC diff 守卫：内容未变不重建 DOM（防覆盖态首击死区与面板闪烁）

function renderToc() {
  const list = $('#tocList');
  if (!list) return;
  let html;
  if (!state.toc.length) {
    html = '<div class="toc-empty">暂无标题（使用 # 创建）</div>';
  } else {
    html = state.toc.map((t, i) =>
      '<button type="button" class="toc-item lv-' + t.level + '" data-toc-idx="' + i + '">' + esc(t.text) + '</button>'
    ).join('');
  }
  if (html === lastTocSignature) return; // 内容未变：不重建 innerHTML，保持已有按钮可点击
  lastTocSignature = html;
  list.innerHTML = html;
}

function toggleToc(force) {
  const panel = $('#tocPanel');
  const show = force !== undefined ? force : panel.classList.contains('hidden');
  panel.classList.toggle('hidden', !show);
  if (show) buildToc(); // 打开时刷新（标题可能已变）
}

function tocJump(idx) {
  const t = state.toc[idx];
  if (!t || t.off === null) return;
  const ta = $('#contentInput');
  if (mode === 'source') {
    // 源码模式：preview 不可见，直接定位 textarea 光标（跳转死区修复）
    ta.focus();
    ta.setSelectionRange(t.off, t.off);
    ta.scrollTop = Math.max(0, (t.off / Math.max(1, ta.value.length)) * ta.scrollHeight - 80);
    lastEditOffset = t.off;
    lastEditEnd = t.off;
    toggleToc(false);
    return;
  }
  const el = $('#renderEdit').querySelector('[data-off="' + t.off + '"]');
  if (!el) return;
  el.scrollIntoView({ block: 'start', behavior: 'auto' });
  // 编辑模式：光标跟随到标题处，可直接继续打字
  try {
    const range = document.createRange();
    range.setStart(el, 0);
    range.collapse(true);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    $('#renderEdit').focus();
  } catch (_) { /* ignore */ }
  lastEditOffset = t.off;
  lastEditEnd = t.off;
  toggleToc(false);
}

/* ================= Markdown 工具栏 ================= */

// 确保有可编辑的目标（编辑模式：把 renderEdit 光标/选区映射为 contentInput 的 selection）
function ensureCaretTarget() {
  const ta = $('#contentInput');
  if (mode === 'source') {
    ta.focus();
    return ta;
  }
  // 编辑模式：先同步 renderEdit → contentInput，再取光标/选区源码偏移（anchor+focus 双向）
  syncFromRenderEdit();
  const sel = window.getSelection();
  if (sel && sel.rangeCount) {
    const re = $('#renderEdit');
    const len = ta.value.length;
    // 全选（Selection 覆盖全部可见内容，含根级 anchor）→ 整篇选区（range.toString 不裁剪尾空白）
    const selText = sel && sel.rangeCount ? sel.getRangeAt(0).toString() : '';
    if (selText && selText.length >= (re.textContent || '').length && re.textContent) {
      ta.selectionStart = 0;
      ta.selectionEnd = len;
      lastEditOffset = 0;
      lastEditEnd = len;
      return ta;
    }
    const a = htmlToMarkdown(re, sel.anchorNode, sel.anchorOffset).caretOffset;
    const f = htmlToMarkdown(re, sel.focusNode, sel.focusOffset).caretOffset;
    const o1 = a >= 0 ? Math.min(a, len) : len;
    const o2 = f >= 0 ? Math.min(f, len) : len;
    ta.selectionStart = Math.min(o1, o2);
    ta.selectionEnd = Math.max(o1, o2);
    lastEditOffset = ta.selectionStart;
    lastEditEnd = ta.selectionEnd;
  } else {
    const pos = Math.max(0, Math.min(lastEditOffset, ta.value.length));
    ta.selectionStart = pos;
    ta.selectionEnd = pos;
  }
  return ta;
}

const MD_RULES = {
  bold:      { inline: true,  before: '**', after: '**', sel: '加粗文字' },
  italic:    { inline: true,  before: '*',  after: '*',  sel: '斜体文字' },
  h1:        { line: '# ' },
  h2:        { line: '## ' },
  h3:        { line: '### ' },
  ul:        { line: '- ' },
  ol:        { line: '1. ' },
  quote:     { line: '> ' },
  code:      { inline: true,  before: '`', after: '`', sel: '代码' },
  codeblock: { block: '```\n', blockEnd: '\n```' },
  link:      { inline: true,  before: '[', middle: '](https://', after: ')', sel: '链接文字', sel2: 'example.com' },
  image:     { inline: true,  before: '![', middle: '](https://', after: ')', sel: '图片说明', sel2: 'example.com/image.png' },
};

function toolbarInsert(md) {
  const ta = ensureCaretTarget();
  const v = ta.value;
  let start = ta.selectionStart != null ? ta.selectionStart : v.length;
  let end = ta.selectionEnd != null ? ta.selectionEnd : v.length;
  recordUndo(v, start, false); // 工具栏插入是结构操作，不合并

  // 分割线：始终独立成行
  if (md === 'hr') {
    const lineStart = v.lastIndexOf('\n', start - 1) + 1;
    const atLineStart = lineStart === start;
    const insertion = (atLineStart ? '' : '\n') + '---\n';
    ta.value = v.slice(0, start) + insertion + v.slice(end);
    ta.setSelectionRange(start + insertion.length, start + insertion.length);
    lastEditOffset = start + insertion.length;
    lastEditEnd = lastEditOffset;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    return;
  }

  const rule = MD_RULES[md];
  if (!rule) return;

  // 行级语法：光标所在行行首插入（若已存在该标记则移除，形成开关）
  // 标题切换：已有其他级别标题时，替换为新级别（而非叠加成 ## # 1）
  if (rule.line !== undefined) {
    const lineStart = v.lastIndexOf('\n', start - 1) + 1;
    const lineEnd = v.indexOf('\n', end);
    const lineEndPos = lineEnd === -1 ? v.length : lineEnd;
    let line = v.slice(lineStart, lineEndPos);
    const marker = rule.line;
    // 标题级别切换：先剥离已有标题标记（任意级别），再判断是否与新标记相同
    if (/^#{1,6}\s/.test(marker) && /^#{1,6}\s/.test(line)) {
      const stripped = line.replace(/^#{1,6}\s/, '');
      if (line.startsWith(marker)) {
        // 同级别：移除标记（关闭标题）
        line = stripped;
      } else {
        // 不同级别：替换为新的标题标记
        line = marker + stripped;
      }
    } else if (line.startsWith(marker)) {
      line = line.slice(marker.length);
    } else {
      line = marker + line;
    }
    ta.value = v.slice(0, lineStart) + line + v.slice(lineEndPos);
    // 光标定位到新行行末（不选中），用户可直接追加输入
    ta.setSelectionRange(lineStart + line.length, lineStart + line.length);
    lastEditOffset = ta.selectionStart;
    lastEditEnd = ta.selectionEnd;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    return;
  }

  // 整块包裹（代码块；光标不在行首时先换行，保证独立成行）
  if (rule.block !== undefined) {
    const selected = v.slice(start, end) || '代码';
    const lineStart2 = v.lastIndexOf('\n', start - 1) + 1;
    const needsBreak = start === end && start > 0 && lineStart2 < start && v.slice(lineStart2, start).trim() !== '';
    const lead = needsBreak ? '\n' : '';
    const insertion = lead + rule.block + selected + (rule.blockEnd || '');
    ta.value = v.slice(0, start) + insertion + v.slice(end);
    ta.setSelectionRange(start + lead.length + rule.block.length, start + lead.length + rule.block.length + selected.length);
    lastEditOffset = ta.selectionStart;
    lastEditEnd = ta.selectionEnd;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    return;
  }

  // 行内包裹
  const before = rule.before || '';
  const after = rule.after || '';
  const middle = rule.middle || '';
  const selText = v.slice(start, end) || (rule.sel || '文字');
  const tailText = rule.sel2 || '';
  const insertion = before + selText + middle + tailText + after;
  ta.value = v.slice(0, start) + insertion + v.slice(end);
  const selStart = start + before.length;
  const selEnd = selStart + selText.length;
  ta.setSelectionRange(selStart, selEnd);
  lastEditOffset = ta.selectionStart;
  lastEditEnd = ta.selectionEnd;
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}

/* ================= 导出 / 字符统计 ================= */

function downloadFile(filename, content, mime) {
  const blob = new Blob([content], { type: mime || 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 导出当前笔记为 .md 文件 */
async function exportNote() {
  const note = getNote(state.currentId);
  if (!note) { toast('请先选择一条笔记', 'info'); return; }
  const fr = await flushSave(); // 先保存未落盘内容，导出最新版
  if (!fr.ok) {
    // 审查 A-3 + 同步自 server 版报告-2 F2：冲突/失败分别明确告知
    const go = await confirmDialog(fr.conflict
      ? '保存时发现笔记已在其他窗口被修改（你的修改已留本地草稿）。导出的将是服务器当前版本，确认继续？'
      : '当前笔记保存失败，导出的将是已保存的版本（不含最新修改）。继续导出？', '继续导出');
    if (!go) return;
  }
  // 同步自 server 版报告-5 N12：编辑器基准版本与列表（最新数据）版本不一致时——
  // 屏幕显示与导出内容不同，必须明确告知，避免显示与导出悄悄不一致
  const ebNote = (state.editorBase && state.editorBase.noteId === note.id) ? state.editorBase.updatedAt : null;
  if (ebNote !== null && String(note.updatedAt || 0) !== String(ebNote)) {
    const go = await confirmDialog('该笔记已在其他设备更新，编辑器中显示的仍是较早版本。导出的将是最新内容（与你当前看到的正文不同）。继续导出？', '继续导出');
    if (!go) return;
  }
  const safeTitle = Array.from(String(note.title || '无标题').replace(/[\\/:*?"<>|]/g, '_')).slice(0, 60).join('') || '无标题'; // 同步自 server 版报告-1 F9：码点截断防孤立代理对
  const tags = (note.tags || []).length ? '\n\n标签：' + note.tags.join(', ') : '';
  downloadFile(safeTitle + '.md', (note.content || '') + tags + '\n');
  toast('已导出「' + (note.title || '无标题') + '」', 'success', 1600);
}

/** 导出全部笔记为一个 .md 文件 */
async function exportAllNotes() {
  if (!state.notes.length) { toast('暂无笔记可导出', 'info'); return; }
  const fr = await flushSave(); // 审查 A-3：导出全部前确认落盘，失败时明确告知
  if (!fr.ok) {
    const go = await confirmDialog('有笔记尚未保存成功，导出的将是已保存的版本（不含最新修改）。继续导出？', '继续导出');
    if (!go) return;
  }
  const sorted = state.notes.slice().sort((a, b) => noteTime(b) - noteTime(a));
  const md = sorted.map((n) => {
    const tags = (n.tags || []).length ? '\n\n标签：' + n.tags.join(', ') : '';
    return '# ' + (n.title || '无标题') + '\n\n' + (n.content || '') + tags;
  }).join('\n\n---\n\n');
  const d = new Date();
  const stamp = d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  downloadFile('全部笔记_' + stamp + '.md', md + '\n');
  toast('已导出 ' + sorted.length + ' 篇笔记', 'success', 1600);
}

/** 右下角字符/词/行统计（基于 contentInput 实时值，O(n) 轻量计算） */
function updateStats() {
  const el = $('#editorStatsCount');
  if (!el) return;
  const text = $('#contentInput').value || '';
  const chars = text.length;
  const lines = text ? text.split('\n').length : 0;
  // 词数：按空白与常见中英文标点切分（粗略统计，供参考）
  const words = text ? text.split(/[\s,，。!！?？;；:：'"“”\n\r]+/).filter(Boolean).length : 0;
  el.textContent = '字符 ' + chars + ' · 词 ' + words + ' · 行 ' + lines;
}

/* ================= AI 总结 ================= */

async function summarize() {
  if (state.summaryPendingId !== null || state.review) return;
  const targetId = state.currentId;
  const note = getNote(targetId);
  if (!note) return;
  const requestSeq = ++summaryRequestSeq;
  let prevSummary = note.summary || '';
  state.summaryPendingId = targetId;
  syncSummaryControls();
  try {
    // 两个生成入口共用同一确认与请求锁。
    if (note.summary) {
      const ok = await confirmDialog('此笔记已经总结，是否重新生成总结？', '重新生成');
      if (!ok) return;
    }
    if (requestSeq !== summaryRequestSeq || state.currentId !== targetId || state.review) return;
    const fr = await flushSave(); // 使用保存后的最新内容；保存失败时不提交旧内容给 AI。
    if (requestSeq !== summaryRequestSeq || state.currentId !== targetId || state.review || getNote(targetId) !== note) return;
    if (state.dirty) { toast('笔记尚未保存成功，请稍后再生成总结', 'info'); return; }
    // 同步自 server 版报告-1 F2：保存冲突知情确认（总结将基于服务器当前版本）
    if (fr && fr.conflict) {
      const go = await confirmDialog('保存时发现笔记已在其他窗口被修改（你的修改已留本地草稿）。本次总结将基于服务器当前版本，确认继续？', '继续总结');
      if (!go || requestSeq !== summaryRequestSeq || state.currentId !== targetId || state.review) return;
    }
    if (!note.content || !note.content.trim()) { toast('这条笔记还没有内容，先写点东西吧', 'info'); return; }
    prevSummary = note.summary || '';
    state.summaryGenerating = true;
    syncSummaryControls();
    const overLimit = (note.content || '').length > 12000; // 与后端 summarizeNote 的 MAX_NOTE_CHARS 上限一致
    $('#summaryBody').innerHTML = '<div class="loading-dots" aria-label="正在生成总结"><span></span><span></span><span></span></div>' +
      (overLimit ? '<div class="summary-stale">该笔记较长（' + (note.content || '').length + ' 字）：本次总结仅读取前 12000 字</div>' : '');
    showSummary($('#summarizeBtn'));
    const data = await api('/api/ai/summarize', { method: 'POST', body: { noteId: targetId } });
    if (requestSeq !== summaryRequestSeq || getNote(targetId) !== note) return;
    note.summary = data.summary || ''; // 同步本地状态（后端已持久化）
    if (data.summarizedAt) note.summarizedAt = data.summarizedAt; // F07：总结对应的正文版本时间
    // 审查 A-2 修正：不再把总结响应的 noteUpdatedAt 合入本地版本基线——总结在本地服务侧读取的
    // 可能是另一窗口已保存的新正文，推进本地基线会让旧正文的后续保存绕过 409 冲突检查，
    // 静默覆盖他窗口修改。基线保持本窗口上次保存的版本；若他窗口已更新，下次保存会正常走 409 冲突流程。
    if (requestSeq !== summaryRequestSeq || state.currentId !== targetId || state.review || getNote(targetId) !== note) return;
    // 用户已关闭或切换视图时，只更新内容与入口，不重新打开面板。
    $('#summaryBody').innerHTML = summaryStaleBadge(note) + renderMarkdown(data.summary || '（没有返回内容）');
  } catch (e) {
    if (requestSeq !== summaryRequestSeq || state.currentId !== targetId || state.review || getNote(targetId) !== note) return;
    // 生成失败：恢复旧总结（如有），避免 loading/错误态覆盖已保存内容
    if (prevSummary) {
      $('#summaryBody').innerHTML = renderMarkdown(prevSummary);
      toast('重新总结失败，已保留原总结：' + e.message, 'error');
    } else {
      $('#summaryBody').innerHTML = '<div class="error-box">总结失败：' + esc(e.message) + '</div>';
      if ($('#summaryPanel').classList.contains('hidden')) toast('总结失败：' + e.message, 'error');
    }
  } finally {
    if (requestSeq === summaryRequestSeq) {
      state.summaryPendingId = null;
      state.summaryGenerating = false;
      syncSummaryControls();
    }
  }
}

/* ================= 提问式复盘 =================
   状态机：idle → start 请求 → 答题中(第 qIndex 题) → 已作答(展示评判) → 下一题 / 结束 → 报告 → idle
   状态全部集中在 state.review，视图是它的投影。 */

function startReview() {
  if (state.review || $('#reviewBtn').disabled) return;
  if (!state.notes.length) { toast('还没有笔记，先写一篇吧', 'info'); return; }
  // 打开范围选择面板：默认显示全部笔记、全部勾选（与原流程“默认全选”一致）
  // 打开范围选择面板：审查 F6——默认不选任何笔记，由用户主动勾选（防筛选外/未注意的笔记被一起交给 AI）
  state.reviewSelect = {
    filterTag: '全部',
    picked: new Set(),
  };
  renderReviewSelectTags();
  renderReviewSelectList();
  updateReviewSelectFooter();
  $('#reviewSelectModal').classList.remove('hidden');
  $('#reviewSelectList').scrollTop = 0;
}

function closeReviewSelect() {
  $('#reviewSelectModal').classList.add('hidden');
  state.reviewSelect = null;
}

function reviewSelectVisibleNotes() {
  const f = state.reviewSelect.filterTag;
  if (f === '全部') return state.notes;
  if (f === '无标签') return state.notes.filter((n) => !(n.tags || []).length);
  return state.notes.filter((n) => (n.tags || []).includes(f));
}

function renderReviewSelectTags() {
  const counts = new Map();
  state.notes.forEach((n) => (n.tags || []).forEach((t) => counts.set(t, (counts.get(t) || 0) + 1)));
  const tags = Array.from(counts.keys()).sort((a, b) => a.localeCompare(b, 'zh'));
  const chips = [
    '<button class="tag-chip' + (state.reviewSelect.filterTag === '全部' ? ' active' : '') + '" type="button" data-tag="全部">全部 <span class="tag-count">' + state.notes.length + '</span></button>',
    ...tags.map((t) =>
      '<button class="tag-chip' + (state.reviewSelect.filterTag === t ? ' active' : '') + '" type="button" data-tag="' + esc(t) + '">' + esc(t) + ' <span class="tag-count">' + counts.get(t) + '</span></button>'
    ),
    '<button class="tag-chip' + (state.reviewSelect.filterTag === '无标签' ? ' active' : '') + '" type="button" data-tag="无标签">无标签 <span class="tag-count">' + state.notes.filter((n) => !(n.tags || []).length).length + '</span></button>',
  ];
  $('#reviewSelectTags').innerHTML = chips.join('');
}

function reviewSelectRow(note) {
  const picked = state.reviewSelect.picked.has(note.id);
  const title = (note.title || '').trim();
  const tagChips = (note.tags || []).slice(0, 3).map((t) => '<span class="note-tag">' + esc(t) + '</span>').join('');
  const more = (note.tags || []).length > 3 ? '<span class="note-tag">+' + ((note.tags || []).length - 3) + '</span>' : '';
  return '<div class="note-item review-select-item' + (picked ? ' picked' : '') + '" data-id="' + esc(note.id) + '">' +
    '<div class="note-item-main">' +
      '<div class="note-item-title">' + (title ? esc(title) : '<span class="untitled">无标题</span>') + '</div>' +
      '<div class="note-item-preview">' + esc(notePreview(note.content)) + '</div>' +
      '<div class="note-item-meta">' + esc(relTime(note.updatedAt)) + tagChips + more + '</div>' +
    '</div>' +
    '<span class="review-select-check' + (picked ? ' on' : '') + '" aria-hidden="true">' + (picked ? '✓' : '') + '</span>' +
  '</div>';
}

function renderReviewSelectList() {
  const rows = reviewSelectVisibleNotes().map(reviewSelectRow).join('');
  $('#reviewSelectList').innerHTML = rows || '<div class="list-empty">该筛选下没有笔记</div>';
}

function updateReviewSelectFooter() {
  const picked = state.notes.filter((n) => state.reviewSelect.picked.has(n.id));
  const chars = picked.reduce((s, n) => s + (n.content || '').length, 0);
  const over = chars > REVIEW_BUDGET;
  $('#reviewSelectStats').innerHTML = '已选 <b>' + picked.length + '</b> 篇 · 合计 <b>' + chars + '</b> 字' +
    (over ? '<span class="review-select-over">超出 ' + REVIEW_BUDGET + ' 字上限：请减少所选笔记或拆分长笔记</span>' : '');
  $('#reviewSelectStartBtn').disabled = !picked.length || over;
}

/** F04：阅读范围摘要文案（复盘头部常显） */
function readScopeText(included, totalChars) {
  if (!Array.isArray(included) || !included.length) return '';
  const read = included.reduce((s, x) => s + (x.chars || 0), 0);
  const parts = included.map((x) => '「' + x.title + '」' + x.chars + ' 字' + (x.truncated ? '（截断）' : ''));
  return 'AI 实际阅读 ' + read + ' / ' + (totalChars || read) + ' 字：' + parts.join('、');
}

async function startReviewFromSelect() {
  if (!state.reviewSelect) return;
  const pickedIds = Array.from(state.reviewSelect.picked);
  if (!pickedIds.length) { toast('请至少选择一篇笔记', 'error'); return; }
  const startBtn = $('#reviewSelectStartBtn');
  startBtn.disabled = true;
  startBtn.textContent = '⏳ 准备中…';
  try {
    const fr = await flushSave(); // 冲刷防抖窗口内的输入（F01），复盘基于最新内容
    if (!fr.ok) {
      // 同步自 server 版报告-2 F2：冲突场景单独告知（修改已留草稿，复盘基于服务器当前版本）
      const go = await confirmDialog(fr.conflict
        ? '保存时发现笔记已在其他窗口被修改（你的修改已留本地草稿）。复盘将基于服务器当前笔记版本，确认继续？'
        : '保存失败：复盘将基于已保存的笔记版本进行。仍要开始吗？', '仍要开始');
      if (!go) { startBtn.disabled = false; startBtn.textContent = '开始复盘'; return; }
    }
    const pickedNotes = pickedIds.map((id) => getNote(id)).filter(Boolean);
    const totalChars = pickedNotes.reduce((s, n) => s + (n.content || '').length, 0);
    if (totalChars > REVIEW_BUDGET) {
      toast('所选笔记总内容 ' + totalChars + ' 字，超出单轮复盘 ' + REVIEW_BUDGET + ' 字上限：请少选几篇，或将长笔记拆分', 'error', 5000);
      startBtn.disabled = false;
      startBtn.textContent = '开始复盘';
      return;
    }
    const data = await api('/api/ai/review/start', { method: 'POST', body: { noteIds: pickedIds } });
    closeReviewSelect();
    state.review = {
      sessionId: data.sessionId,
      question: data.question,
      qIndex: 1,
      total: data.total || null,
      correctCount: 0,
      answered: 0,
      done: false,
      nextQuestion: null,
      verdict: null,
      noteTitle: data.noteTitle || '无标题笔记',
      readInfo: readScopeText(data.included, data.totalChars),
    };
    state.report = null;
    openReviewView();
  } catch (e) {
    toast('开始复盘失败：' + e.message, 'error');
    startBtn.disabled = false;
    startBtn.textContent = '开始复盘';
  }
}

function openReviewView() {
  hideSummary();
  $('#editorView').classList.add('hidden');
  $('#emptyState').classList.add('hidden');
  $('#reviewView').classList.remove('hidden');
  $('#reviewReportStage').classList.add('hidden');
  $('#reviewQuestionStage').classList.remove('hidden');
  $('#summarizeBtn').disabled = true;
  $('#reviewBtn').disabled = true;
  syncSummaryControls();
  const note = getNote(state.currentId);
  const title = (state.review && state.review.noteTitle) || (note ? note.title : '') || '';
  $('#reviewNoteTitle').textContent = title ? '「' + title + '」' : '';
  $('#reviewReadScope').textContent = (state.review && state.review.readInfo) || '';
  renderReviewQuestion();
}

function renderReviewQuestion() {
  const r = state.review;
  $('#reviewQuestionCard').innerHTML =
    '<div class="review-q-label">问题 ' + r.qIndex + (r.total ? ' / ' + r.total : '') + '</div>' +
    '<div class="review-q-text">' + esc(r.question || '（无问题内容）') + '</div>';
  $('#reviewProgress').textContent = '第 ' + r.qIndex + (r.total ? ' / ' + r.total : '') + ' 题 · 已答对 ' + r.correctCount + ' 题';
  $('#reviewAnswerInput').value = '';
  $('#verdictArea').classList.add('hidden');
  $('#submitAnswerBtn').disabled = false;
  $('#reviewAnswerInput').focus();
}

async function submitAnswer() {
  const r = state.review;
  if (!r) return;
  const answer = $('#reviewAnswerInput').value.trim();
  if (!answer) { toast('请先输入你的回答', 'info'); return; }

  const btn = $('#submitAnswerBtn');
  btn.disabled = true;
  btn.textContent = '⏳ 评判中…';
  try {
    const data = await api('/api/ai/review/answer', {
      method: 'POST',
      body: { sessionId: r.sessionId, answer, expectedAsked: r.qIndex }, // 审查 F3：绑定题号，防响应丢失后重试错位计分
    });
    r.answered++;
    r.verdict = data.verdict || {};
    if (r.verdict.correct === 'yes') r.correctCount++;
    r.done = !!data.done;
    r.nextQuestion = data.nextQuestion || null;
    if (data.stats) {
      // 后端实际返回 {yes,partial,no}；契约描述为 {correct}，两种都兼容
      if (typeof data.stats.yes === 'number') r.correctCount = data.stats.yes;
      else if (typeof data.stats.correct === 'number') r.correctCount = data.stats.correct;
    }
    showVerdict(data);
  } catch (e) {
    if (e && e.status === 409 && e.data && e.data.reason === 'stale-question') {
      // 审查 F3：重试撞上已推进的会话——对账到服务端当前题目，不把同一回答错位计分
      toast('题目已更新：已为你同步服务端的当前题目', 'info', 4000);
      try {
        await syncReviewFromServer();
      } finally {
        btn.disabled = false;
        btn.textContent = '提交回答';
      }
      return;
    }
    if (e && e.status === 400 && /本轮复盘已结束/.test(e.message || '')) {
      // 审查 P-4：最后一题响应丢失后的重试——会话已 done，对账补生成报告（而非卡在报错）
      toast('该轮复盘已完成：已为你生成复盘报告', 'info', 4000);
      try {
        await syncReviewFromServer();
      } finally {
        btn.disabled = false;
        btn.textContent = '提交回答';
      }
      return;
    }
    toast('提交失败：' + e.message, 'error');
    btn.disabled = false;
    btn.textContent = '提交回答';
  }
}

// 审查 F3：从服务端对账当前会话状态（done → 补生成报告；未 done → 刷新题面）
async function syncReviewFromServer() {
  const r = state.review;
  if (!r) return;
  try {
    const data = await api('/api/ai/review/active', { method: 'POST', body: {} });
    const s = (data.sessions || []).find((x) => x.sessionId === r.sessionId);
    if (!s) { toast('复盘会话已结束，请重新开始', 'info', 4000); return; }
    if (s.done) {
      await endReview(true);
      return;
    }
    r.qIndex = s.askedCount || 1;
    r.total = s.questions || r.total;
    r.correctCount = (s.stats && s.stats.yes) || 0;
    r.question = s.nextQuestion || '（无问题内容）';
    r.answer = '';
    r.verdict = null;
    renderReviewQuestion();
  } catch (e) {
    toast('同步失败：' + e.message, 'error');
  }
}

function showVerdict(data) {
  const v = state.review.verdict || {};
  const map = {
    yes: { label: '✅ 回答正确', cls: 'yes' },
    partial: { label: '⚠️ 部分正确', cls: 'partial' },
    no: { label: '❌ 回答不对', cls: 'no' },
  };
  const m = map[v.correct] || map.no;
  $('#verdictBadge').className = 'verdict-badge ' + m.cls;
  $('#verdictBadge').textContent = m.label;

  $('#verdictComment').innerHTML = renderMarkdown(v.comment || '（没有评语）');

  let ref = v.reference || '';
  if (Array.isArray(ref)) ref = ref.join('\n\n');
  $('#referenceBody').innerHTML = ref ? renderMarkdown(ref) : '<p class="muted">（无参考要点）</p>';
  $('#referenceBody').classList.add('hidden');
  $('#referenceToggle').textContent = '📎 参考要点（引用笔记原文）';

  $('#verdictArea').classList.remove('hidden');
  $('#submitAnswerBtn').disabled = true;
  $('#submitAnswerBtn').textContent = '提交回答';

  const r = state.review;
  $('#reviewProgress').textContent = '第 ' + r.qIndex + (r.total ? ' / ' + r.total : '') + ' 题 · 已答对 ' + r.correctCount + ' 题';
  if (r.done) {
    $('#showReportBtn').classList.remove('hidden');
    $('#nextQuestionBtn').classList.add('hidden');
  } else {
    $('#showReportBtn').classList.add('hidden');
    $('#nextQuestionBtn').classList.remove('hidden');
  }
}

function nextQuestion() {
  const r = state.review;
  if (!r) return;
  if (r.nextQuestion) { r.question = r.nextQuestion; r.qIndex++; }
  r.nextQuestion = null;
  r.verdict = null;
  renderReviewQuestion();
}

/** 功能报告 3-#6：恢复提示的「已关闭」记录（本机只记录用户关闭过哪些会话的提示，防重复打扰；随会话 24h TTL 过期清理） */
function readResumeDismissed() {
  const d = readStore(RV_KEY);
  return (d && typeof d === 'object' && !Array.isArray(d)) ? d : {};
}
function dismissResumePrompt(sessionId) {
  const d = readResumeDismissed();
  const now = Date.now();
  d[sessionId] = now;
  for (const k of Object.keys(d)) {
    if (typeof d[k] !== 'number' || now - d[k] > 24 * 60 * 60 * 1000) delete d[k];
  }
  writeStore(RV_KEY, d);
}
/** F03 / 功能报告 3-F6b：恢复未完成复盘——从服务端活跃会话列表应用（不再依赖本机开局标记，多局都能找回） */
function applyResumeSession(s) {
  if (s.done) {
    state.review = {
      sessionId: s.sessionId,
      question: '',
      qIndex: s.askedCount || 1,
      total: s.questions || null,
      correctCount: (s.stats && s.stats.yes) || 0,
      answered: s.answered || 0,
      done: true,
      nextQuestion: null,
      verdict: null,
      noteTitle: s.noteTitle || '',
      readInfo: readScopeText(s.included, s.totalChars),
    };
    openReviewView();
    return endReview(true);
  }
  state.review = {
    sessionId: s.sessionId,
    question: s.nextQuestion || '（无问题内容）',
    qIndex: s.askedCount || 1,
    total: s.questions || null,
    correctCount: (s.stats && s.stats.yes) || 0,
    answered: s.answered || 0,
    done: false,
    nextQuestion: null,
    verdict: null,
    noteTitle: s.noteTitle || '',
    readInfo: readScopeText(s.included, s.totalChars),
  };
  state.report = null;
  openReviewView();
  return null;
}

async function maybeResumeReview() {
  if (state.review) return;
  if (!$('#confirmDialog').classList.contains('hidden')) return; // 已有弹窗在先，不打断
  let data;
  try {
    data = await api('/api/ai/review/active', { method: 'POST', body: {} });
  } catch (_) { return; } // 接口不可用：静默跳过，不打扰
  const dismissed = readResumeDismissed();
  const list = (data.sessions || []).filter((x) => x && x.sessionId && !dismissed[x.sessionId]);
  if (!list.length) return;
  const s = list[0]; // 服务端按最近更新在前排序：一次只提示最近的一局，其余随下次进入再提示
  let go;
  if (s.done) {
    go = await confirmDialog('有上次复盘「' + (s.noteTitle || '无标题笔记') + '」已完成答题但未生成报告。现在生成复盘报告？', '生成报告');
  } else {
    go = await confirmDialog('有未完成的复盘「' + (s.noteTitle || '无标题笔记') + '」（已答 ' + (s.answered || 0) + ' 题，24 小时内有效）。继续这次复盘？', '继续复盘');
  }
  if (!go || state.review) { dismissResumePrompt(s.sessionId); return; }
  await applyResumeSession(s);
}

/** 功能报告 3-F6b：设置 → 复盘历史页顶部的「进行中的复盘」主动入口——取消自动提示后仍可主动找回 */
async function renderActiveReviews() {
  const box = $('#activeReviewBox');
  if (!box) return;
  let data;
  try {
    data = await api('/api/ai/review/active', { method: 'POST', body: {} });
  } catch (_) { box.classList.add('hidden'); return; }
  const list = (data.sessions || []).filter((x) => x && x.sessionId);
  if (!list.length) { box.innerHTML = ''; box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  box.innerHTML = '<div class="active-review-head">进行中的复盘（24 小时内有效）</div>' + list.map((s) =>
    '<div class="active-review-row">' +
      '<span class="active-review-name">「' + esc(s.noteTitle || '无标题') + '」</span>' +
      '<span class="active-review-meta">已答 ' + (s.answered || 0) + ' 题' + (s.done ? ' · 待生成报告' : '') + '</span>' +
      '<button type="button" class="btn" data-ar-resume="' + esc(s.sessionId) + '">' + (s.done ? '生成报告' : '继续') + '</button>' +
      '<button type="button" class="btn danger-ghost" data-ar-abandon="' + esc(s.sessionId) + '">放弃</button>' +
    '</div>'
  ).join('');
  $$('#activeReviewBox [data-ar-resume]').forEach((btn) => btn.addEventListener('click', () => resumeFromActive(btn.dataset.arResume)));
  $$('#activeReviewBox [data-ar-abandon]').forEach((btn) => btn.addEventListener('click', () => abandonFromActive(btn.dataset.arAbandon)));
}

let resumeSeq = 0;
async function resumeFromActive(sessionId) {
  if (state.review) { toast('当前已有复盘进行中，请先结束或放弃', 'info'); return; }
  const seq = ++resumeSeq;
  let data;
  try {
    data = await api('/api/ai/review/active', { method: 'POST', body: {} });
  } catch (e) { toast('加载失败：' + e.message, 'error'); return; }
  // 安全待修清单 F6（2026-12-07）：连续选择两局时只打开最后一次选择——
  // 先选一局的迟到响应到此作废（seq 已被更新），不再把页面切回先选的一局；
  // 等待期间其他入口已开始复盘时同样不覆盖
  if (seq !== resumeSeq || state.review) return;
  const s = (data.sessions || []).find((x) => x.sessionId === sessionId);
  if (!s) { toast('该复盘已不存在或已过期', 'info'); renderActiveReviews(); return; }
  applyResumeSession(s);
  closeSettings();
}

async function abandonFromActive(sessionId) {
  const ok2 = await confirmDialog('放弃这次复盘？已答题目将计入复盘历史（标记为「已放弃」），无法继续作答。', '放弃');
  if (!ok2) return;
  try {
    await api('/api/ai/review/abandon', { method: 'POST', body: { sessionId } });
    toast('已放弃，已计入复盘历史', 'success', 2400);
  } catch (e) {
    toast('放弃失败：' + e.message, 'error');
    return;
  }
  renderActiveReviews();
  // 功能报告 3-F6：放弃成功后同步——被放弃的是当前正在答的这一局时退出题面（防止关掉设置
  // 后回到已失效会话）；历史列表立即刷新，归档记录即刻可见
  if (state.review && state.review.sessionId === sessionId) closeReviewView();
  loadReviewHistory();
}

/** F03：放弃复盘（计入历史并标记「已放弃」，不生成 AI 报告，不可续答） */
async function abandonReview() {
  const r = state.review;
  if (!r) return;
  const ok = await confirmDialog('放弃本次复盘？已答 ' + r.answered + ' 题将计入复盘历史（标记为「已放弃」），未答题目不再作答，且本会话无法继续。', '放弃');
  if (!ok) return;
  try {
    await api('/api/ai/review/abandon', { method: 'POST', body: { sessionId: r.sessionId } });
    toast('已放弃，已计入复盘历史', 'success', 2400);
  } catch (e) {
    toast('放弃失败：' + e.message, 'error');
    return;
  }
  closeReviewView();
}

/** 结束复盘：showReport=true 展示报告；false 仅静默结束会话 */
async function endReview(showReport) {
  const r = state.review;
  if (!r) return;
  const btn = $('#endReviewBtn');
  btn.disabled = true;
  btn.textContent = '⏳ 生成报告中…';
  try {
    const data = await api('/api/ai/review/end', { method: 'POST', body: { sessionId: r.sessionId } });
    // 兼容两种形态：契约 {report:{...}} 与后端直接返回 report 对象
    state.report = (data && data.report) || data || {};
    // 审查 P-2b：历史写入失败时服务端保留了 done 会话——保留「继续上次复盘」入口，
    // 用户清理旧记录腾出配额后可重新生成报告；成功则照旧清除标记
    if (state.report.historySaved === false) {
      // 审查 P-2：历史写入失败时服务端保留了活跃会话（done 状态）——重新打开页面会从活跃列表提示补报告（功能报告 3-#6）
      toast('复盘记录保存失败：本局已保留，重新打开页面会收到生成报告提示', 'error', 6000);
    }
    if (showReport) {
      showReportView();
    } else {
      closeReviewView();
      toast('已结束复盘', 'success', 1500);
    }
  } catch (e) {
    toast('结束复盘失败：' + e.message, 'error');
    if (showReport) closeReviewView(); // 拿不到报告，别把用户困在复盘页
  } finally {
    btn.disabled = false;
    btn.textContent = '结束复盘';
  }
}

function showReportView() {
  try {
    const rep = state.report || {};
    const fallbackTotal = state.review ? state.review.answered : 0;
    $('#reportTotal').textContent = rep.total != null ? rep.total : fallbackTotal;
    $('#reportCorrect').textContent = rep.correct != null ? rep.correct : 0;
    $('#reportPartial').textContent = rep.partial != null ? rep.partial : 0;
    $('#reportWrong').textContent = rep.wrong != null ? rep.wrong : 0;
    const statBox = $('#reportStats');
    if (statBox) statBox.querySelectorAll('.stat-card.extra').forEach((x) => x.remove());
    if (rep.unanswered > 0 && statBox) {
      statBox.insertAdjacentHTML('beforeend', '<div class="stat-card extra"><div class="num">' + rep.unanswered + '</div><div class="label">未作答</div></div>');
    }
    if (rep.abandoned && statBox) {
      statBox.insertAdjacentHTML('beforeend', '<div class="stat-card extra"><div class="num">—</div><div class="label">已放弃</div></div>');
    }

    const weak = rep.weakTopics || [];
    $('#weakTopicsBox').innerHTML = weak.length
      ? weak.map((w) => '<span class="chip">' + esc(w) + '</span>').join('')
      : '<span class="muted">暂无薄弱点，继续保持！</span>';

    // 兼容字符串与数组两种形态（后端返回数组；旧缓存可能为字符串）
    const sug = Array.isArray(rep.suggestions)
      ? rep.suggestions
      : String(rep.suggestions || '').split('\n').map((s) => s.trim()).filter(Boolean);
    $('#suggestionsList').innerHTML = sug.length
      ? sug.map((s) => '<li>' + esc(s) + '</li>').join('')
      : '<li class="muted">暂无建议</li>';

    $('#reviewQuestionStage').classList.add('hidden');
    $('#reviewReportStage').classList.remove('hidden');
  } catch (e) {
    console.error('复盘报告渲染失败', e);
    closeReviewView(); // 渲染失败强制退出复盘视图，避免困住用户
    toast('复盘报告渲染失败，已退出复盘', 'error');
  }
}

async function requestCloseReview() {
  if ($('#endReviewBtn').disabled) return;
  if (state.report || !state.review) { closeReviewView(); return; }
  const r = state.review;
  if (r.answered > 0) {
    const ok = await confirmDialog('当前已答 ' + r.answered + ' 题，结束并关闭复盘？', '结束');
    if (!ok) return;
  }
  await endReview(false);
}

function closeReviewView() {
  $('#reviewView').classList.add('hidden');
  $('#reviewQuestionStage').classList.remove('hidden');
  $('#reviewReportStage').classList.add('hidden');
  state.review = null;
  state.report = null;
  if (getNote(state.currentId)) showEditor(); else showEmpty();
  renderNoteList();
}

/* ================= 设置 ================= */

let settingsReturnFocus = null;

function closeActionMenus(restoreFocus = false) {
  ['noteActionsMenu', 'tagFilter', 'densityMenu'].forEach((id) => {
    const menu = $('#' + id);
    if (!menu || !menu.open) return;
    const containedFocus = menu.contains(document.activeElement);
    menu.open = false;
    if (restoreFocus && containedFocus) menu.querySelector('summary')?.focus();
  });
}

async function openSettings(tab = 'api') {
  if (!['api', 'history', 'trash', 'guide'].includes(tab)) tab = 'api';
  settingsReturnFocus = document.activeElement;
  closeActionMenus();
  if (window.matchMedia('(max-width: 768px)').matches) toggleSidebar(false);
  state.clearKey = false;
  $('#clearKeyBtn').disabled = false;
  $('#settingsModal').classList.remove('hidden');
  switchSettingsTab(tab);
  $('#closeSettingsBtn').focus({ preventScroll: true });

  const saveBtn = $('#saveSettingsBtn');
  saveBtn.disabled = true;
  saveBtn.textContent = '⏳ 加载中…';
  try {
    const [settings, providersData] = await Promise.all([
      api('/api/settings'),
      api('/api/providers'),
    ]);
    state.settings = settings;
    // 兼容两种形态：契约 [{...}] 与后端实际 {providers:[...]}
    state.providers = Array.isArray(providersData) ? providersData : (providersData && providersData.providers) || [];

    const sel = $('#providerSelect');
    sel.innerHTML = state.providers.length
      ? state.providers.map((p) =>
          '<option value="' + esc(p.id) + '" title="' + esc(p.note || '') + '">' + esc(p.name) + '</option>'
        ).join('')
      : '<option value="">（无可用提供商）</option>';
    sel.value = settings.provider || (state.providers[0] && state.providers[0].id) || '';

    $('#baseURLInput').value = settings.baseURL || '';
    $('#modelInput').value = settings.model || '';

    const hasKey = !!settings.hasKey;
    $('#apiKeyInput').value = '';
    $('#apiKeyInput').placeholder = hasKey ? '已配置（留空则不修改）' : 'sk-…';
    $('#clearKeyBtn').classList.toggle('hidden', !hasKey);
    state.lastProvider = settings.provider || ''; // 初始化 provider 切换基线
    state.formCache = { baseURL: '', model: '' };
    // F05：初始化只回填已保存值，不触发 onProviderChange——预设覆盖仅在用户真实切换服务商时发生
  } catch (e) {
    toast('加载设置失败：' + e.message, 'error');
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = '保存';
  }
}

/* ================= 使用说明 ================= */

// 内置默认说明在服务端（server.js 的 DEFAULT_GUIDE）：管理员未自定义时接口直接返回它，
// 编辑器预填、用户端展示同源，前端不做第二份默认文案
async function loadGuide() {
  const box = $('#guideContent');
  box.innerHTML = '<div class="guide-loading">加载中…</div>';
  try {
    const data = await api('/api/guide');
    box.innerHTML = renderMarkdown(data.content || ''); // 复用笔记渲染管线（片段级 esc 转义）
  } catch (e) {
    box.innerHTML = '<div class="guide-loading">加载失败：' + esc(e.message) + '</div>';
  }
}

function closeSettings() {
  $('#settingsModal').classList.add('hidden');
  state.clearKey = false;
  $('#apiKeyInput').value = '';
  // 关闭时重置各 Tab 视图状态；下次按入口选择对应页面。
  state.history = null;
  state.historyDetail = null;
  state.trash = null;
  $('#historyDetail').classList.add('hidden');
  $('#historyList').classList.remove('hidden');
  if (settingsReturnFocus && settingsReturnFocus.isConnected) {
    const closedMenu = settingsReturnFocus.closest('details:not([open])');
    const hiddenSidebar = settingsReturnFocus.closest('#sidebar') && window.matchMedia('(max-width: 768px)').matches && !$('#sidebar').classList.contains('open');
    const target = hiddenSidebar ? $('#menuBtn') : (closedMenu ? closedMenu.querySelector('summary') : settingsReturnFocus);
    if (target) target.focus({ preventScroll: true });
  }
}

/* ================= 设置 Tab 切换（API 设置 / 复盘历史记录） ================= */

function switchSettingsTab(tab) {
  const isApi = tab === 'api';
  const titles = { api: 'AI 设置', history: '复盘历史', trash: '回收站', guide: '使用说明' };
  $('#settingsTitle').textContent = titles[tab] || '设置';
  $$('.settings-tab').forEach((b) => {
    const active = b.dataset.tab === tab;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', String(active));
  });
  $('#apiSettingsPanel').classList.toggle('hidden', !isApi);
  $('#historyPanel').classList.toggle('hidden', tab !== 'history');
  $('#trashPanel').classList.toggle('hidden', tab !== 'trash');
  $('#guidePanel').classList.toggle('hidden', tab !== 'guide');
  // footer 按钮：仅 API Tab 显示 测试连接/保存；取消（关闭弹窗）始终可用
  $('#testConnBtn').classList.toggle('hidden', !isApi);
  $('#saveSettingsBtn').classList.toggle('hidden', !isApi);
  if (isApi) {
    $('#historyDetail').classList.add('hidden');
    $('#historyList').classList.remove('hidden');
  } else if (tab === 'history') {
    loadReviewHistory(); // 切到历史 Tab 时懒加载列表
    renderActiveReviews(); // 功能报告 3-F6b：历史页打开时刷新「进行中的复盘」主动入口
  } else if (tab === 'trash') {
    loadTrashItems(); // 切到回收站 Tab 时懒加载列表
  } else if (tab === 'guide') {
    loadGuide(); // 每次切到说明 Tab 都重新拉取，保证与最新内容一致
  }
}

/* ================= 复盘历史记录 ================= */

let historyRenderSeq = 0; // 历史列表渲染序列号（防异步竞态：旧响应不覆盖新列表）

async function loadReviewHistory() {
  const listEl = $('#historyList');
  const seq = ++historyRenderSeq;
  listEl.innerHTML = '<div class="history-empty">加载中…</div>';
  try {
    const data = await api('/api/review-history');
    if (seq !== historyRenderSeq) return; // 已被更新的请求覆盖
    state.history = data.history || [];
    renderHistoryList();
  } catch (e) {
    if (seq !== historyRenderSeq) return;
    listEl.innerHTML = '<div class="history-empty">加载失败：' + esc(e.message) + '</div>';
  }
}

function renderHistoryList() {
  const listEl = $('#historyList');
  const items = state.history || [];
  if (!items.length) {
    listEl.innerHTML = '<div class="history-empty">暂无复盘记录<br>完成一次复盘后，报告会自动保存在这里</div>';
    return;
  }
  listEl.innerHTML = items.map((h, i) => {
    const d = new Date(h.finishedAt);
    const timeStr = isNaN(d.getTime()) ? '' : d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    const accCls = h.accuracy >= 80 ? 'good' : (h.accuracy >= 50 ? 'mid' : 'bad');
    return '<button type="button" class="history-item" data-idx="' + i + '">' +
      '<div class="history-item-head">' +
        '<span class="history-item-title">' + esc(h.noteTitle || '无标题笔记') + '</span>' +
        '<span class="history-item-time">' + esc(timeStr) + '</span>' +
      '</div>' +
      '<div class="history-item-meta">共 ' + (h.total || 0) + ' 题 · 对 ' + (h.correct || 0) + ' · 部分对 ' + (h.partial || 0) + ' · 错 ' + (h.wrong || 0) + '</div>' +
      '<div class="history-item-acc ' + accCls + '">正确率 ' + (h.accuracy || 0) + '%</div>' +
    '</button>';
  }).join('');
  $$('.history-item', listEl).forEach((b) => {
    b.addEventListener('click', () => showHistoryDetail(parseInt(b.dataset.idx, 10)));
  });
}

function showHistoryDetail(idx) {
  const items = state.history || [];
  const h = items[idx];
  if (!h) return;
  state.historyDetail = h;
  $('#historyList').classList.add('hidden');
  $('#historyDetail').classList.remove('hidden');

  const accCls = h.accuracy >= 80 ? 'good' : (h.accuracy >= 50 ? 'mid' : 'bad');
  const weak = Array.isArray(h.weakTopics) ? h.weakTopics : [];
  const sug = Array.isArray(h.suggestions) ? h.suggestions : [];
  const d = new Date(h.finishedAt);
  const timeStr = isNaN(d.getTime()) ? '' : d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());

  $('#historyDetailBody').innerHTML =
    '<div class="history-detail-title">' + esc(h.noteTitle || '无标题笔记') + '</div>' +
    '<div class="history-detail-time">' + esc(timeStr) + '</div>' +
    '<div class="history-stats">' +
      '<div class="history-stat"><span class="num">' + (h.total || 0) + '</span><span class="lbl">总题数</span></div>' +
      '<div class="history-stat good"><span class="num">' + (h.correct || 0) + '</span><span class="lbl">✅ 正确</span></div>' +
      '<div class="history-stat partial"><span class="num">' + (h.partial || 0) + '</span><span class="lbl">⚠️ 部分</span></div>' +
      '<div class="history-stat bad"><span class="num">' + (h.wrong || 0) + '</span><span class="lbl">❌ 错误</span></div>' +
      (h.unanswered > 0 ? '<div class="history-stat"><span class="num">' + h.unanswered + '</span><span class="lbl">未作答</span></div>' : '') +
      (h.abandoned ? '<div class="history-stat"><span class="num">—</span><span class="lbl">已放弃</span></div>' : '') +
      '<div class="history-stat ' + accCls + '"><span class="num">' + (h.accuracy || 0) + '%</span><span class="lbl">正确率</span></div>' +
    '</div>' +
    '<div class="history-section"><div class="history-section-title">薄弱点</div>' +
      (weak.length ? weak.map((w) => '<div class="history-chip">' + esc(w) + '</div>').join('') : '<div class="muted">暂无薄弱点，继续保持！</div>') +
    '</div>' +
    // 答题详情（错题回看）：每题展示问题/回答/评判/原文引用
    (h.qa && h.qa.length ? '<div class="history-section"><div class="history-section-title">答题详情（共 ' + h.qa.length + ' 题）</div>' +
      h.qa.map((q, qi) => {
        const vLabel = q.verdict === 'yes' ? '✅ 正确' : (q.verdict === 'partial' ? '⚠️ 部分正确' : (q.verdict === 'no' ? '❌ 错误' : '· 未作答'));
        const vCls = q.verdict === 'yes' ? 'yes' : (q.verdict === 'partial' ? 'partial' : (q.verdict === 'no' ? 'no' : 'muted'));
        return '<div class="qa-item"><div class="qa-head"><span class="qa-num">第 ' + (qi + 1) + ' 题</span><span class="qa-verdict ' + vCls + '">' + vLabel + '</span></div>' +
          '<div class="qa-field"><span class="qa-label">问题</span>' + esc(q.question || '') + '</div>' +
          '<div class="qa-field"><span class="qa-label">你的回答</span>' + esc(q.answer || '（未作答）') + '</div>' +
          (q.comment ? '<div class="qa-field"><span class="qa-label">评语</span>' + esc(q.comment) + '</div>' : '') +
          (q.reference ? '<div class="qa-field"><span class="qa-label">原文引用</span>' + esc(q.reference) + '</div>' : '') +
          '</div>';
      }).join('') + '</div>' : '') +
    '<div class="history-section"><div class="history-section-title">学习建议</div>' +
      (sug.length ? '<ul class="history-suggestions">' + sug.map((s) => '<li>' + esc(s) + '</li>').join('') + '</ul>' : '<div class="muted">暂无建议</div>') +
    '</div>';
}

async function deleteHistoryItem() {
  const h = state.historyDetail;
  if (!h) return;
  const ok = await confirmDialog('删除这条复盘记录？删除后将进入回收站，可随时恢复。', '删除');
  if (!ok) return;
  try {
    await api('/api/review-history/' + h.id, { method: 'DELETE' });
    state.history = (state.history || []).filter((x) => x.id !== h.id);
    toast('已删除', 'success', 1400);
    state.historyDetail = null;
    $('#historyDetail').classList.add('hidden');
    $('#historyList').classList.remove('hidden');
    renderHistoryList();
  } catch (e) {
    toast('删除失败：' + e.message, 'error');
  }
}

function showHistoryList() {
  state.historyDetail = null;
  $('#historyDetail').classList.add('hidden');
  $('#historyList').classList.remove('hidden');
}

/* ================= 回收站（设置 → 回收站 Tab） ================= */

let trashSeq = 0; // 回收站列表渲染序列号（防异步竞态）

async function loadTrashItems() {
  const listEl = $('#trashList');
  const seq = ++trashSeq;
  listEl.innerHTML = '<div class="trash-empty">加载中…</div>';
  try {
    const data = await api('/api/trash');
    if (seq !== trashSeq) return;
    state.trash = data.trash || [];
    renderTrashList();
  } catch (e) {
    if (seq !== trashSeq) return;
    listEl.innerHTML = '<div class="trash-empty">加载失败：' + esc(e.message) + '</div>';
  }
}

function renderTrashList() {
  const listEl = $('#trashList');
  const items = state.trash || [];
  const noteCount = items.filter((x) => x.trashType !== 'review').length;
  const reviewCount = items.length - noteCount;
  $('#trashCount').textContent = items.length ? '共 ' + items.length + ' 条（笔记 ' + noteCount + ' · 复盘 ' + reviewCount + '）' : '';
  $('#trashClearBtn').classList.toggle('hidden', !items.length);
  if (!items.length) {
    listEl.innerHTML = '<div class="trash-empty">回收站是空的<br>删除的笔记和复盘记录会先放到这里，可随时恢复（AI 总结一并保留）</div>';
    return;
  }
  listEl.innerHTML = items.map((n, i) => {
    const d = new Date(n.deletedAt);
    const timeStr = isNaN(d.getTime()) ? '' : d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    const isReview = n.trashType === 'review';
    const hasSummary = !!(n.summary && n.summary.trim());
    const badge = isReview
      ? ' <span class="trash-summary-badge review">复盘记录</span>'
      : (hasSummary ? ' <span class="trash-summary-badge">已总结</span>' : '');
    const meta = isReview
      ? '共 ' + (n.total || 0) + ' 题 · 正确率 ' + (n.accuracy || 0) + '%'
      : '删除于 ' + esc(timeStr);
    return '<div class="trash-item">' +
      '<div class="trash-item-main">' +
        '<div class="trash-item-title">' + (isReview ? '📚 ' : '') + esc(n.noteTitle || n.title || '无标题') + badge + '</div>' +
        '<div class="trash-item-time">' + meta + '</div>' +
      '</div>' +
      '<div class="trash-item-actions">' +
        '<button type="button" class="btn trash-restore" data-idx="' + i + '">恢复</button>' +
        '<button type="button" class="btn danger-ghost trash-purge" data-idx="' + i + '">彻底删除</button>' +
      '</div>' +
    '</div>';
  }).join('');
  $$('.trash-restore', listEl).forEach((b) => b.addEventListener('click', () => restoreTrashItem(parseInt(b.dataset.idx, 10))));
  $$('.trash-purge', listEl).forEach((b) => b.addEventListener('click', () => purgeTrashItem(parseInt(b.dataset.idx, 10))));
}

async function restoreTrashItem(idx) {
  const items = state.trash || [];
  const n = items[idx];
  if (!n) return;
  try {
    const data = await api('/api/trash/' + n.id + '/restore', { method: 'POST' });
    state.trash = items.filter((x) => x.id !== n.id);
    // 同步自 server 版报告-6 N13：恢复后笔记已不在回收站，同步 id 集合
    if (state.trashIdsSet) state.trashIdsSet.delete(n.id);
    renderTrashList();
    const isReview = n.trashType === 'review';
    if (isReview) {
      // 复盘记录恢复：已放回复盘历史（下次打开历史 Tab 自动刷新）；不加入笔记列表
      toast('已恢复复盘记录「' + (n.noteTitle || '') + '」', 'success', 1600);
      return;
    }
    // 笔记恢复：同步本地列表（不整表重拉，避免切走当前笔记）。
    // 同步自 server 版报告-5 N11：同 ID 对象用恢复后的最新数据替换——本机未刷新时列表里
    // 可能还留着恢复前的旧数据（他端改标题/加图后删除），不替换会让导出/保存确认与实际内容不一致
    const restored = (data && data.note) || n;
    const existIdx = state.notes.findIndex((x) => x.id === restored.id);
    if (existIdx >= 0) state.notes[existIdx] = restored;
    else state.notes.push(restored);
    // 同步自 server 版报告-4 N9 + 报告-5 N10：恢复的笔记正是当前打开的那篇——编辑器旧正文
    // 与恢复后版本同步；未保存输入先备份，备份失败时必须经用户明确选择，不得静默覆盖
    if (state.currentId === restored.id) {
      let backedUp = true;
      if (state.dirty) backedUp = syncDraftNow(DRAFT_UID, restored.id);
      if (!backedUp) {
        const go = await confirmDialog('警告：恢复将加载笔记的最新正文，但你的未保存修改未能写入本地草稿（浏览器空间不足？）——现在恢复将丢失未保存修改。仍要恢复吗？', '放弃修改并恢复', { cancelLabel: '暂不恢复', dismissValue: 'dismissed' });
        if (go !== true) {
          // 暂不恢复：笔记已在服务器恢复（不可回滚），但编辑器保留未保存输入、不重填；
          // 编辑器基准版本仍为旧版，后续保存若与服务器版本冲突会被 409 拦截，不会静默覆盖
          toast('笔记已在服务器恢复；编辑器保留你的未保存修改，请手动复制后再刷新或重新打开该笔记载入最新正文', 'info', 9000);
          sortNotes();
          renderNoteList();
          renderTags();
          return;
        }
      }
      fillEditor(restored);
      await maybeRestoreDraft(restored);
    }
    sortNotes();
    renderNoteList();
    renderTags();
    toast('已恢复「' + (restored.title || '无标题') + '」', 'success', 1600);
  } catch (e) {
    toast('恢复失败：' + e.message, 'error');
  }
}

async function purgeTrashItem(idx) {
  const items = state.trash || [];
  const n = items[idx];
  if (!n) return;
  const title = (n.trashType === 'review' ? n.noteTitle : n.title) || '无标题';
  const ok = await confirmDialog('彻底删除「' + title + '」？删除后不可恢复。', '彻底删除');
  if (!ok) return;
  try {
    await api('/api/trash/' + n.id, { method: 'DELETE' });
    state.trash = items.filter((x) => x.id !== n.id);
    // 同步自 server 版报告-6 N13：同步回收站 id 集合——彻底删除后保存流程不得再误称「可恢复」
    if (state.trashIdsSet) state.trashIdsSet.delete(n.id);
    renderTrashList();
    // 同步自 server 版报告-6 N13：被彻底删除的正是当前打开的笔记时，明确告知编辑器内容将无处保存
    if (state.currentId === n.id) {
      toast('「' + title + '」已彻底删除。编辑器中的内容（含之后的新输入）不会再保存到服务器或可恢复的草稿，请立即手动复制需要保留的内容', 'error', 10000);
    } else {
      toast('已彻底删除', 'success', 1400);
    }
  } catch (e) {
    toast('删除失败：' + e.message, 'error');
  }
}

async function clearTrash() {
  const items = state.trash || [];
  if (!items.length) return;
  const ok = await confirmDialog('清空回收站？共 ' + items.length + ' 篇笔记将被彻底删除，不可恢复（包括 AI 总结）。', '清空');
  if (!ok) return;
  try {
    await api('/api/trash/clear', { method: 'POST' });
    state.trash = [];
    // 同步自 server 版报告-6 N13：同步回收站 id 集合
    if (state.trashIdsSet) items.forEach((x) => state.trashIdsSet.delete(x.id));
    renderTrashList();
    // 同步自 server 版报告-6 N13：清空包含当前打开的笔记时，明确告知编辑器内容将无处保存
    const curGone = state.currentId && items.find((x) => x.id === state.currentId);
    if (curGone) {
      toast('「' + (curGone.title || '无标题') + '」已随回收站清空被彻底删除。编辑器中的内容不会再保存到服务器或可恢复的草稿，请立即手动复制需要保留的内容', 'error', 10000);
    } else {
      toast('回收站已清空', 'success', 1400);
    }
  } catch (e) {
    toast('清空失败：' + e.message, 'error');
  }
}

function onProviderChange() {
  const sel = $('#providerSelect');
  const prev = state.lastProvider;
  const cur = sel.value;
  const p = state.providers.find((x) => x.id === cur);
  // 离开 custom 时缓存表单值，切回时还原（P1-9）
  if (prev === 'custom' && cur !== 'custom') {
    state.formCache = { baseURL: $('#baseURLInput').value.trim(), model: $('#modelInput').value.trim() };
  }
  if (cur === 'custom') {
    if (state.formCache.baseURL) $('#baseURLInput').value = state.formCache.baseURL;
    if (state.formCache.model) $('#modelInput').value = state.formCache.model;
  } else if (p) {
    // 自定义提供商：不覆盖用户已填的 Base URL / 模型名
    if (p.baseURL) $('#baseURLInput').value = p.baseURL;
    if (p.model) $('#modelInput').value = p.model;
  }
  state.lastProvider = cur;
}

async function saveSettings() {
  const provider = $('#providerSelect').value;
  const baseURL = $('#baseURLInput').value.trim();
  const model = $('#modelInput').value.trim();
  if (!baseURL) { toast('Base URL 不能为空（自定义提供商也需要填写端点）', 'error'); return; }
  if (!model) { toast('模型名不能为空', 'error'); return; }
  const body = {
    provider,
    baseURL,
    model,
  };
  const typedKey = $('#apiKeyInput').value;
  if (typedKey.trim()) {
    state.clearKey = false; // 审查 F1：输入新 Key 即撤销清除标记（修复「清除→输入新 Key→保存被清空」）
    body.apiKey = typedKey.trim();
  } else if (state.clearKey) {
    body.apiKey = '';        // 清除已保存 Key
    body.clearKey = true;
  }
  // 其余情况不传 apiKey → 后端应保留原值

  const btn = $('#saveSettingsBtn');
  btn.disabled = true;
  btn.textContent = '⏳ 保存中…';
  try {
    await api('/api/settings', { method: 'PUT', body });
    toast('设置已保存', 'success');
    closeSettings();
  } catch (e) {
    toast('保存设置失败：' + e.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '保存';
  }
}

// 测试连接：用表单当前填写的配置发一个最小请求，不保存
async function testConnection() {
  const baseURL = $('#baseURLInput').value.trim();
  const model = $('#modelInput').value.trim();
  if (!baseURL) { toast('请先填写 Base URL 再测试', 'error'); return; }
  if (!model) { toast('请先填写模型名再测试', 'error'); return; }
  const body = {
    baseURL,
    model,
  };
  const typedKey = $('#apiKeyInput').value.trim();
  if (typedKey) body.apiKey = typedKey;
  else if (state.clearKey) { body.apiKey = ''; body.clearKey = true; }
  // 未填新 Key 时由后端使用已保存的 Key

  const btn = $('#testConnBtn');
  btn.disabled = true;
  btn.textContent = '⏳ 测试中…';
  try {
    const data = await api('/api/ai/test', { method: 'POST', body });
    toast('连接成功：' + (data.reply || '模型响应正常'), 'success', 4000);
  } catch (e) {
    toast('连接失败：' + e.message, 'error', 6000);
  } finally {
    btn.disabled = false;
    btn.textContent = '🔌 测试连接';
  }
}

/* ================= 移动端侧边栏 ================= */

function toggleSidebar(open) {
  $('#sidebar').classList.toggle('open', open);
  $('#sidebarBackdrop').classList.toggle('hidden', !open);
  $('#menuBtn').setAttribute('aria-expanded', String(open));
}

/* ================= 事件绑定 & 启动 ================= */

function bindEvents() {
  $('#searchInput').addEventListener('input', (e) => {
    state.query = e.target.value;
    renderNoteList();
  });

  // 排序控件
  const sortSel = $('#sortSelect');
  sortSel.value = state.sortMode;
  sortSel.addEventListener('change', () => applySortMode(sortSel.value));
  initDragSort();

  // 字体大小
  initFontSize();

  // 侧边栏（收起 / 调宽）
  initSidebar();

  $('#newNoteBtn').addEventListener('click', createNote);
  $('#emptyNewBtn').addEventListener('click', createNote);
  $('#menuBtn').addEventListener('click', () => {
    // 桌面端：收起态下菜单按钮 = 展开侧边栏入口；移动端：抽屉开关
    if (window.matchMedia('(min-width: 769px)').matches) {
      if ($('#app').classList.contains('sidebar-collapsed')) setSidebarCollapsed(false);
      return;
    }
    toggleSidebar(!$('#sidebar').classList.contains('open'));
  });
  $('#sidebarBackdrop').addEventListener('click', () => toggleSidebar(false));
  $('#focusBtn')?.addEventListener('click', () => {
    if (window.matchMedia('(max-width: 768px)').matches) {
      toggleSidebar(false);
      return;
    }
    setSidebarCollapsed(!$('#app').classList.contains('sidebar-collapsed'));
  });
  $('#notesNavBtn')?.addEventListener('click', async () => {
    if (!$('#reviewView').classList.contains('hidden')) await requestCloseReview();
    if (state.review) return; // 取消结束复盘时保留当前视图及筛选条件。
    state.query = '';
    $('#searchInput').value = '';
    state.activeTag = '全部';
    renderTags();
    renderNoteList();
    if (window.matchMedia('(max-width: 768px)').matches) toggleSidebar(false);
    if (getNote(state.currentId)) showEditor();
    else showEmpty();
    if (getNote(state.currentId)) $('#titleInput').focus({ preventScroll: true });
  });
  [
    ['historyNavBtn', 'history'], ['trashNavBtn', 'trash'],
    ['guideNavBtn', 'guide'],
  ].forEach(([id, tab]) => $('#' + id)?.addEventListener('click', () => openSettings(tab)));

  ['titleInput', 'contentInput', 'tagsInput'].forEach((id) => {
    $('#' + id).addEventListener('input', onEditorInput);
  });
  // 源码模式：textarea 聚焦时的 Ctrl+Z/Ctrl+Y 也用自定义撤销栈（程序化赋值同样破坏原生 undo）
  $('#contentInput').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z') && !e.shiftKey) {
      e.preventDefault();
      performUndo($('#contentInput'));
      return;
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) {
      e.preventDefault();
      performRedo($('#contentInput'));
      return;
    }
  });
  $$('.mode-btn').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));

  // Markdown 工具栏
  $$('.md-btn').forEach((b) => b.addEventListener('click', () => toolbarInsert(b.dataset.md)));

  // Typora 式渲染编辑：输入即反序列化重建（无防抖延迟）；中文输入法组合期间跳过重建
  $('#renderEdit').addEventListener('input', () => {
    if (composing) return;
    syncFromRenderEdit();
  });
  $('#renderEdit').addEventListener('compositionstart', () => { composing = true; });
  $('#renderEdit').addEventListener('compositionend', () => {
    composing = false;
    syncFromRenderEdit(); // IME 组合结束同步一次（含候选上屏）
  });
  // 结构敏感按键（Enter/Backspace/Delete/Tab）全部走源码编辑路径：
  // 在 contentInput 上改 Markdown 再重建，避免与浏览器原生 DOM 删除/换行行为竞态（P0-2/P0-3/P2-1）
  $('#renderEdit').addEventListener('keydown', (e) => {
    if (composing) return; // IME 组合中（Enter 用于选词）不拦截
    // 自定义撤销/重做（编辑模式原生 undo 被 innerHTML 重建破坏）
    if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z') && !e.shiftKey) {
      e.preventDefault();
      performUndo($('#contentInput'));
      return;
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) {
      e.preventDefault();
      performRedo($('#contentInput'));
      return;
    }
    if (e.key !== 'Enter' && e.key !== 'Backspace' && e.key !== 'Delete' && e.key !== 'Tab') return;
    e.preventDefault();
    const ta = $('#contentInput');
    // 选区偏移必须在 sync（可能重建 DOM 塌缩选区）之前映射
    const sel0 = window.getSelection();
    const re0 = $('#renderEdit');
    const hasSel = sel0 && sel0.rangeCount && !sel0.isCollapsed && (e.key === 'Backspace' || e.key === 'Delete');
    let selStart = -1, selEnd = -1;
    if (hasSel) {
      const selText = sel0.rangeCount ? sel0.getRangeAt(0).toString() : '';
      if (selText && selText.length >= (re0.textContent || '').length && re0.textContent) {
        selStart = 0; selEnd = Number.MAX_SAFE_INTEGER; // 全选
      } else {
        const a = htmlToMarkdown(re0, sel0.anchorNode, sel0.anchorOffset).caretOffset;
        const f = htmlToMarkdown(re0, sel0.focusNode, sel0.focusOffset).caretOffset;
        const len = ta.value.length;
        selStart = Math.max(0, Math.min(a >= 0 ? a : len, f >= 0 ? f : len, len));
        selEnd = Math.max(a >= 0 ? a : len, f >= 0 ? f : len, 0);
      }
    }
    syncFromRenderEdit(); // 确保 value 与光标最新
    const sel = window.getSelection();
    const re = $('#renderEdit');
    // 选区删除（用 sync 前映射的偏移区间）
    if (hasSel && selEnd > selStart) {
      const len = ta.value.length;
      const lo = Math.min(selStart, len);
      const hi = Math.min(selEnd, len);
      if (hi > lo) {
        recordUndo(ta.value, lo, false); // 结构操作不合并
        setTaValue(ta, ta.value.slice(0, lo) + ta.value.slice(hi), lo);
        return;
      }
    }
    const { caretOffset } = htmlToMarkdown(
      re,
      sel && sel.rangeCount ? sel.anchorNode : null,
      sel && sel.rangeCount ? sel.anchorOffset : 0
    );
    // 兜底：光标恢复失败或偏移计算失败时，使用 lastEditOffset 避免按键被静默吞掉
    let pos = caretOffset >= 0 ? caretOffset : (lastEditOffset >= 0 ? lastEditOffset : ta.value.length);
    if (pos < 0) return;
    let value = ta.value;
    // 早退检查先于记录（避免空操作入撤销栈）
    if (e.key === 'Backspace' && pos === 0) return;
    if (e.key === 'Delete' && pos >= value.length) return;
    recordUndo(value, pos, false); // 结构按键操作不合并（Enter/Backspace/Delete/Tab）
    if (e.key === 'Enter') {
      // 列表自动续表：无序列表续 `- `，有序列表序号 +1；空列表项回车退出列表
      // 光标在行首时退化为普通换行（避免生成 `\n- - foo` 错误结构）
      const lineStart = value.lastIndexOf('\n', pos - 1) + 1;
      const lineEndIdx = value.indexOf('\n', pos);
      const lineEndPos = lineEndIdx === -1 ? value.length : lineEndIdx;
      const line = value.slice(lineStart, lineEndPos);
      const ulMatch = pos > lineStart ? line.match(/^(\s*)([-*+])(\s+)(.*)$/) : null;
      const olMatch = pos > lineStart ? line.match(/^(\s*)(\d+)([.)])(\s+)(.*)$/) : null;
      if (ulMatch && !ulMatch[4].trim()) {
        // 空无序项：移除标记退出列表，光标留在空行
        const prefixLen = ulMatch[1].length + ulMatch[2].length + ulMatch[3].length;
        value = value.slice(0, lineStart) + value.slice(lineStart + prefixLen);
        pos = lineStart;
      } else if (ulMatch) {
        const insert = '\n' + ulMatch[1] + ulMatch[2] + ' ';
        value = value.slice(0, pos) + insert + value.slice(pos);
        pos += insert.length;
      } else if (olMatch && !olMatch[5].trim()) {
        // 空有序项：移除标记退出列表
        const prefixLen = olMatch[1].length + olMatch[2].length + olMatch[3].length + olMatch[4].length;
        value = value.slice(0, lineStart) + value.slice(lineStart + prefixLen);
        pos = lineStart;
      } else if (olMatch) {
        const n = parseInt(olMatch[2], 10) + 1;
        const insert = '\n' + olMatch[1] + n + olMatch[3] + ' ';
        value = value.slice(0, pos) + insert + value.slice(pos);
        pos += insert.length;
      } else {
        value = value.slice(0, pos) + '\n' + value.slice(pos);
        pos += 1;
      }
    } else if (e.key === 'Backspace') {
      if (pos === 0) return;
      // 空标记行（列表/引用/标题）：一键删除整行，光标回到上一行行末
      const lineStart = value.lastIndexOf('\n', pos - 1) + 1;
      const lineEndIdx = value.indexOf('\n', pos);
      const lineEndPos = lineEndIdx === -1 ? value.length : lineEndIdx;
      const line = value.slice(lineStart, lineEndPos);
      const emptyMarked = /^(\s*)([-*+]\s+|>\s?|#{1,6}\s|\d+[.)]\s+)$/.test(line);
      if (emptyMarked && pos > lineStart && pos <= lineEndPos) {
        const rmEnd = lineEndIdx === -1 ? value.length : lineEndIdx + 1; // 含行尾换行
        value = value.slice(0, lineStart) + value.slice(rmEnd);
        pos = lineStart;
      } else {
        value = value.slice(0, pos - 1) + value.slice(pos);
        pos -= 1;
      }
    } else if (e.key === 'Delete') {
      if (pos >= value.length) return;
      value = value.slice(0, pos) + value.slice(pos + 1);
    } else { // Tab → 两个空格（避免 execCommand 产生 nbsp）
      value = value.slice(0, pos) + '  ' + value.slice(pos);
      pos += 2;
    }
    setTaValue(ta, value, pos); // onEditorInput：保存 + 重建 + 光标恢复
  });
  $('#renderEdit').addEventListener('paste', (e) => {
    e.preventDefault();
    const text = (e.clipboardData || window.clipboardData).getData('text/plain');
    if (text) document.execCommand('insertText', false, text); // 纯文本粘贴，input 事件触发同步
  });
  // 链接点击：普通点击放光标进链接文字（编辑）；Ctrl/Cmd+点击才打开新标签
  // 光标在链接内时链接会显示为 md-inline-src 源码 span（无 <a> 元素），需从源码文本解析 href
  $('#renderEdit').addEventListener('click', (e) => {
    const t = e.target;
    if (!t || !t.closest) return;
    // 普通点击图片：切换为源码编辑态（img 是空元素无法直接编辑 alt/src，显示 ![alt](url) 供修改）
    if (!e.metaKey && !e.ctrlKey) {
      const img = t.closest('img');
      if (img) {
        e.preventDefault();
        const span = document.createElement('span');
        span.className = 'md-inline-src';
        span.textContent = inlineToSource(img);
        img.replaceWith(span);
        // 光标定位到源码末尾，用户可直接修改链接/说明
        const range = document.createRange();
        const tn = span.firstChild;
        if (tn) range.setStart(tn, tn.textContent.length);
        else range.setStart(span, 0);
        range.collapse(true);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        suppressSourceRefresh = true; // 抑制紧随其后的 rAF 重建（保持源码编辑态）
        return;
      }
      return;
    }
    const a = t.closest('a');
    if (a && a.href) {
      e.preventDefault();
      window.open(a.href, '_blank', 'noopener');
      return;
    }
    const src = t.closest('.md-inline-src');
    if (src) {
      const m = src.textContent.match(/\[([^\]]*)\]\((\S+?)\)/);
      if (m && m[2]) {
        e.preventDefault();
        window.open(m[2], '_blank', 'noopener');
      }
    }
  });

  // 光标移动（点击/方向键）后刷新“光标所在块显示源码”（Typora 式延迟渲染）
  let sourceRefreshQueued = false;
  let suppressSourceRefresh = false; // 点击图片切源码后抑制一次 rAF 重建
  const refreshSourceBlock = () => {
    if (sourceRefreshQueued) return;
    sourceRefreshQueued = true;
    requestAnimationFrame(() => {
      sourceRefreshQueued = false;
      if (suppressSourceRefresh) { suppressSourceRefresh = false; return; } // 图片源码编辑态：跳过本次重建
      if (mode !== 'edit' || !state.currentId || composing) return; // IME 组合期不重建（防丢候选）
      const sel = window.getSelection();
      if (sel && sel.rangeCount && !sel.isCollapsed) return; // 有选区不刷新（防塌缩跨块选区）
      const { caretOffset } = htmlToMarkdown(
        $('#renderEdit'),
        sel && sel.rangeCount ? sel.anchorNode : null,
        sel && sel.rangeCount ? sel.anchorOffset : 0
      );
      if (caretOffset >= 0) renderEditFromTextarea(caretOffset);
    });
  };
  $('#renderEdit').addEventListener('click', refreshSourceBlock);
  $('#renderEdit').addEventListener('keyup', (e) => {
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
      refreshSourceBlock();
    }
  });

  $('#summarizeBtn').addEventListener('click', summarize);
  $('#summaryOpenBtn')?.addEventListener('click', openSavedSummary);
  $('#summaryRegenerateBtn')?.addEventListener('click', summarize);
  $('#summaryBackdrop')?.addEventListener('click', () => hideSummary(true));
  window.matchMedia('(max-width: 1100px)').addEventListener('change', () => {
    syncSummaryPresentation();
    const panel = $('#summaryPanel');
    if (panel.getAttribute('aria-modal') === 'true' && !panel.contains(document.activeElement) &&
        ['confirmDialog', 'settingsModal'].every((id) => $('#' + id).classList.contains('hidden'))) {
      $('#summaryToggle').focus({ preventScroll: true });
    }
  });
  $('#reviewBtn').addEventListener('click', startReview);
  $('#abandonReviewBtn').addEventListener('click', abandonReview);
  // 复盘范围选择面板
  $('#reviewSelectCloseBtn').addEventListener('click', closeReviewSelect);
  $('#reviewSelectCancelBtn').addEventListener('click', closeReviewSelect);
  $('#reviewSelectModal').addEventListener('click', (e) => { if (e.target === $('#reviewSelectModal')) closeReviewSelect(); });
  $('#reviewSelectAllBtn').addEventListener('click', () => {
    if (!state.reviewSelect) return;
    reviewSelectVisibleNotes().forEach((n) => state.reviewSelect.picked.add(n.id));
    renderReviewSelectList();
    updateReviewSelectFooter();
  });
  $('#reviewSelectNoneBtn').addEventListener('click', () => {
    if (!state.reviewSelect) return;
    reviewSelectVisibleNotes().forEach((n) => state.reviewSelect.picked.delete(n.id));
    renderReviewSelectList();
    updateReviewSelectFooter();
  });
  $('#reviewSelectStartBtn').addEventListener('click', startReviewFromSelect);
  $('#reviewSelectTags').addEventListener('click', (e) => {
    const chip = e.target.closest('.tag-chip');
    if (!chip || !state.reviewSelect) return;
    state.reviewSelect.filterTag = chip.dataset.tag;
    renderReviewSelectTags();
    renderReviewSelectList();
  });
  $('#reviewSelectList').addEventListener('click', (e) => {
    const row = e.target.closest('.review-select-item');
    if (!row || !state.reviewSelect) return;
    const id = row.dataset.id;
    if (state.reviewSelect.picked.has(id)) state.reviewSelect.picked.delete(id);
    else state.reviewSelect.picked.add(id);
    renderReviewSelectList();
    updateReviewSelectFooter();
  });
  $('#exportBtn').addEventListener('click', exportNote);
  $('#exportAllBtn').addEventListener('click', exportAllNotes);
  $('#settingsBtn').addEventListener('click', () => openSettings('api'));

  // 目录
  $('#tocBtn').addEventListener('click', () => toggleToc());
  $('#tocClose').addEventListener('click', () => toggleToc(false));
  $('#tocList').addEventListener('click', (e) => {
    const item = e.target.closest('.toc-item');
    if (item) tocJump(parseInt(item.dataset.tocIdx, 10));
  });

  $('#summaryToggle').addEventListener('click', () => hideSummary(true));

  // 复盘
  $('#submitAnswerBtn').addEventListener('click', submitAnswer);
  $('#nextQuestionBtn').addEventListener('click', nextQuestion);
  $('#showReportBtn').addEventListener('click', () => endReview(true));
  $('#endReviewBtn').addEventListener('click', () => endReview(true));
  $('#closeReviewBtn').addEventListener('click', requestCloseReview);
  $('#reportCloseBtn').addEventListener('click', closeReviewView);
  $('#referenceToggle').addEventListener('click', () => {
    const hidden = $('#referenceBody').classList.toggle('hidden');
    $('#referenceToggle').textContent = hidden ? '📎 参考要点（引用笔记原文）' : '📎 收起参考要点';
  });

  // 设置
  $('#closeSettingsBtn').addEventListener('click', closeSettings);
  $('#cancelSettingsBtn').addEventListener('click', closeSettings);
  $('#saveSettingsBtn').addEventListener('click', saveSettings);
  $('#testConnBtn').addEventListener('click', testConnection);

  // 设置 Tab 切换 + 复盘历史记录 + 回收站
  $$('.settings-tab').forEach((b) => b.addEventListener('click', () => switchSettingsTab(b.dataset.tab)));
  $('#historyBackBtn').addEventListener('click', showHistoryList);
  $('#historyDeleteBtn').addEventListener('click', deleteHistoryItem);
  $('#trashClearBtn').addEventListener('click', clearTrash);
  $('#clearKeyBtn').addEventListener('click', () => {
    state.clearKey = true;
    $('#apiKeyInput').value = '';
    $('#apiKeyInput').placeholder = '保存后将清除已配置的 Key';
    $('#clearKeyBtn').disabled = true;
  });
  // 审查 F1：输入新 Key 时撤销清除标记并恢复清除按钮——修复「清除→输入新 Key→测试用新 Key、保存却清空」的矛盾
  $('#apiKeyInput').addEventListener('input', () => {
    if (state.clearKey && $('#apiKeyInput').value) {
      state.clearKey = false;
      $('#clearKeyBtn').disabled = false;
      $('#apiKeyInput').placeholder = 'sk-…';
    }
  });
  $('#providerSelect').onchange = onProviderChange;
  $('#settingsModal').addEventListener('click', (e) => {
    if (e.target === $('#settingsModal')) closeSettings();
  });

  // 在目标动作之前处理外部点击，避免关掉该动作刚打开的引导面板。
  document.addEventListener('click', (e) => {
    ['noteActionsMenu', 'tagFilter', 'densityMenu'].forEach((id) => {
      const menu = $('#' + id);
      if (menu?.open && !menu.contains(e.target)) menu.open = false;
    });
  }, true);
  // 原生 details 负责开关，选择菜单动作后收起。
  document.addEventListener('click', (e) => {
    ['noteActionsMenu', 'tagFilter', 'densityMenu'].forEach((id) => {
      const menu = $('#' + id);
      if (!menu || !menu.open) return;
      if (menu.contains(e.target) && e.target.closest('button, a')) menu.open = false;
    });
  });

  // 全局键盘
  document.addEventListener('keydown', (e) => {
    // 窄屏总结是遮罩抽屉；Tab 留在抽屉内，宽屏并排阅读不限制焦点。
    const summaryPanel = $('#summaryPanel');
    if (e.key === 'Tab' && !e.defaultPrevented && !summaryPanel.classList.contains('hidden') &&
        window.matchMedia('(max-width: 1100px)').matches &&
        ['confirmDialog', 'settingsModal'].every((id) => $('#' + id).classList.contains('hidden'))) {
      const focusable = $$('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]', summaryPanel)
        .filter((el) => el.tabIndex >= 0 && el.getClientRects().length && !el.closest('.hidden'));
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !summaryPanel.contains(document.activeElement) ||
          (e.shiftKey && document.activeElement === first) || (!e.shiftKey && document.activeElement === last)) {
        e.preventDefault();
        (e.shiftKey ? last || summaryPanel : first || summaryPanel).focus({ preventScroll: true });
      }
      return;
    }
    if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
    if (!$('#confirmDialog').classList.contains('hidden')) {
      // 图中验证反馈2：ESC 走「关闭保留」语义（等同点空白遮罩），不再等同点击「丢弃」；
      // 未登记 dismiss 回调的旧弹窗回退为点击取消按钮（行为不变）
      if (activeConfirmDismiss) activeConfirmDismiss(); else $('#confirmCancelBtn').click();
    }
    else if (!$('#settingsModal').classList.contains('hidden')) closeSettings();
    else if (['noteActionsMenu', 'tagFilter', 'densityMenu'].some((id) => $('#' + id)?.open)) closeActionMenus(true);
    else if (!$('#summaryPanel').classList.contains('hidden')) hideSummary(true);
    else if ($('#sidebar').classList.contains('open')) {
      toggleSidebar(false);
      $('#menuBtn').focus();
    }
    else return;
    e.preventDefault();
  });
}

document.addEventListener('DOMContentLoaded', () => {
  bindEvents();
  loadNotes();
});

// 有未保存修改时，关闭页面前提醒
window.addEventListener('beforeunload', (e) => {
  if (state.dirty) {
    e.preventDefault();
    e.returnValue = '';
  }
});
