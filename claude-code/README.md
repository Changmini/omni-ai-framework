# claude-code/ — Claude Code 전용 배포본

> 이 폴더의 모든 것은 **Claude Code에서만** 동작합니다. 도구 중립적인 범용 프레임워크는 [`../universal/`](../universal/)을 보세요.

Claude Code의 플러그인·스킬·훅 체계로 여러 프로젝트에 같은 설정을 적용합니다.
Anthropic 공식 문서(code.claude.com/docs, platform.claude.com/docs)의 구조와 규칙을 그대로 따릅니다.
각 설계 결정의 근거 문서는 [ARCHITECTURE.md](ARCHITECTURE.md)에 정리되어 있습니다.

이 폴더는 두 가지 역할을 합니다. 데스크톱 앱 Omni Agent Terminal은 별도 서브 프로젝트 [`../apps/agent-terminal/`](../apps/agent-terminal/)에 있습니다.

1. **플러그인 마켓플레이스** — `claude-code/` 자체가 마켓플레이스 루트입니다(`.claude-plugin/marketplace.json`). 모든 프로젝트가 공유하는 스킬·서브에이전트·훅을 플러그인으로 배포합니다. 자체 플러그인 2개와, 커밋으로 고정한 외부 플러그인 2개(**superpowers**, **playwright-cli**)를 기본 탑재합니다.
2. **프로젝트 템플릿** — 각 프로젝트에 넣을 `CLAUDE.md`, `.claude/settings.json`, `.claude/rules/` 뼈대

## 구조

```text
omni-ai-framework/
└── claude-code/                  # ← 마켓플레이스 루트. Claude 관련 작업은 모두 여기서
    ├── .claude-plugin/
    │   └── marketplace.json      # 카탈로그: omni-core, omni-guardrails, omni-pipeline, omni-jira + 외부 superpowers, playwright-cli (sha 고정)
    ├── plugins/
    │   ├── omni-core/                # 범용 워크플로 플러그인
    │   │   ├── .claude-plugin/plugin.json
    │   │   ├── skills/
    │   │   │   ├── test/    # 프로젝트 자체 테스트/린트/빌드 탐색·실행, 증거 보고
    │   │   │   ├── skill-maker/     # 공식 규칙에 맞는 새 스킬 작성 (template.md, checklist.md)
    │   │   │   └── diagram/        # private/index.html을 판·절로 쌓는 작업 참고 그림 (Omni Agent Terminal 미리보기, scripts/notes.py)
    │   │   ├── hooks/hooks.json          # SessionStart: git 상태를 컨텍스트에 주입
    │   │   └── scripts/session-context.sh
    │   ├── omni-pipeline/            # 팀 개발 파이프라인 (팀장 → SPEC → 구현 → 리뷰)
    │   │   ├── agents/  lead · router · implementer · reviewer
    │   │   └── skills/  develop · build · spec-check (역할마다 하나)
    │   ├── omni-jira/                # Jira 담당자 제한 에이전트 (기본 꺼짐)
    │   │   ├── agents/jira-manager.md
    │   │   ├── hooks/hooks.json          # Atlassian MCP 도구 Pre/PostToolUse
    │   │   └── scripts/jira-owner-guard.py
    │   └── omni-guardrails/          # 안전장치 플러그인
    │       ├── .claude-plugin/plugin.json
    │       ├── hooks/hooks.json          # PreToolUse(Bash)
    │       └── scripts/guard-bash.sh     # rm -rf / 등 차단(deny), force push·reset --hard 등 확인(ask)
    ├── template/                 # 각 프로젝트에 복사되는 파일
    │   ├── CLAUDE.md                 # 200줄 이하 프로젝트 지침 뼈대
    │   ├── .claude/settings.json     # 비밀파일 읽기 차단 + Agent Teams(실험 기능) 켜기 + 이 프로젝트에서 켤 플러그인(enabledPlugins)
    │   ├── .claude/rules/testing.md  # paths 범위 지정 규칙 예시
    │   ├── .claude/skills/  .claude/agents/   # 프로젝트 전용 확장 위치
    │   ├── .mcp.json                 # 프로젝트 공유 MCP 서버
    │   └── gitignore.claude          # CLAUDE.local.md, settings.local.json
    ├── scripts/
    │   ├── bootstrap-project.sh  # template/ → 대상 프로젝트 (덮어쓰기 없음) + install-plugins.sh 실행
    │   ├── install-plugins.sh    # 프로젝트가 켠 플러그인을 project scope로 설치 (팀원용)
    │   ├── vendor-plugins.py     # 외부 플러그인까지 대상 프로젝트 .claude/에 복사 (클라우드 세션용)
    │   └── validate.py           # 공식 규칙 검사 + `claude plugin validate --strict`
    ├── tests/test-hooks.sh       # 가드레일 훅 회귀 테스트
    ├── ARCHITECTURE.md           # 설계 근거
    └── AGENTS.md                 # 이 폴더 개발 지침
```

