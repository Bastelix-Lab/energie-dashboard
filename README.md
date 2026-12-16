# Energy Dashboard: solar, battery and consumption in one page

I have a solar system with battery storage. The Victron app shows me data, but
I wanted all energy flows on one page, in the browser, on any device, together
with the grid meter and a rough number for what the battery saves me per day.
The Victron VRM cloud and the Home Assistant energy dashboard did not bring all
my data sources together, so I built my own.

It is a small Node.js server. It reads Victron Venus OS and a Shelly Pro 3EM
over MQTT, stores one record per day in MongoDB and pushes live values to the
browser over a WebSocket.

Project page: https://bastelix-lab.com/en/project/energie-dashboard
Write-up: https://bastelix-lab.com/en/blog/energie-dashboard-solar-batterie

![Energy flow overview](docs/dashboard-1.jpg)
![Daily balance and grid consumption](docs/dashboard-2.jpg)

## What it shows

- Live power for solar, battery, house and grid, plus a simple flow diagram
- Both batteries with voltage, current and power, SOC from Venus OS
- Each solar charger with PV voltage, state and daily yield
- Shelly Pro 3EM: power, voltage and current per phase, total and kWh per day
- Daily balance: solar yield, consumption, grid import, surplus, battery
  charged and discharged, money saved and self-sufficiency in percent
- History chart for up to 365 days and a CSV export of all days

## What's in here

| File | What it is |
|------|-----------|
| `server.js` | MQTT clients, energy integration, MongoDB, REST API and WebSocket |
| `public/index.html` | The whole frontend in one file (Chart.js for the history) |
| `.env.example` | All addresses and credentials, copy to `.env` |
| `energie-dashboard.service` | systemd unit as an example |
| `CHANGELOG.md` | Changes since v1.1.0 (German) |

## My setup

The code is written for exactly this system. Other setups need changes in
`server.js`, see "Limits".

- Victron inverter/charger on VE.Bus and a GX device running Venus OS
- 3 Victron solar chargers, 2480 Wp in total (8x 100 W, 2x 400 W, 2x 440 W)
- 2 LiFePO4 batteries, 8s, 280 Ah each with a JK-BMS, 14.3 kWh in total
- Shelly Pro 3EM as three-phase meter
- An MQTT broker the Shelly publishes to
- A small home server (a NUC in my case) with Node.js and MongoDB

## Wiring

There is nothing to solder. The dashboard only listens on the network:

```
Venus OS (MQTT on the GX device) ---+
                                    +--> server.js --> MongoDB (daily values)
Shelly Pro 3EM --> MQTT broker -----+        |
                                             +--> browser (HTTP + WebSocket, port 3006)
```

The Shelly Pro 3EM sits in the distribution board. That part is mains wiring
and has to be done by a qualified electrician.

## Setup

1. Venus OS: enable MQTT on LAN in the settings of the GX device. Note the VRM
   portal ID from the VRM online portal menu.
2. Shelly Pro 3EM: enable MQTT, point it to your broker and set the topic
   prefix to `shellypro3em`. The server reads `shellypro3em/events/rpc`
   (`NotifyStatus` with `em:0`) and `shellypro3em/online`.
3. Install Node.js (20.6 or newer for `--env-file`) and MongoDB. Without a
   reachable MongoDB the server exits at startup.
4. Clone the repo and run `npm install`.
5. `cp .env.example .env` and fill in your values:
   - `VENUS_MQTT_URL` and `VENUS_PORTAL_ID` for the GX device
   - `SHELLY_MQTT_URL`, `SHELLY_MQTT_USER`, `SHELLY_MQTT_PASS` for the broker
     of the Shelly
   - `MONGO_URL`, `MONGO_DB`, `PORT` if the defaults do not fit
   - `BMS_WEB_URL` only if you run a separate BMS dashboard, the "BMS
     Dashboard" and "Details" buttons link there
6. Start with `node --env-file=.env server.js` and open `http://<server>:3006`.
7. Optional: adjust user and paths in `energie-dashboard.service`, copy it to
   `/etc/systemd/system/` and enable it. The unit loads `.env` through
   `EnvironmentFile`.

The `.env` file is in `.gitignore`. Keep it out of the repo.

## Limits

- The Venus OS device instances are fixed in `server.js`: solar chargers 288,
  290 and 291, VE.Bus 290. Names, panel sizes, battery capacity (2x 280 Ah at
  25.6 V) and the electricity price (0.357 EUR/kWh) are constants there too.
- Only L1 of the Victron system is read. The three phases come from the Shelly.
- "Saved" is battery discharge in kWh times the electricity price. It is an
  estimate, not a bill.
- "Surplus" is solar power that neither the house nor the battery took. There
  is no feed-in metering.
- The day changes at midnight UTC, not local time.
- The keepalive to Venus OS is sent once on connect.
- No login. Run it in your own network only, do not expose the port to the
  internet.
- The page loads Chart.js and the Inter font from public CDNs, so the browser
  needs internet access.
- The interface is in German. There are no tests.

## Safety

This is read-only monitoring, it switches nothing. The hardware around it is
not harmless: the Shelly Pro 3EM is installed on mains voltage in the
distribution board, and a 14.3 kWh LiFePO4 bank can deliver very high currents
on a short circuit. Mains work belongs to an electrician, batteries need proper
fuses and a BMS. Do not use the dashboard as a safety device.

## License

Private, non-commercial use is allowed (PolyForm Noncommercial 1.0.0, see
LICENSE.md). Commercial use only by arrangement. No warranty, rebuild at your
own risk.

Required Notice: Copyright (c) 2026 Mike Sobczinski (https://bastelix-lab.com)

There are no finished devices or kits. Custom adaptations via Fiverr:
https://www.fiverr.com/bastelixiot

Contact: info@bastelix-lab.com
