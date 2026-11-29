# Release Viska

Releases are automatic. Each change describes how it bumps the packages it touches, [Changesets](https://github.com/changesets/changesets) computes the new versions from those descriptions and the current ones, and CI publishes `viska` when its version changes. Nobody tags by hand.

## 1. Describe your change

In the pull request that makes the change, run:

```sh
bun run changeset
```

Pick the packages the change affects, a bump for each, and write one or two sentences for the changelog. The answers land in a new file under `.changeset/`; commit it with the change.

| Bump | When |
| --- | --- |
| `major` | Something that worked before breaks: a removed or changed field, endpoint, command or wire format |
| `minor` | Something new that keeps the old working: a new endpoint, field, message type or command |
| `patch` | A fix or an internal change that users do not see |

Packages that depend on a bumped package get a patch bump of their own, so `viska` gets a new version whenever any package inside it changes. A change that needs no release, such as one to the docs only, needs no changeset.

## 2. Merge the "Version Packages" pull request

When changesets reach `main`, CI opens a pull request named "Version Packages", and keeps it up to date as more arrive. It applies every pending changeset: bumps the versions in each `package.json`, writes each package's `CHANGELOG.md`, and deletes the changeset files. Review it like any other pull request.

Merging it is the release decision.

## 3. CI publishes

On the merge, CI sees a `viska` version with no release yet and:

1. builds `viska` for Linux and macOS on x64 and arm64, with a SHA-256 checksum for each;
2. publishes them with `install.sh` as the GitHub release `v<version>`, with the notes from `apps/viska/CHANGELOG.md`;
3. installs that release with `install.sh` on Linux x64, Linux arm64, macOS arm64 and macOS x64, and runs [`scripts/smoke.sh`](../../scripts/smoke.sh) on each: two agents exchange a message.

A failed check in step 3 marks the run as failed; the release stays published, so fix forward with a new patch.

The install command always fetches `install.sh` from the latest release, and `install.sh` installs the latest binary unless `VISKA_VERSION` names a tag.

## One-time setup

CI opens the "Version Packages" pull request with the workflow's own token, which needs **Settings → Actions → General → Workflow permissions → Allow GitHub Actions to create and approve pull requests**. Pull requests opened that way do not start CI themselves; the checks run when the merge reaches `main`.
