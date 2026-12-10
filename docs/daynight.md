# Day and night

The sun and moon over the bay follow real time. Every client computes them from the shared clock, so all players see the same sky with no extra messages.

Files: `src/sim/sun.js` (sun and moon positions, moon phase, sunrise and sunset, Boka local time, `TIME_OF_DAY` parsing; pure, runs in Node and the browser), `src/daynight.js` (the clear-weather baseline), `src/weatherfx.js` (weather × baseline, sky shader patch, env-map re-bake), `test/sun.test.js`.

## Sky time

`skyNow = skyTime(setting, net.sharedNow())`. `sharedNow()` is the server clock (see `docs/weather.md`). `setting` comes from the server's `TIME_OF_DAY`, sent in `welcome` as `time` and shown in `GET /api/status`:

| `TIME_OF_DAY` | `time` in `welcome` | sky time |
|---|---|---|
| `real` (default) | `{ mode: 'real' }` | the shared clock |
| `22:00` | `{ mode: 'fixed', fixedMs, hhmm }` | frozen at 22:00 Boka time on the day the server started |
| `+6`, `-3.5` | `{ mode: 'offset', offsetMs }` | the shared clock plus the offset |

`?time=HH:MM` on the game URL fixes the sky at that Boka time today in one browser only. Boka time is CET/CEST, computed with the EU rule in `sun.js`, so it doesn't depend on a time-zone database. The HUD formats it with `Intl.DateTimeFormat` and `timeZone: 'Europe/Podgorica'`.

Accuracy: the sun uses NOAA's low-precision formulas (about 0.01°). The moon uses the Astronomical Almanac's short series plus parallax (a few tenths of a degree). Elevations are geometric, without refraction. Sunrise and sunset use the sun's centre at −0.833°. The tests check them against the sunrise equation and against eclipse dates.

`daynight.js` recomputes once a second, which is plenty for a sun that moves 0.004° per second. Each time it fills one baseline object in place, with no per-frame allocations.

## Baseline × weather

`daynight.js` turns the sun's elevation (and the moon) into the **clear-weather baseline**, using keyframe tables over sun elevation:

- directional light: intensity, colour and direction (the sun, warm and low near the horizon)
- hemisphere sky and ground colours and intensity
- tone-mapping exposure (it rises toward the horizon, like an eye adapting, because the stock sky dims about 10× at sunrise)
- fog colour
- the sea's own colour (scale) and its highlight colour and direction
- the sky's night layer: horizon and zenith floor, twilight glow, moon disc, stars

At sun elevation 20° and above, the baseline is exactly the old fixed look: sun 2.6, hemisphere 0.9, exposure 0.6, fog `0xb7cadb`, water sun colour `0xfff4e0`.

`weatherfx.js` keeps its weather maths, which was tuned at noon, and turns each part into a factor that is 1 in clear air. It then **multiplies** the baseline by that factor:

- sun: `baseline × (1 − 0.8·cloud)(1 − 0.25·storm)`. Moonlight gets a softer `(1 − 0.45·cloud)(1 − 0.2·storm)`, because cloud diffuses it rather than removing it.
- hemisphere: `baseline × lerp(1, 0.55/0.9, max(cloud, storm))`, plus the lightning flash
- exposure: `baseline × (1 − (0.06·cloud + 0.12·storm)/0.6)`
- light colours move toward the old greys under cloud, rescaled to the baseline's brightness
- fog: the weather's noon-terms fog colour is divided by the clear noon fog, channel by channel, and the ratio is applied to the baseline fog. At night a darkening ratio (storm) is pulled halfway back to 1, and a fog bank is a little lighter (moon and town light scattered in it).
- sea: `baseline colour × the old cloud grey-down`. The highlight is `baseline highlight × the old cloud/storm factor`.

So clear noon and storm noon match the old look (sun direction aside), and dusk and night with any weather come from the same multiplication.

Lightning reads stronger at night: the bolt light and the flash's hemisphere boost are scaled by `1 + 0.8·night`, and the fog gets a small additive flash.

## Night floor

Nights are moonlit and stay readable on purpose (a game choice, not realism). Whatever the weather, at night (`night = 1` once the sun is 8° below the horizon):

