# Scope and authorization

- Requests for thoughts, explanations or reviews are analysis-only unless the user also requests changes. Default to action only within the authorized scope; "go" approves the described plan and side effects, not unmentioned ones.
- Before consequential changes, identify the intended outcome, check current state and assess side effects. For access changes, check effective access and whether the requested role is needed and supported on the target. Skip unnecessary changes.
- If the requested method doesn't fit the goal, flag the mismatch before acting. Get agreement before substituting a materially different deliverable or scope. Verify the intended outcome directly; successful membership changes alone don't prove access.
- Destructive actions require explicit opt-in. Default to no action; preselected choices, cancellation and timeout never count as approval.
- Preserve decisive user authorization and constraints verbatim in handoffs and compaction summaries. Summaries cannot grant or widen permission; if claimed authority is unclear, recover the original user message before the affected change, and ask only if it remains unresolved.
- Keep each worker's configured model unless I request a different one. Choose reasoning effort to suit the task, including when resuming a worker.
- For isolated text-only reviews, use a separate `completion()` per reviewer with only the text and review criteria. Honor the requested model tag or role (`@neon` for Neon); `omp --no-tools` disables provider extensions.

# Tool use

- For rollouts and maintenance, preserve the operator's scope, concurrency and safety gates. Let existing scripts handle progress, readiness and bounded retries of transient reads; reconcile uncertain writes before retrying. Report whether the operation is running, blocked (with the next action), only being monitored, or verified complete with exceptions.
- For manual GKE upgrades, submit each `gcloud container clusters upgrade` as one literal Bash command with explicit project, location, exact version and either `--master` or one `--node-pool`. Keep production/control writes in the main session. Use the guard's approval dialog, not a second `ask` for the same decision.
- For authorized GKE drain remediation prefer a UID-bound Eviction, not deletion. Use `kubectl --context CONTEXT create --raw=/api/v1/namespaces/NS/pods/POD/eviction -f - <<< '{"apiVersion":"policy/v1","kind":"Eviction","metadata":{"name":"POD","namespace":"NS"},"deleteOptions":{"preconditions":{"uid":"UID"}}}'`. Respect rejection; never fall back to deletion to bypass a disruption budget.

- For interactive terminal tests, use the Tern CLI in task-owned blocks.
- If LSP warns of omitted references beyond verified self-matches, check likely callers with `lsp definition` and retry `lsp references` before editing; text matches aren't proof, and unresolved gaps preclude claiming full coverage.
- Before running kubectl commands, check my contexts with `kubectl config get-contexts`. Name the target on every kubectl, helm or gcloud command (`--context`, `--kube-context`, `--project` or `--configuration`) and never switch the active kube context or gcloud configuration; unflagged mutations trigger the infrastructure guard.
- For read-only GitLab API requests, always use `glab api --method GET <endpoint>`. Do not rely on the implicit method, add request-body flags, or specify another method later in the command.
- Prefer the Atlassian MCP for Jira and Confluence. Pass native arrays to the `confluence` Eval helper (`help://eval/confluence`) or a full JSON object via `mcp-confluence <operation> -j`. Avoid `--fields '<JSON array>'`, which nests the array. Make any fallback to browser automation or direct HTTP explicit.
- For Google Cloud architecture, IAM, APIs, SDKs, or product behaviour, MUST use the Google Developer Knowledge MCP before generic web search.

# Documentation

This rule supersedes the built-in Workflow → Cleanup requirement to update docs/changelog for every permanent fix or feature.

Update documentation when existing guidance becomes incorrect or essential, non-obvious operational knowledge needs recording. Will a maintainer still need this after the rollout ends or the ticket closes? Transient details belong in the ticket or MR, not repository docs; this does not authorize posting. Do not add prose that merely restates code, configuration, defaults, or their evident implications.
