# Настройка восстановления пароля по email через SMTP XOAUTH2

В **DocFlow** реализовано восстановление забытого пароля через корпоративную почту с отправкой писем по **SMTP XOAUTH2** (без использования обычного пароля или пароля приложения).

## 1. Общие переменные окружения (`.env`)

Добавьте следующие параметры в `.env` рядом с `docker-compose.yml`:

```env
APP_PUBLIC_URL=https://docflow.example.ru
PASSWORD_RESET_TTL_MINUTES=30

SYSTEM_MAIL_PROVIDER=yandex
SYSTEM_MAIL_USER=noreply@example.ru
SYSTEM_MAIL_FROM=DocFlow <noreply@example.ru>

SYSTEM_MAIL_OAUTH_CLIENT_ID=ваш_client_id
SYSTEM_MAIL_OAUTH_CLIENT_SECRET=ваш_client_secret
# SYSTEM_MAIL_OAUTH_REFRESH_TOKEN можно оставить пустым и получить из админки DocFlow
SYSTEM_MAIL_OAUTH_REFRESH_TOKEN=
```

> [!IMPORTANT]
> Обязательно задайте корректный `APP_PUBLIC_URL` (без завершающего слэша) — он используется для генерации безопасной ссылки восстановления в письме и `Redirect URI` для OAuth2.

После обновления `.env` пересоздайте контейнер приложения:

```bash
docker compose up -d app
```

---

## 2. Получение Client ID / Client Secret у провайдера

Во всех случаях укажите в настройках OAuth-приложения следующий **Redirect URI** (его же можно скопировать в интерфейсе DocFlow: **Участники → Почта OAuth2**):

```text
https://docflow.example.ru/api/admin/system-mail/oauth/callback
```

### Вариант А: Яндекс 360 / Яндекс Почта (`SYSTEM_MAIL_PROVIDER=yandex`)

1. Откройте ящик `noreply@example.ru` в Яндекс Почте → **Все настройки → Почтовые программы** и включите:
   - «Разрешить доступ к почтовому ящику с помощью почтовых клиентов»
   - «С сервера smtp.yandex.ru по протоколу OAuth» (и при необходимости «Способ авторизации — Портал» / разрешить SMTP).