## 기본 탑재 플러그인

| 플러그인 | 출처 · 라이선스 | 고정 버전 | 제공하는 것 |
| --- | --- | --- | --- |
| `omni-core` | 이 저장소 | `plugins/omni-core` | 검증·스킬 작성·작업 참고 그림 스킬 3개, git 상태 SessionStart 훅 |
| `omni-guardrails` | 이 저장소 | `plugins/omni-guardrails` | 위험 Bash 명령 차단·확인 PreToolUse 훅 |
| `omni-pipeline` | 이 저장소 | `plugins/omni-pipeline` | 에이전트 4개(lead, router, implementer, reviewer)와 스킬(develop, build, spec-check). router 는 구성 판단만 함 |
| `omni-jira` (**기본 꺼짐**) | 이 저장소 | `plugins/omni-jira` | 설정한 담당자의 이슈만 고치는 `jira-manager` 에이전트 + 담당자 확인 훅 |
| `superpowers` | [obra/superpowers](https://github.com/obra/superpowers) · MIT | `5bf4e78` (v6.4.1, Anthropic 공식 마켓플레이스가 고정한 커밋과 동일) | 브레인스토밍, 계획 작성·실행, TDD, 체계적 디버깅, 서브에이전트 주도 개발, 코드 리뷰 요청·수용 등 스킬 15개 + `using-superpowers`를 주입하는 SessionStart 훅 |
| `playwright-cli` | [microsoft/playwright-cli](https://github.com/microsoft/playwright-cli) · Apache-2.0 | `b85c7a7` (`skills/playwright-cli`) | 브라우저 자동화·웹 테스트 스킬. `playwright-cli` 명령을 쓰며, 없으면 스킬이 `npx playwright cli` 또는 `npm install -g @playwright/cli@latest`로 대체 (Node.js 18+ 필요) |
| `gortex` (**선택**) | [zzet/gortex](https://github.com/zzet/gortex) · Apache-2.0 | `1004cd4` ([gortexhq/claude-plugin](https://github.com/gortexhq/claude-plugin)의 `plugins/gortex`, v0.64.12) | 코드를 그래프로 색인해 호출 관계·영향 범위·리팩터링을 묻는 도구. MCP 서버, 스킬 21개(`/gortex:explore` 등), 에이전트 2개(`gortex-search`, `gortex-impact`), 훅. 아래 「코드 그래프 도구」 참고 |
| `graphify` (**선택**) | [Graphify-Labs/graphify](https://github.com/Graphify-Labs/graphify) · Apache-2.0 | `9d5aaf1` (v0.9.125) | 폴더(코드·문서·논문·이미지·영상)를 지식 그래프로 만들어 묻는 도구. `/graphify` 스킬, MCP 서버, 훅. 아래 「코드 그래프 도구」 참고 |

- **외부 플러그인은 커밋(sha)으로 고정**합니다. 업스트림이 바뀌어도 자동으로 따라가지 않으므로, 검토한 뒤 `marketplace.json`의 `sha`를 올려서 업데이트합니다.
- **겹치는 영역**: superpowers의 `writing-plans`·`verification-before-completion`·`requesting-code-review`·`writing-skills`는 omni-core의 `test`·`skill-maker`, omni-pipeline의 `develop`·`spec-check`와 역할이 비슷합니다. 둘 다 켜 두면 Claude가 상황에 따라 어느 쪽이든 고를 수 있습니다. 하나만 쓰려면 프로젝트 `.claude/settings.json`의 `enabledPlugins`에서 해당 항목을 `false`로 바꾸세요.
- 이미 공식 마켓플레이스에서 `superpowers@claude-plugins-official`을 설치했다면 같은 스킬이 두 벌 로드됩니다. 한쪽을 끄세요.

### 코드 그래프 도구 (`gortex`, `graphify`, 선택)

둘 다 프로젝트를 그래프로 만들어 Claude가 파일을 하나씩 읽는 대신 관계를 물어보게 하는 도구입니다. 따로 설치하는 프로그램이 필요하고, 훅이 Claude의 도구 호출마다 돌기 때문에 기본 설치 목록에는 넣지 않았습니다. 원하는 쪽 하나를 골라 켜는 것을 권합니다(둘 다 검색·읽기를 자기 그래프로 돌리려 해서 겹칩니다).

| | gortex | graphify |
| --- | --- | --- |
| 먼저 설치할 것 | `gortex` 프로그램(아래). 플러그인이 `gortex mcp`와 훅으로 이 프로그램을 부름 | `uv`(`uvx`). 플러그인이 `uvx --from graphifyy[sql,mcp]==0.9.125 …`로 필요한 것을 받아 실행 |
| 훅 | 모든 도구 호출 전(`PreToolUse` `*`), 세션 시작, 작업 끝, 서브에이전트 시작·끝 등 | `Bash`·`Grep`·`Read`·`Glob` 호출 전, 압축 뒤 세션 시작 |
| 프로그램이 없을 때 | 훅이 경고만 하고 통과(세션은 막지 않음) | 훅 명령이 실패해 도구 호출마다 오류가 보임 |
| 쓰는 법 | `gortex daemon start --detach` 후 프로젝트를 `gortex track <폴더>`로 등록. 세션에서 `/gortex:explore` 등 | 세션에서 `/graphify`(지금 폴더), `/graphify <경로>` |

gortex 프로그램 설치(업스트림 안내):

```bash
curl -fsSL https://get.gortex.dev | sh
```

```powershell
irm https://get.gortex.dev/install.ps1 | iex
```

gortex의 `gortex install`·`gortex init`은 Claude Code용 MCP·스킬·훅을 직접 써 넣습니다. 이 플러그인과 함께 쓰면 두 번 등록되므로 `--agents-skip claude-code`를 붙여 실행합니다(업스트림 [installation.md](https://github.com/zzet/gortex/blob/main/docs/installation.md#claude-code-plugin)).

uv 설치는 [uv 문서](https://docs.astral.sh/uv/getting-started/installation/)를 따릅니다.

켰을 때 Claude가 어떻게 쓰는지는 프로젝트 템플릿에 들어 있습니다. `CLAUDE.md`의 「Code graph tools」 두 줄과 `.claude/rules/code-graph-tools.md`에 따라, gortex가 있으면 코드·문서를 찾고 읽고 고칠 때 gortex를 먼저 쓰고(순서: 범위 → 찾기 → 읽기 → 관계 → 영향 → 고치기 → 확인), 찾지 못하거나 실패할 때만 기본 도구로 돌아가며 그 까닭을 말합니다. graphify는 문서끼리의 연결(결정·요구·근거, 문서 개념과 코드의 대응, 문서끼리 어긋나는 곳)을 물을 때만 씁니다. 템플릿 전에 만든 프로젝트에는 이 두 곳을 복사해 넣습니다.

플러그인 켜기(위 「설치」의 마켓플레이스 등록 뒤):

- Claude 세션 안: `/plugin install gortex@omni-ai-framework` 또는 `/plugin install graphify@omni-ai-framework`, 그다음 `/reload-plugins`
- 터미널: `claude plugin install gortex@omni-ai-framework` 또는 `claude plugin install graphify@omni-ai-framework`

확인: Claude Code 2.1.332에서 두 플러그인 모두 이 마켓플레이스로 설치되고 `claude plugin details`에 위 구성(gortex 스킬 21·에이전트 2·훅 7종·MCP 1, graphify 스킬 1·훅 2종·MCP 1)이 보이는 것까지 확인했습니다. gortex·uv 프로그램을 깔고 실제 그래프를 만들어 쓰는 것은 확인하지 않았습니다. 클라우드용 복사(`vendor-plugins.py`)는 이 둘을 이름으로 지정했을 때만 복사하며, MCP 서버는 복사되지 않습니다.

## 팀 개발 파이프라인 (`omni-pipeline`)

세션은 대화가 아니라 파일만 주고받습니다. 파란 상자는 세션(각자 맥락이 다름), 노란 상자는 파일(모두가 읽는 기준)입니다.

```text
사용자 ↔ ① 팀장(lead) ──쓴다──▶ ② SPEC (요구 · 제약 · 완료 기준)
                                   │                │
                                   ▼                ▼
                       ③ 구현(implementer)     ④ 리뷰어(reviewer)
                          새 세션, SPEC만 읽음    읽기 전용, 과정을 모름
                                   │                ▲
                                   ▼                │
                          코드 변경 (worktree · 커밋 · diff)
팀장 ◀── ⑤ 차이만 보고 ── 리뷰어
```

| 역할 | 에이전트 | 대응 스킬 | 핵심 |
| --- | --- | --- | --- |
| ① 팀장 | `omni-pipeline:lead` | `develop` | 대화는 여기서만. 변경마다 router 가 정한 구성(혼자·리뷰 포함·분업)을 알리고 따름. 요구가 모호하면 인터뷰해 SPEC을 직접 씀(요약 손실 없음). 분업에서는 코드를 쓰지 않고 판단·리뷰 처리에 집중 |
| 구성 판단 | `omni-pipeline:router` | (`develop` 의 `setup-guide.md`) | 대화를 모른 채 팀장이 넘긴 요청 정리문·SPEC·기준 커밋과 저장소만 보고, 요청 직후·SPEC 승인 뒤·보고 직전에 정해진 규칙으로 구성을 정함. 읽기만 함 |
| ② SPEC | (파일) | — | 무엇을 만드는지·지킬 제약·**완료 기준**. 결정이 바뀌면 팀장이 바로 반영. SPEC에 없는 결정은 다른 세션엔 없는 결정. 위치·파일 이름·양식은 프로젝트 규칙(「Agent pipeline」 절의 Specs·Spec template)을 우선하고, 정해진 게 없을 때만 `docs/specs/<이름>.md`를 만듦 |
| ③ 구현 | `omni-pipeline:implementer` | `build` | 새 컨텍스트에서 SPEC만 읽고 시작. 구현자마다 팀장이 지금 HEAD에서 만든 worktree. 결과는 커밋과 diff |
| ④ 리뷰어 | `omni-pipeline:reviewer` | `spec-check` | 도구는 Read·Grep·Glob과, 설치돼 있으면 gortex(바뀐 심볼·영향 범위·쓰는 곳)·graphify(SPEC과 다른 문서의 어긋남)의 읽기 도구만. 입력은 SPEC과 diff 파일뿐. 구현 추론을 보지 않아 그 논리에 끌려가지 않음 |
| ⑤ 리뷰어 → 팀장 | — | — | 차이만 보고. 팀장이 구현 수정 / SPEC 수정(사용자에게 다시 질문) / 지적 기각을 판단. 길면 파일로 남기고 경로만 넘김 |

- **팀장으로 시작**: 메인 세션 자체를 팀장으로 띄우려면 `claude --agent omni-pipeline:lead`(Claude Code 2.1.331에서 확인). 평소 세션에서는 `/omni-pipeline:develop <요청>` 또는 "개발 파이프라인으로 진행해줘".
- **구성 고르기**: 구성은 팀장이 짐작하지 않고 router 에이전트가 매번 같은 기준으로 정합니다(질문을 보고 길을 먼저 정하는 RAG 의 분기처럼). 팀장은 결과를 `구성: … — 맞은 규칙` 한 줄로 알립니다. 구현자를 따로 띄우면 새 세션이 맥락을 다시 모아 비용·시간이 더 들어서, 필요한 때만 분업합니다. 근거: [Claude Code 모범사례](https://code.claude.com/docs/en/best-practices), [When to fold subagents into your main agent loop](https://claude.com/blog/building-agents-when-to-fold-subagents-into-your-main-agent-loop)
  - **혼자**: 바뀔 소스 파일 1~2개, 모르는 것·위험한 곳(금액, 데이터 삭제·이전, 인증·권한, 공개 인터페이스, 동시성) 없음 → SPEC 없이 바로 구현
  - **리뷰 포함**: 그 밖 → SPEC을 쓰고 팀장이 직접 구현한 뒤 리뷰어가 검증
  - **분업**: SPEC의 바꿀 곳이 소스 파일 6개 이상·모듈 3개 이상이거나, 동시에 나눌 수 있는 작업 묶음이 있을 때 → 구현자에게 맡기고 리뷰어가 검증
  - 처음(범위 조사 뒤)에는 혼자인지 SPEC이 필요한지만, SPEC 승인 뒤에 리뷰 포함인지 분업인지 정합니다. 끝내기 전에 실제 diff로 다시 판정해, 혼자로 했는데 커졌으면 리뷰를 붙입니다. 기준 숫자는 프로젝트 「Agent pipeline」 절에서 바꿀 수 있습니다.
  - 판단 규칙·세는 법·위험한 곳 찾는 단서·돌려주는 형식은 `skills/develop/setup-guide.md`, SPEC 쓰는 법은 `skills/develop/spec-guide.md`에 있습니다.
- **SPEC 에 대화를 빠짐없이**: 팀장은 사용자 답과 따로 나온 요구를 SPEC 「요청과 확인 내용」 절에 동작 문장으로 정리해 적고(조건·이유·예는 줄이지 않고, 말 그대로·욕설·잡담·개인 정보는 뺌), 승인 전에 메시지마다 SPEC 에 자리가 있는지 대조합니다. 구현자·리뷰어는 이 절로 대화를 대신 읽습니다.
- **프로젝트별 값**: 에이전트 지침에는 특정 프로젝트의 경로·명령을 넣지 않았습니다. SPEC 위치, 구성 기준, 프로젝트만의 위험한 곳, 인터뷰에서 꼭 물을 것, SPEC 추가 절, 시험·검사 명령, 리뷰 관점, 범위 밖 서비스는 프로젝트 `CLAUDE.md`의 **「Agent pipeline」 절**에 적습니다(템플릿에 빈칸으로 들어 있음). 적지 않은 항목은 기본값을 씁니다. 절이 없으면 팀장이 조사 결과로 초안을 보여 주고, 작업이 끝날 때 남길 만한 줄을 제안합니다. 승인한 줄만 적힙니다.
- 공통 규칙 파일 순서: `AGENTS.override.md`가 있으면 최우선, 그다음 `AGENTS.md`·`CLAUDE.md`.

## Jira 담당자 제한 (`omni-jira`)

Atlassian MCP 플러그인(공식 마켓플레이스의 `atlassian`)의 도구를 쓰는 `jira-manager` 에이전트입니다. **설정한 담당자의 이슈만** 수정·상태 변경·댓글 작성·생성하며, 이 제한은 훅이 강제합니다.

켜는 방법:

1. Atlassian 플러그인을 설치합니다: `claude plugin install atlassian@claude-plugins-official`
2. 프로젝트 `.claude/settings.json`에서 `"omni-jira@omni-ai-framework": true`로 바꾼 뒤 `scripts/install-plugins.sh <프로젝트>`를 실행합니다.
3. 플러그인을 켜면 설정 화면이 뜹니다(`/config`에서도 변경 가능). 값은 **각자의 개인 설정**(`~/.claude/settings.json`의 `pluginConfigs`)에 저장되고 저장소에는 들어가지 않습니다.

| 설정 | 내용 |
| --- | --- |
| `assignee_account_id` | 수정을 허용할 담당자의 Atlassian accountId (`atlassianUserInfo`로 확인) |
| `assignee_display_name` | 에이전트 지침에 들어갈 표시 이름 |
| `guard_all_sessions` | 끄면(기본) jira-manager 안에서만 제한합니다. 켜면 메인 세션과 다른 에이전트의 Jira 쓰기도 같은 담당자로 제한합니다. |

훅(`scripts/jira-owner-guard.py`)의 동작:
- `getJiraIssue`·`searchJiraIssuesUsingJql` 응답에서 이슈별 담당자 accountId를 기록합니다. 기록은 cloudId별로 남고 1시간 동안 유효합니다.
- 쓰기 전에 기록을 확인합니다. 다음 경우는 거부합니다.
  - 기록이 없거나, 1시간이 지났거나, 담당자가 다른 이슈
  - URL 형식의 이슈 id
  - 다른 사람으로 담당자 변경
  - 담당자가 다르거나 없는 새 이슈 생성
  - 남의 상위 이슈 아래 하위 작업 생성
  - 삭제, 그리고 알 수 없는 Jira 쓰기 도구
- 확인 중 오류가 나면 쓰기를 막습니다(fail closed).

**확인 상태**
- 실제 세션에서 플러그인 로드와 표시 이름 치환을 확인했습니다.
- 훅 판정은 합성 입력 25건으로 테스트했습니다(`tests/test-jira-guard.sh`).
- **실제 Atlassian 서버 응답 형식으로는 확인하지 못했습니다.** 응답 어디에 있든 `key`와 `fields.assignee.accountId`가 있는 객체를 찾도록 만들었습니다.

## 설치

저장소를 **사용자 폴더**에 받고, 그 안의 `claude-code/` 폴더를 마켓플레이스로 등록한 뒤 플러그인을 설치합니다. 컴퓨터마다 한 번만 하면 됩니다. 아래 두 방법 중 하나를 골라 **순서대로만** 따라 하면 바로 쓸 수 있습니다. 이렇게 설치한 플러그인은 그 컴퓨터의 모든 프로젝트에서 켜집니다(한 프로젝트에만 켜려면 아래 「프로젝트 하나에만 켜기」).

| 운영체제 | 받는 위치 |
| --- | --- |
| macOS · Linux · WSL | `~/omni-ai-framework` |
| Windows | `C:\Users\<사용자>\omni-ai-framework` |

### 방법 1. Claude 세션 안에서

`claude`를 실행한 화면의 입력칸에 한 줄씩 넣고 Enter를 누릅니다. `!`로 시작하는 줄은 Claude가 아니라 셸이 실행합니다. Windows에서도 Claude Code는 이 줄을 Git Bash로 실행하므로 같은 줄을 그대로 씁니다.

1. 저장소 받기
   ```
   ! git clone https://github.com/changmini/omni-ai-framework ~/omni-ai-framework
   ```
2. 마켓플레이스 등록
   ```
   /plugin marketplace add ~/omni-ai-framework/claude-code
   ```
3. 플러그인 설치(한 줄씩)
   ```
   /plugin install omni-core@omni-ai-framework
   ```
   ```
   /plugin install omni-guardrails@omni-ai-framework
   ```
   ```
   /plugin install omni-pipeline@omni-ai-framework
   ```
   ```
   /plugin install superpowers@omni-ai-framework
   ```
   ```
   /plugin install playwright-cli@omni-ai-framework
   ```
4. 지금 세션에 바로 적용
   ```
   /reload-plugins
   ```
5. 확인: `/plugin`을 열어 설치된 목록에 다섯 개가 있으면 됩니다.

### 방법 2. 터미널에서 (Claude 밖)

**macOS · Linux · WSL (bash · zsh)**

```bash
git clone https://github.com/changmini/omni-ai-framework ~/omni-ai-framework
```

```bash
claude plugin marketplace add ~/omni-ai-framework/claude-code
```

```bash
for p in omni-core omni-guardrails omni-pipeline superpowers playwright-cli; do claude plugin install "$p@omni-ai-framework"; done
```

**Windows (PowerShell)**: `~` 대신 `$HOME`을 씁니다. PowerShell 버전에 따라 `~`가 git에 글자 그대로 넘어가 `~`라는 폴더가 생길 수 있습니다.

```powershell
git clone https://github.com/changmini/omni-ai-framework "$HOME\omni-ai-framework"
```

```powershell
claude plugin marketplace add "$HOME\omni-ai-framework\claude-code"
```

```powershell
foreach ($p in 'omni-core', 'omni-guardrails', 'omni-pipeline', 'superpowers', 'playwright-cli') { claude plugin install "$p@omni-ai-framework" }
```

확인: `claude plugin list`에 다섯 개가 `enabled`로 보이면 됩니다. 이미 열려 있던 Claude 세션에는 그 세션에서 `/reload-plugins`를 실행하거나 새 세션을 엽니다.

- 확인한 범위: 방법 2(bash)는 Claude Code 2.1.332에서 빈 사용자 폴더에 처음부터 실행해 다섯 개 모두 설치됨을 확인했습니다. 방법 1과 PowerShell 줄은 같은 명령의 세션용·Windows용 표기로, 공식 문서 기준이며 이 저장소에서 따로 실행해 보지는 않았습니다.
- `omni-jira`는 Atlassian 플러그인과 담당자 설정이 필요해 위 목록에서 뺐습니다. [Jira 담당자 제한](#jira-담당자-제한-omni-jira)을 보고 따로 설치합니다.
- `gortex`, `graphify`는 따로 설치하는 프로그램이 필요해 위 목록에서 뺐습니다. [코드 그래프 도구](#코드-그래프-도구-gortex-graphify-선택)를 보고 따로 켭니다.

> **쓸 수 없는 방법**: `claude plugin marketplace add changmini/omni-ai-framework`(GitHub 한 줄 등록)는 저장소 루트의 `.claude-plugin/`만 찾기 때문에 실패합니다. settings의 GitHub 소스에 `"path": "claude-code/.claude-plugin/marketplace.json"`을 지정하는 방법은 공식 문서에 있지만, Claude Code v2.1.296에서 실측한 결과 등록은 되어도 `Marketplace omni-ai-framework failed to load: cache-miss`로 플러그인이 로드되지 않았습니다.

**업데이트**: 로컬 폴더로 등록한 마켓플레이스는 파일을 제자리에서 읽습니다. 받은 폴더에서 `git pull`을 한 뒤(`git -C ~/omni-ai-framework pull`, PowerShell은 `git -C "$HOME\omni-ai-framework" pull`) 새 세션을 시작하거나 세션 안에서 `/reload-plugins`를 실행하면 반영됩니다.

### 프로젝트 하나에만 켜기 (팀 기본 구성 포함)

위 설치 대신 특정 프로젝트에만 켜고, 그 프로젝트에 팀 기본 구성(`CLAUDE.md`, `.claude/settings.json` 등)까지 넣을 때 씁니다. 저장소 받기와 마켓플레이스 등록(위 1·2단계)은 먼저 해 둡니다. 스크립트는 bash용이라 Windows에서는 Git Bash에서 실행합니다.

```bash
~/omni-ai-framework/claude-code/scripts/bootstrap-project.sh /path/to/your-project
```

대상 프로젝트에 `CLAUDE.md`, `.claude/settings.json` 등이 추가되고(기존 파일은 건드리지 않음), `.gitignore`에 개인 파일이 등록됩니다.
템플릿의 `.claude/settings.json`은 기본 탑재 플러그인 4개를 `enabledPlugins`로 켭니다. 이어서 스크립트가 `install-plugins.sh`를 실행해 마켓플레이스를 등록하고(안 되어 있으면) 4개를 이 프로젝트 범위로 설치합니다.

외부 소스 플러그인(superpowers, playwright-cli)은 **프로젝트 설정만으로는 설치되지 않고, 프로젝트마다 설치 명령이 필요**합니다(공식 문서 내용이며 실측으로도 확인). 그래서 팀원은 프로젝트를 clone한 뒤 한 번 실행합니다.

```bash
~/omni-ai-framework/claude-code/scripts/install-plugins.sh /path/to/your-project
```

플러그인은 이 프로젝트에서만 켜지고, 다른 프로젝트에는 영향이 없습니다.

### 클라우드 세션 (claude.ai/code 등)

클라우드 세션은 저장소 설정의 `enabledPlugins`로 플러그인을 **설치하지 않습니다**. 대신 저장소에 커밋된 `.claude/skills/`, `.claude/agents/`, `.claude/settings.json` 훅은 로드합니다.
그래서 구성요소를 프로젝트에 직접 복사(vendoring)해 커밋합니다. 마켓플레이스 등록은 필요 없고, 외부 플러그인은 스크립트가 고정 sha로 GitHub에서 받아옵니다(실행하는 컴퓨터에 git과 네트워크 필요).

```bash
~/omni-ai-framework/claude-code/scripts/vendor-plugins.py /path/to/your-project           # 전체
~/omni-ai-framework/claude-code/scripts/vendor-plugins.py /path/to/your-project omni-core # 일부만
```

- 스킬은 `.claude/skills/`, 에이전트는 `.claude/agents/`로 복사됩니다. 훅이 있는 플러그인은 통째로 `.claude/vendor/<plugin>/`에 복사되고, 훅은 `CLAUDE_PLUGIN_ROOT`를 그 위치로 지정해 `.claude/settings.json`에 병합됩니다.
- 복사본이 플러그인을 대체하므로 해당 `enabledPlugins` 항목은 자동으로 제거됩니다(중복 실행 방지). 업데이트는 다시 실행하면 됩니다.
- 실측: 플러그인이 하나도 없는 환경에서 스킬 55개가 인식되고, superpowers와 omni-core의 SessionStart 훅이 모두 정상 출력됐습니다.
- omni-jira를 vendoring하면 플러그인 설정(`userConfig`)이 없습니다. 그래서 에이전트 지침의 표시 이름이 치환되지 않고, 훅은 모든 쓰기를 막습니다. 클라우드에서 쓰려면 환경의 환경변수에 `CLAUDE_PLUGIN_OPTION_ASSIGNEE_ACCOUNT_ID`를 지정하세요. 필요 없으면 `vendor-plugins.py <프로젝트> omni-core omni-guardrails omni-pipeline superpowers playwright-cli`처럼 골라서 복사합니다.

### 설치 확인·업데이트

- 확인: `claude plugin list`(설치된 플러그인, 범위, 버전), `claude plugin details omni-core@omni-ai-framework`(스킬 목록과 토큰 비용). 세션 안에서는 `/plugin`.
- 한 플러그인만 이 프로젝트에 켜기: 프로젝트 폴더에서 `claude plugin install omni-core@omni-ai-framework --scope project`(모든 프로젝트는 `--scope user`).
- 업데이트: `git -C ~/omni-ai-framework pull` 후 새 세션 또는 `/reload-plugins`. 로컬 폴더 마켓플레이스는 원본 폴더를 바로 읽으므로 `claude plugin update`는 "nothing to update"라고 답합니다. 클라우드용 복사본은 `vendor-plugins.py`를 다시 실행해 커밋합니다.
- Omni Agent Terminal의 HTML 미리보기에 쓰는 `diagram` 스킬 설치는 [앱 README](../apps/agent-terminal/README.md#그림-스킬-설치-omni-core-플러그인의-diagram)에 단계별로 있습니다.

### 조직 전체 강제 적용

관리자가 각 머신의 같은 경로에 저장소를 배포하고, managed settings(claude.ai 관리 콘솔, MDM, `managed-settings.json`)에 다음을 넣으면 모든 머신에 강제 적용됩니다.

```json
{
  "extraKnownMarketplaces": {
    "omni-ai-framework": {
      "source": { "source": "directory", "path": "/opt/omni-ai-framework/claude-code" }
    }
  },
  "enabledPlugins": {
    "omni-core@omni-ai-framework": true,
    "omni-guardrails@omni-ai-framework": true,
    "omni-pipeline@omni-ai-framework": true,
    "superpowers@omni-ai-framework": true,
    "playwright-cli@omni-ai-framework": true
  }
}
```

## 사용

| 무엇 | 호출 |
| --- | --- |
| 큰 변경을 팀장으로 이끌기 (인터뷰 → SPEC → 구현 → 리뷰) | `/omni-pipeline:develop <요청>` 또는 `claude --agent omni-pipeline:lead` |
| SPEC 구현 맡기기 | `/omni-pipeline:build <SPEC 경로>` |
| SPEC 기준 리뷰 | `/omni-pipeline:spec-check <SPEC 경로> <브랜치>` |
| 검증 | `/omni-core:test` (작업 후 자동 사용) |
| 새 스킬 만들기 | `/omni-core:skill-maker <설명>` |
| 작업 참고 그림 | "결제 흐름을 그림으로 보여줘", "이 워크플로우 한눈에" (Claude가 자동 사용, `/omni-core:diagram`로도 호출) |
| Jira 정리 | "jira-manager로 내 이슈 상태 정리해줘" (omni-jira를 켠 경우) |
| 아이디어 구체화 | `/superpowers:brainstorming` |
| 버그 원인 추적 | `/superpowers:systematic-debugging` |
| TDD | `/superpowers:test-driven-development` |
| 브라우저 테스트 | `/playwright-cli:playwright-cli` 또는 "playwright-cli로 이 페이지 테스트해줘" |

vendoring한 경우 네임스페이스 없이 `/develop`처럼 호출합니다.

## 확장

- **모든 프로젝트 공통** 스킬 → `plugins/omni-core/skills/<이름>/SKILL.md` 추가 후 `plugin.json`의 `version` 올리기. 이미 설치한 곳은 버전이 바뀌어야 새 내용을 받으므로, 플러그인 파일을 바꾸면 항상 버전을 올리고 `python3 .github/scripts/check-plugin-versions.py --update`로 기록합니다(빠뜨리면 CI가 실패).
- **특정 프로젝트 전용** 스킬 → 그 프로젝트의 `.claude/skills/`
- 새 영역(예: 프런트엔드 전용)이 커지면 `plugins/omni-<domain>/`로 플러그인을 분리하고 `.claude-plugin/marketplace.json`에 항목 추가
- **외부 플러그인 추가**: `marketplace.json`에 `url`(저장소 전체) 또는 `git-subdir`(하위 폴더) 소스로 항목을 추가하고 반드시 `sha`를 고정합니다. `description`에 출처와 라이선스를 적고, 템플릿 `enabledPlugins`에 넣을지 정합니다.

변경 후 반드시 (`claude-code/`에서 실행):

```bash
python3 scripts/validate.py   # 스킬/에이전트 규칙 + claude plugin validate --strict
tests/test-hooks.sh           # 가드레일 회귀 테스트
tests/test-jira-guard.sh      # Jira 담당자 훅 회귀 테스트
```

## 라이선스

MIT
