// tests/be/07-txapi.test.ts — Task 7 contract tests: the §8 transaction
// endpoints (orders/build+submit, delegate/build, account GET+build, policy,
// rescue, kill) and the S-1 shadow order-intent auth. Everything runs against
// injected stubs: the RPC edge (allowlist/guard reads + blockhash) and the
// Helius submit edge are in-memory fakes — NO live RPC, NO server-side
// signing, NO broadcast. Test keypairs sign intents with noble ed25519 exactly
// the way an agent SDK would. Canonical messages come from the service
// builders themselves, so the tests pin the exact wire shape. Pinned test
// names from the task brief; bodies assert against Task 2's Zod schemas.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Keypair, PublicKey, Transaction, ComputeBudgetProgram } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { BorshCoder } from "@coral-xyz/anchor";

import {
  createTxApi,
  OrdersSubmitRequest,
  type TxApiDeps,
  canonicalKillMessage,
  canonicalRescueMessage,
  canonicalPolicyMessage,
} from "../../services/txapi.ts";
import {
  IntentFormatError,
  ReplayCacheUnavailable,
  orderIntentSpec,
  canonicalOrderIntent,
  type OrderIntentSpec,
  priceToBp,
  upstashReplayCache,
  usdToCents,
  verifyOrderIntent,
} from "../../services/order-intent.ts";
import { UpstreamSubmitError } from "../../services/tx-submit.ts";
import { centsOf } from "../../shared/usd.ts";
import {
  ACTIVE_TRADER_BUFFER,
  EXCHANGE_PROGRAM,
  GLOBAL_CONFIGURATION,
  GLOBAL_TRADER_INDEX,
  LOG_AUTHORITY,
  PERP_ASSET_MAP,
  SOL_PERP_MARKET,
  SOL_SPLINE,
} from "../../shared/registry.ts"; // fork production snapshot (I-1 re-pin)
import { RpcUnavailable } from "../../services/tx-build.ts";
import {
  policyPda,
  authorityPda,
  decodePolicyAccount,
  traderAccountPda,
  guardianIdl,
  GUARDIAN_PROGRAM_ID,
  PHOENIX_PROGRAM_ID,
  HAWKEYE_PROGRAM_ID,
  buildRevokeTx,
  buildDelegateTx,
  buildOrderTx,
  buildCloseTx,
  buildKillTx,
  buildPolicyActionTx,
  buildAccountTx,
  marketTail,
  type RpcClient,
} from "../../services/tx-build.ts";
import { Schemas } from "../../shared/schemas/api.ts";

// Deterministic lab keypairs (fresh each run; seeds never leave this file).
function seededKeypair(seed: string): Keypair {
  return Keypair.fromSeed(createHash("sha256").update(seed).digest());
}
const OWNER = seededKeypair("belay-t7-owner");
const AGENT = seededKeypair("belay-t7-agent");
const STRANGER = seededKeypair("belay-t7-stranger");
const NOW_MS = Date.parse("2026-12-06T12:00:00.000Z");
const NOW = NOW_MS / 1000;

// Narrows an unknown refusal-details payload for one keyed read (type-guard
// preserving narrowing; shared by the replay/window/mappedAbort assertions).
function detailOf<K extends string>(details: unknown, key: K): unknown {
  if (typeof details === "object" && details !== null && key in details) {
    const map = details as Record<K, unknown>; // the `key in details` guard proved the property
    return map[key];
  }
  return undefined;
}

// --- stub account data -------------------------------------------------------
// Policy account bytes (PROGRAM-SPEC §4 / state.rs SPACE layout): 8-byte
// Anchor discriminator + fixed fields; agents_allowlist at offset 320.
const POLICY_DISC = createHash("sha256").update("account:Policy").digest().subarray(0, 8);
const TRIP_STATE_TAG = { armed: 0, reduce_only: 1, killed: 2 } as const;

function policyData(opts: {
  owner: PublicKey;
  agents: PublicKey[];
  markets?: PublicKey[];
  tripState?: keyof typeof TRIP_STATE_TAG;
}): Buffer {
  const buf = Buffer.alloc(8 + 32 + 1 + 2 + 4 + 4 + 8 + 2 + 1 + 1 + 256 + 1 + 256 + 1);
  buf.set(POLICY_DISC, 0);
  buf.set(opts.owner.toBytes(), 8);
  buf.writeUInt8(1, 40); // delegate_state = PolicyPda
  buf.writeUInt16LE(5, 41); // max_leverage
  buf.writeUInt32LE(5000, 43);
  buf.writeUInt32LE(8000, 47);
  buf.writeBigUInt64LE(50_000n, 51); // $500.00 daily loss
  buf.writeUInt16LE(500, 59); // max_slippage_bp
  buf.writeUInt8(0, 61); // auto_close off (O-3)
  buf.writeUInt8(TRIP_STATE_TAG[opts.tripState ?? "armed"], 62);
  const markets = opts.markets ?? [new PublicKey(SOL_PERP_MARKET)];
  markets.forEach((m, i) => buf.set(m.toBytes(), 63 + 32 * i));
  buf.writeUInt8(markets.length, 319);
  opts.agents.forEach((a, i) => buf.set(a.toBytes(), 320 + 32 * i));
  buf.writeUInt8(opts.agents.length, 576);
  return buf;
}

// Phoenix trader-account header: authority at 56, position_authority at 120
// (offsets pinned by tests/guardian/harness.ts from the TraderHeader layout).
// Zeroed position_authority = the wallet still holds the seat (not delegated).
function traderData(opts: { authority: PublicKey; positionAuthority?: PublicKey }): Buffer {
  const buf = Buffer.alloc(152);
  buf.set(opts.authority.toBytes(), 56);
  if (opts.positionAuthority) buf.set(opts.positionAuthority.toBytes(), 120);
  return buf;
}

// --- stub deps ---------------------------------------------------------------
const STUB_BLOCKHASH = new PublicKey(Buffer.alloc(32, 9)).toBase58();
const STUB_SIG = "Stubsig1111111111111111111111111111111111111111111111111111111111111";
const SUBMIT_SLOT = 310_000_200;
const LANDED_SLOT = 310_000_201;

interface StubState {
  accounts: Map<string, { data: string; owner: string }>;
  replaySeen: Set<string>;
  submits: number;
}

function stubDeps(state: StubState): TxApiDeps {
  return {
    rpc: {
      async getLatestBlockhash() {
        return { blockhash: STUB_BLOCKHASH, lastValidBlockHeight: 310_000_300 };
      },
      async getAccountInfoBase64(pubkey: string) {
        return state.accounts.get(pubkey) ?? null;
      },
    },
    submit: {
      async sendRawTransaction(signedTxBase64: string) {
        state.submits += 1;
        return { signature: STUB_SIG, slot: SUBMIT_SLOT };
      },
      async confirmTransaction() {
        return { slot: LANDED_SLOT };
      },
    },
    replay: {
      async setIfAbsent(key: string) {
        if (state.replaySeen.has(key)) return false;
        state.replaySeen.add(key);
        return true;
      },
    },
    now: () => new Date(NOW_MS),
  };
}

// Put account bytes on the stub chain.
function putAccount(state: StubState, address: string, data: Buffer, owner: string) {
  state.accounts.set(address, { data: data.toString("base64"), owner });
}

function freshState(): StubState {
  return { accounts: new Map(), replaySeen: new Set(), submits: 0 };
}

// Seed the standard delegated policy (armed, AGENT allowlisted, SOL-PERP).
function seedDelegatedPolicy(state: StubState, opts: { tripState?: keyof typeof TRIP_STATE_TAG } = {}) {
  const ownerAddr = OWNER.publicKey.toBase58();
  putAccount(
    state,
    policyPda(ownerAddr),
    policyData({ owner: OWNER.publicKey, agents: [AGENT.publicKey], tripState: opts.tripState }),
    GUARDIAN_PROGRAM_ID,
  );
  putAccount(
    state,
    traderAccountPda(ownerAddr),
    traderData({ authority: OWNER.publicKey, positionAuthority: new PublicKey(authorityPda(ownerAddr)) }),
    PHOENIX_PROGRAM_ID,
  );
}

// --- intent helpers ----------------------------------------------------------
function signedIntentBody(
  signer: Keypair,
  overrides: { agentKey?: string; issuedAt?: number; policy?: string; orderOverride?: Record<string, unknown> } = {},
): Record<string, unknown> {
  const req = {
    policy: overrides.policy ?? policyPda(OWNER.publicKey.toBase58()),
    agentKey: overrides.agentKey ?? AGENT.publicKey.toBase58(),
    order: { market: "SOL-PERP", side: "Long" as const, notionalUsd: 1000, kind: "market" as const, ...overrides.orderOverride },
    issuedAt: overrides.issuedAt ?? NOW,
  };
  const spec = orderIntentSpec(req);
  const msg = new TextEncoder().encode(canonicalOrderIntent(spec));
  const sig = ed25519.sign(msg, signer.secretKey.slice(0, 32));
  return { ...req, signature: Buffer.from(sig).toString("base64") };
}

function signText(message: string, signer: Keypair): string {
  return Buffer.from(ed25519.sign(new TextEncoder().encode(message), signer.secretKey.slice(0, 32))).toString("base64");
}

// --- pinned: order_intent_signature_verified_against_allowlist ---------------
test("order_intent_signature_verified_against_allowlist — valid agent builds; unknown key refused", async () => {
  const state = freshState();
  seedDelegatedPolicy(state);
  const api = createTxApi(stubDeps(state));

  // Valid allowlisted agent, signature over the canonical intent → builds.
  const res = await api.ordersBuild(signedIntentBody(AGENT));
  assert.equal(res.status, 200);
  const body = Schemas.ordersBuild.parse(await res.json());
  assert.ok("transactionBase64" in body, "valid intent must build a transaction");
  const tx = Transaction.from(Buffer.from(body.transactionBase64, "base64"));
  const orderIx = tx.instructions.find((ix) => ix.programId.toBase58() === GUARDIAN_PROGRAM_ID);
  assert.ok(orderIx, "built tx carries the guardian order instruction");
  assert.deepEqual(
    orderIx.data.subarray(0, 8),
    createHash("sha256").update("global:order").digest().subarray(0, 8),
    "instruction decodes as the §3.9 order ix",
  );
  assert.deepEqual(body.signers, [AGENT.publicKey.toBase58()]);
  assert.equal(state.submits, 0, "build never submits");

  // Unknown key (valid signature by a non-allowlisted key) → UnauthorizedAgent.
  const stranger = signedIntentBody(STRANGER, { agentKey: STRANGER.publicKey.toBase58() });
  const refused = await api.ordersBuild(stranger);
  assert.equal(refused.status, 200, "§8.1(ii): domain refusal is HTTP 200");
  const refusedBody = Schemas.ordersBuild.parse(await refused.json());
  assert.ok(!("transactionBase64" in refusedBody), "unknown key builds nothing");
  assert.equal(refusedBody.outcome, "refused");
  assert.equal(refusedBody.refusalReason, "UnauthorizedAgent");
  assert.equal(state.submits, 0);

  // Tampered signature (right key, wrong bytes) → UnauthorizedAgent.
  const tampered = signedIntentBody(AGENT);
  tampered.signature = signText("other message", AGENT);
  const bad = await api.ordersBuild(tampered);
  const badBody = Schemas.ordersBuild.parse(await bad.json());
  assert.ok(!("transactionBase64" in badBody));
  assert.equal(badBody.refusalReason, "UnauthorizedAgent");
  assert.equal(state.submits, 0);
});

