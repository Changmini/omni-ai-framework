'use strict';

/* global Terminal, FitAddon */

const api = window.agentApi;

const TERMINAL_THEME = {
  background: '#14161c', // = --bg in styles.css
  foreground: '#e3e6ec',
  cursor: '#e3e6ec', // = --text: colour is kept for the states
  cursorAccent: '#14161c',
  selectionBackground: '#3a3f4f',
  black: '#1b1e26', red: '#f0616d', green: '#4fc08d', yellow: '#e6b450',
  blue: '#6ea8fe', magenta: '#c792ea', cyan: '#5fd4d4', white: '#d7dae0',
  brightBlack: '#545a68', brightRed: '#ff7a85', brightGreen: '#6fdcaa', brightYellow: '#f5ca6e',
  brightBlue: '#8fbcff', brightMagenta: '#dcaaf5', brightCyan: '#80e6e6', brightWhite: '#ffffff',
  scrollbarSliderBackground: 'rgba(125, 132, 148, 0.28)',
  scrollbarSliderHoverBackground: 'rgba(125, 132, 148, 0.5)',
  scrollbarSliderActiveBackground: 'rgba(227, 230, 236, 0.6)',
  overviewRulerBorder: 'transparent',
};
const FONT_FAMILY = getComputedStyle(document.documentElement).getPropertyValue('--mono').trim();
const CLAUDE_LABEL = { working: '작업 중', waiting: '승인 대기', idle: '끝남', error: '오류' };
const SHELL_LABEL = { error: '오류 감지', exited: '종료됨' };

const $ = (sel) => document.querySelector(sel);
const els = {
  list: $('#agent-list'),
  count: $('#agent-count'),
  terminals: $('#terminals'),
  newTerminal: $('#new-terminal'),
  fontSize: $('#font-size'),
  fontSizeValue: $('#font-size-value'),
  activeLed: $('#active-led'),
  activeName: $('#active-name'),
  activeCwd: $('#active-cwd'),
  activeStatus: $('#active-status'),
  banner: $('#error-banner'),
};

const agents = new Map(); // id -> { info, term, fit, el, item }
let activeId = null;
let fontSize = Number(readPref('fontSize', 14));

function readPref(key, fallback) {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function writePref(key, value) {
  try { localStorage.setItem(key, String(value)); } catch { /* ignore */ }
}

// ---------- terminal lifecycle ----------

// A plain shell in the home folder; the user cds and runs claude as usual.
async function newTerminal(groupId = null) {
  const info = await api.create({ cols: 100, rows: 30 });
  addAgent(info, groupId);
  select(info.id);
  return info.id;
}

function closeTerminal(id) {
  if (id) api.kill(id);
}

// Ctrl+Shift+T / Ctrl+Shift+W. Handled once, on document; xterm only has to
// leave these keys alone (see attachCustomKeyEventHandler below).
const SHORTCUTS = {
  KeyT: () => newTerminal(),
  KeyW: () => closeTerminal(activeId),
  PageUp: () => moveTerminal(activeId, -1), // like moving a browser tab
  PageDown: () => moveTerminal(activeId, 1),
  KeyB: () => setSidebarCollapsed(!app.classList.contains('collapsed')),
  KeyC: () => copySelection(activeId),
  KeyV: () => pasteInto(activeId),
  KeyA: () => agents.get(activeId)?.term.selectAll(),
  KeyF: () => (viewing ? openViewerFind() : openSearch()), // in a file shown: find there
  KeyI: () => setInspectorOpen(app.classList.contains('inspector-closed')),
  KeyP: () => togglePreview(),
  KeyG: () => setView(pipe.view === 'pipeline' ? 'terminal' : 'pipeline'),
};
function isShortcut(e) {
  return (e.ctrlKey && e.shiftKey && !e.altKey && e.code in SHORTCUTS) || navTarget(e) !== null;
}

// Ctrl+1..9: n-th terminal of the shown terminal's group; Ctrl+Tab /
// Ctrl+Shift+Tab: next / previous in that group (wrapping). Returns the
// terminal id to show, or null.
function navTarget(e) {
  if (!e.ctrlKey || e.altKey || e.metaKey) return null;
  const ids = ViewLogic.groupNav([...agents.keys()], groupOf, activeId);
  if (!ids.length) return null;
  const digit = /^Digit([1-9])$/.exec(e.code);
  if (digit && !e.shiftKey) return ids[Number(digit[1]) - 1] ?? null;
  if (e.code === 'Tab') {
    const i = Math.max(0, ids.indexOf(activeId));
    return ids[(i + (e.shiftKey ? -1 : 1) + ids.length) % ids.length];
  }
  return null;
}

const BLINK_REST_MS = 30000;

// The lights of a working or waiting Claude blink by a class switched once a
// second. An endless CSS animation would redraw the window every frame for as
// long as Claude works: measured, about 10 times the app's idle CPU, this
// about 2 times. Nothing is done while the window is hidden.
let ledDim = false;
setInterval(() => {
  if (document.hidden) return;
  ledDim = !ledDim;
  for (const led of document.querySelectorAll('.led[data-status="working"], .led[data-status="waiting"]')) led.classList.toggle('dim', ledDim);
}, 1000);

function addAgent(info, groupId = null) {
  const el = document.createElement('div');
  el.className = 'term';
  els.terminals.appendChild(el);

  const term = new Terminal({
    fontFamily: FONT_FAMILY,
    fontSize,
    lineHeight: 1.15,
    cursorBlink: true,
    scrollback: 10000,
    allowProposedApi: true, // search result decorations and counts
    // xterm 6 sizes its vertical scrollbar from the overview ruler width
    // (default 14px); the ruler also marks search matches.
    overviewRuler: { width: 6 },
    theme: TERMINAL_THEME,
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  const search = new SearchAddon.SearchAddon();
  term.loadAddon(search);
  search.onDidChangeResults((r) => { if (info.id === activeId) showSearchCount(r); });
  // URLs: underline on hover, open in the browser with Ctrl+click (a plain
  // click is often just focusing or selecting).
  term.loadAddon(new WebLinksAddon.WebLinksAddon((event, uri) => {
    if (event.ctrlKey || event.metaKey) api.openExternal(uri);
  }, {
    hover: () => { el.title = 'Ctrl+클릭으로 열기'; },
    leave: () => { el.title = ''; },
  }));
  term.open(el);
  // The cursor blinks while the terminal is in use and rests (steady) after
  // BLINK_REST_MS without typing: a blinking cursor repaints the terminal
  // twice a second for as long as it has the keyboard (a few % of a CPU
  // core, battery on a laptop), also when nobody looks.
  let blinkTimer = null;
  const wake = () => {
    if (!term.options.cursorBlink) term.options.cursorBlink = true;
    clearTimeout(blinkTimer);
    blinkTimer = setTimeout(() => { term.options.cursorBlink = false; }, BLINK_REST_MS);
  };
  if (term.textarea) term.textarea.addEventListener('focus', wake);
  term.onData((data) => { wake(); userTyped(info.id, data); api.write(info.id, data); });
  term.attachCustomKeyEventHandler((e) => {
    if (isShortcut(e)) return false;
    // Ctrl+C copies while text is selected (like Windows Terminal); otherwise
    // it reaches the shell as ^C.
    if (e.type === 'keydown' && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && e.code === 'KeyC' && term.hasSelection()) {
      e.preventDefault();
      copySelection(info.id);
      return false;
    }
    return true;
  });
  // Right-click: copy the selection, or paste when nothing is selected.
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (term.hasSelection()) copySelection(info.id);
    else pasteInto(info.id);
  });
  term.onResize(({ cols, rows }) => api.resize(info.id, cols, rows));
  // The shell integration reports its folder before each prompt.
  term.parser.registerOscHandler(7, (data) => { api.reportCwd(info.id, 7, data); return true; });
  term.parser.registerOscHandler(9, (data) => {
    if (!data.startsWith('9;')) return false;
    api.reportCwd(info.id, 9, data);
    return true;
  });

  const item = document.createElement('li');
  item.className = 'agent';
  item.dataset.id = info.id;
  item.draggable = true;
  item.innerHTML = `
    <div class="agent-row" tabindex="0">
      <span class="agent-num" aria-hidden="true"></span>
      <span class="led"></span>
      <span class="agent-meta">
        <div class="agent-name ellipsis"></div>
        <span class="agent-node" hidden></span>
        <div class="agent-sub ellipsis"></div>
        <div class="agent-claude ellipsis"></div>
        <div class="ctx" hidden><span class="ctx-bar"><span class="ctx-fill"></span></span><span class="ctx-text"></span></div>
      </span>
      <button class="agent-close" title="터미널 닫기 (Ctrl+Shift+W)" aria-label="터미널 닫기">✕</button>
    </div>
    <ul class="agent-children"></ul>
    <div class="agent-tasks ellipsis"></div>`;
  const row = item.querySelector('.agent-row');
  row.addEventListener('click', () => select(info.id));
  item.querySelector('.agent-claude').addEventListener('click', (e) => {
    if (!e.currentTarget.classList.contains('focusable')) return;
    e.stopPropagation();
    focusPane(info.id, 'main');
  });
  row.addEventListener('keydown', (e) => {
    if (e.target !== row) return; // typing in the rename box
    if (e.key === 'Enter') select(info.id);
    if (e.key === 'F2') { e.preventDefault(); startRename(info.id); }
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      moveTerminal(info.id, e.key === 'ArrowUp' ? -1 : 1);
      row.focus();
    }
  });
  const nameEl = item.querySelector('.agent-name');
  nameEl.title = '더블클릭(또는 F2)해서 이름 바꾸기';
  nameEl.addEventListener('dblclick', (e) => { e.stopPropagation(); startRename(info.id); });
  item.querySelector('.agent-close').addEventListener('click', (e) => {
    e.stopPropagation();
    closeTerminal(info.id);
  });
  enableDrag(item, info.id);
  row.addEventListener('contextmenu', (e) => { e.preventDefault(); openMenu(e.clientX, e.clientY, terminalMenu(info.id)); });

  agents.set(info.id, { info, term, fit, el, item, search, activity: [], stopBlink: () => clearTimeout(blinkTimer) });
  placeItem(info.id, item, groupId);
  saveOrder();
  loadActivity(info.id);
  renderItem(info.id);
  renderList();
}

function removeAgent(id) {
  const a = agents.get(id);
  if (!a) return;
  if (a.stopBlink) a.stopBlink();
  a.term.dispose();
  a.el.remove();
  a.item.remove();
  // Another terminal of the same group is shown next, if there is one.
  const sameGroup = ViewLogic.groupNav([...agents.keys()], groupOf, id).filter((x) => x !== id);
  agents.delete(id);
  fileTabs.delete(id);
  delete groupOf[id];
  saveGroupOf();
  for (const [node, tid] of Object.entries(pipeBind)) if (tid === id) delete pipeBind[node];
  writeSession(PIPE_BIND_KEY, pipeBind);
  pipeRefresh();
  // Closing the last terminal closes the window, like a regular terminal app.
  if (agents.size === 0) { window.close(); return; }
  if (activeId === id) {
    activeId = null;
    select(sameGroup.at(-1) || [...agents.keys()].at(-1));
  }
  renderList();
  renderActive();
}

function select(id) {
  if (!agents.has(id)) return;
  const switching = activeId !== id;
  if (switching) { closeSearch(false); closeViewer(false); }
  activeId = id;
  // Choosing a terminal shows it; keys must not go to one hidden under the graph.
  if (pipe.view === 'pipeline' && !pipe.keepView) setView('terminal');
  setGroupCollapsed(groupOf[id], false); // the shown terminal is never folded away
  renderList(); // Ctrl+1..9 count within the shown terminal's group
  pipeRefresh();
  loadConfig();
  if (switching) { clearGit(); clearTree(); } // not the previous terminal's project meanwhile
  if (switching) { api.previewSetActive?.(id); syncPreview(); restoreFileTabs(); }
  loadGit();
  loadTree();
  renderInspector();
  for (const [aid, a] of agents) {
    const on = aid === id;
    a.el.classList.toggle('active', on);
    a.item.classList.toggle('active', on);
    if (on) a.item.classList.remove('rule-mark'); // seen
  }
  const a = agents.get(id);
  requestAnimationFrame(() => {
    fitActive();
    // A double-click on a name selects first; leave focus in the rename box.
    if (pipe.view === 'pipeline') pipe.els.root.focus();
    else if (![...agents.values()].some((x) => x.renaming)) a.term.focus();
  });
  renderActive();
}

function fitActive() {
  const a = agents.get(activeId);
  if (!a) return;
  try { a.fit.fit(); } catch { /* element hidden or not laid out yet */ }
}

// ---------- rendering ----------

function renderList() {
  els.count.textContent = String(agents.size);
  // Position badges for Ctrl+1..9: within the shown terminal's group only.
  const nav = ViewLogic.groupNav([...agents.keys()], groupOf, activeId);
  for (const [id, a] of agents) {
    const i = nav.indexOf(id);
    const n = a.item.querySelector('.agent-num');
    n.textContent = i >= 0 && i < 9 ? String(i + 1) : '';
    n.title = i >= 0 && i < 9 ? `Ctrl+${i + 1}` : '';
  }
  for (const g of groups) {
    groupEls.get(g.id)?.li.classList.toggle('current', groupOf[activeId] === g.id);
    renderGroupHead(g.id);
  }
  // The new-terminal button names the group a new terminal goes to.
  const target = groupById(ViewLogic.newTerminalGroup(groups, groupOf, activeId));
  els.newTerminal.replaceChildren('＋ 새 터미널', ...(target ? [h('span', 'new-terminal-group', `→ ${target.name}`)] : []));
}

