import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { EthersSdkModule } from '../etherssdk/ethersSdk.module';
import {
  EthersService,
  UNISWAP_V2_USDC_WETH_PAIR,
  UNISWAP_V3_USDC_WETH_POOL,
} from './ethers.service';
import EthersSseController from './ethers.sse.controller';

/** Public, keyless Ethereum mainnet WebSocket RPC. */
export const DEFAULT_WS_RPC_URL = 'wss://ethereum-rpc.publicnode.com';

@Module({
  imports: [
    // WebSocket JSON-RPC: the Uniswap V2 USDC/WETH pair's reserves and Sync
    // events, and the Uniswap V3 USDC/WETH pool's slot0, ticks and Swap events
    EthersSdkModule.registerAsync({
      imports: [ConfigModule],
      useFactory: (configService: ConfigService) => ({
        wsRpcUrl:
          configService.get<string>('ETHERS_WS_RPC_URL') ?? DEFAULT_WS_RPC_URL,
        pairAddress:
          configService.get<string>('ETHERS_PAIR_ADDRESS') ??
          UNISWAP_V2_USDC_WETH_PAIR,
        v3PoolAddress:
          configService.get<string>('ETHERS_V3_POOL_ADDRESS') ??
          UNISWAP_V3_USDC_WETH_POOL,
        httpRpcUrl:
          configService.get<string>('ETHERS_HTTP_RPC_URL') || undefined,
      }),
      inject: [ConfigService],
    }),
  ],
  controllers: [EthersSseController],
  providers: [EthersService],
})
export class EthersModule {}
