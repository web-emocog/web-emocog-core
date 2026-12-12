# AGENTS.md: инструкция для ИИ-агентов проекта EmoCog

Актуальность описания: 2026-11-30.

Этот файл задаёт правила работы ИИ-агента во всём репозитории
`web-emocog-core`. Он является инженерной инструкцией, а не заявлением о
медицинской эффективности продукта. Если локальный `AGENTS.md` появится в
подпапке, его более узкие правила применяются внутри этой подпапки вместе с
данным документом.

## 1. Назначение проекта

EmoCog — браузерная платформа для проведения когнитивных и поведенческих
исследований. Исследователь создаёт проект, протокол, стимулы, AOI и приглашение;
участник проходит опубликованный протокол по коду; камера и пользовательский
ввод обрабатываются в браузере; API принимает типизированные агрегаты, выполняет
QC и предоставляет аналитику и экспорт.

Основная продуктовая ценность:

- единый инструмент для создания и проведения мультимодальных исследований;
- обработка видеосигнала на устройстве участника без штатной отправки сырых
  кадров на сервер;
- синхронизация gaze, blinks/PERCLOS, rPPG/BPM, эмоций, позы и RT по одной
  временной шкале сессии;
- контроль качества, повтор только повреждённых заданий и восстановление после
  перезагрузки;
- tenant-scoped кабинет исследователя с AOI, heatmap, аналитикой и экспортом.

Проект не является медицинским изделием, не ставит диагноз и не заменяет
клиническую оценку, лабораторный eye tracker, ЭКГ/контактный PPG,
полисомнографию или валидированную нейропсихологическую батарею.

## 2. Неподлежащие нарушению принципы

1. Сырое видео и сырое аудио не отправляются на API штатным participant flow.
2. Участник проходит только опубликованный протокол; свободный Test Hub допустим
   только в явно авторизованном developer/local preview.
3. Gaze prediction должен быть target-blind: координаты стимула или цели нельзя
   использовать для притягивания предсказания.
4. `raw`, `corrected` и `display` gaze signals нельзя смешивать. Аналитика
   использует валидный `corrected`, UI может использовать `display`.
5. Положение головы является отдельным nuisance/QC/OOD-каналом и не должно
   незаметно заменять движение глаз.
6. Ошибка качества не должна скрыто останавливать активное испытание. Попытка
   завершается, помечается невалидной и повторяется после объяснения причины.
7. Ручная пауза разрешена только на экране инструкции и снимается явной кнопкой.
8. Завершение сессии идемпотентно, а итоговый ingest выполняется через один
   typed transport `POST /ingest`.
9. Invitation, session, protocol и project не перепривязываются по данным
   клиента. Participant token проверяется по полному server-issued tuple.
10. Любой staff-доступ, кроме platform-admin, требует organization и project
    membership. Роль без tenant membership недостаточна.
11. Клиент не задаёт файловый путь. Все пути server-owned и обязаны оставаться
    внутри resolved `UPLOADS_ROOT`.
12. Новая зависимость, модель, датасет или stimulus допускается только после
    проверки открытой лицензии, фиксации версии, источника и attribution.
13. Нельзя описывать proxy-метрику как клинически валидную без отдельного
    протокола, ground truth, статистической проверки и научной приёмки.
14. Ошибки API не должны раскрывать stack trace, SQL, пути сервера, токены,
    invitation code или персональные данные пользователю.

## 3. Источники истины и приоритет информации

При конфликте источников использовать следующий порядок:

1. Фактически подключённый runtime-код и миграции текущей ветки.
2. Версионированные схемы в `packages/shared/contracts/` и схемы аналитики в
   `apps/web/docs/analytics-contract/`.
3. Автоматические тесты, воспроизводимые на текущем commit.
4. `docs/api/`, `docs/reports/` и `docs/research/`.
5. Корневой `README.md` и README отдельных модулей.
6. GitHub Issues, roadmap и проектные договорённости.
7. Старые файлы с суффиксами `new`, `updated`, `phase*` и неиспользуемые
   прототипы.

Не переносить число пройденных тестов из старого отчёта в новый отчёт без
повторного запуска. Не считать строку в README доказательством корректности
алгоритма.

Канонические документы:

| Тема | Источник |
| --- | --- |
| Общая карта и запуск | `README.md` |
| Session lifecycle и transport | `docs/api/session-runtime-v1.md` |
| RBAC и tenant scope | `docs/api/authorization-matrix-v1.md` |
| Secure ingest и threat model | `docs/reports/2026-07-s2-01-secure-ingest.md` |
| Статус спринтов 1–2 и release gates | `docs/reports/2026-08-07-s1-s2-integration.md` |
| Gaze/blink/body методика | `docs/research/gaze-blink-body-methods.md` |
| Лицензии assets и моделей | `docs/THIRD_PARTY_LICENSES.md` |
| Analytics contract | `apps/web/docs/analytics-contract/README.md` |
| API и env | `apps/api/README.md`, `apps/api/.env.example` |
| Версии, доступ и backup стимулов | `docs/stimulus-library-and-responses.md` |

`docs/architecture.md` сейчас слишком краток и частично описывает планируемые
директории. Не использовать его в одиночку для архитектурных решений.

## 4. Состояние продукта

Код спринтов 1–2 собран как release candidate. Реализованы session lifecycle,
typed ingest, RBAC, tenant isolation, AOI, analytics/export, безопасная
конвертация документов и браузерные signal modules. Формальный статус
production-ready не достигнут до закрытия инфраструктурных, независимых
security и real-device scientific gates.

Текущие пользовательские поверхности:

| Поверхность | Канонический вход | Назначение |
| --- | --- | --- |
| Staff login | `apps/web/developer/login.html` | cookie staff auth и CSRF |
| Исследователь | `apps/web/researcher.html` | проекты, протоколы, стимулы, AOI, результаты |
| Участник | `apps/participant-web/run_new.html?code=<CODE>` | вход только по приглашению |
| Полный participant flow | `apps/participant-web/mvp_with_precheck_1-updated.html` | consent, precheck, calibration, protocol, finish |
| Developer tools | `apps/web/developer.html` | изолированные диагностические экраны |
| API | `apps/api/server.js` → `apps/api/app.js` | Express API |

Не делать старые `mvp_with_precheck_1.html`, `app.js`, `tests.js`,
`experimental_task.js` или `server_phase4_updated.js` новыми каноническими
точками входа без отдельной миграции и удаления неоднозначности.
Старый URL `mvp_with_precheck_1.html` только перенаправляет на `run_new.html`
с параметрами приглашения. Nginx использует относительный Location для
переходов по приглашениям, без внутреннего порта или смены схемы.
Не добавлять legacy app/task/precheck/tests/ui или неиспользуемый FaceMaskCollector в
публичный manifest; сборка запрещает и неявные ссылки через список исключений.
Форма, runner и legacy hash в кабинете используют общий parser: некорректный
percent escape не обрушает страницу, вставленный адрес не открывается.

## 5. Структура репозитория

```text
web-emocog-core/
├── apps/api/                 Node.js/Express API, SQL, миграции и tests
├── apps/web/                 researcher/developer static frontend
├── apps/participant-web/     participant UI, browser ML и session runtime
├── apps/autotests/           Playwright E2E/contract tests
├── apps/shared/              shared browser registries
├── apps/researcher-web/      legacy shell и Python converter prototype
├── packages/shared/          versioned JSON Schema и TypeScript declarations
├── lib/rppg_.../             browser rPPG/BPM engine
├── rt_component-/            Python RT post-analysis
├── Audio_detection/          MIT audio core; opt-in session adapter в participant-web/js/audio/
├── docs/                     API, research, licenses и мини-отчёты
├── deploy/                   nginx snippets
├── ml/, packages/ui/, db/    преимущественно заготовки, не runtime source
└── README.md
```

Монорепозиторий не использует npm workspaces и сборщик frontend. У API и
Playwright собственные `package.json` и lockfile. Static frontend загружается
напрямую браузером, поэтому порядок `<script>`, browser cache и MIME для ESM
существенны.

## 6. Архитектура и поток данных

```text
Researcher UI ──cookie + CSRF──> Express API ──SQL──> PostgreSQL
      │                              │
      ├── protocol/AOI/stimuli       ├── analytics snapshots/export
      └── invitation                 └── server-owned uploads

Participant UI
      ├── camera -> one frame pipeline -> face/iris/blink/emotion/rPPG/QC
      ├── pose landmarker -> body movement/QC
      ├── keyboard/pointer -> RT events
      ├── IndexedDB checkpoint/delta chunks
      └── final SessionFeature v1 + participant ingest token -> POST /ingest
```

Participant flow:

1. Участник открывает invitation URL.
2. API только читает существующее приглашение; неизвестный code возвращает 404.
3. Участник подтверждает consent; до admission проверяются запись локального
   checkpoint и читаемая ссылка на восстановление. Незавершённый admission
   возвращает к согласию с теми же ID, а не начинает новую сессию.
4. API атомарно admission-reserves run и выдаёт короткоживущий ingest token,
   связанный с session, invitation, project и protocol.
5. Precheck показывает видео участника и проверяет камеру/условия.
6. Calibration показывает guide; независимая validation не обучает модель.
7. Перед каждым блоком показывается отдельная инструкция; затем начинается
   измерительный trial без ручной паузы.
8. Фоновые модули работают на протяжении измерительной сессии и не являются
   самостоятельными заданиями.
9. Невалидные trial/block повторяются после объяснения, а принятые не теряются.
10. При finish модули и camera tracks останавливаются, строятся агрегаты и
    выполняется один идемпотентный ingest.
11. При сетевой ошибке terminal checkpoint остаётся в IndexedDB и отправляется
    повторно с тем же `Idempotency-Key`.

HTTP 200/201 без канонического подтверждения тех же session/lifecycle/finish-key
не считается успешным ingest. Не заменять нечитаемый прежний checkpoint пустой
сессией и не очищать его при ошибке восстановления. Зависшие локальные/сетевые
операции должны иметь deadline; компактный fallback явно отмечает пропуски.
Checkpoint и итоговый пакет сохраняют полный QC summary с накопленными счётчиками
и признаком непрерывности истории. После reload проценты и analysis FPS считаются
по восстановленным счётчикам, без времени закрытой страницы; неполная история
не может стать успешной новой проверкой. Пространственная точность взгляда
после прерывания требует отдельной проверки, а не переноса старой оценки.
Отказ durable checkpoint перед предъявлением не разрешает показать незаписанную
пробу. При аварийном прекращении runner закрывает активный блок и очередь повторов,
помечает protocolTermination и непоказанное предъявление как interrupted, затем
доставляет ранее принятые результаты без объявления полного прохождения.
Compact missingness сохраняется между reload/save; fallback хранит исходную
primaryRevision для условной очистки. Неизвестную legacy-ревизию нельзя заменять
текущей ревизией чужого/конкурентного writer.

Уход участника обрабатывать через `pagehide`, не полагаясь на `beforeunload`.
Остановить захват, таймеры и обработчики; не считать уход завершением и не
резервировать final delivery. Возврат активной страницы из истории требует
штатного восстановления и новой подготовки камеры, а не продолжения старой
пробы. Если контрольную точку записать не удалось, не перезагружать страницу
автоматически: оставить скачивание имеющихся данных и явный повтор.
Финальный экран при сохранённом документе должен сохранять скачивание и
повтор отправки с прежним пакетом и ключом. Освобождение камеры и микрофона
не должно ждать очереди обработки уже собранных измерений.

Техническое отклонение подготовки камеры/моделей или продолжения после shell
не должно превращаться в пустой экран или unhandled rejection. Использовать
единый путь остановки и панель восстановления: данные не очищаются, finish
не вызывается, повторная загрузка требует явного действия и успешного
checkpoint. Штатный отказ доступа к камере остаётся повторяемым пречеком с
локализованной подсказкой без исходного текста исключения.
Языком участника управляет один app-модуль; не добавлять параллельный inline
обработчик или отложенные повторные setLanguage, способные вернуть старый язык.

## 7. Session runtime

Канонический код находится в `apps/participant-web/js/session-runtime/`.

State machine:

```text
idle -> starting -> instruction -> running -> instruction -> ...
                         │             │
                         v             v
                       paused      quality_error / technical_error
                         │             │
                         └-------> instruction или running по правилам state

instruction -> finishing -> completed
```

Основные файлы:

| Файл | Ответственность |
| --- | --- |
| `session-state-machine.mjs` | состояния, issue, repeat queue, finish guards |
| `index.js` | оркестрация lifecycle, checkpoint и модулей |
| `frame-pipeline.js` | один анализирующий цикл для face-derived modules |
| `vision-worker-client.mjs`, `vision-worker.js` | single-flight face/segment/pose inference, timeout и fallback |
| `frame-pixels.mjs` | transient WeakMap пикселей одного кадра, без checkpoint/ingest |
| `quality-detector.mjs` | sustained quality/technical issue thresholds |
| `checkpoint-store.mjs` | IndexedDB snapshots и delta chunks |
| `contracts.mjs` | typed event/lifecycle builders |
| `ingest-transport.mjs` | единственный participant network transport |
| `runtime-ui.js` | instructions, pause/lock, repeat и notification UI |

