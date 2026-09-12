# Prayer v7 runbook

## Identity DLQ

Рабочая очередь — `prayer.identity-events`, retry — `prayer.identity-events.retry`, конечная очередь —
`prayer.identity-events.dlq`. Перед replay оператор обязан проверить event envelope по
`ops/prayer-events-v1.yaml`, причину в header `x-prayer-error` и отсутствие secrets/PII. Сообщения возвращаются в
`molitva.events` с исходным versioned routing key по одному или ограниченными batch; mass replay и purge требуют
отдельного change approval. После replay контролируются inbox duplicates, retry/DLQ и версия
`identity_subject_states`.

## MinIO

Bucket `prayer-assets` нельзя переводить в public. Root credential используется только init/администрированием;
приложение получает policy `prayer-assets-rw`. При росте `prayer_orphan_deletion_backlog` проверить MinIO и outbox,
не удалять строки outbox вручную. Temporary prefix `tmp/` имеет lifecycle 1 день; cleanup worker дополнительно
закрывает истёкшие upload sessions.

## Notifications

Prayer считает outbox доставленным только после успешного HTTP 2xx от Notifications. При росте
`prayer_notification_retry` проверить service JWT audience/scope, endpoint и состояние Notifications. Не переносить
recipient, variables или presigned URL в RabbitMQ для обхода отказа.
