import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDrawController } from '../src/controller'
import { createDrawHandlers } from '../src/handlers'
import { createDrawHistory } from '../src/history'
import { currentFeatures, resolveOptions } from '../src/reducer'
import type { DrawChangeMeta, DrawFeature, DrawOptions } from '../src/types'

// A map whose pixels are not its degrees, so a missing projection cannot pass by accident.
const SCALE = 10_000
const canvas = { tag: 'canvas' }
// One street of the basemap, running left to right at y = 300 px.
const street = {
  geometry: {
    type: 'LineString' as const,
    coordinates: [
      [0, 300 / SCALE],
      [1000 / SCALE, 300 / SCALE],
    ],
  },
}
const queries: { layers: string[] }[] = []
const map = {
  project: ([lng, lat]: [number, number]) => ({ x: lng * SCALE, y: lat * SCALE }),
  getCanvas: () => canvas,
  getStyle: () => ({
    layers: [
      { id: 'road-minor', type: 'line', source: 'basemap', 'source-layer': 'transportation' },
      { id: 'other-map', type: 'line', source: 'other', 'source-layer': 'transportation' },
      { id: 'road-label', type: 'symbol', source: 'basemap', 'source-layer': 'transportation' },
      { id: 'water', type: 'line', source: 'basemap', 'source-layer': 'water' },
    ],
  }),
  queryRenderedFeatures: (
    box: [[number, number], [number, number]],
    options: { layers: string[] },
  ) => {
    queries.push(options)
    return box[0][1] <= 300 && box[1][1] >= 300 ? [street] : []
  },
}

