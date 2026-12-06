'use strict';

// Contrato ThinkIac (Tasks + Calendar + Flows), especificação v1.0 — fase 3.
// O contrato vive no kernel do Lógos (`logos`, ThinkIac/ThinkIac#83) e o
// Flows o consome via lib/kernel-events.js (adaptador fino que re-exporta o
// kernel; lib/event-contract.js foi apagado). Cobre: envelope + catálogo do
// kernel, gatilho por evento com anti-loop / changedFields / deduplicação
// (index.js), retry do nó tool e emissão de flows:execution.failed
// (lib/graph-engine.js), e os três templates importáveis em
// flows/*.flow.json (desligados por padrão).
//
// Rodar: node --test packages/flows/test/thinkiac-integration.test.js
// (a partir da raiz do monorepo — templates.list varre packages/ atrás de
// *.flow.json, e o teste de dispatch exige um stub do módulo `logos` em
// node_modules/logos, fornecido pelo ambiente de teste do monorepo).
// O `logos` aqui precisa ser o kernel com o envelope canônico (#83): sem
// ele, lib/kernel-events.js falha no carregamento com mensagem explícita.

const assert = require('node:assert/strict');
const test = require('node:test');
const store = require('../lib/store');
const contract = require('../lib/kernel-events');
const kernel = require('logos');
const templates = require('../lib/templates');
const { runWorkflow, resumeWorkflow } = require('../lib/graph-engine');

function envelope(overrides = {}) {
  return {
    id: 'evt_test1',
    name: 'tasks:task.created',
    version: 1,
    occurredAt: '2026-12-05T14:30:00-03:00',
    source: { package: 'tasks', entityId: 'task_123' },
    actor: { type: 'user', id: 'user_1' },
    correlationId: 'corr_test1',
    idempotencyKey: 'tasks:task_123:created:1',
    data: { taskId: 'task_123', title: 'Escrever relatório', status: 'todo', dueAt: '2026-12-06T15:00:00-03:00', assigneeId: 'user_1', projectId: 'proj_1', priority: 'high' },
    ...overrides,
  };
}

// O motor persiste cada run; os testes usam runs em memória para não alterar
// o histórico real do usuário.
function memoryStore(t) {
  const runs = new Map();
  const original = {
    appendRun: store.appendRun,
    updateRun: store.updateRun,
    listRuns: store.listRuns,
  };
  store.appendRun = (run) => { runs.set(run.id, structuredClone(run)); return run; };
  store.updateRun = (id, patch) => {
    const next = { ...(runs.get(id) || {}), ...structuredClone(patch) };
    runs.set(id, next);
    return next;
  };
  store.listRuns = ({ workflowId } = {}) => {
    const all = [...runs.values()];
    const filtered = workflowId ? all.filter((r) => r.workflowId === workflowId) : all;
    return filtered.slice().reverse();
  };
  t.after(() => Object.assign(store, original));
  return runs;
}

// ── Contrato: catálogo e envelope ─────────────────────────────────────────────

test('catálogo do kernel tem os 8 eventos da especificação com o payload mínimo', () => {
  const expected = {
    'tasks:task.created': ['taskId', 'title', 'status', 'dueAt', 'assigneeId', 'projectId'],
    'tasks:task.updated': ['taskId', 'changedFields', 'previous', 'current'],
    'tasks:task.completed': ['taskId', 'title', 'completedAt', 'completedBy'],
    'tasks:task.deleted': ['taskId', 'title'],
    'calendar:event.created': ['eventId', 'title', 'startsAt', 'endsAt', 'attendeeIds'],
    'calendar:event.updated': ['eventId', 'changedFields', 'previous', 'current'],
    'calendar:event.deleted': ['eventId', 'title'],
    'flows:execution.failed': ['flowId', 'executionId', 'error', 'correlationId'],
  };
  // O catálogo é o do perfil (montado no boot a partir dos manifestos dos
  // pacotes instalados); o adaptador só o deriva, ao vivo.
  const entries = kernel.getEventCatalog().entries();
  assert.equal(entries.length, 8);
  assert.equal(contract.getEventCatalog(), kernel.getEventCatalog());
  for (const [name, fields] of Object.entries(expected)) {
    const entry = entries.find((e) => e.name === name);
    assert.ok(entry, `evento ausente no kernel: ${name}`);
    assert.ok(contract.isKnownEvent(name), `evento ausente: ${name}`);
    for (const field of fields) {
      assert.ok(entry.data.includes(field), `${name}: campo mínimo ausente: ${field}`);
      assert.ok(contract.EVENT_CATALOG[name].data.includes(field), `${name}: campo mínimo ausente no adaptador: ${field}`);
    }
  }
  assert.equal(Object.keys(contract.EVENT_CATALOG).length, 8);
  // catalogEntryFor resolve a partir do catálogo do perfil.
  assert.equal(kernel.catalogEntryFor('tasks:task.created').name, 'tasks:task.created');
  assert.equal(kernel.catalogEntryFor('tasks:task.archived'), null);
  assert.equal(contract.catalogEntryFor('calendar:event.created').name, 'calendar:event.created');
});

