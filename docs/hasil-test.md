# Hasil Test & Verifikasi

Halaman ini mendokumentasikan bukti pengujian plugin deployer. Semua
angka adalah keluaran perintah yang benar-benar dijalankan di mesin
pengembangan (Linux, Node 24), bukan perkiraan.

## Test otomatis

Perintah:

```bash
npm install
npm test          # node --test test/deployer.test.ts
npm run typecheck # tsc --noEmit
```

Hasil:

```text
ℹ tests 76
ℹ suites 15
ℹ pass 76
ℹ fail 0
ℹ duration_ms 106323.337043
```

(Angka commit pertama adalah 42 test/6 suite; jejak per versi di
bawah bagian ini mencatat bagaimana suite tumbuh ke angka terkini.)

Konteks v0.2.0: ditambah mode auto on/off ala reviewer — suite
`auto on/off (context hook)` membuktikan deteksi niat rilis, tool
tersembunyi saat prompt coding biasa, muncul dan menempel per sesi
saat niat terdeteksi, `/deploy-off`/`/deploy-on` membalik status
sesi, dan `forceOn` selalu menampilkan.

Typecheck (`tsc --noEmit`): bersih, tanpa error.

### Yang dicakup test (`test/deployer.test.ts`)

| Suite | Isi |
|---|---|
| `wiring + gate publish` | Enam tool terdaftar sebagai `deployer_*`; plugin default on tetapi `allowPublish` default false; `github_release` tanpa gate ditolak dengan penjelasan (sebelum menjalankan apa pun, termasuk dry-run); dry-run dengan gate terbuka mengembalikan rencana berisi tag ternormalisasi + mode draft tanpa mengeksekusi |
| `version bump` | Minor bump menyelaraskan `package.json` + `package-lock.json` + `pyproject.toml` ke versi yang sama dan melaporkan `previous`; versi eksplisit yang tidak lebih tinggi ditolak; patch adalah default; tanpa sumber versi gagal dengan jujur |
| `check_release + rollback` | Pada fixture git sungguhan (repo temp dengan dua tag): pohon bersih pass, tag `v0.2.0` yang sudah ada terdeteksi fail, versi terbaca konsisten; rollback plan menunjuk current `v0.2.0` → target `v0.1.0` dengan `executed:false`; folder non-git gagal di pemeriksaan pertama |
| `package` | `dist/` fixture ter-zip ke `release/dist-v1.2.3.zip`, SHA256 balasan sama persis dengan hash file di disk, signature ZIP + EOCD valid, jumlah file benar; ZIP kosong valid (EOCD saja); tanpa artefak gagal jujur |
| `smoke` | Server lokal sungguhan: URL 200 dengan CSP + title → semua check pass; URL 500 → `ok:false` dengan check status fail; URL tidak valid ditolak |

Tambahan v0.3.0: proyek Go teruji end-to-end lewat fixture
`internal/version/version.go` — deteksi sumber versi Go benar,
minor bump menulis `0.4.0` ke file yang sama, reset ke `0.1.0`
ditolak tanpa `allowDowngrade` dan berhasil dengannya.

Tambahan v0.4.0 (`sync_deps`): fixture fleet library+consumer dengan
`replace` lokal membuktikan laporan drift tanpa perubahan pada
mode report, lalu kenaikan require ke tag terbaru + `go mod tidy`
yang berhasil pada mode confirm; fixture submodule membuktikan tag
berprefix `ai/vX` dikenali. Di fleet asli mesin pengembangan,
perbaikan path bind-mount Termux (`git rev-parse --show-prefix` +
gabungan tag `ls-remote`) membuat pemindaian `/root` menemukan
8 library dan 8 require usang yang sebelumnya terdeteksi kosong.

Semua test offline (repo git temp, server HTTP lokal, direktori temp)
— tidak ada push, tag, atau panggilan GitHub sungguhan dalam test;
jalur `gh` yang menembak jaringan hanya teruji sampai gerbang
`allowPublish` dan mode `dryRun`-nya.

### Catatan cakupan

- `deployer_package` menulis ke folder `release/` proyek fixture;
  test memverifikasi isi zip dari signature lokal/EOCD dan SHA256,
  bukan membuka arsipnya dengan unzip eksternal.
- `rollback` teruji sebagai *rencana* (isi steps + `executed:false`)
  — memang itu satu-satunya perilaku yang dijanjikan tool ini.

## Jejak per versi

### v0.10.0 — `log_prune` + auto-prune opencode.log (2026-12-20)

