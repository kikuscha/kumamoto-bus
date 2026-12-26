import { haversineMeters, roundCoord, simplifyPolyline } from './osmGeometry.mjs';

const VALHALLA_TRACE_URL = 'https://valhalla1.openstreetmap.de/trace_route';
const VALHALLA_ROUTE_URL = 'https://valhalla1.openstreetmap.de/route';

/** Decode Valhalla precision-6 encoded polyline into [lng, lat][] */
export function decodePolyline6(str) {
  let index = 0;
  let lat = 0;
  let lng = 0;
  const coords = [];

  while (index < str.length) {
    let b;
    let shift = 0;
    let result = 0;
    do {
      b = str.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lat += result & 1 ? ~(result >> 1) : result >> 1;

    shift = 0;
    result = 0;
    do {
      b = str.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lng += result & 1 ? ~(result >> 1) : result >> 1;

    coords.push([lng / 1e6, lat / 1e6]);
  }
  return coords;
}

/** Remove duplicate or ultra-close consecutive stop coords (< 20m) */
function cleanWaypoints(coords) {
  const out = [];
  for (const c of coords) {
    if (!out.length || haversineMeters(out[out.length - 1], c) >= 20) {
      out.push(c);
    }
  }
  if (out.length === 1 && coords.length >= 2) {
    out.push(coords[coords.length - 1]);
  }
  return out;
}

function extractLegsShape(json) {
  const legs = json?.trip?.legs || [];
  const merged = [];
  for (const leg of legs) {
    if (!leg.shape) continue;
    const pts = decodePolyline6(leg.shape);
    if (merged.length === 0) {
      merged.push(...pts);
    } else {
      for (let k = 1; k < pts.length; k++) merged.push(pts[k]);
    }
  }
  return merged;
}

function pointToPolylineDistMeters(pt, poly) {
  let best = Infinity;
  const latMid = (pt[1] * Math.PI) / 180;
  const cosLat = Math.cos(latMid);
  for (let i = 0; i < poly.length - 1; i++) {
    const ax = poly[i][0];
    const ay = poly[i][1];
    const bx = poly[i + 1][0];
    const by = poly[i + 1][1];
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    const t =
      lenSq > 0
        ? Math.max(0, Math.min(1, ((pt[0] - ax) * dx + (pt[1] - ay) * dy) / lenSq))
        : 0;
    const px = ax + t * dx;
    const py = ay + t * dy;
    const d = Math.hypot((pt[0] - px) * 111320 * cosLat, (pt[1] - py) * 110540);
    if (d < best) best = d;
  }
  return best;
}

/**
 * Validate that a Valhalla shape actually spans from the first stop to the last stop
 * and passes reasonably close to every intermediate stop (catches trace_route truncations).
 */
export function isShapeCoveringStops(shapeCoords, stopCoords) {
  if (!shapeCoords || shapeCoords.length < 2 || !stopCoords || stopCoords.length < 2) {
    return false;
  }
  const startGap = haversineMeters(stopCoords[0], shapeCoords[0]);
  const endGap = haversineMeters(
    stopCoords[stopCoords.length - 1],
    shapeCoords[shapeCoords.length - 1]
  );
  if (startGap > 350 || endGap > 350) return false;

  for (let i = 1; i < stopCoords.length - 1; i++) {
    if (pointToPolylineDistMeters(stopCoords[i], shapeCoords) > 450) {
      return false;
    }
  }
  return true;
}

/** Primary: Valhalla HMM Viterbi map-matcher (`trace_route` with `costing: 'bus'`) */
async function traceBusShape(coords) {
  const shape = coords.map(([lng, lat], idx) => ({
    lat,
    lon: lng,
    type: idx === 0 || idx === coords.length - 1 ? 'break' : 'via',
  }));

  const body = JSON.stringify({
    costing: 'bus',
    shape_match: 'map_snap',
    trace_options: {
      search_radius: 75,
      gps_accuracy: 25,
      breakage_distance: 25000,
      turn_penalty_factor: 200,
    },
    costing_options: {
      bus: {
        use_highways: 0.35,
        use_tolls: 0.0,
      },
    },
    shape,
  });

  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = await fetch(VALHALLA_TRACE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'KumamotoTransportation/1.0',
      },
      body,
      signal: AbortSignal.timeout(20000),
    });
    if (res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, 1200 * attempt));
      continue;
    }
    if (!res.ok) {
      // Do not retry 400 Bad Request — fall through to chunked /route
      return null;
    }
    const json = await res.json();
    const pts = extractLegsShape(json);
    if (pts.length >= 2) return pts;
    return null;
  }
  return null;
}

