import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as crypto from "node:crypto"
import * as zlib from "node:zlib"
import { spawn } from "node:child_process"
import { StringDecoder } from "node:string_decoder"
import { fetchWithTimeout } from "./http.ts"

// Logika rilis: git checks, versi (package.json/lock, pyproject, Cargo),
// packaging ZIP + SHA256, GitHub release via gh, smoke test URL.
// Semua perintah eksternal dijalankan sebagai argv (tanpa shell).

export interface CaptureResult {
  code: number | null
  output: string
  timedOut: boolean
  aborted: boolean
  spawnError?: string
}

export async function runCapture(opts: {
  program: string
  args: string[]
  cwd: string
  timeoutMs?: number
  signal?: AbortSignal
  maxOutputChars?: number
}): Promise<CaptureResult> {
  if (opts.signal?.aborted) return { code: null, output: "", timedOut: false, aborted: true }
  const cap = opts.maxOutputChars ?? 1_000_000
  const timeoutMs = opts.timeoutMs ?? 30000
  return new Promise((resolve) => {
    let settled = false
    let timedOut = false
    let aborted = false
    let spawnError: string | undefined
    let output = ""
    const dec = new StringDecoder("utf8")
    let timer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const finish = (code: number | null) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      opts.signal?.removeEventListener("abort", onAbort)
      output += dec.end()
      resolve({ code, output: output.slice(-cap), timedOut, aborted, spawnError })
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(opts.program, opts.args, { cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"] })
    } catch (err) {
      resolve({ code: null, output: "", timedOut: false, aborted: false, spawnError: (err as Error).message })
      return
    }
    const onData = (d: Buffer) => {
      output = (output + dec.write(d)).slice(-cap * 2)
    }
    child.stdout?.on("data", onData)
    child.stderr?.on("data", onData)
    child.on("error", (err) => {
      spawnError = err.message
      finish(null)
    })
    child.on("close", (code) => finish(code))

    const terminate = (kind: "timeout" | "abort") => {
      if (settled) return
      if (kind === "timeout") timedOut = true
      else aborted = true
      try {
        child.kill("SIGTERM")
      } catch {}
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL")
        } catch {}
      }, 1500)
      killTimer.unref?.()
    }
    timer = setTimeout(() => terminate("timeout"), timeoutMs)
    timer.unref?.()
    const onAbort = () => terminate("abort")
    if (opts.signal) {
      if (opts.signal.aborted) terminate("abort")
      else opts.signal.addEventListener("abort", onAbort, { once: true })
    }
  })
}

function findExecutable(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const p = path.join(dir, name)
    try {
      fs.accessSync(p, fs.constants.X_OK)
      if (fs.statSync(p).isFile()) return p
    } catch {}
  }
  return undefined
}

/** Path .git/index.lock bila ada di repo yang membungkus cwd. */
export function findGitIndexLock(cwd: string): string | undefined {
  let dir = path.resolve(cwd)
  for (;;) {
    const gitPath = path.join(dir, ".git")
    try {
      const st = fs.statSync(gitPath)
      let gitDir: string | undefined
      if (st.isDirectory()) gitDir = gitPath
      else if (st.isFile()) {
        const m = fs.readFileSync(gitPath, "utf8").match(/^gitdir:\s*(.+)$/m)
        if (m) gitDir = path.resolve(dir, m[1].trim())
      }
      if (gitDir) {
        const lock = path.join(gitDir, "index.lock")
        return fs.existsSync(lock) ? lock : undefined
      }
    } catch {}
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

async function waitForGitIndexLock(cwd: string, signal?: AbortSignal): Promise<string | undefined> {
  const envTimeout = Number(process.env.DEPLOYER_INDEX_LOCK_TIMEOUT_MS)
  const timeoutMs = Number.isFinite(envTimeout) && envTimeout >= 100 && envTimeout <= 60000 ? envTimeout : 15000
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const lock = findGitIndexLock(cwd)
    if (!lock) return undefined
    if (signal?.aborted) return `dibatalkan saat menunggu ${lock}`
    if (Date.now() >= deadline) {
      return `index.lock ada di ${lock} — operasi git lain mungkin sedang berjalan (menunggu ${Math.round(timeoutMs / 1000)}s). Bila tidak ada proses git yang hidup, file itu lock basi: hapus manual lalu coba lagi.`
    }
    await new Promise((r) => setTimeout(r, 250))
  }
}

async function git(root: string, args: string[], signal?: AbortSignal): Promise<CaptureResult> {
  const lockError = await waitForGitIndexLock(root, signal)
  if (lockError) {
    return { code: null, output: "", timedOut: false, aborted: signal?.aborted ?? false, spawnError: lockError }
  }
  return runCapture({ program: "git", args, cwd: root, timeoutMs: 30000, signal })
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/")
}

export function resolveInside(root: string, input: string): { abs: string; rel: string } | undefined {
  const rootAbs = path.resolve(root)
  const abs = path.isAbsolute(input) ? path.resolve(input) : path.resolve(rootAbs, input)
  const rel = path.relative(rootAbs, abs)
  if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return undefined
  // cek ancestor terdekat yang ada (symlink tidak boleh membawa keluar)
  let ancestor = abs
  for (;;) {
    try {
      fs.lstatSync(ancestor)
      break
    } catch {
      const parent = path.dirname(ancestor)
      if (parent === ancestor) return undefined
      ancestor = parent
    }
  }
  try {
    const realRoot = fs.realpathSync(rootAbs)
    const realAbs = path.join(fs.realpathSync(ancestor), path.relative(ancestor, abs))
    const relReal = path.relative(realRoot, realAbs)
    if (relReal === ".." || relReal.startsWith(".." + path.sep) || path.isAbsolute(relReal)) return undefined
  } catch {
    return undefined
  }
  return { abs, rel: toPosix(rel) }
}

// --- versi -------------------------------------------------------------------

export interface VersionSource {
  file: string
  version: string
  /** Section TOML yang memuat versi (khusus file Cargo: "package" atau "workspace.package"). */
  section?: string
}

const GO_VERSION_FILES = [
  "internal/version/version.go",
  "pkg/version/version.go",
  "version/version.go",
  "internal/version.go",
  "pkg/version.go",
  "version.go",
]

function workspaceMemberCargoFiles(root: string, rootCargoText: string): string[] {
  if (!rootCargoText) return []
  const start = rootCargoText.indexOf("[workspace]")
  if (start < 0) return []
  const rest = rootCargoText.slice(start)
  const nextSection = rest.slice(1).search(/^\[/m)
  const block = nextSection < 0 ? rest : rest.slice(0, nextSection + 1)
  const readArray = (key: string): string[] => {
    const m = block.match(new RegExp(`^${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`, "m"))
    if (!m) return []
    return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1])
  }
  const excludes = readArray("exclude")
  const excluded = (relDir: string) => excludes.some((ex) => relDir === ex || relDir.startsWith(`${ex}/`))
  const out: string[] = []
  const seen = new Set<string>()
  const pushRel = (rel: string) => {
    if (seen.has(rel)) return
    seen.add(rel)
    out.push(rel)
  }
  for (const entry of readArray("members")) {
    const star = entry.indexOf("*")
    if (star >= 0) {
      const base = entry.slice(0, star).replace(/\/$/, "")
      let subdirs: fs.Dirent[] = []
      try {
        subdirs = fs.readdirSync(path.join(root, base), { withFileTypes: true })
      } catch {
        continue
      }
      for (const e of subdirs.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!e.isDirectory()) continue
        const dirRel = base ? `${base}/${e.name}` : e.name
        if (excluded(dirRel)) continue
        const rel = `${dirRel}/Cargo.toml`
        if (fs.existsSync(path.join(root, rel))) pushRel(rel)
      }
    } else {
      if (excluded(entry)) continue
      const rel = `${entry}/Cargo.toml`
      if (fs.existsSync(path.join(root, rel))) pushRel(rel)
    }
  }
  return out
}

export function detectVersionSources(root: string): VersionSource[] {
  const sources: VersionSource[] = []
  const readJson = (name: string): any | undefined => {
    try {
      return JSON.parse(fs.readFileSync(path.join(root, name), "utf8"))
    } catch {
      return undefined
    }
  }
  const pkg = readJson("package.json")
  if (typeof pkg?.version === "string" && pkg.version) sources.push({ file: "package.json", version: pkg.version })
  const lock = readJson("package-lock.json")
  if (typeof lock?.version === "string" && lock.version) sources.push({ file: "package-lock.json", version: lock.version })

  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const tomlVersionIn = (text: string, section: string): string | undefined =>
    text.match(new RegExp(`\\[${escapeRe(section)}\\][\\s\\S]*?^version\\s*=\\s*["']([^"']+)["']`, "m"))?.[1]
  const tomlVersion = (name: string, section: string): string | undefined => {
    try {
      return tomlVersionIn(fs.readFileSync(path.join(root, name), "utf8"), section)
    } catch {
      return undefined
    }
  }
  const py = tomlVersion("pyproject.toml", "project")
  if (py) sources.push({ file: "pyproject.toml", version: py })
  const cargo = tomlVersion("Cargo.toml", "package")
  if (cargo) {
    sources.push({ file: "Cargo.toml", version: cargo, section: "package" })
  } else {
    // Virtual workspace: root hanya [workspace] (biasanya + [workspace.package]).
    // Telusur member crates/* — bug tercatat harness-tool-bugs-deployer-version-workspace.
    let rootCargoText = ""
    try {
      rootCargoText = fs.readFileSync(path.join(root, "Cargo.toml"), "utf8")
    } catch {}
    const wsVersion = rootCargoText ? tomlVersionIn(rootCargoText, "workspace.package") : undefined
    if (wsVersion) sources.push({ file: "Cargo.toml", version: wsVersion, section: "workspace.package" })
    const memberFiles = workspaceMemberCargoFiles(root, rootCargoText)
    for (const rel of memberFiles) {
      let memberText = ""
      try {
        memberText = fs.readFileSync(path.join(root, rel), "utf8")
      } catch {
        continue
      }
      // version.workspace = true diwarisi dari [workspace.package] di atas.
      if (/^\s*version\.workspace\s*=\s*true\b/m.test(memberText)) continue
      const v = tomlVersionIn(memberText, "package")
      if (v) sources.push({ file: rel, version: v, section: "package" })
    }
  }

  // Proyek V: versi hidup di field `version` dalam blok Module { ... }
  // pada v.mod (satu-satunya sumber versi proyek V).
  try {
    const vmod = fs.readFileSync(path.join(root, "v.mod"), "utf8")
    const vm = vmod.match(/^\s*version\s*:\s*['"]([^'"]+)['"]/m)
    if (vm) sources.push({ file: "v.mod", version: vm[1] })
  } catch {}

  // Proyek Go: versi hidup di file kode (go.mod sendiri tidak memuat
  // versi proyek) — cari deklarasi Version di kandidat umum. Baris
  // komentar sengaja tidak cocok: regex berjangkar ke awal baris.
  for (const rel of GO_VERSION_FILES) {
    try {
      const text = fs.readFileSync(path.join(root, rel), "utf8")
      const m = text.match(/^\s*(?:const|var)?\s*Version(?:\s+string)?\s*=\s*"([^"]+)"/m)
      if (m) sources.push({ file: rel, version: m[1] })
    } catch {}
  }
  return sources
}

function parseCore(v: string): [number, number, number] | undefined {
  const m = v.trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)/)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined
}

interface Semver {
  core: [number, number, number]
  pre: string[]
}

/** Parse semver penuh (v-prefix dan +build diterima/dibuang). */
export function parseSemver(v: string): Semver | undefined {
  const m = v.trim().replace(/^v/i, "").replace(/\+.*$/, "").match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/)
  if (!m) return undefined
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] ? m[4].split(".") : [],
  }
}

export function compareSemver(a: Semver, b: Semver): number {
  const core = compareCore(a.core, b.core)
  if (core !== 0) return core
  if (!a.pre.length && !b.pre.length) return 0
  if (!a.pre.length) return 1
  if (!b.pre.length) return -1
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    if (i >= a.pre.length) return -1
    if (i >= b.pre.length) return 1
    const x = a.pre[i]
    const y = b.pre[i]
    if (x === y) continue
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) return Number(x) - Number(y)
    if (xn) return -1
    if (yn) return 1
    return x < y ? -1 : 1
  }
  return 0
}

function compareCore(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}

export type BumpResult =
  | { ok: true; version: string; previous: Record<string, string>; files: string[] }
  | { ok: false; error: string }

function bumpCore(current: [number, number, number], bump: string): string {
  if (bump === "major") return `${current[0] + 1}.0.0`
  if (bump === "minor") return `${current[0]}.${current[1] + 1}.0`
  return `${current[0]}.${current[1]}.${current[2] + 1}`
}

