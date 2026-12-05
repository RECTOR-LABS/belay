// tests/be/03-ledger.test.ts — Task 3 contract tests: idempotent ledger
// insert by event_id (A-1/A-3), network-scoped rows that never mix fork and
// mainnet data (§9 fork-RPC targeting), slot-ordered paging (§4 timestamp
// and slot semantics), and cursor get/set. Runs on PGlite (embedded
// Postgres) with the real Drizzle schema + migrations — zero credentials.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { createLedger, createCursors } from "../../db/repos/ledger.ts";
import { events, snapshots } from "../../db/schema.ts";
import { count, eq } from "drizzle-orm";

async function freshDb() {
  const client = new PGlite();
  const db = drizzle(client);
  await migrate(db, { migrationsFolder: "db/drizzle" });
  return db;
}

const FORK = "mainnet-fork";

function forkEvent(overrides = {}) {
  return {
    eventId: "sigA-1",
    signature: "sigA",
    ixIndex: 1,
    policyPda: "policy1",
    slot: 100,
    kind: "order",
    payload: { market: "SOL-PERP" },
    digestSha256: "aa".repeat(32),
    network: FORK,
    ...overrides,
  };
}

test("insert_is_idempotent", async () => {
  const db = await freshDb();
  const ledger = createLedger(db);
  const first = await ledger.insert(forkEvent());
  const second = await ledger.insert(forkEvent());
  assert.equal(first, true, "first insert lands");
  assert.equal(second, false, "duplicate event_id is a no-op (A-1)");
  const [{ n }] = await db.select({ n: count() }).from(events);
  assert.equal(n, 1);

  // Layer-1 identity is DB-enforced per network: same (network, signature,
  // ix_index) with a different event_id encoding still no-ops (F1).
  const reencoded = await ledger.insert(
    forkEvent({ eventId: "diff-encoding-same-identity" }),
  );
  assert.equal(reencoded, false, "conflict on (network, signature, ix_index)");
  const [{ n: n2 }] = await db.select({ n: count() }).from(events);
  assert.equal(n2, 1);
});

test("snapshot_write_is_idempotent", async () => {
  const db = await freshDb();
  const row = {
    policyPda: "policy1",
    equityUsdCents: 123_456,
    takenAt: new Date("2026-12-05T00:00:00Z"),
    writer: "keeper",
    signature: "sigSnap",
    network: FORK,
    slot: 900,
  };
  await db.insert(snapshots).values(row).onConflictDoNothing();
  await db.insert(snapshots).values(row).onConflictDoNothing(); // retried write
  const rows = await db.select().from(snapshots);
  assert.equal(rows.length, 1, "one baseline candidate per (network, policy, slot, writer)");
});

test("network_field_unmixes_rows", async () => {
  const db = await freshDb();
  const ledger = createLedger(db);
  await ledger.insert(forkEvent());
  // Same signature/ix on the live network: distinct event_id, network mainnet.
  await ledger.insert(forkEvent({ eventId: "sigA-2", network: "mainnet" }));
  const forkPage = await ledger.page("policy1", null, 10, FORK);
  assert.equal(forkPage.events.length, 1, "mainnet row invisible to fork query");
  assert.equal(forkPage.events[0].network, FORK);
  const mainnetPage = await ledger.page("policy1", null, 10, "mainnet");
  assert.equal(mainnetPage.events.length, 1);
  assert.equal(mainnetPage.events[0].eventId, "sigA-2");
  // Direct count: two rows stored, never merged.
  const [{ n }] = await db.select({ n: count() }).from(events);
  assert.equal(n, 2);
  const forkRows = await db.select().from(events).where(eq(events.network, FORK));
  assert.equal(forkRows.length, 1);
});

test("page_is_slot_ordered", async () => {
  const db = await freshDb();
  const ledger = createLedger(db);
  // Insert descending on purpose; page must return slot-ascending.
  await ledger.insert(forkEvent({ eventId: "s3", signature: "s3", slot: 300 }));
  await ledger.insert(forkEvent({ eventId: "s1", signature: "s1", slot: 100 }));
  await ledger.insert(forkEvent({ eventId: "s2", signature: "s2", slot: 200 }));
  const page1 = await ledger.page("policy1", null, 2, FORK);
  assert.deepEqual(
    page1.events.map((e) => e.slot),
    [100, 200],
    "slot-ascending order",
  );
  assert.notEqual(page1.nextCursor, null, "more rows → nextCursor");
  const page2 = await ledger.page("policy1", page1.nextCursor, 2, FORK);
  assert.deepEqual(
    page2.events.map((e) => e.slot),
    [300],
  );
  assert.equal(page2.nextCursor, null, "exhausted → null nextCursor");

  // bySlotRange is slot-ordered and bounded by [from, to].
  const range = await ledger.bySlotRange("policy1", 150, 300, FORK);
  assert.deepEqual(range.map((e) => e.slot), [200, 300]);

  // cursors round-trip: set overwrites (upsert), get reads back.
  const cursors = createCursors(db);
  assert.equal(await cursors.get("stream1", "entity1"), null);
  await cursors.set("stream1", "entity1", 4242, 7);
  assert.deepEqual(await cursors.get("stream1", "entity1"), {
    lastSlot: 4242,
    lastSeq: 7,
  });
  await cursors.set("stream1", "entity1", 4300, 8);
  assert.deepEqual(await cursors.get("stream1", "entity1"), {
    lastSlot: 4300,
    lastSeq: 8,
  });
});
