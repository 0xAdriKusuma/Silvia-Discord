# Silvia — Bot AI Companion Voice Discord

Bot Discord untuk server privat yang masuk ke voice channel, mendengarkan pengguna yang sudah menyetujui (`/join` atau `/ikut`), lalu menjawab dengan suara bahasa Inggris yang natural menggunakan karakter **Silvia**.

## Arsitektur Pipeline

```text
Discord Voice (Opus)
  -> listener.js  (AfterSilence 900 ms, decode PCM 48 kHz stereo 16-bit, 0.6s–30s, in-memory)
  -> stt.js       (WAV in-memory -> Groq whisper-large-v3-turbo, language=en)
  -> llm.js       (Groq openai/gpt-oss-120b, reasoning_effort="low", streaming + pemecah kalimat, riwayat 10 pesan)
  -> tts.js       (POST http://127.0.0.1:8000/tts -> ChatterboxTurboTTS di GPU lokal)
  -> player.js    (antrean audio berurutan, StreamType.Arbitrary -> FFmpeg -> Discord Voice)
```

- Hanya **TTS** yang memakai GPU lokal. **STT** dan **LLM** memakai API Groq.
- Target jeda dari selesai bicara (`AfterSilence` selesai) sampai audio pertama diputar: **< 3 detik**.
- Selagi Silvia menjawab, suara masuk diabaikan (belum ada fitur interupsi).

## Struktur Direktori

```text
silvia-Discord/
├── bot/
│   ├── src/
│   │   ├── index.js          # login Discord, perintah /join /ikut /leave
│   │   ├── config.js         # baca & validasi bot/.env
│   │   ├── pipeline.js       # orkestrasi STT -> LLM -> TTS -> putar + log latensi
│   │   ├── voice/listener.js # terima audio, deteksi diam 900 ms
│   │   ├── voice/player.js   # antrean audio berurutan
│   │   ├── ai/stt.js         # klien Groq Whisper + pembungkus WAV in-memory
│   │   ├── ai/llm.js         # streaming SSE, riwayat 10 pesan, pemecah kalimat
│   │   └── ai/tts.js         # klien HTTP ke server TTS lokal
│   ├── package.json
│   └── .env.example
├── tts-server/
│   ├── app.py                # FastAPI server (bind 127.0.0.1:8000)
│   ├── requirements.txt
│   └── voices/ref.wav        # sampel suara referensi (> 5 detik, di-gitignore)
├── .gitignore
└── README.md
```

## Prasyarat

- **OS:** Windows dengan PowerShell
- **GPU:** NVIDIA dengan CUDA (diuji di RTX 4050 Laptop GPU 6 GB VRAM)
- **Node.js:** `>= 22.12.0`
- **Python:** 3.11 atau 3.12 (diuji dengan Python 3.12.4 + `chatterbox-tts 0.1.7` wheel prebuilt `cp312-win_amd64`)
- **FFmpeg:** terpasang dan tersedia di `PATH`
- **Akun & kunci:**
  - Token bot Discord (`DISCORD_TOKEN`) dengan permission `Connect` & `Speak`
  - API key Groq (`GROQ_API_KEY`)
  - Login Hugging Face (`hf auth login`) untuk mengunduh bobot `ResembleAI/chatterbox-turbo`
  - File suara referensi bersih `tts-server/voices/ref.wav` dengan durasi **lebih dari 5 detik**

## Instalasi

### 1. Server TTS (`tts-server/`)

```powershell
# Buat virtual environment di folder proyek (drive D:)
python -m venv tts-server\.venv

# Pasang PyTorch CUDA 12.4 terlebih dahulu
.\tts-server\.venv\Scripts\python.exe -m pip install torch==2.6.0 torchaudio==2.6.0 --index-url https://download.pytorch.org/whl/cu124

# Pasang dependensi server TTS
.\tts-server\.venv\Scripts\python.exe -m pip install -r tts-server\requirements.txt

# Login Hugging Face (dilakukan sendiri)
.\tts-server\.venv\Scripts\hf.exe auth login
```

