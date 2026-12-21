import { Module } from '@nestjs/common';
import { PosService } from './pos.service';
import { PosController } from './pos.controller';
import { PosCostController } from './pos-cost.controller';
import { PosCostService } from './pos-cost.service';
import { PosAdjustmentController } from './pos-adjustment.controller';
import { PosAdjustmentService } from './pos-adjustment.service';

import { DrawerController } from './drawer.controller';
import { DrawerService } from './drawer.service';

@Module({
  controllers: [PosController, DrawerController, PosCostController, PosAdjustmentController],
  providers: [PosService, DrawerService, PosCostService, PosAdjustmentService],
  exports: [PosService],
})
export class PosModule {}
