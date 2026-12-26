# Panduan Penggunaan Deployer Tools

Dokumentasi lengkap plugin **deployer** untuk OpenCode. Ringkasannya ada
di [README.md](../README.md).

## Mode on/off otomatis

Plugin ini default **on** sebagai plugin, tetapi ketiga belas tool
`deployer_*` **disembunyikan dari request model secara default** —
hook `context` mencabutnya dari daftar tool selama sesi belum dalam
mode rilis, jadi tidak ada beban skema saat coding biasa. Tool muncul
otomatis begitu niat rilis terdeteksi dari pesan user terakhir
(*rilis, deploy, publish, terbitkan, bump versi, push tag,
pre-release*, serta *database/sqlite/migrasi/backup db* untuk tool
database), dan status aktifnya menempel per sesi. Override manual:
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

### `deployer_database_status` `{db?}` → `{ok, databases, migrations, summary}`

Inspeksi SQLite tanpa mengubah apa pun (node:sqlite bawaan):
`quick_check`, journal mode, ukuran halaman/freelist, jumlah baris
per tabel (maks. 50 tabel), dan daftar versi dari tabel tracking
(`schema_migrations`/`_migrations`/`migrations`/`schema_version`)
bila ada. File `.sql` di direktori `migrations`/`schema` dilaporkan
sebagai applied/pending terhadap tracking itu, dan statement
destruktif (DROP/TRUNCATE/DELETE/UPDATE tanpa WHERE, ALTER DROP)
di migrasi pending ditandai. Dengan `db`, hanya satu file itu yang
diperiksa.

### `deployer_database_backup` `{db}` → `{ok, backup_path, bytes, quick_check}`

Backup konsisten via `VACUUM INTO` ke file bernama
`<nama>-backup-<timestamp>.db` di direktori yang sama — aman
dijalankan saat database WAL sedang hidup, menolak menimpa file
yang sudah ada, lalu memverifikasi salinannya dengan `quick_check`.
Jalankan ini sebelum migrasi manual/CI mengubah skema; migrasi
sendiri tetap dijalankan pipeline proyekmu, bukan tool ini.

**Kontrak**:
- *requires* (`database_status`): `db` bila diberikan berada di
  dalam proyek; tanpanya, maks. 20 file `.db/.sqlite/.sqlite3`
  hasil penelusuran yang diperiksa.
- *requires* (`database_backup`): `db` ada di dalam proyek dan
  dapat dibuka `node:sqlite`.
- *ensures* (`database_backup`): salinan baru tidak menimpa apa
  pun, terverifikasi `quick_check` sebelum `ok: true` dilaporkan,
  dan data sumber tidak diubah oleh `VACUUM INTO`.

**Asumsi & lubang yang diketahui**:
- Dipercaya: file database lokal dan driver `node:sqlite` bawaan.
- Status migrasi hanya sebaik tabel tracking-nya: tanpa tabel
  tracking, semua file migrasi dilaporkan pending apa adanya.
- `quick_check` bukan `integrity_check` penuh — kerusakan di luar
  jangkauannya bisa lolos.
- Tool ini tidak menjalankan migrasi dan tidak membuktikan isi
  database benar sesudah migrasi manual; backup adalah jaring
  pengamannya, bukan bukti kebenaran.

### `deployer_log_prune` `{path?, maxBytes?, keepBytes?, dryRun?}` → `{ok, path, pruned, bytes_before, bytes_after, freed_bytes}`

Pangkas `opencode.log` (`~/.local/share/opencode/log/opencode.log`,
atau `$XDG_DATA_HOME/opencode/log/opencode.log`) yang tidak pernah
di-rotasi core: bila ukurannya melewati `maxBytes` (default 10 MB),
file ditulis ulang **di tempat** (inode sama — fd server yang hidup
tidak putus, tidak perlu restart) menyisakan `keepBytes` ekor terbaru
(default 2 MB) yang dirapikan ke awal baris berikutnya. `dryRun: true`
hanya melaporkan berapa byte yang akan dibebaskan. Path harus file
`.log` di dalam home/tmpdir. Opsi plugin `logPruneMaxBytes` (>0 byte)
menjalankan prune yang sama otomatis sekali tiap plugin dimuat dengan
ambang tersebut; `0` (default) mematikan auto-prune dan tool manual
tetap bisa dipanggil kapan pun.

### `deployer_storage_status` `{}` → `{ok, targets, total_bytes, note}`

