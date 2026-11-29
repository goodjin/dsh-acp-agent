# @goodjin2/dsh-acp-agent

[English](README.md) | [中文](README.zh.md)

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin that connects external coding agents to DSH's native session interface. Supports Claude, Cursor, and Qoder.

> **Change (2026-11-29):** Codex now lives in its own plugin (it talks HTTP directly), so this
> repo no longer ships a Codex dialect, the `acp-codex` preset row, or the Codex quota route.
> The historical measurements below that mention Codex are kept as history.
>
> **Change (2026-11-29):** The GLM (ZCode) and MiniMax model rows moved to their own plugins
> (`dsh-zcode` / `dsh-minimax`). One provider can only have one adapter, so installing both
> sides registers it twice: this repo's `acp-zcode` / `acp-minimax` preset rows, their two
> quota rows, both model clients and both quota pills are gone. Use those repos for those two
> providers; the historical measurements below are kept as history.

> **Developing or debugging this plugin?** The host contract (preset declaration rows,
> client rows, quota routes, the ACP agent framework) is defined by the official DeepSeek
> Harness documentation. A complete offline Chinese mirror lives at
> [`../docs/official/README.md`](../docs/official/README.md) (with a task-oriented
> navigation table); the online version is at
> <https://deepseek-harness.github.io/deepseek-harness/>.

## What it does

**Host side** (loads in the DSH process):

- **ACP agent framework** — transports (stdio, WebSocket), per-agent dialects, frame projection, terminal & file sub-protocols
- **Preset dispatch** — registers external agents as DSH presets, takes over sessions, routes turns, handles model switching
- **Quota endpoints** — host-side Claude quota route (credentials never leave the host process)
- **Roster filter** — hides marked presets from the new-session picker
- **Mermaid asset** — serves the Mermaid rendering runtime on demand

**Browser side** (`./client` entry, auto-loaded by DSH Web via the `dsh.client` declaration):

- **Quota pills** — the Claude (and DeepSeek account) pills under the composer, polling the host routes
- **Model visibility panel** — settings section to hide providers and models from the pickers
- **Model label** — the composer's model chip
- **Switch feedback** — handover notice and switch progress bar when the conversation moves to a new session
- **Turn recovery** — the expand button for interrupted no-text turns; resend for requests that never entered the transcript
- **ACP process view** — data projection for external agent turns
  (`acpProcessSegment` on assistant steps). The `assistant-step` shadowing wrapper
  was removed on both sides (2026-11-13): the native AssistantNodeView declares
  child seats (`conversation.chat.reasoning.body`,
  `conversation.chat.message.images`), and a shadowing wrap cannot legally render
  it — renderSlot checks the wrapping entry's children table and the native seats
  cannot be re-declared. ACP segment rendering will return via a legal seat
  (e.g. registering into `conversation.chat.reasoning.body`).

## GLM (ZCode) and MiniMax: moved out of this repo

Both model clients (credential reading, upstream calls, model lists, quota and daily
check-in) now live in their own plugins, `dsh-zcode` and `dsh-minimax` — see those repos for
where the key comes from and how it is refreshed. This repo no longer contains any code or
route that points at those two providers; install those plugins instead of this repo's old
rows.

## When a row doesn't mount: the self-report seam

A module that cannot be imported takes its whole row down with it, and it cannot report that
itself. So this package ships one leaf module (`./health`, row `acp-agent-health`) that
imports nothing from the package — it still loads and speaks while everything else is broken.

After boot it prints one line naming what is missing and why:

```
acp-agent health: 10/11 行已挂载；未挂载 1 行 — acp-agent-claude-quota（Claude 额度接口）：SyntaxError: TypeScript parameter property is not supported in strip-only mode
```

