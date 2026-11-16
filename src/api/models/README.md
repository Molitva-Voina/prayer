# Prisma-модели Prayer: Express + обычный JavaScript

Модели находятся прямо в `src/api/models`. Один файл `.prisma` — одна таблица. `.prisma` — декларативный язык Prisma, **это не TypeScript**. Клиент и конфигурация используют CommonJS (`require`, `module.exports`), сборка TS не нужна.

Версии `prisma` и `@prisma/client` зафиксированы на **6.19.3**, как в соседнем content. Генератор — `prisma-client-js`. Обновлять оба пакета следует вместе; переход на другой основной релиз — отдельная задача с проверкой миграций и JS-runtime.

## Структура

```text
prayer/
├── prisma.config.js                  # папка моделей и история миграций, CommonJS
├── package.json                      # зависимости и команды db:*
├── .env.example                      # только своя БД prayer
├── src/
│   └── api/
│       └── models/
│           ├── index.js              # singleton PrismaClient + withActor()
│           ├── schema.prisma         # generator и datasource
│           ├── enums.prisma          # 16 общих перечислений
│           ├── asset.prisma
│           ├── prayer-session.prisma
│           ├── session-member.prisma
│           ├── session-approval.prisma
│           ├── session-invitation.prisma
│           ├── session-connection.prisma
│           ├── speaker-request.prisma
│           ├── session-message.prisma
│           ├── session-like.prisma
│           ├── session-integration.prisma
│           ├── media-job.prisma
│           ├── report.prisma
│           ├── moderation-event.prisma
│           ├── outbox-event.prisma
│           ├── README.md
│           └── migrations/
│               ├── migration_lock.toml
│               └── 20260904000000_init_prayer/
│                   └── migration.sql
└── tests/
    ├── models.test.js                # контракт моделей/JS-клиента
    └── schema.test.js                # SQL-миграция и ограничения в БД в памяти
```

## Граница сервиса

В datasource указан только `schemas = ["prayer"]`. **Модели User/IdentityUser нет**, внешних FK на identity нет, подключение к контейнеру identity не требуется.

`userId`, `createdByUserId`, `uploadedByUserId`, `requestedByUserId`, `assignedToUserId`, `reviewedByUserId`, `bannedByUserId`, `deletedByUserId`, `reportedByUserId`, `resolvedByUserId`, `moderatedByUserId`, `actorUserId`, `recipientUserId` и другие поля пользователей — scalar `BigInt`. База хранит исходные имена с подчёркиваниями через `@map`.

`prayerTextId` и `prayerCategoryId` тоже внешние scalar ID: content — другой сервис. Заголовок, текст и категория молитвы сохраняются снимками.

**Составной FK `[sessionId, userId] → SessionMember` сохранён:** это связь с участником текущей сессии в собственной БД prayer, не с `identity.users`. Она не требует существования таблицы users и не ходит в другой контейнер. Проверка аккаунта, токена и прав производится сервисом через контракт Identity. Наличие userId в prayer само по себе не доказывает действующий аккаунт.

## Все модели

