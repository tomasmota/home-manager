#!/bin/bash
# Exercise the installed adapter with synthetic inputs, no live OMP profile or MCP.
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd -P)
config="$HOME/.omp/agent/config.yml"
omp="$HOME/.local/bin/omp"
model=$(yq -er '.task.agentModelOverrides.optimizer' "$config")
if [[ $model != antigravity-cli/* ]]; then
  echo 'The optimizer must be assigned an antigravity-cli model for this check.' >&2
  exit 1
fi
extension=${1:-$(yq -r '.extensions[] | select(test("/agy-native[.]ts$"))' "$config")}
[[ -f $extension ]] || { echo 'No installed native Antigravity extension.' >&2; exit 1; }
agy=${PI_AGY_PATH:-$(command -v agy)}
root=$(mktemp -d "${TMPDIR:-/tmp}/omp-agy-check.XXXXXXXX")
trap 'rm -rf -- "$root"' EXIT
agent="$root/home/.omp/agent"
mkdir -p "$agent/agents" "$root/work & files"
cp "$here/agents/optimizer.md" "$agent/agents/"
printf 'providers:\n  antigravity-cli:\n    auth: none\n' > "$agent/models.yml"
jq -n --arg extension "$extension" --arg model "$model" \
  '{extensions: [$extension], retry: {enabled: false}, task: {crossInstance: false, agentModelOverrides: {optimizer: $model}}}' > "$agent/config.yml"
cd "$root/work & files"
run() {
  env -i HOME="$root/home" USER="$USER" TMPDIR="${TMPDIR:-/tmp}" PATH=/usr/bin:/bin:/usr/sbin:/sbin \
    LANG=en_US.UTF-8 TERM=dumb NO_COLOR=1 PI_AGY_PATH="$agy" OMP_SKIP_SETUP=1 PI_NO_TITLE=1 \
    "$omp" -p --mode json --no-session --offline --no-context-files --no-rules --no-skills --model "$model" "$@" </dev/null > "$root/events" || {
      jq -r 'select(.type == "message_end" and .message.stopReason == "error") | .message.errorMessage' "$root/events" >&2
      exit 1
    }
}

marker=$(uuidgen)
printf '%s\n' "$marker" > marker.txt
run --tools read --system-prompt 'Only use the provided read tool on the named file.' \
  'Use read exactly once on marker.txt in the current folder. Reply with the first line verbatim, nothing else.'
jq -se --arg marker "$marker" '
  any(.[]; .type == "tool_execution_end" and .toolName == "read" and .isError != true) and
  any(.[]; .type == "message_end" and .message.provider == "antigravity-cli" and .message.stopReason == "stop" and
    any(.message.content[]; .type == "text" and (.text | contains($marker))))' "$root/events" >/dev/null ||
  { echo 'OMP did not read and return the test marker.' >&2; exit 1; }
if ! grep -q 'authMethod=gcp' "$root/home/.omp/antigravity-cli/gemini/native/antigravity-cli/log/"acp-*.log; then
  echo 'Could not verify Google Cloud login in the isolated agy log.' >&2
  exit 1
fi
echo 'Enterprise login and OMP read passed.'

marker=$(uuidgen)
printf '%s\ndef intersect(left, right): return [x for x in left if x in list(right)]\n' "$marker" > sample.txt
run --wait-async --tools task,wait,read --system-prompt 'Delegate via task to the optimizer, then wait. Do not read the file yourself.' \
  'Spawn exactly one optimizer. Ask it to read only sample.txt with read, return its first line verbatim and recommend how to improve the membership test on line 2. Wait for it and reply with the first line alone.'
jq -se --arg marker "$marker" --arg model "$model" '
  ([.[] | select(.type == "tool_execution_start") | .toolName] | all(. == "task" or . == "wait")) and
  any(.[]; .type == "tool_execution_start" and .toolName == "task" and .args.tasks[0].agent == "optimizer") and
  any(.[] | select(.type == "message_end") | .message.content[]? | select(.type == "text") | .text;
    contains("agent=\"optimizer\"") and contains("model=\"\($model)\"") and contains("status=\"completed\"") and contains($marker))' \
  "$root/events" >/dev/null ||
  { echo 'No completed optimizer result with the expected model and marker.' >&2; exit 1; }
echo "Restricted optimizer passed ($model)."
