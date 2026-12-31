import { Plugin } from "@opencode/plugin"
import { extractLatestUserText } from "./context-text.ts"

export { extractLatestUserText }
import * as fs from "node:fs"
import * as path from "node:path"
import {
  bumpVersion,
  checkRelease,
  ciStatus,
  ciWait,
  ciFailureDigest,
  releaseNotesPreview,
  createTag,
  ciDownloadArtifact,
  startBackgroundJob,
  jobStatus,
  syncLiveClones,
  createGithubRelease,
  normalizeTag,
  packageDir,
  resolveInside,
  rollbackPlan,
  smokeUrl,
  syncDeps,
  dispatchRaceCI,
  orchestrateRelease,
  rebuildProject,
} from "./release.ts"
import { backupDatabase, databaseStatus } from "./database.ts"
import { pruneOpencodeLog } from "./log-prune.ts"
import { CACHE_TARGET_NAMES, pruneCaches, storageStatus, type CacheTargetName } from "./storage.ts"

// Deployer tools: gerbang terakhir dari build ke rilis.
// Plugin ini default ON, tetapi tool-nya disembunyikan dari request
// model sampai niat rilis terdeteksi (atau /deploy-on / forceOn) —
// nol beban skema di sesi biasa. Aksi publish ke GitHub juga digate
// opsi allowPublish (default false) dan selalu draft kecuali
// diminta eksplisit sebaliknya.

export interface DeployerOptions {
  enabled: boolean
  allowPublish: boolean
  forceOn: boolean
  // >0 = auto-prune opencode.log saat plugin dimuat bila ukurannya
  // melewati ambang ini (byte). 0 (default) = mati; tool log_prune manual
  // tetap bisa dipanggil kapan pun.
  logPruneMaxBytes: number
}

export function resolveOptions(raw: Record<string, unknown> | undefined): DeployerOptions {
  const o = raw ?? {}
  const prune = typeof o.logPruneMaxBytes === "number" && Number.isFinite(o.logPruneMaxBytes) ? Math.round(o.logPruneMaxBytes) : 0
  return {
    enabled: o.enabled !== false,
    allowPublish: o.allowPublish === true,
    forceOn: o.forceOn === true,
    logPruneMaxBytes: prune > 0 ? Math.min(prune, 1024 * 1024 * 1024) : 0,
  }
}

/**
 * Root target opsional per panggilan tool. Tanpa `directory`, root
 * sesi dipakai persis seperti sebelumnya. Dengan `directory`
 * (absolut, atau relatif terhadap root sesi), folder itu wajib ada
 * dan berada di dalam repo git (file/dir `.git` di folder itu atau
 * induknya); root efektifnya adalah top-level repo tersebut.
 * Sengaja TIDAK fallback diam-diam ke root sesi bila directory
 * tidak valid — fallback diam itulah bug yang diperbaiki di sini
 * (sesi workspace multi-repo: deployer_tag melapor "tag sudah
 * ada" dari repo yang salah, github_release gagal
 * "not a git repository").
 */
