import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { SessionsService } from './sessions.service';
import { CreateSessionDto } from './dto/create-session.dto';
import { UpdateSessionDto } from './dto/update-session.dto';
import { CreateWsTokenDto } from './dto/create-ws-token.dto';

@Controller('sessions')
export class SessionsController {
  constructor(private readonly sessions: SessionsService) {}

  @Post()
  async create(@Body() dto: CreateSessionDto) {
    return await this.sessions.create(dto);
  }

  @Post(':id/connect')
  @HttpCode(200)
  async connect(@Param('id') id: string) {
    return await this.sessions.connect(id);
  }

  /** Mulai koneksi tanpa menunggu QR; hasilnya dikirim sebagai event */
  @Post(':id/open')
  async open(
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.sessions.open(id);
    res.status(result.status === 'connected' ? 200 : 202);
    return result;
  }

  @Get(':id/qr')
  async qr(@Param('id') id: string) {
    return await this.sessions.getQr(id);
  }

  /** Token sementara untuk koneksi WebSocket /ws (query ?token=) */
  @Post(':id/ws-token')
  @HttpCode(200)
  async wsToken(@Param('id') id: string, @Body() dto: CreateWsTokenDto) {
    return await this.sessions.createWsToken(id, dto.ttl);
  }

  @Get(':id/status')
  async status(@Param('id') id: string) {
    return await this.sessions.status(id);
  }

  @Get()
  async find(@Query('name') name?: string) {
    if (!name) return await this.sessions.findAll();
    return await this.sessions.find(name);
  }

  @Put(':id')
  @HttpCode(200)
  async update(@Param('id') id: string, @Body() dto: UpdateSessionDto) {
    return await this.sessions.update(id, dto);
  }

  @Post(':id/reconnect')
  @HttpCode(200)
  async reconnect(@Param('id') id: string) {
    return await this.sessions.reconnect(id);
  }

  @Delete(':id')
  async stop(@Param('id') id: string) {
    return await this.sessions.stop(id);
  }

  /**
   * Force delete session/connector dari in-memory registry.
   * Mengembalikan objek { ok: boolean, message: string, sessionId?: string }
   */
  @Delete(':id/force')
  async forceDelete(@Param('id') id: string) {
    return await this.sessions.forceDelete(id);
  }
}
