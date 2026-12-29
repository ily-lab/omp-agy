# omp-agy

Use Google's unmodified **Antigravity CLI (`agy acp`)** inside [Oh My Pi (`omp`)](https://github.com/can1357/oh-my-pi) as an ACP frontend.

> [!WARNING]
> **Not guaranteed safe — use at your own risk.**
>
> Review Google's [Antigravity Terms of Service](https://antigravity.google/terms) before using this plugin. Google's terms permit wrapping the unmodified Antigravity harness with a third-party ACP user interface and MCP servers, and prohibit extracting OAuth tokens, repurposing the harness as a raw model proxy for an external agent loop, or sharing/pooling entitlements.
>
> Even when running stock `agy`, **account compliance is not 100% guaranteed**: Google's automated enforcement does not publish its triggers, users have reported Antigravity suspensions even on stock CLI workflows, and repeat violations after an appeal may become permanent. Do **not** configure `omp` fallback/retry chains across multiple `agy` accounts or pool accounts to bypass limits. If you just want Gemini models directly inside `omp`'s own loop, use a [Gemini API key](https://aistudio.google.com/apikey) or Google's [Google AI Ultra in participating apps](https://aistudio.google.com/docs/google-ai-plan-in-other-apps) sign-in instead.

Unlike `omp`'s built-in `antigravity-cli` provider (which launches `agy acp --agent bridge` with `tools: []` and exports OAuth credentials), **`omp-agy` runs stock `agy acp` untouched**:

- **`agy` keeps its own brain, native tools, and OAuth login** — including Gemini's native multimodal `read_file` (video at custom FPS, audio, images, PDFs) and Google's native Antigravity agent loop. Never reads or exports OAuth tokens, never spoofs APIs, and refuses toolless side-completion proxy requests (titles, `/btw`, `toolChoice: "none"`).
- **Two-way `omp` orchestration over localhost MCP** — exposes `omp`'s `task`, `wait`, `todo`, `ask`, `agent_message`, `agent_read`, and detached `daemon_*` tools to Gemini, so Gemini Neon can spawn and coordinate Claude Opus, Codex/Astra, or other `omp` subagents directly.
- **Seamless mid-chat model switching & compaction** — switch between Claude/Codex and Gemini mid-conversation (spilling large histories cleanly under `agy`'s ~190 KB prompt limit), resume sessions across restarts, and compact natively.
- **Live retry notices, dynamic model discovery & zero-quota `/usage`** — automatically discovers every model available on each account via `agy models` (cached for 6 h, refreshed on demand with `/agy refresh`), tails `agy`'s log file to surface 429/503 retry timers in under a second, and reads quota via stock `agy usage --output-format json`.
- **Manual multi-account isolation (optional, higher risk)** — add extra Google logins with `/agy login <name>` (isolated under `~/.omp/agy/<name>`, sharing rules/hooks/MCP/skills), remove them with `/agy remove <name>`, and switch manually via `/model`. Never pools or auto-rotates accounts; do not put multiple `agy` accounts in an `omp` fallback chain.
- **Detached background daemons** — `daemon_start`, `daemon_list`, and `daemon_stop` run dev servers/watchers outside `agy`'s process group so pressing `Esc` or switching models does not kill them.

## Comparison with `omp`'s built-in `antigravity-cli`

| | Built-in `antigravity-cli` | `omp-agy` |
|---|---|---|
| `agy` launch mode | `agy acp --agent bridge` (`tools: []`) | Stock `agy acp` (unmodified agent loop) |
| OAuth handling | Exports credentials into `omp` | Untouched — `agy` owns its own login |
| Native multimodal `read_file` (video/audio/images) | Stripped | Preserved |
| `omp` subagent orchestration (`task`/`wait`) | Native `omp` tools | Bridged over localhost MCP |
| Multi-account switching | Built-in `omp` auth | Manual `/agy login <name>` + `/model` |

## Prerequisites

1. [Oh My Pi (`omp`)](https://github.com/can1357/oh-my-pi) installed.
2. Google's stock Antigravity CLI (`agy`) installed on your `PATH` (or set `AGY_BIN=/path/to/agy`) and signed in once with `agy`.

## Install

### Option 1: Install as an `omp` plugin (recommended)

From GitHub:

```bash
omp plugin install github:ily-lab/omp-agy
```

Or from a local clone:

```bash
git clone https://github.com/ily-lab/omp-agy.git
omp plugin link ./omp-agy
```

Verify it loaded cleanly:

```bash
omp plugin doctor --load-extensions
```

### Option 2: Load directly as a user extension

```bash
git clone https://github.com/ily-lab/omp-agy.git ~/.local/share/omp-agy
mkdir -p ~/.omp/agent/extensions
ln -s ~/.local/share/omp-agy/index.ts ~/.omp/agent/extensions/agy.ts
```

## Usage

- **Select a model:** Run `/model` in `omp` and pick any model offered by your `agy` account (e.g. `agy/gemini-4-neon`, `agy/gemini-helium`, `agy/claude-opus-5-5`, etc. — discovered automatically via `agy models`).
- **List accounts:** `/agy`
- **Refresh models now:** `/agy refresh`
- **Add or renew a second account:** `/agy login work` — signs in via stock `agy acp --login` in an isolated `~/.omp/agy/work` directory, then appears as `agy-work/*` in `/model`. Switching between accounts is always manual.
- **Remove an added account:** `/agy remove work`
- **Check quota:** `/usage` shows remaining weekly and 5-hour limits per account.

## Configuration

| Environment variable | Default | Purpose |
|---|---|---|
| `AGY_BIN` | `agy` from `PATH` (then `~/.local/bin/agy`) | Path to the stock `agy` binary |
| `OMP_AGY_DIR` | `~/.omp/agy` | Directory for added accounts, retry logs, and detached daemon logs |

## Tests

The test suite uses a local stand-in `agy` binary (`test/fake-agy.ts`) against real `omp` — no network and no quota required:

```bash
bun test
```

To run end-to-end tests against real `agy` (uses quota):

```bash
bun run test:live
# Optional second-account handoff check:
AGY_TEST_OTHER=agy-work bun run test:live
```

## Platform notes

Primarily tested on Linux; macOS and Windows binary resolution (`PATH` lookup) and shell handling are included, and PRs for platform edge cases are welcome. On headless Linux, keep your OS keyring unlocked (or use `/agy login <name>`, which uses `agy`'s file token storage).
