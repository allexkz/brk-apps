// Testes da importação de bundles por planilha (app/bundles-import.js).
// Uso: node scripts/bundles-import.test.mjs
// O .xlsx (DOMParser) só roda no navegador; aqui vão CSV, interpretação e montagem.
import {
  parseCSV,
  decodeText,
  rowsToRecords,
  buildTemplateCSV,
  planImport,
  buildImportedBundles,
  importSummary,
  IMPORT_COLUMNS,
} from "../app/bundles-import.js";

let fails = 0;
let passes = 0;
function ok(cond, name) {
  if (cond) passes++;
  else { fails++; console.log("FAIL", name); }
}

// Padrões do editor (cópia enxuta do blankBundle da rota) e a validação do salvar.
const blank = () => ({
  id: "x", name: "", enabled: true, createdAt: "", display: "inline", priority: 0, exclusive: false,
  exemption: false, showAddonDiscount: false, limitPerTrigger: false, chooseMax: 0, hidePrice: false,
  title: "Leve também", subtitle: "", orderTags: [],
  targets: {
    type: "products", productIds: [], productsMeta: [], collectionIds: [], collectionsMeta: [], tags: [],
    metafield: { namespace: "", key: "", value: "" },
    exclude: { productIds: [], productsMeta: [], collectionIds: [], collectionsMeta: [], tags: [] },
  },
  addons: [],
});
const validate = (b) => {
  if (!b.addons.length) return "Selecione ao menos 1 add-on.";
  if (b.targets.type === "products" && !b.targets.productIds.length) return "Selecione ao menos 1 produto na segmentação.";
  return null;
};

// Loja falsa: 2 produtos de camisa, 1 bandana com 2 variantes, 1 collection.
const variant = (pid, title, vid, sku) => [sku, {
  product: { id: pid, title, image: null },
  variant: { variantId: vid, title: sku.slice(-2), priceCents: 16990, available: true, image: null },
}];
const lookups = {
  skus: new Map([
    variant(1, "Camisa Masc", 11, "C0492GG"),
    variant(2, "Camisa Fem", 21, "C0492BLPP"),
    variant(3, "Bandana", 31, "B0101P"),
    variant(3, "Bandana", 32, "B0101G"),
    variant(4, "Boné", 41, "BONE01"),
    ["DUP", { ambiguous: true }],
  ]),
  collections: new Map([["camisas-agro", { id: 900, title: "Camisas Agro", image: null }]]),
};

function run(csv, existing = []) {
  const { records } = rowsToRecords(parseCSV(csv));
  const plan = planImport(records, existing);
  if (plan.errors.length) return { plan, errors: plan.errors, bundles: [] };
  return { plan, ...buildImportedBundles(plan, existing, lookups, { blank, validate }) };
}

// ── CSV ──
{
  const rows = parseCSV('nome;addon_skus\n"Com ; e ""aspas""";"A, B"\r\n\r\nX;Y');
  ok(rows[1][0] === 'Com ; e "aspas"' && rows[1][1] === "A, B", "csv: aspas e separador dentro da célula");
  ok(parseCSV("a,b\n1,2")[1][1] === "2", "csv: detecta vírgula");
  ok(parseCSV("a\tb\n1\t2")[1][1] === "2", "csv: detecta tab");
  const { records } = rowsToRecords(parseCSV("Nome;Addon SKUs;Coluna X\nA;S1;z\n;;\n"));
  ok(records.length === 1 && records[0].row === 2 && records[0].values.addon_skus === "S1", "csv: cabeçalho normalizado e linha vazia pulada");
  ok(rowsToRecords(parseCSV("nome;coluna x\nA;1")).unknown[0] === "coluna_x", "csv: coluna desconhecida reportada");
  // Windows-1252 (CSV do Excel em português)
  const latin = new Uint8Array([0x6e, 0x6f, 0x6d, 0x65, 0x0a, 0x50, 0xe3, 0x6f]); // "nome\nPão"
  ok(decodeText(latin.buffer) === "nome\nPão", "decode: cai p/ windows-1252");
  ok(decodeText(new TextEncoder().encode("﻿nome").buffer) === "nome", "decode: tira o BOM");
}

// ── Modelo ──
{
  const tpl = buildTemplateCSV();
  const { header, records } = rowsToRecords(parseCSV(tpl.replace(/^﻿/, "")));
  ok(header.length === IMPORT_COLUMNS.length, "modelo: todas as colunas");
  ok(records.length === 2, "modelo: 2 linhas de exemplo");
}

// ── Bundle novo, 2 linhas = 2 grupos de add-ons; SKUs do mesmo produto = 1 add-on ──
{
  const r = run(
    "nome;segmentacao_skus;addon_skus;addon_modo;addon_valor;addon_max_qtd;addon_pre_selecionado;prioridade;tags_pedido\n" +
    "Kit;C0492GG, C0492BLPP;BONE01;brinde;;;;5;promo, kit\n" +
    "Kit;;B0101P, B0101G;porcentagem;15,5;0;não;;"
  );
  ok(r.errors.length === 0, "novo: sem erros " + JSON.stringify(r.errors));
  const b = r.bundles[0]?.bundle;
  ok(r.bundles.length === 1 && r.bundles[0].isNew, "novo: 1 bundle criado");
  ok(b && /^bdl_\d+_/.test(b.id) && b.createdAt, "novo: id e createdAt");
  ok(b && b.targets.type === "products" && b.targets.productIds.join() === "1,2", "novo: segmentação por SKU vira produtos");
  ok(b && b.addons.length === 2, "novo: 2 add-ons");
  const band = b?.addons.find((a) => a.productId === 3);
  ok(band && band.variants.length === 2 && band.mode === "percent" && band.value === 15.5 && band.maxQty === 0 && band.preselected === false, "novo: SKUs da bandana = 1 add-on, 2 variantes, desconto da linha");
  ok(band && band.label === "{{brk_discount_percentage}}% OFF", "novo: label padrão do modo");
  const bone = b?.addons.find((a) => a.productId === 4);
  ok(bone && bone.mode === "gift" && bone.label === "BRINDE" && bone.preselected === true && bone.maxQty === 1, "novo: padrões do add-on");
  ok(b && b.priority === 5 && b.orderTags.join() === "promo,kit", "novo: campos do bundle");
  ok(b && b.title === "Leve também" && b.enabled === true, "novo: padrões do bundle");
  const s = importSummary(r.bundles[0]);
  ok(s.rows.join() === "2,3" && s.target === "2 produto(s)", "resumo da prévia");
}

