#!/bin/bash
# agy owns its Keychain login. Tern's background daemon may live outside
# the desktop session; in that case relay only ACP, not the shell environment.
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin AGY_CLI_DISABLE_AUTO_UPDATE=1 SSH_TTY=''
unset AGY_CLI_FORCE_FILE_TOKEN_STORAGE

run_agy() {
  "$1" acp --agent bridge --gemini-dir "$2" --ide-mcp-port "$3" --include-default-customizations=false
}

if [[ $1 != --serve && $(launchctl managername) == Aqua ]]; then
  run_agy "$@"
  exit
fi

domain="gui/$(id -u)"
base="$(getconf DARWIN_USER_TEMP_DIR)omp-agy."
if [[ $1 == --serve ]]; then
  dir=$2
  [[ $dir == "$base"???????? && ${dir##*.} =~ ^[[:alnum:]]{8}$ ]] || exit 2
  service="$domain/local.omp.agy.${dir##*.}"
  # The job owns shutdown even if OMP exits without waiting for its child.
  trap 'launchctl bootout "$service"' EXIT
  exec 3<"$dir/in" 4>"$dir/out"
  rm "$dir/in" "$dir/out" "$dir/job.plist"
  rmdir "$dir"
  cd -- "$3"
  shift 3
  run_agy "$@" <&3 >&4
  exit
fi

dir=$(mktemp -d "${base}XXXXXXXX")
label="local.omp.agy.${dir##*.}"
cleanup() {
  trap - EXIT INT TERM HUP
  if [[ -n ${sender:-} ]]; then kill "$sender" 2>/dev/null || true; fi
  if [[ -n ${receiver:-} ]]; then kill "$receiver" 2>/dev/null || true; fi
  # Before the handshake the launcher still owns the job and its pipes.
  if [[ -d $dir ]]; then
    if [[ ${loaded:-} == yes ]]; then launchctl bootout "$domain/$label"; fi
    rm -f "$dir/in" "$dir/out" "$dir/job.plist"
    rmdir "$dir"
  fi
}
trap cleanup EXIT
trap 'exit 0' INT TERM HUP
mkfifo -m 600 "$dir/in" "$dir/out"
# Pass arguments as data: working directories can contain shell and XML syntax.
jq -n --arg label "$label" --args \
  '{Label: $label, LimitLoadToSessionType: "Aqua", ProgramArguments: $ARGS.positional}' \
  -- /bin/bash "$0" --serve "$dir" "$PWD" "$@" | plutil -convert xml1 -o "$dir/job.plist" -
launchctl bootstrap "$domain" "$dir/job.plist"
loaded=yes
launchctl kickstart "$domain/$label"
exec 3<&0
cat <&3 > "$dir/in" & sender=$!
cat "$dir/out" & receiver=$!
wait "$receiver"
unset receiver