test('EVENT_CATALOG acompanha o catálogo do perfil (visão viva, não instantâneo)', (t) => {
  // Prova que o adaptador deriva do catálogo do kernel a cada acesso: um
  // perfil sem Calendar não tem calendar:event.* no adaptador, e o perfil
  // completo volta ao final. Pula quando o `logos` do ambiente não expõe
  // o registro explícito (o kernel real expõe; ver #83).
  if (typeof kernel.resetEventCatalog !== 'function' || typeof kernel.registerDomainEvents !== 'function') {
    t.skip('logos sem registerDomainEvents/resetEventCatalog neste ambiente');
    return;
  }
  const saved = kernel.getEventCatalog().entries();
  try {
    kernel.resetEventCatalog();
    kernel.registerDomainEvents('tasks', [
      { name: 'tasks:task.created', entity: 'task', action: 'created', legacy: 'tasks:created', data: ['taskId', 'title', 'status', 'dueAt', 'assigneeId', 'projectId'], description: 'Tarefa criada' },
    ]);
    assert.equal(Object.keys(contract.EVENT_CATALOG).length, 1);
    assert.equal(contract.EVENT_CATALOG['tasks:task.created'].data.includes('taskId'), true);
    assert.equal(contract.isKnownEvent('calendar:event.created'), false);
    assert.equal(contract.isKnownEvent('tasks:task.created'), true);
  } finally {
    // Restaura o perfil completo para os testes seguintes.
    kernel.resetEventCatalog();
    for (const entry of saved) {
      kernel.registerDomainEvents(entry.package, [{ ...entry }]);
    }
  }
  assert.equal(Object.keys(contract.EVENT_CATALOG).length, 8);
  assert.equal(contract.isKnownEvent('calendar:event.created'), true);
});

test('adaptador re-exporta o kernel (não duplica o contrato)', () => {
  assert.equal(contract.validateCanonicalEvent, kernel.validateCanonicalEvent);
  assert.equal(contract.isCanonicalEnvelope, kernel.isCanonicalEnvelope);
  assert.equal(contract.buildExecutionFailedEvent, kernel.buildExecutionFailedEvent);
  assert.equal(contract.buildCanonicalEvent, kernel.buildCanonicalEvent);
  assert.equal(contract.LEGACY_EVENT_NAMES, kernel.LEGACY_EVENT_NAMES);
  assert.equal(contract.getEventCatalog, kernel.getEventCatalog);
  assert.equal(contract.EventCatalog, kernel.EventCatalog);
  assert.equal(contract.EVENT_ENVELOPE_VERSION, 1);
});

test('envelope válido passa; payload legado não é envelope mas continua entregável', () => {
  assert.equal(kernel.isCanonicalEnvelope(envelope()), true);
  assert.equal(contract.isEnvelope(envelope()), true);
  assert.deepEqual(kernel.validateCanonicalEvent(envelope()).errors, []);
  assert.deepEqual(contract.validateEnvelope(envelope()).errors, []);
  assert.equal(contract.isEnvelope({ title: 'x', dueDate: '2026-12-06' }), false);
  assert.ok(contract.validateEnvelope({ name: 'tasks:task.created' }).errors.length > 0);
  // Nome fora do catálogo: o duck-type ainda o reconhece como envelope
  // (compatibilidade futura), mas a validação estrita do kernel o rejeita.
  assert.equal(contract.isEnvelope(envelope({ name: 'tasks:task.archived' })), true);
  assert.ok(contract.validateEnvelope(envelope({ name: 'tasks:task.archived' })).errors.length > 0);
  // Nomes antigos mapeiam para o canônico (referência de migração).
  assert.equal(contract.canonicalName('tasks:created'), 'tasks:task.created');
  assert.equal(contract.canonicalName('calendar:created'), 'calendar:event.created');
  assert.equal(kernel.canonicalNameForLegacy('tasks:created'), 'tasks:task.created');
  assert.equal(kernel.canonicalNameForLegacy('tasks:task.created'), null);
  assert.equal(contract.canonicalName('tasks:task.created'), 'tasks:task.created');
});