// --- pinned: intent_replay_window_enforced -----------------------------------
test("intent_replay_window_enforced — same intent twice inside 60 s; stale intent refused", async () => {
  const state = freshState();
  seedDelegatedPolicy(state);
  const api = createTxApi(stubDeps(state));
  const body = signedIntentBody(AGENT);

  const first = Schemas.ordersBuild.parse(await (await api.ordersBuild(body)).json());
  assert.ok("transactionBase64" in first, "first presentation builds");

  // Same canonical intent again inside the window → replay refused.
  const second = Schemas.ordersBuild.parse(await (await api.ordersBuild(body)).json());
  assert.ok(!("transactionBase64" in second), "replayed intent builds nothing");
  assert.equal(second.refusalReason, "UnauthorizedAgent");
  assert.equal(detailOf(second.details, "stage"), "replay");

  // Issued 61 s ago → outside the 60 s freshness window → refused.
  const stale = signedIntentBody(AGENT, { issuedAt: NOW - 61 });
  const staleRes = Schemas.ordersBuild.parse(await (await api.ordersBuild(stale)).json());
  assert.ok(!("transactionBase64" in staleRes), "stale intent builds nothing");
  assert.equal(staleRes.refusalReason, "UnauthorizedAgent");
  assert.equal(detailOf(staleRes.details, "stage"), "window");
});

// --- pinned: delegate_build_creates_policy_and_delegate_tx -------------------
test("delegate_build_creates_policy_and_delegate_tx — unsigned 2-ix tx decodes; guards typed", async () => {
  const state = freshState();
  const ownerAddr = OWNER.publicKey.toBase58();
  putAccount(
    state,
    traderAccountPda(ownerAddr),
    traderData({ authority: OWNER.publicKey }), // no position authority yet
    PHOENIX_PROGRAM_ID,
  );
  const api = createTxApi(stubDeps(state));
  const rope = {
    maxLeverage: 5,
    markets: ["SOL-PERP"],
    dailyLossLimitUsd: 500,
    maxSlippageBp: 500,
    autoCloseEnabled: false,
  };

  const res = await api.delegateBuild({ mode: "delegate", owner: ownerAddr, rope });
  assert.equal(res.status, 200);
  const body = Schemas.delegateBuild.parse(await res.json());
  assert.ok("transactionBase64" in body, "delegate mode builds");
  assert.deepEqual(body.signers, [ownerAddr], "§8: signers [owner]");

  const tx = Transaction.from(Buffer.from(body.transactionBase64, "base64"));
  assert.equal(tx.instructions.length, 2, "two instructions: compute-budget + create_policy_and_delegate");
  assert.equal(tx.instructions[0].programId.toBase58(), ComputeBudgetProgram.programId.toBase58());
  const delegateIx = tx.instructions[1];
  assert.equal(delegateIx.programId.toBase58(), GUARDIAN_PROGRAM_ID);
  assert.deepEqual(
    delegateIx.data.subarray(0, 8),
    createHash("sha256").update("global:create_policy_and_delegate").digest().subarray(0, 8),
    "decodes as create_policy_and_delegate (policy + mandate in one tx, contract §7B)",
  );
  assert.equal(delegateIx.keys[0].pubkey.toBase58(), ownerAddr, "owner is the first (signer) account");
  assert.equal(delegateIx.keys[1].pubkey.toBase58(), policyPda(ownerAddr));
  assert.equal(delegateIx.keys[2].pubkey.toBase58(), authorityPda(ownerAddr));
  assert.equal(delegateIx.keys[3].pubkey.toBase58(), traderAccountPda(ownerAddr));
  assert.equal(state.submits, 0);

  // AlreadyDelegated: position_authority already held by the authority PDA.
  const delegated = freshState();
  putAccount(
    delegated,
    traderAccountPda(ownerAddr),
    traderData({ authority: OWNER.publicKey, positionAuthority: new PublicKey(authorityPda(ownerAddr)) }),
    PHOENIX_PROGRAM_ID,
  );
  const dup = Schemas.delegateBuild.parse(
    await (await createTxApi(stubDeps(delegated)).delegateBuild({ mode: "delegate", owner: ownerAddr, rope })).json(),
  );
  assert.ok(!("transactionBase64" in dup));
  assert.equal(dup.refusalReason, "AlreadyDelegated");

  // Revoke: delegated → builds revoke_delegation; not delegated → NotDelegated.
  const revState = freshState();
  putAccount(
    revState,
    traderAccountPda(ownerAddr),
    traderData({ authority: OWNER.publicKey, positionAuthority: new PublicKey(authorityPda(ownerAddr)) }),
    PHOENIX_PROGRAM_ID,
  );
  const revApi = createTxApi(stubDeps(revState));
  const revoke = Schemas.delegateBuild.parse(await (await revApi.delegateBuild({ mode: "revoke", owner: ownerAddr })).json());
  assert.ok("transactionBase64" in revoke, "delegated account revokes");
  const revTx = Transaction.from(Buffer.from(revoke.transactionBase64, "base64"));
  assert.deepEqual(
    revTx.instructions[1].data.subarray(0, 8),
    createHash("sha256").update("global:revoke_delegation").digest().subarray(0, 8),
  );
  const notState = freshState();
  putAccount(
    notState,
    traderAccountPda(ownerAddr),
    traderData({ authority: OWNER.publicKey }),
    PHOENIX_PROGRAM_ID,
  );
  const notDelegated = Schemas.delegateBuild.parse(
    await (await createTxApi(stubDeps(notState)).delegateBuild({ mode: "revoke", owner: ownerAddr })).json(),
  );
  assert.ok(!("transactionBase64" in notDelegated));
  assert.equal(notDelegated.refusalReason, "NotDelegated");
});

// --- pinned: kill_owner_only_in_body -----------------------------------------
test("kill_owner_only_in_body — non-owner refused in-body OwnerOnly; owner gets a pending receipt", async () => {
  const state = freshState();
  const ownerAddr = OWNER.publicKey.toBase58();
  const policy = policyPda(ownerAddr);
  seedDelegatedPolicy(state);
  const api = createTxApi(stubDeps(state));
  const killMsg = canonicalKillMessage({ policy, owner: ownerAddr, issuedAt: NOW });

  // Non-owner signature over the kill message → in-body OwnerOnly (§8.1(ii)).
  const denied = await api.kill({ policy, owner: ownerAddr, ownerSignature: signText(killMsg, STRANGER), issuedAt: NOW });
  assert.equal(denied.status, 200, "owner-only check lives in the body, not an HTTP guard");
  const deniedBody = Schemas.domainRefusal.parse(await denied.json());
  assert.equal(deniedBody.outcome, "refused", "non-owner gets no kill receipt");
  assert.equal(deniedBody.refusalReason, "OwnerOnly");
  assert.equal(state.submits, 0, "non-owner never reaches the submit edge");

  // Owner signature → receipt trip_state = killed path (§8.2 fixed set).
  const ok = await api.kill({ policy, owner: ownerAddr, ownerSignature: signText(killMsg, OWNER), issuedAt: NOW });
  assert.equal(ok.status, 200);
  const receipt = Schemas.kill.parse(await ok.json());
  assert.equal(receipt.outcome, "pending", "submit receipt never claims filled (A8)");
  assert.equal(receipt.kind, "kill");
  assert.equal(receipt.refusalReason, null);
  assert.equal(receipt.landedSlot, null, "landedSlot stays null until confirmation");
  assert.equal(receipt.network, "mainnet-fork");
  assert.equal(receipt.signature, STUB_SIG);
  assert.equal(state.submits, 1);

  // Kill on an already-killed policy → ConditionNotMet (§3.7 pre-check).
  const killed = freshState();
  seedDelegatedPolicy(killed, { tripState: "killed" });
  const killedBody = Schemas.domainRefusal.parse(
    await (
      await createTxApi(stubDeps(killed)).kill({ policy, owner: ownerAddr, ownerSignature: signText(killMsg, OWNER), issuedAt: NOW })
    ).json(),
  );
  assert.equal(killedBody.outcome, "refused");
  assert.equal(killedBody.refusalReason, "ConditionNotMet");
});

