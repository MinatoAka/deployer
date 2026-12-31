import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

// Doctor storage + prune cache: pemetaan ukuran yang TIDAK mengikuti
// symlink dan TIDAK menembus bind-mount (rootfs proot-distro memuat
// bind ke /data Android utuh — du naif menghitungnya 25 GB padahal itu
// bukan konsumsi container). Prune hanya menyentuh allowlist direktori
// cache bernama eksplisit, hanya dengan confirm:true.

const MAX_FILES_PER_MEASURE = 250_000
// Anggaran TOTAL satu panggilan storageStatus: file dan milidetik.
// Sebelumnya batas file berlaku per entri sehingga target "home"
// (seluruh isi $HOME) bisa berjalan menit-menitan secara sinkron dan
// membekukan server (bug 31 Des 2026: storage_status dua kali memicu
// restart tanpa output; repro lokal timeout 30 dtk tanpa hasil).
export const STORAGE_FILE_BUDGET = 250_000
export const STORAGE_TIME_BUDGET_MS = 10_000
const MAX_TOP_ENTRIES = 12
// Subdirektori rootfs proot yang aman diukur sebagai konsumsi container
// itu sendiri. Di luar daftar ini ada bind-mount Android (data, storage,
// sdcard, system, vendor, ...) dan mount semu (proc, sys, dev) — sengaja
// dilewati agar angka container tidak menggelembung.
const PROOT_ROOTFS_MEASURED = ["usr", "var", "root", "home", "tmp", "opt", "etc"]

export type CacheTargetName = "go-build" | "npm" | "pip" | "opencode-cache" | "opencode-npm" | "gem" | "proot-tmp"
export const CACHE_TARGET_NAMES: CacheTargetName[] = ["go-build", "npm", "pip", "opencode-cache", "opencode-npm", "gem", "proot-tmp"]
export const CACHE_PRUNE_DEFAULT_TARGETS: CacheTargetName[] = ["go-build", "npm", "pip"]

export interface StorageRoots {
  home: string
  cacheHome: string
  dataHome: string
  prefix?: string
}

export function resolveStorageRoots(overrides: Partial<StorageRoots> = {}): StorageRoots {
  const home = overrides.home ?? os.homedir()
  const xdgCache = process.env.XDG_CACHE_HOME?.trim()
  const xdgData = process.env.XDG_DATA_HOME?.trim()
  const defaultPrefix = "/data/data/com.termux/files/usr"
  const prefix =
    overrides.prefix !== undefined
      ? overrides.prefix || undefined
      : process.env.PREFIX?.trim() || (fs.existsSync(defaultPrefix) ? defaultPrefix : undefined)
  return {
    home,
    cacheHome: overrides.cacheHome ?? (xdgCache ? path.join(xdgCache) : path.join(home, ".cache")),
    dataHome: overrides.dataHome ?? (xdgData ? path.join(xdgData, "opencode") : path.join(home, ".local", "share", "opencode")),
    prefix,
  }
}

interface Measure {
  bytes: number
  files: number
  truncated: boolean
}

// Anggaran pengukuran bersama: count adalah jumlah file yang sudah
// di-stat di semua target dalam panggilan ini; deadline epoch-ms.
interface MeasureBudget {
  maxFiles: number
  count: number
  deadline: number
  exhausted: boolean
}

function freshBudget(maxFiles: number = MAX_FILES_PER_MEASURE, deadline: number = Number.POSITIVE_INFINITY): MeasureBudget {
  return { maxFiles, count: 0, deadline, exhausted: false }
}

function budgetExceeded(b: MeasureBudget): boolean {
  if (!b.exhausted && (b.count > b.maxFiles || Date.now() > b.deadline)) {
    b.exhausted = true
  }
  return b.exhausted
}

function measureProotDistro(abs: string, budget: MeasureBudget): Measure {
  let bytes = 0
  let files = 0
  let truncated = false
  const containers = path.join(abs, "containers")
  let containersList: fs.Dirent[] = []
  try {
    containersList = fs.readdirSync(containers, { withFileTypes: true })
  } catch {
    return { bytes, files, truncated }
  }
  for (const container of containersList) {
    if (!container.isDirectory() || container.isSymbolicLink()) continue
    const rootfs = path.join(containers, container.name, "rootfs")
    for (const sub of PROOT_ROOTFS_MEASURED) {
      if (budgetExceeded(budget)) {
        truncated = true
        break
      }
      const m = measureDir(path.join(rootfs, sub), budget)
      bytes += m.bytes
      files += m.files
      truncated = truncated || m.truncated
    }
  }
  return { bytes, files, truncated }
}