test('kernel: builder monta *.updated com changedFields e rejeita updated sem mudança', () => {
  const updated = kernel.buildCanonicalEvent({
    name: 'tasks:task.updated',
    entityId: 'task_123',
    data: { taskId: 'task_123' },
    before: { dueAt: '2026-12-06T15:00:00-03:00', title: 'Escrever relatório' },
    after: { dueAt: '2026-12-07T10:00:00-03:00', title: 'Escrever relatório' },
  });
  assert.deepEqual(updated.changedFields, ['dueAt']);
  assert.deepEqual(updated.data.changedFields, ['dueAt']);
  assert.deepEqual(updated.data.previous, { dueAt: '2026-12-06T15:00:00-03:00' });
  assert.deepEqual(updated.data.current, { dueAt: '2026-12-07T10:00:00-03:00' });
  assert.deepEqual(kernel.validateCanonicalEvent(updated).errors, []);
  assert.throws(
    () => kernel.buildCanonicalEvent({
      name: 'tasks:task.updated', entityId: 'task_123', data: { taskId: 'task_123' },
      before: { dueAt: '2026-12-06T15:00:00-03:00' },
      after: { dueAt: '2026-12-06T15:00:00-03:00' },
    }),
    /sem mudança no modelo compartilhado/,
  );
  // updated sem changedFields não valida no kernel.
  const noChanged = envelope({
    name: 'tasks:task.updated',
    idempotencyKey: 'tasks:task_123:updated:1',
    data: { taskId: 'task_123', changedFields: [], previous: {}, current: {} },
  });
  assert.ok(kernel.validateCanonicalEvent(noChanged).errors.length > 0);
});

test('shouldDeliver: anti-loop, changedFields e passthrough legado', () => {
  const wf = { id: 'wf_1', trigger: { type: 'event', changedFields: ['dueAt'] } };

  // Legado (sem envelope): entrega como antes.
  assert.equal(contract.shouldDeliver(wf, { title: 'x' }).deliver, true);

  // Anti-loop: evento emitido pelo próprio flow não volta para ele.
  const loop = envelope({ actor: { type: 'flow', id: 'wf_1' } });
  assert.equal(contract.shouldDeliver(wf, loop).deliver, false);
  // Anti-loop também via data.originFlowId (predicado do kernel).
  const loopOrigin = envelope({ data: { originFlowId: 'wf_1' } });
  assert.equal(contract.shouldDeliver(wf, loopOrigin).deliver, false);
  assert.equal(contract.shouldDeliver(wf, envelope({ data: { originFlowId: 'wf_2' } })).deliver, true);
  // Outro flow, ou ator usuário/agente: entrega.
  assert.equal(contract.shouldDeliver(wf, envelope({ actor: { type: 'flow', id: 'wf_2' } })).deliver, true);
  assert.equal(contract.shouldDeliver(wf, envelope()).deliver, true);

  // changedFields só filtra eventos *.updated.
  const updatedOther = envelope({
    name: 'tasks:task.updated',
    data: { taskId: 'task_123', changedFields: ['title'], previous: {}, current: {} },
  });
  assert.equal(contract.shouldDeliver(wf, updatedOther).deliver, false);
  const updatedDue = envelope({
    name: 'tasks:task.updated',
    data: { taskId: 'task_123', changedFields: ['title', 'dueAt'], previous: {}, current: {} },
  });
  assert.equal(contract.shouldDeliver(wf, updatedDue).deliver, true);
  // created ignora o filtro mesmo com changedFields configurado.
  assert.equal(contract.shouldDeliver(wf, envelope()).deliver, true);
});

test('isDuplicateDelivery detecta reentrega pela idempotencyKey', (t) => {
  const runs = memoryStore(t);
  const wfId = 'wf_dup';
  assert.equal(contract.isDuplicateDelivery(store, wfId, 'tasks:task_123:created:1'), false);
  runs.set('run_1', { id: 'run_1', workflowId: wfId, input: envelope() });
  assert.equal(contract.isDuplicateDelivery(store, wfId, 'tasks:task_123:created:1'), true);
  assert.equal(contract.isDuplicateDelivery(store, wfId, 'outra-chave'), false);
  assert.equal(contract.isDuplicateDelivery(store, 'wf_outro', 'tasks:task_123:created:1'), false);
});

