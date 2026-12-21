"use strict";

const { test, describe, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../index.js");

const STATUS_ID = "doimus-charge-planner";
const SOLAR_ID = "weather-core-solar";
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "charge-planner-"));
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
  h.subtitle = () => h.card().metadata.subtitle;
  h.commandsTo = (id) => h.commands.filter((c) => c.id === id);
  return h;
}

function solar(slots) {
  return {
    id: SOLAR_ID,
    name: "Solar Forecast",
    type: "sensor",
    capabilities: ["solar_hourly"],
    metadata: { hidden: true },
    state: {
      solar_hourly: slots.map(([epoch, hour, wh]) => ({
        time: `2026-12-20T${String(hour).padStart(2, "0")}:00`,
        epoch,
        w_m2: wh,
        wh_per_kwp: wh,
      })),
    },
  };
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
  pv_kwp: 2,
  house_load_w: 200,
  min_surplus_w: 1400,
  stop_surplus_w: 900,
  target_soc_percent: 80,
  interval_seconds: 120,
  override_minutes: 30,
};

function boot(config = BASE, devices = []) {
  freshDataDir();
  plugin.__setNow(() => (T0 + 600) * 1000);
  const h = harness(config, devices);
  plugin.start(config, h.api);
  return h;
}

describe("virtual card", () => {
  test("registers one intelligence card with icon and rows", () => {
    const h = boot(BASE, []);
    const card = h.card();
    assert.strictEqual(card.metadata.virtual, true);
    assert.strictEqual(card.metadata.kind, "intelligence");
    assert.strictEqual(card.metadata.icon, "car_charger");
    assert.deepStrictEqual(card.capabilities, ["on"]);
    assert.deepStrictEqual(
      card.metadata.ui.sections[0].rows.map((r) => [r.type, r.key]),
      [
        ["value", "status_text"],
        ["value", "plan"],
        ["value", "surplus_w"],
        ["value", "expected_solar_w"],
        ["value", "target_soc"],
        ["value", "charger"],
        ["value", "details"],
      ],
    );
    assert.strictEqual(h.subtitle(), "Waiting for the solar forecast (weather service)");
    assert.deepStrictEqual(h.commands, []);
  });
});

describe("planning", () => {
  test("starts charging when solar surplus covers the threshold", () => {
    const h = boot(BASE, [
      solar([[T0, 10, 1000], [T0 + 3600, 11, 100], [T0 + 7200, 12, 900]]),
      evCar(50),
      charger(),
    ]);
    assert.deepStrictEqual(h.commandsTo("charger-1"), [
      { id: "charger-1", key: "on", value: true },
    ]);
    const status = h.status();
    assert.strictEqual(status.plan, "charging");
    assert.strictEqual(status.surplus_w, 1800);
    assert.strictEqual(status.expected_solar_w, 2000);
    assert.strictEqual(status.soc_pct, 50);
    assert.strictEqual(status.target_soc, 80);
    assert.strictEqual(status.charger, "Driveway charger");
    assert.strictEqual(status.connected, true);
    assert.strictEqual(status.charging, true);
    assert.strictEqual(status.next_window, "10:00–11:00");
    assert.strictEqual(h.subtitle(), "Charging on solar surplus — 1800 W expected surplus");
    assert.match(status.details, /10:00: 2000 W solar − 200 W home = 1800 W surplus/);
  });

  test("uses hysteresis: keeps an active charge above stop surplus and stops below it", () => {
    let now = T0 + 600;
    const h = boot({ ...BASE, stop_surplus_w: 500 }, [
      solar([[T0, 10, 500], [T0 + 3600, 11, 100]]),
      evCar(50),
      charger({ on: true }),
    ]);
    plugin.__setNow(() => now * 1000);
    plugin.__tick();
    // 500 W/kWp * 2 kWp - 200 W = 800 W, between stop (500) and start (1400): keep charging.
    assert.deepStrictEqual(h.commandsTo("charger-1"), []);
    assert.strictEqual(h.status().plan, "charging");

    now = T0 + 3600 + 600;
    plugin.__tick();
    // 100 W/kWp * 2 kWp - 200 W = 0 W, below stop: stop charging.
    assert.deepStrictEqual(h.commandsTo("charger-1"), [
      { id: "charger-1", key: "on", value: false },
    ]);
    assert.strictEqual(h.status().plan, "waiting");
  });

  test("stops charging when the target state of charge is reached", () => {
    const h = boot(BASE, [
      solar([[T0, 10, 1000]]),
      evCar(85),
      charger({ on: true }),
    ]);
    assert.deepStrictEqual(h.commandsTo("charger-1"), [
      { id: "charger-1", key: "on", value: false },
    ]);
    assert.strictEqual(h.status().plan, "target");
    assert.strictEqual(h.subtitle(), "Charge target reached — 85% (target 80%)");
  });

  test("waits for surplus and names the next window", () => {
    const h = boot(BASE, [
      solar([[T0, 10, 100], [T0 + 3600, 11, 1000], [T0 + 7200, 12, 1000]]),
      evCar(50),
      charger(),
    ]);
    assert.deepStrictEqual(h.commands, []);
    assert.strictEqual(h.status().plan, "waiting");
    assert.strictEqual(h.status().next_window, "11:00–13:00");
    assert.strictEqual(h.subtitle(), "Waiting for surplus — best window 11:00–13:00");
  });

  test("explains missing forecast, charger, plug or state of charge", () => {
    const noForecast = boot(BASE, [evCar(50), charger()]);
    assert.strictEqual(noForecast.status().plan, "no_forecast");
    assert.deepStrictEqual(noForecast.commands, []);

    const noCharger = boot(BASE, [solar([[T0, 10, 1000]]), evCar(50)]);
    assert.strictEqual(noCharger.status().plan, "no_charger");
    assert.deepStrictEqual(noCharger.commands, []);

    const idle = boot(BASE, [
      solar([[T0, 10, 1000]]),
      evCar(50),
      charger({ outlet_in_use: false, connector_status: "idle" }),
    ]);
    assert.strictEqual(idle.status().plan, "idle");
    assert.strictEqual(idle.subtitle(), "Charger idle — plug in to plan a solar charge");
    assert.deepStrictEqual(idle.commands, []);

    const noSoc = boot(BASE, [
      solar([[T0, 10, 1000]]),
      { ...evCar(50), state: { on: true, soc_pct: "" } },
      charger(),
    ]);
    assert.strictEqual(noSoc.status().plan, "set_soc");
    assert.deepStrictEqual(noSoc.commands, []);
  });
});

