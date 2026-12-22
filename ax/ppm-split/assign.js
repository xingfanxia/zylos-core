// Decides which persona owns each row of the shared 0.9.6-fork databases.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { bindSpills, isSpillNotice } from './spills.js';

export const REASON = {
  chat: 'chat of no current persona',
  retired: 'retired instance',
  author: 'unassigned, author not recorded',
  dispatch: 'task prompt sent to another persona or chat, or of a missing or withheld task',
  names: 'unassigned, names a retired or several personas',
  range: 'summary of rows that went elsewhere',
  finished: 'finished operator task that names another persona\'s chat',
  noTask: 'history of a task that no longer exists',
};

const CHAT_ID = /\boc_[0-9a-zA-Z]{8,}/g;
/**
 * Task id when an inbound row is a prompt the old daemon sent (daemon.js:135).
 * It was stored on the chat for the task's output, so the chat is no proof of
 * who may read it. Text can follow the footer; a long prompt was cut to a notice.
 */
export function dispatchedTask({ direction, content }) {
  const id = direction === 'in' ? /^\[Scheduled Task: ([^\]\s]+)\] /.exec(content)?.[1] : undefined;
  if (!id) return null;
  const footer = content.split('---- After completing this task, run: ').slice(1);
  return footer.some(text => text.split(/\s/, 4).join(' ').includes(`cli.js done ${id}`)) || isSpillNotice(content) ? id : null;
}
const isFinished = row => row.status === 'failed' || (row.type === 'one-time' && row.status === 'completed');
const chatOf = endpoint => String(endpoint).split('|')[0];
const typeOf = endpoint => /\|type:([^|]*)/.exec(endpoint)?.[1];

export function openSnapshot(dir) {
  const open = file => new DatabaseSync(path.join(dir, file), { readOnly: true });
  const config = JSON.parse(fs.readFileSync(path.join(dir, 'instances.json'), 'utf8'));
  const { ownerOpenId } = JSON.parse(fs.readFileSync(path.join(dir, 'snapshot.json'), 'utf8'));
  const c4 = open('c4.db'), scheduler = open('scheduler.db');
  return { dir, c4, scheduler, config, owners: buildOwners(c4, config, ownerOpenId),
    close() { c4.close(); scheduler.close(); } };
}

