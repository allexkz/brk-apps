// Importação de BRK Bundles por planilha (.csv ou .xlsx).
//
// Uma linha = um bundle com um grupo de add-ons. Linhas com o mesmo `id` (ou, sem id,
// o mesmo `nome`) viram UM bundle: os campos do bundle vêm da 1ª linha que os preencher
// e cada linha acrescenta seus add-ons (cada uma com o próprio desconto).
//
// Add-ons e produtos da segmentação/exclusão são informados por SKU de variante,
// separados por vírgula ("C0492GG, C0492BLPP"). SKUs do mesmo produto viram um add-on
// só, oferecendo apenas aquelas variantes. Na segmentação, o SKU escolhe o produto
// inteiro (o bundle vale por produto).
//
// Com `id` de um bundle existente a linha ATUALIZA esse bundle: célula vazia mantém o
// valor atual (segmentação, exclusões e add-ons só mudam se alguma coluna deles vier
// preenchida). Sem `id`, cria um bundle novo com os padrões do editor.
//
// Sem imports e sem APIs do servidor: roda no navegador (leitura do arquivo) e na rota
// (montagem dos bundles). Testes: scripts/bundles-import.test.mjs.

export const MAX_IMPORT_ROWS = 500;

// Colunas aceitas, na ordem do modelo. `ex1`/`ex2` = linhas de exemplo do modelo.
export const IMPORT_COLUMNS = [
  { key: "id", help: "Vazio = criar. Id de um bundle existente (coluna id do Exportar CSV) = atualizar." },
  { key: "nome", help: "Obrigatório. Linhas com o mesmo nome (sem id) formam um bundle só.", ex1: "Camisa + Bandana", ex2: "Camisa + Bandana" },
  { key: "ativo", help: "sim/não (padrão: sim).", ex1: "sim" },
  { key: "exibicao", help: "inline ou popup (padrão: inline).", ex1: "inline" },
  { key: "titulo", help: "Título do bloco (padrão: Leve também).", ex1: "Leve também" },
  { key: "subtitulo", help: "Subtítulo do bloco." },
  { key: "prioridade", help: "Número; maior aparece primeiro (padrão: 0).", ex1: "0" },
  { key: "exclusivo", help: "sim/não (padrão: não).", ex1: "não" },
  { key: "isencao_fiscal", help: "sim/não (padrão: não)." },
  { key: "mostrar_desconto_addon", help: "sim/não: mostra o desconto no add-on no carrinho (só com isenção)." },
  { key: "limite_por_produto", help: "sim/não: o máx. com desconto vale por unidade do produto do bundle." },
  { key: "max_escolhas", help: "Quantos add-ons o cliente pode marcar (0 = sem limite)." },
  { key: "esconder_preco", help: "sim/não: esconde preço dos add-ons na página de produto." },
  { key: "tags_pedido", help: "Tags do pedido, separadas por vírgula." },
  { key: "segmentacao", help: "produtos, collections, tags ou metafield. Vazio = deduz pela coluna preenchida.", ex1: "produtos" },
  { key: "segmentacao_skus", help: "SKUs de variantes; cada SKU traz o produto inteiro.", ex1: "C0492GG, C0492BLPP" },
  { key: "segmentacao_collections", help: "Handles das collections, separados por vírgula." },
  { key: "segmentacao_tags", help: "Tags de produto, separadas por vírgula." },
  { key: "segmentacao_metafield", help: "namespace.key=valor (ex.: custom.linha=agro)." },
  { key: "excluir_skus", help: "SKUs de produtos fora do bundle." },
  { key: "excluir_collections", help: "Handles de collections fora do bundle." },
  { key: "excluir_tags", help: "Tags de produtos fora do bundle." },
  { key: "addon_skus", help: "Obrigatório em bundle novo. SKUs dos add-ons, separados por vírgula.", ex1: "B0101UN", ex2: "M0200P, M0200M" },
  { key: "addon_modo", help: "brinde, porcentagem ou valor (padrão: brinde).", ex1: "brinde", ex2: "porcentagem" },
  { key: "addon_valor", help: "Desconto: % ou R$ (obrigatório em porcentagem/valor).", ex2: "15" },
  { key: "addon_label", help: "Texto do desconto; aceita {{brk_discount_percentage}} / {{brk_discount_flat}}.", ex1: "BRINDE", ex2: "{{brk_discount_percentage}}% OFF" },
  { key: "addon_max_qtd", help: "Máx. com desconto (0 = sem limite; padrão: 1).", ex1: "1", ex2: "1" },
  { key: "addon_pre_selecionado", help: "sim/não (padrão: sim).", ex1: "sim", ex2: "não" },
];