export function resolveToolRoot(
  sessionRoot: string,
  directory?: string,
): { ok: true; root: string } | { ok: false; error: string } {
  const raw = (directory ?? "").trim()
  if (!raw) return { ok: true, root: sessionRoot }
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(sessionRoot, raw)
  let stat: fs.Stats
  try {
    stat = fs.statSync(abs)
  } catch {
    return { ok: false, error: `directory tidak ditemukan: ${raw}` }
  }
  if (!stat.isDirectory()) return { ok: false, error: `directory bukan folder: ${raw}` }
  let cur = abs
  for (;;) {
    if (fs.existsSync(path.join(cur, ".git"))) return { ok: true, root: cur }
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return { ok: false, error: `directory bukan di dalam repo git: ${raw} (tidak ada .git di folder itu atau induknya)` }
}

const DEPLOY_INTENT =
  /\b(deploy|release|rilis(?:nya)?|publish|terbitkan|pre[-\s]?release|bump\s+versi|new\s+version|versi\s+baru|github\s+release|push\s+tag|race|ci|database|sqlite|migrasi|backup\s+(db|database))\b|\b(ship|roll\s+out)\b[^.?\n]{0,40}\b(release|version|it|new\s+version)\b|opencode\.log|\b(prune|pangkas|bersihkan|rapikan|cleanup|tidy|clean\s+up)\b.{0,30}\blog(?:nya|s)?\b|\blogs?\b.{0,30}\b(prune|pangkas|bersihkan|rapikan|tidy)\b|\b(storage|penyimpanan)\b.{0,20}\b(penuh|habis|gede|besar|doctor|audit|bersih|prune|full)\b|\b(bersihkan|prune|sapukan|cleanup)\b.{0,20}\bcache\b|\bcache\b.{0,20}\b(bersih|prune|clean|penuh)\b|\bdoctor\b|\bcek\s+kesiapan\b|\bkesehatan\s+(repo|proyek|deploy)\b|\b(ready|check)\b[^.?\n]{0,30}\bto\s+(ship|release|deploy)\b/i

export function detectDeployIntent(text: string): boolean {
  return DEPLOY_INTENT.test(text)
}

// collectText + extractLatestUserText ada di ./context-text.ts — salinan
// kanonis identik antar-plugin (memory/reviewer/deployer/builder/writer),
// di-hash oleh test agar tidak drift. Lihat docs/arsitektur.md.

interface State {
  root: string
  options: DeployerOptions
  activeSessions: Map<string, boolean>
  storage?: {
    get?: (key: string) => Promise<unknown>
    set?: (key: string, value: unknown) => Promise<unknown>
  }
}

function jsonResult(output: Record<string, unknown>, metadata?: Record<string, unknown>) {
  // Output == content by construction: round-trip JSON membuang key
  // undefined secara rekursif. Validator skema Code Mode menolak
  // output yang memuat undefined eksplisit walau JSON.stringify
  // membuangnya pada content (bug ci_race non-JSON, 31 Des 2026;
  // preseden pola yang sama di builder v0.33.4).
  const clean = JSON.parse(JSON.stringify(output)) as Record<string, unknown>
  return { output: clean, content: JSON.stringify(clean), metadata: metadata ? { deployer: metadata } : undefined }
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : ""
}

function buildTools(state: State) {
  const { root, options } = state

  const toolRoot = (input: any): { ok: true; root: string } | { ok: false; error: string } =>
    resolveToolRoot(root, typeof input?.directory === "string" ? input.directory : undefined)

  // Receipts: jejak keputusan aksi destruktif/berisiko yang benar-benar
  // dieksekusi (bukan dry-run), disimpan di storage plugin maks. 100
  // entri terakhir. In-memory cache per setup; storage hanya best-effort.
  type Receipt = { ts: string; action: string; detail: Record<string, unknown> }
  let receiptsCache: Receipt[] | undefined
  const loadReceipts = async (): Promise<Receipt[]> => {
    if (receiptsCache) return receiptsCache
    let list: Receipt[] = []
    try {
      const saved = await state.storage?.get?.("receipts")
      if (Array.isArray(saved)) list = saved.filter((r: any) => r && typeof r === "object" && typeof r.action === "string")
    } catch {}
    receiptsCache = list.slice(-100)
    return receiptsCache
  }
  const recordReceipt = async (action: string, detail: Record<string, unknown>): Promise<void> => {
    const list = await loadReceipts()
    list.push({ ts: new Date().toISOString(), action, detail })
    receiptsCache = list.slice(-100)
    try {
      await state.storage?.set?.("receipts", receiptsCache)
    } catch {}
  }

  const checkReleaseTool = async (input: any, ctx: any) => {
    void input
    const r = await checkRelease(root, ctx?.signal)
    const output: Record<string, unknown> = { ok: r.ok, checks: r.checks }
    if (r.version) output.version = r.version
    return jsonResult(output)
  }

  const versionTool = async (input: any) => {
    const bump = input?.bump !== undefined && typeof input.bump !== "string" ? "" : str(input?.bump) || undefined
    const to = input?.to !== undefined ? str(input?.to) : undefined
    const r = bumpVersion(root, { bump, to: to || undefined, allowDowngrade: input?.allowDowngrade === true })
    if (!r.ok) return jsonResult({ ok: false, version: "", files: [], error: r.error })
    return jsonResult({ ok: true, version: r.version, bump: bump ?? (to ? "custom" : "patch"), previous: r.previous, files: r.files })
  }

  const packageTool = async (input: any, ctx: any) => {
    const dir = typeof input?.dir === "string" && input.dir.trim() ? input.dir : undefined
    const warnings: string[] = []
    let rebuilt = false
    // Package me-REBUILD dulu secara default: men-zip dist lama tanpa
    // build ulang pernah menghasilkan artefak basi diam-diam (ditemukan
    // dari sesi sebelah). rebuild:false melewatinya secara sadar.
    if (input?.rebuild !== false) {
      let customCommand: string[] | undefined
      if (input?.command !== undefined) {
        const valid =
          Array.isArray(input.command) &&
          input.command.length > 0 &&
          input.command.every((c: unknown) => typeof c === "string" && c.trim().length > 0)
        if (!valid) {
          return jsonResult({
            ok: false,
            artifact: "",
            sha256: "",
            files: 0,
            size_kb: 0,
            rebuilt: false,
            warnings,
            error: "command harus array string non-kosong [program, ...args]",
          })
        }
        customCommand = input.command.map((c: string) => c.trim())
      }
      let targets: string[] | undefined
      if (input?.targets !== undefined) {
        const valid =
          Array.isArray(input.targets) &&
          input.targets.length > 0 &&
          input.targets.every(
            (t: unknown) =>
              typeof t === "string" &&
              (/^(native|android|linux)$/i.test(t.trim()) || /^[a-z0-9_]+\/[a-z0-9_]+$/i.test(t.trim())),
          )
        if (!valid) {
          return jsonResult({
            ok: false,
            artifact: "",
            sha256: "",
            files: 0,
            size_kb: 0,
            rebuilt: false,
            warnings,
            error: 'targets harus array berisi "native" / "android" / "linux" / "<goos>/<goarch>"',
          })
        }
        targets = input.targets.map((t: string) => t.trim())
      }
      const rb = await rebuildProject(root, { command: customCommand, targets, signal: ctx?.signal })
      if (!rb.ok) {
        return jsonResult({ ok: false, artifact: "", sha256: "", files: 0, size_kb: 0, rebuilt: false, warnings, error: rb.error })
      }
      rebuilt = rb.rebuilt
      if (rb.warning) warnings.push(rb.warning)
    } else {
      warnings.push("rebuild dilewati (rebuild:false) — artefak di-zip apa adanya tanpa build ulang")
    }
    try {
      const r = packageDir(root, dir)
      if (!r.ok) return jsonResult({ ok: false, artifact: "", sha256: "", files: 0, size_kb: 0, rebuilt, warnings, error: r.error })
      return jsonResult({
        ok: true,
        artifact: r.artifact,
        sha256: r.sha256,
        files: r.files,
        size_kb: r.sizeKb,
        rebuilt,
        warnings: [...warnings, ...r.warnings],
      })
    } catch (err) {
      return jsonResult({ ok: false, artifact: "", sha256: "", files: 0, size_kb: 0, rebuilt, warnings, error: (err as Error).message })
    }
  }

  const githubReleaseTool = async (input: any, ctx: any) => {
    if (!options.allowPublish) {
      return jsonResult({
        ok: false,
        released: false,
        draft: true,
        tag: str(input?.tag),
        url: "",
        artifacts: [],
        error:
          "publish nonaktif: tambahkan \"allowPublish\": true pada opsi plugin deployer di config untuk mengaktifkan GitHub release",
      })
    }
    const tagRaw = str(input?.tag)
    const draft = input?.draft !== false
    const artifacts = Array.isArray(input?.artifacts)
      ? input.artifacts.map((a: unknown) => str(a)).filter(Boolean)
      : []
    const title = str(input?.title)
    const notes = str(input?.notes)
    const target = toolRoot(input)
    if (!target.ok) {
      return jsonResult({ ok: false, released: false, draft, tag: str(input?.tag), url: "", artifacts, error: target.error })
    }

    // Artefak default HANYA zip rilis ini (cocok dengan tag) — folder
    // release/ menumpuk zip versi lama, dan mengunggah semuanya pernah
    // mencemari aset setiap rilis (terjadi berulang).
    const defaultArtifactsFor = (tagWithV: string): string[] => {
      if (!tagWithV) return []
      const version = tagWithV.replace(/^v/, "")
      try {
        const releaseDir = `${target.root}/release`
        if (!fs.existsSync(releaseDir)) return []
        return fs
          .readdirSync(releaseDir)
          .filter((n) => n.endsWith(".zip") && (n.endsWith(`-v${version}.zip`) || n.endsWith(`-${version}.zip`)))
          .sort()
          .map((n) => `release/${n}`)
      } catch {
        return []
      }
    }

    if (input?.dryRun === true) {
      const tag = tagRaw ? normalizeTag(tagRaw) : ""
      const plannedArtifacts = artifacts.length ? artifacts : defaultArtifactsFor(tag)
      return jsonResult({
        ok: true,
        dry_run: true,
        released: false,
        draft,
        tag,
        url: "",
        artifacts: plannedArtifacts,
        plan: [
          ...(tag ? [`gh release create ${tag}`] : ["gh release create <tag>"]),
          ...(plannedArtifacts.length
            ? [`unggah ${plannedArtifacts.length} artefak: ${plannedArtifacts.join(", ")}`]
            : ["tanpa artefak lampiran (tidak ada zip yang cocok dengan tag ini di release/)"]),
          ...(title ? [`judul: ${title}`] : []),
          ...(draft ? ["mode draft (belum publik)"] : ["mode publish langsung"]),
        ],
      })
    }

    if (!tagRaw) return jsonResult({ ok: false, released: false, draft, tag: "", url: "", artifacts, error: "tag wajib diisi (mis. v0.2.0)" })

    const effectiveArtifacts = artifacts.length ? artifacts : defaultArtifactsFor(normalizeTag(tagRaw))

    const r = await createGithubRelease(target.root, {
      tag: tagRaw,
      title: title || undefined,
      notes: notes || undefined,
      draft,
      artifacts: effectiveArtifacts,
      signal: ctx?.signal,
    })
    if (!r.ok) return jsonResult({ ok: false, released: false, draft, tag: normalizeTag(tagRaw), url: "", artifacts: effectiveArtifacts, error: r.error })
    return jsonResult({ ok: true, released: !r.draft, draft: r.draft, tag: r.tag, url: r.url, artifacts: r.artifacts })
  }

  const smokeTool = async (input: any, ctx: any) => {
    const url = str(input?.url)
    if (!url) return jsonResult({ ok: false, url: "", status: 0, load_ms: 0, checks: [], error: "url wajib diisi (URL http/https yang sudah ter-deploy)" })
    const r = await smokeUrl(url, ctx?.signal)
    const output: Record<string, unknown> = { ok: r.ok, url, status: r.status, load_ms: r.load_ms, checks: r.checks }
    if (r.error) output.error = r.error
    return jsonResult(output)
  }

  const rollbackTool = async (input: any, ctx: any) => {
    const to = str(input?.to) || undefined
    const r = await rollbackPlan(root, to, ctx?.signal)
    if (!r.ok) return jsonResult({ ok: false, current_tag: "", target_tag: "", steps: [], executed: false, error: r.error })
    return jsonResult({ ok: true, current_tag: r.current_tag, target_tag: r.target_tag, steps: r.steps, executed: false })
  }

  const syncDepsTool = async (input: any, ctx: any) => {
    const scanRoot = typeof input?.root === "string" && input.root.trim() ? input.root.trim() : state.root
    // root kustom harus tetap di dalam root sesi — termasuk menolak
    // ".." persis dan symlink yang menunjuk keluar (resolveInside
    // memeriksa ancestor terdekat via realpath).
    let effectiveRoot = state.root
    if (scanRoot !== state.root) {
      const rootAbs = path.resolve(state.root)
      const target = path.isAbsolute(scanRoot) ? path.resolve(scanRoot) : path.resolve(rootAbs, scanRoot)
      if (target !== rootAbs) {
        const resolved = resolveInside(state.root, target)
        if (!resolved) {
          return jsonResult({ ok: false, libraries: [], outdated: [], updated: [], errors: [`root di luar proyek sesi: ${scanRoot}`] })
        }
        effectiveRoot = resolved.abs
      }
    }
    const r = await syncDeps(effectiveRoot, { confirm: input?.confirm === true, signal: ctx?.signal })
    if (!r.ok) return jsonResult({ ok: false, libraries: [], outdated: [], updated: [], errors: [r.error], warnings: [] })
    return jsonResult({
      ok: r.errors.length === 0,
      libraries: r.libraries,
      outdated: r.outdated,
      updated: r.updated,
      errors: r.errors,
      warnings: r.warnings,
      scanned_projects: r.scanned_projects,
    })
  }

  const ciRaceTool = async (input: any, ctx: any) => {
    const target = toolRoot(input)
    if (!target.ok) {
      return jsonResult({ ok: false, workflow: "", ref: "", run_id: 0, url: "", status: "", conclusion: "", warnings: [], errors: [target.error], error: target.error })
    }
    const timeoutMs =
      typeof input?.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
        ? Math.min(1800000, Math.max(10000, Math.round(input.timeoutMs)))
        : undefined
    const r = await dispatchRaceCI(target.root, {
      workflow: str(input?.workflow) || undefined,
      branch: str(input?.branch) || undefined,
      wait: input?.wait !== false,
      timeoutMs,
      signal: ctx?.signal,
    })
    return jsonResult({
      ok: r.ok,
      workflow: r.workflow,
      ref: r.ref,
      run_id: r.run_id,
      url: r.url,
      status: r.status,
      conclusion: r.conclusion,
      warnings: r.warnings,
      errors: r.errors,
      ...(r.error ? { error: r.error } : {}),
    })
  }

  const ciStatusTool = async (input: any, ctx: any) => {
    const target = toolRoot(input)
    if (!target.ok) return jsonResult({ ok: false, found: false, sha: "", branch: "", error: target.error })
    const r = await ciStatus(target.root, {
      sha: str(input?.sha) || undefined,
      branch: str(input?.branch) || undefined,
      signal: ctx?.signal,
    })
    if (!r.ok) return jsonResult({ ok: false, found: false, sha: "", branch: "", error: r.error })
    return jsonResult({
      ok: true,
      found: r.found,
      sha: r.sha,
      branch: r.branch,
      ...(r.run
        ? {
            run_id: r.run.run_id,
            status: r.run.status,
            conclusion: r.run.conclusion ?? "",
            url: r.run.url ?? "",
            duration_ms: r.run.duration_ms ?? 0,
          }
        : {}),
    })
  }

  const ciWaitTool = async (input: any, ctx: any) => {
    const target = toolRoot(input)
    if (!target.ok) return jsonResult({ ok: false, state: "error", error: target.error })
    const timeoutMs =
      typeof input?.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
        ? Math.min(1800000, Math.max(1000, Math.round(input.timeoutMs)))
        : undefined
    const r = await ciWait(target.root, {
      sha: str(input?.sha) || undefined,
      branch: str(input?.branch) || undefined,
      timeoutMs,
      signal: ctx?.signal,
    })
    if (r.state === "error") return jsonResult({ ok: false, state: "error", error: r.error })
    return jsonResult({
      ok: r.ok,
      state: r.state,
      sha: r.sha,
      branch: r.branch,
      waited_ms: r.waited_ms,
      ...(r.run
        ? {
            run_id: r.run.run_id,
            status: r.run.status,
            conclusion: r.run.conclusion ?? "",
            url: r.run.url ?? "",
            duration_ms: r.run.duration_ms ?? 0,
          }
        : {}),
      ...(r.error ? { error: r.error } : {}),
    })
  }

  const ciFailureDigestTool = async (input: any, ctx: any) => {
    const target = toolRoot(input)
    if (!target.ok) return jsonResult({ ok: false, failures: [], error: target.error })
    const r = await ciFailureDigest(target.root, {
      runId: str(input?.runId) || undefined,
      sha: str(input?.sha) || undefined,
      branch: str(input?.branch) || undefined,
      signal: ctx?.signal,
    })
    if (!r.ok) return jsonResult({ ok: false, failures: [], error: r.error })
    return jsonResult({
      ok: true,
      run: r.run,
      ...(r.url ? { url: r.url } : {}),
      failures: r.failures,
    })
  }

  const releaseNotesPreviewTool = async (input: any, ctx: any) => {
    const target = toolRoot(input)
    if (!target.ok) return jsonResult({ ok: false, tag: "", error: target.error })
    const r = await releaseNotesPreview(target.root, {
      tag: str(input?.tag) || undefined,
      signal: ctx?.signal,
    })
    return jsonResult({
      ok: true,
      tag: r.tag,
      previous_tag: r.previous_tag ?? "",
      commit_count: r.commit_count,
      notes: r.notes,
    })
  }

  const tagTool = async (input: any, ctx: any) => {
    const dryRun = input?.dryRun === true
    if (!options.allowPublish && !dryRun) {
      return jsonResult({
        ok: false,
        tag: str(input?.tag),
        error:
          "publish nonaktif: tambahkan \"allowPublish\": true pada opsi plugin deployer di config untuk membuat tag (tag adalah aksi publish); dryRun tetap boleh",
      })
    }
    const target = toolRoot(input)
    if (!target.ok) return jsonResult({ ok: false, tag: str(input?.tag), error: target.error })
    const r = await createTag(target.root, {
      tag: str(input?.tag),
      message: str(input?.message) || undefined,
      dryRun,
      signal: ctx?.signal,
    })
    return jsonResult({
      ok: r.ok,
      tag: r.tag,
      ...(r.pushed !== undefined ? { pushed: r.pushed } : {}),
      ...(r.dry_run ? { dry_run: true, commands: r.commands ?? [] } : {}),
      ...(r.error ? { error: r.error } : {}),
    })
  }

  const releaseTool = async (input: any, ctx: any) => {
    const dryRun = input?.dryRun === true
    if (!options.allowPublish && !dryRun) {
      return jsonResult({
        ok: false,
        stage: "plan",
        tag: str(input?.tag),
        warnings: [],
        error:
          "publish nonaktif: tambahkan \"allowPublish\": true pada opsi plugin deployer di config untuk menjalankan rilis one-shot (dryRun tetap boleh)",
      })
    }
    let command: string[] | undefined
    if (input?.command !== undefined) {
      const valid =
        Array.isArray(input.command) &&
        input.command.length > 0 &&
        input.command.every((c: unknown) => typeof c === "string" && c.trim().length > 0)
      if (!valid) return jsonResult({ ok: false, stage: "package", tag: "", warnings: [], error: "command harus array string non-kosong [program, ...args]" })
      command = input.command.map((c: string) => c.trim())
    }
    let targets: string[] | undefined
    if (input?.targets !== undefined) {
      const valid =
        Array.isArray(input.targets) &&
        input.targets.length > 0 &&
        input.targets.every(
          (t: unknown) =>
            typeof t === "string" && (/^(native|android|linux)$/i.test(t.trim()) || /^[a-z0-9_]+\/[a-z0-9_]+$/i.test(t.trim())),
        )
      if (!valid) {
        return jsonResult({
          ok: false,
          stage: "package",
          tag: "",
          warnings: [],
          error: 'targets harus array berisi "native" / "android" / "linux" / "<goos>/<goarch>"',
        })
      }
      targets = input.targets.map((t: string) => t.trim())
    }
    const ciTimeoutMs =
      typeof input?.ciTimeoutMs === "number" && Number.isFinite(input.ciTimeoutMs)
        ? Math.min(1800000, Math.max(10000, Math.round(input.ciTimeoutMs)))
        : undefined
    const r = await orchestrateRelease(root, {
      tag: str(input?.tag) || undefined,
      title: str(input?.title) || undefined,
      notes: str(input?.notes) || undefined,
      draft: input?.draft !== false,
      dir: str(input?.dir) || undefined,
      command,
      targets,
      waitCi: input?.waitCi !== false,
      ciTimeoutMs,
      dryRun,
      signal: ctx?.signal,
    })
    return jsonResult({
      ok: r.ok,
      stage: r.stage,
      tag: r.tag,
      url: r.url ?? "",
      artifact: r.artifact ?? "",
      sha256: r.sha256 ?? "",
      ci_main: r.ci_main ?? "",
      ci_tag: r.ci_tag ?? "",
      warnings: r.warnings,
      ...(r.plan ? { plan: r.plan } : {}),
      ...(r.error ? { error: r.error } : {}),
    })
  }

  const databaseStatusTool = async (input: any) => {
    const db = typeof input?.db === "string" && input.db.trim() ? input.db.trim() : undefined
    return jsonResult({ ...databaseStatus(root, db) })
  }

  const databaseBackupTool = async (input: any) => {
    const db = typeof input?.db === "string" ? input.db.trim() : ""
    if (!db) return jsonResult({ ok: false, error: "db wajib diisi (path file .db/.sqlite di dalam proyek)" })
    const r = backupDatabase(root, db)
    if (r.ok) await recordReceipt("database_backup", { db, backup_path: (r as any).backup_path, bytes: (r as any).bytes })
    return jsonResult({ ...r })
  }

  const storageStatusTool = async () => {
    return jsonResult({ ...storageStatus() })
  }

  const cachePruneTool = async (input: any) => {
    let targets: CacheTargetName[] | undefined
    if (input?.targets !== undefined) {
      const valid =
        Array.isArray(input.targets) &&
        input.targets.length > 0 &&
        input.targets.every((t: unknown) => typeof t === "string" && (CACHE_TARGET_NAMES as string[]).includes(t.trim()))
      if (!valid) {
        return jsonResult({
          ok: false,
          confirm: input?.confirm === true,
          targets: [],
          freed_bytes: 0,
          error: `targets harus subset dari ${CACHE_TARGET_NAMES.join(", ")}`,
        })
      }
      targets = [...new Set(input.targets.map((t: string) => t.trim()))] as CacheTargetName[]
    }
    const r = pruneCaches({ confirm: input?.confirm === true, targets })
    if (r.confirm && r.ok) {
      await recordReceipt("cache_prune", { freed_bytes: r.freed_bytes, targets: r.targets.map((t) => t.name) })
      return jsonResult({ ...r, receipt_recorded: true })
    }
    return jsonResult({ ...r })
  }

  const receiptsTool = async (input: any) => {
    const limitRaw = typeof input?.limit === "number" && Number.isFinite(input.limit) ? Math.round(input.limit) : 20
    const limit = Math.min(100, Math.max(1, limitRaw))
    const list = await loadReceipts()
    return jsonResult({ ok: true, total: list.length, receipts: [...list].slice(-limit).reverse() })
  }

  const logPruneTool = async (input: any) => {
    const r = pruneOpencodeLog({
      path: typeof input?.path === "string" && input.path.trim() ? input.path.trim() : undefined,
      maxBytes: typeof input?.maxBytes === "number" ? input.maxBytes : undefined,
      keepBytes: typeof input?.keepBytes === "number" ? input.keepBytes : undefined,
      dryRun: input?.dryRun === true,
    })
    if (r.ok && r.pruned) await recordReceipt("log_prune", { path: r.path, freed_bytes: r.freed_bytes })
    return jsonResult({ ...r })
  }

  const doctorTool = async (_input: any, ctx: any) => {
    const checks: Array<{ name: string; status: "pass" | "warn" | "fail"; message: string; fix?: string }> = []
    // 1) Kesiapan rilis (checker yang sudah ada, read-only).
    try {
      const r = await checkRelease(root, ctx?.signal)
      for (const c of r.checks) {
        checks.push({
          name: c.name,
          status: c.status === "pass" ? "pass" : c.status === "warn" ? "warn" : "fail",
          message: c.message,
          ...(c.status !== "pass" ? { fix: "lihat deployer_check_release untuk langkah perbaikannya" } : {}),
        })
      }
    } catch (err) {
      checks.push({ name: "check_release", status: "fail", message: err instanceof Error ? err.message : String(err), fix: "jalankan deployer_check_release" })
    }
    // 2) Storage: cache yang bisa dibersihkan (dry-run prune, tanpa hapus).
    try {
      const dry = pruneCaches({ confirm: false })
      const fixable = dry.targets.filter((t) => t.freed_bytes > 0)
      if (fixable.length === 0) {
        checks.push({ name: "cache", status: "pass", message: "cache allowlist kosong (go-build, npm, pip)" })
      } else {
        const where = fixable.map((t) => `${t.name} ${Math.round(t.freed_bytes / 1024)} KB`).join(", ")
        checks.push({
          name: "cache",
          status: "warn",
          message: `bisa dibebaskan: ${where}`,
          fix: "deployer_cache_prune {confirm:true} (tanpa confirm hanya laporan)",
        })
      }
    } catch (err) {
      checks.push({ name: "cache", status: "warn", message: err instanceof Error ? err.message : String(err) })
    }
    // 3) Opsi publish: sekadar informasi, bukan kegagalan.
    checks.push({
      name: "allow_publish",
      status: options.allowPublish ? "pass" : "warn",
      message: options.allowPublish ? "allowPublish aktif (publish sungguhan bisa jalan)" : "allowPublish mati — github_release/release hanya dry-run",
      ...(options.allowPublish ? {} : { fix: 'set "allowPublish": true pada opsi plugin deployer bila perlu publish' }),
    })
    const ok = !checks.some((c) => c.status === "fail")
    return jsonResult({ ok, checks })
  }

  const ciDownloadArtifactTool = async (input: any, ctx: any) => {
    const timeoutMs =
      typeof input?.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
        ? Math.min(1800000, Math.max(1000, Math.round(input.timeoutMs)))
        : undefined
    const r = await ciDownloadArtifact(root, {
      runId: typeof input?.runId === "number" ? String(Math.round(input.runId)) : str(input?.runId) || undefined,
      artifact: str(input?.artifact) || undefined,
      repo: str(input?.repo) || undefined,
      destDir: str(input?.destDir) || undefined,
      overwrite: input?.overwrite === true,
      timeoutMs,
      signal: ctx?.signal,
    })
    if (!r.ok) return jsonResult({ ok: false, error: r.error })
    return jsonResult({
      ok: true,
      run_id: r.run_id,
      repo: r.repo,
      artifact: r.artifact,
      dest_dir: r.dest_dir,
      files: r.files,
      bytes: r.bytes,
    })
  }

  const jobStartTool = async (input: any, ctx: any) => {
    const timeoutMs =
      typeof input?.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
        ? Math.min(1800000, Math.max(1000, Math.round(input.timeoutMs)))
        : undefined
    const r = await startBackgroundJob(root, {
      command: input?.command,
      name: str(input?.name) || undefined,
      cwdRel: str(input?.cwd) || undefined,
      timeoutMs,
      signal: ctx?.signal,
    })
    if (!r.ok) return jsonResult({ ok: false, error: r.error })
    return jsonResult({ ok: true, job_id: r.job_id, pid: r.pid, log_path: r.log_path, started_at: r.started_at })
  }

  const jobStatusTool = async (input: any) => {
    const r = await jobStatus(root, { jobId: str(input?.jobId) || undefined })
    if (!r.ok) return jsonResult({ ok: false, error: r.error })
    return jsonResult({
      ok: true,
      job_id: r.job_id,
      ...(r.name ? { name: r.name } : {}),
      state: r.state,
      pid: r.pid,
      started_at: r.started_at,
      elapsed_ms: r.elapsed_ms,
      ...(r.timeout_ms ? { timeout_ms: r.timeout_ms } : {}),
      log_path: r.log_path,
      log_tail: r.log_tail,
    })
  }

  const syncClonesTool = async (input: any, ctx: any) => {
    const r = await syncLiveClones(root, {
      clones: Array.isArray(input?.clones) ? input.clones : undefined,
      signal: ctx?.signal,
    })
    return jsonResult({ ok: r.ok, results: r.results, ...(r.error ? { error: r.error } : {}) })
  }

  return { checkRelease: checkReleaseTool, version: versionTool, package: packageTool, githubRelease: githubReleaseTool, smoke: smokeTool, rollback: rollbackTool, syncDeps: syncDepsTool, ciRace: ciRaceTool, ciStatus: ciStatusTool, ciWait: ciWaitTool, ciFailureDigest: ciFailureDigestTool, releaseNotesPreview: releaseNotesPreviewTool, tag: tagTool, ciDownloadArtifact: ciDownloadArtifactTool, jobStart: jobStartTool, jobStatus: jobStatusTool, syncClones: syncClonesTool, release: releaseTool, databaseStatus: databaseStatusTool, databaseBackup: databaseBackupTool, logPrune: logPruneTool, storageStatus: storageStatusTool, cachePrune: cachePruneTool, receipts: receiptsTool, doctor: doctorTool }
}

const checkSchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    status: { type: "string", enum: ["pass", "warn", "fail"] },
    message: { type: "string" },
  },
  required: ["name", "status", "message"],
  additionalProperties: false,
}

