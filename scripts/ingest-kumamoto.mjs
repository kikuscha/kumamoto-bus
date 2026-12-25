/**
 * Official Kumamoto Bus GTFS-JP Ingestion Pipeline (Sakuramachi Bus Terminal)
 *
 * Ingests all 4 official CC BY 4.0 Kumamoto bus GTFS-JP feeds from data/raw/:
 *   1. sankobus.zip              (九州産交バス・産交バス — incl. Kumamoto Airport Bus!)
 *   2. kumamoto-toshibus.zip     (熊本都市バス)
 *   3. kuma-bus.zip              (熊本バス)
 *   4. kumamotodentetsu-bus.zip  (熊本電鉄バス)
 *
 * Rules:
 *   - Include ALL buses that start at, terminate at, or pass through Sakuramachi Bus Terminal
 *   - Strictly exclude intercity highway & sightseeing express buses
 *   - Explicitly INCLUDE the local/limousine buses to Kumamoto Airport (阿蘇くまもと空港: AP-1/2/3, K4-2)
 *   - Use exact canonical non-holiday service dates for Weekday / Saturday / Sunday-Holiday
 *   - Route unique stop patterns along real Kumamoto streets via Valhalla `costing: 'bus'`
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { parse } from 'csv-parse/sync';
import {
  haversineMeters,
  loadGeometryCache,
  roundCoord,
  saveGeometryCache,
} from './lib/osmGeometry.mjs';
import { routeBusWithValhalla } from './lib/valhallaRouter.mjs';

const ROOT = process.cwd();
const RAW_DIR = path.join(ROOT, 'data', 'raw');
const CACHE_PATH = path.join(ROOT, 'data', 'cache', 'kumamoto-valhalla-cache.json');
const OUT_DIR = path.join(ROOT, 'public', 'data');

const SAKURAMACHI_COORD = [130.70354, 32.79982];

// Canonical normal operating dates (avoiding Dec 29–Jan 3 New Year special timetables)
const CANONICAL_DATES = {
  weekday: '20261209', // Normal Wednesday
  saturday: '20261212', // Normal Saturday
  holiday: '20261213', // Normal Sunday
};

const FEEDS = [
  {
    file: 'sankobus.zip',
    prefix: 'sanko',
    defaultCategory: 'bus-sanko',
    operatorJa: '九州産交バス',
    operatorEn: 'Kyushu Sanko Bus',
  },
  {
    file: 'kumamoto-toshibus.zip',
    prefix: 'toshi',
    defaultCategory: 'bus-toshi',
    operatorJa: '熊本都市バス',
    operatorEn: 'Kumamoto Toshi Bus',
  },
  {
    file: 'kuma-bus.zip',
    prefix: 'kuma',
    defaultCategory: 'bus-kuma',
    operatorJa: '熊本バス',
    operatorEn: 'Kumamoto Bus',
  },
  {
    file: 'kumamotodentetsu-bus.zip',
    prefix: 'dentetsu',
    defaultCategory: 'bus-dentetsu',
    operatorJa: '熊本電鉄バス',
    operatorEn: 'Kumamoto Dentetsu Bus',
  },
];

function toHalfWidth(str) {
  return String(str || '')
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[Ａ-Ｚａ-ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/－/g, '-')
    .replace(/\u3000/g, ' ')
    .trim();
}

function parseGtfsTimeSec(raw) {
  if (!raw) return null;
  const parts = String(raw).trim().split(':').map(Number);
  if (parts.length < 2 || parts.some(Number.isNaN)) return null;
  return parts[0] * 3600 + parts[1] * 60 + (parts[2] || 0);
}

async function readCsvFromZip(zip, name) {
  const f = zip.file(name);
  if (!f) return [];
  const txt = (await f.async('string')).replace(/^\uFEFF/, '');
  if (!txt.trim()) return [];
  return parse(txt, {
    columns: true,
    skip_empty_lines: true,
    relax_column_count: true,
    trim: true,
  });
}

function getActiveServiceIdsOnDate(calendar, calDates, yyyymmdd) {
  const y = Number(yyyymmdd.slice(0, 4));
  const m = Number(yyyymmdd.slice(4, 6)) - 1;
  const d = Number(yyyymmdd.slice(6, 8));
  const dowNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const dowCol = dowNames[new Date(Date.UTC(y, m, d)).getUTCDay()];

  const active = new Set();
  for (const row of calendar) {
    if (row.start_date <= yyyymmdd && yyyymmdd <= row.end_date && row[dowCol] === '1') {
      active.add(row.service_id);
    }
  }
  for (const row of calDates) {
    if (row.date !== yyyymmdd) continue;
    if (row.exception_type === '1') active.add(row.service_id);
    else if (row.exception_type === '2') active.delete(row.service_id);
  }
  return active;
}

function classifyKumamotoRoute(route, defaultCategory) {
  const shortName = toHalfWidth(route.route_short_name || '');
  const longName = toHalfWidth(route.route_long_name || '');
  const full = `${shortName} ${longName}`;

  // Intercity express / highway / sightseeing expressway routes to EXCLUDE
  const isIntercityOutOfMetro =
    /福岡|博多|天神|長崎|宮崎|鹿児島|大分|延岡|佐世保|神戸|大阪|京都|別府|由布院|黒川|高千穂|高森|阿蘇山上|本渡|天草|リゾラテラス|ひのくに|なんぷう|きりしま|りんどう|やまびこ|あまくさ|たかちほ|九州横断|フェニックス|高速道路|高速バス|特急|^TM[：:]|^AM[：:]|^AS[：:]/i.test(
      full
    );

  // Kumamoto Airport local / limousine bus (EXPLICITLY INCLUDED per user request!)
  const isKumamotoAirport =
    !isIntercityOutOfMetro &&
    /阿蘇くまもと空港|空港リムジン|\bAP-\d|\bK4-2\b/i.test(full);

  if (isKumamotoAirport) {
    return { exclude: false, category: 'bus-airport' };
  }
  if (isIntercityOutOfMetro) {
    return { exclude: true, category: null };
  }
  return { exclude: false, category: defaultCategory };
}

function extractRouteCode(route) {
  const raw = toHalfWidth(route.route_short_name || route.route_long_name || '');
  // Match Kumamoto standard line codes like A1-1, K4-2, AP-1, O1-0, W2-1, 環1, SS, LK
  const m = raw.match(/^([A-Z]{1,2}\d+(?:-\d+)?|環\d+|まちなか|SS|LK)/i);
  if (m) return m[1].toUpperCase();
  const parts = raw.split(/[：:]/);
  const beforeColon = parts[0].trim();
  if (beforeColon && beforeColon !== '-' && beforeColon !== '－' && beforeColon.length <= 8) {
    return beforeColon;
  }
  const rest = (parts.slice(1).join(' ') || raw).trim();
  if (rest.includes('国立病院')) return '国立病';
  if (rest.includes('→')) {
    const firstStop = rest.split('→')[0].replace(/前$/, '').trim();
    if (firstStop) return firstStop.slice(0, 4);
  }
  return route.route_id.replace(/_+$/, '').slice(0, 6);
}

function computeCumDist(coords) {
  const cum = [0];
  let total = 0;
  for (let i = 1; i < coords.length; i++) {
    total += haversineMeters(coords[i - 1], coords[i]);
    cum.push(total);
  }
  return { cum, total };
}

function projectStopsMonotonic(stopCoords, shapeCoords) {
  const { cum, total } = computeCumDist(shapeCoords);
  const dists = [];
  let minSegIdx = 0;

  for (let s = 0; s < stopCoords.length; s++) {
    const pt = stopCoords[s];
    const isLast = s === stopCoords.length - 1;
    const searchStart = isLast
      ? Math.max(minSegIdx, Math.floor(shapeCoords.length * 0.5))
      : minSegIdx;

    let bestSq = Infinity;
    let bestAlong = dists.length ? dists[dists.length - 1] : 0;
    let bestSeg = searchStart;

    for (let i = searchStart; i < shapeCoords.length - 1; i++) {
      const [ax, ay] = shapeCoords[i];
      const [bx, by] = shapeCoords[i + 1];
      const dx = bx - ax;
      const dy = by - ay;
      const lenSq = dx * dx + dy * dy;
      const t =
        lenSq > 0
          ? Math.max(0, Math.min(1, ((pt[0] - ax) * dx + (pt[1] - ay) * dy) / lenSq))
          : 0;
      const px = ax + t * dx;
      const py = ay + t * dy;
      const dSq = (pt[0] - px) ** 2 + (pt[1] - py) ** 2;
      if (dSq < bestSq) {
        bestSq = dSq;
        bestAlong = cum[i] + t * (cum[i + 1] - cum[i]);
        bestSeg = i;
      }
    }

    const prev = dists.length ? dists[dists.length - 1] : 0;
    const clamped = Math.max(prev, Math.min(total, bestAlong));
    dists.push(Math.round(clamped));
    minSegIdx = bestSeg;
  }

  return dists;
}

async function batchPromises(items, concurrency, delayMs, fn) {
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const cur = idx++;
      await fn(items[cur], cur);
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, worker)
  );
}

async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });
  const valhallaCache = await loadGeometryCache(CACHE_PATH);

  const stopsOut = {};
  const shapesOut = {};
  const routesOut = {};
  const tripsOut = { weekday: [], saturday: [], holiday: [] };

  // Collect all unique stop-sequence patterns first so we batch-route them once via Valhalla
  const uniquePatterns = new Map(); // sig -> { sig, coords, shapeId }
  const pendingTrips = [];

  let minLng = Infinity;
  let minLat = Infinity;
  let maxLng = -Infinity;
  let maxLat = -Infinity;

  function extendBounds(coords) {
    for (const [lng, lat] of coords) {
      if (lng < minLng) minLng = lng;
      if (lat < minLat) minLat = lat;
      if (lng > maxLng) maxLng = lng;
      if (lat > maxLat) maxLat = lat;
    }
  }

  function registerStop({ id, nameJa, coord, isHub, category, routeId }) {
    if (!stopsOut[id]) {
      stopsOut[id] = {
        id,
        nameJa,
        nameEn: isHub ? 'Sakuramachi Bus Terminal' : nameJa,
        code: isHub ? 'BT' : undefined,
        coord: roundCoord(coord),
        isHub: Boolean(isHub),
        categories: [],
        routeIds: [],
      };
    }
    if (isHub) stopsOut[id].isHub = true;
    if (!stopsOut[id].categories.includes(category)) {
      stopsOut[id].categories.push(category);
    }
    if (!stopsOut[id].routeIds.includes(routeId)) {
      stopsOut[id].routeIds.push(routeId);
    }
  }

  for (const feed of FEEDS) {
    console.log(`\nParsing ${feed.file} (${feed.operatorJa})...`);
    const buf = await fs.readFile(path.join(RAW_DIR, feed.file));
    const zip = await JSZip.loadAsync(buf);

    const [stops, routes, trips, stopTimes, calendar, calDates] = await Promise.all([
      readCsvFromZip(zip, 'stops.txt'),
      readCsvFromZip(zip, 'routes.txt'),
      readCsvFromZip(zip, 'trips.txt'),
      readCsvFromZip(zip, 'stop_times.txt'),
      readCsvFromZip(zip, 'calendar.txt'),
      readCsvFromZip(zip, 'calendar_dates.txt'),
    ]);

    const stopById = new Map(stops.map((s) => [s.stop_id, s]));
    const sakuraStopIds = new Set(
      stops
        .filter((s) => /桜町バスターミナル|桜町BT/.test(s.stop_name || ''))
        .map((s) => s.stop_id)
    );

    const stByTrip = new Map();
    const sakuraTripIds = new Set();
    for (const st of stopTimes) {
      if (!stByTrip.has(st.trip_id)) stByTrip.set(st.trip_id, []);
      stByTrip.get(st.trip_id).push(st);
      if (sakuraStopIds.has(st.stop_id)) sakuraTripIds.add(st.trip_id);
    }

    const routeById = new Map(routes.map((r) => [r.route_id, r]));

    // Active service IDs for each of our 3 canonical dates
    const activeByDay = {
      weekday: getActiveServiceIdsOnDate(calendar, calDates, CANONICAL_DATES.weekday),
      saturday: getActiveServiceIdsOnDate(calendar, calDates, CANONICAL_DATES.saturday),
      holiday: getActiveServiceIdsOnDate(calendar, calDates, CANONICAL_DATES.holiday),
    };

    let feedKept = 0;
    let feedExcludedHighway = 0;

    for (const trip of trips) {
      if (!sakuraTripIds.has(trip.trip_id)) continue;

      const activeDays = [];
      for (const day of ['weekday', 'saturday', 'holiday']) {
        if (activeByDay[day].has(trip.service_id)) activeDays.push(day);
      }
      if (!activeDays.length) continue;

      const route = routeById.get(trip.route_id);
      if (!route) continue;

      const { exclude, category } = classifyKumamotoRoute(route, feed.defaultCategory);
      if (exclude) {
        feedExcludedHighway++;
        continue;
      }

      const seq = (stByTrip.get(trip.trip_id) || [])
        .slice()
        .sort((a, b) => Number(a.stop_sequence) - Number(b.stop_sequence));
      if (seq.length < 2) continue;

      const routeCode = extractRouteCode(route);
      const routeId = `${category}:${routeCode}`;

      // Build ordered stop entries
      const stopEntries = [];
      for (const st of seq) {
        const sObj = stopById.get(st.stop_id);
        if (!sObj || !sObj.stop_lat || !sObj.stop_lon) continue;
        const isHub = sakuraStopIds.has(st.stop_id);
        const normId = isHub
          ? 'sakuramachi-bt'
          : `${feed.prefix}:${sObj.stop_id}`;
        const coord = isHub
          ? SAKURAMACHI_COORD
          : [Number(sObj.stop_lon), Number(sObj.stop_lat)];

        const arrSec =
          parseGtfsTimeSec(st.arrival_time) ?? parseGtfsTimeSec(st.departure_time);
        const depRaw =
          parseGtfsTimeSec(st.departure_time) ?? arrSec;
        if (arrSec === null || depRaw === null) continue;
        const depSec = depRaw <= arrSec ? arrSec + 18 : depRaw;

        registerStop({
          id: normId,
          nameJa: isHub ? '桜町バスターミナル' : toHalfWidth(sObj.stop_name),
          coord,
          isHub,
          category,
          routeId,
        });

        stopEntries.push({
          stopId: normId,
          coord,
          arrSec,
          depSec,
          headsign: st.stop_headsign || '',
        });
      }

      if (stopEntries.length < 2) continue;

      const patternSig = stopEntries
        .map((e) => `${e.coord[0].toFixed(4)},${e.coord[1].toFixed(4)}`)
        .join('|');

      if (!uniquePatterns.has(patternSig)) {
        const shapeId = `km-sh-${uniquePatterns.size + 1}`;
        uniquePatterns.set(patternSig, {
          sig: patternSig,
          shapeId,
          coords: stopEntries.map((e) => e.coord),
        });
      }
      const shapeId = uniquePatterns.get(patternSig).shapeId;

      if (!routesOut[routeId]) {
        routesOut[routeId] = {
          id: routeId,
          code: routeCode,
          nameJa: toHalfWidth(route.route_long_name || routeCode),
          nameEn: `${feed.operatorEn} ${routeCode}`,
          operatorJa:
            category === 'bus-airport' ? '九州産交バス（空港線）' : feed.operatorJa,
          operatorEn:
            category === 'bus-airport' ? 'Kumamoto Airport Bus' : feed.operatorEn,
          category,
          shapeIds: [],
          coordinates: [],
          headsignForwardJa: '',
          headsignForwardEn: '',
          headsignReverseJa: '',
          headsignReverseEn: '',
          bidirectional: true,
        };
      }
      if (!routesOut[routeId].shapeIds.includes(shapeId)) {
        routesOut[routeId].shapeIds.push(shapeId);
      }

      const terminalName =
        stopsOut[stopEntries[stopEntries.length - 1].stopId]?.nameJa || routeCode;
      const headsignJa =
        toHalfWidth(trip.trip_headsign || stopEntries[0].headsign) ||
        `${terminalName} 行`;

      pendingTrips.push({
        tripId: `${feed.prefix}:${trip.trip_id}`,
        routeId,
        shapeId,
        patternSig,
        activeDays,
        headsignJa,
        stopEntries,
      });
      feedKept++;
    }

    console.log(
      `  ✓ Kept ${feedKept} Sakuramachi trips (excluded ${feedExcludedHighway} intercity highway trips)`
    );
  }

  // Route every unique stop-sequence pattern along real Kumamoto streets via Valhalla (cached!)
  const patternList = [...uniquePatterns.values()];
  const uncachedCount = patternList.filter((p) => !valhallaCache[p.sig]).length;
  console.log(
    `\nRouting ${patternList.length} unique Kumamoto bus patterns via Valhalla costing:bus (${uncachedCount} uncached)...`
  );

  let routedNow = 0;
  await batchPromises(patternList, 3, 120, async (pat) => {
    if (!valhallaCache[pat.sig]) {
      valhallaCache[pat.sig] = await routeBusWithValhalla(pat.coords);
      routedNow++;
      if (routedNow % 25 === 0 || routedNow === uncachedCount) {
        console.log(`  [Valhalla] ${routedNow}/${uncachedCount} patterns routed...`);
        // Checkpoint cache periodically
        await saveGeometryCache(CACHE_PATH, valhallaCache);
      }
    }
    shapesOut[pat.shapeId] = valhallaCache[pat.sig];
    extendBounds(shapesOut[pat.shapeId]);
  });

  await saveGeometryCache(CACHE_PATH, valhallaCache);

  // Set fallback primary coordinates on each route
  for (const r of Object.values(routesOut)) {
    if (r.shapeIds.length > 0) {
      r.coordinates = shapesOut[r.shapeIds[0]] || [];
    }
  }

  // Project trip stops monotonically onto their exact Valhalla street shapes
  const stopDistMemo = new Map();
  for (const pt of pendingTrips) {
    let dists = stopDistMemo.get(pt.patternSig);
    if (!dists) {
      dists = projectStopsMonotonic(
        pt.stopEntries.map((e) => e.coord),
        shapesOut[pt.shapeId]
      );
      stopDistMemo.set(pt.patternSig, dists);
    }

    const compactStops = [];
    let lastTime = 0;
    for (let i = 0; i < pt.stopEntries.length; i++) {
      const e = pt.stopEntries[i];
      let arr = e.arrSec;
      let dep = e.depSec;
      if (arr < lastTime) arr = lastTime + 10;
      if (dep <= arr) dep = arr + 15;
      lastTime = dep;
      compactStops.push([e.stopId, arr, dep, dists[i]]);
    }

    for (const day of pt.activeDays) {
      tripsOut[day].push({
        id: `${pt.tripId}:${day}`,
        routeId: pt.routeId,
        shapeId: pt.shapeId,
        dir: 0,
        headsignJa: pt.headsignJa,
        headsignEn: pt.headsignJa,
        stops: compactStops,
      });
    }
  }

  const networkJson = {
    meta: {
      source: 'gtfs-jp',
      sourceLabel:
        'Official Kumamoto Bus GTFS-JP (CC BY 4.0) · Valhalla Street Geometry',
      generatedAt: new Date().toISOString(),
      hubName: 'Sakuramachi Bus Terminal (桜町バスターミナル)',
      excludedPatterns: ['Intercity Highway / Express Buses (高速・特急)'],
      includedSpecial: ['Kumamoto Airport Bus (阿蘇くまもと空港 AP-1/2/3, K4-2)'],
      operators: [
        '九州産交バス (Kyushu Sanko Bus)',
        '熊本都市バス (Kumamoto Toshi Bus)',
        '熊本バス (Kumamoto Bus)',
        '熊本電鉄バス (Kumamoto Dentetsu Bus)',
      ],
    },
    hubCoord: SAKURAMACHI_COORD,
    bounds: [roundCoord([minLng, minLat]), roundCoord([maxLng, maxLat])],
    stops: stopsOut,
    shapes: shapesOut,
    routes: routesOut,
  };

  await fs.writeFile(
    path.join(OUT_DIR, 'network.json'),
    JSON.stringify(networkJson),
    'utf8'
  );

  for (const day of ['weekday', 'saturday', 'holiday']) {
    await fs.writeFile(
      path.join(OUT_DIR, `trips-${day}.json`),
      JSON.stringify({
        serviceDay: day,
        tripCount: tripsOut[day].length,
        trips: tripsOut[day],
      }),
      'utf8'
    );
  }

  console.log('\n================================================');
  console.log('✓ KUMAMOTO SAKURAMACHI GTFS-JP INGESTION COMPLETE');
  console.log(`  Routes:          ${Object.keys(routesOut).length}`);
  console.log(`  Unique shapes:   ${Object.keys(shapesOut).length}`);
  console.log(`  Stops:           ${Object.keys(stopsOut).length}`);
  console.log(`  Weekday trips:   ${tripsOut.weekday.length}`);
  console.log(`  Saturday trips:  ${tripsOut.saturday.length}`);
  console.log(`  Holiday trips:   ${tripsOut.holiday.length}`);
  console.log(`  Bounds:          ${JSON.stringify(networkJson.bounds)}`);
  console.log('================================================\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
