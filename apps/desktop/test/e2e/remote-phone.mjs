// A simulated phone for remote-check.mjs: a software passkey (node:crypto) and HTTP against the gateway's loopback port,
// with the headers Tailscale Serve would forward (Host, Origin).
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { request } from 'node:http';

const b64 = (b) => b.toString('base64url');
const sha256 = (b) => createHash('sha256').update(b).digest();

/** The CBOR a registration needs: maps, byte strings, text and small integers. */
function cbor(v) {
  const head = (major, n) => (n < 24 ? Buffer.from([(major << 5) | n]) : n < 256 ? Buffer.from([(major << 5) | 24, n]) : Buffer.from([(major << 5) | 25, n >> 8, n & 255]));
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  const entries = v instanceof Map ? [...v] : Object.entries(v);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}

export class Phone {
  cookies = new Map();
  /** Every cookie value ever received (the test looks for them on disk). */
  secrets = [];
  credentialId = randomBytes(16);
  #keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  #counter = 0;

  constructor(port, host) {
    this.port = port;
    this.host = host;
    this.origin = `https://${host}`;
  }

  #authData(flags, tail = Buffer.alloc(0)) {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.#counter);
    return Buffer.concat([sha256(this.host), Buffer.from([flags]), counter, tail]);
  }

  #clientData(type, challenge) {
    return Buffer.from(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false }));
  }

  #credential(response) {
    return { id: b64(this.credentialId), rawId: b64(this.credentialId), type: 'public-key', clientExtensionResults: {}, response };
  }

  attestation(challenge) {
    const jwk = this.#keys.publicKey.export({ format: 'jwk' });
    const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
    // user present + verified + attested credential data
    const authData = this.#authData(0x45, Buffer.concat([Buffer.alloc(16), Buffer.from([0, this.credentialId.length]), this.credentialId, cose]));
    return this.#credential({ clientDataJSON: b64(this.#clientData('webauthn.create', challenge)), attestationObject: b64(cbor({ fmt: 'none', attStmt: {}, authData })), transports: ['internal'] });
  }

  assertion(challenge) {
    this.#counter++;
    const clientData = this.#clientData('webauthn.get', challenge);
    const authData = this.#authData(0x05);
    const signature = sign('sha256', Buffer.concat([authData, sha256(clientData)]), this.#keys.privateKey);
    return this.#credential({ clientDataJSON: b64(clientData), authenticatorData: b64(authData), signature: b64(signature) });
  }

  #headers(method) {
    const cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    return {
      host: this.host,
      ...(cookie ? { cookie } : {}),
      ...(method === 'POST' ? { origin: this.origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' } : {}),
    };
  }

  send(method, url, body) {
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: this.port, method, path: url, headers: this.#headers(method), agent: false, timeout: 20_000 }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          for (const c of res.headers['set-cookie'] ?? []) {
            const pair = c.split(';')[0];
            const at = pair.indexOf('=');
            const value = pair.slice(at + 1);
            if (value) {
              this.cookies.set(pair.slice(0, at), value);
              this.secrets.push(value);
            } else this.cookies.delete(pair.slice(0, at));
          }
          const text = Buffer.concat(chunks).toString('utf8');
          let json;
          try {
            json = JSON.parse(text);
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode, text, json });
        });
      });
      req.on('timeout', () => req.destroy(new Error(`${method} ${url}: no answer`)));
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  get = (url) => this.send('GET', url);
  post = (url, body = {}) => this.send('POST', url, body);

  async login() {
    const start = await this.post('/api/login/start');
    if (start.status !== 200) return start;
    return this.post('/api/login/finish', { assertion: this.assertion(start.json.options.challenge) });
  }

  /** The whole approval: the challenge, the assertion and the answer. Returns the last reply. */
  async approve(id) {
    const start = await this.post('/api/card/approve/start', { id, kind: 'permission' });
    if (start.status !== 200) return start;
    this.lastAssertion = this.assertion(start.json.options.challenge);
    return this.post('/api/card/approve/finish', { id, kind: 'permission', assertion: this.lastAssertion });
  }

  /** The event stream: `state` is the last state sent, `ended` turns true when the server closes it. */
  events() {
    const stream = { status: undefined, state: undefined, count: 0, ended: false, close: () => {} };
    let buffer = '';
    const req = request({ host: '127.0.0.1', port: this.port, method: 'GET', path: '/api/events', headers: this.#headers('GET'), agent: false }, (res) => {
      stream.status = res.statusCode;
      res.setEncoding('utf8');
      res.on('data', (d) => {
        buffer += d;
        let at;
        while ((at = buffer.indexOf('\n\n')) >= 0) {
          const event = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          const data = /^event: state\ndata: (.*)$/s.exec(event)?.[1];
          if (data) {
            stream.state = JSON.parse(data);
            stream.count++;
          }
        }
      });
      res.on('close', () => (stream.ended = true));
    });
    req.on('error', () => (stream.ended = true));
    req.end();
    stream.close = () => req.destroy();
    return stream;
  }
}
