const express = require("express");
const mqtt = require("mqtt");
const { WebSocketServer } = require("ws");
const http = require("http");
const { MongoClient } = require("mongodb");

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const PORT = process.env.PORT || 3006;
const VENUS_MQTT = process.env.VENUS_MQTT_URL || "mqtt://venus.local";
const PORTAL_ID = process.env.VENUS_PORTAL_ID || "CHANGE_ME";
const BMS_WEB_URL = process.env.BMS_WEB_URL || "";
const MONGO_URL = process.env.MONGO_URL || "mongodb://localhost:27017";
const MONGO_DB = process.env.MONGO_DB || "energie";
const ELECTRICITY_COST = 0.357; // EUR/kWh – Grundversorgung 2026

// Shelly Pro 3EM
const SHELLY_MQTT = process.env.SHELLY_MQTT_URL || "mqtt://mqtt.example.lan:1883";
const SHELLY_MQTT_USER = process.env.SHELLY_MQTT_USER || undefined;
const SHELLY_MQTT_PASS = process.env.SHELLY_MQTT_PASS || undefined;

// Solar charger mapping
const SOLAR_CHARGERS = [
  { id: "288", name: "Laube 8×100W", panels: "8× 100W", wpTotal: 800 },
  { id: "290", name: "Laube 2×400W", panels: "2× 400W", wpTotal: 800 },
  { id: "291", name: "Laube 2×440W", panels: "2× 440W", wpTotal: 880 },
];
const TOTAL_WP = SOLAR_CHARGERS.reduce((a, c) => a + c.wpTotal, 0);

// Battery specs
const BATTERY_AH = 280;    // Ah per battery
const BATTERY_COUNT = 2;    // 2x JK-BMS
const BATTERY_NOMINAL_V = 25.6; // 8s LiFePO4
const BATTERY_KWH = (BATTERY_AH * BATTERY_COUNT * BATTERY_NOMINAL_V) / 1000; // 14.3 kWh

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const state = {
  // System totals
  batteryPower: 0,    // W, negative = discharging
  batteryCurrent: 0,
  batteryVoltage: 0,
  batterySOC: 0,
  consumption: 0,     // AC consumption W
  gridPower: 0,       // AC grid in W (positive = importing, negative = exporting)
  gridVoltage: 0,
  gridConnected: false,
  inverterPower: 0,   // AC out W
  inverterDcPower: 0, // DC side W
  solarPowerTotal: 0, // sum of all chargers

  // Per-charger
  chargers: {},

  // Batteries from VenusOS
  batteries: [],

  // Shelly Pro 3EM (3 phases + total)
  shelly: {
    phaseA: { power: 0, voltage: 0, current: 0, pf: 0, aprtPower: 0 },
    phaseB: { power: 0, voltage: 0, current: 0, pf: 0, aprtPower: 0 },
    phaseC: { power: 0, voltage: 0, current: 0, pf: 0, aprtPower: 0 },
    totalPower: 0,
    totalCurrent: 0,
    freq: 0,
    online: false,
  },

  // Daily energy tracking
  daily: {
    date: "",
    solarWh: 0,
    consumptionWh: 0,
    gridImportWh: 0,
    gridExportWh: 0,
    batteryChargeWh: 0,
    batteryDischargeWh: 0,
    shellyTotalWh: 0,
    shellyPhaseAWh: 0,
    shellyPhaseBWh: 0,
    shellyPhaseCWh: 0,
    lastTs: 0,
  },
};

// Init charger state
for (const sc of SOLAR_CHARGERS) {
  state.chargers[sc.id] = {
    power: 0, pvVoltage: 0, dcVoltage: 0, dcCurrent: 0,
    state: 0, errorCode: 0, productName: "", firmwareVersion: "",
    dailyYield: 0, dailyMaxPower: 0, dailyMaxPvVoltage: 0,
    timeInBulk: 0, timeInAbsorption: 0, timeInFloat: 0,
  };
}

// ---------------------------------------------------------------------------
// MQTT
// ---------------------------------------------------------------------------
const mqttClient = mqtt.connect(VENUS_MQTT, { reconnectPeriod: 5000 });

mqttClient.on("connect", () => {
  console.log("Connected to VenusOS MQTT at", VENUS_MQTT);
  const prefix = `N/${PORTAL_ID}`;
  // System
  mqttClient.subscribe(`${prefix}/system/0/#`);
  // Solar chargers
  for (const sc of SOLAR_CHARGERS) {
    mqttClient.subscribe(`${prefix}/solarcharger/${sc.id}/#`);
  }
  // Inverter/Charger
  mqttClient.subscribe(`${prefix}/vebus/290/#`);
  // Keep-alive to get retained messages
  mqttClient.publish(`R/${PORTAL_ID}/keepalive`, JSON.stringify({ "keepalive-options": ["suppress-republish"] }));
  console.log("Subscribed to VenusOS topics");
});