// --- pinned: rescue_topup_is_never_an_endpoint --------------------------------
test("rescue_topup_is_never_an_endpoint — topUp is a 422-class rejection, close lands a rescue receipt", async () => {
  const state = freshState();
  const ownerAddr = OWNER.publicKey.toBase58();
  const policy = policyPda(ownerAddr);
  seedDelegatedPolicy(state);
  const api = createTxApi(stubDeps(state));
  const rescueSig = (market: string, signer: Keypair, issuedAt = NOW) =>
    signText(canonicalRescueMessage({ policy, owner: ownerAddr, market, issuedAt }), signer);

  // A top-up request is malformed for this plane: §8.1(i) 4xx, never a 200 arm.
  const topUp = await api.rescue({
    policy,
    kind: "topUp",
    params: { market: "SOL-PERP" },
    owner: ownerAddr,
    ownerSignature: rescueSig("SOL-PERP", OWNER),
    issuedAt: NOW,
  });
  assert.ok(topUp.status === 404 || topUp.status === 422, `topUp must be 4xx-class, got ${topUp.status}`);
  const topUpBody = await topUp.json();
  assert.ok(
    typeof topUpBody === "object" && topUpBody !== null && "error" in topUpBody && "detail" in topUpBody,
    "422 body carries a typed rejection",
  );
  assert.match(String(topUpBody.error), /rescue_kind|unsupported|top/);
  assert.equal(String(topUpBody.detail), "topUp");
  assert.equal(state.submits, 0, "a top-up never reaches the submit edge");

  // kind: close (the only kind) — owner-signed, routed through the guardian.
  const ok = await api.rescue({
    policy,
    kind: "close",
    params: { market: "SOL-PERP" },
    owner: ownerAddr,
    ownerSignature: rescueSig("SOL-PERP", OWNER),
    issuedAt: NOW,
  });
  assert.equal(ok.status, 200);
  const receipt = Schemas.rescue.parse(await ok.json());
  assert.equal(receipt.signature, STUB_SIG);
  assert.equal(receipt.landedSlot, LANDED_SLOT);
  assert.equal(receipt.postState, "armed", "postState = trip_state read back post-landing (close does not flip it), never guessed");
  assert.equal(state.submits, 1);

  // Non-owner close → OwnerOnly in-body, no submit.
  const strangerClose = await api.rescue({
    policy,
    kind: "close",
    params: { market: "SOL-PERP" },
    owner: ownerAddr,
    ownerSignature: rescueSig("SOL-PERP", STRANGER),
    issuedAt: NOW,
  });
  const strangerBody = await strangerClose.json();
  assert.ok(typeof strangerBody === "object" && strangerBody !== null && "outcome" in strangerBody);
  assert.equal(strangerBody.outcome, "refused");
  assert.equal(strangerBody.refusalReason, "OwnerOnly");
  assert.equal(state.submits, 1);
});

// --- controller-ordered: post_only_intent_rejected_pre_chain ------------------
test("post_only_intent_rejected_pre_chain — typed refusal, no tx built, nothing submitted (A1)", async () => {
  const state = freshState();
  seedDelegatedPolicy(state);
  const api = createTxApi(stubDeps(state));

  // Authentically signed body with the kind swapped to post_only: the refusal
  // must be the KIND (pre-auth, pre-chain), not a signature failure.
  const postOnly = {
    ...signedIntentBody(AGENT),
    order: { market: "SOL-PERP", side: "Long", notionalUsd: 1000, kind: "post_only" },
  };
  const res = await api.ordersBuild(postOnly);
  assert.equal(res.status, 200, "§8.1(ii): typed refusal in-body");
  const body = Schemas.ordersBuild.parse(await res.json());
  assert.ok(!("transactionBase64" in body), "post_only builds NO transaction (A1)");
  assert.equal(body.outcome, "refused");
  assert.equal(body.refusalReason, "SlippageBandExceeded", "mapped from the program's InvalidLimitArgs abort (A1)");
  assert.equal(detailOf(body.details, "mappedAbort"), "InvalidLimitArgs");
  assert.equal(state.submits, 0, "nothing reaches the submit edge");
});

// --- controller-ordered: submit_receipt_never_fabricates_filled ---------------
test("submit_receipt_never_fabricates_filled — successful submit is pending/unknown, never filled (A8)", async () => {
  const state = freshState();
  const api = createTxApi(stubDeps(state));

  // A real offline-signed tx: build a kill-tx shape and sign it with the owner
  // key IN THE TEST (the API plane never signs) — the submit edge gets bytes.
  const tx = new Transaction({ feePayer: OWNER.publicKey, recentBlockhash: STUB_BLOCKHASH });
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }));
  tx.partialSign(OWNER);
  const signedTxBase64 = tx.serialize().toString("base64");

  const res = await api.ordersSubmit({
    signedTxBase64,
    policyPda: policyPda(OWNER.publicKey.toBase58()),
    kind: "order",
  });
  assert.equal(res.status, 200);
  const receipt = Schemas.receipt.parse(await res.json());
  assert.equal(receipt.outcome, "pending", "spec-read call: accepted-for-broadcast = pending; never filled until S-4 auth (A8)");
  assert.notEqual(receipt.outcome, "filled");
  assert.equal(receipt.landedSlot, null, "landedSlot null until confirmation (§8.2)");
  assert.equal(receipt.refusalReason, null);
  assert.equal(receipt.network, "mainnet-fork");
  assert.ok(receipt.checks.length >= 1);
  for (const check of receipt.checks) {
    assert.ok(check.check.length > 0 && typeof check.passed === "boolean" && check.detail.length > 0);
  }
  // Fixed field set: every §8.2 field present (nulls, never absent).
  for (const field of ["signature", "policyPda", "kind", "outcome", "refusalReason", "slot", "landedSlot", "asOf", "network", "checks"]) {
    assert.ok(field in receipt, `§8.2 field ${field} present`);
  }

  // Malformed submit body → §8.1(i) 400, and the submit edge is untouched.
  const submitsBefore = state.submits;
  const malformed = await api.ordersSubmit({ policyPda: policyPda(OWNER.publicKey.toBase58()), kind: "order" });
  assert.equal(malformed.status, 400);
  assert.equal(state.submits, submitsBefore);
});

// --- revoke-control unblock: orders/submit derives policyPda server-side ------
// The FE armed surface submits {signedTxBase64, policyPda: "", kind: 'revoke'}
// (StateResponse carries no PDA source, so the FE cannot supply one). The
// contract here: empty/absent policyPda derives from the signed tx's own
// Guardian instruction; a supplied value is asserted against the derivation;
// a non-base58 value stays §8.1(i) validation class.

/** Signs a belt-built revoke tx with the OWNER key exactly like the wallet. */
async function signedRevokeTxBase64(rpc: TxApiDeps["rpc"], ownerAddr: string): Promise<string> {
  const built = await buildRevokeTx(rpc, ownerAddr);
  // Wallet flow: parse the unsigned wire shape, recompile in the signer's own
  // context (a web3.js round-trip does not preserve the original message
  // bytes), then sign with the owner key. The API plane never signs.
  const parsed = Transaction.from(Buffer.from(built.transactionBase64, "base64"));
  const tx = new Transaction({ feePayer: OWNER.publicKey, recentBlockhash: parsed.recentBlockhash });
  tx.add(...parsed.instructions);
  tx.partialSign(OWNER);
  return tx.serialize().toString("base64");
}

test("submit_policy_pda_derived_from_signed_tx — empty/absent derives, receipt carries the derived PDA", async () => {
  const state = freshState();
  const deps = stubDeps(state);
  const api = createTxApi(deps);
  const ownerAddr = OWNER.publicKey.toBase58();
  const signedTxBase64 = await signedRevokeTxBase64(deps.rpc, ownerAddr);

  // Empty policyPda (the live FE shape) must derive, not 400.
  const res = await api.ordersSubmit({ signedTxBase64, policyPda: "", kind: "revoke" });
  assert.equal(res.status, 200, "empty policyPda derives server-side, never a 400");
  const receipt = Schemas.receipt.parse(await res.json());
  assert.equal(receipt.outcome, "pending");
  assert.equal(receipt.kind, "revoke");
  assert.equal(receipt.policyPda, policyPda(ownerAddr), "receipt records the PDA derived from the signed tx");

  // Absent policyPda (§8's pinned {signedTxBase64} body) derives identically.
  const absent = await api.ordersSubmit({ signedTxBase64, kind: "revoke" });
  assert.equal(absent.status, 200);
  const absentReceipt = Schemas.receipt.parse(await absent.json());
  assert.equal(absentReceipt.policyPda, policyPda(ownerAddr));
  assert.equal(state.submits, 2, "both derivable submits reached the edge");

  // No Guardian instruction in the tx + nothing supplied → nothing to derive
  // from: §8.1(i) validation rejection, the submit edge untouched.
  const bare = new Transaction({ feePayer: OWNER.publicKey, recentBlockhash: STUB_BLOCKHASH });
  bare.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }));
  bare.partialSign(OWNER);
  const undeclared = await api.ordersSubmit({ signedTxBase64: bare.serialize().toString("base64"), kind: "order" });
  assert.equal(undeclared.status, 400);
  assert.equal(state.submits, 2);
});

test("submit_policy_pda_mismatch_typed_refusal — supplied vs derived asserted, nothing broadcast", async () => {
  const state = freshState();
  const deps = stubDeps(state);
  const api = createTxApi(deps);
  const ownerAddr = OWNER.publicKey.toBase58();
  const signedTxBase64 = await signedRevokeTxBase64(deps.rpc, ownerAddr);

  // A valid base58 pubkey that is NOT the policy account the tx targets.
  const res = await api.ordersSubmit({
    signedTxBase64,
    policyPda: policyPda(STRANGER.publicKey.toBase58()),
    kind: "revoke",
  });
  assert.equal(res.status, 200, "§8.1(ii): mismatch is a typed in-body refusal, never a 400");
  const body = Schemas.ordersBuild.parse(await res.json());
  assert.ok(!("transactionBase64" in body), "mismatch refuses in-body — nothing built or broadcast");
  assert.equal(body.outcome, "refused");
  assert.equal(body.refusalReason, "UnauthorizedAgent");
  assert.equal(detailOf(body.details, "stage"), "policy_pda_mismatch");
  assert.equal(detailOf(body.details, "derived"), policyPda(ownerAddr));
  assert.equal(state.submits, 0, "a mismatched policy binding never reaches the submit edge");

  // Matching supplied PDA: existing gate-script callers stay valid.
  const ok = await api.ordersSubmit({ signedTxBase64, policyPda: policyPda(ownerAddr), kind: "revoke" });
  assert.equal(ok.status, 200);
  const receipt = Schemas.receipt.parse(await ok.json());
  assert.equal(receipt.policyPda, policyPda(ownerAddr));
  assert.equal(receipt.outcome, "pending");
  assert.equal(state.submits, 1);
});

