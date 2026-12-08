// tests/be/12-owner-message-mirror.test.ts — the drift-guard over the
// deliberate txapi mirror (SDD final-review wave, I3): lib/owner-actions.ts
// restates services/txapi.ts's canonical owner-action messages because the
// client may not import the server module (SPEC-FE §1) — txapi is the
// authority, owner-actions the mirror, and the two MUST stay byte-identical
// (the wallet signs exactly the bytes the API verifies). The comment
// enforcing that is not a check; this test is: every builder in the mirror
// must return the same bytes as its txapi home for the same input, args
// included (the policy builder's `args` flow through each module's private
// canonicalJson — stable-key sorting must match too).
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  canonicalKillMessage as mirrorKill,
  canonicalRescueMessage as mirrorRescue,
  canonicalPolicyMessage as mirrorPolicy,
} from "../../lib/owner-actions.ts";
import {
  canonicalKillMessage,
  canonicalRescueMessage,
  canonicalPolicyMessage,
} from "../../services/txapi.ts";

const input = {
  policy: "3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu",
  owner: "4Nd1mBQtrMJVYVfKf2PJy9NZ8Z1tA9cWRmAThuMt3wfq",
  market: "SOL-PERP",
  issuedAt: 1765026000,
};

// Multi-key, unsorted, with nesting: exercises the stable-key canonicalJson
// behind the policy message (object keys sort lexicographically, arrays keep
// order) — a sorting drift between the two modules breaks equality here.
const args = { slippageBp: 200, markets: ["SOL-PERP", "BTC-PERP"], zLast: { b: 2, a: 1 } };

test("kill message mirror is byte-identical to txapi", () => {
  const message = { policy: input.policy, owner: input.owner, issuedAt: input.issuedAt };
  assert.equal(mirrorKill(message), canonicalKillMessage(message));
});

test("rescue message mirror is byte-identical to txapi", () => {
  const message = {
    policy: input.policy,
    owner: input.owner,
    market: input.market,
    issuedAt: input.issuedAt,
  };
  assert.equal(mirrorRescue(message), canonicalRescueMessage(message));
});

test("policy message mirror is byte-identical to txapi (canonicalJson args)", () => {
  const message = {
    action: "setLimits",
    policy: input.policy,
    owner: input.owner,
    args,
    issuedAt: input.issuedAt,
  };
  assert.equal(mirrorPolicy(message), canonicalPolicyMessage(message));
});
