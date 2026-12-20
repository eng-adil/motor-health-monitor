'use strict';

const BROKER = 'wss://broker.emqx.io:8084/mqtt';
const TOPIC = 'motor-health/a7f3c91e5b24/telemetry';   // same topic as wokwi/sketch/sketch.ino
const WOKWI_URL = 'https://wokwi.com/projects/483923332824477697';
const WINDOW_S = 120;                                   // seconds shown on the chart
const STALE_S = 5;                                      // silence before the page says so

const $ = id => document.getElementById(id);

// ---------- words: every status the motor can report, in plain language ----------
const WORDS = {
  'ok none': ['The motor is healthy', 'Nothing to do. Keep it running.', 'Watching all the time turns a surprise breakdown into a planned repair.'],
  'warn vibration': ['The motor is shaking more than normal', 'Plan a bearing check this week.', 'Extra shaking can be an early sign of a worn bearing.'],
  'fault vibration': ['The motor is shaking badly', 'Stop the motor and inspect the bearing.', 'A bearing that locks up can stop the whole production line.'],
  'warn temperature': ['The motor is running hot', 'Check that the fan and air vents are clear.', 'Heat slowly damages the insulation inside a motor.'],
  'fault temperature': ['The motor is overheating', 'Stop the motor and let it cool down.', 'Burnt insulation can end a motor\'s life.'],
  'warn load': ['The motor is working too hard', 'Reduce the load on the motor.', 'Overwork wastes energy and shortens the motor\'s life.'],
  'fault load': ['The motor is overloaded', 'Stop the motor and remove the load.', 'A motor this overloaded can burn out.'],
  'fault phase': ['One of its three power lines is dead', 'Stop the motor and call an electrician.', 'The other two lines carry the extra work and overheat the motor.'],
  'sensor sensor': ['The temperature sensor is not answering', 'Check the sensor and its cable.', 'The other readings still work, but overheating would go unnoticed.'],
};
const STATE_WORD = { ok: 'Healthy', warn: 'Warning', fault: 'Fault', sensor: 'Sensor problem', wait: 'No live data' };
const ICON = {
  ok: 'M4 12.5l5.5 5.5L20 6.5', warn: 'M12 3.5L22 20.5H2zM12 10v5M12 17.8v.1',
  fault: 'M8 2.5h8l5.5 5.5v8L16 21.5H8L2.5 16V8zM12 7v6M12 16.8v.1',
  sensor: 'M12 3a9 9 0 100 18 9 9 0 000-18M9.5 9.5a2.5 2.5 0 114 2c-1 .7-1.5 1.2-1.5 2M12 17v.1',
  wait: 'M5 12h.1M12 12h.1M19 12h.1',
};

// ---------- the four readings, in the order they sit on the motor drawing ----------
const METRICS = {
  cur:  { name: 'Current', unit: 'A', mean: 'How hard it works', get: m => Math.max(...m.cur), digits: 1, axis: [0, 1, 2, 3, 4, 5], limitWord: 'above' },
  temp: { name: 'Temperature', unit: '°C', mean: 'How hot it gets', get: m => m.temp, digits: 0, axis: [20, 40, 60, 80, 100], limitWord: 'above' },
  vib:  { name: 'Vibration', unit: 'g', mean: 'How much it shakes', get: m => m.vib, digits: 2, axis: [0, 0.3, 0.6, 0.9, 1.2], limitWord: 'above' },
  rpm:  { name: 'Speed', unit: 'rpm', mean: 'How fast it turns', get: m => m.rpm, digits: 0, axis: [900, 1050, 1200, 1350, 1500], limitWord: 'below' },
};
const show = (key, v) => (v == null ? '–' : v.toLocaleString('en', { minimumFractionDigits: METRICS[key].digits, maximumFractionDigits: METRICS[key].digits }));

// one line at zero while the others carry current (all at zero just means switched off)
const lineIsDead = msg => msg.cur.some(a => a < 0.05) && msg.cur.some(a => a > 0.1);

function level(key, msg) {
  const v = METRICS[key].get(msg);
  if (v == null) return 'none';
  if (key === 'cur' && lineIsDead(msg)) return 'fault';
  const [warn, fault] = msg.lim[key];
  const over = limit => (METRICS[key].limitWord === 'above' ? v >= limit : v <= limit);
  return over(fault) ? 'fault' : over(warn) ? 'warn' : 'ok';
}

const CAUSE_METRIC = { vibration: 'vib', temperature: 'temp', load: 'cur', phase: 'cur' };

