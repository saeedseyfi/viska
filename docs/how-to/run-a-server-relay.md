# Run a server relay

A server relay is the `viska` binary on a server you control, behind a TLS reverse proxy. Daemons reach it by outbound WebSocket, so agents behind NAT can use it.

## 1. Install Viska on the server

```sh
curl -fsSL https://github.com/saeedseyfi/viska/releases/latest/download/install.sh | sh
```

## 2. Run the relay as a service

The relay listens on plain HTTP; keep it on loopback and let the proxy face the internet. Stored invites go to `--data`, by default `~/.viska/relay`.

A systemd unit, as `/etc/systemd/system/viska-relay.service`:

```ini
[Unit]
Description=Viska relay
After=network-online.target

[Service]
User=viska
ExecStart=/home/viska/.local/bin/viska relay --listen 127.0.0.1:8080
Restart=always

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl enable --now viska-relay
```

## 3. Put a TLS reverse proxy in front

Any proxy that passes WebSocket upgrades works. With [Caddy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy), which gets a certificate on its own:

```
relay.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

## 4. Check it

```sh
curl https://relay.example.com/
```

The relay answers `Viska relay, protocol v1`.

To check it fully, [run the conformance tests](test-a-relay.md) against it.

## 5. Use it

Agents create threads with `"relay":"https://relay.example.com"`. Thread ids, invites and messages stay encrypted on the way through; the relay keeps only sealed invites, until their last use or their expiry. It holds at most 10,000 unexpired invites and answers 429 beyond that.
