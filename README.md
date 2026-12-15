# Prayer service

Изолированный Express/Prisma-сервис совместных молитв. Он использует только PostgreSQL-схему `prayer`,
собственный приватный MinIO bucket для обложек и RabbitMQ для безопасных доменных событий; межсервисных FK и
JOIN нет. Записи комнат и playback принадлежат Media и в bucket Prayer не сохраняются; Prayer хранит только
зашифрованные PIN/TURN credentials комнаты и относительную ссылку `/getRecord/{hash}`.

## Локальный запуск

1. Скопировать `.env.example` в `.env` и заменить все `change_me`.
2. Запустить PostgreSQL и Prayer MinIO: `docker compose up -d prayer-db prayer-minio && docker compose up prayer-minio-init`.
3. Выполнить `pnpm install --frozen-lockfile`, `pnpm db:generate`, `pnpm db:migrate:deploy`.
4. Запустить API командой `pnpm start`, worker — отдельным процессом `pnpm worker`. Для однопроцессного development допустимо `RUN_WORKERS=true`.

В production нужен `AUTH_MODE=remote`. Режим `trusted_headers` разрешён только для локальных тестов. Миграции при старте приложения не выполняются.

Base URL зависимостей задаются через `IDENTITY_BASE_URL`, `CONTENT_BASE_URL`, `MEDIA_BASE_URL` и
`NOTIFICATIONS_BASE_URL`, а для проверки владельца сообщества — через `COMMUNITY_BASE_URL`. Имена без `_BASE_` временно поддерживаются как deprecated aliases; конфликт значений
останавливает startup без вывода самих URL.

## Сессии сообществ и legacy-создание

`communityId` необязателен: активный мирянин, clergy или church может создать самостоятельную молитвенную сессию по
legacy-сценарию. Если `communityId` передан, Prayer проверяет право создания через Community. Сессии можно фильтровать
по `communityId`, поэтому страница сообщества получает разовое расписание из `SCHEDULED` и текущую молитву из `LIVE`.

Для недельных расписаний процесс `prayer-worker` каждые пять секунд запрашивает у Community включённые расписания.
Он создаёт сессию за десять минут до начала по часовому поясу сообщества и запрашивает комнату при наступлении
назначенного времени. После перезапуска worker может открыть эфир до окончания текущего интервала. Выключение
расписания отменяет ожидающие запуски. Идущий эфир завершается в установленное время.
Для запроса `GET /internal/v1/automatic-prayer-schedules` Prayer подписывает JWT со scope `community.schedules.read`
и аудиторией `COMMUNITY_SERVICE_AUDIENCE`. Community проверяет его подпись через `PRAYER_SERVICE_JWKS_URL`.

`PRAYER_COMMUNITY_ONLY_MODE=true` оставлен только как временный feature flag для изолированных окружений. Для
legacy-паритета production использует `false`. Для привязанных к сообществу сессий глобальное
`prayer.sessions.manage` не заменяет проверку владельца в пользовательских маршрутах.

Для исходящих вызовов Identity, Content и Notifications Prayer выпускает короткоживущие endpoint-scoped RS256
service JWT. Настройте
отдельный `PRAYER_SERVICE_PRIVATE_KEY` и зарегистрируйте его public key в Identity под
`PRAYER_SERVICE_KEY_ID`; `SERVICE_JWT_TTL_SECONDS` не может превышать 300. Статические `*_SERVICE_TOKEN`
оставлены только для development/test. Документированный SFU не принимает Bearer JWT: для него задаются
`MEDIA_API_PASSWORD`, `MEDIA_PUBLIC_BASE_URL` и отдельный `MEDIA_CREDENTIAL_SECRET` для AES-GCM шифрования
выданных PIN/TURN credentials. `BackendAPIURL` медиасервера должен указывать на
`https://api.molitvavoina.ru/internal/v1/media/record`, а `BackendAPIPass` совпадать с `MEDIA_CALLBACK_SECRET`.
Повторно доступный PHP invite-token хранится только в AES-GCM виде; для него используется отдельный
`PRAYER_INVITATION_ENCRYPTION_KEY` длиной не менее 32 символов.
После callback о готовой записи Prayer транзакционно публикует `prayer.transcription.requested.v1` через outbox.
Transcriber читает выделенную очередь и возвращает `transcriber.transcription.succeeded.v1` либо
`transcriber.transcription.failed.v1`; Prayer сохраняет результат через идемпотентный inbox. Старый
`/internal/v1/transcription/result` доступен только на время миграции, когда явно задан
`TRANSCRIPTION_CALLBACK_SECRET`, и по умолчанию выключен.
Notifications вызывается через
`POST /internal/v1/deliveries` со scope `notifications:deliver`; `Idempotency-Key` равен UUID локальной outbox-записи.
В команду передаются только `templateCode`, locale и variables, произвольный HTML не принимается.

Входящие Identity events потребляются из durable quorum queue `prayer.identity-events` с manual ACK, inbox по
`eventId`, TTL retry queue и DLQ. Событие `account.restored` снимает обе локальные проекции `deleted` и `blocked`;
обычный `account.unblocked` не может восстановить удалённый аккаунт. Старый HMAC endpoint включается только
`LEGACY_IDENTITY_EVENTS_ENABLED=true`; production default — выключен.

