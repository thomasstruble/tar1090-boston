#!/usr/bin/env python3
"""
tar1090 local dev server with simulated aircraft.

Serves ../html as the web root, the aircraft database (dev/.cache/tar1090-db/db)
at /db2/, and a deterministic simulation of ~45 aircraft at data/aircraft.json.

    python3 dev/devserver.py [--port 8090] [--lat 40.64] [--lon -73.78] [--count 45]

Fetch the database once with:
    git clone --depth 1 https://github.com/wiedehopf/tar1090-db dev/.cache/tar1090-db

Binds 0.0.0.0 so you can open it from a tablet / phone on the same network.
"""
import argparse
import gzip
import http.server
import json
import math
import os
import random
import socketserver
import time
from urllib.parse import urlparse

ROOT = os.path.dirname(os.path.abspath(__file__))
HTML = os.path.normpath(os.path.join(ROOT, "..", "html"))
DB = os.path.join(ROOT, ".cache", "tar1090-db", "db")

HISTORY_ITEMS = 40       # snapshots served as data/history_N.json
HISTORY_SPACING = 8      # seconds between history snapshots

CALLSIGN_PREFIX = ["UAL", "DAL", "AAL", "JBU", "SWA", "ASA", "NKS", "FDX", "UPS",
                   "BAW", "DLH", "AFR", "KLM", "ACA", "RPA", "EDV", "SKW", "VIR"]
SQUAWKS = ["1200", "2341", "4521", "3317", "6612", "0472", "5136", "2210"]


def load_hexes(rng, want):
    """Pick real hex codes from the DB so registrations / types resolve."""
    pools = {"airliner": [], "bizjet": [], "ga": [], "heli": [], "mil": []}
    if not os.path.isdir(DB):
        return pools
    airliner = {"B738", "B739", "B38M", "A320", "A321", "A319", "A21N", "B752", "B763",
                "B772", "B77W", "B789", "A333", "A359", "E75L", "E170", "CRJ9", "BCS3", "B744"}
    bizjet = {"GLF5", "GLF6", "CL60", "C68A", "E55P", "C56X", "GLEX", "FA7X"}
    ga = {"C172", "PA28", "SR22", "C182", "BE36", "DA40", "PC12"}
    heli = {"EC35", "B407", "S76", "EC45", "AS50", "R44", "B06"}
    for fname in sorted(os.listdir(DB)):
        base = fname[:-3]
        if not fname.endswith(".js") or not all(c in "0123456789ABCDEF" for c in base):
            continue
        try:
            data = json.loads(gzip.open(os.path.join(DB, fname)).read())
        except Exception:
            continue
        for k, v in data.items():
            if k == "children" or not isinstance(v, list) or len(v) < 2:
                continue
            t = v[1]
            flags = v[2] if len(v) > 2 else ""
            hexid = (base + k).lower()
            if len(hexid) != 6:
                continue
            if flags and flags[0] == "1":
                pools["mil"].append(hexid)
            elif not hexid.startswith("a"):
                continue  # keep civil traffic US-registered for a coherent mock
            elif t in airliner:
                pools["airliner"].append(hexid)
            elif t in bizjet:
                pools["bizjet"].append(hexid)
            elif t in ga:
                pools["ga"].append(hexid)
            elif t in heli:
                pools["heli"].append(hexid)
    for p in pools.values():
        rng.shuffle(p)
    return pools


