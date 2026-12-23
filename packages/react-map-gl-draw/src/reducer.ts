import type { Position } from 'geojson'
import {
  distance,
  insertVertex,
  moveVertex,
  removeVertex,
  rewindPolygon,
  roundGeometry,
  roundPosition,
  samePosition,
  simplifyIndexes,
  translateGeometry,
  updateFeature,
  shapeTypeOf,
} from './geometry'
import { sameGeometries } from './history'
import { hitTest, hitTestDraft } from './hitTest'
import { canAddShape, canDeleteShape, shapeTypeOfTool } from './limits'
import type {
  Draft,
  DrawChangeMeta,
  DrawFeature,
  DrawGeometry,
  DrawLimits,
  DrawMoveBy,
  DrawOptions,
  DrawState,
  DrawTool,
  Hit,
  PointerInput,
  Project,
  ScreenPoint,
  VertexRef,
  DrawShapeType,
} from './types'

export type ResolvedOptions = {
  limits: DrawLimits | undefined
  moveBy: { point: DrawMoveBy; polygon: DrawMoveBy }
  emptyTool: Exclude<DrawTool, 'select'> | undefined
  selectSingle: boolean
  keepTool: boolean
  closeLines: boolean
  precision: number
  createId: (type: DrawShapeType) => string
  tolerance: { mouse: number; touch: number }
}

// `crypto.randomUUID` only exists in secure contexts (https, localhost).
const randomId = () =>
  typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

export const resolveOptions = (
  options: Omit<DrawOptions, 'value' | 'onChange' | 'enabled' | 'snap'>,
): ResolvedOptions => ({
  limits: options.limits,
  moveBy: {
    point: options.moveBy?.point ?? 'body',
    polygon: options.moveBy?.polygon ?? 'handle',
  },
  emptyTool: options.emptyTool,
  selectSingle: options.selectSingle ?? false,
  keepTool: options.keepTool ?? false,
  closeLines: options.closeLines ?? false,
  precision: options.precision ?? 7,
  createId: options.createId ?? randomId,
  tolerance: { mouse: options.tolerance?.mouse ?? 10, touch: options.tolerance?.touch ?? 20 },
})

export type ReduceContext = {
  value: DrawFeature[]
  options: ResolvedOptions
  project: Project
}

export type ReduceResult = {
  state: DrawState
  commit?: { features: DrawFeature[]; meta: DrawChangeMeta }
  /** The press belongs to a drag of ours; the map must not pan. */
  preventDefault?: boolean
}

export const initialDrawState: DrawState = {
  tool: 'select',
  selectedId: null,
  activeVertex: null,
  draft: null,
  gesture: null,
  preview: null,
  hover: null,
  snap: null,
  pointer: null,
  lastTap: null,
  settling: null,
}

// A press that moves less than this is a click, not a drag.
const DRAG_THRESHOLD = { mouse: 3, touch: 8 }
export const DOUBLE_TAP_MS = 350
const DOUBLE_TAP_DISTANCE = { mouse: 8, touch: 24 }
const FREEHAND_STEP_PX = 4
const FREEHAND_SIMPLIFY_PX = 1.5

/** The stored tool, the `emptyTool` while nothing is drawn, or `select` when the limits are reached. */
export const effectiveTool = (state: DrawState, value: DrawFeature[], options: ResolvedOptions) => {
  let tool = state.tool
  if (tool === 'select' && value.length === 0 && options.emptyTool) tool = options.emptyTool
  if (tool !== 'select' && !canAddShape(value, options.limits, shapeTypeOfTool(tool))) {
    return 'select'
  }
  return tool
}

export const sameFeatures = (a: DrawFeature[], b: DrawFeature[]) =>
  a === b || JSON.stringify(a) === JSON.stringify(b)

/**
 * Where the app's `value` is on its way to the last committed change, as an index into
 * `bases`; -1 once it has arrived or changed to something else. Changes the app has applied
 * are compared by geometry, because it may have given the shapes new ids or properties.
 */
const settlingIndex = ({ bases }: NonNullable<DrawState['settling']>, value: DrawFeature[]) =>
  bases.findIndex((base, index) =>
    index === 0 ? sameFeatures(base, value) : sameGeometries(base, value),
  )

const isSettling = (settling: DrawState['settling'], value: DrawFeature[]) =>
  settling !== null && settlingIndex(settling, value) !== -1

/**
 * The shapes to work with: the last committed change while the app's `value` has not caught
 * up with it, otherwise `value`.
 */
export const currentFeatures = ({ settling }: Pick<DrawState, 'settling'>, value: DrawFeature[]) =>
  settling && isSettling(settling, value) ? settling.features : value

