// Bruno scripts (`bru.*`, `req`, `res`, `test`, `expect`) -> Postman's `pm.*` API, for the
// Postman exporter. The reverse of the common cases in scripts/postmanToBru.ts (Bruno has the same
// direction in packages/bruno-converters/src/utils/bruno-to-postman-translator.js).

import { remainingChains, translateChains, type ChainRule } from "../apiImport/scripts/translate";

const SIMPLE: Record<string, string> = {
  "bru.getEnvVar": "pm.environment.get",
  "bru.setEnvVar": "pm.environment.set",
  "bru.deleteEnvVar": "pm.environment.unset",
  "bru.hasEnvVar": "pm.environment.has",
  "bru.getAllEnvVars": "pm.environment.toObject",
  "bru.deleteAllEnvVars": "pm.environment.clear",
  "bru.getVar": "pm.variables.get",
  "bru.setVar": "pm.variables.set",
  "bru.hasVar": "pm.variables.has",
  "bru.deleteVar": "pm.variables.unset",
  "bru.getAllVars": "pm.variables.toObject",
  "bru.getCollectionVar": "pm.collectionVariables.get",
  "bru.setCollectionVar": "pm.collectionVariables.set",
  "bru.hasCollectionVar": "pm.collectionVariables.has",
  "bru.deleteCollectionVar": "pm.collectionVariables.unset",
  "bru.getAllCollectionVars": "pm.collectionVariables.toObject",
  "bru.getGlobalEnvVar": "pm.globals.get",
  "bru.setGlobalEnvVar": "pm.globals.set",
  "bru.hasGlobalEnvVar": "pm.globals.has",
  "bru.deleteGlobalEnvVar": "pm.globals.unset",
  "bru.interpolate": "pm.variables.replaceIn",
  "bru.setNextRequest": "pm.execution.setNextRequest",
  "bru.runner.setNextRequest": "pm.execution.setNextRequest",
  "bru.runner.skipRequest": "pm.execution.skipRequest",
  "bru.sendRequest": "pm.sendRequest",
  "bru.cookies.jar": "pm.cookies.jar",
  "bru.runner.iterationData.get": "pm.iterationData.get",
  "res.getHeader": "pm.response.headers.get",
  "res.statusText": "pm.response.status",
  "res.status": "pm.response.code",
  "res.body": "pm.response.json()",
  "res.headers": "pm.response.headers.toObject()",
  "res.responseTime": "pm.response.responseTime",
  "req.getHeader": "pm.request.headers.get",
  "req.deleteHeader": "pm.request.headers.remove",
};

const CALLS: Record<string, string> = {
  "bru.getEnvName": "pm.environment.name",
  "bru.runner.stopExecution": "pm.execution.setNextRequest(null)",
  "res.getStatus": "pm.response.code",
  "res.getBody": "pm.response.json()",
  "res.getHeaders": "pm.response.headers.toObject()",
  "res.getResponseTime": "pm.response.responseTime",
  "req.getUrl": "pm.request.url.toString()",
  "req.getMethod": "pm.request.method",
  "req.getName": "pm.info.requestName",
  "req.getBody": "pm.request.body.raw",
};

const RULES: Record<string, ChainRule> = (() => {
  const rules: Record<string, ChainRule> = {};
  for (const [from, to] of Object.entries(SIMPLE)) rules[from] = { to };
  for (const [from, to] of Object.entries(CALLS)) rules[from] = { call: () => to };
  rules.test = { call: (a) => `pm.test(${a.join(", ")})` };
  rules.expect = { call: (a) => `pm.expect(${a.join(", ")})` };
  rules["req.setHeader"] = { call: (a) => (a.length >= 2 ? `pm.request.headers.upsert({ key: ${a[0]}, value: ${a[1]} })` : `pm.request.headers.upsert(${a.join(", ")})`) };
  return rules;
})();

/** Translates a Bruno script; `untranslated` lists Bruno APIs Postman has no equivalent for. */
export const translateBrunoScript = (code: string): { code: string; untranslated: string[] } => {
  const out = translateChains(code, RULES);
  return { code: out, untranslated: remainingChains(out, ["bru"]) };
};
