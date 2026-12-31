import { describe, test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import * as crypto from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { execFileSync } from "node:child_process"
import plugin, { detectDeployIntent, extractLatestUserText, resolveOptions, resolveToolRoot } from "../src/index.ts"
import { bumpVersion, checkAssetDigest, checkRelease, ciStatus, ciWait, ciFailureDigest, releaseNotesPreview, createTag, ciDownloadArtifact, startBackgroundJob, jobStatus, syncLiveClones, createGithubRelease, detectVersionSources, orchestrateRelease, packageDir, syncDeps, zipBuffer } from "../src/release.ts"

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "deployer-test-"))
}

describe("integrasi context-text", () => {
  test("salinan context-text.ts identik dengan kanonis antar-plugin", () => {
    // Hash SHA-256 salinan kanonis di memory/reviewer/deployer/builder/writer.
    // Ubah file ini hanya lewat kelima repo sekaligus + perbarui hash di sini.
    const canonical = "7caa6d6b705b7b9541281f0e5465d6ac80c9c173d4096f0d3171957d97c62fbd"
    const src = fs.readFileSync(new URL("../src/context-text.ts", import.meta.url), "utf8")
    assert.equal(crypto.createHash("sha256").update(src).digest("hex"), canonical)
  })

  test("docs/tools.md tidak drift dari skema terdaftar (docs:check)", () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
    const script = path.join(repoRoot, "scripts/generate-docs.mjs")
    const out = execFileSync(process.execPath, [script, "--check"], { cwd: repoRoot, encoding: "utf8", timeout: 120000 })
    assert.match(out, /mutakhir/)
  })
})

async function loadPlugin(root: string, options: Record<string, unknown> = {}) {
  const defs = new Map<string, any>()
  const commands = new Map<string, any>()
  const hooks: Record<string, any> = {}
  const prompts: any[] = []
  const storageData = new Map<string, unknown>()
  let namespace: any
  const ctx: any = {
    options,
    location: { directory: root, project: { canonical: root } },
    storage: {
      get: async (k: string) => storageData.get(k),
      set: async (k: string, v: unknown) => {
        storageData.set(k, v)
      },
    },
    session: {
      hook: async (name: string, cb: any) => {
        hooks[name] = cb
        return { dispose: async () => {} }
      },
      prompt: async (input: any) => {
        prompts.push(input)
      },
    },
    command: {
      transform: async (cb: any) => {
        cb({
          add: (def: any) => commands.set(def.name, def),
        })
        return { dispose: async () => {} }
      },
    },
    tool: {
      transform: async (cb: any) => {
        cb({
          namespace: (n: any) => {
            namespace = n
          },
          add: (tool: any) => {
            const effective = namespace ? `${namespace.name}_${tool.name}` : tool.name
            defs.set(effective, tool)
          },
        })
        return { dispose: async () => {} }
      },
      hook: async () => ({ dispose: async () => {} }),
    },
  }
  await (plugin as any).setup(ctx)
  const call = async (name: string, input: any = {}) => {
    const def = defs.get(name)
    assert.ok(def, `tool ${name} terdaftar`)
    const res = await def.execute(input, { signal: undefined })
    return typeof res.content === "string" ? JSON.parse(res.content) : res.output
  }
  return { defs, commands, hooks, prompts, call }
}

function gitFixture(): string {
  const root = tempRoot()
  const run = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" })
  run("init", "-b", "main")
  run("config", "user.email", "test@example.com")
  run("config", "user.name", "Test")
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture", version: "0.1.0" }, null, 2) + "\n")
  run("add", "-A")
  run("commit", "-m", "awal")
  run("tag", "v0.1.0")
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture", version: "0.2.0" }, null, 2) + "\n")
  run("add", "-A")
  run("commit", "-m", "rilis 0.2.0")
  run("tag", "v0.2.0")
  return root
}

describe("auto on/off (context hook)", () => {
  test("detectDeployIntent mengenali frasa rilis Indonesia/Inggris", () => {
    assert.equal(detectDeployIntent("buatkan rilis v0.2.0"), true)
    assert.equal(detectDeployIntent("deploy ke production"), true)
    assert.equal(detectDeployIntent("bump versi minor"), true)
    assert.equal(detectDeployIntent("push tag dulu"), true)
    assert.equal(detectDeployIntent("tambahkan fitur login"), false)
    assert.equal(detectDeployIntent("jalankan testnya"), false)
    assert.equal(detectDeployIntent("rapikan log server"), true)
    assert.equal(detectDeployIntent("rapikan lognya dong"), true)
    assert.equal(detectDeployIntent("siapkan rilisnya sekarang"), true)
    assert.equal(detectDeployIntent("clean up the server logs"), true)
    assert.equal(detectDeployIntent("roll out a release"), true)
    assert.equal(detectDeployIntent("ship a new version"), true)
    assert.equal(detectDeployIntent("ready to ship"), true)
  })

  test("extractLatestUserText membaca teks user terakhir", () => {
    assert.equal(
      extractLatestUserText([
        { role: "user", content: [{ type: "text", text: "halo" }] },
        { role: "assistant", content: [{ type: "text", text: "balas" }] },
        { role: "user", content: "rilis sekarang" },
      ]),
      "rilis sekarang",
    )
  })

  test("context hook: tersembunyi saat coding, muncul saat niat rilis, menempel per sesi", async () => {
    const { hooks } = await loadPlugin(tempRoot())
    assert.equal(typeof hooks.context, "function")
    const mk = (sessionID: string, text: string) => ({
      sessionID,
      tools: { deployer_check_release: {}, builder_write_file: {} },
      messages: [{ role: "user", content: [{ type: "text", text }] }],
    })
    const coding = mk("s1", "tambahkan fitur login baru")
    await hooks.context(coding)
    assert.equal(coding.tools.deployer_check_release, undefined)
    assert.ok(coding.tools.builder_write_file)

    const release = mk("s1", "siapkan rilis v0.2.0")
    await hooks.context(release)
    assert.ok(release.tools.deployer_check_release)

    const sticky = mk("s1", "lanjutkan coding biasa")
    await hooks.context(sticky)
    assert.ok(sticky.tools.deployer_check_release)

    const other = mk("s2", "tambahkan fitur login baru")
    await hooks.context(other)
    assert.equal(other.tools.deployer_check_release, undefined)
  })

  test("/deploy-off dan /deploy-on membalik status sesi", async () => {
    const { hooks, commands, prompts } = await loadPlugin(tempRoot())
    assert.ok(commands.has("deploy-on"))
    assert.ok(commands.has("deploy-off"))
    const mk = (text: string) => ({ sessionID: "s9", tools: { deployer_smoke: {} }, messages: [{ role: "user", content: text }] })
    await hooks.context(mk("deploy sekarang"))
    await commands.get("deploy-off").execute({ sessionID: "s9", prompt: { text: "" }, delivery: "steer" })
    const off = mk("coding biasa")
    await hooks.context(off)
    assert.equal(off.tools.deployer_smoke, undefined)

    await commands.get("deploy-on").execute({ sessionID: "s9", prompt: { text: "" }, delivery: "steer" })
    const on = mk("coding biasa")
    await hooks.context(on)
    assert.ok(on.tools.deployer_smoke)
    assert.ok(prompts.some((p) => String(p.text).includes("Mode rilis aktif")))
  })

  test("forceOn: tool selalu tampil; resolveOptions default forceOn false", async () => {
    assert.equal(resolveOptions({}).forceOn, false)
    assert.equal(resolveOptions({ forceOn: true }).forceOn, true)
    const { hooks } = await loadPlugin(tempRoot(), { forceOn: true })
    const ev = { sessionID: "sx", tools: { deployer_smoke: {} }, messages: [{ role: "user", content: "coding biasa" }] }
    await hooks.context(ev)
    assert.ok(ev.tools.deployer_smoke)
  })
})