describe("manual override and persistence", () => {
  test("a hand switch pauses planning for the override period", () => {
    const h = boot(BASE, [
      solar([[T0, 10, 1000], [T0 + 3600, 11, 1000]]),
      evCar(50),
      charger(),
    ]);
    assert.strictEqual(h.commandsTo("charger-1").length, 1);

    h.emit({ deviceId: "charger-1", state: { on: false } });
    assert.strictEqual(h.status().plan, "override");
    assert.strictEqual(h.status().charger, "Driveway charger (manual)");
    h.commands.length = 0;
    plugin.__tick();
    assert.deepStrictEqual(h.commands, []);

    plugin.__setNow(() => (T0 + 600 + 31 * 60) * 1000);
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("charger-1"), [
      { id: "charger-1", key: "on", value: true },
    ]);
  });

  test("the master switch pauses and survives a restart", () => {
    const h = boot(BASE, [
      solar([[T0, 10, 1000]]),
      evCar(50),
      charger(),
    ]);
    h.command(STATUS_ID, "on", false);
    assert.strictEqual(h.status().on, false);
    assert.strictEqual(h.status().plan, "paused");
    assert.strictEqual(h.subtitle(), "Paused — charge planning is off");
    h.commands.length = 0;
    plugin.__tick();
    assert.deepStrictEqual(h.commands, []);
    plugin.stop();

    const restarted = harness(BASE, [
      solar([[T0, 10, 1000]]),
      evCar(50),
      charger(),
    ]);
    plugin.start(BASE, restarted.api);
    plugin.__setNow(() => (T0 + 600) * 1000);
    assert.strictEqual(restarted.status().on, false);
    assert.strictEqual(restarted.status().plan, "paused");
    assert.deepStrictEqual(restarted.commands, []);
  });
});

describe("testConfig", () => {
  test("reports the current plan inputs", async () => {
    const h = boot(BASE, [
      solar([[T0, 10, 1000]]),
      evCar(50),
      charger(),
    ]);
    const result = await h.action("testConfig");
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /Charge 50% \(target 80%\), surplus 1800 W\./);
  });

  test("explains what is missing", async () => {
    const noForecast = boot(BASE, [evCar(50), charger()]);
    let result = await noForecast.action("testConfig");
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /Waiting for the solar forecast/);

    const idle = boot(BASE, [
      solar([[T0, 10, 1000]]),
      evCar(50),
      charger({ outlet_in_use: false, connector_status: "idle" }),
    ]);
    result = await idle.action("testConfig");
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /Charger idle/);

    const paused = boot(BASE, [solar([[T0, 10, 1000]]), evCar(50), charger()]);
    paused.command(STATUS_ID, "on", false);
    result = await paused.action("testConfig");
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /paused/);
  });
});

test("stop clears the timer, disposes handlers and silences events", () => {
  const h = boot(BASE, [
    solar([[T0, 10, 1000]]),
    evCar(50),
    charger(),
  ]);
  plugin.stop();
  assert.strictEqual(h.disposed, 4);
  const before = h.commands.length;
  h.emit({ deviceId: "charger-1", state: { on: false } });
  plugin.__tick();
  assert.strictEqual(h.commands.length, before);
});