export function bumpVersion(
  root: string,
  opts: { bump?: string; to?: string; allowDowngrade?: boolean },
): BumpResult {
  const sources = detectVersionSources(root)
  if (!sources.length) {
    return { ok: false, error: "tidak ada sumber versi yang ditemukan (package.json/package-lock.json/pyproject.toml/Cargo.toml/v.mod/internal/version/*.go)" }
  }
  // Basis bump adalah versi TERBESAR antar-sumber, bukan sumber utama:
  // sumber yang divergen tidak boleh diam-diam di-downgrade oleh stamp.
  const parsed = sources
    .map((s) => ({ file: s.file, version: s.version, semver: parseSemver(s.version) }))
    .filter((p) => p.semver !== undefined) as { file: string; version: string; semver: Semver }[]
  if (!parsed.length) {
    return { ok: false, error: `versi saat ini tidak bisa dibaca: ${sources[0].version} (${sources[0].file})` }
  }
  const maxSource = parsed.reduce((best, p) => (compareSemver(p.semver, best.semver) > 0 ? p : best), parsed[0])

  let target: string
  if (opts.to !== undefined) {
    const to = opts.to.trim()
    if (!/^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(to)) {
      return { ok: false, error: `versi tujuan tidak valid (harus x.y.z): ${to}` }
    }
    target = to.replace(/^v/i, "")
    const cmp = compareSemver(parseSemver(target)!, maxSource.semver)
    if (cmp === 0) {
      return { ok: false, error: `versi tujuan ${target} sama dengan versi saat ini tertinggi ${maxSource.version} (${maxSource.file})` }
    }
    if (cmp < 0 && opts.allowDowngrade !== true) {
      return {
        ok: false,
        error: `versi tujuan ${target} lebih rendah dari versi tertinggi saat ini ${maxSource.version} (${maxSource.file}) — untuk reset eksplisit kirim allowDowngrade:true`,
      }
    }
  } else {
    const bump = (opts.bump ?? "patch").trim().toLowerCase()
    if (bump !== "patch" && bump !== "minor" && bump !== "major") {
      return { ok: false, error: 'bump harus "patch", "minor", atau "major" (atau kirim to)' }
    }
    target = bumpCore(maxSource.semver.core, bump)
  }

  const previous: Record<string, string> = {}
  const files: string[] = []
  const writeJson = (name: string, mutate: (data: any) => void): boolean => {
    try {
      const abs = path.join(root, name)
      const data = JSON.parse(fs.readFileSync(abs, "utf8"))
      mutate(data)
      fs.writeFileSync(abs, JSON.stringify(data, null, 2) + "\n", "utf8")
      files.push(name)
      return true
    } catch {
      return false
    }
  }
  for (const s of sources) previous[s.file] = s.version

  const present = new Set(sources.map((s) => s.file))
  const failed: string[] = []
  if (present.has("package.json") && !writeJson("package.json", (d) => (d.version = target))) failed.push("package.json")
  if (present.has("package-lock.json")) {
    if (
      !writeJson("package-lock.json", (d) => {
        d.version = target
        if (d.packages?.[""]) d.packages[""].version = target
      })
    ) {
      failed.push("package-lock.json")
    }
  }
  const patchToml = (name: string, section: string): boolean => {
    try {
      const abs = path.join(root, name)
      const text = fs.readFileSync(abs, "utf8")
      const re = new RegExp(`(\\[${section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\][\\s\\S]*?^version\\s*=\\s*["'])[^"']*(["'])`, "m")
      if (!re.test(text)) return false
      fs.writeFileSync(abs, text.replace(re, `$1${target}$2`), "utf8")
      files.push(name)
      return true
    } catch {
      return false
    }
  }
  if (present.has("pyproject.toml") && !patchToml("pyproject.toml", "project")) failed.push("pyproject.toml")
  const patchedCargo = new Set<string>()
  for (const s of sources.filter((x) => x.file.endsWith("Cargo.toml"))) {
    const key = `${s.file}|${s.section ?? "package"}`
    if (patchedCargo.has(key)) continue
    patchedCargo.add(key)
    if (!patchToml(s.file, s.section ?? "package")) failed.push(s.file)
  }
  const patchGoVersion = (name: string): boolean => {
    try {
      const abs = path.join(root, name)
      const text = fs.readFileSync(abs, "utf8")
      const re = /^(\s*(?:const|var)?\s*Version(?:\s+string)?\s*=\s*")[^"]*(")/m
      if (!re.test(text)) return false
      fs.writeFileSync(abs, text.replace(re, `$1${target}$2`), "utf8")
      files.push(name)
      return true
    } catch {
      return false
    }
  }
  for (const rel of GO_VERSION_FILES) if (present.has(rel) && !patchGoVersion(rel)) failed.push(rel)
  const patchVMod = (): boolean => {
    try {
      const abs = path.join(root, "v.mod")
      const text = fs.readFileSync(abs, "utf8")
      const re = /^(\s*version\s*:\s*['"])[^'"]*(['"])/m
      if (!re.test(text)) return false
      fs.writeFileSync(abs, text.replace(re, `$1${target}$2`), "utf8")
      files.push("v.mod")
      return true
    } catch {
      return false
    }
  }
  if (present.has("v.mod") && !patchVMod()) failed.push("v.mod")

  if (!files.length) return { ok: false, error: "tidak ada file versi yang berhasil diperbarui" }
  // Verifikasi ulang: semua sumber harus persis target — tidak ada
  // lagi ok:true di atas file yang separuh ter-update atau tak tersentuh.
  const after = detectVersionSources(root)
  const mismatched = after.filter((s) => parseSemver(s.version) === undefined || compareSemver(parseSemver(s.version)!, parseSemver(target)!) !== 0)
  if (failed.length || mismatched.length) {
    const parts: string[] = []
    if (failed.length) parts.push(`gagal diperbarui: ${failed.join(", ")}`)
    if (mismatched.length) parts.push(`tidak sama dengan target ${target}: ${mismatched.map((s) => `${s.file}=${s.version}`).join(", ")}`)
    return { ok: false, error: `bump sebagian diterapkan (cek git diff): ${parts.join("; ")}` }
  }
  return { ok: true, version: target, previous, files }
}

// --- sync_deps: matriks versi library lokal vs go.mod semua consumer ---------

export interface GoReplace {
  path: string
  replacement: string
  version?: string
}

export interface GoProjectInfo {
  dirAbs: string
  rel: string
  module: string
  requires: { path: string; version: string }[]
  replaces: GoReplace[]
}

export function parseGoMod(text: string): {
  module?: string
  requires: { path: string; version: string }[]
  replaces: GoReplace[]
} {
  const requires: { path: string; version: string }[] = []
  const replaces: GoReplace[] = []
  let module: string | undefined
  let inBlock = false
  let inReplaceBlock = false
  const replaceRe = /^(\S+)(?:\s+v\S+)?\s+=>\s+(\S+)(?:\s+(v\S+))?$/
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\/\/.*$/, "").trim()
    if (!line) continue
    const modM = line.match(/^module\s+(\S+)$/)
    if (modM && !module) module = modM[1]
    if (/^require\s*\($/.test(line)) {
      inBlock = true
      continue
    }
    if (/^replace\s*\($/.test(line)) {
      inReplaceBlock = true
      continue
    }
    if ((inBlock || inReplaceBlock) && line === ")") {
      inBlock = false
      inReplaceBlock = false
      continue
    }
    if (inReplaceBlock) {
      const rm = line.match(replaceRe)
      if (rm) replaces.push({ path: rm[1], replacement: rm[2], ...(rm[3] ? { version: rm[3] } : {}) })
      continue
    }
    const singleReplace = line.match(/^replace\s+(\S+)(?:\s+v\S+)?\s+=>\s+(\S+)(?:\s+(v\S+))?$/)
    if (singleReplace) {
      replaces.push({ path: singleReplace[1], replacement: singleReplace[2], ...(singleReplace[3] ? { version: singleReplace[3] } : {}) })
      continue
    }
    const m = inBlock ? line.match(/^(\S+)\s+(v\S+)$/) : line.match(/^require\s+(\S+)\s+(v\S+)$/)
    if (m) requires.push({ path: m[1], version: m[2] })
  }
  return { module, requires, replaces }
}

const SYNC_SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage", "vendor", "release"])

export function discoverGoProjects(root: string): GoProjectInfo[] {
  let rootAbs = path.resolve(root)
  try {
    rootAbs = fs.realpathSync(rootAbs)
  } catch {}
  const projects: GoProjectInfo[] = []
  const walk = (dir: string, depth: number): void => {
    if (depth > 3) return
    const goMod = path.join(dir, "go.mod")
    if (fs.existsSync(goMod)) {
      try {
        const parsed = parseGoMod(fs.readFileSync(goMod, "utf8"))
        if (parsed.module) {
          projects.push({
            dirAbs: dir,
            rel: toPosix(path.relative(rootAbs, dir)) || ".",
            module: parsed.module,
            requires: parsed.requires,
            replaces: parsed.replaces,
          })
        }
      } catch {}
    }
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (!e.isDirectory() || SYNC_SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue
      walk(path.join(dir, e.name), depth + 1)
    }
  }
  walk(rootAbs, 0)
  projects.sort((a, b) => a.rel.localeCompare(b.rel))
  return projects
}

function compareVersions(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return a.localeCompare(b)
  return compareSemver(pa, pb)
}

export interface SyncDepLibrary {
  module: string
  project: string
  latest: string
  tag: string
}

export interface SyncDepOutdated {
  consumer: string
  module: string
  required: string
  latest: string
  /** Consumer menimpa modul ini dengan replace path lokal — nomor versi require tidak efektif saat ini. */
  replaced_local?: boolean
}

export async function syncDeps(
  root: string,
  opts: { confirm?: boolean; signal?: AbortSignal } = {},
): Promise<
  | {
      ok: true
      libraries: SyncDepLibrary[]
      outdated: SyncDepOutdated[]
      updated: string[]
      errors: string[]
      warnings: string[]
      scanned_projects: number
    }
  | { ok: false; error: string }
> {
  const projects = discoverGoProjects(root)
  if (!projects.length) {
    return {
      ok: false,
      error: "tidak ada proyek Go (go.mod) ditemukan di bawah root sesi — panggil dari folder induk koleksi repo atau tentukan root",
    }
  }

  const errors: string[] = []
  const warnings: string[] = []
  const libraries: SyncDepLibrary[] = []
  const lsRemoteCache = new Map<string, string>()
  for (const p of projects) {
    const top = await git(p.dirAbs, ["rev-parse", "--show-toplevel"], opts.signal)
    if (top.code !== 0 || !top.output.trim()) {
      warnings.push(`${p.rel}: bukan di dalam git repository — dilewati`)
      continue
    }
    const repoAbs = path.resolve(top.output.trim())
    // Prefix subdir dari git sendiri (--show-prefix): kebal perbedaan
    // representasi path bind-mount (/root Termux vs path host aslinya).
    const prefixRun = await git(p.dirAbs, ["rev-parse", "--show-prefix"], opts.signal)
    const subdirRel =
      prefixRun.code === 0 ? toPosix(prefixRun.output.trim().replace(/\/$/, "")) : toPosix(path.relative(repoAbs, p.dirAbs))
    const prefix = !subdirRel || subdirRel === "." ? "v" : `${subdirRel}/v`
    // Query git dijalankan dari p.dirAbs (bukan repoAbs hasil
    // --show-toplevel): path toplevel bisa berupa representasi host
    // bind-mount yang tidak ada di container ini.
    const tagsRun = await git(p.dirAbs, ["tag", "--list", `${prefix}*`, "--sort=-v:refname"], opts.signal)
    if (tagsRun.code !== 0) {
      warnings.push(`${p.rel}: gagal membaca tag lokal — dilewati`)
      continue
    }
    const tagNames = new Set(tagsRun.output.split("\n").map((s) => s.trim()).filter(Boolean))
    // Gabung tag dari remote: clone lokal bisa tertinggal tag rilis terbaru.
    // ls-remote di-cache per repo: modul monorepo berbagi remote yang sama.
    let remoteOutput = lsRemoteCache.get(repoAbs)
    if (remoteOutput === undefined) {
      const remoteRun = await git(p.dirAbs, ["ls-remote", "--tags", "origin"], opts.signal)
      remoteOutput = remoteRun.code === 0 ? remoteRun.output : ""
      lsRemoteCache.set(repoAbs, remoteOutput)
      if (remoteRun.code !== 0) warnings.push(`${p.rel}: ls-remote origin gagal — hanya tag lokal yang dipakai`)
    }
    for (const line of remoteOutput.split("\n")) {
      const ref = line.trim().split(/\s+/).pop() ?? ""
      if (!ref.startsWith(`refs/tags/${prefix}`)) continue
      const tag = ref.slice("refs/tags/".length).replace(/\^\{\}$/, "")
      if (tag.startsWith(prefix)) tagNames.add(tag)
    }
    const versions = [...tagNames]
      .map((tag) => ({ tag, version: tag.slice(prefix.length) }))
      .filter((t) => parseCore(t.version) && /^v?\d+\.\d+\.\d+/.test(t.version))
    if (!versions.length) continue
    const stable = versions.filter((t) => !t.version.includes("-"))
    const pool = stable.length ? stable : versions
    pool.sort((a, b) => compareVersions(a.version, b.version))
    const chosen = pool[pool.length - 1]
    libraries.push({ module: p.module, project: p.rel, latest: chosen.version, tag: chosen.tag })
  }

  const libByModule = new Map(libraries.map((l) => [l.module, l]))
  const outdated: SyncDepOutdated[] = []
  for (const consumer of projects) {
    for (const req of consumer.requires) {
      const lib = libByModule.get(req.path)
      if (!lib || lib.module === consumer.module) continue
      const requiredCore = req.version.replace(/^v/, "")
      if (compareVersions(requiredCore, lib.latest) < 0) {
        // Replace ke path lokal menimpa nomor versi require — tandai
        // eksplisit agar tidak terbaca sebagai drift biasa.
        const localReplace = (consumer.replaces ?? []).find(
          (r) => r.path === req.path && !r.version && !/^v\d/.test(r.replacement),
        )
        outdated.push({
          consumer: consumer.rel,
          module: req.path,
          required: req.version,
          latest: lib.latest,
          ...(localReplace ? { replaced_local: true } : {}),
        })
      }
    }
  }
  outdated.sort((a, b) => a.consumer.localeCompare(b.consumer) || a.module.localeCompare(b.module))

  const updated: string[] = []
  if (opts.confirm && outdated.length) {
    const byConsumer = new Map<string, SyncDepOutdated[]>()
    for (const o of outdated) {
      if (!byConsumer.has(o.consumer)) byConsumer.set(o.consumer, [])
      byConsumer.get(o.consumer)!.push(o)
    }
    const dirByRel = new Map(projects.map((p) => [p.rel, p.dirAbs]))
    for (const [consumerRel, list] of byConsumer) {
      const consumerAbs = dirByRel.get(consumerRel) ?? path.resolve(path.resolve(root), consumerRel)
      let edited = false
      for (const o of list) {
        const edit = await runCapture({
          program: "go",
          args: ["mod", "edit", `-require=${o.module}@v${o.latest}`],
          cwd: consumerAbs,
          timeoutMs: 30000,
          signal: opts.signal,
        })
        if (edit.spawnError || edit.code !== 0) {
          errors.push(`${consumerRel}: go mod edit ${o.module} gagal${edit.spawnError ? ` (${edit.spawnError})` : ""}`)
        } else {
          edited = true
          updated.push(`${consumerRel}: ${o.module} -> v${o.latest}`)
        }
      }
      if (edited) {
        const tidy = await runCapture({
          program: "go",
          args: ["mod", "tidy"],
          cwd: consumerAbs,
          timeoutMs: 120000,
          signal: opts.signal,
        })
        if (tidy.spawnError || tidy.code !== 0) {
          errors.push(`${consumerRel}: go mod tidy gagal${tidy.spawnError ? ` (${tidy.spawnError})` : ""}`)
        }
      }
    }
  }

  return { ok: true, libraries, outdated, updated, errors, warnings, scanned_projects: projects.length }
}

// --- ci race: dispatch workflow GitHub dari mesin lokal -------------------------

export function parseGithubRemote(url: string): { owner: string; repo: string } | undefined {
  const m = url.trim().match(/^(?:git@github\.com:|https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/)
  return m ? { owner: m[1], repo: m[2] } : undefined
}

export interface CiRaceResult {
  ok: boolean
  workflow: string
  ref: string
  run_id?: number
  url?: string
  status?: string
  conclusion?: string
  warnings: string[]
  errors: string[]
  error?: string
}

interface GhWorkflow {
  name: string
  path: string
}

export async function dispatchRaceCI(
  root: string,
  opts: { workflow?: string; branch?: string; wait?: boolean; timeoutMs?: number; signal?: AbortSignal },
): Promise<CiRaceResult> {
  const warnings: string[] = []
  const fail = (error: string, workflow = ""): CiRaceResult => ({
    ok: false,
    workflow,
    ref: "",
    warnings,
    errors: [error],
    error,
  })

  // Root repo: cwd sesi apa adanya, atau satu-satunya subrepo di bawahnya.
  let repoAbs = path.resolve(root)
  const top = await git(repoAbs, ["rev-parse", "--show-toplevel"], opts.signal)
  if (top.code !== 0 || !top.output.trim()) {
    const candidates: string[] = []
    try {
      for (const e of fs.readdirSync(repoAbs, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith(".")) continue
        const dir = path.join(repoAbs, e.name)
        if (fs.existsSync(path.join(dir, ".git"))) candidates.push(dir)
      }
    } catch {}
    if (candidates.length === 1) {
      repoAbs = candidates[0]
      warnings.push(`root sesi bukan repo; memakai satu-satunya subrepo ${path.basename(repoAbs)}`)
    } else if (candidates.length > 1) {
      return fail(`root sesi bukan git repository dan ditemukan beberapa subrepo: ${candidates.map((c) => path.basename(c)).join(", ")} — tentukan lewat sesi di root repo yang dimaksud`)
    } else {
      return fail("bukan git repository — dispatch CI butuh repo git (atau buka sesi di root repo)")
    }
  } else {
    repoAbs = path.resolve(top.output.trim())
  }

  const remote = await git(repoAbs, ["remote", "get-url", "origin"], opts.signal)
  if (remote.code !== 0 || !parseGithubRemote(remote.output)) {
    return fail("remote origin bukan repository GitHub yang bisa di-dispatch lewat gh workflow run")
  }

  const ghBin = findExecutable("gh")
  if (!ghBin) return fail("gh tidak ditemukan di PATH — install GitHub CLI dulu")

  const branchRun = await git(repoAbs, ["branch", "--show-current"], opts.signal)
  const ref = (opts.branch ?? "").trim() || branchRun.output.trim()
  if (!ref || ref === "HEAD") return fail("branch tidak terdeteksi (detached HEAD) — tentukan lewat input branch")

  const listRun = await runCapture({
    program: ghBin,
    args: ["workflow", "list", "--json", "name,path"],
    cwd: repoAbs,
    timeoutMs: 30000,
    signal: opts.signal,
  })
  if (listRun.spawnError || listRun.code !== 0) {
    return fail(`gagal membaca daftar workflow dari GitHub${listRun.spawnError ? ` (${listRun.spawnError})` : ""}`)
  }
  let workflows: GhWorkflow[] = []
  try {
    workflows = JSON.parse(listRun.output)
  } catch {
    return fail("output gh workflow list tidak bisa diparse")
  }
  const wanted = (opts.workflow ?? "").trim()
  let workflow: GhWorkflow | undefined
  if (wanted) {
    // Cocokkan juga basename path dan case-insensitive: pemanggil
    // wajar menulis "race.yml" sementara gh melaporkan path penuh
    // ".github/workflows/race.yml" dan name "Race" — kegagalan cocok
    // di sini dulu termasking bug non-JSON di lapisan output.
    const wantedNorm = wanted.toLowerCase()
    workflow = workflows.find(
      (w) =>
        w.path === wanted ||
        w.name === wanted ||
        w.path.toLowerCase() === wantedNorm ||
        (w.path.split("/").pop() ?? "").toLowerCase() === wantedNorm ||
        w.name.toLowerCase() === wantedNorm,
    )
  } else {
    const raceCandidates = workflows.filter((w) => /race/i.test(`${w.name} ${w.path}`))
    raceCandidates.sort((a, b) => {
      const score = (w: GhWorkflow): number => {
        const base = w.path.split("/").pop() ?? w.path
        if (/^race\.ya?ml$/i.test(base)) return 0
        if (/^race\b/i.test(w.name)) return 1
        return 2
      }
      return score(a) - score(b)
    })
    workflow = raceCandidates[0]
    if (workflow && raceCandidates.length > 1) {
      warnings.push(
        `beberapa workflow race ditemukan (${raceCandidates.map((w) => w.path).join(", ")}); memakai ${workflow.path} — tentukan lewat input workflow untuk memilih yang lain`,
      )
    }
  }
  workflow = workflow ?? undefined
  if (!workflow) {
    const names = workflows.map((w) => `${w.name} (${w.path})`).join(", ") || "(tidak ada)"
    return fail(`workflow race tidak ditemukan. Workflow yang ada: ${names}. Tambahkan .github/workflows/race.yml dengan job go test -race, atau tentukan workflow lewat input workflow`)
  }

  const ahead = await git(repoAbs, ["rev-list", "--count", "@{upstream}..HEAD"], opts.signal)
  if (ahead.code === 0 && Number(ahead.output.trim()) > 0) {
    warnings.push(`${ahead.output.trim()} commit lokal belum ter-push — workflow berjalan dari ref ${ref} di remote, bukan commit lokalmu`)
  }

  const listRuns = async (): Promise<{ runs: any[]; error?: string }> => {
    const r = await runCapture({
      program: ghBin,
      args: ["run", "list", "--workflow", workflow.path, "--branch", ref, "--limit", "5", "--json", "databaseId,status,conclusion,url"],
      cwd: repoAbs,
      timeoutMs: 30000,
      signal: opts.signal,
    })
    if (r.spawnError || r.code !== 0) return { runs: [], error: r.spawnError ?? `gh run list exit ${r.code}` }
    try {
      const parsed = JSON.parse(r.output)
      return { runs: Array.isArray(parsed) ? parsed : [] }
    } catch {
      return { runs: [], error: "output gh run list tidak bisa diparse" }
    }
  }
  const beforeResult = await listRuns()
  if (beforeResult.error) {
    // Tanpa snapshot run terakhir, run baru tidak bisa dibedakan dari
    // run lama — dispatch dalam kondisi buta seperti ini berbahaya.
    return {
      ok: false,
      workflow: workflow.path,
      ref,
      warnings,
      errors: [`tidak bisa membaca daftar run sebelum dispatch (${beforeResult.error}) — dispatch dibatalkan`],
      error: "gagal membaca run existing sebelum dispatch",
    }
  }
  const beforeId = beforeResult.runs[0]?.databaseId as number | undefined

  const dispatched = await runCapture({
    program: ghBin,
    args: ["workflow", "run", workflow.path, "--ref", ref],
    cwd: repoAbs,
    timeoutMs: 60000,
    signal: opts.signal,
  })
  if (dispatched.spawnError || dispatched.code !== 0) {
    return fail(`gh workflow run gagal${dispatched.spawnError ? ` (${dispatched.spawnError})` : ""}`, workflow.path)
  }

  const findRun = async (deadlineMs: number) => {
    const deadline = Date.now() + deadlineMs
    for (;;) {
      const { runs } = await listRuns()
      // Hanya run yang BUKAN snapshot sebelum dispatch yang sah.
      // Di deadline, kembalikan undefined — jangan pernah run lama.
      const fresh = runs.find((r) => r.databaseId !== beforeId)
      if (fresh) return fresh
      if (Date.now() >= deadline) return undefined
      await new Promise((r) => setTimeout(r, 3000))
    }
  }
  const run = await findRun(60000)
  if (!run?.databaseId) {
    return { ok: false, workflow: workflow.path, ref, warnings, errors: ["workflow ter-dispatch tapi run barunya tidak terlihat dalam 60 detik"], error: "run workflow tidak ditemukan setelah dispatch" }
  }

  const timeoutMs = Math.min(1800000, Math.max(10000, opts.timeoutMs ?? 600000))
  let current = run
  if (opts.wait !== false) {
    const deadline = Date.now() + timeoutMs
    while (current.status !== "completed" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5000))
      const { runs } = await listRuns()
      const updated = runs.find((r) => r.databaseId === current.databaseId)
      if (updated) current = updated
      if (opts.signal?.aborted) break
    }
  }
  const completed = current.status === "completed"
  const success = completed && current.conclusion === "success"
  const errors: string[] = []
  let timeoutError: string | undefined
  if (!completed && opts.wait === false) {
    warnings.push(`workflow ter-dispatch; run ${current.databaseId} masih ${current.status ?? "unknown"} (wait:false)`)
  } else if (!completed) {
    timeoutError = `timeout menunggu run selesai setelah ${timeoutMs}ms (status terakhir: ${current.status ?? "unknown"}) — run ${current.databaseId} tetap berjalan di GitHub`
    errors.push(timeoutError)
  }
  if (completed && !success) {
    const logRun = await runCapture({
      program: ghBin,
      args: ["run", "view", String(current.databaseId), "--log-failed"],
      cwd: repoAbs,
      timeoutMs: 120000,
      signal: opts.signal,
      maxOutputChars: 1_000_000,
    })
    if (logRun.code === 0) {
      for (const line of logRun.output.split("\n")) {
        // Log gh berprefix job/step/timestamp — FAIL tidak harus di awal baris.
        if (/DATA RACE|ThreadSanitizer|--- FAIL|\bFAIL\b|panic:/.test(line) && errors.length < 20) {
          errors.push(line.trim().slice(0, 200))
        }
      }
    }
    if (!errors.length) errors.push(`workflow selesai dengan conclusion ${current.conclusion ?? "unknown"}`)
  }
  return {
    // wait:false dengan run yang baru saja ter-dispatch adalah sukses
    // (dispatch berhasil; hasil akhir belum diketahui).
    ok: success || (!completed && opts.wait === false),
    workflow: workflow.path,
    ref,
    run_id: current.databaseId,
    url: typeof current.url === "string" ? current.url : undefined,
    status: current.status,
    conclusion: typeof current.conclusion === "string" ? current.conclusion : undefined,
    warnings,
    errors,
    ...(timeoutError ? { error: timeoutError } : {}),
  }
}