test('buildFailedEnvelope monta o evento flows:execution.failed do catálogo do kernel', () => {
  const env = contract.buildFailedEnvelope({
    flowId: 'wf_1', executionId: 'run_9', error: 'tool falhou', correlationId: 'corr_1',
  });
  assert.equal(env.name, 'flows:execution.failed');
  assert.equal(env.version, 1);
  assert.equal(env.source.package, 'flows');
  assert.equal(env.source.entityId, 'wf_1');
  assert.equal(env.actor.type, 'flow');
  assert.equal(env.correlationId, 'corr_1');
  assert.equal(env.idempotencyKey, 'flows:wf_1:failed:run_9');
  assert.deepEqual(env.data, { flowId: 'wf_1', executionId: 'run_9', error: 'tool falhou', correlationId: 'corr_1' });
  assert.equal(contract.isEnvelope(env), true);
  // O envelope montado pelo kernel passa na validação estrita do kernel.
  assert.deepEqual(kernel.validateCanonicalEvent(env).errors, []);
  // O builder do kernel monta o mesmo evento (o alias só preserva o nome da Fase 1).
  const direct = kernel.buildExecutionFailedEvent({
    flowId: 'wf_1', executionId: 'run_9', error: 'tool falhou', correlationId: 'corr_1',
  });
  assert.equal(direct.name, env.name);
  assert.equal(direct.idempotencyKey, env.idempotencyKey);
  assert.deepEqual(direct.data, env.data);
});

test('normalizeTrigger preserva events[] e changedFields do gatilho', () => {
  const trigger = store.normalizeTrigger({
    type: 'event',
    events: ['tasks:task.created', 'tasks:task.updated'],
    changedFields: ['dueAt'],
  });
  assert.deepEqual(trigger.events, ['tasks:task.created', 'tasks:task.updated']);
  assert.equal(trigger.event, 'tasks:task.created');
  assert.deepEqual(trigger.changedFields, ['dueAt']);
  // Gatilho de um evento só continua como antes.
  const single = store.normalizeTrigger({ type: 'event', event: 'tasks:task.completed' });
  assert.equal(single.event, 'tasks:task.completed');
  assert.equal(single.events, undefined);
});

// ── Templates importáveis ─────────────────────────────────────────────────────

const TEMPLATE_IDS = [
  'flows/flows/prazo-vira-foco.flow.json',
  'flows/flows/evento-vira-preparo.flow.json',
  'flows/flows/conclusao-avisa-e-arquiva.flow.json',
];

test('os três templates são descobertos, nascem desligados e duráveis', () => {
  const ids = templates.list({ force: true }).map((template) => template.id);
  for (const id of TEMPLATE_IDS) assert.ok(ids.includes(id), `template ausente: ${id}`);

  const focus = templates.instantiate('flows/flows/prazo-vira-foco.flow.json');
  assert.equal(focus.enabled, false);
  assert.equal(focus.executionMode, 'durable');
  assert.deepEqual(focus.trigger.events, ['tasks:task.created', 'tasks:task.updated']);
  assert.deepEqual(focus.trigger.changedFields, ['dueAt']);

  const prep = templates.instantiate('flows/flows/evento-vira-preparo.flow.json');
  assert.equal(prep.enabled, false);
  assert.equal(prep.trigger.event, 'calendar:event.created');

  const done = templates.instantiate('flows/flows/conclusao-avisa-e-arquiva.flow.json');
  assert.equal(done.enabled, false);
  assert.equal(done.trigger.event, 'tasks:task.completed');
});

test('templates expõem as configurações da especificação como variáveis soltas', () => {
  const focus = templates.instantiate('flows/flows/prazo-vira-foco.flow.json', {
    values: { focusDurationMinutes: 90, includedPriorities: 'high' },
  });
  assert.equal(focus.nodes.find((n) => n.id === 'focusDurationMinutes').config.value, 90);
  assert.equal(focus.nodes.find((n) => n.id === 'includedPriorities').config.value, 'high');

  const prep = templates.instantiate('flows/flows/evento-vira-preparo.flow.json', {
    values: { minAdvanceHours: 6, prepHoursBefore: 1, boardId: 'b1', columnId: 'c1' },
  });
  assert.equal(prep.nodes.find((n) => n.id === 'minAdvanceHours').config.value, 6);
  assert.equal(prep.nodes.find((n) => n.id === 'boardId').config.value, 'b1');

  const done = templates.instantiate('flows/flows/conclusao-avisa-e-arquiva.flow.json', {
    values: { archiveAfterHours: 12, archiveColumn: 'Concluído' },
  });
  assert.equal(done.nodes.find((n) => n.id === 'archiveAfterHours').config.value, 12);
  assert.equal(done.nodes.find((n) => n.id === 'archiveColumn').config.value, 'Concluído');
});

