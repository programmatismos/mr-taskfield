/*
 * Drafts for the task form and advice for a list of tasks, made with the user's
 * own provider key.
 *
 * The primary key is the one used, so changing the primary in Settings changes
 * which provider answers here, and the model is the one saved with that key. The
 * reply is asked for as JSON and checked before it reaches the app: a model that
 * writes prose around its JSON cannot fill a field with something the app did not
 * ask for, and a task id it invented is dropped.
 *
 * Nothing here touches the task tables. A draft is returned to the client, and the
 * person approves each part before anything changes. Ask AI can also propose task
 * edits (with steps) and new tasks; the client saves only the parts the person ticks.
 */
import { HttpError } from './db.js';
import { primaryKeyFor } from './keys.js';

const TIMEOUT_MS = 90_000;
const KINDS = ['task', 'goal', 'note', 'reminder', 'dependencies', 'next'];
const MAX_CANDIDATES = 40;
const MAX_SCOPE = 80;

const SHAPES = {
  task: '{"title": string, "description": string, "urgency": 1-10, "value": 1-10, "interest": 1-10, "influence": 1-10, "goalHorizon": "short_term" | "ongoing" | "long_term", "duration": whole minutes, "steps": [string], "dueAt": "YYYY-MM-DDTHH:MM" or null, "reminderMode": "off" | "due_time" | "before_1h" | "before_1d"}',
  goal: '{"title": string, "description": the outcome in one or two sentences, "goalHorizon": "ongoing" | "long_term", "urgency": 1-10, "value": 1-10, "interest": 1-10, "influence": 1-10, "steps": [string], "dueAt": "YYYY-MM-DDTHH:MM" or null}',
  note: '{"note": string}',
  reminder: '{"dueAt": "YYYY-MM-DDTHH:MM" or null, "reminderMode": "off" | "due_time" | "before_1h" | "before_1d"}',
  dependencies: '{"dependsOn": [ids from the list], "reason": one short sentence}',
  next: '{"answer": one to three sentences, "picks": [{"id": an id from the list, "why": one short sentence}], "edits": [{"id": an id from the list, "why": one short sentence, and any of "title": string, "description": string, "urgency": 1-10, "value": 1-10, "interest": 1-10, "influence": 1-10, "goalHorizon": "short_term" | "ongoing" | "long_term", "duration": whole minutes, "dueAt": "YYYY-MM-DDTHH:MM", "steps": [{"title": string, "estimatedMinutes": whole minutes, "done": true | false}], "dependsOn": [ids from the task list]}], "creates": [{"fieldId": an id from the fields list, "title": string, "description": string, "urgency": 1-10, "value": 1-10, "interest": 1-10, "influence": 1-10, "goalHorizon": "short_term" | "ongoing" | "long_term", "duration": whole minutes, "steps": [{"title": string, "estimatedMinutes": whole minutes}], "dueAt": "YYYY-MM-DDTHH:MM"}]}',
};

const ASKS = {
  task: 'Draft the task fields from this request.',
  goal: 'Draft this goal as a task with the outcome in the description and a long horizon.',
  note: 'Draft one short note to add to this task.',
  reminder: 'Pick a due moment and a reminder mode for this task.',
  dependencies: 'Name the tasks from the list that this task must wait for.',
  next: 'Answer the request from this list of open tasks and the fields list. You can answer, pick tasks, edit tasks and create tasks when the request asks for it.',
};

/* ---------- input ---------- */

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const list = (value, max) => (Array.isArray(value) ? value.slice(0, max) : []);

/* ---------- prompt ---------- */

