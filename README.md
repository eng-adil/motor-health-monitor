# Motor Health Monitor

Motors show signs before they fail. We read those signs, explain them in plain words, and say what to do.

**[Open the live dashboard](https://eng-adil.github.io/motor-health-monitor/)**, [watch the 85-second video](https://eng-adil.github.io/motor-health-monitor/docs/demo.mp4), or [read the one-page report](docs/report.pdf).

![Dashboard saying the motor is shaking badly and should be stopped](docs/dashboard.png)

## Try it in 30 seconds

1. Open the dashboard. It starts in **Guided demo**.
2. Click **Worn bearing** and watch the motor.
3. Read the big sentence. It tells you what is wrong and what to do.

To run it live, choose **Live simulation** and press the green play button. The simulated controller runs inside the page, and the first reading takes about 20 seconds. Keep the page on screen, because browsers pause hidden ones. You can also open the [simulation in Wokwi](https://wokwi.com/projects/483923332824477697).

## How it works

![Sense, decide, send, explain](docs/diagram.png)

| Folder | What is inside |
|---|---|
| `wokwi/` | ESP32-S3 firmware and circuit. Networking runs on its own core, so a Wi-Fi problem cannot delay the alarm. |
| `dashboard/` | The web page, in plain HTML, CSS and JavaScript. It checks every message before using it. |
| `ai/` | A small Random Forest model that spots a dead power line, with its tests and results. |

## The AI check

This part is **not connected to a motor**. It plays back real recordings from a public dataset, measured on a university test motor. For each one, the AI answers one question: is a power line dead?

![Bar chart from real recordings. All lines working: 0.5 A in each line. Middle line dead: 0.5, 0.0 and 0.5 A](ai/results.png)

| Test | Correct answers |
|---|---|
| Recordings it had never seen | 100% (797 of 797) |
| A motor it had never seen | 100% (797 of 797) |

The answer makes sense: when a line dies, its current drops to zero while the other two keep working.

To repeat our results, download the ten `.mat` recordings, name them `file_1.mat` to `file_10.mat`, then run:

```
pip install numpy scipy scikit-learn matplotlib
python ai/train.py <folder with the recordings>
```

## Limits

- The live readings are simulated, and the warning limits are demo values.
- The AI checks power lines only, and only on the recordings. It does not judge the simulation.
- The dataset covers only two motors.
- The live link uses a public test server, so anyone could read or send messages. No personal data is sent.

## Credits

Built by Mohammad Adil Abdulrashid and Muzammil Shehbaz.

Dataset: Thomas, K. et al. (2025), [Motor Fault Detection Data](https://doi.org/10.6084/m9.figshare.27216219), Figshare, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). `dashboard/replay.json` holds three shortened excerpts.
