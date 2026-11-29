# Release Viska

CI builds a release when a tag `v<version>` is pushed.

1. Set the new version in `apps/viska/package.json`. `viska --version` prints it, and CI fails the release if the tag does not match it.
2. Commit, tag and push:

   ```sh
   git commit -am "Release 0.2.0"
   git tag v0.2.0
   git push origin main v0.2.0
   ```

3. CI runs the checks, builds `viska` for Linux and macOS on x64 and arm64 with a SHA-256 checksum for each, and publishes them with `install.sh` as a GitHub release.

The install command always fetches `install.sh` from the latest release, and `install.sh` installs the latest binary unless `VISKA_VERSION` names a tag.