describe("wiring + gate publish", () => {
  test("dua puluh lima tool terdaftar dengan nama deployer_*; default plugin ON, allowPublish OFF", async () => {
    assert.equal(resolveOptions({}).enabled, true)
    assert.equal(resolveOptions({}).allowPublish, false)
    assert.equal(resolveOptions({ allowPublish: true }).allowPublish, true)
    const { defs } = await loadPlugin(tempRoot())
    assert.deepEqual(
      [...defs.keys()].sort(),
      [
        "deployer_cache_prune",
        "deployer_check_release",
        "deployer_ci_download_artifact",
        "deployer_ci_failure_digest",
        "deployer_ci_race",
        "deployer_ci_status",
        "deployer_ci_wait",
        "deployer_database_backup",
        "deployer_database_status",
        "deployer_doctor",
        "deployer_github_release",
        "deployer_job_start",
        "deployer_job_status",
        "deployer_log_prune",
        "deployer_package",
        "deployer_receipts",
        "deployer_release",
        "deployer_release_notes_preview",
        "deployer_rollback",
        "deployer_smoke",
        "deployer_storage_status",
        "deployer_sync_clones",
        "deployer_sync_deps",
        "deployer_tag",
        "deployer_version",
      ],
    )
  })

  test("github_release tanpa allowPublish: ditolak sebelum menjalankan apa pun", async () => {
    const { call } = await loadPlugin(tempRoot())
    const out = await call("deployer_github_release", { tag: "v9.9.9" })
    assert.equal(out.ok, false)
    assert.match(out.error, /allowPublish/)
  })

  test("github_release dryRun dengan allowPublish: mengembalikan rencana, tidak mengeksekusi", async () => {
    const { call } = await loadPlugin(tempRoot(), { allowPublish: true })
    const out = await call("deployer_github_release", { tag: "0.3.0", dryRun: true, artifacts: ["release/x.zip"] })
    assert.equal(out.ok, true)
    assert.equal(out.dry_run, true)
    assert.equal(out.tag, "v0.3.0")
    assert.equal(out.draft, true)
    assert.ok(out.plan.some((p: string) => p.includes("gh release create v0.3.0")))
  })

  test("resolveToolRoot: default root sesi; subdir repo -> top-level; tidak valid -> error tanpa fallback diam", () => {
    const session = tempRoot()
    assert.deepEqual(resolveToolRoot(session), { ok: true, root: session })
    const repo = path.join(session, "repo")
    fs.mkdirSync(path.join(repo, "sub"), { recursive: true })
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "pipe" })
    assert.deepEqual(resolveToolRoot(session, repo), { ok: true, root: repo })
    assert.deepEqual(resolveToolRoot(session, path.join(repo, "sub")), { ok: true, root: repo })
    assert.deepEqual(resolveToolRoot(session, "repo"), { ok: true, root: repo })
    const missing = resolveToolRoot(session, "/tidak/ada/xyz-builder-test")
    if (missing.ok) assert.fail("directory hilang harus ditolak")
    else assert.match(missing.error, /tidak ditemukan/)
    const notRepo = resolveToolRoot(session, tempRoot())
    if (notRepo.ok) assert.fail("folder non-repo harus ditolak")
    else assert.match(notRepo.error, /bukan di dalam repo git/)
  })

  test("deployer_tag dryRun dengan directory repo lain dari root sesi non-repo", async () => {
    const sessionRoot = tempRoot()
    const repo = path.join(sessionRoot, "repo")
    fs.mkdirSync(repo, { recursive: true })
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "pipe" })
    const { call } = await loadPlugin(sessionRoot, { allowPublish: true })
    const out = await call("deployer_tag", { tag: "v9.9.9", dryRun: true, directory: repo })
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.equal(out.dry_run, true)
    assert.ok(out.commands.some((c: string) => c.includes("git tag -a v9.9.9")))
    const rel = await call("deployer_tag", { tag: "v9.9.9", dryRun: true, directory: "repo" })
    assert.equal(rel.ok, true, JSON.stringify(rel))
    const bad = await call("deployer_tag", { tag: "v9.9.9", dryRun: true, directory: "/tidak/ada/xyz-builder-test" })
    assert.equal(bad.ok, false)
    assert.match(bad.error, /tidak ditemukan/)
  })

  test("github_release dryRun: artefak default dibaca dari directory target, bukan root sesi", async () => {
    const sessionRoot = tempRoot()
    const repo = path.join(sessionRoot, "repo")
    fs.mkdirSync(path.join(repo, "release"), { recursive: true })
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "pipe" })
    fs.writeFileSync(path.join(repo, "release/dist-v0.3.0.zip"), "baru")
    const { call } = await loadPlugin(sessionRoot, { allowPublish: true })
    const out = await call("deployer_github_release", { tag: "v0.3.0", dryRun: true, directory: repo })
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.deepEqual(out.artifacts, ["release/dist-v0.3.0.zip"])
  })

  test("ci_race: output jalur gagal tidak memuat undefined (non-JSON Code Mode)", async () => {
    const { defs } = await loadPlugin(tempRoot())
    const def = defs.get("deployer_ci_race")
    assert.ok(def, "deployer_ci_race terdaftar")
    const res = await def.execute({}, { signal: undefined })
    assert.equal(res.output.ok, false, JSON.stringify(res.output))
    const hasUndefined = (v: unknown): boolean => {
      if (v === undefined) return true
      if (Array.isArray(v)) return v.some(hasUndefined)
      if (v && typeof v === "object") return Object.values(v).some(hasUndefined)
      return false
    }
    assert.equal(hasUndefined(res.output), false, `output mentah memuat undefined: ${JSON.stringify(res.output)}`)
  })

  test("artifact default dryRun hanya zip yang cocok dengan tag, bukan semua release/*.zip", async () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "release"), { recursive: true })
    fs.writeFileSync(path.join(root, "release/dist-v0.2.0.zip"), "lama")
    fs.writeFileSync(path.join(root, "release/dist-v0.3.0.zip"), "baru")
    const { call } = await loadPlugin(root, { allowPublish: true })
    const out = await call("deployer_github_release", { tag: "v0.3.0", dryRun: true })
    assert.deepEqual(out.artifacts, ["release/dist-v0.3.0.zip"])
  })

  test("createGithubRelease: draft:false mempromosikan draft yang ada (upload + edit), bukan membuat baru", async () => {
    const parent = tempRoot()
    const bare = path.join(parent, "bare.git")
    const root = path.join(parent, "repo")
    fs.mkdirSync(root, { recursive: true })
    const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" })
    run(root, "init", "-b", "main")
    run(root, "config", "user.email", "test@example.com")
    run(root, "config", "user.name", "Test")
    fs.writeFileSync(path.join(root, "README.md"), "halo\n")
    fs.mkdirSync(path.join(root, "release"), { recursive: true })
    fs.writeFileSync(path.join(root, "release/dist-v1.0.0.zip"), "zip")
    run(root, "add", "-A")
    run(root, "commit", "-m", "awal")
    run(root, "tag", "v1.0.0")
    execFileSync("git", ["init", "--bare", bare], { stdio: "pipe" })
    run(root, "remote", "add", "origin", bare)
    run(root, "push", "origin", "v1.0.0")

    const binDir = path.join(parent, "fakebin")
    const stateDir = path.join(parent, "ghstate")
    fs.mkdirSync(binDir, { recursive: true })
    fs.mkdirSync(stateDir, { recursive: true })
    fs.writeFileSync(
      path.join(binDir, "gh"),
      [
        "#!/bin/sh",
        `STATE="${stateDir}"`,
        'case "$1 $2" in',
        `  "release view") if [ -f "$STATE/published" ]; then echo '{"tagName":"v1.0.0","isDraft":false,"url":"https://github.com/example/app/releases/tag/v1.0.0"}'; else echo '{"tagName":"v1.0.0","isDraft":true,"url":"https://github.com/example/app/releases/untagged-abc123"}'; fi;;`,
        `  "release upload") touch "$STATE/uploaded";;`,
        `  "release edit") touch "$STATE/published";;`,
        `  "release create") touch "$STATE/created"; echo "https://github.com/example/app/releases/2";;`,
        "esac",
        "exit 0",
        "",
      ].join("\n"),
    )
    fs.chmodSync(path.join(binDir, "gh"), 0o755)
    const prevPath = process.env.PATH
    process.env.PATH = `${binDir}:${prevPath ?? ""}`
    try {
      const r = await createGithubRelease(root, { tag: "v1.0.0", draft: false, artifacts: ["release/dist-v1.0.0.zip"] })
      assert.equal(r.ok, true, JSON.stringify(r))
      if (r.ok) {
        assert.equal(r.draft, false)
        // URL publik pasca-publish, bukan URL draft untagged-... pra-publish.
        assert.equal(r.url, "https://github.com/example/app/releases/tag/v1.0.0")
      }
      assert.ok(fs.existsSync(path.join(stateDir, "uploaded")))
      assert.ok(fs.existsSync(path.join(stateDir, "published")))
      assert.ok(!fs.existsSync(path.join(stateDir, "created")))
    } finally {
      process.env.PATH = prevPath
    }
  })

  test("createGithubRelease: tag belum ter-push ditolak sebelum gh create (cegah draft yatim)", async () => {
    const parent = tempRoot()
    const bare = path.join(parent, "bare.git")
    const root = path.join(parent, "repo")
    fs.mkdirSync(root, { recursive: true })
    const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" })
    run(root, "init", "-b", "main")
    run(root, "config", "user.email", "test@example.com")
    run(root, "config", "user.name", "Test")
    fs.writeFileSync(path.join(root, "README.md"), "halo\n")
    run(root, "add", "-A")
    run(root, "commit", "-m", "awal")
    run(root, "tag", "v2.0.0")
    execFileSync("git", ["init", "--bare", bare], { stdio: "pipe" })
    run(root, "remote", "add", "origin", bare)

    const binDir = path.join(parent, "fakebin")
    const stateDir = path.join(parent, "ghstate")
    fs.mkdirSync(binDir, { recursive: true })
    fs.mkdirSync(stateDir, { recursive: true })
    fs.writeFileSync(
      path.join(binDir, "gh"),
      [
        "#!/bin/sh",
        `STATE="${stateDir}"`,
        'case "$1 $2" in',
        `  "release view") echo "release not found" >&2; exit 1;;`,
        `  "release create") touch "$STATE/created";;`,
        "esac",
        "exit 0",
        "",
      ].join("\n"),
    )
    fs.chmodSync(path.join(binDir, "gh"), 0o755)
    const prevPath = process.env.PATH
    process.env.PATH = `${binDir}:${prevPath ?? ""}`
    try {
      const r = await createGithubRelease(root, { tag: "v2.0.0", draft: true, artifacts: [] })
      assert.equal(r.ok, false, JSON.stringify(r))
      if (!r.ok) assert.match(r.error, /belum ada di remote/)
      assert.ok(!fs.existsSync(path.join(stateDir, "created")))
    } finally {
      process.env.PATH = prevPath
    }
  })
})

describe("database status + backup", () => {
  test("status: quick_check, tabel, migrasi applied/pending + destruktif terdeteksi", async () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "migrations"), { recursive: true })
    const db = new DatabaseSync(path.join(root, "app.db"))
    db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)")
    db.exec("INSERT INTO users(name) VALUES ('a'), ('b')")
    db.exec("CREATE TABLE schema_migrations (version TEXT PRIMARY KEY)")
    db.exec("INSERT INTO schema_migrations(version) VALUES ('001')")
    db.close()
    fs.writeFileSync(path.join(root, "migrations", "001_init.sql"), "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);\n")
    fs.writeFileSync(path.join(root, "migrations", "002_drop_legacy.sql"), "DROP TABLE legacy_sessions;\n")
    const { call } = await loadPlugin(root)
    const out = await call("deployer_database_status", {})
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.equal(out.databases[0].quick_check, "ok")
    assert.ok(out.databases[0].tables.some((t: any) => t.name === "users" && t.rows === 2))
    const mig = Object.fromEntries(out.migrations.map((m: any) => [m.version, m]))
    assert.equal(mig["001"].applied, true)
    assert.equal(mig["002"].applied, false)
    assert.ok(mig["002"].destructive.some((d: any) => d.type === "destructive_ddl"))
    assert.equal(out.summary.migrations_pending, 1)
    assert.equal(out.summary.destructive_pending, 1)
  })

  test("backup: VACUUM INTO konsisten, terverifikasi, dan menolak db hilang", async () => {
    const root = tempRoot()
    const db = new DatabaseSync(path.join(root, "app.db"))
    db.exec("CREATE TABLE candles (id INTEGER PRIMARY KEY, close REAL)")
    db.exec("INSERT INTO candles(close) VALUES (1.5), (2.5)")
    db.close()
    const { call } = await loadPlugin(root)
    const out = await call("deployer_database_backup", { db: "app.db" })
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.match(out.backup_path, /app-backup-.*\.db$/)
    assert.equal(out.quick_check, "ok")
    const verify = new DatabaseSync(path.join(root, out.backup_path), { readOnly: true })
    const row = verify.prepare("SELECT count(*) AS c FROM candles").get() as any
    verify.close()
    assert.equal(row.c, 2)
    const missing = await call("deployer_database_backup", { db: "tidak-ada.db" })
    assert.equal(missing.ok, false)
  })
})

