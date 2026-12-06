// Task 4: Owner policy transitions (PROGRAM-SPEC §3.2–§3.7) — set_limits,
// add_agent, revoke_agent, set_auto_close, rearm, kill (S-2 amendment: the
// kill is Owner-only, never in the permissionless surface). Every successful
// transition emits PolicyTransition{action, previous, new, owner} (S-6).
import { deepStrictEqual, rejects, strictEqual } from "node:assert";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { BorshCoder, BN } from "@coral-xyz/anchor";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  delegateAndArm,
  DEMO_ROPE,
  decodedEvents,
  expectAbort,
  loadFixture,
  logsOf,
  policyPda,
  registerTraderAccount,
  sendTx,
  SOL_PERP_MARKET,
} from "./harness.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const idl = JSON.parse(readFileSync(path.join(repoRoot, "program", "target", "idl", "guardian.json"), "utf8"));

function policyState(svm, policyAddress) {
  const data = svm.getAccount(policyAddress.toString()).data;
  return new BorshCoder(idl).accounts.decode("Policy", Buffer.from(data));
}

function publicKey(address) {
  return address instanceof PublicKey ? address : new PublicKey(address);
}

// Sends an Owner transition instruction. The `owner` account field and the
// signer can differ — that is exactly how the non-owner abort tests exercise
// the S-6 guard with the real policy PDA in the account list.
async function ownerIx(fixture, name, args, signer, policyAddress, extraInstruction) {
  const rope = args.rope;
  const encoded = rope
    ? { rope: { ...rope, daily_loss_limit_usd_cents: new BN(rope.daily_loss_limit_usd_cents), markets_allowlist: rope.markets_allowlist.map((k) => publicKey(k)) } }
    : args;
  const data = new BorshCoder(idl).instruction.encode(name, encoded);
  const instructions = [
    {
      // Varies every transaction message so LiteSVM never rejects a repeated
      // shape as a duplicate (LiteSvmDuplicateMessage case in harness sendTx);
      // payer-signed, so no extra signature is demanded.
      programAddress: "11111111111111111111111111111111",
      accounts: [
        { address: fixture.payer.address, role: 3 },
        { address: fixture.stranger.address, role: 1 },
      ],
      data: Buffer.from(
        (() => {
          const nonce = fixture.nonce === undefined ? (fixture.nonce = 1) : ++fixture.nonce;
          const d = Buffer.alloc(12);
          d.writeUInt32LE(2, 0); // system transfer
          d.writeBigUInt64LE(BigInt(nonce), 4);
          return d;
        })(),
      ),
    },
    {
      programAddress: "3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu",
      accounts: [
        { address: signer.address, role: 3 }, // owner (signer + writable payer)
        { address: policyAddress, role: 1 },
      ],
      data,
    },
  ];
  if (extraInstruction) instructions.push(extraInstruction);
  const rec = await sendTx(fixture.litesvm, instructions, [fixture.payer, signer]);
  return rec;
}

// Happy-path call: the named owner signs their own policy. Throws on abort,
// attaching the signature for expectAbort.
async function transition(fixture, name, args, owner) {
  const policy = policyPda(owner.address);
  let sig = null;
  const rec = await ownerIx(fixture, name, args, owner, policy);
  if (!rec.ok) {
    const err = new Error(`${name} failed: ${rec.errName}`);
    err.sig = rec.sig;
    throw err;
  }
  return rec;
}

function transitionsOf(txSig, action) {
  return decodedEvents(idl, logsOf(txSig)).filter(
    (e) => e.name === "PolicyTransition" && e.data.action[action] !== undefined,
  );
}

async function armedFixture() {
  const fixture = await loadFixture();
  fixture.nonce = 0;
  const traderAccount = await registerTraderAccount(fixture, fixture.owner);
  await delegateAndArm({ fixture, traderAccount });
  return fixture;
}

const NEW_ROPE = Object.freeze({
  max_leverage: 10,
  max_slippage_bp: 250,
  daily_loss_limit_usd_cents: 100_000,
  markets_allowlist: [SOL_PERP_MARKET],
});

