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
import { isShapeCoveringStops, routeBusWithValhalla } from './lib/valhallaRouter.mjs';

const ROOT = process.cwd();
const RAW_DIR = path.join(ROOT, 'data', 'raw');
const CACHE_PATH = path.join(ROOT, 'data', 'cache', 'kumamoto-valhalla-route-v2-cache.json');
const CHUNK_CACHE_PATH = path.join(ROOT, 'data', 'cache', 'kumamoto-valhalla-route-v2-chunks.json');
const OUT_DIR = path.join(ROOT, 'public', 'data');

const SAKURAMACHI_COORD = [130.70354, 32.79982];

// Known GTFS stop coordinate typos verified against Google Maps
const STOP_COORD_OVERRIDES = {
  // 鶴の原温泉 outbound pin was misplaced 100m west on a narrow side alley; snap to the actual main-road stop
  'dentetsu:100983_2': [130.72888, 32.8689],
  // 鶴の原北口 outbound pin sat 15m south on a side-street T-junction; snap onto the main east-west road
  'dentetsu:100984_2': [130.72614, 32.86943],
  // 城北校前 outbound pin sat inside the Y-fork onto the upper branch; snap onto the southeast 熊本大津線 fork
  'dentetsu:100773_1': [130.7293, 32.85106],
  // 中島（熊本市北区） outbound pin sat 12m north onto a residential side street; snap onto 熊本大津線
  'dentetsu:100778_1': [130.7455, 32.8554],
  // 河内阿蘇神社前 pins sat 25m west on a shrine frontage road; snap onto Route 501
  'sanko:101970_1': [130.59307, 32.82484],
  'sanko:101970_2': [130.59307, 32.82484],
  // 清田 inbound pin sat 30m east onto a narrow side alley; snap onto the main road matching outbound
  'sanko:102905_1': [130.60147, 32.82295],
  // 東部交流センター前 pin sits inside a one-way facility loop causing J3-3 inbound to loop 2.1km; snap to the main road junction
  'toshi:100645_1': [130.79646, 32.80744],
  // 高橋中間 inbound pin sat 10m north on a residential side street instead of 小島新町線
  'sanko:103021_1': [130.65604, 32.7861],
  // 西高校前 pin sat 12m north inside the school service driveway instead of the main road
  'sanko:103629_1': [130.64967, 32.78168],
  // 御領（熊本市南区） outbound pin sat north of a side junction off 国道266号旧道; match inbound pin
  'kuma:100236_2': [130.72658, 32.697],
  // 麻生田 outbound pin sat 7m NE onto an unclassified side-street stub off 熊本北バイパス; snap onto Bypass way 134841686
  'dentetsu:100805_1': [130.74245, 32.8472],
};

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

/**
 * Viterbi Dynamic Programming monotonic stop-to-shape projection.
 * Handles circular loops (L0-0, P0-0, SS), out-and-back routes (H1-1, W1-1),
 * and cul-de-sac dips (K4-2 Technopolis) without ever jumping ahead to a later pass.
 */