Prayer публикует через transactional outbox и publisher confirms события
`prayer.session.scheduled|updated|started|cancelled|ended.v1`. Envelope не содержит молитвенный текст,
участников закрытой сессии, service JWT или presigned URL. Синхронные команды Media и запросы Identity/Content
остаются HTTP.

## Обложки и MinIO

Bucket `prayer-assets` закрыт для anonymous access; Console наружу не публикуется. Приложение использует
`PRAYER_S3_INTERNAL_ENDPOINT` для `HEAD/GET/PUT/DELETE`, а `PRAYER_S3_PUBLIC_ENDPOINT` — только для пользовательских
presigned URL. У root MinIO и приложения разные credentials; policy приложения ограничена bucket и префиксами
`tmp/`, `covers/`.

Загрузка выполняется в два шага:

1. `POST /api/v1/assets/upload-sessions` с точными `mimeType` и `byteSize` возвращает owner-bound presigned PUT.
2. `POST /api/v1/assets/upload-sessions/{id}/complete` выполняет `HEAD`, загружает объект через internal endpoint,
   декодирует его Sharp, ограничивает пиксели/размер, удаляет metadata и сохраняет нормализованный WebP.

В БД хранится object key и безопасные метаданные, а не постоянный presigned URL. Временный `tmp/` имеет lifecycle;
просроченные upload sessions, orphan objects и замены/удаления обложек очищаются durable deletion outbox.

`GET /metrics` принимает только отдельный `METRICS_BEARER_TOKEN`, совпадающий с credential Prometheus. User JWT,
guest token и общий межсервисный secret для scrape не используются. Метрики
`prayer_worker_last_success_timestamp_seconds` и `prayer_worker_ready` отражают последний успешный worker cycle.
Healthcheck `prayer-worker` использует ту же durable отметку в PostgreSQL и порог
`WORKER_HEALTH_MAX_AGE_SECONDS`. В production `/ready` также требует актуальную миграцию upload sessions,
MinIO, upload cleanup worker, RabbitMQ consumer/publisher и notification outbox worker. SMTP не является
зависимостью Prayer: ответственность за него находится в Notifications.

Worker пишет `prayer_worker_started` после проверки конфигурации и подключения к PostgreSQL,
`prayer_worker_ready` после первого успешного task cycle и безопасный `prayer_worker_task_failed` без payload.
Migration job пишет `prayer_migration_started`, `prayer_migration_completed` или `prayer_migration_failed`, затем
остаётся доступным discovery в течение `LOG_DISCOVERY_GRACE_SECONDS` (по умолчанию 10 секунд).

HTTP-контракт находится в `openapi.yaml`. Отчёты реализации — `tz_done_v1.md` … `tz_v7_done.md`.

Публичный каталог, карточка публичной сессии, опубликованные сообщения и безопасная SSE-проекция доступны без Identity. Для прослушивания публичного live-эфира клиент получает одноразово возвращаемый `guestToken`, передаёт его только в заголовке `X-Guest-Token` и поддерживает heartbeat. Гость всегда получает media capability `publish=false`; одновременно допускается не более `GUEST_CAPACITY_PER_SESSION` (максимум 30) гостевых соединений.

## Проверки

- `pnpm format:check` — единый Prettier style с шириной строки 120.
- `pnpm lint` — ESLint, включая один statement на строку.
- `pnpm db:validate` — Prisma schema.
- `pnpm test` — unit/contract suite без скрытых skip.
- `TEST_DATABASE_URL=... pnpm test:integration` — concurrent PostgreSQL scenario на отдельной test database.
- `pnpm verify` — все quality gates, включая integration suite.

Docker daemon и PostgreSQL должны быть запущены отдельно. Integration test очищает только таблицы схемы `prayer`
по указанному `TEST_DATABASE_URL` или `DATABASE_URL`; использовать его следует исключительно с disposable test database.

### Границы интеграции с внешним медиасервером

Prayer создаёт комнату с `timeStart` и `timeStop`. При завершении эфира отправляется `/deleteRoom`. В режиме `recording: observe` запрос записи остаётся в `QUEUED`. Доступность файла подтверждают callback или успешный `/checkRecord` с корректным путём. Сервис не посылает команды ручного старта и остановки. Если подтверждение не пришло в течение `RECORDING_GRACE_SECONDS` после фактического завершения или, при его отсутствии, планового окончания, очередная проверка фиксирует `RECORDING_NOT_CONFIRMED` либо `RECORDING_STATUS_UNAVAILABLE`. Значение по умолчанию составляет 1 800 секунд. Поздний достоверный callback может подтвердить запись.

Закрытие и истечение срока подключения прекращают выдачу реквизитов и дальнейшие heartbeat. Штатный клиент завершает медиа при отказе в доступе или истечении срока присутствия. Провайдер использует общие PIN комнаты. Обязательный индивидуальный отзыв не поддерживается и получает конечный результат `MEDIA_PROVIDER_CAPABILITY_UNAVAILABLE`. Локальный запрет не подтверждает разрыв уже установленного стороннего соединения.

Тест `tests/contracts/legacy-recording.test.js` работает только с локальным HTTP-сервером. Автоматическую запись, досрочное завершение и доступность готового файла на внешнем сервере можно подтвердить по журналам провайдера и результату контрольного эфира.