/** admin and scheduler become one install, named after the default instance. */
function buildOwners(c4, config, ownerOpenId) {
  const operator = config.default_instance, service = config.scheduler_instance;
  const personaOf = id => (id === service ? operator : Object.hasOwn(config.instances, id) ? id : null);
  const personas = [...new Set(Object.keys(config.instances).map(personaOf))];
  const group = personas.find(id => config.instances[id].type === 'group') ?? null;

  const chats = new Map(ownerOpenId ? [[ownerOpenId, operator]] : []);
  const own = (chat, id) => {
    const persona = personaOf(id);
    if (!persona) throw new Error(`Chat ${chat} is routed to unknown instance ${id}`);
    if (chats.has(chat) && chats.get(chat) !== persona) throw new Error(`Chat ${chat} has two owners`);
    chats.set(chat, persona);
  };
  for (const [id, item] of Object.entries(config.instances)) for (const chat of item.chat_ids ?? []) own(chat, id);
  for (const [chat, id] of Object.entries(config.routing ?? {})) own(chat, id);

  const types = new Map();
  for (const { endpoint_id: endpoint } of c4.prepare(
    "SELECT DISTINCT endpoint_id FROM conversations WHERE channel='feishu' AND endpoint_id LIKE '%|type:%'").iterate()) {
    const chat = chatOf(endpoint), type = typeOf(endpoint);
    if ((types.get(chat) ?? type) !== type) throw new Error(`Chat ${chat} is recorded with two chat types`);
    types.set(chat, type);
  }

  // Every group chat belongs to the group persona. A direct chat that no
  // current persona owns is somebody's private chat: nobody gets it.
  const ownerOfChat = chat => chats.get(chat) ?? (types.get(chat) === 'group' ? group : null);
  const namedOwners = text => new Set((String(text).match(CHAT_ID) ?? []).map(ownerOfChat));
  function byNamedChat(text) {
    const named = namedOwners(text);
    named.delete(operator);
    if (!named.size) return { persona: operator };
    const [only] = named;
    return named.size === 1 && only ? { persona: only } : { withheld: REASON.names };
  }
  const isRetired = target => target !== null && !personaOf(target);
  // The scheduler instance was a service that ran jobs for everybody, so its
  // messages are judged like unassigned ones.
  const byTarget = (target, text) => {
    if (target !== null && target !== service) return { persona: personaOf(target) };
    return byNamedChat(text);
  };

  return {
    operator, service, group, personas, personaOf, isRetired, ownerOfChat,
    sources: persona => (persona === operator && service !== operator ? [operator, service] : [persona]),
    chatType: endpoint => typeOf(endpoint) ?? types.get(chatOf(endpoint)),
    directChats: persona => [...chats].filter(([chat, id]) => id === persona && chat.startsWith('oc_')).map(([chat]) => chat),
    // History follows the chat's current owner; a retired instance's rows go nowhere.
    conversation(row) {
      const excluded = this.excluded(row);
      if (excluded) return excluded;
      if (row.channel === 'feishu' && row.endpoint_id) {
        const persona = ownerOfChat(chatOf(row.endpoint_id));
        return persona ? { persona } : { withheld: REASON.chat };
      }
      if (row.target_instance === null && ['void', 'feishu'].includes(row.channel)) return { withheld: REASON.author };
      return byTarget(row.target_instance, row.content);
    },
    /** Rows nobody gets, whatever chat or task they name. */
    excluded(row) {
      if (isRetired(row.target_instance)) return { withheld: REASON.retired };
      return row.target_instance === null && row.channel === 'web-console' ? { withheld: REASON.author } : null;
    },
    /** True when a prompt was sent to another persona than the one that owns the task now. */
    sentToOther: (row, persona) => row.target_instance !== null && row.target_instance !== service &&
      personaOf(row.target_instance) !== persona,
    /** A task prompt goes with its task, but never into another persona's chat. */
    dispatch(row, persona) {
      const excluded = this.excluded(row);
      if (excluded) return excluded;
      const elsewhere = row.channel === 'feishu' && row.endpoint_id && ownerOfChat(chatOf(row.endpoint_id)) !== persona;
      return persona && !elsewhere && !this.sentToOther(row, persona) ? { persona } : { withheld: REASON.dispatch };
    },
    task(row) {
      const verdict = this.taskOwner(row);
      return this.finishedForOthers(row, verdict.persona) ? { withheld: REASON.finished } : verdict;
    },
    // The old daemon ran a task in its target_instance; the reply address only
    // says where the output goes, so it decides for tasks without a target.
    taskOwner(row) {
      if (isRetired(row.target_instance)) return { withheld: REASON.retired };
      if (row.target_instance !== null) return { persona: personaOf(row.target_instance) };
      if (row.reply_channel === 'feishu' && row.reply_endpoint) {
        const persona = ownerOfChat(chatOf(row.reply_endpoint));
        return persona ? { persona } : { withheld: REASON.chat };
      }
      return byNamedChat([row.name, row.description, row.prompt].join('\n'));
    },
    // Nobody needs these any more, and their prompts are about somebody else.
    // 'completed' on a repeating task only lasts until the daemon reschedules it.
    finishedForOthers(row, persona) {
      return persona === operator && isFinished(row) &&
        Object.values(this.taskReaches(row, persona)).some(found => found.length);
    },
    /** Other owners of the chats a task writes to: the lead may have to allow these sends. */
    taskReaches(row, persona) {
      const others = found => [...found].filter(id => id !== persona).map(id => id ?? 'no current persona');
      const replies = row.reply_channel === 'feishu' && row.reply_endpoint ? [ownerOfChat(chatOf(row.reply_endpoint))] : [];
      return { reply_to: others(replies), prompt_names_chat_of: others(namedOwners([row.name, row.description, row.prompt].join('\n'))) };
    },
  };
}