| Модель / клиент | Таблица | Данные и назначение | Связи |
|---|---|---|---|
| `Asset` / `prisma.asset` | `assets` | storageKey, MIME, размер и внешний uploadedByUserId; обложки | Одна обложка → много сессий через `sessions`; Session.coverAsset необязателен |
| `PrayerSession` / `prisma.prayerSession` | `prayer_sessions` | Автор, имя/описание, visibility/format/urgency, статус, снимки, contentRevision, правила записи/благословения, плановые/фактические даты, мягкое удаление | coverAsset N:1; approval и integration 1:0..1 на уровне Prisma; members, invitations, likes, mediaJobs, reports, moderationEvents, outboxEvents 1:N |
| `SessionMember` / `prisma.sessionMember` | `session_members` | Составной PK sessionId+userId; role, voiceRole, статус, бан/причина, версия медийного доступа | session N:1; connections, messages, speakerRequests, reports 1:N; User relation отсутствует |
| `SessionApproval` / `prisma.sessionApproval` | `session_approvals` | Текущее решение, ревизия, номер подачи, адресат, автор решения, requestedAt/expiresAt/reviewedAt, причина | session 1:1; дополнительная `revisionSession` обеспечивает соответствие contentRevision |
| `SessionInvitation` / `prisma.sessionInvitation` | `session_invitations` | tokenHash, срок, число/лимит использований, отзыв; внешние ID создателя и отозвавшего | session N:1 |
| `SessionConnection` / `prisma.sessionConnection` | `session_connections` | UUID соединения устройства, connectedAt/lastSeenAt/disconnectedAt, причина отключения | member N:1 по sessionId+userId; сессию можно получить через member.session |
| `SpeakerRequest` / `prisma.speakerRequest` | `speaker_requests` | История заявок на слово, pending/approved/rejected/cancelled, проверяющий, причина и даты | member N:1; повторные завершённые заявки разрешены |
| `SessionMessage` / `prisma.sessionMessage` | `session_messages` | Проверенное имя человека до 120 символов (DB оставляет запас 500 для совместимости), clientMessageId для повторов, состояние модерации, причина/автор/время | member N:1; reports 1:N; автор — членство, не внешний User |
| `SessionLike` / `prisma.sessionLike` | `session_likes` | «Буду участвовать»; PK sessionId+userId, дата | session N:1; membership и User relation нет |
| `SessionIntegration` / `prisma.sessionIntegration` | `session_integrations` | Провайдер, внешний ID медиакомнаты, creating/ready/closing/closed/failed, ошибка | session 1:1; PIN и TURN-пароли не хранятся |
| `MediaJob` / `prisma.mediaJob` | `media_jobs` | UUID задания, recording/transcription, idempotencyKey, попытки, статус, внешние ID, URL/storageKey/текст результата | session N:1; transcription ссылается через sourceJobId на конкретную recording; одно активное задание вида на сессию через частичный индекс SQL |
| `Report` / `prisma.report` | `reports` | Жалоба, внешние ID подавшего/проверяющего, причина и решение | session N:1; необязательные targetMember или targetMessage N:1; обе цели сразу запрещены CHECK, отсутствие обеих означает жалобу на сессию |
| `ModerationEvent` / `prisma.moderationEvent` | `moderation_events` | Append-only аудит: actorType/actorUserId, действие, сущность, JSON до/после, дата | session N:1; actorUserId — scalar; штатно события создают триггеры |
| `OutboxEvent` / `prisma.outboxEvent` | `outbox` | topic, payload, deduplicationKey, получатель, состояние доставки, попытки и аренда | session N:1 необязательна; recipientUserId — scalar |
| `ApiCommand` / `prisma.apiCommand` | `api_commands` | Устойчивый журнал Idempotency-Key, хеш исходного запроса, состояние и безопасная ссылка на результат | Внешний subjectUserId остаётся scalar |
| `InboxEvent` / `prisma.inboxEvent` | `inbox_events` | Дедупликация подписанных callbacks по source/eventId, хеш payload, версия и результат обработки | Внешних relations нет |
| `IdentitySubjectState` / `prisma.identitySubjectState` | `identity_subject_states` | Последняя применённая версия blocked/deleted внешнего пользователя | userId — scalar без FK на Identity |
| `RateLimitBucket` / `prisma.rateLimitBucket` | `rate_limit_buckets` | Общие PostgreSQL-окна rate limit для нескольких API-процессов | Внешних relations нет |

SQL-only таблица `metric_counters` хранит низкокардинальные накопительные счётчики, которые обновляются как API, так и отдельным worker-процессом. Она намеренно не добавлена в Prisma schema и используется только через параметризованный/raw SQL observability-слоя.

Все поля, точные типы, nullable, defaults, PK/unique и имена колонок перечислены в соответствующем `.prisma`-файле. `@@map` связывает модель с таблицей, `@map` — JS-поле с колонкой, `@@schema("prayer")` задаёт PostgreSQL namespace.

### Особенности связей

- `PrayerSession.approval` обозначена optional, потому что Prisma не выражает обязательное существование дочерней строки с обратной стороны 1:1. SQL-триггер создаёт её автоматически, а отложенный constraint trigger проверяет её наличие к концу транзакции.
- `revisionSession` / `revisionApprovals` — **техническая связь по `(id, contentRevision)`**, необходимая для отражения второго FK в Prisma. Массив `revisionApprovals` не является историей решений: таблица имеет PK sessionId и хранит только текущую строку. Для чтения текущего решения используйте `approval`, для истории — `moderationEvents`.
- Сообщения, заявки на слово и соединения ссылаются на `SessionMember`, поэтому дублирующая Prisma relation прямо на session им не добавлена. Для запросов используйте scalar sessionId либо `member.session`.
- Жалоба на сообщение ссылается на `(sessionId, id)` сообщения. Это не позволяет подставить ID сообщения из другой молитвы.
- Внутренние `onDelete`/`onUpdate` явно соответствуют SQL. В основном это Restrict/NoAction: удаление состояния — мягкое, история не каскадно исчезает.

## Перечисления

В JS значения перечислений UPPER_CASE, в PostgreSQL lowercase через `@map`:

