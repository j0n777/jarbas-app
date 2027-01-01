// A throwaway HTTPS front for remote-phone-check.mjs, standing where Tailscale Serve stands: a self-signed certificate
// made in memory (trusted only by the browser that gets its fingerprint) and a pass-through to the gateway on loopback.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

// ---- just enough DER for one certificate ----
function der(tag, ...parts) {
  const body = Buffer.concat(parts);
  const n = body.length;
  const length = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}
const seq = (...p) => der(0x30, ...p);
const oid = (...bytes) => der(0x06, Buffer.from(bytes));
const utc = (date) => der(0x17, Buffer.from(`${date.toISOString().replace(/\D/g, '').slice(2, 14)}Z`));

export function selfSigned(host) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const algorithm = seq(oid(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02)); // ecdsa-with-SHA256
  const name = seq(der(0x31, seq(oid(0x55, 0x04, 0x03), der(0x0c, Buffer.from(host)))));
  const day = 24 * 60 * 60_000;
  const altName = seq(oid(0x55, 0x1d, 0x11), der(0x04, seq(der(0x82, Buffer.from(host)))));
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.concat([Buffer.from([1]), randomBytes(8)])),
    algorithm,
    name,
    seq(utc(new Date(Date.now() - day)), utc(new Date(Date.now() + day))),
    name,
    spki,
    der(0xa3, seq(altName)),
  );
  const cert = seq(tbs, algorithm, der(0x03, Buffer.from([0]), sign('sha256', tbs, privateKey)));
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    spkiHash: createHash('sha256').update(spki).digest('base64'),
  };
}

/** Listens on a free loopback port; `seen` collects the Host header of every request. */
export async function httpsFront(host, gatewayPort) {
  const { cert, key, spkiHash } = selfSigned(host);
  const seen = new Set();
  const server = https.createServer({ cert, key }, (req, res) => {
    seen.add(req.headers.host);
    const up = http.request({ host: '127.0.0.1', port: gatewayPort, method: req.method, path: req.url, headers: req.headers, agent: false }, (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      res.flushHeaders();
      answer.pipe(res);
      // the gateway cut a stream: cut the phone's too
      answer.on('close', () => res.end());
    });
    up.on('error', () => res.destroy());
    res.on('close', () => up.destroy());
    req.pipe(up);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    spkiHash,
    seen,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