function projectStopsMonotonic(stopCoords, shapeCoords) {
  const S = stopCoords.length;
  const M = shapeCoords.length - 1;
  if (S === 0) return [];
  if (M <= 0) return new Array(S).fill(0);

  const { cum, total } = computeCumDist(shapeCoords);

  // Build candidate segment projections per stop (every local minimum + closest fallbacks)
  const candidates = [];
  for (let s = 0; s < S; s++) {
    const pt = stopCoords[s];
    const cosLat = Math.cos((pt[1] * Math.PI) / 180);
    const segProjs = new Array(M);

    for (let i = 0; i < M; i++) {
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
      const distM = Math.hypot((pt[0] - px) * 111320 * cosLat, (pt[1] - py) * 110540);
      const along = cum[i] + t * (cum[i + 1] - cum[i]);
      segProjs[i] = { seg: i, distM, along };
    }

    const picked = new Map();
    for (let i = 0; i < M; i++) {
      const d = segProjs[i].distM;
      const leftOk = i === 0 || d <= segProjs[i - 1].distM;
      const rightOk = i === M - 1 || d <= segProjs[i + 1].distM;
      if (leftOk && rightOk && d <= 450) {
        picked.set(i, segProjs[i]);
      }
    }

    // Always include top-6 closest segments as safety net
    const sorted = segProjs.slice().sort((a, b) => a.distM - b.distM);
    for (let k = 0; k < Math.min(6, sorted.length); k++) {
      picked.set(sorted[k].seg, sorted[k]);
    }
    if (s === 0) picked.set(0, segProjs[0]);
    if (s === S - 1) picked.set(M - 1, segProjs[M - 1]);

    // Keep candidates sorted by along-distance
    candidates.push([...picked.values()].sort((a, b) => a.along - b.along));
  }

  // Forward Viterbi DP
  const dp = candidates.map((cands) => new Float64Array(cands.length).fill(Infinity));
  const back = candidates.map((cands) => new Int32Array(cands.length).fill(-1));

  for (let c = 0; c < candidates[0].length; c++) {
    const cand = candidates[0][c];
    dp[0][c] = cand.distM * 3.0 + cand.along * 0.6;
  }

  for (let s = 1; s < S; s++) {
    const realStep = haversineMeters(stopCoords[s - 1], stopCoords[s]);
    const prevCands = candidates[s - 1];
    const curCands = candidates[s];

    for (let c = 0; c < curCands.length; c++) {
      const cur = curCands[c];
      let bestCost = Infinity;
      let bestPrev = -1;

      for (let p = 0; p < prevCands.length; p++) {
        if (!Number.isFinite(dp[s - 1][p])) continue;
        const prev = prevCands[p];
        if (cur.along < prev.along - 1e-3) continue;

        const deltaShape = Math.max(0, cur.along - prev.along);
        const stepErr = Math.abs(deltaShape - realStep * 1.15) * 0.4;
        const stuckPenalty =
          realStep > 60 && deltaShape < realStep * 0.45
            ? (realStep - deltaShape) * 3.0
            : 0;
        const jumpThreshold = Math.max(900, realStep * 3.5);
        const jumpPenalty =
          deltaShape > jumpThreshold ? (deltaShape - jumpThreshold) * 1.5 : 0;

        const cost = dp[s - 1][p] + cur.distM * 3.0 + stepErr + stuckPenalty + jumpPenalty;
        if (cost < bestCost) {
          bestCost = cost;
          bestPrev = p;
        }
      }

      if (bestPrev !== -1) {
        dp[s][c] = bestCost;
        back[s][c] = bestPrev;
      }
    }

    // Safety fallback if every candidate had cur.along < all prev.along (e.g. tiny jitter)
    if (dp[s].every((v) => !Number.isFinite(v))) {
      let bestPrev = 0;
      for (let p = 1; p < prevCands.length; p++) {
        if (dp[s - 1][p] < dp[s - 1][bestPrev]) bestPrev = p;
      }
      const lastIdx = curCands.length - 1;
      dp[s][lastIdx] = dp[s - 1][bestPrev] + 1000;
      back[s][lastIdx] = bestPrev;
    }
  }

  // Pick optimal terminal state (preferring end of shape)
  let bestEnd = 0;
  let bestEndScore = Infinity;
  const lastCands = candidates[S - 1];
  for (let c = 0; c < lastCands.length; c++) {
    const score = dp[S - 1][c] + (total - lastCands[c].along) * 0.6;
    if (score < bestEndScore) {
      bestEndScore = score;
      bestEnd = c;
    }
  }

  const dists = new Array(S);
  let idx = bestEnd;
  for (let s = S - 1; s >= 0; s--) {
    dists[s] = Math.round(Math.max(0, Math.min(total, candidates[s][idx].along)));
    idx = back[s][idx];
    if (idx < 0) idx = 0;
  }

  // Enforce strict non-decreasing monotonicity after rounding
  for (let s = 1; s < S; s++) {
    if (dists[s] < dists[s - 1]) dists[s] = dists[s - 1];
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
  const chunkCache = await loadGeometryCache(CHUNK_CACHE_PATH);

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
          : STOP_COORD_OVERRIDES[normId] || [Number(sObj.stop_lon), Number(sObj.stop_lat)];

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
          names: stopEntries.map((e) => stopsOut[e.stopId]?.nameJa || ''),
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

  // Route every unique stop-sequence pattern via Valhalla /route using chunk-level caching
  // (shared straight chunks reuse disk cache instantly; only new/corner chunks call Valhalla)
  const patternList = [...uniquePatterns.values()];
  const startChunks = Object.keys(chunkCache).length;
  console.log(
    `\nAssembling ${patternList.length} unique Kumamoto bus patterns via Valhalla /route (${startChunks} chunks already cached)...`
  );

  let assembled = 0;
  let lastSavedChunks = startChunks;
  await batchPromises(patternList, 4, 40, async (pat) => {
    const shape = await routeBusWithValhalla(pat.coords, chunkCache, pat.names);
    shapesOut[pat.shapeId] = shape;
    extendBounds(shape);
    assembled++;
    const curChunks = Object.keys(chunkCache).length;
    if (curChunks - lastSavedChunks >= 25 || assembled === patternList.length) {
      console.log(
        `  [Valhalla /route] ${assembled}/${patternList.length} patterns assembled (+${curChunks - startChunks} new chunks, ${curChunks} total)...`
      );
      lastSavedChunks = curChunks;
      await saveGeometryCache(CHUNK_CACHE_PATH, chunkCache);
    }
  });

  await saveGeometryCache(CHUNK_CACHE_PATH, chunkCache);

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