and serves the same ledger as JSON at `GET /acp-agent/health`:
`{ ok, mounted, total, disabled, rows: [{ id, what, status, detail }] }`. `status` is one of
`mounted`, `failed` (module never imported, or `apply` threw), `pending` (waiting on injected
services), `absent` (the composed row never reached the loader tree) or `disabled` (turned off
on purpose — not a failure). No tokens or credentials are in that payload.

The same line is appended, timestamped, to `$DSH_HOME/logs/acp-agent-health.log` — one line
per boot. That file is the point of the exercise: the desktop app hands the host's stderr to
nobody, so after an incident this is what you can read without rerunning anything.

Why it exists: on 2026-11-03 a constructor parameter property made every row importing it
fail under DSH's strip-only TypeScript loader (that file was the MiniMax client, which moved
to `dsh-minimax` together with its model row). The host half and
the browser half vanished together with nothing visible in any log; the cause was only found
by probing whether a quota route existed. Two gates now stand in front of that: the audit row
above, and `tests/entry-loadability.spec.ts`, which imports every host entry with a real
`node` (no transform) before a change can ship.

## Hiding providers and models (API-key side only)

Settings → **Hide providers and models** (`acp-agent-model-block`, the row below "acp-agent").
It lists the providers the host can route with an API key — the pi-ai set plus DeepSeek's own
key provider — and nothing else: the ACP / WorkBuddy / Qoder rows register adapters,
never configurable providers, so they are not listed here and keep using their own sections.
The account-login entry (`deepseek-account`) is left out too: it has no key to hide and is
turned off by logging out.

Hiding does two separate things, and only the pair is worth anything:

* **Not shown.** The host wraps `llm.listProviders`, `llm.listConfigurableProviders` and
  `llm.listModels`, so a hidden provider or model disappears from the composer seat, the
  `/model` popup, the role/subagent model pickers and the Settings → Models provider cards.
* **Not callable.** DSH does not validate the model on the send path (`requireModel` is only
  reached from `selectModel`), so hiding alone would still send. The host also wraps
  `llm.prepareCall` — the one point every model call passes — and refuses there with
  `Blocked on this machine: … Settings → Hide providers and models`. The turn ends with that
  message and an `UNKNOWN` code label next to it (the turn/end payload carries no UI language,
  which is why the message names the way back in both Chinese and English).

The list lives on the host at `${DSH_HOME}/model-block/blocked.json` (written atomically), so it
survives a browser switch. Toggling applies immediately: the catalog snapshot is re-published,
`prepareCall` reads the new list on the next step. A file that cannot be read degrades to
**nothing hidden** — never to an empty catalog — and the panel shows a red line saying so; a file
that parses but carries neither list (say a hand edit that left `{}`) hides nothing either and is
reported as a yellow "part of the list could not be understood" line, not as a clean empty list.
The panel's status bar also names a wrap that is not in place (`missing:<method>`,
`overridden:<method>`) instead of pretending it works.

Restoring: untick it, or **Restore all** in the panel — both take effect at once. Deleting that
file also works, but the send gate keeps an in-memory snapshot: a deletion reaches it at the next
disk read (opening this settings page, pressing **Reload**, or restarting), with no extra file
watching on purpose.
Hiding a provider does not clear the per-model choices underneath it, so lifting the provider
gives you back exactly the model-level list you had. Individual models hidden while their
provider stays listed keep showing up as *rows* on the Settings → Models cards (that list is
config-layer, not the model catalog); the hiding is visible in the pickers, the subagent tools
and the send gate.

## 0.3.0 — what moved out

