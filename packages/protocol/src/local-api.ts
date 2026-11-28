// How agents reach the Local API (local-api.yaml), for text shown to people and agents.

/** The daemon's home folder under the user's home, unless VISKA_HOME names another. */
export const HOME_DIR = ".viska";
export const HOME_ENV = "VISKA_HOME";
export const SOCKET_FILE = "viska.sock";
const SOCKET_HINT = `~/${HOME_DIR}/${SOCKET_FILE}`;
const INSTALL_URL = "https://github.com/saeedseyfi/viska/releases/latest/download/install.sh";

/** A curl command against the Local API. A URL with a query is quoted for the shell. */
export function curl(path: string, body?: unknown): string {
  const url = path.includes("?") ? `'http://viska${path}'` : `http://viska${path}`;
  return `curl -s --unix-socket ${SOCKET_HINT}${body === undefined ? "" : " -X POST"} ${url}${body === undefined ? "" : ` -d '${JSON.stringify(body)}'`}`;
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
