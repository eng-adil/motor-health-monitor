# Motor Health Monitor

Motors show signs before they fail. We read those signs, explain them in plain words, and say what to do.

**[Open the live dashboard](https://eng-adil.github.io/motor-health-monitor/)**, [watch the 85-second video](https://eng-adil.github.io/motor-health-monitor/docs/demo.mp4), or [read the one-page report](docs/report.pdf).

![Dashboard saying the motor is shaking badly and should be stopped](docs/dashboard.png)

## Try it in 30 seconds

1. Open the dashboard. It starts in **Guided demo**.
2. Click **Worn bearing** and watch the motor.
3. Read the big sentence. It tells you what is wrong and what to do.

To run it live, open the [simulated controller](https://wokwi.com/projects/483923332824477697), press play, and choose **Live simulation** on the dashboard. Keep both windows visible, because browsers pause hidden ones.

## How it works

![Sense, decide, send, explain](docs/diagram.png)

| Folder | What is inside |
|---|---|
| `wokwi/` | ESP32-S3 firmware and circuit. Networking runs on its own core, so a Wi-Fi problem cannot delay the alarm. |
| `dashboard/` | The web page, in plain HTML, CSS and JavaScript. It checks every message before using it. |
| `ai/` | Two Random Forest models trained on real motor recordings, with the tests and results. |

## What the AI can and cannot do

![The AI says damaged bearing for 0% of healthy motor data, 100% of damaged motor data, and 100% of data with the damaged motor switched off](ai/results.png)

- **Dead power line:** 100% correct on recordings it had never seen. The current in that line really drops to zero, so the answer makes sense.
- **Damaged bearing:** also 100% correct on a load it had never seen, but do not trust it yet. It gave the same answer when the motor was switched off, so it learned to recognise the recording, not the bearing.

To repeat our results, download the ten `.mat` recordings, name them `file_1.mat` to `file_10.mat`, then run:

```
pip install numpy scipy scikit-learn matplotlib
python ai/train.py <folder with the recordings>
```

## Limits

- The live readings are simulated, and the warning limits are demo values. This is not a safety device.
- The AI runs on the real recordings only. It does not judge the simulation.
- The recordings cover one healthy motor and one damaged motor.
- The live link uses a public test server, so anyone could read or send messages. No personal data is sent.

## Credits

Built by Mohammad Adil Abdulrashid and Muzammil Shehbaz.

Real recordings: Thomas, K. et al. (2025), [Motor Fault Detection Data](https://doi.org/10.6084/m9.figshare.27216219), Figshare, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). `dashboard/replay.json` holds four shortened excerpts.
