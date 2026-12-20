# Security model

This is the detail behind the summary in [`ARCHITECTURE.md`](ARCHITECTURE.md#security-model-summary).
Scope note up front: this describes what the prototype actually does, not a claim that it has
been independently audited or penetration-tested.

## Authentication

- Passwords are hashed with bcrypt (`BCRYPT_SALT_ROUNDS`, default 12) - see `authService.ts`.
  Plaintext passwords never touch the database or logs.
- Sessions are a short-lived JWT access token (`JWT_EXPIRES_IN`, default 8h) plus a longer-lived
  opaque refresh token (`REFRESH_TOKEN_EXPIRES_IN`, default 30d).
- Refresh tokens are 48 random bytes (`crypto.randomBytes`), never the JWT itself - only their
  SHA-256 hash is stored, so a leaked database dump doesn't hand out usable tokens. Each refresh
  **rotates**: the used token is marked revoked and a new pair is issued, so a stolen refresh
  token can only be replayed once before the legitimate user's next refresh invalidates it.
- `/api/auth/register` and `/api/auth/login` carry a tighter rate limit (20 requests / 15 min per
  IP) than the rest of the API, since credential endpoints are the highest-value brute-force
  target.
- Public self-registration (`POST /api/auth/register`) always creates a `field_operator` account.
  `validator`/`admin` accounts are never reachable through open sign-up - they're seeded
  (`apps/backend/scripts/seed.ts`) or created by an existing admin.

## Authorization

- Every privileged route is gated by `authorize(...roles)` middleware
  (`apps/backend/src/middleware/auth.ts`), checked server-side on every request. The web and
  mobile UIs also hide controls a role can't use, but that's a UX nicety, not the security
  boundary - the same 403 fires if you call the API directly with the wrong role.
- Row-level ownership is checked in addition to role: a `field_operator` can only read/act on
  their own observations and MRV records (`canAccessContributor` / `assertOwnerOrAdmin` in the
  route handlers), even though the role itself would pass `authorize()`.
- Every state-changing action - registration, login, observation creation, every MRV state
  transition, validation decisions - is written to `audit_logs` independently of the domain
  tables (`auditService.recordAuditEvent`), with actor, action, entity, and IP address. Viewing
  the log itself is validator/admin-only (`GET /api/audit`).

## Transport and HTTP hardening

- `helmet()` sets the standard security header set (CSP, `X-Content-Type-Options`,
  `X-Frame-Options`, HSTS, etc.) on every route except `/api/docs`, which is exempted because
  Swagger UI's bundle needs an inline init script that a strict `script-src 'self'` would block -
  an acceptable trade-off for a page that only renders static reference content.
- CORS is a single configured origin in production (`CORS_ORIGIN`); development relaxes this to
  any `localhost` origin/port, since the dashboard's dev server port shifts when the default is
  taken.
- A global rate limit (`RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX_REQUESTS`, default 300 req / 15
  min per IP) applies on top of the auth-specific one above.

## File uploads

- Evidence photos are size-limited (15MB) and filtered against an image-MIME allowlist (JPEG,
  PNG, WebP, HEIC/HEIF) in `middleware/upload.ts`. Multer holds the file in memory, not on disk,
  before it's hashed and handed to the storage driver.
- Every evidence file's SHA-256 is computed server-side at upload time and used for both
  duplicate detection and the on-chain evidence hash - it's derived from the actual bytes
  received, not trusted from the client.

### Evidence image validation

The MIME allowlist above only checks what the browser *claims*. On top of it, every upload to
`POST /api/observations` passes a layered gate **before anything is stored**
(`services/imageGuard.ts` + `ml-service/app/services/content_gate.py`), cheapest check first.
Each layer is listed with what it can and cannot stop:

| # | Layer | Stops | Does not stop |
|---|-------|-------|---------------|
| 1 | **Magic bytes** - the file's real format must be JPEG/PNG/WebP/HEIC *and* match the declared type | A `.doc`/`.docx`/`.pdf`/`.svg`/script renamed to `.jpg`; a PNG labelled JPEG | A real image of the wrong thing |
| 2 | **Decode safety** - full decode, 80MP decompression-bomb limit | Corrupt, truncated or polyglot files; "zip bomb" images | - |
| 3 | **Size / quality** - minimum 200px short side; very blurry photos flagged | Thumbnails, icons, avatars | Sharp but irrelevant photos |
| 4 | **Synthetic-image statistics** (always on, numpy only) - palette concentration, flat-region share, saturated-colour share | Illustrations, comic/poster art, logos, memes, screenshots, solid fills (rejected) | A *photograph* of something unrelated |
| 5 | **Semantic relevance** (CLIP, only when `ML_MODEL_MODE=pretrained`) - is this a coastal wetland scene at all? | Realistic but irrelevant photos: people, pets, rooms, streets, food, posters-in-a-photo | Subtle cases - a forest photo from another country can still pass; it is zero-shot, not trained on blue-carbon imagery |
| 6 | **Metadata cross-check** - EXIF GPS vs the claimed location, EXIF capture time vs the claimed time, editing-software tags, missing EXIF | Nothing is blocked; mismatches **flag the record for validator review** | A deliberately spoofed EXIF block |
| 7 | **Abuse throttle** - 5 rejected uploads/hour per user (`IMAGE_REJECT_STRIKE_LIMIT`), every rejection audit-logged (`observation.image_rejected`) | Trial-and-error probing of the filter | - |
| 8 | **Duplicate detection** (existing) - exact SHA-256 now, plus geo/time proximity at calculation | Re-submitting the same file | Re-encoded copies (no perceptual hash yet) |

Verdicts: **reject** (blocked, 422 `IMAGE_REJECTED` with a plain-language reason), **review**
(stored, reasons appended to the observation notes and shown to the operator and validator),
**accept**. Only high-confidence signals reject; anything ambiguous is routed to a human rather
than blocking a genuine surveyor with a false positive. The same checks re-run at AI-analysis
time and surface as warnings on the analysis, so a record that predates the gate is still flagged.

Operational behaviour: if the AI service cannot be reached the upload is **refused** with a
retryable 503 (`IMAGE_GATE_FAIL_MODE=closed`, the default) so an outage cannot become a way
around the check; `IMAGE_GATE_FAIL_MODE=open` instead accepts and flags the photo. The upload form
pre-warms the (free-tier, sleeping) AI service when it opens to avoid hitting a cold start.

**Honest limits:** this is a filter, not proof of authenticity. On the free hosted tier the
semantic layer (5) is off - CLIP needs ~1.5GB RAM - so a realistic photo of something unrelated
would pass the hosted gate with a "no camera metadata" review flag at most. A determined person
can also photograph a screen, or strip/forge EXIF. Stronger options that were out of scope:
signed in-app capture on the mobile client (the camera attests the photo; gallery uploads
refused), perceptual-hash duplicate detection against other users, NSFW/face detection, C2PA
content credentials, and trust scores per field operator. Validator review remains the final
control.


## Object storage

- Evidence is never served by handing the client a permanently-public URL. `GET
  /api/evidence/:id` authenticates and checks ownership first, then either streams the bytes
  itself or 302-redirects to a short-lived (15 min) presigned S3 URL - never a permanent one.
- The presigned URL's *signing* endpoint (`S3_PUBLIC_ENDPOINT`) is deliberately separate from the
  *operational* endpoint the backend uses for its own S3 calls (`S3_ENDPOINT`) - in Docker
  Compose these differ (internal `minio` hostname vs. the host's published port), since the
  browser that has to follow the redirect can't resolve the Docker-internal name. Signing is a
  local, offline cryptographic computation either way; no request is made to the public endpoint
  to produce the signature.

## Blockchain identity

- The backend holds one enrolled Fabric identity (certificate + private key, read from
  `FABRIC_CERT_DIRECTORY_PATH` / `FABRIC_KEY_DIRECTORY_PATH`) and submits all chaincode
  transactions through it via the Fabric Gateway SDK. Clients (web, mobile) never see Fabric
  credentials or talk to the peer directly - only through the backend's REST API.
- Every chaincode call is preceded by the backend's own state-machine and role checks; chaincode
  additionally re-validates the state transition itself (`_assertTransitionAllowed` in
  `mrvContract.js`) as the final authority, so a bug in the backend's own guard can't produce an
  invalid on-chain state.

## Secrets

- All secrets (`JWT_SECRET`, database credentials, S3/MinIO keys) live in `.env`, which is
  git-ignored; `.env.example` documents every variable with safe-for-local-dev-only defaults and
  is the only env file actually committed.
- `JWT_SECRET` is validated to be at least 16 characters at startup (`config/env.ts`) - the app
  refuses to boot with a trivially weak or missing secret rather than silently running insecurely.
