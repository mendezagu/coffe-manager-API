// Arma los datos de un comprobante a partir de una venta. Los precios del sistema ya incluyen el IVA.
import { CBTE, DOC, IVA_RECEPTOR, TOPE_CONSUMIDOR_FINAL } from './codes';
import { ArcaError } from './soap';

export type IssuerCondition = 'monotributo' | 'responsable_inscripto' | 'exento';

export interface Receiver {
  docType: number;
  docNumber: string; // solo dígitos; "0" para consumidor final sin identificar
  ivaCondition: number; // IVA_RECEPTOR
}

export const FINAL_CONSUMER: Receiver = { docType: DOC.CONSUMIDOR_FINAL, docNumber: '0', ivaCondition: IVA_RECEPTOR.CONSUMIDOR_FINAL };

export type IvaRate = 0 | 10.5 | 21 | 27;
const IVA_IDS: Record<IvaRate, number> = { 0: 3, 10.5: 4, 21: 5, 27: 6 };

export interface VoucherInput {
  issuer: IssuerCondition;
  receiver: Receiver;
  /** Renglones con el importe final (con IVA). `ivaRate` solo se usa si el emisor es responsable inscripto. */
  lines: { amount: number; ivaRate?: IvaRate }[];
  date: Date;
  /** Nota de crédito: el comprobante que anula. */
  creditOf?: { type: number; pointOfSale: number; number: number; date?: string };
}

export interface Voucher {
  type: number;
  receiver: Receiver;
  date: string; // aaaammdd (hora de Argentina)
  total: number;
  net: number;
  iva: number;
  exempt: number;
  ivaLines: { id: number; base: number; amount: number }[];
  creditOf?: VoucherInput['creditOf'];
}

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
export const arcaDate = (d: Date) => new Date(d.getTime() - 3 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');

/** Letra del comprobante según quién emite y quién recibe. */
export function voucherType(issuer: IssuerCondition, receiver: Receiver, credit = false): number {
  if (issuer !== 'responsable_inscripto') return credit ? CBTE.NOTA_CREDITO_C : CBTE.FACTURA_C;
  // Un responsable inscripto emite A a otro inscripto o a un monotributista; al resto, B
  const a = receiver.ivaCondition === IVA_RECEPTOR.RESPONSABLE_INSCRIPTO || receiver.ivaCondition === IVA_RECEPTOR.MONOTRIBUTO;
  if (a) return credit ? CBTE.NOTA_CREDITO_A : CBTE.FACTURA_A;
  return credit ? CBTE.NOTA_CREDITO_B : CBTE.FACTURA_B;
}

export function validCuit(value: string): boolean {
  if (!/^\d{11}$/.test(value)) return false;
  const sum = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2].reduce((s, w, i) => s + w * Number(value[i]), 0);
  const check = 11 - (sum % 11);
  return Number(value[10]) === (check === 11 ? 0 : check === 10 ? 9 : check);
}

export function buildVoucher(input: VoucherInput): Voucher {
  const { receiver, lines } = input;
  const total = round2(lines.reduce((s, l) => s + l.amount, 0));
  if (!(total > 0)) throw new ArcaError('El comprobante tiene que ser por un importe mayor a cero', 'datos');

  const type = voucherType(input.issuer, receiver, !!input.creditOf);
  const isA = type === CBTE.FACTURA_A || type === CBTE.NOTA_CREDITO_A;
  const anonymous = receiver.docType === DOC.CONSUMIDOR_FINAL;

  if (anonymous && Number(receiver.docNumber) !== 0) throw new ArcaError('Sin tipo de documento, el número va en cero', 'datos');
  if (!anonymous && !/^[1-9]\d{6,10}$/.test(receiver.docNumber)) throw new ArcaError('El número de documento del cliente no es válido', 'datos');
  if (receiver.docType === DOC.CUIT && !validCuit(receiver.docNumber)) throw new ArcaError('El CUIT del cliente no es válido', 'datos');
  if (isA && receiver.docType !== DOC.CUIT) throw new ArcaError('Para la factura A hace falta el CUIT del cliente', 'datos');
  if (anonymous && total >= TOPE_CONSUMIDOR_FINAL) throw new ArcaError('Por este importe hay que identificar al cliente', 'datos');

  const voucher: Voucher = { type, receiver, date: arcaDate(input.date), total, net: total, iva: 0, exempt: 0, ivaLines: [], creditOf: input.creditOf };
  if (input.issuer !== 'responsable_inscripto') return voucher; // factura C: no se discrimina IVA

  const gross = new Map<IvaRate, number>();
  for (const line of lines) {
    const rate = line.ivaRate ?? 21;
    gross.set(rate, (gross.get(rate) ?? 0) + line.amount);
  }
  voucher.ivaLines = [...gross].map(([rate, amount]) => {
    const base = round2(amount / (1 + rate / 100));
    return { id: IVA_IDS[rate], base, amount: round2(round2(amount) - base) };
  });
  voucher.net = round2(voucher.ivaLines.reduce((s, l) => s + l.base, 0));
  voucher.iva = round2(voucher.ivaLines.reduce((s, l) => s + l.amount, 0));
  return voucher;
}
