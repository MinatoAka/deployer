import * as fs from "node:fs"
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

async function git(root: string, args: string[], signal?: AbortSignal): Promise<CaptureResult> {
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
}

const GO_VERSION_FILES = [
  "internal/version/version.go",
  "pkg/version/version.go",
  "version/version.go",
  "internal/version.go",
  "pkg/version.go",
  "version.go",
]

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

  const tomlVersion = (name: string, section: string): string | undefined => {
    try {
      const text = fs.readFileSync(path.join(root, name), "utf8")
      const m = text.match(new RegExp(`\\[${section}\\][\\s\\S]*?^version\\s*=\\s*["']([^"']+)["']`, "m"))
      return m?.[1]
    } catch {
      return undefined
    }
  }
  const py = tomlVersion("pyproject.toml", "project")
  if (py) sources.push({ file: "pyproject.toml", version: py })
  const cargo = tomlVersion("Cargo.toml", "package")
  if (cargo) sources.push({ file: "Cargo.toml", version: cargo })

  // Proyek Go: versi hidup di file kode (go.mod sendiri tidak memuat
  // versi proyek) — cari pola Version = "x.y.z" di kandidat umum.
  for (const rel of GO_VERSION_FILES) {
    try {
      const text = fs.readFileSync(path.join(root, rel), "utf8")
      const m = text.match(/\bVersion\s*(?:string\s*)?=\s*"([^"]+)"/)
      if (m) sources.push({ file: rel, version: m[1] })
    } catch {}
  }
  return sources
}

