"use strict";

const fs = require("node:fs");
const path = require("node:path");

// doimus-charge-planner — local EV charging intelligence. It reads the hub's
// solar forecast, the EV Charging state of charge and the car charger state,
// then switches the charger on while solar surplus covers the charge and off
// when surplus drops or the target is reached.

const STATUS_ID = "doimus-charge-planner";
const SOLAR_ID = "weather-core-solar";
const EV_STATUS_ID = "doimus-ev-car";
const DATA_FILE = "doimus-charge-planner.json";
const PLUGGED_STATUSES = new Set([
  "charging", "paused", "waiting_for_ev", "preparing",
  "suspendedevse", "suspendedev", "finishing", "occupied",
]);

const STATUS_UI = {
  sections: [
    {
      rows: [
        { type: "value", key: "status_text", label: "Status" },
        { type: "value", key: "plan", label: "Plan" },
        { type: "value", key: "surplus_w", label: "Surplus now", unit: "W" },
        { type: "value", key: "expected_solar_w", label: "Expected solar", unit: "W" },
        { type: "value", key: "target_soc", label: "Target", unit: "%" },
        { type: "value", key: "charger", label: "Charger" },
        { type: "value", key: "details", label: "Hourly plan", format: "long_text" },
      ],
    },
  ],
};

let state = null;
let clockOverride = null;

function nowMs() {
  return clockOverride ? clockOverride() : Date.now();
}

function log(level, message) {
  if (state && state.api && typeof state.api.log === "function") {
    state.api.log(level, `[Charge Planner] ${message}`);
  }
}

function dataFile() {
  const dir = process.env.DOIMUS_DATA || path.join(process.env.HOME || ".", ".doimus");
  return path.join(dir, DATA_FILE);
}

function readEnabled() {
  try {
    const saved = JSON.parse(fs.readFileSync(dataFile(), "utf8"));
    return typeof saved.enabled === "boolean" ? saved.enabled : true;
  } catch {
    return true;
  }
}

function writeEnabled(enabled) {
  const file = dataFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ enabled }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    log("warn", `could not persist the master switch: ${error.message}`);
  }
}