// ---------- state ----------
let boards = new Map(), board = null;   // live boards seen lately, and the one being shown
let mode, selected = 'vib', history = [], alerts = [], lastKey = '', lastAt = 0, client = null, replay = null, record = null, hover = null;

// ---------- message check: the broker is public, so trust nothing ----------
function parse(text) {
  if (text.length > 1000) return null;
  let m; try { m = JSON.parse(text); } catch { return null; }
  const num = (v, lo, hi) => typeof v === 'number' && v >= lo && v <= hi;
  const pair = p => Array.isArray(p) && p.length === 2 && p.every(v => num(v, 0, 10000));
  const good = m && m.v === 1 && /^[0-9A-F]{4}$/.test(m.id) && WORDS[`${m.status} ${m.cause}`] && num(m.vib, 0, 20) && (m.temp === null || num(m.temp, -55, 200))
    && Array.isArray(m.cur) && m.cur.length === 3 && m.cur.every(a => num(a, 0, 100)) && num(m.rpm, 0, 10000)
    && m.lim && ['vib', 'temp', 'cur', 'rpm'].every(k => pair(m.lim[k]));
  return good ? m : null;
}

function receive(msg, at = Date.now()) {
  history.push({ at, msg });
  history = history.filter(h => h.at > Date.now() - (WINDOW_S + 5) * 1000);
  lastAt = at;
  const key = `${msg.status} ${msg.cause}`;
  if (key !== lastKey) {
    if (lastKey) alerts = [{ at, status: msg.status, text: msg.status === 'ok' ? 'The motor is back to normal' : WORDS[key][0] }, ...alerts].slice(0, 5);
    lastKey = key;
    selected = CAUSE_METRIC[msg.cause] ?? selected;   // show the chart that explains the problem
  }
  if (Date.now() - at < 500) render();
}

// ---------- drawing ----------
function verdict(status, [headline, action, why], word = STATE_WORD[status]) {
  document.body.dataset.status = status;
  const set = (id, text) => { if ($(id).textContent !== text) $(id).textContent = text; };   // avoids repeated screen-reader announcements
  set('stateWord', word); set('headline', headline); set('action', action); set('why', why);
  $('stateIcon').setAttribute('d', ICON[status]);
}

function drawMotor(msg) {
  const style = document.body.style;
  style.setProperty('--shake', `${msg ? Math.min(5, Math.max(0, (msg.vib - 0.15) * 5)).toFixed(2) : 0}px`);
  style.setProperty('--heat', msg && msg.temp != null ? Math.min(0.75, Math.max(0, (msg.temp - 50) / 50)).toFixed(2) : 0);
  // set the turning speed only when it changes enough to see, because a change restarts the animation
  const spin = msg && msg.rpm ? Math.round(6500 / msg.rpm) / 10 : 0.5;
  style.setProperty('--spin', `${spin}s`);
  document.body.classList.toggle('phase-lost', !!msg && lineIsDead(msg));
}

function drawReadings(msg) {
  for (const [key, metric] of Object.entries(METRICS)) {
    const b = $(`r-${key}`), v = msg ? metric.get(msg) : null, lv = msg ? level(key, msg) : 'none';
    b.className = `r-level-${lv}`;
    b.setAttribute('aria-pressed', key === selected);
    b.querySelector('.num').textContent = show(key, v);
    b.querySelector('small').textContent = v == null ? '' : metric.unit;
    const dead = msg && key === 'cur' && lineIsDead(msg);
    b.querySelector('.r-state').textContent = !msg ? 'Waiting' : v == null ? (mode === 'real' ? 'Not recorded' : 'No signal')
      : dead ? 'One line at 0 A'
      : mode === 'real' ? 'Measured'
      : { ok: 'Normal', warn: key === 'rpm' ? 'Low' : 'High', fault: key === 'rpm' ? 'Too low' : 'Too high' }[lv];
  }
}

