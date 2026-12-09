# RetroLens Chrome Extension — Clean Camera Gesture Effects

Ekstensi Google Chrome (Manifest V3) untuk menambahkan efek visual gestur tangan *real-time* (**Love**, **Disco Laser**, **Hujan Petir**, **Aura Api**, **Thumbs Up 👍**, dan **Jari Tengah 🖕** bergaya reaksi balon iPhone) langsung pada **kamera bawaan laptop / webcam** di situs video chat seperti **Umingle**, **OmeTV**, dan **Omegle**.

> **Kredit & Asal Proyek:**
> Proyek ini merupakan adaptasi **versi Ekstensi Chrome (Browser-Native)** dari proyek **[SamDePaull/retrolens](https://github.com/SamDePaull/retrolens)** (*Retrolens - Hand Tracking Filter & Portal* berbasis Python, OpenCV & MediaPipe; versi awal lensa dibuat oleh [kurtubi01](https://github.com/kurtubi01/hand_tracking) dan dikembangkan lebih lanjut oleh [SamDePaull](https://github.com/SamDePaull)).

---

## Fitur Utama

- **Tanpa OBS & Tanpa Python:** Berjalan murni di dalam Chrome menggunakan MediaPipe Tasks Vision (WebAssembly + WebGL GPU) yang sudah dibundel secara lokal di dalam ekstensi.
- **Langsung Terpilih di Kamera Bawaan Laptop:** Mencegat `navigator.mediaDevices.getUserMedia` secara transparan sehingga situs tetap membaca nama kamera asli perangkat Anda (tanpa kamera virtual).
- **Layar 100% Bersih (Zero UI / Zero Watermark):** Saat tidak ada gestur, video yang tampil adalah gambar kamera asli tanpa menu, tanpa indikator FPS, tanpa garis kerangka jari, dan tanpa tulisan apapun. Efek hanya muncul ketika Anda melakukan gestur.
- **Tanpa Efek Suara (Silent FX):** Tidak menambahkan musik/suara efek ke mikrofon maupun speaker; suara obrolan mikrofon asli Anda tetap jernih dan normal.
- **Efek di Belakang Badan:** Menggunakan `selfie_segmenter.tflite` untuk memisahkan siluet tubuh sehingga laser panggung, hujan jauh, kilat langit, dan kobaran Aura Api muncul secara dramatis di belakang badan Anda.

---

## Daftar Gestur & Efek

Tahan gestur selama ~0,2 detik untuk memicu efek. Lepaskan gestur untuk memudarkan efek secara halus.

| Efek | Gestur 1 Tangan (Normal) | Gestur 2 Tangan (Versi MAX) |
|---|---|---|
| **Love (Cinta)** | *Finger heart* yang ditahan tenang (jempol menyilang ujung telunjuk di atas kepalan, jari lain terlipat rapat) | Bentuk hati dengan kedua tangan (hati besar berdetak + semburan hati & sinar berputar) |
| **Thumbs Up (👍 Gaya iPhone)** | Acungkan jempol tegak ke atas (*thumbs up*) — memunculkan balon reaksi 3D bergaya iPhone + gelembung 👍 melayang | Acungkan kedua jempol ke atas (dua balon reaksi + gelembung 👍 ekstra ramai) |
| **Jari Tengah (🖕 Gaya iPhone)** | Acungkan jari tengah tegak ke atas (jari lain terlipat) — memunculkan balon reaksi 3D bergaya iPhone + gelembung 🖕 melayang | Acungkan jari tengah di kedua tangan (dua balon reaksi + gelembung 🖕 ekstra ramai) |
| **Disco Laser** | Salam Metal (telunjuk & kelingking tegak, jari tengah & manis terlipat) | Salam Metal dengan kedua tangan (jaring laser antar tangan, laser ekstra & strobo) |
| **Hujan Petir** | Jempol ke bawah (*thumbs down*) | Jempol ke bawah dengan kedua tangan (badai deras + sambaran petir menyambar jempol) |
| **Aura Api** | — | Buka lebar **kedua telapak tangan** menghadap kamera. Tahan ~2,5 detik untuk berubah menjadi **Aura Api Biru MAX** dengan percikan listrik |

---

## Cara Instalasi di Google Chrome

1. **Unduh / Clone Repository ini:**
   ```bash
   git clone https://github.com/qindii/retrolens-extension.git
   ```
   *(Atau klik tombol **Code > Download ZIP**, lalu ekstrak foldernya di komputer Anda).*

2. **Pasang ke Google Chrome:**
   - Buka Google Chrome dan ketik `chrome://extensions` di kolom alamat (URL), lalu tekan **Enter**.
   - Nyalakan saklar **Developer mode** (*Mode pengembang*) di pojok kanan atas.
   - Klik tombol **Load unpacked** (*Muat yang belum dikemas*) di pojok kiri atas.
   - Pilih folder hasil clone / ekstrak **`retrolens-extension`**, lalu klik **Select Folder**.

3. **Cara Pakai:**
   - Langsung buka **Umingle** (`umingle.com`), **OmeTV**, atau **Omegle** di Chrome.
   - Izinkan akses kamera seperti biasa (tetap gunakan kamera bawaan laptop Anda).
   - Kamera akan tampil bersih seperti webcam normal, dan efek otomatis muncul setiap kali Anda melakukan salah satu dari 4 gestur di atas!

### Mengetes Kamera Secara Lokal (Sebelum Masuk Umingle)
1. Buka `chrome://extensions`, klik tombol **Details** pada kartu **RetroLens Clean Camera Effects**.
2. Aktifkan opsi **Allow access to file URLs**.
3. Buka file `tes_kamera.html` di Google Chrome untuk melihat preview kamera dan mencoba keempat gestur.

---

## Struktur File

```text
retrolens-extension/
├── manifest.json                 # Konfigurasi Chrome Extension (Manifest V3)
├── bridge.js                     # Jembatan URL resource ekstensi pada document_start
├── inject.js                     # Interceptor transparan navigator.mediaDevices.getUserMedia
├── engine.js                     # Mesin render visual 30 FPS (Love, Disco, Hujan Petir, Aura Api)
├── ai_worker.js                  # Dedicated Web Worker untuk MediaPipe Hand & Selfie Segmentation
├── tes_kamera.html               # Halaman uji kamera lokal layar bersih
├── lib/
│   └── vision_bundle.mjs         # MediaPipe Tasks Vision ES Module
├── wasm/                         # Runtime WebAssembly MediaPipe (SIMD & Non-SIMD)
└── models/
    ├── hand_landmarker.task      # Model pelacak 21 titik tangan MediaPipe
    └── selfie_segmenter.tflite   # Model pemisah siluet badan dari latar belakang
```

---

## Situs yang Didukung Secara Bawaan

Secara default pada `manifest.json`, ekstensi aktif di:
- `umingle.com`
- `ometv.tv` & `ome.tv`
- `omegle.com`
- `localhost`, `127.0.0.1`, dan `file:///*` (untuk halaman uji lokal)

*(Anda dapat menambahkan domain web lain kapan saja pada bagian `matches` di dalam `manifest.json`, lalu klik ikon Reload `↻` di `chrome://extensions`).*

---

## Kredit

- Proyek asli (Python, OpenCV & MediaPipe): **[SamDePaull/retrolens](https://github.com/SamDePaull/retrolens)** oleh [SamDePaull](https://github.com/SamDePaull)
- Konsep awal *Hand Tracking Portal*: [kurtubi01/hand_tracking](https://github.com/kurtubi01/hand_tracking)
- Mesin visi komputer: [Google MediaPipe Tasks Vision](https://developers.google.com/mediapipe)
