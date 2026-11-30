import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { CoinbaseSdkModule } from '../coinbasesdk/coinbaseSdk.module';
import { CoinbaseService } from './coinbase.service';
import CoinbaseSseController from './coinbase.sse.controller';

@Module({
  imports: [
    CoinbaseSdkModule.registerAsync({
      imports: [ConfigModule],
      useFactory: (configService: ConfigService) => ({
        apiKey: configService.get<string>('COINBASE_API_KEY'),
        apiSecret: configService.get<string>('COINBASE_API_SECRET'),
        baseUrl: configService.get<string>('COINBASE_API_BASE_URL'),
      }),
      inject: [ConfigService],
    }),
  ],
  controllers: [CoinbaseSseController],
  providers: [CoinbaseService],
})
export class CoinbaseModule {}
