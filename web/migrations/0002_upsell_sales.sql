-- BRK Upsell — tracking de vendas (append-only), no mesmo D1 dos bundles (BUNDLES_DB).
-- 1 linha por (campanha, variante) presente em um pedido: as linhas com a property
-- `_brk_upsell` (adicionadas pela seção de upsell do minicart / página do carrinho).
-- UNIQUE torna o INSERT idempotente contra reentrega de webhook.
-- Remoto: wrangler d1 execute BUNDLES_DB --remote --file=./migrations/0002_upsell_sales.sql

CREATE TABLE IF NOT EXISTS upsell_sales (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  shop           TEXT    NOT NULL,
  campaign_id    TEXT    NOT NULL,
  order_id       TEXT    NOT NULL,
  order_name     TEXT,
  product_id     TEXT,
  variant_id     TEXT,
  quantity       INTEGER NOT NULL DEFAULT 1,
  gross_cents    INTEGER NOT NULL DEFAULT 0,   -- preço cheio * quantidade
  discount_cents INTEGER NOT NULL DEFAULT 0,   -- desconto aplicado na linha
  net_cents      INTEGER NOT NULL DEFAULT 0,   -- gross - discount (valor vendido)
  created_at     TEXT    NOT NULL              -- ISO 8601 do pedido
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_upsell_sale
  ON upsell_sales (shop, order_id, campaign_id, variant_id);

CREATE INDEX IF NOT EXISTS idx_upsell_created
  ON upsell_sales (shop, campaign_id, created_at);
