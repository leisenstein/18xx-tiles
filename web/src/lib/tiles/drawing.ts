// Turns a tile definition into a list of shapes to draw (DESIGN.md section 10).
// Ported from render_tile in reference/build_pdf.py, restyled as "deep print" (style B, after Phase 4): deeper fills (colors.ts), a bold dark edge
// with a light inner ring, track with a light casing, bolder cities, and revenue in black circles.
// Order of work: place the nodes; lay out every track; then place what must avoid the track (town bars, unconnected markers such as the coal and
// oil triangles); then draw the track, re-inking where tracks merge into one side so they read as one line; then nodes, revenue, labels, outline.
//
// The math works in "y up" coordinates like the prototype (angle 0 = right,
// angles grow counterclockwise). SVG's y axis points down, so every point is
// flipped (y -> height - y) when the shape is added.
import { shade, tileFills } from './colors'
import { parseDefinition, revenueText } from './parse'

export type Point = [number, number]

export type Shape =
  | {
      kind: 'polygon'
      points: Point[]
      fill?: string
      stroke?: string
      strokeWidth?: number
      dash?: number[]
    }
  | {
      kind: 'polyline'
      points: Point[]
      stroke: string
      strokeWidth: number
      dash?: number[]
    }
  | {
      kind: 'circle'
      center: Point
      r: number
      fill: string
      stroke?: string
      strokeWidth?: number
    }
  | {
      kind: 'text'
      at: Point
      text: string
      size: number
      bold: boolean
      fill: string
    }

export interface TileDrawing {
  width: number
  height: number
  shapes: Shape[]
}

// A city, town, junction, offboard, pass, or halt, referred to by paths as "_0", "_1", ... in the order they appear in the definition.
// Every node type must be listed in NODE_KINDS: a missing one (halt, before Phase 4 follow-up) shifts the numbering, so paths attach to the wrong node.
const NODE_KINDS = ['city', 'town', 'junction', 'offboard', 'pass', 'halt']

interface TileNode {
  kind: string
  symbol: string | undefined // halt only: the mark shown in its circle, e.g. "£" or "⚒"
  slots: number
  revenue: string | null
  loc: string | undefined
  edges: number[] // edges this node connects to
  neighbors: number[] // other nodes this node connects to
  pos: Point | null
  // Set for a town on a single edge-to-edge curve: the curve, and its direction at the town.
  through: { curve: [Point, Point, Point, Point]; angle: number } | null
}

const rad = (deg: number) => (deg * Math.PI) / 180

// Edge numbering per TILES.md: 0 bottom, 1 lower-left, 2 upper-left, 3 top, 4 upper-right, 5 lower-right.
const edgeAngle = (edge: number) => rad(-90 - 60 * edge)

// Point on a cubic Bezier curve at t (0..1).
function bezier([p0, p1, p2, p3]: [Point, Point, Point, Point], t: number): Point {
  const u = 1 - t
  return [
    u ** 3 * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t ** 3 * p3[0],
    u ** 3 * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t ** 3 * p3[1],
  ]
}

const isNodeRef = (ref: string) => ref.startsWith('_')

// Cut a convex polygon down to the part where n·p <= limit (one step of Sutherland-Hodgman clipping). Used to keep stripes inside the hex.
function clipHalfPlane(polygon: Point[], [nx, ny]: Point, limit: number): Point[] {
  const out: Point[] = []
  const side = ([x, y]: Point) => nx * x + ny * y - limit
  polygon.forEach((current, i) => {
    const next = polygon[(i + 1) % polygon.length]
    const sc = side(current)
    const sn = side(next)
    if (sc <= 0) out.push(current)
    if (sc * sn < 0) {
      const t = sc / (sc - sn)
      out.push([current[0] + (next[0] - current[0]) * t, current[1] + (next[1] - current[1]) * t])
    }
  })
  return out
}

// Style B colors and line widths (in drawing units; a tile is 100 wide).
const INK = '#1A1A1A' // track, city outlines, revenue circles
const CASING = '#FFF8DC' // light edging under track
const EDGE_WIDTH = 2.2 // bold outer edge
const RING_WIDTH = 1.1 // light ring just inside the edge

// Rough text width; SVG cannot measure text before it is drawn.
const textWidth = (text: string, size: number, bold: boolean) => text.length * size * (bold ? 0.6 : 0.55)

