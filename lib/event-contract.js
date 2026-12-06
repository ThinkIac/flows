// lib/event-contract.js — contrato comum de eventos ThinkIac (Tasks + Calendar + Flows).
//
// Especificação v1.0, seção 3 (envelope + catálogo) e seção 7 (idempotência,
// retry, auditoria). Fase 1: contratos apenas.
//
// O MESMO contrato vive nos três pacotes (tasks, calendar, flows), com o mesmo
// texto e as mesmas regras — é ele que impede que uma mudança de formato num
// pacote quebre os outros dois. Não crie um pacote novo só para isto: os três
// pacotes já são autocontidos e não há mecanismo estabelecido de dependência
// compartilhada entre eles. Se o contrato crescer (novos eventos, tipos
// compartilhados), o lar generalizado é o Scriba — que a especificação já
// aponta como dono do modelo compartilhado — e não um pacote
// "tasks-calendar-flows".
//
// Envelope de todo evento:
//   {
//     "id": "evt_...", "name": "tasks:task.completed", "version": 1,
//     "occurredAt": "2026-12-05T14:30:00-03:00",          // ISO 8601 com fuso
//     "source": { "package": "tasks", "entityId": "task_123" },
//     "actor": { "type": "user|agent|flow", "id": "..." },
//     "correlationId": "corr_...",                          // mesmo em toda a cadeia
//     "idempotencyKey": "tasks:task_123:completed:1",
//     "data": { ... }                                       // payload do evento
//   }
//
// Regras: version só sobe em mudança incompatível; consumidores ignoram campos
// desconhecidos; changedFields é obrigatório em eventos `updated` (é ele que
// evita loops); sem loop — se actor.type for `flow` e o Flow de origem for o
// mesmo que assina, o evento não é reentregue; todo registro criado por
// automação guarda originFlowId; horários sempre ISO 8601 com fuso.

'use strict';

const crypto = require('crypto');

// ── Catálogo (§3) ──────────────────────────────────────────────────────────────
//
// `data` lista o payload mínimo de cada evento. Campos marcados com `?` são
// opcionais. Consumidores devem ignorar campos desconhecidos e nunca exigir
// um campo fora desta lista para reagir ao evento.

const EVENT_CATALOG = {
  'tasks:task.created': {
    when: 'Tarefa criada por usuário, agente ou Flow',
    data: ['taskId', 'title', 'status', 'dueAt', 'assigneeId', 'projectId'],
  },
  'tasks:task.updated': {
    when: 'Qualquer campo relevante muda',
    data: ['taskId', 'changedFields', 'previous', 'current'],
  },
  'tasks:task.completed': {
    when: 'Status muda para concluído',
    data: ['taskId', 'title', 'completedAt', 'completedBy'],
  },
  'tasks:task.deleted': {
    when: 'Tarefa removida',
    data: ['taskId', 'title'],
  },
  'calendar:event.created': {
    when: 'Evento criado',
    data: ['eventId', 'title', 'startsAt', 'endsAt', 'attendeeIds', 'sourceTaskId?'],
  },
  'calendar:event.updated': {
    when: 'Horário, título ou participantes mudam',
    data: ['eventId', 'changedFields', 'previous', 'current'],
  },
  'calendar:event.deleted': {
    when: 'Evento removido',
    data: ['eventId', 'title'],
  },
  'flows:execution.failed': {
    when: 'Flow esgota os retries',
    data: ['flowId', 'executionId', 'error', 'correlationId'],
  },
};

// Nomes antigos (pré-contrato) emitidos hoje pelos pacotes, e o nome canônico
// correspondente. Referência de migração — o dispatch NÃO traduz nomes: eventos
// antigos continuam com o nome antigo até cada pacote emissor adotar o
// catálogo, e flows assinados com o nome canônico só disparam a partir daí.
const LEGACY_EVENT_NAMES = {
  'tasks:created': 'tasks:task.created',
  'tasks:updated': 'tasks:task.updated',
  'tasks:completed': 'tasks:task.completed',
  'tasks:deleted': 'tasks:task.deleted',
  'calendar:created': 'calendar:event.created',
  'calendar:updated': 'calendar:event.updated',
  'calendar:deleted': 'calendar:event.deleted',
  'calendar:cancelled': 'calendar:event.deleted',
};

function canonicalName(name) {
  return LEGACY_EVENT_NAMES[name] || name;
}

function isKnownEvent(name) {
  return Object.prototype.hasOwnProperty.call(EVENT_CATALOG, name);
}

// ── Validação do envelope ─────────────────────────────────────────────────────