// --- BERevokeFix Minor 1: malformed-test discrimination -----------------------
// The two malformed submit classes must be provably DISTINCT validators,
// not two bare 400s:
//   · signed-tx resend class  → invalid_type @ ["signedTxBase64"]
//   · not-base58 policyPda    → custom (the base58 refine) @ ["policyPda"]
// The ledger complaint was that the 400 fired on the missing field
// "regardless of refine" — the schema-level assertions below prove the
// refine fires even when the tx field is ALSO absent, and the boundary test
// isolates each class so the 400 is attributable to exactly one validator.
test("submit_policy_pda_malformed_stays_400 — non-base58 non-empty is §8.1(i) validation", async () => {
  const state = freshState();
  const deps = stubDeps(state);
  const api = createTxApi(deps);
  const ownerAddr = OWNER.publicKey.toBase58();
  const signedTxBase64 = await signedRevokeTxBase64(deps.rpc, ownerAddr);

  // Schema level: with a decodable tx present, the ONLY defect is the
  // policyPda value — and the issue is the refine's (custom @ policyPda),
  // never a missing-field invalid_type.
  const refine = OrdersSubmitRequest.safeParse({ signedTxBase64, policyPda: "not-base58!!", kind: "revoke" });
  assert.equal(refine.success, false);
  assert.deepEqual(
    refine.error.issues.map((issue) => ({ code: issue.code, path: issue.path[0] })),
    [{ code: "custom", path: "policyPda" }],
    "the base58 refine names the policyPda path with a custom issue",
  );
  // Control: the same body with a valid base58 value parses — the refine is
  // the gate that moved, so the boundary 400 below is attributable to it.
  assert.equal(
    OrdersSubmitRequest.safeParse({ signedTxBase64, policyPda: policyPda(ownerAddr), kind: "revoke" }).success,
    true,
  );

  // Boundary: 400 stands when the malformed field is the only defect; the
  // submit edge is untouched either way.
  const res = await api.ordersSubmit({ signedTxBase64, policyPda: "not-base58!!", kind: "revoke" });
  assert.equal(res.status, 400);
  assert.equal(state.submits, 0);
});

test("submit_malformed_classes_discriminated — resend class is invalid_type @ signedTxBase64", async () => {
  // Schema level: the historical malformed body (the ledger's complaint
  // shape — no tx at all) fails BOTH validators in one parse, on distinct
  // paths and codes: the missing field is invalid_type @ signedTxBase64
  // while the refine still fires as custom @ policyPda. One 400, two
  // distinguishable causes.
  const both = OrdersSubmitRequest.safeParse({ policyPda: "not-base58!!", kind: "revoke" });
  assert.equal(both.success, false);
  const issues = both.error.issues.map((issue) => ({ code: issue.code, path: issue.path[0] }));
  assert.ok(
    issues.some((issue) => issue.path === "signedTxBase64" && issue.code === "invalid_type"),
    "resend class: missing signedTxBase64 is invalid_type on its own path",
  );
  assert.ok(
    issues.some((issue) => issue.path === "policyPda" && issue.code === "custom"),
    "refine class fires independently of the missing field (the ledger gap, closed)",
  );
  // A well-formed resend with ONLY the tx missing fails on that class alone.
  const txOnly = OrdersSubmitRequest.safeParse({ policyPda: policyPda(OWNER.publicKey.toBase58()), kind: "revoke" });
  assert.equal(txOnly.success, false);
  assert.deepEqual(
    txOnly.error.issues.map((issue) => ({ code: issue.code, path: issue.path[0] })),
    [{ code: "invalid_type", path: "signedTxBase64" }],
  );

  // Boundary: external 400 unchanged (this is test strengthening only).
  const state = freshState();
  const api = createTxApi(stubDeps(state));
  const res = await api.ordersSubmit({ policyPda: policyPda(OWNER.publicKey.toBase58()), kind: "revoke" });
  assert.equal(res.status, 400);
  assert.equal(state.submits, 0);
});

// --- account GET + build guards ------------------------------------------------
test("account_get_and_build_guard — state by authority, NoTraderAccount, TraderAccountExists", async () => {
  const state = freshState();
  const ownerAddr = OWNER.publicKey.toBase58();
  putAccount(
    state,
    traderAccountPda(ownerAddr),
    traderData({ authority: OWNER.publicKey, positionAuthority: new PublicKey(authorityPda(ownerAddr)) }),
    PHOENIX_PROGRAM_ID,
  );
  const api = createTxApi(stubDeps(state));

  // GET /api/account?authority= — trader-account state (venue read).
  const found = await api.accountGet(ownerAddr);
  assert.equal(found.status, 200);
  const foundBody = Schemas.account.parse(await found.json());
  assert.ok("traderAccount" in foundBody, "state arm for an existing account");
  assert.equal(foundBody.positionAuthority, authorityPda(ownerAddr));
  assert.equal(foundBody.delegated, true);

  // No account → NoTraderAccount in-body (§8.1(ii)).
  const missing = await api.accountGet(STRANGER.publicKey.toBase58());
  assert.equal(missing.status, 200);
  const missingBody = Schemas.account.parse(await missing.json());
  assert.ok("outcome" in missingBody, "no account is a refusal arm, not a 404");
  assert.equal(missingBody.outcome, "refused");
  assert.equal(missingBody.refusalReason, "NoTraderAccount");

  // Build guard: account exists → TraderAccountExists refusal, nothing built.
  const exists = Schemas.accountBuild.parse(await (await api.accountBuild({ owner: ownerAddr })).json());
  assert.ok(!("transactionBase64" in exists));
  assert.equal(exists.refusalReason, "TraderAccountExists");

  // No account → builds the unsigned Phoenix trader-account creation tx.
  const fresh = freshState();
  const freshApi = createTxApi(stubDeps(fresh));
  const built = Schemas.accountBuild.parse(await (await freshApi.accountBuild({ owner: ownerAddr })).json());
  assert.ok("transactionBase64" in built, "no existing account builds the creation tx");
  const tx = Transaction.from(Buffer.from(built.transactionBase64, "base64"));
  const phoenixIx = tx.instructions.find((ix) => ix.programId.toBase58() === PHOENIX_PROGRAM_ID);
  assert.ok(phoenixIx, "creation ix targets the Phoenix program");
  assert.equal(tx.instructions[0].programId.toBase58(), ComputeBudgetProgram.programId.toBase58());
});

// --- FIX ROUND C1: limit orders encode price-BP (harness ground truth) --------
test("limit_order_price_encoded_as_bp — $30.00 → 300_000, $0.50 → 5_000 (order.rs ground truth)", async () => {
  const state = freshState();
  seedDelegatedPolicy(state);
  const api = createTxApi(stubDeps(state));
  const body = signedIntentBody(AGENT, { orderOverride: { market: "SOL-PERP", side: "Short", notionalUsd: 250, kind: "limit", limitPrice: 30 } });
  const res = await api.ordersBuild(body);
  assert.equal(res.status, 200);
  const built = Schemas.ordersBuild.parse(await res.json());
  assert.ok("transactionBase64" in built, "valid limit intent builds");
  const tx = Transaction.from(Buffer.from(built.transactionBase64, "base64"));
  const orderIx = tx.instructions.find((ix) => ix.programId.toBase58() === GUARDIAN_PROGRAM_ID);
  assert.ok(orderIx);
  // Anchor's decode returns {name, data}; the decoded args live under data.o.
  const decodedUnknown: unknown = new BorshCoder(guardianIdl() as never).instruction.decode(orderIx.data);
  if (typeof decodedUnknown !== "object" || decodedUnknown === null || !("data" in decodedUnknown)) {
    assert.fail("guardian ix must decode");
  }
  // JSON round-trip turns the decoded BN into its hex string — keeps the
  // assertion free of anchor's un-narrowable BN re-export.
  const decodedJson: unknown = JSON.parse(JSON.stringify(decodedUnknown));
  if (typeof decodedJson !== "object" || decodedJson === null || !("data" in decodedJson)) {
    assert.fail("decoded ix must carry data");
  }
  const decodedArgs: unknown = decodedJson.data;
  if (typeof decodedArgs !== "object" || decodedArgs === null || !("o" in decodedArgs)) {
    assert.fail("order ix must decode with `o` args");
  }
  const orderArgs: unknown = decodedArgs.o;
  if (typeof orderArgs !== "object" || orderArgs === null || !("limit_price_q64" in orderArgs)) {
    assert.fail("order args must carry limit_price_q64");
  }
  const limitBp: unknown = orderArgs.limit_price_q64;
  // The IDL field is misleadingly named `limit_price_q64` — the value is BP:
  // order.rs:374 (expected_bp), :905 (limit_price_q64_to_ticks(limit_bp)), IDL
  // doc "$150.00 → 1_500_000", harness pin 300_000 for $30.00.
  if (typeof limitBp !== "string") assert.fail("decoded limit price must serialize to a hex string");
  assert.equal(parseInt(limitBp, 16), 300_000, "$30.00 must encode as 300_000 bp");

  const subDollar = Schemas.ordersBuild.parse(
    await (
      await api.ordersBuild(
        signedIntentBody(AGENT, { orderOverride: { market: "SOL-PERP", side: "Short", notionalUsd: 250, kind: "limit", limitPrice: 0.5 } }),
      )
    ).json(),
  );
  assert.ok("transactionBase64" in subDollar, "sub-dollar limit builds (u64-safe at bp scale)");
});

// --- FIX ROUND I2: float-exact cents ------------------------------------------
test("usd_floats_accepted_exact_cents — 19.99/4.1/0.29 build; 19.999 rejected as malformed", async () => {
  const state = freshState();
  seedDelegatedPolicy(state);
  const api = createTxApi(stubDeps(state));
  for (const usd of [19.99, 4.1, 0.29]) {
    const res = await api.ordersBuild(signedIntentBody(AGENT, { orderOverride: { market: "SOL-PERP", side: "Long", notionalUsd: usd, kind: "market" } }));
    assert.equal(res.status, 200, `${usd} must not be rejected by float noise`);
    const body = Schemas.ordersBuild.parse(await res.json());
    assert.ok("transactionBase64" in body, `${usd} builds`);
  }
  // Over-precision USD fails the request schema before any intent work —
  // construct the raw body without signing (the schema gate precedes auth).
  const overPrecision = await api.ordersBuild({
    policy: policyPda(OWNER.publicKey.toBase58()),
    agentKey: AGENT.publicKey.toBase58(),
    order: { market: "SOL-PERP", side: "Long", notionalUsd: 19.999, kind: "market" },
    issuedAt: NOW,
    signature: "unused-before-validation",
  });
  assert.equal(overPrecision.status, 400, "3-decimal USD is still malformed input (§8.1(i))");
});

// --- FIX ROUND I3: malformed addresses are 400, never a 500 -------------------
test("malformed_addresses_rejected_4xx — garbage policy/owner never reaches a PublicKey throw", async () => {
  const state = freshState();
  seedDelegatedPolicy(state);
  const api = createTxApi(stubDeps(state));
  const garbage = "not-a-pubkey!!!";

  // Owner path (delegate build).
  const delegate = await api.delegateBuild({ mode: "delegate", owner: garbage, rope: {
    maxLeverage: 5, markets: ["SOL-PERP"], dailyLossLimitUsd: 500, maxSlippageBp: 500, autoCloseEnabled: false,
  } });
  assert.equal(delegate.status, 400, "garbage owner on delegate build is malformed input");

  // Agent path (orders build).
  const order = await api.ordersBuild(signedIntentBody(AGENT, { policy: garbage }));
  assert.equal(order.status, 400, "garbage policy on agent build is malformed input");

  // account GET query.
  const account = await api.accountGet(garbage);
  assert.equal(account.status, 400, "garbage authority on account GET is malformed input");

  // Kill body.
  const kill = await api.kill({ policy: garbage, owner: OWNER.publicKey.toBase58(), ownerSignature: "x", issuedAt: NOW });
  assert.equal(kill.status, 400, "garbage policy on kill is malformed input");
});

