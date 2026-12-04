// Undervisited Radar v2 — shortlist the Roblox games most likely to cross
// 100k visits in the 30 days after the snapshot.
//
// Idea in one paragraph: the week itself sets the mood. Established games
// (>=25k visits) reveal whether the platform is drifting up, flat, or down,
// and that drift scales every growth forecast. Each eligible game
// (<25k visits, under 60 days old) gets a robust recent level, a
// log-linear growth rate blended from its last week and its whole life,
// shrunk hard when the history behind the fit is short, then tempered by
// how steadily its days rise and by the week mood. The rate decays over
// time (tau 65 days) while the next 30 days are summed up day by day,
// quality multipliers (favorites share, session length) and an old-age
// discount are applied, and games are ranked by projected visits divided
// by the visits still missing to reach 100k. Only games above a bar are
// returned, and the list length depends on the week type.
import { readdirSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR || "/input";
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR || "/output";

// --- Tunables (fitted on the public practice snapshots) ---
const GOAL = 100000; // visits a breakout must reach
const ELIGIBLE_VISITS = 25000; // below this a game can still break out
const MAX_AGE = 60; // games this old or older never broke out in practice
const OLD_AGE = 45; // age at which the old-game discount kicks in
const OLD_FACTOR = 0.3;
const NO_BREAKOUT_DRIFT = 0.84; // below this drift, answer with an empty list
const VIRAL_DRIFT = 1.15;
const NORMAL_DRIFT = 0.95;
const PICK_BAR = 0.75; // a game must score at least this to be picked
const TOP_BAR = 0.3; // ...and the best game must clear this, or pick none
const GROWTH_CAP = 0.2;
const GROWTH_FLOOR = -0.05;
const DECAY_TAU = 65; // days; growth decays as exp(-t / tau)
const SHRINK_K = 3; // small-sample shrinkage strength
const RECENT_WEIGHT = 0.15; // blend: last-7-days fit vs whole-life fit
const FAV_WEIGHT = 10;
const SESSION_WEIGHT = 0.01;
const YOUNG_FLOOR = 0.03; // minimum growth for a strong brand-new game
const YOUNG_LEVEL = 500;
const HORIZON = 30; // projection window in days
const LIST_CAPS = { viral: 10, normal: 7, quiet: 2 };

function clamp(v, lo, hi) {
  return Math.min(Math.max(v, lo), hi);
}

// Upper median: sort ascending, take element floor(len / 2).
function upperMedian(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function mean(values) {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

// Least-squares slope of y against x (both same-length arrays).
function leastSquaresSlope(xs, ys) {
  const n = xs.length;
  const mx = mean(xs);
  const my = mean(ys);
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) * (xs[i] - mx);
  }
  return sxx > 0 ? sxy / sxx : 0;
}

// Platform drift D: median over established games of
// (mean of last 3 daily visits) / (mean of first 3 daily visits).
// Falls back to 1 when there is no established game to learn from.
function platformDrift(games) {
  const ratios = [];
  for (const g of games) {
    if (g.visits < ELIGIBLE_VISITS) continue;
    const d = g.daily_visits;
    const first = mean(d.slice(0, 3));
    const last = mean(d.slice(-3));
    if (first > 0) ratios.push(last / first);
  }
  if (!ratios.length) return 1;
  return upperMedian(ratios);
}

// Score one eligible game, or null when it cannot be scored.
function scoreGame(g, weekFactor) {
  const d = g.daily_visits;
  const n = d.length;
  const age = g.days_since_release;
  if (g.visits >= ELIGIBLE_VISITS || age >= MAX_AGE) return null;
  const firstDay = Math.max(0, n - age); // index of the release day

  // --- Recent level: median of the last 3 days, each winsorized at 3x the
  // median of the previous week's positive days. ---
  const earlyWindow = d
    .slice(Math.max(firstDay, n - 7), Math.max(firstDay, n - 3))
    .filter((v) => v > 0);
  const cap = 3 * (earlyWindow.length ? upperMedian(earlyWindow) : 1);
  const last3 = d.slice(n - 3).map((v) => Math.min(v, cap));
  let level = upperMedian(last3);
  if (age <= 3) level = Math.max(level, Math.min(d[n - 1], cap));
  if (level <= 0) {
    // No positive recent day: fall back to half of the last positive day.
    let lastPositive = 0;
    for (let i = n - 1; i >= firstDay; i--) {
      if (d[i] > 0) {
        lastPositive = d[i];
        break;
      }
    }
    level = lastPositive * 0.5;
  }
  if (level <= 0) return null;

  // --- Spike guard: a lone last day more than 4x the previous median is
  // clipped to 4x that median before any fitting. ---
  const prevWindow = d.slice(Math.max(0, n - 7), n - 1).filter((v) => v > 0);
  const prevMed = prevWindow.length >= 3 ? upperMedian(prevWindow) : 0;
  const jump = prevMed > 0 ? d[n - 1] / prevMed : 1;
  const spiky = prevMed > 0 && jump > 4;
  const cleaned = d.slice();
  if (spiky) cleaned[n - 1] = Math.round(prevMed * 4);

  // --- Log-linear growth fit from a given start index. Returns the slope
  // and how many positive points supported it. ---
  const logFit = (from) => {
    const xs = [];
    const ys = [];
    for (let i = Math.max(firstDay, from); i < n; i++) {
      if (cleaned[i] > 0) {
        xs.push(i);
        ys.push(Math.log(cleaned[i]));
      }
    }
    if (xs.length >= 3) return { slope: leastSquaresSlope(xs, ys), points: xs.length };
    if (xs.length === 2) {
      return {
        slope: (ys[1] - ys[0]) / Math.max(xs[1] - xs[0], 1),
        points: 2,
      };
    }
    return { slope: 0, points: xs.length };
  };
  const recentFit = logFit(n - 7);
  const wholeFit = logFit(firstDay);
  let growth =
    RECENT_WEIGHT * recentFit.slope + (1 - RECENT_WEIGHT) * wholeFit.slope;
  growth = clamp(growth, GROWTH_FLOOR, GROWTH_CAP);
  // Small-sample shrinkage (the v2 change that matters most): a slope
  // fitted on few points is pulled toward zero.
  const support = Math.max(recentFit.points, wholeFit.points);
  growth *= support / (support + SHRINK_K);

  // --- Persistence: how steadily the last days rise, and the week mood. ---
  let rising = 0;
  let counted = 0;
  for (let i = Math.max(firstDay + 1, n - 6); i < n; i++) {
    if (d[i] > 0 && d[i - 1] > 0) {
      counted++;
      if (d[i] >= d[i - 1]) rising++;
    }
  }
  const upFrac = counted ? rising / counted : 0.5;
  let effective = growth * (0.45 + 0.9 * upFrac) * weekFactor;
  if (spiky) effective *= 0.3;

  // --- Young-game floor, then a floor on how negative growth may go. ---
  const freshPoints = cleaned
    .slice(Math.max(firstDay, n - 7))
    .filter((v) => v > 0).length;
  if (freshPoints <= 3 && level >= YOUNG_LEVEL) {
    effective = Math.max(effective, YOUNG_FLOOR * weekFactor);
  }
  if (effective < 0) effective = Math.max(effective, -0.03);

  // --- Project the next 30 days, growth decaying exponentially. ---
  const projected = projectVisits(level, effective);

  // --- Quality: favorites share and session length; old games discounted. ---
  const favShare = g.favorites / Math.max(g.visits, 1);
  const quality =
    clamp(0.75 + FAV_WEIGHT * favShare, 0.6, 1.25) *
    clamp(0.8 + SESSION_WEIGHT * g.avg_session_min, 0.7, 1.2);
  const ageFactor = age >= OLD_AGE ? OLD_FACTOR : 1;
  return (projected * quality * ageFactor) / (GOAL - g.visits);
}

// Sum the next HORIZON days of daily visits, starting from `level` and
// growing at `rate` per day while the rate itself decays exponentially
// (tau DECAY_TAU). The level compounds day by day, so the sum is the
// projected visit total, not a flat rate times HORIZON.
function projectVisits(level, rate) {
  let logLevel = Math.log(level);
  let total = 0;
  for (let t = 1; t <= HORIZON; t++) {
    logLevel += rate * Math.exp(-(t - 1) / DECAY_TAU);
    total += Math.exp(logLevel);
  }
  return total;
}

function rankGames(snap) {
  const games = snap.games || [];
  const drift = platformDrift(games);
  const weekPosition = clamp((drift - 0.75) / 0.45, 0, 1);
  const weekFactor = 0.4 + 0.6 * weekPosition;

  const scored = [];
  for (const g of games) {
    const s = scoreGame(g, weekFactor);
    if (s !== null) scored.push({ id: g.id, s });
  }
  scored.sort((a, b) => b.s - a.s);

  if (drift < NO_BREAKOUT_DRIFT) return [];
  const strong = scored.filter((r) => r.s >= PICK_BAR);
  const cap =
    drift >= VIRAL_DRIFT
      ? LIST_CAPS.viral
      : drift >= NORMAL_DRIFT
        ? LIST_CAPS.normal
        : LIST_CAPS.quiet;
  let count = Math.min(cap, strong.length);
  if (count > 0 && scored.length && scored[0].s < TOP_BAR) count = 0;
  return scored.slice(0, count).map((r) => r.id);
}

function main() {
  const files = readdirSync(INPUT_DIR).filter((f) => f.endsWith(".in"));
  if (!files.length) throw new Error("no .in file in " + INPUT_DIR);
  files.sort();
  const name = files[0];
  const snap = JSON.parse(readFileSync(join(INPUT_DIR, name), "utf8"));
  const ranked = rankGames(snap);
  mkdirSync(OUTPUT_DIR, { recursive: true });
  writeFileSync(
    join(OUTPUT_DIR, name.replace(/\.in$/, ".out")),
    JSON.stringify({ ranked }) + "\n",
  );
}
main();
