import {
  IsNotEmpty,
  IsOptional,
  IsString,
  ValidateNested,
  IsInt,
  Min,
  MinLength,
  IsUrl,
} from 'class-validator';
import { Type } from 'class-transformer';
import type { EngineType } from 'src/common/types/session.type';

class SessionAttributesDto {
  @IsOptional()
  @IsInt({ message: 'message_delay harus berupa angka' })
  @Min(0, { message: 'message_delay minimal 0 detik' })
  message_delay?: number;

  @IsOptional()
  @IsUrl(
    // require_tld: false supaya webhook ke localhost/IP privat (dev, docker
    // internal network) tidak ditolak
    {
      require_tld: false,
      require_protocol: true,
      protocols: ['http', 'https'],
    },
    { message: 'webhook_url harus berupa URL yang valid' },
  )
  webhook_url?: string;

  @IsOptional()
  @IsString({ message: 'webhook_secret harus berupa string' })
  // juga menandatangani token WS, jadi harus tahan ditebak secara offline
  @MinLength(32, { message: 'webhook_secret minimal 32 karakter' })
  webhook_secret?: string;

  @IsOptional()
  quota?: number | null; // null = unlimited, 0 = tidak bisa kirim
}

export class CreateSessionDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  @IsString()
  engine: EngineType;

  @IsOptional()
  @ValidateNested()
  @Type(() => SessionAttributesDto)
  attributes?: SessionAttributesDto;
}
