// SOAP y XML sin dependencias: ARCA responde estructuras simples y conocidas.
import { request } from 'https';

/** Error de comunicación o rechazo de ARCA, con un mensaje que se le puede mostrar a una persona. */
export class ArcaError extends Error {
  constructor(
    message: string,
    readonly code: string = 'arca',
    /** true: no se sabe si ARCA llegó a procesar el pedido (corte o demora). Antes de reintentar hay que consultar. */
    readonly uncertain = false,
  ) {
    super(message);
    this.name = 'ArcaError';
  }
}

export const escapeXml = (value: unknown) =>
  String(value).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]);

export const unescapeXml = (value: string) =>
  value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');

/** Contenido de cada etiqueta con ese nombre (sin importar el prefijo). No sirve para etiquetas anidadas en sí mismas. */
export function tags(xml: string, name: string): string[] {
  const re = new RegExp(`<(?:[\\w-]+:)?${name}(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>)`, 'g');
  return [...xml.matchAll(re)].map((m) => m[1] ?? '');
}

export const tag = (xml: string, name: string): string | undefined => {
  const found = tags(xml, name)[0];
  return found === undefined ? undefined : unescapeXml(found.trim());
};

export interface SoapResponse {
  status: number;
  body: string;
}
export type Transport = (url: string, action: string, envelope: string) => Promise<SoapResponse>;

/** Envío por HTTPS. Los certificados del servidor se verifican siempre. */
export const httpsTransport =
  (options: { timeoutMs?: number; ciphers?: string } = {}): Transport =>
  (url, action, envelope) =>
    new Promise((resolve, reject) => {
      const data = Buffer.from(envelope, 'utf8');
      const req = request(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `"${action}"`, 'Content-Length': data.length },
          timeout: options.timeoutMs ?? 30_000,
          ...(options.ciphers ? { ciphers: options.ciphers } : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
          res.on('error', (e) => reject(new ArcaError(`Se cortó la respuesta de ARCA: ${e.message}`, 'red', true)));
        },
      );
      req.on('timeout', () => req.destroy(new Error('ARCA no respondió a tiempo')));
      req.on('error', (e: NodeJS.ErrnoException) => reject(new ArcaError(`No se pudo comunicar con ARCA: ${e.message}`, 'red', true)));
      req.end(data);
    });

export async function soapCall(transport: Transport, url: string, action: string, body: string, namespaces = ''): Promise<string> {
  const envelope =
    '<?xml version="1.0" encoding="utf-8"?>' +
    `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" ${namespaces}><soap:Header/><soap:Body>${body}</soap:Body></soap:Envelope>`;
  const res = await transport(url, action, envelope);
  const fault = tag(res.body, 'faultstring');
  if (fault) {
    const code = (tag(res.body, 'faultcode') ?? 'soap').replace(/^[\w-]+:/, '');
    throw new ArcaError(fault, code);
  }
  if (res.status !== 200) throw new ArcaError(`ARCA respondió con el estado ${res.status}`, 'http', true);
  return res.body;
}
