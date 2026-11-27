// solve.js — a fast drop-in for makefun-diff 1.0.0 (MIT).
//
// Returns make.fun's own patch of { old, new }, byte for byte the same as
// makefun-diff 1.0.0's diffPatch, from the same Myers greedy search with the
// same tie-breaks: the deletion wins when a deletion and an insertion reach
// the same point, no diagonal is pruned at the edges, and every run of equal
// lines is followed as far as it goes. The speed comes from four changes,
// none of which touches the search itself:
//
// 1. The baseline keeps a whole path object — a linked list of components —
//    per diagonal per distance, one or two allocations per step, which is
//    most of its time on these cases (about 7 million steps for an edit
//    distance near 4,000). This keeps the furthest point of every diagonal
//    of every distance in one flat Int32Array, the V-trace, and rebuilds the
//    one winning path by walking the trace backwards. Nothing is allocated
//    inside the search loop, and the trace is a plain local, never captured
//    by a closure, so the loop stays in registers.
// 2. Lines are interned to integer ids (one shared map for both texts), so
//    the snake's line test is one Int32Array load and one integer compare
//    instead of a string comparison.
// 3. One distance of the search is its own function, called once per
//    distance, so it is optimized normally with full type feedback instead
//    of through on-stack replacement of one long run.
// 4. The tokenizer slices each line out of its text (with its "\n", the last
//    one without when the text does not end in one) instead of rebuilding it
//    with a template literal.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

/** Int32 sentinel for "this diagonal was not reached at this distance".
 * 2^30: no stored s = x + 1 (those run 0..N, N far below 2^30) can hold it,
 * so `s < N` and `s < M + k + 1` are exactly the candidate tests, and the
 * sentinel never wins a tie. */
const UNDEF = 0x40000000;

const KEEP = '=';
const DELETE = '-';
const INSERT = '+';

/**
 * A text's lines as integer ids, each with its "\n" (the last one without,
 * when the text does not end in one). `ids` maps a line string to its id,
 * shared by both texts; `table` holds the line string of each id, so the
 * patch can write the lines back out.
 */
function tokenize(text, ids, table) {
  const out = [];
  let start = 0;
  for (;;) {
    const nl = text.indexOf('\n', start);
    let line;
    if (nl === -1) {
      if (start >= text.length) break;
      line = text.slice(start);
      start = text.length;
    } else {
      line = text.slice(start, nl + 1);
      start = nl + 1;
    }
    let id = ids.get(line);
    if (id === undefined) {
      id = table.length;
      ids.set(line, id);
      table.push(line);
    }
    out.push(id);
    if (nl === -1) break;
  }
  return Int32Array.from(out);
}

/**
 * One distance of the greedy search: for d, each diagonal k from -d to d in
 * steps of 2, the furthest point a path of d edits reaches on k. Returns
 * k + d + 1 when a diagonal reaches the ends of both texts, else 0. Kept as
 * its own function, one call per distance, so it is optimized normally with
 * full type feedback instead of through on-stack replacement of one long run.
 */
function stepD(prev, cur, d, N, M, a, b) {
  // prev is V[d-1] (length 2d-1, index k + d - 1), cur is V[d] (length
  // 2d+1, index k + d). The trace stores s = x + 1 (0..N for a reached
  // diagonal); UNDEF is a value no reached diagonal can hold, so each
  // candidate test is one compare: deletion from sD is possible exactly
  // when sD < N, insertion from sI exactly when sI < M + k + 1. The
  // deletion's new x is sD, the insertion's is sI - 1, and the deletion
  // wins the tie, as before.
  // k = -d: insertion only, from prev[0] (V[d-1][-d+1]).
  {
    const sI = prev[0];
    if (sI < M - d + 1) {
      let xx = sI - 1;
      let yy = xx + d;
      while (a[xx + 1] === b[yy + 1]) { xx++; yy++; }
      cur[0] = xx + 1;
      if (xx + 1 >= N && yy + 1 >= M) return 1;
    } else {
      cur[0] = UNDEF;
    }
  }
  // Interior diagonals: both candidates exist as slots.
  for (let k = -d + 2, p = 0; k <= d - 2; k += 2, p += 2) {
    const sD = prev[p];
    const sI = prev[p + 2];
    const canDel = sD < N;
    const canIns = sI < M + k + 1;
    if (!canDel && !canIns) { cur[k + d] = UNDEF; continue; }
    const byDel = canDel ? sD : -2;
    const byIns = canIns ? sI - 1 : -2;
    let xx = byDel >= byIns ? sD : sI - 1;
    let yy = xx - k;
    while (a[xx + 1] === b[yy + 1]) { xx++; yy++; }
    cur[k + d] = xx + 1;
    if (xx + 1 >= N && yy + 1 >= M) return k + d + 1;
  }
  // k = d: deletion only, from prev[2d-2] (V[d-1][d-1]).
  {
    const sD = prev[2 * d - 2];
    if (sD < N) {
      let xx = sD;
      let yy = xx - d;
      while (a[xx + 1] === b[yy + 1]) { xx++; yy++; }
      cur[2 * d] = xx + 1;
      if (xx + 1 >= N && yy + 1 >= M) return 2 * d + 1;
    } else {
      cur[2 * d] = UNDEF;
    }
  }
  return 0;
}

