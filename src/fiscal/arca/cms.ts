// Firma CMS (PKCS#7 "SignedData") que pide el WSAA de ARCA: el pedido de acceso va firmado con el certificado del
// facturador. Se arma acá, sin dependencias (igual que la firma de Cloudflare R2 en `storage/`).
import { createHash, createPrivateKey, sign, X509Certificate } from 'crypto';

// ---------- DER (lo mínimo) ----------
function length(n: number): Buffer {
  if (n < 128) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

export function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
}

const seq = (...p: Buffer[]) => der(0x30, ...p);
// En DER los elementos de un conjunto van ordenados por sus bytes
const set = (...p: Buffer[]) => der(0x31, ...[...p].sort(Buffer.compare));
const int = (n: number) => der(0x02, Buffer.from([n]));
const octets = (b: Buffer) => der(0x04, b);
const NULL = Buffer.from([0x05, 0x00]);

export function oid(dotted: string): Buffer {
  const [a, b, ...rest] = dotted.split('.').map(Number);
  const bytes = [a * 40 + b];
  for (const n of rest) {
    const chunk = [n % 128];
    for (let v = Math.floor(n / 128); v > 0; v = Math.floor(v / 128)) chunk.unshift((v % 128) | 0x80);
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
}

/** Lee el elemento que empieza en `at`: dónde está su contenido y dónde termina. */
export function readDer(buf: Buffer, at = 0): { tag: number; start: number; body: number; end: number } {
  const tag = buf[at];
  let len = buf[at + 1];
  let body = at + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[body++];
  }
  return { tag, start: at, body, end: body + len };
}

/** Emisor y número de serie del certificado, tal cual están codificados (identifican al firmante). */
function issuerAndSerial(cert: Buffer): { issuer: Buffer; serial: Buffer } {
  const certificate = readDer(cert);
  const tbs = readDer(cert, certificate.body);
  let field = readDer(cert, tbs.body);
  if (field.tag === 0xa0) field = readDer(cert, field.end); // versión (opcional)
  const serial = cert.subarray(field.start, field.end);
  const algorithm = readDer(cert, field.end);
  const issuer = readDer(cert, algorithm.end);
  return { issuer: cert.subarray(issuer.start, issuer.end), serial };
}

const OID = {
  data: '1.2.840.113549.1.7.1',
  signedData: '1.2.840.113549.1.7.2',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingTime: '1.2.840.113549.1.9.5',
  sha256: '2.16.840.1.101.3.4.2.1',
  rsa: '1.2.840.113549.1.1.1',
};

const utcTime = (d: Date) => der(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z', 'ascii'));

/** Devuelve el CMS firmado (DER) con el contenido incluido. `certPem` y `keyPem` son los del certificado de ARCA. */
export function signCms(content: Buffer, certPem: string, keyPem: string, now = new Date()): Buffer {
  const certificate = new X509Certificate(certPem);
  const key = createPrivateKey(keyPem);
  if (!certificate.checkPrivateKey(key)) throw new Error('El certificado no corresponde a esa clave privada');

  const digestAlgorithm = seq(oid(OID.sha256), NULL);
  const attribute = (id: string, value: Buffer) => seq(oid(id), set(value));
  const attributes = set(
    attribute(OID.contentType, oid(OID.data)),
    attribute(OID.signingTime, utcTime(now)),
    attribute(OID.messageDigest, octets(createHash('sha256').update(content).digest())),
  );
  // Se firma el conjunto de atributos; dentro del mensaje viaja con la etiqueta [0]
  const signature = sign('sha256', attributes, key);
  const taggedAttributes = Buffer.concat([Buffer.from([0xa0]), attributes.subarray(1)]);

  const { issuer, serial } = issuerAndSerial(certificate.raw);
  const signerInfo = seq(int(1), seq(issuer, serial), digestAlgorithm, taggedAttributes, seq(oid(OID.rsa), NULL), octets(signature));

  const signedData = seq(
    int(1),
    set(digestAlgorithm),
    seq(oid(OID.data), der(0xa0, octets(content))),
    der(0xa0, certificate.raw),
    set(signerInfo),
  );
  return seq(oid(OID.signedData), der(0xa0, signedData));
}