describe("storage doctor + cache prune", () => {
  async function storageFixture() {
    const home = tempRoot()
    const write = (rel: string, size: number) => {
      const abs = path.join(home, rel)
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      fs.writeFileSync(abs, "x".repeat(size))
      return abs
    }
    write(".cache/go-build/a.bin", 1000)
    write(".cache/pip/p.bin", 200)
    write(".cache/other/keep.txt", 50)
    write(".npm/_cacache/c.bin", 300)
    write(".npm/_npx/n.bin", 100)
    write(".npm/keep.txt", 10)
    write(".local/share/opencode/log/opencode.log", 40)
    // Symlink ke korban di luar home: tidak boleh diikuti/diukur.
    const victim = tempRoot()
    fs.writeFileSync(path.join(victim, "big.bin"), "y".repeat(5000))
    fs.symlinkSync(victim, path.join(home, "linkdir"), "dir")
    const { storageStatus, pruneCaches } = await import("../src/storage.ts")
    const roots = {
      home,
      cacheHome: path.join(home, ".cache"),
      dataHome: path.join(home, ".local", "share", "opencode"),
      prefix: "",
    }
    return { home, victim, roots, storageStatus, pruneCaches }
  }

  test("status: rincian per target tanpa double-count, symlink tidak diikuti", async () => {
    const { roots, storageStatus } = await storageFixture()
    const s = storageStatus(roots)
    assert.equal(s.ok, true)
    // cache 1250 + npm 410 + opencode-data 40 + home-lain 0 (linkdir dilewati)
    assert.equal(s.total_bytes, 1700, JSON.stringify(s.targets))
    const cache = s.targets.find((t: any) => t.label === "cache")
    assert.ok(cache)
    assert.equal(cache.bytes, 1250)
    assert.equal(cache.entries[0].name, "go-build")
  })

  test("status: anggaran total membatasi pemindaian (truncated, bukan hang)", async () => {
    const home = tempRoot()
    // 120 file kecil di .cache + 120 di direktori home lain: tanpa
    // anggaran total, panggilan lama menelusur semuanya per target.
    for (let i = 0; i < 120; i++) {
      const c = path.join(home, ".cache", "big", `f${i}.bin`)
      fs.mkdirSync(path.dirname(c), { recursive: true })
      fs.writeFileSync(c, "x")
      const h = path.join(home, "proj", `g${i}.bin`)
      fs.mkdirSync(path.dirname(h), { recursive: true })
      fs.writeFileSync(h, "x")
    }
    const { storageStatus } = await import("../src/storage.ts")
    const roots = {
      home,
      cacheHome: path.join(home, ".cache"),
      dataHome: path.join(home, ".local", "share", "opencode"),
      prefix: "",
    }
    const t0 = Date.now()
    const s = storageStatus(roots, { maxFiles: 25, timeMs: 60_000 })
    const elapsed = Date.now() - t0
    assert.equal(s.ok, true)
    assert.equal(s.truncated, true, JSON.stringify(s.targets))
    assert.ok(s.targets.some((t: any) => t.truncated), JSON.stringify(s.targets))
    // File terlaporkan tidak melampaui anggaran secara material
    // (file pemicu + sisa entri aktif dihitung, bukan seluruh pohon).
    const reportedFiles = s.targets.reduce((sum: number, t: any) => sum + t.files, 0)
    assert.ok(reportedFiles <= 60, `reportedFiles=${reportedFiles}`)
    assert.ok(elapsed < 10_000, `elapsed=${elapsed}ms`)
  })

  test("status: prefix proot hanya mengukur subdir container sendiri, bukan bind /data", async () => {
    const prefix = tempRoot()
    const write = (rel: string, size: number) => {
      const abs = path.join(prefix, rel)
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      fs.writeFileSync(abs, "z".repeat(size))
    }
    write("lib/lib.bin", 10)
    write("var/lib/proot-distro/containers/ubuntu/rootfs/usr/u.bin", 700)
    write("var/lib/proot-distro/containers/ubuntu/rootfs/root/r.bin", 300)
    write("var/lib/proot-distro/containers/ubuntu/rootfs/tmp/t.bin", 60)
    write("var/lib/proot-distro/containers/ubuntu/rootfs/data/android.bin", 99999)
    const empty = tempRoot()
    const { storageStatus } = await import("../src/storage.ts")
    const s = storageStatus({ home: empty, cacheHome: path.join(empty, ".cache"), dataHome: path.join(empty, "opencode"), prefix })
    const termux = s.targets.find((t: any) => t.label === "termux-prefix")
    assert.ok(termux)
    assert.equal(termux.bytes, 1070, JSON.stringify(termux))
  })

  test("prune: tanpa confirm hanya laporan; dengan confirm hanya isi allowlist yang hilang", async () => {
    const { home, roots, pruneCaches } = await storageFixture()
    const dry = pruneCaches({ roots })
    assert.equal(dry.ok, true)
    assert.equal(dry.confirm, false)
    assert.equal(dry.freed_bytes, 1600, JSON.stringify(dry.targets))
    assert.ok(dry.targets.every((t: any) => t.pruned === false))
    assert.equal(fs.statSync(path.join(home, ".cache/go-build/a.bin")).size, 1000)

    const real = pruneCaches({ roots, confirm: true })
    assert.equal(real.ok, true, JSON.stringify(real))
    assert.equal(real.freed_bytes, 1600)
    assert.deepEqual(fs.readdirSync(path.join(home, ".cache/go-build")), [])
    assert.deepEqual(fs.readdirSync(path.join(home, ".npm/_cacache")), [])
    assert.equal(fs.existsSync(path.join(home, ".cache/pip/p.bin")), false)
    // Di luar allowlist tidak disentuh.
    assert.equal(fs.readFileSync(path.join(home, ".cache/other/keep.txt"), "utf8").length, 50)
    assert.equal(fs.readFileSync(path.join(home, ".npm/keep.txt"), "utf8").length, 10)
  })

  test("prune: target symlink ditolak, korban utuh", async () => {
    const { home, victim, roots, pruneCaches } = await storageFixture()
    fs.rmSync(path.join(home, ".cache/go-build"), { recursive: true, force: true })
    fs.symlinkSync(victim, path.join(home, ".cache/go-build"), "dir")
    const r = pruneCaches({ roots, confirm: true, targets: ["go-build"] })
    assert.equal(r.ok, false)
    assert.match(r.targets[0].error ?? "", /symlink/)
    assert.equal(fs.statSync(path.join(victim, "big.bin")).size, 5000)
  })

  test("tool terdaftar dan intent storage/cache dikenali", async () => {
    assert.equal(detectDeployIntent("storage penuh nih, cek yang gede"), true)
    assert.equal(detectDeployIntent("bersihkan cache go-build dulu"), true)
    assert.equal(detectDeployIntent("tambahkan fitur login"), false)
    const { call } = await loadPlugin(tempRoot())
    const bad = await call("deployer_cache_prune", { targets: ["sembarang"] })
    assert.equal(bad.ok, false)
    assert.match(bad.error, /targets harus subset/)
  })
})

describe("receipts keputusan", () => {
  test("prune nyata tercatat, dry-run tidak tercatat", async () => {
    const root = tempRoot()
    const log = path.join(root, "opencode.log")
    fs.writeFileSync(log, Array.from({ length: 100 }, (_, i) => `line-${i} ${"x".repeat(20)}`).join("\n") + "\n")
    const { call } = await loadPlugin(root)

    const before = await call("deployer_receipts", {})
    assert.equal(before.total, 0)

    const dry = await call("deployer_cache_prune", {})
    assert.equal(dry.ok, true, JSON.stringify(dry))
    assert.equal(dry.confirm, false)
    const afterDry = await call("deployer_receipts", {})
    assert.equal(afterDry.total, 0)

    const pruned = await call("deployer_log_prune", { path: log, maxBytes: 1000, keepBytes: 200 })
    assert.equal(pruned.ok, true, JSON.stringify(pruned))
    assert.equal(pruned.pruned, true)

    const list = await call("deployer_receipts", { limit: 5 })
    assert.equal(list.total, 1)
    assert.equal(list.receipts[0].action, "log_prune")
    assert.ok(list.receipts[0].detail.freed_bytes > 0)
    assert.match(list.receipts[0].ts, /T/)
  })
})

