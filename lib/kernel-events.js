// lib/kernel-events.js — adaptador fino sobre o envelope canônico do Lógos.
//
// Fase 3 (ThinkIac/ThinkIac#81, kernel ThinkIac/ThinkIac#83): o contrato de
// eventos vive no kernel (`logos`, `vendor/packages/logos/src/kernel/
// event-envelope.ts`, exportado por `logos`). Este módulo NÃO define envelope,
// catálogo ou validação — só importa e re-exporta o kernel, com dois
// complementos que são lógica do próprio Flows (não do contrato):
//
//   • `shouldDeliver` — decisão de entrega de um gatilho `event`: compõe os
//     predicados do kernel (`shouldDeliverToFlow` + `matchesChangedFields`)
//     e mantém o passthrough de payload legado (sem envelope).
//   • `isDuplicateDelivery` — dedupe pela `idempotencyKey` no histórico de
//     runs do Flows (o kernel oferece `EventDedupe` em memória; o Flows
//     dedupa contra runs persistidos, como na Fase 1).
//
// Aliases de compatibilidade (nomes da Fase 1, sem renomear nada):
//   EVENT_CATALOG        derivado de CANONICAL_EVENT_CATALOG (mesmo formato
//                        { when, data } por evento; sem cópia do catálogo)
//   canonicalName        canonicalNameForLegacy ?? nome (legado → canônico)
//   isKnownEvent         isCanonicalEventName
//   isEnvelope           isCanonicalEnvelope (duck-type, como na Fase 1)
//   validateEnvelope     validateCanonicalEvent (validação ESTRITA do kernel)
//   buildFailedEnvelope  buildExecutionFailedEvent (mesma assinatura da Fase 1)
//
// Diferenças de comportamento em relação à Fase 1 (deliberadas, do kernel):
//
//   • `validateEnvelope` agora exige nome no catálogo selado, `id` com
//     prefixo `evt_`, `correlationId` com prefixo `corr_`, `actor`
//     obrigatório (`user | flow | system`, `agent` por compatibilidade),
//     `idempotencyKey` no formato da especificação e `changedFields` /
//     `previous` / `current` restritos ao que mudou em `*.updated`. Um nome
//     fora do catálogo continua sendo reconhecido como envelope por
//     `isEnvelope` (duck-type), mas NÃO passa na validação.
//   • `shouldDeliver` usa o predicado do kernel, que barra também quando
//     `data.originFlowId` é o próprio flow (na Fase 1 só `actor` era
//     checado) — todo registro criado por automação guarda `originFlowId`.
//   • `buildFailedEnvelope` exige `flowId` e `executionId` não vazios
//     (o kernel exige `entityId`); na Fase 1 um `flowId` vazio gerava um
//     envelope com `entityId: ''`.
//   • O dispatch de entrada NÃO roda `validateEnvelope`: payloads legados e
//     emissão dupla (legado + canônico) continuam entregáveis; só o
//     duck-type (`isEnvelope`) e os filtros de entrega se aplicam.
//
// Sem o envelope do kernel (pacote `logos` anterior ao PR #83), este módulo
// falha no carregamento com uma mensagem explícita — melhor que falhar com
// `undefined` no primeiro evento.

'use strict';

const logos = require('logos');

const {
  CANONICAL_EVENT_CATALOG,
  EVENT_ENVELOPE_VERSION,
  LEGACY_EVENT_NAMES,
  EventDedupe,
  buildCanonicalEvent,
  buildExecutionFailedEvent,
  canonicalNameForLegacy,
  catalogEntryFor,
  diffChangedFields,
  eventAction,
  fingerprint,
  idempotencyKeyFor,
  isCanonicalEnvelope,
  isCanonicalEventName,
  isCanonicalEventShape,
  isLegacyEventName,
  legacyNameForCanonical,
  matchesChangedFields,
  newCorrelationId,
  newEventId,
  normalizeActor,
  shouldDeliverToFlow,
  validateCanonicalEvent,
  validateManifestEvents,
} = logos;

const MISSING = [
  ['CANONICAL_EVENT_CATALOG', CANONICAL_EVENT_CATALOG],
  ['buildExecutionFailedEvent', buildExecutionFailedEvent],
  ['isCanonicalEnvelope', isCanonicalEnvelope],
  ['matchesChangedFields', matchesChangedFields],
  ['shouldDeliverToFlow', shouldDeliverToFlow],
  ['validateCanonicalEvent', validateCanonicalEvent],
].filter(([, value]) => value === undefined).map(([name]) => name);
if (MISSING.length) {
  throw new Error(
    `[flows] pacote logos sem o envelope canônico do kernel (falta: ${MISSING.join(', ')}). `
    + 'O Flows (Fase 3) exige o Lógos com ThinkIac/ThinkIac#83 aplicado.',
  );
}

// ── Catálogo derivado (compatibilidade Fase 1) ────────────────────────────────
//
// Mesmo formato de antes — `{ [nome]: { when, data } }` — mas derivado do
// catálogo selado do kernel, sem nenhuma lista duplicada aqui.

