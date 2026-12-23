# AGENTS.md

Guidance for AI coding agents working in `chapter` — a self-hosted monorepo for reading EPUB books and listening to AI-narrated audiobooks with real-time read-along highlighting and progress sync.

---

## 1. Project Overview & Architecture

### Monorepo Layout (`pnpm` 10.28 + Turborepo, TypeScript 5.3)

```text
chapter/
├── apps/
│   ├── server/           # Fastify 4 API (port 3001), Prisma 6 + SQLite WAL, SSE (/api/events)
│   ├── tts-worker/       # Decoupled async TTS job processor (Redis FIFO queue -> TTS -> AudioStorage)
│   └── web/              # Next.js 14 App Router frontend (port 3000, standalone build, Vitest + Playwright)
├── packages/
│   ├── types/            # @chapter/types — shared API, TTS, job, notification, and user contracts
│   ├── utils/            # @chapter/utils — tokenizer & multi-level position/progress math
│   └── epub-parser/      # @chapter/epub-parser — EPUB extraction & chapter/paragraph parsing
├── services/
│   └── qwen3-tts/        # Default containerized HTTP TTS provider (port 5001, CUDA + CPU fallback)
├── docker/
│   ├── Caddyfile         # Reverse proxy (:80/:443): /api/events (SSE), /api/* -> server, /* -> web
│   ├── docker-compose.yml# Dev compose (exposes ports 3000, 3001, 5001, 6379, 80, 443)
│   └── .env.example      # Reference environment variables
└── docker-compose.yml    # Root production compose (Caddy entrypoint on :80/:443)
```

### Service Boundaries & Decoupled Design

- **Core reading stack**: `caddy` -> `web` + `server` + `redis` (+ shared `chapter_data` volume mounted at `/app/data` for SQLite WAL DB, uploaded EPUBs, and cached audio).
- **Decoupled TTS**: `tts-worker` and TTS provider services (e.g., `qwen3-tts`) are fully isolated from `server`.
  - **Hard rule**: `server` MUST ONLY `depends_on: redis` — NEVER `depends_on` `tts-worker` or any TTS provider container. Reading, library browsing, EPUB upload, and progress sync MUST work 100% when `tts-worker` or TTS providers are down.
  - Redis connection in `server` is non-fatal/lazy so the API degrades gracefully if Redis is unavailable.
- **Pluggable TTS providers**:
  - `http` (`HttpTTSProvider`, default pointing to `http://qwen3-tts:5001`)
  - `openai` (`OpenAITTSProvider`, enabled when `OPENAI_API_KEY` is set)
  - `mock` (`MockTTSProvider`, generates valid 24kHz PCM WAV + synthetic `wordTimestamps`; always available unless `TTS_ENABLE_MOCK=false`)

### Cloud / AWS-Ready Swappable Interfaces

Keep infrastructure concerns behind these interfaces so local Docker deployments can migrate to AWS without changing domain logic:

| Concern | Local Implementation | AWS Target | Key Files |
|---|---|---|---|
| TTS Synthesis | `TTSProvider` / `TTSProviderRegistry` (`http`, `openai`, `mock`) | External API / GPU ECS / Bedrock / Polly | `apps/server/src/modules/tts/providers/`, `apps/tts-worker/src/providers/` |
| Audio Storage | `AudioStorage` (`LocalAudioStorage` -> `/app/data/audio`) | Amazon S3 / R2 | `apps/server/src/core/audio-storage.ts`, `apps/tts-worker/src/storage.ts` |
| Async Job Queue | `AudioJobQueue` / `JobQueue` (Redis `RPUSH`/`BLPOP` on `chapter:tts:jobs`) | Amazon SQS | `apps/server/src/modules/tts/job-queue.ts`, `apps/tts-worker/src/queue.ts` |
| Realtime Events | `EventPublisher` (Redis Pub/Sub `chapter:events:user:<userId>`) -> SSE | Amazon SNS / SQS / ElastiCache | `apps/server/src/core/redis.ts`, `apps/server/src/modules/events/events.routes.ts`, `apps/tts-worker/src/queue.ts` |

---

## 2. Core Invariants & Contracts

