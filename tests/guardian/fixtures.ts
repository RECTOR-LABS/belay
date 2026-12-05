// Fixture smoke test: load LiteSVM with the real Phoenix protocol binaries
// (phoenix_eternal, phoenix_hawkeye, dumped from mainnet into .cache/binaries/ on
// first run) against the phoenix-rise-litesvm-test fixture `default-localnet.json`
// shipped inside @ellipsis-labs/rise 0.13.0, and print the pinned program ids.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { strictEqual } from "node:assert";
import test from "node:test";
import { LiteSVM } from "litesvm";

const MAINNET_RPC = "https://api.mainnet-beta.solana.com";

export const PHOENIX_PROGRAM_ID = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
export const HAWKEYE_PROGRAM_ID = "RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const binariesDir = path.join(repoRoot, ".cache", "binaries");
const binary = (name) => path.join(binariesDir, name);

function dumpProgram(programId, outFile) {
  if (existsSync(outFile)) return;
  mkdirSync(binariesDir, { recursive: true });
  const res = spawnSync(
    "solana",
    ["-u", MAINNET_RPC, "program", "dump", programId, outFile],
    { encoding: "utf8" },
  );
  if (res.status !== 0 || !existsSync(outFile)) {
    throw new Error(`solana program dump ${programId} failed: ${res.stderr || res.stdout}`);
  }
}

function loadFixture() {
  const require = createRequire(import.meta.url);
  const risePkgJson = require.resolve("@ellipsis-labs/rise/package.json");
  const fixturePath = path.join(path.dirname(risePkgJson), "test-fixtures", "default-localnet.json");
  return JSON.parse(require("node:fs").readFileSync(fixturePath, "utf8"));
}

test("litesvm loads the real Phoenix binaries from the default-localnet fixture", () => {
  const fixture = loadFixture();

  strictEqual(fixture.programs.phoenixEternal, PHOENIX_PROGRAM_ID);

  dumpProgram(PHOENIX_PROGRAM_ID, binary("phoenix_eternal.so"));
  dumpProgram(HAWKEYE_PROGRAM_ID, binary("phoenix_hawkeye.so"));

  const svm = new LiteSVM();
  svm.addProgramFromFile(PHOENIX_PROGRAM_ID, binary("phoenix_eternal.so"));
  svm.addProgramFromFile(HAWKEYE_PROGRAM_ID, binary("phoenix_hawkeye.so"));

  const phoenix = svm.getAccount(PHOENIX_PROGRAM_ID);
  const hawkeye = svm.getAccount(HAWKEYE_PROGRAM_ID);

  console.log(`Phoenix program: ${PHOENIX_PROGRAM_ID} (${phoenix.data.length} bytes)`);
  console.log(`Hawkeye program: ${HAWKEYE_PROGRAM_ID} (${hawkeye.data.length} bytes)`);
  console.log(`Fixture: ${fixture.name} (schemaVersion ${fixture.schemaVersion})`);
});
