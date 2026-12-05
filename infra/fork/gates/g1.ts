// G-1: delegate signs in target wallets — `create_policy_and_delegate` on the
// labelled fork with a FRESH wallet: the tx succeeds, the PolicyTransition
// event lands, and an on-chain re-read of the Phoenix trader account shows
// position_authority == authority_pda (the delegation seat).
//
// Precondition folded in (Task 12 watch item): the fresh `register_trader`
// MUST NOT be permission/activity-blocked by the cloned GlobalConfiguration —
// it is the same transaction G-1 depends on, so its landing is asserted here
// and a refusal stops the gate with the exact constraint (fork-state
// decision, not a code fix — see common.ts registerTraderChecked).
import { strict as assert } from "node:assert";
import {
  authorityPda,
  delegateIx,
  freshWallet,
  guardianEvents,
  preflight,
  registerTraderChecked,
  runGate,
  sendAndConfirm,
  sendExpectingOutcome,
  traderAccountPda,
  traderSeats,
  enumVariantName,
} from "./common.ts";

await runGate("G-1", async () => {
  await preflight();

  const owner = await freshWallet();

  // Watch item (Task 12 carry): fresh initialize_trader on the fork.
  const reg = await registerTraderChecked(owner.publicKey, owner);
  const seatsAfterRegister = await traderSeats(traderAccountPda(owner.publicKey));
  assert(seatsAfterRegister.authority.equals(owner.publicKey), "register_trader did not seat the owner as authority");

  // G-1 proper: create_policy_and_delegate with the demo rope.
  const del = await sendAndConfirm([delegateIx(owner.publicKey)], [owner], "create_policy_and_delegate");
  const events = guardianEvents(del.logs);
  const transition = events.find((e) => e.name === "PolicyTransition");
  assert(transition, `PolicyTransition event missing from the delegate tx logs: ${JSON.stringify(events.map((e) => e.name))}`);
  assert(
    enumVariantName(transition.data.action) === "CreatePolicyAndDelegate",
    `unexpected PolicyTransition action ${JSON.stringify(transition.data.action)}`,
  );
  assert(transition.data.owner.equals(owner.publicKey), "PolicyTransition.owner mismatch");

  // On-chain re-read: the delegation seat took the trader account's
  // position_authority.
  const seats = await traderSeats(traderAccountPda(owner.publicKey));
  const authority = authorityPda(owner.publicKey);
  assert(
    seats.positionAuthority.equals(authority),
    `position_authority is ${seats.positionAuthority.toBase58()}, expected authority_pda ${authority.toBase58()}`,
  );

  return {
    signature: del.sig,
    slot: del.slot,
    measured: `fresh-wallet register_trader unblocked (watch item); position_authority == authority_pda ${authority.toBase58()} re-read on-chain; PolicyTransition emitted`,
  };
});
