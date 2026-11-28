// Datos fiscales de cada negocio y prueba de conexión con ARCA.
import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ArcaSetup, loadArcaConfig } from './arca.config';
import { CBTE } from './arca/codes';
import { ArcaError, httpsTransport, Transport } from './arca/soap';
import { IssuerCondition, validCuit } from './arca/voucher';
import { Wsaa } from './arca/wsaa';
import { Wsfe } from './arca/wsfe';
import { PrismaTicketStore } from './prisma-ticket-store';

export interface FiscalInput {
  condition: IssuerCondition;
  cuit: string;
  pointOfSale: number;
  legalName?: string;
  address?: string;
  grossIncome?: string;
  activityStart?: string;
  invoiceMode?: 'ask' | 'always';
}

export interface CheckStep {
  label: string;
  status: 'ok' | 'error' | 'info';
  detail: string;
}

const EMPTY = { condition: 'monotributo', cuit: '', pointOfSale: 1, legalName: '', address: '', grossIncome: '', activityStart: '', invoiceMode: 'ask' };

@Injectable()
export class FiscalService {
  private wsaa?: Wsaa;
  private loaded?: ArcaSetup;

  constructor(private readonly prisma: PrismaService) {}

  /** Certificado del servidor (se lee una vez; para cambiarlo se reinicia). */
  serverSetup(): ArcaSetup {
    if (!this.loaded?.config) this.loaded = loadArcaConfig();
    return this.loaded;
  }

  protected transport(): Transport {
    return httpsTransport();
  }

  /** Servicio de facturación de ARCA actuando en nombre del CUIT indicado. */
  service(cuit: string): Wsfe {
    const setup = this.serverSetup();
    if (!setup.config) throw new BadRequestException(setup.problem);
    const { config } = setup;
    // Una sola instancia: así dos pedidos a la vez comparten el mismo ticket de acceso
    this.wsaa ??= new Wsaa(config.env, config, new PrismaTicketStore(this.prisma, process.env.JWT_SECRET ?? ''), this.transport());
    const wsaa = this.wsaa;
    return new Wsfe(config.env, cuit, () => wsaa.ticket('wsfe', config.fingerprint), this.transport());
  }

  async view(tenantId: string) {
    const row = await this.prisma.fiscalSettings.findUnique({ where: { tenantId } });
    const setup = this.serverSetup();
    const data = row ?? EMPTY;
    return {
      condition: data.condition as IssuerCondition,
      cuit: data.cuit,
      pointOfSale: data.pointOfSale,
      legalName: data.legalName,
      address: data.address,
      grossIncome: data.grossIncome,
      activityStart: data.activityStart,
      invoiceMode: data.invoiceMode as 'ask' | 'always',
      approved: !!row?.cuit && row.approvedCuit === row.cuit,
      lastCheckAt: row?.lastCheckAt ?? null,
      lastCheckOk: row?.lastCheckOk ?? false,
      server: {
        configured: !!setup.config,
        env: setup.env,
        problem: setup.problem,
        representativeCuit: setup.config?.representativeCuit ?? null,
      },
    };
  }

  async save(tenantId: string, input: FiscalInput) {
    const cuit = (input.cuit ?? '').replace(/\D/g, '');
    if (!validCuit(cuit)) throw new BadRequestException('El CUIT no es válido: revisá los 11 números');
    // Todos estos datos tienen que figurar en el comprobante
    const legalName = (input.legalName ?? '').trim();
    const address = (input.address ?? '').trim();
    const grossIncome = (input.grossIncome ?? '').trim();
    const activityStart = (input.activityStart ?? '').trim();
    if (!legalName || !address || !grossIncome || !activityStart) {
      throw new BadRequestException('Completá razón social, domicilio, Ingresos Brutos e inicio de actividades');
    }
    if (!(/^\d{4}-\d{2}-\d{2}$/.test(activityStart) && !isNaN(Date.parse(activityStart)))) {
      throw new BadRequestException('La fecha de inicio de actividades no es válida');
    }
    // Un CUIT pertenece a un solo negocio dentro de Tavolapp
    const taken = await this.prisma.fiscalSettings.findFirst({ where: { cuit, tenantId: { not: tenantId } }, select: { tenantId: true } });
    if (taken) throw new ConflictException('Ese CUIT ya está cargado en otro negocio. Escribinos para resolverlo.');

    const previous = await this.prisma.fiscalSettings.findUnique({ where: { tenantId } });
    const data = {
      condition: input.condition,
      cuit,
      pointOfSale: input.pointOfSale,
      legalName,
      address,
      grossIncome,
      activityStart,
      invoiceMode: input.invoiceMode ?? previous?.invoiceMode ?? 'ask',
    };
    // Si cambia lo que se prueba, la última prueba de conexión deja de valer
    const changed = !previous || previous.cuit !== cuit || previous.pointOfSale !== data.pointOfSale || previous.condition !== data.condition;
    const reset = changed ? { lastCheckAt: null, lastCheckOk: false } : {};
    await this.prisma.fiscalSettings.upsert({ where: { tenantId }, create: { tenantId, ...data }, update: { ...data, ...reset } });
    return this.view(tenantId);
  }

