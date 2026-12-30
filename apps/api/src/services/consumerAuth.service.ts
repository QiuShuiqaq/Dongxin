import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { ApiError } from '../http/apiError.js';
import { getConsumerUser, upsertConsumerUser, type ConsumerUser } from '../repositories/consumer.repository.js';

const TOKEN_PREFIX = 'dxcu1';
const TOKEN_LIFETIME_SECONDS = 7 * 24 * 60 * 60;
const TokenClaims = z.object({
  aud: z.literal('dongxin-consumer'), sub: z.string().uuid(), ver: z.number().int().positive(),
  iat: z.number().int().nonnegative(), exp: z.number().int().positive(), jti: z.string().uuid(),
});
const WeChatResponse = z.object({ openid: z.string().min(1).optional(), errcode: z.number().optional() });

export function consumerApiEnabled(): boolean { return process.env.CONSUMER_API_ENABLED === 'true'; }

export function assertConsumerConfiguration(): void {
  if (process.env.CONSUMER_DEV_LOGIN_ENABLED === 'true' && !['development', 'test'].includes(process.env.NODE_ENV ?? '')) {
    throw new Error('Consumer development login requires NODE_ENV=development or test');
  }
  if (!consumerApiEnabled()) return;
  if ((process.env.CONSUMER_TOKEN_SECRET ?? '').length < 32) {
    throw new Error('CONSUMER_API_ENABLED requires a 32+ character CONSUMER_TOKEN_SECRET');
  }
  if (process.env.NODE_ENV === 'production' && (!process.env.WECHAT_MINIAPP_APP_ID || !process.env.WECHAT_MINIAPP_APP_SECRET)) {
    throw new Error('Production consumer API requires WECHAT_MINIAPP_APP_ID and WECHAT_MINIAPP_APP_SECRET');
  }
  if (!process.env.DATABASE_URL) throw new Error('Consumer API requires PostgreSQL DATABASE_URL');
}

export async function exchangeWeChatCode(code: string, transport: typeof fetch = fetch): Promise<string> {
  const appId = process.env.WECHAT_MINIAPP_APP_ID;
  const appSecret = process.env.WECHAT_MINIAPP_APP_SECRET;
  if (!appId || !appSecret) throw new ApiError(503, 'WECHAT_NOT_CONFIGURED', '微信登录暂不可用');
  const url = new URL('https://api.weixin.qq.com/sns/jscode2session');
  url.searchParams.set('appid', appId);
  url.searchParams.set('secret', appSecret);
  url.searchParams.set('js_code', code);
  url.searchParams.set('grant_type', 'authorization_code');
  let response: Response;
  try {
    response = await transport(url, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  } catch {
    throw new ApiError(502, 'WECHAT_UNAVAILABLE', '微信登录暂不可用，请稍后重试');
  }
  if (!response.ok) throw new ApiError(502, 'WECHAT_UNAVAILABLE', '微信登录暂不可用，请稍后重试');
  let body: z.infer<typeof WeChatResponse>;
  try {
    body = WeChatResponse.parse(await response.json());
  } catch {
    throw new ApiError(502, 'WECHAT_INVALID_RESPONSE', '微信登录暂不可用，请稍后重试');
  }
  if (body.errcode || !body.openid) throw new ApiError(401, 'WECHAT_CODE_INVALID', '微信登录已过期，请重试');
  return body.openid;
}

export async function loginConsumerWithWeChat(code: string) {
  const openid = await exchangeWeChatCode(code);
  const user = await upsertConsumerUser(`wechat:${process.env.WECHAT_MINIAPP_APP_ID}:${openid}`);
  return issueConsumerSession(user);
}

export async function loginDevelopmentConsumer(devUserId: string) {
  if (!['development', 'test'].includes(process.env.NODE_ENV ?? '') || process.env.CONSUMER_DEV_LOGIN_ENABLED !== 'true') {
    throw new ApiError(404, 'NOT_FOUND', '接口不存在');
  }
  const user = await upsertConsumerUser(`dev:${devUserId}`);
  return issueConsumerSession(user);
}

function issueConsumerSession(user: ConsumerUser) {
  const now = Math.floor(Date.now() / 1000);
  const claims = TokenClaims.parse({ aud: 'dongxin-consumer', sub: user.id, ver: user.tokenVersion,
    iat: now, exp: now + TOKEN_LIFETIME_SECONDS, jti: randomUUID() });
  const encoded = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signature = createHmac('sha256', tokenSecret()).update(`${TOKEN_PREFIX}.${encoded}`).digest('base64url');
  return { token: `${TOKEN_PREFIX}.${encoded}.${signature}`, expiresAt: new Date(claims.exp * 1000).toISOString(),
    user: { id: user.id, displayName: user.displayName } };
}

export async function authenticateConsumerRequest(authorization: string | undefined): Promise<{ id: string }> {
  const match = authorization?.match(/^Bearer\s+(.+)$/i);
  if (!match) throw new ApiError(401, 'CONSUMER_AUTH_REQUIRED', '请先在小程序登录');
  const [prefix, encoded, signature, extra] = match[1].split('.');
  if (prefix !== TOKEN_PREFIX || !encoded || !signature || extra) throw invalidSession();
  const expected = createHmac('sha256', tokenSecret()).update(`${TOKEN_PREFIX}.${encoded}`).digest();
  let received: Buffer;
  try { received = Buffer.from(signature, 'base64url'); } catch { throw invalidSession(); }
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) throw invalidSession();
  let claims: z.infer<typeof TokenClaims>;
  try { claims = TokenClaims.parse(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))); }
  catch { throw invalidSession(); }
  if (claims.exp <= Math.floor(Date.now() / 1000)) throw new ApiError(401, 'SESSION_EXPIRED', '登录已过期，请重新登录');
  const user = await getConsumerUser(claims.sub);
  if (!user || user.tokenVersion !== claims.ver) throw invalidSession();
  return { id: user.id };
}

function tokenSecret(): string {
  const value = process.env.CONSUMER_TOKEN_SECRET;
  if (!value || value.length < 32) throw new ApiError(503, 'CONSUMER_UNAVAILABLE', '家庭服务暂不可用');
  return value;
}

function invalidSession(): ApiError { return new ApiError(401, 'INVALID_CONSUMER_SESSION', '登录状态无效，请重新登录'); }
