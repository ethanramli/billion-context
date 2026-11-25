import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DETAIL_REFS_MARKER,
  appendDetailRefsSection,
  collectDetailRefs,
  extractDetails,
} from "../src/detail-refs.js";
import { assignRefs } from "../src/refs.js";
import { createCore } from "../src/compress.js";
import { rewriteBlockSummary } from "../src/block-ops.js";
import { createInitialState } from "../src/state.js";
import type { Config, CoreMessage } from "../src/types.js";

const msg = (id: string, role: CoreMessage["role"], text: string): CoreMessage => ({
  id,
  role,
  contentType: "text",
  text,
});

function config(): Config {
  return {
    tiers: { enabled: true, tier2Trigger: 5, tier3Trigger: 10 },
    nudge: {
      maxContextLimitPct: 0.55,
      minContextLimitPct: 0.45,
      frequency: 5,
      iterationThreshold: 15,
      force: "soft",
      growthRatio: 0.05,
      growthFloor: 6000,
      growthCap: 50000,
      minGrowthFloor: 5000,
      minGrowthRatio: 0.45,
      emergencyThresholdPct: 0.98,
    },
    promotionThreshold: 5,
    truncate: { threshold: 1 },
    merge: { maxSummaryLength: 3000, minOldGenBlocks: 3 },
    compress: { minCompressRange: 0, maxSummaryLength: 0, minSummaryLength: 0 },
    protectedTools: [],
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    modelContextLimit: 100000,
  };
}

const detailsOf = (summary: string): string[] => {
  const lines = summary.split("\n");
  const i = lines.indexOf(DETAIL_REFS_MARKER);
  return i === -1 ? [] : lines[i + 1]!.split(", ");
};

test("extractDetails finds needle shapes and skips prose", () => {
  const got = extractDetails(
    "Crash in src/auth/token.ts:42 after bump to v2.3.1 (commit 9f3e2a1c); set STAGING_PORT=8443, see #1287 and ECONNREFUSED at https://api.example.com/v1/x.",
  );
  for (const v of ["src/auth/token.ts:42", "v2.3.1", "9f3e2a1c", "STAGING_PORT=8443", "#1287", "ECONNREFUSED", "https://api.example.com/v1/x"])
    assert.ok(got.includes(v), `missing ${v} in ${JSON.stringify(got)}`);
  assert.deepEqual(extractDetails("we decided to refactor the runner later"), []);
  assert.deepEqual(extractDetails("port 8443 please"), []);
  assert.deepEqual(extractDetails("port 8443 please", true), ["8443"]);
});

test("collectDetailRefs keeps only what the summary dropped, capped per tier", () => {
  const m = msg("a", "tool", "files: src/a.ts:1 src/b.ts:2 src/c.ts:3");
  assert.deepEqual(collectDetailRefs("touched src/a.ts:1", 1, [m], []), ["src/b.ts:2", "src/c.ts:3"]);
  const many = msg("b", "tool", Array.from({ length: 40 }, (_, i) => `lib/f${i}.ts:${i + 1}`).join(" "));
  assert.equal(collectDetailRefs("x", 1, [many], []).length, 16);
  assert.equal(collectDetailRefs("x", 2, [many], []).length, 32);
});

test("a rare user value is not crowded out by a noisy tool output", () => {
  const noisy = msg("t", "tool", Array.from({ length: 40 }, (_, i) => `lib/f${i}.ts:${i + 1}`).join(" "));
  const user = msg("u", "user", "the staging port is 8443");
  assert.equal(collectDetailRefs("x", 1, [noisy, user], [])[0], "8443");
});

test("within a noisy source, a setting outranks paths and hashes that came first", () => {
  const paths = Array.from({ length: 20 }, (_, i) => `lib/f${i}.ts:${i + 1}`).join(" ");
  const out = collectDetailRefs("x", 1, [msg("t", "tool", `9f3e2a1c ${paths} API_TIMEOUT=30s`)], []);
  assert.equal(out[0], "API_TIMEOUT=30s");
  assert.equal(out.includes("9f3e2a1c"), false, "low-value hash falls past the cap");
});

test("a value repeated across sources outranks a one-off of the same kind", () => {
  const out = collectDetailRefs("x", 1, [
    msg("a", "assistant", "lib/x.ts:1 lib/y.ts:2"),
    msg("b", "assistant", "still failing at lib/y.ts:2"),
  ], []);
  assert.deepEqual(out, ["lib/y.ts:2", "lib/x.ts:1"]);
});