Правила изменения runtime:

Face/segment/pose используют same-origin classic Workers с закреплёнными
MediaPipe assets; инициализация включает пустой warmup, не измерительный sample.
Сохранять исходные capture timestamps и task context, не время ответа Worker.
Primary face/gaze не ждёт auxiliary pose/segment; их очередь ограничена одной
задачей. Strides 3/6/6 не адаптируются скрыто; фактические counts/backend/timing
сохраняются в `tech.framePipeline` (`frame_pipeline.v2`). Маска старше 1000 ms не
переиспользуется как свежая. Pixels передаются только между локальными потоками.
`completed-primary-stages.v1` разделяет elapsed time завершённых primary frames
на face (включая захват/Worker round trip), guide/gaze/eyes, emotion/multimodal,
QC, BPM и auxiliary dispatch. Это не pure model CPU time и не accuracy metric.
Хранить только bounded counters/totals/maxima, без истории кадров/landmarks;
snapshot публикуется примерно раз в секунду и обязательно при stop, без пропуска
измерительных samples. Hidden head guide не должен очищать canvas на каждом
кадре; активный precheck и pose smoothing продолжаются с прежней частотой.
При недоступности Worker действует прежний main-thread backend; fallback имеет
явную причину в диагностике. Нельзя менять scientific/QC thresholds ради FPS.
Необязательные уведомления моделей onInitialized/onError/onCalibrationComplete
не управляют готовностью: их исключение или отклонённый Promise не запускает
вторую модель и не отменяет уже рассчитанные коэффициенты. Проверять готовность
по initialize/calibrate. Не включать исходные исключения в автоматические логи
моделей; использовать фиксированные коды и ограничение повторов до reset.
Классические загрузчики сохраняют состояния Ready module/inline/unavailable.
Сбой необязательной диагностики не блокирует разрешённый fallback. Для взгляда
нет второго предиктора: недоступность канонического модуля не даёт показаний.
После окончательного сбоя инициализации сегментатора frame-вызовы возвращают
техническую недоступность без повторной загрузки на каждом кадре. Явный
initialize/reset или новая подготовка разрешают повтор; stopPreCheck не
сбрасывает экземпляр, уже принадлежащий активному общему pipeline.
Face GPU initialization/runtime failure допускает один переход на CPU с теми же
весами и capture clocks. После трёх подряд ошибок инференса обработчик закрывается
до явного reset/retry, а не создаётся в каждом кадре. CPU delegate не гарантирует
работу без WebGL: закреплённому Vision runtime он нужен также для подготовки
изображения. Техническая ошибка не является доказательством отсутствия/окклюзии
лица и не разрешает precheck по устаревшим зелёным индикаторам.
MaskReader читает GPU MPMask через публичный texture API и RGBA/FLOAT: это
обходит RED/FLOAT несовместимость Firefox и обращение vendor к `self.document`
на Mac. Не создавать фиктивный DOM и не патчить vendor. В Chromium/Mac Worker
остаётся CPU как консервативная compatibility policy. Прежняя регрессия совместных
GPU-задач получена в headless shell/SwiftShader, не на измеренном Metal. Три
повторения полного Chromium/new-headless на Metal проходят FPS gate с прежней
CPU policy; одиночный GPU-segmentation эксперимент тоже проходит, но не меняет
production policy без matched-frame/real-device приёмки.
Firefox/WebKit используют GPU, при ошибке есть однократный CPU fallback в Worker.
`segmentDelegate`, policy и причина fallback сохраняются в `tech.framePipeline`.
Проверять также Chromium с `WECOG_NATIVE_GPU=1`: full Chromium channel и явная
проверка WebGL renderer, не просто отсутствие SwiftShader flags. См. новый backlog audit 26.10:
общий целевой FPS не закрыт, даже после устранения задержки сегментации.
Браузерные проверки: `apps/autotests/playwright.workers.config.ts`; измерения на
пустом или синтетическом кадре не доказывают точность и FPS с реальным лицом.
Функциональный replay не равен FPS acceptance: использовать
`WECOG_REFERENCE_REQUIRE_PERFORMANCE=1` и отдельный `performanceAssessment`.
Результаты трёх движков и ограничения: `docs/reports/2026-10-26-cross-browser-fps-audit.md`.
Успешный Worker с ответом медленнее 1000 ms не доказывает свежесть сегментации.

Сегментация читает заимствованные MPMask только внутри синхронного callback
`segmentForVideo`: return-value overload клонирует все выходные маски.
Не закрывать borrowed masks вручную и не сохранять их за пределами callback.
Одна используемая GPU confidence map клонируется и закрывается внутри callback:
это сохраняет округление прежнего clone/readback на software GL. Остальные
выходы не клонируются; сохраняются category bytes и производные оценки.
CPU-анализ маски обходит готовые непересекающиеся spans один раз на строку,
а не ищет принадлежность контуру для каждого пикселя. Порядок чтения, pixel
centres, счётчики и проверки landmark points остаются прежними. Проверять
точное совпадение производных результатов, не численный допуск; отдельный
synthetic CPU benchmark не является доказательством восстановления FPS камеры.
Переход на CPU разрешён после выхода из callback и cleanup vendor.
`frame_latency.v1` содержит сводку ограниченной гистограммы завершённых primary
frames, не историю кадров. Инженерный запас: mean <=25 ms, p95 <=30 ms,
p99 <=33 ms при >=60 samples; это не изменение опубликованного QC и не
performance pass по одной средней. Precheck использует более короткое окно
только для подсказки. При публикации telemetry сначала обновить API contract.
Локальный CPU/GPU benchmark не разрешает автоматическую смену delegate на всех
Windows и не заменяет длительную приёмку на проблемном устройстве.
Только Worker-пречек может однократно сравнить CPU с медленным GPU на одном
неизменном кадре после 8 реальных face timings >20 ms в среднем. Принимать CPU
только при mean <=20 ms, max <=25 ms и выигрыше >=3 ms / >=20%; те же веса,
отдельный canvas, общий deadline 1200 ms и cleanup поздней модели обязательны.
Пробные повторные inference не являются participant samples. Во время
калибровки/протокола сравнение запрещено; diagnostic summary ограничен typed
`face_delegate_probe.v1`, не кадрами. Это инженерный выбор перед персональной
калибровкой, а не смягчение QC или доказательство Windows FPS acceptance.
См. `docs/reports/2026-11-23-windows-fps-headroom.md`.

Поздний ответ/ошибка Worker после reset/stop не изменяет новую generation.
Primary scheduling использует `frame-notification.v1`: уведомление нового
кадра, один in-flight inference, только последний pending frame, бюджет 33 ms
между стартами и 1000 ms heartbeat для camera stall. Не возвращать polling,
который расходится с camera cadence. Ошибка диагностики тоже освобождает
single-flight ownership; retry не должен становиться синхронной рекурсией.
Привязка rPPG к pixels, landmarks и capture wall time должна оставаться общей,
даже если inference завершился позже или размер live video изменился.
Precheck также использует пиксели результата face для сегментации того же кадра.
Общий `protocol-profile.mjs` задаёт запрос камеры, 33 ms и cadence 3/6/6.
`framePipeline.budget` отделяет source cadence, среднее время последовательного
анализа и нагрузку вспомогательного слота; это верхняя оценка, не фактический FPS.
Отсутствие новых кадров дольше существующего `low_fps.holdMs` сообщает
`camera_frames_stalled`: один frame-based QC без новых кадров не сработает.
Нельзя считать повторный start доказательством восстановления камеры.

`video-frames.mjs` различает native MediaStream и файловый playback. Для файла
с native callback driver счётчик `getVideoPlaybackQuality().totalVideoFrames`
предпочтительнее скачущего `presentedFrames` при loop/replay. Историческое имя
`decoded-frame-counter` включает и dropped frames: это source cadence, не число
показанных или проанализированных кадров. `video_cadence.v2` отдельно сообщает
playback drops/displayed; при reset или недоступном счётчике они `null`.
Fallback `video-callback-count` считает только полученные уведомления и имеет
явную причину; это нижняя оценка, не восстановление пропущенных кадров.
На live MediaStream playback-quality counter не применяется. Не повышать
analysis FPS значением source FPS и не выдавать synthetic stream за веб-камеру.

Validation oracle tests устанавливают Clock до загрузки страницы и останавливают
real-time sync до начала точек; только `runFor` исполняет все 33/67 ms callbacks.
`fastForward` во время сбора недопустим: он пропустит нужные samples. Синтетический
oracle не проверяет реальную accuracy gaze. Worker responsiveness требует
visible page, сохраняет duration/gaps/ticks и прежний gate, без автоматических retry.

Finite reference replay перед play делает seek-zero; только Firefox дополнительно
дожидается compositor-уведомления подготовки с bounded timeout/cancel. Это не
sample и не ретайминг принятого PTS. WebKit/Chromium не обязаны выдавать callback
на паузе и сохраняют прежний seek path. В `replay_performance.v2` source totals
(включая dropped) отделены от confirmed presented; неизвестное остаётся `null`
и не даёт performance pass. Старые отчёты не пересчитывать автоматически.

- не создавать второй `requestAnimationFrame`/MediaPipe loop;
- sustained `face_missing` после персональной калибровки сохраняет локальный
  `calibrationRecovery.pending` в checkpoint. Возврат лица не снимает gate:
  до новой независимой validation gaze/valid-time не засчитываются. Не прерывать
  активную пробу скрытой паузой; предложить короткий repair (3 точки по 3 клика)
  на ближайшей инструкции/перед повтором, с полной калибровкой при смене геометрии.
  Возобновлять только ожидающий runner, не весь протокол; отмена/ошибка записи
  сохраняет gate и очередь повторов, принятые результаты не пересоздаются.
- precheck camera setup и подготовка калибровки single-flight: повторный вызов
  разделяет текущий promise. Отмена precheck закрывает поздно полученный stream,
  metadata/playback wait и FPS sampler; успешный переход к калибровке сохраняет
  общий stream. Поздний результат старого precheck/gaze run не пишет историю/UI,
  не освобождает слот новой сегментации и не планирует новый timer. Legacy gaze
  уступает continuous pipeline, не сбрасывая его smoothing/current gaze;
- tracking test не запускает второй camera FPS monitor поверх continuous
  pipeline. Один browser module path должен иметь один canonical query URL:
  проверка `duplicate-work.spec.ts` входит в `test:fps`. Разные Worker globals
  являются отдельными execution contexts, а не дублирующей загрузкой UI;
- precheck history хранит копии derived results, не исходные frame-объекты,
  удерживающие raw pixel buffers через WeakMap. Исходный capture остаётся
  доступным same-frame потребителям; копия истории не получает pixel ownership;
- не ставить trial timer на скрытую паузу из-за QC;
- `passive_valid_time.v1` является явным opt-in опубликованного статичного
  пассивного блока: по умолчанию выключен, предел +50%, непрерывный участок
  от 1 с. Это продление неизменного стимула, не пауза RT/видео/аудио. Сохранять
  полное разбиение времени; пропуски не входят в gaze/AOI и физиологию, после
  разрыва нужны свежие полные окна. Перезагрузка прерывает попытку, не переносит
  набранное время в следующую. Не заменять временную шкалу захвата временем
  завершения inference и не засчитывать хвост после последнего кадра;
- не удалять failed attempt: он нужен для missingness и аудита;
- `trialId` обозначает логическую пробу, не уникальное предъявление. Каждый
  запуск/цикл получает отдельный `presentationId` и checkpointed sequence;
  late frame guard сравнивает также presentation ID. Суффикс repetitions в
  trial ID не является номером quality attempt;
- `presentation_attempts.v1` сохраняет отдельные rejected/accepted карточки
  и long export rows. Default AOI/group aggregates исключают rejected,
  ambiguous и incomplete attempts. Не угадывать разбиение необратимо склеенных
  legacy записей и не подставлять session duration при missing presentation;
- разные explicit presentation IDs никогда не связываются только по attempt.
  Точное совпадение имеет приоритет перед legacy fallback; одна legacy запись
  результата не может подтверждать несколько разных предъявлений. При
  неоднозначности показывать diagnostic status, а не подмешивать данные;
- с checkpointed `experimentMeta.presentationSequence` отсутствие первого
  cognitive result означает incomplete, не legacy unknown/pass. Известный
  `invalidationReason=page_reloaded` сохраняется как причина при чтении;
- session visuals могут показывать полный обзор участника, но export обязан
  использовать `respectFilters` и соблюдать block/stimulus/AOI/condition tuple.
  Condition filter применяется к trial counts, task/AOI/group metrics и
  heatmap одинаково; неизвестное условие не подменяется выбранным;
- protocol QC накапливается только при активном block attempt. Ошибка,
  накопленная на инструкции, не должна заранее браковать новую попытку;
  завершённые failed attempts/events сохраняются. Это не разрешение снижать
  опубликованные thresholds или принимать реальный low FPS;
- повторять минимальную единицу, которую определяет протокол;
- checkpoint writes сериализовать и дожидаться in-flight save перед clear;
- каждый повтор подготовки камеры владеет отдельной generation: stop/start single-flight,
  старый stop не завершает новый pipeline; cumulative baseline фиксируется между
  запусками, а не теряется после первой калибровки. Старые QC передаются новому
  детектору и снимаются только свежим измерением соответствующего канала, не самим
  фактом restart и не ошибкой/отсутствием данных. История failed attempts сохраняется;
  поздний microphone admission должен закрыть прежний graph до нового start;
