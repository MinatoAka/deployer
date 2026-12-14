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
ℹ tests 22
ℹ suites 6
ℹ pass 22
ℹ fail 0
```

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
