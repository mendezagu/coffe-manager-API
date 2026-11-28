import { loadArcaConfig } from './arca.config';
import { ArcaError } from './arca/soap';
import { TEST_CERT, TEST_KEY } from './arca/test-certificate.fixture';
import { FiscalService } from './fiscal.service';
import { InvoicesService, toReceiver } from './invoices.service';

const b64 = (s: string) => Buffer.from(s).toString('base64');
const VARS = { ARCA_CERT_BASE64: b64(TEST_CERT), ARCA_KEY_BASE64: b64(TEST_KEY) } as NodeJS.ProcessEnv;
const READY = {
  tenantId: 'a',
  condition: 'monotributo',
  cuit: '20000000001',
  pointOfSale: 1,
  legalName: 'Café',
  address: 'Calle 1',
  grossIncome: 'Exento',
  activityStart: '2024-03-01',
  invoiceMode: 'ask',
  approvedCuit: '',
  lastCheckOk: true,
};

// Base en memoria con las reglas de unicidad que importan
function fakeDb(settings: any = READY) {
  const invoices: any[] = [];
  const sales = [
    { id: 's1', tenantId: 'a', totalAmount: 12100 },
    { id: 's2', tenantId: 'a', totalAmount: 12100 },
    { id: 'ajena', tenantId: 'b', totalAmount: 50 },
  ];
  const matches = (row: any, where: any) =>
    Object.entries(where).every(([k, v]: [string, any]) => {
      if (v && typeof v === 'object') {
        if ('in' in v) return v.in.includes(row[k]);
        if ('not' in v) return row[k] !== v.not;
        if ('gt' in v) return row[k] > v.gt;
        if ('lt' in v) return row[k] < v.lt;
        return false;
      }
      return row[k] === v;
    });
  const checkUnique = (row: any) => {
    const clash = invoices.find((o) => o !== row && row.number != null && o.number === row.number && o.type === row.type && o.pointOfSale === row.pointOfSale && o.env === row.env);
    if (clash) throw new Error('número repetido en la base');
  };
  return {
    invoices,
    fiscalSettings: { findUnique: async () => settings, findUniqueOrThrow: async () => settings },
    sale: { findFirst: async ({ where }) => sales.find((s) => matches(s, where)) ?? null },
    tenant: { findUnique: async () => ({ plan: 'pro', addons: [] }) },
    invoice: {
      findFirst: async ({ where }) => {
        const r = [...invoices].sort((a, b) => b.seq - a.seq).find((i) => matches(i, where));
        return r ? { ...r } : null;
      },
      findMany: async ({ where, take }) =>
        [...invoices]
          .reverse()
          .filter((i) => matches(i, where))
          .slice(0, take),
      count: async ({ where }) => invoices.filter((i) => matches(i, where)).length,
      create: async ({ data }) => {
        if (invoices.some((i) => i.saleId === data.saleId && i.type === data.type && i.seq === (data.seq ?? 0))) throw new Error('venta repetida');
        const row = {
          id: `i${invoices.length + 1}`,
          cae: null,
          caeExpires: null,
          creditOfId: null,
          seq: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
          tenant: { plan: 'pro', addons: [] },
          ...data,
        };
        invoices.push(row);
        return { ...row };
      },
      update: async ({ where, data }) => {
        const row = invoices.find((i) => i.id === where.id);
        Object.assign(row, data);
        checkUnique(row);
        return { ...row };
      },
      updateMany: async ({ where, data }) => invoices.filter((i) => matches(i, where)).forEach((i) => Object.assign(i, data)),
    },
  } as any;
}

// ARCA simulado: lleva la numeración y se le puede cortar la conexión
function fakeArca() {
  const issued = new Map<number, any>();
  const arca = {
    issued,
    fail: null as null | 'before' | 'after' | 'reject',
    lastNumber: jest.fn(async () => Math.max(0, ...issued.keys())),
    authorize: jest.fn(async (_p: number, number: number, voucher: any) => {
      if (arca.fail === 'before') throw new ArcaError('sin conexión', 'red', true);
      if (arca.fail === 'reject') return { approved: false, cae: null, caeExpires: null, number, messages: [{ code: '10016', message: 'Fecha inválida' }] };
      const cae = String(75000000000000 + number);
      issued.set(number, { cae, caeExpires: '20261207', date: voucher.date, total: voucher.total, docType: voucher.receiver.docType, docNumber: voucher.receiver.docNumber });
      if (arca.fail === 'after') {
        arca.fail = null;
        // ARCA lo autorizó pero la respuesta no llegó, y la consulta inmediata también falla
        arca.find.mockImplementationOnce(async () => {
          throw new ArcaError('sin conexión', 'red', true);
        });
        throw new ArcaError('se cortó', 'red', true);
      }
      return { approved: true, cae, caeExpires: '20261207', number, messages: [] };
    }),
    find: jest.fn(async (_p: number, _t: number, number: number) => issued.get(number) ?? null),
  };
  return arca;
}

