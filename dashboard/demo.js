// Guided demo: plays scripted stories using the same message format as the ESP32.
// The status in each step is part of the script. The real rules live in wokwi/sketch/sketch.ino.
const Demo = (() => {
  const LIMITS = { vib: [0.35, 0.70], temp: [60, 80], cur: [2.1, 2.6], rpm: [1230, 1150] };
  const HEALTHY = { vib: 0.12, temp: 46, cur: [1.5, 1.5, 1.5], rpm: 1352 };

  // each step: [seconds after the start, status, cause, values the motor drifts towards]
  const STORIES = {
    healthy: { label: 'Healthy', steps: [[0, 'ok', 'none', HEALTHY]] },
    heat: { label: 'Overheating', steps: [
      [0, 'ok', 'none', { ...HEALTHY, temp: 72 }],
      [6, 'warn', 'temperature', { ...HEALTHY, temp: 93 }],
      [14, 'fault', 'temperature', { ...HEALTHY, temp: 91 }]] },
    bearing: { label: 'Worn bearing', steps: [
      [0, 'ok', 'none', { ...HEALTHY, vib: 0.52 }],
      [6, 'warn', 'vibration', { ...HEALTHY, vib: 0.95, temp: 52 }],
      [13, 'fault', 'vibration', { ...HEALTHY, vib: 0.92, temp: 55 }]] },
    phase: { label: 'Lost power line', steps: [
      [0, 'ok', 'none', { vib: 0.33, temp: 50, cur: [2.5, 0, 2.5], rpm: 1293 }],
      [3, 'fault', 'phase', { vib: 0.33, temp: 57, cur: [2.5, 0, 2.5], rpm: 1293 }]] },
  };

  let now, story, startedAt, seq, timer;

  const wobble = (v, amount) => v * (1 + (Math.random() - 0.5) * amount);
  const drift = (from, to, rate) => from + (to - from) * rate;

  function message(status, cause) {
    return {
      v: 1, id: 'demo', seq: seq++, status, cause,
      vib: +wobble(now.vib, 0.14).toFixed(3),
      temp: +wobble(now.temp, 0.008).toFixed(1),
      cur: now.cur.map(a => (a < 0.05 ? 0 : +wobble(a, 0.03).toFixed(2))),
      rpm: Math.round(wobble(now.rpm, 0.004)),
      lim: LIMITS,
    };
  }

  function tick(send) {
    const t = (Date.now() - startedAt) / 1000;
    const [, status, cause, target] = STORIES[story].steps.findLast(s => t >= s[0]);
    now.vib = drift(now.vib, target.vib, 0.28);
    now.temp = drift(now.temp, target.temp, 0.2);
    now.rpm = drift(now.rpm, target.rpm, 0.4);
    // a cut wire is instant, so current does not drift down to zero
    now.cur = now.cur.map((a, i) => (target.cur[i] === 0 ? 0 : drift(a, target.cur[i], 0.5)));
    send(message(status, cause));
  }

  return {
    STORIES,
    start(send) {
      seq = 0; now = structuredClone(HEALTHY);
      // two minutes of healthy history, so the chart has something to compare with
      for (let s = 120; s > 0; s--) send(message('ok', 'none'), Date.now() - s * 1000);
      this.play('healthy', send);
    },
    play(name, send) {
      clearInterval(timer);
      story = name; startedAt = Date.now(); now = structuredClone(HEALTHY);
      tick(send);
      timer = setInterval(() => tick(send), 1000);
    },
    stop() { clearInterval(timer); },
  };
})();
