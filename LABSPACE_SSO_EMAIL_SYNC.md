# Реализация двустороннего автосвязывания SSO по email в LabSpace

Документ описывает изменения на стороне **LabSpace** (Django), необходимые для синхронизации связей SSO по email с **DocFlow** (где сопряжение уже реализовано на эндпоинте `POST /api/sso/link-by-email` и в маршрутах управления пользователями).

---

## 1. Схема работы

Связывание выполняется **симметрично с обеих сторон** в момент создания пользователя администратором или изменения его email:

1. **DocFlow → LabSpace:**
   - При создании пользователя в DocFlow или изменении его `email` DocFlow отправляет запрос `POST ${SSO_LABSPACE_INTERNAL_URL}/accounts/sso/link-by-email/` с заголовком `Authorization: Bearer <SSO_DOCFLOW_CLIENT_SECRET>` и телом `{"email": "<email>", "external_id": "<docflow_user_id>"}`.
   - Если в LabSpace найден активный пользователь с таким `email` (без учёта регистра), создаётся запись `DocFlowIdentity(user=user, external_id=<docflow_user_id>)`.
   - Если пользователь не найден — LabSpace возвращает `200 {"linked": false, "reason": "not_found"}`. Позже, когда администратор создаст пользователя в LabSpace с этим же email, инициатором выступит LabSpace.
   - Если у пользователя уже есть привязка к **другому** `external_id` или данный `external_id` уже занят другим пользователем — возвращается `409 Conflict` без перезаписи.

2. **LabSpace → DocFlow:**
   - При создании пользователя администратором в LabSpace или изменении его `email` вызывается `sync_user_link_by_email(user)`.
   - LabSpace отправляет `POST ${SSO_DOCFLOW_URL}/api/sso/link-by-email` с заголовком `Authorization: Bearer <SSO_LABSPACE_CLIENT_SECRET>` и телом `{"email": "<email>", "external_id": "<str(user.pk)>"}`.
   - При получении `200` с `linked: true` и `external_user_id` LabSpace идемпотентно сохраняет у себя `DocFlowIdentity(user=user, external_id=external_user_id)`.

---

## 2. Настройки `.env` и секреты

Новые переменные окружения **не требуются**. Используются уже существующие клиентские секреты SSO:

| Направление запроса | Кто отправляет | Переменная секрета в LabSpace | Переменная секрета в DocFlow |
| :--- | :--- | :--- | :--- |
| DocFlow → LabSpace (`POST /accounts/sso/link-by-email/`) | DocFlow | `SSO_DOCFLOW_CLIENT_SECRET` | `SSO_DOCFLOW_CLIENT_SECRET` |
| LabSpace → DocFlow (`POST /api/sso/link-by-email`) | LabSpace | `SSO_LABSPACE_CLIENT_SECRET` | `SSO_LABSPACE_CLIENT_SECRET` |

> [!NOTE]
> Если в вашей конфигурации LabSpace адрес сервера DocFlow для server-to-server запросов отличается от публичного URL (например, внутри Docker-сети), при желании можно использовать `getattr(settings, 'SSO_DOCFLOW_INTERNAL_URL', '') or settings.SSO_DOCFLOW_URL`. По умолчанию используется `settings.SSO_DOCFLOW_URL`.

---

## 3. Изменения в `accounts/sso.py`

Добавьте импорты (если каких-то ещё нет в начале файла):

```python
import json
import logging
import re
from urllib import error as urllib_error, request as urllib_request

from django.conf import settings
from django.contrib.auth import get_user_model
from django.db import IntegrityError, transaction
from django.http import HttpResponse, JsonResponse
from django.utils.crypto import constant_time_compare
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_POST

from .models import DocFlowIdentity

logger = logging.getLogger(__name__)
User = get_user_model()

_EXTERNAL_ID_RE = re.compile(r'^[A-Za-z0-9._:@-]{1,128}$')
```

Добавьте вспомогательные функции, обработчик входящего запроса `link_by_email` и функцию исходящей синхронизации `sync_user_link_by_email`:

```python
def _normalize_email(email: str) -> str:
    return (email or '').strip().lower()


def _valid_external_id(value) -> str:
    s = str(value or '').strip()
    if not s or not _EXTERNAL_ID_RE.fullmatch(s):
        return ''
    return s


def _extract_bearer_token(request) -> str:
    auth = request.META.get('HTTP_AUTHORIZATION', '') or ''
    if not auth.lower().startswith('bearer '):
        return ''
    return auth[7:].strip()


def _docflow_internal_base_url() -> str:
    base = (
        getattr(settings, 'SSO_DOCFLOW_INTERNAL_URL', '')
        or getattr(settings, 'SSO_DOCFLOW_URL', '')
        or ''
    )
    return base.rstrip('/')


def _link_identity_idempotently(user, external_id: str) -> tuple[str, DocFlowIdentity | None]:
    """
    Атомарно и идемпотентно связывает пользователя LabSpace с external_id из DocFlow.
    Возвращает кортеж (status, identity), где status in {'created', 'already_linked', 'conflict'}.
    Никогда не перезаписывает существующую привязку на другой external_id.
    """
    with transaction.atomic():
        by_user = (
            DocFlowIdentity.objects.select_for_update()
            .filter(user=user)
            .first()
        )
        if by_user is not None:
            if by_user.external_id == external_id:
                return 'already_linked', by_user
            return 'conflict', None

        by_ext = (
            DocFlowIdentity.objects.select_for_update()
            .filter(external_id=external_id)
            .first()
        )
        if by_ext is not None:
            return 'conflict', None

        try:
            identity = DocFlowIdentity.objects.create(user=user, external_id=external_id)
        except IntegrityError:
            # Конкурентный запрос успел создать запись раньше — проверяем, совпадает ли external_id
            existing = DocFlowIdentity.objects.filter(user=user).first()
            if existing is not None and existing.external_id == external_id:
                return 'already_linked', existing
            return 'conflict', None

        return 'created', identity


@csrf_exempt
@require_POST
def link_by_email(request):
    """
    Входящий server-to-server эндпоинт для автосвязывания пользователя по email со стороны DocFlow.
    POST /accounts/sso/link-by-email/
    Authorization: Bearer <SSO_DOCFLOW_CLIENT_SECRET>
    Body: {"email": "...", "external_id": "..."}
    """
    if not enabled():
        return HttpResponse(status=404)

    expected_secret = getattr(settings, 'SSO_DOCFLOW_CLIENT_SECRET', '') or ''
    token = _extract_bearer_token(request)
    if not expected_secret or not token or not constant_time_compare(token, expected_secret):
        return JsonResponse({'error': 'invalid_client'}, status=401)

    try:
        payload = json.loads((request.body or b'{}').decode('utf-8'))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return JsonResponse({'error': 'invalid_request'}, status=400)

    if not isinstance(payload, dict):
        return JsonResponse({'error': 'invalid_request'}, status=400)

    email = _normalize_email(payload.get('email'))
    external_id = _valid_external_id(payload.get('external_id'))
    if not email or '@' not in email or not external_id:
        return JsonResponse({'error': 'invalid_request'}, status=400)

    # Ищем только активных пользователей; если в новой версии LabSpace требуется
    # обязательная проверка подтверждения почты — проверьте также user.email_confirmed
    user = User.objects.filter(email__iexact=email, is_active=True).first()
    if user is None:
        return JsonResponse({'linked': False, 'reason': 'not_found'}, status=200)

    status_code, _ = _link_identity_idempotently(user, external_id)
    if status_code == 'conflict':
        return JsonResponse(
            {
                'linked': False,
                'reason': 'conflict',
                'error': 'identity_conflict',
            },
            status=409,
        )

    return JsonResponse(
        {
            'linked': True,
            'already_linked': status_code == 'already_linked',
            'external_user_id': str(user.pk),
            'email': user.email,
        },
        status=200,
    )


def sync_user_link_by_email(user, *, force_if_linked: bool = False) -> dict:
    """
    Исходящая синхронизация при создании пользователя администратором или смене email в LabSpace.
    Вызывает POST <SSO_DOCFLOW_URL>/api/sso/link-by-email и при успехе создаёт DocFlowIdentity.
    Не выбрасывает исключения и не откатывает сохранение пользователя при недоступности DocFlow.
    """
    if not enabled():
        return {'status': 'disabled', 'linked': False}

    if user is None or not getattr(user, 'pk', None) or not getattr(user, 'is_active', False):
        return {'status': 'skipped_inactive', 'linked': False}

    email = _normalize_email(getattr(user, 'email', ''))
    if not email or '@' not in email:
        return {'status': 'skipped_no_email', 'linked': False}

    existing = DocFlowIdentity.objects.filter(user=user).first()
    if existing is not None and not force_if_linked:
        return {
            'status': 'already_linked_local',
            'linked': True,
            'external_id': existing.external_id,
        }

    base_url = _docflow_internal_base_url()
    client_secret = getattr(settings, 'SSO_LABSPACE_CLIENT_SECRET', '') or ''
    if not base_url or not client_secret:
        return {'status': 'misconfigured', 'linked': False}

    url = f'{base_url}/api/sso/link-by-email'
    body = json.dumps({'email': email, 'external_id': str(user.pk)}).encode('utf-8')
    req = urllib_request.Request(
        url,
        data=body,
        method='POST',
        headers={
            'Authorization': f'Bearer {client_secret}',
            'Content-Type': 'application/json',
            'Accept': 'application/json',
        },
    )

    opener = urllib_request.build_opener(_RejectRedirect())
    try:
        with opener.open(req, timeout=3) as resp:
            raw = resp.read().decode('utf-8', errors='replace')
            data = json.loads(raw) if raw else {}
    except urllib_error.HTTPError as exc:
        try:
            err_body = exc.read().decode('utf-8', errors='replace')
            err_data = json.loads(err_body) if err_body else {}
        except Exception:
            err_data = {}
        if exc.code == 409:
            logger.warning(
                'SSO link-by-email conflict for user %s (%s): %s',
                user.pk,
                email,
                err_data,
            )
            return {'status': 'conflict', 'linked': False, 'detail': err_data}
        logger.warning(
            'SSO link-by-email HTTP %s for user %s (%s): %s',
            exc.code,
            user.pk,
            email,
            err_data,
        )
        return {'status': 'http_error', 'http_status': exc.code, 'linked': False, 'detail': err_data}
    except Exception as exc:
        logger.warning('SSO link-by-email request failed for user %s (%s): %s', user.pk, email, exc)
        return {'status': 'network_error', 'linked': False, 'detail': str(exc)}

    if not data.get('linked'):
        return {
            'status': data.get('reason') or 'not_found',
            'linked': False,
        }

    docflow_user_id = _valid_external_id(data.get('external_user_id'))
    if not docflow_user_id:
        return {'status': 'invalid_remote_response', 'linked': False}

    link_status, _ = _link_identity_idempotently(user, docflow_user_id)
    if link_status == 'conflict':
        logger.warning(
            'Local DocFlowIdentity conflict for user %s when linking remote id %s',
            user.pk,
            docflow_user_id,
        )
        return {'status': 'local_conflict', 'linked': False}

    return {
        'status': 'linked' if link_status == 'created' else 'already_linked',
        'linked': True,
        'external_id': docflow_user_id,
    }
```

