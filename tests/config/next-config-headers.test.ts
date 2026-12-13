/**
 * Component: Next.js Security Headers Tests
 * Documentation: documentation/deployment/unified.md
 */

import { describe, expect, it } from 'vitest';
import nextConfig from '../../next.config';

describe('next.config headers', () => {
  it('sends the baseline security headers on every path and no frame blocking', async () => {
    const rules = await nextConfig.headers!();
    const all = rules.find((r) => r.source === '/:path*');
    const headers = Object.fromEntries(all!.headers.map((h) => [h.key, h.value]));

    expect(headers).toEqual({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    });
    expect(headers['X-Frame-Options']).toBeUndefined();
  });
});
