// Task 2: test harness contract — PDAs derivable from the PROGRAM-SPEC §4 seeds,
// refusal-landing assertion helpers per the §7 landing model.
import { createHash } from "node:crypto";
import { deepStrictEqual, strictEqual, throws } from "node:assert";
import test from "node:test";
import {
  assertRefusalLanded,
  authorityPda,
  delegateAndArm,
  expectAbort,
  expectRefusal,
  GUARDIAN_PROGRAM_ID,
  loadFixture,
  parseGuardianEvents,
  policyPda,
  sendTx,
} from "./harness.ts";

// Anchor event wire shape: 8-byte sha256("event:<Name>") discriminator, then borsh payload.
// The synthetic payloads here carry exactly the first field the harness decodes —
// the `reason` enum variant index (u8) for Refusal.
function eventLog(name, payloadBytes) {
  const disc = createHash("sha256").update(`event:${name}`).digest().subarray(0, 8);
  const data = Buffer.concat([disc, Buffer.from(payloadBytes)]);
  return `Program data: ${data.toString("base64")}`;
}

// Skipped until Task 3 lands `create_policy_and_delegate` (plan-mandated time-boxed skip;
// Task 3 un-skips this in its Step 4).
test("delegateAndArm returns PDAs derivable from the PROGRAM-SPEC §4 seeds", { skip: "create_policy_and_delegate lands in Task 3" }, async () => {
  const fixture = await loadFixture();
  const { owner } = fixture;

  const { policyPda: landedPolicy, authorityPda: landedAuthority } = await delegateAndArm({ fixture, traderAccount: owner.address });

  strictEqual(landedPolicy, policyPda(owner.address));
  strictEqual(landedAuthority, authorityPda(owner.address));
});

test("expectAbort maps a real program abort to its Anchor error name", async () => {
  const { litesvm, payer } = await loadFixture();

  // The stub program has no instruction routers yet: any 8-byte discriminator aborts
  // with Anchor's InstructionFallbackNotFound — a real abort with a real error name.
  const tx = await sendTx(litesvm, [{ programAddress: GUARDIAN_PROGRAM_ID, accounts: [], data: new Uint8Array(8).fill(9) }], [payer]);

  expectAbort(tx.sig, "InstructionFallbackNotFound");
  throws(() => expectAbort(tx.sig, "OwnerOnly"), /expected abort with OwnerOnly/);
});

test("successful transactions record their logs, so refusal parsing has real input", async () => {
  const { litesvm, payer, stranger } = await loadFixture();

  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint32(0, 2, true); // system transfer
  view.setBigUint64(4, 2_000_000_000n, true);
  const tx = await sendTx(
    litesvm,
    [{ programAddress: "11111111111111111111111111111111", accounts: [{ address: payer.address, role: 1 }, { address: stranger.address, role: 1 }], data }],
    [payer],
  );

  strictEqual(tx.ok, true);
  strictEqual(tx.logs.some((line) => line.includes("success")), true);
});

test("expectRefusal rejects a transaction that failed", async () => {
  const { litesvm, payer } = await loadFixture();

  const tx = await sendTx(litesvm, [{ programAddress: GUARDIAN_PROGRAM_ID, accounts: [], data: new Uint8Array(8).fill(7) }], [payer]);

  throws(() => expectRefusal(tx.sig, "UnauthorizedAgent"), /successful transaction/);
});

test("refusal-landing assertion matches the Refusal reason and rejects OrderSettled-bearing logs", () => {
  const refusalOnly = [
    `Program ${GUARDIAN_PROGRAM_ID} invoke [1]`,
    eventLog("Refusal", [3]),
    `Program ${GUARDIAN_PROGRAM_ID} consumed 5000 of 200000 compute units`,
  ];
  deepStrictEqual(parseGuardianEvents(refusalOnly), { refusalReasons: ["MarketNotAllowed"], orderSettled: false });

  assertRefusalLanded(refusalOnly, "MarketNotAllowed");
  throws(() => assertRefusalLanded(refusalOnly, "UnauthorizedAgent"), /Refusal reason UnauthorizedAgent/);

  const withSettled = [...refusalOnly, eventLog("OrderSettled", [0])];
  throws(() => assertRefusalLanded(withSettled, "MarketNotAllowed"), /OrderSettled/);
});