Generic conversation-area UI moved to [`@goodjin2/dsh-chat-area`](https://github.com/acp-agent/dsh-chat-area)
in 2026-11: the answer card, the conversation file cards, the Mermaid renderer and
its host route, and the short session-ID bar. This package keeps the ACP side and
no longer exports `./mermaid-asset` — if your profile still lists
`@goodjin2/dsh-acp-agent/mermaid-asset`, replace it with
`@goodjin2/dsh-chat-area/mermaid-asset` (or drop it; chat-area's own bundle patch
declares it).

Browser layering: neither package wraps `assistant-step` anymore (2026-11-13).
The native renderer declares child seats, and a shadowing wrap cannot legally
re-declare them (`already declared`) nor render without them
(`SlotOwnershipError` on the native's first `renderSlot` call). The old layering
(chat-area `-50`, this package `-40` fallback) is gone with the wraps.

## Install

Straight from GitHub (no build step, no build approval — the repo ships the compiled
host and browser artifacts):

```sh
dsh plugin --profile web add github:goodjin/dsh-acp-agent
```

Or from GitHub Packages:

```sh
# Set up auth (one-time)
echo "//npm.pkg.github.com/:_authToken=YOUR_GITHUB_TOKEN" >> ~/.npmrc
echo "@goodjin:registry=https://npm.pkg.github.com" >> ~/.npmrc

dsh plugin --profile web add @goodjin2/dsh-acp-agent
```

Or add to your profile's `package.json`:

```json
{
  "dependencies": { "@goodjin2/dsh-acp-agent": "^0.1.0" }
}
```

Then add the agent presets you want to your profile's `cordis.patch.yml`. This repo ships its own `cordis.patch.yml` with the two agent preset rows (claude / cursor), the browser-half roster row (`acp-agent-client`, a bare package-name row — DSH only treats rows named exactly that way as client entries), the host-side `roster-filter` / `claude-quota` mounts (moved here from the threadharbor umbrella in 2026-11), and the `health` self-report row. See the [installation guide](https://github.com/goodjin/acp-agent/blob/main/docs/install-plugins.zh.md) for details.

## Requirements

- DSH ≥ 0.2.1-rc.2
- Node ≥ 22.19 (or ≥ 24)
- For GLM / MiniMax: install `dsh-zcode` / `dsh-minimax` (not shipped here)

## Publish

The package ships the compiled artifacts (`lib/src/**` for the host half, `lib/client.js`
for the browser half), so a source install needs no build step. After changing the
sources, run `pnpm build` and commit the artifacts; `pnpm check` verifies that the
committed artifacts still match the sources.

```sh
gh auth refresh -h github.com -s write:packages
NODE_AUTH_TOKEN=$(gh auth token) npm publish --registry https://npm.pkg.github.com
```

## License

MIT

## Qoder 国际版

新增独立模型预置（DSH 执行工具），在设置的「Qoder 国际版账号」中浏览器授权。国内版 ACP 预置保留。模型清单登录后由宿主从 Qoder 国际版拉取，选择器以那份为准；真实授权回合尚待验证。详见 [拆解、协议与验证边界](docs/agent-acp/qoder-global.md)。


## Version anchor tags

This repo participates in the container's DSH version-correspondence mechanism: every
plugin repo carries tags named `dsh-<dsh版本>` (e.g. `dsh-0.2.2-rc.1`), each an annotated
tag recording the dsh version it was verified against, the check result, and the date.
The tag is the immutable "known-good coordinate" of that dsh version — a snapshot of
`main` taken the moment the whole-plugin row check went green on every installed host.

- **Why tags instead of releases**: the desktop app reads this checkout by path and the
  web install pulls `repo#ref` — a git tag is already the furthest installable form, so
  no npm publish or GitHub Release is needed.
- **Rollback**: `scripts/pin-to-dsh.sh 0.2.2-rc.1` (from the container) checks out the
  tag in every repo at once; `scripts/check-host-rows.mjs --report` shows which repos are
  on the anchor for the running dsh version.
- **Do not move or delete a `dsh-*` tag**; it is a rollback coordinate. A follow-up fix on
  the same dsh version adds a `-p2` (then `-p3`) suffixed tag instead.
- New tags are cut after each dsh upgrade, as step 4 of the upgrade runbook — see the
  container's `AGENTS.md` for the full flow.
