import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

// Prune opencode.log milik core: file itu menumpuk tanpa rotasi (belasan
// MB dan terus naik). Pemangkasan dilakukan IN-PLACE (truncate fd yang
// sama, lalu tulis ekor terbaru) — inode dipertahankan, jadi proses
// server yang sedang menulis log tidak kehilangan fd-nya (rename-replace
// akan membuat server menulis ke inode yatim). Path dibatasi ke .log di
// dalam home/tmpdir (pola yang sama dengan reviewer_log_summary) agar
// tool ini tidak bisa dipakai memotong file sembarang.

export const LOG_PRUNE_DEFAULT_MAX_BYTES = 10 * 1024 * 1024
export const LOG_PRUNE_DEFAULT_KEEP_BYTES = 2 * 1024 * 1024
const LOG_PRUNE_CAP_BYTES = 1024 * 1024 * 1024

export function defaultOpencodeLogPath(): string {
  const xdg = process.env.XDG_DATA_HOME?.trim()
  const base = xdg ? path.join(xdg, "opencode") : path.join(os.homedir(), ".local", "share", "opencode")
  return path.join(base, "log", "opencode.log")
}

export interface LogPruneResult {
  ok: boolean
  path: string
  pruned: boolean
  bytes_before: number
  bytes_after: number
  freed_bytes: number
  dry_run?: boolean
  error?: string
}

function clampBytes(v: unknown, fallback: number, max: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : fallback
  return Math.min(max, Math.max(0, n))
}

export function pruneOpencodeLog(opts: {
  path?: string
  maxBytes?: number
  keepBytes?: number
  dryRun?: boolean
} = {}): LogPruneResult {
  const abs = path.resolve(opts.path?.trim() ? opts.path.trim() : defaultOpencodeLogPath())
  const home = os.homedir() + path.sep
  const tmp = os.tmpdir() + path.sep
  const base: LogPruneResult = { ok: false, path: abs, pruned: false, bytes_before: 0, bytes_after: 0, freed_bytes: 0 }
  if (!abs.endsWith(".log") || (!abs.startsWith(home) && !abs.startsWith(tmp))) {
    return { ...base, error: "path log harus file .log di dalam home/tmpdir" }
  }
  const maxBytes = clampBytes(opts.maxBytes, LOG_PRUNE_DEFAULT_MAX_BYTES, LOG_PRUNE_CAP_BYTES)
  const keepBytes = Math.min(clampBytes(opts.keepBytes, Math.min(LOG_PRUNE_DEFAULT_KEEP_BYTES, Math.floor(maxBytes / 4)), LOG_PRUNE_CAP_BYTES), maxBytes)

  let size: number
  try {
    size = fs.statSync(abs).size
  } catch {
    return { ...base, error: `log tidak ditemukan: ${abs}` }
  }
  if (size <= maxBytes) {
    return { ...base, ok: true, bytes_before: size, bytes_after: size }
  }

  // Baca ekor `keepBytes` terakhir, lalu rapikan ke awal baris berikutnya
  // supaya potongan pertama bukan baris yang terpenggal.
  let tail: Buffer
  const fd = fs.openSync(abs, "r")
  try {
    const readLen = Math.min(keepBytes, size)
    tail = Buffer.alloc(readLen)
    fs.readSync(fd, tail, 0, readLen, size - readLen)
  } catch (err) {
    return { ...base, bytes_before: size, error: err instanceof Error ? err.message : String(err) }
  } finally {
    fs.closeSync(fd)
  }
  const nl = tail.indexOf(0x0a)
  if (keepBytes < size && nl >= 0 && nl < tail.length - 1) tail = tail.subarray(nl + 1)

  if (opts.dryRun === true) {
    return { ...base, ok: true, bytes_before: size, bytes_after: tail.length, freed_bytes: size - tail.length, dry_run: true }
  }

  // Tulis ulang pada inode yang sama: truncate + write via fd r+.
  const wfd = fs.openSync(abs, "r+")
  try {
    fs.ftruncateSync(wfd, 0)
    fs.writeSync(wfd, tail, 0, tail.length, 0)
  } catch (err) {
    return { ...base, bytes_before: size, error: err instanceof Error ? err.message : String(err) }
  } finally {
    fs.closeSync(wfd)
  }
  let after = tail.length
  try {
    after = fs.statSync(abs).size
  } catch {}
  return { ...base, ok: true, pruned: true, bytes_before: size, bytes_after: after, freed_bytes: size - after }
}
