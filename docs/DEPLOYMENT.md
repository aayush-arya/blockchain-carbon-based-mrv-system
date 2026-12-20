# Deployment

A free-tier public deployment of the web dashboard, backend API, database, storage, and AI
service — so the project is a clickable link, not just a repo. Hyperledger Fabric is
deliberately not part of this: see [Why Fabric stays local](#why-fabric-stays-local) below.
Everything here uses genuinely free tiers; no step asks for a credit card.

Order matters somewhat - database and storage first (the backend needs their credentials),
then the backend + AI service, then the web app (needs the backend's URL), then one loop back
to give the backend the web app's URL for CORS.

## 1. Database — Supabase

1. [supabase.com](https://supabase.com) → New project. Pick any name/region; save the database
   password it generates (or set your own) - you'll need it in a moment.
2. Once it's provisioned: **Settings → Database → Connection string → URI**. Copy it - this is
   your `DATABASE_URL`. It looks like
   `postgresql://postgres:[password]@db.xxxxx.supabase.co:5432/postgres`.
3. PostGIS: this project's first migration runs `CREATE EXTENSION IF NOT EXISTS postgis;`
   itself, which Supabase's default role is normally allowed to do. If `npm run migrate:up`
   (step 4 below) fails specifically on that line, enable it manually first:
   **Database → Extensions** → search "postgis" → enable, then re-run the migration.
4. From your own machine (not Render - simplest to run migrations once from here), with that
   connection string:
   ```bash
   DATABASE_URL="<paste-your-supabase-url>" npm run migrate:up --workspace=apps/backend
   ```
5. Optional but recommended - seed the validator/admin demo accounts the login page's quick-login
   buttons expect:
   ```bash
   DATABASE_URL="<paste-your-supabase-url>" npm run seed --workspace=apps/backend
   ```

## 2. Evidence storage — Supabase Storage (or Cloudflare R2)

The backend talks to any S3-compatible provider unchanged - `apps/backend/src/services/storageService.ts`
is a generic `@aws-sdk/client-s3` client with no provider-specific code. Supabase Storage is the
simplest choice since it's already part of the project you made in step 1 - no separate account,
no card.

**Supabase Storage:**

1. In your Supabase project - **Storage → Files → New bucket**. Name it `blue-carbon-evidence`,
   leave it private (the app reads evidence through authenticated presigned URLs, not public
   bucket access).
2. **Storage → S3** (left sidebar, under "Configuration") - note the **Endpoint** and **Region**
   shown there (region matches your project's own region, e.g. `ap-northeast-1`).
3. **Access keys → New access key** - save the **Access Key ID** and **Secret access key**; the
   secret is shown once.
4. That's everything for the backend's `S3_*` variables: endpoint, region, bucket name, access
   key, secret key.

**Alternative - Cloudflare R2** (if you'd rather keep evidence storage on a separate provider):
[dash.cloudflare.com](https://dash.cloudflare.com) → **R2** → Create bucket → **Manage API
tokens** → Create API token (Object Read & Write, scoped to the bucket). Endpoint is
`https://<account_id>.r2.cloudflarestorage.com`; region is the literal string `auto`. Note: R2 has
historically asked for a card on file to activate, even though its free tier itself doesn't charge
unless you exceed it - Supabase Storage sidesteps that entirely.

## 3. Backend + AI service — Render

The repo's `render.yaml` (Blueprint) deploys both at once.

1. [dashboard.render.com](https://dashboard.render.com) → **New → Blueprint** → connect this
   GitHub repo. Render reads `render.yaml` and proposes `blue-carbon-backend` and
   `blue-carbon-ai`.
2. Before clicking Apply, fill in the fields marked `sync: false` for `blue-carbon-backend`:
   - `DATABASE_URL` - from Supabase step 1.2
   - `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` - from
     step 2 (whichever provider you used)
   - `ML_SERVICE_URL` and `CORS_ORIGIN` - leave blank for now, come back after steps 3 and 4
3. Apply. Both services build from their Dockerfiles - the AI service's build is the slower one
   (installs PyTorch/Transformers even in heuristic mode, since the image is shared code; it
   just never loads the model at runtime in this mode - see `ml-service/app/services/inference.py`).

   Optional, worth doing: `blue-carbon-ai` → Settings → Build Arguments, add
   `BAKE_PRETRAINED_MODEL=false`. Verified locally this drops the image from 3.75GB to 1.74GB by
   skipping the CLIP checkpoint the Dockerfile normally bakes in - correct for this service
   specifically only because it's staying in `heuristic` mode, which never loads it anyway.
4. Once `blue-carbon-ai` is live, copy its URL (top of its Render page, `https://blue-carbon-ai-xxxx.onrender.com`)
   into `blue-carbon-backend`'s `ML_SERVICE_URL` env var and save (triggers a redeploy).
5. Free-tier services spin down after ~15 minutes idle, and Render gives the whole workspace
   only **750 free instance-hours a month**. Keeping one service awake 24/7 costs ~744h, so two
   cannot both be kept awake - doing that got this backend "Suspended by Free Tier Usage
   Exceeded" once and it stayed dark for days. So nothing keeps the backend warm
   around the clock: the web app's login page wakes it on load and shows a "waking the server"
   notice, so a cold start is a short wait rather than an error. `.github/workflows/keep-alive.yml`
   only makes one database query a day, so Supabase never pauses the free project for inactivity
   (unlike a cold start, that is not something the web app can recover from). `render.yaml` points Render's own health check at
   `/api/system/live`, which has no dependencies: pointing it at the full `/api/system/health`
   meant a sleeping AI service or paused database made Render mark a healthy backend as failed
   and stop routing traffic to it. Verify with:
   ```bash
   curl https://blue-carbon-backend-xxxx.onrender.com/api/system/live    # process is up
   curl https://blue-carbon-backend-xxxx.onrender.com/api/system/health  # + database/storage/AI
   ```
   In `/health`, `blockchain` should read `"disabled"` (matching `FABRIC_ENABLED=false`);
   `ai_service` may read `error` while that service sleeps, which no longer fails the API.

## 4. Web dashboard — Vercel

1. [vercel.com](https://vercel.com) → Add New → Project → import this repo.
2. This is an npm-workspaces monorepo - set **Root Directory** to `apps/web` in the import
   screen's project settings. Vercel auto-detects Next.js and still installs from the true repo
   root (it walks up to find `package-lock.json`), so the workspace dependencies resolve
   correctly without extra config.
3. Environment variables (same screen, or Settings → Environment Variables after):
   - `NEXT_PUBLIC_API_BASE_URL` = your Render backend URL from step 3.5
   - `NEXT_PUBLIC_MAP_TILE_URL` = `https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}`
     (optional - this is already the code's built-in default; only needed if you want a
     different tile provider)
4. Deploy. Vercel gives you a `https://<project>.vercel.app` URL immediately.
5. Loop back to Render: set `blue-carbon-backend`'s `CORS_ORIGIN` to this exact Vercel URL - no
   trailing slash (`https://your-project.vercel.app`, not `.../`) - and save. The `cors` package
   matches this as an exact string outside of development mode, so a mismatch here (trailing
   slash, http vs https, www vs not) silently blocks every request rather than erroring
   obviously; see `apps/backend/src/app.ts`.

## Verifying it's actually live

- Backend health: `curl https://<your-render-backend>.onrender.com/api/system/health`
- Open the Vercel URL, use the **Continue as Validator** / **Continue as Admin** buttons on the
  login page (see the commit that added them) to confirm the whole chain - web → backend →
  Supabase → R2 - actually works, not just that pages render.
- Try **New Observation** as a field operator: this exercises the backend, Supabase, R2 (the
  photo upload), and the AI service together in one action.

## Why Fabric stays local

Hyperledger Fabric isn't one container - it's an orderer, per-organization peers, and a
certificate authority, each a long-running process with its own persistent state, coordinating
over custom networking (see `network/README.md`). That's a different category of infrastructure
than "deploy my app," and it doesn't fit a single-container free-tier host. Real Fabric
deployments run on dedicated VMs or a managed blockchain service - out of scope for a free
capstone deployment.

The deployed backend runs with `FABRIC_ENABLED=false`, which is the app's honest, already-built
disabled state (`docs/AI_PIPELINE.md`-style honesty: it says "disabled" in the health check and
skips tokenization, rather than faking a blockchain write). To show the full tokenization flow -
real chaincode, a real ledger, a real transaction hash - run `network/README.md`'s setup locally
with `FABRIC_ENABLED=true` and either demo it live or record it once. That's genuinely a stronger
demonstration than a hosted instance would be anyway: you're showing the actual permissioned
network, not a black-box API response.

## Cost note

Every step above uses a free tier: Supabase's free project tier, Cloudflare R2's free monthly
allowance (10GB storage, no egress fees), and Render's free web service tier. Render's free
tier's main real constraints are the cold start after idling and the 750 shared instance-hours
a month - the web app's wake-up screen and the daily keep-alive query are designed around them (see step 3.5). Not
something to rely on for a real paid product without upgrading the plan instead.
