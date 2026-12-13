-- DB-level guard against concurrent overlapping Flo periods.
CREATE TRIGGER IF NOT EXISTS cycle_periods_no_overlap_insert
BEFORE INSERT ON cycle_periods
WHEN EXISTS (
  SELECT 1 FROM cycle_periods old
  WHERE old.tg_id = NEW.tg_id
    AND old.start_date <> NEW.start_date
    AND old.start_date <= COALESCE(NEW.end_date, CASE WHEN NEW.end_unknown=1 THEN (SELECT date(MIN(p.start_date),'-1 day') FROM cycle_periods p WHERE p.tg_id=NEW.tg_id AND p.start_date>NEW.start_date) ELSE '9999-12-31' END)
    AND COALESCE(old.end_date, CASE WHEN old.end_unknown = 1 THEN date(NEW.start_date, '-1 day') ELSE '9999-12-31' END) >= NEW.start_date
)
BEGIN
  SELECT RAISE(ABORT, 'PERIOD_OVERLAP');
END;

CREATE TRIGGER IF NOT EXISTS cycle_periods_no_overlap_update
BEFORE UPDATE OF tg_id, start_date, end_date, end_unknown ON cycle_periods
WHEN EXISTS (
  SELECT 1 FROM cycle_periods old
  WHERE old.id <> NEW.id
    AND old.tg_id = NEW.tg_id
    AND old.start_date <= COALESCE(NEW.end_date, CASE WHEN NEW.end_unknown=1 THEN (SELECT date(MIN(p.start_date),'-1 day') FROM cycle_periods p WHERE p.tg_id=NEW.tg_id AND p.start_date>NEW.start_date) ELSE '9999-12-31' END)
    AND COALESCE(old.end_date, CASE WHEN old.end_unknown = 1 THEN date(NEW.start_date, '-1 day') ELSE '9999-12-31' END) >= NEW.start_date
)
BEGIN
  SELECT RAISE(ABORT, 'PERIOD_OVERLAP');
END;