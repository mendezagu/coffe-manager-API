// Prueba la conexión con ARCA con tu certificado. No emite nada salvo que se pida con --emitir (solo en pruebas).
//
//   npx ts-node scripts/arca-check.ts --cuit 20XXXXXXXXX --cert ruta\homo.crt --key ruta\homo.key [--pto-vta 1] [--emitir 100]
//
// El ticket de acceso se guarda junto al certificado (es secreto: esa carpeta no va a git).
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { CBTE } from '../src/fiscal/arca/codes';
import { issueVoucher } from '../src/fiscal/arca/issue';
import { qrUrl } from '../src/fiscal/arca/qr';
import { httpsTransport } from '../src/fiscal/arca/soap';
import { buildVoucher, FINAL_CONSUMER } from '../src/fiscal/arca/voucher';
import { AccessTicket, TicketStore, Wsaa } from '../src/fiscal/arca/wsaa';
import { Wsfe } from '../src/fiscal/arca/wsfe';

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};

class FileTicketStore implements TicketStore {
  constructor(private readonly folder: string) {}
  private path(key: string) {
    return join(this.folder, `ticket-${key.replace(/[^\w-]/g, '_')}.json`);
  }
  async get(key: string): Promise<AccessTicket | null> {
    return existsSync(this.path(key)) ? JSON.parse(readFileSync(this.path(key), 'utf8')) : null;
  }
  async set(key: string, ticket: AccessTicket) {
    writeFileSync(this.path(key), JSON.stringify(ticket), { mode: 0o600 });
  }
}

async function main() {
  const cuit = arg('cuit');
  const certPath = arg('cert');
  const keyPath = arg('key');
  if (!cuit || !certPath || !keyPath) throw new Error('Faltan datos: --cuit, --cert y --key');
  const env = 'homologacion' as const; // este script trabaja siempre contra el entorno de pruebas

  const transport = httpsTransport();
  const credentials = { certPem: readFileSync(certPath, 'utf8'), keyPem: readFileSync(keyPath, 'utf8') };
  const wsaa = new Wsaa(env, credentials, new FileTicketStore(dirname(certPath)), transport);
  const wsfe = new Wsfe(env, cuit, () => wsaa.ticket('wsfe', cuit), transport);

  console.log('1. Servidores de ARCA (pruebas):', await wsfe.status());
  const ticket = await wsaa.ticket('wsfe', cuit);
  console.log('2. Autenticación: OK, ticket válido hasta', new Date(ticket.expiresAt).toLocaleString('es-AR'));
  const points = await wsfe.pointsOfSale();
  console.log('3. Puntos de venta web services:', points.length ? points : 'ninguno informado (en pruebas es normal)');
  console.log('4. Condiciones del receptor para factura C:', (await wsfe.receiverConditions('C')).map((c) => `${c.id} ${c.name}`).join(' | '));
  const pointOfSale = Number(arg('pto-vta') ?? points[0]?.number ?? 1);
  console.log(`5. Última factura C del punto de venta ${pointOfSale}:`, await wsfe.lastNumber(pointOfSale, CBTE.FACTURA_C));

  const amount = Number(arg('emitir') ?? 0);
  if (amount > 0) {
    const voucher = buildVoucher({ issuer: 'monotributo', receiver: FINAL_CONSUMER, lines: [{ amount }], date: new Date() });
    const result = await issueVoucher(wsfe, { key: `${env}:${cuit}`, pointOfSale, voucher });
    console.log('6. Factura C de PRUEBA:', result);
    if (result.approved) console.log('   QR:', qrUrl({ cuit, pointOfSale, number: result.number, cae: result.cae, voucher }));
  }
}

main().catch((e) => {
  console.error('ERROR:', e.code ? `[${e.code}] ` : '', e.message);
  process.exit(1);
});
