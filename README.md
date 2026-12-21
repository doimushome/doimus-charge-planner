# doimus-charge-planner

A local Doimus EV charging planner. It watches the hub's solar forecast, the
EV Charging state of charge and your car charger, and switches charging on
while forecast solar surplus covers the charge and off when surplus drops or
the target is reached.

It adds no hardware, account or cloud.

## What it does

- Reads `weather-core-solar` (`solar_hourly`, with `wh_per_kwp`, `epoch`),
  scales the current hour by your installed **Solar array size (kWp)** and
  subtracts **Household load (W)** to estimate surplus.
- Reads the EV state of charge from **EV Charging** (`doimus-ev-car`) and the
  plugged/charging state from Daze or OCPP car chargers.
- Starts charging when expected surplus is at or above **Start charging at
  surplus (W)**, keeps an active session above **Stop charging below surplus
  (W)** (hysteresis), and stops when **Target state of charge (%)** is reached.
- Respects hand changes: a charger switched manually is left alone for the
  override period.
- Publishes a **Charge Planner** intelligence card with a plain-language
  status, current plan, surplus/expected solar, EV target and an hourly plan.
- State keys for automations: `on`, `status_text`, `plan`, `surplus_w`,
  `expected_solar_w`, `target_soc`, `soc_pct`, `charger`, `connected`,
  `charging`, `next_window`, `details`.
- The master switch state is stored in `$DOIMUS_DATA/doimus-charge-planner.json`.

## Setup

1. Install the plugin. It needs no credentials.
2. Make sure the hub location is set (for the solar forecast), a Daze or OCPP
   charger is installed, and EV Charging has a known state of charge.
3. Set **Solar array size** and, if needed, **Target state of charge**.
4. Open **Intelligence → Charge Planner** and switch it on.

## Configuration

| Setting | Default | Meaning |
|---|---|---|
| Solar array size (kWp) | 3 | Installed solar capacity used to scale the forecast. |
| Household load (W) | 300 | Normal consumption subtracted from solar production. |
| Start charging at surplus (W) | 1400 | Minimum expected surplus to start charging. |
| Stop charging below surplus (W) | 900 | Lower hysteresis threshold that stops an active session. |
| Target state of charge (%) | 80 | Stop charging when EV Charging reports this level. |
| Check interval (s) | 120 | How often the plan is evaluated. |
| Respect hand changes (min) | 30 | Pause planning after a manual charger switch. |

## Limits

- The plan uses the **forecast** solar production, not live inverter
  production (until a solar production plugin feeds the hub); changing cloud
  cover is followed at the hourly forecast granularity.
- One charger is planned at a time (the plugged charger if present, otherwise
  the first charger found). It switches the charger's `on` key; current
  limiting is left to the charger plugin.
- Charging only starts while a known state of charge is available; set the
  starting level in EV Charging if it is missing.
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
from the hub forecast, EV SoC target handling, manual-override pause and a
plain-language Intelligence status card. The implementation was written
independently for the Doimus plugin SDK: no upstream source code or assets
were copied. See [NOTICE](NOTICE).

## License

MIT — see [LICENSE.md](LICENSE.md).