export default Plugin.define({
  id: "deployer",
  async setup(ctx) {
    const options = resolveOptions(ctx.options as Record<string, unknown> | undefined)
    const loc = ctx.location as any
    const root: string = loc?.project?.canonical ?? loc?.directory ?? process.cwd()
    const state: State = {
      root: String(root),
      options,
      activeSessions: new Map(),
      storage: (ctx as any).storage,
    }

    if (!options.enabled) {
      console.log("[deployer] nonaktif")
      return
    }
    console.log(
      `[deployer] aktif (root=${state.root}, allowPublish=${options.allowPublish}, forceOn=${options.forceOn}, tools tersembunyi sampai niat rilis terdeteksi)`,
    )

    // Auto-prune opencode.log sekali per muat plugin bila opsi diisi:
    // log core tidak berotasi, jadi tanpa ini file-nya tumbuh selamanya.
    // In-place (inode sama) sehingga writer server yang hidup tidak
    // putus; kegagalan di sini tidak boleh menggagalkan plugin.
    if (options.logPruneMaxBytes > 0) {
      try {
        const r = pruneOpencodeLog({ maxBytes: options.logPruneMaxBytes })
        if (r.ok && r.pruned) {
          console.log(`[deployer] log diprune: ${r.path} ${r.bytes_before} -> ${r.bytes_after} byte`)
        } else if (!r.ok) {
          console.error(`[deployer] auto-prune log dilewati: ${r.error}`)
        }
      } catch (err) {
        console.error("[deployer] auto-prune log dilewati karena error:", err)
      }
    }

    const tools = buildTools(state)

    const setActive = async (sessionID: string, value: boolean) => {
      state.activeSessions.set(sessionID, value)
      try {
        await state.storage?.set?.(`active:${sessionID}`, value)
      } catch {}
    }
    const isActive = async (sessionID: string): Promise<boolean> => {
      if (options.forceOn) return true
      const local = state.activeSessions.get(sessionID)
      if (local !== undefined) return local
      try {
        const stored = await state.storage?.get?.(`active:${sessionID}`)
        if (stored === true) {
          state.activeSessions.set(sessionID, true)
          return true
        }
      } catch {}
      return false
    }

    // Sembunyikan tool deployer dari request model kecuali sesi ini
    // sedang dalam mode rilis (niat terdeteksi, /deploy-on, atau forceOn).
    try {
      if (typeof ctx.session?.hook === "function") {
        await ctx.session.hook("context", async (event: any) => {
          const sessionID = String(event.sessionID ?? "")
          let active = await isActive(sessionID)
          if (!active) {
            const text = extractLatestUserText(event.messages)
            if (text && detectDeployIntent(text)) {
              active = true
              await setActive(sessionID, true)
            }
          }
          if (!active && event.tools && typeof event.tools === "object") {
            for (const key of Object.keys(event.tools)) {
              if (key.startsWith("deployer_")) delete event.tools[key]
            }
          }
        })
      }
    } catch (err) {
      console.error("[deployer] pendaftaran hook context dilewati:", err)
    }

    // Override manual di dalam sesi: /deploy-on dan /deploy-off.
    try {
      if (typeof ctx.command?.transform === "function") {
        await ctx.command.transform((editor: any) => {
          editor.add({
            name: "deploy-on",
            description: "Aktifkan mode rilis untuk sesi ini (tool deployer_* muncul pada request berikutnya)",
            execute: async ({ sessionID, prompt, delivery }: any) => {
              await setActive(String(sessionID), true)
              await ctx.session.prompt({
                ...prompt,
                sessionID,
                text: `Mode rilis aktif untuk sesi ini. Pakai tool deployer_* (check_release, version, package, github_release, smoke, rollback) untuk menyiapkan rilis.\n${prompt?.text ?? ""}`,
                delivery,
              })
            },
          })
          editor.add({
            name: "deploy-off",
            description: "Nonaktifkan mode rilis untuk sesi ini (tool deployer_* disembunyikan lagi)",
            execute: async ({ sessionID, prompt, delivery }: any) => {
              await setActive(String(sessionID), false)
              await ctx.session.prompt({
                ...prompt,
                sessionID,
                text: `Mode rilis nonaktif untuk sesi ini. Jangan pakai tool deployer_*.\n${prompt?.text ?? ""}`,
                delivery,
              })
            },
          })
        })
      }
    } catch (err) {
      console.error("[deployer] pendaftaran command dilewati:", err)
    }

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "deployer",
        description:
          "Deployer tools for releases: readiness checks, version bump, artifact packaging with SHA256, gated GitHub releases (draft first), deploy smoke tests, rollback plans",
      })
      editor.add({
        name: "check_release",
        description:
          "Preflight a release without changing anything: git cleanliness, branch, version consistency across manifests, existing tag, remotes, artifacts, gh availability.",
        input: { type: "object", properties: {}, additionalProperties: false },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            checks: { type: "array", items: checkSchema },
            version: { type: "string" },
            error: { type: "string" },
          },
          required: ["ok", "checks"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.checkRelease,
      })
      editor.add({
        name: "database_status",
        description:
          "Inspect project SQLite databases and migration files without changing anything: quick_check, journal mode, table row counts, applied vs pending migrations (from tracking tables), destructive statements in pending migrations.",
        input: {
          type: "object",
          properties: {
            db: { type: "string", description: "Single database file to inspect (default: all discovered in project)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.databaseStatus,
      })
      editor.add({
        name: "database_backup",
        description:
          "Create a consistent timestamped backup of a SQLite database via VACUUM INTO (safe on a live WAL database), then verify the copy with quick_check. Refuses to overwrite.",
        input: {
          type: "object",
          properties: {
            db: { type: "string", description: "Database file inside the project, e.g. app.db" },
          },
          required: ["db"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.databaseBackup,
      })
      editor.add({
        name: "log_prune",
        description:
          "Prune the OpenCode server log (~/.local/share/opencode/log/opencode.log by default) in place when it exceeds maxBytes (default 10MB), keeping only the newest keepBytes (default 2MB): same inode, so the live server keeps writing without a restart. dryRun reports what would be freed without changing anything. With logPruneMaxBytes set in plugin options this also runs automatically once at plugin load.",
        input: {
          type: "object",
          properties: {
            path: { type: "string", description: "Log file to prune (default: opencode.log under XDG data home / ~/.local/share/opencode)" },
            maxBytes: { type: "number", description: "Prune threshold in bytes (default 10485760)" },
            keepBytes: { type: "number", description: "Bytes of newest log tail to keep (default 2097152)" },
            dryRun: { type: "boolean", description: "Report only, change nothing (default false)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            path: { type: "string" },
            pruned: { type: "boolean" },
            bytes_before: { type: "number" },
            bytes_after: { type: "number" },
            freed_bytes: { type: "number" },
            dry_run: { type: "boolean" },
            error: { type: "string" },
          },
          required: ["ok", "path", "pruned", "bytes_before", "bytes_after", "freed_bytes"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.logPrune,
      })
      editor.add({
        name: "storage_status",
        description:
          "Read-only storage doctor: byte breakdown of ~/.cache, ~/.npm, opencode data, the rest of home, and the Termux prefix, with top entries per target. Never follows symlinks or bind mounts (a proot-distro Ubuntu rootfs measures only its own usr/var/root/tmp subdirs, not the Android /data bind inside it).",
        input: { type: "object", properties: {}, additionalProperties: false },
        output: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.storageStatus,
      })
      editor.add({
        name: "cache_prune",
        description:
          "Clear allowlisted cache directories (default: go-build, npm, pip; optional: opencode-cache, opencode-npm, gem, proot-tmp) and report freed bytes. opencode-npm only clears OpenCode's npm download cache (~/.cache/opencode/npm), never its bin/ binaries; opencode-cache clears all of ~/.cache/opencode including bin/. Without confirm:true it only reports what would be freed. Refuses symlink targets and anything outside home (or the Termux prefix for proot-tmp).",
        input: {
          type: "object",
          properties: {
            confirm: { type: "boolean", description: "Actually delete cache contents (default false: report only)" },
            targets: {
              type: "array",
              items: { type: "string", enum: [...CACHE_TARGET_NAMES] },
              description: "Cache targets to prune (default: go-build, npm, pip)",
            },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.cachePrune,
      })
      editor.add({
        name: "receipts",
        description:
          "List recent decision receipts recorded by this plugin when a risky/destructive action actually executed (cache_prune with confirm, a real log_prune, database_backup): newest first, capped at the last 100. Dry runs and reports are never recorded.",
        input: {
          type: "object",
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 100, description: "How many receipts to return (default 20)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.receipts,
      })
      editor.add({
        name: "doctor",
        description:
          "Health-check the project for release: runs check_release checks, reports prunable cache (dry-run, deletes nothing), and whether allowPublish is on. Each check reports pass/warn/fail with a concrete fix. Read-only.",
        input: { type: "object", properties: {}, additionalProperties: false },
        output: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.doctor,
      })
      editor.add({
        name: "version",
        description:
          "Bump the project version consistently across package.json, package-lock.json, pyproject.toml, Cargo.toml, and Go version files (internal/version/*.go, version.go) — patch/minor/major or an explicit version.",
        input: {
          type: "object",
          properties: {
            bump: { type: "string", enum: ["patch", "minor", "major"], description: "Version bump kind (default patch)" },
            to: { type: "string", description: "Explicit version, e.g. 0.2.0 (overrides bump); must be higher unless allowDowngrade" },
            allowDowngrade: { type: "boolean", description: "Allow resetting to a lower explicit version (default false)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            version: { type: "string" },
            bump: { type: "string" },
            previous: { type: "object", additionalProperties: true },
            files: { type: "array", items: { type: "string" } },
            error: { type: "string" },
          },
          required: ["ok", "version", "files"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.version,
      })
      editor.add({
        name: "package",
        description:
          "Rebuild the project first (default; detected npm/pnpm/yarn/bun build script, Go native + android/arm64 + linux/amd64 cross-builds via targets, or explicit command argv), then zip the detected web output directory (or a given dir) into release/<name>-v<version>.zip with its SHA256, file count, and size. Set rebuild:false to skip the build step and zip what is already there.",
        input: {
          type: "object",
          properties: {
            dir: { type: "string", description: "Optional artifact directory (default: detected dist/build/out)" },
            rebuild: { type: "boolean", description: "Run the build before zipping (default true; set false to zip existing artifacts as-is)" },
            command: { type: "array", items: { type: "string" }, description: "Explicit build command argv, e.g. [\"npm\",\"run\",\"build\"] (default: auto-detect from lockfile + scripts.build)" },
            targets: { type: "array", items: { type: "string" }, description: "Go cross-compile targets (default: native + android/arm64 + linux/amd64, static CGO_ENABLED=0 with -android-arm64/-linux-amd64 suffixes); entries: \"native\", \"android\", \"linux\", or \"<goos>/<goarch>\"" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            artifact: { type: "string" },
            sha256: { type: "string" },
            files: { type: "number" },
            size_kb: { type: "number" },
            rebuilt: { type: "boolean" },
            warnings: { type: "array", items: { type: "string" } },
            error: { type: "string" },
          },
          required: ["ok", "artifact"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.package,
      })
      editor.add({
        name: "github_release",
        description:
          "Create a GitHub release with gh (draft by default, artifacts attachable). Requires allowPublish:true in plugin options; dryRun returns the plan without executing.",
        input: {
          type: "object",
          properties: {
            tag: { type: "string", description: "Release tag, e.g. v0.2.0" },
            title: { type: "string" },
            notes: { type: "string", description: "Release notes (default: commit list since previous tag)" },
            draft: { type: "boolean", description: "Create as draft (default true)" },
            dryRun: { type: "boolean", description: "Return the plan only, execute nothing" },
            artifacts: { type: "array", items: { type: "string" }, description: "Artifact paths inside the project (default: release/*.zip)" },
            directory: { type: "string", description: "Target repo directory — absolute, or relative to the session root (default: session repo). Set it when the session root is a multi-repo workspace." },
          },
          required: ["tag"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            released: { type: "boolean" },
            draft: { type: "boolean" },
            dry_run: { type: "boolean" },
            tag: { type: "string" },
            url: { type: "string" },
            artifacts: { type: "array", items: { type: "string" } },
            plan: { type: "array", items: { type: "string" } },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.githubRelease,
      })
      editor.add({
        name: "smoke",
        description:
          "Smoke-test a deployed URL: HTTP status, content-type, CSP presence, and page title, with load time in ms. Targets deployed URLs — for the local dev preview use builder_preview and builder audits.",
        input: {
          type: "object",
          properties: { url: { type: "string", description: "Deployed http(s) URL to verify" } },
          required: ["url"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            url: { type: "string" },
            status: { type: "number" },
            load_ms: { type: "number" },
            checks: { type: "array", items: checkSchema },
            error: { type: "string" },
          },
          required: ["ok", "url", "status", "load_ms", "checks"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.smoke,
      })
      editor.add({
        name: "rollback",
        description:
          "Plan a rollback to the previous release tag (or a given tag): current/target tags and the concrete steps. Plan only — nothing is executed.",
        input: {
          type: "object",
          properties: { to: { type: "string", description: "Target tag to roll back to (default: previous tag)" } },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            current_tag: { type: "string" },
            target_tag: { type: "string" },
            steps: { type: "array", items: { type: "string" } },
            executed: { type: "boolean" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.rollback,
      })
      editor.add({
        name: "sync_deps",
        description:
          "Fleet version matrix for local Go libraries: compares each library's latest local git tag against every consumer go.mod under the scan root, reports outdated requires, and with confirm:true bumps them (go mod edit + tidy).",
        input: {
          type: "object",
          properties: {
            root: { type: "string", description: "Scan root inside the session project (default: session root), e.g. the parent folder of all repos" },
            confirm: { type: "boolean", description: "Apply the outdated requires (default false: report only)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            libraries: { type: "array", items: { type: "object", additionalProperties: true } },
            outdated: { type: "array", items: { type: "object", additionalProperties: true } },
            updated: { type: "array", items: { type: "string" } },
            errors: { type: "array", items: { type: "string" } },
            warnings: { type: "array", items: { type: "string" } },
            scanned_projects: { type: "number" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.syncDeps,
      })
      editor.add({
        name: "ci_race",
        description:
          "Dispatch the repo's race workflow on GitHub (go test -race) and wait for its conclusion — the local fallback when this machine cannot run the race detector. Needs gh auth and a race workflow in the repo.",
        input: {
          type: "object",
          properties: {
            workflow: { type: "string", description: "Workflow name/path (default: auto-detect a workflow with race in its name/path)" },
            branch: { type: "string", description: "Ref to run on (default: current branch)" },
            wait: { type: "boolean", description: "Wait for completion (default true)" },
            timeoutMs: { type: "integer", minimum: 10000, maximum: 1800000 },
            directory: { type: "string", description: "Target repo directory — absolute, or relative to the session root (default: session repo). Set it when the session root is a multi-repo workspace." },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            workflow: { type: "string" },
            ref: { type: "string" },
            run_id: { type: "number" },
            url: { type: "string" },
            status: { type: "string" },
            conclusion: { type: "string" },
            warnings: { type: "array", items: { type: "string" } },
            errors: { type: "array", items: { type: "string" } },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.ciRace,
      })
      editor.add({
        name: "ci_status",
        description:
          "Latest GitHub Actions run status for a commit+branch (defaults: HEAD + current branch), read-only and one-shot. Use to eyeball CI after a normal feature push without the release flow.",
        input: {
          type: "object",
          properties: {
            sha: { type: "string", description: "Commit SHA (default: HEAD)" },
            branch: { type: "string", description: "Branch or tag name as headBranch (default: current branch)" },
            directory: { type: "string", description: "Target repo directory — absolute, or relative to the session root (default: session repo). Set it when the session root is a multi-repo workspace." },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            found: { type: "boolean" },
            sha: { type: "string" },
            branch: { type: "string" },
            run_id: { type: "number" },
            status: { type: "string" },
            conclusion: { type: "string" },
            url: { type: "string" },
            duration_ms: { type: "number" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.ciStatus,
      })
      editor.add({
        name: "ci_wait",
        description:
          "Block until the CI run for a commit+branch completes (default timeout 600s): returns a structured final state — run id, conclusion, duration, URL. On timeout it returns the partial state (state \"timeout\" with the last known run, or \"not_found\") instead of hanging.",
        input: {
          type: "object",
          properties: {
            sha: { type: "string", description: "Commit SHA (default: HEAD)" },
            branch: { type: "string", description: "Branch or tag name as headBranch (default: current branch)" },
            directory: { type: "string", description: "Target repo directory — absolute, or relative to the session root (default: session repo). Set it when the session root is a multi-repo workspace." },
            timeoutMs: { type: "integer", minimum: 1000, maximum: 1800000 },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            state: { type: "string" },
            sha: { type: "string" },
            branch: { type: "string" },
            waited_ms: { type: "number" },
            run_id: { type: "number" },
            status: { type: "string" },
            conclusion: { type: "string" },
            url: { type: "string" },
            duration_ms: { type: "number" },
            error: { type: "string" },
          },
          required: ["ok", "state"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.ciWait,
      })
      editor.add({
        name: "ci_failure_digest",
        description:
          "Summarize CI failures into a compact structured digest instead of raw logs: for the run of a commit+branch (default HEAD + current branch, or an explicit runId) return per failed job {run, job, failed_step, first_error} — the first error line of the failed step, capped at 500 chars. Read-only; replaces pasting `gh run view --log-failed` output into context.",
        input: {
          type: "object",
          properties: {
            sha: { type: "string", description: "Commit SHA (default: HEAD)" },
            branch: { type: "string", description: "Branch or tag name as headBranch (default: current branch)" },
            directory: { type: "string", description: "Target repo directory — absolute, or relative to the session root (default: session repo). Set it when the session root is a multi-repo workspace." },
            runId: { type: "string", description: "Explicit run id — skips the sha/branch lookup" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            run: { type: "number" },
            url: { type: "string" },
            failures: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  run: { type: "number" },
                  job: { type: "string" },
                  failed_step: { type: "string" },
                  first_error: { type: "string" },
                },
                required: ["run", "job", "failed_step", "first_error"],
                additionalProperties: true,
              },
            },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.ciFailureDigest,
      })
      editor.add({
        name: "release_notes_preview",
        description:
          "Preview the exact release-notes body deployer will publish for a tag (default: commit list since the previous tag, generated by the same defaultReleaseNotes used at publish time) plus the previous tag and commit count. Read-only and pre-publish: inspect or edit notes before github_release/orchestrate ever runs, instead of discovering them after publishing. Without a tag, HEAD is compared against the latest existing tag.",
        input: {
          type: "object",
          properties: {
            tag: { type: "string", description: "Intended/existing release tag (default: untagged HEAD vs latest tag)" },
            directory: { type: "string", description: "Target repo directory — absolute, or relative to the session root (default: session repo). Set it when the session root is a multi-repo workspace." },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            tag: { type: "string" },
            previous_tag: { type: "string" },
            commit_count: { type: "number" },
            notes: { type: "string" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.releaseNotesPreview,
      })
      editor.add({
        name: "tag",
        description:
          "Create an annotated tag on HEAD and push it to origin — the sanctioned replacement for manual `git tag -a` + `git push origin <tag>` shell sequences. Refuses tags that already exist locally or on origin (no force), validates the vX.Y.Z format, and is gated by allowPublish like github_release (dryRun only plans the commands). Pair with github_release/release_notes_preview for the release itself.",
        input: {
          type: "object",
          properties: {
            tag: { type: "string", description: "Release tag, e.g. v1.2.3 (leading v optional)" },
            message: { type: "string", description: "Annotated tag message (default: the tag itself)" },
            dryRun: { type: "boolean", description: "Only report the planned git commands; create/push nothing (default false)" },
            directory: { type: "string", description: "Target repo directory — absolute, or relative to the session root (default: session repo). Set it when the session root is a multi-repo workspace." },
          },
          required: ["tag"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            tag: { type: "string" },
            pushed: { type: "boolean" },
            dry_run: { type: "boolean" },
            commands: { type: "array", items: { type: "string" } },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.tag,
      })
      editor.add({
        name: "ci_download_artifact",
        description:
          "Download one GitHub Actions run artifact (must contain .apk files) into a project directory (default build/) — completes the CI-build -> local-audit flow so builder_apk_studio with build:false can audit/gate the CI-built APK without building locally. Existing files are only overwritten with overwrite:true. Nothing from the artifact is executed; audit/fix decisions stay with the caller.",
        input: {
          type: "object",
          properties: {
            runId: { type: "string", description: "GitHub Actions run id (required, digits only)" },
            artifact: { type: "string", description: "Artifact name (required when the run has more than one active artifact)" },
            repo: { type: "string", description: "owner/name (default: origin remote of the project)" },
            destDir: { type: "string", description: "Destination dir inside the project (default: build)" },
            overwrite: { type: "boolean", description: "Overwrite existing files in destDir (default false)" },
            timeoutMs: { type: "integer", minimum: 1000, maximum: 1800000 },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            run_id: { type: "number" },
            repo: { type: "string" },
            artifact: { type: "string" },
            dest_dir: { type: "string" },
            files: { type: "array", items: { type: "string" } },
            bytes: { type: "number" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.ciDownloadArtifact,
      })
      editor.add({
        name: "job_start",
        description:
          "Start a detached background job (argv, no shell) with output appended to .deployer-jobs/<job_id>.log — the formal version of the setsid/nohup pattern for suites/builds that must outlive a server restart. Command metadata (including argv) is recorded in .deployer-jobs/<job_id>.json; avoid embedding secrets in argv. Reports start only; completion is observed via job_status.",
        input: {
          type: "object",
          properties: {
            command: { type: "array", items: { type: "string" }, description: "Argv to run detached, e.g. [\"npm\", \"test\"]" },
            name: { type: "string", description: "Optional human-readable job label" },
            cwd: { type: "string", description: "Working dir inside the project (default: project root)" },
            timeoutMs: { type: "integer", minimum: 1000, maximum: 1800000, description: "Soft timeout reported by job_status after this elapsed (does not kill the job)" },
          },
          required: ["command"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            job_id: { type: "string" },
            pid: { type: "number" },
            log_path: { type: "string" },
            started_at: { type: "string" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.jobStart,
      })
      editor.add({
        name: "job_status",
        description:
          "Report a background job started by deployer_job_start: running/done state from PID liveness (exit code is not recorded for detached processes — the log tail is the evidence), elapsed time, and the last log lines. Unknown or malformed job ids fail clearly.",
        input: {
          type: "object",
          properties: {
            jobId: { type: "string", description: "Job id returned by deployer_job_start" },
          },
          required: ["jobId"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            job_id: { type: "string" },
            name: { type: "string" },
            state: { type: "string" },
            pid: { type: "number" },
            started_at: { type: "string" },
            elapsed_ms: { type: "number" },
            timeout_ms: { type: "number" },
            log_path: { type: "string" },
            log_tail: { type: "string" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.jobStatus,
      })
      editor.add({
        name: "sync_clones",
        description:
          "Fast-forward live plugin clones to their repo HEADs (git pull --ff-only, clean trees only) and verify hash equality per pair — one call keeps a live clone and its source repo in sync (e.g. builder clone vs /root/builder). Dirty or non-git dirs are skipped with a clear per-pair error; nothing is ever force-reset.",
        input: {
          type: "object",
          properties: {
            clones: {
              type: "array",
              items: { type: "object", additionalProperties: true },
              description: "Pairs {repo, dir}; repo is the source checkout, dir the live clone (absolute or ~-based paths allowed for dir)",
            },
          },
          required: ["clones"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            results: { type: "array", items: { type: "object", additionalProperties: true } },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.syncClones,
      })
      editor.add({
        name: "release",
        description:
          "One-shot gated release: check_release must pass, rebuild+package (binary version verified), push branch+tag, wait for branch CI green, publish (draft by default) with only this artifact, verify release assets, then wait for tag CI. Stops at the failing stage without a half publish. Requires allowPublish:true (dryRun plan is always allowed). The working tree must already be clean with the version bumped and committed.",
        input: {
          type: "object",
          properties: {
            tag: { type: "string", description: "Release tag (default: detected project version)" },
            title: { type: "string" },
            notes: { type: "string", description: "Release notes (default: commit list since previous tag)" },
            draft: { type: "boolean", description: "Create as draft (default true)" },
            dir: { type: "string", description: "Artifact directory to package (default: detected dist/build/out)" },
            command: { type: "array", items: { type: "string" }, description: "Explicit build command argv (default: auto-detect)" },
            targets: { type: "array", items: { type: "string" }, description: "Go cross-compile targets (default native + android/arm64 + linux/amd64)" },
            waitCi: { type: "boolean", description: "Wait for branch CI before publish and tag CI after (default true)" },
            ciTimeoutMs: { type: "integer", minimum: 10000, maximum: 1800000 },
            dryRun: { type: "boolean", description: "Return the stage plan only, execute nothing" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            stage: { type: "string" },
            tag: { type: "string" },
            url: { type: "string" },
            artifact: { type: "string" },
            sha256: { type: "string" },
            ci_main: { type: "string" },
            ci_tag: { type: "string" },
            warnings: { type: "array", items: { type: "string" } },
            plan: { type: "array", items: { type: "string" } },
            error: { type: "string" },
          },
          required: ["ok", "stage"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.release,
      })
    })
  },
})
