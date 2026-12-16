import type { CSSProperties, MouseEvent as ReactMouseEvent } from "react";
import { cn } from "@detter/ui";
import type {
  MotionLabelPlacement,
  MotionStopMarkerView,
  MotionTrajectoryView,
  PlaneMotionScene,
  PxPoint,
  VectorDragModel,
} from "./motion-view";
import { MOTION_HIT_MIN_LENGTH_PX } from "./motion-view";

/**
 * 平面的运动图层（只负责画，不参与任何业务判断）。
 *
 * 层级（见 global.css）：
 *   13 自动轨迹 SVG（选中 / Shift 全部）
 *   14 透明右键命中条（只响应右键；压在轨迹之上、任务标签（15）与圆点（20）之下——
 *      这样路线穿过任务标题时，左键点标题仍然打开详情，右键标题仍然是任务菜单）
 *   17 节点小圆点 + 停止标记图标
 *   30 节点/停止点标签（pointer-events: none，不挡圆点点击）
 *   40 矢量拖拽预览 SVG（矢量线 + 预览轨迹）
 *   41 预览节点与标签
 *   63 矢量拖拽读数（由 QuadrantPlane 直接渲染）
 *
 * 所有节点/标签都带 data-* 标记，供浏览器验收脚本定位：
 *   [data-motion-path=<taskId>] [data-milestone=<taskId>] [data-stop-marker=<taskId>]
 *   [data-motion-hit=<taskId>]  [data-milestone-label=<taskId>] [data-stop-label=<taskId>]
 */
export interface PlaneMotionLayerProps {
  scene: PlaneMotionScene;
  size: { width: number; height: number };
  colorOf: (taskId: string) => string;
  onHitContextMenu: (taskId: string, event: ReactMouseEvent<SVGPathElement>) => void;
}

function colorVars(color: string): CSSProperties {
  return { ["--motion-color" as string]: color };
}

function polygonPoints(points: readonly PxPoint[]): string {
  return points
    .map((point) => `${Math.round(point.x * 100) / 100},${Math.round(point.y * 100) / 100}`)
    .join(" ");
}

function MotionLabel({ placement, color }: { placement: MotionLabelPlacement; color: string }) {
  const isStop = placement.kind === "stop";
  return (
    <span
      data-milestone-label={isStop ? undefined : placement.taskId}
      data-milestone-minutes={isStop ? undefined : placement.minutes}
      data-stop-label={isStop ? placement.taskId : undefined}
      className={cn("plane-motion-label", `is-${placement.kind}`, `is-${placement.tone}`)}
      style={{
        left: placement.left,
        top: placement.top,
        width: placement.width,
        ...colorVars(color),
      }}
    >
      {placement.label}
    </span>
  );
}

function TrajectorySvg({
  trajectories,
  size,
  selectedTaskId,
  colorOf,
}: {
  trajectories: MotionTrajectoryView[];
  size: { width: number; height: number };
  selectedTaskId: string | null;
  colorOf: (taskId: string) => string;
}) {
  return (
    <svg
      className="plane-motion-svg"
      viewBox={`0 0 ${size.width} ${size.height}`}
      aria-hidden="true"
    >
      {trajectories.map((trajectory) => {
        const selected = trajectory.taskId === selectedTaskId;
        return (
          <g
            key={trajectory.taskId}
            data-motion-trajectory={trajectory.taskId}
            data-motion-tone={selected ? "selected" : "all"}
            className={cn("plane-motion-group", selected ? "is-selected" : "is-all")}
            style={colorVars(colorOf(trajectory.taskId))}
          >
            <path
              data-motion-path={trajectory.taskId}
              className="plane-motion-path"
              d={trajectory.pathD}
            />
            {trajectory.arrow && (
              <polygon className="plane-motion-arrow" points={polygonPoints(trajectory.arrow)} />
            )}
          </g>
        );
      })}
    </svg>
  );
}

function HitSvg({
  trajectories,
  size,
  selectedTaskId,
  onHitContextMenu,
}: {
  trajectories: MotionTrajectoryView[];
  size: { width: number; height: number };
  selectedTaskId: string | null;
  onHitContextMenu: (taskId: string, event: ReactMouseEvent<SVGPathElement>) => void;
}) {
  const hit = trajectories.filter((trajectory) => trajectory.lengthPx >= MOTION_HIT_MIN_LENGTH_PX);
  if (hit.length === 0) return null;
  return (
    <svg
      className="plane-motion-hit-svg"
      viewBox={`0 0 ${size.width} ${size.height}`}
      aria-hidden="true"
    >
      {hit.map((trajectory) => (
        <path
          key={trajectory.taskId}
          data-motion-hit={trajectory.taskId}
          data-motion-hit-selected={trajectory.taskId === selectedTaskId ? "true" : undefined}
          className="plane-motion-hit"
          d={trajectory.hitD}
          onContextMenu={(event) => onHitContextMenu(trajectory.taskId, event)}
        />
      ))}
    </svg>
  );
}

