# Инструкция по запуску DocFlow на сервере Ubuntu (с Docker и без)

Руководство рассчитано на **Ubuntu 22.04 / 24.04 LTS** и включает полную настройку `.env`, автозапуск, Nginx с HTTPS (Certbot) и финальную проверку.

---

## 0. Общая подготовка сервера

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y git curl ca-certificates openssl ufw

# Клонируем репозиторий в /opt/docflow
sudo mkdir -p /opt/docflow
sudo chown -R "$USER":"$USER" /opt/docflow
git clone https://github.com/BespalovVV/docflow-streamlined.git /opt/docflow
cd /opt/docflow
```

Сгенерируйте случайные секреты (понадобятся для `.env` в обоих вариантах):

```bash
echo "JWT_SECRET=$(openssl rand -base64 32 | tr -d '=+/')"
echo "ENCRYPTION_KEY=$(openssl rand -base64 32 | tr -d '=+/')"
echo "ONLYOFFICE_JWT_SECRET=$(openssl rand -base64 32 | tr -d '=+/')"
echo "PGPASSWORD=$(openssl rand -hex 20)"
echo "MINIO_ROOT_PASSWORD=$(openssl rand -hex 20)"
echo "SSO_LABSPACE_CLIENT_SECRET=$(openssl rand -base64 32 | tr -d '=+/')"
echo "SSO_DOCFLOW_CLIENT_SECRET=$(openssl rand -base64 32 | tr -d '=+/')"
```

---

## Вариант 1. Запуск с Docker (рекомендуемый)

Включает все сервисы: **DocFlow**, **PostgreSQL + `pgvector`**, **MinIO** и **ONLYOFFICE Docs**.

### 1.1. Установка Docker и Docker Compose

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"
newgrp docker

docker --version
docker compose version
```

### 1.2. Настройка `.env` для Docker

Создайте файл `/opt/docflow/.env` (на основе `.env.example`):

```bash
nano /opt/docflow/.env
```

```env
# --- Основные настройки приложения ---
PORT=3000
NODE_ENV=production
JWT_SECRET=ВСТАВЬТЕ_СГЕНЕРИРОВАННЫЙ_JWT_SECRET
ENCRYPTION_KEY=ВСТАВЬТЕ_СГЕНЕРИРОВАННЫЙ_ENCRYPTION_KEY
APP_PUBLIC_URL=https://docflow.example.ru
CORS_ALLOWED_ORIGINS=https://docflow.example.ru

# --- База данных PostgreSQL + pgvector ---
PGHOST=postgres
PGPORT=5432
PGUSER=docflow
PGPASSWORD=ВСТАВЬТЕ_СГЕНЕРИРОВАННЫЙ_PGPASSWORD
PGDATABASE=docflow_db

# --- Облачное хранилище MinIO S3 ---
MINIO_ENDPOINT=minio
MINIO_PORT=9000
MINIO_USE_SSL=false
MINIO_ROOT_USER=docflow_minio_admin
MINIO_ROOT_PASSWORD=ВСТАВЬТЕ_СГЕНЕРИРОВАННЫЙ_MINIO_ROOT_PASSWORD
MINIO_BUCKET=docflow-storage

# --- ONLYOFFICE Docs ---
ONLYOFFICE_PUBLIC_URL=https://docflow.example.ru/onlyoffice
ONLYOFFICE_JWT_SECRET=ВСТАВЬТЕ_СГЕНЕРИРОВАННЫЙ_ONLYOFFICE_JWT_SECRET

# --- Локальные модели эмбеддингов / RAG ---
HF_CACHE_DIR=/app/.hf_cache
EMBEDDING_MODEL=Xenova/multilingual-e5-small

# --- Двустороннее SSO с LabSpace (оставьте пустым, если SSO не используется) ---
SSO_LABSPACE_URL=https://labspace.example.ru
# Опционально для server-to-server запросов внутри Docker/локальной сети:
# SSO_LABSPACE_INTERNAL_URL=http://host.docker.internal:8100
SSO_LABSPACE_CLIENT_SECRET=
SSO_DOCFLOW_CLIENT_SECRET=

# --- Восстановление пароля через SMTP XOAUTH2 ---
PASSWORD_RESET_TTL_MINUTES=30
# Провайдер: yandex | google | microsoft | custom
SYSTEM_MAIL_PROVIDER=yandex
SYSTEM_MAIL_USER=noreply@example.ru
SYSTEM_MAIL_FROM=DocFlow <noreply@example.ru>
SYSTEM_MAIL_OAUTH_CLIENT_ID=
SYSTEM_MAIL_OAUTH_CLIENT_SECRET=
# Можно оставить пустым и получить в админке: Участники -> Почта OAuth2
SYSTEM_MAIL_OAUTH_REFRESH_TOKEN=
# Только для Microsoft 365:
# SYSTEM_MAIL_OAUTH_TENANT_ID=common
# Только для custom SMTP XOAUTH2:
# SYSTEM_MAIL_SMTP_HOST=
# SYSTEM_MAIL_SMTP_PORT=465
# SYSTEM_MAIL_SMTP_SECURE=true
# SYSTEM_MAIL_OAUTH_AUTH_URL=
# SYSTEM_MAIL_OAUTH_TOKEN_URL=
# SYSTEM_MAIL_OAUTH_SCOPE=
```

