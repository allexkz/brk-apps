// Upsell no carrinho — lista de campanhas + vendas geradas por campanha.
//
// UI: Polaris web components 2.0 (<s-*>, carregados em app.jsx). Regras p/ React 18:
//   - nunca passar `false` em prop booleana (use `cond || undefined`);
//   - valores/eventos via `e.currentTarget.value|checked` (eventos nativos).

import { json } from "@remix-run/cloudflare";
import { useActionData, useLoaderData, useNavigation, useSearchParams, useSubmit } from "@remix-run/react";
import { useEffect } from "react";

import { getShopify } from "../shopify.server";
import { conditionSummary, discountSummary, formatMoney, normalizeCampaign, sortCampaigns, sourceSummary } from "../upsell-shared";
import { deleteCampaign, listCampaigns, publishCampaigns, resolveProducts, upsertCampaign, upsellStats } from "../upsell.server";

const PERIODS = [
  { value: "7", label: "Últimos 7 dias" },
  { value: "30", label: "Últimos 30 dias" },
  { value: "90", label: "Últimos 90 dias" },
  { value: "365", label: "Últimos 12 meses" },
  { value: "all", label: "Todo o período" },
];

export const loader = async ({ request, context }) => {
  const { admin, session } = await getShopify(context.env).authenticate.admin(request);
  const url = new URL(request.url);
  const period = PERIODS.some((p) => p.value === url.searchParams.get("p")) ? url.searchParams.get("p") : "30";
  const since = period === "all" ? null : new Date(Date.now() - Number(period) * 86400000).toISOString();

  let campaigns = [];
  let loadError = null;
  try {
    campaigns = sortCampaigns(await listCampaigns(admin));
  } catch (e) {
    loadError = /metaobject definition|No metaobject|type/i.test(String(e?.message))
      ? "A definição de metaobject “brk_upsell” ainda não existe nesta loja — publique o app (shopify app deploy)."
      : String(e?.message || e);
  }
  const stats = await upsellStats(context.env.BUNDLES_DB, session.shop, since);
  return json({ campaigns, stats: stats.byCampaign, statsError: stats.error || null, period, loadError });
};