| Enum | Значения JS |
|---|---|
| SessionVisibility | PUBLIC, INVITE_ONLY (`private` поддерживается только как временный входной alias) |
| SessionFormat | REGULAR, FAMILY |
| SessionUrgency | NORMAL, SOS |
| SessionStatus | DRAFT, SCHEDULED, LIVE, FINISHED, CANCELLED |
| PrayerSource | CATALOG, CUSTOM, UNSPECIFIED |
| SessionMemberRole | HOST, MODERATOR, MEMBER |
| SessionVoiceRole | SPEAKER, LISTENER |
| SessionMemberStatus | INVITED, ACTIVE, LEFT, BANNED |
| ApprovalStatus | NOT_REQUESTED, PENDING, APPROVED, REJECTED, REVOKED, EXPIRED, WAIVED |
| SpeakerRequestStatus | PENDING, APPROVED, REJECTED, CANCELLED |
| MessageStatus | PUBLISHED, HIDDEN, DELETED |
| MediaRoomStatus | CREATING, READY, CLOSING, CLOSED, FAILED |
| MediaJobKind | RECORDING, TRANSCRIPTION |
| MediaJobStatus | QUEUED, RUNNING, SUCCEEDED, FAILED, CANCELLED |
| ReportStatus | OPEN, REVIEWING, RESOLVED, DISMISSED |
| DeliveryStatus | PENDING, PROCESSING, DELIVERED, FAILED |

Если внешний API уже принимает lowercase, преобразуйте enum на границе DTO. Не путайте API-значение `live`, значение Prisma `SessionStatus.LIVE` и физическое значение БД `live`.

## Подключение и JS-примеры

Из корня проекта:

```js
const { prisma, withActor } = require('./src/api/models');
const { PrayerSource, SessionStatus } = require('@prisma/client');

async function createDraft(authenticatedUserId, requestKey) {
  // Проверки аккаунта и prayer.custom_text.use выполняются ДО этой операции.
  return withActor(authenticatedUserId, (tx) => tx.prayerSession.create({
    data: {
      createdByUserId: BigInt(authenticatedUserId),
      clientRequestKey: requestKey, // стабильный UUID одного запроса
      name: 'Совместная молитва',
      prayerSource: PrayerSource.CUSTOM,
      prayerNameSnapshot: 'Моя молитва',
      prayerTextSnapshot: 'Текст молитвы',
    },
    include: { members: true, approval: true },
  }));
}

async function findMySessions(authenticatedUserId) {
  const userId = BigInt(authenticatedUserId);
  return prisma.prayerSession.findMany({
    where: {
      deletedAt: null,
      OR: [
        { createdByUserId: userId },
        { members: { some: { userId } } },
      ],
    },
    include: { approval: true, integration: true },
    orderBy: { createdAt: 'desc' },
    take: 20,
  });
}

async function findMember(sessionId, userId) {
  return prisma.sessionMember.findUnique({
    where: { sessionId_userId: { sessionId: BigInt(sessionId), userId: BigInt(userId) } },
    include: { connections: true },
  });
}
```

Идентификаторы из HTTP передавайте строкой, далее `BigInt(id)`. Не используйте Number для PostgreSQL bigint: большие значения потеряют точность. `withActor` специально принимает положительную десятичную строку или bigint, а не Number. В существующем проекте `src/utils/json.js` уже преобразует BigInt в строки и скрывает tokenHash; контроллер должен использовать `success(req, data)`, а не прямой `res.json()` с сырыми BigInt.

`withActor` устанавливает PostgreSQL-параметр автора через параметризованный `set_config(..., true)` внутри интерактивной транзакции. Параметр действует только до её завершения и не протекает к следующему запросу пула. Во всех запросах внутри callback используйте **tx**, не глобальный prisma. Транзакция не должна включать HTTP-вызовы медиасервера или Identity. Для системной задачи используйте обычную `prisma.$transaction`, оставив actorType=system.

Клиент в `index.js` общий на процесс; не создавайте новый PrismaClient для каждого HTTP-запроса. При завершении процесса вызовите `await prisma.$disconnect()` после завершения HTTP-запросов. Prisma-методы не проверяют JWT и полномочия сами — эти проверки остаются в middleware/service.

## Что делает БД автоматически

1. После создания сессии создаёт host-участника и SessionApproval. **Не передавайте для них nested create:** это даст конфликт PK.
2. При изменении существенного содержания/расписания увеличивает contentRevision и сбрасывает старое одобрение.
3. Контролирует переходы сессии, наличие host, соответствие ревизии решения, допуск live только с одобрением/waiver и готовой медиакомнатой.
4. Увеличивает mediaAccessVersion при смене роли/голоса/статуса участника.
5. Ведёт неизменяемый аудит сессии, решения, модерации и приглашений.
6. Запрещает создание сообщений/соединений/заявок на слово для забаненного или неактивного участника и вне live.

