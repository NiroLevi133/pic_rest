import { describe, it, expect } from 'vitest';
import { bearerApiKey, generateApiKey, hashApiKey, API_KEY_PREFIX } from './api-keys';

describe('api keys', () => {
  it('generates distinct prefixed keys whose hash matches', () => {
    const a = generateApiKey();
    const b = generateApiKey();
    expect(a.key.startsWith(API_KEY_PREFIX)).toBe(true);
    expect(a.key).not.toBe(b.key);
    expect(a.hash).toBe(hashApiKey(a.key));
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.key.startsWith(a.prefix)).toBe(true);
    expect(a.prefix.length).toBeLessThan(a.key.length / 3);
  });

  it('reads only our keys from the Authorization header', () => {
    expect(bearerApiKey('Bearer pr_abc')).toBe('pr_abc');
    expect(bearerApiKey('bearer   pr_abc ')).toBe('pr_abc');
    expect(bearerApiKey('Bearer sk_other')).toBeNull();
    expect(bearerApiKey('Basic pr_abc')).toBeNull();
    expect(bearerApiKey(null)).toBeNull();
  });
});

describe('owner-only access', async () => {
  const { isOwnerPhone } = await import('./owner');
  it('matches only the OWNER_PHONE user, ignoring formatting', () => {
    process.env.OWNER_PHONE = '050-123-4567';
    expect(isOwnerPhone('0501234567')).toBe(true);
    expect(isOwnerPhone('0509999999')).toBe(false);
    expect(isOwnerPhone(null)).toBe(false);
    process.env.OWNER_PHONE = '';
    expect(isOwnerPhone('0501234567')).toBe(false);
  });
});
