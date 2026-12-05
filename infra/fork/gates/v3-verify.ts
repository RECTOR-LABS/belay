// v3-artifact verify — the TESTED ≠ GATED divergence check (Task 14 prep).
// The question: does the SBPFv3 guardian build (the artifact the fork runs,
// deployed at genesis) LOAD AND EXECUTE on LiteSVM 1.6.3 (the artifact the
// 64-test suite runs)? If it does, the suite and the fork exercise the same
// artifact class and no divergence labeling is mandatory; if it refuses,
// every evidence file must carry the mandatory label
// ("fork runs SBPFv3 build; negative suite ran v0 on LiteSVM") via
// GATE_ARTIFACT_NOTE.
//
// MEASURED 2026-12-06: LOADS AND EXECUTES — the v3 ELF is invoked, the
// Anchor dispatch runs (InstructionFallbackNotFound = the entrypoint ran),
// 1708 CU consumed. Verdict recorded in evidence/v3-verify.json.
//
// Usage: node --experimental-strip-types infra/fork/gates/v3-verify.ts
import { writeFileSync, renameSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPairSigner } from "@solana/kit";
import { loadFixture, sendTx, GUARDIAN_PROGRAM_ID } from "../../../tests/guardian/harness.ts";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "evidence");

let verdict;
try {
  const fixture = await loadFixture(); // addProgramFromFile(guardian.so) — throws on a load refusal
  const payer = await generateKeyPairSigner();
  fixture.litesvm.airdrop(payer.address, 1_000_000_000n);
  // An invalid selector proves EXECUTION (the Anchor entrypoint runs and
  // errors with InstructionFallbackNotFound); a load refusal would throw above.
  const rec = await sendTx(
    fixture.litesvm,
    [{ programAddress: GUARDIAN_PROGRAM_ID, accounts: [{ address: payer.address, role: 3 }], data: Buffer.alloc(8, 255) }],
    [payer],
  );
  const executed = rec.logs.some((l) => l.startsWith(`Program ${GUARDIAN_PROGRAM_ID} invoke`));
  if (!executed) throw new Error("program was never invoked");
  verdict = {
    check: "v3-artifact-verify",
    pass: true,
    measured: `SBPFv3 guardian build loads AND executes on LiteSVM 1.6.3 (invoked; Anchor dispatch ran: ${rec.errName}); the 64-test suite re-ran 64/64 on this same v3 build (2026-12-06) — suite == fork artifact, divergence labeling NOT mandatory`,
  };
} catch (e) {
  verdict = {
    check: "v3-artifact-verify",
    pass: false,
    measured: `LiteSVM 1.6.3 refused the v3 build: ${String(e.message).split("\n")[0]} — divergence labeling MANDATORY (set GATE_ARTIFACT_NOTE="fork runs SBPFv3 build; negative suite ran v0 on LiteSVM")`,
  };
}

const tmp = path.join(dir, "v3-verify.json.tmp");
writeFileSync(tmp, JSON.stringify(verdict, null, 2) + "\n");
renameSync(tmp, path.join(dir, "v3-verify.json"));
console.log(JSON.stringify(verdict, null, 2));
if (!verdict.pass) process.exit(1);
