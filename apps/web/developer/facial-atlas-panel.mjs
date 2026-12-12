import { createWecogRecording } from '../../participant-web/js/emotion/atlas/wecog-frame.mjs';

const catalogUrl = new URL('../../participant-web/js/emotion/atlas/catalog.json', import.meta.url);

function element(tag, text = '') {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
}
function labelled(parent, title, node) {
    const label = element('label', title + ' ');
    label.append(node);
    label.style.cssText = 'display:inline-block;margin:4px 12px 6px 0';
    parent.append(label);
    return node;
}
function button(parent, title) {
    const node = element('button', title);
    node.type = 'button'; node.style.margin = '4px 8px 4px 0'; parent.append(node);
    return node;
}

function paintRegions(canvas, regionFrame, video) {
    const width = video.clientWidth, height = video.clientHeight;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, width, height);
    if (!regionFrame || !width || !height) return;
    // The diagnostic video uses object-fit:cover, centred; the canvas uses its CSS mirror.
    const scale = Math.max(width / regionFrame.width, height / regionFrame.height);
    const w = scale * regionFrame.width, h = scale * regionFrame.height;
    ctx.strokeStyle = '#a4ffdc'; ctx.lineWidth = 1.4;
    for (const box of Object.values(regionFrame.boxes)) {
        ctx.strokeRect((width - w) / 2 + box.xMin*w, (height - h) / 2 + box.yMin*h,
            (box.xMax-box.xMin)*w, (box.yMax-box.yMin)*h);
    }
}

