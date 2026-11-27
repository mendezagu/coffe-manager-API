import { createPublicKey, createVerify, X509Certificate } from 'crypto';
import { CBTE, DOC, IVA_RECEPTOR } from './codes';
import { readDer, signCms } from './cms';
import { issueVoucher } from './issue';
import { qrUrl } from './qr';
import { ArcaError, Transport } from './soap';
import { TEST_CERT, TEST_KEY } from './test-certificate.fixture';
import { buildVoucher, FINAL_CONSUMER, validCuit, voucherType } from './voucher';
import { argentinaDateTime, buildTicketRequest, MemoryTicketStore, Wsaa } from './wsaa';
import { voucherXml, Wsfe } from './wsfe';

const NOW = new Date('2026-11-27T18:30:00Z');
const sale = (amount = 12100) => buildVoucher({ issuer: 'monotributo', receiver: FINAL_CONSUMER, lines: [{ amount }], date: NOW });
const ok = (body: string) => ({ status: 200, body: `<soap:Envelope><soap:Body>${body}</soap:Body></soap:Envelope>` });

describe('Firma para el WSAA', () => {
  it('el CMS lleva el contenido y una firma que verifica con el certificado', () => {
    const content = Buffer.from('<loginTicketRequest/>');
    const cms = signCms(content, TEST_CERT, TEST_KEY, NOW);
    expect(cms.includes(content)).toBe(true);
    expect(cms.includes(new X509Certificate(TEST_CERT).raw)).toBe(true);

    // La firma (último bloque del mensaje) es sobre los atributos firmados, que viajan con la etiqueta [0]
    const at = cms.lastIndexOf(Buffer.from([0x04, 0x82, 0x01, 0x00]));
    const signature = cms.subarray(at + 4, at + 4 + 256);
    const marker = Buffer.from('06092a864886f70d010903', 'hex'); // primer atributo: contentType
    let start = cms.indexOf(marker);
    while (start > 0 && cms[start] !== 0xa0) start--;
    const field = readDer(cms, start);
    const attributes = Buffer.concat([Buffer.from([0x31]), cms.subarray(start + 1, field.end)]);
    expect(createVerify('sha256').update(attributes).verify(createPublicKey(TEST_CERT), signature)).toBe(true);
  });

  it('rechaza una clave que no es la del certificado', () => {
    const other = require('crypto').generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    expect(() => signCms(Buffer.from('x'), TEST_CERT, other)).toThrow('no corresponde');
  });

  it('arma el pedido de ticket con hora de Argentina', () => {
    expect(argentinaDateTime(NOW)).toBe('2026-11-27T15:30:00-03:00');
    expect(buildTicketRequest('wsfe', NOW)).toContain('<service>wsfe</service>');
  });
});