const baseName = (p) => (p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p || '';
const displayName = (info) => info.name || baseName(info.cwd) || `터미널 ${info.id}`;

// The LED shows Claude's own state (from hooks) while it runs in the terminal,
// and the shell's otherwise.
function ledStatus(info) {
  if (info.claude && info.claude.status) return info.claude.status;
  if (info.status === 'exited') return 'exited';
  if (shellError(info)) return 'error';
  return 'shell';
}

// The output-pattern error (status.js) is meant for plain shells, e.g. a dev
// server failing. It is ignored while Claude runs in the terminal (its own
// errors come through hooks, and its screen often shows the word "Error:"),
// while a full-screen program such as tmux or vim is up, or once dismissed.
function shellError(info) {
  if (!info.error || info.errorDismissed === info.error) return null;
  if (info.claude && info.claude.status) return null;
  const a = agents.get(info.id);
  if (a && a.term.buffer.active.type === 'alternate') return null;
  return info.error;
}

// ---------- context usage ----------
const contextLevel = (pct) => (pct >= 85 ? 'high' : pct >= 60 ? 'mid' : 'low');
const kTokens = (n) => (n >= 1000000 ? `${(n / 1000000).toFixed(2)}M` : `${Math.round(n / 1000)}k`);
// The same name and "unknown" reason in the sidebar tree and the panel.
const agentName = (ag) => ag.name || ag.type || 'agent';
const noContextWhy = (ag) => (ag.main
  ? '컨텍스트: 아직 모름 (Claude의 첫 응답이 기록되면 표시됩니다)'
  : ag.teammate
    ? '컨텍스트: 아직 모름 (이 팀원의 신호를 받지 못했습니다. 앱보다 먼저 시작해 대기 중이면 다음에 일할 때 표시됩니다)'
    : '컨텍스트: 따로 재지 않음 (서브에이전트는 메인 세션 안에서 실행됩니다)');
const contextTitle = (ctx) => `컨텍스트 ${kTokens(ctx.tokens)} / ${kTokens(ctx.window)} (${ctx.pct}%)`
  + `${ctx.model ? ` · ${ctx.model}` : ''}\n창 크기는 추정값입니다: 200k, 넘으면 1M으로 봅니다.`;

function renderContext(box, ctx) {
  box.hidden = !ctx;
  if (!ctx) return;
  box.dataset.level = contextLevel(ctx.pct);
  box.querySelector('.ctx-fill').style.width = `${ctx.pct}%`;
  box.querySelector('.ctx-text').textContent = `${ctx.pct}% ${kTokens(ctx.tokens)}`;
  box.title = contextTitle(ctx);
}

function claudeSummary(c) {
  if (!c || !c.status) return '';
  // The state first (the sidebar colours it), then the tool it is about.
  const label = CLAUDE_LABEL[c.status] || '';
  return c.tool && (c.status === 'working' || c.status === 'waiting') ? `${label} ${c.tool}` : label;
}

function h(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function renderItem(id) {
  const a = agents.get(id);
  if (!a) return;
  const { info, item } = a;
  const c = info.claude || {};
  item.querySelector('.led').dataset.status = ledStatus(info);
  if (!a.renaming) item.querySelector('.agent-name').textContent = displayName(info);
  item.querySelector('.agent-sub').textContent = info.branch ? `⎇ ${info.branch}` : info.cwd;
  const claudeLine = item.querySelector('.agent-claude');
  claudeLine.textContent = claudeSummary(c);
  claudeLine.dataset.status = c.status || '';
  claudeLine.classList.toggle('focusable', Boolean(c.focusable));
  renderContext(item.querySelector('.ctx'), c.context);
  claudeLine.title = c.focusable ? '클릭: 이 Claude의 tmux 창으로 이동' : '';
  item.title = info.cwd;

  // Subagents and teammates, live from hooks and the team config.
  const children = item.querySelector('.agent-children');
  children.replaceChildren(...(c.agents || []).map((ag) => {
    const li = h('li', 'child');
    const led = h('span', 'led small');
    led.dataset.status = ag.status || 'working';
    const kind = ag.teammate ? '팀원' : '서브에이전트';
    // Its turn ended but a command it ran in the background still runs.
    const meta = h('span', 'child-meta ellipsis', ag.tool ? `${ag.tool}` : ag.shellWait ? '명령 기다리는 중' : kind);
    // A teammate's value may come later ("—" until then); a subagent's never.
    if (ag.context || ag.teammate) {
      const pct = h('span', 'child-ctx', ag.context ? ` ${ag.context.pct}%` : ' —');
      if (ag.context) pct.dataset.level = contextLevel(ag.context.pct);
      meta.append(pct);
    }
    li.append(led, h('span', 'child-name ellipsis', agentName(ag)), meta);
    li.title = [kind, ag.name, ag.type, ag.shellWait ? '백그라운드로 실행한 명령이 끝나기를 기다리는 중' : CLAUDE_LABEL[ag.status]].filter(Boolean).join(' · ')
      + `\n${ag.context ? contextTitle(ag.context) : noContextWhy(ag)}`;
    if (ag.focusable) {
      // Split-pane teammate: jump to its tmux pane.
      li.classList.add('focusable');
      li.title += '\n클릭: tmux 창으로 이동';
      li.addEventListener('click', (e) => { e.stopPropagation(); focusPane(id, ag.id); });
    }
    return li;
  }));

  const tasks = item.querySelector('.agent-tasks');
  const t = c.tasks;
  tasks.hidden = !t;
  if (t) {
    const now = t.inProgress && t.inProgress[0];
    const head = `${c.team ? '팀 작업' : '작업'} ${t.done}/${t.total}`;
    tasks.textContent = now ? `${head}, ${now.owner ? `${now.owner}: ` : ''}${now.subject}` : head;
  }
  const nodeTag = item.querySelector('.agent-node');
  const steps = nodeNamesOf(id).filter((x) => x !== displayName(info));
  nodeTag.hidden = !steps.length;
  nodeTag.textContent = steps.join(', ');
  renderGroupHead(groupOf[id]);
  pipeRefresh();
  if (id === activeId) renderActive();
}

function renderActive() {
  const a = agents.get(activeId);
  if (!a) {
    els.activeLed.dataset.status = 'none';
    els.activeName.textContent = '';
    els.activeCwd.textContent = '';
    els.activeStatus.textContent = '';
    els.banner.hidden = true;
    return;
  }
  const { info } = a;
  const c = info.claude || {};
  els.activeLed.dataset.status = ledStatus(info);
  els.activeName.textContent = displayName(info);
  els.activeCwd.textContent = [info.cwd, info.branch ? `⎇ ${info.branch}` : ''].filter(Boolean).join('  ');
  // '오류 감지' only when the error is actually shown (see shellError).
  const shellLabel = info.status === 'exited' ? SHELL_LABEL.exited : shellError(info) ? SHELL_LABEL.error : '';
  els.activeStatus.textContent = claudeSummary(c) || shellLabel;
  // Claude waiting for the user takes the banner over a shell error line.
  const claudeMsg = (c.status === 'waiting' || c.status === 'error') && c.message;
  const banner = claudeMsg || shellError(info);
  const waiting = Boolean(claudeMsg) && c.status === 'waiting';
  els.banner.hidden = !banner;
  els.banner.dataset.kind = waiting ? 'waiting' : 'error';
  els.banner.textContent = banner ? `${waiting ? '⏳' : '⚠'} ${banner}` : '';
}

// ---------- terminal groups ----------
// Every terminal sits in a group (a folder of the sidebar). Groups fold;
// a folded group still shows a dot per terminal and how many wait for the
// user. Groups (name, order, folded) are kept in localStorage; which group
// a terminal is in, only for this run of the app (sessionStorage): terminals
// end with the app, and shortcuts open them again. Ctrl+1..9 and Ctrl+Tab
// stay inside the shown terminal's group (ViewLogic.groupNav).
const GROUPS_KEY = 'terminalGroups';
const GROUP_OF_KEY = 'terminalGroupOf';
const DEFAULT_GROUP = '기본';
let groups = [];
try { groups = JSON.parse(readPref(GROUPS_KEY, '[]')); } catch { groups = []; }
groups = (Array.isArray(groups) ? groups : [])
  .filter((g) => g && typeof g.id === 'string')
  .map((g) => ({ id: g.id, name: String(g.name || DEFAULT_GROUP).slice(0, 80), collapsed: Boolean(g.collapsed) }));
let groupOf = {}; // terminal id -> group id
try { groupOf = JSON.parse(sessionStorage.getItem(GROUP_OF_KEY) || '{}') || {}; } catch { groupOf = {}; }
const groupEls = new Map(); // group id -> { li, head, list, name, count, msg, dots }

const saveGroups = () => writePref(GROUPS_KEY, JSON.stringify(groups));
const saveGroupOf = () => { try { sessionStorage.setItem(GROUP_OF_KEY, JSON.stringify(groupOf)); } catch { /* this run only */ } };
const groupById = (gid) => groups.find((g) => g.id === gid);

function addGroup(name, at = groups.length) {
  const g = { id: `g-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name, collapsed: false };
  groups.splice(at, 0, g);
  saveGroups();
  renderGroups();
  return g.id;
}

// One element per group, in the order of `groups`.
function renderGroups() {
  for (const [gid, ge] of groupEls) {
    if (!groupById(gid)) { ge.li.remove(); groupEls.delete(gid); }
  }
  for (const g of groups) {
    let ge = groupEls.get(g.id);
    if (!ge) ge = makeGroupEl(g.id);
    els.list.appendChild(ge.li); // in order
    ge.li.classList.toggle('collapsed', g.collapsed);
    ge.head.setAttribute('aria-expanded', String(!g.collapsed));
    if (!ge.renaming) ge.name.textContent = g.name;
  }
  renderList();
}

function makeGroupEl(gid) {
  const li = h('li', 'group');
  li.dataset.gid = gid;
  const head = h('div', 'group-head');
  head.tabIndex = 0;
  head.setAttribute('role', 'button');
  const chev = h('span', 'group-chev', '▾');
  chev.setAttribute('aria-hidden', 'true');
  const name = h('span', 'group-name ellipsis');
  name.title = '더블클릭(또는 F2)해서 이름 바꾸기';
  const count = h('span', 'group-count');
  const msg = h('span', 'group-msg');
  const dots = h('span', 'group-dots');
  const more = h('button', 'group-more', '⋯');
  more.type = 'button';
  more.title = '그룹 메뉴';
  more.setAttribute('aria-label', '그룹 메뉴');
  head.append(chev, name, count, msg, dots, more);
  const list = h('ul', 'group-items');
  li.append(head, list);
  const ge = { li, head, list, name, count, msg, dots };
  groupEls.set(gid, ge);

  head.addEventListener('click', (e) => { if (!more.contains(e.target) && !ge.renaming) toggleGroup(gid); });
  head.addEventListener('keydown', (e) => {
    if (e.target !== head) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleGroup(gid); }
    if (e.key === 'F2') { e.preventDefault(); renameGroup(gid); }
  });
  name.addEventListener('dblclick', (e) => { e.stopPropagation(); renameGroup(gid); });
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    const r = more.getBoundingClientRect();
    openMenu(r.left, r.bottom + 2, groupMenu(gid));
  });
  // Drop on the head: to the end of this group. Hovering a folded one unfolds it.
  let unfoldTimer = null;
  head.addEventListener('dragover', (e) => {
    if (!dragId) return;
    e.preventDefault();
    clearDropMarks();
    head.classList.add('drop');
    if (groupById(gid)?.collapsed && !unfoldTimer) unfoldTimer = setTimeout(() => { unfoldTimer = null; setGroupCollapsed(gid, false); }, 600);
  });
  head.addEventListener('dragleave', () => { head.classList.remove('drop'); clearTimeout(unfoldTimer); unfoldTimer = null; });
  head.addEventListener('drop', (e) => {
    e.preventDefault();
    clearTimeout(unfoldTimer);
    unfoldTimer = null;
    clearDropMarks();
    const moving = dragId ? agents.get(dragId)?.item : null;
    if (moving) { list.appendChild(moving); saveOrder(); }
  });
  return ge;
}

function setGroupCollapsed(gid, collapsed) {
  const g = groupById(gid);
  if (!g || g.collapsed === collapsed) return;
  g.collapsed = collapsed;
  saveGroups();
  renderGroups();
}
const toggleGroup = (gid) => setGroupCollapsed(gid, !groupById(gid)?.collapsed);

// The group's head: count, and while folded a dot per terminal and how many wait.
function renderGroupHead(gid) {
  const ge = groupEls.get(gid);
  const g = groupById(gid);
  if (!ge || !g) return;
  const ids = [...agents.keys()].filter((id) => groupOf[id] === gid);
  ge.count.textContent = String(ids.length);
  const sum = ViewLogic.groupSummary(ids.map((id) => ledStatus(agents.get(id).info)));
  const show = g.collapsed;
  ge.msg.textContent = show && sum.waiting ? `기다림 ${sum.waiting}` : '';
  ge.dots.replaceChildren(...(show ? sum.dots : []).map((s) => { const d = h('i'); d.dataset.status = s; return d; }));
  ge.li.classList.toggle('alert', show && sum.waiting > 0);
}

// Inline rename of a group, as for terminals: Enter or leaving saves, Esc cancels.
function renameGroup(gid) {
  const ge = groupEls.get(gid);
  const g = groupById(gid);
  if (!ge || !g || ge.renaming) return;
  ge.renaming = true;
  const input = document.createElement('input');
  input.className = 'rename';
  input.value = g.name;
  input.maxLength = 80;
  input.setAttribute('aria-label', '그룹 이름');
  ge.name.replaceChildren(input);
  input.focus();
  input.select();
  let ready = false;
  requestAnimationFrame(() => requestAnimationFrame(() => { ready = true; if (document.activeElement !== input) { input.focus(); input.select(); } }));
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    ge.renaming = false;
    if (save && input.value.trim()) { g.name = input.value.trim(); saveGroups(); }
    ge.name.textContent = g.name;
    renderList();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('blur', () => { if (ready) finish(true); else input.focus(); });
}

// The group a terminal goes to when it is listed: its own (this run), the
// one asked for, else the shown terminal's or the first; a default group
// when there is none.
function placeItem(id, item, prefer = null) {
  let gid = (prefer && groupById(prefer) && prefer) || (groupById(groupOf[id]) && groupOf[id])
    || ViewLogic.newTerminalGroup(groups, groupOf, activeId);
  if (!gid) gid = addGroup(DEFAULT_GROUP);
  groupOf[id] = gid;
  saveGroupOf();
  groupEls.get(gid).list.appendChild(item);
}

function moveToGroup(id, gid) {
  const a = agents.get(id);
  const ge = groupEls.get(gid);
  if (!a || !ge) return;
  ge.list.appendChild(a.item);
  saveOrder();
}

function moveToNewGroup(id) {
  const at = groups.findIndex((g) => g.id === groupOf[id]) + 1;
  const gid = addGroup('새 그룹', at > 0 ? at : groups.length);
  moveToGroup(id, gid);
  renameGroup(gid);
}

// Removing a group: its terminals move to `target` (they are not closed).
function removeGroup(gid, target) {
  const ge = groupEls.get(gid);
  const into = groupEls.get(target);
  if (!ge) return;
  if (ge.list.children.length && !into) return;
  for (const li of [...ge.list.children]) into.list.appendChild(li);
  groups = groups.filter((g) => g.id !== gid);
  saveGroups();
  renderGroups();
  saveOrder();
}

function groupMenu(gid) {
  const others = groups.filter((g) => g.id !== gid);
  const hasTerminals = groupEls.get(gid)?.list.children.length > 0;
  const anyOpen = groups.some((g) => !g.collapsed);
  const target = ViewLogic.ungroupTarget(groups, gid);
  return [
    { label: '이 그룹에 새 터미널', action: () => newTerminal(gid) },
    { label: '이름 바꾸기', hint: 'F2', action: () => renameGroup(gid) },
    { label: anyOpen ? '모두 접기' : '모두 펼치기', action: () => { for (const g of groups) g.collapsed = anyOpen; saveGroups(); renderGroups(); } },
    { sep: true },
    !others.length ? { label: '그룹 해제', disabled: true, hint: '마지막 그룹' }
      : !hasTerminals ? { label: '그룹 해제', action: () => removeGroup(gid, null) }
        : { label: '그룹 해제: 터미널 옮길 곳', sub: others.map((g) => ({ label: g.name, hint: g.id === target ? '기본' : '', action: () => removeGroup(gid, g.id) })) },
  ];
}

function terminalMenu(id) {
  const others = groups.filter((g) => g.id !== groupOf[id]);
  return [
    { label: '그룹으로 이동', sub: [...others.map((g) => ({ label: g.name, action: () => moveToGroup(id, g.id) })), ...(others.length ? [{ sep: true }] : []), { label: '새 그룹…', action: () => moveToNewGroup(id) }] },
    { label: '이름 바꾸기', hint: 'F2', action: () => startRename(id) },
    { label: '터미널 닫기', hint: 'Ctrl+Shift+W', action: () => closeTerminal(id) },
  ];
}

// ---------- menu ----------
// A small popup menu: items { label, hint, action, sub: [items], disabled } or { sep: true }.
let menuEl = null;
function closeMenu() {
  if (!menuEl) return;
  menuEl.remove();
  menuEl = null;
}
function openMenu(x, y, items) {
  closeMenu();
  menuEl = h('div', 'menu-pop');
  menuEl.setAttribute('role', 'menu');
  const build = (list, parent, left, top) => {
    const m = list === items ? menuEl : h('div', 'menu-pop sub');
    for (const it of list) {
      if (it.sep) { m.append(h('div', 'menu-sep')); continue; }
      const row = h('button', 'menu-item');
      row.type = 'button';
      row.setAttribute('role', 'menuitem');
      row.disabled = Boolean(it.disabled);
      if (it.icon) row.append(Icons.tile(it.icon));
      row.append(h('span', 'menu-label', it.label), h('span', 'menu-hint', it.sub ? '▸' : it.hint || ''));
      if (it.sub) {
        const open = () => {
          for (const s of m.querySelectorAll(':scope > .menu-pop.sub')) s.remove();
          const r = row.getBoundingClientRect();
          const sub = build(it.sub, m, r.right - 4, r.top - 4);
          m.append(sub);
          // No room on the right (a menu at the window's right edge): open to
          // the left of the menu rather than over it.
          const w = sub.getBoundingClientRect().width;
          if (r.right - 4 + w > window.innerWidth - 4) sub.style.left = `${Math.max(4, m.getBoundingClientRect().left - w + 4)}px`;
          fit(sub);
        };
        row.addEventListener('mouseenter', open);
        row.addEventListener('click', (e) => { e.stopPropagation(); open(); });
      } else if (!it.disabled) {
        row.addEventListener('click', (e) => { e.stopPropagation(); closeMenu(); it.action(); });
        row.addEventListener('mouseenter', () => { for (const s of m.querySelectorAll(':scope > .menu-pop.sub')) s.remove(); });
      }
      m.append(row);
    }
    if (parent) { m.style.left = `${left}px`; m.style.top = `${top}px`; }
    return m;
  };
  const fit = (m) => {
    const r = m.getBoundingClientRect();
    if (r.right > window.innerWidth - 4) m.style.left = `${Math.max(4, window.innerWidth - r.width - 4)}px`;
    if (r.bottom > window.innerHeight - 4) m.style.top = `${Math.max(4, window.innerHeight - r.height - 4)}px`;
  };
  build(items, null);
  menuEl.style.left = `${x}px`;
  menuEl.style.top = `${y}px`;
  document.body.append(menuEl);
  fit(menuEl);
  menuEl.querySelector('.menu-item:not(:disabled)')?.focus();
}
document.addEventListener('mousedown', (e) => { if (menuEl && !menuEl.contains(e.target)) closeMenu(); }, true);
document.addEventListener('keydown', (e) => { if (menuEl && e.key === 'Escape') { e.stopPropagation(); closeMenu(); } }, true);
window.addEventListener('blur', closeMenu);
window.addEventListener('resize', closeMenu);

$('#group-add').addEventListener('click', () => renameGroup(addGroup('새 그룹')));
renderGroups();

// ---------- pipelines ----------
// A graph the user draws freely: nodes, each optionally bound to a terminal
// session whose state it shows live, and arrows between them. It shows how
// the user arranged their sessions and what each is doing; it implies no
// order of work and starts, advances or enforces nothing. The automation
// rule "노드 정보 붙이기" can tell a bound session's Claude its
// node, memo and the nodes one arrow away (rulesSync). Pipelines (nodes,
// arrows, memos) are kept in localStorage; which terminal a node is bound to
// only for this run (sessionStorage), as terminal groups are.
const PIPE_KEY = 'pipelines';
const PIPE_CUR_KEY = 'pipelineCurrent';
const PIPE_BIND_KEY = 'pipelineBind';
const NODE_W = 168;
const NODE_H = 66;
// By ledStatus, plus none (no session bound) and ready (Claude started, no prompt yet).
// rest: a subagent node whose subagent is not running.
const PIPE_STATE_LABEL = { none: '세션 없음', ready: '준비됨', shell: '셸', working: '작업 중', waiting: '승인 대기', error: '오류', idle: '끝남', exited: '종료됨', rest: '쉬는 중' };
const readSession = (k) => { try { return JSON.parse(sessionStorage.getItem(k) || '{}') || {}; } catch { return {}; } };
const writeSession = (k, v) => { try { sessionStorage.setItem(k, JSON.stringify(v)); } catch { /* this run only */ } };
let pipelines = [];
try { pipelines = JSON.parse(readPref(PIPE_KEY, '[]')); } catch { pipelines = []; }
if (!Array.isArray(pipelines)) pipelines = [];
// The memo was saved as `prompt` before: same text, new key.
for (const p of pipelines) for (const n of p.nodes || []) if (n.memo === undefined && 'prompt' in n) { n.memo = n.prompt || ''; delete n.prompt; }
// The recommended pipeline comes with the app, once: deleting it sticks (the
// "새 보드" menu and the empty screen can add it again).
const PIPE_SEEDED_KEY = 'pipelineSeeded';
let pipeCur = readPref(PIPE_CUR_KEY, '');
const pipeBind = readSession(PIPE_BIND_KEY); // node id -> terminal id
const pipe = {
  view: 'terminal', editing: false, sel: null, selEdge: -1,
  els: {
    root: $('#pipeline'), title: $('#pipe-title'), pick: $('#pipe-pick'), edit: $('#pipe-edit'), editTools: $('#pipe-edit-tools'),
    add: $('#pipe-add'), delEdge: $('#pipe-del-edge'), done: $('#pipe-done'), canvas: $('#pipe-canvas'), world: $('#pipe-world'),
    edges: $('#pipe-edges'), nodes: $('#pipe-nodes'), props: $('#pipe-props'), empty: $('#pipe-empty'), strip: $('#pipe-strip'),
    openAll: $('#pipe-open-all'),
    switchBtns: [...document.querySelectorAll('#view-switch button')],
  },
};
const newPipeId = () => `p-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const savePipes = () => { writePref(PIPE_KEY, JSON.stringify(pipelines)); pipeRefresh(); };
if (readPref(PIPE_SEEDED_KEY, '') !== '1') {
  pipelines.push(ViewLogic.recommendedPipeline(newPipeId));
  if (!pipelines.some((p) => p.id === pipeCur)) pipeCur = pipelines[0].id;
  writePref(PIPE_KEY, JSON.stringify(pipelines));
  writePref(PIPE_CUR_KEY, pipeCur);
  writePref(PIPE_SEEDED_KEY, '1');
}
// Pipelines are shown as "보드"; the recommended one keeps its shipped name
// in step. Then the one shipped before subagent nodes: 구현 and 리뷰어 run
// inside 팀장's session (ViewLogic.subagentsInRecommended).
let pipesChanged = false;
for (const p of pipelines) if (p.name === '권장 개발 파이프라인') { p.name = '권장 개발 보드'; pipesChanged = true; }
if (pipelines.map(ViewLogic.subagentsInRecommended).some(Boolean) || pipesChanged) writePref(PIPE_KEY, JSON.stringify(pipelines));
const currentPipe = () => pipelines.find((p) => p.id === pipeCur) || pipelines[0] || null;
const boundTerminal = (nodeId) => (agents.has(pipeBind[nodeId]) ? pipeBind[nodeId] : null);
const nodeById = (id) => pipelines.flatMap((p) => p.nodes).find((n) => n.id === id) || null;
// A subagent node's host terminal: the one bound to the node it runs within.
const hostTerminal = (n) => (n.within ? boundTerminal(n.within) : null);
// A subagent node's state and tool (ViewLogic.subagentState).
function subState(n) {
  const tid = hostTerminal(n);
  const c = tid && agents.get(tid).info.claude;
  return ViewLogic.subagentState(n, c && c.agents);
}

// The node's state: its session's light, or none; a subagent node's from
// its host session.
function nodeState(n) {
  if (n.within) return subState(n).state;
  const tid = boundTerminal(n.id);
  if (!tid) return 'none';
  const { info } = agents.get(tid);
  const st = ledStatus(info);
  return st === 'shell' && info.claude && info.claude.session ? 'ready' : st;
}

function setView(view) {
  pipe.view = view;
  pipe.els.root.hidden = view !== 'pipeline';
  for (const b of pipe.els.switchBtns) b.setAttribute('aria-selected', String(b.dataset.view === view));
  if (view === 'pipeline') { renderPipeline(); pipe.els.root.focus(); } else { setPipeEditing(false); requestAnimationFrame(() => { fitActive(); agents.get(activeId)?.term.focus(); }); }
  renderStrip();
  renderFileTabs();
}

function setPipeEditing(on) {
  pipe.editing = on;
  pipe.sel = on ? pipe.sel : null;
  pipe.selEdge = -1;
  if (pipe.view === 'pipeline') renderPipeline();
}

// Re-drawn at most once a frame (session states change often).
let pipeFrame = 0;
function pipeRefresh() {
  if (pipeFrame) return;
  pipeFrame = requestAnimationFrame(() => {
    pipeFrame = 0;
    if (pipe.view === 'pipeline' && !pipe.dragging) renderPipeline();
    renderStrip();
    rememberSessions();
    rulesSync();
  });
}

// Each node keeps the last Claude session of its terminal (saved with the
// pipeline), so it can be reopened after the app restarts (reopenSession).
// Only once it got a prompt: a claude started and left without one has no
// conversation to resume and must not replace the one saved before.
function rememberSessions() {
  let changed = false;
  for (const p of pipelines) {
    for (const n of p.nodes) {
      const tid = boundTerminal(n.id);
      const s = tid && agents.get(tid).info.claude && agents.get(tid).info.claude.session;
      if (!s || !s.prompted) continue;
      const saved = { id: s.id, name: s.name || null, cwd: s.cwd || null, wsl: s.wsl || null };
      if (JSON.stringify(n.claude) === JSON.stringify(saved)) continue;
      n.claude = saved;
      changed = true;
    }
  }
  if (changed) writePref(PIPE_KEY, JSON.stringify(pipelines));
}

// Whether the node's saved session is the one running in its terminal now.
const sessionOpen = (n) => {
  const tid = boundTerminal(n.id);
  const s = tid && agents.get(tid).info.claude && agents.get(tid).info.claude.session;
  return Boolean(s && n.claude && s.id === n.claude.id);
};

// A new terminal named after the node, in the saved session's WSL distro and
// folder, running claude --resume (as a "new terminal" shortcut runs), then
// bound to the node.
async function reopenSession(n) {
  const lines = ViewLogic.resumeLines(n.claude, api.platform, n.agent);
  if (!lines.length) return;
  const tid = await typeShortcut({ newTerminal: true, name: n.name }, lines);
  if (tid && agents.has(tid)) bindNode(n.id, tid);
}

// Whether a Claude runs in the node's terminal now.
const claudeRunning = (n) => Boolean(nodeSessionOf(n.id) && nodeSessionOf(n.id).claude);

// Where a new Claude for the node starts: its last session's folder, else
// that of the terminal in view (its Claude's folder when one runs there).
function startPlace(n) {
  if (n.claude && n.claude.cwd) return { cwd: n.claude.cwd, wsl: n.claude.wsl || null };
  const a = agents.get(activeId);
  if (!a) return null;
  const s = a.info.claude && a.info.claude.session;
  return { cwd: (s && s.cwd) || a.info.cwd || null, wsl: (s && s.wsl) || a.info.wsl || null };
}

// A new terminal named after the node running a new Claude as its agent
// (claude --agent <agent>), bound to the node.
async function startNodeClaude(n) {
  const tid = await typeShortcut({ newTerminal: true, name: n.name }, ViewLogic.startLines(startPlace(n), api.platform, n.agent));
  if (tid && agents.has(tid)) bindNode(n.id, tid);
}

// Every node of the pipeline without a running Claude: its saved session
// reopened, else its agent started; nodes with neither are left alone. One
// after another, as each terminal's shell must be ready before typing.
const openable = (n) => !n.within && !claudeRunning(n) && Boolean(n.claude || n.agent);
let openingAll = false;
async function openAllSessions() {
  const p = currentPipe();
  if (!p || openingAll) return;
  openingAll = true;
  pipeRefresh();
  try {
    for (const n of p.nodes.filter(openable)) {
      if (n.claude) await reopenSession(n); else await startNodeClaude(n);
    }
  } finally {
    openingAll = false;
    pipeRefresh();
  }
}

// A node's session as ViewLogic.pipelineContext takes it.
function nodeSessionOf(nodeId) {
  const tid = boundTerminal(nodeId);
  if (!tid) return null;
  const c = agents.get(tid).info.claude;
  const s = c && c.session;
  return { claude: s && agents.get(tid).info.status !== 'exited' ? { id: s.id, name: s.name } : null };
}
// Terminal id -> its pipeline nodes as text for Claude, every pipeline.
function pipelineTexts() {
  const map = {};
  for (const p of pipelines) {
    for (const n of p.nodes) {
      const tid = boundTerminal(n.id);
      const text = tid && ViewLogic.pipelineContext(p, n.id, nodeSessionOf);
      if (text) map[tid] = map[tid] ? `${map[tid]}\n\n${text}` : text;
    }
  }
  return map;
}

function renderPipeline() {
  const p = currentPipe();
  const { els } = pipe;
  if (!els.title.querySelector('input')) els.title.textContent = p ? p.name : '보드'; // not while renaming
  els.openAll.hidden = !p || !p.nodes.some(openable);
  els.openAll.disabled = openingAll;
  els.edit.hidden = !p || pipe.editing;
  els.editTools.hidden = !pipe.editing;
  els.done.hidden = !pipe.editing;
  els.delEdge.hidden = pipe.selEdge < 0;
  els.root.classList.toggle('editing', pipe.editing);
  els.empty.hidden = Boolean(p);
  els.canvas.parentElement.hidden = !p;
  if (!p) { els.props.hidden = true; return; }
  const activeNodes = new Set(p.nodes.filter((n) => boundTerminal(n.id) === activeId).map((n) => n.id));
  // world size: the drawing plus room to grow
  const maxX = Math.max(0, ...p.nodes.map((n) => n.x + NODE_W)) + 240;
  const maxY = Math.max(0, ...p.nodes.map((n) => n.y + NODE_H)) + 200;
  els.world.style.width = `${maxX}px`;
  els.world.style.height = `${maxY}px`;
  els.edges.setAttribute('width', maxX);
  els.edges.setAttribute('height', maxY);

  const byId = new Map(p.nodes.map((n) => [n.id, n]));
  const ns = 'http://www.w3.org/2000/svg';
  const svg = (tag, attrs) => { const e = document.createElementNS(ns, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };
  const defs = svg('defs', {});
  for (const [id, color] of [['pipe-arrow', '#8e95a5'], ['pipe-arrow-sel', '#e3e6ec']]) {
    const m = svg('marker', { id, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto' });
    m.append(svg('path', { d: 'M0 0L10 5L0 10z', fill: color }));
    defs.append(m);
  }
  const paths = [defs];
  p.edges.forEach((e, i) => {
    const a = byId.get(e.from);
    const b = byId.get(e.to);
    if (!a || !b) return;
    const d = edgePath(a, b);
    const sel = i === pipe.selEdge;
    paths.push(svg('path', { d, class: `pipe-edge${sel ? ' sel' : ''}`, 'marker-end': `url(#${sel ? 'pipe-arrow-sel' : 'pipe-arrow'})` }));
    if (pipe.editing) {
      const hit = svg('path', { d, class: 'pipe-edge-hit' });
      hit.addEventListener('pointerdown', (ev) => { ev.stopPropagation(); pipe.selEdge = i; pipe.sel = null; renderPipeline(); });
      paths.push(hit);
    }
  });
  if (pipe.linking) paths.push(svg('path', { d: pipe.linking.d, class: 'pipe-edge linking' }));
  els.edges.replaceChildren(...paths);

  els.nodes.replaceChildren(...p.nodes.map((n) => {
    const st = nodeState(n);
    const tid = boundTerminal(n.id);
    const host = n.within ? nodeById(n.within) : null;
    const div = h('div', `pipe-node s-${st}${n.within ? ' sub' : ''}${activeNodes.has(n.id) || (host && activeNodes.has(host.id)) ? ' on' : ''}${pipe.sel === n.id ? ' sel' : ''}`);
    div.dataset.id = n.id;
    div.style.left = `${n.x}px`;
    div.style.top = `${n.y}px`;
    const info = tid ? agents.get(tid).info : null;
    const tool = n.within ? subState(n).tool : info && info.claude.tool;
    const label = `${PIPE_STATE_LABEL[st] || ''}${(st === 'working' || st === 'waiting') && tool ? ` ${tool}` : ''}`;
    // the session: its name, or its folder when it is named after the step;
    // for a subagent, the node it runs in
    const sessName = info ? displayName(info) : '';
    const sessText = host ? `↳ ${host.name} 안` : !info ? '' : sessName === n.name ? (info.cwd || '').split(/[\\/]/).filter(Boolean).pop() || sessName : sessName;
    div.append(h('div', 'pn-name ellipsis', n.name), h('div', 'pn-sess ellipsis', sessText), h('div', 'pn-state ellipsis', label));
    const claudeName = info && info.claude && info.claude.session && info.claude.session.name;
    const where = host ? `\n「${host.name}」 세션 안의 서브에이전트${n.agent ? ` (${n.agent})` : ''}` : info ? `\n터미널: ${displayName(info)}` : '\n세션 없음';
    div.title = `${n.name}${where}${claudeName ? `\nClaude 세션: ${claudeName}` : ''}${n.memo ? `\n메모: ${n.memo}` : ''}`;
    if (pipe.editing) {
      const handle = h('span', 'pn-handle');
      handle.title = '끌어서 다른 노드에 연결';
      handle.addEventListener('pointerdown', (ev) => startLink(ev, n));
      div.append(handle);
      div.addEventListener('pointerdown', (ev) => startDrag(ev, n, div));
    } else {
      div.addEventListener('click', () => openNode(n));
      div.addEventListener('contextmenu', (ev) => { ev.preventDefault(); openMenu(ev.clientX, ev.clientY, nodeMenu(n)); });
    }
    return div;
  }));
  renderProps(p);
}

// From the side of `a` that faces `b` to the facing side of `b`: right to
// left when `b` lies to the right, bottom to top when it lies below (top to
// bottom above); a step back on the same row (a loop) bends below both.
function edgePath(a, b) {
  const cx = (n) => n.x + NODE_W / 2;
  const curve = (x1, y1, x2, y2, horiz) => {
    const d = Math.max(30, Math.abs(horiz ? x2 - x1 : y2 - y1) / 2);
    return horiz ? `M${x1} ${y1} C${x1 + d} ${y1}, ${x2 - d} ${y2}, ${x2 - 2} ${y2}`
      : `M${x1} ${y1} C${x1} ${y1 + Math.sign(y2 - y1) * d}, ${x2} ${y2 - Math.sign(y2 - y1) * d}, ${x2} ${y2 - Math.sign(y2 - y1) * 2}`;
  };
  if (b.x > a.x + NODE_W + 10) return curve(a.x + NODE_W, a.y + NODE_H / 2, b.x, b.y + NODE_H / 2, true);
  if (b.y > a.y + NODE_H + 10) return curve(cx(a), a.y + NODE_H, cx(b), b.y, false);
  if (b.y + NODE_H + 10 < a.y) return curve(cx(a), a.y, cx(b), b.y + NODE_H, false);
  const low = Math.max(a.y, b.y) + NODE_H + 40;
  return `M${a.x + NODE_W / 2} ${a.y + NODE_H} C${a.x + NODE_W / 2} ${low}, ${b.x + NODE_W / 2} ${low}, ${b.x + NODE_W / 2} ${b.y + NODE_H + 2}`;
}

function openNode(n) {
  const tid = n.within ? hostTerminal(n) : boundTerminal(n.id);
  if (tid) { select(tid); setView('terminal'); return; }
  pipe.sel = n.id;
  setPipeEditing(true);
  if (pipe.view !== 'pipeline') setView('pipeline'); // from the strip over the terminal
}

function nodeMenu(n) {
  if (n.within) {
    return [
      { label: '→ 이동', disabled: !hostTerminal(n), action: () => openNode(n) },
      { sep: true },
      { label: '✏️ 편집', action: () => { pipe.sel = n.id; setPipeEditing(true); } },
    ];
  }
  const tid = boundTerminal(n.id);
  return [
    { label: '→ 이동', disabled: !tid, action: () => openNode(n) },
    ...(n.claude && !sessionOpen(n) ? [{ label: '↻ 세션 다시 열기', action: () => reopenSession(n) }] : []),
    ...(!claudeRunning(n) ? [{ label: '▶ Claude 시작', hint: n.agent || '', action: () => startNodeClaude(n) }] : []),
    { sep: true },
    { label: '✏️ 편집', action: () => { pipe.sel = n.id; setPipeEditing(true); } },
  ];
}

// ---------- editing ----------
function worldPoint(ev) {
  const r = pipe.els.world.getBoundingClientRect();
  return { x: ev.clientX - r.left, y: ev.clientY - r.top };
}

function startDrag(ev, n, div) {
  if (ev.button !== 0 || ev.target.classList.contains('pn-handle')) return;
  ev.preventDefault();
  const start = worldPoint(ev);
  const ox = n.x;
  const oy = n.y;
  let moved = false;
  pipe.dragging = true;
  const move = (e) => {
    const p = worldPoint(e);
    const dx = p.x - start.x;
    const dy = p.y - start.y;
    if (!moved && Math.abs(dx) + Math.abs(dy) < 4) return;
    moved = true;
    n.x = Math.max(0, Math.round((ox + dx) / 10) * 10);
    n.y = Math.max(0, Math.round((oy + dy) / 10) * 10);
    div.style.left = `${n.x}px`;
    div.style.top = `${n.y}px`;
    redrawEdges();
  };
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    pipe.dragging = false;
    if (moved) savePipes();
    pipe.sel = n.id;
    pipe.selEdge = -1;
    renderPipeline();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

// Only the edges, while a node is dragged.
function redrawEdges() {
  const p = currentPipe();
  if (!p) return;
  const byId = new Map(p.nodes.map((x) => [x.id, x]));
  const shown = [...pipe.els.edges.querySelectorAll('path.pipe-edge:not(.linking)')];
  const hits = [...pipe.els.edges.querySelectorAll('path.pipe-edge-hit')];
  let k = 0;
  p.edges.forEach((e) => {
    const a = byId.get(e.from);
    const b = byId.get(e.to);
    if (!a || !b) return;
    const d = edgePath(a, b);
    if (shown[k]) shown[k].setAttribute('d', d);
    if (hits[k]) hits[k].setAttribute('d', d);
    k++;
  });
}

function startLink(ev, from) {
  ev.preventDefault();
  ev.stopPropagation();
  const x1 = from.x + NODE_W;
  const y1 = from.y + NODE_H / 2;
  const move = (e) => {
    const p = worldPoint(e);
    pipe.linking = { d: `M${x1} ${y1} L${p.x} ${p.y}` };
    const line = pipe.els.edges.querySelector('path.linking');
    if (line) line.setAttribute('d', pipe.linking.d);
    else renderPipeline();
  };
  const up = (e) => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    pipe.linking = null;
    const target = document.elementFromPoint(e.clientX, e.clientY)?.closest('.pipe-node');
    const p = currentPipe();
    const to = target && target.dataset.id;
    if (p && to && to !== from.id && !p.edges.some((x) => x.from === from.id && x.to === to)) {
      p.edges.push({ from: from.id, to });
      savePipes();
    }
    renderPipeline();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

function renderProps(p) {
  const { props } = pipe.els;
  const n = pipe.editing && p.nodes.find((x) => x.id === pipe.sel);
  props.hidden = !n;
  if (!n) return;
  // Status updates redraw the graph while Claude works: keep what is being typed.
  if (props.dataset.node === n.id && props.contains(document.activeElement)) return;
  props.dataset.node = n.id;
  const name = h('input', 'pp-in');
  name.value = n.name;
  name.maxLength = 60;
  name.addEventListener('input', () => { n.name = name.value.trim() || '단계'; savePipes(); refreshNodeLabel(n); renderStrip(); });
  const sess = document.createElement('select');
  sess.className = 'pp-in';
  sess.append(new Option('없음', ''));
  for (const [tid, a] of agents) {
    const g = groupById(groupOf[tid]);
    sess.append(new Option(`${displayName(a.info)}${g ? ` (${g.name})` : ''}`, tid));
  }
  sess.append(new Option('＋ 새 터미널', '__new'));
  sess.value = boundTerminal(n.id) || '';
  sess.addEventListener('change', async () => {
    if (sess.value === '__new') {
      pipe.keepView = true; // stay on the graph while binding the step
      const tid = await newTerminal().finally(() => { pipe.keepView = false; });
      if (!n.name.startsWith('새 ')) { agents.get(tid).info.name = n.name; api.rename(tid, n.name); renderItem(tid); }
      bindNode(n.id, tid);
    } else bindNode(n.id, sess.value || null);
    renderPipeline();
  });
  const memo = document.createElement('textarea');
  memo.className = 'pp-in';
  memo.rows = 12;
  memo.value = n.memo || '';
  memo.addEventListener('input', () => { n.memo = memo.value; savePipes(); });
  const del = h('button', 'btn pp-del', '🗑 삭제');
  del.type = 'button';
  del.addEventListener('click', () => deleteNode(n.id));
  const field = (label, el) => { const l = h('label', 'pp-field'); l.append(h('span', null, label), el); return l; };
  const agent = h('input', 'pp-in mono');
  agent.value = n.agent || '';
  agent.placeholder = '비우면 claude';
  agent.spellcheck = false;
  agent.addEventListener('input', () => { const v = agent.value.trim(); if (v) n.agent = v; else delete n.agent; savePipes(); });
  // 종류: a terminal of its own, or a subagent inside another node's session.
  const hosts = p.nodes.filter((x) => x.id !== n.id && !x.within);
  const kind = document.createElement('select');
  kind.className = 'pp-in';
  kind.append(new Option('🖥️ 터미널', ''));
  for (const x of hosts) kind.append(new Option(`↳ ${x.name} 안 서브에이전트`, x.id));
  kind.value = n.within && hosts.some((x) => x.id === n.within) ? n.within : '';
  kind.addEventListener('change', () => {
    if (kind.value) {
      n.within = kind.value;
      bindNode(n.id, null);
      // Nodes inside this one move out with it: one level only.
      for (const x of p.nodes) if (x.within === n.id) delete x.within;
    } else delete n.within;
    savePipes();
    props.dataset.node = '';
    renderPipeline();
  });
  if (n.within) {
    agent.placeholder = '예: omni-pipeline:implementer';
    props.replaceChildren(h('h4', 'pp-h', '노드'), field('이름', name), field('종류', kind), field('에이전트', agent),
      h('div', 'pp-ro muted', '돌 때 자동 표시'), field('메모', memo), del);
    return;
  }
  props.replaceChildren(h('h4', 'pp-h', '노드'), field('이름', name), field('종류', kind), field('터미널', sess), field('에이전트', agent), claudeInfo(n), field('메모', memo), del);
}

// The node's Claude session, read-only (selectable to copy), and a way to
// reopen it when it is not the one running in its terminal.
function claudeInfo(n) {
  const box = h('div', 'pp-claude');
  box.append(h('span', 'pp-label', 'Claude 세션'));
  const button = (text, lines, action) => {
    const b = h('button', 'vbtn pp-reopen', text);
    b.type = 'button';
    b.title = `새 터미널에서 실행: ${lines.join(' → ')}`;
    b.addEventListener('click', action);
    return b;
  };
  if (!n.claude) box.append(h('div', 'pp-ro muted', '—'));
  else {
    const row = (label, value, mono) => { const r = h('div', 'pp-ro-row'); r.append(h('span', 'pp-ro-k', label), h('span', `pp-ro${mono ? ' mono' : ''}`, value)); return r; };
    box.append(row('이름', n.claude.name || '—'), row('id', n.claude.id, true), row('폴더', `${n.claude.cwd || '—'}${n.claude.wsl ? ` (WSL ${n.claude.wsl})` : ''}`, true));
  }
  if (claudeRunning(n)) { box.append(h('div', 'pp-ro muted', sessionOpen(n) ? '● 실행 중' : '● 다른 Claude 실행 중')); return box; }
  const actions = h('div', 'pp-actions');
  if (n.claude) actions.append(button('↻ 다시 열기', ViewLogic.resumeLines(n.claude, api.platform, n.agent), () => reopenSession(n)));
  actions.append(button(n.claude ? '▶ 새로' : '▶ 시작', ViewLogic.startLines(startPlace(n), api.platform, n.agent), () => startNodeClaude(n)));
  box.append(actions);
  return box;
}

function refreshNodeLabel(n) {
  const el = pipe.els.nodes.querySelector(`.pipe-node[data-id="${n.id}"] .pn-name`);
  if (el) el.textContent = n.name;
}

function bindNode(nodeId, tid) {
  if (tid) pipeBind[nodeId] = tid; else delete pipeBind[nodeId];
  writeSession(PIPE_BIND_KEY, pipeBind);
  for (const id of agents.keys()) renderItem(id);
  renderStrip();
  pipeRefresh();
}

function deleteNode(id) {
  const p = currentPipe();
  if (!p) return;
  p.nodes = p.nodes.filter((n) => n.id !== id);
  for (const n of p.nodes) if (n.within === id) delete n.within; // its subagents become plain nodes
  p.edges = p.edges.filter((e) => e.from !== id && e.to !== id);
  delete pipeBind[id];
  writeSession(PIPE_BIND_KEY, pipeBind);
  savePipes();
  pipe.sel = null;
  for (const tid of agents.keys()) renderItem(tid);
  renderPipeline();
  renderStrip();
}

function addNode() {
  const p = currentPipe();
  if (!p) return;
  const c = pipe.els.canvas;
  const k = p.nodes.length % 6;
  const n = { id: newPipeId(), name: '새 단계', x: Math.round((c.scrollLeft + 60 + k * 30) / 10) * 10, y: Math.round((c.scrollTop + 60 + k * 30) / 10) * 10, memo: '' };
  p.nodes.push(n);
  savePipes();
  pipe.sel = n.id;
  pipe.selEdge = -1;
  renderPipeline();
  pipe.els.props.querySelector('input')?.select();
}

function deleteSelectedEdge() {
  const p = currentPipe();
  if (!p || pipe.selEdge < 0) return;
  p.edges.splice(pipe.selEdge, 1);
  pipe.selEdge = -1;
  savePipes();
  renderPipeline();
  renderStrip();
}

// A new, empty pipeline, opened for editing with its name ready to type.
function createPipeline() {
  const p = { id: newPipeId(), name: '새 보드', nodes: [], edges: [] };
  pipelines.push(p);
  pipeCur = p.id;
  writePref(PIPE_CUR_KEY, pipeCur);
  savePipes();
  pipe.sel = null;
  setPipeEditing(true);
  renderStrip();
  renamePipeline();
}

// The recommended pipeline (팀장 → 구현 → 리뷰어), ready to bind terminals to.
function addRecommendedPipeline() {
  const p = ViewLogic.recommendedPipeline(newPipeId);
  pipelines.push(p);
  pipeCur = p.id;
  writePref(PIPE_CUR_KEY, pipeCur);
  savePipes();
  pipe.sel = null;
  setPipeEditing(false);
  renderStrip();
}

function renamePipeline() {
  const p = currentPipe();
  if (!p) return;
  const { title } = pipe.els;
  const input = h('input', 'rename');
  input.value = p.name;
  input.maxLength = 60;
  title.replaceChildren(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    if (save && input.value.trim()) { p.name = input.value.trim(); savePipes(); }
    title.textContent = p.name;
    renderStrip();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
}

function pipelineMenu() {
  const p = currentPipe();
  return [
    ...pipelines.map((x) => ({ label: x.name, hint: x.id === (p && p.id) ? '보는 중' : '', action: () => { pipeCur = x.id; writePref(PIPE_CUR_KEY, pipeCur); pipe.sel = null; setPipeEditing(false); renderStrip(); } })),
    ...(pipelines.length ? [{ sep: true }] : []),
    { label: '＋ 새 보드', sub: [{ label: '⬜ 빈 그래프', action: createPipeline }, { label: '⭐ 권장 개발 보드', action: addRecommendedPipeline }] },
    ...(p ? [
      { label: '✏️ 이름 바꾸기', action: renamePipeline },
      { label: '🗑 삭제', action: () => {
        if (!window.confirm(`보드 "${p.name}"을(를) 삭제할까요? 터미널은 그대로 둡니다.`)) return;
        pipelines = pipelines.filter((x) => x.id !== p.id);
        savePipes();
        pipeCur = pipelines[0] ? pipelines[0].id : '';
        writePref(PIPE_CUR_KEY, pipeCur);
        setPipeEditing(false);
        for (const id of agents.keys()) renderItem(id);
        renderStrip();
      } },
    ] : []),
  ];
}

// ---------- strip over the terminal ----------
// When the shown terminal is a step of the pipeline: the steps in flow order,
// the shown one marked. A step goes to its session; the name to the graph.
function renderStrip() {
  const { strip } = pipe.els;
  const p = currentPipe();
  const mine = p && activeId ? p.nodes.find((n) => boundTerminal(n.id) === activeId) : null;
  strip.hidden = !mine || pipe.view === 'pipeline';
  if (strip.hidden) return;
  const byId = new Map(p.nodes.map((n) => [n.id, n]));
  const title = h('button', 'strip-title', p.name);
  title.type = 'button';
  title.title = '보드 보기 (Ctrl+Shift+G)';
  title.addEventListener('click', () => setView('pipeline'));
  const parts = [title];
  // No arrows here: neighbours in this line need not be linked in the graph.
  ViewLogic.pipelineOrder(p).forEach((id) => {
    const n = byId.get(id);
    const st = nodeState(n);
    const chip = h('button', `strip-chip s-${st}${boundTerminal(id) === activeId ? ' on' : ''}`);
    chip.type = 'button';
    chip.append(h('i'), n.name);
    chip.title = PIPE_STATE_LABEL[st] || '';
    chip.addEventListener('click', () => openNode(n));
    parts.push(chip);
  });
  strip.replaceChildren(...parts);
}

// The step names of a terminal (sidebar tag).
function nodeNamesOf(tid) {
  const p = currentPipe();
  return p ? p.nodes.filter((n) => pipeBind[n.id] === tid).map((n) => n.name) : [];
}

for (const b of pipe.els.switchBtns) b.addEventListener('click', () => setView(b.dataset.view));
pipe.els.edit.addEventListener('click', () => setPipeEditing(true));
pipe.els.openAll.addEventListener('click', openAllSessions);
pipe.els.done.addEventListener('click', () => setPipeEditing(false));
pipe.els.add.addEventListener('click', addNode);
pipe.els.delEdge.addEventListener('click', deleteSelectedEdge);
pipe.els.pick.addEventListener('click', () => { const r = pipe.els.pick.getBoundingClientRect(); openMenu(r.left, r.bottom + 2, pipelineMenu()); });
pipe.els.title.addEventListener('dblclick', renamePipeline);
pipe.els.canvas.addEventListener('pointerdown', (e) => {
  if (!pipe.editing || e.target.closest('.pipe-node, .pipe-edge-hit')) return;
  pipe.sel = null;
  pipe.selEdge = -1;
  renderPipeline();
});
$('#pipe-create').addEventListener('click', createPipeline);
$('#pipe-create-recommended').addEventListener('click', addRecommendedPipeline);
document.addEventListener('keydown', (e) => {
  if (pipe.view !== 'pipeline' || e.target.closest('input, textarea, select')) return;
  if (e.key === 'Escape') { e.stopPropagation(); if (pipe.editing) setPipeEditing(false); else setView('terminal'); }
  if (pipe.editing && (e.key === 'Delete' || e.key === 'Backspace') && pipe.selEdge >= 0) { e.preventDefault(); deleteSelectedEdge(); }
});

// ---------- reorder ----------
// Drag a terminal in the sidebar, or Ctrl+Shift+PageUp/PageDown (Alt+Up/Down
// on a focused row). The main process keeps the order for page reloads.
let dragId = null;

// The sidebar is the order: groups one after another, and a terminal's group
// is the one it sits in.
function syncOrder() {
  const items = [...els.list.querySelectorAll('li.agent')].filter((li) => agents.has(li.dataset.id));
  for (const li of items) groupOf[li.dataset.id] = li.closest('li.group')?.dataset.gid;
  saveGroupOf();
  const reordered = new Map(items.map((li) => [li.dataset.id, agents.get(li.dataset.id)]));
  agents.clear();
  for (const [id, a] of reordered) agents.set(id, a);
  return items.map((li) => li.dataset.id);
}

function saveOrder() {
  api.reorder(syncOrder());
  renderList();
}

function moveTerminal(id, delta) {
  const li = agents.get(id)?.item;
  if (!li) return;
  // Within its group.
  if (delta < 0 && li.previousElementSibling) li.parentNode.insertBefore(li, li.previousElementSibling);
  else if (delta > 0 && li.nextElementSibling) li.parentNode.insertBefore(li.nextElementSibling, li);
  else return;
  saveOrder();
}

function clearDropMarks() {
  for (const el of els.list.querySelectorAll('.drop-before, .drop-after, .group-head.drop')) el.classList.remove('drop-before', 'drop-after', 'drop');
}

function enableDrag(item, id) {
  item.addEventListener('dragstart', (e) => {
    if (agents.get(id)?.renaming) { e.preventDefault(); return; }
    dragId = id;
    item.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', id);
  });
  item.addEventListener('dragend', () => {
    dragId = null;
    item.classList.remove('dragging');
    clearDropMarks();
  });
  item.addEventListener('dragover', (e) => {
    if (!dragId || dragId === id) return;
    e.preventDefault();
    const r = item.getBoundingClientRect();
    const after = e.clientY > r.top + r.height / 2;
    clearDropMarks();
    item.classList.add(after ? 'drop-after' : 'drop-before');
  });
  item.addEventListener('drop', (e) => {
    e.preventDefault();
    const moving = dragId && dragId !== id ? agents.get(dragId)?.item : null;
    const after = item.classList.contains('drop-after');
    clearDropMarks();
    if (!moving) return;
    item.parentNode.insertBefore(moving, after ? item.nextSibling : item);
    saveOrder();
  });
}

// ---------- tmux pane focus ----------
async function focusPane(id, target) {
  select(id);
  const ok = await api.focusPane(id, target).catch(() => false);
  const a = agents.get(id);
  if (!ok && a) {
    a.item.classList.add('focus-failed');
    setTimeout(() => a.item.classList.remove('focus-failed'), 600);
  }
}

// ---------- rename ----------
// Double-click a name (sidebar or top bar) or press F2 on a row. Enter or
// leaving the box saves; Esc cancels; an empty name follows the folder again.
function startRename(id) {
  const a = agents.get(id);
  if (!a || a.renaming) return;
  a.renaming = true;
  const nameEl = a.item.querySelector('.agent-name');
  const input = document.createElement('input');
  input.className = 'rename';
  const initial = a.info.name || displayName(a.info);
  input.value = initial;
  input.maxLength = 80;
  input.setAttribute('aria-label', '터미널 이름');
  nameEl.replaceChildren(input);
  input.focus();
  input.select();
  let done = false;
  let ready = false; // ignore a blur from the click that opened the box
  requestAnimationFrame(() => requestAnimationFrame(() => { ready = true; if (document.activeElement !== input) { input.focus(); input.select(); } }));
  const finish = (save) => {
    if (done) return;
    done = true;
    a.renaming = false;
    // Unchanged text is not saved: the name keeps following the folder.
    if (save && input.value.trim() !== initial) {
      const name = input.value.trim();
      a.info.name = name || null;
      api.rename(id, name);
    }
    renderItem(id);
    if (id === activeId) a.term.focus();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('dblclick', (e) => e.stopPropagation());
  input.addEventListener('blur', () => { if (ready) finish(true); });
}

els.activeName.title = '더블클릭해서 이름 바꾸기';
els.activeName.addEventListener('dblclick', () => { if (activeId) startRename(activeId); });

els.banner.title = '클릭해서 닫기';
els.banner.addEventListener('click', () => {
  const a = agents.get(activeId);
  if (!a) return;
  a.info.errorDismissed = a.info.error;
  if (a.info.claude && a.info.claude.message) a.info.claude = { ...a.info.claude, message: null };
  renderItem(activeId);
});

function update(id, patch) {
  const a = agents.get(id);
  if (!a) return;
  if ('claude' in patch) notifyClaude(id, a, patch.claude);
  if (id === activeId && 'cwd' in patch && patch.cwd !== a.info.cwd) { loadConfig(); loadGit(); loadTree(); setTimeout(syncPreview, 0); } // new project
  if ('cwd' in patch && patch.cwd !== a.info.cwd) checkTabsProject(id);
  Object.assign(a.info, patch);
  renderItem(id);
  if (id === activeId && 'claude' in patch) renderCtxDetail();
}

// ---------- UI -> terminal ----------

els.newTerminal.addEventListener('click', () => newTerminal());
document.addEventListener('keydown', (e) => {
  if (!isShortcut(e)) return;
  e.preventDefault();
  const target = navTarget(e);
  if (target !== null) { select(target); return; } // repeat allowed: hold Ctrl+Tab to cycle
  if (!e.repeat) SHORTCUTS[e.code]();
});

function applyFontSize(size) {
  fontSize = size;
  els.fontSize.value = String(size);
  els.fontSizeValue.textContent = String(size);
  for (const a of agents.values()) a.term.options.fontSize = size;
  fitActive();
  writePref('fontSize', size);
}
els.fontSize.addEventListener('input', () => applyFontSize(Number(els.fontSize.value)));

// ---------- drag handles ----------
// The borders between areas. `start` runs on pointerdown and returns
// { move(ev), end(ev) }; end gets the last pointer position, also when the
// drag is cancelled (e.g. the window loses the pointer).
function dragResize(handle, bodyClass, start) {
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add(bodyClass);
    const { move, end } = start();
    let last = e;
    const onMove = (ev) => { last = ev; move(ev); };
    const finish = (ev) => {
      if (ev.type === 'pointerup') last = ev;
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', finish);
      handle.removeEventListener('pointercancel', finish);
      if (handle.hasPointerCapture(ev.pointerId)) handle.releasePointerCapture(ev.pointerId);
      document.body.classList.remove(bodyClass);
      end(last);
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
  });
}

// ---------- side panel widths ----------
// The sidebar (left) and the inspector (right) each have a chosen width, but
// the terminal always keeps MIN_TERMINAL_W: a panel being dragged stops at
// that limit, and a narrower window shrinks the inspector first, then the
// sidebar, without changing the chosen widths.
const app = document.querySelector('.app');
const SIDEBAR = { def: 300, min: 200, max: 600 };
const INSPECTOR = { def: 320, min: 240, max: 640 };
const MIN_TERMINAL_W = 360;
const clampTo = (lim, w) => {
  const n = Number(w);
  return Math.round(Math.min(lim.max, Math.max(lim.min, Number.isFinite(n) && w !== '' ? n : lim.def)));
};
const panelW = {
  sidebar: clampTo(SIDEBAR, readPref('sidebarWidth', SIDEBAR.def)),
  inspector: clampTo(INSPECTOR, readPref('inspectorWidth', INSPECTOR.def)),
};
const shownW = { ...panelW };
const sidebarOpen = () => !app.classList.contains('collapsed');
const inspectorOpen = () => !app.classList.contains('inspector-closed');

function applyPanelWidths() {
  let side = sidebarOpen() ? panelW.sidebar : 0;
  let insp = inspectorOpen() ? panelW.inspector : 0;
  let over = side + insp + MIN_TERMINAL_W - window.innerWidth;
  if (over > 0 && insp) { const cut = Math.min(over, insp - INSPECTOR.min); insp -= cut; over -= cut; }
  if (over > 0 && side) side -= Math.min(over, side - SIDEBAR.min);
  if (side) shownW.sidebar = side;
  if (insp) shownW.inspector = insp;
  document.documentElement.style.setProperty('--sidebar-w', `${shownW.sidebar}px`);
  document.documentElement.style.setProperty('--inspector-w', `${shownW.inspector}px`);
  requestAnimationFrame(fitActive);
}

// A new chosen width for one panel, limited by the other one as shown now.
function setPanelWidth(which, w, save) {
  const lim = which === 'sidebar' ? SIDEBAR : INSPECTOR;
  const otherOpen = which === 'sidebar' ? inspectorOpen() : sidebarOpen();
  const other = otherOpen ? shownW[which === 'sidebar' ? 'inspector' : 'sidebar'] : 0;
  const room = window.innerWidth - MIN_TERMINAL_W - other;
  panelW[which] = Math.max(lim.min, Math.min(clampTo(lim, w), Math.floor(room)));
  if (save) writePref(which === 'sidebar' ? 'sidebarWidth' : 'inspectorWidth', panelW[which]);
  applyPanelWidths();
}

window.addEventListener('resize', applyPanelWidths);

// ---------- sidebar width and collapse ----------
// Drag the sidebar's right edge (double-click: default width), or collapse it
// with the top-bar button / Ctrl+Shift+B. Both are remembered.
const sidebarToggle = $('#sidebar-toggle');
const resizer = $('#sidebar-resizer');

function setSidebarWidth(w, save = true) {
  setPanelWidth('sidebar', w, save);
}

function setSidebarCollapsed(on) {
  app.classList.toggle('collapsed', on);
  sidebarToggle.setAttribute('aria-pressed', String(on));
  writePref('sidebarCollapsed', on);
  applyPanelWidths();
}

dragResize(resizer, 'resizing', () => {
  const left = app.getBoundingClientRect().left;
  return {
    move: (ev) => setSidebarWidth(ev.clientX - left, false),
    end: (ev) => setSidebarWidth(ev.clientX - left),
  };
});
resizer.addEventListener('dblclick', () => setSidebarWidth(SIDEBAR.def));
sidebarToggle.addEventListener('click', () => {
  setSidebarCollapsed(!app.classList.contains('collapsed'));
  agents.get(activeId)?.term.focus();
});
setSidebarCollapsed(readPref('sidebarCollapsed', 'false') === 'true');

// ---------- shortcuts ----------
// A saved list of two kinds. A command shortcut types its lines into a
// terminal, one line at a time: each line waits until the previous one's
// output has settled.
// A line that enters WSL (`wsl -d Ubuntu`) waits longer: until the shell
// inside reports in (its first prompt), since WSL may start silently for
// seconds and a line typed before its shell exists is lost. A new terminal
// likewise waits for its shell's first report. Works the same on Windows,
// WSL and Linux because it is just typing.
// A prompt shortcut sends its text as one message to the Claude running in
// the shown terminal (see sendPrompt). Shortcuts saved before kinds existed
// have no `kind` and are commands.
const scEls = {
  list: $('#shortcut-list'), empty: $('#shortcut-empty'), add: $('#shortcut-add'),
  form: $('#shortcut-form'), cancel: $('#shortcut-cancel'),
};
let shortcuts = [];
try { shortcuts = JSON.parse(readPref('shortcuts', '[]')); } catch { shortcuts = []; }
if (!Array.isArray(shortcuts)) shortcuts = [];
let editingShortcut = null; // id being edited, or 'new'

const saveShortcuts = () => writePref('shortcuts', JSON.stringify(shortcuts));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Resolves once the terminal printed nothing for `quietMs` (or after `maxMs`).
async function waitQuiet(id, quietMs = 500, maxMs = 8000) {
  const start = Date.now();
  await sleep(quietMs);
  for (;;) {
    const a = agents.get(id);
    if (!a) return;
    if (Date.now() - (a.lastDataAt || 0) >= quietMs || Date.now() - start >= maxMs) return;
    await sleep(100);
  }
}

// When each terminal's shell last reported in (its prompt's folder). Kept
// apart from `agents`: a new terminal's first report may come before it is
// listed.
const shellSeen = new Map();

// Resolves once terminal `id`'s shell is ready for the next line after one
// sent at `sentAt` (view-logic.js shellReady), or after `maxMs` anyway.
async function waitShell(id, sentAt, { lateMs = 500, maxMs = 30000 } = {}) {
  for (;;) {
    const a = agents.get(id);
    if (!a) return; // closed meanwhile
    const now = Date.now();
    const b = a.term.buffer.active;
    const cursorLine = b.getLine(b.baseY + b.cursorY);
    const prompt = ViewLogic.promptLike(cursorLine ? cursorLine.translateToString(false).slice(0, b.cursorX) : '');
    if (ViewLogic.shellReady({ reportAt: shellSeen.get(id) || 0, lastDataAt: a.lastDataAt || 0, sentAt, now, prompt, lateMs })) return;
    if (now - sentAt >= maxMs) return;
    await sleep(100);
  }
}

const runningShortcuts = new Set(); // a second click while one runs is ignored

async function runShortcut(sc) {
  const lines = sc.command.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim());
  if (!lines.length || runningShortcuts.has(sc.id)) return;
  runningShortcuts.add(sc.id);
  try {
    if (sc.kind === 'prompt') await sendPrompt(sc);
    else await typeShortcut(sc, lines);
  } finally {
    runningShortcuts.delete(sc.id);
  }
}

// A prompt goes only to a Claude ready for input (ViewLogic.promptBlock: not
// a plain shell, not an open approval dialog). ViewLogic.promptInput makes it one message
// (pasted when the program has bracketed paste on, as Claude's input does).
// Enter follows separately, as sendLine does: text and Enter in one write
// can be taken as a paste and not sent.
async function sendPrompt(sc) {
  const id = activeId;
  const a = agents.get(id);
  const block = a ? ViewLogic.promptBlock(a.info) : 'no-claude';
  if (block) {
    shortcutNotice(sc.id, block === 'waiting' ? 'Claude가 승인을 기다리는 중이라 보내지 않음' : '이 터미널에 Claude가 없어 보내지 않음');
    return;
  }
  api.write(id, ViewLogic.promptInput(sc.command, a.term.modes.bracketedPasteMode));
  await sleep(120);
  api.write(id, '\r');
  a.term.focus();
}

// A short message in place of a shortcut's second line.
const scNotices = new Map(); // id -> text
function shortcutNotice(id, text) {
  scNotices.set(id, text);
  renderShortcuts();
  setTimeout(() => { if (scNotices.get(id) === text) { scNotices.delete(id); renderShortcuts(); } }, 2500);
}

// Kind icons: a terminal for commands, a speech bubble for prompts.
const SC_ICONS = {
  command: '<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="2" fill="none" stroke="currentColor"/><path d="M4 6l2.5 2L4 10" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/><path d="M8 10.5h4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
  prompt: '<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 2.5h10a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 13 11.5H7l-3.5 2.5v-2.5H3A1.5 1.5 0 0 1 1.5 10V4A1.5 1.5 0 0 1 3 2.5z" fill="currentColor"/><path d="M4.5 6h7M4.5 8.5h4.5" stroke="var(--bg)" stroke-width="1.3" stroke-linecap="round"/></svg>',
};

async function typeShortcut(sc, lines) {
  let id = activeId;
  if (sc.newTerminal || !id) {
    const opened = Date.now();
    id = await newTerminal();
    if (sc.name) { agents.get(id).info.name = sc.name; api.rename(id, sc.name); renderItem(id); }
    await waitShell(id, opened - 1, { lateMs: 0, maxMs: 15000 }); // first prompt
    await waitQuiet(id, 300);
  }
  for (const line of lines) {
    if (!agents.has(id)) return;
    const sent = Date.now();
    api.sendLine(id, line);
    if (ViewLogic.entersWsl(line)) {
      // While wsl runs, the shell outside does not prompt: a report now is
      // the WSL shell's (or that of a wsl that failed at once).
      await waitShell(id, sent);
      await waitQuiet(id, 300);
    } else {
      await waitQuiet(id);
    }
  }
  agents.get(id)?.term.focus();
  return id;
}

function renderShortcuts() {
  scEls.empty.hidden = shortcuts.length > 0 || !scEls.form.hidden;
  $('#shortcut-count').textContent = String(shortcuts.length);
  scEls.list.replaceChildren(...shortcuts.flatMap((sc) => {
    const li = h('li', 'shortcut');
    // Editing: the form opens right under the item being edited.
    const editingThis = editingShortcut === sc.id && !scEls.form.hidden;
    if (editingThis) li.classList.add('editing');
    li.tabIndex = 0;
    const first = sc.command.split(/\r?\n/).find((l) => l.trim()) || '';
    const more = sc.command.split(/\r?\n/).filter((l) => l.trim()).length - 1;
    const prompt = sc.kind === 'prompt';
    const notice = scNotices.get(sc.id);
    const meta = h('span', 'shortcut-meta');
    const sub = h('div', `shortcut-cmd ellipsis${prompt ? ' prompt' : ''}${notice ? ' notice' : ''}`, notice || (more > 0 ? `${first}  (+${more})` : first));
    meta.append(h('div', 'shortcut-name ellipsis', sc.name), sub);
    const edit = h('button', 'shortcut-btn', '✎');
    edit.title = '편집';
    const del = h('button', 'shortcut-btn', '✕');
    del.title = '삭제';
    const icon = h('span', `shortcut-icon${!prompt && sc.newTerminal ? ' new' : ''}`);
    icon.dataset.kind = prompt ? 'prompt' : 'command';
    icon.innerHTML = SC_ICONS[icon.dataset.kind];
    icon.title = prompt ? '프롬프트: 현재 터미널의 Claude에게 보냄' : sc.newTerminal ? '명령: 새 터미널에서 실행' : '명령: 현재 터미널에서 실행';
    li.append(icon, meta, edit, del);
    li.title = `${icon.title}\n${sc.command}`;
    li.addEventListener('click', () => runShortcut(sc));
    li.addEventListener('keydown', (e) => {
      if (e.target !== li) return;
      if (e.key === 'Enter') runShortcut(sc);
      if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { e.preventDefault(); moveShortcut(sc.id, e.key === 'ArrowUp' ? -1 : 1); }
    });
    if (!editingThis) enableShortcutDrag(li, sc.id);
    edit.addEventListener('click', (e) => { e.stopPropagation(); openShortcutForm(sc); });
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!window.confirm(`바로가기 "${sc.name}"을(를) 삭제할까요?`)) return;
      shortcuts = shortcuts.filter((x) => x.id !== sc.id);
      if (editingShortcut === sc.id) { editingShortcut = null; scEls.form.hidden = true; }
      saveShortcuts();
      renderShortcuts();
    });
    if (!editingThis) return [li];
    const slot = h('li', 'shortcut-edit-slot');
    slot.append(scEls.form);
    return [li, slot];
  }));
  // Adding a new one (or nothing open): the form sits below the list.
  if (editingShortcut === null || editingShortcut === 'new') scEls.empty.after(scEls.form);
}

// Order: drag an item, or Alt+Up/Down on a focused one (as terminals).
let scDragId = null;

function moveShortcut(id, delta) {
  const i = shortcuts.findIndex((x) => x.id === id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= shortcuts.length) return;
  [shortcuts[i], shortcuts[j]] = [shortcuts[j], shortcuts[i]];
  saveShortcuts();
  renderShortcuts();
  scEls.list.querySelector(`li.shortcut[data-id="${CSS.escape(id)}"]`)?.focus();
}

function enableShortcutDrag(li, id) {
  li.dataset.id = id;
  li.draggable = true;
  const clear = () => { for (const el of scEls.list.querySelectorAll('.drop-before, .drop-after')) el.classList.remove('drop-before', 'drop-after'); };
  li.addEventListener('dragstart', (e) => {
    scDragId = id;
    li.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', id);
  });
  li.addEventListener('dragend', () => { scDragId = null; li.classList.remove('dragging'); clear(); });
  li.addEventListener('dragover', (e) => {
    if (!scDragId || scDragId === id) return;
    e.preventDefault();
    const r = li.getBoundingClientRect();
    clear();
    li.classList.add(e.clientY > r.top + r.height / 2 ? 'drop-after' : 'drop-before');
  });
  li.addEventListener('drop', (e) => {
    e.preventDefault();
    const after = li.classList.contains('drop-after');
    clear();
    const moving = shortcuts.find((x) => x.id === scDragId);
    if (!moving || scDragId === id) return;
    const rest = shortcuts.filter((x) => x !== moving);
    rest.splice(rest.findIndex((x) => x.id === id) + (after ? 1 : 0), 0, moving);
    shortcuts = rest;
    saveShortcuts();
    renderShortcuts();
  });
}

function openShortcutForm(sc) {
  editingShortcut = sc ? sc.id : 'new';
  const f = scEls.form.elements;
  f.name.value = sc ? sc.name : '';
  f.command.value = sc ? sc.command : '';
  fitCommandBox();
  f.newTerminal.checked = sc ? sc.newTerminal : true;
  f.kind.value = sc && sc.kind === 'prompt' ? 'prompt' : 'command';
  syncShortcutKind();
  scEls.form.hidden = false;
  renderShortcuts();
  f.name.focus({ preventScroll: true });
  // The whole form, down to its buttons, in view inside the shortcuts area.
  scEls.form.scrollIntoView({ block: 'nearest' });
}

function closeShortcutForm() {
  editingShortcut = null;
  scEls.form.hidden = true;
  renderShortcuts();
}

// The command box grows with its lines (3 to 8), so a whole shortcut is visible.
function fitCommandBox() {
  const box = scEls.form.elements.command;
  box.rows = Math.min(8, Math.max(3, box.value.split('\n').length));
}
scEls.form.elements.command.addEventListener('input', fitCommandBox);

// The form follows the kind: a prompt always goes to the shown terminal.
function syncShortcutKind() {
  const f = scEls.form.elements;
  const prompt = f.kind.value === 'prompt';
  scEls.form.querySelector('.sc-new').hidden = prompt;
  f.command.placeholder = prompt
    ? 'Claude에게 보낼 프롬프트\n예) 코드 검토 진행해줘. 작업에 지장 있는 것만'
    : '한 줄에 명령 하나\n예) wsl ~\n    cd sample-app\n    tmux attach -t sample';
}
for (const r of scEls.form.querySelectorAll('input[name="kind"]')) r.addEventListener('change', syncShortcutKind);

scEls.add.addEventListener('click', () => openShortcutForm(null));
scEls.cancel.addEventListener('click', () => closeShortcutForm());
scEls.form.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') closeShortcutForm(); });
scEls.form.addEventListener('submit', (e) => {
  e.preventDefault();
  const f = scEls.form.elements;
  const item = {
    id: editingShortcut === 'new' ? `sc-${Date.now().toString(36)}` : editingShortcut,
    name: f.name.value.trim().slice(0, 80),
    command: f.command.value.replace(/\s+$/, ''),
    kind: f.kind.value === 'prompt' ? 'prompt' : 'command',
    newTerminal: f.kind.value !== 'prompt' && f.newTerminal.checked,
  };
  if (!item.name || !item.command.trim()) return;
  const i = shortcuts.findIndex((x) => x.id === item.id);
  if (i >= 0) shortcuts[i] = item; else shortcuts.push(item);
  saveShortcuts();
  closeShortcutForm();
});
renderShortcuts();

// ---------- copy, paste, search ----------
function copySelection(id) {
  const a = agents.get(id);
  if (!a || !a.term.hasSelection()) return;
  api.clipboardWrite(a.term.getSelection());
  a.term.clearSelection();
}

async function pasteInto(id) {
  const a = agents.get(id);
  if (!a) return;
  let text = '';
  try { text = await api.clipboardRead(); } catch { return; }
  if (text) a.term.paste(text); // honours bracketed paste, like typing it
  a.term.focus();
}

const searchEls = {
  bar: $('#search-bar'), input: $('#search-input'), count: $('#search-count'),
  prev: $('#search-prev'), next: $('#search-next'), close: $('#search-close'),
};
const SEARCH_LOOK = {
  decorations: {
    // Distinct from the selection colour (#3a3f4f), which also marks the active match.
    matchBackground: '#2b4a6b',
    matchOverviewRuler: '#6ea8fe',
    activeMatchBackground: '#8a5a12', // as the file viewer's current match
    activeMatchBorder: '#e9b44c',
    activeMatchColorOverviewRuler: '#e9b44c',
  },
};

function openSearch() {
  const a = agents.get(activeId);
  if (!a) return;
  const sel = a.term.hasSelection() ? a.term.getSelection() : '';
  if (sel && !sel.includes('\n')) searchEls.input.value = sel;
  searchEls.bar.hidden = false;
  searchEls.input.focus();
  searchEls.input.select();
  if (searchEls.input.value) findInTerminal(1, true);
}

function closeSearch(focus = true) {
  if (searchEls.bar.hidden) return;
  searchEls.bar.hidden = true;
  searchEls.count.textContent = '';
  for (const a of agents.values()) a.search.clearDecorations();
  if (focus) agents.get(activeId)?.term.focus();
}

function findInTerminal(dir, incremental = false) {
  const a = agents.get(activeId);
  const q = searchEls.input.value;
  if (!a) return;
  if (!q) { a.search.clearDecorations(); searchEls.count.textContent = ''; return; }
  const opts = { ...SEARCH_LOOK, incremental };
  const found = dir < 0 ? a.search.findPrevious(q, opts) : a.search.findNext(q, opts);
  if (!found) searchEls.count.textContent = '없음';
}

function showSearchCount({ resultIndex, resultCount }) {
  if (searchEls.bar.hidden) return;
  searchEls.count.textContent = resultCount === 0 ? '없음'
    : resultIndex >= 0 ? `${resultIndex + 1}/${resultCount}` : `${resultCount}건`;
}

searchEls.input.addEventListener('input', () => findInTerminal(1, true));
searchEls.input.addEventListener('keydown', (e) => {
  e.stopPropagation(); // Ctrl+Shift+V/A/C here act on the search box, not the terminal
  if (e.key === 'Enter') { e.preventDefault(); findInTerminal(e.shiftKey ? -1 : 1); }
  if (e.key === 'Escape') { e.preventDefault(); closeSearch(); }
});
searchEls.next.addEventListener('click', () => findInTerminal(1));
searchEls.prev.addEventListener('click', () => findInTerminal(-1));
searchEls.close.addEventListener('click', () => closeSearch());

// ---------- Claude config list ----------
// Skills, plugins, hooks, subagents and MCP servers for the active terminal's
// project, read by the main process (claude-config.js). Reloaded when the
// terminal or its folder changes, on window focus, and with the ⟳ button.
const cfgEls = { body: $('#config-body'), project: $('#config-project'), refresh: $('#config-refresh') };
const CFG_GROUPS = [
  ['skills', '스킬', (x) => [x.name, x.source, x.description]],
  ['plugins', '플러그인', (x) => [`${x.name}${x.version ? ` ${x.version}` : ''}`, x.missing ? '미설치' : x.enabled ? (x.marketplace || '') : '꺼짐', `${x.id}${x.scope ? ` (${x.scope})` : ''}`]],
  ['hooks', '훅', (x) => [`${x.event}${x.matcher ? ` (${x.matcher})` : ''}`, x.omni ? 'Omni' : x.source, `${x.type}: ${x.target}`]],
  ['agents', '서브에이전트', (x) => [x.name, x.source, x.description]],
  ['mcp', 'MCP 서버', (x) => [x.name, x.source, `${x.type}: ${x.description}`]],
];
let cfgTimer = null;
let cfgStale = true; // skipped while hidden; read when the tab opens
let lastConfigAt = 0;
let cfgOpen = {};
try { cfgOpen = JSON.parse(readPref('cfgOpen', '{"skills":true}')); } catch { cfgOpen = { skills: true }; }

function loadConfig(delay = 150) {
  clearTimeout(cfgTimer);
  cfgTimer = setTimeout(async () => {
    const id = activeId;
    if (!id || !api.claudeConfig || !configVisible()) { cfgStale = true; return; }
    cfgStale = false;
    let data = null;
    try { data = await api.claudeConfig(id); } catch { data = null; }
    lastConfigAt = Date.now();
    if (id === activeId) renderConfig(data, id); // null shows '읽을 수 없습니다', not the previous list
  }, delay);
}

let cfgFor = null; // the terminal the shown config belongs to

function renderConfig(data, id = activeId) {
  cfgFor = id;
  if (!data) {
    cfgEls.project.textContent = '';
    cfgEls.body.replaceChildren(h('div', 'cfg-empty', '읽을 수 없습니다'));
    return;
  }
  cfgEls.project.textContent = data.project ? `프로젝트: ${data.project}` : '';
  cfgEls.project.title = data.project || '';
  cfgEls.body.replaceChildren(...CFG_GROUPS.map(([key, label, row]) => {
    const items = data[key] || [];
    const d = document.createElement('details');
    d.className = 'cfg-group';
    d.open = Boolean(cfgOpen[key]);
    const sum = document.createElement('summary');
    sum.append(h('span', null, label), h('span', 'count', String(items.length)));
    d.append(sum);
    d.addEventListener('toggle', () => { cfgOpen[key] = d.open; writePref('cfgOpen', JSON.stringify(cfgOpen)); });
    if (!items.length) { d.append(h('div', 'cfg-empty', '없음')); return d; }
    const ul = h('ul', 'cfg-list');
    for (const x of items) {
      const [fullName, rawSrc, tip] = row(x);
      // Plugin items: "omni-core:test" + "플러그인 omni-core" would
      // say the plugin twice; show the short name with the plugin as source.
      const plugin = /^플러그인 (.+)$/.exec(rawSrc || '');
      const name = plugin ? fullName.replace(`${plugin[1]}:`, '') : fullName;
      const src = plugin ? plugin[1] : rawSrc;
      const li = h('li', 'cfg-item');
      if (key === 'plugins' && (!x.enabled || x.missing)) li.classList.add('off');
      if (key === 'hooks' && x.omni) li.classList.add('omni');
      li.title = [fullName, plugin ? `플러그인: ${plugin[1]}` : rawSrc, tip].filter(Boolean).join('\n');
      li.append(h('span', 'cfg-name', name), h('span', 'cfg-src', src || ''));
      if (x.file) {
        // Its file (SKILL.md, agent or command file, settings, README) in the viewer.
        li.classList.add('has-file');
        li.title += `\n\n${x.file}\n클릭: 파일 보기`;
        li.addEventListener('click', () => openConfigFile(cfgFor, x.file));
      }
      ul.append(li);
    }
    d.append(ul);
    return d;
  }));
}

cfgEls.refresh.addEventListener('click', () => {
  if (inspectorTab === 'git') loadGit(0);
  else if (inspectorTab === 'files') loadTree(0, true);
  else loadConfig(0);
});
// Coming back to the window: re-read, but not more than every 5s (the scan
// is synchronous file I/O in the main process, slow over \\wsl.localhost).
window.addEventListener('focus', () => { if (Date.now() - lastConfigAt > 5000) loadConfig(); });

// ---------- skills the app brings (스킬 tab) ----------
// The repository's omni-pipeline plugin (claude-code/plugins/omni-pipeline):
// the claude of every app terminal gets it (src/shell-init), so its skills
// work without installing anything. This page says what each does and how to
// call it; the skill files open in the viewer.
const skillsEls = { status: $('#sk-status'), body: $('#sk-body') };
// What each skill is for, in a line a newcomer reads first. A skill not
// listed here shows the first paragraph of its SKILL.md instead.
const SKILL_GUIDE = {
  develop: { when: '', say: '개발 파이프라인으로 진행해줘' }, // its card says enough with the calls and steps
  build: { when: '승인된 SPEC을 구현자에게 맡깁니다. 보통 develop이 분업일 때 부릅니다.' },
  'spec-check': { when: '끝난 변경을 SPEC 기준으로 리뷰어에게 확인받습니다. 보통 develop이 리뷰 단계에서 부릅니다.' },
};
const AGENT_GUIDE = {
  lead: '팀장 · 사용자와 대화하며 develop을 진행',
  router: '구성 판단 · 혼자 / 리뷰 포함 / 분업을 정함',
  implementer: '구현자 · SPEC만 보고 구현',
  reviewer: '리뷰어 · SPEC과 diff만 보고 차이를 알림',
};
let skillsData = null;

async function loadSkills() {
  try { skillsData = await api.appSkills(); } catch { skillsData = null; }
  renderSkills();
}

// One way to call it: a label, the text in the coding font, a copy button.
// The copy leaves out placeholders such as "[요청]": what to fill in is shown,
// not pasted.
function skillCallRow(label, text, note = '') {
  const row = h('div', 'sk-call');
  const code = h('code', 'sk-code', text);
  code.title = note ? `${text}\n${note}` : text;
  const copy = h('button', 'vbtn sk-copy', '복사');
  copy.type = 'button';
  copy.title = '복사';
  const plain = text.replace(/\s*\[[^\]]*\]/g, '').trim();
  copy.addEventListener('click', async () => flashButton(copy, await Promise.resolve(api.clipboardWrite(plain)).then(() => true, () => false)));
  row.append(h('span', 'sk-call-label', label), code, copy);
  return row;
}

function openSkillFiles(files, title) {
  const views = files.map((rel) => ({
    key: rel,
    label: rel.split('/').pop(),
    load: async () => { const r = await api.appSkillFile(rel); return typeof r.text === 'string' ? { ...r, markdown: r.text } : r; },
  }));
  openViewer({ path: `${skillsData.plugin}/${title}`, label: title, views, actions: { copy: { label: '경로 복사', text: `${skillsData.plugin}/${files[0]}` } } });
}

function renderSkills() {
  const d = skillsData;
  if (!d) {
    skillsEls.status.textContent = '저장소의 claude-code/plugins/omni-pipeline 폴더를 찾지 못했습니다. 앱 폴더만 따로 쓰면 이 스킬은 붙지 않습니다.';
    skillsEls.body.replaceChildren();
    return;
  }
  skillsEls.status.textContent = '';
  const cards = d.skills.map((s) => {
    const guide = SKILL_GUIDE[s.name] || {};
    const card = h('section', 'sk-card');
    if (s.name === 'develop') card.classList.add('main');
    const head = h('div', 'sk-head');
    head.append(h('span', 'sk-name', s.name), h('span', 'sk-title', s.title));
    card.append(head);
    const when = guide.when ?? s.summary;
    if (when) card.append(h('p', 'sk-when', when));
    const calls = h('div', 'sk-calls');
    calls.append(skillCallRow('Claude에게', s.call, 'Claude 세션 안에서 입력. [ ] 자리에 내용을 넣습니다'));
    if (guide.say) calls.append(skillCallRow('말로', guide.say, 'Claude 세션 안에서 이렇게 말해도 됩니다'));
    if (s.name === 'develop') {
      const lead = d.agents.find((a) => a.name === 'lead' && a.call);
      if (lead) calls.append(skillCallRow('팀장으로', lead.call, '터미널에서 실행: 세션 전체가 팀장으로 시작합니다'));
    }
    card.append(calls);
    if (s.steps.length) {
      const det = h('details', 'sk-steps');
      det.append(h('summary', null, `진행 순서 ${s.steps.length}단계`));
      const ol = h('ol');
      for (const step of s.steps) ol.append(h('li', null, step.replace(/^\d+\.\s*/, '')));
      det.append(ol);
      card.append(det);
    }
    const more = h('button', 'btn sk-open', s.files.length > 1 ? `내용 보기 (문서 ${s.files.length}개)` : '내용 보기');
    more.type = 'button';
    more.addEventListener('click', () => openSkillFiles(s.files, `skills/${s.name}`));
    card.append(more);
    return card;
  });
  const agentList = h('ul', 'sk-agents');
  for (const a of d.agents) {
    const li = h('li', 'sk-agent');
    li.tabIndex = 0;
    li.title = `${a.description}\n\n클릭: 파일 보기`;
    li.append(h('span', 'sk-name', a.name), h('span', 'sk-agent-desc', AGENT_GUIDE[a.name] || a.description));
    const open = () => openSkillFiles([a.file], a.file);
    li.addEventListener('click', open);
    li.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
    agentList.append(li);
  }
  skillsEls.body.replaceChildren(
    ...cards,
    h('h2', 'inspector-h sk-h', '에이전트'), h('p', 'hint sk-hint', 'develop이 필요할 때 부르는 역할입니다. 직접 부를 일은 거의 없습니다.'), agentList,
  );
}

// ---------- automation rules (자동화 tab) ----------
// "When <hook event> (and <condition>) in <these terminals>, do <action>",
// written by the user. The main process runs them on hook events
// (src/rules.js, RuleLogic); this page keeps them (localStorage, with hit
// counts), sends them compiled to terminal ids whenever those change, and
// does the work that is the page's: fill another terminal's input, mark the
// sidebar. A terminal picked as scope or target is kept by name (ids change
// every run) and, for this run, by id (sessionStorage), so it stays the same
// terminal while its name follows its folder; groups are kept by id.
const RULES_KEY = 'rules';
const RULE_BIND_KEY = 'ruleBind';
// Prompts sent by rules alone, one after another without a person typing,
// before the next is only filled in: two Claudes handing work back and forth
// would otherwise run (and spend tokens) without end.
const MAX_AUTO_CHAIN = 3;
const ZAP_MS = 4000;
let rules = [];
try { rules = JSON.parse(readPref(RULES_KEY, '[]')); } catch { rules = []; }
if (!Array.isArray(rules)) rules = [];
// The rule this app made under its earlier name, in step with "보드".
for (const r of rules) if (r && r.name === '파이프라인 노드 알리기') r.name = '보드 노드 알리기';
// Pipelines had their own "Claude에게 알리기" switch: on in any, the same as
// the rule that replaced it.
if (readPref(RULES_KEY, null) === null && pipelines.some((p) => p.notify)) {
  rules.push({ ...newRule(RuleLogic.TEMPLATES.find((t) => t.action.kind === 'pipeline')) });
  writePref(RULES_KEY, JSON.stringify(rules));
}
const rulesEls = { list: $('#rl-list'), empty: $('#rl-empty'), add: $('#rl-add'), templates: $('#rl-templates') };
const ruleBind = readSession(RULE_BIND_KEY); // rule id -> { scope, target }: terminal ids
let ruleOpen = null; // id of the rule open in the editor
let rulesKey = '';
const autoDepth = new Map(); // terminal id -> rule-sent prompts in a row
const zapTimers = new Map();

function newRule(from = null) {
  const { group, ...t } = from || { name: '새 규칙', event: 'prompt', cond: { kind: 'none', value: '' }, scope: { kind: 'all' }, action: { kind: 'context', text: '' }, freq: 'every' };
  return { ...JSON.parse(JSON.stringify(t)), id: `r-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, enabled: true, hits: 0, lastAt: 0 };
}
const saveRules = () => { writePref(RULES_KEY, JSON.stringify(rules)); rulesSync(); };
const terminalsNamed = (name) => [...agents].filter(([, a]) => displayName(a.info) === name).map(([id]) => id);
// The terminals rule `r` means by `which` ('scope', 'target'): the one picked
// this run while it is open, else those with the saved name.
function ruleTerminals(r, which, name) {
  const bound = ruleBind[r.id] && ruleBind[r.id][which];
  return agents.has(bound) ? [bound] : name ? terminalsNamed(name) : [];
}
function bindRule(r, which, tid) {
  ruleBind[r.id] = { ...ruleBind[r.id], [which]: tid };
  writeSession(RULE_BIND_KEY, ruleBind);
}
// The saved name follows the picked terminal's name, for the next run.
function followNames() {
  let changed = false;
  for (const r of rules) {
    const b = ruleBind[r.id] || {};
    if (r.scope && r.scope.kind === 'terminal' && agents.has(b.scope) && displayName(agents.get(b.scope).info) !== r.scope.name) {
      r.scope.name = displayName(agents.get(b.scope).info);
      changed = true;
    }
    if (r.action.kind === 'fill' && agents.has(b.target) && displayName(agents.get(b.target).info) !== r.action.target) {
      r.action.target = displayName(agents.get(b.target).info);
      changed = true;
    }
  }
  if (changed) writePref(RULES_KEY, JSON.stringify(rules));
}

// The rules as the main process takes them, plus terminal names and the
// pipeline texts; sent only when something in them changed.
function rulesSync() {
  followNames();
  const compiled = rules.map((r) => ({
    id: r.id,
    name: r.name,
    enabled: r.enabled,
    event: r.event,
    minutes: RuleLogic.everyMinutes(r),
    cond: r.cond,
    terminals: !r.scope || r.scope.kind === 'all' ? null
      : r.scope.kind === 'group' ? [...agents.keys()].filter((t) => groupOf[t] === r.scope.id)
        : r.scope.kind === 'agent' ? (r.scope.name ? null : []) : ruleTerminals(r, 'scope', r.scope.name),
    agent: r.scope && r.scope.kind === 'agent' ? r.scope.name || null : null,
    action: { ...r.action, target: r.action.kind === 'fill' ? ruleTerminals(r, 'target', r.action.target)[0] || null : null },
    freq: r.freq,
  }));
  const names = Object.fromEntries([...agents].map(([id, a]) => [id, displayName(a.info)]));
  const pipeline = rules.some((r) => r.enabled && r.action.kind === 'pipeline') ? pipelineTexts() : {};
  const state = { rules: compiled, names, pipeline };
  const key = JSON.stringify(state);
  if (key === rulesKey) return;
  rulesKey = key;
  api.setRules(state);
}

// ⚡ on the terminal a rule ran for: a few seconds, or until it is shown
// when the rule's action is to mark it.
function markRuleSource(id, keep) {
  const a = agents.get(id);
  if (!a) return;
  if (!a.item.classList.contains('rule-zap')) a.item.classList.add('rule-zap');
  if (keep && id !== activeId && !a.item.classList.contains('rule-mark')) a.item.classList.add('rule-mark');
  clearTimeout(zapTimers.get(id));
  zapTimers.set(id, setTimeout(() => a.item.classList.remove('rule-zap'), ZAP_MS));
}

// Puts a rule's text in terminal `target`'s input, and sends it when the
// rule says so: only to a Claude ready for input (as prompt shortcuts), and
// only up to MAX_AUTO_CHAIN rule-sent prompts in a row.
async function ruleFill(rule, source, target, text, send) {
  const a = agents.get(target);
  if (!a) return;
  const block = ViewLogic.promptBlock(a.info);
  if (block) { rule.lastSkip = block === 'waiting' ? '승인 대기라 안 넣음' : 'Claude가 없어 안 넣음'; return; }
  const depth = (autoDepth.get(source) || 0) + 1;
  const sendNow = send && depth <= MAX_AUTO_CHAIN;
  rule.lastSkip = send && !sendNow ? `자동 ${MAX_AUTO_CHAIN}번 연속이라 넣기만` : '';
  api.write(target, ViewLogic.promptInput(text, a.term.modes.bracketedPasteMode));
  if (!sendNow) return;
  await sleep(120);
  api.write(target, '\r');
  autoDepth.set(target, depth);
}

// A person typed in terminal `id`: its next prompt is theirs. Escape
// sequences alone are the terminal answering the program, not typing.
function userTyped(id, data) {
  if (!data.startsWith('\x1b')) autoDepth.delete(id);
}

// Hit counts are saved and shown at most every RULES_SHOW_MS: a rule on
// every tool call fires several times a second while Claude works.
const RULES_SHOW_MS = 500;
let rulesShowTimer = 0;
function showRuleHits() {
  if (rulesShowTimer) return;
  rulesShowTimer = setTimeout(() => {
    rulesShowTimer = 0;
    writePref(RULES_KEY, JSON.stringify(rules));
    rulesLive();
  }, RULES_SHOW_MS);
}

api.onRuleFire(({ ruleId, source, kind, target, text, send }) => {
  const rule = rules.find((r) => r.id === ruleId);
  if (!rule) return;
  rule.hits = (rule.hits || 0) + 1;
  rule.lastAt = Date.now();
  markRuleSource(source, kind === 'highlight');
  if (kind === 'fill') ruleFill(rule, source, target, text, send).finally(showRuleHits);
  else showRuleHits();
});

function rulesVisible() {
  return !app.classList.contains('inspector-closed') && inspectorTab === 'rules';
}

const clock = (t) => new Date(t).toTimeString().slice(0, 5);

// Each rule's line in the list, by id: a change redraws only that line, and
// counts or run state only their text, so an open editor is left alone.
const ruleEls = new Map();
const groupNameOf = (gid) => (groupById(gid) || {}).name || '?';

// The whole list, built when the tab is shown.
function renderRules() {
  ruleEls.clear();
  const shown = ruleDraft && ruleDraft.isNew ? [...rules, ruleDraft.saved] : rules;
  rulesEls.list.replaceChildren(...shown.map(ruleItem));
  rulesEls.empty.hidden = shown.length > 0;
}

function ruleItem(r) {
  const li = h('li', `rl-item${r.enabled ? '' : ' off'}${ruleOpen === r.id ? ' open' : ''}`);
  const sw = h('button', 'rl-switch');
  sw.type = 'button';
  sw.setAttribute('role', 'switch');
  const showOn = () => {
    li.classList.toggle('off', !r.enabled);
    sw.setAttribute('aria-checked', String(r.enabled));
    sw.title = r.enabled ? '켜짐 (누르면 끔)' : '꺼짐 (누르면 켬)';
  };
  showOn();
  sw.addEventListener('click', () => { r.enabled = !r.enabled; saveRules(); showOn(); ruleLive(r); });
  const main = h('button', 'rl-main');
  main.type = 'button';
  // What starts it: a hook from Claude, or the app's clock (src/automation.js).
  const title = h('div', 'rl-title');
  const kind = h('span', `rl-kind${r.event === 'timer' ? ' sched' : ''}`, r.event === 'timer' ? '스케줄' : '훅');
  kind.title = r.event === 'timer' ? '앱이 시계를 보고 실행 (앱이 켜져 있을 때)' : 'Claude가 그 순간 보내는 훅으로 실행';
  title.append(h('span', 'rl-name ellipsis', r.name), kind);
  main.append(title);
  // The chips take the row's full width, under the switch too.
  const sent = ruleSentence(r, h('div', 'rl-sent'));
  main.addEventListener('click', () => openRule(r.id));
  sent.addEventListener('click', () => openRule(r.id));
  const row = h('div', 'rl-row');
  const ev = RuleLogic.EVENTS[r.event];
  row.append(sw, Icons.tile(ev ? ev.icon : 'highlight', ev ? ev.label : ''), main, h('div', 'rl-hits', ruleHitsText(r)), sent);
  li.append(row);
  ruleSkip(li, r);
  if (ruleOpen === r.id) li.append(ruleEditor(r));
  ruleEls.set(r.id, li);
  return li;
}

// Hit count and time, or a timer rule's last run.
function ruleHitsText(r) {
  if (r.event !== 'timer') return r.hits ? `${r.hits}회 · ${clock(r.lastAt)}` : '—';
  const st = autoState[r.id] || {};
  return st.running ? '실행 중' : st.last ? dayClock(st.last) : '—';
}

// Why the rule's last fill did not happen, under its line.
function ruleSkip(li, r) {
  let s = li.querySelector(':scope > .rl-skip');
  if (!r.lastSkip) { if (s) s.remove(); return; }
  if (!s) { s = h('div', 'rl-skip'); li.querySelector('.rl-row').after(s); }
  s.textContent = r.lastSkip;
}

// The text of a line: name, count, skip note, chips (edited, or a group or
// terminal renamed), a timer's run state in its editor.
function ruleLive(r) {
  const li = ruleEls.get(r.id);
  if (!li) return;
  li.querySelector('.rl-name').textContent = r.name;
  li.querySelector('.rl-hits').textContent = ruleHitsText(r);
  ruleSkip(li, r);
  const sent = li.querySelector('.rl-sent');
  if (sent.title !== RuleLogic.describe(r, groupNameOf)) ruleSentence(r, sent);
  const ed = li.querySelector(':scope > .rl-ed');
  if (ed && ed.showRun) ed.showRun();
}

function rulesLive() {
  if (rulesVisible()) for (const r of rules) ruleLive(r);
}

// The open rule is edited as a copy (ruleDraft) and saved only by 확인;
// 취소, or closing it, drops the copy. A new rule is not in `rules` until
// then. Terminals picked in the editor wait in `binds` the same way.
let ruleDraft = null; // { id, saved, r, binds, isNew }
const RULE_EDIT_KEYS = ['name', 'event', 'cond', 'scope', 'action', 'freq', 'minutes', 'every'];
const editPart = (r) => JSON.stringify(RULE_EDIT_KEYS.map((k) => (r[k] === undefined ? null : r[k])));

function draftOf(saved) {
  if (!ruleDraft || ruleDraft.id !== saved.id) {
    ruleDraft = { id: saved.id, saved, r: structuredClone(saved), binds: {}, isNew: !rules.includes(saved) };
  }
  return ruleDraft;
}

function draftDirty() {
  const d = ruleDraft;
  return Boolean(d) && (d.isNew || editPart(d.r) !== editPart(d.saved) || Object.keys(d.binds).length > 0);
}

// Close the open editor and drop its changes (an unsaved new rule goes
// away). False when the person keeps the changes.
function dropDraft(ask = true) {
  if (!ruleOpen) return true;
  if (ask && draftDirty() && !window.confirm('저장하지 않은 변경을 버릴까요?')) return false;
  const d = ruleDraft;
  const id = ruleOpen;
  ruleDraft = null;
  ruleOpen = null;
  const li = ruleEls.get(id);
  if (d && d.isNew) {
    if (li) li.remove();
    ruleEls.delete(id);
    rulesEls.empty.hidden = rules.length > 0;
  } else if (li) {
    const ed = li.querySelector(':scope > .rl-ed');
    if (ed) ed.remove();
    li.classList.remove('open');
  }
  return true;
}

// 확인: the copy becomes the rule, then the editor closes.
function saveDraft() {
  const d = ruleDraft;
  if (!d) return;
  for (const k of RULE_EDIT_KEYS) {
    if (d.r[k] !== undefined) d.saved[k] = structuredClone(d.r[k]);
    else delete d.saved[k];
  }
  for (const [which, tid] of Object.entries(d.binds)) bindRule(d.saved, which, tid);
  if (d.isNew) rules.push(d.saved);
  ruleDraft = null;
  ruleOpen = null;
  saveRules();
  redrawRule(d.saved);
}

// Open a rule's editor (closing the one open), or close it.
function openRule(id) {
  const same = ruleOpen === id;
  if (!dropDraft() || same) return;
  const li = ruleEls.get(id);
  const r = rules.find((x) => x.id === id);
  if (!li || !r) return;
  ruleOpen = id;
  li.classList.add('open');
  li.append(ruleEditor(r));
}

// A new rule at the end of the list, opened; kept only by 확인.
function addRule(r) {
  if (!dropDraft()) return;
  ruleOpen = r.id;
  const li = ruleItem(r);
  rulesEls.list.append(li);
  rulesEls.empty.hidden = true;
  li.scrollIntoView({ block: 'nearest' });
}

function removeRule(r) {
  rules = rules.filter((x) => x !== r);
  if (ruleOpen === r.id) ruleOpen = null;
  if (ruleDraft && ruleDraft.id === r.id) ruleDraft = null;
  saveRules();
  const li = ruleEls.get(r.id);
  if (li) li.remove();
  ruleEls.delete(r.id);
  rulesEls.empty.hidden = rules.length > 0;
}

// The rule's line and editor again, after a change of its shape (event,
// condition kind, action) in the editor.
function redrawRule(r) {
  const old = ruleEls.get(r.id);
  if (old) old.replaceWith(ruleItem(r));
}

// The rule's second line: a chip per condition, then what it does.
function ruleSentence(r, el) {
  const { when, what } = RuleLogic.describeParts(r, groupNameOf);
  const chip = (text, cls = '') => { const c = h('span', `rl-chip${cls}`, text); c.title = text; return c; };
  el.replaceChildren(...when.map((w) => chip(w)), h('span', 'rl-arrow', '→'), chip(what, ' do'));
  el.title = RuleLogic.describe(r, groupNameOf);
  return el;
}

function ruleEditor(saved) {
  const d = draftOf(saved);
  const r = d.r;
  const ed = h('div', 'rl-ed');
  // 확인 / 취소 at the bottom; 확인 only once something changed.
  const ok = h('button', 'btn primary', '확인');
  ok.type = 'button';
  ok.addEventListener('click', saveDraft);
  const cancel = h('button', 'btn', '취소');
  cancel.type = 'button';
  cancel.addEventListener('click', () => dropDraft(false));
  const dirtyNote = h('span', 'rl-dirty hint');
  const showSave = () => {
    const dirty = draftDirty();
    ok.disabled = !dirty;
    dirtyNote.textContent = d.isNew ? '새 규칙: 확인을 눌러야 추가됩니다' : dirty ? '저장하지 않은 변경이 있습니다' : '';
  };
  const saveBar = h('div', 'rl-savebar');
  saveBar.append(dirtyNote, cancel, ok);
  showSave();
  ed.saveBar = saveBar;
  // A change of the rule's shape (event, condition kind, action) draws the
  // editor again from the copy.
  const changed = (redraw) => { if (redraw) ed.replaceWith(ruleEditor(saved)); else showSave(); };
  // A row: 항목 | (icon) control, with any note under the control. A field
  // with a textarea (지시 and the like) keeps its label above.
  const field = (label, ...els) => {
    const l = h('div', `rl-field${els.some((e) => e.tagName === 'TEXTAREA') ? ' stack' : ''}`);
    l.append(h('span', 'rl-k', label), ...els);
    return l;
  };
  const select = (options, value, onChange) => {
    const s = document.createElement('select');
    s.className = 'pp-in';
    for (const [v, text] of options) s.append(new Option(text, v));
    s.value = value;
    s.addEventListener('change', () => onChange(s.value));
    return s;
  };
  const input = (value, placeholder, onInput, cls = 'pp-in') => {
    const i = h('input', cls);
    i.value = value || '';
    i.placeholder = placeholder;
    i.spellcheck = false;
    i.addEventListener('input', () => onInput(i.value));
    return i;
  };

  const name = input(r.name, '이름', (v) => { r.name = v.trim() || '규칙'; changed(); });
  name.maxLength = 60;

  const when = select(Object.entries(RuleLogic.EVENTS).map(([k, v]) => [k, v.label]), r.event, (v) => {
    const wasTimer = r.event === 'timer';
    r.event = v;
    if (v === 'timer') {
      // A timer starts a new Claude, every 12 hours unless set.
      r.minutes = RuleLogic.everyMinutes(r);
      delete r.every;
      r.cond = { kind: 'none', value: '' };
      r.scope = { kind: 'all' };
      r.action = { kind: 'agent', preset: '', tools: r.action.tools || 'read', text: r.action.kind === 'agent' ? r.action.text || '' : '' };
    } else if (wasTimer) {
      r.action = { kind: 'agent', tools: r.action.tools || 'read', text: '' };
    } else if (!RuleLogic.ACTIONS[r.action.kind].events.includes(v)) {
      r.action = { kind: Object.keys(RuleLogic.ACTIONS).find((k) => RuleLogic.ACTIONS[k].events.includes(v)), text: wasTimer ? '' : r.action.text || '' };
    }
    changed(true);
  });
  // The events in two groups: Claude's hooks, and the app's schedule.
  const group = (label, keys) => {
    const g = document.createElement('optgroup');
    g.label = label;
    for (const k of keys) g.append(new Option(RuleLogic.EVENTS[k].label, k));
    return g;
  };
  when.replaceChildren(group('훅 — Claude가 보낼 때', RuleLogic.HOOK_EVENTS), group('스케줄 — 앱 시계', ['timer']));
  when.value = r.event;
  if (r.event === 'timer') return timerEditor(r, ed, { name, when, field, select, changed, saved, d });

  // 조건: none / text / regex, and the text when there is one.
  const condKinds = [['none', '없음'], ['text', '글 포함'], ['regex', '정규식']];
  const seg = h('div', 'search-mode rl-seg');
  for (const [k, label] of condKinds) {
    const b = h('button', null, label);
    b.type = 'button';
    b.setAttribute('aria-pressed', String((r.cond.kind || 'none') === k));
    b.addEventListener('click', () => { if (k !== (r.cond.kind || 'none')) r.cond = { kind: k, value: k === 'none' ? '' : r.cond.value || '' }; changed(true); });
    seg.append(b);
  }
  // Where the condition looks goes in the box's placeholder; the line under
  // it shows only a broken regex.
  const condHint = h('div', 'rl-note bad');
  const condCheck = () => {
    let bad = false;
    if (r.cond.kind === 'regex' && r.cond.value) { try { new RegExp(r.cond.value); } catch { bad = true; } }
    condHint.textContent = bad ? '잘못된 정규식' : '';
    condHint.hidden = !bad;
  };
  const lookIn = RULE_SUBJECT[r.event] || '찾을 곳';
  const condValue = input(r.cond.value, r.cond.kind === 'regex' ? `${lookIn}: 정규식 (예: git push|migrate)` : `${lookIn}에서 찾을 글 (예: 배포)`, (v) => { r.cond.value = v; delete r.cond.label; condCheck(); changed(); }, 'pp-in mono');
  condValue.hidden = r.cond.kind === 'none';
  condCheck();

  // A terminal as a choice: an open one by id (`t:<id>`), a saved name
  // with none open by it (`n:<name>`).
  const terminalOpts = (prefix, which, name) => {
    const opts = [...agents].map(([id, a]) => [`t:${id}`, `${prefix}${displayName(a.info)}`]);
    const b = which in d.binds ? d.binds[which] : (ruleBind[r.id] || {})[which];
    const now = agents.has(b) ? b : name ? terminalsNamed(name)[0] : undefined;
    if (name && !now) opts.push([`n:${name}`, `${prefix}${name} (닫힘)`]);
    if (!name && !now) opts.push(['n:', `${prefix}(고르세요)`]);
    return [opts, now ? `t:${now}` : `n:${name || ''}`];
  };
  const pickTerminal = (v, which, setName) => {
    if (v.startsWith('t:') && agents.has(v.slice(2))) { d.binds[which] = v.slice(2); setName(displayName(agents.get(v.slice(2)).info)); } else { d.binds[which] = null; setName(v.slice(2)); }
  };

  // 어디서: every terminal, a group, one terminal, or an agent.
  const [tOpts, tVal] = terminalOpts('', 'scope', r.scope.kind === 'terminal' ? r.scope.name : '');
  const scopeOpts = [['all', '모든 터미널'], ...groups.map((g) => [`g:${g.id}`, `그룹: ${g.name}`]), ...tOpts.filter(([v]) => v !== 'n:' || r.scope.kind === 'terminal'), ['agent', '🤖 에이전트…']];
  if (r.scope.kind === 'group' && !groupById(r.scope.id)) scopeOpts.push([`g:${r.scope.id}`, '그룹: (고르세요)']);
  const scopeVal = r.scope.kind === 'group' ? `g:${r.scope.id}` : r.scope.kind === 'terminal' ? tVal : r.scope.kind === 'agent' ? 'agent' : 'all';
  const where = select(scopeOpts, scopeVal, (v) => {
    if (v === 'all') r.scope = { kind: 'all' };
    else if (v === 'agent') r.scope = { kind: 'agent', name: '' };
    else if (v.startsWith('g:')) r.scope = { kind: 'group', id: v.slice(2) };
    else pickTerminal(v, 'scope', (name) => { r.scope = { kind: 'terminal', name }; });
    changed(true);
  });
  const whereParts = [where];
  if (r.scope.kind === 'agent') {
    // Names to pick from: the pipelines' agents and the subagents seen now.
    const list = document.createElement('datalist');
    list.id = `rl-agents-${r.id}`;
    const known = new Set(pipelines.flatMap((p) => p.nodes.map((n) => n.agent).filter(Boolean)));
    for (const a of agents.values()) for (const ag of (a.info.claude && a.info.claude.agents) || []) if (ag.type) known.add(ag.type);
    for (const n of known) list.append(new Option(n));
    const agentName = input(r.scope.name, '예: omni-pipeline:implementer', (v) => { r.scope.name = v.trim(); changed(); }, 'pp-in mono');
    agentName.setAttribute('list', list.id);
    whereParts.push(agentName, list, h('div', 'rl-note', 'claude --agent 이름 세션 + 그 서브에이전트(⛔❓만)'));
  }

  // 무엇을, and what it needs.
  // Have Claude do it (this one or a new one), or let the app do it. One that
  // does not go with this 언제 stays in the list, greyed, with why.
  const what = select([], r.action.kind, (v) => {
    r.action = { ...r.action, kind: v };
    if (v === 'agent' && !r.action.tools) r.action.tools = 'read';
    changed(true);
  });
  const whatGroup = (label, group) => {
    const g = document.createElement('optgroup');
    g.label = label;
    for (const [k, a] of Object.entries(RuleLogic.ACTIONS).filter(([, x]) => x.group === group)) {
      const fits = a.events.includes(r.event);
      const o = new Option(fits ? a.label : `${a.label} (${a.only || '이 순간엔 안 됨'})`, k);
      o.disabled = !fits;
      g.append(o);
    }
    return g;
  };
  what.replaceChildren(whatGroup('Claude에게 시키기', 'claude'), whatGroup('앱 기능', 'app'));
  what.value = r.action.kind;
  const scopeIcon = { all: 'all', group: 'group', terminal: 'terminal', agent: 'agent' }[r.scope.kind] || 'all';
  whereParts[0] = rulePick(scopeIcon, where);
  const parts = [field('이름', name), field('언제', rulePick(RuleLogic.EVENTS[r.event].icon, when)), field('조건', seg, condValue, condHint), field('어디서', ...whereParts),
    field('무엇을', rulePick(RuleLogic.ACTIONS[r.action.kind].icon, what), h('div', 'rl-note', RuleLogic.ACTIONS[r.action.kind].desc))];
  const kind = r.action.kind;
  if (kind === 'fill') {
    const [opts, val] = terminalOpts('', 'target', r.action.target);
    const target = select(opts, val, (v) => { pickTerminal(v, 'target', (name) => { r.action.target = name; }); changed(true); });
    const send = h('label', 'rl-check');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = r.action.send === true;
    box.addEventListener('change', () => { r.action.send = box.checked; changed(true); });
    send.append(box, '바로 보내기');
    parts.push(field('받는 곳', target, send, h('div', 'rl-note', r.action.send
      ? `자동 ${MAX_AUTO_CHAIN}번 연속 뒤엔 넣기만`
      : 'Enter는 직접')));
  }
  if (['context', 'agent', 'block', 'ask', 'fill', 'result'].includes(kind)) {
    const text = document.createElement('textarea');
    text.className = 'pp-in';
    text.rows = 3;
    text.value = r.action.text || '';
    const claude = kind === 'context' || kind === 'agent';
    text.placeholder = claude ? 'Claude에게 시킬 일' : kind === 'fill' ? '넣을 글' : kind === 'result' ? '자동화 결과 탭에 남길 글' : 'Claude에게 보일 이유';
    text.addEventListener('input', () => { r.action.text = text.value; changed(); });
    parts.push(field(claude ? '지시' : kind === 'fill' ? '넣을 글' : kind === 'result' ? '남길 글' : '이유', text, varsHelp(RuleLogic.VAR_HELP)));
  }
  if (kind === 'agent') parts.push(toolsField(r, field, select, changed));
  if (kind !== 'block' && kind !== 'ask') {
    parts.push(field('빈도', select(Object.entries(RuleLogic.FREQS), r.freq, (v) => { r.freq = v; changed(true); })));
  }
  if (['context', 'pipeline'].includes(kind)) parts.push(h('div', 'rl-note', '붙인 만큼 토큰 사용'));

  // 시험: the condition against the last events this app run saw.
  const out = h('ol', 'rl-test');
  const test = Icons.label(h('button', 'btn ic-btn'), 'test', '시험');
  test.title = '최근 기록에 조건을 맞춰 보기';
  test.type = 'button';
  test.addEventListener('click', async () => {
    const recent = (await api.rulesRecent()).filter((e) => e.hook === RuleLogic.EVENTS[r.event].hook).slice(-5).reverse();
    if (!recent.length) { out.replaceChildren(h('li', 'muted', `${RuleLogic.EVENTS[r.event].label} 기록 없음`)); return; }
    out.replaceChildren(...recent.map((e) => {
      const ok = RuleLogic.condHolds(r.cond, e.subject);
      const li = h('li', ok ? 'ok' : 'no');
      li.append(h('span', 'rl-test-mark', ok ? '✓' : '–'), h('span', 'rl-test-subj ellipsis', e.subject || '—'));
      if (ok && r.action.text) li.append(h('div', 'rl-test-out', RuleLogic.fillText(r.action.text, e.vars)));
      li.title = `${clock(e.at)} · ${(agents.get(e.terminal) && displayName(agents.get(e.terminal).info)) || e.vars.terminal}`;
      return li;
    }));
  });
  const del = Icons.label(h('button', 'btn pp-del ic-btn'), 'trash', '삭제');
  del.type = 'button';
  del.addEventListener('click', () => {
    if (!window.confirm(`규칙 "${saved.name}"을(를) 삭제할까요?`)) return;
    removeRule(saved);
  });
  const foot = h('div', 'rl-foot');
  foot.append(test, del);
  ed.append(...parts, foot, out, ed.saveBar);
  return ed;
}

// The editor of a timer rule: how often, which job, what the agent is told,
// and its last run. No condition, scope or 시험: it runs once per project
// with Claude conversations in the period (src/automation.js).
function timerEditor(r, ed, { name, when, field, select, changed, saved, d }) {
  // How often: hours and minutes (1 minute to 7 days).
  const num = (max, label) => {
    const el = h('input', 'pp-in rl-every');
    el.type = 'number';
    el.min = '0';
    el.max = String(max);
    el.setAttribute('aria-label', label);
    return el;
  };
  const hrs = num(RuleLogic.EVERY.max / 60, '시간');
  const mins = num(59, '분');
  const showEvery = () => { const m = RuleLogic.everyMinutes(r); hrs.value = String(Math.floor(m / 60)); mins.value = String(m % 60); };
  showEvery();
  const setEvery = () => {
    r.minutes = RuleLogic.clampMinutes((Number(hrs.value) || 0) * 60 + (Number(mins.value) || 0));
    delete r.every;
    showEvery();
    changed();
  };
  hrs.addEventListener('change', setEvery);
  mins.addEventListener('change', setEvery);
  const text = document.createElement('textarea');
  text.className = 'pp-in';
  text.rows = 6;
  text.value = r.action.text || '';
  text.placeholder = 'Claude에게 시킬 일. 지난 대화의 요청 기록은 앱이 뒤에 붙입니다.';
  text.addEventListener('input', () => { r.action.text = text.value; changed(); });
  const status = h('div', 'rl-note');
  const run = Icons.label(h('button', 'btn ic-btn'), 'play', '지금 실행');
  run.type = 'button';
  // Last and next run of the saved rule, and whether 지금 실행 can run:
  // updated in place.
  ed.showRun = () => {
    const st = autoState[r.id] || {};
    status.textContent = st.running ? '실행 중…'
      : st.last ? `마지막 실행 ${dayClock(st.last)} · 다음 ${dayClock(st.last + RuleLogic.everyMinutes(saved) * 60e3)}` : '아직 실행 전';
    run.disabled = Boolean(st.running) || !saved.enabled || d.isNew;
    run.title = d.isNew ? '확인을 누른 뒤 실행' : saved.enabled ? '기다리지 않고 지금 한 번 실행 (저장된 설정으로)' : '켜진 규칙만 실행';
  };
  ed.showRun();
  run.addEventListener('click', async () => {
    run.disabled = true;
    if (await api.automationRun(r.id)) setInspectorTab('results');
  });
  const del = Icons.label(h('button', 'btn pp-del ic-btn'), 'trash', '삭제');
  del.type = 'button';
  del.addEventListener('click', () => {
    if (!window.confirm(`규칙 "${saved.name}"을(를) 삭제할까요?`)) return;
    removeRule(saved);
  });
  const foot = h('div', 'rl-foot');
  foot.append(run, del);
  ed.append(
    field('이름', name),
    field('언제', rulePick('timer', when), (() => { const row = h('div', 'rl-inline'); row.append(hrs, h('span', 'rl-unit', '시간'), mins, h('span', 'rl-unit', '분마다')); return row; })()),
    field('무엇을', rulePick('agent', h('div', 'rl-fixed', RuleLogic.ACTIONS.agent.label)),
      h('div', 'rl-note', r.action.preset === 'skills' ? 'Claude를 새로 띄워 작업합니다. 답은 추천 스킬 카드로 보여 줍니다.' : 'Claude를 새로 띄워 작업합니다.')),
    field('지시', text, varsHelp(RuleLogic.TIMER_VAR_HELP)),
    timerFolderField(r, field, select, changed),
    timerHistoryField(r, field, changed),
    toolsField(r, field, select, changed),
    status, foot, ed.saveBar,
  );
  return ed;
}

// Where a timer's Claude runs: automatic (where the conversations were, else
// home), an open terminal's folder (its WSL distro too), or a typed path.
function timerFolderField(r, field, select, changed) {
  const a = r.action;
  const opts = [['', '자동 — 대화한 곳, 없으면 홈']];
  const seen = new Set();
  for (const [id, ag] of agents) {
    const cwd = ag.info.cwd;
    const key = `${ag.info.wsl || ''}|${cwd}`;
    if (!cwd || seen.has(key)) continue;
    seen.add(key);
    opts.push([`t:${id}`, `${displayName(ag.info)} 폴더${ag.info.wsl ? ` (WSL ${ag.info.wsl})` : ''}`]);
  }
  const savedKey = `${a.distro || ''}|${a.dir || ''}`;
  const open = [...agents].find(([, ag]) => `${ag.info.wsl || ''}|${ag.info.cwd}` === savedKey);
  if (a.dir && !open && !a.custom) opts.push(['saved', `${a.dir}${a.distro ? ` (WSL ${a.distro})` : ''}`]);
  opts.push(['custom', '직접 입력…']);
  const value = !a.dir && !a.custom ? '' : a.custom ? 'custom' : open ? `t:${open[0]}` : 'saved';
  const s = select(opts, value, (v) => {
    a.custom = v === 'custom';
    if (v === '') { a.dir = ''; a.distro = null; }
    else if (v.startsWith('t:')) { const ag = agents.get(v.slice(2)); a.dir = ag.info.cwd; a.distro = ag.info.wsl || null; }
    else if (v === 'custom') a.distro = null;
    changed(true);
  });
  const els = [s];
  if (a.custom) {
    const path = h('input', 'pp-in mono');
    path.value = a.dir || '';
    path.placeholder = '예: /home/user/sample-app';
    path.spellcheck = false;
    path.addEventListener('input', () => { a.dir = path.value.trim(); changed(); });
    els.push(path, h('div', 'rl-note', 'WSL 폴더는 그 터미널을 열고 위 목록에서 고르세요.'));
  }
  return field('폴더', ...els);
}

// Whether a timer's Claude also gets the period's requests, by project.
function timerHistoryField(r, field, changed) {
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.checked = r.action.history !== false;
  box.addEventListener('change', () => { r.action.history = box.checked; changed(true); });
  const label = h('label', 'rl-check');
  label.append(box, '지난 대화의 요청 붙이기');
  return field('자료', label, h('div', 'rl-note', box.checked
    ? '그 기간에 대화한 모든 프로젝트의 요청을 프로젝트별로 묶어 넘기고, 그 폴더들도 읽을 수 있게 합니다.'
    : '지시만 넘깁니다.'));
}

const dayClock = (t) => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()} ${clock(t)}`; };
// Last run and running state of each timer rule, from the main process.
let autoState = {};
api.automationState().then((s) => { autoState = s || {}; rulesLive(); }).catch(() => {});
api.onAutomationState((s) => { autoState = s || {}; rulesLive(); });

// What a started Claude may use: read and search, or also edit and run.
function toolsField(r, field, select, changed) {
  const s = select(Object.entries(RuleLogic.TOOLS), r.action.tools || 'read', (v) => { r.action.tools = v; changed(true); });
  const note = h('div', `rl-note${r.action.tools === 'all' ? ' bad' : ''}`, r.action.tools === 'all'
    ? '사람 확인 없이 파일을 고치고 명령을 실행합니다.'
    : '프로젝트 파일을 읽고 찾기만 합니다.');
  return field('도구', s, note);
}

// The {} 값 button under a rule's text: opens the list of {names} the app
// fills in that text and what each becomes.
function varsHelp(help) {
  const wrap = h('div', 'rl-varwrap');
  const btn = h('button', 'rl-vars', '{ } 값');
  btn.type = 'button';
  btn.title = '쓸 수 있는 값 보기';
  btn.setAttribute('aria-expanded', 'false');
  const box = h('div', 'rl-varhelp');
  box.hidden = true;
  const list = h('dl', 'rl-varlist');
  for (const [k, d] of Object.entries(help)) list.append(h('dt', '', `{${k}}`), h('dd', '', d));
  box.append(h('div', 'rl-note', '앱이 실제 값으로 바꿔서 넣습니다. 목록에 없는 이름은 그대로 갑니다.'), list);
  btn.addEventListener('click', () => {
    box.hidden = !box.hidden;
    btn.setAttribute('aria-expanded', String(!box.hidden));
  });
  wrap.append(btn, box);
  return wrap;
}

// A select with the icon of its value in a tile on its left (an option
// itself can only hold text).
function rulePick(icon, el) {
  const d = h('div', 'rl-pick');
  d.append(Icons.tile(icon), el);
  return d;
}

// What a condition is checked against, per event (in the box's placeholder).
const RULE_SUBJECT = {
  prompt: '보낸 글',
  pre: '도구와 명령·경로',
  post: '도구와 명령·경로',
  wait: '도구와 명령',
  stop: '마지막 답',
};

// 규칙: first the kind, a hook (Claude does something) or a schedule.
const NEW_TIMER = { name: '새 스케줄 규칙', event: 'timer', minutes: 720, cond: { kind: 'none', value: '' }, scope: { kind: 'all' }, action: { kind: 'agent', preset: '', tools: 'read', history: false, dir: '', text: '' }, freq: 'every' };
rulesEls.add.addEventListener('click', () => {
  const b = rulesEls.add.getBoundingClientRect();
  openMenu(b.left, b.bottom + 2, [
    { label: '훅 — Claude가 무언가 할 때', icon: 'prompt', action: () => addRule(newRule()) },
    { label: '스케줄 — 정해진 간격마다', icon: 'timer', action: () => addRule(newRule(NEW_TIMER)) },
  ]);
});
rulesEls.templates.addEventListener('click', () => {
  const b = rulesEls.templates.getBoundingClientRect();
  const add = (t) => addRule(newRule(t));
  const groupsOf = [...new Set(RuleLogic.TEMPLATES.map((t) => t.group))];
  openMenu(b.left, b.bottom + 2, groupsOf.map((g) => ({
    label: g,
    icon: RuleLogic.GROUP_ICONS[g],
    sub: RuleLogic.TEMPLATES.filter((t) => t.group === g).map((t) => ({ label: t.name, action: () => add(t) })),
  })));
});

// ---------- inspector: activity | Claude config ----------
// The right panel. Ctrl+Shift+I or the top-bar button opens and closes it;
// its left edge sets the width (double-click: default). The open state, the
// tab and the width are remembered.
const insp = {
  tabs: [...document.querySelectorAll('.inspector-head .tab')],
  bodies: [...document.querySelectorAll('.tab-body')],
  toggle: $('#inspector-toggle'),
  resizer: $('#inspector-resizer'),
  ctx: $('#ctx-detail'),
  list: $('#activity-list'),
  empty: $('#activity-empty'),
};
// The tab shown at start: the last one used, else 파일.
const INSPECTOR_TABS = ['activity', 'files', 'git', 'config', 'results', 'rules', 'skills'];
let inspectorTab = INSPECTOR_TABS.includes(readPref('inspectorTab', '')) ? readPref('inspectorTab', '') : 'files';

function configVisible() {
  return !app.classList.contains('inspector-closed') && inspectorTab === 'config';
}

function setInspectorOpen(on) {
  if (!on) hideCard();
  app.classList.toggle('inspector-closed', !on);
  insp.toggle.setAttribute('aria-pressed', String(on));
  writePref('inspectorOpen', on);
  if (on && inspectorTab === 'config' && cfgStale) loadConfig(0);
  if (on && inspectorTab === 'git' && gitStale) loadGit(0);
  if (on && inspectorTab === 'files' && treeStale) loadTree(0);
  applyPanelWidths();
  syncPreview();
}

function setInspectorTab(tab) {
  hideCard();
  inspectorTab = tab;
  if (tab !== 'preview') writePref('inspectorTab', tab); // the preview tab exists only in a narrow window
  for (const t of insp.tabs) {
    t.setAttribute('aria-selected', String(t.dataset.tab === tab));
    if (t.dataset.tab === tab) t.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  for (const b of insp.bodies) b.hidden = b.dataset.tab !== tab;
  cfgEls.refresh.hidden = ['activity', 'rules', 'skills', 'results'].includes(tab); // these update by themselves
  if (tab === 'config' && cfgStale) loadConfig(0);
  if (tab === 'git' && gitStale) loadGit(0);
  if (tab === 'files' && treeStale) loadTree(0);
  if (tab === 'results') loadResults();
  if (tab === 'rules') renderRules();
  if (tab === 'skills') loadSkills();
  syncPreview();
}

function setInspectorWidth(w, save = true) {
  setPanelWidth('inspector', w, save);
}

for (const t of insp.tabs) t.addEventListener('click', () => setInspectorTab(t.dataset.tab));
// A tab row wider than the panel scrolls sideways with the mouse wheel.
insp.tabs[0].parentElement.addEventListener('wheel', (e) => {
  const row = e.currentTarget;
  if (row.scrollWidth <= row.clientWidth || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
  row.scrollLeft += e.deltaY;
  e.preventDefault();
}, { passive: false });
insp.toggle.addEventListener('click', () => {
  setInspectorOpen(app.classList.contains('inspector-closed'));
  agents.get(activeId)?.term.focus();
});
dragResize(insp.resizer, 'resizing', () => {
  const right = app.getBoundingClientRect().right;
  return {
    move: (ev) => setInspectorWidth(right - ev.clientX, false),
    end: (ev) => setInspectorWidth(right - ev.clientX),
  };
});
insp.resizer.addEventListener('dblclick', () => setInspectorWidth(INSPECTOR.def));

// Context use of the main session and of every agent the sidebar lists
// under it, in the same order; an unknown one shows "—" with the reason.
function renderCtxDetail() {
  const c = agents.get(activeId)?.info.claude || {};
  const rows = [];
  if (c.context) rows.push(['메인', c.context, true, null]);
  for (const ag of c.agents || []) rows.push([agentName(ag), ag.context || null, false, ag]);
  if (!c.status && !(c.agents || []).length) { insp.ctx.replaceChildren(); return; }
  if (!c.context && c.status) rows.unshift(['메인', null, true, { main: true }]);
  insp.ctx.replaceChildren(h('h2', 'inspector-h', '컨텍스트'), ...rows.map(([who, ctx, lead, ag]) => {
    const row = h('div', `ctx-row${lead ? ' lead' : ''}${ctx ? '' : ' unknown'}`);
    const bar = h('span', 'ctx-bar');
    const fill = h('span', 'ctx-fill');
    bar.append(fill);
    if (ctx) {
      row.dataset.level = contextLevel(ctx.pct);
      row.title = contextTitle(ctx);
      fill.style.width = `${ctx.pct}%`;
    } else {
      row.title = noContextWhy(ag);
      fill.style.width = '0'; // an empty bar, not a full one
    }
    row.append(h('span', 'ctx-who ellipsis', who), bar,
      h('span', 'ctx-num', ctx ? `${ctx.pct}% ${kTokens(ctx.tokens)}/${kTokens(ctx.window)}` : '—'));
    return row;
  }));
}

// A file under the terminal's folder is shown relative to it (the name stays
// visible in a narrow panel); the full path is in the tooltip.
function shortPath(file, cwd) {
  const base = (cwd || '').replace(/[\\/]+$/, '');
  if (base && file.length > base.length + 1 && file.startsWith(base) && /[\\/]/.test(file[base.length])) {
    return file.slice(base.length + 1);
  }
  return file;
}

const ACT_LABEL = { prompt: '프롬프트', done: '완료', wait: '대기', error: '오류', agent: '에이전트', idle: '팀원' };
const hhmmss = (t) => new Date(t).toTimeString().slice(0, 8);

function activityRow(id, e) {
  const li = h('li', 'act');
  li.dataset.kind = e.kind;
  li.dataset.n = String(e.n);
  const label = e.tool || ACT_LABEL[e.kind] || e.kind;
  const text = h('span', 'act-text');
  if (e.who) text.append(h('span', 'act-who', e.file || e.text ? `${e.who}: ` : e.who));
  if (e.file) {
    text.append(fileLink(id, e.file, shortPath(e.file, agents.get(id)?.info.cwd), e));
  } else {
    text.append(document.createTextNode(e.text || ''));
  }
  if (e.kind === 'fail' && e.error) text.append(h('span', 'act-error', ` — ${e.error}`));
  li.append(h('span', 'act-time', hhmmss(e.at)), h('span', 'act-tool', label), text);
  li.addEventListener('mouseenter', () => cardHover(id, e.n, li));
  li.addEventListener('mouseleave', () => cardLeave());
  return li;
}

// A file path that opens the file in the viewer (with the change of `entry`).
function fileLink(id, file, label = file, entry = null) {
  const f = h('span', 'act-file', label);
  f.title = `${file}\n클릭: 보기`;
  f.addEventListener('click', (ev) => {
    ev.stopPropagation();
    openActivityFile(id, file, entry);
  });
  return f;
}

// ---------- activity detail card ----------
// Hovering a line shows everything Claude sent for it beside the panel:
// the whole prompt, command, edit diff, tool output or error. The card stays
// while the pointer is on it, so its text can be selected and copied.
const card = h('div', 'act-card');
card.hidden = true;
card.setAttribute('role', 'tooltip');
document.body.append(card);
let cardAt = null; // { id, n, li }
let cardTimer = null;

const asText = (v) => (v == null ? '' : typeof v === 'string' ? v : JSON.stringify(v, null, 2));

function cardSec(title, body, cls = '') {
  const sec = h('div', 'card-sec');
  sec.append(h('div', 'card-h', title));
  sec.append(typeof body === 'string' ? h('pre', `card-pre ${cls}`.trim(), body) : body);
  return sec;
}

// Diff lines as colored rows (kinds from view-logic.js).
function diffPre(lines) {
  const pre = h('pre', 'card-pre diff');
  const kinds = ViewLogic.diffKinds(lines);
  lines.forEach((l, k) => pre.append(h('span', `d-${kinds[k]}`, l || ' '))); // block spans: one line each
  return pre;
}

// What an edit changed: the patch in the result, else the input's strings.
function editLines(tool, input, result) {
  const r = result && typeof result === 'object' ? result : {};
  if (Array.isArray(r.structuredPatch) && r.structuredPatch.length) {
    return r.structuredPatch.flatMap((hk) => [
      `@@ -${hk.oldStart},${hk.oldLines} +${hk.newStart},${hk.newLines} @@`,
      ...(Array.isArray(hk.lines) ? hk.lines.map(String) : []),
    ]);
  }
  if (r.gitDiff && typeof r.gitDiff.patch === 'string') return r.gitDiff.patch.split('\n');
  // An empty side (a new file, a notebook cell) adds no line.
  const side = (text, mark) => (text ? String(text).split('\n').map((x) => `${mark}${x}`) : []);
  const pair = (o, n) => [...side(o, '-'), ...side(n, '+')];
  if (tool === 'Edit') return pair(input.old_string, input.new_string);
  if (tool === 'MultiEdit' && Array.isArray(input.edits)) return input.edits.flatMap((x, k) => [`@@ ${k + 1}번째 수정 @@`, ...pair(x.old_string, x.new_string)]);
  if (tool === 'Write' && typeof input.content === 'string') return input.content.split('\n').map((x) => `+${x}`);
  if (tool === 'NotebookEdit') return pair('', input.new_source);
  return null;
}

function cardBody(id, e) {
  const d = e.detail || {};
  const i = d.input && typeof d.input === 'object' ? d.input : {};
  const r = e.result;
  const out = [];
  const tool = e.tool || '';
  if (e.kind === 'prompt') out.push(cardSec('프롬프트', asText(d.prompt || e.text)));
  else if (e.kind === 'error') out.push(cardSec('오류', asText(d.error || e.text), 'err'));
  else if (e.kind === 'wait' && d.message) out.push(cardSec('알림', asText(d.message)));
  else if (['tool', 'fail', 'wait'].includes(e.kind) && d.input !== undefined) {
    if (e.file) {
      const row = h('div', 'card-file');
      row.append(fileLink(id, e.file, e.file, e));
      out.push(row);
    }
    if (tool === 'Bash') {
      out.push(cardSec('명령', asText(i.command)));
      if (i.description) out.push(cardSec('설명', asText(i.description)));
      if (r && typeof r === 'object' && !r.omitted && !r.empty) {
        if (r.stdout) out.push(cardSec('출력', asText(r.stdout)));
        if (r.stderr) out.push(cardSec('오류 출력', asText(r.stderr), 'err'));
        if (!r.stdout && !r.stderr) out.push(h('div', 'card-note', '출력 없음'));
        if (r.interrupted) out.push(h('div', 'card-note err', '중단됨'));
      }
    } else if (['Edit', 'MultiEdit', 'Write', 'NotebookEdit'].includes(tool)) {
      const lines = editLines(tool, i, r);
      if (lines) out.push(cardSec(tool === 'Write' && !(r && r.structuredPatch) ? '내용' : '변경', diffPre(lines)));
    } else if (tool === 'Read') {
      const range = [i.offset && `${i.offset}행부터`, i.limit && `${i.limit}행`].filter(Boolean).join(' ');
      const f = r && r.file && typeof r.file === 'object' ? r.file : null;
      const got = f && f.numLines != null ? `${f.numLines}행 읽음${f.totalLines ? ` (전체 ${f.totalLines}행)` : ''}` : '';
      if (range || got) out.push(h('div', 'card-note', [range, got].filter(Boolean).join(', ')));
    } else if (tool === 'Grep' || tool === 'Glob') {
      const cond = ['pattern', 'path', 'glob', 'type', 'output_mode'].filter((k) => i[k] != null).map((k) => `${k}: ${asText(i[k])}`);
      out.push(cardSec('조건', cond.join('\n')));
      if (r && typeof r === 'object') {
        if (r.numFiles != null) out.push(h('div', 'card-note', `파일 ${r.numFiles}개${r.truncated ? ' (일부)' : ''}`));
        if (r.content) out.push(cardSec('결과', asText(r.content)));
        else if (Array.isArray(r.filenames) && r.filenames.length) out.push(cardSec('파일', r.filenames.map(asText).join('\n')));
      }
    } else if (tool === 'Agent' || tool === 'Task') {
      if (i.subagent_type) out.push(h('div', 'card-note', `에이전트: ${asText(i.subagent_type)}`));
      if (i.description) out.push(cardSec('설명', asText(i.description)));
      if (i.prompt) out.push(cardSec('맡긴 일', asText(i.prompt)));
      const said = r && Array.isArray(r.content) ? r.content.map((c) => (c && c.text) || '').join('\n').trim() : '';
      if (said) out.push(cardSec('결과', said));
    } else {
      if (Object.keys(i).length) out.push(cardSec('입력', asText(i)));
      if (r !== undefined && !(r && (r.omitted || r.empty))) out.push(cardSec('결과', asText(r)));
    }
    if (r && r.omitted) out.push(h('div', 'card-note', '결과가 너무 커서 받지 않았습니다'));
    else if (r && r.empty) out.push(h('div', 'card-note', '결과 없음'));
    else if (e.kind === 'tool' && r === undefined && tool) out.push(h('div', 'card-note', '결과 기다리는 중'));
  }
  if (e.kind === 'fail' && (d.error || e.error)) out.push(cardSec('오류', asText(d.error || e.error), 'err'));
  return out;
}

function renderCard() {
  if (!cardAt) return;
  const a = agents.get(cardAt.id);
  const e = a && a.activity.find((x) => x.n === cardAt.n);
  const body = e ? cardBody(cardAt.id, e) : [];
  if (!e || !body.length || !cardAt.li.isConnected) { hideCard(); return; }
  const head = h('div', 'card-head');
  head.append(h('span', 'act-time', hhmmss(e.at)), h('span', 'act-tool', e.tool || ACT_LABEL[e.kind] || e.kind));
  if (e.who) head.append(h('span', 'act-who', e.who));
  card.dataset.kind = e.kind;
  card.replaceChildren(head, ...body);
  card.hidden = false;
  // Beside the panel, over the terminal; on the panel itself when there is no room.
  const panel = $('#inspector').getBoundingClientRect();
  const row = cardAt.li.getBoundingClientRect();
  const room = panel.left - 16;
  const width = room >= 300 ? Math.min(560, room) : panel.width - 16;
  card.style.width = `${width}px`;
  card.style.left = `${room >= 300 ? panel.left - width - 8 : panel.left + 8}px`;
  const top = Math.max(8, Math.min(row.top - 6, window.innerHeight - card.offsetHeight - 8));
  card.style.top = `${top}px`;
}

function cardHover(id, n, li) {
  clearTimeout(cardTimer);
  cardTimer = setTimeout(() => { cardAt = { id, n, li }; renderCard(); }, cardAt ? 80 : 300);
}

function cardLeave() {
  clearTimeout(cardTimer);
  cardTimer = setTimeout(hideCard, 250);
}

function hideCard() {
  clearTimeout(cardTimer);
  cardAt = null;
  card.hidden = true;
}

card.addEventListener('mouseenter', () => clearTimeout(cardTimer));
card.addEventListener('mouseleave', () => cardLeave());
// Esc closes the card first, then the viewer (view-logic.js escapeAction).
// Typed into a terminal or a text field it still reaches it.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.defaultPrevented) return;
  const t = e.target instanceof Element ? e.target : null;
  const inField = Boolean(t && (t.closest('.term') || t.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')));
  const act = ViewLogic.escapeAction({
    cardOpen: !card.hidden, viewerOpen: Boolean(viewing), inField,
    findOpen: !vfind.bar.hidden, inFind: Boolean(t && t.closest('#viewer-find')),
  });
  if (act.hideCard) hideCard();
  if (act.closeFind) closeViewerFind();
  if (act.closeViewer) showTerminalTab(); // the file tabs stay
  if (!act.consume) return;
  e.preventDefault();
  e.stopPropagation();
}, true);

// ---------- file viewer ----------
// Over the terminal: a change as a diff, or the file itself with line
// numbers, read by the main process (WSL files through \\wsl.localhost, so no
// editor is needed). Copy the path, show it in the file manager, or open it
// in VS Code when that is installed.
const viewer = {
  el: $('#viewer'), path: $('#viewer-path'), tabs: $('#viewer-tabs'), info: $('#viewer-info'), body: $('#viewer-body'),
  copy: $('#viewer-copy'), reveal: $('#viewer-reveal'), editor: $('#viewer-editor'),
};
let viewing = null; // { path, views, actions, token, tab }
let editorOk = false;
if (api.editorAvailable) api.editorAvailable().then((v) => { editorOk = Boolean(v); }).catch(() => {});

const sizeText = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)}MB` : n >= 1024 ? `${Math.round(n / 1024)}KB` : `${n}B`);

function diffStat(lines) {
  const { add, del } = ViewLogic.diffStat(lines);
  return `+${add} −${del}`;
}

// ---------- file tabs ----------
// Above the terminal: a fixed 터미널 tab, then one tab per file opened from
// the panels, per terminal. Opening a file already in a tab goes to that tab.
// File tabs are all one width: a long name ends in "…" and shows whole after
// a second's hover. When they overflow, < > at the end of the bar page
// through them. Esc goes back to the terminal and keeps the tabs. The bar
// shows only while files are open.
const TAB_TIP_MS = 1000;
const fileTabsEl = $('#file-tabs');
// A terminal's tabs belong to the project it was in when the first one
// opened (`root`): moving to another project closes them, as the viewer
// reads only files of the terminal's current project.
const fileTabs = new Map(); // terminal id -> { tabs: [{ key, label, spec, view }], current: key | null, root }
const tabsOf = (id) => fileTabs.get(id) || { tabs: [], current: null };
const tabIcon = (p) => (/\.svg$/i.test(p) ? '◇' : /\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i.test(p) ? '▦' : '≡');

const tabStrip = h('div', 'file-tabs-scroll');
const tabPrev = h('button', 'file-tabs-page', '<');
const tabNext = h('button', 'file-tabs-page', '>');
tabPrev.type = tabNext.type = 'button';
tabPrev.title = '앞 탭 보기';
tabNext.title = '뒤 탭 보기';
tabPrev.setAttribute('aria-label', '앞 탭 보기');
tabNext.setAttribute('aria-label', '뒤 탭 보기');
const tabPager = h('div', 'file-tabs-pager');
tabPager.append(tabPrev, tabNext);
const pageTabs = (dir) => tabStrip.scrollBy({ left: dir * Math.max(1, tabStrip.clientWidth - 40), behavior: 'smooth' });
tabPrev.addEventListener('click', () => pageTabs(-1));
tabNext.addEventListener('click', () => pageTabs(1));
function syncTabPager() {
  const over = tabStrip.scrollWidth > tabStrip.clientWidth + 1;
  tabPager.hidden = !over;
  tabPrev.disabled = tabStrip.scrollLeft <= 0;
  tabNext.disabled = tabStrip.scrollLeft + tabStrip.clientWidth >= tabStrip.scrollWidth - 1;
}
tabStrip.addEventListener('scroll', syncTabPager, { passive: true });
new ResizeObserver(syncTabPager).observe(tabStrip);

// The whole name of a tab, after TAB_TIP_MS on it.
const tabTip = h('div', 'file-tab-tip');
tabTip.hidden = true;
tabTip.setAttribute('role', 'tooltip');
document.body.append(tabTip);
let tabTipTimer = null;
function hideTabTip() { clearTimeout(tabTipTimer); tabTip.hidden = true; }
function tipOnHover(el, name, path) {
  el.addEventListener('mouseenter', () => {
    clearTimeout(tabTipTimer);
    tabTipTimer = setTimeout(() => {
      tabTip.replaceChildren(h('div', 'file-tab-tip-name', name));
      if (path && path !== name) tabTip.append(h('div', 'file-tab-tip-path', path));
      const r = el.getBoundingClientRect();
      tabTip.hidden = false;
      tabTip.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - tabTip.offsetWidth - 4))}px`;
      tabTip.style.top = `${r.bottom + 4}px`;
    }, TAB_TIP_MS);
  });
  el.addEventListener('mouseleave', hideTabTip);
}

function renderFileTabs() {
  hideTabTip();
  const ft = tabsOf(activeId);
  const show = ft.tabs.length > 0 && pipe.view !== 'pipeline';
  if (fileTabsEl.hidden === show) requestAnimationFrame(fitActive); // the terminal's height changes
  fileTabsEl.hidden = !show;
  if (!show) { tabStrip.replaceChildren(); return; }
  const tab = (label, on, icon) => {
    const b = h('div', `file-tab${on ? ' on' : ''}`);
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(on));
    b.append(h('span', 'file-tab-icon', icon), h('span', 'file-tab-name', label));
    return b;
  };
  const term = tab('터미널', ft.current === null, '›_');
  term.classList.add('file-tab-term');
  term.title = '터미널로 (Esc)';
  term.addEventListener('click', () => showTerminalTab());
  const items = ft.tabs.map((t) => {
    const b = tab(t.label, ft.current === t.key, tabIcon(t.key));
    const x = h('button', 'file-tab-close', '✕');
    x.type = 'button';
    x.title = '탭 닫기';
    x.setAttribute('aria-label', `${t.label} 탭 닫기`);
    x.addEventListener('click', (e) => { e.stopPropagation(); closeFileTab(t.key); });
    b.append(x);
    b.addEventListener('click', () => showFileTab(t.key));
    b.addEventListener('auxclick', (e) => { if (e.button === 1) closeFileTab(t.key); }); // middle click, like a browser
    tipOnHover(b, t.label, t.key);
    return b;
  });
  tabStrip.replaceChildren(...items);
  // The strip stays in place (keeps its scroll); only the 터미널 tab is new.
  if (tabStrip.parentNode === fileTabsEl) fileTabsEl.replaceChild(term, fileTabsEl.firstChild);
  else fileTabsEl.replaceChildren(term, tabStrip, tabPager);
  tabStrip.querySelector('.file-tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  syncTabPager();
}

// `spec`: what openViewer takes; `label`: the tab's name (default: the
// path's last part).
function openViewer(spec) {
  const id = activeId || '';
  const ft = tabsOf(id);
  const key = spec.path;
  const label = spec.label || String(spec.path).split(/[\\/]/).pop() || String(spec.path);
  ft.tabs = ViewLogic.openTab(ft.tabs, { key, label, spec, view: spec.key || null });
  ft.current = key;
  if (!fileTabs.has(id) && id) api.projectRoot?.(id).then((root) => { ft.root = root; }).catch(() => {});
  fileTabs.set(id, ft);
  renderFileTabs();
  showViewer(spec, ft.tabs.find((t) => t.key === key));
}

// After a terminal's folder changed: its tabs go if it left their project.
async function checkTabsProject(id) {
  const ft = fileTabs.get(id);
  if (!ft || !ft.root) return;
  const root = await api.projectRoot?.(id).catch(() => null);
  if (!root || root === ft.root || fileTabs.get(id) !== ft) return;
  fileTabs.delete(id);
  if (id === activeId) showTerminalTab(false);
}

function showFileTab(key) {
  const ft = tabsOf(activeId);
  const t = ft.tabs.find((x) => x.key === key);
  if (!t) return;
  ft.current = key;
  renderFileTabs();
  // Back to the view it showed (a search hit's line only the first time).
  showViewer({ ...t.spec, key: t.view || t.spec.key, line: null, find: null }, t);
}

function showTerminalTab(focusTerminal = true) {
  const ft = fileTabs.get(activeId);
  if (ft) ft.current = null;
  renderFileTabs();
  closeViewer(focusTerminal);
}

function closeFileTab(key) {
  const ft = tabsOf(activeId);
  const next = ViewLogic.tabAfterClose(ft.tabs.map((t) => t.key), key, ft.current);
  ft.tabs = ft.tabs.filter((t) => t.key !== key);
  if (next === null) showTerminalTab();
  else if (next !== ft.current) showFileTab(next);
  else renderFileTabs();
}

// The shown terminal's tabs, after switching terminals.
function restoreFileTabs() {
  const ft = tabsOf(activeId);
  if (ft.current === null) { renderFileTabs(); return; }
  showFileTab(ft.current);
}

// `views`: [{ key, label, lines }] (a diff) or [{ key, label, load }] (async,
// resolves to { text } | { lines } | { binary, size } | { error }).
// `tab`: the file tab it shows, which remembers the view chosen.
function showViewer({ path, views, key, line = null, find = null, actions = {} }, tab = null) {
  hideCard();
  // An open find bar stays, with its word: found again in this file.
  clearTimeout(vfind.timer);
  clearFindMarks();
  vfind.ranges = [];
  if (!vfind.bar.hidden) vfind.count.textContent = '…'; // not the previous file's count while this one loads
  viewing = { path, views, actions, line, find, token: null, tab };
  setViewerPath(path);
  viewer.tabs.replaceChildren(...views.map((v) => {
    const b = h('button', 'tab', v.label);
    b.type = 'button';
    b.setAttribute('role', 'tab');
    b.dataset.key = v.key;
    b.addEventListener('click', () => showView(v.key));
    return b;
  }));
  viewer.tabs.hidden = views.length < 2;
  viewer.copy.textContent = actions.copy ? actions.copy.label : '경로 복사';
  viewer.reveal.hidden = !actions.reveal;
  viewer.editor.hidden = !(actions.editor && editorOk);
  viewer.el.hidden = false;
  showView(key || views[0].key);
  viewer.body.focus({ preventScroll: true });
}

// Markdown as read-only DOM (view-logic.js markdownBlocks/inlineSpans):
// text only; web links open in the browser.
// `link`: { id, base } of the file shown, so a relative link (a skill's
// reference.md) opens that file in the viewer when it stays in its folder.
function inlineNodes(text, link = null) {
  return ViewLogic.inlineSpans(text).map((sp) => {
    if (sp.t === 'text') return document.createTextNode(sp.s);
    if (sp.t === 'code') return h('code', null, sp.s);
    if (sp.t === 'b') return h('strong', null, sp.s);
    if (sp.t === 'i') return h('em', null, sp.s);
    const a = h('a', null, sp.s);
    a.title = sp.href;
    if (/^https?:\/\//i.test(sp.href)) a.addEventListener('click', () => api.openExternal(sp.href));
    else if (link && !/^[a-z][\w+.-]*:/i.test(sp.href) && !sp.href.startsWith('#') && !sp.href.startsWith('/')) {
      const rel = ViewLogic.relativeInside(sp.href);
      const cut = Math.max(link.base.lastIndexOf('/'), link.base.lastIndexOf('\\'));
      if (rel) {
        const target = `${link.base.slice(0, cut + 1)}${rel}`;
        a.title = `${target}\n클릭: 열기`;
        a.addEventListener('click', () => openConfigFile(link.id, target));
      } else {
        a.classList.add('inert');
        a.title = `${sp.href}\n이 파일의 폴더 밖이라 열 수 없습니다`;
      }
    } else {
      a.classList.add('inert');
    }
    return a;
  });
}

function markdownView(text, link = null) {
  const nodes = (t) => inlineNodes(t, link);
  const box = h('div', 'md');
  for (const b of ViewLogic.markdownBlocks(text)) {
    if (b.type === 'front') {
      const dl = h('dl', 'md-front');
      for (const [k, v] of b.pairs) dl.append(h('dt', null, k), h('dd', null, v));
      box.append(dl);
    } else if (b.type === 'h') {
      const el = h(`h${b.level}`);
      el.append(...nodes(b.text));
      box.append(el);
    } else if (b.type === 'code') {
      box.append(h('pre', 'md-code', b.text));
    } else if (b.type === 'list') {
      const ul = h(b.ordered ? 'ol' : 'ul');
      for (const it of b.items) {
        const li = h('li');
        li.style.marginLeft = `${it.depth * 18}px`;
        li.append(...nodes(it.text));
        ul.append(li);
      }
      box.append(ul);
    } else if (b.type === 'quote') {
      const q = h('blockquote');
      q.append(...nodes(b.text));
      box.append(q);
    } else if (b.type === 'table') {
      const t = h('table');
      b.rows.forEach((row, k) => {
        const tr = h('tr');
        for (const c of row) { const cell = h(k === 0 ? 'th' : 'td'); cell.append(...nodes(c)); tr.append(cell); }
        t.append(tr);
      });
      box.append(t);
    } else if (b.type === 'hr') {
      box.append(h('hr'));
    } else {
      const para = h('p');
      para.append(...nodes(b.text));
      box.append(para);
    }
  }
  return box;
}

// The views of a file as it is: an SVG is a picture (그림) and its source
// (원문); any other file is one view (an image shows as a picture).
function fileViews(id, file) {
  if (!/\.svg$/i.test(file)) return [{ key: 'file', label: '파일', load: () => api.readFile(id, file) }];
  return [
    { key: 'file', label: '그림', load: () => api.readFile(id, file) },
    { key: 'source', label: '원문', load: () => api.readFile(id, file, { text: true }) },
  ];
}

// A file behind a Claude config item: Markdown is shown read ("읽기") and as
// written ("원문"); other files (settings JSON) as they are.
// `line`: shown from that line, marked (a content search result); a
// Markdown file then opens as written. `find`: the word that search found,
// put in the viewer's find bar.
function openConfigFile(id, file, line = null, find = null) {
  if (!id) return;
  const read = () => api.readFile(id, file);
  const views = /\.(md|markdown)$/i.test(file)
    ? [
      { key: 'read', label: '읽기', load: async () => { const r = await read(); return typeof r.text === 'string' ? { ...r, markdown: r.text, link: { id, base: r.path || file } } : r; } },
      { key: 'file', label: '원문', load: read },
    ]
    : fileViews(id, file);
  const lineKey = views.some((v) => v.key === 'source') ? 'source' : 'file'; // a search hit is a line of text
  openViewer({ path: file, views, key: line ? lineKey : undefined, line, find, actions: { reveal: () => api.revealFile(id, file) } });
}

// Marks line `line` of a code view and scrolls it into view.
function markLine(box, line) {
  const text = box.querySelector('.viewer-text');
  if (!text) return;
  const style = getComputedStyle(text);
  const lh = parseFloat(style.lineHeight) || 18;
  const top = (parseFloat(style.paddingTop) || 0) + (line - 1) * lh;
  const mark = h('div', 'viewer-hit');
  mark.style.top = `${top}px`;
  mark.style.height = `${lh}px`;
  box.append(mark);
  viewer.body.scrollTop = Math.max(0, top - viewer.body.clientHeight / 3);
}

function codeView(text) {
  const lines = text.split('\n');
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  const box = h('div', 'viewer-code');
  box.append(h('pre', 'viewer-gutter', lines.map((_, k) => k + 1).join('\n')), h('pre', 'viewer-text', lines.join('\n')));
  return { box, count: lines.length };
}

async function showView(key) {
  if (!viewing) return;
  const v = viewing.views.find((x) => x.key === key) || viewing.views[0];
  if (viewing.tab) viewing.tab.view = v.key;
  for (const b of viewer.tabs.children) b.setAttribute('aria-selected', String(b.dataset.key === v.key));
  viewer.info.textContent = '';
  viewer.body.scrollTop = 0;
  viewer.body.scrollLeft = 0;
  let r = v.lines ? { lines: v.lines } : null;
  if (!r) {
    viewer.body.replaceChildren(h('div', 'viewer-msg', '읽는 중…'));
    const token = {};
    viewing.token = token;
    r = await Promise.resolve(v.load()).catch(() => null) || { error: '읽을 수 없습니다' };
    if (!viewing || viewing.token !== token) return; // closed or switched meanwhile
  }
  // The main process resolves a relative activity path: show and copy that.
  if (typeof r.path === 'string' && r.path) {
    viewing.absPath = r.path;
    setViewerPath(r.path);
  }
  if (r.error) viewer.body.replaceChildren(h('div', 'viewer-msg', r.error));
  else if (typeof r.image === 'string') {
    const img = h('img', 'viewer-image');
    img.src = r.image;
    img.alt = '';
    img.addEventListener('load', () => { viewer.info.textContent = `${img.naturalWidth}×${img.naturalHeight} · ${sizeText(r.size || 0)}`; }, { once: true });
    img.addEventListener('error', () => viewer.body.replaceChildren(h('div', 'viewer-msg', '이미지를 표시할 수 없습니다')), { once: true });
    const box = h('div', 'viewer-image-box');
    box.append(img);
    viewer.body.replaceChildren(box);
    viewer.info.textContent = sizeText(r.size || 0);
  } else if (r.tooLarge) viewer.body.replaceChildren(h('div', 'viewer-msg', `이미지가 커서 표시하지 않습니다 (${sizeText(r.size || 0)}, ${sizeText(r.limit || 0)}까지)`));
  else if (r.binary) viewer.body.replaceChildren(h('div', 'viewer-msg', `바이너리 파일이라 표시하지 않습니다 (${sizeText(r.size || 0)})`));
  else if (typeof r.markdown === 'string') {
    viewer.body.replaceChildren(markdownView(r.markdown, r.link || null));
    viewer.info.textContent = `${sizeText(r.size || 0)}${r.truncated ? ' · 앞부분만 표시' : ''}`;
  } else if (r.lines) {
    viewer.body.replaceChildren(r.lines.length ? diffPre(r.lines) : h('div', 'viewer-msg', '변경 없음'));
    viewer.info.textContent = diffStat(r.lines);
  } else {
    const { box, count } = codeView(r.text || '');
    viewer.body.replaceChildren(box);
    viewer.info.textContent = `${count}줄, ${sizeText(r.size || 0)}${r.truncated ? ', 앞부분만 표시' : ''}`;
    if (viewing.line && viewing.line <= count) markLine(box, viewing.line);
  }
  afterViewShown();
}

// A long path is cut at its start, so the file name stays visible.
function setViewerPath(p) {
  viewer.path.replaceChildren(h('span', null, p));
  viewer.path.title = p;
}

function closeViewer(focusTerminal = true) {
  if (!viewing) return;
  closeViewerFind(false);
  viewing = null;
  viewer.el.hidden = true;
  viewer.body.replaceChildren();
  if (focusTerminal) agents.get(activeId)?.term.focus();
}

function flashButton(btn, ok) {
  btn.classList.add(ok ? 'done' : 'failed');
  setTimeout(() => btn.classList.remove('done', 'failed'), 900);
}


// ---------- find in the file viewer ----------
// Ctrl+Shift+F (or Ctrl+F in the viewer) while a file is shown: like the
// terminal's search, every match marked, the current one brighter, Enter /
// Shift+Enter to the next / previous, Esc closes it. Matches are drawn with
// CSS highlights (the shown text is not changed); line numbers are not
// searched.
const vfind = {
  bar: $('#viewer-find'), input: $('#viewer-find-input'), count: $('#viewer-find-count'),
  prev: $('#viewer-find-prev'), next: $('#viewer-find-next'), close: $('#viewer-find-close'),
  ranges: [], index: -1, timer: null,
};
const FIND_MAX = 5000;
const canHighlight = typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function';

function clearFindMarks() {
  if (!canHighlight) return;
  CSS.highlights.delete('viewer-find');
  CSS.highlights.delete('viewer-find-current');
}

// The shown text, as text nodes in order (not the line numbers).
function viewerTextNodes() {
  const walker = document.createTreeWalker(viewer.body, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement && n.parentElement.closest('.viewer-gutter') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const out = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) out.push(n);
  return out;
}

// Finds what is typed in the shown text; the current match is the first
// one at or below `fromY` (a screen position: what is in view, or the line
// a content search result marked).
function runViewerFind(fromY = viewer.body.getBoundingClientRect().top) {
  clearFindMarks();
  vfind.ranges = [];
  vfind.index = -1;
  const q = vfind.input.value;
  if (!q || !viewing || !canHighlight) { vfind.count.textContent = q && !canHighlight ? '지원 안 됨' : ''; return; }
  for (const node of viewerTextNodes()) {
    for (const [a, b] of ViewLogic.findAll(node.data, q, FIND_MAX - vfind.ranges.length)) {
      const r = new Range();
      r.setStart(node, a);
      r.setEnd(node, b);
      vfind.ranges.push(r);
    }
    if (vfind.ranges.length >= FIND_MAX) break;
  }
  if (!vfind.ranges.length) { vfind.count.textContent = '없음'; return; }
  CSS.highlights.set('viewer-find', new Highlight(...vfind.ranges));
  // The matches run down the page in order: the first below `fromY` by
  // halving (not a measure of each).
  // A match with no box (in something hidden) breaks the order: then one
  // by one.
  const below = (r) => {
    const rect = r.getBoundingClientRect();
    return rect.width || rect.height ? rect.bottom > fromY + 1 : null;
  };
  let lo = 0;
  let hi = vfind.ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const b = below(vfind.ranges[mid]);
    if (b === null) { lo = vfind.ranges.findIndex((r) => below(r) === true); if (lo === -1) lo = vfind.ranges.length; break; }
    if (b) hi = mid; else lo = mid + 1;
  }
  vfind.index = lo < vfind.ranges.length ? lo : 0;
  showFindCurrent();
}

function showFindCurrent() {
  const r = vfind.ranges[vfind.index];
  if (!r) return;
  CSS.highlights.set('viewer-find-current', new Highlight(r));
  const more = vfind.ranges.length >= FIND_MAX ? '+' : '';
  vfind.count.textContent = `${vfind.index + 1}/${vfind.ranges.length}${more}`;
  // Into view, a third from the top (below the find bar), and sideways in a long line.
  const box = viewer.body.getBoundingClientRect();
  const rect = r.getBoundingClientRect();
  if (rect.top < box.top + 40 || rect.bottom > box.bottom - 10) viewer.body.scrollTop += rect.top - box.top - box.height / 3;
  if (rect.left < box.left || rect.right > box.right) viewer.body.scrollLeft += rect.left - box.left - box.width / 3;
}

function stepFind(dir) {
  if (!vfind.ranges.length) { runViewerFind(); return; }
  vfind.index = (vfind.index + dir + vfind.ranges.length) % vfind.ranges.length;
  showFindCurrent();
}

// Right under the viewer's head, however tall it is.
function placeViewerFind() {
  const head = viewer.el.querySelector('.viewer-head');
  if (head) vfind.bar.style.top = `${head.offsetHeight + 6}px`;
}

function openViewerFind() {
  if (!viewing) return;
  placeViewerFind();
  const sel = String(window.getSelection() || '');
  if (sel && !sel.includes('\n') && viewer.body.contains(window.getSelection().anchorNode)) vfind.input.value = sel;
  vfind.bar.hidden = false;
  vfind.input.focus();
  vfind.input.select();
  runViewerFind();
}

function closeViewerFind(focusBody = true) {
  clearTimeout(vfind.timer);
  clearFindMarks();
  vfind.ranges = [];
  if (vfind.bar.hidden) return;
  vfind.bar.hidden = true;
  vfind.count.textContent = '';
  if (focusBody && viewing) viewer.body.focus({ preventScroll: true });
}

// A view was drawn (opened, another tab, read again): found again in it.
// A file opened from the content search starts with its word, at the line
// that result was.
function afterViewShown() {
  if (!viewing) return;
  if (viewing.find) {
    vfind.input.value = viewing.find;
    viewing.find = null;
    vfind.bar.hidden = false;
  }
  if (vfind.bar.hidden) return;
  placeViewerFind();
  const hit = viewer.body.querySelector('.viewer-hit');
  runViewerFind(hit ? hit.getBoundingClientRect().top : undefined);
}

vfind.input.addEventListener('input', () => {
  clearTimeout(vfind.timer);
  vfind.timer = setTimeout(() => { vfind.timer = null; runViewerFind(); }, 120);
});
// Enter: to the next match (Shift: previous); right after typing, to the
// first one for the new word.
function findEnter(back) {
  if (vfind.timer) {
    clearTimeout(vfind.timer);
    vfind.timer = null;
    runViewerFind();
    if (back) stepFind(-1);
    return;
  }
  stepFind(back ? -1 : 1);
}
let findEnterAfterCompose = null; // the Enter that ended a Hangul syllable: acted on once it is in the box
vfind.input.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) {
    if (e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter') findEnterAfterCompose = { back: e.shiftKey };
    return;
  }
  findEnterAfterCompose = null; // a composition that ended without its compositionend
  if (e.key === 'Enter') {
    e.preventDefault();
    findEnter(e.shiftKey);
  }
  // Esc: the document's handler (escapeAction) closes the find bar.
});
vfind.input.addEventListener('blur', () => { findEnterAfterCompose = null; });
vfind.input.addEventListener('compositionend', () => {
  const pending = findEnterAfterCompose;
  findEnterAfterCompose = null;
  if (!pending) return;
  // The syllable's input event comes next: then the word is complete.
  setTimeout(() => findEnter(pending.back), 0);
});
vfind.prev.addEventListener('click', () => stepFind(-1));
vfind.next.addEventListener('click', () => stepFind(1));
vfind.close.addEventListener('click', () => closeViewerFind());
viewer.el.addEventListener('keydown', (e) => {
  if (e.ctrlKey && !e.shiftKey && !e.altKey && e.code === 'KeyF') { e.preventDefault(); openViewerFind(); }
  else if (e.key === 'F3' && !vfind.bar.hidden) { e.preventDefault(); stepFind(e.shiftKey ? -1 : 1); }
});
viewer.copy.addEventListener('click', async () => {
  if (!viewing) return;
  const text = viewing.actions.copy ? viewing.actions.copy.text : viewing.absPath || viewing.path;
  flashButton(viewer.copy, await Promise.resolve(api.clipboardWrite(text)).then(() => true, () => false));
});
viewer.reveal.addEventListener('click', async () => {
  if (viewing && viewing.actions.reveal) flashButton(viewer.reveal, await viewing.actions.reveal().catch(() => false));
});
viewer.editor.addEventListener('click', async () => {
  if (viewing && viewing.actions.editor) flashButton(viewer.editor, await viewing.actions.editor().catch(() => false));
});

