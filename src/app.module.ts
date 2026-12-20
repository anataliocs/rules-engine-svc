import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { AppController } from './app.controller';
import { AppService } from './app.service';
import { CoinbaseModule } from './coinbase/coinbase.module';
import { EthersModule } from './ethers/ethers.module';
import { VwapModule } from './vwap/vwap.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      envFilePath: ['.env.dev.local', '.env'],
      isGlobal: true,
    }),
    CoinbaseModule,
    EthersModule,
    VwapModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
