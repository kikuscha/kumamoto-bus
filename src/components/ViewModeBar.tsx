import React from 'react';
import { Map as MapIcon, Box, Maximize2, Crosshair, RotateCw } from 'lucide-react';
import type { ViewMode } from '../types/transit';

interface ViewModeBarProps {
  viewMode: ViewMode;
  bearing: number;
  onChangeViewMode: (mode: ViewMode) => void;
  onFitExtent: () => void;
  onFocusHub: () => void;
  onOrbit3D: () => void;
  onResetNorth: () => void;
}

export const ViewModeBar: React.FC<ViewModeBarProps> = ({
  viewMode,
  bearing,
  onChangeViewMode,
  onFitExtent,
  onFocusHub,
  onOrbit3D,
  onResetNorth,
}) => {
  const normalizedBearing = ((bearing % 360) + 540) % 360 - 180;
  const isOffNorth = Math.abs(normalizedBearing) >= 1.5;

  return (
    <div className="topbar-wrap">
      <div className={`topbar topbar--${viewMode}`}>
        <div className="mode-toggle" role="tablist" aria-label="Map View Mode">
          <button
            role="tab"
            aria-selected={viewMode === 'daylight'}
            className={`mode-btn ${viewMode === 'daylight' ? 'is-active' : ''}`}
            onClick={() => onChangeViewMode('daylight')}
            title="Minimal Daylight 2D Transit Map (Press T to toggle)"
          >
            <MapIcon size={13} />
            <span>2D Daylight</span>
          </button>
          <button
            role="tab"
            aria-selected={viewMode === 'topo3d'}
            className={`mode-btn ${viewMode === 'topo3d' ? 'is-active' : ''}`}
            onClick={() => onChangeViewMode('topo3d')}
            title="Topographic 3D Tilt with Building Silhouettes (Press T to toggle)"
          >
            <Box size={13} />
            <span>3D Topographic</span>
          </button>
        </div>

        <div className="camera-actions">
          <button
            className="cam-btn"
            onClick={onFitExtent}
            title="Fit full Sakuramachi bus network extent"
          >
            <Maximize2 size={13} />
            <span>Full Extent</span>
          </button>
          <button
            className="cam-btn"
            onClick={onFocusHub}
            title="Zoom to Sakuramachi Bus Terminal"
          >
            <Crosshair size={13} />
            <span>Sakuramachi BT</span>
          </button>
          {viewMode === 'topo3d' && (
            <button
              className="cam-btn"
              onClick={onOrbit3D}
              title="Rotate 3D perspective 45°"
            >
              <RotateCw size={13} />
              <span>Orbit 3D</span>
            </button>
          )}
        </div>
      </div>

      <button
        type="button"
        className={`north-compass-btn north-compass-btn--${viewMode} ${isOffNorth ? 'is-rotated' : ''}`}
        onClick={onResetNorth}
        aria-label="Reset map orientation to North"
        title={
          isOffNorth
            ? `Reset to North-up (currently ${Math.round(normalizedBearing)}°)`
            : 'North-up (click to reset bearing)'
        }
      >
        <span
          className="north-compass-dial"
          style={{ transform: `rotate(${-bearing}deg)` }}
          aria-hidden="true"
        >
          <svg width="26" height="26" viewBox="0 0 26 26" fill="none">
            <text
              x="13"
              y="7.4"
              textAnchor="middle"
              fontSize="7"
              fontWeight="800"
              fontFamily="'Space Grotesk', 'Inter', sans-serif"
              fill="#DC2626"
            >
              N
            </text>
            <polygon points="13,9.2 16,15.4 13,14.1 10,15.4" fill="#DC2626" />
            <polygon
              points="13,22.4 10,15.8 13,17.1 16,15.8"
              fill="currentColor"
              opacity="0.34"
            />
          </svg>
        </span>
      </button>
    </div>
  );
};
