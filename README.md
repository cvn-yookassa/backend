# OrderRescue Backend

BFF и воркеры OrderRescue для архитектуры 1.4 и контракта 1.4.1. [OpenAPI](packages/contracts/openapi.json), [фикстуры](packages/contracts/fixtures.json) и [типы адаптеров](packages/contracts/ports.ts) сохранены побайтно. BFF сверяет входные данные и успешные JSON-ответы с OpenAPI.

## Автономная проверка

Нужны Node.js 24, npm, Docker и соседний репозиторий `deploy`. На Windows в PowerShell можно использовать `npm.cmd`.

```sh
npm ci
npm test
npm run test:postgres
docker build --target application -t orderrescue-backend:local .
```

`test:postgres` поднимает временный PostgreSQL 17.9 на случайном локальном порту, создаёт роли и архивную схему из `deploy/infra/postgres/database.sql` и удаляет контейнер после проверки. Путь к SQL можно задать в `ORDERRESCUE_INFRA_SQL`. Тесты запускают BFF и воркеры, подписывают ответы OIDC и архивные квитанции тестовыми ключами и фиксируют часы из контракта. `ORDERRESCUE_ACCEPTANCE_REPORT` задаёт путь для записи обезличенного протокола. [Результаты автономного прогона](docs/acceptance.json).

## Процессы

| Команда образа | Роль PostgreSQL | Назначение |
| --- | --- | --- |
| `migrate` | `or_migrator` | Накатывает миграции по порядку и сохраняет их хеши |
| `seed` | `or_migrator` | Добавляет синтетические заказы, связи и членства Alpha и Beta |
| `web-api` | `or_web` | Обслуживает `/readyz`, `/auth/*` и `/v1/*` на порту 3000 |
| `scan-worker` | `or_scan` | Строит снимки разборов, проверяет источники и сохраняет прогресс |
| `payment-worker` | `or_payment` | Проверяет согласование, резерв и подпись архива, исполняет и сверяет исход |
| `protected-data` | `or_protected` | Разрешает контакт и ссылку для согласованной доставки |

При запуске вне образа используется `node apps/main.ts <команда>`. Соединение задаётся через `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD_FILE` или `DATABASE_URL`. Миграции используют подготовленные в `deploy` роли и схему `orderrescue_app`. Транзакции магазина устанавливают RLS-контекст до запросов. Воркерам нужен `PAYMENT_MODE=test`.

### Вход и сиды

Для BFF задаются `PUBLIC_ORIGIN`, `OIDC_PRIMARY_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET_FILE`. Дополнительные `OIDC_DEMO_ISSUER`, `OIDC_DEMO_CLIENT_ID`, `OIDC_DEMO_CLIENT_SECRET_FILE`, `DEMO_PRIVATE_KEY_FILE` и `DEMO_TICKET_ISSUER` включают демонстрационный вход. `OIDC_INTERNAL_BASE` используется для внутренних запросов к Keycloak. Публичный прокси публикует только `/auth/*` и `/v1/*`. Приватные POST `/internal/demo-grants/read` и `/internal/demo-grants/consume` идут через mTLS-шлюз из `deploy`.

Передайте в `DEMO_MEMBERS_FILE` JSON-массив привязок к фактическому `sub` в конкретном realm. Пример записи для пользователя с двумя магазинами:

```json
[
  {
    "issuer": "https://localhost:8443/idp/realms/orderrescue-demo",
    "sub": "actual-user-id-from-keycloak",
    "roles": { "alpha": "manager", "beta": "manager" }
  }
]
```

Задайте `DEMO_SEED_AT` в RFC 3339 для воспроизводимой выборки по периоду. Сиды можно запускать повторно. В сборке `stand` задайте `BAO_URL` и `BAO_WRAP_TOKEN_FILE` при сидировании синтетических контактов.

### Стенд и источники

Цель `stand` собирает адаптеры из соседнего чекаута `deploy`:

```sh
docker build --target stand --build-context deploy=../deploy -t orderrescue-backend:stand .
```

