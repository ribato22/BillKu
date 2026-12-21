import { Module } from '@nestjs/common';
import { PosService } from './pos.service';
import { PosController } from './pos.controller';
import { PosCostController } from './pos-cost.controller';
import { PosCostService } from './pos-cost.service';
import { PosAdjustmentController } from './pos-adjustment.controller';
import { PosAdjustmentService } from './pos-adjustment.service';

@Module({
  controllers: [PosController, PosCostController, PosAdjustmentController],
  providers: [PosService, PosCostService, PosAdjustmentService],
  exports: [PosService],
})
export class PosModule {}