/**
 * `settling` after the app has shown `value`: without the values it has passed, so they are
 * not mistaken for a step on the way when the app returns to one of them later.
 */
export const catchUp = (settling: DrawState['settling'], value: DrawFeature[]) => {
  if (!settling) return null
  const index = settlingIndex(settling, value)
  if (index === -1) return null
  if (index === 0) return settling
  return { ...settling, bases: [value, ...settling.bases.slice(index + 1)] }
}

/** The `settling` for a new commit while the one before may still be on its way to the app. */
export const settleOn = (
  before: DrawState['settling'],
  value: DrawFeature[],
  features: DrawFeature[],
) => {
  const index = before ? settlingIndex(before, value) : -1
  const waiting = before && index !== -1 ? [...before.bases.slice(index + 1), before.features] : []
  return { bases: [value, ...waiting], features } satisfies DrawState['settling']
}

/** A stored id that no longer exists counts as no selection. */
export const effectiveSelectedId = (
  state: DrawState,
  value: DrawFeature[],
  options: ResolvedOptions,
) => {
  if (state.selectedId !== null && value.some((feature) => feature.id === state.selectedId)) {
    return state.selectedId
  }
  const only = value.length === 1 ? value[0] : undefined
  return options.selectSingle && only ? only.id : null
}

const isDoubleTap = (
  lastTap: DrawState['lastTap'],
  point: ScreenPoint,
  pointerType: PointerInput['pointerType'],
  time: number,
  target: string | null = null,
) =>
  lastTap !== null &&
  lastTap.target === target &&
  time - lastTap.time <= DOUBLE_TAP_MS &&
  distance(lastTap.point, point) <= DOUBLE_TAP_DISTANCE[pointerType]

/** A line never does: a press on it inserts a corner. */
export const movesByBody = (feature: DrawFeature, options: ResolvedOptions) => {
  if (feature.geometry.type === 'Point') return options.moveBy.point === 'body'
  if (feature.geometry.type === 'Polygon') return options.moveBy.polygon === 'body'
  return false
}

const sameHit = (a: Hit | null, b: Hit | null) => {
  if (a === null || b === null) return a === b
  if (a.role !== b.role) return false
  if (a.role === 'draft-vertex' && b.role === 'draft-vertex') {
    return a.index === b.index && a.end === b.end
  }
  if (a.role === 'body' && b.role === 'body') return a.featureId === b.featureId
  if (a.role === 'draft-vertex' || b.role === 'draft-vertex') return false
  if (a.role === 'body' || b.role === 'body') return false
  return a.featureId === b.featureId && a.ring === b.ring && a.index === b.index
}

const roundFeature = (features: DrawFeature[], featureId: string, precision: number) =>
  updateFeature(features, featureId, (geometry) => roundGeometry(geometry, precision))

const addFeature = (
  state: DrawState,
  geometry: DrawGeometry,
  ctx: ReduceContext,
  lastTap: DrawState['lastTap'] = null,
): ReduceResult => {
  const feature = {
    type: 'Feature',
    id: ctx.options.createId(shapeTypeOf(geometry)),
    geometry,
    properties: {},
  } satisfies DrawFeature
  return {
    state: {
      ...state,
      tool: ctx.options.keepTool ? state.tool : 'select',
      selectedId: feature.id,
      activeVertex: null,
      draft: null,
      gesture: null,
      preview: null,
      hover: null,
      snap: null,
      lastTap,
    },
    commit: {
      features: [...ctx.value, feature],
      meta: { reason: 'add', featureId: feature.id },
    },
  }
}

const withoutRepeats = (positions: Position[]) =>
  positions.filter((position, index) => !samePosition(position, positions[index - 1]))

/** The corners of a ring, without the first one repeated at the end. */
const withoutClosing = (positions: Position[]) => {
  let end = positions.length
  while (end > 1 && samePosition(positions[end - 1], positions[0])) end--
  return positions.slice(0, end)
}

/** A ring needs three different corners; a line that only goes there and back has two. */
const canClose = (positions: Position[]) => withoutClosing(withoutRepeats(positions)).length >= 3

/** `drawn` starts with the end corner the line is continued from. */
const extendLine = (existing: Position[], drawn: Position[], end: 'start' | 'end') =>
  end === 'end' ? [...existing, ...drawn.slice(1)] : [...drawn.slice(1).toReversed(), ...existing]

const minCorners = (type: 'line' | 'polygon' | 'freehand') => (type === 'polygon' ? 3 : 2)