mqttClient.on("error", (err) => {
  console.error("MQTT error:", err.message);
});

function parseValue(msg) {
  try {
    const obj = JSON.parse(msg.toString());
    return obj.value;
  } catch (_) {
    return null;
  }
}

// Energy integration
function updateDailyEnergy() {
  const today = new Date().toISOString().slice(0, 10);
  const d = state.daily;
  if (d.date !== today) {
    d.date = today;
    d.solarWh = 0;
    d.consumptionWh = 0;
    d.gridImportWh = 0;
    d.surplusWh = 0; // Überschuss der verpufft
    d.batteryChargeWh = 0;
    d.batteryDischargeWh = 0;
    d.shellyTotalWh = 0;
    d.shellyPhaseAWh = 0;
    d.shellyPhaseBWh = 0;
    d.shellyPhaseCWh = 0;
    d.lastTs = 0;
  }
  const now = Date.now();
  if (d.lastTs > 0) {
    const hours = (now - d.lastTs) / 3600000;
    if (hours < 0.05) { // max 3min gap
      if (state.solarPowerTotal > 0) d.solarWh += state.solarPowerTotal * hours;
      if (state.consumption > 0) d.consumptionWh += state.consumption * hours;
      if (state.gridPower > 0) d.gridImportWh += state.gridPower * hours;
      // Überschuss: Solar produziert mehr als Verbrauch + Batterieladen aufnehmen können
      const battChargePower = state.batteryPower > 0 ? state.batteryPower : 0;
      const surplus = state.solarPowerTotal - state.consumption - battChargePower;
      if (surplus > 0.5) d.surplusWh += surplus * hours;
      if (state.batteryPower > 0) d.batteryChargeWh += state.batteryPower * hours;
      if (state.batteryPower < 0) d.batteryDischargeWh += Math.abs(state.batteryPower) * hours;
      // Shelly 3EM
      if (state.shelly.totalPower > 0) d.shellyTotalWh += state.shelly.totalPower * hours;
      if (state.shelly.phaseA.power > 0) d.shellyPhaseAWh += state.shelly.phaseA.power * hours;
      if (state.shelly.phaseB.power > 0) d.shellyPhaseBWh += state.shelly.phaseB.power * hours;
      if (state.shelly.phaseC.power > 0) d.shellyPhaseCWh += state.shelly.phaseC.power * hours;
    }
  }
  d.lastTs = now;
}

mqttClient.on("message", (topic, message) => {
  const val = parseValue(message);
  if (val === null) return;
  const suffix = topic.replace(`N/${PORTAL_ID}/`, "");

  // System values
  if (suffix === "system/0/Dc/Battery/Power") state.batteryPower = val;
  else if (suffix === "system/0/Dc/Battery/Current") state.batteryCurrent = val;
  else if (suffix === "system/0/Dc/Battery/Voltage") state.batteryVoltage = val;
  else if (suffix === "system/0/Ac/Consumption/L1/Power") state.consumption = val;
  else if (suffix === "vebus/290/Ac/Out/L1/P") state.inverterPower = val;
  else if (suffix === "vebus/290/Dc/0/Power") state.inverterDcPower = val;
  else if (suffix === "vebus/290/Ac/ActiveIn/L1/V") { state.gridVoltage = val; state.gridConnected = val > 100; if (!state.gridConnected) state.gridPower = 0; }
  else if (suffix === "vebus/290/Ac/ActiveIn/L1/P") { if (state.gridConnected) state.gridPower = val; }
  else if (suffix === "system/0/Ac/Grid/L1/Power") { if (state.gridConnected) state.gridPower = val; }

  // Batteries array
  else if (suffix === "system/0/Batteries") {
    if (Array.isArray(val)) {
      state.batteries = val;
      const agg = val.find(b => b.id && b.id.includes("aggregator"));
      if (agg && agg.soc !== undefined) state.batterySOC = agg.soc;
    }
  }

  // Solar chargers
  for (const sc of SOLAR_CHARGERS) {
    const p = `solarcharger/${sc.id}/`;
    if (suffix === p + "Yield/Power") state.chargers[sc.id].power = val;
    else if (suffix === p + "Pv/V") state.chargers[sc.id].pvVoltage = val;
    else if (suffix === p + "Dc/0/Voltage") state.chargers[sc.id].dcVoltage = val;
    else if (suffix === p + "Dc/0/Current") state.chargers[sc.id].dcCurrent = val;
    else if (suffix === p + "State") state.chargers[sc.id].state = val;
    else if (suffix === p + "ErrorCode") state.chargers[sc.id].errorCode = val;
    else if (suffix === p + "ProductName") state.chargers[sc.id].productName = val;
    else if (suffix === p + "FirmwareVersion") state.chargers[sc.id].firmwareVersion = val;
    else if (suffix === p + "History/Daily/0/Yield") state.chargers[sc.id].dailyYield = val;
    else if (suffix === p + "History/Daily/0/MaxPower") state.chargers[sc.id].dailyMaxPower = val;
    else if (suffix === p + "History/Daily/0/MaxPvVoltage") state.chargers[sc.id].dailyMaxPvVoltage = val;
    else if (suffix === p + "History/Daily/0/TimeInBulk") state.chargers[sc.id].timeInBulk = val;
    else if (suffix === p + "History/Daily/0/TimeInAbsorption") state.chargers[sc.id].timeInAbsorption = val;
    else if (suffix === p + "History/Daily/0/TimeInFloat") state.chargers[sc.id].timeInFloat = val;
  }

  // Calculate total solar
  state.solarPowerTotal = Object.values(state.chargers).reduce((a, c) => a + (c.power || 0), 0);

  // Broadcast to WebSocket clients (throttled)
  throttledBroadcast();
});

