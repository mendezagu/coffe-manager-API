import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { Role } from '@prisma/client';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { Roles } from '../auth/roles.decorator';
import { TenantId } from '../auth/tenant.decorator';
import { RequiresFeature } from '../plans/feature.guard';
import { InvoicesService } from './invoices.service';

class EmitDto {
  // 99 consumidor final | 96 DNI | 80 CUIT
  @IsOptional() @IsIn([99, 96, 80]) docType?: number;
  @IsOptional() @IsString() @MaxLength(14) docNumber?: string;
  // 1 responsable inscripto | 4 exento | 5 consumidor final | 6 monotributo
  @IsOptional() @IsIn([1, 4, 5, 6]) ivaCondition?: number;
}

// Quien puede cobrar puede facturar
@Roles(Role.ADMIN, Role.CASHIER)
@RequiresFeature('invoicing')
@Controller('api/invoices')
export class InvoicesController {
  constructor(private readonly invoices: InvoicesService) {}

  @Get('status')
  status(@TenantId() tenantId: string) {
    return this.invoices.status(tenantId);
  }

  @Get('sale/:saleId')
  forSale(@TenantId() tenantId: string, @Param('saleId') saleId: string) {
    return this.invoices.forSale(tenantId, saleId);
  }

  // Emite o reintenta: pedirlo dos veces nunca genera dos facturas
  @Post('sale/:saleId')
  @HttpCode(200)
  emit(@TenantId() tenantId: string, @Param('saleId') saleId: string, @Body() dto: EmitDto) {
    return this.invoices.emit(tenantId, saleId, dto);
  }
}
