// Upsell no carrinho — criar/editar campanha (`/app/upsell/new` ou `/app/upsell/<id>`).
//
// Salvar: resolve os produtos de upsell (fonte: produtos/coleções/tags/metafield/título),
// grava o metaobject da campanha e republica a vitrine (shop metafield brk_upsell.live) e o
// desconto (automatic discount "BRK Upsell") a partir de todas as campanhas.
//
// UI: Polaris web components 2.0 (<s-*>, carregados em app.jsx). Regras p/ React 18:
//   - nunca passar `false` em prop booleana (use `cond || undefined`);
//   - valores/eventos via `e.currentTarget.value|checked|values` (eventos nativos).

import { json, redirect } from "@remix-run/cloudflare";
import { useActionData, useLoaderData, useNavigation, useSubmit } from "@remix-run/react";
import { useAppBridge } from "@shopify/app-bridge-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { getShopify } from "../shopify.server";
import {
  MAX_RESOLVED,
  MAX_SHOWN,
  SORTS,
  SOURCE_TYPES,
  TITLE_OPS,
  claritySlug,
  discountSummary,
  emptyCampaign,
  formatMoney,
  newCampaignId,
  normalizeCampaign,
  validateCampaign,
} from "../upsell-shared";
import { getCampaign, listCampaigns, publishCampaigns, recentUpsellSales, resolveProducts, upsellStats, upsertCampaign } from "../upsell.server";

export const loader = async ({ request, params, context }) => {
  const { admin, session } = await getShopify(context.env).authenticate.admin(request);
  if (params.id === "new") {
    return json({ campaign: emptyCampaign(), isNew: true, stats: null, recent: [], statsError: null });
  }
  const campaign = await getCampaign(admin, params.id);
  if (!campaign) throw redirect("/app/upsell");
  const [stats, recent] = await Promise.all([
    upsellStats(context.env.BUNDLES_DB, session.shop, null),
    recentUpsellSales(context.env.BUNDLES_DB, session.shop, campaign.id, 10),
  ]);
  return json({ campaign, isNew: false, stats: stats.byCampaign[campaign.id] || null, statsError: stats.error || null, recent });
};

export const action = async ({ request, params, context }) => {
  const { admin } = await getShopify(context.env).authenticate.admin(request);
  const form = await request.formData();
  const intent = form.get("intent");
  let input;
  try {
    input = JSON.parse(String(form.get("campaign") || "{}"));
  } catch {
    return json({ errors: ["Dados da campanha inválidos."] });
  }
  const campaign = normalizeCampaign(input);

  if (intent === "preview") {
    try {
      return json({ preview: await resolveProducts(admin, campaign) });
    } catch (e) {
      return json({ errors: [`Não foi possível buscar os produtos: ${e?.message || e}`] });
    }
  }

  // save
  const errors = validateCampaign(campaign);
  if (errors.length) return json({ errors });

  const now = new Date().toISOString();
  const isNew = params.id === "new";
  const all = await listCampaigns(admin);
  const previous = isNew ? null : all.find((c) => c.id === params.id);
  campaign.id = isNew ? newCampaignId() : params.id;
  campaign.createdAt = previous?.createdAt || now;
  campaign.updatedAt = now;
  try {
    campaign.resolved = await resolveProducts(admin, campaign);
  } catch (e) {
    return json({ errors: [`Não foi possível buscar os produtos de upsell: ${e?.message || e}`] });
  }

  const userErrors = await upsertCampaign(admin, campaign);
  if (userErrors.length) return json({ errors: userErrors });

  const next = [...all.filter((c) => c.id !== campaign.id), campaign];
  const pub = await publishCampaigns(admin, next);
  const warnings = [...(pub.warnings || [])];
  if (!campaign.resolved.products.length) warnings.push("Nenhum produto ativo encontrado com esse filtro — a seção não aparece até existir algum.");
  if (pub.error) return json({ errors: [pub.error], warnings, saved: true, campaign });
  if (isNew) return redirect(`/app/upsell/${campaign.id}?created=1`);
  return json({ ok: true, warnings, campaign });
};

// Pré-visualizar e erro de validação não mudam nada no servidor: sem revalidar o loader.
export function shouldRevalidate({ formData, actionResult, defaultShouldRevalidate }) {
  if (formData?.get("intent") === "preview") return false;
  if (actionResult?.errors?.length && !actionResult?.saved) return false;
  return defaultShouldRevalidate;
}

