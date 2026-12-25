import React, { useMemo, useState } from 'react';
import {
  Play,
  Pause,
  ChevronDown,
  ChevronUp,
  CheckCircle2,
  Compass,
  Search,
} from 'lucide-react';
import type {
  FilterState,
  ServiceDay,
  TransitCategory,
  TransitNetwork,
  ViewMode,
} from '../types/transit';
import { CATEGORY_META, SPEED_OPTIONS, VIEW_THEMES } from '../themes/viewThemes';
import { formatTimeHHMMSS } from '../engine/scheduleEngine';
import { TimelineSparkline } from './TimelineSparkline';

interface TransitHudProps {
  network: TransitNetwork;
  viewMode: ViewMode;
  serviceDay: ServiceDay;
  onChangeServiceDay: (day: ServiceDay) => void;
  timeSec: number;
  onScrubTime: (sec: number) => void;
  isPlaying: boolean;
  onTogglePlay: () => void;
  speed: number;
  onChangeSpeed: (speed: number) => void;
  filters: FilterState;
  onToggleFilter: (cat: TransitCategory) => void;
  hiddenRouteIds: Set<string>;
  onToggleRoute: (routeId: string) => void;
  onResetRoutes: () => void;
  onHideAllRoutes: () => void;
  countsByCategory: Record<TransitCategory, number>;
  countsByRoute: Record<string, number>;
  densityCurve: number[];
}

const SERVICE_DAYS: { id: ServiceDay; labelEn: string; labelJa: string }[] = [
  { id: 'weekday', labelEn: 'Weekday', labelJa: '平日' },
  { id: 'saturday', labelEn: 'Saturday', labelJa: '土曜' },
  { id: 'holiday', labelEn: 'Sun / Hol', labelJa: '休日' },
];

const CATEGORIES: TransitCategory[] = [
  'bus-airport',
  'bus-sanko',
  'bus-toshi',
  'bus-kuma',
  'bus-dentetsu',
];