test('templates publicam layout de canvas legível (posição única por nó)', () => {
  for (const id of TEMPLATE_IDS) {
    const workflow = templates.instantiate(id);
    const occupied = new Set();
    for (const node of workflow.nodes) {
      assert.ok(Number.isFinite(node.position?.x), `${id}: ${node.id} sem x`);
      assert.ok(Number.isFinite(node.position?.y), `${id}: ${node.id} sem y`);
      const key = `${node.position.x}:${node.position.y}`;
      assert.ok(!occupied.has(key), `${id}: ${node.id} sobrepõe outro nó em ${key}`);
      occupied.add(key);
    }
    // Toda aresta aponta para nós existentes.
    const nodeIds = new Set(workflow.nodes.map((n) => n.id));
    for (const edge of workflow.edges) {
      assert.ok(nodeIds.has(edge.from), `${id}: aresta de ${edge.from} inexistente`);
      assert.ok(nodeIds.has(edge.to), `${id}: aresta para ${edge.to} inexistente`);
    }
  }
});

// ── Execução dos templates (tools stubadas) ───────────────────────────────────

test('Prazo vira foco: cria um bloqueio de 60 min terminando em dueAt', async (t) => {
  memoryStore(t);
  const workflow = templates.instantiate('flows/flows/prazo-vira-foco.flow.json');
  const calls = [];
  const deps = {
    runTool: async (pkg, name, args) => { calls.push({ pkg, name, args }); return { success: true, id: 'evt_1' }; },
  };
  const run = await runWorkflow(workflow, envelope(), {}, deps);
  assert.equal(run.status, 'ok');
  assert.equal(calls.length, 1);
  assert.deepEqual(
    { pkg: calls[0].pkg, name: calls[0].name },
    { pkg: 'calendar', name: 'calendar_createEvent' },
  );
  assert.equal(calls[0].args.title, 'Foco: Escrever relatório');
  // Mesmo instante que dueAt (o script normaliza para ISO com Z — válido pelo contrato).
  assert.equal(Date.parse(calls[0].args.endAt), Date.parse('2026-12-06T15:00:00-03:00'));
  assert.equal(Date.parse(calls[0].args.startAt), Date.parse('2026-12-06T14:00:00-03:00'));
  assert.ok(calls[0].args.tags.includes('source-task:task_123'));
});

test('Prazo vira foco: tarefa atualizada com calendarEventId atualiza o mesmo evento', async (t) => {
  memoryStore(t);
  const workflow = templates.instantiate('flows/flows/prazo-vira-foco.flow.json');
  const calls = [];
  const deps = {
    runTool: async (pkg, name, args) => { calls.push({ pkg, name, args }); return { success: true }; },
  };
  const updated = envelope({
    name: 'tasks:task.updated',
    idempotencyKey: 'tasks:task_123:updated:2',
    data: {
      taskId: 'task_123', changedFields: ['dueAt'], previous: { dueAt: '2026-12-06T15:00:00-03:00' },
      current: { dueAt: '2026-12-07T10:00:00-03:00' }, dueAt: '2026-12-07T10:00:00-03:00',
      calendarEventId: 'evt_1', title: 'Escrever relatório', status: 'todo', priority: 'high',
    },
  });
  const run = await runWorkflow(workflow, updated, {}, deps);
  assert.equal(run.status, 'ok');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'calendar_updateEvent');
  assert.equal(calls[0].args.id, 'evt_1');
  assert.equal(Date.parse(calls[0].args.endAt), Date.parse('2026-12-07T10:00:00-03:00'));
});