function StopIcon({ marker }: { marker: MotionStopMarkerView }) {
  return (
    <span
      data-stop-marker={marker.taskId}
      data-stop-at={marker.atMs}
      data-stop-reached={marker.reached ? "true" : undefined}
      className={cn("plane-stop-marker", marker.reached && "is-reached")}
      style={{ left: marker.px, top: marker.py }}
    >
      <span className="plane-stop-icon" aria-hidden="true" />
    </span>
  );
}

function VectorSvg({
  vector,
  size,
  colorOf,
}: {
  vector: VectorDragModel;
  size: { width: number; height: number };
  colorOf: (taskId: string) => string;
}) {
  return (
    <svg
      className="plane-vector-svg"
      viewBox={`0 0 ${size.width} ${size.height}`}
      aria-hidden="true"
      style={colorVars(colorOf(vector.taskId))}
    >
      {vector.trajectory && (
        <>
          <path
            data-vector-path={vector.taskId}
            className="plane-vector-path"
            d={vector.trajectory.pathD}
          />
          {vector.trajectory.arrow && (
            <polygon
              className="plane-vector-path-arrow"
              points={polygonPoints(vector.trajectory.arrow)}
            />
          )}
        </>
      )}
      <path className="plane-vector-line" data-vector-line={vector.taskId} d={vector.lineD} />
      {vector.arrow && (
        <polygon className="plane-vector-arrow" points={polygonPoints(vector.arrow)} />
      )}
    </svg>
  );
}

export function PlaneMotionLayer({
  scene,
  size,
  colorOf,
  onHitContextMenu,
}: PlaneMotionLayerProps) {
  if (size.width <= 0 || size.height <= 0) return null;
  const { trajectories, stopMarkers, labels, vector, selectedTaskId } = scene;
  if (trajectories.length === 0 && stopMarkers.length === 0 && !vector) return null;

  const autoLabels = labels.filter((label) => label.tone !== "preview");
  const previewLabels = labels.filter((label) => label.tone === "preview");

  return (
    <>
      {trajectories.length > 0 && (
        <TrajectorySvg
          trajectories={trajectories}
          size={size}
          selectedTaskId={selectedTaskId}
          colorOf={colorOf}
        />
      )}

      <HitSvg
        trajectories={trajectories}
        size={size}
        selectedTaskId={selectedTaskId}
        onHitContextMenu={onHitContextMenu}
      />

      {(trajectories.length > 0 || stopMarkers.length > 0) && (
        <div className="plane-motion-overlay" aria-hidden="true">
          {trajectories.map((trajectory) => {
            const selected = trajectory.taskId === selectedTaskId;
            const color = colorOf(trajectory.taskId);
            return trajectory.milestones.map((milestone) => (
              <span
                key={milestone.id}
                data-milestone={trajectory.taskId}
                data-milestone-minutes={milestone.minutesFromNow}
                className={cn("plane-milestone-dot", selected ? "is-selected" : "is-all")}
                style={{
                  left: milestone.px,
                  top: milestone.py,
                  ...colorVars(color),
                }}
              />
            ));
          })}
          {stopMarkers.map((marker) => (
            <span key={marker.id} style={colorVars(colorOf(marker.taskId))}>
              <StopIcon marker={marker} />
            </span>
          ))}
        </div>
      )}

      {autoLabels.length > 0 && (
        <div className="plane-motion-labels" aria-hidden="true">
          {autoLabels.map((placement) => (
            <MotionLabel
              key={placement.id}
              placement={placement}
              color={colorOf(placement.taskId)}
            />
          ))}
        </div>
      )}

      {vector && (
        <>
          <VectorSvg vector={vector} size={size} colorOf={colorOf} />
          <div className="plane-vector-overlay" aria-hidden="true">
            {vector.trajectory?.milestones.map((milestone) => (
              <span
                key={milestone.id}
                data-milestone={vector.taskId}
                data-milestone-minutes={milestone.minutesFromNow}
                data-milestone-preview="true"
                className="plane-milestone-dot is-preview"
                style={{
                  left: milestone.px,
                  top: milestone.py,
                  ...colorVars(colorOf(vector.taskId)),
                }}
              />
            ))}
            {previewLabels.map((placement) => (
              <MotionLabel
                key={placement.id}
                placement={placement}
                color={colorOf(placement.taskId)}
              />
            ))}
          </div>
        </>
      )}
    </>
  );
}

export default PlaneMotionLayer;