test("appendDetailRefsSection replaces a twin and leaves clean summaries byte-identical", () => {
  assert.equal(appendDetailRefsSection("plain\n", []), "plain\n");
  const once = appendDetailRefsSection("s", ["a.ts:1"]);
  assert.equal(once, `s\n\n${DETAIL_REFS_MARKER}\na.ts:1`);
  assert.equal(appendDetailRefsSection(once, ["b.ts:2"]), `s\n\n${DETAIL_REFS_MARKER}\nb.ts:2`);
  assert.equal(appendDetailRefsSection(once, []), "s");
});

test("a needle dropped at tier 1 survives a block merge whose summary also drops it", () => {
  const core = createCore();
  const state = createInitialState();
  const messages = [
    msg("u1", "user", "the prod db is pg-main-7 at DB_HOST=10.4.2.17, use v14.9.0"),
    msg("a1", "assistant", "noted, migrating now"),
    msg("u2", "user", "now fix the flaky test in tests/sync.test.ts:88"),
    msg("a2", "assistant", "fixed"),
  ];
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;

  const r1 = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00002", summary: "user gave prod db details; migration started", topic: "a" }],
    messages,
    state,
    config: config(),
  });
  assert.equal(r1.result.errors.length, 0, JSON.stringify(r1.result.errors));
  assert.deepEqual(detailsOf(r1.state.blocks[0]!.summary), ["DB_HOST=10.4.2.17", "v14.9.0"]);

  const r2 = core.applyCompression({
    ranges: [{ startRef: "m00003", endRef: "m00004", summary: "fixed flaky test tests/sync.test.ts:88", topic: "b" }],
    messages,
    state: r1.state,
    config: config(),
  });
  assert.equal(r2.result.errors.length, 0, JSON.stringify(r2.result.errors));
  assert.equal(r2.state.blocks[1]!.summary.includes(DETAIL_REFS_MARKER), false, "nothing dropped, no section");

  const merged = core.applyCompression({
    ranges: [{ startRef: "b1", endRef: "b2", summary: "db migration + test fix done", topic: "c" }],
    messages,
    state: r2.state,
    config: config(),
  });
  assert.equal(merged.result.errors.length, 0, JSON.stringify(merged.result.errors));
  const final = merged.state.blocks.find((b) => b.active)!;
  const kept = detailsOf(final.summary);
  for (const v of ["DB_HOST=10.4.2.17", "v14.9.0", "tests/sync.test.ts:88"])
    assert.ok(kept.includes(v), `merge lost ${v}: ${JSON.stringify(kept)}`);
});

test("acp_rewrite keeps the DETAIL REFS the old summary carried; same body is a no-op", () => {
  const core = createCore();
  const state = createInitialState();
  const messages = [
    msg("u1", "user", "the prod db is at DB_HOST=10.4.2.17, use v14.9.0"),
    msg("a1", "assistant", "noted"),
  ];
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  const r = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00002", summary: "user gave prod db details", topic: "a" }],
    messages,
    state,
    config: config(),
  });
  const id = r.state.blocks[0]!.blockId;
  const same = rewriteBlockSummary(r.state, id, "user gave prod db details");
  assert.equal(same.ok, false, "rewriting the body alone is identical once the section is carried");

  const ok = rewriteBlockSummary(r.state, id, "prod db details given (v14.9.0)");
  assert.equal(ok.ok, true);
  assert.deepEqual(detailsOf(r.state.blocks[0]!.summary), ["DB_HOST=10.4.2.17"], "dropped value carried, value now in body not repeated");
});

test("extractDetails stays linear on a long unbroken run (preflight 420K filler hung)", () => {
  const t0 = performance.now();
  extractDetails("FILLER_".repeat(60000) + " a.b.c-d.".repeat(20000));
  const ms = performance.now() - t0;
  assert.ok(ms < 5000, `took ${ms.toFixed(0)}ms`);
  assert.deepEqual(extractDetails('{"url":"https://x.io/a","f":"src/a.ts:3","k":"DB_PORT=5432"}'), ["https://x.io/a", "src/a.ts:3", "DB_PORT=5432"]);
});

test("DETAIL REFS never push a summary past the length cap, and skip bili's own ref tags", () => {
  const out = appendDetailRefsSection("short body", ["DB_PORT=5432", "src/a.ts:3", "https://x.io/a"], 200);
  assert.ok(out.length <= 200, `got ${out.length}`);
  assert.ok(out.startsWith("short body"));
  assert.equal(appendDetailRefsSection("short body", ["DB_PORT=5432"], 20), "short body");
  assert.deepEqual(extractDetails('\x3cacp tokens="756" type="text"\x3em00001\x3c/acp\x3e\nhello', true), []);
});
