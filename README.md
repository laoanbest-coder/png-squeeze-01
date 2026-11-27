# png-squeeze: squeeze screenshots into the smallest PNG

A lossless PNG recompressor written for the make.fun bounty
`png-squeeze-01-run-20261127` ("Squeeze screenshots into the smallest PNG,
27 November 2026"). One program, `main.ts`, reads 8 drawn 1280x720 RGBA
screenshots from `/input/<id>/image.png` and writes each one back as small
as it can, exactly — every pixel's red, green, blue and alpha must decode
back identically, a fully transparent pixel's colour too.

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

## How it works

For each screenshot, in order:

1. **Colour-type reduction.** The image is analysed once (opaque? grey?
   at most 256 colours?). It is then tried as a palette image (type 3, two
   palette orders: by count, by luminance, transparent entries first so
   `tRNS` stays short), as grey (type 0) or grey+alpha (type 4) when every
   pixel is grey, and as RGB (type 2) or RGBA (type 6) otherwise — with a
   `tRNS` key instead of an alpha channel when there is exactly one fully
   transparent value no opaque pixel uses.
2. **Filter search.** Every form is filtered under all five PNG filters plus
   the per-row minimum-signed-sum and fewest-distinct-byte-pairs choices,
   and each candidate is weighed by a real zlib deflate (level 6). The
   winning form then gets a brute-force pass: each row keeps the filter
   whose trial compresses smallest after the 32 KiB written before it
   (zlib level 4 with that context as its dictionary).
3. **DEFLATE, two encoders, smallest wins.**
   - zlib level 9 (memLevel 8, default and filtered strategies, whole
     stream or split into blocks every 90 rows with a sync flush, so each
     block gets a fresh dynamic Huffman tree while the window is kept);
   - a from-scratch optimal-parse DEFLATE (`deflate.mjs`, zopfli-style):
     LZ77 matches from hash chains (128 candidates), forward dynamic
     programming under a Huffman cost model (one fixed-cost pass, one
     dynamic-cost pass), written as dynamic-Huffman blocks of 90 rows.

   The smaller stream is written. Everything is deterministic: fixed
   parameters, no clock, no randomness — two runs write identical bytes.

`png.mjs` is the kit's own PNG codec (decoder, filter primitives, chunk
writer), reused as the starter invites; the analysis, the forms, the filter
search and both DEFLATE paths are this entry's own. No dependencies, Node's
standard library only.

## Measured results (practice set, kit's own scorer)

| instance | theme | scale bytes | baseline bytes | this entry | points (of 1000) |
|----------|-------|------------|----------------|------------|------------------|
| i001 | flat | 13,547 | 25,099 | 12,395 | 723.340 |
| i002 | rich | 55,063 | 59,994 | 50,620 | 720.455 |
| i003 | alpha | 107,892 | 107,297 | 100,419 | 712.842 |
| i004 | grey | 110,521 | 159,860 | 100,892 | 724.747 |
| i005 | flat | 18,669 | 30,157 | 16,420 | 746.965 |
| i006 | rich | 185,295 | 203,550 | 173,706 | 708.361 |
| i007 | alpha | 64,285 | 78,176 | 60,540 | 705.500 |
| i008 | grey | 26,807 | 44,018 | 24,506 | 723.882 |

- **Total score: 720,762 of 1,000,000** (all 8 instances answered, passed).
  House baseline `fixed-paeth 1.0.0` on the same set: **420,399**.
- Wall time for the whole set: **~31 s** on the practice set (limit 60 s;
  ~38 s on the slowest fresh set drawn for testing).
- Determinism: `grade-local` re-ran the entry twice and reproduced the
  outputs byte for byte.

Generalisation (fresh sets drawn with the kit's own generator, scored the
same way): seed A — this entry 725,391 vs baseline 438,352; seed B —
730,442 vs 379,523. The win is not practice-set luck.

## Run it

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

`main.ts` runs on Node 22 as `node /bot/main.ts` (erasable TypeScript
syntax only — it is plain JavaScript in a `.ts` file). `MAKEFUN_INPUT_DIR`
and `MAKEFUN_OUTPUT_DIR` stand in for `/input` and `/output` locally.

## Layout

- `main.ts` — the entry: analysis, forms, filter search, encoding choice.
- `deflate.mjs` — the optimal-parse DEFLATE encoder.
- `png.mjs` — the kit's PNG codec (MIT, make.fun).
- `LICENSE` — MIT.
- `.makefun/owner.json` — the claim file naming the entry's payout wallet.