// --- check_release -------------------------------------------------------------

export interface ReleaseCheck {
  name: string
  status: "pass" | "warn" | "fail"
  message: string
}

const WEB_OUT_CANDIDATES = ["dist", "build", "out", ".output/public", ".output"]

export async function checkRelease(
  root: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; checks: ReleaseCheck[]; version?: string }> {
  const checks: ReleaseCheck[] = []
  const push = (name: string, status: ReleaseCheck["status"], message: string) =>
    checks.push({ name, status, message })

  const repo = await git(root, ["rev-parse", "--is-inside-work-tree"], signal)
  if (repo.code !== 0 || repo.output.trim() !== "true") {
    push("git_repo", "fail", repo.spawnError?.includes("index.lock") ? repo.spawnError : "root proyek bukan git repository")
    return { ok: false, checks }
  }
  push("git_repo", "pass", "di dalam git repository")

  const status = await git(root, ["status", "--porcelain"], signal)
  const dirty = status.output.split("\n").filter(Boolean).length
  if (status.code === 0 && dirty === 0) push("clean_tree", "pass", "working tree bersih")
  else push("clean_tree", "fail", `${dirty} entri belum ter-commit (git status --porcelain)`)

  const branch = await git(root, ["branch", "--show-current"], signal)
  const branchName = branch.output.trim()
  if (branchName && branchName !== "HEAD") push("branch", "pass", `branch ${branchName}`)
  else push("branch", "warn", "detached HEAD (bukan di branch)")

  const sources = detectVersionSources(root)
  let version: string | undefined
  if (!sources.length) {
    push("version", "warn", "tidak ada sumber versi (package.json/pyproject/Cargo.toml)")
  } else {
    const unique = [...new Set(sources.map((s) => s.version))]
    version = unique[0]
    if (unique.length === 1) push("version", "pass", `versi konsisten: ${version} (${sources.map((s) => s.file).join(", ")})`)
    else push("version", "fail", `versi antar-file tidak konsisten: ${sources.map((s) => `${s.file}=${s.version}`).join(", ")}`)
  }

  if (version) {
    const tag = await git(root, ["tag", "--list", `v${version}`], signal)
    if (tag.output.trim()) push("tag", "fail", `tag v${version} sudah ada — bump versi dulu`)
    else push("tag", "pass", `tag v${version} belum ada`)
  }

  const origin = await git(root, ["remote", "get-url", "origin"], signal)
  if (origin.code === 0 && origin.output.trim()) push("remote_origin", "pass", origin.output.trim())
  else push("remote_origin", "warn", "remote origin tidak ditemukan")

  const hasWebOut = WEB_OUT_CANDIDATES.some((c) => {
    try {
      return fs.statSync(path.join(root, c)).isDirectory()
    } catch {
      return false
    }
  })
  const hasApk = (() => {
    try {
      const stack = [path.join(root, "build")]
      while (stack.length) {
        const dir = stack.pop()!
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          if (e.isDirectory()) stack.push(path.join(dir, e.name))
          else if (e.isFile() && e.name.toLowerCase().endsWith(".apk")) return true
        }
      }
    } catch {}
    return false
  })()
  if (hasWebOut || hasApk) push("artifacts", "pass", hasWebOut ? "artefak web terdeteksi" : "artefak APK terdeteksi")
  else push("artifacts", "warn", "belum ada artefak terdeteksi (dist/ atau build/**/*.apk) — build dulu")

  if (findExecutable("gh")) push("gh_cli", "pass", "gh tersedia di PATH")
  else push("gh_cli", "warn", "gh tidak ditemukan di PATH (GitHub release butuh gh)")

  return { ok: !checks.some((c) => c.status === "fail"), checks, version }
}

