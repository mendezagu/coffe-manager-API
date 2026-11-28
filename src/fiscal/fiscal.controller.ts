import { Body, Controller, Get, HttpCode, Post, Put } from '@nestjs/common';
import { Role } from '@prisma/client';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { Roles } from '../auth/roles.decorator';
import { TenantId } from '../auth/tenant.decorator';
import { RequiresFeature } from '../plans/feature.guard';
import { IssuerCondition } from './arca/voucher';
import { FiscalService } from './fiscal.service';

class FiscalDto {
  @IsIn(['monotributo', 'responsable_inscripto', 'exento']) condition: IssuerCondition;
  @IsString() @MaxLength(14) cuit: string;
  @IsInt() @Min(1) @Max(99998) pointOfSale: number;
  @IsOptional() @IsString() @MaxLength(120) legalName?: string;
  @IsOptional() @IsString() @MaxLength(160) address?: string;
  @IsOptional() @IsString() @MaxLength(40) grossIncome?: string;
  @IsOptional() @IsString() @MaxLength(10) activityStart?: string;
  @IsOptional() @IsIn(['ask', 'always']) invoiceMode?: 'ask' | 'always';
}

// Datos fiscales del negocio: solo el administrador, y con un plan que incluya la facturación
@Roles(Role.ADMIN)
@RequiresFeature('invoicing')
@Controller('api/fiscal')
export class FiscalController {
  constructor(private readonly fiscal: FiscalService) {}

  @Get()
  get(@TenantId() tenantId: string) {
    return this.fiscal.view(tenantId);
  }

  @Put()
  save(@TenantId() tenantId: string, @Body() dto: FiscalDto) {
    return this.fiscal.save(tenantId, dto);
  }

  // Prueba la conexión con ARCA: no emite comprobantes
  @Post('check')
  @HttpCode(200)
  check(@TenantId() tenantId: string) {
    return this.fiscal.check(tenantId);
  }
}
