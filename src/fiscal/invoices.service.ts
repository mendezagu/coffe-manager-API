// Facturar una venta ya cobrada. La venta queda registrada aunque ARCA falle: el comprobante queda pendiente y se
// puede reintentar sin riesgo de emitirlo dos veces.
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Invoice } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CBTE, DOC, IVA_RECEPTOR } from './arca/codes';
import { issueVoucher } from './arca/issue';
import { qrUrl } from './arca/qr';
import { ArcaError } from './arca/soap';
import { buildVoucher, FINAL_CONSUMER, IssuerCondition, Receiver, Voucher } from './arca/voucher';
import { FiscalService } from './fiscal.service';

export interface ReceiverInput {
  docType?: number;
  docNumber?: string;
  ivaCondition?: number;
}

// Facturas (no notas de crédito)
const INVOICE_TYPES: number[] = [CBTE.FACTURA_A, CBTE.FACTURA_B, CBTE.FACTURA_C];
const LETTERS: Record<number, string> = { 1: 'A', 3: 'A', 6: 'B', 8: 'B', 11: 'C', 13: 'C' };

/** Datos del cliente tal como los pide ARCA; sin datos, consumidor final sin identificar. */
export function toReceiver(input?: ReceiverInput | null): Receiver {
  if (!input?.docType || input.docType === DOC.CONSUMIDOR_FINAL) return FINAL_CONSUMER;
  const docNumber = (input.docNumber ?? '').replace(/\D/g, '');
  const ivaCondition = input.docType === DOC.DNI ? IVA_RECEPTOR.CONSUMIDOR_FINAL : (input.ivaCondition ?? IVA_RECEPTOR.CONSUMIDOR_FINAL);
  return { docType: input.docType, docNumber, ivaCondition };
}

@Injectable()
export class InvoicesService {
  // dos pedidos sobre la misma venta (doble toque) se atienden de a uno
  private readonly running = new Map<string, Promise<unknown>>();

  constructor(private readonly prisma: PrismaService, private readonly fiscal: FiscalService) {}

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
    const row = await this.prisma.invoice.findFirst({ where: { tenantId, saleId, env, type: { in: INVOICE_TYPES } }, orderBy: { createdAt: 'desc' } });
    return row ? this.view(tenantId, row) : null;
  }

  /** Emite la factura de una venta (o reintenta la que quedó pendiente o rechazada). */
  emit(tenantId: string, saleId: string, input?: ReceiverInput) {
    const run = (this.running.get(saleId) ?? Promise.resolve()).then(
      () => this.process(tenantId, saleId, input),
      () => this.process(tenantId, saleId, input),
    );
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.running.set(saleId, tail);
    void tail.then(() => this.running.get(saleId) === tail && this.running.delete(saleId));
    return run;
  }

  private async process(tenantId: string, saleId: string, input?: ReceiverInput) {
    const status = await this.status(tenantId);
    if (!status.active) throw new BadRequestException(status.reason);
    const config = this.fiscal.serverSetup().config as NonNullable<ReturnType<FiscalService['serverSetup']>['config']>;
    const settings = await this.prisma.fiscalSettings.findUniqueOrThrow({ where: { tenantId } });

    const sale = await this.prisma.sale.findFirst({ where: { id: saleId, tenantId }, select: { id: true, totalAmount: true } });
    if (!sale) throw new NotFoundException('Venta no encontrada');

    const { env } = config;
    let row = await this.prisma.invoice.findFirst({ where: { tenantId, saleId, env, type: { in: INVOICE_TYPES } }, orderBy: { createdAt: 'desc' } });
    if (row?.status === 'authorized') return this.view(tenantId, row);

    const wsfe = this.fiscal.service(settings.cuit);

    // El intento anterior quedó sin respuesta: antes que nada se pregunta si ARCA lo autorizó
    if (row?.status === 'pending' && row.number) {
      try {
        const found = await wsfe.find(row.pointOfSale, row.type, row.number);
        const same = found && Math.abs(found.total - row.total) < 0.005 && found.docType === row.docType && Number(found.docNumber) === Number(row.docNumber);
        if (found?.cae && same) {
          row = await this.prisma.invoice.update({ where: { id: row.id }, data: { status: 'authorized', cae: found.cae, caeExpires: found.caeExpires, date: found.date || row.date, messages: [] } });
          return this.view(tenantId, row);
        }
      } catch (error) {
        row = await this.prisma.invoice.update({ where: { id: row.id }, data: { messages: [this.fiscal.explain(error, config.representativeCuit)] } });
        return this.view(tenantId, row);
      }
    }

    const receiver = input?.docType ? toReceiver(input) : row ? toReceiver(row) : FINAL_CONSUMER;
    let voucher: Voucher;
    try {
      // El importe es lo vendido (la propina no se factura)
      voucher = buildVoucher({ issuer: settings.condition as IssuerCondition, receiver, lines: [{ amount: sale.totalAmount }], date: new Date() });
    } catch (error) {
      throw new BadRequestException(error instanceof ArcaError ? error.message : 'No se puede facturar esta venta');
    }

    const pointOfSale = settings.pointOfSale;
    const data = {
      env,
      cuit: settings.cuit,
      pointOfSale,
      type: voucher.type,
      number: null,
      status: 'pending',
      date: voucher.date,
      total: voucher.total,
      net: voucher.net,
      iva: voucher.iva,
      docType: receiver.docType,
      docNumber: receiver.docNumber,
      ivaCondition: receiver.ivaCondition,
      messages: [] as string[],
    };
    row = row
      ? await this.prisma.invoice.update({ where: { id: row.id }, data })
      : await this.prisma.invoice.create({ data: { tenantId, saleId, ...data } });
    const id = row.id;

    try {
      const result = await issueVoucher(wsfe, {
        key: `${env}:${settings.cuit}`,
        pointOfSale,
        voucher,
        onNumber: async (number) => {
          // Si otro comprobante sin autorizar tenía anotado este número, no llegó a ARCA: lo suelta
          await this.prisma.invoice.updateMany({
            where: { env, cuit: settings.cuit, pointOfSale, type: voucher.type, number, status: { not: 'authorized' }, id: { not: id } },
            data: { number: null },
          });
          await this.prisma.invoice.update({ where: { id }, data: { number } });
        },
      });
      const messages = result.messages.map((m) => `${m.code}: ${m.message}`);
      row = await this.prisma.invoice.update({
        where: { id },
        data: result.approved
          ? { status: 'authorized', number: result.number, cae: result.cae, caeExpires: result.caeExpires, messages }
          : { status: 'rejected', number: null, messages: messages.length ? messages : ['ARCA rechazó el comprobante'] },
      });
    } catch (error) {
      // Sin respuesta: se conserva el número para consultarlo en el reintento. Con un error claro, no se consumió.
      const uncertain = error instanceof ArcaError && error.uncertain;
      row = await this.prisma.invoice.update({
        where: { id },
        data: { status: 'pending', messages: [this.fiscal.explain(error, config.representativeCuit)], ...(uncertain ? {} : { number: null }) },
      });
    }
    return this.view(tenantId, row);
  }

  private async view(tenantId: string, row: Invoice) {
    const settings = await this.prisma.fiscalSettings.findUnique({ where: { tenantId } });
    const authorized = row.status === 'authorized' && !!row.cae && !!row.number;
    return {
      id: row.id,
      status: row.status as 'pending' | 'authorized' | 'rejected',
      env: row.env,
      letter: LETTERS[row.type] ?? '',
      type: row.type,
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
