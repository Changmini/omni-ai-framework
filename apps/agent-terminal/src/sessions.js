'use strict';

const os = require('node:os');
const path = require('node:path');
const { StatusTracker } = require('./status');
const { emptyState, reduce, withTeam } = require('./agent-state');
const { wslToWindows, windowsToWsl } = require('./wsl');
const { activityEntry, oneLine, ACTIVITY_MAX } = require('./activity');
const gitView = require('./git-view');
const fileTree = require('./file-tree');
const contentSearch = require('./content-search');
const { statusMark } = require('./renderer/view-logic');

const SEARCH_MAX = 20000; // files the file tab's search box knows of
const STATUS_MAX = 5000; // changed paths the file tab colors
const UNTRACKED_ROOM = 2000; // of SEARCH_MAX, kept for untracked files (new ones Claude made)

const TEAM_POLL_EVERY = 4; // status polls between team/task file checks
const TEAM_IDLE_REREAD_MS = 10000; // re-read team/task files at least this often while claude runs
// Tool calls that write team or task files: read again at the next check.
// Agent (Task before) spawns teammates. Other tools are caught by the 10 s
// re-read.
const TEAM_TOOL = /^(TaskCreate|TaskUpdate|TeamCreate|TeamDelete|Agent|Task)$/;
const USAGE_MIN_MS = 3000; // transcript reads per session, at most this often
const EARLY_MS = 10000; // how long a result that came before its call waits for it
// After Esc or Ctrl+C while Claude works: how long its "Interrupted" is looked
// for in the output, and how much of a chunk is kept for a word split between
// two chunks (each chunk is searched whole).
const INTERRUPT_WAIT_MS = 5000;
const INTERRUPT_TAIL = 200;
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|.)/g;
const PANE_CHECK_EVERY = 10; // status polls between checks that tmux panes still exist
const PANE_CHECK_ACTIVE_MS = 5000; // ...while a listed session was heard from in the last minute
const PANE_CHECK_IDLE_MS = 30000; // ...otherwise
const PANE_ACTIVE_WINDOW_MS = 60000;