- Suite penuh saat rilis: tests 49, suites 13, pass 49, fail 0
  (duration_ms 95765.167619); typecheck bersih; CI run `50636948817`
  sukses. Log asli mesin pengembangan diprune terverifikasi:
  18.338.142 → 2.096.997 byte, inode sama (1615950), server tetap
  menulis setelahnya.

### v0.11.0 — storage doctor + cache prune (2026-12-20)

- Suite penuh: tests 54, suites 14, pass 54, fail 0
  (duration_ms 198659.957581); typecheck bersih.
- `storage_status`: rincian per target tanpa double-count, symlink
  tidak diikuti, rootfs proot-distro hanya mengukur subdir container
  sendiri (bind `/data` Android yang terbaca 25 GB oleh `du` naif
  sengaja dilewati — teruji pada fixture proot).
- `cache_prune`: dry-run melaporkan estimasi tanpa mengubah apa pun;
  confirm hanya mengosongkan isi allowlist (go-build, npm, pip;
  opsional opencode-cache, gem, proot-tmp); file di luar allowlist
  utuh; target symlink ditolak dan korbannya tidak tersentuh.

### v0.12.0 — receipts keputusan (2026-12-20)

- Suite penuh: tests 55, suites 15, pass 55, fail 0
  (duration_ms 90325.988143); typecheck bersih.
- `deployer_receipts` (tool ke-17): prune nyata (`log_prune` terprune)
  tercatat dengan timestamp + freed_bytes; dry-run cache_prune
  terbukti tidak tercatat. Receipts yang sama juga ditulis untuk
  `cache_prune` terkonfirmasi dan `database_backup` sukses, maks.
  100 entri terakhir di storage plugin.

### v0.13.0 — target cache `opencode-npm` (2026-12-21)

- Tambahan satu target allowlist `cache_prune`: `opencode-npm` =
  `~/.cache/opencode/npm` (cache unduhan paket npm milik OpenCode).
  Subdirektori `~/.cache/opencode/bin/` (ripgrep + daemon pty) dengan
  sengaja TIDAK masuk allowlist karena biner aktif core.
- Verifikasi mesin pengembangan (Termux): direktori tersebut berisi
  satu cache paket yang tidak terpasang di config live
  (`opencode-github-release@latest`, 464 MB, terakhir disentuh
  3 Des 2026). Sesudah dihapus, `opencode plugin list` membuktikan
  keenam plugin live tetap terdaftar dan daemon pty tetap hidup;
  `.cache/opencode` 479 MB → 15 MB.
- Suite tidak berubah jumlahnya (55 test); typecheck bersih. Target
  baru menumpang jalur prune yang sama dengan test fixture lama
  (tanpa confirm hanya laporan; symlink ditolak).

### v0.14.0 — deployer_doctor (2026-12-22)

- Tool baru `deployer_doctor` (tool ke-18): gabungan pemeriksaan
  kesiapan — menjalankan `checkRelease` yang sudah ada, melaporkan
  cache yang bisa dibebaskan lewat dry-run `pruneCaches`
  (**tanpa menghapus apa pun** — terbukti tidak berubah pada test),
  dan status opsi `allowPublish`. Setiap pemeriksaan bukan pass
  menyertakan perintah perbaikan konkret.
- Intent `doctor`/`cek kesiapan` ditambahkan ke
  `detectDeployIntent`; tool terdaftar di daftar wiring (18 tool).

Hasil suite penuh v0.14.0 (mesin pengembangan): tests 56, suites 15,
pass 56, fail 0 (duration_ms 143555.459997); typecheck bersih.

### v0.15.0 — verifikasi digest SHA256 aset GitHub (2026-12-24)

GitHub kini menyediakan field `digest` ("sha256:<hex>") dan `size`
pada setiap aset release (terverifikasi live lewat
`gh release view` aset v2.6.7 anomalyco/opencode). Tahap
`verify_assets` deployer sebelumnya hanya memeriksa nama aset;
kini membandingkan keduanya dengan artefak lokal:

- Helper murni baru `checkAssetDigest` (state ok/mismatch/
  no-digest/missing): mismatch sha256 atau ukuran → release
  gagal di tahap `verify_assets` dengan kedua nilai tampil;
  digest tidak tersedia dari gh/API lama → **warning**, bukan
  gagal (verifikasi nama tetap jalan).
- SHA1 sengaja tidak diadopsi: tidak ada nilai verifikasi modern
  untuk artefak; SHA256 lokal yang sudah dihitung packaging kini
  dicocokkan dua arah. ID commit (SHA-1 git) hanya dipakai apa
  adanya sebagaimana sebelumnya.

Hasil suite penuh v0.15.0 (mesin pengembangan): tests 57, suites 15,
pass 57, fail 0 (duration_ms 103824.886158); typecheck bersih.