describe("log prune (opencode.log)", () => {
  function logFixture(): { root: string; log: string; content: string } {
    const root = tempRoot()
    const lines = Array.from({ length: 100 }, (_, i) => `line-${String(i).padStart(3, "0")} ${"x".repeat(20)}`)
    const content = lines.join("\n") + "\n"
    const log = path.join(root, "opencode.log")
    fs.writeFileSync(log, content)
    return { root, log, content }
  }

  test("di bawah ambang: tidak disentuh; di atas ambang: ekor terakhir dipertahankan utuh sebaris, inode sama", async () => {
    const { root, log, content } = logFixture()
    const ino = fs.statSync(log).ino
    const { pruneOpencodeLog } = await import("../src/log-prune.ts")
    const small = pruneOpencodeLog({ path: log, maxBytes: content.length + 1, keepBytes: 100 })
    assert.equal(small.ok, true)
    assert.equal(small.pruned, false)
    assert.equal(fs.readFileSync(log, "utf8"), content)

    const r = pruneOpencodeLog({ path: log, maxBytes: 1000, keepBytes: 300 })
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(r.pruned, true)
    assert.ok(r.bytes_after <= 300)
    assert.ok(r.freed_bytes > 0)
    const after = fs.readFileSync(log, "utf8")
    assert.ok(after.startsWith("line-"), "potongan pertama harus awal baris utuh, bukan baris terpenggal")
    assert.ok(after.endsWith("line-099 " + "x".repeat(20) + "\n"))
    assert.equal(fs.statSync(log).ino, ino, "inode harus sama (in-place, fd server hidup tidak yatim)")
  })

  test("dryRun tidak mengubah file; path di luar home/tmpdir dan file hilang ditolak", async () => {
    const { root, log, content } = logFixture()
    const { call } = await loadPlugin(root)
    const dry = await call("deployer_log_prune", { path: log, maxBytes: 1000, keepBytes: 300, dryRun: true })
    assert.equal(dry.ok, true)
    assert.equal(dry.pruned, false)
    assert.equal(dry.dry_run, true)
    assert.ok(dry.freed_bytes > 0)
    assert.equal(fs.readFileSync(log, "utf8"), content)

    const outside = await call("deployer_log_prune", { path: "/etc/opencode.log", maxBytes: 1 })
    assert.equal(outside.ok, false)
    const missing = await call("deployer_log_prune", { path: path.join(root, "tidak-ada.log"), maxBytes: 1 })
    assert.equal(missing.ok, false)
    assert.match(missing.error, /tidak ditemukan/)
  })

  test("auto-prune saat muat hanya bila logPruneMaxBytes > 0 (via XDG_DATA_HOME)", async () => {
    const xdg = tempRoot()
    const logDir = path.join(xdg, "opencode", "log")
    fs.mkdirSync(logDir, { recursive: true })
    const log = path.join(logDir, "opencode.log")
    const content = Array.from({ length: 50 }, (_, i) => `auto-${i}`).join("\n") + "\n"
    fs.writeFileSync(log, content)
    const prev = process.env.XDG_DATA_HOME
    process.env.XDG_DATA_HOME = xdg
    try {
      assert.equal(resolveOptions({}).logPruneMaxBytes, 0)
      const { pruneOpencodeLog, defaultOpencodeLogPath } = await import("../src/log-prune.ts")
      assert.equal(defaultOpencodeLogPath(), log)
      await loadPlugin(tempRoot())
      assert.equal(fs.readFileSync(log, "utf8"), content, "tanpa opsi: log tidak disentuh")
      await loadPlugin(tempRoot(), { logPruneMaxBytes: 200 })
      const after = fs.readFileSync(log, "utf8")
      assert.ok(after.length < content.length)
      assert.ok(after.endsWith("auto-49\n"))
      // prune langsung di bawah ambang: no-op kedua
      assert.equal(pruneOpencodeLog({ maxBytes: 10 * 1024 * 1024 }).pruned, false)
    } finally {
      if (prev === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = prev
    }
  })

  test("detectDeployIntent mengenali permintaan prune log", () => {
    assert.equal(detectDeployIntent("prune opencode.log dong, sudah 18 MB"), true)
    assert.equal(detectDeployIntent("bersihkan log opencode"), true)
    assert.equal(detectDeployIntent("tambahkan fitur login"), false)
  })
})

describe("version bump", () => {
  test("minor bump menyelaraskan package.json + lock + pyproject", () => {
    const root = tempRoot()
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "x", version: "0.1.9" }, null, 2) + "\n")
    fs.writeFileSync(
      path.join(root, "package-lock.json"),
      JSON.stringify({ name: "x", version: "0.1.9", lockfileVersion: 3, packages: { "": { name: "x", version: "0.1.9" } } }, null, 2) + "\n",
    )
    fs.writeFileSync(path.join(root, "pyproject.toml"), '[project]\nname = "x"\nversion = "0.1.9"\n')
    const r = bumpVersion(root, { bump: "minor" })
    assert.equal(r.ok, true)
    if (r.ok) {
      assert.equal(r.version, "0.2.0")
      assert.deepEqual(r.files.sort(), ["package-lock.json", "package.json", "pyproject.toml"])
      assert.equal(r.previous["package.json"], "0.1.9")
    }
    const after = detectVersionSources(root)
    assert.ok(after.every((s) => s.version === "0.2.0"), JSON.stringify(after))
  })

  test("v.mod: versi proyek V terdeteksi dan ter-bump di tempat", () => {
    const root = tempRoot()
    fs.writeFileSync(path.join(root, "v.mod"), "Module {\n\tname: 'vtui'\n\tversion: '0.1.0'\n\tdependencies: []\n}\n")
    assert.deepEqual(detectVersionSources(root), [{ file: "v.mod", version: "0.1.0" }])
    const r = bumpVersion(root, { bump: "minor" })
    assert.equal(r.ok, true, JSON.stringify(r))
    if (r.ok) {
      assert.equal(r.version, "0.2.0")
      assert.deepEqual(r.files, ["v.mod"])
      assert.match(fs.readFileSync(path.join(root, "v.mod"), "utf8"), /version:\s*'0\.2\.0'/)
    }
  })

  test("workspace virtual Rust: versi member crates/* terdeteksi dan ter-bump", () => {
    const root = tempRoot()
    fs.writeFileSync(path.join(root, "Cargo.toml"), '[workspace]\nmembers = ["crates/*"]\nresolver = "2"\n')
    for (const name of ["alpha", "rocas"]) {
      fs.mkdirSync(path.join(root, "crates", name), { recursive: true })
      fs.writeFileSync(path.join(root, `crates/${name}/Cargo.toml`), `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n`)
    }
    const sources = detectVersionSources(root)
    assert.deepEqual(
      sources.map((s) => `${s.file}=${s.version}`).sort(),
      ["crates/alpha/Cargo.toml=0.1.0", "crates/rocas/Cargo.toml=0.1.0"],
    )
    const r = bumpVersion(root, { bump: "patch" })
    assert.equal(r.ok, true, JSON.stringify(r))
    if (r.ok) {
      assert.equal(r.version, "0.1.1")
      assert.match(fs.readFileSync(path.join(root, "crates/rocas/Cargo.toml"), "utf8"), /version = "0\.1\.1"/)
      assert.match(fs.readFileSync(path.join(root, "crates/alpha/Cargo.toml"), "utf8"), /version = "0\.1\.1"/)
    }
  })

  test("workspace.package terwarisi: satu sumber workspace, member version.workspace tidak dobel", () => {
    const root = tempRoot()
    fs.writeFileSync(
      path.join(root, "Cargo.toml"),
      '[workspace]\nmembers = ["crates/*"]\nresolver = "2"\n\n[workspace.package]\nversion = "1.2.3"\nedition = "2021"\n',
    )
    fs.mkdirSync(path.join(root, "crates/a"), { recursive: true })
    fs.writeFileSync(path.join(root, "crates/a/Cargo.toml"), '[package]\nname = "a"\nversion.workspace = true\n')
    const sources = detectVersionSources(root)
    assert.deepEqual(sources, [{ file: "Cargo.toml", version: "1.2.3", section: "workspace.package" }])
    const r = bumpVersion(root, { bump: "minor" })
    assert.equal(r.ok, true, JSON.stringify(r))
    if (r.ok) assert.equal(r.version, "1.3.0")
    assert.match(fs.readFileSync(path.join(root, "Cargo.toml"), "utf8"), /\[workspace\.package\][\s\S]*?version = "1\.3\.0"/)
  })

  test("workspace exclude: member ter-exclude tidak masuk sumber versi", () => {
    const root = tempRoot()
    fs.writeFileSync(
      path.join(root, "Cargo.toml"),
      '[workspace]\nmembers = ["crates/*"]\nexclude = ["crates/junk"]\nresolver = "2"\n',
    )
    for (const [name, v] of [
      ["junk", "9.9.9"],
      ["real", "0.1.0"],
    ] as const) {
      fs.mkdirSync(path.join(root, "crates", name), { recursive: true })
      fs.writeFileSync(path.join(root, `crates/${name}/Cargo.toml`), `[package]\nname = "${name}"\nversion = "${v}"\n`)
    }
    assert.deepEqual(detectVersionSources(root).map((s) => s.file), ["crates/real/Cargo.toml"])
  })

  test("versi eksplisit harus lebih tinggi; patch default", () => {
    const root = tempRoot()
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "x", version: "1.2.3" }))
    assert.equal(bumpVersion(root, { to: "1.2.3" }).ok, false)
    assert.equal(bumpVersion(root, { to: "1.2.3" }).ok, false)
    const r = bumpVersion(root, {})
    assert.equal(r.ok, true)
    if (r.ok) assert.equal(r.version, "1.2.4")
  })

  test("proyek Go: versi dari internal/version/version.go, minor naik, reset butuh allowDowngrade", () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "internal/version"), { recursive: true })
    fs.writeFileSync(path.join(root, "go.mod"), "module example.com/x\n\ngo 1.22\n")
    const verFile = path.join(root, "internal/version/version.go")
    fs.writeFileSync(verFile, 'package version\n\nconst Version = "0.3.0"\n')
    const sources = detectVersionSources(root)
    assert.deepEqual(sources, [{ file: "internal/version/version.go", version: "0.3.0" }])

    const minor = bumpVersion(root, { bump: "minor" })
    assert.equal(minor.ok, true)
    if (minor.ok) assert.equal(minor.version, "0.4.0")
    assert.match(fs.readFileSync(verFile, "utf8"), /Version = "0\.4\.0"/)

    // reset ke bawah tanpa flag ditolak; dengan allowDowngrade boleh
    assert.equal(bumpVersion(root, { to: "0.1.0" }).ok, false)
    const reset = bumpVersion(root, { to: "0.1.0", allowDowngrade: true })
    assert.equal(reset.ok, true)
    if (reset.ok) assert.equal(reset.version, "0.1.0")
    assert.match(fs.readFileSync(verFile, "utf8"), /Version = "0\.1\.0"/)
  })

  test("sumber divergen: bump berbasis versi tertinggi, tidak men-downgrade diam-diam", () => {
    const root = tempRoot()
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "x", version: "0.1.0" }))
    fs.mkdirSync(path.join(root, "internal/version"), { recursive: true })
    const verFile = path.join(root, "internal/version/version.go")
    fs.writeFileSync(verFile, 'package version\n\nconst Version = "9.9.9"\n')
    const r = bumpVersion(root, { bump: "minor" })
    assert.equal(r.ok, true, JSON.stringify(r))
    if (r.ok) assert.equal(r.version, "9.10.0")
    assert.match(fs.readFileSync(verFile, "utf8"), /Version = "9\.10\.0"/)
    assert.match(fs.readFileSync(path.join(root, "package.json"), "utf8"), /9\.10\.0/)
  })

  test("komentar Version diabaikan; graduasi prerelease tanpa allowDowngrade boleh", () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "internal/version"), { recursive: true })
    const verFile = path.join(root, "internal/version/version.go")
    fs.writeFileSync(verFile, 'package version\n\n// riwayat: Version = "0.0.1"\nconst Version = "1.2.3"\n')
    assert.deepEqual(detectVersionSources(root), [{ file: "internal/version/version.go", version: "1.2.3" }])
    const r = bumpVersion(root, { bump: "patch" })
    assert.equal(r.ok, true, JSON.stringify(r))
    const text = fs.readFileSync(verFile, "utf8")
    assert.match(text, /const Version = "1\.2\.4"/)
    assert.match(text, /\/\/ riwayat: Version = "0\.0\.1"/)

    const root2 = tempRoot()
    fs.writeFileSync(path.join(root2, "package.json"), JSON.stringify({ name: "x", version: "0.1.1-beta" }))
    const grad = bumpVersion(root2, { to: "v0.1.1" })
    assert.equal(grad.ok, true, JSON.stringify(grad))
    if (grad.ok) assert.equal(grad.version, "0.1.1")
  })

  test("tanpa sumber versi: gagal jujur", () => {
    assert.equal(bumpVersion(tempRoot(), {}).ok, false)
  })
})

