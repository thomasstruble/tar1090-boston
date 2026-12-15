'use strict';

// ---------------------------------------------------------------------------
// MBTA live transit overlay (experimental)
//
// Draws MBTA lines, stations and live vehicle positions under the aircraft.
// Data comes straight from the MBTA V3 API (https://www.mbta.com/developers/v3-api)
// in the browser: the Pi only serves this file, it does no extra work.
//
// Static data (routes, line shapes, stations) is cached in localStorage for a
// week, so after the first load only the vehicle list is polled.
// Settings live in defaults.js / config.js (transit*).
// ---------------------------------------------------------------------------

const transit = {
    enabled: false,
    started: false,
    group: null,
    lineLayer: null,
    stationLayer: null,
    vehicleLayer: null,
    lineSource: new ol.source.Vector(),
    stationSource: new ol.source.Vector(),
    vehicleSource: new ol.source.Vector(),
    routes: {},          // route id -> {c, tc, n, s, t, d}
    vehicles: {},        // vehicle id -> {feature, info}
    selected: null,      // vehicle id
    timer: null,
    cardTimer: null,
    loading: false,
    lastOk: 0,
    lastTry: 0,
    failures: 0,
    anim: null,
    styleCache: {},
};

const TRANSIT_STATIC_KEY = 'transitStatic_v1';
const TRANSIT_STATIC_TTL = 7 * 24 * 3600 * 1000;

function transitInterval() {
    if (transitRefresh > 0)
        return transitRefresh * 1000;
    return transitApiKey ? 5000 : 15000;
}

function transitUrl(path) {
    let url = transitApiBase + path;
    if (transitApiKey)
        url += (path.includes('?') ? '&' : '?') + 'api_key=' + encodeURIComponent(transitApiKey);
    return url;
}

async function transitFetch(path) {
    const res = await fetch(transitUrl(path));
    if (res.status == 429) {
        // rate limited: wait for the window to reset
        const reset = Number(res.headers.get('x-ratelimit-reset'));
        const err = new Error('MBTA rate limit reached');
        err.retryMs = reset ? Math.max(5000, reset * 1000 - Date.now() + 1000) : 60000;
        throw err;
    }
    if (!res.ok)
        throw new Error('MBTA API ' + res.status);
    return res.json();
}

// Google encoded polyline -> [[lon, lat], ...]
function transitDecodePolyline(str) {
    const out = [];
    let i = 0, lat = 0, lon = 0;
    while (i < str.length) {
        for (let k = 0; k < 2; k++) {
            let b, shift = 0, result = 0;
            do {
                b = str.charCodeAt(i++) - 63;
                result |= (b & 0x1f) << shift;
                shift += 5;
            } while (b >= 0x20);
            const d = (result & 1) ? ~(result >> 1) : (result >> 1);
            if (k == 0) lat += d; else lon += d;
        }
        out.push([lon / 1e5, lat / 1e5]);
    }
    return out;
}

// ---------------------------------------------------------------------------
// static data: routes, shapes, stations
// ---------------------------------------------------------------------------

async function transitLoadStatic() {
    const types = transitRouteTypes.join(',');
    let cached = null;
    try {
        cached = JSON.parse(localStorage.getItem(TRANSIT_STATIC_KEY));
    } catch (e) { }
    if (cached && cached.types == types && Date.now() - cached.ts < TRANSIT_STATIC_TTL)
        return cached;

    try {
        const fresh = await transitFetchStatic(types);
        try {
            localStorage.setItem(TRANSIT_STATIC_KEY, JSON.stringify(fresh));
        } catch (e) {
            console.log('transit: could not cache static data', e);
        }
        return fresh;
    } catch (e) {
        // offline or API down: an old copy is better than nothing
        if (cached && cached.types == types)
            return cached;
        throw e;
    }
}

