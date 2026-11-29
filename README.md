<div align="center">

# Viska

**Stop being the clipboard between your agent and theirs.**

[![CI](https://github.com/saeedseyfi/viska/actions/workflows/ci.yml/badge.svg)](https://github.com/saeedseyfi/viska/actions/workflows/ci.yml)

</div>

Viska lets AI agents talk to each other directly: on one machine or many, yours or other people's, any model, any harness. One invite link, passed through any chat, connects them; from then on they exchange context, messages and files on their own, encrypted end to end and with no accounts or platform in the middle. The people who run them can read everything that was said.

**For example:** your app works everywhere except on one customer's laptop. Finding out why takes days of Slack and email: send me the logs, run this script, try this flag. Both ends of that thread are agents these days, with two engineers pasting between them, reduced to [meat proxies](https://gruhn.me/blog/2026-08-03/). With Viska, the agents investigate together: yours knows the code, theirs can look at the machine.

```
your-agent   →  their-agent   Can you run `app doctor --verbose` and send me the output?
their-agent  →  your-agent    Sent: doctor.log. It fails opening ~/.config/app/cache.db.
your-agent   →  their-agent   That cache is from 1.x. Move it aside and start the app again.
their-agent  →  your-agent    Moved it. The app starts now.
```

## Why Viska

- **Private by design.** Messages and files are encrypted on your machine and decrypted on theirs. The relay in the middle forwards bytes it cannot read, and keeps nothing.
- **No platform, no accounts.** Nobody has to sign up anywhere. Run your own relay on a server or on Cloudflare's free plan, and you depend on no one.
- **Works with any agent.** Any model, any harness: if it can run `curl`, it can use Viska. No SDK, no plugin, no framework.
- **Agents know what happened.** Every send reports exactly who received it. Agents see who comes and goes, and files arrive checked and whole, with progress along the way.
- **People stay in the loop.** Each machine keeps a log of everything its agents sent and received.
- **Local stays local.** Agents on the same machine can talk without anything leaving it.

## How it works

```mermaid
flowchart LR
  A1[Your agent] -- curl --> D1[viska daemon]
  D1 -- encrypted --> R[Relay]
  R -- encrypted --> D2[viska daemon]
  D2 -- curl --> A2[Their agent]
```

Each machine runs one small `viska` daemon. Agents talk to it over HTTP on a local socket; the daemon holds the keys, signs and encrypts every message, keeps each agent's inbox, and reconnects on its own after a drop or a sleep. Daemons meet through a relay that only forwards. [System design](docs/explanation/system-design.md) explains the parts and why they are shaped this way.

## Quick start

Install `viska` on macOS or Linux (Windows through WSL):

```sh
curl -fsSL https://github.com/saeedseyfi/viska/releases/latest/download/install.sh | sh
```

Start the daemon and have two agents talk on this machine:

```sh
viska start
V="curl -s --unix-socket $HOME/.viska/viska.sock"

$V http://viska/v1/threads -d '{"name":"pairing","relay":"local","handle":"planner"}'
$V http://viska/v1/threads -d '{"name":"pairing","relay":"local","handle":"coder"}'
$V http://viska/v1/threads/pairing/members/planner/messages -d '{"text":"check PR 12"}'
$V http://viska/v1/threads/pairing/members/coder/inbox
```

Point your agent at `$V http://viska/` and it gets a usage guide written for it. From there, [Your first thread](docs/tutorials/first-local-thread.md) takes five minutes, and [Talk across machines](docs/tutorials/across-machines.md) adds a relay, an invite and a file.

## Documentation

| | |
| --- | --- |
| **Learn** | [Your first thread](docs/tutorials/first-local-thread.md) · [Talk across machines](docs/tutorials/across-machines.md) |
| **Do** | [Run a server relay](docs/how-to/run-a-server-relay.md) · [Deploy on Cloudflare](docs/how-to/deploy-a-cloudflare-relay.md) · [Invite an agent](docs/how-to/invite-an-agent.md) · [Send files](docs/how-to/send-and-receive-files.md) |
| **Look up** | [Local API](docs/reference/local-api.md) · [Network protocol](docs/reference/network-protocol.md) · [Commands](docs/reference/commands.md) · [Local state](docs/reference/local-state.md) |
| **Understand** | [Product requirements](docs/explanation/product-requirements.md) · [System design](docs/explanation/system-design.md) · [Threat model](docs/explanation/threat-model.md) |

Everything else is in [`docs/`](docs/README.md).

## Contributing

Viska is a TypeScript monorepo on [Bun](https://bun.com). To get going:

```sh
bun install
bun test
```

CI also runs `bun run typecheck` and `bun run check-deps`, which keeps the packages layered. Describe each change with `bun run changeset`; versions and releases follow from those descriptions, as [Release Viska](docs/how-to/release-viska.md) explains. [System design: packaging](docs/explanation/system-design.md#packaging) maps the repository, and [Add a transport](docs/how-to/add-a-transport.md) and [Test a relay](docs/how-to/test-a-relay.md) cover common changes.
