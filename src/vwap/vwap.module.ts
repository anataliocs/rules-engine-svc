import { Module } from '@nestjs/common';

import { CoinbaseModule } from '../coinbase/coinbase.module';
import { EthersModule } from '../ethers/ethers.module';
import { VolumeService } from './volume.service';
import { VwapGateway } from './vwap.gateway';
import { VwapService } from './vwap.service';
import VwapSseController from './vwap.sse.controller';

/**
 * Volume-weighted average price: per-source ETH/USDC trade volume
 * (`VolumeService`), read through the price modules' services (their SDK
 * clients and WebSocket), and the rolling composite VWAP (`VwapService`),
 * served over SSE (`VwapSseController`) and WebSocket (`VwapGateway`).
 */
@Module({
  imports: [CoinbaseModule, EthersModule],
  controllers: [VwapSseController],
  providers: [VolumeService, VwapService, VwapGateway],
  exports: [VolumeService, VwapService],
})
export class VwapModule {}
