import { chmod, readFile, rename, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const ENV_FILE = '.env';
const SUBMISSIONS_FILE = 'submissions.json';
const UPDATE_OFFSET_FILE = 'update-offset.json';
const CHAT_SESSIONS_FILE = 'chat-sessions.json';
const GREETED_FILE = 'greeted-chats.json';
const TELEGRAM_USERS_FILE = 'telegram-users.json';

const TERMINAL_APPROVAL_STATUSES = new Set(['APPROVED', 'REJECTED']);
const MAX_CREATES_PER_WINDOW = 3;
const CREATE_WINDOW_MS = 60 * 60 * 1000;

class ServiceError extends Error {
  constructor(message, { status = null } = {}) {
    super(message);
    this.name = 'ServiceError';
    this.httpStatus = status;
  }
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function errorLabel(error) {
  return error instanceof ServiceError ? error.message : 'unexpected error';
}

async function readEnvFile() {
  let source;
  try {
    source = await readFile(ENV_FILE, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new ServiceError('Missing .env. Copy .env.example to .env and fill in the values.');
    }
    throw new ServiceError('Cannot read .env.');
  }

  const values = {};
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const separator = line.indexOf('=');
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

export function buildConfig(values) {
  const required = [
    'TELEGRAM_BOT_TOKEN',
    'TELEGRAM_ALLOWED_CHAT_IDS',
    'OPENVIE_API_KEY',
    'OPENVIE_BASE_URL',
    'OPENVIE_APP_KIND',
    'OPENVIE_ENTITY',
    'POLL_INTERVAL_MS',
  ];
  const missing = required.filter((key) => !values[key]);
  if (missing.length) throw new ServiceError(`Missing .env values: ${missing.join(', ')}.`);
  if (!values.OPENVIE_API_KEY.startsWith('ovk_')) {
    throw new ServiceError('OPENVIE_API_KEY must be an ovk_ API key.');
  }
  try {
    new URL(values.OPENVIE_BASE_URL);
  } catch {
    throw new ServiceError('OPENVIE_BASE_URL must be a valid URL.');
  }
  const pollIntervalMs = Number(values.POLL_INTERVAL_MS);
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 1000) {
    throw new ServiceError('POLL_INTERVAL_MS must be a number of at least 1000.');
  }
  const allowedChatIds = [...new Set(
    String(values.TELEGRAM_ALLOWED_CHAT_IDS || '')
      .split(/[\s,]+/)
      .map((value) => value.trim())
      .filter(Boolean),
  )];
  if (allowedChatIds.length === 0) {
    throw new ServiceError('TELEGRAM_ALLOWED_CHAT_IDS must contain at least one chat ID.');
  }
  const autoSubmit = !['0', 'false', 'no', 'off'].includes(
    String(values.OPENVIE_AUTO_SUBMIT ?? 'true').trim().toLowerCase(),
  );
  return {
    telegramToken: values.TELEGRAM_BOT_TOKEN,
    openVieApiKey: values.OPENVIE_API_KEY,
    openVieBaseUrl: values.OPENVIE_BASE_URL.replace(/\/+$/, ''),
    appKind: values.OPENVIE_APP_KIND,
    entity: values.OPENVIE_ENTITY,
    pollIntervalMs,
    allowedChatIds,
    autoSubmit,
    phoneField: String(values.OPENVIE_PHONE_FIELD || '').trim(),
    telegramUserField: String(values.OPENVIE_TELEGRAM_USER_FIELD || '').trim(),
    telegramUsernameField: String(values.OPENVIE_TELEGRAM_USERNAME_FIELD || '').trim(),
  };
}

export function isAllowedChat(config, chatId) {
  return config.allowedChatIds.includes(String(chatId));
}

export function isPrivateChat(chat) {
  return chat?.type === 'private';
}

export function senderIdentity(sender) {
  return {
    telegramUserId: sender?.id == null ? null : String(sender.id),
    telegramUsername: sender?.username || null,
    telegramFirstName: sender?.first_name || null,
  };
}

function normalizeEmployeeName(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function findPendingConflict(state, { chatId, employeeName }) {
  const employeeKey = normalizeEmployeeName(employeeName);
  return Object.values(state.submissions || {}).find((submission) => {
    const status = submission?.status || 'PENDING';
    if (status !== 'PENDING') return false;
    if (String(submission.chatId) === String(chatId)) return true;
    return Boolean(employeeKey)
      && normalizeEmployeeName(submission.employeeName) === employeeKey;
  }) || null;
}

export function recentCreateCount(state, chatId, now = Date.now()) {
  return Object.values(state.submissions || {}).filter((submission) => {
    if (String(submission?.chatId) !== String(chatId)) return false;
    const createdAt = Date.parse(submission.createdAt);
    return Number.isFinite(createdAt) && now - createdAt < CREATE_WINDOW_MS;
  }).length;
}

function updateIdempotencyKey(updateId) {
  return Number.isSafeInteger(updateId) ? `telegram-update-${updateId}` : undefined;
}

function callbackIdempotencyKey(callbackId) {
  return callbackId ? `telegram-callback-${callbackId}` : undefined;
}

async function readJson(fileName, fallback) {
  try {
    const raw = await readFile(fileName, 'utf8');
    await chmod(fileName, 0o600);
    return JSON.parse(raw);
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback;
    throw new ServiceError(`Cannot read ${fileName}.`);
  }
}

async function writePrivateJson(fileName, value) {
  const temporaryFile = `${fileName}.tmp`;
  await writeFile(temporaryFile, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await chmod(temporaryFile, 0o600);
  await rename(temporaryFile, fileName);
  await chmod(fileName, 0o600);
}

async function loadSubmissions() {
  const data = await readJson(SUBMISSIONS_FILE, {});
  if (!data || Array.isArray(data) || typeof data !== 'object') {
    throw new ServiceError('submissions.json must contain an object.');
  }
  return data;
}

async function loadChatSessions() {
  const data = await readJson(CHAT_SESSIONS_FILE, {});
  if (!data || Array.isArray(data) || typeof data !== 'object') {
    throw new ServiceError('chat-sessions.json must contain an object.');
  }
  return data;
}

async function loadGreetedChats() {
  const data = await readJson(GREETED_FILE, {});
  if (!data || Array.isArray(data) || typeof data !== 'object') {
    throw new ServiceError('greeted-chats.json must contain an object.');
  }
  return data;
}

async function loadTelegramUsers() {
  const data = await readJson(TELEGRAM_USERS_FILE, {});
  if (!data || Array.isArray(data) || typeof data !== 'object') {
    throw new ServiceError('telegram-users.json must contain an object.');
  }
  return data;
}

async function loadOffset() {
  const data = await readJson(UPDATE_OFFSET_FILE, { offset: 0 });
  return Number.isSafeInteger(data?.offset) && data.offset >= 0 ? data.offset : 0;
}

function apiPath(config, recordId = '') {
  const base = `${config.openVieBaseUrl}/api/v1/bizapp-data/${encodeURIComponent(config.appKind)}/${encodeURIComponent(config.entity)}`;
  return recordId ? `${base}/${encodeURIComponent(recordId)}` : base;
}

function chatSessionPath(sessionId = '') {
  const base = '/api/v1/chat/sessions';
  return sessionId ? `${base}/${encodeURIComponent(sessionId)}` : base;
}

async function openVieRequest(config, method, url, body, extraHeaders = {}) {
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${config.openVieApiKey}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...extraHeaders,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(120_000),
    });
  } catch (error) {
    console.error(`OpenVie fetch failed for ${url}: ${error?.cause?.code ?? error?.cause?.message ?? error?.message ?? error}`);
    throw new ServiceError('OpenVie request failed. Check network and OPENVIE_BASE_URL.');
  }
  if (!response.ok) {
    let detail = '';
    try {
      const error = await response.json();
      if (typeof error?.message === 'string' && error.message.trim()) {
        detail = ` ${error.message.trim()}`;
      }
    } catch {
      // Preserve the HTTP status when the server did not return a JSON error body.
    }
    throw new ServiceError(`OpenVie returned HTTP ${response.status}.${detail}`, { status: response.status });
  }
  try {
    return await response.json();
  } catch {
    throw new ServiceError('OpenVie returned invalid JSON.');
  }
}

async function telegramRequest(config, method, payload) {
  let response;
  try {
    response = await fetch(`https://api.telegram.org/bot${config.telegramToken}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(method === 'getUpdates' ? 35_000 : 15_000),
    });
  } catch {
    throw new ServiceError('Telegram request failed. Check network and TELEGRAM_BOT_TOKEN.');
  }
  if (!response.ok) throw new ServiceError(`Telegram returned HTTP ${response.status}.`);
  let data;
  try {
    data = await response.json();
  } catch {
    throw new ServiceError('Telegram returned invalid JSON.');
  }
  if (!data.ok) throw new ServiceError('Telegram rejected the request. Check TELEGRAM_BOT_TOKEN.');
  return data.result;
}

async function sendMessage(config, chatId, text, extra = {}) {
  return telegramRequest(config, 'sendMessage', { chat_id: chatId, text, ...extra });
}

function greetingText() {
  return [
    'Chào bạn 👋 Mình là trợ lý đơn xin nghỉ phép.',
    'Mình có thể giúp gì cho bạn? Bạn có thể bấm nút bên dưới hoặc nhắn tự nhiên, ví dụ: “Tôi muốn xin nghỉ phép ngày mai”.',
    'Bạn có thể dùng /phone để chia sẻ số điện thoại khi cần.',
  ].join('\n\n');
}

function greetingExtra() {
  return {
    reply_markup: {
      inline_keyboard: [
        [{ text: 'Tạo đơn xin nghỉ', callback_data: 'openvie:new-leave' }],
        [{ text: 'Xem trạng thái đơn', callback_data: 'openvie:status' }],
      ],
    },
  };
}

async function greetIfNeeded(config, state, chatId, { force = false } = {}) {
  state.greeted ??= {};
  const key = String(chatId);
  if (!force && state.greeted[key]) return false;
  await sendMessage(config, chatId, greetingText(), greetingExtra());
  state.greeted[key] = new Date().toISOString();
  await writePrivateJson(GREETED_FILE, state.greeted);
  return true;
}

function isGreetingOnly(text) {
  const normalized = text.trim().toLowerCase().replace(/[!.?,]+$/g, '');
  return new Set([
    'hi', 'hello', 'hey', 'alo', 'chào', 'chao', 'xin chào', 'xin chao',
    'chào bot', 'hello bot',
  ]).has(normalized);
}

function normalizePhone(raw) {
  let value = String(raw || '').trim().replace(/[\s().-]/g, '');
  if (value.startsWith('00')) value = `+${value.slice(2)}`;
  return /^\+?\d{8,15}$/.test(value) ? value : null;
}

function maskPhone(phone) {
  if (!phone || phone.length <= 6) return phone || '';
  return `${phone.slice(0, 3)}***${phone.slice(-3)}`;
}

function phoneKeyboard() {
  return {
    reply_markup: {
      keyboard: [
        [{ text: 'Chia sẻ số điện thoại', request_contact: true }],
        [{ text: 'Bỏ qua' }],
      ],
      resize_keyboard: true,
      one_time_keyboard: true,
    },
  };
}

async function saveTelegramPhone(state, chatId, from, phone) {
  state.users ??= {};
  const key = String(chatId);
  const now = new Date().toISOString();
  state.users[key] = {
    ...(state.users[key] || {}),
    chatId: key,
    telegramUserId: from?.id == null ? null : String(from.id),
    username: from?.username || null,
    firstName: from?.first_name || null,
    phone,
    phoneSharedAt: now,
    phonePromptedAt: null,
    updatedAt: now,
  };
  await writePrivateJson(TELEGRAM_USERS_FILE, state.users);
}

async function requestPhone(config, state, chatId) {
  state.users ??= {};
  const key = String(chatId);
  const existing = state.users[key]?.phone;
  const text = existing
    ? `Số điện thoại đang lưu: ${maskPhone(existing)}. Bấm nút bên dưới để cập nhật, hoặc Bỏ qua.`
    : 'Để tiện liên hệ khi cần, bạn có thể chia sẻ số điện thoại. Bấm nút bên dưới hoặc Bỏ qua.';
  await sendMessage(config, chatId, text, phoneKeyboard());
  state.users[key] = {
    ...(state.users[key] || {}),
    phonePromptedAt: new Date().toISOString(),
  };
  await writePrivateJson(TELEGRAM_USERS_FILE, state.users);
}

async function handleContact(config, state, message) {
  const chatId = message?.chat?.id;
  const contact = message?.contact;
  if (!chatId || message?.chat?.type !== 'private') return;
  if (!contact?.phone_number || contact.user_id == null
      || String(contact.user_id) !== String(message.from?.id)) {
    await sendMessage(config, chatId, 'Không thể xác minh số điện thoại này. Vui lòng bấm nút chia sẻ số của chính bạn.', {
      reply_markup: { remove_keyboard: true },
    });
    return;
  }
  const phone = normalizePhone(contact.phone_number);
  if (!phone) {
    await sendMessage(config, chatId, 'Số điện thoại không hợp lệ. Vui lòng thử lại bằng /phone.', {
      reply_markup: { remove_keyboard: true },
    });
    return;
  }
  await saveTelegramPhone(state, chatId, message.from, phone);
  await sendMessage(config, chatId, `Đã lưu số điện thoại ${maskPhone(phone)}.`, {
    reply_markup: { remove_keyboard: true },
  });
}

function splitTelegramText(text) {
  const chunks = [];
  let remaining = String(text || '').trim() || 'OpenVie không trả về nội dung.';
  while (remaining.length > 4096) {
    const breakpoint = Math.max(remaining.lastIndexOf('\n', 4000), remaining.lastIndexOf(' ', 4000));
    const index = breakpoint > 0 ? breakpoint : 4096;
    chunks.push(remaining.slice(0, index));
    remaining = remaining.slice(index).trimStart();
  }
  chunks.push(remaining);
  return chunks;
}

async function sendLongMessage(config, chatId, text, extra = {}) {
  const chunks = splitTelegramText(text);
  const messages = [];
  for (let index = 0; index < chunks.length; index += 1) {
    messages.push(await sendMessage(config, chatId, chunks[index], index === chunks.length - 1 ? extra : {}));
  }
  return messages;
}

async function deleteTelegramMessages(config, chatId, messageIds = []) {
  const uniqueIds = [...new Set(messageIds.filter(Number.isSafeInteger))];
  for (const messageId of uniqueIds) {
    try {
      await telegramRequest(config, 'deleteMessage', { chat_id: chatId, message_id: messageId });
    } catch (error) {
      console.warn(`Could not delete Telegram message ${messageId}: ${errorLabel(error)}`);
    }
  }
}

async function saveChatSessions(state) {
  await writePrivateJson(CHAT_SESSIONS_FILE, state.chatSessions);
}

async function getChatSession(config, state, chatId) {
  const key = String(chatId);
  const current = state.chatSessions[key];
  if (current?.sessionId) return current;

  const session = await openVieRequest(
    config,
    'POST',
    `${config.openVieBaseUrl}${chatSessionPath()}`,
    { locale: 'vi', metadata: { channel: 'telegram', telegram_chat_id: key } },
    { Accept: 'application/json' },
  );
  if (!session?.id) throw new ServiceError('OpenVie did not create a chat session.');
  state.chatSessions[key] = { sessionId: session.id, pendingActions: {} };
  await saveChatSessions(state);
  return state.chatSessions[key];
}

function recordIdFromAction(result) {
  const candidates = [
    result?.recordId,
    result?.record?.id,
    result?.action?.result?.recordId,
    result?.action?.result?.record?.id,
  ];
  return candidates.find((value) => typeof value === 'string' && value) ?? null;
}

function displayFieldValue(value) {
  if (value === null || value === undefined || value === '') return '—';
  if (Array.isArray(value)) return value.map(displayFieldValue).join(', ');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function actionReview(action) {
  if (!action || typeof action !== 'object') return '';
  const fields = action.fields;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.keys(fields).length === 0) {
    return '';
  }
  const labels = action.fieldLabels && typeof action.fieldLabels === 'object'
    ? action.fieldLabels
    : {};
  const entity = action.entityLabel || action.entity || 'yêu cầu';
  const rows = Object.entries(fields).map(([name, value]) =>
    `${labels[name] || name}: ${displayFieldValue(value)}`,
  );
  return [
    `Vui lòng kiểm tra lại thông tin ${entity}:`,
    '',
    ...rows,
    '',
    'Nếu thông tin chính xác, chọn Xác nhận gửi đơn.',
  ].join('\n');
}

async function relayOpenVieChat(config, state, chatId, text, idempotencyKey) {
  const chatSession = await getChatSession(config, state, chatId);
  const headers = { Accept: 'application/json' };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const answer = await openVieRequest(
    config,
    'POST',
    `${config.openVieBaseUrl}${chatSessionPath(chatSession.sessionId)}/messages`,
    { content: text },
    headers,
  );
  const action = answer?.action;
  let extra = {};
  if (
    action?.type === 'bizapp_action'
    && ['VALID', 'PROPOSED'].includes(action.status)
    && typeof action.actionId === 'string'
  ) {
    chatSession.pendingActions ??= {};
    chatSession.pendingActions[action.actionId] = {
      messageId: answer.id ?? null,
      createdAt: new Date().toISOString(),
      kind: action.kind || null,
      employeeName: action.fields?.employee_name ?? null,
    };
    await saveChatSessions(state);
    extra = {
      reply_markup: {
        inline_keyboard: [[
          { text: 'Xác nhận gửi đơn', callback_data: `openvie:execute:${action.actionId}` },
          { text: 'Sửa lại', callback_data: `openvie:edit:${action.actionId}` },
        ]],
      },
    };
  }
  const review = actionReview(action);
  const responseText = [answer?.content, review].filter(Boolean).join('\n\n');
  const messages = await sendLongMessage(config, chatId, responseText, extra);
  const pending = chatSession.pendingActions?.[action?.actionId];
  if (pending) {
    pending.telegramMessageIds = messages.map((message) => message?.message_id).filter(Number.isSafeInteger);
    await saveChatSessions(state);
  }
}

export function recordAuditPayload(config, sender) {
  const payload = {};
  if (config.telegramUserField && sender?.id != null) {
    payload[config.telegramUserField] = String(sender.id);
  }
  if (config.telegramUsernameField && sender?.username) {
    payload[config.telegramUsernameField] = sender.username;
  }
  return payload;
}

async function attachRecordFields(config, recordId, payload) {
  if (!payload || Object.keys(payload).length === 0) return false;
  await openVieRequest(
    config,
    'PATCH',
    apiPath(config, recordId),
    { payload },
    { Accept: 'application/json' },
  );
  return true;
}

async function submitCreatedRecord(config, recordId) {
  try {
    return await openVieRequest(
      config,
      'POST',
      `${apiPath(config, recordId)}/submit`,
      undefined,
      { Accept: 'application/json' },
    );
  } catch (error) {
    // A hook may already have submitted the record; that is not a failure.
    if (error?.httpStatus === 409) return null;
    throw error;
  }
}

async function executeOpenVieAction(config, state, chatId, actionId, sender) {
  const chatSession = state.chatSessions[String(chatId)];
  const pending = chatSession?.pendingActions?.[actionId];
  if (!pending) {
    await sendMessage(config, chatId, 'Yêu cầu này không còn hiệu lực. Hãy gửi lại thông tin cho OpenVie.');
    return;
  }
  if (pending.executing) {
    await sendMessage(config, chatId, 'Yêu cầu đang được gửi tới OpenVie.');
    return;
  }
  if (pending.kind === 'bizapp.record.create') {
    const conflict = findPendingConflict(state, { chatId, employeeName: pending.employeeName });
    if (conflict) {
      await sendMessage(config, chatId, 'Bạn đang có một đơn chờ duyệt. Hãy đợi kết quả trước khi tạo đơn mới.');
      return;
    }
    if (recentCreateCount(state, chatId) >= MAX_CREATES_PER_WINDOW) {
      await sendMessage(config, chatId, 'Bạn đã tạo quá nhiều đơn trong một giờ. Vui lòng thử lại sau.');
      return;
    }
  }
  pending.executing = true;
  await saveChatSessions(state);
  let result;
  try {
    result = await openVieRequest(
      config,
      'POST',
      `${config.openVieBaseUrl}/api/v1/chat/actions/execute`,
      { actionId, ...(pending.messageId ? { messageId: pending.messageId } : {}) },
      { Accept: 'application/json' },
    );
  } catch (error) {
    delete pending.executing;
    await saveChatSessions(state);
    await sendMessage(config, chatId, `Không thể gửi đơn: ${errorLabel(error)} Vui lòng thử lại.`);
    return;
  }
  delete chatSession.pendingActions[actionId];
  await saveChatSessions(state);
  await deleteTelegramMessages(config, chatId, pending.telegramMessageIds);
  const recordId = recordIdFromAction(result);
  const actionFields = result?.action?.fields;
  const employeeName = pending.employeeName || actionFields?.employee_name || null;
  let metadataNote = '';
  let submitNote = '';
  if (recordId) {
    state.submissions[recordId] = {
      ...senderIdentity(sender),
      chatId,
      employeeName,
      processId: null,
      createdAt: new Date().toISOString(),
      status: 'PENDING',
      notifiedStatus: null,
    };
    await writePrivateJson(SUBMISSIONS_FILE, state.submissions);

    const actionKind = result?.action?.kind;
    if (actionKind === 'bizapp.record.create') {
      const metadataPayload = recordAuditPayload(config, sender);
      const phone = state.users?.[String(chatId)]?.phone;
      if (phone && config.phoneField) {
        metadataPayload[config.phoneField] = phone;
      }
      if (Object.keys(metadataPayload).length > 0) {
        try {
          await attachRecordFields(config, recordId, metadataPayload);
        } catch (error) {
          metadataNote = `Chưa lưu được thông tin bổ sung vào đơn: ${errorLabel(error)}`;
        }
      }
      if (config.autoSubmit) {
        try {
          await submitCreatedRecord(config, recordId);
          submitNote = 'Đơn đã được gửi duyệt.';
        } catch (error) {
          submitNote = `Đã tạo đơn nhưng chưa gửi duyệt: ${errorLabel(error)}`;
        }
      }
    }
  }
  const confirmation = [result?.content || 'Đã gửi yêu cầu tới OpenVie.', metadataNote, submitNote]
    .filter(Boolean)
    .join('\n\n');
  await sendLongMessage(config, chatId, confirmation);
}

async function reviseOpenVieAction(config, state, chatId, actionId) {
  const chatSession = state.chatSessions[String(chatId)];
  const pending = chatSession?.pendingActions?.[actionId];
  if (!pending) {
    await sendMessage(config, chatId, 'Yêu cầu này không còn hiệu lực. Hãy gửi lại thông tin cho OpenVie.');
    return;
  }
  await deleteTelegramMessages(config, chatId, pending.telegramMessageIds);
  delete chatSession.pendingActions[actionId];
  await saveChatSessions(state);
  await sendMessage(config, chatId, [
    'Hãy nhắn lại thông tin cần sửa, ví dụ: “đổi ngày bắt đầu thành 2026-11-20”.',
    'Mình sẽ gửi bản xem lại mới trước khi tạo đơn.',
  ].join('\n'));
}

function approvalStatus(record) {
  const status = record?.runtime?.approvalStatus;
  return ['APPROVED', 'REJECTED'].includes(status) ? status : 'PENDING';
}

function approvalStatusLabel(status) {
  if (status === 'APPROVED') return 'ĐÃ DUYỆT';
  if (status === 'REJECTED') return 'ĐÃ TỪ CHỐI';
  return 'ĐANG CHỜ DUYỆT';
}

async function sendLeaveStatuses(config, state, chatId) {
  const submissions = Object.entries(state.submissions)
    .filter(([, submission]) => String(submission?.chatId) === String(chatId));
  if (submissions.length === 0) {
    await sendMessage(config, chatId, 'Bạn chưa có đơn nào được gửi từ cuộc trò chuyện này.');
    return;
  }

  const lines = ['Trạng thái đơn nghỉ:'];
  let changed = false;
  for (const [recordId, submission] of submissions) {
    let status = submission.status || 'PENDING';
    try {
      const record = await openVieRequest(config, 'GET', apiPath(config, recordId));
      status = approvalStatus(record);
      if (submission.status !== status) {
        submission.status = status;
        changed = true;
      }
    } catch (error) {
      console.error(`Could not load status for ${recordId}: ${errorLabel(error)}`);
    }
    lines.push(`Đơn #${recordId.slice(0, 8)}: ${approvalStatusLabel(status)}.`);
  }
  if (changed) await writePrivateJson(SUBMISSIONS_FILE, state.submissions);
  await sendMessage(config, chatId, lines.join('\n'));
}

async function handleMessage(config, state, message, updateId) {
  const chatId = message?.chat?.id;
  if (!chatId || message?.from?.is_bot) return;
  if (!isPrivateChat(message.chat)) return;
  if (!isAllowedChat(config, chatId)) {
    if (message.chat?.type === 'private') {
      await sendMessage(config, chatId, 'Bot này chỉ dành cho nhân viên đã được đăng ký.');
    }
    return;
  }
  if (message.contact) {
    await handleContact(config, state, message);
    return;
  }
  if (typeof message.text !== 'string') {
    await sendMessage(config, chatId, 'Hiện bot chỉ nhận tin nhắn văn bản. Vui lòng nhập nội dung đơn nghỉ.');
    return;
  }
  const text = message.text.trim();
  const command = text.startsWith('/') ? text.split(/\s+/, 1)[0].split('@', 1)[0] : null;
  if (command === '/start') {
    await greetIfNeeded(config, state, chatId, { force: true });
    if (!state.users?.[String(chatId)]?.phone) await requestPhone(config, state, chatId);
    return;
  }
  const greeted = await greetIfNeeded(config, state, chatId);
  if (!command && greeted && isGreetingOnly(text)) {
    if (!state.users?.[String(chatId)]?.phone) await requestPhone(config, state, chatId);
    return;
  }
  if (command === '/phone') {
    await requestPhone(config, state, chatId);
    return;
  }
  const phonePromptActive = Boolean(state.users?.[String(chatId)]?.phonePromptedAt);
  if (command === '/skip' || (!command && phonePromptActive && /^(bỏ qua|bo qua|skip)$/i.test(text))) {
    if (state.users?.[String(chatId)]) {
      state.users[String(chatId)].phonePromptedAt = null;
      await writePrivateJson(TELEGRAM_USERS_FILE, state.users);
    }
    await sendMessage(config, chatId, 'Đã bỏ qua. Bạn có thể chia sẻ số điện thoại sau bằng /phone.', {
      reply_markup: { remove_keyboard: true },
    });
    return;
  }
  if (command === '/cancel') {
    delete state.chatSessions[String(chatId)];
    await saveChatSessions(state);
    await sendMessage(config, chatId, 'Đã bắt đầu cuộc trò chuyện mới với OpenVie.');
    return;
  }
  if (command === '/leave') {
    await relayOpenVieChat(config, state, chatId, 'Tôi muốn xin nghỉ phép', updateIdempotencyKey(updateId));
    return;
  }
  if (command === '/status') {
    await sendLeaveStatuses(config, state, chatId);
    return;
  }
  if (command) {
    await sendMessage(config, chatId, 'Lệnh không hỗ trợ. Hãy nhắn nội dung bình thường, dùng /leave để bắt đầu, /status để xem trạng thái, hoặc /cancel để hủy nội dung đang soạn.');
    return;
  }
  await relayOpenVieChat(config, state, chatId, text, updateIdempotencyKey(updateId));
}

async function handleCallback(config, state, callback) {
  const chatId = callback?.message?.chat?.id;
  const data = callback?.data;
  if (!callback?.id || !chatId || typeof data !== 'string') return;
  if (!isPrivateChat(callback?.message?.chat)) {
    await telegramRequest(config, 'answerCallbackQuery', {
      callback_query_id: callback.id,
      text: 'Bot chỉ hỗ trợ chat riêng.',
      show_alert: true,
    }).catch(() => {});
    return;
  }
  if (!isAllowedChat(config, chatId)) {
    await telegramRequest(config, 'answerCallbackQuery', {
      callback_query_id: callback.id,
      text: 'Bot này chỉ dành cho nhân viên đã được đăng ký.',
      show_alert: true,
    }).catch(() => {});
    return;
  }
  await telegramRequest(config, 'answerCallbackQuery', { callback_query_id: callback.id }).catch(() => {});
  if (data === 'openvie:new-leave') {
    await relayOpenVieChat(config, state, chatId, 'Tôi muốn xin nghỉ phép', callbackIdempotencyKey(callback.id));
    return;
  }
  if (data === 'openvie:status') {
    await sendLeaveStatuses(config, state, chatId);
    return;
  }
  if (data.startsWith('openvie:execute:')) {
    await executeOpenVieAction(config, state, chatId, data.slice('openvie:execute:'.length), callback.from);
    return;
  }
  if (data.startsWith('openvie:edit:')) {
    await reviseOpenVieAction(config, state, chatId, data.slice('openvie:edit:'.length));
    return;
  }
  await sendMessage(config, chatId, 'Nút này không còn hiệu lực. Hãy gửi lại thông tin cho OpenVie.');
}

async function pollSubmissionStatuses(config, state) {
  let changed = false;
  for (const [recordId, submission] of Object.entries(state.submissions)) {
    if (!submission?.chatId) continue;
    if (TERMINAL_APPROVAL_STATUSES.has(submission.status)
        && submission.notifiedStatus === submission.status) {
      continue;
    }
    try {
      const record = await openVieRequest(config, 'GET', apiPath(config, recordId));
      const status = approvalStatus(record);
      if (submission.status !== status) {
        submission.status = status;
        changed = true;
      }
      if (TERMINAL_APPROVAL_STATUSES.has(status) && submission.notifiedStatus !== status) {
        await sendMessage(config, submission.chatId, `Đơn #${recordId.slice(0, 8)}: ${approvalStatusLabel(status)}.`);
        submission.notifiedStatus = status;
        changed = true;
      }
    } catch (error) {
      console.error(`Status poll for one submission failed: ${errorLabel(error)}`);
    }
  }
  if (changed) await writePrivateJson(SUBMISSIONS_FILE, state.submissions);
}

async function runTelegramLoop(config, state) {
  while (true) {
    try {
      const updates = await telegramRequest(config, 'getUpdates', {
        offset: state.offset,
        timeout: 25,
        allowed_updates: ['message', 'callback_query'],
      });
      for (const update of updates) {
        try {
          if (update.message) await handleMessage(config, state, update.message, update.update_id);
          if (update.callback_query) await handleCallback(config, state, update.callback_query);
        } catch (error) {
          console.error(`Telegram update failed: ${errorLabel(error)}`);
          const chatId = update.message?.chat?.id ?? update.callback_query?.message?.chat?.id;
          if (chatId) {
            await sendMessage(config, chatId, 'Không kết nối được OpenVie. Vui lòng thử lại sau ít phút.').catch(() => {});
          }
        } finally {
          // A malformed or failed update must not stop every later update from arriving.
          state.offset = update.update_id + 1;
          try {
            await writePrivateJson(UPDATE_OFFSET_FILE, { offset: state.offset });
          } catch (error) {
            console.error(`Could not save Telegram update offset: ${errorLabel(error)}`);
          }
        }
      }
    } catch (error) {
      console.error(`Telegram polling failed: ${errorLabel(error)}`);
      await sleep(5000);
    }
  }
}

async function runStatusLoop(config, state) {
  while (true) {
    await pollSubmissionStatuses(config, state).catch((error) => {
      console.error(`Status polling loop failed: ${errorLabel(error)}`);
    });
    await sleep(config.pollIntervalMs);
  }
}

async function main() {
  if (Number(process.versions.node.split('.')[0]) < 20) {
    throw new ServiceError('Node.js 20 or newer is required.');
  }
  const config = buildConfig(await readEnvFile());
  const state = {
    submissions: await loadSubmissions(),
    chatSessions: await loadChatSessions(),
    greeted: await loadGreetedChats(),
    users: await loadTelegramUsers(),
    offset: await loadOffset(),
  };
  console.info(`OpenVie Leave Relay started for ${config.appKind}/${config.entity} at ${config.openVieBaseUrl}.`);
  await Promise.all([runTelegramLoop(config, state), runStatusLoop(config, state)]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Bot could not start: ${errorLabel(error)}`);
    process.exitCode = 1;
  });
}