function systemFor(kind) {
  const lines = [
    'You help one person keep a task list.',
    'Reply with one JSON object and nothing else: no prose, no code fence.',
    `Shape: ${SHAPES[kind]}.`,
  ];
  if (kind === 'dependencies') {
    lines.push(
      'Use only ids from the list, exactly as given.',
      'A task belongs in the list only when it must be finished before this one can start; a task that is merely related does not.',
      'Fewer is better, and an empty list is a fair answer.',
    );
  } else if (kind === 'next') {
    lines.push(
      'Use only ids from the list, exactly as given.',
      'Weigh the scores, due dates, blockers and effort, and follow the criteria in the request.',
      'Use the dependency links: a task that waits for an open task cannot start yet, and a task that many open tasks wait on is a bottleneck. Fields connect when a task in one field waits for a task in a different field. Name tasks and fields in words, never ids.',
      'answer names the one to start and the reason; picks holds at most five tasks, best first.',
      'Write task titles in the answer and in every why, never the ids.',
      'Put a change to an existing task in edits: the id, a short why, and only the keys that change. An empty list is a fair answer.',
      'An edit can change the title, description, scores, goalHorizon, duration, dueAt, dependsOn or steps. steps is the full new step list for that task: give each step its title, optional estimatedMinutes, and done only when the completion changes; leave done out to keep a step as it is.',
      'Suggest an edit only when it makes the task better for the request: never set scores low or to 1 to push a task down, and a new due date must be in the future.',
      'Put a new task in creates only when the request asks to add one. Use a fieldId from the fields list. New tasks start open: mark their steps with titles and optional minutes, not done.',
      'A request that only asks a question gets no edits and no creates.',
      `dueAt is local wall-clock time with no time zone. Today is ${new Date().toISOString().slice(0, 16)}.`,
    );
  } else {
    lines.push(
      'Scores are whole numbers from 1 to 10, where 10 is strongest; duration is whole minutes.',
      'goalHorizon is short_term for days to weeks, ongoing for a habit, long_term for months.',
      `dueAt is local wall-clock time with no time zone. Today is ${new Date().toISOString().slice(0, 16)}.`,
      'Write in the language of the request. Keep the title short and concrete. Leave out a key rather than guess.',
    );
  }
  lines.push('The person reviews and edits everything before it is saved.');
  return lines.join(' ');
}

function userFor(kind, prompt, context, data, fields = []) {
  const bits = [];
  if (context.field) bits.push(`Field: ${context.field}`);
  if (context.title) bits.push(`Current title: ${context.title}`);
  if (context.description) bits.push(`Current description: ${context.description}`);
  if (context.focus) bits.push(`Focus: ${context.focus}`);

  if (kind === 'dependencies') {
    bits.push('Tasks to choose from:');
    for (const row of data) bits.push(`- ${row.id}: ${row.title}${row.field ? ` (${row.field})` : ''}`);
  }
  if (kind === 'next') {
    const byId = new Map(data.map((t) => [t.id, t.title]));
    const titleOf = (x) => byId.get(x) || '';
    if (fields.length) {
      bits.push('Fields:');
      for (const field of fields) bits.push(`- ${field.id}: ${field.name}`);
    }
    bits.push('Open tasks:');
    for (const task of data) {
      const detail = [
        ['urgency', task.urgency], ['value', task.value], ['interest', task.interest], ['influence', task.influence],
      ].filter(([, value]) => value !== null).map(([name, value]) => `${name} ${value}`)
        .concat([
          task.duration ? `${task.duration} min` : '',
          task.dueAt ? `due ${task.dueAt}` : '',
          task.horizon,
          task.blocked ? 'blocked by an open task' : '',
          task.dependsOn?.length ? `waits for ${task.dependsOn.map((x) => titleOf(x)).filter(Boolean).join(', ')}` : '',
          task.waitingCount ? `${task.waitingCount} task${task.waitingCount === 1 ? '' : 's'} wait on this` : '',
          task.steps?.length ? `steps: ${task.steps.map((s) => `${s.done ? '[done] ' : '[open] '}${s.title}`).join('; ')}` : '',
          task.description ? `description: ${task.description}` : '',
        ].filter(Boolean))
        .join('; ');
      bits.push(`- ${task.id}: ${task.title} (${task.field})${detail ? ` — ${detail}` : ''}`);
    }
  }

  const ask = prompt ? `${ASKS[kind]}\nRequest: ${prompt}` : `${ASKS[kind]}\nBase it on the task above.`;
  return `${ask}${bits.length ? `\n${bits.join('\n')}` : ''}`;
}

/* ---------- provider calls ---------- */

const badAnswer = () => new HttpError(502, 'The model did not answer in the expected shape; try again');

