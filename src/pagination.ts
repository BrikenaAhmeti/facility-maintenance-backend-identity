import { Transform } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

function queryInteger({ value }: { value: unknown }) {
  return typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
}

export class PaginationDto {
  @Transform(queryInteger)
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  page = 1;

  @Transform(queryInteger)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize = 20;
}

export class SearchPaginationDto extends PaginationDto {
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(254)
  search?: string;
}

export type Page<T> = {
  data: T[];
  meta: { page: number; pageSize: number; total: number; totalPages: number };
};

export function pageResult<T>(
  data: T[],
  total: number,
  { page, pageSize }: PaginationDto,
): Page<T> {
  return { data, meta: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) } };
}

export function searchPattern(search?: string) {
  return search ? '%' + search.replace(/[\\%_]/g, '\\$&') + '%' : undefined;
}
