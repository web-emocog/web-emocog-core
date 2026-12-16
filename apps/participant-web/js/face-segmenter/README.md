# Face Segmenter Module

Модуль сегментации лица на основе MediaPipe Image Segmenter для детекции окклюзии.

**Версия:** 1.2.0

## Описание

Face Segmenter анализирует видеокадры и определяет:
- Области лица (кожа, волосы, фон)
- Окклюзию лица руками (body_skin в области лица)
- Видимость ключевых областей лица
- Симметрию лица

## Структура модуля

```
js/
├── face-segmenter.js      # Browser Wrapper (основной файл для подключения)
└── face-segmenter/
    ├── index.js           # Entry point для ES modules
    ├── FaceSegmenter.js   # Основной класс
    ├── constants.js       # Индексы классов и лэндмарок
    ├── thresholds.js      # Пороговые значения
    ├── mask-analyzer.js   # Анализ масок сегментации
    ├── region-analyzer.js # Анализ областей лица
    ├── symmetry-checker.js # Проверка симметрии
    └── visualization.js   # Визуализация масок
```

## Зависимости

Используются закреплённые локальные MediaPipe, WASM и модели из
`js/vendor/mediapipe/`, не CDN или `latest`. В протоколе сегментатор получает
общий кадр из `session-runtime/frame-pipeline.js`; не создавайте рядом
второй цикл обработки камеры.

## Быстрый старт

### Browser (без сборщика)

```html
<p id="modelStatus" role="status"></p>
<script type="module">
    import { FilesetResolver, ImageSegmenter } from './js/vendor/mediapipe/vision_bundle.mjs';
    import { FaceSegmenter } from './js/face-segmenter/index.js?v=20261109-media1';
    Object.assign(window, { FilesetResolver, ImageSegmenter });
    const status = document.getElementById('modelStatus');
    const segmenter = new FaceSegmenter({
        onInitialized: () => { status.textContent = 'Модель готова'; },
        onError: () => { status.textContent = 'Модель недоступна. Повторите подготовку.'; }
    });
    
    await segmenter.initialize();
    
    // В цикле анализа:
    const result = await segmenter.segmentFrame(videoElement, faceLandmarks);
    
    // Передавайте result в QC; техническая ошибка не означает наличие руки.
</script>
```

### ES Modules

```javascript
import { FaceSegmenter } from './face-segmenter/index.js';

const segmenter = new FaceSegmenter();
await segmenter.initialize();
```

`onInitialized` и `onError` — необязательные уведомления. Их исключение или
отклонённый Promise не запускает второй backend и не меняет результат
`initialize()`. Исходный Error в `onError` оставлен для совместимости,
но не должен целиком попадать в консоль или JSON.

После окончательного сбоя инициализации `segmentFrame()` возвращает
техническую ошибку, не загружая модель на каждом кадре. Повтор запускается
явным `initialize()`, `reset()` с последующим анализом либо новой подготовкой.
Принятый готовый экземпляр при `reset()` не загружается заново.
Коды ошибок диагностики ограничены до сброса экземпляра; исходные маски и
координаты в них не записываются.

## API

### Конструктор

```javascript
new FaceSegmenter(options)
```

| Параметр | Тип | По умолчанию | Описание |
|----------|-----|--------------|----------|
| `runningMode` | `string` | `"VIDEO"` | Режим работы (`"VIDEO"` или `"IMAGE"`) |
| `segmentationType` | `string` | `"selfie_multiclass"` | Тип модели |
| `maskConfidence` | `number` | `0.5` | Порог уверенности маски |
| `minSkinVisibility` | `number` | `0.6` | Минимум видимости кожи |
| `minTotalFaceSkin` | `number` | `0.55` | Минимум кожи лица |
| `hairOcclusionThreshold` | `number` | `0.25` | Порог окклюзии волосами |
| `handOcclusionThreshold` | `number` | `0.05` | Порог окклюзии рукой (в области) |
| `globalHandThreshold` | `number` | `0.08` | Legacy diagnostic option, не самостоятельный gate |
| `maxAsymmetry` | `number` | `0.30` | Максимальная асимметрия |
| `onInitialized` | `Function` | `null` | Callback при инициализации |
| `onError` | `Function` | `null` | Callback при ошибке |

### Методы

| Метод | Параметры | Возвращает | Описание |
|-------|-----------|------------|----------|
| `initialize()` | - | `Promise<boolean>` | Инициализация модели |
| `segmentFrame(video, landmarks)` | HTMLVideoElement, Array | `Promise<Object>` | Сегментация кадра |
| `getLastResult()` | - | `Object` | Последний результат |
| `reset()` | - | `void` | Сброс состояния |
| `dispose()` | - | `void` | Освобождение ресурсов |

## Классы сегментации

MediaPipe Selfie Multiclass Segmenter возвращает 6 классов:

| Индекс | Название | Описание |
|--------|----------|----------|
| 0 | `background` | Фон |
| 1 | `hair` | Волосы |
| 2 | `body_skin` | Кожа тела (включая руки!) |
| 3 | `face_skin` | Кожа лица |
| 4 | `clothes` | Одежда |
| 5 | `others` | Аксессуары и прочее |

