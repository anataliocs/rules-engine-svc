import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { StartedWiremockContainer } from '@hellaweb3/wiremock-testcontainers-nodejs';
import { AppModule } from './../src/app.module';
import { startCoinbaseWiremock } from './support/coinbase-stubs';

describe('AppController (e2e)', () => {
  let app: INestApplication<App>;
  let wiremock: StartedWiremockContainer;

  // AppModule's Coinbase client checks the API at boot; keep it off the network.
  beforeAll(async () => {
    wiremock = await startCoinbaseWiremock();
    process.env.COINBASE_API_BASE_URL = wiremock.rpcUrl;
  }, 120_000);

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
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
    delete process.env.COINBASE_API_BASE_URL;
    await wiremock?.stop();
  });
});
