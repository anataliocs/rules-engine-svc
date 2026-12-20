import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';

import { EthersSdkModule } from '../etherssdk/ethersSdk.module';
import {
  ETH_USDC,
  EthersService,
  UNISWAP_V2_USDC_WETH_PAIR,
  UNISWAP_V3_USDC_WETH_POOL,
  UNISWAP_V4_ETH_USDC_POOL_KEY,
  UNISWAP_V4_POOL_MANAGER,
  UNISWAP_V4_STATE_VIEW,
} from './ethers.service';
import EthersSseController from './ethers.sse.controller';
import { poolIdOf, PoolKey, validatePoolKey } from './uniswap-v4-math';

/** Public, keyless Ethereum mainnet WebSocket RPC. */
export const DEFAULT_WS_RPC_URL = 'wss://ethereum-rpc.publicnode.com';

/**
 * The V4 ETH/USDC pool's `PoolKey` from env (fee, tick spacing, hooks; the
 * currencies are fixed by `ETH_USDC`), validated, with its `PoolId`.
 */
export function v4PoolFromEnv(configService: ConfigService): {
  key: PoolKey;
  id: string;
} {
  const defaults = UNISWAP_V4_ETH_USDC_POOL_KEY;
  const num = (name: string, fallback: number) => {
    const value = configService.get<string>(name);
    return value === undefined || value === '' ? fallback : Number(value);
  };
  const key = validatePoolKey({
    currency0: ETH_USDC.token0.address,
    currency1: ETH_USDC.token1.address,
    fee: num('ETHERS_V4_POOL_FEE', defaults.fee),
    tickSpacing: num('ETHERS_V4_POOL_TICK_SPACING', defaults.tickSpacing),
    hooks: configService.get<string>('ETHERS_V4_POOL_HOOKS') || defaults.hooks,
  });
  return { key, id: poolIdOf(key) };
}

@Module({
  imports: [
    // WebSocket JSON-RPC: the Uniswap V2 USDC/WETH pair's reserves and Sync
    // events, the Uniswap V3 USDC/WETH pool's slot0, ticks and Swap events,
    // and the Uniswap V4 ETH/USDC pool's PoolManager Swap events (by PoolId)
    // and StateView reads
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
        v4PoolManagerAddress:
          configService.get<string>('ETHERS_V4_POOL_MANAGER_ADDRESS') ??
          UNISWAP_V4_POOL_MANAGER,
        v4StateViewAddress:
          configService.get<string>('ETHERS_V4_STATE_VIEW_ADDRESS') ??
          UNISWAP_V4_STATE_VIEW,
        v4Pool: v4PoolFromEnv(configService),
        httpRpcUrl:
          configService.get<string>('ETHERS_HTTP_RPC_URL') || undefined,
      }),
      inject: [ConfigService],
    }),
  ],
  controllers: [EthersSseController],
  providers: [EthersService],
  // Other modules can import EthersModule to consume the price streams.
  exports: [EthersService],
})
export class EthersModule {}
