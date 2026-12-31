#!/usr/bin/env node
// Generate docs/tools.md from the registered tool schemas — pola builder
// v0.36.0 / otf / v-tui: output hasil generate dikomit, CI gagal bila drift.
//
// Sumber kebenaran: registrasi tool di src/index.ts (editor.add).
// Plugin dimuat dengan ctx mock (pola yang sama dengan test harness
// test/deployer.test.ts), lalu nama/deskripsi/skema input-output setiap
// tool dirender. Jangan edit docs/tools.md manual — npm run docs:gen.
// Pemeriksaan drift (CI + tes penjaga): npm run docs:check

import * as fs from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import plugin from "../src/index.ts"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const outPath = path.join(root, "docs", "tools.md")
const check = process.argv.includes("--check")

async function loadDefs() {
  const defs = new Map()
  const storageData = new Map()
  let namespace
  const ctx = {
    options: {},
    location: { directory: root, project: { canonical: root } },
    storage: {
      get: async (k) => storageData.get(k),
      set: async (k, v) => {
        storageData.set(k, v)
      },
    },
    session: {
      hook: async () => ({ dispose: async () => {} }),
      prompt: async () => {},
    },
    command: {
      transform: async (cb) => {
        cb({ add: () => {} })
        return { dispose: async () => {} }
      },
    },
    tool: {
      transform: async (cb) => {
        cb({
          namespace: (n) => {
            namespace = n
          },
          add: (tool) => {
            const effective = namespace ? `${namespace.name}_${tool.name}` : tool.name
            defs.set(effective, tool)
          },
        })
        return { dispose: async () => {} }
      },
      hook: async () => ({ dispose: async () => {} }),
    },
  }
  const cleanup = await plugin.setup(ctx)
  if (typeof cleanup === "function") {
    try {
      await cleanup()
    } catch {}
  }
  return defs
}

function cell(s) {
  return String(s ?? "").replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ").trim()
}

function typeLabel(prop) {
  if (!prop || typeof prop !== "object") return "—"
  if (Array.isArray(prop.enum) && prop.enum.length) return prop.enum.map(String).join(" | ")
  const t = prop.type ?? "—"
  if (t === "array" && prop.items?.type) return `${t}<${prop.items.type}>`
  if (t === "object" && prop.additionalProperties) return "object (pola bebas)"
  return String(t)
}

function shortDesc(s) {
  const flat = cell(s)
  const cut = flat.slice(0, 140)
  return flat.length > 140 ? `${cut}…` : flat
}

function render(defs) {
  const names = [...defs.keys()]
  const lines = [
    "# Referensi tool terdaftar (generate)",
    "",
    "> FILE INI DIGENERATE — jangan edit manual.",
    "> Sumber kebenaran: registrasi tool di `src/index.ts` (`editor.add`).",
    "> Regenerasi: `npm run docs:gen`. Pemeriksaan drift di CI: `npm run docs:check`.",
    "",
    `Total tool terdaftar: ${names.length}.`,
    "",
    "## Daftar",
    "",
    "| Tool | Deskripsi |",
    "|---|---|",
  ]
  for (const name of names) {
    lines.push(`| \`${name}\` | ${cell(shortDesc(defs.get(name).description))} |`)
  }
  for (const name of names) {
    const def = defs.get(name)
    lines.push("", `## \`${name}\``, "", cell(def.description) || "_(tanpa deskripsi)_", "")
    const props = def.input?.properties ?? {}
    const required = new Set(Array.isArray(def.input?.required) ? def.input.required : [])
    const propNames = Object.keys(props)
    if (propNames.length) {
      lines.push("Input:", "", "| Nama | Tipe | Wajib | Keterangan |", "|---|---|---|---|")
      for (const p of propNames) {
        const prop = props[p] ?? {}
        lines.push(`| \`${p}\` | ${cell(typeLabel(prop))} | ${required.has(p) ? "ya" : ""} | ${cell(prop.description)} |`)
      }
    } else {
      lines.push("Input: _(tanpa properti)_")
    }
    const outProps = def.output?.properties ? Object.keys(def.output.properties) : []
    lines.push("", outProps.length ? `Output (properti teratas): ${outProps.map((k) => `\`${k}\``).join(", ")}` : "Output: _(bebas)_")
  }
  lines.push("")
  return lines.join("\n")
}

const defs = await loadDefs()
if (!defs.size) {
  console.error("[docs:gen] tidak ada tool terdaftar — setup plugin gagal memuat registrasi")
  process.exit(1)
}
const content = render(defs)
if (check) {
  let current = ""
  try {
    current = fs.readFileSync(outPath, "utf8")
  } catch {}
  if (current !== content) {
    console.error("[docs:check] docs/tools.md drift dari skema terdaftar — jalankan: npm run docs:gen")
    process.exit(1)
  }
  console.log(`[docs:check] docs/tools.md mutakhir (${defs.size} tool)`)
} else {
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, content)
  console.log(`[docs:gen] wrote docs/tools.md (${defs.size} tool)`)
}