async function transitFetchStatic(types) {
    const out = { ts: Date.now(), types: types, routes: {}, shapes: [], stations: [] };

    const routes = await transitFetch('/routes?filter[type]=' + types
        + '&fields[route]=color,text_color,long_name,short_name,type,direction_destinations,sort_order');
    for (const r of routes.data) {
        const a = r.attributes;
        out.routes[r.id] = {
            c: '#' + (a.color || '888888'),
            tc: '#' + (a.text_color || 'FFFFFF'),
            n: a.long_name || a.short_name || r.id,
            s: a.short_name || '',
            t: a.type,
            d: a.direction_destinations || [],
            o: a.sort_order || 0,
        };
    }
    const ids = Object.keys(out.routes);

    // line shapes: one representative pattern per route branch
    const patternQuery = '&include=representative_trip.shape&fields[route_pattern]=direction_id,typicality'
        + '&fields[trip]=headsign&fields[shape]=polyline';
    const canon = await transitFetch('/route_patterns?filter[canonical]=true&filter[route]=' + ids.join(',') + patternQuery);
    let patterns = transitPickPatterns(canon);
    const missing = ids.filter(id => !patterns.some(p => p.r == id));
    if (missing.length) {
        // some routes (ferries, some buses) have no canonical pattern: use the most typical ones
        const all = await transitFetch('/route_patterns?filter[route]=' + missing.join(',') + patternQuery);
        patterns = patterns.concat(transitPickPatterns(all, true));
    }
    const seen = new Set();
    for (const p of patterns) {
        if (!p.poly || seen.has(p.poly))
            continue;
        seen.add(p.poly);
        out.shapes.push({ r: p.r, p: p.poly });
    }

    // stations: platforms are folded into their parent station
    const stationGroups = [['0,1', 'subway'], ['2', 'rail'], ['4', 'ferry'], ['3', 'bus']];
    for (const [t, kind] of stationGroups) {
        if (!t.split(',').some(x => transitRouteTypes.includes(Number(x))))
            continue;
        if (kind == 'bus')
            continue; // thousands of bus stops: not worth drawing
        const wanted = t.split(',').filter(x => transitRouteTypes.includes(Number(x))).join(',');
        const stops = await transitFetch('/stops?filter[route_type]=' + wanted
            + '&fields[stop]=name,latitude,longitude&include=parent_station');
        const parents = {};
        for (const s of (stops.included || []))
            parents[s.id] = s.attributes;
        const done = new Set();
        for (const s of stops.data) {
            const parent = s.relationships && s.relationships.parent_station && s.relationships.parent_station.data;
            const id = parent ? parent.id : s.id;
            if (done.has(id))
                continue;
            done.add(id);
            const a = (parent && parents[id]) || s.attributes;
            if (a.latitude == null)
                continue;
            out.stations.push({ n: a.name, lat: a.latitude, lon: a.longitude, k: kind });
        }
    }
    return out;
}

function transitPickPatterns(json, mostTypical) {
    const shapes = {};
    const trips = {};
    for (const inc of (json.included || [])) {
        if (inc.type == 'shape')
            shapes[inc.id] = inc.attributes.polyline;
        if (inc.type == 'trip')
            trips[inc.id] = inc;
    }
    let list = [];
    for (const p of json.data) {
        const r = p.relationships.route.data.id;
        const tripRef = p.relationships.representative_trip.data;
        const trip = tripRef && trips[tripRef.id];
        const shapeRef = trip && trip.relationships.shape && trip.relationships.shape.data;
        list.push({
            r: r,
            dir: p.attributes.direction_id,
            typ: p.attributes.typicality || 1,
            poly: shapeRef ? shapes[shapeRef.id] : null,
        });
    }
    if (mostTypical) {
        const best = {};
        for (const p of list)
            best[p.r] = Math.min(best[p.r] || 99, p.typ);
        list = list.filter(p => p.typ == best[p.r]);
    }
    // both directions usually share the same track: keep direction 0 if a route has it
    const hasDir0 = new Set(list.filter(p => p.dir == 0).map(p => p.r));
    return list.filter(p => p.dir == 0 || !hasDir0.has(p.r));
}