// ---------------------------------------------------------------------------
// Shelly Pro 3EM MQTT
// ---------------------------------------------------------------------------
const shellyClient = mqtt.connect(SHELLY_MQTT, {
  username: SHELLY_MQTT_USER,
  password: SHELLY_MQTT_PASS,
  reconnectPeriod: 5000,
});

shellyClient.on("connect", () => {
  console.log("Connected to Shelly MQTT at", SHELLY_MQTT);
  shellyClient.subscribe("shellypro3em/#");
});

shellyClient.on("error", (err) => {
  console.error("Shelly MQTT error:", err.message);
});

shellyClient.on("message", (topic, message) => {
  if (topic === "shellypro3em/online") {
    state.shelly.online = message.toString() === "true";
    throttledBroadcast();
    return;
  }
  if (topic !== "shellypro3em/events/rpc") return;
  try {
    const msg = JSON.parse(message.toString());
    if (msg.method !== "NotifyStatus" || !msg.params || !msg.params["em:0"]) return;
    const em = msg.params["em:0"];
    state.shelly.phaseA.power = em.a_act_power || 0;
    state.shelly.phaseA.voltage = em.a_voltage || 0;
    state.shelly.phaseA.current = em.a_current || 0;
    state.shelly.phaseA.pf = em.a_pf || 0;
    state.shelly.phaseA.aprtPower = em.a_aprt_power || 0;
    state.shelly.phaseB.power = em.b_act_power || 0;
    state.shelly.phaseB.voltage = em.b_voltage || 0;
    state.shelly.phaseB.current = em.b_current || 0;
    state.shelly.phaseB.pf = em.b_pf || 0;
    state.shelly.phaseB.aprtPower = em.b_aprt_power || 0;
    state.shelly.phaseC.power = em.c_act_power || 0;
    state.shelly.phaseC.voltage = em.c_voltage || 0;
    state.shelly.phaseC.current = em.c_current || 0;
    state.shelly.phaseC.pf = em.c_pf || 0;
    state.shelly.phaseC.aprtPower = em.c_aprt_power || 0;
    state.shelly.totalPower = em.total_act_power || 0;
    state.shelly.totalCurrent = em.total_current || 0;
    state.shelly.freq = em.a_freq || em.b_freq || em.c_freq || 0;
    throttledBroadcast();
  } catch (_) {}
});

// Energy tracking every 30s
setInterval(updateDailyEnergy, 30000);

// ---------------------------------------------------------------------------
// MongoDB – daily history
// ---------------------------------------------------------------------------
let db = null;
let dailyCol = null;

async function initMongo() {
  const client = new MongoClient(MONGO_URL);
  await client.connect();
  db = client.db(MONGO_DB);
  dailyCol = db.collection("daily");
  await dailyCol.createIndex({ date: 1 }, { unique: true });
  const count = await dailyCol.countDocuments();
  console.log(`MongoDB connected. ${count} Tageswerte in DB.`);
}

