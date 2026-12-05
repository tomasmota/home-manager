# Verification
- When you make a change, show that it does what was requested and stays within scope. Use the smallest check that could reveal a meaningful mistake, scaling the evidence with risk and blast radius.
- Report what you actually observed and any material gaps. Don't present static checks as evidence of live behavior or take unapproved actions to verify a change.

# This machine
- Almost everything is configured with home-manager in `~/.config/home-manager/` (a public repo; read its `AGENTS.md` before changing config). omp's own config lives in `~/.config/home-manager/agents/omp/`.
- omp automatically loads the current project's `.envrc` before starting agents. The bash tool and eval's JS kernel inherit that environment; do not assume `direnv` is absent merely because commands run in a non-interactive shell.
- Local secrets live in the gitignored `~/.config/home-manager/secrets.env`, sourced by zsh. Never print, copy or commit credentials.
- The bash tool and eval's JS kernel inherit the full environment; eval's Python kernel only gets allowlisted variables plus the `PI_*`, `XDG_*` and `LC_*` prefixes. `secrets.env` mirrors secrets that Python cells need as `PI_<NAME>` (for example `PI_NETBIRD_API_TOKEN`); use the mirror rather than assuming the plain name exists.
- On this Mac, use my **Work** profile in **Vivaldi** by default for interactive browsing. Verify the profile before using a signed-in session. If you can’t access it, tell me rather than silently switching to another profile, browser, or automation session.

# Skills
- Skills that must stay private to this machine go in `~/.agents/local-skills/`; team skills live in `~/.agents/team-skills/` (a team repo checkout). Never put either in a public repo.