function measureDir(abs: string, budget: MeasureBudget = freshBudget()): Measure {
  let bytes = 0
  let files = 0
  let truncated = false
  const prootSuffix = path.join("var", "lib", "proot-distro")
  const stack: string[] = [abs]
  while (stack.length > 0) {
    if (budgetExceeded(budget)) {
      truncated = true
      break
    }
    const dir = stack.pop() as string
    // Cegat proot-distro di tengah traversal: rootfs-nya memuat bind ke
    // /data Android utuh, jadi pengukuran naif akan menghitung seluruh
    // userdata Android sebagai konsumsi container.
    if (dir === abs && (dir.endsWith(prootSuffix) || path.basename(dir) === "proot-distro")) {
      return measureProotDistro(dir, budget)
    }
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue
      const child = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        if (child.endsWith(prootSuffix)) {
          const m = measureProotDistro(child, budget)
          bytes += m.bytes
          files += m.files
          truncated = truncated || m.truncated
          continue
        }
        stack.push(child)
      } else if (ent.isFile()) {
        files++
        budget.count++
        if (budgetExceeded(budget)) {
          truncated = true
          stack.length = 0
          break
        }
        try {
          bytes += fs.statSync(child).size
        } catch {}
      }
    }
  }
  return { bytes, files, truncated }
}

function measureEntry(abs: string, budget: MeasureBudget = freshBudget()): Measure {
  try {
    const st = fs.lstatSync(abs)
    if (st.isSymbolicLink()) return { bytes: 0, files: 0, truncated: false }
    if (st.isFile()) return { bytes: st.size, files: 1, truncated: false }
    if (!st.isDirectory()) return { bytes: 0, files: 0, truncated: false }
  } catch {
    return { bytes: 0, files: 0, truncated: false }
  }
  // Rootfs proot-distro dicegat di dalam measureDir (lihat di sana).
  return measureDir(abs, budget)
}

export interface StorageTargetReport {
  label: string
  path: string
  bytes: number
  files: number
  truncated: boolean
  entries: Array<{ name: string; bytes: number; files: number }>
}

function topEntries(abs: string, exclude: Set<string> = new Set(), budget: MeasureBudget = freshBudget()): { entries: StorageTargetReport["entries"]; bytes: number; files: number; truncated: boolean } {
  let names: string[] = []
  try {
    names = fs.readdirSync(abs)
  } catch {
    return { entries: [], bytes: 0, files: 0, truncated: false }
  }
  let files = 0
  let truncated = false
  const measured: Array<{ name: string; bytes: number; files: number; truncated: boolean }> = []
  for (const name of names) {
    if (exclude.has(name)) continue
    if (budgetExceeded(budget)) {
      // Anggaran total habis: entri tersisa tidak diukur, ditandai jujur.
      truncated = true
      break
    }
    const m = measureEntry(path.join(abs, name), budget)
    files += m.files
    truncated = truncated || m.truncated
    if (m.bytes > 0 || m.files > 0) measured.push({ name, ...m })
  }
  measured.sort((a, b) => b.bytes - a.bytes)
  return {
    entries: measured.slice(0, MAX_TOP_ENTRIES).map(({ name, bytes, files: f }) => ({ name, bytes, files: f })),
    bytes: measured.reduce((s, m) => s + m.bytes, 0),
    files,
    truncated,
  }
}

