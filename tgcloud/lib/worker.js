import { api as botApi, fetch as sdkFetch, InputFile, tasks as sdkTasks } from 'sdk';
import { decodeBase64Bytes, encodeBase64Bytes } from './base64.js';

// Outbound HTTP goes through the platform fetch in production; tests and local
// stand setups can provide a global fetch mock.
function platformFetch(url, options) {
  return typeof globalThis.fetch === "function" ? globalThis.fetch(url, options) : sdkFetch(url, options);
}

const DAILY_ACTIONS = [
  "Выделите 15 минут только друг для друга — без телефонов и дел",
  "Назовите друг другу три вещи, за которые вы благодарны этой неделе",
  "Запланируйте маленькое совместное удовольствие на ближайшие выходные",
  "Поделитесь воспоминанием, к которому хочется возвращаться",
  "Сделайте друг другу неожиданный комплимент — конкретный и честный",
  "Выберите общее дело и сделайте первый маленький шаг вместе",
  "Устройте мини-свидание: чай, прогулка или любимый фильм",
  "Отправьте партнёру пять эмодзи, которые описывают ваш день, — пусть угадает"
];

// Действие дня детерминировано парой и датой, чтобы одна и та же пара получала
// одно и то же задание на любой поверхности: полиномиальный хеш по кодовым
// точкам (база 31, переполнение по 32 битам беззнаково), индекс — остаток.
// Точно такой же алгоритм в duoplan/services.py::_daily_action. Менять только
// вместе: tests/test_daily_parity.test.mjs и tests/test_daily_parity.py держат
// обе реализации на общих векторах из tests/fixtures/daily_actions.json.
function dailyAction(pairId, day) {
  let seed = 0;
  for (const char of `${pairId}:${day}`) seed = (seed * 31 + char.charCodeAt(0)) >>> 0;
  return DAILY_ACTIONS[seed % DAILY_ACTIONS.length];
}

const APP_VERSION = "2026.12.26.20";
// Версия схемы SQLite — дата последнего изменения структуры таблиц, формат YYYY.MM.DD
// (суффикс .N — вторая и дальнейшие смены схемы за тот же день: строка обязана
// отличаться от уже записанной в app_meta, иначе ensureSchema пропустит ALTER'ы
// и новая колонка никогда не появится на работающей базе).
// Она не может опережать текущую дату: записанная «на будущее» версия совпадёт
// с проверкой в ensureSchema() раньше, чем схема реально изменится, и следующая
// миграция с той же датой будет молча пропущена. На релизе обе версии совпадают.
const DB_SCHEMA_VERSION = "2026.12.26.20";
// Версия схемы, в которой впервые появился бэкфилл категорий шеринга Фло
// (migrations/0042). Базы с уже записанной версией не младше неё прогоняли
// backfill раньше — повторять UPDATE нельзя: он затирает выбор категорий
// и share_confirmed (аудит 2026-11-17, DB-MIG-01).
const SHARE_BACKFILL_INTRODUCED = "2026.11.14.27";
function schemaVersionParts(value) {
  return String(value || "").split(".").map(Number);
}
function schemaVersionGte(a, b) {
  const pa = schemaVersionParts(a);
  const pb = schemaVersionParts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff) return diff > 0;
  }
  return true;
}
const DEFAULT_TZ = "Europe/Moscow";

// Акцентные цвета интерфейса: ключ хранится в users.accent_color (NULL = «berry»),
// палитры под светлую/тёмную тему живут на клиенте в public/app.js.
const ACCENT_KEYS = ["berry", "sage", "ocean", "violet", "amber"];

// /api/state отдаёт активные наборы с потолком STATE_ACTIVE_LIMIT и только
// последние записи архивов; остальное догружается страницами через /api/archive
// (у активных наборов база смещения — STATE_ACTIVE_LIMIT, у архивов — STATE_RECENT_LIMIT).
const STATE_ACTIVE_LIMIT = 200;
const STATE_RECENT_LIMIT = 10;
// PD-DATES-001: одно окно ежегодного повтора для планов, дат и бота
// (текущий год + 9): 29 февраля всегда попадает в окно, крайние годы не
// расходятся между вкладками.
const RECURRENCE_YEARS = 10;
const ARCHIVE_PAGE_SIZE = 20;
const ARCHIVE_QUERIES = {
  memories: {
    sql: `SELECT m.id,m.author_id,m.title,m.body,m.photo_id,m.day,m.created_at,u.display_name FROM memories m
      LEFT JOIN users u ON u.tg_id=m.author_id WHERE m.pair_id=? ORDER BY m.day DESC, m.created_at DESC, m.id DESC LIMIT ? OFFSET ?`
  },
  done_tasks: {
    userScoped: true,
    // monthly/yearly нужны и завершённым: карточку архива можно редактировать,
    // диалог читает item.monthly/item.yearly — без колонок PATCH обнулял флаги
    // повтора, и повторяющийся план необратимо становился разовым.
    sql: "SELECT id,title,status,day,time,monthly,yearly,is_private,created_by,created_at,completed_at FROM tasks WHERE pair_id=? AND status='done' AND (is_private=0 OR created_by=?) ORDER BY completed_at DESC, id DESC LIMIT ? OFFSET ?"
  },
  done_wishes: {
    sql: `SELECT w.id,w.body,w.owner_id,w.created_at,w.done_at,w.url,w.comment,w.is_private,w.shared_at,w.photo_id,u.display_name FROM wishes w
      LEFT JOIN users u ON u.tg_id=w.owner_id WHERE w.pair_id=? AND w.done=1 AND w.is_private=0 ORDER BY w.created_at DESC, w.id DESC LIMIT ? OFFSET ?`
  },
  // PD-WISHES-001: личные желания догружаются только автору.
  private_wishes: {
    active: true,
    userScoped: true,
    sql: `SELECT w.id,w.body,w.owner_id,w.created_at,w.done_at,w.url,w.comment,w.is_private,w.shared_at,w.photo_id,u.display_name FROM wishes w
      LEFT JOIN users u ON u.tg_id=w.owner_id WHERE w.pair_id=? AND w.is_private=1 AND w.owner_id=? ORDER BY w.created_at DESC, w.id DESC LIMIT ? OFFSET ?`
  },
  // Активные наборы: продолжение списков /api/state после 200-й записи.
  // Порядок wishes совпадает со state (SQL). Для tasks/dates И state(), И эта
  // страница сортируют ОДНИМ хелпером полный набор без SQL-лимита: state отдаёт
  // первые 200, страница — сдвиг от 200-й. Разные последовательности дают дубли
  // и потерянные записи (репорт 2026-10-29), поэтому SQL здесь намеренно без LIMIT.
  tasks: {
    active: true,
    sort: "deadline",
    userScoped: true,
    sql: "SELECT id,title,status,day,time,monthly,yearly,is_private,created_by,created_at FROM tasks WHERE pair_id=? AND status='open' AND (is_private=0 OR created_by=?) ORDER BY created_at DESC"
  },
  // PD-DATES-001: архив разделён по kind. Оба типа сортируются sortDateRows
  // (nextOccurrence, прошедшие one-shot в конце) — порядок совпадает со state.
  dates: {
    active: true,
    sort: "date",
    // Личные даты видит только создатель: фильтр в SQL, а не после запроса —
    // иначе приватная запись успевает попасть в сортируемый набор.
    userScoped: true,
    sql: "SELECT id,title,day,time,recurs,monthly,is_private,created_by,kind,show_years,created_at FROM dates WHERE pair_id=? AND (is_private=0 OR created_by=?) AND kind='date' ORDER BY day"
  },
  birthdays: {
    active: true,
    sort: "date",
    userScoped: true,
    sql: "SELECT id,title,day,time,recurs,monthly,is_private,created_by,kind,show_years,created_at FROM dates WHERE pair_id=? AND (is_private=0 OR created_by=?) AND kind='birthday' ORDER BY day"
  },
  wishes: {
    active: true,
    sql: `SELECT w.id,w.body,w.owner_id,w.created_at,w.done_at,w.url,w.comment,w.is_private,w.shared_at,w.photo_id,u.display_name FROM wishes w
      LEFT JOIN users u ON u.tg_id=w.owner_id WHERE w.pair_id=? AND w.done=0 AND w.is_private=0 ORDER BY w.created_at DESC, w.id DESC LIMIT ? OFFSET ?`
  },
  // Общие коллекции пары без приватности: продолжение списков /api/state
  // после 200-й записи, те же колонки и порядок, что в state().
  // PD-MOVIES-001: movies — только «В планах», watched_movies — только
  // «Просмотрено». Порядок watched_movies по watched_at DESC как у done_tasks.
  movies: {
    active: true,
    sql: "SELECT m.id,m.imdb_id,m.title,m.year,m.kind,m.rating,m.rating_source,m.rating_checked_at,m.genres,m.runtime,m.seasons,m.episodes,m.url,m.watched,m.watched_at,m.watched_by,m.resume_position,m.created_by,m.created_at,gi.group_id AS group_id,gi.position AS group_position FROM movies m LEFT JOIN movie_group_items gi ON gi.movie_id=m.id WHERE m.pair_id=? AND m.watched=0 ORDER BY m.created_at DESC, m.id DESC LIMIT ? OFFSET ?"
  },
  watched_movies: {
    sql: "SELECT m.id,m.imdb_id,m.title,m.year,m.kind,m.rating,m.rating_source,m.rating_checked_at,m.genres,m.runtime,m.seasons,m.episodes,m.url,m.watched,m.watched_at,m.watched_by,m.resume_position,m.created_by,m.created_at,gi.group_id AS group_id,gi.position AS group_position FROM movies m LEFT JOIN movie_group_items gi ON gi.movie_id=m.id WHERE m.pair_id=? AND m.watched=1 ORDER BY m.watched_at DESC, m.id DESC LIMIT ? OFFSET ?"
  },
  quotes: {
    active: true,
    sql: `SELECT q.id,q.body,q.source,q.author_id,q.created_at,u.display_name FROM quotes q
      LEFT JOIN users u ON u.tg_id=q.author_id WHERE q.pair_id=? ORDER BY q.created_at DESC, q.id DESC LIMIT ? OFFSET ?`
  },
  places: {
    active: true,
    sql: "SELECT id,title,note,url,visited,visited_at,visited_by,created_by,created_at FROM places WHERE pair_id=? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?"
  },
  trips: {
    active: true,
    sql: "SELECT id,title,note,visited,visited_at,visited_by,created_by,created_at,saving_id FROM trips WHERE pair_id=? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?"
  },
  // Личные сущности: фильтр в SQL, как у state() и остальных userScoped-типов.
  savings: {
    active: true,
    userScoped: true,
    sql: "SELECT id,created_by,kind,title,target,collected,created_at FROM savings WHERE pair_id=? AND (kind='shared' OR created_by=?) ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?"
  },
  // PD-GOALS-001: goals — только цели с незавершёнными пунктами, done_goals —
  // только завершённые. Оба userScoped (личные цели спрятаны от партнёра).
  goals: {
    active: true,
    userScoped: true,
    // Пункты приклеиваются в archivePage после выборки страницы (как в state()).
    // EXISTS отсекает и завершённые, и «осиротевшие» цели без пунктов.
    sql: "SELECT id,title,is_private,created_by,created_at FROM goals g WHERE g.pair_id=? AND (g.is_private=0 OR g.created_by=?) AND EXISTS (SELECT 1 FROM goal_items gi WHERE gi.goal_id=g.id AND gi.done=0) ORDER BY g.created_at DESC, g.id DESC LIMIT ? OFFSET ?"
  },
  done_goals: {
    userScoped: true,
    // Завершённые цели идут по дате закрытия последнего пункта — как
    // completedTasks по completed_at. HAVING отсекает пустые цели.
    sql: `SELECT g.id,g.title,g.is_private,g.created_by,g.created_at,MAX(gi.done_at) AS completed_at FROM goals g
      JOIN goal_items gi ON gi.goal_id=g.id WHERE g.pair_id=? AND (g.is_private=0 OR g.created_by=?)
      GROUP BY g.id HAVING SUM(CASE WHEN gi.done=0 THEN 1 ELSE 0 END)=0
      ORDER BY completed_at DESC, g.id DESC LIMIT ? OFFSET ?`
  }
};

// Схема SQLite поднимается один раз на изолят (CREATE IF NOT EXISTS + ADD COLUMN).
// Это закрывает случай, когда миграции 0003/0004/0005 ещё не применены на remote.
const schemaReady = new WeakMap();
async function ensureSchemaOnce(env) {
  if (!env?.DB || env.__skipSchema) return;
  let pending = schemaReady.get(env.DB);
  if (!pending) {
    pending = ensureSchema(env).catch(error => {
      schemaReady.delete(env.DB);
      throw error;
    });
    schemaReady.set(env.DB, pending);
  }
  await pending;
}

class HttpError extends Error {
  constructor(status, message, code = "REQUEST_ERROR") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const json = (data, status = 200, extra = {}) => ({
  status,
  headers: {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extra
  },
  body: JSON.stringify(data)
});
const now = () => Math.floor(Date.now() / 1000);
const positiveId = value => Number.isSafeInteger(Number(value)) && Number(value) > 0;
const clean = value => String(value ?? "").trim();
const displayName = user => {
  const name = clean(user.first_name) || clean(user.username) || "Без имени";
  return Array.from(name).slice(0, 80).join("");
};

function textField(body, key, max, label) {
  const value = clean(body?.[key]);
  if (!value) throw new HttpError(400, `Заполните поле «${label}»`, "VALIDATION_ERROR");
  if (Array.from(value).length > max) throw new HttpError(400, `«${label}»: не больше ${max} символов`, "VALIDATION_ERROR");
  return value;
}



// Деньги копилки: целое положительное число. Дробное отклоняется явно:
// Math.floor молча резал копейки (125.90 -> 125), незаметно меняя данные.
function moneyAmount(value, label) {
  const amount = Number(value);
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 1000000000) {
    throw new HttpError(400, `${label}: целое число рублей больше нуля, без копеек`, "INVALID_AMOUNT");
  }
  return amount;
}

// /start с кодом приглашения: Telegram позволяет писать /start@botname,
// и такой текст раньше не матчился префиксом "/start " — код после упоминания
// терялся, пользователь получал generic-ответ. Аргумент может быть и после
// простого /start, и после /start@упоминание.
const START_PAYLOAD_RE = /^\/start(?:@[A-Za-z0-9_]+)?(?:\s+(.+))?$/i;

function startPayload(text) {
  const match = START_PAYLOAD_RE.exec(String(text || "").trim());
  return match?.[1]?.trim() || "";
}

// Ссылка желания: опциональна (пусто — у желания нет ссылки), но если
// указана — должна быть корректным http(s) адресом. Иначе через window.open
// через Mini App можно было бы доставить javascript: и прочие опасные схемы.

// Минимальный разбор http(s)-адреса: глобального URL в рантайме нет, а нужны
// только protocol/pathname/origin и searchParams.get/set/toString.
function decodeQueryComponent(value) {
  try { return decodeURIComponent(value); }
  catch (error) {
    if (error instanceof URIError) return null;
    throw error;
  }
}

function parseUrlString(raw) {
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]+)([^?#]*)(\?[^#]*)?(#.*)?$/.exec(String(raw || ""));
  if (!match) return null;
  const protocol = match[1].toLowerCase() + ":";
  const host = match[2];
  const pathname = match[3] || "/";
  const hash = match[5] || "";
  const query = new Map();
  for (const pair of (match[4] || "").slice(1).split("&")) {
    if (!pair) continue;
    const index = pair.indexOf("=");
    // Некорректный percent-encoding отклоняем целиком, а не подменяем
    // частично декодированным значением: wishUrl вернёт 400 INVALID_URL.
    const key = decodeQueryComponent(index >= 0 ? pair.slice(0, index) : pair);
    const value = decodeQueryComponent(index >= 0 ? pair.slice(index + 1) : "");
    if (key === null || value === null) return null;
    query.set(key, value);
  }
  const searchParams = {
    get: (key) => (query.has(key) ? query.get(key) : null),
    set: (key, value) => { query.set(String(key), String(value)); },
    has: (key) => query.has(key),
    toString: () => [...query.entries()]
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
      .join("&")
  };
  return {
    protocol,
    host,
    pathname,
    hash,
    origin: `${protocol}//${host}`,
    searchParams,
    toString: () => `${protocol}//${host}${pathname}${searchParams.toString() ? `?${searchParams.toString()}` : ""}${hash}`
  };
}

function wishUrl(value) {
  const url = clean(value);
  if (!url) return "";
  if (Array.from(url).length > 2048) throw new HttpError(400, "Ссылка: не больше 2048 символов", "INVALID_URL");
  const parsed = parseUrlString(url);
  if (!parsed) throw new HttpError(400, "Ссылка должна быть корректным адресом", "INVALID_URL");
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HttpError(400, "Ссылка должна быть адресом http или https", "INVALID_URL");
  }
  return url;
}

// ---------------------------------------------------------------------------
// Кино: данные IMDb. Официального API у IMDb нет, поэтому используем
// публичный suggest-эндпоинт (подсказки при вводе) и страницу тайтла
// (JSON-LD + __NEXT_DATA__ для сезонов сериалов). Данные — снимок на момент
// добавления: хранятся в строке movies, при чтениях наружу не ходим.
// ---------------------------------------------------------------------------
const IMDB_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const IMDB_TIMEOUT_MS = 8000;
const IMDB_SUGGEST_TTL_MS = 24 * 3600 * 1000;
const imdbSuggestCache = new Map();
// Единая точка записи в кэш подсказок: обновление ключа переносит его в
// конец (LRU-порядок), потолок 200 записей действует для ОБОИХ источников —
// и IMDb, и OMDb-fallback (аудит 2026-11-17, BUG-03: fallback обходил trim).
function cacheImdbResults(cacheKey, results) {
  imdbSuggestCache.delete(cacheKey);
  imdbSuggestCache.set(cacheKey, { at: Date.now(), results });
  while (imdbSuggestCache.size > 200) {
    imdbSuggestCache.delete(imdbSuggestCache.keys().next().value);
  }
}

// Поле q у suggestion — текстовый тип («feature», «TV series», …). Берём
// только то, что можно посмотреть: полнометражки, ТВ-фильмы и сериалы.
const IMDB_KIND_BY_TYPE = {
  "feature": "movie",
  "tv movie": "movie",
  "tv series": "series",
  "tv mini series": "series"
};

// Названия подсказок локализуются по TMDB (если задан TMDB_API_KEY);
// без ключа список остаётся английским, как отдал источник.
async function localizeResults(env, items) {
  const localized = await Promise.all(items.map((item) => tmdbLocalize(env, item.imdb_id)));
  return items.map((item, i) => localized[i]?.title ? { ...item, title: localized[i].title } : item);
}

// Поиск подсказок: основной источник — suggest IMDb (у OMDb поиск слаб:
// русские и частичные запросы почти всегда мимо), OMDb — запасной.
async function imdbSearch(rawQuery, env) {
  const query = String(rawQuery || "").trim().slice(0, 100);
  if (!query) throw new HttpError(400, "Введите название фильма или сериала", "INVALID_QUERY");
  const cacheKey = query.toLowerCase();
  const cached = imdbSuggestCache.get(cacheKey);
  if (cached && Date.now() - cached.at < IMDB_SUGGEST_TTL_MS) return cached.results;
  let payload;
  try {
    const response = await platformFetch(`https://v3.sg.media-imdb.com/suggestion/x/${encodeURIComponent(query)}.json`, {
      headers: { "User-Agent": IMDB_UA, "Accept": "application/json" },
    });
    if (!response.ok) throw new Error(`status ${response.status}`);
    payload = await response.json();
  } catch (error) {
    // Прямой IMDb не отвечает — пробуем OMDb-фолбэк (если задан ключ),
    // иначе отдаём ошибку в формате API (сырые Error из fetch заворачиваем).
    const fallback = await omdbSearch(env, query);
    if (fallback?.length) {
      const localizedFallback = await localizeResults(env, fallback);
      cacheImdbResults(cacheKey, localizedFallback);
      return localizedFallback;
    }
    throw error instanceof HttpError
      ? error
      : new HttpError(502, "IMDb сейчас недоступен, попробуйте позже", "IMDB_UNAVAILABLE");
  }
  const results = (Array.isArray(payload.d) ? payload.d : [])
    .filter((item) => typeof item?.id === "string" && /^tt\d+$/.test(item.id) && IMDB_KIND_BY_TYPE[String(item?.q || "").toLowerCase()])
    .slice(0, 8)
    .map((item) => ({
      imdb_id: item.id,
      title: String(item.l || "").slice(0, 180),
      year: Number(item.y) || null,
      kind: IMDB_KIND_BY_TYPE[String(item.q).toLowerCase()]
    }));
  // Подсказки показываются пользователю — локализуем названия по TMDB
  // (если задан TMDB_API_KEY; без него остаются английские).
  const localizedResults = await localizeResults(env, results);
  cacheImdbResults(cacheKey, localizedResults);
  return localizedResults;
}

// Карточка по tt-id через публичный suggest-эндпоинт (тот же CDN, что и
// поиск: с внешнего egress он отвечает, а www.imdb.com — анти-бот страница
// 202 без JSON-LD, HTML-скрейп из воркера не работает). Отдаёт название, год
// и тип; рейтинга/жанра/длительности в этом ответе нет — их добирает OMDb.
async function imdbSuggestTitle(imdbId) {
  const response = await platformFetch(`https://v3.sg.media-imdb.com/suggestion/x/${encodeURIComponent(imdbId)}.json`, {
    headers: { "User-Agent": IMDB_UA, "Accept": "application/json" },
  });
  if (!response.ok) throw new Error(`status ${response.status}`);
  const payload = await response.json();
  const entry = (Array.isArray(payload.d) ? payload.d : []).find((item) => item.id === imdbId);
  if (!entry) return null;
  return {
    title: String(entry.l || "").slice(0, 180) || null,
    rating: null,
    genre: null,
    kind: suggestKind(entry),
    year: Number(entry.y) || null,
    runtime: null,
    seasons: null,
    episodes: null
  };
}

// Тип из suggest-by-id: qid каноничен («movie»/«tvSeries»), q — человеческий
// («feature»/«TV series»). Всё с «series» — сериал, остальное считаем фильмом.
function suggestKind(entry) {
  const qid = String(entry?.qid || "").toLowerCase();
  if (qid.includes("series")) return "series";
  return IMDB_KIND_BY_TYPE[String(entry?.q || "").toLowerCase()] || "movie";
}

// ---------------------------------------------------------------------------
// OMDb API — основной источник карточки фильма (rating/genre/runtime одним
// ответом; в поиске — запасной, потому что его поиск слаб: русские запросы
// и частичные названия почти всегда «Too many results»/«Movie not found!»).
// Ключ бесплатный (1000 запросов/день) и опционален: без секрета
// OMDB_API_KEY карточка собирается из suggest-эндпоинта IMDb без рейтинга.
// ---------------------------------------------------------------------------
function omdbMinutes(value) {
  const match = /^(\d+)\s*min/i.exec(String(value || ""));
  return match ? Number(match[1]) : null;
}

async function omdbFetch(env, params) {
  const key = env?.OMDB_API_KEY;
  if (!key) return null;
  try {
    const response = await platformFetch(`https://www.omdbapi.com/?apikey=${encodeURIComponent(key)}&${params}`, {
    });
    if (!response.ok) return null;
    const payload = await response.json();
    // OMDb отвечает {"Response":"False","Error":…} со статусом 200.
    return payload?.Response === "True" ? payload : null;
  } catch {
    return null;
  }
}

// Поиск OMDb (s=): отдаёт movie/series с imdbID — тот же формат, что у suggest.
async function omdbSearch(env, query) {
  const payload = await omdbFetch(env, `s=${encodeURIComponent(query)}`);
  if (!payload) return null;
  return (Array.isArray(payload.Search) ? payload.Search : [])
    .filter((item) => /^tt\d+$/.test(String(item?.imdbID || "")) && ["movie", "series"].includes(item?.Type))
    .slice(0, 8)
    .map((item) => ({
      imdb_id: item.imdbID,
      title: String(item.Title || "").slice(0, 180),
      year: Number(String(item.Year || "").slice(0, 4)) || null,
      kind: item.Type === "series" ? "series" : "movie"
    }));
}

// Тайтл OMDb (i=): рейтинг, жанр, длительность и сезоны одним ответом.
async function omdbTitle(env, imdbId) {
  const payload = await omdbFetch(env, `i=${encodeURIComponent(imdbId)}`);
  if (!payload) return null;
  const rating = Number(payload.imdbRating);
  return {
    title: String(payload.Title || "").slice(0, 180) || null,
    rating: Number.isFinite(rating) && rating > 0 && rating <= 10 ? Math.round(rating * 10) / 10 : null,
    genre: String(payload.Genre || "").split(",")[0].trim() || null,
    kind: payload.Type === "series" ? "series" : "movie",
    year: Number(String(payload.Year || "").slice(0, 4)) || null,
    runtime: omdbMinutes(payload.Runtime),
    seasons: Number(payload.totalSeasons) || null,
    episodes: null
  };
}

// ---------------------------------------------------------------------------
// TMDB — локализация «Кино»: русские названия и жанры (suggest IMDb и OMDb
// отдают только оригинальные английские). Ключ бесплатный (themoviedb.org →
// Settings → API), секрет TMDB_API_KEY; без него приложение показывает
// английские названия. Русские тайтлы тянутся find'ом по tt-id и кешируются
// надолго — названия фильмов не меняются.
// ---------------------------------------------------------------------------
const TMDB_RU_TTL_MS = 30 * 86400 * 1000;
const TMDB_GENRE_TTL_MS = 86400 * 1000;
const tmdbRuCache = new Map();    // tt-id → { title, genreIds } | null
const tmdbGenreCache = new Map(); // "movie"/"tv" → { at, map: id → название }
const TMDB_SEASONS_TTL_MS = 6 * 3600 * 1000;
const tmdbSeasonsCache = new Map(); // imdbId → { at, seasons } | null

async function tmdbFetch(env, path, params) {
  const key = env?.TMDB_API_KEY;
  if (!key) return null;
  try {
    const response = await platformFetch(`https://api.themoviedb.org/3${path}?api_key=${encodeURIComponent(key)}&language=ru-RU&${params}`, {
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

// Русское название и жанровые id по tt-id. null — ключа нет, сбой сети или
// TMDB тайтла не знает. Кешируется только настоящий ответ TMDB (включая
// «не нашли») — сетевой сбой НЕ кешируется, чтобы следующий запрос повторил
// попытку, а не застрял с пустым результатом на месяц.
async function tmdbLocalize(env, imdbId) {
  if (!env?.TMDB_API_KEY) return null;
  const cached = tmdbRuCache.get(imdbId);
  if (cached && Date.now() - cached.at < TMDB_RU_TTL_MS) return cached.value;
  const payload = await tmdbFetch(env, `/find/${encodeURIComponent(imdbId)}`, "external_source=imdb_id");
  if (!payload) return null;
  // tt-id — фильм или сериал: берём первый непустой массив результатов.
  const movieEntry = payload?.movie_results?.[0] || null;
  const tvEntry = payload?.tv_results?.[0] || null;
  const entry = movieEntry || tvEntry;
  const value = entry
    ? {
        // id/kind нужны деталям карточки: /movie/{id} или /tv/{id}.
        id: Number(entry.id) || null,
        kind: movieEntry ? "movie" : "tv",
        title: String(entry.title || entry.name || "").slice(0, 180) || null,
        genreIds: Array.isArray(entry.genre_ids) ? entry.genre_ids : [],
        // Голосов меньше пяти — оценка случайна; 0 — «ещё никто не голосовал».
        rating: Number(entry.vote_count) >= 5 && Number(entry.vote_average) > 0
          ? Math.round(Number(entry.vote_average) * 10) / 10
          : null
      }
    : null;
  tmdbRuCache.set(imdbId, { at: Date.now(), value });
  // Гигиена памяти изолята — как у imdbSuggestCache: без потолка карта росла
  // на каждый новый imdbId всю жизнь изолята.
  if (tmdbRuCache.size > 200) {
    tmdbRuCache.delete(tmdbRuCache.keys().next().value);
  }
  return value;
}

// Русское имя жанра по TMDB genre_id; справочники жанров (movie/tv) — раз в сутки.
async function tmdbGenreName(env, kind, genreId) {
  const listKind = kind === "series" ? "tv" : "movie";
  let genres = tmdbGenreCache.get(listKind);
  if (!genres || Date.now() - genres.at > TMDB_GENRE_TTL_MS) {
    const payload = await tmdbFetch(env, `/genre/${listKind}/list`, "");
    genres = { at: Date.now(), map: Object.fromEntries((payload?.genres || []).map((g) => [g.id, String(g.name || "").slice(0, 40)])) };
    tmdbGenreCache.set(listKind, genres);
  }
  return genres.map[genreId] || null;
}

// Состав сериала для диалога «Остановились»: сезон → число серий. Берём из
// /tv/{id} (payload.seasons уже содержит episode_count), specials (season 0)
// пропускаем. Кеш на полдня — серии выходят не каждый час, а диалог не должен
// дёргать TMDB на каждый тап.
async function tmdbSeriesSeasons(env, imdbId) {
  if (!env?.TMDB_API_KEY) return null;
  const cached = tmdbSeasonsCache.get(imdbId);
  if (cached && Date.now() - cached.at < TMDB_SEASONS_TTL_MS) return cached.value;
  const localized = await tmdbLocalize(env, imdbId);
  if (!localized?.id || localized.kind !== "tv") return null;
  const payload = await tmdbFetch(env, `/tv/${localized.id}`, "");
  if (!payload) return null;
  const seasons = (payload.seasons || [])
    .map((season) => ({ season: Number(season.season_number), episodes: Number(season.episode_count) || 0 }))
    .filter((season) => season.season > 0)
    .sort((a, b) => a.season - b.season);
  const value = seasons.length ? seasons : null;
  tmdbSeasonsCache.set(imdbId, { at: Date.now(), value });
  if (tmdbSeasonsCache.size > 200) tmdbSeasonsCache.delete(tmdbSeasonsCache.keys().next().value);
  return value;
}

// Карточка фильма: основной источник — OMDb с ключом OMDB_API_KEY (одним
// ответом даёт название, год, тип, рейтинг, жанр и длительность); запасной —
// публичный suggest-эндпоинт IMDb по tt-id (тот же CDN, что и поиск:
// www.imdb.com с внешнего egress отдаёт анти-бот страницу 202 — скрейп
// из воркера не работает). Без ключа или при сбое OMDb фильм добавляется
// на данных suggest — с серой пилюлей «IMDb —»; 502 — только когда не
// ответил ни один источник. Сверху TMDB (если задан TMDB_API_KEY) локализует
// название и жанр на русский.
async function movieInfo(env, imdbId) {
  const primary = await omdbTitle(env, imdbId);
  let info = primary?.title ? primary : null;
  if (!info) {
    try {
      const base = await imdbSuggestTitle(imdbId);
      if (base?.title) info = base;
    } catch { /* оба источника недоступны */ }
  }
  if (!info) throw new HttpError(502, "IMDb сейчас недоступен, попробуйте позже", "IMDB_UNAVAILABLE");
  const ru = await tmdbLocalize(env, imdbId);
  if (!ru) return info;
  const genre = ru.genreIds.length ? await tmdbGenreName(env, info.kind, ru.genreIds[0]) : null;
  // У нового фильма IMDb ещё не имеет оценки (OMDb отдаёт imdbRating "N/A"),
  // а TMDB уже голосует. Показываем оценку TMDB с честной подписью «TMDB»,
  // а не пустую «IMDb —». Источник хранится в movies.rating_source.
  if (!info.rating && ru.rating) {
    return { ...info, title: ru.title || info.title, genre: genre || info.genre, rating: ru.rating, ratingSource: "tmdb" };
  }
  return { ...info, title: ru.title || info.title, genre: genre || info.genre };
}

// OMDb отдаёт дату релиза по-английски («19 Jul 2023») — приводим к ISO,
// чтобы клиент показывал её тем же formatDay, что и остальные даты.
const OMDB_MONTHS = {
  Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06",
  Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12"
};
function omdbDate(value) {
  const match = /^(\d{1,2}) ([A-Za-z]{3}) (\d{4})$/.exec(String(value || "").trim());
  if (!match) return null;
  const month = OMDB_MONTHS[match[2]];
  return month ? `${match[3]}-${month}-${match[1].padStart(2, "0")}` : null;
}

// Детали карточки: OMDb с plot=full — актёры, режиссёр, жанры, награды и
// рейтинги Rotten Tomatoes/Metacritic. Описание здесь английское — русское
// берём из TMDB (tmdbTitleDetails), OMDb остаётся запасным источником.
async function omdbDetails(env, imdbId) {
  const payload = await omdbFetch(env, `i=${encodeURIComponent(imdbId)}&plot=full`);
  if (!payload) return null;
  const ratings = Array.isArray(payload.Ratings) ? payload.Ratings : [];
  const rt = ratings.find((item) => item.Source === "Rotten Tomatoes")?.Value || null;
  const metascore = Number(payload.Metascore);
  const plot = String(payload.Plot || "").trim();
  return {
    plot: plot && plot !== "N/A" ? plot : null,
    genres: String(payload.Genre || "").split(",").map((part) => part.trim()).filter(Boolean),
    actors: String(payload.Actors || "").split(",").map((part) => part.trim()).filter(Boolean).slice(0, 6),
    director: String(payload.Director || "").split(",").map((part) => part.trim()).filter(Boolean).slice(0, 3),
    released: omdbDate(payload.Released),
    runtime: omdbMinutes(payload.Runtime),
    metascore: Number.isFinite(metascore) && metascore > 0 ? metascore : null,
    rt: rt && rt !== "N/A" ? rt : null
  };
}

// Детали из TMDB на русском: описание, слоган, все жанры, главные актёры,
// режиссёр (у сериала — создатели), дата премьеры, статус, длительность.
async function tmdbTitleDetails(env, imdbId) {
  const localized = await tmdbLocalize(env, imdbId);
  if (!localized?.id) return null;
  const kind = localized.kind === "tv" ? "tv" : "movie";
  const payload = await tmdbFetch(env, `/${kind}/${localized.id}`, "append_to_response=credits");
  if (!payload) return null;
  const credits = payload.credits || {};
  const directors = (credits.crew || []).filter((person) => person.job === "Director").map((person) => person.name).filter(Boolean);
  const creators = (payload.created_by || []).map((person) => person.name).filter(Boolean);
  return {
    plot: String(payload.overview || "").trim() || null,
    tagline: String(payload.tagline || "").trim() || null,
    genres: (payload.genres || []).map((genre) => genre.name).filter(Boolean),
    actors: (credits.cast || []).slice(0, 6).map((person) => String(person.name || "").trim()).filter(Boolean),
    director: (kind === "tv" ? creators : directors).slice(0, 3),
    released: payload.release_date || payload.first_air_date || null,
    status: payload.status || null,
    runtime: Number(payload.runtime) || null,
    seasons: Number(payload.number_of_seasons) || null,
    episodes: Number(payload.number_of_episodes) || null
  };
}

// Сводные детали для окна карточки: TMDB (русский) приоритетен, OMDb
// дополняет рейтингами RT/Metacritic и работает без ключа TMDB.
// null — оба источника недоступны (клиент покажет «описание недоступно»).
async function movieDetails(env, imdbId) {
  const [tmdb, omdb] = await Promise.all([tmdbTitleDetails(env, imdbId), omdbDetails(env, imdbId)]);
  if (!tmdb && !omdb) return null;
  const plot = tmdb?.plot || omdb?.plot || null;
  return {
    plot,
    // ru — перевод TMDB, en — только английский OMDb (клиент подпишет это).
    plot_lang: plot ? (tmdb?.plot ? "ru" : "en") : null,
    tagline: tmdb?.tagline || null,
    genres: tmdb?.genres?.length ? tmdb.genres : (omdb?.genres || []),
    actors: tmdb?.actors?.length ? tmdb.actors : (omdb?.actors || []),
    director: tmdb?.director?.length ? tmdb.director : (omdb?.director || []),
    released: tmdb?.released || omdb?.released || null,
    status: tmdb?.status || null,
    runtime: tmdb?.runtime || omdb?.runtime || null,
    seasons: tmdb?.seasons || null,
    episodes: tmdb?.episodes || null,
    metascore: omdb?.metascore || null,
    rt: omdb?.rt || null
  };
}

// Детали строки с кешем в movies.details: описание не меняется, поэтому
// повторный тап не ходит в TMDB/OMDb. Кеш не критичен — ошибка записи
// не должна ломать показ.
async function movieDetailsFor(env, pairId, id) {
  const row = await env.DB.prepare("SELECT id,imdb_id,details FROM movies WHERE id=? AND pair_id=?")
    .bind(id, pairId).first();
  if (!row) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
  if (row.details) {
    try {
      return JSON.parse(row.details);
    } catch { /* битый JSON — соберём заново */ }
  }
  const details = await movieDetails(env, row.imdb_id);
  if (!details) return null;
  try {
    await env.DB.prepare("UPDATE movies SET details=? WHERE id=? AND pair_id=?")
      .bind(JSON.stringify(details), id, pairId).run();
  } catch { /* кеш не критичен */ }
  return details;
}

// Варианты точки просмотра для диалога «Остановились». Фильму состав не нужен;
// сериалу отдаём сезоны с числом серий из TMDB, а при его недоступности —
// хотя бы количество сезонов из карточки (эпизоды тогда подскажет общее число).
async function movieResumeOptionsFor(env, pairId, id) {
  const row = await env.DB.prepare("SELECT id,kind,imdb_id,seasons,episodes FROM movies WHERE id=? AND pair_id=?")
    .bind(id, pairId).first();
  if (!row) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
  if (row.kind !== "series") return { kind: "movie", seasons: [] };
  const tmdbSeasons = await tmdbSeriesSeasons(env, row.imdb_id);
  if (tmdbSeasons?.length) return { kind: "series", seasons: tmdbSeasons };
  const seasonCount = Math.min(100, Math.max(0, Number(row.seasons) || 0));
  return {
    kind: "series",
    seasons: Array.from({ length: seasonCount }, (_, index) => ({ season: index + 1, episodes: null })),
    episodes_total: Number(row.episodes) || null
  };
}

// Оценки перепроверяются при открытии приложения, но не чаще раза в сутки на
// фильм: у новинок IMDb появляется с задержкой, а дёргать OMDb/TMDB на каждом
// запросе нельзя (лимит OMDb — 1000 запросов в день).
const RATING_RECHECK_SECONDS = 86400;

// Дозабор и обновление оценок: строки без источника (добавлены до фолбэка)
// дозаполняются, а строки с оценкой TMDB или без оценки перепроверяются —
// не появился ли наконец рейтинг IMDb. Как только OMDb его отдаёт, оценка
// заменяется на IMDb и подпись пилюли меняется с «TMDB» на «IMDb».
function movieRatingRefreshCandidates(movies, stamp = now()) {
  return (movies || []).filter((movie) => {
    if (!movie.imdb_id) return false;
    // Строка без источника: оценку ещё ни разу не пробовали получить.
    if (movie.rating == null && !movie.rating_source) return true;
    // TMDB-фолбэк или «оценки нет»: перепроверяем раз в сутки.
    if (movie.rating_source !== "tmdb" && movie.rating_source !== "none") return false;
    return !movie.rating_checked_at || stamp - Number(movie.rating_checked_at) >= RATING_RECHECK_SECONDS;
  });
}

async function refreshMovieRatings(env, movies) {
  const stamp = now();
  const candidates = movieRatingRefreshCandidates(movies, stamp);
  if (!candidates.length) return;
  // Одна строка за открытие: у пары десятки фильмов, последовательная
  // перепроверка не создаёт всплеска запросов к OMDb.
  const row = candidates[0];
  let info;
  try {
    info = await movieInfo(env, row.imdb_id);
  } catch {
    return; // оба источника недоступны — попробуем в следующий раз
  }
  const rating = info?.rating ?? null;
  // ratingSource === "tmdb" — IMDb оценки так и не дал, оставляем TMDB.
  const source = rating ? (info?.ratingSource || "imdb") : "none";
  try {
    await env.DB.prepare("UPDATE movies SET rating=?, rating_source=?, rating_checked_at=? WHERE id=?")
      .bind(rating, source, stamp, row.id).run();
  } catch {
    return;
  }
  row.rating = rating;
  row.rating_source = source;
  row.rating_checked_at = stamp;
}

// Задача очереди (tasks/refreshMovieRatings): тот же дозабор одного фильма,
// но кандидаты читаются из базы, а не из уже собранного /api/state.
async function refreshMovieRatingsForPair(env, pairId) {
  const rows = await env.DB.prepare("SELECT id,imdb_id,rating,rating_source,rating_checked_at FROM movies WHERE pair_id=? AND watched=0 ORDER BY created_at DESC, id DESC LIMIT ?")
    .bind(pairId, STATE_ACTIVE_LIMIT).all();
  await refreshMovieRatings(env, rows.results || []);
}

function validTimeZone(value) {
  if (!value || typeof value !== "string" || value.length > 64) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format();
    return value;
  } catch {
    return null;
  }
}

function localDay(timeZone = DEFAULT_TZ, atMs = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: validTimeZone(timeZone) || DEFAULT_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date(atMs));
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function validDate(value) {
  const day = clean(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const parsed = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day;
}

// Дата и время у плана необязательны: пустая строка означает «не задано».
function optionalDay(value) {
  const day = clean(value);
  if (!day) return null;
  if (!validDate(day)) throw new HttpError(400, "Проверьте дату плана", "INVALID_DATE");
  return day;
}

function optionalTime(value) {
  const time = clean(value);
  if (!time) return null;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new HttpError(400, "Проверьте время плана", "INVALID_TIME");
  return time;
}

// PD-DATES-002: число лет показываем только по явному запросу и только для
// ежегодных событий. Один нормализатор на POST/PATCH/импорт: клиентский
// checkbox не является источником истины, разовые и ежемесячные даты всегда
// получают 0, даже если прислали true.
function showYearsValue(value, kind, recurs, monthly) {
  const annual = kind === "birthday"
    || (kind === "date" && Number(recurs) === 1 && Number(monthly) !== 1);
  return annual && value === true ? 1 : 0;
}
function showYearsAllowed(kind, recurs, monthly) {
  return kind === "birthday"
    || (kind === "date" && Number(recurs) === 1 && Number(monthly) !== 1);
}

function planSchedule(body) {
  const day = optionalDay(body?.day);
  const time = optionalTime(body?.time);
  if (time && !day) throw new HttpError(400, "Выберите дату, чтобы указать время", "INVALID_DATE");
  return { day, time };
}

// Оценка пары (RAofP): только целые числа 1..10. Дробные, строки и выход
// за диапазон отбиваются 400 — оценка обязательна при отметке просмотра.
function movieRatingValue(value) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 10) {
    throw new HttpError(400, "Оценка должна быть целым числом от 1 до 10", "INVALID_RATING");
  }
  return value;
}

function safeEqual(left, right) {
  const a = new TextEncoder().encode(String(left ?? ""));
  const b = new TextEncoder().encode(String(right ?? ""));
  // Ходим до конца более длинного буфера: ранний выход при несовпадении длин
  // раскрывал длину секрета замером времени ответа. Разница длин закладывается
  // в разницу сразу (ответ всегда ложь), но число итераций от секрета не зависит.
  const length = Math.max(a.length, b.length);
  let difference = a.length ^ b.length;
  for (let i = 0; i < length; i++) difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return a.length > 0 && difference === 0;
}

async function hmac(keyData, data) {
  const key = await crypto.subtle.importKey("raw", typeof keyData === "string" ? new TextEncoder().encode(keyData) : keyData,
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
}

function hex(buffer) {
  return [...new Uint8Array(buffer)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

async function telegramUser(initData, token) {
  if (!initData || !token) return null;
  const params = new URLSearchParams(initData);
  const received = params.get("hash");
  const authDate = Number(params.get("auth_date"));
  if (!received || !Number.isFinite(authDate)) return null;
  // Mini App может оставаться открытым сутками, а initData обновляется только
  // при запуске: суточный порог обрывал живую сессию на второй день. Неделя
  // покрывает нормальную работу и всё ещё ограничивает replay украденных данных.
  const MAX_AGE = 7 * 86400;
  if (authDate > now() + 300 || now() - authDate > MAX_AGE) return null;
  params.delete("hash");
  // Поле signature (Bot API 9.x, Ed25519-валидация третьими сторонами) при HMAC-проверке
  // не исключается: data-check-string — это «chain of all received fields», кроме hash.
  // Исключать signature нужно только в Ed25519-схеме из раздела third-party документации.
  const check = [...params.entries()]
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  const secret = await hmac("WebAppData", token);
  const expected = hex(await hmac(secret, check));
  if (!safeEqual(expected, received)) return null;
  try {
    const user = JSON.parse(params.get("user") || "null");
    return positiveId(user?.id) ? user : null;
  } catch {
    return null;
  }
}

async function rateLimit(env, key, limit, windowSeconds = 60) {
  const nowSeconds = now();
  const bucket = Math.floor(nowSeconds / windowSeconds);
  const bucketKey = `${key}:${bucket}`;
  const expiresAt = (bucket + 1) * windowSeconds;
  // Счётчик читается через RETURNING в том же UPSERT: отдельный SELECT давал
  // лишний запрос и мог прочитать устаревшее значение при гонке (репорт 2026-10-29).
  const upsert = () => env.DB.prepare(`INSERT INTO rate_limits(bucket_key,count,expires_at) VALUES(?,1,?)
    ON CONFLICT(bucket_key) DO UPDATE SET count=count+1, expires_at=excluded.expires_at
    RETURNING count`).bind(bucketKey, expiresAt).first();
  let row;
  try {
    row = await upsert();
  } catch (error) {
    // На чистой базе таблица rate_limits может ещё не существовать (ensureSchema
    // вызывается позже). Создаём минимальную схему и повторяем попытку,
    // чтобы защита от перебора секретов работала с первого запуска.
    const message = String(error?.message || error).toLowerCase();
    if (message.includes("no such table")) {
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS rate_limits (bucket_key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at INTEGER NOT NULL DEFAULT 0)").run();
      row = await upsert();
    } else if (message.includes("no column named expires_at")) {
      await env.DB.prepare("ALTER TABLE rate_limits ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0").run();
      row = await upsert();
    } else {
      throw error;
    }
  }
  if (Math.random() < 0.02) {
    // Вероятностная чистка (~1 из 50 запросов): фиксированное окно bucket%10
    // выполняло DELETE всей таблицы на каждом запросе раз в 10 минут, а в
    // остальные 9 минут устаревшие строки росли. Удаляем только устаревшие
    // окна по expires_at — это затрагивает все ключи корректно.
    await env.DB.prepare("DELETE FROM rate_limits WHERE expires_at < ?").bind(nowSeconds).run();
  }
  if ((row?.count || 0) > limit) {
    console.log(`[metric] rate_limit_hit key=${key} count=${row?.count || 0} limit=${limit}`);
    throw new HttpError(429, "Слишком много запросов. Подождите минуту.", "RATE_LIMITED");
  }
}

// Вход по коду — главная точка перебора: успешный подбор открывает чужое
// пространство целиком. Код — 4 байта (2^32 вариантов), общий лимит 240/мин
// на аккаунт даёт сотни тысяч попыток в сутки, а путь /start CODE в вебхуке
// общего лимита не имеет вовсе. Считаем неудачные попытки: любой
// валидно сформированный код, по которому вход не состоялся по бизнес-
// причине — CODE_NOT_FOUND, PAIR_CLOSED, OWN_CODE, PAIR_FULL, PAIR_RESERVED
// (различие ответов не должно быть бесплатным оракулом, репорт 2026-11-10).
// Не расходуют слот: битый формат кода (INVALID_CODE) и уже состоящий в паре
// пользователь (ALREADY_PAIRED — проверяется до claimJoinAttempt); успешный
// вход и гонка захвата возвращают событие через releaseJoinAttempt. Лимит —
// 5 неудач в любом скользящем 15-минутном интервале на аккаунт.
//
// Аудит 2026-11-11 (P2): отдельный SELECT счётчика и последующий инкремент
// позволяли параллельным запросам прочитать одно и то же старое значение и
// обойти лимит. Теперь попытка резервируется ОДНОЙ атомарной операцией с
// RETURNING (как rateLimit выше) ДО чтения кода: N одновременных запросов
// получают слоты 1..N, и только первые JOIN_ATTEMPT_LIMIT доходят до пар.
// Успешный вход и гонка захвата слот возвращают через releaseJoinAttempt.
//
// Аудит 2026-11-16/17 (INV-SEC-03, RATE-01/02): фиксированные bucket-окна
// допускали двойной burst на стыке, а weighted-приближение двух bucket'ов
// всё равно пропускало до 7 проверок в одном фактических 15 минутах и имело
// гонку между UPSERT и чтением предыдущего bucket. Теперь — точный
// sliding log: каждая неудача — отдельная строка rate_limits с expires_at =
// attempted_at + WINDOW. Вставка разрешена, только если событий пользователя
// за последние WINDOW секунд меньше лимита — ОДНИМ атомарным
// INSERT ... SELECT ... WHERE ... RETURNING: параллельные запросы не могут
// прочитать устаревший счётчик, а решения принимаются на актуальных данных
// (RATE-02 закрыт тем же оператором). Не более JOIN_ATTEMPT_LIMIT событий в
// любом скользящем 15-минутном интервале — строго. Отклонённая лимитером
// попытка строки не оставляет и не продлевает блокировку.
//
// Аудит 2026-11-17 re-audit (RATE-MIG-01): COUNT(*) заменён на SUM(count) —
// legacy bucket-строки jf:<id>:<bucket> хранят агрегированное число попыток
// в count, и COUNT(*) считал count=5 за одну попытку, ослабляя лимит после
// обновления. У новых событий count=1, сумма эквивалентна их числу.
// (RATE-PERF-01): LIKE 'jf:<id>:%' заменён индексируемым диапазоном
// [jf:<id>:, jf:<id>;) — ':' и ';' соседние коды символов, диапазон покрывает
// все ключи пользователя и читается по первичному ключу без полного SCAN.
// Истёкшие события вычищает DELETE rate_limits по expires_at: вероятностно
// в rateLimit и детерминированно в cron (RATE-CLEAN-01).
const JOIN_ATTEMPT_LIMIT = 5;
const JOIN_ATTEMPT_WINDOW = 15 * 60;

async function claimJoinAttempt(env, userId, timestamp = now()) {
  const key = `jf:${userId}:${timestamp}:${hex(crypto.getRandomValues(new Uint8Array(4)))}`;
  const row = await env.DB.prepare(`INSERT INTO rate_limits(bucket_key,count,expires_at)
    SELECT ?,1,? WHERE (SELECT COALESCE(SUM(count),0) FROM rate_limits
      WHERE bucket_key >= ? AND bucket_key < ? AND expires_at > ?) < ?
    RETURNING bucket_key`)
    .bind(key, timestamp + JOIN_ATTEMPT_WINDOW,
      `jf:${userId}:`, `jf:${userId};`, timestamp, JOIN_ATTEMPT_LIMIT).first();
  if (!row) {
    throw new HttpError(429, "Слишком много неудачных попыток входа по коду. Попробуйте снова через 15 минут.", "JOIN_RATE_LIMITED");
  }
  return key;
}

async function releaseJoinAttempt(env, key) {
  // Успех/гонка — не неудачная попытка: удаляем событие sliding log, чтобы
  // успешные входы не расходовали лимит.
  await env.DB.prepare("DELETE FROM rate_limits WHERE bucket_key=?").bind(key).run();
}

async function ensureUser(env, tgUser, requestedTimeZone) {
  const timestamp = now();
  const existing = await env.DB.prepare("SELECT * FROM users WHERE tg_id=?").bind(tgUser.id).first();
  const timezone = validTimeZone(requestedTimeZone) || existing?.timezone || DEFAULT_TZ;
  // photo_url из initData: Telegram присылает актуальную ссылку при каждом
  // открытии приложения — здесь она обновляется при смене аватара и
  // очищается, когда аватар удалён (тогда клиент показывает букву).
  const photoUrl = /^https:\/\//.test(String(tgUser.photo_url || "")) ? tgUser.photo_url : null;
  // Отсутствие photo_url (webhook-путь, часть клиентов) не стирает сохранённый
  // аватар: COALESCE держит старую ссылку. Цена — после удаления аватара в
  // Telegram может остаться устаревшая ссылка; это мягче обнуления при каждом
  // открытии без фото.
  await env.DB.prepare(`INSERT INTO users(tg_id,username,display_name,timezone,photo_url,created_at,updated_at) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(tg_id) DO UPDATE SET username=excluded.username,display_name=excluded.display_name,
      timezone=excluded.timezone,photo_url=COALESCE(excluded.photo_url, users.photo_url),updated_at=excluded.updated_at`)
    .bind(tgUser.id, tgUser.username || null, displayName(tgUser), timezone, photoUrl, timestamp, timestamp).run();
  const fresh = await env.DB.prepare("SELECT * FROM users WHERE tg_id=?").bind(tgUser.id).first();
  // Конкурентное удаление строки users (внешняя очистка) уронило бы /api/state
  // на TypeError от publicUser(null) — отвечаем как истекшей сессии.
  if (!fresh) throw new HttpError(401, "Сессия Telegram истекла. Откройте приложение заново.", "AUTH_EXPIRED");
  return fresh;
}

async function dropUnconfirmedUser(env, userId) {
  // Аудит 2026-11-11 (P2): незнакомца пустили по валидному коду, ensureUser
  // создал строку, но вход проиграл гонку. Оставлять её нельзя: /api/* сочтёт
  // пользователя knownUser и откроет приватного бота без членства в паре.
  // Удаляем только запись без пары и без pair_members — успешно вошедшие,
  // вышедшие из пары и владельцы не затрагиваются.
  await env.DB.prepare(`DELETE FROM users WHERE tg_id=? AND pair_id IS NULL
    AND NOT EXISTS(SELECT 1 FROM pair_members WHERE tg_id=?)`).bind(userId, userId).run();
}

async function membership(env, userId) {
  return env.DB.prepare(`SELECT p.*,pm.role,pm.tg_id,
    (SELECT display_name FROM users WHERE tg_id=p.user_a) AS owner_name,
    (SELECT display_name FROM users WHERE tg_id=p.user_b) AS partner_name,
    (SELECT photo_url FROM users WHERE tg_id=p.user_a) AS owner_photo,
    (SELECT photo_url FROM users WHERE tg_id=p.user_b) AS partner_photo
    FROM pair_members pm JOIN pairs p ON p.id=pm.pair_id WHERE pm.tg_id=? LIMIT 1`).bind(userId).first();
}

async function createPair(env, user) {
  const existing = await membership(env, user.tg_id);
  if (existing) return existing;
  const timestamp = now();
  const timezone = user.timezone || DEFAULT_TZ;
  for (let attempt = 0; attempt < 3; attempt++) {
    const code = hex(crypto.getRandomValues(new Uint8Array(4))).toUpperCase();
    try {
      // Один INSERT pairs: триггер pairs_after_insert_sync атомарно создаёт
      // членство владельца и сбрасывает личную статистику новой пары.
      await env.DB.prepare(`INSERT INTO pairs(code,name1,user_a,started_at,timezone,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?)`).bind(code, user.display_name, user.tg_id, localDay(timezone), timezone, timestamp, timestamp).run();
      return membership(env, user.tg_id);
    } catch (error) {
      const raced = await membership(env, user.tg_id);
      if (raced) return raced;
      if (attempt === 2) throw error;
    }
  }
  throw new HttpError(500, "Не удалось создать пространство", "PAIR_CREATE_FAILED");
}

function partnerPresenceMessage(mode, name) {
  const safeName = escapeHtml(clean(name) || "Партнёр");
  return mode === "joined"
    ? `<b>${safeName}</b> снова в вашем пространстве.\n\n`
      + "Общие планы, даты и воспоминания на месте — можно продолжать."
    : `<b>${safeName}</b> больше не в вашем пространстве.\n\n`
      + "Общие планы, даты и воспоминания остались у вас. "
      + "Чтобы позвать партнёра снова, отправьте ему код приглашения.";
}

// Доставка уведомления о входе/выходе партнёра без ожидания Telegram API в
// ответе join/leave: очередь задач (tasks/notifyPartnerPresence) переживает
// завершение isolate. Без очереди (тесты, локальный стенд) — прямой вызов
// openApp через waitUntil или await, как раньше.
async function deliverPresenceNotice(env, tgId, mode, name) {
  const msgMode = mode === "joined" ? "joined" : "left";
  await openApp(env, tgId, { origin: env.APP_ORIGIN || "" }, partnerPresenceMessage(msgMode, name));
}

async function schedulePartnerPresenceNotice(env, tgId, mode, name, requestUrl, ctx = null) {
  if (!positiveId(tgId)) return;
  if (typeof sdkTasks !== "undefined") {
    try {
      await sdkTasks.enqueue("notifyPartnerPresence", { tgId: Number(tgId), mode, name: clean(name) });
      return;
    } catch (error) {
      console.error("partner presence task enqueue failed", error);
    }
  }
  // Уведомление вторично: сбой Telegram не отменяет вход/выход, но причину
  // пишем в логи — молчаливый catch скрывал деградацию бота.
  const notify = openApp(env, tgId, requestUrl || { origin: "" }, partnerPresenceMessage(mode, name))
    .catch((error) => console.error("partner presence notification failed", error));
  if (ctx?.waitUntil) ctx.waitUntil(notify);
  else await notify;
}

async function joinPair(env, user, rawCode, requestUrl = null, ctx = null) {
  const code = clean(rawCode).toUpperCase().slice(0, 16);
  if (!/^[A-F0-9]{8}$/.test(code)) throw new HttpError(400, "Код должен состоять из 8 символов", "INVALID_CODE");
  if (await membership(env, user.tg_id)) throw new HttpError(409, "Вы уже состоите в пространстве", "ALREADY_PAIRED");
  // Слот резервируется до чтения кода; неудачи оставляют его занятым,
  // успех и гонка захвата возвращают через releaseJoinAttempt.
  const attemptKey = await claimJoinAttempt(env, user.tg_id);
  const pair = await env.DB.prepare("SELECT * FROM pairs WHERE code=?").bind(code).first();
  if (!pair) {
    // Кода нет среди живых пар: возможно, пространство закрылось (последний
    // участник вышел) — тогда отвечаем об этом, а не «код не найден».
    // Слот уже зарезервирован в claimJoinAttempt: различие 410/404 не
    // помогает перебору, обе ветки одинаково расходуют лимит.
    const closed = await env.DB.prepare("SELECT code FROM closed_codes WHERE code=?").bind(code).first();
    if (closed) {
      throw new HttpError(410, "Это пространство закрыто: последний участник вышел. Создайте новое или попросите новый код.", "PAIR_CLOSED");
    }
    throw new HttpError(404, "Код не найден", "CODE_NOT_FOUND");
  }
  // «Свой код» и «пространство занято» тоже расходуют лимит: иначе ответы
  // 400/409 отличимы от 404 «не найден» и подтверждали существование живого
  // кода бесплатно, ослабляя лимит 5 неудач за 15 минут (репорт 2026-11-10).
  if (pair.user_a === user.tg_id) {
    throw new HttpError(400, "Это ваш собственный код", "OWN_CODE");
  }
  if (pair.user_b) {
    throw new HttpError(409, "Пространство уже соединено", "PAIR_FULL");
  }
  const timestamp = now();
  // Партнёр выходил и возвращается по тому же коду — оставшемуся уходит
  // уведомление (зеркально уведомлению о выходе).
  const wasAwaitingReturn = Number(pair.awaiting_return) === 1;
  // Код зарезервирован за ушедшим: пока он не вернулся, тот же код не откроет
  // пространство другому аккаунту, даже если код «уехал» в пересланных
  // сообщениях. Свежие пары (awaiting_return=0) открыты любому по коду.
  if (wasAwaitingReturn && Number(pair.last_partner) !== Number(user.tg_id)) {
    // Слот зарезервирован: иначе зарезервированный код можно было бы
    // перебирать безлимитно (в пределах общего лимита на пользователя).
    throw new HttpError(403, "Это пространство ждёт возвращения прежнего партнёра — войти по старому коду может только он. Попросите владельца создать новое пространство.", "PAIR_RESERVED");
  }
  // Статистика «Ваша история» привязана к паре, а не к аккаунту: при входе в
  // новую пару личные показатели обнуляем, а при возвращении прежнего партнёра
  // по резерваному коду восстанавливаем снимок member_stats, сделанный при
  // его выходе. Снимка может не быть у пар, ждавших возвращения до появления
  // таблицы, — тогда оставляем текущие значения (историческое поведение).
  const statSnapshot = wasAwaitingReturn
    ? await env.DB.prepare("SELECT points,streak,best_streak,last_activity FROM member_stats WHERE pair_id=? AND tg_id=?")
      .bind(pair.id, user.tg_id).first()
    : null;
  // Операторы членства условны на успех UPDATE pairs: атомарный batch не
  // откатывается при changes=0, и без EXISTS-проверки конкурентный вход
  // оставил бы pair_members/users.pair_id у пары с user_b=0 — «фантомное»
  // членство, которое ensureSchema-repair уже не починит.
  // На Serverless нет транзакций: членство, роль и статистика партнёра
  // обновляются триггером pairs_after_join_sync в том же UPDATE pairs.
  let results;
  try {
    results = [await env.DB.prepare("UPDATE pairs SET user_b=?,name2=?,awaiting_return=0,last_partner=0,updated_at=? WHERE id=? AND user_b=0")
      .bind(user.tg_id, user.display_name, timestamp, pair.id).run()];
  } catch (error) {
    const message = String(error?.message || error).toLowerCase();
    if (message.includes("unique") || message.includes("constraint") || message.includes("foreign key")) {
      // Гонка захвата — не перебор: слот возвращаем (parity с ботом).
      await releaseJoinAttempt(env, attemptKey);
      throw new HttpError(409, "Не удалось войти: пространство уже занято", "JOIN_CONFLICT");
    }
    throw error;
  }
  if (!results?.[0]?.meta?.changes) {
    await releaseJoinAttempt(env, attemptKey);
    throw new HttpError(409, "Не удалось войти: пространство уже занято", "JOIN_CONFLICT");
  }
  if (wasAwaitingReturn && positiveId(pair.user_a)) {
    const returnerName = user.display_name || "Партнёр";
    // Сбой Telegram не отменяет вход: запись в базе уже применена. Уведомление
    // уходит через очередь задач и не держит ответ «Войти» ожиданием
    // api.telegram.org (таймаут 12с + ретраи); без очереди — прежний путь.
    await schedulePartnerPresenceNotice(env, pair.user_a, "joined", returnerName, requestUrl, ctx);
  }
  // Успешный вход не расходует лимит неудачных попыток.
  await releaseJoinAttempt(env, attemptKey);
  return membership(env, user.tg_id);
}

async function leavePair(env, member, requestUrl, ctx = null) {
  // На Serverless нет транзакций. Выход применяется одной SQL-командой:
  // UPDATE pairs для пары с партнёром (триггер pairs_after_leave_sync снимает
  // членство, роль и статистику) или DELETE pairs для последнего участника
  // (триггер pairs_after_delete_cleanup удаляет данные пары). Сбой команды
  // оставляет пару нетронутой — повтор безопасен.
  for (let attempt = 0; attempt < 3; attempt++) {
    const timestamp = now();
    const partnerId = member.role === "a" ? member.user_b : member.user_a;
    const leaverName = (member.role === "a" ? member.owner_name : member.partner_name)
      || (member.role === "a" ? member.name1 : member.name2)
      || "Партнёр";
    let applied = false;
    if (partnerId) {
      const result = member.role === "a"
        ? await env.DB.prepare(`UPDATE pairs SET user_a=user_b,name1=(SELECT display_name FROM users WHERE tg_id=?),
            user_b=0,name2='',awaiting_return=1,last_partner=?,updated_at=? WHERE id=? AND user_a=? AND user_b=?`)
            .bind(partnerId, member.tg_id, timestamp, member.id, member.user_a, member.user_b).run()
        : await env.DB.prepare("UPDATE pairs SET user_b=0,name2='',awaiting_return=1,last_partner=?,updated_at=? WHERE id=? AND user_a=? AND user_b=?")
            .bind(member.tg_id, timestamp, member.id, member.user_a, member.user_b).run();
      applied = Number(result?.meta?.changes || 0) > 0;
    } else {
      const result = await env.DB.prepare("DELETE FROM pairs WHERE id=? AND user_a=? AND user_b=?")
        .bind(member.id, member.user_a, member.user_b).run();
      applied = Number(result?.meta?.changes || 0) > 0;
      if (applied) {
        try {
          await env.DB.prepare("INSERT OR IGNORE INTO closed_codes(code,closed_at) VALUES(?,?)")
            .bind(clean(member.code).toUpperCase(), timestamp).run();
        } catch (error) {
          console.error("closed code write failed", error);
        }
      }
    }
    if (!applied) {
      if (attempt === 2) {
        throw new HttpError(409, "Не удалось выйти: состояние пространства изменилось. Попробуйте ещё раз.", "LEAVE_CONFLICT");
      }
      const fresh = await membership(env, member.tg_id);
      if (!fresh || fresh.id !== member.id) {
        await env.DB.prepare("UPDATE users SET pair_id=NULL,role='a',partner_custom_name=NULL,updated_at=? WHERE tg_id=? AND pair_id=?")
          .bind(now(), member.tg_id, member.id).run();
        return;
      }
      member = fresh;
      continue;
    }
    if (partnerId) {
      await schedulePartnerPresenceNotice(env, partnerId, "left", leaverName, requestUrl, ctx);
    }
    return;
  }
}

// Ритуал теперь отмечается каждым партнёром отдельно: daily_rolls хранит общее
// действие дня, daily_completions — кто уже отметил. done отражает отметку
// текущего пользователя (userId), partnerDone — отметку второго участника.
async function dailyFor(env, pairId, timeZone, userId = null) {
  const day = localDay(timeZone);
  let row = await env.DB.prepare("SELECT * FROM daily_rolls WHERE pair_id=? AND day=?").bind(pairId, day).first();
  if (!row) {
    await env.DB.prepare("INSERT OR IGNORE INTO daily_rolls(pair_id,day,daily_value) VALUES(?,?,?)")
      .bind(pairId, day, dailyAction(pairId, day)).run();
    row = await env.DB.prepare("SELECT * FROM daily_rolls WHERE pair_id=? AND day=?").bind(pairId, day).first();
  }
  const completions = await env.DB.prepare("SELECT tg_id FROM daily_completions WHERE pair_id=? AND day=?").bind(pairId, day).all();
  const completed = new Set((completions.results || []).map((r) => Number(r.tg_id)));
  const myDone = userId != null && completed.has(Number(userId));
  const partnerDone = userId != null ? completed.size > (myDone ? 1 : 0) : completed.size > 0;
  // row может быть null в микро-гонке (партнёры одновременно выходят: пара
  // удалена между INSERT OR IGNORE и повторным SELECT) — откатываемся к
  // детерминированному действию дня вместо TypeError → 500.
  return { day, action: row ? row.daily_value : dailyAction(pairId, day), done: myDone, partnerDone, completedCount: completed.size };
}

// users.streak хранит последнее достигнутое значение и не обнуляется сам по
// себе: после пропущенных дней там остаётся «7», пока кто-то не отметит ритуал.
// Для вывода считаем серию прерванной, если last_activity не сегодня и не
// вчера — иначе интерфейс показывает устаревшую серию (репорт 2026-10-29).
// last_activity пишется как daily.day в поясе ПАРЫ (dailyFor), поэтому
// «сегодня» для проверки серии считаем в том же поясе — иначе при
// users.timezone != pairs.timezone на границе суток живая серия показывалась
// бы как 0 (репорт 2026-11-03, B-8). Без пары откат к личному поясу.
function displayStreak(user, pairTz = null) {
  const streak = Number(user?.streak || 0);
  if (streak <= 0) return 0;
  const last = String(user?.last_activity || "").slice(0, 10);
  const today = localDay(pairTz || user?.timezone);
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  return last === today || last === yesterday ? streak : 0;
}

function publicUser(user, pairTz = null) {
  return {
    tg_id: user.tg_id,
    // Личное имя пользователя (custom_name) имеет приоритет над display_name из Telegram.
    display_name: clean(user.custom_name) || user.display_name,
    points: user.points,
    streak: displayStreak(user, pairTz),
    best_streak: user.best_streak,
    timezone: user.timezone,
    gender: user.gender || null,
    digest_time: user.digest_time || null,
    digest_enabled: Number(user.digest_enabled ?? 1) === 1,
    dates_digest_time: user.dates_digest_time || null,
    dates_digest_enabled: Number(user.dates_digest_enabled ?? 1) === 1,
    // Недельная сводка: по умолчанию выключена; день — вс или пн.
    weekly_digest_time: user.weekly_digest_time || null,
    weekly_digest_enabled: Number(user.weekly_digest_enabled ?? 0) === 1,
    weekly_digest_day: user.weekly_digest_day === "mon" ? "mon" : "sun",
    accent_color: user.accent_color || null,
    photo_url: user.photo_url || null,
    show_avatar: Number(user.show_avatar ?? 1) === 1,
    // «Месячные в основном календаре»: NULL — авто по полу (владелице вкл,
    // остальным выкл до явного выбора в настройках).
    show_cycle_calendar: user.show_cycle_calendar == null
      ? user.gender === "female"
      : Number(user.show_cycle_calendar) === 1,
    // Личное имя партнёра просматривающего — чтобы поле в настройках
    // показывало текущее значение. Партнёру эта строка не видна: в state()
    // подмена идёт только в name его пары и подписи авторов.
    partner_custom_name: clean(user.partner_custom_name) || null,
    // Личное имя пользователя для отображения в поле настроек.
    custom_name: clean(user.custom_name) || null
  };
}

// Личное имя партнёра (users.partner_custom_name) видно только тому, кто его
// задал: подставляется в имя партнёра просматривающего, не меняя порядок
// name1 (владелец) / name2 (партнёр) в выдаче.
// Личное имя пользователя (users.custom_name) аналогично подставляется
// вместо его display_name при отображении партнёру.
function withPartnerOverride(viewer, pair) {
  const viewerOverride = clean(viewer.partner_custom_name) || null;
  const viewerCustomName = clean(viewer.custom_name) || null;
  const ownerName = pair.owner_name || pair.name1;
  const partnerName = pair.partner_name || pair.name2;
  if (pair.role === "a") {
    // viewer — владелец, его имя = custom_name или ownerName, имя партнёра = partner_custom_name или partnerName
    return {
      name1: viewerCustomName || ownerName,
      name2: viewerOverride || partnerName
    };
  }
  // viewer — партнёр, его имя = custom_name или partnerName, имя владельца = ownerName (без изменений)
  return {
    name1: viewerOverride || ownerName,
    name2: viewerCustomName || partnerName
  };
}

// Кеш Intl.DateTimeFormat по «локаль|пояс|опции». Создание форматтера —
// самая дорогая операция дата-математики, а она ходит по строкам state()
// в циклах (дедлайны планов, повторяющиеся даты); набор опций фиксирован.
// Верхний предел защищает изолят от разрастания на экзотических поясах.
const dateTimeFormatCache = new Map();
function cachedFormatter(locale, timeZone, options) {
  const key = `${locale}|${timeZone || "UTC"}|${JSON.stringify(options)}`;
  let formatter = dateTimeFormatCache.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { ...options, timeZone: timeZone || "UTC" });
    if (dateTimeFormatCache.size > 100) dateTimeFormatCache.clear();
    dateTimeFormatCache.set(key, formatter);
  }
  return formatter;
}

function timeZoneOffsetMs(timeZone, date) {
  const formatter = cachedFormatter("en-US", timeZone, {
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
  });
  const parts = formatter.formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type)?.value || "0";
  const asUtc = Date.UTC(
    Number(get("year")), Number(get("month")) - 1, Number(get("day")),
    Number(get("hour")) % 24, Number(get("minute")), Number(get("second"))
  );
  return asUtc - date.getTime();
}

function makeDateInTimeZone(year, monthIndex, day, hour, minute, timeZone) {
  const tz = timeZone || "UTC";
  const desiredUtc = Date.UTC(year, monthIndex, day, hour, minute, 0, 0);
  function localMatches(utcMs) {
    const parts = cachedFormatter("en-US", tz, {
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false
    }).formatToParts(new Date(utcMs));
    const get = (type) => parts.find((p) => p.type === type)?.value || "0";
    return Number(get("year")) === year &&
      Number(get("month")) === monthIndex + 1 &&
      Number(get("day")) === day &&
      Number(get("hour")) % 24 === hour &&
      Number(get("minute")) === minute;
  }
  // Обычный случай: итеративно уточняем смещение.
  let utc = desiredUtc;
  for (let i = 0; i < 3; i++) {
    const offset = timeZoneOffsetMs(tz, new Date(utc));
    const next = desiredUtc - offset;
    if (next === utc) break;
    utc = next;
  }
  if (localMatches(utc)) return new Date(utc);
  // Несуществующее локальное время (весенний перевод часов):
  // используем смещение до перехода, сдвигая момент вперёд.
  const preOffset = timeZoneOffsetMs(tz, new Date(desiredUtc - 24 * 3600000));
  const shifted = desiredUtc - preOffset;
  return new Date(shifted);
}

// Ежемесячный повтор: запись происходит в тот же день месяца, когда такой
// день существует (31-е пропускает короткие месяцы — как 29 февраля у ежегодных).
function monthlyOccursOnDay(item, targetDay) {
  return Number(item?.monthly) === 1 && String(item?.day || "").slice(8) === String(targetDay || "").slice(8);
}

// Ближайшее ежемесячное наступление: первый месяц, где день месяца существует
// и локальная дата не раньше сегодняшней (день-уровень, не время — план на
// сегодня с прошедшим временем всё ещё «сегодня»).
function nextMonthlyOccurrenceMs(item, timeZone, nowMs = Date.now()) {
  const parts = String(item?.day || "").split("-");
  if (parts.length !== 3) return Number.MAX_SAFE_INTEGER;
  const dayOfMonth = Number(parts[2]);
  if (!Number.isFinite(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) return Number.MAX_SAFE_INTEGER;
  const tz = timeZone || "UTC";
  let hours = 12, minutes = 0;
  if (item.time && /^\d{2}:\d{2}$/.test(item.time)) {
    const [hh, mm] = String(item.time).split(":").map(Number);
    if (Number.isFinite(hh) && Number.isFinite(mm)) { hours = hh; minutes = mm; }
  }
  const now = new Date(nowMs);
  const todayKey = cachedFormatter("en-CA", tz, { year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  // BUG-3-02 (аудит 2026-11-23): dates.day — полная дата начала, а не только
  // источник месяца-дня: повтор не наступает раньше исходной даты. Если начало
  // в будущем, поиск начинается с его месяца, а не с текущего.
  const sourceKey = /^\d{4}-\d{2}-\d{2}$/.test(String(item?.day)) ? String(item.day) : "";
  let startY = Number(cachedFormatter("en-US", tz, { year: "numeric" }).format(now));
  let startM = Number(cachedFormatter("en-US", tz, { month: "2-digit" }).format(now));
  if (sourceKey && sourceKey > todayKey) {
    startY = Number(sourceKey.slice(0, 4));
    startM = Number(sourceKey.slice(5, 7));
  }
  const dayFmt = cachedFormatter("en-US", tz, { month: "2-digit", day: "2-digit" });
  const keyFmt = cachedFormatter("en-CA", tz, { year: "numeric", month: "2-digit", day: "2-digit" });
  for (let offset = 0; offset < 25; offset++) {
    const absolute = startM - 1 + offset;
    const year = startY + Math.floor(absolute / 12);
    const month = absolute % 12;
    const candidate = makeDateInTimeZone(year, month, dayOfMonth, hours, minutes, tz);
    const cp = dayFmt.formatToParts(candidate);
    const cm = Number(cp.find((p) => p.type === "month")?.value);
    const cd = Number(cp.find((p) => p.type === "day")?.value);
    // 31-го не существует в коротких месяцах — candidate уехал на соседний.
    if (cm !== month + 1 || cd !== dayOfMonth) continue;
    const key = keyFmt.format(candidate);
    if (key >= todayKey && (!sourceKey || key >= sourceKey)) return candidate.getTime();
  }
  return Number.MAX_SAFE_INTEGER;
}

// Ближайшее ежегодное наступление плана: тот же месяц-день в текущем или
// следующем году (29 февраля существует не в каждом году — пропускается).
function nextYearlyOccurrenceMs(item, timeZone, nowMs = Date.now()) {
  const parts = String(item?.day || "").split("-");
  if (parts.length !== 3) return Number.MAX_SAFE_INTEGER;
  const month = Number(parts[1]) - 1;
  const dayOfMonth = Number(parts[2]);
  if (!Number.isFinite(month) || !Number.isFinite(dayOfMonth)) return Number.MAX_SAFE_INTEGER;
  const tz = timeZone || "UTC";
  let hours = 12, minutes = 0;
  if (item.time && /^\d{2}:\d{2}$/.test(item.time)) {
    const [hh, mm] = String(item.time).split(":").map(Number);
    if (Number.isFinite(hh) && Number.isFinite(mm)) { hours = hh; minutes = mm; }
  }
  const now = new Date(nowMs);
  const currentYear = Number(cachedFormatter("en-US", tz, { year: "numeric" }).format(now));
  const todayKey = cachedFormatter("en-CA", tz, { year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const dayFmt = cachedFormatter("en-US", tz, { month: "2-digit", day: "2-digit" });
  // BUG-3-02 (аудит 2026-11-23): исходный год — нижняя граница ежегодного
  // повтора: событие с датой начала в будущем не «срабатывает» годом раньше.
  const sourceYear = /^\d{4}/.test(String(item?.day)) ? Number(String(item.day).slice(0, 4)) : NaN;
  const startYear = Number.isFinite(sourceYear) ? Math.max(currentYear, sourceYear) : currentYear;
  for (let year = startYear; year <= startYear + 9; year++) {
    const candidate = makeDateInTimeZone(year, month, dayOfMonth, hours, minutes, tz);
    const cp = dayFmt.formatToParts(candidate);
    const cm = Number(cp.find((q) => q.type === "month")?.value);
    const cd = Number(cp.find((q) => q.type === "day")?.value);
    if (cm !== month + 1 || cd !== dayOfMonth) continue;
    if (cachedFormatter("en-CA", tz, { year: "numeric", month: "2-digit", day: "2-digit" }).format(candidate) >= todayKey) {
      return candidate.getTime();
    }
  }
  return Number.MAX_SAFE_INTEGER;
}

function taskTargetMs(item, timeZone) {
  if (!item || !item.day) return Number.MAX_SAFE_INTEGER;
  // Повторяющийся план сортируется и напоминает по ближайшему наступлению.
  if (Number(item.monthly) === 1) return nextMonthlyOccurrenceMs(item, timeZone);
  if (Number(item.yearly) === 1) return nextYearlyOccurrenceMs(item, timeZone);
  const parts = String(item.day).split("-");
  if (parts.length !== 3) return Number.MAX_SAFE_INTEGER;
  const year = Number(parts[0]);
  const month = Number(parts[1]) - 1;
  const date = Number(parts[2]);
  if (![year, month + 1, date].every(Number.isFinite)) return Number.MAX_SAFE_INTEGER;
  let hours = 23, minutes = 59;
  if (item.time && /^\d{2}:\d{2}$/.test(item.time)) {
    const [hh, mm] = String(item.time).split(":").map(Number);
    if (Number.isFinite(hh) && Number.isFinite(mm)) { hours = hh; minutes = mm; }
  }
  return makeDateInTimeZone(year, month, date, hours, minutes, timeZone).getTime();
}

// Стабильный tie-break по id: годится и для числовых rowid, и для строковых id.
function byRowId(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Единая сортировка открытых планов для state() и archivePage(): по ближайшему
// дедлайну, равные ключи — по id. Хелпер один, чтобы первая страница списка и
// архивное продолжение были согласованными последовательностями (репорт 2026-10-29).
// Ключ считается один раз на запись: taskTargetMs строит Intl.DateTimeFormat
// (несколько на вызов) и слишком дорог, чтобы вызывать его из компаратора
// на каждое сравнение.
function sortByTaskDeadline(rows, timeZone) {
  const decorated = rows.map((row) => ({ row, at: taskTargetMs(row, timeZone) }));
  decorated.sort((a, b) => {
    // taskTargetMs возвращает конечное число или MAX_SAFE_INTEGER: обе
    // «бесконечности» равны и уходят в конец, tie-break по id.
    const ta = a.at, tb = b.at;
    return ta - tb || byRowId(a.row.id, b.row.id);
  });
  return decorated.map(({ row }) => row);
}

function nextDateOccurrence(item, timeZone) {
  if (!item || !item.day) return Number.MAX_SAFE_INTEGER;
  // Ежемесячная дата наступает каждый месяц — считаем ближайшее наступление.
  if (Number(item.monthly) === 1) return nextMonthlyOccurrenceMs(item, timeZone);
  const parts = String(item.day).split("-");
  if (parts.length !== 3) return Number.MAX_SAFE_INTEGER;
  const month = Number(parts[1]) - 1;
  const date = Number(parts[2]);
  if (!Number.isFinite(month) || !Number.isFinite(date)) return Number.MAX_SAFE_INTEGER;
  const tz = timeZone || "UTC";
  const now = new Date();
  const todayParts = cachedFormatter("en-CA", tz, { year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const [todayYear, todayMonth, todayDay] = todayParts.split("-").map(Number);
  const today = makeDateInTimeZone(todayYear, todayMonth - 1, todayDay, 0, 0, tz);
  let hours = 12, minutes = 0;
  if (item.time && /^\d{2}:\d{2}$/.test(item.time)) {
    const [hh, mm] = String(item.time).split(":").map(Number);
    if (Number.isFinite(hh) && Number.isFinite(mm)) { hours = hh; minutes = mm; }
  }
  const isRecurring = !!item.recurs;
  const currentYear = Number(cachedFormatter("en-US", tz, { year: "numeric" }).format(now));
  // BUG-3-02 (аудит 2026-11-23): первое наступление повторяющейся даты — сама
  // dates.day: поиск не начинается раньше исходного года.
  const sourceYear = Number(parts[0]);
  const startYear = isRecurring && Number.isFinite(sourceYear)
    ? Math.max(currentYear, sourceYear)
    : currentYear;
  const years = isRecurring
    ? Array.from({ length: RECURRENCE_YEARS }, (_, index) => startYear + index)
    : [Number(parts[0])];
  const fmt = cachedFormatter("en-US", tz, { month: "2-digit", day: "2-digit" });
  for (const year of years) {
    const candidate = makeDateInTimeZone(year, month, date, hours, minutes, tz);
    const cparts = fmt.formatToParts(candidate);
    const cm = Number(cparts.find((p) => p.type === "month")?.value);
    const cd = Number(cparts.find((p) => p.type === "day")?.value);
    if (cm !== month + 1 || cd !== date) continue;
    if (!isRecurring || candidate >= today) return candidate.getTime();
  }
  // Для ежегодного события не используем исходную (возможно прошедшую) дату как результат.
  if (isRecurring) return Number.MAX_SAFE_INTEGER;
  const fallback = makeDateInTimeZone(Number(parts[0]), month, date, hours, minutes, tz);
  return Number.isNaN(fallback.getTime()) ? Number.MAX_SAFE_INTEGER : fallback.getTime();
}

// Дата — событие дня, а не момента: не-ежегодная запись прошедшая только когда
// прошёл её календарный день. Сравнение по timestamp отправляло «сегодня» в
// прошедшие уже после полудня (12:00 — время по умолчанию), хотя интерфейс
// подписывает её «Сегодня» (репорт 2026-10-29).
function isPastDate(row, timeZone, nowMs) {
  // Ежемесячная дата — повторяющаяся: в «прошедшие» не попадает никогда.
  if (!row || row.recurs || Number(row.monthly) === 1) return false;
  const day = String(row.day || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  return day < localDay(timeZone || "UTC", nowMs);
}

// Сортировка дат для /api/state: сначала будущие по ближайшему наступлению,
// затем прошедшие не-ежегодные от свежих к старым. Timestamp считается один
// раз на запись: nextDateOccurrence строит Intl.DateTimeFormat и слишком
// дорог, чтобы вызывать его из компаратора на каждое сравнение. Равные ключи
// разбираются по id: порядок в state() и в архивном продолжении обязан совпадать.
function sortDateRows(rows, timeZone, nowMs = Date.now()) {
  const decorated = rows.map((row) => ({ row, at: nextDateOccurrence(row, timeZone) }));
  decorated.sort(({ row: a, at: ta }, { row: b, at: tb }) => {
    const aPast = isPastDate(a, timeZone, nowMs);
    const bPast = isPastDate(b, timeZone, nowMs);
    if (aPast !== bPast) return aPast ? 1 : -1;
    if (aPast && bPast) return tb - ta || byRowId(a.id, b.id);
    return ta - tb || byRowId(a.id, b.id);
  });
  return decorated.map(({ row }) => row);
}

// RAofP: my_rating — голос текущего пользователя (null — ещё не оценил),
// pair_rating — среднее по всем голосам пары (1–10, один знак). Оценок
// максимум две, поэтому считаем в памяти, без SQL-агрегата на карточку.
function attachMovieRatings(movies, ratingRows, userId) {
  const ratingIndex = new Map();
  for (const row of ratingRows || []) {
    const key = Number(row.movie_id);
    const entry = ratingIndex.get(key) || { sum: 0, count: 0, mine: null };
    entry.sum += Number(row.rating);
    entry.count += 1;
    if (Number(row.tg_id) === Number(userId)) entry.mine = Number(row.rating);
    ratingIndex.set(key, entry);
  }
  for (const movie of movies || []) {
    const entry = ratingIndex.get(Number(movie.id));
    movie.my_rating = entry?.mine ?? null;
    movie.pair_rating = entry?.count ? Math.round((entry.sum / entry.count) * 10) / 10 : null;
  }
  return movies;
}

// --- Группы фильмов/сериалов («Кино», migrations/0047) ---
// Группа — визуальная стопка связанных записей: метаданные в movie_groups,
// связи и ручной порядок в movie_group_items. Части остаются строками movies
// со своими рейтингами, датами просмотра и деталями.
const MOVIE_GROUP_TYPES = new Set(["franchise", "story", "versions", "collection"]);
const MOVIE_GROUP_TITLE_MAX = 100;
const MOVIE_GROUP_MAX_ITEMS = 100;
const MOVIE_GROUP_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function movieGroupType(value) {
  return MOVIE_GROUP_TYPES.has(value) ? value : null;
}

async function movieGroupOr404(env, pairId, groupId) {
  if (!MOVIE_GROUP_ID_RE.test(String(groupId || ""))) {
    throw new HttpError(400, "Некорректный идентификатор группы", "INVALID_GROUP_ID");
  }
  const group = await env.DB.prepare("SELECT id,title,group_type,created_by,created_at,updated_at FROM movie_groups WHERE id=? AND pair_id=?")
    .bind(groupId, pairId).first();
  if (!group) throw new HttpError(404, "Группа не найдена", "NOT_FOUND");
  return group;
}

// Сводки всех групп пары для /api/state: считаются по ВСЕЙ группе в базе,
// а не по загруженной странице — карточка-стопка показывает честный прогресс.
async function movieGroupSummaries(env, pairId) {
  const rows = await env.DB.prepare(`SELECT g.id,g.title,g.group_type,g.created_at,g.updated_at,
      gi.movie_id,gi.position,m.watched,m.year,m.kind,m.rating,m.rating_source,m.runtime,m.episodes,m.genres,m.created_at AS movie_created_at,
      (SELECT ROUND(AVG(r.rating),1) FROM movie_ratings r WHERE r.movie_id=m.id) AS pair_rating
    FROM movie_groups g
    JOIN movie_group_items gi ON gi.group_id=g.id AND gi.pair_id=g.pair_id
    JOIN movies m ON m.id=gi.movie_id AND m.pair_id=g.pair_id
    WHERE g.pair_id=? ORDER BY g.id, gi.position ASC, gi.movie_id ASC`).bind(pairId).all();
  const groups = new Map();
  for (const row of rows.results || []) {
    let group = groups.get(row.id);
    if (!group) {
      group = { id: row.id, title: row.title, group_type: row.group_type, created_at: row.created_at, updated_at: row.updated_at, total_count: 0, open_count: 0, watched_count: 0, open_movie_count: 0, open_series_count: 0, watched_movie_count: 0, watched_series_count: 0, watched_percent: 0, last_added_at: 0, raofp_sum: 0, raofp_count: 0, movie_count: 0, series_count: 0, anchor: null };
      groups.set(row.id, group);
    }
    group.total_count += 1;
    if (row.kind === "series") group.series_count += 1; else group.movie_count += 1;
    group.last_added_at = Math.max(group.last_added_at, Number(row.movie_created_at) || 0);
    if (Number(row.watched) === 1) {
      group.watched_count += 1;
      if (row.kind === "series") group.watched_series_count += 1; else group.watched_movie_count += 1;
      const pr = Number(row.pair_rating);
      if (Number.isFinite(pr) && pr > 0) { group.raofp_sum += pr; group.raofp_count += 1; }
    } else {
      group.open_count += 1;
      if (row.kind === "series") group.open_series_count += 1; else group.open_movie_count += 1;
    }
    // anchor — первая часть по ручному порядку: по ней группа сортируется
    // в общем списке, даже когда сама часть за пределами первых 200 записей.
    if (!group.anchor) {
      group.anchor = { movie_id: row.movie_id, year: row.year, kind: row.kind, rating: row.rating, rating_source: row.rating_source, runtime: row.runtime, episodes: row.episodes, genres: row.genres, created_at: row.movie_created_at };
    }
  }
  for (const group of groups.values()) {
    group.watched_percent = group.total_count ? Math.round((group.watched_count * 100) / group.total_count) : 0;
    // Сортировочные значения группы: «добавлено» — по самой свежей части,
    // RAofP — среднее оценок просмотренных частей.
    group.sort_added_at = group.last_added_at || group.created_at || 0;
    group.sort_raofp = group.raofp_count ? Math.round((group.raofp_sum / group.raofp_count) * 10) / 10 : null;
    delete group.last_added_at;
    delete group.raofp_sum;
    delete group.raofp_count;
  }
  return [...groups.values()];
}

// Полное содержимое группы: все части независимо от STATE_ACTIVE_LIMIT —
// раскрытая стопка не должна зависеть от догруженного архива.
async function movieGroupDetail(env, pair, groupId, userId) {
  const group = await movieGroupOr404(env, pair.id, groupId);
  const items = await env.DB.prepare(`SELECT m.id,m.imdb_id,m.title,m.year,m.kind,m.rating,m.rating_source,m.rating_checked_at,
      m.genres,m.runtime,m.seasons,m.episodes,m.url,m.watched,m.watched_at,m.watched_by,m.resume_position,m.created_by,m.created_at,
      gi.group_id AS group_id,gi.position AS group_position
    FROM movie_group_items gi JOIN movies m ON m.id=gi.movie_id AND m.pair_id=gi.pair_id
    WHERE gi.group_id=? AND gi.pair_id=? ORDER BY gi.position ASC, gi.movie_id ASC`)
    .bind(groupId, pair.id).all();
  const list = items.results || [];
  const ratingRows = await env.DB.prepare(`SELECT r.movie_id,r.tg_id,r.rating FROM movie_ratings r
    JOIN movies m ON m.id=r.movie_id WHERE m.pair_id=?`).bind(pair.id).all();
  attachMovieRatings(list, ratingRows?.results, userId);
  return { ...group, items: list };
}

// После удаления/переноса/отвязки: группа с менее чем двумя частями
// расформировывается — оставшаяся запись становится обычной карточкой.
async function disbandGroupIfSingleton(env, pairId, groupId) {
  const countRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM movie_group_items WHERE group_id=? AND pair_id=?")
    .bind(groupId, pairId).first();
  const count = Number(countRow?.n || 0);
  if (count >= 2) return false;
  // movie_groups_after_delete_cleanup removes the remaining items in the
  // same SQL command — no transaction is needed.
  await env.DB.prepare("DELETE FROM movie_groups WHERE id=? AND pair_id=?").bind(groupId, pairId).run();
  return true;
}

function isMissingPhotoSchemaError(error) {
  return /no such column:\s*(?:m\.|w\.)?(?:photo_id|operation_id)|no such table:\s*(?:photos|photo_data_chunks|photo_uploads|photo_upload_chunks)/i.test(String(error?.message || error));
}

function photoSchemaPendingError() {
  return new HttpError(503, "Обновление базы ещё не завершено", "PHOTO_SCHEMA_PENDING");
}

async function queryWishRows(env, sql, args) {
  try {
    return await env.DB.prepare(sql).bind(...args).all();
  } catch (error) {
    if (!isMissingPhotoSchemaError(error)) throw error;
    return await env.DB.prepare(sql.replace("w.photo_id", "NULL AS photo_id")).bind(...args).all();
  }
}

const PHOTO_UPLOAD_TTL = 3600;
// Serverless.call input/response bridge is fastest with large JSON chunks.
// 512 KiB stays safely inside the 2 MiB JSON body limit after Base64 expansion
// and cuts the number of bridge calls in half compared with 256 KiB.
const PHOTO_UPLOAD_CHUNK_SIZE = 512 * 1024;

function photoRequestIdFor(request) {
  const supplied = request?.headers?.get?.("x-request-id");
  if (supplied) return String(supplied).slice(0, 80);
  try { return globalThis.crypto.randomUUID(); } catch { return `req-${Date.now()}`; }
}

function photoLog(requestId, stage, fields = {}) {
  // Пошаговые этапы фото-пайплайна включаются только явным флагом в
  // окружении/стенде: в production это десятки строк лога на каждый чанк.
  if (!globalThis.__DUOPLAN_PHOTO_DEBUG) return;
  console.log("PHOTO_STAGE", JSON.stringify({ requestId, stage, ...fields }));
}

function photoLogFailure(requestId, stage, error, fields = {}) {
  // Ошибки клиента (4xx: нет фото, не тот формат, превышен лимит) — обычные
  // рабочие ситуации: по ним пишем короткую строку без стека и профиля среды.
  const status = Number(error?.status || 0);
  const clientError = status >= 400 && status < 500;
  const report = {
    requestId,
    stage,
    ...fields,
    errorType: error?.name || typeof error,
    code: error?.code || null,
    error: String(error?.message || error),
  };
  if (!clientError) {
    report.decoder = "pure-js";
    report.runtimeAtob = typeof globalThis.atob;
    report.causeType = error?.cause?.name || null;
    report.detail = error?.detail || error?.cause?.message || null;
    report.stack = String(error?.stack || "").slice(0, 2000);
  }
  console.error("PHOTO_STAGE", JSON.stringify(report));
}

function makePhotoUploadId() {
  try { return globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 24); } catch { return `${Date.now()}${Math.random().toString(36).slice(2, 10)}`; }
}

function photoUploadBase64Length(size) {
  return Math.ceil(size / 3) * 4;
}

function photoUploadChunkBase64Length(meta, index) {
  const total = photoUploadBase64Length(Number(meta.size));
  return Math.max(0, Math.min(Number(meta.chunk_size), total - index * Number(meta.chunk_size)));
}

function photoUploadExpectedChunkBytes(meta, index) {
  const base64Length = photoUploadChunkBase64Length(meta, index);
  if (!base64Length) return 0;
  const padding = Number(meta.size) % 3 === 0 ? 0 : 3 - (Number(meta.size) % 3);
  return (base64Length / 4) * 3 - (index === Number(meta.total_chunks) - 1 ? padding : 0);
}

function photoUploadBytesEqual(a, b) {
  const left = a instanceof Uint8Array ? a : new Uint8Array(a || []);
  const right = b instanceof Uint8Array ? b : new Uint8Array(b || []);
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) if (left[i] !== right[i]) return false;
  return true;
}

// A-2: просроченные чанковые загрузки и их BLOB-чанки должны удаляться
// периодическим cron независимо от активности пользователя. Возвращает счётчики
// для метрик; при options.rethrow пробрасывает сбой (использует cron).
export async function photoUploadCleanupExpired(env, options = {}) {
  const cutoff = now();
  let uploads = 0;
  let chunks = 0;
  try {
    const expired = await env.DB.prepare("SELECT id FROM photo_uploads WHERE expires_at < ?").bind(cutoff).all();
    const ids = (expired.results || []).map((row) => String(row.id)).filter(Boolean);
    for (let start = 0; start < ids.length; start += 90) {
      const chunk = ids.slice(start, start + 90);
      const deleted = await env.DB.prepare(`DELETE FROM photo_upload_chunks WHERE upload_id IN (${chunk.map(() => "?").join(",")})`)
        .bind(...chunk).run();
      chunks += Number(deleted?.meta?.changes || 0);
    }
    if (ids.length) {
      const deleted = await env.DB.prepare("DELETE FROM photo_uploads WHERE expires_at < ?").bind(cutoff).run();
      uploads += Number(deleted?.meta?.changes || 0);
    }
    // Сиротские чанки без родительской строки: FK на Serverless не обеспечиваются.
    // Условие безопасно — при штатном порядке записей сначала создаётся родитель.
    const orphanUploadChunks = await env.DB.prepare(
      "DELETE FROM photo_upload_chunks WHERE upload_id NOT IN (SELECT id FROM photo_uploads)"
    ).run();
    chunks += Number(orphanUploadChunks?.meta?.changes || 0);
    const orphanPhotoChunks = await env.DB.prepare(
      "DELETE FROM photo_data_chunks WHERE photo_id NOT IN (SELECT id FROM photos)"
    ).run();
    chunks += Number(orphanPhotoChunks?.meta?.changes || 0);
    const expiredAttachments = await env.DB.prepare("SELECT id FROM memory_attachment_uploads WHERE expires_at < ?").bind(cutoff).all();
    const attachmentIds = (expiredAttachments.results || []).map((row) => String(row.id)).filter(Boolean);
    for (let start = 0; start < attachmentIds.length; start += 90) {
      const chunk = attachmentIds.slice(start, start + 90);
      const deleted = await env.DB.prepare(`DELETE FROM memory_attachment_upload_chunks WHERE upload_id IN (${chunk.map(() => "?").join(",")})`)
        .bind(...chunk).run();
      chunks += Number(deleted?.meta?.changes || 0);
    }
    if (attachmentIds.length) {
      const deleted = await env.DB.prepare("DELETE FROM memory_attachment_uploads WHERE expires_at < ?").bind(cutoff).run();
      uploads += Number(deleted?.meta?.changes || 0);
    }
    const orphanAttachmentChunks = await env.DB.prepare(
      "DELETE FROM memory_attachment_chunks WHERE attachment_id NOT IN (SELECT id FROM memory_attachments)"
    ).run();
    chunks += Number(orphanAttachmentChunks?.meta?.changes || 0);
    return { uploads, chunks };
  } catch (error) {
    if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
    photoLog("cleanup", "photo_upload_cleanup_failed", { error: String(error?.message || error) });
    if (options.rethrow) throw error;
    return { uploads, chunks, error: String(error?.message || error) };
  }
}

async function photoUploadRemove(env, uploadId) {
  await env.DB.prepare("DELETE FROM photo_upload_chunks WHERE upload_id=?").bind(uploadId).run();
  await env.DB.prepare("DELETE FROM photo_uploads WHERE id=?").bind(uploadId).run();
}

async function photoUploadMeta(env, uploadId) {
  try {
    return await env.DB.prepare("SELECT id,owner_id,pair_id,entity_type,entity_id,filename,extension,mime_type,size,chunk_size,total_chunks,sha256,operation_id,status,result_photo_id,result_json,started_at,completed_at,created_at,expires_at FROM photo_uploads WHERE id=?").bind(uploadId).first();
  } catch (error) {
    if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
    throw error;
  }
}

async function photoUploadMetaForUser(env, user, uploadId) {
  const meta = await photoUploadMeta(env, uploadId);
  if (!meta || Number(meta.owner_id) !== Number(user.tg_id)) {
    throw new HttpError(404, "Загрузка фотографии не найдена или истекла", "PHOTO_UPLOAD_NOT_FOUND");
  }
  const pair = await membership(env, user.tg_id);
  if (!pair || Number(pair.id) !== Number(meta.pair_id)) {
    throw new HttpError(404, "Загрузка фотографии не найдена или истекла", "PHOTO_UPLOAD_NOT_FOUND");
  }
  if (Number(meta.expires_at) < now()) {
    await photoUploadRemove(env, uploadId).catch((error) => console.error("photo upload expiry cleanup failed", error));
    throw new HttpError(404, "Загрузка фотографии не найдена или истекла", "PHOTO_UPLOAD_NOT_FOUND");
  }
  return { meta, pair };
}

async function photoUploadInit(env, user, body, requestId) {
  const pair = await membership(env, user.tg_id);
  if (!pair) throw new HttpError(400, "Фотографии живут в пространстве пары — сначала добавьте партнёра", "NO_PAIR");
  validateSchema(body, {
    entity_type: { type: "string" },
    entity_id: { type: "number", required: true },
    filename: { type: "string", required: true },
    mime_type: { type: "string", required: true },
    size: { type: "number", required: true },
    sha256: { type: "string" },
    operation_id: { type: "string" },
  });
  await photoUploadCleanupExpired(env);
  const entityType = body.entity_type === undefined ? "memory" : String(body.entity_type);
  const entityId = Number(body.entity_id);
  const { row: memory } = await photoTargetRow(env, pair, entityType, entityId);
  if (!memory) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
  if (entityType === "wish" && Number(memory.owner_id) !== Number(user.tg_id)) {
    throw new HttpError(403, "Желание принадлежит партнёру", "WISH_NOT_OWNER");
  }
  const filename = photoFilename(body.filename);
  const declaredMime = String(body.mime_type || "").toLowerCase();
  if (!PHOTO_TYPES[declaredMime]) throw new HttpError(415, "Этот формат изображения не поддерживается", "PHOTO_TYPE_UNSUPPORTED");
  const extension = photoExtension(filename);
  if (!extension || !PHOTO_TYPES[declaredMime].ext.includes(extension)) {
    throw new HttpError(400, "Расширение файла не соответствует изображению", "PHOTO_EXTENSION_MISMATCH");
  }
  const size = Number(body.size);
  if (!Number.isSafeInteger(size) || size <= 0) throw new HttpError(400, "Файл пустой", "PHOTO_EMPTY");
  const suppliedSha = body.sha256 === undefined || body.sha256 === null ? null : String(body.sha256).toLowerCase();
  if (suppliedSha && !/^[a-f0-9]{64}$/.test(suppliedSha)) throw new HttpError(400, "Некорректная контрольная сумма файла", "INVALID_PHOTO_CHECKSUM");
  const operationId = body.operation_id === undefined || body.operation_id === null ? null : String(body.operation_id).slice(0, 120);
  const chunkSize = PHOTO_UPLOAD_CHUNK_SIZE;
  const totalChunks = Math.ceil(photoUploadBase64Length(size) / chunkSize);
  if (!Number.isSafeInteger(totalChunks) || totalChunks <= 0) {
    throw new HttpError(400, "Размер файла слишком велик для чанковой загрузки", "PHOTO_UPLOAD_TOO_LARGE");
  }
  const uploadId = makePhotoUploadId();
  const stamp = now();
  try {
    await env.DB.prepare("INSERT INTO photo_uploads(id,owner_id,pair_id,entity_type,entity_id,filename,extension,mime_type,size,chunk_size,total_chunks,sha256,operation_id,status,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .bind(uploadId, user.tg_id, pair.id, entityType, entityId, filename, extension, declaredMime, size, chunkSize, totalChunks, suppliedSha, operationId, "pending", stamp, stamp + PHOTO_UPLOAD_TTL).run();
  } catch (error) {
    if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
    throw error;
  }
  photoLog(requestId, "photo_upload_init", { uploadId, size, bytes: size, totalChunks, chunkSize });
  return json({ upload_id: uploadId, chunk_size: chunkSize, total_chunks: totalChunks });
}

async function photoUploadChunk(env, user, body, requestId) {
  validateSchema(body, {
    upload_id: { type: "string", required: true },
    index: { type: "number", required: true },
    data_base64: { type: "string", required: true },
  });
  const uploadId = String(body.upload_id);
  const index = Number(body.index);
  const rawData = String(body.data_base64);
  const data = rawData;
  if (!Number.isSafeInteger(index) || index < 0) throw new HttpError(400, "Некорректный номер части загрузки", "INVALID_UPLOAD_CHUNK");
  const { meta } = await photoUploadMetaForUser(env, user, uploadId);
  if (index >= Number(meta.total_chunks)) throw new HttpError(400, "Некорректный номер части загрузки", "INVALID_UPLOAD_CHUNK");
  const expectedBase64Length = photoUploadChunkBase64Length(meta, index);
  if (data.length !== expectedBase64Length) {
    throw new HttpError(400, "Размер части не совпал с ожидаемым", "PHOTO_CHUNK_SIZE_MISMATCH");
  }
  const bytes = decodeBase64(data);
  const expectedBytes = photoUploadExpectedChunkBytes(meta, index);
  if (bytes.length !== expectedBytes) throw new HttpError(400, "Размер части не совпал с ожидаемым", "PHOTO_CHUNK_SIZE_MISMATCH");
  let existing = null;
  try {
    existing = await env.DB.prepare("SELECT size,data FROM photo_upload_chunks WHERE upload_id=? AND chunk_index=?").bind(uploadId, index).first();
  } catch (error) {
    if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
    throw error;
  }
  if (existing) {
    if (Number(existing.size) === bytes.length && photoUploadBytesEqual(existing.data, bytes)) {
      photoLog(requestId, "photo_upload_chunk_retry", { uploadId, index, size: data.length });
      return json({ ok: true, index, size: bytes.length, retry: true });
    }
    throw new HttpError(409, "Часть загрузки уже передана с другими данными", "PHOTO_CHUNK_CONFLICT");
  }
  try {
    await env.DB.prepare("INSERT INTO photo_upload_chunks(upload_id,chunk_index,size,data) VALUES(?,?,?,?)").bind(uploadId, index, bytes.length, bytes).run();
  } catch (error) {
    if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
    if (/UNIQUE|constraint/i.test(String(error?.message || error))) {
      const raced = await env.DB.prepare("SELECT size,data FROM photo_upload_chunks WHERE upload_id=? AND chunk_index=?").bind(uploadId, index).first();
      if (raced && Number(raced.size) === bytes.length && photoUploadBytesEqual(raced.data, bytes)) {
        return json({ ok: true, index, size: bytes.length, retry: true });
      }
      throw new HttpError(409, "Часть загрузки уже передана с другими данными", "PHOTO_CHUNK_CONFLICT");
    }
    throw error;
  }
  photoLog(requestId, "photo_upload_chunk", { uploadId, index, size: data.length, bytes: bytes.length });
  return json({ ok: true, index, size: bytes.length });
}

async function photoTargetRow(env, pair, entityType, entityId) {
  if (entityType !== "memory" && entityType !== "wish") {
    throw new HttpError(400, "Неизвестный тип сущности", "INVALID_PHOTO_ENTITY");
  }
  const table = entityType === "wish" ? "wishes" : "memories";
  const ownerField = entityType === "wish" ? "owner_id" : "author_id AS owner_id";
  try {
    const row = await env.DB.prepare(`SELECT id,photo_id,${ownerField} FROM ${table} WHERE id=? AND pair_id=?`).bind(entityId, pair.id).first();
    return { row, table };
  } catch (error) {
    if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
    throw error;
  }
}

function photoInfoFromRow(row) {
  return {
    id: Number(row.id),
    filename: row.filename,
    extension: row.extension,
    mime_type: row.mime_type,
    size: Number(row.size),
    sha256: row.sha256
  };
}

async function deletePhotoIfUnreferenced(env, photoId) {
  const id = Number(photoId);
  if (!(id > 0)) return;
  try {
    const wish = await env.DB.prepare("SELECT 1 AS n FROM wishes WHERE photo_id=? LIMIT 1").bind(id).first();
    if (wish) return;
    const memory = await env.DB.prepare("SELECT 1 AS n FROM memories WHERE photo_id=? LIMIT 1").bind(id).first();
    if (memory) return;
  } catch (error) {
    if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
    throw error;
  }
  await photoDeleteById(env, id);
}

async function savePhotoForMemory(env, user, pair, details, bytes, requestId) {
  const { row: memory } = await photoTargetRow(env, pair, details.entityType, details.entityId);
  if (!memory) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
  if (details.entityType === "wish" && Number(memory.owner_id) !== Number(user.tg_id)) {
    throw new HttpError(403, "Желание принадлежит партнёру", "WISH_NOT_OWNER");
  }
  const operationId = details.operationId ? String(details.operationId).slice(0, 120) : null;
  if (operationId) {
    try {
      const existing = await env.DB.prepare("SELECT id,filename,extension,mime_type,size,sha256 FROM photos WHERE pair_id=? AND operation_id=?")
        .bind(pair.id, operationId).first();
      if (existing) {
        photoLog(requestId, "photo_operation_replay", { photo_id: Number(existing.id), entity_type: details.entityType, entity_id: details.entityId });
        return { photoId: Number(existing.id), photo: photoInfoFromRow(existing), replayed: true };
      }
    } catch (error) {
      if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
      throw error;
    }
  }
  if (!bytes.length) throw new HttpError(400, "Файл пустой", "PHOTO_EMPTY");
  const detected = detectPhotoType(bytes);
  if (!detected) throw new HttpError(415, "Содержимое файла не является поддерживаемым изображением", "PHOTO_TYPE_UNSUPPORTED");
  const declaredFamily = details.declaredMime === "image/heif" ? "image/heic" : details.declaredMime;
  const detectedFamily = detected === "image/heif" ? "image/heic" : detected;
  if (declaredFamily !== detectedFamily) {
    throw new HttpError(400, "Тип файла не соответствует содержимому", "PHOTO_TYPE_MISMATCH");
  }
  if (!details.extension || !PHOTO_TYPES[details.declaredMime].ext.includes(details.extension)) {
    throw new HttpError(400, "Расширение файла не соответствует изображению", "PHOTO_EXTENSION_MISMATCH");
  }
  const digest = await sha256Hex(bytes);
  if (details.expectedSha256 && String(details.expectedSha256).toLowerCase() !== digest) {
    throw new HttpError(400, "Контрольная сумма загруженного файла не совпала", "PHOTO_CHECKSUM_MISMATCH");
  }
  photoLog(requestId, "photo_insert_started", { entity_id: details.entityId, size: bytes.length });
  const inline = bytes.length <= PHOTO_INLINE_MAX_BYTES;
  let inserted;
  try {
    inserted = await env.DB.prepare("INSERT INTO photos(pair_id,owner_id,entity_type,entity_id,filename,extension,mime_type,size,sha256,data,operation_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id")
      .bind(pair.id, user.tg_id, details.entityType, details.entityId, details.filename, details.extension, details.declaredMime, bytes.length, digest, inline ? bytes : new Uint8Array(0), operationId, now()).first();
  } catch (error) {
    photoLogFailure(requestId, "photo_insert_failed", error, { entity_id: details.entityId, size: bytes.length });
    if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
    if (operationId && /UNIQUE|constraint/i.test(String(error?.message || error))) {
      const raced = await env.DB.prepare("SELECT id,filename,extension,mime_type,size,sha256 FROM photos WHERE pair_id=? AND operation_id=?")
        .bind(pair.id, operationId).first();
      if (raced) {
        photoLog(requestId, "photo_operation_replay", { photo_id: Number(raced.id), entity_type: details.entityType, entity_id: details.entityId });
        return { photoId: Number(raced.id), photo: photoInfoFromRow(raced), replayed: true };
      }
    }
    throw new HttpError(500, "Не удалось сохранить фотографию", "PHOTO_SAVE_FAILED");
  }
  const photoId = Number(inserted?.id);
  if (!photoId) throw new HttpError(500, "Не удалось сохранить фотографию", "PHOTO_SAVE_FAILED");
  photoLog(requestId, "photo_insert_completed", { photo_id: photoId, inline });
  if (!inline) {
    try {
      for (let index = 0, offset = 0; offset < bytes.length; index += 1, offset += PHOTO_STORAGE_CHUNK_BYTES) {
        const part = bytes.subarray(offset, Math.min(offset + PHOTO_STORAGE_CHUNK_BYTES, bytes.length));
        await env.DB.prepare("INSERT INTO photo_data_chunks(photo_id,chunk_index,size,data) VALUES(?,?,?,?)")
          .bind(photoId, index, part.length, part).run();
      }
      photoLog(requestId, "photo_chunks_stored", { photo_id: photoId, size: bytes.length });
    } catch (error) {
      photoLogFailure(requestId, "photo_chunks_store_failed", error, { photo_id: photoId, size: bytes.length });
      await photoDeleteById(env, photoId).catch((cleanupError) => console.error("photo cleanup failed", cleanupError));
      if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
      throw new HttpError(500, "Не удалось сохранить фотографию", "PHOTO_SAVE_FAILED");
    }
  }
  const photo = { id: photoId, filename: details.filename, extension: details.extension, mime_type: details.declaredMime, size: bytes.length, sha256: digest };
  return await attachSavedPhoto(env, pair, details, memory, photoId, photo, requestId);
}

async function attachSavedPhoto(env, pair, details, memory, photoId, initialPhoto, requestId) {
  let photo = initialPhoto;
  let resultPhotoId = photoId;
  const previousId = Number(memory.photo_id || 0);
  try {
    if (details.entityType === "memory") {
      await env.DB.prepare("UPDATE memories SET photo_id=COALESCE(photo_id,?) WHERE id=? AND pair_id=?")
        .bind(photoId, details.entityId, pair.id).run();
    } else {
      // Compare-and-set on the previous photo_id: two concurrent replacements
      // cannot silently overwrite each other. The loser removes its own photo.
      const linked = await env.DB.prepare("UPDATE wishes SET photo_id=? WHERE id=? AND pair_id=? AND photo_id IS ?")
        .bind(photoId, details.entityId, pair.id, memory.photo_id ?? null).run();
      if (Number(linked?.meta?.changes ?? 0) === 0) {
        const current = await env.DB.prepare("SELECT photo_id FROM wishes WHERE id=? AND pair_id=?").bind(details.entityId, pair.id).first();
        if (!current) {
          await photoDeleteById(env, photoId).catch((cleanupError) => console.error("photo cleanup failed", cleanupError));
          throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
        }
        const winnerId = Number(current.photo_id || 0);
        if (winnerId !== photoId) {
          await photoDeleteById(env, photoId).catch((cleanupError) => console.error("photo cleanup failed", cleanupError));
          const winner = winnerId ? await photoRecord(env, winnerId) : null;
          photoLog(requestId, "photo_wish_replace_lost", { photo_id: photoId, winner_id: winnerId });
          // Инвариант A-4: photoId и photo описывают одну существующую запись.
          // Проигравшая загрузка возвращает фактического победителя, только
          // если он ещё прикреплён к желанию и не удалён; иначе — null.
          const stillAttached = winner && Number(current.photo_id) === winnerId;
          photo = stillAttached ? photoInfoFromRow(winner) : null;
          resultPhotoId = stillAttached ? winnerId : 0;
        }
      }
    }
    photoLog(requestId, "photo_entity_update_completed", { photo_id: photoId, entity_type: details.entityType, entity_id: details.entityId });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    photoLogFailure(requestId, "photo_entity_update_failed", error, { photo_id: photoId, entity_type: details.entityType, entity_id: details.entityId });
    await photoDeleteById(env, photoId).catch((cleanupError) => console.error("photo cleanup failed", cleanupError));
    if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
    throw error;
  }
  if (details.entityType === "wish" && previousId && previousId !== photoId) {
    await deletePhotoIfUnreferenced(env, previousId).catch((cleanupError) => console.error("photo cleanup failed", cleanupError));
  }
  return { photoId: resultPhotoId, photo, replayed: false };
}

// P1.1: финализация чанковой загрузки без сборки всего файла в один буфер.
// Каждый чанк декодируется и хешируется по одному; в БД данные копируются
// отдельными строками photo_data_chunks.
async function savePhotoFromUpload(env, user, pair, details, meta, uploadId, requestId) {
  const { row: memory } = await photoTargetRow(env, pair, details.entityType, details.entityId);
  if (!memory) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
  if (details.entityType === "wish" && Number(memory.owner_id) !== Number(user.tg_id)) {
    throw new HttpError(403, "Желание принадлежит партнёру", "WISH_NOT_OWNER");
  }
  const operationId = details.operationId ? String(details.operationId).slice(0, 120) : null;
  if (operationId) {
    try {
      const existing = await env.DB.prepare("SELECT id,filename,extension,mime_type,size,sha256 FROM photos WHERE pair_id=? AND operation_id=?")
        .bind(pair.id, operationId).first();
      if (existing) {
        photoLog(requestId, "photo_operation_replay", { photo_id: Number(existing.id), entity_type: details.entityType, entity_id: details.entityId });
        return { photoId: Number(existing.id), photo: photoInfoFromRow(existing), replayed: true };
      }
    } catch (error) {
      if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
      throw error;
    }
  }
  const totalSize = Number(meta.size);
  const totalChunks = Number(meta.total_chunks);
  const hasher = createSha256();
  const inline = totalSize <= PHOTO_INLINE_MAX_BYTES;
  const inlineParts = [];
  let head = new Uint8Array(0);
  let received = 0;
  for (let index = 0; index < totalChunks; index += 1) {
    let row;
    try {
      row = await env.DB.prepare("SELECT size,data FROM photo_upload_chunks WHERE upload_id=? AND chunk_index=?").bind(uploadId, index).first();
    } catch (error) {
      if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
      throw error;
    }
    if (!row) throw new HttpError(400, `Загружены не все части фотографии (${index} из ${totalChunks})`, "PHOTO_UPLOAD_INCOMPLETE");
    const expectedBytes = photoUploadExpectedChunkBytes(meta, index);
    const chunk = row.data instanceof Uint8Array ? row.data : new Uint8Array(row.data || []);
    if (Number(row.size) !== expectedBytes || chunk.length !== expectedBytes) {
      throw new HttpError(400, "Размер части не совпал с ожидаемым", "PHOTO_CHUNK_SIZE_MISMATCH");
    }
    if (received + chunk.length > totalSize) throw new HttpError(400, "Размер фотографии не совпал с загруженным файлом", "PHOTO_SIZE_MISMATCH");
    hasher.update(chunk);
    if (index === 0) head = chunk.slice(0, Math.min(chunk.length, 64));
    if (inline) inlineParts.push(chunk.slice());
    received += chunk.length;
  }
  if (received !== totalSize) throw new HttpError(400, "Размер фотографии не совпал с загруженным файлом", "PHOTO_SIZE_MISMATCH");
  if (!totalSize) throw new HttpError(400, "Файл пустой", "PHOTO_EMPTY");
  const detected = detectPhotoType(head);
  if (!detected) throw new HttpError(415, "Содержимое файла не является поддерживаемым изображением", "PHOTO_TYPE_UNSUPPORTED");
  const declaredFamily = details.declaredMime === "image/heif" ? "image/heic" : details.declaredMime;
  const detectedFamily = detected === "image/heif" ? "image/heic" : detected;
  if (declaredFamily !== detectedFamily) {
    throw new HttpError(400, "Тип файла не соответствует содержимому", "PHOTO_TYPE_MISMATCH");
  }
  if (!details.extension || !PHOTO_TYPES[details.declaredMime].ext.includes(details.extension)) {
    throw new HttpError(400, "Расширение файла не соответствует изображению", "PHOTO_EXTENSION_MISMATCH");
  }
  const digest = hasher.digestHex();
  if (details.expectedSha256 && String(details.expectedSha256).toLowerCase() !== digest) {
    throw new HttpError(400, "Контрольная сумма загруженного файла не совпала", "PHOTO_CHECKSUM_MISMATCH");
  }
  let inlineBytes = new Uint8Array(0);
  if (inline) {
    inlineBytes = new Uint8Array(totalSize);
    let offset = 0;
    for (const part of inlineParts) {
      inlineBytes.set(part, offset);
      offset += part.length;
    }
  }
  let inserted;
  try {
    inserted = await env.DB.prepare("INSERT INTO photos(pair_id,owner_id,entity_type,entity_id,filename,extension,mime_type,size,sha256,data,operation_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id")
      .bind(pair.id, user.tg_id, details.entityType, details.entityId, details.filename, details.extension, details.declaredMime, totalSize, digest, inlineBytes, operationId, now()).first();
  } catch (error) {
    photoLogFailure(requestId, "photo_insert_failed", error, { entity_id: details.entityId, size: totalSize });
    if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
    if (operationId && /UNIQUE|constraint/i.test(String(error?.message || error))) {
      const raced = await env.DB.prepare("SELECT id,filename,extension,mime_type,size,sha256 FROM photos WHERE pair_id=? AND operation_id=?")
        .bind(pair.id, operationId).first();
      if (raced) {
        photoLog(requestId, "photo_operation_replay", { photo_id: Number(raced.id), entity_type: details.entityType, entity_id: details.entityId });
        return { photoId: Number(raced.id), photo: photoInfoFromRow(raced), replayed: true };
      }
    }
    throw new HttpError(500, "Не удалось сохранить фотографию", "PHOTO_SAVE_FAILED");
  }
  const photoId = Number(inserted?.id);
  if (!photoId) throw new HttpError(500, "Не удалось сохранить фотографию", "PHOTO_SAVE_FAILED");
  if (!inline) {
    try {
      // Потоковое перепаковывание в строки по PHOTO_STORAGE_CHUNK_BYTES:
      // рабочий буфер ограничен одним сохранённым чанком.
      const pending = new Uint8Array(PHOTO_STORAGE_CHUNK_BYTES);
      let pendingLen = 0;
      let chunkIndex = 0;
      const flushPayload = async () => {
        if (!pendingLen) return;
        const part = pending.slice(0, pendingLen);
        await env.DB.prepare("INSERT INTO photo_data_chunks(photo_id,chunk_index,size,data) VALUES(?,?,?,?)")
          .bind(photoId, chunkIndex, part.length, part).run();
        chunkIndex += 1;
        pendingLen = 0;
      };
      for (let index = 0; index < totalChunks; index += 1) {
        const row = await env.DB.prepare("SELECT data FROM photo_upload_chunks WHERE upload_id=? AND chunk_index=?").bind(uploadId, index).first();
        const part = row?.data instanceof Uint8Array ? row.data : new Uint8Array(row?.data || []);
        let offset = 0;
        while (offset < part.length) {
          const take = Math.min(PHOTO_STORAGE_CHUNK_BYTES - pendingLen, part.length - offset);
          pending.set(part.subarray(offset, offset + take), pendingLen);
          pendingLen += take;
          offset += take;
          if (pendingLen === PHOTO_STORAGE_CHUNK_BYTES) await flushPayload();
        }
      }
      await flushPayload();
      photoLog(requestId, "photo_chunks_stored", { photo_id: photoId, size: totalSize });
    } catch (error) {
      photoLogFailure(requestId, "photo_chunks_store_failed", error, { photo_id: photoId, size: totalSize });
      await photoDeleteById(env, photoId).catch((cleanupError) => console.error("photo cleanup failed", cleanupError));
      if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
      throw new HttpError(500, "Не удалось сохранить фотографию", "PHOTO_SAVE_FAILED");
    }
  }
  const photo = { id: photoId, filename: details.filename, extension: details.extension, mime_type: details.declaredMime, size: totalSize, sha256: digest };
  return await attachSavedPhoto(env, pair, details, memory, photoId, photo, requestId);
}

const PHOTO_COMPLETED_TTL = 24 * 3600;
const PHOTO_UPLOAD_CLAIM_STALE = 60000;

async function photoUploadReleaseClaim(env, uploadId) {
  await env.DB.prepare("UPDATE photo_uploads SET status='pending', started_at=NULL WHERE id=? AND status='saving'").bind(uploadId).run();
}

async function photoUploadMarkCompleted(env, uploadId, photoId, resultJson) {
  const stamp = now();
  // A-4: существование фото проверяется в том же UPDATE, что фиксирует
  // result_photo_id — отдельный SELECT оставлял окно гонки с удалением.
  const candidateId = Number(photoId) || 0;
  const row = await env.DB.prepare("UPDATE photo_uploads SET status='completed', result_photo_id=CASE WHEN ? > 0 AND EXISTS (SELECT 1 FROM photos WHERE id=?) THEN ? ELSE NULL END, result_json=?, completed_at=?, expires_at=? WHERE id=? RETURNING result_photo_id")
    .bind(candidateId, candidateId, candidateId, resultJson || null, stamp, stamp + PHOTO_COMPLETED_TTL, uploadId).first();
  return Number(row?.result_photo_id || 0) || null;
}

async function photoUploadCompletedResponse(env, user, meta) {
  if (meta.result_json) {
    try {
      const parsed = JSON.parse(String(meta.result_json));
      if (parsed && typeof parsed === "object") return parsed;
    } catch (error) {
      photoLogFailure("replay", "photo_upload_result_parse_failed", error, { uploadId: meta.id });
    }
  }
  const photoId = Number(meta.result_photo_id || 0);
  const row = photoId ? await photoRecord(env, photoId) : null;
  const stateResult = await state(env, user.tg_id);
  return { ...stateResult, photo: row ? photoInfoFromRow(row) : null };
}

async function photoUploadFinish(env, user, body, requestId) {
  validateSchema(body, { upload_id: { type: "string", required: true } });
  const uploadId = String(body.upload_id);
  const { meta, pair } = await photoUploadMetaForUser(env, user, uploadId);
  if (String(meta.status || "pending") === "completed") {
    photoLog(requestId, "photo_upload_replay_completed", { uploadId, photo_id: Number(meta.result_photo_id || 0) || null });
    return json(await photoUploadCompletedResponse(env, user, meta));
  }
  const staleBefore = now() - PHOTO_UPLOAD_CLAIM_STALE;
  let claimed = null;
  try {
    claimed = await env.DB.prepare("UPDATE photo_uploads SET status='saving', started_at=? WHERE id=? AND (status='pending' OR (status='saving' AND (started_at IS NULL OR started_at < ?)))")
      .bind(now(), uploadId, staleBefore).run();
  } catch (error) {
    if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
    throw error;
  }
  if (Number(claimed?.meta?.changes ?? 0) === 0) {
    const fresh = await photoUploadMeta(env, uploadId);
    if (String(fresh?.status || "") === "completed") return json(await photoUploadCompletedResponse(env, user, fresh));
    throw new HttpError(409, "Загрузка фотографии уже завершается. Повторите через момент.", "PHOTO_UPLOAD_IN_PROGRESS");
  }
  let saved;
  try {
    const extension = String(meta.extension || photoExtension(String(meta.filename || "")));
    saved = await savePhotoFromUpload(env, user, pair, {
      entityType: String(meta.entity_type || "memory"),
      entityId: Number(meta.entity_id),
      filename: String(meta.filename),
      declaredMime: String(meta.mime_type),
      extension,
      expectedSha256: meta.sha256 ? String(meta.sha256) : null,
      operationId: meta.operation_id ? String(meta.operation_id) : "",
    }, meta, uploadId, requestId);
  } catch (error) {
    await photoUploadReleaseClaim(env, uploadId).catch((releaseError) => console.error("photo upload claim release failed", releaseError));
    throw error;
  }
  let responseBody = null;
  try {
    const stateResult = await state(env, user.tg_id);
    responseBody = { ...stateResult, photo: saved.photo };
  } catch (error) {
    photoLogFailure(requestId, "photo_upload_state_failed", error, { uploadId, photo_id: saved.photoId });
    await photoUploadMarkCompleted(env, uploadId, saved.photoId, null)
      .catch((markError) => console.error("photo upload completion mark failed", markError));
    throw error;
  }
  let markedPhotoId;
  let marksApplied = false;
  try {
    // В result_json не храним полный /api/state (сотни КБ на каждую загрузку
    // на 24 часа): при повторном finish состояние собирается заново из
    // result_photo_id в photoUploadCompletedResponse.
    markedPhotoId = await photoUploadMarkCompleted(env, uploadId, saved.photoId, null);
    marksApplied = true;
    await env.DB.prepare("DELETE FROM photo_upload_chunks WHERE upload_id=?").bind(uploadId).run();
  } catch (error) {
    photoLogFailure(requestId, "photo_upload_cleanup_failed", error, { uploadId, size: Number(meta.size) });
  }
  if (marksApplied && Number(markedPhotoId || 0) !== Number(saved.photoId)) {
    const actualRow = Number(markedPhotoId || 0) ? await photoRecord(env, Number(markedPhotoId)) : null;
    responseBody.photo = actualRow ? photoInfoFromRow(actualRow) : null;
  }
  photoLog(requestId, "photo_upload_finished", { uploadId, photo_id: saved.photoId, size: Number(meta.size), replayed: Boolean(saved.replayed) });
  return json(responseBody);
}

async function photoUploadCancel(env, user, body, requestId) {
  validateSchema(body, { upload_id: { type: "string", required: true } });
  const uploadId = String(body.upload_id);
  const meta = await photoUploadMeta(env, uploadId);
  if (!meta) return json({ ok: true });
  if (Number(meta.owner_id) !== Number(user.tg_id)) {
    throw new HttpError(404, "Загрузка фотографии не найдена", "PHOTO_UPLOAD_NOT_FOUND");
  }
  const pair = await membership(env, user.tg_id);
  if (!pair || Number(pair.id) !== Number(meta.pair_id)) {
    throw new HttpError(404, "Загрузка фотографии не найдена", "PHOTO_UPLOAD_NOT_FOUND");
  }
  await photoUploadRemove(env, uploadId);
  photoLog(requestId, "photo_upload_cancelled", { uploadId });
  return json({ ok: true });
}

const ATTACHMENT_KINDS = {
  document: {
    "application/pdf": { ext: ["pdf"], match: (b) => bytesText(b, 0, 5) === "%PDF-" },
    "text/plain": { ext: ["txt"], match: (b) => attachmentPlainText(b) },
    "text/csv": { ext: ["csv"], match: (b) => attachmentPlainText(b) },
    "application/rtf": { ext: ["rtf"], match: (b) => bytesText(b, 0, 5) === "{\\rtf" },
    "application/msword": { ext: ["doc"], match: (b) => bytesStartWith(b, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]) },
    "application/vnd.ms-excel": { ext: ["xls"], match: (b) => bytesStartWith(b, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]) },
    "application/vnd.ms-powerpoint": { ext: ["ppt"], match: (b) => bytesStartWith(b, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]) },
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": { ext: ["docx"], match: (b) => bytesStartWith(b, [0x50, 0x4b, 0x03, 0x04]) },
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": { ext: ["xlsx"], match: (b) => bytesStartWith(b, [0x50, 0x4b, 0x03, 0x04]) },
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": { ext: ["pptx"], match: (b) => bytesStartWith(b, [0x50, 0x4b, 0x03, 0x04]) },
  },
  video: {
    "video/mp4": { ext: ["mp4"], match: (b) => bytesText(b, 4, 4) === "ftyp" },
    "video/webm": { ext: ["webm"], match: (b) => bytesStartWith(b, [0x1a, 0x45, 0xdf, 0xa3]) },
  },
};

function attachmentPlainText(bytes) {
  const limit = Math.min(bytes.length, 256);
  for (let i = 0; i < limit; i += 1) {
    const code = bytes[i];
    if (code === 0) return false;
  }
  return true;
}

function detectAttachmentType(kind, bytes, extension) {
  const rules = ATTACHMENT_KINDS[kind];
  if (!rules) return null;
  for (const [mime, rule] of Object.entries(rules)) {
    if (!rule.ext.includes(extension)) continue;
    if (rule.match(bytes)) return mime;
  }
  return null;
}

function attachmentInfoFromRow(row) {
  return {
    id: Number(row.id),
    source: "attachment",
    kind: row.kind,
    filename: row.filename,
    extension: row.extension,
    mime_type: row.mime_type,
    size: Number(row.size),
    sha256: row.sha256,
    memory_id: Number(row.memory_id),
  };
}

async function attachmentUploadMeta(env, uploadId) {
  return await env.DB.prepare("SELECT id,owner_id,pair_id,memory_id,kind,filename,extension,mime_type,size,chunk_size,total_chunks,sha256,operation_id,status,result_attachment_id,completed_at,expires_at FROM memory_attachment_uploads WHERE id=?").bind(uploadId).first();
}

async function attachmentTargetMemory(env, pair, memoryId) {
  return await env.DB.prepare("SELECT id FROM memories WHERE id=? AND pair_id=?").bind(memoryId, pair.id).first();
}

async function attachmentUploadInit(env, user, body, requestId) {
  const pair = await membership(env, user.tg_id);
  if (!pair) throw new HttpError(400, "Вложения живут в пространстве пары — сначала добавьте партнёра", "NO_PAIR");
  validateSchema(body, {
    memory_id: { type: "number", required: true },
    kind: { type: "string", required: true },
    filename: { type: "string", required: true },
    mime_type: { type: "string", required: true },
    size: { type: "number", required: true },
    sha256: { type: "string" },
    operation_id: { type: "string" },
  });
  const memoryId = Number(body.memory_id);
  if (!(await attachmentTargetMemory(env, pair, memoryId))) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
  const kind = String(body.kind);
  const rules = ATTACHMENT_KINDS[kind];
  if (!rules) throw new HttpError(415, "Этот тип вложения не поддерживается", "FILE_TYPE_NOT_ALLOWED");
  const filename = photoFilename(body.filename);
  const declaredMime = String(body.mime_type || "").toLowerCase();
  const rule = rules[declaredMime];
  if (!rule) throw new HttpError(415, "Этот формат файла нельзя прикрепить в это поле", "FILE_TYPE_NOT_ALLOWED");
  const extension = photoExtension(filename);
  if (!extension || !rule.ext.includes(extension)) throw new HttpError(400, "Расширение файла не соответствует типу", "FILE_CONTENT_MISMATCH");
  const size = Number(body.size);
  if (!Number.isSafeInteger(size) || size <= 0) throw new HttpError(400, "Файл пустой", "FILE_CORRUPTED");
  const chunkSize = PHOTO_UPLOAD_CHUNK_SIZE;
  const totalChunks = Math.ceil(photoUploadBase64Length(size) / chunkSize);
  if (!Number.isSafeInteger(totalChunks) || totalChunks <= 0) throw new HttpError(400, "Размер файла слишком велик для чанковой загрузки", "FILE_UPLOAD_LIMIT_INFRASTRUCTURE");
  const suppliedSha = body.sha256 ? String(body.sha256).toLowerCase() : null;
  if (suppliedSha && !/^[a-f0-9]{64}$/.test(suppliedSha)) throw new HttpError(400, "Некорректная контрольная сумма файла", "FILE_CORRUPTED");
  const operationId = body.operation_id ? String(body.operation_id).slice(0, 120) : null;
  const uploadId = makePhotoUploadId();
  const stamp = now();
  await env.DB.prepare("INSERT INTO memory_attachment_uploads(id,owner_id,pair_id,memory_id,kind,filename,extension,mime_type,size,chunk_size,total_chunks,sha256,operation_id,status,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .bind(uploadId, user.tg_id, pair.id, memoryId, kind, filename, extension, declaredMime, size, chunkSize, totalChunks, suppliedSha, operationId, "pending", stamp, stamp + PHOTO_UPLOAD_TTL).run();
  photoLog(requestId, "attachment_upload_init", { uploadId, kind, size });
  return json({ upload_id: uploadId, chunk_size: chunkSize, total_chunks: totalChunks, kind });
}

async function attachmentUploadChunk(env, user, body, requestId) {
  validateSchema(body, { upload_id: { type: "string", required: true }, index: { type: "number", required: true }, data_base64: { type: "string", required: true } });
  const uploadId = String(body.upload_id);
  const index = Number(body.index);
  const meta = await attachmentUploadMeta(env, uploadId);
  if (!meta || Number(meta.owner_id) !== Number(user.tg_id)) throw new HttpError(404, "Загрузка не найдена", "ATTACHMENT_NOT_FOUND");
  if (!Number.isSafeInteger(index) || index < 0 || index >= Number(meta.total_chunks)) throw new HttpError(400, "Некорректный номер части загрузки", "INVALID_UPLOAD_CHUNK");
  const expectedBase64Length = Math.max(0, Math.min(Number(meta.chunk_size), photoUploadBase64Length(Number(meta.size)) - index * Number(meta.chunk_size)));
  if (String(body.data_base64).length !== expectedBase64Length) throw new HttpError(400, "Размер части не совпал с ожидаемым", "PHOTO_CHUNK_SIZE_MISMATCH");
  const bytes = decodeBase64(body.data_base64);
  const expectedBytes = photoUploadExpectedChunkBytes(meta, index);
  if (bytes.length !== expectedBytes) throw new HttpError(400, "Размер части не совпал с ожидаемым", "PHOTO_CHUNK_SIZE_MISMATCH");
  try {
    await env.DB.prepare("INSERT OR IGNORE INTO memory_attachment_upload_chunks(upload_id,chunk_index,size,data) VALUES(?,?,?,?)").bind(uploadId, index, bytes.length, bytes).run();
  } catch (error) {
    if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
    throw error;
  }
  return json({ ok: true, index, size: bytes.length });
}

async function attachmentUploadFinish(env, user, body, requestId) {
  validateSchema(body, { upload_id: { type: "string", required: true } });
  const uploadId = String(body.upload_id);
  const meta = await attachmentUploadMeta(env, uploadId);
  if (!meta || Number(meta.owner_id) !== Number(user.tg_id)) throw new HttpError(404, "Загрузка не найдена", "ATTACHMENT_NOT_FOUND");
  if (String(meta.status || "") === "completed" && Number(meta.result_attachment_id || 0)) {
    const row = await env.DB.prepare("SELECT id,memory_id,kind,filename,extension,mime_type,size,sha256 FROM memory_attachments WHERE id=?").bind(Number(meta.result_attachment_id)).first();
    return json({ attachment: row ? attachmentInfoFromRow(row) : null });
  }
  const totalChunks = Number(meta.total_chunks);
  const totalSize = Number(meta.size);
  const hasher = createSha256();
  let head = new Uint8Array(0);
  let received = 0;
  for (let index = 0; index < totalChunks; index += 1) {
    const row = await env.DB.prepare("SELECT size,data FROM memory_attachment_upload_chunks WHERE upload_id=? AND chunk_index=?").bind(uploadId, index).first();
    if (!row) throw new HttpError(400, `Загружены не все части файла (${index} из ${totalChunks})`, "PHOTO_UPLOAD_INCOMPLETE");
    const expectedBytes = photoUploadExpectedChunkBytes(meta, index);
    const chunk = row.data instanceof Uint8Array ? row.data : new Uint8Array(row.data || []);
    if (Number(row.size) !== expectedBytes || chunk.length !== expectedBytes) throw new HttpError(400, "Размер части не совпал с ожидаемым", "PHOTO_CHUNK_SIZE_MISMATCH");
    hasher.update(chunk);
    if (index === 0) head = chunk.slice(0, Math.min(chunk.length, 256));
    received += chunk.length;
  }
  if (received !== totalSize) throw new HttpError(400, "Размер файла не совпал с загруженным", "PHOTO_SIZE_MISMATCH");
  const detectedMime = detectAttachmentType(String(meta.kind), head, String(meta.extension));
  if (!detectedMime) throw new HttpError(415, "Содержимое файла не соответствует заявленному типу", "FILE_CONTENT_MISMATCH");
  const digest = hasher.digestHex();
  if (meta.sha256 && String(meta.sha256).toLowerCase() !== digest) throw new HttpError(400, "Контрольная сумма файла не совпала", "FILE_CORRUPTED");
  const pair = await membership(env, user.tg_id);
  if (!pair || Number(pair.id) !== Number(meta.pair_id)) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
  let inserted;
  try {
    inserted = await env.DB.prepare("INSERT INTO memory_attachments(pair_id,owner_id,memory_id,kind,filename,extension,mime_type,size,sha256,data,operation_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id")
      .bind(pair.id, user.tg_id, Number(meta.memory_id), String(meta.kind), String(meta.filename), String(meta.extension), detectedMime, totalSize, digest, new Uint8Array(0), meta.operation_id || null, now()).first();
  } catch (error) {
    if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
    throw new HttpError(500, "Не удалось сохранить вложение", "ATTACHMENT_SAVE_FAILED");
  }
  const attachmentId = Number(inserted?.id || 0);
  if (!attachmentId) throw new HttpError(500, "Не удалось сохранить вложение", "ATTACHMENT_SAVE_FAILED");
  try {
    for (let index = 0; index < totalChunks; index += 1) {
      const row = await env.DB.prepare("SELECT data FROM memory_attachment_upload_chunks WHERE upload_id=? AND chunk_index=?").bind(uploadId, index).first();
      const part = row?.data instanceof Uint8Array ? row.data : new Uint8Array(row?.data || []);
      await env.DB.prepare("INSERT INTO memory_attachment_chunks(attachment_id,chunk_index,size,data) VALUES(?,?,?,?)").bind(attachmentId, index, part.length, part).run();
    }
    await env.DB.prepare("DELETE FROM memory_attachment_upload_chunks WHERE upload_id=?").bind(uploadId).run();
    await env.DB.prepare("UPDATE memory_attachment_uploads SET status='completed',result_attachment_id=?,completed_at=? WHERE id=?").bind(attachmentId, now(), uploadId).run();
  } catch (error) {
    await env.DB.prepare("DELETE FROM memory_attachment_chunks WHERE attachment_id=?").bind(attachmentId).run().catch((cleanupError) => console.error("attachment cleanup failed", cleanupError));
    await env.DB.prepare("DELETE FROM memory_attachments WHERE id=?").bind(attachmentId).run().catch((cleanupError) => console.error("attachment cleanup failed", cleanupError));
    if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
    throw new HttpError(500, "Не удалось сохранить вложение", "ATTACHMENT_SAVE_FAILED");
  }
  return json({ attachment: { id: attachmentId, source: "attachment", kind: String(meta.kind), filename: String(meta.filename), extension: String(meta.extension), mime_type: detectedMime, size: totalSize, sha256: digest, memory_id: Number(meta.memory_id) } });
}

async function attachmentUploadCancel(env, user, body) {
  validateSchema(body, { upload_id: { type: "string", required: true } });
  const uploadId = String(body.upload_id);
  const meta = await attachmentUploadMeta(env, uploadId);
  if (!meta || Number(meta.owner_id) !== Number(user.tg_id)) return json({ ok: true });
  await env.DB.prepare("DELETE FROM memory_attachment_upload_chunks WHERE upload_id=?").bind(uploadId).run();
  await env.DB.prepare("DELETE FROM memory_attachment_uploads WHERE id=?").bind(uploadId).run();
  return json({ ok: true });
}

const SEARCH_ATTACHMENT_EXTENSIONS = new Set(["jpg","jpeg","png","webp","gif","heic","heif","pdf","txt","csv","rtf","doc","xls","ppt","docx","xlsx","pptx","mp4","webm"]);
const SEARCH_ATTACHMENT_KINDS = new Set(["photo","document","video"]);

function searchTextNormalize(value) {
  return String(value || "").normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
}

function searchDateValid(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function searchSnippet(body, query) {
  const text = String(body || "").replace(/\s+/g, " ").trim();
  if (!query) return text.slice(0, 160);
  const norm = searchTextNormalize(text);
  const pos = norm.indexOf(query);
  const start = Math.max(0, (pos < 0 ? 0 : pos) - 50);
  const slice = text.slice(start, start + 160);
  return (start > 0 ? "…" : "") + slice + (start + 160 < text.length ? "…" : "");
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function base64EncodeBytes(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i], b1 = i + 1 < bytes.length ? bytes[i + 1] : 0, b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += BASE64_ALPHABET[b0 >> 2] + BASE64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? BASE64_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : "=";
    out += i + 2 < bytes.length ? BASE64_ALPHABET[b2 & 63] : "=";
  }
  return out;
}
function base64DecodeBytes(value) {
  const input = String(value || "").replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/=]/g, "");
  if (input.length % 4 !== 0) throw new Error("Invalid base64 length");
  const out = [];
  for (let i = 0; i < input.length; i += 4) {
    const c0 = BASE64_ALPHABET.indexOf(input[i]);
    const c1 = BASE64_ALPHABET.indexOf(input[i + 1]);
    const c2 = input[i + 2] === "=" ? -1 : BASE64_ALPHABET.indexOf(input[i + 2]);
    const c3 = input[i + 3] === "=" ? -1 : BASE64_ALPHABET.indexOf(input[i + 3]);
    if (c0 < 0 || c1 < 0) throw new Error("Invalid base64");
    out.push((c0 << 2) | (c1 >> 4));
    if (c2 >= 0) out.push(((c1 & 15) << 4) | (c2 >> 2));
    if (c3 >= 0) out.push(((c2 & 3) << 6) | c3);
  }
  return new Uint8Array(out);
}

function encodeSearchCursor(payload) {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  return base64EncodeBytes(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeSearchCursor(value) {
  if (!value) return null;
  try {
    const bytes = base64DecodeBytes(String(value));
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch { return null; }
}

function searchGlobPattern(query) {
  let out = "";
  for (const ch of String(query || "")) {
    const lower = ch.toLowerCase();
    const upper = ch.toUpperCase();
    if (lower !== upper) out += "[" + [lower, upper].filter((v, i, a) => v.length === 1 && a.indexOf(v) === i).join("") + "]";
    else if ("*?[]".includes(ch)) out += "[" + ch + "]";
    else out += ch;
  }
  return out;
}

function searchSqlEscapeLike(value) {
  return String(value || "").replace(/[\\%_]/g, "\\$&");
}

async function searchMemories(env, user, params) {
  const pair = await membership(env, user.tg_id);
  if (!pair) return { items: [], next_cursor: null, has_more: false };
  const q = searchTextNormalize(params.get("q") || "");
  const titleOnly = params.get("scope") === "title" || params.get("title_only") === "1";
  const from = String(params.get("from") || "").trim();
  const to = String(params.get("to") || "").trim();
  if (from && !searchDateValid(from)) throw new HttpError(400, "Неверная дата начала", "INVALID_SEARCH_DATE");
  if (to && !searchDateValid(to)) throw new HttpError(400, "Неверная дата конца", "INVALID_SEARCH_DATE");
  if (from && to && from > to) throw new HttpError(400, "Дата начала позже даты конца", "INVALID_SEARCH_RANGE");
  const tagIdsRaw = String(params.get("tags") || "").split(",").map((v) => Number(v.trim())).filter((v) => Number.isInteger(v) && v > 0);
  if (tagIdsRaw.length > 20) throw new HttpError(400, "Слишком много тегов в фильтре", "TOO_MANY_TAGS");
  const requestedTags = [...new Set(tagIdsRaw)];
  if (requestedTags.length) {
    const rows = (await env.DB.prepare(`SELECT id FROM tags WHERE pair_id=? AND id IN (${requestedTags.map(() => "?").join(",")})`).bind(pair.id, ...requestedTags).all()).results || [];
    if (rows.length !== requestedTags.length) throw new HttpError(400, "Тег не найден", "INVALID_TAG_FILTER");
  }
  const extsRaw = String(params.get("ext") || "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
  const exts = [];
  for (const ext of extsRaw) {
    if (!SEARCH_ATTACHMENT_EXTENSIONS.has(ext)) throw new HttpError(400, "Неподдерживаемое расширение", "INVALID_EXTENSION_FILTER");
    if (!exts.includes(ext)) exts.push(ext);
  }
  const kindsRaw = String(params.get("kind") || "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
  const kinds = [];
  for (const kind of kindsRaw) {
    if (!SEARCH_ATTACHMENT_KINDS.has(kind)) throw new HttpError(400, "Неподдерживаемый вид вложения", "INVALID_KIND_FILTER");
    if (!kinds.includes(kind)) kinds.push(kind);
  }
  const hasAttachments = String(params.get("has_attachments") || "").toLowerCase();
  if (hasAttachments && !["with", "without"].includes(hasAttachments)) throw new HttpError(400, "Неверный фильтр вложений", "INVALID_ATTACHMENT_FILTER");
  const sort = params.get("sort") === "title" ? "title" : "date";
  const dir = params.get("dir") === "asc" ? "asc" : "desc";
  const cursor = decodeSearchCursor(params.get("cursor"));
  if (params.get("cursor") && !cursor) throw new HttpError(400, "Некорректный курсор поиска", "INVALID_CURSOR");
  if (cursor && (cursor.sort !== sort || cursor.dir !== dir || cursor.kind !== "diary-search-v1")) throw new HttpError(400, "Курсор не соответствует сортировке", "INVALID_CURSOR");

  const where = ["m.pair_id=?"];
  const binds = [pair.id];
  if (from) { where.push("m.day>=?"); binds.push(from); }
  if (to) { where.push("m.day<=?"); binds.push(to); }
  if (requestedTags.length) {
    where.push(`EXISTS (SELECT 1 FROM memory_tags mt WHERE mt.memory_id=m.id AND mt.pair_id=? AND mt.tag_id IN (${requestedTags.map(() => "?").join(",")}))`);
    binds.push(pair.id, ...requestedTags);
  }
  if (exts.length) {
    const extPh = exts.map(() => "?").join(",");
    where.push(`(EXISTS (SELECT 1 FROM photos p WHERE p.entity_type='memory' AND p.entity_id=m.id AND p.pair_id=? AND LOWER(p.extension) IN (${extPh})) OR EXISTS (SELECT 1 FROM memory_attachments a WHERE a.memory_id=m.id AND a.pair_id=? AND LOWER(a.extension) IN (${extPh})))`);
    binds.push(pair.id, ...exts, pair.id, ...exts);
  }
  if (kinds.length) {
    const kindConditions = [];
    if (kinds.includes("photo")) kindConditions.push("EXISTS (SELECT 1 FROM photos p WHERE p.entity_type='memory' AND p.entity_id=m.id AND p.pair_id=?)");
    if (kinds.includes("document")) kindConditions.push("EXISTS (SELECT 1 FROM memory_attachments a WHERE a.memory_id=m.id AND a.pair_id=? AND a.kind='document')");
    if (kinds.includes("video")) kindConditions.push("EXISTS (SELECT 1 FROM memory_attachments a WHERE a.memory_id=m.id AND a.pair_id=? AND a.kind='video')");
    where.push("(" + kindConditions.join(" OR ") + ")");
    for (let i = 0; i < kindConditions.length; i += 1) binds.push(pair.id);
  }
  if (hasAttachments === "with") where.push("(EXISTS (SELECT 1 FROM photos p WHERE p.entity_type='memory' AND p.entity_id=m.id) OR EXISTS (SELECT 1 FROM memory_attachments a WHERE a.memory_id=m.id))");
  if (hasAttachments === "without") where.push("(NOT EXISTS (SELECT 1 FROM photos p WHERE p.entity_type='memory' AND p.entity_id=m.id) AND NOT EXISTS (SELECT 1 FROM memory_attachments a WHERE a.memory_id=m.id))");
  if (q) {
    const glob = searchGlobPattern(q);
    if (titleOnly) {
      where.push("COALESCE(m.title,'') GLOB ?");
      binds.push(glob);
    } else {
      where.push("(COALESCE(m.title,'') GLOB ? OR COALESCE(m.body,'') GLOB ? OR EXISTS (SELECT 1 FROM photos p WHERE p.entity_type='memory' AND p.entity_id=m.id AND p.filename GLOB ?) OR EXISTS (SELECT 1 FROM memory_attachments a WHERE a.memory_id=m.id AND a.filename GLOB ?))");
      binds.push(glob, glob, glob, glob);
    }
    where.push("(" + conditions.join(" OR ") + ")");
  }
  const sortExpr = sort === "title" ? "COALESCE(m.title,'')" : "m.day";
  const op = dir === "asc" ? ">" : "<";
  if (cursor) {
    const key = String(cursor.key ?? "");
    const id = Number(cursor.id || 0);
    where.push(`(${sortExpr} COLLATE NOCASE ${op} ? COLLATE NOCASE OR (${sortExpr} COLLATE NOCASE = ? COLLATE NOCASE AND m.id ${op} ?))`);
    binds.push(key, key, id);
  }
  const limit = Math.max(1, Math.min(50, Number(params.get("limit")) || 20));
  const baseSql = `SELECT m.id,m.author_id,m.title,m.body,m.photo_id,m.day,m.created_at,u.display_name FROM memories m LEFT JOIN users u ON u.tg_id=m.author_id WHERE ${where.join(" AND ")}`;
  const sql = dir === "asc"
    ? `${baseSql} ORDER BY ${sortExpr} COLLATE NOCASE ASC, m.id ASC ${"LIMIT"} ?`
    : `${baseSql} ORDER BY ${sortExpr} COLLATE NOCASE DESC, m.id DESC LIMIT ?`;
  const page = (await env.DB.prepare(sql).bind(...binds, limit + 1).all()).results || [];
  const hasMore = page.length > limit;
  const itemsRows = page.slice(0, limit);
  const ids = itemsRows.map((row) => Number(row.id));
  const attachmentsByMemory = new Map();
  if (ids.length) {
    for (let start = 0; start < ids.length; start += 90) {
      const chunk = ids.slice(start, start + 90);
      const placeholders = chunk.map(() => "?").join(",");
      const photos = (await env.DB.prepare(`SELECT id,entity_id,filename,extension,mime_type,size,sha256 FROM photos WHERE entity_type='memory' AND entity_id IN (${placeholders}) ORDER BY id ASC`).bind(...chunk).all()).results || [];
      for (const photo of photos) {
        const key = Number(photo.entity_id);
        const list = attachmentsByMemory.get(key) || [];
        list.push({ id: Number(photo.id), source: "photo", kind: "photo", filename: photo.filename, extension: String(photo.extension || "").toLowerCase(), mime_type: photo.mime_type, size: Number(photo.size), sha256: photo.sha256, memory_id: key });
        attachmentsByMemory.set(key, list);
      }
      const docs = (await env.DB.prepare(`SELECT id,memory_id,kind,filename,extension,mime_type,size,sha256 FROM memory_attachments WHERE memory_id IN (${placeholders}) ORDER BY id ASC`).bind(...chunk).all()).results || [];
      for (const doc of docs) {
        const key = Number(doc.memory_id);
        const list = attachmentsByMemory.get(key) || [];
        list.push({ id: Number(doc.id), source: "attachment", kind: doc.kind, filename: doc.filename, extension: String(doc.extension || "").toLowerCase(), mime_type: doc.mime_type, size: Number(doc.size), sha256: doc.sha256, memory_id: key });
        attachmentsByMemory.set(key, list);
      }
    }
  }
  if (itemsRows.length && typeof attachEntityTags === "function") await attachEntityTags(env, pair.id, "memories", itemsRows);
  const attachFilterActive = exts.length > 0 || kinds.length > 0;
  const last = itemsRows[itemsRows.length - 1];
  const nextCursor = hasMore && last ? encodeSearchCursor({ kind: "diary-search-v1", sort, dir, key: sort === "title" ? String(last.title || "") : String(last.day || ""), id: Number(last.id) }) : null;
  const items = itemsRows.map((row) => {
    const allAttachments = attachmentsByMemory.get(Number(row.id)) || [];
    const attachments = attachFilterActive
      ? allAttachments.filter((item) => (!exts.length || exts.includes(item.extension)) && (!kinds.length || kinds.includes(item.kind)))
      : allAttachments;
    return {
      id: Number(row.id), title: row.title || "", body: row.body || "", day: row.day,
      created_at: Number(row.created_at), author_id: Number(row.author_id), display_name: row.display_name || null,
      photo_id: Number(row.photo_id) || null, snippet: searchSnippet(row.body, q),
      tags: Array.isArray(row.tags) ? row.tags : [], attachments,
      matched_extensions: [...new Set(attachments.map((item) => item.extension))],
      matched_kinds: [...new Set(attachments.map((item) => item.kind))]
    };
  });
  return { items, next_cursor: nextCursor, has_more: hasMore };
}

async function memoryAttachmentsManifest(env, user, memoryId, cursor, limit) {
  const pair = await membership(env, user.tg_id);
  if (!pair || !(await attachmentTargetMemory(env, pair, memoryId))) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
  const pageLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  const photoTotal = Number((await env.DB.prepare("SELECT COUNT(*) AS n FROM photos WHERE entity_type='memory' AND entity_id=?").bind(memoryId).first())?.n || 0);
  const attachmentTotal = Number((await env.DB.prepare("SELECT COUNT(*) AS n FROM memory_attachments WHERE memory_id=?").bind(memoryId).first())?.n || 0);
  const parts = String(cursor || "").split(":");
  const cursorType = parts[0] === "attachment" ? "attachment" : "photo";
  const cursorId = Number(parts[1] || 0) || 0;
  const items = [];
  if (cursorType === "photo") {
    const photoRows = (await env.DB.prepare("SELECT id,filename,extension,mime_type,size,sha256 FROM photos WHERE entity_type='memory' AND entity_id=? AND id>? ORDER BY id ASC, id DESC LIMIT ?").bind(memoryId, cursorId, pageLimit).all()).results || [];
    for (const row of photoRows) items.push({ ...photoInfoFromRow(row), source: "photo", kind: "photo", memory_id: memoryId });
    if (photoRows.length >= pageLimit) {
      const lastPhoto = Number(photoRows[photoRows.length - 1].id);
      const morePhotos = await env.DB.prepare("SELECT id FROM photos WHERE entity_type='memory' AND entity_id=? AND id>? ORDER BY id ASC, id DESC LIMIT 1").bind(memoryId, lastPhoto).first();
      return json({ items, total: photoTotal + attachmentTotal, next_cursor: morePhotos ? `photo:${lastPhoto}` : null });
    }
  }
  const afterAttachmentId = cursorType === "attachment" ? cursorId : 0;
  const remaining = pageLimit - items.length;
  const attachmentRows = remaining > 0 ? ((await env.DB.prepare("SELECT id,memory_id,kind,filename,extension,mime_type,size,sha256 FROM memory_attachments WHERE memory_id=? AND id>? ORDER BY id ASC, id DESC LIMIT ?").bind(memoryId, afterAttachmentId, remaining).all()).results || []) : [];
  for (const row of attachmentRows) items.push(attachmentInfoFromRow(row));
  let nextCursor = null;
  if (attachmentRows.length >= remaining && attachmentRows.length > 0) {
    const lastAttachment = Number(attachmentRows[attachmentRows.length - 1].id);
    const moreAttachments = await env.DB.prepare("SELECT id FROM memory_attachments WHERE memory_id=? AND id>? ORDER BY id ASC, id DESC LIMIT 1").bind(memoryId, lastAttachment).first();
    if (moreAttachments) nextCursor = `attachment:${lastAttachment}`;
  }
  return json({ items, total: photoTotal + attachmentTotal, next_cursor: nextCursor });
}

async function attachmentRead(env, user, attachmentId, offset, length) {
  const pair = await membership(env, user.tg_id);
  const row = await env.DB.prepare("SELECT id,pair_id,memory_id,kind,filename,extension,mime_type,size,sha256,data FROM memory_attachments WHERE id=?").bind(attachmentId).first();
  if (!pair || !row || Number(row.pair_id) !== Number(pair.id)) throw new HttpError(404, "Вложение не найдено", "ATTACHMENT_NOT_FOUND");
  if (offset === null) return { meta: attachmentInfoFromRow(row) };
  const total = Number(row.size);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0 || length > PHOTO_DOWNLOAD_CHUNK_BYTES || offset >= total) {
    throw new HttpError(400, "Некорректный диапазон части файла", "PHOTO_RANGE_INVALID");
  }
  const end = Math.min(total, offset + length);
  const out = new Uint8Array(end - offset);
  let outPos = 0;
  const chunks = (await env.DB.prepare("SELECT chunk_index,size,data FROM memory_attachment_chunks WHERE attachment_id=? ORDER BY chunk_index").bind(attachmentId).all()).results || [];
  let position = 0;
  for (const chunk of chunks) {
    const data = chunk.data instanceof Uint8Array ? chunk.data : new Uint8Array(chunk.data || []);
    const chunkStart = position;
    const chunkEnd = position + data.length;
    position = chunkEnd;
    if (chunkEnd <= offset || chunkStart >= end) continue;
    const from = Math.max(offset, chunkStart) - chunkStart;
    const take = Math.min(end, chunkEnd) - Math.max(offset, chunkStart);
    out.set(data.subarray(from, from + take), outPos);
    outPos += take;
  }
  if (position !== total || outPos !== out.length) throw new HttpError(500, "Вложение повреждено", "PHOTO_STORAGE_CORRUPTED");
  return { data: out };
}

const TAG_MAX_LENGTH = 40;
const TAG_MAX_COUNT = 30;
const TAG_LINK_TABLES = {
  tasks: { table: "task_tags", column: "task_id" },
  dates: { table: "date_tags", column: "date_id" },
  memories: { table: "memory_tags", column: "memory_id" },
};

function normalizeTagList(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new HttpError(400, "Теги должны быть списком строк", "INVALID_TAGS");
  const seen = new Map();
  for (const raw of value) {
    if (typeof raw !== "string") throw new HttpError(400, "Теги должны быть строками", "INVALID_TAGS");
    const label = raw.normalize("NFC").replace(/[\u0000-\u001f\u007f]/g, " ").trim().replace(/\s+/g, " ");
    if (!label) continue;
    if (label.length > TAG_MAX_LENGTH) throw new HttpError(400, "Слишком длинный тег", "TAG_TOO_LONG");
    const norm = label.toLowerCase();
    if (!seen.has(norm)) seen.set(norm, label);
  }
  if (seen.size > TAG_MAX_COUNT) throw new HttpError(400, "Слишком много тегов", "TOO_MANY_TAGS");
  return [...seen.entries()].map(([norm, label]) => ({ label, norm }));
}

async function saveEntityTags(env, pairId, userId, entityType, entityId, value) {
  const parsed = normalizeTagList(value);
  if (parsed === undefined) return;
  const link = TAG_LINK_TABLES[entityType];
  if (!link || !Number(entityId)) return;
  try {
  await env.DB.prepare(`DELETE FROM ${link.table} WHERE ${link.column}=? AND pair_id=?`).bind(entityId, pairId).run();
  for (const tag of parsed) {
    await env.DB.prepare("INSERT OR IGNORE INTO tags(pair_id,label,label_norm,created_by,created_at) VALUES(?,?,?,?,?)")
      .bind(pairId, tag.label, tag.norm, userId, now()).run();
    const row = await env.DB.prepare("SELECT id FROM tags WHERE pair_id=? AND label_norm=?").bind(pairId, tag.norm).first();
    if (!row) continue;
    await env.DB.prepare(`INSERT OR IGNORE INTO ${link.table}(${link.column},tag_id,pair_id) VALUES(?,?,?)`).bind(entityId, row.id, pairId).run();
  }
  } catch (error) {
    if (!/no such table/i.test(String(error?.message || error))) throw error;
  }
}

async function attachEntityTags(env, pairId, entityType, rows) {
  const link = TAG_LINK_TABLES[entityType];
  if (!link || !rows?.length) return;
  try {
    const ids = rows.map((row) => Number(row.id)).filter((id) => Number.isInteger(id) && id > 0);
    const byEntity = new Map();
    for (let start = 0; start < ids.length; start += 90) {
      const chunk = ids.slice(start, start + 90);
      const result = await env.DB.prepare(`SELECT l.${link.column} AS entity_id,t.label FROM ${link.table} l JOIN tags t ON t.id=l.tag_id WHERE l.pair_id=? AND l.${link.column} IN (${chunk.map(() => "?").join(",")}) ORDER BY t.id ASC`)
        .bind(pairId, ...chunk).all();
      for (const row of result.results || []) {
        const key = Number(row.entity_id);
        const list = byEntity.get(key) || [];
        list.push(String(row.label));
        byEntity.set(key, list);
      }
    }
    for (const row of rows) row.tags = byEntity.get(Number(row.id)) || [];
  } catch (error) {
    if (!isMissingPhotoSchemaError(error) && !/no such table/i.test(String(error?.message || error))) throw error;
    for (const row of rows) row.tags = [];
  }
}

async function listVisibleTags(env, user, pair) {
  const result = await env.DB.prepare(`SELECT DISTINCT t.id, t.label FROM tags t WHERE t.pair_id=? AND (
      EXISTS (SELECT 1 FROM task_tags l JOIN tasks e ON e.id=l.task_id WHERE l.tag_id=t.id AND (e.is_private=0 OR e.created_by=?))
      OR EXISTS (SELECT 1 FROM date_tags l JOIN dates e ON e.id=l.date_id WHERE l.tag_id=t.id AND (e.is_private=0 OR e.created_by=?))
      OR EXISTS (SELECT 1 FROM memory_tags l JOIN memories e ON e.id=l.memory_id WHERE l.tag_id=t.id)
    ) ORDER BY t.label COLLATE NOCASE ASC, t.id DESC LIMIT 200`).bind(pair.id, user.tg_id, user.tg_id).all();
  return (result.results || []).map((row) => ({ id: Number(row.id), label: String(row.label) }));
}

async function state(env, userId) {
  const user = await env.DB.prepare("SELECT * FROM users WHERE tg_id=?").bind(userId).first();
  const pair = await membership(env, userId);
  if (!pair) return { user: publicUser(user), pair: null };
  const partnerId = pair.role === "a" ? pair.user_b : pair.user_a;
  // Порядок имён строго совпадает с порядком запросов ниже: цели и копилки
  // когда-то поменялись местами, и state.goals отдавал копилки, а
  // state.savings — пункты целей (замечено 2026-11-11 на сиде архива).
  // Порядок имён ОБЯЗАН совпадать с порядком запросов ниже: приватные желания
  // (PD-WISHES-001) стоят седьмыми, перед цитатами. Сдвиг здесь тихо
  // подменял целые разделы: quotes получал личные желания, birthdays —
  // просмотренные фильмы (репорт 2026-11-20 «пропали цитаты и дни рождения»).
  const [tasks, completedTasks, dates, memories, wishes, completedWishes, privateWishes, quotes, places, trips, movies, movieRatings, savings, goals, goalItems, completedGoals, completedMovies, birthdays, daily, partnerUser, stats] = await Promise.all([
    // Личные планы (is_private=1) — только для создателя, как и личные даты.
    env.DB.prepare("SELECT id,title,status,day,time,monthly,yearly,is_private,created_by,created_at FROM tasks WHERE pair_id=? AND status='open' AND (is_private=0 OR created_by=?)").bind(pair.id, user.tg_id).all(),
    // monthly/yearly — как в ARCHIVE_QUERIES.done_tasks: редактирование
    // завершённой карточки читает флаги повтора и отправляет их обратно в PATCH.
    env.DB.prepare("SELECT id,title,status,day,time,monthly,yearly,is_private,created_by,created_at,completed_at FROM tasks WHERE pair_id=? AND status='done' AND (is_private=0 OR created_by=?) ORDER BY completed_at DESC, id DESC LIMIT ?").bind(pair.id, user.tg_id, STATE_RECENT_LIMIT).all(),
    // Личные даты (is_private=1) уходят из выдачи партнёру ещё в SQL:
    // владелец видит и свои личные, и общие, партнёр — только общие.
    // created_by нужен интерфейсу, чтобы показывать чекбокс приватности только автору.
    env.DB.prepare("SELECT id,title,day,time,recurs,monthly,is_private,created_by,kind,show_years,created_at FROM dates WHERE pair_id=? AND (is_private=0 OR created_by=?) AND kind='date'").bind(pair.id, user.tg_id).all(),
    (async () => {
      const sql = `SELECT m.id,m.author_id,m.title,m.body,m.photo_id,m.day,m.created_at,u.display_name FROM memories m
        LEFT JOIN users u ON u.tg_id=m.author_id WHERE m.pair_id=? ORDER BY m.day DESC, m.created_at DESC, m.id DESC LIMIT ?`;
      try {
        return await env.DB.prepare(sql).bind(pair.id, STATE_RECENT_LIMIT).all();
      } catch (error) {
        if (!isMissingPhotoSchemaError(error)) throw error;
        return await env.DB.prepare(sql.replace("m.photo_id", "NULL AS photo_id")).bind(pair.id, STATE_RECENT_LIMIT).all();
      }
    })(),
    (async () => {
      const sql = `SELECT w.id,w.body,w.owner_id,w.created_at,w.done_at,w.url,w.comment,w.is_private,w.shared_at,w.photo_id,u.display_name FROM wishes w
        LEFT JOIN users u ON u.tg_id=w.owner_id WHERE w.pair_id=? AND w.done=0 AND w.is_private=0 ORDER BY w.created_at DESC, w.id DESC LIMIT ?`;
      try {
        return await env.DB.prepare(sql).bind(pair.id, STATE_ACTIVE_LIMIT).all();
      } catch (error) {
        if (!isMissingPhotoSchemaError(error)) throw error;
        return await env.DB.prepare(sql.replace("w.photo_id", "NULL AS photo_id")).bind(pair.id, STATE_ACTIVE_LIMIT).all();
      }
    })(),
    (async () => {
      const sql = `SELECT w.id,w.body,w.owner_id,w.created_at,w.done_at,w.url,w.comment,w.is_private,w.shared_at,w.photo_id,u.display_name FROM wishes w
        LEFT JOIN users u ON u.tg_id=w.owner_id WHERE w.pair_id=? AND w.done=1 AND w.is_private=0 ORDER BY w.created_at DESC, w.id DESC LIMIT ?`;
      try {
        return await env.DB.prepare(sql).bind(pair.id, STATE_RECENT_LIMIT).all();
      } catch (error) {
        if (!isMissingPhotoSchemaError(error)) throw error;
        return await env.DB.prepare(sql.replace("w.photo_id", "NULL AS photo_id")).bind(pair.id, STATE_RECENT_LIMIT).all();
      }
    })(),
    // PD-WISHES-001: личные желания видит только автор (open+done одним набором).
    (async () => {
      const sql = `SELECT w.id,w.body,w.owner_id,w.created_at,w.done_at,w.url,w.comment,w.is_private,w.shared_at,w.photo_id,u.display_name FROM wishes w
        LEFT JOIN users u ON u.tg_id=w.owner_id WHERE w.pair_id=? AND w.is_private=1 AND w.owner_id=? ORDER BY w.created_at DESC, w.id DESC LIMIT ?`;
      try {
        return await env.DB.prepare(sql).bind(pair.id, user.tg_id, STATE_ACTIVE_LIMIT).all();
      } catch (error) {
        if (!isMissingPhotoSchemaError(error)) throw error;
        return await env.DB.prepare(sql.replace("w.photo_id", "NULL AS photo_id")).bind(pair.id, user.tg_id, STATE_ACTIVE_LIMIT).all();
      }
    })(),
    // Цитаты и места — общие коллекции пары: приватности у них нет, поэтому
    // фильтровать по created_by нечего. Потолок тот же, что у активных планов:
    // на практике это десятки записей, архив им не нужен.
    env.DB.prepare(`SELECT q.id,q.body,q.source,q.author_id,q.created_at,u.display_name FROM quotes q
      LEFT JOIN users u ON u.tg_id=q.author_id WHERE q.pair_id=? ORDER BY q.created_at DESC, q.id DESC LIMIT ?`).bind(pair.id, STATE_ACTIVE_LIMIT).all(),
    env.DB.prepare("SELECT id,title,note,url,visited,visited_at,visited_by,created_by,created_at FROM places WHERE pair_id=? ORDER BY created_at DESC, id DESC LIMIT ?").bind(pair.id, STATE_ACTIVE_LIMIT).all(),
    // Поездки — общая коллекция пары, как места: без приватности и архива.
    env.DB.prepare("SELECT id,title,note,visited,visited_at,visited_by,created_by,created_at,saving_id FROM trips WHERE pair_id=? ORDER BY created_at DESC, id DESC LIMIT ?").bind(pair.id, STATE_ACTIVE_LIMIT).all(),
    // Кино — общая коллекция пары, как места: без приватности и архива.
    // Данные (рейтинг/жанр/длительность) — снимок IMDb на момент добавления.
    env.DB.prepare("SELECT m.id,m.imdb_id,m.title,m.year,m.kind,m.rating,m.rating_source,m.rating_checked_at,m.genres,m.runtime,m.seasons,m.episodes,m.url,m.watched,m.watched_at,m.watched_by,m.resume_position,m.created_by,m.created_at,gi.group_id AS group_id,gi.position AS group_position FROM movies m LEFT JOIN movie_group_items gi ON gi.movie_id=m.id WHERE m.pair_id=? AND m.watched=0 ORDER BY m.created_at DESC, m.id DESC LIMIT ?").bind(pair.id, STATE_ACTIVE_LIMIT).all(),
    // Голоса RAofP всей пары одним запросом: у фильмов до 200 строк, оценки
    // приклеиваются в памяти — без подзапроса на каждую карточку.
    env.DB.prepare(`SELECT r.movie_id,r.tg_id,r.rating FROM movie_ratings r
      JOIN movies m ON m.id=r.movie_id WHERE m.pair_id=?`).bind(pair.id).all(),
    // Копилки: общие видит вся пара, личные — только автор (фильтр в SQL,
    // как у личных дат/планов). collected поддерживается при пополнении.
    env.DB.prepare("SELECT id,created_by,kind,title,target,collected,created_at FROM savings WHERE pair_id=? AND (kind='shared' OR created_by=?) ORDER BY created_at DESC, id DESC LIMIT ?").bind(pair.id, user.tg_id, STATE_ACTIVE_LIMIT).all(),
    // Цели: личные (is_private=1) — только для создателя, как личные планы.
    // PD-GOALS-001: в goals только незавершённые, в completedGoals — только
    // завершённые (все пункты done). Пустые цели не попадают ни в один список.
    env.DB.prepare("SELECT id,title,is_private,created_by,created_at FROM goals g WHERE g.pair_id=? AND (g.is_private=0 OR g.created_by=?) AND EXISTS (SELECT 1 FROM goal_items gi WHERE gi.goal_id=g.id AND gi.done=0) ORDER BY g.created_at DESC, g.id DESC LIMIT ?").bind(pair.id, user.tg_id, STATE_ACTIVE_LIMIT).all(),
    env.DB.prepare(`SELECT gi.id,gi.goal_id,gi.title,gi.done,gi.done_at,gi.done_by,gi.created_at FROM goal_items gi
      JOIN goals g ON g.id=gi.goal_id WHERE g.pair_id=? AND (g.is_private=0 OR g.created_by=?)
      ORDER BY gi.created_at ASC, gi.id ASC`).bind(pair.id, user.tg_id).all(),
    env.DB.prepare(`SELECT g.id,g.title,g.is_private,g.created_by,g.created_at,MAX(gi.done_at) AS completed_at FROM goals g
      JOIN goal_items gi ON gi.goal_id=g.id WHERE g.pair_id=? AND (g.is_private=0 OR g.created_by=?)
      GROUP BY g.id HAVING SUM(CASE WHEN gi.done=0 THEN 1 ELSE 0 END)=0
      ORDER BY completed_at DESC, g.id DESC LIMIT ?`).bind(pair.id, user.tg_id, STATE_RECENT_LIMIT).all(),
    // PD-MOVIES-001: просмотренные фильмы собираются в отдельный набор,
    // чтобы «Показать ещё» считал только их (как done_tasks).
    env.DB.prepare("SELECT m.id,m.imdb_id,m.title,m.year,m.kind,m.rating,m.rating_source,m.rating_checked_at,m.genres,m.runtime,m.seasons,m.episodes,m.url,m.watched,m.watched_at,m.watched_by,m.resume_position,m.created_by,m.created_at,gi.group_id AS group_id,gi.position AS group_position FROM movies m LEFT JOIN movie_group_items gi ON gi.movie_id=m.id WHERE m.pair_id=? AND m.watched=1 ORDER BY m.watched_at DESC, m.id DESC LIMIT ?").bind(pair.id, STATE_RECENT_LIMIT).all(),
    // PD-DATES-001: дни рождения — отдельный набор для сегмента «Дни рождения».
    // Сервер уже хранит их с recurs=1; sortDateRows ставит по ближайшему дню.
    env.DB.prepare("SELECT id,title,day,time,recurs,monthly,is_private,created_by,kind,show_years,created_at FROM dates WHERE pair_id=? AND (is_private=0 OR created_by=?) AND kind='birthday'").bind(pair.id, user.tg_id).all(),
    // Ритуал — совместное действие: пока партнёр не присоединился, карточки нет.
    // dailyFor учитывает отметку текущего пользователя (user.tg_id).
    pair.user_b ? dailyFor(env, pair.id, pair.timezone, user.tg_id) : null,
    // Пол партнёра — для обращений «Его/Её желания» в вишлисте; очки — для
    // «Вместе XP»; accent_color — чтобы аватар партнёра в кнопке пары был
    // его выбранным акцентом (смена видна партнёру после обновления state).
    partnerId ? env.DB.prepare("SELECT gender, points, accent_color FROM users WHERE tg_id=?").bind(partnerId).first() : null,
    // Итоги пары для окна «Ваша история»: считаем по всей базе, а не по
    // обрезанному state (там недавних записей — 10, активных — 200).
    // Личные планы партнёра не считаем — те же фильтры, что и в списках;
    // копилки — только общие (kind='shared'), личные не в паре.
    // PD-PLACES-001: «Путешествий» в истории — число СЪЕЗДИВШИХ поездок.
    env.DB.prepare(`SELECT
        (SELECT COUNT(*) FROM memories WHERE pair_id=?) AS memories,
        (SELECT COUNT(*) FROM tasks WHERE pair_id=? AND status='done' AND (is_private=0 OR created_by=?)) AS done_tasks,
        (SELECT COUNT(*) FROM trips WHERE pair_id=? AND visited=1) AS trips,
        (SELECT COALESCE(SUM(collected),0) FROM savings WHERE pair_id=? AND kind='shared') AS saved,
        (SELECT COALESCE(SUM(runtime * (CASE WHEN kind='series' AND episodes>0 THEN episodes ELSE 1 END)),0)
          FROM movies WHERE pair_id=? AND watched=1 AND runtime>0) AS watched_minutes
      `).bind(pair.id, pair.id, user.tg_id, pair.id, pair.id, pair.id).first()
  ]);
  attachMovieRatings(movies.results || [], movieRatings?.results, user.tg_id);
  attachMovieRatings(completedMovies.results || [], movieRatings?.results, user.tg_id);
  for (const row of memories.results || []) {
    const list = Number(row.photo_id) > 0 ? [Number(row.photo_id)] : [];
    row.photo_ids = list;
  }
  if ((memories.results || []).length) {
    try {
      const ids = memories.results.map((row) => Number(row.id)).filter((id) => Number.isInteger(id) && id > 0);
      const byMemory = new Map();
      const photoCounts = new Map();
      const attachmentCounts = new Map();
      for (let start = 0; start < ids.length; start += 90) {
        const chunk = ids.slice(start, start + 90);
        const placeholders = chunk.map(() => "?").join(",");
        // P1.2: state отдаёт только первые 5 превью на воспоминание и общее
        // число вложений; полный список — через cursor-манифест.
        const result = await env.DB.prepare(`SELECT id,entity_id FROM (
            SELECT id,entity_id,ROW_NUMBER() OVER (PARTITION BY entity_id ORDER BY created_at ASC, id ASC) AS rn
            FROM photos WHERE entity_type='memory' AND entity_id IN (${placeholders})
          ) WHERE rn <= 5 ORDER BY entity_id ASC, id ASC, id DESC`)
          .bind(...chunk).all();
        for (const photo of result.results || []) {
          const key = Number(photo.entity_id);
          const list = byMemory.get(key) || [];
          list.push(Number(photo.id));
          byMemory.set(key, list);
        }
        const counts = await env.DB.prepare(`SELECT entity_id,COUNT(*) AS n FROM photos WHERE entity_type='memory' AND entity_id IN (${placeholders}) GROUP BY entity_id`)
          .bind(...chunk).all();
        for (const row of counts.results || []) photoCounts.set(Number(row.entity_id), Number(row.n) || 0);
        try {
          const attachmentCountsResult = await env.DB.prepare(`SELECT memory_id,COUNT(*) AS n FROM memory_attachments WHERE memory_id IN (${placeholders}) GROUP BY memory_id`)
            .bind(...chunk).all();
          for (const row of attachmentCountsResult.results || []) attachmentCounts.set(Number(row.memory_id), Number(row.n) || 0);
        } catch (error) {
          if (!isMissingPhotoSchemaError(error)) throw error;
        }
      }
      for (const row of memories.results) {
        const list = byMemory.get(Number(row.id)) || [];
        row.photo_count = photoCounts.get(Number(row.id)) || list.length;
        row.attachment_count = attachmentCounts.get(Number(row.id)) || 0;
        row.attachment_total = row.photo_count + row.attachment_count;
        if (list.length) row.photo_ids = list;
        else if (Number(row.photo_id) > 0) console.warn("memory photo list missing for legacy photo_id", { memory_id: Number(row.id), photo_id: Number(row.photo_id) });
        if (row.photo_ids.length && !row.photo_ids.includes(Number(row.photo_id))) row.photo_id = row.photo_ids[0];
      }
    } catch (error) {
      if (!isMissingPhotoSchemaError(error)) throw error;
      console.warn("photo attachment unavailable: legacy schema fallback", String(error?.message || error));
    }
  }
  const sortedDates = sortDateRows(dates.results || [], pair.timezone).slice(0, STATE_ACTIVE_LIMIT);
  // Личное имя партнёра видно только просматривающему — подставляем его и в
  // подписи авторов воспоминаний/желаний (author_id/owner_id совпадает с
  // tg_id партнёра в одной паре), чтобы «везде» значило везде. Своё личное
  // имя (custom_name) работает точно так же: меняет имя только у того, кто
  // его задал, и во всех подписях его собственных записей. Партнёру уходит
  // сырое display_name из Telegram.
  applyAuthorNameOverrides(memories.results, user, partnerId);
  applyAuthorNameOverrides(quotes.results, user, partnerId);
  applyAuthorNameOverrides(wishes.results, user, partnerId);
  applyAuthorNameOverrides(completedWishes.results, user, partnerId);
  const names = withPartnerOverride(user, pair);
  // Фло: короткий флаг для вкладки «Наша пара» — женщине всегда (owner),
  // мужчине только если партнёрша включила шеринг (shared + уровень).
  // Лишний запрос только для мужчин в паре с женщиной.
  let cycleFlag = null;
  if (user.gender === "female") {
    cycleFlag = { owner: true };
  } else if (partnerId && partnerUser?.gender === "female") {
    const share = await env.DB.prepare("SELECT share_enabled, share_level FROM cycle_profiles WHERE tg_id=?").bind(partnerId).first();
    if (share && Number(share.share_enabled) === 1) cycleFlag = { shared: true, level: share.share_level || "phases" };
  }
  if (typeof attachEntityTags === "function") {
    await attachEntityTags(env, pair.id, "tasks", tasks.results || []);
    await attachEntityTags(env, pair.id, "dates", dates.results || []);
    await attachEntityTags(env, pair.id, "memories", memories.results || []);
  }
  return {
    user: publicUser(user, pair.timezone),
    pair: {
      id: pair.id,
      code: pair.user_b ? null : pair.code,
      name1: names.name1,
      name2: names.name2,
      user_b: pair.user_b,
      role: pair.role,
      // Партнёр вышел и не вернулся: код работает только для него самого
      // (last_partner), интерфейс подписывает инвайт соответствующе.
      awaiting_return: Number(pair.awaiting_return) === 1 ? 1 : 0,
      started_at: pair.started_at,
      // Ссылки на фото профиля Telegram: photo1 — владелец, photo2 — партнёр.
      // Свежесть гарантируется ensureUser (обновляется при каждом открытии
      // приложения тем, кому принадлежит фото).
      photo1: pair.owner_photo || null,
      photo2: pair.partner_photo || null,
      // «Вместе XP»: сумма личных XP обоих партнёров за всё время отметок.
      together_pts: (Number(user.points) || 0) + (Number(partnerUser?.points) || 0),
      // Выбранный акцент партнёра для раскраски его аватара на этом устройстве.
      partner_accent: partnerUser?.accent_color || null,
      timezone: pair.timezone,
      // Активный рандом: общий для обоих участников до «Закрыть».
      place_pick: pair.place_pick_id || null,
      movie_pick: pair.movie_pick_id || null,
      partner_gender: partnerUser?.gender || null,
      // bot_name убран: env.BOT_NAME в runtime не задан, поле всегда
      // было «DuoPlan», клиент его не читает (использует только bot_username).
      bot_username: env.BOT_USERNAME || "duoplanbot"
    },
    tasks: sortByTaskDeadline(tasks.results || [], pair.timezone).slice(0, STATE_ACTIVE_LIMIT),
    completedTasks: completedTasks.results,
    dates: sortedDates,
    // PD-DATES-001: дни рождения — активный набор, как dates: первые
    // STATE_ACTIVE_LIMIT в state, продолжение — страницами архива с того же
    // смещения. Раньше state отдавал все дни рождения, и кнопка «Показать
    // ещё» появлялась при 10 записях, хотя архив начинал с 200-й.
    birthdays: sortDateRows(birthdays.results || [], pair.timezone).slice(0, STATE_ACTIVE_LIMIT),
    memories: memories.results,
    wishes: wishes.results,
    completedWishes: completedWishes.results,
    privateWishes: privateWishes.results,
    quotes: quotes.results,
    places: places.results,
    trips: trips.results,
    goals: (goals.results || []).map((goal) => ({
      ...goal,
      items: (goalItems.results || []).filter((item) => Number(item.goal_id) === Number(goal.id))
    })),
    completedGoals: (completedGoals.results || []).map((goal) => ({
      ...goal,
      items: (goalItems.results || []).filter((item) => Number(item.goal_id) === Number(goal.id))
    })),
    movies: movies.results,
    completedMovies: completedMovies.results,
    movieGroups: await movieGroupSummaries(env, pair.id),
    savings: savings.results,
    // Итоги пары (окно «Ваша история»): нули означают «пусто» — клиент такие
    // строки не показывает.
    stats: {
      memories: Number(stats?.memories || 0),
      doneTasks: Number(stats?.done_tasks || 0),
      trips: Number(stats?.trips || 0),
      saved: Number(stats?.saved || 0),
      watchedMinutes: Number(stats?.watched_minutes || 0)
    },
    daily,
    cycle: cycleFlag
  };
}

// Подстановка личных имён в подписи авторов (display_name в JOIN users).
// Зрителю-партнёру записи второго участника подписываются его
// partner_custom_name, собственные записи автора — его custom_name.
// Общий код state() и archivePage(): без него догрузка архива «Показать ещё»
// откатывала имя автора к сырому display_name из Telegram. У memories/quotes
// автор — author_id, у wishes/done_wishes — owner_id.
function applyAuthorNameOverrides(rows, user, partnerId) {
  const override = clean(user?.partner_custom_name) || null;
  const ownName = clean(user?.custom_name) || null;
  if (!override && !ownName) return;
  const viewerId = Number(user?.tg_id);
  const partnerIdNum = partnerId ? Number(partnerId) : null;
  for (const row of rows || []) {
    const authorId = Number(row.author_id ?? row.owner_id);
    if (override && partnerIdNum !== null && authorId === partnerIdNum) row.display_name = override;
    if (ownName && authorId === viewerId) row.display_name = ownName;
  }
}

// Страница догрузки: архивы продолжают первые STATE_RECENT_LIMIT записей
// из /api/state, активные наборы — записи после STATE_ACTIVE_LIMIT.

// Счётчики для точного остатка на кнопке «Показать ещё»: совпадают с
// фильтрами соответствующих запросов ARCHIVE_QUERIES. tasks/dates (sort-путь)
// считают остаток по уже загруженному полному набору — COUNT им не нужен.
const ARCHIVE_COUNT_SQL = {
  memories: "SELECT COUNT(*) AS n FROM memories WHERE pair_id=?",
  done_tasks: "SELECT COUNT(*) AS n FROM tasks WHERE pair_id=? AND status='done' AND (is_private=0 OR created_by=?)",
  done_wishes: "SELECT COUNT(*) AS n FROM wishes WHERE pair_id=? AND done=1 AND is_private=0",
  wishes: "SELECT COUNT(*) AS n FROM wishes WHERE pair_id=? AND done=0 AND is_private=0",
  private_wishes: "SELECT COUNT(*) AS n FROM wishes WHERE pair_id=? AND is_private=1 AND owner_id=?",
  movies: "SELECT COUNT(*) AS n FROM movies WHERE pair_id=? AND watched=0",
  watched_movies: "SELECT COUNT(*) AS n FROM movies WHERE pair_id=? AND watched=1",
  quotes: "SELECT COUNT(*) AS n FROM quotes WHERE pair_id=?",
  places: "SELECT COUNT(*) AS n FROM places WHERE pair_id=?",
  trips: "SELECT COUNT(*) AS n FROM trips WHERE pair_id=?",
  savings: "SELECT COUNT(*) AS n FROM savings WHERE pair_id=? AND (kind='shared' OR created_by=?)",
  goals: "SELECT COUNT(*) AS n FROM goals g WHERE g.pair_id=? AND (g.is_private=0 OR g.created_by=?) AND EXISTS (SELECT 1 FROM goal_items gi WHERE gi.goal_id=g.id AND gi.done=0)",
  done_goals: `SELECT COUNT(*) AS n FROM goals g WHERE g.pair_id=? AND (g.is_private=0 OR g.created_by=?) AND EXISTS (SELECT 1 FROM goal_items gi WHERE gi.goal_id=g.id)
    AND NOT EXISTS (SELECT 1 FROM goal_items gi WHERE gi.goal_id=g.id AND gi.done=0)`
};

// Типы с подписями авторов (JOIN users → display_name): для них archivePage
// применяет те же личные имена, что state(), иначе догрузка «Показать ещё»
// меняла имя автора на сырое display_name из Telegram (BUG-05).
const AUTHOR_NAME_TYPES = new Set(["memories", "quotes", "wishes", "done_wishes"]);

async function archivePage(env, pair, type, page, user = null) {
  // user — объект пользователя запроса (нужны tg_id и личные имена); в
  // тестах и старых вызовах сюда передавали голый tg_id.
  const userId = user && typeof user === "object" ? user.tg_id : user;
  // Object.hasOwn, а не ARCHIVE_QUERIES[type]: имена из прототипа
  // ("constructor", "toString", "__proto__") дают truthy-функцию, проходят
  // проверку и падают на config.sql уже внутри базы — 500 вместо 400.
  if (!Object.hasOwn(ARCHIVE_QUERIES, type)) {
    throw new HttpError(400, "Неизвестный тип архива", "INVALID_ARCHIVE_TYPE");
  }
  const config = ARCHIVE_QUERIES[type];
  if (config.sort) {
    // tasks/dates: сервер сортирует весь набор тем же способом, что и state(),
    // и отрезает страницу — порядок продолжения совпадает с порядком списка.
    const bindArgs = config.userScoped ? [pair.id, userId] : [pair.id];
    const all = await env.DB.prepare(config.sql).bind(...bindArgs).all();
    const ordered = config.sort === "date"
      ? sortDateRows(all.results || [], pair.timezone)
      : sortByTaskDeadline(all.results || [], pair.timezone);
    const start = STATE_ACTIVE_LIMIT + page * ARCHIVE_PAGE_SIZE;
    const shown = Math.min(ordered.length, start + ARCHIVE_PAGE_SIZE);
    const orderedItems = ordered.slice(start, shown);
    const tagType = type === "tasks" || type === "done_tasks" ? "tasks" : type === "dates" || type === "birthdays" ? "dates" : type === "memories" ? "memories" : null;
    if (tagType && typeof attachEntityTags === "function") await attachEntityTags(env, pair.id, tagType, orderedItems);
    return {
      items: orderedItems,
      hasMore: ordered.length > start + ARCHIVE_PAGE_SIZE,
      page,
      // Сколько записей ещё не показано после этой страницы — клиент
      // подписывает им кнопку «Показать ещё (N из M)».
      remaining: Math.max(0, ordered.length - shown)
    };
  }
  const offset = (config.active ? STATE_ACTIVE_LIMIT : STATE_RECENT_LIMIT) + page * ARCHIVE_PAGE_SIZE;
  // userScoped-запросы (done_tasks) содержат плейсхолдер created_by=? — биндим
  // userId так же, как это делает COUNT ниже, иначе SQLite отдаёт «not enough
  // parameters» и архив «Завершённые» падает с 500 (репорт 2026-11-03, A-1).
  const bindArgs = config.userScoped
    ? [pair.id, userId, ARCHIVE_PAGE_SIZE + 1, offset]
    : [pair.id, ARCHIVE_PAGE_SIZE + 1, offset];
  let rows;
  try {
    rows = await env.DB.prepare(config.sql).bind(...bindArgs).all();
  } catch (error) {
    if (!isMissingPhotoSchemaError(error)) throw error;
    if (type === "memories") rows = await env.DB.prepare(config.sql.replace("m.photo_id", "NULL AS photo_id")).bind(...bindArgs).all();
    else if (["wishes", "done_wishes", "private_wishes"].includes(type)) rows = await env.DB.prepare(config.sql.replace("w.photo_id", "NULL AS photo_id")).bind(...bindArgs).all();
    else throw error;
  }
  const results = rows.results || [];
  const shown = offset + Math.min(results.length, ARCHIVE_PAGE_SIZE);
  const totalRow = await env.DB.prepare(ARCHIVE_COUNT_SQL[type])
    .bind(...(config.userScoped ? [pair.id, userId] : [pair.id])).first();
  const items = results.slice(0, ARCHIVE_PAGE_SIZE);
  if (type === "memories" && items.length) {
    for (const row of items) {
      const list = Number(row.photo_id) > 0 ? [Number(row.photo_id)] : [];
      row.photo_ids = list;
    }
    try {
      const ids = items.map((row) => Number(row.id)).filter((id) => Number.isInteger(id) && id > 0);
      const byMemory = new Map();
      for (let start = 0; start < ids.length; start += 90) {
        const chunk = ids.slice(start, start + 90);
        const result = await env.DB.prepare(`SELECT id,entity_id FROM photos WHERE entity_type='memory' AND entity_id IN (${chunk.map(() => "?").join(",")}) ORDER BY created_at ASC, id ASC`)
          .bind(...chunk).all();
        for (const photo of result.results || []) {
          const key = Number(photo.entity_id);
          const list = byMemory.get(key) || [];
          list.push(Number(photo.id));
          byMemory.set(key, list);
        }
      }
      for (const row of items) {
        const list = byMemory.get(Number(row.id)) || [];
        if (list.length) row.photo_ids = list;
        else if (Number(row.photo_id) > 0) console.warn("memory photo list missing for legacy photo_id", { memory_id: Number(row.id), photo_id: Number(row.photo_id) });
        if (row.photo_ids.length && !row.photo_ids.includes(Number(row.photo_id))) row.photo_id = row.photo_ids[0];
      }
    } catch (error) {
      if (!isMissingPhotoSchemaError(error)) throw error;
      console.warn("photo attachment unavailable: legacy schema fallback", String(error?.message || error));
    }
  }
  {
    const tagType = type === "tasks" || type === "done_tasks" ? "tasks" : type === "dates" || type === "birthdays" ? "dates" : type === "memories" ? "memories" : null;
    if (tagType && typeof attachEntityTags === "function") await attachEntityTags(env, pair.id, tagType, items);
  }
  // Личные имена авторов — как в state(): партнёру его override на записи
  // второго участника, автору его custom_name на собственные. Партнёр пары —
  // участник, не совпадающий с просматривающим.
  if (AUTHOR_NAME_TYPES.has(type) && items.length && user && typeof user === "object") {
    const partnerId = pair.role === "a" ? pair.user_b : pair.user_a;
    applyAuthorNameOverrides(items, user, partnerId);
  }
  // Кино и цели state() отдаёт с приклеенным (my_rating/pair_rating) и
  // (items) — страница архива должна давать ровно ту же форму карточки.
  if ((type === "movies" || type === "watched_movies") && items.length) {
    const ratingRows = await env.DB.prepare(`SELECT r.movie_id,r.tg_id,r.rating FROM movie_ratings r
      JOIN movies m ON m.id=r.movie_id WHERE m.pair_id=?`).bind(pair.id).all();
    attachMovieRatings(items, ratingRows?.results, userId);
  }
  if ((type === "goals" || type === "done_goals") && items.length) {
    const ids = items.map((goal) => Number(goal.id));
    const itemRows = await env.DB.prepare(`SELECT gi.id,gi.goal_id,gi.title,gi.done,gi.done_at,gi.done_by,gi.created_at FROM goal_items gi
      WHERE gi.goal_id IN (${ids.map(() => "?").join(",")})
      ORDER BY gi.created_at ASC, gi.id ASC`).bind(...ids).all();
    for (const goal of items) {
      goal.items = (itemRows.results || []).filter((item) => Number(item.goal_id) === Number(goal.id));
    }
  }
  return {
    items,
    hasMore: results.length > ARCHIVE_PAGE_SIZE,
    page,
    remaining: Math.max(0, Number(totalRow?.n || 0) - shown)
  };
}

// Все тела запросов приложения — маленькие JSON (диалоги, настройки, код).
// Лимит отсекает гигантские тела до парсинга: без него request.json() читал
// бы сколько прислали, держа всё в памяти изолята (риск OOM до валидации).
const MAX_BODY_BYTES = 2_000_000;
// Фотография передаётся через JSON-мост в base64: 16 МБ бинарника — около
// 21.4 МБ base64 плюс метаданные. Лимит поднимается только для /api/photos.
const MAX_PHOTO_BODY_BYTES = 24 * 1024 * 1024;

async function readJson(request, maxBytes = MAX_BODY_BYTES) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpError(413, "Тело запроса слишком большое", "PAYLOAD_TOO_LARGE");
  }
  // Читаем поток и считаем ФАКТИЧЕСКИЕ байты UTF-8: text.length — это
  // UTF-16 code units, и многоязычный JSON обходил лимит почти вдвое
  // (аудит 2026-11-17, BUG-02). При переполнении stream отменяется —
  // гигантское тело не буферизуется целиком в памяти изолята.
  let text;
  try {
    if (request.body && typeof request.body.getReader === "function") {
      const reader = request.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch {}
            throw new HttpError(413, "Тело запроса слишком большое", "PAYLOAD_TOO_LARGE");
          }
          chunks.push(value);
        }
      } finally {
        try { reader.releaseLock(); } catch {}
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      text = new TextDecoder().decode(bytes);
    } else {
      // Fallback для окружений без ReadableStream body (моки): после
      // request.text() меряем уже закодированные байты, а не code units.
      text = await request.text();
      if (new TextEncoder().encode(text).length > maxBytes) {
        throw new HttpError(413, "Тело запроса слишком большое", "PAYLOAD_TOO_LARGE");
      }
    }
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not object");
    return body;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "Некорректный запрос", "INVALID_JSON");
  }
}

// Желания личные: партнёр видит их в вишлисте, но менять (PATCH, DELETE,
// done/reopen) может только автор. Условия pair_id в SQL недостаточно — оно
// подтверждает лишь, что запись из общего пространства, а не право на правку
// (репорт 2026-10-29: чужие желания менялись через API при read-only UI).
async function ensureWishOwner(env, pair, user, id) {
  const wish = await env.DB.prepare("SELECT owner_id,is_private,shared_at FROM wishes WHERE id=? AND pair_id=?")
    .bind(id, pair.id).first();
  if (!wish) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
  if (Number(wish.owner_id) !== Number(user.tg_id)) {
    throw new HttpError(403, "Желание принадлежит партнёру", "WISH_NOT_OWNER");
  }
  // PATCH'у нужен прошлый is_private: shared_at должен отражать момент
  // реального перехода «личное → общее», а не каждого PATCH'а (BUG-2A-04).
  return wish;
}

// Копилка видна автору всегда, общая — обоим партнёрам. Личная копилка
// партнёра по прямому id отвечает 404, как несуществующая запись.
async function ensureSavingVisible(env, pair, user, id) {
  const row = await env.DB.prepare("SELECT id,collected,created_by,kind FROM savings WHERE id=? AND pair_id=? AND (kind='shared' OR created_by=?)")
    .bind(id, pair.id, user.tg_id).first();
  if (!row) throw new HttpError(404, "Копилка не найдена", "NOT_FOUND");
  return row;
}

// Приватная дата принадлежит автору: партнёр не видит её в списках и не должен
// иметь доступа по прямому id — отвечаем 404, как для несуществующей записи,
// чтобы само существование чужой личной даты не раскрывалось. Возвращает строку
// даты: PATCH берёт из неё created_by (смена приватности — только автору) и
// текущее расписание, чтобы частичный PATCH не затирал неприсланные поля.
async function ensureDateVisible(env, pair, user, id) {
  const row = await env.DB.prepare("SELECT is_private,created_by,kind,day,time,recurs,monthly,show_years FROM dates WHERE id=? AND pair_id=?")
    .bind(id, pair.id).first();
  if (!row) return null; // 404 отдаст сам UPDATE/DELETE
  if (Number(row.is_private) === 1 && Number(row.created_by) !== Number(user.tg_id)) {
    throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
  }
  return row;
}

// Личный план — зеркально личной дате: партнёр не видит его в списках и не
// может выполнить/изменить по прямому id; 404 вместо 403 не раскрывает факт
// существования. Как и у дат, строка нужна PATCH'у для частичного обновления.
async function ensureTaskVisible(env, pair, user, id) {
  const row = await env.DB.prepare("SELECT is_private,created_by,day,time,monthly,yearly FROM tasks WHERE id=? AND pair_id=?")
    .bind(id, pair.id).first();
  if (!row) return null;
  if (Number(row.is_private) === 1 && Number(row.created_by) !== Number(user.tg_id)) {
    throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
  }
  return row;
}

// Видимость цели (прямой id) или цели-родителя её пункта (itemId). Личные
// цели спрятаны от партнёра целиком — вместе с пунктами.
async function ensureGoalVisible(env, pair, user, goalId, itemId = null) {
  const row = goalId !== null
    ? await env.DB.prepare("SELECT id,is_private,created_by FROM goals WHERE id=? AND pair_id=?").bind(goalId, pair.id).first()
    : await env.DB.prepare("SELECT g.id,g.is_private,g.created_by FROM goal_items gi JOIN goals g ON g.id=gi.goal_id WHERE gi.id=? AND gi.pair_id=?").bind(itemId, pair.id).first();
  if (!row) return null;
  if (Number(row.is_private) === 1 && Number(row.created_by) !== Number(user.tg_id)) {
    throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
  }
  return row;
}

async function itemRoute(env, pair, user, method, pathname, body) {
  const match = pathname.match(/^\/api\/(tasks|dates|memories|wishes|quotes|places|trips|goals|goal_items|movies|savings)\/(\d+)(?:\/(done|reopen|visited|unvisited|watched|unwatched|rate|resume|deposit|share))?$/);
  if (!match) return false;
  const [, type, rawId, action] = match;
  const id = Number(rawId);
  if (!positiveId(id)) throw new HttpError(400, "Некорректный идентификатор", "INVALID_ID");
  const table = { tasks: "tasks", dates: "dates", memories: "memories", wishes: "wishes", quotes: "quotes", places: "places", trips: "trips", goals: "goals", goal_items: "goal_items", movies: "movies", savings: "savings" }[type];
  // Проверяем владельца до любой записи, чтобы чужая строка не менялась даже
  // частично (UPDATE ... WHERE не сработал бы, но 403 точнее 404).
  const mutating = method === "DELETE" || method === "PATCH" || (method === "POST" && action);
  // wishes — «личный» раздел (гвард по автору). memories/quotes/places/trips
  // сознательно общие: оба партнёра могут править и удалять любые записи пары
  // (решение владельца, 2026-11-10) — гвардов по автору у них нет и не нужно.
  const wishRow = type === "wishes" && mutating ? await ensureWishOwner(env, pair, user, id) : null;
  const savingRow = type === "savings" && mutating ? await ensureSavingVisible(env, pair, user, id) : null;
  const dateRow = type === "dates" && mutating ? await ensureDateVisible(env, pair, user, id) : null;
  const taskRow = type === "tasks" && mutating ? await ensureTaskVisible(env, pair, user, id) : null;
  // Личные цели и их пункты: партнёр получает 404, как на личные планы.
  const goalRow = (type === "goals" || type === "goal_items") && mutating
    ? await ensureGoalVisible(env, pair, user, type === "goals" ? id : null, id)
    : null;
  if (method === "DELETE") {
    // Фильм из группы: до удаления запоминаем группу — после каскадного
    // удаления связи singleton-группа обязана расформироваться.
    let movieGroupId = null;
    if (type === "movies") {
      const link = await env.DB.prepare("SELECT group_id FROM movie_group_items WHERE movie_id=?").bind(id).first();
      movieGroupId = link?.group_id || null;
    }
    // PD-GOALS-001 (BUG-2A-05): цель без пунктов не имеет смысла — удаление
    // последнего пункта запрещено. Проверка минимального состава — условие
    // самого DELETE, а не отдельный SELECT COUNT: раздельные операции
    // открывали гонку, где два параллельных запроса при цели из двух пунктов
    // оба проходили проверку и оставляли пустую цель, исчезавшую из списков.
    if (type === "goal_items") {
      const itemRow = await env.DB.prepare("SELECT goal_id FROM goal_items WHERE id=? AND pair_id=?").bind(id, pair.id).first();
      if (itemRow) {
        const deleted = await env.DB.prepare("DELETE FROM goal_items WHERE id=? AND pair_id=? AND (SELECT COUNT(*) FROM goal_items WHERE goal_id=?)>1")
          .bind(id, pair.id, itemRow.goal_id).run();
        if (!deleted.meta.changes) {
          // Сосед мог удалить этот же пункт между SELECT и DELETE — тогда
          // честный 404, а не ложное «последний пункт».
          const still = await env.DB.prepare("SELECT id FROM goal_items WHERE id=? AND pair_id=?").bind(id, pair.id).first();
          if (!still) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
          throw new HttpError(400, "Нельзя удалить последний пункт цели", "LAST_GOAL_ITEM");
        }
        return true;
      }
      // itemRow не найдена — 404 отдаст общий DELETE ниже.
    }
    const result = await env.DB.prepare(`DELETE FROM ${table} WHERE id=? AND pair_id=?`).bind(id, pair.id).run();
    if (!result.meta.changes) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
    const tagLinkTable = type === "tasks" ? "task_tags" : type === "dates" ? "date_tags" : type === "memories" ? "memory_tags" : null;
    if (tagLinkTable) {
      try {
        await env.DB.prepare(`DELETE FROM ${tagLinkTable} WHERE pair_id=? AND ${type === "tasks" ? "task_id" : type === "dates" ? "date_id" : "memory_id"}=?`).bind(pair.id, id).run();
      } catch (error) {
        if (!/no such table/i.test(String(error?.message || error))) throw error;
      }
    }
    // Выпавшая в рандоме карточка удалённого элемента снимается у обоих.
    if (type === "places") {
      await env.DB.prepare("UPDATE pairs SET place_pick_id=NULL WHERE id=? AND place_pick_id=?").bind(pair.id, id).run();
    } else if (type === "movies") {
      await env.DB.prepare("UPDATE pairs SET movie_pick_id=NULL WHERE id=? AND movie_pick_id=?").bind(pair.id, id).run();
    }
    if (movieGroupId) await disbandGroupIfSingleton(env, pair.id, movieGroupId);
    return true;
  }
  if (method === "PATCH") {
    // Фильм приходит из IMDb целиком: точечных правок у карточки нет.
    // PD-GOALS-001: у целей/пунктов PATCH теперь реализован (раньше явный 405
    // спасал от падения в ветку wishes с «no such column: body» → 500).
    if (type === "movies") {
      throw new HttpError(405, "Запись этого раздела нельзя отредактировать", "METHOD_NOT_ALLOWED");
    }
    const patchSchemas = {
      goals: { title: { type: "string", maxLength: 180 }, is_private: { type: "boolean" } },
      goal_items: { title: { type: "string", maxLength: 180 } },
      tasks: { title: { type: "string", maxLength: 180 }, day: { type: "string" }, time: { type: "string" }, monthly: { type: "boolean" }, yearly: { type: "boolean" }, is_private: { type: "boolean" } },
      dates: { title: { type: "string", maxLength: 120 }, day: { type: "string" }, time: { type: "string" }, recurs: { type: "boolean" }, monthly: { type: "boolean" }, is_private: { type: "boolean" }, show_years: { type: "boolean" } },
      memories: { body: { type: "string", maxLength: 2000 }, title: { type: "string", maxLength: 180 }, day: { type: "string" } },
      wishes: { body: { type: "string", maxLength: 300 }, url: { type: "string" }, comment: { type: "string", maxLength: 500 }, is_private: { type: "boolean" } },
      quotes: { body: { type: "string", maxLength: 600 }, source: { type: "string", maxLength: 120 } },
      places: { title: { type: "string", maxLength: 120 }, note: { type: "string", maxLength: 600 }, url: { type: "string" } },
      trips: { title: { type: "string", maxLength: 120 }, note: { type: "string", maxLength: 600 }, saving_id: { type: "number" } },
      savings: { title: { type: "string", maxLength: 120 }, target: { type: "number" }, kind: { type: "string", enum: ["shared", "personal"] } }
    };
    if (patchSchemas[type]) validateSchema(body, patchSchemas[type]);
    const fields = [];
    const values = [];
    const field = (name, value) => {
      fields.push(`${name}=?`);
      values.push(value);
    };
    // Каждая ветка — сборка пар «колонка=значение» для частичного PATCH.
    // Общие строки (body/taskRow/dateRow/savingRow/user) — из замыкания.
    function patchTaskFields() {
      // PATCH частичный: в UPDATE попадают только присланные поля. Раньше
      // title/day/time писались всегда, и запрос с одним title стирал дату и
      // время плана (схема при этом объявляет все поля необязательными).
      if (body.title !== undefined) {
        field("title", textField(body, "title", 180, "План"));
      }
      // День и время — одна пара: неприсланное значение берём из строки,
      // чтобы перенос даты не сбрасывал время (и наоборот).
      if (body.day !== undefined || body.time !== undefined) {
        const day = body.day !== undefined ? optionalDay(body.day) : optionalDay(taskRow?.day);
        const time = body.time !== undefined ? optionalTime(body.time) : optionalTime(taskRow?.time);
        if (time && !day) throw new HttpError(400, "Выберите дату, чтобы указать время", "INVALID_DATE");
        field("day", day);
        field("time", time);
      }
      if (body.monthly !== undefined || body.yearly !== undefined) {
        // Частичный PATCH: неприсланный флаг берём из строки — иначе запрос
        // с одним полем снимал бы и второй (ежемесячный план терял monthly).
        const monthly = body.monthly !== undefined
          ? (body.monthly === true ? 1 : 0)
          : (Number(taskRow?.monthly) === 1 ? 1 : 0);
        const yearly = body.yearly !== undefined
          ? (body.yearly === true ? 1 : 0)
          : (Number(taskRow?.yearly) === 1 ? 1 : 0);
        // Флаги взаимоисключающие: явный «true» одного при незаданном другом —
        // переключение режима повтора, а не попытка включить оба.
        let finalMonthly = monthly;
        let finalYearly = yearly;
        if (body.yearly === true && body.monthly !== true) { finalMonthly = 0; finalYearly = 1; }
        else if (body.monthly === true && body.yearly !== true) { finalMonthly = 1; finalYearly = 0; }
        else if (finalMonthly) finalYearly = 0;
        const effectiveDay = body.day !== undefined ? optionalDay(body.day) : taskRow?.day;
        if ((finalMonthly || finalYearly) && !effectiveDay) throw new HttpError(400, "Для повтора выберите дату", "INVALID_DATE");
        field("monthly", finalMonthly);
        field("yearly", finalYearly);
      }
      // Приватность переключает только автор (зеркально личным датам).
      if (body.is_private !== undefined && Number(taskRow?.created_by) === Number(user.tg_id)) {
        field("is_private", body.is_private === true || body.is_private === 1 ? 1 : 0);
      }
    }
    function patchDateFields() {
      // PATCH несуществующей даты с полями расписания валидировался на
      // dateRow?.day → undefined и отвечал 400 «Проверьте дату» вместо 404
      // «Запись не найдена», как у DELETE и пустого PATCH.
      if (!dateRow) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
      // BUG-2A-03: у дня рождения времени не существует ни в одной форме.
      // пишем NULL при любом PATCH — прямой запрос с body.time и
      // legacy-строки со временем вычищаются даже правкой одного названия.
      const isBirthday = dateRow?.kind === "birthday";
      if (isBirthday) field("time", null);
      if (body.title !== undefined) {
        field("title", textField(body, "title", 120, "Название"));
      }
      // Итоговое расписание нужно и для UPDATE, и для нормализации show_years:
      // если дату переключили на monthly/разовый режим, флаг лет сбрасываем
      // принудительно, даже когда клиент прислал true.
      // monthly перекрывает recurs: ежемесячная дата не может быть ежегодной.
      // У дня рождения повтор всегда ежегодный — флаги из формы игнорируем,
      // иначе правка карточки могла бы «отключить» сам день рождения.
      const monthly = isBirthday ? 0 : (body.monthly !== undefined
        ? (body.monthly === true ? 1 : 0)
        : (Number(dateRow?.monthly) === 1 ? 1 : 0));
      const recurs = isBirthday ? 1 : (monthly === 1 ? 0 : (body.recurs !== undefined
        ? (body.recurs === false || body.recurs === 0 ? 0 : 1)
        : (Number(dateRow?.recurs) === 1 ? 1 : 0)));
      // День/время/повтор — одна группа: правка названия не должна сбрасывать
      // расписание, а перенос даты — терять время и флаги повтора.
      const scheduleTouched = body.day !== undefined || body.time !== undefined ||
        body.monthly !== undefined || body.recurs !== undefined;
      if (scheduleTouched) {
        const dayValue = body.day !== undefined ? clean(body.day) : dateRow?.day;
        if (!validDate(dayValue)) throw new HttpError(400, "Проверьте дату", "INVALID_DATE");
        field("day", dayValue);
        field("recurs", recurs);
        field("time", isBirthday ? null : optionalTime(body.time !== undefined ? body.time : dateRow?.time));
        // У дня рождения monthly пишется всегда (как и раньше); у обычной даты —
        // только когда поле пришло, иначе PATCH названия трогал бы флаг.
        if (isBirthday || body.monthly !== undefined) {
          field("monthly", monthly);
        }
      }
      // PD-DATES-002: отсутствие поля не трогает сохранённый флаг; явное
      // значение нормализуется по серверному правилу; смена режима на
      // ежемесячный/разовый очищает флаг, даже если клиент его не прислал.
      if (body.show_years !== undefined) {
        field("show_years", showYearsValue(body.show_years, dateRow.kind, recurs, monthly));
      } else if (!showYearsAllowed(dateRow.kind, recurs, monthly)
        && (showYearsAllowed(dateRow.kind, dateRow.recurs, dateRow.monthly)
          || Number(dateRow.show_years) === 1)) {
        field("show_years", 0);
      }
      // Приватность переключает только автор: партнёр, пометивший чужую общую
      // дату личной, мгновенно терял бы её из своих списков, а у дат без автора
      // (созданы до миграции 0007, created_by=0) фильтр видимости совпадал бы
      // с никем — дата исчезла бы у обоих. Чужие/старые флаги молча игнорируем:
      // диалог партнёра чекбокс не показывает, поле приходит только от автора.
      if (body.is_private !== undefined && Number(dateRow?.created_by) === Number(user.tg_id)) {
        field("is_private", body.is_private === true || body.is_private === 1 ? 1 : 0);
      }
    }
    function patchMemoryFields() {
      // PATCH частичный, как у plans/dates: правим только присланные поля,
      // иначе запрос с одним title стирал бы текст воспоминания.
      if (body.body !== undefined) {
        field("body", textField(body, "body", 2000, "Воспоминание"));
      }
      if (body.title !== undefined) {
        field("title", clean(body.title) || null);
      }
      // PD-MEMORIES-001: пустая строка сохраняет прежний день (частичный
      // PATCH). Невалидная дата отклоняется optionalDay до UPDATE.
      if (body.day !== undefined && clean(body.day)) {
        field("day", optionalDay(body.day));
      }
    }
    function patchQuoteFields() {
      if (body.body !== undefined) {
        field("body", textField(body, "body", 600, "Цитата"));
      }
      // Источник необязателен: пустая строка очищает подпись.
      if (body.source !== undefined) {
        field("source", clean(body.source) || null);
      }
    }
    function patchPlaceFields() {
      if (body.title !== undefined) {
        field("title", textField(body, "title", 120, "Место"));
      }
      if (body.note !== undefined) {
        field("note", clean(body.note) || null);
      }
      // Ссылка валидируется до UPDATE: иначе при битом URL название уже
      // изменилось бы, а клиент получил бы 400.
      if (body.url !== undefined) {
        field("url", wishUrl(body.url) || null);
      }
    }
    function patchTripFields() {
      if (body.title !== undefined) {
        field("title", textField(body, "title", 120, "Поездка"));
      }
      if (body.note !== undefined) {
        field("note", clean(body.note) || null);
      }
      if (body.saving_id !== undefined) {
        field("saving_id", tripSavingId);
      }
    }
    function patchSavingFields() {
      if (body.title !== undefined) {
        field("title", textField(body, "title", 120, "Название копилки"));
      }
      // Цель правится вместе с названием; собранное не трогаем — оно
      // складывается только из пополнений. Цель ниже собранного отклоняем:
      // collected > target ломал бы прогресс и историю пополнений.
      if (body.target !== undefined) {
        const target = moneyAmount(body.target, "Цель");
        if (Number(savingRow?.collected) > target) {
          throw new HttpError(400, "Цель не может быть меньше уже собранной суммы", "TARGET_BELOW_COLLECTED");
        }
        field("target", target);
      }
      // PD-SAVINGS-001: тип меняется только автором; ensureSavingVisible
      // уже закрывает чужую личную копилку от PATCH по прямому id.
      if (body.kind !== undefined) {
        if (body.kind !== "shared" && body.kind !== "personal") throw new HttpError(400, "Недопустимый тип копилки", "INVALID_KIND");
        if (body.kind === "personal" && Number(savingRow?.created_by) !== Number(user.tg_id)) {
          throw new HttpError(403, "Сделать копилку личной может только её автор", "NOT_OWNER");
        }
        field("kind", body.kind);
      }
    }
    function patchWishFields() {
      if (body.body !== undefined) {
        field("body", textField(body, "body", 300, "Желание"));
      }
      // Ссылка валидируется ДО UPDATE и пишется тем же запросом: иначе при
      // некорректном URL текст уже был бы изменён, а клиент получил бы 400.
      // Пустая строка пишется как NULL — как у places, чтобы не плодить
      // в базе смесь '' и NULL для «ссылки нет».
      if (body.url !== undefined) {
        field("url", wishUrl(body.url) || null);
      }
      // Уточнение редактируется тем же UPDATE, что и текст: пустая строка
      // снимает комментарий (NULL), не оставляя смесь '' и NULL в базе.
      if (body.comment !== undefined) {
        field("comment", clean(body.comment) || null);
      }
      // PD-WISHES-001 (BUG-2A-04): флаг приватности меняет только владелец (guard выше).
      // shared_at — именно момент шеринга: возврат желания в личные обязан его
      // обнулять, а повторный PATCH уже общего желания не переписывает время
      // первого шеринга.
      if (body.is_private !== undefined) {
        field("is_private", body.is_private === true ? 1 : 0);
        if (body.is_private === true) field("shared_at", null);
        else if (Number(wishRow?.is_private) === 1) field("shared_at", now());
      }
    }
    function patchGoalFields() {
      if (!goalRow) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
      if (body.title !== undefined) field("title", textField(body, "title", 180, "Цель"));
      // Как у планов: флаг приватности меняет только автор цели. Партнёру
      // поле просто не пишется — 403 не нужен, цель остаётся общей.
      if (body.is_private !== undefined && Number(goalRow.created_by) === Number(user.tg_id)) {
        field("is_private", body.is_private === true || body.is_private === 1 ? 1 : 0);
      }
    }
    function patchGoalItemFields() {
      if (!goalRow) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
      if (body.title !== undefined) field("title", textField(body, "title", 180, "Пункт цели"));
    }
    // Проверка копилки для поездки делается здесь (async-контекст), а не в
    // синхронном patchTripFields: null/0 снимает привязку, иначе — только
    // общая активная копилка этой пары.
    // BUG-2A-02: текущая связь поездки сохраняется, даже если копилка уже
    // заполнена или переведена в личные, — иначе правка одной заметки молча
    // отправляла saving_id=NULL. Новый выбор по-прежнему ограничен общими
    // незавершёнными копилками.
    let tripSavingId = null;
    if (type === "trips" && body.saving_id !== undefined) {
      if (body.saving_id === null || body.saving_id === 0 || body.saving_id === "") {
        tripSavingId = null;
      } else {
        if (!positiveId(body.saving_id)) throw new HttpError(400, "Некорректная копилка", "INVALID_SAVING");
        const tripRow = await env.DB.prepare("SELECT saving_id FROM trips WHERE id=? AND pair_id=?").bind(id, pair.id).first();
        const keepsCurrent = Boolean(tripRow && Number(tripRow.saving_id) > 0
          && Number(tripRow.saving_id) === Number(body.saving_id));
        // Прошлую связь принимаем как есть; новую — только общая и незавершённая.
        const saving = await env.DB.prepare(keepsCurrent
          ? "SELECT id FROM savings WHERE id=? AND pair_id=?"
          : "SELECT id FROM savings WHERE id=? AND pair_id=? AND kind='shared' AND collected<target")
          .bind(Number(body.saving_id), pair.id).first();
        if (!saving) throw new HttpError(404, "Доступная копилка не найдена", "NOT_FOUND");
        tripSavingId = saving.id;
      }
    }
    // BUG-2A-02 (политика смены вида копилки): перевод общей копилки в личные
    // запрещён, пока к ней привязана поездка. Иначе общая поездка партнёра
    // молча теряла бы привязку (личная копилка партнёру не видна), а форма
    // правки поездки не могла бы показать текущую связь ни одним пунктом.
    // Проверка только для автора: партнёру 403 NOT_OWNER вернёт
    // patchSavingFields, как и раньше.
    if (type === "savings" && body.kind === "personal" && savingRow && savingRow.kind === "shared"
      && Number(savingRow.created_by) === Number(user.tg_id)) {
      const linkedTrip = await env.DB.prepare("SELECT id FROM trips WHERE pair_id=? AND saving_id=? LIMIT 1")
        .bind(pair.id, id).first();
      if (linkedTrip) {
        throw new HttpError(409, "Копилка привязана к поездке — сначала отвяжите её или перецепите поездку к другой копилке", "SAVING_TRIP_LINKED");
      }
    }
    if (type === "goals") patchGoalFields();
    else if (type === "goal_items") patchGoalItemFields();
    else if (type === "tasks") patchTaskFields();
    else if (type === "dates") patchDateFields();
    else if (type === "memories") patchMemoryFields();
    else if (type === "quotes") patchQuoteFields();
    else if (type === "places") patchPlaceFields();
    else if (type === "trips") patchTripFields();
    else if (type === "savings") patchSavingFields();
    else patchWishFields();
    // Пустой PATCH (ни одного известного поля) — не ошибка, но и «успех»
    // на несуществующей записи выдавать нельзя: 404, как у DELETE и у
    // UPDATE с changes=0. Строки tasks/dates/savings уже прочитаны guard'ами,
    // wishes — ensureWishOwner; для остальных делаем дешёвый SELECT.
    if (!fields.length) {
      const exists = type === "tasks" ? taskRow
        : type === "dates" ? dateRow
        : type === "savings" ? savingRow
        : await env.DB.prepare(`SELECT id FROM ${table} WHERE id=? AND pair_id=?`).bind(id, pair.id).first();
      if (!exists) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
      if (typeof saveEntityTags === "function" && ["tasks", "dates", "memories"].includes(type) && body.tags !== undefined) await saveEntityTags(env, pair.id, user.tg_id, type, id, body.tags);
      return true;
    }
    const result = await env.DB.prepare(`UPDATE ${table} SET ${fields.join(",")} WHERE id=? AND pair_id=?`)
      .bind(...values, id, pair.id).run();
    if (!result.meta.changes) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
    if (typeof saveEntityTags === "function" && ["tasks", "dates", "memories"].includes(type) && body.tags !== undefined) await saveEntityTags(env, pair.id, user.tg_id, type, id, body.tags);
    return true;
  }
  // POST-действия над записью. Обработчик возвращает либо true (ветка
  // завершилась сама), либо результат базы — тогда проверяем changes() на
  // «запись уже в этом состоянии».
  // Посещение/поездка — совместные отметки с одинаковой механикой:
  // ставит любой партнёр, *_by нужен только для подписи «кто отметил».
  const visitToggle = async () => {
    if (!["visited", "unvisited"].includes(action)) throw new HttpError(404, "Действие недоступно", "NOT_FOUND");
    return action === "visited"
      ? env.DB.prepare(`UPDATE ${table} SET visited=1,visited_at=?,visited_by=? WHERE id=? AND pair_id=? AND visited=0`)
        .bind(now(), user.tg_id, id, pair.id).run()
      : env.DB.prepare(`UPDATE ${table} SET visited=0,visited_at=NULL,visited_by=NULL WHERE id=? AND pair_id=? AND visited=1`)
        .bind(id, pair.id).run();
  };
  const ACTION_HANDLERS = {
    async tasks() {
      if (!["done", "reopen"].includes(action)) throw new HttpError(404, "Действие недоступно", "NOT_FOUND");
      return action === "done"
        ? env.DB.prepare("UPDATE tasks SET status='done',completed_by=?,completed_at=? WHERE id=? AND pair_id=? AND status='open'")
          .bind(user.tg_id, now(), id, pair.id).run()
        : env.DB.prepare("UPDATE tasks SET status='open',completed_by=NULL,completed_at=NULL WHERE id=? AND pair_id=? AND status='done'")
          .bind(id, pair.id).run();
    },
    async wishes() {
      // PD-WISHES-001: «share» — явный перевод личного желания в общие.
      if (action === "share") {
        return env.DB.prepare("UPDATE wishes SET is_private=0,shared_at=? WHERE id=? AND pair_id=? AND owner_id=? AND is_private=1")
          .bind(now(), id, pair.id, user.tg_id).run();
      }
      if (!["done", "reopen"].includes(action)) throw new HttpError(404, "Действие недоступно", "NOT_FOUND");
      return action === "done"
        ? env.DB.prepare("UPDATE wishes SET done=1,done_at=? WHERE id=? AND pair_id=? AND owner_id=? AND done=0").bind(now(), id, pair.id, user.tg_id).run()
        : env.DB.prepare("UPDATE wishes SET done=0,done_at=NULL WHERE id=? AND pair_id=? AND owner_id=? AND done=1").bind(id, pair.id, user.tg_id).run();
    },
    places: async () => {
      const result = await visitToggle();
      // Отмеченное место выбывает из рандома — карточка «Вам выпало»
      // снимается у обоих участников, как при «Закрыть».
      if (action === "visited") {
        await env.DB.prepare("UPDATE pairs SET place_pick_id=NULL,updated_at=? WHERE id=? AND place_pick_id=?")
          .bind(now(), pair.id, id).run();
      }
      return result;
    },
    trips: visitToggle,
    async goal_items() {
      // Отметка пункта цели — совместная, как посещение места: отметившего
      // запоминаем для подписи, на доступность она не влияет.
      if (!["done", "reopen"].includes(action)) throw new HttpError(404, "Действие недоступно", "NOT_FOUND");
      return action === "done"
        ? env.DB.prepare("UPDATE goal_items SET done=1,done_at=?,done_by=? WHERE id=? AND pair_id=? AND done=0")
          .bind(now(), user.tg_id, id, pair.id).run()
        : env.DB.prepare("UPDATE goal_items SET done=0,done_at=NULL,done_by=NULL WHERE id=? AND pair_id=? AND done=1")
          .bind(id, pair.id).run();
    },
    async movies() {
      // Просмотр — совместный, как посещение места: отметку ставит любой
      // партнёр, watched_by нужен только для подписи «кто отметил».
      if (!["watched", "unwatched", "rate", "resume"].includes(action)) throw new HttpError(404, "Действие недоступно", "NOT_FOUND");
      const movie = await env.DB.prepare("SELECT id,watched FROM movies WHERE id=? AND pair_id=?")
        .bind(id, pair.id).first();
      if (!movie) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
      const stamp = now();
      // «Просмотрено» без оценки невозможно: диалог на клиенте обязателен,
      // здесь та же проверка — иначе карточка ушла бы в «Просмотренные»
      // без голоса, и RAofP считался бы по одному партнёру.
      if (action === "watched") {
        const rating = movieRatingValue(body.rating);
        const previousRating = await env.DB.prepare("SELECT rating,created_at,updated_at FROM movie_ratings WHERE movie_id=? AND tg_id=?")
          .bind(id, user.tg_id).first();
        await env.DB.prepare(`INSERT INTO movie_ratings(movie_id,tg_id,rating,created_at,updated_at) VALUES(?,?,?,?,?)
          ON CONFLICT(movie_id,tg_id) DO UPDATE SET rating=excluded.rating, updated_at=excluded.updated_at`)
          .bind(id, user.tg_id, rating, stamp, stamp).run();
        try {
          // Первого отметившего не перезаписываем: повторный вызов (двойной
          // тап, гонка с партнёром) лишь обновляет его оценку.
          await env.DB.prepare("UPDATE movies SET watched=1,watched_at=COALESCE(watched_at,?),watched_by=COALESCE(watched_by,?),resume_position=NULL WHERE id=? AND pair_id=?")
            .bind(stamp, user.tg_id, id, pair.id).run();
        } catch (error) {
          // Второй шаг сорвался — возвращаем прежнюю оценку, чтобы не
          // осталось «просмотрено без голоса»/чужого голоса.
          try {
            if (previousRating) {
              await env.DB.prepare("UPDATE movie_ratings SET rating=?, created_at=?, updated_at=? WHERE movie_id=? AND tg_id=?")
                .bind(previousRating.rating, previousRating.created_at, previousRating.updated_at, id, user.tg_id).run();
            } else {
              await env.DB.prepare("DELETE FROM movie_ratings WHERE movie_id=? AND tg_id=?").bind(id, user.tg_id).run();
            }
          } catch (rollbackError) {
            console.error("[metric] rollback_failed", JSON.stringify({ op: "movie_watched_rating", id, error: String(rollbackError?.message || rollbackError).slice(0, 200) }));
          }
          throw error;
        }
        // Просмотренный фильм выбывает из рандома — «Вам выпало» снимается
        // у обоих участников (отдельная команда).
        await env.DB.prepare("UPDATE pairs SET movie_pick_id=NULL,updated_at=? WHERE id=? AND movie_pick_id=?")
          .bind(stamp, pair.id, id).run();
        return true;
      }
      if (action === "rate") {
        // Кнопка «Оценить» живёт только в «Просмотренных»: оценивать фильм
        // из «Хотим посмотреть» нельзя.
        if (Number(movie.watched) !== 1) throw new HttpError(409, "Сначала отметьте просмотр", "MOVIE_NOT_WATCHED");
        const rating = movieRatingValue(body.rating);
        await env.DB.prepare(`INSERT INTO movie_ratings(movie_id,tg_id,rating,created_at,updated_at) VALUES(?,?,?,?,?)
          ON CONFLICT(movie_id,tg_id) DO UPDATE SET rating=excluded.rating, updated_at=excluded.updated_at`)
          .bind(id, user.tg_id, rating, stamp, stamp).run();
        return true;
      }
      if (action === "resume") {
        // «Остановились»: свободный текст — у фильма время («1:23:45»),
        // у сериала серия и/или момент («2 сезон, 5 серия · 34:12»).
        // null/отсутствие значения — снять отметку.
        const raw = body?.position;
        let position = null;
        if (raw !== null && raw !== undefined) {
          if (typeof raw !== "string") throw new HttpError(400, "Точка просмотра должна быть строкой", "INVALID_POSITION");
          const trimmed = raw.trim();
          // Пустая/пробельная строка — то же снятие отметки, что и null.
          if (trimmed && Array.from(trimmed).length > 120) {
            throw new HttpError(400, "Некорректная отметка времени", "INVALID_POSITION");
          }
          position = trimmed || null;
        }
        await env.DB.prepare("UPDATE movies SET resume_position=? WHERE id=? AND pair_id=?")
          .bind(position, id, pair.id).run();
        return true;
      }
      // Возврат в «Хотим посмотреть» сбрасывает оценки: после повторного
      // просмотра RAofP должен собираться заново, а не показывать старые голоса.
      if (Number(movie.watched) !== 1) throw new HttpError(409, "Запись уже в этом состоянии", "NO_CHANGE");
      const previousRatings = (await env.DB.prepare("SELECT tg_id,rating,created_at,updated_at FROM movie_ratings WHERE movie_id=?")
        .bind(id).all()).results || [];
      await env.DB.prepare("DELETE FROM movie_ratings WHERE movie_id=?").bind(id).run();
      try {
        const updated = await env.DB.prepare("UPDATE movies SET watched=0,watched_at=NULL,watched_by=NULL WHERE id=? AND pair_id=?")
          .bind(id, pair.id).run();
        if (!Number(updated?.meta?.changes || 0)) throw new HttpError(409, "Запись уже в этом состоянии", "NO_CHANGE");
      } catch (error) {
        try {
          for (const r of previousRatings) {
            await env.DB.prepare("INSERT OR REPLACE INTO movie_ratings(movie_id,tg_id,rating,created_at,updated_at) VALUES(?,?,?,?,?)")
              .bind(id, r.tg_id, r.rating, r.created_at, r.updated_at).run();
          }
        } catch (rollbackError) {
          console.error("[metric] rollback_failed", JSON.stringify({ op: "movie_unwatched_ratings", id, error: String(rollbackError?.message || rollbackError).slice(0, 200) }));
        }
        throw error;
      }
      return true;
    },
    async savings() {
      // Пополнение: запись в историю и прирост collected — одна SQL-команда,
      // атомарная через триггеры savings_deposits_*.
      if (action !== "deposit") throw new HttpError(404, "Действие недоступно", "NOT_FOUND");
      validateSchema(body, { amount: { type: "number", required: true, errorCode: "INVALID_AMOUNT" } });
      const amount = moneyAmount(body.amount, "Сумма");
      // BUG-2A-01: заполненную копилку пополнять нельзя — UI скрывает
      // «Пополнить», но прямой запрос без guard'а обходил это и растил
      // collected после достижения цели. UPDATE захватывает только
      // незавершённую копилку; INSERT в историю согласован атомарно с
      // изменением суммы: (SELECT changes())>0 ссылается на результат UPDATE
      // предыдущего оператора того же batch'а (приём completeDaily).
      // Триггеры savings_deposits_guard_insert / savings_deposits_after_insert
      // атомарно проверяют копилку и увеличивают collected одной вставкой.
      let deposited = false;
      try {
        const insertedDeposit = await env.DB.prepare("INSERT INTO savings_deposits(saving_id,tg_id,amount,created_at) VALUES(?,?,?,?)")
          .bind(id, user.tg_id, amount, now()).run();
        deposited = Number(insertedDeposit.meta.changes) > 0;
      } catch (error) {
        if (!String(error?.message || error).includes("SAVING_NOT_DEPOSITABLE")) throw error;
      }
      if (!deposited) {
        // Заполненная и удалённая копилка — разные ошибки: гонка с удалением
        // тоже даёт отказ, отличаем их отдельным SELECT.
        const saving = await env.DB.prepare("SELECT id FROM savings WHERE id=? AND pair_id=?")
          .bind(id, pair.id).first();
        if (saving) throw new HttpError(409, "Копилка уже заполнена — увеличьте цель, чтобы продолжить копить", "SAVING_FULL");
        throw new HttpError(404, "Копилка не найдена", "NOT_FOUND");
      }
      return true;
    }
  };
  if (method === "POST" && action) {
    const handler = ACTION_HANDLERS[type];
    if (!handler) throw new HttpError(404, "Действие недоступно", "NOT_FOUND");
    // Несуществующая строка — 404, а не 409 из UPDATE: иначе перечислением id
    // (404 = «существует, но скрыто», 409 = «не существует») вычислялось бы
    // наличие чужих личных планов и пунктов целей.
    if (type === "tasks" && !taskRow) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
    if (type === "goal_items" && !goalRow) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
    const outcome = await handler();
    if (outcome === true) return true;
    if (!outcome.meta.changes) throw new HttpError(409, "Запись уже в этом состоянии", "NO_CHANGE");
    return true;
  }
  throw new HttpError(405, "Метод не поддерживается", "METHOD_NOT_ALLOWED");
}

function validateSchema(body, schema) {
  if (typeof body !== "object" || body === null) throw new HttpError(400, "Тело запроса должно быть объектом JSON", "INVALID_BODY");
  for (const [key, rule] of Object.entries(schema)) {
    const code = rule.errorCode || "MISSING_FIELD";
    if (rule.required && !(key in body)) throw new HttpError(400, `Отсутствует обязательное поле: ${key}`, code);
    if (key in body && body[key] !== null) {
      const value = body[key];
      if (rule.type === "string" && typeof value !== "string") throw new HttpError(400, `Поле ${key} должно быть строкой`, code);
      if (rule.type === "boolean" && typeof value !== "boolean") throw new HttpError(400, `Поле ${key} должно быть булевым`, code);
      if (rule.type === "number" && typeof value !== "number") throw new HttpError(400, `Поле ${key} должно быть числом`, code);
      if (rule.enum && !rule.enum.includes(value)) throw new HttpError(400, `Недопустимое значение для ${key}`, code);
      // Кодовые точки, а не UTF-16: та же единица, что у textField и
      // бэкенд-валидации бота — эмодзи не должны съедать лимит дважды.
      if (rule.maxLength && Array.from(String(value)).length > rule.maxLength) throw new HttpError(400, `Поле ${key} превышает ${rule.maxLength} символов`, code);
    }
  }
}

function ownerIds(env) {
  const raw = String(env?.OWNER_IDS || "");
  const chunks = raw.split(/[,\s;]+/).map((chunk) => chunk.trim()).filter(Boolean);
  const ids = [];
  for (const chunk of chunks) {
    const parsed = Number(chunk);
    if (Number.isFinite(parsed) && !ids.includes(parsed)) ids.push(parsed);
  }
  return ids;
}


// Продуктовых квот на количество и размер вложений нет: хранение ограничено
// только фактическими возможностями платформы. Чанковые константы ниже —
// транспорт и раскладка BLOB в SQLite, а не лимит файла.
// SDK SQLite rejects a single bound value above 1 MiB. Small photos remain in
// photos.data; larger originals are split into binary rows in photo_data_chunks.
const PHOTO_INLINE_MAX_BYTES = 512 * 1024;
const PHOTO_STORAGE_CHUNK_BYTES = 512 * 1024;
// The Mini App fetches several ranges in parallel and verifies the assembled
// file's SHA-256. 512 KiB keeps each JSON response well below the bridge limit
// while reducing round-trips fourfold.
const PHOTO_DOWNLOAD_CHUNK_BYTES = 512 * 1024;
// Единый allowlist форматов для фото-полей (kind=photo). Сервер — источник
// истины: проверяются MIME, расширение и сигнатура содержимого.
const PHOTO_TYPES = {
  "image/jpeg": { ext: ["jpg", "jpeg"], canonical: "jpg" },
  "image/png": { ext: ["png"], canonical: "png" },
  "image/webp": { ext: ["webp"], canonical: "webp" },
  "image/gif": { ext: ["gif"], canonical: "gif" },
  "image/heic": { ext: ["heic", "heif"], canonical: "heic" },
  "image/heif": { ext: ["heic", "heif"], canonical: "heif" },
};

function bytesStartWith(bytes, signature, offset = 0) {
  if (bytes.length < offset + signature.length) return false;
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[offset + i] !== signature[i]) return false;
  }
  return true;
}

function bytesText(bytes, start, length) {
  let out = "";
  for (let i = start; i < start + length && i < bytes.length; i += 1) out += String.fromCharCode(bytes[i]);
  return out;
}

function detectPhotoType(bytes) {
  if (bytesStartWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (bytesStartWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (bytesStartWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || bytesStartWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return "image/gif";
  if (bytesStartWith(bytes, [0x52, 0x49, 0x46, 0x46]) && bytesText(bytes, 8, 4) === "WEBP") return "image/webp";
  if (bytesText(bytes, 4, 4) === "ftyp") {
    const brand = bytesText(bytes, 8, 4);
    if (["heic", "heix", "hevc", "hevx"].includes(brand)) return "image/heic";
    if (["heif", "mif1", "msf1"].includes(brand)) return "image/heif";
  }
  return null;
}

function decodeBase64(value) {
  const text = String(value ?? "");
  if (!text) throw new HttpError(400, "Файл пустой", "PHOTO_EMPTY");
  try {
    return decodeBase64Bytes(text);
  } catch (error) {
    const wrapped = new HttpError(400, "Повреждённые данные файла", "INVALID_PHOTO_DATA");
    wrapped.cause = error;
    wrapped.detail = `Base64DecodeError: ${String(error?.message || error)}`;
    throw wrapped;
  }
}

function bytesToBase64(bytes) {
  return encodeBase64Bytes(bytes);
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

// P1.1: потоковый SHA-256 для finish без сборки всего файла в памяти.
function createSha256() {
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const block = new Uint8Array(64);
  let blockLen = 0;
  let total = 0;
  const rotr = (value, shift) => (value >>> shift) | (value << (32 - shift));
  const process = (data, offset) => {
    for (let i = 0; i < 16; i += 1) {
      w[i] = ((data[offset + i * 4] << 24) | (data[offset + i * 4 + 1] << 16) | (data[offset + i * 4 + 2] << 8) | data[offset + i * 4 + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
  };
  return {
    update(input) {
      const data = input instanceof Uint8Array ? input : new Uint8Array(input || []);
      total += data.length;
      let offset = 0;
      if (blockLen) {
        const take = Math.min(64 - blockLen, data.length);
        block.set(data.subarray(0, take), blockLen);
        blockLen += take;
        offset += take;
        if (blockLen === 64) { process(block, 0); blockLen = 0; }
      }
      while (offset + 64 <= data.length) { process(data, offset); offset += 64; }
      if (offset < data.length) { block.set(data.subarray(offset), 0); blockLen = data.length - offset; }
    },
    digestHex() {
      const pad = new Uint8Array(blockLen < 56 ? 64 : 128);
      pad.set(block.subarray(0, blockLen), 0);
      pad[blockLen] = 0x80;
      const view = new DataView(pad.buffer);
      view.setUint32(pad.length - 8, Math.floor(total / 0x20000000) >>> 0);
      view.setUint32(pad.length - 4, (total * 8) >>> 0);
      for (let offset = 0; offset < pad.length; offset += 64) process(pad, offset);
      return [...h].map((part) => part.toString(16).padStart(8, "0")).join("");
    },
  };
}

function photoFilename(value) {
  const raw = String(value || "").replace(/[\u0000-\u001f\u007f]/g, "").split(/[\\/]/).pop().trim();
  if (!raw) throw new HttpError(400, "Укажите имя файла", "PHOTO_NAME_REQUIRED");
  if (raw.length > 255) throw new HttpError(400, "Имя файла слишком длинное", "PHOTO_NAME_TOO_LONG");
  return raw;
}

function photoExtension(filename) {
  const index = filename.lastIndexOf(".");
  return index > 0 ? filename.slice(index + 1).toLowerCase() : "";
}

async function photoRecord(env, id) {
  try {
    return await env.DB.prepare("SELECT id,pair_id,owner_id,entity_type,entity_id,filename,extension,mime_type,size,sha256,created_at FROM photos WHERE id=?")
      .bind(id).first();
  } catch (error) {
    if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
    throw error;
  }
}

async function photoReadRange(env, photo, offset, length) {
  const total = Number(photo.size);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0) {
    throw new HttpError(400, "Некорректный диапазон фотографии", "PHOTO_RANGE_INVALID");
  }
  if (length > PHOTO_DOWNLOAD_CHUNK_BYTES) {
    throw new HttpError(400, "Слишком большая часть фотографии", "PHOTO_RANGE_TOO_LARGE");
  }
  if (offset >= total) throw new HttpError(400, "Запрошенный диапазон вне файла", "PHOTO_RANGE_OUT_OF_BOUNDS");
  const end = Math.min(total, offset + length);
  const wanted = end - offset;

  let metaRows;
  try {
    const result = await env.DB.prepare("SELECT chunk_index,size FROM photo_data_chunks WHERE photo_id=? ORDER BY chunk_index").bind(photo.id).all();
    metaRows = result.results || [];
  } catch (error) {
    if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
    throw error;
  }

  if (!metaRows.length) {
    let inlineRow;
    try {
      inlineRow = await env.DB.prepare("SELECT data FROM photos WHERE id=?").bind(photo.id).first();
    } catch (error) {
      if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
      throw error;
    }
    const inline = inlineRow?.data instanceof Uint8Array ? inlineRow.data : new Uint8Array(inlineRow?.data || []);
    if (inline.length !== total) throw new HttpError(500, "Фотография повреждена", "PHOTO_STORAGE_CORRUPTED");
    return inline.slice(offset, end);
  }

  let totalFromChunks = 0;
  const ranges = [];
  for (let index = 0; index < metaRows.length; index += 1) {
    const row = metaRows[index];
    if (Number(row.chunk_index) !== index) throw new HttpError(500, "Фотография повреждена", "PHOTO_STORAGE_CORRUPTED");
    const size = Number(row.size);
    if (!Number.isSafeInteger(size) || size <= 0) throw new HttpError(500, "Фотография повреждена", "PHOTO_STORAGE_CORRUPTED");
    ranges.push({ chunkIndex: index, start: totalFromChunks, end: totalFromChunks + size });
    totalFromChunks += size;
  }
  if (totalFromChunks !== total) throw new HttpError(500, "Фотография повреждена", "PHOTO_STORAGE_CORRUPTED");

  const bytes = new Uint8Array(wanted);
  let out = 0;
  for (const range of ranges) {
    if (range.end <= offset || range.start >= end) continue;
    let row;
    try {
      row = await env.DB.prepare("SELECT size,data FROM photo_data_chunks WHERE photo_id=? AND chunk_index=?").bind(photo.id, range.chunkIndex).first();
    } catch (error) {
      if (isMissingPhotoSchemaError(error)) throw photoSchemaPendingError();
      throw error;
    }
    if (!row) throw new HttpError(500, "Фотография повреждена", "PHOTO_STORAGE_CORRUPTED");
    const expectedSize = range.end - range.start;
    const data = row.data instanceof Uint8Array ? row.data : new Uint8Array(row.data || []);
    if (Number(row.size) !== expectedSize || data.length !== expectedSize) {
      throw new HttpError(500, "Фотография повреждена", "PHOTO_STORAGE_CORRUPTED");
    }
    const from = Math.max(offset, range.start) - range.start;
    const take = Math.min(end, range.end) - Math.max(offset, range.start);
    bytes.set(data.subarray(from, from + take), out);
    out += take;
  }
  if (out !== wanted) throw new HttpError(500, "Фотография повреждена", "PHOTO_STORAGE_CORRUPTED");
  return bytes;
}

async function photoCanRead(env, user, photo) {
  const pair = await membership(env, user.tg_id);
  // PD-PHOTOS-001: доступ только участникам пары, которой принадлежит фото.
  // Владелец, вышедший из пары, к её файлам больше не допускается.
  const samePair = pair && Number(photo.pair_id) === Number(pair.id);
  if (!samePair) {
    throw new HttpError(404, "Фотография не найдена", "PHOTO_NOT_FOUND");
  }
  if (String(photo.entity_type || "") === "wish") {
    const wish = await env.DB.prepare("SELECT id FROM wishes WHERE id=? AND pair_id=? AND (is_private=0 OR owner_id=?)")
      .bind(Number(photo.entity_id), pair.id, user.tg_id).first();
    if (!wish) throw new HttpError(404, "Фотография не найдена", "PHOTO_NOT_FOUND");
  }
  return pair;
}

async function photoDeleteById(env, photoId) {
  await env.DB.prepare("DELETE FROM photo_data_chunks WHERE photo_id=?").bind(photoId).run();
  await env.DB.prepare("DELETE FROM photos WHERE id=?").bind(photoId).run();
}

async function api(request, env, url, ctx = null) {
  if (!env.DB) throw new HttpError(503, "База данных ещё не подключена", "DB_UNAVAILABLE");
  const initData = request.headers.get("x-telegram-init-data");
  const tgUser = request.tgUser || await telegramUser(initData, env.BOT_TOKEN);
  if (!tgUser) throw new HttpError(401, "Сессия Telegram истекла. Откройте приложение заново.", "AUTH_EXPIRED");
  // Схема поднимается только после проверки подписи initData: ensureSchema
  // выполняет DDL, и вызов до авторизации позволял любому анонимному запросу
  // запускать миграцию на «холодном» изоляте. rateLimit ниже сам создаёт
  // минимальную таблицу rate_limits, поэтому защита от перебора не страдает.
  await ensureSchemaOnce(env);
  const timezone = validTimeZone(request.headers.get("x-timezone"));
  // Лимит проверяем ДО записи пользователя: иначе флуд всё равно создаёт
  // строки в users, а rate limit срабатывает только после (репорт 2026-10-29).
  const ownerIdList = ownerIds(env);
  // PRIVATE_BOT — несекретный runtime-флаг: без него пустой OWNER_IDS
  // по-прежнему открывает бот (локальная разработка); с ним — fail closed.
  if (String(env?.PRIVATE_BOT || "") === "true" && !ownerIdList.length) {
    throw new HttpError(503, "Приватный бот настроен без OWNER_IDS — задайте переменную окружения", "PRIVATE_BOT_MISCONFIGURED");
  }
  const isBotOwner = ownerIdList.includes(tgUser.id);
  const knownUser = ownerIdList.length
    ? await env.DB.prepare("SELECT tg_id FROM users WHERE tg_id=?").bind(tgUser.id).first()
    : null;
  // Приватный бот: без OWNER_IDS работает открыто; иначе — только владелец и
  // уже зарегистрированные (по приглашению) люди. Незарегистрированному доступ
  // запрещён ДО создания строки в users.
  if (ownerIdList.length && !isBotOwner && !knownUser) {
    throw new HttpError(403, "Это приватный бот: доступ по приглашению. Откройте ссылку-приглашение от владельца.", "PRIVATE_BOT");
  }
  // Чанки фото/вложений — многократные запросы одного действия: отдельный
  // bucket с более мягким окном, чтобы большая загрузка не выбивала общий
  // лимит и не получала 429 на последних частях.
  const bulkUploadPath = /^\/api\/(?:photos|attachments)\/upload\//.test(url.pathname);
  if (bulkUploadPath) await rateLimit(env, `photo:${tgUser.id}`, 1200, 60);
  else await rateLimit(env, `u:${tgUser.id}`, 240, 60);
  const user = await ensureUser(env, tgUser, timezone);

  if (["POST", "PATCH", "DELETE"].includes(request.method)) {
    const maintenanceStmt = env.DB.prepare("SELECT value FROM app_meta WHERE key='maintenance_triggers'");
    const maintenance = typeof maintenanceStmt?.first === "function" ? await maintenanceStmt.first() : null;
    if (maintenance?.value === "1") {
      throw new HttpError(503, "Идёт обновление правил базы данных. Попробуйте через минуту.", "TRIGGER_MAINTENANCE");
    }
  }
  if (request.method === "GET" && url.pathname === "/api/tags" && typeof listVisibleTags === "function") {
    const pair = await membership(env, user.tg_id);
    if (!pair) return json({ tags: [] });
    return json({ tags: typeof listVisibleTags === "function" ? await listVisibleTags(env, user, pair) : [] });
  }
  if (request.method === "GET" && url.pathname === "/api/search" && typeof searchMemories === "function") {
    await rateLimit(env, `search:${user.tg_id}`, 60, 60);
    return json(await searchMemories(env, user, url.searchParams));
  }
  if (request.method === "GET" && url.pathname === "/api/state") {
    const t0 = Date.now();
    const result = await state(env, user.tg_id);
    // Один фильм за открытие: старые строки дозаполняются, а TMDB-оценки
    // перепроверяются — вдруг IMDb уже поставил свою. OMDb/TMDB отвечают до
    // 8 секунд на источник, поэтому в ответ не ждём: на Telegram Serverless
    // у endpoint нет waitUntil, и «фоновый» промис мог не дожить до конца.
    // Платформенная очередь задач (tasks/refreshMovieRatings) гарантирует
    // выполнение после ответа; без очереди (тесты, локальный стенд) остаётся
    // прежний фоновый запуск.
    const pairId = Number(result?.pair?.id || 0);
    if (pairId && movieRatingRefreshCandidates(result.movies).length) {
      let queued = false;
      if (typeof sdkTasks !== "undefined") {
        try {
          await sdkTasks.enqueue("refreshMovieRatings", { pairId });
          queued = true;
        } catch (error) {
          console.error("movie rating task enqueue failed", error);
        }
      }
      if (!queued) {
        const refresh = refreshMovieRatings(env, result.movies)
          .catch((error) => console.error("movie rating refresh failed", error));
        if (ctx) ctx.waitUntil(refresh);
      }
    }
    console.log(`[metric] api_state_ms=${Date.now() - t0}`);
    return json(result);
  }

  const body = ["POST", "PATCH"].includes(request.method)
    ? await readJson(request, url.pathname === "/api/photos" ? 24 * 1024 * 1024 : 2_000_000)
    : {};
  const photoChunkMatch = url.pathname.match(/^\/api\/photos\/(\d+)\/chunk$/);
  if (photoChunkMatch) {
    if (request.method !== "GET") throw new HttpError(405, "Метод не поддерживается", "METHOD_NOT_ALLOWED");
    const requestId = photoRequestIdFor(request);
    const photoId = Number(photoChunkMatch[1]);
    const startMs = Date.now();
    try {
      const photo = await photoRecord(env, photoId);
      if (!photo) throw new HttpError(404, "Фотография не найдена", "PHOTO_NOT_FOUND");
      await photoCanRead(env, user, photo);
      const offsetRaw = url.searchParams.get("offset");
      const lengthRaw = url.searchParams.get("length");
      const offset = offsetRaw === null || offsetRaw === "" ? 0 : Number(offsetRaw);
      const length = lengthRaw === null || lengthRaw === "" ? PHOTO_DOWNLOAD_CHUNK_BYTES : Number(lengthRaw);
      photoLog(requestId, "photo_chunk_read_started", { photoId, offset, length });
      const bytes = await photoReadRange(env, photo, offset, length);
      const base64 = bytesToBase64(bytes);
      const elapsedMs = Date.now() - startMs;
      photoLog(requestId, "photo_chunk_read_completed", { photoId, offset, bytes: bytes.length, elapsedMs });
      photoLog(requestId, "photo_chunk_response", { photoId, offset, bytes: bytes.length, base64Length: base64.length, elapsedMs });
      return json({
        id: Number(photo.id),
        offset,
        length: bytes.length,
        total_size: Number(photo.size),
        data_base64: base64,
      });
    } catch (error) {
      photoLogFailure(requestId, "photo_download_failed", error, { photoId, elapsedMs: Date.now() - startMs });
      throw error;
    }
  }
  const photoMatch = url.pathname.match(/^\/api\/photos\/(\d+)$/);
  if (photoMatch) {
    const photoId = Number(photoMatch[1]);
    const pair = await membership(env, user.tg_id);
    if (request.method === "GET") {
      const requestId = photoRequestIdFor(request);
      const startMs = Date.now();
      try {
        const photo = await photoRecord(env, photoId);
        if (!photo) throw new HttpError(404, "Фотография не найдена", "PHOTO_NOT_FOUND");
        await photoCanRead(env, user, photo);
        photoLog(requestId, "photo_read_started", { photoId });
        const size = Number(photo.size);
        const metadata = {
          id: Number(photo.id),
          entity_type: photo.entity_type,
          entity_id: Number(photo.entity_id),
          filename: photo.filename,
          extension: photo.extension,
          mime_type: photo.mime_type,
          size,
          sha256: photo.sha256,
          created_at: Number(photo.created_at),
          chunk_size: PHOTO_DOWNLOAD_CHUNK_BYTES,
          total_chunks: Math.ceil(size / PHOTO_DOWNLOAD_CHUNK_BYTES),
        };
        photoLog(requestId, "photo_metadata_returned", { photoId, size, totalChunks: metadata.total_chunks, elapsedMs: Date.now() - startMs });
        return json(metadata);
      } catch (error) {
        photoLogFailure(requestId, "photo_download_failed", error, { photoId, elapsedMs: Date.now() - startMs });
        throw error;
      }
    }
    if (request.method === "DELETE") {
      const photo = await photoRecord(env, photoId);
      if (!photo) {
        // Deleting an already removed photo is idempotent: the client reconciles
        // the parent entity from fresh state instead of blocking its save.
        if (!pair) throw new HttpError(404, "Фотография не найдена", "PHOTO_NOT_FOUND");
        return json(await state(env, user.tg_id));
      }
      // Удалять можно только фото текущей пары: после выхода из прежней
      // пары её файлы недоступны (и id не должен попадать в чужое пространство).
      if (!pair || Number(pair.id) !== Number(photo.pair_id)) {
        throw new HttpError(404, "Фотография не найдена", "PHOTO_NOT_FOUND");
      }
      const memoryDeleteByPartner = photo.entity_type === "memory";
      if (Number(photo.owner_id) !== Number(user.tg_id) && !memoryDeleteByPartner) {
        throw new HttpError(404, "Фотография не найдена", "PHOTO_NOT_FOUND");
      }
      if (String(photo.entity_type || "") === "memory") {
        const memory = await env.DB.prepare("SELECT id,photo_id FROM memories WHERE id=? AND pair_id=?").bind(Number(photo.entity_id), pair.id).first();
        await photoDeleteById(env, photoId);
        if (memory && Number(memory.photo_id) === photoId) {
          const remaining = await env.DB.prepare("SELECT id FROM photos WHERE entity_type='memory' AND entity_id=? ORDER BY created_at ASC, id ASC")
            .bind(Number(photo.entity_id)).all();
          const next = (remaining.results || [])[0];
          await env.DB.prepare("UPDATE memories SET photo_id=? WHERE id=? AND pair_id=?").bind(next?.id || null, memory.id, pair.id).run();
        }
      } else {
        await env.DB.prepare("UPDATE wishes SET photo_id=NULL WHERE photo_id=?").bind(photoId).run();
        await photoDeleteById(env, photoId);
      }
      return json(await state(env, user.tg_id));
    }
    throw new HttpError(405, "Метод не поддерживается", "METHOD_NOT_ALLOWED");
  }
  if (request.method === "POST" && url.pathname === "/api/photos/upload/init") {
    const requestId = photoRequestIdFor(request);
    try { return await photoUploadInit(env, user, body, requestId); }
    catch (error) { photoLogFailure(requestId, "photo_upload_init_failed", error, { entity_id: body?.entity_id, size: body?.size }); throw error; }
  }
  if (request.method === "POST" && url.pathname === "/api/photos/upload/chunk") {
    const requestId = photoRequestIdFor(request);
    try { return await photoUploadChunk(env, user, body, requestId); }
    catch (error) { photoLogFailure(requestId, "photo_upload_chunk_failed", error, { uploadId: body?.upload_id, index: body?.index, size: String(body?.data_base64 || "").length }); throw error; }
  }
  if (request.method === "POST" && url.pathname === "/api/photos/upload/finish") {
    const requestId = photoRequestIdFor(request);
    try { return await photoUploadFinish(env, user, body, requestId); }
    catch (error) { photoLogFailure(requestId, "photo_upload_finish_failed", error, { uploadId: body?.upload_id }); throw error; }
  }
  if (request.method === "POST" && url.pathname === "/api/photos/upload/cancel") {
    const requestId = photoRequestIdFor(request);
    try { return await photoUploadCancel(env, user, body, requestId); }
    catch (error) { photoLogFailure(requestId, "photo_upload_cancel_failed", error, { uploadId: body?.upload_id }); throw error; }
  }
  if (request.method === "POST" && url.pathname === "/api/photos") {
    const requestId = photoRequestIdFor(request);
    const pair = await membership(env, user.tg_id);
    if (!pair) throw new HttpError(400, "Фотографии живут в пространстве пары — сначала добавьте партнёра", "NO_PAIR");
    validateSchema(body, {
      entity_type: { type: "string" },
      entity_id: { type: "number", required: true },
      filename: { type: "string", required: true },
      mime_type: { type: "string", required: true },
      data_base64: { type: "string", required: true },
      operation_id: { type: "string" },
    });
    const entityType = body.entity_type === undefined ? "memory" : String(body.entity_type);
    const entityId = Number(body.entity_id);
    const { row: memory } = await photoTargetRow(env, pair, entityType, entityId);
    if (!memory) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
    if (entityType === "wish" && Number(memory.owner_id) !== Number(user.tg_id)) {
      throw new HttpError(403, "Желание принадлежит партнёру", "WISH_NOT_OWNER");
    }
    const filename = photoFilename(body.filename);
    const declaredMime = String(body.mime_type || "").toLowerCase();
    if (!PHOTO_TYPES[declaredMime]) throw new HttpError(415, "Этот формат изображения не поддерживается", "PHOTO_TYPE_UNSUPPORTED");
    const extension = photoExtension(filename);
    photoLog(requestId, "photo_decode_started", { base64Length: String(body.data_base64 || "").length, filenameLength: filename.length });
    let bytes;
    try {
      bytes = decodeBase64(body.data_base64);
    } catch (error) {
      photoLogFailure(requestId, "photo_decode_failed", error, {});
      throw error;
    }
    photoLog(requestId, "photo_decode_completed", { size: bytes.length });
    const saved = await savePhotoForMemory(env, user, pair, {
      entityType,
      entityId,
      filename,
      declaredMime,
      extension,
      expectedSha256: null,
      operationId: body.operation_id ? String(body.operation_id) : "",
    }, bytes, requestId);
    const stateResult = await state(env, user.tg_id);
    photoLog(requestId, "state_completed", { photo_id: saved.photoId });
    return json({ ...stateResult, photo: saved.photo });
  }
  const memoryAttachmentsMatch = url.pathname.match(/^\/api\/memories\/(\d+)\/attachments$/);
  if (memoryAttachmentsMatch && request.method === "GET") {
    return await memoryAttachmentsManifest(env, user, Number(memoryAttachmentsMatch[1]), url.searchParams.get("cursor"), url.searchParams.get("limit"));
  }
  if (request.method === "POST" && url.pathname === "/api/attachments/upload/init") {
    return await attachmentUploadInit(env, user, body, photoRequestIdFor(request));
  }
  if (request.method === "POST" && url.pathname === "/api/attachments/upload/chunk") {
    return await attachmentUploadChunk(env, user, body, photoRequestIdFor(request));
  }
  if (request.method === "POST" && url.pathname === "/api/attachments/upload/finish") {
    return await attachmentUploadFinish(env, user, body, photoRequestIdFor(request));
  }
  if (request.method === "POST" && url.pathname === "/api/attachments/upload/cancel") {
    return await attachmentUploadCancel(env, user, body);
  }
  const attachmentIdMatch = url.pathname.match(/^\/api\/attachments\/(\d+)(\/chunk)?$/);
  if (attachmentIdMatch) {
    const attachmentId = Number(attachmentIdMatch[1]);
    if (request.method === "DELETE" && !attachmentIdMatch[2]) {
      const pair = await membership(env, user.tg_id);
      const row = await env.DB.prepare("SELECT id,pair_id FROM memory_attachments WHERE id=?").bind(attachmentId).first();
      if (!pair || !row || Number(row.pair_id) !== Number(pair.id)) throw new HttpError(404, "Вложение не найдено", "ATTACHMENT_NOT_FOUND");
      await env.DB.prepare("DELETE FROM memory_attachment_chunks WHERE attachment_id=?").bind(attachmentId).run();
      await env.DB.prepare("DELETE FROM memory_attachments WHERE id=?").bind(attachmentId).run();
      return json({ ok: true, deleted: attachmentId });
    }
    if (attachmentIdMatch[2]) {
      if (request.method !== "GET") throw new HttpError(405, "Метод не поддерживается", "METHOD_NOT_ALLOWED");
      const offset = Number(url.searchParams.get("offset"));
      const length = Number(url.searchParams.get("length"));
      const result = await attachmentRead(env, user, attachmentId, offset, length);
      const bytes = result.data;
      return json({ offset, length: bytes.length, data_base64: bytesToBase64(bytes) });
    }
    if (request.method === "GET") {
      return json((await attachmentRead(env, user, attachmentId, null, null)).meta);
    }
    throw new HttpError(405, "Метод не поддерживается", "METHOD_NOT_ALLOWED");
  }
  if (request.method === "POST" && url.pathname === "/api/pair/create") {
    await createPair(env, user);
    return json(await state(env, user.tg_id));
  }
  if (request.method === "POST" && url.pathname === "/api/pair/join") {
    validateSchema(body, { code: { type: "string", required: true } });
    await joinPair(env, user, body.code, url, ctx);
    return json(await state(env, user.tg_id));
  }
  // Контакты: телефонная книга пары. Списки обоих партнёров читаются,
  // редактировать можно только свой (owner_id = сессия). Одинаковые имена:
  // оба контакта без комментария запрещены (409 NAME_TAKEN), иначе —
  // предупреждение решает клиент, сервер пропускает.
  if (url.pathname.startsWith("/api/contacts")) {
    const stamp = now();
    const pair = await membership(env, user.tg_id);
    if (!pair || !pair.user_b) throw new HttpError(400, "Контакты живут в пространстве пары — сначала добавьте партнёра", "NO_PAIR");
    if (request.method === "GET" && url.pathname === "/api/contacts") {
      return json(await contactsState(env, user.tg_id));
    }
    if (request.method === "POST" && url.pathname === "/api/contacts") {
      const name = String(body.name || "").trim().slice(0, 120);
      if (!name) throw new HttpError(400, "Укажите имя", "INVALID_NAME");
      const surname = body.surname ? String(body.surname).trim().slice(0, 120) : null;
      const comment = body.comment ? String(body.comment).trim().slice(0, 500) : null;
      const phones = contactPhonesFromInput(body.phones);
      if (!phones.length) throw new HttpError(400, "Введите хотя бы один номер", "INVALID_PHONES");
      const id = body.id ? Number(body.id) : null;
      // Конфликт имён — только внутри своего списка, точное совпадение без учёта регистра.
      const existing = (await env.DB.prepare("SELECT id, name, comment FROM contacts WHERE pair_id=? AND owner_id=?")
        .bind(pair.id, user.tg_id).all()).results || [];
      const conflict = existing.find(c => c.id !== id && contactNameConflict({ name, comment }, c));
      if (conflict) {
        throw new HttpError(409, "Имя занято. Укажите наводящую информацию в комментарии или измените имя", "NAME_TAKEN");
      }
      await contactWriteRetry(async () => {
        if (id) {
          // Замена без транзакции: прежние поля и номера сохраняются снимком
          // и восстанавливаются при сбое (см. ниже).
          // Без транзакций: сначала проверяем владение, затем UPDATE полей и
          // замена номеров; при сбое возвращаем прежние поля и телефоны.
          const previous = await env.DB.prepare("SELECT name, surname, comment, updated_at FROM contacts WHERE id=? AND pair_id=? AND owner_id=?")
            .bind(id, pair.id, user.tg_id).first();
          if (!previous) throw new HttpError(404, "Контакт не найден", "NOT_FOUND");
          const previousPhones = (await env.DB.prepare("SELECT phone, sort, created_at FROM contact_phones WHERE contact_id=? ORDER BY sort ASC")
            .bind(id).all()).results || [];
          const updated = await env.DB.prepare("UPDATE contacts SET name=?, surname=?, comment=?, updated_at=? WHERE id=? AND pair_id=? AND owner_id=?")
            .bind(name, surname, comment, stamp, id, pair.id, user.tg_id).run();
          if (!Number(updated.meta.changes)) throw new HttpError(404, "Контакт не найден", "NOT_FOUND");
          try {
            await env.DB.prepare("DELETE FROM contact_phones WHERE contact_id=?").bind(id).run();
            for (let sort = 0; sort < phones.length; sort += 1) {
              await env.DB.prepare("INSERT INTO contact_phones(contact_id, phone, sort, created_at) VALUES(?,?,?,?)")
                .bind(id, phones[sort], sort, stamp).run();
            }
          } catch (error) {
            try {
              await env.DB.prepare("UPDATE contacts SET name=?, surname=?, comment=?, updated_at=? WHERE id=? AND pair_id=? AND owner_id=?")
                .bind(previous.name, previous.surname, previous.comment, previous.updated_at, id, pair.id, user.tg_id).run();
              await env.DB.prepare("DELETE FROM contact_phones WHERE contact_id=?").bind(id).run();
              for (const phone of previousPhones) {
                await env.DB.prepare("INSERT INTO contact_phones(contact_id, phone, sort, created_at) VALUES(?,?,?,?)")
                  .bind(id, phone.phone, phone.sort, phone.created_at).run();
              }
            } catch (rollbackError) {
              console.error("[metric] rollback_failed", JSON.stringify({ op: "contact_phones_update", id, error: String(rollbackError?.message || rollbackError).slice(0, 200) }));
            }
            throw error;
          }
        } else {
          // Создание последовательное: родитель, затем номера; при сбое
          // созданные строки удаляются. id — случайный в пределах 2^40,
          // коллизия почти исключена, а на повторе id генерируется заново.
          const newId = contactNewId();
          await env.DB.prepare("INSERT INTO contacts(id, pair_id, owner_id, name, surname, comment, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)")
            .bind(newId, pair.id, user.tg_id, name, surname, comment, stamp, stamp).run();
          try {
            for (let sort = 0; sort < phones.length; sort += 1) {
              await env.DB.prepare("INSERT INTO contact_phones(contact_id, phone, sort, created_at) VALUES(?,?,?,?)")
                .bind(newId, phones[sort], sort, stamp).run();
            }
          } catch (error) {
            try {
              await env.DB.prepare("DELETE FROM contact_phones WHERE contact_id=?").bind(newId).run();
              await env.DB.prepare("DELETE FROM contacts WHERE id=? AND pair_id=? AND owner_id=?").bind(newId, pair.id, user.tg_id).run();
            } catch (rollbackError) {
              console.error("[metric] rollback_failed", JSON.stringify({ op: "contact_create", id: newId, error: String(rollbackError?.message || rollbackError).slice(0, 200) }));
            }
            throw error;
          }
        }
      });
      return json(await contactsState(env, user.tg_id));
    }
    if (request.method === "POST" && url.pathname === "/api/contacts/delete") {
      const id = Number(body.id);
      if (!Number.isInteger(id)) throw new HttpError(400, "Проверьте контакт", "INVALID_ID");
      // Удаление последовательное: сначала сам контакт (его отсутствие даёт
      // 404), затем номера; при сбое повтор безопасен.
      const removedContact = await contactWriteRetry(async () => {
        const removed = await env.DB.prepare("DELETE FROM contacts WHERE id=? AND pair_id=? AND owner_id=?")
          .bind(id, pair.id, user.tg_id).run();
        if (!Number(removed.meta.changes)) return false;
        await env.DB.prepare("DELETE FROM contact_phones WHERE contact_id=?").bind(id).run();
        return true;
      });
      if (!removedContact) throw new HttpError(404, "Контакт не найден", "NOT_FOUND");
      return json(await contactsState(env, user.tg_id));
    }
    throw new HttpError(404, "Такого раздела контактов нет", "NOT_FOUND");
  }
  // Персональные документы: шифруются тем же DEK личного vault; сервер
  // хранит ciphertext полей и type_key для навигации, без PII в открытом виде.
  if (url.pathname.startsWith("/api/documents")) {
    await rateLimit(env, `documents:${user.tg_id}`, 120, 60);
    const vault = await env.DB.prepare("SELECT id FROM password_vaults WHERE tg_id=?").bind(user.tg_id).first();
    if (!vault) throw new HttpError(404, "Сначала создайте хранилище паролей — оно защищает и документы.", "VAULT_NOT_FOUND");
    const docB64Regex = /^[A-Za-z0-9+/]+={0,2}$/;
    const docB64Len = (value) => { try { return base64DecodeBytes(value).length; } catch { return -1; } };
    const docB64Valid = (value, min, max) => typeof value === "string" && docB64Regex.test(value) && value.length % 4 === 0 && docB64Len(value) >= min && docB64Len(value) <= max;
    const docReject = (payload, allowed) => {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new HttpError(400, "Не удалось прочитать данные документа. Попробуйте ещё раз.", "INVALID_DOCUMENT_BODY");
      for (const key of Object.keys(payload)) if (!allowed.includes(key)) throw new HttpError(400, "В запросе есть недопустимое поле. Обновите приложение.", "DOCUMENT_INVALID_FIELD");
    };
    const typeKeyValid = (value) => typeof value === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(value);
    const docOut = (row) => ({ id: row.id, type_key: row.type_key, ciphertext: row.ciphertext, iv: row.iv, format_version: Number(row.format_version), created_at: Number(row.created_at), updated_at: Number(row.updated_at) });
    const stamp = now();
    if (request.method === "GET" && url.pathname === "/api/documents") {
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit")) || 50));
      const before = String(url.searchParams.get("cursor") || "").trim();
      const rows = before
        ? (await env.DB.prepare("SELECT id,type_key,ciphertext,iv,format_version,created_at,updated_at FROM document_entries WHERE tg_id=? AND vault_id=? AND id<? ORDER BY id DESC LIMIT ?").bind(user.tg_id, vault.id, before, limit + 1).all()).results || []
        : (await env.DB.prepare("SELECT id,type_key,ciphertext,iv,format_version,created_at,updated_at FROM document_entries WHERE tg_id=? AND vault_id=? ORDER BY id DESC LIMIT ?").bind(user.tg_id, vault.id, limit + 1).all()).results || [];
      const hasMore = rows.length > limit;
      const items = rows.slice(0, limit).map(docOut);
      return json({ items, next_cursor: hasMore && items.length ? items[items.length - 1].id : null, has_more: hasMore });
    }
    if (request.method === "POST" && url.pathname === "/api/documents") {
      docReject(body, ["id", "type_key", "ciphertext", "iv", "format_version"]);
      if (!typeKeyValid(body.type_key)) throw new HttpError(400, "Неизвестный тип документа.", "INVALID_DOCUMENT_TYPE");
      if (!docB64Valid(body.ciphertext, 16, 128 * 1024)) throw new HttpError(400, "Не удалось сохранить документ: данные повреждены.", "INVALID_CIPHERTEXT");
      if (!docB64Valid(body.iv, 12, 24)) throw new HttpError(400, "Не удалось надёжно зашифровать документ.", "INVALID_IV");
      const formatVersion = Number(body.format_version || 1);
      if (!Number.isInteger(formatVersion) || formatVersion < 1 || formatVersion > 10) throw new HttpError(400, "Приложение устарело. Обновите Mini App.", "INVALID_FORMAT");
      const requestedId = body.id ? String(body.id) : "";
      if (requestedId && !/^d_[A-Za-z0-9-]{8,64}$/.test(requestedId)) throw new HttpError(400, "Не удалось определить документ. Закройте окно и попробуйте снова.", "INVALID_ID");
      const id = requestedId || ("d_" + crypto.randomUUID());
      await env.DB.prepare("INSERT INTO document_entries(id,vault_id,tg_id,type_key,ciphertext,iv,format_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)")
        .bind(id, vault.id, user.tg_id, body.type_key, body.ciphertext, body.iv, formatVersion, stamp, stamp).run();
      return json({ item: docOut({ id, type_key: body.type_key, ciphertext: body.ciphertext, iv: body.iv, format_version: formatVersion, created_at: stamp, updated_at: stamp }) });
    }
    const docMatch = url.pathname.match(/^\/api\/documents\/([A-Za-z0-9_:-]+)$/);
    if (docMatch && request.method === "PATCH") {
      docReject(body, ["type_key", "ciphertext", "iv", "format_version"]);
      if (!typeKeyValid(body.type_key)) throw new HttpError(400, "Неизвестный тип документа.", "INVALID_DOCUMENT_TYPE");
      if (!docB64Valid(body.ciphertext, 16, 128 * 1024)) throw new HttpError(400, "Не удалось сохранить документ: данные повреждены.", "INVALID_CIPHERTEXT");
      if (!docB64Valid(body.iv, 12, 24)) throw new HttpError(400, "Не удалось надёжно зашифровать документ.", "INVALID_IV");
      const formatVersion = Number(body.format_version || 1);
      if (!Number.isInteger(formatVersion) || formatVersion < 1 || formatVersion > 10) throw new HttpError(400, "Приложение устарело. Обновите Mini App.", "INVALID_FORMAT");
      const changed = await env.DB.prepare("UPDATE document_entries SET type_key=?, ciphertext=?, iv=?, format_version=?, updated_at=? WHERE id=? AND vault_id=? AND tg_id=?")
        .bind(body.type_key, body.ciphertext, body.iv, formatVersion, stamp, docMatch[1], vault.id, user.tg_id).run();
      if (!Number(changed.meta.changes)) throw new HttpError(404, "Документ уже удалён или недоступен.", "NOT_FOUND");
      return json({ ok: true });
    }
    if (docMatch && request.method === "DELETE") {
      const removed = await env.DB.prepare("DELETE FROM document_entries WHERE id=? AND vault_id=? AND tg_id=?").bind(docMatch[1], vault.id, user.tg_id).run();
      if (!Number(removed.meta.changes)) throw new HttpError(404, "Документ уже удалён или недоступен.", "NOT_FOUND");
      await env.DB.prepare("DELETE FROM document_attachments WHERE document_id=? AND tg_id=?").bind(docMatch[1], user.tg_id).run();
      return json({ ok: true });
    }
    const docAttMatch = url.pathname.match(/^\/api\/documents\/([A-Za-z0-9_:-]+)\/attachments$/);
    if (docAttMatch && request.method === "GET") {
      const owner = await env.DB.prepare("SELECT id FROM document_entries WHERE id=? AND tg_id=?").bind(docAttMatch[1], user.tg_id).first();
      if (!owner) throw new HttpError(404, "Документ уже удалён или недоступен.", "NOT_FOUND");
      const rows = (await env.DB.prepare("SELECT id,filename,extension,mime_type,size,sha256,created_at FROM document_attachments WHERE document_id=? AND tg_id=? ORDER BY id ASC").bind(docAttMatch[1], user.tg_id).all()).results || [];
      return json({ items: rows.map((row) => ({ id: Number(row.id), filename: row.filename, extension: row.extension, mime_type: row.mime_type, size: Number(row.size), sha256: row.sha256, created_at: Number(row.created_at) })) });
    }
    if (docAttMatch && request.method === "POST") {
      docReject(body, ["filename", "extension", "mime_type", "data"]);
      const allowedExt = ["jpg","jpeg","png","webp","heic","pdf","txt","doc","docx","xls","xlsx"];
      const extension = String(body.extension || "").toLowerCase();
      if (!allowedExt.includes(extension)) throw new HttpError(400, "Этот формат файла не поддерживается. Прикрепите фото, PDF или документ Office.", "INVALID_ATTACHMENT");
      const filename = String(body.filename || "").trim().slice(0, 180) || ("document." + extension);
      if (!docB64Valid(body.data, 1, 8 * 1024 * 1024)) throw new HttpError(400, "Файл слишком большой или повреждён. Для вложений документов используйте файл до 8 МБ.", "INVALID_ATTACHMENT");
      const bytes = base64DecodeBytes(body.data);
      const digest = await createSha256(bytes);
      const inserted = await env.DB.prepare("INSERT INTO document_attachments(document_id,tg_id,filename,extension,mime_type,size,sha256,data,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
        .bind(docAttMatch[1], user.tg_id, filename, extension, String(body.mime_type || "application/octet-stream").slice(0, 120), bytes.length, digest, bytes, stamp).run();
      const id = Number(inserted.meta.last_row_id || 0);
      return json({ item: { id, filename, extension, mime_type: String(body.mime_type || "application/octet-stream"), size: bytes.length, sha256: digest } });
    }
    const attDelMatch = url.pathname.match(/^\/api\/documents\/([A-Za-z0-9_:-]+)\/attachments\/(\d+)$/);
    if (attDelMatch && request.method === "DELETE") {
      const removed = await env.DB.prepare("DELETE FROM document_attachments WHERE id=? AND document_id=? AND tg_id=?").bind(Number(attDelMatch[2]), attDelMatch[1], user.tg_id).run();
      if (!Number(removed.meta.changes)) throw new HttpError(404, "Вложение уже удалено.", "NOT_FOUND");
      return json({ ok: true });
    }
    const attGetMatch = url.pathname.match(/^\/api\/documents\/([A-Za-z0-9_:-]+)\/attachments\/(\d+)\/file$/);
    if (attGetMatch && request.method === "GET") {
      const row = await env.DB.prepare("SELECT filename,extension,mime_type,size,data FROM document_attachments WHERE id=? AND document_id=? AND tg_id=?").bind(Number(attGetMatch[2]), attGetMatch[1], user.tg_id).first();
      if (!row) throw new HttpError(404, "Вложение уже удалено.", "NOT_FOUND");
      return json({ filename: row.filename, extension: row.extension, mime_type: row.mime_type, size: Number(row.size), data: base64EncodeBytes(row.data instanceof Uint8Array ? row.data : new Uint8Array(row.data || [])) });
    }
    throw new HttpError(404, "Такого раздела документов нет.", "NOT_FOUND");
  }
  // Персональное E2E-хранилище паролей: сервер видит только шифротекст и
  // метаданные KDF. Мастер-пароль, DEK, KEK и recovery key сюда не попадают.
  if (url.pathname.startsWith("/api/vault")) {
    await rateLimit(env, `vault:${user.tg_id}`, 120, 60);
    const vault = await env.DB.prepare("SELECT id,tg_id,kdf_algorithm,kdf_parameters,salt,wrapped_dek,wrap_iv,recovery_wrapped_dek,recovery_iv,format_version,created_at,updated_at FROM password_vaults WHERE tg_id=?").bind(user.tg_id).first();
    const vaultMeta = (row) => row ? {
      id: Number(row.id), kdf_algorithm: row.kdf_algorithm,
      kdf_parameters: (() => { try { return JSON.parse(row.kdf_parameters); } catch { return null; } })(),
      salt: row.salt, wrapped_dek: row.wrapped_dek, wrap_iv: row.wrap_iv,
      recovery_enabled: Boolean(row.recovery_wrapped_dek && row.recovery_iv),
      recovery_wrapped_dek: row.recovery_wrapped_dek || null, recovery_iv: row.recovery_iv || null,
      format_version: Number(row.format_version), created_at: Number(row.created_at), updated_at: Number(row.updated_at)
    } : null;
    const entryOut = (row) => ({ id: row.id, ciphertext: row.ciphertext, iv: row.iv, format_version: Number(row.format_version), created_at: Number(row.created_at), updated_at: Number(row.updated_at) });
    const vaultBase64Regex = /^[A-Za-z0-9+/]+={0,2}$/;
    const vaultBytesLength = (value) => { try { return base64DecodeBytes(value).length; } catch { return -1; } };
    const vaultBase64Valid = (value, min, max) => typeof value === "string" && vaultBase64Regex.test(value) && value.length % 4 === 0 && vaultBytesLength(value) >= min && vaultBytesLength(value) <= max;
    const vaultRejectFields = (payload, allowed) => {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new HttpError(400, "Некорректные данные хранилища", "INVALID_VAULT_BODY");
      for (const key of Object.keys(payload)) {
        if (!allowed.includes(key)) throw new HttpError(400, "Недопустимое поле запроса", "VAULT_INVALID_FIELD");
      }
    };
    const stamp = now();
    if (request.method === "GET" && url.pathname === "/api/vault") {
      if (!vault) return json({ vault: null, entries: [], next_cursor: null, has_more: false });
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit")) || 50));
      const before = String(url.searchParams.get("cursor") || "").trim();
      const rows = before
        ? (await env.DB.prepare("SELECT id,ciphertext,iv,format_version,created_at,updated_at FROM password_entries WHERE tg_id=? AND vault_id=? AND id<? ORDER BY id DESC LIMIT ?").bind(user.tg_id, vault.id, before, limit + 1).all()).results || []
        : (await env.DB.prepare("SELECT id,ciphertext,iv,format_version,created_at,updated_at FROM password_entries WHERE tg_id=? AND vault_id=? ORDER BY id DESC LIMIT ?").bind(user.tg_id, vault.id, limit + 1).all()).results || [];
      const hasMore = rows.length > limit;
      const entries = rows.slice(0, limit).map(entryOut);
      return json({ vault: vaultMeta(vault), entries, next_cursor: hasMore && entries.length ? entries[entries.length - 1].id : null, has_more: hasMore });
    }
    if (request.method === "POST" && url.pathname === "/api/vault/setup") {
      vaultRejectFields(body, ["kdf_algorithm", "kdf_parameters", "salt", "wrapped_dek", "wrap_iv", "recovery_wrapped_dek", "recovery_iv", "format_version"]);
      if (vault) throw new HttpError(409, "Хранилище уже настроено", "VAULT_EXISTS");
      const kdfAlgorithm = String(body.kdf_algorithm || "");
      if (kdfAlgorithm !== "PBKDF2-SHA256") throw new HttpError(400, "Неподдерживаемая функция вывода ключа", "INVALID_KDF");
      const params = body.kdf_parameters;
      if (!params || typeof params !== "object" || Array.isArray(params) || params.iterations !== 600000 || params.hash !== "SHA-256") throw new HttpError(400, "Проверьте параметры вывода ключа", "INVALID_KDF_PARAMS");
      if (!vaultBase64Valid(body.salt, 16, 64)) throw new HttpError(400, "Некорректная соль", "INVALID_SALT");
      if (!vaultBase64Valid(body.wrapped_dek, 32, 512)) throw new HttpError(400, "Некорректный зашифрованный ключ", "INVALID_WRAPPED_DEK");
      if (!vaultBase64Valid(body.wrap_iv, 12, 24)) throw new HttpError(400, "Некорректный вектор", "INVALID_IV");
      const recoveryWrapped = body.recovery_wrapped_dek || null;
      const recoveryIv = body.recovery_iv || null;
      if ((recoveryWrapped && !recoveryIv) || (!recoveryWrapped && recoveryIv)) throw new HttpError(400, "Неполные данные восстановления", "INVALID_RECOVERY");
      if (recoveryWrapped && !vaultBase64Valid(recoveryWrapped, 32, 512)) throw new HttpError(400, "Некорректный ключ восстановления", "INVALID_RECOVERY");
      if (recoveryIv && !vaultBase64Valid(recoveryIv, 12, 24)) throw new HttpError(400, "Некорректный вектор восстановления", "INVALID_RECOVERY");
      const formatVersion = Number(body.format_version || 1);
      if (!Number.isInteger(formatVersion) || formatVersion < 1 || formatVersion > 10) throw new HttpError(400, "Неподдерживаемая версия формата", "INVALID_FORMAT");
      await env.DB.prepare("INSERT INTO password_vaults(tg_id,kdf_algorithm,kdf_parameters,salt,wrapped_dek,wrap_iv,recovery_wrapped_dek,recovery_iv,format_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
        .bind(user.tg_id, kdfAlgorithm, JSON.stringify({ iterations: 600000, hash: "SHA-256" }), body.salt, body.wrapped_dek, body.wrap_iv, recoveryWrapped, recoveryIv, formatVersion, stamp, stamp).run();
      return json({ vault: vaultMeta(await env.DB.prepare("SELECT id,tg_id,kdf_algorithm,kdf_parameters,salt,wrapped_dek,wrap_iv,recovery_wrapped_dek,recovery_iv,format_version,created_at,updated_at FROM password_vaults WHERE tg_id=?").bind(user.tg_id).first()), entries: [], next_cursor: null, has_more: false });
    }
    if (request.method === "POST" && url.pathname === "/api/vault/entries") {
      vaultRejectFields(body, ["id", "ciphertext", "iv", "format_version"]);
      if (!vault) throw new HttpError(404, "Хранилище не настроено", "VAULT_NOT_FOUND");
      if (!vaultBase64Valid(body.ciphertext, 16, 128 * 1024)) throw new HttpError(400, "Некорректные данные записи", "INVALID_CIPHERTEXT");
      if (!vaultBase64Valid(body.iv, 12, 24)) throw new HttpError(400, "Некорректный вектор", "INVALID_IV");
      const formatVersion = Number(body.format_version || 1);
      if (!Number.isInteger(formatVersion) || formatVersion < 1 || formatVersion > 10) throw new HttpError(400, "Неподдерживаемая версия формата", "INVALID_FORMAT");
      const requestedId = body.id ? String(body.id) : "";
      if (requestedId && !/^e_[A-Za-z0-9-]{8,64}$/.test(requestedId)) throw new HttpError(400, "Некорректный идентификатор записи", "INVALID_ID");
      const id = requestedId || ("e_" + crypto.randomUUID());
      await env.DB.prepare("INSERT INTO password_entries(id,vault_id,tg_id,ciphertext,iv,format_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)")
        .bind(id, vault.id, user.tg_id, body.ciphertext, body.iv, formatVersion, stamp, stamp).run();
      return json({ entry: entryOut({ id, ciphertext: body.ciphertext, iv: body.iv, format_version: formatVersion, created_at: stamp, updated_at: stamp }) });
    }
    const entryMatch = url.pathname.match(/^\/api\/vault\/entries\/([A-Za-z0-9_:-]+)$/);
    if (entryMatch && request.method === "PATCH") {
      vaultRejectFields(body, ["ciphertext", "iv", "format_version"]);
      if (!vault) throw new HttpError(404, "Хранилище не настроено", "VAULT_NOT_FOUND");
      if (!vaultBase64Valid(body.ciphertext, 16, 128 * 1024)) throw new HttpError(400, "Некорректные данные записи", "INVALID_CIPHERTEXT");
      if (!vaultBase64Valid(body.iv, 12, 24)) throw new HttpError(400, "Некорректный вектор", "INVALID_IV");
      const formatVersion = Number(body.format_version || 1);
      if (!Number.isInteger(formatVersion) || formatVersion < 1 || formatVersion > 10) throw new HttpError(400, "Неподдерживаемая версия формата", "INVALID_FORMAT");
      const changed = await env.DB.prepare("UPDATE password_entries SET ciphertext=?, iv=?, format_version=?, updated_at=? WHERE id=? AND vault_id=? AND tg_id=?")
        .bind(body.ciphertext, body.iv, formatVersion, stamp, entryMatch[1], vault.id, user.tg_id).run();
      if (!Number(changed.meta.changes)) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
      return json({ ok: true });
    }
    if (entryMatch && request.method === "DELETE") {
      if (!vault) throw new HttpError(404, "Хранилище не настроено", "VAULT_NOT_FOUND");
      const removed = await env.DB.prepare("DELETE FROM password_entries WHERE id=? AND vault_id=? AND tg_id=?").bind(entryMatch[1], vault.id, user.tg_id).run();
      if (!Number(removed.meta.changes)) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
      return json({ ok: true });
    }
    if (request.method === "POST" && url.pathname === "/api/vault/recovery/rotate") {
      vaultRejectFields(body, ["recovery_wrapped_dek", "recovery_iv"]);
      if (!vault) throw new HttpError(404, "Хранилище не настроено", "VAULT_NOT_FOUND");
      if (!vaultBase64Valid(body.recovery_wrapped_dek, 32, 512)) throw new HttpError(400, "Некорректный ключ восстановления", "INVALID_RECOVERY");
      if (!vaultBase64Valid(body.recovery_iv, 12, 24)) throw new HttpError(400, "Некорректный вектор восстановления", "INVALID_RECOVERY");
      await env.DB.prepare("UPDATE password_vaults SET recovery_wrapped_dek=?, recovery_iv=?, updated_at=? WHERE id=? AND tg_id=?")
        .bind(body.recovery_wrapped_dek, body.recovery_iv, stamp, vault.id, user.tg_id).run();
      return json({ ok: true });
    }
    if (request.method === "POST" && url.pathname === "/api/vault/reset") {
      vaultRejectFields(body, ["confirm"]);
      if (body.confirm !== true) throw new HttpError(400, "Подтвердите сброс хранилища", "CONFIRM_REQUIRED");
      if (!vault) return json({ ok: true });
      await env.DB.prepare("DELETE FROM password_entries WHERE vault_id=? AND tg_id=?").bind(vault.id, user.tg_id).run();
      await env.DB.prepare("DELETE FROM password_vaults WHERE id=? AND tg_id=?").bind(vault.id, user.tg_id).run();
      return json({ ok: true });
    }
    throw new HttpError(404, "Такого маршрута хранилища нет", "NOT_FOUND");
  }
  // Личные заметки: доступны только автору (tg_id из сессии), партнёр чужой
  // список не видит ни по списку, ни по id. Пароль на просмотр проверяет
  // клиент (localStorage устройства, как пароль на вход) — сервер заметки
  // просто не отдаёт никому, кроме владельца, и не включает в /api/state.
  if (url.pathname.startsWith("/api/notes")) {
    const stamp = now();
    if (request.method === "GET" && url.pathname === "/api/notes") {
      return json(await notesState(env, user.tg_id));
    }
    if (request.method === "POST" && url.pathname === "/api/notes") {
      const title = clean(body.title).slice(0, 180);
      if (!title) throw new HttpError(400, "Укажите название", "INVALID_TITLE");
      const text = body.body ? clean(body.body).slice(0, 2000) : null;
      const comment = body.comment ? clean(body.comment).slice(0, 1000) : null;
      // wishUrl: та же проверка http(s), что у желаний и мест — через
      // window.open нельзя доставить javascript: и прочие опасные схемы.
      const noteUrl = wishUrl(body.url) || null;
      const id = body.id ? Number(body.id) : null;
      if (id) {
        const changed = await env.DB.prepare("UPDATE notes SET title=?, body=?, comment=?, url=?, updated_at=? WHERE id=? AND tg_id=?")
          .bind(title, text, comment, noteUrl, stamp, id, user.tg_id).run();
        if (!changed.meta.changes) throw new HttpError(404, "Заметка не найдена", "NOT_FOUND");
      } else {
        await env.DB.prepare("INSERT INTO notes(tg_id, title, body, comment, url, created_at, updated_at) VALUES(?,?,?,?,?,?,?)")
          .bind(user.tg_id, title, text, comment, noteUrl, stamp, stamp).run();
      }
      return json(await notesState(env, user.tg_id));
    }
    if (request.method === "POST" && url.pathname === "/api/notes/delete") {
      const id = Number(body.id);
      if (!Number.isInteger(id)) throw new HttpError(400, "Проверьте заметку", "INVALID_ID");
      const changed = await env.DB.prepare("DELETE FROM notes WHERE id=? AND tg_id=?")
        .bind(id, user.tg_id).run();
      if (!changed.meta.changes) throw new HttpError(404, "Заметка не найдена", "NOT_FOUND");
      return json(await notesState(env, user.tg_id));
    }
    throw new HttpError(404, "Такого раздела заметок нет", "NOT_FOUND");
  }
  // Здоровье: личный журнал препаратов каждого партнёра (tg_id из сессии).
  // Данные строго персональные — партнёр чужой список не видит и не редактирует;
  // напоминает бот по настройке приёма (remind_enabled/remind_time).
  if (url.pathname.startsWith("/api/health/")) {
    const stamp = now();
    if (request.method === "GET" && url.pathname === "/api/health/meds") {
      return json(await healthState(env, user.tg_id, timezone));
    }
    if (request.method === "POST" && url.pathname === "/api/health/med") {
      const name = String(body.name || "").trim().slice(0, 120);
      if (!name) throw new HttpError(400, "Укажите название", "INVALID_NAME");
      const form = body.form ? String(body.form) : null;
      if (form && !HEALTH_MED_FORMS.includes(form)) throw new HttpError(400, "Неизвестная форма", "INVALID_FORM");
      const status = body.status ? String(body.status) : "active";
      if (!HEALTH_MED_STATUS.includes(status)) throw new HttpError(400, "Неизвестный статус", "INVALID_STATUS");
      const start = body.start_date ? String(body.start_date) : "";
      if (!cycleValidDate(start)) throw new HttpError(400, "Проверьте дату начала", "INVALID_DATE");
      const end = body.end_date ? String(body.end_date) : null;
      if (end && (!cycleValidDate(end) || end < start)) throw new HttpError(400, "Проверьте дату окончания", "INVALID_DATE");
      // Напоминание: список времён «ЧЧ:ММ[,ЧЧ:ММ…]» — по одному на каждый
      // приём по схеме (до 4). Только при включённом флаге — иначе
      // «включено без времени» молча не срабатывало бы в кроне.
      const remindEnabled = body.remind_enabled === true;
      let remindTime = body.remind_time ? String(body.remind_time) : null;
      if (remindTime) {
        const times = [...new Set(remindTime.split(",").map(t => t.trim()).filter(Boolean))];
        if (!times.length || times.length > 4 || times.some(t => !HEALTH_TIME_RE.test(t))) {
          throw new HttpError(400, "Время напоминания — ЧЧ:ММ", "INVALID_TIME");
        }
        remindTime = times.join(",");
      }
      if (remindEnabled && !remindTime) throw new HttpError(400, "Укажите время напоминания", "INVALID_TIME");
      if (!remindEnabled) remindTime = null;
      const str = (v, max) => v ? String(v).slice(0, max) : null;
      const id = body.id ? Number(body.id) : null;
      if (id) {
        const changed = await env.DB.prepare("UPDATE health_meds SET name=?,dosage=?,form=?,schedule=?,remind_enabled=?,remind_time=?,start_date=?,end_date=?,status=?,note=?,updated_at=? WHERE id=? AND tg_id=?")
          .bind(name, str(body.dosage, 120), form, str(body.schedule, 200), remindEnabled ? 1 : 0, remindTime, start, end, status, str(body.note, 1000), stamp, id, user.tg_id).run();
        if (!changed.meta.changes) throw new HttpError(404, "Препарат не найден", "NOT_FOUND");
      } else {
        await env.DB.prepare("INSERT INTO health_meds(tg_id,name,dosage,form,schedule,remind_enabled,remind_time,start_date,end_date,status,note,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
          .bind(user.tg_id, name, str(body.dosage, 120), form, str(body.schedule, 200), remindEnabled ? 1 : 0, remindTime, start, end, status, str(body.note, 1000), stamp, stamp).run();
      }
      return json(await healthState(env, user.tg_id));
    }
    if (request.method === "POST" && url.pathname === "/api/health/med/delete") {
      const id = Number(body.id);
      if (!Number.isInteger(id)) throw new HttpError(400, "Проверьте препарат", "INVALID_ID");
      const removedMed = await env.DB.prepare("DELETE FROM health_meds WHERE id=? AND tg_id=?").bind(id, user.tg_id).run();
      if (Number(removedMed.meta.changes)) {
        await env.DB.prepare("DELETE FROM health_med_logs WHERE med_id=? AND tg_id=?").bind(id, user.tg_id).run();
      }
      return json(await healthState(env, user.tg_id));
    }
    // Факт приёма: один итог за день (UNIQUE(med_id, date)), как во Фло —
    // приложение не ведёт контроль отдельных доз.
    if (request.method === "POST" && url.pathname === "/api/health/med-log") {
      const medId = Number(body.med_id);
      const date = typeof body.date === "string" ? body.date : "";
      const status = String(body.status || "");
      if (!Number.isInteger(medId) || !cycleValidDate(date) || date > cycleToday(timezone)) {
        throw new HttpError(400, "Проверьте препарат и дату", "INVALID_DATE");
      }
      if (!["taken", "skipped"].includes(status)) throw new HttpError(400, "Неизвестный статус приёма", "INVALID_STATUS");
      // PD-HEALTH-001: те же гарды, что у executeHealthMedStatus бота —
      // активный курс и попадание даты в диапазон; UPSERT остаётся за приложением.
      const med = await env.DB.prepare("SELECT id,status,start_date,end_date FROM health_meds WHERE id=? AND tg_id=?").bind(medId, user.tg_id).first();
      if (!med) throw new HttpError(404, "Препарат не найден", "NOT_FOUND");
      if (med.status !== "active" || (med.start_date && date < med.start_date) || (med.end_date && date > med.end_date)) {
        throw new HttpError(409, "Препарат не активен в эту дату", "MED_UNAVAILABLE");
      }
      const time = optionalTime(body.time);
      const note = body.note ? String(body.note).slice(0, 500) : null;
      await env.DB.prepare(`INSERT INTO health_med_logs(med_id,tg_id,date,time,status,note,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(med_id,date) DO UPDATE SET time=excluded.time, status=excluded.status, note=excluded.note, updated_at=excluded.updated_at`)
        .bind(medId, user.tg_id, date, time, status, note, stamp, stamp).run();
      return json(await healthState(env, user.tg_id));
    }
    if (request.method === "POST" && url.pathname === "/api/health/med-log/delete") {
      const medId = Number(body.med_id);
      const date = typeof body.date === "string" ? body.date : "";
      if (!Number.isInteger(medId) || !cycleValidDate(date)) throw new HttpError(400, "Проверьте препарат и дату", "INVALID_DATE");
      await env.DB.prepare("DELETE FROM health_med_logs WHERE med_id=? AND tg_id=? AND date=?").bind(medId, user.tg_id, date).run();
      return json(await healthState(env, user.tg_id));
    }
    throw new HttpError(404, "Такого раздела здоровья нет", "NOT_FOUND");
  }
  // Пол запрашивается гейтом до онбординга, поэтому маршрут обязан работать
  // без пары — как pair/create и pair/join: иначе новый пользователь не сможет
  // его сохранить и не попадёт к созданию пространства.
  // Фло: только владелица (users.gender = 'female'); фаза 1 — свой календарь.
  if (url.pathname.startsWith("/api/cycle/")) {
    if (request.method === "GET" && url.pathname === "/api/cycle/partner") {
      return json(await cyclePartnerView(env, user.tg_id, timezone));
    }
    const owner = await env.DB.prepare("SELECT gender FROM users WHERE tg_id=?").bind(user.tg_id).first();
    if (owner?.gender !== "female") throw new HttpError(403, "Фло доступен только владелице календаря", "CYCLE_FORBIDDEN");
    const stamp = now();
    await env.DB.prepare("INSERT OR IGNORE INTO cycle_profiles(tg_id,created_at,updated_at) VALUES(?,?,?)").bind(user.tg_id, stamp, stamp).run();
    if (request.method === "GET" && url.pathname === "/api/cycle/state") {
      return json(await cycleState(env, user.tg_id, timezone));
    }
    // История за произвольный диапазон (для графиков): периоды и дневник.
    // Данные всегда владельца — tg_id из сессии, партнёр получает свою (пустую) выборку.
    if (request.method === "GET" && url.pathname === "/api/cycle/history") {
      const from = url.searchParams.get("from") || "";
      const to = url.searchParams.get("to") || cycleToday(timezone);
      if (!cycleValidDate(from) || !cycleValidDate(to) || from > to || cycleDayNum(to) - cycleDayNum(from) > 400) {
        throw new HttpError(400, "Проверьте период (до 400 дней)", "INVALID_RANGE");
      }
      const [periodsRes, logsRes, medsRes, medLogsRes, measRes] = await Promise.all([
        env.DB.prepare("SELECT start_date,end_date,end_unknown FROM cycle_periods WHERE tg_id=? AND start_date<=? AND (end_date IS NULL OR end_date>=?) ORDER BY start_date ASC, id ASC").bind(user.tg_id, to, from).all(),
        env.DB.prepare("SELECT date,flow,clots,energy,mood,symptoms,symptoms_clear,note,sex,sex_count,leakage,pain_score,pain_locations,life_impact,mucus,sleep_hours,sleep_quality,stress,sick,travel,weight_kg FROM cycle_logs WHERE tg_id=? AND date>=? AND date<=? ORDER BY date ASC, id ASC").bind(user.tg_id, from, to).all(),
        env.DB.prepare("SELECT id,name,category,dosage,form,schedule,start_date,end_date,status,note FROM cycle_meds WHERE tg_id=? ORDER BY start_date ASC, id ASC").bind(user.tg_id).all(),
        env.DB.prepare("SELECT med_id,date,time,status,dose_taken,note FROM cycle_med_logs WHERE tg_id=? AND date>=? AND date<=? ORDER BY date ASC, id ASC").bind(user.tg_id, from, to).all(),
        env.DB.prepare("SELECT id,date,time,kind,value,unit,result,note FROM cycle_measurements WHERE tg_id=? AND date>=? AND date<=? ORDER BY date ASC, id ASC").bind(user.tg_id, from, to).all()
      ]);
      return json({
        from,
        to,
        periods: (periodsRes.results || []).map(p => ({ start_date: p.start_date, end_date: p.end_date || null, end_unknown: !!p.end_unknown })),
        logs: (logsRes.results || []).map(cycleLogFromRow),
        meds: medsRes.results || [],
        med_logs: medLogsRes.results || [],
        measurements: measRes.results || []
      });
    }
    if (request.method === "POST" && url.pathname === "/api/cycle/period") {
      const today = cycleToday(timezone);
      const start = typeof body.start === "string" ? body.start : "";
      const end = body.end ? String(body.end) : null;
      // Фактические месячные нельзя отмечать в будущем: клиентская блокировка
      // (disabled-кнопка) не защита — прямой API-запрос должен отклоняться тоже.
      // Единый предел длительности с импортом (CYCLE_PERIOD_MAX_DAYS):
      // дольше — отклоняем с пояснением, а не молча усекаем (переработка 7).
      if (!cycleValidDate(start) || start > today
        || (end && (!cycleValidDate(end) || end < start || end > today))) {
        throw new HttpError(400, "Проверьте даты месячных", "INVALID_DATE");
      }
      if (end && cycleDayNum(end) - cycleDayNum(start) + 1 > CYCLE_PERIOD_MAX_DAYS) {
        throw new HttpError(400, `Менструация дольше ${CYCLE_PERIOD_MAX_DAYS} дней — проверьте даты; длительное кровотечение лучше обсудить с врачом`, "INVALID_PERIOD");
      }
      // Один открытый период и никаких пересечений: противоречивая фактическая
      // история ломает прогноз, статистику и календарь. Тот же старт — это
      // обновление конца (upsert ниже), а не новый период. B15: условие
      // проверяется в самой SQL-записи, а не отдельным чтением до неё —
      // параллельные запросы не могут оба пройти проверку.
      const newEnd = end || null;
      const newUnknown = !newEnd && body.end_unknown === true ? 1 : 0;
      if (newEnd && body.end_unknown === true) {
        throw new HttpError(400, "Проверьте период", "INVALID_PERIOD");
      }
      // «Конец не помним» (end_unknown=1) — не открытый период и не
      // бесконечное кровотечение: он закончен не позже следующего старта.
      let result;
      try {
        result = await env.DB.prepare(`INSERT INTO cycle_periods(tg_id,start_date,end_date,end_unknown,created_at,updated_at)
          SELECT ?,?,?,?,?,? WHERE NOT EXISTS (
            SELECT 1 FROM cycle_periods old
            WHERE old.tg_id=? AND old.start_date<>?
              AND old.start_date <= COALESCE(?, CASE WHEN ?=1 THEN
                (SELECT date(MIN(p.start_date),'-1 day') FROM cycle_periods p WHERE p.tg_id=? AND p.start_date>?) ELSE '9999-12-31' END)
              AND COALESCE(old.end_date, CASE WHEN old.end_unknown=1 THEN date(?, '-1 day') ELSE '9999-12-31' END) >= ?
          )
          ON CONFLICT(tg_id,start_date) DO UPDATE SET end_date=excluded.end_date, end_unknown=excluded.end_unknown, updated_at=excluded.updated_at`)
          .bind(user.tg_id, start, end, newUnknown, stamp, stamp, user.tg_id, start, end,
            newUnknown, user.tg_id, start, start, start).run();
      } catch (error) {
        if (String(error?.message || error).includes("PERIOD_OVERLAP")) {
          throw new HttpError(409, "Месячные пересекаются с уже отмеченными", "PERIOD_OVERLAP");
        }
        throw error;
      }
      if (!result.meta?.changes) throw new HttpError(409, "Месячные пересекаются с уже отмеченными", "PERIOD_OVERLAP");
      return json(await cycleState(env, user.tg_id, timezone));
    }
    // Импорт прошлых периодов пакетом (для уже онбордированных): та же
    // валидация, что в мастере. Записи не перезаписываются — конфликт по
    // (tg_id,start_date) пропускается и считается в skipped. Атомарно:
    // либо весь пакет, либо ничего.
    if (request.method === "POST" && url.pathname === "/api/cycle/periods") {
      const today = cycleToday(timezone);
      const plan = cyclePeriodItemsPlan(body.periods, today);
      if (plan.error) {
        const msg = plan.error === "PERIOD_OVERLAP" ? "Месячные пересекаются" : "Проверьте периоды";
        throw new HttpError(400, msg, plan.error);
      }
      const existing = (await env.DB.prepare("SELECT start_date,end_date,end_unknown FROM cycle_periods WHERE tg_id=? ORDER BY start_date ASC, id ASC")
        .bind(user.tg_id).all()).results || [];
      const existingStarts = new Set(existing.map(p => p.start_date));
      const merged = [
        ...existing,
        ...plan.items.filter(p => !existingStarts.has(p.start))
      ];
      const overlap = cyclePeriodsOverlapError(merged);
      if (overlap) throw new HttpError(409, "Месячные пересекаются с уже отмеченными", overlap);
      let inserted = 0;
      for (const p of plan.items) {
        try {
          const result = await env.DB.prepare(`INSERT INTO cycle_periods(tg_id,start_date,end_date,end_unknown,created_at,updated_at) VALUES(?,?,?,?,?,?)
            ON CONFLICT(tg_id,start_date) DO NOTHING`)
            .bind(user.tg_id, p.start, p.end, p.end_unknown, stamp, stamp).run();
          inserted += Number(result?.meta?.changes || 0);
        } catch (error) {
          if (String(error?.message || "").includes("PERIOD_OVERLAP")) throw new HttpError(409, "Месячные пересекаются с уже отмеченными", "PERIOD_OVERLAP");
          throw error;
        }
      }
      const state = await cycleState(env, user.tg_id, timezone);
      return json({ ...state, periods_imported: inserted, periods_skipped: plan.items.length - inserted });
    }
    if (request.method === "POST" && url.pathname === "/api/cycle/log") {
      const date = typeof body.date === "string" ? body.date : "";
      // Дневник — фактические наблюдения: записи из будущего не сохраняем.
      if (!cycleValidDate(date) || date > cycleToday(timezone)) throw new HttpError(400, "Проверьте дату", "INVALID_DATE");
      const flow = body.flow ? String(body.flow) : null;
      if (flow && !CYCLE_FLOWS.includes(flow)) throw new HttpError(400, "Неизвестная интенсивность", "INVALID_FLOW");
      // Сгустки — отдельный признак дня, а не вариант интенсивности (этап 4).
      const clots = body.clots === true ? 1 : 0;
      const energy = body.energy ? String(body.energy) : null;
      if (energy && !CYCLE_ENERGY.includes(energy)) throw new HttpError(400, "Неизвестный уровень энергии", "INVALID_ENERGY");
      const mood = body.mood ? String(body.mood) : null;
      if (mood && !CYCLE_MOOD_CODES.includes(mood)) throw new HttpError(400, "Неизвестное настроение", "INVALID_MOOD");
      const symptoms = Array.isArray(body.symptoms) ? [...new Set(body.symptoms.map(String))] : [];
      if (symptoms.some(code => !CYCLE_SYMPTOM_CODES.includes(code))) throw new HttpError(400, "Неизвестный симптом", "INVALID_SYMPTOM");
      // Явная отметка «сегодня симптомов не было» — не то же самое, что пропуск.
      const symptomsClear = body.symptoms_clear === true ? 1 : 0;
      // Противоречивая запись: «симптомов не было» и конкретные симптомы
      // одновременно не сохраняются (переработка 9.2). Клиент снимает один из
      // флагов заранее, прямой запрос должен отклоняться тоже.
      if (symptomsClear && symptoms.length) {
        throw new HttpError(400, "Отметьте либо «симптомов не было», либо конкретные симптомы", "INVALID_SYMPTOMS_CONFLICT");
      }
      const note = body.note ? String(body.note).slice(0, 2000) : null;
      const sex = body.sex ? String(body.sex) : null;
      if (sex && !CYCLE_SEX.includes(sex)) throw new HttpError(400, "Неизвестное значение", "INVALID_SEX");
      // Несколько актов за день: тип защиты один на запись, количество —
      // отдельным счётчиком. sex_count без активного sex не храним.
      let sexCount = 0;
      if (sex === "protected" || sex === "unprotected") {
        sexCount = body.sex_count === undefined || body.sex_count === null ? 1 : Number(body.sex_count);
        if (!Number.isInteger(sexCount) || sexCount < 1 || sexCount > 20) {
          throw new HttpError(400, "Количество отметок — от 1 до 20", "INVALID_SEX_COUNT");
        }
      }
      // Добивка дневника: протекание, боль 0–10 с локализацией, влияние на жизнь.
      const leakage = body.leakage ? String(body.leakage) : null;
      if (leakage && !CYCLE_LEAKAGE.includes(leakage)) throw new HttpError(400, "Неизвестное значение", "INVALID_LEAKAGE");
      const lifeImpact = body.life_impact ? String(body.life_impact) : null;
      if (lifeImpact && !CYCLE_LIFE_IMPACT.includes(lifeImpact)) throw new HttpError(400, "Неизвестное значение", "INVALID_LIFE_IMPACT");
      let painScore = null;
      if (body.pain_score !== undefined && body.pain_score !== null && body.pain_score !== "") {
        painScore = Number(body.pain_score);
        if (!Number.isInteger(painScore) || painScore < 0 || painScore > 10) {
          throw new HttpError(400, "Боль — целое число от 0 до 10", "INVALID_PAIN");
        }
      }
      const painLocations = Array.isArray(body.pain_locations) ? [...new Set(body.pain_locations.map(String))] : [];
      if (painLocations.some(code => !CYCLE_PAIN_LOCATIONS.includes(code))) {
        throw new HttpError(400, "Неизвестная локализация боли", "INVALID_PAIN_LOCATION");
      }
      // Этап 6/P2: слизь (структурированный JSON), факторы дня.
      let mucus = null;
      if (body.mucus && typeof body.mucus === "object") {
        const m = body.mucus;
        mucus = {};
        if (m.amount !== undefined && m.amount !== null && m.amount !== "") {
          if (!CYCLE_MUCUS_AMOUNTS.includes(String(m.amount))) throw new HttpError(400, "Неизвестное количество слизи", "INVALID_MUCUS");
          mucus.amount = String(m.amount);
        }
        if (m.consistency) {
          if (!CYCLE_MUCUS_CONSISTENCY.includes(String(m.consistency))) throw new HttpError(400, "Неизвестная консистенция", "INVALID_MUCUS");
          mucus.consistency = String(m.consistency);
        }
        if (m.color) {
          if (!CYCLE_MUCUS_COLORS.includes(String(m.color))) throw new HttpError(400, "Неизвестный цвет", "INVALID_MUCUS");
          mucus.color = String(m.color);
        }
        if (m.discomfort === true) mucus.discomfort = true;
        if (m.note) mucus.note = String(m.note).slice(0, 500);
        if (!Object.keys(mucus).length) mucus = null;
      }
      let sleepHours = null;
      if (body.sleep_hours !== undefined && body.sleep_hours !== null && body.sleep_hours !== "") {
        sleepHours = Number(body.sleep_hours);
        if (!Number.isFinite(sleepHours) || sleepHours < 0 || sleepHours > 24) {
          throw new HttpError(400, "Сон — от 0 до 24 часов", "INVALID_SLEEP");
        }
      }
      const sleepQuality = body.sleep_quality ? String(body.sleep_quality) : null;
      if (sleepQuality && !CYCLE_SLEEP_QUALITY.includes(sleepQuality)) throw new HttpError(400, "Неизвестное качество сна", "INVALID_SLEEP_QUALITY");
      const stress = body.stress ? String(body.stress) : null;
      if (stress && !CYCLE_STRESS.includes(stress)) throw new HttpError(400, "Неизвестный уровень стресса", "INVALID_STRESS");
      const sick = body.sick === true ? 1 : 0;
      const travel = body.travel === true ? 1 : 0;
      let weightKg = null;
      if (body.weight_kg !== undefined && body.weight_kg !== null && body.weight_kg !== "") {
        weightKg = Number(body.weight_kg);
        if (!Number.isFinite(weightKg) || weightKg < 30 || weightKg > 250) {
          throw new HttpError(400, "Проверьте вес", "INVALID_WEIGHT");
        }
      }
      // Дополнительные сведения о кровотечении (переработка 7): частота
      // смены средства гигиены, пропитывание, ночная смена. Все поля
      // необязательные, NULL = не отмечено.
      let bleedingDetails = null;
      if (body.bleeding_details && typeof body.bleeding_details === "object" && !Array.isArray(body.bleeding_details)) {
        const b = body.bleeding_details;
        bleedingDetails = {};
        if (b.changes_per_day !== undefined && b.changes_per_day !== null && b.changes_per_day !== "") {
          const n = Number(b.changes_per_day);
          if (!Number.isInteger(n) || n < 0 || n > 24) throw new HttpError(400, "Смен средства гигиены — от 0 до 24", "INVALID_BLEEDING");
          bleedingDetails.changes_per_day = n;
        }
        if (b.saturation) {
          if (!CYCLE_BLEEDING_SATURATION.includes(String(b.saturation))) throw new HttpError(400, "Неизвестная степень пропитывания", "INVALID_BLEEDING");
          bleedingDetails.saturation = String(b.saturation);
        }
        if (b.night_change === true) bleedingDetails.night_change = true;
        if (!Object.keys(bleedingDetails).length) bleedingDetails = null;
      }
      await env.DB.prepare(`INSERT INTO cycle_logs(tg_id,date,flow,clots,energy,mood,symptoms,symptoms_clear,note,sex,sex_count,leakage,pain_score,pain_locations,life_impact,mucus,sleep_hours,sleep_quality,stress,sick,travel,weight_kg,bleeding_details,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(tg_id,date) DO UPDATE SET flow=excluded.flow, clots=excluded.clots, energy=excluded.energy, mood=excluded.mood, symptoms=excluded.symptoms, symptoms_clear=excluded.symptoms_clear, note=excluded.note, sex=excluded.sex, sex_count=excluded.sex_count, leakage=excluded.leakage, pain_score=excluded.pain_score, pain_locations=excluded.pain_locations, life_impact=excluded.life_impact, mucus=excluded.mucus, sleep_hours=excluded.sleep_hours, sleep_quality=excluded.sleep_quality, stress=excluded.stress, sick=excluded.sick, travel=excluded.travel, weight_kg=excluded.weight_kg, bleeding_details=excluded.bleeding_details, updated_at=excluded.updated_at`)
        .bind(user.tg_id, date, flow, clots, energy, mood, JSON.stringify(symptoms), symptomsClear, note, sex, sexCount, leakage, painScore, JSON.stringify(painLocations), lifeImpact, mucus ? JSON.stringify(mucus) : null, sleepHours, sleepQuality, stress, sick, travel, weightKg, bleedingDetails ? JSON.stringify(bleedingDetails) : null, stamp, stamp).run();
      return json(await cycleState(env, user.tg_id, timezone));
    }
    // Измерения цикла (этап 6/P2): базальная температура и тесты на ЛГ.
    // Несколько записей в день допустимы — upsert по id, не по дате.
    if (request.method === "POST" && url.pathname === "/api/cycle/measurement") {
      const date = typeof body.date === "string" ? body.date : "";
      if (!cycleValidDate(date) || date > cycleToday(timezone)) throw new HttpError(400, "Проверьте дату", "INVALID_DATE");
      const kind = String(body.kind || "");
      if (!CYCLE_MEASUREMENT_KINDS.includes(kind)) throw new HttpError(400, "Неизвестный тип измерения", "INVALID_KIND");
      const time = optionalTime(body.time);
      const note = body.note ? String(body.note).slice(0, 500) : null;
      let value = null, unit = null, result = null;
      if (kind === "bbt") {
        value = Number(body.value);
        // Санити-граница, не медицинский порог: шире нормы (35.5–37.8),
        // чтобы не отбрасывать замеры на фоне болезни/сна.
        if (!Number.isFinite(value) || value < 34 || value > 42) throw new HttpError(400, "Температура 34–42", "INVALID_VALUE");
        unit = body.unit === "F" ? "F" : "C";
      } else {
        result = String(body.result || "");
        if (!CYCLE_LH_RESULTS.includes(result)) throw new HttpError(400, "Неизвестный результат теста", "INVALID_RESULT");
      }
      const id = body.id ? Number(body.id) : null;
      if (id) {
        const changed = await env.DB.prepare("UPDATE cycle_measurements SET date=?,time=?,kind=?,value=?,unit=?,result=?,note=?,updated_at=? WHERE id=? AND tg_id=?")
          .bind(date, time, kind, value, unit, result, note, stamp, id, user.tg_id).run();
        if (!changed.meta.changes) throw new HttpError(404, "Измерение не найдено", "NOT_FOUND");
      } else {
        await env.DB.prepare("INSERT INTO cycle_measurements(tg_id,date,time,kind,value,unit,result,note,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
          .bind(user.tg_id, date, time, kind, value, unit, result, note, stamp, stamp).run();
      }
      return json(await cycleState(env, user.tg_id, timezone));
    }
    if (request.method === "POST" && url.pathname === "/api/cycle/measurement/delete") {
      const id = Number(body.id);
      if (!Number.isInteger(id)) throw new HttpError(400, "Проверьте измерение", "INVALID_ID");
      await env.DB.prepare("DELETE FROM cycle_measurements WHERE id=? AND tg_id=?").bind(id, user.tg_id).run();
      return json(await cycleState(env, user.tg_id, timezone));
    }
    // Препараты (этап 6/P2): справочник курсов. Назначенная дозировка
    // (dosage) — справочно; факт приёма пишется в cycle_med_logs отдельно.
    if (request.method === "POST" && url.pathname === "/api/cycle/med") {
      const name = String(body.name || "").trim().slice(0, 120);
      if (!name) throw new HttpError(400, "Укажите название", "INVALID_NAME");
      const category = body.category ? String(body.category) : null;
      if (category && !CYCLE_MED_CATEGORIES.includes(category)) throw new HttpError(400, "Неизвестная категория", "INVALID_CATEGORY");
      const form = body.form ? String(body.form) : null;
      if (form && !CYCLE_MED_FORMS.includes(form)) throw new HttpError(400, "Неизвестная форма", "INVALID_FORM");
      const today = cycleToday(timezone);
      const start = typeof body.start_date === "string" ? body.start_date : "";
      if (!cycleValidDate(start) || start > today) throw new HttpError(400, "Проверьте дату начала", "INVALID_DATE");
      const end = body.end_date ? String(body.end_date) : null;
      if (end && (!cycleValidDate(end) || end < start || end > today)) throw new HttpError(400, "Проверьте дату окончания", "INVALID_DATE");
      const status = body.status ? String(body.status) : "active";
      if (!CYCLE_MED_STATUS.includes(status)) throw new HttpError(400, "Неизвестный статус", "INVALID_STATUS");
      const str = (v, max) => v ? String(v).slice(0, max) : null;
      const id = body.id ? Number(body.id) : null;
      if (id) {
        const changed = await env.DB.prepare("UPDATE cycle_meds SET name=?,category=?,dosage=?,form=?,schedule=?,start_date=?,end_date=?,status=?,note=?,updated_at=? WHERE id=? AND tg_id=?")
          .bind(name, category, str(body.dosage, 120), form, str(body.schedule, 200), start, end, status, str(body.note, 1000), stamp, id, user.tg_id).run();
        if (!changed.meta.changes) throw new HttpError(404, "Препарат не найден", "NOT_FOUND");
      } else {
        await env.DB.prepare("INSERT INTO cycle_meds(tg_id,name,category,dosage,form,schedule,start_date,end_date,status,note,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
          .bind(user.tg_id, name, category, str(body.dosage, 120), form, str(body.schedule, 200), start, end, status, str(body.note, 1000), stamp, stamp).run();
      }
      return json(await cycleState(env, user.tg_id, timezone));
    }
    if (request.method === "POST" && url.pathname === "/api/cycle/med/delete") {
      const id = Number(body.id);
      if (!Number.isInteger(id)) throw new HttpError(400, "Проверьте препарат", "INVALID_ID");
      const removedMed = await env.DB.prepare("DELETE FROM cycle_meds WHERE id=? AND tg_id=?").bind(id, user.tg_id).run();
      if (Number(removedMed.meta.changes)) {
        await env.DB.prepare("DELETE FROM cycle_med_logs WHERE med_id=? AND tg_id=?").bind(id, user.tg_id).run();
      }
      return json(await cycleState(env, user.tg_id, timezone));
    }
    // Факт приёма препарата: upsert по (med_id, date) — один статус на день.
    // dose_taken — фактическая доза, не путать с назначенной dosage.
    if (request.method === "POST" && url.pathname === "/api/cycle/med-log") {
      const medId = Number(body.med_id);
      const date = typeof body.date === "string" ? body.date : "";
      const status = String(body.status || "");
      if (!Number.isInteger(medId) || !cycleValidDate(date) || date > cycleToday(timezone)) {
        throw new HttpError(400, "Проверьте препарат и дату", "INVALID_DATE");
      }
      if (!["taken", "skipped"].includes(status)) throw new HttpError(400, "Неизвестный статус приёма", "INVALID_STATUS");
      const med = await env.DB.prepare("SELECT id FROM cycle_meds WHERE id=? AND tg_id=?").bind(medId, user.tg_id).first();
      if (!med) throw new HttpError(404, "Препарат не найден", "NOT_FOUND");
      const time = optionalTime(body.time);
      const dose = body.dose_taken ? String(body.dose_taken).slice(0, 120) : null;
      const note = body.note ? String(body.note).slice(0, 500) : null;
      await env.DB.prepare(`INSERT INTO cycle_med_logs(med_id,tg_id,date,time,status,dose_taken,note,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(med_id,date) DO UPDATE SET time=excluded.time, status=excluded.status, dose_taken=excluded.dose_taken, note=excluded.note, updated_at=excluded.updated_at`)
        .bind(medId, user.tg_id, date, time, status, dose, note, stamp, stamp).run();
      return json(await cycleState(env, user.tg_id, timezone));
    }
    if (request.method === "POST" && url.pathname === "/api/cycle/med-log/delete") {
      const medId = Number(body.med_id);
      const date = typeof body.date === "string" ? body.date : "";
      if (!Number.isInteger(medId) || !cycleValidDate(date)) throw new HttpError(400, "Проверьте препарат и дату", "INVALID_DATE");
      await env.DB.prepare("DELETE FROM cycle_med_logs WHERE med_id=? AND tg_id=? AND date=?").bind(medId, user.tg_id, date).run();
      return json(await cycleState(env, user.tg_id, timezone));
    }
    // Экспорт уходит только в личный чат владелицы через бота (chat_id = её tg_id).
    // Лимит: 5 выгрузок в час.
    if (request.method === "POST" && url.pathname === "/api/cycle/export") {
      await rateLimit(env, `cycle-export:${user.tg_id}`, 5, 3600);
      const [periodsRes, logsRes, profileRow, medsRes, medLogsRes, measRes] = await Promise.all([
        env.DB.prepare("SELECT start_date,end_date,end_unknown FROM cycle_periods WHERE tg_id=? ORDER BY start_date ASC, id ASC").bind(user.tg_id).all(),
        env.DB.prepare("SELECT date,flow,clots,energy,mood,symptoms,symptoms_clear,note,sex,sex_count,leakage,pain_score,pain_locations,life_impact,mucus,sleep_hours,sleep_quality,stress,sick,travel,weight_kg,bleeding_details FROM cycle_logs WHERE tg_id=? ORDER BY date ASC, id ASC").bind(user.tg_id).all(),
        env.DB.prepare("SELECT avg_cycle_length,avg_period_length,cycle_length_known,share_enabled,share_level,share_sex,share_mood,share_sleep,share_bbt,share_confirmed,context FROM cycle_profiles WHERE tg_id=?").bind(user.tg_id).first(),
        env.DB.prepare("SELECT id,name,category,dosage,form,schedule,start_date,end_date,status,note FROM cycle_meds WHERE tg_id=? ORDER BY start_date ASC, id ASC").bind(user.tg_id).all(),
        env.DB.prepare("SELECT med_id,date,time,status,dose_taken,note FROM cycle_med_logs WHERE tg_id=? ORDER BY date ASC, id ASC").bind(user.tg_id).all(),
        env.DB.prepare("SELECT id,date,time,kind,value,unit,result,note FROM cycle_measurements WHERE tg_id=? ORDER BY date ASC, id ASC").bind(user.tg_id).all()
      ]);
      const logs = (logsRes.results || []).map(cycleLogFromRow);
      const profile = profileRow || { avg_cycle_length: 28, avg_period_length: 5 };
      const payload = cycleExportPayload({
        profile,
        share: {
          enabled: Number(profileRow?.share_enabled) === 1,
          level: profileRow?.share_level || "phases",
          categories: cycleShareCategories({ sex: profileRow?.share_sex, mood: profileRow?.share_mood, sleep: profileRow?.share_sleep, bbt: profileRow?.share_bbt }),
          confirmed: Number(profileRow?.share_confirmed) === 1
        },
        periods: periodsRes.results || [],
        logs,
        meds: medsRes.results || [],
        med_logs: medLogsRes.results || [],
        measurements: measRes.results || [],
        context: profileRow
      }, new Date(stamp * 1000).toISOString());
      const form = {
        chat_id: String(user.tg_id),
        caption: `Фло: периодов ${payload.periods.length}, записей дня ${payload.logs.length}.`,
        document: new InputFile(new TextEncoder().encode(JSON.stringify(payload, null, 2)), "flo-export.json", { type: "application/json" })
      };
      try {
        await telegramForm(env, "sendDocument", form);
      } catch (error) {
        console.error("cycle export failed", error);
        throw new HttpError(502, "Telegram не принял файл. Попробуйте позже.", "EXPORT_FAILED");
      }
      return json({ ok: true, periods: payload.periods.length, logs: payload.logs.length });
    }
    // Полное удаление данных Фло: периоды, дневник; профиль сбрасывается, шеринг выключается.
    // Двойное подтверждение: в UI (два шага) и в запросе (confirm: "DELETE").
    if (request.method === "POST" && url.pathname === "/api/cycle/delete") {
      if (body.confirm !== "DELETE") throw new HttpError(400, "Подтвердите удаление", "CONFIRM_REQUIRED");
      // Приватность важнее порядка удаления: сначала гарантированно
      // выключаем шаринг и уведомления, чтобы сбой на следующих шагах не
      // оставил партнёру доступ к личным данным.
      await env.DB.prepare("UPDATE cycle_profiles SET share_enabled=0, share_level='phases', share_sex=0, share_mood=0, share_sleep=0, share_bbt=0, share_confirmed=0, share_notify=0, context=NULL, notify_enabled=0, notify_period=0, notify_ovulation=0, notify_fertile=0, notify_delay=0, notify_diary=0, updated_at=? WHERE tg_id=?")
        .bind(stamp, user.tg_id).run();
      for (const table of ["cycle_logs", "cycle_periods", "cycle_med_logs", "cycle_meds", "cycle_measurements"]) {
        await env.DB.prepare(`DELETE FROM ${table} WHERE tg_id=?`).bind(user.tg_id).run();
      }
      // Окончательный сброс настроек — последним запросом.
      await env.DB.prepare("UPDATE cycle_profiles SET avg_cycle_length=28, avg_period_length=5, cycle_length_known=0, share_enabled=0, share_level='phases', share_sex=0, share_mood=0, share_sleep=0, share_bbt=0, share_confirmed=0, context=NULL, notify_enabled=0, notify_period=1, notify_ovulation=1, notify_fertile=1, notify_delay=1, notify_period_days=2, notify_delay_days=3, notify_diary=0, share_notify=0, updated_at=? WHERE tg_id=?").bind(stamp, user.tg_id).run();
      return json(await cycleState(env, user.tg_id, timezone));
    }
    // Мастер настройки: одна запись, после неё onboarded=1. Повторно не проходит.
    if (request.method === "POST" && url.pathname === "/api/cycle/onboard") {
      const current = await env.DB.prepare("SELECT onboarded FROM cycle_profiles WHERE tg_id=?").bind(user.tg_id).first();
      if (Number(current?.onboarded) === 1) throw new HttpError(409, "Настройка Фло уже пройдена", "ALREADY_ONBOARDED");
      const plan = cycleOnboardPlan(body, cycleToday(timezone));
      if (plan.error) {
        const msg = plan.error === "PERIOD_OVERLAP" ? "Месячные пересекаются" : "Проверьте ответы в настройке";
        throw new HttpError(400, msg, plan.error);
      }
      // Конфликты с уже существующими периодами (onboarded=0, но записи
      // могли появиться через API до мастера): последний старт —
      // принципиален, пересечение с ним = 409. Прошлые периоды при
      // конфликте пропускаются и считаются — онбординг не блокируется.
      const existing = (await env.DB.prepare("SELECT start_date,end_date,end_unknown FROM cycle_periods WHERE tg_id=? ORDER BY start_date ASC, id ASC")
        .bind(user.tg_id).all()).results || [];
      const freshStarts = new Set([...plan.previous.map(p => p.start), plan.start]);
      const existingNorm = existing
        .filter(p => !freshStarts.has(p.start_date))
        .map(p => ({ start: p.start_date, end: p.end_date, end_unknown: Number(p.end_unknown) }));
      const lastOverlap = cyclePeriodsOverlapError([...existingNorm, { start: plan.start, end: null, end_unknown: 0 }]);
      if (lastOverlap) throw new HttpError(409, "Месячные пересекаются с уже отмеченными", lastOverlap);
      const kept = [];
      let previousConflicts = 0;
      for (const p of plan.previous) {
        if (cyclePeriodsOverlapError([...existingNorm, p])) previousConflicts += 1;
        else kept.push(p);
      }
      const statements = [
        env.DB.prepare("UPDATE cycle_profiles SET avg_cycle_length=?, avg_period_length=?, cycle_length_known=?, share_enabled=?, share_level=?, share_sex=?, share_mood=?, share_sleep=?, share_bbt=?, share_confirmed=?, onboarded=1, updated_at=? WHERE tg_id=?")
          .bind(
            plan.cycle, plan.periodLen, plan.cycleKnown ? 1 : 0,
            plan.shareEnabled ? 1 : 0, plan.shareLevel,
            plan.shareCategories?.sex || 0, plan.shareCategories?.mood || 0,
            plan.shareCategories?.sleep || 0, plan.shareCategories?.bbt || 0,
            plan.shareEnabled && plan.shareConfirmed ? 1 : 0,
            stamp, user.tg_id
          ),
        // Последняя менструация сохраняется незакрытой: фактическую дату
        // окончания знает только владелица, завершит её в календаре.
        env.DB.prepare(`INSERT INTO cycle_periods(tg_id,start_date,end_date,created_at,updated_at) VALUES(?,?,?,?,?)
          ON CONFLICT(tg_id,start_date) DO UPDATE SET end_date=excluded.end_date, end_unknown=0, updated_at=excluded.updated_at`)
          .bind(user.tg_id, plan.start, null, stamp, stamp)
      ];
      // Прошлые периоды — только вставка: существующая запись с тем же
      // стартом не перезаписывается (DO NOTHING), дублей внутри пакета
      // валидатор уже не допустил.
      for (const p of kept) {
        statements.push(
          env.DB.prepare(`INSERT INTO cycle_periods(tg_id,start_date,end_date,end_unknown,created_at,updated_at) VALUES(?,?,?,?,?,?)
            ON CONFLICT(tg_id,start_date) DO NOTHING`)
            .bind(user.tg_id, p.start, p.end, p.end_unknown, stamp, stamp)
        );
      }
      // Без транзакций порядок обратный: сначала периоды (ON CONFLICT ничего
      // не ломает при повторе), и только в конце профиль помечается
      // onboarded=1 — сбой импорта не оставит «пройденный» мастер с дырами.
      const profileStatement = statements[0];
      const periodResults = [];
      for (const statement of statements.slice(1)) {
        try {
          periodResults.push(await statement.run());
        } catch (error) {
          if (String(error?.message || "").includes("PERIOD_OVERLAP")) throw new HttpError(409, "Месячные пересекаются с уже отмеченными", "PERIOD_OVERLAP");
          throw error;
        }
      }
      await profileStatement.run();
      const imported = periodResults.slice(1).filter((r) => Number(r.meta?.changes) > 0).length;
      const state = await cycleState(env, user.tg_id, timezone);
      return json({ ...state, previous_imported: imported, previous_skipped: plan.previous.length - imported });
    }
    if (request.method === "GET" && url.pathname === "/api/cycle/stats") {
      const today = cycleToday(timezone);
      // Фильтр периода: 3/6/12 месяцев (P2), по умолчанию 12.
      const monthsRaw = Number(url.searchParams.get("months") || 12);
      const months = [3, 6, 12].includes(monthsRaw) ? monthsRaw : 12;
      const cutoff = cycleMonthsAgo(today, months);
      // Периоды догружаются с запасом 60 дней: длина цикла, начавшегося до
      // границы, требует следующего старта внутри диапазона. В саму
      // статистику циклы до границы не попадают (opts.from, переработка 10.3).
      const [periodsRes, logsRes, profileRow, measRes, medRows, medLogRows] = await Promise.all([
        env.DB.prepare("SELECT start_date,end_date,end_unknown FROM cycle_periods WHERE tg_id=? AND start_date>=? ORDER BY start_date ASC, id ASC")
          .bind(user.tg_id, cycleDateStr(cycleDayNum(cutoff) - 60)).all(),
        env.DB.prepare("SELECT date,flow,clots,mood,energy,symptoms,symptoms_clear,note,sex,sex_count,leakage,pain_score,pain_locations,life_impact,mucus,sleep_hours,sleep_quality,stress,sick,travel,weight_kg,bleeding_details FROM cycle_logs WHERE tg_id=? AND date>=? ORDER BY date ASC, id ASC")
          .bind(user.tg_id, cutoff).all(),
        env.DB.prepare("SELECT avg_cycle_length,avg_period_length FROM cycle_profiles WHERE tg_id=?").bind(user.tg_id).first(),
        env.DB.prepare("SELECT date,time,kind,value,unit,result,note FROM cycle_measurements WHERE tg_id=? AND date>=? ORDER BY date ASC, id ASC")
          .bind(user.tg_id, cutoff).all(),
        env.DB.prepare("SELECT id,name,status,start_date,end_date FROM cycle_meds WHERE tg_id=? ORDER BY start_date ASC, id ASC").bind(user.tg_id).all(),
        env.DB.prepare("SELECT med_id,date,status FROM cycle_med_logs WHERE tg_id=? AND date>=? ORDER BY date ASC, id ASC").bind(user.tg_id, cutoff).all()
      ]);
      const logs = (logsRes.results || []).map(cycleLogFromRow);
      const profileDefaults = profileRow || { avg_cycle_length: 28, avg_period_length: 5 };
      const stats = cycleStats(periodsRes.results || [], logs, today, profileDefaults, { from: cutoff });
      // Расширенная аналитика по выбранным данным (переработка 10.5).
      stats.insights = cycleInsights(logs, measRes.results || []);
      // Препараты: фактические отметки приёма за период (переработка 10.5,
      // раздел «Препараты»).
      stats.meds = (medRows.results || []).map(m => {
        const marks = (medLogRows.results || []).filter(l => l.med_id === m.id);
        return {
          id: m.id, name: m.name, status: m.status || "active",
          taken: marks.filter(l => l.status === "taken").length,
          skipped: marks.filter(l => l.status === "skipped").length
        };
      });
      // Этап 6/P2 + графики: дневной ряд для временных графиков и измерения.
      // Поля самочувствия (настроение/энергия/сон/стресс) — для графика
      // динамики по дням (Новый план графиков §8); только фактические отметки.
      stats.daily = logs.map(l => ({
        date: l.date, flow: l.flow, pain_score: l.pain_score,
        mood: l.mood || null, energy: l.energy || null,
        sleep_hours: l.sleep_hours ?? null, sleep_quality: l.sleep_quality || null,
        stress: l.stress || null
      }));
      stats.measurements = (measRes.results || []).map(m => ({
        date: m.date, time: m.time || null, kind: m.kind,
        value: m.value ?? null, unit: m.unit || null, result: m.result || null
      }));
      return json(stats);
    }
    // Редактирование прошлого периода: меняем даты существующей записи (не новые).
    if (request.method === "PATCH" && url.pathname === "/api/cycle/period") {
      const original = typeof body.original_start === "string" ? body.original_start : "";
      const start = typeof body.start === "string" ? body.start : "";
      const end = body.end ? String(body.end) : null;
      const today = cycleToday(timezone);
      if (!cycleValidDate(original) || !cycleValidDate(start) || start > today
        || (end && (!cycleValidDate(end) || end < start || end > today))) {
        throw new HttpError(400, "Проверьте даты месячных", "INVALID_DATE");
      }
      // Единый предел длительности с POST и импортом (переработка 7).
      if (end && cycleDayNum(end) - cycleDayNum(start) + 1 > CYCLE_PERIOD_MAX_DAYS) {
        throw new HttpError(400, `Менструация дольше ${CYCLE_PERIOD_MAX_DAYS} дней — проверьте даты; длительное кровотечение лучше обсудить с врачом`, "INVALID_PERIOD");
      }
      // Редактирование не должно создавать пересечение с соседними периодами
      // или второй открытый период.
      const existing = (await env.DB.prepare("SELECT id,start_date,end_date,end_unknown FROM cycle_periods WHERE tg_id=? ORDER BY start_date ASC, id ASC")
        .bind(user.tg_id).all()).results || [];
      const otherEnd = end || null;
      const target = existing.find(p => p.start_date === original);
      // Явная дата окончания снимает флаг «конец неизвестен»; без даты флаг
      // сохраняется — иначе стёртая дата конца превращала бы запись в
      // «открытую» и ломала бы фазу/прогноз.
      const newUnknown = end ? 0 : (target && Number(target.end_unknown) ? 1 : 0);
      const merged = [
        ...existing.filter(p => p.start_date !== original)
          .map(p => ({ start: p.start_date, end: p.end_date, end_unknown: Number(p.end_unknown) })),
        { start, end: otherEnd, end_unknown: newUnknown }
      ];
      const overlap = cyclePeriodsOverlapError(merged);
      if (overlap) {
        throw new HttpError(409, "Месячные пересекаются с уже отмеченными", overlap);
      }
      let changed;
      try {
        // Условие в самом UPDATE: редактируемая запись исключается по исходной
        // дате, поэтому сдвиг старта не конфликтует сам с собой. Триггер
        // миграции 0056 — второй барьер для конкурентных записей.
        changed = await env.DB.prepare(`UPDATE cycle_periods SET start_date=?, end_date=?, end_unknown=?, updated_at=?
          WHERE tg_id=? AND start_date=? AND NOT EXISTS (
            SELECT 1 FROM cycle_periods old
            WHERE old.tg_id=? AND old.start_date<>?
              AND old.start_date <= COALESCE(?, CASE WHEN ?=1 THEN
                (SELECT date(MIN(p.start_date),'-1 day') FROM cycle_periods p WHERE p.tg_id=? AND p.start_date>?) ELSE '9999-12-31' END)
              AND COALESCE(old.end_date, CASE WHEN old.end_unknown=1 THEN date(?, '-1 day') ELSE '9999-12-31' END) >= ?
          )`)
          .bind(start, end, newUnknown, stamp, user.tg_id, original,
            user.tg_id, original, end, newUnknown, user.tg_id, start, start, start).run();
      } catch (error) {
        if (String(error?.message || error).includes("PERIOD_OVERLAP")) {
          throw new HttpError(409, "Месячные пересекаются с уже отмеченными", "PERIOD_OVERLAP");
        }
        throw new HttpError(409, "Месячные с этой датой уже есть", "PERIOD_EXISTS");
      }
      if (!changed.meta.changes) throw new HttpError(404, "Такого периода нет", "NOT_FOUND");
      return json(await cycleState(env, user.tg_id, timezone));
    }
    if (request.method === "POST" && url.pathname === "/api/cycle/period/delete") {
      const start = typeof body.start === "string" ? body.start : "";
      if (!cycleValidDate(start)) throw new HttpError(400, "Проверьте дату", "INVALID_DATE");
      await env.DB.prepare("DELETE FROM cycle_periods WHERE tg_id=? AND start_date=?").bind(user.tg_id, start).run();
      return json(await cycleState(env, user.tg_id, timezone));
    }
    if (request.method === "PATCH" && url.pathname === "/api/cycle/share-notify") {
      if (typeof body.enabled !== "boolean") throw new HttpError(400, "Проверьте настройку уведомлений партнёра", "INVALID_NOTIFY");
      await env.DB.prepare("UPDATE cycle_profiles SET share_notify=?, updated_at=? WHERE tg_id=?")
        .bind(body.enabled ? 1 : 0, stamp, user.tg_id).run();
      return json(await cycleState(env, user.tg_id, timezone));
    }
    if (request.method === "PATCH" && url.pathname === "/api/cycle/notify") {
      const sets = [];
      const values = [];
      for (const key of ["enabled", "period", "ovulation", "fertile", "delay", "diary"]) {
        if (body[key] === undefined) continue;
        if (typeof body[key] !== "boolean") throw new HttpError(400, "Проверьте настройку напоминаний", "INVALID_NOTIFY");
        sets.push(`${NOTIFY_COLUMNS[key]}=?`);
        values.push(body[key] ? 1 : 0);
      }
      for (const [key, min, max] of [["period_days", 1, 5], ["delay_days", 1, 7]]) {
        if (body[key] === undefined) continue;
        const n = Number(body[key]);
        if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, "Проверьте настройку напоминаний", "INVALID_NOTIFY");
        sets.push(`${NOTIFY_COLUMNS[key]}=?`);
        values.push(n);
      }
      if (!sets.length) throw new HttpError(400, "Нечего менять", "INVALID_NOTIFY");
      await env.DB.prepare(`UPDATE cycle_profiles SET ${sets.join(", ")}, updated_at=? WHERE tg_id=?`)
        .bind(...values, stamp, user.tg_id).run();
      return json(await cycleState(env, user.tg_id, timezone));
    }
    // Настройка общего доступа (переработка P0): главный выключатель +
    // отдельные категории {sex, mood, sleep, bbt} + подтверждение состава.
    // Выключение любой категории немедленно прекращает передачу именно её;
    // главный выключатель — передачу целиком. Состав подтверждается явно
    // (confirmed), до подтверждения партнёру передаётся только календарь.
    if (request.method === "PATCH" && url.pathname === "/api/cycle/share") {
      if (typeof body.enabled !== "boolean") throw new HttpError(400, "Проверьте настройку шеринга", "INVALID_SHARE");
      // Порядок значений обязан совпадать с порядком «?»: updated_at идёт
      // вторым в SQL, поэтому stamp кладётся вторым сразу (иначе все
      // последующие значения съезжают и share_confirmed получает timestamp).
      const sets = ["share_enabled=?", "updated_at=?"];
      const values = [body.enabled ? 1 : 0, stamp];
      if (body.categories !== undefined) {
        if (!body.categories || typeof body.categories !== "object" || Array.isArray(body.categories)) {
          throw new HttpError(400, "Проверьте категории общего доступа", "INVALID_SHARE");
        }
        for (const key of CYCLE_SHARE_CATEGORIES) {
          const v = body.categories[key];
          if (v === undefined) continue;
          if (typeof v !== "boolean") throw new HttpError(400, "Категории общего доступа — булевы флаги", "INVALID_SHARE");
          sets.push(`${CYCLE_SHARE_COLUMNS[key]}=?`);
          values.push(v ? 1 : 0);
        }
        // Изменение состава сбрасывает подтверждение: партнёр не получает
        // новые категории без явного повторного согласия. Явное
        // confirmed=true в том же запросе (кнопка подтверждения) — выше силой.
        if (body.confirmed === undefined) {
          sets.push("share_confirmed=?");
          values.push(0);
        }
      }
      if (body.confirmed !== undefined) {
        if (typeof body.confirmed !== "boolean") throw new HttpError(400, "Подтверждение — булево", "INVALID_SHARE");
        sets.push("share_confirmed=?");
        values.push(body.confirmed ? 1 : 0);
      }
      values.push(user.tg_id);
      await env.DB.prepare(`UPDATE cycle_profiles SET ${sets.join(", ")} WHERE tg_id=?`).bind(...values).run();
      return json(await cycleState(env, user.tg_id, timezone));
    }
    if (request.method === "PATCH" && url.pathname === "/api/cycle/profile") {
      const cycle = Number(body.avg_cycle_length);
      const period = Number(body.avg_period_length);
      if (!Number.isInteger(cycle) || cycle < 20 || cycle > 45 || !Number.isInteger(period) || period < 2 || period > 10) {
        throw new HttpError(400, "Проверьте длину цикла и месячных", "INVALID_CYCLE");
      }
      // Пользователь задал значения сам — фиксируем это как известное, чтобы
      // отличать личную норму от подставленного по умолчанию 28 (аудит 3.1.D).
      await env.DB.prepare("UPDATE cycle_profiles SET avg_cycle_length=?, avg_period_length=?, cycle_length_known=1, updated_at=? WHERE tg_id=?")
        .bind(cycle, period, stamp, user.tg_id).run();
      return json(await cycleState(env, user.tg_id, timezone));
    }
    // Контекст цикла (переработка 5.1): необязательные сведения, влияющие на
    // применимость календарных прогнозов. Не медицинская анкета: флаги только
    // ограничивают уверенность прогнозов и добавляют оговорки.
    if (request.method === "PATCH" && url.pathname === "/api/cycle/context") {
      if (!body.context || typeof body.context !== "object" || Array.isArray(body.context)) {
        throw new HttpError(400, "Проверьте контекст цикла", "INVALID_CONTEXT");
      }
      const clean = {};
      for (const key of CYCLE_CONTEXT_KEYS) {
        const v = body.context[key];
        if (v === undefined) continue;
        if (typeof v !== "boolean") throw new HttpError(400, "Контекст — булевы флаги", "INVALID_CONTEXT");
        if (v) clean[key] = true;
      }
      await env.DB.prepare("UPDATE cycle_profiles SET context=?, updated_at=? WHERE tg_id=?")
        .bind(JSON.stringify(clean), stamp, user.tg_id).run();
      return json(await cycleState(env, user.tg_id, timezone));
    }
    throw new HttpError(404, "Такого раздела Фло нет", "NOT_FOUND");
  }
  if (request.method === "POST" && url.pathname === "/api/gender") {
    validateSchema(body, { gender: { type: "string", required: true, enum: ["male", "female"], errorCode: "INVALID_GENDER" } });
    // Пол задаётся один раз — при первом входе, гейтом до онбординга —
    // и больше не меняется (решение владельца 2026-11-23): блока смены в
    // настройках больше нет, сервер отвергает повторную установку.
    if (user.gender) {
      throw new HttpError(409, "Пол уже задан и не меняется", "GENDER_IMMUTABLE");
    }
    const gender = clean(body.gender);
    await env.DB.prepare("UPDATE users SET gender = ?, updated_at = ? WHERE tg_id = ?").bind(gender, now(), user.tg_id).run();
    return json(await state(env, user.tg_id));
  }
  // Персональные настройки (карточка «Настройки» на вкладке «Наша пара»):
  // время сводок, их вкл/выкл и акцентный цвет. Доступно и без пары.
  async function saveSettings() {
    validateSchema(body, {
      accent_color: { type: "string" },
      digest_time: { type: "string" },
      digest_enabled: { type: "boolean" },
      dates_digest_time: { type: "string" },
      dates_digest_enabled: { type: "boolean" },
      weekly_digest_time: { type: "string" },
      weekly_digest_enabled: { type: "boolean" },
      weekly_digest_day: { type: "string", enum: ["sun", "mon"] },
      show_avatar: { type: "boolean" },
      show_cycle_calendar: { type: "boolean" },
      display_name: { type: "string" },
      partner_name: { type: "string" }
    });
    const updates = [];
    const values = [];
    if (body?.accent_color !== undefined) {
      if (body.accent_color !== null && !ACCENT_KEYS.includes(body.accent_color)) {
        throw new HttpError(400, "Неизвестный акцентный цвет", "INVALID_ACCENT");
      }
      updates.push("accent_color=?");
      values.push(body.accent_color);
    }
    // Переключатель «Отображение аватара»: false — буквы вместо фото профиля.
    if (body?.show_avatar !== undefined) {
      if (typeof body.show_avatar !== "boolean") throw new HttpError(400, "Флаг включённости должен быть булевым", "INVALID_SETTING");
      updates.push("show_avatar=?");
      values.push(body.show_avatar ? 1 : 0);
    }
    // «Месячные в основном календаре»: boolean → 0/1, NULL не принимаем —
    // «не задано» живёт только до первого явного выбора пользователя.
    if (body?.show_cycle_calendar !== undefined) {
      if (typeof body.show_cycle_calendar !== "boolean") throw new HttpError(400, "Флаг включённости должен быть булевым", "INVALID_SETTING");
      updates.push("show_cycle_calendar=?");
      values.push(body.show_cycle_calendar ? 1 : 0);
    }
    // Личное имя пользователя: null/пустая строка оставляет имя из Telegram,
    // не пустая — обрезается и ограничивается 80 кодовыми точками.
    if (body?.display_name !== undefined) {
      const name = body.display_name === null ? "" : clean(body.display_name);
      if (Array.from(name).length > 80) {
        throw new HttpError(400, "Ваше имя: не больше 80 символов", "INVALID_NAME");
      }
      updates.push("custom_name=?");
      values.push(name || null);
    }
    // Личное имя партнёра: null/пустая строка сбрасывает на имя из Telegram,
    // не пустая — обрезается и ограничивается 80 кодовыми точками (как
    // displayName, чтобы эмодзи не растянули бюджет UTF-16).
    if (body?.partner_name !== undefined) {
      const name = body.partner_name === null ? "" : clean(body.partner_name);
      if (Array.from(name).length > 80) {
        throw new HttpError(400, "Имя партнёра: не больше 80 символов", "INVALID_NAME");
      }
      updates.push("partner_custom_name=?");
      values.push(name ? name : null);
    }
    for (const [timeColumn, enabledColumn, enabledKey] of [
      ["digest_time", "digest_enabled", "digest_enabled"],
      ["dates_digest_time", "dates_digest_enabled", "dates_digest_enabled"],
      ["weekly_digest_time", "weekly_digest_enabled", "weekly_digest_enabled"]
    ]) {
      if (body?.[timeColumn] !== undefined) {
        if (body[timeColumn] !== null && !/^([01]\d|2[0-3]):[0-5]\d$/.test(clean(body[timeColumn]))) {
          throw new HttpError(400, "Время указывается в формате ЧЧ:ММ", "INVALID_TIME");
        }
        updates.push(`${timeColumn}=?`);
        values.push(body[timeColumn] === null ? null : clean(body[timeColumn]));
      }
      if (body?.[enabledKey] !== undefined) {
        if (typeof body[enabledKey] !== "boolean") throw new HttpError(400, "Флаг включённости должен быть булевым", "INVALID_SETTING");
        updates.push(`${enabledColumn}=?`);
        values.push(body[enabledKey] ? 1 : 0);
      }
    }
    if (body?.weekly_digest_day !== undefined) {
      const day = clean(body.weekly_digest_day);
      if (day !== "sun" && day !== "mon") throw new HttpError(400, "День сводки — воскресенье или понедельник", "INVALID_SETTING");
      updates.push("weekly_digest_day=?");
      values.push(day);
    }
    if (!updates.length) throw new HttpError(400, "Нет настроек для сохранения", "EMPTY_SETTINGS");
    updates.push("updated_at=?");
    values.push(now(), user.tg_id);
    await env.DB.prepare(`UPDATE users SET ${updates.join(", ")} WHERE tg_id=?`).bind(...values).run();
    // Смена акцента: актуальные HTML Widgets уведомлений перекрашиваются
    // через chat_data + chatDataChanged (код Widget неизменяем). Best-effort:
    // сбой Telegram API не должен ломать сохранение настройки.
    if (body?.accent_color !== undefined) {
      try {
        await syncWidgetAccents(env, user.tg_id, body.accent_color);
      } catch (syncError) {
        console.error("widget accent sync failed", syncError);
      }
    }
    return json(await state(env, user.tg_id));
  }
  if (request.method === "POST" && url.pathname === "/api/settings") {
    return saveSettings();
  }

  const pair = await membership(env, user.tg_id);
  if (!pair) throw new HttpError(409, "Сначала создайте или соедините пространство", "NO_PAIR");
  // Партнёр вышел (awaiting_return=1): пространство «в ожидании возвращения».
  // Контент заморожен — добавлять, менять и удалять нельзя до возврата
  // партнёра. Остаются доступны чтение (GET) и личное: настройки, часовой
  // пояс, экспорт, выход. Свежая пара без партнёра (awaiting_return=0)
  // ведёт себя как раньше.
  const SOLO_ALLOWED_PATHS = new Set(["/api/pair/leave", "/api/settings", "/api/pair/timezone", "/api/data/export", "/api/data/import"]);
  // Личные журналы не принадлежат пространству пары: заметки, здоровье и
  // трекер Фло хранятся по tg_id и остаются доступными, пока партнёр не
  // вернулся (иначе владелица не может отметить месячные или приём).
  const SOLO_ALLOWED_PREFIXES = ["/api/notes", "/api/health/", "/api/cycle/", "/api/vault", "/api/documents"];
  const soloAllowedPath = SOLO_ALLOWED_PATHS.has(url.pathname)
    || SOLO_ALLOWED_PREFIXES.some((prefix) => url.pathname === prefix || url.pathname.startsWith(prefix));
  if (Number(pair.awaiting_return) === 1 && request.method !== "GET" && !soloAllowedPath) {
    throw new HttpError(403, "Партнёр вышел из пространства — изменения будут доступны после его возвращения", "PARTNER_ABSENT");
  }
  if (request.method === "GET" && url.pathname === "/api/archive") {
    const type = String(url.searchParams.get("type") || "");
    const page = Math.min(500, Math.max(0, Math.floor(Number(url.searchParams.get("page")) || 0)));
    return json(await archivePage(env, pair, type, page, user));
  }
  // Подсказки IMDb для диалога «Добавить фильм»: как в поисковике —
  // пользователь печатает, воркер возвращает до 8 совпадений (фильмы/сериалы).
  if (request.method === "GET" && url.pathname === "/api/movies/search") {
    await rateLimit(env, `ms:${user.tg_id}`, 30, 60);
    return json({ results: await imdbSearch(url.searchParams.get("q"), env) });
  }
  // Детали карточки «Кино»: описание, актёры, все жанры и прочее — окно
  // открывается тапом по карточке. Первый запрос собирает и кеширует данные.
  const movieDetailsMatch = request.method === "GET" && url.pathname.match(/^\/api\/movies\/(\d+)\/details$/);
  if (movieDetailsMatch) {
    const movieId = Number(movieDetailsMatch[1]);
    if (!positiveId(movieId)) throw new HttpError(400, "Некорректный идентификатор", "INVALID_ID");
    return json({ details: await movieDetailsFor(env, pair.id, movieId) });
  }
  // Состав сериала для диалога «Остановились»: сезоны и серии из TMDB.
  const movieResumeOptionsMatch = request.method === "GET" && url.pathname.match(/^\/api\/movies\/(\d+)\/resume-options$/);
  if (movieResumeOptionsMatch) {
    const movieId = Number(movieResumeOptionsMatch[1]);
    if (!positiveId(movieId)) throw new HttpError(400, "Некорректный идентификатор", "INVALID_ID");
    await rateLimit(env, `mr:${user.tg_id}`, 30, 60);
    return json(await movieResumeOptionsFor(env, pair.id, movieId));
  }
  // История пополнений копилки: открывается тапом по карточке. Имя автора
  // подставляем с учётом личного имени партнёра просматривающего.
  const savingHistoryMatch = request.method === "GET" && url.pathname.match(/^\/api\/savings\/(\d+)\/history$/);
  if (savingHistoryMatch) {
    const savingId = Number(savingHistoryMatch[1]);
    if (!positiveId(savingId)) throw new HttpError(400, "Некорректный идентификатор", "INVALID_ID");
    await ensureSavingVisible(env, pair, user, savingId);
    // PD-SAVINGS-001: история догружается страницами по STATE_ACTIVE_LIMIT.
    const page = Math.max(0, Number(url.searchParams.get("page") || 0) || 0);
    const offset = page * STATE_ACTIVE_LIMIT;
    const deposits = await env.DB.prepare(`SELECT d.tg_id,d.amount,d.created_at,u.display_name FROM savings_deposits d
      LEFT JOIN users u ON u.tg_id=d.tg_id WHERE d.saving_id=? ORDER BY d.created_at DESC, d.id DESC LIMIT ? OFFSET ?`)
      .bind(savingId, STATE_ACTIVE_LIMIT + 1, offset).all();
    const rows = deposits.results || [];
    const hasMore = rows.length > STATE_ACTIVE_LIMIT;
    if (hasMore) rows.pop();
    const override = clean(user.partner_custom_name) || null;
    const ownName = clean(user.custom_name) || null;
    for (const row of rows) {
      // Личные имена — зеркально state(): партнёру — свой оверрайд,
      // своим пополнениям — собственное личное имя.
      if (override && Number(row.tg_id) !== Number(user.tg_id)) row.display_name = override;
      if (ownName && Number(row.tg_id) === Number(user.tg_id)) row.display_name = ownName;
    }
    return json({ deposits: rows, hasMore, page });
  }
  if (request.method === "POST" && url.pathname === "/api/pair/leave") {
    await leavePair(env, pair, url, ctx);
    return json(await state(env, user.tg_id));
  }
  // Часовой пояс пары общий: от него считаются календарь, локальный день
  // ритуала, напоминания и сами события. Личные пояса (users.timezone,
  // синхронизируются с устройства) задают только момент доставки сводок —
  // клиент рядом с каноничным временем показывает конверсию «для вас».
  if (request.method === "POST" && url.pathname === "/api/pair/timezone") {
    validateSchema(body, { timezone: { type: "string", required: true, maxLength: 64 } });
    if (!validTimeZone(clean(body.timezone))) throw new HttpError(400, "Неизвестный часовой пояс", "INVALID_TIMEZONE");
    await env.DB.prepare("UPDATE pairs SET timezone=?, updated_at=? WHERE id=?")
      .bind(clean(body.timezone), now(), pair.id).run();
    return json(await state(env, user.tg_id));
  }
  // Рандом мест и фильмов: выпавшая карточка хранится в паре, поэтому оба
  // участника видят один и тот же результат, пока кто-то не нажмёт
  // «Закрыть» (id=null) или пока выбранная запись не уходит из выдачи
  // (stale-проверка на клиенте тоже гасит карточку).
  if (request.method === "POST" && url.pathname === "/api/pair/pick") {
    const PICK_FIELDS = { place: ["place_pick_id", "places"], movie: ["movie_pick_id", "movies"] };
    const sets = [];
    const binds = [];
    for (const [key, [column, table]] of Object.entries(PICK_FIELDS)) {
      if (body?.[key] === undefined) continue;
      let pickId = null;
      if (body[key] !== null) {
        pickId = Number(body[key]);
        if (!Number.isInteger(pickId) || pickId <= 0) {
          throw new HttpError(400, "Некорректный идентификатор", "INVALID_ID");
        }
        const exists = await env.DB.prepare(`SELECT 1 AS ok FROM ${table} WHERE id=? AND pair_id=?`)
          .bind(pickId, pair.id).first();
        if (!exists) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
      }
      sets.push(`${column}=?`);
      binds.push(pickId);
    }
    if (!sets.length) throw new HttpError(400, "Нечего обновлять", "INVALID_PICK");
    await env.DB.prepare(`UPDATE pairs SET ${sets.join(",")}, updated_at=? WHERE id=?`)
      .bind(...binds, now(), pair.id).run();
    return json(await state(env, user.tg_id));
  }
  // Экспорт данных: бот запрашивающему партнёру высылается один JSON-файл —
  // машиночитаемый конверт с выбранными разделами, его же читает импорт
  // (buildExportEnvelope). Личные даты партнёра не включаются — фильтры
  // как в UI.
  //
  // Вспомогательные сборщики секций, которым мало одной строки SQL.
  // История взносов одной пачкой: Map(saving_id → [взносы]). Отдельный
  // запрос на каждую копилку дал бы N+1 при десятках копилок. Serverless SQLite разрешает
  // не больше 100 bound-параметров на запрос, поэтому id идут порциями.
  async function savingDepositsById(ids) {
    const map = new Map();
    const savingIds = ids.filter((id) => Number.isInteger(id) && id > 0);
    for (let start = 0; start < savingIds.length; start += 90) {
      const chunk = savingIds.slice(start, start + 90);
      const rows = (await env.DB.prepare(`SELECT d.saving_id,d.tg_id,d.amount,d.created_at,u.display_name AS author
        FROM savings_deposits d LEFT JOIN users u ON u.tg_id=d.tg_id
        WHERE d.saving_id IN (${chunk.map(() => "?").join(",")})
        ORDER BY d.created_at ASC, d.id ASC`).bind(...chunk).all()).results || [];
      for (const row of rows) {
        const key = Number(row.saving_id);
        const list = map.get(key) || [];
        list.push({
          amount: Number(row.amount) || 0,
          tg_id: Number(row.tg_id) || null,
          author: clean(row.author) || "Партнёр",
          created_at: row.created_at
        });
        map.set(key, list);
      }
    }
    return map;
  }
  // Строки «группы кино» (одна на часть) собираются в группы с массивом
  // items в сохранённом порядке: импорту нужен состав, а не плоский список.
  function groupMovieRows(rows) {
    const groups = new Map();
    for (const row of rows) {
      let group = groups.get(row.group_id);
      if (!group) {
        group = {
          id: row.group_id,
          title: row.title,
          group_type: row.group_type,
          created_at: row.group_created_at,
          items: []
        };
        groups.set(row.group_id, group);
      }
      group.items.push(row.movie);
    }
    return [...groups.values()];
  }
  async function exportData() {
    await rateLimit(env, `export:${user.tg_id}`, 5, 3600);
    const sections = exportSections(body);
    // Фло — личные данные владелицы: в общий экспорт попадает только её.
    if (sections.cycle && user.gender !== "female") {
      throw new HttpError(403, "Фло доступен только владелице календаря", "FORBIDDEN");
    }
    const counts = {};
    const payload = {};
    for (const [key, scope] of Object.entries(sections)) {
      // Копилки и группы кино собираются из нескольких строк (или требуют
      // доп. запроса), поэтому обрабатываются отдельно от общего цикла.
      if (key === "savings") {
        const rows = (await env.DB.prepare(EXPORT_SQL.savings(scope))
          .bind(...exportSectionBinds(key, scope, pair.id, user.tg_id)).all()).results || [];
        const deposits = await savingDepositsById(rows.map((row) => Number(row.id)));
        payload[key] = rows.map((row) => ({
          ...EXPORT_ROW_MAPPERS.savings(row),
          deposits: deposits.get(Number(row.id)) || []
        }));
        counts[key] = payload[key].length;
        continue;
      }
      if (key === "movie_groups") {
        const rows = (await env.DB.prepare(EXPORT_SQL.movie_groups())
          .bind(...exportSectionBinds(key, scope, pair.id, user.tg_id)).all()).results || [];
        payload[key] = groupMovieRows(rows.map(EXPORT_ROW_MAPPERS.movie_groups));
        counts[key] = payload[key].length;
        continue;
      }
      let query = EXPORT_SQL[key](scope);
      let rows;
      try {
        rows = (await env.DB.prepare(query)
          .bind(...exportSectionBinds(key, scope, pair.id, user.tg_id)).all()).results || [];
      } catch (error) {
        if (key !== "memories" || !isMissingPhotoSchemaError(error)) throw error;
        rows = (await env.DB.prepare(query.replace("m.photo_id", "NULL AS photo_id"))
          .bind(...exportSectionBinds(key, scope, pair.id, user.tg_id)).all()).results || [];
      }
      payload[key] = rows.map(EXPORT_ROW_MAPPERS[key]);
      counts[key] = rows.length;
    }
    const summary = Object.entries(counts).map(([key, n]) => `${EXPORT_LABELS[key]}: ${n}`).join(", ");
    // PD-EXPORT-001: связь поездки с копилкой восстанавливается только вместе
    // с копилкой из этого же файла. Если выбранный состав её не включает
    // (раздел «Копилки» не выбран или копилка вне состава), честно считаем
    // такие поездки — клиент покажет предупреждение, а не молчаливую потерю.
    const warnings = [];
    const exportedSavingKeys = new Set((payload.savings || []).map((row) => row.key));
    const unlinkedTrips = (payload.trips || [])
      .filter((trip) => trip.saving_key && !exportedSavingKeys.has(trip.saving_key)).length;
    if (unlinkedTrips) warnings.push({ code: "TRIPS_SAVINGS_UNLINKED", count: unlinkedTrips });
    const form = {
      chat_id: String(user.tg_id),
      caption: `Экспорт данных — ${summary}.`,
      document: new InputFile(new TextEncoder().encode(JSON.stringify(buildExportEnvelope(APP_VERSION, payload))), "Экспорт.json", { type: "application/json" }),
      get(key) { return this[key] ?? null; }
    };
    try {
      await telegramForm(env, "sendDocument", form);
    } catch (error) {
      // Отказ выгрузки не должен выглядеть успехом — показываем ошибку явно.
      console.error("data export failed", error);
      throw new HttpError(502, "Telegram не принял файл «Экспорт». Попробуйте позже.", "EXPORT_FAILED");
    }
    return json(warnings.length ? { ok: true, counts, warnings } : { ok: true, counts });
  }
  // Импорт данных: читает JSON-конверт экспорта (buildExportEnvelope),
  // валидирует каждую строку и вставляет выбранные пользователем секции.
  // Два прохода: сначала валидация всего файла (ничего не пишется) — битая
  // строка отменяет импорт целиком; затем вставка. Дубли по уникальным
  // индексам (кино, Фло) не роняют импорт — уходят в skipped. Автором
  // импортированных записей становится текущий пользователь; настройки
  // записей (приватность, время, напоминания, точки просмотра) берутся
  // из файла.
  async function importData() {
    await rateLimit(env, `import:${user.tg_id}`, 5, 3600);
    const raw = body?.sections;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new HttpError(400, "В файле нет разделов для импорта", "INVALID_IMPORT");
    }
    const requested = {};
    for (const [key, rows] of Object.entries(raw)) {
      if (!EXPORT_SECTIONS[key]) throw new HttpError(400, "Неизвестный раздел импорта", "INVALID_IMPORT");
      if (!Array.isArray(rows)) throw new HttpError(400, "Некорректный раздел импорта", "INVALID_IMPORT");
      if (rows.length) requested[key] = rows;
    }
    if (!Object.keys(requested).length) {
      throw new HttpError(400, "В файле нет записей для импорта", "INVALID_IMPORT");
    }
    // Фло — личные данные владелицы, как в экспорте.
    if (requested.cycle && user.gender !== "female") {
      throw new HttpError(403, "Фло доступен только владелице календаря", "FORBIDDEN");
    }

    // --- чтение строки файла: строго и с понятными ошибками ---
    const rowText = (row, key, { label = "Значение", max = 2048, required = false } = {}) => {
      const value = String(row?.[key] ?? "").trim();
      if (!value) {
        if (required) throw new HttpError(400, `Файл повреждён: не заполнено «${label}»`, "INVALID_ROW");
        return null;
      }
      if ([...value].length > max) {
        throw new HttpError(400, `Файл повреждён: «${label}» длиннее ${max} символов`, "INVALID_ROW");
      }
      return value;
    };
    const rowBool = (row, key) => (row?.[key] === true || row?.[key] === 1 ? 1 : 0);
    const rowDate = (row, key, { label = "Дата", required = false } = {}) => {
      const value = String(row?.[key] ?? "").trim();
      if (!value) {
        if (required) throw new HttpError(400, `Файл повреждён: не заполнено «${label}»`, "INVALID_ROW");
        return null;
      }
      if (!validDate(value)) throw new HttpError(400, `Файл повреждён: «${label}» — не дата`, "INVALID_ROW");
      return value;
    };
    const rowStamp = (row) => {
      const value = Number(row?.created_at);
      return Number.isInteger(value) && value > 0 ? value : now();
    };
    const rowInt = (row, key, { label, min, max }) => {
      const value = row?.[key];
      if (value === undefined || value === null || value === "") return null;
      const num = Number(value);
      if (!Number.isFinite(num) || num < min || num > max) {
        throw new HttpError(400, `Файл повреждён: «${label}» вне диапазона`, "INVALID_ROW");
      }
      return Math.round(num);
    };
    const rowReal = (row, key, { label, min, max }) => {
      const value = row?.[key];
      if (value === undefined || value === null || value === "") return null;
      const num = Number(value);
      if (!Number.isFinite(num) || num < min || num > max) {
        throw new HttpError(400, `Файл повреждён: «${label}» вне диапазона`, "INVALID_ROW");
      }
      return num;
    };
    const rowOneOf = (row, key, allowed, { label }) => {
      const value = String(row?.[key] ?? "").trim();
      if (!value) return null;
      if (!allowed.includes(value)) throw new HttpError(400, `Файл повреждён: «${label}»`, "INVALID_ROW");
      return value;
    };
    const rowJson = (row, key, fallback) => {
      const value = row?.[key];
      if (value === undefined || value === null || value === "") return fallback;
      try {
        return JSON.stringify(typeof value === "string" ? JSON.parse(value) : value ?? JSON.parse(fallback));
      } catch {
        throw new HttpError(400, "Файл повреждён: битая структура в разделе Фло", "INVALID_ROW");
      }
    };
    const IMP_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
    const rowTimes = (row, key) => {
      const value = row?.[key];
      if (value === undefined || value === null || value === "") return null;
      const parts = String(value).split(",").map((t) => t.trim()).filter(Boolean);
      for (const part of parts) {
        if (!IMP_TIME_RE.test(part)) throw new HttpError(400, "Файл повреждён: время приёма — ЧЧ:ММ", "INVALID_ROW");
      }
      return parts.join(",") || null;
    };
    const rowLimit = (rows) => {
      if (rows.length > 10000) throw new HttpError(400, "Раздел файла слишком велик", "INVALID_IMPORT");
    };

    // --- проход 1: валидация, ничего не пишется ---
    const work = [];
    if (requested.plans) {
      rowLimit(requested.plans);
      for (const row of requested.plans) {
        const title = rowText(row, "title", { label: "Название плана", max: 180, required: true });
        const day = rowDate(row, "day");
        const time = optionalTime(row?.time ?? null);
        const monthly = rowBool(row, "monthly");
        const yearly = monthly ? 0 : rowBool(row, "yearly");
        if ((monthly || yearly) && !day) throw new HttpError(400, "Файл повреждён: повтор плана без даты", "INVALID_ROW");
        work.push({
          section: "plans",
          // Порядок binds = порядок колонок SQL: (pair_id,title,day,time,
          // monthly,yearly,is_private,created_by,created_at).
          sql: "INSERT INTO tasks(pair_id,title,day,time,monthly,yearly,is_private,created_by,created_at,status) VALUES(?,?,?,?,?,?,?,?,?,'open')",
          binds: [pair.id, title, day, time, monthly, yearly, rowBool(row, "is_private"), user.tg_id, rowStamp(row)]
        });
      }
    }
    if (requested.movies) {
      rowLimit(requested.movies);
      for (const row of requested.movies) {
        const imdbId = rowText(row, "imdb_id", { label: "ID фильма", max: 32, required: true });
        if (!/^tt\d+$/.test(imdbId)) throw new HttpError(400, "Файл повреждён: некорректный ID фильма", "INVALID_ROW");
        const title = rowText(row, "title", { label: "Название фильма", max: 200, required: true }) || "Без названия";
        const year = rowInt(row, "year", { label: "Год фильма", min: 1880, max: new Date().getUTCFullYear() + 1 });
        const kind = rowOneOf(row, "kind", ["movie", "series"], { label: "Тип фильма" }) || "movie";
        const rating = rowReal(row, "rating", { label: "Рейтинг", min: 0, max: 10 });
        const ratingSource = rowOneOf(row, "rating_source", ["imdb", "tmdb"], { label: "Источник оценки" });
        const runtime = rowInt(row, "runtime", { label: "Длительность", min: 0, max: 100000 });
        const seasons = rowInt(row, "seasons", { label: "Сезоны", min: 0, max: 500 });
        const episodes = rowInt(row, "episodes", { label: "Эпизоды", min: 0, max: 10000 });
        const url = rowText(row, "url", { label: "Ссылка фильма", max: 2048 });
        const resume = rowText(row, "resume_position", { label: "Точка просмотра", max: 60 });
        work.push({
          section: "movies", ignore: true,
          sql: "INSERT OR IGNORE INTO movies(pair_id,created_by,imdb_id,title,year,kind,rating,rating_source,runtime,seasons,episodes,url,resume_position,watched,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)",
          binds: [pair.id, user.tg_id, imdbId, title, year, kind, rating, ratingSource, runtime, seasons, episodes, url, resume, rowStamp(row)]
        });
      }
    }
    if (requested.movie_groups) {
      rowLimit(requested.movie_groups);
      for (const row of requested.movie_groups) {
        const title = rowText(row, "title", { label: "Название группы", max: MOVIE_GROUP_TITLE_MAX, required: true });
        const groupType = rowOneOf(row, "group_type", [...MOVIE_GROUP_TYPES], { label: "Тип группы" }) || "collection";
        // Идентификатор группы — UUID из файла: он не локальный числовой id,
        // поэтому переносится как есть, а повторный импорт того же файла
        // не создаёт вторую стопку.
        const groupId = rowText(row, "id", { label: "Идентификатор группы", max: 64 });
        if (groupId && !MOVIE_GROUP_ID_RE.test(groupId)) {
          throw new HttpError(400, "Файл повреждён: «Идентификатор группы»", "INVALID_ROW");
        }
        const parts = Array.isArray(row?.items) ? row.items : [];
        if (parts.length < 2 || parts.length > MOVIE_GROUP_MAX_ITEMS) {
          throw new HttpError(400, `Файл повреждён: в группе должно быть от 2 до ${MOVIE_GROUP_MAX_ITEMS} частей`, "INVALID_ROW");
        }
        const seenImdbIds = new Set();
        const movies = parts.map((part) => {
          const imdbId = rowText(part, "imdb_id", { label: "ID фильма", max: 32, required: true });
          if (!/^tt\d+$/.test(imdbId)) throw new HttpError(400, "Файл повреждён: некорректный ID фильма", "INVALID_ROW");
          // PD-EXPORT-001: в группе не может быть одной и той же части дважды
          // (UNIQUE(movie_id)). Повтор ловим до любых INSERT: иначе после
          // INSERT OR IGNORE осталась бы стопка из одной части.
          if (seenImdbIds.has(imdbId)) {
            throw new HttpError(400, "Файл повреждён: в группе повторяется один и тот же фильм", "INVALID_ROW");
          }
          seenImdbIds.add(imdbId);
          // PD-MOVIES-001: просмотренная часть группы не входит в секцию
          // «кино» (там только watched=0) — состояние едет с группой.
          const watched = rowBool(part, "watched");
          return {
            imdbId,
            title: rowText(part, "title", { label: "Название фильма", max: 200, required: true }) || "Без названия",
            year: rowInt(part, "year", { label: "Год фильма", min: 1880, max: new Date().getUTCFullYear() + 1 }),
            kind: rowOneOf(part, "kind", ["movie", "series"], { label: "Тип фильма" }) || "movie",
            rating: rowReal(part, "rating", { label: "Рейтинг", min: 0, max: 10 }),
            ratingSource: rowOneOf(part, "rating_source", ["imdb", "tmdb"], { label: "Источник оценки" }),
            runtime: rowInt(part, "runtime", { label: "Длительность", min: 0, max: 100000 }),
            seasons: rowInt(part, "seasons", { label: "Сезоны", min: 0, max: 500 }),
            episodes: rowInt(part, "episodes", { label: "Эпизоды", min: 0, max: 10000 }),
            url: rowText(part, "url", { label: "Ссылка фильма", max: 2048 }),
            resume: rowText(part, "resume_position", { label: "Точка просмотра", max: 60 }),
            watched,
            watchedAt: watched && Number(part?.watched_at) > 0 ? Number(part.watched_at) : null
          };
        });
        work.push({ section: "movie_groups", kind: "movie_group", groupId, title, groupType, movies, created_at: rowStamp(row) });
      }
    }
    if (requested.savings) {
      rowLimit(requested.savings);
      for (const row of requested.savings) {
        const title = rowText(row, "title", { label: "Название копилки", max: 120, required: true });
        const savingKind = rowOneOf(row, "kind", ["shared", "personal"], { label: "Тип копилки" }) || "personal";
        const target = rowInt(row, "target", { label: "Цель копилки", min: 1, max: 1000000000 });
        if (target === null) throw new HttpError(400, "Файл повреждён: не заполнена «Цель копилки»", "INVALID_ROW");
        const collected = rowInt(row, "collected", { label: "Собранная сумма", min: 0, max: 1000000000 }) ?? 0;
        const key = rowText(row, "key", { label: "Ключ копилки", max: 40 });
        if (key && !/^saving:\d{1,15}$/.test(key)) {
          throw new HttpError(400, "Файл повреждён: «Ключ копилки»", "INVALID_ROW");
        }
        const rawDeposits = Array.isArray(row?.deposits) ? row.deposits : [];
        if (rawDeposits.length > 5000) throw new HttpError(400, "Раздел файла слишком велик", "INVALID_IMPORT");
        const deposits = rawDeposits.map((deposit) => {
          const amount = rowInt(deposit, "amount", { label: "Сумма взноса", min: 1, max: 1000000000 });
          if (amount === null) throw new HttpError(400, "Файл повреждён: не заполнена «Сумма взноса»", "INVALID_ROW");
          return {
            amount,
            tgId: rowInt(deposit, "tg_id", { label: "Автор взноса", min: 1, max: Number.MAX_SAFE_INTEGER }),
            created_at: rowStamp(deposit)
          };
        });
        work.push({ section: "savings", kind: "saving", title, savingKind, target, collected, key, deposits, created_at: rowStamp(row) });
      }
    }

    for (const sectionKey of ["dates", "birthdays"]) {
      if (!requested[sectionKey]) continue;
      rowLimit(requested[sectionKey]);
      const kind = sectionKey === "birthdays" ? "birthday" : "date";
      for (const row of requested[sectionKey]) {
        const title = rowText(row, "title", { label: "Название даты", max: 120, required: true });
        const day = rowDate(row, "day", { label: "Дата", required: true });
        // BUG-2A-03: у дня рождения времени нет — импорт очищает его так же,
        // как POST/PATCH, чтобы legacy-файл не вернул запрещённое значение.
        const recurs = rowBool(row, "recurs");
        const monthly = rowBool(row, "monthly");
        // PD-DATES-002: старый экспорт без поля и некорректное значение дают
        // false; флаг не включается для разовых и ежемесячных дат.
        const showYears = showYearsValue(row?.show_years === true || row?.show_years === 1, kind, recurs, monthly);
        work.push({
          section: sectionKey,
          sql: "INSERT INTO dates(pair_id,title,day,time,recurs,monthly,kind,is_private,created_by,show_years,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
          binds: [pair.id, title, day, kind === "birthday" ? null : optionalTime(row?.time ?? null), recurs, monthly, kind, rowBool(row, "is_private"), user.tg_id, showYears, rowStamp(row)]
        });
      }
    }
    for (const sectionKey of ["places", "trips"]) {
      if (!requested[sectionKey]) continue;
      rowLimit(requested[sectionKey]);
      for (const row of requested[sectionKey]) {
        const title = rowText(row, "title", { label: "Название", max: 120, required: true });
        const note = rowText(row, "note", { label: "Заметка", max: 600 });
        const url = sectionKey === "places" ? rowText(row, "url", { label: "Ссылка места", max: 2048 }) : null;
        const visited = rowBool(row, "visited");
        const visitedAt = visited ? rowStamp({ created_at: row?.visited_at }) : null;
        // PD-EXPORT-001: связь поездки с копилкой — только по ключу из той же
        // поставки. Legacy-поле saving_id не читаем: локальный id чужой базы
        // указывал бы на произвольную запись.
        const savingKey = sectionKey === "trips" ? rowText(row, "saving_key", { label: "Ключ копилки", max: 40 }) : null;
        if (savingKey && !/^saving:\d{1,15}$/.test(savingKey)) {
          throw new HttpError(400, "Файл повреждён: «Ключ копилки»", "INVALID_ROW");
        }
        work.push({
          section: sectionKey,
          kind: sectionKey === "trips" ? "trip" : undefined,
          savingKey,
          sql: sectionKey === "places"
            ? "INSERT INTO places(pair_id,created_by,title,note,url,visited,visited_at,visited_by,created_at) VALUES(?,?,?,?,?,?,?,?,?)"
            : "INSERT INTO trips(pair_id,created_by,title,note,visited,visited_at,visited_by,created_at,saving_id) VALUES(?,?,?,?,?,?,?,?,?)",
          binds: sectionKey === "places"
            ? [pair.id, user.tg_id, title, note, url, visited, visitedAt, visited ? user.tg_id : null, rowStamp(row)]
            : [pair.id, user.tg_id, title, note, visited, visitedAt, visited ? user.tg_id : null, rowStamp(row)]
        });
      }
    }
    if (requested.memories) {
      rowLimit(requested.memories);
      for (const row of requested.memories) {
        const bodyText = rowText(row, "body", { label: "Текст записи", max: 2000, required: true });
        const title = rowText(row, "title", { label: "Заголовок записи", max: 180 });
        const day = rowDate(row, "day");
        work.push({
          section: "memories",
          sql: "INSERT INTO memories(pair_id,author_id,title,body,day,created_at) VALUES(?,?,?,?,?,?)",
          binds: [pair.id, user.tg_id, title, bodyText, day, rowStamp(row)]
        });
      }
    }
    if (requested.quotes) {
      rowLimit(requested.quotes);
      for (const row of requested.quotes) {
        const text = rowText(row, "body", { label: "Текст цитаты", max: 600, required: true });
        const source = rowText(row, "source", { label: "Кто сказал", max: 120 });
        work.push({
          section: "quotes",
          sql: "INSERT INTO quotes(pair_id,author_id,body,source,created_at) VALUES(?,?,?,?,?)",
          binds: [pair.id, user.tg_id, text, source, rowStamp(row)]
        });
      }
    }
    if (requested.wishes) {
      rowLimit(requested.wishes);
      for (const row of requested.wishes) {
        const text = rowText(row, "body", { label: "Желание", max: 300, required: true });
        const url = wishUrl(row?.url ?? null) || null;
        const comment = rowText(row, "comment", { label: "Уточнение желания", max: 500 });
        // PD-WISHES-001: приватность переносится как есть. Старый файл без
        // поля трактуется как общее желание (прежнее поведение экспорта);
        // shared_at не выдумываем и не подменяем created_at — у общего
        // желания он может быть NULL, у личного обязан быть NULL.
        const isPrivate = rowBool(row, "is_private");
        const sharedAt = isPrivate ? null : (Number(row?.shared_at) > 0 ? Number(row.shared_at) : null);
        work.push({
          section: "wishes",
          sql: "INSERT INTO wishes(pair_id,owner_id,body,url,comment,is_private,shared_at,created_at) VALUES(?,?,?,?,?,?,?,?)",
          binds: [pair.id, user.tg_id, text, url, comment, isPrivate, sharedAt, rowStamp(row)]
        });
      }
    }
    if (requested.contacts) {
      rowLimit(requested.contacts);
      for (const row of requested.contacts) {
        const name = rowText(row, "name", { label: "Имя контакта", max: 120, required: true });
        const surname = rowText(row, "surname", { label: "Фамилия контакта", max: 120 });
        const comment = rowText(row, "comment", { label: "Комментарий контакта", max: 1000 });
        let phones;
        try {
          phones = contactPhonesFromInput(row?.phones);
        } catch (error) {
          throw new HttpError(400, "Файл повреждён: проверьте номера телефона", "INVALID_ROW");
        }
        work.push({
          section: "contacts", kind: "contact", phones, name, comment,
          sql: "INSERT INTO contacts(pair_id,owner_id,name,surname,comment,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",
          binds: [pair.id, user.tg_id, name, surname, comment, rowStamp(row), now()]
        });
      }
      const importedContacts = work.filter((item) => item.kind === "contact");
      for (let i = 0; i < importedContacts.length; i++) {
        for (let j = i + 1; j < importedContacts.length; j++) {
          if (contactNameConflict(importedContacts[i], importedContacts[j])) {
            throw new HttpError(400, "Файл повреждён: повторяющееся имя контакта", "INVALID_ROW");
          }
        }
      }
      const existingContacts = (await env.DB.prepare(
        "SELECT id,name,comment FROM contacts WHERE pair_id=? AND owner_id=?"
      ).bind(pair.id, user.tg_id).all()).results || [];
      for (const item of importedContacts) {
        if (existingContacts.some((existing) => contactNameConflict(item, existing))) {
          throw new HttpError(400, "Файл повреждён: имя контакта уже занято", "INVALID_ROW");
        }
      }
    }
    if (requested.health) {
      rowLimit(requested.health);
      for (const row of requested.health) {
        const name = rowText(row, "name", { label: "Название препарата", max: 120, required: true });
        const start = rowDate(row, "start_date", { label: "Начало курса", required: true });
        const remind = rowBool(row, "remind_enabled");
        const remindTime = rowTimes(row, "remind_time");
        if (remind && !remindTime) throw new HttpError(400, "Файл повреждён: напоминание без времени приёма", "INVALID_ROW");
        const stamp = rowStamp(row);
        work.push({
          section: "health",
          sql: "INSERT INTO health_meds(tg_id,name,form,dosage,schedule,remind_enabled,remind_time,start_date,end_date,status,note,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
          binds: [
            user.tg_id, name,
            rowText(row, "form", { label: "Форма препарата", max: 40 }),
            rowText(row, "dosage", { label: "Доза препарата", max: 60 }),
            rowText(row, "schedule", { label: "Схема приёма", max: 60 }),
            remind, remindTime, start,
            rowDate(row, "end_date"),
            rowOneOf(row, "status", ["active", "paused", "completed"], { label: "Статус препарата" }) || "active",
            rowText(row, "note", { label: "Комментарий препарата", max: 1000 }),
            stamp, stamp
          ]
        });
      }
    }
    if (requested.cycle) {
      rowLimit(requested.cycle);
      for (const row of requested.cycle) {
        const kind = String(row?.kind ?? "");
        const stamp = rowStamp(row);
        if (kind === "period") {
          const start = rowDate(row, "start_date", { label: "Начало месячных", required: true });
          work.push({
            section: "cycle", ignore: true,
            sql: "INSERT OR IGNORE INTO cycle_periods(tg_id,start_date,end_date,end_unknown,created_at,updated_at) VALUES(?,?,?,?,?,?)",
            binds: [user.tg_id, start, rowDate(row, "end_date"), rowBool(row, "end_unknown"), stamp, stamp]
          });
        } else if (kind === "log") {
          const date = rowDate(row, "date", { label: "День дневника Фло", required: true });
          work.push({
            section: "cycle", ignore: true,
            sql: "INSERT OR IGNORE INTO cycle_logs(tg_id,date,flow,clots,energy,mood,symptoms,symptoms_clear,note,sex,sex_count,leakage,pain_score,pain_locations,life_impact,mucus,sleep_hours,sleep_quality,stress,sick,travel,weight_kg,bleeding_details,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            binds: [
              user.tg_id, date,
              rowText(row, "flow", { label: "Интенсивность", max: 20 }),
              rowBool(row, "clots"),
              rowText(row, "energy", { label: "Энергия", max: 20 }),
              rowText(row, "mood", { label: "Настроение", max: 20 }),
              rowJson(row, "symptoms", "[]"), rowBool(row, "symptoms_clear"),
              rowText(row, "note", { label: "Заметка Фло", max: 2000 }),
              rowText(row, "sex", { label: "Секс", max: 20 }),
              rowInt(row, "sex_count", { label: "Число контактов", min: 0, max: 100 }) ?? 1,
              rowText(row, "leakage", { label: "Протекание", max: 20 }),
              rowInt(row, "pain_score", { label: "Боль", min: 0, max: 10 }),
              rowJson(row, "pain_locations", "[]"),
              rowText(row, "life_impact", { label: "Влияние на жизнь", max: 20 }),
              rowJson(row, "mucus", "{}"),
              rowReal(row, "sleep_hours", { label: "Сон", min: 0, max: 24 }),
              rowText(row, "sleep_quality", { label: "Качество сна", max: 20 }),
              rowText(row, "stress", { label: "Стресс", max: 20 }),
              rowBool(row, "sick"), rowBool(row, "travel"),
              rowReal(row, "weight_kg", { label: "Вес", min: 20, max: 400 }),
              rowJson(row, "bleeding_details", "null"),
              stamp, stamp
            ]
          });
        } else if (kind === "measurement") {
          const date = rowDate(row, "date", { label: "День измерения", required: true });
          const mKind = rowText(row, "m_kind", { label: "Тип измерения", max: 20, required: true });
          work.push({
            section: "cycle", ignore: true,
            sql: "INSERT OR IGNORE INTO cycle_measurements(tg_id,date,time,kind,value,unit,result,note,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
            binds: [user.tg_id, date, rowText(row, "m_time", { label: "Время измерения", max: 20 }), mKind,
              rowReal(row, "m_value", { label: "Значение измерения", min: 0, max: 1000 }),
              rowText(row, "m_unit", { label: "Единица измерения", max: 8 }),
              rowText(row, "m_result", { label: "Результат теста", max: 20 }),
              rowText(row, "note", { label: "Заметка измерения", max: 2000 }),
              stamp, stamp]
          });
        } else if (kind === "med") {
          const name = rowText(row, "name", { label: "Название препарата Фло", max: 120, required: true });
          const start = rowDate(row, "start_date", { label: "Начало курса Фло", required: true });
          work.push({
            section: "cycle", kind: "cycle_med", name, medKey: row.med_key == null ? null : String(row.med_key),
            sql: "INSERT INTO cycle_meds(tg_id,name,dosage,category,form,schedule,status,start_date,end_date,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            binds: [user.tg_id, name,
              rowText(row, "dosage", { label: "Доза препарата Фло", max: 60 }),
              rowText(row, "category", { label: "Категория препарата Фло", max: 20 }),
              rowText(row, "form", { label: "Форма препарата Фло", max: 20 }),
              rowText(row, "schedule", { label: "Приём препарата Фло", max: 60 }),
              rowOneOf(row, "status", ["active", "paused", "completed"], { label: "Статус препарата Фло" }) || "active",
              start, rowDate(row, "end_date"), stamp, stamp]
          });
        } else if (kind === "med_log") {
          const date = rowDate(row, "date", { label: "День приёма Фло", required: true });
          const medName = rowText(row, "med_name", { label: "Препарат приёма Фло", max: 120, required: true });
          work.push({
            section: "cycle", kind: "cycle_med_log", medName, medKey: row.med_key == null ? null : String(row.med_key), ignore: true,
            sql: "INSERT OR IGNORE INTO cycle_med_logs(med_id,tg_id,date,time,status,dose_taken,note,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
            binds: [null, user.tg_id, date,
              rowText(row, "time", { label: "Время приёма Фло", max: 20 }),
              rowOneOf(row, "status", ["taken", "skipped"], { label: "Статус приёма Фло" }) || "taken",
              rowText(row, "dose_taken", { label: "Фактическая доза", max: 40 }),
              rowText(row, "note", { label: "Заметка приёма Фло", max: 2000 }),
              stamp, stamp]
          });
        } else {
          throw new HttpError(400, "Файл повреждён: неизвестная запись Фло", "INVALID_ROW");
        }
      }
    }

    // B12: связи курсов и журналов Фло разрешаются на первом проходе, до
    // записи. med-лог может стоять раньше своего курса —_order массива
    // порядок массива не должен влиять на привязку.
    const cycleMedItems = work.filter((entry) => entry.kind === "cycle_med");
    const cycleMedByKey = new Map();
    const cycleMedsByName = new Map();
    for (const item of cycleMedItems) {
      if (item.medKey) {
        if (cycleMedByKey.has(item.medKey)) {
          throw new HttpError(400, "Файл повреждён: повторяющийся ключ препарата Фло", "INVALID_ROW");
        }
        cycleMedByKey.set(item.medKey, item);
      }
      if (item.name) {
        if (!cycleMedsByName.has(item.name)) cycleMedsByName.set(item.name, []);
        cycleMedsByName.get(item.name).push(item);
      }
    }
    for (const item of work.filter((entry) => entry.kind === "cycle_med_log")) {
      if (item.medKey) {
        item.medSource = cycleMedByKey.get(item.medKey) || null;
        if (!item.medSource) {
          throw new HttpError(400, "Файл повреждён: неизвестный ключ препарата Фло", "INVALID_ROW");
        }
      } else {
        const candidates = cycleMedsByName.get(item.medName) || [];
        // Legacy-файл без ключа: связываем только однозначное совпадение
        // по имени внутри поставки. Несколько курсов с одним именем —
        // не угадываем, лог будет пропущен.
        if (candidates.length === 1) item.medSource = candidates[0];
        else if (candidates.length > 1) item.ambiguousMedName = true;
      }
    }

    // --- проход 2: последовательный импорт (без транзакции) ---
    // Все связи внутри файла разрешены до записи. Зависимые ID резервируются
    // заранее из MAX(id), потому что last_row_id между командами не работает.
    // При сбое строки, появившиеся после rowid-baseline, удаляются.
    const counts = {};
    const skipped = {};
    const statements = [];
    const addStatement = (sql, binds, meta = {}) => {
      const isInsert = /^\s*INSERT\b/i.test(sql);
      const match = /^\s*INSERT(?:\s+OR\s+\w+)?\s+INTO\s+"?(\w+)"?/i.exec(sql);
      const finalSql = isInsert && !/RETURNING\b/i.test(sql) ? `${sql} RETURNING rowid AS rowid` : sql;
      statements.push({ statement: env.DB.prepare(finalSql).bind(...binds), table: match ? match[1] : null, isInsert, ...meta });
      return statements.length - 1;
    };
    const allocateIds = async (table, count) => {
      if (!count) return [];
      const ids = [];
      const seen = new Set();
      while (ids.length < count) {
        const words = crypto.getRandomValues(new Uint32Array(2));
        const candidate = 1 + Math.floor(((words[0] * 65536) + (words[1] & 0xffff)) % 9007199254740991);
        if (seen.has(candidate)) continue;
        const exists = await env.DB.prepare(`SELECT 1 AS found FROM ${table} WHERE id=?`).bind(candidate).first();
        if (exists) continue;
        seen.add(candidate);
        ids.push(candidate);
      }
      return ids;
    };

    const savingItems = work.filter((entry) => entry.kind === "saving");
    const contactItems = work.filter((entry) => entry.kind === "contact");
    const medItems = work.filter((entry) => entry.kind === "cycle_med");
    const groupItems = work.filter((entry) => entry.kind === "movie_group");
    const savingIdsAllocated = await allocateIds("savings", savingItems.length);
    const contactIdsAllocated = await allocateIds("contacts", contactItems.length);
    const medIdsAllocated = await allocateIds("cycle_meds", medItems.length);
    const cycleMedIds = new Map(medItems.map((item, index) => [item, medIdsAllocated[index]]));

    // Фильмы групп: существующие ищём одним запросом, новые получают
    // заранее зарезервированные id до составления batch.
    const existingMovies = (await env.DB.prepare("SELECT id,imdb_id FROM movies WHERE pair_id=?")
      .bind(pair.id).all()).results || [];
    const movieIdByImdb = new Map();
    for (const row of existingMovies) {
      if (row.imdb_id && !movieIdByImdb.has(row.imdb_id)) movieIdByImdb.set(row.imdb_id, Number(row.id));
    }
    const groupPlans = [];
    let newMovieCount = 0;
    for (const item of groupItems) {
      const parts = [];
      const seenIds = new Set();
      for (const part of item.movies) {
        const existing = movieIdByImdb.get(part.imdbId);
        if (existing && seenIds.has(existing)) continue;
        if (existing) seenIds.add(existing);
        else newMovieCount += 1;
        parts.push({ part, movieId: existing || null, needsInsert: !existing, grouped: false });
      }
      groupPlans.push({ item, parts });
    }
    const movieIdsAllocated = await allocateIds("movies", newMovieCount);
    let movieIdIndex = 0;
    for (const plan of groupPlans) {
      const seenIds = new Set();
      const usable = [];
      for (const entry of plan.parts) {
        if (entry.needsInsert) entry.movieId = movieIdsAllocated[movieIdIndex++];
        const grouped = await env.DB.prepare("SELECT group_id FROM movie_group_items WHERE movie_id=?")
          .bind(entry.movieId).first();
        if (grouped || seenIds.has(entry.movieId)) continue;
        seenIds.add(entry.movieId);
        usable.push(entry);
      }
      plan.usable = usable;
      plan.groupId = plan.item.groupId || crypto.randomUUID();
      const exists = await env.DB.prepare("SELECT id FROM movie_groups WHERE id=? AND pair_id=?")
        .bind(plan.groupId, pair.id).first();
      plan.exists = !!exists;
    }

    // PD-EXPORT-001: поездки, чья копилка не пришла в этой поставке —
    // связь не восстановлена, клиент покажет это отдельно от дублей.
    let unlinkedTrips = 0;
    const savingIds = new Map();
    const savingKinds = new Map();
    const pairMemberIds = new Set([user.tg_id, pair.user_a, pair.user_b]
      .map((id) => Number(id))
      .filter((id) => Number.isInteger(id) && id > 0));
    // Автор взноса сохраняется, только если это участник этой пары; иначе
    // (перенос из другого пространства) — импортёр.
    const depositAuthor = (tgId) => {
      const id = Number(tgId);
      return Number.isInteger(id) && pairMemberIds.has(id) ? id : Number(user.tg_id);
    };

    for (const item of work) {
      if (item.kind === "saving") {
        const index = savingItems.indexOf(item);
        const savingId = savingIdsAllocated[index];
        // collected стартует с нуля: каждый взнос увеличивает его триггером
        // savings_deposits_after_insert, а итог из файла ставится отдельным
        // UPDATE после взносов (иначе сумма удвоилась бы).
        addStatement("INSERT INTO savings(id,pair_id,created_by,kind,title,target,collected,created_at) VALUES(?,?,?,?,?,?,?,?)",
          [savingId, pair.id, user.tg_id, item.savingKind, item.title, item.target, 0, item.created_at],
          { section: item.section, counted: true });
        if (item.key) savingIds.set(item.key, savingId);
        savingKinds.set(savingId, item.savingKind);
        for (const deposit of item.deposits) {
          addStatement("INSERT INTO savings_deposits(saving_id,tg_id,amount,created_at) VALUES(?,?,?,?)",
            [savingId, depositAuthor(deposit.tgId), deposit.amount, deposit.created_at]);
        }
        addStatement("UPDATE savings SET collected=? WHERE id=?", [item.collected, savingId]);
        continue;
      }
      if (item.kind === "trip") {
        // Привязка — только к общей копилке из этой поставки: личную копилку
        // партнёр не видит, и поездка с такой связью была бы невалидной.
        const mapped = item.savingKey ? savingIds.get(item.savingKey) : null;
        const link = mapped && savingKinds.get(Number(mapped)) === "shared" ? mapped : null;
        // Ключ был, а копилки в поставке нет — связь не восстановится.
        // Считаем такие поездки для предупреждения в ответе (B9).
        if (item.savingKey && !link) unlinkedTrips += 1;
        addStatement(item.sql, [...item.binds, link], { section: item.section, counted: true });
        continue;
      }
      if (item.kind === "movie_group") {
        const plan = groupPlans.find((entry) => entry.item === item);
        // Группа с этим id уже есть или собралась меньше двух частей —
        // не создаём битые связи и не дублируем стопку.
        if (plan.exists || plan.usable.length < 2) {
          skipped[item.section] = (skipped[item.section] || 0) + 1;
          continue;
        }
        for (const entry of plan.usable) {
          if (!entry.needsInsert) continue;
          const part = entry.part;
          addStatement("INSERT INTO movies(id,pair_id,created_by,imdb_id,title,year,kind,rating,rating_source,runtime,seasons,episodes,url,resume_position,watched,watched_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            [entry.movieId, pair.id, user.tg_id, part.imdbId, part.title, part.year, part.kind, part.rating,
              part.ratingSource, part.runtime, part.seasons, part.episodes, part.url, part.resume,
              part.watched, part.watchedAt, item.created_at]);
        }
        addStatement("INSERT OR IGNORE INTO movie_groups(id,pair_id,title,group_type,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",
          [plan.groupId, pair.id, item.title, item.groupType, user.tg_id, item.created_at, item.created_at],
          { section: item.section, counted: true, ignore: true, groupId: plan.groupId });
        for (const [index, entry] of plan.usable.entries()) {
          addStatement("INSERT OR IGNORE INTO movie_group_items(pair_id,group_id,movie_id,position,added_by,created_at) VALUES(?,?,?,?,?,?)",
            [pair.id, plan.groupId, entry.movieId, index, user.tg_id, item.created_at]);
        }
        // Чистка в том же batch: если UNIQUE(movie_id) оставил меньше двух
        // связей, группа не должна остаться стопкой из одной части.
        addStatement("DELETE FROM movie_group_items WHERE group_id=? AND pair_id=? AND (SELECT COUNT(*) FROM movie_group_items WHERE group_id=? AND pair_id=?) < 2",
          [plan.groupId, pair.id, plan.groupId, pair.id]);
        addStatement("DELETE FROM movie_groups WHERE id=? AND pair_id=? AND NOT EXISTS (SELECT 1 FROM movie_group_items WHERE group_id=? AND pair_id=?)",
          [plan.groupId, pair.id, plan.groupId, pair.id], { cleanupGroup: plan.groupId });
        continue;
      }
      if (item.kind === "contact") {
        const contactId = contactIdsAllocated[contactItems.indexOf(item)];
        addStatement("INSERT INTO contacts(id,pair_id,owner_id,name,surname,comment,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
          [contactId, pair.id, user.tg_id, item.name, item.surname || null, item.comment || null, item.binds[5], item.binds[6]],
          { section: item.section, counted: true });
        for (const [i, phone] of item.phones.entries()) {
          addStatement("INSERT OR IGNORE INTO contact_phones(contact_id,phone,sort,created_at) VALUES(?,?,?,?)",
            [contactId, phone, i, item.binds[5]]);
        }
        continue;
      }
      if (item.kind === "cycle_med") {
        addStatement("INSERT INTO cycle_meds(id,tg_id,name,dosage,category,form,schedule,status,start_date,end_date,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
          [cycleMedIds.get(item), ...item.binds],
          { section: item.section, counted: true });
        continue;
      }
      if (item.kind === "cycle_med_log") continue;
      addStatement(item.sql, item.binds, { section: item.section, counted: true, ignore: !!item.ignore });
    }

    // Журналы Фло идут после всех курсов: med_key уже разрешён, а ID курса
    // зарезервирован. Один неоднозначный legacy-лог пропускается, не угадывая.
    for (const item of work.filter((entry) => entry.kind === "cycle_med_log")) {
      let medId = item.medSource ? cycleMedIds.get(item.medSource) : null;
      if (!medId && !item.medKey && !item.ambiguousMedName) {
        const found = await env.DB.prepare("SELECT id FROM cycle_meds WHERE tg_id=? AND name=?")
          .bind(user.tg_id, item.medName).all();
        if (found.results?.length === 1) medId = found.results[0].id;
      }
      if (!medId) {
        skipped[item.section] = (skipped[item.section] || 0) + 1;
        continue;
      }
      addStatement(item.sql, [medId, ...item.binds.slice(1)],
        { section: item.section, counted: true, ignore: true });
    }

    // На Serverless нет многокомандной транзакции: команды выполняются по
    // очереди. Успешно вставленные строки фиксируются по реальному первичному
    // ключу (RETURNING rowid); при сбое удаляются только они — параллельные
    // пользовательские записи и чужие данные не затрагиваются.
    const insertedRows = [];
    const results = [];
    try {
      for (const entry of statements) {
        const result = await entry.statement.run();
        results.push(result);
        if (entry.isInsert && entry.table) {
          for (const row of (result?.results || [])) {
            if (row && row.rowid !== undefined && row.rowid !== null) {
              insertedRows.push({ table: entry.table, rowid: row.rowid });
            }
          }
        }
      }
    } catch (error) {
      for (const { table, rowid } of [...insertedRows].reverse()) {
        try {
          await env.DB.prepare(`DELETE FROM "${table}" WHERE rowid = ?`).bind(rowid).run();
        } catch (cleanupError) {
          console.error("import rollback failed", table, String(cleanupError?.message || cleanupError));
        }
      }
      throw error;
    }
    const deletedGroups = new Set();
    for (const [index, entry] of statements.entries()) {
      if (entry.cleanupGroup && Number(results[index]?.meta?.changes) > 0) deletedGroups.add(entry.cleanupGroup);
    }
    for (const [index, entry] of statements.entries()) {
      if (!entry.counted || entry.cleanupGroup) continue;
      const changes = Number(results[index]?.meta?.changes) > 0;
      if (entry.groupId && deletedGroups.has(entry.groupId)) {
        skipped[entry.section] = (skipped[entry.section] || 0) + 1;
      } else if (entry.ignore && !changes) {
        skipped[entry.section] = (skipped[entry.section] || 0) + 1;
      } else {
        counts[entry.section] = (counts[entry.section] || 0) + 1;
      }
    }
    // Форма ответа без предупреждений не меняется — старые клиенты и тесты
    // получают те же ok/counts/skipped.
    if (!unlinkedTrips) return json({ ok: true, counts, skipped });
    return json({
      ok: true, counts, skipped,
      warnings: [{ code: "TRIPS_SAVINGS_UNLINKED", count: unlinkedTrips }]
    });
  }
  if (request.method === "POST" && url.pathname === "/api/data/export") {
    return exportData();
  }
  if (request.method === "POST" && url.pathname === "/api/data/import") {
    return importData();
  }
  if (request.method === "POST" && url.pathname === "/api/tasks") {
    validateSchema(body, { title: { type: "string", required: true, maxLength: 180 }, day: { type: "string" }, time: { type: "string" }, monthly: { type: "boolean" }, yearly: { type: "boolean" }, is_private: { type: "boolean" } });
    const title = textField(body, "title", 180, "План");
    const { day, time } = planSchedule(body);
    const isPrivate = body.is_private === true || body.is_private === 1 ? 1 : 0;
    // Повтор осмыслен только с датой; ежемесячный перекрывает ежегодный.
    const monthly = body.monthly === true ? 1 : 0;
    const yearly = monthly ? 0 : (body.yearly === true ? 1 : 0);
    if ((monthly || yearly) && !day) throw new HttpError(400, "Для повтора выберите дату", "INVALID_DATE");
    const insertedTask = await env.DB.prepare("INSERT INTO tasks(pair_id,title,day,time,monthly,yearly,is_private,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
      .bind(pair.id, title, day, time, monthly, yearly, isPrivate, user.tg_id, now()).run();
    if (typeof saveEntityTags === "function") await saveEntityTags(env, pair.id, user.tg_id, "tasks", Number(insertedTask?.meta?.last_row_id || 0), body.tags);
    return json(await state(env, user.tg_id));
  }
  if (request.method === "POST" && url.pathname === "/api/dates") {
    validateSchema(body, { title: { type: "string", required: true, maxLength: 120 }, day: { type: "string", required: true }, time: { type: "string" }, recurs: { type: "boolean" }, monthly: { type: "boolean" }, is_private: { type: "boolean" }, kind: { type: "string", enum: ["date", "birthday"] }, show_years: { type: "boolean" } });
    const title = textField(body, "title", 120, "Название");
    if (!validDate(body.day)) throw new HttpError(400, "Проверьте дату", "INVALID_DATE");
    // День рождения — та же дата, но повтор всегда ежегодный: monthly из
    // формы игнорируем, recurs принудительно 1.
    const kind = body.kind === "birthday" ? "birthday" : "date";
    // BUG-2A-03: у дня рождения времени нет ни в одной форме — прямой
    // запрос с body.time не может создать «день рождения в 19:00».
    const time = kind === "birthday" ? null : optionalTime(body.time);
    const isPrivate = body.is_private === true || body.is_private === 1 ? 1 : 0;
    // Ежемесячный повтор и ежегодный взаимоисключающие: monthly перекрывает recurs.
    const monthly = kind === "birthday" ? 0 : (body.monthly === true ? 1 : 0);
    const recurs = kind === "birthday" ? 1 : (monthly ? 0 : (body.recurs === false || body.recurs === 0 ? 0 : 1));
    // PD-DATES-002: флаг лет — только для birthday/ежегодной даты и только
    // по явному boolean true; разовый и ежемесячный режимы всегда дают 0.
    const showYears = showYearsValue(body.show_years, kind, recurs, monthly);
    const insertedDate = await env.DB.prepare("INSERT INTO dates(pair_id,title,day,time,recurs,monthly,is_private,created_by,kind,show_years,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .bind(pair.id, title, clean(body.day), time, recurs, monthly, isPrivate, user.tg_id, kind, showYears, now()).run();
    if (typeof saveEntityTags === "function") await saveEntityTags(env, pair.id, user.tg_id, "dates", Number(insertedDate?.meta?.last_row_id || 0), body.tags);
    return json(await state(env, user.tg_id));
  }
  if (request.method === "POST" && url.pathname === "/api/memories") {
    validateSchema(body, { body: { type: "string", required: true, maxLength: 2000 }, title: { type: "string", maxLength: 180 }, day: { type: "string" } });
    const text = textField(body, "body", 2000, "Воспоминание");
    // Заголовок и дата необязательны: без day используется сегодня по поясу
    // пары (как раньше).
    const title = clean(body.title) || null;
    const day = body.day === undefined ? localDay(pair.timezone) : optionalDay(body.day);
    const memoryDay = day || localDay(pair.timezone);
    const inserted = await env.DB.prepare("INSERT INTO memories(pair_id,author_id,title,body,day,created_at) VALUES(?,?,?,?,?,?)")
      .bind(pair.id, user.tg_id, title, text, memoryDay, now()).run();
    const newMemoryId = Number(inserted?.meta?.last_row_id || 0);
    if (typeof saveEntityTags === "function") await saveEntityTags(env, pair.id, user.tg_id, "memories", newMemoryId, body.tags);
    return json({ ...(await state(env, user.tg_id)), memory_id: newMemoryId });
  }
  if (request.method === "POST" && url.pathname === "/api/wishes") {
    validateSchema(body, {
      body: { type: "string", required: true, maxLength: 300 },
      url: { type: "string" },
      // Уточнение к подарку: размер, цвет, где купить, чем заменить.
      comment: { type: "string", maxLength: 500 },
      is_private: { type: "boolean" }
    });
    const text = textField(body, "body", 300, "Желание");
    const wishLink = wishUrl(body.url) || null;
    const wishComment = clean(body.comment) || null;
    const isPrivate = body.is_private === true;
    const inserted = await env.DB.prepare("INSERT INTO wishes(pair_id,owner_id,body,url,comment,created_at,is_private,shared_at) VALUES(?,?,?,?,?,?,?,?)")
      .bind(pair.id, user.tg_id, text, wishLink, wishComment, now(), isPrivate ? 1 : 0, isPrivate ? null : now()).run();
    return json({ ...(await state(env, user.tg_id)), wish_id: Number(inserted?.meta?.last_row_id) || 0 });
  }
  if (request.method === "POST" && url.pathname === "/api/quotes") {
    validateSchema(body, { body: { type: "string", required: true, maxLength: 600 }, source: { type: "string", maxLength: 120 } });
    const text = textField(body, "body", 600, "Цитата");
    // Источник («Антуан де Сент-Экзюпери», «Мастер и Маргарита») необязателен.
    const source = clean(body.source) || null;
    await env.DB.prepare("INSERT INTO quotes(pair_id,author_id,body,source,created_at) VALUES(?,?,?,?,?)")
      .bind(pair.id, user.tg_id, text, source, now()).run();
    return json(await state(env, user.tg_id));
  }
  if (request.method === "POST" && url.pathname === "/api/places") {
    validateSchema(body, { title: { type: "string", required: true, maxLength: 120 }, note: { type: "string", maxLength: 600 }, url: { type: "string" } });
    const title = textField(body, "title", 120, "Место");
    const note = clean(body.note) || null;
    // Ссылка на карту/сайт: пустая строка — «ссылки нет», а не ошибка.
    const link = wishUrl(body.url) || null;
    await env.DB.prepare("INSERT INTO places(pair_id,created_by,title,note,url,created_at) VALUES(?,?,?,?,?,?)")
      .bind(pair.id, user.tg_id, title, note, link, now()).run();
    return json(await state(env, user.tg_id));
  }
  // Поездка может быть сразу привязана к общей активной копилке. Если нужной
  // копилки ещё нет, клиент шлёт new_saving: копилка и поездка создаются одним
  // batch'ем (REL-2B-02) — аварийное завершение между INSERT'ами больше не
  // оставляет копилки без поездки, компенсирующее удаление не нужно.
  // saving_id и new_saving вместе запрещены (BUG-2A-08): запрос выбирает ровно
  // один вариант — существующая копилка, новая копилка или без копилки.
  async function tripSavingPlan() {
    if (body.new_saving) {
      if (body.saving_id !== undefined && body.saving_id !== null && body.saving_id !== "") {
        throw new HttpError(400, "Выберите существующую копилку или создание новой — оба варианта сразу указать нельзя", "INVALID_SAVING_CHOICE");
      }
      validateSchema(body.new_saving, { title: { type: "string", required: true, maxLength: 120 }, target: { type: "number", required: true, errorCode: "INVALID_AMOUNT" } });
      return {
        mode: "new",
        savingTitle: textField(body.new_saving, "title", 120, "Название копилки"),
        target: moneyAmount(body.new_saving.target, "Цель")
      };
    }
    if (body.saving_id === undefined || body.saving_id === null || body.saving_id === "") return { mode: "none" };
    if (!positiveId(body.saving_id)) throw new HttpError(400, "Некорректная копилка", "INVALID_SAVING");
    // Только общая незавершённая копилка этой пары: личные и чужие не доступны,
    // завершённую нельзя прикрепить к новой поездке.
    const row = await env.DB.prepare("SELECT id FROM savings WHERE id=? AND pair_id=? AND kind='shared' AND collected<target").bind(Number(body.saving_id), pair.id).first();
    if (!row) throw new HttpError(404, "Доступная копилка не найдена", "NOT_FOUND");
    return { mode: "existing", savingId: row.id };
  }
  if (request.method === "POST" && url.pathname === "/api/trips") {
    validateSchema(body, { title: { type: "string", required: true, maxLength: 120 }, note: { type: "string", maxLength: 600 }, saving_id: { type: "number" }, new_saving: { type: "object" } });
    const title = textField(body, "title", 120, "Поездка");
    const note = clean(body.note) || null;
    const savingPlan = await tripSavingPlan();
    if (savingPlan.mode === "new") {
      // Без транзакций last_insert_rowid() между операторами batch ненадёжен:
      // берём id копилки через RETURNING и при сбое поездки убираем её.
      const savingRow = await env.DB.prepare("INSERT INTO savings(pair_id,created_by,kind,title,target,collected,created_at) VALUES(?,?,?,?,?,0,?) RETURNING id")
        .bind(pair.id, user.tg_id, "shared", savingPlan.savingTitle, savingPlan.target, now()).first();
      try {
        await env.DB.prepare("INSERT INTO trips(pair_id,created_by,title,note,created_at,saving_id) VALUES(?,?,?,?,?,?)")
          .bind(pair.id, user.tg_id, title, note, now(), savingRow?.id ?? null).run();
      } catch (error) {
        if (savingRow?.id) {
          try { await env.DB.prepare("DELETE FROM savings WHERE id=?").bind(savingRow.id).run(); }
          catch (rollbackError) {
            console.error("[metric] rollback_failed", JSON.stringify({ op: "trip_saving_create", id: savingRow.id, error: String(rollbackError?.message || rollbackError).slice(0, 200) }));
          }
        }
        throw error;
      }
    } else {
      await env.DB.prepare("INSERT INTO trips(pair_id,created_by,title,note,created_at,saving_id) VALUES(?,?,?,?,?,?)")
        .bind(pair.id, user.tg_id, title, note, now(), savingPlan.mode === "existing" ? savingPlan.savingId : null).run();
    }
    return json(await state(env, user.tg_id));
  }
  // Создание цели: название + пункты выполнения (хотя бы один). Пункты без
  // текста не сохраняем — пустая строка в диалоге означает «строку не заполнили».
  async function createGoal() {
    validateSchema(body, { title: { type: "string", required: true, maxLength: 180 }, is_private: { type: "boolean" } });
    const title = textField(body, "title", 180, "Цель");
    if (!Array.isArray(body.items)) throw new HttpError(400, "Добавьте хотя бы один пункт", "INVALID_ITEMS");
    const items = body.items
      .filter((item) => typeof item === "string")
      .map((item) => clean(item))
      .filter(Boolean);
    if (!items.length) throw new HttpError(400, "Добавьте хотя бы один пункт", "INVALID_ITEMS");
    if (items.length > 30) throw new HttpError(400, "Не больше 30 пунктов на цель", "INVALID_ITEMS");
    for (const item of items) {
      if (Array.from(item).length > 180) throw new HttpError(400, "Пункт превышает 180 символов", "INVALID_ITEMS");
    }
    // Цель и пункты создаются последовательно: INSERT цели с RETURNING id,
    // затем один INSERT пунктов; при сбое цель удаляется (см. ниже).
    const goal = await env.DB.prepare("INSERT INTO goals(pair_id,created_by,title,is_private,created_at) VALUES(?,?,?,?,?) RETURNING id")
      .bind(pair.id, user.tg_id, title, body.is_private === true ? 1 : 0, now()).first();
    try {
      await env.DB.prepare("INSERT INTO goal_items(goal_id,pair_id,created_by,title,created_at) SELECT ?, ?, ?, je.value, ? FROM json_each(?) AS je WHERE je.value<>''")
        .bind(goal.id, pair.id, user.tg_id, now(), JSON.stringify(items)).run();
    } catch (error) {
      // Компенсация: цель без пунктов не должна остаться в базе.
      try { await env.DB.prepare("DELETE FROM goals WHERE id=?").bind(goal.id).run(); }
      catch (rollbackError) {
        console.error("[metric] rollback_failed", JSON.stringify({ op: "goal_create", id: goal.id, error: String(rollbackError?.message || rollbackError).slice(0, 200) }));
      }
      throw error;
    }
    return json(await state(env, user.tg_id));
  }
  if (request.method === "POST" && url.pathname === "/api/goals") {
    return createGoal();
  }
  // PD-GOALS-001: добавление пункта в существующую цель. visibility-guard
  // уже отсекает чужие личные цели; лимит 30 и длина текста — как при создании.
  async function addGoalItem() {
    const match = /^\/api\/goals\/(\d+)\/items$/.exec(url.pathname);
    if (!match || !positiveId(match[1])) throw new HttpError(404, "Запись не найдена", "NOT_FOUND");
    const goalId = Number(match[1]);
    await ensureGoalVisible(env, pair, user, goalId);
    validateSchema(body, { title: { type: "string", required: true, maxLength: 180 } });
    const title = textField(body, "title", 180, "Пункт цели");
    // BUG-2A-06: лимит 30 — условие самого INSERT'а, а не отдельный SELECT
    // COUNT: два параллельных добавления при 29 пунктах оба проходили
    // проверку и давали 31 пункт. ensureGoalVisible уже отсек чужую цель.
    const inserted = await env.DB.prepare("INSERT INTO goal_items(goal_id,pair_id,created_by,title,created_at) SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM goal_items WHERE goal_id=?)<30")
      .bind(goalId, pair.id, user.tg_id, title, now(), goalId).run();
    if (!inserted.meta.changes) throw new HttpError(409, "Не больше 30 пунктов на цель", "GOAL_ITEMS_LIMIT");
    return json(await state(env, user.tg_id));
  }
  if (request.method === "POST" && /^\/api\/goals\/\d+\/items$/.test(url.pathname)) {
    return addGoalItem();
  }
  // Добавление фильма по выбору из подсказок: карточка собирается из IMDb
  // целиком (название/рейтинг/жанр/длительность), ручной ввод названий нет.
  async function addMovie() {
    validateSchema(body, { imdb_id: { type: "string", required: true } });
    const imdbId = clean(body.imdb_id);
    if (!/^tt\d+$/.test(imdbId)) throw new HttpError(400, "Некорректный идентификатор фильма", "INVALID_IMDB_ID");
    const existing = await env.DB.prepare("SELECT id FROM movies WHERE pair_id=? AND imdb_id=?")
      .bind(pair.id, imdbId).first();
    if (existing) throw new HttpError(409, "Этот фильм уже в списке", "ALREADY_ADDED");
    const info = await movieInfo(env, imdbId);
    // Год из тела запроса — фолбэк, когда IMDb/TMDB не вернули год (новинки).
    // Валидируем только при реальном использовании: иначе прямой POST писал
    // в movies.year любое число (отрицательное, 99999999).
    let manualYear = null;
    if (info.year == null && body.year !== undefined) {
      manualYear = Number(body.year);
      if (!Number.isInteger(manualYear) || manualYear < 1880 || manualYear > new Date().getUTCFullYear() + 1) {
        throw new HttpError(400, "Некорректный год фильма", "INVALID_YEAR");
      }
    }
    // Источник оценки: IMDb (OMDb) или TMDB-фолбэк для новинок без голосов.
    const ratingSource = info.rating ? (info.ratingSource || "imdb") : null;
    const stamp = now();
    try {
      await env.DB.prepare(`INSERT INTO movies(pair_id,created_by,imdb_id,title,year,kind,rating,rating_source,rating_checked_at,genres,runtime,seasons,episodes,url,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(pair.id, user.tg_id, imdbId,
          clean(info.title) || "Без названия",
          info.year ?? manualYear,
          info.kind,
          info.rating,
          ratingSource,
          // Следующая перепроверка — через сутки: сейчас OMDb только что ответил.
          stamp,
          clean(info.genre) || null,
          info.runtime,
          info.seasons,
          info.episodes,
          `https://www.imdb.com/title/${imdbId}/`,
          stamp).run();
    } catch (error) {
      // Гонка: партнёр добавил тот же фильм, пока мы получали данные с IMDb.
      // UNIQUE(pair_id, imdb_id) — честный 409 вместо 500.
      if (String(error?.message || "").includes("UNIQUE constraint failed")) {
        throw new HttpError(409, "Этот фильм уже в списке", "ALREADY_ADDED");
      }
      throw error;
    }
    return json(await state(env, user.tg_id));
  }
  if (request.method === "POST" && url.pathname === "/api/movies") {
    return addMovie();
  }
  // --- Группы фильмов/сериалов ---
  // Создание группы из существующих записей: родитель, затем части; при
  // сбое частично созданная группа удаляется вместе со связями.
  if (request.method === "POST" && url.pathname === "/api/movie-groups") {
    validateSchema(body, {
      title: { type: "string", required: true, maxLength: MOVIE_GROUP_TITLE_MAX },
      group_type: { type: "string" },
      movie_ids: { type: "array", required: true }
    });
    const title = clean(body.title);
    // Лимит — в кодовых точках, как у validateSchema.maxLength: эмодзи
    // в названии не должны съедать лимит вдвое.
    if (!title || [...title].length > MOVIE_GROUP_TITLE_MAX) {
      throw new HttpError(400, "Введите название группы", "INVALID_TITLE");
    }
    const rawType = clean(body.group_type);
    const groupType = rawType ? movieGroupType(rawType) : "collection";
    if (!groupType) throw new HttpError(400, "Неизвестный тип группы", "INVALID_GROUP_TYPE");
    if (!Array.isArray(body.movie_ids)) throw new HttpError(400, "Выберите хотя бы две части", "INVALID_ITEMS");
    const ids = [...new Set(body.movie_ids.map((value) => Number(value)))];
    if (ids.length < 2 || ids.length > MOVIE_GROUP_MAX_ITEMS || ids.some((id) => !positiveId(id))) {
      throw new HttpError(400, "В группе должно быть от 2 до " + MOVIE_GROUP_MAX_ITEMS + " частей", "INVALID_ITEMS");
    }
    const placeholders = ids.map(() => "?").join(",");
    const found = await env.DB.prepare(`SELECT id FROM movies WHERE pair_id=? AND id IN (${placeholders})`)
      .bind(pair.id, ...ids).all();
    if ((found.results || []).length !== ids.length) {
      throw new HttpError(400, "Часть фильмов не найдена", "MOVIE_NOT_FOUND");
    }
    const grouped = await env.DB.prepare(`SELECT movie_id,group_id FROM movie_group_items WHERE movie_id IN (${placeholders})`)
      .bind(...ids).all();
    if ((grouped.results || []).length) {
      const clash = grouped.results[0];
      const clashGroup = await env.DB.prepare("SELECT title FROM movie_groups WHERE id=? AND pair_id=?")
        .bind(clash.group_id, pair.id).first();
      return json({
        error: "Часть фильмов уже состоит в группе «" + (clashGroup?.title || "") + "»",
        code: "ALREADY_GROUPED",
        group_id: clash.group_id,
        group_title: clashGroup?.title || null
      }, 409);
    }
    const groupId = crypto.randomUUID();
    const stamp = now();
    await env.DB.prepare("INSERT INTO movie_groups(id,pair_id,title,group_type,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?)")
      .bind(groupId, pair.id, title, groupType, user.tg_id, stamp, stamp).run();
    try {
      for (let index = 0; index < ids.length; index += 1) {
        await env.DB.prepare("INSERT INTO movie_group_items(pair_id,group_id,movie_id,position,added_by,created_at) VALUES(?,?,?,?,?,?)")
          .bind(pair.id, groupId, ids[index], index, user.tg_id, stamp).run();
      }
    } catch (error) {
      // Частично созданная группа убирается; триггер сносит и её элементы.
      try {
        await env.DB.prepare("DELETE FROM movie_groups WHERE id=? AND pair_id=?").bind(groupId, pair.id).run();
      } catch (rollbackError) {
        console.error("[metric] rollback_failed", JSON.stringify({ op: "movie_group_create", id: groupId, error: String(rollbackError?.message || rollbackError).slice(0, 200) }));
      }
      // Гонка: партнёр успел включить фильм в свою группу — UNIQUE(movie_id).
      if (String(error?.message || "").includes("UNIQUE constraint failed")) {
        throw new HttpError(409, "Часть фильмов уже состоит в группе", "ALREADY_GROUPED");
      }
      throw error;
    }
    return json(await state(env, user.tg_id));
  }
  const movieGroupMatch = url.pathname.match(/^\/api\/movie-groups\/([A-Za-z0-9_-]{1,64})(\/items(?:\/(\d+))?)?$/);
  if (movieGroupMatch) {
    const groupId = movieGroupMatch[1];
    const subPath = movieGroupMatch[2] || "";
    const itemMovieId = movieGroupMatch[3] !== undefined ? Number(movieGroupMatch[3]) : null;
    if (request.method === "GET" && !subPath) {
      return json(await movieGroupDetail(env, pair, groupId, user.tg_id));
    }
    if (request.method === "PATCH" && !subPath) {
      await movieGroupOr404(env, pair.id, groupId);
      const patch = {};
      if (body.title !== undefined) {
        const title = clean(body.title);
        if (!title || [...title].length > MOVIE_GROUP_TITLE_MAX) {
          throw new HttpError(400, "Введите название группы", "INVALID_TITLE");
        }
        patch.title = title;
      }
      if (body.group_type !== undefined) {
        const type = movieGroupType(clean(body.group_type));
        if (!type) throw new HttpError(400, "Неизвестный тип группы", "INVALID_GROUP_TYPE");
        patch.group_type = type;
      }
      const stamp = now();
      const ops = [];
      if (body.order !== undefined) {
        if (!Array.isArray(body.order)) throw new HttpError(400, "Некорректный порядок", "INVALID_ORDER");
        const current = await env.DB.prepare("SELECT movie_id FROM movie_group_items WHERE group_id=? AND pair_id=?")
          .bind(groupId, pair.id).all();
        const currentIds = (current.results || []).map((row) => Number(row.movie_id));
        const orderIds = body.order.map((value) => Number(value));
        // Порядок обязан быть перестановкой текущего состава: без пропусков,
        // повторов и посторонних записей.
        const sortedCurrent = [...currentIds].sort((a, b) => a - b);
        const sortedOrder = [...orderIds].sort((a, b) => a - b);
        if (orderIds.length !== currentIds.length || sortedOrder.some((id, i) => id !== sortedCurrent[i]) || new Set(orderIds).size !== orderIds.length) {
          throw new HttpError(400, "Порядок должен включать все части группы", "INVALID_ORDER");
        }
        const orderCases = orderIds.map(() => "WHEN ? THEN ?").join(" ");
        ops.push(env.DB.prepare(`UPDATE movie_group_items SET position = CASE movie_id ${orderCases} END WHERE group_id=? AND pair_id=?`)
          .bind(...orderIds.flatMap((movieId, index) => [movieId, index]), groupId, pair.id));
      }
      const sets = [];
      const values = [];
      if (patch.title !== undefined) { sets.push("title=?"); values.push(patch.title); }
      if (patch.group_type !== undefined) { sets.push("group_type=?"); values.push(patch.group_type); }
      if (!sets.length && body.order === undefined) throw new HttpError(400, "Нечего менять", "NOTHING_TO_UPDATE");
      if (sets.length) {
        sets.push("updated_at=?");
        values.push(stamp, groupId, pair.id);
        ops.push(env.DB.prepare(`UPDATE movie_groups SET ${sets.join(",")} WHERE id=? AND pair_id=?`).bind(...values));
      }
      // Каждый оператор — отдельная SQL-команда (порядок — одна CASE-команда).
      for (const statement of ops) await statement.run();
      return json(await state(env, user.tg_id));
    }
    if (request.method === "DELETE" && !subPath) {
      await movieGroupOr404(env, pair.id, groupId);
      // Расформирование: триггер movie_groups_after_delete_cleanup снимает связи.
      await env.DB.prepare("DELETE FROM movie_groups WHERE id=? AND pair_id=?").bind(groupId, pair.id).run();
      return json(await state(env, user.tg_id));
    }
    if (request.method === "POST" && subPath === "/items") {
      await movieGroupOr404(env, pair.id, groupId);
      const movieId = Number(body.movie_id);
      if (!positiveId(movieId)) throw new HttpError(400, "Некорректный идентификатор фильма", "INVALID_ID");
      const movie = await env.DB.prepare("SELECT id FROM movies WHERE id=? AND pair_id=?").bind(movieId, pair.id).first();
      if (!movie) throw new HttpError(404, "Фильм не найден", "NOT_FOUND");
      const existing = await env.DB.prepare("SELECT group_id FROM movie_group_items WHERE movie_id=?").bind(movieId).first();
      const alreadyHere = existing && existing.group_id === groupId;
      const moveFrom = clean(body.move_from_group_id) || null;
      if (existing && !alreadyHere && moveFrom !== existing.group_id) {
        const clashGroup = await env.DB.prepare("SELECT title FROM movie_groups WHERE id=? AND pair_id=?")
          .bind(existing.group_id, pair.id).first();
        return json({
          error: "Фильм уже состоит в группе «" + (clashGroup?.title || "") + "»",
          code: "ALREADY_GROUPED",
          group_id: existing.group_id,
          group_title: clashGroup?.title || null
        }, 409);
      }
      if (alreadyHere) {
        return json({ error: "Фильм уже в этой группе", code: "ALREADY_GROUPED", group_id: groupId }, 409);
      }
      // Перенос: исходная группа с двумя частями после изъятия одной
      // расформировывается — уборку планируем в том же batch.
      let sourceCleanup = null;
      if (existing) {
        await movieGroupOr404(env, pair.id, existing.group_id);
        const sourceCount = await env.DB.prepare("SELECT COUNT(*) AS n FROM movie_group_items WHERE group_id=? AND pair_id=?")
          .bind(existing.group_id, pair.id).first();
        if (Number(sourceCount?.n || 0) === 2) sourceCleanup = existing.group_id;
      }
      const posRow = await env.DB.prepare("SELECT COALESCE(MAX(position),-1)+1 AS next_pos FROM movie_group_items WHERE group_id=? AND pair_id=?")
        .bind(groupId, pair.id).first();
      const stamp = now();
      if (existing) {
        const moved = await env.DB.prepare("UPDATE movie_group_items SET group_id=?, position=?, added_by=?, created_at=? WHERE group_id=? AND movie_id=? AND pair_id=?")
          .bind(groupId, Number(posRow?.next_pos || 0), user.tg_id, stamp, existing.group_id, movieId, pair.id).run();
        if (!Number(moved?.meta?.changes || 0)) throw new HttpError(404, "Часть не найдена в группе", "NOT_FOUND");
      } else {
        try {
          await env.DB.prepare("INSERT INTO movie_group_items(pair_id,group_id,movie_id,position,added_by,created_at) VALUES(?,?,?,?,?,?)")
            .bind(pair.id, groupId, movieId, Number(posRow?.next_pos || 0), user.tg_id, stamp).run();
        } catch (error) {
          if (String(error?.message || "").includes("UNIQUE constraint failed")) {
            throw new HttpError(409, "Фильм уже состоит в группе", "ALREADY_GROUPED");
          }
          throw error;
        }
      }
      if (existing && sourceCleanup) {
        await env.DB.prepare("DELETE FROM movie_groups WHERE id=? AND pair_id=?").bind(sourceCleanup, pair.id).run();
      } else if (existing) {
        await disbandGroupIfSingleton(env, pair.id, existing.group_id);
      }
      return json(await state(env, user.tg_id));
    }
    if (request.method === "DELETE" && itemMovieId !== null) {
      await movieGroupOr404(env, pair.id, groupId);
      if (!positiveId(itemMovieId)) throw new HttpError(400, "Некорректный идентификатор фильма", "INVALID_ID");
      const item = await env.DB.prepare("SELECT movie_id FROM movie_group_items WHERE group_id=? AND movie_id=? AND pair_id=?")
        .bind(groupId, itemMovieId, pair.id).first();
      if (!item) throw new HttpError(404, "Часть не найдена в группе", "NOT_FOUND");
      await env.DB.prepare("DELETE FROM movie_group_items WHERE group_id=? AND movie_id=? AND pair_id=?")
        .bind(groupId, itemMovieId, pair.id).run();
      await disbandGroupIfSingleton(env, pair.id, groupId);
      return json(await state(env, user.tg_id));
    }
  }
  // Новая копилка: личная (видна только автору) или общая (вся пара).
  if (request.method === "POST" && url.pathname === "/api/savings") {
    validateSchema(body, { title: { type: "string", required: true, maxLength: 120 }, target: { type: "number", required: true, errorCode: "INVALID_AMOUNT" }, kind: { type: "string", required: true, enum: ["personal", "shared"] } });
    const title = textField(body, "title", 120, "Название копилки");
    const target = moneyAmount(body.target, "Цель");
    await env.DB.prepare("INSERT INTO savings(pair_id,created_by,kind,title,target,collected,created_at) VALUES(?,?,?,?,?,0,?)")
      .bind(pair.id, user.tg_id, clean(body.kind), title, target, now()).run();
    return json(await state(env, user.tg_id));
  }
  async function completeDaily() {
    if (!pair.user_b) throw new HttpError(409, "Ритуал дня откроется, когда партнёр присоединится", "PAIR_INCOMPLETE");
    const daily = await dailyFor(env, pair.id, pair.timezone, user.tg_id);
    if (daily.done) return json({ ...(await state(env, user.tg_id)), awarded: false });

    const stamp = now();
    // Ритуал и начисление XP атомарны на уровне триггера
    // daily_completions_xp_after_insert: вставка строки дня — единственный шаг.
    const insertedDaily = await env.DB.prepare("INSERT OR IGNORE INTO daily_completions(pair_id,tg_id,day,completed_at) VALUES(?,?,?,?)")
      .bind(pair.id, user.tg_id, daily.day, stamp).run();
    // Отдельного счётчика у пары больше нет: «Вместе XP» — сумма личных очков
    // обоих партнёров (points), считается на выводе из users, а не в pairs.
    const captured = Number(insertedDaily?.meta?.changes || 0) > 0;
    if (!captured) {
      // Ритуал уже был отмечен — повторный запрос полностью идемпотентен.
      return json({ ...(await state(env, user.tg_id)), awarded: false });
    }
    return json({ ...(await state(env, user.tg_id)), awarded: true });
  }
  if (request.method === "POST" && url.pathname === "/api/daily/done") {
    return completeDaily();
  }
  if (await itemRoute(env, pair, user, request.method, url.pathname, body)) {
    return json(await state(env, user.tg_id));
  }
  throw new HttpError(404, "Раздел не найден", "NOT_FOUND");
}

// Повтор при сетевой ошибке безопасен только для методов, у которых нет
// побочного эффекта в чате: обрыв соединения и таймаут (AbortSignal) не говорят,
// дошёл ли запрос до Telegram. Для sendMessage повтор после таймаута давал бы
// второе сообщение, поэтому сеть ретраится только для идемпотентных методов,
// а 429 — для всех: там Telegram явно отверг вызов и ничего не отправил.
const TELEGRAM_IDEMPOTENT = new Set([
  "getMe", "getWebhookInfo", "setWebhook", "deleteWebhook", "setMyCommands", "setChatMenuButton"
]);

async function telegram(env, method, payload, attempt = 0) {
  try {
    return await botApi[method](payload);
  } catch (error) {
    const code = Number(error?.code || 0);
    if (code === 429 && attempt < 2) {
      return telegram(env, method, payload, attempt + 1);
    }
    // isTelegramApi — ответ самого Bot API (description от Telegram);
    // сетевые ошибки до сюда не доходят. По этому признаку
    // deliverActionNotification отличает отказ sendWidget (можно слать
    // callback-fallback) от потерянного ответа (нельзя слепо дублировать).
    if (code && error && typeof error === "object") error.isTelegramApi = true;
    throw error;
  }
}
function appUrl(env, requestUrl) {
  return `${(env.APP_ORIGIN || requestUrl.origin).replace(/\/$/, "")}/app`;
}

async function openApp(env, chatId, requestUrl, text) {
  // parse_mode HTML: сводки и напоминания собираются через richToHtml
  // (всё экранировано, теги закрыты статически). Статические тексты вебхука
  // не содержат <>& и безопасны в HTML-режиме.
  return telegram(env, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: [[{ text: "Открыть наше пространство", web_app: { url: appUrl(env, requestUrl) } }]] }
  });
}

// ------------------------------------------------------------------
// Кнопки действий в уведомлениях (план duoplan_notification_actions, v2).
// direct_action — HTML Widget (Bot API 10.4): цвет каждой кнопки — цвет её
// события (календарь/Фло), для вторичных — серый; действие — widget_query
// с одноразовым nonce из telegram_action_tokens. Fallback при отказе
// sendWidget — нативная inline-клавиатура с HMAC-подписанным callback_data,
// где доступны только red/green/blue (gray = стиль по умолчанию).
// form_action/navigation — одна контекстная web_app-кнопка с dp_*-ссылкой.
// ------------------------------------------------------------------

// Серверная палитра акцентов — зеркало ACCENT_PALETTES в public/app.js
// (тест test_notification_actions проверяет равенство). Ключ из
// users.accent_color проверяется по ACCENT_KEYS; в chat_data уходит только
// ключ, HEX выбирает Widget по теме Telegram (light/dark).
const ACCENT_HEX = {
  berry: { light: "#b85464", dark: "#d97383" },
  sage: { light: "#55766a", dark: "#7ba394" },
  ocean: { light: "#4a6f8f", dark: "#7fa3c0" },
  violet: { light: "#7a5f9e", dark: "#a48cc9" },
  amber: { light: "#9a5a24", dark: "#d3924e" }
};

// Цвета событий — зеркало CSS-переменных приложения (--cal-* и --flo-*).
// Кнопка действия красится в цвет своего события, а не в персональный
// акцент: так зелёный план, красная дата и бирюзовый Фло узнаваемы в чате.
// neutral — серый для вторичных кнопок подтверждения; приватность события
// цвет не меняет: личный план остаётся зелёным, личная дата — красной.
const BUTTON_COLOR_HEX = {
  ...ACCENT_HEX,
  task: { light: "#4f8a5f", dark: "#86c79a" },
  date: { light: "#c25550", dark: "#e88a84" },
  birthday: { light: "#8a6bb8", dark: "#b39ddb" },
  wish: { light: "#a16207", dark: "#f0c24e" },
  flo_period: { light: "#d64545", dark: "#f2766f" },
  flo_fertile: { light: "#2e9c8d", dark: "#55c3b2" },
  neutral: { light: "#948d86", dark: "#9d958c" }
};
// Нативная клавиатура Telegram умеет только red/green/blue и «по умолчанию».
const BUTTON_STYLE = {
  task: "success",
  date: "danger",
  flo_period: "danger",
  birthday: "primary",
  wish: "primary",
  flo_fertile: "primary",
  neutral: null
};
const buttonStyle = (key) => BUTTON_STYLE[key] ?? null;

const WIDGET_TOKEN_TTL = 3 * 86400000;   // nonce живёт 3 дня
const WIDGET_REGISTRY_TTL = 7 * 86400000; // реестр — 7 дней (акцент-синк)

// Фиксированный HTML-шаблон Widget: состояние целиком в chat_data
// ({"a":accentKey,"d":doneText|null,"acts":[[token,label],...]}), поэтому
// смена акцента — это editMessageWidgetData + chatDataChanged, без замены
// кода. Кнопки — единственные элементы; инпутов в Widget нет.
function buildActionWidgetHtml() {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;background:transparent}
body{padding:10px 12px;font-family:inherit}
#w{display:flex;flex-direction:column;gap:8px}
button{width:100%;min-height:44px;border:0;border-radius:12px;background:var(--acc);color:var(--on);font:inherit;font-weight:700;cursor:pointer;padding:0 12px}
button[disabled]{opacity:.55;cursor:default}
#st{font-size:13px;opacity:.75;text-align:center;min-height:1em;padding-top:2px}
</style></head><body><div id="w"></div><div id="st"></div><script>
(function(){
var W=window.TelegramWidget;if(!W)return;
var A=${JSON.stringify(BUTTON_COLOR_HEX)};
function lum(h){var n=parseInt(h.slice(1),16);var r=(n>>16&255)/255,g=(n>>8&255)/255,b=(n&255)/255;
function f(c){return c<=0.03928?c/12.92:Math.pow((c+0.055)/1.055,2.4)}
return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b)}
function onC(h){return (1.05)/(lum(h)+0.05)>=4.5?"#ffffff":"#17212b"}
function render(){
var s={};try{s=JSON.parse(W.chatData||"{}")}catch(e){}
var p=A[s.a]||A.berry;var bg=W.colorScheme==="dark"?p.dark:p.light;
document.documentElement.style.setProperty("--acc",bg);
document.documentElement.style.setProperty("--on",onC(bg));
var box=document.getElementById("w");box.innerHTML="";
(s.acts||[]).forEach(function(a){
var c=A[a[2]]||p;var cb=W.colorScheme==="dark"?c.dark:c.light;
var b=document.createElement("button");b.type="button";b.textContent=a[1];
b.style.setProperty("--acc",cb);b.style.setProperty("--on",onC(cb));
if(s.d){b.disabled=true}
b.onclick=function(){if(s.d)return;
// TelegramWidget: один запрос за раз — блокируем все кнопки до ответа,
// иначе второй тап отклонится NOT_ALLOWED/PENDING и покажет ложную ошибку.
var bs=box.querySelectorAll("button");for(var i=0;i<bs.length;i++)bs[i].disabled=true;
W.request(a[0]).then(function(r){document.getElementById("st").textContent=(r&&r.result)||"Готово";},
function(){for(var j=0;j<bs.length;j++)bs[j].disabled=false;document.getElementById("st").textContent="Не удалось — попробуйте ещё раз";});};
box.appendChild(b);});
document.getElementById("st").textContent=s.d||"";
}
W.onEvent("chatDataChanged",render);W.onEvent("themeChanged",render);
render();if(W.ready)W.ready();
})();
</script></body></html>`;
}

// Одноразовый nonce для Widget-действия. Хранит всю бизнес-привязку:
// получатель, тип, ресурс, дату и статус — payload клиента не источник истины.
async function createActionToken(env, spec) {
  const token = hex(crypto.getRandomValues(new Uint8Array(16)));
  const stamp = now();
  await env.DB.prepare(`INSERT INTO telegram_action_tokens(token,tg_id,action_type,ref_id,action_date,status,group_id,created_at,expires_at)
    VALUES(?,?,?,?,?,?,?,?,?)`)
    .bind(token, spec.tgId, spec.actionType, spec.refId, spec.actionDate || null, spec.status || null,
      spec.groupId || null, stamp, stamp + WIDGET_TOKEN_TTL).run();
  return token;
}

// Атомарное потребление nonce: UPDATE ... WHERE consumed_at IS NULL —
// два одновременных клика не выполнят действие дважды.
async function consumeActionToken(env, token, tgId) {
  const stamp = now();
  const res = await env.DB.prepare(`UPDATE telegram_action_tokens SET consumed_at=?
    WHERE token=? AND tg_id=? AND consumed_at IS NULL AND expires_at>?`)
    .bind(stamp, token, tgId, stamp).run();
  return Number(res.meta?.changes) === 1;
}

// После выбора одного статуса препарата закрываем всю группу nonce —
// альтернативная кнопка того же сообщения тоже становится недействительной.
async function consumeActionTokenGroup(env, groupId) {
  if (!groupId) return;
  await env.DB.prepare(`UPDATE telegram_action_tokens SET consumed_at=? WHERE group_id=? AND consumed_at IS NULL`)
    .bind(now(), groupId).run();
}

// Подпись fallback callback_data: HMAC-SHA256(WEBHOOK_SECRET) от строки
// «dp1|<code>|<params>|<tgId>», первые 12 байт hex (24 символа). Привязка к
// tg_id получателя: скопированный payload другого пользователя не сработает.
async function callbackSignature(env, payload) {
  return hex(await hmac(env.WEBHOOK_SECRET, payload)).slice(0, 24);
}

// Текст Web App-кнопки для form_action/navigation + URL с dp_*-параметрами.
// В query — только тип цели, дата и числовой id: имён, дозировок и прочих
// персональных данных в ссылке нет.
function actionTargetUrl(env, requestUrl, target) {
  const base = appUrl(env, requestUrl);
  const url = parseUrlString(base);
  if (!url) {
    // Внутренний адрес из конфигурации с неразборчивым query не должен
    // ронять отправку уведомления: собираем dp_*-параметры напрямую.
    const params = [`dp_v=1`, `dp_target=${encodeURIComponent(target.type)}`];
    if (target.day) params.push(`dp_day=${encodeURIComponent(target.day)}`);
    if (Number.isInteger(target.id)) params.push(`dp_id=${target.id}`);
    return `${base}${base.includes("?") ? "&" : "?"}${params.join("&")}`;
  }
  url.searchParams.set("dp_v", "1");
  url.searchParams.set("dp_target", target.type);
  if (target.day) url.searchParams.set("dp_day", target.day);
  if (Number.isInteger(target.id)) url.searchParams.set("dp_id", String(target.id));
  return url.toString();
}

// Отправка direct_action: Widget с цветами событий на кнопках; при отказе
// Bot API (isTelegramApi) — нативная клавиатура с HMAC-callback без общей
// ссылки. Сетевые ошибки и потерянный ответ НЕ запускают fallback вслепую:
// сообщение могло уже уйти, а дедуп notification_log не даст повторить.
async function sendActionNotification(env, member, kind, text, action, requestUrl) {
  const user = await env.DB.prepare("SELECT accent_color FROM users WHERE tg_id=?").bind(member).first();
  const accent = ACCENT_KEYS.includes(user?.accent_color) ? user.accent_color : "berry";
  const stamp = now();
  if (action.mode === "direct_action") {
    const groupId = hex(crypto.getRandomValues(new Uint8Array(8)));
    const specs = action.buttons.map(b => ({
      tgId: member,
      actionType: b.action.type,
      refId: b.action.refId,
      actionDate: b.action.actionDate || null,
      status: b.action.status || null,
      groupId
    }));
    const tokens = [];
    for (const spec of specs) tokens.push(await createActionToken(env, spec));
    const chatData = JSON.stringify({
      a: accent,
      d: null,
      acts: action.buttons.map((b, i) => [tokens[i], b.text, b.color || action.color || null])
    });
    try {
      const sent = await telegram(env, "sendWidget", {
        chat_id: member,
        html: buildActionWidgetHtml(),
        caption: text,
        parse_mode: "HTML",
        show_caption_above_media: true,
        allow_queries: true,
        chat_data: chatData
      });
      // Реестр для accent-синка и сверки message_id: best-effort, сам
      // widget_query работает и без него (nonce — источник истины).
      try {
        await env.DB.prepare(`INSERT INTO telegram_notification_widgets(tg_id,chat_id,message_id,kind,chat_data,created_at,expires_at)
          VALUES(?,?,?,?,?,?,?)`)
          .bind(member, member, sent?.message_id ?? 0, kind, chatData, stamp, stamp + WIDGET_REGISTRY_TTL).run();
      } catch (registryError) {
        console.error("widget registry failed", registryError);
      }
      return true;
    } catch (error) {
      if (!error?.isTelegramApi) throw error;
      console.error("sendWidget rejected, callback fallback", error?.message);
    }
    // Fallback: нативная клавиатура, по кнопке на действие, без web_app.
    const rows = [];
    for (const b of action.buttons) {
      const style = buttonStyle(b.color || action.color);
      rows.push([{
        text: b.text,
        callback_data: await callbackPayloadFor(env, member, b.action),
        ...(style ? { style } : {})
      }]);
    }
    await telegram(env, "sendMessage", {
      chat_id: member,
      text,
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: rows }
    });
    return true;
  }
  // form_action / navigation: ровно одна контекстная web_app-кнопка.
  const url = actionTargetUrl(env, requestUrl, action.target);
  const style = buttonStyle(action.color);
  await telegram(env, "sendMessage", {
    chat_id: member,
    text,
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: [[{ text: action.buttonText, web_app: { url }, ...(style ? { style } : {}) }]] }
  });
  return true;
}

// callback_data для fallback-кнопки: короткий подписанный payload.
// Форматы: dp1|td|<taskId>|<sig> (task done),
//          dp1|ht|<medId>|<YYYYMMDD>|<sig> / dp1|hs|... (health taken/skipped).
async function callbackPayloadFor(env, tgId, actionSpec) {
  if (actionSpec.type === "task_done") {
    const body = `dp1|td|${actionSpec.refId}`;
    return `${body}|${await callbackSignature(env, `${body}|${tgId}`)}`;
  }
  if (actionSpec.type === "health_med") {
    const code = actionSpec.status === "skipped" ? "hs" : "ht";
    const ymd = String(actionSpec.actionDate || "").replace(/-/g, "");
    const body = `dp1|${code}|${actionSpec.refId}|${ymd}`;
    return `${body}|${await callbackSignature(env, `${body}|${tgId}`)}`;
  }
  throw new HttpError(500, "Неизвестный тип действия", "BAD_ACTION");
}

// ---- Общие бизнес-операции кнопок (Widget и callback fallback) ----
// Обе поверхности вызывают их с уже проверенными сервером параметрами:
// Widget — из строки nonce, callback — из подписанного payload.

// «Выполнено» для плана: та же семантика, что POST /api/tasks/:id/done —
// условный UPDATE по status='open', проверки пары и приватности перед ним.
async function executeTaskDone(env, tgId, taskId) {
  const user = await env.DB.prepare("SELECT tg_id FROM users WHERE tg_id=?").bind(tgId).first();
  if (!user) return "unavailable";
  const pair = await membership(env, tgId);
  if (!pair) return "unavailable";
  let visible;
  try {
    visible = await ensureTaskVisible(env, pair, { tg_id: tgId }, taskId);
  } catch {
    return "unavailable"; // 404 приватности — нейтрально, без раскрытия
  }
  if (!visible) return "unavailable";
  const res = await env.DB.prepare("UPDATE tasks SET status='done',completed_by=?,completed_at=? WHERE id=? AND pair_id=? AND status='open'")
    .bind(tgId, now(), taskId, pair.id).run();
  if (Number(res.meta?.changes) === 1) return "done";
  const current = await env.DB.prepare("SELECT status FROM tasks WHERE id=? AND pair_id=?").bind(taskId, pair.id).first();
  return current?.status === "done" ? "already" : "unavailable";
}

// «Принят» / «Пропущен» для препарата: один итог за день, дата — из
// nonce/payload уведомления, не текущая. Противоположная существующая
// отметка не перезаписывается — только предложение исправить в приложении.
async function executeHealthMedStatus(env, tgId, medId, actionDate, status) {
  if (!["taken", "skipped"].includes(status)) return "unavailable";
  const user = await env.DB.prepare("SELECT tg_id,timezone FROM users WHERE tg_id=?").bind(tgId).first();
  if (!user) return "unavailable";
  if (!cycleValidDate(actionDate)) return "unavailable";
  const tz = validTimeZone(user.timezone) || DEFAULT_TZ;
  if (actionDate > localDay(tz, now() * 1000)) return "unavailable"; // будущая дата
  const med = await env.DB.prepare("SELECT id,start_date,end_date,status FROM health_meds WHERE id=? AND tg_id=?")
    .bind(medId, tgId).first();
  // Препарат удалён, чужой, на паузе/завершён или дата вне курса — действие
  // устарело: паузу/завершение, поставленные после отправки, уважаем.
  if (!med || med.status !== "active") return "unavailable";
  if (med.start_date && actionDate < med.start_date) return "unavailable";
  if (med.end_date && actionDate > med.end_date) return "unavailable";
  const existing = await env.DB.prepare("SELECT status FROM health_med_logs WHERE med_id=? AND tg_id=? AND date=?")
    .bind(medId, tgId, actionDate).first();
  if (existing) return existing.status === status ? "already" : "conflict";
  const stamp = now();
  // ON CONFLICT DO NOTHING: два почти одновременных нажатия не создают
  // вторую строку и не перезаписывают итог.
  await env.DB.prepare(`INSERT INTO health_med_logs(med_id,tg_id,date,status,created_at,updated_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(med_id,date) DO NOTHING`)
    .bind(medId, tgId, actionDate, status, stamp, stamp).run();
  return "done";
}

const ACTION_RESULT_TEXT = {
  done: {
    task_done: "План отмечен выполненным",
    health_med: "Принято",
    health_med_skipped: "Отмечено как пропущенное"
  },
  already: {
    task_done: "Уже выполнено",
    health_med: "Уже отмечено"
  },
  conflict: { health_med: "На эту дату уже есть другая отметка — измените её в приложении" },
  unavailable: { task_done: "Действие недоступно", health_med: "Действие недоступно" },
  stale: { task_done: "Кнопка устарела — откройте DuoPlan через меню бота", health_med: "Кнопка устарела — откройте DuoPlan через меню бота" }
};

function actionResultText(actionType, status, detail = null) {
  if (status === "done" && actionType === "health_med" && detail === "skipped") {
    return ACTION_RESULT_TEXT.done.health_med_skipped;
  }
  return ACTION_RESULT_TEXT[status]?.[actionType] || "Действие недоступно";
}

// Разбор результата бизнес-операции в (код, текст) для Widget/callback.
async function runActionOperation(env, tgId, actionType, refId, actionDate, status) {
  if (actionType === "task_done") {
    const ref = Number(refId);
    if (!positiveId(ref)) return "unavailable";
    return executeTaskDone(env, tgId, ref);
  }
  if (actionType === "health_med") {
    const ref = Number(refId);
    if (!positiveId(ref)) return "unavailable";
    return executeHealthMedStatus(env, tgId, ref, actionDate, status);
  }
  return "unavailable";
}

// Обновление chat_data Widget после действия: кнопки блокируются,
// показывается подтверждённый результат. Best-effort — действие уже
// зафиксировано в SQLite, ошибка Telegram API только логируется.
async function updateWidgetChatData(env, chatId, messageId, resultText, accent) {
  try {
    const row = await env.DB.prepare("SELECT chat_data FROM telegram_notification_widgets WHERE chat_id=? AND message_id=?")
      .bind(chatId, messageId).first();
    if (!row?.chat_data) return;
    const state = JSON.parse(row.chat_data);
    state.d = resultText;
    if (accent) state.a = accent;
    const chatData = JSON.stringify(state);
    try {
      await telegram(env, "editMessageWidgetData", { chat_id: chatId, message_id: messageId, chat_data: chatData });
    } catch (editError) {
      // «message is not modified» и недоступное сообщение — не страшно.
      if (!/not modified|message to edit not found|message can't be edited/i.test(String(editError?.message || editError))) {
        console.error("editMessageWidgetData failed", editError);
      }
    }
    await env.DB.prepare("UPDATE telegram_notification_widgets SET chat_data=?, status='consumed' WHERE chat_id=? AND message_id=?")
      .bind(chatData, chatId, messageId).run();
  } catch (error) {
    console.error("widget state update failed", error);
  }
}

// Перекраска актуальных Widget-уведомлений после смены accent_color:
// chat_data редактируется через editMessageWidgetData, открытый Widget
// получает chatDataChanged и меняет CSS-переменную без замены HTML.
// Обновляем только активные и не просроченные записи (до 30 штук),
// последовательно; недоступные сообщения помечаем stale.
async function syncWidgetAccents(env, tgId, accentKey) {
  const key = ACCENT_KEYS.includes(accentKey) ? accentKey : "berry";
  const rows = (await env.DB.prepare(`SELECT chat_id,message_id,chat_data FROM telegram_notification_widgets
    WHERE tg_id=? AND status='active' AND expires_at>? ORDER BY id DESC LIMIT 30`)
    .bind(tgId, now()).all()).results || [];
  for (const row of rows) {
    try {
      const state = JSON.parse(row.chat_data || "{}");
      state.a = key;
      const chatData = JSON.stringify(state);
      await telegram(env, "editMessageWidgetData", { chat_id: row.chat_id, message_id: row.message_id, chat_data: chatData });
      await env.DB.prepare("UPDATE telegram_notification_widgets SET chat_data=? WHERE chat_id=? AND message_id=?")
        .bind(chatData, row.chat_id, row.message_id).run();
    } catch (error) {
      console.error("widget accent update failed", row.message_id, error?.message || error);
      if (/message to edit not found|message can't be edited|chat not found/i.test(String(error?.message || error))) {
        await env.DB.prepare("UPDATE telegram_notification_widgets SET status='stale' WHERE chat_id=? AND message_id=?")
          .bind(row.chat_id, row.message_id).run();
      }
    }
  }
}

// Основной обработчик widget_query (Bot API 10.4): Telegram подтверждает
// from.id, data — недоверенный lookup key одноразового nonce.
async function handleNotificationWidgetQuery(env, q) {
  const answer = (data) => telegram(env, "answerWidgetQuery", { widget_query_id: q.id, data: String(data || "").slice(0, 1000) })
    .catch(error => console.error("answerWidgetQuery failed", error));
  try {
    const tgId = positiveId(q?.from?.id) ? Number(q.from.id) : null;
    const chatId = positiveId(q?.chat?.id) ? Number(q.chat.id) : null;
    const data = typeof q?.data === "string" ? q.data : "";
    if (!tgId || !chatId || q?.chat?.type !== "private" || chatId !== tgId || !q?.message_id || !data || data.length > 64) {
      await answer("Недоступно");
      return;
    }
    const token = await env.DB.prepare("SELECT * FROM telegram_action_tokens WHERE token=?").bind(data).first();
    // Одноразовость и TTL — атомарным UPDATE: параллельный второй клик
    // получит changes=0 и не выполнит действие повторно.
    const fresh = token && await consumeActionToken(env, data, tgId);
    if (!fresh) {
      await answer("Кнопка устарела или недоступна");
      return;
    }
    let status;
    try {
      status = await runActionOperation(env, tgId, token.action_type, token.ref_id, token.action_date, token.status);
    } catch (opError) {
      // Операция не выполнилась (транзиентный сбой базы и т.п.) — возвращаем
      // nonce, иначе кнопка была бы мертва до TTL при живом действии.
      try {
        await env.DB.prepare("UPDATE telegram_action_tokens SET consumed_at=NULL WHERE token=? AND tg_id=?")
          .bind(data, tgId).run();
      } catch (restoreError) {
        console.error("action token restore failed", restoreError);
      }
      throw opError;
    }
    if (status === "done" || status === "already" || status === "conflict") {
      await consumeActionTokenGroup(env, token.group_id);
    }
    const text = actionResultText(token.action_type, status, token.status);
    await answer(text);
    // Подтверждённое состояние — в chat_data: Widget перерисует кнопки
    // disabled по chatDataChanged. Не ждём его: ответ уже ушёл.
    await updateWidgetChatData(env, chatId, q.message_id, text, null);
  } catch (error) {
    console.error("widget_query failed", error);
    try { await answer("Не удалось сохранить. Попробуйте ещё раз"); } catch {}
  }
}

// Fallback-обработчик callback_query (только когда sendWidget отклонён
// Bot API): HMAC-подписанный payload, те же бизнес-операции.
async function handleNotificationCallback(env, cb) {
  const cbId = cb?.id;
  const answer = (text) => telegram(env, "answerCallbackQuery", { callback_query_id: cbId, text: String(text || "").slice(0, 200) })
    .catch(error => console.error("answerCallbackQuery failed", error));
  try {
    const tgId = positiveId(cb?.from?.id) ? Number(cb.from.id) : null;
    const chat = cb?.message?.chat;
    const msgFrom = cb?.message?.from;
    const data = typeof cb?.data === "string" ? cb.data : "";
    const staleText = "Кнопка устарела — откройте DuoPlan через меню бота";
    if (!cbId || !tgId || chat?.type !== "private" || Number(chat.id) !== tgId
        || (msgFrom && msgFrom.is_bot !== true) || !env.WEBHOOK_SECRET || !data || data.length > 64) {
      await answer("Действие недоступно");
      return;
    }
    const parts = data.split("|");
    // dp1|<code>|<params...>|<sig24>
    let actionType = null, refId = null, actionDate = null, status = null, signed = "";
    if (parts.length === 4 && parts[0] === "dp1" && parts[1] === "td") {
      actionType = "task_done"; refId = Number(parts[2]); signed = `dp1|td|${parts[2]}|${tgId}`;
    } else if (parts.length === 5 && parts[0] === "dp1" && ["ht", "hs"].includes(parts[1])) {
      actionType = "health_med"; refId = Number(parts[2]); actionDate = `${parts[3].slice(0, 4)}-${parts[3].slice(4, 6)}-${parts[3].slice(6, 8)}`;
      status = parts[1] === "hs" ? "skipped" : "taken";
      signed = `dp1|${parts[1]}|${parts[2]}|${parts[3]}|${tgId}`;
    } else {
      await answer(staleText);
      return;
    }
    const expected = await callbackSignature(env, signed);
    const given = parts[parts.length - 1];
    if (!positiveId(refId) || !safeEqual(expected, given)) {
      await answer(staleText);
      return;
    }
    const result = await runActionOperation(env, tgId, actionType, refId, actionDate, status);
    const text = actionResultText(actionType, result, status);
    await answer(text);
    // Убираем отработавшую клавиатуру: использованная кнопка не должна
    // выглядеть активной. Сбой правки не отменяет сохранённое действие.
    try {
      await telegram(env, "editMessageReplyMarkup", {
        chat_id: chat.id, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] }
      });
    } catch (editError) {
      console.error("editMessageReplyMarkup failed", editError);
    }
  } catch (error) {
    console.error("callback_query failed", error);
    try { await answer("Не удалось сохранить. Попробуйте ещё раз"); } catch {}
  }
}

async function webhook(request, env, url) {
  if (!env.WEBHOOK_SECRET || !safeEqual(request.headers.get("x-telegram-bot-api-secret-token"), env.WEBHOOK_SECRET)) {
    return { status: 403, headers: {}, body: "Forbidden" };
  }
  // Схема (включая индекс по received_at) создаётся до INSERT дедупликации.
  await ensureSchemaOnce(env);
  // Fail closed ДО дедупликации: при неверной конфигурации приватного режима
  // update не должен помечаться как обработанный — иначе повтор Telegram
  // после задания OWNER_IDS будет проглочен дедупом (WEBHOOK-01).
  if (String(env?.PRIVATE_BOT || "") === "true" && !ownerIds(env).length) {
    throw new HttpError(503, "Приватный бот настроен без OWNER_IDS", "PRIVATE_BOT_MISCONFIGURED");
  }
  // Чистку дедуп-таблицы делаем в cron (sendDigests), а не здесь: минус один
  // запрос на каждый апдейт вебхука (репорт 2026-11-03, §5.5).

  let update;
  try {
    update = await request.json();
  } catch {
    return json({ ok: true });
  }
  const updateId = positiveId(update?.update_id) ? update.update_id : null;
  let recorded = false;
  if (updateId) {
    const seen = await env.DB.prepare("INSERT OR IGNORE INTO telegram_updates(update_id,received_at) VALUES(?,?)")
      .bind(updateId, now()).run();
    if (!seen.meta.changes) return json({ ok: true });
    recorded = true;
  }
  // widget_query / callback_query — кнопки действий уведомлений. Обработчики
  // сами отвечают Telegram (answerWidgetQuery/answerCallbackQuery) на всех
  // ветках; сбой снимает дедуп-отметку, чтобы Telegram мог повторить апдейт.
  if (update?.widget_query || update?.callback_query) {
    try {
      if (update.widget_query) await handleNotificationWidgetQuery(env, update.widget_query);
      else await handleNotificationCallback(env, update.callback_query);
    } catch (error) {
      console.error("action query failed", error);
      if (recorded && updateId) {
        try {
          await env.DB.prepare("DELETE FROM telegram_updates WHERE update_id=?").bind(updateId).run();
        } catch (cleanupError) {
          console.error("webhook dedup cleanup failed", cleanupError);
        }
      }
      return json({ ok: false, error: "delivery_failed" }, 500);
    }
    return json({ ok: true });
  }
  // Тело апдейта может быть любым JSON: "null" парсится успешно и даёт
  // update === null, поэтому обращение к update.message падало бы TypeError
  // вне try и отдавало 500 вместо тихого {ok:true}.
  const message = update?.message;
  const msgText = message?.text || message?.caption;
  if (!msgText || message.chat?.type !== "private" || !positiveId(message.from?.id)) {
    return json({ ok: true });
  }
  const ownerIdList = ownerIds(env);
  const isBotOwner = ownerIdList.includes(message.from.id);
  const knownUser = ownerIdList.length ? await env.DB.prepare("SELECT tg_id FROM users WHERE tg_id=?").bind(message.from.id).first() : null;
  // Пользователь допущен по приглашению в ЭТОМ апдейте: если вход не состоится,
  // созданную ensureUser строку нужно убрать (аудит 2026-11-11, P2).
  const invitedNow = Boolean(ownerIdList.length && !isBotOwner && !knownUser);
  if (ownerIdList.length && !isBotOwner && !knownUser) {
    // Приватный бот: незнакомцам — только /start <код открытой пары>.
    const text = clean(message.text || message.caption || "");
    const inviteCode = startPayload(text);
    const inviteCodeUpper = inviteCode.toUpperCase();
    // Резерв кода (parity open_pair_for_code в боте): зарезервированный код
// открывает гейт только прежнему партнёру — посторонний не регистрируется.
const openPair = /^[A-F0-9]{8}$/i.test(inviteCode)
  ? await env.DB.prepare("SELECT id FROM pairs WHERE code=? AND user_b=0 AND (awaiting_return=0 OR last_partner=?)").bind(inviteCodeUpper, message.from.id).first()
  : null;
    if (!openPair) {
      // Корректно сформированный, но неподходящий код (не найден, закрыт,
      // занят или зарезервирован) — неудачная попытка входа: слот общего
      // лимитера расходуется здесь (аудит 2026-11-16, INV-SEC-01). Раньше
      // гейт завершался до joinPair/claimJoinAttempt, и перебор через
      // /start CODE шёл мимо счётчика. Битый формат попыткой не считается —
      // как INVALID_CODE в joinPair; слот не возвращаем — это неудача.
      let rateLimited = false;
      if (/^[A-F0-9]{8}$/i.test(inviteCode)) {
        try {
          await claimJoinAttempt(env, message.from.id);
        } catch (error) {
          if (error instanceof HttpError && error.code === "JOIN_RATE_LIMITED") rateLimited = true;
          else console.error("join attempt claim failed", error);
        }
      }
      // Отказ — некритичный путь: update_id уже записан в telegram_updates,
      // и упавший сюда 500 привёл бы к повтору апдейта, который дедуп вернёт
      // как {ok:true} — отказ так и не был бы доставлен. Гасим сбой тихо.
      try {
        await telegram(env, "sendMessage", {
          chat_id: message.chat.id,
          text: rateLimited
            ? "Слишком много неудачных попыток входа по коду. Попробуйте снова через 15 минут."
            : "Это приватный бот DuoPlan — доступ по приглашению. Попросите владельца прислать ссылку-приглашение (t.me/<бот>?start=КОД) и откройте её."
        });
      } catch (error) {
        console.error("private gate denial failed", error);
      }
      return json({ ok: true });
    }
  }
  try {
    const user = await ensureUser(env, message.from, null);
    const text = clean(msgText);
    const code = startPayload(text);
    let joined = false;
    try {
      if (code) {
        let joinFailText = "";
        const existingMembership = await membership(env, user.tg_id);
        if (existingMembership) {
          joined = clean(existingMembership.code).toUpperCase() === code.toUpperCase();
          // Чужой код при живом членстве — не «приглашение недоступно»,
          // а «вы уже в пространстве» (зеркально ответу бота).
          if (!joined) joinFailText = "Вы уже в пространстве — этот код к другой паре. Новый код можно применить только после выхода из текущей.";
        } else {
          try {
            await joinPair(env, user, code, url);
            joined = true;
          } catch (error) {
            const racedMembership = await membership(env, user.tg_id);
            joined = !!racedMembership && clean(racedMembership.code).toUpperCase() === code.toUpperCase();
            if (!racedMembership) {
              if (error instanceof HttpError) {
                joined = false;
                // «Пространство закрыто» и «код зарезервирован» честнее общего
                // «приглашение недоступно».
                joinFailText = error.code === "PAIR_CLOSED"
                  ? "Это пространство закрыто: последний участник вышел. Попросите партнёра отправить вам код нового пространства."
                  : error.code === "PAIR_RESERVED"
                    ? "Это пространство ждёт возвращения прежнего партнёра — старый код на другого аккаунта не действует."
                    : "";
              } else throw error;
            }
          }
        }
        await openApp(env, message.chat.id, url, joined
          ? "Готово — теперь у вас одно пространство на двоих."
          : (joinFailText || "Это приглашение недоступно. Проверьте код у партнёра."));
      } else if (text.startsWith("/help")) {
        await telegram(env, "sendMessage", {
          chat_id: message.chat.id,
          text: "DuoPlan хранит ваши общие планы, даты, воспоминания и желания. Откройте Mini App кнопкой ниже: там можно добавлять, редактировать и завершать записи."
        });
        await openApp(env, message.chat.id, url, "Ваше пространство всегда под рукой.");
      } else {
        await openApp(env, message.chat.id, url, "Совместные планы, воспоминания и желания — в одном месте.");
      }
    } finally {
      // Вход по приглашению не состоялся (гонка, занятая пара, резерв кода,
      // сбой openApp/Telegram API) — не оставляем «известного» пользователя
      // без членства в паре (аудит 2026-11-16, INV-ROB-02). finally: раньше
      // исключение openApp перескакивало очистку, и повторная доставка видела
      // уже созданную строку users как knownUser. Ошибку самой очистки не
      // маскируем под исходное исключение — логируем отдельно.
      if (invitedNow && !joined) {
        try {
          await dropUnconfirmedUser(env, user.tg_id);
        } catch (cleanupError) {
          console.error("webhook invited-user cleanup failed", cleanupError);
        }
      }
    }
  } catch (error) {
    console.error("webhook delivery failed", error);
    // Снимаем отметку об обработке, чтобы Telegram мог повторить доставку.
    if (recorded && updateId) {
      try {
        await env.DB.prepare("DELETE FROM telegram_updates WHERE update_id=?").bind(updateId).run();
      } catch (cleanupError) {
        console.error("webhook dedup cleanup failed", cleanupError);
      }
    }
    return json({ ok: false, error: "delivery_failed" }, 500);
  }
  return json({ ok: true });
}

// ------------------------------------------------------------------
// Уведомления в боте (cron каждые 15 минут): утренняя сводка (планы и даты
// на сегодня-завтра, двумя абзацами) в персональное время, отдельная сводка
// о датах за сутки до наступления в своё время и напоминания о планах
// с точным временем — за 3 часа и за 1 час. Личные даты получает их автор.
// ------------------------------------------------------------------

// Ежегодная дата совпадает по месяцу и дню независимо от года (29 февраля
// уведомляется только в високосный год — так же, как в интерфейсе, где
// nextDateOccurrence отбрасывает несуществующие календарные даты).
function dateOccursOnDay(item, targetDay) {
  const day = String(item?.day || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  if (day === targetDay) return true;
  // BUG-3-02 (аудит 2026-11-23): повтор не наступает раньше исходной даты —
  // совпадение по месяцу-дню (или дню месяца у monthly) засчитывается только
  // от dates.day и позже. День рождения с прошедшей датой не затронут.
  if (targetDay < day) return false;
  if (monthlyOccursOnDay(item, targetDay)) return true;
  return Boolean(item.recurs) && Number(item.monthly) !== 1 && day.slice(5) === targetDay.slice(5);
}

// PD-DATES-002: число лет считается на КОНКРЕТНОЕ наступление, а не на момент
// тика cron и не по поясу устройства. Исходный год остаётся в dates.day —
// именно он здесь точка отсчёта. Возвращаем null, если показывать нечего:
// флаг выключен, событие не ежегодное, дата битая, наступление не наступило
// или полных лет ещё нет (первая годовщина в исходном году не считается).
function yearsAtOccurrence(item, occurrenceDay) {
  if (!item || Number(item.show_years) !== 1) return null;
  if (item.kind !== "birthday" && !(Number(item.recurs) === 1 && Number(item.monthly) !== 1)) return null;
  if (!validDate(item.day) || !validDate(occurrenceDay)) return null;
  // День рождения ежегоден по продукту даже в старых строках без recurs=1
  // (карточка тоже считает его ежегодным принудительно). Остальные правила
  // совпадения дня — включая 29 февраля — берём из dateOccursOnDay.
  const occurrenceItem = item.kind === "birthday" ? { ...item, recurs: 1, monthly: 0 } : item;
  if (!dateOccursOnDay(occurrenceItem, occurrenceDay)) return null;
  const years = Number(occurrenceDay.slice(0, 4)) - Number(item.day.slice(0, 4));
  return years >= 1 ? years : null;
}

function yearsWord(years) {
  const mod100 = years % 100;
  const mod10 = years % 10;
  if (mod100 >= 11 && mod100 <= 14) return "лет";
  if (mod10 === 1) return "год";
  if (mod10 >= 2 && mod10 <= 4) return "года";
  return "лет";
}

// Telegram не умеет произвольный фон для фрагмента текста — в уведомлениях
// это короткий текстовый суффикс, а не HTML-пилюля Mini App.
function yearsSuffix(item, occurrenceDay) {
  const years = yearsAtOccurrence(item, occurrenceDay);
  return years === null ? "" : ` · ${years} ${yearsWord(years)}`;
}

function parseTimeMinutes(value, fallbackMinutes = 9 * 60) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? ""));
  if (!match) return fallbackMinutes;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return fallbackMinutes;
  return hours * 60 + minutes;
}

// Cron тикает раз в 15 минут (tgcloud.jsonc), поэтому время из хвоста суток
// (23:46–23:59) иначе не срабатывает никогда: тик 23:45 ещё раньше назначенного,
// а тик 00:00 уже попадает на новые сутки, где minutes=0 и условие «время
// наступило» ложно до следующих суток — и снова мимо. Считаем время наступившим,
// если до него дошло сегодня, ИЛИ если текущий тик уложился в одно 15-минутное
// окно после времени прошлых суток (полуночная сводка уйдёт с уже новыми
// «сегодня/завтра»; одну отправку гарантирует дедуп-журнал notification_log).
const CRON_TICK_MINUTES = 15;

function timeDueWithRollover(minutes, timeValue) {
  const scheduled = parseTimeMinutes(timeValue);
  if (minutes >= scheduled) return true;
  return 1440 - scheduled + minutes <= CRON_TICK_MINUTES;
}

// Календарный день, к которому относится тик для расписаний, привязанных ко
// дню недели (недельная сводка). На rollover-тике — когда время из хвоста
// суток наступило уже после полуночи — расписание считается по ПРЕДЫДУЩЕМУ
// локальному дню участника: иначе «воскресенье 23:50» пропускало бы тик
// понедельника 00:00, потому что memberCtx.today уже новый день. Обычный тик
// и rollover срабатывают только в окне CRON_TICK_MINUTES, поэтому обычное
// утреннее время день не меняет. Переходы месяца/года корректны: день
// вычитается календарно от YYYY-MM-DD.
function weeklyDigestDayKey(memberToday, minutes, timeValue) {
  const scheduled = parseTimeMinutes(timeValue);
  const rollover = minutes < scheduled && 1440 - scheduled + minutes <= CRON_TICK_MINUTES;
  if (!rollover) return memberToday;
  return new Date(Date.parse(`${memberToday}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
}

function localMinutesOfDay(timeZone, stamp) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timeZone || DEFAULT_TZ, hour: "2-digit", minute: "2-digit", hour12: false
  }).formatToParts(stamp);
  const get = (type) => Number(parts.find((part) => part.type === type)?.value || "0");
  return (get("hour") % 24) * 60 + get("minute");
}

// Личный контекст времени участника: users.timezone синхронизируется с
// устройства каждого партнёра (x-timezone на каждом запросе, ensureUser),
// поэтому уехавший партнёр получает сводки в своё местное утро. Содержимое
// сводок считается в поясе ПАРЫ (события живут в нём) — личный пояс задаёт
// только момент доставки и день ключа журнала. Ритуал/серия/напоминания —
// в поясе пары (репорт 2026-11-03, B-8: личный пояс ломает общий день).
function memberTimeContext(user, stamp, fallbackTimeZone) {
  const timeZone = validTimeZone(user?.timezone) || fallbackTimeZone || DEFAULT_TZ;
  return {
    timeZone,
    minutes: localMinutesOfDay(timeZone, stamp),
    today: localDay(timeZone, stamp)
  };
}

// ------------------------------------------------------------------
// Разметка текста (Telegram-стиль) в уведомлениях. Хранится в самих полях:
// **жирный**, _курсив_, __подчёркнутый__, ~~зачёркнутый~~, ||спойлер|| и
// строки «> » — цитата. Для sendMessage всё экранируется и переводится в
// HTML-теги (parse_mode: HTML в openApp); стек гарантирует закрытость тегов.
// Тот же поднабор поддерживает клиент (renderRichText в public/app.js).
// ------------------------------------------------------------------
function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const RICH_TOKENS = [["**", "b"], ["__", "u"], ["||", "tg-spoiler"], ["~~", "s"], ["_", "i"]];

function richInline(escaped) {
  const out = [];
  const stack = [];
  let i = 0;
  while (i < escaped.length) {
    const token = RICH_TOKENS.find(([t]) => escaped.startsWith(t, i));
    if (token) {
      const [tok, tag] = token;
      // Балансировка как в HTML: закрывающий маркер закрывает и все вложенные
      // в него элементы — интерливинг «__а _б__ в_» не ломает структуру тегов.
      const openIndex = stack.map(item => item.tok).lastIndexOf(tok);
      if (openIndex !== -1) {
        for (let s = stack.length - 1; s >= openIndex; s--) out.push(`</${stack[s].tag}>`);
        stack.length = openIndex;
      } else {
        out.push(`<${tag}>`);
        stack.push({ tok, tag });
      }
      i += tok.length;
      continue;
    }
    out.push(escaped[i++]);
  }
  while (stack.length) out.push(`</${stack.pop().tag}>`);
  return out.join("");
}

function richToHtml(raw) {
  const lines = escapeHtml(raw).split("\n");
  const out = [];
  let quote = null;
  const flushQuote = () => {
    if (!quote) return;
    out.push(`<blockquote>${quote.map(richInline).join("\n")}</blockquote>`);
    quote = null;
  };
  for (const line of lines) {
    if (line.startsWith("&gt; ")) { (quote ??= []).push(line.slice(5)); continue; }
    if (line === "&gt;") { (quote ??= []).push(""); continue; }
    flushQuote();
    out.push(richInline(line));
  }
  flushQuote();
  // Пустая пара тегов («****» → «<b></b>») не несёт смысла и может сломать
  // разбор entities: вычищаем, повторяя для вложенных пустышек.
  const emptyRe = /<(b|i|u|s|tg-spoiler|blockquote)><\/\1>/g;
  let markup = out.join("\n");
  for (;;) {
    const cleaned = markup.replace(emptyRe, "");
    if (cleaned === markup) return markup;
    markup = cleaned;
  }
}

// Личные события в уведомлениях автора: заголовок остаётся под спойлером,
// но внутри — настоящее название: по тапу спойлер показывает, что за событие.
// Вложенные спойлеры и цитаты снимаем — Telegram не рисует их внутри tg-spoiler.
const maskTitle = (item) => (Number(item.is_private) !== 1 ? richToHtml(item.title) : `<tg-spoiler>${richToHtml(item.title).replace(/<\/?tg-spoiler>/g, "").replace(/<\/?blockquote>/g, "")}</tg-spoiler>`);

// Утренняя сводка: два абзаца — значимые даты и планы, внутри каждого
// сегодня/завтра. Один Telegram-месседж (parse_mode HTML в openApp), поэтому
// кап общий: не больше DIGEST_MAX_ITEMS строк И суммарная длина строк в
// пределах DIGEST_MAX_CHARS — разметка и экранирование раздувают строку,
// перебор вернул бы sendMessage 400, и сводка молча не ушла бы.
const DIGEST_MAX_ITEMS = 18;
const DIGEST_MAX_CHARS = 3400;

function digestText(today, tomorrow, dates, tasks) {
  // Дни рождения — отдельный абзац: их читают иначе, чем годовщины, и по ним
  // нужен запас на подарок, а не «сегодня — значит сегодня».
  const birthday = (d) => d.kind === "birthday";
  const todayDates = dates.filter(d => !birthday(d) && dateOccursOnDay(d, today));
  const tomorrowDates = dates.filter(d => !birthday(d) && dateOccursOnDay(d, tomorrow));
  const birthdayLines = [
    // Своё личное напоминание не маскируем: сообщение уходит только автору,
    // а «Скрытый» в строке «день рождения у Скрытый» бесполезен.
    ...dates.filter(d => birthday(d) && dateOccursOnDay(d, today)).map(d => `• Сегодня — ${richToHtml(d.title)}${yearsSuffix(d, today)}`),
    ...dates.filter(d => birthday(d) && dateOccursOnDay(d, tomorrow)).map(d => `• Завтра — ${richToHtml(d.title)}${yearsSuffix(d, tomorrow)}`)
  ];
  const occurs = (task, day) =>
    String(task.day) === day ||
    monthlyOccursOnDay(task, day) ||
    (Number(task.yearly) === 1 && String(task.day).slice(5) === String(day).slice(5));
  const todayTasks = tasks.filter(t => occurs(t, today));
  const tomorrowTasks = tasks.filter(t => occurs(t, tomorrow));
  if (!todayDates.length && !tomorrowDates.length && !birthdayLines.length && !todayTasks.length && !tomorrowTasks.length) return "";
  const dateLines = [
    ...todayDates.map(d => `• Сегодня — ${maskTitle(d)}${d.time ? ` (${d.time})` : ""}${yearsSuffix(d, today)}`),
    ...tomorrowDates.map(d => `• Завтра — ${maskTitle(d)}${d.time ? ` (${d.time})` : ""}${yearsSuffix(d, tomorrow)}`)
  ];
  const taskLines = [
    ...todayTasks.map(t => `• Сегодня${t.time ? `, до ${t.time}` : ""} — ${maskTitle(t)}`),
    ...tomorrowTasks.map(t => `• Завтра${t.time ? `, до ${t.time}` : ""} — ${maskTitle(t)}`)
  ];
  const lines = ["Доброе утро! Напоминаю о ближайших событиях:", ""];
  let shown = 0;
  let hidden = 0;
  let used = lines[0].length + 1;
  const pushParagraph = (title, items) => {
    if (!items.length) return;
    lines.push(title);
    used += title.length + 1;
    for (const item of items) {
      if (shown < DIGEST_MAX_ITEMS && used + item.length + 1 <= DIGEST_MAX_CHARS) {
        lines.push(item);
        used += item.length + 1;
        shown++;
      } else hidden++;
    }
    lines.push("");
    used += 1;
  };
  pushParagraph("Дни рождения", birthdayLines);
  pushParagraph("Значимые даты", dateLines);
  pushParagraph("Планы", taskLines);
  if (hidden) lines.push(`…и ещё ${hidden} — полный список в приложении`);
  return lines.join("\n").trim();
}

// Сводка о датах за сутки: только завтрашние даты.
function datesDigestText(timeZone, tomorrow, dates) {
  const fmt = new Intl.DateTimeFormat("ru-RU", { timeZone: timeZone || DEFAULT_TZ, day: "numeric", month: "long" });
  const tomorrowDates = dates.filter(d => dateOccursOnDay(d, tomorrow));
  if (!tomorrowDates.length) return "";
  const [year, month, date] = tomorrow.split("-").map(Number);
  const noon = new Date(makeDateInTimeZone(year, month - 1, date, 12, 0, timeZone || DEFAULT_TZ));
  const lines = [`Завтра · ${fmt.format(noon)}`];
  let shown = 0;
  let hidden = 0;
  let used = lines[0].length + 30;
  for (const item of tomorrowDates) {
    const line = `• ${item.kind === "birthday" ? "День рождения — " : ""}${item.kind === "birthday" ? richToHtml(item.title) : maskTitle(item)}${item.time ? ` (${item.time})` : ""}${yearsSuffix(item, tomorrow)}`;
    if (shown < DIGEST_MAX_ITEMS && used + line.length + 1 <= DIGEST_MAX_CHARS) { lines.push(line); used += line.length + 1; shown++; }
    else hidden++;
  }
  if (hidden) lines.push(`…и ещё ${hidden}`);
  return ["Напоминаю: завтра значимые даты:", "", ...lines].join("\n").trim();
}

// Окно предстоящей недели (пн 00:00 — вс 23:59 в поясе пары, где живут
// события). today — YYYY-MM-DD из localDay; воскресенье → пн = завтра,
// понедельник → неделя начинается сегодня.
function upcomingWeekWindow(today) {
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay(); // 0 = вс
  const daysToMonday = (8 - weekday) % 7;
  const start = new Date(Date.parse(`${today}T00:00:00Z`) + daysToMonday * 86400000).toISOString().slice(0, 10);
  const end = new Date(Date.parse(`${start}T00:00:00Z`) + 6 * 86400000).toISOString().slice(0, 10);
  return { start, end };
}

const WEEKDAY_SHORT = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];

// Недельная сводка: все планы, значимые даты и дни рождения предстоящей
// недели (пн–вс) одним сообщением — чтобы строить планы наперёд.
function weeklyDigestText(weekStart, weekEnd, dates, tasks) {
  const days = [];
  for (let i = 0; i < 7; i++) {
    days.push(new Date(Date.parse(`${weekStart}T00:00:00Z`) + i * 86400000).toISOString().slice(0, 10));
  }
  // Задачи: точный день, ежемесячные и ежегодные попадают, когда их день
  // наступает в окне (тот же предикат, что в digestText). Без даты — не было
  // бы дня недели, не включаем.
  const taskOccurs = (task, day) =>
    String(task.day) === day ||
    monthlyOccursOnDay(task, day) ||
    (Number(task.yearly) === 1 && String(task.day).slice(5) === String(day).slice(5));
  const fmtDay = (day) => {
    const weekday = WEEKDAY_SHORT[new Date(`${day}T00:00:00Z`).getUTCDay()];
    return `${weekday} ${day.slice(8)}.${day.slice(5, 7)}`;
  };
  const birthday = (d) => d.kind === "birthday";
  const dateLines = [];
  const birthdayLines = [];
  const taskLines = [];
  for (const day of days) {
    const label = fmtDay(day);
    for (const d of dates) {
      if (!dateOccursOnDay(d, day)) continue;
      const line = `• ${label}${d.time ? `, ${d.time}` : ""} — ${birthday(d) ? richToHtml(d.title) : maskTitle(d)}${yearsSuffix(d, day)}`;
      (birthday(d) ? birthdayLines : dateLines).push(line);
    }
    for (const t of tasks) {
      if (!taskOccurs(t, day)) continue;
      taskLines.push(`• ${label}${t.time ? `, до ${t.time}` : ""} — ${maskTitle(t)}`);
    }
  }
  if (!dateLines.length && !birthdayLines.length && !taskLines.length) return "";
  const fmtRange = (day) => `${day.slice(8)}.${day.slice(5, 7)}`;
  const lines = [`Планы на неделю ${fmtRange(weekStart)} — ${fmtRange(weekEnd)}:`, ""];
  let shown = 0;
  let hidden = 0;
  let used = lines[0].length + 1;
  const pushParagraph = (title, items) => {
    if (!items.length) return;
    lines.push(title);
    used += title.length + 1;
    for (const item of items) {
      if (shown < DIGEST_MAX_ITEMS && used + item.length + 1 <= DIGEST_MAX_CHARS) {
        lines.push(item);
        used += item.length + 1;
        shown++;
      } else hidden++;
    }
    lines.push("");
    used += 1;
  };
  pushParagraph("Дни рождения", birthdayLines);
  pushParagraph("Значимые даты", dateLines);
  pushParagraph("Планы", taskLines);
  if (hidden) lines.push(`…и ещё ${hidden} — полный список в приложении`);
  return lines.join("\n").trim();
}

// ------------------------------------------------------------------
// Экспорт данных (POST /api/data/export): пользователь выбирает разделы и
// состав каждого, воркер собирает выбранные коллекции пары в один TXT-файл
// («Экспорт.txt») и отправляет sendDocument'ом — без потолка сообщений и
// без резки текста. Приватность — как в интерфейсе: личные записи
// партнёра не попадают в выгрузку ни в каком составе.
// ------------------------------------------------------------------

// Допустимые составы каждой секции. «private» — только личные записи
// запросившего (планы/даты/дни рождения), «mine» — только его записи в
// общих коллекциях (места/дневник/цитаты/желания), «open» — не просмотренные.
const EXPORT_SECTIONS = {
  plans: ["all", "private"],
  movies: ["open"],
  dates: ["all", "private"],
  birthdays: ["all", "private"],
  places: ["all", "mine"],
  trips: ["all", "mine"],
  memories: ["all", "mine"],
  quotes: ["all", "mine"],
  wishes: ["all", "mine"],
  // Копилки и история взносов: «all» — общие плюс свои личные, «mine» —
  // только свои (та же видимость, что в state и архиве).
  savings: ["all", "mine"],
  // Группы кино: состав один — группы не бывают личными. Строка секции —
  // группа с составом частей, поэтому секция самодостаточна для импорта.
  movie_groups: ["all"],
  contacts: ["all", "mine"],
  // Здоровье — личный журнал препаратов (PD-HEALTH-001): remind_enabled/
  // remind_time едут в файл, чтобы импорт восстановил напоминания.
  health: ["all"],
  // Фло — только владелица (проверка в exportData), состав один: «all».
  cycle: ["all"]
};

const EXPORT_LABELS = {
  plans: "планы",
  movies: "кино",
  dates: "значимые даты",
  birthdays: "дни рождения",
  places: "места",
  trips: "поездки",
  memories: "дневник",
  quotes: "цитаты",
  wishes: "желания",
  savings: "копилки",
  movie_groups: "группы кино",
  contacts: "контакты",
  health: "здоровье (препараты)",
  cycle: "фло (трекер цикла)"
};

// SQL каждой секции: состав меняет второй фильтр — «все» оставляет видимость
// интерфейса, «private»/«mine» жёстко привязывают выборку к запросившему.
const EXPORT_SQL = {
  // Планы — только незавершённые: завершённые живут в архиве приложения и
  // в выгрузку не входят (состав «private» дополнительно сужает до личных).
  plans: (scope) => `SELECT t.id,t.title,t.day,t.time,t.monthly,t.yearly,t.is_private,t.created_at,u.display_name AS author FROM tasks t
    LEFT JOIN users u ON u.tg_id=t.created_by WHERE t.pair_id=? AND t.status='open'${scope === "private" ? " AND t.is_private=1 AND t.created_by=?" : " AND (t.is_private=0 OR t.created_by=?)"} ORDER BY COALESCE(t.day,'9999-99-99') ASC, t.id ASC`,
  // Кино — только непросмотренные. Принадлежность к группе здесь не
  // дублируется: структуру стопки переносит отдельная секция movie_groups
  // (одно поле group_title без состава восстановить было нельзя).
  movies: () => `SELECT m.id,m.imdb_id,m.title,m.year,m.kind,m.rating,m.rating_source,m.runtime,m.seasons,m.episodes,m.url,m.resume_position,m.created_at,(SELECT ROUND(AVG(r.rating),1) FROM movie_ratings r WHERE r.movie_id=m.id) AS pair_rating,u.display_name AS author FROM movies m
    LEFT JOIN users u ON u.tg_id=m.created_by WHERE m.pair_id=? AND m.watched=0 ORDER BY m.created_at ASC, m.id ASC`,
  dates: (scope) => `SELECT d.id,d.title,d.day,d.time,d.recurs,d.monthly,d.is_private,d.kind,d.show_years,d.created_at,u.display_name AS author FROM dates d
    LEFT JOIN users u ON u.tg_id=d.created_by WHERE d.pair_id=? AND d.kind='date'${scope === "private" ? " AND d.is_private=1 AND d.created_by=?" : " AND (d.is_private=0 OR d.created_by=?)"} ORDER BY d.day ASC, d.id ASC`,
  birthdays: (scope) => `SELECT d.id,d.title,d.day,d.time,d.recurs,d.monthly,d.is_private,d.kind,d.show_years,d.created_at,u.display_name AS author FROM dates d
    LEFT JOIN users u ON u.tg_id=d.created_by WHERE d.pair_id=? AND d.kind='birthday'${scope === "private" ? " AND d.is_private=1 AND d.created_by=?" : " AND (d.is_private=0 OR d.created_by=?)"} ORDER BY d.day ASC, d.id ASC`,
  places: (scope) => `SELECT p.id,p.title,p.note,p.url,p.visited,p.visited_at,p.created_at,u.display_name AS author FROM places p
    LEFT JOIN users u ON u.tg_id=p.created_by WHERE p.pair_id=?${scope === "mine" ? " AND p.created_by=?" : ""} ORDER BY p.created_at ASC, p.id ASC`,
  trips: (scope) => `SELECT t.id,t.title,t.note,t.saving_id,t.visited,t.visited_at,t.created_at,u.display_name AS author FROM trips t
    LEFT JOIN users u ON u.tg_id=t.created_by WHERE t.pair_id=?${scope === "mine" ? " AND t.created_by=?" : ""} ORDER BY t.created_at ASC, t.id ASC`,
  memories: (scope) => `SELECT m.id,m.title,m.body,m.photo_id,m.day,m.created_at,u.display_name AS author FROM memories m
    LEFT JOIN users u ON u.tg_id=m.author_id WHERE m.pair_id=?${scope === "mine" ? " AND m.author_id=?" : ""} ORDER BY m.created_at ASC, m.id ASC`,
  quotes: (scope) => `SELECT q.id,q.body,q.source,q.created_at,u.display_name AS author FROM quotes q
    LEFT JOIN users u ON u.tg_id=q.author_id WHERE q.pair_id=?${scope === "mine" ? " AND q.author_id=?" : ""} ORDER BY q.created_at ASC, q.id ASC`,
  wishes: (scope) => `SELECT w.id,w.body,w.url,w.comment,w.is_private,w.shared_at,w.created_at,u.display_name AS author FROM wishes w
    LEFT JOIN users u ON u.tg_id=w.owner_id WHERE w.pair_id=? AND w.done=0${scope === "mine" ? " AND w.owner_id=?" : " AND (w.is_private=0 OR w.owner_id=?)"} ORDER BY w.created_at ASC, w.id ASC`,
  // Копилки — как в state/архиве: «all» видит общие и свои личные, «mine» —
  // только свои. Взносы догружаются отдельным запросом на всю секцию.
  savings: (scope) => `SELECT s.id,s.kind,s.title,s.target,s.collected,s.created_at,u.display_name AS author FROM savings s
    LEFT JOIN users u ON u.tg_id=s.created_by WHERE s.pair_id=?${scope === "mine" ? " AND s.created_by=?" : " AND (s.kind='shared' OR s.created_by=?)"} ORDER BY s.created_at ASC, s.id ASC`,
  // Группы кино: строка на часть, группировка — в exportData. Состав групп
  // не зависит от watched: просмотренные части тоже нужны для восстановления.
  movie_groups: () => `SELECT g.id,g.title,g.group_type,g.created_at,gi.position,
      m.imdb_id,m.title AS movie_title,m.year,m.kind,m.watched,m.watched_at,m.rating,m.rating_source,
      m.runtime,m.seasons,m.episodes,m.url,m.resume_position
    FROM movie_groups g
    JOIN movie_group_items gi ON gi.group_id=g.id AND gi.pair_id=g.pair_id
    JOIN movies m ON m.id=gi.movie_id AND m.pair_id=g.pair_id
    WHERE g.pair_id=? ORDER BY g.created_at ASC, g.id ASC, gi.position ASC, gi.movie_id ASC`,
  // PD-PROFILE-001: контакты — телефоны собраны в одну строку (GROUP_CONCAT
  // по sort), состав «all» видит оба списка, «mine» — только владельца.
  contacts: (scope) => `SELECT c.id,c.name,c.surname,c.comment,u.display_name AS author,
      (SELECT GROUP_CONCAT(p.phone, ', ') FROM contact_phones p WHERE p.contact_id=c.id
        ORDER BY p.sort ASC, p.id ASC) AS phones
    FROM contacts c LEFT JOIN users u ON u.tg_id=c.owner_id
    WHERE c.pair_id=?${scope === "mine" ? " AND c.owner_id=?" : ""}
    ORDER BY c.name COLLATE NOCASE ASC, c.surname COLLATE NOCASE ASC, c.id ASC`,
  // Здоровье: личные препараты запросившего целиком — курс, схема и
  // напоминания (remind_enabled/remind_time), чтобы импорт их вернул.
  health: () => `SELECT h.id,h.name,h.form,h.dosage,h.schedule,h.status,h.start_date,h.end_date,h.remind_enabled,h.remind_time,h.note,h.created_at FROM health_meds h
    WHERE h.tg_id=? ORDER BY h.start_date ASC, h.id ASC`,
  // Фло: периоды и дневник одной лентой (kind различает строки). Данные
  // принадлежат tg_id владельца — пару в запросе нет, бинды [userId, userId].
  // Все ветки UNION ALL обязаны иметь одинаковый набор колонок в одном
  // порядке. Раньше measurement/med/med_log склеивались в extra через
  // '|' — символ из пользовательского текста ломал разбор. Теперь поля
  // разделены, mapper получает их как есть. Дозировка препарата — отдельной
  // колонкой med_dosage (склейка «имя (доза)» ломала импорт).
  cycle: () => `SELECT 'period' AS kind, p.start_date AS day, p.end_date,
      NULL AS flow, NULL AS clots, NULL AS energy, NULL AS mood, NULL AS symptoms, NULL AS symptoms_clear,
      NULL AS note, NULL AS sex, NULL AS sex_count, NULL AS leakage, NULL AS pain_score, NULL AS pain_locations,
      NULL AS life_impact, NULL AS mucus, NULL AS sleep_hours, NULL AS sleep_quality, NULL AS stress,
      NULL AS sick, NULL AS travel, NULL AS weight_kg,
      p.end_unknown, NULL AS bleeding_details,
      NULL AS m_kind, NULL AS m_value, NULL AS m_unit, NULL AS m_result, NULL AS m_time,
      NULL AS category, NULL AS form, NULL AS schedule, NULL AS status,
      NULL AS med_name, NULL AS med_time, NULL AS med_status, NULL AS dose_taken, p.created_at, NULL AS med_dosage, NULL AS med_key
    FROM cycle_periods p WHERE p.tg_id=?
    UNION ALL
    SELECT 'log', l.date, NULL,
      l.flow, l.clots, l.energy, l.mood, l.symptoms, l.symptoms_clear, l.note, l.sex, l.sex_count,
      l.leakage, l.pain_score, l.pain_locations, l.life_impact, l.mucus, l.sleep_hours, l.sleep_quality,
      l.stress, l.sick, l.travel, l.weight_kg,
      NULL, l.bleeding_details,
      NULL, NULL, NULL, NULL, NULL,
      NULL, NULL, NULL, NULL,
      NULL, NULL, NULL, NULL, l.created_at, NULL AS med_dosage, NULL AS med_key
    FROM cycle_logs l WHERE l.tg_id=?
    UNION ALL
    SELECT 'measurement', m.date, NULL,
      NULL, NULL, NULL, NULL, NULL, NULL, m.note, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
      NULL, NULL, NULL, NULL, NULL, NULL,
      NULL, NULL,
      m.kind, m.value, m.unit, m.result, m.time,
      NULL, NULL, NULL, NULL,
      NULL, NULL, NULL, NULL, m.created_at, NULL AS med_dosage, NULL AS med_key
    FROM cycle_measurements m WHERE m.tg_id=?
    UNION ALL
    SELECT 'med', md.start_date, md.end_date,
      NULL, NULL, NULL, NULL, NULL, NULL,
      md.name,
      NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
      NULL, NULL,
      NULL, NULL, NULL, NULL, NULL,
      md.category, md.form, md.schedule, md.status,
      NULL, NULL, NULL, NULL, md.created_at, md.dosage AS med_dosage, CAST(md.id AS TEXT) AS med_key
    FROM cycle_meds md WHERE md.tg_id=?
    UNION ALL
    SELECT 'med_log', ml.date, NULL,
      NULL, NULL, NULL, NULL, NULL, NULL, ml.note, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
      NULL, NULL, NULL, NULL, NULL, NULL,
      NULL, NULL,
      NULL, NULL, NULL, NULL, NULL,
      NULL, NULL, NULL, NULL,
      COALESCE(mm.name, ''), ml.time, ml.status, ml.dose_taken, ml.created_at, NULL AS med_dosage, CAST(mm.id AS TEXT) AS med_key
    FROM cycle_med_logs ml LEFT JOIN cycle_meds mm ON mm.id=ml.med_id WHERE ml.tg_id=?
    ORDER BY day ASC`
};

// Бинды каждой секции: у кино и групп кино состав фиксирован (второй фильтр
// не нужен); у общих коллекций (места/поездки/дневник/цитаты) второй бинд с
// tg_id появляется только в составе «mine» — в составе «all» в SQL один
// плейсхолдер (пары), и лишний бинд роняет запрос. У планов/дат/дней
// рождения, желаний и копилок фильтр видимости стоит в обоих составах —
// биндятся всегда.
function exportSectionBinds(key, scope, pairId, userId) {
  if (key === "movies" || key === "movie_groups") return [pairId];
  // Здоровье — личные препараты запросившего: один плейсхолдер tg_id.
  if (key === "health") return [userId];
  // У Фло пять плейсхолдеров tg_id (периоды + дневник + измерения +
  // препараты + факт приёма), пары в запросе нет.
  if (key === "cycle") return [userId, userId, userId, userId, userId];
  // PD-WISHES-001 / PD-EXPORT-001: личные желания партнёра не попадают в
  // выгрузку ни в каком составе, поэтому фильтр владельца есть всегда.
  if (["plans", "dates", "birthdays", "wishes", "savings"].includes(key)) return [pairId, userId];
  if (scope === "all") return [pairId];
  return [pairId, userId];
}

function exportSections(body) {
  const raw = body?.sections;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new HttpError(400, "Выберите хотя бы один раздел для выгрузки", "INVALID_EXPORT");
  }
  const sections = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!EXPORT_SECTIONS[key] || !EXPORT_SECTIONS[key].includes(value)) {
      throw new HttpError(400, "Неизвестный раздел экспорта", "INVALID_EXPORT");
    }
    sections[key] = value;
  }
  if (!Object.keys(sections).length) throw new HttpError(400, "Выберите хотя бы один раздел для выгрузки", "INVALID_EXPORT");
  return sections;
}

// Нормализация строк по секциям: машиночитаемый JSON с полными текстами,
// created_at — unix-секунды как в базе, флаги приведены к булевым, пустой
// заголовок — null.
function exportMemoryRow(row) {
  return {
    id: row.id,
    day: row.day,
    author: clean(row.author) || "Партнёр",
    title: clean(row.title) || null,
    body: row.body ?? "",
    created_at: row.created_at
  };
}

function exportDateRow(row) {
  return {
    id: row.id,
    day: row.day,
    time: row.time || null,
    title: row.title,
    kind: row.kind === "birthday" ? "birthday" : "date",
    recurs: Number(row.recurs) === 1,
    monthly: Number(row.monthly) === 1,
    is_private: Number(row.is_private) === 1,
    show_years: Number(row.show_years) === 1,
    author: clean(row.author) || "Партнёр",
    created_at: row.created_at
  };
}

const EXPORT_ROW_MAPPERS = {
  plans: (row) => ({
    id: row.id,
    title: row.title,
    day: row.day || null,
    time: row.time || null,
    monthly: Number(row.monthly) === 1,
    yearly: Number(row.yearly) === 1,
    is_private: Number(row.is_private) === 1,
    author: clean(row.author) || "Партнёр",
    created_at: row.created_at
  }),
  movies: (row) => ({
    id: row.id,
    imdb_id: row.imdb_id,
    title: row.title,
    year: row.year || null,
    kind: row.kind === "series" ? "series" : "movie",
    rating: row.rating ?? null,
    rating_source: row.rating_source || null,
    pair_rating: row.pair_rating ?? null,
    runtime: row.runtime || null,
    seasons: row.seasons || null,
    episodes: row.episodes || null,
    url: row.url || null,
    resume_position: clean(row.resume_position) || null,
    author: clean(row.author) || "Партнёр",
    created_at: row.created_at
  }),
  dates: exportDateRow,
  birthdays: exportDateRow,
  contacts: (row) => ({
    id: row.id,
    name: clean(row.name),
    surname: clean(row.surname) || null,
    comment: clean(row.comment) || null,
    phones: clean(row.phones) || "",
    author: clean(row.author) || "Партнёр"
  }),
  places: (row) => ({
    id: row.id,
    title: row.title,
    note: clean(row.note) || null,
    url: row.url || null,
    visited: Number(row.visited) === 1,
    visited_at: row.visited_at || null,
    author: clean(row.author) || "Партнёр",
    created_at: row.created_at
  }),
  trips: (row) => ({
    id: row.id,
    title: row.title,
    note: clean(row.note) || null,
    // PD-EXPORT-001: связь с копилкой едет устойчивым ключом «saving:<id>»,
    // который импорт сопоставляет с копилкой из той же поставки. Голый
    // локальный saving_id в другой базе указывал бы на чужую запись.
    saving_key: row.saving_id ? `saving:${Number(row.saving_id)}` : null,
    visited: Number(row.visited) === 1,
    visited_at: row.visited_at || null,
    author: clean(row.author) || "Партнёр",
    created_at: row.created_at
  }),
  memories: exportMemoryRow,
  quotes: (row) => ({
    id: row.id,
    body: row.body ?? "",
    source: clean(row.source) || null,
    author: clean(row.author) || "Партнёр",
    created_at: row.created_at
  }),
  wishes: (row) => ({
    id: row.id,
    body: row.body ?? "",
    url: row.url || null,
    comment: clean(row.comment) || null,
    // PD-WISHES-001: приватность — часть записи. Без этих полей импорт делал
    // личное желание общим (wishes.is_private DEFAULT 0).
    is_private: Number(row.is_private) === 1,
    shared_at: row.shared_at || null,
    author: clean(row.author) || "Партнёр",
    created_at: row.created_at
  }),
  // Копилка без истории взносов: deposits приклеивает exportData, чтобы
  // не делать запрос на каждую копилку.
  savings: (row) => ({
    key: `saving:${Number(row.id)}`,
    title: row.title,
    kind: row.kind === "shared" ? "shared" : "personal",
    target: Number(row.target) || 0,
    collected: Number(row.collected) || 0,
    author: clean(row.author) || "Партнёр",
    created_at: row.created_at
  }),
  // Строка группы — одна часть; exportData собирает из строк группу
  // с массивом items в ручном порядке (position).
  movie_groups: (row) => ({
    group_id: row.id,
    title: clean(row.title),
    group_type: movieGroupType(row.group_type) || "collection",
    group_created_at: row.created_at,
    movie: {
      imdb_id: row.imdb_id,
      title: clean(row.movie_title) || "",
      year: row.year || null,
      kind: row.kind === "series" ? "series" : "movie",
      watched: Number(row.watched) === 1,
      watched_at: row.watched_at || null,
      rating: row.rating ?? null,
      rating_source: row.rating_source || null,
      runtime: row.runtime || null,
      seasons: row.seasons || null,
      episodes: row.episodes || null,
      url: row.url || null,
      resume_position: clean(row.resume_position) || null
    }
  }),
  // Здоровье: напоминания — часть записи, импорт обязан их восстановить.
  health: (row) => ({
    id: row.id,
    name: clean(row.name) || "",
    form: clean(row.form) || null,
    dosage: clean(row.dosage) || null,
    schedule: clean(row.schedule) || null,
    status: clean(row.status) || "active",
    start_date: row.start_date,
    end_date: row.end_date || null,
    remind_enabled: Number(row.remind_enabled) === 1,
    remind_time: clean(row.remind_time) || null,
    note: clean(row.note) || null,
    created_at: row.created_at
  }),
  // Каждая ветка UNION ALL сохраняет свой kind: сводить всё к "log"
  // нельзя — measurement/med/med_log потеряли бы поля до рендера TXT.
  cycle: (row) => {
    const json = (value, fallback) => { try { return JSON.parse(value || fallback); } catch { return JSON.parse(fallback); } };
    if (row.kind === "period") {
      return {
        kind: "period", start_date: row.day, end_date: row.end_date || null,
        end_unknown: Number(row.end_unknown) === 1, created_at: row.created_at
      };
    }
    if (row.kind === "measurement") {
      return {
        kind: "measurement", date: row.day,
        m_kind: row.m_kind || "", m_value: row.m_value ?? null, m_unit: row.m_unit || null,
        m_result: row.m_result || null, m_time: row.m_time || null,
        note: clean(row.note) || "", created_at: row.created_at
      };
    }
    if (row.kind === "med") {
      return {
        kind: "med", med_key: row.med_key == null ? null : String(row.med_key), start_date: row.day, end_date: row.end_date || null, name: clean(row.note) || "",
        dosage: clean(row.med_dosage) || null,
        category: row.category || null, form: row.form || null, schedule: row.schedule || null,
        status: row.status || null, created_at: row.created_at
      };
    }
    if (row.kind === "med_log") {
      return {
        kind: "med_log", med_key: row.med_key == null ? null : String(row.med_key), date: row.day, med_name: clean(row.med_name) || "",
        time: row.med_time || null, status: row.med_status || null,
        dose_taken: row.dose_taken ?? null, note: clean(row.note) || "", created_at: row.created_at
      };
    }
    return {
      kind: "log", date: row.day, flow: row.flow || null, clots: !!row.clots,
      energy: row.energy || null, mood: row.mood || null,
      symptoms: json(row.symptoms, "[]"), symptoms_clear: !!row.symptoms_clear,
      note: clean(row.note) || "", sex: row.sex || null, sex_count: row.sex_count || 0,
      leakage: row.leakage || null, pain_score: row.pain_score ?? null,
      pain_locations: row.pain_locations || "[]", life_impact: row.life_impact || null,
      mucus: row.mucus || "{}", sleep_hours: row.sleep_hours ?? null,
      sleep_quality: row.sleep_quality || null, stress: row.stress || null,
      sick: !!row.sick, travel: !!row.travel, weight_kg: row.weight_kg ?? null,
      bleeding_details: json(row.bleeding_details, "null"), created_at: row.created_at
    };
  }
};

// ------------------------------------------------------------------
// Файл экспорта — машиночитаемый JSON-конверт (импорт читает его же).
// «Специальная валидация»: app/kind/schema позволяют клиенту сразу
// отличить файл DuoPlan от любого другого JSON, version — версия,
// которой создан файл; строки секций — нормализованные объекты
// EXPORT_ROW_MAPPERS со всеми настройками записей (напоминания,
// приватность, точки просмотра).
// schema 2 (PD-EXPORT-001): у желаний появились is_private/shared_at,
// добавились секции «копилки» (с историей взносов) и «группы кино».
// Импорт schema 1 остаётся совместимым: отсутствующие поля трактуются
// как прежние значения по умолчанию.
// ------------------------------------------------------------------
const EXPORT_FILE_SCHEMA = 3;

function buildExportEnvelope(version, payload) {
  const sections = {};
  for (const key of Object.keys(EXPORT_LABELS)) {
    const rows = payload[key] || [];
    if (rows.length) sections[key] = rows;
  }
  return {
    app: "duoplan",
    kind: "duoplan-export",
    schema: EXPORT_FILE_SCHEMA,
    version,
    exported_at: Math.floor(Date.now() / 1000),
    sections
  };
}

// Отправка файла: multipart/form-data — fetch сам ставит boundary, поэтому
// content-type не задаём. sendDocument не идемпотентен: сетевые ошибки не
// ретраим (иначе дубль файла в чате), 429 — ретраим (Telegram ничего не
// отправил, retry_after из ответа).
async function telegramForm(env, method, params, attempt = 0) {
  try {
    return await botApi[method](params);
  } catch (error) {
    const code = Number(error?.code || 0);
    if (code === 429 && attempt < 2) {
      return telegramForm(env, method, params, attempt + 1);
    }
    throw error;
  }
}
// deliverNotification: kind/text как раньше + опциональный action —
// {mode:"direct_action",buttons:[{text,action:{type,refId,actionDate?,status?}}]}
// | {mode:"form_action"|"navigation", buttonText, target:{type,day?,id?}}.
// Без action — прежнее поведение (общая кнопка «Открыть наше пространство»),
// её сохраняют /start, /help и служебные ответы.
async function deliverNotification(env, member, day, kind, text, action = null, requestUrl = null) {
  // Журнал — и дедуп, и защита от повторов при транзиентных сбоях крона.
  const marked = await env.DB.prepare("INSERT OR IGNORE INTO notification_log(tg_id,day,kind,sent_at) VALUES(?,?,?,?)")
    .bind(member, day, kind, now()).run();
  if (!marked.meta.changes) {
    console.log(`[metric] notification_skipped member=${member} kind=${kind} day=${day}`);
    return false;
  }
  try {
    // requestUrl в кроне нет: appUrl использует env.APP_ORIGIN из vars.
    const urlCtx = requestUrl || { origin: "" };
    if (action) {
      await sendActionNotification(env, member, kind, text, action, urlCtx);
    } else {
      await openApp(env, member, urlCtx, text);
    }
    console.log(`[metric] notification_sent member=${member} kind=${kind} day=${day}`);
    return true;
  } catch (error) {
    const description = String(error?.message || error);
    // Постоянные ошибки Telegram (бот заблокирован, чата нет, неверный запрос)
    // не ретраим: отметку оставляем, чтобы не долбить API до конца дня.
    if (/forbidden|chat not found|blocked|bad request|unauthorized/i.test(description)) return false;
    // Транзиентный сбой — снимаем отметку: следующий тик повторит.
    try {
      await env.DB.prepare("DELETE FROM notification_log WHERE tg_id=? AND day=? AND kind=?")
        .bind(member, day, kind).run();
    } catch (cleanupError) {
      console.error("notification_log cleanup failed", cleanupError);
    }
    return false;
  }
}

// Окна напоминаний не пересекаются: задача, до которой меньше часа, получает
// только «Через час». Раньше обе ветки срабатывали в одном тике, и на задачу
// через 20 минут уходило два сообщения — одно с враньём про «через 3 часа».
const REMINDER_3H = 3 * 3600000;
const REMINDER_1H = 1 * 3600000;

function planTaskReminders(tasks, timeZone, nowMs) {
  const planned = [];
  for (const task of tasks) {
    if (!task.time || !/^\d{2}:\d{2}$/.test(task.time)) continue;
    const target = taskTargetMs(task, timeZone);
    if (!Number.isFinite(target) || target <= nowMs) continue;
    const left = target - nowMs;
    if (left <= REMINDER_1H) {
      // Тик 15-минутный, поэтому «через час» почти всегда неточно: задача
      // может быть хоть через минуту. Называем фактическое время.
      const minutes = Math.max(1, Math.round(left / 60000));
      const lead = minutes >= 55 ? "Через час" : `Через ${minutes} мин`;
      planned.push({ task, kind: `task1h:${task.id}`, lead });
    } else if (left <= REMINDER_3H) planned.push({ task, kind: `task3h:${task.id}`, lead: "Через 3 часа" });
  }
  return planned;
}

async function processPairNotifications(env, pair, stamp, budget) {
  // validTimeZone: битый/чужой tz в базе не должен ронять Intl исключением.
  const timeZone = validTimeZone(pair.timezone) || DEFAULT_TZ;
  const nowMs = stamp.getTime();
  const today = localDay(timeZone, nowMs);
  const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
  const minutes = localMinutesOfDay(timeZone, stamp);
  const members = [pair.user_a, pair.user_b].filter(id => positiveId(id));
  if (!members.length) return;
  budget.left -= 3; // пользователи + даты + планы
  const [userRows, dateRows, taskRows] = await Promise.all([
    env.DB.prepare(`SELECT * FROM users WHERE tg_id IN (${members.map(() => "?").join(",")})`).bind(...members).all(),
    env.DB.prepare("SELECT id,title,day,time,recurs,monthly,is_private,created_by,kind,show_years FROM dates WHERE pair_id=?").bind(pair.id).all(),
    env.DB.prepare("SELECT id,title,day,time,monthly,yearly,is_private,created_by FROM tasks WHERE pair_id=? AND status='open' AND day IS NOT NULL").bind(pair.id).all()
  ]);
  const users = userRows.results || [];
  const dates = dateRows.results || [];
  const tasks = taskRows.results || [];

  // Напоминания о планах с точным временем: за 3 часа и за 1 час. Условие
  // «первый тик, когда время пришло» + дедуп в журнале дают одну отправку.
  // Личные планы напоминают только их автору и со скрытым заголовком.
  const reminders = planTaskReminders(tasks, timeZone, nowMs);
  for (const reminder of reminders) {
    for (const member of members) {
      if (budget.left < 2) break;
      if (Number(reminder.task.is_private) === 1 && Number(reminder.task.created_by) !== Number(member)) continue;
      budget.left -= 2;
      const title = maskTitle(reminder.task);
      // direct_action: Widget с кнопкой «Выполнено»; fallback — подписанный
      // callback. Действие то же, что POST /api/tasks/:id/done.
      await deliverNotification(env, member, today, reminder.kind, `${reminder.lead}: ${title} (${reminder.task.time})`, {
        mode: "direct_action",
        // Приватность меняет только заголовок (спойлер), не цвет: личный
        // план остаётся зелёным, как обычный план в календаре.
        color: "task",
        buttons: [{ text: "Выполнено", action: { type: "task_done", refId: Number(reminder.task.id) } }]
      });
    }
  }

  // День рождения за 3 дня: запас на подарок и планы. Окно ровно одно —
  // ровно за трое суток, поэтому сообщение приходит один раз; дедуп в журнале
  // страхует от повторного тика. Личный ДР напоминаем только автору.
  const inThreeDays = new Date(Date.parse(`${today}T00:00:00Z`) + 3 * 86400000).toISOString().slice(0, 10);
  for (const member of members) {
    const visible = dates.filter(d => Number(d.is_private) !== 1 || Number(d.created_by) === Number(member));
    for (const date of visible) {
      if (date.kind !== "birthday" || !dateOccursOnDay(date, inThreeDays)) continue;
      if (budget.left < 2) break;
      budget.left -= 2;
      await deliverNotification(env, member, today, `birthday3d:${date.id}`, `Через 3 дня — день рождения: ${richToHtml(date.title)}${yearsSuffix(date, inThreeDays)}`);
    }
  }

  for (const member of members) {
    const user = users.find(u => Number(u.tg_id) === Number(member));
    const visibleDates = dates.filter(d => Number(d.is_private) !== 1 || Number(d.created_by) === Number(member));
    // Личные планы — только их автору; заголовок скрыт спойлером в maskTitle.
    const visibleTasks = tasks.filter(t => Number(t.is_private) !== 1 || Number(t.created_by) === Number(member));
    // Утренняя сводка в ЛИЧНОМ поясе участника (по умолчанию 09:00 по его
    // часам); содержимое — планы/даты в поясе пары.
    const memberCtx = memberTimeContext(user, stamp, timeZone);
    if (Number(user?.digest_enabled ?? 1) === 1 && timeDueWithRollover(memberCtx.minutes, user?.digest_time)) {
      const text = digestText(today, tomorrow, visibleDates, visibleTasks);
      if (text) {
        if (budget.left < 2) break;
        budget.left -= 2;
        // kind с парой: при переходе между парами в течение дня журнал
        // (tg_id, day, kind) не должен глушить дайджест новой пары; день —
        // локальный для участника.
        await deliverNotification(env, member, memberCtx.today, `digest:${pair.id}`, text);
      }
    }
    // Сводка о датах за сутки: завтрашние даты в персональное время.
    if (Number(user?.dates_digest_enabled ?? 1) === 1 && timeDueWithRollover(memberCtx.minutes, user?.dates_digest_time)) {
      const text = datesDigestText(timeZone, tomorrow, visibleDates);
      if (text) {
        if (budget.left < 2) break;
        budget.left -= 2;
        await deliverNotification(env, member, memberCtx.today, `dates_digest:${pair.id}`, text);
      }
    }
    // Недельная сводка: в выбранный день (вс или пн — по календарю участника)
    // и время, содержимое — предстоящая неделя в поясе пары. Выключена по
    // умолчанию; окно отправки — те же 15 минут тика, дедуп в журнале.
    if (Number(user?.weekly_digest_enabled ?? 0) === 1) {
      const wantWeekday = user?.weekly_digest_day === "mon" ? 1 : 0; // 0 = вс
      // На rollover-тике «день недели» — предыдущий локальный день участника:
      // сводка за воскресенье 23:50 уходит в 00:00 понедельника.
      const scheduleDay = weeklyDigestDayKey(memberCtx.today, memberCtx.minutes, user?.weekly_digest_time);
      const memberWeekday = new Date(`${scheduleDay}T00:00:00Z`).getUTCDay();
      if (memberWeekday === wantWeekday && timeDueWithRollover(memberCtx.minutes, user?.weekly_digest_time)) {
        const window = upcomingWeekWindow(today);
        const text = weeklyDigestText(window.start, window.end, visibleDates, visibleTasks);
        if (text) {
          if (budget.left < 2) break;
          budget.left -= 2;
          await deliverNotification(env, member, memberCtx.today, `weekly_digest:${pair.id}`, text);
        }
      }
    }
  }
}

// Free-план Workers даёт 50 подзапросов на вызов: бюджет считаем явно
// (3 запроса на пару + 2 на каждую отправку) и останавливаемся на пороге.
// Два подзапроса тика съедает сам курсор очереди (чтение + запись).
const DIGEST_MAX_PAIRS = 10;
const DIGEST_BUDGET = 44;

// Страница очереди тика по устойчивому курсору: следующие после курсора пары
// по возрастанию id; хвост исчерпан — начинаем с начала. В отличие от прежней
// ротации «по минутам суток» обход доходит до каждой пары за
// ceil(N / DIGEST_MAX_PAIRS) тиков при любом N, а разница числа посещений
// пар за любое окно тиков не превышает 1. Чистая функция — покрывается
// тестом tests/test_notification_queue.test.mjs.
function queuePage(sortedPairs, cursorId, max = DIGEST_MAX_PAIRS) {
  const after = sortedPairs.filter((p) => p.id > cursorId);
  return after.length ? after.slice(0, max) : sortedPairs.slice(0, max);
}

async function readNotificationCursor(env) {
  try {
    const row = await env.DB.prepare("SELECT value FROM app_meta WHERE key='notification_cursor'").first();
    const parsed = Number(row?.value);
    if (Number.isFinite(parsed)) return parsed;
  } catch (error) {
    console.error("notification cursor read failed", error);
  }
  return 0;
}

// Курсор двигается только за фактически обработанную пару: если бюджет тика
// закончился посреди страницы, оставшиеся пары не теряются до полного круга.
async function writeNotificationCursor(env, pairId) {
  try {
    await env.DB.prepare("INSERT INTO app_meta(key,value) VALUES('notification_cursor',?) " +
      "ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(String(pairId)).run();
  } catch (error) {
    // Курсор не продвинется: следующий тик повторит ту же пару.
    // Дедуп через notification_log не даст задвоить уже отправленное.
    console.error("notification cursor write failed", error);
  }
}

// Партнёру уходят только общие фразы о фазе: без дат, симптомов, заметок и без имени владелицы.
// Сообщение только при смене фазы и только если владелица включила шеринг и уведомления партнёра.
// Тексты нейтральные (переработка 11.2): фаза не определяет самочувствие.
// Уведомление об овуляции шлётся только при достаточном качестве данных —
// календарная оценка по дефолту не повод для уверенного сообщения (4.2).
const CYCLE_PARTNER_NOTICES = {
  menstruation: "У партнёрши начались месячные. Спроси, какая поддержка сейчас нужна.",
  ovulation: "Календарная оценка дня овуляции — приблизительный расчёт, не подтверждение.",
  delay: "Месячные не начались к ожидаемой дате. Спокойная поддержка помогает."
};

async function sendCycleReminders(env) {
  const owners = (await env.DB.prepare(`SELECT p.tg_id, u.timezone, p.notify_enabled, p.notify_period, p.notify_ovulation, p.notify_fertile, p.notify_delay, p.notify_period_days, p.notify_delay_days, p.notify_diary, p.share_enabled, p.share_notify FROM cycle_profiles p JOIN users u ON u.tg_id=p.tg_id
    WHERE p.onboarded=1 AND u.gender='female' AND (p.notify_enabled=1 OR (p.share_enabled=1 AND p.share_notify=1))`).all()).results || [];
  for (const owner of owners) {
    try {
      const state = await cycleState(env, owner.tg_id, validTimeZone(owner.timezone) || DEFAULT_TZ);
      if (Number(owner.notify_enabled) === 1) {
        const prefs = {
          period: Number(owner.notify_period) === 1,
          ovulation: Number(owner.notify_ovulation) === 1,
          fertile: Number(owner.notify_fertile) === 1,
          delay: Number(owner.notify_delay) === 1,
          period_days: Number(owner.notify_period_days),
          delay_days: Number(owner.notify_delay_days),
          diary: Number(owner.notify_diary) === 1
        };
        for (const { kind, text } of cycleReminderKinds(state.forecast, prefs)) {
          await deliverNotification(env, owner.tg_id, state.today, kind, text);
        }
        // Напоминание о дневнике (P3): вчера без записи — одна нейтральная
        // подсказка в день, дедуп через notification_log. Не «давление»:
        // текст без оценок, пропуск не считается «днём без симптомов».
        if (prefs.diary) {
          const yesterday = cycleDateStr(cycleDayNum(state.today) - 1);
          const hasLog = state.logs.some(l => l.date === yesterday);
          if (!hasLog) {
            // navigation: запись дневника — форма в Mini App, поэтому
            // одна web_app-кнопка с dp_*-ссылкой на нужную дату.
            await deliverNotification(env, owner.tg_id, state.today, "cycle_diary",
              "Вчерашний день не записан в дневнике Фло — если хочешь, отметь его.",
              { mode: "navigation", buttonText: "Записать день", color: "flo_fertile", target: { type: "cycle_diary", day: yesterday } });
          }
        }
      }
      if (Number(owner.share_enabled) === 1 && Number(owner.share_notify) === 1 && !state.forecast.empty) {
        const yesterday = cycleDateStr(cycleDayNum(state.today) - 1);
        const before = cycleForecast(state.periods, state.profile, yesterday, state.measurements, state.logs.filter(l => l.sick).map(l => l.date)).phase;
        const phase = state.forecast.phase;
        const f = state.forecast;
        // Уверенные уведомления об овуляции — только по реальной истории:
        // недостаточно данных или устаревшая история — не шлём (переработка 4.2).
        const ovulationTrustworthy = f.quality !== undefined
          && f.quality !== "insufficient"
          && f.data_stale !== true
          && f.based_on !== undefined
          && f.based_on !== "default";
        const text = CYCLE_PARTNER_NOTICES[phase] && (phase !== "ovulation" || ovulationTrustworthy)
          ? CYCLE_PARTNER_NOTICES[phase]
          : null;
        if (text && phase !== before) {
          const partners = (await env.DB.prepare(
            "SELECT pm2.tg_id FROM pair_members pm1 JOIN pair_members pm2 ON pm2.pair_id=pm1.pair_id AND pm2.tg_id<>pm1.tg_id WHERE pm1.tg_id=?"
          ).bind(owner.tg_id).all()).results || [];
          for (const partner of partners) {
            await deliverNotification(env, partner.tg_id, state.today, `cycle_partner_${phase}`, text);
          }
        }
      }
    } catch (error) {
      console.error("cycle reminder failed", error);
    }
  }
}

async function sendDigests(env) {
  await ensureSchemaOnce(env);
  // Дедуп-таблица вебхука растёт на каждый апдейт: чистим её здесь, раз в
  // cron-тик, а не в обработчике вебхука (репорт 2026-11-03, §5.5).
  try {
    await env.DB.prepare("DELETE FROM telegram_updates WHERE received_at < ?").bind(now() - 7 * 24 * 60 * 60).run();
  } catch (error) {
    console.error("telegram_updates prune failed", error);
  }
  // Журнал растёт на несколько строк в день: хвост старше недели бесполезен.
  try {
    await env.DB.prepare("DELETE FROM notification_log WHERE day < ?")
      .bind(localDay(DEFAULT_TZ, Date.now() - 7 * 86400000)).run();
  } catch (error) {
    console.error("notification_log prune failed", error);
  }
  let pairs;
  try {
    pairs = (await env.DB.prepare("SELECT * FROM pairs").all()).results || [];
  } catch (error) {
    console.error("digest pairs query failed", error);
    return;
  }
  if (!pairs.length) return;
  console.log(`[metric] active_pairs=${pairs.length}`);
  const stamp = new Date();
  const sorted = [...pairs].sort((a, b) => a.id - b.id);
  let cursor = await readNotificationCursor(env);
  const budget = { left: DIGEST_BUDGET - 2 };
  const limit = Math.min(DIGEST_MAX_PAIRS, sorted.length);
  for (let processed = 0; processed < limit; processed += 1) {
    if (budget.left < 4) break;
    const next = queuePage(sorted, cursor, 1)[0];
    if (!next) break;
    try {
      await processPairNotifications(env, next, stamp, budget);
    } catch (error) {
      console.error("notifications failed for pair", next?.id, error);
    }
    cursor = next.id;
    await writeNotificationCursor(env, cursor);
  }
}

// ---- Фло (трекер цикла): вычисления на сервере, фаза 1 ----
const CYCLE_MS_DAY = 86400000;
const CYCLE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// Формат + реальная календарная дата: «2026-13-01» проходит regexp, но это
// несуществующий день — без проверки он уехал бы в базу и ломал прогноз
// (cycleDayNum даёт NaN-соседей) и графики. Используется во всех маршрутах
// /api/cycle/* вместо голого CYCLE_DATE_RE.
function cycleValidDate(str) {
  if (!CYCLE_DATE_RE.test(str)) return false;
  const [y, m, d] = str.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
// Уровни шеринга — легаси от старой модели «один уровень». Новая модель:
// share_enabled (главный выключатель, он же категория «календарь цикла») +
// отдельные категории {sex, mood, sleep, bbt}. CYCLE_SHARE_CATEGORIES —
// строгий список того, что вообще может передаваться партнёру; всё, что не
// входит в него (симптомы, заметки, флоу, препараты, вес, стресс и т.д.),
// никогда не покидает сервер.
const CYCLE_LEVELS = ["phases", "periods", "symptoms", "full"];
const CYCLE_SHARE_CATEGORIES = ["sex", "mood", "sleep", "bbt"];
// Контекст цикла (необязательные сведения, влияющие на применимость
// календарных прогнозов). Ключи совпадают с duoplan/cycle.py.
const CYCLE_CONTEXT_KEYS = ["pregnancy", "postpartum", "breastfeeding", "perimenopause", "hormonal_contraception", "cycle_affecting_meds", "very_irregular", "unusual_bleeding"];
// Дополнительные сведения о кровотечении (все необязательные):
// частота смены средства гигиены, степень пропитывания, ночная смена.
const CYCLE_BLEEDING_SATURATION = ["low", "medium", "high"];
// Единый предел длительности менструации для всех путей ввода (импорт,
// мастер, ручная запись и правка): дольше — «необычный период», сервер
// отклоняет с пояснением, а не молча усекает.
const CYCLE_PERIOD_MAX_DAYS = 14;
// Здоровье (вкладка «Дневник → Здоровье»): личный журнал препаратов каждого
// партнёра. Формы и статусы — как во Фло; напоминание бота задаётся временем
// HH:MM (крон 15-минутный: срабатывает, когда локальное время достигло).
const HEALTH_MED_FORMS = ["tablet", "capsule", "injection", "patch", "iud", "other"];
const HEALTH_MED_STATUS = ["active", "paused", "completed"];
const HEALTH_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
// Контакты («Дневник → Контакты»): телефонная книга пары, у каждого партнёра
// своя. Номер всегда в формате «+7 ХХХ ХХХ ХХ ХХ», у контакта до 3 номеров.
const CONTACT_MAX_PHONES = 3;
// Имена колонок для настроек напоминаний (только константы, в SQL не попадает пользовательский ввод).
const NOTIFY_COLUMNS = { enabled: "notify_enabled", period: "notify_period", ovulation: "notify_ovulation", fertile: "notify_fertile", delay: "notify_delay", period_days: "notify_period_days", delay_days: "notify_delay_days", diary: "notify_diary" };
// Имена колонок категорий шеринга — ключи совпадают с CYCLE_SHARE_CATEGORIES.
const CYCLE_SHARE_COLUMNS = { sex: "share_sex", mood: "share_mood", sleep: "share_sleep", bbt: "share_bbt" };
const CYCLE_SEX = ["protected", "unprotected", "none"];
// Этап 4 (P1): дневник разделён — сгустки не интенсивность (отдельный признак),
// эмоции не симптомы, энергия не эмоция (своё значение за день).
const CYCLE_FLOWS = ["spotting", "light", "medium", "heavy"];
const CYCLE_FLOW_LABELS = { spotting: "мажь", light: "слабые", medium: "средние", heavy: "сильные" };
const CYCLE_ENERGY = ["very_low", "low", "normal", "high"];
const CYCLE_ENERGY_LABELS = { very_low: "очень низкая", low: "низкая", normal: "обычная", high: "высокая" };
// Настроение — один код-эмоция на день (колонка mood), отдельно от симптомов.
const CYCLE_MOOD_CODES = ["happy", "calm", "sensitive", "irritable", "anxious", "sad", "mood_swings"];
const CYCLE_MOOD_LABELS = { happy: "радость", calm: "спокойствие", sensitive: "чувствительность", irritable: "раздражительность", anxious: "тревожность", sad: "грусть", mood_swings: "перепады настроения" };
const CYCLE_SEX_LABELS = { protected: "с защитой", unprotected: "без защиты", none: "без секса" };
const CYCLE_SYMPTOM_LABELS = { cramps: "судороги", headache: "голова", bloating: "вздутие", breast_tenderness: "грудь", fatigue: "усталость", acne: "акне", nausea: "тошнота", back_pain: "спина", dizziness: "головокружение", constipation: "запор", diarrhea: "диарея", exercise: "спорт", good_sleep: "хороший сон", poor_sleep: "плохой сон", water: "вода" };
const CYCLE_SYMPTOM_CODES = ["cramps", "headache", "bloating", "breast_tenderness", "fatigue", "acne", "nausea", "back_pain", "dizziness", "constipation", "diarrhea", "exercise", "good_sleep", "poor_sleep", "water"];
// Добивка дневника (этап 4/P1): протекание, боль 0–10 с локализацией и
// влияние симптомов на жизнь. Все значения опциональны (NULL = не отмечено).
const CYCLE_LEAKAGE = ["day", "night"];
const CYCLE_LEAKAGE_LABELS = { day: "днём", night: "ночью" };
const CYCLE_PAIN_LOCATIONS = ["lower_abdomen", "pelvis", "left_side", "right_side", "lower_back", "breasts", "other"];
const CYCLE_PAIN_LOCATION_LABELS = { lower_abdomen: "низ живота", pelvis: "таз", left_side: "слева", right_side: "справа", lower_back: "поясница", breasts: "грудь", other: "другое" };
const CYCLE_LIFE_IMPACT = ["none", "little", "limited", "gave_up"];
const CYCLE_LIFE_IMPACT_LABELS = { none: "никак", little: "немного", limited: "ограничила активность", gave_up: "пришлось отказаться от дел" };
// Этап 6/P2: слизь/выделения, факторы дня, измерения (BBT/ЛГ), препараты.
// Все значения опциональны; отсутствие записи не равно отсутствию факта.
const CYCLE_MUCUS_AMOUNTS = ["none", "low", "medium", "high"];
const CYCLE_MUCUS_CONSISTENCY = ["dry", "sticky", "creamy", "watery", "stringy"];
const CYCLE_MUCUS_COLORS = ["clear", "white", "cloudy", "other"];
const CYCLE_SLEEP_QUALITY = ["good", "ok", "poor"];
const CYCLE_STRESS = ["low", "medium", "high"];
const CYCLE_MEASUREMENT_KINDS = ["bbt", "lh"];
const CYCLE_LH_RESULTS = ["negative", "positive", "unclear"];
const CYCLE_MED_CATEGORIES = ["hormonal", "contraceptive", "supplement", "other"];
const CYCLE_MED_FORMS = ["tablet", "capsule", "injection", "patch", "iud", "other"];
const CYCLE_MED_STATUS = ["active", "completed", "paused"];
const CYCLE_MUCUS_AMOUNT_LABELS = { none: "нет", low: "мало", medium: "умеренно", high: "много" };
const CYCLE_MUCUS_CONSISTENCY_LABELS = { dry: "сухая", sticky: "липкая", creamy: "сливкообразная", watery: "водянистая", stringy: "тягучая" };
const CYCLE_MUCUS_COLOR_LABELS = { clear: "прозрачная", white: "белая", cloudy: "мутная", other: "другая" };
const CYCLE_SLEEP_QUALITY_LABELS = { good: "хорошо", ok: "удовлетворительно", poor: "плохо" };
const CYCLE_STRESS_LABELS = { low: "низкий", medium: "средний", high: "высокий" };
// Человекочитаемая строка слизи для TXT-экспорта и отчётов.
function cycleMucusLabel(m) {
  if (!m || typeof m !== "object") return null;
  const parts = [];
  if (m.amount) parts.push(CYCLE_MUCUS_AMOUNT_LABELS[m.amount] || m.amount);
  if (m.consistency) parts.push(CYCLE_MUCUS_CONSISTENCY_LABELS[m.consistency] || m.consistency);
  if (m.color) parts.push(CYCLE_MUCUS_COLOR_LABELS[m.color] || m.color);
  if (m.discomfort) parts.push("дискомфорт");
  if (m.note) parts.push(m.note);
  return parts.length ? parts.join(", ") : null;
}
function cycleDayNum(str) { const [y, m, d] = str.split("-").map(Number); return Math.round(Date.UTC(y, m - 1, d) / CYCLE_MS_DAY); }
function cycleDateStr(num) { return new Date(num * CYCLE_MS_DAY).toISOString().slice(0, 10); }
function cycleToday(tz) {
  try { return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()); }
  catch { return new Intl.DateTimeFormat("en-CA", { timeZone: DEFAULT_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()); }
}
// «Сегодня минус N месяцев» с клампом дня: 31 марта −1 мес = 28/29 февраля,
// а не 3 марта (Date.UTC переполняет короткий месяц).
function cycleMonthsAgo(today, months) {
  const [y, m, d] = today.split("-").map(Number);
  const total = y * 12 + (m - 1) - months;
  const ty = Math.floor(total / 12);
  const tm = total % 12 + 1;
  const dim = new Date(Date.UTC(ty, tm, 0)).getUTCDate();
  const dd = Math.min(d, dim);
  return `${ty}-${String(tm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
}
// Единый модуль расчётов цикла (этап 5/P1). Все интервалы между стартами
// хранятся и не удаляются: в расчёт среднего и прогноза входят только
// интервалы 15–60 дней (документированное правило качества данных, а не
// медицинский порог), остальные помечаются unusual и сохраняются в истории.
// Тот же алгоритм зеркалируется в duoplan/cycle.py — менять синхронно.
const CYCLE_INTERVAL_MIN = 15;
const CYCLE_INTERVAL_MAX = 60;
const CYCLE_INTERVAL_USABLE = 6; // сколько последних пригодных интервалов берём в прогноз
const CYCLE_STALE_GRACE = 21; // дней после ожидаемого старта без открытого периода → «данные устарели»
function cycleIntervals(periods) {
  const starts = periods.map(p => cycleDayNum(p.start_date)).sort((a, b) => a - b);
  const intervals = [];
  for (let i = 1; i < starts.length; i++) {
    const length = starts[i] - starts[i - 1];
    intervals.push({
      start: cycleDateStr(starts[i - 1]),
      end: cycleDateStr(starts[i]),
      length,
      unusual: length < CYCLE_INTERVAL_MIN || length > CYCLE_INTERVAL_MAX
    });
  }
  const usable = intervals.filter(iv => !iv.unusual).slice(-CYCLE_INTERVAL_USABLE).map(iv => iv.length);
  const closedLengths = periods
    .filter(p => p.end_date && !Number(p.end_unknown))
    .map(p => cycleDayNum(p.end_date) - cycleDayNum(p.start_date) + 1)
    .filter(d => d >= 1 && d <= 14);
  const sorted = [...usable].sort((a, b) => a - b);
  const median = sorted.length
    ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : Math.round((sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2))
    : null;
  return {
    starts,
    intervals,
    unusual: intervals.filter(iv => iv.unusual),
    usable,
    closedLengths,
    mean: usable.length ? Math.round(usable.reduce((a, b) => a + b, 0) / usable.length) : null,
    median,
    min: usable.length ? Math.min(...usable) : null,
    max: usable.length ? Math.max(...usable) : null,
    spread: usable.length >= 2 ? Math.max(...usable) - Math.min(...usable) : null
  };
}
// Качество выборки для прогноза: понятные текстовые уровни вместо
// псевдоточности. insufficient — истории мало и личное значение неизвестно.
function cycleDataQuality(usableCount, cycleKnown) {
  if (usableCount >= 4) return "full";
  if (usableCount >= 2) return "few";
  return cycleKnown ? "few" : "insufficient";
}
// LH+ и БТ — реальные наблюдения, которые уточняют оценку овуляции
// (документированная эвристика, не подтверждение): положительный тест ЛГ
// предшествует овуляции примерно на 24–36 ч → сдвиг +1 день; устойчивый
// подъём БТ ≥0.2°C три дня подряд → овуляция примерно за день до подъёма.
// sickDays — дни с отметкой «болезнь/температура» в дневнике: повышенная
// температура тела искажает БТ, такие замеры не участвуют в температурном
// сдвиге и в ЛГ-оценке (переработка 6).
// Возвращает ВСЕ независимые оценки внутри цикла [{source, day}] — ЛГ и БТ
// считаются по отдельности (§4/§6: при расхождении показываются обе),
// календарная привязка (≤7 дней) проверяется вызывающим кодом. Так же
// функцией пользуется самообучение по всей истории циклов.
function cycleOvulationEstimates(measurements, last, next, todayNum, sickDays) {
  const sick = sickDays instanceof Set ? sickDays : new Set(sickDays || []);
  const inWindow = d => d >= last + 5 && d <= next - 7 && d <= todayNum;
  const estimates = [];
  const lhDay = (measurements || [])
    .filter(m => m.kind === "lh" && m.result === "positive" && cycleValidDate(m.date))
    .map(m => cycleDayNum(m.date))
    .filter(d => inWindow(d) && !sick.has(d))
    .sort((a, b) => b - a)[0];
  if (lhDay !== undefined) estimates.push({ source: "lh", day: lhDay + 1 });
  // БТ: средняя температура по дню (несколько замеров — одно значение),
  // F переводим в C. Ищем первый устойчивый подъём от базовой линии.
  // Дни болезни исключаются целиком: разрыв между ними не соединяется.
  const temps = new Map();
  for (const m of measurements || []) {
    if (m.kind !== "bbt" || !cycleValidDate(m.date)) continue;
    const v = Number(m.value);
    if (!Number.isFinite(v)) continue;
    const d = cycleDayNum(m.date);
    if (!inWindow(d) || sick.has(d)) continue;
    const celsius = m.unit === "F" ? (v - 32) * 5 / 9 : v;
    const arr = temps.get(d) || [];
    arr.push(celsius);
    temps.set(d, arr);
  }
  const days = [...temps.keys()].sort((a, b) => a - b)
    .map(d => ({ d, t: temps.get(d).reduce((a, b) => a + b, 0) / temps.get(d).length }));
  for (let i = 0; i + 2 < days.length; i++) {
    const [a, b, c] = days.slice(i, i + 3);
    if (b.d !== a.d + 1 || c.d !== a.d + 2) continue;
    const base = days.filter(x => x.d >= a.d - 6 && x.d < a.d).map(x => x.t);
    if (base.length < 3) continue;
    const baseline = base.reduce((s, t) => s + t, 0) / base.length;
    if (Math.min(a.t, b.t, c.t) >= baseline + 0.2) {
      const ov = a.d - 1;
      if (ov >= last + 8 && ov <= next - 7) {
        estimates.push({ source: "bbt", day: ov });
        break;
      }
    }
  }
  return estimates;
}

// Самообучение прогноза (переработка §4, запрос 2026-11-14): личное смещение
// овуляции подбирается по накопленной истории наблюдений. Для каждого
// завершённого цикла LH+/БТ дают оценку дня овуляции → смещение от старта
// цикла. При ≥2 наблюдениях из ≥2 разных циклов их медиана заменяет
// фиксированные «−14 дней от ожидаемого старта» в календарной оценке — чем
// дольше ведётся дневник, тем точнее овуляция и фертильное окно без ручной
// настройки. Границы 9–17 — санити-диапазон продукта, не клиническая норма;
// результат всегда остаётся оценкой (ovulation_estimated).
function cycleLearnedOvulationOffset(periods, measurements, todayNum, sickDays) {
  const starts = periods.map(p => cycleDayNum(p.start_date)).sort((a, b) => a - b);
  const offsets = [];
  for (let i = 0; i + 1 < starts.length; i++) {
    const ests = cycleOvulationEstimates(measurements, starts[i], starts[i + 1], todayNum, sickDays);
    if (!ests.length) continue;
    const offset = ests[0].day - starts[i];
    if (offset >= 9 && offset <= 17) offsets.push(offset);
  }
  if (offsets.length < 2) return null;
  const sorted = [...offsets].sort((a, b) => a - b);
  const median = sorted.length % 2
    ? sorted[(sorted.length - 1) / 2]
    : Math.round((sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2);
  return { offset: median, cycles: offsets.length };
}
// Длительность месячных — персональная статистика по завершённым периодам
// (план улучшения прогнозов P1.2). Берём до 8 самых свежих записей с
// известным концом: end_unknown («конец не помним») и открытые периоды не
// участвуют, длительности вне 1..CYCLE_PERIOD_MAX_DAYS — некорректные,
// отбрасываются. Оценка — взвешенная медиана по свежести (линейный decay:
// самый свежий период весит больше всех) по «ядру» наблюдений в полосе
// ±50% от медианы: одиночный выброс не смещает прогноз, но min/max и
// spread считаются по всем наблюдениям, а сам отсеив помечается
// period_unstable. Достоверность — продуктовая: high — ≥5 наблюдений и
// разброс ≤2; medium — 3–4 без большого разброса; low — меньше или
// сильный разброс; none — без завершённых периодов.
const CYCLE_PERIOD_STATS_USABLE = 8;
// Активный контекст цикла (P1.3) расширяет календарные диапазоны на
// столько дней — честная ширина вместо ложной точности.
const CYCLE_CONTEXT_RANGE_BONUS = 4;
function cycleMedianInt(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (!n) return null;
  return n % 2 ? sorted[(n - 1) / 2] : Math.round((sorted[n / 2 - 1] + sorted[n / 2]) / 2);
}
function cyclePeriodDurations(periods) {
  return (periods || [])
    .filter(p => p.end_date && !Number(p.end_unknown))
    .map(p => ({ start: p.start_date, days: cycleDayNum(p.end_date) - cycleDayNum(p.start_date) + 1 }))
    .filter(p => p.days >= 1 && p.days <= CYCLE_PERIOD_MAX_DAYS)
    .sort((a, b) => (a.start < b.start ? 1 : -1)) // свежие первыми
    .slice(0, CYCLE_PERIOD_STATS_USABLE)
    .map(p => p.days);
}
// Взвешенная медиана: items [{value, weight}] → value. Меньшее значение
// при равных весах; при наборе половины суммарного веса возвращается.
function cycleWeightedMedian(items) {
  const sorted = [...items].sort((a, b) => a.value - b.value);
  const total = sorted.reduce((s, x) => s + x.weight, 0);
  let acc = 0;
  for (const x of sorted) {
    acc += x.weight;
    if (acc * 2 >= total) return x.value;
  }
  return sorted.length ? sorted[sorted.length - 1].value : null;
}
function cyclePeriodStats(periods, fallbackLen) {
  const durations = cyclePeriodDurations(periods); // свежие первыми
  const n = durations.length;
  if (!n) {
    return { samples: 0, expected: fallbackLen, min: null, max: null, spread: null,
      confidence: "none", unstable: false, source: "profile" };
  }
  const sorted = [...durations].sort((a, b) => a - b);
  const min = sorted[0];
  const max = sorted[n - 1];
  const spread = n >= 2 ? max - min : null;
  const medianAll = cycleMedianInt(durations);
  // «Ядро» — длительности в полосе ±50% от медианы (2d ∈ [m, 3m]);
  // свежесть как вес: i-й по свежести период весит n−i.
  const core = durations
    .map((days, i) => ({ value: days, weight: n - i }))
    .filter(x => 2 * x.value >= medianAll && 2 * x.value <= 3 * medianAll);
  const expected = cycleWeightedMedian(core);
  // Нестабильность: после отсева осталось меньше 3 точек (или все, если их
  // меньше) либо разброс всех наблюдений ≥4 дней.
  const unstable = core.length < Math.min(n, 3) || (spread !== null && spread >= 4);
  const confidence = n < 3 || (spread !== null && spread >= 4) ? "low"
    : n >= 5 && (spread === null || spread <= 2) ? "high" : "medium";
  return {
    samples: n,
    expected,
    min, max, spread,
    confidence,
    unstable,
    source: "history"
  };
}
// Прогноз: медиана последних пригодных циклов (робастнее среднего к
// выбросам 15/60 дней внутри диапазона), длина месячных — по последним
// закрытым. Овуляция = следующий старт − 14 дней и всегда расчётная
// (ovulation_estimated), пока пользователь не ведёт наблюдений; LH/БТ
// уточняют её дату, но не делают «подтверждённой».
function cycleForecast(periods, profile, today, measurements, sickDates) {
  const info = cycleIntervals(periods);
  const starts = info.starts;
  // Длительность месячных — медиана до 6 свежих завершённых периодов
  // (cyclePeriodStats): устойчиво к единичным необычным записям и честно
  // показывает число наблюдений и достоверность.
  const pstats = cyclePeriodStats(periods, Number(profile.avg_period_length) || 5);
  const periodLen = pstats.expected;
  // Контекст цикла (план P1.3): активные флаги (беременность, КОК,
  // послеродовой период, очень нерегулярный цикл и т.п.) понижают
  // качество прогноза на ступень и расширяют диапазоны — честнее, чем
  // «уверенный», но неверный прогноз. Функция объявлена ниже по файлу —
  // hoisting делает её доступной.
  const ctxFlags = cycleProfileContext(profile);
  const ctxActive = CYCLE_CONTEXT_KEYS.some(k => ctxFlags[k]);
  // Медиана робастнее среднего: один цикл 15 или 60 дней внутри диапазона
  // не смещает оценку. Один пригодный интервал тоже используется —
  // качество при этом остаётся низким (cycleDataQuality).
  const usableCount = info.usable.length;
  const avgCycle = usableCount >= 1 ? (info.median ?? info.mean) : profile.avg_cycle_length;
  const irregular = usableCount >= 2 && info.spread > 7;
  const basedOn = usableCount >= 1 ? "history" : (Number(profile.cycle_length_known) === 1 ? "profile" : "default");
  const todayNum = cycleDayNum(today);
  // Дни болезни из дневника (sick=1) исключаются из температурных наблюдений.
  const sickDays = new Set((sickDates || []).map(d => cycleDayNum(d)).filter(n => Number.isFinite(n)));
  if (!starts.length) {
    return {
      empty: true, avg_cycle_length: avgCycle, avg_period_length: periodLen, irregular: false,
      based_on: basedOn,
      quality: "insufficient", ovulation_estimated: true, ovulation_source: "calendar",
      period_samples: pstats.samples, period_confidence: pstats.confidence,
      period_unstable: pstats.unstable, period_source: pstats.source,
      period_min: pstats.min, period_max: pstats.max, current_period: null,
      context_adjusted: ctxActive
    };
  }
  const last = starts[starts.length - 1];
  const next = last + avgCycle;
  // Календарная оценка овуляции: по умолчанию «ожидаемый старт − 14 дней»,
  // при накопленных наблюдениях — личное смещение (самообучение, §4).
  const learned = cycleLearnedOvulationOffset(periods, measurements, todayNum, sickDays);
  const calendarOv = learned && usableCount >= 1 ? last + learned.offset : next - 14;
  // LH/БТ уточняют день овуляции; next_period_* остаются интервальными —
  // наблюдения не переписывают длину цикла. Оценки по каждому признаку
  // считаются отдельно; расхождение показывается, а не усредняется (§6).
  const estimates = cycleOvulationEstimates(measurements, last, next, todayNum, sickDays)
    .filter(e => Math.abs(e.day - calendarOv) <= 7);
  const lhEst = estimates.find(e => e.source === "lh") || null;
  const bbtEst = estimates.find(e => e.source === "bbt") || null;
  const observed = lhEst || bbtEst;
  const ovulation = observed ? observed.day : calendarOv;
  const ovulationConflict = lhEst && bbtEst && lhEst.day !== bbtEst.day
    ? { lh: cycleDateStr(lhEst.day), bbt: cycleDateStr(bbtEst.day) }
    : null;
  // Открытый период — end_date NULL и end_unknown=0. Историческая запись
  // «конец не помним» (end_unknown=1) открытой не считается: она закрыта
  // по факту «следующий цикл начался», просто без точной даты окончания.
  const openPeriod = periods.find(p => !p.end_date && !Number(p.end_unknown));
  const openStart = openPeriod ? cycleDayNum(openPeriod.start_date) : null;
  // «Данные устарели»: последняя запись старше ожидаемого цикла + запас.
  // Показываем отдельно от задержки — вечная «задержка» при заброшенном
  // дневнике вводит в заблуждение. Открытый период сюда не попадает.
  const dataStale = openStart === null && todayNum - last > avgCycle + CYCLE_STALE_GRACE;
  let phase;
  // Незакрытый период — факт «менструация идёт»: фаза остаётся менструацией
  // независимо от длительности (аудит 3.1.E). Задержка показывается только
  // при закрытом последнем периоде — кровотечение и задержка несовместимы.
  if (openStart !== null && todayNum >= openStart) phase = "menstruation";
  else if (dataStale) phase = "stale";
  else if (todayNum > next) phase = "delay";
  else if (todayNum === ovulation) phase = "ovulation";
  else if (todayNum >= ovulation - 5 && todayNum <= ovulation + 1) phase = "fertile";
  else if (todayNum < ovulation - 5) phase = "follicular";
  else phase = "luteal";
  // Диапазон ожидания: разброс пригодных интервалов, при его отсутствии —
  // ±3 дня как осторожная оценка. Это календарный разброс, не гарантия.
  // При активном контексте диапазон расширяется (P1.3).
  const range = (info.spread !== null ? Math.max(3, info.spread) : 3)
    + (ctxActive ? CYCLE_CONTEXT_RANGE_BONUS : 0);
  // Границы окончания месячных: крайний возможный конец = крайняя дата
  // начала ± разброс циклов + крайняя фактическая длительность. При
  // недостатке наблюдений min/max подменяются ожидаемой длительностью —
  // диапазон тогда отражает только разброс начал, без ложной точности.
  // При активном контексте границы длительности расширяются на день (P1.3).
  const durPad = ctxActive ? 1 : 0;
  const durEarly = Math.max(1, (pstats.min ?? periodLen) - durPad);
  const durLate = (pstats.max ?? periodLen) + durPad;
  // Контекст цикла понижает качество прогноза на ступень (P1.3):
  // full → few → insufficient; уже низкое не «улучшается».
  let quality = cycleDataQuality(usableCount, profile.cycle_length_known);
  if (ctxActive) quality = quality === "full" ? "few" : quality === "few" ? "insufficient" : quality;
  return {
    empty: false,
    phase,
    cycle_day: todayNum - last + 1,
    avg_cycle_length: avgCycle,
    avg_period_length: periodLen,
    irregular,
    last_period_start: cycleDateStr(last),
    next_period_start: cycleDateStr(next),
    next_period_end: cycleDateStr(next + periodLen - 1),
    next_period_end_early: cycleDateStr(next - range + durEarly - 1),
    next_period_end_late: cycleDateStr(next + range + durLate - 1),
    // Персональная статистика длительности и прогноз окончания текущих
    // месячных. Прогноз никогда не закрывает период: current_period —
    // только оценка, факт ждёт отметки пользователя.
    period_samples: pstats.samples,
    period_confidence: pstats.confidence,
    period_unstable: pstats.unstable,
    period_source: pstats.source,
    period_min: pstats.min,
    period_max: pstats.max,
    current_period: openStart !== null && todayNum >= openStart ? {
      start: cycleDateStr(openStart),
      days_elapsed: todayNum - openStart + 1,
      // Алиасы из плана улучшения прогнозов (P1.1): те же значения под
      // именами спецификации, старые поля сохранены для совместимости.
      day_in_period: todayNum - openStart + 1,
      expected_days: periodLen,
      expected_end: cycleDateStr(openStart + periodLen - 1),
      end_early: cycleDateStr(openStart + durEarly - 1),
      end_late: cycleDateStr(openStart + durLate - 1),
      expected_end_early: cycleDateStr(openStart + durEarly - 1),
      expected_end_late: cycleDateStr(openStart + durLate - 1),
      overdue: todayNum > openStart + periodLen - 1,
      samples: pstats.samples,
      confidence: pstats.confidence,
      source: pstats.source
    } : null,
    next_period_early: cycleDateStr(next - range),
    next_period_late: cycleDateStr(next + range),
    next_period_in: next - todayNum,
    delay_days: Math.max(0, todayNum - next),
    ovulation_date: cycleDateStr(ovulation),
    ovulation_in: ovulation - todayNum,
    ovulation_estimated: true,
    ovulation_source: observed ? observed.source : "calendar",
    // Самообучение: личное смещение и число циклов-наблюдений за ним
    // (null — пока собирается база, работает стандартные −14 дней).
    ovulation_offset_learned: learned ? learned.offset : null,
    ovulation_offset_observations: learned ? learned.cycles : 0,
    // Расхождение независимых признаков показывается по отдельности (§6),
    // не усредняется и не замалчивается.
    ovulation_conflict: ovulationConflict,
    fertile_start: cycleDateStr(ovulation - 5),
    fertile_end: cycleDateStr(ovulation + 1),
    based_on: basedOn,
    quality,
    usable_cycles: usableCount,
    unusual_intervals: info.unusual.length,
    data_stale: dataStale,
    context_adjusted: ctxActive
  };
}
// Короткие подсказки партнёру по фазе. Нейтральные: без стереотипов «в эту
// фазу она обязательно уставшая/раздражительная» — самочувствие знает только
// сама владелица, фаза его не определяет (переработка 11.2).
function cyclePhaseTip(phase) {
  const tips = {
    menstruation: "Сейчас месячные. Спроси, какая поддержка сейчас нужна — она знает лучше.",
    follicular: "Календарная фаза — фолликулярная. Не делай вывод о самочувствии только по фазе.",
    fertile: "Календарная оценка фертильного окна. Если планируете или наоборот — обсудите это между собой.",
    ovulation: "Календарная оценка дня овуляции, не подтверждённое наблюдение.",
    luteal: "Календарная фаза — лютеиновая. Персональных наблюдений о самочувствии недостаточно — просто спроси.",
    delay: "Месячные не начались к ожидаемой дате. Это не всегда тревожно — спокойно поддержи и не дави."
  };
  return tips[phase] || null;
}

// Категории шеринга из строки/числа БД → строгий объект булевых флагов.
// Всё, что не в CYCLE_SHARE_CATEGORIES, игнорируется: добавить «поле-паразит»
// через тело запроса невозможно.
function cycleShareCategories(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const out = {};
  for (const key of CYCLE_SHARE_CATEGORIES) {
    out[key] = src[key] === true || src[key] === 1;
  }
  return out;
}

// Что видит партнёр — строгий allowlist по категориям (переработка P0).
// Ответ собирается из разрешённых полей, а не копированием женского вида с
// удалением запрещённого. Календарь (прогноз и даты месячных) — базовая
// категория: включена самим фактом общего доступа. Остальные категории
// передаются только при явном согласии и после подтверждения состава
// (share_confirmed): до подтверждения партнёр получает только календарную
// оценку, даже если категории числятся включёнными.
// Никогда не отдаётся: симптомы и «симптомов не было», флоу и сгустки,
// заметки, слизь, боль, протекание, вес, стресс, болезнь, поездки,
// препараты и факт приёма, тесты ЛГ, энергия, длительность сна.
function cycleViewForPartner(state, share) {
  const shareOn = !!(share && Number(share.enabled) === 1);
  if (!shareOn) return { shared: false };
  const confirmed = Number(share?.confirmed) === 1;
  // До подтверждения нового состава данных — только календарная оценка,
  // никакой дневниковой информации (защита от молча расширения шеринга).
  const cats = confirmed ? cycleShareCategories(share.categories) : { sex: false, mood: false, sleep: false, bbt: false };
  const f = state.forecast;
  const view = {
    shared: true,
    confirmed,
    categories: cats,
    today: state.today,
    disclaimer: state.disclaimer,
    // Прогнозы — приблизительные расчёты, не подтверждённые факты и не
    // метод контрацепции. Показывается в мужской версии всегда.
    forecast_disclaimer: "Прогнозы цикла — приблизительные календарные расчёты, не подтверждённые наблюдения. Это не метод контрацепции.",
    tip: f.empty ? null : cyclePhaseTip(f.phase),
    forecast: f.empty
      ? { empty: true }
      : {
          empty: false, phase: f.phase, cycle_day: f.cycle_day, next_period_in: f.next_period_in,
          delay_days: f.delay_days, ovulation_in: f.ovulation_in, irregular: f.irregular,
          // Качество данных прогноза: партнёр должен видеть, насколько
          // расчёту можно доверять, не раскрывая саму историю дневника.
          based_on: f.based_on, quality: f.quality, usable_cycles: f.usable_cycles,
          data_stale: f.data_stale === true,
          ovulation_estimated: true,
          ovulation_source: f.ovulation_source || "calendar",
          // Расчётные окна — той же категории, что фаза: партнёрский календарь
          // красит дни без доступа к дневнику.
          fertile_start: f.fertile_start, fertile_end: f.fertile_end, ovulation_date: f.ovulation_date
        }
  };
  // Календарь: история месячных + точный прогноз. Открывается после
  // подтверждения состава (до этого — только фаза и дни до события).
  if (confirmed) {
    view.periods = state.periods.slice(0, 6).map(p => ({ start_date: p.start_date, end_date: p.end_date || null, end_unknown: !!p.end_unknown }));
    // Полный список периодов — для календаря партнёра на произвольный месяц
    // (view.periods выше — только короткая история для списка).
    view.calendar_periods = state.periods.map(p => ({ start_date: p.start_date, end_date: p.end_date || null, end_unknown: !!p.end_unknown }));
    if (!f.empty) {
      view.forecast.next_period_start = f.next_period_start;
      view.forecast.next_period_end = f.next_period_end;
      view.forecast.next_period_end_early = f.next_period_end_early;
      view.forecast.next_period_end_late = f.next_period_end_late;
      view.forecast.next_period_early = f.next_period_early;
      view.forecast.next_period_late = f.next_period_late;
      view.last_period_start = state.periods[0]?.start_date || null;
    }
  }
  // Дневниковые категории: одна строка на день, ключи появляются только у
  // включённых категорий. Явная отметка «без секса» (sex="none") — факт,
  // а не отсутствие записи: передаётся как есть, если категория включена.
  // Качество сна нормализуется строго к good/ok/poor (иные значения в БД
  // не попадают, но фильтр страхует от легаси-кодов).
  if (cats.sex || cats.mood || cats.sleep) {
    view.days = state.logs.filter(l =>
      (cats.sex && l.sex)
      || (cats.mood && l.mood)
      || (cats.sleep && CYCLE_SLEEP_QUALITY.includes(l.sleep_quality || ""))
    ).map(l => {
      const day = { date: l.date };
      if (cats.sex && l.sex) {
        day.sex = l.sex;
        day.sex_count = (l.sex === "protected" || l.sex === "unprotected") ? (l.sex_count || 1) : 0;
      }
      if (cats.mood && l.mood) day.mood = l.mood;
      if (cats.sleep && CYCLE_SLEEP_QUALITY.includes(l.sleep_quality || "")) day.sleep = l.sleep_quality;
      return day;
    });
  }
  // Температура: только фактические измерения БТ с исходными единицами и
  // временем. Никаких расчётных значений; интерпретирует их владелица.
  if (cats.bbt) {
    view.bbt = (state.measurements || [])
      .filter(m => m.kind === "bbt" && m.value !== null && m.value !== undefined)
      .map(m => ({ date: m.date, time: m.time || null, value: m.value, unit: m.unit || null }));
  }
  return view;
}
// Партнёр (второй участник пары) видит календарь владелицы только при включённом шеринге.
async function cyclePartnerView(env, tgId, tz) {
  const pair = await membership(env, tgId);
  if (!pair || !pair.user_b) return { shared: false };
  const ownerId = pair.user_a === tgId ? pair.user_b : pair.user_a;
  if (!ownerId || ownerId === tgId) return { shared: false };
  const row = await env.DB.prepare(
    "SELECT p.share_enabled, p.share_level, p.share_sex, p.share_mood, p.share_sleep, p.share_bbt, p.share_confirmed, u.gender, u.timezone FROM cycle_profiles p JOIN users u ON u.tg_id=p.tg_id WHERE p.tg_id=?"
  ).bind(ownerId).first();
  if (!row || Number(row.share_enabled) !== 1 || row.gender !== "female") return { shared: false };
  const share = {
    enabled: true,
    level: row.share_level || "phases",
    categories: cycleShareCategories({ sex: row.share_sex, mood: row.share_mood, sleep: row.share_sleep, bbt: row.share_bbt }),
    confirmed: Number(row.share_confirmed) === 1
  };
  // «Сегодня» календаря — по поясу ВЛАДЕЛИЦЫ, а не зрителя: записи Фло —
  // календарные даты её пояса, и у партнёра в другом часовом поясе около
  // полуночи сдвигал бы фазу/прогноз на день (аудит 2026-11-17, BUG-01).
  const ownerTz = validTimeZone(row.timezone) || DEFAULT_TZ;
  return cycleViewForPartner(await cycleState(env, ownerId, ownerTz), share);
}

// Экспорт владелицы: полный журнал без обрезки истории (в отличие от /api/cycle/state).
// Этап 6/P2: измерения (BBT/ЛГ), препараты и факт приёма — полным составом,
// чтобы JSON-восстановление и отчёт видели все наблюдения.
function cycleExportPayload({ profile, share, periods, logs, meds, med_logs, measurements, context }, exportedAt) {
  return {
    format: "duoplan-cycle",
    version: 1,
    exported_at: exportedAt,
    profile: {
      avg_cycle_length: profile.avg_cycle_length,
      avg_period_length: profile.avg_period_length,
      cycle_length_known: !!profile.cycle_length_known,
      share_enabled: !!share.enabled,
      share_level: share.level,
      share_categories: cycleShareCategories(share.categories),
      share_confirmed: !!share.confirmed
    },
    periods: periods.map(p => ({ start_date: p.start_date, end_date: p.end_date || null, end_unknown: !!p.end_unknown })),
    logs: logs.map(l => ({ date: l.date, flow: l.flow || null, clots: !!l.clots, energy: l.energy || null, mood: l.mood || null, symptoms: l.symptoms || [], symptoms_clear: !!l.symptoms_clear, note: l.note || "", sex: l.sex || null, sex_count: l.sex_count || 0, leakage: l.leakage || null, pain_score: l.pain_score ?? null, pain_locations: l.pain_locations || [], life_impact: l.life_impact || null, mucus: l.mucus || null, sleep_hours: l.sleep_hours ?? null, sleep_quality: l.sleep_quality || null, stress: l.stress || null, sick: !!l.sick, travel: !!l.travel, weight_kg: l.weight_kg ?? null, bleeding_details: l.bleeding_details || null })),
    meds: (meds || []).map(m => ({ id: m.id, name: m.name, category: m.category || null, dosage: m.dosage || null, form: m.form || null, schedule: m.schedule || null, start_date: m.start_date, end_date: m.end_date || null, status: m.status, note: m.note || "" })),
    med_logs: (med_logs || []).map(l => ({ med_id: l.med_id, date: l.date, time: l.time || null, status: l.status, dose_taken: l.dose_taken || null, note: l.note || "" })),
    measurements: (measurements || []).map(m => ({ id: m.id, date: m.date, time: m.time || null, kind: m.kind, value: m.value ?? null, unit: m.unit || null, result: m.result || null, note: m.note || "" })),
    context: cycleProfileContext(context)
  };
}

// Разбор пакета периодов для импорта (previous_periods в onboard и
// POST /api/cycle/periods). Каждый элемент: {start, end?, end_unknown?}.
// У прошлых записей конец либо известен (end), либо честно «не помним»
// (end_unknown=1) — открытый период (end=null, end_unknown=0) здесь
// допустим только при allowOpen (текущая менструация в onboard).
// Возвращает { items } в исходном порядке или { error }.
function cyclePeriodItemsPlan(items, today, opts) {
  const allowOpen = opts && opts.allowOpen === true;
  const max = opts && opts.max ? opts.max : 24;
  if (!Array.isArray(items) || items.length > max) return { error: "INVALID_PERIODS" };
  const out = [];
  const seen = new Set();
  for (const raw of items) {
    const start = typeof raw?.start === "string" ? raw.start : "";
    const end = raw?.end ? String(raw.end) : null;
    // end_unknown приходит и как true (API), и как 1 (внутренняя
    // нормализация: повторная валидация уже разобранных элементов).
    const unknown = raw?.end_unknown === true || raw?.end_unknown === 1;
    if (!cycleValidDate(start) || start > today) return { error: "INVALID_DATE" };
    if (seen.has(start)) return { error: "PERIOD_DUPLICATE" };
    seen.add(start);
    if (end) {
      if (unknown || !cycleValidDate(end) || end < start || end > today) return { error: "INVALID_DATE" };
      const len = cycleDayNum(end) - cycleDayNum(start) + 1;
      if (len < 1 || len > CYCLE_PERIOD_MAX_DAYS) return { error: "INVALID_PERIOD" };
      out.push({ start, end, end_unknown: 0 });
    } else if (unknown) {
      out.push({ start, end: null, end_unknown: 1 });
    } else if (allowOpen) {
      out.push({ start, end: null, end_unknown: 0 });
    } else {
      return { error: "INVALID_PERIOD" };
    }
  }
  const overlap = cyclePeriodsOverlapError(out);
  if (overlap) return { error: overlap };
  return { items: out };
}

// Проверка пересечений и «второго открытого» по смешанному списку
// {start,end,end_unknown}: существующие записи + новые. «Конец не помним»
// считается закончившимся за день до следующего старта — менструация не
// может длиться до следующего цикла, выдуманной даты это не создаёт.
function cyclePeriodsOverlapError(list) {
  const sorted = [...list].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  for (let i = 0; i + 1 < sorted.length; i++) {
    const p = sorted[i];
    const n = sorted[i + 1];
    const effEnd = p.end || (p.end_unknown ? cycleDateStr(cycleDayNum(n.start) - 1) : "9999-12-31");
    if (n.start <= effEnd) return "PERIOD_OVERLAP";
  }
  return null;
}

// Проверка ответов мастера настройки Фло. Возвращает план записи или { error }.
// Дату окончания последней менструации план не выдумывает из обычной
// продолжительности (periodLen — только для профиля и прогноза): период
// остаётся незакрытым, владелица завершает его фактически (аудит 3.1.C).
// previous_periods — необязательная история прошлых циклов: реальные даты,
// без синтетики; интервалы из них сразу дают based_on="history".
function cycleOnboardPlan(body, today) {
  const start = typeof body.last_start === "string" ? body.last_start : "";
  if (!cycleValidDate(start) || start > today) return { error: "INVALID_DATE" };
  const periodLen = body.period_length === undefined || body.period_length === null ? 5 : Number(body.period_length);
  if (!Number.isInteger(periodLen) || periodLen < 2 || periodLen > 10) return { error: "INVALID_CYCLE" };
  let cycle = null;
  if (body.cycle_length !== undefined && body.cycle_length !== null && body.cycle_length !== "") {
    cycle = Number(body.cycle_length);
    if (!Number.isInteger(cycle) || cycle < 20 || cycle > 45) return { error: "INVALID_CYCLE" };
  }
  const shareLevel = body.share_level === undefined ? "phases" : String(body.share_level);
  if (!CYCLE_LEVELS.includes(shareLevel)) return { error: "INVALID_SHARE" };
  // Категории шеринга (новая модель): булевы флаги, только известные ключи.
  // Включение хотя бы одной категории вместе с шерингом считается
  // подтверждением состава — иначе согласие было бы пустым жестом.
  let shareCategories = null;
  if (body.share_categories !== undefined) {
    if (!body.share_categories || typeof body.share_categories !== "object" || Array.isArray(body.share_categories)) {
      return { error: "INVALID_SHARE" };
    }
    shareCategories = {};
    for (const key of CYCLE_SHARE_CATEGORIES) {
      const v = body.share_categories[key];
      if (v === undefined || v === false) continue;
      if (v !== true) return { error: "INVALID_SHARE" };
      shareCategories[key] = 1;
    }
  }
  // Прошлые периоды: без открытых записей, максимум 12, без дублей и
  // пересечений — в том числе с датой последней менструации.
  const previousRaw = body.previous_periods ?? [];
  if (!Array.isArray(previousRaw) || previousRaw.length > 12) return { error: "INVALID_PERIODS" };
  const prevPlan = cyclePeriodItemsPlan(previousRaw, today, { max: 12 });
  if (prevPlan.error) return prevPlan;
  const allPlan = cyclePeriodItemsPlan([...prevPlan.items, { start, end: null }], today, { allowOpen: true });
  if (allPlan.error) return allPlan;
  return {
    start,
    end: null,
    previous: allPlan.items.slice(0, -1),
    periodLen,
    cycle: cycle ?? 28,
    cycleKnown: cycle !== null,
    shareEnabled: body.share_enabled === true,
    shareLevel,
    shareCategories,
    // Состав подтверждается только вместе с включённым шерингом: без
    // включения категории сохраняются как намерение, передача не начинается.
    shareConfirmed: body.share_enabled === true && shareCategories !== null && Object.keys(shareCategories).length > 0
  };
}

// Напоминания владелице (только её личный чат). Тексты нейтральные, без подробностей цикла.
// prefs: виды включены/выключены (по умолчанию все) и за сколько дней предупреждать.
// Овуляция и фертильное окно не анонсируются, когда качество данных
// недостаточное (прогноз по дефолтным 28 дням) или история устарела:
// уверенное уведомление по календарной оценке вводило бы в заблуждение
// (переработка 4.2). Напоминание о месячных остаётся: это основа функции,
// и текст всегда можно уточнить в календаре.
function cycleReminderKinds(f, prefs = {}) {
  if (!f || f.empty) return [];
  const on = key => prefs[key] !== false;
  const periodDays = prefs.period_days ?? 2;
  const delayDays = prefs.delay_days ?? 3;
  const out = [];
  if (on("period") && f.phase !== "menstruation" && f.phase !== "delay" && f.next_period_in === periodDays) {
    out.push({ kind: "cycle_period", text: periodDays === 1 ? "Завтра ожидаются месячные" : `Через ${periodDays} дн. ожидаются месячные` });
  }
  // Fail-safe: отсутствие quality/based_on (некалендарный прогноз или
  // сторонний код) трактуется как недостаточные данные, не как достаточные.
  const ovulationTrustworthy = f.quality !== undefined
    && f.quality !== "insufficient"
    && f.data_stale !== true
    && f.based_on !== undefined
    && f.based_on !== "default";
  if (on("ovulation") && f.ovulation_in === 0 && ovulationTrustworthy) {
    out.push({ kind: "cycle_ovulation", text: "Сегодня вероятный день овуляции — календарная оценка, не подтверждение" });
  }
  if (on("fertile") && f.ovulation_in === 5 && ovulationTrustworthy) {
    out.push({ kind: "cycle_fertile", text: "Начинается календарное фертильное окно — приблизительная оценка" });
  }
  if (on("delay") && f.phase === "delay" && f.delay_days === delayDays) out.push({ kind: "cycle_delay", text: "Возможна задержка, загляни в календарь Фло" });
  return out;
}

// Статистика за выбранный период (3/6/12 месяцев): длины циклов и показатели
// по фазам. Этап 5/P1: фазовая разметка привязана к каждому конкретному
// циклу — длина цикла берётся из интервала до следующего старта (для
// последнего, ещё не завершённого, — оценка и пометка estimated), а не из
// общей средней. Календарная фаза — расчётная, не подтверждённая
// физиологическая: овуляция всегда estimated, пока нет наблюдений (P2).
// Все интервалы сохраняются: нестандартные (вне 15–60) попадают в
// unusual_intervals и не участвуют в среднем — это правило качества
// данных, а не медицинский порог.
// Переработка 10: у каждого показателя свой знаменатель (дни, где он вообще
// отмечался), числитель и знаменатель возвращаются явно; «не заполнено» не
// смешивается с «явно ничего нет» (symptoms_clear); ПМС-паттерны агрегируются
// по циклам, а не по дням; opts.from ограничивает диапазон выбранным
// периодом — данные старше границы (догруженные для пересекающих циклов) в
// статистику не попадают.
function cycleStats(periods, logs, today, defaults, opts = {}) {
  const todayNum = cycleDayNum(today);
  const fromNum = opts.from && cycleValidDate(opts.from) ? cycleDayNum(opts.from) : todayNum - 365;
  const cutoff = cycleDateStr(fromNum);
  const info = cycleIntervals(periods);
  const starts = info.starts;
  const byStart = new Map(periods.map(p => [cycleDayNum(p.start_date), p]));
  // Диапазоны фактических периодов для привязки записей к «дню N
  // месячных»: открытый период — до сегодня, «конец не помним»
  // (end_unknown) выдуманный конец не подставляет.
  const periodRanges = periods
    .map(p => {
      const s = cycleDayNum(p.start_date);
      // «Конец не помним»: известен только день начала — записи после
      // него нельзя отнести к смещению, поэтому диапазон = один день.
      const e = p.end_date ? cycleDayNum(p.end_date) : (p.end_unknown ? s : todayNum);
      return e >= s ? { s, e } : null;
    })
    .filter(Boolean);
  const cycles = [];
  for (let i = 0; i + 1 < starts.length; i++) {
    const len = starts[i + 1] - starts[i];
    // Цикл принадлежит выбранному периоду, если его старт внутри периода:
    // пересекающий границу цикл (старт до from) не дробит статистику.
    if (len >= CYCLE_INTERVAL_MIN && len <= CYCLE_INTERVAL_MAX && starts[i] >= fromNum) {
      cycles.push({ start: cycleDateStr(starts[i]), length: len, estimated: false });
    }
  }
  // Текущий (ещё не завершённый) цикл — отдельным полем: его длина оценочная
  // (по пригодным интервалам или профилю), в список завершённых циклов и
  // среднее он не входит.
  let currentCycle = null;
  if (starts.length && starts[starts.length - 1] >= fromNum) {
    const lastStart = starts[starts.length - 1];
    const isComplete = cycles.some(c => c.start === cycleDateStr(lastStart));
    if (!isComplete) {
      currentCycle = {
        start: cycleDateStr(lastStart),
        length: info.usable.length >= 2 ? info.mean : defaults.avg_cycle_length,
        estimated: true,
        partial: true
      };
    }
  }
  const avgCycle = cycles.length
    ? Math.round(cycles.reduce((a, c) => a + c.length, 0) / cycles.length)
    : defaults.avg_cycle_length;
  // Длительности месячных: по фактическим закрытым периодам. Необычно
  // длинные (> CYCLE_PERIOD_MAX_DAYS) сохраняются и показываются отдельно —
  // молча отбрасывать их нельзя (переработка 7).
  const periodDaysAll = periods
    .filter(p => p.end_date && cycleDayNum(p.start_date) >= fromNum)
    .map(p => ({ start: p.start_date, len: cycleDayNum(p.end_date) - cycleDayNum(p.start_date) + 1 }))
    .sort((a, b) => (a.start < b.start ? -1 : 1));
  const periodDays = periodDaysAll.filter(p => p.len >= 1 && p.len <= CYCLE_PERIOD_MAX_DAYS).map(p => p.len);
  const longPeriods = periodDaysAll.filter(p => p.len > CYCLE_PERIOD_MAX_DAYS);
  const avgPeriod = periodDays.length
    ? Math.round(periodDays.reduce((a, b) => a + b, 0) / periodDays.length)
    : defaults.avg_period_length;
  // Цикл дня: ближайший старт ≤ дня; его длина — интервал до следующего
  // старта либо оценка для текущего. Фазы считаются внутри [start, start+len+3).
  const cycleInfoOf = (num) => {
    let idx = -1;
    for (let i = 0; i < starts.length; i++) {
      if (starts[i] <= num) idx = i;
      else break;
    }
    if (idx < 0) return null;
    const s = starts[idx];
    const period = byStart.get(s);
    const periodLen = period?.end_date
      ? cycleDayNum(period.end_date) - s + 1
      : avgPeriod;
    const cycleLen = idx + 1 < starts.length ? starts[idx + 1] - s
      : (info.usable.length >= 2 ? info.mean : defaults.avg_cycle_length);
    return { start: s, cycleLen, periodLen, d: num - s, estimated: idx + 1 >= starts.length };
  };
  const phaseOf = (num) => {
    const c = cycleInfoOf(num);
    if (!c) return null;
    const { cycleLen, periodLen, d } = c;
    if (d >= cycleLen + 3) return null;
    if (d < periodLen) return "menstruation";
    const ov = cycleLen - 14;
    if (d === ov) return "ovulation";
    if (d >= ov - 5 && d <= ov + 1) return "fertile";
    return d < ov ? "follicular" : "luteal";
  };
  const phases = {};
  const newBucket = () => ({
    days: 0,
    // Симптомы: знаменатель — дни, где дневник по симптомам заполнен
    // (отмечен хотя бы один симптом ИЛИ явное «симптомов не было»).
    symptom_days: 0, clear_days: 0, symptoms: {},
    mood_days: 0, moods: {},
    energy_days: 0, energy: {},
    pain_sum: 0, pain_count: 0,
    sleep_days: 0, sleep: {}, sleep_hours_sum: 0, sleep_hours_count: 0,
    stress_days: 0, stress: {},
    flow_days: 0, flows: {}, clot_days: 0,
    mucus_days: 0, life_impact: {}
  });
  // ПМС-паттерны: агрегация по циклам (переработка 10.2). Для каждого
  // симптома собираем циклы, в которых предменструальное окно заполнено
  // дневником, и циклы, где симптом в этом окне отмечался.
  const pmsCycles = new Map(); // code -> Map(cycleStart -> {leads: Set, present: bool})
  // Дневные паттерны по всему циклу (улучшения 4.3): тот же день цикла в
  // разных циклах — кандидат в персональную закономерность. Отдельно от
  // ПМС-окна: собираем смещения дня внутри цикла для каждого симптома.
  const dayPatternCycles = new Map(); // code -> Map(cycleStart -> Set(dayOffset))
  const coveredCycles = new Set();    // циклы с заполненным дневником симптомов
  let loggedDays = 0;
  for (const log of logs) {
    if (log.date < cutoff) continue;
    const num = cycleDayNum(log.date);
    const phase = phaseOf(num);
    if (!phase) continue;
    loggedDays += 1;
    // Симптомы (физические), настроение и энергия считаются раздельно —
    // аналитика настроения ведётся отдельно от физической симптоматики.
    const bucket = phases[phase] || (phases[phase] = newBucket());
    bucket.days += 1;
    const hasSymptomInfo = (log.symptoms || []).length > 0 || log.symptoms_clear === true;
    if (hasSymptomInfo) {
      bucket.symptom_days += 1;
      if (log.symptoms_clear) bucket.clear_days += 1;
    }
    for (const code of log.symptoms || []) bucket.symptoms[code] = (bucket.symptoms[code] || 0) + 1;
    if (log.mood) { bucket.mood_days += 1; bucket.moods[log.mood] = (bucket.moods[log.mood] || 0) + 1; }
    if (log.energy) { bucket.energy_days += 1; bucket.energy[log.energy] = (bucket.energy[log.energy] || 0) + 1; }
    if (log.sleep_quality) { bucket.sleep_days += 1; bucket.sleep[log.sleep_quality] = (bucket.sleep[log.sleep_quality] || 0) + 1; }
    if (log.sleep_hours !== null && log.sleep_hours !== undefined) {
      bucket.sleep_hours_sum += Number(log.sleep_hours);
      bucket.sleep_hours_count += 1;
    }
    if (log.stress) { bucket.stress_days += 1; bucket.stress[log.stress] = (bucket.stress[log.stress] || 0) + 1; }
    if (log.flow) { bucket.flow_days += 1; bucket.flows[log.flow] = (bucket.flows[log.flow] || 0) + 1; }
    if (log.clots) bucket.clot_days += 1;
    if (log.mucus) bucket.mucus_days += 1;
    if (log.life_impact) bucket.life_impact[log.life_impact] = (bucket.life_impact[log.life_impact] || 0) + 1;
    if (log.pain_score !== null && log.pain_score !== undefined) {
      bucket.pain_sum += log.pain_score;
      bucket.pain_count += 1;
    }
    const c = cycleInfoOf(num);
    if (c && !c.estimated) {
      if (hasSymptomInfo) coveredCycles.add(c.start);
      const lead = c.cycleLen - c.d; // дней до следующего старта (1..cycleLen)
      // Предменструальное окно: последняя неделя перед следующим стартом.
      if (lead >= 1 && lead <= 7 && hasSymptomInfo) {
        for (const code of log.symptoms || []) {
          const perCycle = pmsCycles.get(code) || new Map();
          const slot = perCycle.get(c.start) || { leads: new Set(), present: false };
          slot.leads.add(lead);
          slot.present = true;
          perCycle.set(c.start, slot);
          pmsCycles.set(code, perCycle);
        }
      }
      // Смещение дня внутри цикла для дневных паттернов (весь цикл,
      // не только предменструальная неделя).
      if (hasSymptomInfo) {
        for (const code of log.symptoms || []) {
          const perCycle = dayPatternCycles.get(code) || new Map();
          const days = perCycle.get(c.start) || new Set();
          days.add(c.d);
          perCycle.set(c.start, days);
          dayPatternCycles.set(code, perCycle);
        }
      }
    }
  }
  // Паттерн — повторяемость между циклами, не сумма дневных отметок:
  // многодневная отметка одного цикла не увеличивает «повторения».
  // Минимальная база — 2 цикла с заполненным окном; уверенный вывод —
  // от 3 циклов (продуктовое правило, не клиническая норма).
  const pms = [];
  for (const [code, perCycle] of pmsCycles) {
    const cyclesWithData = [...perCycle.values()].filter(s => s.present).length;
    const cyclesCovered = perCycle.size;
    if (cyclesCovered < 2 || cyclesWithData < 2) continue;
    const leads = [...perCycle.values()].flatMap(s => [...s.leads]).sort((a, b) => a - b);
    const medianLead = leads.length % 2 ? leads[(leads.length - 1) / 2] : Math.round((leads[leads.length / 2 - 1] + leads[leads.length / 2]) / 2);
    pms.push({
      code,
      cycles_with_data: cyclesCovered,
      cycles_with_symptom: cyclesWithData,
      avg_lead_days: medianLead,
      days: [...perCycle.values()].reduce((n, s) => n + s.leads.size, 0),
      confidence: cyclesCovered >= 3 && cyclesWithData >= 2 ? "good" : "low"
    });
  }
  pms.sort((a, b) => b.cycles_with_symptom - a.cycles_with_symptom || a.avg_lead_days - b.avg_lead_days);
  pms.length = Math.min(pms.length, 8);
  // Дневные паттерны (улучшения 4.3): симптом, повторяющийся в одном и том
  // же смещении дня цикла (±1 день) минимум в двух циклах с заполненным
  // дневником. Медианное смещение — representative day; циклы вне ±1 —
  // не подтверждают паттерн и не считаются. «Не заполнено» ≠ «нет
  // симптомов»: знаменатель — циклы с записями дневника симптомов.
  const dayPatterns = [];
  for (const [code, perCycle] of dayPatternCycles) {
    const cyclesCovered = coveredCycles.size;
    if (cyclesCovered < 2 || perCycle.size < 2) continue;
    const offsets = [...perCycle.values()].flatMap(s => [...s]).sort((a, b) => a - b);
    const med = offsets.length % 2
      ? offsets[(offsets.length - 1) / 2]
      : Math.round((offsets[offsets.length / 2 - 1] + offsets[offsets.length / 2]) / 2);
    const recurrent = [...perCycle.values()]
      .filter(days => [...days].some(d => Math.abs(d - med) <= 1)).length;
    if (recurrent < 2) continue;
    dayPatterns.push({
      code,
      day_offset: med + 1, // 1-based «день цикла» для показа
      cycles_with_data: cyclesCovered,
      cycles_with_symptom: recurrent,
      days: offsets.length,
      confidence: cyclesCovered >= 3 && recurrent >= 2 ? "good" : "low"
    });
  }
  dayPatterns.sort((a, b) => b.cycles_with_symptom - a.cycles_with_symptom || a.day_offset - b.day_offset);
  dayPatterns.length = Math.min(dayPatterns.length, 8);
  // Интенсивность кровотечения по дням месячных (улучшения 4.2):
  // смещение дня внутри фактического периода → распределение уровней.
  // Знаменатель — только дни с отмеченным уровнем: «нет записи» не
  // считается «нет кровотечения», «мажь» не приравнивается к началу
  // месячных. Показ — от двух периодов с записями уровня.
  const flowByDay = new Map(); // dayOffset -> {уровни, periods:Set}
  const flowPeriodLastDay = new Map(); // startNum -> последний день со flow
  for (const log of logs) {
    if (log.date < cutoff || !CYCLE_FLOWS.includes(log.flow)) continue;
    const num = cycleDayNum(log.date);
    const range = periodRanges.find(r => num >= r.s && num <= r.e);
    if (!range) continue;
    const off = num - range.s + 1;
    const slot = flowByDay.get(off) || { spotting: 0, light: 0, medium: 0, heavy: 0, periods: new Set() };
    slot[log.flow] += 1;
    slot.periods.add(range.s);
    flowByDay.set(off, slot);
    if ((flowPeriodLastDay.get(range.s) || 0) < off) flowPeriodLastDay.set(range.s, off);
  }
  const flowProfileDays = [...flowByDay.entries()]
    .map(([day, s]) => {
      const counts = { spotting: s.spotting, light: s.light, medium: s.medium, heavy: s.heavy };
      const total = s.spotting + s.light + s.medium + s.heavy;
      const max = Math.max(s.spotting, s.light, s.medium, s.heavy);
      const dominant = ["heavy", "medium", "light", "spotting"].find(k => counts[k] === max);
      return { day, ...counts, total, dominant, periods: s.periods.size };
    })
    .filter(d => d.total >= 2)
    .sort((a, b) => a.day - b.day)
    .slice(0, 14);
  const flowProfile = flowPeriodLastDay.size >= 2 ? {
    periods: flowPeriodLastDay.size,
    typical_days: cycleMedianInt([...flowPeriodLastDay.values()]),
    days: flowProfileDays
  } : null;
  for (const bucket of Object.values(phases)) {
    bucket.avg_pain = bucket.pain_count ? Math.round((bucket.pain_sum / bucket.pain_count) * 10) / 10 : null;
    bucket.avg_sleep_hours = bucket.sleep_hours_count ? Math.round((bucket.sleep_hours_sum / bucket.sleep_hours_count) * 10) / 10 : null;
    delete bucket.pain_sum;
    delete bucket.pain_count;
    delete bucket.sleep_hours_sum;
    delete bucket.sleep_hours_count;
  }
  const realCycles = cycles.filter(c => !c.estimated);
  const cycleLengths = realCycles.map(c => c.length);
  // Покрытие дневника: сколько календарных дней периода заполнено хотя бы
  // одной записью. «Не заполнено» ≠ «симптомов не было».
  const coveredDays = new Set(logs.filter(l => l.date >= cutoff).map(l => l.date));
  const rangeDays = Math.max(0, todayNum - fromNum + 1);
  return {
    from: cutoff,
    to: today,
    cycles,
    current_cycle: currentCycle,
    avg_cycle_length: avgCycle,
    avg_period_length: avgPeriod,
    median_cycle_length: cycleLengths.length
      ? (() => { const s = [...cycleLengths].sort((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) / 2] : Math.round((s[s.length / 2 - 1] + s[s.length / 2]) / 2); })()
      : null,
    min_cycle_length: cycleLengths.length ? Math.min(...cycleLengths) : null,
    max_cycle_length: cycleLengths.length ? Math.max(...cycleLengths) : null,
    spread: cycleLengths.length >= 2 ? Math.max(...cycleLengths) - Math.min(...cycleLengths) : null,
    unusual_intervals: info.unusual.map(iv => ({ start: iv.start, end: iv.end, length: iv.length })),
    // Медиана рядом со средним: при сильном разбросе медиана показывает
    // типичную длительность без влияния единичных необычных записей.
    period_lengths: periodDays.length ? {
      avg: avgPeriod,
      median: cycleMedianInt(periodDays),
      min: Math.min(...periodDays), max: Math.max(...periodDays), count: periodDays.length
    } : null,
    long_periods: longPeriods.map(p => ({ start: p.start, length: p.len })),
    usable_cycles: info.usable.length,
    logged_days: loggedDays,
    coverage: { from: cutoff, to: today, days_total: rangeDays, diary_days: coveredDays.size },
    phases,
    pms_patterns: pms,
    day_patterns: dayPatterns,
    flow_profile: flowProfile,
    phase_source: "estimated"
  };
}

// Расширенная аналитика (переработка 10.5): кровотечение, самочувствие,
// репродуктивные наблюдения, образ жизни. Только описательная статистика по
// фактическим записям; причинно-следственные связи не утверждаются.
function cycleInsights(logs, measurements) {
  let heavyDays = 0, clotDays = 0, flowDays = 0;
  const lifeImpact = {};
  const sleep = { good: 0, ok: 0, poor: 0 };
  let sleepHoursSum = 0, sleepHoursCount = 0;
  const stress = {};
  let mucusDays = 0, painCount = 0, painSum = 0;
  const symptomCounts = {};
  let symptomDenominator = 0;
  const bbtDays = new Set(), lhDays = new Set();
  let lhPositiveDays = 0;
  const sickDates = new Set();
  const mucusPeakDates = [];
  for (const l of logs) {
    if (l.flow) { flowDays += 1; if (l.flow === "heavy") heavyDays += 1; }
    if (l.clots) clotDays += 1;
    if (l.life_impact) lifeImpact[l.life_impact] = (lifeImpact[l.life_impact] || 0) + 1;
    if (l.sleep_quality && CYCLE_SLEEP_QUALITY.includes(l.sleep_quality)) sleep[l.sleep_quality] += 1;
    if (l.sleep_hours !== null && l.sleep_hours !== undefined) { sleepHoursSum += Number(l.sleep_hours); sleepHoursCount += 1; }
    if (l.stress) stress[l.stress] = (stress[l.stress] || 0) + 1;
    if (l.mucus) {
      mucusDays += 1;
      // Плодородный тип слизи (тягучая или обильная водянистая) — отдельное
      // наблюдение о приближении овуляции. Показывается как факт дневника,
      // в смещение овуляции не подставляется: у слизи свой статус достоверности (§4).
      if (l.mucus.consistency === "stringy" || (l.mucus.consistency === "watery" && l.mucus.amount === "high")) {
        mucusPeakDates.push(l.date);
      }
    }
    if (l.sick) sickDates.add(l.date);
    if (l.pain_score !== null && l.pain_score !== undefined) { painCount += 1; painSum += l.pain_score; }
    const hasSymptomInfo = (l.symptoms || []).length > 0 || l.symptoms_clear === true;
    if (hasSymptomInfo) {
      symptomDenominator += 1;
      for (const code of l.symptoms || []) symptomCounts[code] = (symptomCounts[code] || 0) + 1;
    }
  }
  for (const m of measurements || []) {
    if (m.kind === "bbt") bbtDays.add(m.date);
    if (m.kind === "lh") {
      lhDays.add(m.date);
      if (m.result === "positive") lhPositiveDays += 1;
    }
  }
  // Пригодные температурные дни: замеры в дни болезни искажают сдвиг,
  // поэтому считаются отдельно от всех (переработка 6).
  const bbtUsableDays = [...bbtDays].filter(d => !sickDates.has(d)).length;
  const topSymptoms = Object.entries(symptomCounts)
    .map(([code, count]) => ({ code, count, denominator: symptomDenominator }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);
  return {
    bleeding: {
      flow_days: flowDays,
      heavy_days: heavyDays,
      clot_days: clotDays
    },
    wellbeing: {
      top_symptoms: topSymptoms,
      symptom_days: symptomDenominator,
      avg_pain: painCount ? Math.round((painSum / painCount) * 10) / 10 : null,
      pain_days: painCount,
      life_impact: lifeImpact
    },
    reproductive: {
      bbt_days: bbtDays.size,
      bbt_days_usable: bbtUsableDays,
      lh_days: lhDays.size,
      lh_positive_days: lhPositiveDays,
      mucus_days: mucusDays,
      mucus_peak_dates: mucusPeakDates.slice(0, 12)
    },
    lifestyle: {
      sleep,
      sleep_hours_avg: sleepHoursCount ? Math.round((sleepHoursSum / sleepHoursCount) * 10) / 10 : null,
      sleep_hours_days: sleepHoursCount,
      stress,
      stress_days: Object.values(stress).reduce((a, b) => a + b, 0)
    }
  };
}

// Строка cycle_logs из SQLite → объект дневника. Легаси-чистка на чтении:
// до этапа 4 эмоции и энергия жили кодами внутри симптомов — в каталоге их
// больше нет, наружу отдаём только известные коды.
function cycleLogFromRow(l) {
  let bleedingDetails = null;
  if (l.bleeding_details) {
    try {
      const raw = JSON.parse(l.bleeding_details);
      if (raw && typeof raw === "object") {
        bleedingDetails = {};
        if (raw.changes_per_day !== undefined && raw.changes_per_day !== null) bleedingDetails.changes_per_day = Number(raw.changes_per_day) || null;
        if (raw.saturation && CYCLE_BLEEDING_SATURATION.includes(raw.saturation)) bleedingDetails.saturation = raw.saturation;
        if (raw.night_change === true) bleedingDetails.night_change = true;
        if (!Object.keys(bleedingDetails).length) bleedingDetails = null;
      }
    } catch { bleedingDetails = null; }
  }
  return {
    date: l.date,
    flow: l.flow || null,
    clots: !!l.clots,
    energy: l.energy || null,
    mood: l.mood || null,
    symptoms: (JSON.parse(l.symptoms || "[]")).filter(code => CYCLE_SYMPTOM_CODES.includes(code)),
    symptoms_clear: !!l.symptoms_clear,
    note: l.note || "",
    sex: l.sex || null,
    sex_count: l.sex === "protected" || l.sex === "unprotected"
      ? (Number.isInteger(Number(l.sex_count)) && Number(l.sex_count) > 0 ? Math.min(Number(l.sex_count), 20) : 1)
      : 0,
    leakage: l.leakage || null,
    pain_score: l.pain_score === null || l.pain_score === undefined ? null : Number(l.pain_score),
    pain_locations: (JSON.parse(l.pain_locations || "[]")).filter(code => CYCLE_PAIN_LOCATIONS.includes(code)),
    life_impact: l.life_impact || null,
    mucus: l.mucus ? JSON.parse(l.mucus) : null,
    sleep_hours: l.sleep_hours === null || l.sleep_hours === undefined ? null : Number(l.sleep_hours),
    sleep_quality: l.sleep_quality || null,
    stress: l.stress || null,
    sick: !!l.sick,
    travel: !!l.travel,
    weight_kg: l.weight_kg === null || l.weight_kg === undefined ? null : Number(l.weight_kg),
    bleeding_details: bleedingDetails
  };
}

async function cycleState(env, tgId, tz) {
  const [periodsRes, profile, logsRes, medsRes, medLogsRes, measRes] = await Promise.all([
    env.DB.prepare("SELECT id,start_date,end_date,end_unknown FROM cycle_periods WHERE tg_id=? ORDER BY start_date DESC, id DESC LIMIT 36").bind(tgId).all(),
    env.DB.prepare("SELECT avg_cycle_length,avg_period_length,cycle_length_known,share_enabled,share_level,share_sex,share_mood,share_sleep,share_bbt,share_confirmed,share_notify,onboarded,notify_enabled,notify_period,notify_ovulation,notify_fertile,notify_delay,notify_period_days,notify_delay_days,notify_diary,context FROM cycle_profiles WHERE tg_id=?").bind(tgId).first(),
    env.DB.prepare("SELECT date,flow,clots,energy,mood,symptoms,symptoms_clear,note,sex,sex_count,leakage,pain_score,pain_locations,life_impact,mucus,sleep_hours,sleep_quality,stress,sick,travel,weight_kg,bleeding_details FROM cycle_logs WHERE tg_id=? ORDER BY date DESC, id DESC LIMIT 400").bind(tgId).all(),
    env.DB.prepare("SELECT id,name,category,dosage,form,schedule,start_date,end_date,status,note FROM cycle_meds WHERE tg_id=? ORDER BY status='completed', start_date DESC, id DESC").bind(tgId).all(),
    env.DB.prepare("SELECT med_id,date,time,status,dose_taken,note FROM cycle_med_logs WHERE tg_id=? ORDER BY date DESC, id DESC LIMIT 600").bind(tgId).all(),
    env.DB.prepare("SELECT id,date,time,kind,value,unit,result,note FROM cycle_measurements WHERE tg_id=? ORDER BY date DESC, id DESC LIMIT 800").bind(tgId).all()
  ]);
  const periods = periodsRes.results || [];
  const logs = (logsRes.results || []).map(cycleLogFromRow);
  const meds = medsRes.results || [];
  const medLogs = medLogsRes.results || [];
  const measurements = measRes.results || [];
  const today = cycleToday(tz);
  const open = periods.find(p => !p.end_date && !Number(p.end_unknown)) || null;
  // Свежесть и покрытие данных (переработка 15): отдельно по категориям.
  // null — данных категории нет вообще; это не ноль и не «устарело».
  const freshness = {
    last_diary_date: logs[0]?.date || null,
    last_period_start: periods[0]?.start_date || null,
    last_measurement_date: measurements[0]?.date || null,
    last_medication_log_date: medLogs[0]?.date || null
  };
  const coverage = {
    periods_loaded: periods.length,
    diary_days: logs.length,
    measurement_days: new Set(measurements.map(m => m.date)).size
  };
  return {
    today,
    periods,
    logs,
    meds,
    med_logs: medLogs,
    measurements,
    open_period_start: open ? open.start_date : null,
    profile: profile || { avg_cycle_length: 28, avg_period_length: 5, cycle_length_known: 0 },
    data_freshness: freshness,
    data_coverage: coverage,
    share: {
      enabled: Number(profile?.share_enabled) === 1,
      // Легаси-уровень сохраняется в БД и экспорте, но состав передаваемых
      // данных отныне определяют категории.
      level: profile?.share_level || "phases",
      categories: cycleShareCategories({ sex: profile?.share_sex, mood: profile?.share_mood, sleep: profile?.share_sleep, bbt: profile?.share_bbt }),
      confirmed: Number(profile?.share_confirmed) === 1,
      notify: Number(profile?.share_notify ?? 1) === 1
    },
    context: cycleProfileContext(profile),
    onboarded: Number(profile?.onboarded) === 1,
    notify: {
      enabled: Number(profile?.notify_enabled) === 1,
      period: Number(profile?.notify_period ?? 1) === 1,
      ovulation: Number(profile?.notify_ovulation ?? 1) === 1,
      fertile: Number(profile?.notify_fertile ?? 1) === 1,
      delay: Number(profile?.notify_delay ?? 1) === 1,
      period_days: Number(profile?.notify_period_days ?? 2),
      delay_days: Number(profile?.notify_delay_days ?? 3),
      diary: Number(profile?.notify_diary ?? 0) === 1
    },
    forecast: cycleForecast(
      periods,
      profile || { avg_cycle_length: 28, avg_period_length: 5 },
      today,
      measurements,
      logs.filter(l => l.sick).map(l => l.date)
    ),
    disclaimer: "Прогноз приблизительный и не заменяет консультацию врача",
    contraception_disclaimer: "Календарные прогнозы не являются надёжным методом предотвращения беременности"
  };
}

// Контекст цикла (переработка 5.1): разбор JSON-колонки в строгий объект
// булевых флагов. Неизвестные ключи игнорируются — старые записи совместимы.
function cycleProfileContext(profile) {
  const src = profile?.context;
  let raw = {};
  if (typeof src === "string" && src) {
    try { raw = JSON.parse(src) || {}; } catch { raw = {}; }
  } else if (src && typeof src === "object") {
    raw = src;
  }
  const out = {};
  for (const key of CYCLE_CONTEXT_KEYS) out[key] = raw[key] === true || raw[key] === 1;
  return out;
}

// ---- Здоровье (вкладка «Дневник → Здоровье»): личный журнал препаратов ----

// Состояние журнала для владельца: препараты + факт приёма (последние 600).
async function healthState(env, tgId, timeZone = null) {
  const LIMIT = 600;
  const [medsRes, logsRes, user] = await Promise.all([
    env.DB.prepare("SELECT id,name,dosage,form,schedule,remind_enabled,remind_time,start_date,end_date,status,note FROM health_meds WHERE tg_id=? ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, start_date DESC, id DESC").bind(tgId).all(),
    env.DB.prepare("SELECT med_id,date,time,status,note FROM health_med_logs WHERE tg_id=? ORDER BY date DESC, id DESC LIMIT ?").bind(tgId, LIMIT + 1).all(),
    timeZone ? Promise.resolve(null) : env.DB.prepare("SELECT timezone FROM users WHERE tg_id=?").bind(tgId).first()
  ]);
  const raw = logsRes.results || [];
  const tz = timeZone || user?.timezone || "UTC";
  return {
    // PD-HEALTH-001: личный день пользователя, а не день зрителя/пары.
    today: localDay(tz),
    logs_truncated: raw.length > LIMIT,
    meds: (medsRes.results || []).map(m => ({ ...m, remind_enabled: Number(m.remind_enabled) === 1 })),
    med_logs: raw.slice(0, LIMIT)
  };
}

// Чистые правила напоминаний (тестируемо без Worker): препарат напоминает о
// себе, когда активен, курс идёт, напоминание включено и локальное время
// достигло remind_time. Дедуп на день — через notification_log в доставке.
function healthReminderKinds(meds, today, nowHM) {
  const out = [];
  for (const m of meds || []) {
    if (m.status !== "active") continue;
    if (m.remind_enabled !== true) continue;
    if (m.start_date && m.start_date > today) continue;
    if (m.end_date && m.end_date < today) continue;
    // remind_time — список времён по числу приёмов схемы; каждое время —
    // отдельное напоминание со своим dedup-ключом (слот ЧЧММ в kind).
    const times = String(m.remind_time || "").split(",").map(t => t.trim()).filter(t => HEALTH_TIME_RE.test(t));
    if (!times.length) continue;
    const meta = [m.dosage, m.schedule].filter(Boolean).join(" · ");
    for (const t of times) {
      if (t > nowHM) continue;
      out.push({
        kind: `health_med_${m.id}_${t.replace(":", "")}`,
        medId: m.id,
        text: `Напоминание о приёме (${t}): ${m.name}${meta ? ` (${meta})` : ""}. Отметьте приём в «Дневник → Здоровье».`
      });
    }
  }
  return out;
}

// Напоминания о приёме препаратов: 15-минутный крон, один тик на пользователя.
// Тексты нейтральные, препарат не выдаётся за рекомендацию — это личный журнал.
async function sendHealthReminders(env) {
  const meds = (await env.DB.prepare(
    `SELECT m.id, m.tg_id, m.name, m.dosage, m.schedule, m.remind_enabled, m.remind_time, m.start_date, m.end_date, u.timezone
     FROM health_meds m JOIN users u ON u.tg_id=m.tg_id
     WHERE m.status='active' AND m.remind_enabled=1`
  ).all()).results || [];
  if (!meds.length) return;
  const byUser = new Map();
  for (const m of meds) {
    const list = byUser.get(m.tg_id) || [];
    list.push(m);
    byUser.set(m.tg_id, list);
  }
  for (const [tgId, userMeds] of byUser) {
    try {
      const tz = validTimeZone(userMeds[0].timezone) || DEFAULT_TZ;
      const today = cycleToday(tz);
      const nowHM = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());
      // SQLite отдаёт BOOLEAN как 0/1: healthReminderKinds ждёт строго true.
      const normalized = userMeds.map(m => ({ ...m, remind_enabled: Number(m.remind_enabled) === 1 }));
      for (const { kind, text, medId } of healthReminderKinds(normalized, today, nowHM)) {
        // direct_action: «Принят»/«Пропущен» отмечают именно дату
        // напоминания (today в поясе пользователя); nonce одноразовый,
        // обе кнопки делят group_id — после первого выбора вторая гаснет.
        await deliverNotification(env, tgId, today, kind, text, {
          mode: "direct_action",
          buttons: [
            // Основное действие — цвет Фло; вторичное подтверждение — серый.
            { text: "Принят", color: "flo_fertile", action: { type: "health_med", refId: Number(medId), actionDate: today, status: "taken" } },
            { text: "Пропущен", color: "neutral", action: { type: "health_med", refId: Number(medId), actionDate: today, status: "skipped" } }
          ]
        });
      }
    } catch (error) {
      console.error("health reminder failed", tgId, error);
    }
  }
}

// ---- Контакты («Дневник → Контакты»): телефонная книга пары ----

// Транзиентные сбои базы (обрыв соединения, «internal error» на стороне
// внешнего сбоя) роняли сохранение контакта общим 500 — при повторном тапе
// обычно проходило. Одна повторная попытка при не-HTTP ошибке: все ветки
// записи контакта атомарны (batch) или компенсируются, поэтому повтор
// не создаёт дублей и не оставляет частичных данных.
// Свой id для атомарной вставки контакта с номерами одним batch
// (CONTACT-TXN-02): last_insert_rowid между операторами batch не используем —
// в SQLite его поведение внутри транзакции не гарантировано. Случайный id в
// пределах 2^40: пространство ~1 трлн, коллизия практически исключена;
// UNIQUE constraint при совпадении откатывает весь batch — сироты нет.
function contactNewId() {
  return 1 + Math.floor(Math.random() * 0x10000000000);
}

async function contactWriteRetry(fn) {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return fn();
  }
}

// Номер приводится к единому виду «+7 ХХХ ХХХ ХХ ХХ»: принимаем 10 цифр;
// 11 цифр с ведущей 7/8 (легаси-ввод «8 915 …», «+7915…») сворачиваем до 10.
// Неполный номер не сохраняется никогда — запрет неполных номеров из ТЗ.
function contactNormalizePhone(raw) {
  let digits = String(raw || "").replace(/\D/g, "");
  if (digits.length === 11 && (digits[0] === "7" || digits[0] === "8")) digits = digits.slice(1);
  if (digits.length !== 10) return null;
  return `+7 ${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6, 8)} ${digits.slice(8, 10)}`;
}

function contactPhonesFromInput(value) {
  const raw = Array.isArray(value) ? value : String(value ?? "").split(",");
  const phones = [];
  const seen = new Set();
  for (const item of raw) {
    const phone = contactNormalizePhone(item);
    if (!phone) throw new HttpError(400, "Проверьте номера телефона", "INVALID_PHONE");
    if (!seen.has(phone)) {
      seen.add(phone);
      phones.push(phone);
    }
  }
  if (!phones.length || phones.length > CONTACT_MAX_PHONES) {
    throw new HttpError(400, `Укажите от 1 до ${CONTACT_MAX_PHONES} номеров`, "INVALID_PHONES");
  }
  return phones;
}

function contactNameKey(value) {
  return clean(value).toLocaleLowerCase();
}

function contactNameConflict(left, right) {
  return contactNameKey(left.name) === contactNameKey(right.name)
    && !clean(left.comment) && !clean(right.comment);
}

// Состояние книги: свои контакты + контакты партнёра (читаются оба списка,
// редактировать можно только свой). Номера группируются под контактом.
async function contactsState(env, tgId) {
  const pair = await membership(env, tgId);
  const mine = [];
  const partner = [];
  if (pair && pair.user_b) {
    const otherId = pair.user_a === tgId ? pair.user_b : pair.user_a;
    const rows = (await env.DB.prepare(
      "SELECT id, owner_id, name, surname, comment FROM contacts WHERE pair_id=? AND owner_id IN (?, ?) ORDER BY name COLLATE NOCASE ASC, surname COLLATE NOCASE ASC, id ASC"
    ).bind(pair.id, tgId, otherId).all()).results || [];
    const ids = rows.map(r => r.id);
    const phones = ids.length
      ? (await env.DB.prepare(
        `SELECT contact_id, phone FROM contact_phones WHERE contact_id IN (${ids.map(() => "?").join(",")}) ORDER BY sort ASC, id ASC`
      ).bind(...ids).all()).results || []
      : [];
    const byContact = new Map();
    for (const p of phones) {
      const arr = byContact.get(p.contact_id) || [];
      arr.push(p.phone);
      byContact.set(p.contact_id, arr);
    }
    for (const r of rows) {
      const entry = {
        id: r.id, owner_id: r.owner_id, name: r.name,
        surname: r.surname || "", comment: r.comment || "",
        phones: byContact.get(r.id) || []
      };
      (Number(r.owner_id) === Number(tgId) ? mine : partner).push(entry);
    }
  }
  return { mine, partner };
}

// Список личных заметок автора: свежие сверху (updated_at DESC). Запрос
// всегда по tg_id сессии — заметки не привязаны к паре и не видны партнёру.
async function notesState(env, tgId) {
  const rows = (await env.DB.prepare(
    "SELECT id, title, body, comment, url, created_at, updated_at FROM notes WHERE tg_id=? ORDER BY updated_at DESC, id DESC"
  ).bind(tgId).all()).results || [];
  return {
    notes: rows.map(r => ({
      id: r.id, title: r.title, body: r.body || "", comment: r.comment || "", url: r.url || "",
      created_at: r.created_at, updated_at: r.updated_at
    }))
  };
}

async function ensureSchema(env) {
  // Версия, записанная до этой инициализации: нужна, чтобы не повторять
  // одноразовый бэкфилл категорий шеринга на базах, где он уже применялся.
  let previousSchemaVersion = null;
  try {
    const meta = await env.DB.prepare("SELECT value FROM app_meta WHERE key='schema_version'").first();
    previousSchemaVersion = meta?.value ? String(meta.value) : null;
    if (meta?.value === DB_SCHEMA_VERSION) {
      // Версия в app_meta может опережать реальную схему: если деплой или
      // миграция прервались, early return оставит базу без колонок и /api/state
      // упадёт (репорт 2026-11-20). Перед возвратом проверяем критические
      // колонки, которые читают state() и архивные запросы.
      try {
        const required = [
          ["wishes", "is_private"],
          ["wishes", "shared_at"],
          ["wishes", "photo_id"],
          ["photos", "operation_id"],
          ["dates", "is_private"],
          ["dates", "show_years"],
          ["tasks", "is_private"],
          ["trips", "saving_id"]
        ];
        let schemaComplete = true;
        for (const [table, column] of required) {
          const info = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
          if (!info.results?.some(row => row.name === column)) {
            schemaComplete = false;
            break;
          }
        }
        if (schemaComplete) {
          for (const table of ["photos", "photo_data_chunks", "photo_uploads", "photo_upload_chunks"]) {
            const info = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
            if (!info.results?.length) { schemaComplete = false; break; }
          }
        }
        if (schemaComplete) {
          try {
            for (const role of ["a", "b"]) {
              const column = role === "a" ? "user_a" : "user_b";
              await env.DB.prepare(`INSERT OR IGNORE INTO pair_members(tg_id,pair_id,role,joined_at)
                SELECT ${column},id,'${role}',created_at FROM pairs WHERE ${column}!=0 AND EXISTS(SELECT 1 FROM users WHERE tg_id=pairs.${column})`).run();
            }
          } catch (repairError) {
            console.error("pair_members repair failed", repairError);
          }
          return;
        }
        console.error("DuoPlan schema version mismatch: rebuilding idempotent schema", {
          recorded: meta.value, expected: DB_SCHEMA_VERSION
        });
      } catch (checkError) {
        console.error("DuoPlan schema check failed: running full ensureSchema", checkError);
      }
    }
  } catch {
    // Таблицы app_meta ещё нет — продолжаем полную инициализацию
  }

  const statements = [
    `CREATE TABLE IF NOT EXISTS pairs (id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT NOT NULL UNIQUE,name1 TEXT NOT NULL,name2 TEXT NOT NULL DEFAULT '',user_a INTEGER NOT NULL,user_b INTEGER NOT NULL DEFAULT 0,started_at TEXT NOT NULL,together_pts INTEGER NOT NULL DEFAULT 0,timezone TEXT NOT NULL DEFAULT 'Europe/Moscow',awaiting_return INTEGER NOT NULL DEFAULT 0,last_partner INTEGER NOT NULL DEFAULT 0,place_pick_id INTEGER,movie_pick_id INTEGER,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)`,
    // Коды удалённых пространств (последний участник вышел): вход по такому
    // коду отвечает «пространство закрыто», а не «код не найден».
    `CREATE TABLE IF NOT EXISTS closed_codes (code TEXT PRIMARY KEY,closed_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS users (tg_id INTEGER PRIMARY KEY,username TEXT,display_name TEXT NOT NULL DEFAULT '',role TEXT NOT NULL DEFAULT 'a',pair_id INTEGER REFERENCES pairs(id) ON DELETE SET NULL,points INTEGER NOT NULL DEFAULT 0,streak INTEGER NOT NULL DEFAULT 0,last_activity TEXT,best_streak INTEGER NOT NULL DEFAULT 0,timezone TEXT NOT NULL DEFAULT 'Europe/Moscow',gender TEXT,digest_time TEXT,digest_enabled INTEGER NOT NULL DEFAULT 1,dates_digest_time TEXT,dates_digest_enabled INTEGER NOT NULL DEFAULT 1,weekly_digest_enabled INTEGER NOT NULL DEFAULT 0,weekly_digest_time TEXT,weekly_digest_day TEXT NOT NULL DEFAULT 'sun',accent_color TEXT,photo_url TEXT,show_avatar INTEGER NOT NULL DEFAULT 1,partner_custom_name TEXT,custom_name TEXT,show_cycle_calendar INTEGER,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS pair_members (tg_id INTEGER PRIMARY KEY,pair_id INTEGER NOT NULL REFERENCES pairs(id) ON DELETE CASCADE,role TEXT NOT NULL DEFAULT 'a',joined_at INTEGER NOT NULL)`,
    // Снимки статистики «Ваша история» по парам (migrations/0030).
    `CREATE TABLE IF NOT EXISTS member_stats (pair_id INTEGER NOT NULL REFERENCES pairs(id) ON DELETE CASCADE,tg_id INTEGER NOT NULL,points INTEGER NOT NULL DEFAULT 0,streak INTEGER NOT NULL DEFAULT 0,best_streak INTEGER NOT NULL DEFAULT 0,last_activity TEXT,updated_at INTEGER NOT NULL,PRIMARY KEY (pair_id,tg_id))`,
    `CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY AUTOINCREMENT,pair_id INTEGER NOT NULL REFERENCES pairs(id) ON DELETE CASCADE,title TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'open',day TEXT,time TEXT,monthly INTEGER NOT NULL DEFAULT 0,yearly INTEGER NOT NULL DEFAULT 0,is_private INTEGER NOT NULL DEFAULT 0,created_by INTEGER NOT NULL,created_at INTEGER NOT NULL,completed_by INTEGER,completed_at INTEGER)`,
    `CREATE TABLE IF NOT EXISTS dates (id INTEGER PRIMARY KEY AUTOINCREMENT,pair_id INTEGER NOT NULL REFERENCES pairs(id) ON DELETE CASCADE,title TEXT NOT NULL,day TEXT NOT NULL,time TEXT,recurs INTEGER NOT NULL DEFAULT 1,monthly INTEGER NOT NULL DEFAULT 0,is_private INTEGER NOT NULL DEFAULT 0,created_by INTEGER NOT NULL DEFAULT 0,kind TEXT NOT NULL DEFAULT 'date',show_years INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS memories (id INTEGER PRIMARY KEY AUTOINCREMENT,pair_id INTEGER NOT NULL REFERENCES pairs(id) ON DELETE CASCADE,author_id INTEGER NOT NULL,title TEXT,body TEXT NOT NULL,photo_id INTEGER,day TEXT NOT NULL,created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS photos (id INTEGER PRIMARY KEY AUTOINCREMENT,pair_id INTEGER NOT NULL,owner_id INTEGER NOT NULL,entity_type TEXT NOT NULL DEFAULT 'memory',entity_id INTEGER NOT NULL,filename TEXT NOT NULL,extension TEXT NOT NULL,mime_type TEXT NOT NULL,size INTEGER NOT NULL,sha256 TEXT NOT NULL,data BLOB NOT NULL,operation_id TEXT,created_at INTEGER NOT NULL)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_photos_operation ON photos(pair_id,operation_id) WHERE operation_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_photos_entity ON photos(entity_type,entity_id)`,
    `CREATE INDEX IF NOT EXISTS idx_photos_pair ON photos(pair_id)`,
    `CREATE TABLE IF NOT EXISTS photo_data_chunks (photo_id INTEGER NOT NULL,chunk_index INTEGER NOT NULL,size INTEGER NOT NULL,data BLOB NOT NULL,PRIMARY KEY (photo_id,chunk_index))`,
    `CREATE TABLE IF NOT EXISTS photo_uploads (id TEXT PRIMARY KEY,owner_id INTEGER NOT NULL,pair_id INTEGER NOT NULL,entity_type TEXT NOT NULL DEFAULT 'memory',entity_id INTEGER NOT NULL,filename TEXT NOT NULL,extension TEXT NOT NULL,mime_type TEXT NOT NULL,size INTEGER NOT NULL,chunk_size INTEGER NOT NULL,total_chunks INTEGER NOT NULL,sha256 TEXT,operation_id TEXT,status TEXT NOT NULL DEFAULT 'pending',result_photo_id INTEGER,result_json TEXT,started_at INTEGER,completed_at INTEGER,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_photo_uploads_expires ON photo_uploads(expires_at)`,
    `CREATE TABLE IF NOT EXISTS photo_upload_chunks (upload_id TEXT NOT NULL,chunk_index INTEGER NOT NULL,size INTEGER NOT NULL,data BLOB NOT NULL,PRIMARY KEY (upload_id,chunk_index))`,
    `CREATE TABLE IF NOT EXISTS memory_attachments (id INTEGER PRIMARY KEY AUTOINCREMENT,pair_id INTEGER NOT NULL,owner_id INTEGER NOT NULL,memory_id INTEGER NOT NULL,kind TEXT NOT NULL,filename TEXT NOT NULL,extension TEXT NOT NULL,mime_type TEXT NOT NULL,size INTEGER NOT NULL,sha256 TEXT NOT NULL,data BLOB NOT NULL,operation_id TEXT,created_at INTEGER NOT NULL)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_attachments_operation ON memory_attachments(pair_id,operation_id) WHERE operation_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_memory_attachments_memory ON memory_attachments(memory_id,id)`,
    `CREATE TABLE IF NOT EXISTS memory_attachment_chunks (attachment_id INTEGER NOT NULL,chunk_index INTEGER NOT NULL,size INTEGER NOT NULL,data BLOB NOT NULL,PRIMARY KEY (attachment_id,chunk_index))`,
    `CREATE TABLE IF NOT EXISTS memory_attachment_uploads (id TEXT PRIMARY KEY,owner_id INTEGER NOT NULL,pair_id INTEGER NOT NULL,memory_id INTEGER NOT NULL,kind TEXT NOT NULL,filename TEXT NOT NULL,extension TEXT NOT NULL,mime_type TEXT NOT NULL,size INTEGER NOT NULL,chunk_size INTEGER NOT NULL,total_chunks INTEGER NOT NULL,sha256 TEXT,operation_id TEXT,status TEXT NOT NULL DEFAULT 'pending',result_attachment_id INTEGER,started_at INTEGER,completed_at INTEGER,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_memory_attachment_uploads_expires ON memory_attachment_uploads(expires_at)`,
    `CREATE TABLE IF NOT EXISTS memory_attachment_upload_chunks (upload_id TEXT NOT NULL,chunk_index INTEGER NOT NULL,size INTEGER NOT NULL,data BLOB NOT NULL,PRIMARY KEY (upload_id,chunk_index))`,
    `CREATE TABLE IF NOT EXISTS tags (id INTEGER PRIMARY KEY AUTOINCREMENT,pair_id INTEGER NOT NULL,label TEXT NOT NULL,label_norm TEXT NOT NULL,created_by INTEGER NOT NULL,created_at INTEGER NOT NULL)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_tags_pair_norm ON tags(pair_id,label_norm)`,
    `CREATE TABLE IF NOT EXISTS task_tags (task_id INTEGER NOT NULL,tag_id INTEGER NOT NULL,pair_id INTEGER NOT NULL,PRIMARY KEY (task_id,tag_id))`,
    `CREATE TABLE IF NOT EXISTS date_tags (date_id INTEGER NOT NULL,tag_id INTEGER NOT NULL,pair_id INTEGER NOT NULL,PRIMARY KEY (date_id,tag_id))`,
    `CREATE TABLE IF NOT EXISTS memory_tags (memory_id INTEGER NOT NULL,tag_id INTEGER NOT NULL,pair_id INTEGER NOT NULL,PRIMARY KEY (memory_id,tag_id))`,
    `CREATE INDEX IF NOT EXISTS idx_task_tags_task ON task_tags(task_id)`,
    `CREATE INDEX IF NOT EXISTS idx_task_tags_tag ON task_tags(tag_id)`,
    `CREATE INDEX IF NOT EXISTS idx_date_tags_date ON date_tags(date_id)`,
    `CREATE INDEX IF NOT EXISTS idx_date_tags_tag ON date_tags(tag_id)`,
    `CREATE INDEX IF NOT EXISTS idx_memory_tags_memory ON memory_tags(memory_id)`,
    `CREATE INDEX IF NOT EXISTS idx_memory_tags_tag ON memory_tags(tag_id)`,
    `CREATE INDEX IF NOT EXISTS idx_memories_pair_day ON memories(pair_id, day, id)`,
    `CREATE INDEX IF NOT EXISTS idx_memory_attachments_owner ON memory_attachments(pair_id, memory_id)`,
    `CREATE TABLE IF NOT EXISTS wishes (id INTEGER PRIMARY KEY AUTOINCREMENT,pair_id INTEGER NOT NULL REFERENCES pairs(id) ON DELETE CASCADE,owner_id INTEGER NOT NULL,body TEXT NOT NULL,done INTEGER NOT NULL DEFAULT 0,done_at INTEGER,created_at INTEGER NOT NULL,url TEXT,comment TEXT,is_private INTEGER NOT NULL DEFAULT 0,shared_at INTEGER,photo_id INTEGER)`,
    `CREATE TABLE IF NOT EXISTS quotes (id INTEGER PRIMARY KEY AUTOINCREMENT,pair_id INTEGER NOT NULL REFERENCES pairs(id) ON DELETE CASCADE,author_id INTEGER NOT NULL,body TEXT NOT NULL,source TEXT,created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS places (id INTEGER PRIMARY KEY AUTOINCREMENT,pair_id INTEGER NOT NULL REFERENCES pairs(id) ON DELETE CASCADE,created_by INTEGER NOT NULL,title TEXT NOT NULL,note TEXT,url TEXT,visited INTEGER NOT NULL DEFAULT 0,visited_at INTEGER,visited_by INTEGER,created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS trips (id INTEGER PRIMARY KEY AUTOINCREMENT,pair_id INTEGER NOT NULL REFERENCES pairs(id) ON DELETE CASCADE,created_by INTEGER NOT NULL,title TEXT NOT NULL,note TEXT,visited INTEGER NOT NULL DEFAULT 0,visited_at INTEGER,visited_by INTEGER,created_at INTEGER NOT NULL,saving_id INTEGER REFERENCES savings(id) ON DELETE SET NULL)`,
    `CREATE TABLE IF NOT EXISTS goals (id INTEGER PRIMARY KEY AUTOINCREMENT,pair_id INTEGER NOT NULL REFERENCES pairs(id) ON DELETE CASCADE,created_by INTEGER NOT NULL,title TEXT NOT NULL,is_private INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS goal_items (id INTEGER PRIMARY KEY AUTOINCREMENT,goal_id INTEGER NOT NULL REFERENCES goals(id) ON DELETE CASCADE,pair_id INTEGER NOT NULL REFERENCES pairs(id) ON DELETE CASCADE,created_by INTEGER NOT NULL,title TEXT NOT NULL,done INTEGER NOT NULL DEFAULT 0,done_at INTEGER,done_by INTEGER,created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS movies (id INTEGER PRIMARY KEY AUTOINCREMENT,pair_id INTEGER NOT NULL REFERENCES pairs(id) ON DELETE CASCADE,created_by INTEGER NOT NULL,imdb_id TEXT NOT NULL,title TEXT NOT NULL,year INTEGER,kind TEXT NOT NULL DEFAULT 'movie',rating REAL,rating_source TEXT,rating_checked_at INTEGER,details TEXT,genres TEXT,runtime INTEGER,seasons INTEGER,episodes INTEGER,url TEXT,watched INTEGER NOT NULL DEFAULT 0,watched_at INTEGER,watched_by INTEGER,resume_position TEXT,created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS movie_ratings (movie_id INTEGER NOT NULL REFERENCES movies(id) ON DELETE CASCADE,tg_id INTEGER NOT NULL,rating INTEGER NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY (movie_id,tg_id))`,
    `CREATE TABLE IF NOT EXISTS savings (id INTEGER PRIMARY KEY AUTOINCREMENT,pair_id INTEGER NOT NULL REFERENCES pairs(id) ON DELETE CASCADE,created_by INTEGER NOT NULL,kind TEXT NOT NULL DEFAULT 'personal',title TEXT NOT NULL,target INTEGER NOT NULL,collected INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS savings_deposits (id INTEGER PRIMARY KEY AUTOINCREMENT,saving_id INTEGER NOT NULL REFERENCES savings(id) ON DELETE CASCADE,tg_id INTEGER NOT NULL,amount INTEGER NOT NULL,created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS daily_rolls (pair_id INTEGER NOT NULL REFERENCES pairs(id) ON DELETE CASCADE,day TEXT NOT NULL,daily_value TEXT NOT NULL,PRIMARY KEY (pair_id,day))`,  /* done_by/done_at removed: relic of pre-daily_completions schema */
    `CREATE TABLE IF NOT EXISTS rate_limits (bucket_key TEXT PRIMARY KEY,count INTEGER NOT NULL,expires_at INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE IF NOT EXISTS telegram_updates (update_id INTEGER PRIMARY KEY,received_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS daily_completions (pair_id INTEGER NOT NULL REFERENCES pairs(id) ON DELETE CASCADE,tg_id INTEGER NOT NULL,day TEXT NOT NULL,completed_at INTEGER NOT NULL,PRIMARY KEY (pair_id,tg_id,day))`,
    `CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY,value TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS notification_log (tg_id INTEGER NOT NULL,day TEXT NOT NULL,kind TEXT NOT NULL,sent_at INTEGER NOT NULL,PRIMARY KEY (tg_id,day,kind))`,
    `CREATE INDEX IF NOT EXISTS idx_tasks_pair ON tasks(pair_id,status)`,
    `CREATE INDEX IF NOT EXISTS idx_dates_pair ON dates(pair_id,day)`,
    `CREATE INDEX IF NOT EXISTS idx_memories_pair ON memories(pair_id,created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_wishes_pair ON wishes(pair_id,done)`,
    `CREATE INDEX IF NOT EXISTS idx_quotes_pair ON quotes(pair_id,created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_places_pair ON places(pair_id,visited)`,
    `CREATE INDEX IF NOT EXISTS idx_trips_pair ON trips(pair_id,visited)`,
    `CREATE INDEX IF NOT EXISTS idx_goals_pair ON goals(pair_id,is_private)`,
    `CREATE TABLE IF NOT EXISTS cycle_profiles (tg_id INTEGER PRIMARY KEY,avg_cycle_length INTEGER NOT NULL DEFAULT 28,avg_period_length INTEGER NOT NULL DEFAULT 5,cycle_length_known INTEGER NOT NULL DEFAULT 0,share_enabled INTEGER NOT NULL DEFAULT 0,share_level TEXT NOT NULL DEFAULT 'phases',share_sex INTEGER NOT NULL DEFAULT 0,share_mood INTEGER NOT NULL DEFAULT 0,share_sleep INTEGER NOT NULL DEFAULT 0,share_bbt INTEGER NOT NULL DEFAULT 0,share_confirmed INTEGER NOT NULL DEFAULT 0,context TEXT,onboarded INTEGER NOT NULL DEFAULT 0,notify_enabled INTEGER NOT NULL DEFAULT 0,notify_period INTEGER NOT NULL DEFAULT 1,notify_ovulation INTEGER NOT NULL DEFAULT 1,notify_fertile INTEGER NOT NULL DEFAULT 1,notify_delay INTEGER NOT NULL DEFAULT 1,notify_period_days INTEGER NOT NULL DEFAULT 2,notify_delay_days INTEGER NOT NULL DEFAULT 3,notify_diary INTEGER NOT NULL DEFAULT 0,share_notify INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS cycle_periods (id INTEGER PRIMARY KEY AUTOINCREMENT,tg_id INTEGER NOT NULL,start_date TEXT NOT NULL,end_date TEXT,end_unknown INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,UNIQUE(tg_id,start_date))`,
    `CREATE INDEX IF NOT EXISTS idx_cycle_periods_tg_start ON cycle_periods(tg_id,start_date)`,
    `CREATE TRIGGER IF NOT EXISTS cycle_periods_no_overlap_insert BEFORE INSERT ON cycle_periods WHEN EXISTS (SELECT 1 FROM cycle_periods old WHERE old.tg_id=NEW.tg_id AND old.start_date<>NEW.start_date AND old.start_date<=COALESCE(NEW.end_date,CASE WHEN NEW.end_unknown=1 THEN (SELECT date(MIN(p.start_date),'-1 day') FROM cycle_periods p WHERE p.tg_id=NEW.tg_id AND p.start_date>NEW.start_date) ELSE '9999-12-31' END) AND COALESCE(old.end_date,CASE WHEN old.end_unknown=1 THEN date(NEW.start_date,'-1 day') ELSE '9999-12-31' END)>=NEW.start_date) BEGIN SELECT RAISE(ABORT,'PERIOD_OVERLAP'); END`,
    `CREATE TRIGGER IF NOT EXISTS cycle_periods_no_overlap_update BEFORE UPDATE OF tg_id,start_date,end_date,end_unknown ON cycle_periods WHEN EXISTS (SELECT 1 FROM cycle_periods old WHERE old.id<>NEW.id AND old.tg_id=NEW.tg_id AND old.start_date<=COALESCE(NEW.end_date,CASE WHEN NEW.end_unknown=1 THEN (SELECT date(MIN(p.start_date),'-1 day') FROM cycle_periods p WHERE p.tg_id=NEW.tg_id AND p.start_date>NEW.start_date) ELSE '9999-12-31' END) AND COALESCE(old.end_date,CASE WHEN old.end_unknown=1 THEN date(NEW.start_date,'-1 day') ELSE '9999-12-31' END)>=NEW.start_date) BEGIN SELECT RAISE(ABORT,'PERIOD_OVERLAP'); END`,
    `CREATE TRIGGER IF NOT EXISTS memories_after_delete_cleanup AFTER DELETE ON memories BEGIN DELETE FROM photo_data_chunks WHERE photo_id IN (SELECT id FROM photos WHERE entity_type='memory' AND entity_id=OLD.id); DELETE FROM photos WHERE entity_type='memory' AND entity_id=OLD.id; DELETE FROM memory_attachment_chunks WHERE attachment_id IN (SELECT id FROM memory_attachments WHERE memory_id=OLD.id); DELETE FROM memory_attachments WHERE memory_id=OLD.id; DELETE FROM memory_attachment_upload_chunks WHERE upload_id IN (SELECT id FROM memory_attachment_uploads WHERE memory_id=OLD.id); DELETE FROM memory_attachment_uploads WHERE memory_id=OLD.id; END`,
    `DROP TRIGGER IF EXISTS photos_memory_limit_before_insert`,
    `CREATE TRIGGER IF NOT EXISTS wishes_after_delete_cleanup AFTER DELETE ON wishes BEGIN DELETE FROM photo_data_chunks WHERE photo_id IN (SELECT id FROM photos WHERE entity_type='wish' AND entity_id=OLD.id); DELETE FROM photos WHERE entity_type='wish' AND entity_id=OLD.id; END`,
    `CREATE TABLE IF NOT EXISTS cycle_logs (id INTEGER PRIMARY KEY AUTOINCREMENT,tg_id INTEGER NOT NULL,date TEXT NOT NULL,flow TEXT,clots INTEGER NOT NULL DEFAULT 0,energy TEXT,mood TEXT,symptoms TEXT,symptoms_clear INTEGER NOT NULL DEFAULT 0,note TEXT,sex TEXT,sex_count INTEGER NOT NULL DEFAULT 1,leakage TEXT,pain_score INTEGER,pain_locations TEXT,life_impact TEXT,mucus TEXT,sleep_hours REAL,sleep_quality TEXT,stress TEXT,sick INTEGER NOT NULL DEFAULT 0,travel INTEGER NOT NULL DEFAULT 0,weight_kg REAL,bleeding_details TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,UNIQUE(tg_id,date))`,
    `CREATE INDEX IF NOT EXISTS idx_cycle_logs_tg_date ON cycle_logs(tg_id,date)`,
    // Этап 6/P2: серия измерений (BBT/ЛГ — несколько в день), справочник
    // препаратов и факт приёма. Паритет с migrations/0038_p2_measurements.sql.
    `CREATE TABLE IF NOT EXISTS cycle_measurements (id INTEGER PRIMARY KEY AUTOINCREMENT,tg_id INTEGER NOT NULL,date TEXT NOT NULL,time TEXT,kind TEXT NOT NULL,value REAL,unit TEXT,result TEXT,note TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_cycle_measurements_tg_date ON cycle_measurements(tg_id,date)`,
    `CREATE TABLE IF NOT EXISTS cycle_meds (id INTEGER PRIMARY KEY AUTOINCREMENT,tg_id INTEGER NOT NULL,name TEXT NOT NULL,category TEXT,dosage TEXT,form TEXT,schedule TEXT,start_date TEXT NOT NULL,end_date TEXT,status TEXT NOT NULL DEFAULT 'active',note TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_cycle_meds_tg ON cycle_meds(tg_id,status)`,
    `CREATE TABLE IF NOT EXISTS cycle_med_logs (id INTEGER PRIMARY KEY AUTOINCREMENT,med_id INTEGER NOT NULL,tg_id INTEGER NOT NULL,date TEXT NOT NULL,time TEXT,status TEXT NOT NULL,dose_taken TEXT,note TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,UNIQUE(med_id,date))`,
    `CREATE INDEX IF NOT EXISTS idx_cycle_med_logs_tg_date ON cycle_med_logs(tg_id,date)`,
    // Здоровье: личные препараты и факт приёма (паритет с migrations/0043).
    `CREATE TABLE IF NOT EXISTS health_meds (id INTEGER PRIMARY KEY AUTOINCREMENT,tg_id INTEGER NOT NULL,name TEXT NOT NULL,dosage TEXT,form TEXT,schedule TEXT,remind_enabled INTEGER NOT NULL DEFAULT 0,remind_time TEXT,start_date TEXT NOT NULL,end_date TEXT,status TEXT NOT NULL DEFAULT 'active',note TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_health_meds_tg ON health_meds(tg_id,status)`,
    `CREATE TABLE IF NOT EXISTS health_med_logs (id INTEGER PRIMARY KEY AUTOINCREMENT,med_id INTEGER NOT NULL,tg_id INTEGER NOT NULL,date TEXT NOT NULL,time TEXT,status TEXT NOT NULL,note TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,UNIQUE(med_id,date))`,
    `CREATE INDEX IF NOT EXISTS idx_health_med_logs_tg_date ON health_med_logs(tg_id,date)`,
    // Контакты: телефонная книга пары (паритет с migrations/0044). Номера —
    // отдельной таблицей: до 3 на контакт, порядок задаёт sort.
    `CREATE TABLE IF NOT EXISTS contacts (id INTEGER PRIMARY KEY AUTOINCREMENT,pair_id INTEGER NOT NULL REFERENCES pairs(id) ON DELETE CASCADE,owner_id INTEGER NOT NULL,name TEXT NOT NULL,surname TEXT,comment TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_contacts_pair_owner ON contacts(pair_id,owner_id)`,
    `CREATE TABLE IF NOT EXISTS contact_phones (id INTEGER PRIMARY KEY AUTOINCREMENT,contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,phone TEXT NOT NULL,sort INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_contact_phones_contact ON contact_phones(contact_id,sort)`,
    // Личные заметки (паритет с migrations/0054): персональные записи автора
    // (tg_id). Пароль на просмотр живёт на устройстве клиента, сервером не
    // хранится; заметки не входят в /api/state.
    `CREATE TABLE IF NOT EXISTS document_entries (id TEXT PRIMARY KEY,vault_id INTEGER NOT NULL,tg_id INTEGER NOT NULL,type_key TEXT NOT NULL,ciphertext TEXT NOT NULL,iv TEXT NOT NULL,format_version INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_document_entries_owner ON document_entries(tg_id, id)`,
    `CREATE TABLE IF NOT EXISTS document_attachments (id INTEGER PRIMARY KEY AUTOINCREMENT,document_id TEXT NOT NULL,tg_id INTEGER NOT NULL,filename TEXT NOT NULL,extension TEXT NOT NULL,mime_type TEXT NOT NULL,size INTEGER NOT NULL,sha256 TEXT NOT NULL,data BLOB NOT NULL,created_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_document_attachments_owner ON document_attachments(tg_id, document_id, id)`,
    `CREATE TABLE IF NOT EXISTS password_vaults (id INTEGER PRIMARY KEY AUTOINCREMENT,tg_id INTEGER NOT NULL UNIQUE,kdf_algorithm TEXT NOT NULL,kdf_parameters TEXT NOT NULL,salt TEXT NOT NULL,wrapped_dek TEXT NOT NULL,wrap_iv TEXT NOT NULL,recovery_wrapped_dek TEXT,recovery_iv TEXT,format_version INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS password_entries (id TEXT PRIMARY KEY,vault_id INTEGER NOT NULL,tg_id INTEGER NOT NULL,ciphertext TEXT NOT NULL,iv TEXT NOT NULL,format_version INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_password_entries_owner ON password_entries(tg_id,id)`,
    `CREATE INDEX IF NOT EXISTS idx_password_entries_vault ON password_entries(vault_id)`,
    `CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT,tg_id INTEGER NOT NULL,title TEXT NOT NULL,body TEXT,comment TEXT,url TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_notes_tg ON notes(tg_id,updated_at)`,
    // Кнопки действий в уведомлениях (паритет с migrations/0046): одноразовые
    // nonce для HTML Widget и реестр сообщений для обновления chat_data.
    `CREATE TABLE IF NOT EXISTS telegram_action_tokens (token TEXT PRIMARY KEY,tg_id INTEGER NOT NULL,action_type TEXT NOT NULL,ref_id INTEGER NOT NULL,action_date TEXT,status TEXT,group_id TEXT,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,consumed_at INTEGER)`,
    `CREATE INDEX IF NOT EXISTS idx_tg_action_tokens_tg ON telegram_action_tokens(tg_id,expires_at)`,
    `CREATE TABLE IF NOT EXISTS telegram_notification_widgets (id INTEGER PRIMARY KEY AUTOINCREMENT,tg_id INTEGER NOT NULL,chat_id INTEGER NOT NULL,message_id INTEGER NOT NULL,kind TEXT NOT NULL,chat_data TEXT,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'active')`,
    // Группы фильмов/сериалов (паритет с migrations/0047): стопка связанных
    // записей «Кино». Группа — метаданные+связи; части остаются в movies.
    `CREATE TABLE IF NOT EXISTS movie_groups (id TEXT PRIMARY KEY,pair_id INTEGER NOT NULL REFERENCES pairs(id) ON DELETE CASCADE,title TEXT NOT NULL,group_type TEXT NOT NULL DEFAULT 'collection',created_by INTEGER NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,UNIQUE(id,pair_id))`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_movies_id_pair ON movies(id,pair_id)`,
    `CREATE TABLE IF NOT EXISTS movie_group_items (pair_id INTEGER NOT NULL,group_id TEXT NOT NULL,movie_id INTEGER NOT NULL,position INTEGER NOT NULL DEFAULT 0,added_by INTEGER NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY (group_id,movie_id),UNIQUE(movie_id),FOREIGN KEY (group_id,pair_id) REFERENCES movie_groups(id,pair_id) ON DELETE CASCADE,FOREIGN KEY (movie_id,pair_id) REFERENCES movies(id,pair_id) ON DELETE CASCADE)`,
    `CREATE INDEX IF NOT EXISTS idx_movie_group_items_order ON movie_group_items(pair_id,group_id,position,movie_id)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_tg_widgets_msg ON telegram_notification_widgets(chat_id,message_id)`,
    `CREATE INDEX IF NOT EXISTS idx_tg_widgets_tg ON telegram_notification_widgets(tg_id,status,expires_at)`,
    `CREATE INDEX IF NOT EXISTS idx_goal_items_goal ON goal_items(goal_id,done)`,
    `CREATE INDEX IF NOT EXISTS idx_movies_pair ON movies(pair_id,watched)`,
    `CREATE INDEX IF NOT EXISTS idx_savings_pair ON savings(pair_id,kind)`,
    `CREATE INDEX IF NOT EXISTS idx_savings_deposits_saving ON savings_deposits(saving_id,created_at)`,
    // Дубли кино, накопленные гонкой до появления уникального индекса, убираем
    // здесь же: иначе CREATE UNIQUE INDEX упадёт и весь batch схемы не применится.
    // Оставляем просмотренную строку, при равенстве — самую раннюю.
    `DELETE FROM movies WHERE id NOT IN (SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY pair_id, imdb_id ORDER BY watched DESC, id ASC) AS rn FROM movies) WHERE rn = 1)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_movies_pair_imdb ON movies(pair_id,imdb_id)`,
    `CREATE INDEX IF NOT EXISTS idx_movie_ratings_movie ON movie_ratings(movie_id)`,
    `CREATE INDEX IF NOT EXISTS idx_pair_members_pair ON pair_members(pair_id)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_pair_members_role ON pair_members(pair_id,role)`,
    `CREATE INDEX IF NOT EXISTS idx_telegram_updates_received_at ON telegram_updates(received_at)`,
    `CREATE INDEX IF NOT EXISTS idx_daily_completions_pair_day ON daily_completions(pair_id,day)`
  ];
  for (const statement of statements) await env.DB.prepare(statement).run();
  for (const [table, column, definition] of [
    ["users", "timezone", "TEXT NOT NULL DEFAULT 'Europe/Moscow'"],
    ["users", "gender", "TEXT"],
    ["users", "digest_time", "TEXT"],
    ["users", "digest_enabled", "INTEGER NOT NULL DEFAULT 1"],
    ["users", "dates_digest_time", "TEXT"],
    ["users", "dates_digest_enabled", "INTEGER NOT NULL DEFAULT 1"],
    ["users", "weekly_digest_enabled", "INTEGER NOT NULL DEFAULT 0"],
    ["users", "weekly_digest_time", "TEXT"],
    ["users", "weekly_digest_day", "TEXT NOT NULL DEFAULT 'sun'"],
    ["users", "accent_color", "TEXT"],
    ["users", "photo_url", "TEXT"],
    ["users", "show_avatar", "INTEGER NOT NULL DEFAULT 1"],
    ["users", "partner_custom_name", "TEXT"],
    ["users", "custom_name", "TEXT"],
    ["users", "show_cycle_calendar", "INTEGER"],
    ["pairs", "timezone", "TEXT NOT NULL DEFAULT 'Europe/Moscow'"],
    ["pairs", "awaiting_return", "INTEGER NOT NULL DEFAULT 0"],
    ["pairs", "last_partner", "INTEGER NOT NULL DEFAULT 0"],
    ["tasks", "day", "TEXT"],
    ["tasks", "time", "TEXT"],
    ["tasks", "is_private", "INTEGER NOT NULL DEFAULT 0"],
    ["dates", "time", "TEXT"],
    ["dates", "is_private", "INTEGER NOT NULL DEFAULT 0"],
    ["dates", "created_by", "INTEGER NOT NULL DEFAULT 0"],
    ["wishes", "done_at", "INTEGER"],
    ["wishes", "url", "TEXT"],
    ["wishes", "comment", "TEXT"],
    ["memories", "title", "TEXT"],
    ["memories", "photo_id", "INTEGER"],
    ["tasks", "monthly", "INTEGER NOT NULL DEFAULT 0"],
    ["tasks", "yearly", "INTEGER NOT NULL DEFAULT 0"],
    ["dates", "monthly", "INTEGER NOT NULL DEFAULT 0"],
    ["dates", "kind", "TEXT NOT NULL DEFAULT 'date'"],
    // PD-DATES-002: число лет для дней рождения и ежегодных дат (migrations/0053).
    ["dates", "show_years", "INTEGER NOT NULL DEFAULT 0"],
    ["movies", "rating_source", "TEXT"],
    ["movies", "rating_checked_at", "INTEGER"],
    ["movies", "details", "TEXT"],
    ["cycle_profiles", "cycle_length_known", "INTEGER NOT NULL DEFAULT 0"],
    ["cycle_profiles", "notify_diary", "INTEGER NOT NULL DEFAULT 0"],
    ["cycle_periods", "end_unknown", "INTEGER NOT NULL DEFAULT 0"],
    ["cycle_logs", "clots", "INTEGER NOT NULL DEFAULT 0"],
    ["cycle_logs", "energy", "TEXT"],
    ["cycle_logs", "symptoms_clear", "INTEGER NOT NULL DEFAULT 0"],
    ["cycle_logs", "sex_count", "INTEGER NOT NULL DEFAULT 1"],
    ["cycle_logs", "leakage", "TEXT"],
    ["cycle_logs", "pain_score", "INTEGER"],
    ["cycle_logs", "pain_locations", "TEXT"],
    ["cycle_logs", "life_impact", "TEXT"],
    ["cycle_logs", "mucus", "TEXT"],
    ["cycle_logs", "sleep_hours", "REAL"],
    ["cycle_logs", "sleep_quality", "TEXT"],
    ["cycle_logs", "stress", "TEXT"],
    ["cycle_logs", "sick", "INTEGER NOT NULL DEFAULT 0"],
    ["cycle_logs", "travel", "INTEGER NOT NULL DEFAULT 0"],
    ["cycle_logs", "weight_kg", "REAL"],
    ["cycle_logs", "bleeding_details", "TEXT"],
    ["cycle_profiles", "share_sex", "INTEGER NOT NULL DEFAULT 0"],
    ["cycle_profiles", "share_mood", "INTEGER NOT NULL DEFAULT 0"],
    ["cycle_profiles", "share_sleep", "INTEGER NOT NULL DEFAULT 0"],
    ["cycle_profiles", "share_bbt", "INTEGER NOT NULL DEFAULT 0"],
    ["cycle_profiles", "share_confirmed", "INTEGER NOT NULL DEFAULT 0"],
    ["cycle_profiles", "context", "TEXT"],
    ["rate_limits", "expires_at", "INTEGER NOT NULL DEFAULT 0"],
    // «Остановились» — точка прерванного просмотра (migrations/0048).
    ["movies", "resume_position", "TEXT"],
    // Активный рандом места/фильма на пару (migrations/0049).
    ["pairs", "place_pick_id", "INTEGER"],
    ["pairs", "movie_pick_id", "INTEGER"],
    // PD-WISHES-001: личные желания и время их шеринга (migrations/0051).
    ["wishes", "is_private", "INTEGER NOT NULL DEFAULT 0"],
    ["wishes", "shared_at", "INTEGER"],
    ["wishes", "photo_id", "INTEGER"],
    // Поездка → общая копилка (migrations/0052).
    ["trips", "saving_id", "INTEGER REFERENCES savings(id) ON DELETE SET NULL"],
    // Ссылка личной заметки (migrations/0055) — та же валидация, что у желаний.
    ["notes", "url", "TEXT"],
    // PD-PHOTOS-006: идемпотентность загрузок (migrations/0060).
    ["photos", "operation_id", "TEXT"],
    ["photo_uploads", "operation_id", "TEXT"],
    ["photo_uploads", "status", "TEXT NOT NULL DEFAULT 'pending'"],
    ["photo_uploads", "result_photo_id", "INTEGER"],
    ["photo_uploads", "result_json", "TEXT"],
    ["photo_uploads", "started_at", "INTEGER"],
    ["photo_uploads", "completed_at", "INTEGER"]
  ]) {

    const info = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
    if (!info.results.some(row => row.name === column)) {
      try {
        await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).run();
      } catch (alterError) {
        // Другой isolate мог добавить колонку между проверкой и ALTER.
        // Считаем шаг выполненным только если колонка действительно есть,
        // остальные ошибки миграции не глушим.
        const fresh = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
        if (!fresh.results.some(row => row.name === column)) throw alterError;
      }
    }
  }
  const tailStatements = [
    env.DB.prepare(`INSERT OR IGNORE INTO pair_members(tg_id,pair_id,role,joined_at)
      SELECT user_a,id,'a',created_at FROM pairs WHERE user_a!=0 AND EXISTS(SELECT 1 FROM users WHERE tg_id=pairs.user_a)`),
    env.DB.prepare(`INSERT OR IGNORE INTO pair_members(tg_id,pair_id,role,joined_at)
      SELECT user_b,id,'b',created_at FROM pairs WHERE user_b!=0 AND EXISTS(SELECT 1 FROM users WHERE tg_id=pairs.user_b)`),
    // Бэкфилл member_stats для пар, ожидающих возвращения партнёра (parity
    // с migrations/0030): users.* ушедшего ещё хранит статистику этой пары.
    env.DB.prepare(`INSERT OR IGNORE INTO member_stats(pair_id,tg_id,points,streak,best_streak,last_activity,updated_at)
      SELECT p.id,p.last_partner,u.points,u.streak,u.best_streak,u.last_activity,?
      FROM pairs p JOIN users u ON u.tg_id=p.last_partner
      WHERE p.awaiting_return=1 AND p.last_partner!=0`).bind(now())
  ];
  // Бэкфилл категорий шеринга из легаси-уровня (переработка P0, миграция
  // 0042): уровни periods/symptoms/full раньше передавали секс/настроение/
  // сон/БТ вместе с календарём — переносим в категории, share_confirmed=0:
  // состав деактивируется до подтверждения женщиной (никакого молча
  // расширения). Аудит 2026-11-17 (DB-MIG-01): backfill ОДНОРАЗОВЫЙ — маркер
  // в app_meta, а не версия схемы: иначе каждый bump DB_SCHEMA_VERSION заново
  // включал все категории и сбрасывал share_confirmed, затирая выбор
  // пользователя. Маркер и UPDATE пишутся одним batch — атомарно. Базы,
  // уже прошедшие версию введения backfill, UPDATE не получают — только
  // маркер (они прогоняли его на каждом релизе и могли успеть настроить
  // категории вручную).
  let shareBackfillPending = true;
  try {
    const marker = await env.DB.prepare("SELECT value FROM app_meta WHERE key='cycle_share_categories_backfill_v1'").first();
    shareBackfillPending = marker?.value !== "1";
  } catch {
    // app_meta может отсутствовать на битой инициализации — тогда backfill
    // уместен: таблицы только что созданы пустыми, UPDATE безвреден.
  }
  if (shareBackfillPending) {
    const alreadyRan = previousSchemaVersion && schemaVersionGte(previousSchemaVersion, SHARE_BACKFILL_INTRODUCED);
    if (!alreadyRan) {
      tailStatements.push(env.DB.prepare(`UPDATE cycle_profiles SET share_sex=1, share_mood=1, share_sleep=1, share_bbt=1, share_confirmed=0
        WHERE share_enabled=1 AND share_level IN ('periods','symptoms','full')`));
    }
    tailStatements.push(env.DB.prepare(`INSERT INTO app_meta(key,value) VALUES('cycle_share_categories_backfill_v1','1')
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`));
  }
  for (const statement of tailStatements) await statement.run();
  await env.DB.prepare(
    "INSERT INTO app_meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
  ).bind(DB_SCHEMA_VERSION).run();
}

export {
  api,
  HttpError,
  webhook,
  state,
  sendDigests,
  sendCycleReminders,
  sendHealthReminders,
  telegram,
  deliverNotification,
  buildExportEnvelope,
  processPairNotifications,
  deliverPresenceNotice,
  refreshMovieRatingsForPair
};
