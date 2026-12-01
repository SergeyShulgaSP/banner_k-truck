// Синхронизация чатов Авито → сделки amoCRM.
//
// Каждый запуск смотрит недавние чаты Авито по объявлениям (u2i). Если клиент
// написал в чат, по которому ещё нет открытой сделки, создаётся контакт и
// сделка (источник «Авито», тег «Авито», цена из объявления) с примечанием,
// где вся переписка. Новые сообщения в чате, по которому сделка уже есть,
// дописываются в неё примечанием.
//
// Какой чат к какой сделке относится, хранится в самой amoCRM, в двух полях
// сделки («Avito chat ID» и «Avito: последнее сообщение»), поэтому скрипту
// не нужна своя база и его можно запускать по расписанию где угодно.
//
// Переменные окружения: см. avito-amocrm/README.md.

const env = process.env;
const DRY_RUN = env.DRY_RUN === '1';

const AVITO_API = (env.AVITO_API_BASE || 'https://api.avito.ru').replace(/\/$/, '');
const AMO_DOMAIN = env.AMO_DOMAIN || 'gres16.amocrm.ru';
const AMO_API = `https://${AMO_DOMAIN}/api/v4`;
// Чаты, обновлённые раньше этого окна, не просматриваются.
const LOOKBACK_HOURS = Number(env.LOOKBACK_HOURS || 48);

const FIELD_CHAT = 'Avito chat ID';
const FIELD_LAST = 'Avito: последнее сообщение';
const FIELD_SOURCE = env.AMO_SOURCE_FIELD || 'Источник заявки';
const SOURCE_VALUE = env.AMO_SOURCE_VALUE || 'Авито';
const TAG = env.AMO_TAG || 'Авито';
const CLOSED = new Set([142, 143]);

function need(name) {
  const v = env[name];
  if (!v) throw new Error(`Не задана переменная окружения ${name}`);
  return v;
}

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function http(url, { method = 'GET', headers = {}, body, form } = {}) {
  const init = { method, headers: { ...headers } };
  if (form) {
    init.body = new URLSearchParams(form);
    init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
  } else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['Content-Type'] = 'application/json';
  }
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, init);
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      await sleep(1000 * attempt);
      continue;
    }
    const text = await res.text();
    if (res.status === 204 || !text) {
      if (!res.ok) throw new Error(`${method} ${url} → ${res.status}`);
      return null;
    }
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    if (!res.ok) throw new Error(`${method} ${url} → ${res.status}: ${text.slice(0, 500)}`);
    return data;
  }
}

// ---------- Авито ----------

let avitoToken;
async function avito(path, opts = {}) {
  if (!avitoToken) {
    const t = await http(`${AVITO_API}/token`, {
      method: 'POST',
      form: {
        grant_type: 'client_credentials',
        client_id: need('AVITO_CLIENT_ID'),
        client_secret: need('AVITO_CLIENT_SECRET'),
      },
    });
    if (!t?.access_token) throw new Error(`Авито не выдал токен: ${JSON.stringify(t)}`);
    avitoToken = t.access_token;
  }
  return http(`${AVITO_API}${path}`, {
    ...opts,
    headers: { Authorization: `Bearer ${avitoToken}` },
  });
}

async function avitoSelfId() {
  if (env.AVITO_USER_ID) return Number(env.AVITO_USER_ID);
  const me = await avito('/core/v1/accounts/self');
  if (!me?.id) throw new Error(`Не удалось узнать id аккаунта Авито: ${JSON.stringify(me)}`);
  return me.id;
}

// Чаты по объявлениям, от свежих к старым, пока не выйдем за окно LOOKBACK_HOURS.
async function recentChats(uid) {
  const since = Date.now() / 1000 - LOOKBACK_HOURS * 3600;
  const out = [];
  for (let offset = 0; offset < 1000; offset += 100) {
    const r = await avito(`/messenger/v2/accounts/${uid}/chats?chat_types=u2i&limit=100&offset=${offset}`);
    const chats = r?.chats || [];
    for (const c of chats) {
      if ((c.updated || 0) < since) return out;
      out.push(c);
    }
    if (chats.length < 100) break;
  }
  return out;
}

async function chatMessages(uid, chatId) {
  const r = await avito(`/messenger/v3/accounts/${uid}/chats/${encodeURIComponent(chatId)}/messages/?limit=100`);
  const list = Array.isArray(r) ? r : r?.messages || [];
  return list.slice().sort((a, b) => (a.created || 0) - (b.created || 0));
}

// ---------- amoCRM ----------

async function amo(path, opts = {}) {
  const headers = env.AMO_TOKEN ? { Authorization: `Bearer ${env.AMO_TOKEN}` } : {};
  await sleep(150); // лимит amoCRM — 7 запросов в секунду
  return http(`${AMO_API}${path}`, { ...opts, headers });
}

async function amoWrite(path, method, body) {
  if (DRY_RUN) {
    log(`[DRY_RUN] ${method} ${path}`, JSON.stringify(body).slice(0, 400));
    return null;
  }
  return amo(path, { method, body });
}

