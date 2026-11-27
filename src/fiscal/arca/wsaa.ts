// WSAA: autenticación. Se firma un "pedido de ticket" y ARCA devuelve token y firma, válidos unas 12 horas.
// ARCA no entrega un ticket nuevo mientras haya uno vigente: por eso SIEMPRE se guarda y se reutiliza.
import { ArcaEnv, ARCA_URLS } from './codes';
import { signCms } from './cms';
import { ArcaError, escapeXml, soapCall, tag, Transport } from './soap';

export interface AccessTicket {
  token: string;
  sign: string;
  expiresAt: string; // ISO
}

/** Dónde se guardan los tickets (archivo en las pruebas, base de datos en el sistema). Contienen datos secretos. */
export interface TicketStore {
  get(key: string): Promise<AccessTicket | null>;
  set(key: string, ticket: AccessTicket): Promise<void>;
}

export class MemoryTicketStore implements TicketStore {
  private readonly tickets = new Map<string, AccessTicket>();
  async get(key: string) {
    return this.tickets.get(key) ?? null;
  }
  async set(key: string, ticket: AccessTicket) {
    this.tickets.set(key, ticket);
  }
}

export interface Credentials {
  certPem: string;
  keyPem: string;
}

// Fecha con huso de Argentina (UTC-3, sin horario de verano)
export const argentinaDateTime = (d: Date) => new Date(d.getTime() - 3 * 3600_000).toISOString().slice(0, 19) + '-03:00';

export function buildTicketRequest(service: string, now = new Date()): string {
  const margin = 10 * 60_000; // tolera relojes un poco corridos
  return (
    '<?xml version="1.0" encoding="UTF-8"?><loginTicketRequest version="1.0"><header>' +
    `<uniqueId>${Math.floor(now.getTime() / 1000)}</uniqueId>` +
    `<generationTime>${argentinaDateTime(new Date(now.getTime() - margin))}</generationTime>` +
    `<expirationTime>${argentinaDateTime(new Date(now.getTime() + margin))}</expirationTime>` +
    `</header><service>${escapeXml(service)}</service></loginTicketRequest>`
  );
}

export class Wsaa {
  private readonly pending = new Map<string, Promise<AccessTicket>>();
  // además del guardado: si la base falla justo después de pedirlo, el ticket no se pierde
  private readonly issued = new Map<string, AccessTicket>();

  constructor(
    private readonly env: ArcaEnv,
    private readonly credentials: Credentials,
    private readonly store: TicketStore,
    private readonly transport: Transport,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** Ticket vigente para un servicio ("wsfe"); si no hay o está por vencer, pide uno. */
  ticket(service: string, cacheKey: string): Promise<AccessTicket> {
    const key = `${this.env}:${cacheKey}:${service}`;
    // Dos cobros al mismo tiempo no deben pedir dos tickets: comparten el mismo pedido
    let running = this.pending.get(key);
    if (!running) {
      running = this.resolve(service, key).finally(() => this.pending.delete(key));
      this.pending.set(key, running);
    }
    return running;
  }

  private async resolve(service: string, key: string): Promise<AccessTicket> {
    const now = this.clock();
    const usable = (t: AccessTicket | null | undefined) => !!t && new Date(t.expiresAt).getTime() - now.getTime() > 5 * 60_000;
    const recent = this.issued.get(key);
    if (usable(recent)) return recent;
    const saved = await this.store.get(key);
    if (usable(saved)) return saved;

    const cms = signCms(Buffer.from(buildTicketRequest(service, now), 'utf8'), this.credentials.certPem, this.credentials.keyPem, now);
    const xml = await soapCall(
      this.transport,
      ARCA_URLS[this.env].wsaa,
      '',
      `<wsaa:loginCms><wsaa:in0>${cms.toString('base64')}</wsaa:in0></wsaa:loginCms>`,
      'xmlns:wsaa="http://wsaa.view.sua.dvadac.desein.afip.gov"',
    );
    const response = tag(xml, 'loginCmsReturn'); // trae otro XML adentro
    const token = response && tag(response, 'token');
    const sign = response && tag(response, 'sign');
    const expiresAt = response && tag(response, 'expirationTime');
    if (!token || !sign || !expiresAt) throw new ArcaError('ARCA no devolvió un ticket de acceso', 'wsaa');

    const ticket: AccessTicket = { token, sign, expiresAt: new Date(expiresAt).toISOString() };
    this.issued.set(key, ticket);
    await this.store.set(key, ticket);
    return ticket;
  }
}