function providerError(status) {
  if (status === 401 || status === 403) {
    return new HttpError(502, 'The provider refused the primary key. Check it in Settings → AI keys.');
  }
  if (status === 429) return new HttpError(502, 'The provider is rate limiting right now; try again shortly.');
  return new HttpError(502, `The provider answered ${status}`);
}

async function callProvider(key, system, user) {
  if (key.provider === 'custom') throw new HttpError(400, 'A custom key has no endpoint saved, so it cannot draft');
  const model = key.model;
  if (!model) throw new HttpError(400, 'This key has no model saved. Set one in Settings → AI keys.');
  const common = { signal: AbortSignal.timeout(TIMEOUT_MS) };

  let res;
  if (key.provider === 'anthropic') {
    res = await fetch('https://api.anthropic.com/v1/messages', {
      ...common,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key.key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: 900, system, messages: [{ role: 'user', content: user }] }),
    });
  } else if (key.provider === 'google') {
    res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key.key)}`,
      {
        ...common,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: user }] }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0.4 },
        }),
      },
    );
  } else {
    const url = key.provider === 'openrouter'
      ? 'https://openrouter.ai/api/v1/chat/completions'
      : key.provider === 'nvidia'
        ? 'https://integrate.api.nvidia.com/v1/chat/completions'
        : 'https://api.openai.com/v1/chat/completions';
    res = await fetch(url, {
      ...common,
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key.key}` },
      body: JSON.stringify({
        model,
        temperature: 0.4,
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      }),
    });
  }

  if (!res.ok) throw providerError(res.status);
  let data;
  try {
    data = await res.json();
  } catch {
    throw badAnswer();
  }
  const answer = key.provider === 'anthropic'
    ? (data.content || []).map((part) => part.text || '').join('')
    : key.provider === 'google'
      ? (data.candidates?.[0]?.content?.parts || []).map((part) => part.text || '').join('')
      : data.choices?.[0]?.message?.content ?? '';
  if (!answer.trim()) throw badAnswer();
  return answer;
}

/* ---------- answer ---------- */

function parseJson(answer) {
  const start = answer.indexOf('{');
  const end = answer.lastIndexOf('}');
  if (start < 0 || end <= start) throw badAnswer();
  try {
    const value = JSON.parse(answer.slice(start, end + 1));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw badAnswer();
    return value;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw badAnswer();
  }
}

const score = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 && n <= 10 ? Math.round(n) : null;
};
const horizon = (value) => (['short_term', 'ongoing', 'long_term'].includes(value) ? value : null);
const minutes = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n <= 10_080 ? Math.round(n) : null;
};
const moment = (value) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};
const reminderMode = (value) => (['off', 'due_time', 'before_1h', 'before_1d', 'custom'].includes(value) ? value : null);

/** The client sends the tasks it shows, so a picked id is always one of them. */
function readCandidates(value) {
  const out = [];
  const seen = new Set();
  for (const item of list(value, MAX_CANDIDATES)) {
    const id = text(item?.id, 80);
    const title = text(item?.title, 200);
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, title, field: text(item?.field, 60) });
  }
  return out;
}

function readScope(value) {
  const raw = [];
  const seen = new Set();
  for (const item of list(value, MAX_SCOPE)) {
    const id = text(item?.id, 80);
    const title = text(item?.title, 200);
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    const ids = (v) => [...new Set(list(v, 20).map((x) => text(x, 80)).filter(Boolean))]
      .filter((x) => x !== id && seen.has(x));
    raw.push({ item, id, title, ids });
  }
  return raw.map(({ item, id, title, ids }) => {
    const dependsOn = ids(item?.dependsOn).filter((x) => seen.has(x));
    const waitingOn = ids(item?.waitingOn).filter((x) => seen.has(x));
    return {
      id,
      title,
      field: text(item?.field, 60),
      urgency: score(item?.urgency),
      value: score(item?.value),
      interest: score(item?.interest),
      influence: score(item?.influence),
      duration: minutes(item?.duration),
      dueAt: text(item?.dueAt, 40),
      horizon: horizon(item?.horizon) || '',
      blocked: item?.blocked === true,
      dependsOn,
      waitingOn,
      waitingCount: waitingOn.length,
      steps: list(item?.steps, 20).map((s) => ({ title: text(s?.title, 200), done: s?.done === true })).filter((s) => s.title),
      description: text(item?.description, 400),
    };
  });
}

