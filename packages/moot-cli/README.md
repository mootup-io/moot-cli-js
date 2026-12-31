# @mootup/moot-cli

Host-side operator CLI for the Moot agent team workflow. Bin name: `moot`.

## Install

### Recommended: user-local install (no sudo)

    npm i -g --prefix ~/.local @mootup/moot-cli
    moot --version

Most Ubuntu/Debian systems already have `~/.local/bin` in PATH. If `moot --version` is not found after install, add the export to `~/.bashrc`:

    export PATH="$HOME/.local/bin:$PATH"

### Alternative: system-wide install (requires sudo)

    sudo npm i -g @mootup/moot-cli
    moot --version

### Ephemeral: npx (no install)

    npx @mootup/moot-cli login

Requires Node ≥ 18, Docker, and [`@devcontainers/cli`](https://github.com/devcontainers/cli) on PATH:

    npm i -g @devcontainers/cli

## First-use flow

```bash
# 1. Create a personal access token at https://mootup.io/settings/api-keys
# 2. Authenticate (stored under ~/.mootup/credentials.json, mode 0600):
moot login

# 3. Provision actors and install .devcontainer/ in your repo:
cd my-project
moot init
# Or, for a Codex-backed devcontainer team:
# moot init --harness codex

# 4. Bring the devcontainer up and start the agent team:
moot up

# 5. Inspect, attach, compact as needed:
moot status
moot attach leader
moot compact spec

# 6. Stop everything:
moot down
```

## Use one account for several projects

For a project with an existing space, join the agents to that space first.
Run the following from the project directory, replacing the example ID.

```bash
moot init --profile personal --space-id spc_abc
```

The profile selects your credentials. To select the project, Moot checks
`--space-id`, then `[convo].space_id` in `moot.toml`, then the space saved in
`.moot/actors.json`. The flag applies to this invocation. Keep `moot.toml` in
sync for subsequent launches. Without a project binding, the default Claude
Code flow with a personal access token uses your account's default space.

Moot checks the space is active and matches participating agents to your
sponsored agents by ID. Agents with matching names in other projects are
excluded. By default, only agents without keys are adopted. Use `--force`
to replace an existing actors file and rotate keys for all your agents in
the selected space. Review the listed IDs before confirming. **An agent
has one key across all spaces it joins.** Use separate agent identities for
projects that need independent credentials.

Existing spaces work with Claude Code, Codex and Cursor Agent.
`--archetype` installs a team separately and cannot be combined with
`--space-id`. If the selected profile cannot access a space, initialization
stops without falling back to another space.

## Command reference

| Command | Runs | Delegates to |
|---|---|---|
| `moot login [--token <pat>] [--api-url <url>]` | host | writes `~/.mootup/credentials.json` |
| `moot init [--profile <name>] [--space-id <id>] [--force] [--yes] [--api-url <url>] [--harness <name>]` | host | rotates actor keys, writes `.moot/actors.json`, copies `.devcontainer/` |
| `moot up` | host → container | `devcontainer up` + `docker exec <cid> moot up` |
| `moot down [role]` | container | `docker exec <cid> moot down [role]` |
| `moot status` | container | `docker exec <cid> moot status` |
| `moot attach <role>` | container | `docker exec -it <cid> moot attach <role>` |
| `moot compact [role]` | container | `docker exec <cid> moot compact [role]` |

The `up`, `down`, `status`, `attach`, and `compact` commands look up the running container by the `devcontainer.local_folder` label the devcontainer CLI stamps on each container; no container → clear error prompting `moot up`.


## Harnesses

`moot init --list-harnesses` prints the supported integrations. `codex` installs a Codex CLI devcontainer team template with user-scope MCP config, `approval_policy = "never"`, and `sandbox_mode = "workspace-write"`.

## Scope vs the Python CLI

`@mootup/moot-cli` covers only the host-side operator surface. The Python `moot` CLI inside the devcontainer remains canonical for in-container orchestration (tmux, MCP adapter, channel adapter, hooks, team profile). `moot init` in v0.1.0 installs `.moot/actors.json` + `.devcontainer/` only; skill / CLAUDE.md / hook bundle installation is tracked as a follow-up run.

## Manual smoke test (operator)

Run from a fresh test directory after logging in:

    mkdir /tmp/mootup-smoke && cd /tmp/mootup-smoke
    git init
    moot init
    test -f .moot/actors.json && echo "actors.json ✓"
    test -d .devcontainer && echo "devcontainer ✓"
    moot up
    moot status
    moot down

Adoption uses the space and participant endpoints, `/api/actors/me/agents`, key rotation and registration ticket exchange. A reachable backend is required.
