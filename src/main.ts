import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import { AppModule } from './app.module';
import { setupApp } from './app.setup';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const logger = new Logger('Bootstrap');

  // CORS for the thin SSE clients, and the WebSocket adapter (see app.setup.ts).
  setupApp(app);
  logger.warn(`WARNING: CORS is enabled for local development only.`);

  await app.listen(process.env.PORT ?? 3000);
}
void bootstrap();
