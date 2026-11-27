// Direcciones y códigos de los web services de ARCA (ex AFIP). Manual WSFEv1 (RG 4291).

export type ArcaEnv = 'homologacion' | 'produccion';

export const ARCA_URLS: Record<ArcaEnv, { wsaa: string; wsfe: string }> = {
  homologacion: {
    wsaa: 'https://wsaahomo.afip.gov.ar/ws/services/LoginCms',
    wsfe: 'https://wswhomo.afip.gov.ar/wsfev1/service.asmx',
  },
  produccion: {
    wsaa: 'https://wsaa.afip.gov.ar/ws/services/LoginCms',
    wsfe: 'https://servicios1.afip.gov.ar/wsfev1/service.asmx',
  },
};

// Tipos de comprobante
export const CBTE = {
  FACTURA_A: 1,
  NOTA_CREDITO_A: 3,
  FACTURA_B: 6,
  NOTA_CREDITO_B: 8,
  FACTURA_C: 11,
  NOTA_CREDITO_C: 13,
} as const;

// Tipo de documento del cliente
export const DOC = {
  CUIT: 80,
  DNI: 96,
  CONSUMIDOR_FINAL: 99, // sin identificar: el número va en 0
} as const;

// Condición frente al IVA de quien recibe el comprobante (obligatoria)
export const IVA_RECEPTOR = {
  RESPONSABLE_INSCRIPTO: 1,
  EXENTO: 4,
  CONSUMIDOR_FINAL: 5,
  MONOTRIBUTO: 6,
} as const;

export const CONCEPTO_PRODUCTOS = 1;

// Desde este importe hay que identificar al consumidor final (RG 5700/2025). Si ARCA lo actualiza, se cambia acá.
export const TOPE_CONSUMIDOR_FINAL = 10_000_000;
