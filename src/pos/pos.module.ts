import { Module } from '@nestjs/common';
import { PosService } from './pos.service';
import { PosController } from './pos.controller';
import { PosCostController } from './pos-cost.controller';
import { PosCostService } from './pos-cost.service';

@Module({
  controllers: [PosController, PosCostController],
  providers: [PosService, PosCostService],
  exports: [PosService],
})
export class PosModule {}
