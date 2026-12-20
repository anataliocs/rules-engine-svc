import {
  DynamicModule,
  FactoryProvider,
  Module,
  ModuleMetadata,
} from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';

import { CONFIG_OPTIONS } from '../sdk/sdk.common';
import { EthersSdkService } from './ethers.sdk.service';
import { EthersSdkConfig } from './ethersSdkConfig';

interface EthersSdkModuleAsyncOptions {
  imports: ModuleMetadata['imports'];
  useFactory: (...args: any[]) => Promise<EthersSdkConfig> | EthersSdkConfig;
  inject: FactoryProvider['inject'];
}

// https://docs.nestjs.com/fundamentals/dynamic-modules
@Module({ imports: [ConfigModule] })
export class EthersSdkModule {
  static registerAsync(options: EthersSdkModuleAsyncOptions): DynamicModule {
    return {
      module: EthersSdkModule,
      imports: options.imports,
      providers: [
        {
          provide: CONFIG_OPTIONS,
          useFactory: options.useFactory,
          inject: options.inject ?? [ConfigService],
        },
        EthersSdkService,
      ],
      exports: [EthersSdkService],
    };
  }
}
