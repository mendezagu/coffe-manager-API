import { Module } from '@nestjs/common';
import { FiscalModule } from '../fiscal/fiscal.module';
import { QrModule } from '../qr/qr.module';
import { DeliveryController, DeliveryPublicController } from './delivery.controller';
import { DeliveryService } from './delivery.service';

@Module({
  imports: [QrModule, FiscalModule],
  controllers: [DeliveryController, DeliveryPublicController],
  providers: [DeliveryService],
})
export class DeliveryModule {}
