# VoiceStudio: локальная озвучка и проверка озвучки

[VoiceStudio](https://github.com/debpalash/VoiceStudio) — бесплатное приложение для Мака (Apple Silicon, Metal), которое синтезирует и распознаёт речь локально. Ваш форк `mityasmirnov/VoiceStudio` пока совпадает с оригиналом.
- Приложение отдаёт **API, совместимый с ElevenLabs**: `http://127.0.0.1:3900/elevenlabs`, с таймингами символов (`/with-timestamps`) и распознаванием речи (`/v1/speech-to-text`).
- Поэтому в ANEK. оно подключено как ещё один провайдер `pnpm voice`. Риг, субтитры-караоке и рендер работают как с ElevenLabs.

## Зачем
1. **Черновая озвучка бесплатно.** Можно слушать темп, длину и паузы сценария и сборника до того, как тратить символы ElevenLabs.
2. **Проверка озвучки** (`pnpm voice verify`). Каждая озвученная реплика распознаётся локальным Whisper и сравнивается с текстом. Так ловятся пропущенные и «съеденные» слова, оговорки и выдуманные фразы — и у ElevenLabs тоже.
3. **Потом, возможно, основная озвучка**, если найдётся движок с коммерческой лицензией и нормальным русским. Это и есть «TTS на своём GPU», который был в планах: VoiceStudio умеет отправлять задания на другой компьютер, адрес задаётся в `VOICESTUDIO_URL`.

## Лицензии (важно для публикации)
- Само приложение под **AGPL-3.0**. Мы его не меняем и не распространяем, а обращаемся к нему по HTTP, поэтому на наш код это не влияет.
- **Веса движка по умолчанию (OmniVoice) — CC-BY-NC, то есть не для коммерции.** Поэтому `content/voicestudio.json → "publishable": false`. Такая озвучка помечается `voicestudio-test` и не попадает ни в `posts plan`, ни в `board`, ни в `ig push`.
- Движки с коммерческой лицензией (данные VoiceStudio `docs/licensing/model-license-data.json`):

  | Движок | Лицензия | Примечание |
  |---|---|---|
  | **Qwen3-TTS** (mlx-audio, в том числе VoiceDesign — голос по описанию) | Apache-2.0 | |
  | **CosyVoice3** | Apache-2.0 | |
  | **VoxCPM2** | Apache-2.0 | |
  | Kokoro, Kitten | Apache-2.0 | русского нет |

  Поддержку русского и немецкого проверьте на слух до переключения.
- Если основной голос — такой движок, поставьте `"publishable": true` и впишите `"license": "Qwen3-TTS, Apache-2.0"`. Строку о правах в подписи (`content/disclosure.json`) тогда тоже стоит поправить: сейчас там «платный голос ElevenLabs».
- Каждый файл VoiceStudio несёт водяной знак ИИ. С нашей маркировкой это не конфликтует.

## Установка (делаете вы: это загрузка приложения и моделей, несколько ГБ)
```bash
brew tap debpalash/tap && brew install --cask debpalash/tap/voicestudio
```
Можно поставить и из DMG: [releases](https://github.com/debpalash/VoiceStudio/releases/latest).
1. Откройте приложение → **Model Manager** → поставьте:
   - движок TTS (для пробы — по умолчанию; для публикации — Qwen3-TTS или CosyVoice3);
   - ASR: MLX Whisper large-v3-turbo.
2. Место на диске: модели по 1–4 ГБ. Сейчас свободно около 13 ГБ, ставьте по одной.
3. Проверка: `pnpm voice vs-voices --provider voicestudio` должен показать хотя бы `default`.

## Команды
```bash
pnpm voice vs-voices --provider voicestudio                 # профили голосов в приложении
pnpm voice assign muzhik ru <voice_id> --provider voicestudio   # кукла → профиль (content/voicestudio.json)
pnpm voice preview muzhik --locale ru --provider voicestudio    # out/voice-preview/muzhik.ru.vs.mp3
pnpm voice run --compilation ru-s40012a1a --provider voicestudio        # смета
pnpm voice run --compilation ru-s40012a1a --provider voicestudio --yes  # черновая озвучка
pnpm voice verify --compilation ru-s40012a1a [--max-wer 0.2]   # сверить озвучку с текстом (любого провайдера)
```
- Голоса кукол: в приложении *Voice design* — опишите голос словами из `bible.voiceBrief` куклы, сохраните профиль и назначьте его через `assign`. Пока профиль не назначен, черновик озвучивается голосом `default`.
- Смех в конце: локальные движки не понимают тег `[laughs]`, поэтому им отправляется просто «Ха-ха-ха!».
- **Черновик не коммитить в публикацию.** Когда придёт платная озвучка (`pnpm voice run --paid …`), реплики с `voicestudio-test` переозвучатся сами, как и `elevenlabs-free`.
- Результат `verify`: `out/voice-verify/<время>.json` (текст, что услышано, WER). Код выхода 1, если есть подозрительные реплики.
