// Facturar una venta ya cobrada. La venta queda registrada aunque ARCA falle: el comprobante queda pendiente y se
// puede reintentar sin riesgo de emitirlo dos veces.
import { BadRequestException, Injectable, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { FiscalSettings, Invoice } from '@prisma/client';
import { featuresOf } from '../plans/plans';
import { PrismaService } from '../prisma/prisma.service';
import { CBTE, DOC, IVA_RECEPTOR } from './arca/codes';
import { issueVoucher } from './arca/issue';
import { qrUrl } from './arca/qr';
import { ArcaError } from './arca/soap';
import { buildVoucher, FINAL_CONSUMER, IssuerCondition, Receiver, Voucher, VoucherInput } from './arca/voucher';
import { ArcaSetup } from './arca.config';
import { FiscalService } from './fiscal.service';

export interface ReceiverInput {
  docType?: number;
  docNumber?: string;
  ivaCondition?: number;
  // volver a facturar una venta cuya factura ya se anuló
  again?: boolean;
}

const INVOICE_TYPES: number[] = [CBTE.FACTURA_A, CBTE.FACTURA_B, CBTE.FACTURA_C];
const CREDIT_TYPES: number[] = [CBTE.NOTA_CREDITO_A, CBTE.NOTA_CREDITO_B, CBTE.NOTA_CREDITO_C];
const PAGE_SIZE = 30;
const DAY_MS = 24 * 3600_000;
// Las pendientes se reintentan solas cada tanto, durante unos días; después quedan para hacerlo a mano
export const RETRY_EVERY_MS = 5 * 60_000;
const RETRY_FOR_MS = 5 * DAY_MS;
const RETRY_BATCH = 20;
// Hasta cuándo se ofrece facturar una venta que se cobró sin factura
const UNBILLED_DAYS = 30;
// Lo vendido, para mostrarlo y volver a imprimir el comprobante
const SALE_FIELDS = {
  tableName: true,
  waiterName: true,
  cashierName: true,
  source: true,
  takeaway: true,
  totalAmount: true,
  globalDiscountPct: true,
  items: { select: { name: true, quantity: true, unitPrice: true, discountPct: true, lineTotal: true, isPromo: true } },
};
type ArcaConfig = NonNullable<ArcaSetup['config']>;
const LETTERS: Record<number, string> = { 1: 'A', 3: 'A', 6: 'B', 8: 'B', 11: 'C', 13: 'C' };

/** Datos del cliente tal como los pide ARCA; sin datos, consumidor final sin identificar. */
export function toReceiver(input?: ReceiverInput | null): Receiver {
  if (!input?.docType || input.docType === DOC.CONSUMIDOR_FINAL) return FINAL_CONSUMER;
  const docNumber = (input.docNumber ?? '').replace(/\D/g, '');
  const ivaCondition = input.docType === DOC.DNI ? IVA_RECEPTOR.CONSUMIDOR_FINAL : (input.ivaCondition ?? IVA_RECEPTOR.CONSUMIDOR_FINAL);
  return { docType: input.docType, docNumber, ivaCondition };
}

@Injectable()
export class InvoicesService implements OnModuleInit, OnModuleDestroy {
  // dos pedidos sobre la misma venta (doble toque) se atienden de a uno
  private readonly running = new Map<string, Promise<unknown>>();
  private timer?: NodeJS.Timeout;
  private retrying = false;

  constructor(private readonly prisma: PrismaService, private readonly fiscal: FiscalService) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.retryPending().catch(() => undefined), RETRY_EVERY_MS);
    this.timer.unref?.(); // no mantiene vivo el proceso
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** Vuelve a pedir las que quedaron pendientes. Las rechazadas no: primero hay que corregirlas. */
  async retryPending(now = new Date()): Promise<number> {
    const setup = this.fiscal.serverSetup();
    if (!setup.config || this.retrying) return 0;
    this.retrying = true;
    try {
      const rows = await this.prisma.invoice.findMany({
        where: {
          env: setup.env,
          status: 'pending',
          createdAt: { gt: new Date(now.getTime() - RETRY_FOR_MS) },
          updatedAt: { lt: new Date(now.getTime() - RETRY_EVERY_MS) },
        },
        orderBy: { updatedAt: 'asc' },
        take: RETRY_BATCH,
        include: { tenant: { select: { plan: true, addons: true } } },
      });
      let tried = 0;
      for (const row of rows) {
        if (!featuresOf(row.tenant).includes('invoicing')) continue;
        try {
          if (row.creditOfId) await this.creditNote(row.tenantId, row.creditOfId);
          else if (row.saleId) await this.emit(row.tenantId, row.saleId);
          else continue;
          tried++;
        } catch {
          // falta algo en la configuración del negocio: pasa al final de la fila para no tapar a las demás
          await this.prisma.invoice.update({ where: { id: row.id }, data: { updatedAt: new Date() } });
        }
      }
      return tried;
    } finally {
      this.retrying = false;
    }
  }

  /** Factura sola una venta si el negocio factura todas (ventas que no pasan por la caja, como los envíos). */
  async autoEmit(tenantId: string, saleId: string): Promise<void> {
    try {
      const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { plan: true, addons: true } });
      if (!tenant || !featuresOf(tenant).includes('invoicing')) return;
      const status = await this.status(tenantId);
      if (!status.active || status.mode !== 'always') return;
      await this.emit(tenantId, saleId);
    } catch {
      // la venta ya está registrada: queda en "Sin facturar" o pendiente de reintento
    }
  }

  /** ¿Se puede facturar? Si no, por qué. */
  async status(tenantId: string) {
    const row = await this.prisma.fiscalSettings.findUnique({ where: { tenantId } });
    const setup = this.fiscal.serverSetup();
    let reason = '';
    if (!setup.config) reason = setup.problem as string;
    else if (!row?.cuit || !row.legalName || !row.address || !row.grossIncome || !row.activityStart) reason = 'Completá los datos fiscales en Mi negocio → Facturación';
    else if (setup.env === 'produccion' && row.approvedCuit !== row.cuit) reason = 'Falta que Tavolapp verifique tu CUIT';
    else if (!row.lastCheckOk) reason = 'Probá la conexión con ARCA en Mi negocio → Facturación';
    return {
      active: !reason,
      reason,
      configured: !!row?.cuit,
      env: setup.env,
      mode: (row?.invoiceMode ?? 'ask') as 'ask' | 'always',
      condition: (row?.condition ?? 'monotributo') as IssuerCondition,
    };
  }

  /** Comprobante de una venta, o null si no se pidió. */
  async forSale(tenantId: string, saleId: string) {
    const env = this.fiscal.serverSetup().env;
    const row = await this.latest(tenantId, saleId, env);
    return row ? this.view(tenantId, row) : null;
  }

  private latest(tenantId: string, saleId: string, env: string) {
    return this.prisma.invoice.findFirst({ where: { tenantId, saleId, env, type: { in: INVOICE_TYPES } }, orderBy: { seq: 'desc' } });
  }

  /** Ventas recientes que se cobraron sin factura. */
  async unbilled(tenantId: string, before?: string) {
    const env = this.fiscal.serverSetup().env;
    const rows = await this.prisma.sale.findMany({
      where: {
        tenantId,
        totalAmount: { gt: 0 },
        date: { gte: new Date(Date.now() - UNBILLED_DAYS * DAY_MS), ...(before ? { lt: new Date(before) } : {}) },
        invoices: { none: { env, type: { in: INVOICE_TYPES } } },
      },
      orderBy: { date: 'desc' },
      take: PAGE_SIZE + 1,
      select: { id: true, date: true, ...SALE_FIELDS },
    });
    const page = rows.slice(0, PAGE_SIZE);
    return {
      items: page.map(({ id, date, ...sale }) => ({ saleId: id, date, sale })),
      next: rows.length > PAGE_SIZE ? page[page.length - 1].date.toISOString() : null,
      days: UNBILLED_DAYS,
    };
  }

  /** Comprobantes emitidos o sin terminar, del más nuevo al más viejo. */
  async list(tenantId: string, query: { filter?: 'all' | 'unfinished'; before?: string } = {}) {
    const env = this.fiscal.serverSetup().env;
    const unfinishedWhere = { tenantId, env, status: { not: 'authorized' } };
    const rows = await this.prisma.invoice.findMany({
      where: {
        ...(query.filter === 'unfinished' ? unfinishedWhere : { tenantId, env }),
        ...(query.before ? { createdAt: { lt: new Date(query.before) } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: PAGE_SIZE + 1,
      include: { sale: { select: SALE_FIELDS } },
    });
    const page = rows.slice(0, PAGE_SIZE);

    // Cada factura con su nota de crédito, y cada nota con la factura que anula
    const credits = await this.prisma.invoice.findMany({ where: { tenantId, env, creditOfId: { in: page.map((r) => r.id) } } });
    const originalIds = page.map((r) => r.creditOfId).filter((id): id is string => !!id);
    const originals = originalIds.length ? await this.prisma.invoice.findMany({ where: { tenantId, id: { in: originalIds } } }) : [];
    const settings = await this.prisma.fiscalSettings.findUnique({ where: { tenantId } });
    // todas las facturas de esas ventas: solo la última anulada se puede volver a facturar
    const saleIds = page.map((r) => r.saleId).filter((id): id is string => !!id);
    const siblings = saleIds.length ? await this.prisma.invoice.findMany({ where: { tenantId, env, saleId: { in: saleIds }, type: { in: INVOICE_TYPES } } }) : [];

    const items = page.map((row) => {
      const credit = credits.find((c) => c.creditOfId === row.id);
      const original = originals.find((o) => o.id === row.creditOfId);
      return {
        ...this.format(row, settings),
        createdAt: row.createdAt,
        saleId: row.saleId,
        reissuable:
          INVOICE_TYPES.includes(row.type) &&
          !!row.saleId &&
          credit?.status === 'authorized' &&
          !siblings.some((o) => o.saleId === row.saleId && o.seq > row.seq),
        creditNote: credit ? { id: credit.id, status: credit.status, pointOfSale: credit.pointOfSale, number: credit.number } : null,
        creditOf: original ? { id: original.id, letter: LETTERS[original.type] ?? '', pointOfSale: original.pointOfSale, number: original.number } : null,
        sale: row.sale,
      };
    });
    return {
      items,
      next: rows.length > PAGE_SIZE ? page[page.length - 1].createdAt.toISOString() : null,
      unfinished: await this.prisma.invoice.count({ where: unfinishedWhere }),
    };
  }

  /** Emite la factura de una venta (o reintenta la que quedó pendiente o rechazada). */
  emit(tenantId: string, saleId: string, input?: ReceiverInput) {
    return this.oneAtATime(saleId, () => this.process(tenantId, saleId, input));
  }

  /** Anula una factura autorizada con una nota de crédito por el total (o reintenta la que quedó sin terminar). */
  creditNote(tenantId: string, invoiceId: string) {
    return this.oneAtATime(`nc:${invoiceId}`, () => this.processCredit(tenantId, invoiceId));
  }

  private oneAtATime<T>(key: string, task: () => Promise<T>): Promise<T> {
    const run = (this.running.get(key) ?? Promise.resolve()).then(task, task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.running.set(key, tail);
    void tail.then(() => this.running.get(key) === tail && this.running.delete(key));
    return run;
  }

  /** Configuración necesaria para emitir; si falta algo, se corta acá. */
  private async ready(tenantId: string) {
    const status = await this.status(tenantId);
    if (!status.active) throw new BadRequestException(status.reason);
    const config = this.fiscal.serverSetup().config as ArcaConfig;
    const settings = await this.prisma.fiscalSettings.findUniqueOrThrow({ where: { tenantId } });
    return { config, settings };
  }

  private async process(tenantId: string, saleId: string, input?: ReceiverInput) {
    const { config, settings } = await this.ready(tenantId);

    const sale = await this.prisma.sale.findFirst({ where: { id: saleId, tenantId }, select: { id: true, totalAmount: true } });
    if (!sale) throw new NotFoundException('Venta no encontrada');

    const { env } = config;
    let row = await this.latest(tenantId, saleId, env);
    let seq = row?.seq ?? 0;
    if (row?.status === 'authorized') {
      // Ya está facturada. Solo se emite otra si lo piden y la anterior se anuló
      const annulled = input?.again && (await this.prisma.invoice.findFirst({ where: { tenantId, env, creditOfId: row.id, status: 'authorized' } }));
      if (!annulled) return this.view(tenantId, row);
      row = null;
      seq += 1;
    }
    const known = row && (await this.recover(row, config));
    if (known) return this.view(tenantId, known);

    const receiver = input?.docType ? toReceiver(input) : row ? toReceiver(row) : FINAL_CONSUMER;
    // El importe es lo vendido (la propina no se factura)
    const voucher = this.build({ issuer: settings.condition as IssuerCondition, receiver, lines: [{ amount: sale.totalAmount }], date: new Date() });

    const data = this.draft(env, settings.cuit, settings.pointOfSale, voucher);
    row = row
      ? await this.prisma.invoice.update({ where: { id: row.id }, data })
      : await this.prisma.invoice.create({ data: { tenantId, saleId, seq, ...data } });
    return this.view(tenantId, await this.send(row, voucher, config));
  }

  private async processCredit(tenantId: string, invoiceId: string) {
    const { config, settings } = await this.ready(tenantId);
    const { env } = config;

    const original = await this.prisma.invoice.findFirst({ where: { id: invoiceId, tenantId, env, type: { in: INVOICE_TYPES } } });
    if (!original) throw new NotFoundException('Factura no encontrada');
    if (original.status !== 'authorized' || !original.number) throw new BadRequestException('Solo se puede anular una factura autorizada');
    if (original.cuit !== settings.cuit) {
      throw new BadRequestException(`Esa factura se emitió con el CUIT ${original.cuit}: para anularla tiene que estar cargado ese CUIT`);
    }

    let row = await this.prisma.invoice.findFirst({ where: { tenantId, env, creditOfId: original.id } });
    if (row?.status === 'authorized') return this.view(tenantId, row);
    const known = row && (await this.recover(row, config));
    if (known) return this.view(tenantId, known);

    // Misma letra, cliente e importe que la factura que anula
    const voucher = this.build({
      issuer: original.type === CBTE.FACTURA_C ? 'monotributo' : 'responsable_inscripto',
      receiver: { docType: original.docType, docNumber: original.docNumber, ivaCondition: original.ivaCondition },
      lines: [{ amount: original.total }],
      date: new Date(),
      creditOf: { type: original.type, pointOfSale: original.pointOfSale, number: original.number, date: original.date },
    });

    const data = this.draft(env, settings.cuit, settings.pointOfSale, voucher);
    row = row
      ? await this.prisma.invoice.update({ where: { id: row.id }, data })
      : await this.prisma.invoice.create({ data: { tenantId, saleId: original.saleId, creditOfId: original.id, seq: original.seq, ...data } });
    return this.view(tenantId, await this.send(row, voucher, config));
  }

  private build(input: VoucherInput): Voucher {
    try {
      return buildVoucher(input);
    } catch (error) {
      throw new BadRequestException(error instanceof ArcaError ? error.message : 'No se puede emitir este comprobante');
    }
  }

  // El comprobante tal como se guarda antes de pedir el CAE
  private draft(env: string, cuit: string, pointOfSale: number, voucher: Voucher) {
    return {
      env,
      cuit,
      pointOfSale,
      type: voucher.type,
      number: null,
      status: 'pending',
      date: voucher.date,
      total: voucher.total,
      net: voucher.net,
      iva: voucher.iva,
      docType: voucher.receiver.docType,
      docNumber: voucher.receiver.docNumber,
      ivaCondition: voucher.receiver.ivaCondition,
      messages: [] as string[],
    };
  }

  /**
   * El intento anterior quedó sin respuesta: antes que nada se pregunta si ARCA lo autorizó. Devuelve el comprobante
   * si no hay que volver a pedirlo (ya estaba autorizado, o no se pudo consultar), o null si se puede reintentar.
   */
  private async recover(row: Invoice, config: ArcaConfig): Promise<Invoice | null> {
    if (row.status !== 'pending' || !row.number) return null;
    try {
      const found = await this.fiscal.service(row.cuit).find(row.pointOfSale, row.type, row.number);
      const same = found && Math.abs(found.total - row.total) < 0.005 && found.docType === row.docType && Number(found.docNumber) === Number(row.docNumber);
      if (!found?.cae || !same) return null;
      return await this.prisma.invoice.update({
        where: { id: row.id },
        data: { status: 'authorized', cae: found.cae, caeExpires: found.caeExpires, date: found.date || row.date, messages: [] },
      });
    } catch (error) {
      return this.prisma.invoice.update({ where: { id: row.id }, data: { messages: [this.fiscal.explain(error, config.representativeCuit)] } });
    }
  }

  /** Pide el CAE y guarda cómo salió. */
  private async send(row: Invoice, voucher: Voucher, config: ArcaConfig): Promise<Invoice> {
    const { id, env, cuit, pointOfSale } = row;
    try {
      const result = await issueVoucher(this.fiscal.service(cuit), {
        key: `${env}:${cuit}`,
        pointOfSale,
        voucher,
        onNumber: async (number) => {
          // Si otro comprobante sin autorizar tenía anotado este número, no llegó a ARCA: lo suelta
          await this.prisma.invoice.updateMany({
            where: { env, cuit, pointOfSale, type: voucher.type, number, status: { not: 'authorized' }, id: { not: id } },
            data: { number: null },
          });
          await this.prisma.invoice.update({ where: { id }, data: { number } });
        },
      });
      const messages = result.messages.map((m) => `${m.code}: ${m.message}`);
      return await this.prisma.invoice.update({
        where: { id },
        data: result.approved
          ? { status: 'authorized', number: result.number, cae: result.cae, caeExpires: result.caeExpires, messages }
          : { status: 'rejected', number: null, messages: messages.length ? messages : ['ARCA rechazó el comprobante'] },
      });
    } catch (error) {
      // Sin respuesta: se conserva el número para consultarlo en el reintento. Con un error claro, no se consumió.
      const uncertain = error instanceof ArcaError && error.uncertain;
      return this.prisma.invoice.update({
        where: { id },
        data: { status: 'pending', messages: [this.fiscal.explain(error, config.representativeCuit)], ...(uncertain ? {} : { number: null }) },
      });
    }
  }

  private async view(tenantId: string, row: Invoice) {
    return this.format(row, await this.prisma.fiscalSettings.findUnique({ where: { tenantId } }));
  }

  private format(row: Invoice, settings: FiscalSettings | null) {
    const authorized = row.status === 'authorized' && !!row.cae && !!row.number;
    return {
      id: row.id,
      status: row.status as 'pending' | 'authorized' | 'rejected',
      env: row.env,
      letter: LETTERS[row.type] ?? '',
      type: row.type,
      credit: CREDIT_TYPES.includes(row.type),
      // cuándo se autorizó (una autorizada ya no se vuelve a tocar)
      issuedAt: row.updatedAt,
      pointOfSale: row.pointOfSale,
      number: authorized ? row.number : null,
      cae: row.cae,
      caeExpires: row.caeExpires,
      date: row.date,
      total: row.total,
      net: row.net,
      iva: row.iva,
      docType: row.docType,
      docNumber: row.docNumber,
      ivaCondition: row.ivaCondition,
      messages: row.messages,
      qrUrl: authorized
        ? qrUrl({
            cuit: row.cuit,
            pointOfSale: row.pointOfSale,
            number: row.number as number,
            cae: row.cae as string,
            voucher: { type: row.type, date: row.date, total: row.total, receiver: { docType: row.docType, docNumber: row.docNumber, ivaCondition: row.ivaCondition } } as Voucher,
          })
        : null,
      // lo que tiene que figurar impreso del emisor
      issuer: {
        cuit: row.cuit,
        legalName: settings?.legalName ?? '',
        address: settings?.address ?? '',
        grossIncome: settings?.grossIncome ?? '',
        activityStart: settings?.activityStart ?? '',
        condition: (settings?.condition ?? 'monotributo') as IssuerCondition,
      },
    };
  }
}
