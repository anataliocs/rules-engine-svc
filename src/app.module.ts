import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { CoinbaseModule } from './coinbase/coinbase.module';
import { EthersModule } from './ethers/ethers.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      envFilePath: ['.env.dev.local', '.env'],
      isGlobal: true,
    }),
    CoinbaseModule,
    EthersModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