/** Turns the draft into a shape. Stays in the draft when it has too few corners. */
export const finishDraft = (state: DrawState, ctx: ReduceContext): ReduceResult => {
  const draft = state.draft
  if (!draft) return { state }
  const drawn = withoutRepeats(draft.coordinates)
  const coordinates = draft.type === 'polygon' ? withoutClosing(drawn) : drawn
  if (coordinates.length < minCorners(draft.type)) return { state }
  if (draft.extend) return finishExtension(state, draft.extend, coordinates, ctx)
  const type = draft.type === 'polygon' ? 'polygon' : 'line'
  if (!canAddShape(ctx.value, ctx.options.limits, type)) {
    return { state: { ...state, draft: null, gesture: null } }
  }
  const first = coordinates[0]
  const geometry: DrawGeometry =
    type === 'polygon' && first
      ? rewindPolygon({ type: 'Polygon', coordinates: [[...coordinates, first]] })
      : { type: 'LineString', coordinates }
  return addFeature(state, geometry, ctx)
}

/**
 * With `closeLines`: the corner a line being drawn has to end on to become a polygon. For a
 * new line that is its first corner, for a continued line the far end of that line.
 */
export const closeTargetOf = (
  draft: Draft | null,
  value: DrawFeature[],
  options: ResolvedOptions,
) => {
  if (!options.closeLines || draft?.type !== 'line') return null
  // A continued line turns into the polygon, so it does not count against the limits itself.
  const others = value.filter((feature) => feature.id !== draft.extend?.featureId)
  if (!canAddShape(others, options.limits, 'polygon')) return null
  if (!draft.extend) return canClose(draft.coordinates) ? (draft.coordinates[0] ?? null) : null
  const { featureId, end } = draft.extend
  const line = value.find((feature) => feature.id === featureId)
  if (line?.geometry.type !== 'LineString') return null
  const existing = line.geometry.coordinates
  if (!canClose(extendLine(existing, draft.coordinates, end))) return null
  return (end === 'end' ? existing[0] : existing.at(-1)) ?? null
}

const isOnCloseTarget = (
  draft: Draft,
  point: ScreenPoint,
  pointerType: PointerInput['pointerType'],
  ctx: ReduceContext,
) => {
  const target = closeTargetOf(draft, ctx.value, ctx.options)
  return (
    target !== null && distance(ctx.project(target), point) <= ctx.options.tolerance[pointerType]
  )
}

/** Turns the line being drawn, or the line being continued, into a polygon. */
const closeAsPolygon = (state: DrawState, ctx: ReduceContext): ReduceResult => {
  const draft = state.draft
  if (!draft) return { state }
  const done = { ...state, draft: null, gesture: null, preview: null, hover: null, lastTap: null }
  const drawn = withoutRepeats(draft.coordinates)
  const ringOf = (positions: Position[]): DrawGeometry => {
    const corners = withoutClosing(positions)
    const first = corners[0]
    return rewindPolygon({ type: 'Polygon', coordinates: [first ? [...corners, first] : corners] })
  }
  if (!draft.extend) return addFeature(done, ringOf(drawn), ctx)

  const { featureId, end } = draft.extend
  const line = ctx.value.find((feature) => feature.id === featureId)
  if (line?.geometry.type !== 'LineString') return { state: done }
  const corners = extendLine(line.geometry.coordinates, drawn, end)
  return {
    state: { ...done, selectedId: line.id, activeVertex: null },
    commit: {
      features: updateFeature(ctx.value, line.id, () => ringOf(corners)),
      meta: { reason: 'edit', featureId: line.id },
    },
  }
}

/** Adds the corners drawn from one end of a line to that line. */
const finishExtension = (
  state: DrawState,
  extend: NonNullable<Draft['extend']>,
  coordinates: Position[],
  ctx: ReduceContext,
): ReduceResult => {
  const done = { ...state, draft: null, gesture: null, preview: null, hover: null, lastTap: null }
  const line = ctx.value.find((feature) => feature.id === extend.featureId)
  if (line?.geometry.type !== 'LineString') return { state: done }
  const extended = extendLine(line.geometry.coordinates, coordinates, extend.end)
  return {
    state: { ...done, selectedId: line.id, activeVertex: null },
    commit: {
      features: updateFeature(ctx.value, line.id, () => ({
        type: 'LineString',
        coordinates: extended,
      })),
      meta: { reason: 'edit', featureId: line.id },
    },
  }
}

/**
 * Takes the last corner of the shape being drawn back. Taking back the only corner drops the
 * draft, as there is nothing left to continue from.
 */
