import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const logger = new Logger('Bootstrap');

  // Allow the thin SSE client (served by WebStorm's built-in server) locally.
  //TODO only enable this in local and dev envs
  app.enableCors({
    origin: [
      'http://localhost:3000',
      'http://localhost:63342',
      'http://localhost:63343',
    ],
    methods: ['GET'],
  });
  logger.warn(`WARNING: CORS is enabled for local development only.`);

  await app.listen(process.env.PORT ?? 3000);
}
void bootstrap();
