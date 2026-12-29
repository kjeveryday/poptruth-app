// ── Unified line diff ─────────────────────────────────────────────────────────
//
// What the Sources page shows the owner after a save: the change to each file, in the
// form `git diff` would print it, so what they read is what they will commit. The files
// are a few hundred lines and a save touches a handful, so a plain LCS over the region
// between the common prefix and suffix is plenty. No dependency, no git binary.

const CONTEXT = 3;

type Op = { kind: ' ' | '-' | '+'; text: string; a: number; b: number };

function lines(text: string): string[] {
  const out = text.split('\n');
  if (out.at(-1) === '') out.pop();
  return out;
}

function editScript(a: string[], b: string[]): Op[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const n = endA - start;
  const m = endB - start;
  // lcs[i][j] = LCS length of a[start+i..endA) and b[start+j..endB)
  const width = m + 1;
  const lcs = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * width + j] =
        a[start + i] === b[start + j]
          ? lcs[(i + 1) * width + j + 1]! + 1
          : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
    }
  }

  const ops: Op[] = [];
  for (let k = 0; k < start; k++) ops.push({ kind: ' ', text: a[k]!, a: k, b: k });
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[start + i] === b[start + j]) {
      ops.push({ kind: ' ', text: a[start + i]!, a: start + i, b: start + j });
      i++;
      j++;
    } else if (i < n && (j === m || lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!)) {
      // Deletions before additions, as git prints them.
      ops.push({ kind: '-', text: a[start + i]!, a: start + i, b: start + j });
      i++;
    } else {
      ops.push({ kind: '+', text: b[start + j]!, a: start + i, b: start + j });
      j++;
    }
  }
  for (let k = 0; k < a.length - endA; k++) {
    ops.push({ kind: ' ', text: a[endA + k]!, a: endA + k, b: endB + k });
  }
  slide(ops);
  return ops;
}

const indent = (text: string): number => (text.trim() === '' ? 99 : text.length - text.trimStart().length);

/**
 * A run of added (or removed) lines can often sit in several places with the same meaning: one
 * JSON object inserted between two others can be shown starting at its `{` or at the previous
 * entry's `"category"`. Like git's indent heuristic, slide each run to where its first and last
 * lines are least indented, so an added entry reads as one `{ ... },` block.
 */
function slide(ops: Op[]): void {
  let i = 0;
  while (i < ops.length) {
    const kind = ops[i]!.kind;
    if (kind === ' ') {
      i++;
      continue;
    }
    let end = i;
    while (end < ops.length && ops[end]!.kind === kind) end++;
    let start = i;
    // Slide up as far as possible, then try every position on the way down.
    while (start > 0 && ops[start - 1]!.kind === ' ' && ops[start - 1]!.text === ops[end - 1]!.text) {
      ops[start - 1]!.kind = kind;
      ops[end - 1]!.kind = ' ';
      start--;
      end--;
    }
    let best = start;
    let bestScore = indent(ops[start]!.text) + indent(ops[end - 1]!.text);
    let s = start;
    let e = end;
    while (e < ops.length && ops[e]!.kind === ' ' && ops[e]!.text === ops[s]!.text) {
      ops[s]!.kind = ' ';
      ops[e]!.kind = kind;
      s++;
      e++;
      const score = indent(ops[s]!.text) + indent(ops[e - 1]!.text);
      if (score < bestScore) {
        bestScore = score;
        best = s;
      }
    }
    // Back to the best position.
    while (s > best) {
      s--;
      e--;
      ops[s]!.kind = kind;
      ops[e]!.kind = ' ';
    }
    i = e;
  }
  // Line numbers follow the final placement.
  let a = 0;
  let b = 0;
  for (const op of ops) {
    op.a = a;
    op.b = b;
    if (op.kind !== '+') a++;
    if (op.kind !== '-') b++;
  }
}

/** `git diff`-style unified diff of one file. Empty string when nothing changed. */
export function unifiedDiff(path: string, before: string, after: string): string {
  if (before === after) return '';
  const ops = editScript(lines(before), lines(after));
  const changed = ops.map((op, i) => (op.kind === ' ' ? -1 : i)).filter((i) => i >= 0);

  // Group changes whose context windows touch into one hunk.
  const hunks: [number, number][] = [];
  for (const idx of changed) {
    const from = Math.max(0, idx - CONTEXT);
    const to = Math.min(ops.length - 1, idx + CONTEXT);
    const last = hunks.at(-1);
    if (last && from <= last[1] + 1) last[1] = to;
    else hunks.push([from, to]);
  }

  const out = [`--- a/${path}`, `+++ b/${path}`];
  for (const [from, to] of hunks) {
    const slice = ops.slice(from, to + 1);
    const aCount = slice.filter((o) => o.kind !== '+').length;
    const bCount = slice.filter((o) => o.kind !== '-').length;
    const aStart = aCount === 0 ? slice[0]!.a : slice.find((o) => o.kind !== '+')!.a + 1;
    const bStart = bCount === 0 ? slice[0]!.b : slice.find((o) => o.kind !== '-')!.b + 1;
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`);
    for (const op of slice) out.push(`${op.kind}${op.text}`);
  }
  return `${out.join('\n')}\n`;
}
