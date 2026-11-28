import { Module } from '@nestjs/common';
import { FiscalController } from './fiscal.controller';
import { FiscalService } from './fiscal.service';
import { InvoicesController } from './invoices.controller';
import { InvoicesService } from './invoices.service';

@Module({
  controllers: [FiscalController, InvoicesController],
  providers: [FiscalService, InvoicesService],
  exports: [FiscalService, InvoicesService],
})
export class FiscalModule {}
