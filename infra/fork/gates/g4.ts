// G-4: revoke restores — ONE owner-signed transaction (`revoke_delegation`)
// returns the Phoenix trader account's position_authority to the owner, with
// no program cooperation beyond the single guardian instruction.
// Self-contained: delegates on a fresh wallet first, then revokes, so the
// gate is re-runnable and measures the restore itself.
import { strict as assert } from "node:assert";
import {
  authorityPda,
  delegateIx,
  freshWallet,
  guardianEvents,
  preflight,
  registerTraderChecked,
  revokeIx,
  runGate,
  sendAndConfirm,
  traderAccountPda,
  traderSeats,
  enumVariantName,
} from "./common.ts";

await runGate("G-4", async () => {
  await preflight();

  const owner = await freshWallet();
  await registerTraderChecked(owner.publicKey, owner);
  await sendAndConfirm([delegateIx(owner.publicKey)], [owner], "create_policy_and_delegate");
  const delegated = await traderSeats(traderAccountPda(owner.publicKey));
  assert(
    delegated.positionAuthority.equals(authorityPda(owner.publicKey)),
    "precondition failed: delegation seat absent before the revoke leg",
  );

  // G-4 proper: the restore is ONE transaction.
  const rev = await sendAndConfirm([revokeIx(owner.publicKey)], [owner], "revoke_delegation");
  const transition = guardianEvents(rev.logs).find((e) => e.name === "PolicyTransition");
  assert(transition, "PolicyTransition event missing from the revoke tx logs");
  assert(
    enumVariantName(transition.data.action) === "RevokeDelegation",
    `unexpected PolicyTransition action ${JSON.stringify(transition.data.action)}`,
  );

  const restored = await traderSeats(traderAccountPda(owner.publicKey));
  assert(
    restored.positionAuthority.equals(owner.publicKey),
    `position_authority is ${restored.positionAuthority.toBase58()}, expected the owner ${owner.publicKey.toBase58()}`,
  );

  return {
    signature: rev.sig,
    slot: rev.slot,
    measured: `one-transaction revoke restored position_authority == owner ${owner.publicKey.toBase58()}`,
  };
});