class Sim:
    def __init__(self, lat, lon, count, seed=1090):
        self.lat0 = lat
        self.lon0 = lon
        self.coslat = math.cos(math.radians(lat))
        self.t0 = time.time()
        rng = random.Random(seed)
        pools = load_hexes(rng, count)
        self.planes = []
        mix = (["airliner"] * 26 + ["bizjet"] * 5 + ["ga"] * 7 + ["heli"] * 3 + ["mil"] * 3)
        for i in range(count):
            kind = mix[i % len(mix)]
            pool = pools.get(kind) or []
            hexid = pool.pop() if pool else "%06x" % rng.randrange(0xA00000, 0xADF7C7)
            self.planes.append(self.make_plane(rng, i, kind, hexid))
        # a few specials
        self.planes[3]["squawk"] = "7700"
        self.planes[3]["emergency"] = "general"
        self.planes[11]["mlat"] = True
        self.planes[17]["mlat"] = True
        self.planes[23]["tisb"] = True
        for p in self.planes[-3:]:
            p["ground"] = True

    def make_plane(self, rng, i, kind, hexid):
        if kind == "airliner":
            alt, gs, cat = rng.choice([4000, 9000, 18000, 28000, 33000, 36000, 38000, 41000]), rng.uniform(250, 520), "A3"
            flight = "%s%d" % (rng.choice(CALLSIGN_PREFIX), rng.randrange(10, 3999))
        elif kind == "bizjet":
            alt, gs, cat = rng.choice([12000, 25000, 41000, 45000]), rng.uniform(280, 480), "A2"
            flight = "N%d%s" % (rng.randrange(100, 999), rng.choice(["GX", "QS", "EJ", ""]))
        elif kind == "ga":
            alt, gs, cat = rng.choice([1500, 2500, 3500, 5500, 7500]), rng.uniform(90, 160), "A1"
            flight = "N%d%s" % (rng.randrange(1000, 99999), rng.choice(["", "A", "TX"]))
        elif kind == "heli":
            alt, gs, cat = rng.choice([500, 900, 1200]), rng.uniform(60, 130), "A7"
            flight = "N%d%s" % (rng.randrange(100, 999), rng.choice(["HP", "LF", "MD"]))
        else:
            alt, gs, cat = rng.choice([22000, 28000, 31000]), rng.uniform(300, 460), "A5"
            flight = rng.choice(["RCH", "REACH", "CNV", "PAT", "SPAR"]) + str(rng.randrange(100, 999))
        return {
            "hex": hexid,
            "flight": flight[:8],
            "kind": kind,
            # circular path: center offset (nm), radius (nm), phase, direction
            "cx": rng.uniform(-45, 45), "cy": rng.uniform(-45, 45),
            "r": rng.uniform(20, 90) if kind not in ("ga", "heli") else rng.uniform(6, 30),
            "ph": rng.uniform(0, 2 * math.pi),
            "dir": rng.choice([-1, 1]),
            "gs": gs,
            "alt": alt,
            "altamp": rng.choice([0, 0, 0, 1500, 4000]) if kind == "airliner" else 0,
            "altper": rng.uniform(300, 900),
            "squawk": rng.choice(SQUAWKS),
            "category": cat,
            "rssi": rng.uniform(-32, -8),
            "msgs": rng.randrange(200, 40000),
            "mrate": rng.uniform(2, 14),
            "ground": False,
            "mlat": False,
            "tisb": False,
            "emergency": None,
            "baro": rng.choice([1013.6, 1015.2, 1012.0]),
        }

    def state(self, p, t):
        dt = t - self.t0
        if p["ground"]:
            ang = p["ph"] + dt * 0.002
            x = p["cx"] * 0.05 + 0.4 * math.cos(ang)
            y = p["cy"] * 0.05 + 0.4 * math.sin(ang)
            track = (math.degrees(math.atan2(math.cos(ang), -math.sin(ang))) + 360) % 360
            return x, y, track, 0, 12, 0
        w = p["gs"] / 3600.0 / p["r"] * p["dir"]  # rad/s along the circle
        ang = p["ph"] + w * dt
        x = p["cx"] + p["r"] * math.cos(ang)
        y = p["cy"] + p["r"] * math.sin(ang)
        # velocity direction
        vx = -math.sin(ang) * p["dir"]
        vy = math.cos(ang) * p["dir"]
        track = (math.degrees(math.atan2(vx, vy)) + 360) % 360
        k = 2 * math.pi / p["altper"]
        alt = p["alt"] + p["altamp"] * math.sin(k * dt)
        rate = p["altamp"] * k * math.cos(k * dt) * 60
        track_rate = math.degrees(w) * 1
        return x, y, track, alt, p["gs"], rate, track_rate

    def snapshot(self, t):
        out = []
        for p in self.planes:
            st = self.state(p, t)
            if p["ground"]:
                x, y, track, alt, gs, rate = st
                track_rate = 0
            else:
                x, y, track, alt, gs, rate, track_rate = st
            lat = self.lat0 + y / 60.0
            lon = self.lon0 + x / (60.0 * self.coslat)
            a = {
                "hex": ("~" + p["hex"]) if p["tisb"] else p["hex"],
                "type": "adsb_icao",
                "flight": p["flight"].ljust(8),
                "alt_baro": "ground" if p["ground"] else int(round(alt / 25) * 25),
                "gs": round(gs, 1),
                "track": round(track, 1),
                "squawk": p["squawk"],
                "category": p["category"],
                "lat": round(lat, 6),
                "lon": round(lon, 6),
                "nic": 8, "rc": 186,
                "seen_pos": 0.3,
                "version": 2,
                "nac_p": 9, "nac_v": 1, "sil": 3, "sil_type": "perhour", "nic_baro": 1,
                "gva": 2, "sda": 2,
                "mlat": [], "tisb": [],
                "messages": p["msgs"] + int((t - self.t0) * p["mrate"]),
                "seen": 0.1,
                "rssi": round(p["rssi"] + 1.5 * math.sin(t / 7 + p["ph"]), 1),
            }
            if not p["ground"]:
                mach = gs / 661.0 * (1 + alt / 145000)
                a.update({
                    "alt_geom": int(alt + 375),
                    "baro_rate": int(round(rate / 64) * 64),
                    "geom_rate": int(round(rate / 64) * 64),
                    "ias": int(gs * (1 - alt / 80000)),
                    "tas": int(gs * 1.02),
                    "mach": round(mach, 3),
                    "track_rate": round(track_rate, 2),
                    "roll": round(track_rate * 8, 1),
                    "mag_heading": round((track - 12 + 360) % 360, 1),
                    "true_heading": round((track - 1.5 + 360) % 360, 1),
                    "nav_qnh": p["baro"],
                    "nav_altitude_mcp": int(round((p["alt"] + p["altamp"]) / 100) * 100),
                    "nav_heading": round(track, 1),
                    "nav_modes": ["autopilot", "althold", "tcas"] if p["kind"] == "airliner" else [],
                })
                if p["kind"] in ("airliner", "bizjet") and alt > 10000:
                    a.update({"wd": 275, "ws": 48, "oat": int(15 - alt / 500), "tat": int(15 - alt / 500 + 25)})
            if p["emergency"]:
                a["emergency"] = p["emergency"]
            if p["mlat"]:
                a["type"] = "mlat"
                a["mlat"] = ["lat", "lon", "track", "gs", "alt_geom"]
            if p["tisb"]:
                a["type"] = "tisb_other"
                a["tisb"] = ["lat", "lon"]
            out.append(a)
        total_msgs = sum(a["messages"] for a in out)
        return {"now": round(t, 1), "messages": total_msgs, "aircraft": out}


