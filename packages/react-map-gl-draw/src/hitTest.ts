import type { Position } from 'geojson'
import {
  distance,
  distanceToSegment,
  interpolate,
  midpointsOf,
  pointInRing,
  ringsOf,
  segmentsOf,
} from './geometry'
import type { Draft, DrawFeature, Hit, Project, ScreenPoint } from './types'

type HitTestInput = {
  features: DrawFeature[]
  selectedId: string | null
  point: ScreenPoint
  project: Project
  tolerance: number
}

type Candidate = { ring: number; index: number; distance: number }

const nearestEdge = (
  feature: DrawFeature,
  point: ScreenPoint,
  project: Project,
  tolerance: number,
) => {
  if (feature.geometry.type === 'Point') return null
  const closed = feature.geometry.type === 'Polygon'
  let best: (Candidate & { position: Position }) | null = null
  for (const [ringIndex, ring] of ringsOf(feature.geometry).entries()) {
    for (const { a, b, insertIndex } of segmentsOf(ring, closed)) {
      const result = distanceToSegment(point, project(a), project(b))
      if (result.distance <= tolerance && (!best || result.distance < best.distance)) {
        best = {
          ring: ringIndex,
          index: insertIndex,
          position: interpolate(a, b, result.t),
          distance: result.distance,
        }
      }
    }
  }
  return best
}

const nearestVertex = (
  feature: DrawFeature,
  point: ScreenPoint,
  project: Project,
  tolerance: number,
) => {
  let best: Candidate | null = null
  for (const [ringIndex, ring] of ringsOf(feature.geometry).entries()) {
    for (const [index, position] of ring.entries()) {
      const d = distance(point, project(position))
      if (d <= tolerance && (!best || d < best.distance)) {
        best = { ring: ringIndex, index, distance: d }
      }
    }
  }
  return best
}

const nearestMidpoint = (
  feature: DrawFeature,
  point: ScreenPoint,
  project: Project,
  tolerance: number,
) => {
  let best: (Candidate & { position: Position }) | null = null
  for (const candidate of midpointsOf(feature.geometry)) {
    const d = distance(point, project(candidate.position))
    if (d <= tolerance && (!best || d < best.distance)) best = { ...candidate, distance: d }
  }
  return best
}

const insidePolygon = (feature: DrawFeature, point: ScreenPoint, project: Project) => {
  if (feature.geometry.type !== 'Polygon') return false
  const [outer, ...holes] = ringsOf(feature.geometry).map((ring) => ring.map(project))
  if (!outer || !pointInRing(point, outer)) return false
  return !holes.some((hole) => pointInRing(point, hole))
}

const hitsBody = (
  feature: DrawFeature,
  point: ScreenPoint,
  project: Project,
  tolerance: number,
) => {
  if (feature.geometry.type === 'Point') {
    return distance(point, project(feature.geometry.coordinates)) <= tolerance
  }
  if (nearestEdge(feature, point, project, tolerance)) return true
  return insidePolygon(feature, point, project)
}

/** Corner, midpoint or edge of the selected shape. */
const hitSelectedHandles = (
  feature: DrawFeature,
  point: ScreenPoint,
  project: Project,
  tolerance: number,
) => {
  if (feature.geometry.type === 'Point') return null

  const vertex = nearestVertex(feature, point, project, tolerance)
  const midpoint = nearestMidpoint(feature, point, project, tolerance)

  // On short segments a corner and a midpoint overlap; the nearer one wins, a corner on a tie.
  if (vertex && (!midpoint || vertex.distance <= midpoint.distance)) {
    return {
      role: 'vertex',
      featureId: feature.id,
      ring: vertex.ring,
      index: vertex.index,
    } satisfies Hit
  }
  if (midpoint) {
    return {
      role: 'midpoint',
      featureId: feature.id,
      ring: midpoint.ring,
      index: midpoint.index,
      position: midpoint.position,
    } satisfies Hit
  }

  // Narrower than a handle, so the area next to a line still selects or pans.
  const edge = nearestEdge(feature, point, project, tolerance * 0.7)
  if (edge) {
    return {
      role: 'edge',
      featureId: feature.id,
      ring: edge.ring,
      index: edge.index,
      position: edge.position,
    } satisfies Hit
  }
  return null
}

/**
 * What is under the pointer. Handles of the selected shape come first, then points and lines
 * that lie on top of it, then its body, then the other shapes from the top (last in the list)
 * down. A polygon on top does not cover the selected shape, so that one can still be dragged.
 */
export const hitTest = ({ features, selectedId, point, project, tolerance }: HitTestInput) => {
  const selected = features.find((feature) => feature.id === selectedId)
  if (selected) {
    const handle = hitSelectedHandles(selected, point, project, tolerance)
    if (handle) return handle
    if (hitsBody(selected, point, project, tolerance)) {
      const above = features
        .slice(features.indexOf(selected) + 1)
        .findLast(
          (feature) =>
            feature.geometry.type !== 'Polygon' && hitsBody(feature, point, project, tolerance),
        )
      if (above && selected.geometry.type === 'Polygon') {
        return { role: 'body', featureId: above.id } satisfies Hit
      }
      return { role: 'body', featureId: selected.id } satisfies Hit
    }
  }
  for (const feature of features.toReversed()) {
    if (feature.id === selectedId) continue
    if (hitsBody(feature, point, project, tolerance)) {
      return { role: 'body', featureId: feature.id } satisfies Hit
    }
  }
  return null
}

/** The nearest corner of the shape being drawn. */
export const hitTestDraft = (
  draft: Draft,
  point: ScreenPoint,
  project: Project,
  tolerance: number,
) => {
  let best: { index: number; distance: number } | null = null
  for (const [index, position] of draft.coordinates.entries()) {
    const d = distance(point, project(position))
    // On a tie the last corner wins: a click on it finishes the shape.
    if (d <= tolerance && (!best || d <= best.distance)) best = { index, distance: d }
  }
  if (!best) return null
  const end =
    best.index === draft.coordinates.length - 1 ? 'last' : best.index === 0 ? 'first' : null
  return { role: 'draft-vertex', index: best.index, end } satisfies Hit
}
