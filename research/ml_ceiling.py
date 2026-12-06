"""research/ml_ceiling.py - can a learned model beat the Bayesian model on day 1?

Out-of-fold predictions on the DEV women (5 folds, split by woman). Every model
predicts the next cycle length from features known before the cycle starts.
Predictions are rounded to whole days, as the app shows a date.

    python -I research/ml_ceiling.py [dev_features.json] [lockbox_features.json]

With a second file, models are trained on all of the first and scored on the second.
"""
import json
import sys
from pathlib import Path

import numpy as np
from sklearn.ensemble import HistGradientBoostingRegressor, RandomForestRegressor
from sklearn.linear_model import QuantileRegressor, Ridge
from sklearn.model_selection import GroupKFold
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

HERE = Path(__file__).resolve().parent
train_path = Path(sys.argv[1]) if len(sys.argv) > 1 else HERE / "out" / "dev_features.json"
test_path = Path(sys.argv[2]) if len(sys.argv) > 2 else None

LENGTH = ["bayes_mu", "bayes_sigma", "n", "last1", "last2", "last3", "mean", "median", "sd",
          "min", "max", "mean3", "mean6"]
EXTRA = ["age", "menses_mean", "menses_last", "ov_mean", "ov_last", "luteal_mean", "luteal_last"]


def load(path):
    rows = json.loads(Path(path).read_text())
    ids = np.array([r["id"] for r in rows])
    y = np.array([r["actual"] for r in rows], dtype=float)

    def mat(cols):
        return np.array([[np.nan if r[c] is None else r[c] for c in cols] for r in rows], dtype=float)

    return rows, ids, y, mat


def impute(train, test):
    med = np.nanmedian(train, axis=0)
    med = np.where(np.isnan(med), 0.0, med)
    fill = lambda a: np.where(np.isnan(a), med, a)
    flag = lambda a: np.isnan(a).astype(float)
    return np.hstack([fill(train), flag(train)]), np.hstack([fill(test), flag(test)])


def models():
    return {
        "ridge on residual": lambda: make_pipeline(StandardScaler(), Ridge(alpha=30.0)),
        "median regression on residual": lambda: make_pipeline(
            StandardScaler(), QuantileRegressor(quantile=0.5, alpha=0.02, solver="highs")),
        "gradient boosting (abs loss) on residual": lambda: HistGradientBoostingRegressor(
            loss="absolute_error", max_depth=3, learning_rate=0.03, max_iter=200,
            min_samples_leaf=20, l2_regularization=1.0, random_state=0),
        "random forest on residual": lambda: RandomForestRegressor(
            n_estimators=300, min_samples_leaf=15, max_features=0.5, random_state=0, n_jobs=1),
    }


def fit_predict(make, Xtr, rtr, Xte):
    Atr, Ate = impute(Xtr, Xte)
    m = make()
    m.fit(Atr, rtr)
    return m.predict(Ate)


def report(name, pred, y, base_err, ids, rng):
    err = np.abs(np.rint(pred) - y)
    diff = err - base_err
    # paired bootstrap over women
    uniq = np.unique(ids)
    idx = {u: np.where(ids == u)[0] for u in uniq}
    draws = []
    for _ in range(2000):
        pick = np.concatenate([idx[u] for u in rng.choice(uniq, len(uniq))])
        draws.append(diff[pick].mean())
    lo, hi = np.percentile(draws, [2.5, 97.5])
    print(f"  {name:46s} MAE {err.mean():.3f}   vs Bayesian {diff.mean():+.3f} [{lo:+.3f}, {hi:+.3f}]")


def main():
    rng = np.random.default_rng(0)
    rows, ids, y, mat = load(train_path)
    base = np.array([r["bayes_median"] for r in rows], dtype=float)
    mu = np.array([r["bayes_mu"] for r in rows], dtype=float)

    if test_path is None:
        print(f"DEV, out-of-fold by woman: {len(y)} cycles, {len(np.unique(ids))} women")
        base_err = np.abs(base - y)
        print(f"  {'Bayesian (shipped)':46s} MAE {base_err.mean():.3f}")
        for label, cols in (("cycle lengths only", LENGTH), ("plus age, period length, ovulation history", LENGTH + EXTRA)):
            print(f" features: {label}")
            X = mat(cols)
            for name, make in models().items():
                pred = np.zeros_like(y)
                for tr, te in GroupKFold(n_splits=5).split(X, y, ids):
                    pred[te] = mu[te] + fit_predict(make, X[tr], y[tr] - mu[tr], X[te])
                report(name, pred, y, base_err, ids, rng)
        return

    trows, tids, ty, tmat = load(test_path)
    tbase = np.array([r["bayes_median"] for r in trows], dtype=float)
    tmu = np.array([r["bayes_mu"] for r in trows], dtype=float)
    base_err = np.abs(tbase - ty)
    print(f"LOCKBOX: {len(ty)} cycles, {len(np.unique(tids))} women (trained on {len(y)} dev cycles)")
    print(f"  {'Bayesian (shipped)':46s} MAE {base_err.mean():.3f}")
    for label, cols in (("cycle lengths only", LENGTH), ("plus age, period length, ovulation history", LENGTH + EXTRA)):
        print(f" features: {label}")
        for name, make in models().items():
            pred = tmu + fit_predict(make, mat(cols), y - mu, tmat(cols))
            report(name, pred, ty, base_err, tids, rng)


if __name__ == "__main__":
    main()
