// Código QR obligatorio de los comprobantes electrónicos (RG 4892): una dirección de ARCA con los datos en base64.
import { Voucher } from './voucher';

export function qrUrl(data: { cuit: string; pointOfSale: number; number: number; cae: string; voucher: Voucher }): string {
  const { voucher } = data;
  const d = voucher.date;
  const payload = {
    ver: 1,
    fecha: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`,
    cuit: Number(data.cuit),
    ptoVta: data.pointOfSale,
    tipoCmp: voucher.type,
    nroCmp: data.number,
    importe: voucher.total,
    moneda: 'PES',
    ctz: 1,
    tipoDocRec: voucher.receiver.docType,
    nroDocRec: Number(voucher.receiver.docNumber),
    tipoCodAut: 'E', // autorizado con CAE
    codAut: Number(data.cae),
  };
  return `https://www.afip.gob.ar/fe/qr/?p=${Buffer.from(JSON.stringify(payload)).toString('base64')}`;
}
