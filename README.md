# UnderCast — NFL & College Weather Totals

*Forecasting the under.*

A mobile-first web app that flags point totals (over/unders) inflated by **weather** and leans
**UNDER** when the model disagrees with the book. Single, dependency-free `index.html`.

**Live:** deployed via GitHub Pages. Open `index.html` locally or serve it — it runs on live data
straight from the browser (no build, no keys required for the basics).

## The model — calibrated and validated on 15 years of results

The edge is weather, and only weather. Every factor below was tested against real closing lines +
results (2010–2024, nflverse) before being kept; the tooling lives in `tools/` and runs in CI.

`Adjusted Total = Market Total − Weather Penalty`, penalty = sum of:

| Factor | Rule | Backtest |
| --- | --- | --- |
| **Wind** | 0 <10 mph · 0.18/mph to 20 · **flat above 20** | 10–19 mph → **54–56% unders** ✅ |
| **Rain** | 0.8 / 1.8 / 2.8 (light/mod/heavy) | rain → **56–62% unders** ✅ |
| **Snow** | **0 — neutral** | snowy totals trend **over**, so no penalty |
| **Cold** | 0.3 / 0.6 / 1.0 (wind-chill feels-like) | ~coin flip → trimmed |
| **Heat** | 0.5 / 1.0 (>85 / >92 °F) | small |

Penalty ≥ 1.5 → **UNDER** lean; ≥ 2.5 → strong. Weather is read at the **kickoff hour** — a backtest
showed that beats averaging over the game window (61.6% vs 59.2% on flagged unders).

### What we tested and rejected (so the model stays honest)

Rigorous backtests killed every non-weather add-on: **book-vs-sharp inflation** (~44–48%),
**crowd/primetime/situational** (~50%, some backwards), **team pace** (priced in), and
**crosswind direction** (dissolved with correct OSM field geometry + full sample). The market
prices everything it can model; it's slow only on weather.

## Live games — real time

Toggle **🔴 Live** and the board updates itself:

- **Scores** refresh every **~20 s** while any game is in progress (60 s otherwise), from ESPN, and
  re-sync immediately whenever the page regains focus or is restored from cache.
- **Lines** refresh from your book (throttled to ~45 s) when a key is set;
  otherwise from ESPN's consensus total.
- **Total line vs. our number**: a graph on each card, in the share image's style, shows the
  book's line from ESPN's opener to now (white) with the model's number, the line minus the
  weather penalty, below it (green) and the weather edge shaded between them. The move off the
  opener is drawn as a slope because its timing is unknown; later steps are the ones this browser
  saw. A timestamped move log is in each game's **Why** panel.
- **Live trend + one tested call.** Combined yards-per-play is shown all game as a trend
  (slow / normal / fast). It makes a call only at the **end of Q3 with YPP < 4.5**. That's the
  only rule that beat **real in-play totals** (Odds API archive): 61% (71–45) across 2023–25.
  It was picked on 2024–25 and held on held-out 2023 (64%), but 2025 alone was flat (51%). Halftime YPP < 5.0 went 49% against the live line, because books had already
  cut the total ~6 points, so it no longer makes a call. Live weather and backup QB are context only.
- **Locked live calls + your bets.** A call is locked with the live book total when it fires and
  graded against that line. "I bet the under" logs the line you took. The track record shows live
  calls (week + season, units) and your bets. Reproduce with `tools/backtest-liveline.mjs`.
- Settled games show the **final score + over/under result** in the header.
- A freshness indicator shows how many seconds ago it last updated.

## Season record

The **Record** tab (also at `/undercast/record`) shows how the pregame weather model is doing this season, NFL and college
side by side: season totals (W–L, units at −110, %), then one row per football week with each
league's record and the running season total. Tap a week to see its games.

It reads `data/record-<season>.json`, which a GitHub Action (`Season Record`) rebuilds every
morning with `tools/season-record.mjs`. For every finished outdoor game, the tool runs the
**last forecast issued at least 3 hours before kickoff** (archived NOAA NBM runs, or GFS where NBM
doesn't reach, from Open-Meteo's Single Runs API) through the app's own model functions, read straight from `index.html`, and grades the call against the pregame total.
A week is locked once all its games are final and graded, so it doesn't change afterwards. The
exception is a grading fix: raising `GRADER` in the tool regrades the whole season once.
Playoff rounds and bowls are graded too, stored under `post` because ESPN restarts its week
numbers for the postseason. The bowls and CFP are one slate, shown as one row.

## Tests

`node tests/postseason.test.mjs` runs the app in headless Chromium, and the record tool, against
recorded ESPN responses (regular season and postseason, both leagues). Needs Playwright.

## Leagues

**🏈 NFL / 🎓 College** toggle. College adds a conference cycler defaulting to the **AP Top 25**
(SEC, Big Ten, Big 12, ACC + Group of Five). College venue weather is geocoded per stadium.

## Data (free, keyless for the basics)

- **Schedule, venues, scores, totals** — ESPN public scoreboards.
- **Weather** — NOAA National Blend of Models (via Open-Meteo) for US venues, falling back to
  Open-Meteo's global blend. Wind/temp at kickoff; precipitation across the game window, with the
  rain penalty scaled by forecast probability.
  Tap a game's weather row for an **hour-by-hour** forecast from an hour before kickoff through
  the estimated end of the game.
- **Optional exact book lines + live in-play totals** — add a [The Odds API](https://the-odds-api.com)
  key under ⚙ Settings (stored only in your browser).

## Backtest tools (`tools/`)

`backtest.mjs` (wind/cold), `backtest-precip.mjs` (+ precip), `backtest-situational.mjs`,
`backtest-pace.mjs`, `backtest-market.mjs`, `backtest-crosswind.mjs`, `backtest-gamewindow.mjs`.
Most run free on nflverse; weather/odds ones run in GitHub Actions. All reproducible.

## Disclaimer

For entertainment only. Not betting advice, not a guarantee. 21+. If gambling stops being fun,
call **1-800-GAMBLER**.
