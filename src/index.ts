import { Plugin } from "@opencode/plugin"
import * as fs from "node:fs"
import * as path from "node:path"
import {
  bumpVersion,
  checkRelease,
  createGithubRelease,
  normalizeTag,
  packageDir,
  rollbackPlan,
  smokeUrl,
  syncDeps,
} from "./release.ts"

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
}

export function resolveOptions(raw: Record<string, unknown> | undefined): DeployerOptions {
  const o = raw ?? {}
  return {
    enabled: o.enabled !== false,
    allowPublish: o.allowPublish === true,
    forceOn: o.forceOn === true,
  }
}

const DEPLOY_INTENT =
  /\b(deploy|release|rilis|publish|terbitkan|pre[-\s]?release|bump\s+versi|versi\s+baru|github\s+release|push\s+tag)\b/i

export function detectDeployIntent(text: string): boolean {
  return DEPLOY_INTENT.test(text)
}

function collectText(value: unknown, depth = 0): string {
  if (depth > 4 || value === null || value === undefined) return ""
  if (typeof value === "string") return value
  if (Array.isArray(value)) return value.map((v) => collectText(v, depth + 1)).filter(Boolean).join("\n")
  if (typeof value === "object") {
    const o = value as Record<string, unknown>
    if (typeof o.text === "string" && (o.type === "text" || o.type === "input_text" || o.type === undefined)) {
      return o.text
    }
    return [o.content, o.parts, o.text].map((v) => collectText(v, depth + 1)).filter(Boolean).join("\n")
  }
  return ""
}

/** Ekstrak teks pesan user terakhir dari berbagai bentuk pesan hook. */
export function extractLatestUserText(messages: unknown): string {
  if (!Array.isArray(messages)) return ""
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as Record<string, unknown> | undefined
    if (!msg || msg.role !== "user") continue
    const text = collectText(msg.content ?? msg.parts ?? msg.text)
    if (text.trim()) return text
  }
  return ""
}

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
  return { output, content: JSON.stringify(output), metadata: metadata ? { deployer: metadata } : undefined }
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : ""
}

function buildTools(state: State) {
  const { root, options } = state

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

  const packageTool = async (input: any) => {
    const dir = typeof input?.dir === "string" && input.dir.trim() ? input.dir : undefined
    try {
      const r = packageDir(root, dir)
      if (!r.ok) return jsonResult({ ok: false, artifact: "", sha256: "", files: 0, size_kb: 0, error: r.error })
      return jsonResult({ ok: true, artifact: r.artifact, sha256: r.sha256, files: r.files, size_kb: r.sizeKb })
    } catch (err) {
      return jsonResult({ ok: false, artifact: "", sha256: "", files: 0, size_kb: 0, error: (err as Error).message })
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

    if (input?.dryRun === true) {
      const tag = tagRaw ? normalizeTag(tagRaw) : ""
      return jsonResult({
        ok: true,
        dry_run: true,
        released: false,
        draft,
        tag,
        url: "",
        artifacts,
        plan: [
          ...(tag ? [`gh release create ${tag}`] : ["gh release create <tag>"]),
          ...(artifacts.length ? [`unggah ${artifacts.length} artefak: ${artifacts.join(", ")}`] : ["tanpa artefak lampiran"]),
          ...(title ? [`judul: ${title}`] : []),
          ...(draft ? ["mode draft (belum publik)"] : ["mode publish langsung"]),
        ],
      })
    }

    if (!tagRaw) return jsonResult({ ok: false, released: false, draft, tag: "", url: "", artifacts, error: "tag wajib diisi (mis. v0.2.0)" })

    // artefak default: zip di release/ bila user tidak menentukan
    let effectiveArtifacts = artifacts
    if (!effectiveArtifacts.length) {
      try {
        const releaseDir = `${root}/release`
        if (fs.existsSync(releaseDir)) {
          effectiveArtifacts = fs
            .readdirSync(releaseDir)
            .filter((n) => n.endsWith(".zip"))
            .sort()
            .map((n) => `release/${n}`)
        }
      } catch {}
    }

    const r = await createGithubRelease(root, {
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
    // root kustom harus tetap di dalam root sesi
    let effectiveRoot = state.root
    if (scanRoot !== state.root) {
      const rootAbs = path.resolve(state.root)
      const target = path.isAbsolute(scanRoot) ? path.resolve(scanRoot) : path.resolve(rootAbs, scanRoot)
      const rel = path.relative(rootAbs, target)
      if (rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
        return jsonResult({ ok: false, libraries: [], outdated: [], updated: [], errors: [`root di luar proyek sesi: ${scanRoot}`] })
      }
      effectiveRoot = target
    }
    const r = await syncDeps(effectiveRoot, { confirm: input?.confirm === true, signal: ctx?.signal })
    if (!r.ok) return jsonResult({ ok: false, libraries: [], outdated: [], updated: [], errors: [r.error] })
    return jsonResult({
      ok: r.errors.length === 0,
      libraries: r.libraries,
      outdated: r.outdated,
      updated: r.updated,
      errors: r.errors,
      scanned_projects: r.scanned_projects,
    })
  }

  return { checkRelease: checkReleaseTool, version: versionTool, package: packageTool, githubRelease: githubReleaseTool, smoke: smokeTool, rollback: rollbackTool, syncDeps: syncDepsTool }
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
          "Zip the detected web output directory (or a given dir) into release/<name>-v<version>.zip with its SHA256, file count, and size.",
        input: {
          type: "object",
          properties: { dir: { type: "string", description: "Optional artifact directory (default: detected dist/build/out)" } },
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
            scanned_projects: { type: "number" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "deployer", codemode: true },
        execute: tools.syncDeps,
      })
    })
  },
})