export const action = async ({ request, context }) => {
  const { admin } = await getShopify(context.env).authenticate.admin(request);
  const form = await request.formData();
  const intent = form.get("intent");
  const id = String(form.get("id") || "");
  const campaigns = await listCampaigns(admin);
  const current = campaigns.find((c) => c.id === id);

  if (intent === "toggle" && current) {
    const next = { ...current, enabled: !current.enabled, updatedAt: new Date().toISOString() };
    const errors = await upsertCampaign(admin, next);
    if (errors.length) return json({ error: errors.join(", ") });
    const pub = await publishCampaigns(admin, campaigns.map((c) => (c.id === id ? next : c)));
    return json({ ok: next.enabled ? "Campanha ativada." : "Campanha pausada.", ...pub });
  }

  if (intent === "delete" && current) {
    const errors = await deleteCampaign(admin, current.metaobjectId);
    if (errors.length) return json({ error: errors.join(", ") });
    const pub = await publishCampaigns(admin, campaigns.filter((c) => c.id !== id));
    return json({ ok: "Campanha excluída.", ...pub });
  }

  if (intent === "duplicate" && current) {
    const now = new Date().toISOString();
    const copy = normalizeCampaign({
      ...current,
      id: `ups_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      name: `${current.name} (cópia)`,
      enabled: false,
      createdAt: now,
      updatedAt: now,
    });
    const errors = await upsertCampaign(admin, copy);
    if (errors.length) return json({ error: errors.join(", ") });
    return json({ ok: "Campanha duplicada (pausada)." });
  }

  if (intent === "resync") {
    // Re-resolve os produtos de todas as campanhas (ex.: produtos novos com “Óculos” no título).
    const next = [];
    const errors = [];
    for (const c of campaigns) {
      try {
        const resolved = await resolveProducts(admin, c);
        const updated = { ...c, resolved };
        const errs = await upsertCampaign(admin, updated);
        errors.push(...errs.map((e) => `${c.name}: ${e}`));
        next.push(updated);
      } catch (e) {
        errors.push(`${c.name}: ${e?.message || e}`);
        next.push(c);
      }
    }
    const pub = await publishCampaigns(admin, next);
    if (errors.length) return json({ error: errors.join(" · "), ...pub });
    return json({ ok: "Produtos de todas as campanhas atualizados.", ...pub });
  }

  return json({ error: "Ação inválida." });
};

export default function UpsellIndex() {
  const { campaigns, stats, statsError, period, loadError } = useLoaderData();
  const actionData = useActionData();
  const navigation = useNavigation();
  const submit = useSubmit();
  const [, setSearchParams] = useSearchParams();
  const busy = navigation.state === "submitting" ? navigation.formData?.get("intent") : null;
  const busyId = navigation.state === "submitting" ? navigation.formData?.get("id") : null;

  useEffect(() => {
    if (actionData?.ok) window.shopify?.toast?.show(actionData.ok);
  }, [actionData]);

  const run = (intent, id) => submit({ intent, id: id || "" }, { method: "post" });

  const totals = campaigns.reduce(
    (t, c) => {
      const s = stats[c.id];
      if (s) {
        t.net += s.netCents;
        t.orders += s.orders;
        t.units += s.units;
        t.discount += s.discountCents;
      }
      return t;
    },
    { net: 0, orders: 0, units: 0, discount: 0 }
  );
  // Sem campanha cadastrada (ex.: excluída), as vendas ainda contam no total.
  for (const [cid, s] of Object.entries(stats)) {
    if (campaigns.some((c) => c.id === cid)) continue;
    totals.net += s.netCents;
    totals.orders += s.orders;
    totals.units += s.units;
    totals.discount += s.discountCents;
  }
  const activeCount = campaigns.filter((c) => c.enabled).length;
  const periodLabel = PERIODS.find((p) => p.value === period)?.label || "";

  return (
    <s-page heading="Upsell no carrinho" inlineSize="large">
      <s-button slot="primary-action" variant="primary" href="/app/upsell/new">
        Criar campanha
      </s-button>
      <s-button
        slot="secondary-actions"
        icon="refresh"
        onClick={() => run("resync")}
        loading={busy === "resync" || undefined}
        disabled={Boolean(busy) || campaigns.length === 0 || undefined}
      >
        Atualizar produtos das campanhas
      </s-button>

      <s-stack gap="base">
        {loadError && (
          <s-banner tone="critical" heading="Não foi possível carregar as campanhas">
            {loadError}
          </s-banner>
        )}
        {actionData?.error && (
          <s-banner tone="critical" heading="Algo deu errado">
            {actionData.error}
          </s-banner>
        )}
        {actionData?.warnings?.length > 0 && (
          <s-banner tone="warning" heading="Atenção">
            <s-stack gap="small-200">
              {actionData.warnings.map((w) => (
                <s-paragraph key={w}>{w}</s-paragraph>
              ))}
            </s-stack>
          </s-banner>
        )}
        {statsError && (
          <s-banner tone="warning" heading="Vendas indisponíveis">
            {statsError}
          </s-banner>
        )}

        <s-section padding="base">
          <s-grid gridTemplateColumns="1fr auto" gap="base" alignItems="center">
            <s-stack gap="small-300">
              <s-heading>Resultados do upsell</s-heading>
              <s-text color="subdued">
                Pedidos com produtos adicionados pela seção de upsell (minicart e página do carrinho). {periodLabel}.
              </s-text>
            </s-stack>
            <s-select
              label="Período"
              labelAccessibilityVisibility="exclusive"
              value={period}
              onChange={(e) => setSearchParams({ p: e.currentTarget.value })}
            >
              {PERIODS.map((p) => (
                <s-option key={p.value} value={p.value}>
                  {p.label}
                </s-option>
              ))}
            </s-select>
          </s-grid>
          <s-box paddingBlockStart="base">
            <s-grid gridTemplateColumns="repeat(auto-fit, minmax(180px, 1fr))" gap="base">
              <Metric label="Vendido via upsell" value={formatMoney(totals.net)} />
              <Metric label="Pedidos com upsell" value={totals.orders.toLocaleString("pt-BR")} />
              <Metric label="Unidades vendidas" value={totals.units.toLocaleString("pt-BR")} />
              <Metric label="Campanhas ativas" value={`${activeCount} de ${campaigns.length}`} />
            </s-grid>
          </s-box>
        </s-section>

        {campaigns.length === 0 && !loadError ? (
          <s-section accessibilityLabel="Nenhuma campanha">
            <s-grid gap="base" justifyItems="center" paddingBlock="large-400">
              <s-icon type="cart-up" size="base" />
              <s-grid justifyItems="center" maxInlineSize="460px" gap="base">
                <s-stack alignItems="center" gap="small-200">
                  <s-heading>Crie sua primeira campanha de upsell</s-heading>
                  <s-paragraph color="subdued">
                    Escolha os produtos oferecidos (por coleção, tag, metafield ou título), quando eles aparecem no
                    carrinho e o desconto. A seção aparece no minicart e na página do carrinho.
                  </s-paragraph>
                </s-stack>
                <s-button variant="primary" href="/app/upsell/new">
                  Criar campanha
                </s-button>
              </s-grid>
            </s-grid>
          </s-section>
        ) : (
          campaigns.length > 0 && (
            <s-section padding="none" accessibilityLabel="Campanhas">
              <s-table>
                <s-table-header-row>
                  <s-table-header listSlot="primary">Campanha</s-table-header>
                  <s-table-header listSlot="inline">Status</s-table-header>
                  <s-table-header listSlot="labeled">Onde aparece</s-table-header>
                  <s-table-header listSlot="labeled" format="numeric">Produtos</s-table-header>
                  <s-table-header listSlot="labeled">Desconto</s-table-header>
                  <s-table-header listSlot="labeled" format="numeric">Pedidos</s-table-header>
                  <s-table-header listSlot="labeled" format="numeric">Unidades</s-table-header>
                  <s-table-header listSlot="labeled" format="currency">Vendido</s-table-header>
                  <s-table-header>Ações</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {campaigns.map((c) => {
                    const s = stats[c.id];
                    const rowBusy = busyId === c.id ? busy : null;
                    return (
                      <s-table-row key={c.id} clickDelegate={`edit-${c.id}`}>
                        <s-table-cell>
                          <s-stack gap="small-300">
                            <s-link id={`edit-${c.id}`} href={`/app/upsell/${c.id}`}>
                              {c.name}
                            </s-link>
                            <s-text color="subdued">{sourceSummary(c.source)}</s-text>
                            <s-text color="subdued">{conditionSummary(c.conditions)}</s-text>
                          </s-stack>
                        </s-table-cell>
                        <s-table-cell>
                          {c.enabled ? <s-badge tone="success">Ativa</s-badge> : <s-badge tone="neutral">Pausada</s-badge>}
                        </s-table-cell>
                        <s-table-cell>
                          <s-stack direction="inline" gap="small-300">
                            {c.placements.minicart && <s-badge>Minicart</s-badge>}
                            {c.placements.cart && <s-badge>Carrinho</s-badge>}
                          </s-stack>
                        </s-table-cell>
                        <s-table-cell>
                          {c.resolved.products.length > 0 ? (
                            c.resolved.total
                          ) : (
                            <s-badge tone="warning">Nenhum</s-badge>
                          )}
                        </s-table-cell>
                        <s-table-cell>{discountSummary(c.discount)}</s-table-cell>
                        <s-table-cell>{(s?.orders || 0).toLocaleString("pt-BR")}</s-table-cell>
                        <s-table-cell>{(s?.units || 0).toLocaleString("pt-BR")}</s-table-cell>
                        <s-table-cell>{formatMoney(s?.netCents || 0)}</s-table-cell>
                        <s-table-cell>
                          <s-stack direction="inline" gap="small-200">
                            <s-button
                              variant="tertiary"
                              onClick={(e) => {
                                e.stopPropagation();
                                run("toggle", c.id);
                              }}
                              loading={rowBusy === "toggle" || undefined}
                              disabled={Boolean(busy) || undefined}
                            >
                              {c.enabled ? "Pausar" : "Ativar"}
                            </s-button>
                            <s-button
                              variant="tertiary"
                              icon="duplicate"
                              accessibilityLabel={`Duplicar ${c.name}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                run("duplicate", c.id);
                              }}
                              loading={rowBusy === "duplicate" || undefined}
                              disabled={Boolean(busy) || undefined}
                            />
                            <s-button
                              variant="tertiary"
                              tone="critical"
                              icon="delete"
                              accessibilityLabel={`Excluir ${c.name}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (window.confirm(`Excluir a campanha “${c.name}”? As vendas já registradas continuam no histórico.`)) run("delete", c.id);
                              }}
                              loading={rowBusy === "delete" || undefined}
                              disabled={Boolean(busy) || undefined}
                            />
                          </s-stack>
                        </s-table-cell>
                      </s-table-row>
                    );
                  })}
                </s-table-body>
              </s-table>
            </s-section>
          )
        )}

        <s-section heading="Como medir no Microsoft Clarity">
          <s-paragraph>
            Cada clique da seção de upsell envia um evento personalizado ao Clarity, com a campanha e o local (minicart
            ou carrinho). No Clarity, filtre gravações e mapas de calor por “Eventos personalizados”:
          </s-paragraph>
          <s-unordered-list>
            <s-list-item>
              <s-text type="strong">upsell_view</s-text> — a seção apareceu para o cliente
            </s-list-item>
            <s-list-item>
              <s-text type="strong">upsell_add</s-text> / <s-text type="strong">upsell_add_ok</s-text> — clicou em
              adicionar / o produto entrou no carrinho
            </s-list-item>
            <s-list-item>
              <s-text type="strong">upsell_product_click</s-text> — abriu a página do produto
            </s-list-item>
            <s-list-item>
              <s-text type="strong">upsell_variant_change</s-text>, <s-text type="strong">upsell_nav_prev</s-text>,{" "}
              <s-text type="strong">upsell_nav_next</s-text> — trocou a variação / navegou no carrossel
            </s-list-item>
          </s-unordered-list>
          <s-paragraph color="subdued">
            Cada evento também sai com o sufixo da campanha (ex.: upsell_add__oculos) e do local
            (upsell_add__minicart, upsell_add__cart), e as tags do Clarity “upsell_campanha” e “upsell_local”
            ficam preenchidas na sessão.
          </s-paragraph>
        </s-section>
      </s-stack>
    </s-page>
  );
}

function Metric({ label, value }) {
  return (
    <s-box padding="base" background="subdued" borderRadius="base">
      <s-stack gap="small-300">
        <s-text color="subdued">{label}</s-text>
        <s-heading>{value}</s-heading>
      </s-stack>
    </s-box>
  );
}
