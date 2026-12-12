# Painel de Trabalho (Work Dashboard) for Orca

![The panel in Orca](media/cover.png)

A sidebar panel for [Orca](https://onorca.dev) that shows **what you worked on** by day, week and month:

- **Active time** of your coding agents, without double counting agents that run in parallel, compared with the previous period
- **Where the time went**, project by project (worktrees count toward their main repository)
- **Tokens and estimated cost** for Claude Code and Codex, per project and per model
- **Usage by agent** for Claude Code, Codex, Gemini CLI, Cursor CLI and **Antigravity (`agy`)**: filter activity, sessions, models and project usage by tool
- **Reported tokens**, split into input, output and cache; missing counters and partial cost estimates are labeled explicitly
- **Sessions**: title, project, branch, time and cost of each one
- **Your commits** across every repository in the folders you choose
- **Pomodoro** in the panel and in Orca's status bar, with a desktop notification at the end of each focus and break
- **To-do list**: tasks you complete show up in the period's report

A **Chats** tab lists the agent chats open in Orca's terminals, grouped by folder, so you don't have to scroll through every workspace to find the one that finished:

- A **Waiting for you** strip at the top lists every chat that needs you, with the end of the agent's reply; one click jumps straight to that chat's terminal
- **Pin folders** with the star: pinned folders come first and get a shortcut that shows only their chats. Folders start collapsed, so nothing needs scrolling
- Only folders with an open chat show up; worktrees count toward their main repository
- Filter by state or search by folder, branch or title
- **Status bar counter** ("3 waiting"): each click goes to the next chat waiting for you, oldest first. Also available as the command *Chats: go to the next chat waiting for you*
- Optional desktop notification when an agent stops and waits for you, showing the end of its reply

A third tab, **System**, is a light htop for when you need it:

- **CPU** (total and per core), **GPU** (usage, VRAM, temperature, power and which programs use it) and **memory** (apps, buffers, cache, free, swap), with a short live chart
- **Top 5 programs** by CPU or memory, processes of the same program added together
- **AI agents running now** (Claude Code, Codex and others) and what they use
- **Open ports** of your own programs, with the project each one runs from, and a warning when one accepts connections from the network
- **Disk** space, plus **network** speed and **battery** in a strip shown on every tab

It only reads while the panel is visible: CPU, memory and programs only while the System tab is open (every 3 s, configurable, with a pause button), ports every 10 s, disk every 60 s. Nothing is stored. Linux and macOS; on Windows the program and port lists aren't available yet.

Available in **English, Português (Brasil), Español and 中文（简体）**. It follows Orca's language, or you can pick one in the plugin settings.

## New in v0.8.0

- Chats tab: a *Waiting for you* strip with the end of each agent's reply, read from its terminal
- Clicking a chat focuses its own terminal pane, not just the workspace
- Pinned folders with shortcuts; folders start collapsed
- Status bar counter and a command that jump to the next chat waiting for you
- Notifications include the end of the reply. Orca asks once for the new *read terminal output* permission; without it everything else keeps working

## New in v0.7.0

- Gemini CLI session readers for legacy JSON and current JSONL, including message updates and checkpoints without counting a response twice
- Cursor CLI session metadata and JSONL transcripts; session/activity tracking remains available when its history does not include token counters
- Agent filters and summary cards, agent participation per project, token details, and explicit notices for missing tokens or prices
- Updated demo, cover and screenshots using fictional data only

| Tool | Sessions and estimated activity | Tokens | Estimated cost |
| --- | --- | --- | --- |
| Claude Code | Yes | Reported usage, including cache | Known models in the bundled Anthropic price table |
| Codex | Yes | Reported usage, including cache | Unavailable |
| Gemini CLI | Yes | Input, output, cache, thoughts and tool usage when reported | Unavailable |
| Cursor CLI | Explicit timestamps from chat metadata / JSONL | Only when the transcript explicitly includes token usage | Unavailable |
| Antigravity (`agy`) | Yes | Reported input, output and cache read tokens per step | Known Anthropic and public Gemini API models; internal/preview models fall back to unavailable |

**Cursor CLI is not the Cursor IDE integration.** The reader uses `chats/*/*/meta.json` and JSONL agent transcripts. It never opens Cursor's chat database or account credentials. Typical Cursor histories do not include tokens: the panel shows “Tokens unavailable”, rather than a zero-consumption claim. Metadata dates provide sparse activity estimates; they cannot reconstruct the duration of every turn. Plain-text transcripts without timestamps are not used to invent activity.

The agent filter applies to agent usage and its previous-period comparison. Commits, pomodoro and tasks remain period-wide because they do not identify which agent produced them. Active time is an estimate from activity records, with gaps above 10 minutes excluded; parallel agents are combined instead of adding their individual durations.

## Privacy

Everything stays on your machine. The plugin has **no network access, no analytics and no tracking**.

| What it reads | Where |
| --- | --- |
| Claude Code transcripts | `~/.claude/projects/**/*.jsonl` (read-only) |
| Codex sessions | `~/.codex/sessions/**/*.jsonl` (read-only) |
| Archived Codex sessions | `~/.codex/archived_sessions/**/*.jsonl` (read-only) |
| Gemini CLI sessions and project names | `~/.gemini/tmp/*/chats/**/*.json` and `.jsonl`, `~/.gemini/projects.json`, and project `.project_root` markers (read-only) |
| Cursor CLI session metadata and transcripts | `~/.cursor/chats/*/*/meta.json` and `~/.cursor/projects/*/agent-transcripts/**/*.jsonl` (read-only; no databases or credentials) |
| Antigravity (`agy`) transcripts and session metadata | `~/.gemini/antigravity-cli` and `~/Library/Application Support/orca/agy-sessions/*` (`brain/*/.system_generated/logs/transcript.jsonl`, `conversation_summaries.db`, `cache/conversation_metadata.json`; read-only, no credentials or OAuth tokens) |
| Antigravity (`agy`) 5h / weekly quota (optional) | Runs `agy usage --json` asynchronously in the background when enabled (`antigravityCota`, default on; cached in plugin storage for `antigravityCotaTtlMin` minutes, default 15). Disable `antigravityCota` in settings for 100% offline mode |
| Chats tab | Orca's workspace list and agent status events; on Linux, the folder each running agent process works in (`/proc/<pid>/cwd`) to drop chats that were closed. When an agent starts waiting for you, the last lines of its terminal, to show the end of its reply (kept only in the plugin's own storage) |
| Your commits | `git log` in the repositories under the folders you configure (default `~/dev`), read-only |
| System tab (only while visible) | CPU, GPU, memory, disk, network and battery counters; the name, CPU and memory of running programs; the listening ports of your own programs. Linux: `/proc`, `/sys` and `nvidia-smi`; macOS: `ps`, `lsof`, `netstat`, `pmset`, `ioreg`. A sleeping dedicated GPU is never queried, so it isn't woken up. Nothing is kept |

