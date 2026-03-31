/**
 * Fetch employee working/idle status and tasks from the Huly database,
 * then generate a multi-room office layout (one room per project) with
 * seat-assignments.json for the pixel-agents extension.
 *
 * Usage:
 *   npx ts-node examples/fetch-office-status.ts
 *
 * What it does:
 *   1. Queries Huly DB for projects, employees, and tasks
 *   2. Generates a layout with one room per project
 *   3. Working people sit at PC desks, idle people sit on benches
 *   4. Writes default-layout-1.json + seat-assignments.json
 *   5. Rebuilds the pixel-agents extension
 *
 * Run anytime to refresh — people move between rooms/states as tasks change.
 */

import * as fs from 'fs'
import * as path from 'path'
import { Client } from 'pg'
import { execSync } from 'child_process'

// --- DB Config ---
const DB_CONFIG = {
  host: 'huly-db-do-user-16457911-0.e.db.ondigitalocean.com',
  port: 25060,
  user: 'huly_readonly',
  password: '+LU1oj1GnO3oSleg2MvTaNTmf5JN5J9T',
  database: 'defaultdb',
  ssl: { rejectUnauthorized: false }
}

// --- Paths ---
const PIXEL_AGENTS_ROOT = path.resolve(__dirname, '..', '..', '..', '..', 'pixel-agents')
const LAYOUT_PATH = path.join(PIXEL_AGENTS_ROOT, 'webview-ui', 'public', 'assets', 'default-layout-1.json')
const OUTPUT_PATH = path.join(PIXEL_AGENTS_ROOT, 'webview-ui', 'public', 'assets', 'seat-assignments.json')

// --- Constants ---
const TILE_VOID = 255
const TILE_WALL = 0
const TILE_FLOOR = 1
const MAX_COLS = 64
const MAX_ROWS = 64

// Room floor colors (cycling through for each project)
const ROOM_COLORS = [
  { h: 220, s: 25, b: 10, c: 0, colorize: true },   // Blue-grey
  { h: 35, s: 30, b: 15, c: 0, colorize: true },     // Warm beige
  { h: 160, s: 20, b: 12, c: 0, colorize: true },    // Teal
  { h: 280, s: 20, b: 10, c: 0, colorize: true },    // Purple
  { h: 10, s: 25, b: 12, c: 0, colorize: true },     // Warm red
  { h: 120, s: 20, b: 12, c: 0, colorize: true },    // Green
  { h: 45, s: 35, b: 15, c: 0, colorize: true },     // Gold
  { h: 200, s: 30, b: 10, c: 0, colorize: true },    // Ocean blue
]

// --- Types ---
interface TaskInfo {
  title: string
  identifier: string
  status: string
  priority: number
}

interface ProjectMember {
  id: string
  name: string
  isWorking: boolean
  tasks: TaskInfo[]
}

interface Project {
  name: string
  identifier: string
  members: ProjectMember[]
}

interface Furniture {
  uid: string
  type: string
  col: number
  row: number
}

interface SeatAssignment {
  id: string
  name: string
  status: string
  tasks: TaskInfo[]
  seat: { furnitureUid: string; type: string; col: number; row: number }
  project: string
}

// --- Layout Generator ---

/** Compute room dimensions based on team size.
 * Each room has:
 * - Wall borders (1 tile each side)
 * - 1 row for project label sign area
 * - Workstation rows: 1 desk row per 2 workers (pair of desk+chair+PC)
 * - Bench rows for idle people
 * - Min inner: 6w x 4h
 */