// A file from the activity log: what that line changed, and the file now.
function openActivityFile(id, file, entry) {
  const views = [];
  const input = entry && entry.detail && entry.detail.input;
  const lines = input && typeof input === 'object' ? editLines(entry.tool, input, entry.result) : null;
  if (lines) views.push({ key: 'change', label: '이번 변경', lines });
  views.push(...fileViews(id, file));
  openViewer({
    path: file, views,
    actions: { reveal: () => api.revealFile(id, file), editor: () => api.openFile(id, file) },
  });
}
// The panel body scrolls (not the list): the card would stay beside another line.
insp.list.closest('.tab-body').addEventListener('scroll', () => hideCard(), { passive: true });

function renderActivity() {
  hideCard();
  const id = activeId;
  const list = agents.get(id)?.activity || [];
  insp.list.replaceChildren(...list.slice().reverse().map((e) => activityRow(id, e)));
  insp.empty.hidden = list.length > 0;
}

function renderInspector() {
  renderCtxDetail();
  renderActivity();
}

let activityMax = 200; // the main process says how many lines it keeps

function trimActivity(list) {
  if (list.length > activityMax) list.splice(0, list.length - activityMax);
}

// The log so far, merged with lines that arrived while it was loading: those
// are newer, or a line from the snapshot re-sent as failed, so they win.
async function loadActivity(id) {
  const a = agents.get(id);
  if (!a || !api.activity) return;
  const got = await api.activity(id).catch(() => null);
  if (!got || !agents.has(id)) return;
  if (got.max > 0) activityMax = got.max;
  const live = new Map(a.activity.map((e) => [e.n, e]));
  const merged = got.entries.map((e) => live.get(e.n) || e);
  const seen = new Set(merged.map((e) => e.n));
  a.activity = [...merged, ...a.activity.filter((e) => !seen.has(e.n))].sort((x, y) => x.n - y.n);
  trimActivity(a.activity);
  if (id === activeId) renderActivity();
}

