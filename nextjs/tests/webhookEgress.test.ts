import { describe, expect, it, vi } from 'vitest';

const lookup = vi.fn();
vi.mock('node:dns', () => ({ lookup }));

const { parseWebhookDestination, resolveWebhookAddress } = await import('@/lib/whatsapp/webhookEgress');

describe('customer webhook egress', () => {
  it('only accepts external HTTPS hostnames without embedded credentials', () => {
    expect(parseWebhookDestination('https://hooks.example.test/received').host).toBe('hooks.example.test');
    expect(() => parseWebhookDestination('http://hooks.example.test/received')).toThrow();
    expect(() => parseWebhookDestination('https://user:pass@hooks.example.test/received')).toThrow();
    expect(() => parseWebhookDestination('https://127.0.0.1/received')).toThrow();
  });

  it('rejects DNS answers that contain non-public addresses', async () => {
    lookup.mockImplementationOnce((_hostname, _options, callback) =>
      callback(null, [{ address: '10.0.0.7', family: 4 }, { address: '8.8.8.8', family: 4 }])
    );
    await expect(resolveWebhookAddress('hooks.example.test')).rejects.toThrow('public IPv4');
  });

  it('returns the public address that will be pinned for TLS', async () => {
    lookup.mockImplementationOnce((_hostname, _options, callback) =>
      callback(null, [{ address: '8.8.8.8', family: 4 }])
    );
    await expect(resolveWebhookAddress('hooks.example.test')).resolves.toBe('8.8.8.8');
  });
});
