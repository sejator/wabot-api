import { Body, Controller, Post } from '@nestjs/common';
import { ChatsService } from './chats.service';
import { DeleteChatDto, ArchiveChatDto, PinChatDto } from './dto';
import { SessionScoped } from 'src/auth/session-scoped.decorator';

@SessionScoped()
@Controller('chats')
export class ChatsController {
  constructor(private readonly chats: ChatsService) {}

  @Post('archive')
  async archive(@Body() dto: ArchiveChatDto) {
    return this.chats.archiveChat(dto);
  }

  @Post('pin')
  async pin(@Body() dto: PinChatDto) {
    return this.chats.pinChat(dto);
  }

  @Post('delete')
  async delete(@Body() dto: DeleteChatDto) {
    return this.chats.deleteChat(dto);
  }
}
