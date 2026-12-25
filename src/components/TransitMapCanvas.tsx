import React, { useEffect, useRef } from 'react';
import * as maplibregl from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';
import type {
  ActiveVehicle,
  FilterState,
  SelectedEntity,
  Stop,
  StopPulse,
  TransitNetwork,
  ViewMode,
} from '../types/transit';
import { VIEW_THEMES } from '../themes/viewThemes';

// Bundle MapLibre v6 Web Worker cleanly for GitHub Pages production builds
maplibregl.setWorkerUrl(maplibreWorkerUrl);

interface TransitMapCanvasProps {
  network: TransitNetwork;
  viewMode: ViewMode;
  filters: FilterState;
  hiddenRouteIds: Set<string>;
  vehiclesRef: React.MutableRefObject<ActiveVehicle[]>;
  stopPulsesRef: React.MutableRefObject<Map<string, StopPulse>>;
  selectedEntity: SelectedEntity;
  onSelectEntity: (entity: SelectedEntity) => void;
  cameraCommand: { type: 'fit' | 'hub' | 'orbit'; seq: number } | null;
}

function getCategoryOrder(cat: string): number {
  if (cat === 'bus-dentetsu') return 1;
  if (cat === 'bus-kuma') return 2;
  if (cat === 'bus-toshi') return 3;
  if (cat === 'bus-sanko') return 4;
  return 5; // bus-airport on top
}

const MAJOR_LANDMARK_REGEX = /^(熊本駅前|阿蘇くまもと空港|水道町|通町筋|県庁前|健軍電停|光の森産交|菊池温泉|山鹿バスセンター|松橋産交|宇土駅前)$/;

