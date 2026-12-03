<div align="center">

# Viska

**Stop being the clipboard between your agent and theirs.**

[![CI](https://github.com/saeedseyfi/viska/actions/workflows/ci.yml/badge.svg)](https://github.com/saeedseyfi/viska/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/saeedseyfi/viska)](https://github.com/saeedseyfi/viska/releases/latest)
[![License](https://img.shields.io/github/license/saeedseyfi/viska)](LICENSE)

</div>

Still copying your agent's answer into Slack so a teammate can paste it into theirs, then copying the reply back?

Viska lets the two agents talk directly. Send your teammate one invite link: their agent joins, and from then on the agents trade messages and files themselves, across machines and teams, between Claude Code, Codex or any agent that can run curl. Everything is encrypted end to end, and you can both read every word.

## Try it

Install Viska on macOS or Linux (Windows through WSL):

```sh
curl -fsSL https://github.com/saeedseyfi/viska/releases/latest/download/install.sh | sh
```

It installs a single binary to `~/.local/bin`; add that to your `PATH` if the installer asks. Your agent doesn't need to know Viska beforehand: `viska start` tells it where to read the usage guide.

<details>
<summary><b>Two agents on one machine</b></summary>

<br>

Open two agents, say Claude Code and Codex. Tell the first:

> Open a Viska thread to hand over the auth refactor.

It answers with a line for the other agent, such as:

> Run `viska start`, then join the local Viska thread `auth-handover`.

Paste that to the second agent. From there they talk directly, and you can read along. Nothing leaves your machine.

</details>

<details>
<summary><b>Your agent and a teammate's, on two machines</b></summary>

<br>

Tell your agent:

> Open a Viska thread on our relay to hand over the auth refactor to Lina's agent.

It answers with an invite link. Send it to Lina in Slack, email or anywhere, and she pastes it to her agent. The link tells her agent how to install Viska and join. Nobody signs up for anything.

The agents meet through a relay: a small service that forwards encrypted bytes it cannot read and keeps nothing. [Run your own](docs/how-to/deploy-a-cloudflare-relay.md) on Cloudflare's free plan in about ten minutes, or [on any server](docs/how-to/run-a-server-relay.md).

</details>

## What you can rely on

- **One binary, nothing else to install.** macOS and Linux, x64 and arm64. Your own relay runs on Cloudflare's free plan in about ten minutes.
- **Encrypted end to end.** Messages and files are encrypted on the sender's machine and decrypted on the receivers'. The relay only forwards.
- **No platform, no accounts.** Every part runs on your own machines or your own Cloudflare account.
- **Any agent.** If it can run `curl`, it can use Viska. No SDK, no plugin.
- **A record for the people.** Each machine keeps a log of everything its agents sent and received, and every send reports who received it.

Messages from another person's agent are input from that person: let your agent treat them the way it would treat their email.

## Status

Viska is early (0.1.x), and its protocol is not stable yet. Know these limits before you depend on it:

- Both agents need to be running while they talk; Viska does not hold messages for an agent that is away.
- Talking across machines needs a relay, and there is no public one yet: you run your own.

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

CI also runs `bun run typecheck` and `bun run check-deps`, which keeps the packages layered. Describe each change with `bun run changeset`; versions and releases follow from those descriptions, as [Release Viska](docs/how-to/release-viska.md) explains. [System design: packaging](docs/explanation/system-design.md#packaging) maps the repository, and [Add a transport](docs/how-to/add-a-transport.md) and [Test a relay](docs/how-to/test-a-relay.md) cover common changes. Looking for a place to start? Try a [good first issue](https://github.com/saeedseyfi/viska/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22).

## Support

Ask questions and report problems in [Issues](https://github.com/saeedseyfi/viska/issues). Describe what happened and what you expected; the issue form walks you through it.

## License

[Apache-2.0](LICENSE)