// --- FIX ROUND I4: owner-action signatures are fresh and single-use -----------
test("owner_action_fresh_and_single_use — replay inside window refused; stale issuedAt refused", async () => {
  const state = freshState();
  const ownerAddr = OWNER.publicKey.toBase58();
  const policy = policyPda(ownerAddr);
  seedDelegatedPolicy(state);
  const api = createTxApi(stubDeps(state));
  const killMsg = canonicalKillMessage({ policy, owner: ownerAddr, issuedAt: NOW });
  const killBody = { policy, owner: ownerAddr, ownerSignature: signText(killMsg, OWNER), issuedAt: NOW };

  const first = Schemas.kill.parse(await (await api.kill(killBody)).json());
  assert.equal(first.outcome, "pending", "first presentation builds + submits");

  // Same canonical message again inside the window → replay refused (stale
  // re-arm / re-fire protection).
  const replay = await api.kill({ ...killBody });
  assert.equal(replay.status, 200);
  const replayBody = Schemas.domainRefusal.parse(await replay.json());
  assert.equal(replayBody.refusalReason, "OwnerOnly");
  assert.equal(detailOf(replayBody.details, "stage"), "replay");

  // Issued 61 s ago → outside the window → refused before any submit.
  const staleMsg = canonicalKillMessage({ policy, owner: ownerAddr, issuedAt: NOW - 61 });
  const stale = await api.kill({ policy, owner: ownerAddr, ownerSignature: signText(staleMsg, OWNER), issuedAt: NOW - 61 });
  const staleBody = Schemas.domainRefusal.parse(await stale.json());
  assert.equal(staleBody.refusalReason, "OwnerOnly");
  assert.equal(detailOf(staleBody.details, "stage"), "window");
});

// --- FIX ROUND I5: infra failures are 502 UpstreamFatal ------------------------
test("rpc_outage_maps_to_502 — blockhash outage on build arms, revoke arm included", async () => {
  const outage = (state: StubState): TxApiDeps => {
    const deps = stubDeps(state);
    return {
      ...deps,
      rpc: {
        ...deps.rpc,
        async getLatestBlockhash() {
          throw new RpcUnavailable("getLatestBlockhash failed at the RPC edge");
        },
      },
    };
  };
  const ownerAddr = OWNER.publicKey.toBase58();

  // Delegate arm: blockhash outage → 502 (infra), not 400 (malformed).
  const delegateState = freshState();
  putAccount(
    delegateState,
    traderAccountPda(ownerAddr),
    traderData({ authority: OWNER.publicKey }),
    PHOENIX_PROGRAM_ID,
  );
  const delegateRes = await createTxApi(outage(delegateState)).delegateBuild({
    mode: "delegate",
    owner: ownerAddr,
    rope: { maxLeverage: 5, markets: ["SOL-PERP"], dailyLossLimitUsd: 500, maxSlippageBp: 500, autoCloseEnabled: false },
  });
  assert.equal(delegateRes.status, 502, "blockhash outage is infra (§10), not malformed input");
  const delegateBody = await delegateRes.json();
  assert.equal((delegateBody as { error: string }).error, "UpstreamFatal");

  // Revoke arm: guards pass, blockhash outage → 502, never an unhandled 500.
  const revokeState = freshState();
  putAccount(
    revokeState,
    traderAccountPda(ownerAddr),
    traderData({ authority: OWNER.publicKey, positionAuthority: new PublicKey(authorityPda(ownerAddr)) }),
    PHOENIX_PROGRAM_ID,
  );
  const revokeRes = await createTxApi(outage(revokeState)).delegateBuild({ mode: "revoke", owner: ownerAddr });
  assert.equal(revokeRes.status, 502, "revoke arm maps infra failure to 502");
  const revokeBody = await revokeRes.json();
  assert.equal((revokeBody as { error: string }).error, "UpstreamFatal");
});

// --- FIX ROUND F6: Upstash replay SET wire form --------------------------------
test("upstash_replay_wire_form — SET args as path segments in Redis order", async () => {
  const captured: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    captured.push(String(input));
    return new Response(JSON.stringify({ result: "OK" }), { status: 200 });
  }) as typeof fetch;
  try {
    const cache = upstashReplayCache("https://cache.example", "token");
    const fresh = await cache.setIfAbsent("belay:intent:abc123", 60);
    assert.equal(fresh, true, `"OK" result = first presentation`);
    assert.equal(captured[0], "https://cache.example/set/belay:intent:abc123/1/EX/60/NX");
  } finally {
    globalThis.fetch = realFetch;
  }
});

// --- coverage campaign (2026-12-06): behavior-bearing branches ----------------
// Every test below pins a REAL branch behavior — a typed refusal class, a
// 400/404/502 arm, a guard leg, or a builder-unit edge — through the same
// stub seams as the rest of this file. No line-execution assertions.

/** stubDeps with per-edge overrides (kept inside the file's seam family). */
function stubDepsOver(
  state: StubState,
  over: {
    rpc?: Partial<TxApiDeps["rpc"]>;
    submit?: Partial<TxApiDeps["submit"]>;
    replay?: Partial<TxApiDeps["replay"]>;
  },
): TxApiDeps {
  const deps = stubDeps(state);
  return {
    ...deps,
    rpc: { ...deps.rpc, ...over.rpc },
    submit: { ...deps.submit, ...over.submit },
    replay: { ...deps.replay, ...over.replay },
  };
}

test("owner_gate_legs_discriminated — garbage sig, future skew, dead replay cache each name their leg", async () => {
  const ownerAddr = OWNER.publicKey.toBase58();
  const policy = policyPda(ownerAddr);

  // Garbage signature bytes (ed25519.verify throws → caught → not valid).
  const garbage = freshState();
  seedDelegatedPolicy(garbage);
  const garbageRes = await createTxApi(stubDeps(garbage)).kill({
    policy,
    owner: ownerAddr,
    ownerSignature: Buffer.from("short").toString("base64"),
    issuedAt: NOW,
  });
  const garbageBody = Schemas.domainRefusal.parse(await garbageRes.json());
  assert.equal(garbageBody.refusalReason, "OwnerOnly");
  assert.equal(detailOf(garbageBody.details, "stage"), "signature_or_owner", "undecodable signature names the signature leg");

  // issuedAt too far in the FUTURE (beyond the 5 s skew) → window leg.
  const future = freshState();
  seedDelegatedPolicy(future);
  const futureAt = NOW + 3600;
  const futureMsg = canonicalKillMessage({ policy, owner: ownerAddr, issuedAt: futureAt });
  const futureRes = await createTxApi(stubDeps(future)).kill({
    policy,
    owner: ownerAddr,
    ownerSignature: signText(futureMsg, OWNER),
    issuedAt: futureAt,
  });
  const futureBody = Schemas.domainRefusal.parse(await futureRes.json());
  assert.equal(futureBody.refusalReason, "OwnerOnly");
  assert.equal(detailOf(futureBody.details, "stage"), "window");
  assert.equal(detailOf(futureBody.details, "why"), "issuedAt too far in the future", "future side of the window named distinctly");
  assert.equal(future.submits, 0);

  // Replay cache DOWN → fail-closed OwnerOnly (never an open gate).
  const down = freshState();
  seedDelegatedPolicy(down);
  const msg = canonicalKillMessage({ policy, owner: ownerAddr, issuedAt: NOW });
  const downRes = await createTxApi(
    stubDepsOver(down, { replay: { async setIfAbsent() { throw new Error("upstash 503"); } } }),
  ).kill({ policy, owner: ownerAddr, ownerSignature: signText(msg, OWNER), issuedAt: NOW });
  const downBody = Schemas.domainRefusal.parse(await downRes.json());
  assert.equal(downBody.refusalReason, "OwnerOnly");
  assert.equal(detailOf(downBody.details, "stage"), "replay_cache", "a dead replay cache fail-closes");
  assert.match(String(detailOf(downBody.details, "why")), /upstash 503/);
  assert.equal(down.submits, 0);
});

test("unknown_policy_is_404 — kill and rescue name the missing policy, never a 500", async () => {
  const state = freshState();
  seedDelegatedPolicy(state);
  const api = createTxApi(stubDeps(state));
  const ownerAddr = OWNER.publicKey.toBase58();
  const ghost = policyPda(STRANGER.publicKey.toBase58()); // well-formed PDA, no account

  const kill = await api.kill({ policy: ghost, owner: ownerAddr, ownerSignature: signText(canonicalKillMessage({ policy: ghost, owner: ownerAddr, issuedAt: NOW }), OWNER), issuedAt: NOW });
  assert.equal(kill.status, 404);
  assert.deepEqual(await kill.json(), { error: "policy_not_found", detail: ghost });

  const rescue = await api.rescue({
    policy: ghost,
    kind: "close",
    params: { market: "SOL-PERP" },
    owner: ownerAddr,
    ownerSignature: signText(canonicalRescueMessage({ policy: ghost, owner: ownerAddr, market: "SOL-PERP", issuedAt: NOW }), OWNER),
    issuedAt: NOW,
  });
  assert.equal(rescue.status, 404, "rescue 404s the missing policy before any gate work");
  assert.equal(state.submits, 0);
});

