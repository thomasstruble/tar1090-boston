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
