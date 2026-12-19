import * as fs from "node:fs"
import * as path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { resolveInside } from "./release.ts"

// Pemeliharaan database SQLite untuk proyek: inspeksi (quick_check,
// journal mode, ukuran, isi tabel, status migrasi vs tabel tracking)
// dan backup konsisten via VACUUM INTO. Sengaja TIDAK menjalankan
// migrasi: urutan dan alat migrasi adalah milik pipeline proyek —
// tugas deployer di sini adalah visibilitas + backup yang aman
// sebelum migrasi dijalankan manual/CI, bukan eksekutor migrasi.

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", ".next", ".cache"])
const DB_EXTS = new Set([".db", ".sqlite", ".sqlite3"])
const MAX_DEPTH = 6
const MAX_DBS = 20
const MAX_TABLES = 50
const MAX_MIGRATIONS = 100

function walk(rootAbs: string, pred: (rel: string) => boolean, cap: number): string[] {
  const out: string[] = []
  const visit = (absDir: string, depth: number): void => {
    if (out.length >= cap) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      if (out.length >= cap) return
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name) || ent.name.startsWith(".")) continue
        if (depth < MAX_DEPTH) visit(path.join(absDir, ent.name), depth + 1)
        continue
      }
      if (!ent.isFile()) continue
      const abs = path.join(absDir, ent.name)
      const rel = path.relative(rootAbs, abs).split(path.sep).join("/")
      if (pred(rel)) out.push(abs)
    }
  }
  visit(rootAbs, 0)
  return out
}

function rowValue(row: unknown): string {
  if (row && typeof row === "object") {
    const vals = Object.values(row as Record<string, unknown>)
    return vals.length ? String(vals[0]) : ""
  }
  return row === null || row === undefined ? "" : String(row)
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

export interface DatabaseInfo {
  file: string
  bytes: number
  wal_bytes: number
  journal_mode?: string
  quick_check?: string
  page_size?: number
  page_count?: number
  freelist_pages?: number
  tables: Array<{ name: string; rows: number }>
  applied_migrations?: string[]
  error?: string
}

const TRACKING_TABLES = ["schema_migrations", "_migrations", "migrations", "schema_version"]

export function inspectDatabase(rootAbs: string, abs: string): DatabaseInfo {
  const file = path.relative(rootAbs, abs).split(path.sep).join("/")
  let bytes = 0
  let walBytes = 0
  try {
    bytes = fs.statSync(abs).size
  } catch {}
  try {
    walBytes = fs.statSync(`${abs}-wal`).size
  } catch {}
  const base: DatabaseInfo = { file, bytes, wal_bytes: walBytes, tables: [] }
  let db: DatabaseSync
  try {
    db = new DatabaseSync(abs, { readOnly: true })
  } catch (err) {
    return { ...base, error: err instanceof Error ? err.message : String(err) }
  }
  try {
    base.quick_check = rowValue(db.prepare("PRAGMA quick_check").get())
    base.journal_mode = rowValue(db.prepare("PRAGMA journal_mode").get())
    base.page_size = Number(rowValue(db.prepare("PRAGMA page_size").get())) || undefined
    base.page_count = Number(rowValue(db.prepare("PRAGMA page_count").get())) || undefined
    base.freelist_pages = Number(rowValue(db.prepare("PRAGMA freelist_count").get())) || undefined
    const tableRows = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_' ORDER BY name LIMIT ?",
      )
      .all(MAX_TABLES + 1) as Array<Record<string, unknown>>
    for (const r of tableRows.slice(0, MAX_TABLES)) {
      const name = String(r.name)
      let rows = -1
      try {
        rows = Number(rowValue(db.prepare(`SELECT count(*) AS c FROM ${quoteIdent(name)}`).get())) || 0
      } catch {}
      base.tables.push({ name, rows })
    }
    const tracking = TRACKING_TABLES.find((t) => base.tables.some((x) => x.name === t))
    if (tracking) {
      try {
        const rows = db.prepare(`SELECT * FROM ${quoteIdent(tracking)} LIMIT 200`).all() as Array<Record<string, unknown>>
        base.applied_migrations = rows.map((r) => rowValue(r))
      } catch {}
    }
    return base
  } catch (err) {
    return { ...base, error: err instanceof Error ? err.message : String(err) }
  } finally {
    try {
      db.close()
    } catch {}
  }
}

export function discoverDatabases(rootAbs: string): string[] {
  const found = walk(rootAbs, (rel) => DB_EXTS.has(path.extname(rel).toLowerCase()), MAX_DBS * 4)
  return found
    .map((abs) => {
      let size = 0
      try {
        size = fs.statSync(abs).size
      } catch {}
      return { abs, size }
    })
    .sort((a, b) => b.size - a.size)
    .slice(0, MAX_DBS)
    .map((x) => x.abs)
}

export interface MigrationInfo {
  file: string
  version: string
  applied: boolean
  destructive: Array<{ type: string; line: number }>
}