export const undoDraftCorner = (state: DrawState): ReduceResult => {
  const draft = state.draft
  const last = draft?.coordinates.at(-1)
  if (!draft || !last || draft.type === 'freehand') return { state }
  const coordinates = draft.coordinates.slice(0, -1)
  if (coordinates.length === 0) return { state: { ...state, draft: null, hover: null } }
  return {
    state: { ...state, draft: { ...draft, coordinates, undone: [...(draft.undone ?? []), last] } },
  }
}

export const redoDraftCorner = (state: DrawState): ReduceResult => {
  const draft = state.draft
  const corner = draft?.undone?.at(-1)
  if (!draft || !corner) return { state }
  return {
    state: {
      ...state,
      draft: {
        ...draft,
        coordinates: [...draft.coordinates, corner],
        undone: draft.undone?.slice(0, -1),
      },
    },
  }
}

/** Puts a whole value in place: a step of the history, or the app's own change. */
export const replaceFeatures = (
  state: DrawState,
  features: DrawFeature[],
  reason: 'undo' | 'redo' | 'replace',
): ReduceResult => ({
  state: {
    ...state,
    selectedId: features.some((feature) => feature.id === state.selectedId)
      ? state.selectedId
      : null,
    activeVertex: null,
    preview: null,
    hover: null,
    // A continued line that is gone leaves nothing to add the new corners to.
    draft:
      state.draft?.extend &&
      !features.some((feature) => feature.id === state.draft?.extend?.featureId)
        ? null
        : state.draft,
  },
  commit: { features, meta: { reason } },
})

export const cancelDraft = (state: DrawState): ReduceResult => ({
  state: state.draft ? { ...state, draft: null, gesture: null, hover: null, snap: null } : state,
})

export const setTool = (state: DrawState, tool: DrawTool): ReduceResult => ({
  state: {
    ...state,
    tool,
    draft: null,
    gesture: null,
    preview: null,
    activeVertex: null,
    snap: null,
  },
})

export const selectFeature = (state: DrawState, featureId: string | null): ReduceResult => ({
  state:
    state.selectedId === featureId
      ? state
      : { ...state, selectedId: featureId, activeVertex: null },
})

/** The draft after its line was changed or deleted: a continuation has lost its start. */
const draftAfterDelete = ({ draft }: DrawState) => (draft?.extend ? null : draft)

export const deleteSelected = (state: DrawState, ctx: ReduceContext): ReduceResult => {
  const selectedId = effectiveSelectedId(state, ctx.value, ctx.options)
  if (selectedId === null || !canDeleteShape(ctx.value, ctx.options.limits)) return { state }
  return {
    state: {
      ...state,
      selectedId: null,
      activeVertex: null,
      hover: null,
      draft: draftAfterDelete(state),
    },
    commit: {
      features: ctx.value.filter((feature) => feature.id !== selectedId),
      meta: { reason: 'delete', featureId: selectedId },
    },
  }
}

export const deleteActiveVertex = (state: DrawState, ctx: ReduceContext): ReduceResult => {
  // While a line is continued, the corner touched last is the one that was just drawn.
  if (state.draft?.extend && state.draft.coordinates.length > 1) return undoDraftCorner(state)
  const ref = state.activeVertex
  const feature = ref && ctx.value.find((candidate) => candidate.id === ref.featureId)
  if (!ref || !feature) return { state }
  const geometry = removeVertex(feature.geometry, ref.ring, ref.index)
  if (!geometry) return { state }
  return {
    state: { ...state, activeVertex: null, hover: null, draft: draftAfterDelete(state) },
    commit: {
      features: updateFeature(ctx.value, feature.id, () => geometry),
      meta: { reason: 'edit', featureId: feature.id },
    },
  }
}

