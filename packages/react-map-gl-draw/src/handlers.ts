import type { Geometry } from 'geojson'
import type { FilterSpecification } from 'maplibre-gl'
import type { DrawController } from './controller'
import { roundPosition } from './geometry'
import { recordChange, redoStep, undoStep, type DrawHistory } from './history'
import {
  cancelGesture,
  catchUp,
  currentFeatures,
  DOUBLE_TAP_MS,
  effectiveTool,
  pointerDown,
  pointerLeave,
  pointerMove,
  pointerUp,
  redoDraftCorner,
  replaceFeatures,
  settleOn,
  undoDraftCorner,
  type ReduceContext,
  type ReduceResult,
  type ResolvedOptions,
} from './reducer'
import { snapToLines } from './snap'
import type {
  DrawFeature,
  DrawOptions,
  DrawSnap,
  DrawState,
  PointerInput,
  Project,
  ScreenPoint,
} from './types'

// How long a committed change is shown while the app's `value` has not caught up.
const SETTLE_MS = 1000

// Used where no map is at hand (toolbar, keyboard). Those reducers do not measure pixels.
const noProject: Project = (position) => ({ x: position[0] ?? 0, y: position[1] ?? 0 })

// The parts of MapLibre's pointer events that drawing reads. Structural, so tests need no map.
type MapLike = {
  project: (lngLat: [number, number]) => { x: number; y: number }
  getCanvas: () => unknown
  /** MapLibre answers `undefined` while the style loads, although its types do not say so. */
  getStyle: () =>
    | { layers: { id: string; type: string; source?: string; 'source-layer'?: string }[] }
    | undefined
  queryRenderedFeatures: (
    box: [[number, number], [number, number]],
    options: { layers: string[]; filter?: FilterSpecification },
  ) => { geometry: Geometry }[]
}
type MapPointerEvent = {
  point: { x: number; y: number }
  lngLat: { lng: number; lat: number }
  target: MapLike
  originalEvent: { target: unknown; altKey?: boolean }
  defaultPrevented: boolean
  preventDefault: () => void
}
type MapMouseEvent = MapPointerEvent & { originalEvent: { button: number } }
type MapTouchEvent = MapPointerEvent & { points: unknown[] }

const DEFAULT_SNAP_RADIUS = 14

/** The nearest place on the map's own lines, as configured by the `snap` option. */
const snapPosition = (event: MapPointerEvent, snap: DrawSnap, project: Project) => {
  const map = event.target
  // Every line layer the style draws from that source: one street is often several layers
  // (casing, fill, bridge), and all of them are places to snap to.
  const layers = (map.getStyle()?.layers ?? [])
    .filter(
      (layer) =>
        layer.type === 'line' &&
        layer.source === snap.source &&
        (snap.sourceLayer === undefined || layer['source-layer'] === snap.sourceLayer),
    )
    .map((layer) => layer.id)
  if (layers.length === 0) return null
  const radius = snap.radius ?? DEFAULT_SNAP_RADIUS
  const { x, y } = event.point
  // Rendered features are the right source here: the basemap does not change under the
  // pointer, and the query is limited to the few lines near it.
  const features = map.queryRenderedFeatures(
    [
      [x - radius, y - radius],
      [x + radius, y + radius],
    ],
    snap.filter ? { layers, filter: snap.filter } : { layers },
  )
  return snapToLines(
    features.map((feature) => feature.geometry),
    { x, y },
    project,
    radius,
  )
}

const projectWith =
  (map: MapLike): Project =>
  (position) => {
    const { x, y } = map.project([position[0] ?? 0, position[1] ?? 0])
    return { x, y }
  }

// Markers, popups and controls sit inside the map container; presses on them are not ours.
const isOnCanvas = (event: MapPointerEvent) =>
  event.originalEvent.target === event.target.getCanvas()

type HandlerContext = {
  /** The app's `value`, not yet merged with a settling change. */
  appValue: DrawFeature[]
  onChange: DrawOptions['onChange']
  options: ResolvedOptions
  snap?: DrawSnap
  history?: DrawHistory
  historyKey?: string
}

/**
 * Connects pointer events to the reducer for one render's `value` and `onChange`. Free of
 * React: `useDraw` builds it on every render.
 */