Назначьте образ в `BACKEND_IMAGE` для `deploy/compose.apps.yaml`. Используйте [override приватного шлюза](ops/compose.gateway.yaml), задав `BACKEND_STAND_DIR` абсолютным путём к каталогу `backend/ops`. Override сохраняет mTLS и порядок правил Caddy, необходимый для обмена демо-билетом.

После запуска и сидирования стенда `node scripts/smoke-stand.mjs` проверяет обычный вход, демовход, смену магазина и путь согласования B31. Проверка рассчитана на изолированный Compose-проект с синтетическими заказами и без платёжных привязок. Для неё требуются сиды `dual-manager`, `beta-owner` и `demo-employee`. По умолчанию используются `https://localhost:18443` и `.runtime/stand`. Их можно изменить через `STAND_ORIGIN` и `RUNTIME_DIR`. Независимая проверка WORM выполняется сервисом `archive-verify` из `deploy`. [Результаты Compose-прогона](docs/stand-acceptance.json).

Стенд использует проверенные привязки и версии ключей из `APPLICATION_BINDINGS_FILE`. Рабочим сервисам предоставляются только их собственные секреты.

- `scan-worker` поддерживает приватный `PAYMENT_READER_URL` с `PAYMENT_READER_AUTH_FILE`. Он читает платежи и чеки по сохранённой привязке заказа к провайдеру.
- `payment-worker` использует `ARCHIVE_PUBLIC_KEY_FILE`, `ARCHIVE_SIGNER_ID`, `BAO_TOKEN_FILE` и разрешённые origins из `PAYMENT_ALLOWED_ORIGINS`. В `payment` и `paymentRead` файла привязок передаются записи `PaymentBinding` адаптера, массив `confirmationOrigins` и доказательство возможности записи `proof`. В `secrets` перечисляются `SecretTarget` с номером версии KV в поле `version`.
- Склад использует `WAREHOUSE_ALLOWED_ORIGINS`, `BAO_TOKEN_FILE` и раздел `warehouse` файла привязок. В записи есть `tenant_ref`, `source`, `name`, `url`, `target` и `test_sku`. Имя ссылки из кабинета сопоставляется с зарегистрированной записью.
- Модель использует `MODEL_ALLOWED_ORIGINS` и `APP_CONFIG_KEY_FILE`. Платёжный воркер и защищённый сервис разделяют `APP_LINK_KEY_FILE`. BFF и исполнитель используют `APP_CANDIDATE_KEY_FILE` для ручной сверки. Это отдельные 256-битные ключи в hex.
- Защищённый сервис использует `BAO_OPEN_TOKEN_FILE`, `BAO_DELIVERY_TOKEN_FILE`, `DELIVERY_ALLOWED_ORIGINS` и раздел `delivery` с `url` и `target` для каждого магазина.

Для Alpha JSON и Beta CSV можно зарегистрировать источник в разделе `orders`. Запись содержит `tenant_ref`, `source_ref`, `preset` (`alpha_json` или `beta_csv`), `connection_ref` и абсолютный `file` внутри контейнера. Alpha принимает массив объектов. Для Beta используются следующие колонки:

```csv
order_ref,amount_minor,store_state,payment_state,reservation,refund_minor,created_at,version,provider_payment_ref,refund_request_ref,refund_request_version
```

Связь оплаты задаётся явным `provider_payment_ref`. Версии дают повторяемый импорт. Файловый источник только читается. Для условной записи в магазин, подтверждения полноты предыдущих попыток перед созданием новой оплаты и проверки ручного кандидата можно подключить серверный модуль через `ORDER_SOURCE_MODULE`. Он экспортирует нужные методы из `check`, `readOrders`, `freshOrder`, `proveCreation`, `fixOrder`, `readFixedOrder`, `invoiceInput`, `fiscal` и `verifyCandidate`. При обязательной фискализации рецепт чека передаётся исполнителю через `fiscal`.

Для сквозного прогона с ЮKassa, моделью, складом и доставкой нужны проверенные привязки и доступ к внешним тестовым источникам. Отдельной проверки требуют сквозная поставка фискальных данных и рендер плана внешней модели.
