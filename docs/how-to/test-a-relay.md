# Test a relay

The conformance tests in [`e2e/test/conformance.test.ts`](../../e2e/test/conformance.test.ts) check a relay against the [network protocol](../reference/network-protocol.md): admission, forwarding, presence, keep-alive, limits and invites. They run against the server relay by default, and against any relay you point them at.

From a clone of the repository, after `bun install`:

## A deployed relay

```sh
VISKA_TEST_RELAY=https://relay.example.com bun test e2e/test/conformance.test.ts
```

## The Cloudflare relay on your machine

Start the Worker locally in `apps/relay-cloudflare`:

```sh
bunx wrangler dev --port 8788
```

Then, from the repository root:

```sh
VISKA_TEST_RELAY=http://127.0.0.1:8788 VISKA_TEST_SKIP_HELLO_TIMEOUT=1 bun test e2e/test/conformance.test.ts
```

`VISKA_TEST_SKIP_HELLO_TIMEOUT=1` skips the test that waits for the relay to close a connection with no hello, which the local Cloudflare runtime cannot run. Leave it out against a deployed relay.