Validasi live lanjutan (2026-12-25, tanpa perubahan kode): alur
digest diuji terhadap aset sungguhan — ZIP kecil diunggah sebagai
aset draft release di repo scratch privat, lalu
`checkAssetDigest` dibandingkan dengan sha256+ukuran lokal:
digest GitHub cocok persis, sha256 yang dirusak terdeteksi
mismatch, dan ukuran yang salah juga mismatch. Repo scratch
dihapus dari disk lokal; penghapusan repo di GitHub menunggu
scope `delete_repo` (tidak ada di token saat itu).

### v0.15.1 — fleksibilitas intent dua bahasa (2026-12-25)

- `DEPLOY_INTENT` diperluas: `rilisnya` (possessive yang mematahkan
  `\b` lama), `rapikan log`/`lognya` (rapikan sebagai kata kerja
  prune-log), `tidy`/`clean up … log(s)`, `ship …`/`roll out …`
  + release/version, `new version`, `ready to ship/release/deploy`.
  Negatif lama (“tambahkan fitur login”, “jalankan testnya”)
  tetap bersih.
- Hasil suite penuh v0.15.1: tests 57, suites 15, pass 57, fail 0
  (duration_ms 159586.120356); typecheck bersih.

### v0.15.2 — sumber versi workspace Rust virtual (2026-12-26)

Bug tercatat di memory global (`harness-tool-bugs-deployer-version-workspace`,
sesi ROCaS): `deployer_version`/`bump` gagal di repo Rust
virtual-workspace karena deteksi hanya membaca `[package].version`
di Cargo.toml root yang hanya berisi `[workspace]`.

- `detectVersionSources` kini menelusur member workspace
  (`members = ["crates/*"]` diglob, entri eksplisit, `exclude`
  dihormati): member dengan versi eksplisit menjadi sumber
  per-file `crates/<nama>/Cargo.toml`; warisan
  `[workspace.package]` menjadi satu sumber di root dengan
  `section: "workspace.package"` dan member `version.workspace =
  true` tidak dobel dihitung.
- `bumpVersion` menulis ke section yang benar via field baru
  `section` pada `VersionSource` (regex section di-escape),
  terverifikasi ulang penuh setelah bump seperti sebelumnya.
- Reproduksi asli (fixture `/tmp/opencode/ws-repro`, crates/rocas)
  sebelum fix memberi error persis catatan bug; sesudah fix
  sumber terdeteksi dan bump patch menulis 0.1.0 → 0.1.1 ke file
  member. `reviewer_code` atas diff: security bersih, satu-satunya
  temuan di rentang baru adalah pola `catch {}` fail-soft yang
  memang gaya file ini.
- Hasil suite penuh v0.15.2: tests 60, suites 15, pass 60, fail 0
  (duration_ms 60486.271383); typecheck bersih.

## v0.16.0 — ci_download_artifact: penutup alur CI-build → audit lokal

- Tool baru `deployer_ci_download_artifact`: mengunduh satu artifact
  run CI (wajib berisi `.apk`) ke `build/` (default, wajib di dalam
  proyek) lewat `gh api` + `gh run download` sebagai argv — APK hasil
  CI lalu diaudit lokal lewat `builder_apk_studio {build: false}`
  tanpa membangun APK di mesin ini. Konflik file hanya ditimpa
  dengan `overwrite: true` (semua target dicek dulu sebelum ada yang
  disalin); artifact tanpa `.apk`, nama ambigu, dan runId tak valid
  ditolak dengan pesan jelas. Daftar tool terdaftar kini 19.
- Test baru (2): unduhan sukses + jaga overwrite, penolakan artifact
  tanpa apk/nama ambigu/runId invalid (gh palsu di PATH).

Hasil suite penuh v0.16.0: tests 62, suites 15, pass 62, fail 0
(duration_ms 106693.312616); typecheck bersih.

## v0.17.0 — job_start/job_status + sync_clones: alur detached & sinkron clone resmi

- Tool baru `deployer_job_start` / `deployer_job_status`: menjalankan
  argv terlepas (detached, tanpa shell) dengan output ke
  `.deployer-jobs/<job_id>.log` dan metadata argv di
  `.deployer-jobs/<job_id>.json` — formalisasi pola setsid/nohup
  untuk suite/build panjang yang bertahan melewati restart server.
  Status dari liveness PID (exit code tidak terekam; ekor log adalah
  buktinya), soft timeout hanya dilaporkan, tidak membunuh. Tidak
  ada yang dieksekusi otomatis dari isi log.
