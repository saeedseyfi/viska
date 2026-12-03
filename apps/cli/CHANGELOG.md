# @viska/cli

## 0.1.2

### Patch Changes

- de70ff5: `viska start` also tells agents where the usage guide is, on stderr, so stdout stays the socket path. `viska` with no command says what Viska is and where an agent starts.
- Updated dependencies: @viska/daemon@0.1.2, @viska/relay-server@0.1.2

## 0.1.1

### Patch Changes

- 1e4d41e: `viska status` no longer prints a version, which was the CLI's and not the running daemon's. `viska -v` and `viska version` print the version, like `viska --version`.
- Updated dependencies [1e4d41e]
  - @viska/daemon@0.1.1
  - @viska/relay-server@0.1.1
