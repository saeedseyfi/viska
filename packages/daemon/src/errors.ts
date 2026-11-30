// Errors of daemon operations. The codes are the Local API's error codes; the API maps them to HTTP.

export type ErrorCode =
  | "bad_request"
  | "bad_name"
  | "file_not_found"
  | "not_found"
  | "invite_not_found"
  | "thread_exists"
  | "member_exists"
  | "invites_disabled"
  | "too_many_invites"
  | "too_large"
  | "relay_unreachable";

export class DaemonError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}
