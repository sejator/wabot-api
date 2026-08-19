import { Injectable, NotFoundException } from '@nestjs/common';
import { CreateGroupDto, GroupParticipantsDto, LeaveGroupDto } from './dto';
import { BaileysMessageEngine } from 'src/common/interfaces/message/baileys-message.engine';
import { WWebJSMessageEngine } from 'src/common/interfaces/message/wwebjs-message.engine';
import { WppConnectMessageEngine } from 'src/common/interfaces/message/wppconnect-message.engine';
import { Connector } from 'src/common/types/session.type';
import { ConnectorRegistry } from 'src/common/interfaces/engines/connector-registry.service';

@Injectable()
export class GroupsService {
  constructor(
    private readonly connectorRegistry: ConnectorRegistry<Connector>,
    private readonly baileysMessage: BaileysMessageEngine,
    private readonly wwebjsMessage: WWebJSMessageEngine,
    private readonly wppconnectMessage: WppConnectMessageEngine,
  ) {}

  async create(dto: CreateGroupDto) {
    return this.dispatch(dto.session_id, {
      baileys: (e) => e.createGroup(dto.session_id, dto.name, dto.participants),
      wwebjs: (e) => e.createGroup(dto.session_id, dto.name, dto.participants),
      wppconnect: (e) =>
        e.createGroup(dto.session_id, dto.name, dto.participants),
    });
  }

  async list(sessionId: string) {
    return this.dispatch(sessionId, {
      baileys: (e) => e.listGroups(sessionId),
      wwebjs: (e) => e.listGroups(sessionId),
      wppconnect: (e) => e.listGroups(sessionId),
    });
  }

  async info(sessionId: string, groupId: string) {
    return this.dispatch(sessionId, {
      baileys: (e) => e.getGroupInfo(sessionId, groupId),
      wwebjs: (e) => e.getGroupInfo(sessionId, groupId),
      wppconnect: (e) => e.getGroupInfo(sessionId, groupId),
    });
  }

  async addParticipants(dto: GroupParticipantsDto) {
    return this.dispatch(dto.session_id, {
      baileys: (e) =>
        e.addGroupParticipants(dto.session_id, dto.group_id, dto.participants),
      wwebjs: (e) =>
        e.addGroupParticipants(dto.session_id, dto.group_id, dto.participants),
      wppconnect: (e) =>
        e.addGroupParticipants(dto.session_id, dto.group_id, dto.participants),
    });
  }

  async removeParticipants(dto: GroupParticipantsDto) {
    return this.dispatch(dto.session_id, {
      baileys: (e) =>
        e.removeGroupParticipants(
          dto.session_id,
          dto.group_id,
          dto.participants,
        ),
      wwebjs: (e) =>
        e.removeGroupParticipants(
          dto.session_id,
          dto.group_id,
          dto.participants,
        ),
      wppconnect: (e) =>
        e.removeGroupParticipants(
          dto.session_id,
          dto.group_id,
          dto.participants,
        ),
    });
  }

  async promoteParticipants(dto: GroupParticipantsDto) {
    return this.dispatch(dto.session_id, {
      baileys: (e) =>
        e.promoteGroupParticipants(
          dto.session_id,
          dto.group_id,
          dto.participants,
        ),
      wwebjs: (e) =>
        e.promoteGroupParticipants(
          dto.session_id,
          dto.group_id,
          dto.participants,
        ),
      wppconnect: (e) =>
        e.promoteGroupParticipants(
          dto.session_id,
          dto.group_id,
          dto.participants,
        ),
    });
  }

  async demoteParticipants(dto: GroupParticipantsDto) {
    return this.dispatch(dto.session_id, {
      baileys: (e) =>
        e.demoteGroupParticipants(
          dto.session_id,
          dto.group_id,
          dto.participants,
        ),
      wwebjs: (e) =>
        e.demoteGroupParticipants(
          dto.session_id,
          dto.group_id,
          dto.participants,
        ),
      wppconnect: (e) =>
        e.demoteGroupParticipants(
          dto.session_id,
          dto.group_id,
          dto.participants,
        ),
    });
  }

  async leave(dto: LeaveGroupDto) {
    return this.dispatch(dto.session_id, {
      baileys: (e) => e.leaveGroup(dto.session_id, dto.group_id),
      wwebjs: (e) => e.leaveGroup(dto.session_id, dto.group_id),
      wppconnect: (e) => e.leaveGroup(dto.session_id, dto.group_id),
    });
  }

  async inviteLink(sessionId: string, groupId: string) {
    return this.dispatch(sessionId, {
      baileys: (e) => e.getGroupInviteLink(sessionId, groupId),
      wwebjs: (e) => e.getGroupInviteLink(sessionId, groupId),
      wppconnect: (e) => e.getGroupInviteLink(sessionId, groupId),
    });
  }

  private async dispatch<TResult>(
    sessionId: string,
    executor: {
      baileys: (engine: BaileysMessageEngine) => Promise<TResult>;
      wwebjs: (engine: WWebJSMessageEngine) => Promise<TResult>;
      wppconnect: (engine: WppConnectMessageEngine) => Promise<TResult>;
    },
  ): Promise<TResult> {
    const connector = this.connectorRegistry.get(sessionId);
    if (!connector) throw new NotFoundException('Session not connected');

    switch (connector.engine) {
      case 'baileys':
        return executor.baileys(this.baileysMessage);
      case 'wwebjs':
        return executor.wwebjs(this.wwebjsMessage);
      case 'wppconnect':
        return executor.wppconnect(this.wppconnectMessage);
      default:
        throw new Error('Engine tidak dikenali');
    }
  }
}
