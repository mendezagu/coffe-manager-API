import { BadRequestException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ActivityService, deviceOf } from './activity.service';

// Corre contra una base Postgres real y separada (coffee_manager_test).
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL as string;
if (!TEST_DATABASE_URL) {
  throw new Error('Definí TEST_DATABASE_URL (ej: postgresql://user:password@localhost:5432/coffee_manager_test?schema=public)');
}

describe('Historial de acciones', () => {
  let prisma: PrismaService;
  let service: ActivityService;
  let a: string;
  let b: string;
  const ana = { id: 'u1', name: 'Ana' };

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } }) as PrismaService;
    await prisma.$connect();
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.activityLog.deleteMany({});
    await prisma.tenant.deleteMany({});
    service = new ActivityService(prisma);
    a = (await prisma.tenant.create({ data: { name: 'Local A' } })).id;
    b = (await prisma.tenant.create({ data: { name: 'Local B' } })).id;
  });

  it('guarda quién hizo la acción y desde qué dispositivo, y cada local ve solo lo suyo', async () => {
    await service.record(a, ana, { action: 'Se cobró la mesa <strong>4</strong>' }, 'Chrome en Android');
    await service.record(b, { id: 'u2', name: 'Beto' }, { action: 'Otra cosa' }, null);
    const list = await service.list(a);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ action: 'Se cobró la mesa <strong>4</strong>', userName: 'Ana', device: 'Chrome en Android' });
    expect(await service.list(b)).toHaveLength(1);
  });

  it('valida la acción', async () => {
    await expect(service.record(a, ana, { action: '   ' }, null)).rejects.toThrow(BadRequestException);
    await expect(service.record(a, ana, { action: 'x'.repeat(501) }, null)).rejects.toThrow(BadRequestException);
  });

  it('respeta la hora de una acción que quedó pendiente sin conexión, pero no acepta fechas del futuro ni de hace meses', async () => {
    const hace1h = new Date(Date.now() - 3600_000).toISOString();
    await service.record(a, ana, { action: 'pendiente', at: hace1h }, null);
    await service.record(a, ana, { action: 'futuro', at: new Date(Date.now() + 86400_000).toISOString() }, null);
    await service.record(a, ana, { action: 'vieja', at: new Date(Date.now() - 60 * 86400_000).toISOString() }, null);
    const rows = await prisma.activityLog.findMany({ where: { tenantId: a } });
    const at = (action: string) => rows.find((r) => r.action === action)!.createdAt.getTime();
    expect(at('pendiente')).toBe(new Date(hace1h).getTime());
    expect(at('futuro')).toBeLessThanOrEqual(Date.now());
    expect(Date.now() - at('vieja')).toBeLessThan(60_000);
  });

  it('borra lo de más de 90 días y no toca lo reciente; no lista lo vencido aunque todavía no se haya borrado', async () => {
    const old = new Date(Date.now() - 91 * 86400_000);
    const recent = new Date(Date.now() - 89 * 86400_000);
    await prisma.activityLog.create({ data: { tenantId: a, userName: 'Ana', action: 'vieja', createdAt: old } });
    await prisma.activityLog.create({ data: { tenantId: a, userName: 'Ana', action: 'reciente', createdAt: recent } });
    expect((await service.list(a)).map((r) => r.action)).toEqual(['reciente']);
    // el borrado corre al primer uso y luego como mucho cada 6 horas
    const first = await service.purgeIfDue();
    expect(first).toBeLessThanOrEqual(1);
    expect(await service.purgeIfDue()).toBe(0);
    const left = await prisma.activityLog.findMany({ where: { tenantId: a } });
    expect(left.map((r) => r.action)).toEqual(['reciente']);
  });

  it('devuelve primero lo más reciente y respeta el límite', async () => {
    for (let i = 0; i < 5; i++) await prisma.activityLog.create({ data: { tenantId: a, userName: 'Ana', action: `n${i}`, createdAt: new Date(Date.now() - (5 - i) * 1000) } });
    const rows = await service.list(a, 2);
    expect(rows.map((r) => r.action)).toEqual(['n4', 'n3']);
  });

  it('exporta un CSV sin etiquetas y con las comillas escapadas', async () => {
    await service.record(a, ana, { action: 'Se cobró la mesa <strong>4</strong> "rápido"' }, 'Chrome en Windows');
    const csv = await service.exportCsv(a);
    expect(csv.startsWith('﻿Fecha y hora,Usuario,Dispositivo,Acción')).toBe(true);
    expect(csv).toContain('"Ana","Chrome en Windows","Se cobró la mesa 4 ""rápido"""');
  });

  it('reconoce el dispositivo por el User-Agent', () => {
    expect(deviceOf('Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36')).toBe('Chrome en Android');
    expect(deviceOf('Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537.36 Edg/120')).toBe('Edge en Windows');
    expect(deviceOf('')).toBeNull();
  });
});