// --- package -------------------------------------------------------------------

function crc32(buf: Buffer): number {
  let crc = 0xffffffff
  for (const byte of buf) {
    crc ^= byte
    for (let k = 0; k < 8; k++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
  }
  return (crc ^ 0xffffffff) >>> 0
}

function dosDateTime(mtimeMs: number): { time: number; date: number } {
  const d = new Date(Math.max(mtimeMs, Date.UTC(1980, 0, 1)))
  const year = Math.max(1980, d.getFullYear())
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  }
}

export function zipBuffer(entries: { name: string; data: Buffer; mtimeMs: number }[]): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name)
    const comp = zlib.deflateRawSync(e.data)
    const crc = crc32(e.data)
    const { time, date } = dosDateTime(e.mtimeMs)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(comp.length, 18)
    local.writeUInt32LE(e.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(8, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(comp.length, 20)
    central.writeUInt32LE(e.data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(Buffer.concat([local, name, comp]))
    centrals.push(Buffer.concat([central, name]))
    offset += 30 + name.length + comp.length
  }
  const cdSize = centrals.reduce((a, c) => a + c.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdSize, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, ...centrals, eocd])
}

/**
 * Perintah build proyek dari manifest-nya:
 * - JS/TS: lockfile + scripts.build (pnpm/yarn/bun/npm) — satu perintah.
 * - Go: satu-satunya cmd/<nama>/main.go (atau main.go di root → binary
 *   bernama modul). Output dir memakai kandidat artefak yang ada
 *   (dist/build/out...), default dist/. Proyek Go multi-binary ambigu
 *   dan tidak ditebak — pakai command eksplisit.
 *
 * Untuk Go, build native selalu pertama (<out>/<nama> polos), lalu
 * cross-compile statis (CGO_ENABLED=0) untuk tiap target di `targets`
 * (default android/arm64 + linux/amd64) dengan suffix
 * `<out>/<nama>-<goos>-<goarch>` — paket rilis yang sama bisa dipakai
 * di Termux/Android maupun server Linux x86. Target sah berbentuk
 * "native" atau "<goos>/<goarch>"; alias "android" = android/arm64,
 * "linux" = linux/amd64.
 */
export function detectBuildCommands(root: string, targets?: string[]): string[][] {
  const has = (name: string): boolean => {
    try {
      return fs.existsSync(path.join(root, name))
    } catch {
      return false
    }
  }
  let jsBuild = false
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
    jsBuild = typeof pkg?.scripts?.build === "string" && pkg.scripts.build.trim().length > 0
  } catch {}
  if (jsBuild) {
    if (has("pnpm-lock.yaml")) return [["pnpm", "run", "build"]]
    if (has("yarn.lock")) return [["yarn", "run", "build"]]
    if (has("bun.lockb") || has("bun.lock")) return [["bun", "run", "build"]]
    return [["npm", "run", "build"]]
  }
  if (!has("go.mod")) return []
  const outDir =
    WEB_OUT_CANDIDATES.find((c) => {
      try {
        return fs.statSync(path.join(root, c)).isDirectory()
      } catch {
        return false
      }
    }) ?? "dist"
  const cmdRoot = path.join(root, "cmd")
  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(cmdRoot, { withFileTypes: true })
  } catch {}
  const mains = entries
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(cmdRoot, e.name, "main.go")))
    .map((e) => e.name)

  let binName: string | undefined
  let pkgPath: string | undefined
  if (mains.length === 1) {
    binName = mains[0]
    pkgPath = `./cmd/${mains[0]}`
  } else if (mains.length === 0 && has("main.go")) {
    binName = path.basename(path.resolve(root))
    try {
      const m = fs.readFileSync(path.join(root, "go.mod"), "utf8").match(/^module\s+(\S+)/m)
      if (m) binName = m[1].split("/").pop() ?? binName
    } catch {}
    pkgPath = "."
  }
  if (!binName || !pkgPath) return []

  const wanted = (targets && targets.length ? targets : ["native", "android/arm64", "linux/amd64"]).map((t) => {
    const raw = t.trim().toLowerCase()
    if (raw === "android") return "android/arm64"
    if (raw === "linux") return "linux/amd64"
    return raw
  })
  const goBuild = (target: string): string[] | undefined => {
    if (target === "native") return ["go", "build", "-o", `${outDir}/${binName}`, pkgPath!]
    const m = target.match(/^([a-z0-9_]+)\/([a-z0-9_]+)$/)
    if (!m) return undefined
    const [, goos, goarch] = m
    return [
      "env",
      "CGO_ENABLED=0",
      `GOOS=${goos}`,
      `GOARCH=${goarch}`,
      "go",
      "build",
      "-o",
      `${outDir}/${binName}-${goos}-${goarch}`,
      pkgPath!,
    ]
  }
  const out: string[][] = []
  for (const t of wanted) {
    const cmd = goBuild(t)
    if (cmd) out.push(cmd)
  }
  return out
}

/** Perintah build pertama (native) — kompatibilitas pemanggil lama. */
export function detectBuildCommand(root: string): string[] | undefined {
  return detectBuildCommands(root, ["native"])[0]
}

export type RebuildResult =
  | { ok: true; rebuilt: boolean; command?: string[]; commands?: string[][]; warning?: string }
  | { ok: false; error: string; command?: string[] }

/**
 * Jalankan build proyek sebelum packaging. Tanpa perintah eksplisit,
 * perintah dideteksi dari manifest (JS satu build; Go native +
 * cross-compile android/linux sesuai targets). Tidak ada perintah
 * terdeteksi bukan kegagalan (artefak di-zip apa adanya, dengan
 * warning). Timeout per perintah 600 detik.
 */
export async function rebuildProject(
  root: string,
  opts: { command?: string[]; commands?: string[][]; targets?: string[]; signal?: AbortSignal } = {},
): Promise<RebuildResult> {
  const commandList: string[][] = opts.command ? [opts.command] : (opts.commands ?? detectBuildCommands(root, opts.targets))
  if (!commandList.length) {
    return {
      ok: true,
      rebuilt: false,
      warning:
        "perintah build tidak terdeteksi otomatis (package.json scripts.build / satu-satunya cmd/*/main.go Go) — artefak di-zip apa adanya; tentukan command eksplisit atau jalankan build proyekmu dulu bila perlu yang segar",
    }
  }
  for (const command of commandList) {
    const program = command[0]
    const programPath = program.includes("/") ? program : findExecutable(program)
    if (!programPath) return { ok: false, error: `perintah build tidak ditemukan di PATH: ${program}`, command }
    // go build -o <dir>/<bin> (langsung atau lewat env pembungkus
    // cross-compile): pastikan dir keluarnya ada (dist baru), dan
    // hapus output lama — go build menolak menimpa file yang bukan
    // object file hasil build sebelumnya.
    const goIndex = command.indexOf("go")
    if (goIndex >= 0) {
      const oi = command.indexOf("-o", goIndex)
      const out = oi >= 0 ? command[oi + 1] : undefined
      if (out && !path.isAbsolute(out)) {
        try {
          fs.mkdirSync(path.join(root, path.dirname(out)), { recursive: true })
          const outAbs = path.join(root, out)
          if (fs.statSync(outAbs).isFile()) fs.rmSync(outAbs, { force: true })
        } catch {}
      }
    }
    const r = await runCapture({
      program: programPath,
      args: command.slice(1),
      cwd: root,
      timeoutMs: 600000,
      signal: opts.signal,
      maxOutputChars: 1_000_000,
    })
    if (r.spawnError) return { ok: false, error: `build gagal dijalankan (${r.spawnError}): ${command.join(" ")}`, command }
    if (r.aborted) return { ok: false, error: "build dibatalkan", command }
    if (r.timedOut) return { ok: false, error: `build timeout setelah 600 detik: ${command.join(" ")}`, command }
    if (r.code !== 0) {
      const tail = r.output.trim().split("\n").filter(Boolean).slice(-5).join(" | ").slice(0, 500)
      return { ok: false, error: `build gagal (exit ${r.code}): ${command.join(" ")}${tail ? ` — ${tail}` : ""}`, command }
    }
  }
  return { ok: true, rebuilt: true, command: commandList[0], commands: commandList }
}

export type PackageResult =
  | { ok: true; artifact: string; sha256: string; files: number; sizeKb: number; warnings: string[] }
  | { ok: false; error: string }

export function packageDir(root: string, dirInput?: string): PackageResult {
  let relDir: string
  let absDir: string
  if (dirInput && dirInput.trim()) {
    const resolved = resolveInside(root, dirInput.trim())
    if (!resolved) return { ok: false, error: `dir di luar proyek atau tidak valid: ${dirInput}` }
    relDir = resolved.rel
    absDir = resolved.abs
  } else {
    const found = WEB_OUT_CANDIDATES.find((c) => {
      try {
        return fs.statSync(path.join(root, c)).isDirectory()
      } catch {
        return false
      }
    })
    if (!found) {
      return { ok: false, error: "tidak ada direktori artefak terdeteksi (dist/build/out/.output) — build dulu atau tentukan dir" }
    }
    relDir = found
    absDir = path.join(root, found)
  }

  let stat: fs.Stats
  try {
    stat = fs.statSync(absDir)
  } catch {
    return { ok: false, error: `dir tidak ditemukan: ${relDir}` }
  }
  if (!stat.isDirectory()) return { ok: false, error: `bukan direktori: ${relDir}` }

  const entries: { name: string; data: Buffer; mtimeMs: number }[] = []
  let totalBytes = 0
  const walk = (dir: string): void => {
    if (entries.length >= 5000) return
    let dirents: fs.Dirent[]
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name))
    for (const e of dirents) {
      const abs = path.join(dir, e.name)
      if (e.isDirectory()) walk(abs)
      else if (e.isFile()) {
        try {
          const st = fs.statSync(abs)
          totalBytes += st.size
          if (totalBytes > 512 * 1024 * 1024) return
          entries.push({ name: toPosix(path.relative(absDir, abs)), data: fs.readFileSync(abs), mtimeMs: st.mtimeMs })
        } catch {}
      }
    }
  }
  walk(absDir)
  if (!entries.length) return { ok: false, error: `direktori artefak kosong: ${relDir}` }
  if (totalBytes > 512 * 1024 * 1024) return { ok: false, error: "total artefak melebihi 512 MiB" }

  const version = detectVersionSources(root)[0]?.version ?? "latest"

  // Jaring pengaman staleness (Isu 1): artefak yang lebih tua dari file
  // versi berarti build belum dijalankan setelah bump — menolak lebih
  // baik daripada men-zip diam-diam biner versi lama.
  const warnings: string[] = []
  const versionFiles = detectVersionSources(root)
  if (version !== "latest" && versionFiles.length) {
    let newestVersionMs = 0
    let newestVersionFile = ""
    for (const vf of versionFiles) {
      try {
        const mt = fs.statSync(path.join(root, vf.file)).mtimeMs
        if (mt > newestVersionMs) {
          newestVersionMs = mt
          newestVersionFile = vf.file
        }
      } catch {}
    }
    const newestArtifactMs = Math.max(...entries.map((e) => e.mtimeMs))
    if (newestVersionMs > 0 && newestArtifactMs < newestVersionMs) {
      return {
        ok: false,
        error: `artefak di ${relDir}/ lebih tua dari file versi ${newestVersionFile} — jalankan build dulu (package dengan rebuild aktif, atau builder_build_*) agar isi zip sesuai versi proyek v${version}`,
      }
    }
    // Isu 4: string versi harus ada di isi paket (biner Go hasil build
    // memuatnya). Tidak ada bukan kegagalan — tapi layak diperingatkan.
    const needle = Buffer.from(version.replace(/^v/, ""))
    const found = entries.some((e) => e.data.length <= 64 * 1024 * 1024 && e.data.includes(needle))
    if (!found) {
      warnings.push(
        `string versi ${version} tidak ditemukan di isi artefak — verifikasi manual bahwa biner dibangun dari sumber versi ini (mis. jalankan biner --version dari dalam zip)`,
      )
    }
  }
  const safeName = relDir.replace(/^\./, "").replace(/[^A-Za-z0-9._-]+/g, "-")
  const artifactName = `${safeName}-v${version}.zip`
  const outDir = path.join(root, "release")
  fs.mkdirSync(outDir, { recursive: true })
  const zip = zipBuffer(entries)
  const outAbs = path.join(outDir, artifactName)
  fs.writeFileSync(outAbs, zip)
  return {
    ok: true,
    artifact: `release/${artifactName}`,
    sha256: crypto.createHash("sha256").update(zip).digest("hex"),
    files: entries.length,
    sizeKb: Math.round((zip.length / 1024) * 10) / 10,
    warnings,
  }
}

