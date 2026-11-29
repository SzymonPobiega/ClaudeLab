#!/usr/bin/env bash
# Runs inside the "claude" tmux session. Starts Claude Code and restarts it (with --continue) when it exits.
set -uo pipefail
cd "${CL_WORKDIR:-/workspace}"

STATE="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
PROJECT_KEY="$(pwd | sed 's#[^A-Za-z0-9]#-#g')"
has_history() { compgen -G "$STATE/projects/$PROJECT_KEY/*.jsonl" >/dev/null; }

while true; do
  args=(--dangerously-skip-permissions --name "${CL_SESSION}")
  [ -n "${CL_MODEL:-}" ] && args+=(--model "$CL_MODEL")
  [ "${CL_REMOTE_CONTROL:-1}" = "1" ] && args+=(--remote-control "${CL_SESSION}")
  [ -f /etc/cl-system-prompt.md ] && args+=(--append-system-prompt "$(cat /etc/cl-system-prompt.md)")

  if has_history; then
    args+=(--continue)
  elif [ -n "${CL_INITIAL_PROMPT:-}" ] && [ ! -f "$STATE/.cl-initial-prompt-sent" ]; then
    touch "$STATE/.cl-initial-prompt-sent"
    args+=("$CL_INITIAL_PROMPT")
  fi

  claude "${args[@]}"
  code=$?
  echo
  echo "Claude exited with code $code. Press Enter to restart it, or Ctrl-C for a shell."
  trap 'exec bash -l' INT
  read -r || exec bash -l
  trap - INT
done