// Reusable scratch for the V-trace rows. Rows are Int32Array views carved out
// of this one buffer, so carving a row costs no allocation and no zero-fill:
// the buffer is zero-filled once when it is created or grown, and every slot
// of every row is written by stepD, so stale bytes from an earlier case are
// never read. The buffer persists across cases in the same process and grows
// to the largest case seen; a case that outgrows it falls back to fresh row
// arrays for the rows past the end, which is correct, only slower.
let scratch = null;
let scratchFor = 0; // entries the scratch was sized for (the largest total
// trace size seen so far: (D + 1) * (D + 1) entries)

/**
 * The edit runs of a[0 .. N), b[0 .. M): [{ kind, count }] in order,
 * strictly alternating kinds, no zero counts — the same runs makefun-diff's
 * editRuns returns for the same region.
 */
function searchRuns(a, N, b, M) {
  // Padded id arrays: aa[N] = -1 and bb[M] = -2 are ids no real line holds,
  // so every snake loop is one compare with no bounds checks; the loop
  // stops at a text's end because the sentinel never equals a real line.
  const aa = new Int32Array(N + 1);
  aa.set(a);
  aa[N] = -1;
  const bb = new Int32Array(M + 1);
  bb.set(b);
  bb[M] = -2;
  // The V-trace, one Int32Array per distance: rows[d] is V[d], index k + d,
  // holding s = x + 1 of the furthest point, UNDEF when the diagonal was
  // not reached. Rows are views into the reusable scratch buffer while they
  // fit, so the trace costs no per-row allocation and no per-row zero-fill.
  const rows = [];
  if (scratch === null || scratch.length < scratchFor) {
    scratch = new Int32Array(Math.max(scratchFor, 1 << 22));
  }
  let off = 0;
  const row0 = new Int32Array(scratch.buffer, 0, 1);
  off = 1;

  // d = 0: the snake from (-1, -1) on diagonal 0.
  let x = -1;
  let y = -1;
  while (aa[x + 1] === bb[y + 1]) { x++; y++; }
  row0[0] = x + 1;
  rows[0] = row0;
  if (x + 1 >= N && y + 1 >= M) return x + 1 > 0 ? [{ kind: KEEP, count: x + 1 }] : [];

  let D = -1;
  let kStar = 0;
  for (let d = 1; d <= N + M; d++) {
    const len = 2 * d + 1;
    let cur;
    if (off + len <= scratch.length) {
      cur = new Int32Array(scratch.buffer, off * 4, len);
      off += len;
    } else {
      cur = new Int32Array(len);
    }
    rows[d] = cur;
    const hit = stepD(rows[d - 1], cur, d, N, M, aa, bb);
    if (hit !== 0) { D = d; kStar = hit - d - 1; break; }
  }
  if (D === -1) throw new Error('makefun-diff: the search ended without reaching both ends');
  // Remember how much trace this case needed, so the next case sizes the
  // scratch for it up front.
  if ((D + 1) * (D + 1) > scratchFor) scratchFor = (D + 1) * (D + 1);

  // Walk the trace backwards from (D, kStar), collecting the runs in reverse.
  const rev = [];
  let d = D;
  let k = kStar;
  x = rows[D][kStar + D] - 1;
  y = x - kStar;
  while (d > 0) {
    const prev = rows[d - 1];
    const hasDel = k > -d;
    const hasIns = k < d;
    let sD = UNDEF;
    let sI = UNDEF;
    if (hasDel) sD = prev[k + d - 2];
    if (hasIns) sI = prev[k + d];
    const canDel = hasDel && sD < N;
    const canIns = hasIns && sI < M + k + 1;
    const byDel = canDel ? sD : -2;
    const byIns = canIns ? sI - 1 : -2;
    const isDel = byDel >= byIns;
    const xE = isDel ? sD : sI - 1;
    if (x - xE > 0) rev.push({ kind: KEEP, count: x - xE });
    if (isDel) { rev.push({ kind: DELETE, count: 1 }); x = sD - 1; k = k - 1; }
    else { rev.push({ kind: INSERT, count: 1 }); x = sI - 1; k = k + 1; }
    y = x - k;
    d--;
  }
  if (x + 1 > 0) rev.push({ kind: KEEP, count: x + 1 });
  // Reverse into forward order, merging runs of one kind.
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const r = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/** make.fun's own patch of input.old into input.new (the baseline's rule). */
function diffPatch(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const ids = new Map();
  const table = [];
  const a = tokenize(input.old, ids, table);
  const b = tokenize(input.new, ids, table);
  const n = a.length;
  const m = b.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...searchRuns(a.subarray(prefix, n - suffix), n - prefix - suffix, b.subarray(prefix, m - suffix), m - prefix - suffix));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  // Only the last line of each text can lack its newline, so only it takes "%".
  const oldBare = n > 0 && !table[a[n - 1]].endsWith('\n');
  const newBare = m > 0 && !table[b[m - 1]].endsWith('\n');
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci++) {
      const c = h[ci];
      for (; at < c.o; at++) {
        const line = table[a[at]];
        out.push(at === n - 1 && oldBare ? `=${line}\n%\n` : `=${line}`);
      }
      for (let j = 0; j < c.dels; j++) {
        const line = table[a[c.o + j]];
        out.push(c.o + j === n - 1 && oldBare ? `-${line}\n%\n` : `-${line}`);
      }
      for (let j = 0; j < c.ins; j++) {
        const line = table[b[c.p + j]];
        out.push(c.p + j === m - 1 && newBare ? `+${line}\n%\n` : `+${line}`);
      }
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) {
      const line = table[a[at]];
      out.push(at === n - 1 && oldBare ? `=${line}\n%\n` : `=${line}`);
    }
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  return diffPatch(input);
}