2. Перейдите в [Яндекс OAuth](https://oauth.yandex.ru) → **Создать приложение** (платформа: Веб-сервисы).
3. Укажите Redirect URI: `https://docflow.example.ru/api/admin/system-mail/oauth/callback`.
4. В разделе **Доступ к данным (права)** выберите право **`mail:smtp`** (Отправка почты по SMTP).
5. Скопируйте `ClientID` и `Client secret` в `.env`:
   ```env
   SYSTEM_MAIL_PROVIDER=yandex
   SYSTEM_MAIL_USER=noreply@example.ru
   SYSTEM_MAIL_OAUTH_CLIENT_ID=...
   SYSTEM_MAIL_OAUTH_CLIENT_SECRET=...
   ```

---

### Вариант Б: Google Workspace / Gmail (`SYSTEM_MAIL_PROVIDER=google`)

1. Откройте [Google Cloud Console](https://console.cloud.google.com/) и выберите/создайте проект.
2. Настройте **OAuth consent screen**:
   - Для корпоративного Google Workspace выберите **Internal** (внутреннее приложение — `refresh_token` не протухает).
   - Для обычного Gmail выберите **External** и переведите статус публикации из *Testing* в **In production** (иначе `refresh_token` перестанет работать через 7 дней).
3. В **Credentials → Create Credentials → OAuth client ID** (тип *Web application*) добавьте Authorized redirect URI:
   `https://docflow.example.ru/api/admin/system-mail/oauth/callback`.
4. При добавлении скоупов укажите `https://mail.google.com/`.
5. Скопируйте Client ID и Client Secret в `.env`:
   ```env
   SYSTEM_MAIL_PROVIDER=google
   SYSTEM_MAIL_USER=noreply@example.com
   SYSTEM_MAIL_OAUTH_CLIENT_ID=...
   SYSTEM_MAIL_OAUTH_CLIENT_SECRET=...
   ```

---

### Вариант В: Microsoft 365 / Exchange Online (`SYSTEM_MAIL_PROVIDER=microsoft`)

1. В **Microsoft 365 Admin Center** включите **Authenticated SMTP** для ящика `noreply@example.com`.
2. Перейдите в **Microsoft Entra ID → App registrations → New registration**:
   - Redirect URI (Web): `https://docflow.example.ru/api/admin/system-mail/oauth/callback`.
3. В разделе **Certificates & secrets** создайте **Client secret**.
4. В разделе **API permissions → Add a permission → Microsoft Graph → Delegated permissions** добавьте `SMTP.Send` и `offline_access` (или Outlook/Exchange delegated `SMTP.Send`).
5. Пропишите в `.env`:
   ```env
   SYSTEM_MAIL_PROVIDER=microsoft
   SYSTEM_MAIL_USER=noreply@example.com
   SYSTEM_MAIL_OAUTH_TENANT_ID=ваш_tenant_id
   SYSTEM_MAIL_OAUTH_CLIENT_ID=...
   SYSTEM_MAIL_OAUTH_CLIENT_SECRET=...
   ```

---

### Вариант Г: Произвольный SMTP XOAUTH2 (`SYSTEM_MAIL_PROVIDER=custom`)

Задайте явно все параметры в `.env`:

```env
SYSTEM_MAIL_PROVIDER=custom
SYSTEM_MAIL_USER=noreply@example.ru
SYSTEM_MAIL_SMTP_HOST=smtp.mail.example.ru
SYSTEM_MAIL_SMTP_PORT=465
SYSTEM_MAIL_SMTP_SECURE=true
SYSTEM_MAIL_OAUTH_AUTH_URL=https://auth.example.ru/authorize
SYSTEM_MAIL_OAUTH_TOKEN_URL=https://auth.example.ru/token
SYSTEM_MAIL_OAUTH_SCOPE=smtp
SYSTEM_MAIL_OAUTH_CLIENT_ID=...
SYSTEM_MAIL_OAUTH_CLIENT_SECRET=...
```

---

## 3. Подключение через встроенный OAuth2-помощник и проверка

1. Войдите в **DocFlow** под учётной записью **Администратора**.
2. Откройте раздел **Участники → Почта OAuth2**.
3. Убедитесь, что `SYSTEM_MAIL_USER`, `Client ID` и `Client Secret` распознаны, а `Redirect URI` совпадает с указанным у провайдера.
4. Нажмите **«Подключить / обновить через OAuth2»** и подтвердите доступ под системным ящиком (`noreply@...`).
5. После возврата в DocFlow статус изменится на **«Готово к отправке»**, а `refresh_token` будет сохранён в базе данных (`system_settings`) в зашифрованном виде (`AES-256-GCM`).
6. Введите свой email в блоке **«Тестовая отправка»** и нажмите **«Отправить тестовое письмо»** — убедитесь, что письмо пришло.

---

## 4. Как работает сценарий для пользователя

1. На экране входа пользователь нажимает **«Забыли пароль?»** и вводит корпоративный email.
2. Сервер отвечает нейтральным сообщением (без раскрытия, существует ли такой email в базе) и отправляет одноразовую ссылку (срок действия по умолчанию — `30` минут). В базе хранится только **SHA-256 хеш** токена.
3. По ссылке пользователь задаёт новый пароль (от `8` символов).
4. После сохранения нового пароля все старые сессии пользователя мгновенно завершаются (`token_version` увеличивается), а обязательная **2FA (TOTP)** остаётся активной — при следующем входе пользователь вводит новый пароль и 6-значный код из аутентификатора.