// New line, or a tool line now marked failed (same n).
function onActivity(id, entry) {
  const a = agents.get(id);
  if (!a) return;
  // A change Claude just made, or the end of its turn: the git tab follows.
  // (at most every 3 s while Claude works; see loadGit)
  if (id === activeId && entry.kind === 'done') { loadGit(150); loadTree(150, true); }
  else if (id === activeId && entry.result !== undefined && /^(Edit|MultiEdit|Write|NotebookEdit|Bash)$/.test(entry.tool || '')) { loadGit(3000, false); loadTree(3000); }
  const i = a.activity.findIndex((e) => e.n === entry.n);
  if (i !== -1) a.activity[i] = entry;
  else {
    a.activity.push(entry);
    trimActivity(a.activity);
  }
  if (id !== activeId) return;
  if (i !== -1) {
    const row = activityRow(id, entry);
    insp.list.querySelector(`.act[data-n="${entry.n}"]`)?.replaceWith(row);
    // The card follows the line it shows (a result or failure just arrived).
    if (cardAt && cardAt.id === id && cardAt.n === entry.n) { cardAt.li = row; renderCard(); }
    return;
  }
  insp.list.prepend(activityRow(id, entry));
  while (insp.list.children.length > activityMax) insp.list.lastElementChild.remove();
  insp.empty.hidden = true;
}