function destructiveIn(content: string): Array<{ type: string; line: number }> {
  const out: Array<{ type: string; line: number }> = []
  const lines = content.split("\n")
  lines.forEach((line, idx) => {
    if (/^\s*DROP\s+(TABLE|DATABASE|SCHEMA|INDEX)\b/i.test(line)) out.push({ type: "destructive_ddl", line: idx + 1 })
    else if (/\bTRUNCATE\s+TABLE\b/i.test(line)) out.push({ type: "truncate_table", line: idx + 1 })
    else if (/\bALTER\s+TABLE\b[^;\n]*\bDROP\s+(COLUMN|TABLE)\b/i.test(line)) out.push({ type: "alter_drop", line: idx + 1 })
    const stmt = /\b(DELETE\s+FROM|UPDATE)\s+([A-Za-z_][\w.]*)/i.exec(line)
    if (stmt && !/\bWHERE\b/i.test(lines.slice(idx, idx + 3).join(" "))) {
      out.push({ type: stmt[1].toUpperCase().startsWith("DELETE") ? "delete_without_where" : "update_without_where", line: idx + 1 })
    }
  })
  return out.slice(0, 5)
}

export function discoverMigrations(rootAbs: string): string[] {
  return walk(
    rootAbs,
    (rel) => {
      if (!rel.toLowerCase().endsWith(".sql")) return false
      const segs = rel.split("/")
      return segs.some((s) => ["migrations", "migration", "schema"].includes(s.toLowerCase())) || /migration/i.test(rel)
    },
    MAX_MIGRATIONS,
  )
}

export function databaseStatus(root: string, onlyDb?: string) {
  const rootAbs = path.resolve(root)
  let dbFiles: string[]
  if (onlyDb) {
    const resolved = resolveInside(rootAbs, onlyDb)
    if (!resolved) return { ok: false, databases: [], migrations: [], error: `db di luar proyek: ${onlyDb}` }
    dbFiles = [resolved.abs]
  } else {
    dbFiles = discoverDatabases(rootAbs)
  }
  const databases = dbFiles.map((abs) => inspectDatabase(rootAbs, abs))
  const appliedSet = new Set<string>()
  for (const d of databases) {
    for (const v of d.applied_migrations ?? []) {
      appliedSet.add(v)
      appliedSet.add(v.replace(/\.[^.]+$/, ""))
    }
  }
  const migrations: MigrationInfo[] = discoverMigrations(rootAbs).map((abs) => {
    const file = path.relative(rootAbs, abs).split(path.sep).join("/")
    const base = path.basename(file)
    const version = /^\d+/.exec(base)?.[0] ?? base.replace(/\.[^.]+$/, "")
    let destructive: MigrationInfo["destructive"] = []
    try {
      destructive = destructiveIn(fs.readFileSync(abs, "utf8").slice(0, 200_000))
    } catch {}
    return {
      file,
      version,
      applied: appliedSet.has(version) || appliedSet.has(base) || appliedSet.has(base.replace(/\.[^.]+$/, "")),
      destructive,
    }
  })
  const pending = migrations.filter((m) => !m.applied)
  return {
    ok: true,
    databases,
    migrations,
    summary: {
      databases_checked: databases.length,
      migrations_total: migrations.length,
      migrations_applied: migrations.length - pending.length,
      migrations_pending: pending.length,
      destructive_pending: pending.filter((m) => m.destructive.length > 0).length,
    },
  }
}

function stampNow(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

export function backupDatabase(root: string, dbInput: string) {
  const rootAbs = path.resolve(root)
  const resolved = resolveInside(rootAbs, dbInput)
  if (!resolved) return { ok: false, error: `db di luar proyek: ${dbInput}` }
  let stat: fs.Stats
  try {
    stat = fs.statSync(resolved.abs)
  } catch {
    return { ok: false, error: `db tidak ditemukan: ${dbInput}` }
  }
  if (!stat.isFile()) return { ok: false, error: `bukan file: ${dbInput}` }
  const dir = path.dirname(resolved.abs)
  const base = path.basename(resolved.abs).replace(/\.[^.]+$/, "")
  const destAbs = path.join(dir, `${base}-backup-${stampNow()}.db`)
  if (fs.existsSync(destAbs)) return { ok: false, error: `file backup sudah ada: ${path.basename(destAbs)}` }
  const db = new DatabaseSync(resolved.abs)
  try {
    db.exec(`VACUUM INTO '${destAbs.replace(/'/g, "''")}'`)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    try {
      db.close()
    } catch {}
  }
  let bytes = 0
  let check = ""
  try {
    bytes = fs.statSync(destAbs).size
    const verify = new DatabaseSync(destAbs, { readOnly: true })
    try {
      check = rowValue(verify.prepare("PRAGMA quick_check").get())
    } finally {
      verify.close()
    }
  } catch (err) {
    return { ok: false, backup_path: path.relative(rootAbs, destAbs), error: `verifikasi backup gagal: ${err instanceof Error ? err.message : String(err)}` }
  }
  return {
    ok: check === "ok",
    db: resolved.rel.split(path.sep).join("/"),
    backup_path: path.relative(rootAbs, destAbs).split(path.sep).join("/"),
    bytes,
    quick_check: check,
    ...(check === "ok" ? {} : { error: `quick_check backup: ${check}` }),
  }
}
