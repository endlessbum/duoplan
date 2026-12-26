(() => {
  const tg = window.Telegram?.WebApp;
  // DESKTOP_BAR_BEGIN
  // Бар поднимаем только в десктопных клиентах. Платформа приходит из
  // Telegram WebApp, а не из ширины окна: широкий телефон в альбомной
  // ориентации не должен получать десктопную геометрию.
  const DESKTOP_TG_PLATFORMS = new Set(["tdesktop", "macos", "weba", "webr", "unigram"]);
  const isDesktopBarPlatform = (platform) => DESKTOP_TG_PLATFORMS.has(String(platform || "").toLowerCase());
  // Обычный браузер без Telegram: десктопом считаем мышь + широкое окно.
  const desktopBar = isDesktopBarPlatform(tg?.platform)
    || (!tg && window.matchMedia?.("(min-width: 768px) and (pointer: fine)").matches);
  if (desktopBar) document.documentElement.classList.add("is-desktop-app");
  // DESKTOP_BAR_END
  const appEl = document.getElementById("app");
  const bottomNav = document.getElementById("bottom-nav");
  const navDroplet = document.getElementById("nav-droplet");
  const navButtons = Array.from(document.querySelectorAll(".nav-item[data-tab]"));
  const pairButton = document.getElementById("pair-button");
  const searchButton = document.getElementById("search-button");
  const avatarA = document.getElementById("avatar-a");
  const avatarB = document.getElementById("avatar-b");
  const homeScreenButton = document.getElementById("homescreen-button");
  const dialog = document.getElementById("item-dialog");
  const dialogForm = document.getElementById("item-form");

  // Очищаем контекст диалога при любом закрывании (Escape, backdrop, programmatic).
  // Гард dialog.open обязателен: close-событие от предыдущего close() прилетает
  // из отдельной задачи и обнулял контекст УЖЕ ОТКРЫТОГО следующего диалога
  // цепочки — сабмит второго шага («Вы точно уверены?») молча умирал на гейте
  // !dialogContext, и выйти из пространства было невозможно (репорт 2026-11-01).
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    if (photoViewerState) closePhotoViewer();
    // Окно закрылось — тост возвращается в body. Текст и таймер не сбрасываем:
    // уведомление, показанное перед закрытием, должно дочитаться.
    syncToastLayer();
    revokePhotoUrlsWithin(dialogFields);
    const closedContext = dialogContext;
    dialogContext = null;
    for (const previewUrl of closedContext?.photo?.previewUrls || []) {
      try { URL.revokeObjectURL(previewUrl); } catch {}
    }
    if (closedContext?.photo) closedContext.photo.previewUrls = [];
    // Черновик менеджера группы принадлежит конкретному открытию диалога:
    // отмена/закрытие не должны оставлять несохранённые правки, которые
    // позже «всплывут» при постороннем действии (аудит BUG-10).
    if (closedContext?.movieGroupDraft === movieGroupDraft) movieGroupDraft = null;
    // Страница за диалогом снова скроллится.
    document.documentElement.classList.remove("dialog-locked");
  });
  const dialogTitle = document.getElementById("dialog-title");
  const dialogFields = document.getElementById("dialog-fields");
  const dialogSubmit = document.getElementById("dialog-submit");
  const dialogCancel = document.getElementById("dialog-cancel");
  const dialogConfirm = document.getElementById("dialog-confirm");
  const dialogConfirmText = document.getElementById("dialog-confirm-text");
  const dialogConfirmStay = document.getElementById("dialog-confirm-stay");
  const dialogConfirmLeave = document.getElementById("dialog-confirm-leave");
  const dialogError = document.getElementById("dialog-error");
  const toastEl = document.getElementById("toast");
  // Тост стартует в body (там он виден без окна). Модальный <dialog> уходит
  // в top-layer, и любой fixed-элемент снаружи оказывается под его блюром —
  // независимо от z-index. Поэтому на время окна тост переезжает внутрь
  // dialog, как это уже делают #fmt-toolbar и #dialog-confirm.
  const toastHome = toastEl?.parentElement || document.body;

  // Пять слотов дока: «Желания» переехали в «Нашу пару» (переключатель
  // «Профиль / Желания»), «Цитаты» — в «Дневник», «Дни рождения» — в «Даты».
  // Так бар остаётся прежней геометрии: капля и линза рассчитаны на 5 слотов.
  const TAB_ORDER = ["home", "tasks", "dates", "places", "memories"];
  const TAB_META = {
    home: { title: "Наше пространство" },
    tasks: { title: "Наши планы", sub: "Общие дела, свидания и идеи" },
    dates: { title: "Даты", sub: "Значимые дни и дни рождения" },
    places: { title: "Места", sub: "Куда сходить вместе" },
    memories: { title: "Дневник", sub: "Воспоминания и личное" },
    pair: { title: "Наша пара", sub: "Профиль, желания и настройки" }
  };

  let appState = null;
  let currentTab = "home";
  let wishView = "mine"; // "mine" | "partner" — переключатель вишлиста
  // «Загадано / Исполнено» — вид списка желаний (под баром «Наша пара»).
  let wishesView = "open";
  // Виды внутри вкладок: «Наша пара» (профиль/желания), «Даты»
  // (наши/дни рождения), «Дневник» (записи/цитаты). Живут вне рендера, чтобы
  // минутный refresh и возврат на вкладку не сбрасывали выбранный вид.
  let pairView = "profile";
  // «Копилка»: вид «Копим / Накоплено» (цель достигнута или ещё нет).
  let savingsView = "saving";
  let floState = null;
  // Под-вкладки внутри «Фло»: Сегодня / Цикл / Статистика / Препараты / Настройки.
  let floView = "today";
  let floMonth = null;
  let floSelectedDate = null;
  let floBusy = false;
  let floPartner = undefined;
  let floPartnerBusy = false;
  let floDeleteArmed = false;
  let floWizard = null;
  let floWizardDismissed = false;
  // Импорт прошлых периодов из карточки истории (bulk /api/cycle/periods).
  let floHistPrev = [];
  let floStats = undefined;
  let floStatsBusy = false;
  // Пагинация истории (P1): помесячная догрузка через /api/cycle/history
  // для месяцев старше окна /api/cycle/state (36 периодов / 400 записей).
  // Исторический API отдаёт периоды, дневник, препараты, факт приёма и
  // измерения — храним весь набор (переработка 9.3), иначе старые БТ/ЛГ и
  // приёмы пропадают из карточки дня при листании календаря назад.
  let floExtra = { periods: [], logs: [], meds: [], med_logs: [], measurements: [] };
  let floFetchedMonths = new Set();
  // P2: отчёт (печать/CSV/JSON), препараты и черновики форм.
  let floReport = null; // { months, loading, failed, data }
  let floStatsMonths = 12;
  let floStripPick = null;   // выбранный день на ленте текущего цикла
  let floMetricView = "mood"; // переключатель динамики: mood/energy/sleep/stress
  let floDayPick = null;      // выбранный день на графиках «по дням»
  let floBarPick = null;      // "chart:index" — выбранный столбец графика
  let floMedDetail = null; // "medId:date" — раскрытые поля факта приёма
  // Здоровье («Дневник → Здоровье»): личный журнал препаратов каждого
  // партнёра + напоминания бота о приёме. Данные персональные (tg_id).
  let healthState = null;
  let healthBusy = false;
  // Контакты («Дневник → Контакты»): телефонная книга, у каждого партнёра
  // своя. Вид «mine/partner» разделяет списки, поиск фильтрует клиентски.
  let contactsState = null;
  let contactsBusy = false;
  let contactsView = "mine";
  let contactsSearch = "";
  let floShareDraft = null; // черновик шеринга в диалоге настройки
  let pendingShareApply = null; // состав, ожидающий применения после окна изменений
  let contactsSwitch = null; // экземпляр капли бара «Мои/Её(Его)»
  let contactsSwitchPrevView = null;
  let datesView = "dates";
  let memoriesView = "memories";
  // Заметки («Дневник → Записи → Заметки»): личные записи под паролем
  // заметок. Данные грузятся отдельным /api/notes только после разблокировки —
  // в /api/state заметок нет.
  let diaryView = "memories"; // вид под-бара «Записи»: воспоминания/заметки
  const vaultState = { status: "idle", vault: null, entries: [], records: [], loading: false, error: "", revealed: null, editing: null, recoveryKey: null, dek: null, idleTimer: null, bgTimer: null, saveError: "" };
  const documentsState = { loaded: false, loading: false, error: "", records: [], revealed: null, editing: null, saveError: "", attachments: {} };
  const searchState = { open: false, q: "", scope: "all", tags: [], kinds: [], exts: [], hasAttachments: "", from: "", to: "", sort: "date", dir: "desc", items: [], cursor: null, hasMore: false, loading: false, error: "", seq: 0, timer: null, tagsList: [], tagsLoaded: false };
  let notesState = null;
  let notesBusy = false;
  let notesUnlocked = false;  // пароль введён в текущей сессии
  // «Планы / Цели / Кино» — виды вкладки «Планы».
  let tasksView = "plans";
  // «Предстоящие / Выполненные» — виды сегмента «Цели».
  let goalsView = "open";
  // «Предстоящие / Выполненные» — виды сегмента «Планы».
  let plansView = "open";
  // «Посетить / Путешествие» — виды вкладки «Места».
  let placesView = "visit";
  // «В планах / Просмотрено» — виды сегмента «Кино» и их сортировки.
  let moviesView = "open";
  // «Рандом» мест: колода id и текущий выпавший. Живут вне рендера, чтобы
  // карточка результата переживала минутный refresh, а колода не начиналась
  // заново после каждой отметки посещения.
  let placeDeck = [];
  let placePickId = null;
  // Тот же рандом для «Кино» — своя колода, чтобы посещение места не
  // сбрасывало выбор фильмов и наоборот.
  let movieDeck = [];
  // Группы фильмов: кэш полного состава (части могут быть за пределами
  // первых 200 записей и архива) и режим выбора при создании группы.
  // При смене пары всё это сбрасывается вместе с архивом.
  const movieGroupDetails = new Map(); // groupId -> { status: "loading"|"ready"|"error", items: [] }
  // Незавершённые загрузки: groupId -> { seq, promise }. seq отсекает
  // устаревшие ответы, promise позволяет повторному вызову дождаться
  // уже идущего запроса вместо мгновенного выхода (аудит BUG-11).
  const movieGroupPending = new Map();
  let movieGroupRequestSeq = 0;
  let movieGroupSelection = null;    // Set<movie_id> — создание группы
  let movieGroupSuggest = null;      // { groupId, movieId } — ждёт подтверждения
  let movieGroupDraft = null;        // черновик диалога управления { groupId, order: [movie_id] }
  let moviePickId = null;
  // Календарь на вкладке «Наша пара»: месяц и выбранный день живут вне
  // рендера, иначе любой refresh возвращал бы пользователя на текущий месяц.
  let calendarMonth = null;   // { year, month } — month 1..12
  let calendarSelected = null; // "YYYY-MM-DD"
  let calendarFetching = false;
  let calendarArchiveFailed = false;
  // Архивы и «хвосты» активных наборов приходят с сервера страницами и живут
  // здесь — минутный refresh их не сбрасывает. У активных наборов (tasks,
  // dates, wishes) страницы начинаются после STATE_ACTIVE_LIMIT=200 из /api/state,
  // у архивов (memories, done_*) — после STATE_RECENT_LIMIT.
  const STATE_RECENT_LIMIT = 10;
  const STATE_ACTIVE_LIMIT = 200;
  // PD-DATES-001: одно окно ежегодного повтора для планов и дат (текущий +9).
  const RECURRENCE_YEARS = 10;
  // Размер страницы /api/archive: для счётчика «Показать ещё (N из M)».
  const ARCHIVE_PAGE_SIZE = 20;
  // Предзагрузка тянет страницы параллельно, но не сразу все: 4 запроса
  // за раз не роняют WebView и не упираются в лимит соединений.
  const ARCHIVE_FETCH_CONCURRENCY = 4;
  const archiveCache = {
    tasks: emptyArchiveEntry(),
    dates: emptyArchiveEntry(),
    birthdays: emptyArchiveEntry(),
    wishes: emptyArchiveEntry(),
    private_wishes: emptyArchiveEntry(),
    memories: emptyArchiveEntry(),
    done_tasks: emptyArchiveEntry(),
    done_wishes: emptyArchiveEntry(),
    movies: emptyArchiveEntry(),
    quotes: emptyArchiveEntry(),
    places: emptyArchiveEntry(),
    trips: emptyArchiveEntry(),
    goals: emptyArchiveEntry(),
    done_goals: emptyArchiveEntry(),
    watched_movies: emptyArchiveEntry(),
    savings: emptyArchiveEntry()
  };
  // Откуда в /api/state живёт набор и с какого размера начинается его
  // архивный хвост: пока state не упёрся в лимит, страницы /api/archive пусты.
  const ARCHIVE_STATE_SOURCES = { tasks: ["tasks", STATE_ACTIVE_LIMIT], dates: ["dates", STATE_ACTIVE_LIMIT], birthdays: ["birthdays", STATE_ACTIVE_LIMIT], wishes: ["wishes", STATE_ACTIVE_LIMIT], private_wishes: ["privateWishes", STATE_ACTIVE_LIMIT], memories: ["memories", STATE_RECENT_LIMIT], done_tasks: ["completedTasks", STATE_RECENT_LIMIT], done_wishes: ["completedWishes", STATE_RECENT_LIMIT], movies: ["movies", STATE_ACTIVE_LIMIT], watched_movies: ["completedMovies", STATE_RECENT_LIMIT], quotes: ["quotes", STATE_ACTIVE_LIMIT], places: ["places", STATE_ACTIVE_LIMIT], trips: ["trips", STATE_ACTIVE_LIMIT], goals: ["goals", STATE_ACTIVE_LIMIT], done_goals: ["completedGoals", STATE_RECENT_LIMIT], savings: ["savings", STATE_ACTIVE_LIMIT] };
  function archiveNeedsFetch(type) {
    const source = ARCHIVE_STATE_SOURCES[type];
    if (!source) return true;
    const list = appState?.[source[0]];
    // Состояние неизвестно (тесты, ранний вызов) — безопаснее догрузить.
    if (!Array.isArray(list)) return true;
    return list.length >= source[1];
  }
  // Какие типы архивов могли измениться между двумя состояниями: фоновая
  // ревалидация перезагружает только их, а не все 16 наборов.
  function archiveTypesForStateChange(prev, next) {
    const types = new Set();
    for (const [type, [key]] of Object.entries(ARCHIVE_STATE_SOURCES)) {
      if (!deepEqual(prev?.[key], next?.[key])) types.add(type);
    }
    return types;
  }
  let archiveCachePairId = null;
  function emptyArchiveEntry() {
    // remaining — сколько записей сервер ещё не отдал (для счётчика на кнопке);
    // null — неизвестно (ответ без remaining).
    return { items: [], page: -1, hasMore: null, remaining: null };
  }
  // Кэш архивов живёт в пределах одной пары: сменилась пара (выход, создание,
  // вход по коду) — сбрасываем, чтобы чужие записи и счётчик страниц не утекли
  // в новое пространство.
  function resetArchiveCache() {
    for (const type of Object.keys(archiveCache)) archiveCache[type] = emptyArchiveEntry();
  }
  function syncArchiveCachePair() {
    const pairId = appState?.pair?.id ?? null;
    if (archiveCachePairId === pairId) return;
    archiveCachePairId = pairId;
    resetArchiveCache();
    // Групповые кэши привязаны к pair_id сервера — чужой состав не должен
    // пережить выход/вход в другое пространство.
    movieGroupDetails.clear();
    movieGroupPending.clear();
    movieGroupSelection = null;
    movieGroupSuggest = null;
    movieGroupDraft = null;
    // DP-ADD-002/003: телефонная книга и партнёрский Фло тоже живут в
    // пространстве пары и кэшируются между рендерами. Без сброса после
    // выхода/создания/входа в другую пару новые экраны показывали бы
    // контакты и данные цикла прежней пары до ближайшего фонового тика.
    contactsState = null;
    contactsBusy = false;
    floPartner = undefined;
    floPartnerBusy = false;
  }
  // Активная запись и её завершённая копия живут в разных кэшах — чистим оба,
  // id в таблицах D1 независимы, поэтому по типу идём строго по своим ключам.
  const ARCHIVE_KEYS_BY_TYPE = {
    memories: ["memories"],
    dates: ["dates", "birthdays"],
    tasks: ["tasks", "done_tasks"],
    wishes: ["wishes", "done_wishes", "private_wishes"],
    movies: ["movies", "watched_movies"],
    quotes: ["quotes"],
    places: ["places"],
    trips: ["trips"],
    goals: ["goals", "done_goals"],
    savings: ["savings"]
  };
  function removeFromArchiveCache(type, id) {
    for (const key of ARCHIVE_KEYS_BY_TYPE[type] || []) {
      archiveCache[key].items = archiveCache[key].items.filter((x) => Number(x.id) !== Number(id));
    }
  }
  // Сервер ответил 404: записи нет ни в БД, ни в свежем state — убираем её
  // везде, иначе «призрак» продолжает рисоваться из архивного кэша/state.
  function dropMissingItem(type, id) {
    removeFromArchiveCache(type, id);
    const keys = {
      tasks: ["tasks", "completedTasks"], dates: ["dates", "birthdays"],
      memories: ["memories"], wishes: ["wishes", "completedWishes", "privateWishes"],
      quotes: ["quotes"], places: ["places"], trips: ["trips"],
      goals: ["goals", "completedGoals"], movies: ["movies", "completedMovies"],
      savings: ["savings"]
    }[type] || [];
    if (!appState) return;
    for (const key of keys) {
      if (Array.isArray(appState[key])) {
        appState[key] = appState[key].filter((x) => Number(x.id) !== Number(id));
      }
    }
  }
  function patchArchiveItem(type, id, patch) {
    // undefined-поля отбрасываем: spread перезаписал бы ими значения кэша —
    // is_private: undefined у чужого плана (право приватности только у автора)
    // стирал чип «Личное» и серую точку в календаре до ревалидации архива
    // (репорт 2026-11-10).
    const cleanPatch = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    for (const key of ARCHIVE_KEYS_BY_TYPE[type] || []) {
      archiveCache[key].items = archiveCache[key].items.map((x) => Number(x.id) === Number(id) ? { ...x, ...cleanPatch } : x);
    }
  }
  // Фоновая догрузка архива перерисовывает экран: если в этот момент открыт
  // диалог или пользователь печатает, полный render() пересоздаёт поля и
  // стирал бы ввод (репорт 2026-11-10). Откладываем перерисовку до безопасного
  // момента — данные никуда не деваются, следующий рендер их подхватит.
  let archiveRenderTimer = null;
  function renderArchiveSafe() {
    if (archiveRenderTimer) return;
    const safe = () => !dialog?.open && !isTypingNow();
    if (safe()) { render(); return; }
    const retry = () => {
      archiveRenderTimer = null;
      if (safe()) render();
      else archiveRenderTimer = setTimeout(retry, 1500);
    };
    archiveRenderTimer = setTimeout(retry, 1500);
  }

  // Загрузка страницы архива. Флаг loading на тип не даёт двойному тапу
  // запросить один и тот же page дважды (кэш задвоился бы, а следующая
  // страница пропустилась); дедуп по id страхует от повторов; ответ,
  // прилетевший после смены пары, отбрасывается.
  async function loadArchivePage(type, button) {
    const cache = archiveCache[type];
    if (!cache || cache.loading) return;
    cache.loading = true;
    if (button) button.disabled = true;
    const pairIdAtStart = archiveCachePairId;
    try {
      const next = await request(`/api/archive?type=${encodeURIComponent(type)}&page=${cache.page + 1}`);
      if (archiveCachePairId !== pairIdAtStart) return;
      const seen = new Set(cache.items.map((x) => Number(x.id)));
      cache.items.push(...(next.items || [])
        .filter((x) => isArchiveItemReal(type, x))
        .filter((x) => !seen.has(Number(x.id))));
      cache.page += 1;
      cache.hasMore = Boolean(next.hasMore);
      cache.remaining = Number.isFinite(next.remaining) ? Number(next.remaining) : null;
      renderArchiveSafe();
    } finally {
      cache.loading = false;
      if (button) button.disabled = false;
    }
  }

  // Полная выгрузка типа: первая страница сообщает остаток, поэтому дальше
  // страницы идут параллельно пакетами. Результат — весь набор с нуля, без
  // «Показать ещё». При смене пары возвращаем null, чтобы чужой набор не попал в кэш.
  async function fetchArchiveEverything(type) {
    const pairIdAtStart = archiveCachePairId;
    const fetchPage = (page) => request(`/api/archive?type=${encodeURIComponent(type)}&page=${page}`);
    const first = await fetchPage(0);
    if (archiveCachePairId !== pairIdAtStart) return null;
    const items = (first.items || []).filter((x) => isArchiveItemReal(type, x));
    let page = 0;
    let hasMore = Boolean(first.hasMore);
    const remainingRaw = Number(first.remaining);
    const remaining = Number.isFinite(remainingRaw) ? remainingRaw : null;
    if (hasMore) {
      if (remaining !== null) {
        const pages = Math.max(0, Math.ceil(remaining / ARCHIVE_PAGE_SIZE));
        for (let start = 1; start <= pages; start += ARCHIVE_FETCH_CONCURRENCY) {
          const batch = Array.from(
            { length: Math.min(ARCHIVE_FETCH_CONCURRENCY, pages - start + 1) },
            (_, i) => fetchPage(start + i)
          );
          const responses = await Promise.all(batch);
          if (archiveCachePairId !== pairIdAtStart) return null;
          for (const response of responses) {
            items.push(...(response.items || []).filter((x) => isArchiveItemReal(type, x)));
          }
        }
        page = pages;
      } else {
        // Старый сервер без remaining: идём по hasMore, с потолком на случай
        // бесконечной выдачи.
        while (hasMore && page < 1000) {
          const response = await fetchPage(++page);
          if (archiveCachePairId !== pairIdAtStart) return null;
          items.push(...(response.items || []).filter((x) => isArchiveItemReal(type, x)));
          hasMore = Boolean(response.hasMore);
        }
      }
      hasMore = false;
    }
    // Сервер мог сдвинуть запись между страницами — убираем возможные дубли.
    const seen = new Set();
    const unique = items.filter((item) => {
      const id = Number(item.id);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    return { items: unique, page, hasMore: false, remaining: 0 };
  }

  // Всё, что вкладки просили бы по одному, грузится до первого render():
  // архивы всех типов (включая все фильмы и сериалы) и полный состав каждой
  // группы. При сбое сети тип остаётся незагруженным и догрузится при открытии.
  async function preloadAllArchives() {
    await Promise.all(Object.keys(archiveCache).map(async (type) => {
      const cache = archiveCache[type];
      if (cache.loading) return;
      // Хвост архива есть только у набора, упёршегося в лимит state: иначе
      // все записи уже пришли в /api/state и запрос к /api/archive пустой.
      if (!archiveNeedsFetch(type)) return;
      cache.loading = true;
      try {
        const full = await fetchArchiveEverything(type);
        if (!full) return;
        cache.items = full.items;
        cache.page = full.page;
        cache.hasMore = full.hasMore;
        cache.remaining = full.remaining;
      } catch {
        // Ошибка сети — не блокируем запуск приложения.
      } finally {
        cache.loading = false;
      }
    }));
    // Окно частей группы открывается без запроса: состав уже в памяти.
    await Promise.all((appState?.movieGroups || []).map((group) => loadMovieGroup(group.id)));
  }

  // Партнёр мог удалить запись, завершить план или сделать дату личной, пока
  // кэш жил в памяти. По изменившемуся состоянию фоновый refreshState молча
  // перезагружает все загруженные типы целиком — параллельно, чтобы сверка
  // не растягивалась на десятки последовательных запросов. Сбой сети сбрасывает
  // тип: лучше схлопнувшийся список, чем устаревшие записи партнёра.
  async function revalidateArchiveCache(types = null) {
    const pairIdAtStart = archiveCachePairId;
    const wanted = types instanceof Set ? types : null;
    await Promise.all(Object.keys(archiveCache).map(async (type) => {
      if (wanted && !wanted.has(type)) return;
      const cache = archiveCache[type];
      if (cache.page < 0 || cache.loading) return;
      cache.loading = true;
      try {
        const full = await fetchArchiveEverything(type);
        if (!full || archiveCachePairId !== pairIdAtStart) return;
        cache.items = full.items;
        cache.page = full.page;
        cache.hasMore = full.hasMore;
        cache.remaining = full.remaining;
      } catch {
        archiveCache[type] = emptyArchiveEntry();
      } finally {
        cache.loading = false;
      }
    }));
    // Состав групп тоже мог измениться — обновляем только уже загруженные.
    await Promise.all([...movieGroupDetails.keys()].map((id) => refreshMovieGroupDetails(id)));
  }

  // Фантомные строки из архивного кэша (например, от старой пары или
  // прерванной миграции) не должны превращаться в пустые карточки: у них
  // нет валидного id или нет содержимого, которое приложение показывает.
  // Такие записи нельзя ни открыть, ни удалить — сервер законно отвечает 404.
  // Функция общая: используется и в mergedArchive, и при загрузке архива.
  function isArchiveItemReal(type, x) {
    if (!x || typeof x !== "object") return false;
    const id = Number(x.id);
    if (!Number.isInteger(id) || id <= 0) return false;
    const has = (key) => String(x[key] ?? "").trim() !== "";
    if (type === "places" || type === "trips") return has("title");
    if (type === "tasks" || type === "done_tasks" || type === "goals" || type === "done_goals") return has("title");
    if (type === "wishes" || type === "done_wishes" || type === "private_wishes") return has("body");
    if (type === "quotes") return has("body");
    if (type === "memories") return has("title") || has("body");
    // Фильмы/копилки/даты приходят с сервера с обязательными полями; если
    // поле вдруг пустое, карточка всё равно имеет осмысленное id и кликается.
    return true;
  }

  function mergedArchive(type, recent) {
    const isReal = (x) => isArchiveItemReal(type, x);
    const cleanRecent = (recent || []).filter(isReal);
    const seen = new Set(cleanRecent.map((x) => Number(x.id)));
    // Записи, которые снова стали активными (вернули из завершённых), из кэша архива не показываем;
    // «хвост» активного набора наоборот скрывается, когда запись завершили или удалили.
    if (type === "done_tasks") for (const x of appState?.tasks || []) seen.add(Number(x.id));
    if (type === "movies") for (const x of appState?.completedMovies || []) seen.add(Number(x.id));
    if (type === "watched_movies") for (const x of appState?.movies || []) seen.add(Number(x.id));
    if (type === "done_wishes") for (const x of appState?.wishes || []) seen.add(Number(x.id));
    if (type === "tasks") for (const x of appState?.completedTasks || []) seen.add(Number(x.id));
    if (type === "wishes") for (const x of appState?.completedWishes || []) seen.add(Number(x.id));
    const archived = (archiveCache[type]?.items || [])
      .filter(isReal)
      .filter((x) => !seen.has(Number(x.id)));
    return cleanRecent.concat(archived);
  }

  function archiveMoreHtml(type, recentCount, label = "Показать ещё") {
    const cache = archiveCache[type];
    // Кнопка «Показать ещё» у активных наборов появляется только на границе
    // 200 записей, у архивов — сразу после 10 недавних. Порог обязан совпадать
    // с серверным: active-набор отдаёт в state первые STATE_ACTIVE_LIMIT
    // записей, а страница архива продолжает их с того же смещения. Пропуск
    // типа в карте давал ложную кнопку и пустую догрузку (дни рождения,
    // личные желания).
    const threshold = {
      tasks: STATE_ACTIVE_LIMIT, dates: STATE_ACTIVE_LIMIT, birthdays: STATE_ACTIVE_LIMIT,
      wishes: STATE_ACTIVE_LIMIT, private_wishes: STATE_ACTIVE_LIMIT,
      movies: STATE_ACTIVE_LIMIT, quotes: STATE_ACTIVE_LIMIT, places: STATE_ACTIVE_LIMIT,
      trips: STATE_ACTIVE_LIMIT, goals: STATE_ACTIVE_LIMIT, savings: STATE_ACTIVE_LIMIT
    }[type] || STATE_RECENT_LIMIT;
    const mayExist = recentCount >= threshold || cache.page >= 0;
    if (!mayExist || cache.hasMore === false) return "";
    // Счётчик «(N из M)»: N — сколько войдёт в следующую страницу,
    // M — сколько записей ещё не показано. Остаток неизвестен — без счётчика.
    // Собирается только из чисел — экранирование не требуется.
    const remaining = Number.isFinite(cache.remaining) ? cache.remaining : null;
    const counter = remaining === null ? "" : ` (${Math.min(ARCHIVE_PAGE_SIZE, remaining)} из ${remaining})`;
    return `<button class="secondary full" type="button" data-action="load-archive" data-type="${type}" style="margin-top:10px;">${esc(label)}${counter}</button>`;
  }
  let toastTimer = null;
  let sessionExpired = false;
  let dialogContext = null;
  function partnerMissing() {
    return !appState?.pair?.user_b;
  }
  // Действия, меняющие содержимое пространства. Пока партнёра нет (вышел и
  // не вернулся), они заблокированы — сервер отвечает тем же (PARTNER_ABSENT).
  // Личное остаётся доступным: настройки, акцент, тема, PIN, экспорт, выход.
  const PARTNER_LOCKED_ACTIONS = new Set([
    "add-goal-step", "edit-item", "delete-item", "reopen-item", "done-item",
    "remove-goal-step", "goal-item-done", "goal-item-reopen",
    "movie-watched", "movie-unwatched", "rate-movie", "movie-resume", "movie-resume-clear",
    "group-movie", "group-create", "movie-group-manage", "movie-group-menu",
    "movie-group-add-part", "movie-group-disband",
    "mg-up", "mg-down", "mg-remove", "group-suggest-add",
    "place-visited", "place-unvisited", "trip-visited", "trip-unvisited",
    "deposit-saving", "edit-saving", "daily-done"
  ]);

  // SDK бросает WebAppMethodUnsupported, если метод новее клиента Telegram, —
  // необязательные вызовы гасим, чтобы не валить инициализацию приложения.
  function safeTg(fn) {
    try {
      return fn();
    } catch {
      return undefined;
    }
  }

  // Лёгкая отдача на подтверждённые действия — только там, где результат
  // не очевиден с первого взгляда (отметки, завершения, ритуал дня).
  function haptic(kind = "light") {
    safeTg(() => tg?.HapticFeedback?.impactOccurred?.(kind));
  }

  // ------------------------------------------------------------------
  // Акцентный цвет интерфейса (настройки на вкладке «Наша пара»).
  // Палитры под светлую/тёмную тему; «berry» — дефолт из CSS, он снимает
  // инлайн-переопределения переменных на :root.
  // ------------------------------------------------------------------
  // Последний выбранный акцент — локально, без ожидания /api/state: кружок
  // загрузки при следующем запуске красится в акцент сразу, а не в berry.
  const ACCENT_KEY = "duoplan.accent";
  function storedAccent() {
    try {
      const value = localStorage.getItem(ACCENT_KEY);
      return ACCENT_PALETTES[value] ? value : "";
    } catch { return ""; }
  }
  const ACCENT_PALETTES = {
    berry: { light: "#b85464", dark: "#d97383" },
    sage: { light: "#55766a", dark: "#7ba394" },
    ocean: { light: "#4a6f8f", dark: "#7fa3c0" },
    violet: { light: "#7a5f9e", dark: "#a48cc9" },
    amber: { light: "#9a5a24", dark: "#d3924e" }
  };

  function hexRgb(hex) {
    const value = String(hex || "").replace("#", "");
    const full = value.length === 3 ? value.split("").map(c => c + c).join("") : value;
    if (!/^[0-9a-fA-F]{6}$/.test(full)) return null;
    const num = Number.parseInt(full, 16);
    return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
  }

  function shadeHex(hex, factor) {
    const rgb = hexRgb(hex);
    if (!rgb) return hex;
    return `rgb(${rgb.map(c => Math.max(0, Math.min(255, Math.round(c * factor)))).join(", ")})`;
  }

  // Текст на акцентной заливке (.primary, отмеченный рейтинг, галочка
  // чекбокса группы): WCAG AA требует 4.5:1. В тёмной теме акценты светлые,
  // поэтому белый текст на них не читается — подбираем тёмный вариант.
  // CSS-дефолт --primary-fg задан по теме; здесь он уточняется под палитру.
  const PRIMARY_FG_LIGHT = "#fff";
  const PRIMARY_FG_DARK = "#292524";

  function hexLuminance(hex) {
    const rgb = hexRgb(hex);
    if (!rgb) return null;
    const channel = (v) => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
  }

  function accentPrimaryFg(hex) {
    const lum = hexLuminance(hex);
    if (lum === null) return PRIMARY_FG_LIGHT;
    const lumDark = hexLuminance(PRIMARY_FG_DARK) ?? 0.02;
    const contrastLight = 1.05 / (lum + 0.05);
    const contrastDark = (lum + 0.05) / (lumDark + 0.05);
    return contrastLight >= contrastDark ? PRIMARY_FG_LIGHT : PRIMARY_FG_DARK;
  }

  function applyAccent() {
    const root = document.documentElement;
    const dark = root.dataset.theme === "dark";
    // При старте state ещё не загружен: берём последний выбор из localStorage,
    // чтобы анимация загрузки (кружок над «Открываем ваше пространство…») была
    // в акценте пользователя, а не стандартном berry.
    const key = appState?.user?.accent_color || storedAccent() || "berry";
    if (appState?.user) {
      // Запоминаем актуальный выбор: спиннер следующего запуска стартует в нём.
      try { localStorage.setItem(ACCENT_KEY, key); } catch {}
    }
    // Свотчи в настройках показывают актуальный для темы вариант палитры:
    // в тёмной теме светлый образец выглядел темнее фактического акцента.
    // Синхронизация здесь — applyAccent вызывается и из applyTheme
    // (themeChanged), и из render().
    document.querySelectorAll(".swatch[data-accent]").forEach((el) => {
      const palette = ACCENT_PALETTES[el.dataset.accent];
      if (palette) el.style.background = palette[dark ? "dark" : "light"];
    });
    const names = ["--berry", "--berry-dark", "--berry-soft", "--droplet-border", "--droplet-halo", "--primary-fg"];
    const hex = ACCENT_PALETTES[key]?.[dark ? "dark" : "light"];
    // Палитра капли (цвет подписей) читается из CSS-переменных только в
    // refresh(): хук обязан сработать ПОСЛЕ установки переменных, иначе бары
    // видят старый акцент до перезапуска. Обе ветки выхода завершаются хуком.
    const finish = () => { applyAvatarColors(); navRefreshHook?.(); };
    if (key === "berry" || !hex) {
      for (const name of names) root.style.removeProperty(name);
      finish();
      return;
    }
    const rgb = hexRgb(hex);
    const rgba = (alpha) => `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
    root.style.setProperty("--berry", hex);
    root.style.setProperty("--berry-dark", shadeHex(hex, 0.82));
    root.style.setProperty("--primary-fg", accentPrimaryFg(hex));
    root.style.setProperty("--berry-soft", rgba(dark ? 0.18 : 0.14));
    root.style.setProperty("--droplet-border", dark ? "rgba(255, 255, 255, 0.16)" : rgba(0.24));
    root.style.setProperty("--droplet-halo", rgba(dark ? 0.30 : 0.22));
    finish();
  }

  // Аватары в кнопке пары: у каждого — свой выбранный акцент. Мой цвет — из
  // appState.user, цвет партнёра — из appState.pair.partner_accent (workers
  // state(): users.accent_color). Когда один партнёр меняет акцент, у второго
  // его аватар перекрашивается при следующем обновлении данных — синхронно.
  // themeChanged тоже проходит здесь: applyAccent → applyAvatarColors.
  function paintAvatar(el, key) {
    if (!el) return;
    const dark = document.documentElement.dataset.theme === "dark";
    const hex = key && ACCENT_PALETTES[key]?.[dark ? "dark" : "light"];
    if (!hex) {
      // Нет палитры — возвращаем дефолт из CSS (убираем инлайн-стили).
      // Только background-color: shorthand background стёр бы background-image
      // с фото профиля (paintAvatarSlot), а themeChanged приходит без render().
      el.style.removeProperty("background-color");
      el.style.removeProperty("color");
      return;
    }
    const rgb = hexRgb(hex);
    el.style.backgroundColor = `rgba(${rgb.join(", ")}, ${dark ? 0.18 : 0.14})`;
    el.style.color = hex;
  }

  function applyAvatarColors() {
    const myAccent = appState?.user?.accent_color || "berry";
    const partnerKey = appState?.pair?.partner_accent || "";
    // Слева аватар владельца (name1, role a), справа — партнёра (name2).
    // Если я role b — аватар слева это партнёр, справа я сам.
    const iAmOwner = appState?.pair?.role !== "b";
    paintAvatar(avatarA, iAmOwner ? myAccent : partnerKey);
    paintAvatar(avatarB, iAmOwner ? partnerKey : myAccent);
  }

  // Фото профиля Telegram вместо буквы: ссылка приходит из state (pair.photo1/
  // photo2 и user.photo_url) и всегда свежая — ensureUser обновляет её из
  // initData при каждом открытии приложения. Переключатель «Отображение
  // аватара» выключает фото для всех аватаров, которые видит владелец
  // настройки; буква-фолбэк остаётся тем, у кого фото в Telegram нет.
  function paintAvatarSlot(el, name, fallback, photoUrl) {
    if (!el) return;
    const showPhoto = appState?.user?.show_avatar !== false
      && typeof photoUrl === "string"
      && /^https:\/\//.test(photoUrl);
    if (showPhoto) {
      el.classList.add("has-photo");
      el.style.backgroundImage = `url("${esc(photoUrl)}")`;
      el.textContent = "";
    } else {
      el.classList.remove("has-photo");
      el.style.backgroundImage = "";
      el.textContent = firstLetter(name, fallback);
    }
  }

  // ------------------------------------------------------------------
  // Прогрев аватаров к моменту показа пилюли
  // ------------------------------------------------------------------
  // Кнопка пары появляется одновременно с главным экраном, а background-image
  // начинает грузиться только у ВИДИМОГО элемента: пользователь успевал
  // увидеть цветную подложку, и только потом поверх «доезжало» фото — это и
  // было мерцание при каждом открытии. Поэтому фото качаем, пока на экране
  // ещё «Открываем ваше пространство…», и ждём decode(): к моменту показа
  // картинка уже в памяти WebView и рисуется первым же кадром. Буквы и
  // акцентные цвета красятся там же — до unhide пилюли, поэтому и буквенный
  // вариант не перекрашивается на глазах.
  const AVATAR_PRELOAD_TIMEOUT_MS = 1500;
  // url → Promise<boolean>: одна и та же ссылка не качается повторно
  // (минутный refresh, смена темы, повторные render()).
  const avatarPreloads = new Map();
  // Фото меняются редко — старые записи не копим на весь сеанс.
  const AVATAR_PRELOAD_CACHE_LIMIT = 8;

  // Ссылки, которые реально попадут в слоты при этом state: ровно та же
  // выборка, что у paintAvatarSlot (флаг показа, https, наличие партнёра).
  function avatarPhotoUrls(state) {
    const pair = state?.pair;
    if (!pair || !state?.user?.gender || state.user.show_avatar === false) return [];
    const role = pair.role === "b" ? "b" : "a";
    return [
      role === "a" ? state.user.photo_url : pair.photo1,
      pair.user_b ? (role === "b" ? state.user.photo_url : pair.photo2) : null
    ].filter((url) => typeof url === "string" && /^https:\/\//.test(url));
  }

  function preloadAvatarPhoto(url) {
    let task = avatarPreloads.get(url);
    if (task) return task;
    if (avatarPreloads.size >= AVATAR_PRELOAD_CACHE_LIMIT) avatarPreloads.clear();
    task = new Promise((resolve) => {
      try {
        const img = new Image();
        // decode() ждёт не только загрузку, но и декодирование: без него
        // background-image мог мигнуть пустым кругом на первом кадре.
        const ready = () => {
          if (typeof img.decode === "function") img.decode().then(() => resolve(true), () => resolve(true));
          else resolve(true);
        };
        img.onload = ready;
        img.onerror = () => resolve(false);
        img.src = url;
      } catch {
        // WebView без Image: прогревать нечем — рисуем как раньше.
        resolve(false);
      }
    }).then((ok) => {
      // Неудачу не кэшируем — следующее открытие попробует снова.
      if (!ok) avatarPreloads.delete(url);
      return ok;
    });
    avatarPreloads.set(url, task);
    return task;
  }

  // Ждём картинки не дольше timeout: медленный CDN не должен держать экран
  // загрузки — тогда фото доедет уже в интерфейсе, как раньше.
  function waitAtMost(promise, ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      promise.then(
        () => { clearTimeout(timer); resolve(true); },
        () => { clearTimeout(timer); resolve(false); }
      );
    });
  }

  // Слоты красятся в одном месте: и прогрев до первого render(), и
  // syncTopControls — иначе фото/буква/акценты рисовались бы по-разному.
  function paintPairAvatars() {
    const pair = appState?.pair;
    if (!pair || !appState?.user?.gender) return;
    const role = pair.role === "b" ? "b" : "a";
    applyAvatarColors();
    // Моё фото — user.photo_url (если я владелец — слот A, иначе слот B),
    // фото партнёра — соответствующий photo1/photo2 из state.
    paintAvatarSlot(avatarA, pair.name1, "А", role === "a" ? appState.user.photo_url : pair.photo1);
    paintAvatarSlot(avatarB, pair.name2, "Б", pair.user_b ? (role === "b" ? appState.user.photo_url : pair.photo2) : null);
    if (!pair.user_b) avatarB.textContent = "+";
  }

  // Полная подготовка пилюли: буквы и акценты в DOM + фото в памяти WebView.
  // Вызывается до первого render() (кнопка ещё скрыта) и перед перерисовкой,
  // которая может принести новое фото.
  async function preloadPairAvatars(timeout = AVATAR_PRELOAD_TIMEOUT_MS) {
    // Пока пилюля скрыта (старт приложения), буквы и акценты красим сразу:
    // к моменту показа в слотах уже финальный вид. Если пилюля на экране
    // (минутный refresh), промежуточное состояние не показываем — ждём фото
    // и красим один раз, иначе на глазах менялись бы буква, цвет и фото.
    const pillHidden = !pairButton || pairButton.hidden;
    if (pillHidden) paintPairAvatars();
    const urls = [...new Set(avatarPhotoUrls(appState))];
    if (!urls.length) return;
    try {
      await waitAtMost(Promise.all(urls.map(preloadAvatarPhoto)), timeout);
    } catch {
      // Прогрев — оптимизация, а не условие запуска: любой сбой просто
      // оставляет прежнее поведение (фото доедет уже в интерфейсе).
      return;
    }
    // Фото в кэше — перекрашиваем слоты, чтобы background-image встал сразу.
    paintPairAvatars();
  }

  // Фон WebView в Telegram — это то, что видно за краями документа при
  // отскоке прокрутки (и в полноэкранном режиме под шапкой). Ключ "bg_color"
  // отдаёт цвет темы Telegram: в тёмной теме это чёрный, в светлой — белый,
  // а у приложения свой --bg. На длинном свайпе из-за этого появлялись
  // полосы другого цвета. Берём фактический цвет приложения.
  function themeBackground() {
    const value = window.getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
    return /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i.test(value) ? value : null;
  }

  // Тема и акцент меняют CSS-переменные, а капля читает их при refresh().
  // Крючок нужен потому, что applyTheme вызывается раньше, чем создаётся
  // liquidNav (обращение к const до инициализации — ReferenceError).
  let navRefreshHook = null;

  function applyTheme() {
    // Выбранная тема перекрывает системную: "dark"/"light" форсируются.
    const pref = themePref();
    const scheme = pref === "system"
      ? (tg?.colorScheme || (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"))
      : pref;
    document.documentElement.dataset.theme = scheme === "dark" ? "dark" : "light";
    // Цвет читаем после смены темы: --bg уже пересчитан.
    const background = themeBackground();
    // В полноэкранном режиме шапка Telegram прозрачная — сообщаем цвет,
    // чтобы системный статус-бар подстраивался под тему приложения.
    if (tg) {
      safeTg(() => tg.setHeaderColor(background || "bg_color"));
      safeTg(() => tg.setBackgroundColor(background || "bg_color"));
    }
    // Обычный браузер: адресная строка и системная панель красятся тем же цветом.
    if (background) {
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute("content", background);
    }
    applyAccent();
    navRefreshHook?.();
  }

  if (tg) {
    tg.ready();
    tg.expand();
    applyTheme();
    tg.onEvent?.("themeChanged", applyTheme);
    // Класс tg-fullscreen (тоггл на fullscreenChanged, Bot API 8.0+) убран:
    // правила для него в app.css не осталось, тоггл был мёртвым кодом.
    // Safe-area закрыта CSS-переменными — полноэкранный режим работает и без него.
    // Свайп вниз сворачивает мини-апп — отключаем: сворачивание только кнопкой
    // закрытия, случайный жест не должен сворачивать приложение (Bot API 7.7+).
    safeTg(() => tg.disableVerticalSwipes());
    safeTg(() => tg.requestFullscreen());
  } else {
    applyTheme();
  }

  // ------------------------------------------------------------------
  // Иконка на домашний экран (Bot API 8.0+) и закрытие в полноэкранном режиме
  // ------------------------------------------------------------------
  const HS_ADDED_KEY = "duoplan.homescreenAdded";
  // Пароль на вход: 4 цифры, хранится только на этом устройстве.
  const PIN_KEY = "duoplan.pin";
  let appUnlocked = false;
  function storedPin() {
    try {
      const value = String(localStorage.getItem(PIN_KEY) || "");
      return /^\d{4}$/.test(value) ? value : "";
    } catch { return ""; }
  }
  // Пароль заметок: отдельный 4-значный код для личных заметок. Задаётся
  // независимо от пароля на вход — один без другого работает. Так же, как
  // пароль на вход, живёт только в localStorage этого устройства.
  const NOTES_PIN_KEY = "duoplan.notesPin";
  function storedNotesPin() {
    try {
      const value = String(localStorage.getItem(NOTES_PIN_KEY) || "");
      return /^\d{4}$/.test(value) ? value : "";
    } catch { return ""; }
  }
  // Предпочтение темы: "system" | "dark" | "light" (по умолчанию — как в системе).
  const THEME_KEY = "duoplan.theme";
  function themePref() {
    try {
      const value = localStorage.getItem(THEME_KEY);
      return value === "dark" || value === "light" ? value : "system";
    } catch { return "system"; }
  }
  let homeScreenStatus = null;
  function syncHomeScreenButton(status) {
    if (status) homeScreenStatus = status;
    if (!homeScreenButton) return;
    let storedAdded = false;
    try { storedAdded = localStorage.getItem(HS_ADDED_KEY) === "1"; } catch {}
    // unknown — клиент не смог определить статус: кнопку всё равно показываем,
    // повторный вызов addToHomeScreen безопасен. Показ — только на экране «Наша пара»,
    // на остальных вкладках прячем.
    const knownAdded = storedAdded || homeScreenStatus === "added";
    homeScreenButton.hidden = knownAdded
      || (homeScreenStatus !== "missed" && homeScreenStatus !== "unknown")
      || currentTab !== "pair";
  }
  if (tg?.addToHomeScreen) {
    tg.onEvent?.("homeScreenChecked", (data) => syncHomeScreenButton(data?.status));
    tg.onEvent?.("homeScreenAdded", () => {
      try { localStorage.setItem(HS_ADDED_KEY, "1"); } catch {}
      syncHomeScreenButton("added");
    });
    safeTg(() => tg.checkHomeScreenStatus((data) => syncHomeScreenButton(data?.status)));
    homeScreenButton.addEventListener("click", () => {
      safeTg(() => tg.addToHomeScreen());
      // Статус мог быть unknown — переспрашиваем после системного диалога.
      safeTg(() => tg.checkHomeScreenStatus((data) => syncHomeScreenButton(data?.status)));
    });
  }

  function esc(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // ------------------------------------------------------------------
  // Telegram-разметка в текстах (жирный/курсив/подчёркнутый/зачёркнутый/
  // спойлер/цитата). Разметка хранится прямо в тексте поля теми же
  // маркерами, что и в Telegram: **ж**, _к_, __ч__, ~~з~~, ||спойлер||,
  // строки «> » — цитата. Сначала экранируем всё, затем наклеиваем теги из
  // фиксированного набора — произвольный HTML в поля не пройдёт никогда.
  // Спойлер раскрывается тапом, цитата красится акцентным цветом (CSS).
  // ------------------------------------------------------------------
  const RICH_TOKENS = [["**", "b", ""], ["__", "u", ""], ["||", "span", "rich-spoiler"], ["~~", "s", ""], ["_", "i", ""]];

  function richInline(escaped) {
    const out = [];
    const stack = [];
    let i = 0;
    while (i < escaped.length) {
      const token = RICH_TOKENS.find(([t]) => escaped.startsWith(t, i));
      if (token) {
        const [tok, tag, cls] = token;
        // Балансировка как в HTML: закрывающий маркер закрывает и все вложенные
        // в него элементы — интерливинг «__а _б__ в_» не ломает структуру тегов.
        const openIndex = stack.map(item => item.tok).lastIndexOf(tok);
        if (openIndex !== -1) {
          for (let s = stack.length - 1; s >= openIndex; s--) out.push(stack[s].cls ? "</span>" : `</${stack[s].tag}>`);
          stack.length = openIndex;
        } else {
          out.push(cls ? `<span class="${cls}" data-spoiler>` : `<${tag}>`);
          stack.push({ tok, tag, cls });
        }
        i += tok.length;
        continue;
      }
      out.push(escaped[i++]);
    }
    while (stack.length) {
      const top = stack.pop();
      out.push(top.cls ? "</span>" : `</${top.tag}>`);
    }
    return out.join("");
  }

  function renderRichText(raw) {
    const lines = esc(raw).split("\n");
    const out = [];
    let quote = null;
    const flushQuote = () => {
      if (!quote) return;
      out.push(`<blockquote class="rich-quote">${quote.map(richInline).join("\n")}</blockquote>`);
      quote = null;
    };
    for (const line of lines) {
      if (line.startsWith("&gt; ")) { (quote ??= []).push(line.slice(5)); continue; }
      if (line === "&gt;") { (quote ??= []).push(""); continue; }
      flushQuote();
      out.push(richInline(line));
    }
    flushQuote();
    return out.join("\n");
  }

  // Ссылка приходит из базы: сервер проверяет схему при записи, но старые
  // записи и данные из бота могли попасть туда без проверки. Открываем только
  // http(s) — javascript:/data: в window.open недопустимы.
  function openExternal(url) {
    let parsed = null;
    try {
      parsed = new URL(String(url || ""));
    } catch {
      parsed = null;
    }
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
      showToast("Ссылка некорректна");
      return;
    }
    window.open(parsed.href, "_blank", "noopener");
  }

  // Даты всегда в виде дд.мм.гггг, независимо от ISO-хранения в базе.
  function formatDay(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? ""));
    return m ? `${m[3]}.${m[2]}.${m[1]}` : String(value ?? "");
  }

  // Unix timestamp (seconds) → дд.мм.гггг — в ЛИЧНОМ поясе зрителя: отметка
  // «выполнено/посещено» — момент из прошлого, каждому понятно в его часах.
  // Якоря событий (planTarget и др.) остаются в поясе пары.
  function formatTimestamp(ts) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return "";
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: viewerTimeZone(), year: "numeric", month: "2-digit", day: "2-digit"
    }).formatToParts(new Date(n * 1000));
    const get = (type) => parts.find((part) => part.type === type)?.value;
    if (!get("year")) return "";
    return `${get("day")}.${get("month")}.${get("year")}`;
  }

  function firstLetter(name, fallback = "Д") {
    const clean = String(name ?? "").trim();
    return clean ? Array.from(clean)[0].toUpperCase() : fallback;
  }

  // Уведомление всегда рисуется в активном слое: при открытом окне — внутри
  // его top-layer, иначе — в body. Один и тот же элемент сохраняет текст и
  // таймер при переезде, поэтому «Номер скопирован» из окна контакта теперь
  // виден над блюром, а после закрытия окна остаётся на обычном месте.
  function syncToastLayer() {
    if (!toastEl) return;
    const host = dialog?.open ? dialog : toastHome;
    if (!host || toastEl.parentElement === host) return;
    host.appendChild(toastEl);
  }

  let toastStickyActive = false;
  let toastPending = null;

  function showToast(message, { sticky = false, tone = "info" } = {}) {
    if (!toastEl || !message) return;
    // Важный sticky-тост (истёкшая сессия, лимит запросов) не перетирается
    // обычным сообщением: оно подождёт своей очереди.
    if (toastStickyActive && !sticky && message !== toastEl.textContent) {
      toastPending = { message, tone };
      return;
    }
    syncToastLayer();
    toastEl.setAttribute("role", tone === "error" ? "alert" : "status");
    toastEl.textContent = message;
    toastEl.hidden = false;
    toastStickyActive = Boolean(sticky);
    clearTimeout(toastTimer);
    if (!sticky) {
      // Длинные сообщения (URL-фолбэки копирования, счётчики экспорта)
      // не должны исчезать до прочтения — время растёт с длиной текста.
      toastTimer = setTimeout(() => {
        toastEl.hidden = true;
        if (toastPending) {
          const next = toastPending;
          toastPending = null;
          showToast(next.message, { tone: next.tone });
        }
      }, Math.min(1500 + message.length * 20, 6000));
    }
  }

  // HttpError несёт готовый русский текст, но не у всех кодов сказано,
  // что делать дальше. Подсказки добавляются к сообщению только для известных
  // кодов (аудит 2026-11-23, п. 5.1): остальные ошибки показываются как есть.
  const API_ERROR_HINTS = {
    LAST_GOAL_ITEM: "Сначала добавьте новый пункт — цель без пунктов оставить нельзя.",
    GOAL_ITEMS_LIMIT: "В одной цели слишком много пунктов. Разбейте её на несколько целей.",
    INVALID_SAVING_CHOICE: "Оставьте только одно поле: выберите существующую копилку или создайте новую.",
    SAVING_FULL: "В этой копилке уже накоплена вся сумма. Увеличьте цель в редактировании копилки.",
    TARGET_BELOW_COLLECTED: "Цель не может быть меньше уже накопленной суммы. Введите большее значение.",
    JOIN_RATE_LIMITED: "Слишком много попыток ввести код. Подождите немного и попробуйте снова.",
    PAIR_RESERVED: "Этот старый код уже не действует. Попросите партнёра создать новый код приглашения.",
    GENDER_IMMUTABLE: "Пол выбирается один раз при первом входе и потом не меняется.",
    NO_PAIR: "Сначала создайте общее пространство или присоединитесь к партнёру по коду.",
    PARTNER_ABSENT: "Партнёр вышел из пространства. Изменения станут доступны после его возвращения.",
    UNAUTHORIZED: "Сессия Telegram истекла. Закройте Mini App и откройте его заново.",
    FORBIDDEN: "У вас нет доступа к этому действию. Если это ошибка, попробуйте открыть Mini App заново.",
    NOT_FOUND: "Запись уже удалена или недоступна. Обновите экран и попробуйте снова.",
    INVALID_TITLE: "Введите название записи.",
    INVALID_NAME: "Введите название.",
    INVALID_DATE: "Проверьте дату: она указана неверно.",
    INVALID_TIME: "Проверьте время. Укажите его в формате ЧЧ:ММ.",
    INVALID_ID: "Не удалось определить запись. Закройте окно и откройте его заново.",
    INVALID_ARCHIVE_TYPE: "Этот раздел архива сейчас недоступен.",
    EMPTY_SETTINGS: "Вы ничего не изменили — сохранять нечего.",
    INVALID_SETTING: "Проверьте выбранное значение настройки.",
    TRIGGER_MAINTENANCE: "Приложение обновляется. Подождите минуту и повторите действие.",
    PRIVATE_BOT: "Это приватное приложение. Откройте приглашение от владельца.",
    PRIVATE_BOT_MISCONFIGURED: "Приложение временно недоступно из-за настройки доступа. Сообщите владельцу.",
    INVALID_TAGS: "Проверьте теги: каждый должен быть обычным словом или короткой фразой.",
    TAG_TOO_LONG: "Один из тегов слишком длинный. Сократите его до 40 символов.",
    TOO_MANY_TAGS: "Слишком много тегов. Оставьте не больше 30.",
    INVALID_TAG_FILTER: "Один из выбранных тегов больше не существует. Обновите фильтр поиска.",
    INVALID_EXTENSION_FILTER: "Выбран неподдерживаемый формат файла. Обновите фильтр поиска.",
    INVALID_KIND_FILTER: "Выбран неподдерживаемый вид файла. Обновите фильтр поиска.",
    INVALID_ATTACHMENT_FILTER: "Проверьте фильтр вложений и попробуйте снова.",
    INVALID_SEARCH_DATE: "Проверьте дату в фильтре поиска.",
    INVALID_SEARCH_RANGE: "Дата начала не может быть позже даты окончания.",
    INVALID_CURSOR: "Список результатов устарел. Обновите поиск.",
    INVALID_CONTEXT: "Экран устарел. Закройте окно и откройте его заново.",
    CONFIRM_REQUIRED: "Нужно подтвердить действие.",
    VAULT_EXISTS: "Хранилище уже создано. Разблокируйте его мастер-паролем.",
    VAULT_NOT_FOUND: "Хранилище ещё не создано. Сначала задайте мастер-пароль.",
    VAULT_INVALID_FIELD: "Не удалось сохранить данные хранилища. Обновите страницу и попробуйте снова.",
    INVALID_VAULT_BODY: "Не удалось сохранить данные хранилища. Попробуйте ещё раз.",
    INVALID_KDF: "Не удалось настроить шифрование. Обновите приложение и попробуйте снова.",
    INVALID_KDF_PARAMS: "Не удалось настроить шифрование. Обновите приложение и попробуйте снова.",
    INVALID_SALT: "Не удалось настроить шифрование. Попробуйте ещё раз.",
    INVALID_WRAPPED_DEK: "Не удалось надёжно сохранить ключ шифрования. Попробуйте ещё раз.",
    INVALID_IV: "Не удалось надёжно зашифровать данные. Попробуйте ещё раз.",
    INVALID_RECOVERY: "Не удалось сохранить ключ восстановления. Попробуйте ещё раз.",
    INVALID_FORMAT: "Приложение устарело и не понимает формат хранилища. Обновите Mini App.",
    INVALID_CIPHERTEXT: "Не удалось сохранить запись. Проверьте размер данных и попробуйте снова.",
    PHOTO_SCHEMA_PENDING: "Хранилище файлов обновляется. Подождите минуту и повторите загрузку.",
    PHOTO_NOT_FOUND: "Файл уже удалён или недоступен.",
    ATTACHMENT_NOT_FOUND: "Вложение уже удалено или недоступно.",
    PHOTO_RANGE_INVALID: "Не удалось загрузить часть файла. Попробуйте скачать файл ещё раз.",
    PHOTO_STORAGE_CORRUPTED: "Файл повреждён и не может быть прочитан. Загрузите его заново.",
    INVALID_PHOTO: "Этот файл не подходит как фото. Выберите изображение JPG, PNG, WebP, GIF или HEIC.",
    INVALID_ATTACHMENT: "Этот файл не поддерживается. Проверьте формат и попробуйте снова.",
    BODY_TOO_LARGE: "Данные получились слишком большими. Уменьшите объём и попробуйте снова.",
    RATE_LIMITED: "Слишком много действий подряд. Подождите минуту и повторите.",
    INTERNAL_ERROR: "Сервер временно не смог выполнить действие. Попробуйте ещё раз через минуту."
  };

  function friendlyServerText(message) {
    const text = String(message || "").trim();
    if (!text) return "";
    if (/^Не удалось выполнить запрос\.?/i.test(text)) return "";
    if (/^(Failed to fetch|NetworkError|Load failed|TypeError)/i.test(text)) return "";
    if (/SQLITE|no such table|syntax error|Cannot read|undefined is not|is not a function|Internal Server Error/i.test(text)) return "";
    return text;
  }

  function apiErrorMessage(error) {
    const status = Number(error?.status || 0);
    const code = error?.code || "";
    const hint = API_ERROR_HINTS[code];
    const requestId = error?.requestId || (String(error?.message || "").match(/Код запроса:\s*([a-z0-9-]+)/i)?.[1] || "");
    const technical = !status && !code;
    if (technical || /Failed to fetch|NetworkError|Load failed/i.test(String(error?.message || ""))) {
      return "Нет связи с сервером. Проверьте интернет и попробуйте ещё раз.";
    }
    if (status === 401) return "Сессия истекла. Закройте Mini App и откройте его заново.";
    if (status === 429) return "Слишком много запросов подряд. Подождите минуту и попробуйте снова.";
    if (status === 413) return "Данные слишком большие для отправки. Уменьшите файл и попробуйте снова.";
    if (status >= 500) {
      return "Сервер временно не смог выполнить действие. Попробуйте ещё раз через минуту." + (requestId ? ` Если не поможет, код для поддержки: ${requestId}` : "");
    }
    const base = friendlyServerText(error?.message);
    if (code === "INTERNAL_ERROR" && !base) {
      return hint + (requestId ? ` Код для поддержки: ${requestId}` : "");
    }
    if (!base) return hint || "Не удалось выполнить действие. Попробуйте ещё раз.";
    if (!hint || base.includes(hint)) return base;
    return `${base} ${hint}`;
  }

  // 401 нельзя глотать в фоне: иначе интерфейс молча показывает устаревшие
  // данные, пока следующее действие не упадёт коротким тостом. Сообщение об
  // истёкшей сессии держим на экране до перезапуска приложения.
  function handleRequestError(error) {
    if (error?.status === 401) {
      sessionExpired = true;
      showToast(apiErrorMessage(error), { sticky: true, tone: "error" });
      return;
    }
    if (error?.status === 429 || error?.code === "RATE_LIMITED") {
      // Тост о лимите уже показан с backoff-ом в request().
      noteRateLimited();
      return;
    }
    // HTTP-ошибки несут готовый русский текст; остальное (TypeError и т.п.)
    // наружу не показываем — сырой машинный текст только пугает.
    showToast(apiErrorMessage(error), { tone: "error" });
  }

  // 429: не спамим повторами и не показываем общий текст «Не удалось».
  // Один sticky-тост с обратным отсчётом, затем мягкое «Можно продолжать».
  const RATE_LIMIT_BACKOFF_MS = 45000;
  let rateLimitedUntil = 0;
  function noteRateLimited() {
    const until = Date.now() + RATE_LIMIT_BACKOFF_MS;
    if (rateLimitedUntil && until - rateLimitedUntil < 5000) return;
    rateLimitedUntil = until;
    showToast("Слишком много запросов. Подождите немного — лимит скоро сбросится.", { sticky: true });
    const waitMs = Math.max(1000, until - Date.now());
    setTimeout(() => {
      if (rateLimitedUntil !== until) return;
      rateLimitedUntil = 0;
      showToast("Можно продолжать");
    }, waitMs);
  }

  // Ошибка сабмита показывается в форме (#dialog-error), чтобы текст был
  // рядом с полями; тост тоже виден поверх окна после syncToastLayer.
  // Тот же фильтр текста, что в handleRequestError; 401 помечает сессию.
  function showDialogError(error) {
    if (!dialogError) return;
    if (error?.status === 401) {
      sessionExpired = true;
      showToast(apiErrorMessage(error), { sticky: true });
    }
    dialogError.textContent = apiErrorMessage(error);
    dialogError.hidden = false;
  }

  function hideDialogError() {
    if (dialogError) {
      dialogError.hidden = true;
      dialogError.textContent = "";
    }
  }

  // Зависший запрос (плохая сеть, «спящий» воркер) раньше держал спиннер
  // вечно: пользователь не понимал, идёт ли сохранение.
  const REQUEST_TIMEOUT_MS = 20000;

  // Telegram Serverless: Mini App вызывает единственный endpoint `api` через
  // официальный мост — initData подставляет и проверяет платформа. Fetch-ветка
  // ниже остаётся запасным путём (браузер вне Telegram и тестовые стенды).
  function serverlessRequest(serverless, path, options, timezone) {
    const [pathname, queryString = ""] = String(path).split("?");
    const query = {};
    for (const part of queryString.split("&")) {
      if (!part) continue;
      const index = part.indexOf("=");
      const key = decodeURIComponent(index >= 0 ? part.slice(0, index) : part);
      const value = decodeURIComponent(index >= 0 ? part.slice(index + 1) : "");
      query[key] = value;
    }
    const input = {
      path: pathname,
      method: options.method || "GET",
      query,
      timezone,
    };
    if (options.body !== undefined) input.body = options.body;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) {
          reject(error);
          return;
        }
        resolve(result ?? {});
      };
      const timer = setTimeout(() => {
        const error = new Error("Сервер не ответил. Попробуйте ещё раз.");
        error.status = 0;
        error.timeout = true;
        finish(error);
      }, REQUEST_TIMEOUT_MS);
      try {
        serverless.call("api", input, (err, result) => {
          if (!err) {
            finish(null, result);
            return;
          }
          const parameters = err.parameters || {};
          const rawMessage = String(err.message || err.description || "");
          const status = Number(parameters.status) || Number(err.status)
            || (err.type === "ENDPOINT_ERROR" ? 400 : 500);
          const serverlessType = String(err.type || "");
          const payloadTooLarge = status === 413 || /payload.*too large|request entity too large|too large/i.test(rawMessage) || serverlessType === "REQUEST_TOO_LARGE";
          // Only an explicit platform payload/size rejection may trigger the
          // chunked fallback; errors without requestId are not all platform
          // rejections (timeouts, network failures and endpoint errors differ).
          const platformRejected = payloadTooLarge && !parameters.requestId && serverlessType !== "ENDPOINT_ERROR";
          const network = /network|failed to fetch|load failed/i.test(rawMessage) && !parameters.requestId;
          let message = rawMessage || "Не удалось выполнить запрос";
          if (status === 0 || network) {
            message = "Нет соединения с сервером. Проверьте интернет и попробуйте ещё раз.";
          } else if (payloadTooLarge) {
            message = "Запрос слишком большой для сервера. Попробуйте ещё раз.";
          } else if (platformRejected && /server error|internal server/i.test(rawMessage)) {
            message = "Платформа отклонила запрос до сервера. Попробуйте ещё раз.";
          } else if (serverlessType !== "ENDPOINT_ERROR" && /server error|internal server/i.test(rawMessage)) {
            message = "Ошибка сервера. Попробуйте ещё раз.";
          }
          if (parameters.requestId && !message.includes("Код запроса:")) message += ` Код запроса: ${parameters.requestId}`;
          const error = new Error(message);
          error.status = status;
          error.code = parameters.code;
          error.requestId = parameters.requestId;
          error.platformRejected = platformRejected;
          error.timeout = false;
          error.network = network;
          error.serverlessType = serverlessType;
          finish(error);
        });
      } catch (error) {
        error.status = error.status || 0;
        finish(error);
      }
    });
  }

  async function request(path, options = {}) {
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/Moscow";
    const serverless = tg?.Serverless;
    if (path.startsWith("/api/") && serverless && typeof serverless.call === "function") {
      try {
        return await serverlessRequest(serverless, path, options, timezone);
      } catch (error) {
        if (error?.status === 429 || error?.code === "RATE_LIMITED") noteRateLimited();
        throw error;
      }
    }
    const headers = {
      "x-telegram-init-data": tg?.initData || "",
      "x-timezone": timezone,
      ...(options.body ? { "content-type": "application/json" } : {})
    };
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;
    const timeoutError = () => {
      const error = new Error("Сервер не ответил. Попробуйте ещё раз.");
      error.status = 0;
      return error;
    };
    try {
      let response;
      try {
        response = await fetch(path, {
          method: options.method || "GET",
          headers,
          body: options.body ? JSON.stringify(options.body) : undefined,
          signal: controller ? controller.signal : undefined
        });
      } catch (error) {
        // Таймаут на этапе ожидания заголовков.
        if (error?.name === "AbortError") throw timeoutError();
        throw error;
      }
      let payload;
      try {
        // fetch резолвится на заголовках, а тело может зависнуть: AbortController
        // и таймер обязаны жить до конца чтения (аудит 2026-11-11, P2), иначе
        // интерфейс остаётся в ожидании после заявленных 20 секунд.
        payload = await response.json();
      } catch (error) {
        if (error?.name === "AbortError") throw timeoutError();
        // Не-JSON или пустое тело — как раньше, считаем пустым объектом.
        payload = {};
      }
      if (!response.ok) {
        let message = payload.error || payload.message || `Ошибка ${response.status}`;
        if (payload.requestId && !message.includes("Код запроса:")) message += ` Код запроса: ${payload.requestId}`;
        const error = new Error(message);
        error.status = response.status;
        error.code = payload.code;
        error.requestId = payload.requestId;
        if (response.status === 429 || payload.code === "RATE_LIMITED") noteRateLimited();
        throw error;
      }
      return payload;
    } finally {
      // Общий finally: reject по таймауту снимает таймер и даёт вызывающим
      // (loadArchivePage и др.) сбросить cache.loading/button.disabled.
      if (timer) clearTimeout(timer);
    }
  }

  // ------------------------------------------------------------------
  // Нижняя навигация: жидкая стеклянная капля (public/nav.js)
  // ------------------------------------------------------------------
  // Модуль владеет геометрией и жестом, но не переключает страницы: о цели он
  // сообщает через onCommit, а дальше работает существующий switchTab.
  const liquidNav = window.createLiquidNav
    ? window.createLiquidNav({
        nav: bottomNav,
        svg: navDroplet,
        path: document.getElementById("nav-droplet-path"),
        items: navButtons,
        onCommit: (tab) => switchTab(tab, true, true)
      })
    : null;

  // Единственная точка управления каплей для остального кода приложения.
  function updateDroplet(targetTab, animate = true) {
    if (!liquidNav) return;
    liquidNav.setActive(targetTab, animate);
  }

  // Смена темы/акцента перечитывает цвета вкладок внутри nav.js —
  // и в главном баре, и в переключателе вишлиста.
  navRefreshHook = () => {
    liquidNav?.refresh();
    segSwitch?.refresh();
    wishSwitch?.refresh();
    goalsSwitch?.refresh();
    movieSwitch?.refresh();
    plansSwitch?.refresh();
  };

  // ------------------------------------------------------------------
  // Встроенная шапка вкладки (прямо над элементами на странице)
  // ------------------------------------------------------------------
  function renderTabHeader(tabKey) {
    const meta = TAB_META[tabKey] || TAB_META.home;
    const pair = appState?.pair;
    let subtitle = meta.sub || "";
    if (tabKey === "home" && pair) {
      // Только имена: очки пары уже показывает карточка ниже — дублировать
      // их в подзаголовке незачем.
      subtitle = pair.user_b ? `${pair.name1} и ${pair.name2}` : `${pair.name1} · ожидание партнёра`;
    }
    return `
      <header class="tab-header">
        <h1 class="tab-header-title">${esc(meta.title)}</h1>
        ${subtitle ? `<p class="tab-header-sub">${esc(subtitle)}</p>` : ""}
      </header>
    `;
  }

  function syncTopControls() {
    // Видимость кнопки «на главный экран» зависит и от вкладки (только «Наша
    // пара»), и от статуса клиента — пересинхронизируем на каждом рендере.
    syncHomeScreenButton();
    const pair = appState?.pair;
    const isSubScreen = currentTab !== "home";
    const viewerOpen = Boolean(photoViewerState);
    // Собственная кнопка «Назад» не используется: навигация идёт через
    // системную tg.BackButton (на главной она скрыта, чтобы показывалась
    // кнопка закрытия приложения). Открытый просмотр фото — отдельный шаг
    // навигации: «Назад» закрывает его, не закрывая вкладку или диалог.
    if (tg?.BackButton) {
      if (isSubScreen || viewerOpen) tg.BackButton.show();
      else tg.BackButton.hide();
    }

    if (!pair || !appState?.user?.gender) {
      pairButton.hidden = true;
      if (searchButton) searchButton.hidden = true;
      bottomNav.hidden = true;
      return;
    }

    // Слоты красим ДО показа кнопки: пилюля появляется уже с фото, буквами
    // и акцентами — к этому моменту они прогреты на экране загрузки.
    paintPairAvatars();
    pairButton.hidden = false;
    if (searchButton) searchButton.hidden = !(currentTab === "memories" && memoriesView === "memories" && diaryView === "memories");
    // Панель могла быть скрыта в момент инициализации (нет пары) — размеры
    // появились только сейчас, поэтому пересчитываем геометрию капли.
    // Только на переходе «скрыта → показана»: иначе refresh() на каждом
    // рендере сбрасывал бы незавершённую анимацию капли.
    const wasHidden = bottomNav.hidden;
    bottomNav.hidden = false;
    if (wasHidden) liquidNav?.refresh();
  }

  function switchTab(tab, pushScroll = true) {
    if (tab !== currentTab) {
      currentTab = tab;
      if (TAB_ORDER.includes(tab)) {
        updateDroplet(tab, true);
      }
    }
    render();
    if (pushScroll) {
      window.scrollTo({ top: 0, behavior: "instant" });
    }
  }

  // dp_*-ссылки из уведомлений бота (form_action/navigation, план
  // duoplan_notification_actions): в query только тип цели, дата и
  // числовой id — имён, дозировок и прочих данных в ссылке нет.
  function applyDeepLink() {
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get("dp_v") !== "1") return;
      const target = params.get("dp_target");
      const day = params.get("dp_day") || "";
      const validDay = /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
      if (target === "cycle_diary") {
        if (appState?.pair) {
          // «Наша пара» — верхний раздел приложения: без смены currentTab
          // первый render() показывал главную, а Фло оставался только в
          // состоянии, и кнопка «Записать день» вела не на тот экран
          // (DP-REPEAT-001). Нижняя навигация не трогается: как и при обычном
          // открытии «Нашей пары» с главной, подсвеченной остаётся главная.
          currentTab = "pair";
          pairView = "flo";
          floView = "today";
          if (validDay) floSelectedDate = validDay;
        }
      }
    } catch {
      // Битая ссылка не должна ломать запуск приложения.
    }
  }

  function goBack() {
    // Просмотр фотографии — верхний слой: первый «Назад» закрывает его,
    // не закрывая открытое под ним окно записи и не уходя с вкладки.
    if (photoViewerState) {
      closePhotoViewer();
      return;
    }
    // Открытое окно — первый «Назад» закрывает его, вкладка не трогается.
    // Как и тап по фону: окно с изменениями сначала просит подтверждение.
    if (dialog?.open) {
      requestDialogClose();
      return;
    }
    if (currentTab !== "home") {
      switchTab("home");
      return;
    }
    if (tg?.close) tg.close();
  }

  // ------------------------------------------------------------------
  // Живой отсчёт времени для планов и дат
  // ------------------------------------------------------------------
  function pairTimeZone() {
    return appState?.pair?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  }

  // Личный пояс зрителя: users.timezone синхронизируется с устройства каждого
  // партнёра (x-timezone на каждом запросе), поэтому уехавший партнёр видит
  // «сегодня», бактеты «Сегодня/Завтра» и отметки по своим часам. Якоря
  // событий (planTarget, nextOccurrence и др.) остаются в поясе ПАРЫ —
  // у события один абсолютный момент для обоих.
  function viewerTimeZone() {
    return validTimeZoneLite(appState?.user?.timezone) || pairTimeZone();
  }

  // Лёгкая валидация без Intl: полный validTimeZone нужен только на сервере,
  // на клиенте пояс приходит из /api/state и устройства.
  function validTimeZoneLite(value) {
    return typeof value === "string" && value.length > 0 && value.length <= 64 ? value : null;
  }

  function timeZoneOffsetMs(timeZone, date) {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
    });
    const parts = formatter.formatToParts(date);
    const get = (type) => parts.find((part) => part.type === type)?.value || "0";
    const asUtc = Date.UTC(
      Number(get("year")), Number(get("month")) - 1, Number(get("day")),
      // hour12:false в части ICU возвращает "24" в полночь — нормализуем,
      // как localMinutesOfDay (репорт worker.js timeZoneOffsetMs).
      Number(get("hour")) % 24, Number(get("minute")), Number(get("second"))
    );
    return asUtc - date.getTime();
  }

  function makeDateInTimeZone(year, monthIndex, day, hour, minute, timeZone) {
    const tz = timeZone || "UTC";
    const desiredUtc = Date.UTC(year, monthIndex, day, hour, minute, 0, 0);
    function localMatches(utcMs) {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", hour12: false
      }).formatToParts(new Date(utcMs));
      const get = (type) => parts.find((p) => p.type === type)?.value || "0";
      return Number(get("year")) === year &&
        Number(get("month")) === monthIndex + 1 &&
        Number(get("day")) === day &&
        Number(get("hour")) % 24 === hour &&
        Number(get("minute")) === minute;
    }
    let utc = desiredUtc;
    for (let i = 0; i < 3; i++) {
      const offset = timeZoneOffsetMs(tz, new Date(utc));
      const next = desiredUtc - offset;
      if (next === utc) break;
      utc = next;
    }
    if (localMatches(utc)) return new Date(utc);
    const preOffset = timeZoneOffsetMs(tz, new Date(desiredUtc - 24 * 3600000));
    const shifted = desiredUtc - preOffset;
    return new Date(shifted);
  }

  function zonedToday(timeZone) {
    const now = new Date();
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
    const [year, month, day] = parts.split("-").map(Number);
    return new Date(makeDateInTimeZone(year, month - 1, day, 0, 0, timeZone));
  }

  // Ближайшее ежемесячное наступление: первый месяц, где день существует
  // и локальная дата не раньше сегодняшней (зеркало worker.nextMonthlyOccurrenceMs).
  function monthlyNext(day, time) {
    const parts = String(day || "").split("-");
    if (parts.length !== 3) return null;
    const dayOfMonth = Number(parts[2]);
    if (!Number.isFinite(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) return null;
    const tz = pairTimeZone();
    let hours = 12, minutes = 0;
    if (time && /^\d{2}:\d{2}$/.test(time)) {
      const [hh, mm] = String(time).split(":").map(Number);
      if (Number.isFinite(hh) && Number.isFinite(mm)) { hours = hh; minutes = mm; }
    }
    const now = new Date();
    const keyFmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
    const dayFmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "2-digit", day: "2-digit" });
    const todayKey = keyFmt.format(now);
    // BUG-3-02 (аудит 2026-11-23): дата начала — нижняя граница повтора:
    // если она в будущем, поиск начинается с её месяца.
    const sourceKey = /^\d{4}-\d{2}-\d{2}$/.test(String(day || "")) ? String(day) : "";
    let startY = Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric" }).format(now));
    let startM = Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "2-digit" }).format(now));
    if (sourceKey && sourceKey > todayKey) {
      startY = Number(sourceKey.slice(0, 4));
      startM = Number(sourceKey.slice(5, 7));
    }
    for (let offset = 0; offset < 25; offset++) {
      const absolute = startM - 1 + offset;
      const year = startY + Math.floor(absolute / 12);
      const month = absolute % 12;
      const candidate = makeDateInTimeZone(year, month, dayOfMonth, hours, minutes, tz);
      const cp = dayFmt.formatToParts(candidate);
      const cm = Number(cp.find((q) => q.type === "month")?.value);
      const cd = Number(cp.find((q) => q.type === "day")?.value);
      if (cm !== month + 1 || cd !== dayOfMonth) continue;
      const key = keyFmt.format(candidate);
      if (key >= todayKey && (!sourceKey || key >= sourceKey)) return candidate;
    }
    return null;
  }

  // Какой повтор у записи: "month" | "year" | null.
  function taskRepeat(item) {
    if (Number(item?.monthly) === 1) return "month";
    if (Number(item?.yearly) === 1) return "year";
    return null;
  }

  // Ближайшее ежегодное наступление плана (29 февраля пропускается).
  function yearlyNext(day, time) {
    const tz = pairTimeZone();
    const today = zonedToday(tz);
    const currentYear = Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric" }).format(new Date()));
    // BUG-3-02 (аудит 2026-11-23): ежегодный повтор плана не начинается раньше
    // его исходного года.
    const sourceYear = Number(String(day || "").split("-")[0]);
    const startYear = Number.isFinite(sourceYear) ? Math.max(currentYear, sourceYear) : currentYear;
    // PD-DATES-001: одна константа на все поверхности (планы и даты).
    for (let year = startYear; year < startYear + RECURRENCE_YEARS; year++) {
      const candidate = annualDate(day, year, time);
      if (candidate && candidate >= today) return candidate;
    }
    return annualDate(day, startYear, time);
  }

  function planTarget(day, time, repeat = null) {
    if (!day) return null;
    if (repeat === "month") return monthlyNext(day, time);
    if (repeat === "year") return yearlyNext(day, time);
    const [year, month, date] = String(day).split("-").map(Number);
    if (![year, month, date].every(Number.isFinite)) return null;
    const hhmm = time && /^\d{2}:\d{2}$/.test(time) ? time : "23:59";
    const [hours, minutes] = hhmm.split(":").map(Number);
    const tz = pairTimeZone();
    const result = makeDateInTimeZone(year, month - 1, date, hours, minutes, tz);
    return Number.isNaN(result.getTime()) ? null : result;
  }

  // Стабильный tie-break по id: годится и для числовых rowid, и для строковых id.
  function byRowId(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
  }

  // Ключ дедлайна считается один раз на запись: planTarget строит
  // Intl.DateTimeFormat и слишком дорог внутри компаратора на каждое сравнение.
  // Тай-брейк по id повторяет серверную sortByTaskDeadline, чтобы порядок
  // клиента совпадал с /api/state и архивными страницами.
  function sortByTaskDeadline(rows) {
    const decorated = rows.map((row) => ({ row, at: planTarget(row.day, row.time, taskRepeat(row))?.getTime() ?? Infinity }));
    decorated.sort((a, b) => a.at - b.at || byRowId(a.row.id, b.row.id));
    return decorated.map(({ row }) => row);
  }

  // Завершённые приходят из /api/state и архива в порядке completed_at DESC,
  // id DESC. После mergedArchive списки склеиваются без сортировки, поэтому
  // при гонках/частичной ревалидации порядок мог ломаться — восстанавливаем
  // его на клиенте тем же компаратором, что и на сервере.
  function sortByCompletedAt(rows) {
    const at = (row) => {
      const value = Number(row?.completed_at);
      return Number.isFinite(value) ? value : -Infinity;
    };
    return rows.slice().sort((a, b) => at(b) - at(a) || byRowId(a.id, b.id));
  }

  function dayTime(day, time, fallbackHour = 12) {
    if (!day) return null;
    const [year, month, date] = String(day).split("-").map(Number);
    if (![year, month, date].every(Number.isFinite)) return null;
    let hours = fallbackHour, minutes = 0;
    if (time && /^\d{2}:\d{2}$/.test(time)) {
      const [hh, mm] = String(time).split(":").map(Number);
      if (Number.isFinite(hh) && Number.isFinite(mm)) { hours = hh; minutes = mm; }
    }
    const tz = pairTimeZone();
    const result = makeDateInTimeZone(year, month - 1, date, hours, minutes, tz);
    return Number.isNaN(result.getTime()) ? null : result;
  }

  function annualDate(day, year, time) {
    const [, month, date] = String(day).split("-").map(Number);
    if (![month, date].every(Number.isFinite)) return null;
    let hours = 12, minutes = 0;
    if (time && /^\d{2}:\d{2}$/.test(time)) {
      const [hh, mm] = String(time).split(":").map(Number);
      if (Number.isFinite(hh) && Number.isFinite(mm)) { hours = hh; minutes = mm; }
    }
    const tz = pairTimeZone();
    const result = makeDateInTimeZone(year, month - 1, date, hours, minutes, tz);
    const fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "2-digit", day: "2-digit" });
    const parts = fmt.formatToParts(result);
    const m = Number(parts.find((part) => part.type === "month")?.value);
    const d = Number(parts.find((part) => part.type === "day")?.value);
    return (m === month && d === date) ? result : null;
  }

  function nextOccurrence(item) {
    if (!item || !item.day) return null;
    if (Number(item.monthly) === 1) return monthlyNext(item.day, item.time);
    const tz = pairTimeZone();
    const today = zonedToday(tz);
    if (!item.recurs) return dayTime(item.day, item.time, 12);
    const now = new Date();
    const currentYear = Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric" }).format(now));
    // BUG-3-02 (аудит 2026-11-23): первое наступление повторяющейся даты —
    // сама dates.day, поиск не начинается раньше исходного года.
    const sourceYear = Number(String(item.day).split("-")[0]);
    const startYear = Number.isFinite(sourceYear) ? Math.max(currentYear, sourceYear) : currentYear;
    // PD-DATES-001: единое окно с yearlyNext планов (RECURRENCE_YEARS).
    for (let year = startYear; year < startYear + RECURRENCE_YEARS; year++) {
      const candidate = annualDate(item.day, year, item.time);
      if (candidate && candidate >= today) return candidate;
    }
    return dayTime(item.day, item.time, 12);
  }

  // Русская плюрализация: 1 день / 2 дня / 5 дней (21 день, 11 дней, 14 дней).
  function plural(n, one, few, many) {
    const value = Math.abs(Number(n) || 0);
    const mod10 = value % 10;
    const mod100 = value % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
    return many;
  }

  // Итоги пары для окна «Ваша история». Считает сервер (/api/state → stats):
  // в самом state только 10 недавних записей, счёт оттуда врал бы.
  // Нулевые строки не показываем — «Съездили: 0» только мозолит глаза.
  function historyStatsRows() {
    const stats = appState?.stats || {};
    const rows = [];
    const memories = Number(stats.memories || 0);
    if (memories > 0) rows.push(["Записей в дневнике", String(memories)]);
    const doneTasks = Number(stats.doneTasks || 0);
    if (doneTasks > 0) rows.push(["Планов выполнено", String(doneTasks)]);
    const minutes = Number(stats.watchedMinutes || 0);
    if (minutes > 0) rows.push(["Просмотрено кино", formatWatchedTime(minutes)]);
    const saved = Number(stats.saved || 0);
    // PD-HOME-001: saved считается только по общим копилкам (сервер).
    if (saved > 0) rows.push(["Накоплено в общих копилках", `${formatAmount(saved)} ₽`]);
    const trips = Number(stats.trips || 0);
    // PD-PLACES-001: в истории считаем только состоявшиеся поездки.
    if (trips > 0) rows.push(["Съездили", String(trips)]);
    return rows.map(([name, value]) => `
              <div class="saving-history-row"><span class="saving-history-name">${esc(name)}</span><span>${esc(value)}</span></div>`).join("");
  }

  // Минуты просмотра → «12 ч 30 мин» (как в карточке фильма).
  function formatWatchedTime(minutes) {
    const total = Math.max(0, Math.round(Number(minutes) || 0));
    if (!total) return "";
    const hours = Math.floor(total / 60);
    const rest = total % 60;
    if (hours && rest) return `${hours} ч ${rest} мин`;
    if (hours) return `${hours} ч`;
    return `${rest} мин`;
  }

  // Календарные сутки до цели в поясе пары (как в dateItem): «Через N дн.»
  // считалось ceil по часам, и план через 25 часов показывал «Через 2 дн.»,
  // тогда как значимая дата в тот же момент — «Завтра» (репорт 2026-11-10).
  function calendarDaysFromNow(target) {
    // Бактеты «Сегодня/Завтра/Через N дн.» — по календарю ЗРИТЕЛЯ: уехавший
    // партнёр видит «Завтра», когда событие — завтра по его часам. Абсолютный
    // момент (target) по-прежнему якорится в поясе пары.
    const tz = viewerTimeZone();
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const [year, month, day] = parts.split("-").map(Number);
    const midnight = makeDateInTimeZone(year, month - 1, day, 12, 0, tz);
    return Math.round((target.getTime() - midnight.getTime()) / 86400000);
  }

  // Конверсия «для вас»: событие закреплено за поясом пары (каноничное время
  // на карточке), уехавший партнёр видит рядом своё местное время. При
  // одинаковых поясах — пустая строка: большинство пар не увидят изменений.
  function viewerTimeHint(day, time) {
    // Записи без времени: planTarget подставил бы 23:59 и подсказка врала.
    if (time == null || time === "") return "";
    const viewer = viewerTimeZone();
    const pair = pairTimeZone();
    if (viewer === pair) return "";
    const target = planTarget(day, time, null);
    if (!target) return "";
    const partsIn = (tz) => {
      const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", hour12: false
      }).formatToParts(target);
      const get = (type) => parts.find((p) => p.type === type)?.value || "0";
      const hour = String(Number(get("hour")) % 24).padStart(2, "0");
      return { date: `${get("day")}.${get("month")}`, time: `${hour}:${get("minute")}` };
    };
    const viewerParts = partsIn(viewer);
    const pairParts = partsIn(pair);
    if (viewerParts.date === pairParts.date) return `для вас ${viewerParts.time}`;
    return `для вас ${viewerParts.date} ${viewerParts.time}`;
  }

  // Подсказка в диалогах плана/даты: время события интерпретируется в поясе
  // пары; при разных поясах партнёр должен видеть это при вводе.
  function pairTimeHintHtml() {
    if (viewerTimeZone() === pairTimeZone()) return "";
    return `<p class="settings-hint">Время — по поясу пары (${esc(pairTimeZone())}); ваше местное: ${esc(viewerTimeZone())}</p>`;
  }

  function countdownFromDiff(diff) {
    // Просрочка старше недели помечается stale: событие давно позади, и яркий
    // чип выглядит как ошибка, а не как статус (см. .day-chip.is-stale).
    if (diff <= 0) return { overdue: true, stale: -diff > 7 * 86400000, text: "Время пришло" };
    const totalMinutes = Math.floor(diff / 60000);
    // Меньше минуты — «Через 0 часов 0 минут» выглядит как сбой (репорт 2026-11-10).
    if (totalMinutes < 1) return { overdue: false, text: "Через минуту" };
    const minutes = totalMinutes % 60;
    const hours = Math.floor(totalMinutes / 60) % 24;
    const days = Math.floor(totalMinutes / 1440);
    if (diff < 86400000) {
      return { overdue: false, text: `Через ${hours} ${plural(hours, "час", "часа", "часов")} ${minutes} ${plural(minutes, "минуту", "минуты", "минут")}` };
    }
    if (days < 60) {
      return { overdue: false, text: `Через ${days} ${plural(days, "день", "дня", "дней")}` };
    }
    const months = Math.floor(days / 30);
    const restDays = days % 30;
    return { overdue: false, text: `Через ${months} ${plural(months, "месяц", "месяца", "месяцев")}${restDays ? ` ${restDays} ${plural(restDays, "день", "дня", "дней")}` : ""}` };
  }

  function countdownChip(day, time, repeat = null) {
    const target = planTarget(day, time, repeat);
    if (!target) return "";
    const diff = target.getTime() - Date.now();
    // Repeat кодируется в атрибуте: 30-секундный тик пересобирает чип из него
    // и не теряет ежемесячный/ежегодный контекст (иначе чип «мигал» просрочкой).
    const ctx = `${esc(day)}|${esc(time || "")}|${repeat || ""}`;
    if (diff <= 0) {
      const stale = -diff > 7 * 86400000;
      return `<span class="day-chip is-overdue${stale ? " is-stale" : ""}" data-countdown="${ctx}">Время пришло</span>`;
    }
    // Почасовой отсчёт — только на текущий календарный день: план на 02:00
    // ночи показывал «Через 16 ч», хотя дата в тот же момент — «Завтра».
    const days = calendarDaysFromNow(target);
    if (days === 0) {
      const hours = Math.floor(diff / 3600000);
      const mins = Math.max(1, Math.floor((diff % 3600000) / 60000));
      const label = hours > 0 ? `Через ${hours} ч ${mins} мин` : `Через ${mins} мин`;
      return `<span class="day-chip is-countdown" data-countdown="${ctx}">${esc(label)}</span>`;
    }
    if (days === 1) return `<span class="day-chip" data-countdown="${ctx}">Завтра</span>`;
    return `<span class="day-chip" data-countdown="${ctx}">Через ${days} ${plural(days, "день", "дня", "дней")}</span>`;
  }

  function refreshCountdowns() {
    if (dialog?.open) return;
    document.querySelectorAll("[data-countdown]").forEach((node) => {
      const raw = node.getAttribute("data-countdown") || "";
      if (raw.includes("|")) {
        const [day, time, repeat] = raw.split("|");
        const wrapper = document.createElement("span");
        wrapper.innerHTML = countdownChip(day, time, repeat || null);
        const next = wrapper.firstElementChild;
        if (next) node.replaceWith(next);
        return;
      }
      const target = Number(raw);
      if (!Number.isFinite(target)) return;
      const countdown = countdownFromDiff(target - Date.now());
      node.textContent = countdown.text;
      node.classList.toggle("is-overdue", countdown.overdue);
      node.classList.toggle("is-countdown", !countdown.overdue);
      node.classList.toggle("is-stale", Boolean(countdown.stale));
      if (countdown.overdue) delete node.dataset.countdown;
    });
  }

  setInterval(refreshCountdowns, 30000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refreshCountdowns();
  });

  // ------------------------------------------------------------------
  // Рендер экранов
  // ------------------------------------------------------------------
  // Экран блокировки: спрашивает 4-значный пароль, если он задан в настройках.
  // Обёртка .lock-wrap центрирует карточку по середине окна (item 58).
  function renderLock() {
    return `
      <div class="lock-wrap">
        <section class="card lock-card">
          <p class="eyebrow">DuoPlan заблокирован</p>
          <h2>Введите пароль</h2>
          <form id="lock-form" style="margin-top:14px; display:grid; gap:10px;">
            ${pinField("lock-pin")}
            <button class="primary full" type="submit">Войти</button>
          </form>
          <p class="settings-hint" id="lock-error" style="color:var(--berry);" hidden>Неверный пароль. Попробуйте ещё раз.</p>
        </section>
      </div>
    `;
  }

  function mountLock() {
    document.getElementById("lock-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const input = document.getElementById("lock-pin");
      // Последняя цифра тоже маскируется точкой сразу, до входа или ошибки.
      if (input) renderPinCells(input, true);
      const value = input?.value?.trim() || "";
      if (value !== storedPin()) {
        // Без тайм-аутов: просто повторная попытка. Поле не фокусируем —
        // пустое поле вне фокуса снова показывает точки-плейсхолдер.
        const error = document.getElementById("lock-error");
        if (error) error.hidden = false;
        if (input) { input.value = ""; renderPinCells(input); }
        return;
      }
      appUnlocked = true;
      // Состояние ещё не загружено: initApp вышел ранним выходом за замком.
      // Полная инициализация грузит /api/state и рендерит пространство.
      initApp();
    });
    // Автофокус на PIN убран: клавиатура выезжает только по тапу пользователя.
    setTimeout(() => mountPinFields(), 50);
  }

  function renderGenderGate() {
    // Пол обязателен: без него в приложение не пускаем — от него зависят
    // обращения в интерфейсе (подтверждения, список желаний).
    return `
      ${renderTabHeader("home")}
      <section class="card hero-card">
        <p class="eyebrow">DuoPlan · для двоих</p>
        <h2>Укажите ваш пол</h2>
        <p>Это нужно для правильных обращений в интерфейсе — подсказок в вишлисте и подтверждений действий. Выбрать можно только один вариант.</p>
        <div style="margin-top:16px; display:grid; gap:10px;">
          <button class="primary full" type="button" data-action="set-gender" data-gender="male">Мужчина</button>
          <button class="primary full" type="button" data-action="set-gender" data-gender="female">Женщина</button>
        </div>
      </section>
    `;
  }

  function renderOnboarding() {
    return `
      ${renderTabHeader("home")}
      <section class="card hero-card">
        <p class="eyebrow">DuoPlan · для двоих</p>
        <h2>Создайте ваше общее пространство</h2>
        <p>Совместные планы, воспоминания и желания — в одном месте.</p>
        <div style="margin-top:18px; display:grid; gap:10px;">
          <button class="primary full" type="button" data-action="create-pair">Создать пространство</button>
        </div>
      </section>
      <section class="card">
        <p class="eyebrow">Вход по коду</p>
        <h3>Добавить партнёра по коду</h3>
        <label class="field"><span>Код партнёра (8 символов)</span><input id="join-code-home" maxlength="8" placeholder="Введите 8-значный код"></label>
        <button class="secondary full card-action" type="button" data-action="join-code" data-input="join-code-home">Войти по коду партнёра</button>
      </section>
    `;
  }

  function renderHome() {
    const { pair, user, daily, tasks = [], dates = [], birthdays = [], memories = [] } = appState;
    if (!pair?.user_b) {
      // PD-HOME-001: «партнёр вышел» и «партнёр ещё не входил» — разные
      // состояния. В резервированном пространстве код не для нового входа.
      const returning = Number(pair?.awaiting_return) === 1;
      return `
        ${renderTabHeader("home")}
        <section class="card">
          <p class="eyebrow">${returning ? "Ожидание возвращения" : "Ожидание партнёра"}</p>
          <h2>${returning ? "Пространство ждёт вашего партнёра" : "Пригласите партнёра в пространство"}</h2>
          <p>${returning
            ? "Партнёр вышел, и код зарезервирован за ним. Изменения заморожены до его возвращения — загляните в «Нашу пару», чтобы узнать подробности."
            : "Отправьте код партнёру. После его присоединения здесь появятся общие планы, значимые даты, общий дневник, вишлист и ритуал дня."}</p>
          <div style="margin-top:18px;">
            <button class="primary full" type="button" data-action="go-tab" data-tab="pair">Наша пара</button>
          </div>
        </section>
      `;
    }
    const ritualBlock = daily ? `
      <section class="card${daily.done ? " is-done" : ""}">
        <p class="eyebrow">Ритуал дня</p>
        <h3>${esc(daily.action)}</h3>
        <p>${daily.done ? `Вы отметили ритуал +10 XP${daily.partnerDone ? " · партнёр тоже отметил" : ""}` : (daily.partnerDone ? "Партнёр уже отметил ритуал — отметьте и вы" : "Отметьте ритуал дня и получите +10 XP")}</p>
        ${daily.done ? "" : `<div style="margin-top:18px;"><button class="primary full" type="button" data-action="daily-done">Выполнено +10 XP</button></div>`}
      </section>
    ` : "";

    const previewTasks = sortByTaskDeadline(tasks).slice(0, 3).map(taskItem).join("");
    // Порядок дат приходит отсортированным из /api/state — повторно не сортируем.
    // На главной каждая группа — не больше трёх карточек.
    // Дни рождения и значимые даты — разные серверные наборы (PD-DATES-001):
    // `dates` содержит только kind='date', дни рождения приходят отдельным
    // массивом `birthdays`. Фильтровать дни рождения из `dates` нельзя —
    // их там нет (DP-HOME-002). Источники те же, что в datesOfKind().
    const previewDates = dates.slice(0, 3).map(dateItem).join("");
    const previewBirthdays = birthdays.slice(0, 3).map(birthdayItem).join("");
    const latestMemory = memories[0];

    // «Все →» в заголовке превью — переход в полный раздел через общий
    // делегированный обработчик go-tab (PD-HOME-001). data-view — сегмент
    // внутри вкладки: каждая ссылка открывает именно свой (решение владельца
    // 2026-11-23), а не тот сегмент, что был открыт в последний раз.
    const allLink = (tab, view, label) =>
      `<button class="head-link" type="button" data-action="go-tab" data-tab="${tab}" data-view="${view}" aria-label="${label}">Все →</button>`;

    return `
      ${renderTabHeader("home")}
      <section class="card hero-card" role="button" tabindex="0" data-action="open-history" aria-label="История пары и рекорд серии">
        <p class="eyebrow">Ваша история</p>
        <h2>${esc(pair.name1)} и ${esc(pair.name2)}</h2>
        <div class="stats-row">
          <span class="stat-pill">${FLAME_ICON} Серия ${user.streak || 0} дн.</span>
          <span class="stat-pill">${user.points || 0} XP</span>
          <span class="stat-pill">Вместе ${pair.together_pts || 0} XP</span>
        </div>
      </section>

      ${ritualBlock}

      ${previewTasks ? `
      <div class="section-head-inline">
        <h3>Ближайшие планы</h3>
        ${allLink("tasks", "plans", "Все планы")}
      </div>
      ${previewTasks}
      ` : ""}

      ${previewDates ? `
      <div class="section-head-inline">
        <h3>Значимые даты</h3>
        ${allLink("dates", "dates", "Все значимые даты")}
      </div>
      ${previewDates}
      ` : ""}

      ${previewBirthdays ? `
      <div class="section-head-inline">
        <h3>Дни рождения</h3>
        ${allLink("dates", "birthdays", "Все дни рождения")}
      </div>
      ${previewBirthdays}
      ` : ""}

      ${latestMemory ? `
        <div class="section-head-inline">
          <h3>Из дневника</h3>
          ${allLink("memories", "memories", "Все записи дневника")}
        </div>
        ${memoryItem(latestMemory)}
      ` : ""}
    `;
  }

  function taskItem(item) {
    // Тап по карточке с датой открывает календарь на нужном дне; у плана без
    // даты карточка — просто карточка (data-action не вешается).
    const calendarAttrs = item.day
      ? ` role="button" tabindex="0" data-action="show-in-calendar" data-day="${esc(item.day)}" aria-label="Показать в календаре"`
      : "";
    return `
      <article class="card"${calendarAttrs}>
        <div class="item-row">
          <div class="item-main">
            <h3 class="item-title">${renderRichText(item.title)}</h3>
            ${typeof tagChipsHtml === "function" ? tagChipsHtml(item.tags || []) : ""}
            <div class="item-meta">
              <div class="item-when">
                ${item.is_private
                  ? `<div class="item-when-line"><span class="day-chip is-private">Личное</span>${item.day ? `<span>${esc(formatDay(item.day))}${item.time ? ` · ${esc(item.time)}` : ""}</span>${viewerTimeHint(item.day, item.time) ? `<span class="day-chip is-muted">${esc(viewerTimeHint(item.day, item.time))}</span>` : ""}` : ""}</div>`
                  : item.day ? `<span>${esc(formatDay(item.day))}${item.time ? ` · ${esc(item.time)}` : ""}</span>${viewerTimeHint(item.day, item.time) ? `<span class="day-chip is-muted">${esc(viewerTimeHint(item.day, item.time))}</span>` : ""}` : ""}
                <div class="item-when-row">
                  ${countdownChip(item.day, item.time, taskRepeat(item))}
                </div>
              </div>
            </div>
          </div>
          ${itemActions([
            itemActionButton({ action: "done-item", type: "tasks", id: item.id, label: "Выполнено", icon: DONE_ICON }),
            itemActionButton({ action: "edit-item", type: "tasks", id: item.id, label: "Редактировать", icon: EDIT_ICON }),
            itemActionButton({ action: "delete-item", type: "tasks", id: item.id, label: "Удалить", icon: DELETE_ICON })
          ].join("\n            "))}
        </div>
      </article>
    `;
  }

  // PD-DATES-002 / BUG-3-01 (аудит 2026-11-23): серая пилюля количества лет на
  // карточке — зеркало worker.yearsAtOccurrence. Считается на конкретное
  // наступление (occurrenceDay — календарный день ближайшего наступления в
  // поясе пары); ноль и «до годовщины» не показываются, 29 февраля попадает
  // только на фактическое високосное наступление (nextOccurrence его и
  // возвращает). Год рождения в дате карточки не раскрывается.
  function yearsChip(item, occurrenceDay) {
    if (Number(item?.show_years) !== 1) return "";
    const day = String(item?.day || "");
    const occ = String(occurrenceDay || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{4}-\d{2}-\d{2}$/.test(occ)) return "";
    const annual = item.kind === "birthday" || (Number(item.recurs) === 1 && Number(item.monthly) !== 1);
    if (!annual) return "";
    if (occ.slice(5) !== day.slice(5)) return "";
    const years = Number(occ.slice(0, 4)) - Number(day.slice(0, 4));
    if (!(years >= 1)) return "";
    return `<span class="day-chip is-muted">${years} ${plural(years, "год", "года", "лет")}</span>`;
  }

  function dateItem(item) {
    const next = nextOccurrence(item);
    // PD-DATES-001: повторяющаяся дата ведёт в календарь на ближайшее
    // наступление, а не на исходный год якоря (как карточка дня рождения).
    // PD-DATES-002: тот же день показываем в серой пилюле; исходный год
    // остаётся в БД и используется только для расчёта количества лет.
    const calendarDay = (Number(item.monthly) === 1 || item.recurs) && next
      ? (calendarKeyFromDate(next, pairTimeZone()) || item.day)
      : item.day;
    // Бактеты «Сегодня/Завтра» у значимых дат — по календарю зрителя,
    // как в чипах планов; сам момент (next) якорится в поясе пары.
    const tz = viewerTimeZone();
    const now = new Date();
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
    const [year, month, day] = parts.split("-").map(Number);
    const midnight = makeDateInTimeZone(year, month - 1, day, 12, 0, tz);
    const days = next ? Math.round((next.getTime() - midnight.getTime()) / 86400000) : null;
    let label = "";
    let chipClass = "";
    let dataCountdown = "";
    if (days === null) label = "Дата";
    else if (days < 0) label = `${Math.abs(days)} ${plural(Math.abs(days), "день", "дня", "дней")} назад`;
    else if (days === 0 && item.time) {
      const countdown = countdownFromDiff(next.getTime() - Date.now());
      label = countdown.text;
      chipClass = countdown.overdue ? "is-overdue" : "is-countdown";
      if (!countdown.overdue) dataCountdown = ` data-countdown="${next.getTime()}"`;
    } else if (days === 0) label = "Сегодня";
    else if (days === 1) label = "Завтра";
    else label = `Через ${days} ${plural(days, "день", "дня", "дней")}`;
    const chip = label ? `<span class="day-chip ${chipClass}"${dataCountdown}>${esc(label)}</span>` : "";
    // Пилюля даты — только дата, без подписи «Отсчёт» (решение владельца
    // 2026-11-23); «Таймер» со временем остаётся подписанным. Пилюля лет и
    // подсказка пояса — рядом.
    // BUG-3-03 (аудит 2026-11-23): подсказка считается по дате ближайшего
    // наступления (calendarDay), а не по исходному году item.day — иначе
    // смещение пары/зритателя берётся по правилам DST прошлого года. Один
    // вызов: результат используется в шаблоне один раз.
    const tzHint = viewerTimeHint(calendarDay, item.time);
    const whenText = `<span class="day-chip is-muted">${item.time ? `Таймер · ${esc(formatBirthday(calendarDay))} · ${esc(item.time)}` : esc(formatBirthday(calendarDay))}</span>${yearsChip(item, calendarDay)}${tzHint ? `<span class="day-chip is-muted">${esc(tzHint)}</span>` : ""}`;
    return `
      <article class="card" role="button" tabindex="0" data-action="show-in-calendar" data-day="${esc(calendarDay)}" aria-label="Показать в календаре">
        <div class="item-row">
          <div class="item-main">
            <h3 class="item-title">${renderRichText(item.title)}</h3>
            ${typeof tagChipsHtml === "function" ? tagChipsHtml(item.tags || []) : ""}
            <div class="item-meta">
              <div class="item-when-line">
                ${item.is_private ? `<span class="day-chip is-private">Личное</span>` : ""}
                ${whenText}
                ${chip}
              </div>
            </div>
          </div>
          ${itemActions([
            itemActionButton({ action: "edit-item", type: "dates", id: item.id, label: "Редактировать", icon: EDIT_ICON, disabled: partnerMissing() }),
            itemActionButton({ action: "delete-item", type: "dates", id: item.id, label: "Удалить", icon: DELETE_ICON, disabled: partnerMissing() })
          ].join("\n            "))}
        </div>
      </article>
    `;
  }

  // Оригинальные фотографии дневника: файл уходит на сервер без
  // перекодирования и хранится там BLOB-ом; клиент читает байты частями в
  // base64 для передачи через JSON-мост Mini App. Состояние диалога —
  // dialogContext.photo: файлы, превью-URL и очередь загрузки.
  const PHOTO_DIRECT_BASE64_LIMIT = 1500000;
  const PHOTO_DIRECT_BASE64_SAFE_LIMIT = 600 * 1024;
  const PHOTO_UPLOAD_CHUNK_SIZE = 512 * 1024;
  const PHOTO_DOWNLOAD_CHUNK_SIZE = 512 * 1024;
  const activePhotoObjectUrls = new Set();
  const wishPhotoObjectUrls = new Set();
  const photoObjectUrlOwners = new Map();
  const PHOTO_MIME_BY_EXT = {
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp",
    gif: "image/gif", heic: "image/heic", heif: "image/heif"
  };

  function photoMimeForFile(file) {
    const ext = String(file?.name || "").split(".").pop().toLowerCase();
    const extMime = PHOTO_MIME_BY_EXT[ext] || "";
    if (!extMime) return "";
    const declared = String(file?.type || "").toLowerCase();
    if (!declared) return extMime;
    const family = (mime) => (mime === "image/heif" ? "image/heic" : mime);
    if (family(declared) !== family(extMime)) return "";
    return declared;
  }

  function photoOperationId() {
    try {
      if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    } catch {}
    return `photo-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  }

  function photoSizeLabel(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} МБ`;
    if (n >= 1024) return `${Math.round(n / 1024)} КБ`;
    return `${n} Б`;
  }

  const ATTACHMENT_MIME_BY_EXT = {
    pdf: "application/pdf", txt: "text/plain", csv: "text/csv", rtf: "application/rtf",
    doc: "application/msword", xls: "application/vnd.ms-excel", ppt: "application/vnd.ms-powerpoint",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    mp4: "video/mp4", webm: "video/webm",
  };

  function attachmentMimeForFile(file) {
    const ext = String(file?.name || "").split(".").pop().toLowerCase();
    const expected = ATTACHMENT_MIME_BY_EXT[ext];
    if (!expected) return "";
    return expected;
  }

  function attachmentBlockHtml() {
    return `
      <div class="attachment-block" data-attachment-block>
        <input type="file" data-attachment-file="document" multiple hidden accept=".pdf,.txt,.csv,.rtf,.doc,.docx,.xls,.xlsx,.ppt,.pptx">
        <input type="file" data-attachment-file="video" multiple hidden accept="video/mp4,video/webm,.mp4,.webm">
        <div class="attachment-actions">
          <button type="button" class="secondary" data-attachment-pick="document">Прикрепить документ</button>
          <button type="button" class="secondary" data-attachment-pick="video">Прикрепить видео</button>
        </div>
        <div class="attachment-pending" data-attachment-pending></div>
        <p class="photo-status" data-attachment-status aria-live="polite"></p>
      </div>`;
  }

  function setupAttachmentForm(ctx) {
    ctx.attachments = ctx.attachments || [];
    const root = dialogFields.querySelector("[data-attachment-block]");
    if (!root) return;
    const renderPending = () => {
      const host = root.querySelector("[data-attachment-pending]");
      if (!host) return;
      host.innerHTML = ctx.attachments.map((item, index) => `<div class="memory-attachment-row"><span class="memory-doc-open">${esc(item.filename)}</span><button type="button" class="secondary" data-attachment-remove="${index}">Убрать</button></div>`).join("");
      host.querySelectorAll("[data-attachment-remove]").forEach((button) => {
        button.addEventListener("click", () => {
          ctx.attachments.splice(Number(button.dataset.attachmentRemove), 1);
          renderPending();
        });
      });
    };
    root.querySelectorAll("[data-attachment-pick]").forEach((button) => {
      button.addEventListener("click", () => root.querySelector(`[data-attachment-file="${button.dataset.attachmentPick}"]`)?.click());
    });
    root.querySelectorAll("[data-attachment-file]").forEach((input) => {
      input.addEventListener("change", () => {
        const kind = input.dataset.attachmentFile;
        for (const file of Array.from(input.files || [])) {
          const mimeType = attachmentMimeForFile(file);
          if (!mimeType) {
            showDialogError(new Error(`Формат файла «${file.name}» нельзя прикрепить`));
            continue;
          }
          ctx.attachments.push({ kind, file, filename: file.name, mimeType, size: file.size });
        }
        input.value = "";
        renderPending();
      });
    });
  }

  async function uploadPendingAttachments(memoryId, ctx) {
    const status = dialogFields.querySelector("[data-attachment-status]");
    for (const item of [...(ctx.attachments || [])]) {
      const init = await request("/api/attachments/upload/init", {
        method: "POST",
        body: { memory_id: Number(memoryId), kind: item.kind, filename: item.filename, mime_type: item.mimeType, size: Number(item.size), operation_id: photoOperationId() }
      });
      const chunkSize = Math.max(1024, Number(init.chunk_size) || PHOTO_UPLOAD_CHUNK_SIZE);
      const bytesPerChunk = Math.floor(chunkSize / 4) * 3;
      const totalChunks = Number(init.total_chunks) || Math.max(1, Math.ceil(Number(item.size) / bytesPerChunk));
      let done = 0;
      for (let batchStart = 0; batchStart < totalChunks; batchStart += 8) {
        const jobs = await Promise.all(Array.from({ length: Math.min(8, totalChunks - batchStart) }, async (_, offsetIndex) => {
          const index = batchStart + offsetIndex;
          const start = index * bytesPerChunk;
          const end = Math.min(Number(item.size), start + bytesPerChunk);
          const { dataBase64 } = await readFileAsBase64(item.file.slice(start, end));
          return { index, dataBase64 };
        }));
        await Promise.all(jobs.map((job) => request("/api/attachments/upload/chunk", {
          method: "POST",
          body: { upload_id: init.upload_id, index: job.index, data_base64: job.dataBase64 }
        })));
        done += jobs.length;
        if (status) status.textContent = `Загрузка вложения… ${Math.round((done / totalChunks) * 100)}%`;
      }
      await request("/api/attachments/upload/finish", { method: "POST", body: { upload_id: init.upload_id } });
      ctx.attachments = ctx.attachments.filter((candidate) => candidate !== item);
    }
    if (status) status.textContent = "";
  }

  function createPhotoContext({ entityType = "memory", existing = [], isPrivate = false } = {}) {
    const ids = (existing || []).map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0);
    return {
      entityType,
      isPrivate: Boolean(isPrivate),
      existing: ids.map((photoId) => ({ photoId })),
      removedIds: [],
      items: [],
      previewUrls: [],
      busy: false,
      uploadFailed: false,
      uploadError: "",
      uploadStage: "",
      createdEntityId: 0,
      hadPhoto: ids.length > 0,
      photoId: ids[0] || 0,
      uploading: false,
      cancelRequested: false,
      activeUploadId: ""
    };
  }

  function photoNoteText(state) {
    const st = state || {};
    const base = "Фото сохраняется на сервере в исходном виде — без сжатия и изменения разрешения.";
    if (st.entityType === "wish" && st.isPrivate) {
      return `${base} Пока желание личное, фото видите только вы.`;
    }
    return `${base} Его увидят оба участника пары.`;
  }

  function photoContextSignature(photo) {
    if (!photo) return "";
    return JSON.stringify({
      existing: (photo.existing || []).map((photo) => Number(photo.photoId)),
      removed: (photo.removedIds || []).map(Number),
      items: (photo.items || []).map((item) => item.filename || "")
    });
  }

  function photoBlockInnerHtml(state) {
    const st = state || {};
    const existing = st.existing || [];
    const removed = new Set((st.removedIds || []).map(Number));
    const items = st.items || [];
    const activeExisting = existing.filter((photo) => !removed.has(Number(photo.photoId)));
    const total = activeExisting.length + items.length;
    const multiple = st.entityType !== "wish";
    const hiddenFile = `<input type="file"${multiple ? " multiple" : ""} accept="image/jpeg,image/png,image/webp,image/gif,image/heic,image/heif,.heic,.heif" data-photo-file hidden>`;
    const note = `<p class="photo-note" data-photo-note>${esc(photoNoteText(st))}</p>`;
    const existingHtml = existing.map((photo, index) => {
      const id = Number(photo.photoId);
      const isRemoved = removed.has(id);
      return `
      <div class="photo-existing${isRemoved ? " is-removed" : ""}" data-photo-existing="${id}">
        <div class="photo-preview photo-existing-preview" data-photo-existing-preview="${id}"></div>
        <div class="photo-existing-info">
          <p class="photo-meta" data-photo-existing-name>Фото ${index + 1}${isRemoved ? " · будет удалено" : ""}</p>
          ${isRemoved
            ? `<button type="button" class="secondary" data-photo-action="restore-existing" data-photo-id="${id}">Вернуть</button>`
            : `<button type="button" class="secondary" data-photo-action="remove-existing" data-photo-id="${id}">Удалить</button>`}
        </div>
      </div>`;
    }).join("");
    const itemsHtml = items.map((item, index) => `
      <div class="photo-preview-item" data-photo-item="${index}">
        <div class="photo-preview" data-photo-preview><img src="${esc(item.previewUrl || "")}" alt="Выбранное фото"></div>
        <p class="photo-meta">${esc(item.filename || "Фото")} · ${esc(photoSizeLabel(item.size))}</p>
        <button type="button" class="secondary" data-photo-action="remove-new" data-photo-index="${index}">Убрать</button>
      </div>`).join("");
    const addButton = `<div class="photo-toolbar"><button type="button" class="secondary full" data-photo-action="pick">${multiple ? "Добавить фото" : (total ? "Заменить фото" : "Добавить фото")}</button></div>`;
    return hiddenFile + existingHtml + itemsHtml + addButton + `
      ${st.uploading ? `<button type="button" class="secondary full photo-cancel" data-photo-action="cancel-upload">Отменить загрузку</button>` : ""}
      ${st.uploadFailed ? `<button type="button" class="secondary full photo-retry" data-photo-action="retry-upload">Повторить загрузку фото</button>` : ""}
      ${note}
      <p class="photo-status" data-photo-status aria-live="polite"></p>`;
  }

  function hydratePhotoEditThumbs() {
    if (!dialogContext?.photo) return;
    dialogFields.querySelectorAll("[data-photo-existing-preview]").forEach((container) => {
      const photoId = Number(container.dataset.photoExistingPreview);
      if (!photoId) return;
      hydrateMemoryPhoto(container, photoId, {
        allowOutsideDialog: true,
        compact: true,
        render: (target, id, entry) => {
          renderMemoryPreviewPhoto(target, id, entry);
          const existing = target.closest("[data-photo-existing]");
          const name = existing?.querySelector("[data-photo-existing-name]");
          if (name && entry?.filename) {
            const base = name.textContent.replace(/\s·\sбудет удалено\s*$/, "");
            name.textContent = existing?.classList.contains("is-removed")
              ? `${entry.filename} · будет удалено`
              : entry.filename;
            if (!name.textContent) name.textContent = base;
          }
        }
      });
    });
  }

  function renderPhotoBlock() {
    const block = dialogFields.querySelector("[data-photo-block]");
    if (!block || !dialogContext?.photo) return;
    revokePhotoUrlsWithin(block);
    block.innerHTML = photoBlockInnerHtml(dialogContext.photo);
    hydratePhotoEditThumbs();
  }

  function photoStatus(text, isError) {
    const block = dialogFields.querySelector("[data-photo-block]");
    const el = block?.querySelector("[data-photo-status]");
    if (!el) return;
    el.textContent = text || "";
    el.classList.toggle("is-error", Boolean(isError));
  }

  function readFileAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || "");
        const comma = result.indexOf(",");
        resolve({ dataBase64: comma >= 0 ? result.slice(comma + 1) : result, dataUrl: result });
      };
      reader.onerror = () => reject(new Error("Не удалось прочитать файл"));
      reader.readAsDataURL(file);
    });
  }

  function validPhotoBase64(value, expectedLength) {
    const data = String(value || "");
    if (!data.length) return "пустые данные";
    if (expectedLength !== undefined && data.length !== expectedLength) return `длина ${data.length}, ожидалось ${expectedLength}`;
    if (data.length % 4 !== 0) return "длина не кратна четырём";
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return "недопустимые символы Base64";
    return "";
  }

  function photoBase64Error(reason) {
    const error = new Error("Повреждённые данные файла");
    error.code = "INVALID_PHOTO_DATA";
    error.detail = reason;
    return error;
  }

  function releasePhotoPreview(item) {
    if (!item?.previewUrl) return;
    try { URL.revokeObjectURL(item.previewUrl); } catch {}
    item.previewUrl = "";
  }

  async function selectPhotoFiles(ctx, files) {
    if (!ctx?.photo) return;
    const list = Array.from(files || []);
    if (!list.length) return;
    hideDialogError();
    const p = ctx.photo;
    const multiple = p.entityType !== "wish";
    p.busy = true;
    photoStatus("Читаем файлы…");
    try {
      const validated = list.map((file) => {
        const mime = photoMimeForFile(file);
        if (!mime) {
          throw new Error("Формат файла не совпадает с расширением или не поддерживается");
        }
        if (!Number(file.size)) throw new Error("Файл пустой");
        return { file, mime };
      });
      if (!multiple) {
        for (const old of p.items) releasePhotoPreview(old);
        p.items = [];
      }
      for (const { file, mime } of validated) {
        const previewUrl = (() => {
          try { return URL.createObjectURL(file); } catch { return ""; }
        })();
        if (previewUrl) p.previewUrls.push(previewUrl);
        p.items.push({
          file,
          filename: file.name,
          mimeType: mime,
          size: file.size,
          previewUrl,
          operationId: photoOperationId(),
          uploadId: "",
          totalChunks: 0,
          chunkSize: 0,
          sha256: "",
          uploadStage: ""
        });
      }
      p.busy = false;
      p.uploadFailed = false;
      p.uploadError = "";
      p.uploadStage = "";
      renderPhotoBlock();
    } catch (error) {
      if (dialogContext !== ctx) return;
      p.busy = false;
      renderPhotoBlock();
      showDialogError(error);
    }
  }

  function setPhotoUploadStage(ctx, text) {
    if (!ctx?.photo) return;
    ctx.photo.uploadStage = text || "";
    if (dialogContext === ctx) photoStatus(text);
  }

  async function uploadPhotoItem(entityId, ctx, item) {
    const p = ctx.photo;
    const baseBody = {
      entity_type: p.entityType || "memory",
      entity_id: Number(entityId),
      filename: item.filename,
      mime_type: item.mimeType,
      operation_id: item.operationId || ""
    };
    const size = Number(item.size) || Number(item.file?.size) || 0;
    const report = (percent) => {
      const value = Math.max(0, Math.min(100, Math.round(percent)));
      const doneBytes = size ? Math.min(size, Math.round((size * value) / 100)) : 0;
      const bytes = size ? ` · ${photoSizeLabel(doneBytes)} / ${photoSizeLabel(size)}` : "";
      setPhotoUploadStage(ctx, `Загрузка фотографии… ${value}%${bytes}`);
    };
    const base64Length = Math.ceil(size / 3) * 4;
    const cancelled = () => {
      const error = new Error("Загрузка фотографии отменена");
      error.code = "PHOTO_UPLOAD_CANCELLED";
      return error;
    };
    const checkCancelled = () => {
      if (p.cancelRequested) throw cancelled();
    };
    try {
      checkCancelled();
      if (base64Length <= PHOTO_DIRECT_BASE64_LIMIT) {
        report(0);
        try {
          const { dataBase64 } = await readFileAsBase64(item.file);
          const wholeProblem = validPhotoBase64(dataBase64, base64Length);
          if (wholeProblem) throw photoBase64Error(wholeProblem);
          const uploaded = await request("/api/photos", {
            method: "POST",
            body: { ...baseBody, data_base64: dataBase64 }
          });
          if (p.photoId) dropCachedPhoto(Number(p.photoId));
          report(100);
          return uploaded;
        } catch (error) {
          // A large direct payload may be rejected by the platform before the
          // endpoint runs. Fall back to chunked upload only in that case, so
          // an ambiguous timeout cannot create a duplicate photo.
          const payloadRejected = error?.status === 413 || error?.platformRejected;
          if (!payloadRejected || base64Length <= PHOTO_DIRECT_BASE64_SAFE_LIMIT) throw error;
        }
      }
      let uploadId = item.uploadId || "";
      let totalChunks = Number(item.totalChunks || 0);
      let chunkSize = Number(item.chunkSize || PHOTO_UPLOAD_CHUNK_SIZE);
      if (!uploadId) {
        report(0);
        const init = await request("/api/photos/upload/init", {
          method: "POST",
          body: { ...baseBody, size }
        });
        uploadId = init?.upload_id;
        if (!uploadId) throw new Error("Не удалось начать загрузку фотографии");
        item.uploadId = uploadId;
        p.activeUploadId = uploadId;
        chunkSize = Math.max(1024, Math.min(PHOTO_UPLOAD_CHUNK_SIZE, Number(init.chunk_size) || PHOTO_UPLOAD_CHUNK_SIZE));
        totalChunks = Number(init.total_chunks) || Math.ceil(base64Length / chunkSize);
        item.chunkSize = chunkSize;
        item.totalChunks = totalChunks;
      } else {
        chunkSize = Number(item.chunkSize || chunkSize);
        totalChunks = Number(item.totalChunks || Math.ceil(base64Length / chunkSize));
      }
      const uploadParallel = 8;
      const bytesPerChunk = Math.floor(chunkSize / 4) * 3;
      const totalChunksToSend = totalChunks || Math.ceil(size / bytesPerChunk);
      let completedChunks = 0;
      for (let batchStart = 0; batchStart < totalChunksToSend; batchStart += uploadParallel) {
        checkCancelled();
        const last = Math.min(batchStart + uploadParallel, totalChunksToSend) - 1;
        const jobs = await Promise.all(Array.from({ length: last - batchStart + 1 }, async (_, offsetIndex) => {
          const index = batchStart + offsetIndex;
          const start = index * bytesPerChunk;
          const end = Math.min(size, start + bytesPerChunk);
          const { dataBase64: chunkData } = await readFileAsBase64(item.file.slice(start, end));
          const expectedLength = Math.ceil((end - start) / 3) * 4;
          const chunkProblem = validPhotoBase64(chunkData, expectedLength);
          if (chunkProblem) {
            const error = photoBase64Error(`часть ${index + 1}/${totalChunks}: ${chunkProblem}`);
            error.uploadStage = `Загрузка фотографии… ${Math.round((completedChunks / Math.max(1, totalChunks)) * 100)}%`;
            throw error;
          }
          return { index, chunkData };
        }));
        checkCancelled();
        await Promise.all(jobs.map((job) => request("/api/photos/upload/chunk", {
          method: "POST",
          body: { upload_id: uploadId, index: job.index, data_base64: job.chunkData }
        })));
        checkCancelled();
        completedChunks += jobs.length;
        report((completedChunks / Math.max(1, totalChunks)) * 100);
      }
      report(100);
      setPhotoUploadStage(ctx, "Завершение загрузки… 100%");
      const finished = await request("/api/photos/upload/finish", {
        method: "POST",
        body: { upload_id: uploadId }
      });
      if (p.photoId) dropCachedPhoto(Number(p.photoId));
      item.uploadId = "";
      item.totalChunks = 0;
      p.activeUploadId = "";
      return finished;
    } catch (error) {
      error.uploadStage = p.uploadStage || "Загрузка фотографии…";
      // Отменённая загрузка удалена на сервере: повтор начинается с нового
      // init, а не продолжает удалённый upload_id.
      if (error?.code === "PHOTO_UPLOAD_CANCELLED") {
        item.uploadId = "";
        item.totalChunks = 0;
        p.activeUploadId = "";
      }
      throw error;
    }
  }

  async function uploadMemoryPhoto(memoryId, ctx) {
    const p = ctx?.photo;
    if (!p || !p.items?.length) return null;
    const totalBytes = p.items.reduce((sum, item) => sum + (Number(item.size) || 0), 0) || 1;
    let settledBytes = 0;
    let state = null;
    p.uploading = true;
    p.cancelRequested = false;
    if (dialogContext === ctx) renderPhotoBlock();
    try {
      while (p.items.length) {
        if (p.cancelRequested) {
          const error = new Error("Загрузка фотографии отменена");
          error.code = "PHOTO_UPLOAD_CANCELLED";
          throw error;
        }
        const item = p.items[0];
        const itemBytes = Number(item.size) || 1;
        const baseDone = settledBytes;
        const report = (percent) => {
          const overall = Math.min(100, Math.round((baseDone + itemBytes * percent / 100) / totalBytes * 100));
          setPhotoUploadStage(ctx, `Загрузка фотографии… ${overall}%`);
        };
        state = await uploadPhotoItem(memoryId, ctx, item);
        settledBytes += itemBytes;
        report(100);
        p.items.shift();
      }
      setPhotoUploadStage(ctx, "");
      return state;
    } catch (error) {
      error.uploadStage = p.uploadStage || "Загрузка фотографии…";
      throw error;
    } finally {
      p.uploading = false;
      p.cancelRequested = false;
      p.activeUploadId = "";
      if (dialogContext === ctx) renderPhotoBlock();
    }
  }

  function markPhotoUploadFailed(ctx, error) {
    if (!ctx?.photo) return;
    ctx.photo.busy = false;
    ctx.photo.uploadFailed = error?.code !== "PHOTO_UPLOAD_CANCELLED";
    ctx.photo.uploadStage = "";
    ctx.photo.uploadError = apiErrorMessage(error);
    if (dialogContext === ctx) {
      renderPhotoBlock();
      photoStatus("");
    }
  }

  async function retryPhotoUpload(ctx) {
    if (!ctx?.photo || ctx.photo.busy) return;
    hideDialogError();
    const memoryId = Number(ctx.photo.createdEntityId || ctx.photo.createdMemoryId || 0);
    if (!memoryId) {
      markPhotoUploadFailed(ctx, new Error("Сначала сохраните запись, затем повторите загрузку фото"));
      showDialogError(new Error("Сначала сохраните запись, затем повторите загрузку фото"));
      return;
    }
    ctx.photo.busy = true;
    ctx.photo.uploadFailed = false;
    ctx.photo.uploadError = "";
    if (dialogContext === ctx) renderPhotoBlock();
    photoStatus("Загружаем фото…");
    try {
      const state = await uploadMemoryPhoto(memoryId, ctx);
      ctx.photo.busy = false;
      ctx.photo.uploadFailed = false;
      ctx.photo.uploadError = "";
      hideDialogError();
      if (dialogContext === ctx) {
        appState = state || appState;
        dialog.close();
        render();
      }
    } catch (error) {
      markPhotoUploadFailed(ctx, error);
      showDialogError(error);
    }
  }

  async function applyPhotoContextChanges(entityId, ctx) {
    const p = ctx?.photo;
    if (!p) return null;
    let state = null;
    for (const id of [...(p.removedIds || [])]) {
      try {
        state = await request(`/api/photos/${Number(id)}`, { method: "DELETE" });
      } catch (error) {
        if (error?.status !== 404) throw error;
        state = await request("/api/state").catch(() => state);
      }
      dropCachedPhoto(Number(id));
      p.removedIds = p.removedIds.filter((value) => Number(value) !== Number(id));
    }
    if (p.items?.length) {
      const uploaded = await uploadMemoryPhoto(entityId, ctx);
      if (uploaded) state = uploaded;
    }
    return state;
  }

  function trackPhotoObjectUrl(container, url, bucket = null) {
    container.__photoObjectUrl = url;
    photoObjectUrlOwners.set(url, { container, bucket });
    if (bucket) bucket.add(url);
    return url;
  }

  function revokePhotoObjectUrl(url) {
    if (!url) return;
    try { URL.revokeObjectURL(url); } catch {}
    activePhotoObjectUrls.delete(url);
    wishPhotoObjectUrls.delete(url);
    const owner = photoObjectUrlOwners.get(url);
    if (owner?.container && owner.container.__photoObjectUrl === url) owner.container.__photoObjectUrl = "";
    photoObjectUrlOwners.delete(url);
  }

  function revokeContainerPhotoUrl(container) {
    const url = container?.__photoObjectUrl;
    if (url) {
      revokePhotoObjectUrl(url);
      if (container) container.__photoObjectUrl = "";
    }
  }

  function revokePhotoUrlsWithin(root) {
    if (!root) return;
    for (const [url, owner] of [...photoObjectUrlOwners.entries()]) {
      const container = owner?.container;
      if (container === root || (container && root.contains?.(container))) revokePhotoObjectUrl(url);
    }
    root.querySelectorAll?.("*")?.forEach((el) => {
      if (el.__photoLoadId) el.__photoLoadId = Number(el.__photoLoadId) + 1;
    });
  }

  function decodePhotoChunkBase64(value) {
    const text = String(value || "");
    let binary;
    try {
      binary = atob(text);
    } catch {
      const error = new Error("Повреждённые данные фотографии");
      error.code = "INVALID_PHOTO_DATA";
      throw error;
    }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  const memoryPhotoCache = new Map();
  // G-1: кэш — только временная RAM-оптимизация (не квота хранилища).
  // Запись не владеет object URL: каждый DOM-потребитель создаёт и отзывает
  // свой URL, поэтому вытеснение из кэша не ломает видимые плитки и viewer.
  const MEMORY_PHOTO_CACHE_MAX_ENTRIES = 24;
  const MEMORY_PHOTO_CACHE_MAX_BYTES = 48 * 1024 * 1024;

  function dropCachedPhoto(photoId) {
    memoryPhotoCache.delete(Number(photoId));
  }

  function cacheMemoryPhoto(photoId, meta, blob) {
    const key = Number(photoId);
    dropCachedPhoto(key);
    const entry = {
      blob,
      filename: meta.filename || "photo",
      mimeType: meta.mime_type || "application/octet-stream",
      size: Number(meta.size) || blob.size,
      sha256: String(meta.sha256 || "").toLowerCase()
    };
    memoryPhotoCache.set(key, entry);
    let totalBytes = 0;
    for (const item of memoryPhotoCache.values()) totalBytes += Number(item.size) || 0;
    while (memoryPhotoCache.size > MEMORY_PHOTO_CACHE_MAX_ENTRIES || totalBytes > MEMORY_PHOTO_CACHE_MAX_BYTES) {
      const oldest = memoryPhotoCache.entries().next().value;
      if (!oldest) break;
      dropCachedPhoto(oldest[0]);
      totalBytes -= Number(oldest[1].size) || 0;
    }
    return entry;
  }

  async function savePhotoEntryToDevice(entry) {
    const filename = entry.filename || "photo";
    const type = entry.mimeType || "application/octet-stream";
    try {
      const file = new File([entry.blob], filename, { type });
      if (navigator.share && navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: filename });
        showToast("Фото сохранено");
        return;
      }
    } catch (error) {
      if (error?.name === "AbortError") return;
    }
    const url = URL.createObjectURL(entry.blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} }, 60000);
    showToast("Фото сохранено в файлы устройства");
  }

  function showPhotoDisplayFallback(container, entry, options = {}) {
    if (!container) return;
    const compact = Boolean(options.compact);
    const message = "Формат не отображается в этом приложении, но оригинал сохранён.";
    // PD-PHOTOS-007: плитка галереи не сохраняет файл — нажатие открывает
    // полноэкранный просмотр, где сохранение доступно единственной кнопкой.
    if (typeof options.onOpen === "function") {
      container.innerHTML = `<button type="button" class="memory-photo-open memory-photo-fallback" aria-label="${esc(message)}"><span class="photo-format-fallback" role="note">${esc(message)}</span></button>`;
      container.querySelector(".memory-photo-open")?.addEventListener("click", options.onOpen);
      return;
    }
    if (compact) {
      container.innerHTML = `<button type="button" class="wish-photo-link photo-format-fallback" aria-label="${esc(message)}"><span aria-hidden="true">?</span></button>`;
      container.querySelector(".photo-format-fallback")?.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        savePhotoEntryToDevice(entry);
      });
      return;
    }
    container.innerHTML = `<p class="photo-status photo-format-fallback" role="note">${esc(message)}</p>`;
  }

  function attachPhotoDisplayError(container, entry, options = {}) {
    const img = container.querySelector("img");
    if (!img) return;
    img.addEventListener("error", () => {
      revokeContainerPhotoUrl(container);
      showPhotoDisplayFallback(container, entry, options);
    }, { once: true });
  }

  function renderMemoryPhoto(container, photoId, entry, photoIds = null) {
    revokeContainerPhotoUrl(container);
    const src = entry.url || trackPhotoObjectUrl(container, URL.createObjectURL(entry.blob), activePhotoObjectUrls);
    const ids = Array.isArray(photoIds) && photoIds.length ? photoIds.map(Number) : [Number(photoId)];
    const index = Math.max(0, ids.indexOf(Number(photoId)));
    const open = () => openPhotoViewer(ids, index, entry);
    container.innerHTML = `
      <button type="button" class="memory-photo-open" aria-label="Открыть фотографию">
        <img class="memory-photo-img" src="${src}" alt="${esc(entry.filename || "Фото")}">
      </button>
    `;
    attachPhotoDisplayError(container, entry, { onOpen: open });
    container.querySelector(".memory-photo-open")?.addEventListener("click", open);
  }

  function renderWishPhoto(container, photoId, entry) {
    revokeContainerPhotoUrl(container);
    const src = entry.url || trackPhotoObjectUrl(container, URL.createObjectURL(entry.blob), wishPhotoObjectUrls);
    container.innerHTML = `
      <button type="button" class="wish-photo-link" data-action="open-photo-viewer" data-photo-ids="${Number(photoId)}" data-photo-index="0" aria-label="Открыть фотографию">
        <img class="wish-photo-img" src="${src}" alt="${esc(entry.filename || "Фото")}">
      </button>
    `;
    attachPhotoDisplayError(container, entry, { compact: true });
  }

  function renderMemoryPreviewPhoto(container, photoId, entry, photoIds = null) {
    revokeContainerPhotoUrl(container);
    const src = entry.url || trackPhotoObjectUrl(container, URL.createObjectURL(entry.blob), activePhotoObjectUrls);
    container.innerHTML = `<img class="memory-photo-preview-img" src="${src}" alt="${esc(entry.filename || "Фото")}">`;
    attachPhotoDisplayError(container, entry, { compact: true });
  }

  function memoryPhotoIds(item) {
    const list = Array.isArray(item?.photo_ids) ? item.photo_ids.map(Number).filter((id) => Number.isInteger(id) && id > 0) : [];
    if (list.length) return list;
    return Number(item?.photo_id) > 0 ? [Number(item.photo_id)] : [];
  }

  const photoInflightLoads = new Map();
  const photoLoadQueue = [];
  let photoLoadActive = 0;
  const PHOTO_LOAD_CONCURRENCY = 2;

  async function withPhotoLoadSlot(task) {
    if (photoLoadActive >= PHOTO_LOAD_CONCURRENCY) {
      await new Promise((resolve) => photoLoadQueue.push(resolve));
    }
    photoLoadActive += 1;
    try {
      return await task();
    } finally {
      photoLoadActive -= 1;
      const next = photoLoadQueue.shift();
      if (next) next();
    }
  }

  const photoLazyObserver = (() => {
    if (typeof IntersectionObserver !== "function") return null;
    try {
      return new IntersectionObserver((entries, observer) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          observer.unobserve(entry.target);
          const start = entry.target.__photoHydrate;
          if (typeof start === "function") {
            entry.target.__photoHydrate = null;
            start();
          }
        }
      }, { rootMargin: "240px 0px" });
    } catch {
      return null;
    }
  })();

  function hydratePhotoWhenVisible(container, start) {
    if (!container) return;
    if (!photoLazyObserver || container.isConnected === false) {
      start();
      return;
    }
    container.__photoHydrate = start;
    photoLazyObserver.observe(container);
  }

  async function hydrateMemoryPhoto(container, photoId, options = {}) {
    if (!container || !photoId) return;
    revokeContainerPhotoUrl(container);
    const cachedKey = Number(photoId);
    const renderPhoto = options.render || null;
    const cached = memoryPhotoCache.get(Number(photoId));
    if (cached) {
      // True LRU: a reused original moves to the newest position.
      memoryPhotoCache.delete(cachedKey);
      memoryPhotoCache.set(cachedKey, cached);
      if (renderPhoto) renderPhoto(container, photoId, cached);
      else renderMemoryPhoto(container, photoId, cached);
      return;
    }
    const loadId = Number(container.__photoLoadId || 0) + 1;
    container.__photoLoadId = loadId;
    const isCurrent = () => container.__photoLoadId === loadId && container.isConnected && (options.allowOutsideDialog || dialog.open);
    const progress = (text) => {
      if (!isCurrent()) return;
      container.innerHTML = `<p class="photo-meta" data-photo-progress>${esc(text)}</p>`;
    };
    progress("0%");
    try {
      let task = photoInflightLoads.get(cachedKey);
      if (!task) {
        task = withPhotoLoadSlot(async () => {
          const meta = await request(`/api/photos/${photoId}`);
          const totalSize = Number(meta.size);
          if (!Number.isSafeInteger(totalSize) || totalSize <= 0) throw new Error("Некорректный размер фотографии");
          const requestedChunkSize = Number(meta.chunk_size) || PHOTO_DOWNLOAD_CHUNK_SIZE;
          const chunkSize = Math.max(1024, Math.min(requestedChunkSize, PHOTO_DOWNLOAD_CHUNK_SIZE));
          const totalChunks = Math.max(1, Math.ceil(totalSize / chunkSize));
          if (Number(meta.total_chunks) && Number(meta.total_chunks) !== totalChunks) {
            throw new Error("Некорректные параметры загрузки фотографии");
          }
          const assembled = new Uint8Array(totalSize);
          let receivedBytes = 0;
          const downloadParallel = 8;
          progress("0%");
          for (let batchStart = 0; batchStart < totalChunks; batchStart += downloadParallel) {
            const last = Math.min(batchStart + downloadParallel, totalChunks) - 1;
            progress(`${Math.round((batchStart / totalChunks) * 100)}%`);
            const jobs = [];
            for (let index = batchStart; index <= last; index += 1) {
              const offset = index * chunkSize;
              jobs.push({ index, offset, expected: Math.min(chunkSize, totalSize - offset) });
            }
            const results = await Promise.all(jobs.map(async (job) => ({
              job,
              part: await request(`/api/photos/${photoId}/chunk?offset=${job.offset}&length=${job.expected}`)
            })));
            for (const { job, part } of results) {
              if (Number(part.offset) !== job.offset || Number(part.total_size) !== totalSize) {
                throw new Error("Получена часть фотографии с неверным смещением");
              }
              const bytes = decodePhotoChunkBase64(part.data_base64 || "");
              if (bytes.length !== job.expected || Number(part.length) !== job.expected || job.offset + bytes.length > totalSize) {
                throw new Error("Получена часть фотографии неверного размера");
              }
              assembled.set(bytes, job.offset);
              receivedBytes += bytes.length;
            }
            progress(`${Math.min(100, Math.round((receivedBytes / totalSize) * 100))}%`);
          }
          if (receivedBytes !== totalSize) throw new Error("Фотография загружена не полностью");
          progress("100%");
          const digest = await crypto.subtle.digest("SHA-256", assembled);
          const sha256 = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
          if (sha256 !== String(meta.sha256 || "").toLowerCase()) {
            throw new Error("Контрольная сумма фотографии не совпала");
          }
          const blob = new Blob([assembled], { type: meta.mime_type || "application/octet-stream" });
          return { meta, blob };
        });
        photoInflightLoads.set(cachedKey, task);
        task.then(() => {
          if (photoInflightLoads.get(cachedKey) === task) photoInflightLoads.delete(cachedKey);
        }, () => {
          if (photoInflightLoads.get(cachedKey) === task) photoInflightLoads.delete(cachedKey);
        });
      }
      const loaded = await task;
      if (!isCurrent()) return;
      const { meta, blob } = loaded;
      const entry = cacheMemoryPhoto(photoId, meta, blob);
      if (renderPhoto) renderPhoto(container, photoId, entry);
      else renderMemoryPhoto(container, photoId, entry);
    } catch (error) {
      if (!isCurrent()) return;
      if (options.compact) {
        container.innerHTML = `<span class="wish-photo-retry" role="button" data-photo-download-retry="${Number(photoId)}">Повторить</span>`;
      } else if (options.gallery) {
        container.innerHTML = `
          <p class="photo-status is-error">${esc(apiErrorMessage(error))}</p>
          <button type="button" class="secondary photo-retry" data-photo-download-retry="${Number(photoId)}">Повторить</button>
        `;
      } else {
        container.innerHTML = `
          <p class="photo-status is-error">${esc(apiErrorMessage(error))}</p>
          <button type="button" class="secondary full photo-retry" data-photo-download-retry="${Number(photoId)}">Повторить загрузку фото</button>
        `;
      }
      container.querySelector("[data-photo-download-retry]")?.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        hydrateMemoryPhoto(container, photoId, options);
      });
    }
  }

  function hydrateWishPhotos() {
    document.querySelectorAll("[data-wish-photo]").forEach((container) => {
      const photoId = Number(container.dataset.wishPhoto);
      hydratePhotoWhenVisible(container, () => hydrateMemoryPhoto(container, photoId, {
        allowOutsideDialog: true,
        compact: true,
        render: renderWishPhoto
      }));
    });
  }

  function hydrateMemoryPreviews() {
    document.querySelectorAll("[data-memory-preview-photo]").forEach((container) => {
      const ids = memoryPreviewIds(container);
      const firstId = Number(container.dataset.memoryPreviewPhoto);
      hydratePhotoWhenVisible(container, () => hydrateMemoryPhoto(container, firstId, {
        allowOutsideDialog: true,
        compact: true,
        render: (target, photoId, entry) => renderMemoryPreviewPhoto(target, photoId, entry, ids)
      }));
    });
  }

  function memoryPreviewIds(container) {
    const raw = String(container?.dataset?.photoIds || container?.dataset?.memoryPreviewPhoto || "");
    return raw.split(",").map((value) => Number(value)).filter((id) => Number.isInteger(id) && id > 0);
  }

  let photoViewerState = null;
  let photoViewerEl = null;

  function ensurePhotoViewerEl() {
    if (photoViewerEl) return photoViewerEl;
    const el = document.createElement("div");
    el.id = "photo-viewer";
    el.className = "photo-viewer";
    el.hidden = true;
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-modal", "true");
    el.setAttribute("aria-label", "Просмотр фотографии");
    el.innerHTML = `
      <div class="photo-viewer-top">
        <button type="button" class="photo-viewer-close" data-viewer-close aria-label="Закрыть просмотр">×</button>
        <span class="photo-viewer-counter" data-viewer-counter></span>
      </div>
      <div class="photo-viewer-stage" data-viewer-stage></div>
      <div class="photo-viewer-bottom">
        <button type="button" class="secondary photo-viewer-save" data-viewer-save disabled>Сохранить в галерею</button>
      </div>
    `;
    el.querySelector("[data-viewer-close]")?.addEventListener("click", () => closePhotoViewer());
    el.querySelector("[data-viewer-save]")?.addEventListener("click", () => {
      if (photoViewerState?.entry) savePhotoEntryToDevice(photoViewerState.entry);
    });
    const stage = el.querySelector("[data-viewer-stage]");
    let swipe = null;
    const resetTransform = () => {
      const img = stage?.querySelector(".photo-viewer-img");
      if (img) img.style.transform = "";
    };
    el.addEventListener("touchstart", (e) => {
      if (!photoViewerState || e.touches.length !== 1) {
        swipe = null;
        return;
      }
      const touch = e.touches[0];
      swipe = { x: touch.clientX, y: touch.clientY, edge: touch.clientX <= 28 };
    }, { passive: true });
    el.addEventListener("touchmove", (e) => {
      if (!photoViewerState || !swipe || e.touches.length !== 1) return;
      const touch = e.touches[0];
      const dx = touch.clientX - swipe.x;
      const dy = touch.clientY - swipe.y;
      if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 6) {
        const img = stage.querySelector(".photo-viewer-img");
        if (img) img.style.transform = `translateX(${dx * 0.35}px)`;
        e.preventDefault();
      }
    }, { passive: false });
    el.addEventListener("touchend", (e) => {
      if (!photoViewerState || !swipe) return;
      const touch = e.changedTouches[0];
      const dx = touch ? touch.clientX - swipe.x : 0;
      const dy = touch ? touch.clientY - swipe.y : 0;
      const fromEdge = swipe.edge;
      swipe = null;
      resetTransform();
      if (Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy)) return;
      if (dx > 0) {
        if (fromEdge) {
          closePhotoViewer();
        } else if (photoViewerState.index > 0) {
          showPhotoViewerIndex(photoViewerState.index - 1);
        }
      } else if (photoViewerState.index < photoViewerState.ids.length - 1) {
        showPhotoViewerIndex(photoViewerState.index + 1);
      }
    }, { passive: true });
    el.addEventListener("touchcancel", () => {
      swipe = null;
      resetTransform();
    }, { passive: true });
    photoViewerEl = el;
    document.body.appendChild(el);
    return el;
  }

  function renderViewerPhoto(container, photoId, entry) {
    if (!photoViewerState) return;
    revokeContainerPhotoUrl(container);
    const src = entry.url || trackPhotoObjectUrl(container, URL.createObjectURL(entry.blob), activePhotoObjectUrls);
    container.innerHTML = `<img class="photo-viewer-img" src="${src}" alt="${esc(entry.filename || "Фото")}">`;
    const img = container.querySelector("img");
    img?.addEventListener("error", () => {
      revokeContainerPhotoUrl(container);
      container.innerHTML = `<p class="photo-status is-error" role="note">Формат не отображается в этом приложении, но оригинал сохранён. Его можно сохранить в галерею.</p>`;
    }, { once: true });
    photoViewerState.entry = entry;
    const save = photoViewerState.el?.querySelector("[data-viewer-save]");
    if (save) save.disabled = false;
  }

  function showPhotoViewerIndex(index, initialEntry = null) {
    const state = photoViewerState;
    if (!state) return;
    const maxIndex = Math.max(0, state.ids.length - 1);
    const nextIndex = Math.max(0, Math.min(maxIndex, Number(index) || 0));
    state.index = nextIndex;
    state.entry = initialEntry || null;
    const stage = state.el.querySelector("[data-viewer-stage]");
    const counter = state.el.querySelector("[data-viewer-counter]");
    const save = state.el.querySelector("[data-viewer-save]");
    if (counter) counter.textContent = `${nextIndex + 1} / ${state.ids.length}`;
    if (save) save.disabled = true;
    if (!stage) return;
    const photoId = state.ids[nextIndex];
    if (initialEntry) {
      renderViewerPhoto(stage, photoId, initialEntry);
      return;
    }
    hydrateMemoryPhoto(stage, photoId, {
      allowOutsideDialog: true,
      render: (target, id, entry) => renderViewerPhoto(target, id, entry)
    });
  }

  function openPhotoViewer(ids, index = 0, initialEntry = null) {
    const safeIds = (Array.isArray(ids) ? ids : [ids]).map(Number).filter((id) => Number.isInteger(id) && id > 0);
    if (!safeIds.length) return;
    const el = ensurePhotoViewerEl();
    const host = dialog?.open ? dialog : document.body;
    if (el.parentElement !== host) host.appendChild(el);
    el.hidden = false;
    document.documentElement.classList.add("dialog-locked");
    photoViewerState = { ids: safeIds, index: 0, entry: initialEntry || null, el };
    showPhotoViewerIndex(index, initialEntry);
    syncTopControls();
  }

  function closePhotoViewer() {
    const state = photoViewerState;
    if (!state) return;
    const el = state.el;
    const stage = el.querySelector("[data-viewer-stage]");
    if (stage) {
      revokeContainerPhotoUrl(stage);
      stage.__photoLoadId = Number(stage.__photoLoadId || 0) + 1;
      stage.innerHTML = "";
    }
    photoViewerState = null;
    el.hidden = true;
    if (el.parentElement !== document.body) document.body.appendChild(el);
    if (!dialog?.open) document.documentElement.classList.remove("dialog-locked");
    syncTopControls();
  }

  function attachmentDisplayKind(item) {
    if (item?.source === "photo" || item?.kind === "photo") return "photo";
    return item?.kind === "video" ? "video" : "document";
  }

  function attachmentFileRowHtml(item) {
    const kind = attachmentDisplayKind(item);
    const name = esc(item.filename || "Файл");
    const prefix = kind === "video" ? "▶ " : "";
    return `<div class="memory-attachment-row" data-attachment-row="${Number(item.id)}">
      <button type="button" class="memory-doc-open" data-attachment-open="${Number(item.id)}" title="${name}">${prefix}${name}</button>
      <button type="button" class="secondary memory-doc-download" data-attachment-download="${Number(item.id)}" aria-label="Скачать ${name}">Скачать</button>
    </div>`;
  }

  function memoryGalleryHtml(items, total) {
    const photos = items.filter((entry) => attachmentDisplayKind(entry) === "photo");
    const files = items.filter((entry) => attachmentDisplayKind(entry) !== "photo");
    if (!items.length) return "";
    return `
      <section class="memory-photo-gallery" aria-label="Вложения">
        <p class="memory-photo-count">Вложения · ${Number(total) || items.length}</p>
        ${photos.length ? `<div class="memory-photo-grid">
          ${photos.map((entry, index) => `<div class="memory-photo" data-memory-photo="${Number(entry.id)}" data-photo-index="${index}"><p class="photo-meta" data-photo-progress>0%</p></div>`).join("")}
        </div>` : ""}
        ${files.length ? `<div class="memory-attachment-list">${files.map(attachmentFileRowHtml).join("")}</div>` : ""}
        <div class="memory-gallery-more" data-memory-gallery-more></div>
      </section>`;
  }

  async function fetchAttachmentEntry(item) {
    const prefix = item?.source === "photo" ? "photos" : "attachments";
    const id = Number(item.id);
    const meta = await request(`/api/${prefix}/${id}`);
    const totalSize = Number(meta.size);
    const chunkSize = Math.max(1024, Math.min(Number(meta.chunk_size) || PHOTO_DOWNLOAD_CHUNK_SIZE, PHOTO_DOWNLOAD_CHUNK_SIZE));
    const totalChunks = Math.max(1, Math.ceil(totalSize / chunkSize));
    let assembled;
    for (let index = 0; index < totalChunks; index += 8) {
      const jobs = [];
      for (let i = index; i < Math.min(index + 8, totalChunks); i += 1) {
        const offset = i * chunkSize;
        const length = Math.min(chunkSize, totalSize - offset);
        jobs.push({ offset, length });
      }
      const parts = await Promise.all(jobs.map((job) => request(`/api/${prefix}/${id}/chunk?offset=${job.offset}&length=${job.length}`)));
      if (!assembled) assembled = new Uint8Array(totalSize);
      for (let i = 0; i < parts.length; i += 1) {
        assembled.set(decodePhotoChunkBase64(parts[i].data_base64 || ""), jobs[i].offset);
      }
    }
    const blob = new Blob([assembled || new Uint8Array(0)], { type: meta.mime_type || "application/octet-stream" });
    return { blob, filename: meta.filename || "file", mimeType: meta.mime_type || "application/octet-stream", size: totalSize };
  }

  async function downloadAttachmentEntry(item) {
    try {
      const entry = await fetchAttachmentEntry(item);
      await savePhotoEntryToDevice(entry);
    } catch (error) {
      showToast(apiErrorMessage(error));
    }
  }

  async function openAttachmentEntry(item) {
    try {
      const entry = await fetchAttachmentEntry(item);
      const url = URL.createObjectURL(entry.blob);
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} }, 120000);
      if (attachmentDisplayKind(item) === "video") {
        return { kind: "video", url, entry };
      }
      const win = window.open(url, "_blank", "noopener");
      if (!win) await savePhotoEntryToDevice(entry);
    } catch (error) {
      showToast(apiErrorMessage(error));
    }
    return null;
  }

  function parseTagsText(value) {
    return String(value || "").split(",").map((part) => part.trim()).filter(Boolean);
  }
  function tagsFieldHtml(tags = []) {
    return `<label class="field"><span>Теги (через запятую)</span><input name="tags" data-fmt="none" maxlength="300" placeholder="Дом, Путешествия" value="${esc((tags || []).join(", "))}"></label>`;
  }
  function tagChipsHtml(tags = []) {
    if (!Array.isArray(tags) || !tags.length) return "";
    return `<div class="tag-chips">${tags.map((tag) => `<span class="tag-chip">#${esc(String(tag))}</span>`).join("")}</div>`;
  }

  function memoryItem(item) {
    // Карточка кликабельна целиком (open-memory): в списке видно несколько
    // строк (line-clamp в CSS), полный текст — в диалоге чтения. Первое фото
    // показывается маленьким превью, а несколько вложений намекают стопкой
    // глухих слоёв — тем же приёмом, что у группы во вкладке «Кино».
    const photoIds = memoryPhotoIds(item);
    const layerCount = Math.min(2, Math.max(0, Math.max(Number(item?.photo_count) || 0, photoIds.length) - 1));
    const layers = Array.from({ length: layerCount }, (_, i) => `<span class="memory-photo-stack__layer" style="--layer:${layerCount - i}" aria-hidden="true"></span>`).join("");
    const photoPreview = photoIds.length ? `
          <div class="memory-photo-stack" data-layers="${layerCount}">
            ${layers}
            <button type="button" class="memory-photo-preview" data-action="open-photo-viewer" data-photo-ids="${photoIds.join(",")}" data-photo-index="0" aria-label="${photoIds.length > 1 ? `Открыть фотографии (${photoIds.length})` : "Открыть фотографию"}">
              <span class="memory-photo-preview-frame" data-memory-preview-photo="${photoIds[0]}"></span>
            </button>
          </div>` : "";
    return `
      <article class="card memory-card" data-action="open-memory" data-id="${item.id}" role="button" tabindex="0" aria-label="Открыть запись дневника">
        <div class="item-row">
          ${photoPreview}
          <div class="item-main">
            ${item.title ? `<h3 class="item-title">${renderRichText(item.title)}</h3>` : ""}
            <p class="memory-body">${renderRichText(item.body)}</p>
            ${typeof tagChipsHtml === "function" ? tagChipsHtml(item.tags) : ""}
            <div class="item-meta">
              <span class="memory-author">${esc(item.display_name || "Партнёр")}</span>
              <span>· ${esc(formatDay(item.day))}</span>
            </div>
          </div>
          ${itemActions([
            itemActionButton({ action: "edit-item", type: "memories", id: item.id, label: "Редактировать", icon: EDIT_ICON, disabled: partnerMissing() }),
            itemActionButton({ action: "delete-item", type: "memories", id: item.id, label: "Удалить", icon: DELETE_ICON, disabled: partnerMissing() })
          ].join("\n            "))}
        </div>
      </article>
    `;
  }

  function wishItem(item, editable = true) {
    const canEdit = editable && Number(item.owner_id) === Number(appState.user.tg_id);
    const isPrivate = Number(item.is_private) === 1;
    // «Скопировать» — чтение, доступно обоим партнёрам: мутации (исполнено/
    // правка/удаление) остаются только владельцу, копирование — всем.
    // Без ссылки в меню только «Скопировать название»; со ссылкой —
    // название, ссылка и всё вместе (прежнее поведение одним пунктом).
    const hasUrl = Boolean(String(item.url || "").trim());
    const shareButtons = hasUrl
      ? [
          itemActionButton({ action: "share-wish", type: "wishes", id: item.id, part: "name", label: "Скопировать название", icon: LINK_TEXT_ICON }),
          itemActionButton({ action: "share-wish", type: "wishes", id: item.id, part: "url", label: "Скопировать ссылку", icon: LINK_TEXT_ICON }),
          itemActionButton({ action: "share-wish", type: "wishes", id: item.id, part: "all", label: "Скопировать все", icon: COPY_ICON })
        ]
      : [
          itemActionButton({ action: "share-wish", type: "wishes", id: item.id, part: "name", label: "Скопировать название", icon: LINK_TEXT_ICON })
        ];
    const actions = [
      ...shareButtons,
      ...(canEdit && isPrivate && appState.pair?.user_b ? [
        itemActionButton({ action: "share-private-wish", id: item.id, label: "Поделиться с партнёром", icon: LINK_ICON })
      ] : []),
      ...(canEdit ? [
        itemActionButton({ action: "done-item", type: "wishes", id: item.id, label: "Исполнено", icon: DONE_ICON }),
        itemActionButton({ action: "edit-item", type: "wishes", id: item.id, label: "Редактировать", icon: EDIT_ICON }),
        itemActionButton({ action: "delete-item", type: "wishes", id: item.id, label: "Удалить", icon: DELETE_ICON })
      ] : [])
    ].join("\n      ");
    // Кнопка «Ссылка» — действие карточки: по центру, с симметричным отступом
    // (как «Сохранить пояс» и прочие card-action), а не прижата к заголовку.
    return `
      <article class="card">
        <div class="item-row">
          ${item.photo_id ? `<div class="wish-photo" data-wish-photo="${Number(item.photo_id)}"><p class="photo-meta" data-photo-progress>0%</p></div>` : ""}
          <div class="item-main">
            ${isPrivate ? `<div class="item-meta"><span class="day-chip is-private">Личное</span></div>` : ""}
            <h3 class="item-title">${renderRichText(item.body)}</h3>
            ${item.comment ? `<div class="wish-comment">${renderRichText(item.comment)}</div>` : ""}
          </div>
          ${itemActions(actions)}
        </div>
        ${item.url ? `<button class="secondary full card-action" data-action="open-url" data-url="${esc(item.url)}">Ссылка</button>` : ""}
      </article>
    `;
  }

  // Текст для «Поделиться»: название, уточнение и ссылка — по строке каждое.
  function wishShareText(wish) {
    const body = String(wish?.body || "").trim();
    const comment = String(wish?.comment || "").trim();
    const url = String(wish?.url || "").trim();
    return [body, comment, url].filter(Boolean).join("\n");
  }

  // PD-WISHES-001: ссылку без схемы дополняем https:// — сервер принимает
  // только http/https, а пользователь часто вводит «ozon.ru/...».
  function wishUrlFromInput(value) {
    const url = String(value ?? "").trim();
    if (!url || /^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return url;
    return `https://${url}`;
  }

  // Части «Поделиться» из меню ⋮: name — название с уточнением без ссылки,
  // url — только ссылка, all — всё вместе (прежний wishShareText целиком).
  function wishSharePart(wish, part) {
    const body = String(wish?.body || "").trim();
    const comment = String(wish?.comment || "").trim();
    const url = String(wish?.url || "").trim();
    if (part === "name") return [body, comment].filter(Boolean).join("\n");
    if (part === "url") return url;
    return [body, comment, url].filter(Boolean).join("\n");
  }

  function findItem(type, id) {
    const collections = {
      tasks: [...mergedArchive("tasks", appState?.tasks || []), ...mergedArchive("done_tasks", appState?.completedTasks || [])],
      dates: [...mergedArchive("dates", appState?.dates || []), ...mergedArchive("birthdays", appState?.birthdays || [])],
      memories: [...mergedArchive("memories", appState?.memories || []), ...(typeof searchState !== "undefined" ? (searchState.items || []) : []).filter((entry) => !mergedArchive("memories", appState?.memories || []).some((m) => Number(m.id) === Number(entry.id)))],
      wishes: [...mergedArchive("wishes", appState?.wishes || []), ...mergedArchive("done_wishes", appState?.completedWishes || []), ...mergedArchive("private_wishes", appState?.privateWishes || [])],
      quotes: mergedArchive("quotes", appState?.quotes || []),
      places: mergedArchive("places", appState?.places || []),
      trips: mergedArchive("trips", appState?.trips || []),
      goals: [...mergedArchive("goals", appState?.goals || []), ...mergedArchive("done_goals", appState?.completedGoals || [])],
      movies: [...mergedArchive("movies", appState?.movies || []), ...mergedArchive("watched_movies", appState?.completedMovies || [])],
      savings: mergedArchive("savings", appState?.savings || []),
      notes: notesState?.notes || []
    };
    return (collections[type] || []).find((x) => Number(x.id) === Number(id));
  }

  // Иконки действий карточек: инлайн-SVG в стиле иконок приложения
  // (stroke 1.9, как в app.html), а не текстовые глифы ↩ ✓ ✎ ✕ —
  // на мобильных глифы рендерятся шрифтом платформы (↩ даже эмодзи)
  // и выпадают из стиля кнопок.
  const REOPEN_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5 5.5 5.5 0 0 1-5.5 5.5H11"/></svg>';
  const DONE_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
  const EDIT_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4.5L19.5 9a2.1 2.1 0 0 0-3-3L5.5 17 4 20Z"/><path d="M13.5 7.5 16.5 10.5"/></svg>';
  const DELETE_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><path d="m6.5 6.5 11 11M17.5 6.5l-11 11"/></svg>';
  // Вложение записи дневника: классическая скрепка (feather) в общем стиле
  // stroke-иконок — вместо эмодзи 📎, который выбивался из палитры интерфейса.
  const PAPERCLIP_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>';
  // Копирование желания (название, уточнение, ссылка): классический значок
  // «копировать» — два перекрывающихся листа — вместо значка «поделиться»
  // из трёх кружков, который читался как шаринг, а не как копирование.
  const EYE_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.8"/></svg>';
  const EYE_OFF_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3l18 18"/><path d="M10.6 6.2A9.8 9.8 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a17 17 0 0 1-3 4"/><path d="M6.4 7.1A17.6 17.6 0 0 0 2.5 12S6 18.5 12 18.5c1.4 0 2.7-.3 3.8-.8"/></svg>';
  const DOWNLOAD_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="m7.5 10.5 4.5 4.5 4.5-4.5"/><path d="M4.5 20.5h15"/></svg>';
  const COPY_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2.2"/><path d="M5.5 15H4.8A1.8 1.8 0 0 1 3 13.2V4.8A1.8 1.8 0 0 1 4.8 3h8.4A1.8 1.8 0 0 1 15 4.8v.7"/></svg>';
  // Частичное копирование желания: «название» и «ссылка» получают составную
  // иконку «звено цепочки + строки текста» — она отличается от классического
  // значка копирования, который остаётся только у «Скопировать все».
  const LINK_TEXT_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><g transform="translate(4.4 -0.4) scale(0.62)"><path d="M9.5 14.5a4.24 4.24 0 0 0 6 0l3.2-3.2a4.24 4.24 0 1 0-6-6L11.5 6.5"/><path d="M14.5 9.5a4.24 4.24 0 0 0-6 0l-3.2 3.2a4.24 4.24 0 1 0 6 6l1.2-1.2"/></g><path d="M4.5 15.5h15M4.5 18.5h10M4.5 21h13"/></svg>';
  // Закладка «Остановились»: место, с которого продолжат просмотр.
  const RESUME_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5h12a1 1 0 0 1 1 1V21l-7-4.2L5 21V4.5a1 1 0 0 1 1-1Z"/></svg>';

  // Пункты меню действий карточек: иконка + текстовая подпись. data-type/
  // data-id/data-url добавляются только когда заданы — у deposit-saving и
  // open-url своих атрибутов нет.
  function itemActionButton(opts) {
    const { action, type, id, url, label, icon, part, disabled } = opts;
    const typeAttr = type !== undefined ? ` data-type="${esc(type)}"` : "";
    const idAttr = id !== undefined ? ` data-id="${esc(id)}"` : "";
    const urlAttr = url !== undefined ? ` data-url="${esc(url)}"` : "";
    const partAttr = part !== undefined ? ` data-part="${esc(part)}"` : "";
    const disabledAttr = disabled ? " disabled aria-disabled=\"true\"" : "";
    return `<button class="item-menu-item${disabled ? " is-disabled" : ""}" type="button" role="menuitem" data-action="${action}"${typeAttr}${idAttr}${urlAttr}${partAttr}${disabledAttr}><span class="item-menu-icon" aria-hidden="true">${icon}</span><span class="item-menu-label">${esc(label)}</span></button>`;
  }

  // Меню действий карточки: в правом верхнем углу — «⋮» без кнопочной
  // обводки; по тапу выпадает список действий. Пункты — обычные
  // data-action кнопки, их ловит общий делегированный обработчик.
  function itemActions(buttons) {
    if (!buttons) return "";
    return `<div class="item-actions">
      <button class="item-menu-toggle" type="button" data-action="item-menu-toggle" aria-label="Действия" aria-haspopup="menu" aria-expanded="false">⋮</button>
      <div class="item-menu" role="menu" hidden>${buttons}</div>
    </div>`;
  }

  // Открытое меню максимум одно: предыдущее закрывается при открытии
  // следующего и при любом другом действии/тапе мимо.
  function closeItemMenus(except) {
    document.querySelectorAll(".item-actions.is-open").forEach((el) => {
      if (el === except) return;
      el.classList.remove("is-open");
      const menu = el.querySelector(".item-menu");
      if (menu) {
        menu.hidden = true;
        // Направление и предел высоты считаются заново при каждом открытии.
        el.classList.remove("is-up");
        menu.style.maxHeight = "";
      }
      const toggle = el.querySelector(".item-menu-toggle");
      if (toggle) toggle.setAttribute("aria-expanded", "false");
    });
  }

  // Направление всплывающего меню (решение владельца 2026-11-23): меню
  // открывается в ту сторону, где для него есть место. По умолчанию — вниз;
  // вверх — если снизу его не вместить (край экрана, нижняя навигация, граница
  // прокручиваемого окна диалога). Место считают по факту: сначала меню
  // показывают, затем измеряют и при необходимости переворачивают.
  // Если меню не помещается никуда, оно остаётся на большей из сторон и
  // получает прокрутку. Общее для всех «⋮» — в списках и на карточках в окнах.
  function placeItemMenu(wrap) {
    const menu = wrap.querySelector(".item-menu");
    const toggle = wrap.querySelector(".item-menu-toggle");
    if (!menu || !toggle) return;
    const GAP = 4;    // как top/bottom: calc(100% + 4px) в стилях
    const EDGE = 8;   // отступ от края видимой области
    // Предыдущий замер не должен влиять на новый: высота — естественная.
    wrap.classList.remove("is-up");
    menu.style.maxHeight = "";
    const anchor = toggle.getBoundingClientRect();
    const height = menu.getBoundingClientRect().height;
    // Видимые границы: окно и обрезающие предки (прокручиваемый диалог).
    let top = EDGE;
    let bottom = window.innerHeight - EDGE;
    for (let el = wrap.parentElement; el && el !== document.body; el = el.parentElement) {
      if (getComputedStyle(el).overflowY === "visible") continue;
      const box = el.getBoundingClientRect();
      top = Math.max(top, box.top + EDGE);
      bottom = Math.min(bottom, box.bottom - EDGE);
    }
    // Вне окна диалога снизу место занимает нижняя навигация.
    if (!wrap.closest("dialog")) {
      const nav = document.querySelector(".bottom-nav");
      const navTop = nav ? nav.getBoundingClientRect().top : NaN;
      if (navTop > 0 && navTop < window.innerHeight) bottom = Math.min(bottom, navTop - EDGE);
    }
    const below = bottom - anchor.bottom - GAP;
    const above = anchor.top - GAP - top;
    const up = height > below && above > below;
    wrap.classList.toggle("is-up", up);
    const room = up ? above : below;
    if (height > room) menu.style.maxHeight = `${Math.max(Math.floor(room), 96)}px`;
  }

  // Монохромный огонёк серии: тонкий штрих в стиле иконок приложения вместо
  // эмодзи 🔥, выбивавшегося из монохромных пилюль статистики.
  const FLAME_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3c1.2 3-2.6 4.6-2.6 7.6a3.6 3.6 0 0 0 3.7 3.5c1.8-.1 2.9-1.7 2.6-3.8 1.9 1.5 3.1 3.6 3.1 5.8A6.8 6.8 0 0 1 5.2 15C5.2 9.4 10.4 8 12 3Z"/></svg>';

  // Звезда — вручённое желание в календаре: заливной SVG вместо текстового
  // глифа ★ (U+2605), который рендерится шрифтом платформы.
  const STAR_ICON = '<svg viewBox="0 0 24 24" width="10" height="10" fill="currentColor" stroke="none" aria-hidden="true"><path d="m12 3 2.55 5.18 5.72.83-4.14 4.03.98 5.7L12 16.45l-5.11 2.69.98-5.7-4.14-4.03 5.72-.83L12 3Z"/></svg>';

  // Шевроны стрелок календаря и ссылка в карточке фильма: SVG в толщине
  // иконок приложения вместо текстовых глифов ‹ › (базлайн глифа «плавает»
  // относительно центра кнопки — визуально стрелка стоит ниже центра).
  const CHEVRON_LEFT = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m14.5 6.5-5.5 5.5 5.5 5.5"/></svg>';
  const CHEVRON_RIGHT = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9.5 6.5 5.5 5.5-5.5 5.5"/></svg>';
  const LINK_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 14.5a4.24 4.24 0 0 0 6 0l3.2-3.2a4.24 4.24 0 1 0-6-6L11.5 6.5"/><path d="M14.5 9.5a4.24 4.24 0 0 0-6 0l-3.2 3.2a4.24 4.24 0 1 0 6 6l1.2-1.2"/></svg>';

  // Плюс — пополнить копилку.
  const PLUS_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><path d="M12 5.5v13M5.5 12h13"/></svg>';

  // Единый вид дат завершённой карточки (как у посещённых мест): дата создания
  // — серая пилюля, дата завершения справа — приглушённо-зелёная (.day-chip).
  function completionMeta(created, completed) {
    const pills = [
      created ? `<span class="day-chip is-muted">${esc(created)}</span>` : "",
      completed ? `<span class="day-chip">${esc(completed)}</span>` : ""
    ].filter(Boolean).join("");
    return pills ? `<div class="item-meta">${pills}</div>` : "";
  }

  function completedTaskItem(item) {
    const created = formatTimestamp(item.created_at);
    const completed = formatTimestamp(item.completed_at);
    // Дата исходного плана остаётся полезной и после завершения, но отсчёт
    // («через N дней» / «Время пришло») завершённому плану уже не нужен.
    const when = item.day
      ? `<span class="item-when-line">${item.is_private ? `<span class="day-chip is-private">Личное</span>` : ""}<span>${esc(formatDay(item.day))}${item.time ? ` · ${esc(item.time)}` : ""}</span></span>`
      : (item.is_private ? `<span class="day-chip is-private">Личное</span>` : "");
    return `
      <article class="card" style="opacity:0.72;">
        <div class="item-row">
          <div class="item-main">
            <h3 class="item-title" style="text-decoration:line-through;">${renderRichText(item.title)}</h3>
            ${when ? `<div class="item-meta">${when}</div>` : ""}
            ${completionMeta(created, completed)}
          </div>
          ${itemActions([
            itemActionButton({ action: "reopen-item", type: "tasks", id: item.id, label: "Вернуть в планы", icon: REOPEN_ICON }),
            itemActionButton({ action: "edit-item", type: "tasks", id: item.id, label: "Редактировать", icon: EDIT_ICON }),
            itemActionButton({ action: "delete-item", type: "tasks", id: item.id, label: "Удалить", icon: DELETE_ICON })
          ].join("\n            "))}
        </div>
      </article>
    `;
  }

  function completedWishItem(item, editable = true) {
    const canEdit = editable && Number(item.owner_id) === Number(appState.user.tg_id);
    const hasUrl = Boolean(String(item.url || "").trim());
    // PD-WISHES-001: копировать исполненное можно так же, как открытое.
    const shareActions = hasUrl ? [
      itemActionButton({ action: "share-wish", type: "wishes", id: item.id, part: "name", label: "Скопировать название", icon: LINK_TEXT_ICON }),
      itemActionButton({ action: "share-wish", type: "wishes", id: item.id, part: "url", label: "Скопировать ссылку", icon: LINK_TEXT_ICON }),
      itemActionButton({ action: "share-wish", type: "wishes", id: item.id, part: "all", label: "Скопировать все", icon: COPY_ICON })
    ] : [itemActionButton({ action: "share-wish", type: "wishes", id: item.id, part: "name", label: "Скопировать название", icon: LINK_TEXT_ICON })];
    const actions = [
      ...shareActions,
      ...(canEdit ? [
      itemActionButton({ action: "reopen-item", type: "wishes", id: item.id, label: "Вернуть в желания", icon: REOPEN_ICON }),
      itemActionButton({ action: "edit-item", type: "wishes", id: item.id, label: "Редактировать", icon: EDIT_ICON }),
      itemActionButton({ action: "delete-item", type: "wishes", id: item.id, label: "Удалить", icon: DELETE_ICON })
      ] : []),
    ].join("\n      ");
    const created = formatTimestamp(item.created_at);
    const completed = formatTimestamp(item.done_at);
    return `
      <article class="card" style="opacity:0.72;">
        <div class="item-row">
          ${item.photo_id ? `<div class="wish-photo" data-wish-photo="${Number(item.photo_id)}"><p class="photo-meta" data-photo-progress>0%</p></div>` : ""}
          <div class="item-main">
            ${Number(item.is_private) === 1 ? `<div class="item-meta"><span class="day-chip is-private">Личное</span></div>` : ""}
            <h3 class="item-title" style="text-decoration:line-through;">${renderRichText(item.body)}</h3>
            ${item.comment ? `<div class="wish-comment">${renderRichText(item.comment)}</div>` : ""}
            ${completionMeta(created, completed)}
          </div>
          ${itemActions(actions)}
        </div>
        ${item.url ? `<button class="secondary full card-action" data-action="open-url" data-url="${esc(item.url)}">Ссылка</button>` : ""}
      </article>
    `;
  }

  // Тело списочной вкладки без шапки: шапка и сегмент-переключатель живут в
  // render() и не перерисовываются при смене вида. allowWithoutPartner —
  // для личных разделов (заметки): кнопка добавления активна и без партнёра.
  function renderListTab(items, addAction, addLabel, emptyTitle, emptyCopy, renderer, allowWithoutPartner = false) {
    const disabledClass = !allowWithoutPartner && partnerMissing() ? " is-disabled" : "";
    return `
      ${items.length ? `<button class="primary full add-button${disabledClass}" type="button" data-action="${addAction}">${esc(addLabel)}</button>` : ""}
      ${items.length ? items.map(renderer).join("") : `
        <section class="card">
          <h3>${esc(emptyTitle)}</h3>
          <p>${esc(emptyCopy)}</p>
          <div style="margin-top:12px;">
            <button class="primary full${disabledClass}" type="button" data-action="${addAction}">${esc(addLabel)}</button>
          </div>
        </section>
      `}
    `;
  }

  // ------------------------------------------------------------------
  // Календарь вкладки «Наша пара»
  // ------------------------------------------------------------------
  // Работаем с календарными ключами "YYYY-MM-DD" и арифметикой Date.UTC:
  // new Date("2026-05-15") парсится как UTC-полночь и в поясе пары может
  // уехать на предыдущий день. Часовой пояс пары нужен только для «сегодня».

  function calendarPad(value) {
    return String(value).padStart(2, "0");
  }

  function calendarDayKey(year, month, day) {
    return `${year}-${calendarPad(month)}-${calendarPad(day)}`;
  }

  // Дней в месяце: день 0 следующего месяца = последний день текущего.
  function calendarDaysInMonth(year, month) {
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
  }

  // Сетка месяца, неделя с понедельника. Ячейки соседних месяцев нужны,
  // чтобы недели были ровными: они помечены inMonth: false.
  function calendarGrid(year, month) {
    const first = new Date(Date.UTC(year, month - 1, 1));
    const offset = (first.getUTCDay() + 6) % 7;
    const total = Math.ceil((offset + calendarDaysInMonth(year, month)) / 7) * 7;
    const cells = [];
    for (let i = 0; i < total; i++) {
      const cursor = new Date(Date.UTC(year, month - 1, 1 - offset + i));
      const cellYear = cursor.getUTCFullYear();
      const cellMonth = cursor.getUTCMonth() + 1;
      const cellDay = cursor.getUTCDate();
      cells.push({
        key: calendarDayKey(cellYear, cellMonth, cellDay),
        day: cellDay,
        month: cellMonth,
        year: cellYear,
        inMonth: cellMonth === month && cellYear === year
      });
    }
    return cells;
  }

  // События месяца по дням: Map<"YYYY-MM-DD", { tasks, dates, birthdays, wishes }>.
  // Планы без даты не попадают, ежегодные даты проецируются на тот же
  // месяц/день, 29 февраля в невисокосный год пропускается.
  function calendarEventIndex(tasks, dates, wishes, year, month) {
    const index = new Map();
    const push = (key, kind, item) => {
      const bucket = index.get(key) || { tasks: [], dates: [], birthdays: [], wishes: [] };
      bucket[kind].push(item);
      index.set(key, bucket);
    };
    for (const task of tasks || []) {
      if (!task.day) continue;
      const [taskYear, taskMonth, taskDay] = String(task.day).split("-").map(Number);
      // Битая дата не должна рождать ключ вида «2026-05-NaN».
      if (![taskYear, taskMonth, taskDay].every(Number.isFinite)) continue;
      if (Number(task.monthly) === 1) {
        // Ежемесячный план — в каждом месяце, где такой день существует,
        // и не раньше месяца создания (иначе точки лезут в прошлое до записи).
        if (year < taskYear || (year === taskYear && month < taskMonth)) continue;
        if (taskDay > calendarDaysInMonth(year, month)) continue;
        push(calendarDayKey(year, month, taskDay), "tasks", task);
        continue;
      }
      if (Number(task.yearly) === 1) {
        // Ежегодный план — тот же месяц-день, не раньше года создания;
        // 29 февраля в невисокосный год пропускается.
        if (year < taskYear || taskMonth !== month) continue;
        if (taskDay > calendarDaysInMonth(year, month)) continue;
        push(calendarDayKey(year, month, taskDay), "tasks", task);
        continue;
      }
      if (taskYear !== year || taskMonth !== month) continue;
      push(calendarDayKey(year, month, taskDay), "tasks", task);
    }
    for (const date of dates || []) {
      if (!date.day) continue;
      const [dateYear, dateMonth, dateDay] = String(date.day).split("-").map(Number);
      if (![dateYear, dateMonth, dateDay].every(Number.isFinite)) continue;
      // День рождения — отдельная дорожка календаря: своя точка в сетке и
      // своя подпись в списке событий дня.
      const bucketKind = date.kind === "birthday" ? "birthdays" : "dates";
      const recurs = Number(date.recurs) === 1 || date.recurs === true;
      const monthly = Number(date.monthly) === 1;
      if (monthly) {
        // Ежемесячная дата — как ежегодная, но каждый месяц того же дня,
        // и не раньше месяца создания.
        if (year < dateYear || (year === dateYear && month < dateMonth)) continue;
        if (dateDay > calendarDaysInMonth(year, month)) continue;
        push(calendarDayKey(year, month, dateDay), bucketKind, date);
        continue;
      }
      if (!recurs) {
        if (dateYear === year && dateMonth === month) {
          push(calendarDayKey(year, month, dateDay), bucketKind, date);
        }
        continue;
      }
      if (dateMonth !== month) continue;
      // Ежегодная дата не показывается раньше года, в котором её создали.
      if (year < dateYear) continue;
      // 29 февраля существует не в каждом году — не переносим на 28-е/1-е.
      if (dateDay > calendarDaysInMonth(year, month)) continue;
      push(calendarDayKey(year, month, dateDay), bucketKind, date);
    }
    // Вручённые желания: звезда стоит в день, когда желание отметили
    // исполненным. Даты вручения у старых записей нет — такие пропускаем.
    const monthPrefix = `${year}-${calendarPad(month)}`;
    for (const wish of wishes || []) {
      if (Number(wish.done) !== 1 && wish.done !== true) continue;
      const at = Number(wish.done_at);
      if (!Number.isFinite(at) || at <= 0) continue;
      const key = calendarKeyFromDate(new Date(at * 1000));
      if (!key || !key.startsWith(monthPrefix)) continue;
      push(key, "wishes", wish);
    }
    return index;
  }

  function calendarMonthTitle(year, month) {
    // timeZone: "UTC" — иначе полночь первого числа в отрицательном поясе
    // отрисуется как предыдущий месяц.
    const name = new Intl.DateTimeFormat("ru-RU", { month: "long", timeZone: "UTC" })
      .format(new Date(Date.UTC(year, month - 1, 1)));
    return `${name.charAt(0).toUpperCase()}${name.slice(1)} ${year}`;
  }

  // Единый формат дд/мм/гггг и в календарных подписях (правило п.7 из батча
  // 2026.10.31: «дата в приложении всегда дд/мм/гггг» — длинный «8 марта»
  // нарушал его в заголовке событий выбранного дня).
  function calendarLongDate(key) {
    return formatDay(String(key ?? ""));
  }

  // Календарный ключ момента. «Сегодня» для зрителя — по его личному поясу
  // (кольцо календаря и месяц по его часам); точки событий остаются на датах
  // пары. Якорные вычисления событий идут через pairTimeZone().
  function calendarKeyFromDate(date, timeZone = viewerTimeZone()) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit"
    }).formatToParts(date);
    const get = (type) => parts.find((part) => part.type === type)?.value;
    if (!get("year")) return null;
    return `${get("year")}-${get("month")}-${get("day")}`;
  }

  function calendarTodayKey() {
    return calendarKeyFromDate(new Date(), viewerTimeZone());
  }

  function calendarCurrentMonth() {
    if (calendarMonth) return calendarMonth;
    const [year, month] = calendarTodayKey().split("-").map(Number);
    calendarMonth = { year, month };
    return calendarMonth;
  }

  function shiftCalendarMonth(delta) {
    const { year, month } = calendarCurrentMonth();
    const next = new Date(Date.UTC(year, month - 1 + delta, 1));
    calendarMonth = { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1 };
    // Выбранный день принадлежал другому месяцу — снимаем выделение.
    calendarSelected = null;
    render();
  }

  function selectCalendarDay(key) {
    if (!key) return;
    const [year, month] = key.split("-").map(Number);
    calendarSelected = key;
    // Клик по дню соседнего месяца перелистывает календарь на его месяц.
    if (!calendarMonth || calendarMonth.year !== year || calendarMonth.month !== month) {
      calendarMonth = { year, month };
    }
    render();
  }

  function calendarEventRows(bucket) {
    if (!bucket) return [];
    const rows = [
      ...bucket.tasks.map((task) => ({
        kind: "task", title: task.title, time: task.time, isPrivate: Number(task.is_private) === 1,
        done: task.status === "done"
      })),
      ...bucket.dates.map((date) => ({
        kind: "date", title: date.title, time: date.time, isPrivate: Number(date.is_private) === 1
      })),
      ...(bucket.birthdays || []).map((date) => ({
        kind: "birthday", title: date.title, time: date.time, isPrivate: Number(date.is_private) === 1
      })),
      ...(bucket.wishes || []).map((wish) => ({
        kind: "wish", title: wish.body, time: null, isPrivate: false
      }))
    ];
    // События со временем — по возрастанию, без времени — в конце.
    return rows.sort((a, b) => (a.time || "99:99").localeCompare(b.time || "99:99"));
  }

  // Точка одного события под числом. Личное (is_private) — пара склеенных
  // точек, как у аватаров в шапке: серая выглядывает из-за цветной («личное
  // спрятано»), а цвет передней показывает тип — план, дата или день рождения.
  function calendarEventDot(item, typeClass) {
    if (Number(item.is_private) === 1) {
      return `<span class="cal-dot-pair"><i class="cal-dot is-private"></i><i class="cal-dot ${typeClass}"></i></span>`;
    }
    return `<i class="cal-dot ${typeClass}"></i>`;
  }

  // Все события дня: по точке на каждое, звезда — вручённое желание.
  // dayKey — календарный ключ ячейки: bucket может отсутствовать (пустой
  // день), но капля месячных обязана показаться и там (улучшения, этап 5.4).
  function calendarCellDots(bucket, dayKey, cyclePeriods) {
    const dots = [];
    if (bucket) {
      if (bucket.wishes?.length) dots.push(`<span class="cal-star">${STAR_ICON}</span>`);
      for (const task of bucket.tasks || []) dots.push(calendarEventDot(task, "is-task"));
      for (const date of bucket.dates || []) dots.push(calendarEventDot(date, "is-date"));
      for (const birthday of bucket.birthdays || []) dots.push(calendarEventDot(birthday, "is-birthday"));
    }
    // Фло: только фактические месячные — от подтверждённого начала до
    // подтверждённого конца. Открытый период тянется до сегодня (не в
    // будущее); «конец не помним» — только день начала. Прогнозные даты,
    // фазы, симптомы и прочее в обычный календарь не проецируются.
    const todayKey = calendarTodayKey();
    for (const period of cyclePeriods || []) {
      const start = period.start_date;
      if (!start || !dayKey || dayKey < start) continue;
      let end = period.end_date || null;
      if (!end) {
        end = Number(period.end_unknown) === 1 ? start : todayKey;
      }
      if (dayKey <= end) {
        dots.push(`<i class="cal-dot is-cycle" aria-hidden="true"></i>`);
        break;
      }
    }
    return dots;
  }

  // Календарь показывает все загруженные записи: state + страницы архива.
  // Приватность уже обеспечена сервером — /api/archive фильтрует is_private
  // по текущему пользователю, здесь никаких обходов нет.
  function renderPairCalendar() {
    // Завершённые планы — тоже события своего дня: точка остаётся, в списке
    // дня помечаем «· выполнено». mergedArchive("tasks") завершённые не
    // отдаёт, поэтому конкатенируем отдельным списком.
    const openTasks = mergedArchive("tasks", appState.tasks || []);
    const doneTasks = mergedArchive("done_tasks", appState.completedTasks || []);
    // DP-ADD-001: /api/state отдаёт дни рождения отдельным набором. Календарь
    // берёт оба: calendarEventIndex сам раскладывает записи по kind и рисует
    // для дней рождения свою точку, подпись и легенду.
    const dates = mergedArchive("dates", appState.dates || [])
      .concat(mergedArchive("birthdays", appState.birthdays || []));
    // Звёздочка — только мои вручённые желания: чужие подарки в календаре
    // пользователя не показываем (owner_id — владелец желания).
    const myId = Number(appState.user?.tg_id);
    const wishes = mergedArchive("done_wishes", appState.completedWishes || [])
      .filter((wish) => Number(wish.owner_id) === myId);
    // Фло: периоды месячных для владелицы или партнёра (при шеринге) —
    // только если пользователь не выключил их в настройках.
    const cyclePeriods = [];
    if (appState.user?.show_cycle_calendar === true) {
      if (appState.user?.gender === 'female' && floState) {
        cyclePeriods.push(...floAllPeriods());
      } else if (floPartner?.shared === true) {
        // calendar_periods — полная история для любого месяца сетки;
        //periods — лишь короткая сводка для списка (6 последних).
        cyclePeriods.push(...(floPartner.calendar_periods || floPartner.periods || []));
      }
    }
    const today = calendarTodayKey();
    const { year, month } = calendarCurrentMonth();
    const index = calendarEventIndex(openTasks.concat(doneTasks), dates, wishes, year, month);
    const selected = calendarSelected;
    const weekdays = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

    const cellsHtml = calendarGrid(year, month).map((cell) => {
      const bucket = index.get(cell.key);
      const dots = calendarCellDots(bucket, cell.key, cyclePeriods);
      const classes = ["cal-day"];
      if (!cell.inMonth) classes.push("is-outside");
      // «Сегодня» подсвечиваем только в своём месяце: в сетке соседнего
      // месяца кольцо на приглушённой ячейке читается как выбранный день.
      if (cell.inMonth && cell.key === today) classes.push("is-today");
      if (cell.key === selected) classes.push("is-selected");
      if (dots.length) classes.push("has-events");
      const label = dots.length
        ? `${calendarLongDate(cell.key)}, есть события`
        : calendarLongDate(cell.key);
      return `
        <button class="${classes.join(" ")}" type="button" data-action="calendar-day" data-day="${cell.key}"
          aria-label="${esc(label)}"${cell.key === selected ? ' aria-pressed="true"' : ""}>
          <span class="cal-num">${cell.day}</span>
          <span class="cal-dots" aria-hidden="true">${dots.join("")}</span>
        </button>
      `;
    }).join("");

    let details = "";
    if (selected) {
      const rows = calendarEventRows(index.get(selected));
      details = `
        <div class="cal-events">
          <p class="cal-events-date">${esc(calendarLongDate(selected))}</p>
          ${rows.length ? rows.map((row) => `
            <div class="cal-event">
              ${row.kind === "wish"
                ? `<span class="cal-star" aria-hidden="true">${STAR_ICON}</span>`
                : `<i class="cal-dot ${row.isPrivate ? "is-private" : row.kind === "task" ? "is-task" : row.kind === "birthday" ? "is-birthday" : "is-date"}" aria-hidden="true"></i>`}
              <div class="cal-event-body">
                <span class="cal-event-title">${renderRichText(row.title)}</span>
                <span class="cal-event-meta">${row.kind === "task" ? "План" : row.kind === "date" ? "Значимая дата" : row.kind === "birthday" ? "День рождения" : "Желание подарено"}${row.isPrivate ? " · личное" : ""}${row.done ? " · выполнено" : ""}${row.time ? ` · ${esc(row.time)}` : ""}${row.time && viewerTimeHint(selected, row.time) ? ` · ${esc(viewerTimeHint(selected, row.time))}` : ""}</span>
              </div>
            </div>
          `).join("") : `<p class="cal-empty">На этот день событий нет.</p>`}
        </div>
      `;
    }

    return `
      <section class="card calendar-card">
        <div class="cal-head">
          <button class="cal-nav-btn" type="button" data-action="calendar-prev" aria-label="Предыдущий месяц">${CHEVRON_LEFT}</button>
          <h3 class="cal-title">${esc(calendarMonthTitle(year, month))}</h3>
          <button class="cal-nav-btn" type="button" data-action="calendar-next" aria-label="Следующий месяц">${CHEVRON_RIGHT}</button>
        </div>
        <div class="cal-weekdays" aria-hidden="true">${weekdays.map((day) => `<span>${day}</span>`).join("")}</div>
        <div class="cal-grid">${cellsHtml}</div>
        ${calendarArchiveFailed ? `<p class="settings-hint" role="status">Не все события загружены. <button class="secondary" type="button" data-action="calendar-retry">Повторить</button></p>` : ""}
        <div class="cal-legend">
          <span><i class="cal-dot is-task" aria-hidden="true"></i> Планы</span>
          <span><i class="cal-dot is-date" aria-hidden="true"></i> Значимые даты</span>
          <span><i class="cal-dot is-birthday" aria-hidden="true"></i> Дни рождения</span>
          <span><span class="cal-star" aria-hidden="true">${STAR_ICON}</span> Желания</span>
          <span><span class="cal-dot-pair" aria-hidden="true"><i class="cal-dot is-private"></i><i class="cal-dot is-task"></i></span> Личное</span>
          ${cyclePeriods.length ? '<span><i class="cal-dot is-cycle" aria-hidden="true"></i> Месячные</span>' : ''}
        </div>
        ${details}
      </section>
    `;
  }

  // /api/state отдаёт не больше STATE_ACTIVE_LIMIT активных записей, остальное
  // лежит в /api/archive. Если лимит достигнут, догружаем страницы в фоне:
  // календарь сразу показывает известное и обновляется по мере поступления.
  function calendarArchivePending(type) {
    const recent = type === "tasks" ? (appState?.tasks || [])
      : type === "done_tasks" ? (appState?.completedTasks || [])
        : type === "dates" ? (appState?.dates || [])
          : type === "birthdays" ? (appState?.birthdays || [])
            : (appState?.completedWishes || []);
    // Завершённые планы и вручённые желания живут в «архиве» уже с 10 записей,
    // активные — с 200.
    const threshold = type === "done_wishes" || type === "done_tasks" ? STATE_RECENT_LIMIT : STATE_ACTIVE_LIMIT;
    if (recent.length < threshold) return false;
    return archiveCache[type].hasMore !== false;
  }

  async function ensureCalendarArchive() {
    if (calendarFetching) return;
    calendarFetching = true;
    calendarArchiveFailed = false;
    try {
      for (const type of ["tasks", "dates", "birthdays", "done_tasks", "done_wishes"]) {
        if (!calendarArchivePending(type)) continue;
        const cache = archiveCache[type];
        let guard = 0;
        while (cache.hasMore !== false && guard++ < 50) {
          const before = cache.items.length;
          await loadArchivePage(type);
          // Страница без новых записей — дальше не крутимся.
          if (cache.items.length === before) break;
        }
      }
    } catch (error) {
      // Сеть недоступна: календарь покажет то, что уже загружено, и баннер
      // с повтором — молчаливая неполная выдача выглядела бы как «нет событий».
      calendarArchiveFailed = true;
    } finally {
      calendarFetching = false;
    }
  }

  // Персональные настройки: акцентный цвет, время утренней сводки и сводки
  // о датах за сутки. Напоминания о планах (за 3 часа и за час) включены всегда.
  function renderPairSettings() {
    const user = appState.user;
    const accent = user.accent_color || "berry";
    // Текущее имя партнёра (уже с личной подменой, если она задана) —
    // подсказка в поле переименования.
    const partnerName = appState.pair?.role === "b" ? (appState.pair.name1 || "") : (appState.pair?.name2 || "");
    // Свотчи сразу рисуются вариантом текущей темы; при смене темы между
    // рендерами их перекрашивает applyAccent().
    const dark = document.documentElement.dataset.theme === "dark";
    const swatches = Object.entries(ACCENT_PALETTES).map(([key, palette]) => `
      <button class="swatch${key === accent ? " is-active" : ""}" type="button" data-action="set-accent" data-accent="${key}"
        style="background:${palette[dark ? "dark" : "light"]}" aria-label="Акцентный цвет: ${key}"></button>
    `).join("");
    // «Месячные в основном календаре»: владелице доступно всегда (по умолчанию
    // включено), партнёру — только когда владелица открыла календарь
    // (share confirmed); до этого пункт виден, но неактивен.
    const floPartnerCal = floPartner?.shared === true && floPartner?.confirmed === true;
    const cycleCalAllowed = user.gender === "female" || floPartnerCal;
    const cycleCalOn = user.show_cycle_calendar === true;
    const cycleCalHint = user.gender === "female"
      ? "Отметки месячных красной каплей в общем календаре — только фактические дни"
      : floPartnerCal
        ? "Показывать месячные партнёрши в общем календаре"
        : "Партнёрша ещё не открыла вам календарь месячных";
    return `
      <section class="card">
        <p class="eyebrow">Настройки</p>
        <h3>Оформление и уведомления</h3>
        <div class="settings-row">
          <span class="settings-label">Акцентный цвет</span>
          <div class="swatch-row">${swatches}</div>
        </div>
        <label class="settings-row">
          <span class="settings-label"><input type="checkbox" id="show-avatar" ${user.show_avatar !== false ? "checked" : ""}> Отображение аватара</span>
        </label>
        <p class="settings-hint">Фото профиля Telegram вместо букв в кнопке пары. Если у пользователя фото нет, остаётся буква, пока аватар не появится</p>
        <label class="settings-row">
          <span class="settings-label"><input type="checkbox" id="cycle-calendar" ${cycleCalOn ? "checked" : ""}${cycleCalAllowed ? "" : " disabled"}> Месячные в основном календаре</span>
        </label>
        <p class="settings-hint">${esc(cycleCalHint)}</p>
        <div class="settings-row">
          <span class="settings-label">Ваше имя</span>
          <input id="display-name-input" type="text" maxlength="80" autocomplete="off" placeholder="${esc(user.display_name || "")}" value="${esc(user.custom_name || "")}">
        </div>
        <p class="settings-hint">Как ваше имя отображается у вас в приложении — например, если в Telegram у вас ник. Меняется только у вас. Пусто — имя из Telegram</p>
        <div class="settings-row">
          <span class="settings-label">Имя партнёра</span>
          <input id="partner-name-input" type="text" maxlength="80" autocomplete="off" placeholder="${esc(partnerName)}" value="${esc(user.partner_custom_name || "")}">
        </div>
        <p class="settings-hint">Каким вы видите имя партнёра в приложении — например, если в Telegram у него ник. Меняется только у вас. Пусто — имя партнёра из Telegram</p>
        <div class="settings-row">
          <span class="settings-label">Ваш часовой пояс</span>
          <span class="day-chip is-muted">${esc(viewerTimeZone())}</span>
        </div>
        <p class="settings-hint">Определяется по устройству автоматически и следует за вами в поездках: сводки приходят по вашим часам, календарь показывает ваше «сегодня»</p>
        <label class="settings-row">
          <span class="settings-label"><input type="checkbox" id="digest-enabled" ${user.digest_enabled ? "checked" : ""}> Утренняя сводка</span>
          <input type="time" id="digest-time" lang="ru" value="${esc(user.digest_time || "09:00")}">
        </label>
        <p class="settings-hint">Планы и значимые даты на сегодня и завтра — личным сообщением от бота. Время — местное: сводка придёт в ваш часовой пояс</p>
        <label class="settings-row">
          <span class="settings-label"><input type="checkbox" id="dates-digest-enabled" ${user.dates_digest_enabled ? "checked" : ""}> Даты за сутки</span>
          <input type="time" id="dates-digest-time" lang="ru" value="${esc(user.dates_digest_time || "09:00")}">
        </label>
        <p class="settings-hint">Напомнит о завтрашних датах накануне в выбранное время. Кроме сводок бот предупреждает о плане с точным временем за 3 часа и за час</p>
        <label class="settings-row">
          <span class="settings-label"><input type="checkbox" id="weekly-digest-enabled" ${user.weekly_digest_enabled ? "checked" : ""}> Недельная сводка</span>
          <input type="time" id="weekly-digest-time" lang="ru" value="${esc(user.weekly_digest_time || "09:00")}">
        </label>
        <div class="settings-row">
          <span class="settings-label">День сводки</span>
          <select id="weekly-digest-day" class="settings-select">
            <option value="sun"${user.weekly_digest_day !== "mon" ? " selected" : ""}>Воскресенье</option>
            <option value="mon"${user.weekly_digest_day === "mon" ? " selected" : ""}>Понедельник</option>
          </select>
        </div>
        <p class="settings-hint">Планы и даты на предстоящую неделю (пн–вс) одним сообщением — чтобы строить планы наперёд. Придёт в выбранный день и время по вашим часам</p>
        <div class="settings-row">
          <span class="settings-label">Тема</span>
          <div class="theme-switch">
            ${[["system", "Как в системе"], ["dark", "Тёмная"], ["light", "Светлая"]].map(([value, label]) => `
              <button class="theme-option${themePref() === value ? " is-active" : ""}" type="button" data-action="set-theme" data-theme="${value}">${label}</button>
            `).join("")}
          </div>
        </div>
        <div style="margin-top:18px; display:grid; gap:8px;">
          <button class="secondary full" type="button" data-action="save-settings">Сохранить настройки</button>
        </div>
      </section>
    `;
  }

  // Пароль на вход — отдельная карточка (item 56): это локальная блокировка
  // экрана устройства, а не настройка оформления/уведомлений, и её состояние
  // живёт в localStorage, а не в POST /api/settings.
  // Рядом — пароль заметок: отдельный код для личных заметок, задаётся
  // независимо (пароль на вход не обязателен) и тоже живёт в localStorage.
  function renderPairLock() {
    return `
      <section class="card">
        <p class="eyebrow">Безопасность</p>
        <h3>Пароль на вход</h3>
        ${pinField("pin-input")}
        <p class="settings-hint">Четырёхзначный пароль будет запрашиваться при открытии приложения. Хранится только на этом устройстве и не восстанавливается при сбросе данных браузера</p>
        ${storedPin()
          ? `<button class="secondary full card-action" type="button" data-action="clear-pin">Удалить</button>`
          : `<button class="secondary full card-action" type="button" data-action="save-pin">Задать</button>`}
        <h3 style="margin-top:18px;">Пароль заметок</h3>
        ${pinField("notes-pin-input")}
        <p class="settings-hint">Четырёхзначный пароль для личных заметок во вкладке «Записи → Заметки». Задаётся отдельно: пароль на вход не обязателен. Хранится только на этом устройстве</p>
        ${storedNotesPin()
          ? `<button class="secondary full card-action" type="button" data-action="clear-notes-pin">Удалить</button>`
          : `<button class="secondary full card-action" type="button" data-action="save-notes-pin">Задать</button>`}
      </section>
    `;
  }

  // Резервная копия — отдельная карточка под настройками: кнопка с пояснением
  // слишком значима, чтобы прятать её внутри персональных настроек.
  // Подписи секций файла экспорта в диалоге импорта (ключи совпадают с
  // EXPORT_SECTIONS на сервере).
  const IMPORT_LABELS = {
    plans: "Планы (незавершённые)",
    movies: "Кино (непросмотренные)",
    movie_groups: "Группы кино",
    dates: "Значимые даты",
    birthdays: "Дни рождения",
    places: "Места",
    trips: "Поездки",
    savings: "Копилки и история взносов",
    memories: "Записи дневника",
    quotes: "Цитаты",
    wishes: "Желания (не подаренные)",
    contacts: "Контакты",
    health: "Здоровье (препараты и напоминания)",
    cycle: "Фло (месячные и дневник)"
  };

  // Диалог импорта: показать, что найдено в файле, и дать выбрать секции.
  // Файл — JSON-конверт экспорта DuoPlan (buildExportEnvelope на сервере):
  // чужой JSON отсеивается сразу, до диалога.
  function openImportDialog(text) {
    let envelope;
    try {
      envelope = JSON.parse(text);
    } catch {
      showToast("Не удалось прочитать файл — нужен файл экспорта DuoPlan");
      return;
    }
    if (envelope?.app !== "duoplan" || envelope?.kind !== "duoplan-export"
      || !envelope?.sections || typeof envelope.sections !== "object") {
      showToast("Это не файл экспорта DuoPlan — импорт отменён");
      return;
    }
    const found = Object.entries(envelope.sections)
      .filter(([, rows]) => Array.isArray(rows) && rows.length);
    if (!found.length) {
      showToast("В файле нет записей для импорта");
      return;
    }
    openDialog({
      title: "Импорт данных",
      fields: `
        <p class="settings-hint">Найдено в файле${envelope.version ? ` (экспорт версии ${esc(envelope.version)})` : ""} — отметьте, что добавить:</p>
        ${found.map(([key, rows]) => `
          <label class="field"><span><input type="checkbox" name="imp_${esc(key)}" checked> ${esc(IMPORT_LABELS[key] || key)} — ${rows.length}</span></label>`).join("")}
        <p class="settings-hint">Записи добавятся к существующим, автором станете вы. Напоминания, приватность, время и точки просмотра восстанавливаются из файла; группы кино приходят с составом и порядком частей, копилки — с историей взносов. Дубликаты кино и записей Фло пропускаются</p>
      `,
      submitLabel: "Импортировать",
      onSubmit: async (fd) => {
        const sections = {};
        for (const [key, rows] of found) {
          if (fd.get(`imp_${key}`) === "on") sections[key] = rows;
        }
        if (!Object.keys(sections).length) {
          showToast("Ничего не выбрано — импорт отменён");
          return appState;
        }
        // Ответ импорта — счётчики, а не состояние: подтягиваем свежий state.
        // warnings — поездки, у которых копилки не было в поставке: это не
        // дубль, и терять это в общем счётчике нельзя.
        const result = await request("/api/data/import", { method: "POST", body: { sections } });
        const total = Object.values(result?.counts || {}).reduce((sum, n) => sum + Number(n || 0), 0);
        const skippedTotal = Object.values(result?.skipped || {}).reduce((sum, n) => sum + Number(n || 0), 0);
        const unlinked = Number((result?.warnings || []).find((w) => w.code === "TRIPS_SAVINGS_UNLINKED")?.count || 0);
        const parts = [`Импортировано: ${total}`];
        if (skippedTotal) parts.push(`пропущено дублей: ${skippedTotal}`);
        if (unlinked) parts.push(`поездок без привязки к копилке: ${unlinked}`);
        showToast(parts.join(", "));
        const fresh = await request("/api/state");
        render();
        return fresh;
      }
    });
  }

  function renderPairExport() {
    return `
      <section class="card">
        <p class="eyebrow">Резервная копия</p>
        <h3>Экспорт данных</h3>
        <p class="settings-hint">Выберите разделы — бот пришлёт один файл с выбранным. Удобно хранить вне приложения</p>
        <button class="secondary full card-action" type="button" data-action="export-data">Экспортировать</button>
        <button class="secondary full" type="button" data-action="import-data" style="margin-top:10px;">Импортировать</button>
        <p class="settings-hint">Импорт читает файл экспорта DuoPlan: показывает, что нашлось в файле, и добавляет выбранное в это пространство</p>
      </section>
    `;
  }

  // Часовой пояс — общая настройка пары: от него считается календарь,
  // локальный день ритуала и расписание напоминаний у обоих партнёров.
  const COMMON_TIMEZONES = [
    "Europe/Moscow", "Europe/Kaliningrad", "Europe/Samara", "Asia/Yekaterinburg",
    "Asia/Novosibirsk", "Asia/Krasnoyarsk", "Asia/Irkutsk", "Asia/Vladivostok",
    "Europe/Kyiv", "Europe/Minsk", "Europe/Riga", "Europe/Vilnius", "Europe/Tallinn",
    "Europe/Warsaw", "Europe/Berlin", "Europe/Prague", "Europe/Istanbul",
    "Asia/Almaty", "Asia/Tashkent", "Asia/Tbilisi", "Asia/Yerevan", "Asia/Baku",
    "Europe/London", "America/New_York", "America/Chicago", "America/Los_Angeles", "UTC"
  ];

  function renderPairTimezone() {
    const device = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    const current = appState.pair?.timezone || device || "UTC";
    const zones = [...new Set([current, device, ...COMMON_TIMEZONES])].filter(Boolean);
    const options = zones.map((zone) => `
      <option value="${esc(zone)}"${zone === current ? " selected" : ""}>${esc(zone.replace(/_/g, " "))}</option>`).join("");
    return `
      <section class="card">
        <p class="eyebrow">Общее</p>
        <h3>Часовой пояс</h3>
        <select id="pair-timezone" class="settings-select">${options}</select>
        <p class="settings-hint">Общий для календаря, ритуала дня, напоминаний и времени событий у обоих партнёров — события закреплены за этим поясом. Личное «сегодня» и время сводок — по вашему поясу устройства</p>
        <button class="secondary full card-action" type="button" data-action="save-pair-timezone">Сохранить пояс</button>
      </section>
    `;
  }

  // Тело «Нашей пары»: профиль (календарь, настройки, выход) или желания.
  // Шапка и сегмент-переключатель живут в render() и при смене вида не
  // перерисовываются — капля остаётся на живом экземпляре.
  function renderPairView() {
    if (appState?.user?.gender === "male" && floPartner === undefined && !floPartnerBusy) loadFloPartner();
    if (pairView === "flo" && showFloTab()) return floIsOwner() ? renderFloView() : renderFloPartnerView();
    if (pairView === "wishes") return renderWishBlock();
    if (pairView === "savings") return renderSavingsBody();
    return renderPairBody();
  }

  // ------------------------------------------------------------------
  // Фло: трекер цикла (фаза 1). Видит только владелица; данные грузятся
  // с /api/cycle/state, прогноз считает сервер.
  // ------------------------------------------------------------------
  const FLO_PHASE_LABELS = {
    menstruation: "Менструация", follicular: "Фолликулярная", fertile: "Фертильное окно",
    ovulation: "Овуляция", luteal: "Лютеиновая", delay: "Задержка", stale: "Данные устарели"
  };

  // silent — предзагрузка при старте: без перерисовки и без ошибки на экране.
  // При сетевом сбое оставляем floState пустым, чтобы вкладка Фло сама
  // повторила запрос, когда владелица её откроет.
  async function loadFloState({ silent = false } = {}) {
    if (floBusy) return;
    floBusy = true;
    try {
      floState = await request("/api/cycle/state");
      floExtra = { periods: [], logs: [], meds: [], med_logs: [], measurements: [] };
      floFetchedMonths = new Set();
      if (!floMonth) floMonth = floState.today.slice(0, 7);
    } catch (error) {
      floState = silent ? null : { failed: true };
      if (!silent) handleRequestError(error);
    } finally {
      floBusy = false;
    }
    if (!silent) render();
  }

  // Диалог «Запись дня» открыт: перерисовываем его карточку после каждой
  // записи, иначе внутри окна оставались бы устаревшие чипы.
  function syncFloDayDialog() {
    if (dialog?.open && dialogContext?.floDay) {
      dialogFields.innerHTML = renderFloDayCard();
    }
  }

  async function floSave(body) {
    try {
      floState = await request("/api/cycle/period", { method: "POST", body });
      floExtraPutPeriod({ start_date: body.start, end_date: body.end || null });
      floStats = undefined;
      floSelectedDate = null;
    } catch (error) {
      handleRequestError(error);
    }
    render();
    syncFloDayDialog();
  }

  // Объединённые периоды/логи: state (свежие 36/400) поверх догруженных
  // месяцев floExtra. State выигрывает при совпадении ключа — он новее.
  function floAllPeriods() {
    const map = new Map();
    for (const p of floExtra.periods) map.set(p.start_date, p);
    for (const p of floState?.periods || []) map.set(p.start_date, p);
    return [...map.values()];
  }
  function floAllLogs() {
    const map = new Map();
    for (const l of floExtra.logs) map.set(l.date, l);
    for (const l of floState?.logs || []) map.set(l.date, l);
    return [...map.values()];
  }

  // Догрузка месяца через /api/cycle/history, если он старше окна state.
  // Каждый месяц запрашивается не более одного раза (floFetchedMonths).
  // История приносит весь набор данных: периоды, дневник, препараты, факт
  // приёма и измерения (переработка 9.3). Дедуп: периоды/дневник по ключу
  // даты, препараты по id, приёмы и измерения по естественным ключам —
  // повторная догрузка того же месяца не создаёт дубликаты.
  async function floEnsureMonth(ym) {
    if (!floState || floState.failed || floBusy) return;
    if (ym === floState.today.slice(0, 7)) return;
    const [y, m] = ym.split("-").map(Number);
    const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    if (last > floState.today || floFetchedMonths.has(ym)) return;
    floFetchedMonths.add(ym);
    try {
      const data = await request(`/api/cycle/history?from=${ym}-01&to=${last}`);
      const pMap = new Map(floExtra.periods.map(p => [p.start_date, p]));
      for (const p of data.periods || []) pMap.set(p.start_date, p);
      floExtra.periods = [...pMap.values()];
      const lMap = new Map(floExtra.logs.map(l => [l.date, l]));
      for (const l of data.logs || []) lMap.set(l.date, l);
      floExtra.logs = [...lMap.values()];
      const mMap = new Map(floExtra.meds.map(x => [x.id, x]));
      for (const x of data.meds || []) mMap.set(x.id, x);
      floExtra.meds = [...mMap.values()];
      const mlMap = new Map(floExtra.med_logs.map(x => [`${x.med_id}:${x.date}`, x]));
      for (const x of data.med_logs || []) mlMap.set(`${x.med_id}:${x.date}`, x);
      floExtra.med_logs = [...mlMap.values()];
      const measMap = new Map(floExtra.measurements.map(x => [x.id, x]));
      for (const x of data.measurements || []) measMap.set(x.id, x);
      floExtra.measurements = [...measMap.values()];
    } catch (error) {
      floFetchedMonths.delete(ym);
      handleRequestError(error);
      return;
    }
    render();
  }

  // Точечная синхронизация догруженных месяцев после мутаций: записи вне
  // окна state иначе показывали бы устаревшие значения из floExtra.
  function floExtraPutPeriod(p) {
    const map = new Map(floExtra.periods.map(x => [x.start_date, x]));
    const prev = map.get(p.start_date);
    // Флаг «конец неизвестен» сохраняем, если обновление его не несёт.
    map.set(p.start_date, { end_unknown: prev ? !!prev.end_unknown : false, ...p });
    floExtra.periods = [...map.values()];
  }
  function floExtraDelPeriod(start) {
    floExtra.periods = floExtra.periods.filter(x => x.start_date !== start);
  }
  function floExtraPutLog(l) {
    const map = new Map(floExtra.logs.map(x => [x.date, x]));
    map.set(l.date, l);
    floExtra.logs = [...map.values()];
  }

  function floInPeriod(date) {
    const periods = floAllPeriods();
    const today = floState?.today || "";
    return periods.some(p => date >= p.start_date && date <= (p.end_date || (p.start_date === floState?.open_period_start ? today : p.start_date)));
  }

  // Разница дат в днях (строки YYYY-MM-DD, без часовых поясов).
  function floDayDiff(from, to) {
    return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
  }

  // Сдвиг календарной даты YYYY-MM-DD на N дней (UTC, без часовых поясов).
  function floDateShift(dateStr, days) {
    return new Date(Date.parse(`${dateStr}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
  }

  // Редактор прошлых периодов — общий для шага мастера и карточки истории.
  // items: {start, end|null, end_unknown}. Открытый период сюда не добавляем:
  // у прошлых записей конец известен или честно «не помним».
  function floPrevEditorHtml(prefix, items) {
    const id = `flo-${prefix}-prev-start`;
    const rows = items.map((p, i) => `
      <div class="item-row">
        <div class="item-main">
          <p class="item-title">${esc(formatDay(p.start))}</p>
          <div class="item-meta">
            <span class="day-chip is-muted">${p.end ? `${floDayDiff(p.start, p.end) + 1} дн.` : "конец неизвестен"}</span>
          </div>
        </div>
        <button class="icon-btn" type="button" data-action="flo-prev-del" data-prefix="${prefix}" data-index="${i}" aria-label="Убрать">${DELETE_ICON}</button>
      </div>`).join("");
    return `
      ${rows}
      <label class="field"><span>Начало месячных</span>
        <input type="date" id="${id}" max="${esc(floState.today)}">
      </label>
      <p class="flo-sub">Длились, дней:</p>
      <div class="flo-chips">${[2, 3, 4, 5, 6, 7, 8].map(n =>
        `<button type="button" class="flo-chip" data-action="flo-prev-add" data-prefix="${prefix}" data-days="${n}">${n}</button>`).join("")}</div>
      <div class="flo-chips">
        <button type="button" class="flo-chip" data-action="flo-prev-add" data-prefix="${prefix}" data-unknown="1">Конец не помню</button>
      </div>`;
  }

  function floPrevItems(prefix) {
    return prefix === "wiz" ? (floWizard?.previous || []) : floHistPrev;
  }

  function floPrevSetItems(prefix, items) {
    if (prefix === "wiz") floWizard = { ...floWizard, previous: items };
    else floHistPrev = items;
  }

  function floDayClasses(date, inMonth = true) {
    const f = floState.forecast || {};
    // При устаревших данных прогнозный диапазон целиком в прошлом —
    // подсветку не рисуем, чтобы не создавать ложную картину.
    const fh = f.data_stale ? {} : f;
    // Ориентировочная оценка следующих месячных допустима даже при малой
    // истории (§4.1), но уверенное фертильное окно и день овуляции при
    // недостатке данных не рисуются вовсе — расчёт показан только текстом.
    const ovulationTrusted = fh.quality !== undefined && fh.quality !== "insufficient";
    const classes = [];
    if (floInPeriod(date)) classes.push("is-period");
    else if (!fh.empty && date >= fh.next_period_start && date <= fh.next_period_end) classes.push("is-predicted");
    if (ovulationTrusted && !fh.empty && date >= fh.fertile_start && date <= fh.fertile_end) classes.push("is-fertile");
    if (ovulationTrusted && !fh.empty && date === fh.ovulation_date) classes.push("is-ovulation");
    if (!fh.empty && fh.phase === "delay" && date >= fh.next_period_start && date <= floState.today) classes.push("is-delay");
    // «Сегодня» — только в своём месяце, как в общем календаре: кольцо
    // на приглушённой ячейке соседнего месяца читается как выбор.
    if (inMonth && date === floState.today) classes.push("is-today");
    return classes;
  }

  const FLO_HEART_ICON = '<svg class="cal-heart" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>';

  // Количество сердечек в календаре: до 5 штук, дальше «+N», чтобы
  // ячейка не расползалась (flex-wrap уже разрешает перенос).
  function floSexHearts(count) {
    const n = Math.max(0, Math.min(Number(count) || 0, 20));
    const shown = Math.min(n, 5);
    const hearts = FLO_HEART_ICON.repeat(shown);
    return hearts + (n > 5 ? `<span class="cal-sex-more">+${n - 5}</span>` : "");
  }

  function floDayDots(date) {
    const log = floDayLog(date);
    // Секс — отдельный маркер: красные сердечки по числу отметок. Явная
    // отметка «без секса» видна в сводке дня, не в сетке календаря.
    const sexCount = (log.sex === "protected" || log.sex === "unprotected") ? (log.sex_count || 1) : 0;
    const noSexMarker = false; // «без секса» не рисуется в сетке (9.4 → сводка дня)
    // Любая запись дня даёт индикатор: флоу, сгустки, настроение, энергия,
    // симптомы (включая «симптомов не было»), заметка, протечки, боль,
    // сон, стресс, слизь, факторы, вес, сведения о кровотечении.
    const hasLog = log.flow || log.clots || log.mood || log.energy || log.symptoms?.length || log.symptoms_clear || log.note || log.leakage || log.pain_score !== null && log.pain_score !== undefined || log.life_impact || log.pain_locations?.length || log.sleep_hours !== null && log.sleep_hours !== undefined || log.sleep_quality || log.stress || log.sick || log.travel || log.weight_kg !== null && log.weight_kg !== undefined || log.mucus || log.bleeding_details;
    return `${hasLog ? `<i class="cal-dot is-log"></i>` : ""}${sexCount ? floSexHearts(sexCount) : ""}`;
  }

  // Сводка записей выбранного дня под календарём — как cal-events в общем
  // календаре: маркер + короткие факты, без развёрнутого дневника.
  function floDayEventRows(date) {
    const rows = [];
    const log = floDayLog(date);
    const label = (list, code) => list.find(([c]) => c === code)?.[1] || code || "";
    if (floInPeriod(date)) rows.push({ icon: "period", title: "Месячные", meta: "день цикла" });
    const facts = [];
    if (log.flow) facts.push(`Кровотечение: ${label(FLO_FLOWS, log.flow)}`);
    if (log.clots) facts.push("сгустки");
    if (log.leakage) facts.push(`Протекание: ${label(FLO_LEAKAGE, log.leakage)}`);
    if (log.pain_score !== null && log.pain_score !== undefined) facts.push(`Боль ${log.pain_score}/10`);
    if (log.mood) facts.push(`Настроение: ${label(FLO_MOODS, log.mood)}`);
    if (log.energy) facts.push(`Энергия: ${label(FLO_ENERGY, log.energy)}`);
    if (log.symptoms?.length) facts.push(`Симптомы: ${log.symptoms.map(c => label(FLO_SYMPTOMS, c)).join(", ")}`);
    else if (log.symptoms_clear) facts.push("Симптомов не было");
    const mucusParts = log.mucus ? [log.mucus.amount && label(FLO_MUCUS_AMOUNTS, log.mucus.amount), log.mucus.consistency && label(FLO_MUCUS_CONSISTENCY, log.mucus.consistency), log.mucus.color && label(FLO_MUCUS_COLORS, log.mucus.color)].filter(Boolean) : [];
    if (mucusParts.length) facts.push(`Слизь: ${mucusParts.join(", ")}`);
    if (log.sleep_hours !== null && log.sleep_hours !== undefined) facts.push(`Сон ${log.sleep_hours} ч`);
    if (log.sleep_quality) facts.push(`Сон: ${label(FLO_SLEEP_QUALITY, log.sleep_quality)}`);
    const bleedingParts = log.bleeding_details ? [
      log.bleeding_details.changes_per_day !== null && log.bleeding_details.changes_per_day !== undefined ? `смен ${log.bleeding_details.changes_per_day}` : "",
      log.bleeding_details.saturation ? `пропитывание: ${label(FLO_BLEEDING_SATURATION, log.bleeding_details.saturation)}` : "",
      log.bleeding_details.night_change ? "ночная смена" : ""
    ].filter(Boolean) : [];
    if (bleedingParts.length) facts.push(`Гигиена: ${bleedingParts.join(", ")}`);
    const factors = [log.stress ? `стресс: ${label(FLO_STRESS, log.stress)}` : "", log.sick ? "болезнь" : "", log.travel ? "поездка" : "", log.weight_kg ? `${log.weight_kg} кг` : ""].filter(Boolean);
    if (factors.length) facts.push(factors.join(", "));
    if (facts.length) rows.push({ icon: "log", title: "Дневник", meta: facts.join(" · ") });
    const sexCount = (log.sex === "protected" || log.sex === "unprotected") ? (log.sex_count || 1) : 0;
    if (sexCount) {
      rows.push({ icon: "heart", title: "Секс", meta: `${log.sex === "protected" ? "с защитой" : "без защиты"}${sexCount > 1 ? ` ×${sexCount}` : ""}` });
    } else if (log.sex === "none") {
      // Явная отметка «без секса» — не пустая ячейка, а записанный факт (9.4).
      rows.push({ icon: "none", title: "Секс", meta: "без секса (отмечено)" });
    }
    if (log.note) rows.push({ icon: "log", title: "Заметка", meta: log.note.length > 80 ? `${log.note.slice(0, 80)}…` : log.note });
    for (const m of floMeasurements(date)) {
      const txt = m.kind === "bbt"
        ? `БТ ${m.value}°${m.unit === "F" ? "F" : "C"}${m.time ? ` ${m.time}` : ""}`
        : `ЛГ: ${label(FLO_LH_RESULTS, m.result) || m.result || "—"}`;
      rows.push({ icon: "log", title: "Измерение", meta: txt });
    }
    const medName = id => floMeds().find(m => m.id === id)?.name || "";
    for (const ml of (floState?.med_logs || []).filter(l => l.date === date)) {
      rows.push({ icon: "log", title: "Препарат", meta: `${medName(ml.med_id) || `#${ml.med_id}`}: ${ml.status === "taken" ? "принят" : "пропущен"}${ml.time ? ` ${ml.time}` : ""}` });
    }
    return rows;
  }

  function renderFloCalendar() {
    const [year, month] = floMonth.split("-").map(Number);
    const cells = calendarGrid(year, month).map(cell => {
      const classes = ["cal-day", ...floDayClasses(cell.key, cell.inMonth)];
      if (!cell.inMonth) classes.push("is-outside");
      if (cell.key === floSelectedDate) classes.push("is-selected");
      const dots = floDayDots(cell.key);
      // has-events — как в общем календаре: число дней с записями чуть жирнее.
      if (dots) classes.push("has-events");
      const label = `${calendarLongDate(cell.key)}${dots ? ", есть запись" : ""}`;
      return `<button type="button" class="${classes.join(" ")}" data-action="flo-select-day" data-date="${cell.key}"
        aria-label="${esc(label)}"${cell.key === floSelectedDate ? ' aria-pressed="true"' : ""}>
        <span class="cal-num">${cell.day}</span>
        ${dots ? `<span class="cal-dots" aria-hidden="true">${dots}</span>` : ""}
      </button>`;
    }).join("");
    return `
      <section class="card calendar-card">
        <div class="cal-head">
          <button type="button" class="cal-nav-btn" data-action="flo-month-prev" aria-label="Предыдущий месяц">${CHEVRON_LEFT}</button>
          <h3 class="cal-title">${esc(calendarMonthTitle(year, month))}</h3>
          <button type="button" class="cal-nav-btn" data-action="flo-month-next" aria-label="Следующий месяц">${CHEVRON_RIGHT}</button>
        </div>
        <div class="cal-weekdays" aria-hidden="true">${["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"].map(w => `<span>${w}</span>`).join("")}</div>
        <div class="cal-grid">${cells}</div>
        <div class="cal-legend">
          <span><i class="cal-dot is-period" aria-hidden="true"></i>Месячные</span>
          <span><i class="cal-dot is-predicted" aria-hidden="true"></i>Прогноз</span>
          <span><i class="cal-dot is-delay" aria-hidden="true"></i>Задержка</span>
          <span><i class="cal-dot is-fertile" aria-hidden="true"></i>Фертильно (расчёт)</span>
          <span><i class="cal-dot is-ovulation" aria-hidden="true"></i>Овуляция (расчёт)</span>
          <span><i class="cal-dot is-log" aria-hidden="true"></i>Запись</span>
          <span><svg class="cal-heart" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>Секс</span>
          
        </div>
        ${(() => {
          if (!floSelectedDate) return "";
          const rows = floDayEventRows(floSelectedDate);
          return `<div class="cal-events">
            <p class="cal-events-date">${esc(calendarLongDate(floSelectedDate))}</p>
            ${rows.length ? rows.map(row => `
              <div class="cal-event">
                ${row.icon === "heart" ? FLO_HEART_ICON : `<i class="cal-dot ${row.icon === "period" ? "is-period" : row.icon === "none" ? "is-no-sex" : "is-log"}" aria-hidden="true"></i>`}
                <div class="cal-event-body">
                  <span class="cal-event-title">${esc(row.title)}</span>
                  <span class="cal-event-meta">${esc(row.meta)}</span>
                </div>
              </div>`).join("") : `<p class="cal-empty">Записей нет.</p>`}
          </div>`;
        })()}
      </section>`;
  }

  // Этап 4 (P1): сгустки — отдельный признак, эмоции не в симптомах, энергия отдельно.
  const FLO_FLOWS = [["spotting", "мажь"], ["light", "слабые"], ["medium", "средние"], ["heavy", "сильные"]];
  const FLO_SYMPTOMS = [
    ["cramps", "судороги"], ["headache", "голова"], ["bloating", "вздутие"], ["breast_tenderness", "грудь"],
    ["fatigue", "усталость"], ["acne", "акне"], ["nausea", "тошнота"], ["back_pain", "спина"],
    ["dizziness", "головокружение"], ["constipation", "запор"], ["diarrhea", "диарея"],
    ["exercise", "спорт"], ["good_sleep", "хороший сон"],
    ["poor_sleep", "плохой сон"], ["water", "вода"]
  ];

  const FLO_MOODS = [["happy", "радость"], ["calm", "спокойствие"], ["sensitive", "чувствительность"], ["irritable", "раздражительность"], ["anxious", "тревожность"], ["sad", "грусть"], ["mood_swings", "перепады"]];
  const FLO_ENERGY = [["very_low", "очень низкая"], ["low", "низкая"], ["normal", "обычная"], ["high", "высокая"]];
  // Добивка дневника (этап 4/P1): протекание, боль 0–10 с локализацией,
  // влияние симптомов на жизнь. Значения опциональны.
  const FLO_LEAKAGE = [["day", "днём"], ["night", "ночью"]];
  const FLO_PAIN_LOCATIONS = [
    ["lower_abdomen", "низ живота"], ["pelvis", "таз"], ["left_side", "слева"], ["right_side", "справа"],
    ["lower_back", "поясница"], ["breasts", "грудь"], ["other", "другое"]
  ];
  const FLO_LIFE_IMPACT = [["none", "никак"], ["little", "немного"], ["limited", "ограничила дела"], ["gave_up", "отказалась от дел"]];
  // Этап 6/P2: слизь, факторы дня, измерения, препараты.
  const FLO_MUCUS_AMOUNTS = [["none", "нет"], ["low", "мало"], ["medium", "умеренно"], ["high", "много"]];
  const FLO_MUCUS_CONSISTENCY = [["dry", "сухая"], ["sticky", "липкая"], ["creamy", "сливкообразная"], ["watery", "водянистая"], ["stringy", "тягучая"]];
  const FLO_MUCUS_COLORS = [["clear", "прозрачная"], ["white", "белая"], ["cloudy", "мутная"], ["other", "другая"]];
  const FLO_SLEEP_QUALITY = [["good", "хорошо"], ["ok", "средне"], ["poor", "плохо"]];
  const FLO_BLEEDING_SATURATION = [["low", "слабое"], ["medium", "среднее"], ["high", "сильное"]];
  const FLO_STRESS = [["low", "низкий"], ["medium", "средний"], ["high", "высокий"]];
  const FLO_MED_CATEGORIES = [["hormonal", "гормональный"], ["contraceptive", "контрацепция"], ["supplement", "БАД"], ["other", "прочее"]];
  const FLO_MED_FORMS = [["tablet", "таблетка"], ["capsule", "капсула"], ["injection", "укол"], ["patch", "пластырь"], ["iud", "спираль"], ["other", "прочее"]];
  const FLO_MED_STATUS = [["active", "активен"], ["completed", "завершён"], ["paused", "приостановлен"]];
  const FLO_MEASUREMENT_KINDS = [["bbt", "Базальная температура"], ["lh", "Тест на ЛГ"]];
  const FLO_LH_RESULTS = [["negative", "отрицательный"], ["positive", "положительный"], ["unclear", "неясно"]];

  function floDayLog(date) {
    return floAllLogs().find(l => l.date === date) || { flow: null, mood: null, symptoms: [], note: "", sex: null, sex_count: 0, clots: false, energy: null, symptoms_clear: false, leakage: null, pain_score: null, pain_locations: [], life_impact: null, mucus: null, sleep_hours: null, sleep_quality: null, stress: null, sick: false, travel: false, weight_kg: null };
  }

  async function floPostLog(date, patch) {
    const current = floDayLog(date);
    const body = {
      date,
      flow: current.flow, mood: current.mood, symptoms: current.symptoms, note: current.note, sex: current.sex || null,
      sex_count: current.sex_count || 0,
      clots: !!current.clots, energy: current.energy || null, symptoms_clear: !!current.symptoms_clear,
      leakage: current.leakage || null, pain_score: current.pain_score ?? null,
      pain_locations: current.pain_locations || [], life_impact: current.life_impact || null,
      mucus: current.mucus || null, sleep_hours: current.sleep_hours ?? null,
      sleep_quality: current.sleep_quality || null, stress: current.stress || null,
      sick: !!current.sick, travel: !!current.travel, weight_kg: current.weight_kg ?? null,
      ...patch
    };
    // «Симптомов не было» и конкретные симптомы взаимоисключающие (9.2):
    // выбор одного снимает другой, иначе сервер отклонит запись.
    if (body.symptoms_clear && (body.symptoms || []).length) body.symptoms = [];
    if ((body.symptoms || []).length) body.symptoms_clear = false;
    try {
      floState = await request("/api/cycle/log", { method: "POST", body });
      floExtraPutLog({ date, ...body });
      floStats = undefined;
    } catch (error) {
      handleRequestError(error);
    }
    render();
    syncFloDayDialog();
  }

  // --- P2: измерения (БТ/ЛГ) и факт приёма препаратов за выбранный день ---
  // Данные за старые месяцы живут в floExtra (догрузка истории): объединяем
  // с окном state. State выигрывает при совпадении ключа — он новее.
  function floAllMeasurements() {
    const map = new Map(floExtra.measurements.map(m => [m.id, m]));
    for (const m of floState?.measurements || []) map.set(m.id, m);
    return [...map.values()];
  }
  function floAllMedLogs() {
    const map = new Map(floExtra.med_logs.map(l => [`${l.med_id}:${l.date}`, l]));
    for (const l of floState?.med_logs || []) map.set(`${l.med_id}:${l.date}`, l);
    return [...map.values()];
  }
  function floMeasurements(date) {
    return floAllMeasurements().filter(m => m.date === date);
  }
  function floMedLogFor(medId, date) {
    return floAllMedLogs().find(l => l.med_id === medId && l.date === date) || null;
  }
  function floMeds() {
    const map = new Map(floExtra.meds.map(m => [m.id, m]));
    for (const m of floState?.meds || []) map.set(m.id, m);
    return [...map.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  }
  let floLhDraft = { date: null, result: null };

  // P3: есть ли вообще какая-то запись за день (дневник, измерение, приём).
  // Пропуск ≠ «симптомов не было» — для подсказки в карточке дня.
  function floDayHasRecord(date) {
    return floAllLogs().some(l => l.date === date)
      || floMeasurements(date).length > 0
      || (floState?.med_logs || []).some(l => l.date === date);
  }

  function renderFloMeasurements(d, future) {
    const items = floMeasurements(d);
    const measLabel = m => m.kind === "bbt"
      ? `БТ ${m.value ?? "—"}°${m.unit === "F" ? "F" : "C"}`
      : `ЛГ: ${FLO_LH_RESULTS.find(([c]) => c === m.result)?.[1] || m.result || "—"}`;
    const list = items.map(m => `
      <div class="item-row">
        <div class="item-main">
          <p class="item-title">${esc(measLabel(m))}${m.time ? ` · ${esc(m.time)}` : ""}</p>
          ${m.note ? `<p class="item-meta">${esc(m.note)}</p>` : ""}
        </div>
        <button class="icon-btn" type="button" data-action="flo-del-measurement" data-id="${m.id}" aria-label="Удалить">${DELETE_ICON}</button>
      </div>`).join("");
    const dis = future ? " disabled" : "";
    const lhOn = floLhDraft.date === d ? floLhDraft.result : null;
    return `
      ${list || `<p class="flo-disclaimer">За этот день измерений нет</p>`}
      <p class="settings-hint">БТ: измеряйте сразу после пробуждения, до подъёма с кровати, в одно и то же время, после не менее 3 часов сна. Болезнь, поздний отбой и алкоголь искажают результат — в такой день отметьте «болезнь/температура» в факторах дня, и замер не попадёт в температурный сдвиг.</p>
      <div class="flo-actions" style="margin-top:6px">
        <input id="flo-bbt" class="flo-input" type="number" inputmode="decimal" min="34" max="42" step="0.05" placeholder="БТ, °C" style="width:110px">
        <input id="flo-bbt-time" class="flo-input" type="time" aria-label="Время">
        <button type="button" class="secondary" data-action="flo-add-bbt" data-date="${d}"${dis}>Записать</button>
      </div>
      <div class="flo-chips" style="margin-top:6px">
        ${FLO_LH_RESULTS.map(([code, label]) =>
          `<button type="button" class="flo-chip${lhOn === code ? " is-on" : ""}" data-action="flo-pick-lh" data-date="${d}" data-value="${code}"${dis} aria-pressed="${lhOn === code}">${label}</button>`).join("")}
      </div>
      <div class="flo-actions" style="margin-top:6px">
        <input id="flo-lh-time" class="flo-input" type="time" aria-label="Время теста">
        <button type="button" class="secondary" data-action="flo-add-lh" data-date="${d}"${dis || !lhOn ? " disabled" : ""}>Записать ЛГ</button>
      </div>`;
  }

  function renderFloDayMeds(d, future) {
    const meds = floMeds();
    if (!meds.length) {
      return `<p class="flo-disclaimer">Список пуст — добавьте препараты в настройках Фло («Мои препараты»). Дозы и схемы здесь не назначаются, только фиксируется факт</p>`;
    }
    const rows = meds.map(m => {
      const log = floMedLogFor(m.id, d);
      const statusLabel = log ? ({ taken: "принят", skipped: "пропущен" })[log.status] || log.status : "не отмечен";
      const key = `${m.id}:${d}`;
      const open = floMedDetail === key;
      const meta = [m.dosage, m.schedule].filter(Boolean).join(" · ");
      const chips = future ? "" : `
        <div class="flo-chips" style="margin-top:6px">
          <button type="button" class="flo-chip${log?.status === "taken" ? " is-on" : ""}" data-action="flo-med-intake" data-med="${m.id}" data-date="${d}" data-status="taken">Принят</button>
          <button type="button" class="flo-chip${log?.status === "skipped" ? " is-on" : ""}" data-action="flo-med-intake" data-med="${m.id}" data-date="${d}" data-status="skipped">Пропущен</button>
          ${log ? `<button type="button" class="flo-chip" data-action="flo-med-intake-clear" data-med="${m.id}" data-date="${d}">Снять отметку</button>` : ""}
          <button type="button" class="flo-chip" data-action="flo-med-detail" data-med="${m.id}" data-date="${d}">${open ? "Скрыть детали" : "Время/доза/комментарий"}</button>
        </div>`;
      const detail = open ? `
        <div class="flo-actions" style="margin-top:6px">
          <input id="flo-med-time-${m.id}" class="flo-input" type="time" value="${esc(log?.time || "")}" aria-label="Время приёма">
          <input id="flo-med-dose-${m.id}" class="flo-input" type="text" maxlength="120" placeholder="Фактическая доза" value="${esc(log?.dose_taken || "")}" style="width:130px">
        </div>
        <input id="flo-med-note-${m.id}" class="flo-input" type="text" maxlength="500" placeholder="Комментарий" value="${esc(log?.note || "")}" style="margin-top:6px;width:100%">` : "";
      return `<div class="flo-med-row">
        <p class="item-title">${esc(m.name)}</p>
        <p class="item-meta">${esc(statusLabel)}${log?.time ? ` · ${esc(log.time)}` : ""}${log?.dose_taken ? ` · ${esc(log.dose_taken)}` : ""}${meta ? ` · ${esc(meta)}` : ""}</p>
        ${chips}${detail}
      </div>`;
    }).join("");
    return `${rows}
      <p class="settings-hint">Отметка «принят/пропущен» — общий итог за день, контроль отдельных доз не ведётся</p>
      <p class="flo-disclaimer">Состав и дозы — в «Моих препаратах» в настройках. Приложение не назначает и не отменяет приём</p>`;
  }

  async function floPostMeasurement(body) {
    try {
      floState = await request("/api/cycle/measurement", { method: "POST", body });
      floStats = undefined;
    } catch (error) {
      handleRequestError(error);
    }
    render();
    syncFloDayDialog();
  }
  async function floPostMedLog(body) {
    try {
      floState = await request("/api/cycle/med-log", { method: "POST", body });
      // Синхронизируем догруженные месяцы: иначе старый месяц показывал бы
      // устаревший факт приёма (тот же принцип, что floExtraPutLog).
      const map = new Map(floExtra.med_logs.map(x => [`${x.med_id}:${x.date}`, x]));
      map.set(`${body.med_id}:${body.date}`, { med_id: body.med_id, date: body.date, status: body.status, time: body.time || null, dose_taken: body.dose_taken || null, note: body.note || null });
      floExtra.med_logs = [...map.values()];
    } catch (error) {
      handleRequestError(error);
    }
    render();
    syncFloDayDialog();
  }

  // Карточка дня (переработка 12): три уровня ввода — быстрая отметка
  // (кровотечение, боль, настроение, энергия), дополнительные наблюдения
  // (симптомы по группам, сон, стресс, слизь, измерения, секс) и подробный
  // дневник (препараты, заметка, факторы, сведения о кровотечении).
  // Будущие дни — только просмотр (9.1): сервер всё равно отклоняет записи,
  // так что все элементы ввода дизейблятся.
  function renderFloDayCard() {
    if (!floSelectedDate) return "";
    const open = floState.open_period_start;
    const d = floSelectedDate;
    const future = d > floState.today;
    const canEnd = Boolean(open && d >= open && !future);
    const log = floDayLog(d);
    const dis = future ? " disabled" : "";
    const chip = (action, label, on, attr, value) =>
      `<button type="button" class="flo-chip${on ? " is-on" : ""}" data-action="${action}" data-date="${d}" ${attr}="${esc(value)}"${future ? " disabled" : ""} aria-pressed="${on}">${esc(label)}</button>`;
    // Симптомы по категориям (переработка 5): физиологические симптомы,
    // активность, сон и привычки — раздельные группы. Коды хранятся в одном
    // списке symptoms, группировка — только отображение, старые записи совместимы.
    const symptomGroups = [
      ["Симптомы", ["cramps", "headache", "bloating", "breast_tenderness", "fatigue", "acne", "nausea", "back_pain", "dizziness", "constipation", "diarrhea"]],
      ["Активность", ["exercise"]],
      ["Сон", ["good_sleep", "poor_sleep"]],
      ["Привычки", ["water"]]
    ];
    const symptomChips = symptomGroups.map(([groupTitle, codes]) =>
      `<p class="flo-sub">${esc(groupTitle)}</p><div class="flo-chips">${codes.map(code => {
        const found = FLO_SYMPTOMS.find(([c]) => c === code);
        return chip("flo-toggle-symptom", found?.[1] || code, log.symptoms.includes(code), "data-code", code);
      }).join("")}</div>`).join("");
    return `
      <section class="card" id="flo-day-card">
        <p class="eyebrow">Выбранный день</p>
        <h3>${esc(formatDay(d))}</h3>
        ${future ? `<p class="settings-hint">Будущий день — просмотр: записи можно делать сегодня или в прошлом.</p>` : ""}
        <button type="button" class="primary full card-action" data-action="flo-day-start" data-date="${d}"${dis}>Начало месячных</button>
        ${canEnd ? `<button type="button" class="secondary full card-action" data-action="flo-day-end" data-date="${d}"${dis}>Конец месячных</button>` : ""}
        ${!future && d < floState.today && !floDayHasRecord(d) ? `<p class="settings-hint">За этот день записей нет — это не то же самое, что «симптомов не было»: день просто пропущен.</p>` : ""}
        <p class="eyebrow flo-group">Быстрая отметка</p>
        <p class="flo-sub">Кровотечение</p>
        <div class="flo-chips">${FLO_FLOWS.map(([code, label]) => chip("flo-set-flow", label, log.flow === code, "data-flow", code)).join("")}</div>
        <p class="flo-sub">Боль, 0–10</p>
        <div class="flo-chips flo-pain-scale">${Array.from({ length: 11 }, (_, n) => chip("flo-set-pain", String(n), log.pain_score === n, "data-pain", n)).join("")}</div>
        <p class="flo-sub">Настроение</p>
        <div class="flo-chips">${FLO_MOODS.map(([code, label]) => chip("flo-set-mood", label, log.mood === code, "data-mood", code)).join("")}</div>
        <p class="flo-sub">Энергия</p>
        <div class="flo-chips">${FLO_ENERGY.map(([code, label]) => chip("flo-set-energy", label, log.energy === code, "data-energy", code)).join("")}</div>
        <div class="flo-chips" style="margin-top:6px">
          <button type="button" class="flo-chip${log.symptoms_clear ? " is-on" : ""}" data-action="flo-toggle-clear" data-date="${d}"${dis} aria-pressed="${log.symptoms_clear}">Симптомов не было</button>
        </div>
        <p class="settings-hint">«Симптомов не было» — явная отметка: день записан, но ничего не беспокоило. Пропущенный день — не отметка</p>
        <details class="flo-fold"><summary class="flo-fold-title">Дополнительно: симптомы, сон, слизь, измерения, секс</summary>
        ${symptomChips}
        <p class="flo-sub">Сон</p>
        <div class="flo-chips">${FLO_SLEEP_QUALITY.map(([code, label]) => chip("flo-set-sleep-quality", label, log.sleep_quality === code, "data-value", code)).join("")}</div>
        <p class="flo-sub">Стресс</p>
        <div class="flo-chips">${FLO_STRESS.map(([code, label]) => chip("flo-set-stress", label, log.stress === code, "data-value", code)).join("")}</div>
        <p class="flo-sub">Слизь и выделения</p>
        <p class="settings-hint">Цвет и консистенция — приблизительное наблюдение, не диагноз</p>
        ${([["amount", FLO_MUCUS_AMOUNTS], ["consistency", FLO_MUCUS_CONSISTENCY], ["color", FLO_MUCUS_COLORS]]).map(([field, opts]) =>
          `<div class="flo-chips"${field === "amount" ? "" : ` style="margin-top:6px"`}>${opts.map(([code, label]) =>
            `<button type="button" class="flo-chip${log.mucus?.[field] === code ? " is-on" : ""}" data-action="flo-set-mucus" data-date="${d}" data-field="${field}" data-value="${esc(code)}"${dis} aria-pressed="${log.mucus?.[field] === code}">${esc(label)}</button>`).join("")}</div>`).join("")}
        <div class="flo-chips" style="margin-top:6px">
          <button type="button" class="flo-chip${log.mucus?.discomfort ? " is-on" : ""}" data-action="flo-toggle-mucus-discomfort" data-date="${d}"${dis} aria-pressed="${!!log.mucus?.discomfort}">Дискомфорт</button>
        </div>
        <p class="flo-sub">Измерения</p>
        ${renderFloMeasurements(d, future)}
        <p class="flo-sub">Секс</p>
        <p class="settings-hint">Повторите отметку для нескольких раз за день</p>
        <div class="flo-chips">${[["protected", "с защитой"], ["unprotected", "без защиты"], ["none", "без секса"]].map(([code, label]) => chip("flo-set-sex", label, log.sex === code, "data-sex", code)).join("")}</div>
        ${(log.sex === "protected" || log.sex === "unprotected") ? `<div class="flo-chips" style="margin-top:6px">
          <button type="button" class="flo-chip" data-action="flo-sex-dec" data-date="${d}"${dis} aria-label="Убрать одну отметку">−</button>
          <span class="flo-sex-count">Отметок: ${log.sex_count || 1}</span>
          <button type="button" class="flo-chip" data-action="flo-sex-inc" data-date="${d}"${dis} aria-label="Добавить отметку">+</button>
        </div>` : ""}
        </details>
        <details class="flo-fold"><summary class="flo-fold-title">Подробный дневник: препараты, факторы, кровотечение, заметка</summary>
        <p class="flo-sub">Лекарства и препараты</p>
        ${renderFloDayMeds(d, future)}
        <p class="flo-sub">Факторы дня</p>
        <div class="flo-chips">
          <button type="button" class="flo-chip${log.sick ? " is-on" : ""}" data-action="flo-toggle-sick" data-date="${d}"${dis} aria-pressed="${!!log.sick}">Болезнь/температура</button>
          <button type="button" class="flo-chip${log.travel ? " is-on" : ""}" data-action="flo-toggle-travel" data-date="${d}"${dis} aria-pressed="${!!log.travel}">Поездка/смена времени</button>
        </div>
        <label class="field" style="margin-top:6px"><span>Сон, часов</span>
          <input id="flo-sleep-hours" type="number" inputmode="decimal" min="0" max="24" step="0.5" value="${log.sleep_hours ?? ""}" placeholder="не указано"${dis}>
        </label>
        <label class="field" style="margin-top:6px"><span>Вес, кг</span>
          <input id="flo-weight" type="number" inputmode="decimal" min="30" max="250" step="0.1" value="${log.weight_kg ?? ""}" placeholder="не указано"${dis}>
        </label>
        <button type="button" class="secondary full card-action" data-action="flo-save-factors" data-date="${d}"${dis}>Сохранить сон и вес</button>
        <p class="flo-sub">Кровотечение подробнее</p>
        <div class="flo-chips">
          <button type="button" class="flo-chip${log.clots ? " is-on" : ""}" data-action="flo-set-clots" data-date="${d}" data-value="${!log.clots}"${dis} aria-pressed="${log.clots}">Сгустки были</button>
          ${FLO_LEAKAGE.map(([code, label]) => chip("flo-set-leakage", label, log.leakage === code, "data-leakage", code)).join("")}
        </div>
        <p class="settings-hint">Если сгустки крупные или их много — покажите это врачу</p>
        <div class="flo-chips" style="margin-top:6px">
          ${FLO_BLEEDING_SATURATION.map(([code, label]) => chip("flo-set-bleeding-saturation", label, log.bleeding_details?.saturation === code, "data-value", code)).join("")}
        </div>
        <label class="field" style="margin-top:6px"><span>Смен средства гигиены за день</span>
          <input id="flo-bleeding-changes" type="number" inputmode="numeric" min="0" max="24" step="1" value="${log.bleeding_details?.changes_per_day ?? ""}" placeholder="не указано"${dis}>
        </label>
        <div class="flo-chips" style="margin-top:6px">
          <button type="button" class="flo-chip${log.bleeding_details?.night_change ? " is-on" : ""}" data-action="flo-toggle-bleeding-night" data-date="${d}"${dis} aria-pressed="${!!log.bleeding_details?.night_change}">Ночная смена</button>
        </div>
        <button type="button" class="secondary full card-action" data-action="flo-save-bleeding" data-date="${d}"${dis}>Сохранить сведения о кровотечении</button>
        <p class="flo-sub">Влияние на жизнь</p>
        <div class="flo-chips">${FLO_LIFE_IMPACT.map(([code, label]) => chip("flo-set-impact", label, log.life_impact === code, "data-impact", code)).join("")}</div>
        <p class="flo-sub">Заметка</p>
        <label class="field"><span>Заметка</span><textarea id="flo-note" rows="2" maxlength="2000"${dis}>${esc(log.note || "")}</textarea></label>
        <button type="button" class="secondary full card-action" data-action="flo-save-note" data-date="${d}"${dis}>Сохранить заметку</button>
        </details>
      </section>`;
  }

  function renderFloHistory() {
    const periods = [...floAllPeriods()].sort((a, b) => (a.start_date < b.start_date ? -1 : 1));
    if (!periods.length) {
      return `<section class="card"><p class="eyebrow">История циклов</p><h3>Пока пусто</h3>
        <p>Отметьте первые месячные на вкладке «Сегодня» — здесь появится история циклов, длины и добавление прошлых периодов.</p>
        <button type="button" class="secondary full card-action" data-action="flo-hist-prev-toggle">Добавить прошлые периоды</button></section>`;
    }
    const day = str => Date.parse(`${str}T00:00:00Z`) / 86400000;
    const rows = periods.map((p, i) => {
      const len = p.end_date ? day(p.end_date) - day(p.start_date) + 1 : null;
      const next = periods[i + 1];
      const cycle = next ? day(next.start_date) - day(p.start_date) : null;
      // Три состояния честно: идёт (открытый), конец неизвестен (импорт),
      // закрыт с датой. NULL-end без флага — открытый, как раньше.
      const kind = p.end_date ? null : (p.end_unknown ? "unknown" : "open");
      return { start: p.start_date, len, cycle, kind };
    });
    const cycles = rows.map(r => r.cycle).filter(c => c !== null);
    const lens = rows.map(r => r.len).filter(l => l !== null);
    const avg = arr => (arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10 : "—");
    const summary = `<p class="settings-hint">Средний цикл: <b>${avg(cycles)}</b> дн. · месячные: <b>${avg(lens)}</b> дн.</p>`;
    const list = rows.slice().reverse().slice(0, 12).map(r =>
      `<div class="item-row">
        <div class="item-main">
          <p class="item-title">${esc(formatDay(r.start))}</p>
          <div class="item-meta">
            <span class="day-chip is-muted">${r.kind === "unknown" ? "конец неизвестен" : r.len === null ? "идут" : `${r.len} дн.`}</span>
            <span>цикл ${r.cycle ?? "—"} дн.</span>
          </div>
        </div>
        <button class="icon-btn" type="button" data-action="flo-edit-period" data-start="${esc(r.start)}" aria-label="Изменить">${EDIT_ICON}</button>
      </div>`).join("");
    const prevBlock = `<button type="button" class="secondary full card-action" data-action="flo-hist-prev-toggle">Добавить прошлые периоды</button>`;
    return `
      <section class="card">
        <p class="eyebrow">История циклов</p>
        <h3>Месячные и длина цикла</h3>
        ${summary}
        <div class="flo-history">${list}</div>
        ${prevBlock}
      </section>`;
  }

  // Прошлые периоды — отдельным окном поверх (как все правки). Строки
  // редактора собираются тем же floPrevEditorHtml; «+»/крестик внутри
  // диалога меняют floHistPrev и перерисовывают содержимое окна.
  function syncFloPrevDialog() {
    if (dialog?.open && dialogContext?.floPrev) {
      dialogFields.innerHTML = floPrevEditorHtml("dlg", floHistPrev);
    }
  }

  function openFloPrevDialog() {
    floHistPrev = [];
    openDialog({
      title: "Прошлые периоды",
      submitLabel: "Сохранить историю",
      cancelLabel: "Отмена",
      floPrev: true,
      fields: floPrevEditorHtml("dlg", floHistPrev),
      onSubmit: async () => {
        if (!floHistPrev.length) {
          const err = new Error("Добавьте хотя бы один прошлый период");
          err.code = "INVALID_PERIODS";
          throw err;
        }
        const sent = floHistPrev.length;
        floState = await request("/api/cycle/periods", { method: "POST", body: { periods: floHistPrev } });
        floExtra = { periods: [], logs: [], meds: [], med_logs: [], measurements: [] };
        floHistPrev = [];
        floStats = undefined;
        showToast(`Добавлено периодов: ${floState.periods_imported ?? sent}, пропущено: ${floState.periods_skipped ?? 0}`);
        return appState;
      }
    });
  }

  // Настройки общего доступа (переработка P0): категории вместо уровней.
  // Календарь — базовая часть: прогноз и даты месячных передаются самим
  // фактом включённого шеринга. Остальные категории — по явному выбору, и
  // состав подтверждается отдельно (share_confirmed): до подтверждения
  // партнёру передаётся только календарная оценка.
  const FLO_SHARE_CATEGORIES = [
    ["sex", "Секс", "Факты активности: «с защитой», «без защиты» с числом отметок за день. Подробностей в записях нет."],
    ["mood", "Настроение", "Только настроение, которое вы отметили сами. Никаких прогнозов настроения."],
    ["sleep", "Качество сна", "Только «хорошо», «средне» или «плохо». Часы сна и другие подробности не передаются."],
    ["bbt", "Базальная температура", "Фактические измерения с датой, временем и единицами. Без интерпретации."]
  ];
  // Конфиденциальность и общий доступ: карточка показывает только актуальное
  // состояние; сами настройки — в диалоге по кнопке «Настроить».
  function renderFloShareSummary() {
    const share = floState.share || { enabled: false, categories: {}, notify: false };
    const cats = share.categories || {};
    const sharedCats = FLO_SHARE_CATEGORIES.filter(([key]) => cats[key]).map(([, title]) => title.toLowerCase());
    const sharedText = share.enabled
      ? `календарь (прогноз и даты месячных)${sharedCats.length ? `, ${sharedCats.join(", ")}` : ""}`
      : "ничего — доступ закрыт";
    return `
      <p class="flo-line">Общий доступ: ${share.enabled ? "включён" : "выключен"}.</p>
      <p class="flo-line">Партнёру передаются: ${esc(sharedText)}.</p>
      <p class="flo-line">Уведомлять партнёра: ${share.notify ? "да" : "нет"}.</p>
      ${share.enabled && !share.confirmed
        ? `<p class="flo-disclaimer">Подтвердите состав в окне «Настроить» — пока этого не сделано, партнёр видит только урезанный календарь или «Пока не делится».</p>`
        : ""}
      <button type="button" class="secondary full card-action" data-action="flo-share-open">Настроить</button>
      <p class="flo-disclaimer">Симптомы, заметки, препараты, боль, вес и стресс не передаются никогда.</p>`;
  }

  // Диалог настройки: черновик состояния живёт в floShareDraft, чипы
  // перерисовывают содержимое окна; «Сохранить» показывает окно изменений.
  function floShareDialogFields() {
    const d = floShareDraft;
    return `
      <p class="flo-sub">Общий доступ</p>
      <div class="flo-chips">
        <button type="button" class="flo-chip${d.enabled ? " is-on" : ""}" data-action="flo-share-dlg-master">${d.enabled ? "Включён" : "Выключен"}</button>
      </div>
      <p class="flo-sub">Категории данных для партнёра</p>
      ${FLO_SHARE_CATEGORIES.map(([key, title, hint]) => `
        <div class="flo-share-cat">
          <div class="flo-share-cat-head">
            <span>${esc(title)}</span>
            <button type="button" class="flo-chip${d.categories[key] ? " is-on" : ""}" data-action="flo-share-dlg-cat" data-cat="${key}">${d.categories[key] ? "Передаётся" : "Не передаётся"}</button>
          </div>
          <p class="settings-hint">${esc(hint)}</p>
        </div>`).join("")}
      <p class="flo-sub">Уведомления партнёра</p>
      <div class="flo-chips">
        <button type="button" class="flo-chip${d.notify ? " is-on" : ""}" data-action="flo-share-dlg-notify">${d.notify ? "Уведомлять: да" : "Уведомлять: нет"}</button>
      </div>
      <p class="flo-disclaimer">Симптомы, заметки, препараты, боль, вес и стресс не передаются никогда. Изменение состава потребует повторного подтверждения.</p>`;
  }

  function syncFloShareDialog() {
    if (dialog?.open && dialogContext?.floShare) {
      dialogFields.innerHTML = floShareDialogFields();
    }
  }

  function openFloShareDialog() {
    const share = floState.share || { enabled: false, categories: {}, notify: false };
    floShareDraft = {
      enabled: share.enabled === true,
      notify: share.notify === true,
      categories: { sex: false, mood: false, sleep: false, bbt: false, ...(share.categories || {}) }
    };
    const config = {
      title: "Конфиденциальность и общий доступ",
      submitLabel: "Сохранить",
      cancelLabel: "Отмена",
      floShare: true,
      fields: floShareDialogFields(),
      onSubmit: async () => {
        const before = {
          enabled: share.enabled === true,
          categories: { sex: false, mood: false, sleep: false, bbt: false, ...(share.categories || {}) }
        };
        const after = { enabled: floShareDraft.enabled, categories: { ...floShareDraft.categories } };
        const items = [
          { label: "Календарь — прогноз и даты месячных", before: before.enabled, after: after.enabled },
          ...FLO_SHARE_CATEGORIES.map(([key, title]) => ({
            label: title, before: before.categories[key] === true, after: after.categories[key] === true
          }))
        ];
        const added = items.filter(i => !i.before && i.after);
        const removed = items.filter(i => i.before && !i.after);
        // Окно изменений показывается всегда: оно же — путь подтверждения
        // для унаследованных неотправленных составов.
        pendingShareApply = { after, notify: floShareDraft.notify };
        config.chain = () => openFloShareDiffDialog(added, removed, items.filter(i => i.before === i.after));
        return appState;
      }
    };
    openDialog(config);
  }

  // Окно изменений: без изменений — первыми обычным цветом; добавленное —
  // акцентом; убранное — обычным цветом, перечеркнутым акцентной линией.
  function openFloShareDiffDialog(added, removed, unchanged) {
    // Без изменений — построчно (передаётся / не передаётся); добавленное
    // и убраное — простым перечислением без хвоста «— передаётся».
    const unchangedOn = unchanged.filter(i => i.after);
    const unchangedOff = unchanged.filter(i => !i.after);
    openDialog({
      title: "Изменения общего доступа",
      submitLabel: "Применить",
      cancelLabel: "Отмена",
      fields: `
        ${unchanged.length ? `<p class="flo-line">Без изменений:</p>
        ${unchangedOn.length ? `<p class="flo-line">Передаётся: ${unchangedOn.map(i => esc(i.label)).join(", ")}.</p>` : ""}
        ${unchangedOff.length ? `<p class="flo-line">Не передаётся: ${unchangedOff.map(i => esc(i.label)).join(", ")}.</p>` : ""}` : ""}
        ${added.length ? `<p class="flo-share-added">Добавлено в шеринг: ${added.map(i => esc(i.label)).join(", ")}.</p>` : ""}
        ${removed.length ? `<p class="flo-line flo-share-removed">Убрано из шеринга: ${removed.map(i => `<span class="flo-share-cut">${esc(i.label)}</span>`).join(", ")}.</p>` : ""}
        <p class="flo-disclaimer">После применения партнёр увидит новый состав; при изменении категорий потребуется повторное подтверждение.</p>
      `,
      onSubmit: async () => {
        // «Применить» = подтверждение состава: пользователь видел ровно то,
        // что применяет; повторное окно согласия не требуется.
        floState = await request("/api/cycle/share", {
          method: "PATCH",
          body: {
            enabled: pendingShareApply.after.enabled,
            categories: pendingShareApply.after.categories,
            confirmed: true
          }
        });
        if (pendingShareApply.notify !== (floState.share?.notify === true)) {
          floState = await request("/api/cycle/share-notify", {
            method: "PATCH", body: { enabled: pendingShareApply.notify }
          });
        }
        pendingShareApply = null;
        showToast("Состав общего доступа применён");
        return appState;
      }
    });
  }

  function renderFloNotifyControl() {
    const n = floState.notify || { enabled: false, period: true, ovulation: true, fertile: true, delay: true, period_days: 2, delay_days: 3, diary: false };
    const kinds = [["period", "месячные"], ["ovulation", "овуляция"], ["fertile", "фертильное окно"], ["delay", "задержка"], ["diary", "дневник"]];
    const dayChips = (field, options, current, suffix) => options.map(v =>
      `<button type="button" class="flo-chip${current === v ? " is-on" : ""}" data-action="flo-notify-days" data-field="${field}" data-value="${v}">${v} ${suffix}</button>`).join("");
    const body = n.enabled ? `
        <div class="flo-chips">${kinds.map(([key, label]) =>
          `<button type="button" class="flo-chip${n[key] ? " is-on" : ""}" data-action="flo-notify-kind" data-kind="${key}" data-enabled="${!n[key]}">${label}</button>`).join("")}</div>
        <p class="flo-sub">Предупреждать о месячных за</p>
        <div class="flo-chips">${dayChips("period_days", [1, 2, 3], n.period_days, "дн.")}</div>
        <p class="flo-sub">Сообщать о задержке через</p>
        <div class="flo-chips">${dayChips("delay_days", [1, 2, 3, 5], n.delay_days, "дн.")}</div>` : "";
    return `
        <p class="flo-sub">Напоминания в боте: ${n.enabled ? "включены" : "выключены"}</p>
        <div class="flo-chips">
          <button type="button" class="flo-chip${n.enabled ? " is-on" : ""}" data-action="flo-notify-toggle" data-enabled="${!n.enabled}">${n.enabled ? "Выключить напоминания" : "Включить напоминания"}</button>
        </div>${body}`;
  }

  function renderFloDataControls() {
    if (floDeleteArmed) {
      return `
        <p class="flo-line">Удалить все данные Фло? Периоды, симптомы и заметки пропадут без возврата, шеринг выключится.</p>
        <button type="button" class="primary is-danger full card-action" data-action="flo-delete-confirm">Да, удалить</button>
        <button type="button" class="secondary full card-action" data-action="flo-delete-cancel">Не удалять</button>`;
    }
    return `
      <button type="button" class="secondary full card-action" data-action="flo-export">Выгрузить в чат</button>`;
  }

  function renderFloSettings() {
    const p = floState.profile || {};
    const context = floState.context || {};
    const contextOptions = [
      ["pregnancy", "Беременность"],
      ["postpartum", "Недавние роды"],
      ["breastfeeding", "Грудное вскармливание"],
      ["perimenopause", "Перименопауза"],
      ["hormonal_contraception", "Гормональная контрацепция"],
      ["cycle_affecting_meds", "Препараты, влияющие на цикл или температуру"],
      ["very_irregular", "Выраженно нерегулярные циклы"],
      ["unusual_bleeding", "Необычные или межменструальные кровотечения"]
    ];
    return `
      <section class="card">
        <h3>Конфиденциальность и общий доступ</h3>
        ${renderFloShareSummary()}
      </section>
      <section class="card">
        <h3>Напоминания</h3>
        ${renderFloNotifyControl()}
      </section>
      <section class="card">
        <h3>Параметры цикла</h3>
        <label class="field"><span>Средняя длина цикла, дней</span>
          <input id="flo-avg-cycle" type="number" inputmode="numeric" min="20" max="45" value="${Number(p.avg_cycle_length) || 28}">
        </label>
        <label class="field"><span>Длительность месячных, дней</span>
          <input id="flo-avg-period" type="number" inputmode="numeric" min="2" max="10" value="${Number(p.avg_period_length) || 5}">
        </label>
        <button type="button" class="primary full card-action" data-action="flo-save-profile">Сохранить</button>
        ${Number(p.cycle_length_known) === 1
          ? `<p class="flo-disclaimer">Пока накоплено меньше двух циклов, прогноз считается по этим значениям.</p>`
          : `<p class="flo-disclaimer">Сейчас используется стандартная длина цикла 28 дней — это не ваша личная норма. Сохраните своё значение или отметьте два цикла, и прогноз уточнится.</p>`}
      </section>
      <section class="card">
        <h3>Контекст цикла</h3>
        <p class="settings-hint">Необязательные сведения: они ограничивают применимость календарных прогнозов, чтобы не показывать уверенные даты там, где расчёт неприменим. Это не медицинская анкета.</p>
        <div class="flo-chips">
          ${contextOptions.map(([key, title]) =>
            `<button type="button" class="flo-chip${context[key] ? " is-on" : ""}" data-action="flo-context-toggle" data-key="${key}" data-enabled="${!context[key]}" aria-pressed="${!!context[key]}">${esc(title)}</button>`).join("")}
        </div>
      </section>
      <section class="card">
        <h3>Данные и экспорт</h3>
        ${renderFloDataControls()}
      </section>
      <div class="pair-exit">
        ${floDeleteArmed
          ? `<button type="button" class="secondary pair-leave" data-action="flo-delete-cancel">Не удалять</button>
             <button type="button" class="primary is-danger pair-leave" data-action="flo-delete-confirm">Да, удалить</button>`
          : `<button type="button" class="secondary pair-leave" data-action="flo-delete-start">Удалить все данные</button>`}
      </div>`;
  }

  function floIsOwner() {
    return appState?.user?.gender === "female";
  }

  // Вкладка «Фло» доступна обоим партнёрам (переработка 2): владелице —
  // её дневник, партнёру — read-only представление согласованных данных.
  // Если шеринг не включён, партнёр видит понятный пустой экран вместо
  // скрытой вкладки.
  function showFloTab() {
    return true;
  }

  // silent — обновление фоновым тиком: данные приходят, но перерисовку
  // делает сам вызывающий (только если ответ действительно изменился).
  async function loadFloPartner({ silent = false } = {}) {
    if (floPartnerBusy) return;
    floPartnerBusy = true;
    // DP-ADD-003: при смене пары syncArchiveCachePair сбрасывает floPartner и
    // busy-флаг, поэтому новый запрос уходит сразу. Ответ прежней пары,
    // прилетевший позже, должен быть отброшен, а не перезаписать свежий кэш.
    const pairIdAtStart = archiveCachePairId;
    const stale = () => archiveCachePairId !== pairIdAtStart;
    try {
      const next = await request("/api/cycle/partner");
      if (stale()) return;
      floPartner = next;
    } catch (error) {
      if (stale()) return;
      // При фоновом обновлении сохраняем последний удачно загруженный ответ:
      // кратковременный сбой сети не должен «отключать» выданный доступ.
      if (!silent || !floPartner) floPartner = { shared: false };
    } finally {
      if (!stale()) floPartnerBusy = false;
    }
    if (!silent) render();
  }

  // Партнёрский вид Фло (мужская версия): только чтение. Данные приходят
  // строго из allowlist-ответа /api/cycle/partner — категории, которые
  // владелица включила и подтвердила. Редактирования нет: никаких кнопок
  // записи, только просмотр фактов и календарных оценок.
  function floPartnerDayLog(date) {
    return (floPartner?.days || []).find(l => l.date === date) || null;
  }
  function floPartnerBbt(date) {
    return (floPartner?.bbt || []).filter(m => m.date === date);
  }
  function floPartnerInPeriod(date) {
    const today = floPartner?.today || "";
    return (floPartner?.calendar_periods || []).some(p =>
      date >= p.start_date && date <= (p.end_date || (p.end_unknown ? p.start_date : today)));
  }
  function floPartnerDayClasses(date, inMonth = true) {
    const f = floPartner?.forecast || {};
    const fh = f.empty ? {} : f;
    const today = floPartner?.today || "";
    // Паритет с владелицей (§4.1): при недостатке данных уверенные
    // фертильное окно и овуляция не красятся.
    const ovulationTrusted = fh.quality !== undefined && fh.quality !== "insufficient";
    const classes = [];
    if (floPartnerInPeriod(date)) classes.push("is-period");
    else if (!fh.empty && date >= fh.next_period_start && date <= fh.next_period_end) classes.push("is-predicted");
    if (ovulationTrusted && !fh.empty && date >= fh.fertile_start && date <= fh.fertile_end) classes.push("is-fertile");
    if (ovulationTrusted && !fh.empty && date === fh.ovulation_date) classes.push("is-ovulation");
    if (!fh.empty && fh.phase === "delay" && date >= fh.next_period_start && date <= today) classes.push("is-delay");
    if (inMonth && date === today) classes.push("is-today");
    return classes;
  }
  function floPartnerDayDots(date) {
    const log = floPartnerDayLog(date);
    const sexCount = (log?.sex === "protected" || log?.sex === "unprotected") ? (log.sex_count || 1) : 0;

    const hasOther = log?.mood || log?.sleep || floPartnerBbt(date).length;
    // «Без секса» в сетке календаря не отмечается — факт виден в карточке дня.
    return `${hasOther ? `<i class="cal-dot is-log"></i>` : ""}${sexCount ? floSexHearts(sexCount) : ""}`;
  }
  function renderFloPartnerCalendar() {
    const v = floPartner;
    if (!v?.shared) return "";
    if (!floMonth) floMonth = (v.today || new Date().toISOString().slice(0, 10)).slice(0, 7);
    const [year, month] = floMonth.split("-").map(Number);
    const cells = calendarGrid(year, month).map(cell => {
      const classes = ["cal-day", ...floPartnerDayClasses(cell.key, cell.inMonth)];
      if (!cell.inMonth) classes.push("is-outside");
      if (cell.key === floSelectedDate) classes.push("is-selected");
      const dots = floPartnerDayDots(cell.key);
      if (dots) classes.push("has-events");
      return `<button type="button" class="${classes.join(" ")}" data-action="flo-select-day" data-date="${cell.key}"
        aria-label="${esc(calendarLongDate(cell.key))}"${cell.key === floSelectedDate ? ' aria-pressed="true"' : ""}>
        <span class="cal-num">${cell.day}</span>
        ${dots ? `<span class="cal-dots" aria-hidden="true">${dots}</span>` : ""}
      </button>`;
    }).join("");
    return `
      <section class="card calendar-card">
        <div class="cal-head">
          <button type="button" class="cal-nav-btn" data-action="flo-month-prev" aria-label="Предыдущий месяц">${CHEVRON_LEFT}</button>
          <h3 class="cal-title">${esc(calendarMonthTitle(year, month))}</h3>
          <button type="button" class="cal-nav-btn" data-action="flo-month-next" aria-label="Следующий месяц">${CHEVRON_RIGHT}</button>
        </div>
        <div class="cal-weekdays" aria-hidden="true">${["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"].map(w => `<span>${w}</span>`).join("")}</div>
        <div class="cal-grid">${cells}</div>
        <div class="cal-legend">
          <span><i class="cal-dot is-period" aria-hidden="true"></i>Месячные</span>
          <span><i class="cal-dot is-predicted" aria-hidden="true"></i>Прогноз</span>
          <span><i class="cal-dot is-delay" aria-hidden="true"></i>Задержка</span>
          <span><i class="cal-dot is-fertile" aria-hidden="true"></i>Фертильно (расчёт)</span>
          <span><i class="cal-dot is-ovulation" aria-hidden="true"></i>Овуляция (расчёт)</span>
          <span><i class="cal-dot is-log" aria-hidden="true"></i>Отметки</span>
          <span><svg class="cal-heart" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>Секс</span>
          
        </div>
      </section>`;
  }
  function renderFloPartnerDayCard() {
    const v = floPartner;
    if (!v?.shared || !floSelectedDate) return "";
    const d = floSelectedDate;
    const log = floPartnerDayLog(d);
    const bbt = floPartnerBbt(d);
    const states = floPartnerDayClasses(d).filter(c => ["is-period", "is-predicted", "is-fertile", "is-ovulation", "is-delay"].includes(c));
    const stateNames = { "is-period": "Месячные", "is-predicted": "Прогноз месячных", "is-fertile": "Фертильное окно (расчёт)", "is-ovulation": "Овуляция (расчёт)", "is-delay": "Задержка" };
    const sexCount = (log?.sex === "protected" || log?.sex === "unprotected") ? (log.sex_count || 1) : 0;
    const lines = [];
    if (states.length) lines.push(`<p class="flo-line">${states.map(c => esc(stateNames[c])).join(" · ")}</p>`);
    if (sexCount) {
      lines.push(`<p class="flo-line">${FLO_HEART_ICON.repeat(Math.min(sexCount, 5))}${sexCount > 5 ? `<span class="cal-sex-more">+${sexCount - 5}</span>` : ""} ${esc(log.sex === "protected" ? "с защитой" : "без защиты")}${sexCount > 1 ? ` ×${sexCount}` : ""}</p>`);
    } else if (log?.sex === "none") {
      // Явно отмеченное «без секса» — факт, а не отсутствие записи (9.4).
      lines.push(`<p class="flo-line"><i class="cal-dot is-no-sex" aria-hidden="true"></i> Без секса — отмечено партнёршей</p>`);
    }
    if (log?.mood) {
      const mood = FLO_MOODS.find(([c]) => c === log.mood)?.[1] || log.mood;
      lines.push(`<p class="flo-line">Настроение: ${esc(mood)}</p>`);
    }
    if (log?.sleep) {
      // Качество сна передаётся строго тремя значениями (good/ok/poor) —
      // сервер нормализует allowlist'ом; часы и подробности не приходят.
      const sq = FLO_SLEEP_QUALITY.find(([c]) => c === log.sleep)?.[1] || log.sleep;
      lines.push(`<p class="flo-line">Сон: ${esc(sq)}</p>`);
    }
    if (bbt.length) {
      // Базальная температура: фактические измерения, единицы и время —
      // как записала владелица. Без интерпретации.
      lines.push(`<p class="flo-line">Базальная температура: ${bbt.map(m => `${esc(String(m.value))}°${m.unit === "F" ? "F" : "C"}${m.time ? ` · ${esc(m.time)}` : ""}`).join("; ")}</p>`);
    }
    if (!lines.length) lines.push(`<p class="cal-empty">Отметок нет.</p>`);
    return `
      <section class="card">
        <p class="eyebrow">Выбранный день</p>
        <h3>${esc(formatDay(d))}</h3>
        ${lines.join("")}
      </section>`;
  }

  function renderFloPartnerView() {
    const v = floPartner;
    if (!v || v.shared !== true) {
      return `<section class="card"><h3>Пока не делится</h3><p>Партнёр пока не делится календарём. Когда общий доступ будет включён, здесь появится её календарь</p></section>`;
    }
    const f = v.forecast || {};
    const lines = [];
    if (f.empty) {
      lines.push("Пока мало данных для прогноза.");
    } else {
      lines.push(`<b>День ${f.cycle_day} цикла</b> · ${esc(FLO_PHASE_LABELS[f.phase] || "")}`);
      if (f.phase === "stale") lines.push("Данные давно не обновлялись — прогноз может не отражать текущий цикл.");
      else if (f.phase === "delay") lines.push(`Задержка ${f.delay_days} дн.`);
      else if (f.next_period_in === 0) lines.push("Месячные по прогнозу ожидаются сегодня");
      else if (!f.data_stale && f.next_period_early && f.next_period_late) lines.push(`Месячные ориентировочно ${esc(floDayMonth(f.next_period_early))} — ${esc(floDayMonth(f.next_period_late))}`);
      else if (!f.data_stale) lines.push(`Месячные примерно через ${f.next_period_in} дн.`);
      // Методика и качество — сразу в карточке (переработка 11).
      if (f.based_on === "history" && f.usable_cycles) lines.push(`Расчёт по ${f.usable_cycles} завершённым циклам${v.last_period_start ? `, последнее начало отмечено ${esc(floDayMonth(v.last_period_start))}` : ""}.`);
      else if (f.based_on === "profile") lines.push("Расчёт по длине цикла, указанной партнёршей.");
      else lines.push("Расчёт по стандартной длине цикла — личной истории пока мало.");
      if (f.quality === "insufficient") lines.push("Данных недостаточно: даты очень примерные");
      if (f.ovulation_in > 0 && f.phase !== "delay" && f.phase !== "stale") {
        // §4.1: при недостатке данных уверенной даты овуляции партнёру нет.
        if (f.quality === "insufficient") {
          lines.push("Данных для оценки овуляции пока недостаточно.");
        } else if (f.ovulation_source === "lh" || f.ovulation_source === "bbt") {
          lines.push(`Овуляция — оценка по ${f.ovulation_source === "lh" ? "тесту ЛГ" : "температурному сдвигу"}, примерно через ${f.ovulation_in} дн. Косвенный признак, не подтверждение.`);
        } else {
          lines.push(`Овуляция — календарная оценка, примерно через ${f.ovulation_in} дн. Не подтверждена наблюдениями.`);
        }
      }
      if (f.irregular) lines.push("Цикл нерегулярный, прогнозы приблизительные.");
    }
    if (v.tip) lines.push(esc(v.tip));
    let extra = "";
    if (v.periods?.length) {
      extra += `<p class="flo-sub">Месячные</p><ul class="flo-hist">${v.periods.map(p => `<li>${esc(p.start_date)} · ${esc(p.end_date || (p.end_unknown ? "конец неизвестен" : "идут"))}</li>`).join("")}</ul>`;
    }
    if (!v.confirmed) {
      extra += `<p class="flo-disclaimer">Партнёрша делится календарной оценкой. Подробные отметки появятся, когда она подтвердит состав данных в своих настройках.</p>`;
    }
    return `
      <section class="card flo-today">
        <p class="eyebrow">Фло</p>
        ${lines.map(l => `<p class="flo-line">${l}</p>`).join("")}
        ${extra}
        <p class="flo-disclaimer">${esc(v.forecast_disclaimer || "Прогнозы приблизительны и не являются методом контрацепции")}</p>
        <p class="flo-disclaimer">${esc(v.disclaimer || "")}</p>
      </section>
      ${renderFloPartnerCalendar()}
      ${renderFloPartnerDayCard()}`;
  }

  function floBannerHtml() {
    return `<section class="card"><p class="eyebrow">Фло</p><p>Настройка Фло ещё не пройдена.</p>
      <button type="button" class="primary full card-action" data-action="flo-wiz-open">Пройти настройку</button></section>`;
  }

  function renderFloWizard() {
    const w = floWizard || { step: 0 };
    const today = floState.today;
    const shell = (title, body, nav) => `
      <section class="card">
        <p class="eyebrow">Фло · ${esc(title)}</p>
        ${body}
        ${nav}
      </section>`;
    if (w.step === 0) {
      return shell("знакомство", `
        <p class="flo-line">Фло поможет следить за циклом и предсказывать месячные, овуляцию и задержки.</p>
        <p class="flo-line">Партнёр ничего не увидит, пока вы сами не включите шеринг. Базовая часть — календарь: прогноз и даты месячных. Дополнительно можно открыть секс, настроение, качество сна (только «хорошо/средне/плохо») и базальную температуру — состав подтверждается явно.</p>
        <p class="flo-line">Симптомы, заметки и препараты партнёру не передаются.</p>
        <p class="flo-disclaimer">Это не замена консультации врача.</p>`,
        `<button type="button" class="secondary full card-action" data-action="flo-wiz-postpone">Позже</button>
         <button type="button" class="primary full card-action" data-action="flo-wiz-begin">Начать</button>`);
    }
    if (w.step === 1) {
      return shell("шаг 1 из 5", `
        <label class="field"><span>Когда начались последние месячные</span>
          <input type="date" id="flo-wiz-date" max="${today}" value="${esc(w.lastStart || today)}">
        </label>`,
        `<button type="button" class="secondary full card-action" data-action="flo-wiz-back">Назад</button>
         <button type="button" class="primary full card-action" data-action="flo-wiz-next">Дальше</button>`);
    }
    if (w.step === 2) {
      const current = w.periodLen || 5;
      const chips = [2, 3, 4, 5, 6, 7, 8].map(n => `<button type="button" class="flo-chip${current === n ? " is-on" : ""}" data-action="flo-wiz-set" data-field="periodLen" data-value="${n}">${n}</button>`).join("");
      return shell("шаг 2 из 5", `
        <p class="flo-line">Сколько обычно длятся месячные, дней?</p>
        <div class="flo-chips">${chips}</div>`,
        `<button type="button" class="secondary full card-action" data-action="flo-wiz-back">Назад</button>`);
    }
    if (w.step === 3) {
      return shell("шаг 3 из 5", `
        <label class="field"><span>Средняя длина цикла, дней (от первого дня до первого дня следующих месячных)</span>
          <input type="number" inputmode="numeric" id="flo-wiz-cycle" min="20" max="45" placeholder="28" value="${w.cycle || ""}">
        </label>`,
        `<button type="button" class="secondary full card-action" data-action="flo-wiz-back">Назад</button>
         <button type="button" class="secondary full card-action" data-action="flo-wiz-unknown">Не знаю</button>
         <button type="button" class="primary full card-action" data-action="flo-wiz-next">Дальше</button>`);
    }
    if (w.step === 4) {
      return shell("шаг 4 из 5", `
        <p class="flo-line">Прошлые месячные (необязательно)</p>
        <p class="flo-sub">Реальные даты делают прогноз точнее: два интервала между стартами — уже история, а не среднее «на глаз». Можно добавить позже в истории.</p>
        ${floPrevEditorHtml("wiz", w.previous || [])}`,
        `<button type="button" class="secondary full card-action" data-action="flo-wiz-back">Назад</button>
         <button type="button" class="primary full card-action" data-action="flo-wiz-next">Дальше</button>`);
    }
    return shell("шаг 5 из 5", `
      <p class="flo-line">Хотите делиться с партнёром? По умолчанию нет, и это можно поменять в настройках.</p>
      <p class="flo-sub">Базовая часть — календарь: прогноз и даты месячных. Отметьте дополнительные категории, если хотите передавать их.</p>
      ${FLO_SHARE_CATEGORIES.map(([key, title]) =>
        `<button type="button" class="flo-chip${(w.shareCategories || {})[key] ? " is-on" : ""}" data-action="flo-wiz-share-cat" data-cat="${key}">${esc(title)}</button>`).join("")}
      <p class="settings-hint">Симптомы, заметки и препараты не передаются никогда. Состав можно изменить позже в настройках Фло.</p>`,
      `<button type="button" class="primary full card-action" data-action="flo-wiz-set" data-field="share" data-value="none">Пока не делиться</button>
       <button type="button" class="secondary full card-action" data-action="flo-wiz-set" data-field="share" data-value="share">Делиться с партнёром</button>
       <button type="button" class="secondary full card-action" data-action="flo-wiz-back">Назад</button>`);
  }

  async function floWizardFinish(share) {
    const w = floWizard || {};
    const body = {
      last_start: w.lastStart || floState.today,
      period_length: w.periodLen || 5,
      cycle_length: w.cycle ?? null,
      previous_periods: (w.previous || []).length ? w.previous : undefined,
      share_enabled: share === "share",
      share_level: share === "share" ? "phases" : "phases",
      // Категории передаются всегда: при выключенном шеринге сервер сохранит
      // их как намерение (confirmed=0, передача не начнётся).
      share_categories: { ...(w.shareCategories || {}) }
    };
    try {
      floState = await request("/api/cycle/onboard", { method: "POST", body });
      floStats = undefined;
      floWizard = null;
      floWizardDismissed = false;
      const imported = floState.previous_imported ?? 0;
      const skipped = floState.previous_skipped ?? 0;
      showToast(imported
        ? `Настройка сохранена. Прошлых периодов добавлено: ${imported}${skipped ? `, пропущено: ${skipped}` : ""} — прогноз обновлён`
        : "Настройка сохранена — прогноз обновлён");
    } catch (error) {
      handleRequestError(error);
    }
    return render();
  }

  async function loadFloStats() {
    floStatsBusy = true;
    try {
      floStats = await request(`/api/cycle/stats?months=${floStatsMonths}`);
    } catch (error) {
      floStats = { failed: true };
    } finally {
      floStatsBusy = false;
    }
    render();
  }

  // --- P2: препараты (справочник) ---
  // Препараты Фло: добавление/правка — отдельным окном поверх (как во всех
  // вкладках). Удаление — через подтверждающее окно.
  function openFloMedDialog(m = null) {
    const f = m || {};
    openDialog({
      title: m ? "Изменить препарат" : "Новый препарат",
      submitLabel: m ? "Сохранить" : "Добавить",
      cancelLabel: "Отмена",
      fields: `
        <label class="field"><span>Название</span>
          <input name="name" data-fmt="none" type="text" maxlength="120" required value="${esc(f.name || "")}" placeholder="Например, КОК">
        </label>
        <div class="flo-actions" style="margin-top:6px">
          <label class="field" style="flex:1"><span>Категория</span>
            <select name="category"><option value="">—</option>${FLO_MED_CATEGORIES.map(([c, l]) => `<option value="${c}"${f.category === c ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>
          </label>
        </div>
        <label class="field"><span>Назначенная доза (справочно)</span>
          <input name="dosage" data-fmt="none" type="text" maxlength="120" value="${esc(f.dosage || "")}" placeholder="Например, 1 таблетка">
        </label>
        <div class="flo-actions" style="margin-top:6px">
          <label class="field" style="flex:1"><span>Форма</span>
            <select name="form"><option value="">—</option>${FLO_MED_FORMS.map(([c, l]) => `<option value="${c}"${f.form === c ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>
          </label>
          <label class="field" style="flex:1"><span>Статус</span>
            <select name="status">${FLO_MED_STATUS.map(([c, l]) => `<option value="${c}"${(f.status || "active") === c ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>
          </label>
        </div>
        <label class="field"><span>Схема приёма</span>
          <input name="schedule" data-fmt="none" type="text" maxlength="200" value="${esc(f.schedule || "")}" placeholder="Например, 1 раз в день утром">
        </label>
        <div class="flo-actions" style="margin-top:6px">
          <label class="field" style="flex:1"><span>Начало курса</span>
            <input name="start_date" type="date" required max="${esc(floState.today)}" value="${esc(f.start_date || floState.today)}">
          </label>
          <label class="field" style="flex:1"><span>Конец курса</span>
            <input name="end_date" type="date" max="${esc(floState.today)}" value="${esc(f.end_date || "")}">
          </label>
        </div>
        <label class="field"><span>Комментарий</span>
          <input name="note" data-fmt="none" type="text" maxlength="1000" value="${esc(f.note || "")}">
        </label>
        ${m ? `<button type="button" class="secondary is-danger full card-action" data-action="flo-med-delete" data-id="${m.id}">Удалить препарат</button>` : ""}
        <p class="flo-disclaimer">Приложение не назначает и не отменяет приём препаратов — здесь только ваш журнал</p>
      `,
      onSubmit: async (fd) => {
        const body = {
          name: String(fd.get("name") || "").trim(),
          category: String(fd.get("category") || "") || null,
          dosage: String(fd.get("dosage") || "").trim() || null,
          form: String(fd.get("form") || "") || null,
          status: String(fd.get("status") || "active"),
          schedule: String(fd.get("schedule") || "").trim() || null,
          start_date: String(fd.get("start_date") || ""),
          end_date: String(fd.get("end_date") || "") || null,
          note: String(fd.get("note") || "").trim() || null,
          ...(m ? { id: m.id } : {})
        };
        if (!body.name) {
          const err = new Error("Укажите название препарата");
          err.code = "INVALID_NAME";
          throw err;
        }
        if (!body.start_date) {
          const err = new Error("Укажите дату начала курса");
          err.code = "INVALID_DATE";
          throw err;
        }
        floState = await request("/api/cycle/med", { method: "POST", body });
        showToast("Препарат сохранён");
        return appState;
      }
    });
  }

  function renderFloMeds() {
    const meds = floMeds();
    const list = meds.map(m => {
      const taken = (floState.med_logs || []).filter(l => l.med_id === m.id && l.status === "taken").length;
      const skipped = (floState.med_logs || []).filter(l => l.med_id === m.id && l.status === "skipped").length;
      const statusLabel = FLO_MED_STATUS.find(([c]) => c === m.status)?.[1] || m.status;
      const meta = [m.dosage, m.schedule, m.start_date + (m.end_date ? ` — ${m.end_date}` : "")].filter(Boolean).join(" · ");
      return `<div class="item-row">
        <div class="item-main">
          <p class="item-title">${esc(m.name)}</p>
          <div class="item-meta"><span class="day-chip is-muted">${esc(statusLabel)}</span><span>${esc(meta)}</span></div>
          <div class="item-meta"><span>принято ${taken} · пропущено ${skipped}</span></div>
        </div>
        <button class="icon-btn" type="button" data-action="flo-med-edit" data-id="${m.id}" aria-label="Изменить">${EDIT_ICON}</button>
      </div>`;
    }).join("");
    return `
      <section class="card">
        <h3>Лекарства и курсы</h3>
        <p class="settings-hint">Это ваш личный журнал: препараты не видны партнёру и не используются для рекомендаций. Фактический приём отмечается в дневнике выбранного дня. Это не то же самое, что «Здоровье → Препараты» в Дневнике: там отдельный журнал, записи не общие между разделами.</p>
        ${list || `<p class="flo-disclaimer">Пока нет препаратов</p>`}
        <button type="button" class="primary full card-action" style="margin-top:8px" data-action="flo-med-new">Добавить препарат</button>
      </section>`;
  }

  // --- P2: медицинский отчёт (печать / CSV / JSON) ---
  async function loadFloReport() {
    const months = floReport?.months || 6;
    const today = floState?.today || new Date().toISOString().slice(0, 10);
    const [ty, tm, td] = today.split("-").map(Number);
    const fromDate = new Date(Date.UTC(ty, tm - 1 - months, td));
    const from = fromDate.toISOString().slice(0, 10);
    floReport = { months, loading: true, data: floReport?.data || null, failed: false };
    render();
    syncFloReportDialog();
    try {
      const data = await request(`/api/cycle/history?from=${from}&to=${today}`);
      floReport = { months, loading: false, failed: false, data };
    } catch (error) {
      floReport = { months, loading: false, failed: true, data: null };
    }
    render();
    syncFloReportDialog();
  }

  // Отчёт живёт в общем диалоге (#item-dialog): пока он открыт, догрузка
  // данных и смена периода обновляют его содержимое, а не страницу.
  function syncFloReportDialog() {
    if (dialog?.open && dialogContext?.floReport) {
      dialogFields.innerHTML = renderFloReportDialog();
    }
  }

  function openFloReportDialog() {
    openDialog({
      title: "Медицинский отчёт",
      submitLabel: null,
      cancelLabel: "Закрыть",
      readOnly: true,
      floReport: true,
      fields: renderFloReportDialog()
    });
    if (!floReport?.data && !floReport?.loading) loadFloReport();
  }

  // «Сегодня минус N месяцев» с клампом дня: 31 марта −1 мес = 28/29 февраля,
  // а не 3 марта (Date.UTC переполняет короткий месяц).
  function floMonthsAgo(today, months) {
    const [y, m, d] = today.split("-").map(Number);
    const total = y * 12 + (m - 1) - months;
    const ty = Math.floor(total / 12);
    const tm = total % 12 + 1;
    const dim = new Date(Date.UTC(ty, tm, 0)).getUTCDate();
    const dd = Math.min(d, dim);
    return `${ty}-${String(tm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
  }

  const FLO_REPORT_MONTHS = [3, 6, 12];
  function floReportRange() {
    const months = floReport?.months || 6;
    const to = floState?.today || new Date().toISOString().slice(0, 10);
    return { from: floMonthsAgo(to, months), to, months };
  }

  // Содержимое диалога отчёта: переключатель периода, статус загрузки
  // и печатаемое тело. id="flo-report" нужен печатным стилям.
  function renderFloReportDialog() {
    const r = floReport;
    const monthsChips = FLO_REPORT_MONTHS.map(m =>
      `<button type="button" class="flo-chip${(r?.months || 6) === m ? " is-on" : ""}" data-action="flo-report-months" data-months="${m}">${m} мес.</button>`).join("");
    return `
      <div id="flo-report">
        <div class="flo-chips no-print">${monthsChips}</div>
        ${!r || r.loading ? `<p class="flo-disclaimer">Загружаем данные…</p>` : ""}
        ${r?.failed ? `<p class="flo-disclaimer">Не удалось загрузить данные.</p>
          <button type="button" class="secondary full card-action no-print" data-action="flo-report-retry">Повторить</button>` : ""}
        ${r?.data ? floReportBody(r.data) : ""}
      </div>`;
  }

  // Тело отчёта — печатаемая разметка. Пустые значения — «—», отсутствие
  // записи не приравнивается к нулю или «симптомов нет».
  function floReportBody(data) {
    const { from, to } = floReportRange();
    const dash = "—";
    const fmtDate = d => formatDay(d);
    const medName = id => (data.meds || []).find(m => m.id === id)?.name || `#${id}`;
    // Дни с любой записью: дневник, приём препарата, измерение.
    const days = new Map();
    const ensure = date => {
      if (!days.has(date)) days.set(date, { date, log: null, meds: [], meas: [] });
      return days.get(date);
    };
    for (const l of data.logs || []) { const d = ensure(l.date); d.log = l; }
    for (const ml of data.med_logs || []) { ensure(ml.date).meds.push(ml); }
    for (const m of data.measurements || []) { ensure(m.date).meas.push(m); }
    const sorted = [...days.values()].sort((a, b) => a.date < b.date ? -1 : 1);
    const flowLabel = c => FLO_FLOWS.find(([x]) => x === c)?.[1] || c || "";
    const moodLabel = c => FLO_MOODS.find(([x]) => x === c)?.[1] || c || "";
    const mucusLabel = m => m ? [FLO_MUCUS_AMOUNTS.find(([x]) => x === m.amount)?.[1], FLO_MUCUS_CONSISTENCY.find(([x]) => x === m.consistency)?.[1], FLO_MUCUS_COLORS.find(([x]) => x === m.color)?.[1]].filter(Boolean).join(", ") || "отмечено" : "";
    const dayRows = sorted.map(d => {
      const l = d.log;
      const symptoms = l ? (l.symptoms_clear ? "симптомов не было" : (l.symptoms || []).map(c => FLO_SYMPTOMS.find(([x]) => x === c)?.[1] || c).join(", ")) : dash;
      const medsTxt = d.meds.map(ml => `${medName(ml.med_id)}: ${ml.status === "taken" ? "принят" : "пропущен"}${ml.dose_taken ? ` (${ml.dose_taken})` : ""}${ml.time ? ` ${ml.time}` : ""}`).join("; ") || dash;
      const measTxt = d.meas.map(m => m.kind === "bbt" ? `БТ ${m.value}°${m.unit === "F" ? "F" : "C"}` : `ЛГ: ${FLO_LH_RESULTS.find(([x]) => x === m.result)?.[1] || m.result}`).join("; ") || dash;
      const pain = l?.pain_score !== null && l?.pain_score !== undefined ? `${l.pain_score}/10` : dash;
      const sleep = l?.sleep_hours !== null && l?.sleep_hours !== undefined ? `${l.sleep_hours} ч` : dash;
      const factors = l ? [l.stress ? `стресс: ${FLO_STRESS.find(([x]) => x === l.stress)?.[1] || l.stress}` : "", l.sick ? "болезнь" : "", l.travel ? "поездка" : "", l.weight_kg ? `${l.weight_kg} кг` : ""].filter(Boolean).join(", ") || dash : dash;
      return `<tr>
        <td>${esc(fmtDate(d.date))}</td>
        <td>${esc(flowLabel(l?.flow)) || dash}</td>
        <td>${pain}</td>
        <td>${esc(moodLabel(l?.mood)) || dash}</td>
        <td>${esc(symptoms)}</td>
        <td>${esc(mucusLabel(l?.mucus)) || dash}</td>
        <td>${esc(sleep)}<br><small>${esc(factors)}</small></td>
        <td>${esc(medsTxt)}</td>
        <td>${esc(measTxt)}</td>
        <td>${esc(l?.note || "") || dash}</td>
      </tr>`;
    }).join("");
    // Циклы: интервалы между стартами месячных в диапазоне.
    const periodRows = (data.periods || []).map(p => {
      // «Конец не помним» не превращаем ни в «идут», ни в придуманную дату.
      const endLabel = p.end_date ? fmtDate(p.end_date) : (p.end_unknown ? "неизвестно" : "идут");
      let lenLabel = dash;
      if (p.end_date) {
        lenLabel = `${Math.round((Date.parse(p.end_date) - Date.parse(p.start_date)) / 86400000) + 1} дн.`;
      } else if (!p.end_unknown && p.start_date <= to) {
        // Месячные идут на момент отчёта: длительность на сегодня + пометка.
        const days = floDayDiff(p.start_date, to) + 1;
        lenLabel = `${days} дн. (продолжаются)`;
      }
      return `<tr><td>${esc(fmtDate(p.start_date))}</td><td>${esc(endLabel)}</td><td>${esc(lenLabel)}</td></tr>`;
    }).join("");
    const medRows = (data.meds || []).map(m => {
      const taken = (data.med_logs || []).filter(l => l.med_id === m.id && l.status === "taken").length;
      const skipped = (data.med_logs || []).filter(l => l.med_id === m.id && l.status === "skipped").length;
      return `<tr><td>${esc(m.name)}</td><td>${esc([m.category, m.dosage, m.form, m.schedule].filter(Boolean).join(" · ") || dash)}</td><td>${esc(m.start_date)} — ${esc(m.end_date || "…")}</td><td>${esc(m.status)}</td><td>принято ${taken}, пропущено ${skipped}</td></tr>`;
    }).join("");
    const measRows = (data.measurements || []).map(m =>
      `<tr><td>${esc(fmtDate(m.date))}</td><td>${m.kind === "bbt" ? "Базальная температура" : "Тест на ЛГ"}</td><td>${m.kind === "bbt" ? `${m.value}°${m.unit === "F" ? "F" : "C"}` : (FLO_LH_RESULTS.find(([x]) => x === m.result)?.[1] || m.result || dash)}</td><td>${esc(m.time || "") || dash}</td><td>${esc(m.note || "") || dash}</td></tr>`).join("");
    const generated = new Date().toLocaleString("ru-RU", { dateStyle: "long", timeStyle: "short" });
    return `
      <button type="button" class="primary full card-action no-print" data-action="flo-report-print">Скачать PDF</button>
      <div class="flo-report-doc">
        <h2>Медицинский отчёт — Фло</h2>
        <p>Период: ${esc(fmtDate(from))} — ${esc(fmtDate(to))} · Сформирован: ${esc(generated)}</p>
        <p class="flo-disclaimer">Отчёт содержит только фактически записанные наблюдения; пропуски не приравниваются к отсутствию симптомов. Прогнозы и фазы в отчёт не входят. Приложение не ставит диагнозы — этот документ не заменяет консультацию врача.</p>
        <h3>Месячные в периоде</h3>
        ${periodRows ? `<div class="flo-report-table-wrap"><table class="flo-report-table"><thead><tr><th>Начало</th><th>Конец</th><th>Длительность</th></tr></thead><tbody>${periodRows}</tbody></table></div>` : `<p>Записей о месячных в периоде нет.</p>`}
        <h3>Дневник (${sorted.length} дн. с записями)</h3>
        ${dayRows ? `<div class="flo-report-table-wrap"><table class="flo-report-table flo-report-table--wide"><thead><tr><th>Дата</th><th>Кровотечение</th><th>Боль</th><th>Настроение</th><th>Симптомы</th><th>Слизь</th><th>Сон / факторы</th><th>Препараты</th><th>Измерения</th><th>Заметка</th></tr></thead><tbody>${dayRows}</tbody></table></div>` : `<p>Записей дневника в периоде нет.</p>`}
        <h3>Препараты</h3>
        ${medRows ? `<div class="flo-report-table-wrap"><table class="flo-report-table"><thead><tr><th>Название</th><th>Схема</th><th>Период</th><th>Статус</th><th>Приём</th></tr></thead><tbody>${medRows}</tbody></table></div>` : `<p>Препараты не записаны.</p>`}
        <h3>Измерения</h3>
        ${measRows ? `<div class="flo-report-table-wrap"><table class="flo-report-table"><thead><tr><th>Дата</th><th>Тип</th><th>Значение</th><th>Время</th><th>Заметка</th></tr></thead><tbody>${measRows}</tbody></table></div>` : `<p>Измерений нет.</p>`}
      </div>`;
  }

  // Шкала по реальным календарным датам: расстояние между точками
  // соответствует дням, редкие отметки не «растягиваются» (Графики.md §7).
  function floDateScale(from, to, W, padL) {
    const a = Date.parse(`${from}T00:00:00Z`);
    const b = Date.parse(`${to}T00:00:00Z`);
    const span = Math.max(86400000, b - a);
    return d => padL + (Date.parse(`${d}T00:00:00Z`) - a) / span * (W - padL - 8);
  }

  // Подписи оси X: границы диапазона + первые числа месяцев внутри.
  // Длинный диапазон прореживается равномерно, границы сохраняются.
  function floAxisDates(from, to) {
    const pts = [from];
    const d = new Date(Date.parse(`${from.slice(0, 7)}-01T00:00:00Z`));
    d.setUTCMonth(d.getUTCMonth() + 1);
    while (d.toISOString().slice(0, 10) <= to) {
      const key = d.toISOString().slice(0, 10);
      if (key > from) pts.push(key);
      d.setUTCMonth(d.getUTCMonth() + 1);
    }
    if (to > from) pts.push(to);
    const uniq = [...new Set(pts)];
    if (uniq.length <= 7) return uniq;
    const step = Math.ceil((uniq.length - 1) / 6);
    return uniq.filter((_, i) => i % step === 0 || i === uniq.length - 1);
  }

  // Столбчатый график с сеткой по значениям, подписями столбцов и линиями
  // среднего/медианы. items: {xlabel, value, title}; lines: {value, cls, name}.
  function floBarsChart(items, opts = {}) {
    if (!items.length) return "";
    const W = 320, H = opts.height || 140, padL = 26, padR = 8, padT = 12, padB = 18;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const vals = items.map(i => i.value);
    let lo = opts.lo !== undefined ? opts.lo : Math.min(...vals);
    let hi = opts.hi !== undefined ? opts.hi : Math.max(...vals);
    if (hi <= lo) hi = lo + 1;
    const yFor = v => padT + plotH - ((Math.min(Math.max(v, lo), hi) - lo) / (hi - lo)) * plotH;
    const slot = plotW / items.length;
    const barW = Math.max(4, Math.min(26, slot * 0.62));
    const grid = [lo, Math.round((lo + hi) / 2), hi].map(v => {
      const y = yFor(v).toFixed(1);
      return `<line x1="${padL}" x2="${W - padR}" y1="${y}" y2="${y}" class="flo-grid"/>` +
        `<text x="${padL - 5}" y="${(yFor(v) + 3).toFixed(1)}" class="flo-axis" text-anchor="end">${v}</text>`;
    }).join("");
    const bars = items.map((it, i) => {
      const cx = padL + i * slot + slot / 2;
      const y = yFor(it.value);
      const h = Math.max(2, H - padB - y);
      const valLabel = slot >= 30
        ? `<text x="${cx.toFixed(1)}" y="${(y - 4).toFixed(1)}" class="flo-chart-val" text-anchor="middle">${it.value}</text>` : "";
      const xLabel = (items.length <= 8 || i === 0 || i === items.length - 1)
        ? `<text x="${cx.toFixed(1)}" y="${H - 4}" class="flo-axis" text-anchor="middle">${esc(it.xlabel || "")}</text>` : "";
      const picked = opts.chart && floBarPick === `${opts.chart}:${i}`;
      const pickAttrs = opts.chart
        ? ` data-action="flo-bar-pick" data-chart="${opts.chart}" data-index="${i}"` : "";
      return `<rect x="${(cx - barW / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="3" class="flo-bar${picked ? " is-picked" : ""}"${pickAttrs}><title>${esc(it.title || `${it.xlabel}: ${it.value}`)}</title></rect>${valLabel}${xLabel}`;
    }).join("");
    const lines = (opts.lines || []).map(l => {
      const y = yFor(Math.min(Math.max(l.value, lo), hi)).toFixed(1);
      return `<line x1="${padL}" x2="${W - padR}" y1="${y}" y2="${y}" class="${l.cls}"/>`;
    }).join("");
    const legend = (opts.lines || []).length
      ? `<p class="flo-legend">${opts.lines.map(l => `<span class="flo-legend-line ${l.cls === "flo-median" ? "is-median" : "is-avg"}"></span>${esc(l.name)}`).join(" · ")}</p>` : "";
    return `<svg viewBox="0 0 ${W} ${H}" class="flo-chart" role="img" aria-label="${esc(opts.aria || "График")}">${grid}${bars}${lines}</svg>${legend}`;
  }

  // Временные ряды по дням — боль, кровотечение, БТ и ЛГ (Графики.md §7).
  // Ось X — реальные календарные даты диапазона статистики: редкие отметки
  // не «растягиваются» на равные промежутки. Пропуски — отсутствие точек
  // и разрыв линии, не ноль. Возвращает { daily, meas, text } — части
  // раскладываются по разным секциям renderFloStats.
  function floStatsDayCharts(s) {
    const daily = s.daily || [];
    const meas = s.measurements || [];
    const none = { daily: "", meas: "", text: "" };
    if (!daily.length && !meas.length) return none;
    const W = 320;
    const from = s.from || daily[0]?.date || meas[0]?.date;
    const to = s.to || from;
    const dates = [...new Set([...daily.map(d => d.date), ...meas.map(m => m.date)])].sort();
    const idx = new Map(dates.map((d, i) => [d, i]));
    // БТ (°F → °C), агрегированная по дням для линии; точка — у каждого замера.
    const byDay = new Map();
    for (const m of meas) {
      if (m.kind !== "bbt" || m.value === null || m.value === undefined) continue;
      const v = m.unit === "F" ? (m.value - 32) * 5 / 9 : m.value;
      const arr = byDay.get(m.date) || [];
      arr.push({ v, m });
      byDay.set(m.date, arr);
    }
    const bbtDays = [...byDay.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map(d => {
        const arr = byDay.get(d);
        const mean = arr.reduce((sum, x) => sum + x.v, 0) / arr.length;
        return { d, mean, first: arr[0], all: arr };
      });
    const lhPts = meas.filter(m => m.kind === "lh" && m.result)
      .map(m => ({ date: m.date, result: m.result, m }));
    // Подписи оси X общие для всех графиков блока: первые числа месяцев
    // внутри диапазона + границы (Графики.md §7 — реальные интервалы).
    const axisDates = floAxisDates(from, to);
    const axisFor = (H, padL) => {
      const X = floDateScale(from, to, W, padL);
      const labels = axisDates.map(d => {
        const anchor = d === from ? "start" : d === to ? "end" : "middle";
        return `<text x="${X(d).toFixed(1)}" y="${H - 3}" class="flo-axis" text-anchor="${anchor}">${esc(`${d.slice(8, 10)}.${d.slice(5, 7)}`)}</text>`;
      }).join("");
      return { X, labels };
    };
    // Точки/столбцы графиков выбирают день — общая info-строка (Новый план §9/§10).
    const dayPick = d => ` data-action="flo-day-pick" data-date="${d}"${floDayPick === d ? ` class="is-picked"` : ""}`;
    // --- Боль: точки по дням с отметкой, шкала 0–10 с подписями. ---
    let dailyHtml = "";
    {
      const H = 84, padL = 24, padR = 8, padT = 8, padB = 16;
      const { X, labels } = axisFor(H, padL);
      const plotH = H - padT - padB;
      const painPts = daily.filter(d => d.pain_score !== null && d.pain_score !== undefined)
        .map(d => ({ x: X(d.date), y: padT + plotH - (d.pain_score / 10) * plotH, date: d.date, label: `${d.date}: боль ${d.pain_score}/10` }));
      dailyHtml += painPts.length
        ? `<p class="flo-line"><b>Боль</b></p>
          <svg viewBox="0 0 ${W} ${H}" class="flo-chart" role="img" aria-label="Боль по дням">
            <line x1="${padL}" x2="${W - padR}" y1="${padT + plotH}" y2="${padT + plotH}" class="flo-grid"/>
            <text x="${padL - 4}" y="${padT + plotH + 3}" class="flo-axis" text-anchor="end">0</text>
            <text x="${padL - 4}" y="${padT + 3}" class="flo-axis" text-anchor="end">10</text>
            ${painPts.map(p => `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.5" class="flo-dot"${dayPick(p.date)}><title>${esc(p.label)}</title></circle>`).join("")}
            ${labels}
          </svg>
          <p class="flo-legend">Боль 0–10: каждая точка — день с отметкой (${painPts.length}). Пропуски не считаются нулём</p>`
        : `<p class="flo-line"><b>Боль</b></p><p class="flo-disclaimer">Боль не отмечали за период.</p>`;
      // --- Кровотечение: столбец на день, высота и цвет — уровень. ---
      const flowDays = daily.filter(d => d.flow);
      if (flowDays.length) {
        const flowBars = flowDays.map(d => {
          const lvl = { spotting: 1, light: 2, medium: 3, heavy: 4 }[d.flow] || 0;
          if (!lvl) return "";
          const bw = Math.max(2, (X(floDateShift(d.date, 1)) - X(d.date)) * 0.7);
          const h = (lvl / 4) * (plotH - 4);
          const label = FLO_FLOWS.find(([c]) => c === d.flow)?.[1] || d.flow;
          return `<rect x="${(X(d.date) - bw / 2).toFixed(1)}" y="${(padT + plotH - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5" class="flo-fs-${d.flow}"${dayPick(d.date)}><title>${esc(`${d.date}: ${label}`)}</title></rect>`;
        }).join("");
        dailyHtml += `
          <p class="flo-line" style="margin-top:8px"><b>Кровотечение</b></p>
          <svg viewBox="0 0 ${W} ${H}" class="flo-chart" role="img" aria-label="Кровотечение по дням">${flowBars}${labels}</svg>
          <p class="flo-legend">Высота и цвет столбца — интенсивность: ${esc(FLO_FLOWS.map(([, l]) => l).join(" / "))}</p>`;
      } else {
        dailyHtml += `<p class="flo-line" style="margin-top:8px"><b>Кровотечение</b></p><p class="flo-disclaimer">Кровотечение не отмечали за период.</p>`;
      }
    }
    // --- Базальная температура: отдельная область со шкалой °C. ---
    let measHtml = "";
    if (bbtDays.length) {
      const H = 104, padL = 30, padR = 8, padT = 8, padB = 16;
      const { X, labels } = axisFor(H, padL);
      const plotH = H - padT - padB;
      const vals = bbtDays.map(p => p.mean);
      // Шкала подбирается под данные с запасом и шагом 0.1 °C.
      let lo = Math.floor((Math.min(...vals, 36.2) - 0.06) * 10) / 10;
      let hi = Math.ceil((Math.max(...vals, 37.6) + 0.06) * 10) / 10;
      if (hi - lo < 0.3) { lo -= 0.1; hi += 0.1; }
      const Y = v => padT + plotH - ((v - lo) / (hi - lo)) * plotH;
      const ticks = [0, 1, 2, 3].map(i => lo + (hi - lo) * i / 3);
      const grid = ticks.map(v => {
        const y = Y(v).toFixed(1);
        return `<line x1="${padL}" x2="${W - padR}" y1="${y}" y2="${y}" class="flo-grid"/>` +
          `<text x="${padL - 4}" y="${(Y(v) + 3).toFixed(1)}" class="flo-axis" text-anchor="end">${v.toFixed(1)}</text>`;
      }).join("");
      // Линия только между соседними днями: пропуск разрывает её.
      const segments = [];
      for (let i = 0; i < bbtDays.length; i++) {
        const run = [bbtDays[i]];
        while (i + 1 < bbtDays.length && floDayDiff(bbtDays[i].d, bbtDays[i + 1].d) === 1) {
          run.push(bbtDays[i + 1]);
          i += 1;
        }
        if (run.length > 1) segments.push(run);
      }
      const line = segments.map(run =>
        `<polyline points="${run.map(p => `${X(p.d).toFixed(1)},${Y(p.mean).toFixed(1)}`).join(" ")}" class="flo-bbt-line"/>`
      ).join("");
      const rangeDays = Math.max(1, floDayDiff(from, to) + 1);
      const gapTicks = rangeDays <= 200
        ? (() => {
            const out = [];
            for (let d = from; d <= to && out.length < 400; d = floDateShift(d, 1)) {
              if (!byDay.has(d)) out.push(`<rect x="${(X(d) - 0.75).toFixed(1)}" y="${(padT + plotH - 3).toFixed(1)}" width="1.5" height="4" class="flo-gap-tick"><title>${esc(d)}: измерений нет</title></rect>`);
            }
            return out.join("");
          })()
        : "";
      measHtml += `<p class="flo-line"><b>Базальная температура</b></p>
        <svg viewBox="0 0 ${W} ${H}" class="flo-chart" role="img" aria-label="Базальная температура по дням, °C">
          ${grid}${line}${gapTicks}
          ${bbtDays.flatMap(p => p.all.map(x => `<circle cx="${X(p.d).toFixed(1)}" cy="${Y(x.v).toFixed(1)}" r="3.5" class="flo-bbt-dot"${dayPick(p.d)}><title>${esc(`${p.d}${x.m.time ? " " + x.m.time : ""}: БТ ${x.m.value}°${x.m.unit || "C"}`)}</title></circle>`)).join("")}
          ${labels}
        </svg>
        <p class="flo-legend">°C по дням (°F приведены к °C; несколько замеров за день усредняются для линии, точка есть у каждого замера). Разрыв линии и серые чёрточки — дни без измерений.</p>`;
    } else {
      measHtml += `<p class="flo-line"><b>Базальная температура</b></p><p class="flo-disclaimer">Измерений БТ за период нет</p>`;
    }
    // --- Тесты ЛГ: отдельная полоса с теми же датами по оси X. ---
    if (lhPts.length) {
      const H = 34, padL = 30, padR = 8, padT = 4, padB = 14;
      const { X, labels } = axisFor(H, padL);
      const laneY = { positive: padT + 6, unclear: padT + 15, negative: padT + 24 };
      measHtml += `<p class="flo-line" style="margin-top:8px"><b>Тесты на ЛГ</b></p>
        <svg viewBox="0 0 ${W} ${H}" class="flo-chart" role="img" aria-label="Тесты на ЛГ по дням">
          ${["positive", "unclear", "negative"].map(r => `<line x1="${padL}" x2="${W - padR}" y1="${laneY[r]}" y2="${laneY[r]}" class="flo-grid"/>`).join("")}
          ${lhPts.map(p => {
            const label = { positive: "положительный", negative: "отрицательный", unclear: "неясно" }[p.result] || p.result;
            return `<circle cx="${X(p.date).toFixed(1)}" cy="${laneY[p.result] ?? laneY.unclear}" r="4" class="${p.result === "positive" ? "flo-lh-pos" : p.result === "unclear" ? "flo-lh-unclear" : "flo-lh-neg"}"${dayPick(p.date)}><title>${esc(`${p.date}${p.m.time ? " " + p.m.time : ""}: ЛГ ${label}`)}</title></circle>`;
          }).join("")}
          ${labels}
        </svg>
        <p class="flo-legend">Маркеры по датам: <span class="flo-lh-pos">●</span> положительный, <span class="flo-lh-unclear">●</span> неясно, <span class="flo-lh-neg">●</span> отрицательный (${lhPts.length}).</p>`;
    }
    // Текстовое представление рядов (§13): точные даты и значения доступны
    // без наведения мыши — на мобильном <title> не читается.
    const lhByDate = new Map();
    for (const p of lhPts) lhByDate.set(p.date, p.result);
    const textRows = dates.map(d => {
      const day = daily.find(x => x.date === d);
      const bits = [];
      if (day?.pain_score !== null && day?.pain_score !== undefined) bits.push(`боль ${day.pain_score}/10`);
      if (day?.flow) bits.push(`кровотечение: ${FLO_FLOWS.find(([c]) => c === day.flow)?.[1] || day.flow}`);
      if (day?.mood) bits.push(`настроение: ${FLO_MOODS.find(([c]) => c === day.mood)?.[1] || day.mood}`);
      if (day?.energy) bits.push(`энергия: ${FLO_ENERGY.find(([c]) => c === day.energy)?.[1] || day.energy}`);
      if (day?.sleep_hours !== null && day?.sleep_hours !== undefined) bits.push(`сон: ${day.sleep_hours} ч`);
      if (day?.sleep_quality) bits.push(`качество сна: ${FLO_SLEEP_QUALITY.find(([c]) => c === day.sleep_quality)?.[1] || day.sleep_quality}`);
      if (day?.stress) bits.push(`стресс: ${FLO_STRESS.find(([c]) => c === day.stress)?.[1] || day.stress}`);
      const dayBbt = byDay.get(d);
      if (dayBbt) bits.push(dayBbt.map(x => `БТ ${x.m.value}°${x.m.unit || "C"}${x.m.time ? ` (${x.m.time})` : ""}`).join("; "));
      if (lhByDate.has(d)) bits.push(`ЛГ: ${{ positive: "положительный", negative: "отрицательный", unclear: "неясно" }[lhByDate.get(d)] || lhByDate.get(d)}`);
      return bits.length
        ? `<tr data-action="flo-day-pick" data-date="${esc(d)}" role="button" tabindex="0" aria-label="Показать записи за ${esc(d)}"><td>${esc(d)}</td><td>${esc(bits.join(" · "))}</td></tr>`
        : "";
    }).join("");
    const textBlock = textRows
      ? `<details class="flo-fold"><summary class="flo-fold-title">Данные по дням (текстом)</summary>
        <div class="flo-report-table-wrap"><table class="flo-report-table"><tbody>${textRows}</tbody></table></div>
        <p class="flo-disclaimer">Дни без строк — дни без отметок; пропуски не приравниваются к нулю.</p>
      </details>`
      : "";
    void idx;
    return { daily: dailyHtml, meas: measHtml, text: textBlock };
  }

  // --- Статистика Фло: карточки, лента цикла, профиль кровотечения ---

  // Компактные карточки основных показателей (Графики.md §2): значение
  // с единицами, количество наблюдений и подпись; без данных — «—».
  function floStatCardsHtml(s) {
    const card = (label, value, unit, sub) => `<div class="flo-stat"><p class="flo-stat-label">${esc(label)}</p><p class="flo-stat-value">${value ?? "—"}${unit && value !== null && value !== undefined ? ` <small>${esc(unit)}</small>` : ""}</p><p class="flo-stat-sub">${esc(sub)}</p></div>`;
    const cov = s.coverage || {};
    const covPct = cov.days_total ? Math.round((cov.diary_days / cov.days_total) * 100) : null;
    return `<div class="flo-stat-grid">${[
      card("Длина цикла — медиана", s.median_cycle_length, "дн.", s.usable_cycles ? `по ${s.usable_cycles} пригодным циклам` : "мало данных"),
      card("Месячные — медиана", s.period_lengths ? s.period_lengths.median : null, "дн.", s.period_lengths ? `по ${s.period_lengths.count} закрытым` : "нет закрытых"),
      card("Диапазон цикла", s.min_cycle_length !== null && s.min_cycle_length !== undefined ? `${s.min_cycle_length}–${s.max_cycle_length}` : null, "дн.", s.spread ? `разброс ${s.spread}` : "вариативности нет"),
      card("Дни с записями", covPct, "%", cov.days_total ? `${cov.diary_days} из ${cov.days_total} дн.` : "нет данных")
    ].join("")}</div>`;
  }

  // Персональные наблюдения (Графики.md §8): только описательные выводы
  // с количеством циклов/дней; при малой базе — пометка «мало данных».
  function floPersonalNotesHtml(s) {
    // Персональные наблюдения — карточками (Новый план §12): короткое
    // утверждение + пояснение с числом наблюдений/знаменателем.
    const cards = [];
    if (s.period_lengths?.median !== null && s.period_lengths?.median !== undefined) {
      cards.push({
        main: `Месячные обычно длятся ${s.period_lengths.median} дн.`,
        meta: `${s.period_lengths.count} закрытых периодов${s.period_lengths.min !== s.period_lengths.max ? ` · диапазон ${s.period_lengths.min}–${s.period_lengths.max} дн.` : ""}`
      });
    }
    if (s.median_cycle_length !== null && s.median_cycle_length !== undefined) {
      cards.push({
        main: `Цикл обычно длится ${s.median_cycle_length} дн.`,
        meta: `медиана по ${s.usable_cycles} пригодным циклам${s.usable_cycles < 3 ? " · мало данных" : ""}`
      });
    }
    const dp = (s.day_patterns || [])[0];
    if (dp) {
      const name = FLO_SYMPTOMS.find(([c]) => c === dp.code)?.[1] || dp.code;
      cards.push({
        main: `«${name}» повторяется около ${dp.day_offset}-го дня цикла`,
        meta: `в ${dp.cycles_with_symptom} из ${dp.cycles_with_data} циклов с записями${dp.confidence === "low" ? " · мало данных" : ""}`
      });
    }
    const pp = (s.pms_patterns || [])[0];
    if (pp) {
      const name = FLO_SYMPTOMS.find(([c]) => c === pp.code)?.[1] || pp.code;
      cards.push({
        main: `«${name}» чаще отмечается за ${pp.avg_lead_days} дн. до месячных`,
        meta: `в ${pp.cycles_with_symptom} из ${pp.cycles_with_data} циклов с записями`
      });
    }
    // Настроение: агрегация по всем фазам с общим знаменателем.
    let moodDen = 0;
    const moodCounts = {};
    for (const b of Object.values(s.phases || {})) {
      moodDen += b.mood_days || 0;
      for (const [c, n] of Object.entries(b.moods || {})) moodCounts[c] = (moodCounts[c] || 0) + n;
    }
    if (moodDen) {
      const [topCode, topN] = Object.entries(moodCounts).sort((a, b) => b[1] - a[1])[0];
      const name = FLO_MOODS.find(([c]) => c === topCode)?.[1] || topCode;
      cards.push({
        main: `Чаще всего настроение — «${name}»`,
        meta: `${topN} из ${moodDen} дн. с отметкой`
      });
    }
    // Изменение: средняя длина последних трёх циклов против прежних.
    const lens = (s.cycles || []).filter(c => !c.estimated).map(c => c.length);
    if (lens.length >= 4) {
      const avg = a => Math.round(a.reduce((x, y) => x + y, 0) / a.length);
      const last = avg(lens.slice(-3)), prev = avg(lens.slice(0, -3));
      if (Math.abs(last - prev) >= 3) {
        cards.push({
          main: `Последние циклы в среднем ${last} дн.`,
          meta: `на ${Math.abs(last - prev)} дн. ${last > prev ? "длиннее" : "короче"} прежних (${prev} дн., по ${lens.length} циклам)`
        });
      }
    }
    return cards.length
      ? `<div class="flo-obs-cards">${cards.map(c => `<div class="flo-obs-card"><p class="flo-obs-main">${esc(c.main)}</p><p class="flo-obs-meta">${esc(c.meta)}</p></div>`).join("")}</div>`
      : `<p class="flo-disclaimer">Персональных наблюдений пока нет — они появятся по мере записей.</p>`;
  }

  // Info-строка выбранного столбца графика (Новый план §11).
  function floBarPickInfo(chart, items) {
    if (!floBarPick || !floBarPick.startsWith(`${chart}:`)) return "";
    const it = items[Number(floBarPick.split(":")[1])];
    return it ? `<p class="flo-line flo-pick-info"><b>${esc(it.xlabel)}</b> — ${esc(it.title)}</p>` : "";
  }

  // Факты выбранного дня для графиков «по дням» (Новый план §9/§10):
  // дневник + все измерения этого дня, без домысливания.
  function floDayFactsHtml(s, date) {
    if (!date) return "";
    const bits = [];
    const day = (s.daily || []).find(d => d.date === date);
    if (day) {
      if (day.flow) bits.push(`кровотечение: ${FLO_FLOWS.find(([c]) => c === day.flow)?.[1] || day.flow}`);
      if (day.pain_score !== null && day.pain_score !== undefined) bits.push(`боль ${day.pain_score}/10`);
      if (day.mood) bits.push(`настроение: ${FLO_MOODS.find(([c]) => c === day.mood)?.[1] || day.mood}`);
      if (day.energy) bits.push(`энергия: ${FLO_ENERGY.find(([c]) => c === day.energy)?.[1] || day.energy}`);
      if (day.sleep_hours !== null && day.sleep_hours !== undefined) bits.push(`сон: ${day.sleep_hours} ч`);
      if (day.sleep_quality) bits.push(`качество сна: ${FLO_SLEEP_QUALITY.find(([c]) => c === day.sleep_quality)?.[1] || day.sleep_quality}`);
      if (day.stress) bits.push(`стресс: ${FLO_STRESS.find(([c]) => c === day.stress)?.[1] || day.stress}`);
    }
    const meas = (s.measurements || []).filter(m => m.date === date);
    for (const m of meas) {
      bits.push(m.kind === "bbt"
        ? `БТ ${m.value}°${m.unit === "F" ? "F" : "C"}${m.time ? ` (${m.time})` : ""}`
        : `ЛГ: ${FLO_LH_RESULTS.find(([c]) => c === m.result)?.[1] || m.result || "—"}${m.time ? ` (${m.time})` : ""}`);
    }
    return bits.length
      ? `<p class="flo-line flo-pick-info"><b>${esc(formatDay(date))}</b> — ${esc(bits.join(" · "))}</p>`
      : `<p class="flo-line flo-pick-info"><b>${esc(formatDay(date))}</b> — записей за день нет.</p>`;
  }

  // График динамики самочувствия по дням (Новый план §8): переключатель
  // настроение/энергия/сон/стресс. Только фактические отметки; категории —
  // без выдуманных шкал и рейтингов.
  function floMetricDayHtml(s) {
    const daily = s.daily || [];
    const has = k => daily.some(d => d[k] !== null && d[k] !== undefined && d[k] !== "");
    const kinds = [
      ["mood", "Настроение", has("mood")],
      ["energy", "Энергия", has("energy")],
      ["sleep", "Сон", has("sleep_hours") || has("sleep_quality")],
      ["stress", "Стресс", has("stress")]
    ].filter(k => k[2]);
    if (!kinds.length) return "";
    const view = kinds.some(k => k[0] === floMetricView) ? floMetricView : kinds[0][0];
    const chips = `<div class="flo-chips" style="margin:6px 0">${kinds.map(([code, label]) =>
      `<button type="button" class="flo-chip${view === code ? " is-on" : ""}" data-action="flo-metric-view" data-value="${code}">${label}</button>`).join("")}</div>`;
    const W = 320;
    const from = s.from || daily[0]?.date, to = s.to || from;
    const padL = 26;
    const axisDates = floAxisDates(from, to);
    const axisFor = (H, pl = padL) => {
      const X = floDateScale(from, to, W, pl);
      const labels = axisDates.map(d => `<text x="${X(d).toFixed(1)}" y="${H - 3}" class="flo-axis" text-anchor="${d === from ? "start" : d === to ? "end" : "middle"}">${esc(`${d.slice(8, 10)}.${d.slice(5, 7)}`)}</text>`).join("");
      return { X, labels };
    };
    const dayPick = d => ` data-action="flo-day-pick" data-date="${d}"${floDayPick === d ? ` class="is-picked"` : ""}`;
    // --- Настроение: категории по дорожкам, без числовой шкалы. ---
    if (view === "mood") {
      const H = 96, padT = 8, padB = 16, laneH = 11;
      const { X, labels } = axisFor(H);
      const lanes = FLO_MOODS.map(([code, label], i) => ({ code, label, y: padT + i * laneH + laneH / 2 }));
      const grid = lanes.map(l => `<line x1="${padL}" x2="${W - 8}" y1="${l.y.toFixed(1)}" y2="${l.y.toFixed(1)}" class="flo-grid"/>`).join("");
      const pts = daily.filter(d => d.mood).map(d => {
        const lane = lanes.find(l => l.code === d.mood);
        if (!lane) return "";
        const idx = FLO_MOODS.findIndex(([c]) => c === d.mood);
        return `<circle cx="${X(d.date).toFixed(1)}" cy="${lane.y.toFixed(1)}" r="4" class="flo-md-${idx}"${dayPick(d.date)}><title>${esc(`${d.date}: ${lane.label}`)}</title></circle>`;
      }).join("");
      const legend = `<p class="flo-legend">${lanes.map((l, i) => `<span class="flo-legend-item"><i class="flo-md-dot flo-md-${i}"></i>${esc(l.label)}</span>`).join(" · ")}</p>`;
      const count = daily.filter(d => d.mood).length;
      return chips + `<p class="flo-line"><b>Настроение по дням</b> — ${count} дн. с отметкой</p>
        <svg viewBox="0 0 ${W} ${H}" class="flo-chart" role="img" aria-label="Настроение по дням">${grid}${pts}${labels}</svg>${legend}`;
    }
    // --- Энергия / стресс: упорядоченные уровни — высота столбца. ---
    if (view === "energy" || view === "stress") {
      const conf = view === "energy"
        ? { levels: FLO_ENERGY, cls: i => `flo-en-${i + 1}`, H: 84 }
        : { levels: FLO_STRESS, cls: i => `flo-st-${i + 1}`, H: 84 };
      const { X, labels } = axisFor(conf.H);
      const H = conf.H, padT = 8, padB = 16, plotH = H - padT - padB;
      const lvl = new Map(conf.levels.map(([c], i) => [c, i + 1]));
      const bars = daily.filter(d => d[view]).map(d => {
        const l = lvl.get(d[view]);
        if (!l) return "";
        const h = (l / conf.levels.length) * plotH;
        const label = conf.levels.find(([c]) => c === d[view])?.[1] || d[view];
        return `<rect x="${(X(d.date) - 3).toFixed(1)}" y="${(padT + plotH - h).toFixed(1)}" width="6" height="${h.toFixed(1)}" rx="1.5" class="${conf.cls(l - 1)}"${dayPick(d.date)}><title>${esc(`${d.date}: ${label}`)}</title></rect>`;
      }).join("");
      const legend = `<p class="flo-legend">${conf.levels.map(([c, l], i) => `<span class="flo-legend-item"><i class="flo-lev-swatch ${conf.cls(i)}"></i>${esc(l)}</span>`).join(" · ")}</p>`;
      const count = daily.filter(d => d[view]).length;
      const title = view === "energy" ? "Энергия по дням" : "Стресс по дням";
      return chips + `<p class="flo-line"><b>${title}</b> — ${count} дн. с отметкой</p>
        <svg viewBox="0 0 ${W} ${H}" class="flo-chart" role="img" aria-label="${title}">${bars}${labels}</svg>${legend}`;
    }
    // --- Сон: часы линией/точками + качество отдельной полосой. ---
    {
      const parts = [];
      const hoursDays = daily.filter(d => d.sleep_hours !== null && d.sleep_hours !== undefined);
      if (hoursDays.length) {
        const H = 84, padT = 8, padB = 16, plotH = H - padT - padB;
        const { X, labels } = axisFor(H);
        const vals = hoursDays.map(d => Number(d.sleep_hours));
        const lo = Math.max(0, Math.floor(Math.min(...vals) - 0.5)), hi = Math.min(14, Math.ceil(Math.max(...vals) + 0.5));
        const Y = v => padT + plotH - ((v - lo) / (hi - lo || 1)) * plotH;
        const ticks = [0, 1, 2, 3].map(i => lo + (hi - lo) * i / 3);
        const grid = ticks.map(v => `<line x1="${padL}" x2="${W - 8}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" class="flo-grid"/><text x="${padL - 4}" y="${(Y(v) + 3).toFixed(1)}" class="flo-axis" text-anchor="end">${v.toFixed(1)}</text>`).join("");
        // Линия только между соседними днями.
        const pts = hoursDays.map(d => ({ x: X(d.date), y: Y(Number(d.sleep_hours)), d }));
        const segs = [];
        for (let i = 0; i < pts.length; i++) {
          const run = [pts[i]];
          while (i + 1 < pts.length && floDayDiff(pts[i].d.date, pts[i + 1].d.date) === 1) { run.push(pts[i + 1]); i += 1; }
          if (run.length > 1) segs.push(`<polyline points="${run.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}" class="flo-sleep-line"/>`);
        }
        parts.push(`<p class="flo-line" style="margin-top:6px"><b>Длительность сна</b> — ${hoursDays.length} дн. с отметкой, часы</p>
          <svg viewBox="0 0 ${W} ${H}" class="flo-chart" role="img" aria-label="Длительность сна по дням">${grid}${segs.join("")}${pts.map(p => `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.5" class="flo-sleep-dot"${dayPick(p.d.date)}><title>${esc(`${p.d.date}: ${p.d.sleep_hours} ч`)}</title></circle>`).join("")}${labels}</svg>`);
      }
      const qDays = daily.filter(d => d.sleep_quality);
      if (qDays.length) {
        const H = 52, padT = 6, laneH = 12;
        const { X, labels } = axisFor(H);
        const lanes = FLO_SLEEP_QUALITY.map(([code, label], i) => ({ code, label, y: padT + i * laneH + laneH / 2 }));
        const grid = lanes.map(l => `<line x1="${padL}" x2="${W - 8}" y1="${l.y.toFixed(1)}" y2="${l.y.toFixed(1)}" class="flo-grid"/>`).join("");
        const pts = qDays.map(d => {
          const lane = lanes.find(l => l.code === d.sleep_quality);
          return lane ? `<circle cx="${X(d.date).toFixed(1)}" cy="${lane.y.toFixed(1)}" r="4" class="flo-sq-${FLO_SLEEP_QUALITY.findIndex(([c]) => c === d.sleep_quality)}"${dayPick(d.date)}><title>${esc(`${d.date}: ${lane.label}`)}</title></circle>` : "";
        }).join("");
        const legend = `<p class="flo-legend">${lanes.map((l, i) => `<span class="flo-legend-item"><i class="flo-md-dot flo-sq-${i}"></i>${esc(l.label)}</span>`).join(" · ")}</p>`;
        parts.push(`<p class="flo-line" style="margin-top:6px"><b>Качество сна</b> — ${qDays.length} дн. с отметкой</p>
          <svg viewBox="0 0 ${W} ${H}" class="flo-chart" role="img" aria-label="Качество сна по дням">${grid}${pts}${labels}</svg>${legend}`);
      }
      return chips + parts.join("");
    }
  }

  // Лента текущего цикла (Графики.md §6 + Новый план §4): горизонтальная
  // прокрутка, фиксированная ширина дня, выбор дня нажатием. Фактические
  // месячные сплошным цветом, «сегодня», расчётные фазы, фертильное окно
  // и прогноз — визуально отличимы. Прогноз не проецируется в обычный
  // календарь.
  function floCycleStripHtml() {
    const f = floState?.forecast || {};
    const periods = floState?.periods || [];
    const starts = periods.map(p => p.start_date).filter(Boolean).sort();
    const anchor = starts[starts.length - 1] || f.last_period_start || null;
    const today = floState?.today || "";
    if (!anchor || !today) return "";
    const fh = f.data_stale ? {} : f;
    const ovTrusted = fh.quality !== undefined && fh.quality !== "insufficient";
    let end = floDateShift(anchor, 44);
    if (!fh.empty && fh.next_period_end && fh.next_period_end > end) end = fh.next_period_end;
    if (today > end) end = today;
    if (floDayDiff(anchor, end) > 60) end = floDateShift(anchor, 60);
    // Границы фаз: конец последнего фактического периода, фертильное окно
    // и овуляция — только при достаточном качестве прогноза.
    const anchorPeriod = periods.find(p => p.start_date === anchor);
    const periodEnd = anchorPeriod
      ? (anchorPeriod.end_date || (anchorPeriod.end_unknown ? anchorPeriod.start_date : today))
      : floDateShift(anchor, 4);
    const fertS = ovTrusted && !fh.empty ? fh.fertile_start : null;
    const fertE = ovTrusted && !fh.empty ? fh.fertile_end : null;
    const ovu = ovTrusted && !fh.empty ? fh.ovulation_date : null;
    const lutealFrom = ovu ? floDateShift(ovu, 1) : (fertE ? floDateShift(fertE, 1) : null);
    const follicularTo = fertS ? floDateShift(fertS, -1)
      : (ovu ? floDateShift(ovu, -1) : floDateShift(anchor, Math.round((fh.avg_cycle_length || 28) / 2)));
    const nextS = !fh.empty ? fh.next_period_start : null;
    const nextE = !fh.empty ? fh.next_period_end : null;
    const PHASE_TEXT = {
      "is-period": "фактические месячные",
      "is-predicted": "прогноз месячных",
      "is-fertile": "фертильное окно",
      "is-ovulation": "овуляция",
      "is-follicular": "фолликулярная фаза (расчёт)",
      "is-luteal": "лютеиновая фаза (расчёт)"
    };
    const infoByDate = new Map();
    const cells = [];
    const labels = [];
    const total = Math.max(1, floDayDiff(anchor, end) + 1);
    for (let d = anchor; d <= end; d = floDateShift(d, 1)) {
      const cls = [];
      if (floInPeriod(d)) {
        cls.push("is-period");
      } else {
        if (nextS && d >= nextS && d <= nextE) cls.push("is-predicted");
        if (fertS && d >= fertS && d <= fertE) cls.push("is-fertile");
        if (ovu && d === ovu) cls.push("is-ovulation");
        if (!cls.length && d > periodEnd) {
          if (d <= follicularTo) cls.push("is-follicular");
          else if (lutealFrom ? d >= lutealFrom : true) {
            if (!nextS || d < nextS) cls.push("is-luteal");
          }
        }
      }
      if (d === today) cls.push("is-today");
      const picked = floStripPick === d;
      const phaseKey = cls.find(c => PHASE_TEXT[c]);
      const statusText = [phaseKey ? PHASE_TEXT[phaseKey] : "день цикла", d === today ? "сегодня" : ""].filter(Boolean).join(", ");
      infoByDate.set(d, statusText);
      cells.push(`<button type="button" class="flo-strip-day${cls.length ? " " + cls.join(" ") : ""}${picked ? " is-picked" : ""}" data-action="flo-strip-day" data-date="${d}" aria-pressed="${picked}" aria-label="${esc(`${d}: ${statusText}`)}"></button>`);
      if (d === anchor || d === today || d === end || (nextS && d === nextS)) {
        const text = d === today ? "сегодня" : d === nextS ? "прогноз" : `${d.slice(8, 10)}.${d.slice(5, 7)}`;
        labels.push({ d, text });
      }
    }
    const labelHtml = labels.map(l =>
      `<span class="flo-strip-lbl" style="left:${(floDayDiff(anchor, l.d) / total * 100).toFixed(1)}%">${esc(l.text)}</span>`).join("");
    const legend = [
      ["is-period", "фактические месячные"],
      ["is-fertile", "фертильное окно"],
      ["is-ovulation", "овуляция"],
      ["is-predicted", "прогноз месячных"],
      ["is-follicular", "фолликулярная/лютеиновая — расчёт"],
      ["is-today", "сегодня"]
    ].map(([cls, name]) => `<span class="flo-legend-item"><i class="flo-strip-day flo-strip-swatch ${cls}"></i>${name}</span>`).join("");
    const pickInfo = floStripPick && infoByDate.has(floStripPick)
      ? `<p class="flo-line flo-pick-info"><b>${esc(formatDay(floStripPick))}</b> — день ${floDayDiff(anchor, floStripPick) + 1} цикла · ${esc(infoByDate.get(floStripPick))}</p>`
      : "";
    // Ширина внутренней ленты фиксирована шагом дня: подписи прокручиваются
    // вместе с сегментами и не отрываются от своих дат (Новый план §4).
    const innerW = total * 16 - 2;
    return `<div class="flo-strip-wrap">
      <div class="flo-strip-scroll"><div class="flo-strip-inner" style="width:${innerW}px">
        <div class="flo-strip">${cells.join("")}</div>
        <div class="flo-strip-labels">${labelHtml}</div>
      </div></div>
      ${pickInfo}
      <p class="flo-legend flo-strip-legend">${legend}</p>
    </div>`;
  }

  // График интенсивности кровотечения по дням месячных (Графики.md §5):
  // составные полосы по уровням, число периодов и текстовая расшифровка.
  function floFlowProfileHtml(fp) {
    if (!fp || !fp.days?.length) {
      return `<p class="flo-disclaimer">Пока недостаточно периодов с отметками интенсивности — профиль появится от двух месячных.</p>`;
    }
    const rows = fp.days.map(d => {
      const total = d.total || 1;
      const pct = n => `${Math.round((n || 0) / total * 100)}%`;
      const seg = (n, cls) => n ? `<i class="flo-fl-${cls}" style="width:${(n / total * 100).toFixed(1)}%"></i>` : "";
      const counts = FLO_FLOWS.map(([c, l]) => `${l} ${d[c] || 0} (${pct(d[c])})`).join(" · ");
      const domLabel = FLO_FLOWS.find(([c]) => c === d.dominant)?.[1] || d.dominant;
      return `<details class="flo-fl-item">
        <summary class="flo-fl-row"><span class="flo-fl-day">день ${d.day}</span>
          <div class="flo-fl-bar">${seg(d.spotting, "spotting")}${seg(d.light, "light")}${seg(d.medium, "medium")}${seg(d.heavy, "heavy")}</div>
          <span class="flo-fl-n">${d.total} · ${esc(domLabel)}</span></summary>
        <div class="flo-fl-detail"><p class="flo-line">Доля уровней за все периоды: ${esc(counts)} — всего ${d.total} отметок.</p></div>
      </details>`;
    }).join("");
    const legend = `<p class="flo-legend">${FLO_FLOWS.map(([c, l]) => `<span class="flo-legend-item"><i class="flo-fl-swatch flo-fl-${c}"></i>${l}</span>`).join(" · ")} · % — доля отметок уровня по всем периодам</p>`;
    const text = `<p class="flo-line">По дням: ${fp.days.map(d => `день ${d.day} — ${FLO_FLOWS.find(([c]) => c === d.dominant)?.[1] || d.dominant}`).join(", ")}.</p>`;
    return `${rows}${legend}${text}
      <p class="flo-disclaimer">По ${fp.periods} периодам с отметками; в среднем кровотечение отмечалось ${fp.typical_days} дн. Доля считается от числа отметок, а не от числа дней — пропуск записи не считается «нет кровотечения», «мажь» не приравнивается к началу месячных и не измеряет объём крови.</p>`;
  }

  function renderFloStats() {
    if (floStats === undefined) {
      if (!floStatsBusy) loadFloStats();
      return `<section class="card"><p class="eyebrow">Статистика</p><p>Считаем…</p></section>`;
    }
    if (floStats.failed) return "";
    const s = floStats;
    // Нормализация: статистика показывается при любой категории данных —
    // только измерения БТ/ЛГ, только периоды, только препараты и т.д.
    // (Новый план графиков §3). Скрываем экран лишь когда данных нет вообще.
    s.cycles = s.cycles || [];
    s.phases = s.phases || {};
    s.daily = s.daily || [];
    s.measurements = s.measurements || [];
    s.meds = s.meds || [];
    const hasAnyData = s.cycles.length || s.logged_days || s.current_cycle
      || s.daily.length || s.measurements.length || s.meds.length
      || (floState?.periods || []).length
      || s.period_lengths || (s.pms_patterns || []).length || (s.day_patterns || []).length
      || s.flow_profile || Object.keys(s.phases).length;
    if (!hasAnyData) {
      return `<section class="card"><p class="eyebrow">Статистика</p><p>Пока мало данных: добавьте месячные или записи дня — графики и показатели появятся по мере наблюдений.</p></section>`;
    }
    const hasCycleStats = s.cycles.length > 0 || !!s.current_cycle;
    // Подпись фактического диапазона (переработка 10.3): статистика всегда
    // помечена теми датами, по которым она посчитана.
    const rangeLabel = `с ${esc(formatDay(s.from || ""))} по ${esc(formatDay(s.to || ""))}`;
    // Этап 5/P1 + 10.4: среднее и медиана подписаны разными словами, у
    // каждого расчёта указано количество циклов — под одинаковыми подписями
    // разные методы не скрываются.
    const statBits = [];
    if (s.cycles.length) statBits.push(`средняя длина завершённых циклов ${s.avg_cycle_length} дн. (${s.cycles.length})`);
    if (s.median_cycle_length !== null && s.median_cycle_length !== undefined) statBits.push(`медиана ${s.median_cycle_length} дн. (последние пригодные циклы: ${s.usable_cycles})`);
    if (s.min_cycle_length !== null && s.max_cycle_length !== null) statBits.push(`от ${s.min_cycle_length} до ${s.max_cycle_length} дн.`);
    if (s.spread) statBits.push(`разброс ${s.spread} дн.`);
    if (s.period_lengths) statBits.push(`Месячные в среднем ${s.period_lengths.avg} дн. (медиана ${s.period_lengths.median ?? s.period_lengths.avg}; от ${s.period_lengths.min} до ${s.period_lengths.max}, ${s.period_lengths.count} закрытых)`);
    const statLine = statBits.length ? `<p class="flo-line flo-stat-line">${statBits.map(esc).join(" · ")}</p>` : "";
    const unusual = (s.unusual_intervals || []).length
      ? `<p class="flo-disclaimer">Необычные интервалы (вне 15–60 дн.) сохранены в истории, но не участвуют в среднем: ${s.unusual_intervals.map(iv => `${iv.start} — ${iv.length} дн.`).join(", ")}.</p>`
      : "";
    // Длинные периоды не отбрасываются молча (переработка 7).
    const longPeriods = (s.long_periods || []).length
      ? `<p class="flo-disclaimer">Необычно длинные месячные (больше 14 дней) сохранены как есть, но не участвуют в средней длительности: ${s.long_periods.map(p => `${formatDay(p.start)} — ${p.length} дн.`).join(", ")}. Если это повторяется, обсудите с врачом.</p>`
      : "";
    // Охват дневника (переработка 10.1): сколько календарных дней периода
    // заполнено хотя бы одной записью.
    const coverage = s.coverage && s.coverage.days_total
      ? `<div class="flo-coverage">
          <p class="flo-line">Дни с записями: ${s.coverage.diary_days} из ${s.coverage.days_total} дней выбранного периода — доля календарных дней, в которые добавлена хотя бы одна запись${s.logged_days ? ` (в фазах учтено дней с записями: ${s.logged_days})` : ""}.</p>
          <div class="flo-meter"><i style="width:${Math.round((s.coverage.diary_days / s.coverage.days_total) * 100)}%"></i></div>
        </div>`
      : "";
    // Доля показывается как «N из D дней» с числителем и знаменателем
    // (переработка 10.1): у каждого показателя свой знаменатель — дни, где
    // он вообще отмечался.
    const frac = (n, d) => d > 0 ? `${n} из ${d} дн. · ${Math.round((n / d) * 100)}%` : "нет отметок";
    // Строки метрик по фазам, сгруппированные по показателям (Графики.md §4):
    // симптомы / настроение / энергия / боль / сон / стресс — у каждой
    // группы подписан знаменатель.
    const metricRows = (entries, den, lookup, limit = 5, emptyText = "нет отметок") => {
      const top = Object.entries(entries || {}).sort((a, b) => b[1] - a[1]).slice(0, limit);
      if (!top.length) return `<p class="flo-disclaimer">${esc(emptyText)}</p>`;
      return top.map(([code, n]) => {
        const pct = den > 0 ? Math.round((n / den) * 100) : 0;
        const name = lookup ? (lookup.find(([c]) => c === code)?.[1] || code) : code;
        return `<div class="flo-bar-row"><span class="flo-bar-name">${esc(name)}</span><div class="flo-meter"><i style="width:${pct}%"></i></div><span class="flo-bar-val">${esc(frac(n, den))}</span></div>`;
      }).join("");
    };
    const metricGroup = (title, html) => `<div class="flo-metric-group"><p class="flo-metric-title">${esc(title)}</p>${html}</div>`;
    const order = [["menstruation", "Менструация"], ["follicular", "Фолликулярная"], ["fertile", "Фертильное окно"], ["ovulation", "Овуляция"], ["luteal", "Лютеиновая"]];
    const rows = order.filter(([key]) => s.phases[key]).map(([key, label]) => {
      const bucket = s.phases[key];
      const groups = [];
      if (bucket.symptom_days) {
        const emptyText = bucket.clear_days ? `симптомов не отмечали — ${bucket.clear_days} дн. «без симптомов»` : "нет отметок";
        groups.push(metricGroup(`Симптомы · знаменатель: ${bucket.symptom_days} дн. с заполненным дневником${bucket.clear_days ? `, из них «симптомов не было»: ${bucket.clear_days}` : ""}`, metricRows(bucket.symptoms, bucket.symptom_days, FLO_SYMPTOMS, 5, emptyText)));
      }
      if (bucket.mood_days) groups.push(metricGroup(`Настроение · знаменатель: ${bucket.mood_days} дн. с отметкой`, metricRows(bucket.moods, bucket.mood_days, FLO_MOODS, 3)));
      if (bucket.energy_days) groups.push(metricGroup(`Энергия · знаменатель: ${bucket.energy_days} дн. с отметкой`, metricRows(bucket.energy, bucket.energy_days, FLO_ENERGY, 4)));
      if (bucket.pain_count) {
        const pct = Math.round(((bucket.avg_pain ?? 0) / 10) * 100);
        groups.push(metricGroup(`Боль · знаменатель: ${bucket.pain_count} ${bucket.pain_count === 1 ? "отметка" : "отметок"}`, `<div class="flo-bar-row"><span class="flo-bar-name">в среднем</span><div class="flo-meter"><i style="width:${pct}%"></i></div><span class="flo-bar-val">${bucket.avg_pain}/10</span></div>`));
      }
      if (bucket.sleep_days) groups.push(metricGroup(`Сон · знаменатель: ${bucket.sleep_days} дн. с отметкой`, metricRows(bucket.sleep, bucket.sleep_days, FLO_SLEEP_QUALITY, 3)));
      if (bucket.stress_days) groups.push(metricGroup(`Стресс · знаменатель: ${bucket.stress_days} дн. с отметкой`, metricRows(bucket.stress, bucket.stress_days, FLO_STRESS, 3)));
      return `<div class="flo-phase"><p class="flo-line"><b>${label}</b> · дней с записями: ${bucket.days}</p>${groups.join("") || `<p class="flo-disclaimer">По этой фазе отметок нет.</p>`}</div>`;
    }).join("");
    // График длины цикла: значения на столбцах, сетка в днях, линии
    // среднего и медианы (Графики.md §3).
    let cycleChart = `<p class="flo-disclaimer">Нужно минимум два старта месячных за период</p>`;
    if (s.cycles.length) {
      const lens = s.cycles.map(c => c.length);
      const lo = Math.min(20, ...lens);
      const hi = Math.max(45, ...lens);
      const lines = [{ value: s.avg_cycle_length, cls: "flo-avg", name: `среднее ${s.avg_cycle_length} дн.` }];
      if (s.median_cycle_length !== null && s.median_cycle_length !== undefined) {
        lines.push({ value: s.median_cycle_length, cls: "flo-median", name: `медиана ${s.median_cycle_length} дн.` });
      }
      cycleChart = floBarsChart(s.cycles.map(c => ({
        xlabel: `${c.start.slice(8, 10)}.${c.start.slice(5, 7)}`,
        value: c.length,
        title: `${formatDay(c.start)}: ${c.length} дн.`
      })), { lo, hi, lines, chart: "cycle", aria: "Длина циклов по периодам, дней" }) +
        `<p class="flo-legend">Столбцы — длина каждого цикла в днях; линии — среднее и медиана по завершённым циклам.</p>` +
        floBarPickInfo("cycle", s.cycles.map(c => ({ xlabel: `${c.start.slice(8, 10)}.${c.start.slice(5, 7)}`, title: `${formatDay(c.start)}: ${c.length} дн.` }))) +
        `<details class="flo-fold"><summary class="flo-fold-title">Данные по циклам (текстом)</summary>
          <div class="flo-report-table-wrap"><table class="flo-report-table"><thead><tr><th>Начало</th><th>Длина</th></tr></thead><tbody>${s.cycles.map(c => `<tr><td>${esc(formatDay(c.start))}</td><td>${c.length} дн.</td></tr>`).join("")}</tbody></table></div>
        </details>`;
    }
    // График продолжительности месячных — отдельная шкала, не смешивается
    // с длиной цикла (Графики.md §3). Длины — по фактическим закрытым
    // периодам из floState, в пределах диапазона статистики.
    let periodChart = "";
    const periodLens = (floState?.periods || [])
      .filter(p => p.end_date && p.start_date >= (s.from || "") && p.start_date <= (s.to || ""))
      .map(p => ({ start: p.start_date, len: floDayDiff(p.start_date, p.end_date) + 1 }))
      .filter(p => p.len >= 1 && p.len <= 21)
      .sort((a, b) => (a.start < b.start ? -1 : 1));
    if (periodLens.length) {
      const pl = periodLens.map(p => p.len);
      const plo = Math.max(1, Math.min(...pl) - 1);
      const phi = Math.min(21, Math.max(...pl) + 1);
      const plines = [{ value: s.period_lengths?.avg ?? Math.round(pl.reduce((a, b) => a + b, 0) / pl.length), cls: "flo-avg", name: `среднее ${s.period_lengths?.avg ?? "—"} дн.` }];
      if (s.period_lengths?.median !== null && s.period_lengths?.median !== undefined) {
        plines.push({ value: s.period_lengths.median, cls: "flo-median", name: `медиана ${s.period_lengths.median} дн.` });
      }
      periodChart = floBarsChart(periodLens.map(p => ({
        xlabel: `${p.start.slice(8, 10)}.${p.start.slice(5, 7)}`,
        value: p.len,
        title: `${formatDay(p.start)}: ${p.len} дн.`
      })), { lo: plo, hi: phi, lines: plines, chart: "period", aria: "Длительность месячных по периодам, дней" }) +
        `<p class="flo-legend">Столбцы — длительность каждого закрытого периода в днях; линии — среднее и медиана.</p>` +
        floBarPickInfo("period", periodLens.map(p => ({ xlabel: `${p.start.slice(8, 10)}.${p.start.slice(5, 7)}`, title: `${formatDay(p.start)}: ${p.len} дн.` }))) +
        // Подробная таблица тех же данных (Новый план §6): начало, конец,
        // фактическая длительность; «идут» и «неизвестно» не подменяются
        // расчётными значениями. Строка ведёт к записям дня начала.
        (() => {
          const rows = (floState?.periods || [])
            .filter(p => p.start_date >= (s.from || "") && p.start_date <= (s.to || ""))
            .sort((a, b) => (a.start_date < b.start_date ? -1 : 1))
            .map((p, i) => {
              const closed = !!p.end_date;
              const unknown = !closed && !!p.end_unknown;
              const open = !closed && !unknown;
              const endTxt = closed ? esc(formatDay(p.end_date)) : unknown ? "неизвестно" : "идут";
              const lenTxt = closed ? `${floDayDiff(p.start_date, p.end_date) + 1} дн.`
                : unknown ? "—"
                : `${floDayDiff(p.start_date, floState.today) + 1} дн. на сегодня`;
              return `<tr data-action="flo-goto-period" data-date="${esc(p.start_date)}" role="button" tabindex="0" aria-label="Открыть записи периода с ${esc(p.start_date)}">
                <td>${i + 1}</td><td>${esc(formatDay(p.start_date))}</td><td>${endTxt}</td><td>${lenTxt}</td></tr>`;
            }).join("");
          return rows ? `<details class="flo-fold"><summary class="flo-fold-title">Периоды текстом</summary>
            <div class="flo-report-table-wrap"><table class="flo-report-table"><thead><tr><th>№</th><th>Начало</th><th>Конец</th><th>Длительность</th></tr></thead><tbody>${rows}</tbody></table></div>
            <p class="flo-disclaimer">Строка открывает записи дня начала периода. «Идут» — период не закрыт; «неизвестно» — конец не помнится, дата не подставляется.</p></details>` : "";
        })();
    } else {
      periodChart = `<p class="flo-disclaimer">Нет закрытых периодов в выбранном диапазоне.</p>`;
    }
    // Расширенная аналитика (переработка 10.5): описательные блоки по
    // фактическим записям, без причинно-следственных утверждений. Блоки
    // разнесены по секциям: симптомы/образ жизни — к «Самочувствию»,
    // репродуктивные — к измерениям, остальное — в подробную аналитику.
    const ins = s.insights || {};
    const bleedingBlock = (ins.bleeding && ins.bleeding.flow_days) ? `
      <p class="flo-line"><b>Кровотечение</b></p>
      <p class="flo-line">Дни с отмеченным кровотечением: ${ins.bleeding.flow_days}, из них обильные: ${ins.bleeding.heavy_days}, со сгустками: ${ins.bleeding.clot_days}.</p>
      ${s.period_lengths ? `<p class="flo-line">Длительность закрытых месячных в периоде: ${s.period_lengths.min}–${s.period_lengths.max} дн., в среднем ${s.period_lengths.avg} дн.</p>` : ""}` : "";
    const wellbeingBlock = (ins.wellbeing && ins.wellbeing.symptom_days) ? `
      <p class="flo-line"><b>Самочувствие</b></p>
      <p class="flo-line">Самые частые симптомы: ${(ins.wellbeing.top_symptoms || []).map(t => {
        const name = FLO_SYMPTOMS.find(([c]) => c === t.code)?.[1] || t.code;
        return `${esc(name)} — ${esc(frac(t.count, t.denominator))}`;
      }).join("; ")}.</p>
      ${ins.wellbeing.avg_pain !== null && ins.wellbeing.avg_pain !== undefined ? `<p class="flo-line">Боль в среднем ${ins.wellbeing.avg_pain}/10 за ${ins.wellbeing.pain_days} отметок.</p>` : ""}` : "";
    const reproBlock = (ins.reproductive && (ins.reproductive.bbt_days || ins.reproductive.lh_days || ins.reproductive.mucus_days)) ? `
      <p class="flo-line"><b>Репродуктивные наблюдения</b></p>
      <p class="flo-line">БТ — дней с измерениями: ${ins.reproductive.bbt_days}, пригодных (без болезни): ${ins.reproductive.bbt_days_usable}; тесты ЛГ — дней: ${ins.reproductive.lh_days}, из них положительных: ${ins.reproductive.lh_positive_days}; слизь — дней с отметкой: ${ins.reproductive.mucus_days}${(ins.reproductive.mucus_peak_dates || []).length ? `, плодородный тип: ${esc(ins.reproductive.mucus_peak_dates.map(d => formatDay(d)).join(", "))}` : ""}.</p>` : "";
    const lifestyleBlock = (ins.lifestyle && (ins.lifestyle.sleep.good || ins.lifestyle.sleep.ok || ins.lifestyle.sleep.poor || ins.lifestyle.stress_days)) ? `
      <p class="flo-line"><b>Образ жизни</b></p>
      <p class="flo-line">Сон: хорошо — ${ins.lifestyle.sleep.good}, средне — ${ins.lifestyle.sleep.ok}, плохо — ${ins.lifestyle.sleep.poor}${ins.lifestyle.sleep_hours_avg !== null && ins.lifestyle.sleep_hours_avg !== undefined ? `; средняя длительность ${ins.lifestyle.sleep_hours_avg} ч за ${ins.lifestyle.sleep_hours_days} отметок` : ""}.</p>
      ${ins.lifestyle.stress_days ? `<p class="flo-line">Стресс отмечен ${ins.lifestyle.stress_days} дн.</p>` : ""}` : "";
    const medsBlock = (s.meds || []).length ? `
      <p class="flo-line"><b>Препараты</b></p>
      ${s.meds.map(m => `<p class="flo-line">${esc(m.name)}: принято ${m.taken}, пропущено ${m.skipped}.</p>`).join("")}` : "";
    const pmsHtml = (s.pms_patterns || []).length ? `
      <p class="flo-line"><b>Повторяющиеся симптомы перед месячными</b> (ПМС-паттерны, описательно)</p>
      <div class="flo-history">
        ${s.pms_patterns.map(p => {
          const name = FLO_SYMPTOMS.find(([c]) => c === p.code)?.[1] || p.code;
          const confidence = p.confidence === "good" ? "достаточная база" : "мало данных";
          return `<div class="item-row"><div class="item-main"><p class="item-title">${esc(name)}</p>
            <div class="item-meta"><span>обычно за ${p.avg_lead_days} дн. до месячных</span><span>в ${p.cycles_with_symptom} из ${p.cycles_with_data} циклов с записями</span></div>
            <div class="item-meta"><span>дней с отметкой: ${p.days}</span><span>${confidence}</span></div></div></div>`;
        }).join("")}
      </div>
      <p class="flo-disclaimer">Паттерн — не диагноз: это повторяемость отметок в ваших записях. Уверенный вывод строится только от 3 циклов с заполненным предменструальным окном; при меньшей базе паттерн показан как предварительный.</p>` : "";
    const dayPatternsHtml = (s.day_patterns || []).length ? `
      <p class="flo-line"><b>Повторяющиеся симптомы по дню цикла</b> (описательно)</p>
      <div class="flo-history">
        ${s.day_patterns.map(p => {
          const name = FLO_SYMPTOMS.find(([c]) => c === p.code)?.[1] || p.code;
          const confidence = p.confidence === "good" ? "достаточная база" : "мало данных";
          return `<div class="item-row"><div class="item-main"><p class="item-title">${esc(name)}</p>
            <div class="item-meta"><span>обычно около ${p.day_offset}-го дня цикла</span><span>в ${p.cycles_with_symptom} из ${p.cycles_with_data} циклов с записями</span></div>
            <div class="item-meta"><span>дней с отметкой: ${p.days}</span><span>${confidence}</span></div></div></div>`;
        }).join("")}
      </div>
      <p class="flo-disclaimer">Это повторяемость в ваших записях, а не диагноз и не причинно-следственная связь: пропущенные дни дневника не считаются «днями без симптомов».</p>` : "";
    const dayCharts = floStatsDayCharts(s);
    const metricChart = floMetricDayHtml(s);
    const dayPickInfo = floDayFactsHtml(s, floDayPick);
    const fold = (title, body, open = false) => body ? `<details class="flo-fold"${open ? " open" : ""}><summary class="flo-fold-title">${esc(title)}</summary>${body}</details>` : "";
    // Иерархия (Графики.md §9): наблюдения → показатели → лента →
    // длина цикла → месячные → покрытие → подробные секции под спойлерами.
    return `
      <section class="card">
        <p class="eyebrow">Статистика</p>
        <p class="flo-sub">Период: ${rangeLabel}</p>
        <div class="flo-chips" style="margin-bottom:8px">
          ${[3, 6, 12].map(m => `<button type="button" class="flo-chip${floStatsMonths === m ? " is-on" : ""}" data-action="flo-stats-months" data-months="${m}">${m} мес.</button>`).join("")}
        </div>
        <p class="flo-sub">Персональные наблюдения</p>
        ${floPersonalNotesHtml(s)}
        <p class="flo-sub">Основные показатели</p>
        ${floStatCardsHtml(s)}
        ${statLine}
        ${coverage}
        ${hasCycleStats ? "" : `<p class="flo-disclaimer">Для расчёта циклов нужны минимум два старта месячных — пока показаны доступные категории данных.</p>`}
        <p class="flo-sub">Ваш текущий цикл</p>
        ${floCycleStripHtml()}
        <p class="flo-sub">Длина цикла</p>
        ${cycleChart}
        <p class="flo-sub">Продолжительность месячных</p>
        ${periodChart}
        ${fold("Самочувствие по фазам", `<p class="flo-sub">У каждого показателя свой знаменатель</p>${rows || `<p class="flo-disclaimer">Пока нет записей по фазам.</p>`}`)}
        ${fold("Интенсивность кровотечения по дням месячных", bleedingBlock + floFlowProfileHtml(s.flow_profile))}
        ${fold("Симптомы, настроение и самочувствие за период", wellbeingBlock + lifestyleBlock + dayCharts.daily + metricChart + dayPickInfo)}
        ${fold("Базальная температура и тесты ЛГ", reproBlock + dayCharts.meas + dayPickInfo)}
        ${fold("Подробная аналитика и история", medsBlock + pmsHtml + dayPatternsHtml + unusual + longPeriods + dayCharts.text + `<p class="flo-disclaimer">Фазы и овуляция — расчётные по датам месячных, не подтверждённые. Это не диагноз</p>`)}
      </section>`;
  }

  // Редактирование периода — отдельным окном поверх (как все правки),
  // не разворачивающимся блоком под историей. Удаление — через
  // подтверждающее окно.
  function openFloPeriodDialog(p) {
    openDialog({
      title: `Месячные ${esc(p.start_date)}`,
      submitLabel: "Сохранить",
      cancelLabel: "Отмена",
      fields: `
        <label class="field"><span>Начало</span>
          <input name="start" type="date" required max="${esc(floState.today)}" value="${esc(p.start_date)}">
        </label>
        <label class="field"><span>Конец</span>
          <input name="end" type="date" max="${esc(floState.today)}" value="${esc(p.end_date || "")}">
        </label>
        ${p.end_unknown ? `<p class="flo-sub">Дата окончания не была указана — это не «идут», а неизвестный конец. Впишите факт или оставьте пустым.</p>` : ""}
        <button type="button" class="secondary is-danger full card-action" data-action="flo-delete-period" data-start="${esc(p.start_date)}">Удалить период</button>
      `,
      onSubmit: async (fd) => {
        const start = String(fd.get("start") || "");
        const end = String(fd.get("end") || "") || null;
        if (!start) {
          const err = new Error("Укажите дату начала");
          err.code = "INVALID_DATE";
          throw err;
        }
        floState = await request("/api/cycle/period", {
          method: "PATCH",
          body: { original_start: p.start_date, start, end }
        });
        floExtraDelPeriod(p.start_date);
        floExtraPutPeriod({ start_date: start, end_date: end || null });
        floStats = undefined;
        showToast("Период сохранён");
        return appState;
      }
    });
  }

  // P3: честное объяснение прогноза — откуда взяты числа и насколько им
  // можно доверять. Прогноз остаётся оценкой, не фактом.
  // Текст достоверности прогноза окончания месячных: уровни — продуктовые
  // (0 наблюдений / 1–2 / 3–5 / 6), разброс длительности честно расширяет
  // диапазон и помечается предупреждением.
  function floPeriodConfidenceText(f) {
    const n = f.period_samples || 0;
    if (n === 0) return "Завершённых месячных в истории нет — длительность взята из профиля, все даты очень примерные";
    // Пороги достоверности — как в cyclePeriodStats (P1.2): low —
    // меньше 3 наблюдений или сильный разброс; medium — 3–4;
    // high — ≥5 при разбросе ≤2.
    if (f.period_confidence === "low") {
      return `По ${n} завершённым месячным — мало данных, оценка приблизительная`;
    }
    const base = `По ${n} завершённым месячным`;
    return f.period_unstable ? `${base}, но разброс длительности большой — диапазон расширен` : base;
  }

  function floForecastExplain(f) {
    if (!f || f.empty) return "";
    const bits = [];
    if (f.based_on === "history") bits.push(`Даты посчитаны по вашим записям: использовано циклов — ${f.usable_cycles ?? "—"}.`);
    else if (f.based_on === "profile") bits.push("Личной истории циклов пока мало — даты считаются по указанной вами длине цикла.");
    else bits.push("Истории пока нет — используется стандартная длина цикла 28 дней");
    if (f.quality === "insufficient") bits.push("Данных недостаточно: все даты очень примерные");
    else if (f.quality === "few") bits.push("Истории немного: даты могут заметно отличаться от факта.");
    if (f.next_period_early && f.next_period_late) {
      bits.push(`Разброс ожидания месячных: ${esc(floDayMonth(f.next_period_early))} — ${esc(floDayMonth(f.next_period_late))}. Это календарная оценка, а не гарантия`);
    }
    if (f.ovulation_source === "lh") bits.push("Дата овуляции уточнена по положительному тесту ЛГ — это оценка по косвенному признаку, а не подтверждение: тест не доказывает, что овуляция произошла.");
    else if (f.ovulation_source === "bbt") bits.push("Дата овуляции уточнена по подъёму базальной температуры — это оценка по косвенному признаку, а не подтверждение.");
    else if (f.ovulation_estimated && f.ovulation_offset_learned) bits.push(`Овуляция — календарная оценка с личным смещением, подобранным по вашим наблюдениям (${f.ovulation_offset_observations} цикла). Приложение продолжает уточнять смещение по новым данным.`);
    else if (f.ovulation_estimated) bits.push("Овуляция — календарная оценка (ожидаемое начало месячных минус 14 дней), она не подтверждена наблюдениями. Личные наблюдения ЛГ и БТ из нескольких циклов уточнят смещение автоматически.");
    if (f.ovulation_conflict) bits.push(`Признаки расходятся (ЛГ: ${esc(floDayMonth(f.ovulation_conflict.lh))}, БТ: ${esc(floDayMonth(f.ovulation_conflict.bbt))}) — показаны оба, для расчёта взят признак ЛГ как более ранний. Никакая дата овуляции не является подтверждённой.`);
    if (f.data_stale) bits.push("Последняя запись старая: прогноз может не отражать текущий цикл. Отметьте прошедшие месячные.");
    if (f.irregular) bits.push("Цикл нерегулярный: прогноз особенно приблизителен.");
    if (f.context_adjusted) bits.push("Отмеченный контекст цикла (беременность, контрацепция, послеродовой период и др.) снижает точность прогноза — диапазоны намеренно расширены.");
    bits.push("Пропущенные дни дневника не считаются «днями без симптомов»");
    bits.push("Календарные прогнозы не являются надёжным методом предотвращения беременности");
    return `<details class="flo-fold flo-forecast"><summary class="flo-fold-title">Как считается прогноз?</summary><ul class="flo-explain">${bits.map(b => `<li>${b}</li>`).join("")}</ul></details>`;
  }

  function renderFloView() {
    if (!floState) {
      if (!floBusy) loadFloState();
      return `<section class="card"><p class="eyebrow">Фло</p><p>Загружаем календарь…</p></section>`;
    }
    if (floState.failed) {
      return `<section class="card"><p class="eyebrow">Фло</p><p>Не получилось загрузить календарь.</p>
        <button type="button" class="secondary full card-action" data-action="flo-retry">Повторить</button></section>`;
    }
    if (!floState.onboarded && !floWizardDismissed) return renderFloWizard();
    return `
      ${floState.onboarded ? "" : floBannerHtml()}
      ${renderSegment("flo", floView, [["today", "Сегодня"], ["cycle", "Цикл"], ["stats", "Статистика"], ["meds", "Препараты"], ["settings", "Настройки"]], "is-sub")}
      <div id="flo-body">${renderFloSection()}</div>`;
  }

  // Тело активной под-вкладки «Фло»: секции те же, что были на одной странице,
  // просто разнесены по группам. Партнёрский вид (renderFloPartnerView) под-бар
  // не получает — у него короткий экран без дневника и настроек.
  function renderFloSection() {
    if (floView === "cycle") return renderFloHistory();
    if (floView === "stats") return renderFloStats();
    if (floView === "meds") return renderFloMeds();
    if (floView === "settings") return `
      <section class="card">
        <p class="eyebrow flo-group">Отчёт и экспорт</p>
        <button type="button" class="secondary full card-action" data-action="flo-report-open">Медицинский отчёт</button>
        <p class="flo-disclaimer">Сохранение/Печать в PDF — через диалог печати браузера</p>
      </section>
      ${renderFloSettings()}`;
    return renderFloToday();
  }

  // «7 декабря» — число цифрой + месяц письменно, без года (для строк
  // прогноза в карточке «сегодня»).
  function floDayMonth(key) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key ?? ""));
    if (!m) return String(key ?? "");
    return new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", timeZone: "UTC" })
      .format(new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))));
  }

  // «Сегодня»: прогноз, календарь месяца и дневник выбранного дня.
  // Карточка прогноза стоит над календарём и сама объясняет, на основании
  // чего посчитана (переработка 11): что прогнозируется, по скольким циклам,
  // когда последнее начало, насколько полны данные и что ограничивает
  // достоверность. Методика — в раскрывающемся блоке.
  // Ограничения применимости прогноза по контексту цикла (переработка 5.1):
  // единственная реализация — UI дублирует тексты worker.js cycleForecast
  // (context_adjusted); при изменении формулировок держать синхронно.
  const FLO_CONTEXT_CAVEATS = {
    pregnancy: "Отмечена беременность: календарные прогнозы месячных и овуляции неприменимы.",
    postpartum: "После родов и на грудном вскармливании цикл часто нерегулярный: прогнозы особенно приблизительны.",
    breastfeeding: "После родов и на грудном вскармливании цикл часто нерегулярный: прогнозы особенно приблизительны.",
    perimenopause: "В перименопаузе цикл меняется: прогнозы приблизительны.",
    hormonal_contraception: "Гормональная контрацепция управляет циклом сама: календарный прогноз овуляции неприменим.",
    cycle_affecting_meds: "Препараты, влияющие на цикл или температуру, могут искажать прогноз и температурные наблюдения.",
    very_irregular: "Отмечены выраженно нерегулярные циклы: прогнозы очень приблизительные.",
    unusual_bleeding: "Отмечены необычные или межменструальные кровотечения — если это повторяется, обсудите с врачом."
  };
  function floContextCaveats() {
    const context = floState.context || {};
    return Object.keys(FLO_CONTEXT_CAVEATS).filter(key => context[key]).map(key => FLO_CONTEXT_CAVEATS[key]);
  }
  function renderFloForecastCard() {
    const f = floState.forecast;
    const openStart = floState.open_period_start;
    const actionBtn = openStart
      ? `<button type="button" class="primary full card-action" data-action="flo-period-end">Завершить месячные</button>`
      : `<button type="button" class="primary full card-action" data-action="flo-period-start">Отметить месячные</button>`;
    let todayBody;
    if (f.empty) {
      todayBody = `<p>Отметьте первые месячные, и появится прогноз.</p>`;
    } else {
      const lines = [`<b>День ${f.cycle_day} цикла</b> · ${esc(FLO_PHASE_LABELS[f.phase] || "")}`];
      if (f.phase === "stale") lines.push("С последней записи прошло много времени — данные могли устареть. Отметьте прошедшие месячные, чтобы прогноз снова стал точным.");
      else if (f.phase === "delay") lines.push(`Задержка ${f.delay_days} дн. Возможно, стоит заглянуть в календарь.`);
      else if (openStart) {
        lines.push(`Месячные идут с ${esc(openStart)}`);
        // Долго незакрытый период: нейтральная подсказка уточнить дату
        // окончания, без диагнозов (аудит 3.1.E).
        const openDays = floDayDiff(openStart, floState.today);
        if (openDays >= 10) lines.push(`Месячные идут уже ${openDays} дн. — уточните дату окончания в календаре. Если кровотечение заметно дольше обычного, обсудите это с врачом.`);
        // Прогноз окончания текущих месячных (улучшения, этап 5): оценка по
        // личной истории длительности. Она не закрывает период — факт ждёт
        // отметки пользователя.
        const cp = f.current_period;
        if (cp) {
          lines.push(`Прошло ${cp.days_elapsed} дн. Ожидаемая длительность по вашим записям — ${cp.expected_days} дн.`);
          const hasRange = cp.end_early && cp.end_late
            && (cp.end_early !== cp.expected_end || cp.end_late !== cp.expected_end);
          lines.push(`Предполагаемое окончание: ${esc(floDayMonth(cp.expected_end))}${hasRange ? `, ориентировочно ${esc(floDayMonth(cp.end_early))} — ${esc(floDayMonth(cp.end_late))}` : ""}`);
          if (cp.overdue) lines.push("Расчётная дата окончания уже прошла — период остаётся открытым, пока вы не отметите завершение. Уточните фактическую дату.");
        }
      }
      else if (f.next_period_in === 0) lines.push("Месячные по прогнозу ожидаются сегодня");
      else if (!f.data_stale) lines.push(`Месячные ориентировочно ${esc(floDayMonth(f.next_period_early))} — ${esc(floDayMonth(f.next_period_late))}`);
      // Прогноз окончания следующих месячных: длительность по личной истории
      // и предполагаемая дата с диапазоном (учитывает разброс и начал
      // циклов, и длительности). При задержке и устаревших данных не
      // показываем — оценка там уже не актуальна.
      if (!openStart && !f.data_stale && f.phase !== "delay" && !f.empty) {
        lines.push(`Ожидаемая продолжительность: ${f.avg_period_length} дн.`);
        lines.push(`Предполагаемое окончание: ${esc(floDayMonth(f.next_period_end))}`);
        if (f.next_period_end_early && f.next_period_end_late
            && (f.next_period_end_early !== f.next_period_end || f.next_period_end_late !== f.next_period_end)) {
          lines.push(`Диапазон окончания: ${esc(floDayMonth(f.next_period_end_early))} — ${esc(floDayMonth(f.next_period_end_late))}`);
        }
      }
      // Основание прогноза — прямо в карточке, без необходимости искать методику.
      if (f.based_on === "history" && f.usable_cycles) lines.push(`Расчёт по ${f.usable_cycles} ${f.usable_cycles === 1 ? "завершённому циклу" : "завершённым циклам"}. Последнее начало месячных отмечено ${esc(floDayMonth(f.last_period_start))}.`);
      else if (f.based_on === "profile") lines.push("Расчёт по указанной вами длине цикла — личной истории пока мало.");
      else lines.push("Расчёт по стандартной длине цикла 28 дней — это не ваша личная норма.");
      if (f.quality === "insufficient") lines.push("Данных недостаточно: даты очень примерные");
      // Достоверность оценки длительности — по числу завершённых месячных
      // в истории (улучшения, этап 3.4: без ложной точности).
      if (f.period_samples !== undefined) lines.push(floPeriodConfidenceText(f));
      // §4.1: при недостатке данных уверенной оценки овуляции нет вовсе —
      // вместо даты показывается, каких данных не хватает.
      if (f.phase !== "delay" && f.phase !== "stale" && f.ovulation_in > 0) {
        if (f.quality === "insufficient") {
          lines.push("Для оценки овуляции данных пока недостаточно: отметьте ещё один цикл или наблюдения (ЛГ, БТ), и оценка появится.");
        } else if (f.ovulation_source === "lh") {
          lines.push(`Овуляция — оценка по положительному тесту ЛГ, примерно через ${f.ovulation_in} дн. Это косвенный признак, не подтверждение.`);
        } else if (f.ovulation_source === "bbt") {
          lines.push(`Овуляция — оценка по температурному сдвигу, примерно через ${f.ovulation_in} дн. Это косвенный признак, не подтверждение.`);
        } else if (f.ovulation_offset_learned) {
          lines.push(`Овуляция — календарная оценка, примерно через ${f.ovulation_in} дн. Смещение подобрано по вашим наблюдениям (${f.ovulation_offset_observations} цикла).`);
        } else {
          lines.push("Овуляция — календарная оценка (старт минус 14 дней), не подтверждена наблюдениями.");
        }
      }
      // §6: расхождение ЛГ и БТ показывается по отдельности, а не усредняется.
      if (f.ovulation_conflict) {
        lines.push(`Наблюдения расходятся: ЛГ указывает на ${esc(floDayMonth(f.ovulation_conflict.lh))}, температурный сдвиг — на ${esc(floDayMonth(f.ovulation_conflict.bbt))}. Показаны оба признака; уточнит следующий цикл.`);
      }
      if (f.irregular) lines.push(`Цикл нерегулярный, прогнозы приблизительные.`);
      const caveats = floContextCaveats();
      for (const c of caveats) lines.push(esc(c));
      todayBody = lines.map(l => `<p class="flo-line">${l}</p>`).join("");
    }
    return `
      <section class="card flo-today">
        ${todayBody}
        ${actionBtn}<button type="button" class="secondary full card-action" data-action="flo-record-today">Записать сегодня</button>
        ${floFreshnessLine()}
        ${floForecastExplain(f)}
        <p class="flo-disclaimer">${esc(floState.disclaimer)}. ${esc(floState.contraception_disclaimer || "Календарные прогнозы не являются надёжным методом предотвращения беременности")}</p>
      </section>`;
  }

  // Актуальность данных по категориям (§11.1): последнее начало месячных,
  // запись дневника, измерение и приём препарата — отдельно, «нет записей»
  // не приравнивается к нулю и не смешивается с устареванием.
  function floFreshnessLine() {
    const fr = floState.data_freshness || {};
    const fmt = d => d ? floDayMonth(d) : "нет записей";
    return `<p class="flo-sub">Свежесть данных</p>
      <p class="flo-line">Месячные: ${esc(fmt(fr.last_period_start))} · Дневник: ${esc(fmt(fr.last_diary_date))} · Измерения: ${esc(fmt(fr.last_measurement_date))} · Препараты: ${esc(fmt(fr.last_medication_log_date))}</p>`;
  }
  function renderFloToday() {
    return `
      ${renderFloForecastCard()}
      ${renderFloCalendar()}
      ${renderFloDayCard()}`;
  }

  async function handleFloAction(action, btn) {
    const date = btn.dataset.date || "";
    const shift = (delta) => {
      const [y, m] = floMonth.split("-").map(Number);
      const d = new Date(Date.UTC(y, m - 1 + delta, 1));
      floMonth = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      render();
      floEnsureMonth(floMonth);
    };
    if (action === "flo-month-prev") return shift(-1);
    if (action === "flo-month-next") return shift(1);
    if (action === "flo-retry") { floState = null; return render(); }
    if (action === "flo-select-day") { floSelectedDate = date; return render(); }
    if (action === "flo-record-today") {
      // Дневник дня — отдельным окном поверх. Чипы внутри работают через
      // общий делегат, содержимое синхронизируется после каждой записи
      // (syncFloDayDialog в floPostLog/floSave/floPost*).
      floSelectedDate = floState.today;
      openDialog({
        title: `Запись дня · ${esc(formatDay(floState.today))}`,
        submitLabel: null,
        readOnly: true,
        cancelLabel: "Закрыть",
        floDay: true,
        fields: renderFloDayCard()
      });
      return;
    }
    if (action === "flo-period-start") return floSave({ start: floState.today });
    if (action === "flo-period-end") return floSave({ start: floState.open_period_start, end: floState.today });
    if (action === "flo-day-start") return floSave({ start: date });
    if (action === "flo-day-end") return floSave({ start: floState.open_period_start, end: date });
    if (action === "flo-set-sex") {
      const value = btn.dataset.sex;
      const cur = floDayLog(date);
      // Повторный тап по той же отметке снимает её; смена типа сохраняет счётчик.
      if (cur.sex === value) return floPostLog(date, { sex: null, sex_count: 0 });
      return floPostLog(date, { sex: value, sex_count: value === "none" ? 0 : Math.max(1, cur.sex_count || 1) });
    }
    if (action === "flo-sex-inc" || action === "flo-sex-dec") {
      const cur = floDayLog(date);
      const delta = action === "flo-sex-inc" ? 1 : -1;
      const sex_count = Math.min(20, Math.max(1, (cur.sex_count || 1) + delta));
      return floPostLog(date, { sex_count });
    }
    if (action === "flo-set-flow") {
      const flow = btn.dataset.flow;
      return floPostLog(date, { flow: floDayLog(date).flow === flow ? null : flow });
    }
    if (action === "flo-set-clots") {
      // data-value — новое значение-инверт текущего.
      return floPostLog(date, { clots: btn.dataset.value === "true" });
    }
    if (action === "flo-set-leakage") {
      const leakage = btn.dataset.leakage;
      return floPostLog(date, { leakage: floDayLog(date).leakage === leakage ? null : leakage });
    }
    if (action === "flo-set-pain") {
      const pain = Number(btn.dataset.pain);
      // Повторный тап по той же оценке снимает её (NULL = не отмечено).
      return floPostLog(date, { pain_score: floDayLog(date).pain_score === pain ? null : pain });
    }
    if (action === "flo-toggle-pain-loc") {
      const code = btn.dataset.code;
      const current = floDayLog(date).pain_locations || [];
      const pain_locations = current.includes(code) ? current.filter(c => c !== code) : [...current, code];
      return floPostLog(date, { pain_locations });
    }
    if (action === "flo-set-impact") {
      const impact = btn.dataset.impact;
      return floPostLog(date, { life_impact: floDayLog(date).life_impact === impact ? null : impact });
    }
    if (action === "flo-set-energy") {
      const energy = btn.dataset.energy;
      return floPostLog(date, { energy: floDayLog(date).energy === energy ? null : energy });
    }
    if (action === "flo-toggle-clear") {
      // Включение «симптомов не было» снимает конкретные симптомы (9.2).
      const next = !floDayLog(date).symptoms_clear;
      return floPostLog(date, next ? { symptoms_clear: true, symptoms: [] } : { symptoms_clear: false });
    }
    if (action === "flo-set-mood") {
      const mood = btn.dataset.mood;
      return floPostLog(date, { mood: floDayLog(date).mood === mood ? null : mood });
    }
    if (action === "flo-toggle-symptom") {
      const code = btn.dataset.code;
      const current = floDayLog(date).symptoms;
      const symptoms = current.includes(code) ? current.filter(c => c !== code) : [...current, code];
      // Выбор симптома снимает «симптомов не было» (9.2).
      return floPostLog(date, symptoms.length ? { symptoms, symptoms_clear: false } : { symptoms });
    }
    if (action === "flo-save-note") {
      return floPostLog(date, { note: document.getElementById("flo-note")?.value || "" });
    }
    // --- P2: слизь, факторы, измерения, приём препаратов ---
    if (action === "flo-set-mucus") {
      const field = btn.dataset.field;
      const value = btn.dataset.value;
      const mucus = { ...(floDayLog(date).mucus || {}) };
      if (mucus[field] === value) delete mucus[field]; else mucus[field] = value;
      return floPostLog(date, { mucus: Object.keys(mucus).length ? mucus : null });
    }
    if (action === "flo-toggle-mucus-discomfort") {
      const mucus = { ...(floDayLog(date).mucus || {}) };
      if (mucus.discomfort) delete mucus.discomfort; else mucus.discomfort = true;
      return floPostLog(date, { mucus: Object.keys(mucus).length ? mucus : null });
    }
    // Дополнительные сведения о кровотечении (переработка 7): пропитывание —
    // чип, частота смены и ночная смена — форма с сохранением.
    if (action === "flo-set-bleeding-saturation") {
      const value = btn.dataset.value;
      const current = floDayLog(date).bleeding_details || {};
      const saturation = current.saturation === value ? null : value;
      return floPostLog(date, { bleeding_details: { ...current, saturation } });
    }
    if (action === "flo-toggle-bleeding-night") {
      const current = floDayLog(date).bleeding_details || {};
      return floPostLog(date, { bleeding_details: { ...current, night_change: !current.night_change } });
    }
    if (action === "flo-save-bleeding") {
      const raw = document.getElementById("flo-bleeding-changes")?.value;
      const changes = raw === "" || raw === undefined ? null : Number(raw);
      if (changes !== null && (!Number.isInteger(changes) || changes < 0 || changes > 24)) {
        showToast("Смен средства гигиены — от 0 до 24");
        return;
      }
      const current = floDayLog(date).bleeding_details || {};
      const details = { ...current, changes_per_day: changes };
      if (details.changes_per_day === null && details.saturation === undefined && !details.night_change) {
        return floPostLog(date, { bleeding_details: null });
      }
      return floPostLog(date, { bleeding_details: details });
    }
    if (action === "flo-set-sleep-quality") {
      const v = btn.dataset.value;
      return floPostLog(date, { sleep_quality: floDayLog(date).sleep_quality === v ? null : v });
    }
    if (action === "flo-set-stress") {
      const v = btn.dataset.value;
      return floPostLog(date, { stress: floDayLog(date).stress === v ? null : v });
    }
    if (action === "flo-toggle-sick") {
      return floPostLog(date, { sick: !floDayLog(date).sick });
    }
    if (action === "flo-toggle-travel") {
      return floPostLog(date, { travel: !floDayLog(date).travel });
    }
    if (action === "flo-save-factors") {
      const rawSleep = document.getElementById("flo-sleep-hours")?.value;
      const rawWeight = document.getElementById("flo-weight")?.value;
      const sleep = rawSleep === "" || rawSleep === undefined ? null : Number(rawSleep);
      const weight = rawWeight === "" || rawWeight === undefined ? null : Number(rawWeight);
      if (sleep !== null && (!Number.isFinite(sleep) || sleep < 0 || sleep > 24)) {
        showToast("Сон — от 0 до 24 часов");
        return;
      }
      if (weight !== null && (!Number.isFinite(weight) || weight < 30 || weight > 250)) {
        showToast("Проверьте вес");
        return;
      }
      return floPostLog(date, { sleep_hours: sleep, weight_kg: weight });
    }
    if (action === "flo-pick-lh") {
      floLhDraft = { date, result: btn.dataset.value };
      return render();
    }
    if (action === "flo-add-bbt") {
      const raw = document.getElementById("flo-bbt")?.value;
      const value = raw === "" || raw === undefined ? NaN : Number(raw);
      if (!Number.isFinite(value)) { showToast("Введите температуру"); return; }
      return floPostMeasurement({
        date, kind: "bbt", value, unit: "C",
        time: document.getElementById("flo-bbt-time")?.value || null
      });
    }
    if (action === "flo-add-lh") {
      if (floLhDraft.date !== date || !floLhDraft.result) return;
      const result = floLhDraft.result;
      floLhDraft = { date: null, result: null };
      return floPostMeasurement({
        date, kind: "lh", result,
        time: document.getElementById("flo-lh-time")?.value || null
      });
    }
    if (action === "flo-del-measurement") {
      try {
        floState = await request("/api/cycle/measurement/delete", { method: "POST", body: { id: Number(btn.dataset.id) } });
        // Точка исчезает из графиков и расчётов сразу: кэш статистики
        // инвалидируется вместе с удалением (9.5).
        floStats = undefined;
        floExtra.measurements = floExtra.measurements.filter(m => m.id !== Number(btn.dataset.id));
      } catch (error) { handleRequestError(error); }
      return render();
    }
    if (action === "flo-med-detail") {
      const key = `${btn.dataset.med}:${btn.dataset.date || date}`;
      floMedDetail = floMedDetail === key ? null : key;
      return render();
    }
    if (action === "flo-med-intake" || action === "flo-med-intake-clear") {
      const medId = Number(btn.dataset.med);
      const d = btn.dataset.date || date;
      if (action === "flo-med-intake-clear") {
        try {
          floState = await request("/api/cycle/med-log/delete", { method: "POST", body: { med_id: medId, date: d } });
          floExtra.med_logs = floExtra.med_logs.filter(x => !(x.med_id === medId && x.date === d));
        } catch (error) { handleRequestError(error); }
        floMedDetail = null;
        return render();
      }
      const key = `${medId}:${d}`;
      const body = { med_id: medId, date: d, status: btn.dataset.status };
      if (floMedDetail === key) {
        body.time = document.getElementById(`flo-med-time-${medId}`)?.value || null;
        body.dose_taken = document.getElementById(`flo-med-dose-${medId}`)?.value || null;
        body.note = document.getElementById(`flo-med-note-${medId}`)?.value || null;
      }
      floMedDetail = null;
      return floPostMedLog(body);
    }
    // --- P2: статистика (период), отчёт ---
    if (action === "flo-stats-months") {
      floStatsMonths = Number(btn.dataset.months) || 12;
      floStats = undefined;
      floStripPick = null;
      floDayPick = null;
      return loadFloStats();
    }
    if (action === "flo-strip-day") {
      floStripPick = floStripPick === date ? null : date;
      return render();
    }
    if (action === "flo-metric-view") {
      const v = btn.dataset.value;
      if (["mood", "energy", "sleep", "stress"].includes(v) && v !== floMetricView) {
        floMetricView = v;
        return render();
      }
      return;
    }
    if (action === "flo-day-pick") {
      floDayPick = floDayPick === date ? null : date;
      return render();
    }
    if (action === "flo-bar-pick") {
      // Выбор столбца графика цикла/месячных: info-строка под графиком.
      floBarPick = floBarPick === `${btn.dataset.chart}:${btn.dataset.index}` ? null : `${btn.dataset.chart}:${btn.dataset.index}`;
      return render();
    }
    if (action === "flo-goto-period") {
      // Переход к фактическим записям периода: вкладка «Сегодня» на дне начала.
      floView = "today";
      floDeleteArmed = false;
      floSelectedDate = date;
      floMonth = date.slice(0, 7);
      return render();
    }
    if (action === "flo-report-open") {
      return openFloReportDialog();
    }
    if (action === "flo-report-months") {
      if (floReport) floReport = { ...floReport, months: Number(btn.dataset.months) || 6 };
      return loadFloReport();
    }
    if (action === "flo-report-retry") {
      floReport = null;
      return loadFloReport();
    }
    if (action === "flo-report-print") {
      // Заголовок страницы попадает в колонтитул печати: на время печати
      // подставляем название отчёта, после — возвращаем.
      const prevTitle = document.title;
      document.title = "Фло — медицинский отчёт";
      const restoreTitle = () => {
        document.title = prevTitle;
        window.removeEventListener("afterprint", restoreTitle);
      };
      window.addEventListener("afterprint", restoreTitle);
      window.print();
      return;
    }
    // --- P2: «Мои препараты» ---
    if (action === "flo-med-new") {
      openFloMedDialog(null);
      return;
    }
    if (action === "flo-med-edit") {
      const m = floMeds().find(x => x.id === Number(btn.dataset.id));
      if (m) openFloMedDialog(m);
      return;
    }
    if (action === "flo-med-delete") {
      const m = floMeds().find(x => x.id === Number(btn.dataset.id));
      if (!m) return;
      dialog.close();
      openDialog({
        title: "Удалить препарат?",
        fields: `<p>«${esc(m.name)}» и история приёма будут удалены.</p>`,
        submitLabel: "Удалить",
        cancelLabel: "Оставить",
        onSubmit: async () => {
          floState = await request("/api/cycle/med/delete", { method: "POST", body: { id: m.id } });
          showToast("Препарат и история приёма удалены");
          return appState;
        }
      });
      return;
    }
    if (action === "flo-share-open") {
      openFloShareDialog();
      return;
    }
    if (action === "flo-share-dlg-master") {
      floShareDraft = { ...floShareDraft, enabled: !floShareDraft.enabled };
      return syncFloShareDialog();
    }
    if (action === "flo-share-dlg-cat") {
      const key = btn.dataset.cat;
      const cats = { ...floShareDraft.categories, [key]: !floShareDraft.categories[key] };
      floShareDraft = { ...floShareDraft, categories: cats };
      return syncFloShareDialog();
    }
    if (action === "flo-share-dlg-notify") {
      floShareDraft = { ...floShareDraft, notify: !floShareDraft.notify };
      return syncFloShareDialog();
    }
    if (action === "flo-export") {
      try {
        const res = await request("/api/cycle/export", { method: "POST", body: {} });
        showToast(`Файл отправлен в чат с ботом: периодов ${res.periods}, записей ${res.logs}`);
      } catch (error) {
        handleRequestError(error);
      }
      return;
    }
    if (action === "flo-delete-start" || action === "flo-delete-cancel") {
      floDeleteArmed = action === "flo-delete-start";
      return render();
    }
    if (action === "flo-delete-confirm") {
      try {
        floState = await request("/api/cycle/delete", { method: "POST", body: { confirm: "DELETE" } });
        floStats = undefined;
        // PD-FLO-001: без этого «призраки» догруженных месяцев остаются
        // поверх пустого state (floAllPeriods/floAllLogs мержат extra).
        floExtra = { periods: [], logs: [], meds: [], med_logs: [], measurements: [] };
        floFetchedMonths = new Set();
        floDeleteArmed = false;
        floSelectedDate = null;
        showToast("Данные Фло удалены");
      } catch (error) {
        handleRequestError(error);
      }
      return render();
    }
    if (action === "flo-wiz-open") {
      floWizardDismissed = false;
      floWizard = { step: 0 };
      return render();
    }
    if (action === "flo-wiz-postpone") {
      floWizard = null;
      floWizardDismissed = true;
      return render();
    }
    if (action === "flo-wiz-begin") {
      floWizard = { step: 1, lastStart: floState.today, periodLen: 5, cycle: null, previous: [], shareCategories: {} };
      return render();
    }
    if (action === "flo-wiz-back") {
      floWizard = { ...floWizard, step: Math.max(0, (floWizard?.step || 1) - 1) };
      return render();
    }
    if (action === "flo-wiz-next") {
      const w = { ...floWizard };
      if (w.step === 1) {
        const value = document.getElementById("flo-wiz-date")?.value || "";
        if (!value || value > floState.today) {
          showToast("Укажите дату не позже сегодня");
          return;
        }
        w.lastStart = value;
      }
      if (w.step === 3) {
        const raw = document.getElementById("flo-wiz-cycle")?.value || "";
        if (raw !== "") {
          const num = Number(raw);
          if (!Number.isInteger(num) || num < 20 || num > 45) {
            showToast("Длина цикла от 20 до 45 дней");
            return;
          }
          w.cycle = num;
        } else {
          w.cycle = null;
        }
      }
      floWizard = { ...w, step: w.step + 1 };
      return render();
    }
    if (action === "flo-wiz-unknown") {
      floWizard = { ...floWizard, cycle: null, step: 5 };
      return render();
    }
    if (action === "flo-wiz-set") {
      if (btn.dataset.field === "periodLen") {
        floWizard = { ...floWizard, periodLen: Number(btn.dataset.value), step: 3 };
        return render();
      }
      return floWizardFinish(btn.dataset.value);
    }
    if (action === "flo-wiz-share-cat") {
      const key = btn.dataset.cat;
      const current = floWizard?.shareCategories || {};
      floWizard = { ...floWizard, shareCategories: { ...current, [key]: !current[key] } };
      return render();
    }
    // Импорт прошлых периодов: редактор в мастере (wiz), в диалоге истории
    // (dlg — капля/кнопки перерисовывают содержимое окна) и старый hist.
    if (action === "flo-prev-add") {
      const prefix = btn.dataset.prefix === "hist" ? "hist" : btn.dataset.prefix === "dlg" ? "dlg" : "wiz";
      const start = document.getElementById(`flo-${prefix}-prev-start`)?.value || "";
      if (!start || start > floState.today) {
        showToast("Укажите дату не позже сегодня");
        return;
      }
      const items = floPrevItems(prefix);
      if (items.length >= 12) {
        showToast("Не больше 12 прошлых периодов за раз");
        return;
      }
      if (items.some(p => p.start === start)) {
        showToast("Такой старт уже добавлен");
        return;
      }
      const days = btn.dataset.days ? Number(btn.dataset.days) : null;
      const item = days
        ? { start, end: floDateShift(start, days - 1), end_unknown: false }
        : { start, end: null, end_unknown: true };
      // Дата окончания не может быть позже сегодня — иначе сервер отклонит
      // весь пакет, а пользователь не поймёт почему.
      if (item.end && item.end > floState.today) {
        showToast("Такая длительность выводит конец за сегодня — укажите «конец не помню»");
        return;
      }
      // Прошлый период обязан быть раньше текущей (открытой) менструации:
      // в мастере это lastStart, в истории/диалоге — open_period_start. «Конец не
      // помним» всегда заканчивается до следующего старта, так что для
      // unknown-end достаточно проверки start < anchor.
      const anchor = prefix === "wiz" ? floWizard?.lastStart : floState?.open_period_start;
      if (anchor && start >= anchor) {
        showToast("Прошлый период должен начинаться раньше последних месячных");
        return;
      }
      if (anchor && item.end && item.end >= anchor) {
        showToast("Период пересекается с последними месячными — уменьшите длительность");
        return;
      }
      floPrevSetItems(prefix, [...items, item]);
      if (prefix === "dlg") {
        // Перерисовываем содержимое окна: строка уехала в список, поле даты
        // очищено — можно добавлять следующий период.
        syncFloPrevDialog();
        return;
      }
      return render();
    }
    if (action === "flo-prev-del") {
      const prefix = btn.dataset.prefix === "hist" ? "hist" : btn.dataset.prefix === "dlg" ? "dlg" : "wiz";
      const items = floPrevItems(prefix).filter((_, i) => i !== Number(btn.dataset.index));
      floPrevSetItems(prefix, items);
      if (prefix === "dlg") return syncFloPrevDialog();
      return render();
    }
    if (action === "flo-hist-prev-toggle") {
      openFloPrevDialog();
      return;
    }
    if (action === "flo-notify-toggle") {
      try {
        floState = await request("/api/cycle/notify", { method: "PATCH", body: { enabled: btn.dataset.enabled === "true" } });
      } catch (error) {
        handleRequestError(error);
      }
      return render();
    }
    if (action === "flo-edit-period") {
      const p = floAllPeriods().find(x => x.start_date === btn.dataset.start);
      if (p) openFloPeriodDialog(p);
      return;
    }
    if (action === "flo-delete-period") {
      const start = btn.dataset.start;
      dialog.close();
      openDialog({
        title: "Удалить период?",
        fields: `<p>Месячные с ${esc(start)} и запись о них будут удалены.</p>`,
        submitLabel: "Удалить",
        cancelLabel: "Оставить",
        onSubmit: async () => {
          floState = await request("/api/cycle/period/delete", { method: "POST", body: { start } });
          floExtraDelPeriod(start);
          floStats = undefined;
          showToast("Месячные удалены");
          return appState;
        }
      });
      return;
    }
    if (action === "flo-notify-kind") {
      try {
        floState = await request("/api/cycle/notify", { method: "PATCH", body: { [btn.dataset.kind]: btn.dataset.enabled === "true" } });
      } catch (error) {
        handleRequestError(error);
      }
      return render();
    }
    if (action === "flo-notify-days") {
      try {
        floState = await request("/api/cycle/notify", { method: "PATCH", body: { [btn.dataset.field]: Number(btn.dataset.value) } });
      } catch (error) {
        handleRequestError(error);
      }
      return render();
    }
    if (action === "flo-save-profile") {
      const body = {
        avg_cycle_length: Number(document.getElementById("flo-avg-cycle")?.value),
        avg_period_length: Number(document.getElementById("flo-avg-period")?.value)
      };
      try {
        floState = await request("/api/cycle/profile", { method: "PATCH", body });
      } catch (error) {
        handleRequestError(error);
      }
      return render();
    }
    if (action === "flo-context-toggle") {
      const key = btn.dataset.key;
      const current = floState.context || {};
      const context = { ...current, [key]: btn.dataset.enabled === "true" };
      try {
        floState = await request("/api/cycle/context", { method: "PATCH", body: { context } });
      } catch (error) {
        handleRequestError(error);
      }
      return render();
    }
  }

  function renderPairBody() {
    const { pair } = appState;
    // Карточка приглашения живёт ровно пока партнёра нет: как только он
    // присоединился (user_b заполнен) — скрываем; если партнёр вышел
    // (сервер обнуляет user_b) — карточка возвращается.
    const inviteBlock = partnerMissing() ? `
      <section class="card">
        <p class="eyebrow">${Number(pair.awaiting_return) === 1 ? "Ожидание возвращения" : "Приглашение партнёра"}</p>
        <h3>${Number(pair.awaiting_return) === 1 ? "Пространство ждёт вашего партнёра" : "Отправьте код партнёру"}</h3>
        <p>${Number(pair.awaiting_return) === 1
          ? "Партнёр вышел, и код зарезервирован за ним: войти по нему сможет только его аккаунт. Изменения в пространстве заморожены до возвращения."
          : "После его присоединения здесь появятся общие планы, значимые даты, общий дневник, вишлист и ритуал дня."}</p>
        ${pair.code ? `
          <div style="margin-top:18px; display:grid; gap:8px;">
            <button class="secondary full" type="button" data-action="copy-code" data-code="${esc(pair.code)}">Скопировать код: ${esc(pair.code)}</button>
            <button class="secondary full" type="button" data-action="copy-link" data-code="${esc(pair.code)}">Скопировать ссылку для партнёра</button>
          </div>
        ` : ""}
      </section>
    ` : "";
    return `
      ${inviteBlock}
      ${calendarFetching ? `<p class="settings-hint" role="status">Подгружаем старые события…</p>` : ""}
      ${renderPairCalendar()}
      ${renderPairSettings()}
      ${renderPairLock()}
      ${renderPairTimezone()}
      ${renderPairExport()}
      <div class="pair-exit">
        <button class="secondary pair-leave" type="button" data-action="leave-pair">Выйти из пространства</button>
      </div>
    `;
  }

  // Желания внутри «Нашей пары»: бар «Загадано / Исполнено», переключатель
  // «Мои / Её» и списки. Отдельной вкладки «Личные» больше нет (уточнение
  // владельца 2026-11-24): личные желания живут в «Мои» с пилюлей «Личное».
  function renderWishBlock() {
    const hasPartner = Boolean(appState.pair?.user_b);
    if (wishView === "partner" && !hasPartner) wishView = "mine";
    const isMine = wishView === "mine";
    const partnerLabel = appState.pair?.partner_gender === "female" ? "Её" : "Его";
    let html = renderSegment("wishesView", wishesView, [["open", "Загадано"], ["done", "Исполнено"]], "is-sub");
    html += `
      <div class="wish-switch" role="tablist" aria-label="Чьи желания показывать">
        <button class="wish-switch-btn${isMine ? " is-active" : ""}" type="button" role="tab" aria-selected="${isMine}" data-action="wish-view" data-view="mine" data-tab="mine">Мои</button>
        ${hasPartner ? `<button class="wish-switch-btn${!isMine ? " is-active" : ""}" type="button" role="tab" aria-selected="${!isMine}" data-action="wish-view" data-view="partner" data-tab="partner">${partnerLabel}</button>` : ""}
      </div>
    `;
    html += `<div id="wish-lists">${renderWishLists()}</div>`;
    return html;
  }

  // ------------------------------------------------------------------
  // Копилки: сегмент «Копилка» на вкладке «Наша пара»
  // ------------------------------------------------------------------
  // Личная копилка видна только автору (фильтр на сервере), общая — паре.
  // collected поддерживается сервером при пополнении той же транзакцией,
  // что пишет запись в историю — карточка всегда согласована с историей.
  function savingsList() {
    return mergedArchive("savings", appState.savings || []);
  }

  // Деньги копилки — целые, форматируем с разрядкой «30 000».
  function formatAmount(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return "0";
    return new Intl.NumberFormat("ru-RU").format(n);
  }

  function savingIsFull(saving) {
    return Number(saving.collected) >= Number(saving.target);
  }

  function savingItem(saving) {
    const full = savingIsFull(saving);
    const percent = Number(saving.target) > 0
      ? Math.min(100, Math.round((Number(saving.collected) / Number(saving.target)) * 100))
      : 0;
    // PD-SAVINGS-001: у полной копилки «Пополнить» скрыто, но «Редактировать»
    // остаётся — можно поднять цель и продолжить. История — тапом по карточке.
    const actions = [
      ...(full ? [] : [itemActionButton({ action: "deposit-saving", id: saving.id, label: "Пополнить", icon: PLUS_ICON })]),
      itemActionButton({ action: "edit-saving", id: saving.id, label: "Редактировать", icon: EDIT_ICON }),
      itemActionButton({ action: "delete-item", type: "savings", id: saving.id, label: "Удалить", icon: DELETE_ICON })
    ].join("\n        ");
    return `
      <article class="card${full ? " saving-full" : ""}" data-action="open-saving" data-id="${saving.id}"
        role="button" tabindex="0" aria-label="История пополнений копилки «${esc(saving.title)}»">
        <div class="item-row">
          <div class="item-main">
            <h3 class="item-title">${esc(saving.title)}</h3>
            <div class="item-meta">
              ${saving.kind === "shared" ? "" : `<span class="day-chip is-muted">Личная</span>`}
              <span>${esc(formatAmount(saving.collected))} из ${esc(formatAmount(saving.target))}</span>
            </div>
            <div class="saving-progress" aria-hidden="true"><i style="width:${percent}%"></i></div>
          </div>
          ${itemActions(actions)}
        </div>
      </article>
    `;
  }

  function renderSavingsList() {
    // Общие и личные копилки живут в одном списке: личные помечены пилюлей
    // «Личная», общие — без пилюли.
    const scope = savingsList();
    const list = savingsView === "saved"
      ? scope.filter(savingIsFull)
      : scope.filter(s => !savingIsFull(s));
    const disabledClass = partnerMissing() ? " is-disabled" : "";
    const addButton = `<button class="primary full add-button${disabledClass}" type="button" data-action="add-saving">Создать копилку</button>`;
    if (!list.length) {
      return savingsView === "saved"
        ? `<section class="card"><h3>Пока пусто</h3><p>Здесь появятся копилки, у которых цель уже достигнута</p></section>`
        : `<section class="card"><h3>Пока пусто</h3>
            <p>Создайте копилку на общую мечту или личную цель — пополняйте и следите за прогрессом</p>
            <div style="margin-top:12px;">${addButton}</div>
          </section>`;
    }
    // В «Накоплено» копить уже нечего — кнопка создания только в «Копим».
    return (savingsView === "saved" ? "" : addButton) + list.map(savingItem).join("");
  }

  function renderSavingsBody() {
    return `
      ${renderSegment("savings", savingsView, [["saving", "Копим"], ["saved", "Накоплено"]], "is-sub")}
      <div id="savings-body">${renderSavingsList()}</div>
      ${archiveMoreHtml("savings", (appState.savings || []).length)}
    `;
  }

  // Сегмент-переключатель вида: те же кнопки, что в доке, но внутри вкладки.
  // data-action="seg-switch" обрабатывается общим делегированным кликом.
  function renderSegment(key, value, options, extraClass = "") {
    // 4+ вкладки («Дневник», «Наша пара») — плотный шаг: стандартные отступы
    // выталкивали бар за границу дисплея.
    const dense = options.length >= 4 ? " is-dense" : "";
    return `
      <div class="seg-switch${dense}${extraClass ? ` ${extraClass}` : ""}" data-switch="${key}" role="tablist">
        ${options.map(([id, label]) => `
          <button class="seg-switch-btn${id === value ? " is-active" : ""}" type="button" role="tab"
            aria-selected="${id === value}" data-action="seg-switch" data-switch="${key}" data-tab="${id}">${esc(label)}</button>
        `).join("")}
      </div>
    `;
  }

  // ------------------------------------------------------------------
  // Планы: вид «Планы» сегмента вкладки «Планы»
  // ------------------------------------------------------------------
  function renderTasksBody() {
    return `
      ${renderSegment("plans", plansView, [["open", "Предстоящие"], ["done", "Выполненные"]], "is-sub")}
      <div id="plans-body">${renderPlansList()}</div>
    `;
  }

  // Список сегмента «Планы»: ветки те же, что до появления переключателя,
  // «Завершённые» переехали из хвоста списка в отдельный вид.
  function renderPlansList() {
    const taskDisabledClass = partnerMissing() ? " is-disabled" : "";
    const doneTasks = sortByCompletedAt(mergedArchive("done_tasks", appState.completedTasks || []));
    if (plansView === "done") {
      if (!doneTasks.length) {
        return `<section class="card"><h3>Пока ничего не завершено</h3><p>Отметьте план выполненным — он переедет сюда</p></section>`;
      }
      return `
        <div class="section-head-inline"><h3>Завершённые · ${doneTasks.length}</h3></div>
        ${doneTasks.map(completedTaskItem).join("")}
        ${archiveMoreHtml("done_tasks", (appState.completedTasks || []).length)}
      `;
    }
    const openTasks = mergedArchive("tasks", sortByTaskDeadline(appState.tasks || []));
    let html = "";
    if (openTasks.length) {
      html += `<button class="primary full add-button${taskDisabledClass}" type="button" data-action="add-task">Добавить план</button>`;
      html += openTasks.map(taskItem).join("");
    } else if (!doneTasks.length) {
      html += `
        <section class="card">
          <h3>Всё впереди</h3>
          <p>Запишите идею свидания, поездки или общего дела</p>
          <div style="margin-top:12px;">
            <button class="primary full${taskDisabledClass}" type="button" data-action="add-task">Добавить план</button>
          </div>
        </section>
      `;
    } else {
      // Предстоящих нет, но в архиве есть завершённые: даём такую же карточку-
      // подсказку, как при полностью пустом списке, без «Всё впереди».
      html += `
        <section class="card">
          <h3>Нет предстоящих</h3>
          <p>Все планы выполнены — запишите новую идею или посмотрите завершённые</p>
          <div style="margin-top:12px;">
            <button class="primary full${taskDisabledClass}" type="button" data-action="add-task">Добавить план</button>
          </div>
        </section>
      `;
    }
    html += archiveMoreHtml("tasks", (appState.tasks || []).length);
    return html;
  }

  // ------------------------------------------------------------------
  // Даты: «Наши» и «Дни рождения» — один конвейер, два списка
  // ------------------------------------------------------------------
  // День рождения — та же запись dates с kind='birthday' и recurs=1, поэтому
  // приватность, отсчёт, календарь, сводки и экспорт работают без отдельной
  // таблицы. Здесь только делим список по виду.
  function datesOfKind(kind) {
    // PD-DATES-001: у каждого сегмента свой recent + свой архивный тип.
    const recent = kind === "birthday" ? (appState.birthdays || []) : (appState.dates || []);
    const type = kind === "birthday" ? "birthdays" : "dates";
    return mergedArchive(type, recent).filter((item) =>
      (item.kind === "birthday" ? "birthday" : "date") === kind
    );
  }

  function renderDatesBody() {
    if (datesView === "birthdays") {
      const rows = datesOfKind("birthday");
      const disabledClass = partnerMissing() ? " is-disabled" : "";
      if (!rows.length) {
        return `
          <section class="card">
            <h3>Чтобы не забыть</h3>
            <p>Добавьте день рождения близкого человека — напомним за 3 дня и в сам день</p>
            <div style="margin-top:12px;">
              <button class="primary full${disabledClass}" type="button" data-action="add-birthday">Добавить день рождения</button>
            </div>
          </section>
        `;
      }
      return `
        <button class="primary full add-button${disabledClass}" type="button" data-action="add-birthday">Добавить день рождения</button>
        ${rows.map(birthdayItem).join("")}
        ${archiveMoreHtml("birthdays", (appState.birthdays || []).length)}
      `;
    }
    // Порядок приходит отсортированным из /api/state (sortDateRows):
    // повторная сортировка с часовыми поясами на каждое сравнение не нужна.
    return renderListTab(datesOfKind("date"), "add-date", "Добавить дату", "Хочу запомнить", "Добавьте годовщину, день знакомства или важный праздник", dateItem)
      + archiveMoreHtml("dates", (appState.dates || []).length);
  }

  // ------------------------------------------------------------------
  // Дневник: записи и цитаты
  // ------------------------------------------------------------------

  // ------------------------------------------------------------------
  // Персональный менеджер паролей: WebCrypto AES-GCM + PBKDF2-SHA-256.
  // Мастер-пароль и DEK живут только в памяти вкладки; сервер получает
  // исключительно шифротекст и метаданные KDF.
  // ------------------------------------------------------------------
  const VAULT_KDF_ITERATIONS = 600000;
  function vaultBytesToB64(bytes) {
    let binary = "";
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let i = 0; i < view.length; i += 1) binary += String.fromCharCode(view[i]);
    return btoa(binary);
  }
  function vaultB64ToBytes(value) {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  function vaultRandomB64(length) {
    return vaultBytesToB64(crypto.getRandomValues(new Uint8Array(length)));
  }
  function vaultRecoveryKeyString() {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").replace(/(.{4})/g, "$1-").replace(/-$/, "");
  }
  async function vaultDeriveKek(secret, saltB64) {
    const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "PBKDF2", false, ["deriveKey"]);
    return crypto.subtle.deriveKey(
      { name: "PBKDF2", salt: vaultB64ToBytes(saltB64), iterations: VAULT_KDF_ITERATIONS, hash: "SHA-256" },
      material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]
    );
  }
  async function vaultEncryptBytes(key, bytes, aadText) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(aadText) }, key, bytes);
    return { iv: vaultBytesToB64(iv), ciphertext: vaultBytesToB64(new Uint8Array(cipher)) };
  }
  async function vaultDecryptBytes(key, ciphertextB64, ivB64, aadText) {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: vaultB64ToBytes(ivB64), additionalData: new TextEncoder().encode(aadText) }, key, vaultB64ToBytes(ciphertextB64));
    return new Uint8Array(plain);
  }
  function vaultOwnerId() {
    return Number(appState?.user?.tg_id || appState?.user?.id || 0) || "self";
  }
  function vaultWrapAad() { return `duoplan-vault:wrap:${vaultOwnerId()}:v1`; }
  function vaultRecoveryAad() { return `duoplan-vault:recovery:${vaultOwnerId()}:v1`; }
  function vaultEntryAad(vaultId, entryId, version) { return `duoplan-vault:entry:${vaultOwnerId()}:${vaultId}:${entryId}:v${version}`; }
  function vaultLock() {
    clearTimeout(vaultState.idleTimer);
    clearTimeout(vaultState.bgTimer);
    vaultState.dek = null;
    vaultState.records = [];
    vaultState.entries = [];
    vaultState.revealed = null;
    vaultState.editing = null;
    vaultState.saveError = "";
    documentsState.records = [];
    documentsState.loaded = false;
    documentsState.revealed = null;
    documentsState.editing = null;
    documentsState.attachments = {};
    vaultState.detailId = null;
    documentsState.detailId = null;
    if (vaultState.vault) vaultState.status = "locked";
  }
  function vaultTouch() {
    if (vaultState.status !== "unlocked") return;
    clearTimeout(vaultState.idleTimer);
    vaultState.idleTimer = setTimeout(() => {
      vaultLock();
      if (currentTab === "memories" && diaryView === "passwords") refreshVaultView();
    }, 5 * 60 * 1000);
  }
  function refreshVaultView() {
    const body = document.getElementById("diary-body");
    if (body && currentTab === "memories" && (diaryView === "passwords" || diaryView === "documents")) body.innerHTML = renderVaultBody();
    if (dialog?.open && vaultState.detailId) {
      const record = (vaultState.records || []).find((r) => r.id === vaultState.detailId);
      if (record) { dialogTitle.textContent = record.site || "Без названия"; dialogFields.innerHTML = renderVaultDetailFields(record); }
      else dialog.close();
    }
    if (dialog?.open && documentsState.detailId) {
      const doc = (documentsState.records || []).find((r) => r.id === documentsState.detailId);
      if (doc) { dialogTitle.textContent = doc.title || "Документ"; dialogFields.innerHTML = renderDocumentDetailFields(doc); }
      else dialog.close();
    }
  }
  async function vaultDecryptRecords() {
    const vault = vaultState.vault;
    if (!vault || !vaultState.dek) { vaultState.records = []; return; }
    const records = [];
    for (const entry of vaultState.entries || []) {
      try {
        const plain = await vaultDecryptBytes(vaultState.dek, entry.ciphertext, entry.iv, vaultEntryAad(vault.id, entry.id, entry.format_version));
        const parsed = JSON.parse(new TextDecoder().decode(plain));
        records.push({ id: entry.id, site: String(parsed.site || ""), url: String(parsed.url || ""), login: String(parsed.login || ""), password: String(parsed.password || ""), notes: String(parsed.notes || ""), created_at: entry.created_at, updated_at: entry.updated_at });
      } catch {
        records.push({ id: entry.id, site: "Не удалось расшифровать", url: "", login: "", password: "", notes: "", corrupt: true });
      }
    }
    vaultState.records = records;
  }
  async function loadVaultState(force = false) {
    if (vaultState.loading) return;
    if (!force && vaultState.status === "unlocked") return;
    vaultState.loading = true;
    vaultState.error = "";
    try {
      let all = [];
      let cursor = null;
      let meta = null;
      do {
        const data = await request(`/api/vault${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
        meta = data.vault;
        all = [...all, ...(data.entries || [])];
        cursor = data.next_cursor || null;
      } while (cursor);
      vaultState.vault = meta;
      vaultState.entries = all;
      vaultState.status = meta ? "locked" : "setup";
    } catch (error) {
      vaultState.error = apiErrorMessage(error);
      vaultState.status = vaultState.vault ? "locked" : "error";
    } finally {
      vaultState.loading = false;
    }
    if (vaultState.status === "unlocked") { await vaultDecryptRecords(); vaultTouch(); }
  }
  function renderVaultSetup() {
    return `<section class="card vault-card">
      <h2 class="vault-title">Хранилище паролей</h2>
      <p class="muted">Это личное хранилище: партнёр не видит его записи. Пароли шифруются на этом устройстве, мастер-пароль не отправляется на сервер.</p>
      <p class="muted">Используйте длинную парольную фразу, а не четырёхзначный PIN. При потере мастер-пароля и ключа восстановления расшифровать записи будет невозможно.</p>
      <label class="field"><span>Мастер-пароль</span><input id="vault-master" type="password" autocomplete="new-password" data-fmt="none" minlength="10"></label>
      <label class="field"><span>Повторите мастер-пароль</span><input id="vault-master2" type="password" autocomplete="new-password" data-fmt="none" minlength="10"></label>
      <p class="vault-error">${esc(vaultState.error || "")}</p>
      <button class="primary full" type="button" data-action="vault-setup">Создать хранилище</button>
    </section>`;
  }
  function renderVaultRecoveryKey() {
    return `<section class="card vault-card">
      <h2 class="vault-title">Ключ восстановления</h2>
      <p class="muted">Сохраните этот ключ в надёжном месте. Он показывается один раз и позволит восстановить доступ, если вы забудете мастер-пароль.</p>
      <textarea id="vault-recovery-key" class="vault-recovery-key" readonly rows="3">${esc(vaultState.recoveryKey || "")}</textarea>
      <button class="secondary full" type="button" data-action="vault-copy-recovery">Скопировать ключ</button>
      <label class="search-check"><input id="vault-recovery-saved" type="checkbox"> Я сохранил ключ восстановления</label>
      <button class="primary full" type="button" data-action="vault-recovery-done">Продолжить</button>
    </section>`;
  }
  function renderVaultLocked() {
    const recovery = Boolean(vaultState.vault?.recovery_enabled);
    return `<section class="card vault-card">
      <h2 class="vault-title">Хранилище паролей защищено</h2>
      <p class="muted">Введите мастер-пароль, чтобы разблокировать записи на этом устройстве.</p>
      <label class="field"><span>Мастер-пароль</span><input id="vault-unlock-master" type="password" autocomplete="current-password" data-fmt="none"></label>
      <p class="vault-error">${esc(vaultState.error || "")}</p>
      <button class="primary full" type="button" data-action="vault-unlock">Разблокировать</button>
      ${recovery ? `<details class="vault-recovery"><summary>Восстановление через ключ</summary><label class="field"><span>Ключ восстановления</span><input id="vault-recovery-input" type="text" autocomplete="off" data-fmt="none" placeholder="xxxx-xxxx-…"></label><button class="secondary full" type="button" data-action="vault-recover">Восстановить доступ</button></details>` : ""}
      <button class="secondary full" type="button" data-action="vault-reset">Сбросить хранилище</button>
    </section>`;
  }
  function renderVaultEntryForm() {
    const editing = vaultState.editing;
    const record = editing && editing.id ? vaultState.records.find((r) => r.id === editing.id) || {} : {};
    return `<section class="card vault-card">
      <h2 class="vault-title">${editing && editing.id ? "Изменить пароль" : "Новая запись"}</h2>
      <label class="field"><span>Название сайта или сервиса</span><input id="vault-site" type="text" data-fmt="none" value="${esc(record.site || "")}"></label>
      <label class="field"><span>Адрес сайта</span><input id="vault-url" type="url" data-fmt="none" value="${esc(record.url || "")}"></label>
      <label class="field"><span>Логин или email</span><input id="vault-login" type="text" data-fmt="none" value="${esc(record.login || "")}"></label>
      <label class="field"><span>Пароль</span><input id="vault-password" type="text" data-fmt="none" value="${esc(record.password || "")}"></label>
      <label class="field"><span>Заметки</span><textarea id="vault-notes" rows="3" data-fmt="none">${esc(record.notes || "")}</textarea></label>
      <p class="vault-error">${esc(vaultState.saveError || "")}</p>
      <button class="primary full" type="button" data-action="vault-save">Сохранить</button>
      <button class="secondary full" type="button" data-action="vault-cancel-edit">Отмена</button>
    </section>`;
  }
  function renderVaultDetailFields(record) {
    const revealed = vaultState.revealed === record.id;
    const passwordText = revealed ? esc(record.password) : "••••••••••";
    return `<div class="vault-detail">
      ${record.url ? `<p class="vault-muted">${esc(record.url)}</p>` : ""}
      <div class="secret-row"><span class="secret-row-label">Логин</span><span class="secret-row-value">${esc(record.login || "—")}</span>
        <button class="icon-btn" type="button" data-action="vault-copy" data-copy-field="login" data-id="${esc(record.id)}" aria-label="Скопировать логин">${COPY_ICON}</button></div>
      <div class="secret-row"><span class="secret-row-label">Пароль</span><span class="secret-row-value is-password">${passwordText}</span>
        <button class="icon-btn" type="button" data-action="vault-reveal" data-id="${esc(record.id)}" aria-label="${revealed ? "Скрыть пароль" : "Показать пароль"}">${revealed ? EYE_OFF_ICON : EYE_ICON}</button>
        <button class="icon-btn" type="button" data-action="vault-copy" data-copy-field="password" data-id="${esc(record.id)}" aria-label="Скопировать пароль">${COPY_ICON}</button></div>
      ${record.notes ? `<p class="vault-muted">${esc(record.notes)}</p>` : ""}
    </div>`;
  }
  function renderVaultList() {
    const cards = (vaultState.records || []).map((record) => {
      const actions = itemActions([
        itemActionButton({ action: "vault-edit", id: record.id, label: "Редактировать", icon: EDIT_ICON }),
        itemActionButton({ action: "vault-delete", id: record.id, label: "Удалить", icon: DELETE_ICON })
      ].join("\n        "));
      return `<article class="card vault-entry" data-action="vault-open" data-id="${esc(record.id)}" role="button" tabindex="0" aria-label="Открыть пароль ${esc(record.site || "")}">
        <div class="item-row">
          <div class="item-main">
            <h3 class="item-title">${esc(record.site || "Без названия")}</h3>
            ${record.url ? `<p class="vault-muted">${esc(record.url)}</p>` : ""}
          </div>
          ${actions}
        </div>
      </article>`;
    }).join("");
    return `<section class="vault-head"><h2 class="vault-title">Мои пароли</h2>
      <div class="vault-actions"><button class="primary" type="button" data-action="vault-add">Добавить</button><button class="secondary" type="button" data-action="vault-lock">Заблокировать</button></div></section>
      ${vaultState.editing ? renderVaultEntryForm() : ""}
      ${cards || '<section class="card"><p class="muted">Записей пока нет. Добавьте первый пароль.</p></section>'}`;
  }

  function renderVaultBody() {
    if (vaultState.status === "idle" || (vaultState.status === "loading" && !vaultState.vault)) {
      if (!vaultState.loading) void loadVaultState().then(() => refreshVaultView());
      return '<section class="card"><p class="muted">Загружаем хранилище…</p></section>';
    }
    if (vaultState.status === "recovery-key") return renderVaultRecoveryKey();
    if (vaultState.status === "setup") return renderVaultSetup();
    if (vaultState.status === "locked") return renderVaultLocked();
    if (vaultState.status === "unlocked") return diaryView === "documents" ? renderDocumentsBody() : renderVaultList();
    return `<section class="card"><h3>Не удалось открыть хранилище</h3><p class="muted">${esc(vaultState.error || "Ошибка сети")}</p><button class="secondary full" type="button" data-action="vault-retry">Повторить</button></section>`;
  }
  async function vaultSetupSubmit() {
    const master = document.getElementById("vault-master")?.value || "";
    const master2 = document.getElementById("vault-master2")?.value || "";
    if (master.length < 10) { vaultState.error = "Мастер-пароль должен быть не короче 10 символов"; refreshVaultView(); return; }
    if (master !== master2) { vaultState.error = "Пароли не совпадают"; refreshVaultView(); return; }
    try {
      const dekRaw = crypto.getRandomValues(new Uint8Array(32));
      const dek = await crypto.subtle.importKey("raw", dekRaw, "AES-GCM", true, ["encrypt", "decrypt"]);
      const salt = vaultRandomB64(16);
      const kek = await vaultDeriveKek(master, salt);
      const wrapped = await vaultEncryptBytes(kek, dekRaw, vaultWrapAad());
      const recoveryKey = vaultRecoveryKeyString();
      const recoveryKek = await vaultDeriveKek(recoveryKey.replace(/-/g, ""), salt);
      const recoveryWrapped = await vaultEncryptBytes(recoveryKek, dekRaw, vaultRecoveryAad());
      const data = await request("/api/vault/setup", { method: "POST", body: {
        kdf_algorithm: "PBKDF2-SHA256", kdf_parameters: { iterations: VAULT_KDF_ITERATIONS, hash: "SHA-256" }, salt,
        wrapped_dek: wrapped.ciphertext, wrap_iv: wrapped.iv,
        recovery_wrapped_dek: recoveryWrapped.ciphertext, recovery_iv: recoveryWrapped.iv, format_version: 1
      } });
      vaultState.vault = data.vault;
      vaultState.dek = dek;
      vaultState.entries = [];
      vaultState.records = [];
      vaultState.recoveryKey = recoveryKey;
      vaultState.status = "recovery-key";
      vaultState.error = "";
    } catch (error) {
      vaultState.error = apiErrorMessage(error);
    }
    refreshVaultView();
  }
  async function vaultUnlockSubmit() {
    const master = document.getElementById("vault-unlock-master")?.value || "";
    try {
      const vault = vaultState.vault;
      const kek = await vaultDeriveKek(master, vault.salt);
      const dekRaw = await vaultDecryptBytes(kek, vault.wrapped_dek, vault.wrap_iv, vaultWrapAad());
      vaultState.dek = await crypto.subtle.importKey("raw", dekRaw, "AES-GCM", true, ["encrypt", "decrypt"]);
      await vaultDecryptRecords();
      vaultState.status = "unlocked";
      vaultState.error = "";
      vaultTouch();
      if (diaryView === "documents") { documentsState.loaded = false; await loadDocuments(); }
      if (diaryView === "documents") { documentsState.loaded = false; await loadDocuments(); }
    } catch {
      vaultState.error = "Неверный пароль";
    }
    refreshVaultView();
  }
  async function vaultRecoverSubmit() {
    const recoveryKey = (document.getElementById("vault-recovery-input")?.value || "").trim().replace(/-/g, "");
    try {
      const vault = vaultState.vault;
      const recoveryKek = await vaultDeriveKek(recoveryKey, vault.salt);
      const dekRaw = await vaultDecryptBytes(recoveryKek, vault.recovery_wrapped_dek, vault.recovery_iv, vaultRecoveryAad());
      vaultState.dek = await crypto.subtle.importKey("raw", dekRaw, "AES-GCM", true, ["encrypt", "decrypt"]);
      await vaultDecryptRecords();
      vaultState.status = "unlocked";
      vaultState.error = "";
      vaultTouch();
    } catch {
      vaultState.error = "Не удалось восстановить доступ: проверьте ключ";
    }
    refreshVaultView();
  }
  async function vaultSaveEntry() {
    const editing = vaultState.editing;
    const id = editing && editing.id ? editing.id : "e_" + crypto.randomUUID();
    const record = {
      site: (document.getElementById("vault-site")?.value || "").trim(),
      url: (document.getElementById("vault-url")?.value || "").trim(),
      login: (document.getElementById("vault-login")?.value || "").trim(),
      password: document.getElementById("vault-password")?.value || "",
      notes: (document.getElementById("vault-notes")?.value || "").trim()
    };
    if (!record.site && !record.login) { vaultState.saveError = "Укажите название сайта или логин"; refreshVaultView(); return; }
    try {
      const formatVersion = 1;
      const payload = await vaultEncryptBytes(vaultState.dek, new TextEncoder().encode(JSON.stringify(record)), vaultEntryAad(vaultState.vault.id, id, formatVersion));
      const body = { ciphertext: payload.ciphertext, iv: payload.iv, format_version: formatVersion };
      if (editing && editing.id) await request(`/api/vault/entries/${encodeURIComponent(id)}`, { method: "PATCH", body });
      else await request("/api/vault/entries", { method: "POST", body: { ...body, id } });
      const data = await request("/api/vault?limit=100");
      vaultState.entries = data.entries || [];
      await vaultDecryptRecords();
      vaultState.editing = null;
      vaultState.saveError = "";
      vaultTouch();
    } catch (error) {
      vaultState.saveError = apiErrorMessage(error);
    }
    refreshVaultView();
  }
  async function vaultHandleAction(action, btn) {
    if (action === "vault-open") { openVaultItem(btn.dataset.id); return; }
    if (action === "vault-setup") return vaultSetupSubmit();
    if (action === "vault-recovery-done") {
      if (!document.getElementById("vault-recovery-saved")?.checked) { showToast("Подтвердите, что ключ сохранён"); return; }
      vaultState.recoveryKey = null; vaultState.status = "unlocked"; if (diaryView === "documents") { documentsState.loaded = false; await loadDocuments(); } refreshVaultView(); vaultTouch(); return;
    }
    if (action === "vault-copy-recovery") { await navigator.clipboard.writeText(vaultState.recoveryKey || ""); showToast("Ключ восстановления скопирован"); return; }
    if (action === "vault-unlock") return vaultUnlockSubmit();
    if (action === "vault-recover") return vaultRecoverSubmit();
    if (action === "vault-retry") { vaultState.status = "idle"; refreshVaultView(); return; }
    if (action === "vault-lock") { vaultLock(); refreshVaultView(); return; }
    if (action === "vault-add") { vaultState.editing = {}; vaultState.saveError = ""; refreshVaultView(); return; }
    if (action === "vault-cancel-edit") { vaultState.editing = null; vaultState.saveError = ""; refreshVaultView(); return; }
    if (action === "vault-save") return vaultSaveEntry();
    if (action === "vault-edit") { vaultState.editing = { id: btn.dataset.id }; vaultState.saveError = ""; refreshVaultView(); return; }
    if (action === "vault-delete") {
      const id = btn.dataset.id;
      if (!confirm("Удалить эту запись пароля?")) return;
      try { await request(`/api/vault/entries/${encodeURIComponent(id)}`, { method: "DELETE" }); vaultState.entries = vaultState.entries.filter((e) => e.id !== id); await vaultDecryptRecords(); } catch (error) { showToast(apiErrorMessage(error)); }
      refreshVaultView(); vaultTouch(); return;
    }
    if (action === "vault-reveal") { vaultState.revealed = vaultState.revealed === btn.dataset.id ? null : btn.dataset.id; refreshVaultView(); vaultTouch(); return; }
    if (action === "vault-copy") {
      const record = vaultState.records.find((r) => r.id === btn.dataset.id);
      const field = btn.dataset.copyField;
      if (!record || !["site", "login", "password"].includes(field)) return;
      try { await navigator.clipboard.writeText(String(record[field] || "")); showToast("Скопировано. Значение может остаться в буфере обмена"); } catch { showToast("Не удалось скопировать"); }
      vaultTouch(); return;
    }
    if (action === "vault-reset") {
      if (!confirm("Сбросить хранилище? Все зашифрованные записи будут удалены без возможности восстановления.")) return;
      if (!confirm("Точно сбросить? Старые пароли восстановить не получится.")) return;
      try { await request("/api/vault/reset", { method: "POST", body: { confirm: true } }); vaultLock(); vaultState.vault = null; vaultState.status = "setup"; } catch (error) { showToast(apiErrorMessage(error)); }
      refreshVaultView(); return;
    }
  }


  const DOCUMENT_TYPES = {
    passport_ru: { label: "Паспорт РФ", title: "Паспорт РФ", fields: [["series","Серия",true],["number","Номер",true],["issued_by","Кем выдан",false],["issued_at","Дата выдачи",false],["department_code","Код подразделения",true],["birth_date","Дата рождения",false],["birth_place","Место рождения",false],["registration","Прописка",false]] },
    birth_cert: { label: "Свидетельство о рождении", title: "Свидетельство о рождении", fields: [["series","Серия",true],["number","Номер",true],["issued_by","Кем выдано",false],["issued_at","Дата выдачи",false],["child_name","Имя ребёнка",false],["birth_date","Дата рождения",false]] },
    inn: { label: "ИНН", title: "ИНН", fields: [["inn_number","Номер ИНН",true],["full_name","ФИО",false]] },
    snils: { label: "СНИЛС", title: "СНИЛС", fields: [["snils_number","Номер СНИЛС",true],["full_name","ФИО",false]] },
    driver_license: { label: "Водительское удостоверение", title: "Водительское удостоверение", fields: [["series","Серия",true],["number","Номер",true],["issued_at","Дата выдачи",false],["expires_at","Действует до",false],["categories","Категории",false]] },
    intl_passport: { label: "Загранпаспорт", title: "Загранпаспорт", fields: [["series","Серия",true],["number","Номер",true],["issued_at","Дата выдачи",false],["expires_at","Действует до",false]] },
    medical_policy: { label: "Полис ОМС/ДМС", title: "Полис", fields: [["policy_number","Номер полиса",true],["company","Страховая компания",false],["expires_at","Действует до",false]] },
    vehicle_sts: { label: "СТС", title: "СТС", fields: [["series","Серия",true],["number","Номер",true],["plate","Госномер",true],["vin","VIN",true]] },
    vehicle_pts: { label: "ПТС / ЭПТС", title: "ПТС / ЭПТС", fields: [["series","Серия",true],["number","Номер",true],["vin","VIN",true]] },
    education: { label: "Диплом / аттестат", title: "Диплом / аттестат", fields: [["series","Серия",true],["number","Номер",true],["institution","Учебное заведение",false],["issued_at","Дата выдачи",false]] },
    military: { label: "Военный билет", title: "Военный билет", fields: [["series","Серия",true],["number","Номер",true],["issued_by","Кем выдан",false]] },
    other: { label: "Другое", title: "Документ", fields: [["number","Номер",true],["issued_by","Кем выдан",false],["issued_at","Дата выдачи",false]] }
  };
  function documentAad(vaultId, entryId, version) { return `duoplan-vault:document:${vaultOwnerId()}:${vaultId}:${entryId}:v${version}`; }
  async function loadDocuments() {
    if (documentsState.loading || !vaultState.vault || !vaultState.dek) return;
    documentsState.loading = true;
    documentsState.error = "";
    try {
      let all = [], cursor = null;
      do {
        const data = await request(`/api/documents${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
        all = [...all, ...(data.items || [])];
        cursor = data.next_cursor || null;
      } while (cursor);
      const records = [];
      for (const entry of all) {
        try {
          const plain = await vaultDecryptBytes(vaultState.dek, entry.ciphertext, entry.iv, documentAad(vaultState.vault.id, entry.id, entry.format_version));
          const parsed = JSON.parse(new TextDecoder().decode(plain));
          records.push({ id: entry.id, type_key: entry.type_key, title: String(parsed.title || DOCUMENT_TYPES[entry.type_key]?.label || "Документ"), fields: Array.isArray(parsed.fields) ? parsed.fields : [], notes: String(parsed.notes || ""), created_at: entry.created_at, updated_at: entry.updated_at });
        } catch {
          records.push({ id: entry.id, type_key: entry.type_key, title: "Не удалось расшифровать документ", fields: [], notes: "", corrupt: true });
        }
      }
      documentsState.records = records;
      documentsState.loaded = true;
      for (const doc of records) {
        try { const att = await request(`/api/documents/${encodeURIComponent(doc.id)}/attachments`); documentsState.attachments[doc.id] = att.items || []; } catch { documentsState.attachments[doc.id] = []; }
      }
    } catch (error) {
      documentsState.error = apiErrorMessage(error);
    } finally {
      documentsState.loading = false;
    }
  }
  function renderDocumentForm() {
    const editing = documentsState.editing;
    const record = editing && editing.id ? documentsState.records.find((r) => r.id === editing.id) || {} : {};
    const typeKey = editing?.type_key || record.type_key || "passport_ru";
    const type = DOCUMENT_TYPES[typeKey] || DOCUMENT_TYPES.other;
    const fieldInputs = type.fields.map(([key, label]) => {
      const existing = (record.fields || []).find((f) => f.key === key);
      return `<label class="field"><span>${esc(label)}</span><input id="doc-field-${esc(key)}" type="text" data-fmt="none" value="${esc(existing?.value || "")}"></label>`;
    }).join("");
    const typeOptions = Object.entries(DOCUMENT_TYPES).map(([key, item]) => `<option value="${key}"${key === typeKey ? " selected" : ""}>${esc(item.label)}</option>`).join("");
    return `<section class="card vault-card">
      <h2 class="vault-title">${editing && editing.id ? "Изменить документ" : "Новый документ"}</h2>
      <label class="field"><span>Тип документа</span><select id="doc-type"${editing && editing.id ? " disabled" : ""}>${typeOptions}</select></label>
      <label class="field"><span>Название карточки</span><input id="doc-title" type="text" data-fmt="none" value="${esc(record.title || type.title)}"></label>
      ${fieldInputs}
      <label class="field"><span>Заметки</span><textarea id="doc-notes" rows="3" data-fmt="none">${esc(record.notes || "")}</textarea></label>
      <p class="vault-error">${esc(documentsState.saveError || "")}</p>
      <button class="primary full" type="button" data-action="documents-save">Сохранить</button>
      <button class="secondary full" type="button" data-action="documents-cancel">Отмена</button>
    </section>`;
  }
  function renderDocumentDetailFields(doc) {
    const type = DOCUMENT_TYPES[doc.type_key] || DOCUMENT_TYPES.other;
    const fields = (doc.fields || []).filter((f) => f.value).map((field) => {
      const secret = Boolean(field.secret);
      const open = documentsState.revealed === doc.id + ":" + field.key;
      const value = secret && !open ? "••••••••" : field.value;
      return `<div class="secret-row"><span class="secret-row-label">${esc(field.label || field.key)}</span><span class="secret-row-value${secret ? " is-password" : ""}">${esc(value)}</span>
        ${secret ? `<button class="icon-btn" type="button" data-action="documents-reveal" data-id="${esc(doc.id)}" data-field="${esc(field.key)}" aria-label="${open ? "Скрыть значение" : "Показать значение"}">${open ? EYE_OFF_ICON : EYE_ICON}</button>` : ""}
        <button class="icon-btn" type="button" data-action="documents-copy" data-id="${esc(doc.id)}" data-field="${esc(field.key)}" aria-label="Скопировать ${esc(field.label || field.key)}">${COPY_ICON}</button></div>`;
    }).join("");
    const attachments = documentsState.attachments[doc.id] || [];
    const files = attachments.map((file) => `<div class="secret-row"><span class="secret-row-value">${esc(file.filename)}</span><button class="icon-btn" type="button" data-action="documents-download" data-id="${esc(doc.id)}" data-att="${Number(file.id)}" aria-label="Скачать ${esc(file.filename)}">${DOWNLOAD_ICON}</button><button class="icon-btn" type="button" data-action="documents-delete-att" data-id="${esc(doc.id)}" data-att="${Number(file.id)}" aria-label="Удалить вложение ${esc(file.filename)}">${DELETE_ICON}</button></div>`).join("");
    return `<div class="vault-detail">
      <span class="day-chip">${esc(type.label)}</span>
      ${fields || '<p class="vault-muted">Поля не заполнены</p>'}
      ${doc.notes ? `<p class="vault-muted">${esc(doc.notes)}</p>` : ""}
      ${files}
    </div>`;
  }
  function renderDocumentsBody() {
    if (!documentsState.loaded && !documentsState.loading) { void loadDocuments().then(() => refreshVaultView()); return '<section class="card"><p class="muted">Загружаем документы…</p></section>'; }
    if (documentsState.error) return `<section class="card"><h3>Не удалось загрузить документы</h3><p class="muted">${esc(documentsState.error)}</p><button class="secondary full" type="button" data-action="documents-retry">Повторить</button></section>`;
    if (documentsState.loading) return '<section class="card"><p class="muted">Загружаем документы…</p></section>';
    const cards = (documentsState.records || []).map((doc) => {
      const type = DOCUMENT_TYPES[doc.type_key] || DOCUMENT_TYPES.other;
      const actions = itemActions([
        itemActionButton({ action: "documents-edit", id: doc.id, label: "Редактировать", icon: EDIT_ICON }),
        itemActionButton({ action: "documents-attach", id: doc.id, label: "Прикрепить файл", icon: PAPERCLIP_ICON }),
        itemActionButton({ action: "documents-delete", id: doc.id, label: "Удалить", icon: DELETE_ICON })
      ].join("\n        "));
      return `<article class="card vault-entry" data-action="documents-open" data-id="${esc(doc.id)}" role="button" tabindex="0" aria-label="Открыть документ ${esc(doc.title)}">
        <div class="item-row">
          <div class="item-main">
            <div class="vault-entry-head"><h3 class="item-title">${esc(doc.title)}</h3><span class="day-chip">${esc(type.label)}</span></div>
          </div>
          ${actions}
        </div>
      </article>`;
    }).join("");
    return `<section class="vault-head"><h2 class="vault-title">Мои документы</h2>
      <div class="vault-actions"><button class="primary" type="button" data-action="documents-add">Добавить</button><button class="secondary" type="button" data-action="vault-lock">Заблокировать</button></div></section>
      ${documentsState.editing ? renderDocumentForm() : ""}
      ${cards || '<section class="card"><p class="muted">Документов пока нет. Добавьте первый документ.</p></section>'}`;
  }
  function openVaultItem(id) {
    const record = (vaultState.records || []).find((r) => r.id === id);
    if (!record) { showToast("Запись не найдена. Обновите хранилище."); return; }
    vaultState.detailId = id;
    documentsState.detailId = null;
    openDialog({ title: record.site || "Без названия", fields: renderVaultDetailFields(record), submitLabel: null });
  }
  function openDocumentItem(id) {
    const doc = (documentsState.records || []).find((r) => r.id === id);
    if (!doc) { showToast("Документ не найден. Обновите список."); return; }
    documentsState.detailId = id;
    vaultState.detailId = null;
    openDialog({ title: doc.title || "Документ", fields: renderDocumentDetailFields(doc), submitLabel: null });
  }

  async function documentsSave() {
    const editing = documentsState.editing;
    const id = editing && editing.id ? editing.id : "d_" + crypto.randomUUID();
    const typeKey = editing && editing.id ? (documentsState.records.find((r) => r.id === id)?.type_key || "other") : (document.getElementById("doc-type")?.value || "other");
    const type = DOCUMENT_TYPES[typeKey] || DOCUMENT_TYPES.other;
    const fields = type.fields.map(([key, label, secret]) => ({ key, label, secret: Boolean(secret), value: document.getElementById("doc-field-" + key)?.value || "" })).filter((f) => f.value);
    const record = { title: (document.getElementById("doc-title")?.value || type.title).trim() || type.title, fields, notes: (document.getElementById("doc-notes")?.value || "").trim() };
    if (typeKey === "other" && !record.title) { documentsState.saveError = "Введите название документа."; refreshVaultView(); return; }
    try {
      const formatVersion = 1;
      const payload = await vaultEncryptBytes(vaultState.dek, new TextEncoder().encode(JSON.stringify(record)), documentAad(vaultState.vault.id, id, formatVersion));
      const body = { type_key: typeKey, ciphertext: payload.ciphertext, iv: payload.iv, format_version: formatVersion };
      if (editing && editing.id) await request(`/api/documents/${encodeURIComponent(id)}`, { method: "PATCH", body });
      else await request("/api/documents", { method: "POST", body: { ...body, id } });
      documentsState.loaded = false;
      await loadDocuments();
      documentsState.editing = null;
      documentsState.saveError = "";
      vaultTouch();
    } catch (error) { documentsState.saveError = apiErrorMessage(error); }
    refreshVaultView();
  }
  async function documentsUploadFile(docId, file) {
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) { showToast("Файл больше 8 МБ. Выберите файл меньше — или сохраните скан в PDF меньшего размера."); return; }
    try {
      const data = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(",")[1] || ""); reader.onerror = () => reject(new Error("read")); reader.readAsDataURL(file); });
      const ext = (file.name.split(".").pop() || "").toLowerCase();
      const result = await request(`/api/documents/${encodeURIComponent(docId)}/attachments`, { method: "POST", body: { filename: file.name, extension: ext, mime_type: file.type || "application/octet-stream", data } });
      documentsState.attachments[docId] = [...(documentsState.attachments[docId] || []), result.item];
      showToast("Файл прикреплён");
    } catch (error) { showToast(apiErrorMessage(error)); }
    refreshVaultView();
  }
  async function documentsHandleAction(action, btn) {
    if (action === "documents-open") { openDocumentItem(btn.dataset.id); return; }
    if (action === "documents-retry") { documentsState.loaded = false; documentsState.error = ""; refreshVaultView(); return; }
    if (action === "documents-add") { documentsState.editing = {}; documentsState.saveError = ""; refreshVaultView(); return; }
    if (action === "documents-cancel") { documentsState.editing = null; documentsState.saveError = ""; refreshVaultView(); return; }
    if (action === "documents-save") return documentsSave();
    if (action === "documents-attach") { const input = document.createElement("input"); input.type = "file"; input.onchange = () => documentsUploadFile(btn.dataset.id, input.files?.[0]); input.click(); return; }
    if (action === "documents-edit") { const doc = documentsState.records.find((d) => d.id === btn.dataset.id); documentsState.editing = { id: btn.dataset.id, type_key: doc?.type_key }; documentsState.saveError = ""; refreshVaultView(); return; }
    if (action === "documents-reveal") { const key = btn.dataset.id + ":" + btn.dataset.field; documentsState.revealed = documentsState.revealed === key ? null : key; refreshVaultView(); return; }
    if (action === "documents-copy") { const doc = documentsState.records.find((d) => d.id === btn.dataset.id); const field = doc?.fields?.find((f) => f.key === btn.dataset.field); if (!field) return; try { await navigator.clipboard.writeText(String(field.value || "")); showToast("Скопировано. Значение может остаться в буфере обмена"); } catch { showToast("Не удалось скопировать"); } return; }
    if (action === "documents-delete") { if (!confirm("Удалить документ и все его вложения?")) return; try { await request(`/api/documents/${encodeURIComponent(btn.dataset.id)}`, { method: "DELETE" }); documentsState.records = documentsState.records.filter((d) => d.id !== btn.dataset.id); delete documentsState.attachments[btn.dataset.id]; } catch (error) { showToast(apiErrorMessage(error)); } refreshVaultView(); return; }
    if (action === "documents-delete-att") { try { await request(`/api/documents/${encodeURIComponent(btn.dataset.id)}/attachments/${Number(btn.dataset.att)}`, { method: "DELETE" }); documentsState.attachments[btn.dataset.id] = (documentsState.attachments[btn.dataset.id] || []).filter((f) => Number(f.id) !== Number(btn.dataset.att)); } catch (error) { showToast(apiErrorMessage(error)); } refreshVaultView(); return; }
    if (action === "documents-download") { try { const data = await request(`/api/documents/${encodeURIComponent(btn.dataset.id)}/attachments/${Number(btn.dataset.att)}/file`); const bytes = vaultB64ToBytes(data.data || ""); const blob = new Blob([bytes], { type: data.mime_type || "application/octet-stream" }); const url = URL.createObjectURL(blob); const a = document.createElement("a"); a.href = url; a.download = data.filename || "document"; a.click(); setTimeout(() => URL.revokeObjectURL(url), 5000); } catch (error) { showToast(apiErrorMessage(error)); } return; }
  }

  function renderMemoriesBody() {
    if (memoriesView === "quotes") {
      const quotes = mergedArchive("quotes", appState.quotes || []);
      return renderListTab(quotes, "add-quote", "Добавить цитату", "Ни одной цитаты", "Сохраните фразу партнёра, которая зацепила или показалось смешной", quoteItem)
        + archiveMoreHtml("quotes", (appState.quotes || []).length);
    }
    if (memoriesView === "health") {
      // Личный журнал препаратов: загружается один раз, при переключении вида.
      if (!healthState && !healthBusy) loadHealth();
      return renderHealthBody();
    }
    if (memoriesView === "contacts") {
      // Телефонная книга: живёт в пространстве пары, у каждого партнёра свой список.
      if (partnerMissing()) {
        return `<section class="card"><p class="eyebrow">Контакты</p><h3>Пока недоступно</h3><p>Контакты живут в пространстве пары — сначала добавьте партнёра.</p></section>`;
      }
      if (!contactsState && !contactsBusy) loadContacts();
      return renderContactsBody();
    }
    // Под-бар «Воспоминания / Заметки» появляется только в виде «Записи»,
    // как внутренний бар «Предстоящие / Выполненные» у планов.
    return `
      ${renderSegment("diary", diaryView, [["memories", "Воспоминания"], ["notes", "Заметки"], ["passwords", "Пароли"], ["documents", "Документы"]], "is-sub")}
      <div id="diary-body">${diaryView === "passwords" || diaryView === "documents" ? renderVaultBody() : diaryView === "notes" ? renderNotesBody() : renderMemoriesList()}</div>
    `;
  }


  function escRegExp(value) { return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

  function searchFilterSummary() {
    return searchState.tags.length + searchState.kinds.length + searchState.exts.length;
  }

  function renderSearchResults() {
    if (searchState.loading && !searchState.items.length) return '<section class="card"><p class="muted">Ищем по всему дневнику…</p></section>';
    if (searchState.error) return `<section class="card"><h3>Не удалось выполнить поиск</h3><p class="muted">${esc(searchState.error)}</p><button class="secondary full" type="button" data-action="search-retry">Повторить</button></section>`;
    if (!searchState.items.length) return '<section class="card"><h3>Ничего не найдено</h3><p class="muted">Попробуйте изменить запрос или фильтры.</p></section>';
    const cards = searchState.items.map((item) => {
      const tagsHtml = typeof tagChipsHtml === "function" ? tagChipsHtml(item.tags || []) : "";
      const attachments = (item.attachments || []).map((entry) => `<span class="day-chip is-muted">${esc(entry.filename || entry.extension)} · ${esc(entry.extension)}</span>`).join(" ");
      const highlighted = esc(item.snippet || "").replace(new RegExp(escRegExp(searchState.q.trim()), "gi"), (m) => `<mark>${m}</mark>`);
      return `<article class="card memory-card search-result" data-action="open-memory" data-id="${Number(item.id)}" role="button" tabindex="0" aria-label="Открыть воспоминание">
        <div class="item-main">
          <h3 class="item-title">${renderRichText(item.title || "Без названия")}</h3>
          <div class="item-meta"><span class="day-chip is-muted">${esc(formatDay(item.day))}</span></div>
          ${tagsHtml}
          <p class="search-snippet">${searchState.q.trim() ? highlighted : esc(item.snippet || "")}</p>
          ${attachments ? `<div class="search-attachments">${attachments}</div>` : ""}
        </div>
      </article>`;
    }).join("");
    return cards + (searchState.hasMore ? '<button class="secondary full" type="button" data-action="search-more">Показать ещё</button>' : "");
  }

  function renderSearchPanel() {
    const tags = searchState.tagsList || [];
    const tagBoxes = tags.length ? tags.map((tag) => `<label class="search-check"><input type="checkbox" data-search-tag="${Number(tag.id)}"${searchState.tags.includes(Number(tag.id)) ? " checked" : ""}> ${esc(tag.label)}</label>`).join("") : '<span class="muted">Тегов пока нет</span>';
    const kindLabels = [["photo", "Фото"], ["document", "Документы"], ["video", "Видео"]];
    const kinds = kindLabels.map(([value, label]) => `<label class="search-check"><input type="checkbox" data-search-kind="${value}"${searchState.kinds.includes(value) ? " checked" : ""}> ${label}</label>`).join("");
    const exts = ["jpg", "png", "webp", "gif", "heic", "pdf", "txt", "csv", "rtf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "mp4", "webm"];
    const extOptions = exts.map((ext) => `<option value="${ext}"${searchState.exts.includes(ext) ? " selected" : ""}>${ext}</option>`).join("");
    return `<section class="search-panel" aria-label="Поиск по дневнику">
      <div class="search-head"><h2 class="search-title">Поиск по дневнику</h2><button class="glass-btn search-close" type="button" data-action="search-close" aria-label="Закрыть поиск">×</button></div>
      <label class="field"><span>Текст</span><input id="search-query" type="search" data-fmt="none" placeholder="Название или текст воспоминания" value="${esc(searchState.q)}"></label>
      <div class="search-row">
        <label class="field"><span>Искать</span><select id="search-scope"><option value="all"${searchState.scope === "all" ? " selected" : ""}>Везде</option><option value="title"${searchState.scope === "title" ? " selected" : ""}>Только в названии</option></select></label>
        <label class="field"><span>Сортировка</span><select id="search-sort"><option value="date"${searchState.sort === "date" ? " selected" : ""}>По дате</option><option value="title"${searchState.sort === "title" ? " selected" : ""}>По названию</option></select></label>
        <label class="field"><span>Порядок</span><select id="search-dir"><option value="desc"${searchState.dir === "desc" ? " selected" : ""}>По убыванию</option><option value="asc"${searchState.dir === "asc" ? " selected" : ""}>По возрастанию</option></select></label>
      </div>
      <div class="search-row">
        <label class="field"><span>С даты</span><input id="search-from" type="date" value="${esc(searchState.from)}"></label>
        <label class="field"><span>По дату</span><input id="search-to" type="date" value="${esc(searchState.to)}"></label>
      </div>
      <label class="field"><span>Расширения файлов</span><select id="search-ext" multiple size="4">${extOptions}</select></label>
      <label class="field"><span>Вложения</span><select id="search-attachments"><option value=""${searchState.hasAttachments === "" ? " selected" : ""}>Все воспоминания</option><option value="with"${searchState.hasAttachments === "with" ? " selected" : ""}>С файлами</option><option value="without"${searchState.hasAttachments === "without" ? " selected" : ""}>Без файлов</option></select></label>
      <div class="search-filters"><div class="search-filter-group"><span class="search-label">Вид вложений</span><div class="search-checks">${kinds}</div></div>
      <div class="search-filter-group"><span class="search-label">Теги</span><div class="search-checks">${tagBoxes}</div></div></div>
      <div id="search-results" aria-live="polite">${renderSearchResults()}</div>
    </section>`;
  }

  function updateSearchResultsOnly() {
    const box = document.getElementById("search-results");
    if (box) box.innerHTML = renderSearchResults();
  }

  async function runSearch(append = false) {
    if (!searchState.open) return null;
    if (!append) { searchState.cursor = null; searchState.items = []; }
    searchState.loading = true;
    searchState.error = "";
    updateSearchResultsOnly();
    const seq = ++searchState.seq;
    const params = new URLSearchParams();
    if (searchState.q.trim()) params.set("q", searchState.q.trim());
    if (searchState.scope === "title") params.set("scope", "title");
    if (searchState.from) params.set("from", searchState.from);
    if (searchState.to) params.set("to", searchState.to);
    if (searchState.tags.length) params.set("tags", searchState.tags.join(","));
    if (searchState.kinds.length) params.set("kind", searchState.kinds.join(","));
    if (searchState.exts.length) params.set("ext", searchState.exts.join(","));
    if (searchState.hasAttachments) params.set("has_attachments", searchState.hasAttachments);
    params.set("sort", searchState.sort);
    params.set("dir", searchState.dir);
    if (append && searchState.cursor) params.set("cursor", searchState.cursor);
    try {
      const data = await request(`/api/search?${params.toString()}`);
      if (seq !== searchState.seq) return null;
      searchState.items = append ? [...searchState.items, ...(data.items || [])] : (data.items || []);
      searchState.cursor = data.next_cursor || null;
      searchState.hasMore = Boolean(data.has_more);
    } catch (error) {
      if (seq !== searchState.seq) return null;
      searchState.error = apiErrorMessage(error);
    } finally {
      if (seq === searchState.seq) { searchState.loading = false; updateSearchResultsOnly(); }
    }
    return null;
  }

  function scheduleSearch() {
    clearTimeout(searchState.timer);
    searchState.timer = setTimeout(() => { runSearch(false); }, 300);
  }

  async function openSearch() {
    searchState.open = true;
    searchState.error = "";
    if (!searchState.tagsLoaded) {
      try { const data = await request("/api/tags"); searchState.tagsList = data.tags || []; searchState.tagsLoaded = true; } catch { searchState.tagsList = []; }
    }
    render();
  }

  // Список воспоминаний: прежний вид «Записи» до появления под-бара заметок.
  function renderMemoriesList() {
    if (typeof searchState !== "undefined" && searchState.open) return renderSearchPanel();
    const recentMemories = appState.memories || [];
    return renderListTab(mergedArchive("memories", recentMemories), "add-memory", "Записать", "Воспоминание", "Сохраняйте тёплые воспоминания, к которым хочется возвращаться", memoryItem)
      + archiveMoreHtml("memories", recentMemories.length);
  }

  // ------------------------------------------------------------------
  // Заметки: личные записи под паролем заметок (PD-NOTES-001).
  // Пароль живёт в localStorage устройства и задаётся в «Безопасности»;
  // без пароля заметки не открываются, данные грузятся только после ввода.
  // ------------------------------------------------------------------
  function renderNotesBody() {
    if (!storedNotesPin()) {
      return `
        <section class="card lock-card">
          <p class="eyebrow">Заметки защищены</p>
          <h3>Нужен пароль заметок</h3>
          <p>Задайте пароль в настройках «Наша пара» → «Безопасность» — и записывайте личные заметки, которые видите только вы</p>
          <div style="margin-top:12px;">
            <button class="secondary full" type="button" data-action="go-tab" data-tab="pair" data-view="profile">Открыть настройки</button>
          </div>
        </section>
      `;
    }
    if (!notesUnlocked) return renderNotesLock();
    if (!notesState && !notesBusy) loadNotes();
    return renderNotesList();
  }

  // Экран ввода пароля заметок — та же форма, что у блокировки приложения.
  function renderNotesLock() {
    return `
      <div class="lock-wrap">
        <section class="card lock-card">
          <p class="eyebrow">Заметки защищены</p>
          <h2>Введите пароль заметок</h2>
          <form id="notes-lock-form" style="margin-top:14px; display:grid; gap:10px;">
            ${pinField("notes-lock-pin")}
            <button class="primary full" type="submit">Войти</button>
          </form>
          <p class="settings-hint" id="notes-lock-error" style="color:var(--berry);" hidden>Неверный пароль. Попробуйте ещё раз.</p>
        </section>
      </div>
    `;
  }

  function mountNotesLock() {
    const form = document.getElementById("notes-lock-form");
    if (!form || form.dataset.bound === "1") return;
    form.dataset.bound = "1";
    // .lock-wrap рассчитан на полноэкранную блокировку (min-height: 100dvh от
    // корня приложения). Внутри вкладки над замком стоят шапка и оба бара —
    // 100dvh уводило карточку за нижний край экрана. Измеряем фактический
    // отступ сверху и вычитаем его вместе с зоной нижней навигации
    // (safe-area + 104px — та же надбавка, что в padding-bottom .main-view).
    const wrap = form.closest(".lock-wrap");
    if (wrap) {
      const top = Math.max(0, wrap.getBoundingClientRect().top);
      wrap.style.minHeight =
        `calc(100dvh - ${top}px - (env(safe-area-inset-bottom, 0px) + var(--tg-safe-area-inset-bottom, 0px) + var(--tg-content-safe-area-inset-bottom, 0px) + 104px))`;
    }
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const input = document.getElementById("notes-lock-pin");
      if (input) renderPinCells(input, true);
      const value = input?.value?.trim() || "";
      if (value !== storedNotesPin()) {
        const error = document.getElementById("notes-lock-error");
        if (error) error.hidden = false;
        if (input) { input.value = ""; renderPinCells(input); }
        return;
      }
      notesUnlocked = true;
      render();
    });
  }

  async function loadNotes({ force = false } = {}) {
    if (notesBusy || (notesState && !force)) return;
    notesBusy = true;
    try {
      notesState = await request("/api/notes");
    } catch (error) {
      notesState = { failed: true };
      handleRequestError(error);
    } finally {
      notesBusy = false;
    }
    render();
  }

  function renderNotesList() {
    if (notesState?.failed) {
      return `
        <section class="card">
          <h3>Не удалось загрузить</h3>
          <p>Проверьте соединение и попробуйте ещё раз</p>
          <div style="margin-top:12px;">
            <button class="secondary full" type="button" data-action="notes-retry">Повторить</button>
          </div>
        </section>
      `;
    }
    if (!notesState) {
      return `<section class="card"><h3>Загружаем…</h3></section>`;
    }
    return renderListTab(notesState.notes || [], "add-note", "Создать заметку", "Пока пусто", "Здесь живут ваши личные заметки — их видите только вы", noteItem, true);
  }

  function noteItem(item) {
    const meta = formatTimestamp(item.updated_at || item.created_at);
    // Ссылка — как в карточках желаний: кнопка на карточке + копирование
    // в меню ⋮ (open-url открывает внешнюю ссылку через Telegram).
    const actions = [
      ...(item.url ? [itemActionButton({ action: "copy-note-link", url: item.url, label: "Скопировать ссылку", icon: LINK_TEXT_ICON })] : []),
      itemActionButton({ action: "edit-item", type: "notes", id: item.id, label: "Редактировать", icon: EDIT_ICON }),
      itemActionButton({ action: "delete-item", type: "notes", id: item.id, label: "Удалить", icon: DELETE_ICON })
    ].join("\n            ");
    return `
      <article class="card memory-card" data-action="open-note" data-id="${item.id}" role="button" tabindex="0" aria-label="Открыть заметку">
        <div class="item-row">
          <div class="item-main">
            <h3 class="item-title">${renderRichText(item.title)}</h3>
            ${item.body ? `<p class="memory-body">${renderRichText(item.body)}</p>` : ""}
            ${item.comment ? `<div class="wish-comment">${renderRichText(item.comment)}</div>` : ""}
            <div class="item-meta">${meta ? `<span>· ${esc(meta)}</span>` : ""}</div>
          </div>
          ${itemActions(actions)}
        </div>
        ${item.url ? `<button class="secondary full card-action" type="button" data-action="open-url" data-url="${esc(item.url)}">Ссылка</button>` : ""}
      </article>
    `;
  }

  // ------------------------------------------------------------------
  // Здоровье: личный журнал препаратов (вкладка «Дневник → Здоровье»).
  // Данные строго персональные (tg_id на сервере): партнёр список не видит
  // и не редактирует. Бот напоминает о приёме в заданное время (HH:MM),
  // пока курс активен; отметка приёма — общий итог за день.
  // ------------------------------------------------------------------
  const HEALTH_MED_FORMS = [["tablet", "таблетка"], ["capsule", "капсула"], ["injection", "укол"], ["patch", "пластырь"], ["iud", "спираль"], ["other", "прочее"]];
  const HEALTH_MED_STATUS = [["active", "активен"], ["paused", "пауза"], ["completed", "завершён"]];
  const HEALTH_MED_STATUS_LABELS = Object.fromEntries(HEALTH_MED_STATUS);
  // Схема приёма — фиксированный выбор: от неё зависит число полей времени
  // напоминания. Доза — тоже выбор, варианты зависят от формы препарата.
  const HEALTH_MED_SCHEDULES = ["", "1 раз в день", "2 раза в день", "3 раза в день", "4 раза в день"];
  const HEALTH_MED_DOSES = {
    tablet: ["1/2 таблетки", "1 таблетка", "2 таблетки", "3 таблетки"],
    capsule: ["1 капсула", "2 капсулы", "3 капсулы", "4 капсулы"],
    injection: ["1 доза", "2 дозы"],
    patch: ["1 пластырь"],
    iud: ["1 спираль"],
    other: ["1 доза", "2 дозы", "3 дозы"]
  };
  // Время по умолчанию для N приёмов в день — равномерно по светлому дню.
  const HEALTH_MED_DEFAULT_TIMES = {
    1: ["09:00"], 2: ["09:00", "21:00"], 3: ["08:00", "14:00", "20:00"], 4: ["08:00", "12:00", "16:00", "20:00"]
  };
  const HEALTH_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

  // Число приёмов из схемы («2 раза в день» → 2); свободный текст старых
  // записей и «—» дают 0 — тогда число полей берётся из сохранённых времён.
  function healthScheduleCount(schedule) {
    const n = parseInt(String(schedule || ""), 10);
    return n >= 1 && n <= 4 ? n : 0;
  }
  // remind_time хранится списком «ЧЧ:ММ,ЧЧ:ММ» — по одному времени на приём.
  function healthTimesList(m) {
    return String(m?.remind_time || "").split(",").map(t => t.trim()).filter(t => HEALTH_TIME_RE.test(t));
  }
  function healthTimesCount(m) {
    return healthScheduleCount(m?.schedule) || healthTimesList(m).length || 1;
  }
  function healthDefaultTime(index, count) {
    return HEALTH_MED_DEFAULT_TIMES[count]?.[index] || "09:00";
  }
  // Поля времени: сохранённые значения важнее дефолтных, пустые слоты
  // добираются из HEALTH_MED_DEFAULT_TIMES.
  function healthRemindTimesHtml(m) {
    const stored = healthTimesList(m);
    const count = healthTimesCount(m);
    const values = [];
    for (let i = 0; i < count; i++) values.push(stored[i] || healthDefaultTime(i, count));
    // Каждое время — в обёртке .field: иначе селектор .field > input не
    // действует (инпут внутри .health-times) и поле выглядит голым нативным
    // контролом посреди оформленных полей диалога (репорт 2026-11-22).
    return values.map((t, i) =>
      `<label class="field"><input name="remind_times" data-fmt="none" type="time" value="${esc(t)}" aria-label="Время приёма ${i + 1}"></label>`
    ).join("");
  }

  // PD-HEALTH-001: «сегодня» — личный календарный день пользователя. Сервер
  // отдаёт его в healthState.today (по timezone из users); локальный расчёт —
  // fallback до загрузки и для диалогов.
  function healthToday() {
    if (healthState?.today) return healthState.today;
    const tz = appState?.user?.timezone || viewerTimeZone();
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  }

  // silent — предзагрузка при старте: без перерисовки и без ошибки на экране,
  // как у loadFloState; при сбое состояние остаётся пустым и вкладка догрузит
  // данные при первом открытии, как раньше.
  async function loadHealth({ force = false, silent = false } = {}) {
    if (healthBusy || (healthState && !force)) return;
    healthBusy = true;
    try {
      healthState = await request("/api/health/meds");
    } catch (error) {
      healthState = silent ? null : { failed: true };
      if (!silent) handleRequestError(error);
    } finally {
      healthBusy = false;
    }
    if (!silent) render();
  }

  function healthMedLog(medId, date) {
    return (healthState?.med_logs || []).find(l => l.med_id === medId && l.date === date) || null;
  }

  function healthIntakeCounts(medId) {
    const logs = healthState?.med_logs || [];
    return {
      taken: logs.filter(l => l.med_id === medId && l.status === "taken").length,
      skipped: logs.filter(l => l.med_id === medId && l.status === "skipped").length
    };
  }

  // PD-HEALTH-001: компактная история за 14 дней по препарату — данные уже
  // есть в healthState.med_logs (limit 600), новый запрос не нужен.
  function healthMedHistoryHtml(medId, today) {
    const byDate = new Map((healthState?.med_logs || [])
      .filter(l => Number(l.med_id) === Number(medId))
      .map(l => [l.date, l.status]));
    const days = [];
    for (let i = 13; i >= 0; i--) {
      const date = new Date(`${today}T12:00:00Z`);
      date.setUTCDate(date.getUTCDate() - i);
      const key = date.toISOString().slice(0, 10);
      const status = byDate.get(key);
      if (status) days.push(`${esc(formatDay(key))}: ${status === "taken" ? "принят" : "пропущен"}`);
    }
    if (!days.length) return "";
    return `<div class="item-meta"><span class="day-chip is-muted">История (14 дн.): ${days.join(" · ")}</span></div>`;
  }

  // Диалог препарата (добавление/правка) — как в других вкладках: отдельное
  // окно поверх, а не разворачивающийся список. Чистый сборщик тела запроса
  // вынесен отдельно (тестируется без диалога).
  function healthMedDialogFields(m) {
    const f = m || {};
    const doses = f.form && HEALTH_MED_DOSES[f.form] ? HEALTH_MED_DOSES[f.form] : [];
    const doseDisabled = !doses.length;
    const scheduleOptions = HEALTH_MED_SCHEDULES
      .map(s => `<option value="${esc(s)}"${(f.schedule || "") === s ? " selected" : ""}>${s || "—"}</option>`).join("");
    const doseOptions = `<option value="">—</option>` + doses
      .map(d => `<option value="${esc(d)}"${f.dosage === d ? " selected" : ""}>${esc(d)}</option>`).join("");
    return `
      <label class="field"><span>Название</span>
        <input name="name" data-fmt="none" type="text" maxlength="120" required value="${esc(f.name || "")}" placeholder="Например, магний">
      </label>
      <div class="flo-actions" style="margin-top:6px">
        <label class="field" style="flex:1"><span>Форма</span>
          <select name="form" data-health-form><option value="">—</option>${HEALTH_MED_FORMS.map(([c, l]) => `<option value="${c}"${f.form === c ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>
        </label>
        <label class="field" style="flex:1"><span>Статус</span>
          <select name="status">${HEALTH_MED_STATUS.map(([c, l]) => `<option value="${c}"${(f.status || "active") === c ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>
        </label>
      </div>
      <div class="flo-actions" style="margin-top:6px">
        <label class="field" style="flex:1"><span>Схема приёма</span>
          <select name="schedule" data-health-schedule>${scheduleOptions}</select>
        </label>
        <label class="field" style="flex:1"><span>Доза за приём</span>
          <select name="dosage" data-health-dose${doseDisabled ? " disabled" : ""}>${doseOptions}</select>
        </label>
      </div>
      <p class="settings-hint">Доза выбирается после формы препарата; без формы список дозы пуст.</p>
      <div class="flo-actions" style="margin-top:6px">
        <label class="field" style="flex:1"><span>Начало курса</span>
          <input name="start_date" type="date" required value="${esc(f.start_date || healthToday())}">
        </label>
        <label class="field" style="flex:1"><span>Конец курса</span>
          <input name="end_date" type="date" value="${esc(f.end_date || "")}">
        </label>
      </div>
      <label class="field"><span><input type="checkbox" name="remind_enabled"${f.remind_enabled ? " checked" : ""}> Напоминание в боте</span></label>
      <div class="field"><span>Время приёма — по одному на каждый приём по схеме</span>
        <div class="health-times" id="health-remind-times">${healthRemindTimesHtml(f)}</div>
      </div>
      <p class="settings-hint">Бот напомнит о приёме в каждое указанное время, пока курс активен. Отметка о приёме — общий итог за день.</p>
      <label class="field"><span>Комментарий</span>
        <input name="note" data-fmt="none" type="text" maxlength="1000" value="${esc(f.note || "")}">
      </label>
      ${f.id ? `<button type="button" class="secondary is-danger full card-action" data-action="health-med-delete" data-id="${f.id}">Удалить препарат</button>` : ""}
      <p class="flo-disclaimer">Приложение не назначает и не отменяет приём препаратов — здесь только ваш личный журнал. Препараты не видны партнёру</p>`;
  }

  // FormData диалога → тело запроса. Ошибки несут code, чтобы тост показал
  // понятный текст, а диалог остался открытым для правки.
  function healthMedBodyFromForm(fd, id) {
    const name = String(fd.get("name") || "").trim();
    if (!name) {
      const err = new Error("Укажите название препарата");
      err.code = "INVALID_NAME";
      throw err;
    }
    const startDate = String(fd.get("start_date") || "");
    if (!startDate) {
      const err = new Error("Укажите дату начала курса");
      err.code = "INVALID_DATE";
      throw err;
    }
    const remindEnabled = fd.get("remind_enabled") === "on";
    const schedule = String(fd.get("schedule") || "").trim() || null;
    const schedN = healthScheduleCount(schedule);
    // Времён столько, сколько приёмов по схеме; без схемы — одно.
    const times = (typeof fd.getAll === "function" ? fd.getAll("remind_times") : [fd.get("remind_times")])
      .map(v => String(v || "").trim()).filter(Boolean);
    if (remindEnabled) {
      if (!times.length) {
        const err = new Error("Укажите время приёма");
        err.code = "INVALID_TIME";
        throw err;
      }
      if (schedN && times.length !== schedN) {
        const err = new Error(`Укажите время для каждого приёма — ${schedN}`);
        err.code = "INVALID_TIME";
        throw err;
      }
      for (const t of times) {
        if (!HEALTH_TIME_RE.test(t)) {
          const err = new Error("Время приёма — ЧЧ:ММ");
          err.code = "INVALID_TIME";
          throw err;
        }
      }
    }
    return {
      name, dosage: String(fd.get("dosage") || "").trim() || null,
      form: String(fd.get("form") || "") || null, schedule,
      start_date: startDate, end_date: String(fd.get("end_date") || "") || null,
      status: String(fd.get("status") || "active"), note: String(fd.get("note") || "").trim() || null,
      remind_enabled: remindEnabled, remind_time: remindEnabled ? times.join(",") : null,
      ...(id ? { id } : {})
    };
  }

  function openHealthMedDialog(m = null) {
    openDialog({
      title: m ? "Изменить препарат" : "Новый препарат",
      submitLabel: m ? "Сохранить" : "Добавить",
      cancelLabel: "Отмена",
      fields: healthMedDialogFields(m),
      onSubmit: async (fd) => {
        const body = healthMedBodyFromForm(fd, m?.id);
        healthState = await request("/api/health/med", { method: "POST", body });
        showToast(body.remind_enabled ? "Препарат сохранён — бот напомнит о приёме" : "Препарат сохранён");
        return appState;
      }
    });
    // Доза зависит от формы, число полей времени — от схемы приёма:
    // пересобираем их при смене селектов, уже введённые значения храним.
    const fieldsBox = document.getElementById("dialog-fields");
    const doseSel = fieldsBox?.querySelector?.("[data-health-dose]");
    const timesBox = fieldsBox?.querySelector?.("#health-remind-times");
    const syncDose = () => {
      if (!doseSel) return;
      const form = fieldsBox?.querySelector?.("[data-health-form]")?.value || "";
      const options = form && HEALTH_MED_DOSES[form] ? HEALTH_MED_DOSES[form] : [];
      const current = doseSel.value;
      doseSel.innerHTML = `<option value="">—</option>` + options
        .map(d => `<option value="${esc(d)}"${d === current ? " selected" : ""}>${esc(d)}</option>`).join("");
      doseSel.disabled = !options.length;
    };
    const syncTimes = () => {
      const inputs = timesBox?.querySelectorAll?.("input") || [];
      if (!timesBox || typeof timesBox.appendChild !== "function") return;
      const sched = fieldsBox?.querySelector?.("[data-health-schedule]")?.value || "";
      const n = healthScheduleCount(sched) || inputs.length || 1;
      const current = [...inputs].map(i => i.value);
      timesBox.innerHTML = "";
      for (let i = 0; i < n; i++) {
        // Обёртка .field — как в healthRemindTimesHtml: время приёма должно
        // выглядеть как остальные поля ввода диалога.
        const wrap = document.createElement("label");
        wrap.className = "field";
        const inp = document.createElement("input");
        inp.name = "remind_times";
        inp.type = "time";
        inp.dataset.fmt = "none";
        inp.setAttribute("aria-label", `Время приёма ${i + 1}`);
        inp.value = current[i] || healthDefaultTime(i, n);
        wrap.appendChild(inp);
        timesBox.appendChild(wrap);
      }
    };
    fieldsBox?.querySelector?.("[data-health-form]")?.addEventListener?.("change", syncDose);
    fieldsBox?.querySelector?.("[data-health-schedule]")?.addEventListener?.("change", syncTimes);
  }

  function renderHealthBody() {
    if (healthState?.failed) {
      return `<section class="card"><p class="eyebrow">Здоровье</p><p>Не получилось загрузить список.</p>
        <button type="button" class="secondary full card-action" data-action="health-retry">Повторить</button></section>`;
    }
    if (!healthState) {
      return `<section class="card"><p class="eyebrow">Здоровье</p><p>Загружаем список…</p></section>`;
    }
    const today = healthToday();
    const meds = healthState.meds || [];
    // «Добавить препарат» — над карточкой списка, как в остальных вкладках;
    // на пустом списке кнопка живёт внутри карточки «Пока пусто».
    if (!meds.length) {
      return `<section class="card"><h3>Пока пусто</h3>
        <p>Личный журнал: препараты и приём не видны партнёру</p>
        <div style="margin-top:12px;"><button class="primary full card-action" type="button" data-action="health-med-new">Добавить препарат</button></div>
      </section>`;
    }
    const rows = meds.map(m => {
      const log = healthMedLog(m.id, today);
      const statusLabel = HEALTH_MED_STATUS_LABELS[m.status] || m.status;
      const { taken, skipped } = healthIntakeCounts(m.id);
      const meta = [m.dosage, m.schedule, m.form ? HEALTH_MED_FORMS.find(([c]) => c === m.form)?.[1] : ""].filter(Boolean).join(" · ");
      const remind = m.remind_enabled && m.remind_time
        ? `<div class="item-meta"><span class="day-chip is-muted">Напомним: ${esc(String(m.remind_time).split(",").map(t => t.trim()).filter(Boolean).join(", "))}</span></div>` : "";
      const history = healthMedHistoryHtml(m.id, today);
      // Отметки приёма — полноширинные кнопки, как «Добавить препарат»:
      // «Принят» в цвете акцента (.primary → var(--berry)), «Пропущен»
      // нейтральная .secondary. Выбранная за сегодня помечается кольцом.
      const chips = m.status === "active" ? `
        <div class="health-intake">
          <button type="button" class="primary full card-action${log?.status === "taken" ? " is-on" : ""}" data-action="health-intake" data-med="${m.id}" data-status="taken">Принят</button>
          <button type="button" class="secondary full card-action${log?.status === "skipped" ? " is-on" : ""}" data-action="health-intake" data-med="${m.id}" data-status="skipped">Пропущен</button>
          ${log ? `<button type="button" class="flo-chip" data-action="health-intake-clear" data-med="${m.id}">Снять отметку</button>` : ""}
        </div>` : "";
      return `<div class="item-row">
        <div class="item-main">
          <h3 class="health-med-name">${esc(m.name)}</h3>
          <div class="item-meta"><span class="day-chip is-muted">${esc(statusLabel)}</span><span>${esc(meta)}</span></div>
          ${remind}
          <div class="item-meta"><span>${esc(m.start_date || "")}${m.end_date ? ` — ${esc(m.end_date)}` : ""}</span><span>принято ${taken} · пропущено ${skipped}</span></div>
          ${history}
          ${chips}
        </div>
        <button class="icon-btn" type="button" data-action="health-med-edit" data-id="${m.id}" aria-label="Изменить">${EDIT_ICON}</button>
      </div>`;
    }).join("");
    return `
      <button class="primary full add-button" type="button" data-action="health-med-new">Добавить препарат</button>
      <section class="card">
        ${rows}
        ${healthState.logs_truncated ? `<p class="settings-hint">Показаны последние 600 отметок — более старые дни в счётчики не входят.</p>` : ""}
        <p class="flo-disclaimer">Даже при схеме 2–4 приёма в день сохраняется только один итог за сутки: «принят» или «пропущен». Контроль отдельных доз не ведётся. Приложение не назначает лечение</p>
      </section>`;
  }

  async function handleHealthAction(action, btn) {
    const medId = Number(btn.dataset.med || btn.dataset.id);
    if (action === "health-retry") { healthState = null; return render(); }
    if (action === "health-med-new") {
      openHealthMedDialog(null);
      return;
    }
    if (action === "health-med-edit") {
      const m = (healthState?.meds || []).find(x => x.id === medId);
      if (m) openHealthMedDialog(m);
      return;
    }
    if (action === "health-med-delete") {
      const m = (healthState?.meds || []).find(x => x.id === medId);
      if (!m) return;
      dialog.close();
      openDialog({
        title: "Удалить препарат?",
        fields: `<p>«${esc(m.name)}» и история приёма будут удалены.</p>`,
        submitLabel: "Удалить",
        cancelLabel: "Оставить",
        onSubmit: async () => {
          healthState = await request("/api/health/med/delete", { method: "POST", body: { id: m.id } });
          showToast("Препарат и история приёма удалены");
          return appState;
        }
      });
      return;
    }
    if (action === "health-intake" || action === "health-intake-clear") {
      const d = healthToday();
      try {
        if (action === "health-intake-clear") {
          healthState = await request("/api/health/med-log/delete", { method: "POST", body: { med_id: medId, date: d } });
        } else {
          healthState = await request("/api/health/med-log", { method: "POST", body: { med_id: medId, date: d, status: btn.dataset.status } });
        }
      } catch (error) { handleRequestError(error); }
      return render();
    }
  }

  // ------------------------------------------------------------------
  // Контакты: телефонная книга пары (вкладка «Дневник → Контакты»).
  // У каждого партнёра свой список; списки обоих видны («Мои / Её(Его)»),
  // редактировать можно только свой. Номера — до 3 на контакт, единый
  // формат «+7 ХХХ ХХХ ХХ ХХ», неполные не сохраняются. Тап по имени
  // открывает окно контакта, тап по номеру копирует его в буфер.
  // ------------------------------------------------------------------
  function contactPartnerLabel() {
    return appState.pair?.partner_gender === "female" ? "Её" : "Его";
  }

  // Цифры номера → «ХХХ ХХХ ХХ ХХ» (без префикса +7: он стоит в отдельном
  // префиксе поля, пользователь вводит только 10 цифр).
  function contactsFormatDigits(digits) {
    const d = String(digits || "").replace(/\D/g, "").slice(0, 10);
    return [d.slice(0, 3), d.slice(3, 6), d.slice(6, 8), d.slice(8, 10)].filter(Boolean).join(" ");
  }

  // Читаемая строка номера из любого ввода: «+79151234567», «8915…»,
  // «915 123 45 67» → «+7 915 123 45 67». null — неполный номер.
  function contactsNormalizePhone(raw) {
    let digits = String(raw || "").replace(/\D/g, "");
    if (digits.length === 11 && (digits[0] === "7" || digits[0] === "8")) digits = digits.slice(1);
    if (digits.length !== 10) return null;
    return `+7 ${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6, 8)} ${digits.slice(8, 10)}`;
  }

  // silent — как у loadHealth: стартовая предзагрузка без перерисовки.
  async function loadContacts({ force = false, silent = false } = {}) {
    if (contactsBusy || (contactsState && !force)) return;
    contactsBusy = true;
    // DP-ADD-002: запрос мог уйти ещё в прежней паре. Ответ, прилетевший
    // после смены pair.id, отбрасывается — как у страниц архива.
    const pairIdAtStart = archiveCachePairId;
    const stale = () => archiveCachePairId !== pairIdAtStart;
    try {
      const next = await request("/api/contacts");
      if (stale()) return;
      contactsState = next;
    } catch (error) {
      if (stale()) return;
      contactsState = silent ? null : { failed: true };
      if (!silent) handleRequestError(error);
    } finally {
      // Смена пары уже сбросила флаг в syncArchiveCachePair — старый запрос
      // не должен разблокировать загрузку, начатую для новой пары.
      if (!stale()) contactsBusy = false;
    }
    if (!silent) render();
  }

  function contactsListFor(isMine) {
    const list = isMine ? (contactsState?.mine || []) : (contactsState?.partner || []);
    // Алфавитный порядок по имени, затем по фамилии (одинаковые имена без
    // фамилии не должны выстраиваться произвольно). Сервер сортирует так же.
    return [...list].sort((a, b) =>
      String(a.name).localeCompare(String(b.name), "ru")
      || String(a.surname || "").localeCompare(String(b.surname || ""), "ru")
      || Number(a.id) - Number(b.id));
  }

  // Поиск по имени, фамилии, цифрам номера и комментарию.
  function contactsMatches(contact, query) {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    const qDigits = q.replace(/\D/g, "");
    if (qDigits.length >= 3) {
      const allPhones = (contact.phones || []).join(" ").replace(/\D/g, "");
      if (allPhones.includes(qDigits)) return true;
    }
    return [contact.name, contact.surname, contact.comment]
      .some(field => String(field || "").toLowerCase().includes(q));
  }

  function contactsCurrentList() {
    return contactsListFor(contactsView === "mine").filter(c => contactsMatches(c, contactsSearch));
  }

  function renderContactsList() {
    const list = contactsCurrentList();
    if (!list.length) return "";
    // Вся книга — одной карточкой: контакты идут строками внутри неё,
    // разделённые тонкой линией. Номера группируются под именем. Кнопок
    // в списке нет — тап по имени открывает окно контакта, тап по номеру
    // копирует его.
    return `
      <section class="card contact-card">
        ${list.map(c => `
          <div class="contact-item">
            <button class="contact-name" type="button" data-action="contact-open" data-id="${c.id}">
              ${esc(c.name)}${c.surname ? ` <span class="contact-surname">${esc(c.surname)}</span>` : ""}
            </button>
            <div class="contact-phones">
              ${(c.phones || []).map(phone => `
                <button class="contact-phone" type="button" data-action="contacts-copy" data-phone="${esc(phone)}">${esc(phone)}</button>`).join("")}
            </div>
          </div>`).join("")}
      </section>`;
  }

  // Контент после переключателя «Мои/Её(Его)»: кнопка добавления, поиск,
  // список. Перерисовывается отдельно — капля бара не трогается.
  function renderContactsContent() {
    const isMine = contactsView === "mine";
    const hasAny = (contactsState.mine || []).length || (contactsState.partner || []).length;
    const searching = Boolean(contactsSearch.trim());
    const contactsLocked = partnerMissing();
    const addButton = `<button class="primary full card-action${contactsLocked ? " is-disabled" : ""}" type="button" data-action="add-contact"${contactsLocked ? ' aria-disabled="true"' : ""}>Добавить контакт</button>${contactsLocked ? '<p class="photo-note">Добавлять контакты можно, когда партнёр в пространстве. Дождитесь его возвращения.</p>' : ""}`;
    if (!(contactsView === "mine" ? contactsState.mine : contactsState.partner).length) {
      return isMine && !searching
        ? `<section class="card"><h3>Пока пусто</h3>
            <p>Имена и номера всегда под рукой — и ваши, и партнёрши</p>
            <div style="margin-top:12px;">${addButton}</div>
          </section>`
        : `<section class="card"><h3>Пока пусто</h3><p>${searching ? `По запросу «${esc(contactsSearch.trim())}» никого не нашлось.` : `У ${contactPartnerLabel() === "Её" ? "неё" : "него"} контактов пока нет`}</p></section>`;
    }
    return `
      ${isMine ? addButton : ""}
      ${hasAny ? `<label class="field contacts-search"><span>Поиск</span>
        <input id="contacts-search" type="text" data-fmt="none" placeholder="Имя, фамилия, номер или комментарий" value="${esc(contactsSearch)}">
      </label>` : ""}
      <div id="contacts-list">${renderContactsList() || (searching ? `<section class="card"><h3>Пока пусто</h3><p>По запросу «${esc(contactsSearch.trim())}» никого не нашлось.</p></section>` : "")}</div>`;
  }

  function renderContactsBody() {
    if (contactsState?.failed) {
      return `<section class="card"><p class="eyebrow">Контакты</p><h3>Ошибка</h3><p>Не получилось загрузить книгу.</p>
        <button type="button" class="secondary full card-action" data-action="contacts-retry">Повторить</button></section>`;
    }
    if (!contactsState) {
      return `<section class="card"><p class="eyebrow">Контакты</p><h3>Контакты</h3><p>Загружаем книгу…</p></section>`;
    }
    const isMine = contactsView === "mine";
    // Переключатель — сразу под баром «Записи/Цитаты/Здоровье/Контакты».
    // Кнопки без data-action: коммитит liquid-nav (капля), как у желаний.
    return `
      <div class="contacts-switch" role="tablist" aria-label="Чьи контакты показывать">
        <button class="contacts-switch-btn${isMine ? " is-active" : ""}" type="button" role="tab" aria-selected="${isMine}" data-action="contacts-view" data-view="mine" data-tab="mine">Мои</button>
        <button class="contacts-switch-btn${!isMine ? " is-active" : ""}" type="button" role="tab" aria-selected="${!isMine}" data-action="contacts-view" data-view="partner" data-tab="partner">${esc(contactPartnerLabel())}</button>
      </div>
      <div id="contacts-content">${renderContactsContent()}</div>`;
  }

  // Строка номера в диалоге: префикс «+7» уже стоит, вводятся только 10 цифр.
  function contactPhoneRowHtml(phone) {
    const digits = String(phone || "").replace(/\D/g, "");
    const trimmed = digits.length === 11 && (digits[0] === "7" || digits[0] === "8") ? digits.slice(1) : digits;
    return `
      <div class="goal-step-row contact-phone-row">
        <span class="contact-phone-prefix" aria-hidden="true">+7</span>
        <input name="phones" data-contact-phone data-fmt="none" inputmode="tel" maxlength="13" placeholder="ХХХ ХХХ ХХ ХХ" value="${esc(contactsFormatDigits(trimmed))}">
        <button class="icon-btn" type="button" data-action="remove-contact-phone" aria-label="Удалить номер" hidden>${DELETE_ICON}</button>
      </div>`;
  }

  function contactPhonesBox() {
    return document.getElementById("contact-phones");
  }

  function syncContactPhoneButtons() {
    const box = contactPhonesBox();
    if (!box) return;
    const rows = Array.from(box.querySelectorAll(".contact-phone-row"));
    for (const row of rows) {
      const del = row.querySelector("[data-action='remove-contact-phone']");
      if (del) del.hidden = rows.length <= 1;
    }
    // Третий номер — предел: «+» прячем, вместо него подсказка в самом
    // диалоге, рядом с полями.
    const full = rows.length >= 3;
    const addBtn = dialogFields.querySelector("[data-action='add-contact-phone']");
    if (addBtn) addBtn.hidden = full;
    const limit = document.getElementById("contact-phones-limit");
    if (limit) limit.hidden = !full;
  }

  function addContactPhoneRow() {
    const box = contactPhonesBox();
    if (!box) return;
    if (box.querySelectorAll(".contact-phone-row").length >= 3) {
      syncContactPhoneButtons();
      return;
    }
    const wrap = document.createElement("div");
    wrap.innerHTML = contactPhoneRowHtml("");
    box.appendChild(wrap.firstElementChild);
    syncContactPhoneButtons();
    box.querySelector(".contact-phone-row:last-child input")?.focus();
  }

  function removeContactPhoneRow(btn) {
    const box = contactPhonesBox();
    const row = btn.closest(".contact-phone-row");
    if (!box || !row) return;
    if (box.querySelectorAll(".contact-phone-row").length <= 1) return;
    row.remove();
    syncContactPhoneButtons();
  }

  // Диалог контакта: создание, правка и вариант «имя занято» (warning).
  // warning: undefined — обычный диалог; "proceed" — подтверждение добавления
  // при занятом имени; "block" — оба контакта без комментария: менять имя
  // или добавить комментарий, иначе сервер отклонит (409 NAME_TAKEN).
  function openContactDialog(contact = null, opts = {}) {
    const draft = opts.draft || null;
    const source = contact || draft || {};
    const warning = opts.warning;
    const phones = (source.phones && source.phones.length ? source.phones : [""]);
    const header = warning
      ? `<p class="contact-name-warning">Имя занято. Укажите наводящую информацию в комментарии или измените имя.</p>`
      : "";
    const config = {
      title: warning ? "Имя занято" : (contact ? "Изменить контакт" : "Новый контакт"),
      submitLabel: warning === "proceed" ? "Всё равно добавить" : (contact ? "Сохранить" : "Добавить"),
      cancelLabel: warning ? "Изменить имя" : "Отмена",
      fields: `
        ${header}
        <label class="field"><span>Имя</span><input name="name" data-fmt="none" maxlength="120" required placeholder="Как записать в книге" value="${esc(source.name || "")}"></label>
        <label class="field"><span>Фамилия (необязательно)</span><input name="surname" data-fmt="none" maxlength="120" placeholder="Чтобы не путать с тёзками" value="${esc(source.surname || "")}"></label>
        <div class="field"><span>Номера — до 3</span>
          <div class="goal-steps" id="contact-phones">
            ${phones.map(p => contactPhoneRowHtml(p)).join("")}
          </div>
        </div>
        <button class="goal-add" type="button" data-action="add-contact-phone" aria-label="Добавить номер">+</button>
        <p class="contact-phones-limit" id="contact-phones-limit" hidden>Максимум 3 номера на контакт</p>
        <label class="field"><span>Комментарий (необязательно)</span><textarea name="comment" data-fmt="none" rows="2" maxlength="500" placeholder="Кто это, где знакомы, наводящая информация">${esc(source.comment || "")}</textarea></label>
      `,
      onSubmit: async (fd) => {
        const name = String(fd.get("name") || "").trim();
        const surname = String(fd.get("surname") || "").trim();
        const comment = String(fd.get("comment") || "").trim();
        const digitsList = [...new Set((fd.getAll("phones") || []).map(v => String(v).replace(/\D/g, "")).filter(Boolean))];
        if (!digitsList.length) {
          const err = new Error("Введите хотя бы один номер");
          err.code = "INVALID_PHONES";
          throw err;
        }
        for (const d of digitsList) {
          if (d.length !== 10) {
            const err = new Error("Введите полный номер — 10 цифр");
            err.code = "INVALID_PHONE";
            throw err;
          }
        }
        const phonesOut = digitsList.map(d => `+7 ${d.slice(0, 3)} ${d.slice(3, 6)} ${d.slice(6, 8)} ${d.slice(8, 10)}`);
        const body = { name, surname: surname || null, comment: comment || null, phones: phonesOut, ...(source.id ? { id: source.id } : {}) };
        if (!warning) {
          const other = (contactsState?.mine || []).find(c => c.id !== source.id && String(c.name || "").trim().toLowerCase() === name.toLowerCase());
          if (other && !other.comment) {
            // Точное совпадение имени: существующий без комментария —
            // предупреждение. С комментарием у нового — можно продолжить,
            // оба пустых — сервер отклонит, диалог требует правку.
            config.chain = () => openContactDialog(null, {
              draft: { name, surname, comment, phones: phonesOut, id: source.id },
              warning: comment ? "proceed" : "block"
            });
            return appState;
          }
          // Существующий с комментарием — пропускаем без предупреждения.
        }
        // DP-ADD-002: ответ от прежней пары не должен попасть в новую книгу.
        const pairIdAtStart = archiveCachePairId;
        const nextContacts = await request("/api/contacts", { method: "POST", body });
        if (archiveCachePairId !== pairIdAtStart) return appState;
        contactsState = nextContacts;
        showToast(source.id ? "Контакт изменён" : "Контакт добавлен");
        return appState;
      }
    };
    openDialog(config);
    syncContactPhoneButtons();
  }

  // Окно контакта: вся информация, копирование номеров с иконкой, правка
  // и удаление — только для своего списка.
  function openContactInfoDialog(contact) {
    const isMine = Number(contact.owner_id) === Number(appState.user?.tg_id);
    const rows = (contact.phones || []).map(phone => `
      <div class="contact-info-row">
        <button class="contact-phone" type="button" data-action="contacts-copy" data-phone="${esc(phone)}">${esc(phone)}</button>
        <button class="icon-btn" type="button" data-action="contacts-copy" data-phone="${esc(phone)}" aria-label="Скопировать номер">${COPY_ICON}</button>
      </div>`).join("");
    openDialog({
      title: "Контакт",
      submitLabel: null,
      readOnly: true,
      cancelLabel: "Закрыть",
      fields: `
        <p class="contact-info-name">${esc(contact.name)}${contact.surname ? ` <span class="contact-surname">${esc(contact.surname)}</span>` : ""}</p>
        <div class="field">
          <div class="contact-phones">${rows || `<p class="flo-disclaimer">Номеров нет.</p>`}</div>
        </div>
        ${contact.comment ? `<div class="field"><span>Комментарий</span><p class="contact-comment">${esc(contact.comment)}</p></div>` : ""}
        ${isMine ? `
        <button type="button" class="secondary full card-action" data-action="contacts-edit" data-id="${contact.id}">Изменить</button>
        <button type="button" class="secondary is-danger full card-action" data-action="contacts-delete" data-id="${contact.id}">Удалить контакт</button>` : ""}
      `
    });
  }

  function findContactById(id) {
    return [...(contactsState?.mine || []), ...(contactsState?.partner || [])].find(c => Number(c.id) === Number(id)) || null;
  }

  async function handleContactsAction(action, btn) {
    const id = Number(btn.dataset.id);
    if (action === "contacts-retry") { contactsState = null; return render(); }
    if (action === "contacts-copy") {
      const phone = btn.dataset.phone || "";
      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(phone);
          showToast("Номер скопирован");
          return;
        } catch (error) { /* фолбэк ниже */ }
      }
      showToast(`Номер: ${phone}`);
      return;
    }
    if (action === "contact-open") {
      const contact = findContactById(id);
      if (contact) openContactInfoDialog(contact);
      return;
    }
    if (action === "contacts-edit") {
      const contact = findContactById(id);
      if (!contact) return;
      dialog.close();
      openContactDialog(contact);
      return;
    }
    if (action === "contacts-delete") {
      const contact = findContactById(id);
      if (!contact) return;
      dialog.close();
      openDialog({
        title: "Удалить контакт?",
        fields: `<p>«${esc(contact.name)}» и все его номера будут удалены.</p>`,
        submitLabel: "Удалить",
        cancelLabel: "Оставить",
        onSubmit: async () => {
          const pairIdAtStart = archiveCachePairId;
          const nextContacts = await request("/api/contacts/delete", { method: "POST", body: { id: contact.id } });
          if (archiveCachePairId !== pairIdAtStart) return appState;
          contactsState = nextContacts;
          showToast("Контакт удалён");
          return appState;
        }
      });
      return;
    }
  }

  // Поиск по книге: перерисовывается только список — фокус в поле поиска
  // не теряется, ввод не прерывается.
  document.addEventListener("input", (e) => {
    const target = e.target;
    if (target instanceof HTMLInputElement && target.id === "search-query") {
      searchState.q = target.value;
      scheduleSearch();
      return;
    }
    if (!(target instanceof HTMLInputElement) || target.id !== "contacts-search") return;
    contactsSearch = target.value;
    const list = document.getElementById("contacts-list");
    if (list) list.innerHTML = renderContactsList();
  });

  // PD-QUOTES-001: цитата хранит только то, кто из пары её сказал. «Не указан»
  // отправляет пустую строку (сервер нормализует в null). Старые записи с
  // произвольным source сохраняют его как дополнительную опцию, чтобы правка
  // текста не стирала подпись молча.
  function quoteAuthorOptions(selected) {
    const pair = appState.pair || {};
    const names = [pair.name1, pair.name2].filter((name) => name);
    if (selected && !names.includes(selected)) names.push(selected);
    const empty = `<option value=""${selected ? "" : " selected"}>Не указан</option>`;
    return empty + names.map((name) =>
      `<option value="${esc(name)}"${name === selected ? " selected" : ""}>${esc(name)}</option>`
    ).join("");
  }

  function quoteItem(item) {
    // «⋮» — в верхнем ряду карточки рядом с текстом, как в остальных
    // карточках: item-row + itemActions ставят его в правый верхний угол.
    // Дата остаётся отдельной строкой ниже. Кто создал запись, не показывается
    // (решение владельца 2026-11-23) — только автор цитаты (source) и дата.
    return `
      <article class="card quote-card">
        <span class="quote-mark" aria-hidden="true">&ldquo;</span>
        <div class="item-row">
          <div class="item-main">
            <p class="quote-text">${renderRichText(item.body || "")}</p>
            ${item.source ? `<p class="quote-source">— ${esc(item.source)}</p>` : ""}
          </div>
          ${itemActions([
            itemActionButton({ action: "copy-quote", id: item.id, label: "Скопировать текст", icon: COPY_ICON }),
            itemActionButton({ action: "edit-item", type: "quotes", id: item.id, label: "Редактировать", icon: EDIT_ICON, disabled: partnerMissing() }),
            itemActionButton({ action: "delete-item", type: "quotes", id: item.id, label: "Удалить", icon: DELETE_ICON, disabled: partnerMissing() })
          ].join("\n            "))}
        </div>
        <div class="item-meta">
          <span>${esc(formatTimestamp(item.created_at))}</span>
        </div>
      </article>
    `;
  }

  // Год в дне рождения технический (нужен только валидной дате): показываем
  // месяц и число, без возраста.
  function formatBirthday(day) {
    const [, month, date] = String(day || "").split("-").map(Number);
    if (!month || !date) return "";
    const value = new Date(Date.UTC(2000, month - 1, date, 12));
    // timeZone:"UTC": полдень UTC в поясе устройства UTC+13/+14 — уже
    // следующие сутки, и день рождения сдвигался бы на +1.
    return new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", day: "numeric", month: "long" }).format(value);
  }

  function nextDaysLabel(item) {
    const next = nextOccurrence(item);
    if (!next) return "";
    // Бактеты «Сегодня/Завтра» — по календарю ЗРИТЕЛЯ (как calendarDaysFromNow
    // и dateItem), иначе один экран показывал разные подписи у пары в разных
    // поясах. Абсолютный момент next остаётся якорем в поясе пары.
    const days = calendarDaysFromNow(next);
    // Экстремальная разница поясов (зритель UTC+14, пара UTC-12): ближайшее
    // наступление может оказаться чуть раньше полуночи зрителя — «сегодня».
    if (days <= 0) return "Сегодня";
    if (days === 1) return "Завтра";
    return `Через ${days} ${plural(days, "день", "дня", "дней")}`;
  }

  function birthdayItem(item) {
    const label = nextDaysLabel(item);
    // Тап по карточке открывает календарь на ближайшем наступлении: день
    // рождения ежегодный, сырой item.day увёл бы календарь в год рождения.
    // recurs не читаем: сервер ставит его всем дням рождения, но карточка не
    // должна зависеть от того, доехал ли флаг до старых записей.
    const next = nextOccurrence({ ...item, recurs: 1 });
    // next — абсолютный момент в поясе ПАРЫ: календарный ключ извлекаем в том
    // же поясе, иначе при большой разнице часовых поясов data-day указывал
    // на соседнюю дату и карточка открывала не тот день.
    const targetDay = (next && calendarKeyFromDate(next, pairTimeZone())) || item.day || "";
    return `
      <article class="card birthday-card" role="button" tabindex="0" data-action="show-in-calendar" data-day="${esc(targetDay)}" aria-label="Показать в календаре">
        <div class="item-row">
          <div class="item-main">
            <h3 class="item-title">${renderRichText(item.title)}</h3>
            ${typeof tagChipsHtml === "function" ? tagChipsHtml(item.tags || []) : ""}
            <div class="item-meta">
              <div class="item-when-line">
                ${item.is_private ? `<span class="day-chip is-private">Личное</span>` : ""}
                <span class="day-chip is-muted">${esc(formatBirthday(targetDay))}</span>
                ${yearsChip(item, targetDay)}
                ${label ? `<span class="day-chip">${esc(label)}</span>` : ""}
              </div>
            </div>
          </div>
          ${itemActions([
            itemActionButton({ action: "edit-item", type: "dates", id: item.id, label: "Редактировать", icon: EDIT_ICON, disabled: partnerMissing() }),
            itemActionButton({ action: "delete-item", type: "dates", id: item.id, label: "Удалить", icon: DELETE_ICON, disabled: partnerMissing() })
          ].join("\n            "))}
        </div>
      </article>
    `;
  }

  // ------------------------------------------------------------------
  // Места: список «куда сходить» и «Рандом»
  // ------------------------------------------------------------------

  // Общие помощники «случайного выбора» для мест и кино: флаг первого
  // запуска в localStorage, актуальность выпавшей карточки и колода id.
  function randomFlagUsed(key) {
    try { return localStorage.getItem(key) === "1"; } catch { return false; }
  }
  function markRandomFlagUsed(key) {
    try { localStorage.setItem(key, "1"); } catch {}
  }

  // Текущий выбор, если он ещё актуален: элемент удалён или отмечен
  // с другого устройства — stale, вызывающий сбрасывает pickId.
  function findLivePick(list, pickId, isDone) {
    if (!pickId) return { pick: null, stale: false };
    const item = list.find((entry) => Number(entry.id) === Number(pickId));
    if (!item || isDone(item)) return { pick: null, stale: true };
    return { pick: item, stale: false };
  }

  function shuffleIds(list) {
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
    return list;
  }

  // Синхронизация колоды с текущим списком: отмеченные и удалённые элементы
  // выпадают. Новые попадают в начале следующего цикла — дописывать их на ходу
  // нельзя: уже выпавшее снова считалось бы «новым» и повторялось через раз.
  function syncDeckIds(deck, pool) {
    const ids = new Set(pool.map((item) => Number(item.id)));
    return deck.filter((id) => ids.has(id));
  }

  // Колода, а не Math.random() на каждый тап: перемешанный список id, тянем
  // по одному, пока не кончится. Иначе на коротком списке «случайность»
  // возвращала бы одно и то же через раз.
  function shuffledDeck(pool, currentPickId) {
    const deck = shuffleIds(pool.map((item) => Number(item.id)));
    // Не показывать то же место дважды подряд, если есть из чего выбрать.
    if (deck.length > 1 && deck[deck.length - 1] === Number(currentPickId)) {
      [deck[deck.length - 1], deck[0]] = [deck[0], deck[deck.length - 1]];
    }
    return deck;
  }

  function placeList() {
    return mergedArchive("places", appState.places || []);
  }

  function unvisitedPlaces() {
    return placeList().filter((place) => Number(place.visited) !== 1);
  }

  function visitedPlaces() {
    // PD-PLACES-001: посещённое упорядочено по дате визита, а не создания.
    return placeList().filter((place) => Number(place.visited) === 1)
      .slice().sort((a, b) =>
        (Number(b.visited_at) || Number(b.created_at) || 0) - (Number(a.visited_at) || Number(a.created_at) || 0)
        || byRowId(a.id, b.id));
  }

  // Hero-карточка рандома — информер: показывается до первого запуска
  // рандома на этом устройстве и после этого не нужна (флаг в localStorage,
  // как PIN и тема — серверу он не нужен). На пустом списке не показывается:
  // «Пока пусто» уже объясняет, что сначала нужно добавить место.
  const PLACE_RANDOM_KEY = "duoplan.placeRandomUsed";
  function placeRandomUsed() {
    return randomFlagUsed(PLACE_RANDOM_KEY);
  }
  function markPlaceRandomUsed() {
    markRandomFlagUsed(PLACE_RANDOM_KEY);
  }

  // Активный рандом общий для пары: выбранная карточка хранится на сервере
  // (pairs.place_pick_id / movie_pick_id), поэтому партнёр видит тот же
  // результат и после перезахода — пока кто-то не нажмёт «Закрыть»,
  // «Следующее» или не отметит элемент просмотренным/посещённым.
  function syncPairPicks() {
    const pair = appState?.pair;
    if (!pair) return;
    placePickId = pair.place_pick ?? null;
    moviePickId = pair.movie_pick ?? null;
  }

  async function savePairPick(fields) {
    appState = await request("/api/pair/pick", { method: "POST", body: fields });
  }

  // Флаг «очистка уже летит»: устаревший pick (элемент удалён/отмечен в
  // обход обработчиков) снимаем на сервере один раз, иначе каждый render
  // будет слать повторный запрос.
  const pickClearInFlight = { place: false, movie: false };
  function clearStalePairPick(type) {
    if (pickClearInFlight[type]) return;
    pickClearInFlight[type] = true;
    request("/api/pair/pick", { method: "POST", body: type === "place" ? { place: null } : { movie: null } })
      .then((state) => { appState = state; render(); })
      .catch(() => {})
      .finally(() => { pickClearInFlight[type] = false; });
  }

  // Текущий выпавший выбор. Если место успели удалить или отметить с другого
  // устройства, карточка тихо снимается — показывать нечего.
  function currentPlacePick() {
    const { pick, stale } = findLivePick(placeList(), placePickId, (place) => Number(place.visited) === 1);
    if (stale) {
      placePickId = null;
      if (appState?.pair?.place_pick != null) clearStalePairPick("place");
    }
    return pick;
  }

  function syncPlaceDeck(pool) {
    placeDeck = syncDeckIds(placeDeck, pool);
    return pool;
  }

  function drawPlace() {
    const pool = syncPlaceDeck(unvisitedPlaces());
    if (!pool.length) {
      placePickId = null;
      return null;
    }
    if (!placeDeck.length) {
      placeDeck = shuffledDeck(pool, placePickId);
    }
    placePickId = placeDeck.pop();
    return placePickId;
  }

  function renderPlacePick(place) {
    return `
      <article class="card place-pick" aria-live="polite">
        <p class="eyebrow">Вам выпало</p>
        <h2 class="place-pick-title">${esc(place.title)}</h2>
        ${place.note ? `<p class="place-pick-note">${renderRichText(place.note)}</p>` : ""}
        <div class="place-actions">
          <button class="primary full" type="button" data-action="place-visited" data-id="${place.id}">Посетили</button>
          <button class="secondary full" type="button" data-action="random-place">Следующее</button>
          <button class="secondary full" type="button" data-action="close-pick">Закрыть</button>
          ${place.url ? `<button class="secondary full" type="button" data-action="open-url" data-url="${esc(place.url)}">Открыть ссылку</button>` : ""}
        </div>
      </article>
    `;
  }

  function placeItem(place) {
    const visited = Number(place.visited) === 1;
    const locked = partnerMissing();
    const by = visited && place.visited_by && Number(place.visited_by) !== Number(appState.user?.tg_id)
      ? `<span class="day-chip is-muted">отметил партнёр</span>` : "";
    return `
      <article class="card${visited ? " is-visited" : ""}">
        <div class="item-row">
          <div class="item-main">
            <h3 class="item-title">${esc(place.title)}</h3>
            ${place.note ? `<p class="place-note">${renderRichText(place.note)}</p>` : ""}
            ${visited ? `<div class="item-meta"><span class="day-chip">${esc(formatTimestamp(place.visited_at) || "Посещено")}</span>${by}</div>` : ""}
          </div>
          ${itemActions([
            itemActionButton(visited
              ? { action: "place-unvisited", id: place.id, label: "Вернуть в список", icon: REOPEN_ICON, disabled: locked }
              : { action: "place-visited", id: place.id, label: "Отметить посещённым", icon: DONE_ICON, disabled: locked }),
            ...(place.url ? [itemActionButton({ action: "open-url", url: place.url, label: "Ссылка", icon: LINK_ICON })] : []),
            itemActionButton({ action: "edit-item", type: "places", id: place.id, label: "Редактировать", icon: EDIT_ICON, disabled: locked }),
            itemActionButton({ action: "delete-item", type: "places", id: place.id, label: "Удалить", icon: DELETE_ICON, disabled: locked })
          ].join("\n            "))}
        </div>
      </article>
    `;
  }

  function renderPlacesBody() {
    const open = unvisitedPlaces();
    const visited = visitedPlaces();
    const total = open.length + visited.length;
    const disabledClass = partnerMissing() ? " is-disabled" : "";
    const pick = currentPlacePick();
    const empty = !total;
    const heroUsed = placeRandomUsed();
    let html = "";
    // Пустой список — как в «Кино»: «Добавить место» живёт в карточке
    // «Пока пусто», а не отдельной кнопкой над списком.
    if (empty) {
      html += `
        <section class="card">
          <h3>Пока пусто</h3>
          <p>Добавьте кафе, парк или другое место, куда давно хотели выбраться</p>
          <button class="primary full card-action${disabledClass}" type="button" data-action="add-place">Добавить место</button>
        </section>
      `;
    }
    // «Рандом» — кнопка внутри карточки-информера до первого запуска на этом
    // устройстве; после первого выбора карточка исчезает, а кнопка
    // возвращается отдельной — под «Добавить место». На пустом списке
    // информер не показываем: записей для выбора ещё нет.
    if (!heroUsed && !empty) {
      const hint = open.length ? "" : "Все места уже посещены — добавьте новое";
      html += `
        <section class="card place-hero">
          <h3>Не знаете, куда пойти?</h3>
          <p>Приложение выберет случайное место из списка. Отметить посещение можно отдельно — уже после того, как сходите</p>
          ${hint ? `<p class="place-count">${hint}</p>` : ""}
          <button class="secondary full card-action${disabledClass}" type="button" data-action="random-place">Рандом</button>
        </section>
      `;
    }
    if (pick) html += renderPlacePick(pick);
    if (!empty) {
      html += `<button class="primary full add-button${disabledClass}" type="button" data-action="add-place">Добавить место</button>`;
      // «Рандом» живёт под «Добавить место» и окрашен нейтрально, как кнопки
      // карточек «Нашей пары» (.secondary — следует теме, а не акценту).
      if (heroUsed) html += `<button class="secondary full place-random" type="button" data-action="random-place">Рандом</button>`;
      if (open.length) {
        html += `<div class="section-head-inline"><h3>Хотим посетить · ${open.length}</h3></div>`;
        html += open.map((place) => placeItem(place)).join("");
      }
      if (visited.length) {
        html += `<div class="section-head-inline"><h3>Посещённые · ${visited.length}</h3></div>`;
        html += visited.map((place) => placeItem(place)).join("");
      }
    }
    // PD-PLACES-001: архив общий для open/visited — счётчик относится ко всему списку.
    return html + archiveMoreHtml("places", (appState.places || []).length, "Показать ещё из всего списка");
  }

  // ------------------------------------------------------------------
  // Путешествия: желанные поездки в дальние города и страны (сегмент
  // вкладки «Места»). Механика та же, что у мест, но без ссылок и рандома.
  // ------------------------------------------------------------------
  function tripList() {
    return mergedArchive("trips", appState.trips || []);
  }

  function openTrips() {
    return tripList().filter((trip) => Number(trip.visited) !== 1);
  }

  function visitedTrips() {
    // PD-PLACES-001: «Съездили» — по дате отметки, как «Посещённые» места.
    return tripList().filter((trip) => Number(trip.visited) === 1)
      .slice().sort((a, b) =>
        (Number(b.visited_at) || Number(b.created_at) || 0) - (Number(a.visited_at) || Number(a.created_at) || 0)
        || byRowId(a.id, b.id));
  }

  // Доступные для прикрепления копилки: только общие и ещё не завершённые.
  // Личные копилки и «Накоплено» в поездку не попадают — поездка общая.
  function availableTripSavings() {
    return savingsList().filter((saving) =>
      saving.kind === "shared" && !savingIsFull(saving));
  }

  // Поля привязки копилки в диалоге поездки. value="" — без копилки,
  // value="new" — создать общую копилку вместе с поездкой. Блок новых полей
  // показывается переключателем в общем change-обработчике диалога.
  function tripSavingFormFields(savings, selectedId) {
    const options = savings.map((saving) => {
      // BUG-2A-02: текущая копилка поездки может быть недоступна для новой
      // привязки (заполнена) или скрыта от партнёра (стала личной — сервер
      // не отдаст её название). Пункт остаётся в списке с честной подписью:
      // связь сохранится, но выбрать заново нельзя.
      const label = saving.tripCurrentHidden
        ? "Текущая копилка (привязку можно только сохранить)"
        : `${esc(saving.title)} · ${esc(formatAmount(saving.collected))} из ${esc(formatAmount(saving.target))}${saving.tripCurrent ? " · текущая (привязку можно только сохранить)" : ""}`;
      return `<option value="${saving.id}"${Number(selectedId) === Number(saving.id) ? " selected" : ""}>${label}</option>`;
    }).join("");
    return `
      <label class="field"><span>Копилка на поездку</span><select name="saving_choice" data-trip-saving-choice>
        <option value=""${selectedId ? "" : " selected"}>Без копилки</option>
        ${options}
        <option value="new">Создать новую копилку</option>
      </select></label>
      <div data-trip-new-saving${selectedId === "new" ? "" : " hidden"}>
        <label class="field"><span>Название копилки</span><input name="new_saving_title" data-fmt="none" maxlength="120" placeholder="Например, ${esc("Поездка")}" ${selectedId === "new" ? "required" : ""}></label>
        <label class="field"><span>Сколько нужно накопить</span><input name="new_saving_target" type="number" inputmode="numeric" min="1" step="1" placeholder="30000" ${selectedId === "new" ? "required" : ""}></label>
        <p class="settings-hint">Новая копилка будет общей — пополнять её смогут оба.</p>
      </div>
    `;
  }

  function tripSavingChip(trip) {
    if (!trip.saving_id) return "";
    const saving = savingsList().find((item) => Number(item.id) === Number(trip.saving_id));
    if (!saving) return "";
    const percent = Number(saving.target) > 0
      ? Math.min(100, Math.round((Number(saving.collected) / Number(saving.target)) * 100))
      : 0;
    return `<span class="day-chip">Копилка «${esc(saving.title)}» · ${esc(formatAmount(saving.collected))} из ${esc(formatAmount(saving.target))} · ${percent}%</span>`;
  }

  function tripItem(trip) {
    const visited = Number(trip.visited) === 1;
    const locked = partnerMissing();
    const by = visited && trip.visited_by && Number(trip.visited_by) !== Number(appState.user?.tg_id)
      ? `<span class="day-chip is-muted">отметил партнёр</span>` : "";
    return `
      <article class="card${visited ? " is-visited" : ""}">
        <div class="item-row">
          <div class="item-main">
            <h3 class="item-title">${esc(trip.title)}</h3>
            ${trip.note ? `<p class="place-note">${renderRichText(trip.note)}</p>` : ""}
            ${tripSavingChip(trip) ? `<div class="item-meta">${tripSavingChip(trip)}</div>` : ""}
            ${visited ? `<div class="item-meta"><span class="day-chip">${esc(formatTimestamp(trip.visited_at) || "Съездили")}</span>${by}</div>` : ""}
          </div>
          ${itemActions([
            itemActionButton(visited
              ? { action: "trip-unvisited", id: trip.id, label: "Вернуть в список", icon: REOPEN_ICON, disabled: locked }
              : { action: "trip-visited", id: trip.id, label: "Отметить съездили", icon: DONE_ICON, disabled: locked }),
            itemActionButton({ action: "edit-item", type: "trips", id: trip.id, label: "Редактировать", icon: EDIT_ICON, disabled: locked }),
            itemActionButton({ action: "delete-item", type: "trips", id: trip.id, label: "Удалить", icon: DELETE_ICON, disabled: locked })
          ].join("\n            "))}
        </div>
      </article>
    `;
  }

  function renderTripsBody() {
    const open = openTrips();
    const visited = visitedTrips();
    const total = open.length + visited.length;
    const disabledClass = partnerMissing() ? " is-disabled" : "";
    let html = "";
    if (!total) {
      html += `
        <section class="card">
          <h3>Пока пусто</h3>
          <p>Добавьте город или страну, куда мечтаете съездить вдвоём</p>
          <button class="primary full card-action${disabledClass}" type="button" data-action="add-trip">Добавить поездку</button>
        </section>
      `;
      return html + archiveMoreHtml("trips", (appState.trips || []).length, "Показать ещё из всего списка");
    }
    html += `<button class="primary full add-button${disabledClass}" type="button" data-action="add-trip">Добавить поездку</button>`;
    if (open.length) {
      html += `<div class="section-head-inline"><h3>Хотим съездить · ${open.length}</h3></div>`;
      html += open.map((trip) => tripItem(trip)).join("");
    }
    if (visited.length) {
      html += `<div class="section-head-inline"><h3>Съездили · ${visited.length}</h3></div>`;
      html += visited.map((trip) => tripItem(trip)).join("");
    }
    return html + archiveMoreHtml("trips", (appState.trips || []).length, "Показать ещё из всего списка");
  }

  // ------------------------------------------------------------------
  // Кино: избранное к просмотру с данными IMDb (сегмент вкладки «Планы»)
  // ------------------------------------------------------------------
  // PD-MOVIES-001: архив разделён так же, как tasks/done_tasks и goals/done_goals.
  function movieList() {
    return mergedArchive("movies", appState.movies || []);
  }

  function watchedMovieList() {
    return mergedArchive("watched_movies", appState.completedMovies || []);
  }

  function openMovies() {
    return movieList().filter((movie) => Number(movie.watched) !== 1);
  }

  function watchedMovies() {
    return watchedMovieList().filter((movie) => Number(movie.watched) === 1);
  }

  // Пилюля оценки: серая (0–3.9 и «нет оценки»), красная (4–5.9),
  // жёлтая (6–7.9), зелёная (8–10). Порог общий для IMDb, TMDB и RAofP.
  function scorePill(label, rating) {
    const r = Number(rating);
    if (!Number.isFinite(r) || r <= 0) return `<span class="day-chip is-rating-gray">${label} —</span>`;
    const cls = r < 4 ? "is-rating-gray" : r < 6 ? "is-rating-red" : r < 8 ? "is-rating-yellow" : "is-rating-green";
    return `<span class="day-chip ${cls}">${label} ${r.toFixed(1)}</span>`;
  }

  function ratingPill(rating, source = "imdb") {
    return scorePill(source === "tmdb" ? "TMDB" : "IMDb", rating);
  }

  // RAofP — rating assessment of the pair: среднее оценок обоих партнёров.
  function raofpPill(movie) {
    return scorePill("RAofP", movie?.pair_rating);
  }

  // Сетка оценок 1..10: только целые числа, выбор обязателен (required на
  // радио-группе не даёт отправить форму без оценки).
  function ratingField() {
    const options = Array.from({ length: 10 }, (_, index) => index + 1)
      .map((value) => `<label class="rating-option"><input type="radio" name="rating" value="${value}" required><span>${value}</span></label>`)
      .join("");
    return `<div class="rating-grid">${options}</div>`;
  }

  // Общий диалог оценки: «Просмотрено» (оценка обязательна для перехода
  // в «Просмотренные») и «Оценить» для второго партнёра.
  function openRatingDialog(movie, { path, hint, toast, clearPick = false }) {
    openDialog({
      title: movie?.kind === "series" ? "Оцените сериал" : "Оцените фильм",
      fields: `<p class="settings-hint">${hint}</p>${ratingField()}`,
      submitLabel: "Оценить",
      onSubmit: async (formData) => {
        const state = await request(path, { method: "POST", body: { rating: Number(formData.get("rating")) } });
        if (movie?.group_id) movieGroupDetails.delete(movie.group_id);
        if (clearPick) moviePickId = null;
        // Архивная карточка фильма (201+) не входит в /api/state: перекачиваем
        // загруженные страницы, иначе my_rating/pair_rating остались бы старыми.
        removeFromArchiveCache("movies", movie.id);
        await revalidateArchiveCache();
        haptic();
        showToast(toast);
        return state;
      }
    });
  }

  // «Остановились»: у фильма — одна строка времени («1:23:45»), у сериала —
  // сезон и серия из состава TMDB плюс необязательное время. Пустое время у
  // фильма снимает отметку (position: null); у сериала сброс — отдельной кнопкой.
  function movieResumeParse(position) {
    const text = String(position || "").trim();
    const season = /(\d+)\s*сезон(?:а|ов)?/i.exec(text);
    const episode = /(\d+)\s*сер(?:ия|ии|ий)/i.exec(text);
    const time = /\d{1,3}:\d{2}(?::\d{2})?/.exec(text)?.[0] || "";
    return {
      season: season ? Number(season[1]) : null,
      episode: episode ? Number(episode[1]) : null,
      time: time || (!season && !episode ? text : "")
    };
  }

  function movieResumeEpisodeOptions(count, selected) {
    const total = Math.max(0, Math.floor(Number(count) || 0));
    if (!total) return `<option value="" selected disabled>Нет данных о сериях</option>`;
    const options = [];
    if (selected == null) options.push(`<option value="" selected disabled>Выберите серию</option>`);
    for (let episode = 1; episode <= Math.min(total, 500); episode += 1) {
      options.push(`<option value="${episode}"${episode === selected ? " selected" : ""}>${episode}</option>`);
    }
    return options.join("");
  }

  // Серия — выпадающий список, когда TMDB отдал episode_count сезона; без него
  // остаётся числовой ввод, иначе обязательный пустой select блокировал бы
  // сохранение точки просмотра.
  function movieResumeEpisodeControl(count, selected) {
    const total = Math.max(0, Math.floor(Number(count) || 0));
    if (total > 0) {
      return `<select name="episode" required data-resume-episode>${movieResumeEpisodeOptions(total, selected)}</select>`;
    }
    return `<input name="episode" type="number" min="1" step="1" inputmode="numeric" required data-fmt="none" data-resume-episode value="${Number.isInteger(selected) ? selected : ""}" placeholder="Номер серии">`;
  }

  function movieResumeSeriesFields(movie, options, parsed) {
    const seasons = (options?.seasons || []).filter((season) => Number(season?.season) > 0);
    // Без состава TMDB и без числа сезонов в карточке остаётся старый свободный
    // ввод — иначе точку просмотра для такого сериала было бы не сохранить.
    if (!seasons.length) {
      return `<label class="field"><span>Время остановки</span>
        <input name="position" type="text" data-fmt="none" maxlength="60" autocomplete="off" value="${esc(movie.resume_position || "")}" placeholder="Например: 2 сезон, 5 серия · 34:12"></label>
        <p class="settings-hint">Не удалось получить состав сериала — укажите точку просмотра текстом.</p>`;
    }
    const selectedSeason = seasons.some((season) => Number(season.season) === parsed.season) ? parsed.season : null;
    const seasonOption = seasons.find((season) => Number(season.season) === selectedSeason) || null;
    const episodeCount = seasonOption?.episodes ?? (seasonOption ? options?.episodes_total : null);
    const episodeSelected = selectedSeason && parsed.episode && Number(parsed.episode) <= Number(episodeCount) ? parsed.episode : null;
    const seasonOptions = seasons.map((season) => `<option value="${Number(season.season)}"${Number(season.season) === selectedSeason ? " selected" : ""}>Сезон ${Number(season.season)}</option>`).join("");
    const episodeControl = selectedSeason
      ? movieResumeEpisodeControl(episodeCount, episodeSelected)
      : `<select name="episode" required data-resume-episode><option value="" selected disabled>Сначала выберите сезон</option></select>`;
    return `
      <label class="field"><span>Сезон</span>
        <select name="season" required data-resume-season>
          <option value="" disabled${selectedSeason ? "" : " selected"}>Выберите сезон</option>
          ${seasonOptions}
        </select></label>
      <label class="field"><span>Серия</span>${episodeControl}</label>
      <label class="field"><span>Время остановки (не обязательно)</span>
        <input name="position" type="text" data-fmt="none" maxlength="60" autocomplete="off" value="${esc((parsed.time || "").slice(0, 60))}" placeholder="Например: 34:12"></label>
      <p class="settings-hint">Отметка появится чипом в карточке.</p>
    `;
  }

  function movieResumeCompose(movie, formData) {
    const time = String(formData.get("position") || "").trim();
    if (movie?.kind !== "series") return time || null;
    // Запасной текстовый вариант: полей season/episode в форме нет.
    if (formData.get("season") == null || formData.get("episode") == null) return time || null;
    const season = Number(formData.get("season"));
    const episode = Number(formData.get("episode"));
    if (!Number.isInteger(season) || season <= 0 || !Number.isInteger(episode) || episode <= 0) {
      throw new Error("Выберите сезон и серию");
    }
    const label = `${season} ${plural(season, "сезон", "сезона", "сезонов")}, ${episode} ${plural(episode, "серия", "серии", "серий")}`;
    return time ? `${label} · ${time}` : label;
  }

  function openMovieResumeDialog(movie) {
    const parsed = movieResumeParse(movie.resume_position);
    const save = async (position) => {
      appState = await request(`/api/movies/${movie.id}/resume`, {
        method: "POST",
        body: { position }
      });
      if (movie.group_id) movieGroupDetails.delete(movie.group_id);
      haptic();
      showToast(position ? "Точка просмотра сохранена" : "Отметка снята");
      revalidateArchiveCache();
      return appState;
    };
    if (movie.kind !== "series") {
      openDialog({
        title: "Остановились",
        fields: `<label class="field"><span>Время остановки</span>
          <input name="position" type="text" data-fmt="none" maxlength="60" autocomplete="off" value="${esc(movie.resume_position || "")}" placeholder="Например: 1:23:45"></label>
          <p class="settings-hint">Отметка появится чипом в карточке.</p>`,
        submitLabel: "Сохранить",
        onSubmit: async (formData) => save(movieResumeCompose(movie, formData))
      });
      return;
    }
    const config = {
      title: "Остановились",
      fields: `<p class="movie-details-empty">Загружаем сезоны и серии…</p>`,
      submitLabel: "Сохранить",
      resumeOptions: null,
      onSubmit: async (formData) => {
        if (!config.resumeOptions) throw new Error("Дождитесь загрузки сезонов и серий");
        return save(movieResumeCompose(movie, formData));
      }
    };
    openDialog(config);
    dialogSubmit.disabled = true;
    const context = dialogContext;
    request(`/api/movies/${movie.id}/resume-options`)
      .then((data) => {
        if (dialogContext !== context || !dialog.open) return;
        config.resumeOptions = data || {};
        dialogFields.innerHTML = movieResumeSeriesFields(movie, config.resumeOptions, parsed);
        dialogSubmit.disabled = false;
      })
      .catch((error) => {
        if (dialogContext !== context || !dialog.open) return;
        dialogFields.innerHTML = `<p class="movie-details-empty">${esc(error?.message || "Не удалось загрузить состав сериала")}</p>`;
      });
  }

  // Статусы TMDB — по-русски; неизвестные не показываем.
  const MOVIE_STATUS_RU = {
    Released: "Вышел",
    Ended: "Завершён",
    "Returning Series": "Продолжается",
    "In Production": "В производстве",
    "Post Production": "Постпродакшн",
    Canceled: "Отменён",
    Planned: "Запланирован",
    Rumored: "Слухи"
  };

  // Окно карточки: описание, все жанры, актёры, режиссёр/создатели, премьера,
  // длительность, статус и рейтинги RT/Metacritic. Данные приходят из
  // /api/movies/:id/details (TMDB ru + OMDb) и кешируются на сервере.
  function renderMovieDetails(movie, details) {
    if (!details) {
      return `<p class="movie-details-empty">Описание пока недоступно — попробуйте открыть карточку позже.</p>`;
    }
    const genres = (details.genres || []).filter(Boolean);
    const actors = (details.actors || []).filter(Boolean);
    const director = (details.director || []).filter(Boolean);
    const pills = [
      ratingPill(movie.rating, movie.rating_source),
      movie.pair_rating ? raofpPill(movie) : "",
      details.rt ? `<span class="day-chip is-muted">RT ${esc(details.rt)}</span>` : "",
      details.metascore ? `<span class="day-chip is-muted">Metacritic ${esc(details.metascore)}</span>` : ""
    ].filter(Boolean).join("");
    const length = formatMovieLength(movie);
    const facts = [];
    if (director.length) facts.push([movie.kind === "series" ? "Создатели" : "Режиссёр", director.join(", ")]);
    if (actors.length) facts.push(["В главных ролях", actors.join(", ")]);
    if (details.released) facts.push(["Премьера", formatDay(details.released)]);
    if (length) facts.push(["Длительность", length]);
    if (movie.resume_position) facts.push(["Остановились на", movie.resume_position]);
    const status = MOVIE_STATUS_RU[details.status];
    if (status) facts.push(["Статус", status]);
    return `
      ${details.tagline ? `<p class="movie-details-tagline">${esc(details.tagline)}</p>` : ""}
      <div class="movie-details-pills">${pills}</div>
      ${genres.length ? `<div class="movie-details-genres">${genres.map((genre) => `<span class="day-chip is-muted">${esc(genre)}</span>`).join("")}</div>` : ""}
      ${details.plot ? `<p class="movie-details-plot">${esc(details.plot)}</p>` : ""}
      ${facts.length ? `<dl class="movie-details-facts">${facts.map(([term, value]) => `<div class="movie-details-fact"><dt>${esc(term)}</dt><dd>${esc(value)}</dd></div>`).join("")}</dl>` : ""}
      ${details.plot_lang === "en" ? `<p class="movie-details-note">Описание на английском: русского перевода пока нет.</p>` : ""}
    `;
  }

  // Тап по карточке: окно открывается сразу с заглушкой, детали подставляются
  // после ответа сервера. Если диалог успели закрыть/сменить — ответ игнорим.
  function openMovieDetails(movie) {
    openDialog({
      title: movie.title,
      fields: `<p class="movie-details-empty">Загружаем описание…</p>`,
      submitLabel: null,
      readOnly: true,
      cancelLabel: "Закрыть"
    });
    const context = dialogContext;
    request(`/api/movies/${movie.id}/details`)
      .then((data) => {
        if (dialogContext !== context || !dialog.open) return;
        dialogFields.innerHTML = renderMovieDetails(movie, data.details);
      })
      .catch(() => {
        if (dialogContext !== context || !dialog.open) return;
        dialogFields.innerHTML = `<p class="movie-details-empty">Не удалось загрузить описание. Попробуйте позже.</p>`;
      });
  }

  // Длительность без пилюли: у фильма — хронометраж, у сериала — сезоны
  // и общие серии. Чего IMDb не отдал — того не показываем.
  function formatMovieLength(movie) {
    if (movie.kind === "series") {
      const parts = [];
      const seasons = Number(movie.seasons);
      if (seasons) parts.push(`${seasons} ${plural(seasons, "сезон", "сезона", "сезонов")}`);
      const episodes = Number(movie.episodes);
      if (episodes) parts.push(`${episodes} ${plural(episodes, "серия", "серии", "серий")}`);
      return parts.join(" · ");
    }
    const minutes = Number(movie.runtime);
    if (!minutes) return "";
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    if (hours && rest) return `${hours} ч ${rest} мин`;
    if (hours) return `${hours} ч`;
    return `${rest} мин`;
  }

  function movieItem(movie) {
    const watched = Number(movie.watched) === 1;
    // Режим создания группы: чекбокс на каждой свободной записи. Групповые
    // части не выбираются — один фильм не может быть в двух группах.
    const selecting = Boolean(movieGroupSelection) && !movie.group_id;
    const selected = selecting && movieGroupSelection.has(Number(movie.id));
    const checkHtml = selecting
      ? `<button class="group-check${selected ? " is-on" : ""}" type="button" data-action="group-toggle-movie" data-id="${movie.id}" role="checkbox" aria-checked="${selected}" aria-label="${selected ? "Снять выбор" : "Выбрать для группы"}: ${esc(movie.title)}"></button>`
      : "";
    // «Объединить в группу» — только у записей вне групп и вне режима выбора.
    const groupAction = !selecting && !movie.group_id
      ? itemActionButton({ action: "group-movie", id: movie.id, label: "Объединить в группу", icon: LINK_ICON, disabled: partnerMissing() })
      : "";
    // В IMDb жанры приходят списком — для пилюли берём первый.
    const genre = movie.genres ? String(movie.genres).split(",")[0].trim() : "";
    const yearPill = movie.year ? `<span class="day-chip is-muted">${esc(movie.year)}</span>` : "";
    const length = formatMovieLength(movie);
    // PD-MOVIES-001: действия карточки визуально недоступны без партнёра.
    const locked = partnerMissing();
    // Карточка — обычный контейнер: внутри неё живут самостоятельные кнопки
    // (просмотрено, ссылка, удалить…), поэтому role="button" на <article>
    // вложил бы интерактив в интерактив. Тап по фону по-прежнему работает
    // через data-action, а клавиатурное открытие даёт кнопка в заголовке.
    const openAction = selecting ? "group-toggle-movie" : "open-movie";
    const openLabel = selecting
      ? (selected ? "Снять выбор" : "Выбрать для группы")
      : "Открыть описание";
    return `
      <article class="card movie-card${watched ? " movie-watched" : ""}${selecting ? " is-selecting" : ""}${selected ? " is-selected" : ""}" data-action="${openAction}" data-id="${movie.id}">
        ${checkHtml}
        <div class="item-row">
          <div class="item-main">
            <h3 class="item-title"><button class="movie-title-open" type="button" data-action="${openAction}" data-id="${movie.id}" aria-label="${openLabel}: ${esc(movie.title)}">${esc(movie.title)}</button></h3>
            ${genre || movie.year ? `<div class="item-meta">${genre ? `<span class="day-chip is-muted">${esc(genre)}</span>` : ""}${yearPill}</div>` : ""}
            <div class="item-meta">
              ${ratingPill(movie.rating, movie.rating_source)}
              ${length ? `<span>${esc(length)}</span>` : ""}
              ${movie.resume_position ? `<span class="day-chip is-resume" title="Точка, на которой остановились">▶ ${esc(movie.resume_position)}</span>` : ""}
            </div>
            ${watched ? `<div class="item-meta">${raofpPill(movie)}</div>` : ""}
            ${watched ? `<div class="item-meta"><span class="day-chip">${esc(formatTimestamp(movie.watched_at) || "Просмотрено")}</span>${movie.watched_by && Number(movie.watched_by) !== Number(appState.user?.tg_id) ? `<span class="day-chip is-muted">отметил партнёр</span>` : ""}</div>` : ""}
          </div>
          ${itemActions([
            itemActionButton(watched
              ? { action: "movie-unwatched", id: movie.id, label: "Вернуть в список", icon: REOPEN_ICON, disabled: locked }
              : { action: "movie-watched", id: movie.id, label: "Просмотрено", icon: DONE_ICON, disabled: locked }),
            ...(watched && movie.my_rating != null ? [itemActionButton({ action: "rate-movie", id: movie.id, label: "Изменить оценку", icon: EDIT_ICON, disabled: locked })] : []),
            ...(movie.url ? [itemActionButton({ action: "open-url", url: movie.url, label: "Ссылка", icon: LINK_ICON })] : []),
            ...(groupAction ? [groupAction] : []),
            // «Остановились» — только у просматриваемых: у просмотренных
            // точка уже не нужна (сервер сбрасывает её при «Просмотрено»).
            ...(!watched ? [
              itemActionButton({
                action: "movie-resume",
                id: movie.id,
                label: movie.resume_position ? "Изменить точку просмотра" : "Остановились",
                icon: RESUME_ICON, disabled: locked
              }),
              ...(movie.resume_position ? [itemActionButton({ action: "movie-resume-clear", id: movie.id, label: "Сбросить точку просмотра", icon: DELETE_ICON, disabled: locked })] : [])
            ] : []),
            itemActionButton({ action: "delete-item", type: "movies", id: movie.id, label: "Удалить", icon: DELETE_ICON, disabled: locked })
          ].join("\n            "))}
        </div>
        ${watched && movie.my_rating == null ? `<button class="secondary full card-action${locked ? " is-disabled" : ""}" type="button" data-action="rate-movie" data-id="${movie.id}"${locked ? " disabled" : ""}>Оценить</button>` : ""}
      </article>
    `;
  }

  // Текущий выпавший фильм. Удалённый или просмотренный с другого устройства
  // тихо снимается с карточки — показывать нечего.
  function currentMoviePick() {
    const { pick, stale } = findLivePick(movieList(), moviePickId, (movie) => Number(movie.watched) === 1);
    if (stale) {
      moviePickId = null;
      if (appState?.pair?.movie_pick != null) clearStalePairPick("movie");
    }
    return pick;
  }

  // Колода «Кино» — та же механика, что у мест: перемешанный список id
  // без повторов, отмеченное/удалённое выпадает, новое — в следующем цикле.
  function syncMovieDeck(pool) {
    movieDeck = syncDeckIds(movieDeck, pool);
    return pool;
  }

  function drawMovie() {
    const pool = syncMovieDeck(openMovies());
    if (!pool.length) {
      moviePickId = null;
      return null;
    }
    if (!movieDeck.length) {
      movieDeck = shuffledDeck(pool, moviePickId);
    }
    moviePickId = movieDeck.pop();
    return moviePickId;
  }

  function renderMoviePick(movie) {
    const length = formatMovieLength(movie);
    // Выпавшая часть группы (решение владельца 2026-11-22): карточка
    // предлагает группу и конкретную часть с точкой продолжения —
    // «Сага» → «Часть 2» → «▶ 2 сезон, 5 серия · 34:12» — а не одиночный
    // фильм, у которого группа и точка отсутствуют.
    const group = movie.group_id ? movieGroupMap().get(movie.group_id) : null;
    const titleAria = group
      ? `Открыть описание: ${movie.title} из «${group.title}»`
      : `Открыть описание: ${movie.title}`;
    return `
      <article class="card place-pick movie-pick" aria-live="polite" data-action="open-movie" data-id="${movie.id}">
        <p class="eyebrow">Вам выпало</p>
        <h2 class="place-pick-title"><button class="movie-title-open" type="button" data-action="open-movie" data-id="${movie.id}" aria-label="${esc(titleAria)}">${esc(group ? group.title : movie.title)}</button></h2>
        ${group ? `<p class="place-pick-note">${esc(movie.title)}</p>` : ""}
        <div class="item-meta">
          ${movie.resume_position ? `<span class="day-chip is-resume" title="Точка, на которой остановились">▶ ${esc(movie.resume_position)}</span>` : ""}
          ${ratingPill(movie.rating, movie.rating_source)}
          ${length ? `<span>${esc(length)}</span>` : ""}
        </div>
        <div class="place-actions">
          <button class="primary full" type="button" data-action="movie-watched" data-id="${movie.id}">Просмотрели</button>
          <button class="secondary full" type="button" data-action="movie-resume" data-id="${movie.id}">${movie.resume_position ? "Изменить точку просмотра" : "Остановились"}</button>
          <button class="secondary full" type="button" data-action="random-movie">Следующее</button>
          <button class="secondary full" type="button" data-action="close-pick">Закрыть</button>
        </div>
      </article>
    `;
  }

  // Hero-карточка кино — информер, как у мест: до первого запуска рандома
  // на этом устройстве (флаг в localStorage), потом не нужна. На пустом
  // списке не показывается — «Пока пусто» уже объясняет следующий шаг.
  const MOVIE_RANDOM_KEY = "duoplan.movieRandomUsed";
  function movieRandomUsed() {
    return randomFlagUsed(MOVIE_RANDOM_KEY);
  }
  function markMovieRandomUsed() {
    markRandomFlagUsed(MOVIE_RANDOM_KEY);
  }

  // Тело вкладки «Планы» для вида «Кино». «Рандом» живёт в карточке-информере
  // до первого запуска рандома (флаг в localStorage); после — карточка
  // исчезает, и кнопка возвращается отдельной, под «Найти кино».
  // Пустой список: «Найти кино» живёт в карточке «Пока пусто»,
  // карточка «Рандом» — под ней.
  // Сортировка списков «Кино». Выбор живёт отдельно для «В планах» и
  // «Просмотрено»: у просмотренных есть RAofP, у планов — нет.
  // Тип (фильм/сериал) — не критерий сортировки, а отдельный фильтр:
  // пользователь сначала выбирает, что показывать, потом — как сортировать.
  const MOVIE_SORT_OPTIONS = [
    ["added", "По добавлению"],
    ["year", "Год"],
    ["rating", "Оценка IMDb/TMDB"],
    ["runtime", "Длительность"],
    ["genre", "Жанр"]
  ];
  const MOVIE_SORT_DIR = {
    added: "desc", year: "desc", rating: "desc", runtime: "desc", genre: "asc", raofp: "desc"
  };
  const MOVIE_KIND_OPTIONS = [["all", "Все"], ["movie", "Фильмы"], ["series", "Сериалы"]];
  const movieKindFilter = {
    open: "all",
    watched: "all"
  };

  function filterMoviesByKind(list, view) {
    const kind = movieKindFilter[view] || "all";
    if (kind === "all") return list;
    return list.filter((movie) => (movie.kind === "series" ? "series" : "movie") === kind);
  }
  const movieSort = {
    open: { key: "added", dir: "desc" },
    watched: { key: "added", dir: "desc" }
  };

  function movieSortOptions(view) {
    return view === "watched" ? [...MOVIE_SORT_OPTIONS, ["raofp", "RAofP"]] : MOVIE_SORT_OPTIONS;
  }

  // Числовое/строковое значение ключа. null — «нет данных», такие записи
  // всегда уходят в конец независимо от направления.
  function movieSortValue(movie, key) {
    if (key === "added") return Number(movie.created_at) || 0;
    if (key === "year") return Number(movie.year) || null;
    if (key === "rating") return Number(movie.rating) > 0 ? Number(movie.rating) : null;
    if (key === "runtime") {
      // У сериала хронометража нет — длину сравниваем по числу серий.
      if (movie.kind === "series") return Number(movie.episodes) > 0 ? Number(movie.episodes) : null;
      return Number(movie.runtime) > 0 ? Number(movie.runtime) : null;
    }
    if (key === "genre") {
      const genre = movie.genres ? String(movie.genres).split(",")[0].trim().toLowerCase() : "";
      return genre || null;
    }
    // PD-MOVIES-001: отсутствующая оценка — null, а не 0/NaN: sortMovies
    // стабильно отправляет такие карточки в конец в обоих направлениях.
    if (key === "raofp") return Number(movie.pair_rating) > 0 ? Number(movie.pair_rating) : null;
    return null;
  }

  function sortMovies(list, view) {
    const { key, dir } = movieSort[view];
    const decorated = list.map((movie) => ({ movie, value: movieSortValue(movie, key) }));
    decorated.sort((a, b) => {
      const av = a.value;
      const bv = b.value;
      if (av === null && bv === null) return byRowId(a.movie.id, b.movie.id);
      if (av === null) return 1;
      if (bv === null) return -1;
      const cmp = typeof av === "string" ? av.localeCompare(bv, "ru") : av - bv;
      if (cmp === 0) return byRowId(a.movie.id, b.movie.id);
      return dir === "asc" ? cmp : -cmp;
    });
    return decorated.map(({ movie }) => movie);
  }

  function movieSortBar(view, count) {
    const state = movieSort[view];
    const kind = movieKindFilter[view] || "all";
    return `
      <div class="movie-sort">
        <div class="movie-sort-field">
          <select data-action="movie-sort-key" aria-label="Сортировка фильмов">
            ${movieSortOptions(view).map(([key, label]) => `<option value="${key}"${key === state.key ? " selected" : ""}>${esc(label)}</option>`).join("")}
          </select>
          <svg class="movie-sort-chevron" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
        </div>
        <div class="movie-sort-field is-kind">
          <select data-action="movie-filter-kind" aria-label="Показывать фильмы или сериалы">
            ${MOVIE_KIND_OPTIONS.map(([value, label]) => `<option value="${value}"${value === kind ? " selected" : ""}>${esc(label)}</option>`).join("")}
          </select>
          <svg class="movie-sort-chevron" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
        </div>
        <button class="icon-btn movie-sort-dir${state.dir === "asc" ? " is-asc" : ""}" type="button" data-action="movie-sort-dir" aria-label="${state.dir === "asc" ? "По возрастанию" : "По убыванию"}">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M6 13l6 6 6-6"/></svg>
        </button>
        <span class="day-chip is-muted movie-sort-count">${count}</span>
      </div>
    `;
  }

  const MENU_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>';
  const CHEVRON_UP = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 14 6-6 6 6"/></svg>';
  const CHEVRON_DOWN = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 10 6 6 6-6"/></svg>';

  // ------------------------------------------------------------------
  // Группы фильмов: стопка связанных записей «Кино»
  // ------------------------------------------------------------------
  const MOVIE_GROUP_TYPE_LABELS = {
    franchise: "Франшиза",
    story: "Одна история",
    versions: "Разные версии",
    collection: "Подборка"
  };

  function movieGroupMap() {
    const map = new Map();
    for (const group of appState?.movieGroups || []) map.set(group.id, group);
    return map;
  }

  // Существительное состава группы: «8 фильмов», «3 сериала», «8 частей».
  function movieGroupNoun(group, count = group?.total_count) {
    const total = Number(count) || 0;
    if (Number(group?.series_count) === 0) return plural(total, "фильм", "фильма", "фильмов");
    if (Number(group?.movie_count) === 0) return plural(total, "сериал", "сериала", "сериалов");
    return plural(total, "часть", "части", "частей");
  }

  // Записи текущего списка → атомарные элементы: одиночные фильмы и группы.
  // Члены группы уже отфильтрованы по статусу и типу вызывающим кодом.
  function buildMovieEntries(movies) {
    const groups = movieGroupMap();
    const byGroup = new Map();
    const entries = [];
    for (const movie of movies) {
      const gid = movie.group_id && groups.has(movie.group_id) ? movie.group_id : null;
      if (!gid) {
        entries.push({ type: "movie", movie });
        continue;
      }
      if (!byGroup.has(gid)) byGroup.set(gid, []);
      byGroup.get(gid).push(movie);
    }
    for (const [gid, members] of byGroup) {
      // Внутри группы — всегда ручной порядок, а не общая сортировка списка.
      members.sort((a, b) =>
        (Number(a.group_position) || 0) - (Number(b.group_position) || 0) || byRowId(a.id, b.id));
      entries.push({ type: "group", group: groups.get(gid), members });
    }
    return entries;
  }

  // Сортировочный псевдо-фильм группы: anchor — первая часть по ручному
  // порядку; «добавлено» — по самой свежей части, RAofP — среднее просмотренных.
  function movieEntrySortMovie(entry) {
    if (entry.type === "movie") return entry.movie;
    const anchor = entry.group.anchor || {};
    return {
      id: Number(anchor.movie_id) || 0,
      created_at: entry.group.sort_added_at || entry.group.created_at || 0,
      year: anchor.year,
      rating: anchor.rating,
      runtime: anchor.runtime,
      episodes: anchor.episodes,
      genres: anchor.genres,
      kind: anchor.kind,
      pair_rating: entry.group.sort_raofp
    };
  }

  function sortMovieEntries(entries, view) {
    const { key, dir } = movieSort[view];
    const decorated = entries.map((entry) => ({ entry, value: movieSortValue(movieEntrySortMovie(entry), key) }));
    decorated.sort((a, b) => {
      const av = a.value;
      const bv = b.value;
      if (av === null && bv === null) return byRowId(movieEntrySortMovie(a.entry).id, movieEntrySortMovie(b.entry).id);
      if (av === null) return 1;
      if (bv === null) return -1;
      const cmp = typeof av === "string" ? av.localeCompare(bv, "ru") : av - bv;
      if (cmp === 0) return byRowId(movieEntrySortMovie(a.entry).id, movieEntrySortMovie(b.entry).id);
      return dir === "asc" ? cmp : -cmp;
    });
    return decorated.map(({ entry }) => entry);
  }

  function movieEntriesHtml(entries, view) {
    return entries.map((entry) => entry.type === "movie"
      ? movieItem(entry.movie)
      : renderMovieGroup(entry, view)).join("");
  }

  // Полный состав группы с сервера: нужен раскрытой стопке — части могут
  // лежать за пределами первой страницы и загруженного архива.
  // Дедупликация по Promise: повторный вызов дожидается уже идущий запрос,
  // а не завершается мгновенно — иначе «Управлять группой» сразу видел
  // status "loading" и показывал ошибку (аудит BUG-11).
  // seq отсекает устаревшие ответы внутри пары, archiveCachePairId — ответы,
  // прилетевшие после смены пары (кэши групп привязаны к pair_id сервера).
  // force (обновление после изменения группы) стартует новый запрос даже
  // при незавершённом: старый ответ по seq уже не перезапишет кэш.
  async function loadMovieGroup(groupId, options = {}) {
    const force = Boolean(options?.force);
    const pending = movieGroupPending.get(groupId);
    if (pending && !force) return pending.promise;
    const cache = movieGroupDetails.get(groupId);
    if (!force && cache?.status === "ready") return;
    const seq = ++movieGroupRequestSeq;
    const pairIdAtStart = archiveCachePairId;
    movieGroupDetails.set(groupId, { status: "loading", items: [] });
    const promise = (async () => {
      const stale = () => archiveCachePairId !== pairIdAtStart
        || movieGroupPending.get(groupId)?.seq !== seq;
      try {
        const data = await request(`/api/movie-groups/${encodeURIComponent(groupId)}`);
        if (stale()) return;
        movieGroupDetails.set(groupId, { status: "ready", items: data.items || [] });
      } catch {
        if (stale()) return;
        movieGroupDetails.set(groupId, { status: "error", items: [] });
      } finally {
        if (movieGroupPending.get(groupId)?.seq === seq) movieGroupPending.delete(groupId);
      }
    })();
    movieGroupPending.set(groupId, { seq, promise });
    await promise;
  }

  function movieGroupDetailItems(groupId) {
    return movieGroupDetails.get(groupId)?.items || [];
  }

  // После добавления/удаления/переноса части старый состав больше не актуален.
  async function refreshMovieGroupDetails(...groupIds) {
    for (const id of groupIds) {
      if (!id) continue;
      movieGroupDetails.delete(id);
      // force: даже незавершённая загрузка не должна вернуть состав,
      // полученный до изменения группы (аудит BUG-11).
      await loadMovieGroup(id, { force: true });
    }
  }

  // Из менеджера группы диалог поиска закрывается — после успешного действия
  // возвращаем пользователя обратно в менеджер, а не на общий список.
  async function afterGroupPartAdded(groupId, returnToManager, message) {
    await refreshMovieGroupDetails(groupId);
    if (returnToManager && movieGroupMap().has(groupId)) {
      // Результат показываем внутри менеджера, куда только что вернулись:
      // уведомление привязано к списку, а не к закрывшемуся окну поиска.
      await openMovieGroupManager(groupId, { notice: message });
    } else {
      if (message) showToast(message);
      render();
    }
  }

  // Фильм ищется везде: активный список, архивные страницы и кэши раскрытых
  // групп — часть может быть старше первых 200 записей.
  function findMovieById(id) {
    const numId = Number(id);
    const direct = movieList().find((movie) => Number(movie.id) === numId);
    if (direct) return direct;
    const archived = (archiveCache.movies?.items || []).find((movie) => Number(movie.id) === numId);
    if (archived) return archived;
    for (const detail of movieGroupDetails.values()) {
      const found = (detail.items || []).find((movie) => Number(movie.id) === numId);
      if (found) return found;
    }
    return null;
  }

  // Действия карточек в окне состава группы. Они ведут себя как в обычном
  // списке, но открывают своё окно — нативный <dialog> не умеет вложенный
  // showModal, поэтому окно состава закрывается перед переходом.
  const MOVIE_CARD_DIALOG_ACTIONS = new Set([
    "open-movie", "movie-watched", "movie-unwatched", "movie-resume",
    "movie-resume-clear", "delete-item", "rate-movie", "open-url"
  ]);

  // Карточка-стопка группы. Состав открывается окном поверх списка, сама
  // карточка всегда свёрнута. Виды стопки: 2 видимые части — один задний
  // слой, 3+ — два, одна — без слоёв. Слои декоративные: aria-hidden,
  // клики не перехватывают.
  function renderMovieGroup(entry, view) {
    const { group } = entry;
    const total = Number(group.total_count) || entry.members.length;
    const watched = Number(group.watched_count) || 0;
    const open = Number(group.open_count) || 0;
    const percent = Math.min(100, Math.max(0, Number(group.watched_percent) || 0));
    const noun = movieGroupNoun(group, total);
    const typeLabel = MOVIE_GROUP_TYPE_LABELS[group.group_type] || MOVIE_GROUP_TYPE_LABELS.collection;
    // Слои стопки считаются по полной сводке сервера (по статусу+типу текущего
    // сегмента), а не по первой загруженной странице: часть может лежать глубже
    // архива. Если старый state сводки не отдаёт — считаем по загруженным частям.
    const kind = movieKindFilter[view] || "all";
    const wantWatched = view === "watched";
    const rawAvailable = kind === "movie"
      ? (wantWatched ? group.watched_movie_count : group.open_movie_count)
      : kind === "series"
        ? (wantWatched ? group.watched_series_count : group.open_series_count)
        : (wantWatched ? watched : open);
    const availableCount = rawAvailable === undefined || rawAvailable === null || !Number.isFinite(Number(rawAvailable))
      ? null
      : Number(rawAvailable);
    const countForUi = availableCount ?? total;
    const layers = countForUi >= 3 ? 2 : countForUi === 2 ? 1 : 0;
    // Слои перечислены от самого глубокого (последнего) к ближайшему
    // к передней карточке: при одинаковом z-index DOM-порядок решает, кто
    // сверху, и передний слой остаётся первым видимым краем справа.
    // --layer задаёт геометрию: чем больше номер, тем сильнее сдвиг вправо
    // и тем меньше слой, то есть размеры убывают от первой карточки к последней.
    const layerHtml = layers
      ? Array.from({ length: layers }, (_, i) => layers - i)
          .map((layer) =>
            `<div class="movie-group-stack__layer" style="--layer:${layer}" aria-hidden="true"></div>`).join("")
      : "";
    const metaChips = [
      `<span class="day-chip is-muted">${esc(typeLabel)}</span>`,
      `<span class="day-chip is-muted">${total} ${esc(noun)} · ${watched} из ${total} просмотрено</span>`
    ].join("");
    // Стопка кликабельна целиком (решение владельца 2026-11-22: кнопка
    // «Показать … частей» удалена): тап по карточке и декоративным слоям
    // открывает окно состава, ⋮ — меню управления.
    return `
      <div class="movie-group" data-group-id="${esc(group.id)}">
        <div class="movie-group-stack" data-layers="${layers}" role="button" tabindex="0"
          data-action="movie-group-open" data-id="${esc(group.id)}" data-view="${esc(view)}"
          aria-haspopup="dialog" aria-label="Открыть состав группы ${esc(group.title)}">
          ${layerHtml}
          <article class="card movie-group-card">
            <div class="item-row">
              <div class="item-main">
                <h3 class="item-title">${esc(group.title)}</h3>
                <div class="item-meta">${metaChips}</div>
              </div>
              ${itemActions(itemActionButton({ action: "movie-group-menu", id: group.id, label: "Управление группой", icon: MENU_ICON }))}
            </div>
            <div class="movie-group-progress" role="progressbar"
              aria-label="Прогресс просмотра группы ${esc(group.title)}"
              aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}"
              aria-valuetext="${watched} из ${total} просмотрено">
              <div class="movie-group-progress-bar" style="width:${percent}%"></div>
            </div>
          </article>
        </div>
      </div>
    `;
  }

  // Части группы для текущего вида: фильтруются по тому же статусу и типу,
  // что и сам список, — окно показывает ровно то, что обещала кнопка.
  function movieGroupPartItems(groupId, view) {
    const kind = movieKindFilter[view] || "all";
    const wantWatched = view === "watched";
    const items = movieGroupDetails.get(groupId)?.items || [];
    return items.filter((movie) => {
      if ((Number(movie.watched) === 1) !== wantWatched) return false;
      if (kind !== "all" && (movie.kind === "series" ? "series" : "movie") !== kind) return false;
      return true;
    });
  }

  // Заполняет уже открытое окно составом группы: загрузка, ошибка с повтором
  // или карточки частей через общий movieItem. Ответ игнорируется, если окно
  // успели закрыть или заменить другим (как в openMovieDetails).
  function renderMovieGroupParts(groupId, view, context) {
    if (dialogContext !== context || !dialog.open) return;
    const detail = movieGroupDetails.get(groupId);
    if (!detail || detail.status === "loading") {
      dialogFields.innerHTML = `<p class="movie-suggest-hint">Загружаем части группы…</p>`;
      return;
    }
    if (detail.status === "error") {
      dialogFields.innerHTML = `
        <p class="movie-suggest-hint">Не удалось загрузить части группы.</p>
        <button class="secondary full" type="button" data-action="movie-group-retry" data-id="${esc(groupId)}" data-view="${esc(view)}">Повторить</button>`;
      return;
    }
    const items = movieGroupPartItems(groupId, view);
    dialogFields.innerHTML = items.length
      ? `<div class="movie-group-members">${items.map(movieItem).join("")}</div>`
      : `<p class="movie-suggest-hint">Под фильтр ничего не попало.</p>`;
  }

  // Окно со списком частей: те же openDialog/movieItem, что и у обычных
  // карточек. Полный состав грузится с сервера — часть может лежать за
  // пределами первой страницы и загруженного архива.
  async function openMovieGroupParts(groupId, view = "open") {
    const group = movieGroupMap().get(groupId);
    openDialog({
      title: group?.title || "Части группы",
      fields: `<p class="movie-suggest-hint">Загружаем части группы…</p>`,
      submitLabel: null,
      readOnly: true,
      cancelLabel: "Закрыть",
      groupParts: { groupId, view }
    });
    const context = dialogContext;
    await loadMovieGroup(groupId);
    renderMovieGroupParts(groupId, view, context);
  }

  // Режим выбора фильмов для создания группы: чекбоксы на подходящих
  // карточках + нижняя панель с количеством и кнопками.
  function movieGroupSelectionHtml() {
    if (!movieGroupSelection) return "";
    const count = movieGroupSelection.size;
    return `
      <div class="movie-group-select-bar">
        <span>Выбрано: ${count}</span>
        <span class="movie-group-select-actions">
          <button class="secondary" type="button" data-action="group-create" ${count < 2 ? "disabled" : ""}>Создать группу</button>
          <button class="secondary" type="button" data-action="group-cancel">Отмена</button>
        </span>
      </div>`;
  }

  // Управление группой: название, тип, ручной порядок («Выше/Ниже»),
  // добавление части, отвязка частей и расформирование. Фильмы не удаляются.
  function movieGroupManagerFields() {
    const detail = movieGroupDetails.get(movieGroupDraft?.groupId);
    const group = movieGroupMap().get(movieGroupDraft?.groupId);
    if (!detail || detail.status !== "ready" || !movieGroupDraft) {
      return `<p class="movie-suggest-hint">Загружаем группу…</p>`;
    }
    const items = detail.items || [];
    const orderIndex = new Map(movieGroupDraft.order.map((id, i) => [Number(id), i]));
    const sorted = [...items].sort((a, b) => (orderIndex.get(Number(a.id)) ?? 999) - (orderIndex.get(Number(b.id)) ?? 999));
    const title = movieGroupDraft.title ?? group?.title ?? "";
    const groupType = movieGroupDraft.group_type ?? group?.group_type ?? "collection";
    const rows = sorted.map((movie, index) => `
      <div class="mg-member">
        <span class="mg-member-title">${esc(movie.title)}</span>
        <span class="mg-member-actions">
          <button class="icon-btn" type="button" data-action="mg-up" data-id="${movie.id}" ${index === 0 ? "disabled" : ""} aria-label="Выше">${CHEVRON_UP}</button>
          <button class="icon-btn" type="button" data-action="mg-down" data-id="${movie.id}" ${index === sorted.length - 1 ? "disabled" : ""} aria-label="Ниже">${CHEVRON_DOWN}</button>
          <button class="icon-btn" type="button" data-action="mg-remove" data-id="${movie.id}" aria-label="Убрать из группы">${DELETE_ICON}</button>
        </span>
      </div>`).join("");
    return `
      <label class="field"><span>Название группы</span><input name="mg_title" data-fmt="none" maxlength="100" required value="${esc(title)}"></label>
      <label class="field"><span>Тип группы</span><select name="mg_type">
        ${Object.entries(MOVIE_GROUP_TYPE_LABELS).map(([value, label]) =>
          `<option value="${value}"${groupType === value ? " selected" : ""}>${esc(label)}</option>`).join("")}
      </select></label>
      <div class="field"><span>Части группы (порядок)</span><div class="mg-list">${rows}</div></div>
      <div class="mg-footer">
        <button class="secondary full" type="button" data-action="movie-group-add-part" data-id="${esc(movieGroupDraft.groupId)}">Добавить часть</button>
        <button class="secondary full" type="button" data-action="movie-group-disband" data-id="${esc(movieGroupDraft.groupId)}">Расформировать группу</button>
      </div>`;
  }

  // Черновик менеджера группы: название/тип/порядок до нажатия «Сохранить».
  // Перед переходом к добавлению/удалению части изменения сохраняются —
  // пользователь не должен терять перестановки из-за смены диалога.
  function movieGroupDraftSnapshot(draft) {
    return {
      title: draft.title,
      group_type: draft.group_type,
      order: JSON.stringify(draft.order)
    };
  }

  function readMovieGroupDraftForm() {
    if (!movieGroupDraft) return;
    const titleInput = dialogFields.querySelector('[name="mg_title"]');
    const typeInput = dialogFields.querySelector('[name="mg_type"]');
    if (titleInput) movieGroupDraft.title = String(titleInput.value || "").trim();
    if (typeInput) movieGroupDraft.group_type = String(typeInput.value || "collection");
  }

  function movieGroupDraftChanged() {
    const draft = movieGroupDraft;
    if (!draft?.initial) return false;
    return draft.title !== draft.initial.title
      || draft.group_type !== draft.initial.group_type
      || JSON.stringify(draft.order) !== draft.initial.order;
  }

  async function saveMovieGroupDraft() {
    if (!movieGroupDraft) return false;
    readMovieGroupDraftForm();
    if (!movieGroupDraftChanged()) return false;
    const groupId = movieGroupDraft.groupId;
    const body = { order: [...movieGroupDraft.order] };
    if (movieGroupDraft.title !== movieGroupDraft.initial.title) body.title = movieGroupDraft.title;
    if (movieGroupDraft.group_type !== movieGroupDraft.initial.group_type) body.group_type = movieGroupDraft.group_type;
    appState = await request(`/api/movie-groups/${encodeURIComponent(groupId)}`, {
      method: "PATCH",
      body
    });
    movieGroupDraft.title = body.title ?? movieGroupDraft.title;
    movieGroupDraft.group_type = body.group_type ?? movieGroupDraft.group_type;
    movieGroupDraft.initial = movieGroupDraftSnapshot(movieGroupDraft);
    movieGroupDetails.delete(groupId);
    await loadMovieGroup(groupId);
    return true;
  }

  async function openMovieGroupManager(groupId, options) {
    await loadMovieGroup(groupId);
    const detail = movieGroupDetails.get(groupId);
    if (!detail || detail.status !== "ready") {
      showToast("Не удалось загрузить группу");
      return;
    }
    const group = movieGroupMap().get(groupId);
    const notice = options?.notice || options?.toast || "";
    const draft = {
      groupId,
      order: (detail.items || []).map((movie) => Number(movie.id)),
      title: group?.title || "",
      group_type: group?.group_type || "collection"
    };
    draft.initial = movieGroupDraftSnapshot(draft);
    movieGroupDraft = draft;
    openDialog({
      title: "Управление группой",
      // Тап мимо окна с правками черновика (порядок/название/тип) спрашивает
      // подтверждение, как и ввод в любом другом окне.
      isDirty: () => Boolean(movieGroupDraft) && movieGroupDraftChanged(),
      // Метка связывает черновик с этим конкретным открытием диалога:
      // закрытие/отмена очищают его (аудит BUG-10).
      movieGroupDraft: draft,
      fields: `${notice ? `<p class="movie-group-notice">${esc(notice)}</p>` : ""}${movieGroupManagerFields()}`,
      submitLabel: "Сохранить",
      cancelLabel: "Закрыть",
      onSubmit: async () => {
        await saveMovieGroupDraft();
        movieGroupDraft = null;
        showToast(options?.savedToast || "Группа обновлена");
        return appState;
      }
    });
  }

  // Порядок частей новой группы — как на экране: сначала выбранные записи
  // текущего вида в их сортировке, затем остальные (выбор мог собираться
  // на обеих вкладках «В планах»/«Просмотрено») — в общем порядке списка.
  function movieSelectionOrder() {
    const view = moviesView === "watched" ? "watched" : "open";
    const all = view === "watched" ? watchedMovies() : openMovies();
    const entries = sortMovieEntries(buildMovieEntries(filterMoviesByKind(all, view)), view);
    const ordered = [];
    const push = (id) => {
      const num = Number(id);
      if (movieGroupSelection.has(num) && !ordered.includes(num)) ordered.push(num);
    };
    for (const entry of entries) {
      if (entry.type === "movie") push(entry.movie.id);
      else for (const member of entry.members) push(member.id);
    }
    for (const movie of movieList()) push(movie.id);
    return ordered;
  }

  // Создание группы из выбранных карточек: название + тип, порядок —
  // по порядку отображения списка на момент отправки.
  function openMovieGroupCreateDialog() {
    if (!movieGroupSelection || movieGroupSelection.size < 2) return;
    const orderedIds = movieSelectionOrder();
    openDialog({
      title: "Новая группа",
      fields: `
        <label class="field"><span>Название группы</span><input name="title" data-fmt="none" maxlength="100" required placeholder="Гарри Поттер"></label>
        <label class="field"><span>Тип группы</span><select name="group_type">
          ${Object.entries(MOVIE_GROUP_TYPE_LABELS).map(([value, label]) => `<option value="${value}">${esc(label)}</option>`).join("")}
        </select></label>
        <p class="settings-hint">Выбрано частей: ${orderedIds.length}. Внутри группы сохранится этот порядок.</p>
      `,
      submitLabel: "Создать",
      onSubmit: async (formData) => {
        appState = await request("/api/movie-groups", {
          method: "POST",
          body: {
            title: formData.get("title"),
            group_type: formData.get("group_type"),
            movie_ids: orderedIds
          }
        });
        movieGroupSelection = null;
        showToast("Группа создана");
        return appState;
      }
    });
  }

  // Цель «Добавить часть» живёт только в контексте конкретного открытия
  // диалога. Закрытие/отмена выбрасывает dialogContext целиком, обычный
  // поиск открывается без цели — отменённый поиск не может отравить следующее
  // добавление фильма. Цель считывается и обнуляется ДО асинхронной операции.
  function consumeMovieGroupTarget(context) {
    const target = context?.targetGroupId || null;
    if (context) context.targetGroupId = null;
    return target;
  }

  // Сетевая операция добавления привязывается к конкретному открытию
  // диалога. Значения фиксируются ДО первого await: закрытие окна или
  // открытие нового диалога во время запроса не должны подменить группу
  // или заставить старый обработчик закрыть чужое окно.
  function captureAddOperation(context) {
    return {
      context,
      groupTarget: consumeMovieGroupTarget(context),
      returnToManager: Boolean(context?.returnToManager)
    };
  }

  function operationOwnsDialog(operation, currentContext) {
    return Boolean(operation?.context && currentContext === operation.context);
  }

  // Диалог поиска IMDb: общий для «Найти кино» и «Добавить часть
  // в группу». Без кнопки сохранения — фильм добавляется тапом по подсказке
  // (механика в делегированном слушателе dialogFields). readOnly гасит
  // нативный сабмит по Enter — диалог не закрывается.
  // targetGroupId передаётся только режимом «Добавить часть»; в этом режиме
  // дополнительно показываем локальный поиск по уже сохранённым карточкам.
  function openMovieSearchDialog(title = "Найти кино", targetGroupId = null, options) {
    openDialog({
      title,
      targetGroupId,
      returnToManager: Boolean(options?.returnToManager),
      submitLabel: null,
      readOnly: true,
      cancelLabel: "Закрыть",
      fields: `
        <label class="field"><span>Название на IMDb</span><input name="q" type="text" data-fmt="none" autocomplete="off" placeholder="Интерстеллар, Дюна, Во все тяжкие…"></label>
        <div class="movie-suggest" aria-live="polite"><p class="movie-suggest-hint">Начните печатать — здесь появятся совпадения с IMDb.</p></div>
        ${targetGroupId ? `
          <div class="movie-local-block">
            <p class="settings-hint">Фильм уже сохранён в DuoPlan? Присоедините его без дубликата.</p>
            <label class="field"><span>Уже в вашем списке</span><input name="local_q" type="text" data-fmt="none" autocomplete="off" placeholder="Найти сохранённый фильм…"></label>
            <div class="movie-local-suggest" aria-live="polite"><p class="movie-suggest-hint">Введите название — покажем фильмы и сериалы вашей пары.</p></div>
          </div>` : ""}
      `,
      onSubmit: async () => appState
    });
  }

  // Кандидаты «Уже в вашем списке»: ищем по сохранённым карточкам пары
  // (активный список + загруженные архивные страницы + кэш раскрытых групп).
  // Уже состоящие в целевой группе не предлагаем — сервер всё равно ответил
  // бы 409. Для записи из другой группы сохраняем её ID и название: перенос
  // требует явного подтверждения.
  function movieGroupLocalCandidates(query, targetGroupId) {
    const needle = normalizeMovieTitle(query);
    if (needle.length < 2) return [];
    const pool = [...movieList()];
    for (const detail of movieGroupDetails.values()) pool.push(...(detail.items || []));
    const groups = movieGroupMap();
    const seen = new Set();
    const result = [];
    for (const movie of pool) {
      const id = Number(movie?.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      if (!normalizeMovieTitle(movie.title).includes(needle)) continue;
      // Источник берём только из актуальных сводок: в кэше может остаться
      // group_id уже расформированной группы, тогда перенос запрашивать не надо.
      const inGroups = movie.group_id && groups.has(String(movie.group_id));
      const sourceGroupId = inGroups ? String(movie.group_id) : null;
      if (sourceGroupId && sourceGroupId === String(targetGroupId)) continue;
      result.push({
        id,
        title: movie.title,
        year: movie.year,
        kind: movie.kind,
        sourceGroupId,
        sourceGroupTitle: sourceGroupId ? (groups.get(sourceGroupId)?.title || null) : null
      });
      if (result.length >= 20) break;
    }
    return result;
  }

  function renderMovieGroupLocalSuggestions(box, results) {
    if (!results.length) {
      box.innerHTML = `<p class="movie-suggest-hint">Совпадений нет — найдите фильм на IMDb выше.</p>`;
      return;
    }
    box.innerHTML = results.map((movie) => {
      const meta = movie.sourceGroupTitle
        ? `в группе «${movie.sourceGroupTitle}»`
        : movieSuggestMeta(movie);
      return `<button class="movie-suggest-item" type="button" data-action="movie-group-local-pick"
        data-movie-id="${movie.id}" data-title="${esc(movie.title)}"
        data-source-group-id="${esc(movie.sourceGroupId || "")}"
        data-source-group-title="${esc(movie.sourceGroupTitle || "")}">
        <span class="movie-suggest-title">${esc(movie.title)}</span>
        <span class="movie-suggest-meta">${esc(meta)}</span>
      </button>`;
    }).join("");
  }

  // Тело запроса для существующей записи: movie_id не создаёт дубликат,
  // move_from_group_id уходит только после явного согласия на перенос.
  function movieGroupAttachBody(movieId, sourceGroupId) {
    const body = { movie_id: Number(movieId) };
    if (sourceGroupId) body.move_from_group_id = sourceGroupId;
    return body;
  }

  async function attachExistingMovieToGroup(groupId, movie, sourceGroupId) {
    appState = await request(`/api/movie-groups/${encodeURIComponent(groupId)}/items`, {
      method: "POST",
      body: movieGroupAttachBody(movie.id, sourceGroupId)
    });
  }

  async function finishGroupPartAdd(groupId, returnToManager, message, sourceGroupId) {
    if (sourceGroupId) {
      movieGroupDetails.delete(sourceGroupId);
      if (movieGroupMap().has(sourceGroupId)) await loadMovieGroup(sourceGroupId);
    }
    await afterGroupPartAdded(groupId, returnToManager, message);
  }

  // Подсказка «похоже на группу» после обычного добавления: только явное
  // предложение, без автоматических объединений. Кандидат — единственная
  // группа, чьё название совпадает с названием фильма (без учёта регистра
  // и знаков препинания). Unicode-свойства \p{L}\p{N} поддерживают все языки
  // (аудит UX-13).
  function normalizeMovieTitle(title) {
    return String(title || "")
      .toLowerCase()
      .replace(/\p{M}/gu, "")
      .replace(/[^\p{L}\p{N}]+/gu, "");
  }

  function maybeSuggestMovieGroup(movie) {
    if (!movie?.id) return;
    const needle = normalizeMovieTitle(movie.title);
    if (needle.length < 3) return;
    const candidates = (appState?.movieGroups || []).filter((group) => {
      const title = normalizeMovieTitle(group.title);
      return title.length >= 3 && (title === needle || title.includes(needle) || needle.includes(title));
    });
    if (candidates.length !== 1) return;
    const group = candidates[0];
    movieGroupSuggest = { groupId: group.id, movieId: Number(movie.id) };
    openDialog({
      title: "Похоже на группу?",
      fields: `<p style="margin:2px 0 10px;">Фильм «${esc(movie.title)}» может быть частью группы «${esc(group.title)}». Добавить его туда?</p><button class="primary full" type="button" data-action="group-suggest-add">Добавить в группу</button>`,
      submitLabel: null,
      readOnly: true,
      cancelLabel: "Оставить отдельно"
    });
  }

  function renderMoviesBody() {
    return `
      ${renderSegment("movies", moviesView, [["open", "В планах"], ["watched", "Просмотрено"]], "is-sub")}
      <div id="movies-body">${renderMoviesList()}</div>
    `;
  }

  // Пустой результат фильтра (при непустом списке): подсказка вместо тишины.
  function movieEmptyByKind(view) {
    const kindLabel = movieKindFilter[view] === "series" ? "сериал" : "фильм";
    return `<section class="card"><h3>Пусто</h3><p>Под фильтр ничего не попало — добавьте ${kindLabel} или выберите «Все».</p></section>`;
  }

  function renderMoviesList() {
    // Панель выбора для группы живёт вне веток списков: режим выбора может
    // быть активен и при пустом «Просмотрено»/пустом результате фильтра —
    // иначе «Отмена» пропадает, а выбор остаётся в памяти.
    // PD-MOVIES-001: у каждого сегмента свой архив и свой счётчик остатка.
    const archive = moviesView === "watched"
      ? archiveMoreHtml("watched_movies", (appState.completedMovies || []).length)
      : archiveMoreHtml("movies", (appState.movies || []).length);
    if (moviesView === "watched") {
      const all = watchedMovies();
      if (!all.length) {
        return `<section class="card"><h3>Пока ничего не просмотрено</h3><p>Отметьте фильм просмотренным в «В планах» — он появится здесь</p></section>`
          + movieGroupSelectionHtml() + archive;
      }
      const watched = filterMoviesByKind(all, "watched");
      // Пустой результат фильтра не прячет панель сортировки — иначе
      // пользователь не смог бы вернуться к «Все» без смены вида.
      if (!watched.length) return movieSortBar("watched", 0) + movieEmptyByKind("watched")
        + movieGroupSelectionHtml() + archive;
      const entries = sortMovieEntries(buildMovieEntries(watched), "watched");
      return movieSortBar("watched", watched.length) + movieEntriesHtml(entries, "watched")
        + movieGroupSelectionHtml() + archive;
    }
    return renderOpenMovies();
  }

  function renderOpenMovies() {
    const all = openMovies();
    // Пустые карточки и кнопки добавления смотрят на полный список — фильтр
    // типа скрывает записи, но не должен прятать «Найти кино» и «Рандом».
    const open = filterMoviesByKind(all, "open");
    const watched = watchedMovies();
    const disabledClass = partnerMissing() ? " is-disabled" : "";
    const pick = currentMoviePick();
    const heroUsed = movieRandomUsed();
    // Информер показываем, только когда в списке есть хоть одна запись
    // (открытая или просмотренная) — до первой записи он не нужен.
    const hasAny = all.length + watched.length > 0;
    let html = "";
    // Пустой список планов — как в «Кино»: «Найти кино» внутри карточки.
    // Условие — по нефильтрованному all: пустой результат фильтра («только
    // фильмы» при одних сериалах) уже показывает movieEmptyByKind под
    // сортировкой, вторая «Пока пусто» сверху была бы дублем.
    if (!all.length) {
      html += `
        <section class="card">
          <h3>Пока пусто</h3>
          <p>${watched.length
            ? "Все фильмы просмотрены — добавьте новый"
            : "Найдите фильм или сериал в IMDb — он появится здесь с рейтингом, жанром и длительностью"}</p>
          <button class="primary full card-action${disabledClass}" type="button" data-action="add-movie">Найти кино</button>
        </section>
      `;
    }
    // «Рандом» — кнопка внутри карточки-информера до первого запуска на этом
    // устройстве; после первого выбора карточка исчезает, а кнопка
    // возвращается отдельной — под «Найти кино». На пустом списке информер
    // не показываем: записей для выбора ещё нет.
    if (!heroUsed && hasAny) {
      // Пул рандома — нефильтрованный all: фильтр вида не сужает выбор.
      // «Всё просмотрено» — только когда непросмотренных нет вообще.
      const hint = !all.length ? "Всё из списка уже просмотрено — добавьте новое" : "";
      html += `
        <section class="card place-hero movie-hero">
          <h3>Не знаете, что посмотреть?</h3>
          <p>Приложение выберет случайный фильм или сериал из избранного. Отметить просмотр можно отдельно — уже после титров</p>
          ${hint ? `<p class="place-count">${hint}</p>` : ""}
          <button class="secondary full card-action${disabledClass}" type="button" data-action="random-movie">Рандом</button>
        </section>
      `;
    }
    if (pick) html += renderMoviePick(pick);
    if (all.length) {
      html += `<button class="primary full add-button${disabledClass}" type="button" data-action="add-movie">Найти кино</button>`;
      if (heroUsed) html += `<button class="secondary full place-random" type="button" data-action="random-movie">Рандом</button>`;
      // На месте прежнего заголовка «Хотим посмотреть» — сортировка списка.
      html += movieSortBar("open", open.length);
      html += open.length
        ? movieEntriesHtml(sortMovieEntries(buildMovieEntries(open), "open"), "open")
        : movieEmptyByKind("open");
    }
    // Панель выбора показываем и при пустом списке «В планах»: иначе при
    // активном режиме выбора пользователь теряет кнопку «Отмена».
    html += movieGroupSelectionHtml();
    return html + archiveMoreHtml("movies", (appState.movies || []).length);
  }

  // Списки вкладки «Вишлист» отдельно от переключателя: при смене вида
  // перерисовывается только этот блок — экземпляры капель не пересоздаются.
  function renderWishLists() {
    const wishDisabledClass = partnerMissing() ? " is-disabled" : "";
    const myId = appState.user?.tg_id;
    const isMine = wishView === "mine";
    const allOpen = mergedArchive("wishes", appState.wishes || []);
    const allDone = mergedArchive("done_wishes", appState.completedWishes || []);
    const ownOpen = allOpen.filter((w) => Number(w.owner_id) === Number(myId));
    const ownDone = allDone.filter((w) => Number(w.owner_id) === Number(myId));
    const partnerOpen = allOpen.filter((w) => Number(w.owner_id) !== Number(myId));
    const partnerDone = allDone.filter((w) => Number(w.owner_id) !== Number(myId));
    const partnerLabel = appState.pair?.partner_gender === "female" ? "Её" : "Его";
    // PD-WISHES-001 (уточнение 2026-11-24): личные желания видит только автор
    // (сервер отдаёт их всегда), но показываются они внутри «Мои» — в
    // «Загадано» и «Исполнено» — с серой пилюлей «Личное» на карточке.
    const privateAll = mergedArchive("private_wishes", appState.privateWishes || []);
    const privateOpen = privateAll.filter((w) => Number(w.done) !== 1);
    const privateDone = privateAll.filter((w) => Number(w.done) === 1);
    // Один порядок с сервером: created_at DESC, id DESC — личные и общие
    // перемешиваются по времени создания, а не блоками.
    const byFresh = (a, b) => Number(b.created_at) - Number(a.created_at) || Number(b.id) - Number(a.id);
    const mineOpen = [...ownOpen, ...privateOpen].sort(byFresh);
    const mineDone = [...ownDone, ...privateDone].sort(byFresh);
    const openWishes = isMine ? mineOpen : partnerOpen;
    const doneWishes = isMine ? mineDone : partnerDone;
    const moreOpenHtml = isMine
      ? archiveMoreHtml("wishes", (appState.wishes || []).length)
        + archiveMoreHtml("private_wishes", (appState.privateWishes || []).length, "Показать ещё личные")
      : "";
    const moreDoneHtml = isMine
      ? archiveMoreHtml("done_wishes", (appState.completedWishes || []).length)
        + archiveMoreHtml("private_wishes", (appState.privateWishes || []).length, "Показать ещё личные")
      : "";
    // Вид «Исполненно»: только исполненные желания — свои или партнёра.
    if (wishesView === "done") {
      if (!doneWishes.length) {
        return `<section class="card"><h3>Пока пусто</h3><p>${isMine ? "Исполненных желаний пока нет" : `У ${partnerLabel === "Её" ? "неё" : "него"} исполненных желаний пока нет`}</p></section>`;
      }
      return doneWishes.map((item) => completedWishItem(item, isMine)).join("")
        + moreDoneHtml;
    }
    let html = "";
    if (isMine) {
      if (openWishes.length) {
        html += `<button class="primary full add-button${wishDisabledClass}" type="button" data-action="add-wish">Добавить желание</button>`;
        html += openWishes.map((item) => wishItem(item, true)).join("");
      } else {
        html += `
          <section class="card">
            <h3>Желание</h3>
            <p>Поделитесь идеями подарков и маленькими мечтами</p>
            <div style="margin-top:12px;">
              <button class="primary full${wishDisabledClass}" type="button" data-action="add-wish">Добавить желание</button>
            </div>
          </section>
        `;
      }
    } else if (openWishes.length) {
      html += openWishes.map((item) => wishItem(item, false)).join("");
    } else {
      html += `
        <section class="card">
          <h3>Пока пусто</h3>
          <p>${partnerLabel === "Её" ? "Она" : "Он"} ещё не добавил${partnerLabel === "Её" ? "а" : ""} желаний в общий список</p>
        </section>
      `;
    }
    html += moreOpenHtml;
    return html;
  }

  function debugMetricsEnabled() {
    try {
      return new URLSearchParams(window.location.search).has("debug") || localStorage.getItem("duoplan_debug") === "1";
    } catch { return false; }
  }

  function render() {
    const renderStartedAt = debugMetricsEnabled() ? Date.now() : 0;
    // Полная перезапись разметки сбрасывает позицию прокрутки — запоминаем её
    // и возвращаем после монтирования, иначе минутный тик «прыгает» наверх.
    const preservedScrollY = window.scrollY || document.documentElement.scrollTop || 0;
    // Разметка ниже перезаписывается целиком — экземпляры капли снимаем
    // заранее, иначе они остались бы висеть на window-слушателях.
    destroySwitches();
    revokePhotoUrlsWithin(appEl);
    // Акцент мог измениться (настройки/тема) — пере-применяем на каждом рендере.
    applyAccent();
    syncArchiveCachePair();
    // Активный рандом живёт на сервере пары: локальные pickId подтягиваем
    // из state, чтобы карточка «Вам выпало» была общей для обоих.
    syncPairPicks();
    syncTopControls();
    if (!appUnlocked && storedPin()) {
      appEl.innerHTML = renderLock();
      mountLock();
      return;
    }
    if (!appState?.user?.gender) {
      appEl.innerHTML = renderGenderGate();
      return;
    }
    if (!appState?.pair) {
      appEl.innerHTML = renderOnboarding();
      return;
    }
    if (currentTab === "home") {
      appEl.innerHTML = renderHome();
    } else if (currentTab === "tasks") {
      // Шапка одна на оба вида «Планы/Кино»: переключатель меняет только
      // тело, поэтому капля остаётся живой и доезжает пружиной.
      appEl.innerHTML = `
        ${renderTabHeader("tasks")}
        ${renderSegment("tasks", tasksView, [["plans", "Планы"], ["goals", "Цели"], ["movies", "Кино"]])}
        <div id="tab-body">${tasksView === "movies" ? renderMoviesBody() : tasksView === "goals" ? renderGoalsBody() : renderTasksBody()}</div>
      `;
    } else if (currentTab === "dates") {
      // Шапка одна на оба вида: переключатель меняет только тело, поэтому
      // капля остаётся живой и доезжает пружиной.
      appEl.innerHTML = `
        ${renderTabHeader("dates")}
        ${renderSegment("dates", datesView, [["dates", "Наши"], ["birthdays", "Дни рождения"]])}
        <div id="tab-body">${renderDatesBody()}</div>
      `;
    } else if (currentTab === "places") {
      // Шапка одна на оба вида «Посетить/Путешествие»: переключатель меняет
      // только тело, поэтому капля остаётся живой и доезжает пружиной.
      appEl.innerHTML = `
        ${renderTabHeader("places")}
        ${renderSegment("places", placesView, [["visit", "Посетить"], ["trips", "Путешествие"]])}
        <div id="tab-body">${placesView === "trips" ? renderTripsBody() : renderPlacesBody()}</div>
      `;
    } else if (currentTab === "memories") {
      appEl.innerHTML = `
        ${renderTabHeader("memories")}
        ${renderSegment("memories", memoriesView, [["memories", "Записи"], ["quotes", "Цитаты"], ["health", "Здоровье"], ["contacts", "Контакты"]])}
        <div id="tab-body">${renderMemoriesBody()}</div>
      `;
    } else if (currentTab === "pair") {
      appEl.innerHTML = `
        ${renderTabHeader("pair")}
        ${renderSegment("pair", pairView, [["profile", "Профиль"], ["wishes", "Желания"], ["savings", "Копилка"], ["flo", "Фло"]])}
        <div id="pair-body">${renderPairView()}</div>
      `;
      // Если активных записей больше лимита /api/state, календарь догружает
      // страницы архива в фоне и перерисовывается сам.
      ensureCalendarArchive();
    }
    mountTabSwitch();
    mountWishSwitch();
    mountContactsSwitch();
    mountMovieSwitch();
    mountGoalsSwitch();
    mountPlansSwitch();
    mountDiarySwitch();
    mountFloSwitch();
    mountSavingsSwitch();
    mountWishesViewSwitch();
    mountPinFields();
    mountNotesLock();
    hydrateWishPhotos();
    hydrateMemoryPreviews();
    if (preservedScrollY && (window.scrollY || document.documentElement.scrollTop || 0) !== preservedScrollY) {
      window.scrollTo(0, preservedScrollY);
    }
    if (renderStartedAt) console.log(`[metric] render_ms=${Date.now() - renderStartedAt} tab=${currentTab}`);
  }

  // Анимация начисления XP в «Вашей истории»: карточка ритуала уже сменилась,
  // 0.5 с — и над пилюлями личного и общего XP всплывает «+N» в акцентном
  // цвете; секунду спустя оно исчезает и только тогда числа меняются.
  function playXpGainAnimation({ prevUser, prevTogether, newUser, newTogether }) {
    const pills = document.querySelectorAll(".hero-card .stats-row .stat-pill");
    if (pills.length < 3) return;
    const userPill = pills[1];
    const togetherPill = pills[2];
    // До конца анимации держим прежние числа.
    userPill.textContent = `${prevUser} XP`;
    togetherPill.textContent = `Вместе ${prevTogether} XP`;
    const spawn = (pill, delta) => {
      const chip = document.createElement("span");
      chip.className = "xp-gain";
      chip.textContent = `+${delta}`;
      pill.appendChild(chip);
    };
    setTimeout(() => {
      const userDelta = newUser - prevUser;
      const togetherDelta = newTogether - prevTogether;
      if (userDelta > 0) spawn(userPill, userDelta);
      if (togetherDelta > 0) spawn(togetherPill, togetherDelta);
    }, 500);
    setTimeout(() => {
      // Пилюли могли перестроиться (тик, переход) — тогда числа уже актуальны.
      if (userPill.isConnected) userPill.textContent = `${newUser} XP`;
      if (togetherPill.isConnected) togetherPill.textContent = `Вместе ${newTogether} XP`;
      document.querySelectorAll(".hero-card .xp-gain").forEach((chip) => chip.remove());
    }, 1500);
  }

  // ------------------------------------------------------------------
  // Сегмент-переключатели внутри вкладок: та же капля, что в нижней панели
  // ------------------------------------------------------------------
  // Виды («Профиль / Желания», «Наши / Дни рождения», «Записи / Цитаты»,
  // «Мои / Её») — те же вкладки, но внутри страницы. Разметка вкладки
  // перерисовывается целиком, поэтому экземпляры снимаем в начале render() и
  // создаём в конце; переключение вида меняет только тело (#tab-body или
  // #pair-body), и капля доезжает пружиной, как в главном баре.
  let segSwitch = null;      // переключатель вида текущей вкладки
  let diarySwitch = null;    // внутренний «Воспоминания / Заметки» в «Записи»
  let wishSwitch = null;     // внутренний «Мои / Её» в желаниях
  let wishSwitchPrevView = null;
  let movieSwitch = null;    // внутренний «В планах / Просмотрено» в кино
  let goalsSwitch = null;    // внутренний «Предстоящие / Выполненные» в целях
  let plansSwitch = null;    // внутренний «Предстоящие / Выполненные» в планах
  let floSwitch = null;      // внутренний бар под-вкладок внутри «Фло»
  let savingsSwitch = null;  // внутренний бар «Копим / Накоплено» в копилке
  let wishesViewSwitch = null; // внутренний бар «Загадано / Исполнено» в желаниях

  function switchValue(key) {
    if (key === "pair") return pairView;
    if (key === "dates") return datesView;
    if (key === "memories") return memoriesView;
    if (key === "diary") return diaryView;
    if (key === "tasks") return tasksView;
    if (key === "places") return placesView;
    if (key === "goals") return goalsView;
    if (key === "plans") return plansView;
    if (key === "contacts") return contactsView;
    if (key === "savings") return savingsView;
    if (key === "wishesView") return wishesView;
    return wishView;
  }

  function setSwitchValue(key, value) {
    if (key === "pair") pairView = value;
    else if (key === "dates") datesView = value;
    else if (key === "memories") memoriesView = value;
    else if (key === "diary") diaryView = value;
    else if (key === "tasks") tasksView = value;
    else if (key === "places") placesView = value;
    else if (key === "goals") goalsView = value;
    else if (key === "plans") plansView = value;
    else if (key === "contacts") contactsView = value;
    else if (key === "savings") savingsView = value;
    else if (key === "wishesView") wishesView = value;
    else wishView = value;
  }

  function destroySwitches() {
    if (segSwitch) { segSwitch.destroy(); segSwitch = null; }
    if (diarySwitch) { diarySwitch.destroy(); diarySwitch = null; }
    if (wishSwitch) { wishSwitch.destroy(); wishSwitch = null; }
    if (contactsSwitch) { contactsSwitch.destroy(); contactsSwitch = null; }
    if (movieSwitch) { movieSwitch.destroy(); movieSwitch = null; }
    if (goalsSwitch) { goalsSwitch.destroy(); goalsSwitch = null; }
    if (plansSwitch) { plansSwitch.destroy(); plansSwitch = null; }
    if (floSwitch) { floSwitch.destroy(); floSwitch = null; }
    if (savingsSwitch) { savingsSwitch.destroy(); savingsSwitch = null; }
    if (wishesViewSwitch) { wishesViewSwitch.destroy(); wishesViewSwitch = null; }
  }

  function createSwitch(container, key) {
    const items = Array.from(container.querySelectorAll("[data-tab]"));
    if (!window.createLiquidNav || items.length < 2) return null;
    const instance = window.createLiquidNav({
      nav: container,
      items,
      // В переключателе обычный цвет — это цвет подписи на стекле.
      idleVar: "--nav-label",
      onCommit: (value) => commitSwitch(key, value, instance)
    });
    if (!instance) return null;
    instance.setActive(switchValue(key), false);
    return instance;
  }

  function mountTabSwitch() {
    const container = document.querySelector(".seg-switch[data-switch]");
    segSwitch = container ? createSwitch(container, container.dataset.switch) : null;
  }

  function mountWishSwitch() {
    const container = document.querySelector(".wish-switch");
    if (!container) {
      wishSwitchPrevView = null;
      return;
    }
    const instance = createSwitch(container, "wishes");
    if (!instance) return;
    // Вид запоминаем, чтобы капля приезжала с прежнего места, а не появлялась
    // сразу на новом.
    if (wishSwitchPrevView && wishSwitchPrevView !== wishView) {
      instance.setActive(wishSwitchPrevView, false);
      instance.setActive(wishView, true);
    }
    wishSwitch = instance;
    wishSwitchPrevView = wishView;
  }

  // Внутренний бар «В планах / Просмотрено»: отдельный экземпляр капли,
  // потому что он живёт внутри тела «Кино», а не на уровне вкладки.
  // Капля бара «Мои / Её(Его)» в контактах: та же механика, что у желаний.
  function mountContactsSwitch() {
    const container = document.querySelector(".contacts-switch");
    if (!container) {
      contactsSwitchPrevView = null;
      return;
    }
    const instance = createSwitch(container, "contacts");
    if (!instance) return;
    if (contactsSwitchPrevView && contactsSwitchPrevView !== contactsView) {
      instance.setActive(contactsSwitchPrevView, false);
      instance.setActive(contactsView, true);
    }
    contactsSwitch = instance;
    contactsSwitchPrevView = contactsView;
  }

  function mountMovieSwitch() {
    if (movieSwitch) {
      movieSwitch.destroy();
      movieSwitch = null;
    }
    const container = document.querySelector('.seg-switch[data-switch="movies"]');
    if (!container || !window.createLiquidNav) return;
    const items = Array.from(container.querySelectorAll("[data-tab]"));
    if (items.length < 2) return;
    const instance = window.createLiquidNav({
      nav: container,
      items,
      idleVar: "--nav-label",
      onCommit: (value) => commitMoviesView(value, instance)
    });
    if (!instance) return;
    instance.setActive(moviesView, false);
    movieSwitch = instance;
  }

  // Под-бар «Сегодня / Цикл / …» внутри «Фло»: третий уровень капли —
  // живёт в теле #pair-body рядом с переключателем «Профиль/…».
  function mountFloSwitch() {
    if (floSwitch) {
      floSwitch.destroy();
      floSwitch = null;
    }
    const container = document.querySelector('.seg-switch[data-switch="flo"]');
    if (!container || !window.createLiquidNav) return;
    const items = Array.from(container.querySelectorAll("[data-tab]"));
    if (items.length < 2) return;
    const instance = window.createLiquidNav({
      nav: container,
      items,
      idleVar: "--nav-label",
      onCommit: (value) => commitFloView(value)
    });
    if (!instance) return;
    instance.setActive(floView, false);
    floSwitch = instance;
  }

  // Внутренний бар копилки «Копим / Накоплено» — свой экземпляр капли, как у
  // «Кино»/«Целей»: внешний переключатель вкладки двигал бы каплю своего бара,
  // а не этого.
  function mountSavingsSwitch() {
    if (savingsSwitch) { savingsSwitch.destroy(); savingsSwitch = null; }
    const container = document.querySelector('.seg-switch[data-switch="savings"]');
    if (!container || !window.createLiquidNav) return;
    const items = Array.from(container.querySelectorAll("[data-tab]"));
    if (items.length < 2) return;
    const instance = window.createLiquidNav({
      nav: container,
      items,
      idleVar: "--nav-label",
      onCommit: (value) => commitSwitch("savings", value, instance)
    });
    if (!instance) return;
    instance.setActive(savingsView, false);
    savingsSwitch = instance;
  }

  // Внутренний бар желаний «Загадано / Исполнено» — свой экземпляр капли,
  // как у «Кино»/«Целей»: внешний переключатель вкладки двигал бы каплю
  // своего бара, а не этого.
  function mountWishesViewSwitch() {
    if (wishesViewSwitch) { wishesViewSwitch.destroy(); wishesViewSwitch = null; }
    const container = document.querySelector('.seg-switch[data-switch="wishesView"]');
    if (!container || !window.createLiquidNav) return;
    const items = Array.from(container.querySelectorAll("[data-tab]"));
    if (items.length < 2) return;
    const instance = window.createLiquidNav({
      nav: container,
      items,
      idleVar: "--nav-label",
      onCommit: (value) => commitSwitch("wishesView", value, instance)
    });
    if (!instance) return;
    instance.setActive(wishesView, false);
    wishesViewSwitch = instance;
  }

  // Переключение под-вкладки «Фло»: меняем только #flo-body, капля и бар живые.
  function commitFloView(value) {
    if (floView === value) return;
    // PD-FLO-001: «вооружённое» удаление не должно переживать уход с настроек.
    floDeleteArmed = false;
    floView = value;
    const body = document.getElementById("flo-body");
    if (!body) { render(); return; }
    body.innerHTML = renderFloSection();
    floSwitch?.setActive(value, true);
    document.querySelectorAll('.seg-switch[data-switch="flo"] .seg-switch-btn').forEach((btn) => {
      btn.setAttribute("aria-selected", String(btn.dataset.tab === value));
    });
  }

  // Переключение «В планах / Просмотрено»: меняем только список, чтобы капля
  // и сам бар остались живыми.
  function commitMoviesView(value, instance) {
    if (moviesView === value) return;
    moviesView = value;
    const body = document.getElementById("movies-body");
    if (!body) { render(); return; }
    body.innerHTML = renderMoviesList();
    instance?.setActive(value, true);
    document.querySelectorAll('.seg-switch[data-switch="movies"] .seg-switch-btn').forEach((btn) => {
      btn.setAttribute("aria-selected", String(btn.dataset.tab === value));
    });
  }

  // ------------------------------------------------------------------
  // Цели: задача с описанием и пунктами выполнения (сегмент вкладки
  // «Планы»). Цель выполнена, когда отмечены все её пункты — тогда она
  // переезжает в «Выполненные». Личные цели партнёр не видит вовсе.
  // ------------------------------------------------------------------
  function goalList() {
    return mergedArchive("goals", appState.goals || []);
  }

  // PD-GOALS-001: завершённые цели живут в отдельном наборе /api/state и
  // отдельном архивном типе — как completedTasks/done_tasks у планов.
  function doneGoalList() {
    return mergedArchive("done_goals", appState.completedGoals || []);
  }

  function goalCompleted(goal) {
    const items = goal.items || [];
    return items.length > 0 && items.every((item) => Number(item.done) === 1);
  }

  function openGoals() {
    return goalList().filter((goal) => !goalCompleted(goal));
  }

  function completedGoals() {
    return doneGoalList().filter(goalCompleted);
  }

  function goalItemRow(item) {
    const done = Number(item.done) === 1;
    const disabled = partnerMissing() ? " disabled" : "";
    const by = done && item.done_by && Number(item.done_by) !== Number(appState.user?.tg_id)
      ? `<span class="goal-item-by">отметил партнёр</span>` : "";
    return `
      <div class="goal-item${done ? " is-done" : ""}">
        <button class="goal-item-check${disabled ? " is-disabled" : ""}" type="button" data-action="${done ? "goal-item-reopen" : "goal-item-done"}" data-id="${item.id}" aria-label="${done ? "Вернуть пункт в работу" : "Отметить пункт выполненным"}"${disabled}>${done ? REOPEN_ICON : DONE_ICON}</button>
        <span class="goal-item-title">${renderRichText(item.title)}</span>
        ${by}
      </div>
    `;
  }

  function goalItem(goal) {
    const items = goal.items || [];
    const done = items.filter((item) => Number(item.done) === 1).length;
    const completedAt = goal.completed_at || items.reduce((max, item) => Math.max(max, Number(item.done_at) || 0), 0);
    const closed = goalCompleted(goal) && completedAt
      ? `<span class="day-chip">${esc(formatTimestamp(completedAt))}</span>` : "";
    const progress = items.length
      ? `<div class="item-meta"><span class="day-chip is-muted">${done} из ${items.length}</span>${closed}</div>` : "";
    const actions = [
      itemActionButton({ action: "edit-goal", type: "goals", id: goal.id, label: "Редактировать цель", icon: EDIT_ICON }),
      itemActionButton({ action: "delete-item", type: "goals", id: goal.id, label: "Удалить цель", icon: DELETE_ICON })
    ];
    return `
      <article class="card goal-card">
        <div class="item-row">
          <div class="item-main">
            <h3 class="item-title">${renderRichText(goal.title)}</h3>
            ${Number(goal.is_private) === 1 ? `<div class="item-meta"><span class="day-chip is-muted">Личная</span></div>` : ""}
            ${progress}
          </div>
          ${itemActions(actions.join("\n            "))}
        </div>
        <div class="goal-items">
          ${items.length ? items.map(goalItemRow).join("") : `<p class="empty-hint">В цели нет пунктов — удалите её или добавьте пункт</p>`}
        </div>
      </article>
    `;
  }

  function renderGoalsList() {
    const disabledClass = partnerMissing() ? " is-disabled" : "";
    if (goalsView === "done") {
      const done = completedGoals();
      if (!done.length) {
        return `<section class="card"><h3>Пока ничего не достигнуто</h3><p>Отметьте все пункты цели — она переедет сюда</p></section>`
          + archiveMoreHtml("done_goals", (appState.completedGoals || []).length);
      }
      return done.map(goalItem).join("")
        + archiveMoreHtml("done_goals", (appState.completedGoals || []).length);
    }
    const open = openGoals();
    if (!open.length) {
      return `
        <section class="card">
          <h3>Пока пусто</h3>
          <p>Опишите большую цель и разбейте её на шаги — отмечайте выполненные вместе</p>
          <button class="primary full card-action${disabledClass}" type="button" data-action="add-goal">Создать цель</button>
        </section>
      ` + archiveMoreHtml("goals", (appState.goals || []).length);
    }
    return `<button class="primary full add-button${disabledClass}" type="button" data-action="add-goal">Создать цель</button>`
      + open.map(goalItem).join("")
      + archiveMoreHtml("goals", (appState.goals || []).length);
  }

  function renderGoalsBody() {
    return `
      ${renderSegment("goals", goalsView, [["open", "Предстоящие"], ["done", "Выполненные"]], "is-sub")}
      <div id="goals-body">${renderGoalsList()}</div>
    `;
  }

  // Внутренний бар «Предстоящие / Выполненные»: живёт внутри тела «Цели» —
  // отдельный экземпляр капли, механика та же, что у кино.
  function mountGoalsSwitch() {
    if (goalsSwitch) {
      goalsSwitch.destroy();
      goalsSwitch = null;
    }
    const container = document.querySelector('.seg-switch[data-switch="goals"]');
    if (!container || !window.createLiquidNav) return;
    const items = Array.from(container.querySelectorAll("[data-tab]"));
    if (items.length < 2) return;
    const instance = window.createLiquidNav({
      nav: container,
      items,
      idleVar: "--nav-label",
      onCommit: (value) => commitSwitch("goals", value, instance)
    });
    if (!instance) return;
    instance.setActive(goalsView, false);
    goalsSwitch = instance;
  }

  function mountPlansSwitch() {
    if (plansSwitch) {
      plansSwitch.destroy();
      plansSwitch = null;
    }
    const container = document.querySelector('.seg-switch[data-switch="plans"]');
    if (!container || !window.createLiquidNav) return;
    const items = Array.from(container.querySelectorAll("[data-tab]"));
    if (items.length < 2) return;
    const instance = window.createLiquidNav({
      nav: container,
      items,
      idleVar: "--nav-label",
      onCommit: (value) => commitSwitch("plans", value, instance)
    });
    if (!instance) return;
    instance.setActive(plansView, false);
    plansSwitch = instance;
  }

  function mountDiarySwitch() {
    if (diarySwitch) {
      diarySwitch.destroy();
      diarySwitch = null;
    }
    const container = document.querySelector('.seg-switch[data-switch="diary"]');
    if (!container || !window.createLiquidNav) return;
    const items = Array.from(container.querySelectorAll("[data-tab]"));
    if (items.length < 2) return;
    const instance = window.createLiquidNav({
      nav: container,
      items,
      idleVar: "--nav-label",
      onCommit: (value) => commitSwitch("diary", value, instance)
    });
    if (!instance) return;
    instance.setActive(diaryView, false);
    diarySwitch = instance;
  }

  // Перерисовка только списка: бар и его капля остаются на месте.
  function refreshMoviesList() {
    const body = document.getElementById("movies-body");
    if (!body) { render(); return; }
    body.innerHTML = renderMoviesList();
  }

  function setMovieSortKey(key) {
    const state = movieSort[moviesView];
    if (!state || state.key === key) return;
    if (!movieSortOptions(moviesView).some(([value]) => value === key)) return;
    state.key = key;
    state.dir = MOVIE_SORT_DIR[key] || "desc";
    refreshMoviesList();
  }

  function toggleMovieSortDir() {
    const state = movieSort[moviesView];
    if (!state) return;
    state.dir = state.dir === "asc" ? "desc" : "asc";
    refreshMoviesList();
  }

  function setMovieKindFilter(value) {
    if (!MOVIE_KIND_OPTIONS.some(([option]) => option === value)) return;
    if (movieKindFilter[moviesView] === value) return;
    movieKindFilter[moviesView] = value;
    refreshMoviesList();
  }

  // Переключение вида: меняем только тело вкладки, чтобы капля и сам
  // переключатель остались живыми.
  function commitSwitch(key, value, instance) {
    if (switchValue(key) === value) return;
    setSwitchValue(key, value);
    if (key === "wishesView") {
      // Бар «Загадано / Исполнено»: меняем только списки, капля и бары живые.
      const lists = document.getElementById("wish-lists");
      if (!lists) { render(); return; }
      lists.innerHTML = renderWishLists();
      instance?.setActive(value, true);
      document.querySelectorAll('.seg-switch[data-switch="wishesView"] .seg-switch-btn').forEach((btn) => {
        btn.setAttribute("aria-selected", String(btn.dataset.tab === value));
      });
      return;
    }
    if (key === "savings") {
      // Внутренний бар копилки: меняем только список, капля и бар остаются живыми.
      const body = document.getElementById("savings-body");
      if (!body) { render(); return; }
      body.innerHTML = renderSavingsList();
      instance?.setActive(value, true);
      document.querySelectorAll('.seg-switch[data-switch="savings"] .seg-switch-btn').forEach((btn) => {
        btn.setAttribute("aria-selected", String(btn.dataset.tab === value));
      });
      return;
    }
    if (key === "goals") {
      // Внутренний бар целей: меняем только список, капля и бар остаются живыми.
      const list = document.getElementById("goals-body");
      if (!list) { render(); return; }
      list.innerHTML = renderGoalsList();
      instance?.setActive(value, true);
      document.querySelectorAll('.seg-switch[data-switch="goals"] .seg-switch-btn').forEach((btn) => {
        btn.setAttribute("aria-selected", String(btn.dataset.tab === value));
      });
      return;
    }
    if (key === "plans") {
      // Внутренний бар планов: меняем только список, капля и бар остаются живыми.
      const list = document.getElementById("plans-body");
      if (!list) { render(); return; }
      list.innerHTML = renderPlansList();
      instance?.setActive(value, true);
      document.querySelectorAll('.seg-switch[data-switch="plans"] .seg-switch-btn').forEach((btn) => {
        btn.setAttribute("aria-selected", String(btn.dataset.tab === value));
      });
      return;
    }
    if (key === "contacts") {
      // Внутренний бар контактов: капля и бар остаются живыми, меняется
      // только содержимое после переключателя (кнопка/поиск/список).
      const content = document.getElementById("contacts-content");
      if (!content) { render(); return; }
      contactsSearch = "";
      content.innerHTML = renderContactsContent();
      instance?.setActive(value, true);
      document.querySelectorAll(".contacts-switch-btn[data-tab]").forEach((btn) => {
        btn.setAttribute("aria-selected", String(btn.dataset.tab === value));
      });
      return;
    }
    if (key === "wishes") {
      const lists = document.getElementById("wish-lists");
      if (!lists) { render(); return; }
      lists.innerHTML = renderWishLists();
      instance?.setActive(value, true);
      document.querySelectorAll(".wish-switch-btn[data-tab]").forEach((btn) => {
        btn.setAttribute("aria-selected", String(btn.dataset.tab === value));
      });
      return;
    }
    if (key === "diary") {
      if (value !== "memories" && searchState.open) searchState.open = false;
      // Внутренний бар «Воспоминания / Заметки»: меняем только содержимое под
      // баром, капля и сам бар остаются живыми. Замок заметок живёт в теле —
      // вешаем его слушатели сразу после замены, иначе форма уходит нативным
      // сабмитом и перезагружает страницу.
      const body = document.getElementById("diary-body");
      if (!body) { render(); return; }
      body.innerHTML = diaryView === "passwords" || diaryView === "documents" ? renderVaultBody() : diaryView === "notes" ? renderNotesBody() : renderMemoriesList();
      if ((diaryView === "passwords" || diaryView === "documents") && vaultState.status === "idle") loadVaultState().then(() => refreshVaultView());
      if (diaryView === "documents" && vaultState.status === "unlocked" && !documentsState.loaded) loadDocuments().then(() => refreshVaultView());
      instance?.setActive(value, true);
      document.querySelectorAll('.seg-switch[data-switch="diary"] .seg-switch-btn').forEach((btn) => {
        btn.setAttribute("aria-selected", String(btn.dataset.tab === value));
      });
      mountNotesLock();
      return;
    }
    const body = document.getElementById(key === "pair" ? "pair-body" : "tab-body");
    if (!body) { render(); return; }
    // Внутренний переключатель желаний живёт в перерисовываемом теле — его
    // экземпляр снимаем до замены разметки, иначе останутся window-слушатели.
    if (key === "pair" && wishSwitch) {
      wishSwitch.destroy();
      wishSwitch = null;
    }
    // Внутренний бар «В планах / Просмотрено» живёт в перерисовываемом теле
    // «Кино» — снимаем экземпляр до замены разметки.
    if (key === "tasks" && movieSwitch) {
      movieSwitch.destroy();
      movieSwitch = null;
    }
    // Бар «Предстоящие / Выполненные» живёт в теле «Цели» — так же.
    if (key === "tasks" && goalsSwitch) {
      goalsSwitch.destroy();
      goalsSwitch = null;
    }
    // И в теле «Планы» — тот же внутренний бар.
    if (key === "tasks" && plansSwitch) {
      plansSwitch.destroy();
      plansSwitch = null;
    }
    // Под-бар «Воспоминания / Заметки» живёт в теле «Записи» — так же.
    if (key === "memories" && diarySwitch) {
      diarySwitch.destroy();
      diarySwitch = null;
    }
    // Капля контактов живёт в теле «Дневника» — снимаем до замены разметки.
    if (key === "memories" && contactsSwitch) {
      contactsSwitch.destroy();
      contactsSwitch = null;
    }
    // Под-бар «Фло» живёт в теле «Наша пара» — снимаем до замены разметки.
    if (key === "pair" && floSwitch) {
      floSwitch.destroy();
      floSwitch = null;
    }
    // Бар копилки («Копим/Накоплено») — в теле «Наша пара».
    if (key === "pair" && savingsSwitch) {
      savingsSwitch.destroy();
      savingsSwitch = null;
    }
    // Бар желаний («Загадано/Исполнено») — там же.
    if (key === "pair" && wishesViewSwitch) {
      wishesViewSwitch.destroy();
      wishesViewSwitch = null;
    }
    body.innerHTML = key === "pair" ? renderPairView()
      : key === "dates" ? renderDatesBody()
        : key === "tasks" ? (tasksView === "movies" ? renderMoviesBody() : tasksView === "goals" ? renderGoalsBody() : renderTasksBody())
          : key === "places" ? (placesView === "trips" ? renderTripsBody() : renderPlacesBody())
            : renderMemoriesBody();
    instance?.setActive(value, true);
    // aria-selected обновляем у всех сегментов, а не только у желаний:
    // капля двигается классами, скринридер читает атрибут.
    document.querySelectorAll(`.seg-switch[data-switch="${key}"] .seg-switch-btn`).forEach((btn) => {
      btn.setAttribute("aria-selected", String(btn.dataset.tab === value));
    });
    if (key === "pair") {
      mountWishSwitch();
      if (pairView === "flo") mountFloSwitch();
      if (pairView === "savings") mountSavingsSwitch();
      if (pairView === "wishes") mountWishesViewSwitch();
    }
    if (key === "tasks" && tasksView === "movies") mountMovieSwitch();
    if (key === "tasks" && tasksView === "goals") mountGoalsSwitch();
    if (key === "tasks" && tasksView === "plans") mountPlansSwitch();
    if (key === "memories") {
      mountContactsSwitch();
      if (memoriesView === "memories") mountDiarySwitch();
    }
    mountNotesLock();
  }

  // ------------------------------------------------------------------
  // Диалоги создания записей
  // ------------------------------------------------------------------
  // Чекбокс «Отображать годы» живёт только у дней рождения и ежегодных дат.
  // Доступность и снятие флага синхронизируются в DOM, а не одним CSS:
  // отключённый чекбокс не попадает в FormData и уходит как false.
  function syncShowYearsControl(root) {
    const form = root?.closest?.("form") || root;
    const control = form?.querySelector?.('input[name="show_years"]');
    if (!control) return;
    const always = control.dataset.showYearsAlways === "1";
    const monthly = form.querySelector('input[name="monthly"]');
    const recurs = form.querySelector('input[name="recurs"]');
    const allowed = always || (Boolean(recurs?.checked) && !Boolean(monthly?.checked));
    control.disabled = !allowed;
    if (!allowed) control.checked = false;
    const field = control.closest("label.field");
    if (field) field.classList.toggle("is-disabled", !allowed);
  }

  function openDialog(config) {
    dialogContext = config;
    dialogTitle.textContent = config.title;
    revokePhotoUrlsWithin(dialogFields);
    dialogFields.innerHTML = config.fields ?? "";
    hydratePhotoEditThumbs();
    const privacyToggle = dialogFields.querySelector('input[name="is_private"]');
    if (privacyToggle && dialogContext?.photo) {
      privacyToggle.addEventListener("change", () => {
        if (!dialogContext?.photo) return;
        dialogContext.photo.isPrivate = privacyToggle.checked;
        const note = dialogFields.querySelector("[data-photo-note]");
        if (note) note.textContent = photoNoteText(dialogContext.photo);
      });
    }
    syncShowYearsControl(dialogFields);
    // PIN-поля в окне (подтверждение удаления пароля) стартуют с точками:
    // mountPinFields наполняет их только после render(), который для диалога
    // не наступает до сабмита.
    dialogFields.querySelectorAll("input.pin-real").forEach(renderPinCells);
    if (dialogSubmit) {
      dialogSubmit.textContent = config.submitLabel ?? "Сохранить";
      // submitLabel === null — режим чтения (просмотр дневника): без кнопки
      // сохранения; закрытие — только плавающая «×» в правом верхнем углу.
      dialogSubmit.hidden = config.submitLabel === null;
      // Диалоги, которые грузят данные перед сабмитом («Остановились» у сериала),
      // могут оставить кнопку выключенной — следующее окно обязано стартовать чистым.
      dialogSubmit.disabled = false;
    }
    // Окно с плавающей «×» не дублирует закрытие текстом в подвале (решение
    // владельца 2026-11-23, уточнено 2026-11-23): кнопка «Закрыть» не
    // показывается — закрыть такое окно можно только «×». Она лежит вне
    // прокручиваемой формы и остаётся в правом верхнем углу при скролле;
    // с правками запрашивает подтверждение, как тап по фону и «Назад».
    // «Отмена», «Нет», «Оставить» и т.п. остаются: это отказ от действия
    // (удаление, выход), а не второй способ закрыть окно.
    if (dialogCancel) {
      dialogCancel.textContent = config.cancelLabel ?? "Отмена";
      dialogCancel.hidden = dialogCancel.textContent === "Закрыть";
    }
    // Подвал без кнопок (режим чтения) не оставляет пустой отступ.
    const sheetActions = dialogForm?.querySelector(".sheet-actions");
    if (sheetActions) sheetActions.hidden = Boolean(dialogSubmit?.hidden) && Boolean(dialogCancel?.hidden);
    // Тап за окном / подтверждение закрытия: каждое открытие стартует чистым —
    // правки предыдущего окна и его оверлей не должны переходить в новое.
    dialogDirty = false;
    dialogPhotoInitialSignature = photoContextSignature(config.photo);
    hideDialogCloseConfirm();
    hideDialogError();
    dialog.showModal();
    // Пока диалог не открыт, тост ушёл бы обратно в body — поэтому
    // переезд делаем сразу после showModal, в той же задаче до первой отрисовки.
    syncToastLayer();
    // Нативные фокус-шаги showModal отдают фокус первой кнопке («Закрыть»).
    // Забираем его на контейнер диалога: никакая строка ввода фокус не
    // получает — клавиатура выезжает только по тапу пользователя; визуально
    // фокус на контейнере не рисуется (outline подавлен глобально).
    dialog.focus();
    // Страница за диалогом блокируется от скролла (касания по фону и
    // резиновая прокрутка не двигают контент под окном). Класс на корне:
    // overflow:hidden на body в части WebView не доходил до вьюпорта.
    document.documentElement.classList.add("dialog-locked");
    // Focus trap для старых WebView, которые не поддерживают нативный <dialog> focus.
    const focusables = () => Array.from(dialog.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')).filter(el => !el.disabled && el.offsetParent !== null);
    // Автофокус убран (репорт 2026-11-05): поле не получает фокус, пока
    // пользователь сам не тапнет по нему — клавиатура не выезжает сама.
    // В цепочках диалогов (confirmLeaveSpace → chain) trap предыдущего окна
    // ещё висит: снимаем, иначе ссылка на него теряется и слушатель копится.
    if (dialog._focusTrap) dialog.removeEventListener("keydown", dialog._focusTrap);
    dialog._focusTrap = (e) => {
      if (e.key !== "Tab") return;
      const f = focusables();
      if (f.length === 0) { e.preventDefault(); return; }
      if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
      else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
    };
    dialog.addEventListener("keydown", dialog._focusTrap);
  }

  dialog.addEventListener("close", () => {
    revokePhotoUrlsWithin(dialogFields);
    // Guard как в обработчике выше (app.js:19-24): close асинхронен, и в
    // цепочке диалогов (confirmLeaveSpace → chain → openDialog) событие close
    // предыдущего окна прибывало уже ПОСЛЕ открытия следующего — trap нового
    // диалога удалялся, а старый оставался висеть навсегда (репорт 2026-11-10).
    if (dialog.open) return;
    if (dialog._focusTrap) { dialog.removeEventListener("keydown", dialog._focusTrap); dialog._focusTrap = null; }
    // Нативное закрытие возвращает фокус на нажатую кнопку/карточку — в
    // мобильном WebView вокруг неё остаётся синее выделение. Снимаем фокус.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });

  // ------------------------------------------------------------------
  // Закрытие окна тапом за его пределами (решение владельца 2026-11-23).
  // Чистое окно закрывается сразу; с изменениями — сначала подтверждение
  // «Продолжить» / «Закрыть» (закрыть без сохранения). Оверлей живёт внутри
  // того же диалога: второй top-layer диалог над showModal недопустим.
  // ------------------------------------------------------------------
  let dialogDirty = false;           // в окне был ввод/правка полей
  let dialogPhotoInitialSignature = ""; // подпись вложений-фото на момент открытия

  function isDialogDirty() {
    if (!dialog.open || !dialogContext) return false;
    if (dialogDirty) return true;
    // Фото-вложение меняется кнопками, не полями: смена режима = правка.
    if (dialogContext.photo && photoContextSignature(dialogContext.photo) !== dialogPhotoInitialSignature) return true;
    // Диалоги, чьё состояние живёт вне формы (черновик менеджера группы).
    return Boolean(dialogContext.isDirty?.());
  }

  function showDialogCloseConfirm() {
    if (!dialogConfirm) return false;
    dialogConfirmText.textContent = "В окне есть изменения. Закрыть без сохранения?";
    dialogConfirm.hidden = false;
    dialogConfirmStay?.focus();
    return true;
  }

  function hideDialogCloseConfirm() {
    if (dialogConfirm) dialogConfirm.hidden = true;
  }

  function requestDialogClose() {
    if (!dialog.open || !dialogContext) return;
    // Запрос в полёте: исход решит onSubmit — окно не закрываем мимо него.
    if (dialogSubmitting) return;
    if (isDialogDirty() && showDialogCloseConfirm()) return;
    dialog.close();
  }

  function onDialogBackdropClick(e) {
    // Клик по затемнению приходит с target = сам <dialog>;
    // по содержимому окна — с target = дочерний элемент.
    if (e.target !== dialog) return;
    // Открытое меню «⋮» — как в списках: тап мимо закрывает только меню,
    // окно под ним остаётся (общий делегат закроет меню после нас).
    if (document.querySelector(".item-actions.is-open")) return;
    requestDialogClose();
  }

  function onDialogCancel(e) {
    if (!dialogConfirm) return;
    if (!dialogConfirm.hidden) {
      // Повторный Esc при открытом подтверждении — остаться в окне.
      e.preventDefault();
      hideDialogCloseConfirm();
      dialog.focus();
      return;
    }
    // Окно с изменениями Esc не закрывает — только через подтверждение,
    // как и тап за окном.
    if (isDialogDirty()) {
      e.preventDefault();
      showDialogCloseConfirm();
    }
    // Без изменений Esc закрывает окно нативно — как тап по фону.
  }

  function markDialogDirtyOnEdit(e) {
    if (!dialog.open) return;
    // Кнопки блока фото не считаются правкой полей: режим вложения
    // отслеживается в isDialogDirty.
    if (e.target.closest?.(".photo-toolbar")) return;
    dialogDirty = true;
  }

  dialog.addEventListener("click", onDialogBackdropClick);
  dialog.addEventListener("cancel", onDialogCancel);
  dialogConfirmStay?.addEventListener("click", () => {
    hideDialogCloseConfirm();
    dialog.focus();
  });
  dialogConfirmLeave?.addEventListener("click", () => {
    hideDialogCloseConfirm();
    dialog.close();
  });
  dialogForm.addEventListener("input", markDialogDirtyOnEdit);
  dialogForm.addEventListener("change", markDialogDirtyOnEdit);

  function sureLabel() {
    const gender = appState?.user?.gender;
    if (gender === "female") return "Да, уверена";
    if (gender === "male") return "Да, уверен";
    return "Да, уверен(а)";
  }

  // Выход из пространства: два шага подтверждения; последний держатель
  // получает предупреждение о безвозвратном удалении данных пары.
  function confirmLeaveSpace() {
    const lastHolder = !appState.pair?.user_b;
    const label = sureLabel();
    openDialog({
      title: "Вы покидаете пространство",
      fields: `<p style="margin:2px 0 0;">${lastHolder ? "Вы последний держатель. Все данные будут удалены безвозвратно." : "Вы уверены?"}</p>`,
      submitLabel: label,
      cancelLabel: "Нет",
      onSubmit: async () => appState,
      chain: () => openDialog({
        title: "Вы точно уверены?",
        fields: "",
        submitLabel: label,
        cancelLabel: "Нет",
        onSubmit: async () => {
          appState = await request("/api/pair/leave", { method: "POST", body: {} });
          switchTab("home");
          return appState;
        }
      })
    });
  }

  let dialogSubmitting = false;
  // Флаг сабмита входа по коду: кнопка живёт вне диалога, dialogSubmitting её
  // не покрывает, а сервер на повторный запрос после успеха отвечает 409.
  let joinSubmitting = false;
  // У планов дата обязательна, если указано время (ограничение API) — такие
  // поля time помечены data-requires-day. У значимых дат дата обязательна
  // всегда, поэтому общий обработчик их не трогает: иначе очистка времени
  // снимала бы required с даты, и форма уходила на сервер без неё.
  dialogFields.addEventListener("input", (e) => {
    const target = e.target;
    if (!(target instanceof HTMLInputElement)) return;
    // Номер контакта: маска «ХХХ ХХХ ХХ ХХ» на 10 цифрах, «+7» стоит префиксом.
    // Легаси-ввод «8 915…» / «+7915…» сворачивается до 10 цифр.
    if (target.hasAttribute("data-contact-phone")) {
      let digits = target.value.replace(/\D/g, "");
      if (digits.length === 11 && (digits[0] === "7" || digits[0] === "8")) digits = digits.slice(1);
      // PD (Контакты): если после срезки префикса всё ещё >10 цифр, обрезаем
      // осознанно и помечаем поле — молчаливая маска скрывала бы ошибку ввода.
      const tooLong = digits.length > 10;
      target.value = contactsFormatDigits(digits);
      if (tooLong) target.setAttribute("data-invalid", "1");
      else target.removeAttribute("data-invalid");
      return;
    }
    const form = target.closest("form");
    // Повторы требуют дату: без неё повторять нечего.
    if (target.hasAttribute("data-requires-day")) {
      const dayInput = form?.querySelector('input[name="day"]');
      if (dayInput) {
        // Дата нужна, если задано время ИЛИ включён любой из повторов.
        // Пересчитываем по состоянию всех трёх полей: target.value у чекбокса
        // всегда "on" (даже когда снят), и снятие галочки «Повторять…» раньше
        // никогда не снимало required — необязательная дата навсегда
        // блокировала сабмит (репорт 2026-11-10).
        const timeInput = form?.querySelector('input[name="time"]');
        const monthly = form?.querySelector('input[name="monthly"]');
        const yearly = form?.querySelector('input[name="yearly"]');
        dayInput.required = Boolean(timeInput?.value) || Boolean(monthly?.checked) || Boolean(yearly?.checked);
      }
    }
    // Ежемесячный и ежегодный повторы взаимоисключающие.
    if (target.type === "checkbox" && target.dataset.excludes) {
      const other = form?.querySelector(`input[name="${target.dataset.excludes}"]`);
      if (other && target.checked) other.checked = false;
    }
    // PD-DATES-002: после смены режима повтора чекбокс лет становится
    // недоступен и снимается — отправляемый payload не расходится с UI.
    if (target.name === "monthly" || target.name === "recurs") syncShowYearsControl(form);
  });

  // «Остановились» у сериала: сезон определяет список серий в следующем поле.
  // Слушатель один на постоянный #dialog-fields — как input-обработчик выше.
  dialogFields.addEventListener("change", (e) => {
    const seasonSelect = e.target.closest?.("select[data-resume-season]");
    if (!seasonSelect || !dialogContext?.resumeOptions) return;
    const episodeControl = dialogFields.querySelector("[data-resume-episode]");
    if (!episodeControl) return;
    const season = Number(seasonSelect.value);
    const seasonOption = (dialogContext.resumeOptions.seasons || []).find((item) => Number(item?.season) === season);
    const count = seasonOption?.episodes ?? dialogContext.resumeOptions.episodes_total;
    episodeControl.outerHTML = movieResumeEpisodeControl(count, null);
  });

  // Выбор копилки в диалоге поездки: «Создать новую» открывает поля суммы
  // и названия; остальные варианты (включая «Без копилки») их скрывают.
  dialogFields.addEventListener("change", (e) => {
    const savingSelect = e.target.closest?.("select[data-trip-saving-choice]");
    if (!savingSelect) return;
    const block = dialogFields.querySelector("[data-trip-new-saving]");
    if (!block) return;
    const isNew = savingSelect.value === "new";
    block.hidden = !isNew;
    for (const control of block.querySelectorAll("input")) control.required = isNew;
  });

  // ------------------------------------------------------------------
  // Живые подсказки IMDb в диалоге «Найти кино»: печатаем название —
  // приходят совпадения; тап по строке сразу добавляет фильм и закрывает
  // диалог. Слушатели вешаются один раз на постоянный #dialog-fields,
  // как input-обработчик выше, поэтому на каждое открытие диалога ничего
  // не накопится.
  // ------------------------------------------------------------------
  // PIN-поля: видимая часть — 4 ячейки (точка или цифра), реальный инпут —
  // невидимый слой поверх (тап открывает цифровую клавиатуру, курсора нет).
  // Нативный плейсхолдер не используем — на мобильных он мигает вместе с
  // вводом, ячейки рисуем сами (модель репорта 2026-11-05):
  //  · поле не активно и пусто  → четыре точки-плейсхолдера;
  //  · поле активировано тапом  → точки пропадают (пустые ячейки);
  //  · введена цифра            → она встаёт на место своей точки, а
  //    предыдущая цифра снова скрывается за точкой; будущие позиции пусты;
  //  · сабмит («Войти»/«Задать») → все ячейки — точки (maskAll).
  function pinField(id, extraAttrs = "") {
    return `
      <span class="pin-field">
        <span class="pin-cells" id="${id}-cells" aria-hidden="true">
          <span class="pin-cell"></span><span class="pin-cell"></span><span class="pin-cell"></span><span class="pin-cell"></span>
        </span>
        <input id="${id}" class="pin-real" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="off" aria-label="ПИН-код, четыре цифры" ${extraAttrs}>
      </span>
    `;
  }

  function renderPinCells(input, maskAll = false) {
    const wrap = document.getElementById(`${input.id}-cells`);
    if (!wrap) return;
    const digits = input.value.replace(/\D/g, "").slice(0, 4);
    if (digits !== input.value) input.value = digits;
    const activated = document.activeElement === input;
    [...wrap.querySelectorAll(".pin-cell")].forEach((cell, index) => {
      let text = "";
      let filled = false;
      if (maskAll || (!digits.length && !activated)) {
        // Маска сабмита или нетронутое поле: точки-плейсхолдеры.
        text = "•";
      } else if (digits.length) {
        // Предыдущие цифры скрыты точками, последняя видна, будущие пусты.
        if (index < digits.length - 1) text = "•";
        else if (index === digits.length - 1) { text = digits[index]; filled = true; }
      }
      cell.textContent = text;
      cell.classList.toggle("is-filled", filled);
    });
  }

  document.addEventListener("input", (e) => {
    const target = e.target;
    if (!(target instanceof HTMLInputElement) || !target.classList.contains("pin-real")) return;
    renderPinCells(target);
  });

  // Активация поля (тап) убирает точки-плейсхолдеры, уход из поля при пустом
  // значении возвращает их. focusout срабатывает до смены activeElement —
  // перерисовываем после того, как фокус действительно сместился.
  document.addEventListener("focusin", (e) => {
    const target = e.target;
    if (!(target instanceof HTMLInputElement) || !target.classList.contains("pin-real")) return;
    renderPinCells(target);
  });
  document.addEventListener("focusout", (e) => {
    const target = e.target;
    if (!(target instanceof HTMLInputElement) || !target.classList.contains("pin-real")) return;
    setTimeout(() => renderPinCells(target), 0);
  });

  // Первичное наполнение ячеек точками после каждой отрисовки экрана с PIN.
  function mountPinFields() {
    document.querySelectorAll("input.pin-real").forEach(renderPinCells);
  }

  let movieSuggestTimer = null;
  let movieSuggestSeq = 0;
  const MOVIE_SUGGEST_DEBOUNCE_MS = 350;

  function movieSuggestMeta(movie) {
    const type = movie.kind === "series" ? "сериал" : "фильм";
    return movie.year ? `${movie.year} · ${type}` : type;
  }

  function renderMovieSuggestions(box, results) {
    if (!results.length) {
      box.innerHTML = `<p class="movie-suggest-hint">Ничего не нашлось — попробуйте оригинальное название.</p>`;
      return;
    }
    box.innerHTML = results.map((movie) => `
      <button class="movie-suggest-item" type="button"
        data-imdb-id="${esc(movie.imdb_id)}" data-title="${esc(movie.title)}" data-year="${esc(movie.year || "")}">
        <span class="movie-suggest-title">${esc(movie.title)}</span>
        <span class="movie-suggest-meta">${esc(movieSuggestMeta(movie))}</span>
      </button>
    `).join("");
  }

  dialogFields.addEventListener("input", (e) => {
    const target = e.target;
    if (!(target instanceof HTMLInputElement)) return;
    if (target.name === "local_q") {
      const box = dialogFields.querySelector(".movie-local-suggest");
      if (!box) return;
      const query = target.value.trim();
      if (query.length < 2) {
        box.innerHTML = `<p class="movie-suggest-hint">Введите название — покажем фильмы и сериалы вашей пары.</p>`;
        return;
      }
      renderMovieGroupLocalSuggestions(box, movieGroupLocalCandidates(query, dialogContext?.targetGroupId));
      return;
    }
    if (target.name !== "q") return;
    const box = dialogFields.querySelector(".movie-suggest");
    if (!box) return;
    clearTimeout(movieSuggestTimer);
    const query = target.value.trim();
    if (query.length < 2) {
      box.innerHTML = `<p class="movie-suggest-hint">Начните печатать — здесь появятся совпадения с IMDb.</p>`;
      return;
    }
    box.innerHTML = `<p class="movie-suggest-hint">Ищем на IMDb…</p>`;
    const seq = ++movieSuggestSeq;
    movieSuggestTimer = setTimeout(async () => {
      try {
        const data = await request(`/api/movies/search?q=${encodeURIComponent(query)}`);
        if (seq !== movieSuggestSeq) return;
        renderMovieSuggestions(box, data?.results || []);
      } catch (error) {
        if (seq !== movieSuggestSeq) return;
        box.innerHTML = `<p class="movie-suggest-hint">${esc(error?.message || "Не удалось получить подсказки")}</p>`;
      }
    }, MOVIE_SUGGEST_DEBOUNCE_MS);
  });

  // Пункты цели в диалоге создания: «+» добавляет строку, крестик удаляет
  // (кроме единственной — цель без пунктов не создаётся, первый input required).
  function goalStepsBox() {
    return document.getElementById("goal-steps");
  }

  function syncGoalStepButtons() {
    const box = goalStepsBox();
    if (!box) return;
    const rows = Array.from(box.querySelectorAll(".goal-step-row"));
    for (const row of rows) {
      const del = row.querySelector("[data-action='remove-goal-step']");
      if (del) del.hidden = rows.length <= 1;
    }
  }

  function addGoalStepRow() {
    const box = goalStepsBox();
    if (!box) return;
    if (box.querySelectorAll(".goal-step-row").length >= 30) {
      showToast("Не больше 30 пунктов на цель");
      return;
    }
    const row = document.createElement("div");
    row.className = "goal-step-row";
    row.innerHTML = `
      <input name="items" data-fmt="** _" maxlength="180" placeholder="Ещё один шаг к цели">
      <button class="icon-btn" type="button" data-action="remove-goal-step" aria-label="Удалить пункт">${DELETE_ICON}</button>
    `;
    box.appendChild(row);
    syncGoalStepButtons();
  }

  function removeGoalStepRow(btn) {
    const box = goalStepsBox();
    const row = btn.closest(".goal-step-row");
    if (!box || !row) return;
    if (box.querySelectorAll(".goal-step-row").length <= 1) return;
    row.remove();
    syncGoalStepButtons();
  }

  dialogFields.addEventListener("click", async (e) => {
    // Блок фото: выбор нескольких файлов, удаление существующих и выбранных.
    const photoBtn = e.target.closest?.("[data-photo-action]");
    if (photoBtn && dialogContext?.photo) {
      const ctx = dialogContext;
      const action = photoBtn.dataset.photoAction;
      if (action === "cancel-upload") {
        // Останавливаем цикл чанков на ближайшей проверке и просим сервер
        // удалить незавершённую загрузку сразу, не дожидаясь TTL.
        ctx.photo.cancelRequested = true;
        setPhotoUploadStage(ctx, "Отменяем загрузку…");
        const uploadId = ctx.photo.activeUploadId;
        if (uploadId) {
          request("/api/photos/upload/cancel", { method: "POST", body: { upload_id: uploadId } }).catch(() => {});
        }
        return;
      }
      if (ctx.photo.busy) return;
      if (action === "pick") {
        dialogFields.querySelector("[data-photo-file]")?.click();
      } else if (action === "retry-upload") {
        await retryPhotoUpload(ctx);
      } else if (action === "remove-existing") {
        const photoId = Number(photoBtn.dataset.photoId);
        if (photoId > 0 && !ctx.photo.removedIds.includes(photoId)) ctx.photo.removedIds.push(photoId);
        renderPhotoBlock();
      } else if (action === "restore-existing") {
        const photoId = Number(photoBtn.dataset.photoId);
        ctx.photo.removedIds = (ctx.photo.removedIds || []).filter((value) => Number(value) !== photoId);
        renderPhotoBlock();
      } else if (action === "remove-new") {
        const index = Number(photoBtn.dataset.photoIndex);
        if (Number.isInteger(index) && index >= 0) {
          const [removed] = ctx.photo.items.splice(index, 1);
          releasePhotoPreview(removed);
        }
        renderPhotoBlock();
      }
      return;
    }
    const stepBtn = e.target.closest?.("[data-action='add-goal-step'], [data-action='remove-goal-step']");
    if (stepBtn) {
      if (stepBtn.dataset.action === "add-goal-step") addGoalStepRow();
      else removeGoalStepRow(stepBtn);
      return;
    }
    // Номера контакта: «+» добавляет строку (до 3), крестик удаляет (кроме
    // единственной — контакт без номеров не создаётся).
    const phoneBtn = e.target.closest?.("[data-action='add-contact-phone'], [data-action='remove-contact-phone']");
    if (phoneBtn) {
      if (phoneBtn.dataset.action === "add-contact-phone") addContactPhoneRow();
      else removeContactPhoneRow(phoneBtn);
      return;
    }
    // Уже сохранённый фильм: присоединяем существующую запись по movie_id,
    // без POST /api/movies и без дубликата. Перенос из другой группы — только
    // после явного подтверждения.
    const localBtn = e.target.closest?.("[data-action='movie-group-local-pick']");
    if (localBtn) {
      const operationContext = dialogContext;
      if (!operationContext || operationContext.busy || dialogSubmitting) return;
      operationContext.busy = true;
      const groupId = operationContext.targetGroupId;
      if (!groupId) { operationContext.busy = false; return; }
      const movie = {
        id: Number(localBtn.dataset.movieId),
        title: localBtn.dataset.title || "Фильм"
      };
      const sourceGroupId = localBtn.dataset.sourceGroupId || null;
      const sourceTitle = localBtn.dataset.sourceGroupTitle || "";
      const returnToManager = Boolean(operationContext.returnToManager);
      if (sourceGroupId) {
        // Диалог подтверждения заменяет текущий контекст — старый флаг busy
        // больше не нужен, его уже никто не будет использовать.
        operationContext.busy = false;
        const targetTitle = movieGroupMap().get(groupId)?.title || "эту группу";
        openDialog({
          title: "Перенести из другой группы?",
          fields: `<p style="margin:2px 0 0;">«${esc(movie.title)}» уже состоит в группе «${esc(sourceTitle || "другой группы")}». Перенести его в «${esc(targetTitle)}»? Если в исходной группе останется меньше двух частей, она расформируется, а фильмы станут отдельными карточками.</p>`,
          submitLabel: "Перенести",
          cancelLabel: "Отмена",
          onSubmit: async () => {
            await attachExistingMovieToGroup(groupId, movie, sourceGroupId);
            return appState;
          },
          chain: () => finishGroupPartAdd(groupId, returnToManager, `Перенесено в группу: ${movie.title}`, sourceGroupId)
        });
        return;
      }
      consumeMovieGroupTarget(operationContext);
      dialog.close();
      try {
        await attachExistingMovieToGroup(groupId, movie, null);
        await finishGroupPartAdd(groupId, returnToManager, `Добавлено в группу: ${movie.title}`, null);
      } catch (error) {
        showToast(error?.message || "Не удалось добавить фильм в группу");
        render();
      } finally {
        operationContext.busy = false;
      }
      return;
    }
    const btn = e.target.closest?.(".movie-suggest-item");
    if (!btn || !dialogContext || dialogContext.busy || dialogSubmitting) return;
    // Фиксируем контекст и цель ДО сетевого запроса: после await глобальный
    // dialogContext может быть очищен или заменён новым окном.
    const operation = captureAddOperation(dialogContext);
    operation.context.busy = true;
    dialogFields.querySelectorAll(".movie-suggest-item").forEach((item) => { item.disabled = true; });
    try {
      appState = await request("/api/movies", {
        method: "POST",
        body: { imdb_id: btn.dataset.imdbId, year: btn.dataset.year || undefined }
      });
      const addedImdb = btn.dataset.imdbId;
      const addedTitle = btn.dataset.title;
      // Новый фильм — самый свежий в списке (created_at DESC): находим его id
      // для привязки к группе или подсказки.
      const addedMovie = (appState.movies || []).find((movie) => movie.imdb_id === addedImdb)
        || (appState.movies || [])[0];
      // Старый обработчик не должен закрывать уже открытое другое окно и
      // не должен возвращаться в менеджер вместо пользовательского диалога.
      const ownsDialog = operationOwnsDialog(operation, dialogContext) && dialog.open;
      if (ownsDialog) dialog.close();
      if (operation.groupTarget && addedMovie) {
        // «Добавить часть»: фильм уже создан обычным сценарием — теперь
        // отдельный запрос привязывает его к исходной группе. При ошибке
        // привязки фильм НЕ удаляем: он остаётся отдельной карточкой.
        let message;
        try {
          appState = await request(`/api/movie-groups/${encodeURIComponent(operation.groupTarget)}/items`, {
            method: "POST",
            body: { movie_id: Number(addedMovie.id) }
          });
          message = `Добавлено в группу: ${addedTitle}`;
        } catch (error) {
          message = `«${addedTitle}» добавлен, но не вошёл в группу — попробуйте «Управлять группой»`;
        }
        await afterGroupPartAdded(operation.groupTarget, ownsDialog && operation.returnToManager, message);
      } else {
        render();
        showToast(`Добавлено: ${addedTitle}`);
        if (ownsDialog) maybeSuggestMovieGroup(addedMovie);
      }
    } catch (error) {
      if (operationOwnsDialog(operation, dialogContext) && dialog.open) {
        // 409 «уже в списке» и прочие ошибки показываем внутри диалога —
        // текст остаётся рядом с disabled-кнопками, которые надо разблокировать.
        showDialogError(error);
        dialogFields.querySelectorAll(".movie-suggest-item").forEach((item) => { item.disabled = false; });
      } else {
        showToast(error?.message || "Не удалось добавить фильм");
      }
    } finally {
      operation.context.busy = false;
    }
  });
  // Выбор файлов для блока фото: можно несколько, лимит проверяет менеджер.
  dialogFields.addEventListener("change", async (e) => {
    if (!dialogContext?.photo) return;
    if (e.target.matches?.("[data-photo-file]")) {
      const files = Array.from(e.target.files || []);
      e.target.value = "";
      if (!files.length) return;
      await selectPhotoFiles(dialogContext, files);
    }
  });
  dialogForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!dialogContext || dialogSubmitting) return;
    // Диалог-«пикер» (поиск фильмов, история копилки): без кнопки сохранения,
    // Enter и прочие нативные сабмиты не должны его закрывать.
    if (dialogContext.readOnly) return;
    // Файл ещё читается: сохранять нельзя — запись ушла бы без вложения.
    if (dialogContext.photo?.busy) {
      photoStatus("Дождитесь окончания чтения файла", true);
      return;
    }
    // Страховка к нативной проверке: required/type=date должны остановить
    // отправку до запроса к API. reportValidity показывает то же сообщение
    // браузера и работает, даже если атрибут novalidate когда-нибудь вернут.
    if (!dialogForm.reportValidity()) return;
    const submitBtn = dialogForm.querySelector('button[type="submit"]');
    dialogSubmitting = true;
    hideDialogError();
    if (submitBtn) submitBtn.disabled = true;
    const formData = new FormData(dialogForm);
    try {
      appState = await dialogContext.onSubmit(formData);
      const chain = dialogContext.chain;
      dialog.close();
      render();
      // Цепочка шагов (например, повторное подтверждение выхода).
      chain?.();
    } catch (error) {
      showDialogError(error);
    } finally {
      dialogSubmitting = false;
      if (submitBtn) submitBtn.disabled = false;
    }
  });
  // Ошибка сабмита гаснет при первом же вводе — не висит над исправленным полем.
  dialogForm.addEventListener("input", () => hideDialogError());

  // ------------------------------------------------------------------
  // Меню форматирования выделенного текста (как в Telegram): появляется
  // над текстовым полем диалога, пока в нём есть выделение. Кнопки
  // оборачивают выделение маркерами разметки (повторное нажатие снимает).
  // ------------------------------------------------------------------
  const fmtToolbar = document.getElementById("fmt-toolbar");
  function isFmtTarget(el) {
    if (!el || !el.closest?.("#dialog-fields")) return false;
    if (el instanceof HTMLTextAreaElement) return true;
    return el instanceof HTMLInputElement && (!el.type || el.type === "text");
  }
  // Политика форматирования поля задаётся атрибутом data-fmt: список
  // разрешённых маркеров («** _ __ ~~»), "none" — форматирование выключено
  // (заголовки окон), без атрибута — доступны все кнопки тулбара.
  function allowedFmt(field) {
    const spec = field?.dataset?.fmt;
    if (spec === undefined) return null;
    if (spec === "none") return [];
    return spec.split(/\s+/).filter(Boolean);
  }
  // Показываем только кнопки, разрешённые активному полю; без атрибута — все.
  function syncFmtButtons(field) {
    const allowed = allowedFmt(field);
    for (const btn of fmtToolbar.querySelectorAll("[data-fmt]")) {
      btn.hidden = allowed !== null && !allowed.includes(btn.dataset.fmt);
    }
  }
  function hideFmtToolbar() {
    if (fmtToolbar) fmtToolbar.hidden = true;
  }
  function updateFmtToolbar() {
    if (!fmtToolbar) return;
    const el = document.activeElement;
    // Выделения нет — меню не нужно; у полей не-текстового типа его тоже нет.
    if (!isFmtTarget(el) || el.selectionEnd === el.selectionStart) {
      hideFmtToolbar();
      return;
    }
    // Поле без форматирования (data-fmt="none") — меню целиком не показываем.
    const allowed = allowedFmt(el);
    if (allowed !== null && allowed.length === 0) {
      hideFmtToolbar();
      return;
    }
    syncFmtButtons(el);
    const rect = el.getBoundingClientRect();
    fmtToolbar.hidden = false;
    fmtToolbar.style.left = `${Math.round(rect.left + rect.width / 2)}px`;
    // Над полем не хватает места (верх экрана, шапка диалога или клавиатура) —
    // показываем под полем, чтобы не закрывать заголовок.
    const dialogTop = dialog?.getBoundingClientRect().top ?? 0;
    const above = rect.top - 52 >= Math.max(8, dialogTop + 8);
    fmtToolbar.classList.toggle("is-below", !above);
    fmtToolbar.style.top = `${Math.round(above ? rect.top - 8 : rect.bottom + 8)}px`;
  }
  document.addEventListener("selectionchange", updateFmtToolbar);
  // selectionchange для input/textarea есть не во всех webview (старые iOS) —
  // дублируем на событиях самого поля.
  for (const type of ["select", "keyup", "pointerup", "touchend"]) {
    dialogFields?.addEventListener(type, () => setTimeout(updateFmtToolbar, 0));
  }
  // Замена диапазона: setRangeText есть не везде (старый WKWebView), поэтому
  // собираем значение вручную — это ещё и оставляет фокус в поле.
  function replaceRange(field, text, from, to, selStart, selEnd) {
    field.value = field.value.slice(0, from) + text + field.value.slice(to);
    field.focus();
    field.setSelectionRange(selStart, selEnd);
  }
  function applyFmtMarker(field, marker) {
    const start = field.selectionStart;
    const end = field.selectionEnd;
    if (start === end) return;
    if (marker === ">") {
      // Цитата: каждой выделенной строке — префикс «> » (повтор снимает).
      // Одиночный «>» без пробела — тоже цитированная строка.
      const selected = field.value.slice(start, end);
      const quoted = selected.split("\n")
        .map(line => (line.startsWith("> ") || line === ">") ? line.slice(2) : `> ${line}`)
        .join("\n");
      replaceRange(field, quoted, start, end, start, start + quoted.length);
      return;
    }
    const selected = field.value.slice(start, end);
    // Уже обёрнуто тем же маркером — снимаем разметку.
    if (field.value.slice(start - marker.length, start) === marker
      && field.value.slice(end, end + marker.length) === marker) {
      replaceRange(field, selected, start - marker.length, end + marker.length,
        start - marker.length, end - marker.length);
      return;
    }
    replaceRange(field, marker + selected + marker, start, end,
      start + marker.length, start + marker.length + selected.length);
  }
  fmtToolbar?.addEventListener("pointerdown", (e) => {
    // preventDefault: поле не теряет фокус и выделение между нажатиями.
    e.preventDefault();
    const btn = e.target.closest("[data-fmt]");
    const field = document.activeElement;
    // btn.hidden держит syncFmtButtons: не разрешённая полю кнопка мертва,
    // даже если тулбар остался висеть от предыдущего поля.
    if (btn && !btn.hidden && isFmtTarget(field)) {
      applyFmtMarker(field, btn.dataset.fmt);
      // Разметка вписывается в value напрямую, события ввода нет —
      // правку отмечаем сами, иначе тап мимо окна не спросит подтверждение.
      dialogDirty = true;
    }
  });
  dialog?.addEventListener("close", hideFmtToolbar);

  // Спойлер в карточках раскрывается тапом (как в Telegram).
  // Сортировка «Кино»: смена критерия или фильтра типа перерисовывает список.
  document.addEventListener("pointerdown", () => { if (vaultState.status === "unlocked") vaultTouch(); }, { passive: true });
  window.addEventListener("offline", () => {
    showToast("Интернет пропал. Действия пока не сохранятся — проверьте подключение.", { sticky: true });
  });
  window.addEventListener("online", () => {
    showToast("Интернет снова работает. Можно продолжать.");
  });
  document.addEventListener("visibilitychange", () => {
    if (vaultState.status !== "unlocked") return;
    if (document.visibilityState === "hidden") {
      clearTimeout(vaultState.bgTimer);
      vaultState.bgTimer = setTimeout(() => { vaultLock(); refreshVaultView(); }, 60000);
    } else { clearTimeout(vaultState.bgTimer); vaultTouch(); }
  });
  document.addEventListener("change", (e) => {
    const select = e.target.closest?.('[data-action="movie-sort-key"]');
    if (select) setMovieSortKey(select.value);
    const kindSelect = e.target.closest?.('[data-action="movie-filter-kind"]');
    if (kindSelect) setMovieKindFilter(kindSelect.value);
  });

  document.addEventListener("click", (e) => {
    const spoiler = e.target.closest?.("[data-spoiler]");
    if (!spoiler) return;
    spoiler.classList.toggle("is-revealed");
    // Останавливаем всплытие (обработчик зарегистрирован раньше делегата
    // [data-action]): спойлеры рендерятся внутри карточек-кнопок планов/дат/
    // дневника, и тап по спойлеру одновременно «нажимал» карточку —
    // раскрывал текст и перебрасывал на календарь/открывал диалог
    // (репорт 2026-11-10).
    e.stopImmediatePropagation();
  });

  // Обработчики кликов
  // ------------------------------------------------------------------
  bottomNav?.addEventListener("click", (e) => {
    const btn = e.target.closest(".nav-item[data-tab]");
    if (!btn) return;
    switchTab(btn.dataset.tab);
  });

  searchButton?.addEventListener("click", () => {
    if (searchState.open) { searchState.open = false; render(); } else { openSearch(); }
  });
  pairButton?.addEventListener("click", () => {
    if (currentTab === "pair") {
      // Повторный тап по пилюле пары не уводит со вкладки: из «Желаний» и
      // «Копилки» возвращает в «Профиль», в «Профиле» ничего не делает.
      if (pairView !== "profile") commitSwitch("pair", "profile", segSwitch);
      return;
    }
    switchTab("pair");
    // Партнёр мог присоединиться или выйти, пока вкладка была закрыта:
    // обновляем состояние, чтобы карточка приглашения появилась/исчезла
    // сразу, а не на следующем минутном тике.
    refreshState();
  });

  // Клавиатурная активация карточек role="button": нативный клик у div/article
  // не срабатывает, поэтому Enter/Space синтезируют click — он проходит через
  // тот же делегированный обработчик. Enter — по keydown, Space — по keyup
  // (keydown гасит прокрутку и автоповтор при удержании). Нативные контролы
  // (button, a, input…) пропускаем: у них своя активация, иначе был бы дабл.
  let spaceCard = null;
  const cardFromEvent = (e) => {
    const t = e.target;
    if (!t || typeof t.closest !== "function") return null;
    if (t.closest("button, a[href], input, select, textarea, summary, [contenteditable]")) return null;
    return t.closest('[role="button"][tabindex]:not([tabindex="-1"])');
  };
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeItemMenus();
    if (e.key !== "Enter" && e.key !== " " && e.key !== "Spacebar") return;
    const card = cardFromEvent(e);
    if (!card) return;
    e.preventDefault();
    // Enter удерживается с автоповтором — без проверки repeat один тап
    // превращается в серию кликов. Space автоповтор не шлёт (keydown гасим).
    if (e.key === "Enter") {
      if (!e.repeat) card.click();
    } else {
      spaceCard = card;
    }
  });
  document.addEventListener("keyup", (e) => {
    if (e.key !== " " && e.key !== "Spacebar") { spaceCard = null; return; }
    const card = spaceCard;
    spaceCard = null;
    if (card && e.target === card && document.activeElement === card) card.click();
  });

  // Свайп по экрану при открытом меню «⋮» закрывает его: тап снаружи закрывает
  // по click, но прокрутка списка click не порождает — меню оставалось висеть
  // открытым под палец. Свайп, начавшийся внутри самого меню, не закрывает:
  // меню может прокручиваться, если не поместилось (PD-MENU-001).
  let menuSwipeStart = null;
  document.addEventListener("touchstart", (e) => {
    if (!document.querySelector(".item-actions.is-open")) {
      menuSwipeStart = null;
      return;
    }
    const touch = e.touches[0];
    menuSwipeStart = touch ? { x: touch.clientX, y: touch.clientY, insideMenu: Boolean(e.target.closest?.(".item-menu")) } : null;
  }, { passive: true });
  document.addEventListener("touchmove", (e) => {
    if (!menuSwipeStart) return;
    const touch = e.touches[0];
    if (!touch) return;
    const dx = Math.abs(touch.clientX - menuSwipeStart.x);
    const dy = Math.abs(touch.clientY - menuSwipeStart.y);
    if (dx < 10 && dy < 10) return;
    if (!menuSwipeStart.insideMenu) closeItemMenus();
    menuSwipeStart = null;
  }, { passive: true });
  document.addEventListener("touchend", () => { menuSwipeStart = null; }, { passive: true });
  document.addEventListener("touchcancel", () => { menuSwipeStart = null; }, { passive: true });

  document.addEventListener("change", (e) => {
    const target = e.target;
    if (target instanceof HTMLInputElement && target.dataset.docAttach) { documentsUploadFile(target.dataset.docAttach, target.files?.[0]); return; }
    if (target instanceof HTMLSelectElement && target.id === "doc-type") { const current = documentsState.editing || {}; current.type_key = target.value; documentsState.editing = current; const title = document.getElementById("doc-title"); if (title) title.value = DOCUMENT_TYPES[target.value]?.title || "Документ"; refreshVaultView(); return; }
    if (!(target instanceof HTMLElement) || !target.closest(".search-panel")) return;
    if (target.id === "search-scope") searchState.scope = target.value;
    else if (target.id === "search-sort") searchState.sort = target.value;
    else if (target.id === "search-dir") searchState.dir = target.value;
    else if (target.id === "search-from") searchState.from = target.value;
    else if (target.id === "search-to") searchState.to = target.value;
    else if (target.id === "search-ext") searchState.exts = Array.from(target.selectedOptions || []).map((opt) => opt.value);
    else if (target.id === "search-attachments") searchState.hasAttachments = target.value;
    else if (target.dataset.searchTag) {
      const id = Number(target.dataset.searchTag);
      searchState.tags = target.checked ? [...new Set([...searchState.tags, id])] : searchState.tags.filter((value) => value !== id);
    } else if (target.dataset.searchKind) {
      const kind = target.dataset.searchKind;
      searchState.kinds = target.checked ? [...new Set([...searchState.kinds, kind])] : searchState.kinds.filter((value) => value !== kind);
    } else return;
    searchState.error = "";
    runSearch(false);
  });

  document.addEventListener("click", async (e) => {
    // Тап по фону открытого меню (не по пункту) — закрыть, не проваливаясь
    // в карточку: у карточки свой data-action, closest нашёл бы его.
    if (e.target.closest(".item-menu") && !e.target.closest(".item-menu-item")) {
      closeItemMenus();
      return;
    }
    const btn = e.target.closest("[data-action]");
    if (!btn) {
      closeItemMenus();
      return;
    }
    const action = btn.dataset.action;
    // Любое действие, кроме самого тоггла, закрывает открытые меню —
    // пункт меню и так свой data-action, меню к моменту dispatch уже скрыто.
    if (action !== "item-menu-toggle") closeItemMenus();
    // Карточка в окне состава ведёт себя как обычная карточка кино.
    // Закрываем состав перед открытием нового окна — вложенный showModal недопустим.
    if (dialog?.open && dialogContext?.groupParts && MOVIE_CARD_DIALOG_ACTIONS.has(action)) dialog.close();
    if (action.startsWith("vault-")) { await vaultHandleAction(action, btn); return; }
    if (action.startsWith("documents-")) { await documentsHandleAction(action, btn); return; }
    if (action === "search-toggle") { if (searchState.open) { searchState.open = false; render(); } else { openSearch(); } return; }
    if (action === "search-close") { searchState.open = false; render(); return; }
    if (action === "search-retry") { runSearch(false); return; }
    if (action === "search-more") { runSearch(true); return; }
    if (action === "open-photo-viewer") {
      const ids = String(btn.dataset.photoIds || "").split(",").map((value) => Number(value)).filter((id) => Number.isInteger(id) && id > 0);
      const index = Math.max(0, Number(btn.dataset.photoIndex) || 0);
      openPhotoViewer(ids, index);
      return;
    }

    try {
      if (["add-task", "add-goal", "add-date", "add-memory", "add-wish", "add-quote", "add-place", "add-trip", "add-movie", "add-saving", "add-birthday", "add-contact"].includes(action) && partnerMissing()) {
        showToast("Сначала добавьте партнёра");
        return;
      }
      if (PARTNER_LOCKED_ACTIONS.has(action) && partnerMissing()) {
        showToast("Партнёра нет в пространстве — изменения недоступны до его возвращения");
        return;
      }
      // Плавающая «×» идёт тем же путём, что тап по фону и «Назад»: чистое
      // окно закрывается сразу, с правками — через подтверждение (уточнение
      // владельца 2026-11-23). «Отмена» и другие кнопки отказа от действия
      // остаются прямым закрытием — это не случайное нажатие.
      if (action === "request-dialog-close") {
        requestDialogClose();
      } else if (action === "close-dialog") {
        dialog.close();
      } else if (action.startsWith("flo-")) {
        handleFloAction(action, btn);
      } else if (action.startsWith("health-")) {
        // Здоровье — личный журнал: работает и без пары, блокировок нет.
        handleHealthAction(action, btn);
      } else if (action === "add-contact") {
        openContactDialog(null);
      } else if (action === "contacts-view") {
        const view = ["partner", "private"].includes(btn.dataset.view) ? btn.dataset.view : "mine";
        if (view !== contactsView) {
          contactsView = view;
          contactsSearch = "";
          // Тап: капля едет на живом экземпляре, содержимое после бара
          // перерисовывается отдельно — бар не разрушается.
          const content = document.getElementById("contacts-content");
          if (content) {
            contactsSwitch?.setActive(view, true);
            content.innerHTML = renderContactsContent();
            document.querySelectorAll(".contacts-switch-btn[data-tab]").forEach((b) => {
              b.setAttribute("aria-selected", String(b.dataset.tab === view));
            });
          } else {
            render();
          }
        }
      } else if (["contacts-retry", "contact-open", "contacts-copy", "contacts-edit", "contacts-delete"].includes(action)) {
        await handleContactsAction(action, btn);
      } else if (action === "item-menu-toggle") {
        // «⋮» карточки: одно открытое меню за раз; повторный тап — закрыть.
        const wrap = btn.closest(".item-actions");
        const menu = wrap?.querySelector(".item-menu");
        const wasOpen = wrap?.classList.contains("is-open");
        // Закрываем все (включая этот): если тап был по открытому — на этом
        // всё, если по закрытому — открываем его заново ниже.
        closeItemMenus();
        if (wrap && menu && !wasOpen) {
          wrap.classList.add("is-open");
          menu.hidden = false;
          btn.setAttribute("aria-expanded", "true");
          placeItemMenu(wrap);
        }
      } else if (action === "seg-switch") {
        // Переключение вида внутри вкладки: меняем только тело, капля и сам
        // переключатель остаются живыми.
        const key = btn.dataset.switch || "";
        const value = btn.dataset.tab || "";
        if (key === "movies") {
          commitMoviesView(value, movieSwitch);
          return;
        }
        // Внутренние бары идут к своим экземплярам капли: setActive от
        // внешнего segSwitch двигал бы каплю вкладки, а не бара.
        if (key === "goals") {
          commitSwitch("goals", value, goalsSwitch);
          return;
        }
        if (key === "plans") {
          commitSwitch("plans", value, plansSwitch);
          return;
        }
        // Бар «Воспоминания / Заметки» — свой экземпляр капли, как у «Кино»/«Планов».
        if (key === "diary") {
          commitSwitch("diary", value, diarySwitch);
          return;
        }
        // Под-вкладки «Фло»: свой экземпляр капли, как у «Кино»/«Целей».
        if (key === "flo") {
          commitFloView(value);
          return;
        }
        // Бар копилки: свой экземпляр капли, как у «Кино»/«Целей».
        if (key === "savings") {
          commitSwitch("savings", value, savingsSwitch);
          return;
        }
        // Бар желаний «Загадано / Исполнено» — свой экземпляр капли.
        if (key === "wishesView") {
          commitSwitch("wishesView", value, wishesViewSwitch);
          return;
        }
        if (!["pair", "dates", "memories", "tasks", "places"].includes(key)) return;
        commitSwitch(key, value, segSwitch);
      } else if (action === "movie-sort-dir") {
        toggleMovieSortDir();
      } else if (action === "calendar-prev") {
        shiftCalendarMonth(-1);
      } else if (action === "calendar-next") {
        shiftCalendarMonth(1);
      } else if (action === "calendar-retry") {
        calendarArchiveFailed = false;
        await ensureCalendarArchive();
        render();
      } else if (action === "calendar-day") {
        selectCalendarDay(btn.dataset.day);
      } else if (action === "show-in-calendar") {
        // Переход к месяцу события из списка: выбираем день и открываем
        // вкладку календаря. Состояние задаём напрямую — промежуточный
        // render() текущей вкладки не нужен. Календарь живёт в виде
        // «Профиль» — вид переключателя возвращаем, иначе попали бы в
        // «Желания»/«Копилку» с последнего визита.
        const day = btn.dataset.day || "";
        if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
          const [year, month] = day.split("-").map(Number);
          calendarMonth = { year, month };
          calendarSelected = day;
        }
        pairView = "profile";
        switchTab("pair");
      } else if (action === "go-tab") {
        // data-view — сегмент внутри вкладки («Дни рождения» во вкладке
        // «Даты» и т.п.). Задаём до переключения: render() соберёт сегмент
        // уже активным, и капля переключателя встанет на него сама.
        if (btn.dataset.view) setSwitchValue(btn.dataset.tab, btn.dataset.view);
        switchTab(btn.dataset.tab || "home");
      } else if (action === "create-pair") {
        appState = await request("/api/pair/create", { method: "POST", body: {} });
        switchTab("home");
      } else if (action === "join-code") {
        // Двойной тап: второй запрос при уже успешном первом отвечал
        // 409 «Вы уже состоите в пространстве» поверх успеха (репорт 2026-11-10).
        if (joinSubmitting) return;
        joinSubmitting = true;
        try {
          const inputId = btn.dataset.input;
          const input = inputId ? document.getElementById(inputId) : null;
          const code = input?.value?.trim() || "";
          appState = await request("/api/pair/join", { method: "POST", body: { code } });
          if (input) input.value = "";
          switchTab("home");
        } finally {
          joinSubmitting = false;
        }
      } else if (action === "add-task") {
        openDialog({
          title: "Новый план",
          fields: `
            <label class="field"><span>Что запланируем?</span><input name="title" data-fmt="none" maxlength="180" required placeholder="Поехать за город на выходных"></label>
            <label class="field"><span>Дата (необязательно)</span><input type="date" name="day"></label>
            <label class="field"><span>Время (необязательно)</span><input type="time" name="time" data-requires-day lang="ru"></label>
            <label class="field"><span><input type="checkbox" name="monthly" data-requires-day data-excludes="yearly"> Повторять каждый месяц</span></label>
            <label class="field"><span><input type="checkbox" name="yearly" data-requires-day data-excludes="monthly"> Повторять каждый год</span></label>
            <label class="field"><span><input type="checkbox" name="is_private"> Личный — видите только вы</span></label>
            ${tagsFieldHtml()}
            ${pairTimeHintHtml()}
          `,
          onSubmit: (fd) => request("/api/tasks", { method: "POST", body: { title: fd.get("title"), day: fd.get("day"), time: fd.get("time"), monthly: fd.get("monthly") === "on", yearly: fd.get("yearly") === "on", is_private: fd.get("is_private") === "on", tags: parseTagsText(fd.get("tags")) } })
        });
      } else if (action === "add-goal") {
        // Цель: название + пункты выполнения. Строк одна, «Добавить пункт»
        // добавляет ещё, крестик справа удаляет (syncGoalStepButtons прячет
        // его у единственной строки).
        openDialog({
          title: "Новая цель",
          fields: `
            <label class="field"><span>Что за цель?</span><input name="title" data-fmt="none" maxlength="180" required placeholder="Обменять квартиру на дом у моря"></label>
            <div class="field"><span>Пункты выполнения</span>
              <div class="goal-steps" id="goal-steps">
                <div class="goal-step-row">
                  <input name="items" data-fmt="** _" maxlength="180" required placeholder="Первый шаг к цели">
                  <button class="icon-btn" type="button" data-action="remove-goal-step" aria-label="Удалить пункт" hidden>${DELETE_ICON}</button>
                </div>
              </div>
            </div>
            <button class="goal-add" type="button" data-action="add-goal-step" aria-label="Добавить пункт">+</button>
            <label class="field"><span><input type="checkbox" name="is_private"> Личная — видите только вы</span></label>
          `,
          onSubmit: (fd) => request("/api/goals", {
            method: "POST",
            body: {
              title: fd.get("title"),
              items: fd.getAll("items").map((value) => value.trim()).filter(Boolean),
              is_private: fd.get("is_private") === "on"
            }
          })
        });
      } else if (action === "edit-goal") {
        const goal = findItem("goals", btn.dataset.id);
        if (!goal) { showToast("Цель не найдена"); return; }
        const items = goal.items || [];
        const ownsPrivacy = Number(goal.created_by) === Number(appState.user.tg_id);
        openDialog({
          title: "Редактировать цель",
          fields: `
            <label class="field"><span>Что за цель?</span><input name="title" data-fmt="none" maxlength="180" required value="${esc(goal.title || "")}"></label>
            ${ownsPrivacy ? `<label class="field"><span><input type="checkbox" name="is_private" ${Number(goal.is_private) === 1 ? "checked" : ""}> Личная — видите только вы</span></label>` : ""}
            <div class="field"><span>Пункты выполнения</span>
              <div class="goal-steps" id="goal-steps">
                ${items.map((item) => `
                  <div class="goal-step-row">
                    <input name="items" data-item-id="${esc(item.id)}" data-fmt="** _" maxlength="180" required value="${esc(item.title || "")}">
                    <button class="icon-btn" type="button" data-action="remove-goal-step" aria-label="Удалить пункт" ${items.length <= 1 ? "hidden" : ""}>${DELETE_ICON}</button>
                  </div>
                `).join("")}
              </div>
            </div>
            <button class="goal-add" type="button" data-action="add-goal-step" aria-label="Добавить пункт">+</button>
            <label class="field"><span>Новый пункт (необязательно)</span><input name="new_item" data-fmt="** _" maxlength="180" placeholder="Ещё один шаг"></label>
          `,
          onSubmit: async (fd) => {
            const id = goal.id;
            const title = String(fd.get("title") || "").trim();
            // Удалённые строки больше не приходят в FormData — сначала удаляем
            // отсутствующие пункты (кроме последнего, guard и на сервере есть),
            // затем обновляем текст, затем добавляем новый.
            const keepIds = new Set([...dialogForm.querySelectorAll('input[name="items"]')].map((el) => Number(el.dataset.itemId)));
            for (const item of items) {
              if (!keepIds.has(Number(item.id))) {
                await request(`/api/goal_items/${item.id}`, { method: "DELETE", body: {} });
              }
            }
            let state = await request(`/api/goals/${id}`, {
              method: "PATCH",
              body: { title, ...(ownsPrivacy ? { is_private: fd.get("is_private") === "on" } : {}) }
            });
            const currentInputs = [...dialogForm.querySelectorAll('input[name="items"]')];
            for (let i = 0; i < currentInputs.length; i++) {
              const el = currentInputs[i];
              const original = items[i];
              const next = String(el.value || "").trim();
              if (original && Number(el.dataset.itemId) === Number(original.id) && next !== String(original.title || "").trim()) {
                state = await request(`/api/goal_items/${original.id}`, {
                  method: "PATCH", body: { title: next }
                });
              }
            }
            const newItem = String(fd.get("new_item") || "").trim();
            if (newItem) {
              state = await request(`/api/goals/${id}/items`, { method: "POST", body: { title: newItem } });
            }
            removeFromArchiveCache("goals", id);
            await revalidateArchiveCache();
            return state;
          }
        });
      } else if (action === "add-date") {
        openDialog({
          title: "Значимая дата",
          fields: `
            <label class="field"><span>Название</span><input name="title" data-fmt="none" maxlength="120" required placeholder="День нашего знакомства"></label>
            <label class="field"><span>Дата</span><input type="date" name="day" required></label>
            <label class="field"><span>Время (необязательно)</span><input type="time" name="time" lang="ru"></label>
            <label class="field"><span><input type="checkbox" name="monthly" data-excludes="recurs"> Повторять каждый месяц</span></label>
            <label class="field"><span><input type="checkbox" name="recurs" checked data-excludes="monthly"> Повторять каждый год</span></label>
            <label class="field"><span><input type="checkbox" name="show_years"> Отображать годы</span></label>
            <label class="field"><span><input type="checkbox" name="is_private"> Личная — видите только вы</span></label>
            ${tagsFieldHtml()}
            ${pairTimeHintHtml()}
          `,
          onSubmit: (fd) => request("/api/dates", { method: "POST", body: { title: fd.get("title"), day: fd.get("day"), time: fd.get("time"), monthly: fd.get("monthly") === "on", recurs: fd.get("recurs") === "on", show_years: fd.get("show_years") === "on", is_private: fd.get("is_private") === "on", tags: parseTagsText(fd.get("tags")) } })
        });
      } else if (action === "add-memory") {
        const photo = createPhotoContext({ entityType: "memory" });
        openDialog({
          photo,
          title: "Запись в дневник",
          fields: `<label class="field"><span>Заголовок (необязательно)</span><input name="title" data-fmt="none" maxlength="180" placeholder="Тёплый вечер у реки"></label>
           <label class="field"><span>Воспоминание</span><textarea name="body" rows="4" maxlength="2000" required placeholder="Сегодня был тёплый вечер…"></textarea></label>
           <label class="field"><span>Дата записи</span><input type="date" name="day" value="${esc(calendarKeyFromDate(new Date(), pairTimeZone()))}"></label>
           ${tagsFieldHtml()}
           ${pairTimeHintHtml()}
           <div class="photo-block" data-photo-block>${photoBlockInnerHtml(photo)}</div>
           ${attachmentBlockHtml()}`,
          onSubmit: async (fd) => {
            const ctx = dialogContext;
            const body = { title: fd.get("title"), body: fd.get("body"), day: fd.get("day"), tags: parseTagsText(fd.get("tags")) };
            let created;
            if (ctx?.photo?.createdEntityId) {
              const memoryId = Number(ctx.photo.createdEntityId);
              created = await request(`/api/memories/${memoryId}`, { method: "PATCH", body });
              created = { ...created, memory_id: memoryId };
            } else {
              created = await request("/api/memories", { method: "POST", body });
              if (ctx?.photo) ctx.photo.createdEntityId = Number(created.memory_id || 0);
            }
            try {
              const updated = await applyPhotoContextChanges(created.memory_id, ctx);
              await uploadPendingAttachments(created.memory_id, ctx);
              if (ctx?.photo) ctx.photo.uploadFailed = false;
              return updated || created;
            } catch (error) {
              markPhotoUploadFailed(ctx, error);
              throw error;
            }
          }
        });
        setupAttachmentForm(dialogContext);
      } else if (action === "add-note") {
        openDialog({
          title: "Новая заметка",
          fields: `
            <label class="field"><span>Название</span><input name="title" data-fmt="none" maxlength="180" required placeholder="Идеи для отпуска"></label>
            <label class="field"><span>Описание (необязательно)</span><textarea name="body" rows="4" maxlength="2000" placeholder="Что хочется сохранить только для себя"></textarea></label>
            <label class="field"><span>Комментарий (необязательно)</span><textarea name="comment" data-fmt="** _ __ ~~" rows="3" maxlength="500" placeholder="Дополнение к заметке"></textarea></label>
            <label class="field"><span>Ссылка (необязательно)</span><input name="url" type="url" placeholder="https://example.com"></label>
          `,
          onSubmit: async (fd) => {
            // Ответ /api/notes — список заметок, не /api/state: сохраняем в
            // notesState, appState не трогаем.
            notesState = await request("/api/notes", { method: "POST", body: { title: fd.get("title"), body: fd.get("body"), comment: fd.get("comment"), url: wishUrlFromInput(fd.get("url")) } });
            showToast("Заметка сохранена");
            return appState;
          }
        });
      } else if (action === "add-wish") {
        const photo = createPhotoContext({ entityType: "wish" });
        openDialog({
          photo,
          title: "Новое желание",
          fields: `<label class="field"><span>О чём мечтаете?</span><input name="body" data-fmt="none" maxlength="300" required placeholder="Плёночный фотоаппарат"></label>
           <label class="field"><span>Уточнение (необязательно)</span><textarea name="comment" data-fmt="** _ __ ~~" rows="3" maxlength="500" placeholder="Размер, цвет, где купить или чем можно заменить"></textarea></label>
           <label class="field"><span>Ссылка (необязательно)</span><input name="url" type="url" placeholder="https://example.com"></label>
           <label class="field"><span><input type="checkbox" name="is_private"> Личное — партнёр не увидит, пока вы не поделитесь</span></label>
           <div class="photo-block" data-photo-block>${photoBlockInnerHtml(photo)}</div>`,
          onSubmit: async (fd) => {
            const ctx = dialogContext;
            const body = { body: fd.get("body"), comment: fd.get("comment"), url: wishUrlFromInput(fd.get("url")), is_private: fd.get("is_private") === "on" };
            let created;
            if (ctx?.photo?.createdEntityId) {
              const wishId = Number(ctx.photo.createdEntityId);
              created = await request(`/api/wishes/${wishId}`, { method: "PATCH", body });
              created = { ...created, wish_id: wishId };
            } else {
              created = await request("/api/wishes", { method: "POST", body: { body: fd.get("body"), comment: fd.get("comment"), url: wishUrlFromInput(fd.get("url")), is_private: fd.get("is_private") === "on" } });
              if (ctx?.photo) ctx.photo.createdEntityId = Number(created.wish_id || 0);
            }
            try {
              const updated = await applyPhotoContextChanges(created.wish_id, ctx);
              if (ctx?.photo) ctx.photo.uploadFailed = false;
              return updated || created;
            } catch (error) {
              markPhotoUploadFailed(ctx, error);
              throw error;
            }
          }
        });
      } else if (action === "add-quote") {
        openDialog({
          title: "Новая цитата",
          fields: `
            <label class="field"><span>Цитата</span><textarea name="body" data-fmt="** _" rows="4" maxlength="600" required placeholder="Мы в ответе за тех, кого приручили"></textarea></label>
            <label class="field"><span>Кто сказал</span><select name="source">${quoteAuthorOptions("")}</select></label>
          `,
          onSubmit: (fd) => request("/api/quotes", { method: "POST", body: { body: fd.get("body"), source: fd.get("source") || null } })
        });
      } else if (action === "add-place") {
        openDialog({
          title: "Новое место",
          fields: `
            <label class="field"><span>Куда сходить?</span><input name="title" data-fmt="none" maxlength="120" required placeholder="Крыша с видом на город"></label>
            <label class="field"><span>Заметка (необязательно)</span><textarea name="note" data-fmt="** _ __" rows="3" maxlength="600" placeholder="Почему хочется именно сюда"></textarea></label>
            <label class="field"><span>Ссылка на карту (необязательно)</span><input name="url" type="url" placeholder="https://maps.example.com/..."></label>
          `,
          onSubmit: (fd) => request("/api/places", { method: "POST", body: { title: fd.get("title"), note: fd.get("note"), url: wishUrlFromInput(fd.get("url")) } })
        });
      } else if (action === "add-trip") {
        const tripSavings = availableTripSavings();
        openDialog({
          title: "Новая поездка",
          fields: `
            <label class="field"><span>Куда хотим съездить?</span><input name="title" data-fmt="none" maxlength="120" required placeholder="Байкал, Италия, Владивосток"></label>
            <label class="field"><span>Заметка (необязательно)</span><textarea name="note" data-fmt="** _ __" rows="3" maxlength="600" placeholder="Когда хочется поехать и что посмотреть"></textarea></label>
            ${tripSavingFormFields(tripSavings, null)}
          `,
          onSubmit: (fd) => {
            const body = { title: fd.get("title"), note: fd.get("note") };
            const choice = fd.get("saving_choice");
            if (choice === "new") {
              body.new_saving = {
                title: String(fd.get("new_saving_title") || fd.get("title") || "").slice(0, 120),
                target: Number(fd.get("new_saving_target"))
              };
            } else if (choice) {
              body.saving_id = Number(choice);
            }
            return request("/api/trips", { method: "POST", body });
          }
        });
      } else if (action === "add-movie") {
        openMovieSearchDialog();
      } else if (action === "add-saving") {
        openDialog({
          title: "Новая копилка",
          fields: `
            <label class="field"><span>Название</span><input name="title" data-fmt="none" maxlength="120" required placeholder="Поездка на море"></label>
            <label class="field"><span>Сколько нужно накопить</span><input name="target" type="number" inputmode="numeric" min="1" step="1" required placeholder="30000"></label>
            <label class="field"><span>Тип копилки</span><select name="kind">
              <option value="shared">Общая — пополняете вдвоём</option>
              <option value="personal">Личная — видите только вы</option>
            </select></label>
          `,
          onSubmit: (fd) => request("/api/savings", {
            method: "POST",
            body: { title: fd.get("title"), target: Number(fd.get("target")), kind: fd.get("kind") }
          })
        });
      } else if (action === "add-birthday") {
        openDialog({
          title: "День рождения",
          fields: `
            <label class="field"><span>Кто именинник?</span><input name="title" data-fmt="none" maxlength="120" required placeholder="Маша"></label>
            <label class="field"><span>Дата рождения</span><input type="date" name="day" required></label>
            <label class="field"><span><input type="checkbox" name="show_years" data-show-years-always="1"> Отображать годы</span></label>
            <label class="field"><span><input type="checkbox" name="is_private"> Личное — видите только вы</span></label>
            ${tagsFieldHtml()}
          `,
          onSubmit: (fd) => request("/api/dates", { method: "POST", body: { title: fd.get("title"), day: fd.get("day"), kind: "birthday", show_years: fd.get("show_years") === "on", is_private: fd.get("is_private") === "on", tags: parseTagsText(fd.get("tags")) } })
        });
      } else if (action === "daily-done") {
        // Подтверждение: ритуал дня разовый на сутки и необратим — случайный
        // тап по «Выполнено +10 XP» не должен списывать его и начислять XP.
        openDialog({
          title: "Ритуал дня",
          fields: `<p style="margin:2px 0 0;">Отметить ритуал дня выполненным и получить +10 XP? Отменить потом нельзя.</p>`,
          submitLabel: "Да, выполнено",
          cancelLabel: "Отмена",
          onSubmit: async () => {
            // Прежние XP нужны анимации: числа в «Вашей истории» обновляются
            // только после того, как исчез летящий «+10».
            const prevUserPoints = Number(appState?.user?.points || 0);
            const prevTogether = Number(appState?.pair?.together_pts || 0);
            const result = await request("/api/daily/done", { method: "POST", body: {} });
            const awarded = result.awarded !== false;
            // awarded — служебный флаг ответа, в state его нет: оставшийся ключ
            // ломал бы сравнение состояния и давал лишний ре-рендер.
            delete result.awarded;
            appState = result;
            if (awarded) haptic("medium");
            // Серия 7 и каждый следующий месяц — повод для чуть более тёплого
            // тоста: маленькая мотивация без конфетти.
            const streak = Number(appState.user?.streak || 0);
            const milestone = awarded && streak > 0 && (streak === 7 || streak % 30 === 0);
            showToast(!awarded
              ? "Ритуал уже отмечен сегодня"
              : milestone
                ? `Ритуал выполнен +10 XP · Серия: ${streak} дн.!`
                : "Ритуал выполнен +10 XP");
            render();
            if (awarded && currentTab === "home") {
              playXpGainAnimation({
                prevUser: prevUserPoints,
                prevTogether,
                newUser: Number(appState?.user?.points || 0),
                newTogether: Number(appState?.pair?.together_pts || 0)
              });
            }
            return appState;
          }
        });
      } else if (action === "done-item") {
        // Подтверждение в едином стиле: случайный тап по ✓ не завершает запись.
        const typeNames = { tasks: "план", wishes: "желание" };
        const name = typeNames[btn.dataset.type] || "запись";
        const isWish = btn.dataset.type === "wishes";
        const doneItem = findItem(btn.dataset.type, btn.dataset.id);
        openDialog({
          title: isWish ? "Исполнено?" : "Выполнено?",
          fields: `<p style="margin:2px 0 0;">Отметить ${name} как ${isWish ? "исполненное" : "выполненное"}? Запись переедет в завершённые.</p>`,
          submitLabel: isWish ? "Да, исполнено" : "Да, выполнено",
          onSubmit: async () => {
            appState = await request(`/api/${btn.dataset.type}/${btn.dataset.id}/done`, { method: "POST", body: {} });
            // Запись переехала между активным и завершённым набором. Без
            // инвалидации её «хвост» (>200 active / >10 recent) остался бы в
            // кэше архива и кратко показывал устаревшую карточку.
            removeFromArchiveCache(btn.dataset.type, btn.dataset.id);
            await revalidateArchiveCache();
            haptic();
            const doneLabel = doneItem?.title || doneItem?.body || "";
            showToast(doneLabel
              ? `${isWish ? "Исполнено" : "Выполнено"}: «${doneLabel}»`
              : (isWish ? "Желание исполнено" : "План выполнен"));
            return appState;
          }
        });
      } else if (action === "place-visited" || action === "place-unvisited") {
        const id = btn.dataset.id;
        const markVisited = action === "place-visited";
        const place = placeList().find((item) => Number(item.id) === Number(id));
        btn.disabled = true;
        try {
          appState = await request(`/api/places/${id}/${markVisited ? "visited" : "unvisited"}`, { method: "POST", body: {} });
          haptic();
          if (markVisited) {
            // Показ и подтверждение — разные действия: место уходит в
            // «Посещённые» и больше не участвует в рандоме.
            placePickId = null;
            showToast(place ? `Отмечено: «${place.title}»` : "Отмечено: мы были здесь");
          } else {
            showToast(place ? `«${place.title}» снова в списке` : "Место вернулось в список");
          }
          // Архивные строки (201+) не входят в /api/state — после смены
          // visited перекачиваем загруженные страницы, иначе карточка в
          // кэше осталась бы протухшей (тик не видит изменения state).
          revalidateArchiveCache();
          render();
        } finally {
          btn.disabled = false;
        }
      } else if (action === "trip-visited" || action === "trip-unvisited") {
        const id = btn.dataset.id;
        const markVisited = action === "trip-visited";
        const trip = tripList().find((item) => Number(item.id) === Number(id));
        btn.disabled = true;
        try {
          appState = await request(`/api/trips/${id}/${markVisited ? "visited" : "unvisited"}`, { method: "POST", body: {} });
          haptic();
          showToast(markVisited
            ? (trip ? `Съездили: «${trip.title}»` : "Отмечено: съездили")
            : (trip ? `«${trip.title}» снова в списке` : "Поездка вернулась в список"));
          revalidateArchiveCache();
          render();
        } finally {
          btn.disabled = false;
        }
      } else if (action === "goal-item-done" || action === "goal-item-reopen") {
        const id = btn.dataset.id;
        const markDone = action === "goal-item-done";
        const ownerGoal = [...(appState.goals || []), ...(appState.completedGoals || [])]
          .find((g) => (g.items || []).some((i) => Number(i.id) === Number(id)));
        btn.disabled = true;
        try {
          appState = await request(`/api/goal_items/${id}/${markDone ? "done" : "reopen"}`, { method: "POST", body: {} });
          if (ownerGoal) removeFromArchiveCache("goals", ownerGoal.id);
          haptic();
          // Отмеченный последним пункт закрывает цель — отдельный акцент.
          let toast = markDone ? "Пункт цели выполнен" : "Пункт возвращён в работу";
          if (markDone) {
            const goal = [...(appState.goals || []), ...(appState.completedGoals || [])]
              .find((g) => (g.items || []).some((i) => Number(i.id) === Number(id)));
            if (goal && goalCompleted(goal)) toast = `Цель «${goal.title}» выполнена!`;
          }
          showToast(toast);
          revalidateArchiveCache();
          render();
        } finally {
          btn.disabled = false;
        }
      } else if (action === "close-pick") {
        // «Закрыть» на карточке результата рандома: выбор сбрасывается у обоих
        // участников, hero-информер и кнопка «Рандом» остаются как были.
        placePickId = null;
        moviePickId = null;
        try {
          await savePairPick({ place: null, movie: null });
        } catch {
          // Сеть мигнула — локально выбор уже снят, рассинхрон добьёт тик.
        }
        render();
      } else if (action === "random-place") {
        if (!drawPlace()) {
          // Пустой список и «всё посещено» — разные ситуации: предлагать
          // «добавьте новое» при нуле мест бессмысленно.
          showToast(placeList().length
            ? "Все места уже посещены — добавьте новое"
            : "Сначала добавьте места");
          return;
        }
        try {
          // Выбор уходит на сервер до рендера: партнёр увидит ту же карточку.
          await savePairPick({ place: placePickId });
        } catch (error) {
          showToast(error?.message || "Не удалось сохранить выбор");
          placePickId = null;
          render();
          return;
        }
        // Первый успешный запуск гасит hero-информер на этом устройстве.
        markPlaceRandomUsed();
        render();
        // Карточка результата вставляется над кнопками — на телефоне она
        // может оказаться ниже сгиба, поэтому мягко доводим её в поле зрения.
        document.querySelector(".place-pick")?.scrollIntoView({
          behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
          block: "nearest"
        });
      } else if (action === "group-movie") {
        // «Объединить в группу» из меню карточки: режим выбора, этот фильм
        // уже отмечен. Отмена ничего не меняет в базе.
        const id = Number(btn.dataset.id);
        if (findMovieById(id)?.group_id) {
          showToast("Фильм уже состоит в группе");
          return;
        }
        movieGroupSelection = new Set([id]);
        render();
      } else if (action === "group-toggle-movie") {
        if (!movieGroupSelection) return;
        const id = Number(btn.dataset.id);
        // Части уже существующих групп не участвуют в создании новой.
        if (findMovieById(id)?.group_id) return;
        if (movieGroupSelection.has(id)) movieGroupSelection.delete(id);
        else movieGroupSelection.add(id);
        render();
      } else if (action === "group-cancel") {
        movieGroupSelection = null;
        render();
      } else if (action === "group-create") {
        openMovieGroupCreateDialog();
      } else if (action === "movie-group-open") {
        openMovieGroupParts(btn.dataset.id, btn.dataset.view || "open");
      } else if (action === "movie-group-retry") {
        // Повтор внутри уже открытого окна: перезапрашиваем состав с сервера
        // и заполняем то же окно, не открывая второй modal-диалог.
        const groupId = btn.dataset.id;
        const view = btn.dataset.view || "open";
        const context = dialogContext;
        movieGroupDetails.delete(groupId);
        loadMovieGroup(groupId, { force: true }).then(() => renderMovieGroupParts(groupId, view, context));
      } else if (action === "movie-group-menu" || action === "movie-group-manage") {
        openMovieGroupManager(btn.dataset.id);
      } else if (action === "movie-group-add-part") {
        // Из диалога управления — закрываем его, иначе два top-layer
        // диалога конфликтуют (новый showModal поверх старого недопустим).
        const groupId = btn.dataset.id;
        const fromManager = Boolean(movieGroupDraft && String(movieGroupDraft.groupId) === String(groupId));
        if (fromManager) {
          try {
            await saveMovieGroupDraft();
          } catch (error) {
            showDialogError(error);
            return;
          }
        }
        if (dialog?.open) dialog.close();
        openMovieSearchDialog("Добавить часть в группу", groupId, { returnToManager: fromManager });
      } else if (action === "mg-up" || action === "mg-down") {
        if (!movieGroupDraft) return;
        // Сохраняем текст полей до перерисовки списка — иначе правки
        // названия/типа пропадали вместе со старой разметкой.
        readMovieGroupDraftForm();
        const id = Number(btn.dataset.id);
        const index = movieGroupDraft.order.indexOf(id);
        const swap = action === "mg-up" ? index - 1 : index + 1;
        if (index < 0 || swap < 0 || swap >= movieGroupDraft.order.length) return;
        [movieGroupDraft.order[index], movieGroupDraft.order[swap]] = [movieGroupDraft.order[swap], movieGroupDraft.order[index]];
        dialogFields.innerHTML = movieGroupManagerFields();
      } else if (action === "mg-remove") {
        if (!movieGroupDraft) return;
        const groupId = movieGroupDraft.groupId;
        const movieId = Number(btn.dataset.id);
        const movie = findMovieById(movieId);
        // Несохранённый порядок/название ушли бы вместе с менеджером.
        try {
          await saveMovieGroupDraft();
        } catch (error) {
          showDialogError(error);
          return;
        }
        const groupStillExists = () => (appState?.movieGroups || []).some((g) => String(g.id) === String(groupId));
        openDialog({
          title: "Убрать из группы?",
          fields: `<p style="margin:2px 0 0;">«${esc(movie?.title || "Фильм")}» станет отдельной карточкой — сам фильм не удалится.</p>`,
          submitLabel: "Убрать",
          onSubmit: async () => {
            appState = await request(`/api/movie-groups/${encodeURIComponent(groupId)}/items/${movieId}`, { method: "DELETE" });
            movieGroupDetails.delete(groupId);
            if (!groupStillExists()) movieGroupDraft = null;
            return appState;
          },
          chain: () => {
            if (!groupStillExists()) {
              showToast("Группа расформирована — оба фильма остались в списке отдельно");
              render();
              return;
            }
            openMovieGroupManager(groupId, { notice: "Часть убрана из группы" });
          }
        });
      } else if (action === "movie-group-disband") {
        const groupId = btn.dataset.id;
        const group = movieGroupMap().get(groupId);
        openDialog({
          title: "Расформировать группу?",
          fields: `<p style="margin:2px 0 0;">Группа «${esc(group?.title || "")}" расформируется, но все фильмы и сериалы сохранятся отдельными карточками.</p>`,
          submitLabel: "Расформировать",
          onSubmit: async () => {
            appState = await request(`/api/movie-groups/${encodeURIComponent(groupId)}`, { method: "DELETE" });
            movieGroupDetails.delete(groupId);
            movieGroupDraft = null;
            showToast("Группа расформирована — фильмы остались в списке");
            return appState;
          }
        });
      } else if (action === "group-suggest-add") {
        if (!movieGroupSuggest) { dialog.close(); return; }
        const { groupId, movieId } = movieGroupSuggest;
        movieGroupSuggest = null;
        dialog.close();
        try {
          appState = await request(`/api/movie-groups/${encodeURIComponent(groupId)}/items`, {
            method: "POST",
            body: { movie_id: movieId }
          });
          showToast("Фильм добавлен в группу");
          render();
        } catch (error) {
          showToast(error?.message || "Не удалось добавить в группу — фильм остался отдельным");
          render();
        }
      } else if (action === "group-suggest-skip") {
        movieGroupSuggest = null;
        dialog.close();
      } else if (action === "movie-watched") {
        // Оценка обязательна: без неё сервер не переведёт карточку
        // в «Просмотренные», а RAofP не из чего считать.
        const movie = findMovieById(btn.dataset.id);
        if (!movie) return;
        openRatingDialog(movie, {
          path: `/api/movies/${movie.id}/watched`,
          hint: "Поставьте оценку от 1 до 10 — без неё карточка не попадёт в «Просмотренные».",
          toast: `Просмотрено: ${movie.title}`,
          clearPick: true
        });
      } else if (action === "movie-unwatched") {
        const id = btn.dataset.id;
        const movie = findMovieById(id);
        // PD-MOVIES-001: unwatched удаляет оценки ОБОИХ партнёров — это
        // необратимо, поэтому сначала явное подтверждение (как у delete).
        openDialog({
          title: "Вернуть в «В планах»?",
          fields: `<p style="margin:2px 0 0;">Оценки пары будут сброшены — RAofP придётся ставить заново. Фильм «${esc(movie?.title || "")}» вернётся в список.</p>`,
          submitLabel: "Вернуть и сбросить оценки",
          onSubmit: async () => {
            appState = await request(`/api/movies/${id}/unwatched`, { method: "POST", body: {} });
            if (movie?.group_id) movieGroupDetails.delete(movie.group_id);
            haptic();
            showToast(movie ? `«${movie.title}» снова в списке` : "Фильм вернулся в список");
            removeFromArchiveCache("movies", id);
            await revalidateArchiveCache();
            return appState;
          }
        });
      } else if (action === "movie-resume") {
        const movie = findMovieById(btn.dataset.id);
        if (movie) openMovieResumeDialog(movie);
      } else if (action === "movie-resume-clear") {
        const id = btn.dataset.id;
        const movie = findMovieById(id);
        btn.disabled = true;
        try {
          appState = await request(`/api/movies/${id}/resume`, { method: "POST", body: { position: null } });
          haptic();
          showToast("Отметка «Остановились» снята");
          revalidateArchiveCache();
          render();
        } finally {
          btn.disabled = false;
        }
      } else if (action === "rate-movie") {
        // Второй партнёр: кнопка «Оценить» в карточке «Просмотренные».
        const movie = findMovieById(btn.dataset.id);
        if (!movie) return;
        openRatingDialog(movie, {
          path: `/api/movies/${movie.id}/rate`,
          hint: "Оценка войдёт в RAofP — среднее по вашей паре.",
          toast: "Оценка сохранена"
        });
      } else if (action === "open-movie") {
        // Тап по карточке: описание и детали в окне. Кнопки внутри карточки
        // (просмотрено/ссылка/удалить/оценить) ловятся раньше — у них свой
        // data-action, closest находит кнопку, а не карточку.
        const movie = findMovieById(btn.dataset.id);
        if (movie) openMovieDetails(movie);
      } else if (action === "random-movie") {
        if (!drawMovie()) {
          showToast(movieList().length
            ? "Всё из списка уже просмотрено"
            : "Сначала добавьте фильм или сериал");
          return;
        }
        try {
          // Выбор уходит на сервер до рендера: партнёр увидит ту же карточку.
          await savePairPick({ movie: moviePickId });
        } catch (error) {
          showToast(error?.message || "Не удалось сохранить выбор");
          moviePickId = null;
          render();
          return;
        }
        // Первый успешный запуск гасит hero-информер на этом устройстве.
        markMovieRandomUsed();
        render();
        document.querySelector(".movie-pick")?.scrollIntoView({
          behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
          block: "nearest"
        });
      } else if (action === "deposit-saving") {
        const saving = savingsList().find((item) => Number(item.id) === Number(btn.dataset.id));
        if (!saving) return;
        openDialog({
          title: `Пополнить «${saving.title}»`,
          fields: `
            <label class="field"><span>Сумма пополнения</span><input name="amount" type="number" inputmode="numeric" min="1" step="1" required placeholder="5000"></label>
            <p class="settings-hint">Сейчас собрано ${esc(formatAmount(saving.collected))} из ${esc(formatAmount(saving.target))}.</p>
          `,
          submitLabel: "Пополнить",
          onSubmit: async (fd) => {
            const amount = Number(fd.get("amount"));
            try {
              const state = await request(`/api/savings/${saving.id}/deposit`, {
                method: "POST",
                body: { amount }
              });
              // Пополнение, закрывающее цель, — маленький праздник.
              const filled = Number(saving.collected) + amount >= Number(saving.target);
              haptic(filled ? "medium" : "light");
              // textContent — экранирование не нужно (и esc() показал бы
              // сущности буквально).
              showToast(filled
                ? `Копилка «${saving.title}» заполнена!`
                : `Пополнено на ${formatAmount(amount)}`);
              // collected считает сервер — архивную карточку (201+) освежаем
              // перекачкой загруженных страниц.
              revalidateArchiveCache();
              return state;
            } catch (error) {
              // BUG-2A-01: пока форма была открыта, копилку заполнил второй
              // участник. Обновляем данные — карточка уедет в «Накоплено» —
              // окно закроется (обёртка сабмита), покажем понятный тост.
              if (error?.code !== "SAVING_FULL") throw error;
              await revalidateArchiveCache();
              showToast(`Копилка «${saving.title}» уже заполнена — цель закрыта`);
              return appState;
            }
          }
        });
      } else if (action === "edit-saving") {
        const saving = savingsList().find((item) => Number(item.id) === Number(btn.dataset.id));
        if (!saving) return;
        openDialog({
          title: "Редактировать копилку",
          fields: `
            <label class="field"><span>Название</span><input name="title" data-fmt="none" maxlength="120" required value="${esc(saving.title)}"></label>
            <label class="field"><span>Сколько нужно накопить</span><input name="target" type="number" inputmode="numeric" min="1" step="1" required value="${esc(saving.target)}"></label>
            <label class="field"><span>Видимость</span><select name="kind"><option value="shared"${saving.kind === "shared" ? " selected" : ""}>Общая — видят оба</option><option value="personal"${saving.kind !== "shared" ? " selected" : ""}>Личная — только я</option></select></label>
            <p class="settings-hint">Сейчас собрано ${esc(formatAmount(saving.collected))}. Цель не может быть меньше собранной суммы.</p>
          `,
          onSubmit: async (fd) => {
            const target = Number(fd.get("target"));
            if (!Number.isFinite(target) || target < Number(saving.collected)) {
              showDialogError(new Error(`Цель не может быть меньше уже собранной суммы (${formatAmount(saving.collected)})`));
              return;
            }
            const body = { title: fd.get("title"), target, kind: fd.get("kind") };
            const state = await request(`/api/savings/${saving.id}`, {
              method: "PATCH",
              body
            });
            patchArchiveItem("savings", saving.id, body);
            return state;
          }
        });
      } else if (action === "open-saving") {
        const saving = savingsList().find((item) => Number(item.id) === Number(btn.dataset.id));
        if (!saving) return;
        openDialog({
          title: saving.title,
          submitLabel: null,
          readOnly: true,
          cancelLabel: "Закрыть",
          fields: `<div class="saving-history" aria-live="polite"><p class="movie-suggest-hint">Загружаем историю…</p></div>`,
          onSubmit: async () => appState
        });
        // Гонка (репорт 2026-11-10): окно закрывали и открывали другое —
        // история первой копилки вставлялась в диалог второй. Паттерн —
        // как openMovieDetails: захват dialogContext и сверка перед вставкой.
        const context = dialogContext;
        // PD-SAVINGS-001: история страницами; гонку экранит dialogContext.
        const loadPage = async (page, append) => {
          const data = await request(`/api/savings/${saving.id}/history?page=${page}`);
          if (dialogContext !== context || !dialog.open) return;
          const box = dialogFields.querySelector(".saving-history");
          if (!box) return;
          const rows = data.deposits || [];
          const html = rows.map((row) => `
                <div class="saving-history-row">
                  <span class="saving-history-name">${esc(row.display_name || "Партнёр")}</span>
                  <span class="saving-history-amount">+${esc(formatAmount(row.amount))}</span>
                  <span class="saving-history-date">${esc(formatTimestamp(row.created_at))}</span>
                </div>
              `).join("");
          const more = data.hasMore
            ? `<button class="secondary full card-action" type="button" data-action="saving-history-more" data-page="${Number(data.page) + 1}">Показать ещё</button>`
            : "";
          box.innerHTML = (append ? box.innerHTML.replace(/<button[^>]*data-action="saving-history-more"[\s\S]*?<\/button>/, "") + html : (html || `<p class="movie-suggest-hint">Пополнений пока не было — нажмите «Плюс» на карточке.</p>`)) + more;
        };
        try {
          await loadPage(0, false);
          // Кнопка догрузки внутри read-only диалога: общий делегат action
          // обрабатывает её, не закрывая окно.
          const historyHandler = (event) => {
            const btn = event.target.closest('[data-action="saving-history-more"]');
            if (!btn || dialogContext !== context) return;
            btn.disabled = true;
            loadPage(Number(btn.dataset.page), true).catch(handleRequestError).finally(() => {
              if (dialogContext === context && btn.isConnected) btn.disabled = false;
            });
          };
          dialogFields.addEventListener("click", historyHandler);
          const off = () => dialogFields.removeEventListener("click", historyHandler);
          dialog.addEventListener("close", off, { once: true });
        } catch (error) {
          if (dialogContext !== context || !dialog.open) return;
          handleRequestError(error);
          dialog.close();
        }
      } else if (action === "delete-item") {
        // Личные заметки удаляются своим маршрутом (POST /api/notes/delete):
        // ответ — список заметок, а не /api/state, поэтому общий путь ниже
        // для них не подходит.
        if (btn.dataset.type === "notes") {
          const note = (notesState?.notes || []).find(x => Number(x.id) === Number(btn.dataset.id));
          if (!note) {
            showToast("Заметка не найдена");
            return;
          }
          openDialog({
            title: "Удалить заметку?",
            fields: `<p style="margin:2px 0 0;">Это действие нельзя отменить.</p>`,
            submitLabel: "Удалить",
            onSubmit: async () => {
              notesState = await request("/api/notes/delete", { method: "POST", body: { id: Number(btn.dataset.id) } });
              showToast(note.title ? `Удалено: «${note.title}»` : "Заметка удалена");
              return appState;
            }
          });
          return;
        }
        const typeNames = { tasks: "план", dates: "дату", memories: "запись", wishes: "желание", quotes: "цитату", places: "место", trips: "поездку", goals: "цель", movies: "фильм", savings: "копилку" };
        const item = findItem(btn.dataset.type, btn.dataset.id);
        if (!item) {
          // Фантом из кэша архива (пустая карточка, которой нет на сервере):
          // убираем её локально и не дёргаем API, иначе прилетает 404
          // «Запись не найдена» и карточка остаётся на месте.
          dropMissingItem(btn.dataset.type, btn.dataset.id);
          showToast("Запись не найдена — карточка убрана из списка");
          render();
          return;
        }
        // У дня рождения своё название: «Удалить дату?» звучало бы странно.
        const name = btn.dataset.type === "dates" && item?.kind === "birthday"
          ? "день рождения"
          : (typeNames[btn.dataset.type] || "запись");
        // Родное confirm() заменено диалогом приложения — в едином стиле.
        openDialog({
          title: `Удалить ${name}?`,
          fields: `<p style="margin:2px 0 0;">Это действие нельзя отменить.</p>`,
          submitLabel: "Удалить",
          onSubmit: async () => {
            try {
              appState = await request(`/api/${btn.dataset.type}/${btn.dataset.id}`, { method: "DELETE" });
            } catch (error) {
              // Запись мог удалить партнёр или её уже не было в БД (фантом из
              // кэша). Чистим и кэш, и state, чтобы карточка не «залипла».
              if (error?.status === 404 || error?.code === "NOT_FOUND") {
                dropMissingItem(btn.dataset.type, btn.dataset.id);
                showToast("Запись уже удалена — список обновлён");
                render();
                return appState;
              }
              throw error;
            }
            if (btn.dataset.type === "movies" && item?.group_id) movieGroupDetails.delete(item.group_id);
            // Из appState удалённая запись уходит сразу, но в кэше архива она
            // осталась бы и продолжала отображаться (и повторное удаление дало бы 404).
            removeFromArchiveCache(btn.dataset.type, btn.dataset.id);
            showToast(item?.title ? `Удалено: «${item.title}»` : `Удалено: ${name}`);
            return appState;
          }
        });
      } else if (action === "open-memory") {
        // Чтение дневника на весь экран: карточка кликабельна и из списка,
        // и с главной. Кнопка сохранения скрыта — только «Закрыть».
        const item = findItem("memories", btn.dataset.id);
        if (!item) {
          showToast("Запись не найдена");
          return;
        }
        let manifest = { items: [], total: 0, next_cursor: null };
        try {
          manifest = await request(`/api/memories/${Number(item.id)}/attachments?limit=24`);
        } catch (error) {
          showToast(apiErrorMessage(error));
        }
        const galleryItems = [...(manifest.items || [])];
        const galleryPhotoIds = galleryItems.filter((entry) => attachmentDisplayKind(entry) === "photo").map((entry) => Number(entry.id));
        const byId = new Map(galleryItems.map((entry) => [`${entry.source || "photo"}:${entry.id}`, entry]));
        const hydrateGalleryPhotos = () => {
          dialogFields.querySelectorAll("[data-memory-photo]").forEach((container) => {
            const photoId = Number(container.dataset.memoryPhoto);
            if (container.dataset.hydrated === "1") return;
            container.dataset.hydrated = "1";
            hydratePhotoWhenVisible(container, () => hydrateMemoryPhoto(container, photoId, {
              gallery: true,
              render: (target, id, entry) => renderMemoryPhoto(target, id, entry, galleryPhotoIds)
            }));
          });
        };
        const bindAttachmentActions = () => {
          dialogFields.querySelectorAll("[data-attachment-open]").forEach((button) => {
            if (button.dataset.bound === "1") return;
            button.dataset.bound = "1";
            button.addEventListener("click", async () => {
              const row = button.closest("[data-attachment-row]");
              const entry = galleryItems.find((candidate) => Number(candidate.id) === Number(button.dataset.attachmentOpen) && candidate.source !== "photo");
              if (!entry) return;
              if (attachmentDisplayKind(entry) === "video") {
                const opened = await openAttachmentEntry(entry);
                if (opened?.url) {
                  row.innerHTML = `<video class="memory-video-player" controls playsinline preload="metadata" src="${opened.url}"></video>`;
                }
                return;
              }
              await openAttachmentEntry(entry);
            });
          });
          dialogFields.querySelectorAll("[data-attachment-download]").forEach((button) => {
            if (button.dataset.bound === "1") return;
            button.dataset.bound = "1";
            button.addEventListener("click", (event) => {
              event.stopPropagation();
              const entry = galleryItems.find((candidate) => Number(candidate.id) === Number(button.dataset.attachmentDownload) && candidate.source !== "photo");
              if (entry) downloadAttachmentEntry(entry);
            });
          });
        };
        openDialog({
          title: "Запись дневника",
          fields: `
            ${item.title ? `<h3 class="memory-view-title">${renderRichText(item.title)}</h3>` : ""}
            <div class="memory-view-body">${renderRichText(item.body || "")}</div>
            <div data-memory-gallery>${memoryGalleryHtml(galleryItems, manifest.total || galleryItems.length)}</div>
            <div class="item-meta" style="margin-top:12px;">
              <span>${esc(item.display_name || "Партнёр")}</span>
              <span>· ${esc(formatDay(item.day))}</span>
            </div>
          `,
          submitLabel: null,
          cancelLabel: "Закрыть",
          onSubmit: async () => appState
        });
        let nextCursor = manifest.next_cursor || null;
        const renderMore = () => {
          const host = dialogFields.querySelector("[data-memory-gallery-more]");
          if (!host) return;
          host.innerHTML = nextCursor ? `<button type="button" class="secondary full memory-gallery-more-btn" data-load-more-attachments>Показать ещё</button>` : "";
          host.querySelector("[data-load-more-attachments]")?.addEventListener("click", async () => {
            if (!nextCursor) return;
            const page = await request(`/api/memories/${Number(item.id)}/attachments?limit=24&cursor=${encodeURIComponent(nextCursor)}`);
            nextCursor = page.next_cursor || null;
            for (const entry of page.items || []) {
              galleryItems.push(entry);
              if (attachmentDisplayKind(entry) === "photo") galleryPhotoIds.push(Number(entry.id));
            }
            const galleryHost = dialogFields.querySelector("[data-memory-gallery]");
            if (galleryHost) galleryHost.innerHTML = memoryGalleryHtml(galleryItems, page.total || manifest.total);
            hydrateGalleryPhotos();
            bindAttachmentActions();
            renderMore();
          });
        };
        hydrateGalleryPhotos();
        bindAttachmentActions();
        renderMore();
      } else if (action === "open-note") {
        // Чтение личной заметки: тот же полноэкранный стиль, что у записи
        // дневника — без кнопки сохранения, закрытие плавающей «×».
        const item = (notesState?.notes || []).find(x => Number(x.id) === Number(btn.dataset.id));
        if (!item) {
          showToast("Заметка не найдена");
          return;
        }
        openDialog({
          title: "Заметка",
          fields: `
            <h3 class="memory-view-title">${renderRichText(item.title)}</h3>
            ${item.body ? `<div class="memory-view-body">${renderRichText(item.body)}</div>` : ""}
            ${item.comment ? `<div class="wish-comment" style="margin-top:12px;">${renderRichText(item.comment)}</div>` : ""}
            <div class="item-meta" style="margin-top:12px;">
              <span>· ${esc(formatTimestamp(item.updated_at || item.created_at))}</span>
            </div>
          `,
          submitLabel: null,
          cancelLabel: "Закрыть",
          onSubmit: async () => appState
        });
      } else if (action === "notes-retry") {
        notesState = null;
        render();
      } else if (action === "reopen-item") {
        const type = btn.dataset.type;
        const id = btn.dataset.id;
        const item = findItem(type, id);
        // Двойной тап до ответа получал 409 «уже в этом состоянии» — гасим кнопку.
        btn.disabled = true;
        try {
          appState = await request(`/api/${type}/${id}/reopen`, { method: "POST", body: {} });
          // Возвращённая запись должна сразу исчезнуть из завершённых архивов
          // и появиться в предстоящих, включая «хвосты» за пределами /api/state.
          removeFromArchiveCache(type, id);
          await revalidateArchiveCache();
        } finally {
          btn.disabled = false;
        }
        const backLabel = item?.title || item?.body || "";
        haptic();
        showToast(backLabel ? `Возвращено: «${backLabel}»` : "Запись возвращена");
        render();
      } else if (action === "edit-item") {
        const type = btn.dataset.type;
        const id = btn.dataset.id;
        const item = findItem(type, id);
        if (!item) {
          showToast("Запись не найдена");
          return;
        }
        if (type === "tasks") {
          // Чекбокс приватности — только автору плана (зеркально датам).
          const ownsPrivacy = Number(item.created_by) === Number(appState.user.tg_id);
          openDialog({
            title: "Редактировать план",
            fields: `
              <label class="field"><span>Что запланируем?</span><input name="title" data-fmt="none" maxlength="180" required value="${esc(item.title || "")}"></label>
              <label class="field"><span>Дата (необязательно)</span><input type="date" name="day" value="${esc(item.day || "")}"></label>
              <label class="field"><span>Время (необязательно)</span><input type="time" name="time" value="${esc(item.time || "")}" data-requires-day lang="ru"></label>
              <label class="field"><span><input type="checkbox" name="monthly" data-requires-day data-excludes="yearly" ${Number(item.monthly) === 1 ? "checked" : ""}> Повторять каждый месяц</span></label>
              <label class="field"><span><input type="checkbox" name="yearly" data-requires-day data-excludes="monthly" ${Number(item.monthly) !== 1 && item.yearly ? "checked" : ""}> Повторять каждый год</span></label>
              ${ownsPrivacy ? `<label class="field"><span><input type="checkbox" name="is_private" ${item.is_private ? "checked" : ""}> Личный — видите только вы</span></label>` : ""}
              ${tagsFieldHtml(item.tags || [])}
              ${pairTimeHintHtml()}
            `,
            onSubmit: async (fd) => {
              const body = { title: fd.get("title"), day: fd.get("day"), time: fd.get("time"), monthly: fd.get("monthly") === "on", yearly: fd.get("yearly") === "on", is_private: ownsPrivacy ? fd.get("is_private") === "on" : undefined, tags: parseTagsText(fd.get("tags")) };
              const state = await request(`/api/tasks/${id}`, { method: "PATCH", body });
              patchArchiveItem("tasks", id, body);
              return state;
            }
          });
        } else if (type === "dates") {
          // Чекбокс приватности видит только автор: партнёр чужую дату
          // «личной» сделать не может, сервер его флаг всё равно игнорирует.
          const ownsPrivacy = Number(item.created_by) === Number(appState.user.tg_id);
          // У дня рождения своя форма: ни времени, ни повторов — только имя,
          // дата и приватность.
          if (item.kind === "birthday") {
            openDialog({
              title: "Редактировать день рождения",
              fields: `
                <label class="field"><span>Кто именинник?</span><input name="title" data-fmt="none" maxlength="120" required value="${esc(item.title || "")}"></label>
                <label class="field"><span>Дата рождения</span><input type="date" name="day" required value="${esc(item.day || "")}"></label>
                <label class="field"><span><input type="checkbox" name="show_years" data-show-years-always="1" ${Number(item.show_years) === 1 ? "checked" : ""}> Отображать годы</span></label>
                ${ownsPrivacy ? `<label class="field"><span><input type="checkbox" name="is_private" ${item.is_private ? "checked" : ""}> Личное — видите только вы</span></label>` : ""}
                ${tagsFieldHtml(item.tags || [])}
              `,
              onSubmit: async (fd) => {
                const body = { title: fd.get("title"), day: fd.get("day"), show_years: fd.get("show_years") === "on", is_private: ownsPrivacy ? fd.get("is_private") === "on" : undefined, tags: parseTagsText(fd.get("tags")) };
                const state = await request(`/api/dates/${id}`, { method: "PATCH", body });
                // PD-DATES-001: смена day меняет позицию в sortDateRows —
                // точечный patch кэша оставил бы карточку на старом месте.
                removeFromArchiveCache("dates", id);
                await revalidateArchiveCache();
                return state;
              }
            });
            return;
          }
          openDialog({
            title: "Редактировать дату",
            fields: `
              <label class="field"><span>Название</span><input name="title" data-fmt="none" maxlength="120" required value="${esc(item.title || "")}"></label>
              <label class="field"><span>Дата</span><input type="date" name="day" required value="${esc(item.day || "")}"></label>
              <label class="field"><span>Время (необязательно)</span><input type="time" name="time" value="${esc(item.time || "")}" lang="ru"></label>
              <label class="field"><span><input type="checkbox" name="monthly" data-excludes="recurs" ${Number(item.monthly) === 1 ? "checked" : ""}> Повторять каждый месяц</span></label>
              ${Number(String(item.day || "").slice(8)) >= 29 ? `<p class="settings-hint">День ${esc(String(item.day).slice(8))} есть не в каждом месяце — такие месяцы пропускаются.</p>` : ""}
              <label class="field"><span><input type="checkbox" name="recurs" data-excludes="monthly" ${Number(item.monthly) === 1 ? "" : item.recurs ? "checked" : ""}> Повторять каждый год</span></label>
              <label class="field"><span><input type="checkbox" name="show_years" ${Number(item.show_years) === 1 ? "checked" : ""}> Отображать годы</span></label>
              ${ownsPrivacy ? `<label class="field"><span><input type="checkbox" name="is_private" ${item.is_private ? "checked" : ""}> Личная — видите только вы</span></label>` : ""}
              ${tagsFieldHtml(item.tags || [])}
              ${pairTimeHintHtml()}
            `,
            onSubmit: async (fd) => {
              const body = { title: fd.get("title"), day: fd.get("day"), time: fd.get("time"), monthly: fd.get("monthly") === "on", recurs: fd.get("recurs") === "on", show_years: fd.get("show_years") === "on", is_private: ownsPrivacy ? fd.get("is_private") === "on" : undefined, tags: parseTagsText(fd.get("tags")) };
              const state = await request(`/api/dates/${id}`, { method: "PATCH", body });
              // PD-DATES-001: day/time/recurs меняют sortDateRows — обновляем
              // архив целиком, а не точечный patch устаревшей позиции.
              removeFromArchiveCache("dates", id);
              await revalidateArchiveCache();
              return state;
            }
          });
        } else if (type === "memories") {
          const photo = createPhotoContext({ entityType: "memory", existing: memoryPhotoIds(item) });
          photo.createdEntityId = Number(id) || 0;
          let existingAttachments = [];
          try {
            const manifest = await request(`/api/memories/${Number(id)}/attachments?limit=200`);
            existingAttachments = (manifest.items || []).filter((entry) => attachmentDisplayKind(entry) !== "photo");
          } catch {}
          openDialog({
            title: "Редактировать запись",
            photo,
            fields: `<label class="field"><span>Заголовок (необязательно)</span><input name="title" data-fmt="none" maxlength="180" placeholder="Без заголовка" value="${esc(item.title || "")}"></label>
             <label class="field"><span>Воспоминание</span><textarea name="body" rows="4" maxlength="2000" required>${esc(item.body || "")}</textarea></label>
             <label class="field"><span>Дата записи</span><input type="date" name="day" value="${esc(item.day || "")}"></label>
             ${tagsFieldHtml(item.tags || [])}
             ${pairTimeHintHtml()}
             <div class="photo-block" data-photo-block>${photoBlockInnerHtml(photo)}</div>
             ${existingAttachments.length ? `<div class="memory-attachment-list" data-existing-attachments>${existingAttachments.map((entry) => `<div class="memory-attachment-row"><span class="memory-doc-open">${esc(entry.filename)}</span><button type="button" class="secondary" data-attachment-delete="${Number(entry.id)}">Удалить</button></div>`).join("")}</div>` : ""}
             ${attachmentBlockHtml()}`,
            onSubmit: async (fd) => {
              const ctx = dialogContext;
              const body = { body: fd.get("body"), title: fd.get("title"), day: fd.get("day"), tags: parseTagsText(fd.get("tags")) };
              let state = await request(`/api/memories/${id}`, { method: "PATCH", body });
              try {
                const updated = await applyPhotoContextChanges(id, ctx);
                await uploadPendingAttachments(id, ctx);
                if (updated) state = updated;
              } catch (error) {
                markPhotoUploadFailed(ctx, error);
                throw error;
              }
              // PD-MEMORIES-001: смена day меняет порядок ленты — архив
              // перезагружаем целиком, а не патчим кэш точечно.
              removeFromArchiveCache("memories", id);
              await revalidateArchiveCache();
              return state;
            }
          });
          setupAttachmentForm(dialogContext);
          dialogFields.querySelectorAll("[data-attachment-delete]").forEach((button) => {
            button.addEventListener("click", async () => {
              try {
                await request(`/api/attachments/${Number(button.dataset.attachmentDelete)}`, { method: "DELETE" });
                button.closest(".memory-attachment-row")?.remove();
              } catch (error) {
                showDialogError(error);
              }
            });
          });
        } else if (type === "notes") {
          openDialog({
            title: "Редактировать заметку",
            fields: `
              <label class="field"><span>Название</span><input name="title" data-fmt="none" maxlength="180" required value="${esc(item.title || "")}"></label>
              <label class="field"><span>Описание (необязательно)</span><textarea name="body" rows="4" maxlength="2000" placeholder="Что хочется сохранить только для себя">${esc(item.body || "")}</textarea></label>
              <label class="field"><span>Комментарий (необязательно)</span><textarea name="comment" data-fmt="** _ __ ~~" rows="3" maxlength="500">${esc(item.comment || "")}</textarea></label>
              <label class="field"><span>Ссылка (необязательно)</span><input name="url" type="url" value="${esc(item.url || "")}" placeholder="https://example.com"></label>
            `,
            onSubmit: async (fd) => {
              // POST с id — правка (контакты используют тот же паттерн);
              // ответ — обновлённый список заметок, appState не трогаем.
              notesState = await request("/api/notes", { method: "POST", body: { id: Number(id), title: fd.get("title"), body: fd.get("body"), comment: fd.get("comment"), url: wishUrlFromInput(fd.get("url")) } });
              showToast("Заметка сохранена");
              return appState;
            }
          });
        } else if (type === "wishes") {
          const photo = createPhotoContext({ entityType: "wish", existing: item.photo_id ? [item.photo_id] : [], isPrivate: Number(item.is_private) === 1 });
          photo.createdEntityId = Number(id) || 0;
          openDialog({
            photo,
            title: "Редактировать желание",
            fields: `<label class="field"><span>О чём мечтаете?</span><input name="body" data-fmt="none" maxlength="300" required value="${esc(item.body || "")}"></label>
           <label class="field"><span>Уточнение (необязательно)</span><textarea name="comment" data-fmt="** _ __ ~~" rows="3" maxlength="500" placeholder="Размер, цвет, где купить или чем можно заменить">${esc(item.comment || "")}</textarea></label>
           <label class="field"><span>Ссылка (необязательно)</span><input name="url" type="url" placeholder="https://example.com" value="${esc(item.url || "")}"></label>
           <label class="field"><span><input type="checkbox" name="is_private" ${Number(item.is_private) === 1 ? "checked" : ""}> Личное — партнёр не увидит, пока вы не поделитесь</span></label>
           <div class="photo-block" data-photo-block>${photoBlockInnerHtml(photo)}</div>`,
            onSubmit: async (fd) => {
              const ctx = dialogContext;
              const body = { body: fd.get("body") };
              if (fd.get("comment") !== undefined) body.comment = fd.get("comment");
              if (fd.get("url") !== undefined) body.url = fd.get("url");
              if (fd.get("is_private") !== undefined) body.is_private = fd.get("is_private") === "on";
              let state = await request(`/api/wishes/${id}`, { method: "PATCH", body });
              try {
                const updated = await applyPhotoContextChanges(id, ctx);
                if (updated) state = updated;
              } catch (error) {
                markPhotoUploadFailed(ctx, error);
                throw error;
              }
              removeFromArchiveCache("wishes", id);
              await revalidateArchiveCache();
              return state;
            }
          });
        } else if (type === "quotes") {
          openDialog({
            title: "Редактировать цитату",
            fields: `
              <label class="field"><span>Цитата</span><textarea name="body" data-fmt="** _" rows="4" maxlength="600" required>${esc(item.body || "")}</textarea></label>
              <label class="field"><span>Кто сказал</span><select name="source">${quoteAuthorOptions(item.source || "")}</select></label>
            `,
            onSubmit: async (fd) => {
              const body = { body: fd.get("body"), source: fd.get("source") || null };
              const state = await request(`/api/quotes/${id}`, { method: "PATCH", body });
              patchArchiveItem("quotes", id, body);
              return state;
            }
          });
        } else if (type === "places") {
          openDialog({
            title: "Редактировать место",
            fields: `
              <label class="field"><span>Куда сходить?</span><input name="title" data-fmt="none" maxlength="120" required value="${esc(item.title || "")}"></label>
              <label class="field"><span>Заметка (необязательно)</span><textarea name="note" data-fmt="** _ __" rows="3" maxlength="600">${esc(item.note || "")}</textarea></label>
              <label class="field"><span>Ссылка на карту (необязательно)</span><input name="url" type="url" value="${esc(item.url || "")}" placeholder="https://maps.example.com/..."></label>
            `,
            onSubmit: async (fd) => {
              const body = { title: fd.get("title"), note: fd.get("note"), url: fd.get("url") };
              const state = await request(`/api/places/${id}`, { method: "PATCH", body });
              patchArchiveItem("places", id, body);
              return state;
            }
          });
        } else if (type === "trips") {
          // BUG-2A-02: текущая копилка поездки обязана оставаться пунктом
          // выбора, даже если она больше недоступна для новых привязок
          // (заполнена) или не видна партнёру (стала личной). Иначе select
          // выбирал бы первым пунктом «Без копилки», и правка одной заметки
          // молча отправляла saving_id=null.
          const currentSavingId = Number(item.saving_id) || null;
          const tripChoices = availableTripSavings().slice();
          if (currentSavingId && !tripChoices.some((saving) => Number(saving.id) === currentSavingId)) {
            const currentSaving = savingsList().find((saving) => Number(saving.id) === currentSavingId);
            tripChoices.unshift(currentSaving
              ? { ...currentSaving, tripCurrent: true }
              : { id: currentSavingId, tripCurrentHidden: true });
          }
          openDialog({
            title: "Редактировать поездку",
            fields: `
              <label class="field"><span>Куда хотим съездить?</span><input name="title" data-fmt="none" maxlength="120" required value="${esc(item.title || "")}"></label>
              <label class="field"><span>Заметка (необязательно)</span><textarea name="note" data-fmt="** _ __" rows="3" maxlength="600">${esc(item.note || "")}</textarea></label>
              ${tripSavingFormFields(tripChoices, item.saving_id || null).replace('<option value="new">Создать новую копилку</option>', "")}
            `,
            onSubmit: async (fd) => {
              const body = { title: fd.get("title"), note: fd.get("note"), saving_id: fd.get("saving_choice") ? Number(fd.get("saving_choice")) : null };
              const state = await request(`/api/trips/${id}`, { method: "PATCH", body });
              patchArchiveItem("trips", id, body);
              return state;
            }
          });
        }
      } else if (action === "open-url") {
        openExternal(btn.dataset.url);
      } else if (action === "open-history") {
        // Окно «Ваша история»: тап по карточке героя. Рекорд серии (best_streak)
        // хранится у каждого партнёра свой; огонёк остаётся только на главной
        // карточке — внутри окна строку показываем без иконки.
        openDialog({
          title: "Ваша история",
          submitLabel: null,
          readOnly: true,
          cancelLabel: "Закрыть",
          fields: `
            <div class="saving-history">
              <div class="saving-history-row"><span class="saving-history-name">Начало истории</span><span>${esc(formatDay(appState?.pair?.started_at || ""))}</span></div>
              <div class="saving-history-row"><span class="saving-history-name">Рекорд серии</span><span>${Number(appState?.user?.best_streak || 0)} дн.</span></div>
              ${historyStatsRows()}
            </div>`
        });
      } else if (action === "copy-code") {
        const code = btn.dataset.code || "";
        if (navigator.clipboard?.writeText) {
          try {
            await navigator.clipboard.writeText(code);
            showToast("Код скопирован");
          } catch (error) {
            showToast(`Код: ${code}`);
          }
        } else {
          showToast(`Код: ${code}`);
        }
      } else if (action === "copy-link") {
        const code = btn.dataset.code || "";
        const link = `https://t.me/${appState?.pair?.bot_username || "duoplanbot"}?start=${encodeURIComponent(code)}`;
        if (navigator.clipboard?.writeText) {
          try {
            await navigator.clipboard.writeText(link);
            showToast("Ссылка скопирована");
          } catch (error) {
            showToast(link);
          }
        } else {
          showToast(link);
        }
      } else if (action === "copy-quote") {
        // PD-QUOTES-001: копирование — чтение, доступно даже без партнёра.
        const quote = findItem("quotes", btn.dataset.id);
        if (!quote) return;
        const text = String(quote.body || "") + (quote.source ? `\n— ${quote.source}` : "");
        let copied = false;
        if (navigator.clipboard?.writeText) {
          try { await navigator.clipboard.writeText(text); copied = true; } catch (error) { copied = false; }
        }
        if (!copied) {
          const area = document.createElement("textarea");
          area.value = text;
          area.setAttribute("readonly", "");
          area.style.position = "fixed";
          area.style.opacity = "0";
          document.body.appendChild(area);
          area.select();
          try { copied = document.execCommand("copy"); } catch (error) { copied = false; }
          finally { area.remove(); }
        }
        showToast(copied ? "Цитата скопирована" : "Не удалось скопировать");
      } else if (action === "share-private-wish") {
        const wish = findItem("wishes", btn.dataset.id);
        if (!wish) return;
        const label = wish.title || wish.body || "";
        openDialog({
          title: "Поделиться желанием?",
          fields: `<p style="margin:2px 0 0;">«${esc(label)}» станет общим — партнёр увидит его в своём списке. Вернуть в личные можно будет в настройках записи.</p>`,
          submitLabel: "Поделиться",
          onSubmit: async () => {
            appState = await request(`/api/wishes/${wish.id}/share`, { method: "POST", body: {} });
            removeFromArchiveCache("wishes", wish.id);
            await revalidateArchiveCache();
            showToast("Желание теперь общее");
            return appState;
          }
        });
      } else if (action === "share-wish") {
        // Копирование в буфер: чтение, доступно обоим партнёрам даже без
        // второго в пространстве (в PARTNER_LOCKED_ACTIONS не входит).
        const wish = findItem("wishes", btn.dataset.id);
        if (!wish) return;
        const text = wishSharePart(wish, btn.dataset.part || "all");
        if (!text) {
          showToast("Нечего копировать");
          return;
        }
        let copied = false;
        if (navigator.clipboard?.writeText) {
          try {
            await navigator.clipboard.writeText(text);
            copied = true;
          } catch (error) {
            copied = false;
          }
        }
        if (!copied) {
          // Фолбэк для WebView без async clipboard: скрытая textarea +
          // устаревший execCommand — его поддерживают даже старые движки.
          const area = document.createElement("textarea");
          area.value = text;
          area.setAttribute("readonly", "");
          area.style.position = "fixed";
          area.style.opacity = "0";
          document.body.appendChild(area);
          area.select();
          try {
            copied = document.execCommand("copy");
          } catch (error) {
            copied = false;
          } finally {
            area.remove();
          }
        }
        showToast(copied ? "Скопировано" : "Не удалось скопировать");
      } else if (action === "copy-note-link") {
        // Копирование ссылки заметки — тот же механизм, что share-wish.
        const url = String(btn.dataset.url || "");
        if (!url) return;
        let copied = false;
        if (navigator.clipboard?.writeText) {
          try {
            await navigator.clipboard.writeText(url);
            copied = true;
          } catch (error) {
            copied = false;
          }
        }
        if (!copied) {
          const area = document.createElement("textarea");
          area.value = url;
          area.setAttribute("readonly", "");
          area.style.position = "fixed";
          area.style.opacity = "0";
          document.body.appendChild(area);
          area.select();
          try {
            copied = document.execCommand("copy");
          } catch (error) {
            copied = false;
          } finally {
            area.remove();
          }
        }
        showToast(copied ? "Скопировано" : "Не удалось скопировать");
      } else if (action === "leave-pair") {
        confirmLeaveSpace();
      } else if (action === "wish-view") {
        const view = ["partner", "private"].includes(btn.dataset.view) ? btn.dataset.view : "mine";
        if (view === wishView) return;
        wishView = view;
        // Тап по переключателю: точечная перерисовка списков + анимация капли
        // на живом экземпляре — полное перерисование вкладки рвал бы движение.
        const lists = document.getElementById("wish-lists");
        if (lists && wishSwitch) {
          wishSwitch.setActive(view, true);
          lists.innerHTML = renderWishLists();
          document.querySelectorAll(".wish-switch-btn[data-tab]").forEach((b) => {
            b.setAttribute("aria-selected", String(b.dataset.tab === view));
          });
        } else {
          render();
        }
      } else if (action === "load-archive") {
        await loadArchivePage(btn.dataset.type, btn);
      } else if (action === "set-accent") {
        appState = await request("/api/settings", { method: "POST", body: { accent_color: btn.dataset.accent || null } });
        showToast("Цвет сохранён");
        render();
      } else if (action === "save-settings") {
        const timeOf = (id) => {
          const value = document.getElementById(id)?.value || "";
          return /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : null;
        };
        // PD-PROFILE-001: пустое/битое время не обнуляет сохранённое значение —
        // просто не включаем поле в PATCH.
        const keepTime = (id, previous) => {
          const value = timeOf(id);
          return value === null && previous ? undefined : value;
        };
        const cycleBox = document.getElementById("cycle-calendar");
        const body = {
          digest_enabled: document.getElementById("digest-enabled")?.checked ?? true,
          dates_digest_enabled: document.getElementById("dates-digest-enabled")?.checked ?? true,
          weekly_digest_enabled: document.getElementById("weekly-digest-enabled")?.checked ?? false,
          weekly_digest_day: document.getElementById("weekly-digest-day")?.value === "mon" ? "mon" : "sun",
          show_avatar: document.getElementById("show-avatar")?.checked ?? true,
          display_name: document.getElementById("display-name-input")?.value?.trim() || null,
          partner_name: document.getElementById("partner-name-input")?.value?.trim() || null
        };
        for (const [key, value] of Object.entries({
          digest_time: keepTime("digest-time", appState.user?.digest_time),
          dates_digest_time: keepTime("dates-digest-time", appState.user?.dates_digest_time),
          weekly_digest_time: keepTime("weekly-digest-time", appState.user?.weekly_digest_time)
        })) if (value !== undefined) body[key] = value;
        // Недоступный чекбокс не должен тихо перезаписывать серверное значение.
        if (cycleBox && !cycleBox.disabled) body.show_cycle_calendar = cycleBox.checked;
        appState = await request("/api/settings", { method: "POST", body });
        showToast("Настройки сохранены");
        // Переключатель «Отображение аватара» мог включить фото: прогреваем
        // его до перерисовки, чтобы аватар появился сразу, а не поверх буквы.
        await preloadPairAvatars();
        render();
      } else if (action === "set-theme") {
        const value = btn.dataset.theme === "dark" || btn.dataset.theme === "light" ? btn.dataset.theme : "system";
        try { localStorage.setItem(THEME_KEY, value); } catch {}
        applyTheme();
        render();
      } else if (action === "save-pin") {
        const pinInput = document.getElementById("pin-input");
        // Последняя цифра тоже маскируется точкой сразу, до результата.
        if (pinInput) renderPinCells(pinInput, true);
        const value = pinInput?.value?.trim() || "";
        if (!/^\d{4}$/.test(value)) {
          showToast("Пароль — ровно 4 цифры");
          return;
        }
        try { localStorage.setItem(PIN_KEY, value); } catch {}
        appUnlocked = true; // только что заданный пароль не запирает текущую сессию
        showToast("Пароль установлен");
        render();
      } else if (action === "clear-pin") {
        // Удаление подтверждается текущим паролем: снимает защиту кто угодно
        // иначе нельзя отличить владельца от чужих рук на разблокированном
        // экране. Новый пароль после удаления задаётся как обычно — «Задать».
        openDialog({
          title: "Удалить пароль на вход?",
          submitLabel: "Удалить",
          fields: `
            <p class="settings-hint">Введите текущий пароль на вход, чтобы подтвердить удаление. После удаления можно задать новый пароль кнопкой «Задать»</p>
            ${pinField("clear-pin-confirm")}
          `,
          onSubmit: () => {
            const input = document.getElementById("clear-pin-confirm");
            if (input) renderPinCells(input, true);
            const value = input?.value?.trim() || "";
            if (value !== storedPin()) throw new Error("Неверный пароль");
            try { localStorage.removeItem(PIN_KEY); } catch {}
            appUnlocked = false;
            showToast("Пароль убран");
            return appState;
          }
        });
      } else if (action === "save-notes-pin") {
        const pinInput = document.getElementById("notes-pin-input");
        if (pinInput) renderPinCells(pinInput, true);
        const value = pinInput?.value?.trim() || "";
        if (!/^\d{4}$/.test(value)) {
          showToast("Пароль — ровно 4 цифры");
          return;
        }
        try { localStorage.setItem(NOTES_PIN_KEY, value); } catch {}
        // Только что заданный пароль не запирает заметки в текущей сессии —
        // как пароль на вход.
        notesUnlocked = true;
        showToast("Пароль заметок установлен");
        render();
      } else if (action === "clear-notes-pin") {
        // Удаление пароля заметок тоже подтверждается текущим кодом; после
        // удаления замок снимается сразу, новый пароль — кнопкой «Задать».
        openDialog({
          title: "Удалить пароль заметок?",
          submitLabel: "Удалить",
          fields: `
            <p class="settings-hint">Введите текущий пароль заметок, чтобы подтвердить удаление. После удаления можно задать новый пароль кнопкой «Задать»</p>
            ${pinField("clear-notes-pin-confirm")}
          `,
          onSubmit: () => {
            const input = document.getElementById("clear-notes-pin-confirm");
            if (input) renderPinCells(input, true);
            const value = input?.value?.trim() || "";
            if (value !== storedNotesPin()) throw new Error("Неверный пароль");
            try { localStorage.removeItem(NOTES_PIN_KEY); } catch {}
            notesUnlocked = false;
            showToast("Пароль заметок убран");
            return appState;
          }
        });
      } else if (action === "export-data") {
        // Диалог выбора разделов: для каждой коллекции — свой состав выгрузки.
        openDialog({
          title: "Что выгрузить?",
          fields: `
            <label class="field"><span>Планы (незавершённые)</span><select name="plans">
              <option value="">Не выгружать</option>
              <option value="all" selected>Все</option>
              <option value="private">Только личные</option>
            </select></label>
            <label class="field"><span>Кино</span><select name="movies">
              <option value="" selected>Не выгружать</option>
              <option value="open">Не просмотренные</option>
            </select></label>
            <label class="field"><span>Группы кино (стопки)</span><select name="movie_groups">
              <option value="" selected>Не выгружать</option>
              <option value="all">Все группы с составом</option>
            </select></label>
            <p class="settings-hint">Группы переносятся отдельным разделом: стопка восстанавливается с названием, типом и порядком частей. Без него фильмы придут отдельными карточками</p>
            <label class="field"><span>Значимые даты</span><select name="dates">
              <option value="">Не выгружать</option>
              <option value="all" selected>Все</option>
              <option value="private">Только личные</option>
            </select></label>
            <label class="field"><span>Дни рождения</span><select name="birthdays">
              <option value="">Не выгружать</option>
              <option value="all" selected>Все</option>
              <option value="private">Только личные</option>
            </select></label>
            <label class="field"><span>Места</span><select name="places">
              <option value="" selected>Не выгружать</option>
              <option value="all">Все</option>
              <option value="mine">Только добавленные мной</option>
            </select></label>
            <label class="field"><span>Поездки</span><select name="trips">
              <option value="" selected>Не выгружать</option>
              <option value="all">Все</option>
              <option value="mine">Только добавленные мной</option>
            </select></label>
            <p class="settings-hint">Привязка поездки к копилке восстанавливается, только если вместе с поездками выбран раздел «Копилки» и в нём есть нужная копилка. Иначе поездки придут без связи</p>
            <label class="field"><span>Копилки и история взносов</span><select name="savings">
              <option value="" selected>Не выгружать</option>
              <option value="all">Общие и мои</option>
              <option value="mine">Только мои</option>
            </select></label>
            <label class="field"><span>Записи дневника</span><select name="memories">
              <option value="" selected>Не выгружать</option>
              <option value="all">Все записи</option>
              <option value="mine">Только мои</option>
            </select></label>
            <label class="field"><span>Цитаты</span><select name="quotes">
              <option value="" selected>Не выгружать</option>
              <option value="all">Все</option>
              <option value="mine">Только мои</option>
            </select></label>
            <label class="field"><span>Желания (не подаренные)</span><select name="wishes">
              <option value="" selected>Не выгружать</option>
              <option value="all">Все</option>
              <option value="mine">Только мои</option>
            </select></label>
            <label class="field"><span>Контакты</span><select name="contacts">
              <option value="" selected>Не выгружать</option>
              <option value="all">Все</option>
              <option value="mine">Только мои</option>
            </select></label>
            <label class="field"><span>Здоровье (препараты и напоминания)</span><select name="health">
              <option value="" selected>Не выгружать</option>
              <option value="all">Мои препараты</option>
            </select></label>
            ${appState?.user?.gender === "female" ? `<label class="field"><span>Фло (месячные и дневник)</span><select name="cycle">
              <option value="" selected>Не выгружать</option>
              <option value="all">Всё</option>
            </select></label>` : ""}
          `,
          onSubmit: async (fd) => {
            const sections = {};
            for (const key of ["plans", "movies", "movie_groups", "dates", "birthdays", "places", "trips", "savings", "memories", "quotes", "wishes", "contacts", "health", "cycle"]) {
              const value = fd.get(key);
              if (value) sections[key] = value;
            }
            // Ответ экспорта — счётчики, а не состояние приложения:
            // appState не перезаписываем. warnings — связи, которые не
            // попадут в файл (поездки без копилки).
            const result = await request("/api/data/export", { method: "POST", body: { sections } });
            const total = Object.values(result?.counts || {}).reduce((sum, n) => sum + Number(n || 0), 0);
            const unlinked = Number((result?.warnings || []).find((w) => w.code === "TRIPS_SAVINGS_UNLINKED")?.count || 0);
            showToast(unlinked
              ? `Файл выслан: ${total} записей. Поездок без привязки к копилке: ${unlinked} — выберите раздел «Копилки»`
              : `Файл «Экспорт» выслан от бота: ${total} записей`);
            return appState;
          }
        });
      } else if (action === "import-data") {
        // Файл выбирается в системном пикере: JSON-конверт экспорта приходит
        // от бота («Экспорт.json»), пользователь сохраняет его на устройство.
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".json,application/json";
        input.style.display = "none";
        document.body.appendChild(input);
        input.addEventListener("change", () => {
          const file = input.files?.[0];
          input.remove();
          if (!file) return;
          file.text()
            .then((text) => openImportDialog(text))
            .catch(() => showToast("Не удалось прочитать файл"));
        });
        input.click();
      } else if (action === "save-pair-timezone") {
        const value = document.getElementById("pair-timezone")?.value || "";
        if (!value) {
          showToast("Выберите пояс из списка");
          return;
        }
        appState = await request("/api/pair/timezone", { method: "POST", body: { timezone: value } });
        showToast("Часовой пояс сохранён");
        render();
      } else if (action === "set-gender") {
        // Подтверждение выбора: случайный тап не фиксирует пол навсегда.
        const gender = btn.dataset.gender === "female" ? "female" : "male";
        const label = gender === "female" ? "Женщина" : "Мужчина";
        openDialog({
          title: "Ваш пол",
          fields: `<p style="margin:2px 0 0;">Выбрано: <b>${label}</b>. Пол нужен для обращений в интерфейсе и подтверждениях.</p>`,
          submitLabel: "Подтвердить",
          onSubmit: async () => {
            appState = await request("/api/gender", { method: "POST", body: { gender } });
            return appState;
          }
        });
      }
    } catch (error) {
      handleRequestError(error);
    }
  });

  function deepEqual(a, b) {
    if (a === b) return true;
    if (a == null || b == null) return a === b;
    if (typeof a !== typeof b) return false;
    if (typeof a !== "object") return false;
    const aIsArr = Array.isArray(a), bIsArr = Array.isArray(b);
    if (aIsArr !== bIsArr) return false;
    if (aIsArr) {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
      return true;
    }
    const aKeys = Object.keys(a);
    if (aKeys.length !== Object.keys(b).length) return false;
    for (let i = 0; i < aKeys.length; i++) {
      const k = aKeys[i];
      if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEqual(a[k], b[k])) return false;
    }
    return true;
  }

  // Фокус ушёл из поля недавно: между blur и кликом по «Сохранить» тик с
  // render() успевал перерисовать настройки старыми значениями, и клик
  // сохранял их вместо правок (репорт 2026-11-10). Grace 1.5с закрывает окно.
  let lastInputBlur = 0;
  document.addEventListener("focusout", (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) lastInputBlur = Date.now();
  });
  function isTypingNow() {
    return document.activeElement instanceof HTMLInputElement
      || document.activeElement instanceof HTMLTextAreaElement
      || Date.now() - lastInputBlur < 1500;
  }

  let refreshInProgress = false;
  async function refreshState() {
    if (sessionExpired || refreshInProgress) return;
    if (dialog?.open) return;
    // За PIN-замком сеть не нужна (initApp выходит рано): тик с render()
    // перерисовывал экран блокировки и стирал недобранный PIN (репорт 2026-11-10).
    if (!appUnlocked && storedPin()) return;
    // Пользователь печатает (код приглашения в онбординге) — тик пропускаем
    // целиком, данные придут снова на следующем тике после ухода фокуса.
    if (isTypingNow()) return;
    // Жест по капле в разгаре: перерисовка пересоздала бы переключатель и
    // оборвала движение. Пропускаем тик — данные придут на следующем.
    // Внутренние бары (цели, кино, планы) тоже тащат свою каплю.
    if (liquidNav?.getState?.().dragging || segSwitch?.getState?.().dragging || wishSwitch?.getState?.().dragging
      || goalsSwitch?.getState?.().dragging || movieSwitch?.getState?.().dragging || plansSwitch?.getState?.().dragging) return;
    refreshInProgress = true;
    try {
      const hadPartner = Boolean(appState?.pair?.user_b);
      const next = await request("/api/state");
      // Фокус могли включить, пока запрос летел, — тогда данные не забираем,
      // чтобы не потерять изменение для следующего тика.
      if (isTypingNow()) return;
      // Партнёр зашёл в пространство, пока приложение было открыто —
      // минутный тик заметит это без действия пользователя.
      const gainedPartner = !hadPartner && Boolean(next?.pair?.user_b);
      // Выдача доступа к календарю месячных живёт в cycle_profiles и не
      // отражается в /api/state — подтягиваем отдельно. Иначе пункт настроек
      // у мужчины останется неактивным до перезагрузки страницы. Первый раз
      // данные грузит renderPairView (с перерисовкой), здесь — только revisit.
      const prevFloPartner = floPartner;
      if (appState?.user?.gender === "male" && appState?.pair && floPartner !== undefined) {
        await loadFloPartner({ silent: true });
      }
      const floPartnerChanged = !deepEqual(prevFloPartner, floPartner);
      // Данные не изменились — перерисовка не нужна: она сбрасывает ввод,
      // выделение текста и фокус. Доступ партнёрши тоже считаем изменением.
      const unchanged = deepEqual(next, appState) && !floPartnerChanged;
      const changedArchiveTypes = archiveTypesForStateChange(appState, next);
      appState = next;
      if (gainedPartner) showToast("Партнёр в пространстве!");
      if (unchanged) return;
      // Новое фото (своё или партнёра) прогреваем до перерисовки: иначе оно
      // «доедет» поверх подложки уже в открытом интерфейсе. Для тех же ссылок
      // вызов мгновенный — картинки уже в кэше.
      await preloadPairAvatars();
      // Изменение мог сделать и партнёр: его удаления, правки и «сделать
      // личной» не проходят через локальные кэш-патчи. Сразу показываем новое
      // состояние, параллельно перезагружаем страницы только изменившихся
      // архивов и доснимаем вторым рендером.
      const revalidated = revalidateArchiveCache(changedArchiveTypes);
      render();
      await revalidated;
      render();
    } catch (error) {
      // Сетевые ошибки глотаем, как и раньше: фон не должен прерывать работу.
      // Истёкшая сессия — отдельный случай: сообщаем явно, а не молчим.
      if (error?.status === 401) handleRequestError(error);
    } finally {
      refreshInProgress = false;
    }
  }

  setInterval(() => {
    // В IAB Telegram document.visibilityState может постоянно быть "hidden":
    // гейт «visible» останавливал бы минутную синхронизацию навсегда, и
    // изменения партнёра доезжали бы только при действии пользователя.
    // В Telegram тик идёт всегда — лишние прогоны гасят refreshInProgress,
    // deepEqual и фокус-гейты внутри refreshState; в обычном браузере тик,
    // как и раньше, только на видимой вкладке.
    if (tg || document.visibilityState === "visible") refreshState();
  }, 60000);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refreshState();
  });


  if (tg?.BackButton?.onClick) tg.BackButton.onClick(goBack);

  // Инициализация — вызываем один раз при старте
  // и при нажатии кнопки «Повторить» при ошибке.
  async function initApp() {
    // Защита от нескольких одновременных запусков
    if (window.__duoplanInitInProgress) return;
    window.__duoplanInitInProgress = true;
    // Пароль запрашиваем до сетевых запросов: приложение не грузится за замком.
    if (!appUnlocked && storedPin()) {
      appEl.innerHTML = renderLock();
      mountLock();
      window.__duoplanInitInProgress = false;
      return;
    }

    try {
      appState = await request("/api/state");
      // Пока на экране «Открываем ваше пространство…», прогружаем всё, что
      // вкладки запросили бы позже по одному: аватары пары, состояние Фло
      // (красные капли в календаре сразу после входа), здоровье, контакты,
      // полные архивы (все фильмы/сериалы) и состав групп. silent-варианты не
      // перерисовывают экран и не показывают ошибок — render() ниже нарисует
      // уже готовые данные; при сбое предзагрузки вкладка догрузит их сама.
      // Состояние только что получено первым запросом — повторная сверка на
      // старте тратила лишний вызов Serverless; изменения партнёра догонит
      // минутный тик.
      await Promise.all([
        preloadPairAvatars(),
        appState?.user?.gender === "female" && appState?.pair
          ? loadFloState({ silent: true })
          : Promise.resolve(),
        loadHealth({ silent: true }),
        appState?.pair?.user_b ? loadContacts({ silent: true }) : Promise.resolve(),
        preloadAllArchives()
      ]);
      applyDeepLink();
      render();
      updateDroplet("home", false);
      // Успешная загрузка — сбрасываем состояние ошибки
      sessionExpired = false;
    } catch (error) {
      // Сетевые ошибки и истекшие сессии показываем карточку с кнопкой повторной загрузки
      if (error?.status === 401) {
        sessionExpired = true;
        appEl.innerHTML = `
          ${renderTabHeader("home")}
          <section class="card">
            <h3>Сессия истекла</h3>
            <p>Токен авторизации Telegram истек. <a href="#" id="reauth-link" class="secondary">Переоткрыть приложение</a></p>
            <button id="retry-btn" class="primary" style="display:block;margin:16px auto 0;max-width:260px;">Повторить загрузку</button>
          </section>
        `;
        document.getElementById("retry-btn").addEventListener("click", () => {
          window.__duoplanInitInProgress = false;
          initApp();
        });
        document.getElementById("reauth-link").addEventListener("click", (e) => {
          e.preventDefault();
          // Перезапуск нужен и в обычном браузере (там initData пуст): клик с
          // preventDefault без reload молча умирал (репорт 2026-11-10).
          location.reload();
        });
      } else {
        appEl.innerHTML = `
          ${renderTabHeader("home")}
          <section class="card">
            <h3>Не удалось загрузить пространство</h3>
            <p>${esc(error.message)}</p>
            <button id="retry-btn" class="primary" style="display:block;margin:16px auto 0;max-width:260px;">Повторить загрузку</button>
          </section>
        `;
        document.getElementById("retry-btn").addEventListener("click", () => {
          window.__duoplanInitInProgress = false;
          initApp();
        });
      }
    } finally {
      window.__duoplanInitInProgress = false;
    }
  }

  // Точка входа инициализации — одна попытка
  initApp();
})();
