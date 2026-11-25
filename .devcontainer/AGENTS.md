# AGENTS.md (.devcontainer)

Guidance for humans and AI agents working on the dev container setup. There is no root `AGENTS.md` yet, so this is the
only reference. If you change any file in this directory, update this file
in the same change.

## What this is

One Docker Compose based dev container **per repo**, opened on the **main checkout** (never a linked
worktree). It provides Node 24, the `claude` CLI, `herdr`, and an `sshd` so the
host's herdr can attach to agents running inside. All git worktrees are created from inside this one container
and share its toolchain. The Node project is at the repo root. This project has
no local server, so no app port is published (only SSH).

Everything is addressed by absolute host paths that are **mounted at the same path inside the container**
(checkout, `~/.claude`, worktrees). That is deliberate: git worktree metadata, Claude settings/plugin paths
and Claude's per-project history all contain absolute paths that must be valid on both sides.

## Files

| File | Runs where / when | Purpose |
|---|---|---|
| `devcontainer.json` | read by VS Code / `devcontainer` CLI | Entry point: points at compose service `dev`, wires the lifecycle hooks, installs VS Code extensions (the `claude` CLI comes from the Dockerfile). |
| `docker-compose.yml` | Docker | Defines service `dev`: image build, startup command (sshd), env vars, ports, volumes. Project name is fixed to `log-parser`. |
| `Dockerfile` | image build | Node 24 base image plus openssh-server, herdr, gh (GitHub CLI), chromium (for whatsapp-web.js). |
| `host-prepare.sh` | **host**, before every start (`initializeCommand`) | Generates `.env`, prepares bind-mount sources and SSH/shell stashes. |
| `postCreate.sh` | container, once after creation | `npm ci`, zsh setup, git credential helper, herdr worktree directory. |
| `link-claude.sh` | container, every start | Links read-only config entries and copies `settings.json` / `plugins` from the read-only host `~/.claude` into the container's own `~/.claude`. |
| `git-identity.sh` | container, every start | Applies the host git `user.name` / `user.email` globally. |
| `up.sh` | **host**, manual | `up.sh [--session <name>]...`: starts the container, refreshes its `authorized_keys` from the host stash (the container only copies it at start), checks that SSH works, and with `--session` also saves the container as a herdr machine in that host session's own catalog (plus a container-side session and a workspace on the main checkout). Idempotent. |
| `down.sh` | **host**, manual | Removes the container and its herdr machine from every session catalog under `~/.local/state/herdr-sessions/` (`-v` also drops the `node_modules` volume). |
| `.env` | generated, gitignored | Output of `host-prepare.sh`. Never edit by hand; never commit. Sourced by shell scripts, so every value must be valid unquoted shell (no spaces). |
| `git.env` | generated, gitignored | `GIT_USER_NAME` / `GIT_USER_EMAIL` from `host-prepare.sh`, read by compose via `env_file` only. Separate from `.env` because names contain spaces, which break `. .env`. |

## Lifecycle, in order

