import {
  HttpException,
  HttpStatus,
  Injectable,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import type { Request } from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { RedisClient } from '../shared/redis-client';

const windowScript = `
local key = KEYS[1]
local window = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local action = ARGV[3]
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
local count = redis.call('ZCARD', key)
local allowed = count < limit
if allowed and action == 'add' then
  redis.call('ZADD', key, now, ARGV[4])
  redis.call('PEXPIRE', key, window)
  count = count + 1
elseif allowed and action == 'clear' then
  redis.call('DEL', key)
end
local retryAfter = 0
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  retryAfter = math.ceil((tonumber(oldest[2]) + window - now) / 1000)
end
return { allowed and 1 or 0, retryAfter }
`;

type Action = 'check' | 'add' | 'clear';

function tooManyRequests(code: string, message: string, retryAfter: number) {
  return new HttpException({ code, message, retryAfter }, HttpStatus.TOO_MANY_REQUESTS);
}

@Injectable()
export class LoginRateLimit {
  constructor(private readonly redis: RedisClient) {}

  async enforceIp(ip: string) {
    const [allowed, retryAfter] = await this.window('ip', ip, 60_000, 'add');
    if (!allowed) throw tooManyRequests('AUTH_RATE_LIMITED', 'Too many login requests', retryAfter);
  }

  async enforceEmail(email: string, action: Action = 'check') {
    const [, retryAfter] = await this.window('email', email, 15 * 60_000, action);
    if (retryAfter)
      throw tooManyRequests('AUTH_LOCKED', 'Too many failed login attempts', retryAfter);
  }

  private async window(scope: string, value: string, duration: number, action: Action) {
    const digest = createHash('sha256').update(value).digest('hex');
    return (await this.redis.eval(
      windowScript,
      1,
      `auth:login:${scope}:${digest}`,
      duration,
      5,
      action,
      action === 'add' ? randomUUID() : '',
    )) as [number, number];
  }
}

@Injectable()
export class LoginIpGuard implements CanActivate {
  constructor(private readonly rateLimit: LoginRateLimit) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<Request>();
    const ip = request.ip ?? request.socket.remoteAddress ?? 'unknown';
    await this.rateLimit.enforceIp(ip.replace(/^::ffff:(?=\d)/i, ''));
    return true;
  }
}
