import { lookup } from 'node:dns';
import { Agent } from 'node:https';
import { BlockList, isIP } from 'node:net';

const nonPublicIPv4 = new BlockList();
const reservedNetworks: Array<[string, number]> = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
for (const [address, prefix] of reservedNetworks) nonPublicIPv4.addSubnet(address, prefix);

export function parseWebhookDestination(value: unknown): URL {
  if (typeof value !== 'string') throw new Error('Webhook URL is required');
  const url = new URL(value);
  const hostname = url.hostname.replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.username || url.password || url.hash ||
      (url.port && url.port !== '443') || !hostname.includes('.') ||
      isIP(hostname.replace(/^\[|\]$/g, '')) || /\.(localhost|local|internal|home\.arpa)$/i.test(hostname)) {
    throw new Error('Use a public HTTPS hostname without credentials or a custom port');
  }
  return url;
}

export function resolveWebhookAddress(hostname: string): Promise<string> {
  return new Promise((resolve, reject) => {
    lookup(hostname, { family: 4, all: true }, (error, results) => {
      if (error || !results.length || results.some(({ address }) => nonPublicIPv4.check(address))) {
        reject(new Error('Webhook hostname requires a public IPv4 address'));
        return;
      }
      resolve(results[0].address);
    });
  });
}

export async function createWebhookAgent(url: URL): Promise<Agent> {
  const address = await resolveWebhookAddress(url.hostname);
  // Pass the checked address into the actual socket lookup. Keep the hostname
  // in the request so TLS verifies the destination's certificate.
  return new Agent({
    family: 4,
    autoSelectFamily: false,
    lookup: (_hostname, _options, callback) => callback(null, address, 4),
  });
}
