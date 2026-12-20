import { Router } from 'express';
import { env } from '../config/env';
import { checkDatabaseConnection } from '../db/client';
import { checkFabricHealth } from '../services/fabricService';
import { checkMlServiceHealth } from '../services/mlClient';
import { storage } from '../services/storageService';
import { asyncHandler } from '../utils/asyncHandler';

export const healthRouter = Router();

type ComponentStatus = 'ok' | 'error' | 'disabled';

/** Hard ceiling for any single dependency probe. Without it one unreachable dependency (a
 * paused database, a stalled S3 endpoint) leaves the health request hanging forever - and
 * because Render uses a health endpoint to decide whether an instance is alive, a hang there
 * makes Render kill and restart a perfectly good process in a loop. */
const PROBE_TIMEOUT_MS = 5000;

function withTimeout(probe: Promise<boolean>, ms = PROBE_TIMEOUT_MS): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    probe.then(
      (ok) => {
        clearTimeout(timer);
        resolve(ok);
      },
      () => {
        clearTimeout(timer);
        resolve(false);
      }
    );
  });
}

async function checkComponents(): Promise<Record<string, { status: ComponentStatus; detail?: string }>> {
  const [dbOk, storageOk, aiOk, fabricOk] = await Promise.all([
    withTimeout(checkDatabaseConnection()),
    withTimeout(storage.isHealthy()),
    withTimeout(checkMlServiceHealth()),
    withTimeout(checkFabricHealth()),
  ]);

  return {
    api: { status: 'ok' },
    database: dbOk
      ? { status: 'ok' }
      : { status: 'error', detail: 'Could not query the database. Is Postgres running?' },
    object_storage: storageOk
      ? { status: 'ok', detail: `driver=${env.STORAGE_DRIVER}` }
      : { status: 'error', detail: `driver=${env.STORAGE_DRIVER} unreachable` },
    ai_service: aiOk
      ? { status: 'ok' }
      : { status: 'error', detail: `Could not reach ${env.ML_SERVICE_URL}` },
    blockchain: !env.FABRIC_ENABLED
      ? { status: 'disabled', detail: 'FABRIC_ENABLED=false' }
      : fabricOk
        ? { status: 'ok', detail: `channel=${env.FABRIC_CHANNEL_NAME}` }
        : { status: 'error', detail: 'Could not reach the Fabric network/chaincode' },
  };
}

/**
 * Liveness: answers instantly without touching any dependency. This is what Render's own
 * health check and the keep-alive ping should hit - "is the process up" must never depend on
 * Supabase / S3 / the AI service being up.
 */
healthRouter.get('/live', (_req, res) => {
  res.status(200).json({ status: 'ok', timestamp: new Date().toISOString() });
});

/** Readiness / diagnostics: probes every dependency, each bounded by PROBE_TIMEOUT_MS. */
healthRouter.get(
  '/health',
  asyncHandler(async (_req, res) => {
    const components = await checkComponents();
    // Only components the API cannot work without make it unhealthy. The AI service is
    // optional here (it sleeps on a free tier, and only observation analysis needs it), so
    // it being down is reported but must not turn the whole API into a 503.
    const critical = ['api', 'database', 'object_storage'];
    const healthy = critical.every((name) => components[name].status !== 'error');
    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      components,
    });
  })
);
