import { Controller, Get, Query } from '@nestjs/common';
import { ContactsService } from './contacts.service';
import { SessionScoped } from 'src/auth/session-scoped.decorator';

@SessionScoped()
@Controller('contacts')
export class ContactsController {
  constructor(private readonly contacts: ContactsService) {}

  @Get()
  async getInfo(
    @Query('session_id') sessionId: string,
    @Query('phone') phone: string,
    @Query('isGroup') isGroup?: string,
  ) {
    return this.contacts.getContactInfo(sessionId, phone, isGroup === 'true');
  }
}