export async function mountAtlasPanel(runner, parent) {
    const response = await fetch(catalogUrl, {cache:'no-cache'});
    if (!response.ok) throw new Error('Atlas catalog unavailable');
    const catalog = await response.json();
    if (!catalog.version || !catalog.zones?.length || !catalog.channels?.length) throw new Error('Invalid atlas catalog');
    parent.querySelector('#atlasLoadStatus').textContent = '';
    const note = element('p', 'Запустите камеру сверху. Проверьте сторону модели, задайте код участника и блока, выберите зоны и начните отдельную нейтральную запись. Файл с признаками сохраняется по вашей команде.');
    const settings = element('fieldset'), legend = element('legend','Параметры блока');
    settings.style.padding = '10px'; settings.append(legend);
    const id = labelled(settings,'Код участника',element('input'));
    id.maxLength = 80; id.value = 'P-' + crypto.randomUUID().slice(0,8);
    const block = labelled(settings,'Код блока',element('input'));
    block.maxLength = 80; block.value = 'B-' + crypto.randomUUID().slice(0,8);
    const orientation = labelled(settings,'Проверка стороны входа модели',element('select'));
    for (const [value, title] of [['','Проверить сторону'],['normal','Левому глазу соответствует Left'],
        ['flipped','Левому глазу соответствует Right']]) {
        const option = element('option',title); option.value=value; orientation.append(option);
    }
    settings.append(element('p','Закройте только свой левый глаз и сравните два коэффициента ниже. Если сторона неразличима, повторите проверку. Зеркало предварительного просмотра влияет только на изображение.'));
    const sideReadout = element('p'); settings.append(sideReadout);
    const pad = labelled(settings,'Расширение рамок, % размера зоны',element('input'));
    pad.type = 'number'; pad.min = '0'; pad.max = '100'; pad.step = '1'; pad.value = '8';
    const hz = labelled(settings,'Целевая частота записи, Гц',element('input'));
    hz.type='number'; hz.min='5'; hz.max='30'; hz.step='1'; hz.value='20';
    const duration = labelled(settings,'Окно нейтрали, секунд',element('input'));
    duration.type='number'; duration.min='5'; duration.max='20'; duration.step='1'; duration.value='5';
    const sensitivityK=labelled(settings,'Порог: множитель MAD (эксперимент)',element('input'));
    sensitivityK.type='number'; sensitivityK.min='1'; sensitivityK.max='10'; sensitivityK.step='0.5'; sensitivityK.value='3';
    const sensitivityFloor=labelled(settings,'Минимальный порог коэффициента (эксперимент)',element('input'));
    sensitivityFloor.type='number'; sensitivityFloor.min='0.000001'; sensitivityFloor.max='1'; sensitivityFloor.step='any'; sensitivityFloor.value='0.0001';
    const channelPreset=labelled(settings,'Профиль порогов',element('select'));
    for(const [v,title] of [['shared','Общие настройки выше'],['candidate','Кандидат по серии 03: сжатие губ и внутренние брови']]) {
        const opt=element('option',title); opt.value=v; channelPreset.append(opt);
    }
    settings.append(element('p','Кандидат: mouthPressLeft k=2, минимум 0.01; mouthPressRight k=2, минимум 0.005; browInnerUp k=3, минимум 0.01. Остальные каналы — общие настройки. Это эксперимент на одном лице, не утверждённые пороги.'));
    settings.append(element('p','Порог каждого канала = max(минимальный порог, k × MAD его нейтрали). Начальные значения не валидированы. Отклонения сохраняются без обнуления; превышение порога может быть шумом. Для проверки используйте 15 секунд нейтрали и отдельную нейтральную пробу.'));
    settings.append(element('p','Пилотные настройки: минимум 25 пригодных отсчётов на каждый выбранный канал. При недостаточной частоте завершите блок, скачайте его и увеличьте окно нейтрали перед новой записью. Через 30 секунд без перехода к пробе запись завершается.'));
    const checks = element('div'), zoneInputs = [];
    for (const z of catalog.zones) {
        const input = element('input');
        input.type = 'checkbox'; input.checked = ['mouth_left','mouth_right'].includes(z.id); input.value = z.id;
        const label = element('label'); label.style.cssText = 'display:inline-block;margin:4px 10px 4px 0';
        label.append(input, ' ' + (z.label_ru || z.id)); checks.append(label);
        zoneInputs.push(input);
    }
    settings.append(checks);
    const protocol = labelled(settings,'Мини-протокол (шаги по 5 секунд)',element('select'));
    const neutral = 'Расслабленное нейтральное лицо';
    const protocols = {
        manual: ['Свободная проба', null],
        mouth: ['Улыбка', ['Улыбка с закрытым ртом','Улыбка с открытым ртом']],
        brows: ['Брови', ['Поднимите брови','Нахмурьте брови']],
        eyelids: ['Веки', ['Прищурьтесь, не закрывая глаза','Широко откройте глаза']],
        eye_sides: ['Стороны век', ['Закройте только левый глаз','Закройте только правый глаз']],
        nose_lip: ['Нос и верхняя губа', ['Сморщите нос','Поднимите верхнюю губу без улыбки']],
        cheeks: ['Щёки', ['Надуйте щёки','Улыбнитесь с закрытым ртом']],
        jaw: ['Челюсть', ['Умеренно откройте рот без улыбки','Откройте рот шире, без дискомфорта']],
        lip_actions: ['Движения губ', ['Опустите уголки губ','Сожмите губы']],
        neutral: ['Только нейтраль, 25 секунд', [neutral,neutral]],
        mild_smile:['Слабая / умеренная улыбка',['Едва заметная улыбка с закрытым ртом','Умеренная улыбка с закрытым ртом']],
        mild_raise:['Слабый / умеренный подъём бровей',['Едва заметно поднимите брови','Умеренно поднимите брови']],
        mild_frown:['Слабое / умеренное нахмуривание',['Едва заметно нахмурьте брови','Умеренно нахмурьте брови']],
        mild_press:['Слабое / умеренное сжатие губ',['Едва заметно сожмите губы','Умеренно сожмите губы']],
    };
    for (const [value,[title]] of Object.entries(protocols)) {
        const option=element('option',title); option.value=value; protocol.append(option);
    }
    const protocolTargets = {
        mild_smile:['mouthSmileLeft','mouthSmileRight'], mouth:['mouthSmileLeft','mouthSmileRight'],
        mild_raise:['browInnerUp','browOuterUpLeft','browOuterUpRight'],
        mild_frown:['browDownLeft','browDownRight'], mild_press:['mouthPressLeft','mouthPressRight'],
        brows:['browInnerUp','browOuterUpLeft','browOuterUpRight','browDownLeft','browDownRight'],
        eyelids:['eyeSquintLeft','eyeSquintRight','eyeWideLeft','eyeWideRight'],
        eye_sides:['eyeBlinkLeft','eyeBlinkRight'],
        nose_lip:['noseSneerLeft','noseSneerRight','mouthUpperUpLeft','mouthUpperUpRight'],
        cheeks:['cheekPuff','cheekSquintLeft','cheekSquintRight'], jaw:['jawOpen'],
        lip_actions:['mouthFrownLeft','mouthFrownRight','mouthPressLeft','mouthPressRight'],
    };
    settings.append(element('p','Выберите зоны отдельно. Таймер показывает инструкции и завершает пробу через 5 шагов. Отметки отражают показ инструкции, а не подтверждённое выполнение движения. Не переключайте вкладку.'));
    const controls = element('div'), begin = button(controls,'Начать нейтральную запись'),
        task = button(controls,'Начать пробу'), stop = button(controls,'Завершить блок'),
        save = button(controls,'Скачать JSONL');
    const line = element('p'); line.setAttribute('role','status');
    const prompt = element('p'); prompt.style.cssText='font-size:1.5rem;font-weight:bold';
    prompt.setAttribute('role','timer');
    const inspection = element('div');
    const pick = labelled(inspection,'Наблюдаемый канал',element('select'));
    const byName = new Map(catalog.channels.map(c => [c.name,c]));
    const key = au => au ? String(au).replace(/^AU0+/, 'AU') : null;
    const byAU = new Map(catalog.anatomy.map(a => [key(a.au), a]));
    for (const channel of catalog.channels.filter(c => c.name !== '_neutral')) {
        const option = element('option', channel.movement_ru + ' · ' + channel.name);
        option.value = channel.name; pick.append(option);
    }
    pick.value = 'mouthSmileLeft';
    const anatomyLine = element('p'), signalLine = element('p');
    const sensitivityLine=element('p');
    const neutralCheckLine=element('p'); neutralCheckLine.setAttribute('role','status');
    const holdChoice=labelled(inspection,'Подтверждение направления, мс',element('select'));
    for (const ms of [0,100,200]) { const opt=element('option',String(ms)); opt.value=String(ms); holdChoice.append(opt); }
    holdChoice.value='100';
    const exitChoice=labelled(inspection,'Выключение отметки',element('select'));
    for (const [v,title] of [['1','На пороге (без гистерезиса)'],['0.7','На 70% порога (гистерезис)']]) {
        const opt=element('option',title); opt.value=v; exitChoice.append(opt);
    }
    const generalCheckLine=element('p');
    function showReference() {
        const channel = byName.get(pick.value);
        const anatomy = byAU.get(key(channel?.actionUnit));
        anatomyLine.textContent = anatomy
            ? 'Гипотеза ' + channel.actionUnit + ' · ' + anatomy.action_ru + '. Возможное участие: ' + anatomy.muscles_ru +
              '. Анатомическая иннервация: ' + anatomy.branch_ru + '. ' + channel.caveat_ru
            : 'Канал движения. ' + (channel?.caveat_ru || '');
    }
    pick.addEventListener('change',showReference);
    showReference(); inspection.append(anatomyLine,signalLine,sensitivityLine,neutralCheckLine,generalCheckLine);
    const graphMode=labelled(inspection,'График',element('select'));
    for(const [v,title] of [['precise','Точная Δ'],['legacy','Прежняя округлённая Δ']]) {
        const opt=element('option',title); opt.value=v; graphMode.append(opt);
    }
    const graphScale=labelled(inspection,'Диапазон графика ±',element('select'));
    for(const v of ['1','0.1','0.01','0.001']) { const opt=element('option',v); opt.value=v; graphScale.append(opt); }
    graphScale.value='0.01';
    const graph = element('canvas'); graph.width=800; graph.height=180;
    graph.style.cssText='width:100%;height:180px;border:1px solid #778';
    graph.setAttribute('aria-label','Изменение выбранного канала относительно нейтрали в выбранном масштабе');
    inspection.append(element('p','График Δ: масштаб меняет только отображение, не данные и не порог. Значения за границами обрезаются только на рисунке; разрывы не соединяются.'),graph);
    const summary = element('p'); inspection.append(summary);
    const table = element('table'); table.style.width='100%';
    const heading=element('tr');
    for(const text of ['Канал / сторона','Коэффициент','SDK без округления','База','Δ','Нейтраль: n / MAD','Статус / причина','Изменчивость в пробе (не валидация)','Точная Δ / порог / направление']) heading.append(element('th',text));
    const thead=element('thead'); thead.append(heading); table.append(thead);
    const tbody=element('tbody'); table.append(tbody);
    const tableWrap=element('div'); tableWrap.style.overflowX='auto'; tableWrap.append(table); inspection.append(tableWrap);
    parent.append(note,settings,controls,line,prompt,inspection);
    const canvas = element('canvas');
    canvas.setAttribute('aria-hidden','true');
    canvas.style.cssText='position:absolute;top:0;left:0;width:100%;height:100%;transform:scaleX(-1);pointer-events:none';
    runner.video.parentElement.append(canvas);
    let session = null, owner = null, downloaded = false, label = '', hint = '';
    function detach(reason) {
        if (owner && owner.onAtlasFrame === listener) owner.onAtlasFrame = null;
        owner = null;
        session?.stop(reason);
    }
    function listener(frame, segmented) {
        try {
            session.observe(frame, segmented, {visible:document.visibilityState !== 'hidden', now:performance.now()});
        } catch (_) {
            detach('observer_error');
        }
    }
    function refresh() {
        const now = performance.now();
        if (owner && (!runner.timer || runner.pipeline !== owner || !owner.active)) detach('camera_or_session_ended');
        session?.advanceTask(now, document.visibilityState !== 'hidden');
        const s = session?.status(now);
        if (s?.phase === 'stopped' && owner) detach(s.stopReason);
        const active = !!owner, camera = !!(runner.pipeline?.active && runner.timer && !runner.blocked);
        const last = runner.state?.runtime?.lastPrecheckResult;
        const scores = camera && Number.isFinite(last?.timestamp) && now-last.timestamp < 500 ? last.blendShapes : null;
        const value = number => Number.isFinite(number) ? number.toFixed(3) : '—';
        const precise = number => Number.isFinite(number) ? String(number) : 'нет данных';
        prompt.textContent = s?.phase === 'task' && s.instruction
            ? `${s.instruction.index+1}/${s.instruction.total}: ${s.instruction.label} · ${Math.ceil(s.instruction.remainingMs/1000)} с`
            : s?.phase === 'neutral' ? (s.ready?.readyRequired ? 'Нейтраль собрана — нажмите «Начать пробу».'
                : `Нейтраль: ${Math.min(Number(duration.value),s.neutralElapsedMs/1000).toFixed(1)} / ${duration.value} с; ожидаем пригодные данные всех каналов.`) : '';
        sideReadout.textContent = 'Закрытие века по данным модели  ·  Left ' + value(scores?.eyeBlinkLeft) + ' / Right ' + value(scores?.eyeBlinkRight);
        if (!Number.isFinite(scores?.eyeBlinkLeft) || !Number.isFinite(scores?.eyeBlinkRight)) {
            sideReadout.textContent += camera
                ? '. Нет свежих коэффициентов век. Не выбирайте сторону наугад: проверьте видимость лица. Если прочерки остаются, остановите камеру и обновите страницу без кеша.'
                : '. Значения появятся после запуска камеры и завершения подготовки, до нейтральной записи атласа.';
        }
        const latest = s?.observations.find(o => o.channel === pick.value);
        const obs = latest;
        const candidate=s?.sensitivity?.find(o=>o.channel===pick.value);
        const directionText = c => {
            const flags=exitChoice.value==='1'?c?.directional:c?.directionalHysteresis;
            const up=flags?.increase?.[holdChoice.value], down=flags?.decrease?.[holdChoice.value];
            return up == null ? 'нет данных' : up ? 'увеличение' : down ? 'уменьшение' : 'направление не подтверждено';
        };
        const fmt = n=>Number.isFinite(n) ? n.toPrecision(6) : '—';
        sensitivityLine.textContent = !scores?.sdkRaw
            ? 'Точные SDK-коэффициенты недоступны. Остановите камеру и обновите страницу без кеша; не собирайте серию, пока здесь нет точных значений.'
            : `Эксперимент: точная база ${fmt(candidate?.baseline)}, MAD ${fmt(candidate?.mad)}, Δ ${fmt(candidate?.delta)}, порог ${fmt(candidate?.threshold)}. `+
              (candidate?.exceeds === null || candidate?.exceeds === undefined ? 'Ожидание пригодных данных и точной нейтрали.' : candidate.exceeds ? 'Порог превышен (это не подтверждение движения).' : 'Порог не превышен.')+
              ` Точная нейтраль: ${s?.preciseReady?.readyCount ?? 0}/${s?.preciseReady?.totalChannels ?? 0} каналов.`;
        if (candidate) sensitivityLine.textContent += ` Направление (${holdChoice.value} мс): ${directionText(candidate)}. Это флаг сигнала, не подтверждение движения мышцы.`;
        const check=s?.targetNeutralCheck;
        const affected=Object.entries(check?.channels??{}).filter(([,v])=>v.status!=='consistent').map(([k])=>k);
        neutralCheckLine.textContent = check?.status==='baseline_mismatch'
            ? `Целевая нейтраль отличается от базы: ${affected.join(', ')}. Сохраните блок и повторите нейтраль. База автоматически не меняется.`
            : check?.status==='insufficient_data' ? 'Проверка нейтрали: недостаточно пригодных данных. Это не успешная проверка.'
            : check?.status==='consistent' ? 'Начальная нейтраль: явное несоответствие базы не обнаружено по экспериментальному критерию.'
            : check?.status==='collecting' ? 'Первые 5 секунд пробы: независимая проверка нейтрали.' : '';
        const shifted=Object.entries(check?.channels??{}).map(([name,v])=>
            `${name}: медиана Δ ${fmt(v.medianDelta)}, порог ${fmt(v.threshold)}, Δ/порог ${fmt(v.signedShiftToThreshold)}`);
        generalCheckLine.textContent=s ? `Целевые каналы: ${(s.targetChannels??[]).join(', ')}. Общая диагностика всех каналов: ${s.neutralCheck?.status??'—'}. `+shifted.join('; ') : '';
        signalLine.textContent = 'Коэффициент ' + value(obs?.absolute) +
            ' · нейтральный уровень ' + value(obs?.baseline) + ' · изменение ' + value(obs?.delta) +
            (latest?.reasons?.length ? ' · ' + latest.reasons.join(', ') : '');
        begin.disabled = !camera || active || (!!session && !downloaded);
        settings.disabled = active;
        task.disabled = !active || s?.phase !== 'neutral' || !s.ready?.readyRequired;
        stop.disabled = !active; save.disabled = !session || s.phase !== 'stopped';
        paintRegions(canvas,s?.latestBoxes,runner.video);
        const bases=s?.ready?.channels ?? s?.calibration?.channels ?? {};
        tbody.replaceChildren();
        for(const o of s?.observations ?? []) {
            const row=element('tr'), base=bases[o.channel];
            const c=s.sensitivity?.find(v=>v.channel===o.channel);
            const r=s.responseStats?.[o.channel];
            const response = !r?.valid ? 'Нет пригодных SDK-данных пробы' : r.valid < 2 ? 'Один отсчёт'
                : r.min === 0 && r.max === 0 ? 'Постоянный ноль — реакция не подтверждена'
                : r.min === r.max ? 'Постоянное значение — реакция не подтверждена'
                : `Есть вариация; размах ${precise(r.max-r.min)} (может быть шумом)`;
            for(const text of [o.channel+' / '+o.side,value(o.absolute),precise(s.sdkRaw?.[o.sourceChannel]),value(o.baseline),value(o.delta),
                `${base?.n ?? 0} / ${value(base?.mad)}`, [...new Set([...o.reasons,...(base?.reasons ?? [])])].join(', ') || o.status,
                response + `; n ${r?.valid ?? 0}, пропуски ${r?.missing ?? 0}`,
                `${fmt(c?.delta)} / ${fmt(c?.threshold)} / ${directionText(c)}`]) row.append(element('td',text));
            tbody.append(row);
        }
        const win=s?.window?.channels?.find(c=>c.channel===pick.value);
        summary.textContent=s ? `Частота записи: ${value(s.observedFps)} Гц; целевая: ${s.expectedFps} Гц. Окно 2 с: медиана Δ ${value(win?.medianDelta)}, MAD ${value(win?.madDelta)}, n ${win?.n ?? 0}/${win?.nExpected ?? '—'}, покрытие ${value(win ? win.coverage*100 : null)} %, максимальный разрыв ${value(win?.largestGapMs)} мс. ${win?.reasons?.join(', ') ?? ''}` : '';
        const ctx=graph.getContext('2d'); ctx.clearRect(0,0,graph.width,graph.height);
        ctx.strokeStyle='#889'; ctx.beginPath(); ctx.moveTo(0,90); ctx.lineTo(800,90); ctx.stroke();
        const points=session?.series(pick.value,graphMode.value==='precise') ?? [], first=points[0]?.timestampMs, lastTime=points.at(-1)?.timestampMs;
        ctx.strokeStyle='#9cce35'; ctx.lineWidth=2; ctx.beginPath(); let previous=null;
        for(const p of points) {
            if(!Number.isFinite(p.delta)||!Number.isFinite(p.timestampMs)){previous=null;continue;}
            const x=(p.timestampMs-first)/Math.max(1,lastTime-first)*800, y=(1-Math.max(-1,Math.min(1,p.delta/Number(graphScale.value))))*90;
            if(previous !== null && p.timestampMs-previous<=Math.max(250,2500/(s?.expectedFps ?? 20))) ctx.lineTo(x,y); else ctx.moveTo(x,y);
            previous=p.timestampMs;
        }
        ctx.stroke();
        if (hint) { line.textContent = hint; return; }
        if (!s) { line.textContent = (camera ? 'Камера готова к записи блока.' : 'Ожидание запуска камеры и завершения подготовки WECog.'); return; }
        if (s.phase === 'neutral') {
            line.textContent = 'Нейтральное лицо. Принято кадров с пригодным сигналом: ' + s.accepted +
                '. Готовых каналов: ' + s.ready.readyCount + '/' + s.ready.totalChannels +
                (s.quality.length ? '. Ограничения кадра: ' + s.quality.join(', ') : '.');
        } else if (s.phase === 'task') {
            line.textContent = 'Идёт проба. Записано кадров вместе с нейтральной фазой: ' + s.count + '.';
        } else {
            line.textContent = 'Блок завершён (' + s.stopReason + '), кадров: ' + s.count +
                (downloaded ? '. Можно начать следующий блок.' : '. Скачайте файл перед началом следующего блока.');
        }
    }
    begin.addEventListener('click', () => {
        const p = runner.pipeline;
        if (!p?.active || !runner.timer || runner.blocked || owner || (session && !downloaded)) return;
        const enabledZones = zoneInputs.filter(input => input.checked).map(input => input.value);
        if (!orientation.value || !id.value.trim() || !block.value.trim() || !pad.checkValidity() || !pad.value ||
            !hz.checkValidity() || !hz.value || !duration.checkValidity() || !duration.value ||
            !sensitivityK.checkValidity() || !sensitivityK.value || !sensitivityFloor.checkValidity() || !sensitivityFloor.value ||
            !catalog.channels.some(c=>c.name !== '_neutral' && enabledZones.includes(c.zone))) {
            hint = 'Укажите сторону, непустые коды, допустимое расширение и хотя бы одну зону с сигналом.'; refresh(); return;
        }
        if (p.onAtlasFrame) { hint = 'К потоку уже подключён локальный наблюдатель.'; refresh(); return; }
        const fps = Number(hz.value);
        const selectedChannels=catalog.channels.filter(c=>c.name!=='_neutral'&&enabledZones.includes(c.zone)).map(c=>c.name);
        const targetChannels=protocolTargets[protocol.value]??selectedChannels;
        const missingTargets=targetChannels.filter(c=>!selectedChannels.includes(c));
        if(missingTargets.length) { hint='Выберите зоны целевых каналов: '+missingTargets.join(', '); refresh(); return; }
        const actions=protocols[protocol.value][1];
        const taskSteps=actions ? [neutral,actions[0],neutral,actions[1],neutral].map(label=>({label,durationMs:5000})) : [];
        session = createWecogRecording(catalog, {participantId:id.value.trim(),blockId:block.value.trim(),enabledZones,
            taskSteps,
            targetChannels,
            validateInitialNeutral:taskSteps.length>0,
            sensitivityK:Number(sensitivityK.value), sensitivityFloor:Number(sensitivityFloor.value),
            sensitivityByChannel:channelPreset.value==='candidate'?{
                mouthPressLeft:{k:2,floor:.01},mouthPressRight:{k:2,floor:.005},browInnerUp:{k:3,floor:.01}}:{},
            neutralStartMs:performance.now(),expectedFps:fps,neutralDurationMs:Number(duration.value)*1000,
            inputMirrored:orientation.value === 'flipped',paddingFraction:Number(pad.value)/100,profileId:p.profile.id});
        label = block.value.replace(/[^a-zA-Zа-яА-Я0-9_-]/g,'_').slice(0,60);
        downloaded = false; owner = p; owner.onAtlasFrame = listener; hint=''; refresh();
    });
    task.addEventListener('click',() => { if (owner) session.startTask(performance.now()); refresh(); });
    stop.addEventListener('click',() => { detach('operator'); refresh(); });
    save.addEventListener('click',() => {
        if (!session || owner || runner.blocked) return;
        const blob = new Blob(session.exportLines(),{type:'application/x-ndjson'});
        const url = URL.createObjectURL(blob), a = element('a');
        a.href=url; a.download='wecog-atlas-'+label+'.jsonl';
        document.body.append(a); a.click(); a.remove(); setTimeout(()=>URL.revokeObjectURL(url),1000);
        if (!downloaded) block.value = 'B-' + crypto.randomUUID().slice(0,8);
        downloaded = true; refresh();
    });
    const timer = setInterval(refresh,250);
    const onVisibility = () => { if (document.visibilityState === 'hidden') {
        session?.advanceTask(performance.now(),false); refresh();
    } };
    document.addEventListener('visibilitychange',onVisibility);
    const cleanup = () => { clearInterval(timer); document.removeEventListener('visibilitychange',onVisibility); detach('page_ended'); session = null; canvas.remove(); };
    window.addEventListener('pagehide', cleanup,{once:true});
    window.addEventListener('wecog:staffsessionblocked', () => { cleanup(); settings.disabled=true;
        for (const b of [begin,task,stop,save]) b.disabled=true;
        line.textContent='Сеанс доступа завершён.'; },{once:true});
    refresh();
}
