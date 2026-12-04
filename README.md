<div align="center">

<br>

<img src="docs/assets/wordmark.png" alt="DEEPSEEK-BOT" width="70%">

<br>
<br>

<img src="docs/assets/poster.jpg" alt="DEEPSEEK-BOT, an agent that remembers: a blue twin-tailed girl with a whale hairclip and a whale laptop, a plush whale on her shoulder, on black with blue pixel blocks" width="480">

<br>
<br>

**The agentic memory &amp; gateway for DeepSeek Harness. Install once, then just type `dsh`.**

[![CI](https://img.shields.io/github/actions/workflow/status/rlaope/deepseek-bot/ci.yml?branch=master&color=3fb950&labelColor=black&logo=github&label=CI&style=flat-square)](https://github.com/rlaope/deepseek-bot/actions/workflows/ci.yml)
[![GitHub Stars](https://img.shields.io/github/stars/rlaope/deepseek-bot?color=e3b341&labelColor=black&style=flat-square)](https://github.com/rlaope/deepseek-bot/stargazers)
[![Node](https://img.shields.io/badge/node-22%2B-4D6BFE?labelColor=black&logo=nodedotjs&logoColor=white&style=flat-square)](docs/setup.md)
[![License](https://img.shields.io/github/license/rlaope/deepseek-bot?color=white&labelColor=black&style=flat-square)](LICENSE)

**deepseek-bot** is a plugin for DeepSeek Harness.<br>
One always-on agent that remembers across conversations, in your terminal, Slack, Discord and Telegram.<br>
Its commands run in a sandbox, and anything destructive waits for a yes in the conversation.

</div>

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/rlaope/deepseek-bot/master/install.sh | bash
dsh
```

[Messengers, the model provider and other options →](docs/setup.md)

A desktop window with a companion, once the above is installed: `cd ~/.deepbot/desktop && pnpm install && pnpm start` ([more](desktop/README.md))

<br>

## What you get

- **An agent in your terminal.**<br>
  `dsh` is a fullscreen terminal: answers stream in, tool calls show with their diffs.<br>
  It writes docx, xlsx and pptx, reads links with a headless browser, looks at images, and uses MCP tools.

- **Memory that survives and evolves.**<br>
  Every conversation is a durable session that survives restarts, with optional idle/daily auto-resets and pre-reset memory flushes.<br>
  Persona (`SOUL.md`), semantic facts (`USER.md`, `MEMORY.md` with non-destructive supersession), daily episodic notes (`memory/YYYY-MM-DD.md`),<br>
  sleep-time `/dream` consolidation (spilling over-budget topic clusters into `memory/topic-*.md`), and an incremental entity-boosted recall index<br>
  come into each turn. Recall stays inside its own channel; not found is an answer.

- **Where people already talk.**<br>
  Slack, Discord and Telegram: mention it and it answers in the thread, 👀 then progress then the end mark.<br>
  Direct slash commands (`/new`, `/model`, `/think`, `/status`, `/memory`, `/recall`, `/skills`, `/s:<name>`, `/compact`, `/dream`, `/watches`, `/help`) work across chat and `dsh` (with bundled starter skills in `.dsh/skills/`);<br>
  `stop` ends a turn, `usage` shows tokens, `be quiet` mutes it with a 🫡 until it is named again.<br>
  Opt-in inbound debouncing, proactive `HEARTBEAT.md` checks, authenticated loopback webhooks (`POST /hooks/<id>`), and voice-note transcription.

- **Approvals in the conversation.**<br>
  A command that deletes or overwrites waits for the person who asked: Allow or Deny, in place.

- **Contained.**<br>
  Commands run under a Seatbelt sandbox that writes only its own workspace and cannot read tokens or credentials.<br>
  Text that tries to give it orders is flagged before the model sees it.

- **DeepSeek's own API by default.**<br>
  A key the harness already has is used as it is. OpenGateway or another OpenAI-compatible endpoint is an option.

<br>

## dsh

**Just type `dsh`, and the agent remembers.**

Live `dsh` TUI output: editing a file with inline diffs, inspecting `/memory` budgets, checking cache hit ratio in `/stats`, and filtering pinned `/sessions`.

<p align="center">
  <img src="docs/dsh-demo.gif" alt="dsh terminal UI showing live file edit diffs, /memory budgets, /stats cache-hit dashboard, and /sessions picker with pinned conversations, framed with pixel-art DeepSeek whale mascots" width="900">
</p>

> [!TIP]
> Sponsored by [OpenGateway](https://opengateway.ai/), an OpenAI-compatible gateway that puts many model providers behind one API.
> An option, never a requirement.

<br>

## Others

[Setup](docs/setup.md) · [How it works](docs/how-it-works.md) · [Limitations](docs/limitations.md) · [Specification](SPEC.md) · [Plan](PLAN.md) · [Changelog](CHANGELOG.md)

<details>
<summary><b>Install options</b></summary>

It needs macOS with Node.js 22+, the DeepSeek Harness app and a DeepSeek API key; none is asked for if the
harness already has one. When the app is missing, the installer offers to download it from DeepSeek's own server,
checked against the build's published hash. Running the line again updates; so does `dsh update`.

```sh
dsh gateway setup      # connect Slack, Telegram or Discord: ↑↓ and Enter
dsh gateway status     # is it up, and where it found its key
```

Without a terminal: [installing without a terminal](docs/setup.md#installing-without-a-terminal).

</details>

<details>
<summary><b>Messengers</b></summary>

| Messenger | Verified |
| --- | --- |
| Slack | used live |
| Discord | against mocked APIs only |
| Telegram | against mocked APIs only |

On Telegram and Discord anyone who finds the bot can message it: list who may with
`dsh gateway setup telegram --users <your id>`.

</details>

<details>
<summary><b>What's verified</b></summary>

The unit suites run in CI against fakes; scenarios against a real model run by hand, or daily once
`service/install-scenarios.sh` schedules them; Slack and the terminal are in live use.
What is not verified is listed item by item in [PLAN.md](PLAN.md#unverified).

- macOS only: on Windows the terminal runs by hand, but the installer, services and sandbox are not ported.
- The sandbox is a policy boundary, not a separate OS user; an MCP server runs outside it, so add only ones you trust.
- DeepSeek Harness is a release candidate and this project leans on its internals: pin your version.

</details>

<details>
<summary><b>For contributors and agents</b></summary>

[Working rules](AGENTS.md) · [Vocabulary](CONTEXT.md)

</details>

## License

[MIT](LICENSE). deepseek-bot is an independent project, not affiliated with or endorsed by DeepSeek.
The DeepSeek name and logo belong to their owner.
