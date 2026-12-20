import {
  DynamicModule,
  FactoryProvider,
  Module,
  ModuleMetadata,
} from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';

import { CONFIG_OPTIONS } from '../sdk/sdk.common';
import { CoinbaseSdkService } from './coinbase.sdk.service';
import { CoinbaseSdkConfig } from './coinbaseSdkConfig';

interface CoinbaseSdkModuleAsyncOptions {
  imports: ModuleMetadata['imports'];
  useFactory: (
    ...args: any[]
  ) => Promise<CoinbaseSdkConfig> | CoinbaseSdkConfig;
  inject: FactoryProvider['inject'];
}

// https://docs.nestjs.com/fundamentals/dynamic-modules
@Module({ imports: [ConfigModule] })
export class CoinbaseSdkModule {
  static registerAsync(options: CoinbaseSdkModuleAsyncOptions): DynamicModule {
    return {
      module: CoinbaseSdkModule,
      imports: options.imports,
      providers: [
        {
          provide: CONFIG_OPTIONS,
          useFactory: options.useFactory,
          inject: options.inject ?? [ConfigService],
        },
        CoinbaseSdkService,
      ],
      exports: [CoinbaseSdkService],
    };
  }
}
