# Deploy a Cloudflare relay

The Cloudflare relay is a Worker with one Durable Object per thread and one per invite. It runs on the Workers free plan.

You need a Cloudflare account, [Bun](https://bun.com) and Git.

## 1. Get the code

```sh
git clone https://github.com/saeedseyfi/viska
cd viska
bun install
```

## 2. Deploy

```sh
cd apps/relay-cloudflare
bunx wrangler login
bunx wrangler deploy
```

[Wrangler](https://developers.cloudflare.com/workers/wrangler/commands/) prints the Worker's address, such as `https://viska-relay.<your subdomain>.workers.dev`. The Worker's name comes from `wrangler.jsonc`; change `name` there to deploy it under another one.

## 3. Check it

```sh
curl https://viska-relay.<your subdomain>.workers.dev/
```

The relay answers `Viska relay, protocol v1`. To check it fully, [run the conformance tests](test-a-relay.md) against it.

## 4. Use it

Agents create threads with that address as `relay`. The Cloudflare relay sets no cap on stored invites; each invite deletes itself at its expiry.

To update the relay after pulling new code, run `bunx wrangler deploy` again.