// Save daily snapshot – called every 5 minutes and at midnight
async function saveDailySnapshot() {
  if (!dailyCol) return;
  const d = state.daily;
  if (!d.date) return;
  try {
    await dailyCol.updateOne(
      { date: d.date },
      { $set: {
        solarWh: d.solarWh,
        consumptionWh: d.consumptionWh,
        gridImportWh: d.gridImportWh,
        surplusWh: d.surplusWh || 0,
        batteryChargeWh: d.batteryChargeWh,
        batteryDischargeWh: d.batteryDischargeWh,
        shellyTotalWh: d.shellyTotalWh || 0,
        shellyPhaseAWh: d.shellyPhaseAWh || 0,
        shellyPhaseBWh: d.shellyPhaseBWh || 0,
        shellyPhaseCWh: d.shellyPhaseCWh || 0,
        savedEur: (d.batteryDischargeWh / 1000) * ELECTRICITY_COST,
        autarky: d.consumptionWh > 0 ? Math.round((1 - d.gridImportWh / d.consumptionWh) * 100) : 0,
        updatedAt: Date.now(),
      }},
      { upsert: true }
    );
  } catch (err) {
    console.error("MongoDB save error:", err.message);
  }
}

// Save every 5 minutes
setInterval(saveDailySnapshot, 5 * 60 * 1000);

// Load today's data on startup (restore after restart)
async function loadTodayFromDB() {
  if (!dailyCol) return;
  const today = new Date().toISOString().slice(0, 10);
  try {
    const doc = await dailyCol.findOne({ date: today });
    if (doc) {
      state.daily.date = today;
      state.daily.solarWh = doc.solarWh || 0;
      state.daily.consumptionWh = doc.consumptionWh || 0;
      state.daily.gridImportWh = doc.gridImportWh || 0;
      state.daily.surplusWh = doc.surplusWh || 0;
      state.daily.batteryChargeWh = doc.batteryChargeWh || 0;
      state.daily.batteryDischargeWh = doc.batteryDischargeWh || 0;
      state.daily.shellyTotalWh = doc.shellyTotalWh || 0;
      state.daily.shellyPhaseAWh = doc.shellyPhaseAWh || 0;
      state.daily.shellyPhaseBWh = doc.shellyPhaseBWh || 0;
      state.daily.shellyPhaseCWh = doc.shellyPhaseCWh || 0;
      console.log(`Tageswerte für ${today} aus DB geladen`);
    }
  } catch (err) {
    console.error("MongoDB load error:", err.message);
  }
}

// ---------------------------------------------------------------------------
// Express + HTTP
// ---------------------------------------------------------------------------
const app = express();
app.use(express.static(require("path").join(__dirname, "public")));
const server = http.createServer(app);

app.get("/api/state", (_req, res) => {
  res.json(buildStatePayload());
});

