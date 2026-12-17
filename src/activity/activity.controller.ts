import { Body, Controller, Get, Headers, Post, Query, Req, Res } from '@nestjs/common';
import { Role } from '@prisma/client';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { Roles } from '../auth/roles.decorator';
import { TenantId } from '../auth/tenant.decorator';
import { RequiresFeature } from '../plans/feature.guard';
import { ActivityService, MAX_ACTION, deviceOf } from './activity.service';

class RecordDto {
  @IsString() @MaxLength(MAX_ACTION + 100) action!: string;
  @IsOptional() @IsString() @MaxLength(40) at?: string;
}

// Historial de acciones del local. Escribe cualquier usuario del local; lo lee solo el administrador (plan con historial).
// No hay forma de borrarlo ni de editarlo: se vence solo a los 90 días.
@Controller('api/activity')
export class ActivityController {
  constructor(private readonly activity: ActivityService) {}

  @Post()
  record(@TenantId() tenantId: string, @Req() req: any, @Headers('user-agent') userAgent: string, @Body() dto: RecordDto) {
    return this.activity.record(tenantId, { id: req.user.id, name: req.user.name }, dto, deviceOf(userAgent));
  }

  @Roles(Role.ADMIN)
  @RequiresFeature('logs')
  @Get()
  list(@TenantId() tenantId: string, @Query('limit') limit?: string) {
    return this.activity.list(tenantId, limit ? Number(limit) : undefined);
  }

  @Roles(Role.ADMIN)
  @RequiresFeature('logs')
  @Get('export')
  async export(@TenantId() tenantId: string, @Res() res: any) {
    const csv = await this.activity.exportCsv(tenantId);
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="historial.csv"' });
    res.send(csv);
  }
}