// --- github release --------------------------------------------------------------

export function normalizeTag(input: string): string {
  const t = input.trim()
  return t.startsWith("v") ? t : `v${t}`
}

// Bandingkan digest aset di GitHub dengan sha256+ukuran artefak lokal.
// GitHub kini memuat field `digest` ("sha256:<hex>") dan `size` pada
// setiap aset release (terverifikasi live lewat gh release view).
// "no-digest" = API/gh lama tidak menyediakan digest — pemanggil
// memperlakukannya sebagai warning, bukan kegagalan.
export function checkAssetDigest(
  assets: Array<{ name?: unknown; digest?: unknown; size?: unknown }>,
  expected: string,
  localSha256: string,
  localSize?: number,
): { state: "ok" | "mismatch" | "no-digest" | "missing"; message?: string } {
  const mine = assets.find((a) => a?.name === expected)
  if (!mine) return { state: "missing" }
  const m = typeof mine.digest === "string" ? mine.digest.match(/^sha256:([0-9a-f]{64})$/i) : null
  if (!m) return { state: "no-digest" }
  if (m[1].toLowerCase() !== localSha256.toLowerCase()) {
    return { state: "mismatch", message: `sha256 aset GitHub (${m[1].toLowerCase()}) tidak cocok dengan artefak lokal (${localSha256.toLowerCase()}) — unggahan mungkin korup atau tertukar` }
  }
  if (typeof mine.size === "number" && Number.isFinite(mine.size) && localSize !== undefined && mine.size !== localSize) {
    return { state: "mismatch", message: `ukuran aset GitHub (${mine.size}) tidak cocok dengan artefak lokal (${localSize})` }
  }
  return { state: "ok" }
}

export async function defaultReleaseNotes(root: string, tag: string, signal?: AbortSignal): Promise<string> {
  const tagsRun = await git(root, ["tag", "--sort=-v:refname"], signal)
  const tags = tagsRun.output.split("\n").map((s) => s.trim()).filter(Boolean)
  const prev = tags.find((t) => t !== tag)
  const range = prev ? `${prev}..HEAD` : "HEAD"
  const log = await git(root, ["log", "--oneline", "-50", range], signal)
  const lines = log.output.split("\n").map((s) => s.trim()).filter(Boolean)
  return lines.length ? `## Commits\n${lines.map((l) => `- ${l}`).join("\n")}` : ""
}

export interface ReleaseNotesPreview {
  tag: string
  previous_tag: string | null
  commit_count: number
  notes: string
}

/**
 * Pratinjau release notes yang akan dipakai publish: persis badan yang
 * dihasilkan `defaultReleaseNotes` (dipakai `createGithubRelease` bila
 * notes kosong), ditambah tag referensi dan jumlah commit — supaya
 * notes bisa diperiksa/diedit sebelum publish, bukan sesudahnya.
 * Read-only; tanpa tag, HEAD dibandingkan dengan tag terbaru yang ada.
 */
export async function releaseNotesPreview(
  root: string,
  opts: { tag?: string; signal?: AbortSignal } = {},
): Promise<ReleaseNotesPreview> {
  const rawTag = (opts.tag ?? "").trim()
  const tag = rawTag ? normalizeTag(rawTag) : ""
  const tagsRun = await git(root, ["tag", "--sort=-v:refname"], opts.signal)
  const tags = tagsRun.output.split("\n").map((s) => s.trim()).filter(Boolean)
  const previous_tag = tags.find((t) => t !== tag) ?? null
  const notes = await defaultReleaseNotes(root, tag, opts.signal)
  const commit_count = notes ? notes.split("\n").filter((l) => l.startsWith("- ")).length : 0
  return { tag: tag || "(belum ditag)", previous_tag, commit_count, notes }
}

export interface CreateTagResult {
  ok: boolean
  tag: string
  pushed?: boolean
  dry_run?: boolean
  commands?: string[]
  error?: string
}

/**
 * Buat annotated tag di HEAD dan push ke origin — padanan resmi jalur
 * manual `git tag -a <tag> && git push origin <tag>` yang terbukti
 * dipakai model sebagai jalan pintas melewati deployer. Tag yang
 * sudah ada (lokal atau remote) ditolak tanpa opsi force; dryRun
 * hanya melaporkan rencana perintahnya. Gate publish (allowPublish)
 * ditegakkan di lapisan tool, sama seperti github_release.
 */
export async function createTag(
  root: string,
  opts: { tag: string; message?: string; dryRun?: boolean; signal?: AbortSignal },
): Promise<CreateTagResult> {
  const rawTag = (opts.tag ?? "").trim()
  const tag = rawTag ? normalizeTag(rawTag) : ""
  if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag)) {
    return { ok: false, tag, error: `tag tidak valid (harus seperti v1.2.3): ${opts.tag ?? ""}` }
  }
  const existing = await git(root, ["tag", "-l", tag], opts.signal)
  if (existing.output.trim()) return { ok: false, tag, error: `tag sudah ada secara lokal: ${tag} — penagging ulang tidak didukung (tidak ada force)` }
  const remote = await git(root, ["ls-remote", "origin", `refs/tags/${tag}`], opts.signal)
  if (remote.code === 0 && remote.output.trim()) return { ok: false, tag, error: `tag sudah ada di origin: ${tag}` }
  const message = (opts.message ?? "").trim() || tag
  const commands = [`git tag -a ${tag} -m "${message}"`, `git push origin ${tag}`]
  if (opts.dryRun) return { ok: true, tag, dry_run: true, commands }
  const made = await git(root, ["tag", "-a", tag, "-m", message], opts.signal)
  if (made.spawnError || made.code !== 0) {
    return { ok: false, tag, error: made.spawnError ?? `git tag gagal (exit ${made.code}): ${made.output.trim().slice(-300)}` }
  }
  const pushed = await git(root, ["push", "origin", tag], opts.signal)
  if (pushed.spawnError || pushed.code !== 0) {
    return {
      ok: false,
      tag,
      pushed: false,
      error: `${pushed.spawnError ?? `push gagal (exit ${pushed.code})`} — tag ${tag} sudah dibuat lokal; push manual: git push origin ${tag}`,
    }
  }
  return { ok: true, tag, pushed: true, commands }
}

export type GithubReleaseResult =
  | { ok: true; tag: string; draft: boolean; url: string; artifacts: string[] }
  | { ok: false; error: string }

export async function createGithubRelease(
  root: string,
  opts: { tag: string; title?: string; notes?: string; draft: boolean; artifacts: string[]; signal?: AbortSignal },
): Promise<GithubReleaseResult> {
  if (!findExecutable("gh")) return { ok: false, error: "gh tidak ditemukan di PATH — install GitHub CLI dulu" }
  const tag = normalizeTag(opts.tag)
  if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag)) {
    return { ok: false, error: `tag tidak valid (harus seperti v1.2.3): ${opts.tag}` }
  }
  const artifactAbs: string[] = []
  for (const a of opts.artifacts) {
    const resolved = resolveInside(root, a)
    if (!resolved) return { ok: false, error: `artefak di luar proyek atau tidak valid: ${a}` }
    try {
      if (!fs.statSync(resolved.abs).isFile()) return { ok: false, error: `artefak bukan file: ${a}` }
    } catch {
      return { ok: false, error: `artefak tidak ditemukan: ${a}` }
    }
    artifactAbs.push(resolved.abs)
  }

  const ghPath = findExecutable("gh")!
  const ghRun = (args: string[]) =>
    runCapture({ program: ghPath, args, cwd: root, timeoutMs: 120000, signal: opts.signal, maxOutputChars: 200000 })
  const tailOf = (r: CaptureResult): string =>
    r.output.trim().split("\n").filter(Boolean).slice(-3).join(" | ").slice(0, 300)

  // Draft untuk tag ini sudah ada? Promosikan draft yang sama — membuat
  // release baru di sampingnya meninggalkan draft yatim untagged.
  const view = await ghRun(["release", "view", tag, "--json", "tagName,isDraft,url"])
  let existingDraftUrl: string | undefined
  if (view.code === 0) {
    let parsed: any
    try {
      parsed = JSON.parse(view.output)
    } catch {
      return { ok: false, error: "output gh release view tidak bisa diparse" }
    }
    if (parsed?.isDraft !== true) {
      return { ok: false, error: `release ${tag} sudah terbit (bukan draft) — tidak ada yang perlu dibuat` }
    }
    existingDraftUrl = typeof parsed.url === "string" ? parsed.url : ""
  } else if (!/not found/i.test(view.output)) {
    const tail = tailOf(view)
    return { ok: false, error: `gagal memeriksa release ${tag} yang sudah ada${tail ? ` — ${tail}` : ""}` }
  }

  if (existingDraftUrl !== undefined) {
    let finalUrl = existingDraftUrl
    if (artifactAbs.length) {
      const up = await ghRun(["release", "upload", tag, ...artifactAbs, "--clobber"])
      if (up.code !== 0 || up.spawnError) {
        return { ok: false, error: `unggah artefak ke draft ${tag} gagal${up.spawnError ? ` (${up.spawnError})` : ` — ${tailOf(up)}`}` }
      }
    }
    if (!opts.draft) {
      const pub = await ghRun(["release", "edit", tag, "--draft=false"])
      if (pub.code !== 0 || pub.spawnError) {
        return { ok: false, error: `mempublikasikan draft ${tag} gagal${pub.spawnError ? ` (${pub.spawnError})` : ` — ${tailOf(pub)}`}` }
      }
      // URL draft pra-publish bisa berupa untagged-<hash>; URL publik
      // asli baru ada setelah publish — ambil ulang dari GitHub dan
      // pakai itu bila tersedia.
      const after = await ghRun(["release", "view", tag, "--json", "url"])
      if (after.code === 0) {
        try {
          const parsed = JSON.parse(after.output)
          if (typeof parsed?.url === "string" && parsed.url) finalUrl = parsed.url
        } catch {}
      }
    }
    return { ok: true, tag, draft: opts.draft, url: finalUrl, artifacts: opts.artifacts }
  }

  // Tag wajib sudah ada di remote origin: gh release create --draft
  // untuk tag yang belum ter-push menghasilkan draft yatim
  // untagged-<hash> di GitHub (terjadi berulang di rilis ChronosPrem).
  const remoteTag = await git(root, ["ls-remote", "--tags", "origin", `refs/tags/${tag}`], opts.signal)
  if (remoteTag.code !== 0 || !remoteTag.output.trim()) {
    return {
      ok: false,
      error: `tag ${tag} belum ada di remote origin — push dulu (git push origin ${tag}) sebelum membuat release; draft untuk tag yang belum ter-push menjadi draft yatim untagged di GitHub`,
    }
  }

  const notes = (opts.notes ?? "").trim() || (await defaultReleaseNotes(root, tag, opts.signal))
  const args = ["release", "create", tag, ...artifactAbs, "--title", (opts.title ?? "").trim() || tag, "--notes", notes]
  if (opts.draft) args.push("--draft")
  const run = await runCapture({ program: "gh", args, cwd: root, timeoutMs: 180000, signal: opts.signal, maxOutputChars: 200000 })
  if (run.spawnError) return { ok: false, error: `gagal menjalankan gh: ${run.spawnError}` }
  if (run.aborted) return { ok: false, error: "dibatalkan" }
  if (run.timedOut) return { ok: false, error: "gh release create timeout" }
  if (run.code !== 0) {
    const tail = run.output.trim().split("\n").filter(Boolean).slice(-3).join(" | ").slice(0, 300)
    return { ok: false, error: `gh release create gagal (exit ${run.code})${tail ? ` — ${tail}` : ""}` }
  }
  const url = run.output.trim().split(/\s+/).filter((w) => w.startsWith("http")).pop() ?? ""
  return { ok: true, tag, draft: opts.draft, url, artifacts: opts.artifacts }
}

// --- CI status/wait ad-hoc -------------------------------------------------------

export interface CiRunInfo {
  run_id: number
  status: string
  conclusion?: string
  url?: string
  head_sha: string
  head_branch: string
  duration_ms?: number
}