Doctor storage read-only: rincian byte `~/.cache`, `~/.npm`, data
opencode, sisa home, dan prefix Termux dengan entri terbesar
masing-masing. Symlink dan bind-mount tidak diikuti: rootfs
proot-distro hanya mengukur subdirektori containernya sendiri
(`usr`, `var`, `root`, `home`, `tmp`, `opt`, `etc`) — bind ke
`/data` Android di dalamnya sengaja dilewati agar tidak terbaca
sebagai konsumsi container.

### `deployer_cache_prune` `{confirm?, targets?}` → `{ok, confirm, targets, freed_bytes}`

Membersihkan isi direktori cache allowlist (default: `go-build`,
`npm`, `pip`; opsional `opencode-cache`, `opencode-npm`, `gem`,
`proot-tmp`) dan melaporkan byte yang dibebaskan per target.
`opencode-npm` hanya menyentuh cache unduhan paket npm milik
OpenCode (`~/.cache/opencode/npm`) — tidak pernah `bin/` yang berisi
biner aktif core; `opencode-cache` sebaliknya membersihkan seluruh
`~/.cache/opencode` termasuk `bin/`, jadi hanya aman dipakai saat
server tidak sedang berjalan. Tanpa `confirm: true` hanya laporan
(`freed_bytes` = yang akan dibebaskan). Target yang berupa symlink
atau di luar home/prefix ditolak; file di luar allowlist tidak
disentuh.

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

### `deployer_package` `{dir?, rebuild?, command?}` → `{ok, artifact, sha256, files, size_kb, rebuilt, warnings}`

Menjalankan build proyek DULU (default), lalu me-zip satu direktori
artefak ke `release/<nama>-v<versi>.zip` dalam proyek dan menghitung
SHA256 seluruh file zip. Zip tanpa build ulang pernah menghasilkan
rilis berisi biner versi sebelumnya secara diam-diam (kasus nyata
ChronosPrem v0.5.0: nama zip 0.5.0, isi masih 0.4.0) — itu sebabnya
build kini bagian dari package, bukan langkah terpisah yang mudah
dilupakan.

- `rebuild` default `true`. Perintah build terdeteksi otomatis:
  JS/TS dari lockfile + `scripts.build` (pnpm/yarn/bun/npm), Go dari
  satu-satunya `cmd/<nama>/main.go` →
  `go build -o <out>/<nama> ./cmd/<nama>` (atau `main.go` di root).
  Untuk Go, build native selalu diikuti cross-compile statis
  (`CGO_ENABLED=0`) ke `android/arm64` dan `linux/amd64` (suffix
  `-android-arm64` / `-linux-amd64` di nama file) agar satu paket
  rilis bisa jalan di Termux/Android maupun server Linux —
  atur lewat `targets` (`["native"]`, `["linux/amd64"]`, dst.).
  Proyek yang bergantung CGO lintas platform akan gagal di
  cross-compile; untuk itu pakai `targets: ["native"]` atau
  `command` eksplisit. `command` (argv eksplisit) mengoverride
  deteksi — wajib untuk proyek Go multi-binary.
  `rebuild: false` men-zip apa adanya dengan warning. Build yang
  gagal menggagalkan package (zip tidak dibuat).
- Tanpa `dir`: direktori terdeteksi dari kandidat output web yang ada
  (`dist`, `build`, `out`, `.output/public`, `.output`).
- Dengan `dir`: direktori itu di dalam proyek (divalidasi).
- Symlink dilewati; batas 5000 file dan total isi 512 MiB.
- Nama artefak memakai versi terdeteksi, mis. `dist-v1.2.3.zip`;
  tanpa sumber versi memakai akhiran `vlatest`.
- Gate staleness: artefak yang mtime-nya lebih tua dari file versi
  (mis. `internal/version/version.go`) DITOLAK dengan pesan build
  dulu — jaring pengaman terakhir bila build dilewati/digagalkan.
- Bila string versi proyek tidak ditemukan di isi paket, balasannya
  membawa warning untuk verifikasi manual (mis. jalankan biner
  `--version` dari dalam zip). Warning, bukan kegagalan: paket web
  statis memang tidak selalu memuat string versi.

Catatan: folder `release/` adalah output deployer — tambahkan ke
`.gitignore` proyekmu bila tidak ingin artefak ikut ter-commit
(repo/plugin ini sendiri sudah mengabaikannya).

### `deployer_github_release` `{tag, title?, notes?, draft?, dryRun?, artifacts?}`

Membuat GitHub release lewat `gh release create` (argv langsung, tanpa
shell):

- Syarat: opsi plugin `allowPublish: true` (lihat Konsep gate), `gh`
  terinstall, tag valid `vX.Y.Z`, dan setiap artefak ada di dalam proyek.
- `draft` default `true`.
- `artifacts` eksplisit dipakai persis apa adanya. Tanpa `artifacts`,
  default-nya HANYA zip yang cocok dengan tag ini
  (`release/*-<versi>.zip`) — bukan seluruh isi folder `release/`,
  yang menumpuk zip versi lama.