| What it writes | Where |
| --- | --- |
| A cache of the data above, so later reads are fast and history survives when Claude Code deletes old transcripts | `~/.cache/orca-painel/` (readable only by your user) |
| Pomodoros, tasks and settings | Orca's own storage for this plugin |

Git runs read-only: no repository locks, hooks or fsmonitor. Delete `~/.cache/orca-painel/` at any time to clear the cache.

The cost is an **estimate** from the bundled Anthropic API price table, not a bill or subscription balance. Only known models used through Claude Code contribute to this estimate. Other tools and unknown models show no price; mixed totals are labeled partial. Missing token counters are tracked separately and never converted into a claim of zero usage. The Gemini and Cursor readers cache snapshots and skip documents larger than 32 MiB; scans are bounded. Interrupted writes preserve the last valid snapshot.

## Install

From Orca: **Settings → Plugins → Add plugin**, then the Git option, with this repository's URL. Or from a terminal:

```sh
orca plugin install DiegoHonorio/orca-painel
```

Orca asks you to approve it, because it runs its own code (to read the files above).

## Settings

**Settings → Plugins → Painel de Trabalho**: language, pomodoro length, the Claude Code, Codex, Gemini CLI, Cursor CLI, Antigravity and repository folders, and your commit e-mail addresses (empty means `git config user.email`). Custom data roots and multiple accounts can be configured with comma-separated paths. Defaults: `~/.claude`, `~/.codex`, `~/.gemini`, `~/.cursor`, `~/.gemini/antigravity-cli, ~/Library/Application Support/orca/agy-sessions`.

