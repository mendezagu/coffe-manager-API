// WSFEv1: factura electrónica (comprobantes A, B y C, sin detalle de renglones).
import { ArcaEnv, ARCA_URLS, CONCEPTO_PRODUCTOS } from './codes';
import { ArcaError, escapeXml, soapCall, tag, tags, Transport } from './soap';
import { Voucher } from './voucher';
import { AccessTicket } from './wsaa';

const NS = 'http://ar.gov.afip.dif.FEV1/';

export interface ArcaMessage {
  code: string;
  message: string;
}
export interface CaeResult {
  approved: boolean;
  cae: string | null;
  caeExpires: string | null; // aaaammdd
  number: number;
  /** Observaciones y errores que devolvió ARCA (también puede haber avisos en un comprobante aprobado). */
  messages: ArcaMessage[];
}

const messagesOf = (xml: string, list: string, item: string): ArcaMessage[] =>
  tags(xml, list).flatMap((block) => tags(block, item).map((m) => ({ code: tag(m, 'Code') ?? '', message: tag(m, 'Msg') ?? '' })));

const field = (name: string, value: unknown) => `<${name}>${escapeXml(value)}</${name}>`;
const money = (n: number) => n.toFixed(2);

export function voucherXml(voucher: Voucher, number: number): string {
  const assoc = voucher.creditOf
    ? `<CbtesAsoc><CbteAsoc>${field('Tipo', voucher.creditOf.type)}${field('PtoVta', voucher.creditOf.pointOfSale)}${field('Nro', voucher.creditOf.number)}` +
      `${voucher.creditOf.date ? field('CbteFch', voucher.creditOf.date) : ''}</CbteAsoc></CbtesAsoc>`
    : '';
  const iva = voucher.ivaLines.length
    ? `<Iva>${voucher.ivaLines.map((l) => `<AlicIva>${field('Id', l.id)}${field('BaseImp', money(l.base))}${field('Importe', money(l.amount))}</AlicIva>`).join('')}</Iva>`
    : '';
  // El orden de los campos es el que define el servicio: no cambiarlo
  return (
    '<FECAEDetRequest>' +
    field('Concepto', CONCEPTO_PRODUCTOS) +
    field('DocTipo', voucher.receiver.docType) +
    field('DocNro', voucher.receiver.docNumber) +
    field('CbteDesde', number) +
    field('CbteHasta', number) +
    field('CbteFch', voucher.date) +
    field('ImpTotal', money(voucher.total)) +
    field('ImpTotConc', money(0)) +
    field('ImpNeto', money(voucher.net)) +
    field('ImpOpEx', money(voucher.exempt)) +
    field('ImpTrib', money(0)) +
    field('ImpIVA', money(voucher.iva)) +
    field('MonId', 'PES') +
    field('MonCotiz', 1) +
    field('CondicionIVAReceptorId', voucher.receiver.ivaCondition) +
    assoc +
    iva +
    '</FECAEDetRequest>'
  );
}

export class Wsfe {
  constructor(
    private readonly env: ArcaEnv,
    private readonly cuit: string,
    private readonly ticket: () => Promise<AccessTicket>,
    private readonly transport: Transport,
  ) {}

  private async call(method: string, inner: string, auth = true): Promise<string> {
    let credentials = '';
    if (auth) {
      const t = await this.ticket();
      credentials = `<Auth>${field('Token', t.token)}${field('Sign', t.sign)}${field('Cuit', this.cuit)}</Auth>`;
    }
    return soapCall(this.transport, ARCA_URLS[this.env].wsfe, NS + method, `<${method} xmlns="${NS}">${credentials}${inner}</${method}>`);
  }

  /** Los errores generales (autorización, datos) cortan la operación. */
  private assertNoErrors(xml: string) {
    const errors = messagesOf(xml, 'Errors', 'Err');
    if (errors.length) throw new ArcaError(errors.map((e) => `${e.code}: ${e.message}`).join(' · '), errors[0].code);
  }

  /** Estado de los servidores de ARCA (no necesita autenticación). */
  async status() {
    const xml = await this.call('FEDummy', '', false);
    return { app: tag(xml, 'AppServer'), db: tag(xml, 'DbServer'), auth: tag(xml, 'AuthServer') };
  }

