#!/usr/bin/env bash
# claude-lab session entrypoint. Runs as root only long enough to set the firewall and fix
# ownership, then drops to the unprivileged "claude" user for everything else.
set -euo pipefail

log() { echo "[cl-entrypoint] $*"; }

: "${CL_SESSION:?CL_SESSION is required}"
CL_PROFILE="${CL_PROFILE:-open}"
CL_REPO="${CL_REPO:-}"
CL_BRANCH="${CL_BRANCH:-}"
CL_SUDO="${CL_SUDO:-0}"
CL_REPOS="${CL_REPOS:-}"   # extra repositories from the template, one "repo|branch|folder" per line
CL_CONTEXT="${CL_CONTEXT:-}"

repo_dir_name() { local r="${1%.git}"; echo "${r##*/}"; }
if [ -n "$CL_REPO" ]; then
  export CL_WORKDIR="/workspace/$(repo_dir_name "$CL_REPO")"
elif [ -n "$CL_REPOS" ]; then
  export CL_WORKDIR="/workspace"   # several repositories and no main one: start where all of them are visible
else
  export CL_WORKDIR="/workspace/${CL_SESSION}"
fi

# 1. Firewall (needs NET_ADMIN; dropped from the bounding set below).
/usr/local/sbin/cl-firewall "$CL_PROFILE"

# 2. Optional passwordless sudo (e.g. for apt-get). Network capabilities are still dropped.
if [ "$CL_SUDO" = "1" ]; then
  echo "claude ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/claude && chmod 0440 /etc/sudoers.d/claude
else
  rm -f /etc/sudoers.d/claude
fi

# 3. Session facts for the hook script and the shell (no secrets except the hook token).
cat > /etc/cl-session.env <<EOF
CL_SESSION=${CL_SESSION}
CL_MANAGER_URL=${CL_MANAGER_URL:-http://session-manager:8080}
CL_HOOK_TOKEN=${CL_HOOK_TOKEN:-}
CL_WORKDIR=${CL_WORKDIR}
EOF
chmod 0644 /etc/cl-session.env

# 4. Session system prompt: tells Claude where it is and how to deliver work.
if [ -n "${DOCKER_HOST:-}" ]; then
  DOCKER_LINE="- A private Docker engine is available (DOCKER_HOST=${DOCKER_HOST}); use it freely for databases, brokers (RabbitMQ, SQL Server, PostgreSQL, ...) and Testcontainers. Published ports are reachable at host \"docker\", not localhost."
else
  DOCKER_LINE="- There is no Docker engine in this session."
fi
REPOS_LINE=""
if [ -n "$CL_REPOS" ]; then
  REPOS_LINE="- Repositories cloned for this session (when it was created; pull them yourself if you need newer commits):"
  while IFS='|' read -r r b f; do
    [ -n "$r" ] && REPOS_LINE="${REPOS_LINE}
  - /workspace/${f}: ${r}${b:+ (branch ${b})}"
  done <<< "$CL_REPOS"
  REPOS_LINE="${REPOS_LINE}
  If one of them is missing, its clone failed: see /workspace/.claude-lab/clone.log."
fi
CONTEXT_BLOCK=""
[ -n "$CL_CONTEXT" ] && CONTEXT_BLOCK="
Context for this session, from the user:
${CL_CONTEXT}"
cat > /etc/cl-system-prompt.md <<EOF
You are running inside an isolated claude-lab session container named "${CL_SESSION}".
- You have full control of this container; permission prompts are disabled. The container has no access to the home LAN.
${DOCKER_LINE}
- Work in ${CL_WORKDIR}. Do not push to the default branch. Push to a branch named "claude/${CL_SESSION}/<topic>" and open a pull request with "gh pr create" when the work is ready.
- The user is not at this machine; they reach you from a browser or phone. When you start a web app or dev server they should look at:
  1. Bind it to 0.0.0.0 (not localhost) on a fixed port, and make it fail rather than silently move to another port if that one is taken (e.g. Vite: --host 0.0.0.0 --port 5173 --strictPort). Run it in the background so you stay responsive.
  2. Check with "curl -s localhost:<port>" that your app (not another server) answers on that port.
  3. Run "cl-preview <port>" and give the user the URL it prints; it also shows the page title it found there.
  For a port published by a container on the Docker engine, use "cl-preview <port> --docker". "cl-preview --list" shows open previews. Hot reload works through previews.
- Files the user uploads land in /workspace/uploads/ unless they say otherwise. The user can also clone extra repositories into /workspace/<folder>.
- The user can attach service containers (e.g. SQL Server, RabbitMQ) to this session. Attached services and how to use them are described in /workspace/.claude-lab/services.md; you are also told when that list changes.
${REPOS_LINE}
${CL_EXTRA_INSTRUCTIONS:-}
${CONTEXT_BLOCK}
EOF
chmod 0644 /etc/cl-system-prompt.md

# 5. Ownership of volumes (fresh named volumes are root-owned).
chown claude:claude /workspace "$CLAUDE_CONFIG_DIR" 2>/dev/null || true

# 6. Seed Claude Code config so the first start skips onboarding and trust dialogs.
CFG="$CLAUDE_CONFIG_DIR/.claude.json"
if [ ! -s "$CFG" ]; then
  jq -n --arg dir "$CL_WORKDIR" '{
      hasCompletedOnboarding: true,
      bypassPermissionsModeAccepted: true,
      autoUpdates: false,
      projects: { ($dir): { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } }
    }' > "$CFG"
  chown claude:claude "$CFG"