Ограничьте права на `.env`:

```bash
chmod 600 /opt/docflow/.env
```

### 1.3. Сборка, запуск и проверка

> [!TIP]
> Так как в `docker-compose.yml` монтируются папки `./public` и `./backend`, на Linux проверьте права (внутри контейнера используется пользователь `node`, UID `1000`):
> `sudo chown -R 1000:1000 /opt/docflow/public /opt/docflow/backend` (если `git clone` делался не от `root`, владелец обычно уже совпадает).

```bash
cd /opt/docflow
docker compose up -d --build
docker compose ps
docker logs -f --tail 50 docflow_streamlined
```

Обновление проекта в будущем:

```bash
cd /opt/docflow
git pull origin main
docker compose up -d --build
```

---

## Вариант 2. Запуск без Docker (Node.js 20 + PostgreSQL + `systemd`)

Без Docker обязательно нужны только **Node.js 20** и **PostgreSQL 15+ с расширениями `pgvector` и `pg_trgm`**.
- **MinIO** не обязателен — при его отсутствии DocFlow автоматически сохраняет файлы локально в `/opt/docflow/uploads`.
- **ONLYOFFICE** нужен только для онлайн-редактирования документов в браузере (остальной портал работает без него).

### 2.1. Установка Node.js 20 LTS

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs build-essential
node -v
npm -v
```

### 2.2. Установка PostgreSQL 15 + `pgvector`

```bash
sudo apt install -y postgresql postgresql-contrib postgresql-15-pgvector
```

*(Если в вашей Ubuntu ставится PostgreSQL 16 — замените пакет на `postgresql-16-pgvector`.)*

Создайте пользователя, базу данных и включите расширения:

```bash
sudo -u postgres psql <<'SQL'
CREATE USER docflow WITH PASSWORD 'ВСТАВЬТЕ_СГЕНЕРИРОВАННЫЙ_PGPASSWORD';
CREATE DATABASE docflow_db OWNER docflow;
\c docflow_db
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
SQL
```

### 2.3. Настройка `.env` без Docker

Создайте `/opt/docflow/.env`:

```bash
nano /opt/docflow/.env
```

```env
# --- Основные настройки приложения ---
PORT=3000
NODE_ENV=production
JWT_SECRET=ВСТАВЬТЕ_СГЕНЕРИРОВАННЫЙ_JWT_SECRET
ENCRYPTION_KEY=ВСТАВЬТЕ_СГЕНЕРИРОВАННЫЙ_ENCRYPTION_KEY
APP_PUBLIC_URL=https://docflow.example.ru
CORS_ALLOWED_ORIGINS=https://docflow.example.ru

# --- Локальный PostgreSQL + pgvector ---
PGHOST=127.0.0.1
PGPORT=5432
PGUSER=docflow
PGPASSWORD=ВСТАВЬТЕ_СГЕНЕРИРОВАННЫЙ_PGPASSWORD
PGDATABASE=docflow_db

# --- MinIO (опционально; если не установлен — автоматический fallback в ./uploads) ---
MINIO_ENDPOINT=127.0.0.1
MINIO_PORT=9000
MINIO_USE_SSL=false
MINIO_ROOT_USER=docflow_minio_admin
MINIO_ROOT_PASSWORD=ВСТАВЬТЕ_СГЕНЕРИРОВАННЫЙ_MINIO_ROOT_PASSWORD
MINIO_BUCKET=docflow-storage

# --- ONLYOFFICE Docs (опционально) ---
ONLYOFFICE_PUBLIC_URL=https://docflow.example.ru/onlyoffice
ONLYOFFICE_JWT_SECRET=ВСТАВЬТЕ_СГЕНЕРИРОВАННЫЙ_ONLYOFFICE_JWT_SECRET
ONLYOFFICE_INTERNAL_HOST=127.0.0.1
ONLYOFFICE_INTERNAL_PORT=28083
APP_INTERNAL_URL=http://127.0.0.1:3000

