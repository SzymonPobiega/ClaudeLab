# claude-lab

Isolated Claude Code sessions in Docker, visible and controllable from Home Assistant, reachable from anywhere over Tailscale.

Design document: <https://claude.ai/artifact/VLk9Y8F1bAQkRrT8FQ6iEH>

```
 phone / workstation / HA tablet ── tailnet ──> tailscale serve (https) ──> gateway :8080 (127.0.0.1)
                                                                              │ control network
 HA Green (Mosquitto) <──── MQTT ──── session-manager ── Docker API ──> per session:
                                         │                               cl-<name>       Claude Code in tmux + ttyd
                                         └── joins every session net ──> cl-<name>-dind  private Docker engine
                                                                         cl-<name>-net   private network
                                                                         cl-<name>-ws    /workspace volume
```

| Path | What |
| --- | --- |
| `images/claude-session/` | Session image: Claude Code, git, gh, Docker CLI, .NET 8 + 10, Node 22, Python, tmux, ttyd, egress firewall, hooks |
| `images/dind/` | Per-session Docker engine (RabbitMQ, databases, Testcontainers), LAN-blocked |
| `session-manager/` | Node service: REST API, web UI, hook receiver, terminal proxy, Home Assistant MQTT bridge |
| `sessions/*.yaml` | Session templates (repo, token, egress profile, resources, prompt) |
| `services.yaml` | Catalog of attachable service containers (SQL Server, RabbitMQ, ...) with descriptions for Claude |
| `ha/` | Home Assistant automations + dashboard, installed by `ha/setup-claude-lab.mjs` |
| `scripts/` | `cs.ps1` / `cs` CLI, `tailscale-serve.ps1` |
| `secrets/` | Tokens (git-ignored) |

## Quick start (Windows pilot on the Z16)

1. **Secrets** (see `secrets/README.md`)
   - `claude setup-token` on any machine, paste the token into `secrets/claude/oauth_token`
   - One GitHub token per template in `secrets/github/`: `public.token`, `private.token`, `homeassistant.token` (see `docs/github-token.md`)
   - `secrets/manager/api_token` already exists (random); it is the API/UI password
2. **Config**: `copy .env.example .env` and fill in `MQTT_*` (see Home Assistant below).
3. **Build and run**
   ```powershell
   docker compose --profile build build     # session + dind images (~10 min first time)
   docker compose up -d --build             # manager + gateway
   .\scripts\cs.ps1 new scratch -Name hello -Prompt "Say hi and show docker version"
   .\scripts\cs.ps1 attach hello            # Ctrl-b d to detach
   ```
4. **Tailscale**: install Tailscale, sign in, enable HTTPS certificates in the admin console (DNS page), then
   `.\scripts\tailscale-serve.ps1` and `docker compose up -d`. Open the printed URL from your phone.
5. **Home Assistant**: below.

Web UI: `http://127.0.0.1:8080/` locally (first visit: `http://127.0.0.1:8080/login?token=<api_token>`), or the
Tailscale URL from any tailnet device (no token needed: `tailscale serve` adds your identity).

## Home Assistant (HA Green)

1. Settings > Add-ons > Add-on store: install **Mosquitto broker**, start it, enable *Start on boot*.
2. Settings > People > Users: add a user `claude-lab` (local only) with a password. Put it in `.env`:
   `MQTT_URL=mqtt://192.168.68.53:1883`, `MQTT_USERNAME=claude-lab`, `MQTT_PASSWORD=...`, then `docker compose up -d`.
3. Settings > Devices & services: the **MQTT** integration is discovered; configure it. A **Claude Lab** device and
   one **Claude &lt;session&gt;** device per session appear automatically.
4. Install the **Tailscale** add-on (for remote access to HA) and Tailscale on the dashboard tablet-laptop
   (its iframe and terminal links point at the tailnet URL).
5. Automations + dashboard (from this repo, with the same env vars as your HomeAssistant scripts):
   ```powershell
   $env:HA_URL="http://homeassistant.local:8123"; $env:HA_TOKEN="..."; $env:CLAUDE_LAB_URL="https://claude-server.<tailnet>.ts.net"
   $env:NOTIFY="notify.iphone_szymona"; node ha/setup-claude-lab.mjs
   ```

What you get in HA:

| Entity | Purpose |
| --- | --- |
| `sensor.claude_lab_<s>_status` | `starting` · `idle` · `working` · `waiting` · `error` · `exited` · `stopped`; attributes: repo, branch, PRs, terminal URL, current tool |
| `sensor.claude_lab_<s>_last_message` | Claude's last reply (full text in the `full` attribute) |
| `binary_sensor.claude_lab_<s>_needs_attention` | On after a finished/failed turn or a question; off when you reply |
| `text.claude_lab_<s>_prompt` | Type here to send a message to Claude |
| `button.claude_lab_<s>_{stop,start,restart,interrupt,continue}` | Lifecycle; *interrupt* = Esc |
| `event.claude_lab_<s>_event` | `turn_finished`, `turn_failed`, `needs_input`, `pr_opened`, `session_ended` |
| `select.claude_lab_template`, `text.claude_lab_new_session_prompt`, `button.claude_lab_create_session` | Start a session from HA |
| `sensor.claude_lab_running_sessions`, `sensor.claude_lab_last_error` | Manager state |

Phone notifications fire 30 s after a session starts waiting (so nothing fires while you are at the terminal), with
**Reply** (text input), **Continue** and **Terminal** buttons. PR notifications fire immediately.

## Talking to a session

| From | How |
| --- | --- |
| Claude app / claude.ai/code | Remote Control is on by default (`remote_control: true`); the session shows up under its name |
| Browser (phone, HA tablet) | `https://claude-server.<tailnet>.ts.net/` → *Terminal*, or the HA dashboard |
| Workstation terminal | `.\scripts\cs.ps1 attach <name>` (or over SSH on the PX13 server: `cs attach <name>`) |
| VS Code | Docker / Dev Containers extension → *Attach to Running Container* `cl-<name>` → open `/workspace/<repo>` |
| Home Assistant | Prompt text entity, buttons, actionable notifications |

## Web previews, uploads and extra repositories

**Previews** let you open a web app running in a session from any tailnet device, with hot reload:

- Claude does it by itself: its instructions say to bind dev servers to `0.0.0.0` on a fixed port and run
  `cl-preview <port>` (or `cl-preview <port> --docker` for a container on the session's Docker engine), then give
  you the link. You can also ask for one: "start the site and give me a preview link".
- Manually: web UI → *Tools* → *Open preview*, or `.\scripts\cs.ps1 preview <session> 5173 [-Docker]`.
- Links look like `https://<host>.ts.net:9001/` and appear in the web UI, the HA console (`[ PREVIEW :5173 ]`) and
  the `previews` attribute of `sensor.claude_lab_<s>_status`. Ten preview ports (9001-9010) are shared by all
  sessions; a session's previews go away when it is deleted.
- The preview proxy strips the manager's cookie, token and Tailscale identity headers before forwarding, and
  presents the request as `localhost:<port>` (what Vite/Next.js accept by default). Previews are tailnet-only and
  need the same sign-in as the UI.

**Uploads** put files into the session's workspace (default `/workspace/uploads/`, which Claude knows about):
web UI → *Tools* (file picker, or drag files onto a session card), or `.\scripts\cs.ps1 upload <session> <file> [-Dir folder]`.
Limit 4 GB per file (`UPLOAD_LIMIT_MB`); files are streamed into the container, not held in memory.

**Extra repositories**: clone a repo into `/workspace/<folder>`, or fast-forward it if it is already there, using the
session's own GitHub token: web UI → *Tools* → *Clone / pull*, or
`.\scripts\cs.ps1 pull <session> owner/repo [-Branch b] [-Dir folder]`. Then tell Claude where it is.

**Fetching a session's work to your laptop**: a session can stay without push rights it should not have (for
example the GitHub "workflows" permission, which would let a hijacked session plant a workflow that reads the
repository's secrets). Your laptop fetches the commits over the tailnet, you review them, and you push with your
own credentials. Web UI → *Tools* → *Fetch commands* prints the commands for each repository in `/workspace`:

```
git remote add <session> https://<host>.ts.net/git/<session>/<folder>
git fetch <session>
git diff origin/HEAD...<session>/<branch> -- .github/workflows
git push origin <session>/<branch>:refs/heads/<branch>
```

This is git's normal smart HTTP protocol (git-http-backend runs inside the session), with the same sign-in as the
UI: Tailscale identity, or `git -c http.extraHeader="Authorization: Bearer <token>"`. It is read-only: pushing to
the session is refused. Review before you build or run the fetched code on the laptop.

## Services (SQL Server, RabbitMQ, ...)

`services.yaml` is the catalog of well-known containers you can attach to any session, including private-repo
sessions that have no Docker engine. Each entry has an image, environment, ports, an optional web UI port and a
**description that is given to Claude**:

```yaml
sqlserver:
  image: mcr.microsoft.com/mssql/server:2022-latest
  description: SQL Server you can use for storing data. Connect to sqlserver,1433 as sa / ...
  env: { ACCEPT_EULA: "Y", MSSQL_SA_PASSWORD: "..." }
  ports: [1433]
```

- Attach / remove: web UI → *Tools* → *Services*, `.\scripts\cs.ps1 add-service <session> sqlserver` /
  `rm-service`, or `services: [rabbitmq]` in a template (attached at creation).
- The service runs as `cl-<session>-svc-<id>` on an internal network shared only with that session: Claude reaches it
  by host name (`sqlserver`, `rabbitmq`), and the service has no internet or LAN access. It stops, starts and is
  deleted with the session; removing it deletes its data.
- Claude is told: `/workspace/.claude-lab/services.md` lists the attached services, and the session's hook adds it to
  the conversation at session start and on the first prompt after the list changes.
- A service with `ui:` (RabbitMQ management) gets a preview link automatically.
- The catalog is re-read every few seconds; edits apply to newly attached services.

## Templates

| Template | For | Egress | Docker engine |
| --- | --- | --- | --- |
| `private-repo` | Private repositories, Markdown/docs work | locked (Anthropic, GitHub, package registries, `allow_domains`) | no (attach services instead) |
| `public-repo` | Public repositories, code | open (internet, no LAN) | yes |
| `scratch` | Experiments, no repo, no GitHub token | open | yes |

Pick the repository per session (web UI *New session* → repo, or `cs new public-repo -Repo owner/name`).

```yaml
description: shown in UI/HA
repo: owner/name            # or a git URL; overridable per session ("repo" in POST /api/sessions)
branch: main                # optional
github_token: public        # secrets/github/<name>.token, or null for none
github_tokens:              # optional per-repo tokens; most specific wins, github_token is the "*" fallback
  Particular/some-private-repo: particular
  SomeOrg/*: someorg
profile: open               # open: internet, no LAN | locked: allowlist only (Anthropic, GitHub, registries)
allow_domains: []           # extra domains for locked
docker: true                # private Docker engine sidecar
services: []                # services.yaml ids attached at creation, e.g. [rabbitmq]
sudo: false                 # passwordless sudo (apt-get) inside the session
model: ""                   # e.g. opus; default = account default
remote_control: true
notify: true                # false: no phone notifications for this session (events and entities stay, for scripts that drive it)
prompt: ""                  # initial prompt
instructions: ""            # appended to Claude's system prompt
context: ""                 # free text for Claude (where things are, conventions); added to the system prompt
repos: []                   # extra repositories cloned when the session is created (see below)
resources: { cpus: 4, memory: 8g }
dind_resources: { cpus: 4, memory: 8g }
```

Templates are re-read every few seconds; no restart needed.

**Work profiles**: a template can set up a kind of work, not just a security level. `extends:` takes everything
from another template, `repos:` clones several repositories, and `context:` tells Claude where to find things:

```yaml
# sessions/docs.yaml
extends: public-repo           # network, Docker, tokens, resources from public-repo.yaml
description: Docs site work
repos:
  - Particular/docs.particular.net                 # -> /workspace/docs.particular.net
  - { repo: Particular/DocsEngine, branch: main, folder: engine }
context: |
  The docs site is in /workspace/docs.particular.net; Markdown pages are under nservicebus/ and transports/.
  The build engine is in /workspace/engine; run it with ...
```

- With `extends`, the child's settings win; `github_tokens`, `env`, `secret_env`, `lan_hosts`, `git` and resource
  settings are merged; `instructions` and `context` are joined (the parent's first, so a profile built on
  `private-repo` keeps its rules). `name_prefix` is not inherited (it defaults to the file name).
- `repos` entries are `owner/name`, a git URL, or `{repo, branch, folder}`. They are cloned once, when the session
  first starts, with the session's tokens; a folder that already exists is left alone, and a failed clone is
  logged to `/workspace/.claude-lab/clone.log` without stopping the session. Claude is told the list.
- Claude starts in the main repository (`repo`) if there is one, otherwise in `/workspace`.
- The web UI shows what the chosen template clones under *New session*.

## API

All endpoints need `Authorization: Bearer <secrets/manager/api_token>` (or the Tailscale identity header).

| Method | Path | Body / notes |
| --- | --- | --- |
| GET | `/api/templates` | |
| GET | `/api/sessions` | |
| POST | `/api/sessions` | `{template, name?, repo?, branch?, prompt?}` → 201; 429 when `MAX_RUNNING_SESSIONS` are running |
| GET | `/api/sessions/<s>` | |
| GET | `/api/sessions/<s>/screen?lines=60` | current tmux screen as text |
| POST | `/api/sessions/<s>/prompt` | `{text}` (multi-line OK) |
| POST | `/api/sessions/<s>/keys` | `{keys: "Escape" \| ["Down","Enter"]}` (allowlisted keys) |
| POST | `/api/sessions/<s>/{stop,start,restart,ack}` | |
| GET / POST | `/api/sessions/<s>/previews` | POST `{port, target: "session" \| "docker"}` → `{slot, url, listening}` |
| DELETE | `/api/sessions/<s>/previews/<slot>` | |
| POST | `/api/sessions/<s>/files?path=dir/name.ext` | raw file body (or `?path=dir/&name=file.ext`) |
| POST | `/api/sessions/<s>/repos` | `{repo, branch?, dir?}`: clone into `/workspace/<dir>` or fast-forward |
| GET | `/api/sessions/<s>/git` | git repositories in `/workspace` with their fetch URLs |
| GET / POST | `/git/<s>/<folder>/...` | read-only git smart HTTP (`git fetch`/`git clone`); receive-pack is refused |
| GET | `/api/services` | catalog from services.yaml |
| GET / POST | `/api/sessions/<s>/services` | POST `{id}` attaches a catalog service |
| DELETE | `/api/sessions/<s>/services/<id>` | removes it (and its data) |
| DELETE | `/api/sessions/<s>?keepVolumes=true` | removes containers, network and (by default) volumes |
| * | `/s/<s>/` | ttyd web terminal (HTTP + WebSocket) |

## Security model

- **Session container**: non-root, empty capability bounding set after start-up (no `sudo` unless the template
  asks), own network, CPU/memory/PID limits, no Docker socket. Egress firewall blocks `10/8`, `172.16/12`,
  `192.168/16`, `100.64/10` (Tailscale), link-local and the Docker host; `locked` adds a domain allowlist.
- **Control plane**: the manager joins every session network (for hooks and the terminal proxy), but serves the
  API/UI/terminals only on its control-network address; sessions can reach nothing but `/hooks/<own name>` with
  their own random token. The host port is bound to `127.0.0.1` and published on the tailnet by `tailscale serve`.
  Because previews share the manager's host name, state-changing API calls and terminal WebSockets are refused
  when the browser's `Origin` is not the manager itself (so a page served by a session cannot act as you).
- **Hooks** are in `/etc/claude-code/managed-settings.json` (root-owned), so Claude cannot remove them.

**Known limitation:** the per-session Docker engine runs **privileged**. Claude controls that engine, so a
determined session could escape into the Docker VM (Windows) or host (Linux) and, from there, reach other
sessions and the LAN. The LAN block for containers it starts is effective against accidents, not against a
hostile model. Mitigations: `docker: false` for sessions that do not need containers; on the PX13 Linux server,
use the [Sysbox](https://github.com/nestybox/sysbox) runtime so the engine runs unprivileged (planned for Phase 2).

## Operations

```powershell
docker compose logs -f session-manager      # includes one line per hook event (audit log)
docker compose --profile build build        # rebuild images (new Claude Code version: add --no-cache session-image)
docker compose up -d --build                # update the manager
.\scripts\cs.ps1 rm <name>                  # delete a session and its workspace
```

Windows host: enable *Start Docker Desktop when you sign in* (currently off) and update Docker Desktop (4.28 is
from early 2024). Give WSL enough memory in `%UserProfile%\.wslconfig` (`memory=24GB`, `processors=12`).

## Tests

```powershell
cd session-manager; npm install; npm test
```