// History API – daily values
app.get("/api/history", async (req, res) => {
  if (!dailyCol) return res.json([]);
  const days = Math.min(parseInt(req.query.days) || 30, 365);
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - days);
  const cutoffStr = cutoff.toISOString().slice(0, 10);
  try {
    const docs = await dailyCol.find({ date: { $gte: cutoffStr } }).sort({ date: 1 }).toArray();
    res.json(docs.map(d => ({
      date: d.date,
      solarKwh: (d.solarWh || 0) / 1000,
      consumptionKwh: (d.consumptionWh || 0) / 1000,
      gridImportKwh: (d.gridImportWh || 0) / 1000,
      surplusKwh: (d.surplusWh || 0) / 1000,
      batteryChargeKwh: (d.batteryChargeWh || 0) / 1000,
      batteryDischargeKwh: (d.batteryDischargeWh || 0) / 1000,
      savedEur: d.savedEur || 0,
      autarky: d.autarky || 0,
      shellyTotalKwh: (d.shellyTotalWh || 0) / 1000,
      shellyPhaseAKwh: (d.shellyPhaseAWh || 0) / 1000,
      shellyPhaseBKwh: (d.shellyPhaseBWh || 0) / 1000,
      shellyPhaseCKwh: (d.shellyPhaseCWh || 0) / 1000,
    })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Single day data
app.get("/api/history/:date", async (req, res) => {
  if (!dailyCol) return res.json(null);
  try {
    const doc = await dailyCol.findOne({ date: req.params.date });
    if (!doc) return res.json(null);
    res.json({
      date: doc.date,
      solarKwh: (doc.solarWh || 0) / 1000,
      consumptionKwh: (doc.consumptionWh || 0) / 1000,
      gridImportKwh: (doc.gridImportWh || 0) / 1000,
      surplusKwh: (doc.surplusWh || 0) / 1000,
      batteryChargeKwh: (doc.batteryChargeWh || 0) / 1000,
      batteryDischargeKwh: (doc.batteryDischargeWh || 0) / 1000,
      savedEur: doc.savedEur || 0,
      autarky: doc.autarky || 0,
      shellyTotalKwh: (doc.shellyTotalWh || 0) / 1000,
      shellyPhaseAKwh: (doc.shellyPhaseAWh || 0) / 1000,
      shellyPhaseBKwh: (doc.shellyPhaseBWh || 0) / 1000,
      shellyPhaseCKwh: (doc.shellyPhaseCWh || 0) / 1000,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// CSV Export
app.get("/api/export", async (req, res) => {
  if (!dailyCol) return res.status(503).send("DB not ready");
  try {
    const docs = await dailyCol.find({}).sort({ date: 1 }).toArray();
    let csv = "Datum;Solar kWh;Verbrauch kWh;Netzbezug kWh;Ueberschuss kWh;Batt. Laden kWh;Batt. Entladen kWh;Shelly Gesamt kWh;Shelly L1 kWh;Shelly L2 kWh;Shelly L3 kWh;Gespart EUR;Autarkie %\n";
    for (const d of docs) {
      csv += [
        d.date,
        ((d.solarWh || 0) / 1000).toFixed(3),
        ((d.consumptionWh || 0) / 1000).toFixed(3),
        ((d.gridImportWh || 0) / 1000).toFixed(3),
        ((d.surplusWh || 0) / 1000).toFixed(3),
        ((d.batteryChargeWh || 0) / 1000).toFixed(3),
        ((d.batteryDischargeWh || 0) / 1000).toFixed(3),
        ((d.shellyTotalWh || 0) / 1000).toFixed(3),
        ((d.shellyPhaseAWh || 0) / 1000).toFixed(3),
        ((d.shellyPhaseBWh || 0) / 1000).toFixed(3),
        ((d.shellyPhaseCWh || 0) / 1000).toFixed(3),
        (d.savedEur || 0).toFixed(2),
        d.autarky || 0,
      ].join(";") + "\n";
    }
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=energie-historie.csv");
    res.send(csv);
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.get("/api/config", (_req, res) => {
  res.json({
    chargers: SOLAR_CHARGERS,
    totalWp: TOTAL_WP,
    electricityCost: ELECTRICITY_COST,
    bmsWebUrl: BMS_WEB_URL,
    batteryKwh: BATTERY_KWH,
    batteryAh: BATTERY_AH,
    batteryCount: BATTERY_COUNT,
  });
});

function buildStatePayload() {
  return {
    batteryPower: state.batteryPower,
    batteryCurrent: state.batteryCurrent,
    batteryVoltage: state.batteryVoltage,
    batterySOC: state.batterySOC,
    consumption: state.consumption,
    gridPower: state.gridPower,
    gridVoltage: state.gridVoltage,
    gridConnected: state.gridConnected,
    inverterPower: state.inverterPower,
    solarPowerTotal: state.solarPowerTotal,
    chargers: state.chargers,
    batteries: state.batteries,
    shelly: state.shelly,
    daily: state.daily,
    electricityCost: ELECTRICITY_COST,
    totalWp: TOTAL_WP,
  };
}

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------
const wss = new WebSocketServer({ server });

wss.on("connection", (ws) => {
  ws.send(JSON.stringify({
    type: "init",
    config: { chargers: SOLAR_CHARGERS, totalWp: TOTAL_WP, electricityCost: ELECTRICITY_COST, bmsWebUrl: BMS_WEB_URL, batteryKwh: BATTERY_KWH, batteryAh: BATTERY_AH, batteryCount: BATTERY_COUNT },
    state: buildStatePayload(),
  }));
});

let broadcastPending = false;
function throttledBroadcast() {
  if (broadcastPending) return;
  broadcastPending = true;
  setTimeout(() => {
    broadcastPending = false;
    const raw = JSON.stringify({ type: "update", state: buildStatePayload() });
    for (const client of wss.clients) {
      if (client.readyState === 1) client.send(raw);
    }
  }, 1000); // max 1 update/sec
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
async function start() {
  await initMongo();
  await loadTodayFromDB();
  server.listen(PORT, () => {
    console.log(`Energie Dashboard running on http://0.0.0.0:${PORT}`);
    console.log(`VenusOS: ${VENUS_MQTT}, Portal: ${PORTAL_ID}`);
    console.log(`Solar: ${TOTAL_WP}Wp, ${SOLAR_CHARGERS.length} Charger`);
    console.log(`BMS-Web: ${BMS_WEB_URL}`);
  });
}

start().catch((err) => {
  console.error("Failed to start:", err);
  process.exit(1);
});