export function buildTileDrawing(code: string, color: string, size: number, number?: string): TileDrawing {
  const R = size / 2 - 1 // corner radius
  const a = (R * Math.sqrt(3)) / 2 // center to edge midpoint
  const width = size
  const height = 2 * a + 2
  const cx = width / 2
  const cy = height / 2
  const shapes: Shape[] = []

  // Convert from y-up math to SVG coordinates.
  const flip = ([x, y]: Point): Point => [x, height - y]
  const add = (shape: Shape) => {
    if (shape.kind === 'circle') shapes.push({ ...shape, center: flip(shape.center) })
    else if (shape.kind === 'text') shapes.push({ ...shape, at: flip(shape.at) })
    else shapes.push({ ...shape, points: shape.points.map(flip) })
  }

  // Hex corners (flat top: corners at 0, 60, ... degrees).
  const corners: Point[] = Array.from({ length: 6 }, (_, i) => [cx + R * Math.cos(rad(60 * i)), cy + R * Math.sin(rad(60 * i))])

  // Background: one fill, or two halves (left first color, right second).
  const fills = tileFills(color)
  if (fills.length === 1) {
    add({ kind: 'polygon', points: corners, fill: fills[0] })
  } else {
    add({
      kind: 'polygon',
      fill: fills[0],
      points: [
        [cx, cy + a],
        [cx - R / 2, cy + a],
        [cx - R, cy],
        [cx - R / 2, cy - a],
        [cx, cy - a],
      ],
    })
    add({
      kind: 'polygon',
      fill: fills[1],
      points: [
        [cx, cy + a],
        [cx + R / 2, cy + a],
        [cx + R, cy],
        [cx + R / 2, cy - a],
        [cx, cy - a],
      ],
    })
  }

  // Sort the definition's parts into nodes, paths, labels, borders, stripes, and other text.
  const nodes: TileNode[] = []
  const paths: Record<string, string>[] = []
  const labels: string[] = []
  const extras: string[] = []
  const borders: Record<string, string>[] = []
  let stripes: string | undefined
  let frame: string | undefined
  for (const { type, values } of parseDefinition(code)) {
    if (NODE_KINDS.includes(type)) {
      const slots = Number.parseInt(values.slots ?? '1', 10)
      nodes.push({
        kind: type,
        symbol: values.symbol,
        slots: Number.isNaN(slots) ? 1 : slots,
        revenue: revenueText(values.revenue),
        loc: values.loc,
        edges: [],
        neighbors: [],
        pos: null,
        through: null,
      })
    } else if (type === 'path') {
      paths.push(values)
    } else if (type === 'label') {
      const label = Object.keys(values)[0]
      if (label) labels.push(label)
    } else if (type === 'frame') {
      frame = values.color
    } else if (type === 'border') {
      borders.push(values)
    } else if (type === 'stripes') {
      stripes = values.color
    } else if (type === 'upgrade') {
      extras.push('$' + (values.cost ?? '?'))
    } else if (type === 'icon') {
      extras.push('icon:' + (values.image ?? '?').split('/').pop())
    } else if (type === 'future_label') {
      extras.push('future ' + (values.label ?? '?') + (values.color ? ` (${values.color})` : ''))
    }
    // Other part types are ignored (DESIGN.md: unknown parts must not break the tile).
  }

  // Stripes: diagonal bands of a second color over the background (for example 1858's Swiss mountain hexes). Each band is the hex cut down to the
  // strip between two parallel lines, so nothing is drawn outside the hex.
  if (stripes) {
    const fill = tileFills(stripes)[0] ?? stripes
    const normal: Point = [Math.cos(rad(30)), Math.sin(rad(30))] // bands run at 120 degrees
    const band = 0.14 * a
    for (let offset = -R; offset < R; offset += 2 * band) {
      const strip = clipHalfPlane(
        clipHalfPlane(corners, normal, normal[0] * cx + normal[1] * cy + offset + band),
        [-normal[0], -normal[1]],
        -(normal[0] * cx + normal[1] * cy + offset),
      )
      if (strip.length >= 3) add({ kind: 'polygon', points: strip, fill })
    }
  }

  const nodeAt = (ref: string): TileNode | undefined => nodes[Number.parseInt(ref.slice(1), 10)]
  const edgeOf = (ref: string) => Math.trunc(Number.parseFloat(ref))
  const edgeMidpoint = (edge: number): Point => [cx + a * Math.cos(edgeAngle(edge)), cy + a * Math.sin(edgeAngle(edge))]
  // Move a point toward the center by k.
  const inward = ([x, y]: Point, k: number): Point => [x + ((cx - x) / a) * k, y + ((cy - y) / a) * k]

  // Record what each node connects to.
  for (const path of paths) {
    const ends = [path.a ?? '', path.b ?? '']
    for (const [from, to] of [ends, [...ends].reverse()]) {
      if (!isNodeRef(from)) continue
      const node = nodeAt(from)
      if (!node) continue
      if (isNodeRef(to)) node.neighbors.push(Number.parseInt(to.slice(1), 10))
      else if (to !== '') node.edges.push(edgeOf(to))
    }
  }

  // Place nodes (the definition language leaves this to the renderer).
  // A node with no track at all and no loc (for example the coal and oil markers on 1817-style tiles) is placed later, in the clearest spot left by
  // the track, so it never sits on top of it.
  const isLoose = (node: TileNode) =>
    paths.length > 0 && node.kind !== 'junction' && node.edges.length === 0 && node.neighbors.length === 0 && (node.loc === undefined || node.loc === '')
  const realNodes = nodes.filter((n) => n.kind !== 'junction' && !isLoose(n))
  for (const node of nodes) {
    const loc = node.loc
    if (isLoose(node)) {
      continue
    } else if (node.kind === 'junction' || loc === 'center') {
      node.pos = [cx, cy]
    } else if (loc !== undefined && loc !== '') {
      // Integer loc: toward that edge. "x.5": toward that corner.
      const f = Number.parseFloat(loc)
      const [angle, r] = Number.isInteger(f) ? [edgeAngle(f), 0.55 * a] : [rad(-90 - 60 * f), 0.55 * R]
      node.pos = [cx + r * Math.cos(angle), cy + r * Math.sin(angle)]
    } else if ((node.kind === 'town' || node.kind === 'halt') && node.edges.length === 2 && node.neighbors.length === 0) {
      // A town or halt on a curve between two edges sits in the middle of the curve.
      const p0 = edgeMidpoint(node.edges[0])
      const p3 = edgeMidpoint(node.edges[1])
      const curve: [Point, Point, Point, Point] = [p0, inward(p0, 0.5 * a), inward(p3, 0.5 * a), p3]
      node.pos = bezier(curve, 0.5)
      const q1 = bezier(curve, 0.45)
      const q2 = bezier(curve, 0.55)
      node.through = { curve, angle: Math.atan2(q2[1] - q1[1], q2[0] - q1[0]) }
    } else if (realNodes.length === 1) {
      node.pos = [cx, cy]
    } else if (node.edges.length > 0) {
      // Toward the average direction of its edges.
      const vx = node.edges.reduce((s, e) => s + Math.cos(edgeAngle(e)), 0)
      const vy = node.edges.reduce((s, e) => s + Math.sin(edgeAngle(e)), 0)
      const length = Math.hypot(vx, vy)
      node.pos = length < 1e-6 ? [cx, cy] : [cx + (vx / length) * 0.5 * a, cy + (vy / length) * 0.5 * a]
    }
  }

  // Nodes with no edges and no loc that do connect to other nodes: spread opposite the placed ones.
  const unplaced = nodes.filter((n) => n.pos === null && !isLoose(n))
  if (unplaced.length > 0) {
    const placed = nodes.map((n) => n.pos).filter((p): p is Point => p !== null && (p[0] !== cx || p[1] !== cy))
    let base = rad(90)
    if (placed.length > 0) {
      const mx = placed.reduce((s, p) => s + p[0] - cx, 0)
      const my = placed.reduce((s, p) => s + p[1] - cy, 0)
      if (Math.hypot(mx, my) > 1e-6) base = Math.atan2(-my, -mx)
    }
    unplaced.forEach((node, i) => {
      const angle = base + (i - (unplaced.length - 1) / 2) * rad(60)
      node.pos = [cx + 0.5 * a * Math.cos(angle), cy + 0.5 * a * Math.sin(angle)]
    })
  }

  // Nudge nodes that landed on exactly the same spot.
  const seen = new Set<string>()
  for (const node of nodes) {
    if (node.pos === null) continue
    const [x, y] = node.pos
    const key = `${x.toFixed(1)},${y.toFixed(1)}`
    if (seen.has(key) && node.kind !== 'junction') node.pos = [x, y - 0.45 * a]
    seen.add(key)
  }
  const posOf = (node: TileNode) => node.pos as Point

  // Track. Styles: broad = solid; narrow/thin = thinner dashed; dual = black with white dashed center.
  const occupied: Point[] = []
  const lw = 0.13 * a
  const casingWidth = lw * 1.55

  // 1. Lay out every track as a line of points, remembering which sides it runs to (ends), and for a town's through-curve, the town (so the town's
  //    bar can avoid the other track).
  interface Track {
    points: Point[]
    track: string
    ends: number[] // sides the track starts or ends at
    town: TileNode | null
  }
  const tracks: Track[] = []
  const curvePoints = (curve: [Point, Point, Point, Point], segments = 24): Point[] =>
    Array.from({ length: segments + 1 }, (_, i) => bezier(curve, i / segments))

  const laidThrough = new Set<TileNode>()
  for (const path of paths) {
    const A = path.a ?? ''
    const B = path.b ?? ''
    const track = path.track ?? 'broad'
    if (!isNodeRef(A) && !isNodeRef(B)) {
      // Edge to edge: a curve pulled toward the center.
      const p0 = edgeMidpoint(edgeOf(A))
      const p3 = edgeMidpoint(edgeOf(B))
      tracks.push({ points: curvePoints([p0, inward(p0, 0.5 * a), inward(p3, 0.5 * a), p3]), track, ends: [edgeOf(A), edgeOf(B)], town: null })
    } else if (isNodeRef(A) && isNodeRef(B)) {
      // Node to node: straight.
      const n1 = nodeAt(A)
      const n2 = nodeAt(B)
      if (n1?.pos && n2?.pos) tracks.push({ points: [n1.pos, n2.pos], track, ends: [], town: null })
    } else {
      // Edge to node: curve into the node (or the town's through-curve, laid once).
      const node = nodeAt(isNodeRef(A) ? A : B)
      if (!node?.pos) continue
      const edge = edgeOf(isNodeRef(A) ? B : A)
      if (node.through) {
        if (!laidThrough.has(node)) {
          laidThrough.add(node)
          tracks.push({ points: curvePoints(node.through.curve), track, ends: node.edges.slice(0, 2), town: node })
        }
        continue
      }
      const p0 = edgeMidpoint(edge)
      const q = node.pos
      const distance = Math.hypot(q[0] - p0[0], q[1] - p0[1])
      tracks.push({ points: curvePoints([p0, inward(p0, Math.min(0.45 * a, distance * 0.5)), q, q]), track, ends: [edge], town: null })
    }
  }

  // Shortest distance from a point to a line of points (segment by segment).
  const distanceToLine = ([px, py]: Point, line: Point[]) => {
    let best = Infinity
    for (let i = 0; i + 1 < line.length; i++) {
      const [x1, y1] = line[i]
      const [x2, y2] = line[i + 1]
      const dx = x2 - x1
      const dy = y2 - y1
      const length2 = dx * dx + dy * dy
      const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / length2))
      best = Math.min(best, Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy)))
    }
    return line.length === 1 ? Math.hypot(px - line[0][0], py - line[0][1]) : best
  }

  // 2. Towns on a through-curve: slide each one along its curve to the spot where its bar (drawn across the track, at right angles to it) stays
  //    clearest of every other track and of the other towns' bars. The middle of the curve wins whenever it is clear.
  const townBarHalf = 0.2 * a
  const townBarWidth = 0.065 * a
  const placedBars: Point[][] = []
  for (const own of tracks.filter((t) => t.town !== null)) {
    const node = own.town!
    const curve = node.through!.curve
    const others = tracks.filter((t) => t !== own).map((t) => t.points)
    const need = casingWidth / 2 + townBarWidth
    let choice: { t: number; clear: number } | null = null
    for (const t of [0.5, 0.44, 0.56, 0.38, 0.62, 0.32, 0.68, 0.26, 0.74]) {
      const at = bezier(curve, t)
      const ahead = bezier(curve, Math.min(1, t + 0.01))
      const behind = bezier(curve, Math.max(0, t - 0.01))
      const across = Math.atan2(ahead[1] - behind[1], ahead[0] - behind[0]) + Math.PI / 2
      const bar: Point[] = [-1, -0.5, 0, 0.5, 1].map((k) => [at[0] + k * townBarHalf * Math.cos(across), at[1] + k * townBarHalf * Math.sin(across)])
      const clear = Math.min(...bar.map((p) => Math.min(...others.map((line) => distanceToLine(p, line)), ...placedBars.map((b) => distanceToLine(p, b)))))
      if (choice === null || clear > choice.clear + 0.01 * a) choice = { t, clear }
      if (clear >= need && t === 0.5) break
    }
    const t = choice!.t
    const at = bezier(curve, t)
    const ahead = bezier(curve, Math.min(1, t + 0.01))
    const behind = bezier(curve, Math.max(0, t - 0.01))
    node.pos = at
    node.through = { curve, angle: Math.atan2(ahead[1] - behind[1], ahead[0] - behind[0]) }
    const across = node.through.angle + Math.PI / 2
    placedBars.push([-1, 1].map((k) => [at[0] + k * townBarHalf * Math.cos(across), at[1] + k * townBarHalf * Math.sin(across)]))
  }

  // 3. Loose nodes (no track, no loc): the clearest spot inside the hex, away from the track, the other nodes, and the tile number's corner.
  const numberCorner: Point = [cx + 0.78 * R * Math.cos(rad(-60)), cy + 0.78 * R * Math.sin(rad(-60))]
  for (const node of nodes.filter(isLoose)) {
    const avoid: Point[] = [numberCorner, ...nodes.filter((n) => n !== node && n.pos !== null).map((n) => n.pos as Point)]
    let best: Point = [cx, cy]
    let bestClear = -1
    for (const r of [0.3, 0.42, 0.54, 0.64]) {
      for (let deg = 0; deg < 360; deg += 15) {
        const p: Point = [cx + r * a * Math.cos(rad(deg)), cy + r * a * Math.sin(rad(deg))]
        const clear = Math.min(...tracks.map((t) => distanceToLine(p, t.points)), ...avoid.map((q) => Math.hypot(p[0] - q[0], p[1] - q[1]) - 0.15 * a))
        if (clear > bestClear) {
          bestClear = clear
          best = p
        }
      }
    }
    node.pos = best
  }

  // 4. Draw. Each track gets a light casing first, so it stands out from the deeper fills; where tracks cross, the later one is drawn over the
  //    earlier one, its casing leaving a small gap.
  const inkTrack = (points: Point[], track: string) => {
    if (track === 'narrow' || track === 'thin') {
      add({ kind: 'polyline', points, stroke: INK, strokeWidth: lw * 0.55, dash: [lw * 0.9, lw * 0.6] })
    } else {
      add({ kind: 'polyline', points, stroke: INK, strokeWidth: lw })
      if (track === 'dual') add({ kind: 'polyline', points, stroke: 'white', strokeWidth: lw * 0.3, dash: [lw * 0.6, lw * 0.6] })
    }
  }
  for (const { points, track } of tracks) {
    add({ kind: 'polyline', points, stroke: CASING, strokeWidth: track === 'narrow' || track === 'thin' ? lw : casingWidth })
    inkTrack(points, track)
    occupied.push(...points)
  }

  // 5. Tracks that run into the same side leave it as one line and then split. Drawn one after another, the later one's casing would cut a light
  //    seam into the earlier one where they still overlap, so the shared stretch of each is inked again on top: from the side until the tracks are
  //    a full casing width apart. Crossings away from the sides are left as drawn above.
  for (let edge = 0; edge < 6; edge++) {
    const atEdge = tracks.filter((t) => t.ends.includes(edge))
    if (atEdge.length < 2) continue
    const start = edgeMidpoint(edge)
    // Each track's points, starting from this side.
    const fromSide = atEdge.map((t) => {
      const first = t.points[0]
      const startsHere = Math.hypot(first[0] - start[0], first[1] - start[1]) < 0.01 * a
      return { track: t.track, points: startsHere ? t.points : [...t.points].reverse() }
    })
    // Tracks that do not use this side: the re-inked stretch stops before it reaches one, so a crossing keeps its over-and-under look.
    const crossers = tracks.filter((t) => !t.ends.includes(edge)).map((t) => t.points)
    for (const own of fromSide) {
      const others = fromSide.filter((o) => o !== own).map((o) => o.points)
      let last = 0
      for (let i = 0; i < own.points.length; i++) {
        const p = own.points[i]
        if (crossers.some((line) => distanceToLine(p, line) < casingWidth)) break
        if (Math.min(...others.map((line) => distanceToLine(p, line))) < casingWidth) last = i
        else break
      }
      if (last > 0) inkTrack(own.points.slice(0, last + 2), own.track)
    }
  }

  // Optional colored frame just inside the edge.
  if (frame) {
    const inset = R - 0.07 * a
    const framePoints: Point[] = Array.from({ length: 6 }, (_, i) => [cx + inset * Math.cos(rad(60 * i)), cy + inset * Math.sin(rad(60 * i))])
    add({
      kind: 'polygon',
      points: framePoints,
      stroke: frame,
      strokeWidth: 0.12 * a,
    })
  }

  // Nodes. "badges" are nodes that may show a revenue circle, with their size.
  const cr = 0.23 * a // city slot radius
  const badges: { node: TileNode; extent: number }[] = []
  const cityDiscs: { node: TileNode; at: Point; r: number }[] = [] // revenue circles must not sit on another city
  for (const node of nodes) {
    const [x, y] = posOf(node)
    if (node.kind === 'city') {
      const s = Math.min(Math.max(node.slots, 1), 4) // slots:0 draws as one slot
      const offsets: Point[] =
        s === 1
          ? [[0, 0]]
          : s === 2
            ? [
                [-cr, 0],
                [cr, 0],
              ]
            : s === 3
              ? [
                  [-cr, -cr * 0.58],
                  [cr, -cr * 0.58],
                  [0, cr * 1.15],
                ]
              : [
                  [-cr, -cr],
                  [cr, -cr],
                  [-cr, cr],
                  [cr, cr],
                ]
      if (s === 2) {
        add({
          kind: 'polygon',
          fill: 'white',
          points: [
            [x - cr, y - cr],
            [x + cr, y - cr],
            [x + cr, y + cr],
            [x - cr, y + cr],
          ],
        })
      }
      if (s >= 3) {
        add({
          kind: 'circle',
          center: [x, y],
          r: cr * (s === 3 ? 1.85 : 2.2),
          fill: 'white',
          stroke: INK,
          strokeWidth: 1.2,
        })
      }
      for (const [ox, oy] of offsets) {
        add({
          kind: 'circle',
          center: [x + ox, y + oy],
          r: cr,
          fill: 'white',
          stroke: INK,
          strokeWidth: 1.6,
        })
      }
      const extent = cr * (s === 1 ? 1 : 2.2)
      for (let deg = 0; deg < 360; deg += 30) {
        occupied.push([x + extent * Math.cos(rad(deg)), y + extent * Math.sin(rad(deg))])
      }
      occupied.push([x, y])
      // Each space's center and rim too, so a label or revenue circle never lands inside a space of a large city.
      for (const [ox, oy] of offsets) {
        occupied.push([x + ox, y + oy])
        for (let deg = 0; deg < 360; deg += 45) occupied.push([x + ox + cr * Math.cos(rad(deg)), y + oy + cr * Math.sin(rad(deg))])
      }
      badges.push({ node, extent })
      cityDiscs.push({ node, at: [x, y], r: extent })
    } else if (node.kind === 'town') {
      let extent: number
      if (node.through) {
        // A bar across the track.
        const angle = node.through.angle + Math.PI / 2
        const hl = townBarHalf
        const hw = townBarWidth
        const dx = Math.cos(angle)
        const dy = Math.sin(angle)
        const px = -dy
        const py = dx
        add({
          kind: 'polygon',
          fill: INK,
          points: [
            [x + dx * hl + px * hw, y + dy * hl + py * hw],
            [x + dx * hl - px * hw, y + dy * hl - py * hw],
            [x - dx * hl - px * hw, y - dy * hl - py * hw],
            [x - dx * hl + px * hw, y - dy * hl + py * hw],
          ],
        })
        extent = 0.2 * a
      } else {
        add({ kind: 'circle', center: [x, y], r: 0.1 * a, fill: INK })
        extent = 0.1 * a
      }
      occupied.push([x, y])
      badges.push({ node, extent })
    } else if (node.kind === 'halt') {
      // A halt (a stop that is not a town, e.g. a mine or a port): a small white circle with its symbol.
      const r = 0.13 * a
      add({ kind: 'circle', center: [x, y], r, fill: 'white', stroke: INK, strokeWidth: 1.2 })
      if (node.symbol) {
        const fs = node.symbol.length <= 1 ? r * 1.3 : r * 0.9
        add({ kind: 'text', at: [x, y - fs * 0.35], text: node.symbol, size: fs, bold: true, fill: INK })
      }
      occupied.push([x, y])
      badges.push({ node, extent: r })
    } else if (node.kind === 'pass') {
      add({
        kind: 'circle',
        center: [x, y],
        r: 0.09 * a,
        fill: 'white',
        stroke: INK,
        strokeWidth: 0.8,
      })
      badges.push({ node, extent: 0.09 * a })
    } else if (node.kind === 'junction') {
      add({ kind: 'circle', center: [x, y], r: lw * 0.5, fill: INK })
    } else if (node.kind === 'offboard') {
      // Not drawn by the prototype; shown here as a small black triangle so its revenue has an anchor.
      add({
        kind: 'polygon',
        fill: INK,
        points: [
          [x, y + 0.12 * a],
          [x - 0.1 * a, y - 0.06 * a],
          [x + 0.1 * a, y - 0.06 * a],
        ],
      })
      occupied.push([x, y])
      badges.push({ node, extent: 0.12 * a })
    }
  }

  // Is a point inside the hex, keeping a margin of m * a from the edges?
  const inside = (px: number, py: number, m = 0.12) => {
    for (let i = 0; i < 6; i++) {
      const angle = edgeAngle(i)
      if ((px - cx) * Math.cos(angle) + (py - cy) * Math.sin(angle) > a * (1 - m)) return false
    }
    return true
  }
  // Distance from a point to the nearest drawn thing.
  const clearance = (px: number, py: number) => (occupied.length === 0 ? 99 : Math.min(...occupied.map(([qx, qy]) => Math.hypot(px - qx, py - qy))))

  // The tile number goes in the lower-right corner. Reserve its spot before
  // placing revenue circles and labels, so neither lands on top of it.
  const numberSize = 0.17 * a
  const numberAt: Point = [cx + 0.78 * R * Math.cos(rad(-60)) - 0.05 * a, cy + 0.78 * R * Math.sin(rad(-60)) + 0.03 * a]
  const numberSpot = (at: Point): Point[] => [-1, 0, 1].map((dx) => [at[0] + dx * numberSize * (number ?? '').length * 0.3, at[1]])
  if (number) occupied.push(...numberSpot(numberAt))
  const revenueCircles: { at: Point; r: number }[] = []

  // Revenue circles: try spots around each node; keep the one with the most clearance. A spot may not cover the tile number, another city, or
  // another revenue circle. On a crowded tile (for example six cities around a seventh) where nothing fits, try again with a smaller circle that may
  // tuck into its own city's rim on the side away from the center; as a last resort, ignore those rules.
  const br = 0.15 * a
  const attempts = [
    { scale: 1, strict: true },
    { scale: 0.8, strict: true },
    { scale: 0.65, strict: true },
    { scale: 1, strict: false },
  ]
  for (const { node, extent } of badges) {
    if (!node.revenue || node.revenue === '0') continue
    const text = node.revenue
    const [x, y] = posOf(node)
    for (const { scale, strict } of attempts) {
      const rr = br * scale * (text.length <= 2 ? 1 : text.length <= 3 ? 1.25 : 1.6)
      const tuck = scale < 1
      let best: Point | null = null
      let bestClearance = -1
      for (let deg = 0; deg < 360; deg += 15) {
        for (const distance of tuck ? [extent + rr * 1.1, extent + rr * 0.5] : [extent + br * 1.15, extent + br * 1.6]) {
          const px = x + distance * Math.cos(rad(deg))
          const py = y + distance * Math.sin(rad(deg))
          if (!inside(px, py, (tuck ? 0.03 : 0.08) + (1.3 * br * scale) / a)) continue
          if (strict) {
            if (number && numberSpot(numberAt).some(([nx, ny]) => Math.hypot(px - nx, py - ny) < rr + numberSize * 0.5)) continue
            if (cityDiscs.some((d) => d.node !== node && Math.hypot(px - d.at[0], py - d.at[1]) < d.r + rr * 0.9)) continue
            if (revenueCircles.some((c) => Math.hypot(px - c.at[0], py - c.at[1]) < c.r + rr)) continue
            if (distance < extent + rr && (px - x) * (x - cx) + (py - y) * (y - cy) <= 0) continue
            // On a tile of many cities, the middle reads as belonging to none of them, unless the city is there.
            if (cityDiscs.length >= 4 && Math.hypot(x - cx, y - cy) > 0.3 * a && Math.hypot(px - cx, py - cy) < 0.25 * a) continue
          }
          const c = clearance(px, py)
          if (c > bestClearance) {
            bestClearance = c
            best = [px, py]
          }
        }
      }
      if (!best) continue
      const fs = rr * (text.length <= 2 ? 1.05 : text.length <= 3 ? 0.85 : 0.6)
      add({ kind: 'circle', center: best, r: rr, fill: INK })
      add({ kind: 'text', at: [best[0], best[1] - fs * 0.35], text, size: fs, bold: true, fill: 'white' })
      occupied.push(best)
      for (let deg = 0; deg < 360; deg += 45) {
        occupied.push([best[0] + rr * Math.cos(rad(deg)), best[1] + rr * Math.sin(rad(deg))])
      }
      revenueCircles.push({ at: best, r: rr })
      break
    }
  }

  // Labels and other text: the candidate spot with the most clearance that fits inside the hex.
  const placeText = (text: string, fs: number, bold: boolean) => {
    const candidates: Point[] = []
    for (let i = 0; i < 6; i++) {
      for (const frac of [0.62, 0.72]) {
        candidates.push([cx + frac * R * Math.cos(rad(-60 * i)), cy + frac * R * Math.sin(rad(-60 * i))])
      }
      candidates.push([cx + 0.62 * a * Math.cos(edgeAngle(i)), cy + 0.62 * a * Math.sin(edgeAngle(i))])
    }
    for (const frac of [0.55, 0.45, 0.35]) {
      for (let i = 0; i < 6; i++) {
        candidates.push([cx + frac * R * Math.cos(rad(-60 * i)), cy + frac * R * Math.sin(rad(-60 * i))])
      }
    }
    const tw = textWidth(text, fs, bold)
    const fits = ([px, py]: Point) => [-1, 1].every((sx) => [-1, 1].every((sy) => inside(px + (sx * tw) / 2, py + sy * fs * 0.45, 0.04)))
    const options = candidates.filter(fits)
    let best: Point = [cx, cy]
    let bestClearance = -1
    for (const [px, py] of options.length > 0 ? options : [best]) {
      const c = clearance(px, py)
      if (c > bestClearance) {
        bestClearance = c
        best = [px, py]
      }
    }
    add({
      kind: 'text',
      at: [best[0], best[1] - fs * 0.35],
      text,
      size: fs,
      bold,
      fill: INK,
    })
    for (const dx of [-1, 0, 1]) occupied.push([best[0] + dx * fs * text.length * 0.3, best[1]])
  }
  for (const label of labels) {
    placeText(label, label.length <= 2 ? 0.36 * a : label.length <= 3 ? 0.26 * a : 0.18 * a, true)
  }
  for (const extra of extras) placeText(extra, 0.15 * a, false)

  // Outline: dashed for "none"; otherwise a bold edge in a dark shade of the tile color, with a light ring just inside it.
  const outline = corners
  if (color === 'none')
    add({
      kind: 'polygon',
      points: outline,
      stroke: INK,
      strokeWidth: 0.8,
      dash: [2, 2],
    })
  else {
    const ringInset = R - EDGE_WIDTH - RING_WIDTH / 2
    const ring: Point[] = Array.from({ length: 6 }, (_, i) => [cx + ringInset * Math.cos(rad(60 * i)), cy + ringInset * Math.sin(rad(60 * i))])
    // Two-color tiles use neutral shades, since one tile color's shade would look wrong on the other half.
    const base = fills.length > 1 ? '#8C8C8C' : fills[0]
    add({ kind: 'polygon', points: ring, stroke: shade(base, 0.55), strokeWidth: RING_WIDTH })
    add({ kind: 'polygon', points: outline, stroke: shade(base, -0.55), strokeWidth: EDGE_WIDTH })
  }

  // Borders, drawn on top of the outline (TILES.md "border"). Without a type, the edge's line is painted in the tile's own color, so the tile looks
  // joined to its neighbor. Typed borders show a thick colored line just inside the edge, with the crossing cost if there is one.
  const BORDER_COLORS: Record<string, string> = { mountain: '#8b5a2b', water: '#1e88e5', impassable: '#d32f2f' }
  for (const border of borders) {
    const edge = Number.parseInt(border.edge ?? '', 10)
    if (Number.isNaN(edge) || edge < 0 || edge > 5) continue
    const mid = -90 - 60 * edge
    const ends: Point[] = [mid - 30, mid + 30].map((deg) => [cx + R * Math.cos(rad(deg)), cy + R * Math.sin(rad(deg))])
    const typed = border.type ? BORDER_COLORS[border.type] : undefined
    if (!typed) {
      // Two-color tiles: use the half the edge is on (left = first color).
      const fill = fills.length > 1 && Math.cos(rad(mid)) > 0 ? fills[1] : fills[0]
      add({ kind: 'polyline', points: ends, stroke: fill, strokeWidth: EDGE_WIDTH + 0.6 })
      continue
    }
    const inner = ends.map((p) => inward(p, 0.05 * a))
    add({ kind: 'polyline', points: inner, stroke: typed, strokeWidth: 0.07 * a, dash: border.type === 'impassable' ? undefined : [0.12 * a, 0.06 * a] })
    if (border.cost) {
      const at = inward(edgeMidpoint(edge), 0.2 * a)
      add({ kind: 'text', at: [at[0], at[1] - 0.05 * a], text: '$' + border.cost, size: 0.14 * a, bold: true, fill: typed })
    }
  }

  // Tile number, in the spot reserved above.
  if (number) {
    add({
      kind: 'text',
      at: [numberAt[0], numberAt[1] - numberSize * 0.3],
      text: number,
      size: numberSize,
      bold: true,
      fill: color === 'none' || color === 'white' ? '#333333' : shade(fills[fills.length - 1], -0.6),
    })
  }

  return { width, height, shapes }
}
