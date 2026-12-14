# Instagram: автопубликация и статистика (без Postiz)

`pnpm ig` публикует Reels и Stories прямо через официальный Instagram Graph API, ставит метку «AI info» и собирает статистику в нашу базу (`post_metrics`, `account_metrics`).
- Домен и Postiz не нужны. Короткие ролики (до 25 с) загружаются с диска Мака напрямую. Длинные идут по временной ссылке через `cloudflared` (`brew install cloudflared`, без аккаунта).
- Ручной режим через `pnpm board` остаётся запасным.

## Почему так
| Способ | Плюсы | Минусы |
|---|---|---|
| **Graph API напрямую (`pnpm ig`)** — выбран | бесплатно; файл с диска; ставит метку ИИ `is_ai_generated`; метрики (просмотры, охват, лайки, комментарии, репосты, сохранения, среднее время просмотра) в нашей базе | один раз настроить Meta-приложение и токен; обложку пока не передать (см. ниже) |
| Postiz (`pnpm posts push`, docs/POSTIZ.md) | все площадки сразу | нужен домен + Cloudflare Tunnel, ~4 ГБ Docker; у Postiz нет поля метки ИИ для Instagram |
| Make, Buffer, Later, Metricool | готовый интерфейс | платно; видео нужно выложить в облако; метрики остаются у них |
| `pnpm board` (телефон) | ничего настраивать не надо | всё руками, метрики вписывать вручную |

Варианты не исключают друг друга. Для YouTube и TikTok позже можно подключить Postiz. Посты из `pnpm board` тоже попадают в статистику: `pnpm ig link` находит их в Instagram по ссылке.

## Что нужно от вас (один раз)
Аккаунты, пароли и токены создаёте и вводите вы. Я этого не делаю.

1. **Профессиональный аккаунт.** В приложении Instagram: Настройки → Тип аккаунта → *Автор* (Creator) или *Бизнес*. Так на каждый язык: `ig-ru`, `ig-en`.
2. **Страница Facebook для каждого аккаунта** и привязка к ней: Страница → Настройки → Связанные аккаунты → Instagram. Иначе загрузка с диска недоступна: API так умеет только через Facebook Login for Business.
3. **Meta-приложение.** На developers.facebook.com: My Apps → Create App → тип *Business* → добавить продукт **Instagram** (вариант *API setup with Facebook login*).
   - Приложение оставьте в режиме **Development**. Ваши собственные аккаунты работают без проверки Meta (App Review), если вы админ приложения.
   - В приложении укажите Privacy Policy URL. Подойдёт любая ваша страница; позже — `https://<домен>/privacy.html`.
4. **Токен** (лучше бессрочный, от системного пользователя):
   - business.facebook.com → Настройки → Пользователи → **Системные пользователи** → Добавить (роль Admin).
   - «Назначить ресурсы»: обе страницы и оба Instagram-аккаунта, полный доступ.
   - «Создать токен»: выберите приложение, срок «Никогда». Права: `instagram_basic`, `instagram_content_publish`, `instagram_manage_insights`, `pages_show_list`, `pages_read_engagement`, `business_management`.
   - Вставьте токен в корневой `.env`: `META_ACCESS_TOKEN=…`. Файл `.env` в git не попадает; я токен не печатаю и не ввожу.
   - Запасной путь — Graph API Explorer → Generate Access Token с теми же правами → Access Token Debugger → *Extend* (60 дней, потом повторить).
5. **Handle.** Впишите имена аккаунтов в `content/accounts.json`, поле `handle` у `ig-ru` и `ig-en`.

## Проверка и первая публикация
```bash
pnpm ig doctor                         # токен, видимые аккаунты, лимит публикаций
pnpm ig accounts --write && pnpm db sync   # igUserId по handle → content/accounts.json → база
pnpm render --voiced --locale ru --top 10  # нужны рендеры с настоящей (платной) озвучкой
pnpm posts plan --account ig-ru --per-day 2 --days 7 --dry-run   # проверить подписи (маркировка ИИ внутри)
pnpm posts plan --account ig-ru --per-day 2 --days 7
pnpm ig push --account ig-ru --limit 1 --ignore-schedule         # ПЕРВЫЙ пост сразу — проверить в приложении
```
Что проверить в первом посте:
- подпись с маркировкой;
- метка «AI info» под ником;
- обложка;
- звук;
- видимость в ленте (`share_to_feed`).

## Автоматический режим
```bash
pnpm ig push            # публикует посты, у которых подошло время (по 3 за запуск, --limit)
pnpm metrics pull       # статистика Instagram (+ Postiz, если настроен)
pnpm metrics report     # docs/metrics-report.md: топ, разрезы по языку, фону, герою
```
- Расписание — два задания launchd. Ставятся вручную, инструкции внутри файлов:
  - `infra/launchd/com.anek.ig.plist` — `ig push` каждые 15 минут;
  - `infra/launchd/com.anek.metrics.plist` — статистика каждые 6 часов.
- Мак должен быть включён и не спать в часы публикаций (окна аудитории — `AUDIENCE` в `pipeline/src/publish/captions.ts`).
- Посты, выложенные вручную через `pnpm board` (кнопка «Опубликовано» со ссылкой): `pnpm ig link` связывает их с медиа в Instagram, дальше статистика собирается сама.

