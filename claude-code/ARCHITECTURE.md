# Claude Code 전용 배포본: 아키텍처와 근거

> 도구 중립 설계는 [`../universal/docs/DESIGN.md`](../universal/docs/DESIGN.md)에 있습니다. 이 폴더는 그 설계의 **Claude Code 어댑터**에 해당합니다.

이 문서는 프레임워크의 각 결정이 Anthropic 공식 문서의 어느 내용에 근거하는지 정리합니다.
(조사 시점: 2026-10, Claude Code v2.1.296 기준. `claude plugin validate --strict` 통과 확인.)

## 1. 핵심 원칙: 컨텍스트가 가장 중요한 자원

> "Claude's context window fills up fast, and performance degrades as it fills." — [Best practices](https://code.claude.com/docs/en/best-practices)

그래서 구성요소를 **언제 컨텍스트에 로드되는가**로 나눕니다.

| 구성요소 | 로드 시점 | 이 프레임워크에서의 용도 | 근거 |
| --- | --- | --- | --- |
| `CLAUDE.md` | 매 세션 전체 | 추측 불가능한 명령어·규칙만, 200줄 이하 | [Memory](https://code.claude.com/docs/en/memory) |
| `.claude/rules/*.md` + `paths` | 일치하는 파일을 읽을 때 | 코드 일부에만 해당하는 규칙 | [Memory › rules](https://code.claude.com/docs/en/memory) |
| Skills | 설명만 항상, 본문은 호출 시 | 가끔 필요한 지식·워크플로 | [Skills](https://code.claude.com/docs/en/skills) |
| Subagents | 별도 컨텍스트 | 조사·리뷰처럼 파일을 많이 읽는 작업 | [Sub-agents](https://code.claude.com/docs/en/sub-agents) |
| Hooks | 컨텍스트 비용 없음, 결정적 실행 | "매번 예외 없이" 일어나야 하는 것 | [Hooks](https://code.claude.com/docs/en/hooks) |
| Plugins | — | 위 요소들을 묶어 여러 프로젝트에 배포 | [Plugins reference](https://code.claude.com/docs/en/plugins-reference) |

> "Unlike CLAUDE.md instructions which are advisory, hooks are deterministic and guarantee the action happens." — Best practices

→ 위험한 명령 차단은 CLAUDE.md 문장이 아니라 `omni-guardrails`의 PreToolUse 훅으로 구현했습니다.

## 2. 2계층 배포: 플러그인 + 프로젝트 템플릿

**범용(모든 프로젝트 동일)** 부분과 **프로젝트별** 부분을 분리합니다.

- 범용 → 플러그인(`claude-code/plugins/`)으로 만들어 마켓플레이스(`claude-code/.claude-plugin/marketplace.json`)로 배포. `claude-code/`가 마켓플레이스 루트이므로 사용자는 저장소를 clone한 뒤 `claude plugin marketplace add <clone>/claude-code`(directory 소스)로 등록
  - GitHub `owner/repo` 등록은 저장소 루트만 찾고, GitHub 소스 + `path` 지정은 문서상 가능하지만 v2.1.296 실측에서 `cache-miss`로 로드 실패 → 원격 자동 등록 대신 로컬 clone 등록을 표준 경로로 함
  - "A plugin marketplace is a directory or repository with a `.claude-plugin/marketplace.json` file" — [Create a marketplace](https://code.claude.com/docs/en/plugin-marketplaces)
- 프로젝트별 → `template/`을 복사해 각 프로젝트가 채움 (`CLAUDE.md`, rules, 권한)

플러그인 구성요소는 네임스페이스(`/omni-core:test`)가 붙으므로 프로젝트 자체 스킬과 충돌하지 않습니다.

## 3. 플러그인 레이아웃

공식 표준 레이아웃을 그대로 사용합니다([Plugins reference › Standard layout](https://code.claude.com/docs/en/plugins-reference)).

- 매니페스트는 `.claude-plugin/plugin.json`에만, 나머지(`skills/`, `agents/`, `hooks/hooks.json`)는 플러그인 루트에
- 훅 명령은 `"${CLAUDE_PLUGIN_ROOT}"`를 큰따옴표로 감싸 공백 경로에서도 안전하게
- 플러그인 이름은 kebab-case, `claude-`/`anthropic-` 접두어 금지(예약어) → `omni-*`
- 마켓플레이스 항목 `name` = `plugin.json`의 `name` (불일치 시 설치 실패)
- `version`을 명시 → 사용자는 버전이 바뀔 때까지 고정됨. 변경 시 반드시 올림
- 플러그인 루트의 `CLAUDE.md`는 로드되지 않음 → 지침은 스킬로

## 4. 스킬 작성 규칙

[Skill authoring best practices](https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices) 기준이며 `scripts/validate.py`가 자동 검사합니다.

- `name`: 64자 이하, 소문자·숫자·하이픈, `anthropic`/`claude` 금지, 하는 일이 바로 보이는 짧은 영어 단어 (`develop`, `test`)
- `description`: 1,024자 이하, 3인칭, **무엇을 하는지 + 언제 쓰는지**
- 본문 500줄 이하, 참조 파일은 SKILL.md에서 한 단계만 (`skill-maker/template.md`, `checklist.md`)
- 복잡한 작업은 복사 가능한 체크리스트 + 검증 → 수정 → 반복 루프 (`develop`, `test`)
- 부수효과가 있거나 사용자 주도여야 하는 워크플로는 `disable-model-invocation: true`

## 5. 워크플로 스킬의 근거

| 스킬/에이전트 | 공식 권장 사항 |
| --- | --- |
| `lead` · `develop` | "Let Claude interview you" — 대화를 들은 팀장이 인터뷰 후 SPEC을 직접 씀 |
| `implementer` · `build` | 새 세션이 SPEC만 읽고 시작 — 계획 대화로 무거워진 컨텍스트 대신 깨끗한 컨텍스트와 문서화된 완료 기준 |
| `reviewer` · `spec-check` | "Add an adversarial review step" — 구현 과정을 모르는 새 컨텍스트가 SPEC과 diff만 보고 차이만 보고 |
| `test` | "Give Claude a way to verify its work", "Have Claude show evidence rather than asserting success" |
| `skill-maker` | Skill authoring best practices 체크리스트 |

출처: [Best practices](https://code.claude.com/docs/en/best-practices)

서브에이전트 도구는 "Grant the fewest tools needed" 원칙을 따릅니다: 리뷰어는 Read·Grep·Glob과 (설치돼 있을 때) gortex·graphify의 읽기 도구만, 구현자는 파일 편집과 Bash까지입니다. 플러그인 MCP 도구는 `mcp__plugin_<플러그인>_<서버>__<도구>` 이름으로 하나씩 적고(gortex를 `gortex install`로 직접 넣었을 때의 `mcp__gortex__…`도 함께), 쓰기 도구(`edit`·`refactor` 등)는 넣지 않습니다.

## 6. 설정 계층과 템플릿 설정

우선순위(높음 → 낮음): Managed → CLI 인자 → `.claude/settings.local.json` → `.claude/settings.json` → `~/.claude/settings.json` ([Settings](https://code.claude.com/docs/en/settings)).

`template/.claude/settings.json`:

- `$schema`: 편집기 자동완성/검증
- `permissions.deny`: `Read(./.env)`, `Read(./secrets/**)` 등 — "`.claudeignore` has no effect, so move its entries into `Read` deny rules" ([Permissions](https://code.claude.com/docs/en/permissions)). 평가 순서는 deny → ask → allow
- `permissions.ask`: `Bash(git push *)`
- `enabledPlugins`만 둠: 마켓플레이스는 각자 로컬 clone으로 한 번 등록하고, 프로젝트 설정은 "이 프로젝트에서 켤 플러그인"만 선언. 등록된 컴퓨터에서는 이 프로젝트에서만 켜지고, 설정이 없는 프로젝트에서는 로드되지 않음을 실측으로 확인 ([Manage plugins for your organization](https://code.claude.com/docs/en/plugins/org))

개인 설정(`CLAUDE.local.md`, `.claude/settings.local.json`)은 커밋하지 않습니다.

## 7. 클라우드 세션 대응 (vendoring)

[Cloud environments › What carries over](https://code.claude.com/docs/en/cloud-environments):

| 항목 | 클라우드 세션에서 로드 |
| --- | --- |
| 저장소 `CLAUDE.md` | 예 |
| 저장소 `.claude/skills/`, `.claude/agents/` | 예 |
| 저장소 `.claude/settings.json` 훅·권한 | 예 (단일 저장소 세션) |
| 저장소 `.claude/settings.json`의 플러그인/마켓플레이스 | **아니오** |
| `~/.claude/` 사용자 설정·스킬 | 아니오 |

→ `scripts/vendor-plugins.py`가 플러그인의 스킬·에이전트를 `.claude/`로 복사합니다. 훅이 있는 플러그인은 `.claude/vendor/<plugin>/`에 통째로 복사하고, 훅 명령의 `${CLAUDE_PLUGIN_ROOT}`를 그 위치로 바꾸고 같은 값을 환경변수로 지정해 `settings.json`에 병합합니다. 외부 플러그인은 고정 sha로 git에서 받아옵니다(11절). 중복 실행을 막기 위해 해당 `enabledPlugins` 항목은 제거합니다.

## 8. 훅 동작 규약

[Hooks reference](https://code.claude.com/docs/en/hooks):

- exit 0 + 출력 없음 → 결정 없음, 일반 권한 흐름
- exit 0 + JSON `hookSpecificOutput.permissionDecision` (`deny`/`ask`) → 차단 또는 확인 요청
- exit 2 → 차단, exit 1 등 기타 → 비차단 오류(차단 아님)
- SessionStart의 일반 텍스트 stdout → Claude 컨텍스트에 추가

`guard-bash.sh`는 파괴적 명령(`rm -rf /`, `mkfs`, 디스크 `dd`, fork bomb)은 `deny`, 작업 손실 위험(`git push --force`, `reset --hard`, `clean -f`, `curl | sh`)은 `ask`로 처리합니다. `--force-with-lease`는 허용합니다. jq 또는 python3이 필요하며, 둘 다 없으면 경고 후 통과합니다.

## 9. AGENTS.md와의 관계

Claude Code는 `CLAUDE.md`가 없으면 `AGENTS.md`를 읽습니다. 둘 다 써야 하면 `CLAUDE.md`에 `@AGENTS.md`를 import하고 Claude 전용 내용을 아래에 추가합니다([Memory › AGENTS.md](https://code.claude.com/docs/en/memory)). 템플릿 `CLAUDE.md` 주석에 안내되어 있습니다.

## 10. 검증

- `scripts/validate.py`: 스킬 frontmatter 규칙, 링크된 참조 파일 존재, 에이전트 필수 필드, JSON 문법, CLAUDE.md 길이, 마켓플레이스-매니페스트 이름 일치, 그리고 `claude plugin validate --strict`
- `tests/test-hooks.sh`: 가드레일 deny/ask/통과 22개 케이스 + SessionStart 훅
- CI(`.github/workflows/validate.yml`)에서 위 두 가지를 실행

스킬의 실제 효과는 공식 권장대로 "with and without the skill"을 새 세션에서 비교해 평가합니다.

## 11. 기본 탑재 외부 플러그인

- **superpowers**는 Anthropic 공식 마켓플레이스(`anthropics/claude-plugins-official`)에 `url` 소스 + `sha` 고정으로 등록되어 있습니다. 같은 커밋(`5bf4e78…`, v6.4.1)을 우리 마켓플레이스에 그대로 고정했습니다.
- **playwright-cli**는 Claude 플러그인이 아니라 npm CLI(`@playwright/cli`)와 스킬 폴더 하나(`skills/playwright-cli/SKILL.md`)입니다. "루트에 `SKILL.md`만 있는 플러그인은 스킬 하나로 로드된다"는 규칙([Plugins reference › Standard layout](https://code.claude.com/docs/en/plugins-reference))을 이용해, `git-subdir` 소스로 그 폴더를 바로 플러그인으로 등록했습니다. 코드를 복사하지 않고 업스트림을 sha로 고정합니다.
- **gortex**, **graphify**(선택)도 같은 방식입니다. gortex는 업스트림이 Claude Code용 플러그인을 별도 저장소(`gortexhq/claude-plugin`)의 `plugins/gortex`로 내보내므로 `git-subdir`로, graphify는 저장소 루트가 플러그인이라 `url`로 sha를 고정했습니다. 둘 다 따로 설치하는 프로그램(`gortex`, `uv`)을 부르고 도구 호출마다 훅이 돌아서, 템플릿의 `enabledPlugins`와 `vendor-plugins.py`의 기본 복사에서는 뺐습니다.
- 둘을 우리 마켓플레이스에 넣은 이유: 마켓플레이스 등록 한 번으로 전부 설치되고, 버전을 우리가 검토 후 올리며, `vendor-plugins.py`가 같은 방식으로 클라우드용 복사를 할 수 있기 때문입니다.
- **외부 소스 플러그인은 프로젝트 `enabledPlugins`만으로는 설치되지 않습니다.** 공식 문서: "A plugin whose marketplace entry points at an external source … doesn't install from the repository's settings alone … until they run `claude plugin install <name>@<marketplace> --scope project`" ([Manage plugins for your organization](https://code.claude.com/docs/en/plugins/org)). v2.1.296 실측도 같았고, project scope 설치는 그 프로젝트에만 적용됐습니다. 그래서 `install-plugins.sh`를 두고 bootstrap에서 자동 실행합니다.
- 클라우드 vendoring: superpowers의 SessionStart 훅은 스크립트 위치로 플러그인 루트를 찾지만, `CLAUDE_PLUGIN_ROOT`가 있어야 Claude Code 형식으로 출력합니다. 그래서 vendoring한 훅 명령 앞에 `CLAUDE_PLUGIN_ROOT="${CLAUDE_PROJECT_DIR}/.claude/vendor/<plugin>"`을 붙입니다. 플러그인을 하나도 설치하지 않은 환경에서 훅이 `using-superpowers` 내용을 주입하는 것을 확인했습니다.

## 12. 팀 파이프라인과 Jira 플러그인

- 팀이 쓰던 지침(스킬 3개, 에이전트 6개)을 `omni-pipeline`과 `omni-jira` 두 플러그인으로 나눴습니다. Jira는 Atlassian MCP와 개인 설정이 필요하므로 별도 플러그인으로 두고 기본으로 꺼 두었습니다.
- **플러그인 에이전트는 frontmatter의 `hooks`·`mcpServers`·`permissionMode`가 무시됩니다**([Sub-agents](https://code.claude.com/docs/en/sub-agents)). 그래서 jira-manager의 훅을 플러그인 `hooks/hooks.json`으로 옮겼습니다. 하위 에이전트 안에서 발생한 도구 이벤트는 `agent_type`(플러그인 에이전트는 `omni-jira:jira-manager`)을 함께 받으므로([Hooks](https://code.claude.com/docs/en/hooks)), 기본적으로 그 에이전트 안에서만 제한합니다.
- 개인정보(실명, 계정 이름, 홈 경로)는 플러그인 `userConfig`로 옮겼습니다. 비민감 값은 사용자 설정의 `pluginConfigs`에 저장되고, 에이전트 본문에는 `${user_config.KEY}`로, 훅 프로세스에는 `CLAUDE_PLUGIN_OPTION_<KEY>` 환경변수로 전달됩니다([Plugins reference › User configuration](https://code.claude.com/docs/en/plugins-reference)). 치환은 실제 세션에서 확인했습니다.
- Atlassian MCP 도구 이름은 공식 플러그인(`atlassian/atlassian-mcp-server`, 원격 `https://mcp.atlassian.com/v2/mcp`)을 쓰면 `mcp__plugin_atlassian_atlassian__*`, 프로젝트 `.mcp.json`의 `atlassian` 서버를 쓰면 `mcp__atlassian__*`입니다. 훅 matcher는 둘 다 잡습니다. `createJiraIssue`의 담당자 파라미터 `assignee_account_id`는 그 저장소 스킬 예시에서 확인했습니다.
- 프로젝트 종속 내용(특정 경로·명령·패키지 매니저 버전·문서 절 번호·사내 서비스 이름·업무 영역 예시)은 지침에서 빼고, 프로젝트 `CLAUDE.md`의 「Agent pipeline」 절을 읽도록 바꿨습니다. CLAUDE.md는 서브에이전트에도 로드되므로([Sub-agents](https://code.claude.com/docs/en/sub-agents)) 에이전트가 별도 설정 없이 그 값을 봅니다.