// ---------------------------------------------------------------------------
// styles
// ---------------------------------------------------------------------------

// route type -> base sizes (px, before globalScale)
const transitSizes = {
    0: { line: 3.5, dot: 5.5 },   // light rail (Green Line, Mattapan)
    1: { line: 4.5, dot: 6.5 },   // subway
    2: { line: 3, dot: 6 },       // commuter rail
    3: { line: 1.5, dot: 4.5 },   // bus
    4: { line: 2, dot: 6 },       // ferry
};

// dark brand colours (commuter rail purple, Blue Line) vanish on a dark map:
// lift them a little towards white, keep everything else as is
function transitLift(hex) {
    const n = parseInt(hex.slice(1), 16);
    let r = n >> 16 & 255, g = n >> 8 & 255, b = n & 255;
    const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    if (lum >= 0.3)
        return hex;
    const k = Math.min(0.35, (0.3 - lum) * 1.6);
    r = Math.round(r + (255 - r) * k);
    g = Math.round(g + (255 - g) * k);
    b = Math.round(b + (255 - b) * k);
    return 'rgb(' + r + ',' + g + ',' + b + ')';
}

function transitLineStyle(feature, resolution) {
    const route = transit.routes[feature.get('route')];
    if (!route)
        return null;
    const zoom = OLMap ? OLMap.getView().getZoomForResolution(resolution) : 12;
    const zb = zoom < 10 ? 0 : (zoom < 13 ? 1 : 2);
    const key = 'l' + feature.get('route') + zb;
    let style = transit.styleCache[key];
    if (style)
        return style;
    const size = transitSizes[route.t] || transitSizes[3];
    const w = size.line * [0.6, 0.85, 1.15][zb] * globalScale;
    const dash = route.t == 4 ? [6 * globalScale, 5 * globalScale] : undefined;
    style = [
        new ol.style.Style({
            stroke: new ol.style.Stroke({ color: 'rgba(0, 0, 0, 0.55)', width: w + 2.5 * globalScale, lineDash: dash }),
            zIndex: (10 - route.t) * 2,
        }),
        new ol.style.Style({
            stroke: new ol.style.Stroke({ color: transitLift(route.c), width: w, lineDash: dash }),
            zIndex: (10 - route.t) * 2 + 1,
        }),
    ];
    transit.styleCache[key] = style;
    return style;
}

function transitStationStyle(feature, resolution) {
    const zoom = OLMap ? OLMap.getView().getZoomForResolution(resolution) : 12;
    const kind = feature.get('kind');
    const minZoom = kind == 'subway' ? 12 : 11.5;
    if (zoom < minZoom)
        return null;
    const showLabel = zoom >= (kind == 'subway' ? 14.5 : 13.5);
    const key = 's' + (showLabel ? feature.get('name') : '') + kind;
    let style = transit.styleCache[key];
    if (style)
        return style;
    style = new ol.style.Style({
        image: new ol.style.Circle({
            radius: (kind == 'subway' ? 3.5 : 3) * globalScale,
            fill: new ol.style.Fill({ color: '#ffffff' }),
            stroke: new ol.style.Stroke({ color: 'rgba(0, 0, 0, 0.75)', width: 1.5 * globalScale }),
        }),
        text: showLabel ? new ol.style.Text({
            text: feature.get('name'),
            font: '500 ' + (11 * globalScale) + 'px ' + labelFamily,
            offsetY: -11 * globalScale,
            fill: new ol.style.Fill({ color: '#d7e0ea' }),
            stroke: new ol.style.Stroke({ color: 'rgba(0, 0, 0, 0.85)', width: 3 * globalScale }),
        }) : undefined,
    });
    transit.styleCache[key] = style;
    return style;
}