function num(value, fallback) {
  if (value === "" || value === null || value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function round(n, places) {
  const factor = 10 ** places;
  return Math.round(n * factor) / factor;
}

function truthyOn(value) {
  return value === true || value === 1 || value === "1" || value === "true";
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const minSurplus = clamp(num(cfg.min_surplus_w, 1400), 0, 20000);
  return {
    pvKwp: clamp(num(cfg.pv_kwp, 3), 0.1, 100),
    houseLoadW: clamp(num(cfg.house_load_w, 300), 0, 10000),
    minSurplusW: minSurplus,
    stopSurplusW: clamp(num(cfg.stop_surplus_w, 900), 0, minSurplus),
    targetSoc: clamp(num(cfg.target_soc_percent, 80), 20, 100),
    intervalMs: clamp(num(cfg.interval_seconds, 120), 30, 3600) * 1000,
    overrideMs: clamp(num(cfg.override_minutes, 30), 0, 480) * 60000,
  };
}

function noteMirror(current, device) {
  const id = device && (device.id || device.deviceId);
  if (!id || id === STATUS_ID) return null;
  let entry = current.mirror.get(id);
  if (!entry) {
    entry = { id, name: "", type: "", capabilities: [], state: {}, virtual: false, kind: "" };
    current.mirror.set(id, entry);
  }
  if (device.name !== undefined) entry.name = String(device.name);
  if (device.type !== undefined) entry.type = String(device.type);
  if (device.metadata && device.metadata.virtual !== undefined) {
    entry.virtual = Boolean(device.metadata.virtual);
  }
  if (device.metadata && device.metadata.kind !== undefined) {
    entry.kind = String(device.metadata.kind);
  }
  if (Array.isArray(device.capabilities)) entry.capabilities = device.capabilities.slice();
  if (device.state && typeof device.state === "object") {
    for (const [key, value] of Object.entries(device.state)) {
      if (value !== null && value !== undefined) entry.state[key] = value;
    }
  }
  return entry;
}

function labelFor(entry) {
  return (entry && (entry.name || entry.id)) || "";
}

function normalizeStatus(value) {
  return String(value || "").trim().toLowerCase();
}

function isCharger(entry) {
  return Boolean(entry) && !entry.virtual && entry.type === "car_charger" &&
    entry.capabilities.includes("on") &&
    (entry.capabilities.includes("connector_status") ||
      entry.capabilities.includes("outlet_in_use") ||
      entry.state.connector_status !== undefined);
}

function isPlugged(entry) {
  if (!entry) return false;
  if (entry.state.outlet_in_use === true) return true;
  return PLUGGED_STATUSES.has(normalizeStatus(entry.state.connector_status));
}

function pickCharger(current) {
  const chargers = [...current.mirror.values()]
    .filter(isCharger)
    .sort((a, b) =>
      Number(isPlugged(b)) - Number(isPlugged(a)) ||
      labelFor(a).localeCompare(labelFor(b)));
  return chargers[0] || null;
}

function findSoc(current) {
  const direct = current.mirror.get(EV_STATUS_ID);
  const candidates = direct ? [direct] : [...current.mirror.values()];
  for (const entry of candidates) {
    if (entry.id !== EV_STATUS_ID && entry.kind !== "intelligence") continue;
    const soc = num(entry.state.soc_pct, null);
    if (soc !== null) return { soc: clamp(soc, 0, 100), entry };
  }
  return null;
}

function solarSlots(current) {
  const solar = current.mirror.get(SOLAR_ID);
  if (!solar || !Array.isArray(solar.state.solar_hourly)) return [];
  return solar.state.solar_hourly
    .filter((slot) => slot && typeof slot.epoch === "number" && Number.isFinite(slot.wh_per_kwp))
    .sort((a, b) => a.epoch - b.epoch);
}

function solarWFor(slot, cfg) {
  if (!slot) return 0;
  return Math.max(0, slot.wh_per_kwp * cfg.pvKwp);
}

function surplusFor(slot, cfg) {
  return solarWFor(slot, cfg) - cfg.houseLoadW;
}

function slotLabel(slot) {
  return typeof slot.time === "string" && slot.time.length >= 16
    ? slot.time.slice(11, 16)
    : "";
}

function slotEndLabel(slot) {
  const label = slotLabel(slot);
  if (!label) return "";
  const [hours, minutes] = label.split(":").map(Number);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return "";
  return `${String((hours + 1) % 24).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

function nextWindow(slots, cfg, nowSec) {
  const hourStart = nowSec - (nowSec % 3600);
  let start = null;
  let last = null;
  for (const slot of slots) {
    if (slot.epoch + 3600 <= hourStart) continue;
    if (surplusFor(slot, cfg) >= cfg.minSurplusW) {
      if (start === null) start = slot;
      last = slot;
    } else if (start !== null) {
      break;
    }
  }
  if (!start) return { text: "", start };
  const from = slotLabel(start);
  const to = slotEndLabel(last || start);
  return { text: from && to ? `${from}–${to}` : "", start };
}

function detailsFor(current, slots, cfg, nowSec) {
  const lines = [];
  const currentSlot = slots.find((slot) => slot.epoch <= nowSec && nowSec < slot.epoch + 3600) ||
    slots.find((slot) => slot.epoch > nowSec);
  if (currentSlot) {
    const solar = solarWFor(currentSlot, cfg);
    lines.push(
      `${slotLabel(currentSlot)}: ${Math.round(solar)} W solar − ${cfg.houseLoadW} W home = ${Math.round(solar - cfg.houseLoadW)} W surplus`,
    );
  }
  for (const slot of slots) {
    if (slot.epoch + 3600 <= nowSec || slot.epoch > nowSec + 24 * 3600) continue;
    const surplus = surplusFor(slot, cfg);
    if (surplus >= cfg.minSurplusW) {
      lines.push(`${slotLabel(slot)}: ${Math.round(solarWFor(slot, cfg))} W solar — charge`);
    }
  }
  if (!lines.length) return "No solar forecast data yet.";
  return lines.slice(0, 12).join("\n");
}

function evaluate(current) {
  if (!current || current.stopped) return;
  const now = Number(current.now());
  const nowSec = Math.floor(now / 1000);
  const cfg = current.cfg;
  const slots = solarSlots(current);
  const charger = pickCharger(current);
  const socInfo = findSoc(current);
  const plugged = isPlugged(charger);
  const slot = slots.find((item) => item.epoch <= nowSec && nowSec < item.epoch + 3600) || null;
  const expectedSolarW = slot ? solarWFor(slot, cfg) : 0;
  const surplusW = slot ? surplusFor(slot, cfg) : 0;
  const window = nextWindow(slots, cfg, nowSec);

  let plan = "waiting";
  let statusText = "Waiting for a solar forecast";
  let subtitle = "Waiting for the solar forecast (weather service)";
  let override = false;

  if (!current.enabled) {
    plan = "paused";
    statusText = "Charge planning paused";
    subtitle = "Paused — charge planning is off";
  } else if (!slots.length) {
    plan = "no_forecast";
    statusText = "Waiting for solar forecast";
    subtitle = "Waiting for the solar forecast (weather service)";
  } else if (!charger) {
    plan = "no_charger";
    statusText = "No charger";
    subtitle = "No car charger found — install Daze or OCPP";
  } else if (!plugged) {
    plan = "idle";
    statusText = "Charger idle";
    subtitle = "Charger idle — plug in to plan a solar charge";
  } else if (!socInfo) {
    plan = "set_soc";
    statusText = "Set the starting charge";
    subtitle = "Set the starting charge in EV Charging to plan charging";
  } else if (current.overrides.get(charger.id) > now) {
    override = true;
    plan = "override";
    statusText = "Paused — charger changed by hand";
    subtitle = `${labelFor(charger)} changed by hand — planning paused`;
  } else if (socInfo.soc >= cfg.targetSoc) {
    plan = "target";
    statusText = "Charge target reached";
    subtitle = `Charge target reached — ${Math.round(socInfo.soc)}% (target ${cfg.targetSoc}%)`;
    if (truthyOn(charger.state.on)) {
      current.api.setDeviceValue(charger.id, "on", false);
      charger.state.on = false;
      current.lastIssued.set(charger.id, { value: false, at: now });
      log("info", `${labelFor(charger)}: stop charging (target ${cfg.targetSoc}% reached)`);
    }
  } else {
    const onNow = truthyOn(charger.state.on);
    const wantOn = onNow ? surplusW >= cfg.stopSurplusW : surplusW >= cfg.minSurplusW;
    if (wantOn !== onNow && !current.stopped) {
      current.api.setDeviceValue(charger.id, "on", wantOn);
      charger.state.on = wantOn;
      current.lastIssued.set(charger.id, { value: wantOn, at: now });
      current.overrides.delete(charger.id);
      log("info", `${labelFor(charger)}: ${wantOn ? "start" : "stop"} charging (surplus ${Math.round(surplusW)} W)`);
    }
    const charging = truthyOn(charger.state.on);
    if (charging) {
      plan = "charging";
      statusText = "Charging on solar surplus";
      subtitle = `Charging on solar surplus — ${Math.round(surplusW)} W expected surplus`;
    } else {
      plan = "waiting";
      statusText = window.text ? "Waiting for solar surplus" : "No surplus forecast today";
      subtitle = window.text
        ? `Waiting for surplus — best window ${window.text}`
        : "Waiting for surplus — no surplus window forecast";
    }
  }

  const patch = {
    on: current.enabled,
    plan,
    status_text: statusText,
    surplus_w: slot ? round(surplusW, 0) : "",
    expected_solar_w: slot ? round(expectedSolarW, 0) : "",
    target_soc: cfg.targetSoc,
    soc_pct: socInfo ? Math.round(socInfo.soc) : "",
    charger: deadlineFreeName(charger, override),
    connected: plugged,
    charging: charger ? truthyOn(charger.state.on) : false,
    next_window: window.text,
    details: detailsFor(current, slots, cfg, nowSec),
  };
  current.api.updateDeviceState(STATUS_ID, patch);
  if (subtitle !== current.subtitle) {
    current.subtitle = subtitle;
    current.api.registerDevice(statusDevice(patch, subtitle));
  }
}

function deadlineFreeName(charger, override) {
  if (!charger) return "";
  return override ? `${labelFor(charger)} (manual)` : labelFor(charger);
}

function statusDevice(statePatch, subtitle) {
  return {
    id: STATUS_ID,
    name: "Charge Planner",
    type: "sensor",
    capabilities: ["on"],
    state: statePatch,
    metadata: {
      virtual: true,
      kind: "intelligence",
      icon: "car_charger",
      subtitle,
      ui: STATUS_UI,
    },
  };
}

function start(config, api) {
  stop();
  const runtime = (typeof api.getConfig === "function" && api.getConfig()) || config;
  const cfg = readConfig(runtime);
  state = {
    api,
    cfg,
    mirror: new Map(),
    overrides: new Map(),
    lastIssued: new Map(),
    enabled: readEnabled(),
    subtitle: null,
    timer: null,
    disposers: [],
    stopped: false,
    now: nowMs,
  };

  const initialPatch = {
    on: state.enabled,
    plan: state.enabled ? "no_forecast" : "paused",
    status_text: state.enabled ? "Waiting for solar forecast" : "Charge planning paused",
    surplus_w: "",
    expected_solar_w: "",
    target_soc: cfg.targetSoc,
    soc_pct: "",
    charger: "",
    connected: false,
    charging: false,
    next_window: "",
    details: "No solar forecast data yet.",
  };
  state.api.registerDevice(statusDevice(
    initialPatch,
    state.enabled ? "Waiting for the solar forecast (weather service)" : "Paused — charge planning is off",
  ));

  state.disposers.push(
    api.onCommand((id, key, value) => {
      const current = state;
      if (!current || current.stopped || id !== STATUS_ID || key !== "on") return;
      current.enabled = Boolean(value);
      writeEnabled(current.enabled);
      evaluate(current);
      log("info", current.enabled ? "Planning enabled from the app" : "Planning paused from the app");
    }),
  );

  state.disposers.push(
    api.onAction((action) => {
      const current = state;
      if (action !== "testConfig") throw new Error(`unknown action: ${action}`);
      if (!current) return { ok: false, message: "Plugin is not running." };
      if (!current.enabled) {
        return { ok: false, message: "Charge Planner is paused — switch it on first." };
      }
      const slots = solarSlots(current);
      if (!slots.length) {
        return { ok: false, message: "Waiting for the solar forecast from the weather service." };
      }
      const charger = pickCharger(current);
      if (!charger) return { ok: false, message: "No car charger found — install Daze or OCPP." };
      if (!isPlugged(charger)) return { ok: false, message: "Charger idle — plug in to plan a solar charge." };
      const socInfo = findSoc(current);
      if (!socInfo) {
        return { ok: false, message: "Set the starting charge in EV Charging first." };
      }
      const nowSec = Math.floor(Number(current.now()) / 1000);
      const slot = slots.find((item) => item.epoch <= nowSec && nowSec < item.epoch + 3600);
      const surplus = slot ? surplusFor(slot, current.cfg) : 0;
      const window = nextWindow(slots, current.cfg, nowSec);
      const suffix = window.text ? ` Best window ${window.text}.` : "";
      return {
        ok: true,
        message: `Charge ${Math.round(socInfo.soc)}% (target ${current.cfg.targetSoc}%), surplus ${Math.round(surplus)} W.${suffix}`,
      };
    }),
  );

  state.disposers.push(
    api.onDeviceSnapshot((devices) => {
      const current = state;
      if (!current || current.stopped) return;
      current.mirror.clear();
      for (const device of Array.isArray(devices) ? devices : []) noteMirror(current, device);
      log("info", `Mirrored ${current.mirror.size} devices from the hub snapshot`);
      evaluate(current);
    }),
  );

  state.disposers.push(
    api.onDeviceEvent((event) => {
      const current = state;
      if (!current || current.stopped || !event || !event.deviceId) return;
      const id = String(event.deviceId);
      const before = current.mirror.get(id);
      const previousOn = before && before.state ? before.state.on : undefined;
      const entry = noteMirror(current, event);
      if (!entry) return;
      if (isCharger(entry) && event.state && "on" in event.state) {
        const incoming = truthyOn(event.state.on);
        const prior = previousOn === undefined ? undefined : truthyOn(previousOn);
        const issued = current.lastIssued.get(id);
        const now = Number(current.now());
        const echo = issued && issued.value === incoming;
        if (prior !== undefined && incoming !== prior && !echo) {
          current.overrides.set(id, now + current.cfg.overrideMs);
          log("info", `${labelFor(entry)}: charger switched by hand — leaving it alone`);
        }
      }
      const relevant = id === SOLAR_ID || id === EV_STATUS_ID || isCharger(entry) ||
        (entry.kind === "intelligence" && entry.state.soc_pct !== undefined);
      if (relevant) evaluate(current);
    }),
  );

  api.subscribeDeviceEvents();
  state.timer = setInterval(() => evaluate(state), cfg.intervalMs);
  state.timer.unref();
}

function setConfig(config) {
  const api = state && state.api;
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (!state) return;
  const current = state;
  current.stopped = true;
  if (current.timer) clearInterval(current.timer);
  current.timer = null;
  while (current.disposers.length) current.disposers.pop()();
  if (state === current) state = null;
}

function __tick() {
  evaluate(state);
}
function __setNow(fn) {
  clockOverride = fn || null;
}
function __status() {
  if (!state) return null;
  return { mirrored: state.mirror.size, enabled: state.enabled };
}

module.exports = { start, setConfig, stop, __tick, __setNow, __status };
