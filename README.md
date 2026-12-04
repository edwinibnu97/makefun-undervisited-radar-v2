# Undervisited Radar v2 — Rank the Next Roblox Breakout

Entry for the make.fun competition
`u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4` (pot $500,
Force_Last — the newest entry is the one that counts).

The program reads one snapshot of Roblox game records from
`/input/<id>.in` and writes the eligible games (under 25,000 visits)
most likely to pass 100,000 visits within the following 30 days to
`/output/<id>.out`, as `{"ranked": ["g123", ...]}` (at most 10 ids).
For local testing it also honours `MAKEFUN_INPUT_DIR` /
`MAKEFUN_OUTPUT_DIR` (defaults `/input` and `/output`). Node 22,
standard library only, deterministic, and each run takes well under
2 seconds.

## How it ranks

1. **Week type, read off the data.** For every established game
   (≥25k visits), take the ratio of the mean of its last 3 daily
   visits to the mean of its first 3. The (upper) median of those
   ratios is the platform drift D: viral weeks drift up, normal weeks
   sit near flat, quiet weeks drift down, and no-breakout weeks fall
   furthest. D maps to a week factor between 0.4 and 1.0, and below
   0.84 the snapshot looks like a no-breakout week, so the answer is
   an empty list — the only answer that scores there.
2. **Robust recent level.** The median of the last 3 daily visits,
   each capped at 3× the median of the previous week's positive days,
   so a one-day spike cannot inflate the level. A lone last day more
   than 4× the previous median is clipped to 4× before any fitting,
   and games with no positive recent day fall back to half their last
   positive day (or are skipped).
3. **Growth, blended and shrunk.** The log-linear slope of daily
   visits is fitted twice — over the last 7 days and over the whole
   life since release — and blended 15/85 in favour of the whole-life
   fit, then clamped to [-0.05, 0.2] per day. The key v2 change:
   **small-sample shrinkage**. A slope fitted on few points is pulled
   toward zero by the factor `max(points) / (max(points) + 3)`, so a
   2–3 day burst no longer counts as a trend. Growth is then tempered
   by persistence (the fraction of recent days that rose) and by the
   week factor; a spiky last day costs another 70%. Brand-new games
   with a strong level keep a small minimum growth.
4. **Projection.** The level compounds day by day for 30 days while
   growth decays exponentially (tau 65 days), and the daily totals are
   summed.
5. **Staying power.** Favorites share (weight ×10) and session
   length (weight ×0.01) act as multipliers on the projection, each
   clamped; games 45+ days old are discounted to 0.3, and games 60+
   days old are excluded outright.
6. **Ranking and list length.** Games are ranked by projected 30-day
   visits divided by the visits still needed to reach 100k. Only
   games scoring ≥0.75 are picked (and none at all if the best game
   scores below 0.3), capped by week type: 10 in viral weeks, 7 in
   normal weeks, 2 in quiet weeks. A wrong pick both pushes correct
   picks down and inflates the score divisor, so short lists win in
   quiet weeks.

## What changed vs v1 (practice 8.86/12)

| change | v1 | v2 |
| ------ | -- | -- |
| small-sample shrinkage on growth | none | `× max(points) / (max(points) + 3)` |
| growth decay tau | 40 days | 65 days |
| growth blend (last 7 days / whole life) | 30 / 70 | 15 / 85 |
| favorites-share weight | ×6 | ×10 |
| session-length weight | ×0.02 | ×0.01 |
| pick bar | 0.70 | 0.75 |

## Practice results (official reference checker, bar 0.4)

Target scores for this version (to be verified with the checker):

| case | score | case | score |
| ---- | ----- | ---- | ----- |
| ex1 | 1.0000 | p07 | 0.6930 |
| p01 | 0.6131 | p08 | 0.8630 |
| p02 | 0.7654 | p09 | 0.5617 |
| p03 | 0.7654 | p10 | 1.0000 |
| p04 | 0.5531 | p11 | 1.0000 |
| p05 | 0.6367 | p12 | 1.0000 |
| p06 | 0.6837 | **total** | **9.1351 / 12** |

All 13 cases are expected to pass their bar (ex1 = 1, the rest 0.4).

## Files

- `main.ts` — the program (entrypoint).
- `LICENSE` — MIT.
