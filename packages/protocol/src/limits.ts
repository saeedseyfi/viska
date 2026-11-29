// Every number the protocol fixes, with the section of docs/reference/network-protocol.md that fixes it.

/** The protocol version `v` (2). */
export const VERSION = 1;

// Relay connection (5)
export const HELLO_TIMEOUT_MS = 10_000;
export const MAX_CONNECTIONS = 32;
export const PING_INTERVAL_MS = 30_000;
export const PONG_TIMEOUT_MS = 10_000;
export const RECONNECT_MIN_MS = 1_000;
export const RECONNECT_MAX_MS = 60_000;

// Messages (5.3, 6)
export const MAX_FRAME = 1_179_648;
export const MAX_HEADER = 65_536;
export const MAX_PAYLOAD = 1_048_576;
export const MAX_TEXT = 16_384;
export const MAX_FILES = 100;
export const MAX_FILES_TOTAL = 104_857_600;
export const MAX_FILE_NAME = 255;
export const MAX_PAST_MS = 7 * 24 * 3600 * 1000;
export const MAX_FUTURE_MS = 24 * 3600 * 1000;
export const MAX_REMEMBERED_IDS = 10_000;

// File transfer (7)
export const CHUNK_SIZE = 1_048_576;
export const TRANSFER_WINDOW = 4;
export const TRANSFER_STALL_MS = 60_000;

// Invites (8)
export const MAX_INVITE_DATA = 4096;
export const INVITE_USES = { min: 1, max: 100, default: 1 } as const;
export const INVITE_EXPIRES_IN = { min: 60, max: 604_800, default: 600 } as const;