- Tool baru `deployer_sync_clones`: memajukan clone live ke HEAD repo
  pasangannya dengan `git pull --ff-only` hanya untuk clone bersih,
  lalu memverifikasi hash sama per pasangan; clone kotor/bukan repo
  dilewati dengan error jelas, tidak pernah force-reset.
- Test baru (3): lifecycle job detached + ekor log terbaca, id tak
  dikenal/command kosong ditolak, sync clone bersih maju dan clone
  kotor dilewati (git fixture lokal). Daftar tool terdaftar kini 22.

Hasil suite penuh v0.17.0: tests 65, suites 15, pass 65, fail 0
(duration_ms 172292.13832); typecheck bersih.

## v0.18.0 — ci_failure_digest: ringkasan kegagalan CI tanpa log mentah

- Tool baru `deployer_ci_failure_digest`: untuk run CI sha+branch
  (default HEAD + branch aktif) atau `runId` eksplisit, kembalikan
  daftar per job gagal `{run, job, failed_step, first_error}` —
  job/step dari `gh run view --json jobs`, baris error pertama dari
  `gh run view --log-failed` (dibatasi 500 char, prioritas baris
  `##[error]`/error/fail/exit code). Read-only, tanpa jaringan di luar
  gh. Daftar tool terdaftar kini 23.
- Test baru (1): digest dari job gagal + path runId eksplisit (gh
  palsu di PATH); daftar tool terdaftar diperbarui 22 → 23.

Hasil suite penuh v0.18.0: tests 66, suites 15, pass 66, fail 0
(duration_ms 181944.616649); typecheck bersih.

## v0.19.0 — release_notes_preview: pratinjau notes sebelum publish

- Tool baru `deployer_release_notes_preview` (read-only): kembalikan
  persis badan notes yang akan diterbitkan jalur publish
  (`defaultReleaseNotes`: daftar commit sejak tag sebelumnya, maks
  50) beserta `tag`, `previous_tag`, dan `commit_count` — supaya
  notes bisa diperiksa/diedit sebelum `github_release` berjalan,
  bukan sesudahnya. Tanpa tag, HEAD dibandingkan dengan tag terbaru
  yang ada. Daftar tool terdaftar kini 24.
- Test baru (1): fixture git dua tag — notes sejak tag sebelumnya
  persis (2 commit, commit sebelum tag tidak ikut), bentuk tanpa
  tag identik; daftar tool terdaftar diperbarui 23 → 24.

Hasil suite penuh v0.19.0: tests 67, suites 15, pass 67, fail 0
(duration_ms 195127.578467); typecheck bersih.

## v0.20.0 — deployer_tag: tagging resmi pengganti git tag manual

- Tool baru `deployer_tag` (digate `allowPublish`, `dryRun` untuk
  rencana): buat annotated tag di HEAD dan push ke origin. Format
  `vX.Y.Z` divalidasi; tag yang sudah ada lokal/remote ditolak
  tanpa opsi force; kegagalan push dilaporkan dengan perintah
  manual pemulihan. Menutup jalan pintas "tag manual lalu release
  via deployer" yang teramati di sesi lain: jalur resmi kini
  semudah jalur pintasnya. Daftar tool terdaftar kini 25.
- Test baru (1): `createTag` atas fixture git + bare remote —
  dryRun tanpa efek, tag sungguhan ter-push, format tidak valid dan
  duplikat ditolak. Daftar tool diperbarui 24 → 25.

Hasil suite penuh v0.20.0: tests 68, suites 15, pass 68, fail 0
(duration_ms 94363.219079); typecheck bersih.

## v0.20.1 — deployer_version mengenal v.mod

- `detectVersionSources` kini membaca field `version` dari blok
  `Module { ... }` pada `v.mod` sebagai sumber versi proyek V
  (sebelumnya tool version hanya mengenal
  package.json/lock, pyproject, Cargo, dan file Version Go —
  dilaporkan pemilik dari repo v-tui).
- `bumpVersion` menulis versi baru kembali ke field yang sama di
  `v.mod` lewat regex berjangkar baris, terverifikasi ulang oleh
  pass deteksi sesudah tulis seperti sumber lainnya.
- Test baru (1): fixture v.mod — deteksi `{file: v.mod}` dan bump
  minor menulis 0.2.0 di tempat. Live smoke pada repo v-tui asli:
  terdeteksi `{v.mod: 0.1.0}`.

Hasil suite penuh v0.20.1: tests 69, suites 15, pass 69, fail 0
(duration_ms 64435.910444); typecheck bersih.

## v0.20.2 — directory target: tool git/gh tidak lagi terikat root sesi

