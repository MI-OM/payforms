import { Controller, Get, Post, Body, UseGuards, Request, Param, Query } from '@nestjs/common';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { GroupPaymentBatchService } from '../services/group-payment-batch.service';
import { CreateGroupPaymentBatchDto } from '../dto/group-payment-batch.dto';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { Roles } from '../../auth/decorators/roles.decorator';

@ApiTags('Group Payment Batches')
@Controller('groups')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('ADMIN')
@ApiBearerAuth()
export class GroupPaymentBatchController {
  constructor(private readonly batchService: GroupPaymentBatchService) {}

  @Post(':groupId/payment-batches')
  async createBatch(
    @Request() req,
    @Param('groupId') groupId: string,
    @Body() dto: CreateGroupPaymentBatchDto,
  ) {
    return this.batchService.createBatch(req.user.organization_id, groupId, dto, req.user.id);
  }

  @Get(':groupId/payment-batches')
  async listBatchesForGroup(
    @Request() req,
    @Param('groupId') groupId: string,
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 20,
  ) {
    return this.batchService.listBatches(req.user.organization_id, {
      group_id: groupId,
      page,
      limit,
    });
  }
}

@ApiTags('Group Payment Batches')
@Controller('group-payment-batches')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('ADMIN')
@ApiBearerAuth()
export class GroupPaymentBatchItemController {
  constructor(private readonly batchService: GroupPaymentBatchService) {}

  @Get()
  async listBatches(
    @Request() req,
    @Query('group_id') groupId?: string,
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 20,
  ) {
    return this.batchService.listBatches(req.user.organization_id, {
      group_id: groupId,
      page,
      limit,
    });
  }

  @Get(':id')
  async getBatch(@Request() req, @Param('id') id: string) {
    return this.batchService.getBatch(req.user.organization_id, id);
  }

  @Post(':id/notify')
  async notifyBatch(@Request() req, @Param('id') id: string) {
    return this.batchService.notifyBatch(req.user.organization_id, id);
  }

  @Post(':id/cancel')
  async cancelBatch(@Request() req, @Param('id') id: string) {
    return this.batchService.cancelBatch(req.user.organization_id, id, req.user.id);
  }
}
