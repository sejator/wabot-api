import { Controller, Get, Query } from '@nestjs/common';
import { WebhookService } from './webhook.service';

@Controller('webhooks')
export class WebhookController {
  constructor(private readonly webhook: WebhookService) {}

  @Get('failed')
  async listFailed(
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.webhook.listFailedWebhooks(
      limit ? parseInt(limit, 10) : undefined,
      offset ? parseInt(offset, 10) : undefined,
    );
  }
}