test('Prazo vira foco: tarefa concluída ou de prioridade baixa não cria bloqueio', async (t) => {
  memoryStore(t);
  const workflow = templates.instantiate('flows/flows/prazo-vira-foco.flow.json');
  const calls = [];
  const deps = { runTool: async () => { calls.push(1); return { success: true }; } };
  const done = await runWorkflow(workflow, envelope({
    data: { taskId: 'task_123', title: 'x', status: 'done', dueAt: '2026-12-06T15:00:00-03:00', priority: 'high' },
  }), {}, deps);
  assert.equal(done.status, 'ok');
  const low = await runWorkflow(workflow, envelope({
    data: { taskId: 'task_123', title: 'x', status: 'todo', dueAt: '2026-12-06T15:00:00-03:00', priority: 'low' },
  }), {}, deps);
  assert.equal(low.status, 'ok');
  assert.deepEqual(calls, []);
});

test('Evento vira preparo: reunião com participantes gera uma tarefa 2h antes', async (t) => {
  memoryStore(t);
  const workflow = templates.instantiate('flows/flows/evento-vira-preparo.flow.json', {
    values: { boardId: 'b1', columnId: 'c1' },
  });
  const calls = [];
  const deps = {
    runTool: async (pkg, name, args) => { calls.push({ pkg, name, args }); return { success: true, id: 'task_9' }; },
  };
  const startsAt = new Date(Date.now() + 6 * 3600000).toISOString();
  const dueAt = new Date(Date.parse(startsAt) - 2 * 3600000).toISOString();
  const run = await runWorkflow(workflow, envelope({
    name: 'calendar:event.created',
    source: { package: 'calendar', entityId: 'evt_5' },
    idempotencyKey: 'calendar:evt_5:created:1',
    data: { eventId: 'evt_5', title: 'Revisão trimestral', startsAt, endsAt: new Date(Date.parse(startsAt) + 3600000).toISOString(), attendeeIds: ['user_1', 'user_2'], kind: 'meeting', location: 'Sala 3' },
  }), {}, deps);
  assert.equal(run.status, 'ok');
  assert.equal(calls.length, 1);
  assert.deepEqual({ pkg: calls[0].pkg, name: calls[0].name }, { pkg: 'tasks', name: 'createTask' });
  assert.equal(calls[0].args.title, 'Preparar: Revisão trimestral');
  assert.equal(calls[0].args.dueDate, dueAt);
  assert.equal(calls[0].args.boardId, 'b1');
  assert.ok(calls[0].args.tags.includes('source-event:evt_5'));
});

test('Evento vira preparo: sem antecedência mínima ou sem outros participantes não cria', async (t) => {
  memoryStore(t);
  const workflow = templates.instantiate('flows/flows/evento-vira-preparo.flow.json', {
    values: { boardId: 'b1', columnId: 'c1' },
  });
  const calls = [];
  const deps = { runTool: async () => { calls.push(1); return { success: true }; } };
  const soon = new Date(Date.now() + 3600000).toISOString();
  await runWorkflow(workflow, envelope({
    name: 'calendar:event.created',
    data: { eventId: 'evt_6', title: 'Sync', startsAt: soon, endsAt: soon, attendeeIds: ['user_1', 'user_2'], kind: 'meeting' },
  }), {}, deps);
  const alone = new Date(Date.now() + 6 * 3600000).toISOString();
  await runWorkflow(workflow, envelope({
    name: 'calendar:event.created',
    data: { eventId: 'evt_7', title: 'Foco solo', startsAt: alone, endsAt: alone, attendeeIds: ['user_1'], kind: 'meeting' },
  }), {}, deps);
  assert.deepEqual(calls, []);
});

test('Conclusão avisa e arquiva: Telegram sai e o arquivo aguarda 24h duráveis', async (t) => {
  const runs = memoryStore(t);
  const workflow = templates.instantiate('flows/flows/conclusao-avisa-e-arquiva.flow.json');
  const calls = [];
  const deps = {
    runTool: async (pkg, name, args) => { calls.push({ pkg, name, args }); return { success: true }; },
  };
  const first = await runWorkflow(workflow, envelope({
    name: 'tasks:task.completed',
    idempotencyKey: 'tasks:task_123:completed:1',
    data: { taskId: 'task_123', title: 'Escrever relatório', completedAt: '2026-12-05T14:30:00-03:00', completedBy: 'user_1' },
  }), {}, deps);
  assert.equal(first.status, 'waiting');
  assert.equal(calls.length, 1);
  assert.deepEqual({ pkg: calls[0].pkg, name: calls[0].name }, { pkg: 'telegram', name: 'telegramSendMessage' });
  assert.equal(calls[0].args.text, 'Tarefa concluída: Escrever relatório');
  assert.ok(Date.parse(first.wakeAt) - Date.now() > 23 * 3600000, 'wakeAt ~24h à frente');

  const resumed = await resumeWorkflow(workflow, { ...runs.get(first.id), wakeAt: new Date(Date.now() - 1).toISOString() }, {}, deps);
  assert.equal(resumed.status, 'ok');
  assert.equal(calls.length, 2);
  assert.deepEqual({ pkg: calls[1].pkg, name: calls[1].name }, { pkg: 'tasks', name: 'moveTask' });
  assert.equal(calls[1].args.id, 'task_123');
  assert.equal(calls[1].args.column, 'Arquivado');
});