function bearingDeg(a, b) {
  const lat1 = (a[1] * Math.PI) / 180;
  const lat2 = (b[1] * Math.PI) / 180;
  const dLon = ((b[0] - a[0]) * Math.PI) / 180;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return Math.round(((Math.atan2(y, x) * 180) / Math.PI + 360) % 360);
}

function angleDiffDeg(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/**
 * Primary: Valhalla `/route` (`costing: 'bus'`) in chunks of <= 9 locations.
 * Uses `type: 'via'` for intermediate bus stops so genuine rural turnarounds
 * (e.g., Taniozaki, Ueki Onsen, Kitaguchibashi) and slightly off-axis highway stops
 * never trigger multi-kilometer `through` U-turn avoidance detours, while still
 * respecting OSM road hierarchy (arterials > residential alleys).
 */
async function routeChunkMax9(chunkCoords, startHeading = null, radius = 45, useHighways = 0.35) {
  const locations = chunkCoords.map(([lng, lat], idx) => {
    const loc = {
      lat,
      lon: lng,
      type: idx === 0 || idx === chunkCoords.length - 1 ? 'break' : 'via',
      radius,
    };
    if (idx === 0 && startHeading !== null) {
      loc.heading = startHeading;
      loc.heading_tolerance = 70;
    }
    return loc;
  });

  const body = JSON.stringify({
    costing: 'bus',
    costing_options: {
      bus: {
        use_highways: useHighways,
        use_tolls: 0.0,
        use_living_streets: 0.0,
        use_tracks: 0.0,
        alley_factor: 10.0,
        service_penalty: 150,
        maneuver_penalty: 20,
      },
    },
    locations,
  });

  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = await fetch(VALHALLA_ROUTE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'KumamotoTransportation/1.0',
      },
      body,
      signal: AbortSignal.timeout(18000),
    });
    if (res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, 1200 * attempt));
      continue;
    }
    if (!res.ok) return null;
    const json = await res.json();
    const pts = extractLegsShape(json);
    return pts.length >= 2 ? pts : null;
  }
  return null;
}

const REAL_ROTARY_RE = /駅|イオン|車庫|ターミナル|空港|産交|駐車場|営業所|病院|グランメッセ|佐俣の湯|研究センター|温泉/;

/**
 * Detect ALL non-overlapping false Valhalla `type: 'through'` periscope/lollipop
 * detour loops or side-street spikes in a polyline, sorted largest-first.
 */
function findAllLollipopLoops(pts) {
  if (!pts || pts.length < 4) return [];
  const cum = [0];
  for (let k = 1; k < pts.length; k++) {
    cum.push(cum[k - 1] + haversineMeters(pts[k - 1], pts[k]));
  }
  const loops = [];
  for (let i = 1; i < pts.length - 2; i++) {
    for (let j = i + 2; j < pts.length - 1; j++) {
      const loopLen = cum[j] - cum[i];
      if (loopLen < 75) continue;
      if (loopLen > 1200) break;
      const chord = haversineMeters(pts[i], pts[j]);
      if (chord <= 75 && loopLen >= Math.max(75, chord * 3.5)) {
        loops.push({ i, j, loopLen, chord });
        i = j;
        break;
      }
    }
  }
  return loops.sort((a, b) => b.loopLen - a.loopLen);
}

/**
 * Check every candidate loop in a chunk segment; if caused by a slightly misplaced
 * intermediate stop pin, re-route the chunk without that pin — ONLY accepting
 * the loop-free geometry if it still passes within 50m of the skipped stop!
 */
