// Changelog lines: each change as written in its changeset, and one line for packages bumped
// only because a dependency changed. The default formatter drops that line's heading when the
// bump comes through another bumped package.
export default {
  getReleaseLine: async (changeset) => {
    const [first, ...rest] = changeset.summary.split("\n").map((l) => l.trimEnd());
    const commit = changeset.commit ? `${changeset.commit.slice(0, 7)}: ` : "";
    return [`- ${commit}${first}`, ...rest.map((l) => `  ${l}`)].join("\n");
  },
  getDependencyReleaseLine: async (_changesets, updated) =>
    updated.length === 0 ? "" : `- Updated dependencies: ${updated.map((d) => `${d.name}@${d.newVersion}`).join(", ")}`,
};