describe("check_release + rollback (git fixture)", () => {
  test("check_release pada repo fixture bersih", async () => {
    const root = gitFixture()
    const { call } = await loadPlugin(root)
    const out = await call("deployer_check_release", {})
    assert.equal(out.version, "0.2.0")
    const tagCheck = out.checks.find((c: any) => c.name === "tag")
    assert.equal(tagCheck.status, "fail") // v0.2.0 sudah ada sebagai tag
    const clean = out.checks.find((c: any) => c.name === "clean_tree")
    assert.equal(clean.status, "pass")
  })

  test("rollback plan: current v0.2.0 target v0.1.0, tidak mengeksekusi", async () => {
    const root = gitFixture()
    const { call } = await loadPlugin(root)
    const out = await call("deployer_rollback", {})
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.equal(out.current_tag, "v0.2.0")
    assert.equal(out.target_tag, "v0.1.0")
    assert.equal(out.executed, false)
    assert.ok(out.steps.some((s: string) => s.includes("git checkout v0.1.0")))
  })

  test("check_release di folder non-git: gagal jujur", async () => {
    const { call } = await loadPlugin(tempRoot())
    const out = await call("deployer_check_release", {})
    assert.equal(out.ok, false)
    assert.equal(out.checks[0].name, "git_repo")
  })

  test("doctor: gabungan check_release + cache dry-run + allow_publish, tanpa menghapus", async () => {
    const root = gitFixture()
    const { call } = await loadPlugin(root)
    const before = await call("deployer_cache_prune", {})
    const out = await call("deployer_doctor", {})
    assert.equal(typeof out.ok, "boolean", JSON.stringify(out))
    const names = out.checks.map((c: any) => c.name)
    assert.ok(names.includes("git_repo"))
    assert.ok(names.includes("cache"))
    assert.ok(names.includes("allow_publish"))
    const ap = out.checks.find((c: any) => c.name === "allow_publish")
    assert.equal(ap.status, "warn") // default mati
    // Doctor tidak menghapus cache: angka dry-run tidak berubah sesudahnya.
    const after = await call("deployer_cache_prune", {})
    assert.equal(after.freed_bytes, before.freed_bytes)
    assert.equal(detectDeployIntent("jalankan doctor untuk repo ini"), true)
  })
})

describe("package", () => {
  test("zip dist terdeteksi, SHA256 cocok dengan isi file, jumlah file benar", async () => {
    const root = tempRoot()
    // package.json ditulis SEBELUM artefak: gate staleness menolak zip
    // yang lebih tua dari file versi, jadi urutan fixture harus wajar.
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "x", version: "1.2.3" }))
    fs.mkdirSync(path.join(root, "dist/assets"), { recursive: true })
    fs.writeFileSync(path.join(root, "dist/index.html"), "<h1>halo</h1> 1.2.3")
    fs.writeFileSync(path.join(root, "dist/assets/a.js"), "console.log(1)")
    const { call } = await loadPlugin(root)
    const out = await call("deployer_package", {})
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.equal(out.artifact, "release/dist-v1.2.3.zip")
    assert.equal(out.files, 2)
    const bytes = fs.readFileSync(path.join(root, out.artifact))
    assert.equal(out.sha256, crypto.createHash("sha256").update(bytes).digest("hex"))
    // ZIP valid minimal: signature lokal + EOCD ada
    assert.equal(bytes.readUInt32LE(0), 0x04034b50)
    assert.ok(bytes.includes(Buffer.from("PK\x05\x06")))
  })

  test("checkAssetDigest: cocok, mismatch sha256/ukuran, digest absen, aset hilang", () => {
    const sha = "a".repeat(64)
    const assets = (digest?: string, size: unknown = 100) => [{ name: "dist-v1.zip", digest, size }]
    assert.deepEqual(checkAssetDigest(assets(`sha256:${sha}`), "dist-v1.zip", sha, 100), { state: "ok" })
    assert.equal(checkAssetDigest(assets(`sha256:${"A".repeat(64)}`), "dist-v1.zip", sha, 100).state, "ok") // hex case-insensitive
    assert.equal(checkAssetDigest(assets(`sha256:${"b".repeat(64)}`), "dist-v1.zip", sha, 100).state, "mismatch")
    assert.equal(checkAssetDigest(assets(`sha256:${sha}`, 99), "dist-v1.zip", sha, 100).state, "mismatch") // ukuran beda
    assert.equal(checkAssetDigest(assets(undefined), "dist-v1.zip", sha, 100).state, "no-digest")
    assert.equal(checkAssetDigest([], "dist-v1.zip", sha, 100).state, "missing")
  })

  test("zipBuffer kosong menghasilkan ZIP valid (EOCD saja)", () => {
    const z = zipBuffer([])
    assert.equal(z.length, 22)
    assert.equal(z.readUInt32LE(0), 0x06054b50)
  })

  test("package me-rebuild dulu secara default: dist basi diganti build segar", async () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "dist"), { recursive: true })
    fs.writeFileSync(path.join(root, "dist/index.html"), "BASI")
    fs.writeFileSync(path.join(root, "build.js"), 'require("fs").writeFileSync("dist/index.html", "SEGAR")\n')
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "x", version: "1.2.3", scripts: { build: "node build.js" } }),
    )
    const { call } = await loadPlugin(root)
    const out = await call("deployer_package", {})
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.equal(out.rebuilt, true)
    assert.equal(fs.readFileSync(path.join(root, "dist/index.html"), "utf8"), "SEGAR")
  })

  test("package rebuild:false men-zip apa adanya; build gagal menggagalkan package", async () => {
    const root = tempRoot()
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "x", version: "1.2.3", scripts: { build: "node -e process.exit(3)" } }))
    fs.mkdirSync(path.join(root, "dist"), { recursive: true })
    fs.writeFileSync(path.join(root, "dist/index.html"), "APA_ADANYA 1.2.3")
    const { call } = await loadPlugin(root)
    const skip = await call("deployer_package", { rebuild: false })
    assert.equal(skip.ok, true, JSON.stringify(skip))
    assert.equal(skip.rebuilt, false)
    assert.ok(skip.warnings.some((w: string) => w.includes("rebuild dilewati")))
    const fail = await call("deployer_package", {})
    assert.equal(fail.ok, false)
    assert.match(fail.error, /build gagal/)
  })

  test("proyek Go: package auto-deteksi cmd/*/main.go dan me-rebuild biner dist", async () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "internal/version"), { recursive: true })
    fs.mkdirSync(path.join(root, "cmd/chronosprem"), { recursive: true })
    fs.mkdirSync(path.join(root, "dist"), { recursive: true })
    fs.writeFileSync(path.join(root, "go.mod"), "module example.com/chronosprem\n\ngo 1.22\n")
    fs.writeFileSync(path.join(root, "internal/version/version.go"), 'package version\n\nconst Version = "0.5.0"\n')
    fs.writeFileSync(
      path.join(root, "cmd/chronosprem/main.go"),
      'package main\n\nimport (\n\t"fmt"\n\tver "example.com/chronosprem/internal/version"\n)\n\nfunc main() { fmt.Println(ver.Version) }\n',
    )
    fs.writeFileSync(path.join(root, "dist/chronosprem"), "BASI-0.4.0")
    const { call } = await loadPlugin(root)
    const out = await call("deployer_package", {})
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.equal(out.rebuilt, true)
    const bin = fs.readFileSync(path.join(root, "dist/chronosprem"))
    assert.ok(!bin.includes(Buffer.from("BASI-0.4.0")))
    assert.ok(bin.includes(Buffer.from("0.5.0")), "biner hasil rebuild harus memuat string versi proyek")
    // Cross-compile default: android/arm64 + linux/amd64 statis ikut terbuild
    for (const suffix of ["chronosprem-android-arm64", "chronosprem-linux-amd64"]) {
      const cross = fs.readFileSync(path.join(root, "dist", suffix))
      assert.ok(cross.length > 10000, `${suffix} harus biner ELF asli`)
      assert.ok(cross.includes(Buffer.from("0.5.0")), `${suffix} harus memuat string versi`)
    }
  })

  test("artefak lebih tua dari file versi: ditolak dengan pesan build dulu (rebuild:false)", async () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "dist"), { recursive: true })
    fs.writeFileSync(path.join(root, "dist/index.html"), "lama")
    const past = new Date(Date.now() - 60000)
    fs.utimesSync(path.join(root, "dist/index.html"), past, past)
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "x", version: "1.2.3" }))
    const { call } = await loadPlugin(root)
    const out = await call("deployer_package", { rebuild: false })
    assert.equal(out.ok, false, JSON.stringify(out))
    assert.match(out.error, /lebih tua dari file versi/)
  })

  test("package tanpa direktori artefak: gagal jujur", async () => {
    const { call } = await loadPlugin(tempRoot())
    const out = await call("deployer_package", {})
    assert.equal(out.ok, false)
  })
})

describe("smoke", () => {
  test("URL lokal 200 + CSP: semua check pass; 500: check status fail", async () => {
    const { default: http } = await import("node:http")
    const server = http.createServer((req, res) => {
      if (req.url === "/rusak") {
        res.writeHead(500)
        res.end("error")
        return
      }
      res.setHeader("content-type", "text/html")
      res.setHeader("content-security-policy", "default-src 'self'")
      res.end("<html><head><title>Beranda</title></head><body>halo</body></html>")
    })
    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve((server.address() as any).port))
    })
    try {
      const { call } = await loadPlugin(tempRoot())
      const good = await call("deployer_smoke", { url: `http://127.0.0.1:${port}/` })
      assert.equal(good.ok, true, JSON.stringify(good))
      assert.equal(good.status, 200)
      assert.ok(good.checks.every((c: any) => c.status === "pass" || c.name === "title"))
      const bad = await call("deployer_smoke", { url: `http://127.0.0.1:${port}/rusak` })
      assert.equal(bad.ok, false)
      assert.equal(bad.status, 500)
      const invalid = await call("deployer_smoke", { url: "bukan-url" })
      assert.equal(invalid.ok, false)
    } finally {
      server.close()
    }
  })
})

