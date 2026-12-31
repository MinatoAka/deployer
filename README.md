# Deployer — OpenCode Deployer Tools

[![CI](https://github.com/MinatoAka/deployer/actions/workflows/ci.yml/badge.svg)](https://github.com/MinatoAka/deployer/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/MinatoAka/deployer)](LICENSE)
[![Version](https://img.shields.io/badge/dynamic/json?label=version&prefix=v&query=%24.version&url=https%3A%2F%2Fraw.githubusercontent.com%2FMinatoAka%2Fdeployer%2Fmain%2Fpackage.json)](package.json)
[![OpenCode Plugin](https://img.shields.io/badge/OpenCode-plugin%20server-blueviolet)](https://opencode.ai/docs/build/plugins)
[![Node.js](https://img.shields.io/badge/dynamic/json?label=node&color=brightgreen&query=%24.engines.node&url=https%3A%2F%2Fraw.githubusercontent.com%2FMinatoAka%2Fdeployer%2Fmain%2Fpackage.json)](package.json)
![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20Termux-lightgrey)
[![Support via Saweria](https://img.shields.io/badge/Support-Saweria-orange)](https://saweria.co/AKaAturDompet)

> **English summary:** Release tools for OpenCode: readiness checks, version
> bumps, artifact packaging with SHA256, gated GitHub releases (draft
> first), CI race/status helpers, smoke tests, rollback plans, and SQLite
> maintenance (status + verified backups). Tools stay hidden until release
> intent is detected. Full documentation below is in Bahasa Indonesia.

Plugin server OpenCode (V2) untuk tahap terakhir dari "build berhasil"
menjadi "rilis benar-benar keluar": cek kesiapan rilis, bump versi
konsisten, paket artefak + SHA256, GitHub release (draft dulu, digate
config), smoke test URL ter-deploy, dan rencana rollback. Pasangannya di
sisi produksi artefak adalah plugin **builder**
(`github.com/MinatoAka/builder`).

## Fitur

| Tool | Fungsi singkat |
|---|---|
| `deployer_check_release` | Preflight tanpa mengubah apa pun: git repo, pohon kerja bersih, branch, konsistensi versi antar-manifest, tag belum dipakai, remote, artefak, gh. |
| `deployer_version` | Bump patch/minor/major atau versi eksplisit, diterapkan seragam ke `package.json`, `package-lock.json`, `pyproject.toml`, `Cargo.toml`, dan file versi Go. |
| `deployer_sync_deps` | Matriks versi fleet Go lokal: bandingkan tag terbaru tiap library lokal dengan `go.mod` semua consumer di folder induk, laporkan drift, naikkan require hanya dengan `confirm: true`. |
| `deployer_package` | Rebuild proyek dulu (npm/pnpm/yarn/bun/Go terdeteksi otomatis), lalu zip direktori output (`dist/` dst.) ke `release/<nama>-v<versi>.zip` + SHA256. Artefak yang lebih tua dari file versi ditolak. |
| `deployer_github_release` | Buat GitHub release via `gh` — **digate `allowPublish`**, draft secara default, `dryRun` untuk rencana saja. |
| `deployer_smoke` | Verifikasi URL yang sudah ter-deploy: status HTTP, content-type, CSP, judul halaman, waktu muat. |
| `deployer_ci_race` | Dispatch workflow race test di GitHub dan tunggu hasilnya — jalur race detector dari mesin yang tidak mendukungnya lokal (VA 39-bit). |
| `deployer_ci_status` / `deployer_ci_wait` | Status / tunggu-sampai-selesai run CI untuk sha+branch di luar jalur rilis, dengan timeout berstatus parsial yang jelas. |
| `deployer_ci_download_artifact` | Unduh satu artifact run CI (wajib berisi `.apk`) ke `build/` (default) — melengkapi alur CI-build → audit lokal `builder_apk_studio {build:false}` tanpa build APK lokal; file yang sudah ada hanya ditimpa dengan `overwrite:true`. |
| `deployer_ci_failure_digest` | Ringkas kegagalan run CI menjadi digest terstruktur per job gagal `{run, job, failed_step, first_error}` (baris error pertama, dibatasi 500 char) — pengganti menempel log mentah `gh run view --log-failed` ke konteks. |
| `deployer_release_notes_preview` | Pratinjau persis badan release notes yang akan diterbitkan deployer (daftar commit sejak tag sebelumnya, sama dengan `defaultReleaseNotes` jalur publish) beserta tag referensi dan jumlah commit — periksa/edit dulu sebelum publish, bukan sesudahnya. Read-only. |
| `deployer_tag` | Buat annotated tag di HEAD dan push ke origin — padanan resmi `git tag -a` + push manual (tag yang sudah ada lokal/remote ditolak tanpa force; format `vX.Y.Z` divalidasi; digate `allowPublish`, `dryRun` untuk rencana perintah). Menerima `directory` repo target opsional (absolut/relatif thd root sesi) untuk sesi workspace multi-repo — berlaku juga di `github_release`, `ci_status`/`ci_wait`/`ci_failure_digest`/`ci_race`, dan `release_notes_preview`. |
| `deployer_job_start` / `deployer_job_status` | Jalankan perintah argv terlepas (detached, tanpa shell) dengan output ke `.deployer-jobs/<job_id>.log`, lalu laporkan status + ekor lognya — pola suite/build panjang yang tahan restart; tidak ada yang dieksekusi otomatis dari hasil job. |
| `deployer_sync_clones` | Majukan clone live plugin ke HEAD repo pasangannya (`git pull --ff-only`, hanya clone bersih) dan verifikasi hash-nya sama per pasangan; clone kotor/bukan repo dilewati dengan error jelas, tidak pernah force-reset. |
| `deployer_release` | Rilis penuh one-shot dengan gate berurutan: check → push+tag → package lokal paralel dengan CI main → join → publish → verifikasi aset (nama + SHA256 `digest` GitHub vs artefak lokal + ukuran) → CI tag. Digate `allowPublish`, `dryRun` untuk rencana. |
| `deployer_rollback` | Rencana rollback ke tag sebelumnya — langkah konkret, tidak pernah dieksekusi diam-diam. |
| `deployer_database_status` | Inspeksi SQLite proyek tanpa mengubah apa pun: quick_check, journal mode, jumlah baris per tabel, migrasi applied vs pending (dari tabel tracking), statement destruktif di migrasi pending. |
| `deployer_database_backup` | Backup konsisten satu file database via `VACUUM INTO` (aman untuk WAL hidup), diverifikasi `quick_check`, menolak menimpa. |
| `deployer_log_prune` | Pangkas `opencode.log` core yang menumpuk tanpa rotasi bila melewati `maxBytes` (default 10 MB), menyisakan `keepBytes` ekor terbaru (default 2 MB) — in-place, inode sama, server hidup tidak perlu restart; `dryRun` untuk laporan saja. Dengan opsi `logPruneMaxBytes` > 0, prune ini berjalan otomatis sekali saat plugin dimuat. |
| `deployer_storage_status` | Doctor storage read-only: rincian byte `~/.cache`, `~/.npm`, data opencode, sisa home, dan prefix Termux dengan entri terbesarnya — tidak mengikuti symlink/bind-mount (rootfs proot hanya subdir containernya sendiri yang diukur). Pemindaian dibatasi anggaran total (250 ribu file / 10 dtk per panggilan); bila tercapai hasilnya `truncated=true` dan bersifat parsial, bukan hang. |
| `deployer_cache_prune` | Bersihkan direktori cache allowlist (default go-build, npm, pip; opsional opencode-cache, gem, proot-tmp) dan laporkan byte yang dibebaskan. Tanpa `confirm: true` hanya laporan; target symlink / di luar area aman ditolak. |
| `deployer_receipts` | Jejak keputusan aksi yang benar-benar dieksekusi (cache prune terkonfirmasi, log prune nyata, database backup): timestamp + detail per aksi, maks. 100 entri terakhir. Dry-run tidak pernah tercatat. |

Desain gate-nya disengaja berlapis: plugin ini **default on**, tetapi
tool `deployer_*` **tersembunyi otomatis** dari request model sampai
niat rilis terdeteksi dari pesanmu (*rilis, deploy, publish, bump
versi*…) atau kamu memanggil **`/deploy-on`** — nol beban skema saat
coding biasa, sama seperti mode reviewer. Aksi publish keluar
(`github_release`) selain itu digate `"allowPublish": true` dan
tetap berbentuk draft kecuali kamu meminta `draft: false` eksplisit.

## Struktur

```
deployer/
├── .github/workflows/ci.yml   CI: test + typecheck
├── docs/                      Dokumentasi lengkap (lihat bawah)
├── src/
│   ├── index.ts               Registrasi plugin, 25 tool deployer_*
│   ├── release.ts             Git/versi/packaging ZIP+SHA256/gh release/smoke/rollback
│   ├── database.ts            Inspeksi + backup SQLite (node:sqlite), status migrasi
│   ├── log-prune.ts           Prune opencode.log in-place (ambang + ekor terbaru)
│   ├── storage.ts             Doctor storage (tanpa ikut symlink/bind) + prune cache allowlist
│   └── http.ts                Fetch dengan timeout bersama
├── test/deployer.test.ts      76 test (pure logic + wiring + hook auto on/off + git/release fixture + fleet sync + ci race + rebuild package + orkestrasi rilis paralel + ciStatus/ciWait short-SHA/git-lock + database status/backup + log prune + storage/cache + storage budget + receipts + doctor + asset digest + directory target multi-repo + docs drift guard)
├── docs/tools.md              Referensi tool terdaftar (generate dari skema; npm run docs:gen)
├── install.sh                 Installer curl | sh
├── package.json
└── README.md                  File ini
```

## Instalasi

```bash
curl -fsSL https://raw.githubusercontent.com/MinatoAka/deployer/main/install.sh | sh
```

Installer men-clone ke `~/.config/opencode/plugins/deployer` (otomatis
ditemukan OpenCode, tanpa `npm install`), lalu verifikasi dengan
`opencode plugin list` → harus ada baris `deployer`. Untuk membuka
publish sungguhan, tambahkan opsi `allowPublish: true` pada entri
plugin-nya di config (detail di
[docs/panduan-penggunaan.md](docs/panduan-penggunaan.md)). Prasyarat
`github_release`: GitHub CLI (`gh`) yang sudah login.

## Dokumentasi

Detail lengkap ada di folder [`docs/`](docs/) — README ini sengaja hanya
ringkasan. Isinya:

- [Panduan Penggunaan](docs/panduan-penggunaan.md) — detail tiap tool, contoh input/output, workflow rilis, konfigurasi & gate publish
- [Arsitektur](docs/arsitektur.md) — peta modul, keputusan gate dua lapis, batasan
- [Troubleshooting](docs/troubleshooting.md) — gejala umum dan perbaikan
- [Hasil Test & Verifikasi](docs/hasil-test.md) — bukti test dan smoke test

Lisensi: MIT ([LICENSE](LICENSE)); lisensi tambahan MITNC (MIT + No Claude) di [LICENSE-MITNC](LICENSE-MITNC).
