// Motor Health Monitor: ESP32-S3 firmware (runs in the Wokwi simulator)
//
// Reads four simulated motor measurements, decides if the motor is healthy,
// shows the answer on the lights, buzzer and screen, and sends it to the web dashboard.
//
// Core 1 (loop)        : sensors, decision, lights, buzzer, screen
// Core 0 (networkTask) : Wi-Fi and MQTT, so a network problem can never delay the alarm

#include <WiFi.h>
#include <PubSubClient.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <Wire.h>
#include <U8g2lib.h>

// ---------- wiring ----------
const int PIN_TEMP = 4, PIN_VIB = 5, PIN_LOAD = 6, PIN_LINE_B = 7;
const int PIN_SDA = 1, PIN_SCL = 2, PIN_RED = 42, PIN_AMBER = 41, PIN_GREEN = 40, PIN_BUZZER = 38;

// ---------- network: a public test broker, so no personal data is ever sent ----------
const char* BROKER = "broker.emqx.io";
const char* TOPIC = "motor-health/a7f3c91e5b24/telemetry";   // same topic as dashboard/app.js

// ---------- limits: {warning, fault}. Demo values, not certified industrial limits ----------
const float VIB_LIMIT[2] = {0.35, 0.70};    // g RMS
const float TEMP_LIMIT[2] = {60, 80};       // °C
const float CUR_LIMIT[2] = {2.1, 2.6};      // A
const float RPM_LIMIT[2] = {1230, 1150};    // rpm, lower is worse
const unsigned long HOLD_MS = 3000;         // a change must last this long, so the status does not flicker

struct Reading { float vib, temp, cur[3], rpm; bool tempOk; };
struct Verdict {
  const char *status, *cause;   // sent to the dashboard
  const char *line1, *line2;    // shown on the small screen
};

const Verdict HEALTHY     = {"ok", "none", "HEALTHY", "Keep it running"};
const Verdict PHASE_FAULT = {"fault", "phase", "FAULT", "Power line is dead"};
const Verdict VIB_FAULT   = {"fault", "vibration", "FAULT", "Shaking badly"};
const Verdict TEMP_FAULT  = {"fault", "temperature", "FAULT", "Overheating"};
const Verdict LOAD_FAULT  = {"fault", "load", "FAULT", "Overloaded"};
const Verdict NO_SENSOR   = {"sensor", "sensor", "SENSOR?", "Check temp. cable"};
const Verdict VIB_WARN    = {"warn", "vibration", "WARNING", "Shaking too much"};
const Verdict TEMP_WARN   = {"warn", "temperature", "WARNING", "Running hot"};
const Verdict LOAD_WARN   = {"warn", "load", "WARNING", "Working too hard"};

OneWire oneWire(PIN_TEMP);
DallasTemperature thermometer(&oneWire);
U8G2_SSD1306_128X64_NONAME_F_HW_I2C screen(U8G2_R0, U8X8_PIN_NONE);

QueueHandle_t outbox;                // holds only the newest message
volatile bool online = false;
char boardId[5];                     // random, so two people running the simulation do not get mixed up
const Verdict* current = &HEALTHY;   // the status being shown
const Verdict* candidate = &HEALTHY; // the status waiting for its 3 seconds
unsigned long candidateSince = 0;
Reading now;

// ---------- sensors ----------

float knob(int pin) { return analogRead(pin) / 4095.0f; }
float noise(float size) { return size * (random(-1000, 1001) / 1000.0f); }

// The knob sets how strong the fault is. We build 0.5 s of vibration from it
// (shaft rotation + bearing tone + noise) and measure it the way real firmware would: RMS.
float vibrationRms(float level, float rpm, bool lineCut) {
  const int N = 250;
  const float dt = 0.002, PI_F = 3.14159265f;
  const float shaftHz = rpm / 60, bearingHz = 3.05 * shaftHz;   // outer-race tone of a 6202 bearing
  float shaft = 0.14 + (lineCut ? 0.30 : 0), bearing = 1.5 * level;
  float sum = 0, sumSq = 0;
  for (int i = 0; i < N; i++) {
    float t = i * dt;
    float a = shaft * sinf(2 * PI_F * shaftHz * t) + bearing * sinf(2 * PI_F * bearingHz * t) + noise(0.08);
    sum += a;
    sumSq += a * a;
  }
  float mean = sum / N;
  return sqrtf(sumSq / N - mean * mean);
}

// DS18B20 needs 750 ms to measure, so ask now and collect the answer later instead of waiting.
void updateTemperature() {
  static unsigned long asked = 0;
  static bool waiting = false;
  if (waiting && millis() - asked >= 800) {
    float t = thermometer.getTempCByIndex(0);
    now.tempOk = t > -55 && t <= 125;      // the library answers -127 when the sensor is missing
    now.temp = t;
    waiting = false;
  }
  if (!waiting) {
    thermometer.begin();                   // looks for the sensor again, so it can be plugged back in
    thermometer.setWaitForConversion(false);
    thermometer.requestTemperatures();
    asked = millis();
    waiting = true;
  }
}

void readMotor() {
  bool lineCut = digitalRead(PIN_LINE_B) == LOW;
  float load = 2 * knob(PIN_LOAD);                  // 0 to 200 % of rated load

  // Speed range from the published test motor: 1428 rpm with no load, 1260 rpm at full load.
  now.rpm = 1428 - 168 * load;
  float amps = 1.2 + 0.8 * load;
  if (lineCut) {                                    // two lines carry the work of three
    amps *= 1.73;
    now.rpm *= 1366.0 / 1428.0;
  }
  for (int i = 0; i < 3; i++) now.cur[i] = amps * (1 + noise(0.01));
  if (lineCut) now.cur[1] = 0;
  now.vib = vibrationRms(knob(PIN_VIB), now.rpm, lineCut);
  updateTemperature();
}

