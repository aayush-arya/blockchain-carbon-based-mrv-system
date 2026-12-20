import { env } from '../config/env';
import { AppError, ValidationError } from '../utils/errors';
import { db } from '../db/client';
import { logger } from '../utils/logger';
import { validateImage, type ImageExif, type ImageGateReason } from './mlClient';

/**
 * Evidence-image gate. Runs BEFORE anything is stored, in cheapest-first order:
 *
 *   1. Magic bytes   - the file's real format must match what the browser claimed.
 *   2. Content check - the AI service decodes the image and decides whether it is plausibly a
 *                      field photograph (rejects graphics/screenshots/irrelevant scenes).
 *   3. Metadata      - EXIF GPS / capture time / editing software are compared with what the
 *                      user claimed; mismatches flag the record for a human validator.
 *   4. Abuse limit   - repeated rejected uploads lock the account out for the hour.
 *
 * "reject" blocks the upload. "review" never blocks: the observation is stored and the reasons
 * are shown to the validator. See docs/SECURITY.md#evidence-image-validation.
 */

export type SniffedType = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/heic';

/** Identifies the format from the file's own bytes, ignoring the declared MIME type and name. */
export function sniffImageType(buf: Buffer): SniffedType | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (
    buf.length >= 8 &&
    buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png';
  }
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buf.toString('ascii', 8, 12);
    if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) return 'image/heic';
  }
  return null;
}

function normaliseDeclared(mime: string): SniffedType | null {
  switch (mime) {
    case 'image/jpeg':
    case 'image/png':
    case 'image/webp':
      return mime;
    case 'image/heic':
    case 'image/heif':
      return 'image/heic';
    default:
      return null;
  }
}

/** Throws ValidationError unless the real bytes are an allowed image format matching the claim. */
export function assertFileMatchesDeclaredType(buf: Buffer, declaredMime: string): SniffedType {
  const sniffed = sniffImageType(buf);
  if (!sniffed) {
    throw new ValidationError(
      'This file is not a valid JPEG, PNG, WebP or HEIC image (its contents do not match an image format). ' +
        'Documents such as .doc or .pdf cannot be uploaded as evidence.',
      { code: 'NOT_AN_IMAGE' }
    );
  }
  if (normaliseDeclared(declaredMime) !== sniffed) {
    throw new ValidationError(
      `The file says it is "${declaredMime}" but its contents are ${sniffed}. Re-save or re-export the photo and try again.`,
      { code: 'TYPE_MISMATCH' }
    );
  }
  return sniffed;
}

// --- Metadata cross-checks (pure, unit-tested) ------------------------------------------------

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(a));
}

/** EXIF stores a wall-clock time with no timezone ("2014:01:26 10:38:48"). */
export function parseExifDate(value: string): Date | null {
  const m = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(value);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m.map(Number);
  // Treated as UTC; the tolerance is generous enough (default 48h) to absorb any timezone.
  return new Date(Date.UTC(y, mo - 1, d, h, mi, s));
}

export interface Claim {
  latitude: number;
  longitude: number;
  capturedAt: Date;
}

export function evaluateMetadataClaims(
  exif: ImageExif,
  claim: Claim,
  limits = { gpsKm: env.IMAGE_GPS_TOLERANCE_KM, timeHours: env.IMAGE_TIME_TOLERANCE_HOURS }
): ImageGateReason[] {
  const reasons: ImageGateReason[] = [];
  if (!exif?.present) return reasons; // already reported by the AI service as no_camera_metadata

  if (exif.gps_latitude !== undefined && exif.gps_longitude !== undefined) {
    const km = haversineKm(exif.gps_latitude, exif.gps_longitude, claim.latitude, claim.longitude);
    if (km > limits.gpsKm) {
      reasons.push({
        code: 'gps_mismatch',
        message: `The photo's own GPS tag is ${km.toFixed(1)} km from the location entered for this observation.`,
        severity: 'review',
      });
    }
  }

  if (exif.datetime_original) {
    const taken = parseExifDate(exif.datetime_original);
    if (taken) {
      const hours = Math.abs(taken.getTime() - claim.capturedAt.getTime()) / 3_600_000;
      if (hours > limits.timeHours) {
        reasons.push({
          code: 'time_mismatch',
          message: `The photo was taken ${Math.round(hours / 24)} day(s) away from the capture time entered for this observation.`,
          severity: 'review',
        });
      }
    }
  }
  return reasons;
}

// --- Orchestration ----------------------------------------------------------------------------

export interface ImageCheckOutcome {
  verdict: 'accept' | 'review' | 'reject';
  reasons: ImageGateReason[];
  /** True when the AI service could not be reached and IMAGE_GATE_FAIL_MODE=open let it through. */
  skipped: boolean;
}

export async function verifyEvidenceImage(
  file: { buffer: Buffer; originalname: string; mimetype: string },
  claim: Claim
): Promise<ImageCheckOutcome> {
  assertFileMatchesDeclaredType(file.buffer, file.mimetype);

  let gate;
  try {
    gate = await validateImage(file.buffer, file.mimetype, file.originalname);
  } catch (err) {
    if (env.IMAGE_GATE_FAIL_MODE === 'open') {
      logger.warn({ err }, 'Image gate unavailable; accepting upload for manual review (fail-open)');
      return {
        verdict: 'review',
        skipped: true,
        reasons: [
          {
            code: 'check_unavailable',
            message: 'The automatic image check was unavailable, so this photo was not verified.',
            severity: 'review',
          },
        ],
      };
    }
    throw new AppError(
      503,
      'IMAGE_CHECK_UNAVAILABLE',
      'The image verification service is starting up. Please wait a minute and submit again.',
      { retryable: true }
    );
  }

  const reasons = [...gate.reasons, ...evaluateMetadataClaims(gate.exif, claim)];
  const verdict = reasons.some((r) => r.severity === 'reject') ? 'reject' : reasons.length > 0 ? 'review' : 'accept';
  return { verdict, reasons, skipped: false };
}

export function describeRejection(reasons: ImageGateReason[]): string {
  const blocking = reasons.filter((r) => r.severity === 'reject').map((r) => r.message);
  return (
    `This image was rejected as evidence: ${blocking.join(' ')} ` +
    'Please upload an original, unedited photo taken at the survey site.'
  );
}

/** Counts this user's rejected uploads in the last hour (from the audit log - no new table). */
export async function recentRejectionCount(userId: string): Promise<number> {
  const since = new Date(Date.now() - 60 * 60 * 1000);
  const row = await db
    .selectFrom('audit_logs')
    .select(db.fn.countAll<string>().as('count'))
    .where('actor_id', '=', userId)
    .where('action', '=', 'observation.image_rejected')
    .where('created_at', '>', since)
    .executeTakeFirst();
  return Number(row?.count ?? 0);
}

export async function assertNotLockedOut(userId: string): Promise<void> {
  if ((await recentRejectionCount(userId)) >= env.IMAGE_REJECT_STRIKE_LIMIT) {
    throw new AppError(
      429,
      'TOO_MANY_REJECTED_UPLOADS',
      'Too many of your recent uploads were rejected as not being field photos. Please try again in an hour, or contact an administrator.'
    );
  }
}
