# Troubleshooting Deployer

## Tool deployer_* tidak terlihat di sesi

Itu perilaku default-nya (tersembunyi sampai mode rilis aktif), bukan
plugin mati. Penyebab dan jalan keluar:

- **Belum ada niat rilis terdeteksi** — sebutkan dengan jelas
  ("siapkan rilis v0.2.0", "deploy ini") atau ketik `/deploy-on`.
- **Sesi ini sebelumnya dimatikan** dengan `/deploy-off` — nyalakan
  lagi dengan `/deploy-on`.
- **Di proyek ini selalu tampil**: set `"forceOn": true` pada opsi
  plugin di config proyeknya.
- Plugin-nya sendiri mati hanya bila `"enabled": false` di config.

## github_release: "publish nonaktif"

Gate `allowPublish` belum dibuka. Tambahkan pada opsi entri plugin
deployer di config global atau config proyek rilismu:

```jsonc
{ "package": "/path/ke/deployer", "options": { "allowPublish": true } }
```

lalu `/reload` atau sesi baru. Perlu diperhatikan: gate ini juga
menahan `dryRun` — itu disengaja, supaya tidak ada jalur panggilan
yang "setengah publish" tanpa sadar.

## github_release: gh tidak ditemukan / tidak login

- `gh tidak ditemukan di PATH` — install GitHub CLI, atau pastikan
  binary-nya terdeteksi dari PATH proses server OpenCode.
- Gagal lain dari `gh` (tag sudah ada, release sudah ada, tidak ada
  akses tekan): pesan errornya membawa 3 baris terakhir output `gh`.
  Penyebab tersering: tag `vX.Y.Z` sudah ada — bump versi baru dengan
  `deployer_version` lalu coba lagi.

## check_release: versi tidak konsisten / pohon kerja kotor

- **Versi antar-file beda**: jalankan `deployer_version` — ia
  menyelaraskan semua sumber versi yang ditemukan ke satu target,
  termasuk `package-lock.json`. Setelah itu cek ulang.
- **`clean_tree` fail**: ada file belum ter-commit. Commit atau stash
  dulu; release dari pohon kotor membuat tag menunjuk ke kode yang
  bukan yang teruji.
- **`tag` fail**: tag `v<versi>` sudah ada. Naikkan versi, jangan
  pindahkan tag yang sudah ter-push.

## deployer_package: tidak ada direktori artefak

Belum ada build produk. Jalankan build dulu (plugin builder:
`builder_build_web` menghasilkan `dist/` dst.), atau tentukan
`dir` secara eksplisit ke folder artefakmu. Folder kosong juga
ditolak dengan pesan yang sama.

## deployer_smoke: CSP warn / title warn

Keduanya berstatus warn (tidak menggagalkan `ok`) karena banyak
deploy sah memang tidak memasang CSP di header atau tidak punya
`<title>`. Perlakukan warn sebagai catatan untuk dilihat, bukan
kegagalan rilis. Status HTTP ≥400 adalah fail sungguhan.

## sync_deps: libraries kosong padahal tag-nya ada

Penyebab historisnya adalah representasi path: di Termux, `/root`
adalah bind mount dari home asli, jadi path absolut dari
`git rev-parse --show-toplevel` tidak sebasis dengan path turunan
sesi — prefix tag yang dihitung dari selisih keduanya menjadi
ngaco. Sejak v0.4.0 prefix diambil dari `git rev-parse --show-prefix`
yang selalu relatif terhadap root repo, dan daftar tag digabung
dari `ls-remote` origin. Bila hasil tetap kosong, cek git-nya
sendiri dulu: `git -C <repo> tag --list 'v*'` dan
`git -C <repo> ls-remote --tags origin`.

## Plugin tidak muncul / tools tidak terdaftar

1. Cek `opencode plugin list` memuat `deployer` dari config/path yang
   benar (path di JSON harus absolut).
2. Plugin baru termuat setelah `/reload` atau sesi baru.
3. Folder yang sama terdaftar dua kali (config + direktori plugins)
   membuat registrasi dobel — pilih satu cara.
4. Log server: `~/.local/share/opencode/log/opencode.log`, cari
   `loading plugin` dan nama `deployer` di sekitar waktu error.
5. Plugin ini default **on** — bila tools tidak muncul, penyebab paling
   mungkin opsi `enabled: false` di config-mu, bukan masalah instalasi.

## Draft tidak sengaja terpublish / salah tag

Draft di GitHub bisa dihapus dari web UI GitHub (`gh release delete
<tag>` juga bisa, itu di luar tool ini). Ingat: tool ini tidak pernah
publish tanpa `draft: false` eksplisit darimu — bila tag terbit
publik tanpa draft, penyebabnya panggilan dengan `draft: false` atau
aksi manual di web/GitHub.