export const createDrawHandlers = (
  { store, pointer, afterShown }: DrawController,
  { appValue, onChange, options, snap, history, historyKey }: HandlerContext,
) => {
  const run = (
    reduce: (state: DrawState, ctx: ReduceContext) => ReduceResult,
    project: Project = noProject,
    // A step of the history moves within it; everything else adds a step.
    { record = true } = {},
  ) => {
    const stored = store.getState()
    // Once the app's value has moved on, the settling change is history. Dropping it here
    // keeps it from coming back when the value later returns to the old one (an undo).
    const settled = catchUp(stored.settling, appValue)
    const before = settled === stored.settling ? stored : { ...stored, settling: settled }
    const value = currentFeatures(before, appValue)
    const result = reduce(before, { value, options, project })
    const next = result.commit
      ? {
          ...result.state,
          settling: settleOn(before.settling, appValue, result.commit.features),
        }
      : result.state
    if (next !== stored) store.setState(next, true)
    if (result.commit) {
      const { features } = result.commit
      // An app that never applies a change must not be shown that change forever.
      pointer.scheduleSettleEnd(() => {
        const state = store.getState()
        if (state.settling?.features === features)
          store.setState({ ...state, settling: null }, true)
      }, SETTLE_MS)
    }
    if (result.commit) {
      if (history && record) {
        const { features } = result.commit
        history.store.setState(
          (recorded) =>
            recordChange(recorded, { value, key: historyKey ?? null }, features, history.limit),
          true,
        )
      }
      const { features, meta } = result.commit
      afterShown(() => onChange(features, meta), before.preview !== null)
    }
    return result
  }

  /**
   * While a shape is drawn, undo and redo step through its corners; otherwise through the
   * finished changes. Nothing happens during a drag: its release would fight with the step.
   */
  const stepThroughHistory = (direction: 'undo' | 'redo') => {
    const { draft, gesture } = store.getState()
    if (draft) {
      run(direction === 'undo' ? undoDraftCorner : redoDraftCorner)
      return
    }
    if (gesture || !history) return
    run(
      (state, ctx) => {
        const step = (direction === 'undo' ? undoStep : redoStep)(history.store.getState(), {
          value: ctx.value,
          key: historyKey ?? null,
        })
        if (!step) return { state }
        history.store.setState(step.history, true)
        return replaceFeatures(state, step.features, direction)
      },
      noProject,
      { record: false },
    )
  }

  // A click is hit-tested when the press is released, so the release needs the map as well.
  // `point` is `null` when the release happened outside the map.
  const release = (
    project: Project,
    point: ScreenPoint | null,
    pointerType: PointerInput['pointerType'],
  ) => {
    pointer.stopListeningForRelease()
    const before = store.getState()
    const consumedClick =
      before.draft !== null ||
      before.gesture?.kind === 'vertex' ||
      effectiveTool(before, currentFeatures(before, appValue), options) !== 'select'
    if (consumedClick) pointer.suppressDblClick()
    run((state, ctx) => pointerUp(state, { time: Date.now(), point, pointerType }, ctx), project)
  }

  const abort = () => {
    pointer.stopListeningForRelease()
    run(cancelGesture)
  }

  const listenForRelease = (project: Project, pointerType: PointerInput['pointerType']) =>
    pointer.listenForRelease(() => release(project, null, pointerType), abort)

  const press = (event: MapPointerEvent, pointerType: PointerInput['pointerType']) => {
    if (event.defaultPrevented || !isOnCanvas(event)) return
    const project = projectWith(event.target)
    const { draft, lastTap } = store.getState()
    const input = toInput(event, pointerType, project)
    const result = run((state, ctx) => pointerDown(state, input, ctx), project)
    listenForRelease(project, pointerType)
    // The second tap of a double tap finishes the shape; MapLibre must not zoom on it.
    const finishingTap =
      pointerType === 'touch' &&
      draft !== null &&
      lastTap !== null &&
      Date.now() - lastTap.time <= DOUBLE_TAP_MS
    if (result.preventDefault || finishingTap) event.preventDefault()
  }

  const move = (event: MapPointerEvent, pointerType: PointerInput['pointerType']) => {
    const project = projectWith(event.target)
    // Keeps a release outside the map tied to this render's `onChange`.
    if (pointer.isListeningForRelease()) listenForRelease(project, pointerType)
    const input = toInput(event, pointerType, project)
    run((state, ctx) => pointerMove(state, input, ctx), project)
  }

  const pointOf = (event: MapPointerEvent) => ({ x: event.point.x, y: event.point.y })

  /**
   * Corners snap: the next corner of a shape being drawn or about to be drawn, and a corner
   * that is dragged. A whole shape that is moved does not, and Alt switches snapping off.
   */
  const toInput = (
    event: MapPointerEvent,
    pointerType: PointerInput['pointerType'],
    project: Project,
  ) => {
    const raw = {
      point: pointOf(event),
      lngLat: [event.lngLat.lng, event.lngLat.lat],
      pointerType,
      time: Date.now(),
    } satisfies PointerInput
    if (!snap || event.originalEvent.altKey) return raw
    const state = store.getState()
    const placesCorner =
      state.draft !== null ||
      state.gesture?.kind === 'vertex' ||
      (state.gesture === null &&
        effectiveTool(state, currentFeatures(state, appValue), options) !== 'select')
    const snapped = placesCorner ? snapPosition(event, snap, project) : null
    if (!snapped) return raw
    return {
      ...raw,
      lngLat: roundPosition(snapped.position, options.precision),
      snapped: snapped.junction ? ('junction' as const) : ('line' as const),
    }
  }

  const mapHandlers = {
    onMouseDown: (event: MapMouseEvent) => {
      if (event.originalEvent.button !== 0 || pointer.isSyntheticMouse()) return
      press(event, 'mouse')
    },
    onMouseMove: (event: MapMouseEvent) => {
      if (pointer.isSyntheticMouse()) return
      move(event, 'mouse')
    },
    onMouseUp: (event: MapMouseEvent) => {
      if (event.originalEvent.button !== 0 || pointer.isSyntheticMouse()) return
      release(projectWith(event.target), pointOf(event), 'mouse')
    },
    onMouseOut: () => {
      run(pointerLeave)
    },
    onDblClick: (event: MapMouseEvent) => {
      if (pointer.isDblClickSuppressed()) event.preventDefault()
    },
    onTouchStart: (event: MapTouchEvent) => {
      pointer.markTouch()
      // A second finger means pinch or two-finger pan; that belongs to the map.
      if (event.points.length !== 1) {
        abort()
        return
      }
      press(event, 'touch')
    },
    onTouchMove: (event: MapTouchEvent) => {
      pointer.markTouch()
      if (event.points.length !== 1) return
      move(event, 'touch')
    },
    onTouchEnd: (event: MapTouchEvent) => {
      pointer.markTouch()
      release(projectWith(event.target), pointOf(event), 'touch')
    },
    onTouchCancel: () => {
      pointer.markTouch()
      abort()
    },
  }

  return {
    run,
    mapHandlers,
    undo: () => stepThroughHistory('undo'),
    redo: () => stepThroughHistory('redo'),
    replace: (features: DrawFeature[]) => {
      run((state) => replaceFeatures(state, features, 'replace'))
    },
  }
}