1. **`initializeCommand` → `host-prepare.sh`** (host). Refuses to run from a linked worktree. Then:
   - creates `~/.herdr/worktrees`, `~/.claude`, and the cache stashes under
     `${XDG_CACHE_HOME:-~/.cache}/log-parser-devcontainer/{shell,ssh}`;
   - creates a stable ed25519 sshd host key in the ssh stash (once, so rebuilds don't churn `known_hosts`),
     and rewrites `authorized_keys` from `~/.ssh/*.pub` plus `ssh-add -L`;
   - computes `SSH_PORT = 20000 + cksum(workspace path) % 20000` (stable per clone);
   - snapshots `~/.zshrc` and `~/.oh-my-zsh` (minus `.git`) into the shell stash, or clears the stash when
     the host has none;
   - reads the effective git identity (`git config user.name/email`);
   - creates `~/.herdr/worktrees/<repo>` (the only worktree folder mounted);
   - writes `.env` with `WORKSPACE_DIR, WORKTREES_DIR, WORKTREES_REPO_DIR, CLAUDE_DIR, SHELL_STASH, SSH_STASH, SSH_PORT`, and `git.env` with `GIT_USER_NAME, GIT_USER_EMAIL`.
2. **Compose build/up.** `Dockerfile` builds `log-parser-devcontainer`; compose reads `.env`
   (it sits next to the compose file). The container `command` installs the sshd host key and
   `authorized_keys` from `/host-ssh` (copied so sshd's strict permission checks pass), writes
   `/etc/ssh/sshd_config.d/devcontainer.conf` (key-only auth, `AllowUsers node`, no root, and a `SetEnv` line
   passing selected env vars into SSH sessions, which don't inherit the container environment), starts
   `sshd`, then `exec sleep infinity`. `$$VAR` in the YAML is compose escaping for a shell `$VAR` expanded
   at container start.
3. **Claude CLI.** Installed globally with `npm install -g @anthropic-ai/claude-code` in the `Dockerfile` (no devcontainer feature).
   `remoteUser` is `node`.
4. **`postCreateCommand` → `postCreate.sh`** (once per container creation): chowns the `node_modules` named
   volume (created root-owned) and runs `npm ci`; if the host had a zshrc, symlinks it and the
   `oh-my-zsh` snapshot into `~` (removing the image's own `~/.oh-my-zsh` first) and `chsh` to zsh;
   sets `credential.helper store` (HTTPS credentials are asked once and live only in this container);
   points herdr's `[worktrees] directory` at `$WORKTREES_DIR` so worktrees land on the host-visible path.
5. **`postStartCommand`** (every start): `link-claude.sh` and `git-identity.sh` (details below).

## Key design points

- **Compose settings (`docker-compose.yml`)**
  - Env: `HOST_CLAUDE_DIR` (host `~/.claude` path), `WORKTREES_DIR`, and `DISABLE_AUTO_UPDATE` /
    `DISABLE_UPDATE_PROMPT` (oh-my-zsh is a snapshot). `env_file: git.env` adds `GIT_USER_NAME` /
    `GIT_USER_EMAIL`.
  - Ports: only `127.0.0.1:${SSH_PORT}:22`. This is a script project verified with Jest, so there is no app port.
  - Volumes: checkout at its host path, with `.git/hooks` mounted over it **read-only** (hooks are code the host runs;
    `host-prepare.sh` creates the directory if missing; `.git/config` stays writable, so aliases or `core.fsmonitor` set
    from the container would still run on the host); `~/.claude` at its host path, **read-only**; **only this repo's**
    worktree folder (`WORKTREES_REPO_DIR` = `~/.herdr/worktrees/<repo>`) at its host path, not the whole
    `~/.herdr/worktrees` (that holds every project's worktrees); shell
    stash → `/home/node/.host-shell`; ssh stash → `/host-ssh` (read-only); named volume `node_modules`
    mounted over `${WORKSPACE_DIR}/node_modules` so the main checkout has Linux binaries without touching
    the host's macOS ones.
- **Claude config**: the container uses its own `~/.claude`. Login (`.credentials.json`) and `~/.claude.json`
  are container-local: run `claude login` once per container; recreating logs you out. The host's
  `~/.claude` is mounted **read-only** on purpose: host hooks and settings are code the host's Claude runs,
  so the container must not be able to change them. `link-claude.sh` (an **allowlist**, because a link into a
  read-only mount breaks any entry Claude writes to) does:
  - *links* (live, read-only): `CLAUDE.md`, `keybindings.json`, `agents`, `commands`, `skills`, `hooks`,
    `output-styles`, and the host's top-level `*.sh` (e.g. the status line script);
  - *copies* (writable, merge-only `cp -u`: a newer container-side file is never overwritten, nothing is
    deleted): `settings.json` and `plugins`. Container-side changes stay in the container; host edits flow
    in when newer. Plugin files are still read from the host path (absolute paths in
    `installed_plugins.json`), so plugins installed *in the container* don't reach the host;
  - everything else (session history, **project memory**, plans, caches, ...) stays container-local and is
    lost when the container is recreated.
  A real file/dir that blocks a link is moved to `<name>.container-bak.<timestamp>`; links into the host
  dir that are no longer in the list are dropped. To share another host config entry, add it to `linked`
  (read-only use) or `copied` (Claude writes to it).
- **Git**: `git-identity.sh` sets the host's identity as the *global* container identity (repo-local config in
  the shared `.git/config` still wins). Pushes over HTTPS prompt once per container.
- **Worktrees**: created inside the container (herdr `prefix+shift+g`)
  at `$WORKTREES_DIR/<repo>/<branch-slug>`, which is inside the mounted `$WORKTREES_REPO_DIR`. `node_modules` is written into the
  host-visible checkout as **Linux binaries**: don't build or test such a worktree on the host.
- **herdr over SSH** (see "herdr sessions" below for the one-time shell setup): saved SSH machines live in ONE
  catalog shared by every local herdr session (client state, `~/.local/state/herdr/client/endpoints.json`; the docs
  describe no per-session scoping), so a plain `herdr machine add` would show the container in all of them. Instead
  there is one catalog per host session, `~/.local/state/herdr-sessions/<session>/`, selected through
  `XDG_STATE_HOME` (an undocumented but working override: tested with `herdr machine list`). `up.sh --session <name>`
  saves `ssh://node@127.0.0.1:$SSH_PORT` in that catalog with `--remote-session <name>`; a `herdr` shell function
  picks the catalog from `--session <name>`, so the normal command shows the container in the sessions you
  registered and nowhere else. A machine profile targets one *container* session, and every client attached to the
  same one sees and changes the same workspaces, so `<name>` (also the container session name) is the isolation
  boundary. herdr 0.9.0 has no `--machine` flag, so the scripts run the herdr CLI **inside the container over SSH**
  with `HERDR_SESSION=<name>`. The Dockerfile installs herdr from
  `https://herdr.dev/install.sh` (latest release) into `/usr/local/bin`.

## Commands

```bash
.devcontainer/up.sh                                   # host: start the container, check SSH (idempotent)
.devcontainer/up.sh --session <name>                  # ... and show it in host herdr session <name> (repeatable)
.devcontainer/down.sh [-v]                            # host: remove container and herdr catalogs (-v: node_modules volume)
devcontainer exec --workspace-folder . <cmd>          # run anything inside (claude, zsh, cd src && npm test)
```

Requires on the host: Docker, the `devcontainer` CLI (`npm i -g @devcontainers/cli`); optionally herdr.

## herdr sessions (one-time host setup)

Register the container in the herdr sessions that should show it: `.devcontainer/up.sh --session <name>`. Then
`herdr --session <name>` must read that session's own catalog, which needs this function in the host `~/.zshrc`
(bash-compatible apart from `local`/`[[` details; nothing else changes about how you start herdr):

```zsh
# herdr: use the machine catalog that belongs to the session named by --session (see .devcontainer/AGENTS.md)
herdr() {
  local s="" prev="" a
  for a in "$@"; do
    [[ "$prev" == --session ]] && s="$a"
    [[ "$a" == --session=* ]] && s="${a#--session=}"
    prev="$a"
  done
  local dir="$HOME/.local/state/herdr-sessions/${s:-default}"
  if [[ -d "$dir" ]]; then XDG_STATE_HOME="$dir" command herdr "$@"; else command herdr "$@"; fi
}
```

- Sessions you did not register have no catalog directory and are untouched, and so is the default catalog.
- Different `<name>`s give independent workspaces and panes in the container; the same name shares them.
- `XDG_STATE_HOME` is set only for the `herdr` process, but panes started by that session inherit it from the
  herdr server, so tools run in those panes that honour `XDG_STATE_HOME` use the session's catalog directory.
- The machine entry survives stopping the container (same SSH port and host key). After `down.sh` run
  `up.sh --session <name>` again.

## Rules for changing this directory

- `host-prepare.sh` runs on the **host** (macOS, bash 3.2 compatible code paths matter); `postCreate.sh`,
  `link-claude.sh`, `git-identity.sh` run in the container as `node`. Don't mix the two environments.
- New host-derived values: write them to `.env` in `host-prepare.sh`, consume them as `${VAR}` in compose,
  and if SSH sessions also need them add them to the `SetEnv` line. `.env` is `source`d by `up.sh` and
  `down.sh`, so a value that may contain spaces or quotes (names, free text) goes in
  `git.env`-style file read through compose `env_file`, never in `.env`.
- Keep bind mounts at identical host/container paths.
- Don't make `.git/hooks` writable without asking.
- `postCreate.sh` is not re-run on restart; anything that must happen every start goes in
  `postStartCommand`. A change to `Dockerfile`, compose or `postCreate.sh` needs a rebuild/recreate.
- `.env` is generated and gitignored; never commit it. It contains host paths and the git identity.
- No certificates are copied or configured (no CA in the image, no `NODE_EXTRA_CA_CERTS`). Behind a
  TLS-inspecting proxy the image build, `npm ci` and the `claude`/herdr installs will fail; that setup was
  removed on purpose, so don't re-add it without asking.
- The scripts must stay idempotent (`up.sh`, `link-claude.sh`, `git-identity.sh`, `postCreate.sh`'s herdr
  config edit).

## Chromium / puppeteer

`whatsapp-web.js` drives a headless browser. The Dockerfile installs `chromium` from apt and `docker-compose.yml`
sets `PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium` (read by `src/fetch-*.ts` and `src/insights-daily.ts`) and
`PUPPETEER_SKIP_DOWNLOAD=true` so `npm ci` does not download a second copy. Note: `PUPPETEER_*` is not forwarded
to SSH sessions (herdr panes); export them there if you run fetch scripts from a pane.
