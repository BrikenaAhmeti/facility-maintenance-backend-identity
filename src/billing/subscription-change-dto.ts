import { Transform, Type } from 'class-transformer';
import {
  ArrayNotEmpty,
  IsArray,
  IsObject,
  IsString,
  IsUUID,
  Length,
  Matches,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { QuoteSiteDto } from '../quotes/quote-dto';

const provided = (_: unknown, value: unknown) => value !== undefined;

class SubscriptionSiteDto extends QuoteSiteDto {
  @ValidateIf(provided)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(1, 120)
  name?: string;
}

export class QuoteSubscriptionChangeDto {
  @ValidateIf(provided)
  @IsUUID()
  planVersionId?: string;

  @ValidateIf(provided)
  @MaxLength(64)
  @Matches(/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/)
  segmentCode?: string;

  @IsArray()
  @ArrayNotEmpty()
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => SubscriptionSiteDto)
  sites!: SubscriptionSiteDto[];
}