describe("sync_deps: matriks versi fleet Go", () => {
  function fleetFixture(): string {
    const parent = tempRoot()
    const runGit = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" })
    const lib = path.join(parent, "lib-a")
    fs.mkdirSync(lib, { recursive: true })
    fs.writeFileSync(path.join(lib, "go.mod"), "module example.com/liba\n\ngo 1.22\n")
    fs.writeFileSync(path.join(lib, "lib.go"), "package liba\n")
    runGit(lib, "init", "-b", "main")
    runGit(lib, "config", "user.email", "test@example.com")
    runGit(lib, "config", "user.name", "Test")
    runGit(lib, "add", "-A")
    runGit(lib, "commit", "-m", "v0.1.0")
    runGit(lib, "tag", "v0.1.0")
    fs.writeFileSync(path.join(lib, "lib.go"), "package liba\n// rilis baru\n")
    runGit(lib, "add", "-A")
    runGit(lib, "commit", "-m", "v0.2.0")
    runGit(lib, "tag", "v0.2.0")

    const app = path.join(parent, "app")
    fs.mkdirSync(app, { recursive: true })
    fs.writeFileSync(
      path.join(app, "go.mod"),
      "module example.com/app\n\ngo 1.22\n\nrequire example.com/liba v0.1.0\n\nreplace example.com/liba => ../lib-a\n",
    )
    fs.writeFileSync(path.join(app, "main.go"), "package main\n\nimport _ \"example.com/liba\"\n\nfunc main() {}\n")
    return parent
  }

  test("laporan drift tanpa confirm tidak mengubah go.mod consumer", async () => {
    const parent = fleetFixture()
    const r = await syncDeps(parent, {})
    assert.equal(r.ok, true)
    if (r.ok) {
      assert.deepEqual(r.libraries, [{ module: "example.com/liba", project: "lib-a", latest: "0.2.0", tag: "v0.2.0" }])
      assert.deepEqual(r.outdated, [
        { consumer: "app", module: "example.com/liba", required: "v0.1.0", latest: "0.2.0", replaced_local: true },
      ])
      assert.deepEqual(r.updated, [])
    }
    assert.match(fs.readFileSync(path.join(parent, "app/go.mod"), "utf8"), /liba v0\.1\.0/)
  })

  test("confirm menaikkan require consumer dan tidy berhasil (replace lokal)", async () => {
    const parent = fleetFixture()
    const r = await syncDeps(parent, { confirm: true })
    assert.equal(r.ok, true)
    if (r.ok) {
      assert.deepEqual(r.errors, [])
      assert.ok(r.updated.some((u) => u.includes("app") && u.includes("v0.2.0")), JSON.stringify(r.updated))
    }
    assert.match(fs.readFileSync(path.join(parent, "app/go.mod"), "utf8"), /liba v0\.2\.0/)
  })

  test("tag submodule berprefix direktori (ai/vX) dikenali", async () => {
    const parent = tempRoot()
    const repo = path.join(parent, "multi")
    fs.mkdirSync(path.join(repo, "ai"), { recursive: true })
    const runGit = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" })
    runGit("init", "-b", "main")
    runGit("config", "user.email", "test@example.com")
    runGit("config", "user.name", "Test")
    fs.writeFileSync(path.join(repo, "go.mod"), "module example.com/multi\n\ngo 1.22\n")
    fs.writeFileSync(path.join(repo, "ai/go.mod"), "module example.com/multi/ai\n\ngo 1.22\n")
    fs.writeFileSync(path.join(repo, "ai/ai.go"), "package ai\n")
    runGit("add", "-A")
    runGit("commit", "-m", "ai v0.1.0")
    runGit("tag", "ai/v0.1.0")
    fs.writeFileSync(path.join(repo, "ai/ai.go"), "package ai\n// baru\n")
    runGit("add", "-A")
    runGit("commit", "-m", "ai v0.2.0")
    runGit("tag", "ai/v0.2.0")
    const app = path.join(parent, "app")
    fs.mkdirSync(app, { recursive: true })
    fs.writeFileSync(path.join(app, "go.mod"), "module example.com/app\n\ngo 1.22\n\nrequire example.com/multi/ai v0.1.0\n")
    const r = await syncDeps(parent, {})
    assert.equal(r.ok, true)
    if (r.ok) {
      assert.ok(r.libraries.some((l) => l.module === "example.com/multi/ai" && l.latest === "0.2.0"), JSON.stringify(r.libraries))
      assert.ok(r.outdated.some((o) => o.module === "example.com/multi/ai" && o.consumer === "app"))
    }
  })
})

describe("ci_race: dispatch workflow race via gh palsu", () => {
  function repoFixture(): string {
    const root = tempRoot()
    const run = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" })
    run("init", "-b", "main")
    run("config", "user.email", "test@example.com")
    run("config", "user.name", "Test")
    fs.writeFileSync(path.join(root, "go.mod"), "module example.com/app\n\ngo 1.22\n")
    run("add", "-A")
    run("commit", "-m", "awal")
    run("remote", "add", "origin", "https://github.com/example/app.git")
    return root
  }

  function fakeGh(root: string, mode: "race" | "noworkflow" | "race-pending"): string {
    const binDir = path.join(root, "fakebin")
    fs.mkdirSync(binDir, { recursive: true })
    const stateDir = path.join(root, "ghstate")
    fs.mkdirSync(stateDir, { recursive: true })
    const listJson =
      mode === "noworkflow"
        ? '[{"name":"Go","path":".github/workflows/go.yml"}]'
        : '[{"name":"Go","path":".github/workflows/go.yml"},{"name":"Race","path":".github/workflows/race.yml"}]'
    const freshRun =
      mode === "race-pending"
        ? '{"databaseId":222,"status":"in_progress","conclusion":null,"url":"https://github.com/example/app/actions/runs/222"}'
        : '{"databaseId":222,"status":"completed","conclusion":"success","url":"https://github.com/example/app/actions/runs/222"}'
    fs.writeFileSync(
      path.join(binDir, "gh"),
      [
        "#!/bin/sh",
        `STATE="${stateDir}"`,
        'case "$1 $2" in',
        `  "workflow list") echo '${listJson}';;`,
        '  "workflow run") touch "$STATE/dispatched";;',
        `  "run list") if [ -f "$STATE/dispatched" ]; then echo '[${freshRun}]'; else echo '[{"databaseId":111,"status":"completed","conclusion":"success","url":"https://github.com/example/app/actions/runs/111"}]'; fi;;`,
        '  "run view") echo "WARNING: DATA RACE"; echo "--- FAIL: TestX";;',
        "esac",
        "exit 0",
        "",
      ].join("\n"),
    )
    fs.chmodSync(path.join(binDir, "gh"), 0o755)
    return binDir
  }

  test("dispatch + tunggu run baru selesai sukses", async () => {
    const root = repoFixture()
    const binDir = fakeGh(root, "race")
    const prevPath = process.env.PATH
    process.env.PATH = `${binDir}:${prevPath ?? ""}`
    try {
      const { call } = await loadPlugin(root)
      const out = await call("deployer_ci_race", {})
      assert.equal(out.ok, true, JSON.stringify(out))
      assert.equal(out.workflow, ".github/workflows/race.yml")
      assert.equal(out.run_id, 222)
      assert.equal(out.conclusion, "success")
    } finally {
      process.env.PATH = prevPath
    }
  })

  test("wait:false pada run yang masih berjalan: dispatch sukses, bukan gagal", async () => {
    const root = repoFixture()
    const binDir = fakeGh(root, "race-pending")
    const prevPath = process.env.PATH
    process.env.PATH = `${binDir}:${prevPath ?? ""}`
    try {
      const { call } = await loadPlugin(root)
      const out = await call("deployer_ci_race", { wait: false })
      assert.equal(out.ok, true, JSON.stringify(out))
      assert.equal(out.run_id, 222)
      assert.equal(out.status, "in_progress")
      assert.deepEqual(out.errors, [])
    } finally {
      process.env.PATH = prevPath
    }
  })

  test("workflow by basename/nama case-insensitive: 'race.yml' dan 'Race' ketemu", async () => {
    for (const wanted of ["race.yml", "Race"]) {
      const root = repoFixture()
      const binDir = fakeGh(root, "race")
      const prevPath = process.env.PATH
      process.env.PATH = `${binDir}:${prevPath ?? ""}`
      try {
        const { call } = await loadPlugin(root)
        const out = await call("deployer_ci_race", { workflow: wanted })
        assert.equal(out.ok, true, `${wanted}: ${JSON.stringify(out)}`)
        assert.equal(out.workflow, ".github/workflows/race.yml")
      } finally {
        process.env.PATH = prevPath
      }
    }
  })

  test("workflow race tidak ada: error berisi panduan workflow yang tersedia", async () => {
    const root = repoFixture()
    const binDir = fakeGh(root, "noworkflow")
    const prevPath = process.env.PATH
    process.env.PATH = `${binDir}:${prevPath ?? ""}`
    try {
      const { call } = await loadPlugin(root)
      const out = await call("deployer_ci_race", {})
      assert.equal(out.ok, false)
      assert.match(out.error, /race\.yml|workflow race tidak ditemukan/)
    } finally {
      process.env.PATH = prevPath
    }
  })
})