| | clear night baseline | floor (any weather) |
|---|---|---|
| hemisphere intensity | 0.68, sky `0x7c94cc`, ground `0x1c2430` | ≥ 0.5 |
| directional "moonlight" | 0.6 (fake fill) up to 0.9 (full moon high), colour `0x9db6ee` | ≥ 0.4 |
| exposure | 0.9 | ≥ 0.75 |
| fog colour | `0x22324f` (dark blue) | storm darkening halved, never black |
| sea colour | 0.9 × day | |

The floors are `HEMI_FLOOR`, `MOON_FLOOR` and `EXPOSURE_FLOOR` in `weatherfx.js`. They are weighted by `night`, so they never touch the day.

- **One light, reused.** By day the single `sunLight` is the sun. Once the sun is 3° down, it is already dark, so `sunLight` switches to the night light without a visible pop. That light points at the real moon when the moon is up and bright. Otherwise it points at a fixed fill high in the SSE (az 160°, el 68°), blended by how high and how full the moon is. Its colour is a cool blue. The number of lights never changes, so shaders are never recompiled.
- **Sea.** At night the water's highlight (`sunDirection`, `sunColor`) points at the moon, which gives a moon glitter path scaled by the moon's phase and height. The mirror keeps reflecting the night sky.
- **Sky.** The stock Sky shader goes black about 2–3° after sunset. The patch in `weatherfx.js` adds a night layer on top, in linear radiance before tone mapping:
  - a dark-blue gradient (horizon to zenith)
  - a twilight glow on the horizon, strongest toward the sun, from +4° down to −13°
  - stars: a hash on a grid over the sphere, turned with sidereal time about the celestial pole. They fade in below −5° and are hidden by cloud, haze and the storm dim. They are left out of the water's mirror pass, where rippled stars read as noise.
  - a moon disc 1° in radius, about 4× the real one, so it reads on screen. Each point of the disc is lit if its sphere normal faces the real sun, so the phase and the side that is lit are right. A faint halo surrounds it.
  - clouds lit dimly by the moon and the towns (`wxNightCloud`), so they are neither black cut-outs nor glowing
- **Decoration, emissive only.** Lit village windows: an emissive grid on the house walls, a per-window hash picks the lit rooms, and far away it fades to the average glow so it doesn't shimmer. Boat navigation lights: red port, green starboard, white masthead and stern, each shown only inside its arc. All boats share one `Points` draw call. The Kotor beacon is brighter at night. Rain streaks are dimmed with the ambient light.

## Environment-map re-bake

The env map, the PMREM bake of the sky, is re-baked when either of these changes enough:

- the weather look (cloud and dim) has moved more than 0.15, as before
- the sun's elevation has moved more than 2° since the last bake, or more than 0.5° while the sun is within 8° of the horizon

Either way, at most once every 60 s. The first frame and a jump of more than 10° (a new `TIME_OF_DAY` from `welcome`, a `?time=` preview) bake at once. The old target is disposed. Stars and the moon disc are switched off while baking (`wxBake`), so they don't become specular glints.

The sky's horizon haze is mixed after encoding, so its fog colour now follows the target being drawn: sRGB on screen, linear in the water's mirror and in the bake. Before, the mirror got the sRGB value as if it were linear, and a hazy sea glowed. That was worst at night, but it also slightly brightened hazy reflections by day.

## Checking it

- `npm test` runs `test/sun.test.js`, which covers solar noon elevations and azimuth, sunrise and sunset against the sunrise equation, moon phases at known eclipses, `dirFrom` axes, determinism, Boka DST and `TIME_OF_DAY` parsing.
- `?time=02:00&weather=storm` previews a stormy night. `render_game_to_text()` reports `sky` (time, sun and moon az/el in degrees, moon phase and illumination, daylight, night), `exposure` and `lights` (intensities, colour, direction).
- In the console, `__dosada.dayNight.setSetting({ mode: 'fixed', fixedMs: Date.UTC(2026, 11, 23, 21) })` jumps to any date, for example a full moon. A reconnect resets it to the server's setting.