Letakkan file suara referensi (> 5 detik) di `tts-server/voices/ref.wav`.

### 2. Bot Discord (`bot/`)

```powershell
npm install --prefix bot
Copy-Item bot\.env.example bot\.env
```

Edit `bot/.env` dan isi:
- `DISCORD_TOKEN` — wajib
- `GROQ_API_KEY` — wajib untuk STT dan LLM
- `DISCORD_GUILD_ID` — opsional, tetapi sangat disarankan agar `/join`, `/ikut`, `/leave` muncul instan di server privat
- `TTS_URL` — opsional (default `http://127.0.0.1:8000`)

> **Catatan dependensi bot:** `opusscript` dipertahankan di versi `^0.0.8` karena versi `0.1.x` bentrok dengan `prism-media`. `@discordjs/voice 0.19.2` sudah membawa `@snazzah/davey` untuk enkripsi DAVE Discord.

## Cara Menjalankan

Buka **2 terminal PowerShell** di root folder `d:\silvia-Discord`:

### Terminal 1 — Server TTS

```powershell
.\tts-server\.venv\Scripts\python.exe tts-server\app.py
```

Tunggu hingga muncul log `TTS server ready on http://127.0.0.1:8000` (saat startup model dimuat sekali, `prepare_conditionals` dipanggil sekali, lalu satu generate pemanasan dijalankan).

### Terminal 2 — Bot Discord

```powershell
npm start --prefix bot
```

*(Jika jaringan/antivirus memakai root CA lokal di Windows Store dan muncul `SELF_SIGNED_CERT_IN_CHAIN`, jalankan dengan `node --use-system-ca bot\src\index.js` — lihat bagian Penanganan Error Umum.)*

### Perintah Discord

| Perintah | Fungsi |
| :--- | :--- |
| `/join` | Silvia masuk ke voice channel kamu (`selfDeaf: false`), menambahkanmu ke daftar pembicara yang disetujui, lalu mengucapkan salam. |
| `/ikut` | Mengizinkan pengguna lain di voice channel yang sama ikut didengarkan Silvia. |
| `/leave` | Silvia keluar dari voice channel, menghentikan antrean audio, dan mereset riwayat percakapan. |

## Pengujian Cepat Server TTS (PowerShell 5.1)

Cek status & VRAM:
```powershell
curl.exe http://127.0.0.1:8000/health
```

Uji sintesis suara ke file WAV (gunakan pipe stdin `--data-binary "@-"` agar JSON tidak pecah oleh quoting PowerShell 5.1):
```powershell
'{"text":"Hey there, I am Silvia. Nice to finally talk with you [chuckle]!"}' | curl.exe -X POST http://127.0.0.1:8000/tts -H "Content-Type: application/json" --data-binary "@-" --output test_silvia.wav
```

## Membaca Log & Metrik Latensi

Di **Terminal 1 (Server TTS)**:
- `synth=...s | audio=...s | RTF=... | peak_vram=... MiB`
- `RTF < 1.0` berarti sintesis lebih cepat dari durasi audio (semakin kecil semakin responsif).

Di **Terminal 2 (Bot Discord)**:
- `[stt:...] (<userId>, <durasi>s, <ukuran>KB, <ms>ms) "<transkrip>"`
- `[tts:...] s1 (<ms>ms, <ukuran>KB) "<kalimat>"`
- `[llm:...] (<total>ms, first=<ms>ms, sentences=<n>) "<jawaban>"`
- `[latency:...] First audio in <X>ms (stt=<S>ms, llm_s1=<L>ms, tts_s1=<T>ms) | target <3000ms`

## Privasi & Keamanan

- `bot/.env` dan `tts-server/voices/ref.wav` terdaftar di `.gitignore`. Jangan pernah menaruh token atau API key di kode atau log.
- Audio ucapan diproses seluruhnya **di memori** dan **tidak disimpan** ke disk.
- Bot hanya memproses suara pengguna yang menjalankan `/join` atau `/ikut`.
- Server TTS hanya bind ke `127.0.0.1:8000` (tidak terekspos ke jaringan luar).