test('Conclusão avisa e arquiva: falha no Telegram não bloqueia o arquivo', async (t) => {
  const runs = memoryStore(t);
  const workflow = templates.instantiate('flows/flows/conclusao-avisa-e-arquiva.flow.json');
  const calls = [];
  const deps = {
    runTool: async (pkg, name) => {
      if (pkg === 'telegram') throw new Error('bot desconectado');
      calls.push({ pkg, name });
      return { success: true };
    },
  };
  const first = await runWorkflow(workflow, envelope({
    name: 'tasks:task.completed',
    data: { taskId: 'task_123', title: 'Escrever relatório', completedAt: '2026-12-05T14:30:00-03:00', completedBy: 'user_1' },
  }), {}, deps);
  // O erro do Telegram foi tratado pelo ramo `error`: o run aguarda o arquivo.
  assert.equal(first.status, 'waiting');
  const resumed = await resumeWorkflow(workflow, { ...runs.get(first.id), wakeAt: new Date(Date.now() - 1).toISOString() }, {}, deps);
  assert.equal(resumed.status, 'ok');
  assert.deepEqual(calls, [{ pkg: 'tasks', name: 'moveTask' }]);
});

// ── Motor: retry, falha e origem ──────────────────────────────────────────────

test('nó tool tenta até 3 vezes com espera crescente e desiste com o último erro', async (t) => {
  memoryStore(t);
  const attempts = [];
  const wf = {
    id: 'wf_retry', name: 'Retry', executionMode: 'best-effort', trigger: { type: 'manual' },
    nodes: [
      { id: 'start', type: 'trigger', name: 'Início' },
      { id: 'effect', type: 'tool', name: 'Efeito', config: { package: 'x', name: 'send', args: {}, retries: 2, retryDelayMs: 5 } },
    ],
    edges: [{ from: 'start', to: 'effect' }],
  };
  const deps = {
    runTool: async () => {
      attempts.push(Date.now());
      if (attempts.length < 3) throw new Error('transitório');
      return { success: true };
    },
  };
  const run = await runWorkflow(wf, {}, {}, deps);
  assert.equal(run.status, 'ok');
  assert.equal(attempts.length, 3);

  attempts.length = 0;
  const failing = {
    runTool: async () => { attempts.push(1); throw new Error('sempre falha'); },
  };
  const failed = await runWorkflow(wf, {}, {}, failing);
  assert.equal(failed.status, 'error');
  assert.equal(attempts.length, 3, '1 tentativa + 2 retries');
});

test('run com erro emite flows:execution.failed com o correlationId da cadeia', async (t) => {
  memoryStore(t);
  const emitted = [];
  const wf = {
    id: 'wf_fail', name: 'Falha', executionMode: 'best-effort', trigger: { type: 'event', event: 'tasks:task.created' },
    nodes: [
      { id: 'start', type: 'trigger', name: 'Início' },
      { id: 'boom', type: 'tool', name: 'Boom', config: { package: 'x', name: 'boom', args: {} } },
    ],
    edges: [{ from: 'start', to: 'boom' }],
  };
  const deps = {
    runTool: async () => { throw new Error('tool quebrou'); },
    emit: async (event, payload) => { emitted.push({ event, payload }); },
  };
  const run = await runWorkflow(wf, envelope(), {}, deps);
  assert.equal(run.status, 'error');
  assert.equal(run.correlationId, 'corr_test1');
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].event, 'flows:execution.failed');
  assert.equal(emitted[0].payload.name, 'flows:execution.failed');
  assert.equal(emitted[0].payload.data.flowId, 'wf_fail');
  assert.equal(emitted[0].payload.data.executionId, run.id);
  assert.match(emitted[0].payload.data.error, /tool quebrou/);
  assert.equal(emitted[0].payload.data.correlationId, 'corr_test1');
});

