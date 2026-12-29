import { jest } from '@jest/globals';
import type { Response } from 'express';
import { Test, TestingModule } from '@nestjs/testing';
import { SessionsController } from './sessions.controller';
import { SessionsService } from './sessions.service';

describe('SessionsController', () => {
  let controller: SessionsController;
  const open = jest.fn<(id: string) => Promise<{ status: string }>>();

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [SessionsController],
      providers: [{ provide: SessionsService, useValue: { open } }],
    }).compile();

    controller = module.get<SessionsController>(SessionsController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it.each([
    ['pending', 202],
    ['connected', 200],
  ])('open %s dibalas %i', async (status, code) => {
    open.mockResolvedValue({ status });
    const setStatus = jest.fn();
    const res = { status: setStatus } as unknown as Response;
    await expect(controller.open('s1', res)).resolves.toEqual({ status });
    expect(setStatus).toHaveBeenCalledWith(code);
  });
});