Update a Git installation with `orca plugin update diegohonorio.painel-trabalho`. A catalog installation receives the release when the community catalog publishes it. To choose this release directly from the author's repository:

```sh
orca plugin install DiegoHonorio/orca-painel@v0.7.0
```

## Development

```sh
orca plugin validate .
orca plugin test .
orca plugin dev watch .     # loads this folder into Orca and reloads on save
```

With Node 22, run the individual parser/report tests directly with `node --experimental-strip-types tests/coleta.test.ts`. To rebuild the fictional-data demo and its self-contained, offline preview, run `node tools/demo/gerar.mjs`, then open [the portable preview](tools/demo/previa-v07.html). The earlier [inline design study](tools/demo/previa-v07.inline.html) preserves the initial two-agent proposal; the portable preview is generated from the current four-agent panel.

| Path | What it is |
| --- | --- |
| `src/worker.ts` | Plugin process: pomodoro, tasks, answers to the panel |
| `src/coleta/` | Reading Claude Code, Codex, Gemini CLI, Cursor CLI and git, plus the price table |
| `src/relatorio.ts` | Aggregation per period |
| `src/protocol.ts` | Contract between panel and worker |
| `panel/` | The panel (HTML, CSS and JS, no build step) |
| `src/sistema/` | System tab readers (CPU, memory, programs, ports, network, battery) |
| `panel/sistema.js` | System tab and network/battery strip |
| `panel/i18n.js`, `src/i18n.ts` | Translations (panel, and status bar and notifications) |
| `tools/demo/` | Demo page with made-up data, used for the screenshots |
| `tools/prints.sh` | Regenerates `media/` from the demo page (never from your real data) |

---

## Em português

Painel para o Orca que mostra no que você trabalhou por dia, semana e mês. A **v0.7.0** acompanha **Claude Code, Codex, Gemini CLI e Cursor CLI**, com filtro por ferramenta, cards de uso, participação por projeto, sessões e detalhes de tokens de entrada, saída e cache. Inclui commits, pomodoro e tarefas. A aba **Sistema** é um htop leve: CPU, GPU, memória, top 5 programas, agentes de IA rodando, portas abertas, disco, rede e bateria; só lê com o painel visível. Disponível em português, inglês, espanhol e chinês.

**Privacidade:** tudo fica na sua máquina. O plugin não acessa a rede, não envia telemetria e não lê credenciais. Lê os históricos locais das ferramentas suportadas e roda `git log` em modo só leitura. O cache fica em `~/.cache/orca-painel/`, legível só pelo seu usuário.

**Limites dos dados:** o custo é uma estimativa da tabela de API para modelos Claude conhecidos, não o valor cobrado da assinatura. Codex, Gemini e Cursor ficam com preço indisponível; o total misto informa que é parcial. O Cursor CLI fornece sessões e atividade estimada pelas datas explícitas; tokens só aparecem quando informados no JSONL, e sua ausência é mostrada como indisponível. Não há integração com o banco de dados do Cursor IDE. O filtro por IA não atribui commits, tarefas ou pomodoros a uma ferramenta.

## License

[MIT](LICENSE)