## Как это устроено (`pipeline/src/publish/instagram.ts`, `pipeline/src/ig.ts`)
1. `POST /{ig-user-id}/media`. Параметры: `media_type=REELS` (или `STORIES`), `upload_type=resumable`, `caption`, `share_to_feed=true`, `thumb_offset=1500`, `is_ai_generated=true` — метка «AI info», поле API с июня 2026.
2. `POST rupload.facebook.com/ig-api-upload/{ver}/{container}` с заголовками `offset: 0` и `file_size`: mp4 целиком с диска. Только для роликов до 25 с: на более длинных Instagram отвечает `ProcessingFailedError` (проверено 2026-12-14, от кодека и размера не зависит).
   Длинные ролики: `pipeline/src/publish/tunnel.ts` поднимает локальный сервер (только файлы поста, случайный путь) и Cloudflare Quick Tunnel. Контейнер создаётся с `video_url` (и `cover_url` = наш `<hash>.cover.jpg`), Instagram скачивает файл сам, затем туннель закрывается. Ссылка появляется в DNS за 30–70 с. Готовность проверяется через DNS-over-HTTPS: обычный запрос закэшировал бы «нет такого имени». `--direct` заставляет грузить через rupload.
3. Опрос `GET /{container}?fields=status_code`, пока не `FINISHED`; затем `POST /{ig-user-id}/media_publish`.
4. `GET /{media}?fields=permalink`. Ссылка, id медиа и время пишутся в `posts`, `state=published`; при сбое — `state=error` и текст ошибки.
5. Статистика: `GET /{media}/insights`, метрики `views,reach,likes,comments,shares,saved,total_interactions,ig_reels_avg_watch_time,…`. Если Meta уберёт метрику, запрос повторяется с базовым набором. Подписчики — `followers_count`.

Ограничения:
- **Лимит.** 100 публикаций через API за 24 часа на аккаунт. Перед загрузкой `push` проверяет `content_publishing_limit`.
- **Обложка.** `cover_url` принимает только публичную ссылку: для длинных роликов её даёт туннель (наш `<hash>.cover.jpg`). Для коротких, загруженных напрямую, обложка — кадр на 1,5 с; заменить можно в приложении («Изменить обложку»). Когда появится домен, задайте `PUBLIC_MEDIA_BASE_URL` в `.env`, и обложкой станет наш `<hash>.cover.jpg`.
- **Версия API.** Graph `v24.0` по умолчанию, меняется через `META_GRAPH_VERSION`.
- **Чего API не умеет:** музыку из библиотеки Instagram, пробные Reels (trial reels), соавторов (collab), отметки товаров.

## Аналитика: чем пользоваться
- **Свой отчёт.** `pnpm metrics report` → `docs/metrics-report.md`. Все снимки хранятся в базе (`post_metrics`), поэтому видна динамика: как просмотры набираются в первые сутки и в первую неделю.
- **Скиллы в этой сессии Claude Code** (плагин social-media-skills):
  - `analytics-and-reporting` — разбор цифр и следующие шаги;
  - `instagram-growth` — где застрял рост;
  - `instagram-reels-publishing` — механика публикации;
  - `instagram-seo` и `hashtag-strategy` — подписи и поиск;
  - `experimentation-and-ab-testing` — честные A/B-тесты на органике.

  Попросите, например: «разбери metrics-report за неделю». Я прочитаю отчёт и базу и предложу, что менять: время, длину, фон, героев, язык.
- Плагин `postiz` (скилл `postiz:postiz`) понадобится, когда подключим остальные площадки.

## После публикации
- Опубликованный mp4 удаляется с диска; запись в `renders` (путь, `content_hash`, `git_sha`) остаётся. Ролик можно отрендерить заново с того же коммита: сценарий и озвучка лежат в git.
- Instagram хранит ролик сам, но копия по `media_url` пережата: для архива не годится, исходник — код и данные.

## Обложка Reels
- `render` вместе с mp4 делает `<hash>.cover.jpg` (композиция `Cover`), а `ig push` передаёт её как `cover_url`.
- Сетка профиля показывает центр 3:4 (y 240…1680 из 1920), поэтому всё важное там: плашка «АНЕКДОТ» / «3 АНЕКДОТА», крупный заголовок, два главных героя крупным планом. Логотип справа вверху внутри той же зоны.
- После публикации обложку не поменять ни через API, ни в веб-версии: «Edit info» даёт менять только подпись, место, соавторов и метку ИИ. Варианты: приложение на телефоне (Edit → Edit cover) или удалить и выложить заново.
- Через API удалить Reels нельзя (ошибка #10). Удаляем в веб-версии (⋯ → Delete) и ставим посту в базе `state = 'deleted'`. Такой сборник или эпизод `posts plan` снова считает свободным.

## Громкость и темп
- `pnpm voice level` меряет громкость речи в каждой реплике и пишет `lines[].audio.gainDb` (цель −19 дБ, пик не выше −1 dBFS). Рендер применяет поправку. После `voice run` это делается автоматически.
- Темп: `content/voices.json → tempo` (рассказчик ×1,2, герои ×1,1). Реплика медленнее 14 букв/с ускоряется до этого темпа, но не больше ×1,35.

## Подпись под видео (с 2026-12-14)
- Формат: **крючок + вопрос к зрителю** из `content/hooks/<locale>.json` (ключ — id эпизода или сборника), затем хэштеги и короткая маркировка (`disclosure.card` + пометка о переводе).
- Текст анекдота в подпись и комментарии **не идёт**: тексты публикуются отдельно в Threads.
- Крючок — завязка без панчлайна, вопрос провоцирует комментарий. Для каждого нового ролика и сборника добавить запись в hooks до `posts plan`. Без записи подпись = название (запасной вариант).
- После правки hooks или captions.ts: `pnpm posts recaption --account ig-ru` (обновляет только запланированные).
