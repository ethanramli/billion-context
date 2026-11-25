/**
 * Needle retention: exact values (paths, hashes, versions, KEY=value, issue
 * refs, URLs) the model's summary dropped are appended mechanically as one
 * DETAIL REFS line, so a weeks-later reader still sees that the value existed
 * and can search_context / decompress for it. Merges and refolds re-extract
 * from the consumed summaries, so a value survives every tier until a summary
 * the model writes keeps it in its own text.
 */
import type { CompressionBlock, CoreMessage } from "./types.js";

export const DETAIL_REFS_MARKER =
  "DETAIL REFS (exact values from the folded originals, not repeated above — search_context or decompress this block for their context):";

const PATTERNS: RegExp[] = [
  /https?:\/\/[^\s,)"'`<>\]]+/g,
  /(?:[\w.-]+[/\\])+[\w.-]+\.[A-Za-z]\w{0,5}(?::\d+(?:-\d+)?)?/g,
  /\b[\w-]+\.[A-Za-z]\w{0,5}:\d+(?:-\d+)?/g,
  /\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/g,
  /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g,
  /(?<![\d.])v?\d+\.\d+\.\d+(?:[-+][\w.]+)?(?![.\d])/g,
  /\b[A-Za-z_][\w.-]*=[^\s,;"'`]+/g,
  /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g,
  /\bE[A-Z]{4,}\b/g,
  /#\d{2,}\b/g,
];
const USER_NUMBER = /\b\d{3,}\b/g;
const MAX_LEN = 120;
const TOKEN = /[^\s"'`,;()[\]{}<>]{1,200}/g;
// bili's own per-message ref tags (tokens="756", time="2026-…") are not details.
const ACP_TAG = new RegExp("\x3cacp [^>]*>[^\x3c]*\x3c\/acp>", "g");

export function extractDetails(text: string, isUser = false): string[] {
  const hits: { at: number; v: string }[] = [];
  const patterns = isUser ? [...PATTERNS, USER_NUMBER] : PATTERNS;
  // Match per bounded token: the path and KEY=value patterns backtrack
  // quadratically over one long unbroken run (a 400K-char filler took minutes).
  for (const tok of text.replace(ACP_TAG, " ").matchAll(TOKEN))
    for (const re of patterns)
      for (const m of tok[0].matchAll(re)) {
        const v = m[0].replace(/[.:;)]+$/, "");
        if (v.length >= 3 && v.length <= MAX_LEN) hits.push({ at: tok.index + m.index, v });
      }
  hits.sort((a, b) => a.at - b.at || b.v.length - a.v.length);
  const out = new Set<string>();
  let end = -1;
  for (const h of hits) {
    if (h.at + h.v.length <= end) continue; // inside a longer match (b.ts:2 within src/b.ts:2)
    out.add(h.v);
    end = Math.max(end, h.at + h.v.length);
  }
  return [...out];
}

function stripDetailRefsSection(summary: string): string {
  const lines = summary.split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim() === DETAIL_REFS_MARKER) i++;
    else kept.push(lines[i]!);
  }
  return kept.join("\n");
}

/** Settings, endpoints, error codes and user-typed numbers matter most;
 *  hashes and versions are mostly listing noise; paths/URLs/issue refs sit
 *  between. IP is tested before version so 10.0.0.1 is not read as one. */
function kindWeight(v: string): number {
  if (/^[A-Za-z_][\w.-]*=|^\d{1,3}(?:\.\d{1,3}){3}|^E[A-Z]{4,}$|^\d+$|^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(v)) return 3;
  if (/^[0-9a-f]{7,40}$|^v?\d+\.\d+\.\d+/.test(v)) return 1;
  return 2;
}

/** Values the new summary dropped. Each source is ranked by kind plus
 *  recurrence (a value seen in several messages/blocks outranks a one-off),
 *  then sources take turns (user messages, consumed blocks, assistant, tool)
 *  so a rare value in one source is not crowded out by a noisy one.
 *  Capped at 16 per tier. */
export function collectDetailRefs(
  summary: string,
  tier: number,
  directMessages: readonly (CoreMessage | undefined)[],
  consumedBlocks: readonly (CompressionBlock | undefined)[],
  exclude: readonly string[] = [],
): string[] {
  const body = stripDetailRefsSection(summary);
  const rank = { user: 0, assistant: 2, tool: 3 } as Record<string, number>;
  const sources: { rank: number; vals: string[] }[] = [];
  for (const m of directMessages)
    if (m?.text) sources.push({ rank: rank[m.role] ?? 2, vals: extractDetails(m.text, m.role === "user") });
  for (const b of consumedBlocks)
    if (b) sources.push({ rank: 1, vals: extractDetails(b.summary) });
  sources.sort((a, b) => a.rank - b.rank);
  const seenIn = new Map<string, number>();
  for (const s of sources) for (const v of s.vals) seenIn.set(v, (seenIn.get(v) ?? 0) + 1);
  const score = (v: string): number => kindWeight(v) + 2 * (seenIn.get(v)! - 1);
  for (const s of sources) s.vals.sort((a, b) => score(b) - score(a));

  const skip = new Set(exclude);
  const out: string[] = [];
  const cap = 16 * Math.max(1, tier);
  for (let i = 0; out.length < cap && sources.some((s) => i < s.vals.length); i++)
    for (const s of sources) {
      const v = s.vals[i];
      if (v === undefined || skip.has(v) || body.includes(v)) continue;
      skip.add(v);
      out.push(v);
      if (out.length >= cap) break;
    }
  return out;
}

/** Replace any existing DETAIL REFS section (incl. a model-copied twin). */
export function appendDetailRefsSection(summary: string, refs: readonly string[], maxChars = 0): string {
  const stripped = stripDetailRefsSection(summary);
  const base = stripped.replace(/\n+$/, "");
  // Never push a summary past the compress length cap: drop the lowest-ranked refs first.
  const kept = [...refs];
  const build = () => (base ? `${base}\n\n` : "") + `${DETAIL_REFS_MARKER}\n${kept.join(", ")}`;
  while (kept.length > 0 && maxChars > 0 && build().length > maxChars) kept.pop();
  if (kept.length === 0) return stripped === summary ? summary : base;
  return build();
}