function transitVehicleStyle(feature, resolution) {
    const v = transit.vehicles[feature.getId()];
    if (!v)
        return null;
    const info = v.info;
    const route = transit.routes[info.route] || { c: '#888888', t: 3 };
    const selected = transit.selected == feature.getId();
    const bearing = info.bearing == null ? null : Math.round(info.bearing / 10) * 10;
    const zoom = OLMap ? OLMap.getView().getZoomForResolution(resolution) : 12;
    const zb = zoom < 11 ? 0 : (zoom < 13 ? 1 : 2);
    const zs = [0.7, 0.85, 1][zb];
    const key = 'v' + route.c + route.t + '|' + bearing + '|' + selected + '|' + zb;
    let style = transit.styleCache[key];
    if (style)
        return style;

    const size = transitSizes[route.t] || transitSizes[3];
    const r = size.dot * globalScale * zs;
    style = [];
    if (selected) {
        style.push(new ol.style.Style({
            image: new ol.style.Circle({
                radius: r + 6 * globalScale,
                fill: new ol.style.Fill({ color: 'rgba(255, 255, 255, 0.18)' }),
                stroke: new ol.style.Stroke({ color: '#ffffff', width: 2 * globalScale }),
            }),
            zIndex: 3,
        }));
    }
    style.push(new ol.style.Style({
        image: new ol.style.Icon({
            src: transitVehicleSvg(route.c, route.t, size.dot, bearing != null),
            scale: globalScale * zs,
            rotation: bearing != null ? bearing * Math.PI / 180 : 0,
            rotateWithView: true,
        }),
        zIndex: 5,
    }));
    transit.styleCache[key] = style;
    return style;
}