// Valor do campo lido no momento do evento (o React aplica a atualização de estado depois,
// quando o evento já terminou e `currentTarget` virou null).
function snap(e) {
  const el = e.currentTarget || e.target || {};
  return { value: el.value ?? "", checked: Boolean(el.checked), values: Array.isArray(el.values) ? [...el.values] : [] };
}

export default function UpsellEdit() {
  const data = useLoaderData();
  const actionData = useActionData();
  const navigation = useNavigation();
  const submit = useSubmit();
  const shopify = useAppBridge();

  const [c, setC] = useState(data.campaign);
  const [dirty, setDirty] = useState(false);
  const [tagDraft, setTagDraft] = useState({ source: "", cond: "" });
  const [mfDraft, setMfDraft] = useState({ namespace: "", key: "", value: "" });

  // Trocou de campanha ou ela foi salva (updatedAt mudou): o servidor é a fonte da verdade.
  // NÃO depende do objeto `data.campaign`: toda revalidação (depois de pré-visualizar ou de
  // um erro ao salvar) devolve um objeto novo, e o formulário era apagado.
  const loadedKey = `${data.campaign.id}|${data.campaign.updatedAt || ""}`;
  useEffect(() => {
    setC(data.campaign);
    setDirty(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadedKey]);
  useEffect(() => {
    if (actionData?.campaign) {
      setC(actionData.campaign);
      setDirty(false);
    }
    if (actionData?.ok) shopify?.toast?.show("Campanha salva e publicada.");
  }, [actionData, shopify]);
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("created")) shopify?.toast?.show("Campanha criada e publicada.");
  }, [shopify]);

  const busy = navigation.state === "submitting" ? navigation.formData?.get("intent") : null;
  const preview = actionData?.preview || null;
  const shown = preview || c.resolved;

  const update = (fn) => {
    setC((prev) => {
      const next = structuredClone(prev);
      fn(next);
      return next;
    });
    setDirty(true);
  };
  const latest = useRef(c);
  latest.current = c;
  const send = (intent) => submit({ intent, campaign: JSON.stringify(latest.current) }, { method: "post" });

  const pick = async (type, current, apply) => {
    const selection = await shopify.resourcePicker({
      type,
      multiple: true,
      action: "select",
      filter: type === "product" ? { variants: false } : undefined,
      selectionIds: current.map((x) => ({ id: `gid://shopify/${type === "product" ? "Product" : "Collection"}/${x.id}` })),
    });
    if (!selection) return;
    update((n) => apply(n, selection.map((s) => ({ id: String(s.id).split("/").pop(), title: s.title, handle: s.handle }))));
  };

  const addTags = (field, raw) => {
    const tags = String(raw || "").split(",").map((t) => t.trim()).filter(Boolean);
    if (!tags.length) return;
    update((n) => {
      const list = field === "source" ? n.source.tags : n.conditions.tags;
      for (const t of tags) if (!list.some((x) => x.toLowerCase() === t.toLowerCase())) list.push(t);
    });
    setTagDraft((d) => ({ ...d, [field]: "" }));
  };

  const errors = actionData?.errors || [];
  const warnings = actionData?.warnings || [];
  const s = c.source;
  const k = c.conditions;
  const d = c.discount;
  const st = data.stats;

  const previewPrice = useMemo(() => {
    const base = 19990;
    if (d.type === "percent" && d.value > 0) return { base, final: Math.round(base * (1 - d.value / 100)) };
    if (d.type === "fixed" && d.value > 0) return { base, final: Math.max(0, base - Math.round(d.value * 100)) };
    return { base, final: base };
  }, [d.type, d.value]);

  return (
    <s-page heading={data.isNew ? "Nova campanha de upsell" : c.name || "Campanha"} inlineSize="large">
      <s-link slot="breadcrumb-actions" href="/app/upsell">
        Upsell no carrinho
      </s-link>
      <s-button
        slot="primary-action"
        variant="primary"
        onClick={() => send("save")}
        loading={busy === "save" || undefined}
        disabled={Boolean(busy) || undefined}
      >
        {data.isNew ? "Criar campanha" : "Salvar"}
      </s-button>
      <s-button slot="secondary-actions" href="/app/upsell">
        Voltar
      </s-button>

      <s-query-container>
      <s-grid gridTemplateColumns="@container (inline-size > 960px) 2fr 1fr, 1fr" gap="base" alignItems="start">
      <s-stack gap="base">
        {errors.length > 0 && (
          <s-banner tone="critical" heading={actionData?.saved ? "Salvo, mas a publicação falhou" : "Corrija para salvar"}>
            <s-stack gap="small-200">
              {errors.map((e) => (
                <s-paragraph key={e}>{e}</s-paragraph>
              ))}
            </s-stack>
          </s-banner>
        )}
        {warnings.length > 0 && (
          <s-banner tone="warning" heading="Atenção">
            <s-stack gap="small-200">
              {warnings.map((w) => (
                <s-paragraph key={w}>{w}</s-paragraph>
              ))}
            </s-stack>
          </s-banner>
        )}
        {dirty && !busy && (
          <s-banner tone="info">Há alterações não salvas. Clique em “{data.isNew ? "Criar campanha" : "Salvar"}” para publicar no tema e no checkout.</s-banner>
        )}

        {/* 1. Campanha */}
        <s-section heading="Campanha">
          <s-stack gap="base">
            <s-grid gridTemplateColumns="2fr 1fr" gap="base" alignItems="start">
              <s-text-field
                label="Nome interno"
                placeholder="Ex.: Óculos para quem compra camisa"
                value={c.name}
                onInput={(e) => { const t = snap(e); update((n) => (n.name = t.value)); }}
              />
              <s-number-field
                label="Prioridade"
                details="Maior aparece primeiro"
                value={String(c.priority)}
                step={1}
                onInput={(e) => { const t = snap(e); update((n) => (n.priority = Number(t.value) || 0)); }}
              />
            </s-grid>
            <s-switch
              label="Campanha ativa"
              details="Pausada, a seção não aparece e o desconto não é aplicado."
              checked={c.enabled || undefined}
              onChange={(e) => { const t = snap(e); update((n) => (n.enabled = t.checked)); }}
            />
          </s-stack>
        </s-section>

        {/* 2. Produtos do upsell */}
        <s-section heading="Produtos oferecidos">
          <s-stack gap="base">
            <s-paragraph color="subdued">
              Quais produtos aparecem na seção. A lista é calculada ao salvar (até {MAX_RESOLVED} produtos ativos); os
              que já estão no carrinho ou esgotados são escondidos automaticamente.
            </s-paragraph>
            <s-grid gridTemplateColumns="1fr 1fr" gap="base">
              <s-select label="Buscar produtos por" value={s.type} onChange={(e) => { const t = snap(e); update((n) => (n.source.type = t.value)); }}>
                {SOURCE_TYPES.map((t) => (
                  <s-option key={t.value} value={t.value}>
                    {t.label}
                  </s-option>
                ))}
              </s-select>
              <s-select label="Ordem dos produtos" value={s.sort} onChange={(e) => { const t = snap(e); update((n) => (n.source.sort = t.value)); }}>
                {SORTS.map((o) => (
                  <s-option key={o.value} value={o.value}>
                    {o.label}
                  </s-option>
                ))}
              </s-select>
            </s-grid>

            {s.type === "title" && (
              <s-grid gridTemplateColumns="1fr 2fr" gap="base">
                <s-select label="O título" value={s.title.op} onChange={(e) => { const t = snap(e); update((n) => (n.source.title.op = t.value)); }}>
                  {TITLE_OPS.map((o) => (
                    <s-option key={o.value} value={o.value}>
                      {o.label}
                    </s-option>
                  ))}
                </s-select>
                <s-text-field
                  label="Texto"
                  placeholder="Ex.: Óculos"
                  details="Sem diferença entre maiúsculas e acentos."
                  value={s.title.value}
                  onInput={(e) => { const t = snap(e); update((n) => (n.source.title.value = t.value)); }}
                />
              </s-grid>
            )}

            {s.type === "products" && (
              <RefPicker
                label="Produtos"
                empty="Nenhum produto escolhido."
                items={s.products}
                onPick={() => pick("product", s.products, (n, list) => (n.source.products = list))}
                onRemove={(id) => update((n) => (n.source.products = n.source.products.filter((x) => x.id !== id)))}
              />
            )}

            {s.type === "collections" && (
              <RefPicker
                label="Coleções"
                empty="Nenhuma coleção escolhida."
                items={s.collections}
                onPick={() => pick("collection", s.collections, (n, list) => (n.source.collections = list))}
                onRemove={(id) => update((n) => (n.source.collections = n.source.collections.filter((x) => x.id !== id)))}
              />
            )}

            {s.type === "tags" && (
              <TagInput
                label="Produtos com qualquer uma das tags"
                tags={s.tags}
                draft={tagDraft.source}
                onDraft={(v) => setTagDraft((x) => ({ ...x, source: v }))}
                onAdd={() => addTags("source", tagDraft.source)}
                onRemove={(t) => update((n) => (n.source.tags = n.source.tags.filter((x) => x !== t)))}
              />
            )}

            {s.type === "metafield" && (
              <s-grid gridTemplateColumns="1fr 1fr 1fr" gap="base">
                <s-text-field label="Namespace" placeholder="custom" value={s.metafield.namespace} onInput={(e) => { const t = snap(e); update((n) => (n.source.metafield.namespace = t.value)); }} />
                <s-text-field label="Chave" placeholder="categoria" value={s.metafield.key} onInput={(e) => { const t = snap(e); update((n) => (n.source.metafield.key = t.value)); }} />
                <s-text-field label="Valor" placeholder="Óculos" value={s.metafield.value} onInput={(e) => { const t = snap(e); update((n) => (n.source.metafield.value = t.value)); }} />
              </s-grid>
            )}

            <s-grid gridTemplateColumns="1fr auto" gap="base" alignItems="end">
              <s-number-field
                label="Quantos produtos mostrar na seção"
                min={1}
                max={MAX_SHOWN}
                step={1}
                value={String(c.maxShown)}
                onInput={(e) => { const t = snap(e); update((n) => (n.maxShown = Number(t.value) || 1)); }}
              />
              <s-button icon="view" onClick={() => send("preview")} loading={busy === "preview" || undefined} disabled={Boolean(busy) || undefined}>
                Pré-visualizar produtos
              </s-button>
            </s-grid>

            <ResolvedList resolved={shown} isPreview={Boolean(preview)} />
          </s-stack>
        </s-section>

        {/* 3. Quando mostrar */}
        <s-section heading="Quando mostrar">
          <s-stack gap="base">
            <s-paragraph color="subdued">
              A seção aparece quando o carrinho tem pelo menos um produto que atende a <s-text type="strong">qualquer</s-text>{" "}
              uma das condições abaixo. No checkout o desconto só vale nessa mesma situação.
            </s-paragraph>
            <s-checkbox
              label="Qualquer produto no carrinho"
              checked={k.always || undefined}
              onChange={(e) => { const t = snap(e); update((n) => (n.conditions.always = t.checked)); }}
            />
            {!k.always && (
              <s-stack gap="base">
                <RefPicker
                  label="Produtos de coleções específicas"
                  empty="Nenhuma coleção."
                  items={k.collections}
                  onPick={() => pick("collection", k.collections, (n, list) => (n.conditions.collections = list))}
                  onRemove={(id) => update((n) => (n.conditions.collections = n.conditions.collections.filter((x) => x.id !== id)))}
                />
                <s-divider />
                <TagInput
                  label="Produtos com tags específicas"
                  tags={k.tags}
                  draft={tagDraft.cond}
                  onDraft={(v) => setTagDraft((x) => ({ ...x, cond: v }))}
                  onAdd={() => addTags("cond", tagDraft.cond)}
                  onRemove={(t) => update((n) => (n.conditions.tags = n.conditions.tags.filter((x) => x !== t)))}
                />
                <s-divider />
                <s-stack gap="small">
                  <s-text type="strong">Produtos com metafields específicos</s-text>
                  {k.metafields.length > 0 && (
                    <s-stack direction="inline" gap="small-200">
                      {k.metafields.map((m, i) => (
                        <s-clickable-chip
                          key={`${m.namespace}.${m.key}.${m.value}.${i}`}
                          accessibilityLabel={`Remover ${m.namespace}.${m.key}`}
                          onClick={() => update((n) => n.conditions.metafields.splice(i, 1))}
                        >
                          {`${m.namespace}.${m.key}${m.value ? ` = ${m.value}` : " (qualquer valor)"}  ✕`}
                        </s-clickable-chip>
                      ))}
                    </s-stack>
                  )}
                  <s-grid gridTemplateColumns="1fr 1fr 1fr auto" gap="small" alignItems="end">
                    <s-text-field label="Namespace" placeholder="custom" value={mfDraft.namespace} onInput={(e) => { const t = snap(e); setMfDraft((x) => ({ ...x, namespace: t.value })); }} />
                    <s-text-field label="Chave" placeholder="tipo" value={mfDraft.key} onInput={(e) => { const t = snap(e); setMfDraft((x) => ({ ...x, key: t.value })); }} />
                    <s-text-field label="Valor (opcional)" placeholder="Camisa" value={mfDraft.value} onInput={(e) => { const t = snap(e); setMfDraft((x) => ({ ...x, value: t.value })); }} />
                    <s-button
                      disabled={!mfDraft.namespace.trim() || !mfDraft.key.trim() || undefined}
                      onClick={() => {
                        update((n) => n.conditions.metafields.push({ namespace: mfDraft.namespace.trim(), key: mfDraft.key.trim(), value: mfDraft.value.trim() }));
                        setMfDraft({ namespace: "", key: "", value: "" });
                      }}
                    >
                      Adicionar
                    </s-button>
                  </s-grid>
                  <s-text color="subdued">Sem valor: basta o produto ter o metafield preenchido. Listas casam por item.</s-text>
                </s-stack>
                <s-divider />
                <RefPicker
                  label="Produtos específicos"
                  empty="Nenhum produto."
                  items={k.products}
                  onPick={() => pick("product", k.products, (n, list) => (n.conditions.products = list))}
                  onRemove={(id) => update((n) => (n.conditions.products = n.conditions.products.filter((x) => x.id !== id)))}
                />
              </s-stack>
            )}
          </s-stack>
        </s-section>

        {/* 4. Desconto */}
        <s-section heading="Desconto nos produtos do upsell">
          <s-stack gap="base">
            <s-choice-list
              label="Tipo de desconto"
              name="discountType"
              labelAccessibilityVisibility="exclusive"
              values={[d.type]}
              onChange={(e) => { const t = snap(e); update((n) => (n.discount.type = t.values?.[0] || "none")); }}
            >
              <s-choice value="percent" selected={d.type === "percent" || undefined}>
                Porcentagem
              </s-choice>
              <s-choice value="fixed" selected={d.type === "fixed" || undefined}>
                Valor fixo (R$ por unidade)
              </s-choice>
              <s-choice value="none" selected={d.type === "none" || undefined}>
                Sem desconto (só sugestão)
              </s-choice>
            </s-choice-list>
            {d.type !== "none" && (
              <s-grid gridTemplateColumns="1fr 1fr 1fr" gap="base">
                <s-number-field
                  label={d.type === "percent" ? "Desconto (%)" : "Desconto (R$)"}
                  min={0}
                  max={d.type === "percent" ? 100 : undefined}
                  step={d.type === "percent" ? 1 : 0.01}
                  prefix={d.type === "fixed" ? "R$" : undefined}
                  suffix={d.type === "percent" ? "%" : undefined}
                  value={String(d.value)}
                  onInput={(e) => { const t = snap(e); update((n) => (n.discount.value = Number(String(t.value).replace(",", ".")) || 0)); }}
                />
                <s-text-field
                  label="Nome do desconto no checkout"
                  value={d.label}
                  onInput={(e) => { const t = snap(e); update((n) => (n.discount.label = t.value)); }}
                />
                <s-number-field
                  label="Unidades com desconto por produto"
                  details="0 = sem limite"
                  min={0}
                  step={1}
                  value={String(d.maxQty)}
                  onInput={(e) => { const t = snap(e); update((n) => (n.discount.maxQty = Math.max(0, Number(t.value) || 0))); }}
                />
              </s-grid>
            )}
          </s-stack>
        </s-section>

        {/* 5. Textos e exibição */}
        <s-section heading="Seção no carrinho">
          <s-stack gap="base">
            <s-grid gridTemplateColumns="1fr 1fr" gap="base">
              <s-text-field label="Título" value={c.title} maxLength={120} onInput={(e) => { const t = snap(e); update((n) => (n.title = t.value)); }} />
              <s-text-field label="Texto do botão" value={c.buttonText} maxLength={40} onInput={(e) => { const t = snap(e); update((n) => (n.buttonText = t.value)); }} />
            </s-grid>
            <s-text-area label="Descrição (curta)" rows={2} maxLength={240} value={c.description} onInput={(e) => { const t = snap(e); update((n) => (n.description = t.value)); }} />
            <s-stack direction="inline" gap="large">
              <s-checkbox label="Mostrar no minicart" checked={c.placements.minicart || undefined} onChange={(e) => { const t = snap(e); update((n) => (n.placements.minicart = t.checked)); }} />
              <s-checkbox label="Mostrar na página do carrinho" checked={c.placements.cart || undefined} onChange={(e) => { const t = snap(e); update((n) => (n.placements.cart = t.checked)); }} />
            </s-stack>
          </s-stack>
        </s-section>
      </s-stack>

      {/* Coluna lateral: prévia + resultados (o slot "aside" do s-page só existe em inlineSize="base") */}
      <s-stack gap="base">
      <s-section heading="Prévia">
        <s-box padding="base" border="base" borderRadius="large">
          <s-stack gap="small">
            <s-stack gap="small-400">
              <s-text type="strong">{c.title || "Título da seção"}</s-text>
              {c.description && <s-text color="subdued">{c.description}</s-text>}
            </s-stack>
            {(shown.products.length ? shown.products.slice(0, 2) : [{ id: "x", title: "Produto do upsell", image: "" }]).map((p) => (
              <s-grid key={p.id} gridTemplateColumns="auto 1fr auto" gap="small" alignItems="center">
                <s-thumbnail src={p.image || undefined} alt={p.title} size="small" />
                <s-stack gap="small-500">
                  <s-text>{p.title}</s-text>
                  <s-stack direction="inline" gap="small-300" alignItems="center">
                    {previewPrice.final !== previewPrice.base && (
                      <s-text color="subdued">
                        <s>{formatMoney(previewPrice.base)}</s>
                      </s-text>
                    )}
                    <s-text type="strong">{formatMoney(previewPrice.final)}</s-text>
                  </s-stack>
                </s-stack>
                <s-button variant="primary" size="slim">
                  {c.buttonText || "Adicionar"}
                </s-button>
              </s-grid>
            ))}
            <s-text color="subdued">{discountSummary(d)} · preço ilustrativo (R$ 199,90)</s-text>
          </s-stack>
        </s-box>
      </s-section>

      {!data.isNew && (
        <s-section heading="Resultados (todo o período)">
          {data.statsError ? (
            <s-text color="subdued">{data.statsError}</s-text>
          ) : (
            <s-stack gap="base">
              <s-grid gridTemplateColumns="1fr 1fr" gap="small">
                <MiniMetric label="Vendido" value={formatMoney(st?.netCents || 0)} />
                <MiniMetric label="Pedidos" value={(st?.orders || 0).toLocaleString("pt-BR")} />
                <MiniMetric label="Unidades" value={(st?.units || 0).toLocaleString("pt-BR")} />
                <MiniMetric label="Desconto dado" value={formatMoney(st?.discountCents || 0)} />
              </s-grid>
              {data.recent.length > 0 && (
                <s-stack gap="small-200">
                  <s-text type="strong">Últimos pedidos</s-text>
                  {data.recent.map((r) => (
                    <s-grid key={`${r.order_id}-${r.variant_id}`} gridTemplateColumns="1fr auto" gap="small">
                      <s-link href={`shopify://admin/orders/${r.order_id}`} target="_blank">
                        {r.order_name || `#${r.order_id}`}
                      </s-link>
                      <s-text>{`${r.quantity} un · ${formatMoney(r.net_cents)}`}</s-text>
                    </s-grid>
                  ))}
                </s-stack>
              )}
            </s-stack>
          )}
        </s-section>
      )}

      <s-section heading="Como funciona">
        <s-unordered-list>
          <s-list-item>O produto entra no carrinho marcado com a campanha; o desconto é aplicado no checkout.</s-list-item>
          <s-list-item>Se o cliente tirar o produto que disparou a campanha, o desconto deixa de valer.</s-list-item>
          <s-list-item>Mais de uma campanha para o mesmo carrinho: aparece a de maior prioridade.</s-list-item>
          <s-list-item>Produtos novos que entram no filtro aparecem ao salvar ou em “Atualizar produtos das campanhas”.</s-list-item>
        </s-unordered-list>
        {c.name && (
          <s-box paddingBlockStart="small">
            <s-text color="subdued">
              No Clarity, os eventos desta campanha terminam em{" "}
              <s-text type="strong">{`__${claritySlug(c.name)}`}</s-text> (ex.: {`upsell_add__${claritySlug(c.name)}`}).
            </s-text>
          </s-box>
        )}
      </s-section>
      </s-stack>
      </s-grid>
      </s-query-container>
    </s-page>
  );
}