Класс `body_skin` включает шею, руки и другую кожу тела, а не только руки.
Это не отдельная hand-detection модель. Для gate используется только
региональная эвристика внутри локализованного контура лица.

## Формат выходных данных

### segmentFrame() результат

```javascript
{
    maskAnalysis: {
        hasData: true,
        classDistribution: {
            background: { count: 12500, ratio: 0.45 },
            hair: { count: 3200, ratio: 0.12 },
            body_skin: { count: 800, ratio: 0.03 },
            face_skin: { count: 8500, ratio: 0.31 },
            clothes: { count: 2000, ratio: 0.07 },
            others: { count: 500, ratio: 0.02 }
        },
        faceRegion: {
            boundingBox: { x: 0.2, y: 0.1, width: 0.6, height: 0.8 },
            stats: {
                totalPixels: 15000,
                faceSkin: 12000,
                hair: 1500,
                bodySkin: 200,
                background: 800,
                clothes: 300,
                others: 200
            },
            ratios: {
                faceSkin: 0.80,
                hair: 0.10,
                bodySkin: 0.013,
                background: 0.053,
                clothes: 0.02,
                others: 0.013,
                totalSkin: 0.813,
                occlusion: 0.133
            }
        }
    },
    
    faceVisibility: {
        isComplete: true,
        score: 95,
        issues: [],
        regions: {
            globalBodySkinRatio: 0.013,
            totalFaceSkinVisibility: 0.80
        },
        handDetected: false,
        thresholds: { /* текущие пороги */ }
    },
    
    isComplete: true,
    score: 95,
    issues: [],
    timestamp: 1706889600000,
    frameSize: { width: 640, height: 480 }
}
```

### Возможные issues

| Issue | Описание |
|-------|----------|
| `no_data` | Нет данных сегментации |
| `hand_on_face` | Обнаружена рука на лице |
| `low_skin_visibility` | Низкая видимость кожи лица |
| `hair_occlusion` | Волосы закрывают лицо |

## Интеграция с QCMetrics

```javascript
// Инициализация
const segmenter = new FaceSegmenter();
const qcMetrics = new QCMetrics();

await segmenter.initialize();
qcMetrics.start();

// В цикле анализа
async function analyzeLoop() {
    const precheckResult = await precheckAnalyzer.analyzeFrame(video);
    const landmarks = precheckResult.landmarks;
    
    // Передаём landmarks для точного определения области лица
    const segmenterResult = await segmenter.segmentFrame(video, landmarks);
    
    // Передаём оба результата в QCMetrics
    qcMetrics.processFrame(precheckResult, segmenterResult);
    
    // QCMetrics использует региональные *_hand_occluded, не глобальный handDetected.
    // В canonical runtime предупреждения показывает SessionQualityDetector
    // после sustained gate; не создавайте второй анализирующий цикл.
}
```


## Алгоритм детекции окклюзии

1. **Определение области лица:**
   - При валидных landmarks пиксели отбираются внутри упорядоченного face oval,
     без padding под подбородком; региональные rectangles также обрезаются им.
   - Прямоугольный fallback без mesh остаётся только диагностикой. Он не может
     подтвердить видимость: `face_region_unavailable` оставляет gate закрытым.

2. **Анализ классов в области лица:**
   - Считаем пиксели каждого класса
   - Вычисляем соотношения

3. **Детекция руки:**
   - `globalBodySkinRatio` диагностический, не добавляет `hand_on_face` сам.
   - `handDetected` опирается на in-face regions, с прежними численными порогами.
   - Canonical runtime и итоговый QC используют только региональные
     `*_hand_occluded`. Методика summary: `regional_hand_evidence.v2`;
     глобальный `handDetected`/`hand_on_face` не бракует лицо автоматически.

В ходе задания visibility result имеет `method: face_oval_regions.v1`, а mask faceRegion
`sampling.method: face_oval_pixels.v1`. Не пересчитывать исторические результаты
или смешивать их с новым методом молча. Inline fallback и Worker используют
одни чистые анализаторы. Поддерживающая геометрия хранится в WeakMap, не в
enumerable/transfer данных; Worker по-прежнему не возвращает raw mask на UI.

Только пречек передаёт `precheck=true` (`precheck_oval_regions.v2` при наличии
контура). Он дополнительно проверяет боковые участки щёк внутри овала на
`body_skin` и требует видимости носа, рта и подбородка. Если вместо зоны
определяется фон или недостаточно данных, это не означает, что видна рука.
Численные пороги классов не изменены. Если единственный признак руки находится
на подбородке, видны нос и рот и достаточно кожи лица на подбородке, модуль
`../precheck-chin.mjs` один раз повторяет сегментацию участка **того же кадра**.
Сторона квадрата до 2,3 размера лица с ограничением по размеру исходного кадра.
Нужны все восемь видимых зон и отсутствие ошибок. Повтор не добавляет кадр
в окно допуска, не меняет исходные координаты зон и не запускается во время проб.

4. **Проверка видимости кожи:**
   - Если `faceSkin ratio < minTotalFaceSkin (0.55)` → `low_skin_visibility`
