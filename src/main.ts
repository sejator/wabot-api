import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { ValidationPipe } from '@nestjs/common';
import { FileLoggerService } from './common/logger/file-logger/file-logger.service';
import { ResponseInterceptor } from './common/interceptors/response/response.interceptor';
import { HttpExceptionFilter } from './common/filters/http-exception/http-exception.filter';
import { WsAdapter } from '@nestjs/platform-ws';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AdminKeyService } from './auth/admin-key.service';
import { createSwaggerAuthMiddleware } from './auth/swagger-auth.middleware';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    bufferLogs: true,
  });
  const PORT = process.env.PORT || 3000;
  const logger = app.get(FileLoggerService);

  app.useLogger(logger);
  // supaya onModuleDestroy jalan dan lease session dilepas saat berhenti
  // useProcessExit: listener SIGTERM milik Puppeteer menahan sinyal ulang dari
  // Nest, tanpa ini proses tidak berhenti selama ada browser aktif
  app.enableShutdownHooks(['SIGTERM', 'SIGINT'], { useProcessExit: true });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true }));

  app.useGlobalInterceptors(new ResponseInterceptor());
  app.useGlobalFilters(new HttpExceptionFilter());

  // adapter websocket
  app.useWebSocketAdapter(new WsAdapter(app));

  // Proteksi /docs (Basic Auth, password = admin API key) — harus dipasang
  // sebelum SwaggerModule.setup() karena route Swagger di-mount langsung ke
  // Express adapter, di luar jalur middleware Nest (AppModule.configure()).
  const adminKeyService = app.get(AdminKeyService);
  app.use(
    ['/docs', '/docs-json'],
    createSwaggerAuthMiddleware(adminKeyService),
  );

  const swaggerConfig = new DocumentBuilder()
    .setTitle('Wabot API')
    .setDescription('WhatsApp Notification Gateway REST API')
    .setVersion('2.0.0')
    .addApiKey({ type: 'apiKey', name: 'X-Api-Key', in: 'header' }, 'X-Api-Key')
    .build();
  const swaggerDocument = SwaggerModule.createDocument(app, swaggerConfig);
  // wajibkan skema X-Api-Key di semua endpoint, kalau tidak Swagger UI
  // nyimpen value di dialog Authorize tapi tidak pernah nempelin headernya
  swaggerDocument.security = [{ 'X-Api-Key': [] }];
  SwaggerModule.setup('docs', app, swaggerDocument);

  await app.listen(PORT);
  logger.log(`Application is running on: ${PORT}`);
}

bootstrap().catch((err) => {
  console.error('Error during application bootstrap:', err);
  process.exit(1);
});
