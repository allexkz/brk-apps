// Envio dos pedidos personalizados ao ClickUp (sem React: o worker.js importa este módulo).
//
// Dois pontos de entrada:
//   1. sendOrdersToClickup — botões "Enviar para ClickUp" / "Forçar reenvio" da dashboard.
//   2. drainClickupQueue   — envio automático (Durable Object do worker.js), quando ligado.
//
// Contra tarefa duplicada: o pedido é reservado no D1 (perso_clickup) antes da criação da
// tarefa, e a tarefa criada é registrada no D1 antes da marcação do pedido na Shopify. Falha
// de resultado desconhecido vai para "review" (conferência), sem nova tentativa automática.

import { loadSellers, findSellerForTags, normalizeStr } from "./vendedores";
import { ORDER_FIELDS, buildOrderData, numericId } from "./personalizados.server";
import { CU_NS, CU_KEY, setOrderClickupMetafields } from "./personalizados-page.server";
import { getD1Store } from "./perso-store.server";

// ── ClickUp (board "FORMATAÇÃO 2026", grupo "entrada diária") ──
const CLICKUP_LIST_ID = "901306145937";
const CU_STATUS = "entrada diária";
const CU_FIELD_OS = "1f68f46f-4569-4e37-9958-aace1b9cfdf8"; // short_text
const CU_FIELD_MODALIDADE = "159c6b1f-4768-4dc6-b821-72093b760cc2"; // labels
const CU_OPT_ECOMMERCE = "53b618d5-b1f3-4eb9-b71d-0b8cbd941c1b";
const CU_FIELD_VARIACAO = "34f07de1-6e6c-43ec-8c6c-b8558e2a91e9"; // labels
const CU_OPT_VARIACAO = {
  Masculina: "90513c40-69cb-45e7-b0b7-a5c510e381c7",
  Feminina: "9d847e91-8473-4937-853c-ed766a405009",
  Infantil: "13b37142-1a07-48af-9199-ec7e51806045",
};
// Fields resolvidos por NOME (id não hardcoded — gerenciados no ClickUp).
const CU_FIELD_DATA_ENTRADA_NAME = "Data de Entrada"; // date — recebe o createdAt do pedido
const CU_FIELD_SANKHYA_NAME = "Nº Sankhya"; // number/texto — recebe o NUNOTA do Sankhya
const CU_FIELD_CANAL_NAME = "Canal"; // labels — recebe a loja (BRKAGRO/BRKFISHING/BRKMOTORS)
const CU_CANAL = "BRKFISHING"; // label do "Canal" desta loja
const CU_FIELD_VENDEDOR_NAME = "Vendedores E-commerce";

export const AUTO_EVAL_LIMIT = 15; // pedidos avaliados por ciclo (1 query na Shopify)
export const AUTO_CREATE_LIMIT = 8; // tarefas criadas por ciclo (limite de subrequests)
export const AUTO_GIVE_UP_DAYS = 7; // depois disso o pedido passa para envio manual
const CLAIM_STALE_MIN = 10; // reserva mais antiga que isso = processo interrompido
const MAX_WAIT_MIN = 60; // intervalo máximo entre avaliações do mesmo pedido

const minutesFrom = (ms, min) => new Date(ms + min * 60000).toISOString();
const staleIso = (nowMs) => minutesFrom(nowMs, -CLAIM_STALE_MIN);

// ── API do ClickUp ──

