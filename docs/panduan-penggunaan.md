# Panduan Penggunaan Deployer Tools

Dokumentasi lengkap plugin **deployer** untuk OpenCode. Ringkasannya ada
di [README.md](../README.md).

## Mode on/off otomatis

Plugin ini default **on** sebagai plugin, tetapi keenam tool
`deployer_*` **disembunyikan dari request model secara default** —
hook `context` mencabutnya dari daftar tool selama sesi belum dalam
mode rilis, jadi tidak ada beban skema saat coding biasa. Tool muncul
otomatis begitu niat rilis terdeteksi dari pesan user terakhir
(*rilis, deploy, publish, terbitkan, bump versi, push tag,
pre-release*), dan status aktifnya menempel per sesi. Override manual:
slash command **`/deploy-on`** / **`/deploy-off`**, atau opsi config
**`forceOn: true`** untuk selalu menampilkan di proyek tertentu.
`enabled: false` tetap menjadi master switch total.

## Konsep gate publish

Aksi yang keluar ke publik (`deployer_github_release`) digate
opsi `allowPublish` (default `false`):

- Tanpa `allowPublish: true`, `github_release` selalu membalas
  `ok:false` + penjelasan, **termasuk untuk `dryRun`** — tidak ada
  jalan pintas yang melewati gate.
- Dengan `allowPublish: true`, panggilan tetap berbentuk **draft**
  kecuali kamu mengirim `draft: false` secara eksplisit.
- `dryRun: true` mengembalikan rencana (perintah gh yang akan jalan)
  tanpa mengeksekusi apa pun.

Gate ini milik config user (`~/.config/opencode/opencode.json(c)` atau
config proyek), bukan argumen tool — model tidak bisa menyalakannya
sendiri lewat panggilan tool.

## Tool

### `deployer_check_release` `{}` → `{ok, checks, version?}`

Preflight tanpa mengubah apa pun. Pemeriksaan berurutan:

- `git_repo` — root proyek di dalam git repository (gagal di sini
  menghentikan pemeriksaan lain).
- `clean_tree` — `git status --porcelain` kosong.
- `branch` — nama branch saat ini (detached HEAD = warn).
- `version` — sumber versi ditemukan dan konsisten antar-file
  (`package.json`, `package-lock.json`, `pyproject.toml`, `Cargo.toml`).
- `tag` — tag `v<versi>` belum dipakai (sudah ada = fail).
- `remote_origin` — remote `origin` terkonfigurasi.
- `artifacts` — direktori output web (`dist/` dst.) atau APK di
  `build/` sudah ada.
- `gh_cli` — GitHub CLI tersedia di PATH.

`ok` true hanya bila tidak ada pemeriksaan berstatus `fail`
(warn masih boleh lanjut dengan sadar).

### `deployer_version` `{bump?, to?, allowDowngrade?}` → `{ok, version, bump, previous, files}`

Menaikkan versi secara seragam ke semua sumber versi yang ditemukan:
`package.json`, `package-lock.json` (field root + `packages[""]`),
`pyproject.toml` (`[project].version`), `Cargo.toml` (`[package].version`),
dan file versi Go (`internal/version/version.go`, `pkg/version/version.go`,
`version/version.go`, `internal/version.go`, `pkg/version.go`,
`version.go` — pola `Version = "x.y.z"`, karena `go.mod` sendiri tidak
memuat versi proyek).
`bump` salah satu dari `patch` (default) / `minor` / `major`; atau `to`
untuk versi eksplisit `x.y.z` yang harus **lebih tinggi** dari versi
saat ini — versi sama ditolak, dan reset ke versi lebih rendah hanya
diizinkan bila `allowDowngrade: true` dikirim eksplisit (mis. mereset
penomoran proyek ke 0.1.0). Bila tidak ada sumber
versi sama sekali, balasannya `ok:false` jujur. File JSON ditulis
ulang dengan format 2-spasi; perubahan versi saja yang bermakna,
format sisanya dinormalisasi ulang oleh JSON.stringify.

### `deployer_package` `{dir?}` → `{ok, artifact, sha256, files, size_kb}`

Me-zip satu direktori artefak ke `release/<nama>-v<versi>.zip` dalam
proyek (dibuat bila belum ada) dan menghitung SHA256 seluruh file zip.

- Tanpa `dir`: direktori terdeteksi dari kandidat output web yang ada
  (`dist`, `build`, `out`, `.output/public`, `.output`).
- Dengan `dir`: direktori itu di dalam proyek (divalidasi).
- Symlink dilewati; batas 5000 file dan total isi 512 MiB.
- Nama artefak memakai versi terdeteksi, mis. `dist-v1.2.3.zip`;
  tanpa sumber versi memakai akhiran `vlatest`.

Catatan: folder `release/` adalah output deployer — tambahkan ke
`.gitignore` proyekmu bila tidak ingin artefak ikut ter-commit
(repo/plugin ini sendiri sudah mengabaikannya).