// ---------- git tab ----------
// The repository at the active terminal's folder: branch, changed files and
// recent commits (read-only; git-view.js). A file or commit opens in the viewer.
const gitEls = { head: $('#git-head'), body: $('#git-body') };
let gitStale = true;
let gitTimer = null;
let gitToken = null;
let lastGitAt = 0;

function gitVisible() {
  return !app.classList.contains('inspector-closed') && inspectorTab === 'git';
}

let gitDue = 0; // when the scheduled read runs
let gitFresh = false; // the scheduled read finds the repository root again

// One read at a time; a request during a read runs once more after it.
const readGit = ViewLogic.serial(async () => {
  const id = activeId;
  const fresh = gitFresh;
  gitFresh = false;
  if (!id || !api.gitStatus || !gitVisible()) { gitStale = true; return; }
  gitStale = false;
  const token = {};
  gitToken = token;
  if (!gitEls.body.childElementCount) gitEls.body.replaceChildren(h('p', 'hint', '읽는 중…'));
  const r = await api.gitStatus(id, fresh).catch(() => null) || { error: '읽을 수 없습니다' };
  lastGitAt = Date.now();
  if (gitToken === token && id === activeId && !r.stale) renderGit(id, r, fresh);
});

// A read in `delay` ms. An earlier one already scheduled is kept: refreshes
// while Claude works come every few seconds, never pushed back for good.
// `fresh` (all but those refreshes) also looks for the repository root again.
function loadGit(delay = 150, fresh = true) {
  if (fresh) gitFresh = true;
  const due = Date.now() + delay;
  if (gitTimer && gitDue <= due) return;
  clearTimeout(gitTimer);
  gitDue = due;
  gitTimer = setTimeout(() => { gitTimer = null; readGit(); }, delay);
}

