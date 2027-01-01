# Oh My Pi (omp)

Mac-only: `default.nix` owns native omp configuration, including the installed
files and extensions. Shared user instructions and public skills are locally
owned alongside it in `../global/` and `../skills/`.

Install the [official binary](https://github.com/can1357/oh-my-pi#install) with `curl -fsSL https://omp.sh/install | sh -s -- --binary` into `~/.local/bin`. Run `omp update` there, then the [Antigravity check](#antigravity-cli) and start a fresh process. Only configuration changes need `sudo darwin-rebuild switch --flake .#macbook`.

## Ownership

- `default.nix` `policy` is reapplied to `~/.omp/agent/config.yml` on every
  switch. `preferences` only seed missing keys (`merge-config.sh`, which holds
  omp's `config.yml.lock` while merging); the live `config.yml` is
  authoritative, so change `preferences` only to alter fresh-machine defaults.
- Model roles, fallback chains and per-agent model overrides are runtime-owned:
  set them with `/model`, `/agents` or `omp config set`; Nix never writes them.
- `~/.omp/agent/mcp.json` is a writable 0600 copy, reset on every switch.
- Skills use standard shared `~/.agents/skills` discovery. Only private
  `~/.agents/local-skills` and `~/.agents/team-skills` need extra directories;
  neither is copied into this public repo.

## Context files

The `agents` discovery provider loads `~/.agents/AGENTS.md` at user scope.
Native `~/.omp/agent/AGENTS.md` has higher priority and would shadow it, so the
module deliberately installs no native user context file.
Native `~/.omp/agent/RULES.md` supplies always-apply scope/authorization and tool-use rules; shared `AGENTS.md` holds machine context and skill ownership guidance.
Discovery semantics: `docs/context-files.md` in the [upstream omp repository](https://github.com/can1357/oh-my-pi).

## Skills

[`handoff-custom`](../skills/handoff-custom/SKILL.md) starts fresh native omp
sessions, separate from omp's built-in same-session handoff. Interactive terminal
testing follows the [native rules](RULES.md).

[`tern-ui`](../skills/tern-ui/SKILL.md) builds task-specific live panes with a
file-backed wait relay and confirmed direct actions; it needs no omp extension.

In native Tern chats, [work links](work-links.ts) pin the first clear Jira key and related GitLab MRs above the prompt, refreshing while visible. `/work` edits this conversation’s links, `/work clear` removes them, and **Draft Jira update** adds text to the prompt without posting.

In native Tern chats, [`/circle`](aside.ts) toggles **Circle back** above the composer. Use `/circle #N` to find an original list item by number or `/circle <phrase>` to search the chat locally, even after compaction, without an extra model call. **Reference** adds only the selected passage to your unsent draft. `/circle kept` shows saved items and `/circle undo` restores the last hidden item.

`/long-running [topic or workspace]` uses [`long-running`](../skills/long-running/SKILL.md)
for ongoing file-backed context and proactive local updates. A topic-local
`.omp/RULES.md` restores the protocol on new/reset sessions; briefs remain
user-owned background, not a progress ledger.

No switch is needed for skill edits: fresh processes discover them, and existing
sessions can use `/reload-plugins` (which also reconnects MCP servers). Check
discovery without a model call with `omp read skill://<name>`.

## Harness review

`/harness-review [time range, project, session or harness area]` reviews configuration coherence and observed use of instructions, roles/agents, skills and capabilities; use a fresh session, with the last seven days across projects as the default.
[`commands/harness-review.md`](commands/harness-review.md) is linked at `~/.omp/agent/commands/harness-review.md`; scheduling is external, unattended runs stop at the assessment, and implementation or publication requires explicit approval.

Session selection screens every eligible case before combining an outcome-independent coverage baseline with targeted deep dives.

## Credentials

OAuth and TypeSafe credentials live in omp's own `~/.omp/agent/agent.db`:

```sh
omp login anthropic      # or /login inside a session
omp login openai-codex
omp login typesafe       # optional judge role
```

Inco reads `INCO_API_KEY` from `secrets.env`.

DeepSeek is built in: set `DEEPSEEK_API_KEY` in `secrets.env` and select
`deepseek/deepseek-flash:high`. Keep its catalog pricing rather than adding flat
costs in `models.yml`, so peak/off-peak estimates remain automatic.

### Antigravity CLI

- Sign in with `agy` (Google Cloud for Enterprise). The [extension](agy-native.ts) uses that login for `auth: none`; saved omp OAuth credentials still take precedence. Start a fresh conversation in a new process after changing accounts.
- Keep the Mac signed in. Background Tern sessions [launch only agy](agy-login.sh) in the desktop login session so it can use Keychain. No credentials are exported.
- After an update, run `agents/omp/agy-smoke.sh` from the checkout. It spends Enterprise quota on a file read and a restricted optimizer task in a temporary profile. The adapter uses internal APIs until [upstream Enterprise support](https://github.com/can1357/oh-my-pi/issues/21992) lands.

## Inco models

`default.nix` declares the Inco provider and its model metadata. The provider's
`apiKey` is the environment variable name `INCO_API_KEY`, never a credential.
Declaring models does not select a default or change roles.

Home Manager generates `~/.omp/agent/models.yml` from this declaration. To
activate only that generated file without a privileged rebuild, run from this
checkout:

```sh
models_path=$(nix build --no-link --print-out-paths \
  '.#darwinConfigurations.macbook.config.home-manager.users.tomas.home.file.".omp/agent/models.yml".source')
ln -sfn "$models_path" "$HOME/.omp/agent/models.yml"
```

This uses the same generated Nix store file as Home Manager's normal link
activation; it does not modify `config.yml`, defaults, roles or credentials.
Start a fresh omp process to load the models. `omp models --json` lists the live
catalog without making a generation request.

## Google Developer Knowledge MCP

`mcp.json` registers Google's hosted documentation server through the local
`google-developer-knowledge.mjs` bridge. It exposes documentation tools only; it
does not manage cloud resources.
See [Google's setup documentation](https://developers.google.com/knowledge/mcp).

The bridge uses **user ADC** (`authorized_user` only) from
`~/.config/gcloud/application_default_credentials.json`, not an API key or omp's
model-provider credentials. It ignores workspace `GOOGLE_APPLICATION_CREDENTIALS`
and `CLOUDSDK_CONFIG` overrides so other cloud environments cannot break it.
The private file `~/.omp/agent/google-developer-knowledge-project` fixes the
project for `X-Goog-User-Project`; the ADC quota project is not used. That project
must have `developerknowledge.googleapis.com` enabled, and its name stays outside
the public repository and the Nix store.

For a fresh workstation:

```sh
gcloud auth application-default login
printf '%s\n' PROJECT_ID > "$HOME/.omp/agent/google-developer-knowledge-project"
gcloud services enable developerknowledge.googleapis.com --project=PROJECT_ID
```

Tokens stay in memory; no credentials are copied into the repository, Nix store,
or omp credential database. After editing the config, use `/mcp reload`, then
`/mcp test google-developer-knowledge`. After a change to ADC or the fixed
project, use `/mcp reconnect google-developer-knowledge` to read the files again.

## Briefs

`brief/` gives a session fixed, user-owned higher-level context: a linked Jira
epic fetched through the Jira MCP, free-form notes, or both. The epic is
additional background, never implicitly the session's current work item.

- `brief new KEY [-j EPIC] [-m TEXT]` creates one in `$XDG_DATA_HOME/briefs/`;
  the link is `jira: EPIC` front matter. `brief --help` lists `edit`, `ls`,
  `done`, `restore`, `rm` and `prune`. Each loaded brief shows the agent its
  file: agents edit it only when asked and may suggest durable additions,
  corrections or removals, never progress or current-task details. A brief whose
  front matter breaks stays loaded; the agent sees the error instead of its notes.
- `/brief KEY` replaces the selection; `/brief add KEY` attaches another,
  `/brief remove KEY` detaches one and `/brief off` unloads all. Omit KEY for a
  picker. `omp --brief KEY1,KEY2` loads several at startup; the session records
  their order (resume restores them, `/new` keeps them). Every main-agent turn
  re-reads their files into the end of the system prompt; subagents receive none.
  The status line shows all loaded keys after `` (Nerd Font bookmark).
- `brief bind KEY` sets this repo's default (stored in local Git config,
  including subdirectories); `brief bind` shows it and `brief unbind` removes it.
  Nothing is committed. An explicit `--brief` or saved session choice takes
  precedence; `/brief off` stays off across resume and `/new`.
- The `handoff-custom` launcher accepts `--brief KEY1,KEY2`, validates every
  brief before opening a pane and passes the selection to the successor.
  Continuations carry the briefs shown in the parent's prompt; otherwise the
  successor uses its repo default unless the user selects briefs explicitly.

## Infrastructure guard

- [`guard.ts`](guard.ts) checks cloud and infrastructure commands in `bash` and `eval` with your normal credentials. It is not a sandbox and cannot reliably detect arbitrary code or SDK calls.
- Destructive operations and context switches in production or control, and organization-wide GCP changes, are blocked. Workers can run ordinary, explicitly targeted non-production changes but cannot approve guarded calls or use automatic review.
- Named GKE upgrades and single ordinary pod replacements in dev, playground and the cluster mapped by the local `ai` context need no prompt. The AI exemption is cluster-specific, not project-wide.
- Explicit playground inventory and quoted Bash command arrays use the same policy for main and workers. For playground `get-credentials`, use a fail-fast subshell with `export KUBECONFIG="$dir/new.config"; test ! -e "$KUBECONFIG"` before fetching. Switching the shared context still requires approval.
- In prod/control, the main agent can request approval for one GKE step or a rollout of the listed pools, one at a time after readiness checks. Optional remediation covers one verified eviction, never a raw deletion. A new user prompt, turn end, `/guard on`, session navigation or four hours ends the grant.
- In the interactive main session, `openai-codex/gpt-6.3-astra` (medium) reviews the command, location, guard reason, intent and recent requests. A **read-only** verdict can clear unfamiliar cloud lookups for this call only if the whole call is inspectable and contains no detected changes. **Looks good** can clear recognized non-destructive changes with explicit, known targets.
- **Looks good** lists **Approve once** first, but preselects it only for recognized non-destructive work. Deletions, opaque commands, rollout grants and other verdicts default to **Reject**. Cancellation and timeout never approve. Use **View full script** to inspect long commands; if review is unavailable, you must inspect them before approving.
- `/guard on` is the default. `/guard off` is an explicit session override for non-production IaC and destructive changes. Unknown or implicit targets and context switches stay guarded.
- Private decisions: `jq 'select(.prompted)' "${XDG_STATE_HOME:-$HOME/.local/state}"/omp/guard/decisions-*.jsonl`. The first decision each UTC day keeps the latest 90 dates; match `sessionId` and `toolCallId` (or `parentToolCallId` for nested calls) to `archive.calls({project: "*", subagents: true})` for context. No commands or chat are copied, and decisions never grant future permissions.
- `default.nix` uses native `bash.patterns` denies for organization-wide GCP changes (organizations, folders, org-policies, billing, VPC-SC), project/repository deletion, credential loss and force-pushing main/master; other tools remain `yolo`.

Regression checks with Node 24 and `shfmt` on `PATH`: `node --test agents/omp/guard*.test.mjs`.

## Session reference

[`session-id.ts`](session-id.ts) makes `/sid` or `Alt+Shift+S` copy the saved transcript's absolute path. Use it with `await archive.transcript("<copied-path>")` in Eval, `omp render "<copied-path>" --plain` or `omp --resume "<copied-path>"`.

## MCP context

`mcp.json` excludes Chrome performance and memory tools at discovery and uses [Atlassian v2's deferred tool catalog](https://support.atlassian.com/atlassian-ai-gateway/docs/supported-tools/).
For deferred Atlassian operations, use `discover` and its indicated `executeRead`, `executeWrite` or `executeDestructive` tool; fetch `getContentFormatGuide` this way before authoring rich content.

## Android access with Tern

Tern is the omp interface on Mac and Android. See the
[Tern guide](../../darwin/tern/README.md) for shared live sessions over Tailscale,
service management and limitations.
