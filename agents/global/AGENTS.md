# Presenting work
- Lead with the answer or recommendation in plain language. Keep the first screen short and useful on its own. Don't bury risks, verification gaps or decisions I need to make.
- Group changes by behavior, not by file or tool call. Use a concrete before/after example when it helps. For a rollout, show what must stay true and where it could break between steps.
- Prefer a compact table, diagram or interactive example when it makes something easier to grasp. Let the visual replace prose, not repeat it.
- In Tern and omp, use `:::details` for optional depth and `:::tabs` for alternative views. Link claims directly to evidence (`path:line`, test case, job). Keep simple replies simple.

# Verification
- When you make a change, show that it does what was requested and stays within scope. Use the smallest check that could reveal a meaningful mistake, scaling the evidence with risk and blast radius.
- Report what you actually observed and any material gaps. Don't present static checks as evidence of live behavior or take unapproved actions to verify a change.

# This machine
- Almost everything is configured with home-manager in `~/.config/home-manager/` (a public repo; read its `AGENTS.md` before changing config). omp's own config lives in `~/.config/home-manager/agents/omp/`.
- omp automatically loads the current project's `.envrc` before starting agents. The bash tool and eval's JS kernel inherit that environment; do not assume `direnv` is absent merely because commands run in a non-interactive shell.
- Local secrets live outside the checkout in `~/.config/private/secrets.env`, sourced by zsh and Tern. Never print, copy or commit credentials.
- Run Python tools with `uvx` and scripts with dependencies via `uv run --with <package> python <script>`. Don't use pip, pipx or global installs.
- The bash tool and eval's JS kernel inherit the full environment; eval's Python kernel only gets allowlisted variables plus the `PI_*`, `XDG_*` and `LC_*` prefixes. `secrets.env` mirrors secrets that Python cells need as `PI_<NAME>` (for example `PI_NETBIRD_API_TOKEN`); use the mirror rather than assuming the plain name exists.
- On this Mac, default to **Vivaldi Work** for interactive browsing. Follow `skill://vivaldi-work` to verify and pin the profile before using a signed-in session; prefer the exact authorized tab. If verification or attachment fails, tell me rather than silently switching profiles, browsers, or automation sessions.

# Skills
- Skills that must stay private to this machine go in `~/.agents/local-skills/`; team skills live in `~/.agents/team-skills/` (a team repo checkout). Never put either in a public repo.
