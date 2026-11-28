-- Facturar al cobrar: cuándo se factura y una sola factura por venta
-- DropIndex
DROP INDEX "invoices_saleId_idx";

-- AlterTable
ALTER TABLE "fiscal_settings" ADD COLUMN     "invoiceMode" TEXT NOT NULL DEFAULT 'ask';

-- CreateIndex
CREATE UNIQUE INDEX "invoices_saleId_env_type_key" ON "invoices"("saleId", "env", "type");