function computeRoomSize (memberCount: number): { innerW: number; innerH: number } {
  const workstations = memberCount
  // Each workstation pair takes: chair(1) + desk(3) + chair(1) = 5 wide, can fit 2 pairs per row of width 11
  // So pairs per row = floor((innerW) / 5)
  // We want rooms to be reasonable width
  const innerW = Math.max(7, Math.min(13, workstations * 3 + 2))
  // Rows needed: 1 for label area + ceil(workstations/pairsPerRow)*2 for desks + 1 for bench + 1 padding
  const pairsPerRow = Math.floor(innerW / 5)
  const deskRows = Math.max(1, Math.ceil(workstations / (pairsPerRow * 2))) * 2
  const innerH = Math.max(4, 1 + deskRows + 2) // label + desks + bench + padding
  return { innerW, innerH }
}

function generateLayout (projects: Project[]): {
  layout: any
  seatAssignments: { working: SeatAssignment[]; idle: SeatAssignment[] }
} {
  // Sort projects by team size (largest first)
  projects.sort((a, b) => b.members.length - a.members.length)

  // Compute room sizes
  const rooms = projects.map((proj, idx) => {
    const size = computeRoomSize(proj.members.length)
    return {
      project: proj,
      innerW: size.innerW,
      innerH: size.innerH,
      outerW: size.innerW + 2, // +walls
      outerH: size.innerH + 2,
      color: ROOM_COLORS[idx % ROOM_COLORS.length],
      col: 0,
      row: 0
    }
  })

  // Arrange rooms in a grid with 1-tile gaps (corridor)
  // Try to fit rooms in rows, wrapping when we exceed MAX_COLS
  const GAP = 1
  let curCol = 0
  let curRow = 0
  let rowMaxH = 0
  const rows_layout: Array<typeof rooms> = [[]]

  for (const room of rooms) {
    if (curCol + room.outerW > MAX_COLS && curCol > 0) {
      // Wrap to next row
      curRow += rowMaxH + GAP
      curCol = 0
      rowMaxH = 0
      rows_layout.push([])
    }
    room.col = curCol
    room.row = curRow
    rows_layout[rows_layout.length - 1].push(room)
    curCol += room.outerW + GAP
    rowMaxH = Math.max(rowMaxH, room.outerH)
  }

  // Calculate total grid size
  let totalCols = 0
  let totalRows = 0
  for (const room of rooms) {
    totalCols = Math.max(totalCols, room.col + room.outerW)
    totalRows = Math.max(totalRows, room.row + room.outerH)
  }
  // Add 1 tile border of VOID around everything
  totalCols = Math.min(MAX_COLS, totalCols + 1)
  totalRows = Math.min(MAX_ROWS, totalRows + 1)

  console.log(`  Layout grid: ${totalCols} x ${totalRows}`)

  // Initialize tiles with VOID
  const tiles: number[] = new Array(totalCols * totalRows).fill(TILE_VOID)
  const tileColors: Array<any | null> = new Array(totalCols * totalRows).fill(null)
  const furniture: Furniture[] = []
  const working: SeatAssignment[] = []
  const idle: SeatAssignment[] = []

  let uidCounter = 0
  const uid = (prefix: string) => `${prefix}-${++uidCounter}`

  // Build each room
  for (const room of rooms) {
    const { col: rc, row: rr, outerW: ow, outerH: oh, color, project } = room

    // Draw walls (border)
    for (let c = rc; c < rc + ow; c++) {
      tiles[rr * totalCols + c] = TILE_WALL // top wall
      tiles[(rr + oh - 1) * totalCols + c] = TILE_WALL // bottom wall
    }
    for (let r = rr; r < rr + oh; r++) {
      tiles[r * totalCols + rc] = TILE_WALL // left wall
      tiles[r * totalCols + rc + ow - 1] = TILE_WALL // right wall
    }

    // Fill floor
    for (let r = rr + 1; r < rr + oh - 1; r++) {
      for (let c = rc + 1; c < rc + ow - 1; c++) {
        tiles[r * totalCols + c] = TILE_FLOOR
        tileColors[r * totalCols + c] = { ...color }
      }
    }

    // Door opening (bottom wall, center)
    const doorCol = rc + Math.floor(ow / 2)
    tiles[(rr + oh - 1) * totalCols + doorCol] = TILE_FLOOR
    tileColors[(rr + oh - 1) * totalCols + doorCol] = { ...color }

    // --- Place furniture inside room ---
    const innerLeft = rc + 1
    const innerTop = rr + 1
    const innerRight = rc + ow - 2
    const innerBottom = rr + oh - 2

    // Separate working and idle members
    const workingMembers = project.members.filter(m => m.isWorking)
    const idleMembers = project.members.filter(m => !m.isWorking)

    // Place workstations for working members
    // Each workstation: chair(1w) + desk(3w,2h) + PC on desk = 4 wide, or pair = chair+desk+desk+chair = 8
    // Simpler: single workstation = WOODEN_CHAIR_SIDE(1x2) + DESK_FRONT(3x2) + PC_FRONT_OFF(1x2) on desk
    let wsRow = innerTop
    let wsCol = innerLeft
    let memberIdx = 0

    for (const member of workingMembers) {
      // Check if we have space in current row
      if (wsCol + 4 > innerRight + 1) {
        // Next row (skip 2 rows for desk height)
        wsRow += 2
        wsCol = innerLeft
      }
      if (wsRow + 2 > innerBottom + 1) break // No more room

      // Place: chair at wsCol, desk at wsCol+1 (3 wide, but we use 2 cols of it)
      const chairUid = uid('ch')
      const deskUid = uid('dk')
      const pcUid = uid('pc')

      furniture.push({ uid: chairUid, type: 'WOODEN_CHAIR_SIDE', col: wsCol, row: wsRow })
      furniture.push({ uid: deskUid, type: 'DESK_FRONT', col: wsCol + 1, row: wsRow })
      furniture.push({ uid: pcUid, type: 'PC_FRONT_OFF', col: wsCol + 1, row: wsRow })

      working.push({
        id: member.id,
        name: member.name,
        status: 'working',
        tasks: member.tasks,
        seat: { furnitureUid: chairUid, type: 'WOODEN_CHAIR_SIDE', col: wsCol, row: wsRow },
        project: project.identifier
      })

      wsCol += 5 // chair(1) + desk(3) + gap(1)
      memberIdx++
    }

    // Place benches for idle members
    let benchRow = Math.max(wsRow + 2, innerBottom)
    let benchCol = innerLeft

    for (const member of idleMembers) {
      if (benchCol > innerRight) {
        benchRow += 1
        benchCol = innerLeft
      }
      if (benchRow > innerBottom) break // No room

      const benchUid = uid('bn')
      furniture.push({ uid: benchUid, type: 'WOODEN_BENCH', col: benchCol, row: benchRow })

      idle.push({
        id: member.id,
        name: member.name,
        status: 'idle',
        tasks: member.tasks,
        seat: { furnitureUid: benchUid, type: 'WOODEN_BENCH', col: benchCol, row: benchRow },
        project: project.identifier
      })

      benchCol++
    }

    // Add a small decoration (plant) in top-right corner if space
    if (innerRight - innerLeft >= 3) {
      furniture.push({ uid: uid('pl'), type: 'PLANT', col: innerRight, row: innerTop })
    }
  }

  const layout = {
    version: 1,
    cols: totalCols,
    rows: totalRows,
    layoutRevision: 4,
    tiles,
    furniture,
    tileColors
  }

  return {
    layout,
    seatAssignments: { working, idle }
  }
}