> [!IMPORTANT]
> Убедитесь, что класс `_RejectRedirect` в `accounts/sso.py` уже определён (в базовой интеграции SSO он есть для защиты от редиректов при обмене кодов и токенов).

---

## 4. Изменения в `accounts/urls.py`

Добавьте маршрут `sso/link-by-email/` в список `urlpatterns`:

```python
from django.urls import path
from . import sso

urlpatterns = [
    # ... существующие маршруты ...
    path('sso/link-by-email/', sso.link_by_email, name='sso_link_by_email'),
]
```

Итоговый URL, который вызывает DocFlow: `POST <SSO_LABSPACE_INTERNAL_URL>/accounts/sso/link-by-email/`.

---

## 5. Интеграция в создание/редактирование пользователей (`accounts/admin.py` и админ-API)

### Вариант A: Django Admin (`accounts/admin.py`)

В `UserAdmin` добавьте вызов `sso.sync_user_link_by_email(obj)` после `super().save_model(...)` при создании нового пользователя или изменении поля `email`:

```python
from django.contrib import messages
from . import sso


class UserAdmin(BaseUserAdmin):
    # ... существующие настройки UserAdmin ...

    def _report_sso_sync(self, request, user, result: dict):
        status = result.get('status')
        if status in ('linked', 'already_linked'):
            self.message_user(
                request,
                f'SSO: пользователь {user.email} связан с DocFlow (ID: {result.get("external_id")}).',
                level=messages.SUCCESS,
            )
        elif status == 'not_found':
            self.message_user(
                request,
                f'SSO: пользователь {user.email} пока не найден в DocFlow; связь создастся позже при добавлении там.',
                level=messages.INFO,
            )
        elif status in ('conflict', 'local_conflict'):
            self.message_user(
                request,
                f'SSO: обнаружен конфликт привязки для {user.email}; существующая связь не изменена.',
                level=messages.WARNING,
            )
        elif status in ('http_error', 'network_error'):
            self.message_user(
                request,
                f'SSO: не удалось синхронизировать {user.email} с DocFlow ({status}).',
                level=messages.WARNING,
            )

    def save_model(self, request, obj, form, change):
        email_changed = not change or (
            hasattr(form, 'changed_data') and 'email' in form.changed_data
        )
        super().save_model(request, obj, form, change)
        if email_changed and obj.is_active:
            result = sso.sync_user_link_by_email(obj)
            self._report_sso_sync(request, obj, result)
```

