# doimus-charge-planner

A local Doimus EV charging planner with two modes: **Solar surplus** follows
the hub's solar forecast and your household load; **Charge by departure time**
charges to your target by a set local time, using cheap tariff hours where you
define them. It watches the EV Charging state of charge and your Daze or OCPP
charger; no hardware, account or cloud of its own.

## What it does

**Solar surplus mode** (default)

- Reads `weather-core-solar` (`solar_hourly`, with `wh_per_kwp`, `epoch`),
  scales the current hour by your installed **Solar array size (kWp)** and
  subtracts **Household load (W)** to estimate surplus.
- Starts charging when expected surplus is at or above **Start charging at
  surplus (W)**, keeps an active session above **Stop charging below surplus
  (W)** (hysteresis), and stops when **Target state of charge (%)** is reached.
- Publishes a **Charge Planner** intelligence card with a plain-language
  status, current plan, surplus/expected solar, EV target and hourly plan.

**Departure mode**

- Set **Planning mode → Charge by departure time** and a local
  **Departure time** (default 07:30). The planner works out how long the car
  needs from **Car battery size (kWh)** and **Charger power (kW)**, adds
  **Departure buffer (minutes)**, and computes the **latest start**.
- It charges during **Cheap hours** (default `22:00–06:00`, comma-separated;
  leave empty to charge just in time), or once the latest start is reached.
- If the latest start has already passed it still charges and estimates the
  state of charge at departure, flagging *short of 07:30* when the target can
  no longer be met.
- Stops and reports *Ready for 07:30 — 80%* when the target is already reached.

**Both modes**

- Respect hand changes: a charger switched manually is left alone for the
  override period and its echo of our own command is not mistaken for a change.
- One plain-language card: `on`, `plan`, `status_text`, `target_soc`,
  `soc_pct`, `charger`, `connected`, `charging`, `next_window`, `details`.
- The master switch state is stored in `$DOIMUS_DATA/doimus-charge-planner.json`
  (mode 0600) and survives restarts.

## Setup

1. Install the plugin (`devices:read`, `devices:write`, `devices:virtual` and
   `notifications`). It needs no credentials.
2. Install a Daze or OCPP charger plugin and **EV Charging** (`doimus-ev-car`)
   with a known state of charge.
3. Solar mode: set the hub location (for the solar forecast) and **Solar array
   size**. Departure mode: set **Departure time**, **Car battery size** and
   **Charger power**.
4. Open **Intelligence → Charge Planner** and switch it on.

## Configuration

| Setting | Default | Meaning |
|---|---|---|
| Planning mode | solar | Solar surplus or charge by departure time. |
| Target state of charge (%) | 80 | Stop when EV Charging reports this level. |
| Solar array size (kWp) | 3 | Solar mode scaling. |
| Household load (W) | 300 | Solar mode subtraction. |
| Start / stop at surplus (W) | 1400 / 900 | Solar mode thresholds. |
| Departure time | 07:30 | Departure mode local HH:MM. |
| Car battery size (kWh) | 60 | Departure mode energy sizing. |
| Charger power (kW) | 7.4 | Departure mode time sizing. |
| Cheap hours | 22:00-06:00 | Departure mode cheap window(s). |
| Departure buffer (min) | 10 | Departure mode safety margin. |
| Check interval (s) | 120 | How often the plan is evaluated. |
| Send notifications | on | Push when charging starts and stops. |
| Respect hand changes (min) | 30 | Pause planning after a manual charger switch. |

## Limits

- In departure mode the needed time is an estimate from the configured battery
  size and charger power, not from the car's live charge curve; a charger that
  limits current below the configured power will take longer.
- Departure mode resets for the next departure time after the current one
  passes; there is no per-day schedule (weekday/weekend) yet.
- It controls the charger's `on` key; current limiting, phase switching and
  vehicle preconditioning are left to the charger plugin and the car.
- Solar mode uses the **forecast** solar production, not live inverter
  production; changing cloud cover is followed at the hourly forecast
  granularity.
- One charger is planned at a time (the plugged charger if present, otherwise
  the first charger found). Charging only starts while a known state of charge
  is available; set the starting level in EV Charging if it is missing.
- Pausing the planner leaves the charger as it is; manual overrides are kept
  in memory and reset on restart.

## Development

```bash
npm test
node --check index.js
```

## Credits

Charge Planner referred to [evcc](https://github.com/evcc-io/evcc) (MIT) as a
starting reference and was extended for Doimus with solar-surplus planning
from the hub forecast, a departure-time mode with cheap hours, EV SoC target
handling, manual-override pause and a plain-language Intelligence status card.
The implementation was written independently for the Doimus plugin SDK: no
upstream source code or assets were copied. See [NOTICE](NOTICE).

## License

MIT — see [LICENSE.md](LICENSE.md).
