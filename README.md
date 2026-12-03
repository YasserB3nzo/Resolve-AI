# Resolve AI

Resolve AI is a demo online shop with prices in Moroccan dirhams and an English-speaking voice assistant. After checkout, the assistant calls in the browser to confirm the order and answer delivery, returns, and product questions from the shop’s documents. Customers can also call for support from the storefront.

<p>
  <img src="assets/readme/storefront.png" width="175" alt="Resolve mobile storefront">
  <img src="assets/readme/incoming-call.png" width="175" alt="Incoming order confirmation call">
  <img src="assets/readme/active-call.png" width="175" alt="Resolve AI voice call in progress">
  <img src="assets/readme/support-call.png" width="175" alt="Resolve AI support call control">
</p>

## Stack

HTML, CSS, and JavaScript for the storefront. Node.js, Express, and MongoDB for orders. Python, FastAPI, and WebSockets for calls. Faster Whisper transcribes speech, Groq handles conversation, and ElevenLabs or local Piper speaks the replies. BM25 and embeddings retrieve answers from the shop’s documents.

## Setup

1. Install Node.js 22+, Python 3.12, and `uv`. Start MongoDB on `127.0.0.1:27017`.
2. From the project root, install the storefront dependencies and create the local configuration.

   ```sh
   npm ci
   test -f .env || cp .env.example .env
   ```

   Set `GROQ_API_KEY` in the root `.env`. Set `ELEVENLABS_API_KEY` in `AI pipeline/.env` to use ElevenLabs.

3. From the project root, set up the Python environment for energy-based speech detection.

   ```sh
   cd 'AI pipeline'
   uv venv --python 3.12
   sed '/^silero-vad/d' requirements.txt | uv pip install --python .venv/bin/python -r -
   ```

   If you’re using Piper without an ElevenLabs key, download its voice.

   ```sh
   .venv/bin/python -m piper.download_voices --data-dir voices en_US-lessac-medium
   ```

4. Start both services in separate terminals. Run the storefront from the project root.

   ```sh
   npm run dev
   ```

   Run the voice service from `AI pipeline`. The first launch downloads the transcription and retrieval models.

   ```sh
   VOICE_VAD=energy .venv/bin/python -m uvicorn voice_server:app --host 127.0.0.1 --port 8001 --ws-max-size 6400 --ws-max-queue 8
   ```

5. Open the [storefront](http://127.0.0.1:3000/), place a test order, answer the call, and allow microphone access.
