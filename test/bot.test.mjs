import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildConfig,
  findPendingConflict,
  isAllowedChat,
  isPrivateChat,
  recentCreateCount,
  recordAuditPayload,
  senderIdentity,
} from '../bot.mjs';

const baseEnv = {
  TELEGRAM_BOT_TOKEN: '123456:test-token',
  TELEGRAM_ALLOWED_CHAT_IDS: '123456789, 987654321',
  OPENVIE_API_KEY: 'ovk_test_key',
  OPENVIE_BASE_URL: 'http://localhost:8080',
  OPENVIE_APP_KIND: 'leave-request',
  OPENVIE_ENTITY: 'leave_requests',
  POLL_INTERVAL_MS: '5000',
};

test('buildConfig rejects an empty or whitespace-only allowlist', () => {
  assert.throws(
    () => buildConfig({ ...baseEnv, TELEGRAM_ALLOWED_CHAT_IDS: '' }),
    /TELEGRAM_ALLOWED_CHAT_IDS/,
  );
  assert.throws(
    () => buildConfig({ ...baseEnv, TELEGRAM_ALLOWED_CHAT_IDS: ' , ' }),
    /at least one chat ID/,
  );
});

test('buildConfig parses and deduplicates allowed chat IDs', () => {
  const config = buildConfig({
    ...baseEnv,
    TELEGRAM_ALLOWED_CHAT_IDS: '123456789, 987654321\n123456789',
  });
  assert.deepEqual(config.allowedChatIds, ['123456789', '987654321']);
});

test('isAllowedChat is strict after the allowlist is mandatory', () => {
  const config = buildConfig(baseEnv);
  assert.equal(isAllowedChat(config, 123456789), true);
  assert.equal(isAllowedChat(config, 1234567890), false);
});

test('isPrivateChat rejects groups and channels', () => {
  assert.equal(isPrivateChat({ type: 'private' }), true);
  assert.equal(isPrivateChat({ type: 'group' }), false);
  assert.equal(isPrivateChat({ type: 'supergroup' }), false);
  assert.equal(isPrivateChat({ type: 'channel' }), false);
});

test('senderIdentity keeps the Telegram actor fields used for audit', () => {
  assert.deepEqual(senderIdentity({ id: 42, username: 'alice', first_name: 'Alice' }), {
    telegramUserId: '42',
    telegramUsername: 'alice',
    telegramFirstName: 'Alice',
  });
  assert.deepEqual(senderIdentity(null), {
    telegramUserId: null,
    telegramUsername: null,
    telegramFirstName: null,
  });
});

test('findPendingConflict detects the same chat or the same employee', () => {
  const state = {
    submissions: {
      first: {
        chatId: 123456789,
        employeeName: 'Nguyen Van A',
        status: 'PENDING',
      },
      approved: {
        chatId: 111111111,
        employeeName: 'Tran Van B',
        status: 'APPROVED',
      },
    },
  };

  assert.equal(findPendingConflict(state, { chatId: 123456789 })?.chatId, 123456789);
  assert.equal(
    findPendingConflict(state, { chatId: 999999999, employeeName: '  nguyen   van a ' })?.chatId,
    123456789,
  );
  assert.equal(
    findPendingConflict(state, { chatId: 999999999, employeeName: 'Tran Van B' }),
    null,
  );
});

test('recentCreateCount only counts this chat inside the rolling window', () => {
  const now = Date.parse('2026-12-06T10:00:00.000Z');
  const state = {
    submissions: {
      recent: {
        chatId: 123456789,
        createdAt: new Date(now - 30_000).toISOString(),
      },
      old: {
        chatId: 123456789,
        createdAt: new Date(now - 2 * 60 * 60 * 1000).toISOString(),
      },
      otherChat: {
        chatId: 987654321,
        createdAt: new Date(now - 30_000).toISOString(),
      },
    },
  };

  assert.equal(recentCreateCount(state, 123456789, now), 1);
  assert.equal(recentCreateCount(state, 999999999, now), 0);
});

test('recordAuditPayload maps configured manifest fields only', () => {
  const config = {
    telegramUserField: 'telegram_user_id',
    telegramUsernameField: 'telegram_username',
  };
  assert.deepEqual(recordAuditPayload(config, { id: 42, username: 'alice' }), {
    telegram_user_id: '42',
    telegram_username: 'alice',
  });
  assert.deepEqual(recordAuditPayload({ telegramUserField: '', telegramUsernameField: '' }, {
    id: 42,
    username: 'alice',
  }), {});
});