  /** Recorre, paso a paso, todo lo necesario para poder facturar. No emite ningún comprobante. */
  async check(tenantId: string): Promise<{ ok: boolean; steps: CheckStep[] }> {
    const row = await this.prisma.fiscalSettings.findUnique({ where: { tenantId } });
    if (!row?.cuit) throw new BadRequestException('Primero guardá tus datos fiscales');

    const steps: CheckStep[] = [];
    const add = (label: string, status: CheckStep['status'], detail: string) => steps.push({ label, status, detail });
    const finish = async () => {
      const ok = !steps.some((s) => s.status === 'error');
      await this.prisma.fiscalSettings.update({ where: { tenantId }, data: { lastCheckAt: new Date(), lastCheckOk: ok } });
      return { ok, steps };
    };

    const setup = this.serverSetup();
    if (!setup.config) {
      add('Configuración de Tavolapp', 'error', setup.problem as string);
      return finish();
    }
    const { env, representativeCuit } = setup.config;
    add('Configuración de Tavolapp', 'ok', env === 'produccion' ? 'Facturación real' : 'Entorno de pruebas: los comprobantes no tienen validez fiscal');
    if (env === 'produccion' && row.approvedCuit !== row.cuit) {
      add('Verificación del CUIT', 'error', 'Todavía tenemos que verificar que este CUIT es de tu negocio. Escribinos para habilitarlo.');
      return finish();
    }

    const wsfe = this.service(row.cuit);
    let label = 'Servidores de ARCA';
    try {
      const status = await wsfe.status();
      const up = [status.app, status.db, status.auth].every((s) => s === 'OK');
      add(label, up ? 'ok' : 'error', up ? 'Funcionando' : 'ARCA informa problemas en sus servidores. Probá más tarde.');
      if (!up) return finish();

      label = 'Autorización de tu CUIT';
      const type = row.condition === 'responsable_inscripto' ? CBTE.FACTURA_B : CBTE.FACTURA_C;
      const last = await wsfe.lastNumber(row.pointOfSale, type);
      add(label, 'ok', `Tavolapp puede facturar en nombre del CUIT ${row.cuit}`);
      add('Numeración', 'ok', last ? `La última factura del punto de venta ${row.pointOfSale} es la ${last}` : `El punto de venta ${row.pointOfSale} todavía no tiene facturas`);

      label = 'Punto de venta';
      const points = await wsfe.pointsOfSale();
      const mine = points.find((p) => p.number === row.pointOfSale);
      if (mine && !mine.blocked) add(label, 'ok', `El punto de venta ${row.pointOfSale} está habilitado para web services`);
      else if (!points.length && env === 'homologacion') add(label, 'info', 'En pruebas ARCA no informa los puntos de venta');
      else add(label, 'error', `En ARCA no figura habilitado el punto de venta ${row.pointOfSale} para web services`);
    } catch (e) {
      add(label, 'error', this.explain(e, representativeCuit));
    }
    return finish();
  }

  /** Mensaje entendible para los rechazos más comunes de ARCA. */
  explain(error: unknown, representativeCuit: string): string {
    if (!(error instanceof ArcaError)) return 'Ocurrió un problema inesperado. Probá de nuevo.';
    if (error.code === '600' || /no apareci[oó] CUIT|representad|notAuthorized|not authorized/i.test(error.message)) {
      return `En ARCA falta autorizar al CUIT ${representativeCuit} para el servicio "Facturación electrónica" en nombre de tu CUIT.`;
    }
    if (error.code === 'red' || error.code === 'http') return 'No pudimos comunicarnos con ARCA. Probá de nuevo en unos minutos.';
    if (error.code.includes('alreadyAuthenticated')) return 'ARCA ya entregó un acceso hace un momento. Esperá 10 minutos y probá de nuevo.';
    return `ARCA respondió: ${error.message}`;
  }
}