function build(db = fakeDb()) {
  const arca = fakeArca();
  class Fiscal extends FiscalService {
    serverSetup() {
      return loadArcaConfig(VARS);
    }
    service() {
      return arca as any;
    }
  }
  return { db, arca, invoices: new InvoicesService(db, new Fiscal(db)) };
}

describe('Facturar una venta', () => {
  it('emite la factura C con su QR y los datos del emisor', async () => {
    const { invoices } = build();
    const r = await invoices.emit('a', 's1');
    expect(r).toMatchObject({ status: 'authorized', letter: 'C', number: 1, total: 12100, docType: 99, issuer: { legalName: 'Café' } });
    expect(r.qrUrl).toContain('afip.gob.ar/fe/qr/?p=');
  });

  it('pedirla dos veces (doble toque) no genera dos facturas', async () => {
    const { invoices, arca, db } = build();
    const [a, b] = await Promise.all([invoices.emit('a', 's1'), invoices.emit('a', 's1')]);
    expect(a.cae).toBe(b.cae);
    expect(arca.authorize).toHaveBeenCalledTimes(1);
    expect(db.invoices).toHaveLength(1);
  });

  it('no factura ventas de otro negocio ni sin la conexión probada', async () => {
    await expect(build().invoices.emit('a', 'ajena')).rejects.toThrow('Venta no encontrada');
    await expect(build(fakeDb({ ...READY, lastCheckOk: false })).invoices.emit('a', 's1')).rejects.toThrow('Probá la conexión');
  });

  it('si ARCA no responde queda pendiente y después se emite', async () => {
    const { invoices, arca } = build();
    arca.fail = 'before';
    const first = await invoices.emit('a', 's1');
    expect(first).toMatchObject({ status: 'pending', number: null, cae: null });
    expect(first.messages[0]).toContain('No pudimos comunicarnos');
    arca.fail = null;
    await expect(invoices.emit('a', 's1')).resolves.toMatchObject({ status: 'authorized', number: 1 });
  });

  it('si ARCA lo autorizó pero se cortó la respuesta, el reintento lo recupera sin emitir otro', async () => {
    const { invoices, arca } = build();
    arca.fail = 'after';
    await expect(invoices.emit('a', 's1')).resolves.toMatchObject({ status: 'pending' });
    await expect(invoices.emit('a', 's1')).resolves.toMatchObject({ status: 'authorized', number: 1 });
    expect(arca.authorize).toHaveBeenCalledTimes(1);
  });

  it('una venta pendiente no se queda con la factura de otra venta del mismo importe', async () => {
    const { invoices, arca } = build();
    arca.fail = 'before';
    await invoices.emit('a', 's1'); // quedó anotado el número 1, que ARCA nunca recibió
    arca.fail = null;
    const second = await invoices.emit('a', 's2'); // otra venta usa el número 1
    const retried = await invoices.emit('a', 's1');
    expect(second.number).toBe(1);
    expect(retried.number).toBe(2);
    expect(retried.cae).not.toBe(second.cae);
  });

  it('un rechazo se informa y se puede corregir', async () => {
    const { invoices, arca } = build();
    arca.fail = 'reject';
    const r = await invoices.emit('a', 's1');
    expect(r).toMatchObject({ status: 'rejected', number: null });
    expect(r.messages[0]).toContain('10016');
    arca.fail = null;
    await expect(invoices.emit('a', 's1', { docType: 96, docNumber: '30.123.456' })).resolves.toMatchObject({ status: 'authorized', docType: 96, docNumber: '30123456' });
  });

  it('valida los datos del cliente', async () => {
    await expect(build().invoices.emit('a', 's1', { docType: 80, docNumber: '20000000002' })).rejects.toThrow('CUIT del cliente');
    expect(toReceiver({ docType: 96, docNumber: '30123456', ivaCondition: 1 }).ivaCondition).toBe(5);
  });
});

