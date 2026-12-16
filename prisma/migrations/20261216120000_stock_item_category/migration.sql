-- Categoría del insumo (lácteos, fiambres, almacén…). Sin valor = la sugiere el panel por el nombre.
ALTER TABLE "stock_items" ADD COLUMN "category" TEXT;
