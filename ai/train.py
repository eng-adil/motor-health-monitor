"""Power line checker: learns from real motor recordings to tell if one of the three power lines is dead.

Data: Thomas et al., "Motor Fault Detection Data", Figshare, CC BY 4.0,
      https://doi.org/10.6084/m9.figshare.27216219
Use:  python train.py <folder with file_1.mat ... file_10.mat>
Out:  results.json, results.png, ../dashboard/replay.json
"""
import json
import sys
from pathlib import Path

import numpy as np
import scipy.io
from sklearn.ensemble import RandomForestClassifier

FS = 50_000                 # samples per second
WIN = 10_000                # one slice = 0.2 s; slices never overlap
HERE = Path(__file__).parent

# Recordings 1-5 use one motor. 6-10 repeat the same five tests on a second motor (with a damaged bearing, which we do not judge).
# 1 no load, 2 no load and phase B cut while running, 3 at 0.4 Nm, 4 at 0.8 Nm, 5 phase B missing from the start.
AX, AMP, VOLT = slice(0, 3), slice(3, 6), slice(6, 9)    # columns: acceleration (g), current (A), voltage (V)


def state(win):
    """Ground truth read from the wires: is the motor powered, and are all three lines alive?"""
    if win[:, VOLT].std(axis=0).max() < 20:
        return "off"
    amps = win[:, AMP].std(axis=0)
    if amps.min() > 0.1:
        return "all"
    return "lost" if amps[1] < 0.05 and amps[0] > 0.1 else "changing"


def features(win):
    """Strength of the current in each line, and how uneven the three are."""
    amps = win[:, AMP].std(axis=0)
    return [*amps, (amps.max() - amps.min()) / amps.mean()]


def load(folder):
    rows = []
    for f in range(1, 11):
        data = scipy.io.loadmat(Path(folder) / f"file_{f}.mat")["data"]
        wins = data[: len(data) // WIN * WIN].reshape(-1, WIN, 9)
        states = [state(w) for w in wins]
        for t, w in enumerate(wins):
            # use only powered slices, and skip 1 s around every change (start-up and switching)
            if states[t] not in ("all", "lost") or any(s != states[t] for s in states[max(0, t - 5): t + 6]):
                continue
            rows.append({"file": f, "dead": states[t] == "lost", "x": features(w), "win": w})
    return rows


def fit(rows):
    model = RandomForestClassifier(n_estimators=300, min_samples_leaf=2, class_weight="balanced", random_state=7)
    return model.fit([r["x"] for r in rows], [r["dead"] for r in rows])


def ask(model, rows):
    """Probability that a line is dead, for each slice."""
    return model.predict_proba([r["x"] for r in rows])[:, 1]


def check(train, test):
    said = ask(fit(train), test) > 0.5
    return int((said == [r["dead"] for r in test]).sum())


def score(correct, total):
    return {"correct": correct, "total": total, "percent": round(100 * correct / total, 1)}


def evaluate(rows):
    # Test 1: every recording is judged by a model that never saw that recording
    new_recording = sum(check([r for r in rows if r["file"] != f], [r for r in rows if r["file"] == f]) for f in range(1, 11))
    # Test 2: learn from one motor only, then judge the other motor
    one, two = [r for r in rows if r["file"] <= 5], [r for r in rows if r["file"] > 5]
    return {
        "new_recording": score(new_recording, len(rows)),
        "new_motor": score(check(one, two) + check(two, one), len(rows)),
        "seconds_per_slice": WIN / FS,
    }


# Three excerpts for the dashboard, each judged by a model that never saw that recording
PICKS = [("ok", "All lines working", 4, False), ("lost", "Line lost while running", 2, True), ("start", "Line missing at the start", 5, True)]


def export(rows):
    records = []
    for name, label, f, dead in PICKS:
        part = [r for r in rows if r["file"] == f and r["dead"] == dead]
        r = part[len(part) // 2]
        wave = r["win"][: FS // 10, 4]                                 # middle line, 0.1 s
        wave = (wave - wave.mean()).reshape(-1, 20).mean(axis=1)       # as 250 points
        records.append({
            "id": name, "label": label,
            "dead_line": round(float(ask(fit([q for q in rows if q["file"] != f]), [r])[0]), 3),
            "cur": [round(float(a), 3) for a in r["win"][:, AMP].std(axis=0)],
            "wave": [round(float(v), 4) for v in wave],
        })
    source = "Thomas, K. et al. Motor Fault Detection Data. Figshare (2025), CC BY 4.0, doi.org/10.6084/m9.figshare.27216219. Shortened excerpts."
    (HERE.parent / "dashboard" / "replay.json").write_text(json.dumps({"source": source, "records": records}), encoding="utf-8")
    return records


def draw(records):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    ink = "#10262f"
    plt.rcParams["font.family"] = ["Segoe UI", "DejaVu Sans"]
    fig, axes = plt.subplots(1, 2, figsize=(8, 2.7), dpi=200, sharey=True)
    for ax, r, title in zip(axes, records, ("All lines working", "Middle line dead")):
        ax.bar(range(3), r["cur"], width=0.36, color="#2a6d8c")
        for x, a in enumerate(r["cur"]):
            ax.text(x, a + 0.02, f"{a:.1f} A", ha="center", fontsize=12, fontweight="bold", color=ink)
        ax.set_title(title, fontsize=12.5, loc="left", color=ink)
        ax.set_xticks(range(3), ["Line 1", "Line 2", "Line 3"], fontsize=11, color=ink)
        ax.set_ylim(0, 0.68)
        ax.yaxis.set_visible(False)
        ax.tick_params(bottom=False)
        for side in ("top", "right", "left"):
            ax.spines[side].set_visible(False)
        ax.spines["bottom"].set_color("#9aabb3")
    fig.suptitle("Current in the three power lines, from real recordings", x=0.015, ha="left", fontsize=14, fontweight="bold", color=ink)
    fig.tight_layout()
    fig.savefig(HERE / "results.png")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    rows = load(sys.argv[1])
    results = evaluate(rows)
    (HERE / "results.json").write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(results, indent=2))
    records = export(rows)
    for r in records:
        print({k: v for k, v in r.items() if k != "wave"}, "peak", max(map(abs, r["wave"])))
    draw(records)