### Provider-Agnostic TTS
- **Zero hardcoded provider names or voices** (and zero `kokoro` / `af_bella` references) anywhere in `packages/types`, `apps/server`, `apps/tts-worker`, `apps/web`, `docker-compose.yml`, `docker/docker-compose.yml`, `docker/Caddyfile`, or CI workflows.
- Every provider exposes `capabilities` (`supportsWordTimestamps`, `supportsStreaming`, `outputFormats`, `maxChunkChars`, `configSchema`).
- `GET /api/tts/providers` returns registered providers, live health, voices, and `capabilities.configSchema`.
- The Settings UI (`apps/web/src/app/(app)/settings/page.tsx`) MUST render provider-specific controls dynamically from `capabilities.configSchema` (`number`, `select`, `boolean`, `string`) — never hardcode provider-specific sliders or accent labels.
- User TTS preferences persist as `{ providerId, voiceId, settings: Record<string, unknown> }` via `PUT /api/users/me/tts-config`.

### Spoken-Text Highlighting
- Highlighting MUST work with **every** TTS provider, regardless of whether the provider returns word timestamps.
- `GET /api/tts/chapters/:bookId/:chapterId` returns chunks with `textContent`, `audioDuration`, `startPosition`, `providerId`, `audioFormat`, and optional `wordTimestamps`.
- `apps/web/src/lib/sentence-timing.ts` uses `wordTimestamps` when provided (`alignSentencesWithWordTimestamps`) and seamlessly falls back to proportional sentence-duration estimation over `textContent` + `audioDuration`.

### Server <-> Worker Parity (Critical!)
- **FIFO Queue (`chapter:tts:jobs`)**:
  - `apps/server` enqueues with `RPUSH` (`{ jobId }`).
  - `apps/tts-worker` dequeues with **`BLPOP`** (true FIFO). **NEVER use `BRPOP`** (that turns the queue into a LIFO stack and starves older jobs).
  - On startup, `tts-worker` runs `recoverPendingJobs()` (`apps/tts-worker/src/recovery.ts`) to reset orphaned `processing` jobs back to `scheduled` and re-enqueue any missing `scheduled` jobs without duplicating IDs already in Redis, then waits for the default TTS provider health check before popping jobs.
- **Realtime SSE (`GET /api/events`)**:
  - Channel: `chapter:events:user:<userId>`.
  - Payload: `{ type: 'tts.job.updated' | 'notification.created', data: ... }`.
  - Auth: `Authorization: Bearer <jwt>` header or `?token=<jwt>` query param (for browser `EventSource`).
  - Proxy: `docker/Caddyfile` MUST keep `flush_interval -1` on `handle /api/events` so SSE frames are not buffered.
- **Identical Chunking & Cache Hashing**:
  - `createCacheHash(text, providerId, voiceId, settings)` MUST produce identical recursive key-sorted canonical JSON SHA-256 hashes in both `apps/server/src/modules/tts/chunker.ts` and `apps/tts-worker/src/chunker.ts`.
  - `createChunkerForMaxChars(maxChars)` MUST stay identical between `apps/server` and `apps/tts-worker` so chunk boundaries and `TTSCache.contentHash` always match.
  - Audio files are stored under `AUDIO_STORAGE_DIR` (`/app/data/audio`) as `${contentHash}.${audioFormat}` (previews under `previews/${hash}.${format}`).
- **Shared Prisma Schema (`apps/server/prisma/schema.prisma`)**:
  - `apps/tts-worker/Dockerfile` stages `apps/server/prisma` under `apps/tts-worker/prisma` during Docker builds; locally `tts-worker` uses `--schema=../server/prisma/schema.prisma`.
  - **SQLite `Json` rule**: All optional/defaultable `Json` columns MUST be nullable (`Json?`), **NEVER** `Json @default("{}")` (SQLite/Prisma compatibility).
  - Both `server` and `tts-worker` run SQLite with `PRAGMA journal_mode = WAL;` and `PRAGMA busy_timeout = 5000;` for safe concurrent access.
  - Key models: `User`, `Book`, `Chapter`, `Paragraph`, `ReadingProgress`, `TTSCache`, `AudioGenerationJob` (`scheduled | processing | done | error | skipped`), `Notification`, `UserBook`, `WatchedFolder`.

---

## 3. Frontend & Audio Player Rules

### Web Audio Player (`apps/web/src/lib/hooks/use-audio-player.ts`)
- **Prevent overlapping/double playback**: Always call `stopSourceNode()` — which sets `source.onended = null`, calls `source.stop()`, and calls `source.disconnect()` — **before** starting any new `AudioBufferSourceNode`. (In Web Audio API, `.stop()` still fires `onended` asynchronously if not cleared first.)
- **Monotonic session guard**: Increment `playbackSessionIdRef` on every play, pause, seek, skip, load, chapter change, and unmount; check `sessionId === playbackSessionIdRef.current` across every `await` boundary and in `onended`, bailing out and disconnecting stale sources.
- **Deduplicated decodes**: Share in-flight decodes via `inflightDecodesRef: Map<number, Promise<AudioBuffer | null>>` cleaned up in `.finally()` (never poll with `setInterval`).
- **CPU & memory hygiene**:
  - Run `requestAnimationFrame` **only** while `isPlaying` is `true` (stop it completely when paused/idle).
  - Throttle React `setState` and `onPositionChange` callbacks to ~10Hz (~100ms) while keeping exact `AudioContext` clock math.
  - Evict `decodedBuffersRef` entries outside `[currentChunkIndex - 1 .. currentChunkIndex + 2]` to bound uncompressed PCM memory.