  /** Último número autorizado para un punto de venta y tipo (0 si todavía no hay). */
  async lastNumber(pointOfSale: number, type: number): Promise<number> {
    const xml = await this.call('FECompUltimoAutorizado', field('PtoVta', pointOfSale) + field('CbteTipo', type));
    this.assertNoErrors(xml);
    const n = Number(tag(xml, 'CbteNro'));
    if (!Number.isInteger(n) || n < 0) throw new ArcaError('ARCA no informó el último número', 'respuesta', true);
    return n;
  }

  /** Pide el CAE de un comprobante con el número indicado. */
  async authorize(pointOfSale: number, number: number, voucher: Voucher): Promise<CaeResult> {
    const xml = await this.call(
      'FECAESolicitar',
      `<FeCAEReq><FeCabReq>${field('CantReg', 1)}${field('PtoVta', pointOfSale)}${field('CbteTipo', voucher.type)}</FeCabReq>` +
        `<FeDetReq>${voucherXml(voucher, number)}</FeDetReq></FeCAEReq>`,
    );
    const detail = tags(xml, 'FECAEDetResponse')[0];
    const messages = [...messagesOf(xml, 'Errors', 'Err'), ...(detail ? messagesOf(detail, 'Observaciones', 'Obs') : [])];
    if (!detail) {
      if (messages.length) return { approved: false, cae: null, caeExpires: null, number, messages };
      throw new ArcaError('ARCA no devolvió el resultado del comprobante', 'respuesta', true);
    }
    const cae = tag(detail, 'CAE') || null;
    const approved = tag(detail, 'Resultado') === 'A' && !!cae;
    return { approved, cae: approved ? cae : null, caeExpires: approved ? tag(detail, 'CAEFchVto') || null : null, number, messages };
  }

  /**
   * Busca un comprobante ya autorizado. Sirve para no emitir dos veces: si se cortó la conexión al pedir el CAE,
   * se consulta ese número antes de reintentar. null si ARCA no lo tiene.
   */
  async find(pointOfSale: number, type: number, number: number) {
    const xml = await this.call('FECompConsultar', `<FeCompConsReq>${field('CbteTipo', type)}${field('CbteNro', number)}${field('PtoVta', pointOfSale)}</FeCompConsReq>`);
    const result = tags(xml, 'ResultGet')[0];
    if (!result) {
      const errors = messagesOf(xml, 'Errors', 'Err');
      if (errors.some((e) => e.code === '602')) return null; // 602: no existen datos
      this.assertNoErrors(xml);
      throw new ArcaError('ARCA no devolvió el comprobante consultado', 'respuesta', true);
    }
    return {
      cae: tag(result, 'CodAutorizacion') || null,
      caeExpires: tag(result, 'FchVto') || null,
      date: tag(result, 'CbteFch') ?? '',
      total: Number(tag(result, 'ImpTotal')),
      docType: Number(tag(result, 'DocTipo')),
      docNumber: tag(result, 'DocNro') ?? '',
    };
  }

  /** Puntos de venta habilitados para web services. */
  async pointsOfSale() {
    const xml = await this.call('FEParamGetPtosVenta', '');
    const errors = messagesOf(xml, 'Errors', 'Err');
    if (errors.length && !errors.every((e) => e.code === '602')) this.assertNoErrors(xml);
    return tags(xml, 'PtoVenta').map((p) => ({ number: Number(tag(p, 'Nro')), kind: tag(p, 'EmisionTipo') ?? '', blocked: tag(p, 'Bloqueado') === 'S' }));
  }

  /** Condiciones de IVA del receptor admitidas para una clase de comprobante ("C", "B"…). */
  async receiverConditions(voucherClass: string) {
    const xml = await this.call('FEParamGetCondicionIvaReceptor', field('ClaseCmp', voucherClass));
    this.assertNoErrors(xml);
    return tags(xml, 'CondicionIvaReceptor').map((c) => ({ id: Number(tag(c, 'Id')), name: tag(c, 'Desc') ?? '' }));
  }
}