const uriPath = (p) => encodeURI(p).replace(/[?#]/g, encodeURIComponent);

// How a claude session listed beside the main one is named (sidebar and log).
const otherName = (o, sid) => o.name || (o.teammate ? o.type : null) || `claude ${o.pane || sid.slice(0, 8)}`;

// Owns one PTY per terminal plus what Claude reports from inside it.
// `spawn` is node-pty's spawn (injected for tests); `emit(channel, payload)`
// forwards events to the renderer. File readers are injected for tests too.
class SessionManager {
  constructor({
    spawn,
    emit,
    shell,
    extraEnv = {},
    now = Date.now,
    pollMs = 500,
    readTeam = () => null,
    readTasks = () => null,
    gitBranch = () => null,
    scanConfig = () => null,
    claudePaths = { dir: null, json: null },
    runTmux = () => Promise.resolve(false),
    listPanes = () => Promise.resolve(null),
    readUsage = () => Promise.resolve(null),
    platform = process.platform,
    gitRunner = gitView.runGit,
    gitLister = gitView.streamGit,
    // Ending what a terminal started when it closes (reap.js):
    // { terminal(run, id, distros, live), all(run, distros) }, and this run's
    // marker. `live`: the terminals still open (a tmux session one of them
    // shows is not ended).
    reaper = null,
    runId = null,
  }) {
    this.reaper = reaper;
    this.runId = runId;
    this.spawn = spawn;
    this.emit = emit;
    this.shell = shell;
    this.extraEnv = extraEnv;
    this.now = now;
    this.readTeam = readTeam;
    this.readTasks = readTasks;
    this.gitBranch = gitBranch;
    this.scanConfig = scanConfig;
    this.runTmux = runTmux;
    this.listPanes = listPanes;
    this.seenServers = new Set(); // "distro\nsocket\npid" tmux servers this app has listed
    this.readUsage = readUsage;
    this.platform = platform;
    this.gitRunner = gitRunner;
    this.gitLister = gitLister;
    this.claudePaths = claudePaths;
    this.sessions = new Map();
    this.nextId = 1;
    this.tick = 0;
    this.timer = pollMs > 0 ? setInterval(() => this.pollStatus(), pollMs) : null;
    if (this.timer && this.timer.unref) this.timer.unref();
  }

  create({ name, cwd, command = '', cols = 100, rows = 30 } = {}) {
    const id = String(this.nextId++);
    const dir = cwd && cwd.trim() ? cwd.trim() : os.homedir();
    const pty = this.spawn(this.shell.file, this.shell.args, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: dir,
      env: {
        ...process.env,
        ...this.shell.env,
        ...this.extraEnv,
        OMNI_TERMINAL_ID: id,
        ...(this.runId ? { OMNI_TERMINAL_RUN: this.runId } : {}),
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
      },
    });
    const session = {
      id,
      name: name && name.trim() ? name.trim() : null, // null: named after the folder
      cwd: dir,
      branch: this.gitBranch(dir),
      command: command.trim(),
      pty,
      tracker: new StatusTracker({ now: this.now }),
      lastStatus: null,
      claude: emptyState(), // the terminal's main claude session
      primarySid: null,
      sessionNames: new Map(), // session_id -> its name (status line), or null
      promptedSids: new Set(), // sessions that got a prompt, so have a conversation to resume
      others: new Map(), // session_id -> other claude sessions shown here (split-pane teammates in tmux)
      teammateSids: new Set(), // sessions known to be split-pane teammates
      tmuxSocket: null, // from claude-hook.sh, to select a pane on click
      usage: new Map(), // session_id -> { tokens, window, pct, model, readAt, pending }
      primaryPane: null,
      primarySocket: null, // tmux server of primaryPane
      serverPids: new Map(), // tmux socket -> server pid, as the hooks report it
      paneCheck: false, // a pane check is running
      teamReadAt: 0,
      teamDirty: false, // a team or task tool ran since the files were read
      paneCheckedAt: 0,
      wsl: null, // { distro, home } while the shell runs inside WSL
      wslDistros: new Set(), // every distro the shell went into (its processes may stay there)
      team: null,
      tasks: null,
      lastAgent: null,
      activity: [], // inspector log, oldest first
      activitySeq: 0,
      early: new Map(), // tool_use_id -> result that arrived before its call (tmux hook)
      git: null, // last git status: { root, files, orig, paths }
      gitSeq: 0,
      gitFolders: new Map(), // "root\ndir/" -> files listed in that new folder
      tree: null, // file tab: { cwd, root (as shown), host (as read), git, ignored: Map(folder -> Set of names) }
      treeOpened: new Map(), // project files read from the file tab -> { host, rootHost }, kept after a cd
    };
    this.sessions.set(id, session);

    pty.onData((data) => {
      session.tracker.onOutput(data);
      if (session.interrupt) this.watchInterrupt(session, data);
      this.emit('session:data', { id, data });
    });
    pty.onExit(({ exitCode }) => {
      session.tracker.onExit();
      session.claude = emptyState();
      session.primarySid = null;
      session.primaryPane = null;
      session.primarySocket = null;
      session.others.clear();
      session.team = null;
      session.tasks = null;
      session.usage.clear();
      this.emit('session:exit', { id, exitCode });
      this.pollStatus();
      this.emitAgent(session);
    });

    if (session.command) pty.write(`${session.command}\r`);
    return this.describe(session);
  }

  // Raw keystrokes from xterm.js.
  write(id, data) {
    const s = this.sessions.get(id);
    if (!s || s.tracker.exited) return false;
    if (/[\r\n]/.test(data)) s.tracker.onInput();
    // Esc or Ctrl+C may interrupt a working Claude, and no hook says so: its
    // light would stay on "working". Claude's "Interrupted" in the output
    // that follows sets it idle (watchInterrupt). The word is what Claude Code
    // shows on screen, not a documented interface: if it changes, the light
    // only stays as it was before this.
    if ((data === '\x1b' || data === '\x03') && ['working', 'waiting'].includes(s.claude.status)) {
      s.interrupt = { at: this.now(), tail: '' };
    }
    s.pty.write(data);
    return true;
  }

  watchInterrupt(s, data) {
    const w = s.interrupt;
    if (this.now() - w.at > INTERRUPT_WAIT_MS) { s.interrupt = null; return; }
    const text = w.tail + data;
    if (!text.replace(ANSI, '').includes('Interrupted')) { w.tail = text.slice(-INTERRUPT_TAIL); return; }
    s.interrupt = null;
    if (!['working', 'waiting'].includes(s.claude.status)) return; // a hook came first
    s.claude = reduce(s.claude, { hook_event_name: 'omni:interrupted' }, this.now());
    this.emitAgent(s);
  }

  sendLine(id, text) {
    if (!this.write(id, text)) return false;
    return this.write(id, '\r');
  }

  resize(id, cols, rows) {
    const s = this.sessions.get(id);
    if (!s || s.tracker.exited) return;
    if (cols > 0 && rows > 0) s.pty.resize(cols, rows);
  }

  // A folder report from the shell integration (POST /cwd). Inside WSL it
  // also names the distro and home, so Linux paths can be read from Windows.
  // Only the Windows app needs that: an app running inside WSL itself (WSLg)
  // reads the same paths directly.
  reportShellCwd(id, { cwd, wslDistro, home } = {}) {
    const s = this.sessions.get(id);
    if (!s || typeof cwd !== 'string' || !cwd) return;
    s.wsl = wslDistro && this.platform === 'win32'
      ? { distro: String(wslDistro), home: typeof home === 'string' ? home : null } : null;
    if (s.wsl) s.wslDistros.add(s.wsl.distro);
    this.setCwd(id, cwd, true);
    this.shellReported(id, wslDistro ? String(wslDistro) : null);
  }

  // The WSL distros and homes the terminals have reported (for reading
  // Claude's files there, src/automation.js).
  wslHomes() {
    return [...this.sessions.values()].filter((s) => s.wsl && s.wsl.home).map((s) => ({ distro: s.wsl.distro, home: s.wsl.home }));
  }

  // The shell reported in (its folder, at a prompt): it is ready for input.
  // A shortcut waits for this after a line that starts a new shell (wsl).
  // `wsl`: the distro a shell inside WSL named.
  shellReported(id, wsl = null) {
    if (this.sessions.has(id)) this.emit('session:shell', { id, wsl });
  }

  // Where this host can read a path the shell or Claude reported.
  hostPath(s, p) {
    return (s.wsl && wslToWindows(p, s.wsl.distro)) || p;
  }

  // The shell reported its folder (prompt integration) or Claude's hook did.
  // The git branch is looked up only when the folder changed or `recheck` is
  // set (shell prompt, end of a Claude turn): hook events arrive many times a
  // turn, and for WSL every lookup is synchronous I/O over \\wsl.localhost
  // on the main process.
  setCwd(id, dir, recheck = false) {
    const s = this.sessions.get(id);
    if (!s || !dir) return;
    if (!recheck && dir === s.cwd) return;
    const branch = this.gitBranch(this.hostPath(s, dir));
    if (dir === s.cwd && branch === s.branch) return;
    s.cwd = dir;
    s.branch = branch;
    this.emit('session:meta', { id, cwd: s.cwd, branch: s.branch, wsl: s.wsl ? s.wsl.distro : null });
  }

  // Skills, plugins, hooks, subagents and MCP servers Claude would load in
  // this terminal's project. Inside WSL, read from the Linux home.
  claudeConfig(id) {
    const s = this.sessions.get(id);
    if (!s) return null;
    const w = s.wsl && s.wsl.home ? s.wsl : null;
    const home = w ? w.home.replace(/\/$/, '') : null;
    const config = this.scanConfig({
      claudeDir: w ? wslToWindows(`${home}/.claude`, w.distro) : this.claudePaths.dir,
      claudeJson: w ? wslToWindows(`${home}/.claude.json`, w.distro) : this.claudePaths.json,
      cwd: this.hostPath(s, s.cwd),
      mapPath: w ? (p) => wslToWindows(p, w.distro) || p : (p) => p,
    });
    // The files behind the listed items (SKILL.md, agent and command files,
    // settings, plugin README): the viewer may read these. Paths are already
    // as this host reads them.
    // The folders of skills, agents, commands and plugins too: a file there
    // may be linked from the one shown (a skill's reference.md), not the
    // folders of settings files (a home or project folder).
    s.configFiles = new Set();
    s.configDirs = new Set();
    if (config) {
      for (const key of ['skills', 'plugins', 'hooks', 'agents', 'mcp']) {
        for (const item of config[key] || []) {
          if (typeof item.file !== 'string' || !item.file) continue;
          s.configFiles.add(item.file);
          if (key === 'skills' || key === 'agents' || key === 'plugins') s.configDirs.add(path.dirname(item.file));
        }
      }
    }
    return config;
  }

  // A name the user gave the terminal; empty goes back to the folder name.
  // The sidebar order, so a page reload lists terminals the same way.
  // Unknown ids are ignored; terminals missing from `ids` keep their place at the end.
  reorder(ids) {
    if (!Array.isArray(ids)) return false;
    const next = new Map();
    for (const id of ids) if (this.sessions.has(id) && !next.has(id)) next.set(id, this.sessions.get(id));
    for (const [id, s] of this.sessions) if (!next.has(id)) next.set(id, s);
    this.sessions = next;
    return true;
  }

  rename(id, name) {
    const s = this.sessions.get(id);
    if (!s) return false;
    const n = typeof name === 'string' ? name.trim().slice(0, 80) : '';
    s.name = n || null;
    this.emit('session:meta', { id, name: s.name });
    return true;
  }

  // The status line input (claude-settings.js), for the session's id and name.
  // The status line runs as claude starts, so the main session is known
  // before any hook (a prompt can then be typed into it).
  onStatusLine(id, data) {
    const s = this.sessions.get(id);
    const sid = data && typeof data.session_id === 'string' ? data.session_id.slice(0, 100) : '';
    if (!s || !sid) return;
    const name = typeof data.session_name === 'string' && data.session_name.trim() ? data.session_name.trim().slice(0, 200) : null;
    s.sessionNames.set(sid, name);
    if (!s.primarySid && !s.teammateSids.has(sid)) {
      s.primarySid = sid;
      s.others.delete(sid);
    }
    // Claude's folder before any hook told it (to reopen the session there).
    if (sid === s.primarySid && !s.claude.cwd && typeof data.cwd === 'string' && data.cwd) s.claude = { ...s.claude, cwd: data.cwd };
    this.emitAgent(s);
  }

  // What automation rules know of terminal `id` for an event of session
  // `sid` in folder `cwd`: { branch, cwd }, or null when `sid` is not its
  // main session (a teammate, another claude in tmux). A first session
  // becomes the main one. The branch is that of `cwd` when the terminal has
  // not caught up with it yet (`cd dir && claude` reports no new folder
  // before the first hook).
  // `ev`: the hook event asked about. Rules answer a hook before the app takes
  // it in (onHookEvent), so a prompt that is about to make its claude the
  // main one (replacesPrimary) already counts as the main session's; only
  // the app's wrapper claude is answered (never a tmux pane).
  ruleMeta(id, sid, cwd = '', ev = null) {
    const s = this.sessions.get(id);
    if (!s || !sid || s.teammateSids.has(sid)) return null;
    if (s.primarySid && sid !== s.primarySid && !(ev && this.replacesPrimary(s, sid, ev, {}))) return null;
    const branch = cwd && cwd !== s.cwd ? this.gitBranch(this.hostPath(s, cwd)) : s.branch;
    return { branch: branch || '', cwd: cwd || s.claude.cwd || s.cwd || '', distro: s.wsl ? s.wsl.distro : null };
  }

  // One Claude Code hook event, already authenticated by the hook server.
  onHookEvent(id, ev, meta = {}) {
    const s = this.sessions.get(id);
    if (!s) return;
    const sid = ev.session_id || '';
    if (meta.socket) s.tmuxSocket = meta.socket;
    if (meta.socket && /^\d+$/.test(meta.server || '')) s.serverPids.set(meta.socket, meta.server);
    if (sid && ev.transcript_path && !ev.agent_id) this.scheduleUsage(s, sid, ev.transcript_path, ev.hook_event_name);
    // Several claude sessions can report into one terminal through tmux. The
    // first one is the main session (LED, banner); later ones are listed
    // beside it. A split-pane teammate is its own session, recognised by a
    // TeammateIdle without agent_id (seen on 2.1.318). agent_type alone is not
    // enough: `claude --agent <name>` sets it on a main session too.
    if (sid && ev.hook_event_name === 'TeammateIdle' && !ev.agent_id) {
      s.teammateSids.add(sid);
      if (sid === s.primarySid) this.demotePrimary(s, meta);
    }
    if (ev.hook_event_name === 'PostToolUse' && TEAM_TOOL.test(ev.tool_name || '')) s.teamDirty = true;
    if (this.replacesPrimary(s, sid, ev, meta)) {
      const o = s.others.get(sid);
      this.endPrimary(s);
      if (o) s.claude = o.state; // what it reported before its first prompt
    }
    if (sid && (s.teammateSids.has(sid) || (s.primarySid && sid !== s.primarySid))) {
      this.onOtherSession(s, sid, ev, meta, s.teammateSids.has(sid) || Boolean(ev.agent_type && !ev.agent_id));
      const o = s.others.get(sid);
      this.recordActivity(s, ev, o ? otherName(o, sid) : `claude ${sid.slice(0, 8)}`);
      this.emitAgent(s);
      return;
    }
    if (sid && !s.primarySid) {
      s.primarySid = sid;
      s.others.delete(sid); // was listed beside the previous main session
    }
    if (sid && ev.hook_event_name === 'UserPromptSubmit' && !ev.agent_id) s.promptedSids.add(sid);
    if (meta.pane) s.primaryPane = meta.pane;
    this.recordActivity(s, ev, ev.agent_id ? ev.agent_type || 'subagent' : null);
    if (meta.pane) s.primarySocket = meta.socket || s.tmuxSocket;
    s.claude = reduce(s.claude, ev, this.now());
    if (ev.hook_event_name === 'SessionEnd') this.endPrimary(s);
    // The main agent's turn ended with nothing left running: teammates are gone.
    if (ev.hook_event_name === 'Stop' && !ev.agent_id && Array.isArray(ev.background_tasks) && ev.background_tasks.length === 0) {
      for (const [k, o] of s.others) if (o.teammate) s.others.delete(k);
    }
    if (/^(Task|Teammate|Subagent)/.test(ev.hook_event_name || '')) this.refreshTeam(s);
    if (ev.cwd) this.setCwd(id, ev.cwd);
    if (ev.hook_event_name === 'Stop') this.setCwd(id, s.cwd, true); // branch may have changed
    this.emitAgent(s);
  }

  // One line of the inspector's log. A result or failure goes on the line of
  // its call (newest first: ids repeat only across sessions, and the latest
  // call is the one that just ran). claude-hook.sh (tmux) sends without
  // waiting, so a fast tool's result can arrive before its call: it is kept
  // for EARLY_MS and put on the call's line when that arrives; a failure that
  // came first has its own line, which the call then fills in.
  recordActivity(s, ev, who) {
    const entry = activityEntry(ev, this.now(), who);
    if (!entry) return;
    const now = this.now();
    for (const [k, v] of s.early) if (now - v.at > EARLY_MS) s.early.delete(k);
    const i = entry.useId ? s.activity.findLastIndex((a) => a.useId === entry.useId) : -1;
    if (entry.kind === 'fail' || entry.kind === 'result') {
      if (i !== -1) {
        const prev = s.activity[i];
        this.updateActivity(s, i, entry.kind === 'fail'
          ? { ...prev, kind: 'fail', error: entry.text, detail: { ...prev.detail, error: entry.detail.error } }
          : { ...prev, result: entry.result });
        return;
      }
      if (entry.kind === 'result') {
        if (entry.useId && s.early.size < 100) s.early.set(entry.useId, { result: entry.result, at: now });
        return;
      }
    } else if (entry.kind === 'tool' && i !== -1 && s.activity[i].kind === 'fail') {
      // The call of a failure logged before it: fill in what it was.
      // It reads like a failure in the usual order: the call, then the error.
      const prev = s.activity[i];
      this.updateActivity(s, i, {
        ...prev, text: entry.text, file: prev.file || entry.file,
        error: prev.error || oneLine(prev.detail && prev.detail.error) || undefined,
        detail: { ...entry.detail, error: prev.detail && prev.detail.error },
      });
      return;
    }
    if (entry.kind === 'tool' && entry.useId && s.early.has(entry.useId)) {
      entry.result = s.early.get(entry.useId).result;
      s.early.delete(entry.useId);
    }
    const e = { ...entry, n: ++s.activitySeq };
    s.activity.push(e);
    if (s.activity.length > ACTIVITY_MAX) s.activity.splice(0, s.activity.length - ACTIVITY_MAX);
    this.emit('session:activity', { id: s.id, entry: e });
  }

  updateActivity(s, i, entry) {
    s.activity[i] = entry;
    this.emit('session:activity', { id: s.id, entry });
  }

  activity(id) {
    const s = this.sessions.get(id);
    return { max: ACTIVITY_MAX, entries: s ? s.activity.slice() : [] };
  }

  // A file the page may open for this terminal: one from its activity log.
  // Returns the path as Claude named it (absolute) and as this host reads it
  // (\\wsl.localhost for a Linux path from the Windows app), or null.
  // Also a file of the last git status listing (git tab), by its full path.
  // Also a file behind an item of the last Claude config listing, by the
  // path given there (already readable on this host).
  fileTarget(id, file) {
    const s = this.sessions.get(id);
    if (!s || typeof file !== 'string' || !file) return null;
    if (s.configFiles && s.configFiles.has(file)) return { path: file, host: file };
    if (s.configDirs && s.configDirs.size && path.isAbsolute(file)) {
      // ".." cannot leave the folder: compared after resolving.
      const full = path.resolve(file);
      for (const dir of s.configDirs) {
        if (full.startsWith(path.resolve(dir) + path.sep)) return { path: full, host: full };
      }
    }
    const fromGit = s.git && s.git.paths.has(file);
    if (fromGit || s.activity.some((a) => a.file === file)) {
      const abs = /^([a-zA-Z]:[\\/]|\/|\\\\)/.test(file) ? file : `${s.cwd.replace(/[\\/]$/, '')}/${file}`;
      return { path: abs, host: this.hostPath(s, abs) };
    }
    // A file of the project shown in the file tab (no "..": checked by
    // segment), or one read from it before the terminal moved to another
    // project (the viewer still shows it). Links are checked in resolveFile.
    const segs = s.tree ? this.treeSegments(s.tree, file) : null;
    if (segs && segs.length) return { path: file, host: path.join(s.tree.host, ...segs), tree: true, rootHost: s.tree.host };
    const opened = s.treeOpened.get(file);
    if (opened) return { path: file, host: opened.host, tree: true, rootHost: opened.rootHost };
    return null;
  }

  // The segments of `file` below the file tab's root, or null.
  treeSegments(tree, file) {
    const root = tree.root.replace(/[\\/]+$/, '');
    if (!file.startsWith(root) || !/[\\/]/.test(file[root.length] || '')) return null;
    return fileTree.relSegments(file.slice(root.length + 1), this.platform === 'win32');
  }

  // fileTarget, and for a project file also that it does not lead outside
  // the project through a link. For reading, revealing and opening.
  async resolveFile(id, file) {
    const t = this.fileTarget(id, file);
    if (!t || !t.tree) return t;
    const s = this.sessions.get(id);
    if (!s || !(await fileTree.insideReal(t.rootHost, t.host))) return null;
    s.treeOpened.delete(file);
    s.treeOpened.set(file, { host: t.host, rootHost: t.rootHost });
    if (s.treeOpened.size > 50) s.treeOpened.delete(s.treeOpened.keys().next().value);
    return t;
  }

  // A vscode:// link for a file fileTarget allows (the page cannot make the
  // app open arbitrary paths). Inside WSL it opens through VS Code's WSL
  // remote. URL forms from
  // https://code.visualstudio.com/docs/configure/command-line#_opening-vs-code-with-urls
  // Built from fileTarget's path: a Linux path (activity, git) or this host's
  // path (config files, which inside WSL are \\wsl.localhost paths: mapped
  // back to the Linux path for the WSL remote).
  editorUrl(id, file) {
    const s = this.sessions.get(id);
    const t = s && this.fileTarget(id, file);
    if (!t) return null;
    if (s.wsl) {
      const linux = t.path.startsWith('/') ? t.path : windowsToWsl(t.path);
      if (linux) return `vscode://vscode-remote/wsl+${encodeURIComponent(s.wsl.distro)}${uriPath(linux)}`;
    }
    const p = t.host.replace(/\\/g, '/');
    return `vscode://file${p.startsWith('/') ? '' : '/'}${uriPath(p)}`;
  }

  // ---------- HTML preview ----------

  // The private folder of the terminal's project (the same root as the file
  // tab: its git repository, else its folder) as this host reads it, and
  // the page's path of its index.html. null while the folder changes.
  async previewDir(id) {
    const s = this.sessions.get(id);
    if (!s || !s.cwd) return null;
    if (!s.previewRoot || s.previewRoot.cwd !== s.cwd) {
      const cwd = s.cwd;
      const found = await fileTree.findRoot(this.hostPath(s, cwd));
      if (cwd !== s.cwd || !this.sessions.has(id)) return null;
      s.previewRoot = { cwd, host: found.dir, root: s.wsl ? windowsToWsl(found.dir) || cwd : found.dir };
    }
    const r = s.previewRoot;
    const win = /^[a-zA-Z]:|^\\\\/.test(r.root);
    const sep = win ? '\\' : '/';
    const dir = path.join(r.host, 'private');
    const shown = `${r.root.replace(/[\\/]+$/, '')}${sep}private${sep}index.html`;
    // A private/ that is a link out of the project (a cloned repository
    // could ship one) is not used: nothing outside the project is served
    // or written.
    if (!(await fileTree.insideReal(r.host, dir))) return { dir: null, shown, error: 'private 폴더가 프로젝트 밖을 가리키는 링크라 쓰지 않습니다' };
    return { dir, shown };
  }

  // ---------- file tab (read-only) ----------

  // One folder of the project: the root's own entries for '' (also finding
  // the root again: the git repository of the terminal's folder, else that
  // folder), else those of `rel` ("src/app") below it. Ignored files (git)
  // are marked. `root` is how the page joins paths to open a file.
  // `fresh`: find the root again and ask git which entries it ignores;
  // otherwise reuse the root found for this folder and what git said last
  // time for this folder (asked only for a folder not asked yet). The page
  // asks fresh on ⟳ and at the end of Claude's turn, not on the refreshes
  // while Claude works: inside WSL each ask starts wsl.exe.
  // The project the terminal is in now: the root its file tree lists (the
  // git repository of its folder, else the folder), or null.
  async projectRoot(id) {
    const s = this.sessions.get(id);
    if (!s || !s.cwd) return null;
    if (s.tree && s.tree.cwd === s.cwd) return s.tree.root;
    const cwd = s.cwd;
    const found = await fileTree.findRoot(this.hostPath(s, cwd));
    if (cwd !== s.cwd) return null;
    return s.wsl ? windowsToWsl(found.dir) || cwd : found.dir;
  }

  async fileTree(id, rel = '', fresh = false) {
    const s = this.sessions.get(id);
    if (!s || !s.cwd) return { error: '터미널이 없습니다' };
    const segs = fileTree.relSegments(rel, this.platform === 'win32');
    if (!segs) return { error: '잘못된 경로입니다' };
    if (!s.tree || s.tree.cwd !== s.cwd || (fresh && !segs.length)) {
      const cwd = s.cwd;
      const found = await fileTree.findRoot(this.hostPath(s, cwd));
      if (cwd !== s.cwd) return { stale: true };
      const root = s.wsl ? windowsToWsl(found.dir) || cwd : found.dir;
      const keep = s.tree && s.tree.host === found.dir ? s.tree.ignored : new Map();
      const sameRoot = s.tree && s.tree.host === found.dir;
      s.tree = { cwd, root, host: found.dir, git: found.git, ignored: keep, status: sameRoot ? s.tree.status : null };
    }
    const t = s.tree;
    const dir = segs.length ? path.join(t.host, ...segs) : t.host;
    if (segs.length && !(await fileTree.insideReal(t.host, dir))) return { root: t.root, rel, error: '프로젝트 밖을 가리키는 링크입니다' };
    const r = await fileTree.listFolder(dir);
    if (r.entries && t.git && r.entries.length) {
      const key = segs.join('/');
      if (fresh || !t.ignored.has(key)) {
        t.ignored.set(key, await this.markIgnored(s, t, segs, r.entries));
      } else {
        const known = t.ignored.get(key);
        for (const e of r.entries) if (known.has(e.name)) e.ignored = true;
      }
    }
    // The changes in the repository (colors in the tree), with the root's
    // own listing; asked on the same terms as the ignored entries.
    if (!segs.length && t.git && (fresh || !t.status)) t.status = await this.treeStatus(s, t);
    return { root: t.root, rel, ...r, ...(!segs.length && t.status ? { status: t.status } : {}) };
  }

  // [[path, mark], ...] from `git status` (paths from the repository root,
  // a new folder as "dir/"), at most STATUS_MAX; [] when git fails.
  async treeStatus(s, t) {
    const r = await this.gitRunner(['status', '--porcelain=v1', '-z', '--untracked-files=normal'], this.gitTarget(s, t.root));
    if (!r.ok) return [];
    const out = [];
    for (const f of gitView.parseStatus(r.stdout).files) {
      const mark = statusMark(f.index, f.work);
      if (mark) out.push([f.path, mark]);
      if (out.length >= STATUS_MAX) break;
    }
    return out;
  }

  // Every file of the project for the search box: in a git repository the
  // tracked and untracked ones git does not ignore (one git call), else a
  // walk of the folder. Asked when the search box is first used and again
  // after a fresh read of the tree.
  async fileList(id) {
    const s = this.sessions.get(id);
    if (!s || !s.tree) return { error: '파일 목록을 읽을 수 없습니다' };
    const t = s.tree;
    if (t.git) {
      // Read as git writes them (streamGit), stopping once there are enough:
      // a large repository's list is never held or parsed in one piece.
      // Two rounds: the files deleted from the disk (left out) together with
      // the untracked ones git does not ignore; then the tracked ones, with
      // their mode (-s: a link 120000 is checked below, a submodule 160000
      // is a folder) and tag (-t: S is a file sparse checkout left out of
      // the disk; a row without a tag still reads).
      // Room: the tracked files (the project's own) take the list, except
      // up to UNTRACKED_ROOM kept for untracked ones, so new files are found
      // in a large repository and an unignored virtualenv cannot crowd the
      // project out. Untracked files beyond that fill what tracked ones left.
      const target = this.gitTarget(s, t.root);
      const deleted = new Set();
      const untracked = [];
      const [gone, others] = await Promise.all([
        this.gitLister(['ls-files', '-z', '--deleted'], target, (p) => { if (p) deleted.add(p); return deleted.size <= 100000; }),
        this.gitLister(['ls-files', '-z', '--others', '--exclude-standard'], target, (p) => { if (p) untracked.push(p); return untracked.length <= SEARCH_MAX; }),
      ]);
      const room = SEARCH_MAX - Math.min(untracked.length, UNTRACKED_ROOM);
      const mine = new Set();
      const links = [];
      const tracked = gone.ok && others.ok
        ? await this.gitLister(['ls-files', '-z', '-t', '-s'], target, (row) => {
          const m = /^(?:(\S) )?(\d+) [0-9a-f]+ \d\t(.+)$/.exec(row);
          if (!m || m[1] === 'S' || m[2] === '160000' || deleted.has(m[3])) return true;
          mine.add(m[3]); // a conflicted file is listed per stage
          if (m[2] === '120000') links.push(m[3]);
          return mine.size <= room;
        })
        : (gone.ok ? others : gone);
      if (tracked.ok) {
        // A link pointing outside the project, or to nothing, would not
        // open: not offered.
        const checked = links.slice(0, 500);
        if (checked.length) {
          const inside = await fileTree.insideRealAll(t.host, checked.map((f) => path.join(t.host, ...f.split('/'))), path, 32, false);
          checked.forEach((f, k) => { if (!inside[k]) mine.delete(f); });
        }
        const files = [...mine].slice(0, room);
        for (const f of untracked) {
          if (files.length >= SEARCH_MAX) break;
          files.push(f);
        }
        // Partial when any list was cut short, or did not fit.
        const truncated = Boolean(tracked.stopped || others.stopped) || mine.size > room
          || files.length < mine.size + untracked.length;
        return { root: t.root, files, truncated };
      }
      // git could not list them: the folder is walked instead. Said so only
      // when git is there but could not answer (missing here, timed out):
      // then ignored files may be mixed in. A .git that is no repository
      // just gets the walk.
      const failed = [gone, others, tracked].find((r) => !r.ok) || {};
      const w = await fileTree.walkFiles(t.host, SEARCH_MAX);
      const unanswered = failed.missing || failed.timedOut;
      return { root: t.root, ...w, ...(unanswered ? { note: 'git 목록을 읽지 못해 폴더를 직접 훑었습니다 (git이 무시하는 파일도 섞일 수 있음)' } : {}) };
    }
    const w = await fileTree.walkFiles(t.host, SEARCH_MAX);
    return { root: t.root, ...w };
  }

  // The file tab's "내용" search (content-search.js): the lines of the
  // project's files holding `query`. A newer search of the same terminal
  // stops this one (its answer is { stale: true }).
  async searchText(id, query) {
    const s = this.sessions.get(id);
    if (!s || !s.tree) return { error: '파일 목록을 읽을 수 없습니다' };
    const q = contentSearch.checkQuery(query);
    if (!q) {
      const long = typeof query === 'string' && query.length > contentSearch.QUERY_MAX;
      return { error: long ? `${contentSearch.QUERY_MAX}자 이하로 입력하세요` : `${contentSearch.QUERY_MIN}자 이상 입력하세요` };
    }
    const seq = (s.textSeq || 0) + 1;
    s.textSeq = seq;
    // The search before this one stops now (its git grep too, even while
    // it finds nothing more).
    if (s.textAbort) s.textAbort.abort();
    const abort = new AbortController();
    s.textAbort = abort;
    const stale = () => s.textSeq !== seq || !this.sessions.has(id);
    const t = s.tree;
    const ignoreCase = contentSearch.ignoreCaseFor(q);
    const hits = new contentSearch.Hits(q, ignoreCase);
    let note = null;
    if (t.git) {
      const r = await this.gitLister(contentSearch.grepArgs(q, ignoreCase), { ...this.gitTarget(s, t.root), sep: 10, okCodes: [0, 1], timeoutMs: 20000, signal: abort.signal }, (row) => {
        if (stale()) return false;
        const m = contentSearch.parseGrepLine(row);
        return !m || hits.add(...m);
      });
      if (stale()) return { stale: true };
      if (r.timedOut) hits.truncated = true;
      if (r.ok || r.timedOut) return { root: t.root, query: q, ignoreCase, ...hits.result() };
      // git could not search (missing here): the folder is read instead.
      note = 'git으로 찾지 못해 폴더를 직접 읽었습니다 (git이 무시하는 파일도 섞일 수 있음)';
    }
    const w = await fileTree.walkFiles(t.host, SEARCH_MAX);
    if (stale()) return { stale: true };
    const r = await contentSearch.searchFiles(t.host, w.files, hits, { stale });
    if (r.stale) return { stale: true };
    if (w.truncated) hits.truncated = true;
    return { root: t.root, query: q, ignoreCase, ...hits.result(), ...(note ? { note } : {}) };
  }

  // Marks entries git ignores (shown dimmed, like other editors). Asked in
  // batches; a folder gets a trailing "/" so "dir/"
  // patterns match (not a linked one: git refuses a path beyond a link). A
  // failed batch marks nothing: git refuses paths in a submodule or below a
  // linked folder. Returns the ignored names, remembered also after such a
  // refusal, so the folder is not asked again until a fresh read.
  async markIgnored(s, t, segs, entries) {
    const names = new Set();
    const prefix = segs.length ? `${segs.join('/')}/` : '';
    const target = this.gitTarget(s, t.root);
    for (let i = 0; i < entries.length; i += 200) {
      const batch = entries.slice(i, i + 200);
      const args = batch.map((e) => `${prefix}${e.name}${e.dir && !e.link ? '/' : ''}`);
      const r = await this.gitRunner(['check-ignore', '--', ...args], target);
      if (!r.ok && r.code !== 1) continue; // 1: none ignored
      const ignored = new Set(r.stdout.split(/\r?\n/).filter(Boolean).map((x) => x.replace(/\/$/, '')));
      for (const e of batch) {
        if (ignored.has(`${prefix}${e.name}`)) { e.ignored = true; names.add(e.name); }
      }
    }
    return names;
  }

  // ---------- git tab (read-only) ----------
  gitTarget(s, cwd = s.cwd) {
    return { cwd, distro: s.wsl ? s.wsl.distro : null, platform: this.platform };
  }

  // Status, branch and recent commits of the repository at the terminal's
  // folder. Remembers the listed files, which the viewer may then read; only
  // the latest of overlapping reads is kept. `root` comes back without a
  // trailing slash, the form the page joins file paths to.
  // `fresh`: find the root again (rev-parse) instead of reusing the one
  // found for this folder last time; the page asks for it except on the
  // quick refreshes while Claude works (a new nested repository then shows
  // at the next fresh read: tab shown, end of a turn, window focus, ⟳).
  async gitStatus(id, fresh = true) {
    const s = this.sessions.get(id);
    if (!s) return { error: '터미널이 없습니다' };
    const seq = ++s.gitSeq;
    const cwd = s.cwd;
    const known = !fresh && s.gitRootOf && s.gitRootOf.cwd === cwd ? s.gitRootOf.root : null;
    const r = await gitView.gitStatus(this.gitTarget(s, cwd), this.gitRunner, known);
    if (seq !== s.gitSeq) return { ...r, stale: true }; // a newer read is under way
    s.gitRootOf = typeof r.root === 'string' ? { cwd, root: r.root } : null;
    if (typeof r.root === 'string') {
      const root = r.root;
      s.git = {
        root,
        files: new Set(r.files.map((f) => f.path)),
        orig: new Map(r.files.filter((f) => f.orig).map((f) => [f.path, { orig: f.orig, copy: f.index === 'C' }])),
        paths: new Set(r.files.map((f) => `${root}/${f.path}`)),
      };
      // New folders listed before stay readable while still listed, so the
      // page can show their files right away after a refresh.
      for (const [key, files] of s.gitFolders) {
        const [froot, dir] = key.split('\n');
        if (froot !== root || !s.git.files.has(dir)) { s.gitFolders.delete(key); continue; }
        for (const f of files) { s.git.files.add(f); s.git.paths.add(`${root}/${f}`); }
      }
    } else {
      s.git = null;
    }
    return r;
  }

  // The files of a new folder from the listing; they may then be opened.
  async gitUntracked(id, dir) {
    const s = this.sessions.get(id);
    if (!s || !s.git || !s.git.files.has(dir) || !dir.endsWith('/')) return { error: '목록에 없는 폴더입니다 (다시 읽어 주세요)' };
    const git = s.git;
    const r = await gitView.gitUntrackedIn(this.gitTarget(s, gitView.rootDir(git.root)), dir, this.gitRunner);
    if (r.files) {
      for (const f of r.files) { git.files.add(f); git.paths.add(`${git.root}/${f}`); }
      s.gitFolders.set(`${git.root}\n${dir}`, r.files);
    }
    return r;
  }

  async gitDiff(id, path) {
    const s = this.sessions.get(id);
    if (!s || !s.git || !s.git.files.has(path)) return { error: '목록에 없는 파일입니다 (다시 읽어 주세요)' };
    const o = s.git.orig.get(path);
    return gitView.gitFileDiff(this.gitTarget(s, gitView.rootDir(s.git.root)), path, this.gitRunner, o ? o.orig : null, Boolean(o && o.copy));
  }

  async gitShow(id, rev) {
    const s = this.sessions.get(id);
    if (!s || !s.git) return { error: '저장소를 먼저 읽어 주세요' };
    return gitView.gitShow(this.gitTarget(s, gitView.rootDir(s.git.root)), rev, this.gitRunner);
  }

  // Context usage from the session's transcript: read asynchronously, at most
  // every USAGE_MIN_MS per session, then the sidebar is updated. The end of a
  // turn (Stop) and SessionStart (e.g. after /compact) always read; when a
  // read is already running then, one more follows it.
  scheduleUsage(s, sid, transcript, eventName) {
    const prev = s.usage.get(sid) || { readAt: -Infinity, pending: false }; // never read yet
    const forced = eventName === 'Stop' || eventName === 'SessionStart';
    if (prev.pending) {
      if (forced) s.usage.set(sid, { ...prev, again: transcript });
      return;
    }
    if (!forced && this.now() - prev.readAt < USAGE_MIN_MS) return;
    s.usage.set(sid, { ...prev, pending: true, again: null, readAt: this.now() });
    Promise.resolve()
      .then(() => this.readUsage(this.hostPath(s, transcript)))
      .catch(() => null)
      .then((u) => {
        const cur = s.usage.get(sid);
        // Terminal closed, or the session ended while reading.
        if (!this.sessions.has(s.id) || !cur) return;
        // A session once seen past 200k keeps its 1M window (e.g. after /compact).
        const next = u && cur.window > u.window
          ? { ...u, window: cur.window, pct: Math.min(100, Math.round((u.tokens / cur.window) * 100)) } : u;
        s.usage.set(sid, { ...cur, ...(next || {}), pending: false, again: null });
        this.emitAgent(s);
        if (cur.again) this.scheduleUsage(s, sid, cur.again, 'Stop');
      });
  }

  contextOf(s, sid) {
    const u = sid && s.usage.get(sid);
    return u && u.tokens ? { tokens: u.tokens, window: u.window, pct: u.pct, model: u.model || null } : null;
  }

  // A prompt typed into another claude than the main one, in a plain
  // terminal: the main one is gone though its SessionEnd never came (killed,
  // crashed). Both report through the app's claude wrapper (no tmux pane),
  // and only one claude runs in the foreground of a terminal. Also when the
  // main one was in a tool call (where a killed claude usually stops): a
  // claude started from Claude's tools never reports here (no wrapper there,
  // and OMNI_HOOKED keeps the tmux hook quiet).
  replacesPrimary(s, sid, ev, meta) {
    return Boolean(sid && s.primarySid && sid !== s.primarySid && ev.hook_event_name === 'UserPromptSubmit'
      && !ev.agent_id && !meta.pane && !s.primaryPane && !s.teammateSids.has(sid));
  }

  // The main claude session is gone (SessionEnd, or its tmux pane closed).
  endPrimary(s) {
    if (s.claude.status || s.claude.sessionId) s.claude = { ...emptyState(), cwd: s.claude.cwd, updatedAt: this.now() };
    if (s.primarySid) { s.usage.delete(s.primarySid); s.sessionNames.delete(s.primarySid); s.promptedSids.delete(s.primarySid); }
    s.team = null;
    s.tasks = null;
    s.primarySid = null;
    s.primaryPane = null;
    s.primarySocket = null;
  }

  // Sessions whose tmux pane no longer exists are gone, even when their
  // SessionEnd never arrived (the pane was closed or killed: its hook could
  // not reach the app, or claude was killed with it). Only entries not heard
  // from since the panes were listed are dropped.
  // `round`: one tmux call per server when several terminals show it.
  async checkPanes(s, round = new Map()) {
    const sockets = new Set([...s.others.values()].filter((o) => o.pane && o.socket).map((o) => o.socket));
    if (s.primaryPane && s.primarySocket) sockets.add(s.primarySocket);
    if (!sockets.size || s.paneCheck) return;
    s.paneCheck = true;
    s.paneCheckedAt = this.now();
    const distro = s.wsl ? s.wsl.distro : null;
    try {
      for (const socket of sockets) {
        if (!/^\/[\w./@:+-]+$/.test(socket)) continue;
        // When the panes were listed (maybe for another terminal earlier in
        // this round): only entries quiet since then can be dropped.
        const key = `${distro || ''}\n${socket}`;
        if (!round.has(key)) round.set(key, { at: this.now(), list: Promise.resolve(this.listPanes(socket, distro)).catch(() => null) });
        const { at: asked, list: pending } = round.get(key);
        const panes = this.panesOf(await pending, key, s.serverPids.get(socket));
        if (!panes || !this.sessions.has(s.id)) continue;
        let changed = false;
        for (const [sid, o] of s.others) {
          if (o.socket === socket && o.pane && !panes.has(o.pane) && (o.state.updatedAt || 0) < asked) {
            s.others.delete(sid);
            s.usage.delete(sid);
            s.teammateSids.delete(sid);
            changed = true;
          }
        }
        if (s.primarySocket === socket && s.primaryPane && !panes.has(s.primaryPane) && (s.claude.updatedAt || 0) < asked) {
          this.endPrimary(s);
          changed = true;
        }
        if (changed) this.emitAgent(s);
      }
    } finally {
      s.paneCheck = false;
    }
  }

  // The panes to trust from a listing, or null. A listing of another server
  // than the hooks reported (another pid: a container or another user with
  // the same socket path) says nothing. "Gone" counts only for a server this
  // app has listed before: one it cannot reach from here never looks gone.
  panesOf(r, key, pid) {
    if (!r) return null;
    if (r.gone) return pid && this.seenServers.has(`${key}\n${pid}`) ? new Set() : null;
    if (pid && r.pid !== pid) return null;
    if (r.pid) this.seenServers.add(`${key}\n${r.pid}`);
    return r.panes;
  }

  // The main session turned out to be a teammate (e.g. the app was opened
  // while a split-pane team was already running): list it beside instead.
  demotePrimary(s, meta) {
    s.others.set(s.primarySid, {
      state: s.claude, pane: meta.pane || null, socket: meta.socket || s.tmuxSocket || null, teammate: true, name: null, type: s.claude.agentType || null,
    });
    s.claude = emptyState();
    s.primarySid = null;
    s.primaryPane = null;
    s.primarySocket = null;
    s.team = null;
    s.tasks = null;
  }

  onOtherSession(s, sid, ev, meta, teammateSession) {
    if (ev.hook_event_name === 'SessionEnd') { s.others.delete(sid); s.usage.delete(sid); return; }
    const prev = s.others.get(sid) || { state: emptyState(), name: null, teammate: false, pane: null, socket: null };
    const title = /^@\S/.test(meta.title || '') ? meta.title.slice(1) : null; // "@planner"
    s.others.set(sid, {
      state: reduce(prev.state, ev, this.now()),
      pane: meta.pane || prev.pane,
      socket: (meta.pane && meta.socket) || prev.socket,
      teammate: prev.teammate || teammateSession || ev.hook_event_name === 'TeammateIdle',
      name: (ev.hook_event_name === 'TeammateIdle' && ev.teammate_name) || prev.name || title || null,
      type: prev.type || ev.agent_type || null,
    });
  }

  refreshTeam(s) {
    s.teamReadAt = this.now();
    s.teamDirty = false;
    const sid = s.claude.sessionId;
    // Claude inside WSL keeps its files under the Linux home.
    const base = s.wsl && s.wsl.home ? wslToWindows(`${s.wsl.home.replace(/\/$/, '')}/.claude`, s.wsl.distro) : undefined;
    s.team = s.claude.status ? this.readTeam(sid, base || undefined) : null;
    s.tasks = s.claude.status ? this.readTasks(sid, base || undefined) : null;
  }

  agentView(s) {
    const others = [...s.others].map(([sid, o]) => ({
      id: `session:${sid}`,
      name: otherName(o, sid),
      type: o.type,
      status: o.state.status || 'idle',
      tool: o.state.tool,
      teammate: o.teammate,
      focusable: Boolean(o.pane && (o.socket || s.tmuxSocket)),
      context: this.contextOf(s, sid),
    }));
    // Teammates already listed as their own sessions are not repeated from the config.
    const names = new Set(others.map((o) => o.name));
    const team = s.team ? { ...s.team, members: s.team.members.filter((m) => !names.has(m.name)) } : null;
    const view = withTeam(s.claude, team);
    const hasTeammates = others.some((o) => o.teammate) || Boolean(team && team.members.some((m) => m.agentType !== 'team-lead'));
    return {
      status: view.status,
      tool: view.tool,
      message: view.message,
      // A lead alone is not shown as a team (the config exists from startup).
      team: hasTeammates ? (s.team ? s.team.name : `session-${(s.primarySid || '').slice(0, 8)}`) : null,
      agents: [...Object.entries(view.agents).map(([agentId, a]) => ({ id: agentId, ...a })), ...others],
      tasks: s.tasks,
      focusable: Boolean(view.status && s.primaryPane && (s.primarySocket || s.tmuxSocket)),
      context: view.status ? this.contextOf(s, s.primarySid) : null,
      // The main claude session, from its first hook or status line (before
      // any prompt): its folder in claude's own terms, and the WSL distro it
      // runs in, to reopen it (claude --resume) where it was.
      session: s.primarySid ? {
        id: s.primarySid,
        name: s.sessionNames.get(s.primarySid) || null,
        cwd: s.claude.cwd || null,
        wsl: s.wsl ? s.wsl.distro : null,
        prompted: s.promptedSids.has(s.primarySid),
      } : null,
    };
  }

  emitAgent(s) {
    const view = this.agentView(s);
    const key = JSON.stringify(view);
    if (key === s.lastAgent) return;
    s.lastAgent = key;
    this.emit('session:agent', { id: s.id, claude: view });
  }

  // Selects the tmux pane of the main session ('main') or of a session listed
  // beside it ('session:<id>'), in the tmux server that reported it.
  async focusPane(id, target) {
    const s = this.sessions.get(id);
    if (!s) return false;
    let pane = null;
    let socket = null;
    if (target === 'main') {
      pane = s.primaryPane;
      socket = s.primarySocket || s.tmuxSocket;
    } else if (typeof target === 'string' && target.startsWith('session:')) {
      const o = s.others.get(target.slice(8));
      pane = o ? o.pane : null;
      socket = o ? o.socket || s.tmuxSocket : null;
    }
    if (!pane || !socket || !/^%\d+$/.test(pane) || !/^\/[\w./@:+-]+$/.test(socket)) return false;
    const args = ['-S', socket, 'select-window', '-t', pane, ';', 'select-pane', '-t', pane];
    return this.runTmux(args, s.wsl ? s.wsl.distro : null);
  }

  // Closing a terminal ends its shell and everything started from it (also
  // what outlives the shell: nohup, setsid, detached children, a tmux
  // server started there), also when the shell had already ended.
  kill(id, { reap = true } = {}) {
    const s = this.sessions.get(id);
    if (!s) return false;
    if (!s.tracker.exited) s.pty.kill();
    if (s.textAbort) s.textAbort.abort(); // a content search still running
    this.sessions.delete(id);
    this.emit('session:removed', { id });
    if (reap && this.reaper && this.runId) {
      Promise.resolve(this.reaper.terminal(this.runId, id, [...s.wslDistros], [...this.sessions.keys()]))
        .then((r) => { if (r && r.spared && r.spared.length && !this.quitting) this.watchKeptTmux(); })
        .catch(() => {});
    }
    return true;
  }

  // A tmux server kept for an open terminal (reap.js) is looked at again
  // every minute: once no open terminal is attached (it detached, say), it
  // ends. The timer stops when none is kept.
  watchKeptTmux(everyMs = 60000) {
    if (this.tmuxTimer || this.quitting || !this.reaper || !this.reaper.recheck) return;
    let busy = false;
    this.tmuxTimer = setInterval(async () => {
      if (busy) return;
      busy = true;
      const r = await Promise.resolve(this.reaper.recheck(this.runId, [...this.sessions.keys()])).catch(() => null);
      busy = false;
      // A look that failed (null) is tried again next time.
      if (r && (!r.spared || !r.spared.length)) { clearInterval(this.tmuxTimer); this.tmuxTimer = null; }
    }, everyMs);
    if (this.tmuxTimer.unref) this.tmuxTimer.unref();
  }

  // The app quits: every terminal, then at once what any of them started.
  killAll() {
    const distros = new Set();
    for (const s of this.sessions.values()) for (const d of s.wslDistros) distros.add(d);
    for (const id of [...this.sessions.keys()]) this.kill(id, { reap: false });
    if (this.timer) clearInterval(this.timer);
    this.quitting = true;
    if (this.tmuxTimer) { clearInterval(this.tmuxTimer); this.tmuxTimer = null; }
    if (this.reaper && this.runId) {
      try { this.reaper.all(this.runId, [...distros]); } catch { /* best effort */ }
    }
  }

  list() {
    return [...this.sessions.values()].map((s) => this.describe(s));
  }

  describe(s) {
    return {
      id: s.id,
      name: s.name,
      cwd: s.cwd,
      branch: s.branch,
      wsl: s.wsl ? s.wsl.distro : null, // the WSL distro the shell runs in (Windows)
      command: s.command,
      status: s.tracker.status,
      error: s.tracker.error,
      claude: this.agentView(s),
    };
  }

  // Whether the tmux panes of `s` are due for a check: often while its
  // sessions are active, rarely when all have been quiet for a minute (on
  // Windows each check starts wsl.exe).
  panesDue(s) {
    let heard = s.claude.updatedAt || 0;
    for (const o of s.others.values()) heard = Math.max(heard, o.state.updatedAt || 0);
    const now = this.now();
    const every = now - heard < PANE_ACTIVE_WINDOW_MS ? PANE_CHECK_ACTIVE_MS : PANE_CHECK_IDLE_MS;
    return now - s.paneCheckedAt >= every;
  }

  pollStatus() {
    const readFiles = this.tick % TEAM_POLL_EVERY === 0;
    const checkPanes = this.tick % PANE_CHECK_EVERY === 0;
    const round = new Map();
    this.tick++;
    for (const s of this.sessions.values()) {
      const status = s.tracker.status;
      const key = `${status}|${s.tracker.error || ''}`;
      if (key !== s.lastStatus) {
        s.lastStatus = key;
        this.emit('session:status', { id: s.id, status, error: s.tracker.error });
      }
      // Team and task files change through Claude's team and task tools:
      // re-read them after one ran, or now and then while it runs (reads are
      // synchronous, and inside WSL go over the network share).
      const stale = s.teamDirty || this.now() - s.teamReadAt > TEAM_IDLE_REREAD_MS;
      if (readFiles && s.claude.status && stale) {
        this.refreshTeam(s);
        this.emitAgent(s);
      }
      if (checkPanes && this.panesDue(s)) this.checkPanes(s, round);
    }
  }
}

module.exports = { SessionManager };
