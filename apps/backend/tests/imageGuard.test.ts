import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertFileMatchesDeclaredType,
  describeRejection,
  evaluateMetadataClaims,
  haversineKm,
  parseExifDate,
  sniffImageType,
  verifyEvidenceImage,
} from '../src/services/imageGuard';

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(16)]);
const HEIC = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypheic'), Buffer.alloc(16)]);
// Old binary Word (.doc) files start with the OLE2 compound-file signature.
const DOC = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(64)]);
const DOCX = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(64)]); // zip container
const PDF = Buffer.from('%PDF-1.7 ...');

describe('sniffImageType', () => {
  it('recognises allowed formats from their bytes', () => {
    expect(sniffImageType(JPEG)).toBe('image/jpeg');
    expect(sniffImageType(PNG)).toBe('image/png');
    expect(sniffImageType(WEBP)).toBe('image/webp');
    expect(sniffImageType(HEIC)).toBe('image/heic');
  });

  it('does not recognise documents, scripts or empty input', () => {
    for (const buf of [DOC, DOCX, PDF, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), Buffer.alloc(0)]) {
      expect(sniffImageType(buf)).toBeNull();
    }
  });
});

describe('assertFileMatchesDeclaredType', () => {
  it('accepts a real JPEG declared as JPEG', () => {
    expect(assertFileMatchesDeclaredType(JPEG, 'image/jpeg')).toBe('image/jpeg');
  });

  it('accepts HEIF declared as image/heif', () => {
    expect(assertFileMatchesDeclaredType(HEIC, 'image/heif')).toBe('image/heic');
  });

  it.each([
    ['.doc renamed to .jpg', DOC],
    ['.docx renamed to .jpg', DOCX],
    ['.pdf renamed to .jpg', PDF],
  ])('rejects a %s even though the declared type says image/jpeg', (_label, buf) => {
    expect(() => assertFileMatchesDeclaredType(buf, 'image/jpeg')).toThrow(/not a valid JPEG, PNG, WebP or HEIC image/);
  });

  it('rejects a PNG that claims to be a JPEG', () => {
    expect(() => assertFileMatchesDeclaredType(PNG, 'image/jpeg')).toThrow(/contents are image\/png/);
  });
});

describe('metadata cross-checks', () => {
  const claim = { latitude: 21.64, longitude: 87.99, capturedAt: new Date('2026-09-02T10:00:00Z') };
  const limits = { gpsKm: 5, timeHours: 48 };

  it('computes great-circle distance', () => {
    expect(haversineKm(0, 0, 0, 1)).toBeCloseTo(111.19, 1);
    expect(haversineKm(21.64, 87.99, 21.64, 87.99)).toBe(0);
  });

  it('parses EXIF timestamps and ignores garbage', () => {
    expect(parseExifDate('2014:01:26 10:38:48')?.toISOString()).toBe('2014-01-26T10:38:48.000Z');
    expect(parseExifDate('yesterday')).toBeNull();
  });

  it('passes a photo whose GPS and time match the claim', () => {
    const exif = { present: true, gps_latitude: 21.641, gps_longitude: 87.991, datetime_original: '2026:09:02 09:30:00' };
    expect(evaluateMetadataClaims(exif, claim, limits)).toEqual([]);
  });

  it('flags a photo taken far from the claimed site', () => {
    const exif = { present: true, gps_latitude: 28.6, gps_longitude: 77.2 };
    expect(evaluateMetadataClaims(exif, claim, limits).map((r) => r.code)).toEqual(['gps_mismatch']);
  });

  it('flags a photo taken long before the claimed time', () => {
    const exif = { present: true, datetime_original: '2014:01:26 10:38:48' };
    const reasons = evaluateMetadataClaims(exif, claim, limits);
    expect(reasons.map((r) => r.code)).toEqual(['time_mismatch']);
    expect(reasons[0].severity).toBe('review');
  });

  it('does not double-report when there is no EXIF at all', () => {
    expect(evaluateMetadataClaims({ present: false }, claim, limits)).toEqual([]);
  });
});

describe('verifyEvidenceImage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  const file = { buffer: JPEG, originalname: 'site.jpg', mimetype: 'image/jpeg' };
  const claim = { latitude: 21.64, longitude: 87.99, capturedAt: new Date() };

  function mockGate(body: unknown, ok = true) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok, status: ok ? 200 : 500, json: async () => body }) as unknown as Response)
    );
  }

  it('blocks a file whose bytes are not an image before ever calling the AI service', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await expect(verifyEvidenceImage({ ...file, buffer: DOC }, claim)).rejects.toThrow(/not a valid JPEG/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns reject with the AI service reasons for a graphic', async () => {
    mockGate({
      verdict: 'reject',
      reasons: [{ code: 'synthetic_image', message: 'Looks like an illustration.', severity: 'reject' }],
      metrics: {},
      exif: { present: false },
    });
    const outcome = await verifyEvidenceImage(file, claim);
    expect(outcome.verdict).toBe('reject');
    expect(describeRejection(outcome.reasons)).toMatch(/Looks like an illustration\..*original, unedited photo/);
  });

  it('accepts a clean photo', async () => {
    mockGate({ verdict: 'accept', reasons: [], metrics: {}, exif: { present: true } });
    expect((await verifyEvidenceImage(file, claim)).verdict).toBe('accept');
  });

  it('combines AI-service flags with metadata mismatches into a review verdict', async () => {
    mockGate({
      verdict: 'accept',
      reasons: [],
      metrics: {},
      exif: { present: true, gps_latitude: 28.6, gps_longitude: 77.2 },
    });
    const outcome = await verifyEvidenceImage(file, claim);
    expect(outcome.verdict).toBe('review');
    expect(outcome.reasons.map((r) => r.code)).toContain('gps_mismatch');
  });

  it('fails closed (503, retryable) when the AI service is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('ECONNREFUSED'))));
    await expect(verifyEvidenceImage(file, claim)).rejects.toMatchObject({
      statusCode: 503,
      code: 'IMAGE_CHECK_UNAVAILABLE',
    });
  });

  it('fails open into review when IMAGE_GATE_FAIL_MODE=open', async () => {
    vi.stubEnv('IMAGE_GATE_FAIL_MODE', 'open');
    vi.resetModules();
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('ECONNREFUSED'))));
    const guard = await import('../src/services/imageGuard');
    const outcome = await guard.verifyEvidenceImage(file, claim);
    expect(outcome).toMatchObject({ verdict: 'review', skipped: true });
  });
});