async function listCiRuns(root: string, signal?: AbortSignal): Promise<{ runs: CiRunInfo[]; error?: string }> {
  const ghPath = findExecutable("gh")
  if (!ghPath) return { runs: [], error: "gh tidak ditemukan di PATH" }
  const r = await runCapture({
    program: ghPath,
    args: ["run", "list", "--limit", "30", "--json", "databaseId,status,conclusion,url,headSha,headBranch,startedAt,updatedAt"],
    cwd: root,
    timeoutMs: 30000,
    signal,
  })
  if (r.spawnError || r.code !== 0) return { runs: [], error: r.spawnError ?? `gh run list exit ${r.code}` }
  try {
    const parsed = JSON.parse(r.output) as any[]
    const runs: CiRunInfo[] = parsed.map((x) => {
      const started = x.startedAt ? Date.parse(x.startedAt) : NaN
      const updated = x.updatedAt ? Date.parse(x.updatedAt) : NaN
      return {
        run_id: Number(x.databaseId),
        status: String(x.status ?? ""),
        ...(x.conclusion ? { conclusion: String(x.conclusion) } : {}),
        ...(typeof x.url === "string" ? { url: x.url } : {}),
        head_sha: String(x.headSha ?? ""),
        head_branch: String(x.headBranch ?? ""),
        ...(Number.isFinite(started) && Number.isFinite(updated) && updated > started ? { duration_ms: updated - started } : {}),
      }
    })
    return { runs }
  } catch {
    return { runs: [], error: "output gh run list tidak bisa diparse" }
  }
}

/**
 * Resolusi target CI: sha pendek (7–39 hex) diperpanjang dulu ke full
 * SHA — dari commit lokal (`git rev-parse <prefix>^{commit}`), lalu
 * fallback ke daftar run CI pada branch yang headSha-nya berprefix
 * sama. Prefix yang tak dikenal di keduanya adalah error CEPAT
 * (bukan bahan polling sampai timeout), karena headSha persis tidak
 * akan pernah cocok dengan prefix.
 */
async function resolveCiTarget(
  root: string,
  opts: { sha?: string; branch?: string },
  signal?: AbortSignal,
): Promise<{ sha: string; branch: string } | { error: string }> {
  const branch =
    (opts.branch ?? "").trim() || (await git(root, ["branch", "--show-current"], signal)).output.trim()
  const rawSha = (opts.sha ?? "").trim()
  if (!rawSha) {
    const sha = (await git(root, ["rev-parse", "HEAD"], signal)).output.trim()
    if (!sha) return { error: "tidak bisa menentukan sha (HEAD tidak terbaca) — beri input sha" }
    return { sha, branch }
  }
  if (/^[0-9a-f]{7,39}$/i.test(rawSha)) {
    const prefix = rawSha.toLowerCase()
    const local = await git(root, ["rev-parse", `${prefix}^{commit}`], signal)
    const localSha = local.output.trim().toLowerCase()
    if (local.code === 0 && /^[0-9a-f]{40}$/.test(localSha)) return { sha: localSha, branch }
    const { runs, error } = await listCiRuns(root, signal)
    if (error) return { error }
    const candidates = [
      ...new Set(
        runs
          .filter((x) => x.head_sha.toLowerCase().startsWith(prefix) && (!branch || x.head_branch === branch))
          .map((x) => x.head_sha),
      ),
    ]
    if (candidates.length === 1) return { sha: candidates[0], branch }
    if (candidates.length > 1) {
      return { error: `sha prefix ambigu: ${rawSha} cocok dengan ${candidates.map((c) => c.slice(0, 7)).join(", ")} — pakai full SHA` }
    }
    return { error: `sha prefix tidak dikenal: ${rawSha} (bukan commit lokal, bukan prefix run CI mana pun)` }
  }
  return { sha: rawSha, branch }
}

/** Status run CI terakhir untuk sha+branch (default HEAD + branch aktif). */
export async function ciStatus(
  root: string,
  opts: { sha?: string; branch?: string; signal?: AbortSignal } = {},
): Promise<
  | { ok: true; found: boolean; sha: string; branch: string; run?: CiRunInfo }
  | { ok: false; error: string }
> {
  const resolved = await resolveCiTarget(root, opts, opts.signal)
  if ("error" in resolved) return { ok: false, error: resolved.error }
  const { sha, branch } = resolved
  const { runs, error } = await listCiRuns(root, opts.signal)
  if (error) return { ok: false, error }
  const run = runs.find((x) => x.head_sha === sha && (branch ? x.head_branch === branch : true))
  return { ok: true, found: run !== undefined, sha, branch, ...(run ? { run } : {}) }
}

/**
 * Blokir sampai run CI (sha+branch) selesai atau timeout. Timeout
 * mengembalikan status parsial yang jelas (state "timeout" dengan
 * run terakhir bila sempat terlihat, atau "not_found"), bukan
 * panggilan menggantung.
 */
export async function ciWait(
  root: string,
  opts: { sha?: string; branch?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<
  | {
      ok: boolean
      state: "completed" | "timeout" | "not_found"
      sha: string
      branch: string
      run?: CiRunInfo
      waited_ms: number
      error?: string
    }
  | { ok: false; state: "error"; error: string }
> {
  const resolved = await resolveCiTarget(root, opts, opts.signal)
  if ("error" in resolved) return { ok: false, state: "error", error: resolved.error }
  const { sha, branch } = resolved
  const timeoutMs = Math.min(1800000, Math.max(1000, Math.round(opts.timeoutMs ?? 600000)))
  const startedAt = Date.now()
  const deadline = startedAt + timeoutMs
  let lastRun: CiRunInfo | undefined
  for (;;) {
    const { runs, error } = await listCiRuns(root, opts.signal)
    if (error) return { ok: false, state: "error", error }
    const run = runs.find((x) => x.head_sha === sha && (branch ? x.head_branch === branch : true))
    if (run) {
      lastRun = run
      if (run.status === "completed") {
        return {
          ok: run.conclusion === "success",
          state: "completed",
          sha,
          branch,
          run,
          waited_ms: Date.now() - startedAt,
        }
      }
    }
    if (opts.signal?.aborted) return { ok: false, state: "error", error: "dibatalkan" }
    if (Date.now() >= deadline) {
      return {
        ok: false,
        state: lastRun ? "timeout" : "not_found",
        sha,
        branch,
        ...(lastRun ? { run: lastRun } : {}),
        waited_ms: Date.now() - startedAt,
        error: lastRun
          ? `timeout ${timeoutMs}ms — run terakhir masih ${lastRun.status}`
          : `timeout ${timeoutMs}ms — tidak ada run CI untuk ${branch || "(branch apa pun)"}@${sha.slice(0, 7)}`,
      }
    }
    await new Promise((res) => setTimeout(res, 5000))
  }
}

export interface CiFailureDigest {
  run: number
  url?: string
  job: string
  failed_step: string
  first_error: string
}

/**
 * Ringkas kegagalan run CI menjadi daftar terstruktur
 * {run, job, failed_step, first_error} — menggantikan kebiasaan
 * menumpuk log mentah `gh run view --log-failed` ke konteks.
 * Sumber: `gh run view <id> --json jobs` untuk job/step yang gagal,
 * lalu `gh run view <id> --log-failed` untuk baris error pertama.
 */
export async function ciFailureDigest(
  root: string,
  opts: { runId?: string; sha?: string; branch?: string; signal?: AbortSignal } = {},
): Promise<
  | { ok: true; run: number; url?: string; failures: CiFailureDigest[] }
  | { ok: false; error: string }
> {
  const ghPath = findExecutable("gh")
  if (!ghPath) return { ok: false, error: "gh tidak ditemukan di PATH" }
  let runId = (opts.runId ?? "").trim()
  let url: string | undefined
  if (!runId) {
    const st = await ciStatus(root, { sha: opts.sha, branch: opts.branch, signal: opts.signal })
    if (!st.ok) return { ok: false, error: st.error }
    if (!st.found || !st.run) return { ok: false, error: "tidak ada run CI untuk target ini" }
    runId = String(st.run.run_id)
    url = st.run.url
  }
  const view = await runCapture({
    program: ghPath,
    args: ["run", "view", runId, "--json", "jobs,url"],
    cwd: root,
    timeoutMs: 30000,
    signal: opts.signal,
  })
  if (view.spawnError || view.code !== 0) {
    return { ok: false, error: view.spawnError ?? `gh run view exit ${view.code}` }
  }
  let parsed: any
  try {
    parsed = JSON.parse(view.output)
  } catch {
    return { ok: false, error: "output gh run view tidak bisa diparse" }
  }
  if (!url && typeof parsed.url === "string") url = parsed.url
  const jobs: any[] = Array.isArray(parsed.jobs) ? parsed.jobs : []
  const failedJobs = jobs.filter((j) => j.conclusion && j.conclusion !== "success" && j.conclusion !== "skipped")
  if (!failedJobs.length) {
    return { ok: true, run: Number(runId), ...(url ? { url } : {}), failures: [] }
  }
  // Ambil log gagal sekali; format baris: "<job>\t<step>\t<timestamp> <pesan>"
  const log = await runCapture({
    program: ghPath,
    args: ["run", "view", runId, "--log-failed"],
    cwd: root,
    timeoutMs: 60000,
    signal: opts.signal,
    maxOutputChars: 2_000_000,
  })
  const logLines = log.code === 0 ? log.output.split("\n") : []
  const firstErrorFor = (jobName: string, stepName: string): string => {
    const candidates = logLines.filter((line) => {
      const parts = line.split("\t")
      if (parts.length < 3) return false
      return parts[0].trim() === jobName && parts[1].trim() === stepName
    })
    const pick = candidates.find((l) => /##\[error\]|\berror\b|\bfail(ed|ure)?\b|exit code/i.test(l)) ?? candidates[0]
    if (!pick) return ""
    const parts = pick.split("\t")
    const msg = parts.slice(2).join("\t").replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s*/, "").trim()
    return msg.slice(0, 500)
  }
  const failures: CiFailureDigest[] = failedJobs.map((j) => {
    const steps: any[] = Array.isArray(j.steps) ? j.steps : []
    const failedStep = steps.find((s) => s.conclusion && s.conclusion !== "success" && s.conclusion !== "skipped")
    const jobName = String(j.name ?? "")
    const stepName = String(failedStep?.name ?? "")
    return {
      run: Number(runId),
      ...(url ? { url } : {}),
      job: jobName,
      failed_step: stepName,
      first_error: firstErrorFor(jobName, stepName),
    }
  })
  return { ok: true, run: Number(runId), ...(url ? { url } : {}), failures }
}

export interface CiDownloadArtifactResult {
  ok: boolean
  run_id?: number
  repo?: string
  artifact?: string
  dest_dir?: string
  files?: string[]
  bytes?: number
  error?: string
}

function parseGithubRepoSlug(raw: string): string | undefined {
  const t = raw.trim()
  const m =
    t.match(/github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/) ??
    t.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/)
  return m ? `${m[1]}/${m[2]}` : undefined
}

/**
 * Unduh satu artifact dari run CI ke folder proyek (default build/) —
 * penutup alur "CI yang build, lokal yang audit": APK hasil CI
 * diletakkan di tempat yang dicari builder_apk_studio (build:false),
 * tanpa pernah membangun APK di mesin ini. Artifact wajib memuat
 * minimal satu .apk; file yang sudah ada hanya ditimpa bila
 * overwrite:true (semua target dicek dulu sebelum ada yang disalin).
 */
export async function ciDownloadArtifact(
  root: string,
  opts: { runId?: string; artifact?: string; repo?: string; destDir?: string; overwrite?: boolean; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<CiDownloadArtifactResult> {
  const fail = (error: string): CiDownloadArtifactResult => ({ ok: false, error })
  const runIdRaw = String(opts.runId ?? "").trim()
  if (!/^\d+$/.test(runIdRaw)) return fail("runId wajib berupa angka run id GitHub Actions")
  const ghPath = findExecutable("gh")
  if (!ghPath) return fail("gh tidak ditemukan di PATH — install GitHub CLI dulu")
  let repo = parseGithubRepoSlug(opts.repo ?? "")
  if (!repo) {
    const remote = await git(root, ["remote", "get-url", "origin"], opts.signal)
    repo = parseGithubRepoSlug(remote.output)
  }
  if (!repo) return fail("tidak bisa menentukan repo GitHub — beri input repo (owner/name)")
  const rootAbs = path.resolve(root)
  const destAbs = path.resolve(rootAbs, (opts.destDir ?? "").trim() || "build")
  if (destAbs !== rootAbs && !destAbs.startsWith(rootAbs + path.sep)) {
    return fail(`destDir harus di dalam proyek: ${opts.destDir}`)
  }
  const listRes = await runCapture({
    program: ghPath,
    args: ["api", `repos/${repo}/actions/runs/${runIdRaw}/artifacts?per_page=100`],
    cwd: root,
    timeoutMs: 30000,
    signal: opts.signal,
  })
  if (listRes.spawnError || listRes.code !== 0) {
    return fail(listRes.spawnError ?? `gh api artifacts exit ${listRes.code}: ${listRes.output.slice(-200)}`)
  }
  let available: Array<{ name: string }> = []
  try {
    const parsed = JSON.parse(listRes.output) as { artifacts?: Array<{ name?: string; expired?: boolean }> }
    available = (parsed.artifacts ?? []).flatMap((a) =>
      typeof a.name === "string" && a.name && a.expired !== true ? [{ name: a.name }] : [],
    )
  } catch {
    return fail("output gh api artifacts tidak bisa diparse")
  }
  const wanted = (opts.artifact ?? "").trim()
  const chosen = wanted ? available.find((a) => a.name === wanted) : available.length === 1 ? available[0] : undefined
  if (!chosen) {
    return fail(
      wanted
        ? `artifact "${wanted}" tidak ditemukan di run ${runIdRaw} (tersedia: ${available.map((a) => a.name).join(", ") || "tidak ada"})`
        : `run ${runIdRaw} punya ${available.length} artifact aktif — tentukan nama artifact-nya (tersedia: ${available.map((a) => a.name).join(", ")})`,
    )
  }
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "deployer-artifact-"))
  try {
    const timeoutMs = Math.min(1800000, Math.max(1000, Math.round(opts.timeoutMs ?? 300000)))
    const dl = await runCapture({
      program: ghPath,
      args: ["run", "download", runIdRaw, "--repo", repo, "--name", chosen.name, "--dir", staging],
      cwd: root,
      timeoutMs,
      signal: opts.signal,
    })
    if (dl.spawnError || dl.code !== 0) {
      return fail(dl.spawnError ?? `gh run download exit ${dl.code}: ${dl.output.slice(-300)}`)
    }
    const apks: string[] = []
    let visited = 0
    const walk = (dir: string, depth: number): void => {
      if (depth > 6 || visited++ > 5000) return
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        const abs = path.join(dir, e.name)
        if (e.isDirectory()) walk(abs, depth + 1)
        else if (e.isFile() && e.name.toLowerCase().endsWith(".apk")) {
          try {
            if (fs.statSync(abs).size > 0) apks.push(abs)
          } catch {}
        }
      }
    }
    walk(staging, 0)
    if (!apks.length) {
      return fail(`artifact "${chosen.name}" tidak memuat file .apk — tool ini khusus alur APK; unduh manual untuk artifact lain`)
    }
    const planned = apks.map((abs) => ({ from: abs, to: path.join(destAbs, path.relative(staging, abs)) }))
    if (!opts.overwrite) {
      const conflict = planned.find((p) => fs.existsSync(p.to))
      if (conflict) {
        return fail(`file sudah ada: ${path.relative(rootAbs, conflict.to)} — pakai overwrite:true untuk menimpa`)
      }
    }
    let bytes = 0
    const files: string[] = []
    for (const p of planned) {
      fs.mkdirSync(path.dirname(p.to), { recursive: true })
      fs.copyFileSync(p.from, p.to)
      bytes += fs.statSync(p.to).size
      files.push(path.relative(rootAbs, p.to).split(path.sep).join("/"))
    }
    files.sort()
    return {
      ok: true,
      run_id: Number(runIdRaw),
      repo,
      artifact: chosen.name,
      dest_dir: path.relative(rootAbs, destAbs).split(path.sep).join("/") || ".",
      files,
      bytes,
    }
  } finally {
    try {
      fs.rmSync(staging, { recursive: true, force: true })
    } catch {}
  }
}