const NS = 'http://www.w3.org/2000/svg';
function el(tag, attrs, text) {
  const e = document.createElementNS(NS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (text != null) e.textContent = text;
  return e;
}

// points: [{x, y, label}], one line only, so the title names it and no legend is needed
function drawChart({ points, x0, x1, axis, limit, above, xTicks, fmt }) {
  const svg = $('plot'), W = svg.clientWidth, H = svg.clientHeight;
  const L = 46, R = 16, T = 12, B = 26, lo = axis[0], hi = axis.at(-1);
  const X = v => L + (v - x0) / (x1 - x0) * (W - L - R);
  const Y = v => T + (1 - (Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * (H - T - B);
  const out = [];
  if (limit != null) {
    const y = Y(limit), top = above ? y : T, bottom = above ? H - B : y;
    out.push(el('rect', { class: 'zone', x: L, width: W - L - R, y: top, height: bottom - top }));
  }
  for (const t of axis) {
    out.push(el('line', { class: 'grid', x1: L, x2: W - R, y1: Y(t), y2: Y(t) }));
    out.push(el('text', { class: 'tick', x: L - 8, y: Y(t) + 4, 'text-anchor': 'end' }, fmt(t)));
  }
  for (const [v, label, anchor] of xTicks) out.push(el('text', { class: 'tick', x: X(v), y: H - 6, 'text-anchor': anchor }, label));
  if (limit != null) {
    out.push(el('line', { class: 'limit', x1: L, x2: W - R, y1: Y(limit), y2: Y(limit) }));
    out.push(el('text', { class: 'tick', x: L + 8, y: Y(limit) + (above ? -6 : 16) }, `Warning limit ${fmt(limit)}`));
  }
  const pts = points.filter(p => p.y != null && p.x >= x0);
  if (pts.length) {
    // break the line where data went missing, instead of drawing across the gap
    let d = '';
    pts.forEach((p, i) => { d += `${i && (p.gap == null || p.x - pts[i - 1].x < p.gap) ? 'L' : 'M'}${X(p.x).toFixed(1)} ${Y(p.y).toFixed(1)}`; });
    out.push(el('path', { class: 'line', d }));
    const end = pts.at(-1);
    if (end.gap != null) out.push(el('circle', { class: 'dot', cx: X(end.x), cy: Y(end.y), r: 5 }));
  }
  let near = null;
  if (hover != null && pts.length) {
    near = pts.reduce((a, b) => (Math.abs(X(b.x) - hover) < Math.abs(X(a.x) - hover) ? b : a));
    out.push(el('line', { class: 'cross', x1: X(near.x), x2: X(near.x), y1: T, y2: H - B }));
    out.push(el('circle', { class: 'dot', cx: X(near.x), cy: Y(near.y), r: 5 }));
    $('tip').children[0].textContent = near.value;
    $('tip').children[1].textContent = near.label;
    $('tip').style.left = `${Math.min(W - 90, Math.max(90, X(near.x)))}px`;
  }
  $('tip').hidden = !near;
  svg.replaceChildren(...out);
}

function drawTrend() {
  const metric = METRICS[selected], now = Date.now(), last = history.at(-1)?.msg;
  const limit = last?.lim[selected][0] ?? null;
  $('chartTitle').textContent = `${metric.name} over the last 2 minutes`;
  $('chartNote').textContent = limit == null ? '' : `Green area is normal (${metric.limitWord === 'above' ? 'below' : 'above'} ${show(selected, limit)} ${metric.unit}).`;
  drawChart({
    points: history.map(h => {
      const y = metric.get(h.msg), ago = Math.round((now - h.at) / 1000);
      return { x: h.at, y, gap: 3500, value: `${show(selected, y)} ${metric.unit}`, label: ago < 1 ? 'now' : `${ago} s ago` };
    }),
    x0: now - WINDOW_S * 1000, x1: now, axis: metric.axis, limit, above: metric.limitWord === 'above',
    xTicks: [[now - 120000, '2 min ago', 'start'], [now - 60000, '1 min ago', 'middle'], [now, 'Now', 'end']],
    fmt: v => show(selected, v),
  });
}

function drawLists() {
  $('alertsEmpty').hidden = alerts.length > 0;
  $('alerts').replaceChildren(...alerts.map(a => {
    const li = document.createElement('li'), t = document.createElement('time'), s = document.createElement('span'), b = document.createElement('b');
    t.textContent = new Date(a.at).toLocaleTimeString('en-GB');
    b.textContent = `${STATE_WORD[a.status]}: `;
    s.append(b, a.text); li.append(t, s);
    return li;
  }));
  const last = history.at(-1);
  $('raw').textContent = last ? JSON.stringify(last.msg) : 'No message yet';
  $('rows').replaceChildren(...history.slice(-10).reverse().map(({ at, msg }) => {
    const tr = document.createElement('tr');
    for (const c of [new Date(at).toLocaleTimeString('en-GB'), msg.cur.map(a => a.toFixed(1)).join(' / '), show('temp', msg.temp), show('vib', msg.vib), show('rpm', msg.rpm), STATE_WORD[msg.status]]) {
      tr.append(Object.assign(document.createElement('td'), { textContent: c }));
    }
    return tr;
  }));
}

function render() {
  if (mode === 'real') return renderReal();
  const last = history.at(-1)?.msg, silent = (Date.now() - lastAt) / 1000, stale = !last || silent > STALE_S;
  if (mode === 'live') {
    const connected = client?.connected;
    $('liveState').textContent = !connected ? 'Connecting to the message service…' : stale ? 'Connected, waiting for the simulation' : `Receiving live readings from board ${board}`;
    const ids = boards.size > 1 ? [...boards.keys()].sort() : [];
    if ($('boards').childElementCount !== ids.length) choices('boards', ids.map(id => [id, `Board ${id}`]), id => { showBoard(id); render(); });
    press('boards', board);
    $('boards').hidden = !ids.length;
    $('liveHelp').textContent = stale ? 'Open the simulation and press its green play button. Readings appear here after it joins Wi-Fi.'
      : boards.size > 1 ? 'Several simulations are running. Pick the board number shown on your small screen.'
      : 'Keep both windows visible. Turn a knob or flip the switch, and watch this page react.';
  }
  if (stale) {
    verdict('wait', last ? [`No readings for ${Math.round(silent)} seconds`, 'Check that the simulation is still running.', 'Old readings are never shown as if they were live.']
      : ['Waiting for the motor', 'Start the simulation to see live readings.', 'Prefer not to? The guided demo works by itself.']);
    drawMotor(null); drawReadings(null);
  } else {
    verdict(last.status, WORDS[`${last.status} ${last.cause}`]);
    drawMotor(last); drawReadings(last);
  }
  drawTrend(); drawLists();
}

// ---------- real motor data ----------
// Each recording: what really happened, and how far the AI's answer can be trusted.
const TRUTH = {
  healthy: { deadLine: false, bearing: false, action: 'Right. Nothing was wrong with this motor.', why: 'The researchers set up every test themselves, so the true answer is known.' },
  phase: { deadLine: true, bearing: false, action: 'Right, and you can trust this one.', why: 'The chart shows it: no current flows in the middle power line.' },
  bearing: { deadLine: false, bearing: true, action: 'Right, but do not trust this answer yet.', why: 'Try the trick test to see why.' },
  off: { deadLine: false, bearing: false, action: 'Wrong. This motor was switched off.', why: 'A still motor cannot show a bearing fault. The AI learned to recognise the recording, not the bearing.' },
};
const NO_LIMITS = { vib: [1e9, 1e9], temp: [1e9, 1e9], cur: [1e9, 1e9], rpm: [0, 0] };
const WAVE = {
  vibration: { title: 'Vibration during a tenth of a second', unit: 'g', digits: 2, axis: [-0.10, -0.05, 0, 0.05, 0.10] },
  current: { title: 'Current in the middle power line', unit: 'A', digits: 1, axis: [-0.8, -0.4, 0, 0.4, 0.8] },
};

function renderReal() {
  document.body.classList.toggle('stopped', record?.id === 'off');
  if (!record) {
    verdict('wait', ['Loading the recordings', 'This takes a moment.', '']);
    drawMotor(null); drawReadings(null); $('plot').replaceChildren(); return;
  }
  const r = record, truth = TRUTH[r.id], deadLine = r.dead_line > 0.5, bearing = r.bearing > 0.5;
  const right = deadLine === truth.deadLine && bearing === truth.bearing;
  const says = [bearing && 'damaged bearing', deadLine && 'dead power line'].filter(Boolean).join(' and ') || 'healthy';
  verdict(!right ? 'sensor' : deadLine || bearing ? 'fault' : 'ok', [`The AI says: ${says}`, truth.action, truth.why], right ? 'The AI is right' : 'The AI is wrong');
  const msg = { vib: r.vib, temp: null, cur: r.cur, rpm: null, lim: NO_LIMITS };
  selected = r.chart === 'current' ? 'cur' : 'vib';
  drawMotor(msg); drawReadings(msg);
  const w = WAVE[r.chart], last = r.wave.length - 1;
  $('chartTitle').textContent = w.title;
  $('chartNote').textContent = 'A real recording from a university test motor.';
  drawChart({
    points: r.wave.map((y, i) => ({ x: i, y, value: `${y.toFixed(3)} ${w.unit}`, label: `at ${Math.round(i / last * 100)} ms` })),
    x0: 0, x1: last, axis: w.axis, limit: null,
    xTicks: [[0, '0 ms', 'start'], [last / 2, '50 ms', 'middle'], [last, '100 ms', 'end']],
    fmt: v => v.toFixed(w.digits),
  });
  $('probs').replaceChildren(...[['Dead power line', r.dead_line], ['Damaged bearing', r.bearing]].map(([label, p]) => {
    const d = document.createElement('div'), dt = document.createElement('dt'), dd = document.createElement('dd'), bar = document.createElement('i');
    dt.textContent = label; dd.textContent = `${Math.round(p * 100)}%`; bar.style.setProperty('--p', `${p * 100}%`);
    d.append(dt, dd, bar); return d;
  }));
}

async function loadReplay() {
  if (replay) return;
  try {
    replay = await (await fetch('replay.json')).json();
  } catch {
    if (mode === 'real') verdict('wait', ['The recordings did not load', 'Refresh the page, or open it through a web server.', 'The guided demo still works.']);
    return;
  }
  choices('recordings', replay.records.map(r => [r.id, r.label]), id => { record = replay.records.find(r => r.id === id); render(); });
  $('recordings').firstElementChild.click();
}

// ---------- controls ----------
function choices(box, items, pick) {
  $(box).replaceChildren(...items.map(([id, label]) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: label });
    b.dataset.id = id; b.setAttribute('aria-pressed', 'false');
    b.onclick = () => { press(box, id); pick(id); };
    return b;
  }));
}
const press = (box, id) => { for (const b of $(box).children) b.setAttribute('aria-pressed', b.dataset.id === id); };