- после установки terminal lifecycle пересобрать quality_assessment до заморозки
  финального payload. Повторная отправка использует прежние bytes и finish key;
- известный schema 422 промежуточного ingest не пересобирать/отправлять каждые
  30 с: локальный durable checkpoint продолжается, server backup остаётся
  failed, повторная проверка через 5 минут допускает обновление API. Финальный
  ingest не блокируется; не менять сохранённый пакет ради обхода валидации;
- в `protocol_signals.v2` face analyzer не запрашивает неиспользуемый SDK
  blendshape classifier. Landmarks/matrices, QC и landmark-based emotion/FACS
  сохраняются. Default/legacy и диагностический eye-gate probe оставляют SDK
  scores. Выбор передаётся Worker/CPU candidate/inline fallback одинаково и
  отмечается bounded `faceOutputPolicy`; API schema обновляется до клиента;
- `scripts/windows/load-sample.ps1` только читает агрегаты нагрузки локально.
  Не добавлять управление приоритетами/реестром/таймерами, захват медиа, upload,
  PID/account/serial/IP в отчёт. Недоступный счётчик обозначать null, GPU engines
  не суммировать как проценты общей загрузки. Инвентарь не доказывает нагрузку;
- мобильная researcher shell использует block layout и fixed sidebar drawer,
  не сохранённую десктопную grid-колонку. В resize tests проверять ширину и
  отсутствие overflow вместе после layout commit; одна нижняя граница ширины
  может ошибочно принять ещё не обновлённую десктопную раскладку;
- восстановленная активная попытка считается прерванной и требует повтора;
- финальный экран показывать только после teardown camera/module handles;
- итоговый blink count и остальные summaries строить до очистки accumulators.
- категории событий должны соответствовать `session_event.v1`; известный
  legacy-алиас `session` преобразуется в `lifecycle` на клиенте при построении
  события/ingest payload и ручном импорте, без расширения серверной схемы;
- live QC, итоговый QC и inline fallback должны использовать одинаковые
  региональные признаки перекрытия лица. Глобальная skin/hand mask не является
  доказательством перекрытия лица. Не смешивать `faceVisible` и `faceOk`,
  версионировать изменение методики и не пересчитывать старые записи без данных.

Issue 139: `face_oval_regions.v1` отбирает pixels по упорядоченному face oval
из закреплённого MediaPipe, без padding под подбородком; region rectangles
обрезаются тем же support. `body_skin` вне лица, включая шею, не является
hand evidence. Global body ratio диагностический, численные пороги регионов
не изменены. Нет mesh/raw mask или contour вне кадра: fail closed, не pass
и не ложное утверждение о руке. Inline fallback использует те же чистые
mask/region modules. Support в WeakMap не перечисляется/не передаётся через
Worker, а raw mask по-прежнему удаляется перед ответом на UI. Контракт тестов:
`issue139-face-visibility.test.js`, `issue139-face-visibility.spec.ts` в
`test:frame-workers`. Cache tags wrapper/index/class/analysis/helper и Worker
обновляются согласованно; нельзя плодить вторую копию singleton state/UI modules.

## 8. Signal modules

### 8.1 Gaze on target

Код: `apps/participant-web/js/gaze-tracker/`.

Основа: MediaPipe Face Landmarker, 478 landmarks, iris-only ridge predictor,
персональная калибровка, OOD/confidence gate и отдельный display filter.

Signal contract:

| Сигнал | Назначение | Разрешённый потребитель |
| --- | --- | --- |
| `rawX/rawY` | прямое предсказание ridge | benchmark/диагностика |
| `correctedX/correctedY` | LOOCV-approved correction | heatmap/аналитика |
| `displayX/displayY` | сглаженный визуальный feedback | overlay/gaze brush |

Критические правила:

- calibration target берётся через `getBoundingClientRect()` относительно
  content viewport с учётом `visualViewport`;
- browser tabs/address bar не входят в координаты страницы и не вычитаются;
- validation targets не участвуют в fit или выборе correction;
- correction принимается только при held-out улучшении, иначе rollback к
  baseline;
- target coordinates запрещены в `predict()`;
- OOD/off-screen/low-confidence frame даёт отсутствующий sample, а не последнюю
  точку и не координаты фигуры;
- display smoothing не возвращается в raw/corrected pipeline;
- изменение положения камеры, размера/масштаба viewport или заметная смена позы
  требует повторной validation.

Перед изменением модели выполнить baseline-versus-new benchmark по accuracy,
precision/jitter, latency, off-screen specificity, missingness и head-motion
robustness. Синтетический unit test не доказывает webcam accuracy.

`same_eye_iris.v2` сопоставляет iris 473..477 с анатомически левым глазом
(контур 362/263), а 468..472 с правым (133/33). Mirrored preview не меняет
индексы MediaPipe. Head roll использует вектор от правого глаза к левому,
без разрыва около горизонтальной позы. Версия predictor передаётся в
`meta.tech.gazeFeatureMethod`; отсутствие поля у legacy не означает эту версию.
`gaze_spatial_qc.v1` отделяет доступность сигнала от пространственной точности:
общая pre-session validation не удостоверяет конкретные AOI или отсутствие
дрейфа внутри блока. При сохранённом провале validation AOI-метрики возвращают
`null + insufficient_quality`, не нули. Непрерывный блок нельзя прерывать
проверочными целями без изменения согласованного исследовательского протокола.

Live QC получает один `qc-signal.mjs` input до display-ветки: только finite
`correctedX/Y` с `valid===true`. Принятый off-screen прогноз без display остаётся
available/off-screen, не missing; raw/display fallback запрещён. Gate rejection
не становится valid из-за старой нарисованной точки. Метод обозначается
`meta.tech.gazeQcSignalMethod: corrected_validity.v1`; отсутствие legacy поля не
означает эту методику. Численные QC thresholds и формулы долей не меняются,
но source/denominator observations отличаются от старого display-based пути.
100% on-screen остаётся условной долей gate-accepted прогнозов, не AOI accuracy.

`open_eye_calibration.v1` исключает из fit кадры, не проходящие прежний
base-confidence gate; моргание не усредняется в обучающую точку. Метод
передаётся в опциональном `meta.tech.gazeCalibrationSampling`. Диагностический
`corner_width_iris.experimental.v1` сравнивает iris относительно углов/ширины
глаза, без текущей высоты век. Он включается только явным constructor option
локального A/B-теста, не является default и не допускается в ingest. Обе модели
должны видеть одни capture frames; считать missingness и common-frame ошибки
отдельно. Не продвигать candidate по synthetic invariance или одному человеку.

`click_capture.v1` привязывает calibration samples к capture time после клика,
без отложенного старта сбора и повторного использования одного кадра. Общий
`calibration-capture.mjs` используется основным flow и локальной диагностикой:
25 точек × 2 клика, unique capture gate, серия открытых глаз, прежние first-attempt
pose/min-frame limits без ослабления после неудачных кликов. Срок сбора 2000 ms
ограничивает camera stall; неполная/отменённая серия не обучает модель. Это новая
методика сбора, а не доказанное устранение drift. `validation-metrics.mjs` делит
прежние correction/benchmark вычисления с диагностикой без смены thresholds.
Локальная v3 сравнивает raw/corrected одной модели, не экспериментальный predictor;
не путать её с историческими v1/v2 без production correction.

Локальная `issue143_factorial_geometry.v4` (`?models=ablation`) сравнивает baseline,
camera-pixel quadratic, normalized linear и camera-pixel linear на тех же кадрах.
`experimentalModel` только явный opt-in с capture width/height, не CSS/DPR;
production default не меняется и API отвергает experimental method tags.
Camera geometry и basis меняются раздельно; confidence/head/iris-OOD остаются
baseline-входами, чтобы не получить ложный выигрыш через другие exclusions.
Correction рассчитывается отдельно для каждого варианта и замораживается до
контрольных before/after targets. Model selection по этим целям нет. Парные
сравнения — только common-accepted frames с отдельными missing/off-screen counts.
Не считать synthetic roll-invariance или отсутствие нелинейных признаков
доказательством улучшения реального длительного gaze.

Локальная `issue143_axis_regularization.v5` (`?models=axis`) отделяет basis от
регуляризации: baseline, linear-auto, по четыре fixed-λ quadratic/linear,
`axis_mixed` (X-quadratic/Y-linear) и `axis_auto` (basis/λ отдельно для X/Y).
Всего 12 regressions на одном completed frame; общий baseline gate сохраняется.
Выбор выполняется только leave-one-calibration-target-out, оба клика исключаются
вместе. `getCalibrationDiagnostics()` выдаёт bounded curve (4 или 8 строк),
выбранные basis/λ, но не features/weights; scalar `selectedRidgeLambda` у axis
кандидатов обозначает λX. Минимум CV после выбора не является независимой accuracy.
Before/after и correction targets не выбирают basis/λ; модель не адаптируется
во время блока. Все experimental tags отвергаются ingest, production default
не меняется. Нельзя форсировать linear Y по одному run: nonlinear-Y negative
oracle показывает regression; synthetic общий сдвиг входа не исправляется
одним выбором λ/basis. Приёмка требует real-camera accuracy/precision/drift и
полного протокола, не только зелёных unit/clock тестов.

Локальная `issue143_eye_patch.v6` (`?models=appearance`) проверяет дополнительную
информацию из eye pixels: baseline, axis-auto и full/core eye-patch ridge.
Только `getFramePixels(completedFrame)` с совпадающим frameSize; нет recapture
live video, второго inference или повторного использования старого patch.
`experimentalEyePatch` — явный constructor opt-in с callback локального WeakMap,
не настраиваемый published-протоколом. Calibrator временно ассоциирует features
с копией landmarks через локальный hook, не копирует pixel ownership. До 50
training rows; после fit patch rows удаляются, stop/reset очищает веса/ссылки.
Все модели усредняют пересечение full/core-usable calibration captures;
отдельные достаточные counts не заменяют общий набор. Extraction, fit/CV и
regression timing раздельны, capture→analyzer age не включает patch extraction.
В JSON нет patches/feature vectors/весов, только counts/CV/агрегаты ошибок.
Full — 120 признаков, core — 24 из центральных 6×2 cells каждого глаза; dual ridge
эквивалентен прежней математике с unpenalized intercept. Baseline/head/eye gates
не ослабляются; дополнительная missingness обязательна в сравнении.
Оба method tags отвергаются ingest. Это original код без внешних весов/библиотек;
научный источник не означает перенос self-calibration по курсору в сессию.
Naive full-patch имеет тяжёлый synthetic lid-shift failure; core теряет часть
точности и тоже не защищает от всех окклюзий. Это не webcam acceptance и не
разрешение на promotion даже при зелёных функциональных тестах.

Локальная `issue143_eye_gradient.v7` (`?models=gradient`) сравнивает baseline,
full patch и all/lateral gradient-center features. Search использует только
same-frame pixels/corners, не iris landmark, stimulus или prediction history.
Один camera loop, 50-row bound и cleanup v6 сохранены; все модели получают
пересечение пригодных calibration captures. V7 пока короткая spatial-only:
`intervalMs=0`, `after=[]`, не измерение длительного drift. Блики и near-closure
остаются negative cases; missingness не выдавать за accuracy. Ни один новый
method tag не допускается ingest. Методика, нагрузка и приёмка — в
`docs/reports/2026-11-07-issue143-eye-gradient.md`.

Явный `?models=gradient&temporal=1` — отдельная локальная v8: те же модели и
две одинаковые 9-target серии по сторонам интервала 240000 ms без целей.
Модель и correction заморожены. Counts интервала не удостоверяют точность
внутри него; before/after сравнивать по цели, не выдавать за общие кадры.
Офлайн quadratic снизил edge error, но ухудшил off-screen specificity, поэтому
в браузер не подключён. См. `docs/reports/2026-11-07-issue143-gradient-mapping-temporal.md`.

`?models=gradient&pose=1` — локальная v9 (A–B–A, 5 совпадающих целей):
исходная посадка, чуть ниже, возврат. Явная кнопка до каждой серии, timeout
60 s и teardown. Нет целей во время смены посадки, подстройки модели или
вмешательства в опубликованный блок. Head proxies — не ground truth;
не путать v9 с проверкой длительного дрейфа v8. Смысл фиксированной
X/Y-поправки и критерии: `docs/reports/2026-11-07-issue143-posture-probe.md`.
Первый human A–B–A подтверждает чувствительность, но не причинность или
решённый drift. Offline within-click covariance loss ухудшил lid-shift oracle;
`scripts/reference-data/issue143-click-scatter.mjs` не подключать в participant
как улучшение по одному числовому тесту. API/пороги и default не менялись.