function clearGit() {
  gitToken = null;
  gitEls.head.replaceChildren();
  gitEls.body.replaceChildren(h('p', 'hint', '읽는 중…'));
}

function agoText(t) {
  if (!t) return '';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s}초 전`;
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  if (s < 86400) return `${Math.floor(s / 3600)}시간 전`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}일 전`;
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function gitNum(n) {
  const box = h('span', 'git-num');
  if (!n) return box;
  if (n.add == null) { box.textContent = '바이너리'; return box; }
  box.append(h('span', 'a', `+${n.add}`), h('span', 'd', `−${n.del}`));
  return box;
}

function gitFileRow(id, root, f, st, num) {
  const li = h('li', 'git-file');
  const stEl = h('span', 'git-st', st);
  stEl.dataset.st = st;
  const name = h('span', 'git-name');
  const slash = f.path.lastIndexOf('/');
  const inner = h('span');
  if (slash !== -1) inner.append(h('span', 'git-dir', f.path.slice(0, slash + 1)));
  inner.append(document.createTextNode(f.path.slice(slash + 1)));
  name.append(inner);
  li.title = f.orig ? `${f.orig} → ${f.path}` : f.path;
  li.append(stEl, name, gitNum(num));
  if (f.index === '?' && f.path.endsWith('/')) {
    // A new folder: its files are listed under it on the first click.
    li.classList.add('git-folder');
    inner.append(h('span', 'git-caret', ' ▸'));
    li.title = `${f.path}\n새 폴더: 클릭해서 안의 파일 보기`;
    li.addEventListener('click', () => expandGitFolder(id, root, f, li));
  } else {
    li.addEventListener('click', () => openGitFile(id, root, f));
  }
  return li;
}

