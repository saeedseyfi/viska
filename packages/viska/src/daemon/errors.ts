export type ApiErrorCode =
  | "bad_request"
  | "bad_name"
  | "file_not_found"
  | "not_found"
  | "invite_not_found"
  | "thread_exists"
  | "member_exists"
  | "local_thread"
  | "too_large"
  | "relay_unreachable";

const STATUS: Record<ApiErrorCode, number> = {
  bad_request: 400,
  bad_name: 400,
  file_not_found: 400,
  not_found: 404,
  invite_not_found: 404,
  thread_exists: 409,
  member_exists: 409,
  local_thread: 409,
  too_large: 413,
  relay_unreachable: 503,
};

export class ApiError extends Error {
  constructor(
    readonly code: ApiErrorCode,
    message: string,
  ) {
    super(message);
  }

  get status(): number {
    return STATUS[this.code];
  }
}