export const pointerDown = (
  state: DrawState,
  input: PointerInput,
  ctx: ReduceContext,
): ReduceResult => {
  // While a line or polygon is drawn, every press is a possible next corner.
  if (state.draft && state.draft.type !== 'freehand') {
    return { state: { ...state, gesture: { kind: 'press', start: input, hit: null } } }
  }

  const { value, options, project } = ctx
  const tool = effectiveTool(state, value, options)
  const selectedId = effectiveSelectedId(state, value, options)
  const hit = hitTest({
    features: value,
    selectedId,
    point: input.point,
    project,
    tolerance: options.tolerance[input.pointerType],
  })

  if (hit?.role === 'vertex') {
    const ref = { featureId: hit.featureId, ring: hit.ring, index: hit.index }
    return {
      state: {
        ...state,
        selectedId: hit.featureId,
        activeVertex: ref,
        hover: null,
        gesture: { kind: 'vertex', start: input, ref, source: 'vertex', moved: false },
      },
      preventDefault: true,
    }
  }

  if (hit?.role === 'midpoint' || hit?.role === 'edge') {
    const ref = { featureId: hit.featureId, ring: hit.ring, index: hit.index }
    const position = roundPosition(hit.position, options.precision)
    return {
      state: {
        ...state,
        selectedId: hit.featureId,
        activeVertex: ref,
        hover: null,
        preview: updateFeature(value, hit.featureId, (geometry) =>
          insertVertex(geometry, hit.ring, hit.index, position),
        ),
        gesture: { kind: 'vertex', start: input, ref, source: hit.role, moved: false },
      },
      preventDefault: true,
    }
  }

  if (tool === 'freehand') {
    return {
      state: {
        ...state,
        hover: null,
        draft: {
          type: 'freehand',
          coordinates: [roundPosition(input.lngLat, options.precision)],
          cursor: null,
        },
        gesture: { kind: 'freehand', lastPoint: input.point },
      },
      preventDefault: true,
    }
  }

  // With a shape tool armed, the body of a shape does not capture the press: a new shape may
  // start on top of an existing one.
  if (hit?.role === 'body' && tool === 'select') {
    const feature = value.find((candidate) => candidate.id === hit.featureId)
    const wasSelected = selectedId === hit.featureId
    const movable = feature !== undefined && movesByBody(feature, options)
    const selected = {
      ...state,
      selectedId: hit.featureId,
      activeVertex: wasSelected ? state.activeVertex : null,
    }
    if (movable) {
      return {
        state: {
          ...selected,
          hover: null,
          gesture: {
            kind: 'feature',
            start: input,
            featureId: hit.featureId,
            last: input.lngLat,
            moved: false,
          },
        },
        preventDefault: true,
      }
    }
    return { state: { ...selected, gesture: { kind: 'press', start: input, hit } } }
  }

  return { state: { ...state, gesture: { kind: 'press', start: input, hit: null } } }
}

const snapOf = (input: PointerInput) =>
  input.snapped ? { position: input.lngLat, junction: input.snapped === 'junction' } : null

const hoverMove = (state: DrawState, input: PointerInput, ctx: ReduceContext): ReduceResult => {
  if (input.pointerType === 'touch') return { state }
  const { value, options, project } = ctx
  const tolerance = options.tolerance.mouse

  if (state.draft) {
    return {
      state: {
        ...state,
        draft: { ...state.draft, cursor: roundPosition(input.lngLat, options.precision) },
        hover: isOnCloseTarget(state.draft, input.point, input.pointerType, ctx)
          ? { role: 'draft-vertex', index: 0, end: 'close' }
          : hitTestDraft(state.draft, input.point, project, tolerance),
        snap: snapOf(input),
      },
    }
  }

  let hit = hitTest({
    features: value,
    selectedId: effectiveSelectedId(state, value, options),
    point: input.point,
    project,
    tolerance,
  })
  if (hit?.role === 'body' && effectiveTool(state, value, options) !== 'select') hit = null
  const snap = snapOf(input)
  const unchanged =
    sameHit(hit, state.hover) &&
    snap?.junction === state.snap?.junction &&
    (snap === state.snap || samePosition(snap?.position, state.snap?.position))
  return { state: unchanged ? state : { ...state, hover: hit, snap } }
}

/**
 * Remembers where the pointer is while it places or drags a corner; see `DrawState.pointer`.
 * Runs after the move was reduced, so it sees the gesture the move ended in.
 */
const trackPointer = (state: DrawState, input: PointerInput, ctx: ReduceContext) => {
  const { gesture } = state
  const placesCorner =
    gesture?.kind === 'vertex' ||
    (gesture === null &&
      input.pointerType === 'mouse' &&
      (state.draft !== null || effectiveTool(state, ctx.value, ctx.options) !== 'select'))
  if (!placesCorner) return state.pointer === null ? state : { ...state, pointer: null }
  const position = roundPosition(input.lngLat, ctx.options.precision)
  return { ...state, pointer: { position, point: input.point } }
}

export const pointerMove = (
  state: DrawState,
  input: PointerInput,
  ctx: ReduceContext,
): ReduceResult => {
  const result = reducePointerMove(state, input, ctx)
  return { ...result, state: trackPointer(result.state, input, ctx) }
}

/** The pointer left the map: nothing is under it any more. */
export const pointerLeave = (state: DrawState): ReduceResult => {
  if (state.gesture !== null || (state.pointer === null && state.draft?.cursor == null)) {
    return { state }
  }
  return {
    state: {
      ...state,
      pointer: null,
      snap: null,
      draft: state.draft ? { ...state.draft, cursor: null } : null,
    },
  }
}