describe("release one-shot: orkestrasi dengan gate", () => {
  function releaseFixture(): { parent: string; root: string; bare: string; sha: string } {
    const parent = tempRoot()
    const bare = path.join(parent, "bare.git")
    const root = path.join(parent, "repo")
    fs.mkdirSync(path.join(root, "internal/version"), { recursive: true })
    fs.mkdirSync(path.join(root, "cmd/app"), { recursive: true })
    const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" })
    run(root, "init", "-b", "main")
    run(root, "config", "user.email", "test@example.com")
    run(root, "config", "user.name", "Test")
    fs.writeFileSync(path.join(root, "go.mod"), "module example.com/app\n\ngo 1.22\n")
    fs.writeFileSync(path.join(root, "internal/version/version.go"), 'package version\n\nconst Version = "0.1.0"\n')
    fs.writeFileSync(
      path.join(root, "cmd/app/main.go"),
      'package main\n\nimport (\n\t"fmt"\n\tver "example.com/app/internal/version"\n)\n\nfunc main() { fmt.Println(ver.Version) }\n',
    )
    run(root, "add", "-A")
    run(root, "commit", "-m", "awal")
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim()
    execFileSync("git", ["init", "--bare", bare], { stdio: "pipe" })
    run(root, "remote", "add", "origin", bare)
    return { parent, root, bare, sha }
  }

  function fakeGhRelease(parent: string, sha: string): { binDir: string; stateDir: string } {
    const binDir = path.join(parent, "fakebin")
    const stateDir = path.join(parent, "ghstate")
    fs.mkdirSync(binDir, { recursive: true })
    fs.mkdirSync(stateDir, { recursive: true })
    const runs = JSON.stringify([
      { databaseId: 1, status: "completed", conclusion: "success", url: "https://example.com/runs/1", headSha: sha, headBranch: "main" },
      { databaseId: 2, status: "completed", conclusion: "success", url: "https://example.com/runs/2", headSha: sha, headBranch: "v0.1.0" },
    ])
    fs.writeFileSync(
      path.join(binDir, "gh"),
      [
        "#!/bin/sh",
        `STATE="${stateDir}"`,
        'case "$*" in',
        `  *"run list"*) echo '${runs}';;`,
        `  *"release view"*"assets"*) echo '{"assets":[{"name":"dist-v0.1.0.zip"}],"url":"https://github.com/example/app/releases/tag/v0.1.0"}';;`,
        `  *"release view"*) echo "release not found" >&2; exit 1;;`,
        `  *"release list"*) echo '[]';;`,
        `  *"release create"*) touch "$STATE/created"; echo "https://github.com/example/app/releases/tag/v0.1.0";;`,
        "esac",
        "exit 0",
        "",
      ].join("\n"),
    )
    fs.chmodSync(path.join(binDir, "gh"), 0o755)
    return { binDir, stateDir }
  }

  test("happy path: check→package→push+tag→CI main→publish→verify→CI tag dalam satu panggilan", async () => {
    const { parent, root, bare, sha } = releaseFixture()
    const { binDir, stateDir } = fakeGhRelease(parent, sha)
    const prevPath = process.env.PATH
    process.env.PATH = `${binDir}:${prevPath ?? ""}`
    try {
      const r = await orchestrateRelease(root, {})
      assert.equal(r.ok, true, JSON.stringify(r))
      assert.equal(r.stage, "done")
      assert.equal(r.tag, "v0.1.0")
      assert.equal(r.artifact, "release/dist-v0.1.0.zip")
      assert.match(r.sha256 ?? "", /^[0-9a-f]{64}$/)
      assert.equal(r.ci_main, "success")
      assert.equal(r.ci_tag, "success")
      assert.equal(r.url, "https://github.com/example/app/releases/tag/v0.1.0")
      assert.ok(fs.existsSync(path.join(stateDir, "created")))
      const bareTag = execFileSync("git", ["--git-dir", bare, "rev-list", "-n", "1", "v0.1.0"], { encoding: "utf8" }).trim()
      assert.equal(bareTag, sha)
    } finally {
      process.env.PATH = prevPath
    }
  })

  test("gate check_release gagal (tree kotor): berhenti sebelum package/push/publish", async () => {
    const { parent, root } = releaseFixture()
    const { binDir, stateDir } = fakeGhRelease(parent, "0".repeat(40))
    fs.writeFileSync(path.join(root, "kotor.txt"), "belum commit\n")
    const prevPath = process.env.PATH
    process.env.PATH = `${binDir}:${prevPath ?? ""}`
    try {
      const r = await orchestrateRelease(root, {})
      assert.equal(r.ok, false)
      assert.equal(r.stage, "check_release")
      assert.ok(!fs.existsSync(path.join(stateDir, "created")))
      const tags = execFileSync("git", ["tag", "--list"], { cwd: root, encoding: "utf8" }).trim()
      assert.equal(tags, "")
    } finally {
      process.env.PATH = prevPath
    }
  })

  test("dryRun: rencana tahap tanpa eksekusi apa pun", async () => {
    const { root } = releaseFixture()
    const r = await orchestrateRelease(root, { dryRun: true })
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(r.stage, "plan")
    assert.equal(r.tag, "v0.1.0")
    assert.ok((r.plan ?? []).some((p) => p.includes("check_release")))
    const tags = execFileSync("git", ["tag", "--list"], { cwd: root, encoding: "utf8" }).trim()
    assert.equal(tags, "")
  })
})

