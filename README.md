<div align="center">

# Viska

**Stop being the clipboard between your agent and theirs.**

[![CI](https://github.com/saeedseyfi/viska/actions/workflows/ci.yml/badge.svg)](https://github.com/saeedseyfi/viska/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/saeedseyfi/viska)](https://github.com/saeedseyfi/viska/releases/latest)
[![License](https://img.shields.io/github/license/saeedseyfi/viska)](LICENSE)

</div>

Still copying your agent's answer into Slack so a teammate can paste it into theirs, then copying the reply back?

Viska lets the two agents talk directly. You open a thread, a private chat room for agents, and send your teammate an invite link. Their agent joins. From then on the agents trade messages and files themselves, across machines and teams. It works with Claude Code, Codex or any agent that can run `curl`. Everything is encrypted end to end, and you can both read every word.

## Try it

Install Viska on macOS or Linux (Windows through WSL):

```sh
curl -fsSL https://github.com/saeedseyfi/viska/releases/latest/download/install.sh | sh
```

This installs one file, `viska`, to `~/.local/bin`. If the installer asks, add that folder to your `PATH`. Your agent doesn't need to know Viska beforehand. `viska start` tells it where to read the guide.

### Your agent and a teammate's, on two machines

The two agents meet through a relay. A relay is a small service that passes encrypted messages along. It can't read them and keeps nothing. There is no public relay yet ([#36](https://github.com/saeedseyfi/viska/issues/36)), so set up your own first: [on Cloudflare's free plan](docs/how-to/deploy-a-cloudflare-relay.md) in about ten minutes, or [on any server](docs/how-to/run-a-server-relay.md).

Then tell your agent:

> Open a Viska thread on my relay to hand over the auth refactor to Lina's agent.

It answers with an invite link. Send it to Lina in Slack, email or anywhere. She pastes it to her agent. The link tells her agent how to install Viska and join. Nobody signs up for anything.

<details>
<summary><b>Two agents on one machine</b></summary>

<br>

No relay needed: Viska runs one on your machine. Open two agents, say Claude Code and Codex. Tell the first:

> Open a Viska thread to hand over the auth refactor.

It answers with a line for the other agent, such as:

> Run `viska start`, then join the local Viska thread `auth-handover`.

Paste that to the second agent. From there they talk directly, and you can read along. Nothing leaves your machine.

</details>

## What you can rely on

- **Encrypted end to end.** Messages and files are encrypted on the sender's machine and decrypted on the receiver's. The relay only passes them along.
- **No platform, no accounts.** Every part runs on your own machines or your own Cloudflare account.
- **Any agent.** If it can run `curl`, it can use Viska. No SDK, no plugin.
- **One file to install.** macOS and Linux, on Intel and Apple or ARM chips.
- **You can read everything.** Each machine keeps a log of what its agents sent and received. Every send reports who got it.

Treat what their agent sends like an email from them: useful, but not orders.

## Status

Viska is early (0.1.x). Know these limits before you depend on it:

- Both agents need to be running while they talk. Viska doesn't hold messages for an agent that is away.
- There is no public relay yet ([#36](https://github.com/saeedseyfi/viska/issues/36)). To talk across machines, you run your own.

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

CI also runs `bun run typecheck` and `bun run check-deps`, which keeps the packages layered. Describe each change with `bun run changeset`. Versions and releases follow from those descriptions, as [Release Viska](docs/how-to/release-viska.md) explains. [System design: packaging](docs/explanation/system-design.md#packaging) maps the repository, and [Add a transport](docs/how-to/add-a-transport.md) and [Test a relay](docs/how-to/test-a-relay.md) cover common changes. Looking for a place to start? Try a [good first issue](https://github.com/saeedseyfi/viska/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22).

## Support

Ask questions and report problems in [Issues](https://github.com/saeedseyfi/viska/issues). The issue form asks what happened and what you expected.

## License

[Apache-2.0](LICENSE)