describe('Anular con nota de crédito', () => {
  it('emite la nota C por el total, asociada a la factura, y no la repite', async () => {
    const { invoices, arca } = build();
    const invoice = await invoices.emit('a', 's1');
    const [a, b] = await Promise.all([invoices.creditNote('a', invoice.id), invoices.creditNote('a', invoice.id)]);
    expect(a).toMatchObject({ status: 'authorized', credit: true, letter: 'C', type: 13, total: 12100 });
    expect(b.cae).toBe(a.cae);
    expect(arca.authorize).toHaveBeenCalledTimes(2); // la factura y una sola nota
    const sent = arca.authorize.mock.calls[1][2] as any;
    expect(sent.creditOf).toMatchObject({ type: 11, pointOfSale: 1, number: 1 });
  });

  it('solo anula facturas autorizadas y propias', async () => {
    const { invoices, arca } = build();
    arca.fail = 'before';
    const pending = await invoices.emit('a', 's1');
    arca.fail = null;
    await expect(invoices.creditNote('a', pending.id)).rejects.toThrow('autorizada');
    await expect(invoices.creditNote('b', pending.id)).rejects.toThrow('Factura no encontrada');
  });

  it('el historial muestra cada factura con su anulación y cuántas quedaron sin terminar', async () => {
    const { invoices, arca } = build();
    const first = await invoices.emit('a', 's1');
    arca.fail = 'before';
    await invoices.creditNote('a', first.id);
    const list = await invoices.list('a');
    expect(list.unfinished).toBe(1);
    expect(list.next).toBeNull();
    expect(list.items.find((i) => i.id === first.id)?.creditNote).toMatchObject({ status: 'pending' });
    expect(list.items.find((i) => i.credit)?.creditOf).toMatchObject({ id: first.id, number: 1 });
    expect((await invoices.list('a', { filter: 'unfinished' })).items).toHaveLength(1);
  });
});

describe('Volver a facturar', () => {
  it('solo después de anular, y una sola vez aunque se pida dos', async () => {
    const { invoices, arca, db } = build();
    const first = await invoices.emit('a', 's1');
    // sin anular, pedirlo de nuevo devuelve la misma
    await expect(invoices.emit('a', 's1', { again: true })).resolves.toMatchObject({ id: first.id });
    await invoices.creditNote('a', first.id);
    // anulada pero sin pedirlo expresamente (un reintento viejo): no se emite otra
    await expect(invoices.emit('a', 's1')).resolves.toMatchObject({ id: first.id });

    const dni = { docType: 96, docNumber: '30123456', again: true };
    const [a, b] = await Promise.all([invoices.emit('a', 's1', dni), invoices.emit('a', 's1', dni)]);
    expect(a).toMatchObject({ status: 'authorized', docType: 96, number: 3 });
    expect(b.id).toBe(a.id);
    expect(arca.authorize).toHaveBeenCalledTimes(3);

    const list = await invoices.list('a');
    expect(list.items.find((i) => i.id === first.id)?.reissuable).toBe(false);
    // la nueva también se puede anular y volver a emitir
    await invoices.creditNote('a', a.id);
    expect((await invoices.list('a')).items.find((i) => i.id === a.id)?.reissuable).toBe(true);
    expect(db.invoices.filter((i) => i.creditOfId).map((i) => i.seq)).toEqual([0, 1]);
  });
});

describe('Reintento automático', () => {
  const later = () => new Date(Date.now() + 10 * 60_000);

  it('emite sola las pendientes pasado un rato, y no toca las rechazadas', async () => {
    const { invoices, arca, db } = build();
    arca.fail = 'before';
    await invoices.emit('a', 's1');
    arca.fail = 'reject';
    await invoices.emit('a', 's2');
    arca.fail = null;
    await expect(invoices.retryPending()).resolves.toBe(0); // recién falló: todavía no
    await expect(invoices.retryPending(later())).resolves.toBe(1);
    expect(db.invoices.map((i) => i.status)).toEqual(['authorized', 'rejected']);
  });

  it('también termina una anulación que había quedado pendiente', async () => {
    const { invoices, arca, db } = build();
    const first = await invoices.emit('a', 's1');
    arca.fail = 'before';
    await invoices.creditNote('a', first.id);
    arca.fail = null;
    await invoices.retryPending(later());
    expect(db.invoices.map((i) => [i.type, i.status])).toEqual([
      [11, 'authorized'],
      [13, 'authorized'],
    ]);
  });

  it('deja de insistir pasados los días', async () => {
    const { invoices, arca } = build();
    arca.fail = 'before';
    await invoices.emit('a', 's1');
    await expect(invoices.retryPending(new Date(Date.now() + 6 * 24 * 3600_000))).resolves.toBe(0);
  });
});

describe('Facturar sola (envíos)', () => {
  it('solo si el negocio factura todas', async () => {
    const asked = build();
    await asked.invoices.autoEmit('a', 's1');
    expect(asked.db.invoices).toHaveLength(0);
    const always = build(fakeDb({ ...READY, invoiceMode: 'always' }));
    await always.invoices.autoEmit('a', 's1');
    expect(always.db.invoices[0]).toMatchObject({ saleId: 's1', status: 'authorized' });
    await expect(always.invoices.autoEmit('a', 'no-existe')).resolves.toBeUndefined();
  });
});