describe("ci_status / ci_wait ad-hoc + git index.lock sadar", () => {
  function ciFixture(): { root: string; sha: string } {
    const root = tempRoot()
    const run = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" })
    run("init", "-b", "main")
    run("config", "user.email", "test@example.com")
    run("config", "user.name", "Test")
    fs.writeFileSync(path.join(root, "README.md"), "halo\n")
    run("add", "-A")
    run("commit", "-m", "awal")
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim()
    return { root, sha }
  }

  function fakeGhCi(parent: string, sha: string, mode: "done" | "running" | "none"): string {
    const binDir = path.join(parent, "fakebin")
    fs.mkdirSync(binDir, { recursive: true })
    const runs =
      mode === "none"
        ? "[]"
        : JSON.stringify([
            {
              databaseId: 42,
              status: mode === "done" ? "completed" : "in_progress",
              conclusion: mode === "done" ? "success" : null,
              url: "https://github.com/example/app/actions/runs/42",
              headSha: sha,
              headBranch: "main",
              startedAt: "2026-12-15T00:00:00Z",
              updatedAt: "2026-12-15T00:03:00Z",
            },
          ])
    fs.writeFileSync(path.join(binDir, "gh"), `#!/bin/sh\ncase "$1 $2" in\n  "run list") echo '${runs}';;\nesac\nexit 0\n`)
    fs.chmodSync(path.join(binDir, "gh"), 0o755)
    return binDir
  }

  async function withFakeGh<T>(root: string, fn: () => Promise<T>): Promise<T> {
    const prevPath = process.env.PATH
    process.env.PATH = `${root}:${prevPath ?? ""}`
    try {
      return await fn()
    } finally {
      process.env.PATH = prevPath
    }
  }

  test("ci_status menemukan run selesai untuk HEAD; ci_wait langsung selesai", async () => {
    const { root, sha } = ciFixture()
    const binDir = fakeGhCi(root, sha, "done")
    await withFakeGh(binDir, async () => {
      const st = await ciStatus(root, {})
      assert.equal(st.ok, true, JSON.stringify(st))
      if (st.ok) {
        assert.equal(st.found, true)
        assert.equal(st.run?.run_id, 42)
        assert.equal(st.run?.conclusion, "success")
        assert.equal(st.run?.duration_ms, 180000)
      }
      const w = await ciWait(root, { timeoutMs: 5000 })
      assert.equal(w.state, "completed", JSON.stringify(w))
      assert.equal(w.ok, true)
    })
  })

  test("short-SHA (7 char) ter-resolve ke full SHA lokal dan menemukan run yang sama", async () => {
    const { root, sha } = ciFixture()
    const binDir = fakeGhCi(root, sha, "done")
    await withFakeGh(binDir, async () => {
      const short = sha.slice(0, 7)
      const st = await ciStatus(root, { sha: short })
      assert.equal(st.ok, true, JSON.stringify(st))
      if (st.ok) {
        assert.equal(st.sha, sha)
        assert.equal(st.found, true)
        assert.equal(st.run?.run_id, 42)
      }
      const w = await ciWait(root, { sha: short, timeoutMs: 5000 })
      assert.equal(w.state, "completed", JSON.stringify(w))
      assert.equal(w.ok, true)
    })
  })

  test("sha tak dikenal gagal hitungan detik, bukan membakar timeout polling", async () => {
    const { root, sha } = ciFixture()
    const binDir = fakeGhCi(root, sha, "done")
    await withFakeGh(binDir, async () => {
      const started = Date.now()
      const w = await ciWait(root, { sha: "deadbeef", timeoutMs: 60000 })
      const elapsed = Date.now() - started
      assert.equal(w.state, "error", JSON.stringify(w))
      if (w.state === "error") assert.match(w.error, /tidak dikenal/)
      assert.ok(elapsed < 4000, `elapsed=${elapsed}ms harus < 1 interval polling`)
      const st = await ciStatus(root, { sha: "deadbeef" })
      assert.equal(st.ok, false)
    })
  })

  test("ci_wait timeout pada run berjalan menghasilkan state parsial yang jelas", async () => {
    const { root, sha } = ciFixture()
    const binDir = fakeGhCi(root, sha, "running")
    await withFakeGh(binDir, async () => {
      const w = await ciWait(root, { timeoutMs: 1200 })
      assert.equal(w.state, "timeout", JSON.stringify(w))
      assert.equal(w.ok, false)
      if ("run" in w) assert.equal(w.run?.status, "in_progress")
    })
  })

  test("checkRelease dengan index.lock basi: gagal dengan pesan lock yang jelas", async () => {
    const { root } = ciFixture()
    fs.writeFileSync(path.join(root, ".git/index.lock"), "")
    const prev = process.env.DEPLOYER_INDEX_LOCK_TIMEOUT_MS
    process.env.DEPLOYER_INDEX_LOCK_TIMEOUT_MS = "300"
    try {
      const r = await checkRelease(root)
      assert.equal(r.ok, false)
      const gitRepo = r.checks.find((c) => c.name === "git_repo")
      assert.match(gitRepo?.message ?? "", /index\.lock/)
    } finally {
      if (prev === undefined) delete process.env.DEPLOYER_INDEX_LOCK_TIMEOUT_MS
      else process.env.DEPLOYER_INDEX_LOCK_TIMEOUT_MS = prev
    }
  })

  function fakeGhDownload(parent: string): string {
    const binDir = path.join(parent, "fakebin-dl")
    fs.mkdirSync(binDir, { recursive: true })
    const script = [
      "#!/bin/sh",
      'case "$1" in',
      "  api) echo '{\"artifacts\":[{\"name\":\"apk-debug\",\"expired\":false},{\"name\":\"logs\",\"expired\":false}]}' ;;",
      "  run)",
      '    name=""; dir=""; prev=""',
      '    for a in "$@"; do case "$prev" in --name) name="$a" ;; --dir) dir="$a" ;; esac; prev="$a"; done',
      '    mkdir -p "$dir/outputs/apk/debug"',
      '    if [ "$name" = "apk-debug" ]; then printf \'fake-apk-content\' > "$dir/outputs/apk/debug/app-debug.apk"; else printf \'log\' > "$dir/run.log"; fi',
      "    ;;",
      "esac",
      "exit 0",
      "",
    ].join("\n")
    fs.writeFileSync(path.join(binDir, "gh"), script)
    fs.chmodSync(path.join(binDir, "gh"), 0o755)
    return binDir
  }

  test("ciDownloadArtifact: artifact APK terunduh ke build/, overwrite dijaga", async () => {
    const { root } = ciFixture()
    const binDir = fakeGhDownload(root)
    await withFakeGh(binDir, async () => {
      const r = await ciDownloadArtifact(root, { runId: "42", artifact: "apk-debug", repo: "example/app" })
      assert.equal(r.ok, true, JSON.stringify(r))
      if (r.ok) {
        assert.deepEqual(r.files, ["build/outputs/apk/debug/app-debug.apk"])
        assert.equal(r.dest_dir, "build")
        assert.equal(fs.readFileSync(path.join(root, "build/outputs/apk/debug/app-debug.apk"), "utf8"), "fake-apk-content")
      }
      const again = await ciDownloadArtifact(root, { runId: "42", artifact: "apk-debug", repo: "example/app" })
      assert.equal(again.ok, false)
      if (!again.ok) assert.match(again.error ?? "", /overwrite/)
      const forced = await ciDownloadArtifact(root, { runId: "42", artifact: "apk-debug", repo: "example/app", overwrite: true })
      assert.equal(forced.ok, true, JSON.stringify(forced))
    })
  })

  test("ciDownloadArtifact: artifact tanpa apk dan nama ambigu ditolak dengan daftar jelas", async () => {
    const { root } = ciFixture()
    const binDir = fakeGhDownload(root)
    await withFakeGh(binDir, async () => {
      const noApk = await ciDownloadArtifact(root, { runId: "42", artifact: "logs", repo: "example/app" })
      assert.equal(noApk.ok, false)
      if (!noApk.ok) assert.match(noApk.error ?? "", /tidak memuat file \.apk/)
      const ambiguous = await ciDownloadArtifact(root, { runId: "42", repo: "example/app" })
      assert.equal(ambiguous.ok, false)
      if (!ambiguous.ok) assert.match(ambiguous.error ?? "", /apk-debug/)
      const badRun = await ciDownloadArtifact(root, { runId: "bukan-angka", repo: "example/app" })
      assert.equal(badRun.ok, false)
      if (!badRun.ok) assert.match(badRun.error ?? "", /runId/)
    })
  })

  test("ciFailureDigest: digest {run, job, failed_step, first_error} dari job yang gagal", async () => {
    const { root, sha } = ciFixture()
    const binDir = path.join(root, "fakebin-digest")
    fs.mkdirSync(binDir, { recursive: true })
    const runs = JSON.stringify([
      {
        databaseId: 42,
        status: "completed",
        conclusion: "failure",
        url: "https://github.com/example/app/actions/runs/42",
        headSha: sha,
        headBranch: "main",
        startedAt: "2026-12-15T00:00:00Z",
        updatedAt: "2026-12-15T00:03:00Z",
      },
    ])
    const jobsJson = JSON.stringify({
      url: "https://github.com/example/app/actions/runs/42",
      jobs: [
        { name: "build", conclusion: "failure", steps: [{ name: "Checkout", conclusion: "success" }, { name: "Test", conclusion: "failure" }] },
        { name: "lint", conclusion: "success", steps: [] },
      ],
    })
    const script = [
      "#!/bin/sh",
      'case "$1 $2" in',
      `  "run list") echo '${runs}' ;;`,
      '  "run view")',
      '    case "$4" in',
      `      --json) echo '${jobsJson}' ;;`,
      "      --log-failed) printf 'build\\tTest\\t2026-12-15T00:02:00.0000000Z ##[error]Process completed with exit code 1.\\nbuild\\tTest\\t2026-12-15T00:02:01.0000000Z baris kedua\\n' ;;",
      "    esac",
      "    ;;",
      "esac",
      "exit 0",
      "",
    ].join("\n")
    fs.writeFileSync(path.join(binDir, "gh"), script)
    fs.chmodSync(path.join(binDir, "gh"), 0o755)
    await withFakeGh(binDir, async () => {
      // Path lookup sha+branch (default HEAD + branch aktif).
      const r = await ciFailureDigest(root, {})
      assert.equal(r.ok, true, JSON.stringify(r))
      if (r.ok) {
        assert.equal(r.run, 42)
        assert.deepEqual(r.failures, [
          {
            run: 42,
            url: "https://github.com/example/app/actions/runs/42",
            job: "build",
            failed_step: "Test",
            first_error: "##[error]Process completed with exit code 1.",
          },
        ])
      }
      // Path runId eksplisit: hasil sama tanpa lookup.
      const byId = await ciFailureDigest(root, { runId: "42" })
      assert.equal(byId.ok, true, JSON.stringify(byId))
      if (byId.ok) {
        assert.equal(byId.run, 42)
        assert.equal(byId.failures.length, 1)
        assert.equal(byId.failures[0].failed_step, "Test")
      }
    })
  })

  test("releaseNotesPreview: notes sejak tag sebelumnya, sama dengan badan publish default", async () => {
    const root = tempRoot()
    const run = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" })
    run("init", "-b", "main")
    run("config", "user.email", "test@example.com")
    run("config", "user.name", "Test")
    fs.writeFileSync(path.join(root, "a.txt"), "satu\n")
    run("add", "-A")
    run("commit", "-m", "awal sebelum tag")
    run("tag", "v0.1.0")
    fs.writeFileSync(path.join(root, "b.txt"), "dua\n")
    run("add", "-A")
    run("commit", "-m", "fitur kedua")
    fs.writeFileSync(path.join(root, "c.txt"), "tiga\n")
    run("add", "-A")
    run("commit", "-m", "perbaikan ketiga")
    const withTag = await releaseNotesPreview(root, { tag: "v0.2.0" })
    assert.equal(withTag.tag, "v0.2.0")
    assert.equal(withTag.previous_tag, "v0.1.0")
    assert.equal(withTag.commit_count, 2, JSON.stringify(withTag))
    assert.match(withTag.notes, /fitur kedua/)
    assert.match(withTag.notes, /perbaikan ketiga/)
    assert.ok(!withTag.notes.includes("awal sebelum tag"), withTag.notes)
    const untagged = await releaseNotesPreview(root, {})
    assert.equal(untagged.tag, "(belum ditag)")
    assert.equal(untagged.previous_tag, "v0.1.0")
    assert.equal(untagged.commit_count, 2)
    assert.equal(untagged.notes, withTag.notes)
  })

  test("createTag: dryRun tanpa efek, tag sungguhan ter-push ke bare remote, duplikat & format ditolak", async () => {
    const parent = tempRoot()
    const bare = path.join(parent, "origin.git")
    execFileSync("git", ["init", "--bare", "-b", "main", bare], { stdio: "pipe" })
    const root = path.join(parent, "repo")
    fs.mkdirSync(root)
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe", encoding: "utf8" })
    git("init", "-b", "main")
    git("config", "user.email", "test@example.com")
    git("config", "user.name", "Test")
    git("remote", "add", "origin", bare)
    fs.writeFileSync(path.join(root, "a.txt"), "satu\n")
    git("add", "-A")
    git("commit", "-m", "awal")
    git("push", "origin", "main")

    const dry = await createTag(root, { tag: "v1.0.0", dryRun: true })
    assert.equal(dry.ok, true, JSON.stringify(dry))
    assert.equal(dry.dry_run, true)
    assert.match(dry.commands?.join(" ") ?? "", /git tag -a v1\.0\.0/)
    assert.equal(git("tag", "-l", "v1.0.0").trim(), "")

    const bad = await createTag(root, { tag: "bukan-versi" })
    assert.equal(bad.ok, false)
    assert.match(bad.error ?? "", /tidak valid/)

    const made = await createTag(root, { tag: "1.0.0", message: "rilis perdana" })
    assert.equal(made.ok, true, JSON.stringify(made))
    assert.equal(made.tag, "v1.0.0")
    assert.equal(made.pushed, true)
    const remote = execFileSync("git", ["-C", bare, "tag", "-l"], { encoding: "utf8" })
    assert.match(remote, /v1\.0\.0/)

    const dupe = await createTag(root, { tag: "v1.0.0" })
    assert.equal(dupe.ok, false)
    assert.match(dupe.error ?? "", /sudah ada/)
  })

  test("job_start/job_status: proses detached selesai dan lognya terbaca", async () => {
    const { root } = ciFixture()
    const started = await startBackgroundJob(root, { command: ["node", "-e", "console.log('halo-job')"] })
    assert.equal(started.ok, true, JSON.stringify(started))
    if (!started.ok) return
    assert.match(started.job_id, /^[a-z0-9]+-[a-f0-9]{8}$/)
    let st = await jobStatus(root, { jobId: started.job_id })
    for (let i = 0; i < 50 && st.ok && st.state === "running"; i++) {
      await new Promise((r) => setTimeout(r, 100))
      st = await jobStatus(root, { jobId: started.job_id })
    }
    assert.equal(st.ok, true, JSON.stringify(st))
    if (st.ok) {
      assert.equal(st.state, "done")
      assert.match(st.log_tail, /halo-job/)
    }
  })

  test("job_status: id tak dikenal dan command kosong ditolak jelas", async () => {
    const { root } = ciFixture()
    const missing = await jobStatus(root, { jobId: "zzzz-12345678" })
    assert.equal(missing.ok, false)
    if (!missing.ok) assert.match(missing.error ?? "", /tidak ditemukan/)
    const bad = await startBackgroundJob(root, { command: [] })
    assert.equal(bad.ok, false)
  })

  test("syncLiveClones: clone bersih maju ke HEAD repo, clone kotor dilewati", async () => {
    const { root } = ciFixture()
    const gitRun = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" })
    const cloneDir = path.join(path.dirname(root), `${path.basename(root)}-clone-live`)
    gitRun(root, "clone", "-q", root, cloneDir)
    try {
      fs.appendFileSync(path.join(cloneDir, "README.md"), "kotor\n")
      const dirty = await syncLiveClones(root, { clones: [{ repo: root, dir: cloneDir }] })
      assert.equal(dirty.ok, false, JSON.stringify(dirty))
      assert.match(dirty.results[0]?.error ?? "", /kotor/)
      gitRun(cloneDir, "checkout", "--", ".")
      fs.writeFileSync(path.join(root, "BARU.md"), "commit kedua\n")
      gitRun(root, "add", "-A")
      gitRun(root, "-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "kedua")
      const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim()
      const synced = await syncLiveClones(root, { clones: [{ repo: root, dir: cloneDir }] })
      assert.equal(synced.ok, true, JSON.stringify(synced))
      assert.equal(synced.results[0]?.match, true)
      assert.equal(synced.results[0]?.after, head)
    } finally {
      fs.rmSync(cloneDir, { recursive: true, force: true })
    }
  })
})