export function storageStatus(
  overrides: Partial<StorageRoots> = {},
  budgetOpts?: { maxFiles?: number; timeMs?: number },
) {
  const roots = resolveStorageRoots(overrides)
  // Satu anggaran total untuk semua target (file + waktu): tanpa ini
  // target "home" menelusur seluruh $HOME secara sinkron sampai
  // selesai — di mesin pemilik itu >30 dtk dan tampak seperti server
  // hang/restart (bug 31 Des 2026, repro timeout 30 dtk exit 124).
  const budget = freshBudget(
    budgetOpts?.maxFiles ?? STORAGE_FILE_BUDGET,
    Date.now() + (budgetOpts?.timeMs ?? STORAGE_TIME_BUDGET_MS),
  )
  const targets: StorageTargetReport[] = []
  const push = (label: string, abs: string, exclude?: Set<string>) => {
    if (!abs || !fs.existsSync(abs)) return
    const t = topEntries(abs, exclude, budget)
    targets.push({ label, path: abs, bytes: t.bytes, files: t.files, truncated: t.truncated, entries: t.entries })
  }
  push("cache", roots.cacheHome)
  push("npm", path.join(roots.home, ".npm"))
  push("opencode-data", roots.dataHome)
  if (roots.prefix) {
    // Prefix Termux diukur SEBELUM sisa home: var/lib/proot-distro
    // diperlakukan khusus oleh measureEntry (hanya subdirektori
    // container yang diukur), dan sisa home yang besar tidak boleh
    // menghabiskan seluruh anggaran lebih dulu.
    const t = topEntries(roots.prefix, undefined, budget)
    targets.push({ label: "termux-prefix", path: roots.prefix, bytes: t.bytes, files: t.files, truncated: t.truncated, entries: t.entries })
  }
  // Home selain target di atas agar total tidak double-count; terakhir
  // karena biasanya yang terbesar dan paling mungkin kena anggaran.
  push("home", roots.home, new Set([".cache", ".npm", ".local"]))
  targets.sort((a, b) => b.bytes - a.bytes)
  return {
    ok: true,
    home: roots.home,
    targets,
    total_bytes: targets.reduce((s, t) => s + t.bytes, 0),
    truncated: budget.exhausted,
    note: "symlink dan bind-mount (termasuk /data di dalam rootfs proot) tidak diikuti; truncated=true berarti anggaran pengukuran (file/waktu) tercapai dan angka bersifat parsial",
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

function clearDirContents(abs: string): void {
  for (const name of fs.readdirSync(abs)) {
    fs.rmSync(path.join(abs, name), { recursive: true, force: true })
  }
}

export interface CachePruneTargetReport {
  name: string
  path: string
  bytes_before: number
  bytes_after: number
  freed_bytes: number
  pruned: boolean
  error?: string
}

export function pruneCaches(opts: {
  confirm?: boolean
  targets?: CacheTargetName[]
  roots?: Partial<StorageRoots>
} = {}) {
  const roots = resolveStorageRoots(opts.roots ?? {})
  const requested = opts.targets?.length ? opts.targets : CACHE_PRUNE_DEFAULT_TARGETS
  const confirm = opts.confirm === true

  const targetDirs = (name: CacheTargetName): string[] => {
    switch (name) {
      case "go-build":
        return [path.join(roots.cacheHome, "go-build")]
      case "npm":
        return [path.join(roots.home, ".npm", "_cacache"), path.join(roots.home, ".npm", "_npx")]
      case "pip":
        return [path.join(roots.cacheHome, "pip")]
      case "opencode-cache":
        // Seluruh ~/.cache/opencode — termasuk subdir bin/ (ripgrep +
        // daemon pty): aktif dipakai core yang hidup, jadi hanya pakai
        // bila sadar server sedang tidak berjalan.
        return [path.join(roots.cacheHome, "opencode")]
      case "opencode-npm":
        // Cache unduhan paket npm milik OpenCode saja; bin/ di sebelahnya
        // (biner aktif) sengaja tidak disentuh.
        return [path.join(roots.cacheHome, "opencode", "npm")]
      case "gem":
        return [path.join(roots.cacheHome, "gem")]
      case "proot-tmp": {
        if (!roots.prefix) return []
        const containers = path.join(roots.prefix, "var", "lib", "proot-distro", "containers")
        if (!fs.existsSync(containers)) return []
        return fs
          .readdirSync(containers, { withFileTypes: true })
          .filter((e) => e.isDirectory() && !e.isSymbolicLink())
          .map((e) => path.join(containers, e.name, "rootfs", "tmp"))
      }
    }
  }

  const reports: CachePruneTargetReport[] = []
  for (const name of requested) {
    const dirs = targetDirs(name)
    if (dirs.length === 0) {
      reports.push({ name, path: "", bytes_before: 0, bytes_after: 0, freed_bytes: 0, pruned: false, error: "target tidak ditemukan di mesin ini" })
      continue
    }
    let before = 0
    let after = 0
    let error: string | undefined
    for (const abs of dirs) {
      try {
        const st = fs.lstatSync(abs)
        if (st.isSymbolicLink() || !st.isDirectory()) {
          error = `bukan direktori-cache biasa (symlink/file): ${abs}`
          continue
        }
        const jail = name === "proot-tmp" ? (roots.prefix as string) : roots.home
        if (!isInside(abs, jail)) {
          error = `target di luar area aman: ${abs}`
          continue
        }
        const mBefore = measureDir(abs)
        before += mBefore.bytes
        if (confirm) {
          clearDirContents(abs)
          after += measureDir(abs).bytes
        } else {
          after += mBefore.bytes
        }
      } catch (err) {
        // Dir cache yang absen bukan kegagalan: lewati diam-diam.
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue
        error = err instanceof Error ? err.message : String(err)
      }
    }
    reports.push({
      name,
      path: dirs.join(", "),
      bytes_before: before,
      bytes_after: after,
      // Dry-run: freed_bytes = yang AKAN dibebaskan bila confirm (seperti
      // log_prune dryRun); bytes_after tetap ukuran aktual saat ini.
      freed_bytes: error ? 0 : confirm ? Math.max(0, before - after) : before,
      pruned: confirm && !error,
      ...(error ? { error } : {}),
    })
  }
  return {
    ok: reports.every((r) => !r.error),
    confirm,
    targets: reports,
    freed_bytes: reports.reduce((s, r) => s + r.freed_bytes, 0),
  }
}
