// A client for the Local API on the daemon's Unix socket.

export interface ApiResponse {
  status: number;
  body: any;
}

export class LocalApiClient {
  constructor(readonly socket: string) {}

  async call(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<ApiResponse> {
    const res = await fetch(`http://viska${path}`, {
      method,
      unix: this.socket,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
    } as RequestInit);
    const text = await res.text();
    const json = res.headers.get("content-type")?.startsWith("application/json");
    return { status: res.status, body: json && text ? JSON.parse(text) : text || null };
  }

  get = (path: string) => this.call("GET", path);
  post = (path: string, body: unknown) => this.call("POST", path, body);
  del = (path: string) => this.call("DELETE", path);

  /** Whether the daemon answers, within a short time. */
  async answers(): Promise<boolean> {
    try {
      return (await this.call("GET", "/v1/threads", undefined, 2000)).status === 200;
    } catch {
      return false;
    }
  }
}
