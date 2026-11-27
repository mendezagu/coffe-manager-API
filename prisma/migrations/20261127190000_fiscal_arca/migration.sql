-- Facturación electrónica (ARCA): datos fiscales por negocio, ticket de acceso y comprobantes
-- CreateTable
CREATE TABLE "fiscal_settings" (
    "tenantId" TEXT NOT NULL,
    "condition" TEXT NOT NULL DEFAULT 'monotributo',
    "cuit" TEXT NOT NULL DEFAULT '',
    "pointOfSale" INTEGER NOT NULL DEFAULT 1,
    "legalName" TEXT NOT NULL DEFAULT '',
    "address" TEXT NOT NULL DEFAULT '',
    "grossIncome" TEXT NOT NULL DEFAULT '',
    "activityStart" TEXT NOT NULL DEFAULT '',
    "approvedCuit" TEXT NOT NULL DEFAULT '',
    "lastCheckAt" TIMESTAMP(3),
    "lastCheckOk" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fiscal_settings_pkey" PRIMARY KEY ("tenantId")
);

-- CreateTable
CREATE TABLE "arca_tickets" (
    "key" TEXT NOT NULL,
    "payload" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "arca_tickets_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "invoices" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "saleId" TEXT,
    "env" TEXT NOT NULL,
    "cuit" TEXT NOT NULL,
    "pointOfSale" INTEGER NOT NULL,
    "type" INTEGER NOT NULL,
    "number" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "cae" TEXT,
    "caeExpires" TEXT,
    "date" TEXT NOT NULL,
    "total" DOUBLE PRECISION NOT NULL,
    "net" DOUBLE PRECISION NOT NULL,
    "iva" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "docType" INTEGER NOT NULL DEFAULT 99,
    "docNumber" TEXT NOT NULL DEFAULT '0',
    "ivaCondition" INTEGER NOT NULL DEFAULT 5,
    "creditOfId" TEXT,
    "messages" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "invoices_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "invoices_tenantId_createdAt_idx" ON "invoices"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "invoices_saleId_idx" ON "invoices"("saleId");

-- CreateIndex
CREATE UNIQUE INDEX "invoices_env_cuit_pointOfSale_type_number_key" ON "invoices"("env", "cuit", "pointOfSale", "type", "number");

-- AddForeignKey
ALTER TABLE "fiscal_settings" ADD CONSTRAINT "fiscal_settings_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "sales"("id") ON DELETE SET NULL ON UPDATE CASCADE;