- **Playback rate rebasing**: On `setSpeed()` while playing, rebase `chunkStartOffsetRef` and `playbackStartTimeRef` before updating `source.playbackRate.value` so elapsed time and highlighting never jump.
- **Auth & API URL**: Default API base URL to `/api` (overridable via `NEXT_PUBLIC_API_URL`) and attach `Authorization: Bearer <chapter_token>` when fetching audio chunks.

### Reader, Progress & Styling Invariants
- **`AudioPlayer.tsx`**: Bind `keydown`/`keyup` and `scroll` listeners once using refs for current state/controls — never include high-frequency time/scroll values in listener effect dependency arrays.
- **`use-progress.ts`**: Keep a **non-starving** 5s autosave timer (do NOT reset the `setTimeout` on every playback tick; preserve newer updates arriving mid-save) and skip redundant `setProgress` calls when numeric deltas are `< 0.5`.
- **`sentence-timing.ts` & `ReadAlongView.tsx`**: Keep full-chapter normalization memoized via `WeakMap` (keyed by `paragraphs` ref), chunk sentence timings in a bounded cache, active sentence lookup at O(log S) binary search, and `fixEncodingIssues` memoized per paragraph.
- **`apps/web/src/app/globals.css`**: **NEVER** add blanket `min-height` or `min-width` rules on `a` or `button` (e.g., `44px`). Blanket rules break inline flex vertical alignment in modals, toasts, and compact links. Apply touch-target sizing explicitly per control.

### Async Audio Generation UX
- **Book-open flow**: `ReaderPage` checks `useBookAudioStatus(bookId)` -> if 0 generated audio and 0 active jobs (guarded per book/session), opens `GenerateAudioPromptModal` -> "Yes" opens `ChapterSelectModal` (all readable chapters checked by default, empty chapters disabled, displays active provider/voice + "Change" link) -> submits `POST /api/tts/jobs` (`202 Accepted`) -> shows dismissible toast linking to `/audio-progress`.
- **Navigation (`AppNav.tsx`)**: Shared top nav across `/library`, `/audio-progress`, `/notifications` (live unread badge), and `/settings` (active job pill on Audio Progress); mounts `useEvents(isAuthenticated)`. (`/audio-progress` and `/notifications` are in `DARK_ONLY_PATHS` in `theme-provider.tsx`.)
- **Live updates**: `use-audio-jobs.ts` polls every `2500ms` while any job is `scheduled` or `processing`; `use-events.ts` patches `['audio-jobs']` immediately via `setQueriesData` on `tts.job.updated` SSE events (plus query invalidation and 15s fallback polling if SSE disconnects).

---

## 4. Development, Docker, Build & Test Commands

### Running the Stack (Docker Compose Only)

Everything runs via Docker Compose — do not rely on local-only setup scripts.

```bash
# Production stack (root docker-compose.yml -> http://localhost via Caddy)
docker compose up -d --build

# Development stack (exposes web:3000, server:3001, qwen3-tts:5001, redis:6379, caddy:80)
docker compose -f docker/docker-compose.yml up -d --build

# Validate compose files
docker compose config --quiet
docker compose -f docker/docker-compose.yml config --quiet

# Rebuild a single service without touching others
docker compose up -d --build --no-deps server
docker compose up -d --build --no-deps tts-worker
docker compose up -d --build --no-deps web
```

### Build, Prisma & Unit Tests (`corepack pnpm`)

```bash
# Workspace builds
corepack pnpm --filter @chapter/types build
corepack pnpm --filter @chapter/utils build
corepack pnpm --filter @chapter/epub-parser build
corepack pnpm --filter @chapter/server build
corepack pnpm --filter @chapter/tts-worker build
corepack pnpm --filter @chapter/web build

# Prisma client generation (run after editing apps/server/prisma/schema.prisma)
corepack pnpm --filter @chapter/server db:generate
corepack pnpm --filter @chapter/tts-worker db:generate

# Unit tests (Vitest)
corepack pnpm --filter @chapter/server exec vitest run src/modules/tts/
corepack pnpm --filter @chapter/tts-worker test
corepack pnpm --filter @chapter/web exec vitest run src/lib/hooks/use-audio-player.test.ts src/lib/hooks/use-progress.test.ts src/lib/sentence-timing.test.ts
corepack pnpm --filter @chapter/web exec tsc --noEmit
```

