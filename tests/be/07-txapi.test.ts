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

import {
  createTxApi,
  type TxApiDeps,
  canonicalKillMessage,
  canonicalRescueMessage,
} from "../../services/txapi.ts";
import { orderIntentSpec, canonicalOrderIntent } from "../../services/order-intent.ts";
import {
  policyPda,
  authorityPda,
  traderAccountPda,
  GUARDIAN_PROGRAM_ID,
  PHOENIX_PROGRAM_ID,
} from "../../services/tx-build.ts";
import { Schemas } from "../../shared/schemas/api.ts";

// Deterministic lab keypairs (fresh each run; seeds never leave this file).
function seededKeypair(seed: string): Keypair {
  return Keypair.fromSeed(createHash("sha256").update(seed).digest());
}
const OWNER = seededKeypair("belay-t7-owner");
const AGENT = seededKeypair("belay-t7-agent");
const STRANGER = seededKeypair("belay-t7-stranger");

const SOL_MARKET = "CByKdU5zCv8Z6Wf99nv7AbfXiLk1fCptyhAkq7cTJgAD"; // fixture SOL-PERP orderbook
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
  const markets = opts.markets ?? [new PublicKey(SOL_MARKET)];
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
  overrides: { agentKey?: string; issuedAt?: number } = {},
): Record<string, unknown> {
  const req = {
    policy: policyPda(OWNER.publicKey.toBase58()),
    agentKey: overrides.agentKey ?? AGENT.publicKey.toBase58(),
    order: { market: "SOL-PERP", side: "Long" as const, notionalUsd: 1000, kind: "market" as const },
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
  const killMsg = canonicalKillMessage({ policy, owner: ownerAddr });

  // Non-owner signature over the kill message → in-body OwnerOnly (§8.1(ii)).
  const denied = await api.kill({ policy, owner: ownerAddr, ownerSignature: signText(killMsg, STRANGER) });
  assert.equal(denied.status, 200, "owner-only check lives in the body, not an HTTP guard");
  const deniedBody = Schemas.domainRefusal.parse(await denied.json());
  assert.equal(deniedBody.outcome, "refused", "non-owner gets no kill receipt");
  assert.equal(deniedBody.refusalReason, "OwnerOnly");
  assert.equal(state.submits, 0, "non-owner never reaches the submit edge");

  // Owner signature → receipt trip_state = killed path (§8.2 fixed set).
  const ok = await api.kill({ policy, owner: ownerAddr, ownerSignature: signText(killMsg, OWNER) });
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
    await (await createTxApi(stubDeps(killed)).kill({ policy, owner: ownerAddr, ownerSignature: signText(killMsg, OWNER) })).json(),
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
  const rescueSig = (market: string, signer: Keypair) =>
    signText(canonicalRescueMessage({ policy, owner: ownerAddr, market }), signer);

  // A top-up request is malformed for this plane: §8.1(i) 4xx, never a 200 arm.
  const topUp = await api.rescue({
    policy,
    kind: "topUp",
    params: { market: "SOL-PERP" },
    owner: ownerAddr,
    ownerSignature: rescueSig("SOL-PERP", OWNER),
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