// New folders opened by the user, kept across refreshes (root + path), with
// their last file list: shown at once after a refresh, listed again only on
// the fresh reads (not every few seconds while Claude works).
const gitOpenFolders = new Set();
const gitFolderFiles = new Map();

// A click opens a new folder's file list under it, the next one closes it.
function folderRows(id, root, key, r) {
  const rows = r.error ? [h('li', 'hint', r.error)]
    : r.files.map((p) => { const row = gitFileRow(id, root, { path: p, index: '?', work: '?', orig: null }, '?', null); row.classList.add('git-sub'); return row; });
  if (r.total > (r.files || []).length) rows.push(h('li', 'hint', `${r.files.length}개만 표시 (전체 ${r.total}개)`));
  if (!rows.length) rows.push(h('li', 'hint', '파일 없음'));
  for (const row of rows) row.dataset.sub = key;
  return rows;
}

function dropFolderRows(li, key) {
  while (li.nextElementSibling && li.nextElementSibling.dataset.sub === key) li.nextElementSibling.remove();
}

async function expandGitFolder(id, root, f, li, toggle = true, relist = true) {
  const key = `${root}\n${f.path}`;
  const caret = li.querySelector('.git-caret');
  if (li.dataset.open) {
    if (!toggle) return;
    delete li.dataset.open;
    gitOpenFolders.delete(key);
    gitFolderFiles.delete(key);
    if (caret) caret.textContent = ' ▸';
    dropFolderRows(li, key);
    return;
  }
  li.dataset.open = '1';
  gitOpenFolders.add(key);
  if (caret) caret.textContent = ' ▾';
  const cached = gitFolderFiles.get(key);
  if (cached) li.after(...folderRows(id, root, key, cached));
  if (cached && !relist) return;
  const r = await api.gitUntracked(id, f.path).catch(() => null) || { error: '읽을 수 없습니다' };
  if (!li.isConnected || !li.dataset.open) return;
  if (!r.error) gitFolderFiles.set(key, r);
  dropFolderRows(li, key);
  li.after(...folderRows(id, root, key, r));
}

// Sections of the git tab (staged, changed, new files, commits) fold like
// the config groups; which ones are open is remembered.
let gitOpen = {};
try { gitOpen = JSON.parse(readPref('gitOpen', '{}')) || {}; } catch { gitOpen = {}; }

function gitSection(key, label, count, list) {
  const d = document.createElement('details');
  d.className = 'cfg-group git-group';
  d.open = gitOpen[key] !== false; // open unless closed before
  const sum = document.createElement('summary');
  sum.append(h('span', null, label), h('span', 'count', String(count)));
  d.append(sum, list);
  d.addEventListener('toggle', () => { gitOpen[key] = d.open; writePref('gitOpen', JSON.stringify(gitOpen)); });
  return d;
}

function renderGit(id, r, fresh = true) {
  gitEls.head.replaceChildren();
  if (r.error || r.notRepo) {
    const cwd = agents.get(id)?.info.cwd || '';
    gitEls.body.replaceChildren(h('p', 'hint', r.error || `git 저장소가 아닙니다: ${cwd}`));
    return;
  }
  gitEls.head.append(h('span', 'git-branch', r.branch ? `⎇ ${r.branch}` : '⎇ (브랜치 없음)'));
  gitEls.head.append(h('span', 'git-sync', r.upstream ? `${r.upstream} ↑${r.ahead} ↓${r.behind}` : '원격 브랜치 없음'));
  gitEls.head.append(h('span', 'git-root ellipsis', r.root || '/'));
  gitEls.head.lastChild.title = r.root || '/';
  const groups = [
    ['staged', '스테이징됨', r.files.filter((f) => f.index !== ' ' && f.index !== '?'), (f) => [f.index, f.staged]],
    ['changed', '변경됨', r.files.filter((f) => f.work !== ' ' && f.work !== '?'), (f) => [f.work, f.unstaged]],
    ['new', '새 파일', r.files.filter((f) => f.index === '?'), () => ['?', null]],
  ];
  const parts = [];
  const reopen = [];
  for (const [key, label, files, cols] of groups) {
    if (!files.length) continue;
    const ul = h('ul', 'git-list');
    for (const f of files) {
      const [st, num] = cols(f);
      const row = gitFileRow(id, r.root, f, st, num);
      ul.append(row);
      if (row.classList.contains('git-folder') && gitOpenFolders.has(`${r.root}\n${f.path}`)) reopen.push([f, row]);
    }
    parts.push(gitSection(key, label, files.length, ul));
  }
  if (!parts.length) parts.push(h('p', 'hint', '바뀐 파일이 없습니다.'));
  if (r.total > r.files.length) parts.push(h('p', 'hint', `바뀐 파일이 많아 ${r.files.length}개만 표시합니다 (전체 ${r.total}개).`));
  if (r.commits.length) {
    const ul = h('ul', 'git-list');
    for (const c of r.commits) {
      const li = h('li', 'git-commit');
      li.append(h('span', 'git-hash', c.short), h('span', 'git-subject', c.subject), h('span', 'git-when', agoText(c.time)));
      li.title = `${c.subject}${c.time ? `\n${new Date(c.time).toLocaleString()}` : ''}`;
      li.addEventListener('click', () => openViewer({
        path: `${c.short} ${c.subject}`,
        label: `커밋 ${c.short}`,
        views: [{ key: 'show', label: '커밋', load: () => api.gitShow(id, c.hash) }],
        actions: { copy: { label: '해시 복사', text: c.hash } },
      }));
      ul.append(li);
    }
    parts.push(gitSection('commits', '최근 커밋', r.commits.length, ul));
  }
  gitEls.body.replaceChildren(...parts);
  // Folders the user had open stay open after a refresh (listed again only
  // on a fresh read).
  for (const [f, row] of reopen) expandGitFolder(id, r.root, f, row, false, fresh);
}

// A changed file: its diff against HEAD (a new file: all of it), and the file.
function openGitFile(id, root, f) {
  const abs = `${root}/${f.path}`;
  const views = [];
  if (f.index === '?') {
    views.push({
      key: 'change', label: '새 파일',
      load: async () => {
        const r = await api.readFile(id, abs, /\.svg$/i.test(abs) ? { text: true } : undefined); // an SVG's added lines
        return typeof r.text === 'string' ? { lines: r.text.replace(/\n$/, '').split('\n').map((l) => `+${l}`) } : r;
      },
    });
  } else {
    views.push({ key: 'change', label: '변경', load: () => api.gitDiff(id, f.path) });
  }
  if (f.work !== 'D' && f.index !== 'D') views.push(...fileViews(id, abs));
  openViewer({
    path: abs, views,
    actions: { reveal: () => api.revealFile(id, abs), editor: () => api.openFile(id, abs) },
  });
}

window.addEventListener('focus', () => { if (Date.now() - lastGitAt > 5000) loadGit(); });
window.addEventListener('focus', () => { if (Date.now() - lastTreeAt > 5000) loadTree(); });

// ---------- file tab: the project as a folder tree (read-only) ----------
// The root is the git repository of the terminal's folder, else that
// folder. Folders are listed when opened; open ones stay open (per root)
// and are listed again on a refresh. A file opens in the viewer.

const treeEls = { head: $('#tree-head'), body: $('#tree-body') };
let treeStale = true;
let treeTimer = null;
let treeDue = 0;
let treeFresh = false; // the scheduled read asks git again which entries it ignores
let lastTreeAt = 0;
let treeToken = null;
let tree = null; // { id, root, lists: Map(rel -> listing), marks (git changes) }
let treeSelected = null; // the file open in the viewer, as a full path
const treeOpen = new Map(); // root -> Set of open folders ("src/app")

function treeVisible() {
  return !app.classList.contains('inspector-closed') && inspectorTab === 'files';
}

// A read in `delay` ms; an earlier one already scheduled is kept. `fresh`
// (⟳, end of Claude's turn) also asks git again which entries it ignores;
// other reads reuse its last answer (inside WSL each ask starts wsl.exe).
function loadTree(delay = 150, fresh = false) {
  if (fresh) treeFresh = true;
  const due = Date.now() + delay;
  if (treeTimer && treeDue <= due) return;
  clearTimeout(treeTimer);
  treeDue = due;
  treeTimer = setTimeout(() => { treeTimer = null; readTree(); }, delay);
}

function clearTree() {
  treeToken = null;
  tree = null;
  search.list = null;
  if (search.query) search.results.replaceChildren(h('li', 'hint', '읽는 중…')); // not the previous terminal's results
  treeEls.head.replaceChildren();
  treeEls.body.replaceChildren(h('li', 'hint', '읽는 중…'));
}

// The full path of `rel` under `root`, in the root's own separators.
function treeAbs(root, rel) {
  const win = /^[a-zA-Z]:|^\\\\/.test(root);
  const base = root.replace(/[\\/]+$/, '');
  return `${base}${win ? '\\' : '/'}${win ? rel.replace(/\//g, '\\') : rel}`;
}

const parentOf = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');

// Lists the open folders not listed yet, parents first. A folder whose
// parent no longer lists it (deleted, now a file) is closed; one that could
// not be listed this time (a failed read, the terminal moved to another
// project meanwhile, its parent unreadable) stays open for the next read.
// `alive`: whether the result is still wanted.
async function fillTree(id, t, alive, fresh = false) {
  const open = treeOpen.get(t.root);
  const skip = new Set();
  for (;;) {
    const want = [...open].filter((rel) => !skip.has(rel) && !t.lists.has(rel) && t.lists.has(parentOf(rel)) && t.lists.get(parentOf(rel)).entries);
    if (!want.length) return true;
    const got = await Promise.all(want.map((rel) => api.listFiles(id, rel, fresh).catch(() => null)));
    if (!alive()) return false;
    want.forEach((rel, k) => {
      const parent = t.lists.get(parentOf(rel));
      const name = rel.slice(rel.lastIndexOf('/') + 1);
      const r = got[k];
      if (!parent.entries.some((e) => e.dir && e.name === name)) open.delete(rel);
      else if (!r || r.stale || r.root !== t.root) skip.add(rel);
      else t.lists.set(rel, r);
    });
  }
}

// One read at a time; a request during a read runs once more after it.
const readTree = ViewLogic.serial(async () => {
  const id = activeId;
  if (!id || !api.listFiles || !treeVisible()) { treeStale = true; return; }
  treeStale = false;
  const fresh = treeFresh;
  treeFresh = false;
  const token = {};
  treeToken = token;
  if (!treeEls.body.childElementCount) treeEls.body.replaceChildren(h('li', 'hint', '읽는 중…'));
  const top = await api.listFiles(id, '', fresh).catch(() => null) || { error: '읽을 수 없습니다' };
  lastTreeAt = Date.now();
  if (treeToken !== token || id !== activeId) return;
  if (top.stale) { loadTree(0, fresh); return; } // the folder changed meanwhile
  if (!top.root) {
    treeEls.head.replaceChildren();
    treeEls.body.replaceChildren(h('li', 'hint', top.error || '읽을 수 없습니다'));
    return;
  }
  if (!treeOpen.has(top.root)) treeOpen.set(top.root, new Set());
  const t = { id, root: top.root, lists: new Map([['', top]]), marks: ViewLogic.treeMarks(top.status || []) };
  if (!(await fillTree(id, t, () => treeToken === token, fresh)) || id !== activeId) return;
  tree = t;
  // The search box's file list is read again after a fresh read (files
  // Claude added), or when the project changed.
  if (fresh || (search.list && search.list.root !== t.root)) search.list = null;
  renderTree();
  if (search.query) runSearch();
});

function renderTree() {
  const t = tree;
  if (!t) return;
  const open = treeOpen.get(t.root);
  const head = h('span', null, t.root);
  treeEls.head.replaceChildren(head);
  treeEls.head.title = t.root;
  const rows = [];
  const walk = (rel, depth) => {
    const r = t.lists.get(rel);
    if (r.error) { rows.push(treeHint(r.error, depth)); return; }
    if (!r.entries.length && depth === 0) rows.push(treeHint('빈 폴더', depth));
    for (const e of r.entries) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      const isOpen = e.dir && open.has(child) && t.lists.has(child);
      rows.push(treeRow(t, e, child, depth, isOpen));
      if (isOpen) walk(child, depth + 1);
    }
    if (r.total > r.entries.length) rows.push(treeHint(`처음 ${r.entries.length}개만 표시 (전체 ${r.total}개)`, depth));
  };
  walk('', 0);
  treeEls.body.replaceChildren(...rows);
}

function treeHint(text, depth) {
  const li = h('li', 'hint', text);
  li.style.paddingLeft = `${4 + depth * 12 + 16}px`;
  return li;
}

function treeRow(t, e, rel, depth, isOpen) {
  const li = h('li', 'tree-row');
  li.setAttribute('role', 'treeitem');
  li.tabIndex = 0;
  li.style.paddingLeft = `${4 + depth * 12}px`;
  if (e.ignored) li.classList.add('ignored');
  if (e.link) li.classList.add('link');
  const abs = treeAbs(t.root, rel);
  li.dataset.abs = abs;
  let mark = e.dir ? t.marks.dir(rel) : t.marks.file(rel);
  if (mark === 'U' && e.ignored) mark = null; // in a new folder, but git ignores it
  if (mark) li.dataset.st = mark;
  li.title = `${abs}${mark ? `\n${e.dir ? '안에 ' : ''}${MARK_LABEL[mark]}` : ''}${e.ignored ? '\ngit에서 무시하는 항목' : ''}${e.link ? '\n링크' : ''}`;
  if (e.dir) {
    li.dataset.dir = '1';
    li.setAttribute('aria-expanded', String(isOpen));
  } else {
    li.setAttribute('aria-selected', String(abs === treeSelected));
  }
  li.append(h('span', 'tree-caret', e.dir ? (isOpen ? '▾' : '▸') : ''), h('span', 'tree-name', e.name),
    h('span', 'tree-st', mark ? (e.dir ? '•' : mark) : ''));
  const activate = () => (e.dir ? toggleTreeFolder(t, rel) : openTreeFile(t, abs));
  li.addEventListener('click', activate);
  li.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); activate(); }
  });
  return li;
}

async function toggleTreeFolder(t, rel) {
  const open = treeOpen.get(t.root);
  if (open.has(rel)) {
    open.delete(rel); // folders open inside it stay open for next time
    renderTree();
    return;
  }
  open.add(rel);
  // Listed now even while a refresh runs (that refresh lists it too, as it
  // is open now): the click shows at once.
  if (!t.lists.has(rel) && !(await fillTree(t.id, t, () => tree === t))) return;
  renderTree();
  const row = [...treeEls.body.querySelectorAll('.tree-row')].find((x) => x.dataset.abs === treeAbs(t.root, rel));
  if (row) row.focus({ preventScroll: true });
}

function openTreeFile(t, abs, line = null, find = null) {
  treeSelected = abs;
  for (const row of treeEls.body.querySelectorAll('.tree-row:not([data-dir])')) {
    row.setAttribute('aria-selected', String(row.dataset.abs === abs));
  }
  openConfigFile(t.id, abs, line, find);
}

const MARK_LABEL = { M: '수정됨', U: '새 파일 (추적 안 함)', A: '추가됨 (스테이징)', R: '이름 바뀜', C: '충돌' };

// ---------- file tab: search by file name, or in the files ----------
// 이름: the project's file list is read once (git ls-files: tracked and
// untracked files git does not ignore; else a walk of the folder) and
// filtered here as you type (view-logic.js searchFiles).
// 내용: the lines holding the typed text, found by the main process (git
// grep; content-search.js), grouped by file; a line opens the file there.

const search = {
  input: $('#tree-search'), results: $('#tree-results'), query: '', list: null, loading: null, running: null, active: 0, timer: null,
  enterAt: 0, entering: false, enterAfterCompose: false,
  mode: readPref('treeSearchMode', 'name') === 'text' ? 'text' : 'name',
  modeEl: $('#search-mode'),
};

function setSearchMode(mode) {
  search.mode = mode;
  writePref('treeSearchMode', mode);
  for (const b of search.modeEl.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
  const text = mode === 'text';
  search.input.placeholder = text ? '파일 내용 검색 (2자 이상)' : '파일 이름 검색';
  search.input.setAttribute('aria-label', text ? '파일 내용 검색' : '파일 이름 검색');
  search.input.title = text
    ? '파일 안에서 이 글자를 찾음 (대문자가 있으면 대소문자 구분) · ↑↓ 고르기 · Enter 열기 · Alt+C 이름 검색 · Esc 지우기'
    : '공백으로 나눈 낱말이 모두 들어간 파일 · ↑↓ 고르기 · Enter 열기 · Alt+C 내용 검색 · Esc 지우기';
  search.query = ''; // searched again in the new mode
  search.active = 0;
  applySearch();
}
search.modeEl.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-mode]');
  if (!b) return;
  setSearchMode(b.dataset.mode);
  search.input.focus();
});

// The file list for tree `t`: the one read already, or one read now (shared
// by the searches typed while it loads).
async function searchList(t) {
  if (search.list && search.list.root === t.root) return search.list;
  if (!search.loading || search.loading.t !== t) {
    const p = api.allFiles(t.id).catch(() => null).then((r) => {
      if (search.loading === p) search.loading = null;
      if (r && r.files && tree === t && r.root === t.root) search.list = r;
      return search.list && search.list.root === t.root ? search.list : null;
    });
    p.t = t;
    search.loading = p;
  }
  return search.loading;
}

// The search for the current query; Enter waits for the one running.
function runSearch() {
  const p = searchNow();
  search.running = p;
  p.finally(() => { if (search.running === p) search.running = null; }).catch(() => {}); // the caller sees the error
  return p;
}

async function searchNow() {
  const t = tree;
  const q = search.query;
  const on = Boolean(q);
  search.results.hidden = !on;
  treeEls.body.hidden = on;
  treeEls.head.hidden = on;
  if (!on || !t) return;
  if (search.mode === 'text') { await textSearchNow(t, q); return; }
  if (!search.list) search.results.replaceChildren(h('li', 'hint', '파일 목록을 읽는 중…'));
  const list = await searchList(t);
  if (q !== search.query || tree !== t) return; // typed on, or another project
  if (!list) { search.results.replaceChildren(h('li', 'hint', '파일 목록을 읽을 수 없습니다')); return; }
  const found = ViewLogic.searchFiles(list.files, q, 200);
  search.active = Math.min(search.active, Math.max(0, found.length - 1));
  const rows = found.map((f, k) => searchRow(t, f, k, list));
  if (!found.length) rows.push(h('li', 'hint', '일치하는 파일 없음'));
  else if (found.length === 200) rows.push(h('li', 'hint', '처음 200개만 표시 · 낱말을 더 넣어 좁혀 보세요'));
  if (list.truncated) rows.push(h('li', 'hint', `처음 ${list.files.length.toLocaleString()}개 파일에서만 찾았습니다`));
  if (list.note) rows.push(h('li', 'hint', list.note));
  search.results.replaceChildren(...rows);
}

function searchRow(t, f, k, list) {
  const li = h('li', 'tree-row tree-result');
  li.setAttribute('role', 'option');
  li.setAttribute('aria-selected', String(k === search.active));
  const abs = treeAbs(t.root, f.path);
  li.dataset.abs = abs;
  // A list walked without git may hold ignored files: no "new" from a folder.
  const mark = list.note ? t.marks.own(f.path) : t.marks.file(f.path);
  if (mark) li.dataset.st = mark;
  li.title = `${abs}${mark ? `\n${MARK_LABEL[mark]}` : ''}`;
  const name = h('span', 'tree-name');
  let at = 0;
  for (const [a, b] of f.marks) {
    if (a > at) name.append(document.createTextNode(f.name.slice(at, a)));
    name.append(h('mark', null, f.name.slice(a, b)));
    at = b;
  }
  if (at < f.name.length) name.append(document.createTextNode(f.name.slice(at)));
  if (f.dir) name.append(h('span', 'tree-dir', f.dir.replace(/\/$/, '')));
  li.append(h('span', 'tree-caret', ''), name, h('span', 'tree-st', mark || ''));
  li.addEventListener('click', () => openSearchResult(t, f.path, k));
  return li;
}

// The content search: the lines found, under their file.
async function textSearchNow(t, q) {
  if (q.length < 2) { search.results.replaceChildren(h('li', 'hint', '2자 이상 입력하세요')); return; }
  if (!search.results.querySelector('.tree-result')) search.results.replaceChildren(h('li', 'hint', '찾는 중…'));
  const r = await api.searchText(t.id, q).catch(() => null);
  if (q !== search.query || tree !== t || search.mode !== 'text') return; // typed on, or another project or mode
  if (r && r.stale) return; // a newer search answers
  if (!r || r.error) { search.results.replaceChildren(h('li', 'hint', (r && r.error) || '찾지 못했습니다')); return; }
  search.shownQuery = q;
  const rows = [];
  let k = 0;
  for (const f of r.files) {
    rows.push(textFileRow(t, f, k++));
    for (const hit of f.hits) rows.push(textHitRow(t, f, hit, k++, r));
    if (f.more) rows.push(h('li', 'hint text-more', `… 이 파일에 ${f.more}줄 더`));
  }
  search.active = Math.min(search.active, Math.max(0, k - 1));
  rows.forEach((row) => { if (row.classList.contains('tree-result')) row.setAttribute('aria-selected', String(Number(row.dataset.k) === search.active)); });
  const summary = r.files.length
    ? `${(r.total ?? r.count).toLocaleString()}줄 · 파일 ${r.files.length.toLocaleString()}개${r.truncated ? ' · 처음 일부만 표시, 글자를 더 넣어 좁혀 보세요' : ''}${r.ignoreCase ? '' : ' · 대소문자 구분'}`
    : '일치하는 내용 없음';
  rows.unshift(h('li', 'hint', summary));
  if (r.note) rows.push(h('li', 'hint', r.note));
  search.results.replaceChildren(...rows);
}

function textFileRow(t, f, k) {
  const li = h('li', 'tree-row tree-result text-file');
  li.setAttribute('role', 'option');
  li.dataset.k = k;
  const abs = treeAbs(t.root, f.path);
  li.dataset.abs = abs;
  const mark = t.marks.file(f.path);
  if (mark) li.dataset.st = mark;
  li.title = abs;
  const cut = f.path.lastIndexOf('/') + 1;
  const name = h('span', 'tree-name', f.path.slice(cut));
  if (cut) name.append(h('span', 'tree-dir', f.path.slice(0, cut - 1)));
  li.append(h('span', 'tree-caret', '▾'), name, h('span', 'text-count', String(f.hits.length + f.more)));
  li.addEventListener('click', () => openSearchResult(t, f.path, k));
  return li;
}

