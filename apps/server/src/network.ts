import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { connect as netConnect } from 'node:net';
import { Agent } from 'undici';
import { ApiError } from './errors';

export interface NetworkPolicy { allowedPrivateOrigins?: readonly string[] }
export type HostResolver = (hostname: string) => Promise<readonly { address: string; family: 4 | 6 }[]>;
const deny = (message = 'Destination or request path violates the deployment network policy') => new ApiError('network_denied', 422, message);
const stripBrackets = (value: string) => value.replace(/^\[|\]$/g, '').toLowerCase();
const blocked = new BlockList(), privateAddresses = new BlockList(), globalV6 = new BlockList();
for (const [address, prefix] of [['0.0.0.0', 8], ['169.254.0.0', 16], ['192.0.0.0', 24], ['192.0.2.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) blocked.addSubnet(address, prefix, 'ipv4');
blocked.addAddress('100.100.100.200', 'ipv4');
blocked.addAddress('168.63.129.16', 'ipv4');
for (const [address, prefix] of [['::', 128], ['100::', 64], ['2001:db8::', 32], ['fe80::', 10], ['ff00::', 8]] as const) blocked.addSubnet(address, prefix, 'ipv6');
blocked.addSubnet('2002::', 16, 'ipv6');
blocked.addSubnet('2001::', 32, 'ipv6');
blocked.addAddress('fd00:ec2::254', 'ipv6');
for (const [address, prefix] of [['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16]] as const) privateAddresses.addSubnet(address, prefix, 'ipv4');
privateAddresses.addSubnet('fc00::', 7, 'ipv6');
privateAddresses.addAddress('::1', 'ipv6');
globalV6.addSubnet('2000::', 3, 'ipv6');

export function endpointURL(value: string, policy: NetworkPolicy = {}): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw deny('Enter a valid HTTP or HTTPS URL'); }
  const explicit = policy.allowedPrivateOrigins?.includes(url.origin) === true;
  if (url.username || url.password || url.hash || url.search) throw deny('URL must not contain a username, password, query parameters or fragment; enter credentials in the connection secret fields');
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw deny('Connection URLs support HTTP or HTTPS only');
  if (url.protocol === 'http:' && !explicit) throw deny('This HTTP URL is not authorized. Use HTTPS or ask the deployer to add the trusted exact origin (scheme, host and port) to GANYX_ALLOWED_PRIVATE_ORIGINS and restart the service; do not use plaintext HTTP on untrusted networks');
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

const defaultResolve: HostResolver = async hostname => (await lookup(hostname, { all: true, verbatim: true })).map(value => ({ address: value.address, family: value.family as 4 | 6 }));

/** Validate every DNS answer and connect to the chosen IP, never a second DNS lookup. No proxy or redirect delegation. */
export async function pinTarget(value: string, policy: NetworkPolicy = {}, resolve: HostResolver = defaultResolve, signal?: AbortSignal, ca?: string) {
  const baseURL = endpointURL(value, policy), hostname = stripBrackets(baseURL.hostname);
  const explicit = policy.allowedPrivateOrigins?.includes(baseURL.origin) === true;
  const family = isIP(hostname);
  let addresses: Awaited<ReturnType<HostResolver>>;
  signal?.throwIfAborted();
  try {
    if (family) addresses = [{ address: hostname, family: family as 4 | 6 }];
    else {
      const deadline = AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])]);
      addresses = await new Promise<Awaited<ReturnType<HostResolver>>>((complete, reject) => {
        const abort = () => reject(new ApiError('dns_failed', 422, 'Destination DNS resolution timed out or was cancelled'));
        deadline.addEventListener('abort', abort, { once: true });
        Promise.resolve().then(() => resolve(hostname)).then(complete, reject).finally(() => deadline.removeEventListener('abort', abort));
      });
    }
  }
  catch { throw new ApiError('dns_failed', 422, 'Ganyx could not resolve the destination hostname (failure, timeout or cancellation). Check server DNS and any VPN or routes required for private networks; browser access does not imply server access'); }
  signal?.throwIfAborted();
  if (!addresses.length || addresses.length > 128) throw deny();
  for (const record of addresses) {
    const version = isIP(record.address);
    if (!version || version !== record.family) throw deny();
    const kind = record.family === 4 ? 'ipv4' : 'ipv6';
    const isPrivate = privateAddresses.check(record.address, kind);
    if (stripBrackets(record.address).startsWith('::ffff:') || blocked.check(record.address, kind) ||
        (record.family === 6 && !globalV6.check(record.address, 'ipv6') && !isPrivate)) throw deny('Destination resolves to a protected or unsupported network address that cannot be allowlisted; use a normal service address');
    if (isPrivate && !explicit) throw deny('Destination resolves to an unauthorized private address. Ask the deployer to add the trusted exact origin (scheme, host and port) to GANYX_ALLOWED_PRIVATE_ORIGINS and restart the service');
  }
  const address = addresses[0]!.address;
  const dispatcher = new Agent({ connect(_options, callback) {
    const port = Number(baseURL.port || (baseURL.protocol === 'https:' ? 443 : 80));
    const secure = baseURL.protocol === 'https:';
    const socket = secure ? tlsConnect({ host: address, port, servername: isIP(hostname) ? undefined : hostname, ALPNProtocols: ['http/1.1'], ...(ca ? { ca } : {}) }) : netConnect({ host: address, port });
    let settled = false;
    const finish = (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('error', fail);
      if (error) { socket.destroy(); callback(error, null); } else callback(null, socket);
    };
    const fail = (error: Error) => finish(error);
    const timer = setTimeout(() => finish(new Error('Connection timed out')), 10_000);
    socket.once('error', fail);
    socket.once(secure ? 'secureConnect' : 'connect', () => finish(null));
  } });
  return { baseURL, address, dispatcher,
    url(path: string) {
      if (!/^\/?[A-Za-z0-9/_.%-]*$/.test(path)) throw deny();
      for (const segment of path.split('/')) {
        let decoded: string;
        try { decoded = decodeURIComponent(segment); } catch { throw deny(); }
        if (decoded === '.' || decoded === '..' || /[\\/\x00-\x1f\x7f]/.test(decoded)) throw deny();
      }
      const url = new URL(path.replace(/^\//, ''), baseURL);
      if (url.origin !== baseURL.origin || !url.pathname.startsWith(baseURL.pathname)) throw deny();
      return url;
    },
    async close() { await dispatcher.close(); },
  };
}
