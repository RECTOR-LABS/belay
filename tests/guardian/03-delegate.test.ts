// Task 3: G-1 delegation and G-4 revocation over the real Phoenix binaries.
// The proof bar: `position_authority` re-read from the REAL Phoenix trader
// account after each transaction (LiteSVM).
import { strictEqual, deepStrictEqual, rejects } from "node:assert";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { BorshCoder } from "@coral-xyz/anchor";
import { buildDelegateTraderIx } from "@ellipsis-labs/rise";
import { PublicKey } from "@solana/web3.js";
import {
  authorityPda,
  decodedEvents,
  delegateAndArm,
  DEMO_ROPE,
  expectAbort,
  loadFixture,
  logsOf,
  policyPda,
  registerTraderAccount,
  revokeDelegation,
  sendTx,
  SOL_PERP_MARKET,
  traderAccountPda,
  traderSeats,
} from "./harness.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const idl = JSON.parse(readFileSync(path.join(repoRoot, "program", "target", "idl", "guardian.json"), "utf8"));

function policyState(svm, policyAddress) {
  const data = svm.getAccount(policyAddress.toString ? policyAddress.toString() : String(policyAddress)).data;
  return new BorshCoder(idl).accounts.decode("Policy", Buffer.from(data));
}

function isZero(bytes) {
  return bytes.every((b) => b === 0);
}

function toBytes(address) {
  return new PublicKey(address).toBytes();
}

async function armedFixture() {
  const fixture = await loadFixture();
  const traderAccount = await registerTraderAccount(fixture, fixture.owner);
  return { fixture, traderAccount };
}

test("owner_can_delegate — the Phoenix seat moves to the authority PDA and the policy mirrors the rope", async () => {
  const { fixture, traderAccount } = await armedFixture();
  const { litesvm, owner } = fixture;

  // Pre-state: the freshly registered trader account holds no third-party seat.
  const pre = traderSeats(litesvm, traderAccount);
  deepStrictEqual(pre.authority, toBytes(owner.address));
  const authorityBytes = toBytes(authorityPda(owner.address));
  strictEqual(isZero(pre.positionAuthority) || Buffer.from(pre.positionAuthority).equals(Buffer.from(pre.authority)), true);

  const { policyPda: landedPolicy, authorityPda: landedAuthority, rope, txSig } = await delegateAndArm({ fixture, traderAccount });

  // G-1 proof: re-read the REAL Phoenix trader account after the transaction.
  const post = traderSeats(litesvm, traderAccount);
  deepStrictEqual(post.authority, toBytes(owner.address));
  deepStrictEqual(post.positionAuthority, authorityBytes);
  strictEqual(landedAuthority, authorityPda(owner.address));
  strictEqual(landedPolicy, policyPda(owner.address));

  // Policy account mirrors the rope (and the O-3 auto-close default).
  const policy = policyState(litesvm, landedPolicy);
  strictEqual(policy.owner_wallet.toBase58(), owner.address);
  strictEqual(policy.max_leverage, rope.max_leverage);
  strictEqual(policy.daily_loss_limit_usd_cents.toNumber(), DEMO_ROPE.daily_loss_limit_usd_cents);
  deepStrictEqual(policy.markets_allowlist.slice(0, policy.markets_allowlist_len).map((k) => k.toBase58()), [SOL_PERP_MARKET]);
  strictEqual(policy.auto_close_enabled, false);
  strictEqual(policy.trip_state.Armed !== undefined, true);
  strictEqual(policy.delegate_state.PolicyPda !== undefined, true);
  strictEqual(policy.agents_allowlist_len, 0);
  strictEqual(policy.baseline, null);

  // PolicyTransition{action: create_policy_and_delegate, previous: null, new: rope}.
  const transitions = decodedEvents(idl, logsOf(txSig)).filter((e) => e.name === "PolicyTransition");
  strictEqual(transitions.length, 1);
  strictEqual(transitions[0].data.action.CreatePolicyAndDelegate !== undefined, true);
  strictEqual(transitions[0].data.previous, null);
  strictEqual(transitions[0].data.new.max_leverage, rope.max_leverage);
  strictEqual(transitions[0].data.owner.toBase58(), owner.address);
});

