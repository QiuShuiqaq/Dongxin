import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const user = { id: 'd1744f46-c1ce-4b99-95cb-f778bcf06496', displayName: '测试家人', tokenVersion: 1 };
mock.module(new URL('../repositories/consumer.repository.js', import.meta.url).href, {
  namedExports: {
    upsertConsumerUser: async (identity: string) => {
      assert.match(identity, /^dev:/);
      return user;
    },
    getConsumerUser: async (id: string) => id === user.id ? user : null,
  },
});
const auth = await import('./consumerAuth.service.js');
const restore = (key: string, value: string | undefined) => {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
};

test('consumer tokens are separate from operations tokens and require an active user', async () => {
  const previousMode = process.env.NODE_ENV;
  const previousDev = process.env.CONSUMER_DEV_LOGIN_ENABLED;
  const previousSecret = process.env.CONSUMER_TOKEN_SECRET;
  try {
    process.env.NODE_ENV = 'test';
    process.env.CONSUMER_DEV_LOGIN_ENABLED = 'true';
    process.env.CONSUMER_TOKEN_SECRET = 'consumer-test-secret-0123456789abcdef';
    const login = await auth.loginDevelopmentConsumer('family-a');
    assert.equal((await auth.authenticateConsumerRequest(`Bearer ${login.token}`)).id, user.id);
    await assert.rejects(auth.authenticateConsumerRequest('Bearer dx1.invalid.token'), /登录状态无效/);
    await assert.rejects(auth.authenticateConsumerRequest(`Bearer ${login.token.slice(0, -1)}x`), /登录状态无效/);
    await assert.rejects(auth.authenticateConsumerRequest(undefined), /请先在小程序登录/);
  } finally {
    restore('NODE_ENV', previousMode);
    restore('CONSUMER_DEV_LOGIN_ENABLED', previousDev);
    restore('CONSUMER_TOKEN_SECRET', previousSecret);
  }
});

test('development login cannot be enabled in production', async () => {
  const previousMode = process.env.NODE_ENV;
  const previousDev = process.env.CONSUMER_DEV_LOGIN_ENABLED;
  try {
    process.env.NODE_ENV = 'production';
    process.env.CONSUMER_DEV_LOGIN_ENABLED = 'true';
    assert.throws(auth.assertConsumerConfiguration, /requires NODE_ENV=development or test/);
    await assert.rejects(auth.loginDevelopmentConsumer('family-a'), /接口不存在/);
  } finally {
    restore('NODE_ENV', previousMode);
    restore('CONSUMER_DEV_LOGIN_ENABLED', previousDev);
  }
});

test('WeChat code exchange checks response without exposing the session key', async () => {
  const previousId = process.env.WECHAT_MINIAPP_APP_ID;
  const previousSecret = process.env.WECHAT_MINIAPP_APP_SECRET;
  try {
    process.env.WECHAT_MINIAPP_APP_ID = 'wx-unit-test';
    process.env.WECHAT_MINIAPP_APP_SECRET = 'not-logged';
    const transport = async (url: URL) => {
      assert.equal(url.searchParams.get('appid'), 'wx-unit-test');
      assert.equal(url.searchParams.get('js_code'), 'temporary-code');
      return new Response(JSON.stringify({ openid: 'openid-1', session_key: 'must-not-store' }), { status: 200 });
    };
    assert.equal(await auth.exchangeWeChatCode('temporary-code', transport as typeof fetch), 'openid-1');
    await assert.rejects(auth.exchangeWeChatCode('bad-code', (async () => new Response(JSON.stringify({ errcode: 40029 }), { status: 200 })) as typeof fetch),
      /微信登录已过期/);
  } finally {
    restore('WECHAT_MINIAPP_APP_ID', previousId);
    restore('WECHAT_MINIAPP_APP_SECRET', previousSecret);
  }
});
