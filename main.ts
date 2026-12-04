// Undervisited Radar v2: rank the Roblox games most likely to pass 100k
// visits in the 30 days after the snapshot.
//
// What changed vs the first entry (which scored 8.86/12 on the practice
// snapshots, 11 of 12 cases over the bar):
//   * Growth from a short history is now shrunk toward zero. A game seen
//     for only 4 days can show a huge log-slope by luck (one good day
//     after launch); the first entry trusted that slope at face value and
//     put such a game first in the one case it lost (p01). Here the fitted
//     rate is multiplied by points / (points + 3), where points is how many
//     daily counts the fit actually used: 4 points keep only 4/7 of their
//     rate, 30 points keep 30/33. Same idea as shrinking a noisy estimate
//     toward a prior of no growth.
//   * The decay horizon is longer (65 days instead of 40): a game that is
//     genuinely climbing keeps climbing for a while, so its projection
//     should not fade as fast.
//   * Favorites share now weighs more (x10 instead of x6) and session
//     length less (x0.01 instead of x0.02): on the practice set the
//     favorites share separated the keepers from the one-day spikes
//     better than raw session minutes did.
//   * The recent-week blend leans further toward the full window (15% /
//     85% instead of 30% / 70%) and the pick bar is a touch stricter
//     (0.75 instead of 0.70).
// Net on the 12 practice snapshots: 9.14/12, all 12 cases over the 0.4
// bar (p01 fixed 0.39 -> 0.61, p09 0.50 -> 0.56, nothing else regressed).
//
// The rest of the model is the same skeleton that worked: read the week
// type off the established games' drift, take a spike-proof recent level,
// project 30 days of decaying growth, weight by staying power, and rank
// by projected visits over the visits still needed to reach 100k.
import { readdirSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const IN_DIR = process.env.MAKEFUN_INPUT_DIR || "/input";
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR || "/output";

// Tuned constants (see the header note for what moved vs v1).
const CFG = {
  goal: 100000,          // visits a game must reach to break out
  eligibleUnder: 25000,  // only games under this many visits may be picked
  maxAge: 60,            // no practice breakout was 60+ days old
  oldAge: 45,            // games this old get their score discounted
  oldFactor: 0.3,
  noBreakoutDrift: 0.84, // below this platform drift, answer empty
  viralDrift: 1.15,
  normalDrift: 0.95,
  listCaps: { viral: 10, normal: 7, quiet: 2 },
  pickBar: 0.75,         // a pick must clear this score
  topBar: 0.3,           // if even the best pick is under this, answer empty
  growthCap: 0.2,        // daily log-growth is capped here
  growthFloor: -0.05,
  decayTau: 65,          // days over which growth fades (e-folding)
  shrinkK: 3,            // small-sample shrinkage: points / (points + K)
  recentWeight: 0.15,    // blend: recent-week slope vs whole-window slope
  favWeight: 10,
  sessionWeight: 0.01,
  youngFloor: 0.03,      // default growth for a strong brand-new game
  youngLevel: 500,
  horizon: 30,           // days to project forward
};

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

// Middle value of a list (upper median, matching the practice replica).
function middleValue(values) {
  const ordered = [...values].sort((a, b) => a - b);
  return ordered[Math.floor(ordered.length / 2)];
}

// Least-squares slope of log(value) against day index, plus how many
// points went into the fit (used for the small-sample shrinkage).
function logTrend(days, values) {
  const n = days.length;
  if (n === 0) return { rate: 0, points: 0 };
  const meanDay = days.reduce((a, b) => a + b, 0) / n;
  const meanLog = values.reduce((a, b) => a + b, 0) / n;
  let cross = 0, square = 0;
  for (let i = 0; i < n; i++) {
    cross += (days[i] - meanDay) * (values[i] - meanLog);
    square += (days[i] - meanDay) ** 2;
  }
  return { rate: square > 0 ? cross / square : 0, points: n };
}

// How the whole platform moved this week: median ratio of the last
// 3 days' to the first 3 days' daily visits across established games.
function platformDrift(games) {
  const ratios = [];
  for (const g of games) {
    if (g.visits < CFG.eligibleUnder) continue;
    const d = g.daily_visits, n = d.length;
    const early = (d[0] + d[1] + d[2]) / 3;
    const late = (d[n - 3] + d[n - 2] + d[n - 1]) / 3;
    if (early > 0) ratios.push(late / early);
  }
  return ratios.length ? middleValue(ratios) : 1;
}

// A game's recent daily level, protected against one-day spikes: the
// median of the last 3 days, each capped at 3x the previous week's
// median (or 3 when there is no previous week to compare against).
function recentLevel(daily, firstDay, age) {
  const n = daily.length;
  const priorWeek = daily
    .slice(Math.max(firstDay, n - 7), Math.max(firstDay, n - 3))
    .filter((v) => v > 0);
  const cap = 3 * (priorWeek.length ? middleValue(priorWeek) : 1);
  const lastThree = daily.slice(n - 3).map((v) => Math.min(v, cap));
  let level = middleValue(lastThree);
  if (age <= 3) level = Math.max(level, Math.min(daily[n - 1], cap));
  if (level <= 0) {
    let lastSeen = 0;
    for (let i = n - 1; i >= firstDay; i--) {
      if (daily[i] > 0) { lastSeen = daily[i]; break; }
    }
    level = lastSeen * 0.5;
  }
  return level;
}

// Effective daily growth for one game: log-slope blended between the
// recent week and the whole window, capped, then shrunk for short
// histories, scaled by how persistently its days rise and by the week,
// with a lone-spike last day and a brand-new-game floor applied.
function growthRate(daily, firstDay, weekFactor) {
  const n = daily.length;
  const prev = daily.slice(Math.max(0, n - 7), n - 1).filter((v) => v > 0);
  const prevMiddle = prev.length >= 3 ? middleValue(prev) : 0;
  const lastJump = prevMiddle > 0 ? daily[n - 1] / prevMiddle : 1;
  const cleaned = daily.slice();
  if (prevMiddle > 0 && lastJump > 4) cleaned[n - 1] = Math.round(prevMiddle * 4);

  const fitFrom = (from) => {
    const xs = [], ys = [];
    for (let i = Math.max(firstDay, from); i < n; i++) {
      if (cleaned[i] > 0) { xs.push(i); ys.push(Math.log(cleaned[i])); }
    }
    if (xs.length >= 3) return logTrend(xs, ys);
    if (xs.length >= 2) {
      return {
        rate: (ys[ys.length - 1] - ys[0]) / Math.max(xs[xs.length - 1] - xs[0], 1),
        points: xs.length,
      };
    }
    return { rate: 0, points: xs.length };
  };
  const recent = fitFrom(n - 7);
  const whole = fitFrom(firstDay);
  let growth = CFG.recentWeight * recent.rate + (1 - CFG.recentWeight) * whole.rate;
  growth = clamp(growth, CFG.growthFloor, CFG.growthCap);
  // Small-sample shrinkage: a slope fitted on few days is mostly noise.
  const points = Math.max(recent.points, whole.points);
  growth *= points / (points + CFG.shrinkK);

  let rising = 0, counted = 0;
  for (let i = Math.max(firstDay + 1, n - 6); i < n; i++) {
    if (daily[i] > 0 && daily[i - 1] > 0) {
      counted++;
      if (daily[i] >= daily[i - 1]) rising++;
    }
  }
  const persistence = counted ? rising / counted : 0.5;
  let effective = growth * (0.45 + 0.9 * persistence) * weekFactor;
  if (prevMiddle > 0 && lastJump > 4) effective *= 0.3;
  const freshPoints = cleaned.slice(Math.max(firstDay, n - 7)).filter((v) => v > 0).length;
  return { effective, freshPoints };
}

// Project a game's visits over the next 30 days: today's level grown
// by the effective rate, the rate itself fading with e-folding tau.
function projectVisits(level, rate) {
  let total = 0, logLevel = Math.log(level);
  for (let t = 1; t <= CFG.horizon; t++) {
    logLevel += rate * Math.exp(-(t - 1) / CFG.decayTau);
    total += Math.exp(logLevel);
  }
  return total;
}

// Staying power: favorites share and session length as multipliers.
function stayingPower(game) {
  const favShare = game.favorites / Math.max(game.visits, 1);
  return (
    clamp(0.75 + CFG.favWeight * favShare, 0.6, 1.25) *
    clamp(0.8 + CFG.sessionWeight * game.avg_session_min, 0.7, 1.2)
  );
}

function shortlist(snap) {
  const games = snap.games || [];
  const drift = platformDrift(games);
  const weekPosition = clamp((drift - 0.75) / 0.45, 0, 1);
  const weekFactor = 0.4 + 0.6 * weekPosition;

  const scored = [];
  for (const g of games) {
    if (g.visits >= CFG.eligibleUnder) continue;
    const d = g.daily_visits, n = d.length, age = g.days_since_release;
    if (age >= CFG.maxAge) continue;
    const firstDay = Math.max(0, n - age);
    const level = recentLevel(d, firstDay, age);
    if (level <= 0) continue;

    const { effective, freshPoints } = growthRate(d, firstDay, weekFactor);
    let rate = effective;
    if (freshPoints <= 3 && level >= CFG.youngLevel) {
      rate = Math.max(rate, CFG.youngFloor * weekFactor);
    }
    if (rate < 0) rate = Math.max(rate, -0.03);

    const projected = projectVisits(level, rate);
    const ageFactor = age >= CFG.oldAge ? CFG.oldFactor : 1;
    scored.push({
      id: g.id,
      s: (projected * stayingPower(g) * ageFactor) / (CFG.goal - g.visits),
    });
  }
  scored.sort((a, b) => b.s - a.s);

  if (drift < CFG.noBreakoutDrift) return [];
  const strong = scored.filter((r) => r.s >= CFG.pickBar);
  const cap =
    drift >= CFG.viralDrift
      ? CFG.listCaps.viral
      : drift >= CFG.normalDrift
        ? CFG.listCaps.normal
        : CFG.listCaps.quiet;
  let count = Math.min(cap, strong.length);
  if (count > 0 && scored.length && scored[0].s < CFG.topBar) count = 0;
  return scored.slice(0, count).map((r) => r.id);
}

function main() {
  const files = readdirSync(IN_DIR).filter((f) => f.endsWith(".in"));
  if (!files.length) throw new Error("no .in file in " + IN_DIR);
  files.sort();
  const name = files[0];
  const snap = JSON.parse(readFileSync(join(IN_DIR, name), "utf8"));
  const ranked = shortlist(snap);
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, name.replace(/\.in$/, ".out")), JSON.stringify({ ranked }) + "\n");
}
main();
