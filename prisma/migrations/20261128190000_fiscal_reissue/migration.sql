-- Volver a facturar una venta cuya factura se anuló
-- DropIndex
DROP INDEX "invoices_saleId_env_type_key";

-- AlterTable
ALTER TABLE "invoices" ADD COLUMN     "seq" INTEGER NOT NULL DEFAULT 0;

-- CreateIndex
CREATE UNIQUE INDEX "invoices_saleId_env_type_seq_key" ON "invoices"("saleId", "env", "type", "seq");
