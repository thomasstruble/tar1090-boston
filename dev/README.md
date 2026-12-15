# Local development

A tiny dev server that serves `html/` with **simulated aircraft**, so the UI can be
worked on without a receiver / Pi.

```bash
# one-time: fetch the aircraft database (registrations, types, operators)
git clone --depth 1 https://github.com/wiedehopf/tar1090-db dev/.cache/tar1090-db

# run (binds 0.0.0.0 so a tablet/phone on the LAN can open it too)
python3 dev/devserver.py                       # http://<this-machine>:8090/
python3 dev/devserver.py --lat 47.45 --lon -122.31 --count 60
```

- ~45 aircraft fly smooth arcs around the receiver position, mixed airliners,
  bizjets, GA, helicopters, military, a 7700 emergency, MLAT and TIS-B targets
  and a few on the ground.
- 40 history snapshots are served, so trails are visible right after load.
- No caching headers: edit files in `html/` and just reload.

## Screenshot helpers

`dev-actions.js` is injected by the dev server only (never deployed). It opens UI
states from the URL hash, handy for headless screenshots:

`/#settings`, `/#filters`, `/#columns`, `/#light`, `/#hover`, `/#nosidebar`, `/#table`
(combine with commas, e.g. `/?icao=a71980#light,columns`).

```bash
google-chrome --headless=new --window-size=1180,820 --virtual-time-budget=9000 \
  --screenshot=shot.png "http://localhost:8090/#settings"
```

## Deploying to the Pi

From a checkout of this branch on the Pi:

```bash
sudo bash install.sh test
```

(`test` installs the local checkout instead of pulling upstream.)

## MBTA transit overlay (branch `mbta-transit`)

`html/transit.js` draws MBTA lines, stations and live vehicles. The browser calls
the MBTA V3 API directly, so it works the same in the dev server and on the Pi.
Toggle with the tram button / `X` key / "MBTA live transit" in settings.

- `python3 dev/devserver.py --lat 42.36 --lon -71.06` centres the fake aircraft on Boston.
- `/#train=Red` (or `#train=CR`, `#train=Blue`) selects a live vehicle for screenshots.
- Without an API key the MBTA allows 20 requests/min per IP; vehicles poll every 15s.
  With a key (free, https://api-v3.mbta.com/register) set `transitApiKey` in
  `config.js` and it polls every 5s. On the Pi, `config.js` lives at
  `/usr/local/share/tar1090/html/config.js` and survives `install.sh`.
- Lines/stations are cached in localStorage for 7 days (`transitStatic_v1`).