### Вариант B: Если в актуальном LabSpace есть кастомная админ-панель / API

Если администратор создаёт пользователей или меняет им `email` через собственный view / DRF serializer / сервисный слой, а не через `/admin/`:

1. В месте **создания пользователя администратором** сразу после `user.save()` (или `transaction.on_commit(lambda: sso.sync_user_link_by_email(user))`, если сохранение идёт внутри транзакции) вызовите:
   ```python
   sso_result = sso.sync_user_link_by_email(user)
   ```
2. В месте **смены `email` администратором** сравните старый и новый `email.strip().lower()`, сохраните пользователя и при изменении (и наличии `user.is_active`) вызовите:
   ```python
   if new_email_norm != old_email_norm and user.is_active:
       sso_result = sso.sync_user_link_by_email(user)
   ```
3. **Не подключайте** `sync_user_link_by_email` к:
   - публичной саморегистрации (если есть) до подтверждения email;
   - `pending_email` до того, как пользователь подтвердит новый адрес;
   - сигналу `post_save` без проверки контекста (иначе при смене пароля, входе или обновлении `last_login` будут уходить лишние HTTP-запросы в DocFlow).

---

## 6. Тесты для LabSpace (`accounts/test_sso.py`)

Добавьте модульные тесты для проверки входящего эндпоинта `link_by_email` и исходящей функции `sync_user_link_by_email`:

```python
import json
from io import BytesIO
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.test import TestCase, override_settings
from django.urls import reverse

from . import sso
from .models import DocFlowIdentity

User = get_user_model()


class _FakeHTTPResponse:
    def __init__(self, payload: dict, status: int = 200):
        self._body = json.dumps(payload).encode('utf-8')
        self.status = status

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


@override_settings(
    SSO_DOCFLOW_URL='https://docflow.example.test',
    SSO_DOCFLOW_CLIENT_SECRET='docflow-secret-test',
    SSO_LABSPACE_CLIENT_SECRET='labspace-secret-test',
)
class SsoEmailSyncTests(TestCase):
    def setUp(self):
        self.url = reverse('sso_link_by_email')
        self.user = User.objects.create_user(
            email='sync.user@example.test',
            password='StrongPassword!123',
            is_active=True,
        )

    def _post_link(self, payload: dict, secret: str = 'docflow-secret-test'):
        headers = {}
        if secret is not None:
            headers['HTTP_AUTHORIZATION'] = f'Bearer {secret}'
        return self.client.post(
            self.url,
            data=json.dumps(payload),
            content_type='application/json',
            **headers,
        )

    def test_incoming_requires_valid_bearer_secret(self):
        res = self._post_link({'email': self.user.email, 'external_id': '42'}, secret='wrong')
        self.assertEqual(res.status_code, 401)
        self.assertEqual(res.json()['error'], 'invalid_client')

    def test_incoming_validates_payload(self):
        res = self._post_link({'email': 'not-an-email', 'external_id': ''})
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.json()['error'], 'invalid_request')

    def test_incoming_returns_not_found_for_unknown_or_inactive_user(self):
        res = self._post_link({'email': 'missing@example.test', 'external_id': '77'})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json(), {'linked': False, 'reason': 'not_found'})

        inactive = User.objects.create_user(
            email='inactive@example.test',
            password='StrongPassword!123',
            is_active=False,
        )
        res_inactive = self._post_link({'email': inactive.email, 'external_id': '78'})
        self.assertEqual(res_inactive.status_code, 200)
        self.assertEqual(res_inactive.json(), {'linked': False, 'reason': 'not_found'})

    def test_incoming_links_case_insensitive_and_is_idempotent(self):
        res1 = self._post_link({'email': 'SYNC.USER@EXAMPLE.TEST', 'external_id': '101'})
        self.assertEqual(res1.status_code, 200)
        data1 = res1.json()
        self.assertTrue(data1['linked'])
        self.assertFalse(data1['already_linked'])
        self.assertEqual(data1['external_user_id'], str(self.user.pk))
        self.assertTrue(
            DocFlowIdentity.objects.filter(user=self.user, external_id='101').exists()
        )

        # Повторный запрос с тем же external_id должен вернуть already_linked=True
        res2 = self._post_link({'email': self.user.email, 'external_id': '101'})
        self.assertEqual(res2.status_code, 200)
        self.assertTrue(res2.json()['linked'])
        self.assertTrue(res2.json()['already_linked'])

    def test_incoming_returns_409_without_overwriting_on_conflict(self):
        DocFlowIdentity.objects.create(user=self.user, external_id='101')

        # Другой external_id для того же пользователя
        res = self._post_link({'email': self.user.email, 'external_id': '999'})
        self.assertEqual(res.status_code, 409)
        self.assertEqual(
            DocFlowIdentity.objects.get(user=self.user).external_id,
            '101',
        )

        # Уже занятый external_id для другого пользователя
        other = User.objects.create_user(
            email='other@example.test',
            password='StrongPassword!123',
            is_active=True,
        )
        res_other = self._post_link({'email': other.email, 'external_id': '101'})
        self.assertEqual(res_other.status_code, 409)
        self.assertFalse(DocFlowIdentity.objects.filter(user=other).exists())

    def test_outgoing_sync_creates_identity_on_docflow_match(self):
        fake_opener = type(
            '_FakeOpener',
            (),
            {
                'open': staticmethod(
                    lambda req, timeout=3: _FakeHTTPResponse(
                        {
                            'linked': True,
                            'already_linked': False,
                            'external_user_id': '555',
                            'email': self.user.email,
                        }
                    )
                )
            },
        )()

        with patch('accounts.sso.urllib_request.build_opener', return_value=fake_opener):
            result = sso.sync_user_link_by_email(self.user)

        self.assertTrue(result['linked'])
        self.assertEqual(result['status'], 'linked')
        self.assertEqual(result['external_id'], '555')
        self.assertEqual(
            DocFlowIdentity.objects.get(user=self.user).external_id,
            '555',
        )

    def test_outgoing_sync_handles_not_found_without_error(self):
        fake_opener = type(
            '_FakeOpener',
            (),
            {
                'open': staticmethod(
                    lambda req, timeout=3: _FakeHTTPResponse(
                        {'linked': False, 'reason': 'not_found'}
                    )
                )
            },
        )()

        with patch('accounts.sso.urllib_request.build_opener', return_value=fake_opener):
            result = sso.sync_user_link_by_email(self.user)

        self.assertFalse(result['linked'])
        self.assertEqual(result['status'], 'not_found')
        self.assertFalse(DocFlowIdentity.objects.filter(user=self.user).exists())
```

