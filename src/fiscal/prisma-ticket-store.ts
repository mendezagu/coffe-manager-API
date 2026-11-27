// Guarda el ticket de acceso a ARCA en la base (ARCA no entrega otro mientras haya uno vigente, y el servidor puede
// reiniciarse). Token y firma van cifrados.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { AccessTicket, TicketStore } from './arca/wsaa';

export class PrismaTicketStore implements TicketStore {
  private readonly key: Buffer;

  constructor(private readonly prisma: PrismaService, secret: string) {
    this.key = createHash('sha256').update(`arca-ticket:${secret}`).digest();
  }

  async get(key: string): Promise<AccessTicket | null> {
    const row = await this.prisma.arcaTicket.findUnique({ where: { key } });
    if (!row) return null;
    try {
      const data = Buffer.from(row.payload, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', this.key, data.subarray(0, 12));
      decipher.setAuthTag(data.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8'));
    } catch {
      return null; // cambió el secreto del servidor: se pide uno nuevo
    }
  }

  async set(key: string, ticket: AccessTicket): Promise<void> {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(ticket), 'utf8'), cipher.final()]);
    const payload = Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
    const expiresAt = new Date(ticket.expiresAt);
    await this.prisma.arcaTicket.upsert({ where: { key }, create: { key, payload, expiresAt }, update: { payload, expiresAt } });
  }
}
