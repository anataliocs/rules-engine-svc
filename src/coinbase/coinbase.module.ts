import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';

import { CoinbaseExchangeSdkModule } from '../coinbaseexchangesdk/coinbaseExchangeSdk.module';
import { CoinbaseSdkModule } from '../coinbasesdk/coinbaseSdk.module';
import { CoinbaseService, DEFAULT_CANDLE_PRODUCT_ID } from './coinbase.service';
import CoinbaseSseController from './coinbase.sse.controller';

@Module({
  imports: [
    // Advanced Trade API (api.coinbase.com): ETH-USDC price feed
    CoinbaseSdkModule.registerAsync({
      imports: [ConfigModule],
      useFactory: (configService: ConfigService) => ({
        apiKey: configService.get<string>('COINBASE_API_KEY'),
        apiSecret: configService.get<string>('COINBASE_API_SECRET'),
        baseUrl: configService.get<string>('COINBASE_API_BASE_URL'),
      }),
      inject: [ConfigService],
    }),
    // Exchange API (api.exchange.coinbase.com): ETH-USD OHLCV candle feed
    CoinbaseExchangeSdkModule.registerAsync({
      imports: [ConfigModule],
      useFactory: (configService: ConfigService) => ({
        healthCheckProductId:
          configService.get<string>('COINBASE_CANDLE_PRODUCT_ID') ??
          DEFAULT_CANDLE_PRODUCT_ID,
        baseUrl: configService.get<string>('COINBASE_EXCHANGE_API_BASE_URL'),
      }),
      inject: [ConfigService],
    }),
  ],
  controllers: [CoinbaseSseController],
  providers: [CoinbaseService],
  // Other modules can import CoinbaseModule to consume the price streams.
  exports: [CoinbaseService],
})
export class CoinbaseModule {}