test("rescue_validation_and_market_arms — 400 shape, unknown market, MarketNotAllowed, NotDelegated, override accepted", async () => {
  const ownerAddr = OWNER.publicKey.toBase58();
  const policy = policyPda(ownerAddr);
  const rescueBody = (over: Record<string, unknown>, signer: Keypair = OWNER, market = "SOL-PERP", issuedAt = NOW) => ({
    policy,
    kind: "close",
    params: { market },
    owner: ownerAddr,
    ownerSignature: signText(canonicalRescueMessage({ policy, owner: ownerAddr, market, issuedAt }), signer),
    issuedAt,
    ...over,
  });

  // Schema arm: a body failing RescueRequest is 400 (the 422 kind gate only
  // sees a STRING kind — a non-string kind falls through to the schema).
  const malformed = freshState();
  seedDelegatedPolicy(malformed);
  const malformedApi = createTxApi(stubDeps(malformed));
  const bad = await malformedApi.rescue({ policy: "!!!" });
  assert.equal(bad.status, 400);
  assert.equal(((await bad.json()) as { error?: string }).error, "bad_request");
  // Raw-gate arm: non-string kind → schema 400 (never an unhandled throw).
  const badKind = await malformedApi.rescue({ ...rescueBody({}), ...{ kind: 42, ownerSignature: undefined } });
  assert.equal(badKind.status, 400);
  assert.equal(malformed.submits, 0);

  // Unknown market symbol → 400 (validation class).
  const unknownMarket = freshState();
  seedDelegatedPolicy(unknownMarket);
  const unknownRes = await createTxApi(stubDeps(unknownMarket)).rescue(rescueBody({}, OWNER, "NOMARKET"));
  assert.equal(unknownRes.status, 400);
  assert.match(String(((await unknownRes.json()) as { detail?: string }).detail), /unknown market symbol: NOMARKET/);

  // Market not in the policy allowlist → MarketNotAllowed refusal.
  const notAllowed = freshState();
  putAccount(notAllowed, policy, policyData({ owner: OWNER.publicKey, agents: [AGENT.publicKey], markets: [] }), GUARDIAN_PROGRAM_ID);
  putAccount(notAllowed, traderAccountPda(ownerAddr), traderData({ authority: OWNER.publicKey, positionAuthority: new PublicKey(authorityPda(ownerAddr)) }), PHOENIX_PROGRAM_ID);
  const notAllowedRes = await createTxApi(stubDeps(notAllowed)).rescue(rescueBody({}));
  const notAllowedBody = Schemas.domainRefusal.parse(await notAllowedRes.json());
  assert.equal(notAllowedBody.outcome, "refused");
  assert.equal(notAllowedBody.refusalReason, "MarketNotAllowed");

  // Seat NOT delegated → NotDelegated (position_authority still zeroed).
  const notDelegated = freshState();
  putAccount(notDelegated, policy, policyData({ owner: OWNER.publicKey, agents: [AGENT.publicKey] }), GUARDIAN_PROGRAM_ID);
  putAccount(notDelegated, traderAccountPda(ownerAddr), traderData({ authority: OWNER.publicKey }), PHOENIX_PROGRAM_ID);
  const notDelegatedRes = await createTxApi(stubDeps(notDelegated)).rescue(rescueBody({}));
  const notDelegatedBody = Schemas.domainRefusal.parse(await notDelegatedRes.json());
  assert.equal(notDelegatedBody.refusalReason, "NotDelegated");
  assert.equal(notDelegated.submits, 0);

  // A bounded override rides along: receipt lands (the clamp arm ran).
  const withOverride = freshState();
  seedDelegatedPolicy(withOverride);
  const overrideRes = await createTxApi(stubDeps(withOverride)).rescue(rescueBody({ params: { market: "SOL-PERP", maxSlippageBpOverride: 450 } }));
  assert.equal(overrideRes.status, 200, "an in-schema override rides along to the builder (the Math.min clamp arm)");
  const overrideReceipt = Schemas.rescue.parse(await overrideRes.json());
  assert.equal(overrideReceipt.postState, "armed");
});

test("rescue_landing_ambiguity_and_lost_policy_are_502 — §10 infra class, never a guessed receipt", async () => {
  const ownerAddr = OWNER.publicKey.toBase58();
  const policy = policyPda(ownerAddr);
  const rescueBody = {
    policy,
    kind: "close",
    params: { market: "SOL-PERP" },
    owner: ownerAddr,
    ownerSignature: signText(canonicalRescueMessage({ policy, owner: ownerAddr, market: "SOL-PERP", issuedAt: NOW }), OWNER),
    issuedAt: NOW,
  };

  // Confirmation never lands inside the budget → UpstreamFatal 502.
  const unconfirmed = freshState();
  seedDelegatedPolicy(unconfirmed);
  const unconfirmedRes = await createTxApi(
    stubDepsOver(unconfirmed, { submit: { async confirmTransaction() { return null; } } }),
  ).rescue(rescueBody);
  assert.equal(unconfirmedRes.status, 502, "unconfirmed landing is genuinely ambiguous — 502, never a fabricated postState");
  const unconfirmedBody = (await unconfirmedRes.json()) as { error?: string; detail?: string };
  assert.equal(unconfirmedBody.error, "UpstreamFatal");
  assert.match(String(unconfirmedBody.detail), /unconfirmed within budget/);

  // Policy account vanishes between landing and the read-back → 502
  // (postState unknowable; the evidence read must exist to answer).
  const vanished = freshState();
  seedDelegatedPolicy(vanished);
  const vanishedRes = await createTxApi(
    stubDepsOver(vanished, {
      submit: {
        async confirmTransaction() {
          vanished.accounts.clear(); // the policy read-back now finds nothing
          return { slot: LANDED_SLOT };
        },
      },
    }),
  ).rescue(rescueBody);
  assert.equal(vanishedRes.status, 502);
  assert.match(String(((await vanishedRes.json()) as { detail?: string }).detail), /post-landing policy read failed/);
});

test("kill_infra_and_submit_arms — builder outage 502, submit UpstreamFatal 502, non-infra submit error propagates", async () => {
  const ownerAddr = OWNER.publicKey.toBase58();
  const policy = policyPda(ownerAddr);
  const killBody = () => ({
    policy,
    owner: ownerAddr,
    ownerSignature: signText(canonicalKillMessage({ policy, owner: ownerAddr, issuedAt: NOW }), OWNER),
    issuedAt: NOW,
  });

  // Blockhash outage on the kill builder → 502 (never a 400/500).
  const outage = freshState();
  seedDelegatedPolicy(outage);
  const outageRes = await createTxApi(stubDepsOver(outage, { rpc: { async getLatestBlockhash() { throw new RpcUnavailable("getLatestBlockhash failed at the RPC edge: dead"); } } })).kill(killBody());
  assert.equal(outageRes.status, 502);
  assert.equal(((await outageRes.json()) as { error?: string }).error, "UpstreamFatal");

  // The submit edge itself refuses (UpstreamSubmitError) → 502.
  const submitFatal = freshState();
  seedDelegatedPolicy(submitFatal);
  const submitFatalRes = await createTxApi(
    stubDepsOver(submitFatal, { submit: { async sendRawTransaction() { throw new UpstreamSubmitError("RPC rejected the raw transaction: memo too long"); } } }),
  ).kill(killBody());
  assert.equal(submitFatalRes.status, 502);
  assert.match(String(((await submitFatalRes.json()) as { detail?: string }).detail), /memo too long/);

  // A NON-infra submit error is a programming fault: it propagates (never
  // laundered into a 4xx or a silent 200).
  const plain = freshState();
  seedDelegatedPolicy(plain);
  await assert.rejects(
    createTxApi(stubDepsOver(plain, { submit: { async sendRawTransaction() { throw new TypeError("internal: receipt assembly bug"); } } })).kill(killBody()),
    TypeError,
  );
});

test("submit_unexpected_error_propagates — orders/submit never launders a programming fault into 4xx", async () => {
  const state = freshState();
  seedDelegatedPolicy(state);
  const api = createTxApi(stubDepsOver(state, { submit: { async sendRawTransaction() { throw new RangeError("bad receipt state"); } } }));
  const ownerAddr = OWNER.publicKey.toBase58();
  const signedTxBase64 = await signedRevokeTxBase64(stubDeps(freshState()).rpc, ownerAddr);
  await assert.rejects(api.ordersSubmit({ signedTxBase64, kind: "revoke" }), RangeError);
});

test("delegate_guard_arms — missing rope 400, unknown market 400, NoTraderAccount, wrong authority", async () => {
  const ownerAddr = OWNER.publicKey.toBase58();
  const rope = {
    maxLeverage: 5,
    markets: ["SOL-PERP"],
    dailyLossLimitUsd: 500,
    maxSlippageBp: 500,
    autoCloseEnabled: false,
  };

  // delegate mode without rope → 400 (one atomic tx is the contract).
  const noRope = freshState();
  seedDelegatedPolicy(noRope);
  const noRopeRes = await createTxApi(stubDeps(noRope)).delegateBuild({ mode: "delegate", owner: ownerAddr });
  assert.equal(noRopeRes.status, 400);
  assert.match(String(((await noRopeRes.json()) as { detail?: string }).detail), /requires rope/);

  // Unknown market symbol inside rope → 400 (resolveMarkets null arm).
  const badMarket = freshState();
  seedDelegatedPolicy(badMarket);
  const badMarketRes = await createTxApi(stubDeps(badMarket)).delegateBuild({ mode: "delegate", owner: ownerAddr, rope: { ...rope, markets: ["NOMARKET"] } });
  assert.equal(badMarketRes.status, 400);
  assert.match(String(((await badMarketRes.json()) as { detail?: string }).detail), /unknown market symbol in rope/);

  // No Phoenix trader account yet → NoTraderAccount refusal (§3.1 order).
  const noAccount = freshState();
  const noAccountRes = await createTxApi(stubDeps(noAccount)).delegateBuild({ mode: "delegate", owner: ownerAddr, rope });
  const noAccountBody = Schemas.domainRefusal.parse(await noAccountRes.json());
  assert.equal(noAccountBody.refusalReason, "NoTraderAccount");

  // Claimed owner is NOT the trader-account authority → UnauthorizedAgent (S-5).
  const wrongAuthority = freshState();
  putAccount(wrongAuthority, traderAccountPda(ownerAddr), traderData({ authority: STRANGER.publicKey }), PHOENIX_PROGRAM_ID);
  const wrongRes = await createTxApi(stubDeps(wrongAuthority)).delegateBuild({ mode: "delegate", owner: ownerAddr, rope });
  const wrongBody = Schemas.domainRefusal.parse(await wrongRes.json());
  assert.equal(wrongBody.refusalReason, "UnauthorizedAgent");
  assert.equal(detailOf(wrongBody.details, "stage"), "trader_authority");
});

