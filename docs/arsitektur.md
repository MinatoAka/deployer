# Arsitektur Plugin Deployer

## Peta modul

```
src/
  index.ts     Registrasi plugin V2, 14 tool deployer_*, gate allowPublish
  release.ts   runCapture (spawn argv), git checks, versi, ZIP+SHA256,
               gh release, smoke URL, rollback plan
  database.ts  Inspeksi + backup SQLite via node:sqlite, status migrasi
  http.ts      Fetch dengan timeout + AbortSignal bersama
test/
  deployer.test.ts  Pure logic + wiring + git fixture + server lokal
```

Plugin memakai API server V2 dari `@opencode/plugin`
(`Plugin.define`, `ctx.tool.transform`, `ctx.location`). Root proyek
diambil dari `ctx.location.project.canonical`, fallback
`ctx.location.directory`, lalu `process.cwd()`. Tool didaftarkan di
namespace `deployer` sehingga nama efektifnya `deployer_check_release`,
`deployer_version`, dst. (di Code Mode: `tools.deployer.*`).

## Visibilitas otomatis (auto on/off)

Sama seperti reviewer, tool `deployer_*` terdaftar selalu tetapi hook
`context` menghapusnya dari `event.tools` pada setiap request agent
loop kecuali sesi sedang aktif: `forceOn` dari opsi, status aktif per
sesi (memori + storage plugin, kunci `active:<sessionID>`), atau
deteksi niat rilis pada pesan user terakhir
(`detectDeployIntent`). Hasil positif menempel per sesi; slash command
`/deploy-on` / `/deploy-off` menulis status yang sama lewat
`ctx.session.prompt`. Yang tidak ada di snapshot request tidak
dikirim sebagai skema ke model — nol beban token saat coding biasa,
tanpa perlu mengubah config.

## Gate publish dua lapis

Keputusan keamanan utama plugin ini ada di `src/index.ts`:

1. **Gate config** — `github_release` memeriksa
   `options.allowPublish === true` sebelum apa pun, termasuk sebelum
   jalur `dryRun`. Opsi berasal dari config file user, bukan argumen
   tool, jadi model tidak bisa menyalakannya lewat panggilan tool.
2. **Gate bentuk** — default `draft: true`. Publish publik menuntut
   `draft: false` eksplisit pada panggilan itu.

Tool lain sengaja tidak digate: semuanya baca-saja atau efek lokal yang
reversible (bump versi = edit file proyek, package = tulis zip ke
folder `release/`). `rollback` tidak mengeksekusi apa pun sama sekali.

## Eksekusi perintah eksternal

Semua perintah (`git`, `gh`) dijalankan sebagai argv langsung lewat
`child_process.spawn` tanpa shell — tidak ada injeksi dari nilai
argumen (tag, judul, notes, path artefak) ke shell. `runCapture`
mengumpulkan output dengan `StringDecoder` (aman untuk karakter
multi-byte yang terpotong antar-chunk), membatasi buffer, mendukung
timeout dengan SIGTERM lalu SIGKILL, dan meneruskan `AbortSignal`
dari pemanggilan tool. Artefak untuk `gh release create` divalidasi
berada di dalam proyek (termasuk cek symlink pada leluhur terdekat
yang ada) sebelum diserahkan ke `gh`.

## Versi & packaging

- Sumber versi dideteksi dari yang ada: `package.json`,
  `package-lock.json` (versi root), `pyproject.toml` (`[project]`),
  file versi Go (`internal/version/version.go` dan kandidat umumnya — pola `Version = "x.y.z"`),
  `Cargo.toml` (`[package]`). Bump menulis target yang sama ke semua
  sumber yang ditemukan dan melaporkan `previous` per file.
  Pembandingan versi adalah core numerik `x.y.z` (suffix pra-rilis
  hanya diterima pada input `to`; target harus lebih tinggi kecuali
  reset eksplisit dengan `allowDowngrade: true`).
