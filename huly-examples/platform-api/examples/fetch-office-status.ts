/**
 * Fetch employee working/idle status and tasks from the Huly database,
 * then generate seat-assignments.json for the pixel-agents office layout.
 *
 * Usage:
 *   npx ts-node examples/fetch-office-status.ts
 *
 * What it does:
 *   1. Reads the office layout to find PC chairs and benches
 *   2. Queries the Huly DB for active employees and their tasks
 *   3. People with "In Progress" tasks → working (placed at PCs)
 *   4. People without → idle (placed on benches)
 *   5. Writes seat-assignments.json
 *   6. Rebuilds the pixel-agents extension
 *
 * After running, reload the extension (F5) to see the updated layout.
 * Run this script anytime task statuses change to refresh the office view.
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

// --- Types ---
interface TaskInfo {
  title: string
  identifier: string
  status: string
  priority: number
}

interface SeatInfo {
  furnitureUid: string
  type: string
  col: number
  row: number
}

interface PersonAssignment {
  id: string
  name: string
  status: string
  tasks: TaskInfo[]
  seat: SeatInfo
}

const STATUS_MAP: Record<string, string> = {
  'tracker:status:InProgress': 'In Progress',
  'tracker:status:UnderReview': 'Under Review',
  'tracker:status:Todo': 'Todo',
  'tracker:status:Backlog': 'Backlog'
}

// --- Main ---
async function main (): Promise<void> {
  // 1. Read layout to find PC chairs and benches
  console.log('Reading layout...')
  const layout = JSON.parse(fs.readFileSync(LAYOUT_PATH, 'utf8'))

  const pcChairs = layout.furniture
    .filter((f: any) => f.uid.startsWith('f-ws-c'))
    .sort((a: any, b: any) => a.row - b.row || a.col - b.col)

  const benches = layout.furniture
    .filter((f: any) => f.type === 'WOODEN_BENCH')
    .sort((a: any, b: any) => a.row - b.row || a.col - b.col)

  console.log(`  ${pcChairs.length} PC chairs, ${benches.length} benches`)

  // 2. Connect to Huly DB
  console.log('Connecting to Huly DB...')
  const client = new Client(DB_CONFIG)
  await client.connect()

  try {
    // 3. Get all active employees
    const employeesResult = await client.query(`
      SELECT _id, data->>'name' as name
      FROM contact
      WHERE _class = 'contact:class:Person'
        AND data->'contact:mixin:Employee'->>'active' = 'true'
      ORDER BY data->>'name'
    `)

    // 4. Get employees with In Progress tasks (= working)
    const workingResult = await client.query(`
      SELECT DISTINCT t.data->>'assignee' as assignee_id
      FROM task t
      JOIN contact c ON t.data->>'assignee' = c._id
      WHERE t.data->>'status' = 'tracker:status:InProgress'
        AND c.data->'contact:mixin:Employee'->>'active' = 'true'
    `)
    const workingIds = new Set(workingResult.rows.map((r: any) => r.assignee_id))

    // 5. Get all active tasks per person
    const tasksResult = await client.query(`
      SELECT
        t.data->>'assignee' as assignee_id,
        t.data->>'title' as title,
        t.data->>'identifier' as identifier,
        t.data->>'status' as status,
        t.data->>'priority' as priority
      FROM task t
      JOIN contact c ON t.data->>'assignee' = c._id
      WHERE c.data->'contact:mixin:Employee'->>'active' = 'true'
        AND t.data->>'status' IN (
          'tracker:status:InProgress',
          'tracker:status:Todo',
          'tracker:status:Backlog',
          'tracker:status:UnderReview'
        )
      ORDER BY
        CASE t.data->>'status'
          WHEN 'tracker:status:InProgress' THEN 1
          WHEN 'tracker:status:UnderReview' THEN 2
          WHEN 'tracker:status:Todo' THEN 3
          WHEN 'tracker:status:Backlog' THEN 4
        END,
        (t.data->>'priority')::int DESC
    `)

    // Group tasks by person
    const tasksByPerson = new Map<string, TaskInfo[]>()
    for (const row of tasksResult.rows) {
      if (!tasksByPerson.has(row.assignee_id)) {
        tasksByPerson.set(row.assignee_id, [])
      }
      tasksByPerson.get(row.assignee_id)!.push({
        title: row.title,
        identifier: row.identifier,
        status: STATUS_MAP[row.status] ?? row.status,
        priority: parseInt(row.priority) || 0
      })
    }

    // 6. Split employees into working vs idle
    const workingPeople: Array<{ id: string; name: string; tasks: TaskInfo[] }> = []
    const idlePeople: Array<{ id: string; name: string; tasks: TaskInfo[] }> = []

    for (const emp of employeesResult.rows) {
      const person = {
        id: emp._id,
        name: emp.name,
        tasks: tasksByPerson.get(emp._id) ?? []
      }
      if (workingIds.has(emp._id)) {
        workingPeople.push(person)
      } else {
        idlePeople.push(person)
      }
    }

    console.log(`  Working: ${workingPeople.length}, Idle: ${idlePeople.length}`)

    // 7. Assign seats
    const assignSeat = (
      people: Array<{ id: string; name: string; tasks: TaskInfo[] }>,
      primarySeats: any[],
      overflowSeats: any[],
      status: string
    ): PersonAssignment[] => {
      return people.map((person, i) => {
        let seat: SeatInfo
        if (i < primarySeats.length) {
          const s = primarySeats[i]
          seat = { furnitureUid: s.uid, type: s.type, col: s.col, row: s.row }
        } else {
          const oi = i - primarySeats.length
          if (oi < overflowSeats.length) {
            const s = overflowSeats[oi]
            seat = { furnitureUid: s.uid, type: s.type, col: s.col, row: s.row }
          } else {
            seat = { furnitureUid: 'overflow', type: 'none', col: 0, row: 0 }
          }
        }
        return { ...person, status, seat }
      })
    }

    const working = assignSeat(workingPeople, pcChairs, benches, 'working')
    const idle = assignSeat(idlePeople, benches, pcChairs.slice(workingPeople.length), 'idle')

    // 8. Write output
    const output = {
      generatedAt: new Date().toISOString(),
      summary: {
        totalEmployees: workingPeople.length + idlePeople.length,
        working: workingPeople.length,
        idle: idlePeople.length,
        pcChairs: pcChairs.length,
        benches: benches.length
      },
      working,
      idle
    }

    fs.writeFileSync(OUTPUT_PATH, JSON.stringify(output, null, 2))
    console.log(`\nWritten: ${OUTPUT_PATH}`)

    // 9. Rebuild pixel-agents extension
    console.log('\nRebuilding pixel-agents...')
    execSync('npm run build', { cwd: PIXEL_AGENTS_ROOT, stdio: 'inherit' })

    console.log('\n=== Done ===')
    console.log(`Total: ${output.summary.totalEmployees} employees`)
    console.log(`  Working (at PCs):    ${output.summary.working}`)
    console.log(`  Idle (on benches):   ${output.summary.idle}`)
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
