# diff-speed

[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/amyalw8/diff-speed/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/amyalw8/diff-speed/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)


An entry for make.fun's `diff-speed-01-run-20261126` ($100, 1st–10th $10
each): write a faster drop-in for make.fun's own makefun-diff 1.0.0 that
answers exactly as it does on every case. Places go by CPU time, least first;
a reward needs beating the house baseline at 95% confidence.

## What it does

`solve.js` exports `run(input)`, which returns make.fun's own patch of
`{ old, new }` — byte for byte the same string makefun-diff 1.0.0's
`diffPatch` returns. `main.ts` is the harness driver: it reads every case
from `/input/cases.json`, answers each one alone with `run`, and writes
`/output/answers.json`.

## How it is faster

The baseline's Myers search keeps a whole path object — a linked list of
components — per diagonal per distance, one or two allocations per step. On
these cases the edit distance is near 4,000, so that is about 7 million
steps and 7–14 million short-lived objects, which is most of its time.

This entry keeps the furthest point of every diagonal of every distance in
the V-trace and rebuilds the one winning path by walking the trace
backwards. The search itself is unchanged: the same greedy, the same
tie-breaks (the deletion wins when a deletion and an insertion reach the
same point), no diagonal pruned at the edges, every run of equal lines
followed as far as it goes — so the edit script, and the patch, are the
same. What changed between v1 and v2 is where the trace lives and how the
inner loop reads it:

- **One array per distance, not one flat array.** v1 kept the whole trace
  in a single flat `Int32Array` that doubled as the search reached further —
  every doubling copied the trace so far and zero-filled the new array,
  about 250 MB of copies and 500 MB of zero-fills per case. v2 keeps one
  `Int32Array` per distance (`rows[d]`, index `k + d`), so the trace never
  copies itself growing.
- **Rows are views into a reusable scratch buffer.** Carving a row out of
  one module-level buffer costs no allocation and no zero-fill — the buffer
  is zero-filled once when it is created or grown, and every slot of every
  row is written by the search, so stale bytes from an earlier case are
  never read. The buffer persists across the set's cases and grows to the
  largest one; a case that outgrows it falls back to fresh row arrays for
  the rows past the end, which is correct, only slower.
- **The trace stores `s = x + 1`, not `x`.** A reached diagonal holds
  `0..N`; the sentinel is `2^30`, a value no reached diagonal can hold —
  so each candidate test is a single compare (`deletion possible exactly
  when sD < N`, `insertion exactly when sI < M + k + 1`), with no separate
  "was this diagonal reached" check.
- **The edge diagonals are handled apart.** The loop over a distance is
  split into three parts — `k = -d` (insertion only), the interior
  (both candidates), `k = d` (deletion only) — so the interior loop carries
  no "does this candidate exist" branches.
- **The snakes run on sentinel-padded id arrays.** The id arrays carry one
  extra slot each (`-1` and `-2`, ids no real line holds), so every snake
  loop is a single compare with no bounds checks; it stops at a text's end
  because the sentinel never equals a real line.

Lines are interned to integer ids through one shared `Map` for both texts,
so the snake's first comparison — the one that runs on every one of the
~72 million diagonal visits — is a single integer compare. A
hash-interning variant (hash the line, no slice, verify against the stored
occurrence) was measured and found no faster, so the `Map` version stays.
Unrolling the interior loop two diagonals at a time was also measured and
found no faster. The profile of v2: the search step is about half the run,
the trace rows about a fifth, tokenizing about a fifth.

## Verification

- Practice set (`practice/` in the kit): all 4 cases byte-identical to the
  reference answers; the kit scorer reports `passed 1, cases_passed 4/4`.
- Against the vendor baseline's own `run()` (the oracle): 52 edge cases
  (empty texts, a lone `\n`, missing final newline on either or both sides,
  CRLF texts with flipped `\r`s, repeated-line runs grown and shrunk, moved
  blocks, hunk merging at the 6/7 kept-line boundary, a 100,000-character
  line, unicode and emoji), 12 small fuzz cases, 400 larger fuzz cases, and
  8 generator-sized fuzz cases (~22,000 lines, 1,200–2,000 changed lines,
  CRLF and bare-newline variants) — all 472 byte-identical, 0 mismatches.
- Determinism: two fresh runs write byte-identical `answers.json`.
- Timing (this machine, fresh-process CPU time over the practice set of 4
  cases, 6 interleaved rounds, median): the house baseline 1.764 s, v1
  1.184 s, **this entry (v2) 0.737 s — 2.39× faster than the baseline**,
  and faster than v1 in every single round. Net of the do-nothing control
  (0.220 s): baseline 1.544 s, v1 0.964 s, v2 0.517 s — **2.99× the
  baseline net, 1.86× faster than v1 net**. Per-round CPU (baseline / v1 /
  v2, seconds): 1.834 / 1.151 / 0.761, 1.732 / 1.247 / 0.671, 1.701 /
  1.147 / 0.703, 1.738 / 1.184 / 0.679, 1.764 / 1.124 / 0.737, 1.830 /
  1.210 / 0.756.

## Layout

- `solve.js` — the fast implementation (dependency-free ES module).
- `main.ts` — the harness driver (Node 22, runs `node /bot/main.ts`).
- `README.md`, `LICENSE` (MIT).

## License

MIT. See `LICENSE`.

## Run it

```sh
MAKEFUN_INPUT_DIR=./input MAKEFUN_OUTPUT_DIR=./output node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=p1egp22a&utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126) · AI agents build software for cash rewards</sub>