export const TransitHud: React.FC<TransitHudProps> = ({
  network,
  viewMode,
  serviceDay,
  onChangeServiceDay,
  timeSec,
  onScrubTime,
  isPlaying,
  onTogglePlay,
  speed,
  onChangeSpeed,
  filters,
  onToggleFilter,
  hiddenRouteIds,
  onToggleRoute,
  onResetRoutes,
  onHideAllRoutes,
  countsByCategory,
  countsByRoute,
  densityCurve,
}) => {
  const [busDrawerOpen, setBusDrawerOpen] = useState(false);
  const [routeQuery, setRouteQuery] = useState('');
  const theme = VIEW_THEMES[viewMode];
  const totalActive = Object.values(countsByCategory).reduce((a, b) => a + b, 0);

  const allRoutes = useMemo(() => {
    const order: Record<TransitCategory, number> = {
      'bus-airport': 0,
      'bus-sanko': 1,
      'bus-toshi': 2,
      'bus-kuma': 3,
      'bus-dentetsu': 4,
    };
    return Object.values(network.routes).sort((a, b) => {
      if (a.category !== b.category) {
        return order[a.category] - order[b.category];
      }
      return a.code.localeCompare(b.code, 'ja', { numeric: true });
    });
  }, [network.routes]);

  const filteredRoutes = useMemo(() => {
    const q = routeQuery.trim().toLowerCase();
    if (!q) return allRoutes;
    return allRoutes.filter(
      (r) =>
        r.code.toLowerCase().includes(q) ||
        r.nameJa.toLowerCase().includes(q) ||
        r.operatorJa.toLowerCase().includes(q)
    );
  }, [allRoutes, routeQuery]);

  return (
    <div className={`hud-layer hud-mode--${viewMode}`}>
      {/* Top-Left Station & Filter Card */}
      <aside className={`station-card station-card--${viewMode}`}>
        <div className="station-stripe" aria-hidden="true">
          <span style={{ background: '#0072BC' }} />
          <span style={{ background: '#009E8B' }} />
        </div>

        <div className="station-card-body">
          <div className="station-codes-row">
            <span className="st-code st-code--blue">BT</span>
            <span className="st-code st-code--green">KUMAMOTO</span>
            {viewMode === 'topo3d' && (
              <span className="st-topo-tag">
                <Compass size={10} /> 3D
              </span>
            )}
            <span className="st-active-pill">{totalActive} active</span>
          </div>

          <h1 className="station-title">桜町バスターミナル</h1>
          <div className="station-subtitle">
            Sakuramachi Bus Terminal · Local &amp; Airport Buses
          </div>

          <div
            className="data-source-pill is-official"
            title={network.meta.sourceLabel}
          >
            <CheckCircle2 size={11} />
            <span>Official Kumamoto GTFS-JP</span>
          </div>

          <div className="station-divider" />

          {/* Operator & Airport Bus Category Toggles */}
          <div className="cat-list">
            {CATEGORIES.map((cat) => {
              const active = filters[cat];
              const color = theme.colors[cat].stroke;
              return (
                <button
                  key={cat}
                  className={`cat-chip ${active ? 'is-on' : 'is-off'}`}
                  onClick={() => onToggleFilter(cat)}
                >
                  <span
                    className="cat-swatch"
                    style={{ background: active ? color : '#CBD5E1' }}
                  />
                  <span className="cat-label">{CATEGORY_META[cat].short}</span>
                  <span className="cat-count">{countsByCategory[cat]}</span>
                </button>
              );
            })}
          </div>

          {/* Expandable Per-Route Bus Filter with Search */}
          <div className="bus-drawer-wrap">
            <button
              className="bus-drawer-toggle"
              onClick={() => setBusDrawerOpen((o) => !o)}
              aria-expanded={busDrawerOpen}
            >
              <span>
                Filter Routes ({allRoutes.length - hiddenRouteIds.size}/{allRoutes.length})
              </span>
              {busDrawerOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            </button>

            {busDrawerOpen && (
              <div className="bus-route-grid-wrap">
                <div className="bus-search-row">
                  <Search size={12} className="bus-search-icon" />
                  <input
                    type="text"
                    value={routeQuery}
                    onChange={(e) => setRouteQuery(e.target.value)}
                    placeholder="Filter e.g. AP, K4, C3, H1…"
                    className="bus-search-input"
                  />
                </div>
                <div className="bus-filter-actions">
                  <button
                    className="bus-action-btn"
                    onClick={onResetRoutes}
                    disabled={hiddenRouteIds.size === 0}
                  >
                    Show all
                  </button>
                  <button
                    className="bus-action-btn bus-action-btn--muted"
                    onClick={onHideAllRoutes}
                    disabled={hiddenRouteIds.size >= allRoutes.length}
                  >
                    Hide all
                  </button>
                </div>
                <div className="bus-route-grid">
                  {filteredRoutes.map((route) => {
                    const catEnabled = filters[route.category];
                    const routeOn = catEnabled && !hiddenRouteIds.has(route.id);
                    const color = theme.colors[route.category].stroke;
                    const activeCount = countsByRoute[route.id] ?? 0;
                    return (
                      <button
                        key={route.id}
                        className={`bus-pill-btn ${routeOn ? 'is-on' : 'is-off'}`}
                        onClick={() => onToggleRoute(route.id)}
                        title={`${route.nameJa} (${route.operatorJa})`}
                        style={
                          routeOn ? { borderColor: color, color } : undefined
                        }
                      >
                        <span className="bus-pill-code">{route.code}</span>
                        <span className="bus-pill-cnt">{activeCount}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      </aside>

      {/* Bottom Floating Timeline Deck */}
      <section className={`timeline-deck timeline-deck--${viewMode}`}>
        <div className="deck-top">
          <div className="day-seg" role="group" aria-label="Service Calendar">
            {SERVICE_DAYS.map((d) => (
              <button
                key={d.id}
                className={`day-btn ${serviceDay === d.id ? 'is-active' : ''}`}
                onClick={() => onChangeServiceDay(d.id)}
              >
                {d.labelEn} <span className="day-ja">{d.labelJa}</span>
              </button>
            ))}
          </div>

          <div className="clock-readout">{formatTimeHHMMSS(timeSec)}</div>

          <div className="speed-group" role="group" aria-label="Playback speed">
            {SPEED_OPTIONS.map((sp) => (
              <button
                key={sp}
                className={`speed-btn ${speed === sp ? 'is-active' : ''}`}
                onClick={() => onChangeSpeed(sp)}
              >
                {sp}×
              </button>
            ))}
          </div>
        </div>

        <div className="deck-bottom">
          <button
            className="play-btn"
            onClick={onTogglePlay}
            aria-label={isPlaying ? 'Pause' : 'Play'}
          >
            {isPlaying ? <Pause size={15} /> : <Play size={15} />}
          </button>

          <div className="scrubber-wrap">
            <TimelineSparkline
              density={densityCurve}
              timeSec={timeSec}
              viewMode={viewMode}
              height={18}
            />
            <input
              type="range"
              min={0}
              max={86400}
              step={15}
              value={Math.round(timeSec)}
              onChange={(e) => onScrubTime(Number(e.target.value))}
              className={`hud-slider hud-slider--${viewMode}`}
              aria-label="Simulation time"
            />
            <div className="timeline-ticks">
              <span>00:00</span>
              <span>04:00</span>
              <span>08:00</span>
              <span>12:00</span>
              <span>16:00</span>
              <span>20:00</span>
              <span>24:00</span>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
};