test("owner_set_limits_overwrites_the_rope_and_emits_previous_then_new", async () => {
  const fixture = await armedFixture();
  const { owner } = fixture;

  const rec = await transition(fixture, "set_limits", { rope: NEW_ROPE }, owner);

  const policy = policyState(fixture.litesvm, policyPda(owner.address));
  strictEqual(policy.max_leverage, NEW_ROPE.max_leverage);
  strictEqual(policy.max_slippage_bp, NEW_ROPE.max_slippage_bp);
  strictEqual(policy.daily_loss_limit_usd_cents.toNumber(), NEW_ROPE.daily_loss_limit_usd_cents);
  deepStrictEqual(
    policy.markets_allowlist.slice(0, policy.markets_allowlist_len).map((k) => k.toBase58()),
    [SOL_PERP_MARKET],
  );

  const events = transitionsOf(rec.sig, "SetLimits");
  strictEqual(events.length, 1);
  strictEqual(events[0].data.previous.max_leverage, DEMO_ROPE.max_leverage);
  strictEqual(events[0].data.previous.max_slippage_bp, DEMO_ROPE.max_slippage_bp);
  strictEqual(events[0].data.new.max_leverage, NEW_ROPE.max_leverage);
  strictEqual(events[0].data.new.max_slippage_bp, NEW_ROPE.max_slippage_bp);
  strictEqual(events[0].data.owner.toBase58(), owner.address);
});

test("invalid_set_limits_rope_aborts with InvalidLimitArgs", async () => {
  const fixture = await armedFixture();
  const { owner } = fixture;

  let sig = null;
  await rejects(async () => {
    try {
      await transition(fixture, "set_limits", { rope: { ...NEW_ROPE, max_slippage_bp: 501 } }, owner);
    } catch (err) {
      sig = err.sig;
      throw err;
    }
  });
  expectAbort(sig, "InvalidLimitArgs");

  // Both remaining bounds stay covered: leverage 0 and slippage > 500 are
  // distinct `InvalidLimitArgs` branches in validate_rope.
  await rejects(async () => {
    try {
      await transition(fixture, "set_limits", { rope: { ...NEW_ROPE, max_leverage: 0 } }, owner);
    } catch (err) {
      sig = err.sig;
      throw err;
    }
  });
  expectAbort(sig, "InvalidLimitArgs");
});

test("set_limits_empty_allowlist_aborts with InvalidLimitArgs", async () => {
  const fixture = await armedFixture();
  const { owner } = fixture;

  // validate_rope's other arm: an empty markets allowlist is a misuse abort,
  // distinct from the >500 bp and leverage-0 branches above.
  let sig = null;
  await rejects(async () => {
    try {
      await transition(fixture, "set_limits", { rope: { ...NEW_ROPE, markets_allowlist: [] } }, owner);
    } catch (err) {
      sig = err.sig;
      throw err;
    }
  });
  expectAbort(sig, "InvalidLimitArgs");

  // No partial state: the rope still reads the demo values and no
  // PolicyTransition row landed in the failed tx.
  const policy = policyState(fixture.litesvm, policyPda(owner.address));
  strictEqual(policy.max_leverage, DEMO_ROPE.max_leverage);
  strictEqual(policy.daily_loss_limit_usd_cents.toNumber(), DEMO_ROPE.daily_loss_limit_usd_cents);
  strictEqual(decodedEvents(idl, logsOf(sig)).filter((e) => e.name === "PolicyTransition").length, 0);
});