// --- Main ---
async function main (): Promise<void> {
  console.log('Connecting to Huly DB...')
  const client = new Client(DB_CONFIG)
  await client.connect()

  try {
    // 1. Get projects with members and tasks
    console.log('Fetching projects and tasks...')
    const result = await client.query(`
      SELECT
        s._id as space_id,
        s.data->>'name' as project_name,
        s.data->>'identifier' as project_id,
        t.data->>'assignee' as person_id,
        c.data->>'name' as person_name,
        BOOL_OR(t.data->>'status' = 'tracker:status:InProgress') as is_working,
        json_agg(json_build_object(
          'title', t.data->>'title',
          'identifier', t.data->>'identifier',
          'status', CASE t.data->>'status'
            WHEN 'tracker:status:InProgress' THEN 'In Progress'
            WHEN 'tracker:status:Todo' THEN 'Todo'
            WHEN 'tracker:status:UnderReview' THEN 'Under Review'
            ELSE 'Backlog'
          END,
          'priority', (t.data->>'priority')::int
        ) ORDER BY
          CASE t.data->>'status'
            WHEN 'tracker:status:InProgress' THEN 1
            WHEN 'tracker:status:UnderReview' THEN 2
            WHEN 'tracker:status:Todo' THEN 3
            ELSE 4
          END,
          (t.data->>'priority')::int DESC
        ) as tasks
      FROM space s
      JOIN task t ON t.space = s._id
      JOIN contact c ON t.data->>'assignee' = c._id
      WHERE s._class = 'tracker:class:Project'
        AND s.archived = false
        AND c.data->'contact:mixin:Employee'->>'active' = 'true'
        AND t.data->>'status' IN (
          'tracker:status:InProgress',
          'tracker:status:Todo',
          'tracker:status:Backlog',
          'tracker:status:UnderReview'
        )
      GROUP BY s._id, s.data->>'name', s.data->>'identifier',
               t.data->>'assignee', c.data->>'name'
      ORDER BY s.data->>'identifier', c.data->>'name'
    `)

    // Group by project
    const projectMap = new Map<string, Project>()
    for (const row of result.rows) {
      if (!projectMap.has(row.project_id)) {
        projectMap.set(row.project_id, {
          name: row.project_name,
          identifier: row.project_id,
          members: []
        })
      }
      projectMap.get(row.project_id)!.members.push({
        id: row.person_id,
        name: row.person_name,
        isWorking: row.is_working,
        tasks: row.tasks
      })
    }

    const projects = Array.from(projectMap.values())
    console.log(`  Found ${projects.length} projects with active team members`)
    for (const p of projects) {
      const w = p.members.filter(m => m.isWorking).length
      console.log(`    ${p.identifier.padEnd(8)} ${p.name.padEnd(30)} ${p.members.length} members (${w} working)`)
    }

    // 2. Generate layout
    console.log('\nGenerating multi-room layout...')
    const { layout, seatAssignments } = generateLayout(projects)

    // 3. Write layout
    fs.writeFileSync(LAYOUT_PATH, JSON.stringify(layout, null, 2))
    console.log(`  Layout written: ${LAYOUT_PATH}`)

    // 4. Write seat assignments
    const output = {
      generatedAt: new Date().toISOString(),
      summary: {
        totalProjects: projects.length,
        totalEmployees: seatAssignments.working.length + seatAssignments.idle.length,
        working: seatAssignments.working.length,
        idle: seatAssignments.idle.length
      },
      working: seatAssignments.working,
      idle: seatAssignments.idle
    }

    fs.writeFileSync(OUTPUT_PATH, JSON.stringify(output, null, 2))
    console.log(`  Seat assignments written: ${OUTPUT_PATH}`)

    // 5. Rebuild
    console.log('\nRebuilding pixel-agents...')
    execSync('npm run build', { cwd: PIXEL_AGENTS_ROOT, stdio: 'inherit' })

    console.log('\n=== Done ===')
    console.log(`${projects.length} project rooms`)
    console.log(`${output.summary.totalEmployees} employees (${output.summary.working} working, ${output.summary.idle} idle)`)
    console.log('\nReload the extension (F5) to see the updated layout.')
  } finally {
    await client.end()
  }
}

if (require.main === module) {
  void main()
    .catch((err) => {
      console.error('Error:', err)
      process.exit(1)
    })
}