function parseCore(v: string): [number, number, number] | undefined {
  const m = v.trim().match(/^(\d+)\.(\d+)\.(\d+)/)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined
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
    return { ok: false, error: "tidak ada sumber versi yang ditemukan (package.json/package-lock.json/pyproject.toml/Cargo.toml/internal/version/*.go)" }
  }
  const primary = sources.find((s) => s.file === "package.json") ?? sources[0]
  const current = parseCore(primary.version)
  if (!current) return { ok: false, error: `versi saat ini tidak bisa dibaca: ${primary.version}` }

  let target: string
  if (opts.to !== undefined) {
    const to = opts.to.trim()
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(to)) {
      return { ok: false, error: `versi tujuan tidak valid (harus x.y.z): ${to}` }
    }
    const targetCore = parseCore(to)!
    const cmp = compareCore(targetCore, current)
    if (cmp === 0) {
      return { ok: false, error: `versi tujuan ${to} sama dengan versi saat ini ${primary.version}` }
    }
    if (cmp < 0 && opts.allowDowngrade !== true) {
      return {
        ok: false,
        error: `versi tujuan ${to} lebih rendah dari saat ini ${primary.version} — untuk reset eksplisit kirim allowDowngrade:true`,
      }
    }
    target = to
  } else {
    const bump = (opts.bump ?? "patch").trim().toLowerCase()
    if (bump !== "patch" && bump !== "minor" && bump !== "major") {
      return { ok: false, error: 'bump harus "patch", "minor", atau "major" (atau kirim to)' }
    }
    target = bumpCore(current, bump)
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
  if (present.has("package.json")) writeJson("package.json", (d) => (d.version = target))
  if (present.has("package-lock.json")) {
    writeJson("package-lock.json", (d) => {
      d.version = target
      if (d.packages?.[""]) d.packages[""].version = target
    })
  }
  const patchToml = (name: string, section: string) => {
    try {
      const abs = path.join(root, name)
      const text = fs.readFileSync(abs, "utf8")
      const re = new RegExp(`(\\[${section}\\][\\s\\S]*?^version\\s*=\\s*["'])[^"']*(["'])`, "m")
      if (!re.test(text)) return
      fs.writeFileSync(abs, text.replace(re, `$1${target}$2`), "utf8")
      files.push(name)
    } catch {}
  }
  if (present.has("pyproject.toml")) patchToml("pyproject.toml", "project")
  if (present.has("Cargo.toml")) patchToml("Cargo.toml", "package")
  const patchGoVersion = (name: string) => {
    try {
      const abs = path.join(root, name)
      const text = fs.readFileSync(abs, "utf8")
      const re = /((?:^|\n)[^\n]*?\bVersion\s*(?:string\s*)?=\s*")[^"]*(")/
      if (!re.test(text)) return
      fs.writeFileSync(abs, text.replace(re, `$1${target}$2`), "utf8")
      files.push(name)
    } catch {}
  }
  for (const rel of GO_VERSION_FILES) if (present.has(rel)) patchGoVersion(rel)

  if (!files.length) return { ok: false, error: "tidak ada file versi yang berhasil diperbarui" }
  return { ok: true, version: target, previous, files }
}

// --- sync_deps: matriks versi library lokal vs go.mod semua consumer ---------

export interface GoProjectInfo {
  dirAbs: string
  rel: string
  module: string
  requires: { path: string; version: string }[]
}

export function parseGoMod(text: string): { module?: string; requires: { path: string; version: string }[] } {
  const requires: { path: string; version: string }[] = []
  let module: string | undefined
  let inBlock = false
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\/\/.*$/, "").trim()
    if (!line) continue
    const modM = line.match(/^module\s+(\S+)$/)
    if (modM && !module) module = modM[1]
    if (/^require\s*\($/.test(line)) {
      inBlock = true
      continue
    }
    if (inBlock && line === ")") {
      inBlock = false
      continue
    }
    const m = inBlock ? line.match(/^(\S+)\s+(v\S+)$/) : line.match(/^require\s+(\S+)\s+(v\S+)$/)
    if (m) requires.push({ path: m[1], version: m[2] })
  }
  return { module, requires }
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
  const pa = parseCore(a)
  const pb = parseCore(b)
  if (!pa || !pb) return a.localeCompare(b)
  const core = compareCore(pa, pb)
  if (core !== 0) return core
  const preA = a.includes("-") ? a.split("-", 2)[1] : ""
  const preB = b.includes("-") ? b.split("-", 2)[1] : ""
  if (preA === preB) return 0
  if (!preA) return 1
  if (!preB) return -1
  return preA.localeCompare(preB)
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

  const libraries: SyncDepLibrary[] = []
  for (const p of projects) {
    const top = await git(p.dirAbs, ["rev-parse", "--show-toplevel"], opts.signal)
    if (top.code !== 0 || !top.output.trim()) continue
    const repoAbs = path.resolve(top.output.trim())
    // Prefix subdir dari git sendiri (--show-prefix): kebal perbedaan
    // representasi path bind-mount (/root Termux vs path host aslinya).
    const prefixRun = await git(p.dirAbs, ["rev-parse", "--show-prefix"], opts.signal)
    const subdirRel =
      prefixRun.code === 0 ? toPosix(prefixRun.output.trim().replace(/\/$/, "")) : toPosix(path.relative(repoAbs, p.dirAbs))
    const prefix = !subdirRel || subdirRel === "." ? "v" : `${subdirRel}/v`
    const tagsRun = await git(repoAbs, ["tag", "--list", `${prefix}*`, "--sort=-v:refname"], opts.signal)
    if (tagsRun.code !== 0) continue
    const tagNames = new Set(tagsRun.output.split("\n").map((s) => s.trim()).filter(Boolean))
    // Gabung tag dari remote: clone lokal bisa tertinggal tag rilis terbaru.
    const remoteRun = await git(repoAbs, ["ls-remote", "--tags", "origin"], opts.signal)
    if (remoteRun.code === 0) {
      for (const line of remoteRun.output.split("\n")) {
        const ref = line.trim().split(/\s+/).pop() ?? ""
        if (!ref.startsWith(`refs/tags/${prefix}`)) continue
        const tag = ref.slice("refs/tags/".length).replace(/\^\{\}$/, "")
        if (tag.startsWith(prefix)) tagNames.add(tag)
      }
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
        outdated.push({ consumer: consumer.rel, module: req.path, required: req.version, latest: lib.latest })
      }
    }
  }
  outdated.sort((a, b) => a.consumer.localeCompare(b.consumer) || a.module.localeCompare(b.module))

  const updated: string[] = []
  const errors: string[] = []
  if (opts.confirm && outdated.length) {
    const byConsumer = new Map<string, SyncDepOutdated[]>()
    for (const o of outdated) {
      if (!byConsumer.has(o.consumer)) byConsumer.set(o.consumer, [])
      byConsumer.get(o.consumer)!.push(o)
    }
    for (const [consumerRel, list] of byConsumer) {
      const consumerAbs = path.resolve(path.resolve(root), consumerRel)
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

  return { ok: true, libraries, outdated, updated, errors, scanned_projects: projects.length }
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
    push("git_repo", "fail", "root proyek bukan git repository")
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

export type PackageResult =
  | { ok: true; artifact: string; sha256: string; files: number; sizeKb: number }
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
  }
}

// --- github release --------------------------------------------------------------

export function normalizeTag(input: string): string {
  const t = input.trim()
  return t.startsWith("v") ? t : `v${t}`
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
