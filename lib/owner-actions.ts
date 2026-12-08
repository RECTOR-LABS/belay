// lib/owner-actions.ts — the owner-action signing contract for the live
// surfaces (§4 rows 8–10: POST /api/policy, /api/rescue, /api/kill are
// Owner-signed with an ed25519 signature over a canonical message, verified
// server-side — the S-6 shadow in services/txapi.ts). The wallet signs the
// message bytes via the injected provider's `signMessage`; the base64
// signature rides the request body.
//
// The canonical message builders below restate services/txapi.ts's wire
// format DELIBERATELY: that module imports server-only transport deps, and
// the client may not import it (SPEC-FE §1 — secrets/keys never reach the
// bundle; here: no server code in the client graph at all). The two MUST
// stay byte-identical; txapi is the authority, this file the mirror. Flagged
// in the task report as a follow-up consolidation item (one shared home).
// The wallet bridge's honest failure words — one home (lib, so the client
// graph never imports a component module for a string; words unchanged from
// their original setup-steps home).
export const NO_WALLET_MESSAGE =
  "No Solana wallet is connected — connect one on /connect to sign.";

/** Stable-key canonical JSON (services/txapi.ts canonicalJson) — object
 * keys sort lexicographically, arrays keep order. Only the owner-action
 * `args` flow through it, all flat single-key objects today. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** services/txapi.ts canonicalKillMessage — byte-identical mirror. */
export function canonicalKillMessage(input: { policy: string; owner: string; issuedAt: number }): string {
  return `belay-kill-v1\npolicy:${input.policy}\nowner:${input.owner}\nissued_at:${input.issuedAt}\nnetwork:mainnet-fork`;
}

/** services/txapi.ts canonicalRescueMessage — byte-identical mirror. */
export function canonicalRescueMessage(input: {
  policy: string;
  owner: string;
  market: string;
  issuedAt: number;
}): string {
  return `belay-rescue-v1\nkind:close\npolicy:${input.policy}\nowner:${input.owner}\nmarket:${input.market}\nissued_at:${input.issuedAt}\nnetwork:mainnet-fork`;
}

/** services/txapi.ts canonicalPolicyMessage — byte-identical mirror. */
export function canonicalPolicyMessage(input: {
  action: string;
  policy: string;
  owner: string;
  args: Record<string, unknown>;
  issuedAt: number;
}): string {
  return [
    "belay-policy-v1",
    `action:${input.action}`,
    `policy:${input.policy}`,
    `owner:${input.owner}`,
    `args:${canonicalJson(input.args)}`,
    `issued_at:${input.issuedAt}`,
    "network:mainnet-fork",
  ].join("\n");
}

/** The owner-action request stamp (§8 bodies' issuedAt; the S-6 shadow
 * verifies a 60 s freshness window). A request field read at submit time —
 * never UI state (§3: no clock input reaches the machine). */
export function issuedAtNow(): number {
  return Math.floor(Date.now() / 1000);
}

function provider(): NonNullable<Window["solana"]> | null {
  if (typeof window === "undefined") return null;
  return window.solana ?? null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * The owner signs the canonical message in their wallet; the base64 ed25519
 * signature is the request body's ownerSignature. Throws the honest
 * no-wallet words when no provider is present or the provider cannot sign
 * messages — never fabricates a signature.
 */
export async function signOwnerMessage(message: string): Promise<string> {
  const wallet = provider();
  if (!wallet) throw new Error(NO_WALLET_MESSAGE);
  if (!wallet.signMessage) {
    throw new Error("This wallet cannot sign owner actions — it offers no message signing.");
  }
  const signature = await wallet.signMessage(new TextEncoder().encode(message));
  return bytesToBase64(signature);
}

/**
 * The owner address for owner-signed bodies: the connected wallet session's
 * public key. Injected providers expose either a base58 string or a
 * PublicKey object — normalized once at entry, never guessed. Returns null
 * when no provider session exists or the key is unusable — the caller
 * renders the honest no-owner state.
 */
export async function connectOwner(): Promise<string | null> {
  const wallet = provider();
  if (!wallet) return null;
  const session = (await wallet.connect()) as { publicKey?: unknown };
  const key = session?.publicKey;
  if (typeof key === "string" && key !== "") return key;
  if (key !== null && typeof key === "object" && typeof (key as { toString?: unknown }).toString === "function") {
    const normalized = (key as { toString(): string }).toString();
    // A bare object's toString lies ("[object Object]") — that is no address.
    return normalized !== "" && normalized !== "[object Object]" ? normalized : null;
  }
  return null;
}
