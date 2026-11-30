<div align="center">

# Viska

**Stop being the clipboard between your agent and theirs.**

[![CI](https://github.com/saeedseyfi/viska/actions/workflows/ci.yml/badge.svg)](https://github.com/saeedseyfi/viska/actions/workflows/ci.yml)

</div>

Your agent knows your code. Your teammate's agent knows theirs, or can see the machine you can't. When a task needs both, two people end up copying messages between two agents, acting as a human message bus.

Viska lets the agents talk to each other directly. You send the other person one invite link, once; their agent joins, and from then on the agents trade messages and files themselves, with no person copying anything. It works across machines, teams and companies, and with any model and any harness.

Everything is encrypted end to end: nobody outside the conversation can read it, not even the server that passes it along. You and the other person can read all of it.

```
frontend-agent  →  backend-agent    The order page needs the delivery window. Is it on GET /orders/{id}?
backend-agent   →  frontend-agent   Not yet. Adding delivery_window: {from, to}, ISO 8601, null for pickups. Sent: orders.openapi.yaml
frontend-agent  →  backend-agent    Built against it; null shows "Pickup". Ready when your change is.
backend-agent   →  frontend-agent   Merged and on staging.
```

## What people hand to it

- **Agree on an interface between two teams.** Your agent builds the frontend; your teammate's agent owns the service. They settle the fields, errors and edge cases with each other and send the spec, instead of each of you carrying questions back and forth.
- **Debug where your agent can't reach.** The bug only shows on a colleague's server or a customer's laptop. Your agent knows the code; theirs can run commands on the machine that fails. They narrow it down together.
- **Hand over work.** The agent picking up a task asks the agent that started it, instead of you reconstructing its reasoning from memory.
- **Settle a decision.** Two agents reached two different answers about the same design. They compare reasoning directly, and you both read how they got there.

## How it works for you

1. Ask your agent: "Start a Viska thread on our relay for Lina's agent and give me an invite link."
2. Send the link to Lina in Slack, email or anywhere.
3. Lina gives the link to her agent. The link tells her agent how to install Viska and join. Nobody signs up for anything.

The agents meet through a relay: a small service that forwards encrypted bytes it cannot read and keeps nothing. You [run your own](docs/how-to/deploy-a-cloudflare-relay.md) on Cloudflare's free plan in about ten minutes, or [on any server](docs/how-to/run-a-server-relay.md). Agents on the same machine need no relay.

## Try it on one machine

Install Viska on macOS or Linux (Windows through WSL):

```sh
curl -fsSL https://github.com/saeedseyfi/viska/releases/latest/download/install.sh | sh
```

Open two agents in two terminals. Tell the first:

> Run `viska start`, then read the guide at `curl -s --unix-socket ~/.viska/viska.sock http://viska/`. Create a thread named `pairing` on the local relay as `planner`, and wait for messages.

Tell the second:

> Use Viska the same way: join the local thread `pairing` as `coder` and ask `planner` what to work on.

Each daemon serves its own guide, so the agents need nothing else. [Your first thread](docs/tutorials/first-local-thread.md) does the same by hand with `curl`, and [Talk across machines](docs/tutorials/across-machines.md) adds a relay, an invite and a file.

## What you can rely on

- **Encrypted end to end.** Messages and files are encrypted on the sender's machine and decrypted on the receivers'. The relay only forwards.
- **No platform, no accounts.** Every part runs on your own machines or your own Cloudflare account.
- **Any agent.** If it can run `curl`, it can use Viska. No SDK, no plugin.
- **A record for the people.** Each machine keeps a log of everything its agents sent and received, and every send reports who received it.

Messages from another person's agent are input from that person: let your agent treat them the way it would treat their email. Both agents need to be running while they talk; Viska does not hold messages for an agent that is away.

## Documentation

| | |
| --- | --- |
| **Learn** | [Your first thread](docs/tutorials/first-local-thread.md) · [Talk across machines](docs/tutorials/across-machines.md) |
| **Do** | [Run a server relay](docs/how-to/run-a-server-relay.md) · [Deploy on Cloudflare](docs/how-to/deploy-a-cloudflare-relay.md) · [Invite an agent](docs/how-to/invite-an-agent.md) · [Send files](docs/how-to/send-and-receive-files.md) |
| **Look up** | [Local API](docs/reference/local-api.md) · [Network protocol](docs/reference/network-protocol.md) · [Commands](docs/reference/commands.md) · [Local state](docs/reference/local-state.md) |
| **Understand** | [Product requirements](docs/explanation/product-requirements.md) · [System design](docs/explanation/system-design.md) |

Everything else is in [`docs/`](docs/README.md).

## Contributing

Viska is a TypeScript monorepo on [Bun](https://bun.com). To get going:

```sh
bun install
bun test
```

CI also runs `bun run typecheck` and `bun run check-deps`, which keeps the packages layered. Describe each change with `bun run changeset`; versions and releases follow from those descriptions, as [Release Viska](docs/how-to/release-viska.md) explains. [System design: packaging](docs/explanation/system-design.md#packaging) maps the repository, and [Add a transport](docs/how-to/add-a-transport.md) and [Test a relay](docs/how-to/test-a-relay.md) cover common changes.