### `deployer_github_release` `{tag, title?, notes?, draft?, dryRun?, artifacts?}`

Membuat GitHub release lewat `gh release create` (argv langsung, tanpa
shell):

- Syarat: opsi plugin `allowPublish: true` (lihat Konsep gate), `gh`
  terinstall, tag valid `vX.Y.Z`, dan setiap artefak ada di dalam proyek.
- `draft` default `true`.
- `artifacts` default: semua `release/*.zip`. Kosongkan eksplisit
  dengan memeriksa `dryRun` dulu bila tidak yakin.
- `notes` default digenerate dari daftar commit sejak tag sebelumnya
  (maks. 50 baris); `title` default sama dengan tag.
- Balasan sukses: `{ok, released, draft, tag, url, artifacts}` —
  `released` hanya true bila bukan draft. Kegagalan `gh` dikembalikan
  sebagai pesan ringkas (3 baris terakhir output), bukan log mentah.

### `deployer_smoke` `{url}` → `{ok, url, status, load_ms, checks}`

Memuat URL yang sudah ter-deploy (http/https absolut) dan memeriksa:
status HTTP (2xx–3xx pass, selain itu fail), content-type ada, header
CSP ada (tidak ada = warn), dan judul halaman bisa dibaca dari awal
respons. `load_ms` adalah waktu sampai body awal selesai diterima di
mesin yang sama — indikator hidup/mati dan ringan, bukan audit
performa jaringan.

### `deployer_rollback` `{to?}` → `{ok, current_tag, target_tag, steps, executed}`

Rencana rollback saja — tidak pernah mengeksekusi. Tag live kini
diambil dari `git tag --sort=-v:refname` pertama; target default tag
sebelumnya, atau `to` bila diberikan (harus ada). Langkah yang
dihasilkan: verifikasi artefak target → checkout & build di tag itu →
uji smoke → deploy menggantikan yang live → verifikasi produksi →
jalur kembali bila gagal. `executed` selalu `false`.

### `deployer_sync_deps` `{root?, confirm?}` → `{ok, libraries, outdated, updated, errors, scanned_projects}`

Matriks versi fleet Go lokal: memindai semua `go.mod` di bawah root
sesi (atau `root` khusus di dalamnya), menentukan versi terbaru tiap
library lokal dari tag git-nya (lokal digabung `ls-remote` origin,
termasuk tag berprefix subdirektori seperti `ai/v0.2.0`), lalu
melaporkan setiap require consumer yang lebih tua dari itu sebagai
`outdated`. Tanpa `confirm` tidak ada yang diubah — ini murni
laporan drift antar-repo. Dengan `confirm: true`, require yang
usang dinaikkan via `go mod edit` lalu `go mod tidy` per consumer
yang berubah. Project pensiun yang masih ada di folder induk akan
ikut terlaporkan — pindahkan dari folder induk atau abaikan barisnya.

## Workflow rilis yang disarankan

1. `deployer_check_release` — bereskan semua `fail` dulu (terutama
   pohon kerja kotor dan versi tidak konsisten).
2. `deployer_version` — bump yang benar satu kali di semua manifest.
3. Build seperti biasa (plugin builder: `builder_build_web` /
   `builder_build_apk`), lalu `deployer_package` untuk artefak zip
   (+ SHA256 dicatat di catatan rilis bila perlu).
4. `deployer_github_release` dengan `dryRun: true` — baca rencananya.
5. Panggilan yang sama tanpa `dryRun` → draft terbit. Tinjau draft di
   GitHub, lalu publish manual di web (atau panggil dengan
   `draft: false` bila memang sudah yakin).
6. `deployer_smoke` pada URL produksi; bila merah, `deployer_rollback`
   memberi rencana pemulihan ke tag sebelumnya.

## Konfigurasi

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/home/kamu/deployer",
      "options": { "enabled": true, "allowPublish": false }
    }
  ]
}
```

| Opsi | Default | Keterangan |
|---|---|---|
| `enabled` | `true` | `false` = plugin tidak mendaftar tool/command/hook sama sekali |
| `allowPublish` | `false` | `true` = `github_release` boleh menjalankan `gh` (tetap draft kecuali `draft:false`) |
| `forceOn` | `false` | `true` = tool selalu tampil tanpa deteksi niat (untuk config proyek khusus rilis) |

Atau pakai installer (folder plugins global terdeteksi otomatis):

```bash
curl -fsSL https://raw.githubusercontent.com/MinatoAka/deployer/main/install.sh | sh
```

Untuk publish, tambahkan entri plugin di atas dengan
`"allowPublish": true` (di config global agar berlaku semua proyek,
atau di `opencode.json` proyek rilisnya saja). Prasyarat runtime:
`git` selalu; `gh` yang sudah login hanya untuk `github_release`.
