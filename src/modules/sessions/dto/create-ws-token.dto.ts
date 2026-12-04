import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { WS_TOKEN_MAX_TTL } from 'src/common/utils/ws-token.util';

export class CreateWsTokenDto {
  /** Masa berlaku token (detik), default 3600, maksimal 86400 */
  @IsOptional()
  @IsInt({ message: 'ttl harus berupa angka' })
  @Min(60, { message: 'ttl minimal 60 detik' })
  @Max(WS_TOKEN_MAX_TTL, { message: 'ttl maksimal 86400 detik' })
  ttl?: number;
}
