// Runner dos testes do envio ao ClickUp (mesmo hook de resolução do run-test.mjs).
// Uso: node --no-warnings scripts/run-clickup-test.mjs
import { register } from "node:module";
register("./loader.mjs", import.meta.url);
await import("./clickup-auto.test.mjs");