// ── Atualização por id: célula vazia mantém ──
{
  const existing = [{
    ...blank(), id: "bdl_1_a", name: "Antigo", subtitle: "sub", priority: 3, fnKey: 7, createdAt: "2026-01-01",
    targets: { ...blank().targets, type: "tags", tags: ["agro"] },
    addons: [{ productId: 9, title: "X", variants: [], mode: "gift", value: 0, label: "BRINDE", maxQty: 1, preselected: true }],
  }];
  const r = run("id;nome;ativo;addon_skus\nbdl_1_a;;não;", existing);
  ok(r.errors.length === 0, "update: sem erros " + JSON.stringify(r.errors));
  const b = r.bundles[0]?.bundle;
  ok(b && !r.bundles[0].isNew && b.id === "bdl_1_a" && b.fnKey === 7 && b.createdAt === "2026-01-01", "update: mantém id/fnKey/createdAt");
  ok(b && b.enabled === false && b.name === "Antigo" && b.subtitle === "sub" && b.priority === 3, "update: só muda o que veio");
  ok(b && b.targets.type === "tags" && b.addons[0].productId === 9, "update: segmentação e add-ons mantidos");
  ok(existing[0].enabled === true, "update: não mexe no objeto original");
  const r2 = run("id;nome;segmentacao_collections;addon_skus\nbdl_1_a;Novo nome;camisas-agro;BONE01", existing);
  const b2 = r2.bundles[0]?.bundle;
  ok(b2 && b2.name === "Novo nome" && b2.targets.type === "collections" && b2.targets.collectionIds[0] === 900 && b2.addons[0].productId === 4, "update: troca segmentação e add-ons");
}

// ── Erros ──
{
  const e = (csv, existing) => run(csv, existing).errors.map((x) => `${x.row}:${x.message}`).join(" | ");
  ok(/SKU "NOPE" não encontrado/.test(e("nome;segmentacao_skus;addon_skus\nA;C0492GG;NOPE")), "erro: SKU inexistente");
  ok(/mais de uma variante/.test(e("nome;segmentacao_skus;addon_skus\nA;C0492GG;DUP")), "erro: SKU duplicado na loja");
  ok(/^2:id "zz" não existe/.test(e("id;nome;addon_skus\nzz;A;BONE01")), "erro: id inexistente");
  ok(/precisa de addon_skus/.test(e("nome;segmentacao_skus\nA;C0492GG")), "erro: novo sem add-on");
  ok(/addon_valor/.test(e("nome;segmentacao_skus;addon_skus;addon_modo\nA;C0492GG;BONE01;valor")), "erro: valor obrigatório");
  ok(/acima de 100/.test(e("nome;segmentacao_skus;addon_skus;addon_modo;addon_valor\nA;C0492GG;BONE01;porcentagem;150")), "erro: % > 100");
  ok(/use sim ou não/.test(e("nome;ativo;segmentacao_skus;addon_skus\nA;talvez;C0492GG;BONE01")), "erro: booleano inválido");
  ok(/já é add-on deste bundle na linha 2/.test(e("nome;segmentacao_skus;addon_skus\nA;C0492GG;B0101P\nA;;B0101G")), "erro: mesmo produto em 2 linhas");
  ok(/Collection "nao-existe"/.test(e("nome;segmentacao_collections;addon_skus\nA;nao-existe;BONE01")), "erro: collection inexistente");
  ok(/Selecione ao menos 1 produto/.test(e("nome;addon_skus\nA;BONE01")), "erro: validação do salvar");
  ok(/mais de uma coluna/.test(e("nome;segmentacao_skus;segmentacao_tags;addon_skus\nA;C0492GG;x;BONE01")), "erro: segmentação ambígua");
  ok(/namespace.key=valor/.test(e("nome;segmentacao_metafield;addon_skus\nA;semponto;BONE01")), "erro: metafield mal escrito");
  const meta = run("nome;segmentacao_metafield;addon_skus\nA;custom.linha=agro;BONE01").bundles[0]?.bundle;
  ok(meta && meta.targets.type === "metafield" && meta.targets.metafield.key === "linha" && meta.targets.metafield.value === "agro", "metafield ok");
  const w = run("nome;segmentacao_skus;addon_skus\nAntigo;C0492GG;BONE01", [{ ...blank(), id: "b1", name: "antigo" }]);
  ok(w.errors.length === 0 && /já existe na loja/.test(w.warnings[0] || ""), "aviso: nome repetido cria outro");
  const ex = run("nome;segmentacao_tags;excluir_skus;addon_skus\nA;agro;C0492GG, C0492BLPP;BONE01").bundles[0]?.bundle;
  ok(ex && ex.targets.exclude.productIds.join() === "1,2" && ex.targets.tags[0] === "agro", "exclusões por SKU");
}

console.log(`${passes} ok, ${fails} falha(s)`);
if (fails) process.exit(1);