function RefPicker({ label, empty, items, onPick, onRemove }) {
  return (
    <s-stack gap="small">
      <s-grid gridTemplateColumns="1fr auto" gap="small" alignItems="center">
        <s-text type="strong">{label}</s-text>
        <s-button icon="search" onClick={onPick}>
          {items.length ? "Alterar" : "Escolher"}
        </s-button>
      </s-grid>
      {items.length ? (
        <s-stack direction="inline" gap="small-200">
          {items.map((x) => (
            <s-clickable-chip key={x.id} accessibilityLabel={`Remover ${x.title || x.id}`} onClick={() => onRemove(x.id)}>
              {`${x.title || x.id}  ✕`}
            </s-clickable-chip>
          ))}
        </s-stack>
      ) : (
        <s-text color="subdued">{empty}</s-text>
      )}
    </s-stack>
  );
}

function TagInput({ label, tags, draft, onDraft, onAdd, onRemove }) {
  return (
    <s-stack gap="small">
      <s-text type="strong">{label}</s-text>
      <s-grid gridTemplateColumns="1fr auto" gap="small" alignItems="end">
        <s-text-field
          label="Tags"
          labelAccessibilityVisibility="exclusive"
          placeholder="Digite e tecle Enter (separe várias por vírgula)"
          value={draft}
          onInput={(e) => onDraft(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              onAdd();
            }
          }}
        />
        <s-button onClick={onAdd} disabled={!draft.trim() || undefined}>
          Adicionar
        </s-button>
      </s-grid>
      {tags.length > 0 && (
        <s-stack direction="inline" gap="small-200">
          {tags.map((t) => (
            <s-clickable-chip key={t} accessibilityLabel={`Remover ${t}`} onClick={() => onRemove(t)}>
              {`${t}  ✕`}
            </s-clickable-chip>
          ))}
        </s-stack>
      )}
    </s-stack>
  );
}

