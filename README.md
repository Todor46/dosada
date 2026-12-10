# DOSADA: Boka Bay Traffic Disruptor

A dumb three.js game. You jet-surf through Boka Kotorska with a short-range bazooka and blow up the boat traffic. When you set an AIS key, the boats are the **real vessels in the bay right now**.

## Run

```bash
npm install
npm start            # → http://localhost:5173
npm test             # weather, sun and terrain unit tests (node --test)
```

On the first start, the server downloads the real Boka coastline from OpenStreetMap (Overpass API) and caches it in `cache/coastline.json`.

## Terrain

The hills are the real ones: Lovćen, Orjen, Vrmac and the walls above Kotor and Risan stand where they are. The heights come from the Copernicus DEM GLO-90 (3 arc-second, about 90 m), cropped to the bay plus the drawn margin (lat 42.30–42.60, lon 18.40–18.88) and baked into `data/boka-dem.bin` (about 410 KB, in the repo, so there is nothing to download). The server reads it at start-up for rocket hits on the hills and serves the same bytes to the browser at `/api/terrain`, so both see the same ground. If the file is missing, both fall back to invented noise hills.

The coastline still comes from OpenStreetMap. The land rises from the waterline to the DEM height over the first 75 m, so the two coastlines don't leave steps or holes at the shore. The DEM has no depths: the sea floor is still invented.

To re-bake, download the tile (about 3 MB, no account needed) from
`https://copernicus-dem-90m.s3.amazonaws.com/Copernicus_DSM_COG_30_N42_00_E018_00_DEM/Copernicus_DSM_COG_30_N42_00_E018_00_DEM.tif`
and run:

```bash
node tools/bake-terrain.js path/to/Copernicus_DSM_COG_30_N42_00_E018_00_DEM.tif
```

It prints the size, the height range and a few spot heights.

Terrain credit, as Copernicus requires it: produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved. The on-screen credit line carries a short form.

## Live boats