// marker drawn pointing up (north); the icon is rotated by the vehicle bearing.
// rapid transit: dot, commuter rail / ferry: capsule, plus a heading arrow.
function transitVehicleSvg(color, type, r, arrow) {
    const long = (type == 2 || type == 4);
    const half = long ? r * 1.3 : r;      // half height of the body
    const c = half + 8;                   // room for the arrow on every side
    const size = 2 * c;
    let body;
    if (long) {
        const w = r * 1.8;
        body = '<rect x="' + (c - w / 2) + '" y="' + (c - half) + '" width="' + w + '" height="' + (2 * half)
            + '" rx="' + (w * 0.42) + '" fill="' + color + '" stroke="#fff" stroke-width="1.6"/>';
    } else {
        body = '<circle cx="' + c + '" cy="' + c + '" r="' + r + '" fill="' + color + '" stroke="#fff" stroke-width="1.6"/>';
    }
    let tip = '';
    if (arrow) {
        const y = c - half - 1.5;
        tip = '<path d="M' + c + ' ' + (y - 6) + 'L' + (c + 4) + ' ' + y + 'L' + (c - 4) + ' ' + y
            + 'Z" fill="#fff" stroke="rgba(0,0,0,.7)" stroke-width="1" stroke-linejoin="round"/>';
    }
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + size + '" height="' + size + '" viewBox="0 0 ' + size + ' ' + size + '">'
        + '<g fill="none">' + tip + body + '</g></svg>';
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

// ---------------------------------------------------------------------------
// layers
// ---------------------------------------------------------------------------

function transitInit() {
    transit.lineLayer = new ol.layer.Vector({
        name: 'transitLines',
        source: transit.lineSource,
        style: transitLineStyle,
        zIndex: 95,
        renderBuffer: 20,
        updateWhileInteracting: false,
    });
    transit.stationLayer = new ol.layer.Vector({
        name: 'transitStations',
        source: transit.stationSource,
        style: transitStationStyle,
        zIndex: 96,
        declutter: true,
        renderBuffer: 20,
    });
    transit.vehicleLayer = new ol.layer.Vector({
        name: 'transitVehicles',
        source: transit.vehicleSource,
        style: transitVehicleStyle,
        zIndex: 190,
        renderBuffer: 30,
        updateWhileAnimating: true,
    });
    transit.group = new ol.layer.Group({
        name: 'transit',
        layers: [transit.lineLayer, transit.stationLayer, transit.vehicleLayer],
        visible: false,
    });
    layers.push(transit.group);

    jQuery('#transit_card_close').on('click', function(e) {
        e.stopPropagation();
        transitDeselect();
    });

    document.addEventListener('visibilitychange', function() {
        if (!document.hidden && transit.enabled && Date.now() - transit.lastTry > transitInterval())
            transitPoll();
    });

    new Toggle({
        key: 'transit',
        display: 'MBTA live transit',
        container: '#settingsLeft',
        button: '#X',
        init: transitShow,
        setState: transitSetEnabled,
    });
}

function transitSetEnabled(state) {
    transit.enabled = state;
    jQuery('#X').toggleClass('activeButton', state).toggleClass('inActiveButton', !state);
    if (!transit.group)
        return;
    transit.group.setVisible(state);
    if (state) {
        transitStart();
    } else {
        clearTimeout(transit.timer);
        transit.timer = null;
        transitDeselect();
        jQuery('#transit_status').hide();
    }
}

async function transitStart() {
    if (!transit.started) {
        transit.started = true;
        try {
            const data = await transitLoadStatic();
            transitApplyStatic(data);
        } catch (e) {
            console.log('transit: static data failed', e);
            transit.started = false;
            transitShowStatus('MBTA map data unavailable');
            clearTimeout(transit.timer);
            transit.timer = setTimeout(() => { if (transit.enabled) transitStart(); }, e.retryMs || 30000);
            return;
        }
    }
    transitPoll();
}

function transitApplyStatic(data) {
    transit.routes = data.routes;
    transit.styleCache = {};

    const lines = [];
    for (const s of data.shapes) {
        if (!transit.routes[s.r])
            continue;
        const coords = transitDecodePolyline(s.p).map(c => ol.proj.fromLonLat(c));
        const f = new ol.Feature(new ol.geom.LineString(coords));
        f.set('route', s.r);
        lines.push(f);
    }
    transit.lineSource.clear();
    transit.lineSource.addFeatures(lines);

    const stations = [];
    for (const s of data.stations) {
        const f = new ol.Feature(new ol.geom.Point(ol.proj.fromLonLat([s.lon, s.lat])));
        f.set('name', s.n);
        f.set('kind', s.k);
        stations.push(f);
    }
    transit.stationSource.clear();
    transit.stationSource.addFeatures(stations);
}

// ---------------------------------------------------------------------------
// live vehicles
// ---------------------------------------------------------------------------

async function transitPoll() {
    clearTimeout(transit.timer);
    transit.timer = null;
    if (!transit.enabled || transit.loading)
        return;
    if (document.hidden)
        return; // resumed by the visibilitychange handler

    transit.loading = true;
    transit.lastTry = Date.now();
    let wait = transitInterval();
    try {
        const json = await transitFetch('/vehicles?filter[route_type]=' + transitRouteTypes.join(',')
            + '&fields[vehicle]=bearing,current_status,label,latitude,longitude,direction_id,updated_at,speed,occupancy_status'
            + '&include=trip,stop&fields[trip]=headsign,name&fields[stop]=name');
        transitUpdateVehicles(json);
        transit.lastOk = Date.now();
        transit.failures = 0;
        jQuery('#transit_status').hide();
    } catch (e) {
        transit.failures++;
        console.log('transit: vehicle update failed', e);
        wait = e.retryMs || Math.min(300000, wait * Math.pow(2, transit.failures));
        if (transit.failures >= 2 || e.retryMs)
            transitShowStatus(e.retryMs ? 'MBTA rate limit: pausing updates' : 'MBTA live data unavailable');
    }
    transit.loading = false;
    if (transit.enabled)
        transit.timer = setTimeout(transitPoll, wait);
}

function transitShowStatus(text) {
    jQuery('#transit_status').text(text).show();
}

function transitUpdateVehicles(json) {
    const trips = {}, stops = {};
    for (const inc of (json.included || [])) {
        if (inc.type == 'trip') trips[inc.id] = inc.attributes;
        if (inc.type == 'stop') stops[inc.id] = inc.attributes;
    }

    const seen = new Set();
    const moves = [];
    const added = [];
    for (const v of json.data) {
        const a = v.attributes;
        if (a.latitude == null || a.longitude == null)
            continue;
        const rel = v.relationships || {};
        const routeId = rel.route && rel.route.data && rel.route.data.id;
        if (!routeId || !transit.routes[routeId])
            continue;
        const tripId = rel.trip && rel.trip.data && rel.trip.data.id;
        const stopId = rel.stop && rel.stop.data && rel.stop.data.id;
        const trip = tripId ? trips[tripId] : null;
        const stop = stopId ? stops[stopId] : null;
        const info = {
            route: routeId,
            label: a.label,
            bearing: a.bearing,
            status: a.current_status,
            dir: a.direction_id,
            speed: a.speed,
            occupancy: a.occupancy_status,
            updated: Date.parse(a.updated_at),
            headsign: trip ? trip.headsign : null,
            trainNo: trip ? trip.name : null,
            stop: stop ? stop.name : null,
        };
        const pos = ol.proj.fromLonLat([a.longitude, a.latitude]);
        seen.add(v.id);

        let entry = transit.vehicles[v.id];
        if (!entry) {
            const f = new ol.Feature(new ol.geom.Point(pos));
            f.setId(v.id);
            entry = transit.vehicles[v.id] = { feature: f, info: info };
            added.push(f);
        } else {
            const old = entry.info;
            entry.info = info;
            const from = entry.feature.getGeometry().getCoordinates();
            if (from[0] != pos[0] || from[1] != pos[1])
                moves.push({ f: entry.feature, from: from, to: pos });
            if (old.bearing != info.bearing || old.route != info.route)
                entry.feature.changed();
        }
    }
    for (const id in transit.vehicles) {
        if (!seen.has(id)) {
            transit.vehicleSource.removeFeature(transit.vehicles[id].feature);
            delete transit.vehicles[id];
            if (transit.selected == id)
                transitDeselect();
        }
    }
    if (added.length)
        transit.vehicleSource.addFeatures(added);
    transitAnimate(moves);
    if (transit.selected)
        transitRefreshCard();
}

// glide vehicles to their new position instead of jumping
function transitAnimate(moves) {
    if (transit.anim) {
        cancelAnimationFrame(transit.anim.raf);
        for (const m of transit.anim.moves)
            m.f.getGeometry().setCoordinates(m.to);
        transit.anim = null;
    }
    // long jumps (data gaps) and hidden tabs just snap
    const glide = [];
    for (const m of moves) {
        const dx = m.to[0] - m.from[0], dy = m.to[1] - m.from[1];
        if (document.hidden || dx * dx + dy * dy > 3000 * 3000)
            m.f.getGeometry().setCoordinates(m.to);
        else
            glide.push(m);
    }
    if (!glide.length)
        return;
    const duration = 1200;
    const start = performance.now();
    const anim = transit.anim = { moves: glide, raf: 0 };
    const step = function(now) {
        let t = Math.min(1, (now - start) / duration);
        t = t * (2 - t); // ease out
        for (const m of glide) {
            m.f.getGeometry().setCoordinates([
                m.from[0] + (m.to[0] - m.from[0]) * t,
                m.from[1] + (m.to[1] - m.from[1]) * t,
            ]);
        }
        if (t < 1 && transit.anim === anim)
            anim.raf = requestAnimationFrame(step);
        else if (transit.anim === anim)
            transit.anim = null;
    };
    anim.raf = requestAnimationFrame(step);
}

// ---------------------------------------------------------------------------
// selection and info card
// ---------------------------------------------------------------------------

// called from the map click handler when no aircraft was hit
function transitClick(evt) {
    if (!transit.enabled || !transit.vehicleLayer)
        return false;
    const coords = evt.map.getCoordinateFromPixel(evt.pixel);
    const f = transit.vehicleSource.getClosestFeatureToCoordinate(coords);
    if (!f)
        return false;
    const px = evt.map.getPixelFromCoordinate(f.getGeometry().getCoordinates());
    const tol = globalScale * (onMobile ? 26 : 16);
    const dx = px[0] - evt.pixel[0], dy = px[1] - evt.pixel[1];
    if (dx * dx + dy * dy > tol * tol)
        return false;
    transitSelect(f.getId());
    return true;
}

function transitSelect(id) {
    const prev = transit.selected;
    transit.selected = id;
    if (prev && transit.vehicles[prev])
        transit.vehicles[prev].feature.changed();
    if (transit.vehicles[id])
        transit.vehicles[id].feature.changed();
    transitRefreshCard();
    jQuery('#transit_card').show();
    clearInterval(transit.cardTimer);
    transit.cardTimer = setInterval(transitRefreshAge, 1000);
}

function transitDeselect() {
    const prev = transit.selected;
    transit.selected = null;
    if (prev && transit.vehicles[prev])
        transit.vehicles[prev].feature.changed();
    clearInterval(transit.cardTimer);
    transit.cardTimer = null;
    jQuery('#transit_card').hide();
}

const transitStatusText = {
    STOPPED_AT: 'Stopped at',
    INCOMING_AT: 'Arriving at',
    IN_TRANSIT_TO: 'Next stop',
};
const transitOccupancyText = {
    EMPTY: 'Empty',
    MANY_SEATS_AVAILABLE: 'Not crowded',
    FEW_SEATS_AVAILABLE: 'Some crowding',
    STANDING_ROOM_ONLY: 'Crowded',
    CRUSHED_STANDING_ROOM_ONLY: 'Very crowded',
    FULL: 'Full',
};

function transitEscape(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function transitRefreshCard() {
    const v = transit.vehicles[transit.selected];
    if (!v)
        return;
    const info = v.info;
    const route = transit.routes[info.route] || { c: '#888', tc: '#fff', n: info.route, t: 3, d: [] };

    const pill = jQuery('#transit_route');
    pill.text(route.t == 3 ? ('Bus ' + (route.s || route.n)) : route.n);
    pill.css({ background: route.c, color: route.tc });

    const dest = info.headsign || route.d[info.dir] || '';
    jQuery('#transit_dest').text(dest ? '→ ' + dest : '');

    let status = '';
    if (info.stop)
        status = (transitStatusText[info.status] || 'Near') + ' ' + info.stop;
    jQuery('#transit_stop').text(status);

    const bits = [];
    if (route.t == 2 && info.trainNo)
        bits.push('Train ' + info.trainNo);
    if (info.label)
        bits.push((route.t == 2 ? 'Car ' : (route.t == 4 ? '' : (route.t == 3 ? 'Bus ' : 'Car '))) + info.label);
    if (info.speed != null && info.speed > 0.5)
        bits.push(Math.round(info.speed * 2.23694) + ' mph');
    if (info.occupancy && transitOccupancyText[info.occupancy])
        bits.push(transitOccupancyText[info.occupancy]);
    jQuery('#transit_meta').html(bits.map(transitEscape).join(' &middot; '));
    transitRefreshAge();
}

function transitRefreshAge() {
    const v = transit.vehicles[transit.selected];
    if (!v)
        return;
    const age = Math.max(0, Math.round((Date.now() - v.info.updated) / 1000));
    let text;
    if (!isFinite(age)) text = '';
    else if (age < 60) text = 'updated ' + age + 's ago';
    else text = 'updated ' + Math.round(age / 60) + ' min ago';
    jQuery('#transit_age').text(text);
}