test("non_owner_set_limits_aborts with OwnerOnly", async () => {
  const fixture = await armedFixture();
  const { owner, stranger } = fixture;

  // Stranger signs over the OWNER's policy PDA: the S-6 owner guard must abort.
  let sig = null;
  await rejects(async () => {
    try {
      // Invalid rope on purpose: the S-6 guard runs FIRST, so OwnerOnly wins
      // over the InvalidLimitArgs the args would otherwise raise.
      const rec = await ownerIx(
        fixture,
        "set_limits",
        { rope: { ...NEW_ROPE, max_leverage: 0 } },
        stranger,
        policyPda(owner.address),
      );
      if (!rec.ok) {
        const err = new Error(rec.errName);
        err.sig = rec.sig;
        throw err;
      }
    } catch (err) {
      sig = err.sig;
      throw err;
    }
  });
  expectAbort(sig, "OwnerOnly");

  // No state change on abort: the rope still reads the demo values.
  const policy = policyState(fixture.litesvm, policyPda(owner.address));
  strictEqual(policy.max_leverage, DEMO_ROPE.max_leverage);
});

test("add_agent_appends_and_emits_previous_then_new", async () => {
  const fixture = await armedFixture();
  const { owner, agent } = fixture;

  const rec = await transition(fixture, "add_agent", { agent_key: publicKey(agent.address) }, owner);

  const policy = policyState(fixture.litesvm, policyPda(owner.address));
  strictEqual(policy.agents_allowlist_len, 1);
  strictEqual(policy.agents_allowlist[0].toBase58(), agent.address);

  const events = transitionsOf(rec.sig, "AddAgent");
  strictEqual(events.length, 1);
  strictEqual(events[0].data.owner.toBase58(), owner.address);
});

test("add_duplicate_agent_aborts with AlreadyDelegated", async () => {
  const fixture = await armedFixture();
  const { owner, agent } = fixture;

  await transition(fixture, "add_agent", { agent_key: publicKey(agent.address) }, owner);

  let sig = null;
  await rejects(async () => {
    try {
      await transition(fixture, "add_agent", { agent_key: publicKey(agent.address) }, owner);
    } catch (err) {
      sig = err.sig;
      throw err;
    }
  });
  expectAbort(sig, "AlreadyDelegated");
});

test("add_agent_capacity_full_aborts with InvalidLimitArgs", async () => {
  const fixture = await armedFixture();
  const { owner, agent } = fixture;

  // Fill the allowlist to MAX_AGENTS (8): the fixture agent plus 7 fresh keys.
  await transition(fixture, "add_agent", { agent_key: publicKey(agent.address) }, owner);
  for (let i = 1; i < 8; i++) {
    await transition(fixture, "add_agent", { agent_key: Keypair.generate().publicKey }, owner);
  }
  strictEqual(policyState(fixture.litesvm, policyPda(owner.address)).agents_allowlist_len, 8);

  // The 9th key hits the capacity guard — misuse abort, no partial state.
  let sig = null;
  await rejects(async () => {
    try {
      await transition(fixture, "add_agent", { agent_key: Keypair.generate().publicKey }, owner);
    } catch (err) {
      sig = err.sig;
      throw err;
    }
  });
  expectAbort(sig, "InvalidLimitArgs");

  // No partial state: the allowlist still holds exactly the 8 recorded keys
  // and the failed tx emitted no PolicyTransition row.
  const policy = policyState(fixture.litesvm, policyPda(owner.address));
  strictEqual(policy.agents_allowlist_len, 8);
  strictEqual(policy.agents_allowlist[0].toBase58(), agent.address);
  strictEqual(decodedEvents(idl, logsOf(sig)).filter((e) => e.name === "PolicyTransition").length, 0);
});

test("revoke_agent_removes_and_emits_previous_then_new", async () => {
  const fixture = await armedFixture();
  const { owner, agent } = fixture;

  await transition(fixture, "add_agent", { agent_key: publicKey(agent.address) }, owner);
  const rec = await transition(fixture, "revoke_agent", { agent_key: publicKey(agent.address) }, owner);

  const policy = policyState(fixture.litesvm, policyPda(owner.address));
  strictEqual(policy.agents_allowlist_len, 0);

  const events = transitionsOf(rec.sig, "RevokeAgent");
  strictEqual(events.length, 1);
  strictEqual(events[0].data.owner.toBase58(), owner.address);
});

