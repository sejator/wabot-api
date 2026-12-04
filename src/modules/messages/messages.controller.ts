import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { MessagesService } from './messages.service';
import {
  CreateMessageDto,
  CreateMessageMultipleDto,
  CreateImageMessageDto,
  CreateVideoMessageDto,
  CreateDocumentMessageDto,
  CheckNumberDto,
  MarkAsReadDto,
  CreateLocationMessageDto,
  CreateContactMessageDto,
  CreateStickerMessageDto,
  SendPresenceDto,
  SendReactionDto,
  DeleteMessageDto,
  ReplyMessageDto,
} from './dto';
import { SessionScoped } from 'src/auth/session-scoped.decorator';

@SessionScoped()
@Controller('send')
export class MessagesController {
  constructor(private readonly message: MessagesService) {}

  @Post('message')
  async sendText(@Body() dto: CreateMessageDto) {
    return this.message.sendMessage(dto);
  }

  @Post('message-multiple')
  async sendTextMultiple(@Body() dto: CreateMessageMultipleDto) {
    return this.message.sendMessageMultiple(dto);
  }

  /** Balas pesan masuk, message_id & phone dari payload webhook message.incoming */
  @Post('reply')
  async sendReply(@Body() dto: ReplyMessageDto) {
    return this.message.sendReply(dto);
  }

  @Post('image')
  async sendImage(@Body() dto: CreateImageMessageDto) {
    return this.message.sendImage(dto);
  }

  @Post('video')
  async sendVideo(@Body() dto: CreateVideoMessageDto) {
    return this.message.sendVideo(dto);
  }

  @Post('document')
  async sendDocument(@Body() dto: CreateDocumentMessageDto) {
    return this.message.sendDocument(dto);
  }

  @Post('location')
  async sendLocation(@Body() dto: CreateLocationMessageDto) {
    return this.message.sendLocation(dto);
  }

  @Post('contact')
  async sendContact(@Body() dto: CreateContactMessageDto) {
    return this.message.sendContact(dto);
  }

  @Post('sticker')
  async sendSticker(@Body() dto: CreateStickerMessageDto) {
    return this.message.sendSticker(dto);
  }

  @Post('check-number')
  async checkNumber(@Body() dto: CheckNumberDto) {
    return this.message.checkNumber(dto);
  }

  @Post('read')
  async markAsRead(@Body() dto: MarkAsReadDto) {
    return this.message.markAsRead(dto);
  }

  @Post('presence')
  async sendPresence(@Body() dto: SendPresenceDto) {
    return this.message.sendPresence(dto);
  }

  @Post('reaction')
  async sendReaction(@Body() dto: SendReactionDto) {
    return this.message.sendReaction(dto);
  }

  @Post('delete')
  async deleteMessage(@Body() dto: DeleteMessageDto) {
    return this.message.deleteMessage(dto);
  }

  @Get('messages')
  async listMessages(
    @Query('session_id') sessionId: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.message.listMessages(
      sessionId,
      limit ? parseInt(limit, 10) : undefined,
      offset ? parseInt(offset, 10) : undefined,
    );
  }

  @Get('messages/:id')
  async getMessage(
    @Param('id') id: string,
    @Query('session_id') sessionId: string,
  ) {
    return this.message.getMessage(sessionId, id);
  }
}