Локальная v10 `?models=tophat&pose=1` сравнивает baseline/full/Gradient All
и `eye_tophat_ridge.experimental.v1`: original horizontal black top-hat,
320 same-frame eye features, без head→target fit. Новый region только opt-in,
API его отвергает. Все модели получают пересечение full/all/tophat calibration
captures. Есть negative texture/near-closure results; нельзя продвигать по
lid-shift fixture. Cache tags singleton-consumers `20261108-143l`, pixel-owner
module один. Приёмка: `docs/reports/2026-11-08-issue143-eye-tophat.md`.
Первый human v10: top-hat меньше повторил return-сдвиг full patch, но хуже
initial accuracy/jitter и сильно ошибается внизу. Не продвигать по стабильной
mean error; v10 analysis — `issue143_gradient_analysis.v4`, не новая модель.

`/apps/participant-web/tools/gaze-benchmark.html` — отдельный developer benchmark
из панели, не participant entrypoint и не публичный bypass. Admin/developer
подтверждаются cookie `/auth/me` и заново перед камерой; измерения только после
согласия/кнопки. Четыре кандидата baseline/full/Gradient All/top-hat на общих
кадрах, fixed программы spatial/posture/temporal v1. Контроллер/модели/агрегаты
общие с localhost harness в `apps/web/developer/gaze-benchmark*.mjs`, без зависимости
deployed assets от autotests. JSON `gaze_benchmark.v1` — bounded aggregates,
coarse browser/OS/viewport/camera, времена, completed/failure; без raw media,
признаков/весов/рядов, аккаунтов или автоматической отправки. Failed run не pass.
Измерительный viewport фиксируется после скрытия preview и снятия scrollbar.
Issue #157: в рабочей калибровке участника геометрия фиксируется после
подтверждения полноэкранной инструкции, до первого захвата. Реальный resize
или zoom отменяет незавершённый захват и требует явного повторного старта
с чистой полной калибровкой; событие с прежней геометрией ничего не меняет.
Точечный ремонт нельзя дописывать к модели с несовпадающим размером
калибровки. Пороги приёма кадров и рабочий predictor не меняются.
Событие `resize` без изменения геометрии не прерывает тест; реальное изменение
размера, масштаба, видимой области или DPR требует нового запуска.
Developer benchmark и локальный masked benchmark повторяют выпавшие зелёные цели один раз после
серии, по покрытию, не по ошибке. Сохраняется первое пригодное окно каждой
модели; `gaze_target_coverage.v1` различает первичный проход и повтор.
Masked template доступен только в localhost harness (`models=masked`),
отдельный `modelSet=baseline_patch_gradient_masked.v1`. Веки задают видимость,
не положение центра; общие кадры, thresholds, отсутствие targets в predict
и запрет на выгрузку изображений/признаков сохраняются.
Недостаток кадров только для masked не вызывает повтор красной точки:
после 25 целей выдаётся технический `masked_calibration_coverage`
без fit/accuracy на неполных данных и без четырёхминутного ожидания.
Локальный `models=lid-support` — отдельная диагностика доступности:
9 фиксированных красных целей × 2 нажатия, один повтор на отказ контроля,
жёсткая/мягкая маски на одних кадрах, JSON `gaze_lid_support.v1`.
Нет fit, gaze predictions и передачи изображений или векторов.
Локальный `models=nuisance` — парный eye-patch: пять отдельных
вспомогательных целей калибровки в двух посадках; направление берётся
только из разностей признаков на одной цели. Не использовать контрольные
цели, время или позу как вход предсказания. Проектор заморожен до обычной
калибровки, явная нехватка пары/вариации выдаёт технический JSON. Порядок
A–B–A не меняет опубликованный непрерывный блок; см.
`docs/reports/2026-11-10-issue143-paired-eye-patch.md`.
Локальный `models=nuisance-gate` считает две дополнительные **raw-only**
оценки после замороженной проверки разделимости eye appearance. Никакого
head/target/time input или online fit; без подтверждающей Gradient All
ветки сохраняется прежний признак «за экраном». Никаких весов/векторов в
экспорте и никакого включения в production; см.
`docs/reports/2026-11-10-issue143-adaptive-eye-patch.md`.
Локальный `models=nuisance-geometry` проверяет отдельный канал положения
четырёх уголков глаз, не формулу screen X/Y. При перекрытии жёлтых серий
останавливается до красных. Вне узкого диапазона или при сильном
расхождении глазных оценок — обычный raw. Никаких выводов о production
дрейфе или переноса этого квалификатора в рабочую модель по одному прогону.
Локальный `models=aoi-continuous` и авторизованный
`protocol=aoi-continuous` в панели developer/admin сравнивают baseline и полный eye-patch
на одних кадрах: 40 непрерывных показов по 6 s, одинаковый набор положений
в обеих половинах. Цель доступна только evaluator, внутри блока нет fit или
проверочной калибровки. Hosted-программа фиксирует две модели, не принимает
выбор из `models` и повторно проверяет тот же аккаунт перед камерой.
Raw/corrected раздельны; пропуски не считаются
попаданиями, выгрузка содержит только агрегаты. Не интерпретировать этот
блок как независимый ground truth или QA рабочего AOI; см.
`docs/reports/2026-11-10-issue143-continuous-aoi.md`.
В панели developer/admin `protocol=eye-gate` (#160) наблюдает текущий
приём свежих калибровочных кадров: раздельные отказы gaze/precheck/позы,
их пересечения и агрегаты доступности EAR/blendshapes. Контрольные
подсказки не являются разметкой морганий. Никаких порогов, fit, второго
inference, покадровой выгрузки или записи в participant ingest.
В `read_then_signal.v1` 2 с чтения рядом с серой точкой и 700 мс
возврата взгляда после исчезновения текста не входят в измерение.
Оно начинается на жёлтом сигнале. В AOI дополнительные
агрегаты причин отказов и разбиения фиксаций не меняют правила
накопителя; детализация разбиения — `null`, если она не согласуется
с его версией, параметрами, числом и длительностью фиксаций.
Не выдавать всем developer ради выборки: отдельный tester access требует решения.
Политика камеры не расширена; static assets не являются серверной авторизацией.
См. `docs/reports/2026-11-08-issue143-developer-benchmark.md`. Эксперименты не
продвигаются по синтетике/одному человеку, не допускаются participant ingest.

`session-runtime/gaze-history.mjs` накапливает карты до обрезки raw gaze buffer.
Локальный `heatmapState` входит в checkpoint, но не в ingest. Worker и final
используют один accumulator; при reload незавершённая фиксация не дублируется.
Метод `1.2.0` использует duration-weighted centroids фиксаций, а не raw-sample
density. Его нельзя усреднять с legacy grid без явного разделения метода.
Подробный API-отчёт ограничен 200 показами, 500 фиксациями на показ и общим
wire-бюджетом 4000 фиксаций. Полные grids/counts не уменьшаются из-за ограничения
списков фиксаций. Предупреждение об усечении должно быть видимым. Если список
фиксаций сокращён, AOI-метрики не рассчитываются
по его префиксу. Сетка продолжает учитывать весь принятый показ.

### 8.2 Blinks и PERCLOS

Код: `apps/participant-web/js/gaze-tracker/attention-metrics.js` и общий frame
pipeline.

Сохраняются blink count, duration, closure amplitude, opening speed, incomplete
blink proxy и PERCLOS windows. Детекция должна учитывать динамику EAR во
времени, а не один кадр. Обычный blink не равен микросну. PERCLOS и blink
dynamics нельзя интерпретировать клинически без размеченного ground truth.

Обязательная валидация: очки, блики, частичная окклюзия, разные FPS, камеры,
разрез глаз и освещение; сравнение с вручную размеченным видео.

### 8.3 rPPG / BPM и respiration

Код: `lib/rppg_alg_qc_test_web_alg_test_v10/` и
`apps/participant-web/js/session-runtime/continuous-bpm.js`.

POS/CHROM используют один private ColorProjectionWindow на RppgEngine:
четыре Float64 scratch vectors переиспользуются по максимальному размеру
временного окна. Не разделять mutable workspace между engines/потоками.
Сохранять summation order, epsilons, inclusive time boundary и минимум 30 samples;
старые чистые pos.js/chrom.js остаются reference implementation. Нужны exact
equivalence tests, включая весь engine, jitter/dropout и разные размеры окон.

`apps/web/developer/bpm-test.js` является отдельным developer diagnostic,
не каноническим participant collector. Его `DiagnosticRun` владеет async stages,
таймерами и late camera/model results; Stop/pagehide/account block не дают
им возобновить новый run. Native initialization сериализована и late task
закрывается до следующей; deadline проверяется также после synchronous work,
но не способен прервать блокирующий main-thread вызов. Loadeddata/error/RAF
обязаны иметь teardown, включая handle 0. До запроса камеры перепроверяются
текущая server role/identity и Permissions-Policy; policy не ослабляется.
Assets разрешаются от import.meta.url в same-origin tree, без guessed ancestors.
Developer UI использует существующий publishedRespiration и не считает hold BPM
свежей публикацией; reporter ограничен 7200 retained samples, UI log 200 строками.
Регрессии: `diagnostic-run.test.js`, `developer-bpm-lifecycle.spec.ts` в
`test:staff-regression`. Mock camera и init/close настоящей модели не являются
проверкой physiological accuracy/FPS на человеке.

Метод `continuous_signals.v2` различает свежие публикации и удержанные значения.
Hold может отображаться, но не увеличивает valid count и не входит в среднее.
Внутренний HR jump-guard также не должен подставлять удержанное число в историю
свежего сглаживания/стабильности или обновлять срок публикации. Добор нового
устойчивого raw-кластера проходит прежние quality gates. RR-медиана хранит
source timestamps и очищается после пропуска/low confidence; она не переносит
старые оценки через разрывы. Отсутствие HR не скрывает независимо пригодное RR.
Пречек подготовки (`precheck-status.mjs`) не заменяет внутренние проверки модулей.
Он проверяет среднюю яркость лица (30–220 по шкале 0–255), позу 10/10/8
градусов, стабильность и центрирование; локальные тени и засветы не отдельные гейты.
Внутренняя `physiology-capture-policy.mjs` проверяет измеренный источник/лицо и
пределы углов 8/8/6 градусов; skin/exposure/specular/motion/confidence оценивает
сам оптический движок. Цвет пречека, положение глаз в картинке или его короткий
stability-флаг не должны сбрасывать пригодную историю ЧСС/дыхания. Не ослаблять
внутренние spectral/skin/publication gates ради покрытия. Это инженерные пороги,
не клиническая сертификация; высота камеры и мягкость света не измеряются напрямую.
Маски глаз/век должны передаваться из ROI helper в sampler, а не только строиться.
Потеря условий сбрасывает оптический сегмент один раз; восстановление не сбрасывает
его повторно. Минимальный свежий источник: ЧСС >=5 s, дыхание >=10 s;
аналитическое окно растёт до прежних 10/20 s по мере накопления данных.
Пропуски не дополняются константами; нельзя улучшать покрытие удержанными или
устаревшими оценками. Минимум времени не гарантирует прохождение quality gates.
Правила зачёта пассивного времени по взгляду не должны сбрасывать физически
пригодное окно физиологии. Граница предъявления и реальный разрыв захвата
сбрасывают физическую историю. `physiology_intervals.sampleScope` отличает
независимый оптический сбор от исторического; legacy+new после refresh не
выдавать за однородные наблюдения. При наличии интервалов сводка не показывает
одиночное значение как среднее сессии. Порог отчёта 1 s непрерывности не
является исследовательской приёмкой качества.
Численные кандидаты и оценки доверия локального ограниченного журнала не
считаются опубликованными. Ошибка motion RR не сбрасывает HR и не подменяет
выбранный метод на luma. Пустой HR tick не является отрицательным RR vote,
а RR-only tick не разрывает последовательность допустимых HR-оценок.
Respiration не публикуется из `respRateRaw`, при low confidence или hold.
Ресэмплинг не заменяет отсутствующую историю константным padding и не закрывает
длительные разрывы сигнала. Cumulative summaries сохраняются в checkpoint и
объединяются по числу свежих измерений, не по числу перезапусков. Retained
diagnostic series ограничены 7200 значениями; диапазоны из SessionReporter
явно относятся к retained series, не обязательно ко всей сессии.

Дыхание `respiration_luma.log_peak.v2` использует низкочастотную яркость кожи,
а не независимую механику дыхания. Интерполяция пика уменьшает округление, но
не повышает разрешение окна и не исключает периодическую засветку экраном.
Не выдавать спектральную уверенность за проверку отсутствия этой помехи и не
вырезать частоту стимула без независимого эталона. `respiration_summary.methodVersion`
не наследуется из ЧСС; неизвестный прежний метод остаётся `legacy_summary`,
смесь при восстановлении — `respiration_luma.mixed_versions`. Ограничение
яркости и смысл неполного покрытия должны быть видны в отчёте и экспорте.
Регрессия: `apps/api/tests/issue146-respiration-review.test.mjs`; синтетическая
точность оценивателя не заменяет сравнение с дыхательным поясом на человеке.

Методы ЧСС и дыхания выбираются в протоколе: `settings.physiologyMethods`
(`apps/shared/physiology-methods.mjs`, шаг «Контроль качества» конструктора).
Нет настройки — прежние методы (`pos`, `luma`), поэтому опубликованные
протоколы не меняются. ЧСС: `pos` (`continuous_signals.v2`), `chrom` и `auto`
(`continuous_signals.v2.chrom|auto`) — уже существующие ветви `RppgEngine`,
экспериментальные. Дыхание: `luma` (`respiration_luma.log_peak.v2`) или
`motion` (`respiration_motion.consensus.v1`, `signal/respiration-motion.js`):
медиана трёх оценок — вертикаль переносицы, наклон головы и подъём плеч
(без плеч — масштаб лица); из двух последних вычитается составляющая, общая с
яркостью щёк (смена стимулов сдвигает найденные точки). Публикуется только при
согласии двух оценок из трёх (±2/мин). Плечи берутся из модуля корпуса
(`onShoulders` в `continuous-body-pose.js`), только если он включён; координаты
не сохраняются. Метод выбран по локальному стенду с дыханием под метроном
(`local-harness/respiration-lab.html`, #146; MacBook, Safari): при стимулах
`luma` выдавал ритм проб (≈23/мин), а не дыхание; `motion` ритм проб почти не
ловил, но точность отдельных окон между прогонами сильно менялась. Это один
участник и одна камера; против дыхательного пояса `motion` не валидирован,
выдавать его за проверенный нельзя.
Версия метода пишется в каждый sample, аналитика не смешивает разные версии.
При несовместимых методах общей физиологической оценки, доверительного интервала
и сравнения нет: `physiology_methods_mixed`. Отдельные записи и их происхождение
сохраняются. После восстановления не усреднять разные методы ЧСС или дыхания.
Окно движения требует свежего конца ряда; исчезнувшие плечи не продолжают
голосовать за дыхание за счёт растягивания последнего значения.
Preflight: неизвестный метод — ошибка, экспериментальный — предупреждение.
Регрессия: `apps/api/tests/respiration-motion.test.mjs`.

Аналитика использует общий registry `apps/shared/passive-metrics.js` и пакет
`continuous_signals` каталога 1.1. Не заменять отсутствующий сигнал нулём и не
выдавать наличие summary за пройденный независимый QC. Полносессионные сводки
нельзя применять к фильтру блока, условия, стимула или AOI; для такого запроса
возвращается `session_summary_not_interval`, если подходящей интервальной записи нет.
Опциональный `physiology_intervals.v1` (#146) хранит сводки ЧСС и дыхания по
минутам от начала измерений и отдельным попыткам блоков. Накопитель не читает
усечённую историю сырых замеров и не меняет полносессионный алгоритм.
Границы блока берутся из жизненного цикла реальной попытки, а для отдыха,
аудиотестов и опросов учитываются отдельно, без вмешательства в QC. Инструкции
и скрытые таймеры не считаются измерительными блоками. Покрытие учитывает время
между соседними свежими публикациями, не кадры камеры, не hold и не интервалы
перезагрузки. Первое номинальное окно оценки исключается из сводки блока.
В отчёте не показывать среднее при покрытии меньше 1 с; сохранить счётчик и
покрытие. Фильтр блока использует только засчитанные попытки, прерванные и
повторённые остаются видимы отдельно. Фильтр стимула, условия или AOI не имеет
права выдавать весь блок за измерение выбранного сегмента. В группе сначала
усредняются сессии участника, затем участники имеют равный вес. Минуты и кадры
не являются независимыми наблюдениями. Полная интервальная детализация доступна
в выгрузке одной сессии; групповые выгрузки сохраняют агрегаты по выбранным блокам.
Опциональный methodVersion принадлежит конкретному каналу минуты/попытки,
а не всей сессии. После смены метода в одном интервале — mixed_methods;
исторические интервалы без версии остаются legacy_summary. Не подставлять им
текущий метод из полносессионной сводки. Групповой provenance учитывает все
фактически вошедшие методы и не зависит от порядка сессий.
Снимок выборки удерживает FOR SHARE только на строках sessions до COMMIT,
чтобы последующее удаление сессии удалило и конкурентно созданный снимок.
Serialization/deadlock conflict возвращает 409 с предложением обновить выборку.
В независимой выгрузке параметры selection входят в datasetSha256 до
формирования ответа; сама сумма не является цифровой подписью.

`event-windows-1.1.0` добавляет опциональное дыхание в `rt_alignment.v1`;
историческая 1.0.0 без дыхания принимается. Короткие окна вокруг RT - только
описательный контекст скользящих ЧСС/дыхания, не мгновенный физиологический
ответ: корреляция для этих двух каналов в UI отключена. HRV не рассчитывается
из последовательности rolling BPM. Текущий rPPG-run попадает в worker до
finalize; после finalize нельзя повторно добавлять уже сохранённый run.

Движок использует POS/CHROM, ROI, signal-quality gates и публикует только
допустимые значения. BPM работает фоново и не должен появляться как отдельный
обязательный protocol block. Не выдавать held/низкокачественное значение как
измеренный пульс.

Обязательная валидация: синхронный reference PPG/ECG, движение, экспозиция,
разные тона кожи, камеры/FPS, очки и длительные сессии. Это исследовательская
оценка, не медицинский показатель.

### 8.4 Emotion / FACS

Отдельный исследовательский пилот атласа: `apps/web/developer/facial-atlas-test.html`.
Он использует штатный staff guard и общий pipeline, без нового camera/inference loop.
`emotion/atlas/` хранит версионированные blendshape-прокси отдельно от старых AU/семи эмоций.
Запись включается явно; все каналы выбранных зон обязательны для перехода к пробе.
Параметры нейтрали и частоты — пилотные, фиксируются до блока; пропуски не нули,
delta знаковая. JSONL только локальный, bounded (1200 кадров / 24 МиБ сериализованных
строк); нет participant ingest, автоматических эмоций, эпизодов или асимметрии.
Справочная карта не отображает активность мышц. См. `docs/research/facial-atlas-pilot.md`.

Пилот в опубликованных протоколах включается только через `settings.atlasPilot`
(`atlas_pilot.v1`, compute/record; отсутствие означает off). Семь каналов губ/бровей,
один общий face inference, явная проверка стороны и отдельная 15-секундная нейтраль.
`emotion/atlas/session-pilot.mjs` пишет отдельный `atlas_local.v1` JSONL в IndexedDB:
32 МиБ на session, 128 МиБ суммарно, bounded очередь, явные ошибки и локальное удаление.
Новый запуск pipeline создаёт отдельный segment/timeOrigin/baseline. Отсутствие end
означает неполную запись. Никаких полей атласа в SessionFeature/ingest; download на
финальном экране. Пилотные direction flags не являются валидированными AU-событиями.
Порядок локальной проверки: `docs/research/facial-atlas-protocol-pilot.md`.

Код: `apps/participant-web/js/emotion/` и `frame-pipeline.js`.

Модуль формирует Action Unit/proxy, valence/arousal и confidence summary
фоново. Название эмоции является модельной гипотезой, а не наблюдаемым фактом.
Не делать выводы о психическом состоянии, лжи, диагнозе или личности. Требуются
описание модели, benchmark по подгруппам, calibration, uncertainty и
missingness. UI участника не должен подсказывать «правильную» эмоцию.

### 8.5 Head pose и body movement

Код: `head-pose-guide.js`, `continuous-body-pose.js`, Pose Landmarker assets.

На precheck показывается видео. Далее контур головы отображается только на
инструкциях, паузах и locks; активный stimulus нельзя закрывать guide-элементом.
Цвет precheck-контура определяется текущим pose status и теми же границами
дистанции, что и gate (`js/precheck-status.mjs`), а не сравнением с условным
размером лица. Overlay повторяет mirrored `object-fit: cover` видео. После
precheck guide сравнивает голову с персонально сохранённой reference pose.
Это подсказка, а не правило зачёта пробы или модель gaze. Длительное
отклонение позы отмечается через 2,5 секунды без остановки активной пробы.
Body movement использует torso/shoulder/hip landmarks и является отдельным
поведенческим каналом. Head pose не заменяет gaze и не должен автоматически
браковать естественное краткое движение.
Наклон плеч `camera_normalized_axis_modulo_180.v2` имеет диапазон [-90,90)
и не меняется при перестановке концов оси. Legacy directed-line суммы нельзя
смешивать с v2; новая сводка сохраняет отдельные counts покрытия.

### 8.6 RT

Код: `apps/participant-web/js/rt-input/`, `apps/shared/rt-registry.js`,
`rt_component-/`.

Серверный RT выполняется асинхронно через `apps/api/rt/scheduler.js`: один
активный Python batch и до восьми ожидающих заданий на API-процесс, deadline
60 секунд с учётом очереди. Не удерживать DB connection/transaction/lock во время
расчёта. Перед commit повторять token/role/membership, participant, immutable
snapshot, delivery и idempotency проверки. Ошибка расчёта не завершает сессию
и не удаляет checkpoint; `503` требует повтора того же final/key. Adapter v2
не создаёт пробы из пустого блока и не заимствует данные соседнего блока.
Исходные RT-формулы и historical features не пересчитываются. Native stdin
и каждый output stream ограничены 10 MiB; это не лимит веса протокола.

Поддерживаются click/keyboard и явно выбранный `pointer-intent`. Pointer-intent
нельзя включать глобально: он зависит от task semantics. Защита от mouse
micro-tremor должна включать amplitude threshold, dwell/debounce, trusted event
и максимум один response на trial.

Обязательная валидация: клавиатура, мышь, touchpad, browser/OS, display refresh,
click-versus-pointer latency, false positives и omissions.
Шаблонные инструкции используют фактические `responseMode`, `correctResponse`
и condition mappings из проб, без фиксированных Space/arrow mappings.
Авторский текст может использовать `{response}` для автоматической подстановки
способа ответа; обычный авторский текст не должен автоматически переводиться
или заменяться стандартной инструкцией только из-за следующего task type.

`js/photodiode.js` - временный аппаратный diagnostic, по умолчанию выключен.
Исследователь включает его в настройках протокола через
`settings.featureFlags.photodiode: true`; опубликованный snapshot управляет
функцией и на сайте. Участник не меняет настройку через checkbox или URL.
Только локально без приглашения доступны checkbox начального экрана и
`?photodiode=1` для диагностики. Квадрат скрыт при precheck/calibration.
Коды 4/3/2/1 означают начало/конец эксперимента, блок, этап, stimulus. Импульсы
100 ms с промежутком 100 ms программные и не имеют аппаратной валидации.
Stimulus marker нельзя выдавать до готовности media/фиксации или откладывать
в очередь: при занятости сохраняется явный `busy`. Ожидание stage допускается
только до начала измерительной пробы, не внутри RT. Метаданные сохраняют
`temporary: true` и `timingValidated: false`. Не использовать этот канал как
доказательство точности RT без независимого измерения фотодетектором.

### 8.7 VPC и visuospatial

Код: `apps/participant-web/js/gaze-tracker/gaze-tests/`.

VPC показывает familiar и novel изображения семейства Felidae и считает
novelty preference по dwell. Текущий протокол является исследовательской
адаптацией. Его timings, webcam accuracy и стимулы не эквивалентны опубликованным
клиническим VPC-протоколам, поэтому результат не диагностирует MCI/деменцию.
`vpc_image_aoi.v2` использует только corrected gaze внутри видимых image AOI.
Не подставлять placeholders и display gaze; не засчитывать пустые пробы и
разрывы >250 мс. Coverage и причины исключения обязательны. Legacy результаты
не получают новую версию без исходных данных и повторного расчёта.

Visuospatial task предлагает нарисовать взглядом круг, часы или человечка после
явного старта. Gaze используется как кисть, а display signal показывается
участнику. Это кастомная eye-control задача, а не валидированный Clock Drawing
Test: моторный канал, feedback и scoring отличаются. До научной интерпретации
нужны scoring rubric, inter-rater/automated agreement, test-retest reliability,
нормативная выборка и comparison с обычным рисованием.

### 8.8 Audio

`Audio_detection/` — MIT-licensed эвристическое ядро. Canonical opt-in adapter —
`apps/participant-web/js/audio/session-audio.js`: отдельное согласие, capture через
AudioWorklet/ScriptProcessor fallback, audio-window Worker и typed агрегаты.
Это не автоматически включённый канал и не валидированная оценка настроения.
Сырой звук не сохраняется и не отправляется на API. Полный переданный буфер
AudioWorklet можно принять без второй копии; borrowed/shared/partial buffers
нужно копировать. Очередь анализа удерживает максимум два PCM-окна; перегрузка
и ошибки явно увеличивают droppedWindowCount и дают audio_window_dropped,
без подстановки измерений. Исключение окна не должно отравлять очередь/teardown.
Таймаут обязан terminate самого Worker: нельзя оставлять очередь PCM внутри
зависшего потока или повторять зависшую обработку на UI thread. При таком
таймауте optional audio останавливается, освобождает microphone tracks и
сохраняет failed, а не completed. Остальные измерительные каналы не прерываются.
Тестировать реальные transferable buffers синтетически, без доступа к микрофону.

## 9. API, данные и контракты

Researcher connectedness использует реальные `rt_alignment.v1` windows одной
сессии, snapshot/hash и явную missingness; не смешивает monotonic и wall clocks,
не заменяет оконные данные средними за сессию и не выдаёт frames за независимых
участников. Spearman допустим только как описательный коэффициент одного блока
и условия, без p-value/групповых выводов. Методика и ограничения:
`docs/research/rt-connectedness-methods.md`. Сырое видео не сохраняется.

API: Node.js 22+, Express 4, PostgreSQL, прямой параметризованный SQL без ORM.
Каноническая точка входа: `apps/api/server.js`.

Основные route groups:

| Route | Назначение |
| --- | --- |
| `/auth` | staff login, cookie/bearer, users |
| `/organizations`, `/projects` | tenant hierarchy и membership |
| `/protocols`, `/invitations` | protocol publication и participant admission |
| `/sessions` | session lifecycle/read |
| `/ingest` | атомарный `session_feature.v1` |
| `/analytics/v1` | filters, snapshots, session/group metrics, AOI, heatmap |
| `/analytics/v1/exports` | snapshot-bound CSV/JSON export |
| `/stimuli` | stimulus metadata/content и document conversion |
| `/contracts` | опубликованные JSON Schema |
| `/health`, `/ready` | liveness и DB readiness |

Публикация сначала сохраняет structural/AOI/access gates, затем закрепляет и
декодирует immutable media, и только после этого проверяет допустимость добора
валидного времени. При проверке статичности PNG нельзя терять decoder facts
между публикацией, invitation snapshot и participant QC: manifest содержит
только codec/duration/frame_count/animated из проверки того же SHA-256;
публичная проекция исключает пути, исходные ошибки и произвольные поля.
Client manifest не выбирает серверную версию, старые invitations не меняются.
`mediaManifest` и вложенная библиотечная metadata не добавляют runtime-ссылки
на стимулы: архивные `stimulusId`/`slides`/`trials` не являются предъявлениями.
Отказ preflight в конструкторе показывает bounded typed причины понятным языком
и сохраняет черновик/прежнее приглашение; не заменять отказ успешной публикацией.
Это относится и к `protocol_stimulus_unavailable`: наружу выходят только известные
локализованные причины, без имён недоступных файлов, путей и ошибок декодера.
Для добора по старым PNG/JPEG/BMP preview и совпадения SHA недостаточно: нужен текущий
`media_info.image_decode_version`. Отсутствие версии запускает повторную
ограниченную проверку исходного файла, не замену stimulus/version/SHA или старых
invitations. Конструктор разрешает запросить серверную проверку PNG без локального
codec; это не разрешение публиковать анимацию или запускать неподтверждённые файлы.
Обычный просмотр библиотеки не форсирует новое декодирование. Перед допуском
участника статичность оценивается после обновления decoder facts, а не до него.
Проверка `image_decode.v2` считает декодированные кадры: техническая длительность
одиночного JPEG (например 40 мс у demuxer) не доказывает анимацию. Нулевая
длительность допустима только при одном кадре ожидаемого codec/MIME. APNG,
несколько кадров и неподтверждённый счётчик не получают допуска к добору.
JPEG-счётчик не должен зависеть от расширения файла. Старые отметки v1 требуют
повторной проверки тех же байтов при доборе; ordinary preview cache не меняется.

Canonical contracts:

- `packages/shared/contracts/session-feature.v1.schema.json`;
- `packages/shared/contracts/session-event.v1.schema.json`;
- `packages/shared/contracts/session-lifecycle.v1.schema.json`;
- `packages/shared/contracts/ingest-session-feature-response.v1.schema.json`;
- `packages/shared/contracts/session-contracts.d.ts`.

Contract change procedure:

1. Изменить JSON Schema и TypeScript declaration.
2. Изменить client builder и server validator.
3. Определить backward compatibility и schema version.
4. Добавить positive, negative, oversized и PII tests.
5. Проверить researcher analytics/export consumer.
6. Обновить `docs/api/` и mini-report.

Совместимость сохранённых итоговых пакетов включает boolean `events[].targeted`,
nullable label `events[].stimulusName` (до 2000 символов) и типизированный
`qcSummary.continuity` версии `qc_continuity.v1`. Это поля существующих producers,
не разрешение произвольных event/QC properties. Серверная проверка не удаляет
эти поля, не пересчитывает измерения и не превращает низкий FPS в успешный QC.
Диагностика отказа ingest хранится только в локальных `upload.validation` и
`serverBackup.validation`, вне замороженного SessionFeature и событий. Разрешены
код, до 20 пар path/keyword и признак обрезания; пути проецируются через имена
полей закрытого контракта. Не сохранять raw error body, сообщения, значения или
токены. При успехе диагноз очищается, а повтор отправляет прежние байты/ключ.
`scripts/generate-ingest-validation-fields.mjs` обновляет только список имён из
схем; тест сверяет его точное совпадение. HTTP 422 сам по себе не устанавливает
причину: для конкретной сессии нужен её пакет или Response, без догадок о FPS.

`idt-fixation-heatmap` 1.3.0 не заимствует предшествующий sample delta при начале
новой фиксации. Новые локальные heatmap checkpoints имеют v2; reader сохраняет
v1 как метод 1.2.0, без пересчёта/переобозначения старых фиксаций. При доборе
ingest допускает только известный legacy 1.2.0 overhang до 100 мс + 1 мс
квантизации, если начало внутри принятого участка и сохранены все остальные
bounds/identity/published-policy gates. Analytics исключает такие точки целиком,
не обрезает их в придуманные фиксации. Новый метод остаётся строгим; разные
duration methods не смешиваются в групповых heatmaps. Замороженный пакет/ключ
не переписываются ради приёма. Старый reader не должен принимать v2 как v1.

Сейчас top-level SessionFeature строго ограничен, но ряд summary/event объектов
намеренно допускает расширяемое внутреннее содержимое. Это риск contract drift:
новые аналитические поля должны получать явную схему, лимиты и тесты, а не
скрываться в произвольном JSON.

Размер JSON ingest ограничен 24 МиБ: единый `apps/shared/session-delivery-limits.js`
используется API default, checkpoint builder и final transport. Production Compose
явно задаёт `INGEST_BODY_LIMIT=24mb`; этот потолок действует только для
`POST /ingest`. Auth/default/identity/admission limits, сырой ввод, rate limits
и научные QC не расширяются. У типизированных `cognitiveResults` и
`experimentMeta.presentationPlan` общий отдельный бюджет до 1 200 000 ключей; остальные
части пакета сохраняют прежний бюджет. Крупные периодические серверные
резервные копии отправляются реже по размеру предыдущего тела, без изменения
локальных сохранений, явного повтора и финальной отправки.
Публикация планирует не более 1666 проб, оставляя бюджет на три попытки
в пределах 5000 фактических записей. Сбой локальной фиксации номера
не увеличивает серверную версию чекпоинта. При историческом stale-final
сохраняем исходный результат для сверки копий, не заменяем более свежий checkpoint.
413 — отдельное локализованное `tooLarge`, не «неверный формат» (422).
Отказ сохраняет pendingFinalUpload/finish key; никакого автоматического shrink,
усечения принятых проб или замены packet. Лимит относится к UTF-8 bytes JSON,
не длине строки, размеру ZIP или полному локальному raw export. Сжатое тело
не обходит лимит распакованного JSON. Повтор после 401 обновляет только token.
Регрессии: `long-session-delivery-size.test.mjs`, native тест в
`issue177-ingest.integration.test.js`, браузерный reload/retry в
`long-session-delivery-size.spec.ts`. Не отправлять participant-файлы в production
ради проверки; оригинальный пакет проверять только локально и вне Git.

Основные таблицы создаются миграциями `apps/api/migrations/`. Не менять
production schema вручную. Любая миграция обязана иметь проверяемый `up` и
безопасный `down`, описание backfill, lock/timeout impact и rollout/rollback.

Стимулы: новые файлы/папки личные по умолчанию; старые записи остаются общими
в проекте. Creator задаётся сервером; membership не даёт доступ к чужому личному
файлу. Только creator/platform-admin меняет sharing. Приглашение фиксирует protocol
definition и точные UUID/SHA-256 файлов; доступ к опубликованной версии для project
analytics не раскрывает личные неопубликованные замены. Изменения файлов, pinning
и preview backfill выполняются через `withMediaWrite`: это обязательная граница
согласованного DB/uploads backup. Не удалять старые версии при замене. Migration 17
запрещает `down` после появления версий; нужен согласованный pre-upgrade backup.
FFmpeg/ffprobe работают отдельными ограниченными процессами; версии image
фиксируются в runtime inventory, лицензии описаны в `docs/THIRD_PARTY_LICENSES.md`.
Готовые проверенные previews выдаются без media-write lock. Новые previews
учитываются в журнале операции и удаляются при rollback до COMMIT; historical
файлы не трогаются. При неизвестном исходе COMMIT возвращается
`media_write_uncertain`: originals/previews сохраняются для сверки, повтор мутации
не автоматический. Имя файла в storage генерируется сервером и не содержит
оригинального display name. Успех пакетной загрузки подтверждается пофайлово.
В конвертации source/workspace cleanup завершается до COMMIT публикации и
освобождения резерва. При отказе очистки операция остаётся восстанавливаемой,
а не completed с неучтёнными файлами. Audio проходит проверку декодирования,
квоты и диска, но не резервирует место под несуществующий poster.

## 10. Безопасность и приватность

### 10.1 Auth и authorization

Browser staff должен использовать `HttpOnly`, `Secure` в production,
`SameSite=Lax` cookie и CSRF header. Bearer JWT предназначен для внешнего API
client. Канонический permission module: `apps/api/security/permissions.js`.

Researcher/developer tabs фиксируют staff identity через `staff-session.js`. При смене
cookie-аккаунта в другой вкладке старый UI блокируется; workspace reads/writes
и ответы in-flight запросов не переходят к новому владельцу. `X-Staff-User-ID`
проверяется сервером до CSRF и tenant operations, но не выдаёт доступ сам по себе.
CSRF можно обновить и повторить запрос только при явном `csrf_token_invalid`
и совпадении staff identity. Для одновременных аккаунтов нужны отдельные
browser profiles/contexts. Язык researcher сохраняется в account workspace.

Staff HTTP выполняется через `apps/web/http-client.js` (`WecogHttp`), с deadline
на headers и body: обычные запросы 30 с, media/upload/export 10 мин, auth probe
15 с. Порядок классических scripts: api-base, http-client, account-storage,
staff-session, auth-guard; login намеренно без staff-session для смены аккаунта.
`page` отменяется при смене SPA route/project; `workspace` сохраняется между
разделами одного проекта, но не между проектами/аккаунтами; `document` нужен
общему списку проектов и auth/password, а не проектным данным. Все scopes
проверяют account/API context и отменяются на pagehide. Decode/validate внутри
reader callback, UI/cache side effects после подтверждённого завершения.
Список протоколов дополнительно принадлежит конкретному экрану: при его
замене отменять запрос и проверять владельца ответа до записи кэша. Карточка
проекта использует ID и тот же путь смены проекта, что и селектор. Ошибка
обновления списка не означает, что протоколов нет или что они не опубликованы.
Не повторять неизвестный результат мутации автоматически; abort не откатывает
server commit. Недоступный auth не очищает черновики, неподтверждённый logout
не выдаётся за успешный. Мигрировать consumer и HTML dependency/cache version
вместе; не подменять глобальные Response/body readers.

В библиотеке стимулов shell следует выбранному проекту, но остаётся привязан
к staff account и DOM-владельцу. AOI/upload/folder dialogs привязаны также
к исходным project/API/generation/hash: после ухода или смены контекста
нельзя открывать их поздним ответом, сохранять через старые controls или
вызывать builder callbacks. Scoped preview observers и layout callbacks
освобождаются при unmount; shared workspace media cache не очищается из-за
обычной навигации. Cancel naming dialog завершает promise и отзывает только
его собственные preview URLs; после подтверждения их освобождает uploader.
После persisted pageshow библиотека монтируется заново, без старых dialogs
и без повторной отправки мутаций. Проверки: `stimulus-ui-lifecycle.test.js`,
`stimulus-lifecycle.spec.ts`, общий `test:staff-regression`.

Participant media preparation использует `session-runtime/media-preload.mjs`:
максимум три полных download/decode задачи, не только три fetch-запроса.
Сохранять порядок metadata rows, shared HTTP 429 cooldown и повторное использование
того же publication/version/hash. Временные image/video probes очищают handlers,
timers и src при любом исходе; video дополнительно pause/load без src. Успешный
Blob URL остаётся у invitation owner; failed URL отзывается. Не отзывать cached
media при очистке probe и не менять RT onset/readiness или offline retry policy.
Это ограничение временной подготовки, а не общий бюджет retained Blob cache.

Повторная публикация сохраняет публичную ссылку протокола и создаёт новую
immutable protocol/media publication. Допущенная сессия остаётся привязана к
своему snapshot; новые участники получают актуальную публикацию. Checkpoint
другого invitation не восстанавливается при открытии нового кода из URL.

Self-service `PATCH /auth/me/password` проверяет текущий пароль и атомарно
сопоставляет сохранённый hash и `token_version` перед обновлением. Смена
отзывает старые сеансы; browser caller получает новую cookie и CSRF token.
Frontend сообщает об успехе только после подтверждения API и сохраняет новый
CSRF. Пароли не обрезаются/не нормализуются, не сохраняются в browser storage
и не возвращаются в validation errors. Минимум - 12 символов, максимум -
72 UTF-8 байта; ограничения согласованы между формой и API.
Смена языка/SPA-маршрута не снимает in-flight guard и не теряет ответ API.
Между перерисовками хранится только статус запроса, не пароль.

В legacy frontend ещё существуют чтения `emocog_api_token` из `localStorage` и
developer compatibility paths. Не добавлять новые записи токена в
`localStorage`; постепенно удалить эти чтения после миграционного теста.

Public registration не создаёт staff privileges. Platform-admin создаётся
только операционной командой `npm run admin:bootstrap`. Нельзя добавлять email,
env или localhost admin bypass.

### 10.2 Participant boundary

Invitation code является bearer credential. Entry pages обязаны иметь
`Referrer-Policy: no-referrer`, URL очищается после admission, а ingest token
имеет короткий TTL и полный tuple binding. Долгосрочная цель — обмен invitation
URL на server-side participant cookie/session.

Unknown invitation не создаёт fallback row. `used_runs` резервируется атомарно
и не превышает `max_runs` при concurrency. Политика abandoned admissions пока
требует продуктового и юридического решения.

### 10.3 Ingest

До записи проверяются CORS, body limit, JSON shape, depth/array/string limits,
PII и token. Session/features/QC/proxy записываются в одной транзакции с lock и
rollback. Replay одинакового `Idempotency-Key` не создаёт дубли; другой key для
завершённой session возвращает conflict.

### 10.4 Uploads и conversion

PDF/PPT/PPTX проверяются по extension и binary signature. Ограничиваются bytes,
pages, timeout и concurrency. LibreOffice/Poppler запускаются только с
server-owned temporary paths. Проверять path traversal, symlink escape,
archive/document bombs, cleanup при исключении и MIME ответа.

`security/native-process.js` используется как документными конвертерами, так
и FFmpeg/ffprobe: environment allowlist, byte limits для обоих output streams,
POSIX process-group kill и Linux resource wrapper. Это не отдельный
filesystem/network sandbox. Исключение `resourceLimits: false` допустимо в
тестовых Node CLI fixtures, не в production-настройках декодеров.

### 10.5 Browser security

API security headers не заменяют CSP для static frontend, которую должен
выставлять nginx. Legacy researcher UI содержит большие inline style/script
блоки, что усложняет строгий CSP. Не ослаблять XSS escaping ради отображения
API/import/localStorage данных. Не использовать `innerHTML` с недоверенными
значениями без явной sanitizer/escaping стратегии.

Staff documents по умолчанию получают `camera=(), microphone=(), geolocation=()`.
Точное исключение `/apps/web/developer/emotion-test.html` разрешает только
`camera=(self)`; микрофон, геолокация и соседние staff paths остаются запрещены.
Это policy документа, не выдача роли или разрешения пользователя: перед камерой
сохраняются fresh `/auth/me`, identity и admin/developer checks. Не заменять
точное исключение разрешением для всего `/apps/web/` или developer-каталога.
Image smoke проверяет единственный policy header, query URL и соседние пути.

### 10.6 Логи

Неожиданные ошибки канонических API handlers передаются в
`security/error-log.js`: новый allowlisted diagnostic с component/errorId и
известным системным/SQLSTATE-кодом. Не передавать в console исходный Error,
его message/detail/query/stack или произвольный code. Логи reverse proxy,
startup и native tools требуют отдельной проверки и не покрываются этим helper.

Не логировать:

- `Authorization`, cookie, CSRF и ingest token;
- invitation code и URL с ним;
- email, телефон и иные PII;
- raw landmarks, frames, image buffers и audio samples;
- absolute server paths и SQL bind values с чувствительными данными.

Технический лог может содержать correlation ID, route template, status, safe
error code, latency, module/channel и redacted session ID.

Participant debug требует одновременно `WECOG_ALLOW_DEBUG === true` в явно
диагностической сборке и opt-in `wecog_debug=1`/`?debug=1`; URL сам по себе не
разрешает диагностику. Bundle `technical_only.v2` не должен включать Error
message/stack, ответы анкет, идентификаторы, URL с credentials или raw media.
Regex-redaction не гарантирует анонимность произвольного свободного текста.
В канонических экранах участника использовать `participant-diagnostic.mjs`
вместо прямых вызовов console. Тяжёлые сводки передавать функцией, чтобы не
строить их при выключенной диагностике. Ошибки загрузки в пользовательском
состоянии и выгрузке хранят категорию/статус, а не текст и тело ответа API.
Сбой скачивания JSON должен оставлять кнопку доступной, показать сообщение
и освободить временный Blob URL.
Клавиши диагностики: только физический code в измерительных фазах, никогда
в editable/shadow input, при IME или modifier; не перехватывать RT-ввод.
`stop/dispose` HUD обязаны снимать owned listeners/RAF; диагностический отказ
не должен останавливать измерительный runtime. Проверки входят в
`diagnostics-lifecycle.spec.ts` и обязательный `test:frame-workers`.

Standalone диагностика разработчика для ЧСС/дыхания, FACS, корпуса и QC
использует классы participant pipeline и стандартные параметры протокола.
Аудиодиагностика использует SessionAudioCollector; RT открывает канонический Hub.
Не добавлять второй детектор, веса, цикл камеры или пороги только для тестового UI.
Персональная калибровка, конфигурация опубликованного протокола и его QC
проверяются в полной сессии. Перед датчиком проверять роль, текущий аккаунт
и Permissions-Policy; не ослаблять политику или отправлять измерения из диагностики.

Legacy `ProtocolRunner` не является каноническим participant flow. Его
`stop/dispose` отменяют загрузку и принадлежащие экрану интервалы/обработчики;
поздний callback не меняет новую generation. После неуспешной загрузки нельзя
начать прежний протокол вместо запрошенного. Legacy calibration/stimuli
placeholders не заменяют настоящую калибровку и предъявление стимулов.

## 11. UX для когнитивных исследований

Researcher UI может быть насыщенным, participant UI должен минимизировать
когнитивную нагрузку и экспериментальное вмешательство.

Правила participant UX:

- один главный action на экран;
- инструкция отделена от trial физически и состоянием runtime;
- формулировки короткие, нейтральные и не подсказывают ожидаемую реакцию;
- feedback не перекрывает stimulus/AOI и не меняет salience условий;
- alert имеет понятную причину, способ исправления и доступную кнопку закрытия;
- цвет не является единственным носителем значения;
- keyboard focus, reduced motion, контраст и target size проверяются;
- таймер начинается после готовности stimulus/assets, а не после открытия DOM;
- layout shift, animation и network latency не входят в RT незаметно;
- язык и wording версионируются вместе с protocol;
- camera/quality UI показывается только тогда, когда помогает исправить условия;
- participant не видит исследовательскую аналитику и меню модулей.

Для researcher UX сохранять явную иерархию:

```text
organization -> project -> protocol -> publish -> invitation -> monitoring
             -> session/results -> analytics snapshot -> export
```

Текст из API/импортов/названий выводить через `textContent`/DOM nodes или
context-appropriate escaping, не как HTML/inline JavaScript. Особые JSON-ключи
(`__proto__`, `constructor`) не дают права писать в унаследованные объекты:
legacy bridge merge использует own data properties. `null`, пустая строка,
boolean/array не считаются измеренным нулём в числовых адаптерах аналитики.
HTML-эвристика сама по себе не доказывает XSS; вести source-to-sink evidence.
Regression: `playwright.html-security.config.ts`, `html-data-boundaries.test.js`.
После загрузки прав direct admin route обновляется на основании server
permissions, а кешированные admin/role не разрешают управление доступами.

Цель доступности — WCAG 2.2 AA, но автоматические проверки не заменяют
keyboard/screen-reader и human review. Изменения participant UX требуют
проверки исследователем на отсутствие bias/confound, а не только визуального
одобрения.

## 12. Сильные стороны текущего решения

- Privacy-oriented browser processing и отсутствие штатной отправки raw video.
- Один frame pipeline вместо конкурирующих MediaPipe loops.
- Разделённые gaze signals и target-blind prediction.
- Независимая gaze validation и rollback correction при ухудшении.
- Единая state machine, repeat queue, IndexedDB recovery и idempotent finish.
- Typed/versioned participant transport и опубликованные JSON Schema.
- Атомарный ingest, immutable participant binding и concurrency controls.
- Централизованный RBAC/tenant permission module.
- Server-owned file paths и ограниченная document conversion pipeline.
- Snapshot-based analytics, explicit missingness/QC и participant-equal group
  aggregation.
- CSV formula-injection protection и export provenance/hash.
- Vendored MediaPipe runtime/models с зафиксированными лицензиями и hash.
- Наличие unit, contract, PostgreSQL integration и Playwright tests.

## 13. Слабые места и риски

### P0: блокируют production approval

| Риск | Почему важен | Требуемое закрытие |
| --- | --- | --- |
| Нет обязательного CI/branch protection | Локально пройденные тесты не защищают develop | migration, API, PostgreSQL, Playwright, SAST/secret/dependency gates |
| Process-local rate limiter | Не согласован между несколькими API instances | reverse-proxy/Redis limiter и distributed tests |
| Local uploads | Не durable и плохо масштабируются | object storage/on-prem durable storage, backup и confinement tests |
| Нет production-like backup/restore/load drill | Возможна невосстановимая потеря данных | runbook, RPO/RTO, restore evidence, alerts |
| Нет независимого security review | Legacy DOM/XSS и business logic могут быть пропущены | white-box audit по OWASP ASVS и retest |
| Нет real-device scientific acceptance | Unit/E2E не доказывают точность сигналов | preregistered benchmark и ground truth |
| Legal data classification не утверждена | Gaze/face/health context может менять режим обработки | data map, consent, retention и legal audit |

### P1: высокий технический и продуктовый долг

| Риск | Наблюдение | Направление |
| --- | --- | --- |
| Monolithic frontend | `researcher-builder.js` > 3300 строк, `researcher.html` > 3100 | декомпозиция без преждевременной смены стека |
| Duplicate legacy files | `new/updated/phase*` затрудняют поиск entrypoint | migration map, удаление только после tests |
| Auth compatibility remnants | frontend ещё читает bearer из localStorage | cookie-only browser path и regression tests |
| Static inline UI | строгий CSP и cache invalidation сложнее | внешние versioned assets, CSP nonce/hash strategy |
| Broad nested aggregate objects | schema drift и скрытые PII поля | versioned sub-schemas и field-level limits |
| Final-only server upload | длинная offline/session потеря всё ещё риск | encrypted/minimized recoverable chunks или утверждённая durable policy |
| IndexedDB/memory pressure | длинные сессии и raw arrays могут исчерпать quota | multi-hour memory/quota/reload stress |
| Invitation in URL | остаётся в browser history/profile threat model | server-side participant session exchange |
| Abandoned admission policy | run расходуется без завершённого результата | retention/status UX и controlled operator action |
| Нет централизованной observability | сложно отличить module, QC и network failures | redacted metrics, traces, SLO/alerts |
| Audio scientific validation | Opt-in adapter есть; акустические proxies не равны диагнозу/эмоциям | consent, quality gates, reference validation, явная missingness |

### P2: методические риски

- webcam gaze не достигает универсальной lab-grade точности;
- calibration может переобучиться на конкретную позу/освещение;
- OOD rejection улучшает правдивость, но повышает missingness;
- webcam EAR/PERCLOS чувствителен к очкам, FPS и анатомии век;
- rPPG зависит от движения, света, compression и skin-tone performance;
- emotion labels требуют demographic fairness и construct-validity review;
- VPC Felidae может иметь uncontrolled visual salience и category familiarity;
- gaze drawing смешивает зрительно-пространственный навык, eye control,
  calibration error и feedback learning;
- pointer-intent RT зависит от устройства и task context;
- body pose из одной камеры даёт 2D/relative proxies, а не точную кинематику;
- multiple comparisons и Level 2 analytics нельзя включать без заранее
  утверждённой статистической модели и minimum-N policy.

## 14. Локальный запуск

Требования: Node.js 22+, PostgreSQL 16 (версия CI), Python 3.10+,
современный браузер и камера; FFmpeg/ffprobe нужны для media preview,
LibreOffice и Poppler для document conversion. Полная инструкция локальной
БД, env и bootstrap staff находится в разделе «Быстрый старт» `README.md`.
Один статический сервер без API и БД не запускает опубликованный протокол.

```bash
cd apps/api
test -f .env || cp .env.example .env
# Для локальной БД: FORCE_HTTPS=false, TRUST_PROXY_HOPS=0,
# HOST=127.0.0.1, CORS_ORIGINS=http://127.0.0.1:4173 и свой JWT_SECRET.
npm ci
npm run migrate:up
npm start
```

Из корня репозитория:

```bash
python3 -m http.server 4173 --bind 127.0.0.1
```

Открыть:

```text
http://127.0.0.1:4173/apps/web/developer/login.html
http://127.0.0.1:4173/apps/web/researcher.html
http://127.0.0.1:4173/apps/participant-web/run_new.html?code=<CODE>
```

Не использовать production DB для тестов и миграционных экспериментов. Для
камеры нужен secure context: localhost допустим браузером, production обязан
работать по HTTPS. Настройки production `.env` не должны копировать dev
fallbacks.

## 15. Тестовая матрица

Минимальная проверка зависит от области изменения.

| Изменение | Обязательные проверки |
| --- | --- |
| API/contract/security | `cd apps/api && npm test` |
| SQL/migration/tenant/ingest | отдельная test DB и `s2-postgres.integration.test.js` |
| Researcher/participant UI | Playwright targeted spec + typecheck |
| Analytics/AOI/export | analytics Playwright config + API contract tests |
| RT mapping | Node tests + `npm run test:rt-python` |
| Gaze/blink/filter | signal unit tests + real-device benchmark plan/evidence |
| rPPG/emotion/body | unit/synthetic tests + reference-device validation |
| PDF/PPT/PPTX | signature/boundary/cleanup tests + real conversion smoke |
| Dependency/model update | license/hash update, audit, full browser smoke |
| Production snapshot/deploy gate | `python3 -B -m unittest discover -s deploy/production/tests -v`, `cd apps/api && npm test` |

Команды:

```bash
cd apps/api
npm test
npm run test:rt-python

cd ../autotests
npm ci
npm run typecheck
npx playwright test tests/session-runtime.spec.ts
npx playwright test --config=playwright.analytics.config.ts
npx playwright test --config=playwright.staff-http.config.ts
npx playwright test --config=playwright.staff-regression.config.ts
npm run test:html-security
npm run test:frame-workers
npm run test:fps
```

PostgreSQL integration запускать только с отдельной БД:

```bash
cd apps/api
S2_TEST_DATABASE_URL=postgres://... \
  npm run test:postgres
```

`test:postgres` последовательно выполняет security/concurrency и protocol
persistence suites. Обязательный frame-pipeline job также выполняет
изолированные staff HTTP, HTML/data и staff regression tests в Chromium/Firefox
на Linux. WebKit на macOS запускается отдельно через `macos-webkit.yml` при
правках камеры, MediaPipe, обработки кадров или совместимости с Safari.
Не переносить модельные Worker tests обратно в Linux headless WebKit без
подтверждённого Worker WebGL2 и отдельной приёмки.
Loopback-сервер тестов явно задаёт MIME `.js`/`.mjs` и WASM, независимо от
ассоциаций реестра Windows. Oracle владения масками сравнивает один результат
инференса через одинаковый MaskReader; численные допуски не заменяют сохранение
QC. Подготовка звукового sink в CI ограничена по времени, включая установку
пакетов; таймаут сети не ограничивает общую длительность медленной загрузки.
После повторных зависаний EC2 APT-зеркала CI использует HTTPS origin Ubuntu
только для этих Ubuntu URI. Не менять suites/components/Signed-By, сторонние
репозитории или проверку подписей. Загрузка пакетов не является тестом продукта.

Дополнительно перед передачей:

PostgreSQL release gate запускает отдельный disposable-контейнер через
`scripts/start-ci-postgres.sh`: оба registry-источника закреплены одним digest,
проверка готовности обязательна, порты доступны только на loopback. Скрипт
не заменяет существующий контейнер и вне CI требует явного разрешения local test.

Production snapshot gate: `deploy/production/predeploy-snapshot.py` выполняется
на runner после успешного DB/media backup и до миграций/deploy. Ротация касается
только `READY`-снимков заданного folder/disk с `app=wecog`, `reason=predeploy` и
каноническим именем `wecog-predeploy-*`; `protected=true` исключает удаление.
Последний прежний `READY` сохраняется до подтверждения нового. Дополнительное
удаление по одному разрешено только при явной snapshot quota error; ошибки
доступа, CLI/JSON и таймауты останавливают выпуск. Все production workflows
используют одну concurrency group `wecog-production`, без отмены активного job.

```bash
git diff --check
git status --short
rg -n '^(<<<<<<<|=======|>>>>>>>)' . --glob '!**/node_modules/**'
```

Если среда не позволила запустить тест, написать это явно. Нельзя заменять
непройденный тест предположением «должно работать».

## 16. Рабочий процесс ИИ-агента

### 16.1 Перед изменением

Новые feature/fix PR направлять только в `develop`. Перенос `develop` в
`main` выполняет пользователь после проверок. Синхронизация этих долгоживущих
веток использует обычный merge commit, не squash/rebase и не force-push.

1. Выполнить `git status --short --branch`.
2. Не откатывать чужие изменения и не очищать dirty worktree.
3. Найти canonical entrypoint и все consumers через `rg`.
4. Прочитать ближайшие tests и соответствующий contract/doc.
5. Определить data/security/scientific invariants, затронутые правкой.
6. Для временно изменяемой информации проверить официальный первичный источник.
7. Для рискованной операции сформулировать rollback до редактирования.

Если во время работы появились неожиданные изменения, которых агент не делал,
остановиться и запросить решение пользователя.

### 16.2 Во время изменения

- делать минимальный coherent diff;
- не вводить новый framework только ради локального удобства;
- сохранять vanilla HTML/CSS/JS patterns до утверждённой миграции;
- использовать parameterized SQL;
- проверять authorization server-side, а не скрытием кнопки;
- не доверять ID, role, path, MIME, session state и timestamps клиента;
- обновлять schema, producer, validator и consumer одним изменением;
- добавлять regression test до или вместе с исправлением бага;
- не снижать quality/security threshold ради зелёного теста без evidence;
- не менять научные thresholds без benchmark и версии метода;
- не добавлять raw biometric media в payload, logs, fixtures или screenshots;
- для UI сохранять нейтральность задания и доступность.

### 16.3 После изменения

1. Запустить targeted tests.
2. Запустить более широкий suite для общей инфраструктуры.
3. Проверить negative и edge cases.
4. Проверить teardown, retry, reload/offline и duplicate action, если применимо.
5. Проверить role × operation × own/foreign tenant для access changes.
6. Обновить docs, contract version, migration notes и third-party licenses.
7. Составить мини-отчёт.

Мини-отчёт должен содержать:

- внесённые правки;
- технические новые включения;
- особенности реализации;
- спорные вопросы и решения;
- затронутые API/schema/migration;
- security/privacy impact;
- scientific/measurement impact;
- выполненные тесты и точные результаты;
- непротестированное и residual risks;
- rollout и rollback для существенной правки.

## 17. Обязательные edge cases

Для session/runtime:

- double-click и повторный finish;
- reload на instruction, trial, finish и после accepted ingest;
- offline до finish, во время fetch и после server commit до ответа;
- camera track ended, permission denied и MediaPipe exception;
- краткий и длительный low light/head movement/FPS drop;
- invalid trial subset и repeat queue без повторения валидных trial;
- смена viewport/zoom/camera pose после calibration;
- teardown всех tracks/listeners/timers/workers.

Для API/security:

- missing/expired/mismatched token;
- own, same-org foreign-project и foreign-org resources;
- IDOR/BOLA и mass assignment;
- parallel `used_runs`, duplicate idempotency key и forced late rollback;
- malformed/deep/oversized JSON и unknown/PII fields;
- SQL/XSS/CSV formula payloads;
- absolute path, `..`, encoded traversal, Windows path и symlink escape;
- MIME/signature mismatch, archive bomb, timeout и cleanup;
- revoked staff token, changed password/role и CSRF absent/mismatch;
- CORS exact-origin, proxy IP and rate-limit behavior.

Для signal processing:

- no face, multiple faces, partial face, glasses and glare;
- 15/30/60 FPS, dropped and duplicate timestamps;
- head translation without eye movement и eye movement without head motion;
- off-screen gaze, OOD pose и calibration edge targets;
- correction improves training but worsens independent validation;
- natural blink versus long closure;
- low quality rPPG with a plausible but false spectral peak;
- device/browser performance degradation over a long session.

## 18. Definition of Done

Работа считается технически завершённой только если:

1. Поведение соответствует задаче и canonical architecture.
2. Security/privacy/scientific invariants сохранены.
3. Contract и migration совместимы или явно versioned.
4. Positive, negative, edge и regression tests добавлены и пройдены.
5. UI проверен на desktop/mobile и keyboard path, если он затронут.
6. Нет merge markers, syntax errors и `git diff --check` ошибок.
7. Third-party license/source/hash обновлены при изменении assets.
8. Документация и мини-отчёт отражают фактический код.
9. Непроверенные hardware/scientific свойства названы ограничениями.
10. Есть review ответственного и финальная приёмка тимлида/техлида.

ИИ-агент не закрывает GitHub Issue только на основании локального diff: нужны PR,
зелёный CI и человеческая приёмка по roadmap.

## 19. Научная приёмка

Для каждого измерительного канала до продуктовых выводов зафиксировать:

| Поле | Требование |
| --- | --- |
| Construct | что именно измеряется и чего метрика не измеряет |
| Ground truth | референсное устройство или ручная разметка |
| Population | возраст, зрение, очки, skin tone и другие применимые подгруппы |
| Devices | камеры, разрешения, FPS, браузеры, OS, экраны |
| Conditions | свет, движение, дистанция, окклюзия, длительность |
| Metrics | accuracy, precision, latency, missingness, sensitivity/specificity |
| Baseline | предыдущая версия и простой baseline |
| Validation | независимые targets/sessions/participants, не training data |
| Thresholds | заранее заданные acceptance thresholds |
| Statistics | sample size, uncertainty, exclusions, multiple comparisons |
| Versioning | model, code, protocol, stimulus и calibration version |

Нельзя оптимизировать алгоритм на session-файле конкретного участника и затем
называть этот же файл независимой validation.

## 20. Внешние источники

Использовать первичные, официальные или рецензируемые источники. Проверять
актуальность стандартов и лицензий перед релизом.

### Web ML и координаты

- [MediaPipe Face Landmarker for Web](https://developers.google.com/edge/mediapipe/solutions/vision/face_landmarker/web_js)
- [MediaPipe, Apache-2.0 license](https://github.com/google-ai-edge/mediapipe/blob/master/LICENSE)
- [CSSOM View: `getBoundingClientRect`](https://drafts.csswg.org/cssom-view/#dom-element-getboundingclientrect)
- [Visual Viewport API](https://wicg.github.io/visual-viewport/)

### Gaze, blinks и pose

- [MPIIGaze: Real-World Dataset and Deep Appearance-Based Gaze Estimation](https://arxiv.org/abs/1711.09017)
- [Offset Calibration for Appearance-Based Gaze Estimation via Gaze Decomposition](https://openaccess.thecvf.com/content_WACV_2020/html/Chen_Offset_Calibration_for_Appearance-Based_Gaze_Estimation_via_Gaze_Decomposition_WACV_2020_paper.html)
- [1 Euro Filter](https://doi.org/10.1145/2207676.2208639)
- [Eye-Blink Detection Using Facial Landmarks](https://cmp.felk.cvut.cz/ftp/articles/cech/Soukupova-TR-2016-05.pdf)
- [PERCLOS validity report](https://rosap.ntl.bts.gov/view/dot/113)
- [BlazePose](https://arxiv.org/abs/2006.10204)

### rPPG

- [Algorithmic Principles of Remote PPG](https://doi.org/10.1109/TBME.2016.2609282)
- [Robust Pulse Rate from Chrominance-Based rPPG](https://doi.org/10.1109/TBME.2013.2266196)

### Cognitive paradigms

- [The visual paired-comparison task as a measure of declarative memory](https://pmc.ncbi.nlm.nih.gov/articles/PMC17349/)
- [Eye Tracking During a VPC Task as a Predictor of Early Dementia](https://pmc.ncbi.nlm.nih.gov/articles/PMC2701976/)
- [Eye-tracking paradigms for MCI: systematic review](https://pmc.ncbi.nlm.nih.gov/articles/PMC10399700/)
- [Digital and paper drawing tests: systematic review and meta-analysis](https://pmc.ncbi.nlm.nih.gov/articles/PMC9381608/)

Эти статьи обосновывают исследовательские парадигмы, но не валидируют текущую
реализацию EmoCog автоматически.

### Security, privacy и UX

- [OWASP ASVS](https://owasp.org/www-project-application-security-verification-standard/)
- [OWASP API Security Top 10](https://owasp.org/API-Security/)
- [WCAG 2.2](https://www.w3.org/TR/WCAG22/)
- [Федеральный закон № 152-ФЗ «О персональных данных»](https://ips.pravo.gov.ru/api/ips/legislation/document?baseid=None&hash=98490812b3409e2a8d78a11ca9010f434ea3d9250a11dbbdb78690cd5551bdd6)

Правовую применимость, категории данных, основания обработки, локализацию,
retention и тексты согласий должен подтвердить независимый юрист по фактической
data-flow схеме и deployment, а не ИИ-агент.

## 21. Поддержание этого файла

Обновлять `AGENTS.md` в том же PR, если изменились:

- canonical entrypoint или структура приложения;
- session state machine или participant flow;
- API/schema/migration/auth/tenant model;
- состав фоновых signal modules;
- data-flow raw/aggregate данных;
- научная интерпретация или acceptance benchmark;
- лицензия/версия MediaPipe, модели, stimulus или dependency;
- production gates и обязательные тестовые команды.

Не превращать этот документ в журнал изменений. Историю реализации хранить в
`docs/reports/`, а здесь оставлять только актуальные правила и карту системы.