test("double_delegate_aborts with AlreadyDelegated", async () => {
  const { fixture, traderAccount } = await armedFixture();

  const first = await delegateAndArm({ fixture, traderAccount });

  // A second arm over the same seat is misuse: the guard must land BEFORE the
  // policy account is (re)allocated, and abort with the typed error. The rope
  // differs from the first arm so LiteSVM does not reject the transaction as a
  // duplicate of it (that failure surfaces as LiteSvmDuplicateMessage in
  // harness sendTx, not as a program abort).
  let txSig = null;
  await rejects(async () => {
    try {
      await delegateAndArm({ fixture, traderAccount, rope: { max_leverage: 6 } });
    } catch (err) {
      txSig = err.sig ?? first.txSig;
      throw err;
    }
  });
  expectAbort(txSig, "AlreadyDelegated");
});

test("revoke_restores_wallet — G-4 in ONE transaction, no program cooperation", async () => {
  const { fixture, traderAccount } = await armedFixture();
  const { litesvm, owner } = fixture;

  await delegateAndArm({ fixture, traderAccount });
  strictEqual(Buffer.from(traderSeats(litesvm, traderAccount).positionAuthority).equals(Buffer.from(toBytes(authorityPda(owner.address)))), true);

  const { txSig } = await revokeDelegation({ fixture, traderAccount });

  // G-4 proof: the seat is back with the wallet, and the PolicyTransition
  // records the revoke with its previous snapshot.
  const post = traderSeats(litesvm, traderAccount);
  deepStrictEqual(post.positionAuthority, toBytes(owner.address));
  const transitions = decodedEvents(idl, logsOf(txSig)).filter((e) => e.name === "PolicyTransition");
  strictEqual(transitions.length, 1);
  strictEqual(transitions[0].data.action.RevokeDelegation !== undefined, true);
  strictEqual(transitions[0].data.previous.max_leverage, DEMO_ROPE.max_leverage);
});

function paddingInstruction(fixture, owner) {
  return {
    programAddress: "11111111111111111111111111111111",
    accounts: [
      { address: owner.address, role: 3 },
      { address: fixture.stranger.address, role: 1 },
    ],
    data: Buffer.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]),
  };
}

test("revoke_when_not_delegated_aborts with NotDelegated", async () => {
  const { fixture, traderAccount } = await armedFixture();
  const { owner } = fixture;

  // Without a live delegation there is nothing to revoke; a full
  // delegate-then-revoke cycle leaves the seat back with the wallet.
  await delegateAndArm({ fixture, traderAccount });
  await revokeDelegation({ fixture, traderAccount });

  let txSig = null;
  await rejects(async () => {
    try {
      // A padding instruction varies the message so LiteSVM does not reject it
      // as a duplicate of the first revoke (LiteSvmDuplicateMessage case).
      await revokeDelegation({ fixture, traderAccount, extraInstruction: paddingInstruction(fixture, owner) });
    } catch (err) {
      txSig = err.sig;
      throw err;
    }
  });
  expectAbort(txSig, "NotDelegated");
});

test("a third-party delegation on the trader account blocks arming (SPEC-BE §6 inverse guard)", async () => {
  const fixture = await loadFixture();
  const { litesvm, payer, owner } = fixture;
  const traderAccount = await registerTraderAccount(fixture, owner);

  // Delegate the seat to a stranger key with Phoenix's own instruction,
  // wallet-signed, no belt participation.
  const stranger = fixture.stranger.address;
  const ix = buildDelegateTraderIx({
    traderWallet: owner.address,
    traderAccount,
    newPositionAuthority: stranger,
  });
  const rec = await sendTx(litesvm, [ix], [owner]);
  strictEqual(rec.ok, true);

  let txSig = null;
  await rejects(async () => {
    try {
      await delegateAndArm({ fixture, traderAccount });
    } catch (err) {
      txSig = err.sig;
      throw err;
    }
  });
  expectAbort(txSig, "AlreadyDelegated");
});