- Tag harus sudah ada di remote origin sebelum release dibuat
  (`git push origin <tag>` dulu). `gh release create --draft` untuk
  tag yang belum ter-push menghasilkan draft yatim `untagged-…` di
  GitHub; tool ini menolak dengan pesan yang menjelaskan itu.
- Bila draft untuk tag ini sudah ada, panggilan berikutnya
  mempromosikan draft yang sama (arsip diunggah ulang dengan
  `--clobber`, lalu `--draft=false` bila `draft: false`) — bukan
  membuat release kedua di sampingnya.
- `notes` default digenerate dari daftar commit sejak tag sebelumnya
  (maks. 50 baris); `title` default sama dengan tag.
- Saat mempromosikan draft, `url` yang dikembalikan adalah URL publik
  pasca-publish yang diambil ulang dari GitHub — bukan URL draft
  pra-publish yang bisa berbentuk `untagged-…`.
- Balasan sukses: `{ok, released, draft, tag, url, artifacts}` —
  `released` hanya true bila bukan draft. Kegagalan `gh` dikembalikan
  sebagai pesan ringkas (3 baris terakhir output), bukan log mentah.

### `deployer_release` `{tag?, title?, notes?, draft?, dir?, command?, targets?, waitCi?, ciTimeoutMs?, dryRun?}` → `{ok, stage, tag, url, artifact, sha256, ci_main, ci_tag, warnings}`

Rilis penuh satu panggilan dengan gate berurutan, untuk rilis yang
kalau dikerjakan manual adalah sekitar sembilan langkah:

1. `check_release` harus pass (tree bersih, versi konsisten, tag
   belum ada, dst.) — gagal di sini menghentikan semuanya.
2. Push branch aktif + push tag (tag anotasi dibuat bila belum ada;
   tag yang sudah ada di commit lain ditolak).
3. Secara paralel: rebuild + package lokal di mesin ini (string
   versi wajib ditemukan di isi paket untuk proyek Go — gate, bukan
   sekadar warning) sementara CI branch berjalan di server; lalu
   join — keduanya harus hijau/lulus sebelum publish. Waktu tunggu
   CI tidak lagi mati menunggu package lokal selesai.
   (`waitCi: false` melewati kedua penungguan CI.)
5. Publish dengan artefak hasil package **ini saja** — tunduk pada
   gate `allowPublish` yang sama seperti `github_release`
   (`dryRun` selalu boleh), draft secara default.
6. Verifikasi daftar aset release hanya berisi artefak rilis ini;
   draft yatim (`untagged-…`) yang masih ada dilaporkan sebagai
   warning.
7. Tunggu run CI tag untuk commit yang sama sampai hijau.

Hasilnya satu ringkasan: `stage` terakhir/gagal (`package`, `push`,
`ci_main`, `publish`, `verify_assets`, `ci_tag`, `done`), URL
rilis, artefak + SHA256, dan status kedua CI. Kegagalan setelah
publish (mis. CI tag merah) tetap melaporkan URL rilis apa adanya.
Bump versi + commit tetap langkah pemanggil sebelum memanggil tool
ini (check_release menuntut tree bersih). `dryRun: true`
mengembalikan rencana tahap tanpa mengeksekusi apa pun.

### `deployer_ci_race` `{workflow?, branch?, wait?, timeoutMs?}` → `{ok, workflow, ref, run_id, url, status, conclusion, warnings, errors}`

Jalur race detector dari mesin yang tidak mendukungnya secara lokal
(mis. kernel VA 39-bit Termux/Android: TSan berhenti di
`unsupported VMA range`). Tool ini me-dispatch workflow race repo di
GitHub lewat `gh workflow run`, menunggu run baru selesai
(`wait: false` untuk dispatch saja), dan melaporkan conclusion-nya
plus baris `DATA RACE`/`FAIL` dari log gagal bila ada. Workflow
dipilih dari nama/path yang mengandung `race`, atau tentukan lewat
input `workflow`; bila tidak ada, errornya mendaftar workflow yang
tersedia dan menyarankan menambahkan `.github/workflows/race.yml`
dengan job `go test -race`. Branch default adalah branch aktif, dan
commit lokal yang belum ter-push dilaporkan sebagai warning karena
workflow berjalan dari ref remote.

### `deployer_ci_status` `{sha?, branch?}` → `{ok, found, sha, branch, run_id?, status?, conclusion?, url?, duration_ms?}`

