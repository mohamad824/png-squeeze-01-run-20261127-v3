# png-squeeze-01-run-20261127 — entry v3

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/png-squeeze-01-run-20261127-v3/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/png-squeeze-01-run-20261127-v3/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Lossless PNG recompressor for 1280×720 screenshots. One program, Node 22
stdlib only, no network, no clock, no environment-dependent behaviour:
every budget is a fixed amount of work, so two runs write byte-identical
outputs.

## Contract

Run as `node /bot/main.ts`. Reads `/input/<id>/image.png` (or
`$MAKEFUN_INPUT_DIR/<id>/image.png` under the process driver) for
`i001`–`i008`, writes `/output/<id>/image.png` (or `$MAKEFUN_OUTPUT_DIR`).
Output is a valid PNG: bit depth 8, no interlace, colour types 0/2/3/4/6,
only IHDR / PLTE / tRNS / IDAT / IEND chunks, one zlib stream.

## Method (all written from scratch)

1. **Colour-form reduction** — palette (≤256 colours, four orderings:
   by count, by luminance, greedy nearest-neighbour in weighted RGB from
   the most frequent colour, and from the darkest), grey, grey+alpha,
   RGB, RGBA, and a tRNS-key form when the image has a single fully
   transparent value.
2. **Filter search** — per form, every row filtered by each of the five
   fixed filters, minimum-sum, fewest-distinct-pairs, and per-row
   brute force (smallest zlib-level-4 stream after the previous 32 KiB);
   candidates ranked by their real zlib-level-6 size. Brute force is
   skipped for palette forms (it never won there).
3. **DEFLATE, two engines, smallest wins per image** (plus a zlib
   level 9 fallback):
   - **Optimal parsing (DP)** — hash-chain match records per position,
     shortest-path DP over match lengths (record length, −1, −2, plus
     short lengths for the closest record) with exact Huffman bit
     costs, iterated 3–4 times from fixed-Huffman costs, 256 KiB
     blocks, fixed-vs-dynamic Huffman per block. This is the main
     engine: it beat the lazy matcher on 6 of 8 practice images.
   - **Lazy matching** — longest match with hash chains (chain 1024
     small / 8192 large), zlib-style lazy evaluation, iterated
     Huffman statistics. Wins on images where very deep chains matter
     (i002, i007).
   - The second candidate is only attempted when zlib ranks it within
     2% of the first, which keeps grey images from wasting runs.

## Measured results (practice set, official scorer)

- Score: **733.489 / 1.000.000** (grade-local, see below) — vs v2's
  711.570 (+21.919) and baseline fixed-paeth 420.399.
- Per instance (points ×1.000): i001 745.780, i002 726.364,
  i003 725.225, i004 743.169, i005 753.928, i006 725.275,
  i007 711.484, i008 736.689.
- Total bytes: 527.359 (v2: 546.464). Per instance: i001 11.909,
  i002 50.132, i003 98.415, i004 97.825, i005 16.225, i006 169.005,
  i007 59.963, i008 23.885.
- Runtime: ~48–51 s per run (limit 60 s). Two runs byte-identical
  (sha256-verified per instance); all 8 outputs pixel-exact vs the
  inputs (verified with the kit's own decoder).
- **Target not reached:** top-30 line is 792.292, top-50 is 785.594.
  v3 closes about a quarter of v2's gap to top 50. The remaining gap
  (~10% smaller files) would need filter selection scored by the DP
  itself and/or optimal block splitting, which did not fit the
  60-second budget in this build.

## Verification

```
node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> \
  --driver process --worktree
```

Grade-local (process driver): score 733.489, passed 8/8, "L1 regrade
reproduced byte for byte".