async function healChunkLollipops(slice, sliceNames, seg, startHeading, chunkCache) {
  let curSlice = slice;
  let curNames = sliceNames;
  let curSeg = seg;
  const rejectedCoords = new Set();

  for (let pass = 0; pass < 3; pass++) {
    const loops = findAllLollipopLoops(curSeg);
    if (!loops.length || curSlice.length <= 2) break;

    let healedThisPass = false;
    for (const loop of loops) {
      const midPt = curSeg[Math.floor((loop.i + loop.j) / 2)];
      const entryPt = curSeg[loop.i];
      let bestIdx = -1;
      let bestD = Infinity;
      for (let k = 1; k < curSlice.length - 1; k++) {
        const name = curNames?.[k] || '';
        if (REAL_ROTARY_RE.test(name)) continue;
        const coordKey = `${curSlice[k][0].toFixed(4)},${curSlice[k][1].toFixed(4)}`;
        if (rejectedCoords.has(coordKey)) continue;
        const d = Math.min(
          haversineMeters(curSlice[k], entryPt),
          haversineMeters(curSlice[k], midPt)
        );
        if (d < bestD) {
          bestD = d;
          bestIdx = k;
        }
      }

      if (bestIdx === -1 || bestD > 260) continue;

      const skippedCoord = curSlice[bestIdx];
      const skippedKey = `${skippedCoord[0].toFixed(4)},${skippedCoord[1].toFixed(4)}`;
      const nextSlice = curSlice.filter((_, idx) => idx !== bestIdx);
      const nextNames = curNames ? curNames.filter((_, idx) => idx !== bestIdx) : null;

      const headingBucket =
        startHeading !== null ? Math.round(startHeading / 15) * 15 : 'none';
      const healKey =
        nextSlice.map((c) => `${c[0].toFixed(4)},${c[1].toFixed(4)}`).join('|') +
        `@h${headingBucket}@via`;

      let healed = chunkCache ? chunkCache[healKey] : null;
      if (!healed) {
        try {
          healed = await routeChunkMax9(nextSlice, startHeading, 45);
          if (!healed && startHeading !== null) {
            healed = await routeChunkMax9(nextSlice, null, 45);
          }
          if (healed && chunkCache) {
            chunkCache[healKey] = simplifyPolyline(healed, 0.00003);
            healed = chunkCache[healKey];
          }
        } catch {
          healed = null;
        }
      }

      if (!healed || healed.length < 2) {
        rejectedCoords.add(skippedKey);
        continue;
      }

      // Safety guard: ONLY accept if loop-free road passes within 50m of skipped stop AND is actually shorter!
      const distToRoad = pointToPolylineDistMeters(skippedCoord, healed);
      let curLen = 0;
      for (let k = 1; k < curSeg.length; k++) curLen += haversineMeters(curSeg[k - 1], curSeg[k]);
      let healedLen = 0;
      for (let k = 1; k < healed.length; k++) healedLen += haversineMeters(healed[k - 1], healed[k]);
      const prevMaxLoop = loops[0].loopLen;
      const nextLoops = findAllLollipopLoops(healed);
      const nextMaxLoop = nextLoops.length ? nextLoops[0].loopLen : 0;
      if (
        distToRoad <= 50 &&
        healedLen < curLen - 20 &&
        (nextLoops.length < loops.length || nextMaxLoop < prevMaxLoop * 0.6)
      ) {
        curSlice = nextSlice;
        curNames = nextNames;
        curSeg = healed;
        healedThisPass = true;
        break;
      } else {
        rejectedCoords.add(skippedKey);
      }
    }

    if (!healedThisPass) break;
  }

  return curSeg;
}