// ---------- decision: the most urgent problem wins ----------

const Verdict* judge(const Reading& r) {
  float amps = max(r.cur[0], max(r.cur[1], r.cur[2]));
  if (r.cur[1] < 0.05) return &PHASE_FAULT;
  if (r.vib >= VIB_LIMIT[1]) return &VIB_FAULT;
  if (r.tempOk && r.temp >= TEMP_LIMIT[1]) return &TEMP_FAULT;
  if (amps >= CUR_LIMIT[1] || r.rpm <= RPM_LIMIT[1]) return &LOAD_FAULT;
  if (!r.tempOk) return &NO_SENSOR;
  if (r.vib >= VIB_LIMIT[0]) return &VIB_WARN;
  if (r.temp >= TEMP_LIMIT[0]) return &TEMP_WARN;
  if (amps >= CUR_LIMIT[0] || r.rpm <= RPM_LIMIT[0]) return &LOAD_WARN;
  return &HEALTHY;
}

void decide() {
  const Verdict* seen = judge(now);
  if (seen != candidate) {
    candidate = seen;
    candidateSince = millis();
  }
  if (candidate != current && millis() - candidateSince >= HOLD_MS) current = candidate;
}

// ---------- outputs ----------

void showStatus() {
  char level = current->status[0];                  // o(k), w(arn), f(ault), s(ensor)
  digitalWrite(PIN_GREEN, level == 'o');
  digitalWrite(PIN_AMBER, level == 'w' || level == 's');
  digitalWrite(PIN_RED, level == 'f');

  static unsigned long lastBeep = 0;
  if (level == 'f' && millis() - lastBeep > 1500) {
    tone(PIN_BUZZER, 1800, 200);
    lastBeep = millis();
  }

  static unsigned long lastDraw = 0;
  if (millis() - lastDraw < 500) return;
  lastDraw = millis();
  screen.clearBuffer();
  screen.setFont(u8g2_font_helvB18_tr);
  screen.drawStr(0, 22, current->line1);
  screen.setFont(u8g2_font_helvR10_tr);
  screen.drawStr(0, 42, current->line2);
  char line3[24];
  snprintf(line3, sizeof line3, "Board %s %s", boardId, online ? "online" : "offline");
  screen.drawStr(0, 62, line3);
  screen.sendBuffer();
}

void queueMessage() {
  char temp[12] = "null";
  if (now.tempOk) snprintf(temp, sizeof temp, "%.1f", now.temp);
  static unsigned long seq = 0;
  static char msg[400];
  snprintf(msg, sizeof msg,
    "{\"v\":1,\"id\":\"%s\",\"seq\":%lu,\"status\":\"%s\",\"cause\":\"%s\",\"vib\":%.3f,\"temp\":%s,"
    "\"cur\":[%.2f,%.2f,%.2f],\"rpm\":%.0f,\"lim\":{\"vib\":[%.2f,%.2f],\"temp\":[%.0f,%.0f],\"cur\":[%.1f,%.1f],\"rpm\":[%.0f,%.0f]}}",
    boardId, seq++, current->status, current->cause, now.vib, temp, now.cur[0], now.cur[1], now.cur[2], now.rpm,
    VIB_LIMIT[0], VIB_LIMIT[1], TEMP_LIMIT[0], TEMP_LIMIT[1], CUR_LIMIT[0], CUR_LIMIT[1], RPM_LIMIT[0], RPM_LIMIT[1]);
  xQueueOverwrite(outbox, msg);
  Serial.println(msg);
}

// ---------- network, on its own core ----------

void networkTask(void*) {
  static WiFiClient tcp;
  static PubSubClient mqtt(tcp);
  static char msg[400];
  mqtt.setServer(BROKER, 1883);
  mqtt.setBufferSize(512);                          // the default of 256 bytes is too small for our message
  WiFi.mode(WIFI_STA);
  WiFi.begin("Wokwi-GUEST", "", 6);
  for (;;) {
    if (WiFi.status() == WL_CONNECTED && !mqtt.connected()) {
      String id = "mhm-" + String(esp_random(), HEX);
      if (!mqtt.connect(id.c_str())) vTaskDelay(pdMS_TO_TICKS(3000));
    }
    online = mqtt.connected();
    mqtt.loop();
    if (xQueueReceive(outbox, msg, pdMS_TO_TICKS(100)) && online) mqtt.publish(TOPIC, msg);
  }
}

// ---------- main ----------

void setup() {
  Serial.begin(115200);
  snprintf(boardId, sizeof boardId, "%04X", (unsigned)(esp_random() & 0xFFFF));
  pinMode(PIN_LINE_B, INPUT_PULLUP);
  for (int pin : {PIN_RED, PIN_AMBER, PIN_GREEN, PIN_BUZZER}) pinMode(pin, OUTPUT);
  Wire.begin(PIN_SDA, PIN_SCL);
  screen.begin();
  thermometer.begin();
  thermometer.requestTemperatures();                // one full measurement, so the first reading is real
  now.temp = thermometer.getTempCByIndex(0);
  now.tempOk = now.temp > -55 && now.temp <= 125;
  outbox = xQueueCreate(1, 400);
  xTaskCreatePinnedToCore(networkTask, "network", 8192, nullptr, 1, nullptr, 0);
}

void loop() {
  static unsigned long lastSend = 0;
  readMotor();
  decide();
  showStatus();
  if (millis() - lastSend >= 1000) {
    lastSend = millis();
    queueMessage();
  }
  delay(100);
}
