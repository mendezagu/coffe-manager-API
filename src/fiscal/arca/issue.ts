// Emisión segura: nunca dos comprobantes por la misma venta ni saltos de numeración.
import { Voucher } from './voucher';
import { ArcaError } from './soap';
import { CaeResult, Wsfe } from './wsfe';

type Service = Pick<Wsfe, 'lastNumber' | 'authorize' | 'find'>;

// Los comprobantes de un mismo punto de venta y tipo se numeran en orden: se emiten de a uno
const queues = new Map<string, Promise<unknown>>();
function inTurn<T>(key: string, job: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(job, job);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  queues.set(key, tail);
  void tail.then(() => queues.get(key) === tail && queues.delete(key));
  return run;
}

export interface IssueRequest {
  key: string; // negocio y entorno: separa las colas de cada facturador
  pointOfSale: number;
  voucher: Voucher;
  /** Número que quedó "pedido y sin respuesta" en un intento anterior de ESTA venta. */
  pendingNumber?: number | null;
  /** Se llama antes de pedir el CAE, para dejar anotado el número que se va a usar. */
  onNumber?: (number: number) => Promise<void>;
}

export function issueVoucher(service: Service, req: IssueRequest): Promise<CaeResult> {
  const { pointOfSale, voucher } = req;
  return inTurn(`${req.key}:${pointOfSale}:${voucher.type}`, async () => {
    // ¿El intento anterior llegó a ARCA? Si ese número existe y coincide, ya está facturado
    const recover = async (number: number): Promise<CaeResult | null> => {
      const found = await service.find(pointOfSale, voucher.type, number);
      if (!found?.cae) return null;
      const same =
        Math.abs(found.total - voucher.total) < 0.005 && found.docType === voucher.receiver.docType && Number(found.docNumber) === Number(voucher.receiver.docNumber);
      return same ? { approved: true, cae: found.cae, caeExpires: found.caeExpires, number, messages: [] } : null;
    };

    if (req.pendingNumber) {
      const done = await recover(req.pendingNumber);
      if (done) return done;
    }

    const number = (await service.lastNumber(pointOfSale, voucher.type)) + 1;
    await req.onNumber?.(number);
    try {
      return await service.authorize(pointOfSale, number, voucher);
    } catch (e) {
      if (!(e instanceof ArcaError) || !e.uncertain) throw e;
      // Se cortó después de pedir: puede que ARCA lo haya autorizado igual
      const done = await recover(number).catch(() => null);
      if (done) return done;
      throw e;
    }
  });
}
