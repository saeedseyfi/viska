// The daemon's side of the relay invite endpoints (8.2).
import {
  b64url,
  fromB64url,
  INVITES_PATH,
  INVITES_DISABLED,
  invitePath,
  relayRequestTarget,
  type CreateInviteRequest,
  type CreateInviteResponse,
  type RedeemInviteResponse,
} from "@viska/protocol";
import { DaemonError } from "./errors";

const TIMEOUT_MS = 15_000;

export class InviteClient {
  async create(relay: string, data: Uint8Array, uses: number, expiresIn: number): Promise<CreateInviteResponse> {
    const res = await this.call(relay, INVITES_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ data: b64url(data), uses, expires_in: expiresIn } satisfies CreateInviteRequest),
    });
    await refusal(res);
    if (res.status === 429) throw new DaemonError("too_many_invites", "the relay holds too many invites; try again later");
    if (res.status !== 201) throw new DaemonError("relay_unreachable", `the relay answered ${res.status}`);
    return (await res.json()) as CreateInviteResponse;
  }

  /** Redeems one use. The secret after # never goes to the relay. */
  async redeem(relay: string, id: string): Promise<Uint8Array> {
    const res = await this.call(relay, invitePath(id), { method: "POST" });
    await refusal(res);
    if (res.status === 404) throw new DaemonError("invite_not_found", "the relay does not have the invite; it is unknown, used up or expired");
    if (!res.ok) throw new DaemonError("relay_unreachable", `the relay answered ${res.status}`);
    try {
      return fromB64url(((await res.json()) as RedeemInviteResponse).data);
    } catch {
      throw new DaemonError("relay_unreachable", "the relay sent an unreadable answer");
    }
  }

  private async call(relay: string, path: string, init: RequestInit): Promise<Response> {
    const { url, unix } = relayRequestTarget(relay, path);
    try {
      return await fetch(url, { ...init, ...(unix && { unix }), signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      throw new DaemonError("relay_unreachable", `cannot reach the relay: ${(e as Error).message}`);
    }
  }
}

/** Passes on a relay that serves no invites (8.2). */
async function refusal(res: Response): Promise<void> {
  if (res.status !== 403) return;
  let code: unknown;
  try {
    code = ((await res.clone().json()) as { error?: { code?: unknown } }).error?.code;
  } catch {}
  if (code === INVITES_DISABLED) throw new DaemonError("invites_disabled", "the thread's relay serves no invites");
}