def make_handler(sim, args):
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=HTML, **kw)

        def log_message(self, fmt, *a):
            if args.verbose:
                super().log_message(fmt, *a)

        def end_headers(self):
            self.send_header("Cache-Control", "no-store")
            super().end_headers()

        def send_json(self, obj):
            body = json.dumps(obj, separators=(",", ":")).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            path = urlparse(self.path).path
            if path == "/data/receiver.json":
                return self.send_json({
                    "version": "devserver (simulated)", "refresh": 1000,
                    "history": HISTORY_ITEMS, "readsb": True,
                    "lat": args.lat, "lon": args.lon,
                })
            if path == "/data/aircraft.json":
                return self.send_json(sim.snapshot(time.time()))
            if path.startswith("/data/history_") and path.endswith(".json"):
                try:
                    i = int(path[len("/data/history_"):-5])
                except ValueError:
                    return self.send_error(404)
                t = time.time() - (HISTORY_ITEMS - i) * HISTORY_SPACING
                return self.send_json(sim.snapshot(t))
            if path.startswith("/db2/"):
                f = os.path.normpath(os.path.join(DB, path[5:]))
                if not f.startswith(DB) or not os.path.isfile(f):
                    return self.send_error(404)
                body = open(f, "rb").read()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Encoding", "gzip")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if path in ("/", "/index.html"):
                # inject dev-only helper (screenshot states via URL hash)
                body = open(os.path.join(HTML, "index.html"), "rb").read()
                body = body.replace(b"</body>", b'<script src="/__dev/dev-actions.js"></script></body>')
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if path == "/__dev/dev-actions.js":
                body = open(os.path.join(ROOT, "dev-actions.js"), "rb").read()
                self.send_response(200)
                self.send_header("Content-Type", "application/javascript")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            return super().do_GET()

    return Handler


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8090)
    ap.add_argument("--lat", type=float, default=40.64)
    ap.add_argument("--lon", type=float, default=-73.78)
    ap.add_argument("--count", type=int, default=45)
    ap.add_argument("--verbose", action="store_true")
    args = ap.parse_args()

    if not os.path.isdir(DB):
        print("warning: aircraft DB not found at %s (registrations/types will be missing)" % DB)
    sim = Sim(args.lat, args.lon, args.count)

    class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
        daemon_threads = True
        allow_reuse_address = True

    srv = Server(("0.0.0.0", args.port), make_handler(sim, args))
    print("tar1090 dev server on http://0.0.0.0:%d  (%d simulated aircraft)" % (args.port, len(sim.planes)))
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