const EVENT_CATALOG = Object.fromEntries(
  CANONICAL_EVENT_CATALOG.map((entry) => [entry.name, {
    when: entry.description,
    data: [...entry.data],
    ...(entry.optionalData ? { optionalData: [...entry.optionalData] } : {}),
    ...(entry.legacy ? { legacy: entry.legacy } : {}),
  }]),
);

// Nomes antigos (pré-contrato) → nome canônico. Referência de migração — o
// dispatch NÃO traduz nomes: eventos antigos continuam com o nome antigo
// até cada pacote emissor adotar o catálogo.
function canonicalName(name) {
  return canonicalNameForLegacy(name) ?? name;
}

function isKnownEvent(name) {
  return isCanonicalEventName(name);
}

// Duck-type do envelope (mesmo critério do kernel): distingue o evento do
// catálogo de um payload legado. Não exige nome no catálogo.
function isEnvelope(payload) {
  return isCanonicalEnvelope(payload);
}

// Validação estrutural + catálogo do kernel (estrita — ver o cabeçalho).
function validateEnvelope(payload) {
  return validateCanonicalEvent(payload);
}

// ── Entrega: anti-loop + changedFields ────────────────────────────────────────
//
// Um gatilho `event` pode declarar `changedFields: ['dueAt']`: o flow só reage
// a eventos `*.updated` quando ao menos um desses campos mudou. Eventos
// `*.created` (e payloads legados, sem envelope) passam direto — o filtro só
// existe para conter reações a atualizações irrelevantes.
function shouldDeliver(workflow, payload) {
  if (!isEnvelope(payload)) return { deliver: true, reason: 'legado: sem envelope, entrega como antes' };
  // Sem loop: um evento emitido por um flow nunca volta para o mesmo flow
  // (checa `actor` e `data.originFlowId`, como o predicado do kernel).
  if (workflow && workflow.id && !shouldDeliverToFlow(payload, workflow.id)) {
    return { deliver: false, reason: 'anti-loop: evento emitido pelo próprio flow' };
  }
  const trigger = (workflow && workflow.trigger) || {};
  const wanted = Array.isArray(trigger.changedFields) ? trigger.changedFields : [];
  if (wanted.length && typeof payload.name === 'string' && payload.name.endsWith('.updated')) {
    return matchesChangedFields(payload, wanted)
      ? { deliver: true, reason: 'changedFields: campo de interesse mudou' }
      : { deliver: false, reason: 'changedFields: nenhum campo de interesse mudou' };
  }
  return { deliver: true, reason: 'ok' };
}

// ── Idempotência na entrega ───────────────────────────────────────────────────
//
// Reentrega do mesmo evento (mesma idempotencyKey) para o mesmo workflow não
// cria um segundo run. A busca cobre o histórico retido em runs.json
// (últimos 500 runs); reentregas mais antigas que isso voltam a disparar —
// por isso cada ação automatizada também carrega a sua própria chave.
function isDuplicateDelivery(store, workflowId, idempotencyKey) {
  if (!idempotencyKey || !store || typeof store.listRuns !== 'function') return false;
  const runs = store.listRuns({ workflowId, limit: 500 }) || [];
  return runs.some((run) => run && run.input
    && typeof run.input === 'object' && run.input.idempotencyKey === idempotencyKey);
}

// ── Evento de falha ───────────────────────────────────────────────────────────
//
// Quando um run esgota as tentativas, o Flows emite flows:execution.failed e
// registra no histórico — sem travar os outros assinantes do evento original.
// Mesma assinatura da Fase 1; a montagem é do kernel (`buildExecutionFailedEvent`).
function buildFailedEnvelope({ flowId, executionId, error, correlationId, occurredAt } = {}) {
  return buildExecutionFailedEvent({
    flowId: String(flowId || ''),
    executionId: String(executionId || ''),
    error: String(error || 'erro desconhecido'),
    correlationId: correlationId || undefined,
    occurredAt,
  });
}

module.exports = {
  // Contrato do kernel, re-exportado (fonte única da verdade: `logos`).
  CANONICAL_EVENT_CATALOG,
  EVENT_ENVELOPE_VERSION,
  LEGACY_EVENT_NAMES,
  EventDedupe,
  buildCanonicalEvent,
  buildExecutionFailedEvent,
  canonicalNameForLegacy,
  catalogEntryFor,
  diffChangedFields,
  eventAction,
  fingerprint,
  idempotencyKeyFor,
  isCanonicalEnvelope,
  isCanonicalEventName,
  isCanonicalEventShape,
  isLegacyEventName,
  legacyNameForCanonical,
  matchesChangedFields,
  newCorrelationId,
  newEventId,
  normalizeActor,
  shouldDeliverToFlow,
  validateCanonicalEvent,
  validateManifestEvents,
  // Aliases de compatibilidade (Fase 1) + lógica de entrega do Flows.
  EVENT_CATALOG,
  canonicalName,
  isKnownEvent,
  isEnvelope,
  validateEnvelope,
  shouldDeliver,
  isDuplicateDelivery,
  buildFailedEnvelope,
};