/** Fields the person can add a new task to; the client sends the ones it shows. */
function readFields(value) {
  const out = [];
  const seen = new Set();
  for (const item of list(value, 60)) {
    const id = text(item?.id, 80);
    const name = text(item?.name, 100);
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name });
  }
  return out;
}

function draftTask(raw) {
  const out = {};
  const title = text(raw.title, 200);
  if (title) out.title = title;
  const description = text(raw.description, 4000);
  if (description) out.description = description;
  for (const key of ['urgency', 'value', 'interest', 'influence']) {
    const value = score(raw[key]);
    if (value) out[key] = value;
  }
  const goalHorizon = horizon(raw.goalHorizon);
  if (goalHorizon) out.goalHorizon = goalHorizon;
  const duration = minutes(raw.duration);
  if (duration) out.duration = duration;
  if (Array.isArray(raw.steps)) {
    const steps = raw.steps.map((step) => text(step, 200)).filter(Boolean).slice(0, 12);
    if (steps.length) out.steps = steps;
  }
  const dueAt = moment(raw.dueAt);
  if (dueAt) out.dueAt = dueAt;
  const mode = reminderMode(raw.reminderMode);
  if (mode) out.reminderMode = mode;
  return out;
}

function clean(kind, raw) {
  if (kind === 'note') {
    const note = text(raw.note, 4000);
    if (!note) throw badAnswer();
    return { note };
  }
  if (kind === 'reminder') {
    const at = moment(raw.dueAt);
    const mode = reminderMode(raw.reminderMode);
    if (!at && !mode) throw badAnswer();
    return { ...(at ? { dueAt: at } : {}), ...(mode ? { reminderMode: mode } : {}) };
  }
  const out = draftTask(raw);
  if (kind === 'goal' && !out.goalHorizon) out.goalHorizon = 'long_term';
  if (!Object.keys(out).length) throw badAnswer();
  return out;
}

function cleanDependencies(raw, allowed) {
  if (!Array.isArray(raw.dependsOn)) throw badAnswer();
  const dependsOn = [...new Set(raw.dependsOn
    .map((value) => String(value ?? '').trim())
    .filter((id) => allowed.has(id)))].slice(0, 8);
  return { dependsOn, reason: text(raw.reason, 300) };
}

/** A step list from the model: titles are required, minutes and done are optional. */
function cleanSteps(value) {
  const steps = [];
  for (const item of list(value, 12)) {
    const title = text(typeof item === 'string' ? item : item?.title, 200);
    if (!title) continue;
    const step = { title };
    if (item && typeof item === 'object') {
      const estimatedMinutes = minutes(item.estimatedMinutes);
      if (estimatedMinutes) step.estimatedMinutes = estimatedMinutes;
      if (typeof item.done === 'boolean') step.done = item.done;
    }
    steps.push(step);
  }
  return steps;
}