// Several people may run the simulation at once. Show one board at a time and never mix them.
function fromBoard(msg) {
  boards.set(msg.id, Date.now());
  for (const [id, seen] of boards) if (Date.now() - seen > STALE_S * 2000) boards.delete(id);
  if (!boards.has(board)) showBoard(msg.id);
  if (msg.id === board) receive(msg);
}

function showBoard(id) {
  board = id; history = []; alerts = []; lastKey = ''; lastAt = 0;
}

function connect() {
  if (client) return;
  client = mqtt.connect(BROKER, { reconnectPeriod: 3000, connectTimeout: 10000, clientId: `mhm-page-${Math.random().toString(16).slice(2, 10)}` });
  client.on('connect', () => client.subscribe(TOPIC));
  client.on('message', (_, payload) => {
    const msg = mode === 'live' && parse(payload.toString());
    if (msg) fromBoard(msg);
  });
  client.on('error', () => {});   // the page already shows "Connecting" and the library retries
}

const SOURCE = { demo: 'Guided demo with simulated readings', live: 'Live readings from a simulated ESP32-S3', real: 'Real recordings, judged by our AI' };

function setMode(next) {
  mode = next;
  Demo.stop();
  if (next !== 'live' && client) { client.end(true); client = null; }
  history = []; alerts = []; lastKey = ''; lastAt = 0; hover = null; boards.clear(); board = null;
  document.body.dataset.mode = next;
  document.body.classList.remove('stopped');
  $('source').textContent = SOURCE[next];
  for (const b of document.querySelectorAll('.modes button')) b.setAttribute('aria-pressed', b.dataset.mode === next);
  for (const m of ['demo', 'live', 'real']) $(`panel-${m}`).hidden = m !== next;
  $('alertsBox').hidden = next === 'real'; $('aiBox').hidden = next !== 'real';
  for (const b of $('readings').children) b.disabled = next === 'real';
  window.history.replaceState(null, '', `#${next}`);
  if (next === 'demo') { Demo.start(receive); press('scenarios', 'healthy'); }
  if (next === 'live') connect();
  render();
  if (next === 'real') loadReplay();
}