async function setupAmo() {
  const fields = (await amo('/leads/custom_fields?limit=250'))?._embedded?.custom_fields || [];
  const byName = (n) => fields.find((f) => f.name === n);

  const ids = {};
  for (const name of [FIELD_CHAT, FIELD_LAST]) {
    let f = byName(name);
    if (!f) {
      log(`Создаю поле сделки «${name}»`);
      const r = await amoWrite('/leads/custom_fields', 'POST', [{ name, type: 'text', sort: 900 }]);
      f = r?._embedded?.custom_fields?.[0] || { id: 0 };
    }
    ids[name] = f.id;
  }

  const src = byName(FIELD_SOURCE);
  const srcEnum = src?.enums?.find((e) => e.value === SOURCE_VALUE);
  if (!srcEnum) log(`Внимание: в поле «${FIELD_SOURCE}» нет значения «${SOURCE_VALUE}», источник не будет проставлен`);

  let pipelineId = Number(env.AMO_PIPELINE_ID) || 0;
  let statusId = Number(env.AMO_STATUS_ID) || 0;
  if (!pipelineId || !statusId) {
    const pipelines = (await amo('/leads/pipelines'))._embedded.pipelines;
    const p = pipelines.find((x) => x.id === pipelineId) || pipelines.find((x) => x.is_main);
    pipelineId = p.id;
    // первый обычный этап после «Неразобранного»
    const st = p._embedded.statuses.filter((s) => s.type === 0 && !CLOSED.has(s.id)).sort((a, b) => a.sort - b.sort)[0];
    statusId = statusId || st.id;
  }

  return {
    chatField: ids[FIELD_CHAT],
    lastField: ids[FIELD_LAST],
    srcField: srcEnum ? src.id : null,
    srcEnumId: srcEnum?.id,
    pipelineId,
    statusId,
    responsible: Number(env.AMO_RESPONSIBLE_USER_ID) || undefined,
  };
}

const fieldValue = (lead, id) =>
  lead.custom_fields_values?.find((f) => f.field_id === id)?.values?.[0]?.value;

// Все сделки по этому чату (открытая, если есть, — первой).
async function leadsForChat(cfg, chatId) {
  // Поиск amoCRM разбивает строку на слова, поэтому ищем по самому длинному
  // буквенно-цифровому куску id, а точное совпадение проверяем сами.
  const token = (chatId.match(/[A-Za-z0-9]+/g) || [chatId]).sort((a, b) => b.length - a.length)[0];
  const r = await amo(`/leads?query=${encodeURIComponent(token)}&with=contacts&limit=50`);
  const leads = (r?._embedded?.leads || []).filter((l) => String(fieldValue(l, cfg.chatField)) === chatId);
  leads.sort((a, b) => (CLOSED.has(a.status_id) - CLOSED.has(b.status_id)) || b.created_at - a.created_at);
  return leads;
}

class Fatal extends Error {}

// Защита от дублей: если созданную сделку не найти поиском по chat ID,
// следующий запуск создаст ещё одну. В этом случае останавливаемся.
async function ensureFindable(cfg, chatId, leadId) {
  for (let i = 0; i < 6; i++) {
    if ((await leadsForChat(cfg, chatId)).some((l) => l.id === leadId)) return;
    await sleep(3000);
  }
  throw new Fatal(`Сделка ${leadId} создана, но не находится поиском по chat ID ${chatId}. Останавливаюсь, чтобы не плодить дубли.`);
}

// ---------- склейка ----------

