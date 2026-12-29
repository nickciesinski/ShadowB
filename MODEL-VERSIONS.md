# Model versions (US sports)

Every pick in `performance_log` carries a `model_version`, so results can be
split by what produced them. Each version below also has a matching git tag.

**When to bump** (`MODEL_VERSION` in `src/predictions.js`):
- **Small bump** (v2.3 → v2.3.1): a fix. Picks before and after are still
  comparable and stay in the running MLB measurement (it matches `v2.3*`).
- **Big bump** (v2.3 → v2.4): a real model change. The measurement starts fresh,
  so only do this when old and new picks should not be pooled.

| Version | Live from | What changed | Leagues whose picks changed |
|---|---|---|---|
| (blank) | before 2026-07-31 | Label not yet recorded | — |
| v2.0-pre-feature-vocab | 2026-07-31 | First labelled version | all |
| v2.2-corrupt-offense | 2026-08-09 | One day of picks where season totals swamped the model. Do not pool. | MLB |
| v2.3-rate-gate-2026-08-09 | 2026-08-10 | Scoring-rate sanity gate | all |
| v2.3.1-2026-09-25 | 2026-09-25 | NFL picks keep their own matchup (no phantom games); NFL records and points allowed from ESPN standings; ESPN asked one day at a time | NFL |
| v2.3.2-2026-09-28 | 2026-09-28 | Stake modifiers set straight from the 30-day window instead of compounding nightly (were stuck at 0.20 / 1.50). Stake sizes only; no side changes | all (stakes) |
| v2.3.3-2026-09-29 | 2026-09-29 | Team stats found even when names differ by accents ("Montréal" vs "Montreal"). Before this, Montréal games used all-zero stats | NHL (Montréal games) |
| v2.3.4-2026-10-01 | 2026-10-01 | NHL: teams with under 10 games are blended toward league average (one game was being read as a full season, or dropped to 0). Goalie signal now finds presumed starters (sheet used abbreviations, lookup used full names; coverage was 1/11) | NHL |
| v2.3.5-2026-10-01 | 2026-10-01 | NBA ready for 10/20: records and points allowed from ESPN standings (last season until a team plays, then blended by games played); "Los Angeles Clippers" matches ESPN's "LA Clippers"; rest/back-to-back lookup tolerant of name spelling (also fixes Montréal in NHL) | NBA, NHL (Montréal) |
| v2.3.6-2026-10-02 | 2026-10-02 | If either team's offense/defense stat is missing, the comparison is 0 instead of a real-vs-zero gap (caused three NHL alerts in a week). NHL teams flipped to the new season with 0 games read as league average | NHL, NFL, NBA |
| v2.3.7-2026-10-21 | 2026-10-21 | Safety guard ported from soccer: a book quoting a spread/total main line outside 10–90% (e.g. +2755) is ignored when setting the price. No current picks affected — US data has never had one | all (guard only) |
| v2.4-2026-10-31 | 2026-10-31 | Injury impact reaches the model for the first time (it read 0 for every game: team-name lookup bug) and is scored by real player ratings; injury weights turned on. Weights moved up/down by measured correlation with results vs the market (NFL rest/bye up; NFL red zone, yards, short form down; NHL short-window form and goals-for down). NFL picks lock the night before. Edge cap (NHL 20, NFL/MLB 30 pts) and NHL ML underdogs + NBA totals moved to tracking-only. Start a fresh measurement | NHL, NBA, NFL |
| v2.4.1-2026-11-16 | 2026-11-16 | Stakes sized off the edge pulled halfway toward the market (model claimed 67-76% on sides that won 50-60%); sides and approval unchanged. NHL weights up where v2.4 picks showed signal: goals-against (ML 1.4→1.7, spread 1.4→1.8), last-5 form (0.45→0.6) | NHL (weights), all (stake sizes) |
| v2.5-2026-12-02 | 2026-12-02 | Weight changes that beat the old weights on unseen picks in the look-back sweep (lookback-reports/2026-12-01.md, 12-02.md): NBA total weights all 0 (were costing ~17%/bet); NBA spread injury weight 0.5→1.0; NHL moneyline goal differential / goals-against up, overall stat weights x1.66 (market-chance weights kept at 0.1); NHL total set (goals-against, form, power play, injuries). Old weights in config/weight-history.json and re-tested weekly. Start a fresh measurement | NBA, NHL |

## How to see results by version
In Supabase → SQL Editor:
```sql
select league, model_version, count(*) picks,
       round(avg(clv_prob_delta)*100, 2) as avg_clv_pp,
       round(sum(unit_return), 2) as units
from performance_log
where result is not null
group by 1, 2 order by 1, 2;
```
| v2.5.1-2026-12-03 | 2026-12-03 | NHL moneyline, NBA total and NBA spread weights back to v2.4.1 (NHL total v2.5 change kept: passed the new check): the v2.5 sets made picks overconfident (CBJ@CAR 99% vs 73% market). v2.5 rows left out of look-backs; v2.5 sets kept as tracked shadow configs. Weekly look-back now rejects sets that get worse at matching the closing price | NHL (ML), NBA (spread, totals) |
| v2.5.2-2026-12-19 | 2026-12-19 | Injury player matching: a last-name guess must be on the same team and unique (was: first player in the league with that last name — e.g. Kaytron Allen read as Josh Allen); name suffixes (Jr., III) dropped. New candidate injury_fresh_diff at weight 0 (recency-weighted, injured reserve included). CLV for spreads/totals now adjusted for line moves (measurement only, backfilled). No weight changes | all (injury values; small) |
| v2.5.3-2026-12-20 | 2026-12-20 | Stake sizing only: NBA and NHL now size off 15% of the model's claimed edge (was 50%) in config/prob-shrink.json. Since 10/31 their claimed edge averaged +15-26pp vs a real edge of about -5 to +0.5pp (NBA -19u on 145u risked). NFL/MLB unchanged at 50%. Sides, model_prob, approvals and the 0.01u floor unchanged — every game still gets ML + spread + total | NBA, NHL (stakes only) |
| v2.5.4-2026-12-25 | 2026-12-25 | NHL moneyline: sp_prob_home / sp_prob_away weights 0.1 → 0. Both read the market's no-vig chance for their side, so together they added a constant +0.1 to every game's score: a built-in push toward the home team (~0.03 goals, about half a point of win chance). New NHL moneyline probability calibration (config/prob-calibration.NHL.json), REPORTING-ONLY: fills calibrated_prob and the app's calibrated edge; nothing picks, approves or sizes off it yet. Small bump: picks stay comparable | NHL (ML, tiny) |
| v2.5.5-2026-12-29 | 2026-12-29 | NBA total weights all 0 (look-back 2026-12-27: beat the old set on unseen picks 4 weeks running, +25.4% per bet, and passes the probability check; old set kept in config/weight-history.json). NBA spreads moved to tracking-only (staked 179-203-3 since 10/31, about -10% per bet, nothing held up in the look-back). The weekly look-back now also tests betting the other side of every pick. Small bump: picks stay comparable | NBA (totals; spreads tracking-only) |