const reducePointerMove = (
  state: DrawState,
  input: PointerInput,
  ctx: ReduceContext,
): ReduceResult => {
  const gesture = state.gesture
  if (!gesture) return hoverMove(state, input, ctx)
  const threshold = DRAG_THRESHOLD[input.pointerType]

  switch (gesture.kind) {
    case 'press':
      return distance(gesture.start.point, input.point) > threshold
        ? { state: { ...state, gesture: { kind: 'pan' } } }
        : { state }

    case 'pan':
    case 'handle':
      return { state }

    case 'vertex': {
      if (!gesture.moved && distance(gesture.start.point, input.point) <= threshold) {
        return { state }
      }
      const position = roundPosition(input.lngLat, ctx.options.precision)
      return {
        state: {
          ...state,
          gesture: { ...gesture, moved: true },
          snap: snapOf(input),
          preview: updateFeature(state.preview ?? ctx.value, gesture.ref.featureId, (geometry) =>
            moveVertex(geometry, gesture.ref.ring, gesture.ref.index, position),
          ),
        },
      }
    }

    case 'feature': {
      if (!gesture.moved && distance(gesture.start.point, input.point) <= threshold) {
        return { state }
      }
      return {
        state: {
          ...state,
          gesture: { ...gesture, moved: true, last: input.lngLat },
          preview: translatePreview(state, ctx, gesture.featureId, gesture.last, input.lngLat),
        },
      }
    }

    case 'freehand': {
      if (!state.draft || distance(gesture.lastPoint, input.point) < FREEHAND_STEP_PX) {
        return { state }
      }
      return {
        state: {
          ...state,
          gesture: { kind: 'freehand', lastPoint: input.point },
          draft: {
            ...state.draft,
            coordinates: [
              ...state.draft.coordinates,
              roundPosition(input.lngLat, ctx.options.precision),
            ],
          },
        },
      }
    }
  }
}

const translatePreview = (
  state: DrawState,
  ctx: ReduceContext,
  featureId: string,
  from: Position,
  to: Position,
) =>
  updateFeature(state.preview ?? ctx.value, featureId, (geometry) =>
    translateGeometry(geometry, (to[0] ?? 0) - (from[0] ?? 0), (to[1] ?? 0) - (from[1] ?? 0)),
  )

const commitPreview = (state: DrawState, featureId: string, ctx: ReduceContext): ReduceResult => {
  const cleared = { ...state, gesture: null, preview: null, lastTap: null, snap: null }
  // Only the edited shape is taken from the working copy. The app may have added or removed
  // other shapes while the drag ran, and that must survive the commit.
  const edited = state.preview?.find((feature) => feature.id === featureId)
  if (!edited || !ctx.value.some((feature) => feature.id === featureId)) return { state: cleared }
  const merged = ctx.value.map((feature) => (feature.id === featureId ? edited : feature))
  return {
    state: cleared,
    commit: {
      features: roundFeature(merged, featureId, ctx.options.precision),
      meta: { reason: 'edit', featureId },
    },
  }
}

const finishFreehand = (state: DrawState, ctx: ReduceContext): ReduceResult => {
  const draft = state.draft
  const dropped = { ...state, draft: null, gesture: null }
  if (!draft) return { state: dropped }
  const keep = simplifyIndexes(draft.coordinates.map(ctx.project), FREEHAND_SIMPLIFY_PX)
  const coordinates = keep.flatMap((index) => {
    const position = draft.coordinates[index]
    return position ? [position] : []
  })
  const simplified = { ...dropped, draft: { ...draft, coordinates } }
  // A stroke that comes back to where it started is an area.
  const first = coordinates[0]
  const last = coordinates.at(-1)
  const loops =
    ctx.options.closeLines &&
    canAddShape(ctx.value, ctx.options.limits, 'polygon') &&
    canClose(coordinates.slice(0, -1)) &&
    first !== undefined &&
    last !== undefined &&
    distance(ctx.project(first), ctx.project(last)) <= ctx.options.tolerance.touch
  if (loops) {
    return closeAsPolygon(
      { ...simplified, draft: { ...draft, type: 'line', coordinates: coordinates.slice(0, -1) } },
      ctx,
    )
  }
  const finished = finishDraft(simplified, ctx)
  // A stroke too short to be a line is dropped, not kept as a draft.
  return finished.commit ? finished : { state: dropped }
}

