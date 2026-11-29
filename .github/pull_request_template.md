## Why

<!-- The problem this solves or the need behind it. Link the issue it closes, if any. -->

## What

<!-- What changed, in a few sentences. -->

## Before / after

<!-- Proof that the behaviour changed as intended, from running it: the commands you ran and what
     they printed before and after, or a screenshot, a log or a recording. CI already runs the tests
     and static checks; this is the evidence they cannot give. For a change with no behaviour to
     run (docs, comments), say so in one line. -->

## Checklist

<!-- Tick what applies; leave the rest unticked. -->

- [ ] A changeset for every package this changes, with the right bump (`bun run changeset`; [Release Viska](https://github.com/saeedseyfi/viska/blob/main/docs/how-to/release-viska.md))
- [ ] Tests for new behaviour, and a regression test for a fixed bug
- [ ] Docs updated (`docs/`), including the [network protocol](https://github.com/saeedseyfi/viska/blob/main/docs/reference/network-protocol.md) or [`local-api.yaml`](https://github.com/saeedseyfi/viska/blob/main/packages/protocol/local-api.yaml) when the change touches either
- [ ] Wire and Local API changes keep older daemons and relays working, or say why not
