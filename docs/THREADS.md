# Threads: тексты анекдотов (`pnpm threads`)

Публикуется только сам анекдот: дословный оригинал на языке аккаунта, до 500 знаков, без переводов и приписок. Кто мы — в шапке профиля.

## Один раз
1. Профиль Threads для @anek__dott (вход через Instagram).
2. developers.facebook.com → наше приложение → Use cases → добавить **Access the Threads API**, права `threads_basic` и `threads_content_publish`.
3. App roles → Roles → добавить аккаунт как **Threads Tester**; принять приглашение в Threads: Настройки → Аккаунт → Разрешения сайтов → Приглашения.
4. В разделе Threads API → Settings → User Token Generator создать токен и вписать в `.env`: `THREADS_TOKEN_RU=…` (у английского аккаунта — `THREADS_TOKEN_EN`).
5. `pnpm threads doctor`.

## Дальше
```bash
pnpm posts plan --account th-ru --per-day 3 --days 7 --dry-run   # посмотреть список
pnpm posts plan --account th-ru --per-day 3 --days 7
```
Публикует то же расписание, что и Instagram (`pnpm ig push` каждые 15 минут), по одному посту за запуск. Планировать только после того, как токен на месте, иначе накопится очередь просроченных.
Токен живёт 60 дней: `pnpm threads refresh` раз в месяц.
