import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_GUARD, DiscoveryModule } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { SessionsModule } from './modules/sessions/sessions.module';
import { MessagesModule } from './modules/messages/messages.module';
import { ChatsModule } from './modules/chats/chats.module';
import { ContactsModule } from './modules/contacts/contacts.module';
import { GroupsModule } from './modules/groups/groups.module';
import { FileLoggerModule } from './common/logger/file-logger/file-logger.module';
import { RedisModule } from './modules/redis/redis.module';
import { ScheduleModule } from '@nestjs/schedule';
import { LogCleanupService } from './common/logger/log-cleanup.service';
import { AuthMiddleware } from './auth/auth.middleware';
import { AdminKeyService } from './auth/admin-key.service';
import { WsGateway } from './modules/ws/ws.gateway';
import { PrismaModule } from './prisma/prisma.module';

@Module({
  imports: [
    ScheduleModule.forRoot(),
    ThrottlerModule.forRoot([
      {
        ttl: 60000,
        limit: parseInt(process.env.RATE_LIMIT_PER_MINUTE || '100', 10),
      },
    ]),
    DiscoveryModule,
    PrismaModule,
    SessionsModule,
    MessagesModule,
    ChatsModule,
    ContactsModule,
    GroupsModule,
    FileLoggerModule,
    RedisModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    LogCleanupService,
    WsGateway,
    AdminKeyService,
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(AuthMiddleware)
      .exclude('docs', 'docs/{*path}', 'docs-json', 'health')
      .forRoutes('*');
  }
}