function cleanNext(raw, allowed, allowedFields = new Set()) {
  const answer = text(raw.answer, 1200);
  const picks = [];
  if (Array.isArray(raw.picks)) {
    for (const item of raw.picks) {
      const id = String(item?.id ?? '').trim();
      if (!allowed.has(id) || picks.some((pick) => pick.id === id)) continue;
      picks.push({ id, why: text(item?.why, 300) });
    }
  }
  const limited = picks.slice(0, 5);
  const edits = [];
  if (Array.isArray(raw.edits)) {
    for (const item of raw.edits) {
      const id = String(item?.id ?? '').trim();
      if (!allowed.has(id) || edits.some((edit) => edit.id === id)) continue;
      const change = {};
      const title = text(item?.title, 200);
      if (title) change.title = title;
      const description = text(item?.description, 4000);
      if (description) change.description = description;
      for (const key of ['urgency', 'value', 'interest', 'influence']) {
        const value = score(item?.[key]);
        if (value) change[key] = value;
      }
      const goalHorizon = horizon(item?.goalHorizon);
      if (goalHorizon) change.goalHorizon = goalHorizon;
      const duration = minutes(item?.duration);
      if (duration) change.duration = duration;
      const dueAt = moment(item?.dueAt);
      if (dueAt) change.dueAt = dueAt;
      if (Array.isArray(item?.steps)) {
        const steps = cleanSteps(item.steps);
        if (steps.length) change.steps = steps;
      }
      if (Array.isArray(item?.dependsOn)) {
        change.dependsOn = [...new Set(item.dependsOn.map((x) => String(x ?? '').trim()))]
          .filter((x) => allowed.has(x) && x !== id).slice(0, 8);
      }
      if (!Object.keys(change).length) continue;
      edits.push({ id, why: text(item?.why, 300), ...change });
    }
  }
  const limitedEdits = edits.slice(0, 5);
  const creates = [];
  if (Array.isArray(raw.creates)) {
    for (const item of raw.creates) {
      const fieldId = String(item?.fieldId ?? '').trim();
      const title = text(item?.title, 200);
      if (!allowedFields.has(fieldId) || !title) continue;
      if (creates.some((c) => c.fieldId === fieldId && c.title.toLowerCase() === title.toLowerCase())) continue;
      const create = { fieldId, title };
      const description = text(item?.description, 4000);
      if (description) create.description = description;
      for (const key of ['urgency', 'value', 'interest', 'influence']) {
        const value = score(item?.[key]);
        if (value) create[key] = value;
      }
      const goalHorizon = horizon(item?.goalHorizon);
      if (goalHorizon) create.goalHorizon = goalHorizon;
      const duration = minutes(item?.duration);
      if (duration) create.duration = duration;
      const steps = cleanSteps(item?.steps).map(({ title: stepTitle, estimatedMinutes }) => ({
        title: stepTitle, ...(estimatedMinutes ? { estimatedMinutes } : {}),
      }));
      if (steps.length) create.steps = steps;
      const dueAt = moment(item?.dueAt);
      if (dueAt) create.dueAt = dueAt;
      creates.push(create);
    }
  }
  const limitedCreates = creates.slice(0, 5);
  if (!answer && !limited.length && !limitedEdits.length && !limitedCreates.length) throw badAnswer();
  return { answer, picks: limited, edits: limitedEdits, creates: limitedCreates };
}

/* ---------- entry ---------- */

export async function draftFor(userId, body = {}) {
  const kind = String(body.kind ?? '').trim();
  if (!KINDS.includes(kind)) throw new HttpError(400, 'Unknown draft kind');

  const prompt = text(body.prompt, 2000);
  const context = {
    title: text(body.context?.title, 200),
    description: text(body.context?.description, 1000),
    field: text(body.context?.field, 60),
    focus: text(body.context?.focus, 300),
  };
  // A title is enough to work from, so the request line is optional then.
  if (!prompt && !context.title && !context.description) {
    throw new HttpError(400, 'Type a request, or give the task a title first');
  }

  let data = [];
  let fields = [];
  if (kind === 'dependencies' || kind === 'next') {
    data = kind === 'dependencies' ? readCandidates(body.candidates) : readScope(body.tasks);
    if (kind === 'next') fields = readFields(body.fields);
    if (!data.length) {
      throw new HttpError(400, kind === 'dependencies'
        ? 'There are no other open tasks to compare with'
        : 'There are no open tasks in this view');
    }
  }

  const key = primaryKeyFor(userId);
  if (!key) throw new HttpError(400, 'Add a provider key in Settings → AI keys first');

  let answer;
  try {
    answer = await callProvider(key, systemFor(kind), userFor(kind, prompt, context, data, fields));
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, err?.name === 'TimeoutError'
      ? 'The provider did not answer in time'
      : 'Could not reach the provider');
  }

  const raw = parseJson(answer);
  const allowed = new Set(data.map((row) => row.id));
  const allowedFields = new Set(fields.map((f) => f.id));
  const draft = kind === 'dependencies' ? cleanDependencies(raw, allowed)
    : kind === 'next' ? cleanNext(raw, allowed, allowedFields)
      : clean(kind, raw);
  return { kind, provider: key.provider, model: key.model, draft };
}