/** A press that did not move. `hit` is what was under it when it went down. */
const click = (
  state: DrawState,
  start: PointerInput,
  hit: Hit | null,
  time: number,
  ctx: ReduceContext,
): ReduceResult => {
  const { value, options, project } = ctx
  const tap = { time, point: start.point, target: null }
  const double = isDoubleTap(state.lastTap, start.point, start.pointerType, time)

  if (state.draft) {
    const draft = state.draft
    const onDraft = hitTestDraft(draft, start.point, project, options.tolerance[start.pointerType])
    if (isOnCloseTarget(draft, start.point, start.pointerType, ctx))
      return closeAsPolygon(state, ctx)
    // An extension that has no corner of its own yet: a second click on the end it started
    // from takes it back. A quick second click is the double click that removes the corner.
    if (draft.extend && draft.coordinates.length === 1 && onDraft) {
      const quick =
        state.lastTap !== null &&
        time - state.lastTap.time <= DOUBLE_TAP_MS &&
        distance(state.lastTap.point, start.point) <= DOUBLE_TAP_DISTANCE[start.pointerType]
      const cancelled = { ...state, draft: null, hover: null, lastTap: null }
      return quick ? deleteActiveVertex(cancelled, ctx) : { state: cancelled }
    }
    const closes =
      double || onDraft?.end === 'last' || (draft.type === 'polygon' && onDraft?.end === 'first')
    if (closes) {
      const finished = finishDraft(state, ctx)
      // Too few corners: keep drawing, but do not add the same corner twice.
      return finished.commit ? finished : { state: { ...state, lastTap: tap } }
    }
    const position = roundPosition(start.lngLat, options.precision)
    return {
      state: {
        ...state,
        draft: {
          ...draft,
          coordinates: [...draft.coordinates, position],
          cursor: position,
          undone: [],
        },
        lastTap: tap,
      },
    }
  }

  const tool = effectiveTool(state, value, options)
  if (tool !== 'select' && hit === null) {
    const position = roundPosition(start.lngLat, options.precision)
    if (tool === 'point') {
      // With `keepTool`, the second click of a double click would stack a second point.
      if (double) return { state }
      return addFeature(state, { type: 'Point', coordinates: position }, ctx, tap)
    }
    if (tool === 'line' || tool === 'polygon') {
      return {
        state: {
          ...state,
          selectedId: null,
          activeVertex: null,
          draft: { type: tool, coordinates: [position], cursor: position },
          lastTap: tap,
        },
      }
    }
  }

  if (hit === null && (state.selectedId !== null || state.activeVertex !== null)) {
    return { state: { ...state, selectedId: null, activeVertex: null } }
  }
  return { state }
}

const lineEndAt = (value: DrawFeature[], ref: VertexRef) => {
  const feature = value.find((candidate) => candidate.id === ref.featureId)
  if (feature?.geometry.type !== 'LineString') return null
  const { coordinates } = feature.geometry
  const position = coordinates[ref.index]
  if (!position) return null
  if (ref.index === coordinates.length - 1) return { end: 'end' as const, position }
  if (ref.index === 0) return { end: 'start' as const, position }
  return null
}

export type PointerRelease = {
  time: number
  /** Where the pointer was released, or `null` when that happened outside the map. */
  point: ScreenPoint | null
  pointerType: PointerInput['pointerType']
}

export const pointerUp = (
  state: DrawState,
  release: PointerRelease,
  ctx: ReduceContext,
): ReduceResult => {
  const gesture = state.gesture
  if (!gesture) return { state }
  const cleared = { ...state, gesture: null, preview: null, snap: null }
  const { time } = release

  switch (gesture.kind) {
    case 'pan':
      return { state: cleared }

    case 'press': {
      // MapLibre stops reporting pointer moves once it pans, so a pan is only visible here,
      // as a release away from the press.
      const moved =
        release.point === null ||
        distance(gesture.start.point, release.point) > DRAG_THRESHOLD[release.pointerType]
      return moved ? { state: cleared } : click(cleared, gesture.start, gesture.hit, time, ctx)
    }

    case 'vertex': {
      // A press on a midpoint or on the outline has already inserted a corner. It stays, moved
      // or not: the cursor announces it, and a corner on a straight stretch changes nothing
      // about the shape until it is dragged.
      if (gesture.moved || gesture.source !== 'vertex') {
        return commitPreview(state, gesture.ref.featureId, ctx)
      }
      // Double tap on a corner removes it.
      const { start, ref } = gesture
      const target = `${ref.featureId}/${ref.ring}/${ref.index}`
      if (isDoubleTap(state.lastTap, start.point, start.pointerType, time, target)) {
        return deleteActiveVertex({ ...cleared, lastTap: null }, ctx)
      }
      const tapped = { ...cleared, lastTap: { time, point: start.point, target } }
      // A click on the first or last corner of a line continues the line from there.
      const extend = lineEndAt(ctx.value, ref)
      if (!extend) return { state: tapped }
      return {
        state: {
          ...tapped,
          draft: {
            type: 'line',
            coordinates: [extend.position],
            cursor: extend.position,
            extend: { featureId: ref.featureId, end: extend.end },
          },
        },
      }
    }

    case 'feature':
    case 'handle':
      return commitPreview(state, gesture.featureId, ctx)

    case 'freehand':
      return finishFreehand(cleared, ctx)
  }
}

