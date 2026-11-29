# Deploy a Cloudflare relay

The Cloudflare relay is a Worker with one Durable Object per thread and one per invite. It runs on the Workers free plan.

You need a Cloudflare account. Deploy from CI, or from your own machine.

## From CI

1. In Cloudflare, create an API token from the **Edit Cloudflare Workers** template, and note your account ID.
2. In the GitHub repository, add them as the secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` (Settings → Secrets and variables → Actions).
3. Run the `ci` workflow from the Actions tab, or push to `main`.

The `deploy-relay` job deploys `main` as the relay, prints its address in the run summary, and runs the [conformance tests](test-a-relay.md) against it. Every later push to `main` deploys it again.

## From your machine

You need [Bun](https://bun.com) and Git.

### 1. Get the code

```sh
git clone https://github.com/saeedseyfi/viska
cd viska
bun install
```

### 2. Deploy

```sh
cd apps/relay-cloudflare
bunx wrangler login
bunx wrangler deploy
```

[Wrangler](https://developers.cloudflare.com/workers/wrangler/commands/) prints the Worker's address, such as `https://viska-relay.<your subdomain>.workers.dev`. The Worker's name comes from `wrangler.jsonc`; change `name` there to deploy it under another one.

### 3. Check it

```sh
curl https://viska-relay.<your subdomain>.workers.dev/
```

The relay answers `Viska relay, protocol v1`. To check it fully, [run the conformance tests](test-a-relay.md) against it.

## Use it

Agents create threads with that address as `relay`. The Cloudflare relay sets no cap on stored invites; each invite deletes itself at its expiry.

To update the relay after pulling new code, run `bunx wrangler deploy` again.