/** Check if any single consecutive stop-to-stop leg inside a chunk detours >1.25x and >+70m */
function hasPerLegDetour(seg, slice) {
  if (!seg || seg.length < 2 || slice.length < 2) return true;
  const cum = [0];
  for (let i = 1; i < seg.length; i++) {
    cum.push(cum[i - 1] + haversineMeters(seg[i - 1], seg[i]));
  }
  let prevAlong = 0;
  let minIdx = 0;
  for (let s = 0; s < slice.length; s++) {
    const pt = slice[s];
    let bestD = Infinity;
    let bestAlong = prevAlong;
    let bestIdx = minIdx;
    for (let i = minIdx; i < seg.length; i++) {
      const d = haversineMeters(pt, seg[i]);
      if (d < bestD) {
        bestD = d;
        bestAlong = cum[i];
        bestIdx = i;
      }
    }
    if (s > 0) {
      const straight = haversineMeters(slice[s - 1], slice[s]);
      const actual = bestAlong - prevAlong;
      if (actual > straight * 1.25 && actual - straight > 70) {
        return true;
      }
    }
    prevAlong = bestAlong;
    minIdx = bestIdx;
  }
  return false;
}

/** Count unnecessary U-turn hairpins near non-reversing stops (e.g. backtracking 300m to a highway) */
function countUnnecessaryUTurns(seg, slice) {
  if (!seg || seg.length < 3) return 0;
  let count = 0;
  for (let i = 1; i < seg.length - 1; i++) {
    const d1 = haversineMeters(seg[i - 1], seg[i]);
    const d2 = haversineMeters(seg[i], seg[i + 1]);
    if (Math.min(d1, d2) > 25 && Math.max(d1, d2) > 100) {
      const v1x = seg[i][0] - seg[i - 1][0];
      const v1y = seg[i][1] - seg[i - 1][1];
      const v2x = seg[i + 1][0] - seg[i][0];
      const v2y = seg[i + 1][1] - seg[i][1];
      const mag = Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y);
      if (mag > 0 && (v1x * v2x + v1y * v2y) / mag < -0.92) {
        let isRealReversal = false;
        for (let s = 1; s < slice.length - 1; s++) {
          if (haversineMeters(slice[s], seg[i]) <= 150) {
            const b1 = bearingDeg(slice[s - 1], slice[s]);
            const b2 = bearingDeg(slice[s], slice[s + 1]);
            if (angleDiffDeg(b1, b2) > 120) {
              isRealReversal = true;
              break;
            }
          }
        }
        if (!isRealReversal) count++;
      }
    }
  }
  return count;
}