export interface BackgroundJobMeta {
  id: string
  name?: string
  command: string[]
  cwd_rel: string
  started_at: string
  started_at_ms: number
  pid: number
  timeout_ms?: number
}

const JOB_ID_RE = /^[a-z0-9]+-[a-f0-9]{8}$/

function jobsDir(rootAbs: string): string {
  return path.join(rootAbs, ".deployer-jobs")
}

/**
 * Jalankan perintah argv terlepas (detached, tanpa shell) dengan output
 * dialirkan ke .deployer-jobs/<id>.log — formalisasi pola detached yang
 * selama ini dirakit manual via setsid/nohup untuk suite/build panjang
 * yang harus bertahan melewati restart server. Metadata (termasuk argv
 * apa adanya) tercatat di .deployer-jobs/<id>.json — jangan selipkan
 * secret di argv.
 */
export async function startBackgroundJob(
  root: string,
  opts: { command?: unknown; name?: string; cwdRel?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<
  | { ok: true; job_id: string; pid: number; log_path: string; started_at: string }
  | { ok: false; error: string }
> {
  const fail = (error: string) => ({ ok: false as const, error })
  const command = (Array.isArray(opts.command) ? opts.command : []).map((c) => (typeof c === "string" ? c : ""))
  if (!command.length || command.length > 50 || command.some((c) => !c || c.length > 500)) {
    return fail("command harus array string tidak kosong (maks. 50 item, tiap item maks. 500 char)")
  }
  if (!command[0].includes("/") && !findExecutable(command[0])) {
    return fail(`program tidak ditemukan di PATH: ${command[0]}`)
  }
  const rootAbs = path.resolve(root)
  const cwdAbs = path.resolve(rootAbs, (opts.cwdRel ?? "").trim() || ".")
  if (cwdAbs !== rootAbs && !cwdAbs.startsWith(rootAbs + path.sep)) {
    return fail(`cwd harus di dalam proyek: ${opts.cwdRel}`)
  }
  if (opts.signal?.aborted) return fail("dibatalkan")
  const dir = jobsDir(rootAbs)
  fs.mkdirSync(dir, { recursive: true })
  const id = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`
  const logAbs = path.join(dir, `${id}.log`)
  const metaAbs = path.join(dir, `${id}.json`)
  const fd = fs.openSync(logAbs, "a")
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(command[0], command.slice(1), {
      cwd: cwdAbs,
      detached: true,
      stdio: ["ignore", fd, fd],
      env: process.env,
    })
  } catch (err) {
    try { fs.closeSync(fd) } catch {}
    return fail(`gagal menjalankan ${command[0]}: ${(err as Error).message}`)
  }
  try { fs.closeSync(fd) } catch {}
  child.on("error", () => {})
  if (!child.pid) return fail(`gagal menjalankan ${command[0]} (spawn error)`)
  child.unref()
  const startedAtMs = Date.now()
  const meta: BackgroundJobMeta = {
    id,
    ...(opts.name?.trim() ? { name: opts.name.trim().slice(0, 80) } : {}),
    command,
    cwd_rel: path.relative(rootAbs, cwdAbs).split(path.sep).join("/") || ".",
    started_at: new Date(startedAtMs).toISOString(),
    started_at_ms: startedAtMs,
    pid: child.pid,
    ...(opts.timeoutMs ? { timeout_ms: opts.timeoutMs } : {}),
  }
  fs.writeFileSync(metaAbs, JSON.stringify(meta, null, 2) + "\n", "utf8")
  return {
    ok: true,
    job_id: id,
    pid: child.pid,
    log_path: path.relative(rootAbs, logAbs).split(path.sep).join("/"),
    started_at: meta.started_at,
  }
}

/**
 * Status job latar: running/done/runtime-timeout dari liveness PID +
 * umur; ekor log dibaca dari file. Exit code proses detached tidak
 * terekam (prosesnya bukan anak yang ditunggu siapa pun) — ekor log
 * adalah buktinya. Tidak pernah membunuh apa pun.
 */
export async function jobStatus(
  root: string,
  opts: { jobId?: string } = {},
): Promise<
  | {
      ok: true
      job_id: string
      name?: string
      state: "running" | "running_timed_out" | "done"
      pid: number
      started_at: string
      elapsed_ms: number
      timeout_ms?: number
      log_path: string
      log_tail: string
    }
  | { ok: false; error: string }
> {
  const fail = (error: string) => ({ ok: false as const, error })
  const jobId = String(opts.jobId ?? "").trim()
  if (!JOB_ID_RE.test(jobId)) return fail("jobId tidak valid (format: <base36>-<8 hex>)")
  const rootAbs = path.resolve(root)
  const metaAbs = path.join(jobsDir(rootAbs), `${jobId}.json`)
  let meta: BackgroundJobMeta
  try {
    meta = JSON.parse(fs.readFileSync(metaAbs, "utf8")) as BackgroundJobMeta
  } catch {
    return fail(`job tidak ditemukan: ${jobId}`)
  }
  let alive = false
  if (meta.pid > 0) {
    try {
      process.kill(meta.pid, 0)
      alive = true
    } catch (err) {
      alive = (err as NodeJS.ErrnoException).code === "EPERM"
    }
  }
  const elapsed = Math.max(0, Date.now() - meta.started_at_ms)
  const state = alive ? (meta.timeout_ms && elapsed > meta.timeout_ms ? "running_timed_out" : "running") : "done"
  const logAbs = path.join(jobsDir(rootAbs), `${jobId}.log`)
  let logTail = ""
  try {
    const buf = fs.readFileSync(logAbs)
    const tail = buf.subarray(Math.max(0, buf.length - 65536)).toString("utf8")
    logTail = tail.split("\n").filter(Boolean).slice(-40).join("\n").slice(-4000)
  } catch {}
  return {
    ok: true,
    job_id: jobId,
    ...(meta.name ? { name: meta.name } : {}),
    state,
    pid: meta.pid,
    started_at: meta.started_at,
    elapsed_ms: elapsed,
    ...(meta.timeout_ms ? { timeout_ms: meta.timeout_ms } : {}),
    log_path: path.relative(rootAbs, logAbs).split(path.sep).join("/"),
    log_tail: logTail,
  }
}

export interface CloneSyncInput {
  repo?: unknown
  dir?: unknown
}

export interface CloneSyncResult {
  repo: string
  dir: string
  ok: boolean
  before?: string
  after?: string
  head?: string
  match?: boolean
  error?: string
}

function expandHome(p: string): string {
  if (p === "~") return os.homedir()
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2))
  return p
}

/**
 * Majukan clone live plugin ke HEAD repo pasangannya dengan
 * `git pull --ff-only` — hanya untuk clone bersih; clone kotor atau
 * bukan repo git dilewati dengan error per item, tidak pernah force.
 * Hasilnya memverifikasi hash sesudah tarik sama dengan HEAD repo.
 */
export async function syncLiveClones(
  root: string,
  opts: { clones?: CloneSyncInput[]; signal?: AbortSignal } = {},
): Promise<{ ok: boolean; results: CloneSyncResult[]; error?: string }> {
  const rootAbs = path.resolve(root)
  const items = Array.isArray(opts.clones) ? opts.clones : []
  if (!items.length || items.length > 10) {
    return { ok: false, results: [], error: "clones harus array 1-10 pasangan {repo, dir}" }
  }
  const results: CloneSyncResult[] = []
  for (const raw of items) {
    const repoInput = typeof raw?.repo === "string" ? raw.repo.trim() : ""
    const dirInput = typeof raw?.dir === "string" ? raw.dir.trim() : ""
    if (!repoInput || !dirInput) {
      results.push({ repo: repoInput, dir: dirInput, ok: false, error: "repo dan dir wajib diisi" })
      continue
    }
    const repoAbs = path.resolve(rootAbs, expandHome(repoInput))
    const dirAbs = path.resolve(rootAbs, expandHome(dirInput))
    const base: CloneSyncResult = { repo: repoInput, dir: dirAbs, ok: false }
    const repoHeadRes = await git(repoAbs, ["rev-parse", "HEAD"], opts.signal)
    const repoHead = repoHeadRes.output.trim()
    if (repoHeadRes.code !== 0 || !/^[0-9a-f]{40}$/i.test(repoHead)) {
      results.push({ ...base, error: `repo tidak terbaca: ${repoInput}` })
      continue
    }
    const topRes = await git(dirAbs, ["rev-parse", "--show-toplevel"], opts.signal)
    if (topRes.code !== 0) {
      results.push({ ...base, head: repoHead, error: `dir bukan git repo: ${dirInput}` })
      continue
    }
    const before = (await git(dirAbs, ["rev-parse", "HEAD"], opts.signal)).output.trim()
    const statusRes = await git(dirAbs, ["status", "--porcelain"], opts.signal)
    if (statusRes.code !== 0 || statusRes.output.trim()) {
      results.push({ ...base, before, head: repoHead, error: "clone kotor — dilewati (commit/stash dulu)" })
      continue
    }
    const pull = await runCapture({
      program: "git",
      args: ["-C", dirAbs, "pull", "--ff-only"],
      cwd: rootAbs,
      timeoutMs: 120000,
      signal: opts.signal,
      maxOutputChars: 200_000,
    })
    if (pull.spawnError || pull.code !== 0) {
      results.push({ ...base, before, head: repoHead, error: pull.spawnError ?? `git pull exit ${pull.code}: ${pull.output.slice(-200)}` })
      continue
    }
    const after = (await git(dirAbs, ["rev-parse", "HEAD"], opts.signal)).output.trim()
    results.push({ ...base, ok: after === repoHead, before, after, head: repoHead, match: after === repoHead })
  }
  return { ok: results.every((r) => r.ok), results }
}

// --- release one-shot: orkestrasi baku dengan gate berurutan ------------------

export interface OrchestrateOptions {
  tag?: string
  title?: string
  notes?: string
  draft?: boolean
  dir?: string
  command?: string[]
  targets?: string[]
  waitCi?: boolean
  ciTimeoutMs?: number
  dryRun?: boolean
  signal?: AbortSignal
}

export interface OrchestrateResult {
  ok: boolean
  stage: string
  tag: string
  url?: string
  artifact?: string
  sha256?: string
  ci_main?: string
  ci_tag?: string
  warnings: string[]
  plan?: string[]
  error?: string
}

/**
 * Satu panggilan rilis penuh dengan gate berurutan:
 * check_release → rebuild+package (versi biner diverifikasi) →
 * push branch + tag → tunggu CI main → publish → verifikasi aset →
 * tunggu CI tag. Kegagalan di gate mana pun menghentikan alur pada
 * tahap itu dan menyebutkannya di `stage` — tidak ada publish
 * setengah jalan. Working tree harus bersih (gate check_release):
 * bump versi + commit adalah langkah pemanggil sebelum ini.
 */
export async function orchestrateRelease(root: string, opts: OrchestrateOptions = {}): Promise<OrchestrateResult> {
  const warnings: string[] = []
  const fail = (stage: string, error: string, extra: Partial<OrchestrateResult> = {}): OrchestrateResult => ({
    ok: false,
    stage,
    tag: extra.tag ?? "",
    warnings,
    ...extra,
    error,
  })

  const versionSource = detectVersionSources(root).find((s) => s.file === "package.json") ?? detectVersionSources(root)[0]
  const tag = normalizeTag((opts.tag ?? "").trim() || (versionSource ? versionSource.version.replace(/^v/i, "") : ""))
  if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag)) {
    return fail("check_release", `tag tidak bisa ditentukan — beri input tag eksplisit (mis. v1.2.3)`)
  }

  if (opts.dryRun) {
    return {
      ok: true,
      stage: "plan",
      tag,
      warnings,
      plan: [
        `deployer_check_release (wajib pass)`,
        `git push origin <branch> + git push origin ${tag} (tag dibuat bila belum ada)`,
        `paralel: rebuild + deployer_package lokal (dengan verifikasi string versi) berjalan sementara CI push branch berjalan di server; keduanya harus lulus sebelum publish`,
        `github_release ${tag} ${opts.draft === false ? "(publish langsung)" : "(draft)"} dengan artefak hasil package`,
        `verifikasi daftar aset release hanya berisi artefak rilis ini; laporkan draft yatim`,
        `tunggu CI tag hijau (headSha = commit tag)`,
      ],
    }
  }

  // 1) Gate check_release.
  const check = await checkRelease(root, opts.signal)
  if (!check.ok) {
    const failed = check.checks.filter((c) => c.status === "fail").map((c) => `${c.name}: ${c.message}`)
    return fail("check_release", `gate check_release gagal: ${failed.join("; ")}`, { tag })
  }

  // 2) Push branch + tag duluan supaya CI di server mulai berjalan
  // selagi package lokal dikerjakan (join sebelum publish, langkah 4).
  const branchRun = await git(root, ["branch", "--show-current"], opts.signal)
  const branch = branchRun.output.trim()
  if (!branch || branch === "HEAD") return fail("push", "branch tidak terdeteksi (detached HEAD) — rilis dari branch", { tag })
  const headRun = await git(root, ["rev-parse", "HEAD"], opts.signal)
  const headSha = headRun.output.trim()
  if (!headSha) return fail("push", "tidak bisa membaca HEAD", { tag })
  const tagCommit = await git(root, ["rev-list", "-n", "1", tag], opts.signal)
  if (tagCommit.code !== 0) {
    const made = await git(root, ["tag", "-a", tag, "-m", `Rilis ${tag}`], opts.signal)
    if (made.code !== 0) return fail("push", `gagal membuat tag ${tag}`, { tag })
  } else if (tagCommit.output.trim() !== headSha) {
    return fail("push", `tag ${tag} sudah ada di commit lain (${tagCommit.output.trim().slice(0, 7)}) bukan HEAD (${headSha.slice(0, 7)})`, { tag })
  }
  const gitPush = (ref: string) =>
    runCapture({ program: "git", args: ["push", "origin", ref], cwd: root, timeoutMs: 180000, signal: opts.signal })
  const pushBranch = await gitPush(branch)
  if (pushBranch.spawnError || pushBranch.code !== 0) {
    return fail("push", `git push origin ${branch} gagal${pushBranch.spawnError ? ` (${pushBranch.spawnError})` : ""}`, { tag })
  }
  const pushTag = await gitPush(tag)
  if (pushTag.spawnError || pushTag.code !== 0) {
    return fail("push", `git push origin ${tag} gagal${pushTag.spawnError ? ` (${pushTag.spawnError})` : ""}`, { tag })
  }

  // CI main mulai menunggu sekarang, berdampingan dengan package lokal.
  const waitCi = async (
    label: string,
    sha: string,
    headBranch: string,
  ): Promise<{ conclusion: string; url?: string } | { error: string }> => {
    const r = await ciWait(root, {
      sha,
      branch: headBranch,
      timeoutMs: opts.ciTimeoutMs ?? 600000,
      signal: opts.signal,
    })
    if (r.state !== "completed") return { error: `${label}: ${"error" in r && r.error ? r.error : `timeout menunggu run CI untuk ${sha.slice(0, 7)}`}` }
    const run = "run" in r ? r.run : undefined
    return { conclusion: run?.conclusion ?? "unknown", url: run?.url }
  }
  const ciMainPromise = opts.waitCi === false ? undefined : waitCi("CI main", headSha, branch)
  // Hindari unhandled rejection bila package gagal duluan dan kita return.
  ciMainPromise?.catch(() => {})

  // 3) Rebuild + package + verifikasi versi isi — berjalan lokal
  // selagi CI main berjalan di server (promise CI dari langkah 2).
  const version = tag.replace(/^v/, "")
  const rb = await rebuildProject(root, { command: opts.command, targets: opts.targets, signal: opts.signal })
  if (!rb.ok) return fail("package", rb.error, { tag })
  if (rb.warning) warnings.push(rb.warning)
  const pkg = packageDir(root, opts.dir)
  if (!pkg.ok) return fail("package", pkg.error, { tag })
  warnings.push(...pkg.warnings)
  const isGoProject = fs.existsSync(path.join(root, "go.mod"))
  if (isGoProject && pkg.warnings.some((w) => w.includes("string versi"))) {
    return fail(
      "package",
      `string versi ${version} tidak ditemukan di biner hasil rebuild — isi paket tidak terverifikasi sebagai versi ini, rilis dihentikan (tag sudah ter-push, belum ada yang terbit)`,
      { tag, artifact: pkg.artifact, sha256: pkg.sha256 },
    )
  }

  const result: OrchestrateResult = {
    ok: false,
    stage: "ci_main",
    tag,
    artifact: pkg.artifact,
    sha256: pkg.sha256,
    warnings,
  }

  // 4) Join: hasilkan CI main yang berjalan paralel dengan package.
  if (ciMainPromise) {
    const ci = await ciMainPromise
    if ("error" in ci) return fail("ci_main", ci.error, { tag, artifact: pkg.artifact, sha256: pkg.sha256 })
    result.ci_main = ci.conclusion
    if (ci.conclusion !== "success") {
      return fail("ci_main", `CI main selesai dengan conclusion ${ci.conclusion} — publish dibatalkan`, {
        tag,
        artifact: pkg.artifact,
        sha256: pkg.sha256,
        ci_main: ci.conclusion,
      })
    }
  }

  // 5) Publish (atau draft) dengan artefak hasil package ini saja.
  result.stage = "publish"
  const rel = await createGithubRelease(root, {
    tag,
    title: opts.title,
    notes: opts.notes,
    draft: opts.draft ?? true,
    artifacts: [pkg.artifact],
    signal: opts.signal,
  })
  if (!rel.ok) return fail("publish", rel.error, { tag, artifact: pkg.artifact, sha256: pkg.sha256, ci_main: result.ci_main })
  result.url = rel.url

  // 6) Verifikasi aset: hanya artefak rilis ini; draft yatim dilaporkan.
  result.stage = "verify_assets"
  const ghPath = findExecutable("gh")
  if (ghPath) {
    const view = await runCapture({
      program: ghPath,
      args: ["release", "view", tag, "--json", "assets,url"],
      cwd: root,
      timeoutMs: 30000,
      signal: opts.signal,
    })
    if (view.code === 0) {
      try {
        const parsed = JSON.parse(view.output)
        const names: string[] = (Array.isArray(parsed.assets) ? parsed.assets : []).map((a: any) => String(a.name ?? ""))
        const expected = path.basename(pkg.artifact)
        const strayZips = names.filter((n) => n.endsWith(".zip") && n !== expected)
        if (!names.includes(expected)) {
          return fail("verify_assets", `aset ${expected} tidak ada di release ${tag} (ada: ${names.join(", ") || "kosong"})`, {
            tag,
            url: rel.url,
            artifact: pkg.artifact,
            sha256: pkg.sha256,
            ci_main: result.ci_main,
          })
        }
        if (strayZips.length) {
          return fail("verify_assets", `aset zip asing ikut terunggah: ${strayZips.join(", ")}`, {
            tag,
            url: rel.url,
            artifact: pkg.artifact,
            sha256: pkg.sha256,
            ci_main: result.ci_main,
          })
        }
        let localSize: number | undefined
        try {
          localSize = fs.statSync(pkg.artifact).size
        } catch {}
        const digestCheck = checkAssetDigest(
          Array.isArray(parsed.assets) ? parsed.assets : [],
          expected,
          String(pkg.sha256 ?? ""),
          localSize,
        )
        if (digestCheck.state === "mismatch") {
          return fail("verify_assets", digestCheck.message ?? "digest aset tidak cocok", {
            tag,
            url: rel.url,
            artifact: pkg.artifact,
            sha256: pkg.sha256,
            ci_main: result.ci_main,
          })
        }
        if (digestCheck.state === "no-digest") {
          warnings.push(`digest sha256 aset ${expected} tidak tersedia dari GitHub (gh/API lama?) — verifikasi aset hanya dari nama`)
        }
        if (typeof parsed.url === "string" && parsed.url) result.url = parsed.url
      } catch {}
    }
    const list = await runCapture({
      program: ghPath,
      args: ["release", "list", "--limit", "50", "--json", "tagName,isDraft,url"],
      cwd: root,
      timeoutMs: 30000,
      signal: opts.signal,
    })
    if (list.code === 0) {
      try {
        const releases = JSON.parse(list.output) as any[]
        for (const r of releases) {
          if (r.isDraft === true && !r.tagName) warnings.push(`draft yatim terdeteksi (tidak bertag): ${r.url ?? "(tanpa url)"}`)
        }
      } catch {}
    }
  }

  // 7) Tunggu CI tag.
  if (opts.waitCi !== false) {
    const ci = await waitCi("CI tag", headSha, tag)
    if ("error" in ci) {
      return fail("ci_tag", `${ci.error} — release sudah terbit di ${result.url ?? tag}`, {
        tag,
        url: result.url,
        artifact: pkg.artifact,
        sha256: pkg.sha256,
        ci_main: result.ci_main,
      })
    }
    result.ci_tag = ci.conclusion
    if (ci.conclusion !== "success") {
      return fail("ci_tag", `CI tag selesai dengan conclusion ${ci.conclusion} — release sudah terbit di ${result.url ?? tag}, periksa workflow tag`, {
        tag,
        url: result.url,
        artifact: pkg.artifact,
        sha256: pkg.sha256,
        ci_main: result.ci_main,
        ci_tag: ci.conclusion,
      })
    }
  }

  result.ok = true
  result.stage = "done"
  return result
}

// --- smoke + rollback plan -------------------------------------------------------

export interface SmokeCheck {
  name: string
  status: "pass" | "warn" | "fail"
  message: string
}

export async function smokeUrl(
  url: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; status: number; load_ms: number; checks: SmokeCheck[]; error?: string }> {
  const checks: SmokeCheck[] = []
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { ok: false, status: 0, load_ms: 0, checks, error: `url tidak valid: ${url}` }
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, status: 0, load_ms: 0, checks, error: `scheme tidak didukung: ${parsed.protocol}` }
  }
  const started = performance.now()
  let res: Response
  try {
    res = await fetchWithTimeout(url, 20000, { signal })
  } catch (err) {
    return { ok: false, status: 0, load_ms: Math.round(performance.now() - started), checks, error: `gagal memuat: ${(err as Error).message}` }
  }
  const loadMs = Math.round(performance.now() - started)
  checks.push({
    name: "status",
    status: res.status >= 200 && res.status < 400 ? "pass" : "fail",
    message: `HTTP ${res.status}`,
  })
  const ctype = res.headers.get("content-type") ?? ""
  checks.push({
    name: "content_type",
    status: ctype ? "pass" : "warn",
    message: ctype || "header content-type kosong",
  })
  const csp = res.headers.get("content-security-policy")
  checks.push({
    name: "csp",
    status: csp && csp.trim() ? "pass" : "warn",
    message: csp && csp.trim() ? "CSP terpasang" : "CSP tidak ada di header respons",
  })
  try {
    const body = (await res.text()).slice(0, 256 * 1024)
    const title = body.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim()
    checks.push({
      name: "title",
      status: title ? "pass" : "warn",
      message: title ? `judul halaman: ${title.slice(0, 80)}` : "tidak ada <title> pada bagian awal respons",
    })
  } catch {
    checks.push({ name: "title", status: "warn", message: "body respons tidak terbaca" })
  }
  return { ok: !checks.some((c) => c.status === "fail"), status: res.status, load_ms: loadMs, checks }
}

export async function rollbackPlan(
  root: string,
  toTagInput?: string,
  signal?: AbortSignal,
): Promise<
  | { ok: true; current_tag: string; target_tag: string; steps: string[] }
  | { ok: false; error: string }
> {
  const tagsRun = await git(root, ["tag", "--sort=-v:refname"], signal)
  if (tagsRun.code !== 0) return { ok: false, error: "tidak bisa membaca daftar tag git" }
  const tags = tagsRun.output.split("\n").map((s) => s.trim()).filter(Boolean)
  if (!tags.length) return { ok: false, error: "tidak ada tag rilis di repository ini" }
  const current = tags[0]
  const target = toTagInput?.trim() ? normalizeTag(toTagInput.trim()) : tags[1]
  if (!target) return { ok: false, error: "tidak ada rilis sebelumnya untuk rollback (butuh minimal 2 tag)" }
  if (!tags.includes(target)) return { ok: false, error: `tag ${target} tidak ditemukan` }
  if (target === current) return { ok: false, error: `${target} adalah rilis yang sedang live — pilih tag sebelumnya` }
  return {
    ok: true,
    current_tag: current,
    target_tag: target,
    steps: [
      `Verifikasi artefak rilis ${target} ada (aset GitHub release atau hasil deployer_package)`,
      `Checkout tag ${target}: git checkout ${target}, lalu build web/APK yang relevan sampai sukses`,
      `Uji artefak ${target} di staging/lokal (mis. deployer_smoke ke URL staging)`,
      `Deploy artefak ${target} menggantikan rilis live ${current}`,
      `Verifikasi URL produksi dengan deployer_smoke dan pantau error awal`,
      `Bila gagal: kembalikan ke rilis ${current} dengan langkah yang sama`,
    ],
  }
}
