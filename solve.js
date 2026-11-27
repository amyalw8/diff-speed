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

/** Int32 sentinel for "this diagonal was not reached at this distance". -2, never
 * a furthest point (those run from -1 up), and a Smi, so the loop's compares
 * stay monomorphic and the function stays optimized. */
const UNDEF = -2;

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
function stepD(tr, d, N, M, a, b) {
  const base = d * d;
  const basePrev = (d - 1) * (d - 1);
  // idx is V[d][k]'s slot; pDel is V[d-1][k-1]'s slot, pDel + 2 V[d-1][k+1]'s.
  for (let k = -d, idx = base, pDel = basePrev - 2; k <= d; k += 2, idx += 2, pDel += 2) {
    const hasDel = k > -d;
    const hasIns = k < d;
    let xDel = UNDEF;
    let xIns = UNDEF;
    if (hasDel) xDel = tr[pDel];
    if (hasIns) xIns = tr[pDel + 2];
    const canDel = hasDel && xDel !== UNDEF && xDel + 1 < N;
    const canIns = hasIns && xIns !== UNDEF && xIns - k < M;
    if (!canDel && !canIns) { tr[idx] = UNDEF; continue; }
    // The candidate further into the old text, and the deletion on a tie.
    const byDel = canDel ? xDel + 1 : -2;
    const byIns = canIns ? xIns : -2;
    let xx = byDel >= byIns ? xDel + 1 : xIns;
    let yy = xx - k;
    while (yy + 1 < M && xx + 1 < N && a[xx + 1] === b[yy + 1]) { xx++; yy++; }
    tr[idx] = xx;
    if (xx + 1 >= N && yy + 1 >= M) return k + d + 1;
  }
  return 0;
}

/**
 * The edit runs of a[0 .. N), b[0 .. M): [{ kind, count }] in order,
 * strictly alternating kinds, no zero counts — the same runs makefun-diff's
 * editRuns returns for the same region.
 */
function searchRuns(a, N, b, M) {
  // The V-trace: V[d] lives at indices [d*d, d*d + 2*d]; entry (d, k) sits at
  // d*d + k + d. It grows geometrically as the search reaches further.
  let cap = 1 << 20;
  let tr = new Int32Array(cap);

  // d = 0: the snake from (-1, -1) on diagonal 0.
  let x = -1;
  let y = -1;
  while (y + 1 < M && x + 1 < N && a[x + 1] === b[y + 1]) { x++; y++; }
  tr[0] = x;
  if (x + 1 >= N && y + 1 >= M) return x + 1 > 0 ? [{ kind: KEEP, count: x + 1 }] : [];

  let D = -1;
  let kStar = 0;
  for (let d = 1; d <= N + M; d++) {
    const need = (d + 1) * (d + 1);
    if (need > cap) {
      let nc = cap;
      while (nc < need) nc *= 2;
      const nt = new Int32Array(nc);
      nt.set(tr);
      tr = nt;
      cap = nc;
    }
    const hit = stepD(tr, d, N, M, a, b);
    if (hit !== 0) { D = d; kStar = hit - d - 1; break; }
  }
  if (D === -1) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the trace backwards from (D, kStar), collecting the runs in reverse.
  const rev = [];
  let d = D;
  let k = kStar;
  x = tr[D * D + kStar + D];
  y = x - kStar;
  while (d > 0) {
    const basePrev = (d - 1) * (d - 1);
    const hasDel = k > -d;
    const hasIns = k < d;
    let xDel = UNDEF;
    let xIns = UNDEF;
    if (hasDel) xDel = tr[basePrev + k + d - 2];
    if (hasIns) xIns = tr[basePrev + k + d];
    const canDel = hasDel && xDel !== UNDEF && xDel + 1 < N;
    const canIns = hasIns && xIns !== UNDEF && xIns - k < M;
    const byDel = canDel ? xDel + 1 : -2;
    const byIns = canIns ? xIns : -2;
    const isDel = byDel >= byIns;
    const xE = isDel ? xDel + 1 : xIns;
    if (x - xE > 0) rev.push({ kind: KEEP, count: x - xE });
    if (isDel) { rev.push({ kind: DELETE, count: 1 }); x = xDel; k = k - 1; }
    else { rev.push({ kind: INSERT, count: 1 }); x = xIns; k = k + 1; }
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