// Erro com `uncertain` = a tarefa pode ter sido criada (rede, 5xx, resposta sem id).
async function clickupCreateTask(token, payload) {
  const uncertain = (msg) => Object.assign(new Error(msg), { uncertain: true });
  let res;
  try {
    res = await fetch(`https://api.clickup.com/api/v2/list/${CLICKUP_LIST_ID}/task`, {
      method: "POST",
      headers: { Authorization: token, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    throw uncertain(`ClickUp sem resposta: ${e?.message || e}`);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body?.err || body?.error || `ClickUp HTTP ${res.status}`;
    throw res.status >= 500 ? uncertain(msg) : new Error(msg);
  }
  if (!body?.id) throw uncertain("ClickUp respondeu sem o id da tarefa.");
  return body; // { id, url, ... }
}

// Busca TODOS os custom fields da lista, indexados por nome normalizado. Os ids não
// são hardcoded porque os fields/options são gerenciados no ClickUp; casamos por nome.
async function clickupFields(token) {
  const res = await fetch(`https://api.clickup.com/api/v2/list/${CLICKUP_LIST_ID}/field`, {
    headers: { Authorization: token },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body?.err || body?.error || `ClickUp fields HTTP ${res.status}`);
  }
  const byName = {};
  for (const f of body?.fields || []) byName[normalizeStr(f.name)] = f;
  return byName;
}

// id da option (de um field do tipo labels/drop_down) pelo nome da option.
function clickupOptionId(field, optionName) {
  for (const o of field?.type_config?.options || []) {
    if (normalizeStr(o.name ?? o.label) === normalizeStr(optionName)) return o.id;
  }
  return null;
}

// Campos da lista usados na tarefa (uma leitura por lote). `problems`: o que falta na lista.
async function resolveFields(token) {
  let all = null;
  let error = null;
  try {
    all = await clickupFields(token);
  } catch (e) {
    error = e?.message || String(e);
  }
  const get = (name) => all?.[normalizeStr(name)] || null;
  const canal = get(CU_FIELD_CANAL_NAME);
  const f = {
    error,
    vendedor: get(CU_FIELD_VENDEDOR_NAME),
    dataEntrada: get(CU_FIELD_DATA_ENTRADA_NAME),
    sankhya: get(CU_FIELD_SANKHYA_NAME),
    canal,
    canalOptId: canal ? clickupOptionId(canal, CU_CANAL) : null,
    problems: [],
  };
  if (all && !f.sankhya) {
    f.problems.push(`Campo "${CU_FIELD_SANKHYA_NAME}" não existe no ClickUp — Nro Único não enviado. Crie o field na lista.`);
  }
  if (all && !canal) f.problems.push(`Field "${CU_FIELD_CANAL_NAME}" não existe no ClickUp.`);
  else if (canal && !f.canalOptId) {
    f.problems.push(`Canal "${CU_CANAL}" sem option no field "${CU_FIELD_CANAL_NAME}" do ClickUp.`);
  }
  return f;
}

// Monta a tarefa de um pedido. `problem`: vendedor que não pôde ser atribuído.
function buildTask(od, { nunota, seller, fields }) {
  const custom_fields = [
    { id: CU_FIELD_OS, value: `${od.legacyId}` },
    { id: CU_FIELD_MODALIDADE, value: [CU_OPT_ECOMMERCE] },
    { id: CU_FIELD_VARIACAO, value: od.variacao.map((v) => CU_OPT_VARIACAO[v]).filter(Boolean) },
  ];
  if (fields.dataEntrada) {
    custom_fields.push({ id: fields.dataEntrada.id, value: new Date(od.createdAt).getTime() });
  }
  if (fields.sankhya && nunota != null) {
    custom_fields.push({ id: fields.sankhya.id, value: fields.sankhya.type === "number" ? Number(nunota) : String(nunota) });
  }
  if (fields.canal && fields.canalOptId) {
    custom_fields.push({ id: fields.canal.id, value: [fields.canalOptId] });
  }

  let problem = null;
  if (seller) {
    const optId = fields.vendedor ? clickupOptionId(fields.vendedor, seller.name) : null;
    if (optId) custom_fields.push({ id: fields.vendedor.id, value: [optId] });
    else if (fields.vendedor) {
      problem = `vendedor "${seller.name}" sem option no campo "${CU_FIELD_VENDEDOR_NAME}" do ClickUp.`;
    } else {
      problem = `não foi possível ler o campo de vendedor no ClickUp (${fields.error || "campo não encontrado"}).`;
    }
  }

  // Descrição: com atributos estruturados usa os blocos; só o vendedor no jeito ANTIGO
  // (personalização na nota, sem atributos) usa a nota.
  const description =
    !od.hasAttributes && seller
      ? od.note.trim() || od.description || "(pedido de vendedor sem nota)"
      : od.description;

  return {
    payload: { name: `Pedido ${nunota ?? od.name}`, status: CU_STATUS, description, custom_fields },
    problem,
  };
}

const NODES_QUERY = `query ($ids: [ID!]!) {
  shop { primaryDomain { url } }
  nodes(ids: $ids) { ... on Order { ${ORDER_FIELDS} cancelledAt clickup: metafield(namespace: "${CU_NS}", key: "${CU_KEY}") { value } } }
}`;

async function fetchOrders(admin, ids) {
  const res = await admin.graphql(NODES_QUERY, { variables: { ids } });
  const data = await res.json();
  if (!data?.data?.shop) throw new Error(data?.errors?.map((e) => e.message).join(", ") || "Shopify sem resposta.");
  return {
    shopDomain: data.data.shop.primaryDomain.url,
    nodes: (data.data.nodes || []).filter((n) => n?.id),
  };
}

const taskInfo = (task, od) => ({ taskId: task.id, url: task.url, name: od.name, sentAt: new Date().toISOString() });

// ── Envio manual (dashboard) ──

// ids: GIDs dos pedidos. nunotas: { legacyId: nº }. store: d1Store ou null (sem D1, sem reserva).
// Retorna { created, skipped, skippedExpired, errors, sent: [{ orderGid, info }] }.
export async function sendOrdersToClickup({ admin, token, store, ids, loadNunotas, force = false, isSentLegacy = () => false }) {
  const { sellers } = await loadSellers(admin);
  const { shopDomain, nodes } = await fetchOrders(admin, ids);
  const errors = [];
  const nunotas = await loadNunotas(
    nodes.map((n) => n.legacyResourceId || numericId(n.id)).filter(Boolean),
    errors
  );
  const fields = await resolveFields(token);
  errors.push(...fields.problems);

  let created = 0;
  let skipped = 0;
  let skippedExpired = 0;
  const sent = [];

  const targets = [];
  for (const node of nodes) {
    const od = buildOrderData(node, shopDomain);
    // Pedido expirado (pagamento não concluído) nunca vira tarefa no ClickUp —
    // vale inclusive para "Forçar reenvio". Pode continuar indo ao Sankhya.
    if (od.expired) { skippedExpired++; continue; }
    if (!force && (Boolean(node.clickup?.value) || isSentLegacy(od.id))) { skipped++; continue; }
    if (od.rawPersoCount === 0) { skipped++; continue; }
    targets.push(od);
  }

  const targetIds = targets.map((od) => String(od.legacyId));
  const claimed = store ? await store.claimClickup(targetIds, { staleIso: staleIso(Date.now()), force }) : new Set(targetIds);
  const notClaimed = targetIds.filter((id) => !claimed.has(id));
  const states = store && notClaimed.length ? await store.getClickupStates(notClaimed) : {};

  for (const od of targets) {
    const id = String(od.legacyId);
    if (!claimed.has(id)) {
      const st = states[id];
      if (st?.state === "created" && st.task) {
        // Tarefa já existe; só faltou marcar o pedido.
        sent.push({ orderGid: od.id, info: st.task });
      } else {
        errors.push(`${od.name}: envio já em andamento ou recém-concluído. Atualize a página.`);
      }
      skipped++;
      continue;
    }
    const seller = findSellerForTags(od.tags, sellers);
    const { payload, problem } = buildTask(od, { nunota: nunotas[id] ?? null, seller, fields });
    if (problem) errors.push(`${od.name}: ${problem}`);
    try {
      const info = taskInfo(await clickupCreateTask(token, payload), od);
      created++;
      sent.push({ orderGid: od.id, info });
      if (store) {
        await store
          .setClickup(id, { state: "created", task: info, nextTryAt: minutesFrom(Date.now(), 5) })
          .catch((e) => errors.push(`${od.name}: tarefa criada, registro no banco falhou (${e?.message || e}).`));
      }
    } catch (e) {
      const reason = e?.message || String(e);
      errors.push(`${od.name}: ${reason}${e?.uncertain ? " Confira no ClickUp antes de reenviar." : ""}`);
      if (store) {
        await store.setClickup(id, { state: e?.uncertain ? "review" : "blocked", reason }).catch(() => {});
      }
    }
  }

  if (sent.length) {
    // Marcação no pedido (fonte da dashboard: abas Pendentes/Enviados). Se falhar, as linhas
    // ficam em "created" e o ciclo do worker repete só a marcação.
    let mf;
    try {
      mf = await setOrderClickupMetafields(admin, sent);
    } catch (e) {
      mf = { errors: [e?.message || String(e)] };
    }
    if (mf.errors.length) errors.push(`Marcação no pedido: ${mf.errors.join(", ")}`);
    else if (store) {
      await store
        .finishClickup(sent.map((s) => numericId(s.orderGid)))
        .catch((e) => console.error("[clickup finish]", e?.message || e));
    }
  }

  return { created, skipped, skippedExpired, errors, sent };
}

// ── Envio automático ──

// Comparação entre o que foi gravado no Sankhya e o que está no pedido, sem depender da ordem.
const persoKey = (list) =>
  JSON.stringify(
    (list || [])
      .map((p) => [p.sku, p.tipo, p.nome, p.local, p.posicao].map((v) => String(v ?? "").trim()).join("\u0001"))
      .sort()
  );

const UNPAID = new Set(["PENDING", "AUTHORIZED", "PARTIALLY_PAID"]);

// Regra da linha "toda OK". Retorna { to: "send"|"done"|"wait"|"blocked"|"skipped", reason }.
export function evaluateAuto({ node, od, job }) {
  if (node.clickup?.value) return { to: "done" };
  if (node.cancelledAt) return { to: "skipped", reason: "Pedido cancelado." };
  const fin = od.financialStatus;
  if (od.expired || fin === "VOIDED" || fin === "REFUNDED") {
    return { to: "skipped", reason: `Pagamento não válido (${fin}).` };
  }
  if (!job || job.status === "done") return { to: "blocked", reason: "Pedido concluído manualmente." };
  if (job.status === "pending") return { to: "wait", reason: "Aguardando gravação no Sankhya." };
  if (job.status !== "sent") return { to: "blocked", reason: "Personalização não gravada no Sankhya." };
  if (job.nunota == null) return { to: "wait", reason: "Sem Nº Sankhya." };
  if (!od.persoCount || od.rawPersoCount !== od.persoCount) {
    return { to: "blocked", reason: "Há personalização sem os atributos do modal." };
  }
  if (od.personalizations.some((p) => !String(p.sku || "").trim())) {
    return { to: "blocked", reason: "Há personalização sem produto vinculado." };
  }
  if (persoKey(od.personalizations) !== persoKey(job.personalizations)) {
    return { to: "blocked", reason: "A personalização do pedido difere da gravada no Sankhya." };
  }
  if (UNPAID.has(fin)) return { to: "wait", reason: "Aguardando confirmação do pagamento." };
  if (fin !== "PAID") return { to: "blocked", reason: `Situação do pagamento exige conferência (${fin || "desconhecida"}).` };
  return { to: "send" };
}

// Um ciclo do envio automático. `getAdmin` só é chamado se houver trabalho.
// Retorna { created, evaluated, errors, more }.
export async function drainClickupQueue(env, kv, shop, getAdmin) {
  const out = { created: 0, evaluated: 0, errors: [], more: false };
  const store = await getD1Store(env, kv, shop);
  if (!store) return out;

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const auto = await store.getClickupAuto();
  // Reserva interrompida: não se sabe se a tarefa foi criada.
  await store.expireClickupClaims(staleIso(nowMs), "Envio interrompido: confira no ClickUp se a tarefa existe antes de reenviar.");
  // Desligado: só conclui a marcação de tarefas que já existem.
  const queue = await store.getClickupQueue(nowIso, AUTO_EVAL_LIMIT, auto.on);
  const ids = Object.keys(queue);
  if (!ids.length) return out;
  out.evaluated = ids.length;

  const retry = (id, reason, { state = "queued", from = null } = {}) => {
    const row = queue[id];
    if (state === "queued" && nowMs - Date.parse(row.queuedAt) >= AUTO_GIVE_UP_DAYS * 86400000) {
      return store.setClickup(id, { state: "blocked", reason: `Sem envio automático após ${AUTO_GIVE_UP_DAYS} dias. Último motivo: ${reason}`, from });
    }
    const attempts = row.attempts + 1;
    const wait = Math.min(15 * 2 ** Math.min(attempts - 1, 4), MAX_WAIT_MIN);
    return store.setClickup(id, { state, reason, attempts, nextTryAt: minutesFrom(nowMs, wait), task: row.task, from });
  };

  const mark = async (id, orderGid, info) => {
    let error = null;
    try {
      const mf = await setOrderClickupMetafields(admin, [{ orderGid, info }]);
      error = mf.errors.join(", ") || null;
    } catch (e) {
      error = e?.message || String(e);
    }
    if (!error) return store.finishClickup([id]);
    out.errors.push(`${info.name || id}: marcação no pedido: ${error}`);
    queue[id] = { ...queue[id], task: info };
    return retry(id, `Tarefa criada; marcação no pedido falhou: ${error}`, { state: "created" });
  };

  const admin = await getAdmin();

  for (const id of ids.filter((x) => queue[x].state === "created")) {
    await mark(id, `gid://shopify/Order/${id}`, queue[id].task || {});
  }

  const queued = ids.filter((id) => queue[id].state === "queued");
  if (queued.length) {
    const [{ sellers }, { shopDomain, nodes }, jobs] = await Promise.all([
      loadSellers(admin),
      fetchOrders(admin, queued.map((id) => `gid://shopify/Order/${id}`)),
      store.getJobs(queued),
    ]);
    const byId = new Map(nodes.map((n) => [String(n.legacyResourceId || numericId(n.id)), n]));

    const ready = [];
    for (const id of queued) {
      const node = byId.get(id);
      if (!node) {
        await store.setClickup(id, { state: "blocked", reason: "Pedido não encontrado na Shopify.", from: "queued" });
        continue;
      }
      const od = buildOrderData(node, shopDomain);
      const r = evaluateAuto({ node, od, job: jobs[id] });
      if (r.to === "send") ready.push({ id, od });
      else if (r.to === "wait") await retry(id, r.reason, { from: "queued" });
      else await store.setClickup(id, { state: r.to, reason: r.reason || null, from: "queued" });
    }

    const batch = ready.slice(0, AUTO_CREATE_LIMIT);
    out.more = ready.length > batch.length || ids.length >= AUTO_EVAL_LIMIT;
    if (batch.length) {
      const token = env.CLICKUP_TOKEN;
      const fields = token ? await resolveFields(token) : { error: "CLICKUP_TOKEN não configurado no worker.", problems: [] };
      const general = fields.error || fields.problems.join(" ") || null;
      if (general) out.errors.push(general);
      for (const { id, od } of batch) {
        if (general) { await retry(id, general, { from: "queued" }); continue; }
        const { payload, problem } = buildTask(od, {
          nunota: jobs[id].nunota,
          seller: findSellerForTags(od.tags, sellers),
          fields,
        });
        if (problem) {
          out.errors.push(`${od.name}: ${problem}`);
          await retry(id, problem, { from: "queued" });
          continue;
        }
        // Falso = o envio manual pegou o pedido, ou o automático foi desligado neste intervalo.
        if (!(await store.claimClickupQueued(id))) continue;
        let info;
        try {
          info = taskInfo(await clickupCreateTask(token, payload), od);
        } catch (e) {
          const reason = e?.message || String(e);
          out.errors.push(`${od.name}: ${reason}`);
          if (e?.uncertain) {
            await store.setClickup(id, { state: "review", reason: `${reason} Confira no ClickUp se a tarefa existe antes de reenviar.` });
          } else {
            await retry(id, reason);
          }
          continue;
        }
        out.created++;
        await store.setClickup(id, { state: "created", task: info, nextTryAt: minutesFrom(nowMs, 5) });
        await mark(id, od.id, info);
      }
    }
  }
  return out;
}