- `deployer_tag`, `deployer_github_release`, `deployer_ci_status`,
  `deployer_ci_wait`, `deployer_ci_failure_digest`,
  `deployer_ci_race`, dan `deployer_release_notes_preview` kini
  menerima `directory` opsional (absolut, atau relatif terhadap
  root sesi; default: root sesi persis seperti sebelumnya).
  Resolver (`resolveToolRoot`) mewajibkan folder itu ada dan di
  dalam repo git — root efektifnya top-level repo — dan menolak
  tanpa fallback diam-diam ke root sesi bila tidak valid.
- Bug asal: dari sesi workspace multi-repo (`/root`, bukan repo
  git), `deployer_tag` melapor "tag sudah ada" dari repo yang
  salah, `github_release` gagal "not a git repository", dan
  `ci_wait` gagal "gh run list exit 1" (tercatat di memory
  global `deployer-tag-salah-root-multi-repo`).
- Test baru (3): unit resolver (default/subdir→top-level/
  relatif/tidak-valid), `deployer_tag` dryRun lintas-repo dari
  root sesi non-repo, dan artefak default `github_release`
  terbaca dari directory target.

Hasil suite penuh v0.20.2: tests 72, suites 15, pass 72, fail 0
(duration_ms 89348.884653); typecheck bersih.

## v0.20.3 — ci_race: output non-JSON + matching workflow basename

- `jsonResult` kini round-trip JSON (`JSON.parse(JSON.stringify(...))`)
  sehingga output Code Mode tidak pernah memuat `undefined` eksplisit.
  Sebelumnya jalur gagal `deployer_ci_race` melempar
  "non-JSON value for its output schema" dan menutupi error asli
  (bug tercatat `deployer-ci-race-nonjson-no-workflow`, 31 Des 2026).
- Pencocokan workflow di `dispatchRaceCI` kini juga basename +
  case-insensitive: input `"race.yml"` cocok dengan path gh
  `.github/workflows/race.yml`, input `"Race"` cocok dengan name
  workflow. Sebelumnya hanya `path === wanted || name === wanted`
  persis.
- Test baru (2): output jalur gagal `ci_race` bebas `undefined`
  pada objek mentah, dan workflow ditemukan via basename/nama
  case-insensitive lewat gh palsu.

Hasil suite penuh v0.20.3: tests 74, suites 15, pass 74, fail 0
(duration_ms 52308.501595); typecheck bersih.

## v0.20.4 — storage_status: anggaran pemindaian total (anti-hang)

- Bug (memory global `deployer-storage-status-restart-server`,
  31 Des 2026): `deployer_storage_status` dua kali membuat server
  tampak hang/restart tanpa output. Reproduksi sebelum fix:
  `storageStatus` atas home asli `/root` tidak selesai dalam
  timeout 30 dtk (exit 124).
- Akar: batas 250.000 file berlaku per entri, dan target sisa-home
  menelusur seluruh `$HOME` secara sinkron — di FS Termux (±1.300
  stat/dtk) itu menit-menitan.
- Fix: satu anggaran bersama per panggilan (`STORAGE_FILE_BUDGET`
  250.000 file + `STORAGE_TIME_BUDGET_MS` 10.000 ms, bisa dioverride
  lewat parameter `budgetOpts` opsional); target yang kena anggaran
  ditandai `truncated=true` (termasuk field top-level baru) dan
  angkanya parsial secara eksplisit. Target `termux-prefix` kini
  diukur sebelum sisa-home agar tidak kehabisan anggaran lebih dulu.
- Sesudah fix, repro yang sama selesai 10.005 ms dengan
  `truncated=true`. Test baru (1): fixture 240 file dengan anggaran
  25 file membuktikan pemindaian berhenti secara terukur.
- Hasil suite penuh v0.20.4: tests 75, suites 15, pass 75, fail 0
  (duration_ms 97680.002515); typecheck bersih.

## v0.20.5 — generate docs/tools.md dari skema terdaftar

- `scripts/generate-docs.mjs` (pola builder/otf): memuat plugin
  dengan ctx mock harness test, merender nama/deskripsi/skema
  input-output 25 tool ke `docs/tools.md` (hasil generate dikomit).
- `npm run docs:gen` meregenerasi; `npm run docs:check` gagal bila
  drift. CI menjalankan `docs:check` sebelum suite, dan tes penjaga
  baru menjalankan mode `--check` yang sama di suite.
- Test baru (1): `docs/tools.md tidak drift dari skema terdaftar`.
- Hasil suite penuh v0.20.5: tests 76, suites 15, pass 76, fail 0
  (duration_ms 106323.337043); typecheck bersih.