test('nó emit carimba origem do flow e herda o correlationId do disparo', async (t) => {
  memoryStore(t);
  const emitted = [];
  const wf = {
    id: 'wf_emit', name: 'Emite', executionMode: 'best-effort', trigger: { type: 'event', event: 'tasks:task.created' },
    nodes: [
      { id: 'start', type: 'trigger', name: 'Início' },
      { id: 'out', type: 'emit', name: 'Emitir', config: { event: 'tasks:task.completed', payload: { data: { taskId: 'task_123' } } } },
    ],
    edges: [{ from: 'start', to: 'out' }],
  };
  const deps = { emit: async (event, payload) => { emitted.push({ event, payload }); } };
  const run = await runWorkflow(wf, envelope(), {}, deps);
  assert.equal(run.status, 'ok');
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].payload.actor.type, 'flow');
  assert.equal(emitted[0].payload.actor.id, 'wf_emit');
  assert.equal(emitted[0].payload.originFlowId, 'wf_emit');
  assert.equal(emitted[0].payload.correlationId, 'corr_test1');
});

// ── Dispatch por evento (exige o stub `logos` do ambiente de teste) ───────────

test('dispatch: envelope entrega, reentrega deduplica, loop e changedFields barram', async (t) => {
  // Só roda com o stub do módulo `logos` do ambiente de teste (que expõe os
  // handlers inscritos no bus). Sem ele, o dispatch real não é testável aqui.
  let logosStub = null;
  try { logosStub = require('logos'); } catch { /* sem logos neste ambiente */ }
  const handlers = (logosStub && logosStub.__testHandlers) || globalThis.__testBusHandlers;
  if (!handlers) {
    t.skip('stub do módulo logos ausente neste ambiente');
    return;
  }
  const flowsIndex = require('../index');
  // O motor de tempo do index.js cria um interval; libera o loop do teste.
  for (const key of Object.keys(globalThis)) {
    if (key.includes('timeEngine') && globalThis[key] && globalThis[key].interval) {
      clearInterval(globalThis[key].interval);
    }
  }
  const runs = memoryStore(t);

  // Workflows em memória: o teste não toca workflows.json do usuário.
  const wf = {
    id: 'wf_dispatch_test',
    name: 'Dispatch teste',
    enabled: true,
    executionMode: 'best-effort',
    trigger: store.normalizeTrigger({ type: 'event', events: ['tasks:task.created', 'tasks:task.updated'], changedFields: ['dueAt'] }),
    nodes: [{ id: 'start', type: 'trigger', name: 'Início', config: {}, position: { x: 0, y: 0 } }],
    edges: [],
  };
  const originalList = store.listWorkflows;
  const originalGet = store.getWorkflow;
  store.listWorkflows = () => [{ ...wf }];
  store.getWorkflow = (id) => (id === wf.id ? { ...wf } : null);
  t.after(() => { store.listWorkflows = originalList; store.getWorkflow = originalGet; });

  flowsIndex.rebuildSubscriptions();
  t.after(() => flowsIndex.rebuildSubscriptions());

  const waitFor = async (predicate, label) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(predicate(), `timeout aguardando: ${label}`);
  };
  const count = () => [...runs.values()].filter((r) => r.workflowId === wf.id).length;
  const fire = async (pattern, payload, expectedCount, label) => {
    const list = handlers.get(pattern) || [];
    assert.ok(list.length, `nenhuma inscrição para ${pattern}`);
    for (const handler of list) await handler(payload);
    await waitFor(() => count() === expectedCount, label);
  };

  await fire('tasks:task.created', envelope(), 1, 'primeira entrega cria um run');
  await fire('tasks:task.created', envelope(), 1, 'reentrega com a mesma idempotencyKey não duplica');
  await fire('tasks:task.created', envelope({ actor: { type: 'flow', id: wf.id } }), 1, 'evento do próprio flow não reentra (anti-loop)');
  await fire('tasks:task.updated', envelope({
    name: 'tasks:task.updated',
    idempotencyKey: 'tasks:task_123:updated:9',
    data: { taskId: 'task_123', changedFields: ['title'], previous: {}, current: {} },
  }), 1, 'updated sem dueAt não dispara (changedFields)');
  await fire('tasks:task.updated', envelope({
    name: 'tasks:task.updated',
    idempotencyKey: 'tasks:task_123:updated:10',
    data: { taskId: 'task_123', changedFields: ['dueAt'], previous: {}, current: {} },
  }), 2, 'updated com dueAt dispara');
});