test("revoke_unknown_agent_aborts with UnauthorizedAgent", async () => {
  const fixture = await armedFixture();
  const { owner, stranger } = fixture;

  let sig = null;
  await rejects(async () => {
    try {
      await transition(fixture, "revoke_agent", { agent_key: publicKey(stranger.address) }, owner);
    } catch (err) {
      sig = err.sig;
      throw err;
    }
  });
  expectAbort(sig, "UnauthorizedAgent");
});

test("set_auto_close_toggles_and_emits_previous_then_new", async () => {
  const fixture = await armedFixture();
  const { owner } = fixture;

  strictEqual(policyState(fixture.litesvm, policyPda(owner.address)).auto_close_enabled, false);
  const rec = await transition(fixture, "set_auto_close", { enabled: true }, owner);

  strictEqual(policyState(fixture.litesvm, policyPda(owner.address)).auto_close_enabled, true);
  const events = transitionsOf(rec.sig, "SetAutoClose");
  strictEqual(events.length, 1);
  strictEqual(events[0].data.owner.toBase58(), owner.address);
});

test("kill_then_rearm_moves_trip_state_armed_killed_armed_with_events", async () => {
  const fixture = await armedFixture();
  const { owner } = fixture;

  const killRec = await transition(fixture, "kill", {}, owner);
  let policy = policyState(fixture.litesvm, policyPda(owner.address));
  strictEqual(policy.trip_state.Killed !== undefined, true);

  const rearmRec = await transition(fixture, "rearm", {}, owner);
  policy = policyState(fixture.litesvm, policyPda(owner.address));
  strictEqual(policy.trip_state.Armed !== undefined, true);

  const killEvents = transitionsOf(killRec.sig, "Kill");
  strictEqual(killEvents.length, 1);
  // §3.7: kill also lands Tripped{kind: "killed", by: owner}.
  const tripped = decodedEvents(idl, logsOf(killRec.sig)).filter((e) => e.name === "Tripped");
  strictEqual(tripped.length, 1);
  strictEqual(tripped[0].data.kind.Killed !== undefined, true);
  strictEqual(tripped[0].data.condition_snapshot.by.ByOwner !== undefined, true);
  const rearmEvents = transitionsOf(rearmRec.sig, "Rearm");
  strictEqual(rearmEvents.length, 1);
  strictEqual(rearmEvents[0].data.owner.toBase58(), owner.address);
});

test("non_owner_kill_aborts with OwnerOnly and leaves trip_state unchanged (Review Focus #4)", async () => {
  const fixture = await armedFixture();
  const { owner, stranger } = fixture;

  let sig = null;
  await rejects(async () => {
    try {
      const rec = await ownerIx(fixture, "kill", {}, stranger, policyPda(owner.address));
      if (!rec.ok) {
        const err = new Error(rec.errName);
        err.sig = rec.sig;
        throw err;
      }
    } catch (err) {
      sig = err.sig;
      throw err;
    }
  });
  expectAbort(sig, "OwnerOnly");

  const policy = policyState(fixture.litesvm, policyPda(owner.address));
  strictEqual(policy.trip_state.Armed !== undefined, true);
});

test("rearm_from_armed_aborts with ConditionNotMet", async () => {
  const fixture = await armedFixture();
  const { owner } = fixture;

  let sig = null;
  await rejects(async () => {
    try {
      await transition(fixture, "rearm", {}, owner);
    } catch (err) {
      sig = err.sig;
      throw err;
    }
  });
  expectAbort(sig, "ConditionNotMet");
});

test("kill_from_killed_aborts with ConditionNotMet", async () => {
  const fixture = await armedFixture();
  const { owner } = fixture;

  await transition(fixture, "kill", {}, owner);

  let sig = null;
  await rejects(async () => {
    try {
      await transition(fixture, "kill", {}, owner);
    } catch (err) {
      sig = err.sig;
      throw err;
    }
  });
  expectAbort(sig, "ConditionNotMet");
});