/** Drops a running gesture without committing, e.g. when a second finger touches the map. */
export const cancelGesture = (state: DrawState): ReduceResult => {
  const { gesture } = state
  if (!gesture) return { state }
  // The corner a press on a midpoint or edge inserted goes with the preview.
  const insertedCorner = gesture.kind === 'vertex' && gesture.source !== 'vertex'
  return {
    state: {
      ...state,
      gesture: null,
      preview: null,
      snap: null,
      activeVertex: insertedCorner ? null : state.activeVertex,
      draft: state.draft?.type === 'freehand' ? null : state.draft,
    },
  }
}

export const handleDragStart = (
  state: DrawState,
  featureId: string,
  lngLat: Position,
): ReduceResult => ({
  state: {
    ...state,
    selectedId: featureId,
    hover: null,
    gesture: { kind: 'handle', featureId, last: lngLat },
  },
})

export const handleDrag = (
  state: DrawState,
  lngLat: Position,
  ctx: ReduceContext,
): ReduceResult => {
  const gesture = state.gesture
  if (gesture?.kind !== 'handle') return { state }
  return {
    state: {
      ...state,
      gesture: { ...gesture, last: lngLat },
      preview: translatePreview(state, ctx, gesture.featureId, gesture.last, lngLat),
    },
  }
}

export type KeyResult = ReduceResult & { handled: boolean }

export const keyDown = (state: DrawState, key: string, ctx: ReduceContext): KeyResult => {
  // While a drag runs, only Escape acts; a Delete would fight with the release.
  if (state.gesture && key !== 'Escape') return { state, handled: false }

  switch (key) {
    case 'Escape': {
      if (state.draft) return { ...cancelDraft(state), handled: true }
      if (state.gesture) return { ...cancelGesture(state), handled: true }
      if (state.tool !== 'select') return { ...setTool(state, 'select'), handled: true }
      if (state.selectedId !== null) return { ...selectFeature(state, null), handled: true }
      return { state, handled: false }
    }
    case 'Enter': {
      if (!state.draft) return { state, handled: false }
      return { ...finishDraft(state, ctx), handled: true }
    }
    case 'Backspace':
    case 'Delete': {
      if (state.draft) {
        // A click on the end of a line starts to continue it. As long as no corner was added,
        // Delete still means the corner that was clicked.
        const { extend, coordinates, undone } = state.draft
        if (key === 'Delete' && extend && coordinates.length === 1 && !undone?.length) {
          const result = deleteActiveVertex(state, ctx)
          if (result.commit) return { ...result, handled: true }
        }
        return { ...undoDraftCorner(state), handled: true }
      }
      const { activeVertex } = state
      if (activeVertex && ctx.value.some((feature) => feature.id === activeVertex.featureId)) {
        // A corner that cannot be removed must not delete the whole shape instead.
        const result = deleteActiveVertex(state, ctx)
        return { ...result, handled: result.commit !== undefined }
      }
      const result = deleteSelected(state, ctx)
      return { ...result, handled: result.commit !== undefined }
    }
    default:
      return { state, handled: false }
  }
}

/** CSS cursor for the current state, or `undefined` to leave the map's own cursor. */
export const cursorFor = (state: DrawState, value: DrawFeature[], options: ResolvedOptions) => {
  const gesture = state.gesture
  if (gesture?.kind === 'vertex' || gesture?.kind === 'feature' || gesture?.kind === 'handle') {
    return 'grabbing'
  }
  if (state.draft) {
    const closing =
      state.hover?.role === 'draft-vertex' &&
      (state.hover.end === 'last' ||
        state.hover.end === 'close' ||
        (state.hover.end === 'first' && state.draft.type === 'polygon'))
    return closing ? 'pointer' : 'crosshair'
  }
  const hover = state.hover
  if (hover?.role === 'vertex') return 'move'
  if (hover?.role === 'midpoint' || hover?.role === 'edge') return 'copy'
  if (effectiveTool(state, value, options) !== 'select') return 'crosshair'
  if (hover?.role === 'body') {
    const feature = value.find((candidate) => candidate.id === hover.featureId)
    return feature && movesByBody(feature, options) ? 'move' : 'pointer'
  }
  return undefined
}
