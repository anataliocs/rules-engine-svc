import {
  DynamicModule,
  FactoryProvider,
  Module,
  ModuleMetadata,
} from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';

import { CONFIG_OPTIONS } from '../sdk/sdk.common';
import { CoinbaseExchangeSdkService } from './coinbase.exchange.sdk.service';
import { CoinbaseExchangeSdkConfig } from './coinbaseExchangeSdkConfig';

interface CoinbaseExchangeSdkModuleAsyncOptions {
  imports: ModuleMetadata['imports'];
  useFactory: (
    ...args: any[]
  ) => Promise<CoinbaseExchangeSdkConfig> | CoinbaseExchangeSdkConfig;
  inject: FactoryProvider['inject'];
}

// https://docs.nestjs.com/fundamentals/dynamic-modules
@Module({ imports: [ConfigModule] })
export class CoinbaseExchangeSdkModule {
  static registerAsync(
    options: CoinbaseExchangeSdkModuleAsyncOptions,
  ): DynamicModule {
    return {
      module: CoinbaseExchangeSdkModule,
      imports: options.imports,
      providers: [
        {
          provide: CONFIG_OPTIONS,
          useFactory: options.useFactory,
          inject: options.inject ?? [ConfigService],
        },
        CoinbaseExchangeSdkService,
      ],
      exports: [CoinbaseExchangeSdkService],
    };
  }
}
