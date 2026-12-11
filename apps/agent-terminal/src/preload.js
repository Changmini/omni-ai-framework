'use strict';

// The only bridge between the page and the main process. The page gets these
// functions and nothing else from Node or Electron.
const { contextBridge, ipcRenderer } = require('electron');

const on = (channel) => (handler) => {
  const listener = (_e, payload) => handler(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld('agentApi', {
  platform: process.platform,
  create: (opts) => ipcRenderer.invoke('session:create', opts),
  list: () => ipcRenderer.invoke('session:list'),
  planUsage: () => ipcRenderer.invoke('plan:get'),
  kill: (id) => ipcRenderer.invoke('session:kill', id),
  sendLine: (id, text) => ipcRenderer.invoke('session:sendLine', id, text),
  write: (id, data) => ipcRenderer.send('session:write', id, data),
  resize: (id, cols, rows) => ipcRenderer.send('session:resize', id, cols, rows),
  // The automation rules and what they need ({ rules, names, pipeline }; rules.js)
  setRules: (state) => ipcRenderer.send('rules:set', state),
  rulesRecent: () => ipcRenderer.invoke('rules:recent'),
  onRuleFire: on('rules:fire'),
  rename: (id, name) => ipcRenderer.invoke('session:rename', id, name),
  claudeConfig: (id) => ipcRenderer.invoke('session:config', id),
  appSkills: () => ipcRenderer.invoke('skills:list'),
  resultsList: () => ipcRenderer.invoke('results:list'),
  resultsRemove: (id) => ipcRenderer.invoke('results:remove', id),
  resultsClear: () => ipcRenderer.invoke('results:clear'),
  onResults: on('results:changed'),
  automationRun: (ruleId) => ipcRenderer.invoke('automation:run', ruleId),
  automationState: () => ipcRenderer.invoke('automation:state'),
  onAutomationState: on('automation:state'),
  appSkillFile: (rel) => ipcRenderer.invoke('skills:read', rel),
  focusPane: (id, target) => ipcRenderer.invoke('session:focusPane', id, target),
  activity: (id) => ipcRenderer.invoke('session:activity', id),
  openFile: (id, file) => ipcRenderer.invoke('open-file', id, file),
  readFile: (id, file, opts) => ipcRenderer.invoke('file:read', id, file, opts),
  revealFile: (id, file) => ipcRenderer.invoke('file:reveal', id, file),
  editorAvailable: () => ipcRenderer.invoke('editor:available'),
  gitStatus: (id, fresh) => ipcRenderer.invoke('git:status', id, fresh),
  gitUntracked: (id, dir) => ipcRenderer.invoke('git:untracked', id, dir),
  listFiles: (id, rel, fresh) => ipcRenderer.invoke('files:list', id, rel, fresh === true),
  previewCheck: (id) => ipcRenderer.invoke('preview:check', id),
  previewOpenExternal: (id) => ipcRenderer.invoke('preview:open-external', id),
  previewSetActive: (id) => ipcRenderer.invoke('preview:active', id),
  previewDetach: () => ipcRenderer.invoke('preview:detach'),
  previewAttach: () => ipcRenderer.invoke('preview:attach'),
  previewIsDetached: () => ipcRenderer.invoke('preview:detached'),
  onPreviewChanged: on('preview:changed'),
  onPreviewDetached: on('preview:detached'),
  onPreviewBlocked: on('preview:blocked'),
  allFiles: (id) => ipcRenderer.invoke('files:all', id),
  projectRoot: (id) => ipcRenderer.invoke('files:root', id),
  searchText: (id, query) => ipcRenderer.invoke('files:grep', id, query),
  gitDiff: (id, path) => ipcRenderer.invoke('git:diff', id, path),
  gitShow: (id, rev) => ipcRenderer.invoke('git:show', id, rev),
  clipboardRead: () => ipcRenderer.invoke('clipboard:read'),
  clipboardWrite: (text) => ipcRenderer.invoke('clipboard:write', text),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  reorder: (ids) => ipcRenderer.invoke('session:reorder', ids),
  reportCwd: (id, kind, data) => ipcRenderer.send('session:cwd', id, kind, data),
  pickFolder: () => ipcRenderer.invoke('dialog:pickFolder'),
  onData: on('session:data'),
  onExit: on('session:exit'),
  onShell: on('session:shell'),
  onStatus: on('session:status'),
  onRemoved: on('session:removed'),
  onAgent: on('session:agent'),
  onMeta: on('session:meta'),
  onActivity: on('session:activity'),
  onPlanUsage: on('plan:usage'),
  // A system notification for a terminal; a click on it comes back as its id.
  notify: (n) => ipcRenderer.send('notify', n),
  onNotifyClick: on('notify:click'),
});