type WindowListener = (event: { button: number }) => void
const windowListeners = new Map<string, Set<WindowListener>>()
const fireOnWindow = (type: string, event = { button: 0 }) => {
  for (const listener of windowListeners.get(type) ?? []) listener(event)
}
const windowListenerCount = () =>
  [...windowListeners.values()].reduce((sum, listeners) => sum + listeners.size, 0)

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(100_000)
  windowListeners.clear()
  vi.stubGlobal('window', {
    addEventListener: (type: string, listener: WindowListener) => {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set())
      windowListeners.get(type)!.add(listener)
    },
    removeEventListener: (type: string, listener: WindowListener) => {
      windowListeners.get(type)?.delete(listener)
    },
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** An app around the handlers: it applies `onChange` like a component with `useState` would. */
const app = (
  initial: DrawFeature[] = [],
  { snap, history, historyKey, ...drawOptions }: Omit<DrawOptions, 'value' | 'onChange'> = {},
  { applyChanges = true } = {},
) => {
  let id = 0
  const controller = createDrawController()
  const options = resolveOptions({ createId: () => `new-${++id}`, ...drawOptions })
  const self = {
    value: initial,
    historyKey,
    changes: [] as DrawChangeMeta[],
    controller,
    // Built per event, as `useDraw` builds them per render.
    draw: () =>
      createDrawHandlers(controller, {
        appValue: self.value,
        options,
        snap,
        history,
        historyKey: self.historyKey,
        onChange: (next, meta) => {
          self.changes.push(meta)
          if (applyChanges) self.value = next
        },
      }),
    handlers: () => self.draw().mapHandlers,
    event: (
      x: number,
      y: number,
      extra: { target?: unknown; button?: number; altKey?: boolean } = {},
    ) => {
      const event = {
        point: { x, y },
        lngLat: { lng: x / SCALE, lat: y / SCALE },
        target: map,
        originalEvent: {
          target: extra.target ?? canvas,
          button: extra.button ?? 0,
          altKey: extra.altKey ?? false,
        },
        points: [{ x, y }],
        defaultPrevented: false,
        preventDefault: () => {
          event.defaultPrevented = true
        },
      }
      return event
    },
    click(x: number, y: number) {
      self.handlers().onMouseDown(self.event(x, y))
      self.handlers().onMouseUp(self.event(x, y))
      vi.advanceTimersByTime(1000)
    },
    shown: () => currentFeatures(controller.store.getState(), self.value),
  }
  return self
}

const at = (x: number, y: number) => [x / SCALE, y / SCALE]

const ringOf = (feature: DrawFeature | undefined) =>
  feature?.geometry.type === 'Polygon' ? (feature.geometry.coordinates[0] ?? []) : []

const square = {
  type: 'Feature',
  id: 'a',
  properties: {},
  geometry: {
    type: 'Polygon',
    coordinates: [[at(100, 100), at(200, 100), at(200, 200), at(100, 200), at(100, 100)]],
  },
} satisfies DrawFeature

describe('clicks', () => {
  it('closes a polygon on its first corner, measured in map pixels', () => {
    const a = app([], { emptyTool: 'polygon' })
    a.click(100, 100)
    a.click(200, 100)
    a.click(200, 200)
    a.click(102, 101)
    expect(a.changes).toEqual([{ reason: 'add', featureId: 'new-1' }])
    expect(ringOf(a.value[0])).toHaveLength(4)
  })

  it('ignores presses on markers and controls inside the map', () => {
    const a = app([], { emptyTool: 'point' })
    a.handlers().onMouseDown(a.event(100, 100, { target: { tag: 'marker' } }))
    a.handlers().onMouseUp(a.event(100, 100))
    expect(a.changes).toEqual([])
  })

  it('ignores the right mouse button', () => {
    const a = app([], { emptyTool: 'point' })
    a.handlers().onMouseDown(a.event(100, 100, { button: 2 }))
    a.handlers().onMouseUp(a.event(100, 100, { button: 2 }))
    expect(a.changes).toEqual([])
  })

  it('keeps the map from zooming on the double click that finishes a shape', () => {
    const a = app([], { emptyTool: 'line' })
    a.click(100, 100)
    a.handlers().onMouseDown(a.event(200, 100))
    a.handlers().onMouseUp(a.event(200, 100))
    vi.advanceTimersByTime(100)
    a.handlers().onMouseDown(a.event(200, 100))
    a.handlers().onMouseUp(a.event(200, 100))
    const dblclick = a.event(200, 100)
    a.handlers().onDblClick(dblclick)
    expect(a.changes).toHaveLength(1)
    expect(dblclick.defaultPrevented).toBe(true)
  })

  it('leaves a double click on plain map alone', () => {
    const a = app([square])
    vi.advanceTimersByTime(5000)
    const dblclick = a.event(700, 700)
    a.handlers().onDblClick(dblclick)
    expect(dblclick.defaultPrevented).toBe(false)
  })
})

describe('drags', () => {
  it('stops the map from panning and commits once on release', () => {
    const a = app([square], { selectSingle: true })
    const down = a.event(200, 200)
    a.handlers().onMouseDown(down)
    expect(down.defaultPrevented).toBe(true)
    a.handlers().onMouseMove(a.event(230, 230))
    a.handlers().onMouseMove(a.event(250, 260))
    expect(a.changes).toEqual([])
    a.handlers().onMouseUp(a.event(250, 260))
    expect(a.changes).toEqual([{ reason: 'edit', featureId: 'a' }])
    expect(ringOf(a.value[0])[2]).toEqual(at(250, 260))
  })

  it('lets the map pan when the press starts on empty map', () => {
    const a = app([square])
    const down = a.event(700, 700)
    a.handlers().onMouseDown(down)
    expect(down.defaultPrevented).toBe(false)
  })

  it('commits a drag that is released outside the map, and only once', () => {
    const a = app([square], { selectSingle: true })
    a.handlers().onMouseDown(a.event(200, 200))
    a.handlers().onMouseMove(a.event(260, 260))
    fireOnWindow('mouseup')
    expect(a.changes).toHaveLength(1)
    expect(windowListenerCount()).toBe(0)
    a.handlers().onMouseUp(a.event(260, 260))
    expect(a.changes).toHaveLength(1)
  })

  it('releases a plain press outside the map without clicking', () => {
    const a = app([], { emptyTool: 'point' })
    a.handlers().onMouseDown(a.event(100, 100))
    fireOnWindow('mouseup', { button: 0 })
    expect(a.changes).toEqual([])
    expect(a.controller.store.getState().gesture).toBeNull()
    expect(windowListenerCount()).toBe(0)
  })

  it('does not end a drag on a right-button release', () => {
    const a = app([square], { selectSingle: true })
    a.handlers().onMouseDown(a.event(200, 200))
    a.handlers().onMouseMove(a.event(260, 260))
    fireOnWindow('mouseup', { button: 2 })
    expect(a.changes).toEqual([])
    expect(a.controller.store.getState().gesture).not.toBeNull()
  })

  it('sends a release outside the map to the latest onChange', () => {
    const a = app([square], { selectSingle: true })
    a.handlers().onMouseDown(a.event(200, 200))
    const laterRender: string[] = []
    createDrawHandlers(a.controller, {
      appValue: a.value,
      options: resolveOptions({}),
      onChange: () => laterRender.push('called'),
    }).mapHandlers.onMouseMove(a.event(260, 260))
    fireOnWindow('mouseup', { button: 0 })
    expect(laterRender).toEqual(['called'])
    expect(a.changes).toEqual([])
  })

  it('drops a drag when the window loses focus', () => {
    const a = app([square], { selectSingle: true })
    a.handlers().onMouseDown(a.event(200, 200))
    a.handlers().onMouseMove(a.event(260, 260))
    fireOnWindow('blur')
    expect(a.changes).toEqual([])
    expect(a.controller.store.getState().gesture).toBeNull()
    expect(windowListenerCount()).toBe(0)
  })
})

describe('touch', () => {
  it('drags with one finger and ignores the mouse events the browser replays', () => {
    const a = app([square], { selectSingle: true })
    const start = a.event(200, 200)
    a.handlers().onTouchStart(start)
    expect(start.defaultPrevented).toBe(true)
    a.handlers().onTouchMove(a.event(260, 260))
    a.handlers().onTouchEnd(a.event(260, 260))
    expect(a.changes).toHaveLength(1)

    a.handlers().onMouseDown(a.event(260, 260))
    a.handlers().onMouseMove(a.event(300, 300))
    a.handlers().onMouseUp(a.event(300, 300))
    expect(a.changes).toHaveLength(1)
  })

  it('gives the gesture up when a second finger touches the map', () => {
    const a = app([square], { selectSingle: true })
    a.handlers().onTouchStart(a.event(200, 200))
    a.handlers().onTouchMove(a.event(260, 260))
    a.handlers().onTouchStart({ ...a.event(300, 300), points: [{}, {}] })
    expect(a.controller.store.getState().gesture).toBeNull()
    a.handlers().onTouchEnd(a.event(300, 300))
    expect(a.changes).toEqual([])
  })
})

describe('settling', () => {
  const dragCorner = (a: ReturnType<typeof app>) => {
    a.handlers().onMouseDown(a.event(200, 200))
    a.handlers().onMouseMove(a.event(260, 260))
    a.handlers().onMouseUp(a.event(260, 260))
  }

  it('shows a committed change until the app applies it', () => {
    const a = app([square], { selectSingle: true }, { applyChanges: false })
    dragCorner(a)
    expect(a.value).toEqual([square])
    expect(ringOf(a.shown()[0])[2]).toEqual(at(260, 260))
  })

  it('builds the next edit on a change that has not arrived yet', () => {
    const a = app([square], { selectSingle: true }, { applyChanges: false })
    dragCorner(a)
    a.handlers().onMouseDown(a.event(100, 100))
    a.handlers().onMouseMove(a.event(60, 60))
    a.handlers().onMouseUp(a.event(60, 60))
    const ring = ringOf(a.shown()[0])
    expect(ring[0]).toEqual(at(60, 60))
    expect(ring[2]).toEqual(at(260, 260))
  })

  it('reverts a change the app never applies after a second, without any event', () => {
    const a = app([square], { selectSingle: true }, { applyChanges: false })
    dragCorner(a)
    vi.advanceTimersByTime(1500)
    expect(a.shown()).toEqual([square])
  })

  it('does not bring a change back when the app undoes it', () => {
    const a = app([square], { selectSingle: true })
    dragCorner(a)
    // Any later event sees that the app applied the change; then the app undoes it.
    a.handlers().onMouseMove(a.event(700, 700))
    a.value = [square]
    expect(a.shown()).toEqual([square])
  })
})

describe('snapping to lines of the map', () => {
  const snap = { source: 'basemap', sourceLayer: 'transportation' }
  const lineOf = (feature: DrawFeature | undefined) =>
    feature?.geometry.type === 'LineString' ? feature.geometry.coordinates : []

  it('puts new corners onto a street and shows where the next one would land', () => {
    const a = app([], { emptyTool: 'line', snap })
    a.handlers().onMouseMove(a.event(100, 308))
    expect(a.controller.store.getState().snap).toEqual({ position: at(100, 300), junction: false })
    a.click(100, 308)
    a.click(400, 292)
    a.handlers().onMouseDown(a.event(400, 292))
    a.handlers().onMouseUp(a.event(400, 292))
    expect(lineOf(a.value[0])).toEqual([at(100, 300), at(400, 300)])
  })

  it('asks only the line layers of the configured source and source layer', () => {
    queries.length = 0
    const a = app([], { emptyTool: 'line', snap })
    a.handlers().onMouseMove(a.event(100, 308))
    expect(queries.at(-1)?.layers).toEqual(['road-minor'])
  })

  it('leaves a corner where it is when no street is near, or while Alt is held', () => {
    const a = app([], { emptyTool: 'point', snap })
    a.click(100, 500)
    expect(a.value[0]?.geometry.coordinates).toEqual(at(100, 500))

    const b = app([], { emptyTool: 'point', snap })
    b.handlers().onMouseDown(b.event(100, 308, { altKey: true }))
    b.handlers().onMouseUp(b.event(100, 308, { altKey: true }))
    expect(b.value[0]?.geometry.coordinates).toEqual(at(100, 308))
  })

  it('snaps a corner that is dragged, but not a shape that is moved', () => {
    const a = app([square], { selectSingle: true, snap })
    a.handlers().onMouseDown(a.event(200, 200))
    a.handlers().onMouseMove(a.event(240, 250))
    a.handlers().onMouseMove(a.event(260, 305))
    a.handlers().onMouseUp(a.event(260, 305))
    expect(ringOf(a.value[0])[2]).toEqual(at(260, 300))

    const b = app([square], { snap, moveBy: { polygon: 'body' } })
    b.handlers().onMouseDown(b.event(150, 150))
    b.handlers().onMouseMove(b.event(150, 200))
    b.handlers().onMouseMove(b.event(150, 255))
    b.handlers().onMouseUp(b.event(150, 255))
    // Moved by exactly the pointer's 105 px, although the street lies along the way.
    expect(ringOf(b.value[0])[0]).toEqual(at(100, 205))
  })

  it('does not snap while nothing would place a corner', () => {
    const a = app([square], { snap })
    a.handlers().onMouseMove(a.event(500, 302))
    expect(a.controller.store.getState().snap).toBeNull()
  })
})

describe('undo and redo', () => {
  const drawTriangle = (a: ReturnType<typeof app>, x = 100) => {
    a.controller.store.setState({ tool: 'polygon' })
    a.click(x, 100)
    a.click(x + 100, 100)
    a.click(x + 100, 200)
    a.click(x, 100)
  }
  const dragCorner = (a: ReturnType<typeof app>, from: [number, number], to: [number, number]) => {
    a.handlers().onMouseDown(a.event(...from))
    a.handlers().onMouseMove(a.event(...to))
    a.handlers().onMouseUp(a.event(...to))
    vi.advanceTimersByTime(1000)
  }

  it('steps back and forth through added, edited and deleted shapes', () => {
    const a = app([], { history: createDrawHistory() })
    drawTriangle(a)
    const added = a.value
    dragCorner(a, [100, 100], [50, 50])
    const edited = a.value
    expect(edited).not.toEqual(added)
    a.draw().replace([])
    expect(a.value).toEqual([])

    a.draw().undo()
    expect(a.value).toEqual(edited)
    a.draw().undo()
    expect(a.value).toEqual(added)
    a.draw().undo()
    expect(a.value).toEqual([])
    a.draw().undo()
    expect(a.value).toEqual([])

    a.draw().redo()
    a.draw().redo()
    expect(a.value).toEqual(edited)
    expect(a.changes.map((meta) => meta.reason)).toEqual([
      'add',
      'edit',
      'replace',
      'undo',
      'undo',
      'undo',
      'redo',
      'redo',
    ])
  })

  it('drops the steps to redo when something new is drawn', () => {
    const history = createDrawHistory()
    const a = app([], { history })
    drawTriangle(a)
    a.draw().undo()
    drawTriangle(a, 400)
    expect(history.store.getState().future).toEqual([])
    a.draw().redo()
    expect(a.value).toHaveLength(1)
  })

  it('undoes twice before the app has applied the first step', () => {
    const a = app([], { history: createDrawHistory() })
    drawTriangle(a)
    const added = a.value
    dragCorner(a, [100, 100], [50, 50])
    // One render's handlers: `value` does not change between the two calls.
    const { undo } = a.draw()
    undo()
    expect(a.value).toEqual(added)
    undo()
    expect(a.value).toEqual([])
  })

  it('ignores the steps once the app shows other shapes', () => {
    const history = createDrawHistory()
    const a = app([], { history, selectSingle: true })
    drawTriangle(a)
    // The app opened another record.
    a.value = [square]
    a.draw().undo()
    expect(a.value).toEqual([square])

    // The next change starts a new history on that record.
    dragCorner(a, [100, 100], [50, 50])
    expect(history.store.getState().past).toEqual([[square]])
    a.draw().undo()
    expect(a.value).toEqual([square])
  })

  it('keeps the steps when the app hands the shapes back with other ids', () => {
    const a = app([], { history: createDrawHistory() })
    drawTriangle(a)
    a.value = a.value.map((feature) => ({ ...feature, id: 'part-0' }))
    a.draw().undo()
    expect(a.value).toEqual([])
  })

  it('offers the steps only under the key they were recorded with', () => {
    const history = createDrawHistory()
    const a = app([square], { history, historyKey: 'entry-1', selectSingle: true })
    dragCorner(a, [100, 100], [50, 50])
    const edited = a.value

    // Another record with the very same shapes.
    a.historyKey = 'entry-2'
    a.draw().undo()
    expect(a.value).toEqual(edited)

    a.historyKey = 'entry-1'
    a.draw().undo()
    expect(a.value).toEqual([square])
  })

  it('keeps no more steps than the limit', () => {
    const history = createDrawHistory({ limit: 2 })
    const a = app([square], { history, selectSingle: true })
    dragCorner(a, [100, 100], [90, 90])
    dragCorner(a, [90, 90], [80, 80])
    dragCorner(a, [80, 80], [70, 70])
    expect(history.store.getState().past).toHaveLength(2)
  })

  it('steps through the corners while a shape is drawn, without a history', () => {
    const a = app()
    a.controller.store.setState({ tool: 'line' })
    a.click(100, 100)
    a.click(200, 100)
    a.click(300, 100)
    const corners = () => a.controller.store.getState().draft?.coordinates

    a.draw().undo()
    expect(corners()).toEqual([at(100, 100), at(200, 100)])
    a.draw().redo()
    expect(corners()).toEqual([at(100, 100), at(200, 100), at(300, 100)])

    a.draw().undo()
    a.click(250, 150)
    // A new corner was placed: the one taken back is gone.
    a.draw().redo()
    expect(corners()).toEqual([at(100, 100), at(200, 100), at(250, 150)])

    a.draw().undo()
    a.draw().undo()
    a.draw().undo()
    expect(a.controller.store.getState().draft).toBeNull()
    expect(a.changes).toEqual([])
  })

  it('tells the app about a step once the map has shown it, and about a drag at once', () => {
    const a = app([], { history: createDrawHistory(), selectSingle: true })
    drawTriangle(a)
    const shown: (() => void)[] = []
    a.controller.setWhenShown((done) => {
      shown.push(done)
    })

    // The drag was on the map as a preview already.
    dragCorner(a, [100, 100], [50, 50])
    expect(a.changes.map((meta) => meta.reason)).toEqual(['add', 'edit'])
    const edited = a.value

    a.draw().undo()
    expect(a.value).toEqual(edited)
    expect(a.shown()).not.toEqual(edited)
    // A second step does not wait behind the first.
    a.draw().undo()
    expect(a.changes.map((meta) => meta.reason)).toEqual(['add', 'edit', 'undo'])
    shown.at(-1)?.()
    expect(a.changes.map((meta) => meta.reason)).toEqual(['add', 'edit', 'undo', 'undo'])
    expect(a.value).toEqual([])

    a.draw().redo()
    // `<DrawLayers>` is gone: nothing is lost.
    a.controller.setWhenShown(null)
    expect(a.value).toHaveLength(1)
  })

  it('does nothing while a corner is dragged', () => {
    const a = app([], { history: createDrawHistory() })
    drawTriangle(a)
    a.handlers().onMouseDown(a.event(100, 100))
    a.handlers().onMouseMove(a.event(50, 50))
    a.draw().undo()
    expect(a.value).toHaveLength(1)
    a.handlers().onMouseUp(a.event(50, 50))
    expect(a.changes.map((meta) => meta.reason)).toEqual(['add', 'edit'])
  })
})

describe('changes in quick succession', () => {
  /** A map that takes its time to show a change, as `<DrawLayers>` reports it. */
  const slowMap = (a: ReturnType<typeof app>) => {
    let done: (() => void) | null = null
    a.controller.setWhenShown((next) => {
      done = next
    })
    return () => done?.()
  }
  const click = (a: ReturnType<typeof app>, x: number, y: number) => {
    a.handlers().onMouseDown(a.event(x, y))
    a.handlers().onMouseUp(a.event(x, y))
    vi.advanceTimersByTime(100)
  }

  it('keeps every shape while the app is still catching up', () => {
    const a = app([], { keepTool: true })
    const show = slowMap(a)
    a.controller.store.setState({ tool: 'point' })
    click(a, 100, 100)
    click(a, 200, 100)
    click(a, 300, 100)
    expect(a.shown()).toHaveLength(3)
    show()
    expect(a.value).toHaveLength(3)
  })

  it('takes every undo of a held key', () => {
    const history = createDrawHistory()
    const a = app([], { keepTool: true, history })
    a.controller.store.setState({ tool: 'point' })
    for (const x of [100, 200, 300, 400, 500]) a.click(x, 100)
    expect(a.value).toHaveLength(5)
    const show = slowMap(a)
    for (let step = 0; step < 4; step++) a.draw().undo()
    show()
    expect(a.value).toHaveLength(1)
  })

  it('also when the app stores the shapes under ids of its own', () => {
    const a = app([], { keepTool: true })
    const show = slowMap(a)
    a.controller.store.setState({ tool: 'point' })
    click(a, 100, 100)
    click(a, 200, 100)
    a.value = a.value.map((feature, index) => ({ ...feature, id: `part-${index}` }))
    click(a, 300, 100)
    show()
    expect(a.value).toHaveLength(3)
  })
})

describe('snapping while the style loads', () => {
  it('places the corner without a snap', () => {
    const a = app([], { emptyTool: 'line', snap: { source: 'basemap' } })
    const event = (x: number, y: number) => {
      const result = a.event(x, y)
      return { ...result, target: { ...map, getStyle: () => undefined } }
    }
    expect(() => a.handlers().onMouseDown(event(100, 298))).not.toThrow()
    a.handlers().onMouseUp(event(100, 298))
    expect(a.controller.store.getState().draft?.coordinates).toEqual([at(100, 298)])
  })
})

describe('undo and the properties of the app', () => {
  it('keeps a property the app changed on its own', () => {
    const a = app([square], { selectSingle: true, history: createDrawHistory() })
    const drag = (from: [number, number], to: [number, number]) => {
      a.handlers().onMouseDown(a.event(...from))
      a.handlers().onMouseMove(a.event(...to))
      a.handlers().onMouseUp(a.event(...to))
      vi.advanceTimersByTime(1500)
    }
    drag([200, 200], [260, 260])
    a.value = a.value.map((feature) => ({ ...feature, properties: { name: 'Park' } }))
    drag([100, 100], [60, 60])
    a.draw().undo()
    a.draw().undo()
    expect(a.value).toEqual([{ ...square, properties: { name: 'Park' } }])
    a.draw().redo()
    expect(a.value[0]?.properties).toEqual({ name: 'Park' })
  })

  it('takes back a property change made through replace()', () => {
    const a = app([square], { history: createDrawHistory() })
    a.draw().replace([{ ...square, properties: { name: 'Park' } }])
    a.draw().undo()
    expect(a.value).toEqual([square])
  })

  it('takes back a replace() even when the app added a key of its own since', () => {
    const a = app([square], { history: createDrawHistory() })
    a.draw().replace([{ ...square, properties: { name: 'Park' } }])
    a.value = a.value.map((feature) => ({
      ...feature,
      properties: { ...feature.properties, updatedAt: 1 },
    }))
    a.draw().undo()
    expect(a.value).toEqual([{ ...square, properties: { updatedAt: 1 } }])
  })

  it('does not mix up shapes that the app numbers by position', () => {
    const numbered = (names: string[]) =>
      names.map((name, index) => ({
        type: 'Feature' as const,
        id: `part-${index}`,
        properties: { name },
        geometry: { type: 'Point' as const, coordinates: at(name.charCodeAt(0), 100) },
      }))
    const a = app(numbered(['a', 'b', 'c']), { history: createDrawHistory() })
    a.draw().replace(a.value.slice(1))
    a.value = numbered(['b', 'c'])
    a.draw().undo()
    expect(a.value.map((feature) => feature.properties?.name)).toEqual(['a', 'b', 'c'])
  })
})

describe('the app after it has caught up', () => {
  it('shows and keeps its own change right away', () => {
    const history = createDrawHistory()
    const a = app([square], { selectSingle: true, history }, { applyChanges: false })
    const values = [a.value]
    const step = (change: () => void) => {
      change()
      values.push(a.shown())
    }
    const drag = (from: [number, number], to: [number, number]) => () => {
      a.handlers().onMouseDown(a.event(...from))
      a.handlers().onMouseMove(a.event(...to))
      a.handlers().onMouseUp(a.event(...to))
    }
    step(drag([200, 200], [260, 260]))
    step(drag([100, 100], [60, 60]))
    step(() => a.draw().undo())
    step(() => a.draw().undo())
    step(() => a.draw().redo())
    // The app applies one change after the other; every render lets the store catch up.
    for (const value of values.slice(1)) {
      a.value = value
      a.handlers().onMouseMove(a.event(700, 700))
    }
    a.value = a.value.map((feature) => ({ ...feature, properties: { name: 'Neu' } }))
    expect(a.shown()).toEqual(a.value)
  })

  it('still gives up after a second when it stops halfway', () => {
    const a = app([], { keepTool: true }, { applyChanges: false })
    a.draw().replace([square])
    a.draw().replace([])
    a.value = [square]
    a.handlers().onMouseMove(a.event(700, 700))
    expect(a.shown()).toEqual([])
    vi.advanceTimersByTime(1500)
    expect(a.shown()).toEqual([square])
  })
})
