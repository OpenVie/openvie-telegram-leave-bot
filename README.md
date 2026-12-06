<a id="top"></a>

# OpenVie Leave Bot

Submit and track employee leave requests from Telegram, powered by OpenVie.

## How to use

Open a private chat with the bot in Telegram and send a message - `/start` is not required. The bot ignores groups; it only accepts private chats. On the first conversation, the bot greets you, asks what you need, and shows buttons to create a leave request or view request status. Your first message is still processed. You can also start with `/leave`, or just send a message such as:

> I would like to request leave from 20 November to 21 November.

The bot asks for any missing details and sends a preview before creating a request. Review it carefully, then select the confirmation button. To change something, select the edit button and send the correction. After creation, the bot submits the request for approval (`OPENVIE_AUTO_SUBMIT=true`).

| Command | Use when |
| --- | --- |
| `/leave` | Starting a leave request |
| `/status` | Checking requests sent from this chat |
| `/cancel` | Cancelling an unsubmitted request |
| `/phone` | Sharing or updating your phone number |

The bot may ask you to share your phone number on the first conversation. Choose the skip button if you do not want to share it, and use `/phone` later. When a request is approved or rejected in OpenVie, the bot sends the result to Telegram.

## Quick overview

This is a Telegram bot that connects to OpenVie to create and track leave requests. Configure the token and API key, then run it with Node.js. The bot uses long polling, so it does not need a webhook or a public URL.

## Setup and run

You need Node.js 20 or later, a Telegram Bot Token from [@BotFather](https://t.me/BotFather), and an OpenVie API key allowed to create leave requests.

```bash
git clone <repository-url>
cd <source-directory>
cp .env.example .env
```

Fill in `.env` with your token and OpenVie details:

```env
TELEGRAM_BOT_TOKEN=123456:replace-this
TELEGRAM_ALLOWED_CHAT_IDS=123456789,987654321
OPENVIE_API_KEY=ovk_replace_this
OPENVIE_BASE_URL=https://openvie.example.com
OPENVIE_APP_KIND=leave-request
OPENVIE_ENTITY=leave_requests
OPENVIE_AUTO_SUBMIT=true
OPENVIE_PHONE_FIELD=phone
OPENVIE_TELEGRAM_USER_FIELD=
OPENVIE_TELEGRAM_USERNAME_FIELD=
POLL_INTERVAL_MS=5000
```

Check and run the bot:

```bash
npm run check
npm start
```

The bot has no package dependencies, so `npm install` is not required. To stop it, press `Ctrl+C` in the running terminal.

## Configuration

| Variable | Purpose |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Token issued by BotFather |
| `TELEGRAM_ALLOWED_CHAT_IDS` | Required. Comma-separated private-chat IDs allowed to use the bot. The bot refuses to start if this is empty |
| `OPENVIE_API_KEY` | API key for the OpenVie workspace |
| `OPENVIE_BASE_URL` | Base URL of OpenVie |
| `OPENVIE_APP_KIND` | App kind for leave requests; the bundled template is `leave-request` |
| `OPENVIE_ENTITY` | Entity that stores leave requests |
| `OPENVIE_AUTO_SUBMIT` | `true` makes the bot call submit after creation. The bundled leave template already submits on create, so an already-pending conflict is treated as success |
| `OPENVIE_PHONE_FIELD` | Manifest field that receives the phone number; use `phone` with the bundled leave template. Existing installations must be upgraded before this field exists |
| `OPENVIE_TELEGRAM_USER_FIELD` | Optional manifest field that receives the sender's numeric Telegram user ID. It must exist in the manifest |
| `OPENVIE_TELEGRAM_USERNAME_FIELD` | Optional manifest field that receives the sender's Telegram username. It must exist in the manifest |
| `POLL_INTERVAL_MS` | Request-status polling interval, at least 1000 ms |

## Security and data

`.env` contains tokens and API keys. The bot also creates five runtime data files: `submissions.json`, `chat-sessions.json`, `greeted-chats.json`, `telegram-users.json`, and `update-offset.json`. They are listed in `.gitignore`, and the bot sets owner-only permissions (`0600`) when it creates them.

Do not commit or share tokens, API keys, or state files in chat. If a token has appeared in Git, revoke it and create a new one before making the repository public.

`TELEGRAM_ALLOWED_CHAT_IDS` is mandatory. The bot refuses to start when the allowlist is empty, and it ignores group chats and group callbacks. Keep the allowlist limited to employees who should be able to create requests.

The bot uses one service-account API key, so a record's `created_by` is the service account, not the employee; OpenVie RBAC is role/entity based, with no row-level "only my requests" rule. `submissions.json` stores the submitting Telegram user ID, username, first name, and the extracted employee name for local audit. To show that identity in OpenVie, add optional fields to the manifest and set `OPENVIE_TELEGRAM_USER_FIELD` and/or `OPENVIE_TELEGRAM_USERNAME_FIELD` to their names.

The bot allows at most one PENDING request per chat or per employee name, and at most three created requests per chat in a rolling hour. These checks use the local submission index; OpenVie remains the authoritative approval state.

A phone number is stored only after the user presses the share button; the bot verifies that `contact.user_id` matches the sender. It is kept in `telegram-users.json` (mode `0600`) and written into the request when `OPENVIE_PHONE_FIELD` names a field that exists in the manifest. The bundled `leave-request` template now includes an optional `phone` field; existing installations must be upgraded or reinstalled before enabling `OPENVIE_PHONE_FIELD=phone`.

## Request flow

```mermaid
flowchart TD
    user[User] --> telegram[Message the bot<br/>on Telegram]
    telegram --> chat[OpenVie checks<br/>request details]
    chat --> complete{Details complete?}
    complete -- No --> ask[Bot requests<br/>more details]
    ask --> user
    complete -- Yes --> preview[Bot sends<br/>a preview]
    preview --> choice{User<br/>chooses}
    choice -- Edit --> user
    choice -- Confirm --> request[OpenVie creates<br/>the leave request]
    request --> submit[Bot submits<br/>for approval]
    submit --> approval[OpenVie processes<br/>approval]
    approval --> notification[Bot sends the status<br/>to Telegram]
```

## License

This project is released under the MIT License. You may use, modify, and redistribute it under the terms in [LICENSE](LICENSE).

[Back to top](#top)
