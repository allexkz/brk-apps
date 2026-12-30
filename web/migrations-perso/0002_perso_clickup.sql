-- BRK Personalizados — envio ao ClickUp por pedido (automático e reserva contra duplicidade).
--
-- A dashboard continua lendo "Enviado" do metafield do pedido na Shopify. Esta tabela guarda
-- a fila do envio automático e a reserva feita ANTES de criar a tarefa, para que o envio
-- manual e o automático não criem duas tarefas para o mesmo pedido.
--
-- state:
--   queued   na fila do envio automático (next_try_at = próxima avaliação)
--   claimed  reservado: a tarefa está sendo criada
--   created  tarefa criada; falta marcar o pedido na Shopify (task_json guarda a tarefa)
--   done     tarefa criada e pedido marcado
--   blocked  fora da regra do automático: envio manual (motivo em reason)
--   skipped  não deve ir ao ClickUp (expirado, cancelado, reembolsado)
--   review   resultado desconhecido (ex.: queda de rede): conferir no ClickUp antes de reenviar
CREATE TABLE IF NOT EXISTS perso_clickup (
  shop        TEXT    NOT NULL,
  legacy_id   TEXT    NOT NULL,
  state       TEXT    NOT NULL,
  reason      TEXT,
  attempts    INTEGER NOT NULL DEFAULT 0,
  next_try_at TEXT,
  task_json   TEXT,
  queued_at   TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL,
  PRIMARY KEY (shop, legacy_id)
);

CREATE INDEX IF NOT EXISTS idx_perso_clickup_queue ON perso_clickup (shop, state, next_try_at);