Status run CI terakhir untuk satu commit+branch (default: HEAD +
branch aktif; `branch` boleh nama tag untuk run tag), read-only
satu panggilan — untuk mengintip CI push fitur biasa tanpa loop
shell `gh run watch` manual. `found: false` berarti belum ada run
untuk kombinasi itu. Input `sha` boleh berupa prefix pendek
(7–39 karakter): ia diresolve dulu ke full SHA dari commit lokal,
fallback ke prefix `headSha` run CI di branch itu; prefix yang tak
dikenal adalah error cepat (<1 interval polling), bukan bahan
polling sampai timeout.

### `deployer_ci_wait` `{sha?, branch?, timeoutMs?}` → `{ok, state, sha, branch, waited_ms, run_id?, status?, conclusion?, url?, duration_ms?, error?}`

Versi memblokirnya: polling sampai run selesai (default timeout
600 detik) lalu mengembalikan hasil akhir terstruktur — run id,
conclusion, durasi run, URL. Timeout menghasilkan status parsial
yang jelas: `state: "timeout"` beserta run terakhir yang terlihat,
atau `"not_found"` bila run tak kunjung muncul — tidak pernah
menggantung tanpa jawaban. Satu panggilan ini menggantikan loop
shell polling manual agen untuk push biasa. Penungguan di dalam
`deployer_release` memakai mesin yang sama.

### `deployer_ci_download_artifact` `{runId, artifact?, repo?, destDir?, overwrite?, timeoutMs?}` → `{ok, run_id, repo, artifact, dest_dir, files, bytes}`

Penutup alur CI-build → audit lokal: unduh satu artifact dari run CI
(wajib berisi minimal satu `.apk`; nama wajib dipilih bila run punya
lebih dari satu artifact aktif) dan salin APK-nya ke folder proyek
(default `build/`, harus di dalam proyek) — di situlah
`builder_apk_studio {build: false}` akan menemukannya untuk audit
statis/keamanan, scan slop sumber, dan gerbang `failOnSlop`, tanpa
pernah membangun APK di mesin ini. File yang sudah ada hanya
ditimpanya bila `overwrite: true` (semua target dicek dulu sebelum
ada yang disalin); artifact tanpa `.apk` ditolak dengan daftar nama
artifact yang tersedia. Tidak ada apa pun dari artifact yang
dieksekusi — keputusan audit dan perbaikan tetap di pemanggil.

### `deployer_job_start` `{command, name?, cwd?, timeoutMs?}` → `{ok, job_id, pid, log_path, started_at}`

Menjalankan argv terlepas (detached, tanpa shell) dengan stdout+stderr
menyatu ke `.deployer-jobs/<job_id>.log` dan metadata (termasuk argv
apa adanya) ke `.deployer-jobs/<job_id>.json` — jangan selipkan secret
di argv. Ini formalisasi pola setsid/nohup untuk suite/build panjang
yang harus bertahan melewati restart server. Tidak ada yang dijalankan
dari isi log secara otomatis; keputusan tetap di pemanggil.

### `deployer_job_status` `{jobId}` → `{ok, job_id, name?, state, pid, started_at, elapsed_ms, timeout_ms?, log_path, log_tail}`

State dari liveness PID: `running`, `running_timed_out` (lewat soft
timeout; proses tidak dibunuh), atau `done`. Exit code proses detached
tidak terekam — ekor log (maks. 40 baris terakhir) adalah buktinya.
Job tak dikenal atau id malformat gagal dengan jelas.

### `deployer_sync_clones` `{clones:[{repo, dir}]}` → `{ok, results:[{repo, dir, ok, before?, after?, head?, match?, error?}]}`

Untuk tiap pasangan repo↔clone live: clone wajib bersih (status
porcelain kosong) lalu `git pull --ff-only`, hasilnya diverifikasi
hash HEAD sesudah tarik sama dengan HEAD repo. Clone kotor atau bukan
repo git dilewati dengan error per item — tidak pernah force-reset.
`repo` adalah checkout sumber, `dir` clone live (path absolut atau
`~/…` diizinkan untuk dir).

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
3. `deployer_package` — me-rebuild proyek lalu men-zip artefak
   (+ SHA256 dicatat di catatan rilis bila perlu). Jangan men-zip
   artefak basi: gate staleness akan menolaknya.
4. Commit bump versi, buat tag anotasi, lalu
   `deployer_github_release` dengan `dryRun: true` — baca rencananya
   (artefak default harus hanya zip tag ini).
5. Push branch + tag dulu (`git push origin main <tag>`), baru
   panggilan nyata tanpa `dryRun` → draft terbit. Tinjau draft di
   GitHub, lalu publish manual di web (atau panggil lagi dengan
   `draft: false`, yang mempromosikan draft yang sama).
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
