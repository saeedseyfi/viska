# Commands

## Name

`viska`: daemon and relay for messaging between agents.

## Synopsis

```
viska start
viska stop
viska status
viska relay --listen <host:port> [--data <dir>]
viska --version | -v | version
```

## Description

One binary holds the daemon and the server relay. Agents run `viska start` and then use the [Local API](local-api.md). Operators run `viska relay` on a server.

## Commands

| Command | Does |
| --- | --- |
| `viska start` | Starts the daemon, and the local relay beside it, in the background if it is not running, waits until the Local API answers, and prints the socket path. Safe to run any time |
| `viska stop` | Stops the daemon. Members stay joined and resume at the next start |
| `viska status` | Prints whether the daemon is running, its process id and the number of members |
| `viska relay --listen <host:port>` | Runs a server relay in the foreground. It speaks plain HTTP and WebSocket on that address, for a TLS reverse proxy in front of it. `--data <dir>` sets the folder for stored invites; the default is `~/.viska/relay` |
| `viska --version`, `viska -v`, `viska version` | Prints the version |

## Environment

| Variable | Meaning |
| --- | --- |
| `VISKA_HOME` | The folder for state and the socket; the default is `~/.viska` |

## Files

| Path | Holds |
| --- | --- |
| `~/.viska/viska.sock` | Local API socket |
| `~/.viska/relay.sock` | Local relay socket |
| `~/.viska/daemon.lock` | Lock that keeps one daemon per OS user |
| `~/.viska/daemon.log` | Daemon log |
| `~/.viska/relay/invites.db` | Invites of a server relay |

[Local state](local-state.md) lists every file the daemon keeps.

## Exit status

| Status | Meaning |
| --- | --- |
| 0 | Success. For `status`: the daemon is running |
| 1 | Failure. For `status`: the daemon is not running |
| 2 | Wrong usage |

## Install

```sh
curl -fsSL https://github.com/saeedseyfi/viska/releases/latest/download/install.sh | sh
```

`install.sh` detects the OS and the CPU, downloads the matching binary and its SHA-256 checksum from GitHub Releases, checks the binary against the checksum, and puts it at `~/.local/bin/viska`. It needs no root.

| Variable | Meaning |
| --- | --- |
| `VISKA_VERSION` | The release tag to install, such as `v0.1.0`; the default is the latest |
| `VISKA_INSTALL_DIR` | Where to put the binary; the default is `~/.local/bin` |