test("account_arms — empty authority 400, malformed build body 400, account outage 502", async () => {
  const state = freshState();
  seedDelegatedPolicy(state);
  const api = createTxApi(stubDeps(state));

  const empty = await api.accountGet("");
  assert.equal(empty.status, 400);
  assert.match(String(((await empty.json()) as { detail?: string }).detail), /authority query parameter is required/);

  const malformed = await api.accountBuild({ owner: "!!!" });
  assert.equal(malformed.status, 400);
  assert.equal(((await malformed.json()) as { detail?: string }).detail, "body must be {owner}");

  const ownerAddr = OWNER.publicKey.toBase58();
  const outage = freshState();
  const outageRes = await createTxApi(stubDepsOver(outage, { rpc: { async getLatestBlockhash() { throw new RpcUnavailable("getLatestBlockhash failed at the RPC edge: dead"); } } })).accountBuild({ owner: ownerAddr });
  assert.equal(outageRes.status, 502, "blockhash outage on the account builder is infra (§10)");
});

test("orders_build_caller_discrimination — exactly-one-caller, agent needs issuedAt+signature, owner session builds", async () => {
  const state = freshState();
  seedDelegatedPolicy(state);
  const api = createTxApi(stubDeps(state));
  const ownerAddr = OWNER.publicKey.toBase58();
  const policy = policyPda(ownerAddr);
  const order = { market: "SOL-PERP", side: "Long" as const, notionalUsd: 100, kind: "market" as const };

  // BOTH caller identities → 400 (never ambiguous).
  const both = await api.ordersBuild({ policy, owner: ownerAddr, agentKey: AGENT.publicKey.toBase58(), order, issuedAt: NOW, signature: "x" });
  assert.equal(both.status, 400);
  assert.match(String(((await both.json()) as { detail?: string }).detail), /exactly one caller/);

  // NO caller identity → 400.
  const neither = await api.ordersBuild({ policy, order });
  assert.equal(neither.status, 400);

  // Agent path without the signature fields → 400 before any chain read.
  const unsigned = await api.ordersBuild({ policy, agentKey: AGENT.publicKey.toBase58(), order, issuedAt: NOW });
  assert.equal(unsigned.status, 400);
  assert.match(String(((await unsigned.json()) as { detail?: string }).detail), /issuedAt and signature/);

  // Owner (wallet-session) path builds — the auth check names the session.
  const ownerRes = await api.ordersBuild({ policy, owner: ownerAddr, order });
  assert.equal(ownerRes.status, 200);
  const ownerBody = Schemas.ordersBuild.parse(await ownerRes.json());
  assert.ok("transactionBase64" in ownerBody);
  const sessionCheck = ownerBody.preflightChecks.find((c) => c.check === "caller_session_context");
  assert.ok(sessionCheck?.passed, "owner build carries the wallet-session context check");
});

test("orders_build_intent_format_gate — limit without price is 400 with the exact IntentFormatError text", async () => {
  const state = freshState();
  seedDelegatedPolicy(state);
  const api = createTxApi(stubDeps(state));
  // The derivation gate runs BEFORE signature verification, so the signature
  // content is irrelevant here — signedIntentBody cannot build this shape
  // (it derives the spec itself), hence the hand-rolled body.
  const res = await api.ordersBuild({
    policy: policyPda(OWNER.publicKey.toBase58()),
    agentKey: AGENT.publicKey.toBase58(),
    order: { market: "SOL-PERP", side: "Long", notionalUsd: 100, kind: "limit" },
    issuedAt: NOW,
    signature: Buffer.from("irrelevant-pre-verify").toString("base64"),
  });
  assert.equal(res.status, 400);
  assert.equal(
    ((await res.json()) as { detail?: string }).detail,
    "limit order requires limitPrice",
    "the IntentFormatError message is the 400 detail (derivation gate, pre-signature-verify)",
  );
});

test("orders_build_domain_arms — unknown market 400, absent policy, NotDelegated, MarketNotAllowed", async () => {
  const ownerAddr = OWNER.publicKey.toBase58();
  const policy = policyPda(ownerAddr);

  // Unknown market symbol → 400 (marketTail null).
  const unknown = freshState();
  seedDelegatedPolicy(unknown);
  const unknownRes = await createTxApi(stubDeps(unknown)).ordersBuild(signedIntentBody(AGENT, { orderOverride: { market: "NOMARKET" } }));
  assert.equal(unknownRes.status, 400);
  assert.match(String(((await unknownRes.json()) as { detail?: string }).detail), /unknown market symbol: NOMARKET/);

  // Owner-path build (no signature to verify) for a policy not on chain →
  // UnauthorizedAgent/allowlist "policy account absent". (The agent path
  // fails earlier, inside verifyOrderIntent's own allowlist leg.)
  const ghost = freshState();
  const ghostRes = await createTxApi(stubDeps(ghost)).ordersBuild({
    policy: policyPda(STRANGER.publicKey.toBase58()),
    owner: ownerAddr,
    order: { market: "SOL-PERP", side: "Long", notionalUsd: 100, kind: "market" },
  });
  const ghostBody = Schemas.domainRefusal.parse(await ghostRes.json());
  assert.equal(ghostBody.outcome, "refused");
  assert.equal(ghostBody.refusalReason, "UnauthorizedAgent");
  assert.equal(detailOf(ghostBody.details, "stage"), "allowlist");
  assert.equal(detailOf(ghostBody.details, "why"), "policy account absent");

  // Policy on chain but the seat was never delegated → NotDelegated.
  const notDelegated = freshState();
  putAccount(notDelegated, policy, policyData({ owner: OWNER.publicKey, agents: [AGENT.publicKey] }), GUARDIAN_PROGRAM_ID);
  putAccount(notDelegated, traderAccountPda(ownerAddr), traderData({ authority: OWNER.publicKey }), PHOENIX_PROGRAM_ID);
  const notDelegatedBody = Schemas.domainRefusal.parse(
    await (await createTxApi(stubDeps(notDelegated)).ordersBuild(signedIntentBody(AGENT))).json(),
  );
  assert.equal(notDelegatedBody.refusalReason, "NotDelegated");

  // Delegated, but the market is not allowlisted on-chain → MarketNotAllowed.
  const restricted = freshState();
  putAccount(restricted, policy, policyData({ owner: OWNER.publicKey, agents: [AGENT.publicKey], markets: [] }), GUARDIAN_PROGRAM_ID);
  putAccount(restricted, traderAccountPda(ownerAddr), traderData({ authority: OWNER.publicKey, positionAuthority: new PublicKey(authorityPda(ownerAddr)) }), PHOENIX_PROGRAM_ID);
  const restrictedBody = Schemas.domainRefusal.parse(
    await (await createTxApi(stubDeps(restricted)).ordersBuild(signedIntentBody(AGENT))).json(),
  );
  assert.equal(restrictedBody.refusalReason, "MarketNotAllowed");
});

test("orders_build_price_precision_400 — a 5-decimal limit price is a builder-class 400, never a bad bp", async () => {
  const state = freshState();
  seedDelegatedPolicy(state);
  const res = await createTxApi(stubDeps(state)).ordersBuild({
    policy: policyPda(OWNER.publicKey.toBase58()),
    agentKey: AGENT.publicKey.toBase58(),
    order: { market: "SOL-PERP", side: "Long", notionalUsd: 100, kind: "limit", limitPrice: 30.00001 },
    issuedAt: NOW,
    signature: Buffer.from("irrelevant-pre-verify").toString("base64"),
  });
  assert.equal(res.status, 400, "priceToBp refuses precision past 4 decimals — validation class");
  assert.match(String(((await res.json()) as { detail?: string }).detail), /must be a 4-decimal price/);
});

test("submit_local_shape_gate — undecodable bytes 400, unsigned tx 400, Guardian ix without a policy account 400", async () => {
  const state = freshState();
  const api = createTxApi(stubDeps(state));
  const ownerAddr = OWNER.publicKey.toBase58();

  // Bytes that do not decode as a Solana transaction → 400.
  const junk = Buffer.from("definitely not a transaction").toString("base64");
  const junkRes = await api.ordersSubmit({ signedTxBase64: junk, kind: "order" });
  assert.equal(junkRes.status, 400);
  assert.match(String(((await junkRes.json()) as { detail?: string }).detail), /does not decode as a Solana transaction/);

  // A decodable wire frame with ZERO signature slots → 400 (nothing to
  // broadcast). Handcrafted legacy frame: header 0/0/0, no keys, blockhash,
  // no instructions — what a truncated or tampered client frame decodes to.
  const zeroSig = Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.alloc(32), Buffer.from([0])]).toString("base64");
  const unsignedRes = await api.ordersSubmit({ signedTxBase64: zeroSig, kind: "order" });
  assert.equal(unsignedRes.status, 400);
  assert.match(String(((await unsignedRes.json()) as { detail?: string }).detail), /carries no signatures/);

  // A Guardian-program ix whose keys lack the policy account (index 1) →
  // nothing derivable → 400 demanding policyPda (never a guessed PDA).
  const headless = new Transaction({ feePayer: OWNER.publicKey, recentBlockhash: STUB_BLOCKHASH });
  headless.add({
    programId: new PublicKey(GUARDIAN_PROGRAM_ID),
    keys: [{ pubkey: OWNER.publicKey, isSigner: true, isWritable: true }], // index 1 missing
    data: Buffer.alloc(8),
  });
  headless.partialSign(OWNER);
  const headlessRes = await api.ordersSubmit({ signedTxBase64: headless.serialize().toString("base64"), kind: "order" });
  assert.equal(headlessRes.status, 400);
  assert.match(String(((await headlessRes.json()) as { detail?: string }).detail), /policyPda is required when the transaction carries no Guardian instruction/);
  assert.equal(state.submits, 0);
});

test("raw_pre_schema_gate_never_throws — garbage bodies are 400s, not unhandled exceptions", async () => {
  const state = freshState();
  const api = createTxApi(stubDeps(state));

  for (const body of ["junk-string", 42, null, { order: "not-an-object" }, { order: { kind: 42 } }]) {
    const res = await api.ordersBuild(body as unknown as Record<string, unknown>);
    assert.equal(res.status, 400, `ordersBuild survives ${JSON.stringify(body)}`);
  }
  for (const body of ["junk-string", { kind: 42 }]) {
    const res = await api.rescue(body as unknown as Record<string, unknown>);
    assert.equal(res.status, 400, `rescue survives ${JSON.stringify(body)} (non-close kind falls to the schema arm)`);
  }
});

