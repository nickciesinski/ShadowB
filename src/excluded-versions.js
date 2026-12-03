'use strict';
// Model versions whose picks are left OUT of measurement and look-back
// sweeps. Rows are never deleted — they stay in performance_log for the record.
//
// v2.5-2026-12-02: weights from the look-back sweep made the model badly
// overconfident (NHL moneyline goal_differential_diff 6.1; CBJ@CAR at 99% vs a
// 73% market). Live for one day, reverted in v2.5.1-2026-12-03.
const EXCLUDED_MODEL_VERSIONS = ['v2.5-2026-12-02'];

module.exports = { EXCLUDED_MODEL_VERSIONS };