function ResolvedList({ resolved, isPreview }) {
  const products = resolved?.products || [];
  if (!resolved?.at && !isPreview) {
    return <s-text color="subdued">Os produtos aparecem aqui depois de salvar ou pré-visualizar.</s-text>;
  }
  return (
    <s-box padding="base" background="subdued" borderRadius="base">
      <s-stack gap="small">
        <s-text type="strong">
          {isPreview ? "Pré-visualização: " : ""}
          {resolved.total === 0
            ? "nenhum produto ativo encontrado"
            : `${resolved.total} produto(s) encontrado(s)${resolved.total > products.length ? ` — os ${products.length} primeiros entram na seção` : ""}`}
        </s-text>
        {products.length > 0 && (
          <s-grid gridTemplateColumns="repeat(auto-fill, minmax(220px, 1fr))" gap="small">
            {products.map((p) => (
              <s-grid key={p.id} gridTemplateColumns="auto 1fr" gap="small-200" alignItems="center">
                <s-thumbnail src={p.image || undefined} alt={p.title} size="small" />
                <s-text>{p.title}</s-text>
              </s-grid>
            ))}
          </s-grid>
        )}
        {isPreview && <s-text color="subdued">Ainda não salvo. Salve para publicar esta lista.</s-text>}
      </s-stack>
    </s-box>
  );
}

function MiniMetric({ label, value }) {
  return (
    <s-box padding="small" background="subdued" borderRadius="base">
      <s-stack gap="small-500">
        <s-text color="subdued">{label}</s-text>
        <s-text type="strong">{value}</s-text>
      </s-stack>
    </s-box>
  );
}