export async function routeBusWithValhalla(rawStopCoords, chunkCache = null, rawStopNames = null) {
  // Clean waypoints while keeping stop names aligned
  const clean = [];
  const cleanNames = [];
  for (let i = 0; i < rawStopCoords.length; i++) {
    const c = rawStopCoords[i];
    if (!clean.length || haversineMeters(clean[clean.length - 1], c) >= 20) {
      clean.push(c);
      cleanNames.push(rawStopNames ? rawStopNames[i] : '');
    }
  }
  if (clean.length === 1 && rawStopCoords.length >= 2) {
    clean.push(rawStopCoords[rawStopCoords.length - 1]);
    cleanNames.push(rawStopNames ? rawStopNames[rawStopNames.length - 1] : '');
  }
  if (clean.length < 2) return clean.map((c) => roundCoord(c));

  const MAX_CHUNK = 9;
  const full = [];

  for (let start = 0; start < clean.length - 1; start += MAX_CHUNK - 1) {
    const end = Math.min(clean.length, start + MAX_CHUNK);
    const slice = clean.slice(start, end);
    const sliceNames = cleanNames.slice(start, end);
    if (slice.length < 2) break;

    // Only constrain seam heading on straight multi-stop corridors (<= 25 deg turn AND >= 4 stops in chunk);
    // short tail chunks or curved roads route cleaner unconstrained with `type: 'via'`.
    let startHeading = null;
    if (start > 0 && start + 1 < clean.length && slice.length >= 4) {
      const bIn = bearingDeg(clean[start - 1], clean[start]);
      const bOut = bearingDeg(clean[start], clean[start + 1]);
      if (angleDiffDeg(bIn, bOut) <= 25) {
        startHeading = bIn;
      }
    }
    const headingBucket =
      startHeading !== null ? Math.round(startHeading / 15) * 15 : 'none';
    const baseKey =
      slice.map((c) => `${c[0].toFixed(4)},${c[1].toFixed(4)}`).join('|') +
      `@h${headingBucket}`;
    const viaKey = `${baseKey}@via`;

    let seg = chunkCache ? chunkCache[viaKey] : null;
    if (!seg && chunkCache && chunkCache[baseKey]) {
      const legacy = chunkCache[baseKey];
      // Only reuse legacy `through` chunks if EVERY single stop-to-stop leg is tight & loop-free
      if (!hasPerLegDetour(legacy, slice) && findAllLollipopLoops(legacy).length === 0) {
        seg = legacy;
      }
    }

    if (!seg) {
      try {
        seg = await routeChunkMax9(slice, startHeading, 45);
        // If heading-constrained seam fails (e.g. sharp turnaround right at seam), retry freely
        if (!seg && startHeading !== null) {
          seg = await routeChunkMax9(slice, null, 45);
        }
        // If still rejected (off-road rural terminal pin), widen snap radius
        if (!seg) {
          seg = await routeChunkMax9(slice, null, 110);
        }
        // Final fallback: trace_route for this chunk
        if (!seg) {
          const traced = await traceBusShape(slice);
          if (traced && isShapeCoveringStops(traced, slice)) {
            seg = traced;
          }
        }
      } catch {
        seg = null;
      }

      if (seg && chunkCache) {
        chunkCache[viaKey] = simplifyPolyline(seg, 0.00003);
        seg = chunkCache[viaKey];
      }
    }

    // Prevent unnecessary highway-backtrack U-turns (e.g. Memigaki backtracking 320m to Route 218)
    const segUTurns = seg ? countUnnecessaryUTurns(seg, slice) : 0;
    if (segUTurns > 0) {
      const noHwKey = `${baseKey}@via_lowhw`;
      let alt = chunkCache ? chunkCache[noHwKey] : null;
      if (!alt) {
        try {
          alt = await routeChunkMax9(slice, startHeading, 45, 0.05);
          if (!alt && startHeading !== null) {
            alt = await routeChunkMax9(slice, null, 45, 0.05);
          }
          if (alt && chunkCache) {
            chunkCache[noHwKey] = simplifyPolyline(alt, 0.00003);
            alt = chunkCache[noHwKey];
          }
        } catch {
          alt = null;
        }
      }
      if (alt && countUnnecessaryUTurns(alt, slice) < segUTurns) {
        seg = alt;
      }
    }

    // Automatically detect and heal any fake Y-fork / divided-road periscope lollipop loops
    if (seg && findAllLollipopLoops(seg).length > 0) {
      seg = await healChunkLollipops(slice, sliceNames, seg, startHeading, chunkCache);
    }

    const chosen = seg || slice;
    if (full.length === 0) full.push(...chosen);
    else for (let k = 1; k < chosen.length; k++) full.push(chosen[k]);
  }

  // Trim tiny out-and-back seam spikes (e.g. driving 40–80m into a side street at a chunk seam and reversing straight back)
  let trimmed = simplifyPolyline(full, 0.00003);
  for (let pass = 0; pass < 2; pass++) {
    const out = [];
    let i = 0;
    while (i < trimmed.length) {
      let skipped = false;
      if (i > 1 && i < trimmed.length - 3) {
        for (let span = 2; span <= Math.min(4, trimmed.length - 1 - i); span++) {
          const j = i + span;
          if (haversineMeters(trimmed[i], trimmed[j]) <= 12) {
            let spikeLen = 0;
            for (let k = i; k < j; k++) spikeLen += haversineMeters(trimmed[k], trimmed[k + 1]);
            if (spikeLen >= 35 && spikeLen <= 165) {
              out.push(trimmed[i]);
              i = j + 1;
              skipped = true;
              break;
            }
          }
        }
      }
      if (!skipped) {
        out.push(trimmed[i]);
        i++;
      }
    }
    trimmed = out;
  }

  return trimmed;
}