---

## 7. Важные ограничения и подводные камни

1. **Только создание админом / подтверждённый email:**
   - Автосвязывание по email допустимо только для доверенных действий администратора, иначе при открытой регистрации злоумышленник мог бы занять чужой email и получить привязку до подтверждения почты.
2. **Не перезаписывать конфликт (`409`):**
   - Если у пользователя уже есть `DocFlowIdentity` с другим `external_id`, перезапись запрещена. Повторный или ошибочный вызов возвращает `409 Conflict`, а разбирать конфликт должен администратор вручную.
3. **Готовность 2FA при первом входе по SSO:**
   - Автосвязывание создаёт только связку `DocFlowIdentity` (`sso_links` в DocFlow). Чтобы сам вход по SSO прошёл успешно, у пользователя должен быть активен аккаунт и выполнена политика 2FA в обоих сервисах (в LabSpace это проверяется функцией `_account_ready`, в DocFlow — `totp_enabled`).
4. **Смена email у уже связанного пользователя:**
   - По умолчанию `sync_user_link_by_email(user, force_if_linked=False)` не отправляет запрос, если `DocFlowIdentity` уже существует: смена email в одном сервисе не отвязывает уже установленный SSO-аккаунт (идентификатор в `sso_links` / `DocFlowIdentity` не зависит от email).
   - Если в вашем сценарии нужно перепроверять связь при смене email, передавайте `force_if_linked=True` только когда осознанно допускаете синхронизацию с новым аккаунтом.
5. **Отказоустойчивость:**
   - Таймаут исходящего запроса ограничен `3` секундами, редиректы отключены (`_RejectRedirect`), а сетевая ошибка или `409` не откатывают создание пользователя в базе LabSpace.
6. **Проверка после внедрения (чек-лист):**
   1. Запустить тесты LabSpace: `python manage.py test accounts.test_sso`.
   2. **Сценарий А (DocFlow → LabSpace):** создать пользователя `test.sso@company.local` в LabSpace (админом) → создать пользователя с тем же email в DocFlow (админом) → убедиться, что в таблице пользователей DocFlow появился бейдж «SSO связан», а в LabSpace создана запись `DocFlowIdentity`.
   3. **Сценарий Б (LabSpace → DocFlow):** создать нового пользователя `test.reverse@company.local` сначала в DocFlow → затем создать его в LabSpace → убедиться, что в LabSpace появилось сообщение об успешной привязке и создана запись `DocFlowIdentity`.
   4. Проверить реальный вход по кнопке SSO между сервисами после настройки 2FA у тестового пользователя.