describe('Ticket de acceso', () => {
  const login = (expires: string) =>
    ok(`<loginCmsResponse><loginCmsReturn>&lt;loginTicketResponse&gt;&lt;header&gt;&lt;expirationTime&gt;${expires}&lt;/expirationTime&gt;&lt;/header&gt;&lt;credentials&gt;&lt;token&gt;TOKEN&lt;/token&gt;&lt;sign&gt;FIRMA&lt;/sign&gt;&lt;/credentials&gt;&lt;/loginTicketResponse&gt;</loginCmsReturn></loginCmsResponse>`);

  it('pide uno solo, aunque lleguen dos cobros juntos, y lo reutiliza', async () => {
    const transport = jest.fn<ReturnType<Transport>, Parameters<Transport>>(async () => login('2026-11-28T03:30:00-03:00'));
    const wsaa = new Wsaa('homologacion', { certPem: TEST_CERT, keyPem: TEST_KEY }, new MemoryTicketStore(), transport, () => NOW);
    const [a, b] = await Promise.all([wsaa.ticket('wsfe', '20000000001'), wsaa.ticket('wsfe', '20000000001')]);
    await wsaa.ticket('wsfe', '20000000001');
    expect(a).toEqual(b);
    expect(a.token).toBe('TOKEN');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('no vuelve a pedirlo aunque el guardado no lo recuerde', async () => {
    const transport = jest.fn<ReturnType<Transport>, Parameters<Transport>>(async () => login('2026-11-28T03:30:00-03:00'));
    const forgetful = { get: async () => null, set: async () => undefined };
    const wsaa = new Wsaa('homologacion', { certPem: TEST_CERT, keyPem: TEST_KEY }, forgetful, transport, () => NOW);
    await wsaa.ticket('wsfe', 'x');
    await wsaa.ticket('wsfe', 'x');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('informa el motivo cuando ARCA lo rechaza', async () => {
    const transport: Transport = async () => ({ status: 500, body: '<soapenv:Fault><faultcode>ns1:cms.cert.untrusted</faultcode><faultstring>Certificado no emitido por AC de confianza</faultstring></soapenv:Fault>' });
    const wsaa = new Wsaa('homologacion', { certPem: TEST_CERT, keyPem: TEST_KEY }, new MemoryTicketStore(), transport, () => NOW);
    await expect(wsaa.ticket('wsfe', 'x')).rejects.toMatchObject({ code: 'cms.cert.untrusted', message: 'Certificado no emitido por AC de confianza' });
  });
});

describe('Armado de comprobantes', () => {
  it('monotributo emite factura C sin discriminar IVA', () => {
    expect(sale(12100)).toMatchObject({ type: CBTE.FACTURA_C, total: 12100, net: 12100, iva: 0, ivaLines: [], date: '20261127' });
  });

  it('responsable inscripto separa el IVA incluido en el precio, por alícuota', () => {
    const v = buildVoucher({ issuer: 'responsable_inscripto', receiver: FINAL_CONSUMER, lines: [{ amount: 12100 }, { amount: 1105, ivaRate: 10.5 }], date: NOW });
    expect(v).toMatchObject({ type: CBTE.FACTURA_B, total: 13205, net: 11000, iva: 2205 });
    expect(v.net + v.iva).toBeCloseTo(v.total, 2);
  });

  it('elige A para clientes inscriptos y la nota de crédito que corresponde', () => {
    const company = { docType: DOC.CUIT, docNumber: '30000000007', ivaCondition: IVA_RECEPTOR.RESPONSABLE_INSCRIPTO };
    expect(voucherType('responsable_inscripto', company)).toBe(CBTE.FACTURA_A);
    expect(voucherType('monotributo', company, true)).toBe(CBTE.NOTA_CREDITO_C);
  });

  it('valida los datos del cliente', () => {
    expect(validCuit('30000000007')).toBe(true);
    expect(validCuit('30000000008')).toBe(false);
    expect(() => sale(0)).toThrow('mayor a cero');
    expect(() => sale(10_000_000)).toThrow('identificar al cliente');
  });

  it('respeta el orden de campos del servicio y escribe los importes con dos decimales', () => {
    const xml = voucherXml(sale(100.5), 7);
    const order = ['Concepto', 'DocTipo', 'DocNro', 'CbteDesde', 'CbteHasta', 'CbteFch', 'ImpTotal', 'ImpTotConc', 'ImpNeto', 'ImpOpEx', 'ImpTrib', 'ImpIVA', 'MonId', 'MonCotiz', 'CondicionIVAReceptorId'];
    const positions = order.map((n) => xml.indexOf(`<${n}>`));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(xml).toContain('<ImpTotal>100.50</ImpTotal>');
    expect(xml).not.toContain('<Iva>');
  });

  it('arma el QR con los datos del comprobante', () => {
    const url = qrUrl({ cuit: '20000000001', pointOfSale: 3, number: 15, cae: '75123456789012', voucher: sale(500) });
    const data = JSON.parse(Buffer.from(url.split('?p=')[1], 'base64').toString());
    expect(data).toMatchObject({ ver: 1, fecha: '2026-11-27', ptoVta: 3, tipoCmp: 11, nroCmp: 15, importe: 500, tipoCodAut: 'E', codAut: 75123456789012 });
  });
});

describe('Servicio de facturación', () => {
  const ticket = async () => ({ token: 'T', sign: 'S', expiresAt: '2026-11-28T00:00:00Z' });
  const wsfe = (body: string) => new Wsfe('homologacion', '20000000001', ticket, async () => ok(body));

  it('lee un comprobante aprobado', async () => {
    const result = await wsfe('<FECAEDetResponse><Resultado>A</Resultado><CAE>75123456789012</CAE><CAEFchVto>20261207</CAEFchVto></FECAEDetResponse>').authorize(1, 1, sale());
    expect(result).toEqual({ approved: true, cae: '75123456789012', caeExpires: '20261207', number: 1, messages: [] });
  });

  it('lee un rechazo con sus motivos', async () => {
    const result = await wsfe('<FECAEDetResponse><Resultado>R</Resultado><CAE></CAE><Observaciones><Obs><Code>10016</Code><Msg>Fecha inv&amp;lida</Msg></Obs></Observaciones></FECAEDetResponse>').authorize(1, 2, sale());
    expect(result.approved).toBe(false);
    expect(result.messages[0].code).toBe('10016');
  });

  it('los errores generales se informan', async () => {
    await expect(wsfe('<Errors><Err><Code>600</Code><Msg>ValidacionDeToken</Msg></Err></Errors>').lastNumber(1, 11)).rejects.toThrow('600: ValidacionDeToken');
  });
});

describe('Emisión sin duplicados', () => {
  const approved = (number: number) => ({ approved: true, cae: '75000000000001', caeExpires: '20261207', number, messages: [] });
  const found = { cae: '75000000000001', caeExpires: '20261207', date: '20261127', total: 12100, docType: 99, docNumber: '0' };

  it('numera en orden aunque se cobre al mismo tiempo', async () => {
    let last = 10;
    const service = {
      lastNumber: jest.fn(async () => last),
      authorize: jest.fn(async (_p: number, n: number) => {
        await new Promise((r) => setTimeout(r, 5));
        last = n;
        return approved(n);
      }),
      find: jest.fn(),
    };
    const results = await Promise.all([1, 2, 3].map(() => issueVoucher(service, { key: 'a', pointOfSale: 1, voucher: sale() })));
    expect(results.map((r) => r.number)).toEqual([11, 12, 13]);
  });

  it('si se corta la conexión y ARCA ya lo había autorizado, lo recupera sin pedir otro', async () => {
    const service = {
      lastNumber: jest.fn(async () => 4),
      authorize: jest.fn(async () => {
        throw new ArcaError('sin respuesta', 'red', true);
      }),
      find: jest.fn(async () => found),
    };
    await expect(issueVoucher(service, { key: 'b', pointOfSale: 1, voucher: sale() })).resolves.toMatchObject({ approved: true, number: 5 });
    expect(service.authorize).toHaveBeenCalledTimes(1);
  });

  it('al reintentar, primero consulta el número que había quedado sin respuesta', async () => {
    const service = { lastNumber: jest.fn(), authorize: jest.fn(), find: jest.fn(async () => found) };
    await expect(issueVoucher(service, { key: 'c', pointOfSale: 1, voucher: sale(), pendingNumber: 9 })).resolves.toMatchObject({ number: 9 });
    expect(service.authorize).not.toHaveBeenCalled();
  });

  it('no toma como propio un comprobante de otro importe', async () => {
    const service = { lastNumber: jest.fn(async () => 9), authorize: jest.fn(async (_p: number, n: number) => approved(n)), find: jest.fn(async () => ({ ...found, total: 999 })) };
    await expect(issueVoucher(service, { key: 'd', pointOfSale: 1, voucher: sale(), pendingNumber: 9 })).resolves.toMatchObject({ number: 10 });
  });

  it('deja anotado el número antes de pedir el CAE', async () => {
    const steps: string[] = [];
    const service = {
      lastNumber: jest.fn(async () => 0),
      authorize: jest.fn(async (_p: number, n: number) => {
        steps.push('pide');
        return approved(n);
      }),
      find: jest.fn(),
    };
    await issueVoucher(service, { key: 'e', pointOfSale: 1, voucher: sale(), onNumber: async (n) => void steps.push(`anota ${n}`) });
    expect(steps).toEqual(['anota 1', 'pide']);
  });
});
