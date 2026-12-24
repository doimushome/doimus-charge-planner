"use strict";

const { test, describe, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../index.js");

const STATUS_ID = "doimus-charge-planner";
const EV_ID = "doimus-ev-car";
const T0 = Date.UTC(2026, 11, 20, 10, 0, 0) / 1000; // 10:00 UTC

const dirs = [];
const previousDataDir = process.env.DOIMUS_DATA;
after(() => {
  plugin.stop();
  plugin.__setNow(null);
  if (previousDataDir === undefined) delete process.env.DOIMUS_DATA;
  else process.env.DOIMUS_DATA = previousDataDir;
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function freshDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "charge-departure-"));
  dirs.push(dir);
  process.env.DOIMUS_DATA = dir;
  return dir;
}

function harness(config, devices = []) {
  const h = {
    registered: [],
    updates: [],
    commands: [],
    disposed: 0,
    logs: [],
    subscribed: 0,
    handlers: { snapshot: null, event: null, command: null, action: null },
  };
  const slot = (name) => (fn) => {
    h.handlers[name] = fn;
    return () => {
      if (h.handlers[name] === fn) {
        h.handlers[name] = null;
        h.disposed++;
      }
    };
  };
  h.api = {
    registerDevice: (device) => h.registered.push(device),
    updateDeviceState: (id, state) => h.updates.push({ id, state: { ...state } }),
    setDeviceValue: (id, key, value) => h.commands.push({ id, key, value }),
    subscribeDeviceEvents: () => {
      h.subscribed++;
      if (h.handlers.snapshot) h.handlers.snapshot(devices);
    },
    onDeviceSnapshot: slot("snapshot"),
    onDeviceEvent: slot("event"),
    onCommand: slot("command"),
    onAction: slot("action"),
    getConfig: () => config,
    log: (level, message) => h.logs.push({ level, message }),
  };
  h.emit = (ev) => h.handlers.event && h.handlers.event(ev);
  h.command = (...args) => h.handlers.command && h.handlers.command(...args);
  h.action = (...args) => h.handlers.action && h.handlers.action(...args);
  h.status = () => h.updates.filter((u) => u.id === STATUS_ID).pop().state;
  h.card = () => h.registered.filter((d) => d.id === STATUS_ID).pop();
  return h;
}

function evCar(soc) {
  return {
    id: EV_ID,
    name: "EV Charging",
    type: "car_charger",
    capabilities: ["on"],
    metadata: { virtual: true, kind: "intelligence" },
    state: { on: true, soc_pct: soc },
  };
}

function charger(overrides = {}) {
  return {
    id: "charger-1",
    name: "Driveway charger",
    type: "car_charger",
    plugin_id: "daze",
    capabilities: ["on", "online", "outlet_in_use", "connector_status", "power"],
    state: { on: false, online: true, outlet_in_use: true, connector_status: "charging", ...overrides },
  };
}

const BASE = {
  charging_mode: "departure",
  target_soc_percent: 80,
  departure_time: "07:30",
  battery_kwh: 60,
  charger_power_kw: 6,
  cheap_hours: "22:00-06:00",
  buffer_minutes: 10,
  timezone: "UTC",
  interval_seconds: 120,
  override_minutes: 30,
};

function boot(config = BASE, devices = [evCar(50), charger()], at = T0) {
  freshDataDir();
  plugin.__setNow(() => at * 1000);
  const h = harness(config, devices);
  plugin.start(config, h.api);
  return h;
}

describe("departure planning", () => {
  test("waits for cheap hours when the target is reachable", () => {
    const h = boot();
    assert.deepStrictEqual(h.commands, []);
    assert.strictEqual(h.status().plan, "waiting");
    assert.match(h.status().status_text, /Waiting — cheap hours from 22:00 \(latest start 04:20\)/);
    assert.match(h.status().details, /Need 18 kWh \(~190 min at 6 kW \+ 10 min buffer\)/);
    assert.match(h.status().details, /Latest start: 04:20\./);
    assert.match(h.status().details, /On track for 80% by 07:30\./);
    plugin.stop();
  });

  test("charges during cheap hours", () => {
    const at = Date.UTC(2026, 11, 20, 23, 0, 0) / 1000;
    const h = boot(BASE, [evCar(50), charger()], at);
    assert.deepStrictEqual(h.commands, [{ id: "charger-1", key: "on", value: true }]);
    assert.strictEqual(h.status().plan, "cheap");
    assert.match(h.status().status_text, /Charging during cheap hours — 50%/);
    plugin.stop();
  });

  test("charges just in time when cheap hours are empty", () => {
    const config = { ...BASE, cheap_hours: "" };
    const at = Date.UTC(2026, 11, 21, 4, 25, 0) / 1000;
    const h = boot(config, [evCar(50), charger()], at);
    assert.deepStrictEqual(h.commands, [{ id: "charger-1", key: "on", value: true }]);
    assert.match(h.status().status_text, /Charging — 50% \(target 80% by 07:30\)/);
    assert.match(h.status().details, /Latest start: 04:20 — charging now\./);
    plugin.stop();
  });

  test("warns when the deadline can no longer be met", () => {
    const config = { ...BASE, cheap_hours: "22:00-00:00" };
    const at = Date.UTC(2026, 11, 21, 6, 30, 0) / 1000;
    const h = boot(config, [evCar(50), charger()], at);
    assert.deepStrictEqual(h.commands, [{ id: "charger-1", key: "on", value: true }]);
    assert.match(h.status().status_text, /Charging — short of 07:30 \(about 60%\)/);
    assert.match(h.status().details, /At departure: about 60% — below target\./);
    plugin.stop();
  });

  test("stops and reports ready when the target is already reached", () => {
    const h = boot(BASE, [evCar(82), charger({ on: true })]);
    assert.deepStrictEqual(h.commands, [{ id: "charger-1", key: "on", value: false }]);
    assert.strictEqual(h.status().plan, "target");
    assert.match(h.status().status_text, /Ready for 07:30 — 82%/);
    plugin.stop();
  });

  test("requires a plugged charger and known state of charge", () => {
    const idle = boot(BASE, [evCar(50), charger({ outlet_in_use: false, connector_status: "idle" })]);
    assert.strictEqual(idle.status().plan, "idle");
    assert.match(idle.status().status_text, /Charger idle/);
    plugin.stop();
    const noSoc = boot(BASE, [evCar(""), charger()]);
    assert.strictEqual(noSoc.status().plan, "set_soc");
    plugin.stop();
  });

  test("respects a charger switched by hand", () => {
    const h = boot();
    const first = h.commands.length;
    h.emit({ deviceId: "charger-1", state: { on: true } });
    plugin.__tick();
    assert.strictEqual(h.commands.length, first);
    assert.strictEqual(h.status().plan, "override");
    assert.match(h.status().status_text, /changed by hand/);
    plugin.stop();
  });

  test("testConfig explains the departure plan", () => {
    const h = boot();
    const result = h.action("testConfig");
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /Charge 50% → 80% by 07:30: about 18 kWh in 190 min/);
    plugin.stop();
  });
});
