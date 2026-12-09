import path from "path";
import { execFileSync } from "child_process";
import { describe, beforeAll, test, expect } from "vitest";
import { runFunction } from "@shopify/shopify-function-test-helpers";
import { cartLinesDiscountsGenerateRun } from "../src/cart_lines_discounts_generate_run.js";

function shopifyCli(args, appRootDir) {
  return execFileSync("shopify", args, {
    cwd: appRootDir,
    encoding: "utf8",
    shell: true,
    env: { ...process.env, SHOPIFY_INVOKED_BY: "shopify-function-test-helpers" },
  });
}

function normalizeDecimals(v, key) {
  if (Array.isArray(v)) return v.map((x) => normalizeDecimals(x));
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalizeDecimals(x, k)]));
  }
  if ((key === "value" || key === "amount") && (typeof v === "string" || typeof v === "number")) return Number(v);
  return v;
}

function makeLargeCart(lineCount, { v4, collIds }) {
  const lines = [];
  for (let i = 0; i < lineCount; i++) {
    const isTrigger = i === 0;
    const isAddon = i === 1;
    const pid = isTrigger ? 1001 : isAddon ? 2001 : 3000 + i;
    lines.push({
      id: `gid://shopify/CartLine/${i + 1}`,
      quantity: 1,
      cost: { amountPerQuantity: { amount: isAddon ? "49.90" : "199.90" } },
      bundle: isAddon ? { value: "bdl_coll" } : null,
      item: isAddon ? { value: "2001" } : null,
      trigger: isAddon ? { value: "1001" } : null,
      merchandise: {
        __typename: "ProductVariant",
        product: {
          id: `gid://shopify/Product/${pid}`,
          inCollections: v4
            ? []
            : collIds.map((cid, idx) => ({
                collectionId: `gid://shopify/Collection/${cid}`,
                isMember: isTrigger && idx === 0,
              })),
          hasTags: [],
          c0: v4 ? isTrigger : false,
          c1: false,
          c2: false,
          fn: null,
        },
      },
    });
  }
  const config = v4
    ? {
        v: 4,
        L: ["BRINDE BANDANA"],
        collectionIds: [],
        tags: [],
        c0: collIds.slice(0, 6).map((c) => `gid://shopify/Collection/${c}`),
        c1: collIds.slice(6, 7).map((c) => `gid://shopify/Collection/${c}`),
        c2: collIds.slice(7, 11).map((c) => `gid://shopify/Collection/${c}`),
        a: "",
        b: {
          bdl_coll: {
            i: { "2001": { m: "g", v: 0, l: 0, q: 1 } },
            t: { k: "cs", s: 0 },
            x: { cs: 1 },
          },
        },
      }
    : {
        v: 3,
        L: ["BRINDE BANDANA"],
        collectionIds: collIds.map((c) => `gid://shopify/Collection/${c}`),
        tags: [],
        a: "",
        b: {
          bdl_coll: {
            i: { "2001": { m: "g", v: 0, l: 0, q: 1 } },
            t: { k: "c", ids: collIds.slice(0, 6) },
            x: { c: collIds.slice(6, 7) },
          },
        },
      };
  return {
    discount: {
      discountClasses: ["PRODUCT"],
      metafield: { jsonValue: config },
    },
    cart: { lines },
  };
}

describe("BRK Bundles Discount — v4 slots, parity & 128 kB input budget", () => {
  let schemaPath;
  let targeting;
  let functionRunnerPath;
  let wasmPath;

  beforeAll(() => {
    const functionDir = path.dirname(__dirname);
    const appRootDir = path.dirname(functionDir);
    const functionName = path.basename(functionDir);
    const infoJson = shopifyCli(["app", "function", "info", "--json", "--path", functionName], appRootDir);
    const rawInfo = JSON.parse(infoJson.trim());
    const info = rawInfo.function ?? rawInfo;
    ({ schemaPath, functionRunnerPath, wasmPath, targeting } = info);
    if (!targeting && Array.isArray(info.targets)) {
      targeting = Object.fromEntries(info.targets.map((t) => [t.target, t]));
    }
  }, 60000);

  async function runWasm(input) {
    const target = targeting["cart.lines.discounts.generate.run"];
    const res = await runFunction(
      { target: "cart.lines.discounts.generate.run", export: target.export, input, expectedOutput: {} },
      functionRunnerPath,
      wasmPath,
      target.inputQueryPath,
      schemaPath,
    );
    expect(res.error).toBeNull();
    return normalizeDecimals(res.result.output);
  }

  test("v4 slot eligible + slot exclusion blocks excluded product (Rust & JS parity)", async () => {
    const collIds = [481639858473, 504407425321, 504407392553, 504400576809, 504400675113, 504400642345, 506183942441, 495160951081, 498652971305, 498470256937, 499137675561];
    const okInput = makeLargeCart(5, { v4: true, collIds });
    const wasmOk = await runWasm(okInput);
    const jsOk = normalizeDecimals(cartLinesDiscountsGenerateRun(okInput));
    expect(wasmOk).toEqual(jsOk);
    expect(wasmOk.operations).toHaveLength(1);
    expect(wasmOk.operations[0].productDiscountsAdd.candidates).toHaveLength(1);

    // Excluído via slot c1 = true
    const exInput = makeLargeCart(5, { v4: true, collIds });
    exInput.cart.lines[0].merchandise.product.c1 = true;
    const wasmEx = await runWasm(exInput);
    const jsEx = normalizeDecimals(cartLinesDiscountsGenerateRun(exInput));
    expect(wasmEx).toEqual(jsEx);
    expect(wasmEx.operations).toEqual([]);

    // Não elegível (c0 = false)
    const noInput = makeLargeCart(5, { v4: true, collIds });
    noInput.cart.lines[0].merchandise.product.c0 = false;
    const wasmNo = await runWasm(noInput);
    expect(wasmNo.operations).toEqual([]);
  });

  test("100 & 200-line cart: v4 stays well under 128 kB and matches v3 output", async () => {
    const collIds = [481639858473, 504407425321, 504407392553, 504400576809, 504400675113, 504400642345, 506183942441, 495160951081, 498652971305, 498470256937, 499137675561];

    const v3_100 = makeLargeCart(100, { v4: false, collIds });
    const v4_100 = makeLargeCart(100, { v4: true, collIds });
    const v3_200 = makeLargeCart(200, { v4: false, collIds });
    const v4_200 = makeLargeCart(200, { v4: true, collIds });

    const bytesOf = (o) => Buffer.byteLength(JSON.stringify(o), "utf8");
    const bV3_100 = bytesOf(v3_100);
    const bV4_100 = bytesOf(v4_100);
    const bV3_200 = bytesOf(v3_200);
    const bV4_200 = bytesOf(v4_200);

    // v3 estoura 128 kB em 200 linhas (~220 kB); v4 fica bem abaixo (~60-70 kB)
    expect(bV3_200).toBeGreaterThan(128000);
    expect(bV4_100).toBeLessThan(50000);
    expect(bV4_200).toBeLessThan(100000);

    // Paridade exata v3 × v4 no binário Rust WASM
    const outV3 = await runWasm(v3_100);
    const outV4 = await runWasm(v4_100);
    expect(outV4).toEqual(outV3);
    expect(outV4.operations).toHaveLength(1);

    // 200 linhas também executa com sucesso no WASM
    const outV4_200 = await runWasm(v4_200);
    expect(outV4_200).toEqual(outV3);
  });
});