fi

# 7. Drop privileges for everything that follows.
if [ "$CL_SUDO" = "1" ]; then
  DROP=(setpriv --reuid=claude --regid=claude --init-groups --bounding-set=-net_admin,-net_raw,-sys_admin --inh-caps=-all)
else
  DROP=(setpriv --reuid=claude --regid=claude --init-groups --bounding-set=-all --inh-caps=-all --no-new-privs)
fi
as_claude() { env HOME=/home/claude USER=claude "${DROP[@]}" "$@"; }

# 8. Git identity, GitHub auth and first clone (as claude).
as_claude bash -euo pipefail -c '
  cd /home/claude
  # Commit identity. Default: the private noreply address of the GitHub token owner (<id>+<login>@users.noreply.github.com),
  # so commits are credited to them. Never use <name>@users.noreply.github.com: that belongs to the GitHub user <name>.
  # The legacy default claude-lab@users.noreply.github.com belongs to a stranger and is ignored.
  email="${CL_GIT_EMAIL:-}"; gname="${CL_GIT_NAME:-}"
  [ "$email" = "claude-lab@users.noreply.github.com" ] && email=""
  if [ -z "$email" ] && [ -n "${GH_TOKEN:-}" ]; then
    id="$(gh api user --jq .id 2>/dev/null || true)"; login="$(gh api user --jq .login 2>/dev/null || true)"
    if [ -n "$id" ] && [ -n "$login" ]; then email="${id}+${login}@users.noreply.github.com"; gname="${gname:-$login}"; fi
  fi
  [ -z "$email" ] && email="claude-lab@${CL_SESSION}.invalid"   # .invalid is reserved: no account can ever own it
  git config --global user.name  "${gname:-claude-lab ($CL_SESSION)}"
  git config --global user.email "$email"
  echo "[cl-entrypoint] git identity: ${gname:-claude-lab ($CL_SESSION)} <$email>"
  git config --global init.defaultBranch main
  git config --global --add safe.directory "*"
  # git asks cl-git-credential, which picks the token per repository (see cl-gh-token).
  git config --global --unset-all credential.https://github.com.helper || true
  if [ -n "${GH_TOKEN:-}${CL_GH_TOKENS:-}" ]; then
    git config --global --add credential.https://github.com.helper ""
    git config --global --add credential.https://github.com.helper "!/usr/local/bin/cl-git-credential"
    git config --global credential.https://github.com.useHttpPath true
  fi
  if [ -n "${CL_REPO:-}" ] && [ ! -d "$CL_WORKDIR/.git" ]; then
    echo "[cl-entrypoint] cloning $CL_REPO into $CL_WORKDIR"
    case "$CL_REPO" in
      http*|git@*) url="$CL_REPO" ;;
      *)           url="https://github.com/$CL_REPO.git" ;;
    esac
    git clone ${CL_BRANCH:+--branch "$CL_BRANCH"} "$url" "$CL_WORKDIR"
  fi
  # Extra repositories: cloned once (a folder that already exists is left alone). A failure is logged, not fatal.
  if [ -n "${CL_REPOS:-}" ]; then
    mkdir -p /workspace/.claude-lab
    while IFS="|" read -r r b f; do
      [ -n "$r" ] || continue
      d="/workspace/$f"
      [ -e "$d" ] && continue
      case "$r" in http*|git@*) u="$r" ;; *) u="https://github.com/$r.git" ;; esac
      echo "[cl-entrypoint] cloning $r into $d"
      if ! GIT_TERMINAL_PROMPT=0 git clone ${b:+--branch "$b"} "$u" "$d" >/tmp/clone.out 2>&1; then
        { echo "$(date -Is) clone of $r into $d failed:"; tail -5 /tmp/clone.out; } | tee -a /workspace/.claude-lab/clone.log
        rm -rf "$d"
      fi
    done <<< "$CL_REPOS"
  fi
  mkdir -p "$CL_WORKDIR"
'

# 9. Claude runs in tmux; ttyd (PID 1 child) serves that tmux over HTTP on 7681.
as_claude tmux new-session -d -s claude -c "$CL_WORKDIR" /usr/local/bin/cl-start-claude || true
log "session ${CL_SESSION} ready (profile=${CL_PROFILE}, workdir=${CL_WORKDIR})"
exec env HOME=/home/claude USER=claude "${DROP[@]}" \
  ttyd --port 7681 --writable --base-path "/s/${CL_SESSION}" \
       -t titleFixed="claude: ${CL_SESSION}" -t fontSize=14 \
       tmux new-session -A -s claude -c "$CL_WORKDIR" /usr/local/bin/cl-start-claude