const fmtTime = (ts) =>
  new Date(ts * 1000).toLocaleString('ru-RU', { timeZone: env.TZ_NAME || 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

function messageText(m) {
  const c = m.content || {};
  if (c.text) return c.text;
  if (c.image) return '[фото]';
  if (c.voice) return '[голосовое сообщение]';
  if (c.call) return '[звонок]';
  if (c.link?.text || c.link?.url) return c.link.text || c.link.url;
  if (c.item?.title) return `[объявление] ${c.item.title}`;
  if (c.location) return `[место] ${c.location.text || ''}`.trim();
  return `[${m.type || 'сообщение'}]`;
}

const isIncoming = (m, uid) => (m.direction ? m.direction === 'in' : m.author_id !== uid);

function parsePrice(s) {
  const n = Number(String(s || '').replace(/[^\d]/g, ''));
  return Number.isFinite(n) && n > 0 && n < 1e10 ? n : 0;
}

async function processChat(cfg, uid, chat) {
  const chatId = chat.id;
  const item = chat.context?.value || {};
  const client = (chat.users || []).find((u) => u.id !== uid) || {};
  const lastCreated = chat.last_message?.created || chat.updated || 0;

  const leads = await leadsForChat(cfg, chatId);
  const open = leads.find((l) => !CLOSED.has(l.status_id));
  const known = Math.max(0, ...leads.map((l) => Number(fieldValue(l, cfg.lastField)) || 0));
  if (lastCreated <= known) return 'без изменений';

  const fresh = (await chatMessages(uid, chatId)).filter((m) => (m.created || 0) > known && m.type !== 'system');
  if (!fresh.length) return 'без изменений';
  const newest = Math.max(...fresh.map((m) => m.created || 0));
  const incoming = fresh.filter((m) => isIncoming(m, uid));

  const lines = fresh.map((m) => `[${fmtTime(m.created)}] ${isIncoming(m, uid) ? client.name || 'Клиент' : 'Мы'}: ${messageText(m)}`);
  const chatUrl = `https://www.avito.ru/profile/messenger/channel/${chatId}`;

  if (!open) {
    // Новую сделку открываем только когда пишет клиент.
    if (!incoming.length) return 'только наши сообщения, сделку не создаю';

    const custom = [
      { field_id: cfg.chatField, values: [{ value: chatId }] },
      { field_id: cfg.lastField, values: [{ value: String(newest) }] },
    ];
    if (cfg.srcField) custom.push({ field_id: cfg.srcField, values: [{ enum_id: cfg.srcEnumId }] });

    const prevContact = leads[0]?._embedded?.contacts?.[0]?.id;
    const contact = prevContact
      ? { id: prevContact }
      : { first_name: client.name || 'Клиент Авито', ...(cfg.responsible && { responsible_user_id: cfg.responsible }) };

    const lead = {
      name: `Авито: ${item.title || 'чат'}`,
      price: parsePrice(item.price_string),
      pipeline_id: cfg.pipelineId,
      status_id: cfg.statusId,
      ...(cfg.responsible && { responsible_user_id: cfg.responsible }),
      custom_fields_values: custom,
      _embedded: { tags: [{ name: TAG }], contacts: [contact] },
    };
    const r = await amoWrite('/leads/complex', 'POST', [lead]);
    const leadId = r?.[0]?.id;
    if (leadId) await ensureFindable(cfg, chatId, leadId);

    const header = [
      leads.length ? 'Повторное обращение с Авито' : 'Заявка с Авито',
      item.title && `Объявление: ${item.title}${item.price_string ? ` (${item.price_string})` : ''}`,
      item.url && `Ссылка: ${item.url}`,
      `Чат: ${chatUrl}`,
      client.public_user_profile?.url && `Профиль клиента: ${client.public_user_profile.url}`,
      '',
    ].filter((x) => x !== undefined && x !== null && x !== false);
    if (leadId || DRY_RUN) {
      await amoWrite(`/leads/${leadId}/notes`, 'POST', [{ note_type: 'common', params: { text: [...header, ...lines].join('\n') } }]);
    }
    return `создана сделка ${leadId ?? '(dry run)'}`;
  }

  await amoWrite(`/leads/${open.id}/notes`, 'POST', [{ note_type: 'common', params: { text: ['Новые сообщения в чате Авито', chatUrl, '', ...lines].join('\n') } }]);
  await amoWrite(`/leads/${open.id}`, 'PATCH', { custom_fields_values: [{ field_id: cfg.lastField, values: [{ value: String(newest) }] }] });
  if (incoming.length && env.AMO_TASK_ON_REPLY === '1') {
    await amoWrite('/tasks', 'POST', [{
      text: 'Клиент написал на Авито — ответить',
      complete_till: Math.floor(Date.now() / 1000) + 3600,
      entity_id: open.id,
      entity_type: 'leads',
      ...(cfg.responsible && { responsible_user_id: cfg.responsible }),
    }]);
  }
  return `сделка ${open.id}: добавлено сообщений ${fresh.length}`;
}

export async function runSync() {
  const cfg = await setupAmo();
  log(`amoCRM ${AMO_DOMAIN}: воронка ${cfg.pipelineId}, этап ${cfg.statusId}${DRY_RUN ? ', DRY_RUN' : ''}`);
  const uid = await avitoSelfId();
  const chats = await recentChats(uid);
  log(`Авито ${uid}: чатов за ${LOOKBACK_HOURS} ч — ${chats.length}`);

  let failed = 0;
  // от старых к новым, чтобы сделки появлялись в порядке обращений
  for (const chat of chats.reverse()) {
    try {
      const res = await processChat(cfg, uid, chat);
      if (res !== 'без изменений') log(`${chat.id}: ${res}`);
    } catch (e) {
      if (e instanceof Fatal) throw e;
      failed++;
      log(`${chat.id}: ошибка — ${e.message}`);
    }
  }
  if (failed) log(`Чатов с ошибками: ${failed}`);
  return { chats: chats.length, failed };
}

export { avito, log };

// Запуск из командной строки: node sync.mjs
if (import.meta.url === `file://${process.argv[1]}`) {
  runSync()
    .then((r) => { if (r.failed) process.exitCode = 1; })
    .catch((e) => {
      log(`Ошибка: ${e.message}`);
      process.exit(1);
    });
}
