'use strict';

// Automation rules: "when <event> (and <condition>) in <these terminals>, do
// <action>". A rule is plain data the user edits in the 자동화 tab; this
// module holds what both sides need without the DOM: the main process runs
// rules on Claude Code hook events (src/rules.js), the page lists, describes
// and test-runs them. Loaded by index.html (window.RuleLogic) and by main
// and tests (require).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.RuleLogic = api;
}(typeof self !== 'undefined' ? self : this, () => {
  // Rule events and the Claude Code hook each one answers to. `timer` has
  // no hook: the main process runs it every `minutes` (src/automation.js).
  const EVENTS = {
    prompt: { hook: 'UserPromptSubmit', label: '프롬프트', icon: 'prompt' },
    pre: { hook: 'PreToolUse', label: '실행 전', icon: 'pre' },
    post: { hook: 'PostToolUse', label: '실행 후', icon: 'post' },
    wait: { hook: 'PermissionRequest', label: '승인 대기', icon: 'wait' },
    stop: { hook: 'Stop', label: '작업 끝', icon: 'stop' },
    compact: { hook: 'PostCompact', label: '압축 뒤', icon: 'compact' },
    timer: { hook: null, label: '정해진 간격마다', icon: 'timer' },
  };
  const EVENT_OF_HOOK = Object.fromEntries(Object.entries(EVENTS).filter(([, v]) => v.hook).map(([k, v]) => [v.hook, k]));
  const HOOK_EVENTS = Object.keys(EVENTS).filter((k) => EVENTS[k].hook);
  // Minutes between two runs of a timer rule (1 minute to 7 days). Rules
  // saved before kept whole hours in `every`.
  const EVERY = { min: 1, max: 168 * 60, def: 12 * 60 };
  const clampMinutes = (v) => (Number.isFinite(v) ? Math.min(EVERY.max, Math.max(EVERY.min, Math.round(v))) : EVERY.def);
  function everyMinutes(rule) {
    const m = rule && rule.minutes;
    if (Number.isInteger(m) && m >= EVERY.min && m <= EVERY.max) return m;
    const hr = rule && rule.every;
    return Number.isInteger(hr) && hr >= 1 && hr <= 168 ? hr * 60 : EVERY.def;
  }
  // 90 -> "1시간 30분", 720 -> "12시간", 10 -> "10분".
  function periodText(min) {
    const hr = Math.floor(min / 60);
    return hr ? `${hr}시간${min % 60 ? ` ${min % 60}분` : ''}` : `${min}분`;
  }

  // Actions, and the events each one can run on. Text for Claude goes with a
  // prompt or a tool call (on a finished turn it would make Claude carry on);
  // block and ask only before a tool runs (Claude Code reads
  // permissionDecision there; HTTP hook replies verified on 2.1.331).
  // `result` keeps a text in the 자동화 결과 tab; `agent` runs Claude in the
  // background on a timer, once per project, and keeps its answer there.
  // `group`: 'claude' (have Claude do something) or 'app' (the app does it).
  // `short`: the word in the list's chips; `desc`: one line under the choice
  // in the editor; `only`: why it is missing for other events.
  const ACTIONS = {
    context: {
      label: '지금 일하는 Claude에게', short: 'Claude에게 시키기', group: 'claude', icon: 'context', events: ['prompt', 'pre', 'post', 'stop'], reply: true,
      desc: '그 터미널의 Claude가 이 지시를 받습니다. 작업 끝이면 멈추지 않고 이어서 합니다(같은 요청에서 한 번).',
      only: '작업 끝·프롬프트·실행 전·실행 후에만',
    },
    agent: {
      label: '새 Claude를 띄워서', short: '새 Claude에게 시키기', group: 'claude', icon: 'agent', events: [...HOOK_EVENTS, 'timer'], reply: false,
      desc: 'Claude를 새로 띄워 작업합니다. 결과는 자동화 결과 탭에 쌓입니다.',
    },
    block: { label: '실행 막기', short: '막기', group: 'app', icon: 'block', events: ['pre'], reply: true, desc: 'Claude가 이 명령이나 도구를 실행하지 못하게 합니다. 글은 막은 이유로 Claude에게 보입니다.', only: '실행 전에만' },
    ask: { label: '실행 전에 나에게 묻기', short: '묻기', group: 'app', icon: 'ask', events: ['pre'], reply: true, desc: '실행하기 전에 Claude Code가 나에게 허락을 묻습니다.', only: '실행 전에만' },
    fill: { label: '다른 터미널 입력칸에 글 넣기', short: '넣기', group: 'app', icon: 'fill', events: HOOK_EVENTS, reply: false, desc: '고른 터미널의 입력칸에 글을 넣습니다. 바로 보내기를 켜면 Enter까지 누릅니다.' },
    highlight: { label: '사이드바의 터미널에 표시하기', short: '표시', group: 'app', icon: 'highlight', events: HOOK_EVENTS, reply: false, desc: '왼쪽 사이드바의 그 터미널 이름 옆에 ⚡가 잠시 뜹니다.' },
    result: { label: '자동화 결과 탭에 메모 남기기', short: '메모 남기기', group: 'app', icon: 'result', events: HOOK_EVENTS, reply: false, desc: '글을 자동화 결과 탭에 남깁니다. Claude는 부르지 않습니다.' },
    pipeline: { label: '보드 노드 정보를 Claude에게 알려 주기', short: '노드 정보 알리기', group: 'app', icon: 'pipeline', events: ['prompt'], reply: true, desc: '보드에서 이 터미널이 맡은 노드와 앞뒤 노드를 Claude에게 붙입니다.', only: '프롬프트에만' },
  };
  // Tools of a Claude the app starts (action agent).
  const TOOLS = { read: '읽기·검색만', all: '파일 수정·명령 실행까지' };
  // The icon of each template group (src/renderer/icons.js).
  const GROUP_ICONS = { 'Claude에게 시키기': 'agent', 지키기: 'guard', '알려 주기': 'tell', '넘기기·표시': 'handoff', 보드: 'board', '정기 실행': 'timer', '결과에 남기기': 'result' };
  // Agent runs with a fixed job: the app adds the input and the answer's form.
  const PRESETS = { skills: { label: '추천 스킬 찾기' } };

  const FREQS = { every: '매번', once: '세션당 1번', changed: '바뀔 때만' };
  const VARS = ['terminal', 'branch', 'cwd', 'prompt', 'command', 'file', 'tool', 'last_answer'];
  // What each {name} becomes, shown under the {} 값 button. The app puts the
  // value in before the text is used; a name not listed stays as written.
  const VAR_HELP = {
    terminal: '규칙이 실행된 터미널 이름',
    branch: '그 터미널의 git 브랜치',
    cwd: '작업 폴더 경로',
    prompt: '보낸 프롬프트 (프롬프트일 때)',
    command: '실행할 명령 (Bash일 때)',
    file: '파일 경로 (파일을 읽거나 고칠 때)',
    tool: '도구 이름 (예: Bash, Edit)',
    last_answer: 'Claude의 마지막 답 (작업 끝일 때)',
  };
  // The same for a timer rule's instruction (src/automation.js buildPrompt).
  const TIMER_VAR_HELP = {
    project: 'Claude를 띄운 폴더',
    period: '읽은 기간 (예: 12시간, 1시간 30분)',
    skills: '사용자 스킬 이름 (~/.claude/skills, 없으면 "없음"). 프로젝트 스킬은 대화 기록의 프로젝트마다 적힘',
    hours: '읽은 기간을 시간 단위로 (예전 지시문용)',
  };
  const SUBJECT_MAX = 20000;

  // The text a condition looks at for a hook event: the prompt, the tool and
  // its command or file, or Claude's last answer.
  function subject(ev) {
    const input = ev.tool_input && typeof ev.tool_input === 'object' ? ev.tool_input : {};
    let s = '';
    switch (ev.hook_event_name) {
      case 'UserPromptSubmit': s = ev.prompt || ''; break;
      case 'PreToolUse':
      case 'PostToolUse':
      case 'PermissionRequest':
        s = [ev.tool_name, input.command || input.file_path || input.url || input.pattern || ''].filter(Boolean).join(' ');
        break;
      case 'Stop': s = ev.last_assistant_message || ''; break;
      default: s = '';
    }
    return String(s).slice(0, SUBJECT_MAX);
  }

  // Values a rule's text can use as {name}. `meta`: { terminal, branch, cwd }.
  function vars(ev, meta = {}) {
    const input = ev.tool_input && typeof ev.tool_input === 'object' ? ev.tool_input : {};
    return {
      terminal: meta.terminal || '',
      branch: meta.branch || '',
      cwd: ev.cwd || meta.cwd || '',
      prompt: typeof ev.prompt === 'string' ? ev.prompt : '',
      command: typeof input.command === 'string' ? input.command : '',
      file: typeof input.file_path === 'string' ? input.file_path : '',
      tool: ev.tool_name || '',
      last_answer: typeof ev.last_assistant_message === 'string' ? ev.last_assistant_message : '',
    };
  }

  function fillText(template, v) {
    return String(template || '').replace(/\{(\w+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(v, k) ? String(v[k]) : m));
  }

  // Whether the condition holds for this subject: none, text (case-blind
  // "contains"), or a regular expression (case-blind; an invalid one never
  // matches).
  function condHolds(cond, text) {
    if (!cond || !cond.kind || cond.kind === 'none' || !cond.value) return true;
    if (cond.kind === 'text') return text.toLowerCase().includes(String(cond.value).toLowerCase());
    if (cond.kind === 'regex') {
      try { return new RegExp(cond.value, 'i').test(text); } catch { return false; }
    }
    return false;
  }

  // Whether hook event agent_type `type` is agent `name`: the session
  // started with `claude --agent <name>` (every hook of it carries the name)
  // or a subagent of that type (verified on Claude Code 2.1.332). A plain
  // name also matches a plugin's agent of that name ("plugin:name").
  function agentMatches(type, name) {
    const t = String(type || '');
    const n = String(name || '').trim();
    return Boolean(t && n) && (t === n || (!n.includes(':') && t.endsWith(`:${n}`)));
  }

  // Whether `rule` (compiled: `terminals` is null for all, else a list of
  // terminal ids; `agent` null for any agent) fires for hook event `ev` of
  // terminal `terminalId`.
  function fires(rule, ev, terminalId) {
    if (!rule || !rule.enabled) return false;
    if (EVENT_OF_HOOK[ev.hook_event_name] !== rule.event) return false;
    if (!ACTIONS[rule.action && rule.action.kind] || !ACTIONS[rule.action.kind].events.includes(rule.event)) return false;
    if (rule.terminals && !rule.terminals.includes(String(terminalId))) return false;
    if (rule.agent && !agentMatches(ev.agent_type, rule.agent)) return false;
    return condHolds(rule.cond, subject(ev));
  }

  // The rule for the list: its conditions (when, what it looks at, where)
  // and what it does, each shown as a chip. "Every terminal" is left out;
  // "?" marks a choice still to make.
  function describeParts(rule, groupName = (id) => id) {
    const a = rule.action || {};
    if (rule.event === 'timer') {
      const job = a.kind === 'agent' && PRESETS[a.preset] ? PRESETS[a.preset].label : ACTIONS[a.kind] ? ACTIONS[a.kind].short : '?';
      const folder = a.dir ? String(a.dir).split(/[\\/]/).filter(Boolean).pop() || a.dir : '';
      return { when: [`${periodText(everyMinutes(rule))}마다`, ...(a.history !== false ? ['대화 기록 포함'] : []), ...(folder ? [folder] : [])], what: job };
    }
    const when = [EVENTS[rule.event] ? EVENTS[rule.event].label : '?'];
    const c = rule.cond || {};
    const shown = String(c.value || '').length > 40 ? `${String(c.value).slice(0, 40)}…` : c.value;
    if (c.kind !== 'none' && c.value) when.push(c.label || `「${shown}」`);
    const s = rule.scope || {};
    if (s.kind === 'group') when.push(`그룹 ${groupName(s.id)}`);
    else if (s.kind === 'agent') when.push(`에이전트 ${s.name || '?'}`);
    else if (s.kind && s.kind !== 'all') when.push(s.name || '?');
    const what = a.kind === 'fill' ? `${a.target || '?'}에 ${a.send ? '보내기' : '넣기'}`
      : (ACTIONS[a.kind] ? ACTIONS[a.kind].short : '?');
    return { when, what };
  }

  // The same as one line: when · condition · where → what.
  function describe(rule, groupName) {
    const { when, what } = describeParts(rule, groupName);
    return `${when.join(' · ')} → ${what}`;
  }

  // Starting points in the 자동화 tab's 템플릿 menu, by `group`. Guards watch
  // the tool and its command or file (subject): a command line only, not a
  // script it runs, so they catch slips, not intent. Command guards
  // (`shellGuard`) hold for a shell tool only, not for a file read or a
  // search that merely names the same words (db/migrate/, "sudo"). Each
  // regex is tested against what it must and must not catch
  // (test/rules.test.js).
  const R = String.raw;
  // What the 추천 스킬 찾기 agent is told; the user may edit it. The app adds
  // the project's requests of the period and the form of the answer.
  const SKILLS_PROMPT = [
    '아래는 지난 {period} 동안 사용자가 Claude 에게 한 요청을 프로젝트별로 모은 것이다.',
    '프로젝트마다 여러 번 되풀이됐거나 매번 같은 순서·같은 설명으로 진행된 작업을 찾아, 새로 만들 스킬과 이미 있는 스킬의 개선점을 합쳐 최대 5개 추천하라.',
    '스킬은 그 프로젝트의 개발 방식(언어·도구·명령·폴더 구조·규칙)에 맞추되, 프로젝트 안에서도 특정 브랜치·함수·파일 하나에만 쓰이게 만들지 않는다. 대략 7할은 그 프로젝트에서 같은 종류의 일에 두루 쓰이는 절차, 3할은 요청에서 되풀이된 문제를 푸는 구체적인 지침으로 채운다.',
    '브랜치·사람·이슈 번호·파일·날짜처럼 그때그때 바뀌는 값은 스킬 이름과 할 일에 넣지 않고 입력으로 뺀다. 대상만 바꿔 같은 순서로 반복된 작업은 하나로 묶는다(예: 「feature/sample 브랜치 검토 후 커밋·푸시」와 「feature/other 브랜치 검토 후 커밋·푸시」 → 「변경 검토 후 커밋·푸시」, 입력: 브랜치).',
    '이미 있는 스킬(사용자 스킬 {skills}, 프로젝트마다 적힌 것)과 같은 일이면 새로 만들지 않는다. 대신 요청에서 그 스킬이 빠뜨린 단계나 사용자가 매번 덧붙인 설명이 보이면 그 스킬의 개선으로 추천한다. 스킬 내용은 그 스킬의 SKILL.md 를 읽어 확인한다.',
    '근거가 약하면 추천하지 않는다(0개도 된다). 사용자의 말을 그대로 옮기지 말고, 할 일을 짧은 동작 문장으로 정리한다.',
  ].join('\n');
  const END = R`(?=\s|;|&|\||\)|$)`; // end of a command-line word
  const EDIT = R`^(Edit|Write|MultiEdit) `;
  const none = { kind: 'none', value: '' };
  // `label`: what the condition is about, shown in the list instead of the
  // regex until the user changes it.
  const re = (value, label) => ({ kind: 'regex', value, label });
  const all = { kind: 'all' };
  const guard = (name, label, kind, value, text) => ({ group: '지키기', name, event: 'pre', cond: re(value, label), scope: all, action: { kind, text }, freq: 'every' });
  // PowerShell: the Windows shell tool's name, unverified (harmless if absent).
  const shellGuard = (name, label, kind, value, text) => guard(name, label, kind, R`^(Bash|PowerShell) [\s\S]*?(?:` + value + ')', text);
  const tell = (name, event, cond, text, freq = 'every', scope = all) => ({ group: '알려 주기', name, event, cond, scope, action: { kind: 'context', text }, freq });
  const TEMPLATES = [
    guard('비밀 파일 막기', '비밀 파일', 'block',
      R`(^|[\\/\s])(\.env(\.[\w-]+)?|id_rsa|id_ed25519|id_ecdsa|[\w-]+\.(pem|key|p12|pfx)|credentials(\.json)?|\.netrc|\.pgpass)` + END,
      '비밀 정보가 든 파일은 읽거나 고치지 않습니다: {file}{command}. 필요하면 사용자에게 값을 요청하세요.'),
    shellGuard('넓은 삭제 막기', '루트·홈·폴더 전체 삭제', 'block',
      R`\brm\b(?=[^;&|]*\s(-[a-zA-Z]*[rR]|--recursive))[^;&|]*\s["']?(\/\*?|~\/?\*?|\$HOME\/?\*?|\.\.?\/?\*?|\*)["']?` + END,
      '루트·홈·현재 폴더 전체를 지우는 명령은 막혀 있습니다: {command}. 지울 대상을 정확히 적으세요.'),
    shellGuard('되돌릴 수 없는 git 명령 막기', '되돌릴 수 없는 git 명령', 'block',
      R`\bgit\s+push\b[^;&|]*\s(--force|-f)` + END + R`|\bgit\s+reset\b[^;&|]*\s--hard\b|\bgit\s+clean\s+[^;&|]*-[a-zA-Z]*f|\bgit\s+(checkout|restore)\s+(--\s+)?\.` + END,
      '작업을 되돌릴 수 없게 지우는 git 명령은 막혀 있습니다: {command}. 필요하면 사용자에게 직접 실행을 요청하세요.'),
    guard('잠금 파일 직접 수정 막기', '잠금 파일 수정', 'block',
      EDIT + R`.*[\\/](package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|poetry\.lock|Pipfile\.lock|uv\.lock|Cargo\.lock|go\.sum|composer\.lock|Gemfile\.lock)$`,
      '잠금 파일({file})은 손으로 고치지 않습니다. 패키지 관리자 명령으로 바꾸세요.'),
    shellGuard('푸시 전 확인', 'git push', 'ask', R`\bgit\s+push\b`, '원격 저장소로 올리기 전 확인: {command}'),
    shellGuard('의존성 설치 확인', '패키지 설치', 'ask',
      R`\b(npm|pnpm|yarn|bun)\s+(i|install|add)\b|\bpip3?\s+install\b|\buv\s+(add|pip\s+install)\b|\bpoetry\s+add\b|\bcargo\s+add\b|\bgo\s+get\b|\bgem\s+install\b`,
      '새 패키지 설치 전 확인: {command}'),
    shellGuard('인터넷 스크립트 실행 확인', '받은 스크립트 바로 실행', 'ask',
      R`\b(curl|wget)\b[^;&]*\|\s*(sudo\s+)?(ba|z|da)?sh\b|\b(ba|z)?sh\s+<\(\s*(curl|wget)\b|\b(iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^;&]*\|\s*(iex|Invoke-Expression)\b`,
      '인터넷에서 받은 스크립트를 바로 실행하기 전 확인: {command}'),
    shellGuard('외부로 보내는 명령 확인', '밖으로 보내기', 'ask',
      R`\bcurl\b[^;&|]*\s(-d|--data(-[a-z]+)?|-F|--form|-T|--upload-file)(\s|=)|\bwget\b[^;&|]*\s--post-(data|file)\b|\bscp\b|\brsync\b[^;&|]*\s[\w.@-]+:`,
      '이 PC 밖으로 데이터를 보내기 전 확인: {command}'),
    shellGuard('배포·인프라 명령 확인', '배포·인프라 명령', 'ask',
      R`\bkubectl\s+(apply|create|delete|replace|patch|scale|rollout|drain)\b|\b(terraform|tofu)\s+(apply|destroy|import)\b|\bhelm\s+(install|upgrade|uninstall|rollback|delete)\b|\bpulumi\s+(up|destroy)\b|\bdocker\s+push\b|\b(npm|pnpm|yarn)\s+publish\b|\bcargo\s+publish\b|\btwine\s+upload\b|\bgh\s+release\s+create\b`,
      '배포나 공유 인프라를 바꾸는 명령 전 확인: {command}'),
    shellGuard('DB 변경 확인', 'DB 변경', 'ask',
      R`\bmigrate\b|\bdb:(migrate|rollback|reset|drop)\b|\balembic\s+(upgrade|downgrade)\b|\bprisma\s+db\s+push\b|\b(DROP\s+(TABLE|DATABASE|SCHEMA|INDEX)|TRUNCATE|ALTER\s+TABLE)\b|\bDELETE\s+FROM\s+[\w."]+\s*(;|"|'|$)`,
      '데이터베이스 구조나 데이터를 바꾸는 명령 전 확인: {command}'),
    shellGuard('관리자 권한 확인', '관리자 권한', 'ask', R`\bsudo\b|\b(Start-Process\b[^;&|]*-Verb\s+RunAs)\b`, '관리자 권한으로 실행하기 전 확인: {command}'),
    guard('시스템·계정 설정 수정 확인', '시스템·계정 설정 파일', 'ask',
      EDIT + R`(\/etc\/|.*[\\/]\.ssh[\\/]|.*[\\/]\.aws[\\/]|.*[\\/]\.(bashrc|zshrc|profile|bash_profile|zprofile|gitconfig|npmrc|pypirc)$|.*[\\/]\.claude[\\/]settings(\.local)?\.json$)`,
      '셸·계정·Claude 권한 설정 파일을 고치기 전 확인: {file}'),

    tell('답변 방식', 'prompt', none, '답변은 한국어로, 결론부터 짧게 해 주세요.', 'once'),
    tell('작업 위치 알리기', 'prompt', none, '작업 위치: {cwd} (브랜치 {branch}). main·master 같은 기본 브랜치라면 커밋하기 전에 먼저 물어보세요.', 'changed'),
    tell('큰 변경은 계획 먼저', 'prompt', re(R`리팩터|리팩토링|refactor|마이그레이션|migration|구조\s*(변경|개편)|재설계|전체\s*(수정|변경)|모든\s*파일`, '큰 변경 낱말'),
      '범위가 큰 작업입니다. 고치기 전에 바꿀 파일과 순서를 먼저 보여 주고 확인을 받으세요.'),
    tell('버그는 재현부터', 'prompt', re(R`버그|안\s*돼|안\s*됨|오류|에러|실패|깨[져짐]|bug|error|fail|crash|exception`, '버그·오류 낱말'),
      '고치기 전에 원인을 재현해 확인하고, 고친 뒤 같은 방법으로 해결됐는지 확인하세요.'),
    tell('커밋 규칙 상기', 'prompt', re(R`커밋|commit|\bPR\b|풀\s*리퀘`, '커밋·PR 낱말'),
      '커밋 메시지는 Conventional Commits(feat:, fix:, docs: …) 형식, 제목은 명령형으로 짧게 써 주세요.'),
    tell('키워드에 체크리스트 붙이기', 'prompt', re(R`배포|릴리스|release|deploy`, '배포 낱말'), '배포 전 체크리스트: 시험 통과, 마이그레이션 확인, 롤백 방법.'),
    tell('수정 뒤 시험 상기', 'post', re(EDIT, '파일 수정'), '파일을 고쳤으면 끝내기 전에 관련 시험·검사를 돌려 결과를 확인하세요.', 'once'),
    tell('그룹 규칙 상기', 'prompt', none, '이 그룹의 작업 규칙: (여기에 적기)', 'once', { kind: 'group', id: '' }),

    { group: '넘기기·표시', name: '작업 끝나면 다른 터미널에 넘기기', event: 'stop', cond: none, scope: { kind: 'terminal', name: '' }, action: { kind: 'fill', target: '', send: false, text: '「{terminal}」의 작업이 끝났어. {branch} 브랜치의 변경을 검토해줘.' }, freq: 'every' },
    { group: '넘기기·표시', name: '마지막 답 넘기기', event: 'stop', cond: none, scope: { kind: 'terminal', name: '' }, action: { kind: 'fill', target: '', send: false, text: '「{terminal}」의 마지막 답이야. 이어서 처리해줘.\n\n{last_answer}' }, freq: 'every' },
    { group: '넘기기·표시', name: '질문으로 끝나면 표시', event: 'stop', cond: re(R`(\?|？|까요\.?)\s*$`, '질문으로 끝남'), scope: all, action: { kind: 'highlight' }, freq: 'every' },
    { group: '넘기기·표시', name: '승인 대기 표시', event: 'wait', cond: none, scope: all, action: { kind: 'highlight' }, freq: 'every' },
    { group: '넘기기·표시', name: '작업 끝 표시', event: 'stop', cond: none, scope: all, action: { kind: 'highlight' }, freq: 'every' },

    { group: '보드', name: '보드 노드 알리기', event: 'prompt', cond: none, scope: all, action: { kind: 'pipeline' }, freq: 'changed' },

    { group: 'Claude에게 시키기', name: '작업 끝나면 테스트 돌리기', event: 'stop', cond: none, scope: all, action: { kind: 'context', text: '방금 바꾼 부분의 테스트를 돌리고, 실패하면 고친 뒤 결과를 짧게 알려줘.' }, freq: 'every' },
    { group: 'Claude에게 시키기', name: '작업 끝나면 새 Claude로 검토', event: 'stop', cond: none, scope: all, action: { kind: 'agent', tools: 'read', text: '「{terminal}」({cwd}, {branch} 브랜치)에서 방금 끝난 작업을 검토해 문제만 짧게 알려줘.\n\n작업한 Claude의 마지막 답:\n{last_answer}' }, freq: 'every' },
    { group: '정기 실행', name: '추천 스킬 찾기', event: 'timer', minutes: 1440, cond: none, scope: all, action: { kind: 'agent', preset: 'skills', tools: 'read', history: true, text: SKILLS_PROMPT }, freq: 'every' },

    { group: '결과에 남기기', name: '작업 끝 답 남기기', event: 'stop', cond: none, scope: all, action: { kind: 'result', text: '「{terminal}」 작업 끝 ({branch})\n\n{last_answer}' }, freq: 'every' },
    { group: '결과에 남기기', name: '승인 요청 남기기', event: 'wait', cond: none, scope: all, action: { kind: 'result', text: '「{terminal}」 승인 대기: {tool} {command}{file}' }, freq: 'every' },
  ];

  return { EVENTS, EVENT_OF_HOOK, HOOK_EVENTS, EVERY, clampMinutes, everyMinutes, periodText, ACTIONS, TOOLS, PRESETS, GROUP_ICONS, FREQS, VARS, VAR_HELP, TIMER_VAR_HELP, TEMPLATES, SKILLS_PROMPT, subject, vars, fillText, condHolds, agentMatches, fires, describe, describeParts };
}));