### End-to-End Tests (Playwright)

Run against the live Docker stack (`PLAYWRIGHT_BASE_URL` defaults to `http://localhost`):

```bash
corepack pnpm test:e2e          # Headless Chromium (6 serial happy-flow specs in apps/web/e2e/happy-flows.spec.ts)
corepack pnpm test:e2e:headed   # Real visible Chromium browser
corepack pnpm test:e2e:ui       # Interactive Playwright UI
```

Note: `apps/web/e2e/helpers/epub-fixture.ts` generates a unique 2-chapter EPUB per run to bypass EPUB SHA-256 and audio-cache deduplication. E2E runs fastest with `TTS_DEFAULT_PROVIDER=mock`; with CPU `qwen3-tts`, ensure the FIFO queue is drained first.

### Key Environment Variables

| Variable | Default (Compose) | Purpose |
|---|---|---|
| `TTS_DEFAULT_PROVIDER` | `http` | Active default provider (`http`, `mock`, `openai`) |
| `TTS_PROVIDER_URL` | `http://qwen3-tts:5001` | Base URL for `HttpTTSProvider` |
| `TTS_PROVIDER_NAME` | `Qwen3 TTS` | Display name shown in Settings UI |
| `TTS_DEFAULT_VOICE` | `""` (server/worker) / `grant_style_05_calm_clear` (`qwen3-tts`) | Default voice ID |
| `TTS_CHUNK_MAX_CHARS` | `300` | Max chars per TTS chunk for HTTP providers (critical for CPU TTS latency) |
| `TTS_REQUEST_TIMEOUT_MS` | `600000` | HTTP synthesis timeout in ms (10 min; bypasses undici's 300s cap) |
| `OPENAI_API_KEY` | `""` | Enables `OpenAITTSProvider` when set |
| `AUDIO_STORAGE_DIR` | `/app/data/audio` | Shared audio file directory between `server` and `tts-worker` |
| `TTS_JOB_QUEUE_KEY` | `chapter:tts:jobs` | Redis FIFO list key |
| `QWEN3_ONNX_PROVIDER` / `QWEN3_LLM_USE_GPU` / `QWEN3_LLAMA_THREADS` | `AUTO` / `auto` / `""` | `qwen3-tts` GPU/CPU execution and thread controls |

### Known Local & Operational Quirks

- **Undici 300s `headersTimeout`**: Node's built-in `fetch` aborts slow TTS requests at 300s with `fetch failed`. `HttpTTSProvider` (in both `apps/server` and `apps/tts-worker`) MUST use `node:http` / `node:https` with configurable `TTS_REQUEST_TIMEOUT_MS` (default `600000`ms), and `services/qwen3-tts/server.py` catches `(BrokenPipeError, ConnectionResetError)` on client disconnects.
- **Small chunks for CPU TTS**: Keep `TTS_CHUNK_MAX_CHARS=300` (not 800–1200) so `qwen3-tts` synthesizes each chunk as a single internal sub-chunk and `completedChunks` updates smoothly.
- **Cached Test Voice (`/api/tts/preview`)**: Uses short default phrase `"Hello, this is a preview of my voice."` with in-memory + `audioStorage` (`previews/<hash>`) caching and in-flight deduplication (`X-Preview-Cache: HIT|MISS`).
- **`bcrypt` on Windows + pnpm v10**: pnpm v10 may skip native `bcrypt` build scripts locally on Windows (causing `auth.service.test.ts` to fail locally while TTS tests pass). `apps/server/Dockerfile` explicitly runs `npm rebuild bcrypt` during image build.
- **`qwen3-tts` GPU vs. CPU hosts**: Both compose files include a `deploy.resources.reservations.devices` NVIDIA GPU reservation (image builds `llama.cpp` with CUDA + dynamic CPU fallback). On CPU-only hosts without NVIDIA Container Toolkit, remove the `deploy` block; on CPU, `LLAMA_THREADS` can override `qwen3_tts_gguf`'s conservative thread default.
- **Pre-existing test caveat**: `apps/web/src/components/library/book-card.test.tsx` has 3 pre-existing failures unrelated to audio/TTS work; target specific test files or verify against that baseline.
