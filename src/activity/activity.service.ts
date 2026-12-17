import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export const RETENTION_DAYS = 90;
export const MAX_ACTION = 500;
export const DEFAULT_LIMIT = 3000;
export const MAX_LIMIT = 5000;
const PURGE_EVERY_MS = 6 * 60 * 60 * 1000;
const MAX_PAST_MS = 7 * 24 * 60 * 60 * 1000; // una acción pendiente sin conexión puede llegar con retraso, pero no de hace meses
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ActivityActor {
  id: string;
  name: string;
}

// Navegador y sistema, en pocas palabras, a partir del User-Agent ("Chrome en Android")
export function deviceOf(userAgent: string | undefined): string | null {
  const ua = String(userAgent ?? '');
  if (!ua) return null;
  const os = /Android/i.test(ua) ? 'Android' : /iPhone|iPad|iPod/i.test(ua) ? 'iOS' : /Windows/i.test(ua) ? 'Windows' : /Mac OS X|Macintosh/i.test(ua) ? 'Mac' : /Linux/i.test(ua) ? 'Linux' : '';
  const browser = /Edg\//i.test(ua) ? 'Edge' : /OPR\/|Opera/i.test(ua) ? 'Opera' : /Firefox\//i.test(ua) ? 'Firefox' : /Chrome\/|CriOS/i.test(ua) ? 'Chrome' : /Safari\//i.test(ua) ? 'Safari' : '';
  return [browser, os].filter(Boolean).join(' en ') || null;
}

const csvCell = (v: string) => `"${v.replace(/"/g, '""')}"`;

// Historial de acciones de cada local: lo escribe la app al cobrar, pedir, eliminar, imprimir…; lo lee el administrador.
@Injectable()
export class ActivityService {
  private lastPurge = 0;

  constructor(private readonly prisma: PrismaService) {}

  async record(tenantId: string, actor: ActivityActor, input: { action?: unknown; at?: unknown }, device: string | null) {
    const action = String(input.action ?? '').replace(/\r\n/g, '\n').trim();
    if (!action) throw new BadRequestException('Falta la acción');
    if (action.length > MAX_ACTION) throw new BadRequestException(`La acción puede tener hasta ${MAX_ACTION} caracteres`);
    const now = Date.now();
    let createdAt = new Date(now);
    if (input.at !== undefined && input.at !== null && input.at !== '') {
      const at = new Date(String(input.at));
      // la hora la pone el servidor, salvo una acción que quedó pendiente sin conexión: se respeta su hora si es reciente y no es del futuro
      if (!Number.isNaN(at.getTime()) && at.getTime() <= now && now - at.getTime() <= MAX_PAST_MS) createdAt = at;
    }
    await this.prisma.activityLog.create({ data: { tenantId, userId: actor.id, userName: actor.name || 'Usuario', device, action, createdAt } });
    void this.purgeIfDue();
    return { ok: true };
  }

  // Lo más reciente primero, dentro de los últimos 90 días
  async list(tenantId: string, limit?: number) {
    void this.purgeIfDue();
    const take = Math.min(Math.max(Math.floor(Number(limit) || DEFAULT_LIMIT), 1), MAX_LIMIT);
    const since = new Date(Date.now() - RETENTION_DAYS * DAY_MS);
    const rows = await this.prisma.activityLog.findMany({ where: { tenantId, createdAt: { gte: since } }, orderBy: { createdAt: 'desc' }, take, select: { id: true, action: true, userName: true, device: true, createdAt: true } });
    return rows.map((r) => ({ id: r.id, action: r.action, userName: r.userName, device: r.device, timestamp: r.createdAt.toISOString() }));
  }

  // Todo lo que hay guardado (hasta 90 días) en un CSV que abre Excel: fecha, usuario, dispositivo y acción
  async exportCsv(tenantId: string) {
    const since = new Date(Date.now() - RETENTION_DAYS * DAY_MS);
    const rows = await this.prisma.activityLog.findMany({ where: { tenantId, createdAt: { gte: since } }, orderBy: { createdAt: 'desc' }, select: { action: true, userName: true, device: true, createdAt: true } });
    const lines = ['Fecha y hora,Usuario,Dispositivo,Acción'];
    for (const r of rows) {
      const text = r.action.replace(/<[^>]*>/g, '');
      lines.push([csvCell(r.createdAt.toISOString()), csvCell(r.userName), csvCell(r.device ?? ''), csvCell(text)].join(','));
    }
    return '﻿' + lines.join('\r\n') + '\r\n'; // con BOM para que Excel respete los acentos
  }

  // Borra lo que pasó de los 90 días. Se revisa como mucho cada 6 horas, aprovechando que la API ya está atendiendo.
  async purgeIfDue(): Promise<number> {
    const now = Date.now();
    if (now - this.lastPurge < PURGE_EVERY_MS) return 0;
    this.lastPurge = now;
    try {
      const res = await this.prisma.activityLog.deleteMany({ where: { createdAt: { lt: new Date(now - RETENTION_DAYS * DAY_MS) } } });
      return res.count;
    } catch {
      this.lastPurge = 0; // si falló, que se reintente en la próxima
      return 0;
    }
  }
}
