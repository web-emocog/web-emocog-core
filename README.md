# EmoCog — web-emocog-core

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-43853d.svg)](https://nodejs.org/)
[![Backend](https://img.shields.io/badge/backend-Express%204-000000.svg)](apps/api)
[![Database](https://img.shields.io/badge/db-PostgreSQL-336791.svg)](apps/api/migrations)

**EmoCog** — веб-платформа для когнитивных исследований. Она снимает мультимодальные сигналы прямо в браузере участника (взгляд, моргания, пульс, эмоции, поза и время реакции), агрегирует их, прогоняет контроль качества (QC) и сохраняет на сервере, а исследователю даёт конструктор протоколов, приглашения, AOI-аналитику и экспорт.

Вся «тяжёлая» обработка (ML, rPPG, gaze-tracking) выполняется **на клиенте, в браузере**, без выгрузки сырого видео/аудио на сервер — наружу уходят только агрегированные метрики.

---
# Итоги аудита
https://docs.google.com/spreadsheets/d/1UtDw5Ra3S853evBQ6UfU6VtNPZ5VUmilYZIX2vgjOYs/edit?usp=sharing

Самые критичные проблемы, обязательные к исправлению в ближайшее время, вынесены в issue

Аудит безопасности и отказоустойчивости: [состав отдельной поставки и свежие проверки](docs/reports/2026-10-27-audit-release-candidate.md).
[Локальная сверка 239 замечаний](docs/reports/2026-10-26-backlog-status.json) и
[оставшиеся сложные задачи](docs/reports/2026-10-26-complex-backlog.md) не означают,
что все замечания закрыты или изменения уже развёрнуты на production.

[#186: отказ добора из-за технических 40 мс статичного JPEG](docs/reports/2026-11-30-issue186-still-image-timing.md):
подсчёт декодированных кадров и повторная проверка старого кеша без замены
стимулов и ослабления ограничений на анимацию.

[Повторный ingest 422 на длинном протоколе, 30 ноября](docs/reports/2026-11-30-ingest-diagnostics.md):
безопасная локальная диагностика отказа, сохранность пакета и проверки длинных
сессий. После получения JSON причина подтверждена:
[исправление main list A и границ фиксаций](docs/reports/2026-11-30-main-list-a-valid-time-ingest.md).

[B04–B06: локально исправленные ошибки угла плеч и VPC](docs/reports/2026-11-06-b04-b06-metric-corrections.md):
версии метрик, исключение заглушек и пустых проб, учёт разрывов наблюдений,
результаты технических проверок и оставшиеся методические ограничения.

## Содержание

1. [Возможности](#возможности)
2. [Нововведения спринтов 1-2](#нововведения-спринтов-1-2)
3. [Роли пользователей](#роли-пользователей)
4. [Архитектура](#архитектура)
5. [Технологический стек](#технологический-стек)
6. [Структура репозитория](#структура-репозитория)
7. [Быстрый старт](#быстрый-старт)
8. [Конфигурация](#конфигурация)
9. [REST API](#rest-api)
10. [База данных и миграции](#база-данных-и-миграции)
11. [Браузерный ML и сигнальные модули](#браузерный-ml-и-сигнальные-модули)
12. [Тестирование](#тестирование)
13. [Деплой](#деплой)
14. [Безопасность и приватность](#безопасность-и-приватность)
15. [Документация](#документация)
16. [Разработка и ветвление](#разработка-и-ветвление)
17. [Лицензия](#лицензия)

---

## Возможности

- **Конструктор экспериментов** — пошаговый билдер протоколов (блоки, стимулы, метрики, QC, аналитика) с сохранением JSON-определения.
- **Приглашения по коду** — участник заходит по ссылке `run_new.html?code=...` без регистрации.
- **Precheck и калибровка** — проверка камеры/освещения/позы перед запуском тестов.
- **Test Hub** — задания, которые участник проходит явно; gaze, blinks/PERCLOS, rPPG/BPM, emotion и body pose при этом работают фоново всю измерительную сессию:
  | Тест | Что измеряет |
  | --- | --- |
  | **RT** | время реакции (go/no-go) |
  | **Tracking** | слежение взглядом (gaze) |
  | **VPC** | visual paired comparison |
  | **Visuospatial** | зрительно-пространственный тест (рисование) |
- **Контроль качества (QC)** — серверная оценка валидности сессии (`valid` / `borderline` / `invalid`) с причинами брака.
- **Proxy-метрики** — производные индексы вовлечённости, стресса, качества восприятия, emot-cog.
- **Аналитика и экспорт** — session/group AOI-метрики, heatmap, QC, snapshot-based выгрузка в CSV/JSON без demo fallback.
- **RBAC и мультиарендность** — изоляция данных по организациям, роли `admin / PI / researcher / analyst / assistant / developer / respondent`.

---

## Нововведения спринтов 1-2

Этот release candidate объединяет защищённую серверную ветку с UX и
frontend-частью AOI/analytics из commit `530d7c2` (`update-from-wec-alfa`).
Новый дизайн S1-04 намеренно не переносился: сохранены текущая визуальная система
и пользовательский путь из ветки Ани. Из её commit не переносились отключение
auth guard, доверие к staff JWT в `localStorage` и demo fallback аналитики.

### Session runtime и typed transport

- Введена единая state machine: `idle -> instructions -> running ->
  paused/error -> finishing -> completed`.
- Пауза разрешена только на инструкции и завершается явным действием участника.
  Во время измерительного задания пауза запрещена.
- Качественные ошибки (освещение, поза, FPS, окклюзия) отделены от технических
  (камера, ML-модуль, сеть, ingest). Активные ошибки контролируются всю сессию.
- Повторяется не весь протокол, а только явно невалидный block/trial. Причина и
  количество повторов показываются после блока, не прерывая активное испытание.
- Reload восстанавливает checkpoint; незавершённый в момент reload блок считается
  невалидным и ставится в очередь повтора.
- Оставлен один сетевой transport: versioned `session_feature.v1` в `POST /ingest`.
  Legacy batch transport и автоматические промежуточные выгрузки удалены.
- `finishSession` идемпотентен. Повтор с тем же `Idempotency-Key` не создаёт
  features/QC/proxy повторно; активный блок или очередь обязательных повторов
  не позволяют завершить сессию.
- На финальном экране останавливаются камера и измерительные модули, после чего
  выполняется одна итоговая выгрузка.

### RT

- RT работает как явное когнитивное задание; сигнал и его агрегаты передаются
  через общий typed session transport.
- Сохранены keyboard/click ответы. Реакция по движению мыши включается только
  явным режимом `pointer-intent`, а не глобально для всех протоколов.
- `pointer-intent` использует минимальную амплитуду, dwell/debounce, защиту от
  micro-tremor и одно событие на trial. Синтетические события не принимаются.
- Web task IDs нормализуются в contract Python-анализатора; при его недоступности
  ingest не падает, а возвращает технический статус `analyzer_unavailable`.
- Спорное решение: движение мыши нельзя считать реакцией в стратегиях или
  обычных анкетах без явного дизайна задания. Режим выбирается протоколом.
- До научной приёмки нужен benchmark на реальных мышах и touchpad: latency,
  false-positive tremor rate, omission rate и согласование click vs pointer.

### Gaze on target

- MediaPipe Face/Iris landmarks используются как открытая браузерная основа;
  модельные assets хранятся на application origin, без runtime-загрузки с CDN.
- Калибровочные target coordinates берутся из `getBoundingClientRect()` и
  `visualViewport`. Панель вкладок/адресная строка не входят в content viewport,
  поэтому координаты страницы не смешиваются с координатами физического экрана.
- Signal pipeline разделён на `raw`, `corrected` и `display`. Display smoothing
  больше не подаётся обратно на вход и не создаёт запаздывающий дубликат траектории.
- Iris features, head pose и head translation оцениваются отдельно. Естественные
  движения головы допускаются, а выход из калибровочного распределения блокируется
  confidence/OOD gate вместо рисования заведомо неверной точки.
- Prediction target-blind: положение текущей фигуры не используется для
  подтягивания gaze point к ожидаемой цели.
- Калибровочная коррекция оценивается LOOCV, а validation остаётся независимой.
  Сохраняются baseline-versus-new показатели и причины отбраковки.
- Heatmap строится по фактическим валидным gaze samples отдельно для каждого
  stimulus/presentation, а не по координатам интерфейсных targets.
- До научной приёмки обязателен benchmark минимум на 5 участниках и 2 ноутбуках:
  accuracy в градусах/пикселях, precision/jitter, latency, head-motion robustness,
  off-screen specificity и baseline comparison.

### Blinks и PERCLOS

- Blink detection работает с начала непрерывного измерения до teardown, а не
  только во время precheck или калибровки.
- Сохраняются общее количество, duration, amplitude, opening speed, incomplete
  blink признаки и PERCLOS по окну наблюдения.
- Калибровочные samples и whole-session aggregates разделены, чтобы precheck не
  обнулял итоговые показатели.
- PERCLOS и blink dynamics являются исследовательскими индикаторами, но не
  медицинским диагнозом. Нужна проверка относительно размеченного видео при
  разных очках, освещении, частоте кадров и частичных окклюзиях.

### rPPG / BPM, эмоции и поза

- BPM/rPPG, emotion/FACS, head pose и движение корпуса работают фоново всю
  измерительную сессию. Они не отображаются как отдельные задания Test Hub.
- Удалён standalone BPM block, который создавал ложный soft lock и требовал
  повтор уже успешно завершённого блока.
- Body posture summary считается по whole-session accumulator даже после
  ограничения числа хранимых samples.
- Quality detector использует sustained thresholds: краткое движение головы или
  единичный FPS drop не бракуют trial; длительная проблема фиксируется с интервалом.
- Нужна отдельная real-device проверка BPM/emotion/body pose на разных тонах кожи,
  освещении, камерах, очках и фоновых движениях. Сырые кадры на сервер не уходят.

### AOI и конструктор протоколов

- AOI поддерживает rectangle и polygon в normalized coordinates, versioned schema
  и привязку к конкретному stimulus/block/presentation.
- Geometry проверяется на клиенте и сервере: диапазон координат, пустая область,
  duplicate IDs, self-intersection, интервалы и версия контракта.
- AOI сериализуется в protocol definition и восстанавливается без потери данных.
- В конструктор интегрированы AOI editor, stimulus preview, импорт протокола и
  серверная уникальность имени протокола внутри проекта.
- До приёмки нужен researcher walkthrough: создать AOI, сохранить, перезагрузить,
  опубликовать, пройти invitation и увидеть метрики именно этой presentation.

### Analytics, heatmap и export

- Добавлены production endpoints `/analytics/v1/*`: filter options, immutable
  snapshots, session/group metrics, AOI, heatmap, comparison readiness и export.
- Group metrics используют participant-equal aggregation; участник с большим
  числом samples не получает больший вес автоматически.
- Ноль отделён от отсутствующих данных. QC, missingness и device composition
  возвращаются явно; confidence interval не создаётся при недостаточном N.
- CSV/JSON export поддерживает `summary`, `long` и `both`, содержит dictionary,
  provenance, snapshot/dataset hash и нейтрализацию spreadsheet formulas.
- Analytics UI из ветки Ани подключён к реальному API. Demo fixture доступна
  только в явном localhost preview и не подменяет production результаты.
- Level 2 модели/интерпретации не включаются до утверждения исследовательского
  метода и минимального размера выборки.

### Stimuli и конвертация PDF/PPT/PPTX

- Реализован `POST /stimuli/convert`, которого не было за frontend-кнопкой Ани.
- Формат проверяется по расширению и binary signature до запуска конвертера.
- Размер, число страниц, timeout и concurrency ограничены. Для обработки нужны
  LibreOffice и Poppler; каждая страница становится server-owned image stimulus.
- Временные файлы очищаются, `content_path` не принимается от клиента, absolute
  path и `..` не могут выйти за `UPLOADS_ROOT`.
- Перед production нужны smoke tests PDF/PPT/PPTX с кириллицей, embedded fonts,
  прозрачностью, крупными файлами, повреждёнными архивами и timeout конвертера.

### Backend, роли и безопасность

- Browser staff auth переведён на `HttpOnly` cookie + CSRF. Bearer JWT оставлен
  для внешних API-клиентов и не сохраняется login UI в `localStorage`.
- Введена матрица `role x operation x own/foreign tenant`. Project/organization
  memberships обязательны; platform-wide scope доступен только platform-admin.
- Invitation code после consent обменивается на короткоживущий ingest token,
  связанный с session + invitation + project + protocol. Mismatch возвращает `409`.
- Admission атомарно резервирует `used_runs` и создаёт immutable placeholder
  session. Параллельные запросы не превышают `max_runs`; повтор той же session
  идемпотентен.
- Session/features/QC/proxy записываются транзакционно с lock/rollback. Ingest
  использует allowlist schema, PII/unknown-field rejection, body/depth/array
  limits, route-specific CORS/rate limits и безопасные server-owned paths.
- Hard-coded admin bypass удалён; bootstrap platform-admin выполняется отдельной
  операционной командой `npm run admin:bootstrap`.
- API/import-derived значения экранируются в researcher/developer UI; закрыты
  найденные persistent-XSS sinks.

### Принятые спорные решения

| Случай | Текущее решение | Что ещё требуется |
| --- | --- | --- |
| Участник дал consent, но закрыл вкладку | Admission учитывается в `used_runs`; автоматического возврата квоты нет, чтобы не допустить oversubscription и поздний двойной ingest | утвердить retention/monitoring abandoned sessions |
| Invitation в URL | после admission код удаляется через `history.replaceState`; referrer закрыт | для усиления privacy перейти на server-side HttpOnly participant session |
| Ошибка качества внутри trial | trial завершается, затем показывается причина и назначается точный повтор | UX-приёмка формулировок и порогов QC |
| Краткое движение головы/FPS drop | не бракует trial без sustained threshold | подобрать thresholds на реальных устройствах |
| Off-screen/низкая confidence gaze | sample отбрасывается, точка не притягивается к target | измерить specificity и missingness |
| Недостаточный N в аналитике | CI/сравнение помечается как недоступное, значение не выдумывается | утвердить minimum-N policy |

### Проверено и осталось проверить

Исторические результаты release candidate от 2026-08-07 (не результаты
текущей ветки; актуальный статус смотрите в GitHub Actions и датированных отчётах):

- API unit/security/contracts: `150/150`.
- PostgreSQL integration: `14/14`, включая rollback, token mismatch, tenant
  isolation и 20 параллельных admission requests при `max_runs=5`.
- Researcher + participant Chromium E2E: `15/15`.
- Production analytics Chromium E2E: `4/4`.
- HTTP contracts: `5 passed`, `1 skipped`; privileged path пропущенного сценария
  покрыт PostgreSQL integration test.
- Все 14 миграций: чистая БД `up -> down -> up`.
- PDF/PPTX smoke, JS/MJS/JSON syntax, TypeScript и dependency audit проходят;
  известных npm vulnerabilities нет.

Автотесты не заменяют следующие release gates:

1. Real-device benchmark gaze, blink, RT, BPM, emotion и body pose.
2. Load test, multi-instance rate limiter, durable object storage и мониторинг.
3. Backup/restore drill, incident runbook, secret/SAST/dependency scans в CI.
4. Независимый DOM-XSS/CSP review legacy researcher UI.
5. Формальная приёмка ответственного и тимлида после зелёного CI.

Подробный аудит: [docs/reports/2026-08-07-s1-s2-integration.md](docs/reports/2026-08-07-s1-s2-integration.md).

---

## Роли пользователей

| Роль | Интерфейс | Действия |
| --- | --- | --- |
| **Исследователь** | [apps/web/researcher.html](apps/web/researcher.html) | организации, проекты, протоколы, приглашения, стимулы, аналитика, экспорт |
| **Участник** | [apps/participant-web/](apps/participant-web/) | прохождение протокола по коду приглашения: precheck, калибровка, Test Hub |
| **Разработчик** | [apps/web/developer.html](apps/web/developer.html) | отладочные RT/BPM-тесты, проверка алгоритмов |

---

## Архитектура

```mermaid
flowchart TB
  subgraph clients [Браузер]
    R[Researcher UI<br/>apps/web]
    P[Participant UI<br/>apps/participant-web]
    D[Developer tools]
    subgraph ml [Браузерный ML]
      GAZE[Gaze + MediaPipe]
      RPPG[rPPG / BPM engine]
      EMO[Emotion / FACS]
    end
  end

  subgraph edge [Прокси]
    NG[nginx<br/>статика + /api]
  end

  subgraph backend [Node.js API :3000]
    EX[Express app]
    AUTH[JWT + RBAC]
    QC[QC aggregator]
    PROXY[Proxy-метрики]
  end

  PG[(PostgreSQL<br/>JSONB)]
  FS[uploads/stimuli]

  P --> GAZE & RPPG & EMO
  R -->|HttpOnly staff cookie + CSRF| NG
  P -->|invitation code| NG
  D --> NG
  NG -->|/api/*| EX
  EX --> AUTH --> QC --> PROXY
  EX --> PG
  EX --> FS
```

### Поток данных участника

```mermaid
sequenceDiagram
  participant Res as Исследователь
  participant API as REST API
  participant Part as Участник (браузер)
  participant DB as PostgreSQL

  Res->>API: POST /protocols (определение)
  Res->>API: POST /invitations (код)
  Res-->>Part: ссылка run_new.html?code=public_code
  Part->>API: GET /invitations/by-code/:public_code
  API-->>Part: определение и immutable invitation code
  Note over Part: precheck, калибровка, тесты, ML в браузере
  Part->>API: POST /invitations/by-code/:code/ingest-token
  API-->>Part: JWT, bound to session + invitation + project
  Part->>API: POST /ingest (typed SessionFeature + Bearer token)
  API->>API: strict schema/PII validation → QC → proxy-метрики
  API->>DB: одна транзакция: session, features, QC, proxy
  Res->>API: POST /analytics/v1/snapshots
  Res->>API: GET /analytics/v1/... + snapshot_id
  API-->>Res: AOI, heatmap, QC, export
```

Подробнее — [docs/architecture.md](docs/architecture.md).
Lifecycle сессии и версионированные контракты — [docs/api/session-runtime-v1.md](docs/api/session-runtime-v1.md).
Матрица ролей и tenant scope — [docs/api/authorization-matrix-v1.md](docs/api/authorization-matrix-v1.md).
Методические основания gaze/blink/body — [docs/research/gaze-blink-body-methods.md](docs/research/gaze-blink-body-methods.md).

---

## Технологический стек

| Слой | Технологии |
| --- | --- |
| **Backend** | Node.js ≥22, Express 4, PostgreSQL (`pg`, без ORM), JWT/cookie auth, `bcryptjs`, `express-validator`, `multer`, `node-pg-migrate`, `cors`, `dotenv`; LibreOffice + Poppler для PDF/PPT/PPTX |
| **Frontend** | статический HTML/JS/CSS, ES-модули, **без сборщика**; same-origin `/api` в production, loopback API на 3000 локально |
| **Браузерный ML** | MediaPipe (Face Mesh / Iris), собственные движки rPPG и emotion/FACS |
| **Оффлайн-анализ** | Python (`rt_component-` — разбор RT-логов; `Audio_detection` — голосовые биомаркеры) |
| **Тесты** | `node --test` (API), Playwright (e2e/контракт) |

---

## Структура репозитория

```
web-emocog-core/
├── index.html                 # редирект → apps/web/index.html
├── apps/
│   ├── api/                    # Node.js REST API
│   │   ├── server.js           #   каноническая точка входа → app.js
│   │   ├── config/             #   загрузка env/конфига
│   │   ├── middleware/         #   cookie/bearer auth + RBAC
│   │   ├── analytics/          #   snapshot-based AOI analytics/export
│   │   ├── security/           #   permissions, schemas, HTTP hardening
│   │   ├── stimuli/            #   безопасная конвертация документов
│   │   ├── routes/             #   эндпоинты
│   │   ├── migrations/         #   node-pg-migrate
│   │   ├── qc/                 #   агрегатор контроля качества
│   │   ├── proxy_metrics/      #   контракт/доступ/репозиторий proxy-метрик
│   │   ├── rt/                 #   серверный разбор RT-фич
│   │   ├── schemas/            #   JSON-схемы (rt_features.v1)
│   │   └── tests/              #   unit / contract тесты
│   ├── web/                    # UI исследователя и разработчика
│   │   ├── researcher.html     #   консоль исследователя
│   │   ├── researcher-*.js     #   модули консоли (core/builder/analytics/...)
│   │   └── developer.html
│   ├── participant-web/        # UI участника + браузерный ML
│   │   ├── run_new.html        #   вход по ?code=
│   │   ├── mvp_with_precheck_1-updated.html  # полный flow
│   │   └── js/                 #   gaze-tracker, emotion, qc-metrics, web-page, ...
│   ├── researcher-web/         # app-shell + конвертер (Python)
│   ├── shared/                 # общий JS (rt-registry.js)
│   └── autotests/              # Playwright-тесты
├── lib/
│   └── rppg_alg_qc_test_web_alg_test_v10/   # rPPG/BPM движок (ES-модули)
├── rt_component-/              # Python RT-анализ (оффлайн)
├── Audio_detection/            # ядро голосовых биомаркеров (standalone)
├── deploy/                     # nginx, production rollout, backup и smoke scripts
├── docker/                     # production Dockerfiles API и frontend
├── docs/                       # architecture.md, api/
├── ml/, packages/, db/, scripts/   # дополнительные модули и инструменты
└── LICENSE                     # Apache-2.0
```

> Репозиторий организован как монорепо **без workspace-тулинга** — у каждого приложения свои зависимости. Production-контейнеры и процедуры выпуска находятся в `docker/` и `deploy/production/`.

---

## Быстрый старт

### Локальный запуск: БД, API и frontend

Один `python3 -m http.server` запускает только статику. Для входа, загрузки
стимулов, публикации и прохождения приглашения обязательно нужны API и БД.
Команды ниже выполняются из корня `web-emocog-core`, а не родительской папки.
Используйте отдельную локальную БД, не production credentials.

Требования: Node.js **22+**, npm, Python **3.10+**, PostgreSQL **16**
(версия CI) или Docker с запущенным daemon, современный браузер и камера.
FFmpeg/ffprobe нужны для media validation, thumbnails и video posters;
LibreOffice (`soffice`) и Poppler (`pdfinfo`, `pdftoppm`) для PDF/PPT/PPTX.
Например, на macOS: `brew install node@22 python ffmpeg libreoffice poppler`.
Проверьте `node --version`: установленный `node@22` должен быть доступен в PATH.

#### 1. Запустить отдельную PostgreSQL

Если БД ещё нет, пример с Docker (пароль ниже только для локальной разработки):

```bash
docker run --detach --name wecog-local-db \
  --publish 127.0.0.1:5432:5432 \
  --env POSTGRES_USER=wecog \
  --env POSTGRES_PASSWORD=wecog-local-only \
  --env POSTGRES_DB=emocog_local \
  --volume wecog-local-db:/var/lib/postgresql/data \
  public.ecr.aws/docker/library/postgres:16.10-alpine@sha256:029660641a0cfc575b14f336ba448fb8a75fd595d42e1fa316b9fb4378742297

docker exec wecog-local-db pg_isready -U wecog -d emocog_local
```

Дождитесь `accepting connections`. При следующих запусках используйте
`docker start wecog-local-db`, не создавайте контейнер заново.
Volume сохраняет данные после остановки. Не удаляйте volume для перезапуска.
Если порт 5432 занят, выберите другой host port и измените `DATABASE_URL`.
Для установленной без Docker PostgreSQL используйте свою локальную БД и роль.

#### 2. Настроить и запустить API

```bash
cd apps/api
test -f .env || cp .env.example .env
npm ci
openssl rand -base64 48
```

В `apps/api/.env` задайте следующие значения; вместо placeholder JWT вставьте
сгенерированный секрет. Не перезаписывайте существующий `.env` и не коммитьте его.

```dotenv
DATABASE_URL=postgres://wecog:wecog-local-only@127.0.0.1:5432/emocog_local
NODE_ENV=development
HOST=127.0.0.1
PORT=3000
JWT_SECRET=<generated-local-secret>
FORCE_HTTPS=false
TRUST_PROXY_HOPS=0
CORS_ORIGINS=http://127.0.0.1:4173
UPLOADS_ROOT=./uploads
```

`FORCE_HTTPS=false` допустим только локально. `UPLOADS_ROOT` сохраняет бинарные
стимулы отдельно от БД: для переноса/резервной копии нужны **и БД, и uploads**.
Сохраняйте настройки FFmpeg/конвертера из `.env.example`, меняя пути при необходимости.

```bash
# Всё ещё из apps/api; применять только к выбранной локальной БД.
npm run migrate:up
npm start
# Альтернатива для авто-перезапуска: npm run dev
```

В другом терминале проверьте оба endpoint:

```bash
curl --fail http://127.0.0.1:3000/health
curl --fail http://127.0.0.1:3000/ready
```

`/health` проверяет процесс; `/ready` должен вернуть HTTP 200 и подтверждает
доступ к БД. Оставьте терминал API работающим.

#### 3. Создать первый локальный staff-аккаунт

В новом терминале из `apps/api` (bash/zsh), только для новой локальной установки:

```bash
printf 'Local admin email: '
read -r BOOTSTRAP_ADMIN_EMAIL
printf 'Local admin password (at least 12 characters): '
read -r -s BOOTSTRAP_ADMIN_PASSWORD
printf '\n'
export BOOTSTRAP_ADMIN_EMAIL BOOTSTRAP_ADMIN_PASSWORD
npm run admin:bootstrap
unset BOOTSTRAP_ADMIN_EMAIL BOOTSTRAP_ADMIN_PASSWORD
```

Пароль вводится скрыто и не попадает в командную историю. Bootstrap создаёт
platform-admin; для существующего email меняет роль/пароль и отзывает старые
сеансы, поэтому не запускайте его для чужого аккаунта. Публичная регистрация
создаёт `respondent`, а не исследователя.

#### 4. Запустить frontend и опубликовать протокол

В отдельном терминале **из корня репозитория**:

```bash
python3 -m http.server 4173 --bind 127.0.0.1
```

- Вход: [http://127.0.0.1:4173/apps/web/developer/login.html](http://127.0.0.1:4173/apps/web/developer/login.html).
- Кабинет: [http://127.0.0.1:4173/apps/web/researcher.html](http://127.0.0.1:4173/apps/web/researcher.html).
- Участник: `http://127.0.0.1:4173/apps/participant-web/run_new.html?code=<CODE>`.

В **пустой БД** сначала нужна организация: войдите созданным локальным
platform-admin, откройте кабинет исследователя по ссылке выше (без hash)
и выполните в browser console этой страницы:

```javascript
await apiPost('/organizations', { name: 'Local lab', slug: 'local-lab' });
location.reload();
```

Это обычный авторизованный API-вызов с cookie/CSRF, не обход прав.
Делайте его только один раз; повторный slug возвращает `409`.
После этого создайте проект, протокол и опубликуйте его. Для отдельных исследователей
администратор выдаёт organization/project membership через страницу
`apps/web/developer/accounts.html`; одной роли `researcher` недостаточно.
Открывайте **новую ссылку из этой локальной БД**: код с production или
другой установки здесь не работает. Разрешите камеру на participant-странице.
Не смешивайте `localhost` и `127.0.0.1`: это разные browser origins для cookie
и CORS. Для одновременной проверки разных аккаунтов нужны отдельные browser
profiles/contexts, а не две вкладки с общей cookie.

На loopback frontend автоматически обращается к API на том же hostname,
порту **3000**, без `/api`. На production используется same-origin `/api`.
Не нужно сохранять JWT в `localStorage`; staff-вход использует HttpOnly cookie
и CSRF. Удалите только устаревший `emocog_api_base`, если ранее вручную
настраивали другой API. Login не доверяет этому storage override.

#### 5. Клавиши и повторная публикация

В таблице проб доступны **ЯЧБЮ / ZX,.**, **СМИТЬ / CVBNM** и
**«Выбрать свою кнопку»**. Нажмите клавишу, проверьте пару раскладок и нажмите
«Сохранить». Для нескольких проб отметьте строки и используйте массовое назначение.
Затем сохраните таблицу и опубликуйте протокол. Привязка использует физический
`KeyboardEvent.code`; смена раскладки не меняет ответ. Системные сочетания,
Tab/Escape и функциональные клавиши не назначаются.
Стандартные инструкции и распознанные команды ответа в авторском RU/EN тексте
подставляют выбранные клавиши автоматически. Писать `{response}` не требуется;
старый маркер остаётся совместимым. Несвязанный авторский текст сохраняется.

Промежуточные результаты отправляются на API каждые 30 секунд, между блоками и
после восстановления сети. Последняя принятая копия доступна в аналитике при
включении незавершённых сессий; это не архив всех сырых отсчётов и не гарантия
нулевой потери в офлайне. В новых публикациях применяются дополнительные QC
правила из конструктора. Жёсткая остановка сохраняет результат после текущей
пробы и помечает протокол прерванным. Базовые проверки остаются включены.
Диагностика различает ошибки хранилища, сети, доступа и формата данных.
Подробности и ограничения: `docs/api/session-runtime-v1.md`.

После миграции **18** повторная публикация сохраняет ссылку из карточки протокола
и увеличивает номер публикации. Черновик не меняет опубликованный вариант.
Начатая сессия сохраняет свою версию и стимулы; для проверки новой публикации
откройте ту же ссылку в отдельном приватном окне. Исторические version-specific
коды не переписываются. Подробнее: [контракт публикации](docs/api/protocol-persistence-v1.md).

#### 6. Проверить фотодиод

В конструкторе, на шаге контроля качества, включите **«Квадрат для
фотодетектора (временная функция)»**, опубликуйте протокол и откройте его
ссылку в новом приватном окне. Уже начатая сессия сохраняет прежние настройки. Квадрат должен быть
скрыт до эксперимента, при precheck/калибровке и после завершения.
Выключенный протокол не должен выдавать импульсы. Участник не переопределяет
настройку опубликованного протокола через `?photodiode=1`.
Опция не означает аппаратную валидацию времени; нужна проверка физическим датчиком.

#### Если запуск не работает

| Ошибка | Что проверить |
| --- | --- |
| `ERR_CONNECTION_REFUSED` | API на 3000 не запущен или браузер обращается к другой установке; проверьте `/health` и `/ready` |
| `426 https_required` | Для локального API нужны `NODE_ENV=development`, `FORCE_HTTPS=false` и перезапуск процесса |
| `503` на `/ready` | PostgreSQL, порт, `DATABASE_URL` и миграции выбранной БД |
| CORS/нет cookie | Точный frontend origin в `CORS_ORIGINS`; используйте один hostname и войдите заново |
| `404` для invitation | Опубликуйте протокол в локальной БД и возьмите новый code; не используйте production-ссылку |
| Не загружаются стимулы | Проверьте API, права аккаунта, сохранность uploads и доступность FFmpeg/ffprobe |

Остановка: Ctrl+C для API/frontend, `docker stop wecog-local-db` для БД.

Для проверки самостоятельной регистрации, подтверждения адреса и приглашений
см. [локальный запуск с тестовой почтой](docs/identity-onboarding.md).
Тестовая почта хранится в приватном каталоге; письма в интернет не отправляются.
Не выставляйте этот Python-сервер в сеть: он раздаёт дерево репозитория,
а не production-safe allowlist. Для LAN/public deployment нужны отдельная
защищённая статика, HTTPS и согласованные CORS, а не `--bind 0.0.0.0`.

> **Важно для ES-модулей:** rPPG-движок в `lib/` подключается как ES-модуль и требует корректного `Content-Type: text/javascript`. Готовый сниппет — [deploy/nginx-snippet-emocog-lib.conf](deploy/nginx-snippet-emocog-lib.conf).

---

## Конфигурация

Переменные окружения API (образец — [apps/api/.env.example](apps/api/.env.example)):

| Переменная | Описание | По умолчанию |
| --- | --- | --- |
| `DATABASE_URL` | строка подключения PostgreSQL | `postgres://...localhost:5432/emocog` |
| `NODE_ENV` | `development` / `production` | `development` |
| `PORT` | порт API | `3000` |
| `JWT_SECRET` | секрет подписи JWT. В `production` **обязателен** (≥32 симв.), иначе API не стартует | dev-fallback |
| `JWT_EXPIRES_IN` | TTL staff-сессии/JWT | `1h` |
| `STAFF_SESSION_COOKIE` | имя `HttpOnly` cookie staff-сессии | `wecog_staff_session` |
| `INGEST_TOKEN_EXPIRES_IN` | TTL participant ingest token | `15m` |
| `FORCE_HTTPS` | отклонить HTTP с `426 https_required` | `true` |
| `CORS_ORIGINS` | точный allowlist browser origins | `https://wecog.ru` |
| `TRUST_PROXY_HOPS` | число доверенных reverse proxy; включать только при закрытом прямом доступе к Node | `0` |
| `AUTH_BODY_LIMIT` / `INGEST_BODY_LIMIT` / `DEFAULT_BODY_LIMIT` | лимиты тела по типу маршрута | `32kb` / `2mb` / `256kb` |
| `AUTH_RATE_LIMIT_PER_MINUTE` / `INGEST_RATE_LIMIT_PER_MINUTE` / `DEFAULT_RATE_LIMIT_PER_MINUTE` | rate limit по типу маршрута | `20` / `120` / `300` |
| `UPLOADS_ROOT` | server-owned корень бинарных файлов | `/var/lib/wecog/uploads` |
| `MAX_UPLOAD_BYTES` | максимальный размер одного файла | `52428800` |
| `MAX_DOCUMENT_BYTES` / `MAX_DOCUMENT_PAGES` | лимиты документа и страниц | `52428800` / `100` |
| `DOCUMENT_CONVERSION_TIMEOUT_MS` / `DOCUMENT_CONVERSION_CONCURRENCY` | timeout и параллелизм конвертации | `45000` / `2` |

Сгенерировать секрет: `openssl rand -base64 48`.

Публичная регистрация всегда создаёт `respondent`. Platform-admin создаётся
отдельной операционной командой `npm run admin:bootstrap`; email-bypass в
HTTP-коде отсутствует.

---

## REST API

Базовый префикс на проде — обычно `/api`. Browser staff использует `HttpOnly` cookie и `X-CSRF-Token` для изменяющих запросов; внешние staff-клиенты могут использовать `Authorization: Bearer <JWT>`. Participant получает отдельный server-issued token, связанный с invitation/session/project/protocol.

| Группа | Префикс | Назначение |
| --- | --- | --- |
| Auth | `/auth` | регистрация, вход, профиль, управление пользователями и доступом developer |
| Organizations | `/organizations` | организации (мультиарендность) |
| Projects | `/projects` | исследовательские проекты |
| Protocols | `/protocols` | JSON-определения сценариев |
| Protocol Drafts | `/protocols`, `save_mode: "draft"` | общие черновики проекта, контроль ревизий; [контракт](docs/api/protocol-persistence-v1.md) |
| Invitations | `/invitations` | коды доступа участников (`/by-code/:code` — публичный) |
| Sessions | `/sessions` | сессии, детали, QC и proxy-метрики |
| Ingest | `/ingest` | единый typed `session_feature.v1` transport (staff или participant token) |
| Export | `/export` | выгрузка CSV |
| Analytics v1 | `/analytics/v1` | filters, immutable snapshots, session/group AOI, heatmap, comparison readiness, CSV/JSON export |
| Experiments | `/experiments` | сводка экспериментов и недавние сессии |
| Stimuli | `/stimuli` | библиотека, server-owned content paths, `POST /stimuli/convert` для PDF/PPT/PPTX |
| Proxy-metrics | `/proxy-metrics` | контракт proxy-метрик v1 (`/schema`) |
| Health | `/health`, `/ready` | проверки живости/готовности (без авторизации) |

Полный справочник эндпоинтов, контракт ingest-payload и описание ролей — [apps/api/README.md](apps/api/README.md).

---

## База данных и миграции

PostgreSQL, схема версионируется через `node-pg-migrate` ([apps/api/migrations/](apps/api/migrations/)). Агрегаты сессий хранятся в JSONB.

```bash
cd apps/api
npm run migrate:up         # применить
npm run migrate:down       # откатить последнюю
npm run migrate:create -- <name>   # создать новую
```

Ключевые таблицы: `users`, `organizations` / `user_organizations`, `projects` / `user_projects`, `protocols`, `invitations`, `sessions`, `events`, `session_features`, `session_qc_summary`, `session_proxy_metrics`, `analysis_snapshots`, `stimulus_folders` / `stimuli`, `developer_access_emails`.

```mermaid
erDiagram
  organizations ||--o{ projects : contains
  projects ||--o{ protocols : has
  protocols ||--o{ invitations : generates
  projects ||--o{ sessions : records
  sessions ||--|| session_features : aggregates
  sessions ||--|| session_qc_summary : qc
  sessions ||--|| session_proxy_metrics : proxies
  projects ||--o{ stimulus_folders : organizes
  stimulus_folders ||--o{ stimuli : contains
```

---

## Браузерный ML и сигнальные модули

| Модуль | Расположение | Назначение |
| --- | --- | --- |
| **Gaze tracker** | [js/gaze-tracker/](apps/participant-web/js/gaze-tracker/) · [README](apps/participant-web/js/gaze-tracker/README.md) | слежение взглядом на MediaPipe Face Mesh / Iris, калибровка |
| **Gaze tests** | [js/gaze-tracker/gaze-tests/](apps/participant-web/js/gaze-tracker/gaze-tests/) · [README](apps/participant-web/js/gaze-tracker/gaze-tests/README.md) | сценарии тестов: tracking, VPC, visuospatial |
| **PreCheck analyzer** | [js/precheck-analyzer/](apps/participant-web/js/precheck-analyzer/) · [README](apps/participant-web/js/precheck-analyzer/README.md) | проверка камеры/освещения/позы перед тестами |
| **Face segmenter** | [js/face-segmenter/](apps/participant-web/js/face-segmenter/) · [README](apps/participant-web/js/face-segmenter/README.md) | сегментация лица/кожи для ROI |
| **rPPG / BPM** | [lib/rppg_alg_qc_test_web_alg_test_v10/](lib/rppg_alg_qc_test_web_alg_test_v10/) · [README](lib/rppg_alg_qc_test_web_alg_test_v10/README.md) | оценка пульса и дыхания из видеосигнала лица |
| **Emotion / FACS** | [js/emotion/](apps/participant-web/js/emotion/) · [Как устроена модель и её коэффициенты](docs/research/emotion-model.md) | извлечение Action Units, классификация выражений лица, валентность/возбуждение |
| **QC-метрики** | [js/qc-metrics/](apps/participant-web/js/qc-metrics/) · [README](apps/participant-web/js/qc-metrics/README.md) | клиентская оценка качества (лицо, взгляд, длительность, FPS) |
| **Audio (опц.)** | [Audio_detection/](Audio_detection/) · [README](Audio_detection/README.md) | отдельное согласие, WebAudio capture, Worker-анализ, QC и агрегаты всей сессии |
| **Multimodal** | [packages/shared/multimodal/](packages/shared/multimodal/) · [README](packages/shared/multimodal/README.md) | синхронизация gaze/emotion/head/body, слои heatmap и UI-независимый renderer |

Сырое видео/аудио **не покидает браузер** — на сервер уходят только агрегированные метрики.

Фоновые модули задаются в конструкторе протокола на шаге QC через
`settings.featureFlags`. Аудио выключено по умолчанию и дополнительно требует
отдельного согласия участника. `gamerMode` не включается автоматически.

---

## Тестирование

### API (unit / contract)

```bash
cd apps/api
npm test                # node --test tests/*.test.js
npm run test:rt-python  # smoke-прогон Python RT-анализатора через stdin
```

### E2E и контрактные (Playwright)

```bash
cd apps/autotests
npm install
npx playwright install   # один раз — браузеры
npm test                 # все сценарии
npm run test:ui          # интерактивный режим
npm run test:api         # контракт API
npx playwright test --config=playwright.analytics.config.ts  # AOI/analytics UI
```

PostgreSQL security/integration suite запускается только на отдельной тестовой БД:

```bash
cd apps/api
S2_TEST_DATABASE_URL=postgres://... node --test tests/s2-postgres.integration.test.js
```

Подробнее — [apps/autotests/README.md](apps/autotests/README.md).

---

## Деплой

Актуальная production-версия: [https://wecog.ru](https://wecog.ru).

Production работает через два неизменяемых Docker-образа. Host nginx завершает
TLS и проксирует web-контейнер на `127.0.0.1:8080`, а `/api` — API-контейнеру
на `127.0.0.1:3000`. API подключается к PostgreSQL только через loopback.

```mermaid
flowchart LR
  Internet --> HOST_NGINX[Host nginx / TLS]
  HOST_NGINX -->|/| WEB[Web container :8080]
  HOST_NGINX -->|/api| API[API container :3000]
  API --> PG[(Host PostgreSQL :5432)]
```

- Каноническая точка входа API: `server.js` (`npm start`).
- Browser runtime публикует только необходимые деревья `lib/`,
  `Audio_detection/browser/*.mjs` и `packages/shared/multimodal/*.mjs`;
  остальные исходники и служебные файлы возвращают `404`.
- Доступ participant к камере/микрофону разрешён только participant-страницам;
  для researcher и остальных страниц действует запрещающая policy.
- Вход участника: `apps/participant-web/run_new.html?code=...`.
- Merge в `main` запускает тесты, публикацию образов, дамп PostgreSQL, снимок
  диска, миграции, deployment и HTTPS-проверки.
- Полный runbook: [docs/operations/CICD_YANDEX_CLOUD.md](docs/operations/CICD_YANDEX_CLOUD.md).

---

## Безопасность и приватность

- **Cookie/bearer auth + RBAC** — browser staff работает через `HttpOnly` cookie и CSRF; доступ изолирован по organization/project memberships.
- **Строгая проверка PII** — ingest-payload с PII, неизвестными полями или
  превышением структурных лимитов отклоняется до записи.
- **Минимизация данных** — сырое видео/аудио обрабатывается локально и не передаётся на сервер.
- **HTTPS** — при `FORCE_HTTPS=true` небезопасные запросы отклоняются с `426`; API не редиректит POST-body или bearer token.
- **Секреты** — в `production` `JWT_SECRET` обязателен; не коммитьте `.env`.
- **Tenant/session integrity** — invitation и session не перепривязываются,
  participant ingest token проверяется по полному tuple, а ingest выполняется
  атомарно.
- **Upload confinement** — клиент не задаёт `content_path`; resolved путь
  обязан оставаться внутри `UPLOADS_ROOT`.

---

## Документация

**Общее**
- [docs/architecture.md](docs/architecture.md) — компоненты и поток данных

**Backend / API**
- [apps/api/README.md](apps/api/README.md) — справочник API, контракт payload, роли

**Участник (participant-web)**
- [PHASE0_README.md](apps/participant-web/PHASE0_README.md) — Фаза 0: инфобез и политика
- [PHASE1_README.md](apps/participant-web/PHASE1_README.md) — Фаза 1: QC, протокол, эмоции
- [PHASE2_README.md](apps/participant-web/PHASE2_README.md) — Фаза 2: ядро API и данные
- [js/web-page/README.md](apps/participant-web/js/web-page/README.md) — модули страницы участника
- [js/gaze-tracker/README.md](apps/participant-web/js/gaze-tracker/README.md) — Gaze Tracker
- [js/gaze-tracker/gaze-tests/README.md](apps/participant-web/js/gaze-tracker/gaze-tests/README.md) — Gaze Tests
- [js/gaze-tracker/gaze-tests/VPC_ATTRIBUTION.md](apps/participant-web/js/gaze-tracker/gaze-tests/VPC_ATTRIBUTION.md) — атрибуция стимулов VPC
- [js/precheck-analyzer/README.md](apps/participant-web/js/precheck-analyzer/README.md) — PreCheck Analyzer
- [js/face-segmenter/README.md](apps/participant-web/js/face-segmenter/README.md) — Face Segmenter
- [js/qc-metrics/README.md](apps/participant-web/js/qc-metrics/README.md) — QC Metrics

**rPPG / BPM**
- [lib/rppg_alg_qc_test_web_alg_test_v10/README.md](lib/rppg_alg_qc_test_web_alg_test_v10/README.md) — обзор движка
- [lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/README.md](lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/README.md) — библиотека `rppg_alg` (POS/CHROM, multi-ROI)

**Аудио**
- [Audio_detection/README.md](Audio_detection/README.md) — голосовые биомаркеры (ядро)
- [Audio_detection/docs/integration_contract_ru.md](Audio_detection/docs/integration_contract_ru.md) — контракт интеграции

**Multimodal**
- [packages/shared/multimodal/README.md](packages/shared/multimodal/README.md) — общий clock, слои heatmap и UI-независимый renderer
- [docs/reports/2026-08-19-s3-02-audio-session.md](docs/reports/2026-08-19-s3-02-audio-session.md) — мини-отчёт S3-02
- [docs/reports/2026-08-19-s3-03-multimodal-map.md](docs/reports/2026-08-19-s3-03-multimodal-map.md) — мини-отчёт S3-03

**Прочее**
- [apps/autotests/README.md](apps/autotests/README.md) — автотесты (Playwright)
- [apps/researcher-web/README_converter.md](apps/researcher-web/README_converter.md) — конвертер протоколов

---

## Разработка и ветвление

- Основная ветка — `main` (прод). Интеграционная — `develop`.
- Фичи разрабатываются в отдельных ветках и вливаются в `develop`, затем `develop` → `main`.
- Все новые PR с исправлениями направляйте в `develop`; перенос в `main`
  выполняет владелец проекта после зелёных проверок. Не отправляйте feature PR
  напрямую в `main`.
- Между `develop` и `main` используйте **Create a merge commit**, не squash/rebase:
  общая история сохраняется и повторная синхронизация не дублирует исправления.
  Если в `main` появился hotfix, сначала включите его обычным merge в `develop`.
- Frontend без сборки: правьте HTML/JS напрямую, проверяйте в браузере.
- Backend: соблюдайте миграции (`node-pg-migrate`) при изменениях схемы; покрывайте новую логику тестами в `apps/api/tests/`.

---

## Проверка FPS И Обработки Кадров

Версии настроек, устойчивый предчек и подготовка мимики описаны в
[профилях обработки сигналов](docs/research/signal-quality-profiles.md).
Повторные измерения и оставшиеся ограничения FPS:
[аудит производительности профилей](docs/reports/2026-11-05-signal-quality-benchmark.md).
Переиспользование кадров, контроль виртуальной камерой и эксперимент GPU:
[замеры повторного использования](docs/reports/2026-11-05-frame-reuse-benchmark.md).
Безопасные правки по аудиту Windows, новая диагностика и ограничения приёмки:
[реализация аудита FPS от 30 ноября](docs/reports/2026-11-30-windows-fps-audit-implementation.md).

Из `apps/autotests` после `npm ci`:

```bash
npx playwright install chromium firefox webkit
npm run typecheck
npm run test:frame-workers
npm run test:fps
```

Эти проверки используют отдельные loopback-серверы и не включают камеру или
микрофон. Занятый тестовый порт считается ошибкой, чужой сервер не переиспользуется.
Полный браузерный suite запускается отдельно командой `npm test`; в CI оба
изолированных набора обязательны для итогового release gate.

Для модельных тестов Chromium/Firefox Linux CI использует Xvfb и программный
Mesa-рендеринг. WebKit на macOS не входит в автоматическую проверку выпуска.
Для изменений камеры, MediaPipe, обработки кадров или совместимости с Safari
запустите **Actions → macOS WebKit checks → Run workflow** и выберите ветку
с правками. Кнопка появится после включения workflow в основную ветку.
`npm run test:vision-gl` предварительно требует WebGL2 и в окне, и в Worker
каждого движка. `WECOG_TEST_HEADED=1` включает headed-режим только тестовой
конфигурации. Такой прогон проверяет корректность, а не аппаратный FPS.

Прохождение функциональных тестов не доказывает 25 FPS на любом компьютере.
Camera publication FPS, analysis FPS и render FPS различаются; счётчик кадров
браузера не является независимым измерением частоты сенсора. Проверка реального
видео описана в [руководстве по reference datasets](docs/research/public-reference-datasets.md),
а состав поставки и ограничения — в [отчёте FPS-кандидата](docs/reports/2026-10-27-fps-release-candidate.md).
Сырые записи лица и датчиков хранятся вне репозитория и не отправляются в CI.

## Готовность Основного Сценария

Проверки загрузчика, версий аналитики и поведения моделей при сбоях графики:
[локальный аудит готовности основного сценария](docs/reports/2026-11-05-production-flow-audit.md).

Следующий этап: [статус аудита записи и аналитики](docs/reports/2026-11-06-recording-data-audit.md),
[проверка на проблемном устройстве](docs/operations/real-device-acceptance.md),
[удаление и восстановление данных](docs/operations/session-data-lifecycle.md),
[экспорт для независимого пересчёта](docs/api/reproducibility-export-v1.md).
Отдельно: [приоритеты пилота из старого аудита](docs/reports/2026-11-06-old-audit-pilot-followup.md).
[Продолжение старого аудита: приглашения и список протоколов](docs/reports/2026-11-07-old-audit-entrypoints-and-workspace.md).
[Продолжение старого аудита: приватность диагностики участника](docs/reports/2026-11-07-old-audit-participant-privacy.md).
[Продолжение старого аудита: уход со страницы и восстановление участника](docs/reports/2026-11-07-old-audit-participant-lifecycle.md).
[Продолжение старого аудита: ошибки подготовки, язык и локальные загрузчики](docs/reports/2026-11-07-old-audit-participant-preparation.md).
[Продолжение старого аудита: диагностика моделей и независимость измерений от уведомлений](docs/reports/2026-11-07-old-audit-model-diagnostics.md).
[Продолжение старого аудита: запасная загрузка моделей и исключённые скрипты участника](docs/reports/2026-11-07-old-audit-classic-model-loaders.md).
Последняя [сквозная локальная проверка и ограничения](docs/reports/2026-11-06-integrated-recheck.md).
[Проверка новых комментариев к #132/#146 и ограничения дыхания](docs/reports/2026-11-07-issue132-146-comments.md).
[Глубокая повторная проверка локального кандидата](docs/reports/2026-11-07-deep-local-recheck.md).

## Лицензия

[Apache License 2.0](LICENSE).
