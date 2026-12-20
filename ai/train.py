"""Motor fault detector: trains on real motor recordings and checks whether the answers can be trusted.

Two small Random Forests answer two questions:
  1. Is a power line dead?      uses the three currents
  2. Is the bearing damaged?    uses the three vibration axes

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
from scipy.stats import kurtosis
from sklearn.ensemble import RandomForestClassifier

FS = 50_000                 # samples per second
WIN = 10_000                # one slice = 0.2 s; slices never overlap
HERE = Path(__file__).parent

# Recordings 1-5: healthy motor. 6-10: the same five tests with a damaged bearing.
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


def current_features(win):
    amps = win[:, AMP].std(axis=0)
    return [*amps, (amps.max() - amps.min()) / amps.mean()]


def vibration_features(win):
    """For each axis: strength, spikiness, and how the energy splits between low and high frequencies."""
    out = []
    for i in range(3):
        a = win[:, i] - win[:, i].mean()
        power = np.abs(np.fft.rfft(a * np.hanning(WIN))) ** 2
        freq = np.fft.rfftfreq(WIN, 1 / FS)
        total = power[freq >= 5].sum()
        bands = [power[(freq >= lo) & (freq < hi)].sum() / total for lo, hi in ((5, 60), (60, 300), (300, 1500))]
        out += [a.std(), kurtosis(a), np.abs(a).max() / a.std(), *bands]
    return out


def load(folder):
    rows = []
    for f in range(1, 11):
        data = scipy.io.loadmat(Path(folder) / f"file_{f}.mat")["data"]
        wins = data[: len(data) // WIN * WIN].reshape(-1, WIN, 9)
        states = [state(w) for w in wins]
        for t, w in enumerate(wins):
            # skip slices within 1 s of a change: start-up and switching are neither healthy nor faulty
            if states[t] == "changing" or any(s != states[t] for s in states[max(0, t - 5): t + 6]):
                continue
            rows.append({"file": f, "t": t, "state": states[t], "dead_line": states[t] == "lost", "bearing": f > 5,
                         "cur": current_features(w), "vib": vibration_features(w), "win": w})
    return rows


QUESTIONS = {"dead_line": "cur", "bearing": "vib"}


def fit(rows, question):
    model = RandomForestClassifier(n_estimators=300, min_samples_leaf=2, class_weight="balanced", random_state=7)
    return model.fit([r[QUESTIONS[question]] for r in rows], [r[question] for r in rows])


def ask(model, rows, question):
    """Probability that the answer is yes, for each slice."""
    return model.predict_proba([r[QUESTIONS[question]] for r in rows])[:, 1]


def right(model, rows, question):
    yes = ask(model, rows, question) > 0.5
    return int((yes == [r[question] for r in rows]).sum())


def split_by_time(rows):
    """First 60% of each stretch trains and the last 40% tests, with 1 s thrown away in between."""
    train, test = [], []
    for key in sorted({(r["file"], r["state"]) for r in rows}):
        part = [r for r in rows if (r["file"], r["state"]) == key]
        cut = part[int(len(part) * 0.6)]["t"]
        train += [r for r in part if r["t"] < cut]
        test += [r for r in part if r["t"] >= cut + 5]
    return train, test


def score(correct, total):
    return {"correct": correct, "total": total, "percent": round(100 * correct / total, 1)}


def evaluate(rows):
    on = [r for r in rows if r["state"] != "off"]
    off = [r for r in rows if r["state"] == "off" and r["win"][:, VOLT].std(axis=0).max() < 1]
    train, test = split_by_time(on)
    models = {q: fit(train, q) for q in QUESTIONS}

    # Test 1: later parts of the same recordings, both answers must be right
    both = [(ask(m, test, q) > 0.5) == [r[q] for r in test] for q, m in models.items()]
    results = {"later_parts": score(int(np.logical_and(*both).sum()), len(test))}

    # Test 2: dead power line, each recording tested by a model that never saw it
    hits = sum(right(fit([r for r in on if r["file"] != f], "dead_line"), [r for r in on if r["file"] == f], "dead_line") for f in range(1, 11))
    results["dead_line_new_recording"] = score(hits, len(on))

    # Test 3: damaged bearing at a load the model never saw (train on 0 and 0.4 Nm, test on 0.8 Nm)
    unseen = [r for r in on if r["file"] in (4, 9)]
    model = fit([r for r in on if r["file"] in (1, 3, 6, 8)], "bearing")
    results["bearing_new_load"] = score(right(model, unseen, "bearing"), len(unseen))

    # Test 4, the reality check: a motor that is switched off cannot show a bearing fault.
    # If the model still says "damaged bearing", it recognises the recording, not the bearing.
    def says_bearing(part):
        times = int((ask(model, part, "bearing") > 0.5).sum())
        return {"times": times, "total": len(part), "percent": round(100 * times / len(part), 1)}
    results["says_damaged_bearing"] = {
        "healthy_running": says_bearing([r for r in unseen if not r["bearing"]]),
        "damaged_running": says_bearing([r for r in unseen if r["bearing"]]),
        "healthy_switched_off": says_bearing([r for r in off if not r["bearing"]]),
        "damaged_switched_off": says_bearing([r for r in off if r["bearing"]]),
    }
    results["slices"] = {"train": len(train), "test": len(test), "seconds_each": WIN / FS}
    return results, models, test, off


def draw(results):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    r = results["says_damaged_bearing"]
    bars = [("Healthy motor, running", "healthy_running", "#2a6d8c"), ("Damaged motor, running", "damaged_running", "#2a6d8c"),
            ("Damaged motor, switched off", "damaged_switched_off", "#c8382b")]
    plt.rcParams["font.family"] = ["Segoe UI", "DejaVu Sans"]
    fig, ax = plt.subplots(figsize=(8, 2.9), dpi=200)
    for y, (_, key, colour) in enumerate(bars):
        ax.barh(y, r[key]["percent"], height=0.42, color=colour)
        ax.text(r[key]["percent"] + 1.5, y, f'{r[key]["percent"]:.0f}%', va="center", fontsize=13, fontweight="bold", color="#10262f")
    ax.text(2, 2, "should be 0%: a still motor cannot shake", va="center", color="white", fontsize=10.5)
    ax.set_yticks(range(3), [b[0] for b in bars], fontsize=11.5, color="#10262f")
    ax.invert_yaxis()
    ax.set_xlim(0, 112)
    ax.xaxis.set_visible(False)
    ax.tick_params(left=False)
    for side in ("top", "right", "bottom"):
        ax.spines[side].set_visible(False)
    ax.spines["left"].set_color("#9aabb3")
    fig.suptitle('How often the AI says "damaged bearing"', x=0.015, ha="left", fontsize=14, fontweight="bold", color="#10262f")
    fig.tight_layout()
    fig.savefig(HERE / "results.png")


def export(models, test, off):
    """Four short excerpts for the dashboard. None of them was used for training."""
    running = [r for r in test if r["state"] == "all"]
    picks = [("healthy", "Healthy motor", [r for r in running if r["file"] == 4]),
             ("phase", "Dead power line", [r for r in test if r["file"] == 2 and r["dead_line"]]),
             ("bearing", "Damaged bearing", [r for r in running if r["file"] == 9]),
             ("off", "Trick test: motor off", [r for r in off if r["file"] == 6])]
    records = []
    for name, label, part in picks:
        r = part[len(part) // 2]
        column = 4 if name == "phase" else 0
        wave = r["win"][: FS // 10, column]
        wave = (wave - wave.mean()).reshape(-1, 20).mean(axis=1)       # 0.1 s as 250 points
        records.append({
            "id": name, "label": label, "chart": "current" if name == "phase" else "vibration",
            "dead_line": round(float(ask(models["dead_line"], [r], "dead_line")[0]), 3),
            "bearing": round(float(ask(models["bearing"], [r], "bearing")[0]), 3),
            "vib": round(float(np.sqrt((r["win"][:, AX].std(axis=0) ** 2).sum())), 4),
            "cur": [round(float(a), 3) for a in r["win"][:, AMP].std(axis=0)],
            "wave": [round(float(v), 4) for v in wave],
        })
    source = "Thomas, K. et al. Motor Fault Detection Data. Figshare (2025), CC BY 4.0, doi.org/10.6084/m9.figshare.27216219. Shortened excerpts."
    (HERE.parent / "dashboard" / "replay.json").write_text(json.dumps({"source": source, "records": records}), encoding="utf-8")
    for r in records:
        print({k: v for k, v in r.items() if k != "wave"})


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    results, models, test, off = evaluate(load(sys.argv[1]))
    (HERE / "results.json").write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(results, indent=2))
    draw(results)
    export(models, test, off)
