import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { GroupsService } from './groups.service';
import { CreateGroupDto, GroupParticipantsDto, LeaveGroupDto } from './dto';
import { SessionScoped } from 'src/auth/session-scoped.decorator';

@SessionScoped()
@Controller('groups')
export class GroupsController {
  constructor(private readonly groups: GroupsService) {}

  @Post()
  async create(@Body() dto: CreateGroupDto) {
    return this.groups.create(dto);
  }

  @Get()
  async list(@Query('session_id') sessionId: string) {
    return this.groups.list(sessionId);
  }

  @Get('info')
  async info(
    @Query('session_id') sessionId: string,
    @Query('group_id') groupId: string,
  ) {
    return this.groups.info(sessionId, groupId);
  }

  @Post('participants/add')
  async addParticipants(@Body() dto: GroupParticipantsDto) {
    return this.groups.addParticipants(dto);
  }

  @Post('participants/remove')
  async removeParticipants(@Body() dto: GroupParticipantsDto) {
    return this.groups.removeParticipants(dto);
  }

  @Post('participants/promote')
  async promoteParticipants(@Body() dto: GroupParticipantsDto) {
    return this.groups.promoteParticipants(dto);
  }

  @Post('participants/demote')
  async demoteParticipants(@Body() dto: GroupParticipantsDto) {
    return this.groups.demoteParticipants(dto);
  }

  @Post('leave')
  async leave(@Body() dto: LeaveGroupDto) {
    return this.groups.leave(dto);
  }

  @Get('invite-code')
  async inviteLink(
    @Query('session_id') sessionId: string,
    @Query('group_id') groupId: string,
  ) {
    return this.groups.inviteLink(sessionId, groupId);
  }
}
