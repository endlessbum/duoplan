# Historical Cloudflare/D1 tools

Эти файлы относятся к старому источнику данных Cloudflare D1 и **не являются
production-инструментами DuoPlan**. Они сохранены только для аварийного
восстановления/сверки старого D1-дампа.

- `backup-d1.sh` — снятие дампа старого D1 через Wrangler.

Актуальный перенос данных D1 → Telegram Serverless выполняет
`scripts/build_tgcloud_snapshot_import.py`. Экспорт SQLite обратно в D1 удалён
как устаревший.
