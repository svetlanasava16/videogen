# Перенос на второй компьютер

Что где лежит:
| Что | Где | Как попадает на второй компьютер |
|---|---|---|
| код, сценарии, куклы, озвучка (mp3 реплик) | git | `git clone` / `git pull` |
| база: рендеры, посты, метрики | Postgres `anek-db` | `pnpm disk push` → `pnpm disk pull` |
| готовые ролики и обложки | `renders/` | то же |
| сырые датасеты анекдотов (0,9 ГБ, нужны только для пересборки базы анекдотов) | `data/raw/` | то же с `--raw` |
| ключи | `.env` | руками, лично; ни в git, ни на диск команда их не кладёт |

Хранилище — папка на внешнем диске (`/Volumes/Transcend/ANEK`) или Google Drive через rclone (`gdrive:ANEK`). Адрес — `ANEK_DISK` в `.env` или `--to`.

## На этом Маке
```bash
pnpm disk push          # база и последние ролики; с датасетами — --raw
pnpm disk status
```

## На втором компьютере, один раз
Нужны Docker Desktop, Node.js 22, pnpm, rclone, cloudflared (`brew install node@22 pnpm rclone cloudflared`).
```bash
git clone git@github.com:svetlanasava16/videogen.git && cd videogen && git checkout joke-factory-pipeline
pnpm install
cp .env.example .env    # ключи вписать руками: ELEVENLABS_*, META_ACCESS_TOKEN, THREADS_TOKEN_RU, ANEK_DISK
docker compose -f infra/docker-compose.yml up -d anek-db
pnpm disk pull          # база и ролики с диска
pnpm db status && pnpm ig doctor
```

Скилл Remotion для Claude Code (справочник по анимации, переходам, эффектам; в git его нет):
```bash
git clone --depth 1 https://github.com/remotion-dev/skills /tmp/remotion-skills && cp -R /tmp/remotion-skills/skills/remotion-best-practices .claude/skills/
```

## Публикует только один компьютер
Расписание (`com.anek.ig`, launchd) должно работать **на одной машине**: базы у компьютеров отдельные, и два расписания выложат каждый ролик дважды. Порядок переезда:
1. здесь: `launchctl unload ~/Library/LaunchAgents/com.anek.ig.plist` и то же для `com.anek.metrics.plist`;
2. здесь: `pnpm disk push`;
3. там: `pnpm disk pull`, затем установить оба задания (команды — в шапке файлов `infra/launchd/*.plist`).
Компьютер должен быть включён и не спать в часы публикаций.

## Google Drive вместо диска
`rclone config` → New remote → имя `gdrive` → Google Drive → войти в браузере. Потом `ANEK_DISK=gdrive:ANEK`.
