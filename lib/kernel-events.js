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
//   EVENT_CATALOG        visão viva de getEventCatalog().entries() (mesmo
//                        formato { when, data } por evento; sem cópia do
//                        catálogo e sem instantâneo do require — o catálogo
//                        do perfil pode mudar por ativação tardia)
//   canonicalName        canonicalNameForLegacy ?? nome (legado → canônico)
//   isKnownEvent         isCanonicalEventName
//   isEnvelope           isCanonicalEnvelope (duck-type, como na Fase 1)
//   validateEnvelope     validateCanonicalEvent (validação ESTRITA do kernel)
//   buildFailedEnvelope  buildExecutionFailedEvent (mesma assinatura da Fase 1)
//
// Diferenças de comportamento em relação à Fase 1 (deliberadas, do kernel):
//
//   • `validateEnvelope` agora exige nome no catálogo do perfil, `id` com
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
  EVENT_ENVELOPE_VERSION,
  LEGACY_EVENT_NAMES,
  EventCatalog,
  EventDedupe,
  buildCanonicalEvent,
  buildExecutionFailedEvent,
  canonicalNameForLegacy,
  catalogEntryFor,
  diffChangedFields,
  eventAction,
  fingerprint,
  getEventCatalog,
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
  ['getEventCatalog', getEventCatalog],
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
// catálogo do perfil, sem nenhuma lista duplicada aqui. O kernel monta o
// catálogo no boot a partir dos manifestos dos pacotes instalados
// (ThinkIac/ThinkIac#83, correção do catálogo dinâmico) e pode trocá-lo por
// ativação tardia (`setEventCatalog`) — por isso isto é uma VISÃO VIVA, não
// um instantâneo do require: cada acesso lê `getEventCatalog().entries()`
// de novo. Um perfil sem Calendar não tem `calendar:event.*` aqui (nem no
// kernel); um perfil sem nenhum dos três pacotes tem o catálogo vazio, o
// que é válido — o adaptador não falha por catálogo vazio, só por kernel
// sem o envelope (ver o guard MISSING acima).

function deriveEventCatalog() {
  return Object.fromEntries(
    getEventCatalog().entries().map((entry) => [entry.name, {
      when: entry.description,
      data: [...entry.data],
      ...(entry.optionalData ? { optionalData: [...entry.optionalData] } : {}),
      ...(entry.legacy ? { legacy: entry.legacy } : {}),
    }]),
  );
}

// Visão viva do catálogo (Proxy sobre um objeto vazio): cada leitura —
// `EVENT_CATALOG[nome]`, `Object.keys(EVENT_CATALOG)`, `nome in EVENT_CATALOG`
// — deriva de novo do kernel, então ativações tardias e trocas de perfil
// aparecem sem recarregar o módulo.
const EVENT_CATALOG = new Proxy(Object.create(null), {
  get(_target, prop) { return deriveEventCatalog()[prop]; },
  has(_target, prop) { return prop in deriveEventCatalog(); },
  ownKeys() { return Object.keys(deriveEventCatalog()); },
  getOwnPropertyDescriptor(_target, prop) {
    const value = deriveEventCatalog()[prop];
    return value === undefined
      ? undefined
      : { value, writable: false, enumerable: true, configurable: true };
  },
});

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
  EVENT_ENVELOPE_VERSION,
  LEGACY_EVENT_NAMES,
  EventCatalog,
  EventDedupe,
  buildCanonicalEvent,
  buildExecutionFailedEvent,
  canonicalNameForLegacy,
  catalogEntryFor,
  diffChangedFields,
  eventAction,
  fingerprint,
  getEventCatalog,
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
