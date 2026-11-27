import { BadRequestException, ConflictException } from '@nestjs/common';
import { loadArcaConfig } from './arca.config';
import { Transport } from './arca/soap';
import { TEST_CERT, TEST_KEY } from './arca/test-certificate.fixture';
import { FiscalService } from './fiscal.service';
import { PrismaTicketStore } from './prisma-ticket-store';

const b64 = (s: string) => Buffer.from(s).toString('base64');
const VARS = { ARCA_CERT_BASE64: b64(TEST_CERT), ARCA_KEY_BASE64: b64(TEST_KEY) } as NodeJS.ProcessEnv;
const CUIT = '20000000001';

// Base de datos en memoria con lo justo que usa el servicio
function fakeDb() {
  const fiscal = new Map<string, any>();
  const tickets = new Map<string, any>();
  return {
    tickets,
    fiscalSettings: {
      findUnique: async ({ where }) => fiscal.get(where.tenantId) ?? null,
      findFirst: async ({ where }) => [...fiscal.values()].find((r) => r.cuit === where.cuit && r.tenantId !== where.tenantId.not) ?? null,
      upsert: async ({ where, create, update }) => {
        const row = fiscal.has(where.tenantId) ? { ...fiscal.get(where.tenantId), ...update } : { approvedCuit: '', lastCheckOk: false, ...create };
        fiscal.set(where.tenantId, row);
        return row;
      },
      update: async ({ where, data }) => fiscal.set(where.tenantId, { ...fiscal.get(where.tenantId), ...data }),
    },
    arcaTicket: {
      findUnique: async ({ where }) => tickets.get(where.key) ?? null,
      upsert: async ({ where, create }) => tickets.set(where.key, create),
    },
  } as any;
}

const soap = (body: string) => ({ status: 200, body: `<soap:Envelope><soap:Body>${body}</soap:Body></soap:Envelope>` });

function arca(lastNumberReply = '<CbteNro>3</CbteNro>'): Transport {
  return async (_url, action) => {
    if (!action) {
      return soap(
        '<loginCmsReturn>&lt;expirationTime&gt;2099-01-01T00:00:00Z&lt;/expirationTime&gt;&lt;token&gt;TOKEN&lt;/token&gt;&lt;sign&gt;SIGN&lt;/sign&gt;</loginCmsReturn>',
      );
    }
    if (action.endsWith('FEDummy')) return soap('<AppServer>OK</AppServer><DbServer>OK</DbServer><AuthServer>OK</AuthServer>');
    if (action.endsWith('FECompUltimoAutorizado')) return soap(lastNumberReply);
    return soap('<ResultGet/>');
  };
}

class TestService extends FiscalService {
  vars = VARS;
  reply = arca();
  protected setup() {
    return loadArcaConfig(this.vars);
  }
  protected transport() {
    return this.reply;
  }
}

const input = {
  condition: 'monotributo' as const,
  cuit: '20-00000000-1',
  pointOfSale: 1,
  legalName: 'Café Central',
  address: 'San Martín 100',
  grossIncome: 'Exento',
  activityStart: '2024-03-01',
};

describe('Configuración del certificado', () => {
  it('toma el CUIT del certificado y por defecto usa el entorno de pruebas', () => {
    const setup = loadArcaConfig(VARS);
    expect(setup.env).toBe('homologacion');
    expect(setup.config?.representativeCuit).toBe(CUIT);
  });

  it('avisa cuando falta o no se puede leer', () => {
    expect(loadArcaConfig({}).problem).toContain('Falta configurar');
    expect(loadArcaConfig({ ARCA_CERT_PATH: 'no-existe', ARCA_KEY_PATH: 'tampoco' }).problem).toContain('No se pudo leer');
    expect(loadArcaConfig({ ...VARS, ARCA_KEY_BASE64: b64('basura') }).config).toBeNull();
  });
});

describe('Datos fiscales', () => {
  it('guarda el CUIT sin guiones y nunca entrega el certificado', async () => {
    const service = new TestService(fakeDb());
    const view = await service.save('a', input);
    expect(view).toMatchObject({ cuit: CUIT, approved: false, server: { configured: true, env: 'homologacion', representativeCuit: CUIT } });
    expect(JSON.stringify(view)).not.toContain('PRIVATE KEY');
    expect(JSON.stringify(view)).not.toContain('CERTIFICATE');
  });

  it('pide todos los datos que van en el comprobante', async () => {
    const service = new TestService(fakeDb());
    for (const field of ['legalName', 'address', 'grossIncome', 'activityStart']) {
      await expect(service.save('a', { ...input, [field]: '  ' })).rejects.toThrow('Completá');
    }
    await expect(service.save('a', { ...input, activityStart: '01/03/2024' })).rejects.toThrow('no es válida');
  });

  it('rechaza un CUIT inválido y uno que ya usa otro negocio', async () => {
    const service = new TestService(fakeDb());
    await expect(service.save('a', { ...input, cuit: '20000000002' })).rejects.toThrow(BadRequestException);
    await service.save('a', input);
    await expect(service.save('b', input)).rejects.toThrow(ConflictException);
  });
});

describe('Prueba de conexión', () => {
  it('pasa todos los pasos en pruebas y guarda el resultado', async () => {
    const db = fakeDb();
    const service = new TestService(db);
    await service.save('a', input);
    const result = await service.check('a');
    expect(result.ok).toBe(true);
    expect(result.steps.map((s) => s.status)).toEqual(['ok', 'ok', 'ok', 'ok', 'info']);
    expect((await service.view('a')).lastCheckOk).toBe(true);
    // el ticket queda cifrado
    expect(JSON.stringify([...db.tickets.values()])).not.toContain('TOKEN');
  });

  it('explica cuando el negocio todavía no autorizó a Tavolapp', async () => {
    const service = new TestService(fakeDb());
    service.reply = arca('<Errors><Err><Code>600</Code><Msg>ValidacionDeToken: No apareció CUIT en lista de relaciones</Msg></Err></Errors>');
    await service.save('a', input);
    const result = await service.check('a');
    expect(result.ok).toBe(false);
    expect(result.steps.at(-1)?.detail).toContain(`autorizar al CUIT ${CUIT}`);
  });

  it('en producción no deja facturar con un CUIT sin verificar', async () => {
    const service = new TestService(fakeDb());
    service.vars = { ...VARS, ARCA_ENV: 'produccion' };
    await service.save('a', input);
    const result = await service.check('a');
    expect(result.ok).toBe(false);
    expect(result.steps.at(-1)?.label).toBe('Verificación del CUIT');
  });

  it('pide guardar los datos antes de probar', async () => {
    await expect(new TestService(fakeDb()).check('a')).rejects.toThrow('guardá tus datos');
  });

  it('un ticket cifrado con otro secreto se descarta', async () => {
    const db = fakeDb();
    await new PrismaTicketStore(db, 'uno').set('k', { token: 'a', sign: 'b', expiresAt: '2099-01-01T00:00:00.000Z' });
    expect(await new PrismaTicketStore(db, 'dos').get('k')).toBeNull();
    expect(await new PrismaTicketStore(db, 'uno').get('k')).toMatchObject({ token: 'a' });
  });
});
