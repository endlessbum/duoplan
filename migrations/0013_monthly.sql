-- Повторы: tasks.monthly/tasks.yearly и dates.monthly (0/1). Ежегодность дат
-- остаётся в dates.recurs; monthly=1 у даты перекрывает recurs (сервер приводит
-- в POST/PATCH). Колонки также добавляет ensureSchema в worker.js; локальная
-- схема — duoplan/db/schema.py; экспорт SQLite → D1 удалён как устаревший.
ALTER TABLE tasks ADD COLUMN monthly INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN yearly INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dates ADD COLUMN monthly INTEGER NOT NULL DEFAULT 0;