Real vessels come from **Open Waters AIS** (https://openwaters.io/ais/), an open AIS network that merges volunteer receivers with AISHub, aisstream.io and government feeds. It needs no key or sign-up. Every 15 s the server asks it for the ships in the Boka box, then sends them to the game over `/ais`. Between updates, each vessel keeps moving on its last reported speed and course.

- Real vessels have **green "LIVE AIS"** labels and score **×2**. If you sink one, it's gone from your bay for 2.5 min, then it comes back as "rebuilt".
- Open Waters returns ships heard in the last 30 min, plus moored ones up to 7 days. Coverage of Boka depends on whether a receiver can hear the bay: in December 2026 nothing had been heard inside Boka since 24 October, while Bar, just to the south, was live. Simulated boats (yellow labels) fill in when real traffic is thin. When a real Kamenari ferry shows up, the simulated ferries are removed.
- Open Waters asks clients to name themselves: set `OPENWATERS_CONTACT` in `.env` to a URL or email and it goes into the User-Agent. `OPENWATERS_API_KEY` (a free personal token) is optional.
- Other sources, picked with `AIS_PROVIDER` in `.env` (see `.env.example`): `aistrail` (no key, but it only covers Nordic waters, so nothing in the Adriatic), `aisstream` (needs `AISSTREAM_API_KEY`; the service shuts down on 31 Dec 2026) or `none`.
- The data is not for navigation, and the on-screen credit line names the sources Open Waters reports.

## Live weather

The bay has the real weather, more or less as it is right now: rain moving across the water, cloud, wind, fog, and lightning in a storm. Every player sees the same rain, clouds and strikes at the same moment. The top-right pill says what it's like where you are (e.g. "Light rain · SE 9 kt") and where the data comes from (LIVE, MODEL, or a preset name). The minimap shows the rain radar.

The server polls three free sources, none needs a key:

- **Radar**, every 5 min: the EUMETNET OPERA European radar composite (1 km, CC BY 4.0). The files appear about 15–20 min after their time stamp, so the rain on screen is that far behind. The server compares two composites to see which way the rain moves, and the game keeps moving it forward from there.
- **Model**, every 15 min: Open-Meteo with the ItaliaMeteo-ARPAE ICON-2I model (2 km, CC BY 4.0) at 25 points over the bay: cloud layers, wind, gusts, rain, lightning potential. Open-Meteo's free tier is for non-commercial use only. If the radar is down, the rain comes from the model instead (MODEL in the pill).
- **METAR**, every 10 min: Tivat airport (LYTV) from aviationweather.gov. The observed wind, gusts and visibility correct the model.

Each source fails on its own and retries with backoff. The last frame is cached in `cache/weather.json` and reused after a restart if it's under an hour old.

What it does in the game:

- **Wind** pushes surfers sideways (15% of the wind, at most 3 m/s), and makes rockets and nets drift in flight. On a calm day there is no drift.
- **Fog and rain** shorten how far you can see. Heavy rain cuts the view even when the air is otherwise clear.
- Storms darken the sky, roughen the sea, and bring lightning with thunder that arrives late from far strikes.

Settings in `.env` (see `.env.example`):

- `WEATHER_PROVIDER`: `live` (default) or `none` (calm and clear, no network).
- `WEATHER_PRESET`: `clear`, `rain`, `storm`, `fog` or `bura`. A fixed synthetic weather with no network, shared by all players and used for wind physics too. It overrides `WEATHER_PROVIDER`.
- `WEATHER_CONTACT`: a URL or email for the User-Agent sent to the weather services.
- `WEATHER_POLL_MS`: radar poll interval (default 300000). METAR scales with it; the model is never polled faster than every 15 min.

Add `?weather=storm` (or `clear`, `rain`, `fog`, `bura`) to the game URL to preview a preset in your own browser only. It changes the look, not the wind physics, which stay on the server's weather.

The weather is for fun: it is not for navigation and it is not a forecast.

## Day and night

The sun and the moon are where they really are over Boka right now, so the bay has real sunrises and sunsets, blue hours, stars and the moon in its actual phase. Every player sees the same sky: it comes from the server's clock, with no extra messages. The weather pill shows the time in Boka (e.g. "16:42 · Partly cloudy · calm"), and the start screen names the next sunrise or sunset.

Nights are moonlit and kept readable on purpose: boats, the shoreline, the hills and other surfers stay visible at midnight, even at new moon under a full overcast. Village windows light up, boats carry red, green and white navigation lights, and the Kotor beacon burns brighter.

- `TIME_OF_DAY` in `.env`: `real` (default), a fixed `HH:MM` in Boka time (today, frozen there, e.g. `22:00` for a night game), or an offset in hours like `+6` or `-3.5`. It applies to all players.
- `?time=22:00` on the game URL previews a Boka time (today) in your own browser only, like `?weather=`. Both can be combined: `?time=02:00&weather=storm`.

How the light is put together is in `docs/daynight.md`.

## Controls

| Key | Action |
|---|---|
| W / S | throttle / brake |
| A / D | carve |
| Shift | BOOST, up to ~400 km/h (sonic boom included) |
| Mouse | look around and aim (click to capture, Esc to release, or right-drag) · C recenters |
| Space / click | bazooka, fires where you look (~150 m range, light homing) |
| E | Smuggler Run: steal the boat you're alongside, or bail out of it |
| F | fishing net at another surfer (~100 m, light homing). Slows them for 4 s, no boost. 30 s cooldown |
| Enter | chat |
| Esc | menu: stop the game and go back to the lobby (press twice while the mouse is captured) |
| M | mute |
| R | restart after you wash up |

## Modes

The server opens in a **lobby**. Type your name to join it; anyone in the lobby can pick the mode and start the game. If a game is already running, typing your name puts you straight into it. **Esc** opens the menu, where anyone can stop the game and send everyone back to the lobby. The bay also goes back to the lobby when the last player leaves. **Enter** opens the chat, which works in the lobby and in the game. `GAME_MODE` in `.env` only sets which mode the lobby has picked first.

- **Bounty** (default): everyone is shown the same target boat and where it is, e.g. "M/Y Bez Brige (Yacht) in Igalo". The first surfer to sink it gets a goal point, then a new target is named. If the target leaves AIS coverage, a new one is picked with no point given. Goal points are kept when you wash up and respawn.
- **Smuggler Run**: one player is the smuggler, everyone else is police. Needs 2+ players; the smuggler role rotates each round.
  - The smuggler starts at sea outside the bay and wins by reaching Kotor port (the gold beacon). He is faster than the police on the jet surf but burns fuel. **E** next to a civilian boat steals it: he drives it (slowly), the police see it as ordinary traffic, and the tank is refilled. **E** again bails out onto the surf. Firing, getting netted or getting rammed blows his cover for 10 s. His bazooka only hurts police, one shot every 6 s. He doesn't heal.
  - Police have nets (**F**) and no bazooka. Ramming the smuggler hurts him, three times as much while he's netted. Police rams hurt civilian boats too: sink one and the police lose the round. Dead police are back on patrol after 3 s. Police win if the smuggler is sunk or after 12 minutes.
  - Each round won is a point on the scoreboard. Tuning numbers are in `SMUGGLER` in `src/sim/step.js` and at the top of `src/sim/smuggler.js`.
- **Free roam**: no shared target, just disrupt traffic.

Modes live in `src/sim/modes.js`; a new mode is one more entry there.

Every sinking raises your heat (★). At 2★ the harbour police come after you and ram you. Stay out of trouble for a while and the heat drops.

## Files

- `server.js`: Vite dev server + coastline cache + terrain heights + live AIS relay (`openwaters.js`, `aistrail.js`, or aisstream.io) + weather relay
- `src/world.js`: coastline → water mask (flood fill) → terrain, villages, minimap
- `src/sim/watermask.js`: the water mask and the terrain heights (real DEM or noise), used by server and browser
- `src/sim/dem.js`: reads `data/boka-dem.bin` and samples heights by lat/lon; `tools/bake-terrain.js` makes that file from a Copernicus tile
- `src/boats.js`: live and simulated traffic, police AI, sinking
- `weather.js`: weather poller on the server (OPERA radar, Open-Meteo, METAR) that builds the frames
- `src/sim/weather.js`: frame format and the shared weather maths (rain, wind, lightning, presets), used by server and browser
- `src/weatherfx.js`: sky, light, fog, sea, lightning and minimap radar from the frames, on top of the day/night baseline
- `src/sim/sun.js`: sun and moon positions, moon phase, sunrise/sunset, Boka local time and `TIME_OF_DAY` parsing, used by server and browser
- `src/daynight.js`: the clear-weather light, sky and sea for the sun and moon at sky time
- `src/rain.js`: the falling rain around the camera
- `src/player.js`, `src/models.js`, `src/fx.js`, `src/audio.js`, `src/main.js`

Delete `cache/coastline.json` to re-download the coastline. If the server can't reach OpenStreetMap, the browser downloads the coastline itself and sends it to the server to cache. The reason the server failed is in the terminal log.