/**
 * Ids of the rows a summary was written from: those of its own instance in its
 * range (getConversationsByRangeForInstance in the old c4-db-multi.js). Old
 * unassigned summaries were written from every row in the range. Null: unknown.
 */
export function summaryContributors(c4) {
  const all = [], byInstance = new Map();
  for (const { id, target_instance: target } of c4.prepare('SELECT id,target_instance FROM conversations ORDER BY id').iterate()) {
    all.push(id);
    if (target === null) continue;
    if (!byInstance.has(target)) byInstance.set(target, []);
    byInstance.get(target).push(id);
  }
  return ({ target_instance: target, start_conversation_id: start, end_conversation_id: end }) => {
    if (end === null || (start === null && target === null)) return null;
    return (target === null ? all : byInstance.get(target) ?? []).filter(id => id >= (start ?? 0) && id <= end);
  };
}

/** Assign every row once. Returns Map(id -> persona) per table plus withheld counts. */
export function assignAll(snapshot) {
  const { c4, scheduler, owners } = snapshot;
  const result = { conversations: new Map(), checkpoints: new Map(), tasks: new Map(), task_history: new Map(),
    withheld: {}, unassigned: {}, summaries_withheld: {}, tasks_reaching_others: [], task_prompts_rerouted: {}, spills: bindSpills(snapshot) };
  const place = (kind, row, verdict) => {
    if (verdict.persona) result[kind].set(row.id, verdict.persona);
    else {
      const counts = result.withheld[kind] ??= {};
      counts[verdict.withheld] = (counts[verdict.withheld] ?? 0) + 1;
    }
    if (row.target_instance === null) {
      const counts = result.unassigned[kind] ??= {};
      const key = verdict.persona ?? `withheld: ${verdict.withheld}`;
      counts[key] = (counts[key] ?? 0) + 1;
    }
  };
  const verdicts = new Map();
  for (const row of scheduler.prepare('SELECT * FROM tasks').iterate()) {
    const verdict = owners.task(row), { persona } = verdict;
    verdicts.set(row.id, verdict);
    place('tasks', row, verdict);
    if (!persona) continue;
    const reaches = owners.taskReaches(row, persona);
    if (reaches.reply_to.length || (!isFinished(row) && reaches.prompt_names_chat_of.length)) {
      result.tasks_reaching_others.push({ id: row.id, status: row.status, persona, ...reaches });
    }
  }
  for (const row of scheduler.prepare('SELECT id,task_id FROM task_history').iterate()) {
    place('task_history', row, verdicts.get(row.task_id) ?? { withheld: REASON.noTask });
  }
  for (const row of c4.prepare('SELECT id,direction,channel,endpoint_id,content,target_instance FROM conversations ORDER BY id').iterate()) {
    const usual = owners.conversation(row), task = dispatchedTask(row);
    const verdict = task ? owners.dispatch(row, verdicts.get(task)?.persona) : usual;
    if (verdict.persona !== usual.persona) {
      const key = `${row.channel}: ${usual.persona ?? 'withheld'} -> ${verdict.persona ?? 'withheld'}`;
      result.task_prompts_rerouted[key] = (result.task_prompts_rerouted[key] ?? 0) + 1;
    }
    place('conversations', row, verdict);
  }
  const contributors = summaryContributors(c4);
  for (const row of c4.prepare('SELECT * FROM checkpoints ORDER BY id').iterate()) {
    const persona = row.target_instance === null ? owners.operator : owners.personaOf(row.target_instance);
    const ids = contributors(row);
    const verdict = !persona ? { withheld: REASON.retired }
      : ids?.every(id => result.conversations.get(id) === persona) ? { persona } : { withheld: REASON.range };
    if (persona && !verdict.persona) result.summaries_withheld[persona] = (result.summaries_withheld[persona] ?? 0) + 1;
    place('checkpoints', row, verdict);
  }
  return result;
}
