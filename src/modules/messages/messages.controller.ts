import { Body, Controller, Post } from '@nestjs/common';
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
} from './dto';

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

  @Post('check-number')
  async checkNumber(@Body() dto: CheckNumberDto) {
    return this.message.checkNumber(dto);
  }

  @Post('read')
  async markAsRead(@Body() dto: MarkAsReadDto) {
    return this.message.markAsRead(dto);
  }
}