// ---------- start ----------
$('wokwiLink').href = WOKWI_URL;
$('readings').append(...Object.entries(METRICS).map(([key, m]) => {
  const b = Object.assign(document.createElement('button'), { type: 'button', id: `r-${key}` });
  const span = (cls, text = '') => Object.assign(document.createElement('span'), { className: cls, textContent: text });
  const value = span('r-value'); value.append(span('num'), document.createElement('small'));
  b.append(span('r-name', m.name), value, span('r-state'), span('r-mean', m.mean));
  b.onclick = () => { selected = key; render(); };
  return b;
}));
choices('scenarios', Object.entries(Demo.STORIES).map(([id, s]) => [id, s.label]), id => Demo.play(id, receive));
for (const b of document.querySelectorAll('.modes button')) b.onclick = () => setMode(b.dataset.mode);

const chart = $('chart');
chart.onpointermove = e => { hover = e.clientX - chart.getBoundingClientRect().left; render(); };
chart.onpointerleave = chart.onblur = () => { hover = null; render(); };
chart.onkeydown = e => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  e.preventDefault();
  hover = Math.min(chart.clientWidth, Math.max(46, (hover ?? chart.clientWidth) + (e.key === 'ArrowLeft' ? -12 : 12))); render();
};
new ResizeObserver(() => render()).observe(chart);
setInterval(() => { if (mode === 'live') render(); }, 1000);

const wanted = location.hash.slice(1);
setMode(SOURCE[wanted] ? wanted : 'demo');