# --- Локальные модели эмбеддингов / RAG ---
HF_CACHE_DIR=/opt/docflow/.hf_cache
EMBEDDING_MODEL=Xenova/multilingual-e5-small

# --- Двустороннее SSO с LabSpace (опционально) ---
SSO_LABSPACE_URL=https://labspace.example.ru
SSO_LABSPACE_CLIENT_SECRET=
SSO_DOCFLOW_CLIENT_SECRET=

# --- Восстановление пароля через SMTP XOAUTH2 ---
PASSWORD_RESET_TTL_MINUTES=30
SYSTEM_MAIL_PROVIDER=yandex
SYSTEM_MAIL_USER=noreply@example.ru
SYSTEM_MAIL_FROM=DocFlow <noreply@example.ru>
SYSTEM_MAIL_OAUTH_CLIENT_ID=
SYSTEM_MAIL_OAUTH_CLIENT_SECRET=
SYSTEM_MAIL_OAUTH_REFRESH_TOKEN=
```

```bash
chmod 600 /opt/docflow/.env
mkdir -p /opt/docflow/uploads /opt/docflow/.hf_cache
```

### 2.4. Установка зависимостей и миграции БД

```bash
cd /opt/docflow
npm ci --omit=dev
npm run migrate
```

### 2.5. Автозапуск через `systemd`

Создайте системного пользователя `docflow`:

```bash
sudo useradd -r -s /usr/sbin/nologin docflow || true
sudo chown -R docflow:docflow /opt/docflow
```

Создайте юнит `/etc/systemd/system/docflow.service`:

```bash
sudo tee /etc/systemd/system/docflow.service > /dev/null <<'UNIT'
[Unit]
Description=DocFlow Streamlined Server
After=network.target postgresql.service

[Service]
Type=simple
User=docflow
Group=docflow
WorkingDirectory=/opt/docflow
EnvironmentFile=/opt/docflow/.env
ExecStart=/usr/bin/node /opt/docflow/backend/server.js
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
UNIT
```

Запустите и проверьте сервис:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now docflow
sudo systemctl status docflow
sudo journalctl -u docflow -f -n 50
```

Обновление без Docker:

```bash
cd /opt/docflow
sudo -u docflow git pull origin main
sudo -u docflow npm ci --omit=dev
sudo -u docflow npm run migrate
sudo systemctl restart docflow
```

---

## 3. Общий шаг: Nginx + HTTPS (Certbot)

Установите Nginx и Certbot:

```bash
sudo apt install -y nginx certbot python3-certbot-nginx
```

Создайте конфиг `/etc/nginx/sites-available/docflow`:

```bash
sudo tee /etc/nginx/sites-available/docflow > /dev/null <<'NGINX'
server {
    listen 80;
    server_name docflow.example.ru;

    client_max_body_size 100M;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;

        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
}
NGINX

sudo ln -sf /etc/nginx/sites-available/docflow /etc/nginx/sites-enabled/docflow
sudo nginx -t && sudo systemctl reload nginx
```

Выпустите SSL-сертификат Let's Encrypt:

```bash
sudo certbot --nginx -d docflow.example.ru
```

Откройте нужные порты в фаерволе:

```bash
sudo ufw allow OpenSSH
sudo ufw allow 'Nginx Full'
sudo ufw enable
```

---

## 4. Финальная проверка

```bash
# Проверка здоровья сервиса
curl -s http://127.0.0.1:3000/api/health
echo ""

# Проверка статуса восстановления пароля по email
curl -s http://127.0.0.1:3000/api/auth/password-reset/status
echo ""
```

Ожидаемый ответ `/api/health`:
- С Docker: `status: "UP"`, `database: "CONNECTED"`, `storage: "CONNECTED"`, `onlyoffice: "HEALTHY"`.
- Без Docker (без ONLYOFFICE): `status: "UP"`, `database: "CONNECTED"`, `onlyoffice: "UNAVAILABLE"`.

После запуска зайдите в веб-интерфейс под администратором:
- Для **OAuth2-почты восстановления пароля** откройте **Участники → Почта OAuth2**, нажмите **«Подключить / обновить через OAuth2»** и отправьте тестовое письмо (подробная инструкция по Яндекс / Google / Microsoft 365 в `PASSWORD_RESET_OAUTH2_SETUP.md`).
- Для **двустороннего SSO с LabSpace** проверьте совпадение секретов `SSO_LABSPACE_CLIENT_SECRET` и `SSO_DOCFLOW_CLIENT_SECRET` на обоих серверах.
