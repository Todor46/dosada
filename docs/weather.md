# Live weather

The server polls the weather, packs it into small frames, and relays them to every player over `/game`. The browser turns a frame into sky, light, fog, sea, rain, lightning and the minimap radar. The gameplay wind comes from the same frame on the server and in the browser.

Files: `weather.js` (server poller), `src/sim/weather.js` (frame format and shared maths, runs in Node and the browser), `src/weatherfx.js` (rendering), `src/rain.js` (falling rain), `test/weather.test.js`. The weather multiplies a day/night baseline: see `docs/daynight.md`.

## Frame

A frame is JSON, about 4 KB. World axes as in `src/geo.js`: x = east, z = south, metres.

```js
{
  seq,          // goes up with every new frame
  t,            // ms epoch the data is valid for (the radar time when there is radar)
  seed,         // uint32, changes per frame; all "random" detail (lightning) derives from it
  radar: { cols: 61, rows: 41, x0: -30000, z0: -20000, cell: 1000, data },
                // data: base64 of Uint8Array(cols*rows), row-major, row 0 = north, col 0 = west.
                // Cell (i, j) is centred on (x0 + i*cell, z0 + j*cell).
                // 0 = dry, 255 = no radar coverage, else dBZ = value - 32
  motion: { u, v },   // m/s the rain field moves (u east, v south)
  drift: { x, z },    // metres of accumulated cloud offset at time t
  grid: { n: 5, x0: -13142, z0: -9949, dx: 6571, dz: 4974.5 },
                // 5x5 points over the game box, point (i, j) = (x0 + i*dx, z0 + j*dz), row-major j then i
  cloud,        // 75 numbers 0..1: low, mid, high per grid point
  wind,         // 50 numbers m/s: u, v per grid point, the direction the air moves TOWARD
  gust,         // m/s
  vis,          // metres of visibility (30000 = clear)
  lightning,    // 0..1 strike likelihood
  source,       // 'live' | 'model' | 'preset:<name>'
  attribution,  // credit line for the HUD
}
```

The radar window (61 × 41 km) is wider than the game box (about 26 × 20 km), so rain moving in from outside is already there. Wind and cloud values are rounded to 0.01.

## `/game` messages

- server → client `{ type: 'weather', frame, now }`: sent right after `welcome`, and to everyone whenever a new frame arrives. `now` is the server's `Date.now()`. `frame` is `null` when weather is off.
- client → server `{ type: 'ping', c }`, server → client `{ type: 'pong', c, t }`: clock sync. The client sends 5 pings on connect, then one every 30 s, and keeps the offset from the ping with the smallest round trip out of the last 10. Until the first pong it uses `now` from the weather message.

`GET /api/status` also returns `weather: { state, msg, error, source, seq, t }`.

## Sync rules

- **The server relays slow data, nothing more.** A new frame comes every few minutes (60 s with a preset). It does not stream rain positions or strikes.
- **Clients derive the detail** from the frame, the shared clock (`net.sharedNow()`, server time) and the position. Rain at a point is the radar grid moved by `motion × (now − t)`. Cloud offset is `drift + mean wind × (now − t)`. Lightning strikes come from `strikesIn(frame, floor(now / 4000))`, a hash of `seed`, the 4-second bucket and the radar cell, so every client gets the same strikes at the same time and place.
- **No per-client randomness for anything players should agree on.** Only the individual raindrops around the camera and the thunder sound are random per client.
- **Rendering blends, events don't.** Sky, fog and light blend from the previous frame to the newest over one frame interval, so a change is spread out instead of popping. Lightning, the radar and the HUD text use one frame (the previous one until halfway through the interval, then the newest), so they stay identical between clients.
- **Gameplay wind is not blended over time.** `playWind(frame, x, z)` is 0.15 × the wind at that point, capped at 3 m/s and rounded to 0.01. The server and the client both use the newest frame from the moment it arrives. The client predicts its own movement and replays inputs against server snapshots; if it blended the wind with its own clock and interpolation phase, its prediction would differ from the server's and the surfer would be pulled back on every snapshot. A step change once every few minutes is a far smaller error, and the next snapshot fixes it.
- Wind also bends rockets and nets in flight. That runs on the server only; clients just draw the snapshots.

## Reading the radar window

The OPERA composite (DBZH) is a Cloud-Optimised GeoTIFF on EUMETSAT's S3 (`openradar-24h`), a 3800 × 4400 grid of 1 km pixels. The projection is Lambert azimuthal equal-area on the WGS84 ellipsoid (EPSG method 9820), centre lat 55°, lon 10°, false easting 1,950,000 m, false northing −2,100,000 m. `laeaForward` in `weather.js` implements it, and the tests check it against the four corners of the grid.

The game bbox lands on cols 2648–2677, rows 3439–3462. The grid is rotated about 7° against north here, so the corners spread over 24 rows. For the 61 × 41 km radar window the server projects every world cell centre, reads just the pixel window around them with HTTP Range requests (`geotiff`), and takes the pixel under each centre. NaN means covered but dry (0), values below −1000 mean no coverage (255), and anything under 5 dBZ counts as dry.

The newest file is found with HEAD requests going back in 5-min steps, up to 45 min. The rain's motion comes from block-matching the newest composite against the one 5 min earlier (±6 cells, with sub-cell refinement), averaged with the last estimate. With too little rain to match, the rain moves with the mean wind instead.

## Known limits

- **Latency.** The radar is 15–20 min old when it appears. The game moves it forward along its motion, but a shower that forms or dies in that time doesn't.
- **Beam height.** The nearest radar is Uljenje, about 120 km away. Over the bay its lowest beam is well above the sea, so shallow rain and drizzle can be missed, and the mountains around Boka can shadow the low beam.
- **Calm days give no wind drift.** The drift is 15% of the wind, so a light breeze is barely felt.
- **Lightning is derived, not observed.** Strikes are placed in the strongest radar echoes, at a rate from the model's lightning potential and the radar intensity. They are not real strike locations.
- The model has 25 points over the box, so wind and cloud are smooth; local gusts down the valleys are not in it.
- The weather is for fun: not for navigation, not a forecast.

## Testing with presets

- `npm test` runs `test/weather.test.js` (projection, parsing, frame maths, presets, `stepPlayer` with wind). It needs no network.
- `WEATHER_PRESET=storm` (or `clear`, `rain`, `fog`, `bura`) in `.env`: the server sends synthetic frames every 60 s with no network. All players get them, wind physics included.
- `?weather=storm` on the game URL previews a preset in one browser only. It changes the look and the HUD; the wind physics stay on the server's frames.
- In the browser console, `__dosada.weather.strike(x, z)` fires a local strike, and `render_game_to_text()` prints the weather state that is on screen.
