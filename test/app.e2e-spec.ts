import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { StartedWiremockContainer } from '@hellaweb3/wiremock-testcontainers-nodejs';
import { AppModule } from './../src/app.module';
import { setupApp } from './../src/app.setup';
import {
  startCoinbaseWiremock,
  useCoinbaseWiremock,
} from './support/coinbase-stubs';
import { startEthersUpstream } from './support/ethers-anvil';

describe('AppController (e2e)', () => {
  let app: INestApplication<App>;
  let wiremock: StartedWiremockContainer;
  let restoreEnv: () => void;
  let ethers: { stop: () => Promise<void> };

  // AppModule's SDK clients call their upstreams at boot; keep them off the network.
  beforeAll(async () => {
    [wiremock, ethers] = await Promise.all([
      startCoinbaseWiremock(),
      startEthersUpstream(),
    ]);
    restoreEnv = useCoinbaseWiremock(wiremock);
  }, 120_000);

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    setupApp(app); // as main.ts: CORS and the WebSocket adapter
    await app.init();
  });

  it('/ (GET)', () => {
    return request(app.getHttpServer())
      .get('/')
      .expect(200)
      .expect('Hello World!');
  });

  afterEach(async () => {
    await app.close();
  });

  afterAll(async () => {
    restoreEnv?.();
    await Promise.allSettled([wiremock?.stop(), ethers?.stop()]);
  });
});