function textHitRow(t, f, hit, k, r) {
  const li = h('li', 'tree-row tree-result text-hit');
  li.setAttribute('role', 'option');
  li.dataset.k = k;
  li.title = `${f.path}:${hit.line}`;
  const text = h('span', 'text-line');
  const shown = ViewLogic.hitView(hit.text, r.query, r.ignoreCase);
  let at = 0;
  for (const [a, b] of shown.ranges) {
    if (a > at) text.append(document.createTextNode(shown.text.slice(at, a)));
    text.append(h('mark', null, shown.text.slice(a, b)));
    at = b;
  }
  if (at < shown.text.length) text.append(document.createTextNode(shown.text.slice(at)));
  li.append(h('span', 'text-ln', String(hit.line)), text);
  li.addEventListener('click', () => openSearchResult(t, f.path, k, hit.line));
  return li;
}

// Opens a result (at `line` for a found line), and opens its folders in
// the tree for when the search is cleared.
function openSearchResult(t, rel, k, line = null) {
  if (tree !== t) return; // results of a terminal no longer shown
  search.active = k;
  [...search.results.querySelectorAll('.tree-result')].forEach((row, i) => row.setAttribute('aria-selected', String(i === k)));
  const open = treeOpen.get(t.root);
  for (let cut = rel.indexOf('/'); cut !== -1; cut = rel.indexOf('/', cut + 1)) open.add(rel.slice(0, cut));
  // From the content search: the word those results were found with goes
  // into the viewer's find bar (not one typed since).
  openTreeFile(t, treeAbs(t.root, rel), line, search.mode === 'text' ? search.shownQuery : null);
}

// Runs the search for what is typed now (no-op when it already has).
function applySearch() {
  clearTimeout(search.timer);
  search.timer = null;
  const q = search.input.value.trim();
  if (q === search.query) return null;
  search.query = q;
  search.active = 0;
  if (!q && tree) loadTree(0); // back to the tree, with the folders the results opened
  return runSearch();
}

search.input.addEventListener('input', () => {
  clearTimeout(search.timer);
  search.timer = setTimeout(applySearch, search.mode === 'text' ? 300 : 80); // a content search reads files
});
// Enter: search what is typed (or wait for the search still reading the
// file list), then open the chosen result. Once per press: an IME may send
// the Enter that ends a composition and then the Enter itself.
// Also once while one still waits for a slow file list.
async function searchEnter() {
  if (search.entering || Date.now() - search.enterAt < 150) return;
  search.entering = true;
  try {
    const pending = applySearch() || search.running;
    if (pending) await pending.catch(() => {});
    const row = search.results.querySelectorAll('.tree-result')[search.active];
    if (row) row.click();
  } finally {
    search.entering = false;
    search.enterAt = Date.now();
  }
}

// An Enter that ends a Hangul composition: the syllable is in the box only
// after compositionend, so the search runs then.
search.input.addEventListener('compositionend', () => {
  if (!search.enterAfterCompose) return;
  search.enterAfterCompose = false;
  setTimeout(searchEnter, 0);
});

search.input.addEventListener('keydown', async (e) => {
  if (e.isComposing || e.keyCode === 229) {
    if (e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter') search.enterAfterCompose = true;
    return; // other keys belong to the composition
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    await searchEnter();
    return;
  }
  if (e.altKey && e.code === 'KeyC') {
    e.preventDefault();
    setSearchMode(search.mode === 'text' ? 'name' : 'text');
    return;
  }
  const rows = [...search.results.querySelectorAll('.tree-result')];
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!rows.length) return;
    search.active = (search.active + (e.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length;
    rows.forEach((r, k) => r.setAttribute('aria-selected', String(k === search.active)));
    rows[search.active].scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Escape' && search.input.value) {
    e.preventDefault();
    e.stopPropagation(); // clears the box; the next Esc closes the viewer
    search.input.value = '';
    search.input.dispatchEvent(new Event('input'));
  }
});
setSearchMode(search.mode); // the remembered mode's box

// ---------- HTML preview (private/index.html beside the terminal) ----------
// Claude draws diagrams and charts into the project's private/index.html;
// it shows here as it is written. Beside the terminal (drag the border,
// double-click: half), or as a side-panel tab when the window is narrow,
// or in a window of its own. It opens by itself for a new drawing unless
// the user closed it (then the button gets a dot), and it never takes the
// keyboard from the terminal.

const previewEls = {
  center: $('#center'),
  slot: $('#preview-slot'),
  resizer: $('#preview-resizer'),
  tabSlot: $('#preview-tab-slot'),
  toggle: $('#preview-toggle'),
  tab: document.querySelector('.inspector-head .tab[data-tab="preview"]'),
};
const previewState = {
  open: readPref('previewOpen', 'false') === 'true',
  userClosed: readPref('previewUserClosed', 'false') === 'true',
  ratio: Number(readPref('previewRatio', '0.5')),
  detached: false,
  placement: 'split',
  badge: false,
  baseline: new Set(), // terminals whose preview folder the main process has looked at
};
const previewPane = api.previewCheck && window.createPreviewPane ? window.createPreviewPane({
  api,
  onCollapse: () => togglePreview(),
  onDetach: () => api.previewDetach(),
  refocus: () => agents.get(activeId)?.term.focus(),
}) : null;

// Whether the drawing is on screen in this window.
function previewVisible() {
  if (!previewPane || previewState.detached) return false;
  if (previewState.placement === 'split') return previewState.open;
  return inspectorOpen() && inspectorTab === 'preview';
}

function renderPreviewToggle() {
  const t = previewEls.toggle;
  if (!t) return;
  t.hidden = !previewPane;
  t.setAttribute('aria-pressed', String(previewVisible() || previewState.detached));
  t.classList.toggle('has-new', previewState.badge && !previewVisible());
  t.title = previewState.detached ? '미리보기를 메인 창으로 되돌리기 (Ctrl+Shift+P)'
    : previewState.badge ? '새 그림이 있습니다 · 미리보기 (Ctrl+Shift+P)' : '미리보기 (Ctrl+Shift+P)';
}

// Beside the terminal or in the side panel, by the room there is.
function layoutPreview() {
  if (!previewPane) return;
  const centerW = previewEls.center.getBoundingClientRect().width;
  const placement = ViewLogic.previewPlacement(centerW);
  if (placement !== previewState.placement || !previewPane.el.parentElement) {
    previewState.placement = placement;
    (placement === 'split' ? previewEls.slot : previewEls.tabSlot).append(previewPane.el);
    if (placement === 'split' && inspectorTab === 'preview') setInspectorTab('files');
  }
  const inline = placement === 'split' && previewState.open && !previewState.detached;
  previewEls.slot.hidden = !inline;
  previewEls.resizer.hidden = !inline;
  if (inline) previewEls.slot.style.width = `${ViewLogic.previewWidth(previewState.ratio, centerW)}px`;
  previewEls.tab.hidden = placement !== 'tab' || previewState.detached;
  renderPreviewToggle();
}

// The pane shows the active terminal's drawing while it is on screen, and
// nothing (no page running) while it is not. The first look at a terminal's
// folder is made even when hidden, so a later drawing counts as new.
function syncPreview() {
  if (!previewPane) return;
  layoutPreview();
  const visible = previewVisible();
  previewPane.setTarget(visible ? activeId : null);
  if (visible) previewState.badge = false;
  else if (activeId && !previewState.baseline.has(activeId)) {
    previewState.baseline.add(activeId);
    api.previewCheck(activeId).catch(() => {});
  }
  renderPreviewToggle();
}

// `byUser`: opened or closed by the user (then it stays closed for new drawings).
function setPreviewOpen(on, byUser) {
  previewState.open = on;
  writePref('previewOpen', on);
  if (byUser) {
    previewState.userClosed = !on;
    writePref('previewUserClosed', !on);
  }
  if (on && previewState.badge) previewPane.flash(); // the new drawing the dot was for
  if (on) previewState.badge = false;
  syncPreview();
}

function togglePreview() {
  if (!previewPane) return;
  if (previewState.detached) { api.previewAttach(); return; }
  if (previewState.placement === 'tab') {
    const showing = inspectorOpen() && inspectorTab === 'preview';
    previewState.userClosed = showing;
    writePref('previewUserClosed', showing);
    if (showing) setInspectorTab('files');
    else {
      if (previewState.badge) previewPane.flash();
      previewState.badge = false;
      setInspectorOpen(true);
      setInspectorTab('preview');
    }
    syncPreview();
  } else {
    setPreviewOpen(!previewState.open, true);
  }
  agents.get(activeId)?.term.focus();
}

if (previewPane) {
  previewEls.toggle.addEventListener('click', togglePreview);
  dragResize(previewEls.resizer, 'resizing', () => {
    const r = previewEls.center.getBoundingClientRect();
    const at = (ev) => Math.min(0.95, Math.max(0.05, (r.right - ev.clientX) / r.width));
    return {
      move: (ev) => { previewState.ratio = at(ev); layoutPreview(); },
      end: (ev) => { previewState.ratio = at(ev); writePref('previewRatio', previewState.ratio); layoutPreview(); },
    };
  });
  previewEls.resizer.addEventListener('dblclick', () => {
    previewState.ratio = 0.5;
    writePref('previewRatio', 0.5);
    layoutPreview();
  });
  // A size change can move the preview into or out of the side panel: what
  // runs follows what shows.
  new ResizeObserver(() => syncPreview()).observe(previewEls.center);

  // A new drawing (Claude's Write/Edit, or a change seen while looking).
  api.onPreviewChanged((p) => {
    if (!p || (p.id !== activeId && !(p.shown && p.shown === previewPane.shown()))) return;
    const act = ViewLogic.previewOnChange({ open: previewVisible(), userClosed: previewState.userClosed, detached: previewState.detached });
    if (act === 'reload') previewPane.changed(p);
    else if (act === 'open') {
      previewPane.flash();
      if (previewState.placement === 'tab') { setInspectorOpen(true); setInspectorTab('preview'); } else setPreviewOpen(true, false);
    } else if (act === 'badge') {
      previewState.badge = true;
      renderPreviewToggle();
    }
  });
  api.onPreviewBlocked(() => previewPane.restore());
  api.onPreviewDetached((on) => {
    previewState.detached = Boolean(on);
    if (!on) { previewState.open = true; writePref('previewOpen', true); } // back beside the terminal
    syncPreview();
    if (on) api.previewSetActive(activeId);
  });
  // While it shows: a look every second (a change made outside Claude, or
  // missed), only with the window visible.
  setInterval(() => {
    if (previewVisible() && document.visibilityState === 'visible') previewPane.poll();
  }, 1000);
  api.previewIsDetached().then((on) => { previewState.detached = Boolean(on); syncPreview(); }).catch(() => {});
}

// ---------- inspector: 자동화 결과 ----------
// What automation rules produced, newest first (src/automation.js keeps
// them in the app's data folder): a timer rule's skill recommendations or
// answer per project, and the texts of `result` rules. A recommendation
// becomes a request in that project's Claude input (not sent).
const rs = {
  list: $('#rs-list'), empty: $('#rs-empty'), count: $('#rs-count'), msg: $('#rs-msg'),
  clear: $('#rs-clear'), tab: document.querySelector('.inspector-head .tab[data-tab="results"]'),
  items: [], seen: readPref('resultsSeen', '') || '', loaded: false,
};

const rsBase = (p) => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p || '';

function rsMessage(text) {
  rs.msg.hidden = !text;
  rs.msg.textContent = text || '';
}

function resultsVisible() {
  return !app.classList.contains('inspector-closed') && inspectorTab === 'results';
}

async function loadResults() {
  try { rs.items = await api.resultsList(); } catch { rs.items = []; }
  rs.loaded = true;
  renderResults();
}

api.onResults((items) => {
  rs.items = Array.isArray(items) ? items : [];
  if (resultsVisible()) renderResults();
  else markResults();
});

// A dot on the tab while there is a finished result not seen yet.
function markResults() {
  const newest = rs.items[0];
  rs.tab.classList.toggle('has-new', Boolean(newest && newest.status !== 'running' && newest.id !== rs.seen && !resultsVisible()));
}

// The Claude of `project` (the active terminal first), or any Claude.
function claudeTerminalFor(project) {
  const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const inside = (cwd) => project && (norm(cwd) === norm(project) || norm(cwd).startsWith(`${norm(project)}/`));
  const all = [...agents.values()].filter((a) => a.info.claude && a.info.claude.status && a.info.status !== 'exited');
  const mine = project ? all.filter((a) => inside(a.info.claude.cwd || a.info.cwd)) : all;
  return mine.find((a) => a.info.id === activeId) || mine[0] || null;
}

// Puts `text` in that project's Claude input (the user reads it and presses
// Enter), or on the clipboard when no Claude runs there.
async function sendToClaude(project, text) {
  const a = claudeTerminalFor(project);
  if (!a) {
    await api.clipboardWrite(text);
    rsMessage('이 프로젝트의 Claude 터미널이 없어 클립보드에 복사했습니다.');
    return;
  }
  select(a.info.id);
  api.write(a.info.id, ViewLogic.promptInput(text, a.term.modes.bracketedPasteMode));
  a.term.focus();
  rsMessage(a.info.claude.status === 'working' ? 'Claude 입력칸에 넣었습니다. 작업이 끝난 뒤 Enter로 보내세요.' : 'Claude 입력칸에 넣었습니다. Enter로 보내세요.');
}

// The request to make one recommended skill: one line, no control characters.
function skillRequest(s) {
  const clean = (x) => String(x || '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const ev = s.evidence.length ? ` 근거가 된 요청: ${s.evidence.map((e) => `「${clean(e)}」`).join(', ')}.` : '';
  const inputs = (s.inputs || []).length ? ` 실행할 때 받을 값: ${s.inputs.map(clean).join(', ')}.` : '';
  // The balance asked of a skill: fit to the project, not to one target.
  const fit = ' 이 프로젝트의 개발 방식(도구·명령·구조)에 맞추되 특정 브랜치·함수·파일 하나에 묶이지 않게,'
    + ' 7할은 같은 종류의 일에 두루 쓰는 절차, 3할은 근거에서 되풀이된 문제를 푸는 구체적 지침으로 해.'
    + ' 바뀌는 값은 실행할 때 받거나 지금 상태에서 알아내게 해.';
  if (s.type === 'improve') {
    return clean(`기존 스킬 ${s.target}을(를) 개선해줘. 바꿀 점: ${s.title}. 이유: ${s.why}.${inputs}${ev}`
      + ` 먼저 그 스킬의 SKILL.md 를 읽어.${fit} 고치기 전에 무엇을 어떻게 바꿀지 먼저 보여 주고 내 확인을 받아.`);
  }
  const where = s.scope === 'user' ? '모든 프로젝트에서 쓰도록 ~/.claude/skills' : '이 프로젝트의 .claude/skills';
  return clean(`스킬을 하나 만들어줘. 이름: ${s.name}. 할 일: ${s.title}. 이유: ${s.why}.${inputs}${ev}${fit}`
    + ` ${where} 에 만들고, 만들기 전에 무엇을 어디에 만들지 먼저 보여 주고 내 확인을 받아.`);
}

function renderResults() {
  const items = rs.items;
  if (items[0] && items[0].status !== 'running' && rs.seen !== items[0].id) { rs.seen = items[0].id; writePref('resultsSeen', rs.seen); }
  markResults();
  rs.count.textContent = items.length ? `${items.length}개` : '';
  rs.clear.hidden = !items.length;
  rs.empty.hidden = items.length > 0 || !rs.loaded;
  rs.list.replaceChildren(...items.map(resultItem));
}

function resultItem(x) {
  const li = h('li', `rs-item${x.status === 'failed' ? ' failed' : ''}`);
  const head = h('div', 'rs-head');
  const where = x.kind === 'hook' ? x.terminal || rsBase(x.cwd) : rsBase(x.project);
  head.append(Icons.tile(x.kind === 'hook' ? 'result' : 'agent'), h('span', 'rs-name ellipsis', x.ruleName || '규칙'), h('span', 'rs-where ellipsis', where || ''), h('span', 'rs-time', dayClock(x.at)));
  head.title = [x.ruleName, x.project || x.cwd, new Date(x.at).toLocaleString()].filter(Boolean).join('\n');
  const del = h('button', 'mini-btn rs-del');
  del.innerHTML = Icons.svg('close', 12);
  del.setAttribute('aria-label', '이 결과 지우기');
  del.type = 'button';
  del.title = '이 결과 지우기';
  del.addEventListener('click', () => api.resultsRemove(x.id));
  head.append(del);
  li.append(head);
  if (x.status === 'running') {
    li.append(h('p', 'hint rs-run', `실행 중… 요청 ${x.requests || 0}개를 읽고 있습니다.`));
    return li;
  }
  if (x.status === 'failed') {
    li.append(h('p', 'rs-err', `실패: ${x.error || '알 수 없음'}`));
    return li;
  }
  if (x.kind === 'skills' && Array.isArray(x.skills)) {
    if (!x.skills.length) li.append(h('p', 'hint', `추천할 스킬이 없습니다. (요청 ${x.requests || 0}개 확인)`));
    for (const s of x.skills) {
      const card = h('div', 'rs-skill');
      const top = h('div', 'rs-skill-head');
      if (s.type === 'improve') top.append(h('span', 'rs-improve', '개선'));
      top.append(h('span', 'rs-skill-name', s.type === 'improve' ? s.target : s.name), h('span', 'rs-skill-title', s.title));
      if (s.count) top.append(h('span', 'rs-skill-count', `${s.count}회`));
      card.append(top);
      if (s.why) card.append(h('p', 'rs-why', s.why));
      // What it takes when run, and whether it fits every project.
      const meta = [(s.inputs || []).length ? `입력: ${s.inputs.join(' · ')}` : '', s.scope === 'user' ? '모든 프로젝트용' : ''].filter(Boolean);
      if (meta.length) card.append(h('p', 'rs-skill-meta', meta.join('  ·  ')));
      if (s.evidence.length) {
        const ul = h('ul', 'rs-ev');
        for (const e of s.evidence) ul.append(h('li', null, e));
        card.append(ul);
      }
      const make = Icons.label(h('button', 'btn rs-make ic-btn'), 'fill', s.type === 'improve' ? '스킬 개선 요청 넣기' : '스킬 만들기 요청 넣기');
      make.type = 'button';
      make.title = '이 프로젝트의 Claude 입력칸에 요청을 넣습니다 (보내지는 않음)';
      make.addEventListener('click', () => sendToClaude(x.project, skillRequest(s)));
      card.append(make);
      li.append(card);
    }
  } else if (x.text) {
    li.append(h('div', 'rs-text', x.text.length > 600 ? `${x.text.slice(0, 600)}…` : x.text));
    if (x.text.length > 600) {
      const more = h('button', 'btn rs-more', '전체 보기');
      more.type = 'button';
      more.addEventListener('click', () => openViewer({
        path: `${x.ruleName || '결과'} · ${dayClock(x.at)}`,
        label: x.ruleName || '결과',
        views: [{ key: 'read', label: '읽기', load: async () => ({ text: x.text, markdown: x.text, size: x.text.length }) }],
        actions: { copy: { label: '복사', text: x.text } },
      }));
      li.append(more);
    }
  }
  const meta = [x.requests ? `요청 ${x.requests}개` : '', x.minutes ? RuleLogic.periodText(x.minutes) : x.hours ? `${x.hours}시간` : '', x.cost ? `$${x.cost.toFixed(2)}` : ''].filter(Boolean).join(' · ');
  if (meta) li.append(h('div', 'rs-meta', meta));
  return li;
}

Icons.label(rs.clear, 'trash', '모두 지우기');
Icons.label(rulesEls.add, 'plus', '규칙');
Icons.label(rulesEls.templates, 'chevron', '템플릿', true);
rs.clear.addEventListener('click', () => {
  if (window.confirm('자동화 결과를 모두 지울까요?')) api.resultsClear();
});
api.resultsList().then((items) => { rs.items = items || []; markResults(); }).catch(() => {});

// The inspector as it was left (its tab and whether it is open).
setInspectorTab(inspectorTab);
setInspectorOpen(readPref('inspectorOpen', 'true') === 'true');

// ---------- terminals | config height ----------
// Drag the border between the terminal list and the config list. Dragging to
// within SNAP px of either end hides that side completely (the other one
// takes the whole height); the border stays as a grip to drag it back, and a
// double-click restores the default split. The state is remembered.
const split = $('#sidebar-split');
const splitResizer = $('#split-resizer');
const SNAP = 40;

function applySplit(state) {
  // state: null (default) | 'top' (terminals hidden) | 'bottom' (config hidden) | px
  split.classList.toggle('top-collapsed', state === 'top');
  split.classList.toggle('bottom-collapsed', state === 'bottom');
  if (typeof state === 'number') document.documentElement.style.setProperty('--terminals-h', `${state}px`);
  else if (state === null) document.documentElement.style.removeProperty('--terminals-h');
  splitResizer.title = state === 'top' || state === 'bottom'
    ? '끌거나 더블클릭해서 다시 펼치기'
    : '끌어서 높이 조절 (끝까지 끌면 한쪽 숨기기) · 더블클릭: 기본 높이';
}

function splitStateAt(y) {
  const total = split.getBoundingClientRect().height;
  if (y < SNAP) return 'top';
  if (y > total - SNAP) return 'bottom';
  return Math.round(y);
}

function saveSplit(state) {
  writePref('terminalsHeight', state === null ? '' : String(state));
}

dragResize(splitResizer, 'resizing-v', () => {
  const top = split.getBoundingClientRect().top;
  return {
    move: (ev) => applySplit(splitStateAt(ev.clientY - top)),
    end: (ev) => {
      const state = splitStateAt(ev.clientY - top);
      applySplit(state);
      saveSplit(state);
    },
  };
});
splitResizer.addEventListener('dblclick', () => { applySplit(null); saveSplit(null); });
{
  const saved = readPref('terminalsHeight', '');
  if (saved === 'top' || saved === 'bottom') applySplit(saved);
  else if (Number(saved) > 0) applySplit(Number(saved));
}

// ---------- bottom docks: plan usage, font size, notifications ----------
// Each dock has a title row and a body. Drag the border above a dock for its
// height (dragging it down to the title closes it); click the title to close
// it or to open it again at its last height; double-click the border for the
// default height. Open state and height are remembered per dock.
const DOCK_DEFAULT_H = { plan: 74, font: 66, notify: 66 };
const DOCK_DEFAULT_OPEN = { plan: false, font: false, notify: false }; // all start closed; the title row shows the value
const DOCK_SNAP = 14; // body px below which a drag closes the dock
const SPLIT_MIN_H = 140; // terminal list + shortcuts keep at least this

function dockEl(name) { return document.getElementById(`dock-${name}`); }
const dockHeadH = (el) => el.querySelector('.dock-head').offsetHeight;

function setDock(name, open, h, save = true) {
  const el = dockEl(name);
  el.classList.toggle('open', open);
  el.querySelector('.dock-head').setAttribute('aria-expanded', String(open));
  if (h > 0) el.style.setProperty('--dock-h', `${Math.round(h)}px`);
  if (save) {
    writePref(`dock.${name}.open`, open);
    if (h > 0) writePref(`dock.${name}.h`, Math.round(h));
  }
  requestAnimationFrame(fitActive);
}

const savedDockH = (name) => Number(readPref(`dock.${name}.h`, '')) || DOCK_DEFAULT_H[name];

for (const el of document.querySelectorAll('.dock')) {
  const name = el.dataset.dock;
  el.querySelector('.dock-head').addEventListener('click', () => {
    const open = !el.classList.contains('open');
    setDock(name, open, open ? savedDockH(name) : 0);
  });
}
for (const handle of document.querySelectorAll('.dock-resizer')) {
  const name = handle.dataset.dock;
  dragResize(handle, 'resizing-v', () => {
    const el = dockEl(name);
    handle.classList.add('dragging');
    const bottom = el.getBoundingClientRect().bottom;
    const head = dockHeadH(el);
    const max = el.offsetHeight + split.offsetHeight - SPLIT_MIN_H;
    const at = (ev) => {
      const h = Math.min(max, bottom - ev.clientY);
      return h < head + DOCK_SNAP ? null : h;
    };
    return {
      move: (ev) => { const h = at(ev); setDock(name, h !== null, h || 0, false); },
      end: (ev) => {
        handle.classList.remove('dragging');
        const h = at(ev);
        setDock(name, h !== null, h || 0); // closing keeps the last height for reopening
      },
    };
  });
  handle.title = '끌어서 높이 조절 (끝까지 내리면 닫기) · 더블클릭: 기본 높이';
  handle.addEventListener('dblclick', () => setDock(name, true, DOCK_DEFAULT_H[name]));
}
for (const name of Object.keys(DOCK_DEFAULT_H)) {
  setDock(name, readPref(`dock.${name}.open`, String(DOCK_DEFAULT_OPEN[name])) === 'true', savedDockH(name), false);
}

// ---------- notifications ----------
// A terminal the user is not looking at finished, waits for approval or hit
// an error: the main process shows a system notification (click: back to
// that terminal) and flashes the taskbar button while the window is behind.
const notifyEls = { toggle: $('#notify-on'), summary: $('#notify-summary') };
let notifyOn = readPref('notify.on', 'true') === 'true';
function renderNotify() {
  notifyEls.toggle.checked = notifyOn;
  notifyEls.summary.textContent = notifyOn ? '켬' : '끔';
}
notifyEls.toggle.addEventListener('change', () => {
  notifyOn = notifyEls.toggle.checked;
  writePref('notify.on', notifyOn);
  renderNotify();
});
renderNotify();

function notifyClaude(id, a, next) {
  const n = ViewLogic.claudeNotice(a.info.claude, next);
  if (!n) return;
  const shown = id === activeId && pipe.view !== 'pipeline';
  if (!ViewLogic.noticeWanted({ on: notifyOn, focused: document.hasFocus(), shown })) return;
  api.notify?.({ id, title: displayName(a.info).slice(0, 100), body: n.text.slice(0, 200) });
}
api.onNotifyClick?.((id) => { if (agents.has(id)) select(id); });

// ---------- plan usage ----------
// The claude.ai "current session" limit (5-hour window), reported through the
// status line of claude in app terminals (plan-usage.js). Account-wide.
const planEls = {
  summary: $('#plan-summary'), bar: $('#plan-bar'), fill: $('#plan-fill'), mini: $('#plan-mini'),
  reset: $('#plan-reset'), badge: $('#plan-badge'), dock: dockEl('plan'),
};
let planValue = null;

function untilText(ms) {
  const min = Math.max(1, Math.round(ms / 60000));
  const hr = Math.floor(min / 60);
  return hr ? `${hr}시간${min % 60 ? ` ${min % 60}분` : ''}` : `${min}분`;
}

function clockText(t) {
  const d = new Date(t);
  const hm = d.toTimeString().slice(0, 5);
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

function renderPlan() {
  const now = Date.now();
  const p = planValue;
  const reset = Boolean(p && p.resetsAt && now >= p.resetsAt); // window over: starts again at 0
  const pct = p ? (reset ? 0 : p.pct) : null;
  const level = pct === null ? '' : contextLevel(pct);
  planEls.summary.textContent = pct === null ? '—' : `${pct}%`;
  planEls.summary.dataset.level = level;
  planEls.bar.dataset.level = level;
  planEls.fill.style.width = `${pct || 0}%`;
  planEls.mini.dataset.level = level;
  planEls.mini.firstElementChild.style.width = `${pct || 0}%`;
  planEls.reset.textContent = !p ? 'Claude 응답으로 시작됩니다.'
    : reset ? '초기화됨 · 다음 응답부터 다시 집계됩니다.'
    : p.resetsAt ? `${clockText(p.resetsAt)} 초기화 (${untilText(p.resetsAt - now)} 뒤)` : '';
  const tip = p ? `claude.ai 현재 세션(5시간) 한도 ${pct}% 사용 · ${clockText(p.at)}에 받은 값 (바뀔 때만 보고됨)` : '현재 세션 사용량: 아직 값 없음';
  planEls.dock.title = tip;
  if (pct === null) planEls.badge.setAttribute('data-empty', '');
  else planEls.badge.removeAttribute('data-empty');
  planEls.badge.textContent = pct === null ? '' : `세션 ${pct}%`;
  planEls.badge.dataset.level = level;
  planEls.badge.title = tip;
}

setInterval(renderPlan, 30000);
renderPlan();
if (api.planUsage) api.planUsage().then((v) => { if (v) { planValue = v; renderPlan(); } }).catch(() => {});
if (api.onPlanUsage) api.onPlanUsage((v) => { planValue = v; renderPlan(); });

// ---------- terminal -> UI ----------

api.onData(({ id, data }) => {
  const a = agents.get(id);
  if (!a) return;
  a.lastDataAt = Date.now();
  a.term.write(data);
});
api.onStatus(({ id, status, error }) => update(id, { status, error }));
api.onAgent(({ id, claude }) => update(id, { claude }));
api.onMeta(({ id, ...patch }) => update(id, patch)); // cwd/branch, or name
api.onShell?.(({ id }) => shellSeen.set(id, Date.now()));
api.onRemoved?.(({ id }) => shellSeen.delete(id));
api.onExit(({ id, exitCode }) => {
  const a = agents.get(id);
  if (!a) return;
  a.term.write(`\r\n\x1b[90m[프로세스 종료: 코드 ${exitCode}]\x1b[0m\r\n`);
  update(id, { status: 'exited' });
});
api.onRemoved(({ id }) => removeAgent(id));
if (api.onActivity) api.onActivity(({ id, entry }) => onActivity(id, entry));

window.addEventListener('resize', () => requestAnimationFrame(fitActive));
new ResizeObserver(() => fitActive()).observe(els.terminals);

// Restore agents still running in the main process (e.g. after a reload).
(async () => {
  // xterm measures the font when a terminal opens: load the bundled font
  // (Latin and Hangul subsets) first. Local files, so this is quick.
  try {
    await Promise.race([
      document.fonts.load(`${fontSize}px "Nanum Gothic Coding"`, 'W가'),
      new Promise((r) => setTimeout(r, 1500)),
    ]);
  } catch { /* fall back to whatever is installed */ }
  applyFontSize(fontSize);
  for (const info of await api.list()) addAgent(info);
  // Open straight into a shell; nothing to set up first.
  if (agents.size === 0) await newTerminal();
  else select(agents.keys().next().value);
})();