- `syncDeps` memindai semua `go.mod` di bawah root (kedalaman 3),
  memasangkan modul library lokal dengan tag git terbarunya —
  tag lokal digabung hasil `git ls-remote --tags origin` agar clone
  yang tertinggal tag tetap akurat, termasuk tag berprefix
  subdirektori (`ai/vX`, `browser/vX`) yang prefix-nya diambil dari
  `git rev-parse --show-prefix` (kebal perbedaan representasi path
  bind-mount Termux `/root` vs path host). Confirm mode menjalankan
  `go mod edit -require=...` lalu `go mod tidy` per consumer yang
  berubah; kegagalan per consumer dilaporkan, bukan menggagalkan
  laporan keseluruhan.
- Packaging menulis ZIP sendiri (tanpa dependensi): CRC32 per file,
  deflate via `node:zlib`, header lokal + central directory + EOCD
  klasik (tanpa Zip64 — artefak >4GB ditolak oleh batas total isi
  512 MiB sebelum itu tercapai). SHA256 dihitung dari byte zip final.

## Keputusan desain

- **Terpisah dari builder.** Builder berhenti di "artefak terbukti
  bisa dibuat"; deployer mulai dari "artefak itu dikirim dan
  terbukti live". Keduanya diikat konvensi path yang sama
  (`dist/`, `build/**/*.apk`, folder `release/`), bukan kode bersama —
  yang dibagi hanya filosofinya: tool kecil deterministik,
  `{ok, ...}`, dry-run/draft untuk aksi eksternal.
- **Default on, publish off.** Berbeda dengan writer (default off
  total), deployer sengaja default on agar alur rilis yang sering
  dipakai saat coding tidak butuh langkah aktivasi — proteksinya
  dipasang tepat di aksi yang irreversibel.
- **Tanpa dependensi runtime** selain `@opencode/plugin`. `git` dan
  `gh` adalah prasyarat eksternal yang dicek keberadaannya,
  bukan library yang ditanam.

## Batasan yang disadari

- `check_release` adalah heuristik preflight (status git, konsistensi
  versi tekstual, keberadaan artefak) — bukan pengganti CI/test suite
  proyek. Lolos darinya tidak menjamin rilis benar.
- Deteksi versi mengasumsikan satu versi per file utama
  (package.json pertama, seksi `[project]`/`[package]` pertama).
  Workspace monorepo dengan banyak paket perlu penanganan manual.
- ZIP packaging tidak mendukung Zip64 dan membatasi total isi
  512 MiB / 5000 file.
- `smoke` mengukur dari mesin yang menjalankan OpenCode — bukan
  pengukuran jaringan pengguna akhir.
- Rollback hanya rencana: langkah deploy aktualnya tetap manual atau
  lewat pipeline proyekmu di luar plugin ini.

## Kontrak urutan hook antar-plugin

Plugin-plugin di ekosistem ini tidak berkomunikasi langsung (tidak ada
RPC/event bus antar-plugin). Integrasinya lewat urutan hook OpenCode
yang harus dipertahankan:

1. **Memory** (`session.hook("context")`) — pertama: prune ringkasan
   compaction → auto-recall (suntik `event.system`) → gating tool
   `memory_*` → ukur budget (dengan cache sidik jari per sesi).
2. **Reviewer, deployer, builder, writer** (`session.hook("context")`) —
   deteksi niat dari teks user terakhir, lalu hapus tool berawalnya
   sendiri dari `event.tools`. Prefix (`reviewer_`, `deployer_`,
   `builder_`, `writer_`) saling disjoint, jadi urutan di antara
   keempatnya bebas. Writer hanya terdaftar bila `enabled: true`;
   `forceOn: true` membuat tool-nya selalu tampil.
3. **OTF** (`tool.hook("execute.after")`) — terakhir: kompresi output
   tool sesudah semua plugin lain selesai membaca hasil mentah. Builder
   juga membaca output shell mentah di `execute.after` untuk
   `builder_get_errors`; mode safe OTF mempertahankan baris error, jadi
   pembacaan itu tetap bekerja meski OTF berjalan duluan.

Helper `extractLatestUserText`/`collectText` adalah satu-satunya kode
yang disalin antar-plugin (memory, reviewer, deployer, builder, writer)
sebagai `src/context-text.ts` yang identik dan di-hash oleh test tiap
repo — ubah hanya lewat kelima repo sekaligus.

Mengubah urutan di atas memerlukan pembaruan kontrak ini di keenam repo
(otf, memory, reviewer, deployer, builder, writer).