export const TransitMapCanvas: React.FC<TransitMapCanvasProps> = ({
  network,
  viewMode,
  filters,
  hiddenRouteIds,
  vehiclesRef,
  stopPulsesRef,
  selectedEntity,
  onSelectEntity,
  cameraCommand,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const hoveredIdRef = useRef<string | null>(null);

  const viewModeRef = useRef(viewMode);
  const filtersRef = useRef(filters);
  const hiddenRoutesRef = useRef(hiddenRouteIds);
  const selectedRef = useRef(selectedEntity);
  viewModeRef.current = viewMode;
  filtersRef.current = filters;
  hiddenRoutesRef.current = hiddenRouteIds;
  selectedRef.current = selectedEntity;

  const enhanceMapStyle = (map: maplibregl.Map, mode: ViewMode) => {
    const style = map.getStyle();
    if (!style || !style.layers) return;

    if (mode === 'topo3d') {
      for (const layer of style.layers) {
        if (layer.type === 'background') {
          try {
            map.setPaintProperty(layer.id, 'background-color', '#ECE8E0');
          } catch {
            // ignore
          }
        }
      }

      try {
        map.setLight({
          anchor: 'viewport',
          color: '#FFF7E8',
          intensity: 0.45,
          position: [1.35, 130, 42],
        });
      } catch {
        // ignore
      }

      const sources = style.sources || {};
      const vectorSourceKey = Object.keys(sources).find((k) => {
        const src = sources[k];
        return src && src.type === 'vector';
      });

      if (vectorSourceKey && !map.getLayer('km-3d-buildings')) {
        const labelLayerId = style.layers.find(
          (l: maplibregl.LayerSpecification) =>
            l.type === 'symbol' && l.layout && 'text-field' in l.layout
        )?.id;

        try {
          map.addLayer(
            {
              id: 'km-3d-buildings',
              source: vectorSourceKey,
              'source-layer': 'building',
              type: 'fill-extrusion',
              minzoom: 12.2,
              paint: {
                'fill-extrusion-color': [
                  'interpolate',
                  ['linear'],
                  ['coalesce', ['get', 'render_height'], 10],
                  0,
                  '#DFDAD0',
                  20,
                  '#CFC9BC',
                  50,
                  '#BCB5A6',
                ],
                'fill-extrusion-height': [
                  'interpolate',
                  ['linear'],
                  ['zoom'],
                  12.2,
                  0,
                  13.2,
                  ['coalesce', ['get', 'render_height'], 11],
                ],
                'fill-extrusion-base': [
                  'coalesce',
                  ['get', 'render_min_height'],
                  0,
                ],
                'fill-extrusion-opacity': 0.78,
              },
            },
            labelLayerId
          );
        } catch {
          // Graceful fallback if building layer absent
        }
      }
    }
  };

  const fitNetworkView = (
    map: maplibregl.Map,
    mode: ViewMode,
    duration = 800
  ) => {
    const padding = { top: 82, bottom: 146, left: 312, right: 56 };
    const cam = map.cameraForBounds(network.bounds, {
      padding,
      maxZoom: 12.5,
    });

    if (cam) {
      map.easeTo({
        center: cam.center,
        zoom: cam.zoom ?? 11.2,
        pitch: mode === 'topo3d' ? 50 : 0,
        bearing: mode === 'topo3d' ? -22 : 0,
        duration,
      });
    } else {
      map.easeTo({
        center: network.hubCoord,
        zoom: 11.5,
        pitch: mode === 'topo3d' ? 50 : 0,
        bearing: mode === 'topo3d' ? -22 : 0,
        duration,
      });
    }
  };

  const hitTestPoint = (x: number, y: number): SelectedEntity => {
    const map = mapRef.current;
    if (!map) return null;
    const liftOffset = viewModeRef.current === 'topo3d' ? 10 : 0;

    // 1. Check active vehicles
    let bestVeh: ActiveVehicle | null = null;
    let bestVehDist = 18;
    for (const v of vehiclesRef.current) {
      const p = map.project(v.coord);
      const d = Math.hypot(p.x - x, p.y - liftOffset - y);
      if (d < bestVehDist) {
        bestVehDist = d;
        bestVeh = v;
      }
    }
    if (bestVeh) {
      return { type: 'vehicle', tripId: bestVeh.tripId };
    }

    // 2. Check visible stops (prefer hub & landmark stops first)
    let bestStop: Stop | null = null;
    let bestStopDist = 16;
    for (const stop of Object.values(network.stops)) {
      const hasVisibleRoute = stop.routeIds.some((rid) => {
        const r = network.routes[rid];
        return r && filtersRef.current[r.category] && !hiddenRoutesRef.current.has(rid);
      });
      if (!hasVisibleRoute) continue;

      const p = map.project(stop.coord);
      const d = Math.hypot(p.x - x, p.y - y);
      if (d < bestStopDist) {
        bestStopDist = d;
        bestStop = stop;
      }
    }
    if (bestStop) {
      return { type: 'stop', stopId: bestStop.id };
    }

    return null;
  };

  useEffect(() => {
    if (!containerRef.current) return;
    const theme = VIEW_THEMES[viewMode];

    const map = new maplibregl.Map({
      container: containerRef.current,
      style: theme.mapStyleUrl,
      center: network.hubCoord,
      zoom: 11.8,
      pitch: theme.pitch,
      bearing: theme.bearing,
      canvasContextAttributes: { antialias: true },
      attributionControl: false,
    });

    map.addControl(
      new maplibregl.AttributionControl({
        compact: true,
        customAttribution:
          'Transit Data: 九州産交バス・熊本都市バス・熊本バス・熊本電鉄バス (GTFS-JP / CC BY 4.0)',
      }),
      'bottom-right'
    );

    map.on('style.load', () => {
      enhanceMapStyle(map, viewModeRef.current);
    });

    map.on('click', (e) => {
      const hit = hitTestPoint(e.point.x, e.point.y);
      onSelectEntity(hit);
    });

    map.on('mousemove', (e) => {
      const hit = hitTestPoint(e.point.x, e.point.y);
      const canvasEl = map.getCanvas();
      if (hit?.type === 'vehicle') {
        hoveredIdRef.current = `veh:${hit.tripId}`;
        canvasEl.style.cursor = 'pointer';
      } else if (hit?.type === 'stop') {
        hoveredIdRef.current = `stop:${hit.stopId}`;
        canvasEl.style.cursor = 'pointer';
      } else {
        hoveredIdRef.current = null;
        canvasEl.style.cursor = '';
      }
    });

    map.once('load', () => {
      map.resize();
      if (viewModeRef.current === 'topo3d') {
        map.jumpTo({
          center: network.hubCoord,
          zoom: 13.6,
          pitch: theme.pitch,
          bearing: theme.bearing,
        });
      } else {
        fitNetworkView(map, 'daylight', 0);
      }
    });

    mapRef.current = map;
    return () => {
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [network]);

  // Smooth transition between 2D Minimal Daylight and 3D Topographic Tilt
  const prevModeRef = useRef<ViewMode>(viewMode);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || prevModeRef.current === viewMode) return;
    prevModeRef.current = viewMode;

    const theme = VIEW_THEMES[viewMode];
    map.setStyle(theme.mapStyleUrl);

    if (viewMode === 'topo3d') {
      map.easeTo({
        center: network.hubCoord,
        zoom: 13.6,
        pitch: theme.pitch,
        bearing: theme.bearing,
        duration: 900,
      });
    } else {
      fitNetworkView(map, 'daylight', 850);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewMode, network]);

  // Camera action buttons
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !cameraCommand) return;
    const theme = VIEW_THEMES[viewModeRef.current];

    if (cameraCommand.type === 'fit') {
      fitNetworkView(map, viewModeRef.current, 800);
    } else if (cameraCommand.type === 'hub') {
      map.easeTo({
        center: network.hubCoord,
        zoom: viewModeRef.current === 'topo3d' ? 14.3 : 13.5,
        pitch: theme.pitch,
        bearing: theme.bearing,
        duration: 800,
      });
    } else if (cameraCommand.type === 'orbit') {
      map.easeTo({
        bearing: (map.getBearing() + 45) % 360,
        pitch: 58,
        duration: 850,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cameraCommand, network]);

  // 60fps synchronized Canvas2D overlay
  useEffect(() => {
    let rafId = 0;

    const renderFrame = (nowMs: number) => {
      const map = mapRef.current;
      const canvas = canvasRef.current;
      if (map && canvas) {
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = canvas.clientWidth;
        const h = canvas.clientHeight;
        if (w > 0 && h > 0) {
          if (
            canvas.width !== Math.round(w * dpr) ||
            canvas.height !== Math.round(h * dpr)
          ) {
            canvas.width = Math.round(w * dpr);
            canvas.height = Math.round(h * dpr);
          }

          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.save();
            ctx.scale(dpr, dpr);
            ctx.clearRect(0, 0, w, h);

            const mode = viewModeRef.current;
            const theme = VIEW_THEMES[mode];
            const activeFilters = filtersRef.current;
            const hiddenRoutes = hiddenRoutesRef.current;
            const zoom = map.getZoom();
            const zoomScale = Math.max(0.74, Math.min(1.36, (zoom - 9.8) / 3.0));
            const selected = selectedRef.current;
            const hoveredId = hoveredIdRef.current;

            // 1. Draw transit routes (deduplicated per shape+category; Airport Bus on top)
            const sortedRoutes = Object.values(network.routes).sort(
              (a, b) => getCategoryOrder(a.category) - getCategoryOrder(b.category)
            );
            const drawnShapeKeys = new Set<string>();

            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';

            for (const route of sortedRoutes) {
              if (!activeFilters[route.category] || hiddenRoutes.has(route.id)) {
                continue;
              }
              const isAirport = route.category === 'bus-airport';
              const palette = theme.colors[route.category];
              const shapeIds =
                route.shapeIds && route.shapeIds.length > 0 && network.shapes
                  ? route.shapeIds
                  : [route.id];

              const baseWidth =
                (isAirport ? theme.routeWidth.airport : theme.routeWidth.bus) *
                zoomScale;

              for (const sid of shapeIds) {
                const drawKey = `${route.category}:${sid}`;
                if (drawnShapeKeys.has(drawKey)) continue;
                drawnShapeKeys.add(drawKey);

                const coordList =
                  (network.shapes && network.shapes[sid]) || route.coordinates;
                if (!coordList || coordList.length < 2) continue;

                const pts = coordList.map((c) => map.project(c));

                const tracePath = () => {
                  ctx.beginPath();
                  ctx.moveTo(pts[0].x, pts[0].y);
                  for (let i = 1; i < pts.length; i++) {
                    ctx.lineTo(pts[i].x, pts[i].y);
                  }
                };

                if (mode === 'daylight') {
                  ctx.save();
                  if (isAirport) {
                    tracePath();
                    ctx.strokeStyle = '#FFFFFF';
                    ctx.globalAlpha = 0.92;
                    ctx.lineWidth = baseWidth + 2.4;
                    ctx.stroke();
                  }

                  tracePath();
                  ctx.strokeStyle = palette.stroke;
                  ctx.globalAlpha = isAirport
                    ? theme.routeOpacity.airport
                    : theme.routeOpacity.bus;
                  ctx.lineWidth = baseWidth;
                  ctx.stroke();
                  ctx.restore();
                } else {
                  ctx.save();
                  if (isAirport) {
                    ctx.beginPath();
                    ctx.moveTo(pts[0].x, pts[0].y + 2.5);
                    for (let i = 1; i < pts.length; i++) {
                      ctx.lineTo(pts[i].x, pts[i].y + 2.5);
                    }
                    ctx.strokeStyle = 'rgba(28, 34, 46, 0.16)';
                    ctx.lineWidth = baseWidth + 1.4;
                    ctx.stroke();
                  }

                  tracePath();
                  ctx.strokeStyle = palette.stroke;
                  ctx.globalAlpha = isAirport
                    ? theme.routeOpacity.airport
                    : theme.routeOpacity.bus;
                  ctx.lineWidth = baseWidth;
                  ctx.stroke();

                  if (isAirport) {
                    tracePath();
                    ctx.strokeStyle = '#FFFFFF';
                    ctx.globalAlpha = 0.32;
                    ctx.lineWidth = Math.max(1, baseWidth * 0.25);
                    ctx.stroke();
                  }
                  ctx.restore();
                }
              }
            }

            // 2. Draw stops, Sakuramachi hub, landmarks & arrival pulses
            const pulses = stopPulsesRef.current;
            const stops = Object.values(network.stops);
            const placedLabels: { x: number; y: number; w: number; h: number }[] = [];
            const seenLandmarkNames = new Set<string>();

            for (const stop of stops) {
              const hasVisibleRoute = stop.routeIds.some((rid) => {
                const r = network.routes[rid];
                return r && activeFilters[r.category] && !hiddenRoutes.has(rid);
              });
              if (!hasVisibleRoute) continue;

              const p = map.project(stop.coord);
              if (p.x < -30 || p.x > w + 30 || p.y < -30 || p.y > h + 30) continue;

              const isLandmark = MAJOR_LANDMARK_REGEX.test(stop.nameJa);
              const isSelectedStop =
                selected?.type === 'stop' && selected.stopId === stop.id;
              const isHoveredStop = hoveredId === `stop:${stop.id}`;
              const pulse = pulses.get(stop.id);

              if (pulse && (stop.isHub || isLandmark || zoom >= 12.2)) {
                const pColor = theme.colors[pulse.category].core;
                const radius =
                  (stop.isHub ? 14 : isLandmark ? 10 : 7.5) *
                  zoomScale *
                  (0.75 + pulse.intensity * 0.65);
                ctx.save();
                ctx.beginPath();
                ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
                ctx.strokeStyle = pColor;
                ctx.globalAlpha = pulse.intensity * 0.56;
                ctx.lineWidth = 1.8;
                ctx.stroke();
                ctx.restore();
              }

              // Sakuramachi Bus Terminal Hub Marker
              if (stop.isHub) {
                const breathe = 0.5 + 0.5 * Math.sin(nowMs / 750);
                ctx.save();
                if (mode === 'daylight') {
                  ctx.beginPath();
                  ctx.arc(p.x, p.y, 10.5 * zoomScale, 0, Math.PI * 2);
                  ctx.fillStyle = '#FFFFFF';
                  ctx.shadowColor = 'rgba(15, 23, 42, 0.24)';
                  ctx.shadowBlur = 9;
                  ctx.fill();
                  ctx.shadowBlur = 0;
                  ctx.strokeStyle = '#0F172A';
                  ctx.lineWidth = 2.6;
                  ctx.stroke();

                  ctx.beginPath();
                  ctx.arc(p.x, p.y, 4.2 * zoomScale, 0, Math.PI * 2);
                  ctx.fillStyle = '#0072BC';
                  ctx.fill();
                } else {
                  ctx.beginPath();
                  ctx.arc(p.x, p.y, (15 + breathe * 5) * zoomScale, 0, Math.PI * 2);
                  ctx.strokeStyle = 'rgba(15, 23, 42, 0.22)';
                  ctx.lineWidth = 1.5;
                  ctx.stroke();

                  ctx.beginPath();
                  ctx.arc(p.x, p.y, 9.5 * zoomScale, 0, Math.PI * 2);
                  ctx.fillStyle = '#1E293B';
                  ctx.fill();
                  ctx.strokeStyle = '#F8FAFC';
                  ctx.lineWidth = 2.4;
                  ctx.stroke();

                  ctx.beginPath();
                  ctx.arc(p.x, p.y, 3.8 * zoomScale, 0, Math.PI * 2);
                  ctx.fillStyle = '#F59E0B';
                  ctx.fill();
                }

                const label = '桜町バスターミナル · Sakuramachi BT';
                ctx.font = '600 11px "Inter", "Noto Sans JP", sans-serif';
                const textW = ctx.measureText(label).width;
                const pillX = p.x + 14 * zoomScale;
                const pillY = p.y - 11;
                const padX = 8;
                const pillH = 22;

                ctx.beginPath();
                ctx.roundRect(pillX, pillY, textW + padX * 2, pillH, 6);
                if (mode === 'daylight') {
                  ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
                  ctx.shadowColor = 'rgba(15, 23, 42, 0.14)';
                  ctx.shadowBlur = 10;
                  ctx.fill();
                  ctx.shadowBlur = 0;
                  ctx.strokeStyle = 'rgba(15, 23, 42, 0.14)';
                  ctx.lineWidth = 1;
                  ctx.stroke();
                  ctx.fillStyle = '#0F172A';
                } else {
                  ctx.fillStyle = 'rgba(22, 27, 36, 0.90)';
                  ctx.fill();
                  ctx.strokeStyle = 'rgba(245, 158, 11, 0.5)';
                  ctx.lineWidth = 1;
                  ctx.stroke();
                  ctx.fillStyle = '#F8FAFC';
                }
                ctx.textBaseline = 'middle';
                ctx.fillText(label, pillX + padX, pillY + pillH / 2);
                placedLabels.push({
                  x: pillX - 4,
                  y: pillY,
                  w: textW + padX * 2 + 8,
                  h: pillH + 4,
                });
                ctx.restore();
                continue;
              }

              // Unobtrusive bus stop dots (show major landmarks always, local stops when zoomed in >= 13.0)
              if (!isLandmark && !isSelectedStop && !isHoveredStop && zoom < 13.0) {
                continue;
              }
              const r =
                (isLandmark ? 3.8 : 2.1) *
                zoomScale *
                (isSelectedStop || isHoveredStop ? 1.5 : 1);

              ctx.save();
              ctx.globalAlpha = isLandmark || isSelectedStop || isHoveredStop ? 1 : 0.72;
              ctx.beginPath();
              ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
              ctx.fillStyle = '#FFFFFF';
              ctx.fill();
              ctx.strokeStyle = isSelectedStop
                ? mode === 'daylight'
                  ? '#0F172A'
                  : '#F59E0B'
                : isLandmark
                ? '#334155'
                : '#94A3B8';
              ctx.lineWidth = isLandmark ? 1.8 : 1.0;
              ctx.stroke();

              // Collision-checked landmark labels (deduplicated by name)
              if (isLandmark && !seenLandmarkNames.has(stop.nameJa)) {
                seenLandmarkNames.add(stop.nameJa);
                ctx.font = '600 10.5px "Inter", "Noto Sans JP", sans-serif';
                ctx.textBaseline = 'middle';
                const txt = stop.nameJa;
                const lx = p.x + r + 5;
                const ly = p.y;
                const lw = ctx.measureText(txt).width + 6;
                const lh = 13;
                const overlaps = placedLabels.some(
                  (b) =>
                    lx < b.x + b.w &&
                    lx + lw > b.x &&
                    ly - lh / 2 < b.y + b.h / 2 &&
                    ly + lh / 2 > b.y - b.h / 2
                );
                if (!overlaps) {
                  placedLabels.push({ x: lx, y: ly, w: lw, h: lh });
                  ctx.lineWidth = 2.8;
                  ctx.strokeStyle =
                    mode === 'daylight'
                      ? 'rgba(255,255,255,0.92)'
                      : 'rgba(236,232,224,0.90)';
                  ctx.strokeText(txt, lx, ly);
                  ctx.fillStyle = '#1E293B';
                  ctx.fillText(txt, lx, ly);
                }
              }
              ctx.restore();
            }

            // 3. Draw active moving & dwelling vehicles (Airport buses drawn on top)
            const vehicles = vehiclesRef.current;
            for (let i = 0; i < vehicles.length; i++) {
              const v = vehicles[i];
              const isAirport = v.category === 'bus-airport';
              const palette = theme.colors[v.category];
              const head = map.project(v.coord);
              if (
                head.x < -40 ||
                head.x > w + 40 ||
                head.y < -40 ||
                head.y > h + 40
              ) {
                continue;
              }

              const isSelected =
                selected?.type === 'vehicle' && selected.tripId === v.tripId;
              const isHovered = hoveredId === `veh:${v.tripId}`;

              if (mode === 'daylight') {
                // Minimal Daylight: crisp labeled pills with NO distracting long trailing wake
                ctx.save();
                ctx.globalAlpha = 1;
                const showBadge =
                  zoom >= 12.6 || isAirport || isSelected || isHovered;
                if (showBadge) {
                  const badgeTxt = v.routeCode;
                  ctx.font = `700 ${Math.round(
                    (isAirport ? 10 : 8.8) * Math.min(1.12, zoomScale)
                  )}px "Inter", "Noto Sans JP", sans-serif`;
                  const txtW = ctx.measureText(badgeTxt).width;
                  const pillW = Math.max(isAirport ? 22 : 18, txtW + 8);
                  const pillH = isAirport ? 18 : 15;

                  ctx.shadowColor = 'rgba(15, 23, 42, 0.20)';
                  ctx.shadowBlur = isSelected ? 9 : 3.5;
                  ctx.shadowOffsetY = 1;

                  ctx.beginPath();
                  ctx.roundRect(
                    head.x - pillW / 2,
                    head.y - pillH / 2,
                    pillW,
                    pillH,
                    pillH / 2
                  );
                  ctx.fillStyle = palette.stroke;
                  ctx.fill();
                  ctx.shadowBlur = 0;
                  ctx.shadowOffsetY = 0;

                  ctx.strokeStyle = isSelected ? '#0F172A' : '#FFFFFF';
                  ctx.lineWidth = isSelected ? 2.4 : 1.6;
                  ctx.stroke();

                  ctx.fillStyle = '#FFFFFF';
                  ctx.textAlign = 'center';
                  ctx.textBaseline = 'middle';
                  ctx.fillText(badgeTxt, head.x, head.y + 0.5);
                } else {
                  const r = 4.2 * zoomScale;
                  ctx.shadowColor = 'rgba(15, 23, 42, 0.16)';
                  ctx.shadowBlur = 3;
                  ctx.beginPath();
                  ctx.arc(head.x, head.y, r, 0, Math.PI * 2);
                  ctx.fillStyle = palette.stroke;
                  ctx.fill();
                  ctx.shadowBlur = 0;
                  ctx.strokeStyle = '#FFFFFF';
                  ctx.lineWidth = 1.4;
                  ctx.stroke();
                }
                ctx.restore();
              } else {
                // Topographic / 3D Tilt: ground shadow + short subtle ribbon + elevated 3D labeled pill
                ctx.save();
                const liftPx = (isAirport ? 12 : 9) * zoomScale;
                const trailPts = v.trail.map((c) => map.project(c));

                if (trailPts.length >= 2) {
                  const startIdx = Math.floor(trailPts.length * 0.45);
                  const count = trailPts.length - 1 - startIdx;
                  for (let t = startIdx; t < trailPts.length - 1; t++) {
                    const frac = (t - startIdx + 1) / Math.max(1, count);
                    ctx.beginPath();
                    ctx.moveTo(trailPts[t].x, trailPts[t].y);
                    ctx.lineTo(trailPts[t + 1].x, trailPts[t + 1].y);
                    ctx.strokeStyle = palette.core;
                    ctx.globalAlpha = frac * 0.48;
                    ctx.lineWidth = (isAirport ? 3.2 : 2.0) * zoomScale * frac;
                    ctx.lineCap = 'round';
                    ctx.stroke();
                  }
                }

                // Ground contact shadow ellipse
                ctx.globalAlpha = 0.28;
                ctx.fillStyle = '#0F172A';
                ctx.beginPath();
                ctx.ellipse(
                  head.x,
                  head.y + 1,
                  (isAirport ? 5.6 : 4.2) * zoomScale,
                  (isAirport ? 2.6 : 2.0) * zoomScale,
                  0,
                  0,
                  Math.PI * 2
                );
                ctx.fill();

                // Vertical elevation stem
                ctx.globalAlpha = 0.7;
                ctx.strokeStyle = palette.stroke;
                ctx.lineWidth = 1.4;
                ctx.beginPath();
                ctx.moveTo(head.x, head.y);
                ctx.lineTo(head.x, head.y - liftPx);
                ctx.stroke();

                const bx = head.x;
                const by = head.y - liftPx;
                const showBadge =
                  zoom >= 12.6 || isAirport || isSelected || isHovered;

                ctx.globalAlpha = 1;
                if (showBadge) {
                  const badgeTxt = v.routeCode;
                  ctx.font = `700 ${Math.round(
                    (isAirport ? 10 : 8.8) * Math.min(1.12, zoomScale)
                  )}px "Inter", "Noto Sans JP", sans-serif`;
                  const txtW = ctx.measureText(badgeTxt).width;
                  const pillW = Math.max(isAirport ? 22 : 18, txtW + 8);
                  const pillH = isAirport ? 18 : 15;

                  ctx.shadowColor = palette.glow;
                  ctx.shadowBlur = isSelected ? 12 : 6;

                  ctx.beginPath();
                  ctx.roundRect(
                    bx - pillW / 2,
                    by - pillH / 2,
                    pillW,
                    pillH,
                    pillH / 2
                  );
                  ctx.fillStyle = palette.stroke;
                  ctx.fill();
                  ctx.shadowBlur = 0;

                  ctx.strokeStyle = isSelected ? '#0F172A' : '#FFFFFF';
                  ctx.lineWidth = isSelected ? 2.4 : 1.6;
                  ctx.stroke();

                  ctx.fillStyle = '#FFFFFF';
                  ctx.textAlign = 'center';
                  ctx.textBaseline = 'middle';
                  ctx.fillText(badgeTxt, bx, by + 0.5);
                } else {
                  const r =
                    (isAirport ? 5.2 : 4.0) *
                    zoomScale *
                    (isSelected || isHovered ? 1.35 : 1);
                  ctx.shadowColor = palette.glow;
                  ctx.shadowBlur = 7;
                  ctx.beginPath();
                  ctx.arc(bx, by, r, 0, Math.PI * 2);
                  ctx.fillStyle = palette.core;
                  ctx.fill();
                  ctx.shadowBlur = 0;
                  ctx.strokeStyle = isSelected ? '#0F172A' : '#FFFFFF';
                  ctx.lineWidth = isSelected ? 2.4 : 1.6;
                  ctx.stroke();
                }
                ctx.restore();
              }
            }

            ctx.restore();
          }
        }
      }
      rafId = requestAnimationFrame(renderFrame);
    };

    rafId = requestAnimationFrame(renderFrame);
    return () => cancelAnimationFrame(rafId);
  }, [network, vehiclesRef, stopPulsesRef]);

  const theme = VIEW_THEMES[viewMode];

  return (
    <div className="map-stage" style={{ background: theme.canvasBgFallback }}>
      <div ref={containerRef} className="maplibre-container" />
      <canvas ref={canvasRef} className="transit-canvas-overlay" />
    </div>
  );
};
