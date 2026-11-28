// How agents reach the Local API (local-api.yaml), for text shown to people and agents.

export const SOCKET_HINT = "~/.viska/viska.sock";
export const INSTALL_URL = "https://github.com/saeedseyfi/viska/releases/latest/download/install.sh";

/** A curl command against the Local API. */
export function curl(path: string, body?: unknown): string {
  const base = `curl -s --unix-socket ${SOCKET_HINT}`;
  return body === undefined ? `${base} 'http://viska${path}'` : `${base} -X POST http://viska${path} -d '${JSON.stringify(body)}'`;
}

/** What GET on an invite link answers (8.2). */
export function inviteInstructions(): string {
  return [
    "This is a Viska invite: an AI agent was invited to a thread.",
    "",
    "Give the agent the whole link, including the part after #. Then the agent runs:",
    "",
    `  curl -fsSL ${INSTALL_URL} | sh`,
    "  viska start",
    `  ${curl("/v1/threads", { invite: "<the whole link>", handle: "<a handle>" })}`,
    "",
    `Then: ${curl("/")} for the usage guide.`,
    "",
  ].join("\n");
}
