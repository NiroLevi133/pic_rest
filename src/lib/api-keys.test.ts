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
