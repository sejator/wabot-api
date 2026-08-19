import { Injectable } from '@nestjs/common';
import { CreateGroupDto, GroupParticipantsDto, LeaveGroupDto } from './dto';
import { BaileysMessageEngine } from 'src/common/interfaces/message/baileys-message.engine';
import { WWebJSMessageEngine } from 'src/common/interfaces/message/wwebjs-message.engine';
import { WppConnectMessageEngine } from 'src/common/interfaces/message/wppconnect-message.engine';
import { Connector } from 'src/common/types/session.type';
import { ConnectorRegistry } from 'src/common/interfaces/engines/connector-registry.service';
import { dispatchByEngine } from 'src/common/interfaces/engines/engine-dispatcher.util';

@Injectable()
export class GroupsService {
  constructor(
    private readonly connectorRegistry: ConnectorRegistry<Connector>,
    private readonly baileysMessage: BaileysMessageEngine,
    private readonly wwebjsMessage: WWebJSMessageEngine,
    private readonly wppconnectMessage: WppConnectMessageEngine,
  ) {}

  async create(dto: CreateGroupDto) {
    const connector = this.connectorRegistry.getOrThrow(dto.session_id);
    return dispatchByEngine(connector, {
      baileys: () =>
        this.baileysMessage.createGroup(
          dto.session_id,
          dto.name,
          dto.participants,
        ),
      wwebjs: () =>
        this.wwebjsMessage.createGroup(
          dto.session_id,
          dto.name,
          dto.participants,
        ),
      wppconnect: () =>
        this.wppconnectMessage.createGroup(
          dto.session_id,
          dto.name,
          dto.participants,
        ),
    });
  }

  async list(sessionId: string) {
    const connector = this.connectorRegistry.getOrThrow(sessionId);
    return dispatchByEngine(connector, {
      baileys: () => this.baileysMessage.listGroups(sessionId),
      wwebjs: () => this.wwebjsMessage.listGroups(sessionId),
      wppconnect: () => this.wppconnectMessage.listGroups(sessionId),
    });
  }

  async info(sessionId: string, groupId: string) {
    const connector = this.connectorRegistry.getOrThrow(sessionId);
    return dispatchByEngine(connector, {
      baileys: () => this.baileysMessage.getGroupInfo(sessionId, groupId),
      wwebjs: () => this.wwebjsMessage.getGroupInfo(sessionId, groupId),
      wppconnect: () => this.wppconnectMessage.getGroupInfo(sessionId, groupId),
    });
  }

  async addParticipants(dto: GroupParticipantsDto) {
    const connector = this.connectorRegistry.getOrThrow(dto.session_id);
    return dispatchByEngine(connector, {
      baileys: () =>
        this.baileysMessage.addGroupParticipants(
          dto.session_id,
          dto.group_id,
          dto.participants,
        ),
      wwebjs: () =>
        this.wwebjsMessage.addGroupParticipants(
          dto.session_id,
          dto.group_id,
          dto.participants,
        ),
      wppconnect: () =>
        this.wppconnectMessage.addGroupParticipants(
          dto.session_id,
          dto.group_id,
          dto.participants,
        ),
    });
  }

  async removeParticipants(dto: GroupParticipantsDto) {
    const connector = this.connectorRegistry.getOrThrow(dto.session_id);
    return dispatchByEngine(connector, {
      baileys: () =>
        this.baileysMessage.removeGroupParticipants(
          dto.session_id,
          dto.group_id,
          dto.participants,
        ),
      wwebjs: () =>
        this.wwebjsMessage.removeGroupParticipants(
          dto.session_id,
          dto.group_id,
          dto.participants,
        ),
      wppconnect: () =>
        this.wppconnectMessage.removeGroupParticipants(
          dto.session_id,
          dto.group_id,
          dto.participants,
        ),
    });
  }

  async promoteParticipants(dto: GroupParticipantsDto) {
    const connector = this.connectorRegistry.getOrThrow(dto.session_id);
    return dispatchByEngine(connector, {
      baileys: () =>
        this.baileysMessage.promoteGroupParticipants(
          dto.session_id,
          dto.group_id,
          dto.participants,
        ),
      wwebjs: () =>
        this.wwebjsMessage.promoteGroupParticipants(
          dto.session_id,
          dto.group_id,
          dto.participants,
        ),
      wppconnect: () =>
        this.wppconnectMessage.promoteGroupParticipants(
          dto.session_id,
          dto.group_id,
          dto.participants,
        ),
    });
  }

  async demoteParticipants(dto: GroupParticipantsDto) {
    const connector = this.connectorRegistry.getOrThrow(dto.session_id);
    return dispatchByEngine(connector, {
      baileys: () =>
        this.baileysMessage.demoteGroupParticipants(
          dto.session_id,
          dto.group_id,
          dto.participants,
        ),
      wwebjs: () =>
        this.wwebjsMessage.demoteGroupParticipants(
          dto.session_id,
          dto.group_id,
          dto.participants,
        ),
      wppconnect: () =>
        this.wppconnectMessage.demoteGroupParticipants(
          dto.session_id,
          dto.group_id,
          dto.participants,
        ),
    });
  }

  async leave(dto: LeaveGroupDto) {
    const connector = this.connectorRegistry.getOrThrow(dto.session_id);
    return dispatchByEngine(connector, {
      baileys: () =>
        this.baileysMessage.leaveGroup(dto.session_id, dto.group_id),
      wwebjs: () => this.wwebjsMessage.leaveGroup(dto.session_id, dto.group_id),
      wppconnect: () =>
        this.wppconnectMessage.leaveGroup(dto.session_id, dto.group_id),
    });
  }

  async inviteLink(sessionId: string, groupId: string) {
    const connector = this.connectorRegistry.getOrThrow(sessionId);
    return dispatchByEngine(connector, {
      baileys: () => this.baileysMessage.getGroupInviteLink(sessionId, groupId),
      wwebjs: () => this.wwebjsMessage.getGroupInviteLink(sessionId, groupId),
      wppconnect: () =>
        this.wppconnectMessage.getGroupInviteLink(sessionId, groupId),
    });
  }
}
