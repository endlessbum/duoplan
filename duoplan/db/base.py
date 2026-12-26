"""Подключение к SQLite: один коннект на процесс, WAL, схема и миграции.

Бот однопоточный по событиям, поэтому держим один ``aiosqlite`` коннект и
защищаем все записи ``asyncio.Lock`` (коннект не потокобезопасен для ``execute``).

Для операций, которые должны быть атомарными (вход в пару, ритуал дня),
используется :meth:`Database.transaction` — он выполняет ``BEGIN IMMEDIATE`` и
коммитит только при успешном выходе. Вложенные вызовы ``execute``/``query``
внутри транзакции не пытаются повторно взять блокировку.

Версия схемы хранится в ``PRAGMA user_version``. Старые базы, где версия
лежала только в ``meta.schema_version``, читаются без потери данных и
переводятся на новую дисциплину миграций.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import aiosqlite

from duoplan.db.schema import SCHEMA

SCHEMA_VERSION = 22

# Миграции вида {версия: [sql]}. Версия 1 — базовая схема из ``SCHEMA``,
# поэтому здесь описаны только шаги начиная с 2. Все statements идемпотентны,
# чтобы повторный запуск после сбоя не ломал базу.
MIGRATIONS: dict[int, Sequence[str]] = {
    2: (
        (
            "CREATE TABLE IF NOT EXISTS fsm_states (key TEXT PRIMARY KEY, state TEXT, "
            "data TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL)"
        ),
        "CREATE INDEX IF NOT EXISTS idx_users_pair ON users(pair_id)",
        "CREATE INDEX IF NOT EXISTS idx_pairs_user_a ON pairs(user_a)",
        "CREATE INDEX IF NOT EXISTS idx_pairs_user_b ON pairs(user_b)",
        # idx_memories_created/idx_wishes_created убраны: idx_memories_pair и
        # idx_wishes_pair из базовой схемы покрывают те же колонки. На уже
        # применённых базах лишний индекс memories остаётся (он безвреден),
        # новые базы дубликата больше не получают.
        "CREATE INDEX IF NOT EXISTS idx_wishes_created ON wishes(pair_id, created_at)",
    ),
    3: (
        "ALTER TABLE users ADD COLUMN gender TEXT",
    ),
    4: (
        "ALTER TABLE wishes ADD COLUMN url TEXT",
    ),
    # Аватары и личное имя партнёра (migrations/0015_avatar_settings.sql):
    # ботом не используются, но колонки обязаны совпадать с D1 (test_schema_parity).
    5: (
        "ALTER TABLE users ADD COLUMN photo_url TEXT",
        "ALTER TABLE users ADD COLUMN show_avatar INTEGER NOT NULL DEFAULT 1",
        "ALTER TABLE users ADD COLUMN partner_custom_name TEXT",
    ),
    # Ожидание возвращения партнёра и коды закрытых пространств
    # (migrations/0027): бот не умеет выходить из пары, но колонка и таблица
    # обязаны совпадать с D1 (test_schema_parity).
    6: (
        "ALTER TABLE pairs ADD COLUMN awaiting_return INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE pairs ADD COLUMN last_partner INTEGER NOT NULL DEFAULT 0",
        (
            "CREATE TABLE IF NOT EXISTS closed_codes (code TEXT PRIMARY KEY, "
            "closed_at INTEGER NOT NULL)"
        ),
    ),
    # rate_limits (migrations/0002): неудачные попытки входа по коду.
    7: (
        (
            "CREATE TABLE IF NOT EXISTS rate_limits (bucket_key TEXT PRIMARY KEY, "
            "count INTEGER NOT NULL, expires_at INTEGER NOT NULL DEFAULT 0)"
        ),
    ),
    # member_stats (migrations/0030): снимок статистики «Ваша история» за парой —
    # восстановление при возвращении прежнего партнёра, сброс для новой пары.
    8: (
        (
            "CREATE TABLE IF NOT EXISTS member_stats (pair_id INTEGER NOT NULL "
            "REFERENCES pairs(id) ON DELETE CASCADE, tg_id INTEGER NOT NULL, "
            "points INTEGER NOT NULL DEFAULT 0, streak INTEGER NOT NULL DEFAULT 0, "
            "best_streak INTEGER NOT NULL DEFAULT 0, last_activity TEXT, "
            "updated_at INTEGER NOT NULL, PRIMARY KEY (pair_id, tg_id))"
        ),
        (
            "INSERT OR IGNORE INTO member_stats(pair_id,tg_id,points,streak,"
            "best_streak,last_activity,updated_at) "
            "SELECT p.id, p.last_partner, u.points, u.streak, u.best_streak, "
            "u.last_activity, CAST(strftime('%s','now') AS INTEGER) "
            "FROM pairs p JOIN users u ON u.tg_id = p.last_partner "
            "WHERE p.awaiting_return = 1 AND p.last_partner != 0"
        ),
    ),
    # Уточнение к желанию (migrations/0031): автор поясняет контекст подарка.
    # Бот и Worker читают одну и ту же колонку (test_schema_parity).
    9: (
        "ALTER TABLE wishes ADD COLUMN comment TEXT",
    ),
    # Фло: колонка mood в дневнике дня (migrations/0034) и журнал дедупликации
    # уведомлений notification_log (migrations/0014) — нужны напоминаниям бота.
    10: (
        "ALTER TABLE cycle_logs ADD COLUMN mood TEXT",
        (
            "CREATE TABLE IF NOT EXISTS notification_log (tg_id INTEGER NOT NULL, "
            "day TEXT NOT NULL, kind TEXT NOT NULL, sent_at INTEGER NOT NULL, "
            "PRIMARY KEY (tg_id, day, kind))"
        ),
    ),
    # Фло: end_unknown у cycle_periods (migrations/0040) — исторический
    # период с неизвестной датой окончания не считается открытым.
    11: (
        "ALTER TABLE cycle_periods ADD COLUMN end_unknown INTEGER NOT NULL DEFAULT 0",
    ),
    # Фло: несколько актов за день (migrations/0041) — sex_count рядом с sex.
    12: (
        "ALTER TABLE cycle_logs ADD COLUMN sex_count INTEGER NOT NULL DEFAULT 1",
    ),
    # «Месячные в основном календаре» (migrations/0045): NULL — авто по полу.
    13: (
        "ALTER TABLE users ADD COLUMN show_cycle_calendar INTEGER",
    ),
    # Группы фильмов/сериалов (migrations/0047): стопка связанных записей
    # «Кино». Те же таблицы и индексы, что в D1 и worker ensureSchema.
    14: (
        (
            "CREATE TABLE IF NOT EXISTS movie_groups (id TEXT PRIMARY KEY, "
            "pair_id INTEGER NOT NULL REFERENCES pairs(id) ON DELETE CASCADE, "
            "title TEXT NOT NULL, group_type TEXT NOT NULL DEFAULT 'collection', "
            "created_by INTEGER NOT NULL, created_at INTEGER NOT NULL, "
            "updated_at INTEGER NOT NULL, UNIQUE(id, pair_id))"
        ),
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_movies_id_pair ON movies(id, pair_id)",
        (
            "CREATE TABLE IF NOT EXISTS movie_group_items (pair_id INTEGER NOT NULL, "
            "group_id TEXT NOT NULL, movie_id INTEGER NOT NULL, "
            "position INTEGER NOT NULL DEFAULT 0, added_by INTEGER NOT NULL, "
            "created_at INTEGER NOT NULL, PRIMARY KEY (group_id, movie_id), "
            "UNIQUE(movie_id), FOREIGN KEY (group_id, pair_id) "
            "REFERENCES movie_groups(id, pair_id) ON DELETE CASCADE, "
            "FOREIGN KEY (movie_id, pair_id) "
            "REFERENCES movies(id, pair_id) ON DELETE CASCADE)"
        ),
        "CREATE INDEX IF NOT EXISTS idx_movie_group_items_order ON movie_group_items(pair_id, group_id, position, movie_id)",
    ),
    # «Остановились» (migrations/0048): точка прерванного просмотра фильма/
    # сериала. Тот же ALTER, что в D1 и worker ensureSchema.
    15: ("ALTER TABLE movies ADD COLUMN resume_position TEXT",),
    # Рандом мест и фильмов (migrations/0049): place_pick_id, movie_pick_id.
    16: (
        "ALTER TABLE pairs ADD COLUMN place_pick_id INTEGER",
        "ALTER TABLE pairs ADD COLUMN movie_pick_id INTEGER",
    ),
    17: (),
    # PD-WISHES-001: личные желания и время шеринга (migrations/0051).
    18: (
        "ALTER TABLE wishes ADD COLUMN is_private INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE wishes ADD COLUMN shared_at INTEGER",
    ),
    # PD-DATES-002: флаг «Отображать годы» (migrations/0053). Тот же ALTER,
    # что в D1 и worker ensureSchema. Повторное применение глушится duplicate
    # column. Без него база прошлого релиза (v18) навсегда остаётся без
    # колонки: CREATE TABLE IF NOT EXISTS её не добавляет, а экспортёр строит
    # NULL AS show_years и роняет импорт на NOT NULL в D1 (BUG-3-04).
    19: ("ALTER TABLE dates ADD COLUMN show_years INTEGER NOT NULL DEFAULT 0",),
    20: (
        (
            "CREATE TRIGGER IF NOT EXISTS cycle_periods_no_overlap_insert BEFORE INSERT ON cycle_periods "
            "WHEN EXISTS (SELECT 1 FROM cycle_periods old WHERE old.tg_id=NEW.tg_id AND old.start_date<>NEW.start_date "
            "AND old.start_date<=COALESCE(NEW.end_date,CASE WHEN NEW.end_unknown=1 THEN (SELECT date(MIN(p.start_date),'-1 day') FROM cycle_periods p WHERE p.tg_id=NEW.tg_id AND p.start_date>NEW.start_date) ELSE '9999-12-31' END) AND COALESCE(old.end_date,CASE WHEN old.end_unknown=1 "
            "THEN date(NEW.start_date,'-1 day') ELSE '9999-12-31' END)>=NEW.start_date) BEGIN SELECT RAISE(ABORT,'PERIOD_OVERLAP'); END"
        ),
        (
            "CREATE TRIGGER IF NOT EXISTS cycle_periods_no_overlap_update BEFORE UPDATE OF tg_id,start_date,end_date,end_unknown ON cycle_periods "
            "WHEN EXISTS (SELECT 1 FROM cycle_periods old WHERE old.id<>NEW.id AND old.tg_id=NEW.tg_id "
            "AND old.start_date<=COALESCE(NEW.end_date,CASE WHEN NEW.end_unknown=1 THEN (SELECT date(MIN(p.start_date),'-1 day') FROM cycle_periods p WHERE p.tg_id=NEW.tg_id AND p.start_date>NEW.start_date) ELSE '9999-12-31' END) AND COALESCE(old.end_date,CASE WHEN old.end_unknown=1 "
            "THEN date(NEW.start_date,'-1 day') ELSE '9999-12-31' END)>=NEW.start_date) BEGIN SELECT RAISE(ABORT,'PERIOD_OVERLAP'); END"
        ),
    ),
    21: (
        "CREATE TABLE IF NOT EXISTS photo_uploads ("
        "id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, pair_id INTEGER NOT NULL, "
        "entity_type TEXT NOT NULL DEFAULT 'memory', entity_id INTEGER NOT NULL, "
        "filename TEXT NOT NULL, extension TEXT NOT NULL, mime_type TEXT NOT NULL, "
        "size INTEGER NOT NULL, chunk_size INTEGER NOT NULL, total_chunks INTEGER NOT NULL, "
        "sha256 TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)"
        ,
        "CREATE INDEX IF NOT EXISTS idx_photo_uploads_expires ON photo_uploads(expires_at)",
        "CREATE TABLE IF NOT EXISTS photo_upload_chunks ("
        "upload_id TEXT NOT NULL, chunk_index INTEGER NOT NULL, size INTEGER NOT NULL, "
        "data BLOB NOT NULL, PRIMARY KEY (upload_id, chunk_index))",
    ),
    22: (
        "CREATE TABLE IF NOT EXISTS photo_data_chunks ("
        "photo_id INTEGER NOT NULL, chunk_index INTEGER NOT NULL, size INTEGER NOT NULL, "
        "data BLOB NOT NULL, PRIMARY KEY (photo_id, chunk_index))",
    ),
}


class Transaction:
    """Хэндл активной транзакции: позволяет откатить её без исключения."""

    __slots__ = ("_rolled_back",)

    def __init__(self) -> None:
        self._rolled_back = False

    def rollback(self) -> None:
        """Пометить транзакцию как откатываемую при выходе из контекста."""
        self._rolled_back = True

    @property
    def rolled_back(self) -> bool:
        return self._rolled_back


class Database:
    def __init__(self, path: Path | str) -> None:
        self.path = Path(path)
        self.conn: aiosqlite.Connection | None = None
        self._lock = asyncio.Lock()
        self._tx_owner: asyncio.Task[object] | None = None
        self._tx: Transaction | None = None

    async def connect(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.conn = await aiosqlite.connect(self.path)
        self.conn.row_factory = aiosqlite.Row
        await self.conn.execute("PRAGMA journal_mode=WAL")
        await self.conn.execute("PRAGMA foreign_keys=ON")
        await self.conn.execute("PRAGMA busy_timeout=5000")
        await self.conn.commit()
        await self._init_schema()

    # ------------------------------------------------------------------ схема

    async def _init_schema(self) -> None:
        conn = self._require_conn()
        for sql in SCHEMA:
            await conn.execute(sql)
        await conn.commit()

        current = await self._read_version()
        if current > SCHEMA_VERSION:
            raise RuntimeError(
                f"База создана более новой версией бота: {current} > {SCHEMA_VERSION}"
            )

        if current == SCHEMA_VERSION:
            await self._store_meta_version(current)
            return

        for version in range(current + 1, SCHEMA_VERSION + 1):
            statements = MIGRATIONS.get(version, ())
            await conn.execute("BEGIN IMMEDIATE")
            try:
                for sql in statements:
                    try:
                        await conn.execute(sql)
                    except aiosqlite.OperationalError as exc:
                        # Повторное применение миграции на уже актуальной схеме:
                        # игнорируем только «duplicate column name», остальные ошибки пробрасываем.
                        if "duplicate column name" not in str(exc).lower():
                            raise
                # Версия фиксируется в той же транзакции, что и миграция:
                # при сбое откатываются и изменения схемы, и номер версии.
                await conn.execute(f"PRAGMA user_version = {version}")
                await conn.execute(
                    "INSERT INTO meta(key, value) VALUES('schema_version', ?) "
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    (str(version),),
                )
                await conn.commit()
            except BaseException:
                await conn.rollback()
                raise

    async def _read_version(self) -> int:
        conn = self._require_conn()
        cur = await conn.execute("PRAGMA user_version")
        row = await cur.fetchone()
        await cur.close()
        version = int(row[0]) if row else 0
        if version:
            return version

        # Старые базы писали версию только в meta.schema_version.
        cur = await conn.execute("SELECT value FROM meta WHERE key = 'schema_version'")
        row = await cur.fetchone()
        await cur.close()
        if row is None:
            return 0
        try:
            return int(row["value"])
        except (TypeError, ValueError):
            return 0

    async def _store_meta_version(self, version: int) -> None:
        """Держим meta.schema_version в актуальном состоянии для старых читателей."""
        conn = self._require_conn()
        cur = await conn.execute("SELECT value FROM meta WHERE key = 'schema_version'")
        row = await cur.fetchone()
        await cur.close()
        if row is not None and str(row["value"]) == str(version):
            return
        await conn.execute(
            "INSERT INTO meta(key, value) VALUES('schema_version', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (str(version),),
        )
        await conn.commit()

    # ------------------------------------------------------------ транзакции

    def _require_conn(self) -> aiosqlite.Connection:
        assert self.conn is not None, "Database.connect() не вызван"
        return self.conn

    def _owns_transaction(self) -> bool:
        return self._tx_owner is not None and self._tx_owner is asyncio.current_task()

    @asynccontextmanager
    async def transaction(self) -> AsyncIterator[Transaction]:
        """Атомарный блок: ``BEGIN IMMEDIATE`` ... ``COMMIT`` / ``ROLLBACK``.

        Вложенный вызов возвращает управление внешней транзакции и не открывает
        новую — так сервисные методы можно безопасно комбинировать.
        """
        conn = self._require_conn()
        if self._owns_transaction():
            # Вложенный блок разделяет флаг rollback с внешней транзакцией:
            # иначе tx.rollback() внутри него внешнюю транзакцию не достигнет.
            assert self._tx is not None
            yield self._tx
            return

        async with self._lock:
            await conn.execute("BEGIN IMMEDIATE")
            self._tx_owner = asyncio.current_task()
            tx = Transaction()
            self._tx = tx
            try:
                yield tx
            except BaseException:
                await conn.rollback()
                raise
            else:
                if tx.rolled_back:
                    await conn.rollback()
                else:
                    await conn.commit()
            finally:
                self._tx_owner = None
                self._tx = None

    # ------------------------------------------------------------------ чтение

    @asynccontextmanager
    async def _guard(self) -> AsyncIterator[None]:
        """Внутри транзакции — без лока (её держит transaction()), иначе под lock."""
        if self._owns_transaction():
            yield
            return
        async with self._lock:
            yield

    async def query(self, sql: str, params: Sequence[object] = ()) -> list[dict[str, Any]]:
        """Строки как обычные dict: у ``sqlite3.Row`` нет ``.get()``.

        Раньше возвращались ``aiosqlite.Row``, а сервисы обращались к
        ``row.get("field")`` — на реальной базе это ``AttributeError``
        (тесты на фейковых dict-строках дефект не ловили).
        """
        conn = self._require_conn()
        async with self._guard():
            cur = await conn.execute(sql, params)
            rows = await cur.fetchall()
            await cur.close()
        return [dict(row) for row in rows]

    async def one(self, sql: str, params: Sequence[object] = ()) -> dict[str, Any] | None:
        rows = await self.query(sql, params)
        return rows[0] if rows else None

    # ------------------------------------------------------------------ запись

    async def execute_row(self, sql: str, params: Sequence[object] = ()) -> tuple[int, int]:
        """Выполнить запись и вернуть ``(lastrowid, rowcount)``.

        ``rowcount`` — число фактически изменённых строк; по нему сервисы
        проверяют, что условный ``UPDATE`` действительно сработал.
        """
        conn = self._require_conn()
        in_transaction = self._owns_transaction()
        async with self._guard():
            cur = await conn.execute(sql, params)
            row_id = cur.lastrowid or 0
            changes = cur.rowcount if cur.rowcount is not None else 0
            await cur.close()
            if not in_transaction:
                await conn.commit()
        return int(row_id), int(changes)

    async def execute(self, sql: str, params: Sequence[object] = ()) -> int:
        """Совместимый со старым кодом вызов: вернуть id последней строки."""
        row_id, _ = await self.execute_row(sql, params)
        return row_id

    async def close(self) -> None:
        if self.conn is not None:
            if self._tx_owner is not None:
                await self.conn.rollback()
                self._tx_owner = None
                self._tx = None
            await self.conn.close()
            self.conn = None


async def connect_database(path: Path | str) -> Database:
    db = Database(path)
    await db.connect()
    return db