const KNOWN = new Set(IMPORT_COLUMNS.map((c) => c.key));
const BUNDLE_KEYS = ["ativo", "exibicao", "titulo", "subtitulo", "prioridade", "exclusivo", "isencao_fiscal", "mostrar_desconto_addon", "limite_por_produto", "max_escolhas", "esconder_preco", "tags_pedido"];
const TARGET_KEYS = ["segmentacao", "segmentacao_skus", "segmentacao_collections", "segmentacao_tags", "segmentacao_metafield"];
const EXCLUDE_KEYS = ["excluir_skus", "excluir_collections", "excluir_tags"];
const ADDON_KEYS = ["addon_skus", "addon_modo", "addon_valor", "addon_label", "addon_max_qtd", "addon_pre_selecionado"];

// ── Leitura do arquivo ──────────────────────────────────────────────────────

// "Segmentação SKUs" → "segmentacao_skus"
export function normalizeHeader(h) {
  return String(h ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

// Bytes → texto: UTF-8 (com ou sem BOM); se não for UTF-8 válido, Windows-1252
// (o "CSV (separado por vírgulas)" do Excel em português).
export function decodeText(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(u8);
  } catch {
    text = new TextDecoder("windows-1252").decode(u8);
  }
  return text.replace(/^﻿/, "");
}

// CSV → linhas (arrays). Separador da 1ª linha: ";" (Excel em português), "," ou tab.
export function parseCSV(text) {
  const first = text.split(/\r?\n/, 1)[0] || "";
  const count = (ch) => first.split(ch).length - 1;
  const sep = [";", ",", "\t"].sort((a, b) => count(b) - count(a))[0];
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === sep) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// .xlsx (zip de XMLs) → linhas da 1ª aba. Só no navegador: DecompressionStream + DOMParser.
export async function readXlsx(buf) {
  const u8 = new Uint8Array(buf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Arquivo .xlsx inválido.");
  const entries = new Map();
  let p = dv.getUint32(eocd + 16, true);
  const total = dv.getUint16(eocd + 10, true);
  const utf8 = new TextDecoder();
  for (let n = 0; n < total && dv.getUint32(p, true) === 0x02014b50; n++) {
    const nameLen = dv.getUint16(p + 28, true);
    entries.set(utf8.decode(u8.subarray(p + 46, p + 46 + nameLen)), {
      method: dv.getUint16(p + 10, true),
      size: dv.getUint32(p + 20, true),
      offset: dv.getUint32(p + 42, true),
    });
    p += 46 + nameLen + dv.getUint16(p + 30, true) + dv.getUint16(p + 32, true);
  }
  const read = async (name) => {
    const e = entries.get(name);
    if (!e) return null;
    const start = e.offset + 30 + dv.getUint16(e.offset + 26, true) + dv.getUint16(e.offset + 28, true);
    const data = u8.subarray(start, start + e.size);
    if (e.method === 0) return utf8.decode(data);
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return utf8.decode(await new Response(stream).arrayBuffer());
  };
  const xml = (s) => new DOMParser().parseFromString(s, "application/xml");
  const all = (doc, tag) => Array.from(doc.getElementsByTagNameNS("*", tag));

  // 1ª aba do workbook → arquivo da planilha (via rels); fallback sheet1.xml.
  let sheetPath = "xl/worksheets/sheet1.xml";
  const wb = await read("xl/workbook.xml");
  const rels = await read("xl/_rels/workbook.xml.rels");
  if (wb && rels) {
    const sheet = all(xml(wb), "sheet")[0];
    const rid = sheet && (sheet.getAttribute("r:id") || sheet.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id"));
    const rel = all(xml(rels), "Relationship").find((r) => r.getAttribute("Id") === rid);
    if (rel) {
      const target = rel.getAttribute("Target");
      sheetPath = target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`;
    }
  }
  const sheetXml = await read(sheetPath);
  if (!sheetXml) throw new Error("Não achei a planilha dentro do .xlsx.");
  const sst = await read("xl/sharedStrings.xml");
  const shared = sst ? all(xml(sst), "si").map((si) => all(si, "t").map((t) => t.textContent).join("")) : [];

  const colIndex = (ref) => {
    let n = 0;
    for (const ch of String(ref).replace(/\d+$/, "")) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
  };
  const rows = [];
  for (const r of all(xml(sheetXml), "row")) {
    const idx = Number(r.getAttribute("r")) - 1;
    const row = [];
    let next = 0;
    for (const c of all(r, "c")) {
      const ref = c.getAttribute("r");
      const col = ref ? colIndex(ref) : next;
      next = col + 1;
      const t = c.getAttribute("t");
      const v = all(c, "v")[0]?.textContent ?? "";
      let value;
      if (t === "s") value = shared[Number(v)] ?? "";
      else if (t === "inlineStr") value = all(c, "t").map((x) => x.textContent).join("");
      else if (t === "b") value = v === "1" ? "sim" : "não";
      else value = v;
      row[col] = value;
    }
    rows[Number.isFinite(idx) && idx >= 0 ? idx : rows.length] = Array.from(row, (x) => x ?? "");
  }
  return Array.from(rows, (x) => x || []);
}

// Linhas (1ª = cabeçalho) → { records: [{ row, values }], unknown: [colunas ignoradas] }.
// `row` = número da linha na planilha (cabeçalho = 1). Linhas vazias são puladas.
export function rowsToRecords(rows) {
  const header = (rows[0] || []).map(normalizeHeader);
  const unknown = header.filter((h) => h && !KNOWN.has(h));
  const records = [];
  for (let i = 1; i < rows.length; i++) {
    const values = {};
    let any = false;
    header.forEach((h, k) => {
      if (!KNOWN.has(h)) return;
      const v = String(rows[i]?.[k] ?? "").trim();
      if (v) { values[h] = v; any = true; }
    });
    if (any) records.push({ row: i + 1, values });
  }
  return { header, records, unknown };
}

// Modelo para download: cabeçalho + 2 linhas de exemplo (um bundle com 2 grupos de
// add-ons). ";" e BOM: o Excel em português abre já separado em colunas e com acentos.
export function buildTemplateCSV() {
  const esc = (v) => {
    const s = String(v ?? "");
    return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [
    IMPORT_COLUMNS.map((c) => c.key),
    IMPORT_COLUMNS.map((c) => c.ex1 ?? ""),
    IMPORT_COLUMNS.map((c) => c.ex2 ?? ""),
  ];
  return "﻿" + lines.map((l) => l.map(esc).join(";")).join("\r\n");
}

// ── Interpretação das linhas ────────────────────────────────────────────────

export function splitList(v) {
  return [...new Set(String(v || "").split(/[,;\n]/).map((s) => s.trim()).filter(Boolean))];
}

function parseBool(v) {
  const s = normalizeHeader(v);
  if (["sim", "s", "yes", "y", "true", "1", "x", "verdadeiro"].includes(s)) return true;
  if (["nao", "n", "no", "false", "0", "falso"].includes(s)) return false;
  return undefined;
}

function parseNumber(v) {
  const s = String(v).trim().replace(/^r\$\s*/i, "").replace(/%$/, "").trim();
  // "1.234,56" / "10,5" / "10.5"
  const norm = /,\d*$/.test(s) ? s.replace(/\./g, "").replace(",", ".") : s;
  const n = Number(norm);
  return Number.isFinite(n) ? n : undefined;
}

const MODE_ALIASES = {
  brinde: "gift", gift: "gift", gratis: "gift",
  porcentagem: "percent", percentual: "percent", percent: "percent", pct: "percent",
  valor: "fixed", fixo: "fixed", valor_fixo: "fixed", fixed: "fixed", reais: "fixed", r: "fixed",
};
const DISPLAY_ALIASES = { inline: "inline", popup: "popup", pop_up: "popup" };
const TARGET_ALIASES = {
  produtos: "products", produto: "products", products: "products",
  collections: "collections", collection: "collections", colecoes: "collections", colecao: "collections",
  tags: "tags", tag: "tags",
  metafield: "metafield", metafields: "metafield",
};
const DEFAULT_LABEL = { gift: "BRINDE", percent: "{{brk_discount_percentage}}% OFF", fixed: "R$ {{brk_discount_flat}} OFF" };

// records + bundles atuais → grupos (um por bundle) já com os valores interpretados,
// erros por linha e o que precisa ser buscado na loja (SKUs e handles).
export function planImport(records, existing) {
  const errors = [];
  const warnings = [];
  const byId = new Map((existing || []).map((b) => [String(b.id), b]));
  const groups = new Map();
  const skus = new Set();
  const handles = new Set();
  const err = (row, msg) => errors.push({ row, message: msg });

  if (records.length > MAX_IMPORT_ROWS) {
    return { groups: [], errors: [{ row: null, message: `Máximo de ${MAX_IMPORT_ROWS} linhas por importação (a planilha tem ${records.length}).` }], warnings, skus: [], handles: [] };
  }

  for (const { row, values: v } of records) {
    const id = v.id || "";
    if (id && !byId.has(id)) { err(row, `id "${id}" não existe nesta loja. Deixe vazio para criar um bundle novo.`); continue; }
    const name = v.nome || (id ? byId.get(id).name : "");
    if (!name) { err(row, "Preencha o nome."); continue; }
    const key = id ? `id:${id}` : `nome:${normalizeHeader(name)}`;
    let g = groups.get(key);
    if (!g) {
      g = { key, id: id || null, name, rows: [], bundle: {}, targets: null, exclude: null, addonRows: [] };
      groups.set(key, g);
    }
    g.rows.push(row);

    // Campos do bundle: vale a 1ª linha que preencher.
    const setOnce = (field, value) => {
      if (value === undefined || field in g.bundle) return;
      g.bundle[field] = value;
    };
    const bool = (col, field) => {
      if (!(col in v)) return;
      const b = parseBool(v[col]);
      if (b === undefined) err(row, `${col}: use sim ou não (veio "${v[col]}").`);
      else setOnce(field, b);
    };
    const int = (col, field, min) => {
      if (!(col in v)) return;
      const n = parseNumber(v[col]);
      if (n === undefined || !Number.isInteger(n) || n < min) err(row, `${col}: número inteiro${min === 0 ? " ≥ 0" : ""} (veio "${v[col]}").`);
      else setOnce(field, n);
    };
    bool("ativo", "enabled");
    if ("exibicao" in v) {
      const d = DISPLAY_ALIASES[normalizeHeader(v.exibicao)];
      if (!d) err(row, `exibicao: use inline ou popup (veio "${v.exibicao}").`);
      else setOnce("display", d);
    }
    if ("titulo" in v) setOnce("title", v.titulo);
    if ("subtitulo" in v) setOnce("subtitle", v.subtitulo);
    int("prioridade", "priority", -Infinity);
    bool("exclusivo", "exclusive");
    bool("isencao_fiscal", "exemption");
    bool("mostrar_desconto_addon", "showAddonDiscount");
    bool("limite_por_produto", "limitPerTrigger");
    int("max_escolhas", "chooseMax", 0);
    bool("esconder_preco", "hidePrice");
    if ("tags_pedido" in v) setOnce("orderTags", splitList(v.tags_pedido));

    // Segmentação: 1ª linha que trouxer alguma coluna dela.
    if (!g.targets && TARGET_KEYS.some((k) => k in v)) {
      const filled = [
        ["products", "segmentacao_skus"],
        ["collections", "segmentacao_collections"],
        ["tags", "segmentacao_tags"],
        ["metafield", "segmentacao_metafield"],
      ].filter(([, col]) => col in v);
      let type = v.segmentacao ? TARGET_ALIASES[normalizeHeader(v.segmentacao)] : null;
      if (v.segmentacao && !type) err(row, `segmentacao: use produtos, collections, tags ou metafield (veio "${v.segmentacao}").`);
      else if (!type && filled.length !== 1) err(row, "Informe a coluna segmentacao (mais de uma coluna de segmentação preenchida).");
      else {
        type = type || filled[0][0];
        const t = { type, skus: [], collections: [], tags: [], metafield: null };
        if (type === "products") t.skus = splitList(v.segmentacao_skus);
        if (type === "collections") t.collections = splitList(v.segmentacao_collections);
        if (type === "tags") t.tags = splitList(v.segmentacao_tags);
        if (type === "metafield") {
          const m = String(v.segmentacao_metafield || "").match(/^\s*([^.=\s]+)\.([^=\s]+)\s*(?:=\s*(.*))?$/);
          if (!m) err(row, 'segmentacao_metafield: use namespace.key=valor (ex.: "custom.linha=agro").');
          else t.metafield = { namespace: m[1], key: m[2], value: (m[3] || "").trim() };
        }
        const empty = { products: !t.skus.length, collections: !t.collections.length, tags: !t.tags.length }[type];
        if (empty) err(row, `Segmentação "${v.segmentacao || type}" sem itens: preencha a coluna correspondente.`);
        t.skus.forEach((s) => skus.add(s));
        t.collections.forEach((h) => handles.add(h));
        g.targets = t;
        g.targetsRow = row;
      }
    }

    if (!g.exclude && EXCLUDE_KEYS.some((k) => k in v)) {
      g.exclude = { skus: splitList(v.excluir_skus), collections: splitList(v.excluir_collections), tags: splitList(v.excluir_tags) };
      g.exclude.skus.forEach((s) => skus.add(s));
      g.exclude.collections.forEach((h) => handles.add(h));
      g.excludeRow = row;
    }

    // Add-ons desta linha.
    if (ADDON_KEYS.some((k) => k in v)) {
      const list = splitList(v.addon_skus);
      if (!list.length) { err(row, "addon_skus vazio: informe os SKUs dos add-ons."); continue; }
      const mode = "addon_modo" in v ? MODE_ALIASES[normalizeHeader(v.addon_modo)] : "gift";
      if (!mode) { err(row, `addon_modo: use brinde, porcentagem ou valor (veio "${v.addon_modo}").`); continue; }
      let value = 0;
      if (mode !== "gift") {
        value = "addon_valor" in v ? parseNumber(v.addon_valor) : undefined;
        if (!(value > 0)) { err(row, `addon_valor: informe um desconto maior que 0 para o modo ${v.addon_modo}.`); continue; }
        if (mode === "percent" && value > 100) { err(row, "addon_valor: porcentagem acima de 100."); continue; }
      }
      let maxQty = 1;
      if ("addon_max_qtd" in v) {
        maxQty = parseNumber(v.addon_max_qtd);
        if (maxQty === undefined || !Number.isInteger(maxQty) || maxQty < 0) { err(row, `addon_max_qtd: número inteiro ≥ 0 (veio "${v.addon_max_qtd}").`); continue; }
      }
      let preselected = true;
      if ("addon_pre_selecionado" in v) {
        preselected = parseBool(v.addon_pre_selecionado);
        if (preselected === undefined) { err(row, `addon_pre_selecionado: use sim ou não (veio "${v.addon_pre_selecionado}").`); continue; }
      }
      list.forEach((s) => skus.add(s));
      g.addonRows.push({ row, skus: list, mode, value, label: v.addon_label || DEFAULT_LABEL[mode], maxQty, preselected });
    }
  }

  for (const g of groups.values()) {
    if (!g.id && !g.addonRows.length) err(g.rows[0], `"${g.name}": bundle novo precisa de addon_skus.`);
    if (!g.id && (existing || []).some((b) => normalizeHeader(b.name) === normalizeHeader(g.name))) {
      warnings.push(`"${g.name}" já existe na loja: será criado OUTRO bundle com esse nome (para atualizar, preencha o id).`);
    }
  }
  return { groups: [...groups.values()], errors, warnings, skus: [...skus], handles: [...handles] };
}

// Grupos + o que veio da loja → bundles prontos para gravar.
//   lookups.skus:        Map(SKU maiúsculo -> { product: { id, title, image }, variant: { variantId, title, priceCents, available, image } } | { ambiguous: true })
//   lookups.collections: Map(handle -> { id, title, image })
//   opts.blank():        bundle novo com os padrões do editor
//   opts.validate(b):    mensagem de erro ou null (a mesma validação do salvar)
export function buildImportedBundles(plan, existing, lookups, opts) {
  const errors = [...plan.errors];
  const warnings = [...plan.warnings];
  const byId = new Map((existing || []).map((b) => [String(b.id), b]));
  const out = [];
  const err = (row, msg) => errors.push({ row, message: msg });
  const sku = (row, s) => {
    const hit = lookups.skus.get(String(s).toUpperCase());
    if (!hit) { err(row, `SKU "${s}" não encontrado na loja.`); return null; }
    if (hit.ambiguous) { err(row, `SKU "${s}" está em mais de uma variante na loja.`); return null; }
    return hit;
  };
  const collection = (row, h) => {
    const c = lookups.collections.get(h);
    if (!c) err(row, `Collection "${h}" não encontrada (use o handle, como na URL /collections/...).`);
    return c || null;
  };
  // SKUs → produtos distintos (meta p/ os chips do editor).
  const productsOf = (row, list) => {
    const m = new Map();
    for (const s of list) {
      const hit = sku(row, s);
      if (hit) m.set(hit.product.id, { id: hit.product.id, title: hit.product.title, image: hit.product.image || null });
    }
    return [...m.values()];
  };
  const collectionsOf = (row, list) => list.map((h) => collection(row, h)).filter(Boolean).map((c) => ({ id: c.id, title: c.title, image: c.image || null }));

  let seq = 0;
  for (const g of plan.groups) {
    const before = errors.length;
    const current = g.id ? byId.get(g.id) : null;
    const b = current ? JSON.parse(JSON.stringify(current)) : opts.blank();
    if (!current) {
      b.id = `bdl_${Date.now()}_${(seq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      b.createdAt = new Date().toISOString();
    }
    b.targets = { ...opts.blank().targets, ...(b.targets || {}) };
    b.targets.exclude = { ...opts.blank().targets.exclude, ...(b.targets.exclude || {}) };
    b.name = g.name;
    Object.assign(b, g.bundle);

    if (g.targets) {
      const t = g.targets;
      const row = g.targetsRow;
      const products = t.type === "products" ? productsOf(row, t.skus) : [];
      const cols = t.type === "collections" ? collectionsOf(row, t.collections) : [];
      b.targets = {
        ...b.targets,
        type: t.type,
        productIds: products.map((p) => p.id),
        productsMeta: products,
        collectionIds: cols.map((c) => c.id),
        collectionsMeta: cols,
        tags: t.tags,
        metafield: t.metafield || { namespace: "", key: "", value: "" },
      };
    }
    if (g.exclude) {
      const x = g.exclude;
      const products = productsOf(g.excludeRow, x.skus);
      const cols = collectionsOf(g.excludeRow, x.collections);
      b.targets.exclude = { productIds: products.map((p) => p.id), productsMeta: products, collectionIds: cols.map((c) => c.id), collectionsMeta: cols, tags: x.tags };
    }

    if (g.addonRows.length) {
      const addons = new Map(); // productId -> add-on (SKUs do mesmo produto = 1 add-on)
      for (const r of g.addonRows) {
        for (const s of r.skus) {
          const hit = sku(r.row, s);
          if (!hit) continue;
          const pid = hit.product.id;
          let a = addons.get(pid);
          if (a && a.row !== r.row) { err(r.row, `O produto do SKU "${s}" já é add-on deste bundle na linha ${a.row}.`); continue; }
          if (!a) {
            a = {
              row: r.row,
              item: {
                productId: pid,
                title: hit.product.title,
                image: hit.product.image || null,
                variants: [],
                mode: r.mode,
                value: r.value,
                label: r.label,
                maxQty: r.maxQty,
                preselected: r.preselected,
              },
            };
            addons.set(pid, a);
          }
          if (!a.item.variants.some((x) => x.variantId === hit.variant.variantId)) a.item.variants.push(hit.variant);
        }
      }
      b.addons = [...addons.values()].map((a) => a.item);
    }

    if (errors.length === before) {
      const msg = opts.validate(b);
      if (msg) err(g.rows[0], `"${g.name}": ${msg}`);
      else out.push({ bundle: b, isNew: !current, rows: g.rows });
    }
  }
  return { bundles: out, errors, warnings };
}

// Resumo de cada bundle para a prévia da tela.
export function importSummary(r) {
  const b = r.bundle;
  const t = b.targets || {};
  const target = {
    products: `${(t.productIds || []).length} produto(s)`,
    collections: `${(t.collectionIds || []).length} collection(s)`,
    tags: `tags: ${(t.tags || []).join(", ")}`,
    metafield: `metafield ${t.metafield?.namespace}.${t.metafield?.key}${t.metafield?.value ? `=${t.metafield.value}` : ""}`,
  }[t.type] || "—";
  const addons = (b.addons || []).map((a) => `${a.title} (${a.variants?.length || 0} var.)`).join(" · ");
  return { id: b.id, name: b.name, isNew: r.isNew, rows: r.rows, enabled: !!b.enabled, target, addons };
}