function isEnvelope(payload) {
  return validateEnvelope(payload).ok;
}

// Validação estrutural leve: exige o núcleo do envelope e `data` como objeto.
// NÃO exige que o nome esteja no catálogo — um pacote pode publicar um evento
// novo sem quebrar consumidores antigos, que ignoram campos desconhecidos.
function validateEnvelope(payload) {
  const errors = [];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, errors: ['payload precisa ser um objeto'] };
  }
  if (typeof payload.name !== 'string' || !payload.name) errors.push('name é obrigatório');
  if (typeof payload.version !== 'number') errors.push('version é obrigatório');
  if (typeof payload.occurredAt !== 'string' || Number.isNaN(Date.parse(payload.occurredAt))) {
    errors.push('occurredAt precisa ser ISO 8601 com fuso');
  }
  if (!payload.source || typeof payload.source !== 'object'
    || typeof payload.source.package !== 'string' || typeof payload.source.entityId !== 'string') {
    errors.push('source.package e source.entityId são obrigatórios');
  }
  if (!payload.data || typeof payload.data !== 'object' || Array.isArray(payload.data)) {
    errors.push('data precisa ser um objeto');
  }
  if (payload.actor !== undefined
    && (!payload.actor || typeof payload.actor !== 'object' || typeof payload.actor.type !== 'string')) {
    errors.push('actor, quando presente, precisa ter type');
  }
  if (payload.correlationId !== undefined && typeof payload.correlationId !== 'string') {
    errors.push('correlationId precisa ser string');
  }
  if (payload.idempotencyKey !== undefined && typeof payload.idempotencyKey !== 'string') {
    errors.push('idempotencyKey precisa ser string');
  }
  return { ok: errors.length === 0, errors };
}

// ── Entrega: anti-loop + changedFields (§3) ────────────────────────────────────
//
// Um gatilho `event` pode declarar `changedFields: ['dueAt']`: o flow só reage
// a eventos `*.updated` quando ao menos um desses campos mudou. Eventos
// `*.created` (e payloads legados, sem envelope) passam direto — o filtro só
// existe para conter reações a atualizações irrelevantes.
function shouldDeliver(workflow, payload) {
  if (!isEnvelope(payload)) return { deliver: true, reason: 'legado: sem envelope, entrega como antes' };
  const trigger = (workflow && workflow.trigger) || {};
  // Sem loop: um evento emitido por um flow nunca volta para o mesmo flow.
  if (payload.actor && payload.actor.type === 'flow' && payload.actor.id
    && workflow && workflow.id && payload.actor.id === workflow.id) {
    return { deliver: false, reason: 'anti-loop: evento emitido pelo próprio flow' };
  }
  const wanted = Array.isArray(trigger.changedFields) ? trigger.changedFields : [];
  if (wanted.length && typeof payload.name === 'string' && payload.name.endsWith('.updated')
    && Array.isArray(payload.data && payload.data.changedFields)) {
    const hit = payload.data.changedFields.some((field) => wanted.includes(field));
    return hit
      ? { deliver: true, reason: 'changedFields: campo de interesse mudou' }
      : { deliver: false, reason: 'changedFields: nenhum campo de interesse mudou' };
  }
  return { deliver: true, reason: 'ok' };
}

// ── Idempotência na entrega (§7) ──────────────────────────────────────────────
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

// ── Evento de falha (§7) ───────────────────────────────────────────────────────
//
// Quando um run esgota as tentativas, o Flows emite flows:execution.failed e
// registra no histórico — sem travar os outros assinantes do evento original.
function buildFailedEnvelope({ flowId, executionId, error, correlationId, occurredAt } = {}) {
  const corr = correlationId || `corr_${executionId || 'unknown'}`;
  return {
    id: `evt_${crypto.randomBytes(8).toString('hex')}`,
    name: 'flows:execution.failed',
    version: 1,
    occurredAt: occurredAt || new Date().toISOString(),
    source: { package: 'flows', entityId: String(flowId || '') },
    actor: { type: 'flow', id: String(flowId || '') },
    correlationId: corr,
    idempotencyKey: `flows:${flowId || ''}:failed:${executionId || ''}`,
    data: {
      flowId: String(flowId || ''),
      executionId: String(executionId || ''),
      error: String(error || 'erro desconhecido'),
      correlationId: corr,
    },
  };
}

module.exports = {
  EVENT_CATALOG,
  LEGACY_EVENT_NAMES,
  canonicalName,
  isKnownEvent,
  isEnvelope,
  validateEnvelope,
  shouldDeliver,
  isDuplicateDelivery,
  buildFailedEnvelope,
};