Часть полей updatedAt обновляется PostgreSQL-триггером, поэтому `@updatedAt` намеренно не добавлен. Это сохраняет одинаковое поведение Prisma, raw SQL и фоновых задач.

Несколько изменений, проверяемых отложенными ограничениями, выполняются одной `$transaction`: например, отзыв благословения у live + завершение сессии + изменение состояния комнаты + outbox-команда. Блокировки берите в порядке session → member/request → outbox. Побочные медиаоперации выполняет воркер после коммита.

## Версионность БД — Prisma Migrate

Из корня prayer:

```sh
pnpm install --frozen-lockfile
# Создать .env по .env.example и указать ТОЛЬКО свою БД prayer.
pnpm db:validate
pnpm db:generate
pnpm db:migrate:status
pnpm db:migrate:deploy
pnpm test
```

`db:migrate:deploy` применяет подготовленную начальную миграцию к **пустой prayer-схеме**. Оно не вызывается автоматически при старте Express. Рабочая БД не затрагивалась при подготовке моделей. `.env` с рабочими паролями не создавался и не изменялся.

История находится в `src/api/models/migrations`, состояние применения — в системной таблице `_prisma_migrations` собственной БД. `generate` создаёт JS-клиент и не создаёт таблицы. `migrate deploy` не заменяет `generate`.

Для следующих изменений в development:

```sh
pnpm db:format
pnpm db:migrate:create --name add_example
# Проверить migration.sql и дописать необходимые SQL-объекты.
pnpm db:migrate
pnpm db:generate
pnpm test
```

Для migrate dev Prisma использует shadow DB. При правах CREATEDB её можно создавать автоматически; иначе задайте отдельную disposable БД в SHADOW_DATABASE_URL. Никогда не указывайте туда основную БД. `migrate deploy` shadow DB не требует. Конфигурация читает необязательный SHADOW_DATABASE_URL без требования задавать его в production.

### SQL-часть модели обязательна

В выбранной Prisma 6.19.3 CHECK, триггеры, PL/pgSQL, DEFERRABLE и частичные индексы не выражаются целиком в schema language. Они уже находятся в **начальной migration.sql**, поэтому не теряются при установке.

- Не заменяйте миграцию командой `db push`: она не создаст полную логику БД.
- Не превращайте частичный unique pending-заявки в обычный `@@unique([sessionId,userId])`: это запретит повторные заявки. В моделях SQL-only индексы отмечены комментариями.
- Обычные индексы и внутренние FK описаны с точными map-именами. Второй FK SessionApproval на ревизию сохраняется и в Prisma; его отложенность задаётся SQL.
- При новых миграциях просматривайте изменения триггеров/constraints и переименования колонок. Prisma не перепишет тела PL/pgSQL за вас. Не удаляйте нестандартные объекты, если они отсутствуют в автоматически сгенерированном diff.
- Применённую migration.sql не редактируют; изменение выпускается следующей миграцией.

Если схема уже создана вручную из `prayer_schema_v3.sql`, **не запускайте init поверх неё**. Сначала сравните её с migration.sql и убедитесь, что набор таблиц/полей/индексов/триггеров совпадает. Только для подтверждённого совпадения можно отметить начальную миграцию командой `pnpm exec prisma migrate resolve --applied 20260904000000_init_prayer`. Эта команда лишь ставит отметку, она не исправляет расхождения. Для v2 нужен отдельный перенос данных; resolve не преобразует v2 в v3.

## Проверка и ограничения поставки

Подготовлены Prisma validate/generate, проверка CommonJS-клиента, контракт 18 моделей, выполнение начальной миграции с 26 сценариями и отдельная проверка runtime-миграции на PostgreSQL в памяти. Тест подтверждает отсутствие схем identity/content и внешних FK: внешний userId можно хранить без таблицы users.

Это слой моделей и миграций. Готовые endpoint-обработчики, JWT-валидация, межсервисный API, медиаворкеры и перенос исторических данных не добавлены.

Справка: [конфигурация Prisma](https://docs.prisma.io/docs/orm/v6/reference/prisma-config-reference), [генераторы Prisma](https://www.prisma.io/docs/orm/v6/prisma-schema/overview/generators), [дополнение миграций SQL](https://docs.prisma.io/docs/orm/prisma-migrate/workflows/unsupported-database-features). При чтении актуальной документации учитывайте установленный major 6: возможности новых версий могут отличаться.