test("order_intent_unit_edges — every IntentFormatError guard fires with its exact message", async () => {
  // usdToCents wraps centsOf failures as IntentFormatError naming the field.
  assert.throws(() => usdToCents(19.999, "order.notionalUsd"), IntentFormatError);
  assert.throws(() => usdToCents(19.999, "order.notionalUsd"), /order.notionalUsd must be a 2-decimal USD amount, got 19\.999/);
  assert.equal(usdToCents(19.99, "x"), 1999);

  // priceToBp: precision past 4 decimals and non-finite both refuse; exact
  // 4-decimal prices convert deterministically.
  assert.throws(() => priceToBp(30.00001, "order.limitPrice"), IntentFormatError);
  assert.throws(() => priceToBp(Number.NaN, "order.limitPrice"), IntentFormatError);
  assert.equal(priceToBp(30, "x"), "300000");
  assert.equal(priceToBp(0.5, "x"), "5000");

  // orderIntentSpec last-resort guards (A1 upstream mapping keeps these
  // unreachable through /api/orders/build — the guard is for direct callers).
  const base = { policy: "P", agentKey: "A", issuedAt: NOW };
  assert.throws(() => orderIntentSpec({ ...base, order: { market: "SOL-PERP", side: "Long", notionalUsd: 1, kind: "post_only" } }), /kind must be market\|limit/);
  assert.throws(() => orderIntentSpec({ ...base, order: { market: "BAD SYMBOL", side: "Long", notionalUsd: 1, kind: "market" } }), /market must be a symbol/);
  assert.throws(() => orderIntentSpec({ ...base, order: { market: "SOL-PERP", side: "Long", notionalUsd: 1, kind: "limit" } }), /limit order requires limitPrice/);
  assert.throws(() => orderIntentSpec({ ...base, order: { market: "SOL-PERP", side: "Long", notionalUsd: 1, kind: "market" }, issuedAt: 1.5 }), /issuedAt must be unix seconds/);
});

test("verify_intent_legs — malformed key, future skew, dead cache each refuse with a distinct stage", async () => {
  const ownerAddr = OWNER.publicKey.toBase58();
  const policy = policyPda(ownerAddr);
  const state = freshState();
  seedDelegatedPolicy(state);
  const deps = stubDeps(state);
  const intentDeps = {
    readPolicy: (p: string) => deps.rpc.getAccountInfoBase64(p).then((info) => (info === null ? null : decodePolicyAccount(Buffer.from(info.data, "base64")))),
    now: deps.now,
    replay: deps.replay,
  };

  // Malformed agent key → signature-stage refusal BEFORE any ed25519 work.
  const badKey = await verifyOrderIntent(
    intentDeps,
    { ...orderIntentSpec({ policy, agentKey: AGENT.publicKey.toBase58(), order: { market: "SOL-PERP", side: "Long", notionalUsd: 1, kind: "market" }, issuedAt: NOW }), agentKey: "not-base58!!" },
    Buffer.from("also garbage").toString("base64"),
  );
  assert.equal(badKey.ok, false);
  if (!badKey.ok) {
    assert.equal(badKey.refusalReason, "UnauthorizedAgent");
    assert.equal(badKey.details.stage, "signature");
    assert.equal(badKey.details.why, "malformed key or signature");
  }

  // Perfectly signed but issued an hour ahead → future-skew window refusal.
  const signSpec = (spec: OrderIntentSpec, signer: Keypair): string =>
    Buffer.from(ed25519.sign(new TextEncoder().encode(canonicalOrderIntent(spec)), signer.secretKey.slice(0, 32))).toString("base64");
  const futureAt = NOW + 3600;
  const futureSpec = orderIntentSpec({ policy, agentKey: AGENT.publicKey.toBase58(), order: { market: "SOL-PERP", side: "Long", notionalUsd: 1, kind: "market" }, issuedAt: futureAt });
  const future = await verifyOrderIntent(intentDeps, futureSpec, signSpec(futureSpec, AGENT));
  assert.equal(future.ok, false);
  if (!future.ok) {
    assert.equal(future.details.stage, "window");
    assert.equal(future.details.why, "issuedAt too far in the future", "the intent window names its future leg distinctly");
  }

  // Replay cache unavailable → fail-closed refusal (never an open window).
  const replaySpec = orderIntentSpec({ policy, agentKey: AGENT.publicKey.toBase58(), order: { market: "SOL-PERP", side: "Long", notionalUsd: 2, kind: "market" }, issuedAt: NOW });
  const deadCache = await verifyOrderIntent(
    {
      ...intentDeps,
      replay: { async setIfAbsent() { throw new Error("upstash down"); } },
    },
    replaySpec,
    signSpec(replaySpec, AGENT),
  );
  assert.equal(deadCache.ok, false);
  if (!deadCache.ok) {
    assert.equal(deadCache.details.stage, "replay_cache");
    assert.match(String(deadCache.details.why), /upstash down/);
  }
});

test("upstash_replay_failure_ladder — unreachable edge and HTTP failure both fail closed as ReplayCacheUnavailable", async () => {
  const realFetch = globalThis.fetch;
  try {
    // Network-level failure (fetch rejects) → ReplayCacheUnavailable.
    globalThis.fetch = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
    const cache = upstashReplayCache("https://cache.example", "tok");
    await assert.rejects(cache.setIfAbsent("k", 60), ReplayCacheUnavailable);

    // HTTP-level failure (non-OK REST response) → ReplayCacheUnavailable.
    globalThis.fetch = (async () => new Response("boom", { status: 503 })) as typeof fetch;
    await assert.rejects(cache.setIfAbsent("k", 60), ReplayCacheUnavailable);

    // REST OK with result null (SET NX lost the race) → false = replayed.
    globalThis.fetch = (async () => Response.json({ result: null })) as typeof fetch;
    assert.equal(await cache.setIfAbsent("k", 60), false, "null result means the key existed — replay detected");
    // REST OK with "OK" → true = first presentation.
    globalThis.fetch = (async () => Response.json({ result: "OK" })) as typeof fetch;
    assert.equal(await cache.setIfAbsent("k", 60), true);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("cents_of_unit_edges — float-exactness boundary throws on drift and non-finite, accepts exact", () => {
  assert.throws(() => centsOf(19.999), /must be a 2-decimal USD amount, got 19\.999/);
  assert.throws(() => centsOf(Number.NaN), /must be a 2-decimal USD amount/);
  assert.equal(centsOf(19.99), 1999);
  assert.equal(centsOf(0.29), 29);
});

// --- pinned: final-review I-1 fix wave ----------------------------------------
test("every_built_tx_speaks_the_fork_production_registry — account sets stay inside the cloned snapshot", async () => {
  // I-1: the API market registry is the FORK PRODUCTION snapshot
  // (shared/registry.ts, the clone-accounts.sh values) — never the rise SDK
  // LOCALNET fixture, whose orderbook/perp-asset-map accounts do not exist
  // on the mainnet-clone fork (the first missing-account read aborts the tx,
  // so a fixture-built order can never land through the §8 plane). Asserted
  // against the PINNED CONSTANTS — no live RPC in this test.
  const tail = marketTail("SOL-PERP");
  assert.ok(tail, "SOL-PERP resolves from the fork registry");
  assert.equal(tail.orderbook, SOL_PERP_MARKET, "orderbook is the fork-cloned production market");
  assert.equal(tail.spline, SOL_SPLINE, "spline is the fork-cloned production spline");
  assert.equal(marketTail("SOL")?.orderbook, SOL_PERP_MARKET, "the bare symbol resolves too");
  assert.equal(marketTail("BTC-PERP"), null, "unregistered symbols stay unknown");

  const ownerAddr = OWNER.publicKey.toBase58();
  const rpc: RpcClient = {
    async getLatestBlockhash() {
      return { blockhash: STUB_BLOCKHASH, lastValidBlockHeight: 310_000_300 };
    },
    async getAccountInfoBase64() {
      return null; // builders here need no guard reads
    },
  };
  const rope = { maxLeverage: 5, markets: ["SOL-PERP"], dailyLossLimitUsd: 500, maxSlippageBp: 500, autoCloseEnabled: false };
  const built = await Promise.all([
    buildDelegateTx(rpc, ownerAddr, rope, [tail]),
    buildRevokeTx(rpc, ownerAddr),
    buildOrderTx(rpc, ownerAddr, { owner: ownerAddr, market: tail, side: "Long", kind: "market", limitPriceBp: null, notionalUsdCents: 1000 }),
    buildCloseTx(rpc, ownerAddr, ownerAddr, { market: tail, maxSlippageBpOverride: null }),
    buildKillTx(rpc, ownerAddr),
    buildPolicyActionTx(rpc, ownerAddr, { action: "setLimits", limits: { rope, markets: [tail] } }),
    buildPolicyActionTx(rpc, ownerAddr, { action: "rearm" }),
    buildAccountTx(rpc, ownerAddr),
  ]);

  // Every account (and program id) each built tx references must be
  // fork-present: the pinned cloned snapshot, the owner's derived PDAs, the
  // signer, or the always-present system/compute-budget program ids.
  const forkPresent = new Set([
    SOL_PERP_MARKET,
    SOL_SPLINE,
    PERP_ASSET_MAP,
    GLOBAL_CONFIGURATION,
    LOG_AUTHORITY,
    GLOBAL_TRADER_INDEX,
    ACTIVE_TRADER_BUFFER,
    EXCHANGE_PROGRAM,
    HAWKEYE_PROGRAM_ID,
    GUARDIAN_PROGRAM_ID,
    PHOENIX_PROGRAM_ID,
    ownerAddr,
    policyPda(ownerAddr),
    authorityPda(ownerAddr),
    traderAccountPda(ownerAddr),
    "11111111111111111111111111111111", // system program
    ComputeBudgetProgram.programId.toBase58(),
  ]);
  const referenced = new Set<string>();
  for (const b of built) {
    const tx = Transaction.from(Buffer.from(b.transactionBase64, "base64"));
    for (const ix of tx.instructions) {
      referenced.add(ix.programId.toBase58());
      for (const key of ix.keys) referenced.add(key.pubkey.toBase58());
    }
  }
  const foreign = [...referenced].filter((address) => !forkPresent.has(address));
  assert.deepEqual(foreign, [], "every referenced account is fork-present (cloned snapshot or derived PDA)");

  // The negative pin: the rise LOCALNET fixture's accounts appear NOWHERE.
  const FIXTURE_ORDERBOOK = "CByKdU5zCv8Z6Wf99nv7AbfXiLk1fCptyhAkq7cTJgAD";
  const FIXTURE_PERP_ASSET_MAP = "2yLiFHyZiTj6339LJfn8PJfZPNpxdtDsq6iXi8A7Xt67";
  for (const fixture of [FIXTURE_ORDERBOOK, FIXTURE_PERP_ASSET_MAP]) {
    assert.ok(!referenced.has(fixture), `fixture account ${fixture} must never be referenced`);
  }
});
